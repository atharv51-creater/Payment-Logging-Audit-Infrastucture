# client/ build fix + npm audit triage

## The build itself (bug #1 from the audit: reports.js was never built)

`client/src/pages/reports.js` was always correct source -- it was never
compiled to `public/js/reports.js` because `vite build` failed. The
transitive dependency `@algorandfoundation/xhd-wallet-api` (pulled in by
the Pera/Defly/Lute wallet SDKs, used for ARC-52 HD key derivation)
imports Node's `crypto` module directly:

```js
import { createHash, createHmac } from "crypto";
```

Vite's dev server silently externalizes that with a warning; Rollup's
production build hard-fails on it (`"createHash" is not exported by
"__vite-browser-external"`). Fix: added `vite-plugin-node-polyfills` to
`client/vite.config.js`, scoped to just `crypto`/`buffer`/`stream`/`util`
(not polyfilling everything Node has, only what this dependency chain
actually touches). Recorded in `client/package.json` +
`client/package-lock.json` so a fresh `npm install && npm run build`
reproduces this without anyone re-discovering the fix.

Rebuilding also regenerated `login.js`/`register.js`, which fixed a
second, unrelated bug for free: the previously-shipped bundles were stale
and had silently dropped `disconnectWallet()` from their imports (the
"disconnect" button only reset UI state, never actually told the wallet
SDK to disconnect or cleared `localStorage`). Current source was already
correct; the *shipped bundle* just predated it.

Old chunk files from the pre-fix build
(`wallet-connect-BNFKwHMm.js`, `App-58ab7d48-CMx6y4gl.js`,
`App-7d8df221-KiIyXlOF.js`) were deleted -- `emptyOutDir: false` in
`vite.config.js` is intentional (public/js/ has hand-written files it
must not wipe), but that also means Vite never cleans up orphaned chunks
from old builds. No current bundle references those hashes; confirmed by
grepping `chunks/[A-Za-z0-9_-]*\.js` refs in the new login/register/reports
output before deleting.

## npm audit findings

**Root project (`npm audit` at repo root):** `fast-uri` 3.0.0-3.1.4
(high, host-confusion via backslash authority). Already resolved --
`npm audit fix` bumped it to 3.1.5 and that's reflected in the root
`package-lock.json`. Nothing outstanding here.

**`client/` (`npm audit` inside client/):** three findings.

- `esbuild` <=0.24.2 (moderate) / `vite` <=6.4.2 -- the advisory is
  about the Vite *dev server* accepting arbitrary requests from any
  website. This project has no dev server (`client/vite.config.js` says
  so explicitly -- it's `vite build` only, never `vite dev`/`serve`).
  Confirmed `esbuild` doesn't appear anywhere in the shipped
  `public/js/*` output -- it's a build-time-only tool. Real-world
  exposure here is effectively zero. The only fix path is `npm audit fix
  --force`, which bumps to Vite 8 -- a breaking major version change to
  the actual bundler config, for a vulnerability class this project
  isn't exposed to. Left as-is deliberately; revisit if this workspace
  ever grows a dev server.

- `bn.js` <4.12.3 (moderate, infinite-loop DoS in modular reduction) and
  `ws` 7.0.0-7.5.10 (high, memory-exhaustion DoS) -- both transitive,
  both pulled in by the deprecated WalletConnect v1 SDK stack that
  `@blockshake/defly-connect` still depends on (see the `npm warn
  deprecated @walletconnect/...` lines from `npm install` -- upstream
  hasn't migrated to WalletConnect v2). `npm audit` reports "No fix
  available" for both because the deprecated intermediate packages pin
  old ranges that were never patched -- there's no compatible bump
  *within* WalletConnect v1's own declared semver ranges.

  Added `overrides` to `client/package.json` to force both regardless of
  what the deprecated packages ask for:
  ```json
  "overrides": {
    "bn.js": "^4.12.3",
    "ws": "^8.17.1"
  }
  ```
  This is lower-risk than it might look: other branches of this exact
  dependency tree (`elliptic`, `browserify-rsa`, `browserify-sign`,
  `xhd-wallet-api`, and `viem`'s own `ws`) already resolve to newer
  major versions of these same two packages and work fine, so the API
  surface WalletConnect v1 needs is very likely still there. Grepping the
  shipped bundle for `ws`-server-specific internals (`perMessageDeflate`,
  `Sec-WebSocket-Key`, etc.) found none -- the browser bundle almost
  certainly uses the native `WebSocket` API and never exercises the `ws`
  package's own vulnerable code path at runtime, for whatever that's
  worth. `bn.js`'s own method names (`egcd`, `ishrn`, `umod`, `invm`,
  ...) *do* appear in the shipped bundle, so that one has real
  browser-side reach.

  **This override needs one more `npm install && npm run build` cycle
  to actually take effect** -- editing `package.json` alone doesn't
  regenerate `package-lock.json`'s resolved versions, and that requires
  npm actually reaching the registry, which isn't possible from this
  sandboxed environment. If the build fails after this change, the
  override is the first thing to suspect -- delete it and rebuild.
