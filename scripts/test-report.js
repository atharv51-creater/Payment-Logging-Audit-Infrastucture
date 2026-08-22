#!/usr/bin/env node
// scripts/test-report.js
//
// CLI smoke test for GET /audit/report's session-authenticated path (the
// "log in as your own service, no payment" branch -- see src/routes/
// audit.js). Logs in exactly the way scripts/dashboard-login.js does (ARC-14
// signed challenge transaction, mnemonic signed locally, never broadcast --
// see the long comment in src/auth.js for why a transaction instead of raw
// bytes), then immediately uses the resulting session token to call
// /audit/report and prints what comes back.
//
// This only covers the session branch. The OTHER way into /audit/report --
// an X-Admin-Key header for the cross-service view -- has its own script,
// scripts/admin-report.js, for parity with scripts/admin-action.js.
//
// Usage:
//   node scripts/test-report.js <mnemonic-25-words> <service_name> [server-url] [--network testnet|mainnet]
//   (server-url defaults to http://localhost:3000, network defaults to testnet)
//
// Your service_name must already be registered (see scripts/register-service.js)
// to the address derived from this mnemonic ON THAT SAME NETWORK, or login
// will be rejected -- same requirement as scripts/dashboard-login.js.
//
// WARNING: same rule as dashboard-login.js/admin-action.js -- only ever pass
// a TESTNET mnemonic on the command line (shell history, `ps` visibility).
// Login itself never costs anything on either network (it's a zero-ALGO,
// never-broadcast signature check -- see src/auth.js), but the mnemonic
// itself is still real key material.

import algosdk from "algosdk";

// --- CLI argument parsing ---------------------------------------------------
// Same shape as dashboard-login.js/verify-fixes.js/log-test-payment.js:
// positional args in order, --network anywhere among them.
const rawArgs = process.argv.slice(2);
const positional = [];
let NETWORK_KEY = "testnet";
for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg === "--network") {
    NETWORK_KEY = rawArgs[++i];
  } else if (arg.startsWith("--network=")) {
    NETWORK_KEY = arg.slice("--network=".length);
  } else if (!arg.startsWith("--")) {
    positional.push(arg);
  }
}
NETWORK_KEY = NETWORK_KEY === "mainnet" ? "mainnet" : "testnet";

const [mnemonic, serviceName, serverUrlArg] = positional;
const serverUrl = serverUrlArg || "http://localhost:3000";

if (!mnemonic || !serviceName) {
  console.error(
    "Usage: node scripts/test-report.js <mnemonic> <service_name> [server-url] [--network testnet|mainnet]"
  );
  process.exit(1);
}

const { sk, addr } = algosdk.mnemonicToSecretKey(mnemonic.trim());
const address = addr.toString(); // algosdk v3 returns an Address object; stringify once so
                                  // both the URL and the JSON body carry the same plain string.

console.log(`Requesting login challenge for "${serviceName}" (${address}) on ${NETWORK_KEY}...`);

const challengeRes = await fetch(
  `${serverUrl}/auth/challenge?service_name=${encodeURIComponent(serviceName)}&pay_to_address=${encodeURIComponent(address)}&network=${encodeURIComponent(NETWORK_KEY)}`
);
const challengeBody = await challengeRes.json();
if (!challengeRes.ok) {
  console.error(`Failed to get login challenge (${challengeRes.status}):`, challengeBody.error);
  process.exit(1);
}

// challengeBody.unsignedTxn is an unsigned, zero-ALGO, self-to-self
// transaction (ARC-14) -- sign it locally, same as a wallet app would.
// Nothing here is ever broadcast; the server only checks the signature.
const unsignedTxn = algosdk.decodeUnsignedTransaction(Buffer.from(challengeBody.unsignedTxn, "base64"));
const signedTxn = Buffer.from(unsignedTxn.signTxn(sk)).toString("base64");

const loginRes = await fetch(`${serverUrl}/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    service_name: serviceName,
    pay_to_address: address,
    signedTxn,
    nonce: challengeBody.nonce,
  }),
});
const loginBody = await loginRes.json();
if (!loginRes.ok) {
  console.error(`Login failed (${loginRes.status}):`, loginBody.error);
  process.exit(1);
}

console.log(`Logged in as "${loginBody.service_name}". Fetching GET /audit/report ...\n`);

const reportRes = await fetch(`${serverUrl}/audit/report`, {
  headers: { Authorization: `Bearer ${loginBody.token}` },
});
const reportBody = await reportRes.json();
if (!reportRes.ok) {
  console.error(`Report request failed (${reportRes.status}):`, reportBody.error);
  process.exit(1);
}

console.log(JSON.stringify(reportBody, null, 2));
