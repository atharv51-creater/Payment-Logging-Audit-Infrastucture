// src/verify-tx.js
//
// Confirms a claimed Algorand transaction actually happened, instead of
// trusting whatever a caller tells /log. Queries a public indexer -- no
// wallet, no signing, just a read-only lookup by transaction ID.
//
// Network-aware: checks the testnet indexer for testnet claims and the
// mainnet indexer for mainnet claims (see networks.js). Defaults to testnet
// if no network is specified, matching this project's original behavior.
//
// Uses Node's built-in fetch (Node 18+, and this project already requires
// Node 22.5+ for node:sqlite) -- no extra dependency to install.
//
// SECURITY FIXES (post-audit, both enforced here so every caller of this
// function gets them for free -- routes/log.js and the auto-log middleware
// alike):
//
// 1. `pay_to_address` is now REQUIRED. It used to be optional, which meant
//    a caller could log ANY real on-chain transaction -- to anyone, for
//    anything -- as "proof of payment" to a service, since only sender and
//    amount were checked. Requiring and verifying the receiver closes that.
//
// 2. For ASA transfers (axfer -- this is how USDC moves), we now check that
//    the transferred asset is actually the expected USDC asset ID for that
//    network. Before this, a caller could pay with a worthless or
//    self-minted look-alike token sharing the claimed numeric amount, and
//    it would verify as if real USDC had settled.
//
// 3. Native ALGO transfers (tx-type "pay") are no longer accepted as proof
//    of payment. This system is exclusively USDC-priced -- every real
//    settlement flows through as an axfer of the configured USDC asset --
//    and fix #2 above only ever guarded the axfer branch. The "pay" branch
//    had no equivalent check: it verified receiver and amount and returned
//    verified: true regardless of what currency was actually sent. That's
//    the same class of bug as #2, just reachable via a different
//    transaction type -- a caller could send cheap native ALGO instead of
//    USDC and have it logged as if real USDC had settled. If this system
//    ever needs to legitimately accept native ALGO as payment, that should
//    be an explicit, opt-in decision (e.g. a per-claim expected-currency
//    field), not a silent default.

import { networkConfigFor } from "./networks.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {object} claim
 * @param {string} claim.tx_id            - the transaction ID being claimed
 * @param {string} [claim.payer_address]  - expected sender, if you want to check it
 * @param {string} claim.pay_to_address   - expected receiver (REQUIRED -- see security note above)
 * @param {string|number} [claim.amount]  - expected amount in base units (USDC has 6 decimals)
 * @param {string} [claim.network]        - "algorand-testnet" / "algorand-mainnet" / "testnet" / "mainnet" -- defaults to testnet
 * @returns {Promise<{ verified: boolean, reason?: string, onChain?: object }>}
 */
