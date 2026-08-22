// src/certificate-pdf.js
//
// Renders a certificate view model (see certificate-view.js) as a PDF,
// using pdf-lib (pure JS, no headless browser / native binary needed --
// appropriate for a small resource server). Mirrors the same content and
// section order as certificate-html.js and certificate-csv.js; all three
// are just different renderings of the one hashed report object.

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import QRCode from "qrcode";
import { buildAssetTiles } from "./certificate-view.js";

const PAGE_SIZE = [595.28, 841.89]; // A4
const MARGIN = 50;

const COLOR = {
  text: rgb(0.09, 0.09, 0.11),
  textSecondary: rgb(0.33, 0.35, 0.42),
  textMuted: rgb(0.55, 0.56, 0.61),
  border: rgb(0.89, 0.9, 0.91),
  surface2: rgb(0.95, 0.95, 0.96),
  accent: rgb(0.06, 0.43, 0.36),
  accentBg: rgb(0.9, 0.96, 0.95),
  successText: rgb(0.1, 0.49, 0.26),
  successBg: rgb(0.91, 0.97, 0.93),
  warningText: rgb(0.59, 0.38, 0.05),
  warningBg: rgb(0.99, 0.95, 0.89),
  white: rgb(1, 1, 1),
};

// BUG FIX (post-audit): legacy (pre-Merkle) certificates fall back to
// whatever shape their old report.transactions blob happens to have (see
// the isLegacy branch in routes/certificates.js) -- unlike current rows,
// which always come from toReceipt() and are guaranteed to have every
// field used below. Calling .slice() directly on a possibly-missing field
// used to throw for any legacy row missing one -- caught here rather than
// letting it propagate (this route already wraps renderCertificatePdf in
// a try/catch, but this is cheap insurance against a garbled PDF either
// way).
function truncMid(str, headLen, tailLen) {
  if (typeof str !== "string" || str.length === 0) return "\u2014";
  return `${str.slice(0, headLen)}\u2026${str.slice(-tailLen)}`;
}

// BUG FIX (post-audit): StandardFonts (Helvetica/HelveticaBold/Courier) can
// only encode WinAnsi (~ASCII + Latin-1 + a handful of Windows-1252
// extras). `serviceName` and `asset` are unrestricted free text (see
// routes/log.js) -- confirmed empirically that a service name or asset
// containing CJK, emoji, Cyrillic, etc. makes pdf-lib throw
// (`WinAnsi cannot encode "X" (0xYYYY)`) the moment that text is measured
// or drawn, which 500s GET /certificates/:id/pdf for that certificate
// while the HTML/CSV/JSON views of the exact same data work fine.
//
// This project has no Unicode font embedded (that needs @pdf-lib/fontkit
// plus a bundled TTF/OTF, neither of which is currently a dependency here)
// so full CJK/emoji rendering is out of scope for a minimal fix. What this
// does instead: check each character against the actual font before it
// ever reaches wrapText's width measurement or a drawText call, and
// substitute "?" for anything the font can't encode -- turning a hard
// crash into a still-correct, still-downloadable PDF with "?" standing in
// for the handful of characters that can't be rendered in this font.
// Every character that WinAnsi *can* encode (which covers plain English
// and most European-language text) is left completely untouched.
const encodableCache = new WeakMap();
function isEncodable(font, ch) {
  let cache = encodableCache.get(font);
  if (!cache) {
    cache = new Map();
    encodableCache.set(font, cache);
  }
  if (cache.has(ch)) return cache.get(ch);
  let ok;
  try {
    font.widthOfTextAtSize(ch, 10);
    ok = true;
  } catch {
    ok = false;
  }
  cache.set(ch, ok);
  return ok;
}
function sanitizeForFont(value, font) {
  const str = String(value);
  let out = "";
  for (const ch of str) {
    out += isEncodable(font, ch) ? ch : "?";
  }
  return out;
}

