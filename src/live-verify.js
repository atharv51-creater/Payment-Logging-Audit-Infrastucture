// src/live-verify.js
//
// Automatic, server-side version of the check public/verify.js already does
// client-side -- except that one only runs if a viewer clicks through to
// verify.html. This runs on every /view, /pdf, and JSON request so the
// on-chain check is baked into the certificate itself, not an opt-in extra
// step.
//
// What this catches: someone with direct DB access editing a certificate's
// stored hash/merkle_root/report_json AFTER generation, consistently across
// every table, so every in-app check agrees with itself. The one thing they
// can't rewrite is the anchor transaction already mined on-chain -- this
// module is what actually looks at that instead of trusting the DB.
//
// What this does NOT catch: someone editing payment_logs / running a fresh,
// self-consistent certificate generation over fabricated transactions (a
// brand new anchor for fake data is still a REAL anchor for whatever was
// fed in) -- see the README section on defense-in-depth for why that gap
// has to be closed by restricting who/what can write to payment_logs, not
// by this check.

import { networkConfigFor, resolveNetworkKey, payToAddressFor } from "./networks.js";

const ANCHOR_NOTE_PREFIX = "auditpay-audit-certificate-hash:";

// Once a (certificateId, hash, anchorTxId) triple is checked and comes back
// "verified" or "mismatch", that answer can never change -- Algorand
// transactions don't un-confirm and note fields don't change after the
// fact. So we cache definitive results forever (well, until evicted) and
// only ever hit the indexer again if the STORED hash itself changes, which
// changes the cache key -- that's not a caching bug, that's the tamper
// re-check working as intended. Only "unknown" (indexer unreachable, not
// yet confirmed) is left uncached, so a transient blip doesn't get stuck
// showing a false alarm forever.
const CACHE_MAX = 1000;
const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit); // LRU touch
  }
  return hit;
}
function cacheSet(key, value) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, value);
}

/**
 * @param {object} params
 * @param {string} params.certificateId
 * @param {string} params.anchorTxId
 * @param {string} params.network
 * @param {string} params.expectedHash - the hash currently stored for this certificate
 * @returns {Promise<{status: "verified"|"mismatch"|"unknown", reason?: string, confirmedRound?: number, checkedAt: string}>}
 */
export async function verifyAnchorOnChain({ certificateId, anchorTxId, network, expectedHash }) {
  const cacheKey = `${certificateId}:${expectedHash}:${anchorTxId}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const netConfig = networkConfigFor(network);
  const checkedAt = new Date().toISOString();
  let result;

  try {
    const res = await fetch(`${netConfig.indexerUrl}/v2/transactions/${anchorTxId}`);
    if (!res.ok) {
      result = { status: "unknown", reason: `Indexer returned HTTP ${res.status} looking up the anchor transaction`, checkedAt };
    } else {
      const body = await res.json();
      const txn = body.transaction;
      if (!txn || !txn["confirmed-round"]) {
        result = { status: "unknown", reason: "Anchor transaction not found or not yet confirmed on-chain", checkedAt };
      } else {
        const noteText = txn.note ? Buffer.from(txn.note, "base64").toString("utf8") : "";
        const onChainHash = noteText.startsWith(ANCHOR_NOTE_PREFIX) ? noteText.slice(ANCHOR_NOTE_PREFIX.length) : null;

        // SECURITY FIX (post-audit): this used to ONLY check the note
        // field's content -- it never confirmed the transaction was
        // actually SENT by this server's own known anchor wallet
        // (anchor.js signs every anchor with RESOURCE_SERVER_ALGORAND_
        // ADDRESS[_MAINNET], the same address payToAddressFor() below
        // resolves). Any transaction from ANY wallet, with a note field
        // shaped like "auditpay-audit-certificate-hash:<hash>", would
        // previously pass this check as long as <hash> matched. That's a
        // weaker guarantee than "verified" implies: it only proved the
        // hash was written somewhere on-chain, not that it was written by
        // the server that issued this certificate. Checking the sender
        // closes that gap -- someone would need to actually control this
        // server's private key (see anchor.js) to produce a transaction
        // that passes both checks, not just craft an arbitrary note.
        const expectedAnchorAddress = payToAddressFor(resolveNetworkKey(network));
        const senderMatches = !expectedAnchorAddress || txn.sender === expectedAnchorAddress;

        if (!onChainHash) {
          result = {
            status: "mismatch",
            reason: "Anchor transaction's note field did not contain a recognizable certificate hash",
            confirmedRound: txn["confirmed-round"],
            checkedAt,
          };
        } else if (onChainHash !== expectedHash) {
          result = {
            status: "mismatch",
            reason: "This certificate's stored hash does not match what was anchored on-chain at generation time.",
            onChainHash,
            expectedHash,
            confirmedRound: txn["confirmed-round"],
            checkedAt,
          };
        } else if (!senderMatches) {
          result = {
            status: "mismatch",
            reason:
              "The anchor transaction's hash matches, but it was NOT sent from this server's known anchor " +
              "wallet -- it can't be trusted as this certificate's genuine anchor.",
            onChainSender: txn.sender,
            expectedSender: expectedAnchorAddress,
            confirmedRound: txn["confirmed-round"],
            checkedAt,
          };
        } else {
          result = { status: "verified", confirmedRound: txn["confirmed-round"], checkedAt };
        }
      }
    }
  } catch (err) {
    result = { status: "unknown", reason: `Could not reach Algorand indexer: ${err.message}`, checkedAt };
  }

  if (result.status !== "unknown") cacheSet(cacheKey, result);
  return result;
}
