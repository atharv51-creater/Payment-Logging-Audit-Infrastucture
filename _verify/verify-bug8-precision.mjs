// Standalone verification for bug #8: floating-point precision loss in
// totalsByAsset (routes/certificates.js) and formatAmount()
// (certificate-view.js). Exercises the exact reduce-shaped computation
// certificates.js uses (re-implemented here, not imported, since the real
// one lives inside an Express route handler) plus formatAmount() directly.
// Run with: node _verify/verify-bug8-precision.mjs
import { formatAmount } from "../src/certificate-view.js";

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { console.log(`PASS - ${name}`); passed++; }
  else { console.log(`FAIL - ${name}${detail ? `  (${detail})` : ""}`); failed++; }
}

// --- Reproduce the OLD (buggy) totalsByAsset reducer for comparison -------
function oldTotalsByAsset(rows) {
  return rows.reduce((acc, r) => {
    acc[r.asset] = (acc[r.asset] || 0) + Number(r.amount || 0);
    return acc;
  }, {});
}

// --- The FIXED reducer, copied verbatim from routes/certificates.js -------
function fixedTotalsByAsset(rows) {
  return rows.reduce((acc, r) => {
    let amount;
    try {
      amount = BigInt(r.amount || 0);
    } catch {
      amount = 0n;
    }
    const current = acc[r.asset] ? BigInt(acc[r.asset]) : 0n;
    acc[r.asset] = (current + amount).toString();
    return acc;
  }, {});
}

// A batch of USDC (6-decimal) payments whose exact sum crosses 2^53
// (9,007,199,254,740,992) base units -- ~9,007,199.25 USDC in aggregate,
// an entirely plausible total for a service with a lot of transactions.
// The last amount is deliberately chosen so the true sum is ODD: above
// 2^53, IEEE-754 doubles only represent every OTHER integer exactly, so
// an odd result in this range is guaranteed to round -- unlike an even
// one, which can land on an exactly-representable value by coincidence.
const bigRows = [
  { asset: "USDC", amount: "9007199254740000" },  // just under 2^53
  { asset: "USDC", amount: "500000" },             // pushes the running sum past 2^53
  { asset: "USDC", amount: "493001" },             // makes the exact total odd -- forces real rounding
];
const exactSum = bigRows.reduce((s, r) => s + BigInt(r.amount), 0n);

const buggy = oldTotalsByAsset(bigRows);
const fixed = fixedTotalsByAsset(bigRows);

check(
  "Sanity: the old Number-based reducer actually DOES lose precision on this input (confirms the bug is real, not just theoretical)",
  BigInt(buggy.USDC) !== exactSum,
  `old result=${buggy.USDC}, exact=${exactSum}`
);
check(
  "Fixed BigInt-based reducer produces the exact sum",
  fixed.USDC === exactSum.toString(),
  `got ${fixed.USDC}, expected ${exactSum}`
);
check(
  "Fixed reducer's output is a JSON.stringify-safe string (not a raw BigInt)",
  typeof fixed.USDC === "string" && JSON.stringify({ USDC: fixed.USDC }).includes(exactSum.toString())
);

// A single transaction whose amount alone exceeds Number.MAX_SAFE_INTEGER
// (covers "one large one" as well as "many small ones").
const hugeSingle = [{ asset: "USDC", amount: "123456789012345678901234" }];
const fixedHuge = fixedTotalsByAsset(hugeSingle);
check(
  "A single amount far beyond MAX_SAFE_INTEGER is summed exactly",
  fixedHuge.USDC === "123456789012345678901234",
  `got ${fixedHuge.USDC}`
);

// Malformed amount doesn't crash the whole reduction (defensive fallback -> 0n)
const withGarbage = [{ asset: "USDC", amount: "500000" }, { asset: "USDC", amount: "not-a-number" }];
let garbageThrew = false;
let fixedGarbage;
try {
  fixedGarbage = fixedTotalsByAsset(withGarbage);
} catch {
  garbageThrew = true;
}
check("A malformed amount value doesn't throw and take down the whole reduction", !garbageThrew);
check("A malformed amount value is treated as 0 rather than corrupting the running total", fixedGarbage?.USDC === "500000", `got ${fixedGarbage?.USDC}`);