function wrapText(text, font, size, maxWidth) {
  const safe = sanitizeForFont(text, font);
  const words = safe.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    let w = word;
    // BUG FIX (post-audit): a single "word" (no whitespace to split on --
    // e.g. proofBlock("Verify on-chain", vm.anchorExplorerUrl), which feeds
    // a bare URL through here) could be wider than maxWidth on its own.
    // Previously that word was placed on its own line unbroken and could
    // run past the intended right margin. Hard-break it at the character
    // level, the same way a word processor wraps an unbreakable token,
    // before falling through to the normal word-wrap logic below.
    while (font.widthOfTextAtSize(w, size) > maxWidth && w.length > 1) {
      let cut = w.length;
      while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > maxWidth) cut--;
      if (line) {
        lines.push(line);
        line = "";
      }
      lines.push(w.slice(0, cut));
      w = w.slice(cut);
    }
    const candidate = line ? `${line} ${w}` : w;
    if (font.widthOfTextAtSize(candidate, size) > maxWidth && line) {
      lines.push(line);
      line = w;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export async function renderCertificatePdf(vm) {
  const doc = await PDFDocument.create();
  doc.setTitle(`${vm.certificateId} -- ${vm.serviceName} audit certificate`);
  doc.setSubject("Algorand-anchored payment reconciliation certificate");

  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);

  let page = doc.addPage(PAGE_SIZE);
  const contentWidth = PAGE_SIZE[0] - MARGIN * 2;
  let y = PAGE_SIZE[1] - MARGIN;

  function newPageIfNeeded(needed) {
    if (y - needed < MARGIN) {
      page = doc.addPage(PAGE_SIZE);
      y = PAGE_SIZE[1] - MARGIN;
    }
  }

  // Every drawText call in this function goes through here rather than
  // page.drawText directly -- see sanitizeForFont() above for why.
  function drawText(str, opts) {
    page.drawText(sanitizeForFont(str, opts.font || regular), opts);
  }

  function text(str, { x = MARGIN, size = 10, font = regular, color = COLOR.text } = {}) {
    drawText(str, { x, y, size, font, color });
  }

  function hr(gapBefore = 10, gapAfter = 14) {
    y -= gapBefore;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: MARGIN + contentWidth, y }, thickness: 0.75, color: COLOR.border });
    y -= gapAfter;
  }

  function pill(label, { x, colorText, colorBg, size = 8.5 } = {}) {
    const safeLabel = sanitizeForFont(label, bold);
    const padX = 8;
    const w = bold.widthOfTextAtSize(safeLabel, size) + padX * 2;
    const h = 16;
    page.drawRectangle({ x: x - w, y: y - 3, width: w, height: h, color: colorBg });
    drawText(safeLabel, { x: x - w + padX, y: y + 1, size, font: bold, color: colorText });
    return w;
  }

  // ---- Header ----
  text("AUDIT CERTIFICATE", { size: 9, font: bold, color: COLOR.textMuted });
  const lv = vm.liveVerify || { status: "unknown" };
  const pillSpec =
    lv.status === "verified"
      ? { label: "\u2713 VERIFIED ON-CHAIN", colorText: COLOR.successText, colorBg: COLOR.successBg }
      : lv.status === "mismatch"
      ? { label: "\u26a0 TAMPER DETECTED", colorText: rgb(0.71, 0.14, 0.09), colorBg: rgb(0.99, 0.91, 0.91) }
      : { label: "COULD NOT VERIFY", colorText: COLOR.textMuted, colorBg: COLOR.surface2 };
  pill(pillSpec.label, { x: MARGIN + contentWidth, colorText: pillSpec.colorText, colorBg: pillSpec.colorBg });
  y -= 20;
  text(`${vm.serviceName} \u2014 payment reconciliation`, { size: 17, font: bold });
  y -= 18;
  text(
    `${vm.certificateId}  \u00b7  ${vm.dateRangeLabel}  \u00b7  generated ${vm.generatedAtLabel}  \u00b7  ${vm.networkLabel}`,
    { size: 10, color: COLOR.textSecondary }
  );
  y -= 22;

  // ---- Live verification banner ----
  {
    const bannerColor =
      lv.status === "verified" ? COLOR.successBg : lv.status === "mismatch" ? rgb(0.99, 0.91, 0.91) : COLOR.surface2;
    const bannerText =
      lv.status === "verified"
        ? `Live-verified against the Algorand blockchain -- this certificate's hash matches what was anchored on-chain at generation time (confirmed round ${lv.confirmedRound ?? "\u2014"}). Checked ${new Date(lv.checkedAt).toLocaleString()}.`
        : lv.status === "mismatch"
        ? `TAMPER DETECTED -- do not rely on this certificate. ${lv.reason || "The stored hash does not match what was anchored on-chain."} Contact the issuer directly.`
        : `Could not reach the Algorand indexer to live-verify this certificate right now. ${lv.reason || ""} This does not mean the certificate is invalid -- try the QR code below or check the anchor transaction manually.`;
    const bannerTextColor = lv.status === "mismatch" ? rgb(0.71, 0.14, 0.09) : lv.status === "verified" ? COLOR.successText : COLOR.textSecondary;
    const lines = wrapText(bannerText, regular, 9, contentWidth - 24);
    const boxH = lines.length * 12 + 14;
    page.drawRectangle({ x: MARGIN, y: y - boxH, width: contentWidth, height: boxH, color: bannerColor });
    lines.forEach((line, i) => {
      drawText(line, { x: MARGIN + 12, y: y - 15 - i * 12, size: 9, font: i === 0 ? bold : regular, color: bannerTextColor });
    });
    y -= boxH + 16;
  }

  // SECURITY FIX (post-audit): mirrors the rowIntegrity badge/banner added
  // to certificate-html.js -- the on-chain banner above only ever confirms
  // the certificate's OWN stored hash against the anchor; it says nothing
  // about whether the rows printed below still match the leaf hashes
  // frozen for them at generation time (routes/certificates.js's
  // verifyRowIntegrity(), now run automatically for every /pdf request).
  // ri is null for legacy certificates with no per-row hashes to recompute
  // against, so nothing renders here for those -- same as before this fix.
  const ri = vm.rowIntegrity;
  if (ri) {
    const riColor = ri.ok ? COLOR.successBg : rgb(0.99, 0.91, 0.91);
    const riText = ri.ok
      ? `Row-level check: all ${ri.checked} sampled transaction${ri.checked === 1 ? "" : "s"} below re-hash to their frozen leaf hash.`
      : `ROW DATA TAMPERED -- ${ri.mismatchCount} of ${ri.checked} sampled transaction${ri.checked === 1 ? "" : "s"} below do not re-hash to the value frozen at generation time. Affected rows are marked in the ledger.`;
    const riTextColor = ri.ok ? COLOR.successText : rgb(0.71, 0.14, 0.09);
    const riLines = wrapText(riText, regular, 9, contentWidth - 24);
    const riBoxH = riLines.length * 12 + 14;
    page.drawRectangle({ x: MARGIN, y: y - riBoxH, width: contentWidth, height: riBoxH, color: riColor });
    riLines.forEach((line, i) => {
      drawText(line, { x: MARGIN + 12, y: y - 15 - i * 12, size: 9, font: i === 0 ? bold : regular, color: riTextColor });
    });
    y -= riBoxH + 16;
  }

  hr(0, 18);

  // ---- Stat tiles ----
  // `asset` on POST /log is caller-supplied, free text (see
  // routes/log.js) -- nothing stops a service from logging payments under
  // many distinct asset strings, and vm.assetTotals has one entry per
  // distinct asset seen. Without a cap, a certificate covering enough
  // distinct assets would shrink tileW toward (and potentially past) zero
  // as `stats.length` grew, since tileW is contentWidth divided across
  // however many tiles exist -- garbling or erroring this row's layout.
  //
  // BUG FIX (post-audit): this used to cap locally with its own
  // first-appearance-order slice, independent of certificate-html.js
  // (which had no cap at all) -- so the identical certificate could show
  // a different number, and a different set, of asset tiles depending on
  // which format rendered it. Now uses the shared buildAssetTiles() from
  // certificate-view.js, over the same sorted (descending by total)
  // vm.assetTotals both renderers receive, so whichever assets get folded
  // into "+N more" are the smallest ones, consistently, in both formats.
  const assetStats = buildAssetTiles(vm.assetTotals);
  const stats = [
    { label: "Transactions", value: String(vm.transactionCount) },
    { label: "Attribution verified", value: vm.attributionRate == null ? "\u2014" : `${vm.attributionRate}%` },
    ...assetStats,
    { label: "Unique payers", value: String(vm.uniquePayers) },
  ];
  const tileGap = 10;
  const tileW = (contentWidth - tileGap * (stats.length - 1)) / stats.length;
  const tileH = 46;
  stats.forEach((s, i) => {
    const x = MARGIN + i * (tileW + tileGap);
    page.drawRectangle({ x, y: y - tileH, width: tileW, height: tileH, color: COLOR.surface2 });
    drawText(s.label, { x: x + 8, y: y - 16, size: 7.5, font: regular, color: COLOR.textSecondary });
    drawText(s.value, { x: x + 8, y: y - 34, size: 13, font: bold, color: COLOR.text });
  });
  y -= tileH;
  hr(18, 16);

  // ---- Ledger ----
  text(
    `TRANSACTION LEDGER${vm.isSamplePartial ? `  \u2014  showing ${vm.sampleTransactions.length} of ${vm.transactionCount}` : ""}`,
    { size: 10, font: bold, color: COLOR.textSecondary }
  );
  y -= 16;

  if (vm.transactionCount === 0) {
    text("No transactions were logged for this service in this date range.", { size: 9.5, color: COLOR.textMuted });
    y -= 16;
  } else {
    const cols = [
      { label: "Logged", w: 90 },
      { label: "Payer", w: 90 },
      { label: "Amount", w: 90 },
      { label: "Algorand Txn", w: 140 },
      { label: "Attribution", w: contentWidth - 90 - 90 - 90 - 140 },
    ];
    function ledgerHeader() {
      let x = MARGIN;
      for (const c of cols) {
        drawText(c.label, { x, y, size: 8, font: regular, color: COLOR.textMuted });
        x += c.w;
      }
      y -= 6;
      page.drawLine({ start: { x: MARGIN, y }, end: { x: MARGIN + contentWidth, y }, thickness: 0.75, color: COLOR.border });
      y -= 14;
    }
    ledgerHeader();
    for (const t of vm.sampleTransactions) {
      newPageIfNeeded(20);
      if (y === PAGE_SIZE[1] - MARGIN) ledgerHeader(); // just paginated, redraw header
      let x = MARGIN;
      const loggedShort = t.loggedAt ? t.loggedAt.slice(5, 16) : "\u2014";
      // rowIntegrityOk is attached by verifyRowIntegrity() in
      // routes/certificates.js -- undefined for legacy certificates, which
      // have nothing to mark here (same as before this fix).
      const tampered = t.rowIntegrityOk === false;
      const cells = [
        loggedShort,
        truncMid(t.payerAddress, 6, 4),
        `${t.amount ?? "\u2014"} ${t.asset ?? ""}`.trim(),
        truncMid(t.txId, 8, 6),
        (t.attribution === "registered" ? "Registered" : "Unverified") + (tampered ? "  \u26a0 hash mismatch" : ""),
      ];
      if (tampered) {
        page.drawRectangle({ x: MARGIN, y: y - 3, width: contentWidth, height: 15, color: rgb(0.99, 0.91, 0.91) });
      }
      cells.forEach((cell, i) => {
        const isMono = i === 1 || i === 3;
        const color = i === 4 ? (tampered ? rgb(0.71, 0.14, 0.09) : t.attribution === "registered" ? COLOR.successText : COLOR.warningText) : COLOR.text;
        drawText(cell, { x, y, size: 8.5, font: isMono ? mono : regular, color });
        x += cols[i].w;
      });
      y -= 6;
      page.drawLine({ start: { x: MARGIN, y }, end: { x: MARGIN + contentWidth, y }, thickness: 0.5, color: COLOR.border });
      y -= 13;
    }
    if (vm.isSamplePartial) {
      text("Showing the earliest, latest, and all flagged transactions. Full ledger in the CSV export.", {
        size: 8, color: COLOR.textMuted,
      });
      y -= 16;
    }
  }

  // ---- Exceptions ----
  newPageIfNeeded(50);
  if (vm.flaggedCount > 0) {
    const msg = `${vm.flaggedCount} of ${vm.transactionCount} logged transaction${vm.flaggedCount === 1 ? "" : "s"} ${vm.flaggedCount === 1 ? "has" : "have"} unverified service attribution -- the payment itself was independently confirmed against the Algorand indexer before logging, but the receiving service name was not cryptographically proven to belong to a registered owner at the time.`;
    const lines = wrapText(msg, regular, 9, contentWidth - 24);
    const boxH = lines.length * 12 + 16;
    page.drawRectangle({ x: MARGIN, y: y - boxH, width: contentWidth, height: boxH, color: COLOR.warningBg });
    lines.forEach((line, i) => {
      drawText(line, { x: MARGIN + 12, y: y - 16 - i * 12, size: 9, font: regular, color: COLOR.warningText });
    });
    y -= boxH + 16;
  } else if (vm.transactionCount > 0) {
    const msg = `All ${vm.transactionCount} logged transactions have verified, registered service attribution.`;
    page.drawRectangle({ x: MARGIN, y: y - 26, width: contentWidth, height: 26, color: COLOR.successBg });
    drawText(msg, { x: MARGIN + 12, y: y - 16, size: 9, font: regular, color: COLOR.successText });
    y -= 42;
  }

  // ---- Integrity proof ----
  newPageIfNeeded(120);
  text("INTEGRITY PROOF", { size: 10, font: bold, color: COLOR.textSecondary });
  y -= 18;

  function proofBlock(label, value) {
    newPageIfNeeded(30);
    text(label, { size: 8.5, color: COLOR.textMuted });
    y -= 12;
    const lines = wrapText(value, mono, 9, contentWidth);
    for (const line of lines) {
      newPageIfNeeded(12);
      text(line, { size: 9, font: mono, color: COLOR.text });
      y -= 12;
    }
    y -= 6;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: MARGIN + contentWidth, y }, thickness: 0.5, color: COLOR.border });
    y -= 14;
  }
  proofBlock("Report hash (SHA-256)", vm.hash);
  if (vm.merkleRoot) {
    proofBlock(`Merkle root (${vm.transactionCount.toLocaleString()} transactions, each independently provable)`, vm.merkleRoot);
  }
  proofBlock("Anchored at Algorand txn", vm.anchorTxId);
  proofBlock("Network", vm.networkLabel);
  proofBlock("Verify on-chain", vm.anchorExplorerUrl);

  // ---- Scan-to-verify QR code ----
  // Points at the live browser verify page (public/verify.html), which
  // recomputes everything client-side rather than trusting this PDF or the
  // server that generated it. A printed/downloaded PDF has no working
  // links once it's off-screen -- the QR code is what makes "scan straight
  // into a live check" possible from a physical copy.
  const qrTargetUrl = vm.liveVerifyUrlAbsolute || vm.liveVerifyUrl;
  if (qrTargetUrl) {
    try {
      const qrPngBytes = await QRCode.toBuffer(qrTargetUrl, { type: "png", margin: 1, width: 240 });
      const qrImage = await doc.embedPng(qrPngBytes);
      const qrSize = 70;
      newPageIfNeeded(qrSize + 20);
      page.drawImage(qrImage, { x: MARGIN, y: y - qrSize, width: qrSize, height: qrSize });
      const textX = MARGIN + qrSize + 14;
      drawText("SCAN TO VERIFY LIVE", { x: textX, y: y - 16, size: 9, font: bold, color: COLOR.text });
      const urlLines = wrapText(qrTargetUrl, regular, 8, contentWidth - qrSize - 14);
      urlLines.slice(0, 2).forEach((line, i) => {
        drawText(line, { x: textX, y: y - 30 - i * 11, size: 8, font: regular, color: COLOR.textSecondary });
      });
      y -= qrSize + 16;
      hr(0, 14);
    } catch {
      // QR generation is a nice-to-have, not load-bearing -- if it fails
      // for any reason, the raw URL in the footer note below is still
      // enough to reach the verify page.
    }
  }

  // ---- Footer note ----
  y -= 8;
  const footer = wrapText(
    vm.isLegacy
      ? "This certificate was generated before per-transaction Merkle proofs existed. Its hash still covers the " +
        "full transaction data, but individual rows cannot be verified in isolation -- checking it requires the " +
        "complete original report."
      : "This certificate's hash commits to every individual transaction via a Merkle tree -- each transaction can " +
        "be independently verified against the anchored root without needing the rest of the ledger (see the CSV " +
        "export for per-row proofs). The hash is permanently anchored in an Algorand transaction's note field. " +
        `Visit ${qrTargetUrl || vm.liveVerifyUrl || "the certificate's verify page"} to have your own browser ` +
        "recompute everything and check it against what's on-chain -- the check does not rely on trusting the " +
        "issuing server. All logged payments were independently confirmed against the Algorand indexer before " +
        "being recorded; none shown here were self-reported without verification.",
    regular,
    8,
    contentWidth
  );
  newPageIfNeeded(footer.length * 11);
  footer.forEach((line, i) => {
    drawText(line, { x: MARGIN, y: y - i * 11, size: 8, font: regular, color: COLOR.textMuted });
  });

  return Buffer.from(await doc.save());
}
