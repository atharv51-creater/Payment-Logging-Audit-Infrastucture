#!/usr/bin/env node
// scripts/dashboard-login.js
//
// CLI fallback for logging in (e.g. headless/CI checks with no browser
// wallet available). Most users should log in from the dashboard itself:
// clicking "Connect Wallet" there uses the same ARC-14 signed-transaction
// flow as this script, via Pera/Defly/Lute, with no terminal or mnemonic
// needed -- see public/js/login.js (built from client/src/pages/login.js).
//
// This script signs a one-time challenge TRANSACTION locally with your
// wallet's private key -- the mnemonic never leaves this process, same as
// scripts/register-service.js. Prints a session token; paste that into the
// dashboard's "session token" field to view your scoped data.
//
// Nothing here is ever broadcast to the network -- the server only checks
// the signature (see login() in src/auth.js, which never calls
// sendRawTransaction). So unlike verify-fixes.js and log-test-payment.js,
// --network mainnet costs no real ALGO/USDC and needs no
// --yes-spend-real-money confirmation.
//
// Usage:
//   node scripts/dashboard-login.js <mnemonic-25-words> <service_name> [server-url] [--network testnet|mainnet]
//   (server-url defaults to http://localhost:3000, network defaults to testnet)
//
// Your service_name must already be registered (see scripts/register-service.js)
// to the address derived from this mnemonic ON THAT SAME NETWORK, or login
// will be rejected.

import algosdk from "algosdk";

// --- CLI argument parsing ---------------------------------------------------
// Positional args are mnemonic, service_name, and an optional server-url, in
// that order; --network <value> (or --network=<value>) can appear anywhere
// among them. Mirrors the parsing already used in verify-fixes.js and
// log-test-payment.js so all three scripts behave the same way.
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
  console.error("Usage: node scripts/dashboard-login.js <mnemonic> <service_name> [server-url] [--network testnet|mainnet]");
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
  console.error(`Failed to get challenge (${challengeRes.status}):`, challengeBody.error);
  process.exit(1);
}

// challengeBody.unsignedTxn is an unsigned, zero-ALGO, self-to-self
// transaction (ARC-14) -- sign it locally, same as a wallet app would.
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

console.log(`\nLogged in as "${loginBody.service_name}". Session token (valid ~24h):\n`);
console.log(loginBody.token);
console.log(`\nPaste this into the dashboard's login screen at ${serverUrl}`);
