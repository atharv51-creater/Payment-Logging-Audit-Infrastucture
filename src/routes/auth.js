// src/routes/auth.js
// Free routes -- logging in costs nothing, same reasoning as
// routes/services.js not charging for registration. See src/auth.js for the
// actual signature-verification logic.

import { Router } from "express";
import { issueLoginChallenge, login } from "../auth.js";

export const authRouter = Router();

// GET /auth/challenge?service_name=...&pay_to_address=...&network=testnet
authRouter.get("/auth/challenge", async (req, res) => {
  const { service_name, pay_to_address, network } = req.query;
  if (!service_name || !pay_to_address) {
    return res.status(400).json({ error: "service_name and pay_to_address query params are required" });
  }
  try {
    const result = await issueLoginChallenge(service_name, pay_to_address, network);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ unsignedTxn: result.unsignedTxn, nonce: result.nonce });
  } catch (err) {
    res.status(502).json({ error: `Could not build login transaction: ${err.message}` });
  }
});

// POST /auth/login  { service_name, pay_to_address, signedTxn, nonce }
authRouter.post("/auth/login", (req, res) => {
  const result = login(req.body || {});
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json({ token: result.token, service_name: result.service_name, expiresAt: result.expiresAt });
});
