// Standalone verification for trg_no_update_certified_payment_logs /
// trg_no_delete_certified_payment_logs (see src/db.js).
// Run with: node _verify/verify-certified-row-trigger.mjs
//
// Confirms: (a) payment_logs rows not yet referenced by
// certificate_transactions are untouched by the trigger, (b) once a row is
// referenced by certificate_transactions, both UPDATE and DELETE against it
// are rejected by the SQLite engine itself, and (c) a rejected attempt
// leaves the row's data unchanged.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_DB = path.join(__dirname, "..", "data", "verify-trigger.db");
fs.rmSync(TEST_DB, { force: true });
fs.rmSync(TEST_DB + "-journal", { force: true });
process.env.DATABASE_PATH = TEST_DB;

const { db, insertVerifiedLog } = await import("../src/db.js");

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { console.log(`PASS - ${name}`); passed++; }
  else { console.log(`FAIL - ${name}${detail ? `  (${detail})` : ""}`); failed++; }
}

insertVerifiedLog(
  { tx_id: "TX_UNCERTIFIED", service_name: "svc", payer_address: "payerA", pay_to_address: "toA", amount: "10", asset: "USDC", network: "algorand-testnet", metadata: null },
  { verified: true }
);
insertVerifiedLog(
  { tx_id: "TX_CERTIFIED", service_name: "svc", payer_address: "payerB", pay_to_address: "toB", amount: "20", asset: "USDC", network: "algorand-testnet", metadata: null },
  { verified: true }
);

// --- 1. Uncertified row: normal UPDATE/DELETE still work ---
db.exec(`UPDATE payment_logs SET amount = '999' WHERE tx_id = 'TX_UNCERTIFIED'`);
check(
  "UPDATE on an uncertified row still succeeds",
  db.prepare(`SELECT amount FROM payment_logs WHERE tx_id = 'TX_UNCERTIFIED'`).get()?.amount === "999"
);

db.exec(`DELETE FROM payment_logs WHERE tx_id = 'TX_UNCERTIFIED'`);
check(
  "DELETE on an uncertified row still succeeds",
  db.prepare(`SELECT * FROM payment_logs WHERE tx_id = 'TX_UNCERTIFIED'`).get() === undefined
);

// --- 2. Certify TX_CERTIFIED (mirrors what certificate generation writes) ---
db.exec(`
  INSERT INTO certificates (id, service_name, transaction_count, report_json, merkle_root, hash, anchor_tx_id, network)
  VALUES ('cert1', 'svc', 1, '{}', 'deadbeef', 'somehash', 'ANCHOR_TX', 'algorand-testnet')
`);
db.exec(`
  INSERT INTO certificate_transactions (certificate_id, leaf_index, tx_id, leaf_hash, attribution)
  VALUES ('cert1', 0, 'TX_CERTIFIED', 'leafhash0', 'registered')
`);

// --- 3. Certified row: UPDATE/DELETE are now rejected by the trigger ---
let updateThrew = false, updateMsg = "";
try {
  db.exec(`UPDATE payment_logs SET amount = '999' WHERE tx_id = 'TX_CERTIFIED'`);
} catch (e) { updateThrew = true; updateMsg = e.message; }
check("UPDATE on a certified row throws", updateThrew, updateMsg);
check("UPDATE error message names the reason", /cannot be modified/.test(updateMsg), updateMsg);

let deleteThrew = false, deleteMsg = "";
try {
  db.exec(`DELETE FROM payment_logs WHERE tx_id = 'TX_CERTIFIED'`);
} catch (e) { deleteThrew = true; deleteMsg = e.message; }
check("DELETE on a certified row throws", deleteThrew, deleteMsg);
check("DELETE error message names the reason", /cannot be deleted/.test(deleteMsg), deleteMsg);

check(
  "certified row's data is unchanged after the rejected attempts",
  db.prepare(`SELECT amount FROM payment_logs WHERE tx_id = 'TX_CERTIFIED'`).get()?.amount === "20"
);

console.log(`\n${passed} passed, ${failed} failed`);
db.close();
fs.rmSync(TEST_DB, { force: true });
fs.rmSync(TEST_DB + "-journal", { force: true });
process.exit(failed > 0 ? 1 : 0);
