// src/certificate-view.js
//
// Shared formatting logic for turning a certificate (metadata + an
// already-selected sample of transactions, each carrying its own Merkle
// proof) into a "view model" that the HTML, CSV, and PDF renderers all
// build from. This keeps the three output formats honest about being three
// views of the SAME underlying data -- none of them re-derives numbers
// independently, so they can't quietly drift out of sync with each other
// or with what's actually anchored on-chain.
//
// Deliberately does NOT know about the database or about Merkle proofs --
// routes/certificates.js already picked the sample and attached proofs
// before calling this. This file's only job is formatting: dates, amounts,
// truncated addresses, stat tiles. It also does NOT compute aggregate stats
// (totals, unique payers, flagged count) from the transactions it's handed
// -- those are computed ONCE at certificate-generation time (when every
// transaction is briefly in memory anyway for hashing) and stored in the
// small metadata object, specifically so this file never needs the full
// transaction list just to report a total.

import { resolveNetworkKey } from "./networks.js";

const KNOWN_DECIMALS = { USDC: 6 };

// BUG FIX (post-audit): `asset` is caller-supplied free text with no
// case/format normalization (see routes/log.js) -- "usdc", "Usdc", or
// " USDC" all used to miss this exact-match lookup and silently fall back
// to printing the raw, unscaled base-unit integer (e.g. "500000 usdc"
// instead of "0.50 USDC") with nothing indicating anything was off. The
// lookup key is now trimmed/uppercased before comparing against
// KNOWN_DECIMALS; the label printed alongside the number still uses the
// asset string exactly as given, so a service that logged "Usdc" still
// sees "Usdc" -- just correctly scaled.
export function formatAmount(amount, asset) {
  const key = typeof asset === "string" ? asset.trim().toUpperCase() : asset;
  const decimals = KNOWN_DECIMALS[key];
  if (decimals == null) return `${amount} ${asset}`;

  // BUG FIX (post-audit): this used to compute `Number(amount) / 10 **
  // decimals` -- `amount` is an arbitrary-precision integer (base units),
  // but JS `Number` only carries 53 bits of integer precision. Past 2^53
  // base units (~9,007 USDC at 6 decimals -- an unremarkable total to
  // accumulate across many transactions, see the totalsByAsset fix in
  // routes/certificates.js) that silently rounds, so two certificates
  // covering genuinely different totals could render the identical
  // "Settled" figure. Doing the scaling with BigInt keeps every digit of
  // the integer intact all the way through; Number/toLocaleString only
  // ever sees the already-divided, small whole-number part, purely for
  // comma-grouping -- never the full-size integer itself.
  try {
    const raw = String(amount).trim();
    const negative = raw.startsWith("-");
    const magnitude = BigInt(negative ? raw.slice(1) || "0" : raw || "0");
    const divisor = 10n ** BigInt(decimals);
    const whole = magnitude / divisor;
    const fractionDigits = (magnitude % divisor).toString().padStart(decimals, "0");

    // Trim trailing zeros in the fraction but never below 2 digits --
    // matches the previous toLocaleString(minimumFractionDigits: 2,
    // maximumFractionDigits: decimals) behavior exactly, just computed
    // from the exact string digits instead of a possibly-imprecise float.
    let end = fractionDigits.length;
    while (end > 2 && fractionDigits[end - 1] === "0") end--;
    const fraction = fractionDigits.slice(0, end);

    const isZero = whole === 0n && !/[1-9]/.test(fraction);
    const sign = negative && !isZero ? "-" : "";
    return `${sign}${whole.toLocaleString()}${fraction ? "." + fraction : ""} ${asset}`;
  } catch {
    // Defensive fallback for a non-integer `amount` (shouldn't happen --
    // every value that reaches here originated as an on-chain transfer
    // amount, always a non-negative integer) -- keeps a malformed value
    // from taking down certificate rendering entirely.
    const n = Number(amount) / 10 ** decimals;
    return `${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: decimals })} ${asset}`;
  }
}

