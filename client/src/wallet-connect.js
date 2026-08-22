// client/src/wallet-connect.js
//
// Vanilla-JS counterpart to the old React dashboard's wallet manager, now
// archived at ../../_archive/frontend-react-legacy/frontend/src/wallet/walletManager.js.
// That file configured @txnlab/use-wallet-react for the React dashboard;
// this file talks to the same three underlying wallet SDKs directly
// (Pera/Defly/Lute), since public/*.html has no React. Same wallets, same
// "testnet unless told otherwise" default as the backend's networks.js.
//
// Exposes one small interface used by src/pages/login.js and
// src/pages/register.js:
//   connectWallet()               -> { walletId, address }
//   signSelfPayTxn(unsignedTxnB64) -> base64 signed txn, ready to POST
//   disconnectWallet()
//
// Each wallet SDK has a slightly different signing shape (Pera/Defly take
// txn objects + signer flags, Lute takes base64 txns directly) -- that
// mismatch is handled once here so the page scripts never see it.

import { PeraWalletConnect } from "@perawallet/connect";
import { DeflyWalletConnect } from "@blockshake/defly-connect";
import LuteConnect from "lute-connect";
import algosdk from "algosdk";

const STORAGE_KEY = "auditpay_wallet_id";
const NETWORK_STORAGE_KEY = "auditpay_network";

// Pera/Defly identify the network by Algorand's numeric chainId, not a
// string -- 416001 = MainNet, 416002 = TestNet (Algorand's registered
// CAIP-2-style chain IDs). Passing neither leaves the SDK on ITS OWN
// default, which is what silently pinned every connection to testnet
// before this fix, regardless of what the page wanted.
const CHAIN_ID = { mainnet: 416001, testnet: 416002 };

// Mutable, not `export const` like before -- previously this was frozen to
// "testnet" the moment the module loaded, with no way to change it short
// of a page reload with a global pre-set. setNetwork() below is now the
// only way network changes, and it's called from the toggle UI on
// login.html / register.html.
export let CURRENT_NETWORK = localStorage.getItem(NETWORK_STORAGE_KEY) || "testnet";

let pera = new PeraWalletConnect({ chainId: CHAIN_ID[CURRENT_NETWORK] });
let defly = new DeflyWalletConnect({ chainId: CHAIN_ID[CURRENT_NETWORK] });
const lute = new LuteConnect("AuditPay"); // Lute takes network per-connect() call, not at construction

let activeWalletId = localStorage.getItem(STORAGE_KEY) || null;
let activeAddress = null;

/**
 * Switches which network wallet connections use. Pera/Defly bake the
 * network into the connector at construction time, so switching means
 * discarding and recreating both -- safe to call any time BEFORE
 * connectWallet(); calling it after a wallet is already connected has no
 * effect on that existing session (the wallet app itself decides which
 * network a live session is on).
 */
export function setNetwork(network) {
  if (network !== "mainnet" && network !== "testnet") {
    throw new Error(`Unknown network: ${network}`);
  }
  if (network === CURRENT_NETWORK) return;
  CURRENT_NETWORK = network;
  localStorage.setItem(NETWORK_STORAGE_KEY, network);
  pera = new PeraWalletConnect({ chainId: CHAIN_ID[network] });
  defly = new DeflyWalletConnect({ chainId: CHAIN_ID[network] });
}

function walletFor(id) {
  if (id === "pera") return pera;
  if (id === "defly") return defly;
  if (id === "lute") return lute;
  throw new Error(`Unknown wallet id: ${id}`);
}

/**
 * Opens the given wallet's connect flow (Pera/Defly show a QR/deeplink
 * modal; Lute opens its own popup) and resolves to the chosen account
 * address. Call this from a click handler on one of three "Connect with
 * Pera / Defly / Lute" buttons -- see src/pages/login.js for the wiring.
 */
export async function connectWallet(walletId) {
  let address;

  if (walletId === "pera") {
    const accounts = await pera.connect();
    address = accounts[0];
  } else if (walletId === "defly") {
    const accounts = await defly.connect();
    address = accounts[0];
  } else if (walletId === "lute") {
    // Lute wants a genesis ID rather than a bare "connect()" -- mainnet vs
    // testnet, matching CURRENT_NETWORK in the React reference.
    const genesisId = CURRENT_NETWORK === "mainnet"
      ? "mainnet-v1.0"
      : "testnet-v1.0";
    const accounts = await lute.connect(genesisId);
    address = accounts[0];
  } else {
    throw new Error(`Unknown wallet id: ${walletId}`);
  }

  if (!address) {
    throw new Error("Wallet did not return an account -- connection may have been cancelled.");
  }

  activeWalletId = walletId;
  activeAddress = address;
  localStorage.setItem(STORAGE_KEY, walletId);

  return { walletId, address };
}

