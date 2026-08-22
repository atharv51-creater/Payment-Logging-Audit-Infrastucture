// db.js
// One SQLite file is our whole "audit log" storage. Uses Node's BUILT-IN
// sqlite module (node:sqlite) — no native compilation, no node-gyp, no
// "works on my machine" build errors. Ships with Node itself.
// Requires Node 22.5+ (check with `node --version`).

import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const dbPath = process.env.DATABASE_PATH || path.join(DATA_DIR, "audit.db");
export const db = new DatabaseSync(dbPath);

// One row = one payment event we've logged and can produce as an
// auditable receipt later. tx_id is the Algorand transaction ID —
// that's the piece of proof this whole project is built around.
db.exec(`
  CREATE TABLE IF NOT EXISTS payment_logs (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    tx_id          TEXT UNIQUE NOT NULL,
    service_name   TEXT NOT NULL,
    payer_address  TEXT NOT NULL,
    pay_to_address TEXT,
    amount         TEXT NOT NULL,
    asset          TEXT NOT NULL DEFAULT 'USDC',
    network        TEXT NOT NULL DEFAULT 'algorand-testnet',
    metadata       TEXT,
    logged_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_payment_logs_service
  ON payment_logs (service_name);
`);

// `endpoint` -- which API route/path this logged payment was actually FOR
// (e.g. "/v1/summarize", "POST /log" callers' own downstream route, or
// req.originalUrl for this server's own auto-logged routes). Added so the
// dashboard (wallet.js/transaction.js -- see public/wallet.js,
// public/transaction.js) can show and group by "which endpoint" directly,
// instead of only having that buried inside the unstructured, allowlisted
// `metadata` JSON blob (metadata.route -- see metadata_allowlist above and
// auto-log-settlement.js). This is a real, queryable, indexed column now,
// not a metadata convention: POST /log accepts an optional top-level
// `endpoint` field (routes/log.js), and auto-log-settlement.js sets it to
// req.originalUrl for this server's own gated routes. NULL for older rows
// logged before this column existed, and for any caller that doesn't send
// one -- callers aren't required to have "endpoints" (some services log a
// single flat activity), so this is intentionally optional, not backfilled.
try {
  db.exec(`ALTER TABLE payment_logs ADD COLUMN IF NOT EXISTS endpoint TEXT;`);
} catch {
  try {
    db.exec(`ALTER TABLE payment_logs ADD COLUMN endpoint TEXT;`);
  } catch {
    // Column already exists -- nothing to do.
  }
}

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_payment_logs_service_endpoint
  ON payment_logs (service_name, endpoint);
