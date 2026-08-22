// Standalone verification for bug #9: canonicalize() edge cases.
// Run with: node _verify/verify-bug9-canonicalize.mjs
import { canonicalize, sha256Hex } from "../src/hash.js";
import { readFileSync } from "node:fs";

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { console.log(`PASS - ${name}`); passed++; }
  else { console.log(`FAIL - ${name}${detail ? `  (${detail})` : ""}`); failed++; }
}

// --- 1. Date no longer collapses to "{}" and two different Dates hash differently ---
const d1 = new Date("2026-01-01T00:00:00.000Z");
const d2 = new Date("2026-06-15T12:30:00.000Z");
const c1 = canonicalize(d1);
const c2 = canonicalize(d2);
check("Date does not canonicalize to the empty-object literal", c1 !== "{}", `got ${c1}`);
check("Date canonicalizes to its ISO string, JSON-quoted", c1 === JSON.stringify(d1.toISOString()), `got ${c1}`);
check("Two different Dates canonicalize (and therefore hash) differently", c1 !== c2);
check(
  "Two different Dates produce different sha256 hashes",
  sha256Hex(canonicalize({ t: d1 })) !== sha256Hex(canonicalize({ t: d2 }))
);

// --- 2. Buffer / TypedArray preserves element order (not lexicographic key sort) ---
const buf = Buffer.from([9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 11, 12]); // length 12 > 9, exercises "10" vs "2" bug
const bufCanonical = canonicalize(buf);
const expectedArrayForm = canonicalize(Array.from(buf));
check(
  "Buffer canonicalizes identically to Array.from(buffer) (preserves order)",
  bufCanonical === expectedArrayForm,
  `got ${bufCanonical}`
);
check(
  "Buffer canonical form is a bracketed array, not a brace-wrapped object",
  bufCanonical.startsWith("[") && bufCanonical.endsWith("]"),
  `got ${bufCanonical}`
);
// Specifically confirm numeric order (index 10's value, 11, appears after index 9's value, 0 -- not before index 2's value, 7)
const idx9Pos = bufCanonical.indexOf("0"); // first 0 belongs to index 9's value
const parsedBack = JSON.parse(bufCanonical);
check(
  "Element order matches original buffer order exactly (index 10 not sorted before index 2)",
  JSON.stringify(parsedBack) === JSON.stringify(Array.from(buf)),
  `got ${JSON.stringify(parsedBack)} vs expected ${JSON.stringify(Array.from(buf))}`
);

// Also test a plain typed array (Uint8Array), not just Buffer
const u8 = new Uint8Array([100, 99, 98, 97, 96, 95, 94, 93, 92, 91, 90]); // length 11
check(
  "Uint8Array (ArrayBuffer.isView, not Array.isArray) canonicalizes as an ordered array",
  canonicalize(u8) === canonicalize(Array.from(u8))
);

// --- 3. undefined-valued object keys are omitted, matching JSON.stringify ---
const withUndefined = { a: 1, b: undefined, c: 3 };
const nativeJson = JSON.parse(JSON.stringify(withUndefined)); // JSON.stringify drops `b` entirely
const canonicalParsed = JSON.parse(canonicalize(withUndefined));
check(
  "undefined-valued key is omitted (matches native JSON.stringify), not emitted as \"b\":null",
  !("b" in canonicalParsed),
  `got ${canonicalize(withUndefined)}`
);
check(
  "Remaining keys/values match native JSON.stringify's own semantics",
  JSON.stringify(canonicalParsed) === JSON.stringify(nativeJson)
);
// Sanity: explicit null is NOT omitted (still distinguishable from a missing key at the object-key level)
const withNull = { a: 1, b: null };
check(
  "explicit null key IS still present (only undefined is omitted)",
  "b" in JSON.parse(canonicalize(withNull))
);
// Sanity: undefined as a top-level/array value still canonicalizes to "null" (matches JSON.stringify's array behavior)
check("top-level undefined still canonicalizes to \"null\"", canonicalize(undefined) === "null");
check(
  "undefined inside an array still becomes null (matches JSON.stringify array behavior)",
  canonicalize([1, undefined, 3]) === JSON.stringify(JSON.parse(JSON.stringify([1, undefined, 3])))
);

// --- 4. Regression: normal certificate-shaped data still canonicalizes deterministically ---
const reportA = { z: "last", a: "first", nested: { y: 2, x: 1 }, arr: [3, 1, 2], amt: "123456789012345678901234" };
const reportB = { arr: [3, 1, 2], nested: { x: 1, y: 2 }, a: "first", z: "last", amt: "123456789012345678901234" }; // same data, different key order
check(
  "Key order still doesn't affect the hash (core canonicalize property preserved)",
  canonicalize(reportA) === canonicalize(reportB)
);
check(
  "Big integer strings pass through untouched (no Number coercion introduced)",
  canonicalize(reportA).includes("123456789012345678901234")
);

// --- 5. Cross-check against the byte-for-byte duplicate in public/verify.js ---
// public/verify.js's canonicalize is an async-context browser file; extract
// just the function body textually and eval it in Node to compare outputs
// against src/hash.js's version -- this is what actually catches "the two
// copies drifted" bugs, not just re-testing hash.js against itself.
const verifyJsSource = readFileSync(new URL("../public/verify.js", import.meta.url), "utf8");
const fnMatch = verifyJsSource.match(/function canonicalize\(value\) \{[\s\S]*?\n\}/);
check("Found canonicalize() function body in public/verify.js to cross-check", Boolean(fnMatch));
if (fnMatch) {
  const browserCanonicalize = new Function(`${fnMatch[0]}; return canonicalize;`)();
  const testValues = [
    null, undefined, "hello", 42, true, [1, 2, 3],
    { b: 2, a: 1 },
    d1, d2, buf, u8,
    withUndefined, withNull,
    reportA, reportB,
    [1, undefined, 3],
  ];
  let allMatch = true;
  for (const v of testValues) {
    const serverOut = canonicalize(v);
    const browserOut = browserCanonicalize(v);
    if (serverOut !== browserOut) {
      allMatch = false;
      console.log(`   mismatch for ${JSON.stringify(String(v))}: server="${serverOut}" browser="${browserOut}"`);
    }
  }
  check("src/hash.js and public/verify.js canonicalize() agree on every test value (incl. all 3 fixed edge cases)", allMatch);
}

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
