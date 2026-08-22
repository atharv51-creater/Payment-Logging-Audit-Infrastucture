// _verify/verify-bug12-dashboard-precision.mjs
//
// Verifies the fix for the leftover instance of the bug #8 precision class
// found in src/db.js's dashboard aggregates: getTotalsByAssetForService,
// getWalletAssetAggregatesForService, and getEndpointAggregatesForService
// used to compute SUM(CAST(amount AS REAL)) in SQL. `amount` is an
// arbitrary-precision base-unit integer string; SQLite REAL is an
// IEEE-754 double (53-bit mantissa, same ceiling as JS Number), so that
// SUM silently rounds past 2^53 base units -- the exact bug already fixed
// in routes/certificates.js's totalsByAsset, just reintroduced in a
// different file.
//
// This imports the REAL src/db.js against a disposable temp SQLite file
// (same pattern as verify-bug10-lru-cache.mjs / verify-bug11-date-
// validation.mjs) and exercises the actual exported functions -- not a
// reimplementation -- so a pass here is a test of the real shipped code.
//
// Run: node _verify/verify-bug12-dashboard-precision.mjs

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
function check(label, condition, detail) {
  if (condition) {
    pass++;
    console.log(`PASS - ${label}`);
  } else {
    fail++;
    console.log(`FAIL - ${label}${detail ? `  (${detail})` : ""}`);
  }
}

const tmpDbDir = mkdtempSync(path.join(tmpdir(), "auditpay-verify-bug12-"));
const tmpDbPath = path.join(tmpDbDir, "test.db");
process.env.DATABASE_PATH = tmpDbPath;
const {
  insertVerifiedLog,
  getTotalsByAssetForService,
  getWalletAssetAggregatesForService,
  getEndpointAggregatesForService,
} = await import(path.join(__dirname, "..", "src", "db.js"));

function txId() {
  return `TEST${randomBytes(8).toString("hex").toUpperCase()}`;
}

function log(overrides) {
  insertVerifiedLog(
    {
      tx_id: txId(),
      service_name: "acme-verify-svc",
      payer_address: "WALLET_A",
      pay_to_address: "PAY_TO",
      amount: "0",
      asset: "USDC",
      network: "algorand-testnet",
      metadata: null,
      endpoint: "/v1/summarize",
      ...overrides,
    },
    { verified: true }
  );
}

// Three amounts whose EXACT sum crosses 2^53 (9,007,199,254,740,992) base
// units and lands on an ODD number -- above 2^53, IEEE-754 doubles only
// represent every other integer exactly, so an odd exact result here is
// guaranteed to expose rounding if any float ever touched the sum.
const bigAmounts = ["9007199254740000", "500000", "493001"];
const exactBigSum = bigAmounts.reduce((s, a) => s + BigInt(a), 0n);

for (const amount of bigAmounts) {
  log({ amount, payer_address: "WALLET_A", endpoint: "/v1/summarize" });
}

// A single amount far beyond even Number.MAX_SAFE_INTEGER, under a second
// wallet/endpoint so grouping is also exercised.
const hugeSingle = "123456789012345678901234";
log({ amount: hugeSingle, payer_address: "WALLET_B", endpoint: "/v1/embed", tx_id: txId() });

// A second asset, to confirm per-asset grouping doesn't cross-contaminate.
log({ amount: "250000", asset: "EURC", payer_address: "WALLET_A", endpoint: "/v1/summarize" });

// A row with no endpoint at all -- exercises the NULL-grouping path.
log({ amount: "1000000", payer_address: "WALLET_C", endpoint: null });
log({ amount: "2000000", payer_address: "WALLET_C", endpoint: null });

// --- getTotalsByAssetForService ---------------------------------------------
const totals = getTotalsByAssetForService.all("acme-verify-svc");
const usdcTotal = totals.find((t) => t.asset === "USDC");
const eurcTotal = totals.find((t) => t.asset === "EURC");

