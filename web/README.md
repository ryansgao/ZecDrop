# web — send (/s) and claim (/c) pages

Static pages, strict CSP, no third-party script (FORMAT-v1 sections 1–5; design sections 2 and 2b).
`web/probe/` is the separate week-0 phone probe and is not part of this.

## Run

```bash
npm install                 # @playwright/test 1.65.2 + @scure/base 2.4.0, local only
npm test                    # 18 unit tests (node:test) + 15 end-to-end tests (Playwright, system Chromium), ~15 s
node dev-server.mjs         # starts services/dev.mjs (mock attestor + key service) and serves http://127.0.0.1:8790
LIGHTWALLETD_URL=http://127.0.0.1:<port> node dev-server.mjs   # also claim in the browser (gRPC-web server)
npm run build               # static deploy in dist/ (pages + seal bundle + card WASM + _headers/_redirects)
```

Needs `npm install` in `services/attestor` and `services/keyservice` first. Chromium: `/usr/bin/chromium`
(override with `CHROMIUM_PATH`). E2E port 18790 (`E2E_PORT`; set another when something else holds it).
From a clean checkout (no `packages/card/target/release/zcard`), `/api/config` reports `devCardCli: false` and the
CLI-fallback test is skipped with that reason. A send-form error fails an end-to-end test at once with the page's message.

## What works

