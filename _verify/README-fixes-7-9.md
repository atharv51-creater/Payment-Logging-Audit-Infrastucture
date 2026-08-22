# Bugs #7-9 -- fix status

Scope: only bugs #7, #8, #9 from the audit follow-up. #1-6 were already
fixed in the uploaded zip (existing "BUG FIX (post-audit)" comments).
#10-11 deliberately left untouched per your last message.

**Update (this pass):** bug #8's first fix only patched one of TWO
aggregation sites that had the identical bug. See the addendum at the
bottom of the #8 section below -- `src/routes/audit.js` needed its own,
separate fix, applied and verified in this pass.

## #8 -- floating-point precision loss -- FIXED, VERIFIED (both sites)

Files changed:
- `src/routes/certificates.js` -- `totalsByAsset` now sums with `BigInt`
  instead of `Number`, stored back as a string per asset (BigInt isn't
  JSON-serializable, and this exact object is canonicalized/hashed/
  anchored, then also returned via `res.json()`).
- `src/certificate-view.js` -- `formatAmount()` now scales with BigInt
  long-division instead of `Number(amount) / 10 ** decimals`, byte-exact
  to the old display formatting (trims trailing zeros, never below 2
  fraction digits) -- just without ever routing the full-size integer
  through `Number`.
- **`src/routes/audit.js`** -- `buildReportPayload()`'s `totalsByAsset`
  reducer (the aggregation behind the free/authenticated `GET
  /audit/report` endpoint) had the exact same `Number`-based bug as
  `certificates.js`, but was a separate code path that the first pass at
  #8 did not touch. Now fixed identically: sums with `BigInt`, stores the
  result back as a string per asset.

Verification: `_verify/verify-bug8-precision.mjs` and
`_verify/verify-bug8-bug9.mjs` (run: `node _verify/verify-bug8-precision.mjs`
/ `node _verify/verify-bug8-bug9.mjs`).
- Constructed an amount sequence whose EXACT sum is odd and > 2^53, which
  empirically confirmed the OLD `Number`-based reducer really does
  round it (not just theoretically vulnerable) -- then confirmed the new
  BigInt-based reducer produces the exact sum.
- Confirmed a single amount far beyond `MAX_SAFE_INTEGER` sums exactly.
- Confirmed a malformed `amount` value degrades to 0 instead of throwing
  and taking down certificate generation for the whole service.
- Confirmed `formatAmount()`'s new output for a 24-digit amount and for
  the exact crossing-2^53 sum above, checked against independently
  hand-split decimal values, not just re-running the same code.
- Confirmed all of the pre-existing display behavior (2-decimal minimum,
  trailing-zero trimming, unknown-asset passthrough, case-insensitive
  lookup) is unchanged.
