// public/verify.js
//
// This is the "does anyone actually get a button that recomputes the hash"
// piece that didn't exist before -- referenced from routes/certificates.js
// (as a comment) but never built. It runs entirely in the visitor's own
// browser: it fetches raw certificate data from this server, but every hash
// and every proof is recomputed HERE, with the browser's own built-in
// Web Crypto (window.crypto.subtle) -- never trusting a "verified: true"
// flag the server could simply lie about. The on-chain cross-check goes a
// step further and queries a THIRD PARTY (a public Algorand indexer)
// directly from the browser, bypassing this server entirely for that part.
//
// canonicalize() / leaf and node hashing below are intentionally identical,
// line for line, to src/hash.js and src/merkle.js on the server -- that
// duplication is the point. Anyone can read both copies side by side and
// confirm they really are the same ~15-line algorithm, not just
// similar-looking code. (They're checked against each other directly in
// this project's test suite, too -- see the "browser crypto" cross-check.)
//
// What a green "Verified" badge here actually proves: this specific
// transaction (or the whole ledger, if you run the full check) reconstructs
// exactly the Merkle root this certificate claims, and that root's hash is
// the same one written into an Algorand transaction's note field -- a
// transaction you can look up yourself. It does NOT prove you're looking at
// the one "true" copy of this certificate rather than a different,
// internally-consistent one someone swapped in later -- like any hash
// timestamp, that requires comparing against a copy you already trust (a
// saved PDF, an email, a prior visit). What it rules out is silent editing
// of a certificate after the fact.

const LEAF_PREFIX = "00";
const NODE_PREFIX = "01";

