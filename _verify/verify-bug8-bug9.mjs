// Independent, from-scratch verification of bug #8 and bug #9.
// Does not trust the "BUG FIX" comments in the source -- every assertion
// here re-derives an expected value independently (via BigInt arithmetic
// or hand-built expected strings) and checks actual runtime output against
// it, including edge cases the source comments don't explicitly claim to
// have covered.

import { canonicalize, sha256Hex, hashReport } from "../src/hash.js";
import { formatAmount } from "../src/certificate-view.js";

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { console.log(`PASS - ${name}`); passed++; }
  else { console.log(`FAIL - ${name}${detail !== undefined ? `  (${detail})` : ""}`); failed++; }
}

// =====================================================================
// BUG #8: floating-point precision loss in aggregate totals
// =====================================================================
// Original bug: totalsByAsset accumulation used `Number`, and
// formatAmount's scaling used `Number(amount) / 10**decimals`. Both lose
// precision above Number.MAX_SAFE_INTEGER (2^53 - 1 = 9007199254740991).
//
// We can't easily import routes/certificates.js's reduce in isolation
// (it's inline in the route handler, not exported), so we replicate the
// EXACT accumulation logic here as a black-box spec check, and separately
// verify the exported, directly-testable formatAmount().

console.log("\n--- Bug #8: aggregate total precision ---\n");

// --- Part A: formatAmount() precision, directly testable ---

// Two distinct large USDC totals that differ only beyond 2^53 -- if
// Number() is used anywhere in the scaling path, both will print the same
// figure because the difference is lost.
const big1 = (9007199254740993n).toString();   // 2^53 + 2 (odd, not exactly representable as Number)
const big2 = (9007199254740995n).toString();   // 2^53 + 4, 2 apart from big1

const fmt1 = formatAmount(big1, "USDC");
const fmt2 = formatAmount(big2, "USDC");
check(
  "formatAmount: two large USDC totals 2 base-units apart render DIFFERENTLY",
  fmt1 !== fmt2,
  `fmt1=${fmt1} fmt2=${fmt2}`
);

// Verify against an independently-computed exact expected string (long
// division by hand via BigInt, not reusing formatAmount's own internals).
function expectedFormat(amountStr, decimals) {
  const neg = amountStr.startsWith("-");
  const mag = BigInt(neg ? amountStr.slice(1) : amountStr);
  const divisor = 10n ** BigInt(decimals);
  const whole = mag / divisor;
  const frac = (mag % divisor).toString().padStart(decimals, "0");
  let end = frac.length;
  while (end > 2 && frac[end - 1] === "0") end--;
  const fracTrimmed = frac.slice(0, end);
  const wholeStr = whole.toLocaleString();
  return fracTrimmed ? `${wholeStr}.${fracTrimmed} USDC` : `${wholeStr} USDC`;
}
check(
  "formatAmount matches independently-computed exact BigInt long-division result (big1)",
  fmt1 === expectedFormat(big1, 6),
  `got ${fmt1}, expected ${expectedFormat(big1, 6)}`
);
check(
  "formatAmount matches independently-computed exact BigInt long-division result (big2)",
  fmt2 === expectedFormat(big2, 6),
  `got ${fmt2}, expected ${expectedFormat(big2, 6)}`
);

// A genuinely huge total (far beyond even 2^64, to rule out any hidden
// 64-bit integer path, not just a 53-bit float path).
const huge = "123456789012345678901234567890"; // 30 digits
const fmtHuge = formatAmount(huge, "USDC");
check(
  "formatAmount handles a 30-digit total exactly, matching manual long division",
  fmtHuge === expectedFormat(huge, 6),
  `got ${fmtHuge}`
);

// Sanity: small, ordinary values still format the same as before (no
// regression from the BigInt rewrite).
check("formatAmount: 1500000 base units -> 1.50 USDC", formatAmount("1500000", "USDC") === "1.50 USDC", formatAmount("1500000", "USDC"));
check("formatAmount: 0 -> 0.00 USDC", formatAmount("0", "USDC") === "0.00 USDC", formatAmount("0", "USDC"));
check("formatAmount: negative amount preserves sign", formatAmount("-2500000", "USDC") === "-2.50 USDC", formatAmount("-2500000", "USDC"));

// --- Part B: aggregation logic (totalsByAsset reduce), replicated as a
// black-box spec test since it's inline in the route handler. This tests
// the SPEC ("sum arbitrary-precision integer strings without precision
// loss"), independent of whichever implementation the route uses. ---

function sumWithNumber(rows) {
  // The OLD, buggy approach -- used as a negative control to confirm our
  // test actually distinguishes correct from incorrect behavior.
  return rows.reduce((acc, r) => {
    acc[r.asset] = (acc[r.asset] || 0) + Number(r.amount || 0);
    return acc;
  }, {});
}

