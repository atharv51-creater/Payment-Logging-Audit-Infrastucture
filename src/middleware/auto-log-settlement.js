/// src/middleware/auto-log-settlement.js
//
// After someone pays one of YOUR x402-gated routes (e.g. /audit/certificate
// or POST /log), the payment middleware settles that payment and attaches
// a "payment-response" header to the outgoing response -- base64-encoded
// JSON describing what settled. This is the same header your test-client.js
// already decodes on the client side to show you the payment it just made.
//
// This middleware reads that header AFTER the response is sent, and if a
// payment really settled on this request, logs it automatically through the
// same verifyTxOnChain() check used by POST /log -- so your own paid
// endpoints become part of the audit trail without a manual /log call, and
// without weakening the "we don't trust unverified claims" guarantee.
//
// TIMING NOTE: we're checking the public indexer within milliseconds of the
// transaction being submitted. Indexers read from the chain slightly behind
// real-time, so an immediate lookup can come back "not found" even though
// the transaction is completely real and will show up moments later. We
// retry a few times with short delays to ride out that lag -- this only
// affects the auto-log path; POST /log (reporting a payment after the fact)
// doesn't need this since enough time has already passed by then.
//
// FIELD-NAME NOTE: the exact shape of the decoded settlement object wasn't
// fully documented for @x402-avm as of writing. This checks several likely
// field names/locations and, if it can't find a transaction id, logs the
// raw decoded payload to your console instead of failing silently -- so the
// mapping can be corrected in one line if needed.
//
// BUG FIX (post-audit): extractFields()'s guess for the amount field
// (`s.amount ?? s.value`) doesn't match this settlement payload's real
// shape, so `amount` was always coming back `undefined` here -- and every
// auto-logged record ended up with an empty top-level `amount` (visible via
// GET /audit/lookup or /audit/report), even though the real amount was
// sitting correctly in metadata.onChain.amount the whole time, because that
// value comes from verifyWithRetry()'s independent on-chain lookup, not
// from extractFields()'s guess. Since we already re-verify this transaction
// on-chain before logging it at all, we now store THAT verified amount as
// the source of truth for the top-level field too, instead of the
// unreliable extracted guess. This also means the stored amount is now
// exactly as trustworthy as verify-tx.js's checks -- it's not just cosmetic.
// A warning below will print the raw settlement payload whenever the guess
// still fails, so extractFields's field name can be corrected once the real
// shape is known -- but storage no longer depends on that guess being right.

import { insertVerifiedLog, getLogByTxId } from "../db.js";
import { verifyTxOnChainWithRetry } from "../verify-tx.js";
import { networkConfigFor, resolveNetworkKey, payToAddressFor } from "../networks.js";

// SUPPORTING FIX (needed because verify-tx.js now requires pay_to_address):
// for THIS server's own gated routes, the receiver is never actually
// ambiguous -- it's always this server's own configured address for
// whichever network the payment settled on. If the settlement payload's
// field-name guessing in extractFields() ever fails to find a receiver
// (the exact shape isn't fully documented upstream, see note below), fall
// back to the known configured address instead of silently dropping the
// log entry. payToAddressFor() (networks.js) is the same testnet/_MAINNET
// selection logic used everywhere else this now needs to happen -- no more
// re-reading these two env vars independently in three different files.

