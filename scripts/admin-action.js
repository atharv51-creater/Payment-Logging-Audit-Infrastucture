#!/usr/bin/env node
// scripts/admin-action.js
//
// Thin CLI over the admin routes. Two different trust models:
//
//   revoke, approve, block -- ADMIN_API_KEY alone is enough (see
//               routes/admin.js for why: none of these three can cause a
//               false attribution -- revoke/block only remove permission,
//               approve only grants permission on an identity that's
//               already been proven by that client's own signature).
//   reassign -- ADMIN_API_KEY is NOT enough by itself. This still has to
//               sign registrationChallenge() with the CLAIMED NEW OWNER's
//               own mnemonic, exactly like scripts/register-service.js
//               does for normal registration -- the admin key only bypasses
//               the "already taken" lock, it never asserts an attribution
//               nobody proved.
//
// Usage:
//   node scripts/admin-action.js revoke   <service_name> [reason]
//   node scripts/admin-action.js approve  <service_name> [reason]
//   node scripts/admin-action.js block    <service_name> [reason]
//   node scripts/admin-action.js reassign <service_name> <new-owner-mnemonic> [reason] [server-url]
//
// Examples:
//   node scripts/admin-action.js revoke acme-corp "confirmed squat, no counter-claim yet"
//   node scripts/admin-action.js approve widgetco "onboarding, capacity available"
//   node scripts/admin-action.js block widgetco "over capacity, revisit next quarter"
//   node scripts/admin-action.js reassign acme-corp "abandon ability ... about" "verified via acme.com support ticket #482"
//
// WARNING: same rule as scripts/register-service.js -- only ever pass a
// TESTNET mnemonic on the command line (shell history, `ps` visibility).
// For a real claimant, have THEM sign via GET /services/challenge with
// their own wallet app and send you just the resulting signature instead
// of their mnemonic -- this script's local-signing convenience is meant for
// testing the flow, not for handling a real company's key material.
import "dotenv/config";
import algosdk from "algosdk";
import { registrationChallenge } from "../src/services.js";

const SERVER = process.env.SERVER_URL || "http://localhost:3000";
const ADMIN_KEY = process.env.ADMIN_API_KEY;

const [, , action, serviceName, ...rest] = process.argv;
const ACTIONS = ["revoke", "approve", "block", "reassign"];

if (!ADMIN_KEY) {
  console.error("ADMIN_API_KEY is not set in .env -- admin routes are disabled until it is.");
  process.exit(1);
}

if (!action || !serviceName || !ACTIONS.includes(action)) {
  console.error("Usage:");
  console.error("  node scripts/admin-action.js revoke   <service_name> [reason]");
  console.error("  node scripts/admin-action.js approve  <service_name> [reason]");
  console.error("  node scripts/admin-action.js block    <service_name> [reason]");
  console.error("  node scripts/admin-action.js reassign <service_name> <new-owner-mnemonic> [reason] [server-url]");
  process.exit(1);
}

let path, body, serverUrl;

if (action === "revoke" || action === "approve" || action === "block") {
  const [reason, serverUrlArg] = rest;
  path = `/admin/services/${encodeURIComponent(serviceName)}/${action}`;
  body = { reason };
  serverUrl = serverUrlArg || SERVER;
} else {
  const [mnemonic, reason, serverUrlArg] = rest;
  if (!mnemonic) {
    console.error(
      "reassign requires the new owner's mnemonic: node scripts/admin-action.js reassign <service_name> <mnemonic> [reason] [server-url]"
    );
    process.exit(1);
  }
  const { sk, addr } = algosdk.mnemonicToSecretKey(mnemonic.trim());
  // See scripts/register-service.js's comment on why .toString() is
  // required here -- algosdk v3's `addr` is an object, not a plain string.
  const addrStr = addr.toString();
  const challenge = registrationChallenge(serviceName, addrStr);
  const signature = Buffer.from(
    algosdk.signBytes(new TextEncoder().encode(challenge), sk)
  ).toString("base64");

  console.log(`Reassigning "${serviceName}" -> ${addrStr} (signature verified locally, sending to server) ...`);
  path = `/admin/services/${encodeURIComponent(serviceName)}/reassign`;
  body = { pay_to_address: addrStr, signature, reason };
  serverUrl = serverUrlArg || SERVER;
}

const res = await fetch(`${serverUrl}${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
  body: JSON.stringify(body),
});
const responseBody = await res.json();
if (!res.ok) {
  console.error(`Failed (${res.status}):`, responseBody.error);
  process.exit(1);
}
console.log(responseBody);
