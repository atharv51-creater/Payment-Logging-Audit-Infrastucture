// _verify/verify-bug11-date-validation.mjs
//
// Verifies bug #11 fix: GET /audit/certificate's `from`/`to` query params
// used to go straight into a raw SQL string comparison with zero
// validation -- a malformed value ("banana") silently produced an
// empty/wrong result set instead of a 400, and even a well-formed ISO
// value using a "T" separator silently excluded same-day rows because
// "T" (0x54) sorts after the " " (0x20) actually stored in logged_at.
//
// This does NOT hand-copy the fix logic into this test file. It reads the
// ACTUAL src/routes/certificates.js text at run time, slices out exactly
// the DATE_PARAM_RE / isRealCalendarDateTime / validateDateParam block by
// searching for its start/end markers, and evaluates that extracted text
// with `new Function(...)` -- so a passing test here is a test of the real
// shipped code, not a reimplementation that could silently drift from it.
//
// It then separately proves the DB-level consequence with the REAL,
// unmodified src/db.js (built on node's built-in node:sqlite -- no
// external package required) against a throwaway temp database: seeding
// two rows on the same calendar day and confirming date_from/date_to
// built from validateDateParam()'s `forQuery` filter correctly, plus a
// negative control that re-runs the exact same query with the OLD,
// un-normalized raw "T"-separated string to empirically confirm the
// pre-fix bug really did exclude same-day rows (not just in theory).
//
// Run: node _verify/verify-bug11-date-validation.mjs

import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

// --- Step 1: extract the real function text from the actual shipped file ---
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
  "const DATE_PARAM_RE =",
  "\n// --- in-memory tree-layer cache"
);

console.log("=== Bug #11: from/to date validation ===\n");
console.log(`Extracted ${extractedSrc.length} chars of the real validateDateParam block from`);
console.log(`${path.relative(process.cwd(), CERT_ROUTE_PATH)} and evaluating it directly.\n`);

const { DATE_PARAM_RE, isRealCalendarDateTime, validateDateParam } = new Function(
  `${extractedSrc}\nreturn { DATE_PARAM_RE, isRealCalendarDateTime, validateDateParam };`
)();

check("extraction produced a validateDateParam function", typeof validateDateParam === "function");
check("extraction produced isRealCalendarDateTime", typeof isRealCalendarDateTime === "function");
check("extraction produced DATE_PARAM_RE", DATE_PARAM_RE instanceof RegExp);

// --- Step 2: unit-level checks on the REAL extracted logic -----------------

// Absent / empty -> not an error, both fields null
{
  const r1 = validateDateParam(undefined, "from");
  check("undefined -> no error, raw+forQuery null", !r1.error && r1.raw === null && r1.forQuery === null);
  const r2 = validateDateParam("", "from");
  check("empty string -> no error, raw+forQuery null", !r2.error && r2.raw === null && r2.forQuery === null);
  const r3 = validateDateParam(null, "from");
  check("null -> no error, raw+forQuery null", !r3.error && r3.raw === null && r3.forQuery === null);
}

// The literal example from the audit report
{
  const r = validateDateParam("banana", "from");
  check(
    'from="banana" -> error (this is the literal audit example)',
    typeof r.error === "string" && r.error.includes("from"),
    JSON.stringify(r)
  );
}

// Non-string input
{
  const r = validateDateParam(12345, "from");
  check("number type -> error, not silently coerced", typeof r.error === "string");
}

// Shape-invalid junk
for (const bad of ["2024/01/15", "01-15-2024", "not-a-date", "2024-1-5", "2024-01-15 10", "   "]) {
  const r = validateDateParam(bad, "from");
  check(`shape-invalid ${JSON.stringify(bad)} -> error`, typeof r.error === "string", JSON.stringify(r));
}

