// src/routes/certificates.js
//
// GET /audit/certificate  -- PAID (gated in server.js). Generates a
//   reconciliation report over a service's logged payments, builds a
//   Merkle tree over the individual transactions (see src/merkle.js),
//   hashes a small metadata object that INCLUDES the merkle root, anchors
//   THAT hash on-chain, and stores the result. This is what a company
//   hands to an investor or auditor.
//
// GET /certificates/:id             -- FREE, public. Metadata + a small
//   representative sample of transactions, each with its own Merkle proof.
// GET /certificates/:id/transactions -- FREE, public, paginated. The full
//   ledger, any page of it, each row with its own proof.
// GET /certificates/:id/transactions/:leafIndex -- FREE, public. ONE
//   transaction plus its proof -- the "check row #47392 without the other
//   99,999" endpoint.
// GET /certificates/:id/view -- FREE, public. Human-readable summary page.
// GET /certificates/:id/csv  -- FREE, public. Full, unsampled ledger, each
//   row carrying its own leaf hash + proof, streamed rather than built as
//   one giant in-memory string.
// GET /certificates/:id/pdf  -- FREE, public. Same sampled content as /view,
//   downloadable, with a QR code into the live verify page.
//
// None of the free routes require a session -- anyone holding a certificate
// link can independently recompute hashes and compare them to what's
// on-chain. public/verify.js is the client-side half of that; this file is
// the server-side half.

import { Router } from "express";
import { randomBytes } from "node:crypto";
import {
  getLogsForCertificate,
  insertCertificateWithTransactions,
  getCertificateById,
  getCertificateLeafHashes,
  getCertificateTransactionsPage,
  getCertificateSampleRows,
  getCertificateTransactionByIndex,
} from "../db.js";
import { hashReport } from "../hash.js";
import { buildMerkleTree, buildLayers, merkleRootFromLayers, getProof, leafHash } from "../merkle.js";
import { anchorHash } from "../anchor.js";
import { verifyAnchorOnChain } from "../live-verify.js";
import { networkConfigFor, resolveNetworkKey, mainnetEnabled, payToAddressFor } from "../networks.js";
import { buildCertificateViewModel } from "../certificate-view.js";
import { renderCertificateHtml } from "../certificate-html.js";
import { csvMetaLines, csvHeaderLine, csvRowLine } from "../certificate-csv.js";
import { renderCertificatePdf } from "../certificate-pdf.js";

export const certificatesRouter = Router();

// Express 4 does not catch a rejected promise (or a synchronous throw
// inside an async function, which JS converts into one) returned by a
// route handler -- it just becomes an unhandled rejection. On this
// project's required Node version (>=22.5, see package.json/db.js) an
// unhandled rejection CRASHES THE ENTIRE PROCESS by default (that's been
// Node's default since v15), taking down every in-flight request for
// every customer, not just the one that hit the bug. Every async handler
// below is wrapped in this so a thrown error becomes a normal, contained
// 500 response instead -- see the error-handling middleware in server.js
// for what actually renders that response.
function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

// BUG FIX (post-audit): this used to be randomBytes(2) -- only 65,536
// possible suffixes per day. Two problems with that: (1) GET
// /certificates/:id is free, public, and unrate-limited by design (that's
// the point -- anyone with the link can verify without a session), so a
// 16-bit-per-day ID space meant someone could brute-force every
// certificate generated on a given day and read another company's
// transaction totals, unique-payer counts, and a sample of real payer
// addresses -- data that's only supposed to reach whoever the company
// chose to hand the link to. (2) it made same-day ID collisions on the
// certificates table's PRIMARY KEY plausible at any real volume, and a
// collision there means insertCertificateWithTransactions.run() throws
// AFTER the anchor transaction already broadcast on-chain (see anchor.js)
// and after the customer already paid for this call.
// 8 random bytes (64 bits) makes both of those infeasible -- brute-forcing
// the ID space is no longer a realistic attack, and a same-day collision
// is astronomically unlikely. insertCertificateWithRetry() below still
// retries on the off chance one occurs anyway, rather than letting it
// blow up the request.
function generateCertificateId() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const rand = randomBytes(8).toString("hex").toUpperCase();
  return `CERT-${date}-${rand}`;
}

function isUniqueConstraintError(err) {
  return typeof err?.message === "string" && err.message.includes("UNIQUE constraint failed");
}

