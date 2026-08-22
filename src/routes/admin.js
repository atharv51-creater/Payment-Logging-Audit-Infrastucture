// src/routes/admin.js
//
// Three admin actions, two different trust models:
//
// - revoke, approve, block: the admin key ALONE is sufficient for these
//   three. None of them can ever cause a false attribution -- revoke and
//   block only take permission/registration AWAY (worst case of a leaked
//   key is a legitimate client getting locked out, which is recoverable:
//   they re-register and/or get re-approved), and approve only grants
//   permission to use an identity that's ALREADY been cryptographically
//   proven by that client's own signature. The admin key decides who gets
//   let in; it never decides who owns what.
//
// - reassign: the admin key is NOT sufficient by itself, and deliberately
//   so. It only bypasses the "already registered to someone else" 409 lock
//   that registerService() would otherwise enforce -- the caller still has
//   to supply a valid signature proving pay_to_address's own private key
//   signed the challenge, exactly like normal registration. See the long
//   comment on reassignService() in services.js for why: a static API key
//   must never be enough, by itself, to decide who a service_name belongs
//   to -- that would make ADMIN_API_KEY leaking a way to silently redirect
//   EVERY company's attribution, not just squat one name the way a stolen
//   wallet key could.
//
// Nothing here is reachable unless ADMIN_API_KEY is set in .env. No default,
// no "admin123" fallback -- an unset key disables the whole router rather
// than silently running with a guessable one.

import { Router } from "express";
import { timingSafeEqual } from "node:crypto";
import { revokeService, reassignService, approveService, blockService } from "../services.js";
import {
  getAllServices,
  getAdminActions,
  getMetadataAllowlist,
  addMetadataAllowlistKey,
  removeMetadataAllowlistKey,
} from "../db.js";

export const adminRouter = Router();

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  // Different-length buffers would make timingSafeEqual throw, and the
  // length mismatch itself is already a fine thing to leak (it doesn't
  // narrow down *which* characters are right) -- unlike a byte-by-byte
  // early-exit comparison, which would.
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// Exported (not just used locally) so routes/audit.js can gate the
// admin-only "all services" report path with the exact same check --
// one X-Admin-Key definition, not two copies that could drift apart.
export function requireAdmin(req, res, next) {
  const configuredKey = process.env.ADMIN_API_KEY;
  if (!configuredKey) {
    return res.status(503).json({
      error: "Admin routes are disabled -- set ADMIN_API_KEY in .env to enable them.",
    });
  }

  const provided = req.headers["x-admin-key"];
  if (!provided || !safeEqual(provided, configuredKey)) {
    return res.status(401).json({ error: "Missing or invalid X-Admin-Key header" });
  }

  next();
}

adminRouter.use("/admin", requireAdmin);

// GET /admin/services
// GET /admin/services?status=pending   -- registered, never reviewed
// GET /admin/services?status=approved  -- currently approved
// GET /admin/services?status=blocked   -- explicitly blocked (was approved, or never was)
// Every currently-registered service_name -> address binding, plus its
// approval state. Useful both for spotting a squat (a name that looks like
// a real, known company but was registered minutes ago) and for reviewing
// who's waiting to be let in under approval mode.
//
// BUG FIX: this used to filter on the `approved` boolean alone, which meant
// ?status=pending also silently returned every BLOCKED service (approved=0
// either way -- see the `status` column migration in db.js for why those two
// cases used to be indistinguishable). Filtering on the explicit `status`
// column now tells them apart.
adminRouter.get("/admin/services", (req, res) => {
  const all = getAllServices.all();
  const status = req.query?.status;
  const filtered =
    status === "pending" || status === "approved" || status === "blocked"
      ? all.filter((s) => s.status === status)
      : all;
  res.json({ services: filtered });
});

// GET /admin/actions
// Audit trail of every revoke/reassign/approve/block an admin has ever performed.
adminRouter.get("/admin/actions", (_req, res) => {
  res.json({ actions: getAdminActions.all() });
});

// POST /admin/services/:name/revoke
// Body: { reason? }
// Deletes the registration outright, freeing the name up to be registered
// again (by anyone -- including, hopefully, its real owner right after
// this). Use when there's a clear squat and no verified address to hand
// the name to yet.
adminRouter.post("/admin/services/:name/revoke", (req, res) => {
  const result = revokeService({
    service_name: req.params.name,
    reason: req.body?.reason,
  });
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json({ status: "revoked", removed: result.removed });
});

// POST /admin/services/:name/reassign
// Body: { pay_to_address, signature, reason? }
// Rebinds the name to pay_to_address -- but ONLY if `signature` proves
// pay_to_address's own private key signed registrationChallenge(name,
// pay_to_address) (see GET /services/challenge). The admin key bypasses the
// normal "already taken" 409 lock; it does NOT let anyone assert an
// attribution nobody actually proved. Get the real owner to sign first.
adminRouter.post("/admin/services/:name/reassign", (req, res) => {
  const result = reassignService({
    service_name: req.params.name,
    pay_to_address: req.body?.pay_to_address,
    signature: req.body?.signature,
    reason: req.body?.reason,
  });
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json({ status: "reassigned", service: result.service });
});

// POST /admin/services/:name/approve
// Body: { reason? }
// The hand-pick step for REQUIRE_APPROVED_SERVICE mode: grants a
// registered service_name permission to actually use /log. 404s if the
// name hasn't registered yet -- approval sits on top of registration, it
// can't create a binding by itself.
adminRouter.post("/admin/services/:name/approve", (req, res) => {
  const result = approveService({
    service_name: req.params.name,
    reason: req.body?.reason,
  });
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json({ status: "approved", service: result.service });
});

// GET /admin/metadata-allowlist
// Which metadata keys /audit/lookup and /audit/report are currently
// allowed to expose (see src/metadata-filter.js). Everything else in a
// logged transaction's metadata is stripped before either response goes
// out, no matter what a logging client originally sent.
adminRouter.get("/admin/metadata-allowlist", (_req, res) => {
  res.json({ allowlist: getMetadataAllowlist.all() });
});

// POST /admin/metadata-allowlist/:key
// Adds a key to the allowlist. Idempotent -- adding a key that's already
// allowed just returns the unchanged list rather than erroring.
adminRouter.post("/admin/metadata-allowlist/:key", (req, res) => {
  const { key } = req.params;
  addMetadataAllowlistKey.run(key);
  res.json({ status: "added", key, allowlist: getMetadataAllowlist.all() });
});

// DELETE /admin/metadata-allowlist/:key
// Removes a key. Idempotent the same way -- removing a key that was never
// allowed just returns the unchanged list.
adminRouter.delete("/admin/metadata-allowlist/:key", (req, res) => {
  const { key } = req.params;
  removeMetadataAllowlistKey.run(key);
  res.json({ status: "removed", key, allowlist: getMetadataAllowlist.all() });
});

// POST /admin/services/:name/block
// Body: { reason? }
// The "block" counterpart to approve -- revokes permission to use /log
// WITHOUT touching the registration. A blocked client stays registered
// (their wallet binding is untouched) and can be re-approved later without
// re-registering. Use revoke instead if you want the registration gone
// entirely.
adminRouter.post("/admin/services/:name/block", (req, res) => {
  const result = blockService({
    service_name: req.params.name,
    reason: req.body?.reason,
  });
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json({ status: "blocked", service: result.service });
});