// Shape-VALID but not a real calendar date -- this is the part plain
// Date.parse() gets wrong (confirmed separately below): it silently rolls
// "2024-02-30" over to March 1st instead of rejecting it.
{
  const rollsOverButShouldReject = [
    ["2024-02-30", "Feb 30 doesn't exist"],
    ["2024-13-01", "month 13 doesn't exist"],
    ["2024-01-32", "day 32 doesn't exist"],
    ["2023-02-29", "2023 isn't a leap year"],
    ["2024-01-15T25:00:00", "hour 25 doesn't exist"],
    ["2024-01-15 10:61:00", "minute 61 doesn't exist"],
    ["2024-01-15 10:30:61", "second 61 doesn't exist"],
    ["2024-00-15", "month 0 doesn't exist"],
    ["2024-01-00", "day 0 doesn't exist"],
  ];
  for (const [value, why] of rollsOverButShouldReject) {
    const r = validateDateParam(value, "from");
    check(`${JSON.stringify(value)} (${why}) -> error, not silently accepted`, typeof r.error === "string", JSON.stringify(r));
  }
}

// Empirical proof that plain Date.parse() alone (what a naive fix might
// have used) does NOT catch these -- confirming the extra
// isRealCalendarDateTime() round-trip check is actually necessary, not
// redundant caution.
{
  const naiveParseAccepts = !Number.isNaN(Date.parse("2024-02-30T00:00:00Z"));
  check(
    "negative control: plain Date.parse() alone WOULD have silently accepted 2024-02-30 (proves the extra round-trip check is load-bearing)",
    naiveParseAccepts === true
  );
}

// Valid inputs -- confirm raw is preserved for display, forQuery is always
// the normalized space-separated shape
{
  const cases = [
    { in: "2024-01-15", rawExpect: "2024-01-15", forQueryExpect: "2024-01-15 00:00:00" },
    { in: "2024-01-15 10:30:00", rawExpect: "2024-01-15 10:30:00", forQueryExpect: "2024-01-15 10:30:00" },
    { in: "2024-01-15 10:30", rawExpect: "2024-01-15 10:30", forQueryExpect: "2024-01-15 10:30:00" },
    { in: "2024-01-15T10:30:00", rawExpect: "2024-01-15T10:30:00", forQueryExpect: "2024-01-15 10:30:00" },
    { in: "  2024-01-15  ", rawExpect: "2024-01-15", forQueryExpect: "2024-01-15 00:00:00" },
    { in: "2024-02-29", rawExpect: "2024-02-29", forQueryExpect: "2024-02-29 00:00:00" }, // leap year, real date
  ];
  for (const c of cases) {
    const r = validateDateParam(c.in, "from");
    check(
      `valid ${JSON.stringify(c.in)} -> raw=${JSON.stringify(c.rawExpect)}`,
      !r.error && r.raw === c.rawExpect,
      JSON.stringify(r)
    );
    check(
      `valid ${JSON.stringify(c.in)} -> forQuery=${JSON.stringify(c.forQueryExpect)}`,
      !r.error && r.forQuery === c.forQueryExpect,
      JSON.stringify(r)
    );
  }
}

