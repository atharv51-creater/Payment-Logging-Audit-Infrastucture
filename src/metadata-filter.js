// src/metadata-filter.js
//
// Stands between "whatever a logging client chose to send in POST /log's
// metadata body" (see routes/log.js -- it's caller-supplied and
// unvalidated) and any response that leaves the server through a
// free/public-facing route. /audit/lookup and /audit/report both build
// their receipts through this, so a logged transaction's metadata is
// never echoed back wholesale -- only the keys an admin has explicitly
// allowlisted (see the metadata_allowlist table in db.js, and the
// GET/POST/DELETE /admin/metadata-allowlist routes + scripts/metadata-
// allowlist.js for managing it).
//
// Fails closed on purpose: missing/malformed metadata, or an empty
// allowlist, both resolve to {} rather than throwing or falling back to
// "just show everything."

import { getMetadataAllowlist } from "./db.js";

export function filterMetadataForPublic(metadata) {
  if (!metadata || typeof metadata !== "object") return {};

  const allowed = new Set(getMetadataAllowlist.all());
  const out = {};
  for (const key of Object.keys(metadata)) {
    if (allowed.has(key)) out[key] = metadata[key];
  }
  return out;
}
