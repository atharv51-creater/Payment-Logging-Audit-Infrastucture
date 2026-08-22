// src/auth.js
//
// The company dashboard needs SOME notion of "logged in as service X" --
// but building a username/password system (and asking teams to store yet
// another password) is unnecessary work when this project already has a
// working proof-of-wallet-control mechanism: the same signed-challenge
// pattern used in src/services.js for registration.
//
// Login flow (ARC-14: "Authorization and Authentication using transactions"):
//   1. GET  /auth/challenge?service_name=X&pay_to_address=Y
//        -> server checks X is registered to Y (see services.js), then
//           mints a random, short-lived, single-use nonce, builds an
//           UNSIGNED, zero-ALGO, self-to-self payment transaction carrying
//           that nonce in its note field, and returns it (msgpack, base64)
//           for the wallet to sign.
//   2. The dashboard passes that transaction to the connected wallet
//      (Pera/Defly/Lute via @txnlab/use-wallet-react's `signTransactions`)
//      -- the SAME call your payment flow already uses. This pops a normal
//      "approve transaction" prompt; nothing is broadcast to the network.
//   3. POST /auth/login { service_name, pay_to_address, signedTxn }
//        -> server decodes the signed txn, checks it matches the exact
//           unsigned txn it issued (same nonce, sender, zero amount, no
//           rekey/close-out), verifies the signature over it, marks the
//           nonce used, and issues a session token.
//
// Why a transaction instead of raw bytes: Algorand wallet apps deliberately
// don't expose "sign arbitrary bytes" in their connect/dApp APIs (only
// `signTransactions`), specifically so a malicious site can't get a user to
// blind-sign something that looks like nothing but could be replayed
// elsewhere. Transaction signing is what's actually supported end-to-end by
// wallet UIs, so login now uses that -- no CLI, no pasted mnemonic.
//
// Unlike registrationChallenge() (deliberately static/deterministic, since
// registration is a one-time idempotent claim), a login challenge MUST NOT
// be reusable -- otherwise anyone who ever saw one valid signature (e.g. in
// a server log, a browser history, a screen-share) could log in forever.
// The nonce + single-use + expiry below is what closes that gap. The
// zero-amount/self-to-self/no-rekey/no-close-out checks in login() below
// close a second gap: without them, a signed "login" transaction would just
// be a normal signed payment transaction that could be broadcast for real.

import { randomBytes } from "node:crypto";
import algosdk from "algosdk";
import nacl from "tweetnacl";
import { getService } from "./db.js";
import { networkConfigFor, resolveNetworkKey, mainnetEnabled } from "./networks.js";
import { checkApproval, requireApprovedService } from "./services.js";
import {
  insertNonce,
  getNonce,
  markNonceUsed,
  insertSession,
  getSession,
} from "./db.js";

const NONCE_TTL_MS = 5 * 60 * 1000; // 5 minutes -- long enough to run a CLI script, short enough to matter
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function isoIn(ms) {
  return new Date(Date.now() + ms).toISOString();
}

function isExpired(isoString) {
  return new Date(isoString).getTime() < Date.now();
}

const LOGIN_NOTE_PREFIX = "auditpay-audit-dashboard-login:";

export async function issueLoginChallenge(service_name, pay_to_address, network) {
  const service = getService.get(service_name);
  if (!service) {
    return {
      ok: false,
      status: 404,
      error: `"${service_name}" is not registered yet -- register "${service_name}" from the dashboard first.`,
    };
  }
  if (service.pay_to_address !== pay_to_address) {
    return {
      ok: false,
      status: 403,
      error: `"${service_name}" is registered to a different address than the one provided.`,
    };
  }

  // SECURITY GATE: being registered proves WHO owns this name, not that an
  // operator has let them in -- that's what REQUIRE_APPROVED_SERVICE (see
  // services.js) is for. /log already refuses unapproved services; login
  // used to skip this check entirely, so a service could register itself
  // and immediately sign in to the dashboard (empty, since it has no
  // approved log data, but still a live session) despite never having been
  // approved -- same bug class as the mainnet gate right below, just for
  // approval instead of network. Gating here, before a challenge is ever
  // issued, means an unapproved service can't get far enough to produce a
  // signature worth checking at POST /auth/login at all.
  if (requireApprovedService()) {
    const approval = checkApproval(service_name);
    if (!approval.approved) {
      return { ok: false, status: 403, error: approval.reason };
    }
  }

  // SECURITY GATE (post-audit): mirrors the same opt-in check anchorHash()
  // and GET /audit/certificate already apply -- mainnet must be explicitly
  // turned on (by setting RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET) before
  // this server will build a mainnet-context transaction for ANYONE,
  // unauthenticated, on request. Without this, an operator who left
  // mainnet disabled would still have this public endpoint happily hand
  // back mainnet-flavored unsigned transactions.
  if (resolveNetworkKey(network) === "mainnet" && !mainnetEnabled()) {
    return {
      ok: false,
      status: 403,
      error:
        "Mainnet login is disabled on this server -- set RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET " +
        "and RESOURCE_SERVER_ALGORAND_PRIVATE_KEY_MAINNET in .env to enable it, then restart the server.",
    };
  }

  const nonce = randomBytes(16).toString("hex");
  insertNonce.run({
    nonce,
    service_name,
    pay_to_address,
    expires_at: isoIn(NONCE_TTL_MS),
  });

  // Build an UNSIGNED, zero-ALGO, self-to-self transaction. The wallet signs
  // it (ARC-14 pattern) to prove control of `pay_to_address`; it is never
  // broadcast -- login() below only checks the signature, it never calls
  // sendRawTransaction.
  const netConfig = networkConfigFor(network);
  const algod = new algosdk.Algodv2("", netConfig.algodUrl, "");
  const suggestedParams = await algod.getTransactionParams().do();

  const note = new TextEncoder().encode(`${LOGIN_NOTE_PREFIX}${service_name}:${nonce}`);

  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: pay_to_address,
    receiver: pay_to_address,
    amount: 0,
    note,
    suggestedParams,
  });

  return {
    ok: true,
    status: 200,
    // Unsigned txn, msgpack-encoded then base64'd -- this is the shape
    // signTransactions() from @txnlab/use-wallet-react expects as input.
    unsignedTxn: Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString("base64"),
    nonce,
  };
}