/**
 * Attempts to silently restore a previous session (Pera/Defly only --
 * Lute doesn't support reconnect-without-prompt). Call once on page load
 * so a returning user doesn't have to reconnect every time. Resolves to
 * null if there's nothing to restore.
 */
export async function reconnectWallet() {
  const savedId = localStorage.getItem(STORAGE_KEY);
  if (!savedId) return null;

  try {
    if (savedId === "pera") {
      const accounts = await pera.reconnectSession();
      if (accounts.length) {
        activeWalletId = "pera";
        activeAddress = accounts[0];
        return { walletId: "pera", address: accounts[0] };
      }
    } else if (savedId === "defly") {
      const accounts = await defly.reconnectSession();
      if (accounts.length) {
        activeWalletId = "defly";
        activeAddress = accounts[0];
        return { walletId: "defly", address: accounts[0] };
      }
    }
    // Lute: no silent reconnect -- falls through to null, page shows the
    // connect buttons again, same as a fresh visit.
  } catch {
    // Stale/expired session -- treat exactly like "nothing to restore".
  }
  return null;
}

export function disconnectWallet() {
  if (activeWalletId === "pera") pera.disconnect();
  if (activeWalletId === "defly") defly.disconnect();
  activeWalletId = null;
  activeAddress = null;
  localStorage.removeItem(STORAGE_KEY);
}

export function getActiveAddress() {
  return activeAddress;
}

export function isWalletConnected() {
  return Boolean(activeWalletId && activeAddress);
}

/**
 * Signs a GROUP of raw unsigned transactions with whichever wallet is
 * currently connected, signing only the entries listed in indexesToSign and
 * leaving the rest untouched (null) -- this is the exact shape
 * registerExactAvmScheme's `signer.signTransactions(txns, indexesToSign)`
 * interface expects (see @x402-avm/avm/exact/client and the archived React
 * hook at ../../_archive/frontend-react-legacy/frontend/src/wallet/useX402Payment.js,
 * which called the equivalent use-wallet-react method with the same
 * contract). Added alongside signSelfPayTxn rather than generalizing it in
 * place, to avoid touching the already-working single-txn login/register
 * path while this multi-txn path is new and UNVERIFIED.
 *
 * CAVEAT -- now run against a real live wallet at least once (a real
 * Pera/Defly GET /audit/certificate 402 -> sign -> retry round trip on
 * mainnet), which surfaced and fixed one real bug: the Pera/Defly branch
 * originally assumed `wallet.signTransaction()` returns an array
 * index-aligned with the input group (null-padded for `signers: []`
 * entries). It does NOT -- it returns a COMPACTED array containing only
 * the entries actually signed, omitting skipped ones rather than padding
 * them with null. That silently placed the real signature at the wrong
 * group index (the fee-payer slot) while the actual payment txn shipped
 * unsigned, so the server correctly rejected the payment and kept
 * returning 402 even though the wallet UI showed a successful signature.
 * Fixed below by detecting which shape was returned (full-length vs.
 * compacted) and redistributing entries onto their original indexes
 * accordingly, instead of assuming positional alignment. Lute's
 * index-aligned behavior (verified against the already-working
 * login/register signing path) is unaffected and untouched.
 *
 * @param {Uint8Array[]} txns - unsigned txn bytes, one atomic group, in order
 * @param {number[]} indexesToSign - which positions in txns this wallet should sign
 * @returns {Promise<(Uint8Array|null)[]>} same length as txns
 */
