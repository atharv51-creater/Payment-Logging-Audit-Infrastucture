#!/usr/bin/env node
// scripts/verify-fixes.js
//
// Exercises all four post-audit fixes against a running instance of this
// server and prints PASS/FAIL for each. Reuses your existing funded test
// account from .env for the on-chain transactions it needs -- no new
// dispenser funding required, as long as that account already holds a
// little ALGO (asset creation costs a small amount of minimum balance,
// roughly 0.1-0.2 ALGO).
//
// Usage:
//   node scripts/verify-fixes.js [server-url] [--network testnet|mainnet]
//   (server-url defaults to http://localhost:3000, network defaults to testnet)
//
// MAINNET (post-audit addition): mirrors the exact same five tests 1:1 on
// mainnet, using CLIENT_AVM_PRIVATE_KEY_MAINNET (a SEPARATE, dedicated
// mainnet wallet -- see .env.example) instead of CLIENT_AVM_PRIVATE_KEY.
// This submits REAL transactions that cost REAL ALGO -- a handful of trivial
// self-directed payments/asset transfers, but real funds nonetheless -- so
// running with --network mainnet additionally requires the
// --yes-spend-real-money flag as an explicit, un-skippable confirmation:
//   node scripts/verify-fixes.js --network mainnet --yes-spend-real-money
//
// Make sure your server is already running (npm start / npm run dev) in
// another terminal before running this, with the matching network enabled
// (RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET set too, for --network mainnet).

import "dotenv/config";
import algosdk from "algosdk";
import { registrationChallenge } from "../src/services.js";
import { networkConfigFor } from "../src/networks.js";

// --- CLI argument parsing ---------------------------------------------------
// Accepts, in any order: a bare server-url positional arg, --network <value>
// (or --network=<value>), and the --yes-spend-real-money flag. Kept
// deliberately simple (no dependency) since this is the only script that
// needs it.
const rawArgs = process.argv.slice(2);
let SERVER = "http://localhost:3000";
let NETWORK_KEY = "testnet";
let confirmedRealMoney = false;
for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg === "--yes-spend-real-money") {
    confirmedRealMoney = true;
  } else if (arg === "--network") {
    NETWORK_KEY = rawArgs[++i];
  } else if (arg.startsWith("--network=")) {
    NETWORK_KEY = arg.slice("--network=".length);
  } else if (!arg.startsWith("--")) {
    SERVER = arg;
  }
}
NETWORK_KEY = NETWORK_KEY === "mainnet" ? "mainnet" : "testnet";
const IS_MAINNET = NETWORK_KEY === "mainnet";

if (IS_MAINNET && !confirmedRealMoney) {
  console.error(
    "Refusing to run against mainnet without --yes-spend-real-money.\n\n" +
    "This script submits several REAL, funded transactions (an asset creation, a " +
    "few self-transfers) to build test data -- on mainnet those cost REAL ALGO, not " +
    "free faucet money. If that's what you want:\n\n" +
    "  node scripts/verify-fixes.js --network mainnet --yes-spend-real-money\n"
  );
  process.exit(1);
}

const CLIENT_KEY_VAR = IS_MAINNET ? "CLIENT_AVM_PRIVATE_KEY_MAINNET" : "CLIENT_AVM_PRIVATE_KEY";
const mnemonic = process.env[CLIENT_KEY_VAR];
if (!mnemonic) {
  console.error(
    `${CLIENT_KEY_VAR} is not set in .env -- this script reuses your existing funded ` +
    `test account to build real on-chain transactions to test against.` +
    (IS_MAINNET
      ? " Use a DEDICATED mainnet wallet here -- never the testnet key/mnemonic."
      : "")
  );
  process.exit(1);
}

