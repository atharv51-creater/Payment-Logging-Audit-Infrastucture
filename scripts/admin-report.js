#!/usr/bin/env node
// scripts/admin-report.js
//
// CLI smoke test for GET /audit/report's admin-authenticated path (the
// cross-service view -- see src/routes/audit.js and requireAdmin() in
// src/routes/admin.js). No signing, no session, no challenge -- this is
// genuinely just X-Admin-Key on a GET, same trust model as the
// revoke/approve/block actions in scripts/admin-action.js, so this script
// is the same thin wrapper those get, not because the request is complex
// but for parity: every server-side capability gets an equivalent CLI
// entry point, so "curl it yourself" isn't the odd one out.
//
// Usage:
//   node scripts/admin-report.js [service_name] [server-url]
//
// Examples:
//   node scripts/admin-report.js                              # every service
//   node scripts/admin-report.js apples                        # just "apples"
//   node scripts/admin-report.js apples http://localhost:3000
//
// Reads ADMIN_API_KEY from .env (same as scripts/admin-action.js) -- never
// pass it on the command line, it'd land in shell history the same way a
// mnemonic would.
import "dotenv/config";

const SERVER = process.env.SERVER_URL || "http://localhost:3000";
const ADMIN_KEY = process.env.ADMIN_API_KEY;

const [, , serviceNameArg, serverUrlArg] = process.argv;
const serverUrl = serverUrlArg || SERVER;

if (!ADMIN_KEY) {
  console.error("ADMIN_API_KEY is not set in .env -- admin routes are disabled until it is.");
  process.exit(1);
}

const path = serviceNameArg
  ? `/audit/report?service=${encodeURIComponent(serviceNameArg)}`
  : "/audit/report";

console.log(
  serviceNameArg
    ? `Fetching admin report for "${serviceNameArg}" from ${serverUrl} ...\n`
    : `Fetching admin report for ALL services from ${serverUrl} ...\n`
);

const res = await fetch(`${serverUrl}${path}`, {
  headers: { "X-Admin-Key": ADMIN_KEY },
});
const body = await res.json();
if (!res.ok) {
  console.error(`Report request failed (${res.status}):`, body.error);
  process.exit(1);
}

console.log(JSON.stringify(body, null, 2));