function toBigIntSafe(value) {
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

// BUG FIX (post-audit): `asset` on POST /log is caller-supplied free text
// (see routes/log.js) -- nothing stops a service from logging payments
// under many distinct asset strings, so a certificate's per-asset totals
// list can have arbitrarily many entries. Two problems stacked on top of
// that: certificate-pdf.js capped the tile row at MAX_ASSET_TILES (so a
// wide row of tiles doesn't shrink toward, or past, zero width) while
// certificate-html.js rendered every entry uncapped -- so the identical
// certificate could show a different NUMBER of asset tiles depending on
// which format rendered it. And because the list was in first-appearance
// order rather than sorted, whichever asset(s) the PDF folded into "+N
// more" was arbitrary rather than "the smallest ones" -- so the PDF and
// HTML views of the identical certificate could end up highlighting
// different assets, not just a different count of them.
//
// MAX_ASSET_TILES and buildAssetTiles() below are now the ONE place this
// cap is defined, imported by both certificate-html.js and
// certificate-pdf.js, and always applied over the sorted (descending by
// total) list built in buildCertificateViewModel -- so both renderers
// show the same top assets in the same order, and fold the same
// (smallest) tail into an identically-worded "+N more" tile.
export const MAX_ASSET_TILES = 4;

export function buildAssetTiles(assetTotals, maxTiles = MAX_ASSET_TILES) {
  const tiles = assetTotals
    .slice(0, maxTiles)
    .map((a) => ({ label: `Settled (${a.asset})`, value: a.formatted }));
  if (assetTotals.length > maxTiles) {
    tiles.push({ label: "Other assets", value: `+${assetTotals.length - maxTiles} more` });
  }
  return tiles;
}

export function truncateMiddle(str, head = 6, tail = 6) {
  if (!str || str.length <= head + tail + 1) return str || "";
  return `${str.slice(0, head)}\u2026${str.slice(-tail)}`;
}

export function formatDate(iso) {
  if (!iso) return "\u2014";
  const normalized = iso.includes(" ") && !iso.includes("T") ? `${iso.replace(" ", "T")}Z` : iso;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// `cert` fields used here:
//   certificateId, serviceName, dateFrom, dateTo, generatedAt, network,
//   hash, merkleRoot, anchorTxId, anchorExplorerUrl, transactionCount,
//   report (the small metadata object -- totalsByAsset, flaggedCount,
//   uniquePayerCount), sampleTransactions (pre-selected, each with
//   leafIndex/leafHash/proof already attached), isSamplePartial, isLegacy,
//   liveVerifyUrl.
export function buildCertificateViewModel(cert) {
  const report = cert.report || {};
  const sampleTransactions = cert.sampleTransactions || [];
  const transactionCount = cert.transactionCount ?? report.transactionCount ?? 0;

  // Sorted descending by size (see the BUG FIX comment on buildAssetTiles
  // above) -- BigInt comparison, not string/Number comparison, since
  // `total` is an exact base-unit integer string that can exceed
  // Number's safe integer range (see the totalsByAsset fix in
  // routes/certificates.js).
  const assetTotals = Object.entries(report.totalsByAsset || {})
    .map(([asset, total]) => ({
      asset,
      total,
      formatted: formatAmount(total, asset),
    }))
    .sort((a, b) => {
      const diff = toBigIntSafe(b.total) - toBigIntSafe(a.total);
      if (diff > 0n) return 1;
      if (diff < 0n) return -1;
      return a.asset.localeCompare(b.asset);
    });

  const flaggedCount = report.flaggedCount || 0;
  // BUG FIX (post-audit): report.uniquePayerCount only exists for
  // current-format certificates (computed once at generation time -- see
  // routes/certificates.js). For LEGACY certificates it's absent, so this
  // used to fall back to counting unique payers out of `sampleTransactions`
  // -- but routes/certificates.js's /view and /pdf handlers only ever pass
  // that function a 20-row slice of a legacy certificate's transactions
  // (for display purposes), so any legacy certificate with more than 20
  // rows had its "unique payers" stat undercounted. report.transactions,
  // when present, is the FULL legacy blob (see the isLegacy branch in
  // routes/certificates.js) -- falling back to that instead means the
  // count no longer depends on how many rows happened to get sampled for
  // display, so it's now correct on the HTML/PDF views too, not just CSV
  // (which already passed the full legacy array through as
  // sampleTransactions and so never hit this bug).
  const uniquePayers =
    report.uniquePayerCount ?? new Set((report.transactions || sampleTransactions).map((t) => t.payerAddress)).size;
  const registeredCount = transactionCount - flaggedCount;
  const attributionRate =
    transactionCount > 0 ? Math.round((registeredCount / transactionCount) * 1000) / 10 : null;

  return {
    certificateId: cert.certificateId,
    serviceName: cert.serviceName,
    dateFrom: cert.dateFrom,
    dateTo: cert.dateTo,
    dateRangeLabel:
      cert.dateFrom || cert.dateTo ? `${cert.dateFrom || "the beginning"} \u2013 ${cert.dateTo || "present"}` : "All time",
    generatedAt: cert.generatedAt,
    generatedAtLabel: formatDate(cert.generatedAt),
    network: cert.network,
    // Goes through resolveNetworkKey() (the single source of truth in
    // networks.js) instead of comparing cert.network to "algorand-mainnet"
    // by hand -- that direct comparison happened to always be correct
    // given how anchor.js currently stores this field, but silently fell
    // back to "testnet" for any other valid representation (a raw CAIP-2
    // id, "mainnet" shorthand, etc). Routing through the shared resolver
    // means this can't drift out of sync with every other network check
    // in the app if the stored format ever changes.
    networkLabel: resolveNetworkKey(cert.network) === "mainnet" ? "Algorand mainnet" : "Algorand testnet",
    hash: cert.hash,
    merkleRoot: cert.merkleRoot || null,
    merkleRootShort: cert.merkleRoot ? truncateMiddle(cert.merkleRoot, 10, 10) : null,
    anchorTxId: cert.anchorTxId,
    anchorTxIdShort: truncateMiddle(cert.anchorTxId, 6, 6),
    anchorExplorerUrl: cert.anchorExplorerUrl,
    transactionCount,
    uniquePayers,
    flaggedCount,
    attributionRate,
    assetTotals,
    sampleTransactions,
    isSamplePartial: Boolean(cert.isSamplePartial),
    isLegacy: Boolean(cert.isLegacy),
    liveVerify: cert.liveVerify || { status: "unknown", reason: "Not checked" },
    // Per-row leaf-hash recompute (src/routes/certificates.js's
    // verifyRowIntegrity()), run automatically on every /view, /pdf, and
    // JSON response now -- null only for legacy certificates that have no
    // per-row leaf hashes to recompute against. This is what actually
    // catches a displayed field (amount, payer, etc.) drifting from its
    // frozen leaf hash; liveVerify above only ever checks the certificate's
    // OWN stored hash against the chain, not the individual rows.
    rowIntegrity: cert.rowIntegrity || null,
    verifyApiUrl: `/certificates/${cert.certificateId}`,
    liveVerifyUrl: cert.liveVerifyUrl || `/verify.html?id=${cert.certificateId}`,
    liveVerifyUrlAbsolute: cert.liveVerifyUrlAbsolute || null,
  };
}
