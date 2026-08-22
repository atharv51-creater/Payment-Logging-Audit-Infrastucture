// scripts/render-live-verify-demo.js
// Renders certificate-html.js and certificate-pdf.js directly with a fake
// view model, bypassing the DB/indexer entirely, to prove the banner shows
// up correctly for each liveVerify.status. Not part of the app -- just a
// visual sanity check you can open in a browser.
import { writeFileSync } from "node:fs";
import { buildCertificateViewModel } from "../src/certificate-view.js";
import { renderCertificateHtml } from "../src/certificate-html.js";
import { renderCertificatePdf } from "../src/certificate-pdf.js";

const baseCert = {
  certificateId: "CERT-20260806-DEMO",
  serviceName: "acme-payroll",
  dateFrom: "2026-06-01",
  dateTo: "2026-06-30",
  generatedAt: "2026-06-30 12:00:00",
  network: "algorand-mainnet",
  hash: "a1b2c3d4e5f6".repeat(5) + "a1b2",
  merkleRoot: "f6e5d4c3b2a1".repeat(5) + "f6e5",
  anchorTxId: "ANCHORTX123456",
  anchorExplorerUrl: "https://lora.algokit.io/mainnet/transaction/ANCHORTX123456",
  transactionCount: 5,
  report: { totalsByAsset: { USDC: 800000000 }, flaggedCount: 0, uniquePayerCount: 5 },
  sampleTransactions: [],
  isSamplePartial: false,
  isLegacy: false,
};

const scenarios = {
  verified: { status: "verified", confirmedRound: 48213099, checkedAt: new Date().toISOString() },
  mismatch: {
    status: "mismatch",
    reason: "This certificate's stored hash does not match what was anchored on-chain at generation time.",
    onChainHash: "a1b2c3d4e5f6".repeat(5) + "a1b2",
    expectedHash: "999999999999".repeat(5) + "9999",
    confirmedRound: 48213099,
    checkedAt: new Date().toISOString(),
  },
  unknown: { status: "unknown", reason: "Could not reach Algorand indexer: fetch failed", checkedAt: new Date().toISOString() },
};

for (const [name, liveVerify] of Object.entries(scenarios)) {
  const vm = buildCertificateViewModel({ ...baseCert, liveVerify });
  writeFileSync(`/tmp/demo-${name}.html`, renderCertificateHtml(vm));
  const pdfBytes = await renderCertificatePdf(vm);
  writeFileSync(`/tmp/demo-${name}.pdf`, pdfBytes);
  console.log(`Rendered ${name} -> /tmp/demo-${name}.html and /tmp/demo-${name}.pdf`);
}
