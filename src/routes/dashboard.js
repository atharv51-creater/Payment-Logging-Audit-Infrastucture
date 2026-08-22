// src/routes/dashboard.js
//
// Every route here is gated by requireSession (src/auth.js), and every
// query is scoped to req.serviceName -- a company can only ever see rows
// where service_name matches the service it logged in as. That scoping is
// the entire reason paying for logging means something: nothing shows up
// here that wasn't paid for and verified under YOUR service_name.
//
// One thing worth being explicit about: payment_logs only ever contains
// rows that PASSED verification (see verify-tx.js) -- a duplicate, a
// mismatched amount, or an unconfirmed tx is never stored there at all,
// it's rejected outright. So "status: verified / failed" isn't a column on
// a transaction the way an earlier mockup implied -- it's two separate
// tables: payment_logs (things that were verified and kept) and
// rejected_attempts (things that were caught and refused). The Fraud &
// Alerts view below is rejected_attempts; Transactions is payment_logs.
//
// SCALING FIX: every route below used to call getLogsByService.all() --
// EVERY row for the service -- and then .slice()/.reduce() in JS, even
// just to show 10 recent rows or a handful of asset totals. At 100k+ rows
// per service that's the full table loaded into memory on every dashboard
// page view. These now use LIMIT/OFFSET and SQL aggregation (see the
// "dashboard pagination / aggregation" section of db.js) so only the rows
// or aggregate numbers actually being displayed ever leave the database.

import { Router } from "express";
import { requireSession } from "../auth.js";
import {
  getLogsByServicePage,
  getLogCountByService,
  getTotalsByAssetForService,
  getWalletAssetAggregatesForService,
  getEndpointAggregatesForService,
  getRejectedByService,
  getCertificatesByService,
  getLogsInRangeForService,
} from "../db.js";

export const dashboardRouter = Router();
// IMPORTANT: scoped to "/dashboard" specifically, not a bare .use(requireSession).
// dashboardRouter is mounted at the app root (no path prefix) in server.js,
// alongside auditRouter and certificatesRouter. A bare .use(requireSession)
// would match EVERY request that reaches this router -- including ones
// meant for /audit/lookup, /audit/certificate, or the public
// /certificates/:id -- since Express walks router middleware before it
// checks whether any route path actually matches. Scoping to "/dashboard"
// here means requests for other paths never trigger this middleware at all.
dashboardRouter.use("/dashboard", requireSession);

dashboardRouter.get("/dashboard/overview", (req, res) => {
  const transactionCount = getLogCountByService.get(req.serviceName);
  const rejected = getRejectedByService.all(req.serviceName); // already LIMIT 200 in db.js
  const certificates = getCertificatesByService.all(req.serviceName);

  const totalsByAsset = {};
  for (const row of getTotalsByAssetForService.all(req.serviceName)) {
    totalsByAsset[row.asset] = row.total;
  }

  const recentTransactions = getLogsByServicePage.all({ service_name: req.serviceName, limit: 10, offset: 0 });

  // Distinct endpoint count, purely for the overview stat card -- the full
  // per-endpoint call counts/totals live at GET /dashboard/endpoints below,
  // this just needs "how many distinct endpoints has this service logged
  // under" without pulling the whole breakdown into this response too.
  // Rows logged before the `endpoint` column existed (or by a caller that
  // never sent one) all share endpoint = NULL, so they collapse into at
  // most one "Unspecified" bucket here rather than each counting separately.
  const endpointRows = getEndpointAggregatesForService.all(req.serviceName);
  const distinctEndpoints = new Set(endpointRows.map((r) => r.endpoint ?? null));

  res.json({
    serviceName: req.serviceName,
    transactionCount,
    rejectedCount: rejected.length,
    certificateCount: certificates.length,
    endpointCount: distinctEndpoints.size,
    totalsByAsset,
    recentTransactions,
    recentRejected: rejected.slice(0, 10),
  });
});

// GET /dashboard/volume-timeseries?range=1d|1w|1m|6m|1y|custom&start=&end=
//
// Real, bucketed-by-date volume for the dashboard's "Volume by Asset"
// chart -- backs the 1D / 1W / 1M / 6M / 1Y / Custom range tabs. Every
// point comes from actual payment_logs rows for this service (never
// fabricated), grouped into hour/day/week/month buckets depending on how
// wide the requested range is, and summed per-asset with the same
// BigInt-safe approach used elsewhere in this file (see sumAmounts in
// db.js) so large totals never silently round through Number().
//
// range=custom requires start & end (YYYY-MM-DD, or any Date-parseable
// string) query params; every other value maps to "now minus N days".
const RANGE_TO_DAYS = { "1d": 1, "1w": 7, "1m": 30, "6m": 182, "1y": 365 };

function bucketKeyFor(loggedAt, unit) {
  // logged_at is stored as SQLite 'YYYY-MM-DD HH:MM:SS' (UTC, no offset).
  const datePart = loggedAt.slice(0, 10);
  if (unit === "hour") return loggedAt.slice(0, 13) + ":00";
  if (unit === "week") {
    const d = new Date(datePart + "T00:00:00Z");
    const weekday = d.getUTCDay(); // 0 = Sunday
    const sinceMonday = weekday === 0 ? 6 : weekday - 1;
    d.setUTCDate(d.getUTCDate() - sinceMonday);
    return d.toISOString().slice(0, 10);
  }
  if (unit === "month") return datePart.slice(0, 7);
  return datePart; // "day"
}

