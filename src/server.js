// server.js
// Entry point. This is where the "insert coin" behavior actually gets
// attached to specific routes — everything else in src/routes/ is just
// normal Express code that doesn't know or care about payments.

import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import { paymentMiddleware } from "@x402-avm/express";
import { x402ResourceServer, HTTPFacilitatorClient } from "@x402-avm/core/server";
import { registerExactAvmScheme } from "@x402-avm/avm/exact/server";

import { NETWORKS, mainnetEnabled } from "./networks.js";
import { logRouter } from "./routes/log.js";
import { auditRouter } from "./routes/audit.js";
import { servicesRouter } from "./routes/services.js";
import { authRouter } from "./routes/auth.js";
import { adminRouter } from "./routes/admin.js";
import { dashboardRouter } from "./routes/dashboard.js";
import { certificatesRouter } from "./routes/certificates.js";
import { autoLogSettlement } from "./middleware/auto-log-settlement.js";
import { requireRegisteredServiceName, requireApprovedService } from "./services.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;
const PAY_TO_ADDRESS = process.env.RESOURCE_SERVER_ALGORAND_ADDRESS;

// Mainnet is entirely OPT-IN. If this var isn't set, nothing below changes
// behavior at all -- routes accept testnet payments only, same as before.
// MAINNET_ENABLED now comes from networks.js's mainnetEnabled() (single
// source of truth) instead of being computed locally here -- src/anchor.js
// and src/routes/certificates.js need this exact same check for mainnet
// certificate anchoring, and used to have no way to see it at all.
const PAY_TO_ADDRESS_MAINNET = process.env.RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET;
const MAINNET_ENABLED = mainnetEnabled();

const FACILITATOR_URL = process.env.FACILITATOR_URL || "https://facilitator.goplausible.xyz";

if (!PAY_TO_ADDRESS) {
  console.error(
    "Missing RESOURCE_SERVER_ALGORAND_ADDRESS in .env — this is the testnet " +
    "address that receives payment for your audit endpoints. Copy .env.example to .env and fill it in."
  );
  process.exit(1);
}

// CORS origin is configurable via CORS_ORIGIN so this server can actually be
// deployed (mainnet or not) without a code change. Comma-separated list,
// e.g. "https://dashboard.example.com,https://staging.example.com" -- lets
// a real deployment allow prod + staging frontends at once. Defaults to the
// Vite dev server's origin so local `npm run dev` keeps working exactly as
// before if CORS_ORIGIN is left unset.
const CORS_ORIGINS = (process.env.CORS_ORIGIN || "http://localhost:5173")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const app = express();

// Running behind a reverse proxy (nginx) in production -- trust the first
// hop so req.ip / req.secure / X-Forwarded-* resolve to the real client
// instead of the proxy's own loopback address. Harmless locally (no proxy
// in front during `npm run dev`, so this just never gets exercised).
app.set("trust proxy", 1);

app.use(express.json());
app.use(
  cors({
    origin(origin, callback) {
      // Requests with no Origin header (curl, server-to-server calls, the
      // CLI scripts in scripts/, same-origin requests for the static files
      // served below) aren't cross-origin at all -- always allow those.
      if (!origin || CORS_ORIGINS.includes(origin)) return callback(null, true);
      callback(new Error(`Origin "${origin}" is not allowed by CORS_ORIGIN`));
    },
    exposedHeaders: "*",
    allowedHeaders: "*",
  })
);
app.use(express.static(path.join(__dirname, "..", "public")));

// Reads the settlement receipt off any request that actually paid one of
// your x402-gated routes and logs it automatically. Registered globally and
// early -- it's a no-op on requests that never went through a payment.
app.use(autoLogSettlement);

// Builds the `accepts` config for a route: testnet is always offered
// (unchanged from before). Mainnet is appended ONLY if
// RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET is set in .env.
//
// mainnetPrice defaults to the same value as `price` -- but while testing
// against real mainnet funds, pass a much smaller override (see
// MAINNET_TEST_PRICE below) so real-money smoke tests don't cost the full
// production price.
function acceptsFor(price, mainnetPrice = price) {
  const options = [
    {
      scheme: "exact",
      network: NETWORKS.testnet.caip2,
      payTo: PAY_TO_ADDRESS,
      price,
    },
  ];
  if (MAINNET_ENABLED) {
    options.push({
      scheme: "exact",
      network: NETWORKS.mainnet.caip2,
      payTo: PAY_TO_ADDRESS_MAINNET,
      price: mainnetPrice,
    });
  }
  // A single object (not an array) when only one network is offered --
  // this matches the exact shape the original code used, so nothing about
  // the testnet-only path changes structurally.
  return options.length === 1 ? options[0] : options;
}

// Set MAINNET_TEST_PRICE=true in .env while you're doing real-money mainnet
// smoke tests, so every route charges the smallest possible USDC unit
// ($0.000001, i.e. 1 atomic unit at USDC's 6 decimals) on mainnet instead of
// its real price. Testnet prices are untouched either way. Flip this back
// off (or unset it) before actually launching -- it's a testing knob, not a
// production price.
const MAINNET_TEST_PRICE = process.env.MAINNET_TEST_PRICE === "true";
const TEST_PRICE = "$0.000001";