export async function signRawTransactions(txns, indexesToSign) {
  if (!activeWalletId || !activeAddress) {
    throw new Error("Connect a wallet before signing.");
  }
  const orderedIndexes = indexesToSign && indexesToSign.length
    ? [...indexesToSign].sort((a, b) => a - b)
    : txns.map((_, i) => i);
  const indexSet = new Set(orderedIndexes);

  if (activeWalletId === "lute") {
    // Same base64-in/base64-out contract as signSelfPayTxn's single-txn
    // Lute branch, generalized to a group: entries not in indexSet get
    // `signers: []` so Lute includes them in the response as null instead
    // of prompting for (or attempting) a signature on them. Lute's result
    // IS index-aligned with the input (verified against the real live
    // login/register signing path) -- only Pera/Defly need the remapping
    // below.
    const entries = txns.map((txnBytes, i) => {
      const bytes = txnBytes instanceof Uint8Array ? txnBytes : new Uint8Array(txnBytes);
      const txnB64 = btoa(String.fromCharCode(...bytes));
      return indexSet.has(i) ? { txn: txnB64 } : { txn: txnB64, signers: [] };
    });
    const signed = await lute.signTxns(entries);
    return signed.map((s) =>
      s ? new Uint8Array(atob(s).split("").map((c) => c.charCodeAt(0))) : null
    );
  }

  // Pera and Defly share the same signTransaction([[{ txn, signers }]])
  // shape as signSelfPayTxn's single-txn case -- generalized here to a
  // group of N txn descriptors in one inner array (one atomic group),
  // each with `signers: [activeAddress]` if this wallet should sign it,
  // or `signers: []` if not (e.g. a txn some other party -- a fee-payer/
  // facilitator -- signs separately, server-side).
  const wallet = walletFor(activeWalletId);
  const group = txns.map((txnBytes, i) => {
    const bytes = txnBytes instanceof Uint8Array ? txnBytes : new Uint8Array(txnBytes);
    const decoded = algosdk.decodeUnsignedTransaction(bytes);
    return { txn: decoded, signers: indexSet.has(i) ? [activeAddress] : [] };
  });
  const result = await wallet.signTransaction([group]);
  if (!result) {
    throw new Error("Wallet did not return signed transactions (request was likely rejected).");
  }

  // BUG FIX (confirmed against a real live signing round trip -- see the
  // reports.html certificate-generation 402 loop this caused): Pera/Defly
  // do NOT return an array index-aligned with the input group when some
  // entries have `signers: []`. They return a COMPACTED array containing
  // only the entries actually signed, in original relative order, with the
  // skipped entries omitted entirely rather than left as `null` at their
  // original position. The old `result.map((b) => b ? new Uint8Array(b) :
  // null)` assumed positional alignment, which silently placed the real
  // signature at the wrong group index (the fee-payer slot) while the
  // actual payment txn shipped unsigned -- the wallet UI showed a
  // successful signature, but the resulting payload was invalid, so the
  // server correctly rejected it and kept returning 402.
  //
  // Handle both shapes explicitly instead of guessing: if the wallet
  // returned a full-length array (some SDK/version might), use it
  // directly by position; otherwise treat it as compacted and redistribute
  // entries back onto the original indexes they were requested for. If
  // neither length matches what was asked for, fail loudly rather than
  // silently mis-signing again.
  const out = new Array(txns.length).fill(null);
  if (result.length === txns.length) {
    for (let i = 0; i < txns.length; i++) {
      out[i] = result[i] ? new Uint8Array(result[i]) : null;
    }
  } else if (result.length === orderedIndexes.length) {
    orderedIndexes.forEach((originalIndex, i) => {
      out[originalIndex] = result[i] ? new Uint8Array(result[i]) : null;
    });
  } else {
    throw new Error(
      `Wallet returned ${result.length} signed transaction(s) but ${orderedIndexes.length} were requested -- cannot safely map signatures back to their transactions.`
    );
  }
  return out;
}

/**
 * Signs an unsigned, base64-encoded, msgpack transaction (as returned by
 * GET /auth/challenge or GET /services/wallet-challenge) with whichever
 * wallet is currently connected, and returns the signed transaction as a
 * base64 string ready to send straight back in the POST body -- same
 * contract as useDashboardLogin.js / useServiceRegistration.js's
 * `signedTxnB64`.
 */
export async function signSelfPayTxn(unsignedTxnB64) {
  if (!activeWalletId || !activeAddress) {
    throw new Error("Connect a wallet before signing.");
  }

  const unsignedTxnBytes = new Uint8Array(
    atob(unsignedTxnB64).split("").map((c) => c.charCodeAt(0))
  );

  if (activeWalletId === "lute") {
    // Lute's signTxns takes [{ txn: base64 }] and returns base64 signed
    // txns (or null per-entry for ones it wasn't asked to sign) -- no
    // decode/re-encode through algosdk objects needed for this wallet.
    const [signed] = await lute.signTxns([{ txn: unsignedTxnB64 }]);
    if (!signed) {
      throw new Error("Wallet did not return a signed transaction (request was likely rejected).");
    }
    return signed;
  }

  // Pera and Defly share the same signTransaction([[{ txn, signers }]])
  // shape -- both need a decoded algosdk.Transaction, not raw bytes.
  const txn = algosdk.decodeUnsignedTransaction(unsignedTxnBytes);
  const wallet = walletFor(activeWalletId);
  const [signedBytes] = await wallet.signTransaction([
    [{ txn, signers: [activeAddress] }],
  ]);
  if (!signedBytes) {
    throw new Error("Wallet did not return a signed transaction (request was likely rejected).");
  }
  return btoa(String.fromCharCode(...signedBytes));
}