dashboardRouter.get("/dashboard/volume-timeseries", (req, res) => {
  const rangeParam = String(req.query.range || "1m").toLowerCase();
  const now = new Date();
  let start;
  let end = now;

  if (rangeParam === "custom") {
    const parsedStart = req.query.start ? new Date(req.query.start) : null;
    const parsedEnd = req.query.end ? new Date(req.query.end) : null;
    if (!parsedStart || Number.isNaN(parsedStart.getTime()) || !parsedEnd || Number.isNaN(parsedEnd.getTime())) {
      return res.status(400).json({ error: "custom range requires valid ?start= and ?end= dates" });
    }
    start = parsedStart;
    end = parsedEnd;
  } else if (RANGE_TO_DAYS[rangeParam]) {
    start = new Date(now.getTime() - RANGE_TO_DAYS[rangeParam] * 24 * 60 * 60 * 1000);
  } else {
    return res.status(400).json({ error: "range must be one of 1d, 1w, 1m, 6m, 1y, custom" });
  }

  if (start > end) {
    return res.status(400).json({ error: "start must not be after end" });
  }

  const spanDays = (end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000);
  const unit = rangeParam === "1d" ? "hour" : spanDays > 120 ? "month" : spanDays > 21 ? "week" : "day";

  const startIso = start.toISOString().slice(0, 19).replace("T", " ");
  const endIso = end.toISOString().slice(0, 19).replace("T", " ");

  const buckets = new Map(); // bucketKey -> { asset: bigIntTotalString }
  for (const row of getLogsInRangeForService.all(req.serviceName, startIso, endIso)) {
    const key = bucketKeyFor(row.logged_at, unit);
    if (!buckets.has(key)) buckets.set(key, {});
    const assetTotals = buckets.get(key);
    let amount;
    try {
      amount = BigInt(row.amount ?? 0);
    } catch {
      amount = 0n;
    }
    const current = assetTotals[row.asset] ? BigInt(assetTotals[row.asset]) : 0n;
    assetTotals[row.asset] = (current + amount).toString();
  }

  const series = Array.from(buckets.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([bucket, totalsByAsset]) => ({ bucket, totalsByAsset }));

  res.json({ range: rangeParam, unit, start: startIso, end: endIso, series });
});

// GET /dashboard/endpoints -- one entry per endpoint this service has
// logged calls under, with a per-asset totals map and a combined call
// count, sorted by call count. Same shape/pattern as GET /dashboard/wallets
// below, just grouped by endpoint instead of payer wallet. Rows with no
// endpoint (see the `endpoint` column migration in db.js) are grouped
// together under the key "unspecified" so that volume is still visible
// rather than silently dropped.
dashboardRouter.get("/dashboard/endpoints", (req, res) => {
  const rows = getEndpointAggregatesForService.all(req.serviceName);
  const byEndpoint = new Map();

  for (const row of rows) {
    const key = row.endpoint || "unspecified";
    if (!byEndpoint.has(key)) {
      byEndpoint.set(key, { endpoint: key, callCount: 0, totalsByAsset: {} });
    }
    const entry = byEndpoint.get(key);
    entry.callCount += row.callCount;
    entry.totalsByAsset[row.asset] = row.total;
  }

  res.json({ endpoints: [...byEndpoint.values()].sort((a, b) => b.callCount - a.callCount) });
});

// GET /dashboard/transactions?limit=50&offset=0
dashboardRouter.get("/dashboard/transactions", (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const total = getLogCountByService.get(req.serviceName);
  const transactions = getLogsByServicePage.all({ service_name: req.serviceName, limit, offset });
  res.json({ total, limit, offset, transactions });
});

dashboardRouter.get("/dashboard/fraud", (req, res) => {
  const rejected = getRejectedByService.all(req.serviceName);
  res.json({ total: rejected.length, rejected });
});

// GET /dashboard/wallets -- grouped by SQL (payer_address, asset) instead
// of loading every payment_logs row into JS to build the same aggregation
// by hand. Same output shape as before: one entry per wallet, with a
// per-asset totals map and a combined call count, sorted by call count.
dashboardRouter.get("/dashboard/wallets", (req, res) => {
  const rows = getWalletAssetAggregatesForService.all(req.serviceName);
  const byWallet = new Map();

  for (const row of rows) {
    if (!byWallet.has(row.walletAddress)) {
      byWallet.set(row.walletAddress, { walletAddress: row.walletAddress, callCount: 0, totalsByAsset: {} });
    }
    const entry = byWallet.get(row.walletAddress);
    entry.callCount += row.callCount;
    entry.totalsByAsset[row.asset] = row.total;
  }

  res.json({ wallets: [...byWallet.values()].sort((a, b) => b.callCount - a.callCount) });
});

dashboardRouter.get("/dashboard/certificates", (req, res) => {
  const certificates = getCertificatesByService.all(req.serviceName);
  res.json({
    certificates: certificates.map((c) => {
      // assetFilter only exists on certificates generated after that field
      // was added to report_json -- older rows simply won't have it, which
      // parses fine and falls back to null (meaning "no filter applied").
      let assetFilter = null;
      try {
        assetFilter = JSON.parse(c.report_json || "{}")?.assetFilter ?? null;
      } catch {
        assetFilter = null;
      }
      return {
        id: c.id,
        dateFrom: c.date_from,
        dateTo: c.date_to,
        assetFilter,
        transactionCount: c.transaction_count,
        hash: c.hash,
        merkleRoot: c.merkle_root || null,
        network: c.network,
        generatedAt: c.generated_at,
        verifyPageUrl: `/verify.html?id=${c.id}`,
        viewUrl: `/certificates/${c.id}/view`,
        pdfUrl: `/certificates/${c.id}/pdf`,
        csvUrl: `/certificates/${c.id}/csv`,
      };
    }),
  });
});
