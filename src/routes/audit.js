// routes/audit.js
//
// GET /audit/lookup -- FREE, public, no auth. You need a specific
//   Algorand tx_id to get anything back (unguessable, effectively
//   uncrackable), so "you already had to be handed this" is doing the same
//   job a session or payment would -- a third party spot-checking one
//   receipt they were given doesn't need an account. Always gets the
//   PUBLIC receipt shape (see toReceipt() below) -- metadata filtered
//   through the allowlist, regardless of who's asking, since this route
//   never knows who that is.
//
// GET /audit/report -- FREE, but NOT anonymous, because unlike lookup this
//   is a full per-transaction ledger export, not a single-record check.
//   Two ways in, and both get the FULL receipt shape (raw metadata, not
//   just the allowlisted subset) -- once you've proven you're either the
//   service that owns this data or the operator running the platform,
//   there's no one left to filter it from:
//     - Authorization: Bearer <session token> (src/auth.js, same login the
//       dashboard uses) -- scoped to YOUR OWN service_name only. The token
//       proves wallet control of that service's registered address, so a
//       valid "apples" session can only ever produce apples' report --
//       the query string's `service`, if any, is ignored on purpose, so it
//       can't be used to ask for rani's data instead.
//     - X-Admin-Key -- the operator's cross-company view: every service by
//       default, or one named service via ?service=. This is the only way
//       to get the old "all services" report back; there's no unauthenticated
//       path to it anymore.
//   Neither header present -> 401. See src/routes/admin.js for requireAdmin
//   and src/auth.js for requireSession.
import { Router } from "express";
import { getLogByTxId, getLogsByService, getAllLogs } from "../db.js";
import { networkConfigFor } from "../networks.js";
import { filterMetadataForPublic } from "../metadata-filter.js";
import { requireSession } from "../auth.js";
import { requireAdmin } from "./admin.js";

export const auditRouter = Router();

// `full: true` is only ever passed from the authenticated /audit/report
// branches below (your own session, or an admin key) -- /audit/lookup
// always calls this with the default (false), because it has no way to
// know who's asking.
function toReceipt(row, { full = false } = {}) {
  const net = networkConfigFor(row.network);
  const parsedMetadata = row.metadata ? JSON.parse(row.metadata) : null;
  return {
    txId: row.tx_id,
    serviceName: row.service_name,
    payerAddress: row.payer_address,
    payToAddress: row.pay_to_address,
    amount: row.amount,
    asset: row.asset,
    network: row.network,
    loggedAt: row.logged_at,
    metadata: parsedMetadata ? (full ? parsedMetadata : filterMetadataForPublic(parsedMetadata)) : null,
    // This is the whole point of the project: anyone can independently
    // verify this receipt by looking the tx up on a public explorer.
    // Points at testnet or mainnet depending on where the tx actually happened.
    verifyUrl: `${net.explorerBase}/transaction/${row.tx_id}`,
  };
}

// BUG FIX (post-audit): summed with BigInt instead of `Number` -- same
// issue and same fix as totalsByAsset in routes/certificates.js. `amount`
// is an arbitrary-precision base-unit integer string, but plain `Number`
// addition only carries 53 bits of integer precision, so a per-asset total
// past 2^53 base units silently rounds. This is a separate aggregation
// site (this file's /audit/report vs. certificates.js's certificate
// generation), so it needed its own fix even though the underlying bug
// was identical. Stored back as a STRING per asset, matching the shape
// certificates.js's totalsByAsset already uses, since BigInt itself isn't
// JSON-serializable and this object is sent verbatim via res.json() below.
function buildReportPayload(serviceLabel, rows, { full = false } = {}) {
  const totalsByAsset = rows.reduce((acc, r) => {
    const key = r.asset;
    let amount;
    try {
      amount = BigInt(r.amount || 0);
    } catch {
      // Malformed amount (shouldn't happen -- routes/log.js only ever
      // stores integer strings) -- skip rather than let one bad row take
      // down report generation for the whole service.
      amount = 0n;
    }
    const current = acc[key] ? BigInt(acc[key]) : 0n;
    acc[key] = (current + amount).toString();
    return acc;
  }, {});

  return {
    status: "generated",
    service: serviceLabel,
    transactionCount: rows.length,
    totalsByAsset,
    receipts: rows.map((r) => toReceipt(r, { full })),
  };
}

// GET /audit/lookup?txId=...  — free, single-transaction audit lookup
auditRouter.get("/audit/lookup", (req, res) => {
  const { txId } = req.query;
  if (!txId) return res.status(400).json({ error: "txId query param is required" });

  const row = getLogByTxId.get(txId);
  if (!row) return res.status(404).json({ error: "No logged payment found for this tx_id" });

  res.json({ status: "verified", receipt: toReceipt(row) });
});

// GET /audit/report  — free, but gated: your own session, or an admin key.
// See the file header above for the full reasoning.
auditRouter.get("/audit/report", (req, res) => {
  if (req.headers["x-admin-key"]) {
    return requireAdmin(req, res, () => {
      const { service } = req.query;
      const rows = service ? getLogsByService.all(service) : getAllLogs.all();
      res.json(buildReportPayload(service || "all", rows, { full: true }));
    });
  }

  return requireSession(req, res, () => {
    // req.serviceName comes ONLY from the verified session token -- any
    // `service` in the query string is deliberately ignored so a session
    // for one company can never be used to pull another's report.
    const rows = getLogsByService.all(req.serviceName);
    res.json(buildReportPayload(req.serviceName, rows, { full: true }));
  });
});