// --- Step 3: static check that the route handler actually USES this, and
// fails fast (before the mainnet gate / expensive work) --------------------
{
  const handlerSrc = extractBetween(
    src,
    'certificatesRouter.get("/audit/certificate"',
    "// Attaches { leafIndex"
  );
  const fromCheckIdx = handlerSrc.indexOf("validateDateParam(from");
  const toCheckIdx = handlerSrc.indexOf("validateDateParam(to");
  const mainnetGateIdx = handlerSrc.indexOf("Mainnet certificates are disabled");
  const queryCallIdx = handlerSrc.indexOf("getLogsForCertificate.all(");
  const oldBuggyPattern = handlerSrc.includes("date_from: from || null");

  check("route handler calls validateDateParam(from, ...)", fromCheckIdx !== -1);
  check("route handler calls validateDateParam(to, ...)", toCheckIdx !== -1);
  check(
    "date validation happens BEFORE the mainnet gate (fails fast)",
    fromCheckIdx !== -1 && mainnetGateIdx !== -1 && fromCheckIdx < mainnetGateIdx
  );
  check(
    "date validation happens BEFORE the DB query is built",
    fromCheckIdx !== -1 && queryCallIdx !== -1 && fromCheckIdx < queryCallIdx
  );
  check(
    "the old unvalidated `date_from: from || null` pattern is gone from the query call site",
    !oldBuggyPattern
  );
  check(
    "the query call site now uses fromResult.forQuery / toResult.forQuery",
    handlerSrc.includes("date_from: fromResult.forQuery") && handlerSrc.includes("date_to: toResult.forQuery")
  );
  check(
    "a validation failure returns HTTP 400",
    /res\.status\(400\)\.json\(\{\s*error:\s*fromResult\.error/.test(handlerSrc) &&
      /res\.status\(400\)\.json\(\{\s*error:\s*toResult\.error/.test(handlerSrc)
  );
}

// --- Step 4: real DB integration test (real db.js, real node:sqlite, no
// stubbing) -- proves the fix actually changes query results, not just
// that validateDateParam() returns the right strings in isolation --------

const tmpDbDir = mkdtempSync(path.join(tmpdir(), "auditpay-verify-bug11-"));
const tmpDbPath = path.join(tmpDbDir, "test.db");
process.env.DATABASE_PATH = tmpDbPath;

const dbModule = await import(path.join(__dirname, "..", "src", "db.js"));
const { insertVerifiedLog } = dbModule;

// Seed two real payment_logs rows on the same calendar day, one before and
// one after 10:00, via the project's own real insertVerifiedLog -- so this
// is exercising the actual write path, not hand-crafted SQL.
function seedLog(txId, loggedAtOverride) {
  insertVerifiedLog(
    {
      tx_id: txId,
      service_name: "verify-bug11-svc",
      payer_address: "PAYERADDR",
      pay_to_address: "PAYTOADDR",
      amount: "1000000",
      asset: "USDC",
      network: "algorand-testnet",
      metadata: JSON.stringify({ attribution: "registered" }),
    },
    { verified: true }
  );
  // insertVerifiedLog defaults logged_at to datetime('now'); overwrite it
  // directly afterward so this test controls the exact timestamp being
  // filtered on, without needing to fake the system clock.
  dbModule.db.exec(
    `UPDATE payment_logs SET logged_at = '${loggedAtOverride}' WHERE tx_id = '${txId}'`
  );
}

seedLog("VERIFYBUG11TX1", "2024-01-15 08:00:00"); // before 10:00
seedLog("VERIFYBUG11TX2", "2024-01-15 12:00:00"); // after 10:00

const fromForQuery = validateDateParam("2024-01-15T10:00:00", "from").forQuery; // "2024-01-15 10:00:00"

// Fixed (current) behavior: normalized forQuery filters correctly.
const fixedRows = dbModule.getLogsForCertificate.all({
  service_name: "verify-bug11-svc",
  date_from: fromForQuery,
  date_to: null,
  asset: null,
  network: null,
});
check(
  "FIXED: from=2024-01-15T10:00:00 (normalized) correctly returns only the 12:00:00 row",
  fixedRows.length === 1 && fixedRows[0].tx_id === "VERIFYBUG11TX2",
  `got ${JSON.stringify(fixedRows.map((r) => r.tx_id))}`
);

// Negative control: re-run the IDENTICAL query using the OLD, un-normalized
// raw "T"-separated string directly (i.e. what the code did before this
// fix) against the real getLogsForCertificateStmt, to empirically confirm
// the pre-fix bug really did silently exclude same-day rows.
const preFixRows = dbModule.getLogsForCertificate.all({
  service_name: "verify-bug11-svc",
  date_from: "2024-01-15T10:00:00", // raw, un-normalized -- the old behavior
  date_to: null,
  asset: null,
  network: null,
});
check(
  'PRE-FIX BEHAVIOR (negative control): un-normalized "T" string silently excludes BOTH same-day rows, including the 12:00:00 one that should match',
  preFixRows.length === 0,
  `got ${JSON.stringify(preFixRows.map((r) => r.tx_id))}`
);

// And confirm a plain date-only `from` still includes both rows on that day
// (unaffected by the fix -- pure regression check).
const plainDateRows = dbModule.getLogsForCertificate.all({
  service_name: "verify-bug11-svc",
  date_from: validateDateParam("2024-01-15", "from").forQuery,
  date_to: null,
  asset: null,
  network: null,
});
check(
  "regression: plain date-only from=2024-01-15 still includes both same-day rows",
  plainDateRows.length === 2,
  `got ${JSON.stringify(plainDateRows.map((r) => r.tx_id))}`
);

console.log(`\n${pass}/${pass + fail} checks passed.`);
if (fail > 0) process.exit(1);
