// scripts/test-client.js
// Run this AFTER your server is running, to actually make a real payment
// against your own gated endpoint. This is your "does the plumbing work"
// smoke test — get this working first, before anything else.
//
// GET-only (see api.get() below) -- so of the routes that are still
// actually x402-paid, GET /audit/certificate is the one this can exercise.
// GET /audit/lookup and GET /audit/report are free now (see
// src/routes/audit.js): pointing this at either won't trigger a payment at
// all -- lookup just answers directly, and report will 401 (it needs a
// session token or admin key, which this client doesn't send).
//
// Usage:
//   1. Fill CLIENT_AVM_PRIVATE_KEY in .env with a funded testnet account's
//      mnemonic/private key (this wallet needs testnet ALGO + testnet USDC).
//   2. npm run test-client -- <path-to-call> e.g. "/audit/certificate?service=demo"

import "dotenv/config";
import axios from "axios";
import { wrapAxiosWithPayment, x402Client } from "@x402-avm/axios";
import { registerExactAvmScheme } from "@x402-avm/avm/exact/client";
import { toClientAvmSigner } from "@x402-avm/avm";

const BASE_URL = process.env.SERVER_URL || "http://localhost:3000";
const PRIVATE_KEY = process.env.CLIENT_AVM_PRIVATE_KEY;
const targetPath = process.argv[2] || "/audit/certificate?service=demo";

if (!PRIVATE_KEY) {
  console.error("Set CLIENT_AVM_PRIVATE_KEY in .env — this is the paying wallet's key.");
  process.exit(1);
}

const signer = toClientAvmSigner(PRIVATE_KEY);
const client = new x402Client();
registerExactAvmScheme(client, { signer });

const api = wrapAxiosWithPayment(axios.create({ baseURL: BASE_URL }), client);

console.log(`Calling ${BASE_URL}${targetPath} — will pay automatically if a 402 comes back...`);

function decodeHeaderIfPresent(headers, name) {
  const raw = headers?.[name];
  if (!raw) return null;
  try {
    return JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
  } catch {
    return raw; // wasn't base64/JSON — show it as-is
  }
}

try {
  const res = await api.get(targetPath);
  console.log("Success. Response:");
  console.log(JSON.stringify(res.data, null, 2));
} catch (err) {
  const status = err.response?.status;
  const headers = err.response?.headers || {};

  console.error(`Request failed${status ? ` (HTTP ${status})` : ""}.`);

  // The library puts the actionable detail in a response header, not the
  // body — mirrors what curl -i showed us on the initial 402.
  const paymentRequired = decodeHeaderIfPresent(headers, "payment-required");
  const paymentResponse = decodeHeaderIfPresent(headers, "payment-response");
  if (paymentRequired) console.error("PAYMENT-REQUIRED header:", JSON.stringify(paymentRequired, null, 2));
  if (paymentResponse) console.error("PAYMENT-RESPONSE header:", JSON.stringify(paymentResponse, null, 2));
  if (!paymentRequired && !paymentResponse) {
    console.error("Response headers:", headers);
    console.error("Response body:", err.response?.data);
  }
  console.error("Underlying error message:", err.message);
  process.exit(1);
}