export async function verifyTxOnChain(claim) {
  const { tx_id, payer_address, pay_to_address, amount, network } = claim;

  if (!tx_id) {
    return { verified: false, reason: "No tx_id provided" };
  }

  if (!pay_to_address) {
    return {
      verified: false,
      reason:
        "No pay_to_address provided -- the receiver must be specified and verified " +
        "on-chain, otherwise any real transaction (to anyone, for anything) could be " +
        "logged as proof of payment to this service.",
    };
  }

  const netConfig = networkConfigFor(network);

  let res;
  try {
    res = await fetch(`${netConfig.indexerUrl}/v2/transactions/${tx_id}`);
  } catch (err) {
    return { verified: false, reason: `Could not reach Algorand indexer: ${err.message}` };
  }

  if (res.status === 400) {
    return {
      verified: false,
      reason: "Indexer rejected the request — the tx_id doesn't look like a valid Algorand transaction ID",
    };
  }
  if (res.status === 404) {
    return {
      verified: false,
      reason: `Transaction not found on Algorand ${netConfig.label} (not indexed yet, wrong tx_id, wrong network, or it never actually settled)`,
    };
  }
  if (!res.ok) {
    return { verified: false, reason: `Indexer returned HTTP ${res.status}` };
  }

  const body = await res.json();
  const txn = body.transaction;
  if (!txn) {
    return { verified: false, reason: "Indexer response had no transaction data" };
  }

  if (!txn["confirmed-round"]) {
    return { verified: false, reason: "Transaction exists but is not yet confirmed on-chain" };
  }

  // Pull receiver/amount/asset from the right place depending on transaction
  // type. Only "axfer" (ASA transfer, i.e. USDC) is accepted as proof of
  // payment -- see SECURITY FIX 3 above for why "pay" (native ALGO) is
  // rejected outright rather than silently treated as equivalent to USDC.
  let onChainReceiver, onChainAmount, onChainAssetId;
  if (txn["tx-type"] === "axfer" && txn["asset-transfer-transaction"]) {
    const axfer = txn["asset-transfer-transaction"];
    onChainReceiver = axfer.receiver;
    onChainAmount = axfer.amount;
    onChainAssetId = axfer["asset-id"];

    // SECURITY FIX: confirm the asset actually transferred is the network's
    // real USDC ASA, not a worthless or look-alike token with a matching
    // amount value.
    if (String(onChainAssetId) !== String(netConfig.usdcAssetId)) {
      return {
        verified: false,
        reason:
          `Asset mismatch: transferred asset ID ${onChainAssetId} is not the expected ` +
          `USDC asset ID (${netConfig.usdcAssetId}) for Algorand ${netConfig.label}. ` +
          `This transaction did not actually pay in USDC.`,
      };
    }
  } else if (txn["tx-type"] === "pay") {
    // SECURITY FIX 3: native ALGO is not USDC. Reject outright instead of
    // falling through to the receiver/amount checks below, which would
    // otherwise verify this as legitimate proof of payment.
    return {
      verified: false,
      reason:
        "This is a native ALGO payment, not a USDC transfer (axfer). This system only " +
        "accepts USDC as proof of payment; a matching receiver and amount in ALGO does " +
        "not mean USDC was actually paid.",
    };
  } else {
    return { verified: false, reason: `Unsupported or missing transaction type: ${txn["tx-type"]}` };
  }

  const onChainSender = txn.sender;

  if (payer_address && onChainSender !== payer_address) {
    return {
      verified: false,
      reason: `Sender mismatch: claimed ${payer_address}, on-chain sender is ${onChainSender}`,
    };
  }

  // SECURITY FIX: pay_to_address is required (checked above), so this check
  // is no longer conditional -- every verification confirms the receiver.
  if (onChainReceiver !== pay_to_address) {
    return {
      verified: false,
      reason: `Receiver mismatch: claimed ${pay_to_address}, on-chain receiver is ${onChainReceiver}`,
    };
  }

  if (amount !== undefined && String(onChainAmount) !== String(amount)) {
    return {
      verified: false,
      reason: `Amount mismatch: claimed ${amount}, on-chain amount is ${onChainAmount}`,
    };
  }

  return {
    verified: true,
    onChain: {
      network: netConfig.label,
      sender: onChainSender,
      receiver: onChainReceiver,
      amount: onChainAmount,
      assetId: onChainAssetId ?? null,
      confirmedRound: txn["confirmed-round"],
      roundTime: txn["round-time"],
    },
  };
}

// BUG FIX: previously only src/middleware/auto-log-settlement.js retried a
// "not indexed yet" result -- POST /log (routes/log.js) called
// verifyTxOnChain() once and gave up, on the assumption that by the time a
// caller reports a payment "after the fact" enough time had already passed
// for the indexer to have caught up. That assumption doesn't hold when a
// caller logs a payment immediately after settling it (e.g. reporting a
// payment right after paying for one of ITS OWN routes) -- a genuinely real,
// fully-valid transaction can still lose the race against Algonode's public
// indexer and come back 404, get permanently recorded as a rejected/fraud
// attempt, even though it would have verified fine a few seconds later.
//
// Moved here (rather than staying local to auto-log-settlement.js) so both
// callers share one implementation instead of two copies that could drift.
//
// Only retries reasons that look transient ("not indexed yet" / "not yet
// confirmed") -- see the exact reason strings verifyTxOnChain() returns
// above. A genuine mismatch (wrong sender, wrong amount, wrong asset, wrong
// receiver, bad tx_id) will never become true no matter how long we wait,
// so those return immediately on the first attempt instead of stalling the
// caller for no reason.
//
// @param {object} claim - same shape as verifyTxOnChain's claim
// @param {object} [options]
// @param {number} [options.attempts=5]
// @param {number} [options.delayMs=3000]
// @param {(attempt: number, maxAttempts: number, reason: string) => void} [options.onRetry] -
//   optional callback fired before each retry sleep, e.g. for caller-specific logging.
export async function verifyTxOnChainWithRetry(claim, { attempts = 5, delayMs = 3000, onRetry } = {}) {
  let result;
  for (let i = 0; i < attempts; i++) {
    result = await verifyTxOnChain(claim);
    if (result.verified) return result;

    const looksTransient =
      result.reason?.includes("not found") || result.reason?.includes("not yet confirmed");
    if (!looksTransient) return result; // real mismatch -- stop immediately

    if (i < attempts - 1) {
      onRetry?.(i + 1, attempts, result.reason);
      await sleep(delayMs);
    }
  }
  return result;
}