// CLIENT_AVM_PRIVATE_KEY can be EITHER a 25-word mnemonic OR a raw base64
// secret key -- test-client.js's comment says as much, and hands the raw
// string straight to @x402-avm/avm's toClientAvmSigner() without ever
// calling algosdk.mnemonicToSecretKey(). Detect which one we actually have
// instead of assuming.
function loadAccountFromEnvKey(raw) {
  const value = raw.trim();
  if (/\s/.test(value)) {
    // Contains whitespace -- this is a space-separated mnemonic phrase.
    return algosdk.mnemonicToSecretKey(value);
  }
  // No whitespace -- treat as a base64-encoded raw 64-byte secret key (the
  // same format algosdk.generateAccount() produces as `sk`).
  const sk = new Uint8Array(Buffer.from(value, "base64"));
  if (sk.length !== 64) {
    throw new Error(
      `CLIENT_AVM_PRIVATE_KEY doesn't look like a mnemonic (no spaces) or a 64-byte ` +
      `base64 secret key (decoded to ${sk.length} bytes instead) -- unrecognized format.`
    );
  }
  const addr = algosdk.encodeAddress(sk.slice(32, 64));
  return { sk, addr };
}

// algosdk v3 made addresses a proper `Address` class instead of a plain
// string everywhere in the SDK, including the `.addr` returned by
// generateAccount()/mnemonicToSecretKey(). If you JSON.stringify one of
// those objects directly it serializes to the raw internal bytes, not the
// base32 address string the server expects -- so always route addresses
// through this before they go into a request body, a signed challenge
// string, or any other place a plain string is required.
function addrToString(a) {
  return typeof a === "string" ? a : a.toString();
}

// algosdk v3+ renamed pending-transaction-info fields to camelCase (and made
// numeric fields bigint), e.g. assetIndex instead of the older "asset-index"
// kebab-case key that algosdk v2 and earlier returned. Support both so this
// script works regardless of which algosdk version is installed.
function extractAssetId(info) {
  const raw = info.assetIndex ?? info["asset-index"];
  if (raw === undefined || raw === null) {
    throw new Error(
      `Could not find asset id on pending-transaction-info response. ` +
      `Response keys were: ${Object.keys(info).join(", ")}`
    );
  }
  return typeof raw === "bigint" ? Number(raw) : raw;
}

const { sk, addr: rawAddr } = loadAccountFromEnvKey(mnemonic);
const addr = addrToString(rawAddr);
const netConfig = networkConfigFor(NETWORK_KEY);
const algod = new algosdk.Algodv2("", netConfig.algodUrl, "");

let passed = 0;
let failed = 0;
function report(name, ok, detail) {
  console.log(`${ok ? "✅ PASS" : "❌ FAIL"} — ${name}`);
  if (detail) console.log(`   ${detail}`);
  ok ? passed++ : failed++;
}

async function postLog(body) {
  const res = await fetch(`${SERVER}/log`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

// --- Build a real, confirmed non-USDC asset transfer, purely with our own
// test account (creator auto-opts-in to its own asset, so a self-send needs
// no separate opt-in transaction). This is what Test 1 checks against. ---
async function createFakeAssetTx() {
  const sp = await algod.getTransactionParams().do();
  const createTxn = algosdk.makeAssetCreateTxnWithSuggestedParamsFromObject({
    sender: addr,
    total: 1_000_000,
    decimals: 0,
    defaultFrozen: false,
    unitName: "FAKE",
    assetName: "Definitely Not USDC",
    suggestedParams: sp,
  });
  const { txid: createTxId } = await algod.sendRawTransaction(createTxn.signTxn(sk)).do();
  await algosdk.waitForConfirmation(algod, createTxId, 8);
  const info = await algod.pendingTransactionInformation(createTxId).do();
  const assetId = extractAssetId(info);

  const sp2 = await algod.getTransactionParams().do();
  const xferTxn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: addr,
    receiver: addr, // self-send -- creator already holds the full supply, no opt-in needed
    amount: 20000,
    assetIndex: assetId,
    suggestedParams: sp2,
  });
  const { txid: xferTxId } = await algod.sendRawTransaction(xferTxn.signTxn(sk)).do();
  await algosdk.waitForConfirmation(algod, xferTxId, 8);

  return { txId: xferTxId, assetId, amount: 20000 };
}

