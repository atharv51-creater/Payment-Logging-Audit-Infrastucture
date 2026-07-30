#!/usr/bin/env node
/**
 * PayAudit — x402 Payment Audit & Compliance Ledger (Algorand)
 * ==============================================================
 * SINGLE-FILE HACKATHON PROTOTYPE. Uses only Node.js built-ins (http, crypto,
 * fs) so it runs with zero npm installs. Demonstrates the full required
 * x402 flow end to end:
 *
 *   Challenge (402) -> Client signs & retries -> Facilitator verifies &
 *   settles -> Response returns a transaction-linked receipt
 *
 * This version also serves the /public dashboard (index.html/css/js) at the
 * same origin as the API, so the browser can call /v1/log, /v1/audit, etc.
 * directly with zero CORS configuration.
 *
 * USE CASE: agents/services that pay for x402 APIs have no independent,
 * tamper-evident record of what they paid for. PayAudit sells audit-trail
 * logging as its own pay-per-call product: $0.01 USDC per log entry, no
 * subscription. It is itself gated by x402, so calling it both consumes and
 * demonstrates the protocol.
 *
 * RUN:
 *   node payaudit.js            # starts the server on :4021
 *   node payaudit.js demo       # starts the server AND runs the full client
 *                                 demo against it in the same process
 *
 * Then open http://localhost:4021/ in a browser for the dashboard.
 *
 * MODES (env vars):
 *   FACILITATOR_MODE=mock (default) | live
 *     mock -> simulates the facilitator's verify/settle so the whole loop
 *             runs with no funded wallet / no network dependency — safe for
 *             an offline demo room.
 *     live -> calls FACILITATOR_URL (https://facilitator.goplausible.xyz by
 *             default) for real verify/settle against Algorand Testnet/Mainnet.
 *             In live mode you must supply an already-signed transaction
 *             payload from a real x402-aware Algorand client (e.g. @x402/avm)
 *             — this file's built-in demo only signs a *simulated* payload,
 *             sufficient for mock mode.
 *
 * This is a prototype: the ledger is a single JSON file (fine for a demo,
 * documented as swappable for SQLite/Postgres), and it has no auth beyond
 * the x402 payment gate itself.
 */

"use strict";

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT || 4021);
const FACILITATOR_MODE = process.env.FACILITATOR_MODE || "mock";
const FACILITATOR_URL = process.env.FACILITATOR_URL || "https://facilitator.goplausible.xyz";
const NETWORK = process.env.ALGORAND_NETWORK === "mainnet" ? "algorand-mainnet" : "algorand-testnet";
const PAY_TO_ADDRESS = process.env.PAY_TO_ADDRESS || "PAYAUDIT_SERVER_TESTNET_ADDRESS_PLACEHOLDER";
const USDC_ASA_ID = process.env.USDC_ASA_ID || "10458941"; // Testnet USDC ASA (confirm before live use)
const PRICE_MICRO_USDC = process.env.PRICE_PER_LOG_MICRO_USDC || "10000"; // 0.01 USDC
const LEDGER_PATH = path.resolve(process.cwd(), "payaudit-ledger.json");
const GENESIS_HASH = "0".repeat(64);
const PUBLIC_DIR = path.resolve(__dirname, "public");

// ---------------------------------------------------------------------------
// Hash-chained, tamper-evident audit ledger (append-only JSON file)
// ---------------------------------------------------------------------------

function readLedger() {
  if (!fs.existsSync(LEDGER_PATH)) return [];
  const raw = fs.readFileSync(LEDGER_PATH, "utf-8").trim();
  return raw ? JSON.parse(raw) : [];
}

function writeLedger(entries) {
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(entries, null, 2));
}

