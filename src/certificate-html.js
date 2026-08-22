// src/certificate-html.js
//
// Renders a certificate view model (see certificate-view.js) as a
// self-contained HTML page -- no external stylesheets, no build step,
// safe to serve directly from GET /certificates/:id/view. This is what
// gets shown to an investor or auditor who opens the certificate link.

import { buildAssetTiles } from "./certificate-view.js";

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function attributionBadge(attribution) {
  return attribution === "registered"
    ? '<span class="badge badge-success">Registered</span>'
    : '<span class="badge badge-warning">Unverified attribution</span>';
}

// BUG FIX (post-audit): legacy (pre-Merkle) certificates fall back to
// whatever shape their old report.transactions blob happens to have (see
// the isLegacy branch in routes/certificates.js) -- unlike current rows,
// which always come from toReceipt() and are guaranteed to have every
// field below. Calling .slice()/.replace() directly on a possibly-missing
// field used to throw a TypeError for any legacy row missing one, which
// (before routes/certificates.js wrapped every async handler in
// asyncRoute) could crash the whole process just from opening an old
// certificate link. These two helpers degrade to an em dash instead.
function truncateMiddle(str, headLen, tailLen) {
  if (typeof str !== "string" || str.length === 0) return "\u2014";
  return `${str.slice(0, headLen)}\u2026${str.slice(-tailLen)}`;
}