export function login({ service_name, pay_to_address, signedTxn, nonce }) {
  if (!service_name || !pay_to_address || !signedTxn || !nonce) {
    return {
      ok: false,
      status: 400,
      error: "service_name, pay_to_address, signedTxn, and nonce are all required",
    };
  }

  const nonceRow = getNonce.get(nonce);
  if (!nonceRow) {
    return { ok: false, status: 400, error: "Unknown nonce -- request a fresh challenge from GET /auth/challenge" };
  }
  if (nonceRow.used) {
    return { ok: false, status: 400, error: "This login challenge has already been used -- request a new one" };
  }
  if (isExpired(nonceRow.expires_at)) {
    return { ok: false, status: 400, error: "This login challenge has expired -- request a new one" };
  }
  if (nonceRow.service_name !== service_name || nonceRow.pay_to_address !== pay_to_address) {
    return { ok: false, status: 400, error: "Nonce does not match the provided service_name/pay_to_address" };
  }

  let decoded;
  try {
    decoded = algosdk.decodeSignedTransaction(Buffer.from(signedTxn, "base64"));
  } catch (err) {
    return { ok: false, status: 400, error: `Could not decode signed transaction: ${err.message}` };
  }

  const txn = decoded.txn;

  // These checks are what stop a signed "login" transaction from being
  // usable as a real payment: it must be a no-op that only proves key
  // ownership, never move funds, and never change account state.
  const sender = algosdk.encodeAddress(txn.sender.publicKey);
  const receiver = txn.payment ? algosdk.encodeAddress(txn.payment.receiver.publicKey) : null;
  const amount = txn.payment ? txn.payment.amount : null;

  if (txn.type !== "pay") {
    return { ok: false, status: 400, error: "Login transaction must be a payment transaction" };
  }
  if (sender !== pay_to_address || receiver !== pay_to_address) {
    return { ok: false, status: 400, error: "Login transaction must be a self-payment from pay_to_address to itself" };
  }
  if (amount !== 0n && amount !== 0) {
    return { ok: false, status: 400, error: "Login transaction must transfer 0 ALGO" };
  }
  if (txn.rekeyTo || (txn.payment && txn.payment.closeRemainderTo)) {
    return { ok: false, status: 400, error: "Login transaction must not rekey or close out the account" };
  }

  const expectedNote = `${LOGIN_NOTE_PREFIX}${service_name}:${nonce}`;
  const actualNote = txn.note ? new TextDecoder().decode(txn.note) : "";
  if (actualNote !== expectedNote) {
    return { ok: false, status: 400, error: "Login transaction note does not match the issued challenge" };
  }

  // algosdk's own verifyBytes() is for signBytes()-style raw messages only
  // (it prepends its own "MX" domain-separation prefix internally), so it
  // is NOT the right tool for a transaction signature -- transactions are
  // signed over a different, "TX"-prefixed byte sequence, which
  // Transaction#bytesToSign() produces correctly. Verify with tweetnacl
  // (algosdk's own underlying signing library) directly against that.
  let signatureValid;
  try {
    if (!decoded.sig) {
      signatureValid = false;
    } else {
      const msg = txn.bytesToSign();
      signatureValid = nacl.sign.detached.verify(msg, decoded.sig, txn.sender.publicKey);
    }
  } catch (err) {
    return { ok: false, status: 400, error: `Could not verify signature: ${err.message}` };
  }

  if (!signatureValid) {
    return { ok: false, status: 401, error: "Signature does not match pay_to_address for this challenge" };
  }

  markNonceUsed.run(nonce);

  const token = randomBytes(32).toString("hex");
  insertSession.run({
    token,
    service_name,
    pay_to_address,
    expires_at: isoIn(SESSION_TTL_MS),
  });

  return { ok: true, status: 200, token, service_name, expiresAt: isoIn(SESSION_TTL_MS) };
}

/**
 * Express middleware: requires `Authorization: Bearer <token>`, resolves it
 * to a service_name via the sessions table, and attaches req.serviceName.
 * Every dashboard data route (src/routes/dashboard.js) uses this to scope
 * results to the logged-in company only -- this is what makes "a company
 * only ever sees its own data" actually true, not just a UI convention.
 */
export function requireSession(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: "Missing Authorization: Bearer <token> header" });
  }

  const session = getSession.get(token);
  if (!session) {
    return res.status(401).json({ error: "Invalid session token" });
  }
  if (isExpired(session.expires_at)) {
    return res.status(401).json({ error: "Session expired -- please log in again" });
  }

  req.serviceName = session.service_name;
  req.payToAddress = session.pay_to_address;
  next();
}
