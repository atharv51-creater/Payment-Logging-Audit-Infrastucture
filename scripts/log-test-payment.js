#!/usr/bin/env node
// scripts/log-test-payment.js
//
// Paying this server's OWN endpoints (via test-client.js) does NOT create
// data for GET /audit/report?service=X. It logs a "self:" self-payment
// instead (see src/middleware/auto-log-settlement.js), and
// src/routes/log.js explicitly refuses to let "self:"-prefixed names be
// logged any other way (isReservedServiceName). That's intentional --
// "service" in this app means a THIRD-PARTY service you're auditing, whose
// payments you report via POST /log after they happen, not this tool itself.
//
// This script does the real flow, for a demo/smoke test:
//   1. Sends a small real USDC payment, from CLIENT_AVM_PRIVATE_KEY's wallet
//      to RESOURCE_SERVER_ALGORAND_ADDRESS (reusing wallet #1 as a stand-in
//      "service" receiving address -- no third wallet needed). Must be USDC
//      specifically -- verify-tx.js rejects plain ALGO outright, this system
//      is USDC-priced only.
//   2. Waits for it to confirm on-chain.
//   3. Calls POST /log to report it under <service_name>, which
//      independently re-verifies it against the indexer before storing it
//      (the exact same check any real integrator's call would go through).
//
// After this, GET /audit/report?service=<service_name> and
// GET /audit/certificate?service=<service_name> will have real data.
//
// Usage:
//   node scripts/log-test-payment.js <service_name> [server-url] [--network testnet|mainnet]
//
// Requires (testnet, the default): CLIENT_AVM_PRIVATE_KEY and
// RESOURCE_SERVER_ALGORAND_ADDRESS set in .env, and that wallet already
// holding testnet USDC (the same wallet test-client.js and
// verify-certificate.js already pay with).
//
// MAINNET (post-audit addition, --network mainnet): mirrors the exact same
// flow 1:1, using CLIENT_AVM_PRIVATE_KEY_MAINNET and
// RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET instead -- a SEPARATE, dedicated
// mainnet wallet pair (see .env.example). This sends REAL USDC. Requires the
// --yes-spend-real-money flag as an explicit confirmation:
//   node scripts/log-test-payment.js my-service --network mainnet --yes-spend-real-money

import "dotenv/config";
import algosdk from "algosdk";
import axios from "axios";
import { networkConfigFor } from "../src/networks.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// LATENCY FIX: algosdk.waitForConfirmation() below only waits for algod (the
// node) to confirm the transaction is in a block -- it says nothing about
// whether Algonode's public INDEXER, which POST /log's verification checks
// against (src/verify-tx.js), has processed that block yet. Indexing lags
// block confirmation by its own margin, and that gap is what used to cause
// a fully real, just-confirmed transaction to come back "not found" the
// instant /log was called. POST_LOG_DELAY_MS gives the indexer a head start
// before we ask it about a transaction it may not have seen yet. This is a
// best-effort delay, not a guarantee -- src/routes/log.js's own short retry
// is the actual safety net for whatever lag remains after this wait.
const POST_LOG_DELAY_MS = 3000;

// --- CLI argument parsing ---------------------------------------------------
// First bare positional arg is service_name, second is server-url; --network
// and --yes-spend-real-money can appear anywhere after that.
const rawArgs = process.argv.slice(2);
const positional = [];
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
    positional.push(arg);
  }
}
NETWORK_KEY = NETWORK_KEY === "mainnet" ? "mainnet" : "testnet";
const IS_MAINNET = NETWORK_KEY === "mainnet";

const serviceName = positional[0];
const SERVER = positional[1] || process.env.SERVER_URL || "http://localhost:3000";

if (!serviceName) {
  console.error("Usage: node scripts/log-test-payment.js <service_name> [server-url] [--network testnet|mainnet]");
  process.exit(1);
}
if (serviceName.startsWith("self:")) {
  console.error('service_name cannot start with "self:" -- that prefix is reserved (see routes/log.js).');
  process.exit(1);
}

