// Mounts the REAL auditRouter (unmodified import from src/routes/audit.js)
// in a minimal Express app, and hits GET /audit/report over real HTTP with
// a real X-Admin-Key header -- exercising the actual route handler and the
// actual (now-patched) buildReportPayload(), not a mirror of it.
import express from "express";
import { auditRouter } from "../src/routes/audit.js";

process.env.ADMIN_API_KEY = "test-admin-key-123";

const app = express();
app.use(express.json());
app.use(auditRouter);

const server = app.listen(3912, async () => {
  try {
    const res = await fetch("http://localhost:3912/audit/report?service=precision-test-svc", {
      headers: { "X-Admin-Key": "test-admin-key-123" },
    });
    const body = await res.json();
    console.log("HTTP status:", res.status);
    console.log("totalsByAsset from LIVE /audit/report response:", JSON.stringify(body.totalsByAsset));
    console.log("transactionCount:", body.transactionCount);

    const trueSum = (9007199254740992n + 1n + 1n + 1n).toString();
    console.log("expected exact sum:", trueSum);
    console.log("MATCH:", body.totalsByAsset.USDC === trueSum);
    console.log("type of totalsByAsset.USDC:", typeof body.totalsByAsset.USDC);
  } finally {
    server.close();
  }
});
