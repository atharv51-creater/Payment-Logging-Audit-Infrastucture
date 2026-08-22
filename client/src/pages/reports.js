// client/src/pages/reports.js
// Bundled by client/vite.config.js into public/js/reports.js.
//
// SCAFFOLD -- WRITTEN WITHOUT NETWORK ACCESS, NOT YET BUILT OR TESTED.
// This file was added to close the one gap _archive/README.md calls out:
// reports.html's "Generate Certificate" form can reach the real, paid
// GET /audit/certificate endpoint but has no browser wallet-payment client
// to answer its 402 with an actual signed payment. This module is that
// client, ported from the archived React hook at
// ../../_archive/frontend-react-legacy/frontend/src/wallet/useX402Payment.js
// to plain JS + the existing vanilla wallet-connect.js (same pattern as
// login.js/register.js), instead of @txnlab/use-wallet-react.
//
// It has NOT been run: this environment has no network access, so
// `npm install` (to pull in the new @x402-avm/* deps just added to
// package.json) and `npm run build` (to actually produce public/js/reports.js)
// have not happened, and no real Pera/Defly/Lute signing prompt has been
// exercised end-to-end. Before trusting this in production:
//   1. cd client && npm install && npm run build
//   2. Load reports.html, connect a funded testnet wallet, click
//      "Generate Certificate", and confirm one real 402 -> sign -> 201
//      round trip.
// See the CAVEAT comment on signRawTransactions in ../wallet-connect.js for
// exactly which parts are new/unverified vs. carried over from the
// already-working login/register signing path.
//
// Degrades safely if unbuilt or if this fails to load: public/reports.js
// (the classic, hand-written, already-working script) checks for
// `window.AuditPayX402` before using it and falls back to its existing
// plain-fetch + CLI-hint behavior on a 402 when it's absent. Nothing here
// is required for the page to keep working as it does today.

import {
  connectWallet,
  reconnectWallet,
  disconnectWallet,
  getActiveAddress,
  isWalletConnected,
  signRawTransactions,
  setNetwork,
  CURRENT_NETWORK,
} from "../wallet-connect.js";
import { x402Client } from "@x402-avm/core/client";
import { registerExactAvmScheme } from "@x402-avm/avm/exact/client";
import { ALGORAND_TESTNET_CAIP2, ALGORAND_MAINNET_CAIP2 } from "@x402-avm/avm";
import { wrapFetchWithPayment } from "@x402-avm/fetch";

// Same algonode.cloud public nodes the archived React hook settled on after
// root-causing a network-mismatch bug (see that file's "ROOT CAUSE" comment):
// registerExactAvmScheme's `networks` option only picks which `accepts`
// entry to use from the 402 response, NOT which algod node builds the
// transaction -- that needs an explicit algodConfig keyed to the same
// network, or it silently defaults to testnet regardless of what's selected.
const ALGOD_URL_BY_NETWORK = {
  testnet: "https://testnet-api.algonode.cloud",
  mainnet: "https://mainnet-api.algonode.cloud",
};

let payFetchCache = null;
let payFetchCacheKey = null; // `${address}:${network}` -- rebuild only when either changes

/**
 * Builds (or reuses) a fetch-like function that transparently pays an x402
 * 402 response using whichever wallet is currently connected, restricted to
 * the currently-selected network -- mirrors useX402Payment's `payFetch`.
 * Returns null if no wallet is connected yet.
 */
function getPayFetch() {
  const address = getActiveAddress();
  if (!address) return null;

  const cacheKey = `${address}:${CURRENT_NETWORK}`;
  if (payFetchCache && payFetchCacheKey === cacheKey) return payFetchCache;

  const signer = {
    address,
    // Delegates to the connected wallet via wallet-connect.js's
    // signRawTransactions -- see the CAVEAT on that function. Same
    // "show the user the transaction, wait for approval, never touch key
    // material" contract as signSelfPayTxn already uses for login.
    signTransactions: (txns, indexesToSign) => signRawTransactions(txns, indexesToSign),
  };

  const caip2 = CURRENT_NETWORK === "mainnet" ? ALGORAND_MAINNET_CAIP2 : ALGORAND_TESTNET_CAIP2;

  const client = new x402Client();
  registerExactAvmScheme(client, {
    signer,
    algodConfig: { algodUrl: ALGOD_URL_BY_NETWORK[CURRENT_NETWORK] || ALGOD_URL_BY_NETWORK.testnet },
    // Restricting to the wallet's own connected network, not both --
    // otherwise the x402 client can pick whichever `accepts` option it
    // likes and hand the wallet a txn built for a network it isn't on,
    // which Pera/Defly reject as a network mismatch (documented at length
    // in the archived hook this was ported from).
    networks: [caip2],
  });

  payFetchCache = wrapFetchWithPayment(fetch, client);
  payFetchCacheKey = cacheKey;
  return payFetchCache;
}

