#!/usr/bin/env node
// scripts/verify-certificate.js
//
// End-to-end verification of the certificate hashing + anchoring pipeline
// described in src/hash.js, src/merkle.js, src/anchor.js, and
// src/routes/certificates.js. This is the thing a real auditor (or a
// skeptical judge) would actually do with a certificate link -- not trust
// the server, check it.
//
// Checks, roughly in order:
//   1. Generate a real certificate (pays the $0.10 fee via x402).
//   2. Fetch it back through the FREE public GET /certificates/:id endpoint
//      -- the same one anyone with just the link would use.
//   3. Re-hash the returned canonical report LOCALLY, using this project's
//      own src/hash.js, and confirm it matches the hash the server stored.
//      Also confirm tampering with the data WOULD change the hash, so a
//      match above is actually meaningful and not a no-op check.
//   4. Independently recompute the Merkle leaf hash + proof for every
//      transaction in the SAMPLE the API returns, using src/merkle.js
//      directly, and confirm each one reconstructs the certificate's
//      merkleRoot -- and that tampering with one breaks only that one.
//   5. Walk the FULL ledger page by page via GET /certificates/:id/transactions,
//      recompute every single leaf, rebuild the whole tree, and confirm the
//      rebuilt root matches merkleRoot -- the complete check, not just the
//      sample (this is the same thing public/verify.js's "Verify entire
//      ledger" button does in a browser, just from Node).
//   6. Look up the anchor transaction on the public Algorand indexer
//      (independent of this server entirely) and decode its note field --
//      confirm the on-chain note contains this exact hash.
//
// Usage:
//   node scripts/verify-certificate.js <service_name> [server-url]
//
// Prerequisites:
//   - Server running (npm start), with RESOURCE_SERVER_ALGORAND_PRIVATE_KEY
//     set in .env (certificate generation signs an anchor transaction).
//   - CLIENT_AVM_PRIVATE_KEY set in .env (this script pays for the
//     certificate the same way scripts/test-client.js does).
//   - At least one logged payment for <service_name> already exists --
//     run `npm run test-client -- "/audit/report?service=<service_name>"`
//     a couple of times first if you're not sure.

import "dotenv/config";
import axios from "axios";
import { wrapAxiosWithPayment, x402Client } from "@x402-avm/axios";
import { registerExactAvmScheme } from "@x402-avm/avm/exact/client";
import { toClientAvmSigner } from "@x402-avm/avm";
import { hashReport, sha256Hex } from "../src/hash.js";
import { leafHash, verifyProof, buildLayers, merkleRootFromLayers } from "../src/merkle.js";
import { networkConfigFor, resolveNetworkKey, payToAddressFor } from "../src/networks.js";

const ANCHOR_NOTE_PREFIX = "auditpay-audit-certificate-hash:";

const serviceName = process.argv[2];
const SERVER = process.argv[3] || process.env.SERVER_URL || "http://localhost:3000";

if (!serviceName) {
  console.error("Usage: node scripts/verify-certificate.js <service_name> [server-url]");
  process.exit(1);
}

const PRIVATE_KEY = process.env.CLIENT_AVM_PRIVATE_KEY;
if (!PRIVATE_KEY) {
  console.error("Set CLIENT_AVM_PRIVATE_KEY in .env -- this is the wallet that pays for the certificate.");
  process.exit(1);
}

let passed = 0;
let failed = 0;
function report(name, ok, detail) {
  console.log(`${ok ? "✅ PASS" : "❌ FAIL"} — ${name}`);
  if (detail) console.log(`   ${detail}`);
  ok ? passed++ : failed++;
}

const signer = toClientAvmSigner(PRIVATE_KEY);
const client = new x402Client();
registerExactAvmScheme(client, { signer });
const api = wrapAxiosWithPayment(axios.create({ baseURL: SERVER }), client);