// Generates an ID, tries the atomic insert, and -- purely as a safety net,
// since 64 bits of randomness makes a real collision vanishingly unlikely
// -- retries with a fresh ID a few times if the insert fails specifically
// because that ID already exists, instead of surfacing a confusing 500 for
// something that a retry would silently fix.
const MAX_ID_GENERATION_ATTEMPTS = 5;
function insertCertificateWithRetry(buildParams, transactionRows) {
  let lastErr;
  for (let attempt = 0; attempt < MAX_ID_GENERATION_ATTEMPTS; attempt++) {
    const id = generateCertificateId();
    const params = buildParams(id);
    try {
      insertCertificateWithTransactions.run(params, transactionRows);
      return id;
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

// Same receipt shape as routes/audit.js's toReceipt(), duplicated (not
// imported) to keep this route's output fully self-contained and stable --
// if audit.js's receipt shape changes later, that shouldn't silently change
// what a PAST certificate hashes to when regenerated for comparison. This
// is the shape that gets fed into merkle leafHash() at generation time.
function toReceipt(row) {
  const net = networkConfigFor(row.network);
  let attribution = "unverified";
  try {
    attribution = JSON.parse(row.metadata || "{}")?.attribution || "unverified";
  } catch {
    attribution = "unverified";
  }
  return {
    txId: row.tx_id,
    serviceName: row.service_name,
    payerAddress: row.payer_address,
    payToAddress: row.pay_to_address,
    amount: row.amount,
    asset: row.asset,
    network: row.network,
    loggedAt: row.logged_at,
    attribution,
    verifyUrl: `${net.explorerBase}/transaction/${row.tx_id}`,
  };
}

// Same shape, built instead from a certificate_transactions-joined-with-
// payment_logs row (see db.js) -- used any time we're reconstructing a
// PAST certificate's transactions rather than generating a new one.
// attribution comes straight from the frozen column here rather than being
// re-parsed from metadata, but every field is otherwise identical to
// toReceipt() above -- that equivalence is exactly what makes a leaf hash
// recomputed later match the one computed at generation time.
function receiptFromCertRow(row) {
  const net = networkConfigFor(row.network);
  return {
    txId: row.tx_id,
    serviceName: row.service_name,
    payerAddress: row.payer_address,
    payToAddress: row.pay_to_address,
    amount: row.amount,
    asset: row.asset,
    network: row.network,
    loggedAt: row.logged_at,
    attribution: row.attribution,
    verifyUrl: `${net.explorerBase}/transaction/${row.tx_id}`,
  };
}

// --- from/to query-param date validation ------------------------------------
// BUG FIX (post-audit): `from`/`to` used to go straight into a raw SQL
// string comparison (logged_at >= @date_from / logged_at <= @date_to, see
// getLogsForCertificateStmt in db.js) with zero validation. logged_at is a
// plain TEXT column compared lexically, not a real date type, so a
// malformed value like "banana" didn't error -- it just silently produced
// a wrong/usually-empty result set instead of a 400. Two things have to be
// fixed together, not just one:
//   1. Reject anything that isn't shape-valid AND a real calendar
//      date/time up front, with a clear 400, instead of silently
//      mis-filtering. A regex alone only checks SHAPE ("2024-02-30" has
//      the right shape) -- it can't tell a real calendar date from a
//      fictional one, and naively handing a shape-valid string straight to
//      `new Date(...)` doesn't help either: JS silently ROLLS OVER
//      out-of-range components (Feb 30 becomes Mar 1, hour 25 becomes
//      01:00 the next day) instead of rejecting them. Building the
//      date/time from its individual numeric parts and checking every
//      field round-trips back unchanged (isRealCalendarDateTime below) is
//      what actually catches the rollover.
//   2. Normalize whatever's left into the exact space-separated shape
//      logged_at is actually stored in (see the getLogsForCertificateStmt
//      comment in db.js: 'YYYY-MM-DD HH:MM:SS') before it ever reaches the
//      query. A well-formed ISO value using a "T" separator (e.g. what
//      `new Date().toISOString()` produces) used to go straight into the
//      raw string comparison unmodified -- and silently excluded same-day
//      rows, because "T" (0x54) sorts lexically AFTER the " " (0x20)
//      actually stored in logged_at, so `logged_at >= '2024-01-15T10:00:00'`
//      is false for every row on 2024-01-15 regardless of time of day.
// validateDateParam() returns { error, raw, forQuery }: `raw` is the
// trimmed-but-otherwise-original value (or null if the param was omitted),
// kept for display/storage/hashing so a certificate's reportMetadata keeps
// reflecting exactly what was asked for; `forQuery` is always the
// normalized space-separated shape, and is the ONLY one of the two that
// should ever reach a SQL comparison.
const DATE_PARAM_RE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/;

function isRealCalendarDateTime(y, mo, d, h, mi, s) {
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d &&
    dt.getUTCHours() === h &&
    dt.getUTCMinutes() === mi &&
    dt.getUTCSeconds() === s
  );
}

function validateDateParam(value, paramName) {
  // Omitted entirely -- not an error, just "no filter on this bound".
  if (value === undefined || value === null || value === "") {
    return { error: null, raw: null, forQuery: null };
  }
  if (typeof value !== "string") {
    return { error: `${paramName} must be a date string, not ${typeof value}`, raw: null, forQuery: null };
  }

  const trimmed = value.trim();
  const match = DATE_PARAM_RE.exec(trimmed);
  if (!match) {
    return {
      error: `${paramName} must look like YYYY-MM-DD or YYYY-MM-DD HH:MM[:SS] (got ${JSON.stringify(value)})`,
      raw: null,
      forQuery: null,
    };
  }

  const timePart = match[1]; // e.g. " 10:30:00", "T10:30", or undefined
  const y = Number(trimmed.slice(0, 4));
  const mo = Number(trimmed.slice(5, 7));
  const d = Number(trimmed.slice(8, 10));
  let h = 0, mi = 0, s = 0;
  if (timePart) {
    const [hh, mm, ss] = timePart.slice(1).split(":"); // drop the " "/"T" separator
    h = Number(hh);
    mi = Number(mm);
    s = ss !== undefined ? Number(ss) : 0;
  }

  if (!isRealCalendarDateTime(y, mo, d, h, mi, s)) {
    return {
      error: `${paramName} is not a real calendar date/time (got ${JSON.stringify(value)})`,
      raw: null,
      forQuery: null,
    };
  }

  const pad = (n) => String(n).padStart(2, "0");
  const forQuery = `${y}-${pad(mo)}-${pad(d)} ${pad(h)}:${pad(mi)}:${pad(s)}`;
  return { error: null, raw: trimmed, forQuery };
}

// --- in-memory tree-layer cache ---------------------------------------------
// Certificates are insert-only (never edited after generation -- see
// db.js), so a certificate's Merkle layers, once rebuilt from
// certificate_transactions, never change. Rebuilding them is O(n) (roughly
// 700ms for 100k leaves on this machine); without a cache, every single
// paginated /transactions request or spot-check would pay that cost again.
// This is a plain Map, capped at a small number of certificates and evicted
// LRU (least-recently-used) -- good enough for a resource server handling
// a modest number of distinct certificates at once. It's a pure
// performance optimization: correctness never depends on the cache, since
// it's always rebuilt from the same DB rows getCertificateLeafHashes would
// return anyway (see getCachedLayers below).
//
// BUG FIX (post-audit): this used to evict layerCache.keys().next().value
// on every eviction with no re-touch on a cache HIT -- that's FIFO
// (oldest-inserted-first), not LRU, despite the comment above claiming
// LRU-like behavior and despite this existing specifically to avoid
// rebuilding a 100k-leaf tree (~700ms) repeatedly. A Map iterates keys in
// insertion order and a hit left that order untouched, so a certificate
// requested constantly (e.g. a popular /view page, or a client paginating
// through /transactions) could still get evicted out from under itself by
// a flood of one-off lookups for OTHER certificates, while a certificate
// nobody has revisited since sat safely in the cache just because it
// happened to be inserted more recently. cacheGet()/cacheSet() below fix
// this the same way live-verify.js's cache already does it correctly:
// delete-then-re-set on every hit moves that key to the "newest" end of
// the Map's iteration order, so keys().next().value genuinely is the
// least-recently-used entry, not just the oldest-inserted one.
const MAX_CACHED_CERTIFICATES = 50;
const layerCache = new Map(); // certificateId -> { layers, root }

function cacheGet(certificateId) {
  const hit = layerCache.get(certificateId);
  if (hit) {
    layerCache.delete(certificateId);
    layerCache.set(certificateId, hit); // LRU touch
  }
  return hit;
}
function cacheSet(certificateId, value) {
  if (layerCache.size >= MAX_CACHED_CERTIFICATES) {
    layerCache.delete(layerCache.keys().next().value);
  }
  layerCache.set(certificateId, value);
}

function getCachedLayers(certificateId, expectedRoot) {
  const cached = cacheGet(certificateId);
  if (cached) return cached;

  const leafRows = getCertificateLeafHashes.all(certificateId);
  const layers = buildLayers(leafRows.map((r) => r.leaf_hash));
  const root = merkleRootFromLayers(layers);

  if (expectedRoot && root !== expectedRoot) {
    // Should be unreachable if generation and storage are both correct --
    // surfacing it loudly here beats silently handing out proofs against
    // the wrong root.
    throw new Error(
      `Rebuilt Merkle root for ${certificateId} does not match the stored/anchored root. ` +
      `This certificate's stored leaves may be corrupted.`
    );
  }

  const result = { layers, root };
  cacheSet(certificateId, result);
  return result;
}

// GET /audit/certificate?service=...&from=...&to=...&asset=...&network=testnet|mainnet
certificatesRouter.get("/audit/certificate", asyncRoute(async (req, res) => {
  const { service, from, to, asset, network } = req.query;
  if (!service) return res.status(400).json({ error: "service query param is required" });

  // BUG FIX (post-audit): see the validateDateParam() comment above -- from/
  // to used to skip validation entirely and go straight into a raw SQL
  // string comparison. Done here, before the mainnet gate and before any
  // query/hashing work, so a malformed value fails fast with a clear 400
  // instead of silently mis-filtering or paying for work that gets thrown
  // away.
  const fromResult = validateDateParam(from, "from");
  if (fromResult.error) return res.status(400).json({ error: fromResult.error });
  const toResult = validateDateParam(to, "to");
  if (toResult.error) return res.status(400).json({ error: toResult.error });

  // SECURITY GATE (post-audit): reject a mainnet request up front, before
  // doing any query/hashing work, if this server hasn't opted into mainnet.
  // anchorHash() enforces this same rule independently (see src/anchor.js),
  // so this isn't the only line of defense -- but checking it here too means
  // a disabled-mainnet request fails fast with a clear 403 instead of a
  // generic 502 after paying the merkle-tree-building cost for nothing.
  if (resolveNetworkKey(network) === "mainnet" && !mainnetEnabled()) {
    return res.status(403).json({
      error:
        "Mainnet certificates are disabled on this server -- set RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET " +
        "and RESOURCE_SERVER_ALGORAND_PRIVATE_KEY_MAINNET in .env to enable it, then restart the server.",
    });
  }

  // BUG FIX (post-audit): `network` was previously accepted here but never
  // passed down to the query -- see the comment on getLogsForCertificateStmt
  // in db.js. Resolved through networkConfigFor(...).label (the exact
  // string routes/log.js stores in payment_logs.network -- see there) so
  // the filter matches regardless of which of the three shapes the caller
  // passed (raw CAIP-2 id, our own label, or "testnet"/"mainnet"
  // shorthand -- see resolveNetworkKey in networks.js). This also makes the
  // ledger's network scope match the network anchorHash() below will
  // actually anchor on, which defaults to testnet the same way
  // resolveNetworkKey does when `network` is omitted -- so an unscoped
  // request now consistently reports only the transactions on the network
  // it's anchoring to, instead of silently mixing both networks together.
  const networkLabel = networkConfigFor(network).label;

  const rows = getLogsForCertificate.all({
    service_name: service,
    date_from: fromResult.forQuery,
    date_to: toResult.forQuery,
    asset: asset || null,
    network: networkLabel,
  });

  const receipts = rows.map(toReceipt);

  // BUG FIX (post-audit): summed with BigInt instead of `Number` --
  // `amount` is stored (and validated as an integer at write time, see
  // routes/log.js) as an arbitrary-precision string of base units, but
  // plain `Number` addition only carries 53 bits of integer precision.
  // Enough transactions (or one large one) can push a per-asset total
  // past 2^53 base units (~9,007 USDC at 6 decimals -- not an exotic
  // amount to accumulate across many transactions) and silently lose
  // precision. That matters more here than in an ordinary display bug:
  // this exact object is what gets canonicalized, hashed, and anchored
  // on-chain a few lines down, so a rounded total means the anchored
  // certificate no longer actually matches the sum of its own
  // transactions. Stored back as a STRING per asset -- BigInt itself
  // isn't JSON-serializable, and this same object is later sent verbatim
  // via res.json() below. formatAmount() in certificate-view.js does the
  // matching BigInt-based scaling when it's time to display these.
  const totalsByAsset = rows.reduce((acc, r) => {
    let amount;
    try {
      amount = BigInt(r.amount || 0);
    } catch {
      // Malformed amount (shouldn't happen -- routes/log.js only ever
      // stores integer strings) -- skip rather than let one bad row take
      // down certificate generation for the whole service.
      amount = 0n;
    }
    const current = acc[r.asset] ? BigInt(acc[r.asset]) : 0n;
    acc[r.asset] = (current + amount).toString();
    return acc;
  }, {});

  const flaggedCount = receipts.filter((r) => r.attribution === "unverified").length;
  // Computed once here, while every receipt is in memory anyway for hashing
  // -- NOT recomputed later on every page view. Before this fix, the HTML/
  // PDF view model derived "unique payers" by loading the FULL transactions
  // array on every request just to build a Set from it; storing it as a
  // metadata field alongside totalsByAsset/flaggedCount means later reads
  // never need the full array for this at all.
  const uniquePayerCount = new Set(receipts.map((r) => r.payerAddress)).size;

  // Hash each transaction individually and combine into a tree, rather than
  // hashing the whole report as one blob (see src/merkle.js for why: it's
  // what makes verifying ONE transaction out of 100k+ possible without the
  // other 99,999, and what makes each row independently checkable).
  const tree = buildMerkleTree(receipts);

  // This small object -- NOT the transactions array -- is what actually
  // gets hashed and anchored. It commits to the summary numbers directly
  // and to every individual transaction indirectly, via merkleRoot.
  const reportMetadata = {
    certificateVersion: 2,
    serviceName: service,
    dateFrom: fromResult.raw,
    dateTo: toResult.raw,
    assetFilter: asset || null,
    transactionCount: rows.length,
    totalsByAsset,
    flaggedCount,
    uniquePayerCount,
    merkleRoot: tree.root,
  };

  const { canonical, hash } = hashReport(reportMetadata);

  let anchor;
  try {
    anchor = await anchorHash(hash, network);
  } catch (err) {
    return res.status(502).json({
      error: "Could not anchor certificate hash on-chain",
      reason: err.message,
    });
  }

  const netConfig = networkConfigFor(anchor.network);

  // Freeze each transaction's leaf hash + position + attribution permanently
  // -- see the certificate_transactions table comment in db.js for why this
  // is stored rather than always re-derived from payment_logs later.
  const transactionRows = receipts.map((r, i) => ({
    leaf_index: i,
    tx_id: r.txId,
    leaf_hash: tree.leaves[i],
    attribution: r.attribution,
  }));

  // Both the certificate row and its leaf rows are written together, in one
  // DB transaction, by insertCertificateWithRetry() -- see db.js's
  // insertCertificateWithTransactions for why that atomicity matters (a
  // partial write here used to leave a permanently-broken certificate ID
  // that crashed every future request for it).
  let id;
  try {
    id = insertCertificateWithRetry(
      (certId) => ({
        id: certId,
        service_name: service,
        date_from: fromResult.raw,
        date_to: toResult.raw,
        transaction_count: rows.length,
        report_json: canonical,
        merkle_root: tree.root,
        hash,
        anchor_tx_id: anchor.anchorTxId,
        network: anchor.network,
      }),
      transactionRows
    );
  } catch (err) {
    // The anchor transaction above already broadcast successfully and is
    // irreversible -- but nothing was ever stored under a certificate ID,
    // so there's no orphaned/broken certificate for anyone to hit later.
    // Surface this clearly rather than letting it become an unhandled
    // rejection (see asyncRoute above).
    return res.status(500).json({
      error: "Certificate hash was anchored on-chain, but could not be saved",
      reason: err.message,
      anchorTxId: anchor.anchorTxId,
      anchorExplorerUrl: `${netConfig.explorerBase}/transaction/${anchor.anchorTxId}`,
      note:
        "The anchor transaction above is real and permanent. Contact support with this " +
        "anchorTxId if you paid for this certificate -- it can be re-issued from the anchor.",
    });
  }

  res.status(201).json({
    status: "generated",
    certificateId: id,
    serviceName: service,
    dateFrom: fromResult.raw,
    dateTo: toResult.raw,
    assetFilter: asset || null,
    transactionCount: rows.length,
    totalsByAsset,
    hash,
    merkleRoot: tree.root,
    anchorTxId: anchor.anchorTxId,
    network: anchor.network,
    anchorExplorerUrl: `${netConfig.explorerBase}/transaction/${anchor.anchorTxId}`,
    verifyApiUrl: `/certificates/${id}`,
    verifyPageUrl: `/certificates/${id}/view`,
    liveVerifyUrl: `/verify.html?id=${id}`,
    transactionsUrl: `/certificates/${id}/transactions`,
    csvUrl: `/certificates/${id}/csv`,
    pdfUrl: `/certificates/${id}/pdf`,
  });
}));

// Merges the earliest-few / latest-few / all-flagged buckets (see
// db.js's getCertificateSampleRows) into one deduped, chronologically
// sorted sample.
//
// BUG FIX (post-audit): this used to take a `cap` (default 20), concatenate
// [...flagged, ...head, ...tail], and break out of the loop once `cap` rows
// had been collected. Two bugs stacked there:
//   1. getCertFlaggedStmt itself used to cap at 20 rows (fixed in db.js --
//      it's now unbounded), so "all flagged" wasn't actually all of them.
//   2. Even with that fixed, putting `flagged` FIRST in the concatenation
//      and still capping the merge meant a certificate with ~20+ flagged
//      rows would fill the entire sample with flagged rows and never
//      reach `head`/`tail` at all -- silently dropping "earliest" and
//      "latest" despite that being exactly what certificate-html.js,
//      certificate-pdf.js, and public/verify.js all tell the reader
//      they're looking at.
// There's no cap anymore: every row from every bucket is kept (deduped by
// tx_id, since a row can legitimately land in more than one bucket -- e.g.
// the earliest transaction is also flagged). head/tail are each already
// bounded to 5 by their own queries, so the only unbounded input is
// `flagged`, which is unbounded on purpose -- that's the guarantee being
// made.
function mergeSample({ head, tail, flagged }) {
  const seen = new Set();
  const merged = [];
  for (const row of [...head, ...tail, ...flagged]) {
    if (seen.has(row.tx_id)) continue;
    seen.add(row.tx_id);
    merged.push(row);
  }
  merged.sort((a, b) => a.leaf_index - b.leaf_index);
  return merged;
}

// Attaches { leafIndex, leafHash, proof } to each row using the cached tree
// layers, and reshapes into the receipt fields the HTML/CSV/PDF views and
// public/verify.js all expect.
function attachProofs(rows, layers) {
  return rows.map((row) => ({
    ...receiptFromCertRow(row),
    leafIndex: row.leaf_index,
    leafHash: row.leaf_hash,
    proof: getProof(layers, row.leaf_index),
  }));
}

// SECURITY FIX (post-audit): this is the server-side, automatic version of
// the per-row spot check public/verify.js and scripts/verify-certificate.js
// already did -- except those only ran if someone opted in by visiting
// verify.html or running the CLI script by hand. Nothing recomputed a leaf
// hash as part of the default /view, /pdf, or JSON response, so editing a
// payment_logs/certificate_transactions row's DISPLAYED fields (amount,
// payerAddress, etc.) directly in the DB left every default-page badge
// green: live-verify.js's on-chain check only ever compares the
// certificate's OWN stored hash/merkle_root against the anchor, and never
// re-derives a leaf hash from the row data being rendered, so a display
// column can drift from the frozen leaf_hash it's supposed to match without
// tripping anything a normal visitor sees.
//
// This closes that gap the cheap way: leafHash() is pure, synchronous
// SHA-256 over data already loaded for the sample being rendered -- no
// extra DB query, no network call beyond what attachLiveVerify() already
// makes. Every route that calls attachProofs() on a sample now also calls
// this on the same sample, and both certificate-view.js and
// certificate-html.js surface the result next to the on-chain anchor badge
// instead of only inside verify.html.
//
// What this catches: a row's leaf_hash column no longer matching what its
// OTHER columns (amount, payer, etc.) actually hash to -- i.e. someone
// edited the display data but not the frozen hash next to it (or vice
// versa). What this does NOT catch: someone with DB access editing a row's
// data AND recomputing a matching leaf_hash together, consistently, which
// would also require rebuilding the Merkle root and re-anchoring to still
// pass live-verify.js -- a stronger attack that needs write access plus
// knowledge of this exact hash function, not just a raw UPDATE statement.
function verifyRowIntegrity(rowsWithProofs) {
  const rows = rowsWithProofs.map((t) => {
    const recomputedLeafHash = leafHash(receiptFromApiShape(t));
    return { ...t, rowIntegrityOk: recomputedLeafHash === t.leafHash };
  });
  const mismatchCount = rows.filter((t) => !t.rowIntegrityOk).length;
  return {
    rows,
    summary: {
      checked: rows.length,
      mismatchCount,
      ok: mismatchCount === 0,
    },
  };
}

// attachProofs() already reshapes a DB row into exactly the receipt fields
// leafHash() was computed over at generation time (see receiptFromCertRow),
// plus leafIndex/leafHash/proof tacked on -- this just strips those three
// back off so verifyRowIntegrity() re-hashes the identical shape rather
// than accidentally hashing the extra fields too.
function receiptFromApiShape(t) {
  const { leafIndex, leafHash: _leafHash, proof, ...receipt } = t;
  return receipt;
}

// Loads a certificate row and, unless it's a legacy pre-Merkle certificate
// (merkle_root NULL -- generated before this migration), its cached tree
// layers too. Every route below shares this so "not found" / "legacy"
// handling doesn't get re-implemented five times.
function loadCertificate(id) {
  const row = getCertificateById.get(id);
  if (!row) return { row: null };
  if (!row.merkle_root) return { row, layers: null }; // legacy certificate, no per-row proofs available
  const { layers } = getCachedLayers(id, row.merkle_root);
  return { row, layers };
}

function certificateSummary(row) {
  const netConfig = networkConfigFor(row.network);
  return {
    certificateId: row.id,
    serviceName: row.service_name,
    dateFrom: row.date_from,
    dateTo: row.date_to,
    transactionCount: row.transaction_count,
    generatedAt: row.generated_at,
    hash: row.hash,
    merkleRoot: row.merkle_root || null,
    anchorTxId: row.anchor_tx_id,
    // BUG FIX (post-audit): this field was missing entirely, even though
    // certificate-view.js's buildCertificateViewModel() computes the exact
    // same URL for the server-rendered view, and public/verify.js has
    // depended on cert.verifyApiUrl being present since it was written --
    // every legacy (pre-Merkle) certificate's "raw certificate JSON" link
    // rendered as href="undefined" as a result. Same shape as the one-time
    // POST /audit/certificate response's verifyApiUrl below.
    verifyApiUrl: `/certificates/${row.id}`,
    // Exposed so a client-side check (public/verify.js) can independently
    // confirm the anchor transaction's sender, not just its note content --
    // see the sender-address fix in live-verify.js for why that check
    // matters. May be null if this server has no configured wallet for the
    // certificate's network (e.g. mainnet address unset on a server that
    // only anchors testnet certificates) -- verify.js treats that as "can't
    // check this locally" rather than a mismatch.
    anchorAddress: payToAddressFor(resolveNetworkKey(row.network)) || null,
    network: row.network,
    anchorExplorerUrl: `${netConfig.explorerBase}/transaction/${row.anchor_tx_id}`,
    reportCanonical: row.report_json,
    report: JSON.parse(row.report_json),
  };
}

// Runs the live on-chain check (src/live-verify.js) and attaches the result
// as summary.liveVerify. Split out from certificateSummary() because that
// function is synchronous and used in places that don't need the network
// call (e.g. nowhere left actually, but keeping it a separate opt-in step
// makes it obvious which routes pay the (cached) indexer-call cost).
async function attachLiveVerify(summary) {
  const liveVerify = await verifyAnchorOnChain({
    certificateId: summary.certificateId,
    anchorTxId: summary.anchorTxId,
    network: summary.network,
    expectedHash: summary.hash,
  });
  return { ...summary, liveVerify };
}

// GET /certificates/:id -- FREE, public, no session required. Metadata plus
// a small representative sample, each transaction carrying its own Merkle
// proof -- NOT the full ledger (see /transactions and /csv for that).
certificatesRouter.get("/certificates/:id", asyncRoute(async (req, res) => {
  const { row, layers } = loadCertificate(req.params.id);
  if (!row) return res.status(404).json({ error: "No certificate found for this id" });

  const summary = await attachLiveVerify(certificateSummary(row));

  if (!layers) {
    return res.json({
      ...summary,
      isLegacy: true,
      legacyNote:
        "This certificate was generated before per-transaction Merkle proofs were added. " +
        "Its report.transactions field (if present) is the full legacy blob; there are no " +
        "per-row proofs or a /transactions endpoint for it.",
    });
  }

  const sampleRows = mergeSample(getCertificateSampleRows.headTailFlagged(row.id));
  const withProofs = attachProofs(sampleRows, layers);
  const { rows: sampleTransactions, summary: rowIntegrity } = verifyRowIntegrity(withProofs);
  const isSamplePartial = row.transaction_count > sampleTransactions.length;

  res.json({
    ...summary,
    sampleTransactions,
    rowIntegrity,
    isSamplePartial,
    transactionsUrl: `/certificates/${row.id}/transactions`,
    csvUrl: `/certificates/${row.id}/csv`,
    pdfUrl: `/certificates/${row.id}/pdf`,
    liveVerifyUrl: `/verify.html?id=${row.id}`,
  });
}));

// GET /certificates/:id/transactions?limit=&offset= -- FREE, public,
// paginated. Any page of the full ledger, each row with its own proof.
// This is what lets someone (or public/verify.js's "verify the full
// ledger" button) walk the entire certificate a page at a time instead of
// downloading it all at once -- and what lets the CSV export stream
// instead of building one giant string in memory.
certificatesRouter.get("/certificates/:id/transactions", asyncRoute((req, res) => {
  const { row, layers } = loadCertificate(req.params.id);
  if (!row) return res.status(404).json({ error: "No certificate found for this id" });
  if (!layers) {
    return res.status(410).json({
      error: "This is a legacy certificate with no per-transaction proofs available.",
    });
  }

  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);

  const pageRows = getCertificateTransactionsPage.all({ certificate_id: row.id, limit, offset });
  const transactions = attachProofs(pageRows, layers);

  res.json({
    certificateId: row.id,
    merkleRoot: row.merkle_root,
    transactionCount: row.transaction_count,
    limit,
    offset,
    returned: transactions.length,
    transactions,
  });
}));

// GET /certificates/:id/transactions/:leafIndex -- FREE, public. ONE
// transaction plus its proof -- an O(log n) lookup regardless of how many
// transactions the certificate has. This is the "check row #47392" endpoint.
certificatesRouter.get("/certificates/:id/transactions/:leafIndex", asyncRoute((req, res) => {
  const { row, layers } = loadCertificate(req.params.id);
  if (!row) return res.status(404).json({ error: "No certificate found for this id" });
  if (!layers) {
    return res.status(410).json({
      error: "This is a legacy certificate with no per-transaction proofs available.",
    });
  }

  const leafIndex = Number(req.params.leafIndex);
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= row.transaction_count) {
    return res.status(400).json({ error: `leafIndex must be an integer between 0 and ${row.transaction_count - 1}` });
  }

  const txRow = getCertificateTransactionByIndex.get(row.id, leafIndex);
  if (!txRow) return res.status(404).json({ error: "No transaction at this index" });

  const [transaction] = attachProofs([txRow], layers);
  res.json({
    certificateId: row.id,
    merkleRoot: row.merkle_root,
    transaction,
  });
}));