`);

// Which keys inside a logged payment's `metadata` JSON are ever allowed to
// leave the server through a free/public-facing response (currently
// /audit/lookup and /audit/report -- see src/metadata-filter.js). metadata
// itself is caller-supplied and unvalidated (see POST /log in
// routes/log.js), so without this, opening those endpoints up would echo
// back whatever a logging client happened to put in there. This table is
// the allowlist; anything not in it gets stripped before a response is
// built, regardless of what a company chose to send when it logged.
db.exec(`
  CREATE TABLE IF NOT EXISTS metadata_allowlist (
    key       TEXT PRIMARY KEY,
    added_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Seed with the one key allowed today ("which endpoint it has logged" --
// matches the `route` field auto-log-settlement.js already writes for
// self-logged payments, see middleware/auto-log-settlement.js). INSERT OR
// IGNORE means this only ever does something on a brand-new database --
// once the row exists, re-running this on every boot is a no-op, so an
// operator removing "route" later via the admin route/CLI stays removed.
db.exec(`INSERT OR IGNORE INTO metadata_allowlist (key) VALUES ('route');`);

const getMetadataAllowlistStmt = db.prepare(`SELECT key FROM metadata_allowlist ORDER BY key ASC`);
export const getMetadataAllowlist = {
  all: () => getMetadataAllowlistStmt.all().map((row) => row.key),
};

const addMetadataAllowlistKeyStmt = db.prepare(`INSERT OR IGNORE INTO metadata_allowlist (key) VALUES (?)`);
export const addMetadataAllowlistKey = { run: (key) => addMetadataAllowlistKeyStmt.run(key) };

const removeMetadataAllowlistKeyStmt = db.prepare(`DELETE FROM metadata_allowlist WHERE key = ?`);
export const removeMetadataAllowlistKey = { run: (key) => removeMetadataAllowlistKeyStmt.run(key) };

// One row = one generated audit certificate. `report_json` is now the
// canonical string of just the small METADATA object (service, date range,
// totals, flaggedCount, and merkle_root) -- NOT the full transaction array
// anymore. That's the fix for the "megabytes reloaded on every page view"
// problem: this row stays small (a few hundred bytes) no matter whether the
// certificate covers 10 transactions or 10 million. The individual
// transactions live in certificate_transactions below, keyed by leaf index,
// and are only ever loaded in the small slices a given request actually
// needs (a sample for the HTML/PDF view, a page for pagination, one row for
// a spot-check proof) instead of all at once.
//
// `hash` is sha256(canonicalize({...metadata, merkleRoot})) -- so it still
// commits to BOTH the summary numbers (transaction count, totals, date
// range) AND, via merkle_root, every individual transaction. `merkle_root`
// is stored explicitly too (not just buried inside report_json) because the
// verify page and CSV/PDF exports need it directly, and because it's the
// value a client rebuilds independently from the full transaction set to
// check against `hash`/anchor_tx_id.
db.exec(`
  CREATE TABLE IF NOT EXISTS certificates (
    id                 TEXT PRIMARY KEY,
    service_name       TEXT NOT NULL,
    date_from          TEXT,
    date_to            TEXT,
    transaction_count  INTEGER NOT NULL,
    report_json        TEXT NOT NULL,
    merkle_root        TEXT,
    hash               TEXT NOT NULL,
    anchor_tx_id       TEXT NOT NULL,
    network            TEXT NOT NULL,
    generated_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Certificates generated before this column existed have merkle_root = NULL
// -- routes/certificates.js and certificate-view.js treat that as a legacy
// certificate (whole-report hash only, no per-row proofs) rather than
// erroring, so old certificate links don't break. New Node/SQLite versions
// support "ADD COLUMN IF NOT EXISTS" directly; the try/catch is only a
// safety net for older bundled SQLite where that syntax itself would throw.
try {
  db.exec(`ALTER TABLE certificates ADD COLUMN IF NOT EXISTS merkle_root TEXT;`);
} catch {
  try {
    db.exec(`ALTER TABLE certificates ADD COLUMN merkle_root TEXT;`);
  } catch {
    // Column already exists (or DB predates this migration in some other
    // way we can't detect cheaply) -- either way, nothing to do.
  }
}

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_certificates_service
  ON certificates (service_name);
`);

// One row = one transaction's position and Merkle leaf hash within a
// certificate. This is the piece that makes per-row verification possible
// without needing the other rows: leaf_hash is frozen at generation time
// (sha256("00" + canonicalize(receipt)), see src/merkle.js), so it never
// depends on the shape of toReceipt() in routes/certificates.js staying the
// same in some future version of this code -- a certificate's cryptographic
// commitment is fixed forever the moment it's generated, independent of the
// app around it. `attribution` is duplicated from the receipt here (rather
// than re-parsed from payment_logs.metadata on every read) purely so the
// HTML/PDF sampler can find "which rows are flagged" with a plain WHERE
// clause instead of loading and JSON-parsing every row in the certificate.
// tx_id lets the human-readable fields (payer, amount, timestamp, ...) be
// joined back from payment_logs on demand -- those rows are never updated
// after insert, so that join is safe to trust as unchanged from generation
// time.
db.exec(`
  CREATE TABLE IF NOT EXISTS certificate_transactions (
    certificate_id  TEXT NOT NULL,
    leaf_index      INTEGER NOT NULL,
    tx_id           TEXT NOT NULL,
    leaf_hash       TEXT NOT NULL,
    attribution     TEXT NOT NULL,
    PRIMARY KEY (certificate_id, leaf_index)
  );
`);

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_certificate_transactions_cert
  ON certificate_transactions (certificate_id);
`);

// Once a payment_logs row is referenced by certificate_transactions, it's
// part of a Merkle root that's already been anchored on Algorand -- any
// change to it would make that root fail to reproduce, which is the whole
// point of certification. insertVerifiedLog() above is deliberately the
// only exported way to WRITE a payment_logs row, and there is in fact no
// UPDATE/DELETE against payment_logs anywhere in this codebase today -- but
// nothing stopped a future call site (an admin script, a "fix a typo" PR)
// from adding one silently. These triggers turn "certified rows don't
// change" from an app-level convention into something the SQLite engine
// itself enforces and throws on.
//
// Scope is deliberately narrow: only rows already pulled into a
// certificate are locked. Uncertified payment_logs rows are completely
// unaffected -- still freely insertable/fixable, so seed data, bug fixes,
// and iteration on anything not yet certified keep working exactly as
// before.
//
// CAVEAT -- read this before leaning on it in a pitch: this trigger is
// enforced by SQLite for normal DML executed through this app (or any
// client going through normal SQL). SQLite has no privilege separation
// between DDL and DML the way Postgres/MySQL GRANT/REVOKE does -- anyone
// with direct filesystem access to audit.db (ops access, a copied backup,
// `sqlite3 audit.db` on the CLI) can run `DROP TRIGGER
// trg_no_update_certified_payment_logs;`, edit the row, and recreate the
// trigger after. There's no way to make SQLite itself prevent that. So this
// protects against your own app's bugs and against anyone going through
// the public API -- it is NOT what makes the tamper claim true. That's
// merkle_root + anchor_tx_id on certificates (above): any post-certification
// edit to payment_logs, trigger bypassed or not, makes the re-derived
// Merkle root fail to match the value anchored on Algorand, which anyone
// can check independently on the verify page without trusting this trigger,
// this server, or its operator. Call the property this trigger gives you
// "tamper-evident," not "tamper-proof" -- the anchor is what makes it proof.
db.exec(`
  CREATE TRIGGER IF NOT EXISTS trg_no_update_certified_payment_logs
  BEFORE UPDATE ON payment_logs
  WHEN EXISTS (
    SELECT 1 FROM certificate_transactions WHERE certificate_transactions.tx_id = OLD.tx_id
  )
  BEGIN
    SELECT RAISE(ABORT, 'payment_logs row is referenced by a certificate and cannot be modified');
  END;
`);

db.exec(`
  CREATE TRIGGER IF NOT EXISTS trg_no_delete_certified_payment_logs
  BEFORE DELETE ON payment_logs
  WHEN EXISTS (
    SELECT 1 FROM certificate_transactions WHERE certificate_transactions.tx_id = OLD.tx_id
  )
  BEGIN
    SELECT RAISE(ABORT, 'payment_logs row is referenced by a certificate and cannot be deleted');
  END;
`);

// One row per REJECTED /log or auto-log attempt -- duplicates (possible
// replay), attribution mismatches, and failed on-chain verification. These
// are never created as payment_logs rows (a rejected claim never becomes an
// "audit record"), but throwing them away entirely means the dashboard's
// Fraud & Alerts page would have nothing to show even when the system is
// correctly catching bad claims. This table exists purely so that
// protective behavior is visible, not to store anything less trustworthy
// than what's already in payment_logs.
db.exec(`
  CREATE TABLE IF NOT EXISTS rejected_attempts (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    tx_id          TEXT,
    service_name   TEXT,
    payer_address  TEXT,
    pay_to_address TEXT,
    amount         TEXT,
    asset          TEXT,
    network        TEXT,
    reason         TEXT NOT NULL,
    source         TEXT NOT NULL,
    attempted_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_rejected_attempts_service
  ON rejected_attempts (service_name);
`);

// Same `endpoint` addition as payment_logs above, for the same reason: the
// Fraud & Alerts view (public/fraud.js -> GET /dashboard/fraud) can then
// show which of the caller's routes a rejected claim was for, not just
// verified ones. Optional/nullable for the same reasons.
try {
  db.exec(`ALTER TABLE rejected_attempts ADD COLUMN IF NOT EXISTS endpoint TEXT;`);
} catch {
  try {
    db.exec(`ALTER TABLE rejected_attempts ADD COLUMN endpoint TEXT;`);
  } catch {
    // Column already exists -- nothing to do.
  }
}

// Short-lived, single-use nonces for dashboard login (see src/auth.js).
// Separate from services.registrationChallenge()'s challenge, which is
// intentionally static/deterministic (fine for a one-time ownership claim)
// -- a login challenge must NOT be reusable indefinitely, or anyone who
// ever observed one valid signature could log in forever.
db.exec(`
  CREATE TABLE IF NOT EXISTS login_nonces (
    nonce          TEXT PRIMARY KEY,
    service_name   TEXT NOT NULL,
    pay_to_address TEXT NOT NULL,
    expires_at     TEXT NOT NULL,
    used           INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    token          TEXT PRIMARY KEY,
    service_name   TEXT NOT NULL,
    pay_to_address TEXT NOT NULL,
    expires_at     TEXT NOT NULL,
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Short-lived, single-use nonces for WALLET-BASED registration (see
// issueWalletRegistrationChallenge / registerServiceWithSignedTxn in
// src/services.js). This is a separate, additive path alongside the
// original signBytes-based registerService()/registrationChallenge() --
// that original path (still used by scripts/register-service.js,
// reassignService(), and scripts/admin-action.js) is untouched. A
// dedicated table (rather than reusing login_nonces) keeps the two nonce
// spaces from ever being confused with one another.
db.exec(`
  CREATE TABLE IF NOT EXISTS registration_nonces (
    nonce          TEXT PRIMARY KEY,
    service_name   TEXT NOT NULL,
    pay_to_address TEXT NOT NULL,
    expires_at     TEXT NOT NULL,
    used           INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// A service_name is just a free-text label until it's registered here.
// Registering binds a service_name to ONE Algorand address, proven by a
// signature (see src/services.js) -- so from then on, /log can no longer
// accept a claim under that service_name unless the payment actually went
// to that registered address. First registration wins; a name can't be
// stolen out from under its owner later.
//
// `approved` is a SEPARATE concept from registration, added for operator-
// controlled onboarding (allowlist mode -- see requireApprovedService() in
// services.js). Registration proves WHO a service_name belongs to; it's
// self-service and anyone can do it -- it was never meant to be a
// permission gate. `approved` is the actual permission gate: it defaults to
// 0 for every newly registered row, and ONLY an admin (via ADMIN_API_KEY)
// can flip it. That's what makes it a real hand-picked allowlist instead of
// "anyone who bothers to sign a message" -- a client can prove their wallet
// all day and still not be let through until an operator decides to let
// them in, e.g. because there's capacity for them.
db.exec(`
  CREATE TABLE IF NOT EXISTS services (
    service_name   TEXT PRIMARY KEY,
    pay_to_address TEXT NOT NULL,
    registered_at  TEXT NOT NULL DEFAULT (datetime('now')),
    approved       INTEGER NOT NULL DEFAULT 0,
    approved_at    TEXT
  );
`);

// Migration for databases created before `approved`/`approved_at` existed --
// same try/catch-fallback pattern as the certificates.merkle_root migration
// above, for the same reason (older bundled SQLite may not support
// "ADD COLUMN IF NOT EXISTS" directly).
//
// `status` is an ADDITIVE label alongside `approved` (kept for backward
// compatibility -- checkApproval() and every existing call site still reads
// the boolean), not a replacement for it. The reason it's worth having: a
// service that's never been reviewed (approved=0, approved_at=NULL) and one
// an admin explicitly blocked (also approved=0, approved_at=NULL -- see
// blockService() in services.js) are indistinguishable from `approved`
// alone. That matters most right on GET /admin/services?status=pending
// (src/routes/admin.js), whose whole point is "show me who's waiting for
// review" -- without this column that view also silently includes every
// blocked service forever, with no way to tell the two apart in the admin
// dashboard. `status` is set explicitly by registerService() (-> 'pending'),
// approveService() (-> 'approved'), and blockService() (-> 'blocked'); the
// DEFAULT here only matters for rows written before this column existed.
for (const [column, type] of [
  ["approved", "INTEGER NOT NULL DEFAULT 0"],
  ["approved_at", "TEXT"],
  ["status", "TEXT NOT NULL DEFAULT 'pending'"],
]) {
  try {
    db.exec(`ALTER TABLE services ADD COLUMN IF NOT EXISTS ${column} ${type};`);
  } catch {
    try {
      db.exec(`ALTER TABLE services ADD COLUMN ${column} ${type};`);
    } catch {
      // Column already exists -- nothing to do.
    }
  }
}

// Backfill for rows that predate the `status` column: an already-approved
// row should read as 'approved', not the column default of 'pending'.
// Blocked-vs-pending can't be reconstructed retroactively (that's exactly
// the distinction this migration didn't have yet) -- those pre-existing
// not-approved rows land as 'pending', which is the safer of the two to
// default to (a wrongly-shown "pending" just means an admin re-reviews it;
// a wrongly-hidden "blocked" would not). Idempotent: rows already tagged
// 'approved' by a previous boot of this migration are left alone.
db.exec(`UPDATE services SET status = 'approved' WHERE approved = 1 AND status != 'approved';`);

const insertLogStmt = db.prepare(`
  INSERT INTO payment_logs
    (tx_id, service_name, payer_address, pay_to_address, amount, asset, network, metadata, endpoint)
  VALUES
    (@tx_id, @service_name, @payer_address, @pay_to_address, @amount, @asset, @network, @metadata, @endpoint)
`);

// NOT exported. The only supported way to write a payment_logs row is
// insertVerifiedLog() below -- see the comment there for why this is split
// out instead of exporting the raw statement the way every other table in
// this file does.
function insertLogUnsafe(params) {
  // `endpoint` is optional (see the ALTER TABLE comment above) -- callers
  // that don't pass it (older code, or a service that has no notion of
  // "endpoints") get NULL rather than insertLogStmt throwing on a missing
  // named parameter.
  return insertLogStmt.run({ endpoint: null, ...params });
}

/**
 * The only supported way to write a payment_logs row.
 *
 * SECURITY: as of the post-launch hardening pass, this is deliberately NOT
 * the same shape as every other insert in this file (which just exposes
 * `{ run }` directly). payment_logs is the one table where an unverified
 * write is a real integrity problem -- it's the thing every audit report
 * and certificate is built from. Today there are exactly two call sites
 * (routes/log.js and middleware/auto-log-settlement.js) and both already
 * verify on-chain before inserting, so this doesn't change behavior for
 * either of them. What it does is make it impossible to ADD a third call
 * site later (an admin script, a bugfix, a new feature) that writes to
 * payment_logs without also passing a verification result -- instead of
 * silently succeeding, it throws.
 *
 * @param {object} params - same shape insertLogStmt expects (tx_id, service_name, ...)
 * @param {{verified: boolean}} verification - the object returned by
 *   verifyTxOnChain() (or verifyWithRetry()) for this exact claim. Must have
 *   verified === true.
 */
export function insertVerifiedLog(params, verification) {
  if (!verification || verification.verified !== true) {
    throw new Error(
      `insertVerifiedLog() was called for tx_id "${params?.tx_id}" without a passing ` +
      "on-chain verification result (verification.verified !== true). Every payment_logs " +
      "row must be backed by a verifyTxOnChain() call that returned verified: true first -- " +
      "see routes/log.js or middleware/auto-log-settlement.js for the expected pattern. " +
      "This is a safety check, not a normal error path: if you're seeing this, some code " +
      "path is trying to write to payment_logs without verifying first."
    );
  }
  return insertLogUnsafe(params);
}

const getLogByTxIdStmt = db.prepare(`SELECT * FROM payment_logs WHERE tx_id = ?`);
export const getLogByTxId = { get: (txId) => getLogByTxIdStmt.get(txId) };

const getLogsByServiceStmt = db.prepare(`
  SELECT * FROM payment_logs WHERE service_name = ? ORDER BY logged_at DESC
`);
export const getLogsByService = { all: (service) => getLogsByServiceStmt.all(service) };

// Used when generating a certificate: same shape as getLogsByService, but
// optionally bounded to a date range, a single asset, and/or a single
// network. SQLite string comparison works correctly here because
// logged_at is always stored as ISO 8601 ('YYYY-MM-DD HH:MM:SS'), which
// sorts identically as text or as a date.
//
// BUG FIX (post-audit): this query used to have no @network clause at all
// -- `network` was accepted on GET /audit/certificate and used to gate
// mainnet and to pick which chain to anchor the hash on, but never to
// scope which rows were pulled in. Since a service can log both testnet
// and mainnet payments under the same service_name, requesting
// ?network=mainnet could silently produce a certificate anchored on
// mainnet whose ledger actually contained testnet (fake-money) rows, or
// vice versa. The caller (routes/certificates.js) now resolves whatever
// network value it received down to the exact label stored in the
// `network` column (via networkConfigFor(...).label -- see networks.js)
// before passing it in here, so this can do a plain equality check rather
// than re-implementing that normalization in SQL.
const getLogsForCertificateStmt = db.prepare(`
  SELECT * FROM payment_logs
  WHERE service_name = @service_name
    AND (@date_from IS NULL OR logged_at >= @date_from)
    AND (@date_to IS NULL OR logged_at <= @date_to)
    AND (@asset IS NULL OR asset = @asset)
    AND (@network IS NULL OR network = @network)
  ORDER BY logged_at ASC
`);
export const getLogsForCertificate = {
  all: (params) => getLogsForCertificateStmt.all({ asset: null, network: null, ...params }),
};

const getAllLogsStmt = db.prepare(`
  SELECT * FROM payment_logs ORDER BY logged_at DESC LIMIT 100
`);
export const getAllLogs = { all: () => getAllLogsStmt.all() };

// --- dashboard pagination / aggregation -------------------------------------
// routes/dashboard.js used to call getLogsByService.all() -- EVERY row for
// the service -- and then .slice()/.reduce() in JS, even just to show 10
// recent rows or a handful of asset totals. At 100k+ rows per service
// that's the full table loaded into memory on every dashboard page view.
// These push the same work into SQL instead, so only the rows/aggregates
// actually needed ever leave the database.

const getLogsByServicePageStmt = db.prepare(`
  SELECT * FROM payment_logs
  WHERE service_name = @service_name
  ORDER BY logged_at DESC
  LIMIT @limit OFFSET @offset
`);
export const getLogsByServicePage = {
  all: (params) => getLogsByServicePageStmt.all(params),
};

const getLogCountByServiceStmt = db.prepare(`
  SELECT COUNT(*) AS count FROM payment_logs WHERE service_name = ?
`);
export const getLogCountByService = {
  get: (service) => getLogCountByServiceStmt.get(service).count,
};

// BUG FIX (post-audit): all three aggregates below used to do
// `SUM(CAST(amount AS REAL))` in SQL -- which reintroduces, in this file,
// the exact precision bug already fixed in routes/certificates.js's
// totalsByAsset (see the BUG FIX comment there and in
// certificate-view.js's formatAmount): `amount` is an arbitrary-precision
// base-unit integer string, and SQLite's REAL is an IEEE-754 double with
// the same 53-bit mantissa as JS Number, so casting to REAL before
// summing silently rounds past 2^53 base units (~9,007 USDC at 6
// decimals) exactly like `Number(amount)` did. node:sqlite's
// DatabaseSync only supports scalar user-defined functions (checked
// against this repo's Node version -- there's no step/final aggregate
// hook), so exact BigInt summation can't happen *inside* SQLite here the
// way it can for asset/service filtering. `sumAmounts` below does the
// addition in JS with BigInt instead, fed by `.iterate()` -- a row-by-row
// cursor, not `.all()` -- selecting only the couple of columns each
// aggregate actually needs, not full rows. That keeps the spirit of the
// "don't materialize the whole table" fix these queries were written for
// (see the "dashboard pagination / aggregation" comment above): SQL still
// does the WHERE filter and only the needed columns ever leave the
// database, just without SQL doing the final SUM.
function sumAmounts(currentTotal, amount) {
  let n;
  try {
    n = BigInt(amount ?? 0);
  } catch {
    n = 0n;
  }
  return ((currentTotal ? BigInt(currentTotal) : 0n) + n).toString();
}

const getTotalsByAssetRowsStmt = db.prepare(`
  SELECT asset, amount FROM payment_logs WHERE service_name = ?
`);
export const getTotalsByAssetForService = {
  all: (service) => {
    const totals = new Map(); // asset -> BigInt-exact total (string)
    for (const row of getTotalsByAssetRowsStmt.iterate(service)) {
      totals.set(row.asset, sumAmounts(totals.get(row.asset), row.amount));
    }
    return Array.from(totals, ([asset, total]) => ({ asset, total }));
  },
};

// Added for the dashboard "Volume by Asset" time-series chart (1D/1W/1M/
// 6M/1Y/Custom range tabs) -- routes/dashboard.js buckets these rows by
// hour/day/week/month and sums them with the same BigInt-safe approach as
// sumAmounts above, since bucket granularity depends on the requested
// range and can't be fixed once in SQL here. Only logged_at, asset, and
// amount are selected (never full rows), and the WHERE clause still does
// all the service + date-range filtering in SQLite, consistent with the
// "don't materialize more than needed" reasoning used throughout this file.
const getLogsInRangeRowsStmt = db.prepare(`
  SELECT logged_at, asset, amount FROM payment_logs
  WHERE service_name = ? AND logged_at >= ? AND logged_at <= ?
  ORDER BY logged_at ASC
`);
export const getLogsInRangeForService = {
  all: (service, startIso, endIso) => getLogsInRangeRowsStmt.all(service, startIso, endIso),
};

// Same shape routes/dashboard.js previously built by hand in JS from every
// row (callCount + totals per payer wallet). Still returns one row per
// wallet, without ever materializing full payment_logs rows in Node --
// grouping/summing happens over just (payer_address, asset, amount), same
// BigInt reasoning as getTotalsByAssetForService above.
const getWalletAggregateRowsStmt = db.prepare(`
  SELECT payer_address, asset, amount FROM payment_logs WHERE service_name = ?
`);
export const getWalletAssetAggregatesForService = {
  all: (service) => {
    const groups = new Map(); // "payer_address\x00asset" -> aggregate row
    for (const row of getWalletAggregateRowsStmt.iterate(service)) {
      const key = `${row.payer_address}\x00${row.asset}`;
      const existing = groups.get(key);
      if (existing) {
        existing.callCount += 1;
        existing.total = sumAmounts(existing.total, row.amount);
      } else {
        groups.set(key, {
          walletAddress: row.payer_address,
          asset: row.asset,
          callCount: 1,
          total: sumAmounts(undefined, row.amount),
        });
      }
    }
    return Array.from(groups.values());
  },
};

// One row per (endpoint, asset) actually called under this service, with a
// call count and total. Rows where endpoint IS NULL (logged before the
// `endpoint` column existed, or by a caller that never sent one) are
// grouped together under NULL rather than dropped -- routes/dashboard.js
// labels that bucket "Unspecified" rather than hiding that volume. Same
// JS-side BigInt grouping as getWalletAssetAggregatesForService above, and
// the NULL grouping still works the same way SQL's GROUP BY would (every
// NULL endpoint stringifies to the same map key).
const getEndpointAggregateRowsStmt = db.prepare(`
  SELECT endpoint, asset, amount FROM payment_logs WHERE service_name = ?
`);
export const getEndpointAggregatesForService = {
  all: (service) => {
    const groups = new Map(); // "endpoint\x00asset" -> aggregate row
    for (const row of getEndpointAggregateRowsStmt.iterate(service)) {
      const key = `${row.endpoint}\x00${row.asset}`;
      const existing = groups.get(key);
      if (existing) {
        existing.callCount += 1;
        existing.total = sumAmounts(existing.total, row.amount);
      } else {
        groups.set(key, {
          endpoint: row.endpoint,
          asset: row.asset,
          callCount: 1,
          total: sumAmounts(undefined, row.amount),
        });
      }
    }
    return Array.from(groups.values());
  },
};

// --- certificates -----------------------------------------------------------

const insertCertificateStmt = db.prepare(`
  INSERT INTO certificates
    (id, service_name, date_from, date_to, transaction_count, report_json, merkle_root, hash, anchor_tx_id, network)
  VALUES
    (@id, @service_name, @date_from, @date_to, @transaction_count, @report_json, @merkle_root, @hash, @anchor_tx_id, @network)
`);
// Not exported on its own anymore -- see insertCertificateWithTransactions
// below for why. Kept as a named statement (rather than inlined) purely so
// the SQL itself stays easy to read next to its sibling statement.
const insertCertificateOnly = { run: (params) => insertCertificateStmt.run(params) };

const getCertificateByIdStmt = db.prepare(`SELECT * FROM certificates WHERE id = ?`);
export const getCertificateById = { get: (id) => getCertificateByIdStmt.get(id) };

const getCertificatesByServiceStmt = db.prepare(`
  SELECT * FROM certificates WHERE service_name = ? ORDER BY generated_at DESC
`);
export const getCertificatesByService = { all: (service) => getCertificatesByServiceStmt.all(service) };

// --- certificate_transactions (Merkle leaves) -------------------------------
// One row per transaction included in a certificate -- see the table
// comment above for why leaf_hash and attribution are frozen here instead
// of always being re-derived from payment_logs.

const insertCertificateTransactionStmt = db.prepare(`
  INSERT INTO certificate_transactions (certificate_id, leaf_index, tx_id, leaf_hash, attribution)
  VALUES (@certificate_id, @leaf_index, @tx_id, @leaf_hash, @attribution)
`);

// BUG FIX (post-audit): the `certificates` row and its `certificate_transactions`
// leaf rows used to be inserted as two SEPARATE statements/transactions --
// insertCertificate.run() committed on its own, THEN insertCertificateTransactions.run()
// ran its own BEGIN/COMMIT. If the second insert ever failed partway (disk
// I/O error, OOM on a very large certificate, process killed mid-loop) the
// first insert was already durably committed -- and its own on-chain anchor
// transaction had ALREADY been broadcast (irreversible) by the time either
// insert runs. The result: a permanently "live" certificate row whose
// merkle_root doesn't match its (empty or partial) certificate_transactions
// rows. Every future read of that one certificate would then hit the
// rebuilt-root-mismatch check in routes/certificates.js's getCachedLayers()
// and throw -- repeatably, for anyone who requests that certificate ID ever
// again.
//
// Wrapping both inserts in ONE transaction fixes the root cause: either the
// certificate and every one of its leaf rows land together, or neither does
// and the caller (routes/certificates.js) gets a clean, catchable error
// instead of a half-written, permanently-broken certificate ID. This does
// NOT undo the on-chain anchor transaction (that's real and irreversible
// either way) -- but a rolled-back DB means the certificate ID was never
// handed out, so nothing can be requested against the orphaned anchor.
export const insertCertificateWithTransactions = {
  run: (certificateParams, transactionRows) => {
    db.exec("BEGIN");
    try {
      insertCertificateOnly.run(certificateParams);
      for (const row of transactionRows) {
        insertCertificateTransactionStmt.run({ certificate_id: certificateParams.id, ...row });
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  },
};

const getCertificateTransactionCountStmt = db.prepare(`
  SELECT COUNT(*) AS count FROM certificate_transactions WHERE certificate_id = ?
`);
export const getCertificateTransactionCount = {
  get: (certificateId) => getCertificateTransactionCountStmt.get(certificateId).count,
};

// Every leaf, in order, but ONLY the small fixed-size columns (index + 64
// hex char hash) -- what's needed to rebuild the tree and hand out proofs,
// without pulling in every transaction's full payer/amount/timestamp detail
// just to compute a root.
const getCertificateLeafHashesStmt = db.prepare(`
  SELECT leaf_index, tx_id, leaf_hash FROM certificate_transactions
  WHERE certificate_id = ? ORDER BY leaf_index ASC
`);
export const getCertificateLeafHashes = {
  all: (certificateId) => getCertificateLeafHashesStmt.all(certificateId),
};

// One page of human-readable transactions for a certificate, joined back to
// payment_logs (immutable, insert-only) for the display fields that aren't
// duplicated in certificate_transactions. Powers GET
// /certificates/:id/transactions and the full-ledger CSV export -- neither
// of which needs to hold the whole certificate in memory at once.
const getCertificateTransactionsPageStmt = db.prepare(`
  SELECT ct.leaf_index, ct.tx_id, ct.leaf_hash, ct.attribution,
         pl.service_name, pl.payer_address, pl.pay_to_address, pl.amount, pl.asset, pl.network, pl.logged_at
  FROM certificate_transactions ct
  JOIN payment_logs pl ON pl.tx_id = ct.tx_id
  WHERE ct.certificate_id = @certificate_id
  ORDER BY ct.leaf_index ASC
  LIMIT @limit OFFSET @offset
`);
export const getCertificateTransactionsPage = {
  all: (params) => getCertificateTransactionsPageStmt.all(params),
};

// The representative sample used by the HTML/PDF views: earliest few,
// latest few, and all flagged (unverified attribution) rows, each pulled
// with its own small query instead of loading the full certificate to find
// them -- see certificate-view.js for how these get merged/deduped/capped.
const getCertHeadStmt = db.prepare(`
  SELECT ct.leaf_index, ct.tx_id, ct.leaf_hash, ct.attribution,
         pl.service_name, pl.payer_address, pl.pay_to_address, pl.amount, pl.asset, pl.network, pl.logged_at
  FROM certificate_transactions ct JOIN payment_logs pl ON pl.tx_id = ct.tx_id
  WHERE ct.certificate_id = ? ORDER BY ct.leaf_index ASC LIMIT 5
`);
const getCertTailStmt = db.prepare(`
  SELECT ct.leaf_index, ct.tx_id, ct.leaf_hash, ct.attribution,
         pl.service_name, pl.payer_address, pl.pay_to_address, pl.amount, pl.asset, pl.network, pl.logged_at
  FROM certificate_transactions ct JOIN payment_logs pl ON pl.tx_id = ct.tx_id
  WHERE ct.certificate_id = ? ORDER BY ct.leaf_index DESC LIMIT 5
`);
// BUG FIX (post-audit): this used to cap at LIMIT 20, which broke the
// "all flagged transactions" guarantee that certificate-html.js,
// certificate-pdf.js, and public/verify.js all hard-code in their sample
// captions -- a certificate with more than 20 unverified-attribution rows
// would silently show only the first 20 of them. There's no cap here now;
// mergeSample() in routes/certificates.js is what's responsible for
// combining this with head/tail without re-introducing a cap that could
// crowd them out (see the comment there).
const getCertFlaggedStmt = db.prepare(`
  SELECT ct.leaf_index, ct.tx_id, ct.leaf_hash, ct.attribution,
         pl.service_name, pl.payer_address, pl.pay_to_address, pl.amount, pl.asset, pl.network, pl.logged_at
  FROM certificate_transactions ct JOIN payment_logs pl ON pl.tx_id = ct.tx_id
  WHERE ct.certificate_id = ? AND ct.attribution != 'registered'
  ORDER BY ct.leaf_index ASC
`);
export const getCertificateSampleRows = {
  headTailFlagged: (certificateId) => ({
    head: getCertHeadStmt.all(certificateId),
    tail: getCertTailStmt.all(certificateId),
    flagged: getCertFlaggedStmt.all(certificateId),
  }),
};

// A single transaction (by its leaf index) for a one-row spot-check proof
// request -- verifying "did row #47392 get altered?" without touching the
// other rows.
const getCertificateTransactionByIndexStmt = db.prepare(`
  SELECT ct.leaf_index, ct.tx_id, ct.leaf_hash, ct.attribution,
         pl.service_name, pl.payer_address, pl.pay_to_address, pl.amount, pl.asset, pl.network, pl.logged_at
  FROM certificate_transactions ct JOIN payment_logs pl ON pl.tx_id = ct.tx_id
  WHERE ct.certificate_id = ? AND ct.leaf_index = ?
`);
export const getCertificateTransactionByIndex = {
  get: (certificateId, leafIndex) => getCertificateTransactionByIndexStmt.get(certificateId, leafIndex),
};

// --- rejected attempts (fraud / alerts feed) --------------------------------

const insertRejectedStmt = db.prepare(`
  INSERT INTO rejected_attempts
    (tx_id, service_name, payer_address, pay_to_address, amount, asset, network, reason, source, endpoint)
  VALUES
    (@tx_id, @service_name, @payer_address, @pay_to_address, @amount, @asset, @network, @reason, @source, @endpoint)
`);
export const insertRejected = { run: (params) => insertRejectedStmt.run({ endpoint: null, ...params }) };

const getRejectedByServiceStmt = db.prepare(`
  SELECT * FROM rejected_attempts WHERE service_name = ? ORDER BY attempted_at DESC LIMIT 200
`);
export const getRejectedByService = { all: (service) => getRejectedByServiceStmt.all(service) };

// --- login nonces + sessions (dashboard auth) -------------------------------

const insertNonceStmt = db.prepare(`
  INSERT INTO login_nonces (nonce, service_name, pay_to_address, expires_at)
  VALUES (@nonce, @service_name, @pay_to_address, @expires_at)
`);
export const insertNonce = { run: (params) => insertNonceStmt.run(params) };

const getNonceStmt = db.prepare(`SELECT * FROM login_nonces WHERE nonce = ?`);
export const getNonce = { get: (nonce) => getNonceStmt.get(nonce) };

const markNonceUsedStmt = db.prepare(`UPDATE login_nonces SET used = 1 WHERE nonce = ?`);
export const markNonceUsed = { run: (nonce) => markNonceUsedStmt.run(nonce) };

const insertSessionStmt = db.prepare(`
  INSERT INTO sessions (token, service_name, pay_to_address, expires_at)
  VALUES (@token, @service_name, @pay_to_address, @expires_at)
`);
export const insertSession = { run: (params) => insertSessionStmt.run(params) };

// --- registration nonces (wallet-based /services/register-wallet path) -----
// Mirrors the login-nonce accessors above exactly, but scoped to their own
// table so the two nonce spaces can never collide.

const insertRegistrationNonceStmt = db.prepare(`
  INSERT INTO registration_nonces (nonce, service_name, pay_to_address, expires_at)
  VALUES (@nonce, @service_name, @pay_to_address, @expires_at)
`);
export const insertRegistrationNonce = { run: (params) => insertRegistrationNonceStmt.run(params) };

const getRegistrationNonceStmt = db.prepare(`SELECT * FROM registration_nonces WHERE nonce = ?`);
export const getRegistrationNonce = { get: (nonce) => getRegistrationNonceStmt.get(nonce) };

const markRegistrationNonceUsedStmt = db.prepare(`UPDATE registration_nonces SET used = 1 WHERE nonce = ?`);
export const markRegistrationNonceUsed = { run: (nonce) => markRegistrationNonceUsedStmt.run(nonce) };

const getSessionStmt = db.prepare(`SELECT * FROM sessions WHERE token = ?`);
export const getSession = { get: (token) => getSessionStmt.get(token) };

const insertServiceStmt = db.prepare(`
  INSERT INTO services (service_name, pay_to_address) VALUES (@service_name, @pay_to_address)
`);
export const insertService = { run: (params) => insertServiceStmt.run(params) };

const getServiceStmt = db.prepare(`SELECT * FROM services WHERE service_name = ?`);
export const getService = { get: (serviceName) => getServiceStmt.get(serviceName) };

const getAllServicesStmt = db.prepare(`SELECT * FROM services ORDER BY registered_at DESC`);
export const getAllServices = { all: () => getAllServicesStmt.all() };

// Admin-only mutations on an already-registered row -- normal registration
// (registerService in services.js) never updates or deletes, by design
// (first registration wins). These exist ONLY for the admin dispute path:
// forcing a squatted name off the squatter's address, or handing it to the
// address of a company an operator has verified out-of-band. See
// src/routes/admin.js for the auth gate in front of these.
const updateServiceStmt = db.prepare(`
  UPDATE services SET pay_to_address = @pay_to_address WHERE service_name = @service_name
`);
export const updateService = { run: (params) => updateServiceStmt.run(params) };

const deleteServiceStmt = db.prepare(`DELETE FROM services WHERE service_name = ?`);
export const deleteService = { run: (serviceName) => deleteServiceStmt.run(serviceName) };

// Flips the approval flag on an EXISTING registered row -- see the table
// comment above for why this is deliberately separate from registration
// itself. approved_at is set on approve, cleared (NULL) on block, so
// "when were they let in" doesn't linger stale after a block. `status`
// travels alongside `approved` (see the migration comment above) so
// approveService()/blockService() only ever have one statement to call --
// callers pass explicit status text rather than this deriving it, since
// "approved=0" alone is ambiguous between pending and blocked.
const setServiceApprovalStmt = db.prepare(`
  UPDATE services SET approved = @approved, approved_at = @approved_at, status = @status
  WHERE service_name = @service_name
`);
export const setServiceApproval = { run: (params) => setServiceApprovalStmt.run(params) };

// --- admin action audit trail ------------------------------------------------
// Every revoke/reassign is a permanent, potentially disruptive override of
// the normal "first registration wins" rule -- it changes who can log in as
// a given service_name and who /log will attribute payments to. This table
// exists so that override is never silent: who did what, to which name,
// from which address to which address, and (ideally) why, stays on record
// even though the services table itself only ever shows the current state.
db.exec(`
  CREATE TABLE IF NOT EXISTS admin_actions (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    action              TEXT NOT NULL,
    service_name        TEXT NOT NULL,
    old_pay_to_address  TEXT,
    new_pay_to_address  TEXT,
    reason              TEXT,
    performed_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const insertAdminActionStmt = db.prepare(`
  INSERT INTO admin_actions
    (action, service_name, old_pay_to_address, new_pay_to_address, reason)
  VALUES
    (@action, @service_name, @old_pay_to_address, @new_pay_to_address, @reason)
`);
export const insertAdminAction = { run: (params) => insertAdminActionStmt.run(params) };

const getAdminActionsStmt = db.prepare(`
  SELECT * FROM admin_actions ORDER BY performed_at DESC LIMIT 200
`);
export const getAdminActions = { all: () => getAdminActionsStmt.all() };