- Statically greps the ACTUAL deployed `routes/certificates.js` source to
  confirm the real file (not just this test's mirrored copy of the logic)
  uses `BigInt` and no longer contains the old `Number`-based line.
- Repo-wide grep sweep for any remaining `Number(...amount...)` /
  `Number(...total...)` pattern in `src/`, which is what surfaced the
  `routes/audit.js` gap in the first place.

Result: **21/21 checks pass** (`verify-bug8-precision.mjs`) + **12/12
checks pass** on the `#8` portion of `verify-bug8-bug9.mjs`.

### Addendum: `routes/audit.js` fix, verified live over real HTTP

`buildReportPayload()` is a private (non-exported) function inside
`routes/audit.js`, reachable only via the mounted `auditRouter`. Rather
than mirror its logic in a unit test, `_verify/verify-bug8-auditjs-live.mjs`
and `_verify/live_route_test.mjs`:
1. Seed a real (throwaway) SQLite DB, via the project's own `db.js`, with
   rows whose exact sum (`9007199254740992 + 1 + 1 + 1 =
   9007199254740995`) is not representable as an exact JS `Number` --
   confirmed with a negative control that naive `Number` summation of
   those same rows really does return the wrong, rounded value first.
2. Mount the real, unmodified `auditRouter` import in a throwaway Express
   app and issue a real HTTP `GET /audit/report` request with a valid
   `X-Admin-Key` header.
3. Assert the live JSON response's `totalsByAsset.USDC` is the exact
   string `"9007199254740995"` -- not a `Number`, not rounded.

Run (either script) with:
```
DATABASE_PATH=/tmp/some-throwaway-path.db node _verify/verify-bug8-auditjs-live.mjs
```
(Any writable `DATABASE_PATH` works; the script creates/uses it fresh.)

Result: **6/6 checks pass**, confirmed against the real running route, not
a reimplementation of it.

## #9 -- canonicalize() edge cases -- FIXED, VERIFIED

Files changed:
- `src/hash.js` -- `canonicalize()` now special-cases `Date` (was
  collapsing every Date to the literal string `"{}"`, since Date has no
  own enumerable properties -- now uses `toISOString()`), `Buffer`/
  `TypedArray` values (was serializing as `{"0":1,"1":2,...}` with keys
  sorted LEXICOGRAPHICALLY, scrambling order past index 9 -- now routes
  through `Array.from()` to preserve true element order), and
  `undefined`-valued object keys (was emitting `"key":null` -- now
  omitted, matching native `JSON.stringify`'s own key-omission behavior).
  `null`/`undefined` still collapse together at the array/top-level
  layer -- that part intentionally matches JSON.stringify's own behavior,
  so it was left alone.
- `public/verify.js` -- the byte-for-byte client-side duplicate, updated
  identically so the two copies stay in sync (this file's whole point is
  running the same algorithm independently in the browser).

Verification: `_verify/verify-bug9-canonicalize.mjs` (run: `node
_verify/verify-bug9-canonicalize.mjs`).
- Confirms two different `Date`s canonicalize (and sha256-hash)
  differently, and neither collapses to `"{}"`.
- Confirms a `Buffer` and a `Uint8Array` longer than 9 bytes canonicalize
  identically to `Array.from(...)` of themselves (order preserved,
  bracketed-array form, not a brace-object).
- Confirms an `undefined`-valued key is omitted (matches native
  `JSON.stringify`), while an explicit `null`-valued key is still kept,
  and confirms `undefined` at the top level / inside an array still
  becomes `"null"` (this part is unchanged, matching JSON semantics).
- Regression: key order still doesn't affect the hash; large integer
  strings still pass through untouched.
- Cross-checks the ACTUAL `public/verify.js` source (extracted and
  `eval`'d, not hand-copied) against `src/hash.js`'s `canonicalize()`
  across every test value above, confirming the two files didn't drift.

Also re-ran `node src/merkle.js`'s built-in self-test (30 checks) as a
plain regression check on the Merkle/hash pipeline -- still passes.

Result: **17/17 checks pass.**

## #7 -- PDF/HTML asset-tile inconsistency -- FIXED, VERIFIED

Files changed:
- `src/certificate-view.js` -- `assetTotals` is now sorted descending by
  total (BigInt comparison, tie-broken alphabetically), and a new shared,
  exported `buildAssetTiles(assetTotals, maxTiles = MAX_ASSET_TILES)`
  helper does the capping + "+N more" folding in ONE place.
- `src/certificate-html.js` -- now imports and calls `buildAssetTiles()`
  instead of mapping over every `vm.assetTotals` entry uncapped.
- `src/certificate-pdf.js` -- now imports and calls the shared
  `buildAssetTiles()` instead of its own local `MAX_ASSET_TILES`/slice
  logic.

Net effect: both renderers now show the same top-N assets in the same
(size-descending) order, and fold the same (smallest) tail into an
identically-worded "+N more" tile -- instead of PDF capping at 4 in
first-appearance order while HTML showed everything uncapped.

Verification: `_verify/verify-bug7-asset-tiles.mjs` (run: `node
_verify/verify-bug7-asset-tiles.mjs`).
- Unit-level: confirms `MAX_ASSET_TILES === 4`, confirms
  `buildAssetTiles()` sorts descending by BigInt-compared size (not
  string/Number comparison, and not input order), confirms tied totals
  break alphabetically, confirms a total far beyond
  `Number.MAX_SAFE_INTEGER` still sorts to the correct position, and
  confirms both the under-the-cap and exactly-at-the-cap boundaries add
  no overflow tile.
- Integration-level: builds one view model with 7 mismatched, non-size-
  ordered assets via the real `buildCertificateViewModel()`, renders BOTH
  `certificate-html.js` and `certificate-pdf.js` from that single view
  model, extracts real text back out of the actual generated PDF bytes
  (via `pdf-parse`, not just inspecting the source), and confirms both
  formats show the identical top-4 assets in the identical order with an
  identically-worded overflow tile.

Result: **28/28 checks pass**, confirmed against real rendered HTML output
and real extracted PDF text, not just the shared source code.