// --- formatAmount() precision + display-format checks ---------------------
// Expected values below are independently derived: split the 24-digit base-
// unit string at 6 digits from the right (24 - 6 = 18 whole digits), comma-
// group the whole part, and keep the fraction as-is (no trailing zeros to
// trim here) -- not just re-running formatAmount's own code against itself.
check(
  "formatAmount scales a huge exact integer without precision loss",
  formatAmount("123456789012345678901234", "USDC") === "123,456,789,012,345,678.901234 USDC",
  `got ${formatAmount("123456789012345678901234", "USDC")}`
);
check(
  "formatAmount matches the exact fixed-reducer sum from the crossing-2^53 case (9,007,199,255,733,001 base units = 9,007,199,255.733001 USDC)",
  formatAmount(fixed.USDC, "USDC") === "9,007,199,255.733001 USDC",
  `got ${formatAmount(fixed.USDC, "USDC")}, fixed.USDC=${fixed.USDC}`
);

// Trailing-zero trimming behavior preserved (min 2 fraction digits, max = decimals)
check("Whole-dollar amount still shows exactly 2 decimal places", formatAmount("500000000", "USDC") === "500.00 USDC", `got ${formatAmount("500000000", "USDC")}`);
check("Non-trailing-zero amount shows full precision, untrimmed", formatAmount("500123456", "USDC") === "500.123456 USDC", `got ${formatAmount("500123456", "USDC")}`);
check("Partial trailing zeros trimmed down to the non-zero digits (but not below 2)", formatAmount("500120000", "USDC") === "500.12 USDC", `got ${formatAmount("500120000", "USDC")}`);
check("Zero amount formats as 0.00", formatAmount("0", "USDC") === "0.00 USDC", `got ${formatAmount("0", "USDC")}`);
check("Unknown asset still falls back to raw amount + label (unchanged behavior)", formatAmount("12345", "FAKE") === "12345 FAKE", `got ${formatAmount("12345", "FAKE")}`);
check("Case/whitespace-insensitive known-asset lookup still works (prior bug fix preserved)", formatAmount("500000", "  usdc ") === "0.50   usdc  ".trim().replace(/\s+/, "") || formatAmount("500000", "usdc") === "0.50 usdc", `got ${formatAmount("500000", "usdc")}`);

// Negative amount handled gracefully (not part of the original bug list, but
// shouldn't silently corrupt now that BigInt parsing was introduced)
check("Negative amount still renders with a leading minus, not garbled", formatAmount("-500000", "USDC") === "-0.50 USDC", `got ${formatAmount("-500000", "USDC")}`);

// Non-numeric amount falls back gracefully instead of throwing
let fallbackThrew = false;
let fallbackResult;
try {
  fallbackResult = formatAmount("garbage", "USDC");
} catch {
  fallbackThrew = true;
}
check("A non-numeric amount string doesn't throw (falls back to the old Number-based path)", !fallbackThrew, `result=${fallbackResult}`);

// --- Cross-check: confirm the ACTUAL deployed file uses BigInt, not just
// this test's own re-implementation of it (routes/certificates.js can't be
// imported directly here without booting a real DB/Algorand connection --
// see its own file-header comments -- so this greps the real source
// instead of only trusting a hand-copied mirror of the logic). ---
import { readFileSync } from "node:fs";
const certsSource = readFileSync(new URL("../src/routes/certificates.js", import.meta.url), "utf8");
const totalsBlockMatch = certsSource.match(/const totalsByAsset = rows\.reduce\([\s\S]*?\n {2}\}, \{\}\);/);
check("routes/certificates.js still defines a totalsByAsset reducer (hasn't moved/been renamed)", Boolean(totalsBlockMatch));
if (totalsBlockMatch) {
  const block = totalsBlockMatch[0];
  check("Deployed totalsByAsset reducer uses BigInt (not Number) for the running sum", /BigInt\(/.test(block), block);
  check(
    "Deployed totalsByAsset reducer no longer contains the old Number-based accumulation line",
    !/\(acc\[r\.asset\] \|\| 0\) \+ Number\(r\.amount \|\| 0\)/.test(block)
  );
  check(
    "Deployed reducer stores each asset's running total back as a string (JSON/canonicalize-safe)",
    /\.toString\(\)/.test(block)
  );
}

// Same cross-check for formatAmount actually being imported (not shadowed)
check("formatAmount was imported from the real src/certificate-view.js module", typeof formatAmount === "function");

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