// GET /certificates/:id/view -- FREE, public. The human-readable page --
// same content and same hash as the JSON above, just rendered.
certificatesRouter.get("/certificates/:id/view", asyncRoute(async (req, res) => {
  const { row, layers } = loadCertificate(req.params.id);
  if (!row) return res.status(404).send("No certificate found for this id");

  const summary = await attachLiveVerify(certificateSummary(row));
  const sampleRows = layers ? mergeSample(getCertificateSampleRows.headTailFlagged(row.id)) : [];
  const withProofs = layers ? attachProofs(sampleRows, layers) : summary.report?.transactions?.slice(0, 20) || [];
  // Legacy (pre-Merkle) certificates have no leaf_hash to recompute against
  // -- same "no per-row proofs" limitation attachProofs() already has for
  // them, so rowIntegrity is left null rather than reporting a false
  // mismatch against data that was never hashed per-row to begin with.
  const { rows: sampleTransactions, summary: rowIntegrity } = layers
    ? verifyRowIntegrity(withProofs)
    : { rows: withProofs, summary: null };
  const isSamplePartial = layers ? row.transaction_count > sampleTransactions.length : false;

  const vm = buildCertificateViewModel({ ...summary, sampleTransactions, rowIntegrity, isSamplePartial, isLegacy: !layers });
  res.type("html").send(renderCertificateHtml(vm));
}));

