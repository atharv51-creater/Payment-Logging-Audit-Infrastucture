#!/usr/bin/env node
// scripts/metadata-allowlist.js
//
// Thin CLI over the metadata-allowlist admin routes (src/routes/admin.js).
// The allowlist controls which keys inside a logged payment's `metadata`
// object /audit/lookup and /audit/report are ever allowed to hand back
// (see src/metadata-filter.js) -- anything not on this list is stripped
// before either response leaves the server, no matter what a logging
// client chose to send in POST /log's metadata body.
//
// Usage:
//   node scripts/metadata-allowlist.js list
//   node scripts/metadata-allowlist.js add <key>
//   node scripts/metadata-allowlist.js remove <key>
//
// Examples:
//   node scripts/metadata-allowlist.js list
//   node scripts/metadata-allowlist.js add endpoint
//   node scripts/metadata-allowlist.js remove route
import "dotenv/config";

const SERVER = process.env.SERVER_URL || "http://localhost:3000";
const ADMIN_KEY = process.env.ADMIN_API_KEY;

const [, , action, key] = process.argv;
const ACTIONS = ["list", "add", "remove"];

if (!ADMIN_KEY) {
  console.error("ADMIN_API_KEY is not set in .env -- admin routes are disabled until it is.");
  process.exit(1);
}

if (!action || !ACTIONS.includes(action) || ((action === "add" || action === "remove") && !key)) {
  console.error("Usage:");
  console.error("  node scripts/metadata-allowlist.js list");
  console.error("  node scripts/metadata-allowlist.js add <key>");
  console.error("  node scripts/metadata-allowlist.js remove <key>");
  process.exit(1);
}

const method = action === "list" ? "GET" : action === "add" ? "POST" : "DELETE";
const path =
  action === "list" ? "/admin/metadata-allowlist" : `/admin/metadata-allowlist/${encodeURIComponent(key)}`;

const res = await fetch(`${SERVER}${path}`, {
  method,
  headers: { "X-Admin-Key": ADMIN_KEY },
});
const body = await res.json();
if (!res.ok) {
  console.error(`Failed (${res.status}):`, body.error);
  process.exit(1);
}
console.log(body);