// USDC total spans every USDC row logged above regardless of wallet/
// endpoint: the crossing-2^53 trio (WALLET_A), the huge single (WALLET_B),
// and the two NULL-endpoint rows (WALLET_C, 1000000 + 2000000).
const expectedUsdcTotal = exactBigSum + BigInt(hugeSingle) + 3000000n;
check(
  "getTotalsByAssetForService: USDC total across every USDC row (incl. the crossing-2^53 trio and the huge single) is exact",
  usdcTotal && usdcTotal.total === expectedUsdcTotal.toString(),
  `got ${usdcTotal?.total}, expected ${expectedUsdcTotal.toString()}`
);
check(
  "getTotalsByAssetForService: EURC total is exact and unaffected by USDC rows",
  eurcTotal && eurcTotal.total === "250000",
  `got ${eurcTotal?.total}`
);

// --- getWalletAssetAggregatesForService --------------------------------------
const wallets = getWalletAssetAggregatesForService.all("acme-verify-svc");
const walletA = wallets.find((w) => w.walletAddress === "WALLET_A" && w.asset === "USDC");
const walletB = wallets.find((w) => w.walletAddress === "WALLET_B" && w.asset === "USDC");
const walletC = wallets.find((w) => w.walletAddress === "WALLET_C" && w.asset === "USDC");

check(
  "getWalletAssetAggregatesForService: WALLET_A's USDC total (3 rows) is the exact crossing-2^53 sum",
  walletA && walletA.total === exactBigSum.toString() && walletA.callCount === 3,
  `got total=${walletA?.total} callCount=${walletA?.callCount}`
);
check(
  "getWalletAssetAggregatesForService: WALLET_B's beyond-MAX_SAFE_INTEGER single amount is exact",
  walletB && walletB.total === hugeSingle && walletB.callCount === 1,
  `got total=${walletB?.total} callCount=${walletB?.callCount}`
);
check(
  "getWalletAssetAggregatesForService: WALLET_C (endpoint-less rows) still aggregates correctly by wallet",
  walletC && walletC.total === "3000000" && walletC.callCount === 2,
  `got total=${walletC?.total} callCount=${walletC?.callCount}`
);

// --- getEndpointAggregatesForService ------------------------------------------
const endpoints = getEndpointAggregatesForService.all("acme-verify-svc");
const summarizeUsdc = endpoints.find((e) => e.endpoint === "/v1/summarize" && e.asset === "USDC");
const embedUsdc = endpoints.find((e) => e.endpoint === "/v1/embed" && e.asset === "USDC");
const nullEndpointUsdc = endpoints.find((e) => e.endpoint == null && e.asset === "USDC");

check(
  "getEndpointAggregatesForService: /v1/summarize USDC total is the exact crossing-2^53 sum",
  summarizeUsdc && summarizeUsdc.total === exactBigSum.toString() && summarizeUsdc.callCount === 3,
  `got total=${summarizeUsdc?.total} callCount=${summarizeUsdc?.callCount}`
);
check(
  "getEndpointAggregatesForService: /v1/embed USDC total exposes the beyond-MAX_SAFE_INTEGER amount exactly",
  embedUsdc && embedUsdc.total === hugeSingle,
  `got ${embedUsdc?.total}`
);
check(
  "getEndpointAggregatesForService: NULL-endpoint rows are grouped together (not dropped, not split)",
  nullEndpointUsdc && nullEndpointUsdc.total === "3000000" && nullEndpointUsdc.callCount === 2,
  `got total=${nullEndpointUsdc?.total} callCount=${nullEndpointUsdc?.callCount}`
);

// --- Sanity: prove the OLD SQL (SUM(CAST(amount AS REAL))) really would have
// rounded this exact input, so the checks above are testing a real fix, not
// a scenario that happened to not trigger the bug.
const oldStyleSum = bigAmounts.reduce((s, a) => s + Number(a), 0) + Number(hugeSingle);
check(
  "Sanity: the old REAL-cast SQL SUM would actually have rounded this input (confirms the bug was real)",
  oldStyleSum.toString() !== (exactBigSum + BigInt(hugeSingle)).toString(),
  `float sum=${oldStyleSum}, exact sum=${(exactBigSum + BigInt(hugeSingle)).toString()}`
);

rmSync(tmpDbDir, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