function invalidatePayFetchCache() {
  payFetchCache = null;
  payFetchCacheKey = null;
}

// --- Wallet-connect UI (mirrors login.js's setupWalletButtons/tryRestoreWallet) ---

function renderWalletState() {
  const buttons = document.querySelectorAll("#genWalletChoices .wallet-choice-btn");
  const infoBox = document.getElementById("genWalletInfo");
  const disconnectBtn = document.getElementById("genWalletDisconnectBtn");
  const address = getActiveAddress();

  if (address) {
    if (infoBox) {
      infoBox.style.display = "block";
      infoBox.textContent = `Connected: ${address.slice(0, 8)}...${address.slice(-6)} (${CURRENT_NETWORK}) -- Generate Certificate will pay automatically.`;
    }
    if (disconnectBtn) disconnectBtn.style.display = "inline-flex";
  } else {
    if (infoBox) infoBox.style.display = "none";
    if (disconnectBtn) disconnectBtn.style.display = "none";
  }
  buttons.forEach((btn) => btn.classList.toggle("connected", isWalletConnected() && btn.dataset.wallet === localStorage.getItem("auditpay_wallet_id")));
}

function setWalletButtonsBusy(isBusy) {
  document.querySelectorAll("#genWalletChoices .wallet-choice-btn").forEach((btn) => {
    btn.disabled = isBusy;
  });
}

function setupWalletButtons() {
  const container = document.getElementById("genWalletChoices");
  if (!container) return; // reports.html not updated with the wallet-connect markup yet

  container.querySelectorAll(".wallet-choice-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      setWalletButtonsBusy(true);
      try {
        await connectWallet(btn.dataset.wallet);
        invalidatePayFetchCache();
        renderWalletState();
      } catch (err) {
        console.error("[reports/x402] wallet connect failed:", err);
        const infoBox = document.getElementById("genWalletInfo");
        if (infoBox) {
          infoBox.style.display = "block";
          infoBox.textContent = err.message || "Could not connect wallet.";
        }
      } finally {
        setWalletButtonsBusy(false);
      }
    });
  });

  const disconnectBtn = document.getElementById("genWalletDisconnectBtn");
  if (disconnectBtn) {
    disconnectBtn.addEventListener("click", () => {
      disconnectWallet();
      invalidatePayFetchCache();
      renderWalletState();
    });
  }
}

function setupNetworkSync() {
  // Keeps the wallet connector's own network (Pera/Defly bake this into the
  // connector at construction, per wallet-connect.js) in step with whichever
  // network the certificate-generation form has selected -- otherwise a
  // wallet connected on testnet could get handed a mainnet payment txn to
  // sign (or vice versa), the exact mismatch documented in the archived
  // React hook. If a wallet is already connected when the network changes,
  // that connection is stale (same limitation setNetwork() already
  // documents for login.html) -- so this also drops the current connection
  // and asks the user to reconnect, rather than silently signing on the
  // wrong network.
  const select = document.getElementById("genNetwork");
  if (!select) return;
  select.addEventListener("change", () => {
    if (select.value === CURRENT_NETWORK) return;
    setNetwork(select.value);
    disconnectWallet();
    invalidatePayFetchCache();
    renderWalletState();
  });
}

async function tryRestoreWallet() {
  try {
    const restored = await reconnectWallet();
    if (restored) {
      invalidatePayFetchCache();
      renderWalletState();
    }
  } catch {
    // Nothing to restore -- leave the connect buttons as they are.
  }
}

document.addEventListener("DOMContentLoaded", () => {
  setupWalletButtons();
  setupNetworkSync();
  renderWalletState();
  tryRestoreWallet();
});

// Consumed by public/reports.js's setupGenerate(): if this is present and a
// wallet is connected, it pays the 402 automatically instead of showing the
// CLI-fallback hint. Mirrors the window.AuditPaySession pattern in
// session.js so page scripts never import modules directly.
window.AuditPayX402 = {
  isConnected: () => isWalletConnected(),
  getAddress: () => getActiveAddress(),
  getNetwork: () => CURRENT_NETWORK,
  payFetch: (path, options) => {
    const fn = getPayFetch();
    if (!fn) return Promise.reject(new Error("Connect a wallet before requesting a paid endpoint."));
    return fn(path, options);
  },
};