function sumWithBigInt(rows) {
  // Mirrors the documented fix in routes/certificates.js line ~313.
  return rows.reduce((acc, r) => {
    let amount;
    try { amount = BigInt(r.amount || 0); } catch { amount = 0n; }
    const current = acc[r.asset] ? BigInt(acc[r.asset]) : 0n;
    acc[r.asset] = (current + amount).toString();
    return acc;
  }, {});
}

// Rows chosen so the TRUE sum is not exactly representable as a Number,
// proving the negative control actually fails first.
const precisionRows = [
  { asset: "USDC", amount: "9007199254740992" }, // 2^53
  { asset: "USDC", amount: "1" },
  { asset: "USDC", amount: "1" },
  { asset: "USDC", amount: "1" },
];
const trueSum = "9007199254740995"; // exact, computed by hand: 2^53 + 3

const buggyResult = sumWithNumber(precisionRows);
const fixedResult = sumWithBigInt(precisionRows);

check(
  "negative control: Number-based summation actually DOES lose precision here (proves the test is meaningful)",
  buggyResult.USDC.toString() !== trueSum,
  `Number gave ${buggyResult.USDC}, true sum is ${trueSum}`
);
check(
  "BigInt-based summation (mirrors routes/certificates.js fix) matches exact true sum",
  fixedResult.USDC === trueSum,
  `got ${fixedResult.USDC}, expected ${trueSum}`
);

// Now check that routes/certificates.js ACTUALLY uses this BigInt pattern
// and not the old Number one, by static inspection of the shipped source
// (belt-and-suspenders on top of the black-box spec test above).
import fs from "fs";
const routeSrc = fs.readFileSync(new URL("../src/routes/certificates.js", import.meta.url), "utf8");
const reduceBlockMatch = routeSrc.match(/const totalsByAsset = rows\.reduce\(([\s\S]*?)\n\s*\}, \{\}\);/);
check("routes/certificates.js: totalsByAsset reduce block found", !!reduceBlockMatch);
if (reduceBlockMatch) {
  const block = reduceBlockMatch[1];
  check(
    "routes/certificates.js: totalsByAsset accumulation uses BigInt(...)",
    /BigInt\(/.test(block),
    "no BigInt( call found inside the reduce"
  );
  check(
    "routes/certificates.js: totalsByAsset accumulation does NOT use bare Number(...) on the running total",
    !/acc\[r\.asset\]\s*\|\|\s*0\)\s*\+\s*Number/.test(block),
    "found the old Number-based accumulation pattern"
  );
}

// =====================================================================
// BUG #9: canonicalize() edge cases
// =====================================================================
console.log("\n--- Bug #9: canonicalize() edge cases ---\n");

// --- 9a: null vs undefined must no longer be silently collapsed together
// in a way that erases meaningful distinctions. Per the fix comment, they
// SHOULD still both canonicalize to "null" at top level/array-element
// position (that matches native JSON.stringify semantics) -- the actual
// claimed fix is about undefined-valued OBJECT KEYS being omitted, not
// about changing top-level null/undefined handling. Verify precisely that
// distinction rather than assuming.
check("canonicalize(null) === 'null'", canonicalize(null) === "null");
check("canonicalize(undefined) === 'null'", canonicalize(undefined) === "null");

// --- 9b: Date must no longer canonicalize to the empty-object literal "{}" ---
const d = new Date("2026-03-15T10:30:00.000Z");
const dateResult = canonicalize(d);
check(
  "canonicalize(Date) is NOT the degenerate '{}' (the original bug)",
  dateResult !== "{}"
);
check(
  "canonicalize(Date) equals JSON.stringify(date.toISOString())",
  dateResult === JSON.stringify(d.toISOString()),
  `got ${dateResult}`
);
// Two different dates must canonicalize differently (this is the actual
// property that matters -- the original bug made ALL dates identical).
const d2 = new Date("2027-01-01T00:00:00.000Z");
check(
  "canonicalize distinguishes two different Date values",
  canonicalize(d) !== canonicalize(d2)
);
// A Date used as a nested field inside an object must also be fixed, not
// just at the top level (recursion check).
const withDateField = canonicalize({ b: 1, generatedAt: d, a: 2 });
check(
  "canonicalize(object containing a Date field) embeds the ISO string, not '{}'",
  withDateField.includes(JSON.stringify(d.toISOString())),
  withDateField
);

// --- 9c: Buffer / TypedArray must preserve element ORDER, not be
// serialized as an object with lexicographically-sorted numeric-string
// keys (which would garble anything with a two-digit-or-longer index). ---
const buf = Buffer.from([10, 2, 33, 4, 5, 6, 7, 8, 9, 200]); // length 10 -> triggers "10" vs "2" lexical bug
const bufResult = canonicalize(buf);
const expectedBufResult = canonicalize(Array.from(buf)); // [10,2,33,4,5,6,7,8,9,200]
check(
  "canonicalize(Buffer) preserves element order (equals canonicalize of the equivalent array)",
  bufResult === expectedBufResult,
  `got ${bufResult}`
);
check(
  "canonicalize(Buffer) is array-shaped ([...]) not object-shaped ({...})",
  bufResult.startsWith("[") && bufResult.endsWith("]"),
  bufResult
);
// Concretely rule out the lexical-sort bug: byte at index 10 (value 200)
// must not be reordered ahead of index 2 (value 2).
check(
  "canonicalize(Buffer) does not reorder index 10 before index 2 (lexical-string-key bug)",
  bufResult === "[10,2,33,4,5,6,7,8,9,200]",
  bufResult
);