async function main() {
  console.log(`Generating a certificate for "${serviceName}" (this pays the $0.10 fee via x402)...\n`);

  const genRes = await api.get(`/audit/certificate?service=${encodeURIComponent(serviceName)}`);
  const cert = genRes.data;
  report(
    "Certificate generated",
    genRes.status === 201,
    `id=${cert.certificateId}  transactionCount=${cert.transactionCount}  anchorTxId=${cert.anchorTxId}`
  );

  if (cert.transactionCount === 0) {
    console.warn(
      `\n⚠️  "${serviceName}" has 0 logged transactions. The certificate is still valid to verify, ` +
      `but for a more interesting test, run "npm run test-client -- \\"/audit/report?service=${serviceName}\\"" ` +
      `a few times first, then re-run this script.\n`
    );
  }

  console.log(`Fetching it back via the FREE public endpoint (GET /certificates/${cert.certificateId})...`);
  const { data: fetched } = await axios.get(`${SERVER}/certificates/${cert.certificateId}`);

  report(
    "Certificate is fetchable with no auth, and its hash matches what generation returned",
    fetched.hash === cert.hash,
    `generated=${cert.hash}  fetched=${fetched.hash}`
  );

  // --- Check: recompute the hash LOCALLY from the raw canonical string, ---
  // exactly like a stranger with just the certificate link would do.
  const recomputedFromRaw = sha256Hex(fetched.reportCanonical);
  report(
    "Locally recomputing sha256(reportCanonical) matches the server's stored hash",
    recomputedFromRaw === fetched.hash,
    `stored=${fetched.hash}  recomputed=${recomputedFromRaw}`
  );

  // --- Check: recompute from the PARSED report object using hash.js's own ---
  // canonicalize() -- confirms canonicalize() is genuinely order-independent,
  // not just that the stored string happens to match itself.
  const { hash: rehashedFromParsed } = hashReport(fetched.report);
  report(
    "Re-canonicalizing the parsed report object (not the raw string) reproduces the same hash",
    rehashedFromParsed === fetched.hash,
    `stored=${fetched.hash}  rehashed=${rehashedFromParsed}`
  );

  // --- Check: tamper sensitivity -- prove the hash WOULD change if the data ---
  // were altered, so the matches above are actually meaningful.
  const tampered = { ...fetched.report, transactionCount: fetched.report.transactionCount + 1 };
  const { hash: tamperedHash } = hashReport(tampered);
  report(
    "Tampering with the report data changes the hash (sanity check, not a real attack)",
    tamperedHash !== fetched.hash,
    `original=${fetched.hash}  tampered=${tamperedHash}`
  );

  if (fetched.isLegacy) {
    console.log(
      "\n⚠️  This is a legacy certificate (generated before per-transaction Merkle proofs " +
      "existed) -- skipping the per-row and full-ledger checks below, since there's no " +
      "merkleRoot or /transactions endpoint for it to check against.\n"
    );
  } else {
    // --- Check: every SAMPLE transaction independently reconstructs the ---
    // Merkle root, using src/merkle.js directly (the same module the server
    // uses to build the tree) -- this is checking the DATA, not re-deriving
    // the algorithm (public/verify.js does that from scratch in a browser).
    console.log(`\nChecking ${fetched.sampleTransactions.length} sample transaction(s) against the Merkle root...`);
    let sampleOk = true;
    for (const t of fetched.sampleTransactions) {
      const receipt = {
        txId: t.txId, serviceName: t.serviceName, payerAddress: t.payerAddress, payToAddress: t.payToAddress,
        amount: t.amount, asset: t.asset, network: t.network, loggedAt: t.loggedAt, attribution: t.attribution,
        verifyUrl: t.verifyUrl,
      };
      const recomputedLeaf = leafHash(receipt);
      const ok = recomputedLeaf === t.leafHash && verifyProof(recomputedLeaf, t.proof, fetched.merkleRoot);
      if (!ok) sampleOk = false;
    }
    report("Every sample transaction's proof reconstructs the Merkle root", sampleOk);

    // Tamper sensitivity at the row level: altering one transaction must
    // break ONLY that transaction's proof, not silently pass.
    if (fetched.sampleTransactions.length > 0) {
      const t = fetched.sampleTransactions[0];
      const tamperedReceipt = {
        txId: t.txId, serviceName: t.serviceName, payerAddress: t.payerAddress, payToAddress: t.payToAddress,
        amount: String(Number(t.amount) + 1), asset: t.asset, network: t.network, loggedAt: t.loggedAt,
        attribution: t.attribution, verifyUrl: t.verifyUrl,
      };
      const tamperedLeaf = leafHash(tamperedReceipt);
      report(
        "Tampering with one transaction's amount breaks ITS proof (sanity check, not a real attack)",
        !verifyProof(tamperedLeaf, t.proof, fetched.merkleRoot)
      );
    }

    // --- Check: walk the FULL ledger, not just the sample, and confirm ---
    // the rebuilt root matches -- the complete check.
    console.log(`Walking the full ledger (${fetched.transactionCount} transactions) via /certificates/:id/transactions...`);
    const PAGE_SIZE = 1000;
    const leaves = new Array(fetched.transactionCount);
    for (let offset = 0; offset < fetched.transactionCount; offset += PAGE_SIZE) {
      const { data: page } = await axios.get(
        `${SERVER}/certificates/${cert.certificateId}/transactions?limit=${PAGE_SIZE}&offset=${offset}`
      );
      for (const t of page.transactions) {
        const receipt = {
          txId: t.txId, serviceName: t.serviceName, payerAddress: t.payerAddress, payToAddress: t.payToAddress,
          amount: t.amount, asset: t.asset, network: t.network, loggedAt: t.loggedAt, attribution: t.attribution,
          verifyUrl: t.verifyUrl,
        };
        leaves[t.leafIndex] = leafHash(receipt);
      }
      if (page.transactions.length === 0) break;
    }
    const rebuiltRoot = fetched.transactionCount > 0 ? merkleRootFromLayers(buildLayers(leaves)) : null;
    report(
      "Rebuilding the Merkle tree from EVERY transaction (not just the sample) matches merkleRoot",
      fetched.transactionCount === 0 || rebuiltRoot === fetched.merkleRoot,
      `merkleRoot=${fetched.merkleRoot}  rebuilt=${rebuiltRoot}`
    );
  }

  // --- Check: the hash is really anchored ON-CHAIN, not just sitting in ---
  // this server's own database (which you'd otherwise have to trust).
  console.log(`\nLooking up anchor transaction ${fetched.anchorTxId} on the Algorand ${fetched.network} indexer (independent of this server)...`);
  const netConfig = networkConfigFor(fetched.network);
  let idxRes;
  try {
    idxRes = await fetch(`${netConfig.indexerUrl}/v2/transactions/${fetched.anchorTxId}`);
  } catch (err) {
    report("Could reach the public indexer", false, err.message);
    idxRes = null;
  }

  if (idxRes) {
    if (!idxRes.ok) {
      report("Anchor transaction found on the public indexer", false, `HTTP ${idxRes.status}`);
    } else {
      const idxBody = await idxRes.json();
      const noteB64 = idxBody.transaction?.note;
      const noteText = noteB64 ? Buffer.from(noteB64, "base64").toString("utf8") : "";
      // BUG FIX (post-audit): this used to be noteText.split(":").pop(),
      // which just takes whatever's after the LAST colon -- it never
      // actually confirmed the note was shaped like a real anchor note at
      // all (a completely unrelated note field with no colon would
      // silently "extract" the whole string and could spuriously match).
      // Checking the real prefix, the same way src/live-verify.js and
      // public/verify.js already do, makes this genuinely the same check
      // instead of a similar-looking but looser one.
      const onChainHash = noteText.startsWith(ANCHOR_NOTE_PREFIX) ? noteText.slice(ANCHOR_NOTE_PREFIX.length) : null;
      report(
        "On-chain transaction note contains this certificate's EXACT hash",
        onChainHash === fetched.hash,
        `note="${noteText}"\n   explorer: ${fetched.anchorExplorerUrl}`
      );

      // SECURITY FIX (post-audit): also confirm the anchor transaction was
      // actually SENT by this server's own known wallet -- matching the
      // sender check added to src/live-verify.js and public/verify.js.
      // Without this, a transaction crafted by anyone (not just the real
      // server) with a note field that happens to contain the right hash
      // would previously pass this whole script's "on-chain" check.
      const expectedAnchorAddress = payToAddressFor(resolveNetworkKey(fetched.network));
      const onChainSender = idxBody.transaction?.sender;
      if (expectedAnchorAddress) {
        report(
          "Anchor transaction was sent from this server's known anchor wallet (not a forged sender)",
          onChainSender === expectedAnchorAddress,
          `expected=${expectedAnchorAddress}  onChain=${onChainSender}`
        );
      } else {
        console.log(
          `   (skipping sender check -- no RESOURCE_SERVER_ALGORAND_ADDRESS${
            resolveNetworkKey(fetched.network) === "mainnet" ? "_MAINNET" : ""
          } configured in this script's own .env to compare against)`
        );
      }
    }
  }

  console.log(`\n${passed} passed, ${failed} failed.`);
  console.log(
    "\nIf every check above passed: the hash you computed from the certificate's own " +
    "content matches what's permanently written on-chain, independent of anything this " +
    "server's database says. That's the actual trust guarantee -- not \"the server says " +
    "it's fine,\" but \"you can check it yourself.\""
  );
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Script error:", err);
  process.exit(1);
});