// --- Which routes cost money, and how much ---------------------------------
// Keep prices small and pay-per-use, per the hackathon rules — no subscriptions.
const protectedRoutes = {
  "POST /log": {
    accepts: acceptsFor("$0.01", MAINNET_TEST_PRICE ? TEST_PRICE : undefined),
    description: "Log a verified payment event for later audit/reporting",
  },
  // GET /audit/lookup and GET /audit/report used to be priced here
  // ($0.02 / $0.05). Both are free now -- see src/routes/audit.js for how
  // each is scoped instead: lookup requires a specific (unguessable) tx_id,
  // report requires either your own session or an admin key.
  "GET /audit/certificate": {
    accepts: acceptsFor("$0.10", MAINNET_TEST_PRICE ? TEST_PRICE : undefined),
    description: "Generate a hash-anchored audit certificate for a service over a date range",
  },
};

const facilitatorClient = new HTTPFacilitatorClient({ url: FACILITATOR_URL });

// The facilitator client alone only knows how to talk to the facilitator over
// HTTP — it doesn't know how to verify/settle an "exact" payment on Algorand.
// That's a separate registration step against the resource server. One call
// covers all Algorand networks (testnet and mainnet alike).
const resourceServer = new x402ResourceServer(facilitatorClient);
registerExactAvmScheme(resourceServer);

app.use(paymentMiddleware(protectedRoutes, resourceServer));

// --- Free routes -------------------------------------------------------------
app.get("/health", (_req, res) =>
  res.json({ status: "ok", mainnetEnabled: MAINNET_ENABLED })
);
app.use(logRouter);
app.use(servicesRouter);
app.use(authRouter);
app.use(adminRouter); // gated by its own requireAdmin (ADMIN_API_KEY) middleware, not x402 payment
app.use(dashboardRouter); // gated by its own requireSession middleware, not x402 payment

// --- Paid routes (handlers run only after payment is verified above) -------
app.use(auditRouter);
// certificatesRouter mixes ONE paid route (GET /audit/certificate, priced
// above) with ONE free route (GET /certificates/:id, the public
// verification lookup) -- the payment middleware only enforces payment for
// paths it was configured with, so the free route passes through untouched.
app.use(certificatesRouter);

// --- Central error handler (post-audit) -------------------------------------
// Express only reaches a 4-arg middleware like this one when something
// upstream calls next(err) -- which routes/certificates.js's asyncRoute()
// wrapper now does for every error an async handler throws, instead of
// letting it become an unhandled rejection (see that file for why an
// unhandled rejection was crashing the whole process, not just failing one
// request). MUST be registered last, after every other app.use()/route.
//
// Kept deliberately generic: log the full error server-side for debugging,
// but never echo err.stack (or any other internal detail beyond a short
// message) back to the client -- this is a public-facing server and some
// of these routes are unauthenticated by design.
app.use((err, req, res, _next) => {
  console.error(`Unhandled error on ${req.method} ${req.originalUrl}:`, err);
  if (res.headersSent) return res.end(); // response already streaming (e.g. CSV export) -- just stop
  res.status(500).json({ error: "Internal server error", reason: err.message });
});

app.listen(PORT, () => {
  console.log(`Payment audit service listening on http://localhost:${PORT}`);
  console.log(`Testnet pay-to: ${PAY_TO_ADDRESS}`);
  if (MAINNET_ENABLED) {
    console.log(`Mainnet pay-to: ${PAY_TO_ADDRESS_MAINNET}  <-- REAL MONEY, real settlement`);
    // Payments and certificate anchoring are gated independently (see
    // src/anchor.js) -- it's entirely possible to have mainnet payments on
    // without mainnet anchoring configured. Flag that combination loudly at
    // startup instead of letting the first mainnet certificate request
    // discover it as a 403.
    if (!process.env.RESOURCE_SERVER_ALGORAND_PRIVATE_KEY_MAINNET) {
      console.log(
        `  ⚠️  RESOURCE_SERVER_ALGORAND_PRIVATE_KEY_MAINNET is NOT set -- mainnet payments will ` +
        `work, but GET /audit/certificate?network=mainnet will be rejected until it's set too.`
      );
    }
  } else {
    console.log(`Mainnet: disabled (set RESOURCE_SERVER_ALGORAND_ADDRESS_MAINNET in .env to enable)`);
  }
  console.log(`Facilitator: ${FACILITATOR_URL}`);
  console.log(
    process.env.ADMIN_API_KEY
      ? `Admin routes: enabled (POST /admin/services/:name/revoke|reassign)`
      : `Admin routes: disabled (set ADMIN_API_KEY in .env to enable)`
  );
  console.log(
    `Allowlist mode (REQUIRE_REGISTERED_SERVICE): ${requireRegisteredServiceName() ? "ON (default) -- /log rejects unregistered service_names" : "off -- /log accepts unregistered names as \"unverified\""}`
  );
  console.log(
    `Approval mode (REQUIRE_APPROVED_SERVICE): ${requireApprovedService() ? "ON (default) -- /log requires admin approval, not just registration" : "off -- registration alone is enough for /log"}`
  );
});