// BUG FIX (post-audit): kept in sync with the three edge-case fixes in
// src/hash.js's canonicalize() -- a bare Date collapsing to the same "{}"
// as every other Date, a Buffer/TypedArray serializing as an object with
// lexicographically- (not numerically-) sorted keys, and an
// undefined-valued object key emitting `"key":null` instead of being
// omitted like native JSON.stringify does. See src/hash.js for the full
// reasoning on each. None of the three is reachable today, but this file
// is only useful as a trust anchor if it stays byte-for-byte in sync with
// the server's copy -- see the file header comment above.
function canonicalize(value) {
  if (value === null || value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (ArrayBuffer.isView(value)) return canonicalize(Array.from(value));
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function leafHash(value) {
  return sha256Hex(LEAF_PREFIX + canonicalize(value));
}

async function combineHash(left, right) {
  return sha256Hex(NODE_PREFIX + left + right);
}

// Walk one Merkle proof, exactly mirroring src/merkle.js's verifyProof().
async function verifyMerkleProof(leafHashHex, proof, expectedRoot) {
  let hash = leafHashHex;
  for (const step of proof) {
    hash = step.position === "left" ? await combineHash(step.hash, hash) : await combineHash(hash, step.hash);
  }
  return hash === expectedRoot;
}

// Rebuilds a full Merkle root from scratch given every leaf, in order --
// mirrors src/merkle.js's buildLayers()/merkleRootFromLayers(), just async
// and level-parallelized (Promise.all across each level's combine calls)
// since Web Crypto digests are promises, not blocking calls. Used only by
// "verify the entire ledger" -- the O(n) full check, not the fast per-row
// spot check.
async function buildRootFromLeaves(leafHashes, onLevelDone) {
  if (leafHashes.length === 0) return sha256Hex(LEAF_PREFIX);
  let current = leafHashes;
  while (current.length > 1) {
    const pairs = [];
    for (let i = 0; i < current.length; i += 2) {
      if (i + 1 < current.length) pairs.push([current[i], current[i + 1]]);
    }
    const combined = await Promise.all(pairs.map(([l, r]) => combineHash(l, r)));
    const next = [];
    let ci = 0;
    for (let i = 0; i < current.length; i += 2) {
      next.push(i + 1 < current.length ? combined[ci++] : current[i]);
    }
    current = next;
    onLevelDone?.(current.length);
  }
  return current[0];
}

// Reassembles the exact object that was fed into leafHash() at certificate
// generation time (see receiptFromCertRow() in routes/certificates.js) from
// the fields the API returns for a transaction. Field set and order don't
// matter for the hash (canonicalize() sorts keys) but the VALUES must match
// exactly -- this is the one place a mismatch would silently break every
// check below, so it's kept as a single shared function rather than
// inlined in multiple places.
function receiptFromApiTransaction(t) {
  return {
    txId: t.txId,
    serviceName: t.serviceName,
    payerAddress: t.payerAddress,
    payToAddress: t.payToAddress,
    amount: t.amount,
    asset: t.asset,
    network: t.network,
    loggedAt: t.loggedAt,
    attribution: t.attribution,
    verifyUrl: t.verifyUrl,
  };
}

const INDEXER_URLS = {
  "algorand-testnet": "https://testnet-idx.algonode.cloud",
  "algorand-mainnet": "https://mainnet-idx.algonode.cloud",
};
const ANCHOR_NOTE_PREFIX = "auditpay-audit-certificate-hash:";

// Fetches the anchor transaction directly from a public Algorand indexer --
// NOT through this app's own server -- and pulls the hash (and sender) out
// of it. If this server were lying about the hash or the certificate data,
// it would have no way to also rewrite what's already been confirmed on
// Algorand.
//
// SECURITY FIX (post-audit): this used to return only the note-derived
// hash, so the caller only ever checked "does the note match" -- never
// "did this come from the server's own anchor wallet". Any transaction
// from any account with a matching note field would pass. Now returns the
// sender too, so the caller can cross-check it against
// cert.anchorAddress (the server's known anchor wallet for this
// certificate's network -- see certificateSummary() in
// routes/certificates.js) -- see the matching fix in src/live-verify.js
// for the server-side equivalent of this same check.
async function fetchOnChainHash(network, anchorTxId) {
  const base = INDEXER_URLS[network] || INDEXER_URLS["algorand-testnet"];
  const res = await fetch(`${base}/v2/transactions/${anchorTxId}`);
  if (!res.ok) throw new Error(`Indexer returned ${res.status}`);
  const data = await res.json();
  const noteB64 = data?.transaction?.note;
  if (!noteB64) throw new Error("Transaction has no note field");
  const noteText = atob(noteB64);
  if (!noteText.startsWith(ANCHOR_NOTE_PREFIX)) {
    throw new Error("Note field doesn't look like an audit certificate anchor");
  }
  return {
    hash: noteText.slice(ANCHOR_NOTE_PREFIX.length),
    sender: data?.transaction?.sender || null,
  };
}

// --- DOM rendering -----------------------------------------------------------

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  for (const child of [].concat(children)) {
    if (child == null) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function badge(status, label) {
  const cls = { ok: "badge-ok", bad: "badge-bad", unknown: "badge-unknown", pending: "badge-pending" }[status];
  const icon = { ok: "\u{1F7E2}", bad: "\u{1F534}", unknown: "\u26AA", pending: "\u23F3" }[status];
  return el("span", { class: `badge ${cls}` }, `${icon} ${label}`);
}

function truncateMiddle(str, head = 8, tail = 8) {
  if (!str || str.length <= head + tail + 1) return str || "";
  return `${str.slice(0, head)}\u2026${str.slice(-tail)}`;
}

async function main() {
  const params = new URLSearchParams(location.search);
  const certId = params.get("id");
  const root = document.getElementById("app");

  if (!certId) {
    root.appendChild(el("p", { class: "error" }, "No certificate id given. Open this page as /verify.html?id=CERT-....."));
    return;
  }

  root.appendChild(el("p", { class: "loading" }, "Loading certificate\u2026"));

  let cert;
  try {
    const res = await fetch(`/certificates/${encodeURIComponent(certId)}`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error || `Server returned ${res.status}`);
    cert = await res.json();
  } catch (err) {
    root.innerHTML = "";
    root.appendChild(el("p", { class: "error" }, `Could not load certificate: ${err.message}`));
    return;
  }

  root.innerHTML = "";

  // --- header -----------------------------------------------------------
  root.appendChild(
    el("div", { class: "card" }, [
      el("p", { class: "eyebrow" }, "Live verification"),
      el("h1", {}, `${cert.serviceName}`),
      el("p", { class: "subline mono" }, cert.certificateId),
      el("div", { class: "kv" }, [
        el("span", {}, "Transactions"),
        el("strong", {}, cert.transactionCount.toLocaleString()),
      ]),
      el("div", { class: "kv" }, [el("span", {}, "Network"), el("strong", {}, cert.network)]),
      el("div", { class: "kv" }, [
        el("span", {}, "Anchor tx"),
        el("a", { class: "mono", href: cert.anchorExplorerUrl, target: "_blank", rel: "noopener" }, truncateMiddle(cert.anchorTxId)),
      ]),
    ])
  );

  if (cert.isLegacy) {
    root.appendChild(
      el("div", { class: "card" }, [
        badge("unknown", "No per-row proofs"),
        el(
          "p",
          { class: "note" },
          "This certificate was generated before per-transaction Merkle proofs existed, so individual " +
            "rows can't be spot-checked here. Its overall report hash can still be confirmed by re-hashing " +
            "the full report from " +
            ""
        ),
        el("a", { href: cert.verifyApiUrl }, "the raw certificate JSON"),
      ])
    );
    return;
  }

  // --- overall status card (filled in as checks complete) ----------------
  const overallBody = el("div", { class: "status-body" }, [el("span", {}, "Running checks\u2026")]);
  const overallCard = el("div", { class: "card status-card" }, [
    el("h2", {}, "Overall status"),
    badge("pending", "Checking\u2026"),
    overallBody,
  ]);
  root.appendChild(overallCard);

  const checks = { metadataHash: null, onChainAnchor: null, sampleProofs: null };

  function renderOverall() {
    const badgeEl = overallCard.querySelector(".badge");
    const values = Object.values(checks);
    let status, label;
    if (values.includes(null)) {
      status = "pending";
      label = "Checking\u2026";
    } else if (checks.onChainAnchor === "unreachable") {
      status = "unknown";
      label = "Unverifiable (indexer unreachable)";
    } else if (checks.metadataHash === false || checks.onChainAnchor === false || checks.sampleProofs === false) {
      status = "bad";
      label = "Tampered";
    } else {
      status = "ok";
      label = "Verified";
    }
    badgeEl.replaceWith(badge(status, label));
    overallBody.innerHTML = "";
    overallBody.appendChild(
      el("ul", { class: "check-list" }, [
        el("li", {}, [
          checks.metadataHash == null ? badge("pending", "\u2026") : badge(checks.metadataHash ? "ok" : "bad", checks.metadataHash ? "matches" : "MISMATCH"),
          " Report hash recomputed from metadata (service, date range, totals, Merkle root)",
        ]),
        el("li", {}, [
          checks.onChainAnchor == null
            ? badge("pending", "\u2026")
            : checks.onChainAnchor === "unreachable"
            ? badge("unknown", "unreachable")
            : badge(checks.onChainAnchor ? "ok" : "bad", checks.onChainAnchor ? "matches" : "MISMATCH"),
          " Hash confirmed against the Algorand indexer directly (not through this server)",
        ]),
        el("li", {}, [
          checks.sampleProofs == null ? badge("pending", "\u2026") : badge(checks.sampleProofs ? "ok" : "bad", checks.sampleProofs ? "all verified" : "FAILED"),
          ` Sample of ${cert.sampleTransactions.length} transaction${cert.sampleTransactions.length === 1 ? "" : "s"} below, each checked against the Merkle root`,
        ]),
      ])
    );
  }
  renderOverall();

  // --- check 1: recompute the report metadata hash -----------------------
  (async () => {
    try {
      // Same computation as hashReport() in src/hash.js: sha256 of the
      // canonicalized metadata object (which itself includes merkleRoot).
      const recomputed = await sha256Hex(canonicalize(cert.report));
      checks.metadataHash = recomputed === cert.hash;
    } catch {
      checks.metadataHash = false;
    }
    renderOverall();
  })();

  // --- check 2: independent on-chain cross-check --------------------------
  (async () => {
    try {
      const onChain = await fetchOnChainHash(cert.network, cert.anchorTxId);
      // SECURITY FIX (post-audit): also require the anchor transaction's
      // sender to match this certificate's known anchor wallet, not just
      // its note hash -- see the fetchOnChainHash() comment above and the
      // matching server-side fix in src/live-verify.js for why a
      // hash-only check isn't enough. cert.anchorAddress can be null if
      // this server has no wallet configured for that network; in that
      // case there's nothing to compare against, so this check falls back
      // to hash-only rather than reporting a false mismatch.
      const senderOk = !cert.anchorAddress || onChain.sender === cert.anchorAddress;
      checks.onChainAnchor = onChain.hash === cert.hash && senderOk;
    } catch {
      checks.onChainAnchor = "unreachable";
    }
    renderOverall();
  })();

  // --- sample transactions, each independently verified -------------------
  const sampleCard = el("div", { class: "card" }, [
    el("h2", {}, "Sample transactions"),
    cert.isSamplePartial
      ? el("p", { class: "note" }, `Showing ${cert.sampleTransactions.length} of ${cert.transactionCount.toLocaleString()} \u2014 earliest, latest, and every flagged row. Use "Verify entire ledger" below to check every row.`)
      : null,
  ]);
  const table = el("table", { class: "ledger" });
  const thead = el("thead", {}, el("tr", {}, [el("th", {}, "Tx"), el("th", {}, "Payer"), el("th", {}, "Amount"), el("th", {}, "Status")]));
  table.appendChild(thead);
  const tbody = el("tbody");
  table.appendChild(tbody);
  sampleCard.appendChild(table);
  root.appendChild(sampleCard);

  let allSampleOk = true;
  await Promise.all(
    cert.sampleTransactions.map(async (t) => {
      const row = el("tr", {}, [
        el("td", { class: "mono" }, el("a", { href: t.verifyUrl, target: "_blank", rel: "noopener" }, truncateMiddle(t.txId, 6, 4))),
        el("td", { class: "mono" }, truncateMiddle(t.payerAddress, 6, 4)),
        el("td", {}, `${t.amount} ${t.asset}`),
        el("td", {}, badge("pending", "\u2026")),
      ]);
      tbody.appendChild(row);

      const recomputedLeaf = await leafHash(receiptFromApiTransaction(t));
      const leafOk = recomputedLeaf === t.leafHash;
      const proofOk = await verifyMerkleProof(recomputedLeaf, t.proof, cert.merkleRoot);
      const ok = leafOk && proofOk;
      if (!ok) allSampleOk = false;
      row.lastChild.replaceChild(badge(ok ? "ok" : "bad", ok ? "verified" : "FAILED"), row.lastChild.firstChild);
    })
  );
  checks.sampleProofs = allSampleOk;
  renderOverall();

  // --- full-ledger verification, on demand --------------------------------
  const fullCard = el("div", { class: "card" });
  fullCard.appendChild(el("h2", {}, "Verify entire ledger"));
  fullCard.appendChild(
    el("p", { class: "note" }, `Downloads and re-hashes all ${cert.transactionCount.toLocaleString()} transactions in your browser and rebuilds the Merkle root from scratch \u2014 not just the sample above.`)
  );
  const progressBar = el("div", { class: "progress-bar" }, el("div", { class: "progress-fill" }));
  const progressLabel = el("p", { class: "note mono" }, "");
  const runButton = el("button", { class: "cta-button" }, "Verify entire ledger");
  fullCard.appendChild(runButton);
  root.appendChild(fullCard);

  runButton.addEventListener("click", async () => {
    runButton.disabled = true;
    runButton.textContent = "Verifying\u2026";
    fullCard.appendChild(progressBar);
    fullCard.appendChild(progressLabel);

    const PAGE_SIZE = 500;
    const leaves = new Array(cert.transactionCount);
    let fetched = 0;
    let mismatchAt = null;

    try {
      for (let offset = 0; offset < cert.transactionCount; offset += PAGE_SIZE) {
        const res = await fetch(`/certificates/${encodeURIComponent(certId)}/transactions?limit=${PAGE_SIZE}&offset=${offset}`);
        if (!res.ok) throw new Error(`Server returned ${res.status} fetching rows ${offset}\u2013${offset + PAGE_SIZE}`);
        const page = await res.json();
        const pageLeaves = await Promise.all(
          page.transactions.map(async (t) => {
            const h = await leafHash(receiptFromApiTransaction(t));
            if (h !== t.leafHash && mismatchAt == null) mismatchAt = t.leafIndex;
            return h;
          })
        );
        for (let i = 0; i < pageLeaves.length; i++) leaves[page.transactions[i].leafIndex] = pageLeaves[i];
        fetched += page.transactions.length;
        const pct = Math.round((fetched / cert.transactionCount) * 100);
        progressBar.firstChild.style.width = `${pct}%`;
        progressLabel.textContent = `${fetched.toLocaleString()} / ${cert.transactionCount.toLocaleString()} transactions hashed (${pct}%)`;
        if (page.transactions.length === 0) break;
      }

      const rebuiltRoot = await buildRootFromLeaves(leaves);
      const rootMatches = rebuiltRoot === cert.merkleRoot;
      const ok = rootMatches && mismatchAt == null;

      fullCard.appendChild(
        el("div", { class: "card status-card" }, [
          badge(ok ? "ok" : "bad", ok ? "Every transaction verified" : `Mismatch${mismatchAt != null ? ` at row #${mismatchAt}` : ""}`),
          el("p", { class: "note mono" }, `Rebuilt root: ${rebuiltRoot}`),
          el("p", { class: "note mono" }, `Certificate root: ${cert.merkleRoot}`),
        ])
      );
    } catch (err) {
      fullCard.appendChild(el("p", { class: "error" }, `Could not complete full verification: ${err.message}`));
    } finally {
      runButton.remove();
    }
  });
}

main();