| Part | State |
|---|---|
| `send.html` (/s) | A mode switch. **Send by message** (the default; for DMs, iMessage, Signal): makes the card in this browser with the card WASM and shows the plain `https://gift.zodl.com/#v=1&key=…&height=…[&amount=…]` link with **Copy link**, **Share…** (the native share sheet, only where `navigator.share` exists), the card address to fund and the amount to send, the warning "Anyone who sees this link can take the money — send it privately, never in a public post", and "the recipient pastes it into Zodl → Redeem Gift Card". No X lookup, no key service, no sign-in: the only API calls are `/api/config` and the dev tip. **Post to @handle** (opens by default from a bot link `#to=&a=&from=`): takes a typed numeric X id (or `@handle` through the mock resolver). Each value is shown and editable before "Make card"; bad values are refused, never repaired. Makes the card, seals a recipient and a sender envelope with the seal bundle and `GET /mpk`, builds the sealed link. Then, in the phone order from design 2b: **Post to @handle** (X compose intent), **Copy card address** with the amount to send (face value + 0.0001 ZEC fee reserve), optional **Copy reclaim backup** (the unsealed gift.zodl.com link, with a warning). |
| Reclaim account (Post mode) | Never taken from the link silently: anyone can write `/s#to=1234&a=0.5&from=9999`. The field sits outside `<details>`, is resolved to "@handle (X account #N)" with the new-account warning, and is editable. Default: the signed-in sender if the page knows one, else the link's `from=`. A value that came from the link and is not the signed-in sender needs the tick "This is my own X account" before the card is made; editing the field clears the tick; a value the sender typed needs none. When signed in and the link names someone else, the page says so and uses the sender's own account. |
| `claim.html` (/c) | Strict sealed-link parse (damaged links refused). Detects X's in-app viewer by user agent (`Twitter for iPhone`, `TwitterAndroid`, `; wv)`) and shows the "Open in Safari" hint (`x-safari-` link on iPhone, plus Copy link for any device). Mock **Sign in with X** (enter id → token `mock:<id>`). One-time X25519 app key → attestor `/attest` → key service `/release` → `openWithAppKey` → `openEnvelope` with the MPK pairing check. Tries the recipient envelope, then the sender's reclaim copy. Shows **Copy link for Zodl** with the canonical `https://gift.zodl.com/#v=1&key=…&height=…` link and the Zodl steps. The link's `from=` is shown as "the link says it is from @x" (it is outside the envelope, so anyone can write it). X sign-in returns: `#error=<code>` restores the stashed card fragment and shows the sign-in error (known codes in words, unknown ones as a code, never raw); a sign-in fragment (`x_id`, `i0`, `a0`, `error`) with no stash in this tab is wiped from the address bar and explained. |
| Plain card links on `/c` | `/c#v=1&key=<zgift…>&height=…[&amount=][&desc=]` (the same fragment as the gift.zodl.com link, FORMAT-v1 §7) opens the card directly: no sign-in, the card module checks the key, a "this link is the money" note, Copy link for Zodl. Unknown keys are refused, so a sealed link never parses as a plain one. |
| Claim it right here (`js/claim.js`, `js/engine.js`, `js/engine-worker.js`) | Under every opened card (plain or unsealed): **Send to my Zcash address** (paste a Unified Address; refused before any network call unless it has an Orchard receiver on the card's network) and **Pass it on** (mints a new card in the browser, shows its link with Copy / Share… *before* any money moves, then sweeps the old card into it). Runs `packages/engine` (WASM) in a module Web Worker: scan over gRPC-web at same-origin `/api/lightwalletd`, Halo 2 proof, broadcast, then confirmations polled to 10. Progress list: check the card → build the private transaction → send → confirmations. Plain-language errors (empty card, not confirmed yet with blocks to wait, bad address). Off with a reason for mainnet cards (testnet first) and when the site has no light-wallet server (`/api/config` `lightwalletd: false`). Tested end to end on a real regtest chain by `tests/regtest/run.sh` step 7, not here. |
| `dev-server.mjs` | Serves the pages with the CSP header, maps `/lib/seal.browser.js` → `packages/seal/dist`, `/lib/card/*` → `packages/card/pkg`, proxies `/api/attestor/*` and `/api/keyservice/*` (with `cookie` / `set-cookie` passed through, for the attestor's OAuth state cookie) to `services/dev.mjs` (spawned, ports picked free) or to running services (`--no-services` + `ATTESTOR_URL`, `KEYSERVICE_URL`). With `LIGHTWALLETD_URL` set, streams `/api/lightwalletd/*` to that gRPC-web server (only gRPC-web headers pass up; `grpc-status` / `grpc-message` pass down) and serves `/lib/engine/*` from `packages/engine/pkg`. |
| E2E (`test/e2e.spec.mjs`) | Card for X id 1234 made on /s, opened on /c as `mock:1234`; the copied Zodl link's key is decoded with `@scure/base` bech32m (independently of packages/card) and equals the 32 bytes in the send page's backup. `mock:9999` is refused with a clear message, then the sender `mock:5678` opens the reclaim copy. iPhone X-app UA shows the Safari hint and the `x-safari-` link. Card WASM blocked → the labelled CLI fallback works end to end. CSP header on every route, no inline script or handlers, no off-origin request and no CSP violation during any flow. Crafted `/s#to=1234&a=0.5&from=9999`: refused without the tick, made with it, and a signed-in sender (5678) is the default instead. Claim page labels a forged `from=` as the link's claim. Sign-in returns: `#error=` restores the card, stray `x_id`/`error` fragments are cleared, and the success path (`#x_id=&expiry=&i0=&a0=…` built from the mock attestor's `/attest`) opens the card and wipes the attestations from the URL. Send by message: link decoded with `@scure/base` (32 bytes, HRP per network, testnet and regtest) and parsed by the card WASM to the same secret and address; no X, key-service or attestor request; share sheet gets the link as `url`. Plain card link on `/c`: opens with no sign-in, the Zodl copy carries the same 32 bytes; claiming here off without a light-wallet server, off for a mainnet card; a transparent address is refused with no gRPC-web request; a damaged key is refused; engine files served with the CSP and `application/wasm`. |

## Mocked / dev only

- **X sign-in**: mock only (`mock:<id>`). The real path (button → attestor `/oauth/start` → X → attestor callback →
  `/c#x_id=&expiry=&i0=&a0=[&i1=&a1=]` or `/c#error=<code>`, with the card fragment and the one-time app key kept in
  `sessionStorage` across the redirect) has never been run against X: no X app exists yet. Its return half is tested
  end to end with a stash written the way the button writes it.
- **Signed-in sender on /s**: the send page has no sign-in yet. It reads the sender's numeric X id from
  `sessionStorage['zcard-signed-in-sender']` (this tab only, never from the URL); a future sender sign-in writes it there.
  Until then the reclaim account defaults to the link's `from=` and needs the tick.
- **X account lookup** (`/api/dev/x-user`): a fixed table (1234 @alice, 5678 @bob, 9999 @mallory, a 5-day-old account).
  Production needs a server-side users lookup (one X API read).
- **Birthday height** (`/api/dev/tip`): a placeholder (3,900,000 or `ZCARD_TIP_HEIGHT`), not read from a node. Nothing
  here talks to Zcash: no funding check, no on-chain amount, no claim transaction.
- **Card CLI fallback** (`/api/dev/card`): only when the card WASM fails to load and only on the dev server; the page
  shows a red "dev only: the dev server saw the card key" banner. Secrets go to the CLI over stdin, not argv.
- Key service and attestor are the mocks from `services/` (one msk in a dev file; NEAR not wired).
- "Keep it in this browser" (passkey wallet) is a disabled button. Prove-by-posting is not built.
- **Claiming in the browser needs a light-wallet server** routed at `/api/lightwalletd` (gRPC-web). Only regtest
  (Zebra 7.2.0 behind Envoy) has been used; no testnet or mainnet server is set up for the pages.
- **After "Pass it on", the new link lives only on the screen** (and wherever the user copies it). Closing the tab
  before copying it strands the money in a card nobody holds; the page shows the link before proving to make that
  unlikely, but stores no copy.

## Choices made where the spec is silent

1. **CSP is `script-src 'self' 'wasm-unsafe-eval'`**, not bare `'self'`: Chromium refuses to compile the card WASM
   without it. It allows WebAssembly compilation only, not JS `eval` and not other origins. Full policy:
   `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self'; connect-src 'self';
   base-uri 'none'; form-action 'none'; frame-ancestors 'none'` (header; the `<meta>` copy omits `frame-ancestors`).
2. **Services are same-origin** (`/api/attestor/*`, `/api/keyservice/*`, `/api/lightwalletd/*`) so `connect-src 'self'` holds. A deployment
   needs the same routing (`npm run build` writes `_redirects` only for `/s` and `/c`).
3. **The claim page drops the advisory amount from the Zodl link.** `a=` and `h=` sit outside the envelope's AEAD
   (its aad is version‖salt‖U), so `a` is not authenticated; Zodl shows the real balance anyway. `h` is still used,
   unauthenticated: a tampered `h` can only make the wallet scan from the wrong height. Worth a spec decision
   (put `h` in the aad or the sealed bytes, with a `v` bump).
4. **`from=` in the sealed link** is the sender's handle when the resolver knows it, otherwise the sender's numeric id.
5. **Compose intent** is `https://x.com/intent/tweet?text=…`, the form the week-0 probe page tests. The reply text
   follows design §2 and hides the amount.
6. Mainnet is disabled in the network picker (project rule: testnet first, mainnet only with caps after review).
7. **Send by message is the default mode**, except when the page is opened from a bot link (`#to=` or `#from=`), which
   is the X flow. Its link keeps the advisory `&amount=` (the sender wrote it; Zodl shows the real balance). The page
   orders "send the link" before "fund it", and says the sender's own copy of the link is their way to take the money
   back. The dev-only CLI fallback applies in this mode too, with the same red banner.
8. **The reclaim tick is required only for a value that came from the link**, not for one the sender typed, and not for
   the signed-in sender's own id (`reclaimNeedsConfirm` in `js/util.js`).
9. **Claiming in the browser is off for mainnet cards** (project rule: testnet first). Zodl still works for them.
10. **"Pass it on" sets the new card's amount to sweep − 10,000** (its own fee reserve), so whoever claims it next
    receives that face value exactly; the page waits for 10 confirmations, the engine's default before a card's money
    can be spent again.

## Files

`send.html`, `claim.html`, `index.html`, `css/pages.css`; `js/send.js`, `js/claim.js`, `js/common.js` (config,
service calls, card module loader with the dev fallback, clipboard), `js/util.js` (pure helpers, unit-tested),
`js/engine.js` + `js/engine-worker.js` (the claim engine in a Web Worker);
`dev-server.mjs`; `scripts/build.mjs`; `playwright.config.mjs`; `test/unit.test.mjs`, `test/e2e.spec.mjs`.
