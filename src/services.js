// src/services.js
//
// Binds a service_name to a specific Algorand address, so POST /log can't
// accept a payment claim under a service_name unless the payment actually
// went to that service's own registered wallet.
//
// WHY THIS EXISTS: without it, requiring pay_to_address (see verify-tx.js)
// stops someone from *omitting* the receiver to forge a claim, but it
// doesn't stop them from claiming a service_name that isn't theirs while
// sending funds to an address they DO control. Anyone could still self-pay
// a trivial transaction and log it as "revenue" for a competitor's name.
// Registration closes that: a service_name can only ever be attributed to
// the one address that proved it controls that name.
//
// Ownership is proven with a signature, not a password: to register
// `service_name`, you sign a fixed challenge string with the private key of
// the address you're claiming, using algosdk's standard arbitrary-message
// signing (signBytes / verifyBytes -- the same primitive wallets like Pera
// expose for "sign this message" flows, e.g. Sign-In-With-Algorand). We
// never see or need the private key itself, only the resulting signature.
//
// First registration wins. A service_name can't be re-registered by a
// different address once it's taken -- otherwise anyone could just
// re-register a competitor's name to point at themselves, which would
// defeat the whole point.

import { randomBytes } from "node:crypto";
import algosdk from "algosdk";
import nacl from "tweetnacl";
import {
  getService,
  insertService,
  updateService,
  deleteService,
  setServiceApproval,
  insertAdminAction,
  insertRegistrationNonce,
  getRegistrationNonce,
  markRegistrationNonceUsed,
} from "./db.js";
import { networkConfigFor, resolveNetworkKey, mainnetEnabled } from "./networks.js";

// The auto-log middleware (src/middleware/auto-log-settlement.js) labels this
// server's own self-referential audit entries with a "self:<route>"
// service_name, e.g. "self:/audit/report" -- an internal convention, not a
// real registerable service. Without reserving it, an external caller could
// register (or just /log under) a "self:..." name pointing at THEIR OWN
// address, then submit their own real, verifiable payments under that
// label. Those would pass every other check -- they're genuine on-chain
// payments -- but they'd be indistinguishable at a glance from this
// server's own dogfooded self-payments in /audit/report, and registering
// the name first would upgrade planted entries from "unverified" to
// "registered" (more convincing) while permanently blocking this server's
// operator from ever registering it to their own real address later
// (registration is first-come, with no override). Reserved here so both
// the registration path and the direct /log path are covered from one
// place.
const RESERVED_SERVICE_NAME_PREFIX = "self:";

export function isReservedServiceName(service_name) {
  return typeof service_name === "string" && service_name.startsWith(RESERVED_SERVICE_NAME_PREFIX);
}

// The exact bytes that must be signed to register `service_name` as
// `pay_to_address`. Binding both values into the challenge means a
// signature can't be replayed to register a different name or address than
// the one it was actually signed for.
export function registrationChallenge(service_name, pay_to_address) {
  return `auditpay-audit-service-registration:${service_name}:${pay_to_address}`;
}

/**
 * @param {object} params
 * @param {string} params.service_name
 * @param {string} params.pay_to_address - the address being claimed
 * @param {string} params.signature      - base64-encoded signature over
 *                                          registrationChallenge(), produced
 *                                          by signing with pay_to_address's
 *                                          private key
 * @returns {{ ok: boolean, status: number, error?: string, service?: object }}
 */
export function registerService({ service_name, pay_to_address, signature }) {
  if (!service_name || !pay_to_address || !signature) {
    return { ok: false, status: 400, error: "service_name, pay_to_address, and signature are required" };
  }

  if (isReservedServiceName(service_name)) {
    return {
      ok: false,
      status: 400,
      error:
        `service_name cannot start with "${RESERVED_SERVICE_NAME_PREFIX}" -- that prefix is reserved ` +
        `for this server's own auto-logged self-payments and can't be registered by an external caller.`,
    };
  }

  if (!algosdk.isValidAddress(pay_to_address)) {
    return { ok: false, status: 400, error: "pay_to_address is not a valid Algorand address" };
  }

  const existing = getService.get(service_name);
  if (existing) {
    if (existing.pay_to_address === pay_to_address) {
      return { ok: true, status: 200, service: existing }; // already registered to this same address -- idempotent
    }
    return {
      ok: false,
      status: 409,
      error: `service_name "${service_name}" is already registered to a different address`,
    };
  }

  let signatureValid;
  try {
    const challenge = new TextEncoder().encode(registrationChallenge(service_name, pay_to_address));
    const sigBytes = Buffer.from(signature, "base64");
    signatureValid = algosdk.verifyBytes(challenge, sigBytes, pay_to_address);
  } catch (err) {
    return { ok: false, status: 400, error: `Could not verify signature: ${err.message}` };
  }

  if (!signatureValid) {
    return {
      ok: false,
      status: 401,
      error:
        "Signature does not match pay_to_address for the expected challenge message -- " +
        "registration proves you control the address's private key, not just that you typed it in. " +
        "GET /services/challenge to see the exact string that needs to be signed.",
    };
  }

  insertService.run({ service_name, pay_to_address });
  return { ok: true, status: 201, service: getService.get(service_name) };
}

