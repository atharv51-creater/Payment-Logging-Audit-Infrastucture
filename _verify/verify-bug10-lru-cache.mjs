// _verify/verify-bug10-lru-cache.mjs
//
// Verifies bug #10 fix: routes/certificates.js's layerCache was FIFO
// (evicted whatever was oldest-INSERTED), not LRU (evict whatever is
// oldest-UNUSED), despite the comment above it claiming otherwise and
// despite this cache existing specifically to avoid rebuilding a
// 100k-leaf Merkle tree (~700ms) on every request. A cache HIT never
// re-touched its entry's position, so a certificate requested constantly
// (a popular /view page, a client paginating through /transactions)
// could still get evicted by a flood of one-off lookups for OTHER
// certificates, while a certificate nobody has revisited since sat safely
// in the cache purely because it happened to be inserted more recently.
//
// This does NOT hand-copy the fix logic into this test file. It reads the
// ACTUAL src/routes/certificates.js text at run time, slices out exactly
// the layerCache / cacheGet / cacheSet / getCachedLayers block by
// searching for its start/end markers, and evaluates that extracted text
// with `new Function(...)` -- so a passing test here is a test of the
// real shipped code, not a reimplementation that could silently drift
// from it. buildLayers / merkleRootFromLayers / getCertificateLeafHashes
// (the free identifiers getCachedLayers() references) are injected as the
// REAL, unmodified exports of src/merkle.js and src/db.js -- the same
// modules certificates.js itself imports -- not stubs.
//
// Run: node _verify/verify-bug10-lru-cache.mjs

import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CERT_ROUTE_PATH = path.join(__dirname, "..", "src", "routes", "certificates.js");

let pass = 0;
let fail = 0;
function check(label, condition, detail) {
  if (condition) {
    pass++;
    console.log(`  OK   ${label}`);
  } else {
    fail++;
    console.log(`  FAIL ${label}${detail ? " -- " + detail : ""}`);
  }
}

// --- Step 1: extract the real cache block from the actual shipped file -----
const src = readFileSync(CERT_ROUTE_PATH, "utf8");

function extractBetween(text, startMarker, endMarker) {
  const startIdx = text.indexOf(startMarker);
  if (startIdx === -1) throw new Error(`start marker not found in real source: ${startMarker}`);
  const endIdx = text.indexOf(endMarker, startIdx);
  if (endIdx === -1) throw new Error(`end marker not found in real source: ${endMarker}`);
  return text.slice(startIdx, endIdx);
}

const extractedSrc = extractBetween(
  src,
  "const MAX_CACHED_CERTIFICATES = 50;",
  "\n// GET /audit/certificate"
);

console.log("=== Bug #10: layerCache FIFO -> LRU ===\n");
console.log(`Extracted ${extractedSrc.length} chars of the real cache block from`);
console.log(`${path.relative(process.cwd(), CERT_ROUTE_PATH)} and evaluating it directly.\n`);

const CAP_MATCH = extractedSrc.match(/MAX_CACHED_CERTIFICATES = (\d+)/);
check("extracted block still defines MAX_CACHED_CERTIFICATES", Boolean(CAP_MATCH));
const CAP = CAP_MATCH ? Number(CAP_MATCH[1]) : 50;

const { buildLayers, merkleRootFromLayers } = await import(path.join(__dirname, "..", "src", "merkle.js"));

const tmpDbDir = mkdtempSync(path.join(tmpdir(), "auditpay-verify-bug10-"));
const tmpDbPath = path.join(tmpDbDir, "test.db");
process.env.DATABASE_PATH = tmpDbPath;
const dbModule = await import(path.join(__dirname, "..", "src", "db.js"));
const { getCertificateLeafHashes, insertCertificateWithTransactions } = dbModule;

const { layerCache, cacheGet, cacheSet, getCachedLayers } = new Function(
  "buildLayers",
  "merkleRootFromLayers",
  "getCertificateLeafHashes",
  `${extractedSrc}\nreturn { layerCache, cacheGet, cacheSet, getCachedLayers };`
)(buildLayers, merkleRootFromLayers, getCertificateLeafHashes);

check("extraction produced the real layerCache Map", layerCache instanceof Map);
check("extraction produced cacheGet", typeof cacheGet === "function");
check("extraction produced cacheSet", typeof cacheSet === "function");
check("extraction produced getCachedLayers", typeof getCachedLayers === "function");

// --- Step 2: unit-level LRU-ordering checks on the REAL extracted cacheGet/cacheSet
{
  layerCache.clear();
  for (let i = 0; i < CAP; i++) cacheSet(`k${i}`, { n: i });
  check(`cache holds exactly ${CAP} entries after filling to capacity`, layerCache.size === CAP);

  // Touch k0 (the oldest-INSERTED entry) via a real HIT. Under correct LRU
  // this moves it to the "safe" (most-recently-used) end.
  const touched = cacheGet("k0");
  check("cacheGet on k0 returns the stored value (real hit)", Boolean(touched) && touched.n === 0);

  // One more insert -> exactly one eviction.
  cacheSet(`k${CAP}`, { n: CAP });
  check(`cache size stays capped at ${CAP} after the (${CAP + 1})th insert`, layerCache.size === CAP);

  check(
    "LRU BEHAVIOR: k0 (touched via cacheGet right before the insert) SURVIVES eviction",
    layerCache.has("k0"),
    "k0 missing -- eviction ran in pure insertion order (FIFO), not LRU"
  );
  check(
    "LRU BEHAVIOR: k1 (never touched, now the true least-recently-used entry) is the one EVICTED",
    !layerCache.has("k1"),
    "k1 still present -- something other than the true LRU victim got evicted"
  );
  const restIntact = Array.from({ length: CAP - 2 }, (_, i) => i + 2).every((i) => layerCache.has(`k${i}`));
  check(`every other original entry (k2..k${CAP - 1}) is still present, untouched`, restIntact);
}

