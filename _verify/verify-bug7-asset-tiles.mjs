// Standalone verification for bug #7: certificate-pdf.js and
// certificate-html.js used to show a different NUMBER (and, since the
// underlying list was unsorted, a different SET) of per-asset stat tiles
// for the identical certificate. Fix: certificate-view.js now sorts
// assetTotals descending by size and exports one shared, capped
// buildAssetTiles() helper both renderers call.
//
// Run with: node _verify/verify-bug7-asset-tiles.mjs
//
// Uses `pdf-parse` to extract real text back out of a real PDFDocument
// produced by certificate-pdf.js -- this is checking the actual rendered
// output, not just the JS array that feeds it. (pdf-parse is a throwaway
// dev-only tool for this verification -- it is NOT added to package.json
// and isn't part of the shipped fix.)
import { buildAssetTiles, buildCertificateViewModel, MAX_ASSET_TILES } from "../src/certificate-view.js";
import { renderCertificateHtml } from "../src/certificate-html.js";
import { renderCertificatePdf } from "../src/certificate-pdf.js";
import { PDFParse } from "pdf-parse";

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { console.log(`PASS - ${name}`); passed++; }
  else { console.log(`FAIL - ${name}${detail ? `  (${detail})` : ""}`); failed++; }
}

// ---------------------------------------------------------------------
// Part 1: buildAssetTiles() in isolation
// ---------------------------------------------------------------------
const sortedFive = [
  { asset: "USDC", total: "5000000", formatted: "5.00 USDC" },
  { asset: "EUROC", total: "4000000", formatted: "4.00 EUROC" },
  { asset: "WBTC", total: "3000000", formatted: "3.00 WBTC" },
  { asset: "DAI", total: "2000000", formatted: "2.00 DAI" },
  { asset: "PYUSD", total: "1000000", formatted: "1.00 PYUSD" },
];

const tilesDefault = buildAssetTiles(sortedFive);
check("MAX_ASSET_TILES is 4", MAX_ASSET_TILES === 4, `got ${MAX_ASSET_TILES}`);
check("5 assets -> 4 tiles + 1 overflow tile = 5 entries", tilesDefault.length === 5, `got ${tilesDefault.length}`);
check(
  "First 4 tiles are the 4 largest assets, in order (USDC, EUROC, WBTC, DAI)",
  tilesDefault.slice(0, 4).map((t) => t.label).join(",") ===
    ["Settled (USDC)", "Settled (EUROC)", "Settled (WBTC)", "Settled (DAI)"].join(","),
  JSON.stringify(tilesDefault.slice(0, 4))
);
check(
  "5th (smallest, PYUSD) is folded into a '+1 more' tile, not shown by name",
  tilesDefault[4].label === "Other assets" && tilesDefault[4].value === "+1 more",
  JSON.stringify(tilesDefault[4])
);

const tilesUnderCap = buildAssetTiles(sortedFive.slice(0, 3));
check("Fewer assets than the cap: no overflow tile added", tilesUnderCap.length === 3, `got ${tilesUnderCap.length}`);

const tilesAtCap = buildAssetTiles(sortedFive.slice(0, 4));
check("Exactly at the cap: no overflow tile added", tilesAtCap.length === 4, `got ${tilesAtCap.length}`);

const tilesCustomCap = buildAssetTiles(sortedFive, 2);
check(
  "Custom maxTiles is respected (2 shown + '+3 more')",
  tilesCustomCap.length === 3 && tilesCustomCap[2].value === "+3 more",
  JSON.stringify(tilesCustomCap)
);

// ---------------------------------------------------------------------
// Part 2: buildCertificateViewModel()'s sort -- descending by BigInt size,
// not first-appearance order, and correct even past Number.MAX_SAFE_INTEGER
// ---------------------------------------------------------------------
const cert = {
  certificateId: "cert_test_7",
  serviceName: "acme-widgets",
  transactionCount: 6,
  generatedAt: "2026-01-01 00:00:00",
  network: "algorand-testnet",
  hash: "deadbeef",
  anchorTxId: "TXTEST",
  report: {
    // Deliberately in an order that does NOT match size order, and
    // includes a value beyond Number.MAX_SAFE_INTEGER to confirm the sort
    // itself is BigInt-based, not a Number-based comparator that would
    // silently misorder (or crash on) values that large.
    totalsByAsset: {
      DAI: "2000000",                                  // 4th largest
      USDC: "123456789012345678901234000000",           // largest, far beyond 2^53
      PYUSD: "1000000",                                 // smallest
      EUROC: "4000000",                                 // 2nd largest
      WBTC: "3000000",                                  // 3rd largest
      ZORK: "1000000",                                  // ties PYUSD -- checks alphabetical tiebreak
    },
    flaggedCount: 0,
    uniquePayerCount: 3,
  },
  sampleTransactions: [],
};

