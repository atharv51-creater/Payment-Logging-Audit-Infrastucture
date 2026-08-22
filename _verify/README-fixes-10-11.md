# Bugs #10-11 -- fix status

Scope: bugs #10 and #11 from the audit follow-up, the two deliberately
left untouched in the bugfix8 pass (see README-fixes-7-9.md). #1-9 were
already fixed and verified before this pass.

Only file changed: `src/routes/certificates.js`. Nothing else in the tree
was touched.

## #10 -- layerCache was FIFO, not LRU -- FIXED, VERIFIED

The cache existed specifically to avoid rebuilding a certificate's Merkle
tree (~700ms for 100k leaves) on every request, but `getCachedLayers()`
never re-touched an entry on a cache HIT -- it only ever deleted
`layerCache.keys().next().value` (the oldest-INSERTED key) on overflow.
That's FIFO eviction, not LRU, despite the surrounding comment claiming
otherwise. A certificate requested constantly (a popular `/view` page, a
client paginating `/transactions`) could still get evicted by a flood of
one-off lookups for other certificates.

Fix: added `cacheGet()`/`cacheSet()` helpers that mirror the exact
touch-on-hit pattern `src/live-verify.js` already used correctly --
delete-then-re-set on every hit moves that key to the "newest" end of the
Map's iteration order, so `keys().next().value` on overflow genuinely is
the least-recently-used entry. `getCachedLayers()` now calls these instead
of touching `layerCache` directly.

Verified by `_verify/verify-bug10-lru-cache.mjs`, which:
- Extracts the real `layerCache`/`cacheGet`/`cacheSet`/`getCachedLayers`
  text directly out of the shipped file (not a reimplementation) and
  evaluates it, with the real `buildLayers`/`merkleRootFromLayers`
  (`src/merkle.js`) and `getCertificateLeafHashes` (`src/db.js`) injected.
- Unit-level: fills the cache to capacity, touches the oldest entry via a
  real hit, forces one eviction, and confirms the touched entry survives
  while the genuinely-untouched entry is evicted -- plus a negative
  control proving the old FIFO logic really would have evicted the touched
  entry in the identical scenario (i.e. the test actually distinguishes
  FIFO from LRU, it isn't just checking "something got evicted").
- Integration-level: seeds real certificates (with real Merkle roots) into
  a real temp `node:sqlite` database, primes the cache to capacity through
  the actual `getCachedLayers()` miss path, re-requests the oldest
  certificate through the actual hit path, forces an overflow, and
  confirms the same LRU-survives / LRU-victim-evicted behavior holds
  end-to-end, not just in the isolated cache helpers.
- 18/18 checks pass.

## #11 -- no validation on `from`/`to` in `/audit/certificate` -- FIXED, VERIFIED

`from`/`to` went straight into a raw SQL string comparison against
`logged_at` (a TEXT column, compared lexically -- see the comment on
`getLogsForCertificateStmt` in `db.js`) with zero validation. A malformed
value like `from=banana` didn't error; it silently produced a
wrong/usually-empty result set. Separately, a well-formed ISO value with a
"T" separator (e.g. `new Date().toISOString()`) also silently produced
wrong results: `logged_at` is stored space-separated
(`'YYYY-MM-DD HH:MM:SS'`), and `"T"` (0x54) sorts lexically after `" "`
(0x20), so `logged_at >= '2024-01-15T10:00:00'` excludes every row on
2024-01-15 regardless of time of day.

Fix: added `DATE_PARAM_RE` / `isRealCalendarDateTime()` /
`validateDateParam()`. Shape is checked by regex; real-calendar validity
(rejecting `2024-02-30`, month 13, hour 25, non-leap Feb 29, etc.) is
checked by building the date from its explicit numeric parts and
confirming every field round-trips back unchanged -- a plain
`new Date(...)`/`Date.parse()` silently ROLLS OVER those instead of
rejecting them, which the verify script confirms empirically as a negative
control. `validateDateParam()` returns `{ error, raw, forQuery }`: `raw`
(trimmed, original shape) is what gets hashed into `reportMetadata`,
stored on the certificate row, and returned in API responses; `forQuery`
(always the normalized space-separated shape) is the only one of the two
that ever reaches the SQL comparison. The route handler now calls this for
both params, before the mainnet gate and before any query/hashing work, so
a bad value fails fast with a 400.

Verified by `_verify/verify-bug11-date-validation.mjs`, which:
- Extracts the real `validateDateParam` block directly out of the shipped
  file and evaluates it -- unit tests cover absent/empty, wrong type, every
  shape-invalid case from the audit ("banana" included), every
  real-calendar-invalid case (Feb 30, month 13, hour 25, non-leap Feb 29,
  minute 61, second 61, month 0, day 0), and every valid shape (date-only,
  space-separated with/without seconds, T-separated, whitespace-padded,
  real leap day) -- confirming both `raw` and `forQuery` for each.
- Statically confirms, against the real handler source, that both params
  are validated before the mainnet gate and before the DB query is built,
  that the old unvalidated pattern is gone from the query call site, that
  the query call site now uses `fromResult.forQuery`/`toResult.forQuery`,
  and that a validation failure returns a 400.
- Integration-level: seeds two real rows on the same calendar day into a
  real temp `node:sqlite` database via the real `insertVerifiedLog`, then
  runs the real `getLogsForCertificate.all()` once with the
  fixed/normalized `forQuery` value (confirms it now correctly filters)
  and once with the old raw "T"-separated string as a negative control
  (confirms that really did silently exclude both same-day rows
  pre-fix) -- plus a plain date-only regression check.
- 46/46 checks pass.

## Environment note

This container has no network access and no `node_modules` installed, so
neither verify script imports anything outside Node's built-ins
(`node:sqlite`, `node:crypto`, `node:fs`, `node:os`, `node:path`,
`node:url`) plus the project's own `src/merkle.js` and `src/db.js` (both
dependency-free). The pre-existing bug 7-9 verify scripts that import
`express`, `pdf-parse`, or (transitively, via `networks.js`) the
`@x402-avm/avm` package could not be re-run here for the same reason --
that's an environment limitation carried over from the previous session,
not a regression introduced by this pass. `node --check` was run against
the full modified file, and a fresh diff against the original uploaded zip
confirms `src/routes/certificates.js` is the only file changed.