// Negative control: prove this scenario actually DISTINGUISHES real LRU
// from real FIFO -- i.e. that the old (no re-touch on hit) logic really
// would have evicted k0 here, so a passing Step 2 isn't a coincidence of
// the test data.
{
  const fifoCache = new Map();
  for (let i = 0; i < CAP; i++) fifoCache.set(`k${i}`, { n: i });
  fifoCache.get("k0"); // plain .get(), no re-touch -- what the pre-fix code effectively did
  if (fifoCache.size >= CAP) fifoCache.delete(fifoCache.keys().next().value);
  fifoCache.set(`k${CAP}`, { n: CAP });
  check(
    "negative control: the OLD FIFO eviction logic (no re-touch on hit) WOULD have evicted k0 in this exact scenario",
    !fifoCache.has("k0"),
    "k0 unexpectedly survived plain FIFO -- this scenario wouldn't actually distinguish FIFO from LRU"
  );
}

// --- Step 3: real end-to-end integration through getCachedLayers(), with a
// REAL temp DB (node:sqlite) and REAL Merkle layers -- not just
// cacheGet/cacheSet in isolation. Exercises the actual miss path (rebuild
// from DB + store) and hit path (skip rebuild), and confirms eviction
// under getCachedLayers() itself -- not a hand-rolled substitute -- also
// follows LRU order.
{
  layerCache.clear();

  function seedCertificate(certId, txCount = 3) {
    const leafRows = Array.from({ length: txCount }, (_, i) => ({
      leaf_index: i,
      tx_id: `${certId}-TX${i}`,
      leaf_hash: randomBytes(32).toString("hex"),
      attribution: "registered",
    }));
    const root = merkleRootFromLayers(buildLayers(leafRows.map((r) => r.leaf_hash)));
    insertCertificateWithTransactions.run(
      {
        id: certId,
        service_name: "verify-bug10-svc",
        date_from: null,
        date_to: null,
        transaction_count: txCount,
        report_json: "{}",
        merkle_root: root,
        hash: randomBytes(16).toString("hex"),
        anchor_tx_id: randomBytes(16).toString("hex"),
        network: "algorand-testnet",
      },
      leafRows
    );
    return root;
  }

  const certIds = Array.from({ length: CAP + 1 }, (_, i) => `VERIFYBUG10-CERT-${i}`);
  const roots = new Map();
  for (const id of certIds) roots.set(id, seedCertificate(id));

  // Prime the cache with the first CAP certificates via the REAL
  // getCachedLayers() (miss path: DB read + buildLayers + cacheSet).
  let missPathOk = true;
  for (let i = 0; i < CAP; i++) {
    const id = certIds[i];
    try {
      const { root } = getCachedLayers(id, roots.get(id));
      if (root !== roots.get(id)) missPathOk = false;
    } catch (err) {
      missPathOk = false;
      console.log(`   getCachedLayers threw for ${id}: ${err.message}`);
    }
  }
  check(`getCachedLayers() miss path: primed ${CAP} real certificates from a real temp DB without error`, missPathOk);
  check(`cache holds exactly ${CAP} entries after priming`, layerCache.size === CAP);

  // Hit path: re-request the FIRST certificate (oldest-inserted) -- this
  // should be a cache hit (no DB read needed) AND should touch it to the
  // MRU end.
  const firstId = certIds[0];
  const secondId = certIds[1];
  const { root: hitRoot } = getCachedLayers(firstId, roots.get(firstId));
  check("getCachedLayers() hit path returns the correct (unchanged) root", hitRoot === roots.get(firstId));

  // Request the (CAP+1)th certificate -- a genuine miss, forcing exactly
  // one eviction.
  const overflowId = certIds[CAP];
  getCachedLayers(overflowId, roots.get(overflowId));
  check(`cache size stays capped at ${CAP} after the overflow request`, layerCache.size === CAP);

  check(
    `getCachedLayers(): the just-touched first certificate SURVIVES eviction`,
    layerCache.has(firstId),
    "the LRU-touched certificate got evicted anyway -- getCachedLayers is not actually using the LRU cacheGet/cacheSet pair"
  );
  check(
    `getCachedLayers(): the untouched second certificate (true LRU victim) is the one EVICTED`,
    !layerCache.has(secondId),
    "the true least-recently-used certificate was NOT the one evicted"
  );
}

console.log(`\n${pass}/${pass + fail} checks passed.`);
if (fail > 0) process.exit(1);