// Uint8Array (a different TypedArray, not Buffer) must also go through
// the array path, since Buffer is a subclass but the fix should cover
// ArrayBuffer.isView() generally.
const u8 = new Uint8Array([10, 2, 33, 4, 5, 6, 7, 8, 9, 200]);
check(
  "canonicalize(Uint8Array) also preserves order (ArrayBuffer.isView path, not just Buffer)",
  canonicalize(u8) === "[10,2,33,4,5,6,7,8,9,200]",
  canonicalize(u8)
);

// --- 9d: undefined-valued object keys must be OMITTED (native
// JSON.stringify semantics), not emitted as "key":null. ---
const objWithUndefinedKey = { a: 1, b: undefined, c: 3 };
const resultUndefKey = canonicalize(objWithUndefinedKey);
check(
  "canonicalize({a:1,b:undefined,c:3}) does NOT contain the key 'b' at all",
  !/"b":/.test(resultUndefKey),
  resultUndefKey
);
// canonicalize() emits its own sorted-key format, but it's still valid
// JSON -- re-parse it and diff the key set directly against native
// JSON.stringify's own (independently correct) omission behavior.
const nativeKeys = Object.keys(JSON.parse(JSON.stringify(objWithUndefinedKey))).sort();
const canonKeys = Object.keys(JSON.parse(resultUndefKey)).sort();
check(
  "canonicalize's key-omission for undefined values matches native JSON.stringify's key set exactly",
  JSON.stringify(canonKeys) === JSON.stringify(nativeKeys),
  `canonicalize keys=${JSON.stringify(canonKeys)} native keys=${JSON.stringify(nativeKeys)}`
);

// A key whose value is explicitly `null` (not undefined) must NOT be
// dropped -- only `undefined` triggers omission. This is the case that
// distinguishes "fixed correctly" from "overzealously drops nulls too".
const objWithNullKey = { a: 1, b: null, c: 3 };
const resultNullKey = canonicalize(objWithNullKey);
check(
  "canonicalize({a:1,b:null,c:3}) KEEPS key 'b' (only undefined is omitted, not null)",
  /"b":null/.test(resultNullKey),
  resultNullKey
);

// Nested undefined (inside a sub-object) must also be omitted, not just
// at the top level -- recursion check.
const nestedUndefined = { outer: { x: 1, y: undefined }, z: 2 };
const resultNested = canonicalize(nestedUndefined);
check(
  "canonicalize: undefined-valued key omitted at NESTED object level too",
  !/"y":/.test(resultNested),
  resultNested
);

// --- 9e: regression check -- the three fixes must not have broken the
// core "same data, same hash regardless of key order" property that this
// entire function exists for. ---
const reportA = { z: 1, a: { nested: true, val: 2 }, m: [1, 2, 3] };
const reportB = { a: { val: 2, nested: true }, m: [1, 2, 3], z: 1 };
check(
  "core property preserved: differently-ordered-but-equal objects still canonicalize identically",
  canonicalize(reportA) === canonicalize(reportB)
);
check(
  "core property preserved: hashReport() gives identical hash for reordered-but-equal input",
  hashReport(reportA).hash === hashReport(reportB).hash
);

// A more realistic end-to-end report object combining a Date, a Buffer-like
// value (won't normally occur per the code comments, but test it anyway,
// since bug 9 is precisely about defending against exactly that), and
// undefined, all together, still produces a stable, non-degenerate hash.
const realisticReport = {
  certificateVersion: 2,
  serviceName: "Acme Corp",
  generatedAt: new Date("2026-08-09T12:00:00.000Z"),
  assetFilter: undefined,
  totalsByAsset: { USDC: "5000000" },
  rawIdBytes: Buffer.from([1, 2, 3, 10, 20]),
};
const realisticCanonical = canonicalize(realisticReport);
check(
  "realistic mixed report (Date + undefined + Buffer) canonicalizes without throwing and without degenerate '{}' anywhere",
  !realisticCanonical.includes('"generatedAt":{}') && !realisticCanonical.includes('"rawIdBytes":{'),
  realisticCanonical
);
check(
  "realistic mixed report: assetFilter (undefined) key omitted",
  !/"assetFilter":/.test(realisticCanonical),
  realisticCanonical
);
check(
  "realistic mixed report: rawIdBytes preserved as ordered array, not sorted-key object",
  realisticCanonical.includes('"rawIdBytes":[1,2,3,10,20]'),
  realisticCanonical
);

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
