// src/routes/services.js
//
// Lets a service claim a service_name by proving control of the Algorand
// address that name should be attributed to. See src/services.js for how
// the proof works (a signed challenge message, not a password).
//
// Intentionally NOT payment-gated -- registering costs nothing, so there's
// no reason to charge for it, and gating it would just add friction for
// legitimate services trying to protect their own name before anyone else
// (accidentally or otherwise) starts logging payments under it.

import { Router } from "express";
import {
  registerService,
  registrationChallenge,
  issueWalletRegistrationChallenge,
  registerServiceWithSignedTxn,
} from "../services.js";
import { getService } from "../db.js";

export const servicesRouter = Router();

// GET /services/challenge?service_name=...&pay_to_address=...
// Returns the exact string that needs to be signed to register. A
// convenience endpoint so callers don't have to hardcode the challenge
// format themselves -- see scripts/register-service.js for a full example.
servicesRouter.get("/services/challenge", (req, res) => {
  const { service_name, pay_to_address } = req.query;
  if (!service_name || !pay_to_address) {
    return res.status(400).json({ error: "service_name and pay_to_address query params are required" });
  }
  res.json({ challenge: registrationChallenge(service_name, pay_to_address) });
});

// POST /services/register
// Body: { service_name, pay_to_address, signature (base64) }
servicesRouter.post("/services/register", (req, res) => {
  const { service_name, pay_to_address, signature } = req.body || {};
  const result = registerService({ service_name, pay_to_address, signature });
  if (!result.ok) {
    return res.status(result.status).json({ error: result.error });
  }
  res.status(result.status).json({ service: result.service });
});

// GET /services/wallet-challenge?service_name=...&pay_to_address=...&network=...
// Additive alternative to GET /services/challenge above -- returns an
// UNSIGNED transaction (base64) instead of a raw string, because Pera and
// Defly don't expose raw-byte ("sign this message") signing through
// @txnlab/use-wallet-react, only Lute does. Signing a throwaway zero-ALGO
// transaction IS supported by all three, the same way dashboard login
// works (see src/auth.js). Existing GET /services/challenge is unchanged
// and still works for the CLI script / admin reassignment flow.
servicesRouter.get("/services/wallet-challenge", async (req, res) => {
  const { service_name, pay_to_address, network } = req.query;
  if (!service_name || !pay_to_address) {
    return res.status(400).json({ error: "service_name and pay_to_address query params are required" });
  }
  try {
    const result = await issueWalletRegistrationChallenge(service_name, pay_to_address, network);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ unsignedTxn: result.unsignedTxn, nonce: result.nonce });
  } catch (err) {
    res.status(502).json({ error: `Could not build registration transaction: ${err.message}` });
  }
});

// POST /services/register-wallet
// Body: { service_name, pay_to_address, signedTxn (base64), nonce }
// Additive alternative to POST /services/register above -- same claim
// rules (first registration wins, idempotent for the same address, 409 for
// a conflicting one), proven via a signed transaction instead of a raw
// signBytes signature. Existing POST /services/register is unchanged.
servicesRouter.post("/services/register-wallet", (req, res) => {
  const { service_name, pay_to_address, signedTxn, nonce } = req.body || {};
  const result = registerServiceWithSignedTxn({ service_name, pay_to_address, signedTxn, nonce });
  if (!result.ok) {
    return res.status(result.status).json({ error: result.error });
  }
  res.status(result.status).json({ service: result.service });
});

// GET /services/:name
// Public lookup -- confirms who a service_name is actually bound to, so
// anyone (a buyer, a partner, a curious competitor) can check attribution
// themselves instead of trusting a label in an audit report.
servicesRouter.get("/services/:name", (req, res) => {
  const service = getService.get(req.params.name);
  if (!service) {
    return res.status(404).json({ error: "Not registered" });
  }
  res.json({ service });
});
