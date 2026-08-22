// src/certificate-csv.js
//
// Renders the FULL transaction ledger (never sampled/capped, unlike the
// HTML/PDF views) as CSV. Split into small pieces (meta lines, header,
// one row at a time) instead of one function that builds the whole string
// -- routes/certificates.js streams these to the response page by page, so
// a 100k+ row export never needs the entire CSV held in memory at once.
//
// Each row carries its own leaf hash and Merkle proof (when available --
// see the `withProof` option). That's what lets someone who saved only this
// CSV file -- no server, no original JSON -- reconstruct the leaf hash for
// any row, walk its proof, and confirm it against the anchored Merkle root
// on its own, independent of trusting whoever handed them the file.

// SECURITY FIX (post-audit): CSV/formula injection (CWE-1236). Excel,
// Sheets, and LibreOffice all treat a cell whose content STARTS with =, +,
// -, or @ (or a leading tab/CR, in some versions) as a formula to
// evaluate -- regardless of whether the CSV field was quoted. Several
// values that end up in this export trace back to caller-supplied,
// unvalidated input: `service`/`from`/`to` are free-text query params on
// GET /audit/certificate (anyone who pays the $0.10 fee controls them),
// and `asset` on POST /log is likewise free text (see routes/log.js).
// Prefixing a lone single-quote is the standard mitigation (OWASP's CSV
// Injection cheat sheet) -- spreadsheet apps then treat the cell as
// literal text, and it's invisible to every other consumer of this file
// (a script re-parsing the CSV, or a person just reading the value).
const FORMULA_TRIGGER_CHARS = new Set(["=", "+", "-", "@", "\t", "\r"]);
function neutralizeFormulaLead(s) {
  return s.length > 0 && FORMULA_TRIGGER_CHARS.has(s[0]) ? `'${s}` : s;
}

function csvEscape(value) {
  const s = neutralizeFormulaLead(String(value ?? ""));
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

// SECURITY FIX (post-audit): csvMetaLines() below used to interpolate
// vm.serviceName / vm.dateRangeLabel directly into a raw string written
// with no escaping at all -- NOT even through csvEscape() above. Since
// `service`/`from`/`to` are attacker-controlled (see the comment on
// csvEscape), a service name like `x,=2+3+cmd|' /C calc'!A0` would split
// across the unescaped comma into a second "cell" that starts with `=` --
// a spreadsheet app reading this file would treat that as a formula to
// run. Wrapping the ENTIRE line as one properly-quoted CSV field (this
// function) fixes it two ways at once: no comma inside the dynamic
// content can be misread as a field boundary (the whole line is one
// field), and the resulting cell's content always starts with our own
// literal "# " prefix rather than anything caller-supplied, so it can
// never be read as a formula regardless of what's embedded inside it. A
// literal newline embedded in the caller's input (e.g. in `service`)
// stays safely inside the quoted field per CSV's own quoting rules
// instead of injecting an extra row into the file.
function csvCommentLine(text) {
  return `"${String(text).replace(/"/g, '""')}"`;
}

const BASE_COLUMNS = [
  ["loggedAt", "Logged At (UTC)"],
  ["txId", "Algorand Transaction ID"],
  ["payerAddress", "Payer Address"],
  ["payToAddress", "Pay-To Address"],
  ["amount", "Amount (base units)"],
  ["asset", "Asset"],
  ["network", "Network"],
  ["attribution", "Attribution"],
  ["verifyUrl", "Explorer URL"],
];

const PROOF_COLUMNS = [
  ["leafIndex", "Leaf Index"],
  ["leafHash", "Leaf Hash (SHA-256)"],
];

export function csvMetaLines(vm) {
  const lines = [
    csvCommentLine(`# Certificate ${vm.certificateId} -- ${vm.serviceName} -- ${vm.dateRangeLabel}`),
    csvCommentLine(`# Report hash (SHA-256): ${vm.hash}`),
  ];
  if (vm.merkleRoot) {
    lines.push(
      csvCommentLine(`# Merkle root (${vm.transactionCount.toLocaleString()} transactions): ${vm.merkleRoot}`),
      csvCommentLine(
        `# Each row below includes its own leaf index, leaf hash, and Merkle proof (JSON) --` +
          ` recompute sha256("00"+canonical-json(row)) and walk the proof to confirm that row` +
          ` against the Merkle root above without needing any other row.`
      )
    );
  }
  lines.push(
    csvCommentLine(`# Anchored at Algorand txn: ${vm.anchorTxId} (${vm.networkLabel})`),
    csvCommentLine(`# This CSV is a full, unsampled export of the same ledger covered by the hash above.`)
  );
  return lines;
}

export function csvHeaderLine({ withProof }) {
  const columns = withProof ? [...BASE_COLUMNS, ...PROOF_COLUMNS, ["proof", "Merkle Proof (JSON)"]] : BASE_COLUMNS;
  return columns.map(([, label]) => csvEscape(label)).join(",");
}

export function csvRowLine(t, { withProof }) {
  const cells = BASE_COLUMNS.map(([key]) => csvEscape(t[key]));
  if (withProof) {
    cells.push(csvEscape(t.leafIndex), csvEscape(t.leafHash), csvEscape(JSON.stringify(t.proof || [])));
  }
  return cells.join(",");
}