function decodeSettlement(res) {
  const raw = res.getHeader("payment-response") || res.getHeader("x-payment-response");
  if (!raw) return null;
  try {
    return JSON.parse(Buffer.from(String(raw), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

// Settlement payloads across x402 implementations commonly nest the useful
// fields under a `settlement` or `payload` key, or put them at the top
// level. Try the likely spots rather than assuming one exact shape.
function extractFields(settlement) {
  const s = settlement.settlement || settlement.payload || settlement;
  return {
    txId: s.transaction || s.txId || s.txHash || s.tx_id,
    payer: s.payer || s.from || s.sender,
    payTo: s.payTo || s.to || s.receiver,
    amount: s.amount ?? s.value,
    asset: s.asset ?? s.asset_id ?? s.assetId,
    network: s.network ?? settlement.network,
  };
}

// SUPPORTING FIX #2: infer the network from which of THIS SERVER's own two
// configured addresses actually received the payment, rather than relying
// only on the settlement payload's own `network` field -- extractFields()
// already has to guess at that field's name/location because the exact
// shape of @x402-avm's settlement object isn't fully documented (see the
// FIELD-NAME NOTE above), so there's no guarantee it's present at all.
// RESOURCE_SERVER_ALGORAND_ADDRESS and RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET
// are always distinct key material, so "which one got paid" is an
// unambiguous, independent signal that doesn't depend on that payload shape
// -- unlike the payload's `network` field, we don't have to guess whether
// this even exists.
function inferNetworkFromPayTo(payToAddress) {
  if (!payToAddress) return null;
  if (payToAddress === process.env.RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET) return "mainnet";
  if (payToAddress === process.env.RESOURCE_SERVER_ALGORAND_ADDRESS) return "testnet";
  return null; // doesn't match either configured address -- can't tell this way
}

export function autoLogSettlement(req, res, next) {
  res.on("finish", async () => {
    const settlement = decodeSettlement(res);
    if (!settlement) return; // no payment happened on this request

    const { txId, payer, payTo, amount, asset, network } = extractFields(settlement);

    if (!txId) {
      console.warn(
        "[auto-log] A payment-response header was present but no recognizable " +
        "transaction id was found. Raw decoded payload (use this to fix extractFields " +
        "in src/middleware/auto-log-settlement.js):",
        JSON.stringify(settlement)
      );
      return;
    }

    if (amount === undefined || amount === null) {
      console.warn(
        `[auto-log] Settlement for ${txId} had no recognizable amount field (extractFields ` +
        `guessed s.amount / s.value and found neither). Storage now falls back to the ` +
        `independently-verified on-chain amount, so this is non-blocking -- but the raw ` +
        `decoded payload below can be used to fix extractFields's amount mapping in ` +
        `src/middleware/auto-log-settlement.js:`,
        JSON.stringify(settlement)
      );
    }

    if (getLogByTxId.get(txId)) return; // already logged, nothing to do

    // Resolve the network ONCE, preferring the payTo-address signal (see
    // inferNetworkFromPayTo above) over the settlement payload's own,
    // possibly-missing `network` field -- then use this single resolved
    // value everywhere below instead of re-deriving it three separate times
    // from the raw field (which is how a missing payload field could
    // previously cause the fallback pay-to address, the on-chain
    // verification, and the stored record to each independently -- but
    // consistently -- default to testnet).
    const resolvedNetwork = inferNetworkFromPayTo(payTo) || network;
    if (!resolvedNetwork) {
      console.warn(
        `[auto-log] Could not determine the network for settlement ${txId} on ${req.originalUrl} -- ` +
        `the receiving address didn't match either configured RESOURCE_SERVER_ALGORAND_ADDRESS[_MAINNET] ` +
        `value, and the settlement payload had no usable network field either. Defaulting to testnet ` +
        `(see resolveNetworkKey in src/networks.js) -- if this was actually a mainnet payment, it will ` +
        `be logged under the wrong network. Investigate the raw settlement payload above.`
      );
    }
    const netKey = resolveNetworkKey(resolvedNetwork);

    // Fall back to this server's own configured address if the settlement
    // payload didn't yield a receiver -- see the fix note above.
    const fallbackPayTo = payToAddressFor(netKey);
    const payToAddress = payTo || fallbackPayTo;

    if (!payToAddress) {
      console.warn(
        `[auto-log] Settlement on ${req.originalUrl} has no receiver in the payload and no ` +
        `configured pay-to address for network "${netKey}" -- skipping auto-log for ${txId}.`
      );
      return;
    }

    const verification = await verifyTxOnChainWithRetry(
      {
        tx_id: txId,
        payer_address: payer,
        pay_to_address: payToAddress,
        amount,
        network: resolvedNetwork,
      },
      {
        onRetry: (attempt, maxAttempts, reason) =>
          console.log(`[auto-log] ${txId} not indexed yet (attempt ${attempt}/${maxAttempts}): ${reason}`),
      }
    );

    if (!verification.verified) {
      console.warn(`[auto-log] Settlement claimed on ${req.originalUrl} but indexer could not confirm ${txId}: ${verification.reason}`);
      return;
    }

    const netConfig = networkConfigFor(resolvedNetwork);
    try {
      insertVerifiedLog({
        tx_id: txId,
        service_name: `self:${req.path}`,
        payer_address: payer || "unknown",
        pay_to_address: payToAddress,
        // BUG FIX: use the independently-verified on-chain amount as the
        // source of truth, falling back to the extracted guess only if for
        // some reason verification didn't return one (shouldn't happen on
        // a successful verification, but keeps this defensive).
        amount: String(verification.onChain?.amount ?? amount ?? ""),
        asset: asset || "USDC",
        network: netConfig.label,
        // Real column now (see the `endpoint` migration in db.js), not just
        // buried in metadata.route -- same value, promoted so the
        // dashboard can group/filter on it directly. metadata.route is
        // left in place too so nothing that already reads it breaks.
        endpoint: req.originalUrl,
        metadata: JSON.stringify({
          source: "auto-logged-on-settlement",
          route: req.originalUrl,
          onChain: verification.onChain,
        }),
      }, verification);
      console.log(`[auto-log] Logged settled payment ${txId} for ${req.originalUrl}`);
    } catch (err) {
      console.error("[auto-log] Failed to store settlement:", err);
    }
  });

  next();
}
