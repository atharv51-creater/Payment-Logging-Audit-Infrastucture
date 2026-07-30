# PayAudit — dashboard + backend

Zero-dependency x402/Algorand payment-audit ledger, now with a browser dashboard
served from the same Node process (no CORS setup needed).

## Files
- `payaudit.js` — the backend (Node built-ins only). Serves the API **and**
  the dashboard.
- `public/index.html` — the dashboard (single HTML file, inline CSS/JS).

## Run

```bash
node payaudit.js
# or, to also fire the built-in CLI demo on boot:
node payaudit.js demo
```

Then open **http://localhost:4021/** in a browser.

## What the dashboard does
- **Run the payment flow** — fires the real 402 → sign → verify → settle →
  log sequence against this server's `/v1/log` endpoint (client signing is
  simulated in the browser, same as the CLI demo — swap in a real signer for
  production).
- **Ledger** — pulls `GET /v1/audit` and renders each entry as a receipt,
  with a hash-chain tape connecting entries so you can see the linkage.
- **Verify chain integrity** — calls `GET /v1/audit/verify-chain` and stamps
  the result.
- **API base field** (footer) — only needed if you host the HTML somewhere
  other than this server's own origin; otherwise leave blank.

## Notes
- `FACILITATOR_MODE=mock` (default) needs no funded wallet or network.
  Switch to `FACILITATOR_MODE=live` with a real `@x402/avm`-signed payload
  to settle against Algorand Testnet/Mainnet via `FACILITATOR_URL`.
- The ledger is a single JSON file (`payaudit-ledger.json`) — swap for
  SQLite/Postgres before treating this as anything beyond a prototype.
