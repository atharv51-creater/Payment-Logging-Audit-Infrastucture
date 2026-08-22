// src/hash.js
//
// The whole trust story of a certificate rests on ONE property: the same
// report data must always produce the same hash, no matter how it was
// assembled or re-fetched later. JSON.stringify alone doesn't guarantee
// that -- object key order isn't part of JSON's meaning, but it DOES change
// the resulting string (and therefore a naive hash of it). canonicalize()
// sorts keys recursively so that never matters.
//
// This is deliberately dependency-free (no external "canonical JSON"
// package) -- the algorithm is small enough to read in one sitting, which
// matters for something a judge (or an auditor) might want to verify by
// eye, not just trust.

import { createHash } from "node:crypto";

export function canonicalize(value) {
  if (value === null || value === undefined) return "null";

  // BUG FIX (post-audit): a bare `Date` has no own enumerable properties,
  // so before this check it fell through to the generic object branch
  // below and canonicalized to the literal string "{}" -- identical
  // output for every Date, meaning two reports differing only by a
  // timestamp field would hash the SAME, and the actual timestamp would
  // be silently erased from the hash entirely. Not reachable today (every
  // field that reaches this function is a plain string pulled from
  // SQLite -- see routes/certificates.js), but this is the one function
  // the whole certificate/anchor trust model rests on, so it shouldn't
  // depend on that staying true forever. toISOString() is deterministic
  // and unambiguous (fixed UTC offset, fixed precision, no locale).
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }

  // BUG FIX (post-audit): Buffer/TypedArray instances are `typeof
  // "object"` but `Array.isArray()` is false for them, so they used to
  // fall into the generic object branch below, which serializes them as
  // `{"0":1,"1":2,...}` with keys sorted LEXICOGRAPHICALLY as strings --
  // so index "10" sorts before "2" -- garbling byte order for anything
  // longer than 9 bytes instead of preserving it. Routing through
  // Array.from() reuses the array branch, which preserves actual element
  // order (no sorting at all).
  if (ArrayBuffer.isView(value)) {
    return canonicalize(Array.from(value));
  }

  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(",")}]`;
  }

  if (typeof value === "object") {
    // BUG FIX (post-audit): keys whose value is `undefined` are now
    // dropped before sorting/serializing instead of being kept and
    // recursed into (which produced `"key":null`, since canonicalize()
    // collapses null/undefined together above). That collapsing is fine
    // for an ARRAY element or a top-level value -- it matches
    // JSON.stringify's own behavior there -- but for an OBJECT KEY,
    // native JSON.stringify omits the key entirely when its value is
    // undefined rather than emitting `"key":null`. Filtering here brings
    // canonicalize() back in line with that native JSON semantics instead
    // of silently inventing a `null` that was never actually present.
    // Every field that reaches this function today is populated with an
    // explicit `null` rather than left `undefined` (see e.g. `dateFrom:
    // from || null` in routes/certificates.js), so this isn't reachable
    // yet either -- same reasoning as the two fixes above.
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`);
    return `{${parts.join(",")}}`;
  }

  // Primitives (string, number, boolean) -- JSON.stringify already gives a
  // stable representation for these on its own.
  return JSON.stringify(value);
}

export function sha256Hex(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

// Convenience: canonicalize + hash in one step, and return both -- callers
// (routes/certificates.js) need the canonical string itself to store
// verbatim (so it can be re-served byte-for-byte later), not just the hash.
export function hashReport(reportData) {
  const canonical = canonicalize(reportData);
  return { canonical, hash: sha256Hex(canonical) };
}
