// routes/log.js
// POST /log is PAID ($0.01, gated in server.js's protectedRoutes) -- other
// x402 services (typically a company's own backend, calling this
// automatically right after one of ITS payments settles) pay you to have
// that receipt recorded and later included in audit reports/certificates.
// By the time a request reaches this handler, payment has already been
// verified and settled by paymentMiddleware upstream in server.js -- this
// file only ever runs for calls that already paid.
//
// Every claim is checked against the Algorand indexer (testnet or mainnet,
// whichever the caller specifies) before being persisted -- see verify-tx.js.
// The stored `network` value is normalized through networks.js so a logged
// row is always labeled consistently regardless of how the caller phrased it.
import { Router } from "express";
import { insertVerifiedLog, getLogByTxId, insertRejected } from "../db.js";
import { verifyTxOnChainWithRetry } from "../verify-tx.js";
import { networkConfigFor } from "../networks.js";
import {
  checkAttribution,
  isReservedServiceName,
  requireRegisteredServiceName,
  checkApproval,
  requireApprovedService,
} from "../services.js";

export const logRouter = Router();

logRouter.post("/log", async (req, res) => {
  const {
    tx_id,
    service_name,
    payer_address,
    pay_to_address,
    amount,
    asset,
    network,
    metadata,
    // Optional: which of the CALLER's own routes this payment was for (e.g.
    // "/v1/summarize"). Purely descriptive -- never checked against
    // anything on-chain -- but stored as a real column (see the `endpoint`
    // migration in db.js) so the dashboard (wallet.js/transaction.js) can
    // group and filter by it instead of only having "route" buried inside
    // the allowlisted metadata JSON. Not required: a service with no
    // meaningful notion of "endpoints" can simply omit this.
    endpoint,
  } = req.body || {};

  // BUG FIX: this used to be `!amount`, which incorrectly rejects a
  // legitimate zero-amount payment (the number 0 is falsy in JS, so
  // `!0 === true`). Check for "missing" explicitly instead of "falsy" --
  // amount 0 (or the string "0") should be accepted as present; only
  // undefined, null, or an empty string actually mean "not provided."
  const amountProvided = amount !== undefined && amount !== null && amount !== "";

  if (!tx_id || !service_name || !payer_address || !pay_to_address || !amountProvided) {
    return res.status(400).json({
      // pay_to_address is now required (post-audit fix) -- without it, any
      // real on-chain transaction could be attributed to any service_name,
      // since only sender and amount would have been checked.
      error: "tx_id, service_name, payer_address, pay_to_address, and amount are required",
    });
  }

  if (isReservedServiceName(service_name)) {
    return res.status(403).json({
      error:
        `service_name cannot start with "self:" -- that prefix is reserved for this server's own ` +
        `auto-logged self-payments (see src/middleware/auto-log-settlement.js) and can't be used ` +
        `via POST /log.`,
    });
  }

  if (getLogByTxId.get(tx_id)) {
    insertRejected.run({
      tx_id,
      service_name,
      payer_address,
      pay_to_address,
      amount: String(amount),
      asset: asset || "USDC",
      network: network || null,
      endpoint: typeof endpoint === "string" && endpoint.trim() ? endpoint.trim() : null,
      reason: "duplicate tx_id (possible replay)",
      source: "/log",
    });
    return res.status(409).json({ error: "This tx_id is already logged" });
  }

  // SECURITY: if this service_name has been registered (see /services/register),
  // the claimed receiver must match the address it was registered to. This is
  // what stops a real-but-unrelated transaction from being attributed to
  // someone else's service_name. Unregistered names are still accepted --
  // registration is opt-in -- but see the `attribution` field in the stored
  // metadata and the response below for how strong the claim actually is.
  const attribution = checkAttribution(service_name, pay_to_address);
  if (!attribution.allowed) {
    insertRejected.run({
      tx_id,
      service_name,
      payer_address,
      pay_to_address,
      amount: String(amount),
      asset: asset || "USDC",
      network: network || null,
      endpoint: typeof endpoint === "string" && endpoint.trim() ? endpoint.trim() : null,
      reason: attribution.reason,
      source: "/log",
    });
    return res.status(409).json({ error: attribution.reason });
  }

  // REGISTRATION-REQUIRED MODE (opt-in, REQUIRE_REGISTERED_SERVICE=true):
  // the original design accepts unregistered service_names as "unverified"
  // so the system stays usable without forcing registration first. If
  // you'd rather require proof of wallet control before ANY /log call --
  // only names that have registered via POST /services/register get
  // through at all -- this is that gate. Off by default so existing
  // deployments don't silently start rejecting calls they used to accept.
  // Note: this only checks who a name PROVABLY belongs to, not who's
  // actually allowed to use the service -- see the approval gate right
  // below for that.
  if (requireRegisteredServiceName() && !attribution.registered) {
    const reason =
      `service_name "${service_name}" is not registered -- this server requires registration ` +
      `before logging. Register it first with POST /services/register (see GET /services/challenge).`;
    insertRejected.run({
      tx_id,
      service_name,
      payer_address,
      pay_to_address,
      amount: String(amount),
      asset: asset || "USDC",
      network: network || null,
      endpoint: typeof endpoint === "string" && endpoint.trim() ? endpoint.trim() : null,
      reason,
      source: "/log",
    });
    return res.status(403).json({ error: reason });
  }

  // APPROVAL-REQUIRED MODE (opt-in, REQUIRE_APPROVED_SERVICE=true): the
  // operator-controlled allowlist. Registration above only proves WHO a
  // name belongs to -- it's self-service, anyone who can sign a message
  // can do it, so it can't be used to cap how many clients are on the
  // platform or hand-pick which ones. This gate checks a completely
  // separate flag that only an admin can set (POST /admin/services/:name/
  // approve, see routes/admin.js) -- so with this on, being registered is
  // necessary but not sufficient: you also need an operator to have
  // actually let you in. Off by default. Turning this on does NOT
  // retroactively approve anyone, including clients who registered (or
  // were already logging) before you turned it on -- approved starts at 0
  // for every row, so review GET /admin/services and approve your existing
  // clients before flipping this on, or they'll be blocked too.
  if (requireApprovedService()) {
    const approval = checkApproval(service_name);
    if (!approval.approved) {
      insertRejected.run({
        tx_id,
        service_name,
        payer_address,
        pay_to_address,
        amount: String(amount),
        asset: asset || "USDC",
        network: network || null,
        endpoint: typeof endpoint === "string" && endpoint.trim() ? endpoint.trim() : null,
        reason: approval.reason,
        source: "/log",
      });
      return res.status(403).json({ error: approval.reason });
    }
  }

  // BUG FIX: this used to be a single-shot verifyTxOnChain() call, which
  // assumed that by the time a caller reports a payment "after the fact"
  // enough time had already passed for Algonode's public indexer to have
  // caught up. That's false when a caller logs a payment immediately after
  // settling it (e.g. reporting one of its own routes' payments right after
  // paying for it) -- a fully real, valid transaction can lose the race
  // against indexer lag, come back 404, and get permanently recorded as a
  // rejected/fraud attempt even though it would verify fine moments later.
  // verifyTxOnChainWithRetry (src/verify-tx.js) rides out that lag the same
  // way src/middleware/auto-log-settlement.js already did for its own
  // auto-log path -- only retrying reasons that look transient ("not
  // indexed yet" / "not yet confirmed"); a genuine mismatch (wrong sender,
  // amount, asset, receiver, or tx_id) still fails immediately on the first
  // attempt, so this doesn't add latency to calls that were never going to
  // verify.
  //
  // Budget is intentionally shorter here (3 attempts / 3s apart, ~6s worst
  // case) than auto-log-settlement's default 5/3s (~15s). auto-log has no
  // choice but to eat the full indexer-lag wait synchronously, since it's
  // verifying the payment that gates the very resource it's about to
  // return. /log has no such constraint -- it's reporting a payment after
  // the fact, so well-behaved callers can (and, per the docs, should) wait
  // a few seconds after their own tx confirms before calling /log at all
  // (see scripts/log-test-payment.js for the reference pattern). That head
  // start means this budget only has to cover the residual tail lag on top
  // of the caller's own wait, not the whole thing from a cold start.
  const verification = await verifyTxOnChainWithRetry(
    {
      tx_id,
      payer_address,
      pay_to_address,
      amount,
      network,
    },
    { attempts: 3, delayMs: 3000 }
  );

  if (!verification.verified) {
    insertRejected.run({
      tx_id,
      service_name,
      payer_address,
      pay_to_address,
      amount: String(amount),
      asset: asset || "USDC",
      network: network || null,
      endpoint: typeof endpoint === "string" && endpoint.trim() ? endpoint.trim() : null,
      reason: verification.reason,
      source: "/log",
    });
    return res.status(422).json({
      error: "Could not verify transaction on-chain",
      reason: verification.reason,
    });
  }

  const netConfig = networkConfigFor(network);
  const onChain = verification.onChain || {};

  insertVerifiedLog({
    tx_id,
    service_name,
    payer_address: onChain.sender || payer_address,
    pay_to_address: onChain.receiver || pay_to_address,
    amount: String(onChain.amount ?? amount),
    asset: asset || "USDC",
    network: netConfig.label,
    endpoint: typeof endpoint === "string" && endpoint.trim() ? endpoint.trim() : null,
    metadata: JSON.stringify({
      ...(metadata || {}),
      onChain,
      attribution: attribution.registered ? "registered" : "unverified",
    }),
  }, verification);

  res.status(201).json({
    status: "logged",
    tx_id,
    network: netConfig.label,
    // Callers (and anyone reading /audit/report later) should know whether
    // this service_name is cryptographically bound to a wallet or just a
    // self-declared label.
    attribution: attribution.registered ? "registered" : "unverified",
  });
});
