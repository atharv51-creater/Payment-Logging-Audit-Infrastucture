// src/anchor.js
//
// "Anchoring" a hash means: put it somewhere nobody -- not this server, not
// the company, not us -- can quietly edit it after the fact. A blockchain
// transaction is exactly that. This submits a minimal 0-ALGO self-payment
// (this server's own resource-server wallet, paying itself) with the
// certificate's hash written into the transaction's note field. The note
// field holds up to 1KB; a SHA-256 hex digest is 64 characters, so it fits
// with room to spare.
//
// This is a REAL on-chain write, unlike everything else in this project so
// far (which only ever READS the chain via the indexer, or receives
// payments via the x402 facilitator). That means it needs a private key
// that can sign -- see RESOURCE_SERVER_ALGORAND_PRIVATE_KEY in .env.example.
// It reuses wallet #1 (the same wallet that already receives your x402
// payments) on testnet, since that wallet already needs testnet ALGO in its
// balance for the setup in the README -- no separate wallet required. On
// mainnet it uses the SEPARATE _MAINNET-suffixed wallet (see below) -- never
// the testnet one.
//
// Fee cost: Algorand's minimum transaction fee (currently 0.001 ALGO,
// effectively free on testnet; real ALGO on mainnet), once per certificate
// generated -- not once per transaction inside the report.
//
// BUG FIX (post-audit): this function used to sign EVERY anchor -- testnet
// or mainnet -- with RESOURCE_SERVER_ALGORAND_PRIVATE_KEY/_ADDRESS, the
// wallet .env.example explicitly documents as "testnet only -- never a
// mainnet key". The algod client below was already correctly built against
// whichever network's endpoint (see networkConfigFor), but the SIGNER
// wasn't -- so a request for a mainnet anchor would try to broadcast to
// mainnet using a key nobody ever intended to hold or spend mainnet funds.
// getAnchorAccount() now takes the resolved network key and selects between
// two entirely separate env-var pairs, mirroring the same testnet/_MAINNET
// split already used for the payment-receiving address in server.js.

import algosdk from "algosdk";
import { networkConfigFor, resolveNetworkKey, mainnetEnabled } from "./networks.js";

const cachedAccounts = {}; // keyed by "testnet" | "mainnet"

// Env-var name pairs per network, so error messages always say exactly
// which variable to fix instead of a generic name that's wrong half the time.
const ANCHOR_ENV_VARS = {
  testnet: {
    key: "RESOURCE_SERVER_ALGORAND_PRIVATE_KEY",
    address: "RESOURCE_SERVER_ALGORAND_ADDRESS",
  },
  mainnet: {
    key: "RESOURCE_SERVER_ALGORAND_PRIVATE_KEY_MAINNET",
    address: "RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET",
  },
};

function getAnchorAccount(networkKey) {
  if (cachedAccounts[networkKey]) return cachedAccounts[networkKey];

  const { key: keyVar, address: addressVar } = ANCHOR_ENV_VARS[networkKey];
  const rawKey = process.env[keyVar];
  const address = process.env[addressVar];

  if (!rawKey) {
    throw new Error(
      `${keyVar} is not set in .env -- anchoring a ${networkKey} certificate requires signing ` +
      `a transaction, which needs this server's OWN ${networkKey} private key (the same wallet ` +
      `as ${addressVar}). Run \`npm run get-key -- "your 25 words"\` on that wallet's mnemonic ` +
      `if you only saved the mnemonic, and paste the base64 key it prints. ` +
      (networkKey === "mainnet"
        ? "This holds REAL funds -- use a dedicated mainnet wallet, never the testnet one."
        : "This is a testnet-only key -- treat it like a password.")
    );
  }
  if (!address) {
    throw new Error(`${addressVar} is not set in .env.`);
  }

  // Same base64-secret-key format used everywhere else in this project
  // (see CLIENT_AVM_PRIVATE_KEY / scripts/mnemonic-to-key.js) -- the 64-byte
  // nacl secret key that algosdk.mnemonicToSecretKey() produces.
  const sk = new Uint8Array(Buffer.from(rawKey, "base64"));

  // algosdk's own error here is just "bad secret key size" with no context,
  // which is a dead end if you don't already know what shape it expects.
  // Catch it here instead and say exactly what's wrong.
  if (sk.length !== 64) {
    throw new Error(
      `${keyVar} decodes to ${sk.length} bytes, but a valid Algorand secret key is always 64 ` +
      "bytes. This usually means the wrong value got pasted in -- an address (58 characters), " +
      "a 25-word mnemonic, or a truncated/corrupted key can't be used here directly. Run " +
      `\`npm run get-key -- "that wallet's 25 words"\` and paste ONLY the "Base64 private key:" ` +
      `line it prints (no quotes, no extra whitespace, one line) into ${keyVar}.`
    );
  }

  cachedAccounts[networkKey] = { sk, address };
  return cachedAccounts[networkKey];
}

function algodClientFor(netConfig) {
  // Empty token + baseServer-as-full-URL is the standard shape for public
  // nodes like algonode.cloud, which don't require an API token.
  return new algosdk.Algodv2("", netConfig.algodUrl, "");
}

/**
 * Anchors a hash on-chain by submitting a 0-ALGO self-payment with the hash
 * in the note field.
 *
 * @param {string} hashHex - the SHA-256 hex digest to anchor
 * @param {string} [network] - "testnet" | "mainnet" | full label -- defaults to testnet
 * @returns {Promise<{ anchorTxId: string, confirmedRound: number, network: string }>}
 */
export async function anchorHash(hashHex, network) {
  const networkKey = resolveNetworkKey(network);

  // SECURITY GATE (post-audit): mirrors the same opt-in check server.js
  // already applies to payment `accepts` -- mainnet must be explicitly
  // turned on (by setting RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET) before
  // ANY mainnet anchor is attempted. Without this, a caller could request
  // network=mainnet on a server where mainnet was never meant to be active
  // at all, and the only thing that would have stopped them before this fix
  // was getAnchorAccount() happening to throw on a missing env var --
  // fragile, and not actually a deliberate gate.
  if (networkKey === "mainnet" && !mainnetEnabled()) {
    throw new Error(
      "Mainnet anchoring is disabled on this server -- set RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET " +
      "and RESOURCE_SERVER_ALGORAND_PRIVATE_KEY_MAINNET in .env to enable it, then restart the server."
    );
  }

  const netConfig = networkConfigFor(network);
  const { sk, address } = getAnchorAccount(networkKey);
  const algod = algodClientFor(netConfig);

  const suggestedParams = await algod.getTransactionParams().do();

  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: address,
    receiver: address, // self-payment -- the point is the note, not moving funds
    amount: 0,
    note: new TextEncoder().encode(`auditpay-audit-certificate-hash:${hashHex}`),
    suggestedParams,
  });

  const { txID, blob } = algosdk.signTransaction(txn, sk);
  await algod.sendRawTransaction(blob).do();

  const confirmation = await algosdk.waitForConfirmation(algod, txID, 8);

  return {
    anchorTxId: txID,
    confirmedRound: Number(confirmation.confirmedRound ?? confirmation["confirmed-round"]),
    network: netConfig.label,
  };
}