// GET /certificates/:id/csv -- FREE, public. Full, unsampled ledger export,
// STREAMED row by row instead of built as one string held entirely in
// memory -- the difference matters once a certificate has 100k+ rows. Each
// row carries its own leaf hash and Merkle proof, so someone who saves only
// this CSV (no server, no original JSON) can still confirm any individual
// row against the anchored root later.
certificatesRouter.get("/certificates/:id/csv", asyncRoute((req, res) => {
  const { row, layers } = loadCertificate(req.params.id);
  if (!row) return res.status(404).json({ error: "No certificate found for this id" });

  res.type("csv");
  res.setHeader("Content-Disposition", `attachment; filename="${row.id}.csv"`);

  const summary = certificateSummary(row);

  if (!layers) {
    // Legacy certificate: fall back to the old whole-blob transactions
    // array with no proof columns, so old certificate links still export
    // something rather than erroring.
    const vm = buildCertificateViewModel({
      ...summary,
      sampleTransactions: summary.report?.transactions || [],
      isSamplePartial: false,
      isLegacy: true,
    });
    for (const line of csvMetaLines(vm)) res.write(line + "\n");
    res.write(csvHeaderLine({ withProof: false }) + "\n");
    for (const t of summary.report?.transactions || []) res.write(csvRowLine(t, { withProof: false }) + "\n");
    return res.end();
  }

  const vm = buildCertificateViewModel({ ...summary, sampleTransactions: [], isSamplePartial: false });
  for (const line of csvMetaLines(vm)) res.write(line + "\n");
  res.write(csvHeaderLine({ withProof: true }) + "\n");

  const PAGE_SIZE = 1000;
  let offset = 0;
  // Synchronous, page-at-a-time writes -- payment_logs/certificate_transactions
  // reads are synchronous (node:sqlite), so this loop just needs to yield the
  // event loop between pages on very large exports rather than block it solid.
  function writeNextPage() {
    try {
      const pageRows = getCertificateTransactionsPage.all({ certificate_id: row.id, limit: PAGE_SIZE, offset });
      if (pageRows.length === 0) return res.end();
      const withProofs = attachProofs(pageRows, layers);
      for (const t of withProofs) res.write(csvRowLine(t, { withProof: true }) + "\n");
      offset += pageRows.length;
      if (pageRows.length < PAGE_SIZE) return res.end();
      setImmediate(writeNextPage);
    } catch (err) {
      // BUG FIX (post-audit): this function runs via setImmediate, which
      // is OUTSIDE the original request's call stack -- Express's own
      // try/catch around a route handler (and the asyncRoute wrapper this
      // file uses elsewhere) only guards a handler's initial, synchronous
      // invocation, not callbacks it schedules for later. A throw here
      // used to be a fully uncaught exception with nothing downstream of
      // it to catch it, which crashes the ENTIRE Node process (this
      // project requires Node >=22.5, where an uncaught exception
      // terminates the process by default) -- taking down every
      // in-flight request for every customer over one bad row in one
      // export, not just failing this one download.
      console.error(`CSV export for certificate ${row.id} failed mid-stream at offset ${offset}:`, err);
      // Response headers are already sent by this point (we're mid-stream,
      // possibly mid-file) -- the best available option is to stop
      // cleanly and make the truncation visible in the file itself,
      // rather than hang the connection or silently ship a truncated
      // file that looks complete.
      try {
        res.write(
          `\n# ERROR: export failed before completion (${err.message}). ` +
          `This file is INCOMPLETE -- do not treat it as the full ledger.\n`
        );
      } catch {
        // Response may already be unusable at this point; nothing more we can do.
      }
      res.end();
    }
  }
  writeNextPage();
}));