if (IS_MAINNET && !confirmedRealMoney) {
  console.error(
    "Refusing to run against mainnet without --yes-spend-real-money.\n\n" +
    "This sends a REAL USDC payment (0.01 USDC, trivial but real) plus a real ALGO network " +
    "fee. If that's what you want:\n\n" +
    "  node scripts/log-test-payment.js " + serviceName + " --network mainnet --yes-spend-real-money\n"
  );
  process.exit(1);
}

const CLIENT_KEY_VAR = IS_MAINNET ? "CLIENT_AVM_PRIVATE_KEY_MAINNET" : "CLIENT_AVM_PRIVATE_KEY";
const PAY_TO_VAR = IS_MAINNET ? "RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET" : "RESOURCE_SERVER_ALGORAND_ADDRESS";
const CLIENT_KEY = process.env[CLIENT_KEY_VAR];
const PAY_TO = process.env[PAY_TO_VAR];

if (!CLIENT_KEY) {
  console.error(`Set ${CLIENT_KEY_VAR} in .env -- this wallet sends the test payment.`);
  process.exit(1);
}
if (!PAY_TO) {
  console.error(`Set ${PAY_TO_VAR} in .env -- it receives the payment, standing in as the audited service.`);
  process.exit(1);
}

const sk = new Uint8Array(Buffer.from(CLIENT_KEY, "base64"));
if (sk.length !== 64) {
  console.error(
    `${CLIENT_KEY_VAR} decodes to ${sk.length} bytes, but a valid secret key is always 64. ` +
    `Run \`npm run get-key -- "that wallet's 25 words"\` and paste only the base64 line it prints.`
  );
  process.exit(1);
}
const senderAddress = algosdk.encodeAddress(sk.slice(32, 64));

const netConfig = networkConfigFor(NETWORK_KEY);
const algod = new algosdk.Algodv2("", netConfig.algodUrl, "");
const AMOUNT_BASE_UNITS = 10000; // 0.01 USDC (6 decimals) -- trivial, just needs to be real

async function main() {
  console.log(`Sending ${AMOUNT_BASE_UNITS} base units of USDC (asset ${netConfig.usdcAssetId}) on ${netConfig.label}${IS_MAINNET ? "  <-- REAL MONEY" : ""}:`);
  console.log(`  ${senderAddress} -> ${PAY_TO}`);

  const suggestedParams = await algod.getTransactionParams().do();
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: senderAddress,
    receiver: PAY_TO,
    amount: AMOUNT_BASE_UNITS,
    assetIndex: netConfig.usdcAssetId,
    note: new TextEncoder().encode(`auditpay-demo-payment:${serviceName}`),
    suggestedParams,
  });

  const { txID, blob } = algosdk.signTransaction(txn, sk);
  await algod.sendRawTransaction(blob).do();
  console.log(`Submitted ${txID}, waiting for confirmation...`);
  await algosdk.waitForConfirmation(algod, txID, 8);
  console.log("Confirmed on-chain.");

  // See POST_LOG_DELAY_MS comment above: give the indexer a head start
  // before reporting the payment, so we're not racing it.
  console.log(`Waiting ${POST_LOG_DELAY_MS}ms for the indexer to catch up...`);
  await sleep(POST_LOG_DELAY_MS);

  console.log(`\nReporting it to POST ${SERVER}/log under service_name="${serviceName}"...`);
  const { data } = await axios.post(`${SERVER}/log`, {
    tx_id: txID,
    service_name: serviceName,
    payer_address: senderAddress,
    pay_to_address: PAY_TO,
    amount: String(AMOUNT_BASE_UNITS),
    asset: "USDC",
    network: netConfig.label,
  });

  console.log("Logged:", data);
  console.log(`\nNow try:`);
  console.log(`  npm run test-client -- "/audit/report?service=${serviceName}"`);
  console.log(`  npm run verify-certificate -- ${serviceName}`);
}

main().catch((err) => {
  const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
  console.error("Failed:", detail);
  if (String(detail).includes("underflow") || String(detail).includes("insufficient")) {
    console.error(
      IS_MAINNET
        ? "(This wallet may be out of mainnet USDC or ALGO for fees -- fund it with real ALGO/USDC.)"
        : "(This wallet may be out of testnet USDC or ALGO for fees -- fund it from a testnet faucet/dispenser.)"
    );
  }
  process.exit(1);
});