function computeEntryHash(e) {
  const canonical = JSON.stringify({
    seq: e.seq,
    timestamp: e.timestamp,
    prevHash: e.prevHash,
    settlementTxId: e.settlementTxId,
    settlementNetwork: e.settlementNetwork,
    audited: e.audited,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function appendEntry(audited, settlementTxId, settlementNetwork) {
  const entries = readLedger();
  const prevHash = entries.length ? entries[entries.length - 1].entryHash : GENESIS_HASH;
  const base = {
    seq: entries.length + 1,
    timestamp: new Date().toISOString(),
    prevHash,
    settlementTxId,
    settlementNetwork,
    audited,
  };
  const entry = { ...base, entryHash: computeEntryHash(base) };
  entries.push(entry);
  writeLedger(entries);
  return entry;
}

function verifyChain() {
  const entries = readLedger();
  let prevHash = GENESIS_HASH;
  for (const entry of entries) {
    if (entry.prevHash !== prevHash) return { valid: false, brokenAtSeq: entry.seq, totalEntries: entries.length };
    if (computeEntryHash(entry) !== entry.entryHash) {
      return { valid: false, brokenAtSeq: entry.seq, totalEntries: entries.length };
    }
    prevHash = entry.entryHash;
  }
  return { valid: true, totalEntries: entries.length };
}

// ---------------------------------------------------------------------------
// Facilitator client (mock + live) — isolated so swapping in the real
// @x402/core/server facilitator client later only touches this section
// ---------------------------------------------------------------------------

function buildRequirement(resource) {
  return {
    scheme: "exact",
    network: NETWORK,
    asset: USDC_ASA_ID,
    payTo: PAY_TO_ADDRESS,
    maxAmountRequired: PRICE_MICRO_USDC,
    resource,
    description: "PayAudit: append one tamper-evident payment audit log entry",
    mimeType: "application/json",
  };
}

async function verifyPayment(payload, requirement) {
  if (FACILITATOR_MODE === "mock") {
    console.log("[MOCK] facilitator.verify()", { payer: payload?.payload?.payer, resource: requirement.resource });
    if (!payload?.payload?.signedTxn || !payload?.payload?.payer) {
      return { isValid: false, reason: "missing signed transaction or payer" };
    }
    return { isValid: true };
  }
  const res = await fetch(`${FACILITATOR_URL}/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ x402Version: 1, paymentPayload: payload, paymentRequirements: requirement }),
  });
  if (!res.ok) return { isValid: false, reason: `facilitator /verify HTTP ${res.status}` };
  return res.json();
}

async function settlePayment(payload, requirement) {
  if (FACILITATOR_MODE === "mock") {
    const fakeTxId = crypto.randomBytes(16).toString("hex").toUpperCase().slice(0, 52);
    console.log("[MOCK] facilitator.settle()", { payer: payload?.payload?.payer, txId: fakeTxId });
    return { success: true, txId: fakeTxId, network: requirement.network };
  }
  const res = await fetch(`${FACILITATOR_URL}/settle`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ x402Version: 1, paymentPayload: payload, paymentRequirements: requirement }),
  });
  if (!res.ok) return { success: false, txId: "", network: requirement.network, reason: `facilitator /settle HTTP ${res.status}` };
  return res.json();
}

// ---------------------------------------------------------------------------
// Tiny HTTP server implementing the x402 route + free audit-read routes
// + static dashboard
// ---------------------------------------------------------------------------

function sendJson(res, status, body, extraHeaders) {
  res.writeHead(status, { "Content-Type": "application/json", ...(extraHeaders || {}) });
  res.end(JSON.stringify(body, null, 2));
}

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: "forbidden" });
  fs.readFile(filePath, (err, data) => {
    if (err) return sendJson(res, 404, { error: "not_found" });
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": STATIC_MIME[ext] || "application/octet-stream" });
    res.end(data);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      if (!data) return resolve(null);
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function decodePaymentHeader(header) {
  if (!header) return null;
  try {
    return JSON.parse(Buffer.from(header, "base64").toString("utf-8"));
  } catch {
    return null;
  }
}

async function handleLog(req, res) {
  const requirement = buildRequirement("/v1/log");
  const payload = decodePaymentHeader(req.headers["x-payment"]);

  // --- 402 challenge if no payment attached yet ---
  if (!payload) {
    return sendJson(res, 402, { x402Version: 1, accepts: [requirement] });
  }

  // --- facilitator verifies the attached payment ---
  const verification = await verifyPayment(payload, requirement);
  if (!verification.isValid) {
    return sendJson(res, 402, { x402Version: 1, error: "payment_invalid", reason: verification.reason });
  }

  // --- facilitator settles it on Algorand ---
  const settlement = await settlePayment(payload, requirement);
  if (!settlement.success) {
    return sendJson(res, 402, { x402Version: 1, error: "settlement_failed", reason: settlement.reason });
  }

  // --- parse the body describing which (external) payment is being audited ---
  let body;
  try {
    body = await readBody(req);
  } catch {
    return sendJson(res, 400, { error: "invalid_json_body" });
  }
  const required = ["auditedTxId", "resource", "payer", "payee", "amount", "asset"];
  if (!body || required.some((k) => !body[k])) {
    return sendJson(res, 400, { error: "invalid_body", required });
  }

  // --- append tamper-evident ledger entry, referencing the settlement txId ---
  const entry = appendEntry(body, settlement.txId, settlement.network);

  return sendJson(
    res,
    200,
    {
      status: "logged",
      algorandTransactionId: settlement.txId, // proof of settlement, per spec requirement
      receipt: entry,
    },
    { "X-PAYMENT-RESPONSE": Buffer.from(JSON.stringify(settlement)).toString("base64") },
  );
}

function handleAuditRead(req, res, parsedUrl) {
  if (parsedUrl.pathname === "/v1/audit/verify-chain") {
    return sendJson(res, 200, verifyChain());
  }
  if (parsedUrl.pathname === "/v1/audit") {
    return sendJson(res, 200, { entries: readLedger() });
  }
  const match = parsedUrl.pathname.match(/^\/v1\/audit\/(\d+)$/);
  if (match) {
    const entry = readLedger().find((e) => e.seq === Number(match[1]));
    return entry ? sendJson(res, 200, entry) : sendJson(res, 404, { error: "not_found" });
  }
  return sendJson(res, 404, { error: "not_found" });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);

  try {
    if (req.method === "POST" && parsedUrl.pathname === "/v1/log") {
      return await handleLog(req, res);
    }
    if (req.method === "GET" && parsedUrl.pathname.startsWith("/v1/audit")) {
      return handleAuditRead(req, res, parsedUrl);
    }
    if (req.method === "GET" && parsedUrl.pathname === "/api") {
      return sendJson(res, 200, {
        service: "PayAudit — x402 Payment Audit & Compliance Ledger (single-file prototype)",
        facilitatorMode: FACILITATOR_MODE,
        network: NETWORK,
        routes: {
          "POST /v1/log": "x402-gated (pay-per-entry). Append an audited payment to the ledger.",
          "GET /v1/audit/:seq": "free. Fetch a specific ledger receipt.",
          "GET /v1/audit": "free. List all ledger entries.",
          "GET /v1/audit/verify-chain": "free. Verify hash-chain integrity.",
        },
      });
    }
    if (req.method === "GET" && (parsedUrl.pathname === "/" || parsedUrl.pathname.startsWith("/index.") || parsedUrl.pathname.startsWith("/styles.") || parsedUrl.pathname.startsWith("/app."))) {
      return serveStatic(req, res, parsedUrl.pathname);
    }
    return sendJson(res, 404, { error: "not_found" });
  } catch (err) {
    console.error(err);
    return sendJson(res, 500, { error: "internal_error", message: String(err) });
  }
});

// ---------------------------------------------------------------------------
// Built-in demo client — exercises the full challenge -> sign -> retry loop
// against this same server (run with: node payaudit.js demo)
// ---------------------------------------------------------------------------

function sampleAuditedPayment() {
  return {
    auditedTxId: "SIMULATEDORIGINALTXID000000000000000000000000000000",
    resource: "/v1/weather-forecast",
    payer: "AGENTBOT7ZQJ4K2X9V8P3M5N6R1T0W...EXAMPLE",
    payee: "WEATHERAPIPROVIDERADDRESS...EXAMPLE",
    amount: "5000",
    asset: "USDC-ASA",
    metadata: { note: "entry created by the built-in demo client" },
  };
}

// Simulates client-side signing. In a real integration this is where
// @x402/avm would build + sign an actual Algorand ASA-transfer transaction
// with a funded Testnet/Mainnet account; that real signed transaction bytes
// (base64) is exactly what belongs in `signedTxn` below.
function simulateClientSigning(payerAddr) {
  const fakeSignedTxnBytes = crypto.randomBytes(64);
  return Buffer.from(fakeSignedTxnBytes).toString("base64");
}

async function runDemo() {
  const base = `http://localhost:${PORT}`;
  console.log("\n=== Step 1: POST /v1/log with no payment ===");
  const first = await fetch(`${base}/v1/log`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(sampleAuditedPayment()),
  });
  const challenge = await first.json();
  console.log("Status:", first.status);
  console.log(JSON.stringify(challenge, null, 2));

  const requirement = challenge.accepts[0];

  console.log("\n=== Step 2: client signs a payment for the requirement ===");
  const payerAddr = "DEMOCLIENTALGORANDADDRESS...EXAMPLE";
  const signedTxn = simulateClientSigning(payerAddr);
  const paymentPayload = {
    x402Version: 1,
    scheme: "exact",
    network: requirement.network,
    payload: { signedTxn, payer: payerAddr },
  };
  const xPayment = Buffer.from(JSON.stringify(paymentPayload)).toString("base64");

  console.log("\n=== Step 3: retry POST /v1/log with X-PAYMENT header ===");
  const second = await fetch(`${base}/v1/log`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-PAYMENT": xPayment },
    body: JSON.stringify(sampleAuditedPayment()),
  });
  const result = await second.json();
  console.log("Status:", second.status);
  console.log(JSON.stringify(result, null, 2));
  console.log("X-PAYMENT-RESPONSE header:", second.headers.get("x-payment-response"));

  console.log("\n=== Step 4: verify ledger chain integrity ===");
  const chain = await (await fetch(`${base}/v1/audit/verify-chain`)).json();
  console.log(JSON.stringify(chain, null, 2));
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

server.listen(PORT, () => {
  console.log(`PayAudit listening on http://localhost:${PORT}  (facilitator mode: ${FACILITATOR_MODE}, network: ${NETWORK})`);
  console.log(`Dashboard:            http://localhost:${PORT}/`);
  if (process.argv[2] === "demo") {
    runDemo()
      .then(() => {
        console.log("\nDemo complete. Server is still running — Ctrl+C to stop.");
      })
      .catch((err) => console.error("Demo failed:", err));
  }
});