// GET /certificates/:id/pdf -- FREE, public. Same sampled content as /view,
// downloadable, with a QR code into the live browser verify page.
certificatesRouter.get("/certificates/:id/pdf", asyncRoute(async (req, res) => {
  const { row, layers } = loadCertificate(req.params.id);
  if (!row) return res.status(404).json({ error: "No certificate found for this id" });

  const summary = await attachLiveVerify(certificateSummary(row));
  const sampleRows = layers ? mergeSample(getCertificateSampleRows.headTailFlagged(row.id)) : [];
  const withProofs = layers ? attachProofs(sampleRows, layers) : summary.report?.transactions?.slice(0, 20) || [];
  const { rows: sampleTransactions, summary: rowIntegrity } = layers
    ? verifyRowIntegrity(withProofs)
    : { rows: withProofs, summary: null };
  const isSamplePartial = layers ? row.transaction_count > sampleTransactions.length : false;

  // Absolute, not relative -- this is what goes into the printed/downloaded
  // PDF's QR code, which has to work when scanned from a phone with no
  // browser context to resolve a relative path against.
  const origin = `${req.protocol}://${req.get("host")}`;

  const vm = buildCertificateViewModel({
    ...summary,
    sampleTransactions,
    rowIntegrity,
    isSamplePartial,
    isLegacy: !layers,
    liveVerifyUrl: `/verify.html?id=${row.id}`,
    liveVerifyUrlAbsolute: `${origin}/verify.html?id=${row.id}`,
  });
  try {
    const pdfBytes = await renderCertificatePdf(vm);
    res.type("pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${row.id}.pdf"`);
    res.send(pdfBytes);
  } catch (err) {
    res.status(500).json({ error: "Could not render PDF", reason: err.message });
  }
}));