// --- A plain native-ALGO self-payment. After the fix, this is EXPECTED to
// be rejected by verifyTxOnChain as "not a USDC transfer" regardless of
// receiver/amount match -- that's exactly what Test 5 below checks for. Do
// NOT use this to test receiver-mismatch or ownership logic anymore; use
// createUsdcSelfPaymentTx() instead, since a real USDC transfer is required
// to reach those checks at all now. ---
async function createAlgoPaymentTx() {
  const sp = await algod.getTransactionParams().do();
  const payTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: addr,
    receiver: addr,
    amount: 1000,
    suggestedParams: sp,
  });
  const { txid } = await algod.sendRawTransaction(payTxn.signTxn(sk)).do();
  await algosdk.waitForConfirmation(algod, txid, 8);
  return { txId: txid, amount: 1000 };
}

// The real USDC asset ID for this network, pulled from the same config
// verify-tx.js itself uses -- not hardcoded here, so this script can't
// silently drift out of sync with the server's actual expected asset.
const USDC_ASSET_ID = Number(netConfig.usdcAssetId);

// --- A trivial, real, confirmed USDC (ASA) self-transfer. Used anywhere a
// test needs a transaction that can actually reach "verified: true" --
// e.g. to test receiver-mismatch or service-ownership logic in isolation --
// since native ALGO payments are now rejected outright as "not USDC" before
// those checks ever run. Assumes the funded test account is already opted
// into USDC (true if you've run `npm run test-client` before; it can't
// have made a real USDC payment otherwise). ---
async function createUsdcSelfPaymentTx() {
  const sp = await algod.getTransactionParams().do();
  const xferTxn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: addr,
    receiver: addr,
    amount: 1000, // 0.001 USDC -- trivial, just needs to be real and confirmed
    assetIndex: USDC_ASSET_ID,
    suggestedParams: sp,
  });
  const { txid } = await algod.sendRawTransaction(xferTxn.signTxn(sk)).do();
  await algosdk.waitForConfirmation(algod, txid, 8);
  return { txId: txid, amount: 1000 };
}

