// Standalone, self-contained verification that routes/audit.js's
// buildReportPayload() totalsByAsset aggregation no longer loses precision
// above Number.MAX_SAFE_INTEGER (2^53 - 1).
//
// This mounts the REAL, unmodified auditRouter from src/routes/audit.js in
// a throwaway Express app and hits GET /audit/report over actual HTTP --
// not a reimplementation or mirror of the aggregation logic. It seeds a
// temporary SQLite DB (via the project's own db.js) with rows chosen so
// the TRUE sum is not exactly representable as a JS `Number`, then checks
// the live HTTP response against the independently-computed exact BigInt
// sum.
//
// Run from the project root with:
//   DATABASE_PATH=/tmp/bug8-audit-verify.db node _verify/verify-bug8-auditjs-live.mjs
//
// (Any DATABASE_PATH works as long as it points somewhere writable and
// doesn't collide with a real database you care about -- this script
// creates/uses it fresh and does not clean it up automatically.)

import express from "express";
import { auditRouter } from "../src/routes/audit.js";
import { db } from "../src/db.js";

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { console.log(`PASS - ${name}`); passed++; }
  else { console.log(`FAIL - ${name}${detail !== undefined ? `  (${detail})` : ""}`); failed++; }
}

process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || "verify-bug8-admin-key";
const SERVICE = "bug8-verify-svc-" + Date.now(); // unique per run, avoids collisions across runs

// Seed rows whose TRUE sum straddles 2^53 in a way that a Number-based
// accumulation would visibly get wrong.
const insert = db.prepare(`
  INSERT INTO payment_logs (tx_id, service_name, payer_address, pay_to_address, amount, asset, network, logged_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
`);
const rows = [
  { txId: `${SERVICE}-1`, amount: "9007199254740992" }, // 2^53 exactly
  { txId: `${SERVICE}-2`, amount: "1" },
  { txId: `${SERVICE}-3`, amount: "1" },
  { txId: `${SERVICE}-4`, amount: "1" },
];
for (const r of rows) {
  insert.run(r.txId, SERVICE, "PAYER_" + r.txId, "PAYEE_TEST", r.amount, "USDC", "algorand-testnet");
}

const expectedExactSum = rows
  .reduce((sum, r) => sum + BigInt(r.amount), 0n)
  .toString(); // 9007199254740995

// Negative control: prove Number-based summation of these SAME rows would
// actually get it wrong, so a pass below is meaningful and not just a
// property that held trivially.
const numberSum = rows.reduce((acc, r) => acc + Number(r.amount), 0);
check(
  "negative control: naive Number summation of these seeded rows DOES lose precision (confirms the test is meaningful)",
  numberSum.toString() !== expectedExactSum,
  `Number sum = ${numberSum}, exact sum = ${expectedExactSum}`
);

const app = express();
app.use(express.json());
app.use(auditRouter);

const server = app.listen(0, async () => {
  const { port } = server.address();
  try {
    const res = await fetch(`http://localhost:${port}/audit/report?service=${SERVICE}`, {
      headers: { "X-Admin-Key": process.env.ADMIN_API_KEY },
    });
    check("GET /audit/report (admin) returns 200", res.status === 200, `got ${res.status}`);
    const body = await res.json();

    check("response includes totalsByAsset.USDC", body.totalsByAsset && "USDC" in body.totalsByAsset);
    check(
      "totalsByAsset.USDC is a STRING (not a possibly-imprecise Number)",
      typeof body.totalsByAsset?.USDC === "string",
      `got typeof ${typeof body.totalsByAsset?.USDC}`
    );
    check(
      "totalsByAsset.USDC matches the exact BigInt sum of seeded amounts",
      body.totalsByAsset?.USDC === expectedExactSum,
      `got ${body.totalsByAsset?.USDC}, expected ${expectedExactSum}`
    );
    check(
      "transactionCount matches number of seeded rows",
      body.transactionCount === rows.length,
      `got ${body.transactionCount}`
    );

    console.log(`\n${passed} passed, ${failed} failed.`);
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (err) {
    console.error("Test run failed with an error:", err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
