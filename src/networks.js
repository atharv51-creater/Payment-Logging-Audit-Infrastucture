// src/networks.js
// Single source of truth for testnet vs mainnet config, so nothing else in
// the codebase has to know these details or duplicate them.

import {
  ALGORAND_TESTNET_CAIP2,
  ALGORAND_MAINNET_CAIP2,
  USDC_TESTNET_ASA_ID,
  USDC_MAINNET_ASA_ID,
} from "@x402-avm/avm";

export const NETWORKS = {
  testnet: {
    label: "algorand-testnet",
    caip2: ALGORAND_TESTNET_CAIP2,
    usdcAssetId: Number(USDC_TESTNET_ASA_ID),
    indexerUrl: process.env.ALGORAND_TESTNET_INDEXER_URL || "https://testnet-idx.algonode.cloud",
    // Needed only for submitting transactions (e.g. anchoring a certificate
    // hash) -- the indexer above is read-only and can't do this. Separate
    // public node, same algonode.cloud provider.
    algodUrl: process.env.ALGORAND_TESTNET_ALGOD_URL || "https://testnet-api.algonode.cloud",
    explorerBase: "https://lora.algokit.io/testnet",
  },
  mainnet: {
    label: "algorand-mainnet",
    caip2: ALGORAND_MAINNET_CAIP2,
    usdcAssetId: Number(USDC_MAINNET_ASA_ID),
    indexerUrl: process.env.ALGORAND_MAINNET_INDEXER_URL || "https://mainnet-idx.algonode.cloud",
    algodUrl: process.env.ALGORAND_MAINNET_ALGOD_URL || "https://mainnet-api.algonode.cloud",
    explorerBase: "https://lora.algokit.io/mainnet",
  },
};

// Normalizes whatever we have stored or received into "testnet" or
// "mainnet". Handles three shapes:
//   1. Raw CAIP-2 identifiers (e.g. "algorand:SGO1GKSz...") -- what the
//      payment middleware and settlement payloads actually use internally.
//   2. Our own stored labels ("algorand-testnet" / "algorand-mainnet").
//   3. Loose shorthand ("testnet" / "mainnet").
// Defaults to testnet if nothing matches, so old rows or unspecified input
// keep behaving as they did before mainnet support existed.
export function resolveNetworkKey(value) {
  if (!value) return "testnet";
  if (value === ALGORAND_MAINNET_CAIP2) return "mainnet";
  if (value === ALGORAND_TESTNET_CAIP2) return "testnet";
  const v = String(value).toLowerCase();
  return v.includes("mainnet") ? "mainnet" : "testnet";
}

export function networkConfigFor(value) {
  return NETWORKS[resolveNetworkKey(value)];
}

// --- Single source of truth for "is mainnet turned on at all" --------------
// Mirrors the opt-in philosophy used everywhere mainnet touches this app:
// nothing mainnet-flavored activates unless RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET
// is explicitly set in .env. Previously this boolean was computed locally
// and only inside server.js (gating which payment `accepts` options got
// offered) -- src/anchor.js and src/routes/certificates.js had no way to
// check it at all, which is exactly how a mainnet anchor request could slip
// through unguarded even with mainnet otherwise "disabled". Everything that
// needs this check now imports it from here instead of recomputing it.
export function mainnetEnabled() {
  return Boolean(process.env.RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET);
}

// Resolves the correct RESOURCE_SERVER_ALGORAND_ADDRESS[_MAINNET] value for
// a given network key ("testnet" | "mainnet"). Used anywhere a pay-to /
// receiver address is needed outside of server.js's own acceptsFor().
export function payToAddressFor(networkKey) {
  return networkKey === "mainnet"
    ? process.env.RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET
    : process.env.RESOURCE_SERVER_ALGORAND_ADDRESS;
}
