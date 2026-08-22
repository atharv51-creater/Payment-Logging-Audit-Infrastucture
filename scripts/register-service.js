#!/usr/bin/env node
// scripts/register-service.js
//
// Claims a service_name for a specific Algorand wallet by proving you
// control it: signs a challenge message with the wallet's private key
// locally, and submits only the resulting signature to POST
// /services/register. The mnemonic and private key never leave this
// process -- the server only ever sees the address and the signature.
//
// Usage:
//   node scripts/register-service.js <mnemonic-25-words> <service_name> [server-url]
//
// Example:
//   node scripts/register-service.js "abandon ability ... about" "my-startup" http://localhost:3000
//
// WARNING: same rule as scripts/mnemonic-to-key.js -- only ever pass a
// TESTNET mnemonic on the command line. It lands in shell history and is
// visible to other processes via `ps` while this runs. For MainNet
// registration, sign the challenge (from GET /services/challenge) with a
// real wallet app's "sign message" feature instead of this script.
import algosdk from "algosdk";
import { registrationChallenge } from "../src/services.js";

const [, , mnemonic, serviceName, serverUrlArg] = process.argv;
const serverUrl = serverUrlArg || "http://localhost:3000";
if (!mnemonic || !serviceName) {
  console.error("Usage: node scripts/register-service.js <mnemonic> <service_name> [server-url]");
  process.exit(1);
}

const { sk, addr } = algosdk.mnemonicToSecretKey(mnemonic.trim());

// algosdk v3 returns `addr` as an Address *object*, not a plain string.
// Template-literal interpolation (`${addr}`) calls .toString() implicitly
// and looks fine, but JSON.stringify() does NOT call .toString() -- it was
// silently serializing the object's internal fields instead of the base32
// address, which is why the server's algosdk.isValidAddress() check failed
// even though the printed address looked correct. Stringify once, up front,
// and use this everywhere below instead of the raw `addr` object.
const addrStr = addr.toString();

const challenge = registrationChallenge(serviceName, addrStr);
const signature = Buffer.from(
  algosdk.signBytes(new TextEncoder().encode(challenge), sk)
).toString("base64");

console.log(`Registering "${serviceName}" -> ${addrStr} ...`);
const res = await fetch(`${serverUrl}/services/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ service_name: serviceName, pay_to_address: addrStr, signature }),
});
const body = await res.json();
if (!res.ok) {
  console.error(`Failed (${res.status}):`, body.error);
  process.exit(1);
}
console.log("Registered:", body.service);
console.log(
  `\nFrom now on, POST /log will only accept payments to ${addrStr} as revenue for "${serviceName}".`
);