const vm = buildCertificateViewModel(cert);
const order = vm.assetTotals.map((a) => a.asset);
check(
  "assetTotals sorted descending by size (BigInt-aware), not by input/first-appearance order",
  JSON.stringify(order) === JSON.stringify(["USDC", "EUROC", "WBTC", "DAI", "PYUSD", "ZORK"]),
  `got ${JSON.stringify(order)}`
);
check(
  "Tied totals (PYUSD/ZORK, both 1000000) break alphabetically, deterministically",
  order[4] === "PYUSD" && order[5] === "ZORK"
);
check(
  "The far-beyond-MAX_SAFE_INTEGER USDC total sorts correctly to first place (BigInt comparison, not Number)",
  order[0] === "USDC"
);

// ---------------------------------------------------------------------
// Part 3: end-to-end -- render the SAME view model as HTML and as PDF,
// extract real text from both, and confirm tile parity.
// ---------------------------------------------------------------------
const vmForRender = {
  ...vm,
  liveVerify: { status: "unknown", reason: "Not checked in this test" },
  anchorExplorerUrl: "https://lora.algokit.io/testnet/transaction/TXTEST",
  attributionRate: 100,
};

const html = renderCertificateHtml(vmForRender);

// What we expect BOTH renderers to show: the top 4 assets by name, plus a
// single "+2 more" tile for the 2 smallest (PYUSD, ZORK) -- and NOT the
// bottom 2 assets' own tiles.
const expectedShown = ["USDC", "EUROC", "WBTC", "DAI"];
const expectedHidden = ["PYUSD", "ZORK"];
const expectedOverflowText = "+2 more";

for (const asset of expectedShown) {
  check(`HTML shows a tile for top asset ${asset}`, html.includes(`Settled (${asset})`));
}
for (const asset of expectedHidden) {
  check(`HTML does NOT show an individual tile for smallest asset ${asset}`, !html.includes(`Settled (${asset})`));
}
check(`HTML shows the '${expectedOverflowText}' overflow tile`, html.includes(expectedOverflowText));

// Render the PDF and extract its actual text content (not just inspecting
// the JS that produced it).
const pdfBytes = await renderCertificatePdf(vmForRender);
const parser = new PDFParse({ data: Buffer.from(pdfBytes) });
const pdfResult = await parser.getText();
const pdfText = pdfResult.text.replace(/\s+/g, " ");
await parser.destroy?.();

for (const asset of expectedShown) {
  check(`PDF (real extracted text) shows a tile for top asset ${asset}`, pdfText.includes(`Settled (${asset})`));
}
for (const asset of expectedHidden) {
  check(`PDF (real extracted text) does NOT show an individual tile for smallest asset ${asset}`, !pdfText.includes(`Settled (${asset})`));
}
check(`PDF (real extracted text) shows the '${expectedOverflowText}' overflow tile`, pdfText.includes(expectedOverflowText));

// The core of bug #7: HTML and PDF must now agree on exactly which assets
// are shown by name and which are folded away -- previously HTML showed
// ALL of them (including PYUSD/ZORK) while PDF capped at 4 in whatever
// order they happened to appear in totalsByAsset.
const htmlShowsHidden = expectedHidden.some((a) => html.includes(`Settled (${a})`));
const pdfShowsHidden = expectedHidden.some((a) => pdfText.includes(`Settled (${a})`));
check(
  "HTML and PDF now agree: neither renders an individual tile for a folded-away asset",
  !htmlShowsHidden && !pdfShowsHidden
);
check(
  "HTML and PDF now agree on the exact count of asset-related tiles (4 named + 1 overflow) each",
  expectedShown.filter((a) => html.includes(`Settled (${a})`)).length ===
    expectedShown.filter((a) => pdfText.includes(`Settled (${a})`)).length
);

// ---------------------------------------------------------------------
// Part 4: fewer than MAX_ASSET_TILES assets -- no overflow tile in either
// renderer, and both still show every asset (regression check: the cap
// shouldn't introduce a phantom "+0 more" or hide anything unnecessarily).
// ---------------------------------------------------------------------
const smallCert = {
  ...cert,
  report: { ...cert.report, totalsByAsset: { USDC: "5000000", EUROC: "1000000" } },
};
const smallVm = {
  ...buildCertificateViewModel(smallCert),
  liveVerify: { status: "unknown", reason: "n/a" },
  anchorExplorerUrl: "https://example.test",
  attributionRate: 100,
};
const smallHtml = renderCertificateHtml(smallVm);
const smallPdfBytes = await renderCertificatePdf(smallVm);
const smallParser = new PDFParse({ data: Buffer.from(smallPdfBytes) });
const smallPdfText = (await smallParser.getText()).text.replace(/\s+/g, " ");
await smallParser.destroy?.();

check("Under the cap: HTML shows both assets, no overflow tile", smallHtml.includes("Settled (USDC)") && smallHtml.includes("Settled (EUROC)") && !smallHtml.includes("more"));
check("Under the cap: PDF shows both assets, no overflow tile", smallPdfText.includes("Settled (USDC)") && smallPdfText.includes("Settled (EUROC)") && !/\+\d+ more/.test(smallPdfText));

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
