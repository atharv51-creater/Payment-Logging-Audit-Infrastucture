// src/merkle.js
//
// Replaces "one sha256 over the entire report" with a Merkle tree over the
// individual transactions. The report as a whole is still committed to by a
// single hash (see hashReport() in routes/certificates.js, which now hashes
// a small metadata object that INCLUDES the merkle root) -- what changes is
// that verifying one transaction out of 100k no longer requires the other
// 99,999. You only need that transaction plus its proof: an ordered list of
// ~log2(n) sibling hashes, recomputed bottom-up to the root.
//
// This file is deliberately dependency-free and framework-agnostic (no
// Express, no DB) for two reasons: it needs to be unit-testable on its own
// (see the self-test at the bottom, run with `node src/merkle.js`), and its
// exact algorithm gets DUPLICATED in public/verify.js so a browser can
// independently recompute a root with zero trust in this server. Keeping it
// this small is what makes that duplication honest -- both copies are short
// enough to read side by side and confirm they really are the same
// algorithm, not just similar-looking code.
//
// Security note on tree shape: a naive tree ("hash(left+right)" with no
// domain separation, duplicating a lone odd node to pad out a level) has two
// known weaknesses:
//   1. Leaf/node ambiguity -- nothing stops a two-leaf pair's combined hash
//      from being replayed AS a leaf value elsewhere, since leaves and
//      interior nodes are hashed identically.
//   2. Duplicate-node forgery -- padding an odd level by duplicating its
//      last node is the exact pattern behind Bitcoin's CVE-2012-2459, where
//      a block with a duplicated transaction hashes to the same root as one
//      without it.
// This implementation avoids both: leaves are hashed as sha256("00"+data),
// interior nodes as sha256("01"+left+right) (domain separation fixes #1),
// and an odd node at any level carries UP UNCHANGED into the next level
// instead of being duplicated (fixes #2 -- every node still traces back to
// exactly one real leaf).

import { canonicalize, sha256Hex } from "./hash.js";

const LEAF_PREFIX = "00";
const NODE_PREFIX = "01";

// Hash of a single transaction (or any JSON-shaped value) as a tree leaf.
// Uses the same canonicalize() as the old whole-report hash, so a single
// transaction's leaf hash means the same thing a reader of hash.js would
// already expect -- canonical JSON in, sha256 hex out, just prefixed.
export function leafHash(value) {
  return sha256Hex(LEAF_PREFIX + canonicalize(value));
}

function combine(left, right) {
  return sha256Hex(NODE_PREFIX + left + right);
}

// Builds every layer of the tree, leaves (layers[0]) up to the root
// (layers.at(-1)[0]). Takes already-hashed leaves, not raw values -- callers
// that have raw transactions should map them through leafHash() first (see
// buildMerkleTree() below for the common case).
export function buildLayers(leafHashes) {
  if (leafHashes.length === 0) return [[sha256Hex(LEAF_PREFIX)]]; // empty report, e.g. a zero-transaction date range
  const layers = [leafHashes.slice()];
  let current = layers[0];
  while (current.length > 1) {
    const next = [];
    for (let i = 0; i < current.length; i += 2) {
      if (i + 1 < current.length) next.push(combine(current[i], current[i + 1]));
      else next.push(current[i]); // odd one out -- carried up unchanged, never duplicated
    }
    layers.push(next);
    current = next;
  }
  return layers;
}

export function merkleRootFromLayers(layers) {
  return layers[layers.length - 1][0];
}