async function main() {
  console.log(`Testing against ${SERVER}`);
  console.log(`Network: ${netConfig.label}${IS_MAINNET ? "  <-- REAL MONEY" : ""}`);
  console.log(`Using test account: ${addr}\n`);

  console.log(
    `Building real ${IS_MAINNET ? "Mainnet" : "TestNet"} transactions to test against ` +
    `(this submits actual transactions, takes a few seconds)...\n`
  );
  const fake = await createFakeAssetTx();
  const algoPay = await createAlgoPaymentTx();     // used only by Test 5 now (expected to be rejected)
  const usdcPay = await createUsdcSelfPaymentTx(); // used by tests that need a real verifiable payment

  // --- Test 1: fake-token payments must be rejected ------------------------
  console.log("── Test 1: fake (non-USDC) token payments are rejected ──");
  const t1 = await postLog({
    tx_id: fake.txId,
    service_name: "verify-fixes-test-1",
    payer_address: addr,
    pay_to_address: addr,
    amount: fake.amount,
    network: NETWORK_KEY,
  });
  report(
    "Fake ASA transfer rejected for wrong asset ID",
    t1.status === 422 && /asset/i.test(t1.body.reason || ""),
    `status=${t1.status} reason="${t1.body.reason || t1.body.error}"`
  );

  // --- Test 2a: pay_to_address is required ----------------------------------
  console.log("\n── Test 2: receiver must be required and verified ──");
  const t2a = await postLog({
    tx_id: usdcPay.txId,
    service_name: "verify-fixes-test-2a",
    payer_address: addr,
    amount: usdcPay.amount,
    network: NETWORK_KEY,
    // pay_to_address deliberately omitted
  });
  report(
    "Request without pay_to_address rejected at the route (400)",
    t2a.status === 400,
    `status=${t2a.status} error="${t2a.body.error}"`
  );

  // --- Test 2b: wrong receiver rejected, even with a real tx_id -------------
  const wrongAddr = addrToString(algosdk.generateAccount().addr);
  const t2b = await postLog({
    tx_id: usdcPay.txId,
    service_name: "verify-fixes-test-2b",
    payer_address: addr,
    pay_to_address: wrongAddr, // not the real receiver of this transaction
    amount: usdcPay.amount,
    network: NETWORK_KEY,
  });
  report(
    "Wrong receiver rejected despite a real, confirmed tx_id",
    t2b.status === 422 && /receiver/i.test(t2b.body.reason || ""),
    `status=${t2b.status} reason="${t2b.body.reason}"`
  );

  // --- Test 4: registered service_name can't be hijacked -------------------
  console.log("\n── Test 4: a registered service_name can't be hijacked ──");
  const owner = algosdk.generateAccount(); // throwaway -- registering costs no ALGO, it's just a signature
  const ownerAddr = addrToString(owner.addr);
  const serviceName = `verify-fixes-owned-${Date.now()}`;
  const challenge = registrationChallenge(serviceName, ownerAddr);
  const sig = Buffer.from(
    algosdk.signBytes(new TextEncoder().encode(challenge), owner.sk)
  ).toString("base64");

  const regRes = await fetch(`${SERVER}/services/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ service_name: serviceName, pay_to_address: ownerAddr, signature: sig }),
  });
  const regBody = await regRes.json();
  report("Registration with a valid signature succeeds", regRes.status === 201, `status=${regRes.status}`);

  // Now try to log OUR transaction (received by `addr`, NOT `owner.addr`)
  // under that registered name -- this is the exact attack the audit found.
  const t4 = await postLog({
    tx_id: usdcPay.txId,
    service_name: serviceName,
    payer_address: addr,
    pay_to_address: addr, // real receiver of usdcPay.txId -- does NOT match owner.addr
    amount: usdcPay.amount,
    network: NETWORK_KEY,
  });
  report(
    "Logging a payment under someone else's registered service_name is rejected (409)",
    t4.status === 409,
    `status=${t4.status} error="${t4.body.error}"`
  );

  // --- Test 5: native ALGO payments are rejected -- USDC only -------------
  console.log("\n── Test 5: native ALGO payments are rejected (not USDC) ──");
  const t5 = await postLog({
    tx_id: algoPay.txId,
    service_name: "verify-fixes-test-5",
    payer_address: addr,
    pay_to_address: addr, // correct receiver -- isolates the asset-type check specifically
    amount: algoPay.amount,
    network: NETWORK_KEY,
  });
  report(
    "ALGO payment rejected despite matching receiver and amount",
    t5.status === 422 && /(algo|usdc)/i.test(t5.body.reason || ""),
    `status=${t5.status} reason="${t5.body.reason}"`
  );

  console.log(`\n${passed} passed, ${failed} failed.`);
  console.log(
    "\nNote: Test 3 (auto-log correctness) isn't covered here since it needs a real x402 " +
    "payment flow, not a direct /log call. GET /audit/lookup and GET /audit/report are free now " +
    "(no payment, no 402 challenge) -- generating one won't trigger auto-log-settlement.js. Check it " +
    "by running `npm run test-client -- \"/audit/certificate?service=<name>\"` once (still a paid, " +
    "x402-gated route) to produce a real settled payment, then `npm run test-client -- " +
    "\"/audit/lookup?txId=<that tx>\"` (note: txId, not tx_id) to confirm amount/payToAddress are populated."
  );
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Script error:", err);
  process.exit(1);
});