function formatLoggedAt(loggedAt) {
  if (typeof loggedAt !== "string" || loggedAt.length === 0) return "\u2014";
  const d = new Date(loggedAt.replace(" ", "T") + "Z");
  if (Number.isNaN(d.getTime())) return "\u2014";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function ledgerRows(transactions) {
  return transactions
    .map(
      // rowIntegrityOk is attached by verifyRowIntegrity() in
      // routes/certificates.js (undefined for legacy certificates, which
      // have no per-row leaf hash to recompute against -- no marker shown
      // in that case, same as before this fix).
      (t) => `
      <tr${t.rowIntegrityOk === false ? ' class="row-tampered"' : ""}>
        <td>${escapeHtml(formatLoggedAt(t.loggedAt))}</td>
        <td class="mono">${escapeHtml(truncateMiddle(t.payerAddress, 6, 4))}</td>
        <td>${escapeHtml(t.amount)} ${escapeHtml(t.asset)}</td>
        <td class="mono">${t.verifyUrl ? `<a href="${escapeHtml(t.verifyUrl)}" target="_blank" rel="noopener">${escapeHtml(truncateMiddle(t.txId, 8, 6))}</a>` : escapeHtml(truncateMiddle(t.txId, 8, 6))}</td>
        <td>${attributionBadge(t.attribution)}${t.rowIntegrityOk === false ? ' <span class="badge badge-danger">\u26a0 hash mismatch</span>' : ""}</td>
      </tr>`
    )
    .join("");
}

function liveVerifyBadge(liveVerify) {
  if (liveVerify.status === "verified") return '<span class="badge badge-success">\u2713 Verified on-chain</span>';
  if (liveVerify.status === "mismatch") return '<span class="badge badge-danger">\u26a0 Tamper detected</span>';
  return '<span class="badge badge-neutral">Could not verify right now</span>';
}

function liveVerifyBanner(vm) {
  const lv = vm.liveVerify;
  if (lv.status === "verified") {
    return `<div class="verify-banner verify-ok">
      <strong>\u2713 Live-verified against the Algorand blockchain.</strong>
      This certificate's hash matches what was anchored on-chain at generation time (confirmed round ${escapeHtml(String(lv.confirmedRound ?? "\u2014"))}).
      Checked ${escapeHtml(new Date(lv.checkedAt).toLocaleString())}.
    </div>`;
  }
  if (lv.status === "mismatch") {
    return `<div class="verify-banner verify-bad">
      <strong>\u26a0 TAMPER DETECTED \u2014 do not rely on this certificate.</strong>
      ${escapeHtml(lv.reason || "The stored hash does not match what was anchored on-chain.")}
      ${lv.onChainHash ? `<br/><span class="mono">On-chain: ${escapeHtml(lv.onChainHash)}</span><br/><span class="mono">Stored: ${escapeHtml(lv.expectedHash)}</span>` : ""}
      Contact the issuer directly and do not treat the numbers above as confirmed.
    </div>`;
  }
  return `<div class="verify-banner verify-unknown">
    <strong>Could not reach the Algorand indexer to live-verify this certificate right now.</strong>
    ${escapeHtml(lv.reason || "")} This does not mean the certificate is invalid \u2014 try reloading, or check manually via the anchor transaction link below.
  </div>`;
}

// SECURITY FIX (post-audit): renders src/routes/certificates.js's automatic
// per-row leaf-hash recompute (verifyRowIntegrity()) next to the anchor
// badge above. Previously the only badge on this page was liveVerifyBadge,
// which -- despite the reassuring "Verified on-chain" text -- only ever
// confirms the certificate's OWN stored hash against the chain; it says
// nothing about whether the rows rendered in the table below still match
// the leaf hashes frozen for them at generation time. This badge is what
// actually speaks to that.
function rowIntegrityBadge(rowIntegrity) {
  if (!rowIntegrity) return "";
  if (rowIntegrity.ok) {
    return `<span class="badge badge-success">\u2713 ${rowIntegrity.checked} row${rowIntegrity.checked === 1 ? "" : "s"} hash-checked</span>`;
  }
  return `<span class="badge badge-danger">\u26a0 ${rowIntegrity.mismatchCount} of ${rowIntegrity.checked} row${rowIntegrity.checked === 1 ? "" : "s"} shown below ${rowIntegrity.mismatchCount === 1 ? "does" : "do"} not match its frozen hash</span>`;
}

function rowIntegrityBanner(rowIntegrity) {
  if (!rowIntegrity || rowIntegrity.ok) return "";
  return `<div class="verify-banner verify-bad">
    <strong>\u26a0 ROW DATA TAMPERED \u2014 do not rely on the ledger below.</strong>
    ${rowIntegrity.mismatchCount} of ${rowIntegrity.checked} sampled transaction${rowIntegrity.checked === 1 ? "" : "s"} shown below ${rowIntegrity.mismatchCount === 1 ? "does" : "do"} not
    hash to the value frozen for it when this certificate was generated \u2014 the underlying record was changed
    afterward. Rows below with a red "hash mismatch" marker are affected; contact the issuer directly.
  </div>`;
}

export function renderCertificateHtml(vm) {
  const statTiles = [
    { label: "Transactions", value: String(vm.transactionCount) },
    {
      label: "Attribution verified",
      value: vm.attributionRate == null ? "\u2014" : `${vm.attributionRate}%`,
      accent: vm.attributionRate == null || vm.attributionRate === 100,
    },
    // BUG FIX (post-audit): now capped the same way, and over the same
    // sorted list, as certificate-pdf.js -- see buildAssetTiles() in
    // certificate-view.js. Previously rendered every entry uncapped,
    // which could show a different set of asset tiles than the PDF view
    // of the identical certificate.
    ...buildAssetTiles(vm.assetTotals),
    { label: "Unique payers", value: String(vm.uniquePayers) },
  ];

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="color-scheme" content="light" />
<title>${escapeHtml(vm.certificateId)} \u2014 ${escapeHtml(vm.serviceName)} audit certificate</title>
<style>
  :root {
    color-scheme: light;
    --bg: #f5f6f8;
    --surface: #ffffff;
    --surface-2: #f2f3f5;
    --border: #e3e5e9;
    --text: #16181d;
    --text-secondary: #55596a;
    --text-muted: #8b8f9c;
    --accent: #0f6e5c;
    --accent-bg: #e6f4f1;
    --success-bg: #e9f7ee;
    --success-text: #1a7d43;
    --warning-bg: #fdf3e3;
    --warning-text: #96620c;
    --radius: 10px;
    --mono: "SF Mono", "Roboto Mono", Consolas, "Liberation Mono", monospace;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
    padding: 40px 20px;
  }
  .sheet {
    max-width: 720px;
    margin: 0 auto;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 40px;
  }
  .eyebrow {
    font-size: 12px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-muted);
    margin: 0 0 4px;
  }
  .title-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
  h1 { font-size: 20px; font-weight: 600; margin: 0; }
  .badge {
    font-size: 12px;
    font-weight: 500;
    padding: 5px 12px;
    border-radius: 999px;
    white-space: nowrap;
  }
  .badge-success { background: var(--success-bg); color: var(--success-text); }
  .badge-warning { background: var(--warning-bg); color: var(--warning-text); }
  .badge-accent { background: var(--accent-bg); color: var(--accent); }
  .badge-danger { background: #fde8e8; color: #b42318; }
  .badge-neutral { background: var(--surface-2); color: var(--text-muted); }
  .verify-banner { border-radius: var(--radius); padding: 14px 16px; font-size: 13px; margin: 0 0 20px; line-height: 1.5; }
  .verify-ok { background: var(--success-bg); color: var(--success-text); }
  .verify-bad { background: #fde8e8; color: #b42318; }
  .verify-unknown { background: var(--surface-2); color: var(--text-secondary); }
  .subline {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    row-gap: 6px;
    column-gap: 8px;
    color: var(--text-secondary);
    font-size: 13.5px;
    margin: 8px 0 0;
  }
  .mono { font-family: var(--mono); font-size: 12.5px; }
  hr { border: none; border-top: 1px solid var(--border); margin: 24px 0; }
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 10px;
  }
  .stat-tile { background: var(--surface-2); border-radius: var(--radius); padding: 14px; }
  .stat-label { font-size: 11.5px; color: var(--text-secondary); margin: 0 0 4px; }
  .stat-value { font-size: 19px; font-weight: 600; margin: 0; }
  .stat-value.accent { color: var(--success-text); }
  h2 { font-size: 13px; font-weight: 600; color: var(--text-secondary); margin: 0 0 10px; text-transform: uppercase; letter-spacing: 0.03em; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th { text-align: left; font-weight: 400; color: var(--text-muted); padding: 6px 8px; border-bottom: 1px solid var(--border); }
  td { padding: 7px 8px; border-bottom: 1px solid var(--border); }
  td a { color: var(--accent); text-decoration: none; }
  td a:hover { text-decoration: underline; }
  tr.row-tampered td { background: #fde8e8; }
  .sample-note { font-size: 12px; color: var(--text-muted); margin: 8px 0 0; }
  .exceptions {
    background: var(--warning-bg);
    border-radius: var(--radius);
    padding: 14px 16px;
    font-size: 13px;
    color: var(--warning-text);
    margin: 20px 0;
  }
  .no-exceptions {
    background: var(--success-bg);
    border-radius: var(--radius);
    padding: 14px 16px;
    font-size: 13px;
    color: var(--success-text);
    margin: 20px 0;
  }
  .proof-row { display: flex; justify-content: space-between; font-size: 13px; padding: 6px 0; border-bottom: 1px solid var(--border); }
  .proof-row:last-of-type { border-bottom: none; }
  .proof-row span:first-child { color: var(--text-secondary); }
  .cta {
    display: inline-block;
    margin-top: 16px;
    padding: 11px 18px;
    background: var(--text);
    color: #fff;
    border-radius: 8px;
    text-decoration: none;
    font-size: 13.5px;
    font-weight: 500;
  }
  .cta:hover { opacity: 0.88; }
  .footer-note { font-size: 11.5px; color: var(--text-muted); margin-top: 28px; line-height: 1.5; }
</style>
</head>
<body>
  <div class="sheet">
    <div class="title-row">
      <div>
        <p class="eyebrow">Audit certificate</p>
        <h1>${escapeHtml(vm.serviceName)} \u2014 payment reconciliation</h1>
      </div>
      <span class="badge badge-success">Anchored on-chain</span>
    </div>
    <p class="subline">
      <span>${escapeHtml(vm.certificateId)} &middot; ${escapeHtml(vm.dateRangeLabel)} &middot; generated ${escapeHtml(vm.generatedAtLabel)} &middot; ${escapeHtml(vm.networkLabel)}</span>
      ${liveVerifyBadge(vm.liveVerify)}
      ${rowIntegrityBadge(vm.rowIntegrity)}
    </p>

    <hr />

    ${liveVerifyBanner(vm)}
    ${rowIntegrityBanner(vm.rowIntegrity)}

    <div class="stats-grid">
      ${statTiles
        .map(
          (s) => `
      <div class="stat-tile">
        <p class="stat-label">${escapeHtml(s.label)}</p>
        <p class="stat-value${s.accent ? " accent" : ""}">${escapeHtml(s.value)}</p>
      </div>`
        )
        .join("")}
    </div>

    <hr />

    <h2>Transaction ledger${vm.isSamplePartial ? ` \u2014 showing ${vm.sampleTransactions.length} of ${vm.transactionCount}` : ""}</h2>
    ${
      vm.transactionCount === 0
        ? '<p class="sample-note">No transactions were logged for this service in this date range.</p>'
        : `<table>
      <thead>
        <tr><th>Logged</th><th>Payer</th><th>Amount</th><th>Algorand txn</th><th>Attribution</th></tr>
      </thead>
      <tbody>${ledgerRows(vm.sampleTransactions)}</tbody>
    </table>
    ${vm.isSamplePartial ? '<p class="sample-note">Showing the earliest, latest, and all flagged transactions. Full ledger in the CSV export below.</p>' : ""}`
    }

    ${
      vm.flaggedCount > 0
        ? `<div class="exceptions"><strong>${vm.flaggedCount}</strong> of ${vm.transactionCount} logged transaction${vm.flaggedCount === 1 ? "" : "s"} ${vm.flaggedCount === 1 ? "has" : "have"} unverified service attribution \u2014 the payment itself was independently confirmed against the Algorand indexer before logging, but the receiving service name was not cryptographically proven to belong to a registered owner at the time. See the ledger above for which ones.</div>`
        : vm.transactionCount > 0
        ? `<div class="no-exceptions">All ${vm.transactionCount} logged transactions have verified, registered service attribution.</div>`
        : ""
    }

    <h2>Integrity proof</h2>
    <div class="proof-row"><span>Report hash (SHA-256)</span><span class="mono">${escapeHtml(vm.hash)}</span></div>
    ${
      vm.merkleRoot
        ? `<div class="proof-row"><span>Merkle root (${vm.transactionCount.toLocaleString()} transactions)</span><span class="mono">${escapeHtml(vm.merkleRootShort)}</span></div>`
        : ""
    }
    <div class="proof-row"><span>Anchored at Algorand txn</span><span class="mono">${escapeHtml(vm.anchorTxIdShort)}</span></div>
    <div class="proof-row"><span>Network</span><span>${escapeHtml(vm.networkLabel)}</span></div>
    <a class="cta" style="background:var(--accent);" href="${escapeHtml(vm.liveVerifyUrl)}">Verify live \u2192</a>
    <a class="cta" href="${escapeHtml(vm.anchorExplorerUrl)}" target="_blank" rel="noopener">View anchor transaction \u2192</a>
    <a class="cta" href="${escapeHtml(vm.verifyApiUrl)}" target="_blank" rel="noopener">Get raw certificate JSON \u2192</a>

    ${
      vm.isLegacy
        ? `<p class="footer-note"><strong>Legacy certificate:</strong> this was generated before per-transaction Merkle proofs
      existed. Its report hash still covers the full transaction data, but individual rows can't be verified in
      isolation \u2014 checking it requires the complete original report.</p>`
        : `<p class="footer-note">
      This certificate's hash commits to every transaction via a Merkle tree \u2014 each row above (and every row in
      the CSV export) carries its own proof, checkable against the anchored root without needing the rest of the
      ledger. The hash is permanently anchored in an Algorand transaction's note field. Click "Verify live" to have
      your browser independently recompute the hashes and check them against what's on-chain itself \u2014 the check
      does not rely on trusting this server. All logged payments were independently confirmed against the Algorand
      indexer before being recorded; none shown here were self-reported without verification.
    </p>`
    }
  </div>
</body>
</html>
`;
}