// The inclusion proof for the leaf at `index`: an ordered list of sibling
// hashes from the leaf level up to (not including) the root, each tagged
// with which side it sits on relative to the hash being carried up. This is
// the ~log2(n) piece of data that lets ONE transaction be verified without
// the other n-1.
export function getProof(layers, index) {
  const proof = [];
  let idx = index;
  for (let level = 0; level < layers.length - 1; level++) {
    const layer = layers[level];
    const isRightNode = idx % 2 === 1;
    const siblingIndex = isRightNode ? idx - 1 : idx + 1;
    if (siblingIndex < layer.length) {
      proof.push({ hash: layer[siblingIndex], position: isRightNode ? "left" : "right" });
    }
    // else: this node was carried up unchanged at this level (odd one out)
    // -- no sibling exists here, so nothing is recorded, and the hash
    // simply passes through to the next level unchanged during verification.
    idx = Math.floor(idx / 2);
  }
  return proof;
}

// Independently re-derives the root from ONE leaf hash + its proof. No
// access to the other leaves needed. Both scripts/verify-certificate.js
// (Node) and public/verify.js (browser) call this exact algorithm -- so
// "the server says it matches" and "you can check it yourself" are backed
// by the same code re-run somewhere the server doesn't control.
export function verifyProof(leafHashHex, proof, expectedRoot) {
  let hash = leafHashHex;
  for (const step of proof) {
    hash = step.position === "left" ? combine(step.hash, hash) : combine(hash, step.hash);
  }
  return hash === expectedRoot;
}

// Convenience for the server side: build the whole tree from raw
// transaction values in one call, and get back the root plus a proofFor()
// closure for pulling any individual leaf's proof on demand (used when
// generating a certificate, and when paginating /certificates/:id/transactions).
export function buildMerkleTree(values) {
  const leaves = values.map(leafHash);
  const layers = buildLayers(leaves);
  const root = merkleRootFromLayers(layers);
  return {
    root,
    leaves,
    proofFor: (index) => getProof(layers, index),
  };
}

// --- Self-test -------------------------------------------------------------
// Runs only when this file is executed directly (`node src/merkle.js`), not
// when imported -- pure sanity check with no framework, no DB, no network,
// so it can run anywhere Node runs. Checks: every leaf's own proof
// reconstructs the root, for tree sizes covering the odd-node-carry-up edge
// case at multiple levels (0, 1, 2, 3, 5, 7, 17, 100, 1000 leaves); and that
// tampering with a leaf's data changes both its leaf hash and the root.
if (import.meta.url === `file://${process.argv[1]}`) {
  let failures = 0;
  function check(label, ok) {
    console.log(`${ok ? "PASS" : "FAIL"} - ${label}`);
    if (!ok) failures++;
  }

  for (const n of [0, 1, 2, 3, 4, 5, 7, 8, 17, 100, 1000]) {
    const values = Array.from({ length: n }, (_, i) => ({ txId: `TX${i}`, amount: i * 1000 }));
    const tree = buildMerkleTree(values);
    let allProofsOk = true;
    for (let i = 0; i < n; i++) {
      const proof = tree.proofFor(i);
      if (!verifyProof(tree.leaves[i], proof, tree.root)) allProofsOk = false;
    }
    check(`n=${n}: every leaf's proof reconstructs the root`, n === 0 || allProofsOk);

    if (n > 0) {
      // A proof for leaf i must NOT validate against a different leaf's hash
      // (proves the proof is actually leaf-specific, not just "any hash").
      const proof0 = tree.proofFor(0);
      const wrongLeaf = leafHash({ txId: "not-actually-in-the-tree" });
      check(`n=${n}: a foreign leaf hash fails leaf 0's proof`, !verifyProof(wrongLeaf, proof0, tree.root));

      // Tampering with one transaction changes the root.
      const tamperedValues = values.map((v, i) => (i === 0 ? { ...v, amount: v.amount + 1 } : v));
      const tamperedTree = buildMerkleTree(tamperedValues);
      check(`n=${n}: tampering leaf 0 changes the root`, tamperedTree.root !== tree.root);
    }
  }

  console.log(`\n${failures === 0 ? "All checks passed." : `${failures} check(s) FAILED.`}`);
  process.exit(failures === 0 ? 0 : 1);
}