// --- wallet-based registration (ARC-14, mirrors src/auth.js's login) ------
//
// ADDITIVE path, alongside registerService()/registrationChallenge() above --
// those are untouched and still work exactly as before (scripts/register-
// service.js, reassignService(), and scripts/admin-action.js all still use
// the original signBytes challenge). This second path exists because
// signBytes/verifyBytes (arbitrary message signing) is NOT exposed by
// Pera or Defly's connect API -- only Lute currently supports ARC-60 data
// signing via @txnlab/use-wallet-react (confirmed against the library's
// current docs, not assumed). Login solved the same problem by having the
// wallet sign a throwaway zero-ALGO transaction instead of a raw string,
// since every wallet DOES support signTransactions -- this applies the
// identical pattern to registration, so it can also be done from the
// dashboard UI rather than only the CLI, for any connected wallet.
//
// Nothing here changes what "registered" means or how a name is claimed --
// same reserved-prefix rule, same first-registration-wins/idempotent/
// conflict rule as registerService() above, same "signature proves control
// of pay_to_address" requirement. Only the mechanics of the proof itself
// differ (transaction signature vs. raw-byte signature), plus this path
// requires a short-lived single-use nonce (registration_nonces, separate
// table from login_nonces) the same way login does, since a transaction
// challenge -- unlike registrationChallenge()'s static string -- must not
// be replayable indefinitely.

const WALLET_REGISTRATION_NOTE_PREFIX = "auditpay-audit-service-registration-wallet:";
const REGISTRATION_NONCE_TTL_MS = 5 * 60 * 1000; // 5 minutes, same window as login

function isoIn(ms) {
  return new Date(Date.now() + ms).toISOString();
}

function isExpired(isoString) {
  return new Date(isoString).getTime() < Date.now();
}

/**
 * GET-side of the wallet registration flow: mints a nonce and returns an
 * UNSIGNED, zero-ALGO, self-to-self transaction for the connected wallet to
 * sign. Never broadcast -- registerServiceWithSignedTxn() below only checks
 * the signature.
 */
export async function issueWalletRegistrationChallenge(service_name, pay_to_address, network) {
  if (!service_name || !pay_to_address) {
    return { ok: false, status: 400, error: "service_name and pay_to_address are required" };
  }

  if (isReservedServiceName(service_name)) {
    return {
      ok: false,
      status: 400,
      error:
        `service_name cannot start with "${RESERVED_SERVICE_NAME_PREFIX}" -- that prefix is reserved ` +
        `for this server's own auto-logged self-payments and can't be registered by an external caller.`,
    };
  }

  if (!algosdk.isValidAddress(pay_to_address)) {
    return { ok: false, status: 400, error: "pay_to_address is not a valid Algorand address" };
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
        "Mainnet wallet registration is disabled on this server -- set RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET " +
        "and RESOURCE_SERVER_ALGORAND_PRIVATE_KEY_MAINNET in .env to enable it, then restart the server.",
    };
  }

  const nonce = randomBytes(16).toString("hex");
  insertRegistrationNonce.run({
    nonce,
    service_name,
    pay_to_address,
    expires_at: isoIn(REGISTRATION_NONCE_TTL_MS),
  });

  const netConfig = networkConfigFor(network);
  const algod = new algosdk.Algodv2("", netConfig.algodUrl, "");
  const suggestedParams = await algod.getTransactionParams().do();

  const note = new TextEncoder().encode(`${WALLET_REGISTRATION_NOTE_PREFIX}${service_name}:${nonce}`);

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
    unsignedTxn: Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString("base64"),
    nonce,
  };
}

