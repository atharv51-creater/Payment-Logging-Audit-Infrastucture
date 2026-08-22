#!/usr/bin/env node
// scripts/check-client-build-freshness.js
//
// Fails loudly if anything under client/ (source files, package.json, or
// package-lock.json) has been modified more recently than the built output
// in public/js/. Exists because Docker never rebuilds client/ itself --
// it's excluded via .dockerignore, and `docker compose up -d --build` just
// copies whatever's already sitting in public/js (see DEPLOYMENT.md step
// 3/4). Nothing catches a forgotten `npm run build` before this script.
//
// Usage:
//   node scripts/check-client-build-freshness.js
//   npm run check-client-build
//
// Exit code 0 = public/js is current, safe to deploy.
// Exit code 1 = stale (or never built) -- prints exactly what to run.
//
// Read-only: only stats mtimes, touches nothing.

import { readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, extname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_DIR = join(ROOT, "client");
const OUTPUT_DIR = join(ROOT, "public", "js");
const rel = (p) => relative(ROOT, p);

// Recursively collect { path, mtimeMs } for every file under dir, skipping
// node_modules.
function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full));
    } else {
      out.push({ path: full, mtimeMs: statSync(full).mtimeMs });
    }
  }
  return out;
}

// --- Anything that should trigger a rebuild if it changes ------------------
const sourceFiles = [
  ...walk(join(CLIENT_DIR, "src")),
  ...["vite.config.js", "package.json", "package-lock.json"]
    .map((f) => join(CLIENT_DIR, f))
    .filter(existsSync)
    .map((path) => ({ path, mtimeMs: statSync(path).mtimeMs })),
];

if (sourceFiles.length === 0) {
  console.error(`✖ No client source found under ${rel(CLIENT_DIR)} -- nothing to check.`);
  process.exit(1);
}

// --- The bundle Express actually serves -------------------------------------
const outputFiles = walk(OUTPUT_DIR).filter((f) => extname(f.path) === ".js");

if (outputFiles.length === 0) {
  console.error(
    `\n✖ ${rel(OUTPUT_DIR)} has no built JS at all -- this has never been built.\n\n` +
      `  cd client\n` +
      `  npm install\n` +
      `  npm run build\n`
  );
  process.exit(1);
}

const newestSource = sourceFiles.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
const newestOutput = outputFiles.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));

if (newestSource.mtimeMs > newestOutput.mtimeMs) {
  console.error(
    `\n✖ STALE CLIENT BUNDLE -- do not deploy yet.\n\n` +
      `  ${rel(newestSource.path)}\n` +
      `  is newer than the built output:\n` +
      `  ${rel(newestOutput.path)}\n\n` +
      `  Docker will NOT rebuild client/ for you (it's excluded via\n` +
      `  .dockerignore). Rebuild manually first:\n\n` +
      `  cd client\n` +
      `  npm install\n` +
      `  npm run build\n` +
      `  cd ..\n\n` +
      `  Then re-run this check.\n`
  );
  process.exit(1);
}

console.log(`✓ Client bundle is up to date -- ${rel(newestOutput.path)} is newer than all client/ source. Safe to deploy.`);
process.exit(0);