/**
 * POST-side: verifies the signed challenge transaction, then applies the
 * exact same claim rules as registerService() (reserved-prefix, first-
 * registration-wins, idempotent-same-address, conflict-different-address).
 * That tail is intentionally duplicated rather than shared with
 * registerService() above -- it guarantees this addition cannot change
 * registerService()'s existing behavior for its existing callers.
 */
export function registerServiceWithSignedTxn({ service_name, pay_to_address, signedTxn, nonce }) {
  if (!service_name || !pay_to_address || !signedTxn || !nonce) {
    return {
      ok: false,
      status: 400,
      error: "service_name, pay_to_address, signedTxn, and nonce are all required",
    };
  }

  if (isReservedServiceName(service_name)) {
    return {
      ok: false,
      status: 400,
      error:
        `service_name cannot start with "${RESERVED_SERVICE_NAME_PREFIX}" -- that prefix is reserved ` +
        `for this server's own auto-logged self-payments and can't be registered by an external caller.`,
    };
  }

  if (!algosdk.isValidAddress(pay_to_address)) {
    return { ok: false, status: 400, error: "pay_to_address is not a valid Algorand address" };
  }

  const nonceRow = getRegistrationNonce.get(nonce);
  if (!nonceRow) {
    return {
      ok: false,
      status: 400,
      error: "Unknown nonce -- request a fresh challenge from GET /services/wallet-challenge",
    };
  }
  if (nonceRow.used) {
    return { ok: false, status: 400, error: "This registration challenge has already been used -- request a new one" };
  }
  if (isExpired(nonceRow.expires_at)) {
    return { ok: false, status: 400, error: "This registration challenge has expired -- request a new one" };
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

  // Same "this must be a no-op that only proves key ownership" checks as
  // auth.js's login() -- stops a signed registration transaction from ever
  // being usable as a real payment.
  const sender = algosdk.encodeAddress(txn.sender.publicKey);
  const receiver = txn.payment ? algosdk.encodeAddress(txn.payment.receiver.publicKey) : null;
  const amount = txn.payment ? txn.payment.amount : null;

  if (txn.type !== "pay") {
    return { ok: false, status: 400, error: "Registration transaction must be a payment transaction" };
  }
  if (sender !== pay_to_address || receiver !== pay_to_address) {
    return {
      ok: false,
      status: 400,
      error: "Registration transaction must be a self-payment from pay_to_address to itself",
    };
  }
  if (amount !== 0n && amount !== 0) {
    return { ok: false, status: 400, error: "Registration transaction must transfer 0 ALGO" };
  }
  if (txn.rekeyTo || (txn.payment && txn.payment.closeRemainderTo)) {
    return { ok: false, status: 400, error: "Registration transaction must not rekey or close out the account" };
  }

  const expectedNote = `${WALLET_REGISTRATION_NOTE_PREFIX}${service_name}:${nonce}`;
  const actualNote = txn.note ? new TextDecoder().decode(txn.note) : "";
  if (actualNote !== expectedNote) {
    return { ok: false, status: 400, error: "Registration transaction note does not match the issued challenge" };
  }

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

  markRegistrationNonceUsed.run(nonce);

  // Identical claim semantics to registerService() above (first
  // registration wins, idempotent for the same address, 409 conflict for a
  // different one) -- deliberately duplicated, not shared, per the note in
  // this function's docstring.
  const existing = getService.get(service_name);
  if (existing) {
    if (existing.pay_to_address === pay_to_address) {
      return { ok: true, status: 200, service: existing };
    }
    return {
      ok: false,
      status: 409,
      error: `service_name "${service_name}" is already registered to a different address`,
    };
  }

  insertService.run({ service_name, pay_to_address });
  return { ok: true, status: 201, service: getService.get(service_name) };
}

/**
 * Checks whether a payment claim's pay_to_address is consistent with the
 * claimed service_name, IF that service_name has been registered.
 * Unregistered service_names are still allowed through /log (so the system
 * stays usable without forcing every caller to register first), but callers
 * of /log and /audit/report should treat that attribution as self-declared,
 * not verified -- see the `attribution` field routes/log.js adds to every
 * stored record.
 *
 * @returns {{ registered: boolean, allowed: boolean, reason?: string }}
 */
export function checkAttribution(service_name, pay_to_address) {
  const service = getService.get(service_name);
  if (!service) {
    return { registered: false, allowed: true };
  }
  if (service.pay_to_address !== pay_to_address) {
    return {
      registered: true,
      allowed: false,
      reason:
        `service_name "${service_name}" is registered to a different address than this payment's ` +
        `receiver -- it can't be logged as revenue for that service.`,
    };
  }
  return { registered: true, allowed: true };
}

// --- allowlist mode -----------------------------------------------------
// ON by default. Unregistered service_names are rejected at /log unless
// REQUIRE_REGISTERED_SERVICE is explicitly set to the literal string
// "false" in .env -- unset, empty, or any other value all mean "on". This
// is deliberately secure-by-default: a deployment that never touches this
// setting in .env should still require proof of wallet control before
// accepting a claim, not silently accept self-declared names as
// "unverified". Set it to false only if you specifically want the
// original starter-kit behavior (log first, register later). See
// routes/log.js for where this gets enforced.
export function requireRegisteredServiceName() {
  return process.env.REQUIRE_REGISTERED_SERVICE !== "false";
}

// --- admin overrides ------------------------------------------------------
// Both of these bypass the normal "first registration wins, no take-backs"
// rule in registerService() above. That rule is what makes registration
// trustworthy day-to-day (nobody can steal a name that's already claimed) --
// but it also means a name-squatter who registers first is otherwise
// permanent and unrecoverable. These exist as the deliberate escape hatch,
// gated behind ADMIN_API_KEY (see routes/admin.js) rather than any
// signature, because the whole point is to act WITHOUT the squatter's
// cooperation. Every call is written to admin_actions so the override
// itself stays auditable.

/**
 * Deletes a service_name's registration entirely, freeing it up to be
 * registered again by anyone (ideally the real owner, right after this).
 * Use this for a clean-cut squatting case with no legitimate claimant to
 * hand the name to yet.
 */
export function revokeService({ service_name, reason }) {
  if (!service_name) {
    return { ok: false, status: 400, error: "service_name is required" };
  }
  const existing = getService.get(service_name);
  if (!existing) {
    return { ok: false, status: 404, error: `service_name "${service_name}" is not registered` };
  }

  deleteService.run(service_name);
  insertAdminAction.run({
    action: "revoke",
    service_name,
    old_pay_to_address: existing.pay_to_address,
    new_pay_to_address: null,
    reason: reason || null,
  });

  return { ok: true, status: 200, removed: existing };
}

/**
 * Force-binds a service_name to a specific address, overwriting whatever
 * was there (or creating the row if it didn't exist) -- but, critically,
 * NOT on the admin's say-so alone. This requires the exact same proof
 * registerService() requires: a signature over registrationChallenge(),
 * produced by pay_to_address's own private key. The admin key's only power
 * here is to bypass the "already registered to someone else" 409 lock that
 * registerService() would otherwise enforce -- it grants an EXCEPTION to
 * first-come-first-served, it does not grant the ability to assert an
 * attribution nobody actually proved. That's deliberate: "who a
 * service_name belongs to" must stay something only a private key can
 * prove, all the way through the admin path too, or the "registered"
 * attribution label stops meaning anything the moment ADMIN_API_KEY leaks
 * or an admin is careless -- one leaked static key would then be able to
 * silently redirect attribution for every company on the platform, not
 * just squat one name the way a stolen wallet key could.
 *
 * In practice: an admin verifies out-of-band (support ticket, known
 * company domain, whatever) which address really belongs to the company,
 * asks THEM to sign registrationChallenge(service_name, pay_to_address)
 * with their own wallet (GET /services/challenge gives the exact string),
 * and only then calls this with that signature attached.
 */
export function reassignService({ service_name, pay_to_address, signature, reason }) {
  if (!service_name || !pay_to_address || !signature) {
    return {
      ok: false,
      status: 400,
      error: "service_name, pay_to_address, and signature are required",
    };
  }
  if (!algosdk.isValidAddress(pay_to_address)) {
    return { ok: false, status: 400, error: "pay_to_address is not a valid Algorand address" };
  }

  let signatureValid;
  try {
    const challenge = new TextEncoder().encode(registrationChallenge(service_name, pay_to_address));
    const sigBytes = Buffer.from(signature, "base64");
    signatureValid = algosdk.verifyBytes(challenge, sigBytes, pay_to_address);
  } catch (err) {
    return { ok: false, status: 400, error: `Could not verify signature: ${err.message}` };
  }

  if (!signatureValid) {
    return {
      ok: false,
      status: 401,
      error:
        "Signature does not match pay_to_address for the expected challenge message -- " +
        "the admin key alone is never enough to reassign a name; the claimed new owner still has " +
        "to prove they control pay_to_address, the same way normal registration works. " +
        "GET /services/challenge to see the exact string that needs to be signed.",
    };
  }

  const existing = getService.get(service_name);
  if (existing) {
    updateService.run({ service_name, pay_to_address });
  } else {
    insertService.run({ service_name, pay_to_address });
  }

  insertAdminAction.run({
    action: "reassign",
    service_name,
    old_pay_to_address: existing ? existing.pay_to_address : null,
    new_pay_to_address: pay_to_address,
    reason: reason || null,
  });

  return { ok: true, status: 200, service: getService.get(service_name) };
}

// --- approval (operator-controlled allowlist) ------------------------------
//
// Registration (above) proves WHO a name belongs to -- it's self-service,
// anyone who can sign a message can do it, and it was never meant to gate
// who's allowed to use the platform. Approval is that gate: a second, fully
// separate flag that starts at 0 for every registered row and can ONLY be
// flipped by an admin (via ADMIN_API_KEY). This is what actually lets an
// operator hand-pick clients or cap how many are let in at once -- a client
// proving wallet control gets them registered, not approved.
//
// ON by default, for the same secure-by-default reason as
// requireRegisteredServiceName() above: unset REQUIRE_APPROVED_SERVICE and
// /log requires admin approval, not just registration, out of the box. Set
// it to the literal string "false" in .env to disable and let registration
// alone be sufficient.
//
// IMPORTANT ROLLOUT NOTE: approved defaults to 0 for every row (see
// checkApproval below) -- there is no grandfathering. If you're enabling
// this on a server that already has registered/logging clients, approve
// them FIRST (GET /admin/services?status=pending, then POST
// /admin/services/:name/approve for each) before this takes effect, or
// they'll be locked out the moment it does.

export function requireApprovedService() {
  return process.env.REQUIRE_APPROVED_SERVICE !== "false";
}

/**
 * @returns {{ approved: boolean, reason?: string }}
 */
export function checkApproval(service_name) {
  const service = getService.get(service_name);
  if (!service) {
    return {
      approved: false,
      reason: `service_name "${service_name}" is not registered -- register it first with POST /services/register, then ask the operator to approve it.`,
    };
  }
  if (!service.approved) {
    return {
      approved: false,
      reason: `service_name "${service_name}" is registered but has not been approved to use this service yet -- contact the operator.`,
    };
  }
  return { approved: true };
}

/**
 * Admin-only. Requires the name to already be registered -- approval is
 * permission to use an identity that's already been proven, not a way to
 * create one. Idempotent: approving an already-approved name just refreshes
 * approved_at and logs another admin_actions row.
 */
export function approveService({ service_name, reason }) {
  if (!service_name) {
    return { ok: false, status: 400, error: "service_name is required" };
  }
  const existing = getService.get(service_name);
  if (!existing) {
    return {
      ok: false,
      status: 404,
      error: `service_name "${service_name}" is not registered yet -- it has to be registered (POST /services/register) before it can be approved.`,
    };
  }

  const approvedAt = new Date().toISOString();
  setServiceApproval.run({ service_name, approved: 1, approved_at: approvedAt, status: "approved" });
  insertAdminAction.run({
    action: "approve",
    service_name,
    old_pay_to_address: existing.pay_to_address,
    new_pay_to_address: existing.pay_to_address,
    reason: reason || null,
  });

  return { ok: true, status: 200, service: getService.get(service_name) };
}

/**
 * Admin-only. The "block" feature -- revokes permission to use /log WITHOUT
 * touching the registration itself, so a blocked client stays cryptographically
 * bound to their address and can be re-approved later without re-registering.
 * Use revokeService() instead if you want to remove the registration entirely.
 */
export function blockService({ service_name, reason }) {
  if (!service_name) {
    return { ok: false, status: 400, error: "service_name is required" };
  }
  const existing = getService.get(service_name);
  if (!existing) {
    return { ok: false, status: 404, error: `service_name "${service_name}" is not registered` };
  }

  setServiceApproval.run({ service_name, approved: 0, approved_at: null, status: "blocked" });
  insertAdminAction.run({
    action: "block",
    service_name,
    old_pay_to_address: existing.pay_to_address,
    new_pay_to_address: existing.pay_to_address,
    reason: reason || null,
  });

  return { ok: true, status: 200, service: getService.get(service_name) };
}
