# web — send (/s), claim (/c), kept-cards (/k) and confirm (/r) pages

Static pages, strict CSP, no third-party script (FORMAT-v1 sections 1–5; design sections 2 and 2b).
`web/probe/` is the separate week-0 phone probe and is not part of this: `npm run build` leaves it out of `dist/` (G2
review: same-origin code beside the claim page's storage), so it runs from another origin.

## Run

```bash
npm install                 # @playwright/test 1.65.2 + @scure/base 2.4.0 (tests) + qr 0.7.2 (the QR encoder the build ships)
npm test                    # 89 unit tests (node:test) + 222 end-to-end tests (Playwright, system Chromium), ~3.5 min
node dev-server.mjs         # starts services/dev.mjs (mock attestor + mock relayer + key service), serves http://127.0.0.1:8790
LIGHTWALLETD_URL=http://127.0.0.1:<port> node dev-server.mjs   # also claim in the browser (gRPC-web server)
npm run build               # static deploy in dist/ (pages + seal bundle + card and engine WASM + qr.js + favicon.ico + _headers/_redirects)
```

Needs `npm install` in `services/attestor`, `services/keyservice` and `services/relayer` first. Chromium: `/usr/bin/chromium`
(override with `CHROMIUM_PATH`). E2E port 18790 (`E2E_PORT`; set another when something else holds it).
From a clean checkout (no `packages/card/target/release/zcard`), `/api/config` reports `devCardCli: false` and the
CLI-fallback test is skipped with that reason. A send-form error fails an end-to-end test at once with the page's message.

## Deploying `dist/`

`npm run build` writes the static site. The host serves it with the `_headers` / `_redirects` rules (or the same
CSP header and `/s` → `send.html`, `/c` → `claim.html`, `/k` → `kept.html`, `/r` and `/r/*` → `request.html`) and routes, on the same origin (the
deployed forwarder: `deploy/README.md`):

| Path | To | Needed for |
|---|---|---|
| `/api/config` | a static JSON file (below) | both pages (without it they use the defaults below) |
| `/api/attestor/*` | `services/attestor` (real mode) | X sign-in on `/c`; `lookup` on `/s` |
| `/api/near/*` | `services/relayer` (`RELAYER_BACKEND=near`) | opening testnet sealed cards |
| `/api/lightwalletd/*` | a gRPC-web light-wallet server | "claim it right here" |
| `/api/keyservice/*` | `services/keyservice` | regtest sealed cards only; not deployed for testnet |
| `/d/*` | `services/attestor` (its `/d/<id>`, path unchanged) | short links and X's preview card (BACKLOG A3/A4, `docs/SHORT-LINKS.md`); without it the send page still works and posts long links |

**Production `/api/config`**, served as a static file (`deploy/config.json`), exactly these fields:

```json
{"mode":"real","network":"t","lightwalletd":true,"lookup":true,"confirmPollMs":25000}
```

| Field | Meaning | Default when absent |
|---|---|---|
| `mode` | `"real"`: the X sign-in button goes to `/api/attestor/oauth/start`. `"mock"` shows the dev banner and the mock sign-in box: never in production | `"real"` |
| `network` | the send page's preselected network (`"t"`), and the only network whose cards it watches being funded (the light-wallet server's) | `"t"` |
| `lightwalletd` | `true` when `/api/lightwalletd/*` is routed; `false` turns "claim it right here" off with a reason | `true` |
| `lookup` | `true` when the attestor has `X_BEARER_TOKEN`, so `/s` resolves `@handle` through `/api/attestor/lookup`; otherwise only numeric X ids are accepted | `false` |
| `confirmPollMs` | how often the claim page polls for confirmations and the send page checks funding (25000 = one 25 s block) | `25000` |

Leave out every dev field (`devCardCli`, `devResolver`, `devTip`, `devNear`). `devNear` and
`devCardCli` would be ignored anyway: the deployed `js/dev-flag.js` says `false`, so the NEAR gate and MPK always come
from `js/near-constants.js`, and a card WASM that fails to load is an error, never the server-side card CLI (G2 review).

Every page answer carries `Strict-Transport-Security: max-age=63072000` (`_headers`), and the pages refuse to make or
pass on a card unless they were opened over https (plain http only on localhost / 127.0.0.1 / [::1]); the seal library
builds sealed links for those origins only. The host should also answer plain http with a 301 to https on every path.

## What works

| Part | State |
|---|---|
| `send.html` (/s) | A mode switch. **Send by message** (the default; for DMs, iMessage, Signal): makes the card in this browser with the card WASM and shows the plain `https://gift.zodl.com/#v=1&key=…&height=…[&amount=…]` link with **Copy link**, **Share…** (the native share sheet, only where `navigator.share` exists), the card address to fund and the amount to send, the warning "Anyone who sees this link can take the money — send it privately, never in a public post", and "the recipient pastes it into Zodl → Redeem Gift Card". No X lookup, no key service, no sign-in: the only API calls are `/api/config` and the dev tip. **Post to @handle** (opens by default from a bot link `#to=&a=&from=`): takes a typed numeric X id (or `@handle` when the site can look one up: the attestor's capped lookup when `lookup` is true, the mock resolver in dev; the label then reads "numeric X id or @handle"). Each value is shown and editable before "Make card"; bad values are refused, never repaired. Makes the card, seals a recipient and a sender envelope with the seal bundle, builds the sealed link. **Testnet (`t`) seals to NEAR CKD**: `nearHashToG1(MPK, GATE)` with the pinned constants in `js/near-constants.js` (gate `zcard-gate-fd10ef.testnet`, domain 2 of `v1.signer-prod.testnet`), offline, no request; a line under the result says which key network it was sealed to. Regtest (`r`) seals with the mock key service's `GET /api/keyservice/mpk`. Mainnet is refused (no gate yet). Then, in the phone order from design 2b: **Post to @handle** (X compose intent), **Copy card address** with the amount to send (face value + 0.0001 ZEC fee reserve) and, in both modes, the ZIP 321 request as a QR code with the funding watch (section "Funding a card"), optional **Copy reclaim backup** (the unsealed gift.zodl.com link, with a warning; copied, never shown on screen; without a reclaim copy, headed as the only way back, the button reads **Copy take-back link for Zodl** on a mainnet card and **Copy unsealed backup** on a testnet or regtest one (no Zodl build opens those), beside **Copy take-back link for this site** (its claim-page form `/c#…`) and a line naming that button and how to take the money back there). On testnet the recipient line says no Zodl build opens testnet cards yet, so the recipient claims it on this site in the browser; since H1-F4 the share step's one amber button there copies the link for this site, the gift.zodl.com form (D4) is a plain **Copy** beside it, and the gift.zodl.com backup in Details is not shown on a testnet or regtest card. The Regtest network is offered only in mock mode (the dev server). A made card goes out of date when a form field changes (its pay buttons off), and Make card, a mode switch and closing the tab ask before a card whose link was not copied (or that holds money) is lost, after every form check passes (both modes: amount, height, recipient, the confirm ticks, reclaim not the recipient; typed accounts are looked up before the question; H1 fixes 10-12). The card on the page stays, with its funding watch, copied state and leave-page warning, until the new card is drawn: a make that fails or runs out of time leaves it as it was. Lines that an account lookup or the session read shows or hides wait until a press (mouse, touch, pen) has ended, so pressing Make card straight from an edited field never moves the button under the press. `test/plain.spec.mjs`: the H1 objective fixes. |
| Recipient from a send link (Post mode) | Never taken from the link silently either (G2 review): while the field holds the link's `to=` id, the card is made only after the tick "This is the person I mean", with a same-tab link to the account on X (`https://x.com/i/user/<id>`, opened only by the sender's tap) so the sender can see who it is. Editing the field clears the tick; a `@handle` or another id the sender typed needs none. The post text and button name `@handle` when the page knows it (a typed handle through the site's lookup, or the dev resolver); no other X lookup is made. |
| Reclaim account (Post mode) | Never taken from the link silently: anyone can write `/s#to=1234&a=0.5&from=9999`. The field sits outside `<details>`, is resolved to "@handle (X account #N)" with the new-account warning, and is editable. Default: the signed-in sender if the page knows one, else the link's `from=`. A value that came from the link and is not the signed-in sender needs the tick "This is my own X account" before the card is made; editing the field clears the tick; a value the sender typed needs none. When signed in and the link names someone else, the page says so and uses the sender's own account. |
| `claim.html` (/c) | Strict sealed-link parse (damaged links refused). Detects X's in-app viewer by user agent (`Twitter for iPhone`, `TwitterAndroid`, `; wv)`) and shows the viewer hint with **Copy this page's link** (to paste in Safari or Chrome). ~~"Open in Safari" (`x-safari-` link on iPhone)~~ held back since H1 fix 25: whether Safari keeps the link's `#` part (the whole card) is unchecked on a real iPhone. Mock **Sign in with X** (enter id → token `mock:<id>`) or real X sign-in (below). **Testnet card (NEAR path):** one-time CKD app key `ckdAppKey()` (scalar `a`, `A = a·G1 ‖ a·G2`, 144 bytes) → attestor signs it with the identity → `POST /api/near/claim {identity, expiry, attestation, app_public_key}` to the relayer ("Asking the key network for your key. This takes 5 to 15 seconds…") → `{big_y, big_c}` → `d = ckdUnmask(…, a)` → `ckdCheckKey(d, Q, MPK)` with the pinned MPK (a key for any other identity or master key is refused before decrypting) → `openEnvelope(…, { hashToG1: nearHashToG1(MPK, GATE), mpkG2Hex: MPK })`. Every relayer error code is shown as a sentence (`relayerErrorText` in `js/util.js`) and the sign-in can be retried. **Regtest card:** one-time X25519 app key → attestor → key service `/release` → `openWithAppKey` → `openEnvelope` with the MPK pairing check. Tries the recipient envelope, then the sender's reclaim copy (on NEAR each try is one transaction, so it stops at the first that opens). Shows **Copy link for Zodl** (main-network cards only since H1-F4: a testnet or regtest card shows no Zodl step, only the browser claim) with the canonical `https://gift.zodl.com/#v=1&key=…&height=…` link and the Zodl steps. The link's `from=` is shown as "the link says it is from @x" (it is outside the envelope, so anyone can write it). X sign-in returns: `#error=<code>` restores the stashed card fragment and shows the sign-in error (known codes in words, unknown ones as a code, never raw); a sign-in fragment (`x_id`, `i0`, `a0`, `error`) with no stash in this tab is wiped from the address bar and explained. |
| Plain card links on `/c` | `/c#v=1&key=<zgift…>&height=…[&amount=][&desc=]` (the same fragment as the gift.zodl.com link, FORMAT-v1 §7) opens the card directly: no sign-in, the card module checks the key, a "this link is the money" note, Copy link for Zodl (main network only). Unknown keys are refused, so a sealed link never parses as a plain one. |
| Claim it right here (`js/claim.js`, `js/engine.js`, `js/engine-worker.js`) | Under every opened card (plain or unsealed): **Send to my Zcash address** (paste a Unified Address; refused before any network call unless it has an Orchard receiver on the card's network) and **Pass it on** (mints a new card in the browser, shows its link with Copy / Share… (on a testnet card the link for this site first, the gift.zodl.com form second); only once that link is copied, shared or ticked as saved does **Move the money into the new card** sweep the old card into it; the new card is kept in localStorage so a closed tab cannot lose it). Runs `packages/engine` (WASM) in a module Web Worker: scan over gRPC-web at same-origin `/api/lightwalletd`, Halo 2 proof, broadcast, then confirmations polled to 10. Progress list: check the card → build the private transaction → send → confirmations. Plain-language errors with a next step (`util.js`; on a testnet or regtest card a step that works there (this page, the sender, or coming back later), never Zodl, which opens main-network cards only: H1-F3): an empty card reads *already claimed* (the scan saw its money leave), *nothing has arrived yet*, or *the server is behind* (its newest block is over 15 min old); a card with any unconfirmed money is not swept at all (no partial sweeps); server failures never show raw gRPC text. Each engine call has a deadline (`engine.js`: scan 30 s without progress, status 20 s, broadcast 45 s; a silent call stops the worker and the next call starts a fresh one). A sweep handed to the network is kept until it is in a block or can no longer be: a lost broadcast answer never says *nothing moved*, a refusal counts as a race only when a fresh scan finds the card empty (Zebra gives every mempool refusal code -25), and the watch (one poll per block, slower after failures) reads the card itself to see a sweep dropped for another claim or expired past its expiry height, then says so and offers a retry into the same new card. *Now empty* only once the sweep is in a block. Off with a reason for mainnet cards (testnet first) and when the site has no light-wallet server (`/api/config` `lightwalletd: false`). Tested end to end on a real regtest chain by `tests/regtest/run.sh` step 7; the failure paths here with a scripted stand-in for the engine worker (e2e) and the real engine against a down or silent server. |
| Keep it with my X account (BACKLOG D4, `docs/KEEP.md`) | On a sealed card its recipient opened with an X sign-in (not a plain card link, not the sender's reclaim copy, not a card that is itself a kept card), **Keep it with my X account** beside Send and Pass it on: the claim engine makes a fresh card (its address checked against its key with the card module), the page seals it only to the account that opened the card (v=2, `r` only), saves the fields in this browser and on the site (`POST /api/attestor/keeps`, answer checked), and only then sweeps the old card into it. Any failure before the sweep moves nothing and says so in words; a retry reuses the same kept card (held by the page, so even with this browser's storage blocked), and so does a reload where storage works. Then: "Kept with …", **Copy your keep link** (the long sealed link, opens only for that account) and a link to **Your kept cards**. `kept.html` (/k): sign in with X (`signin=full`) or use the 30-day session; lists the account's kept cards from the site plus this browser's own copies; one tap opens a card on /c with no second tap (a one-shot `sessionStorage` note from that tap). Works in X's in-app viewer (redirect sign-in, no passkey). E2E: keep → sign out → a fresh browser with X's iPhone viewer UA signs in on /k, the card is listed and opens with one tap as #1234 at the kept address; another account lists nothing; the sender's reclaim copy then opens an empty card; store full, a wrong answer and a signed-out browser move nothing; a reload reuses the kept card; with storage blocked, two failed taps and a third make one card on the site, and the Amount row is still read; the real sign-in button sends `signin=full`. |
| `request.html` (/r, one-tap requests: FORMAT-v1 §6.1, design `docs/research/bot-design-2026-12.md` 1.1, 2.2, 3) | The bot's reply links `/r/<post id>#<signed request>`. The page checks the bot's Ed25519 signature with the browser's own WebCrypto against the key pinned in `js/bot-constants.js` (empty until go-live: every link then goes to /s); an unsigned, forged, other-network or expired link (or a site with one-tap off) shows **Open the send page** (`/s#to=…&from=…`, plus `a=` for a ZEC amount), where the recipient needs the "this is who I mean" tick. Faces by the full X session: **sender** (amount in both units at our own `/api/attestor/price/zec-usd`, held 60 s and refreshed, a >1% move shown before the tap; from your balance; network fee; one button), **not signed in** (Sign in with X, `signin=full`, with the X-viewer note), **recipient** (before: not sent yet; after: **Open the card**, the short link), **anyone else** ("A ZecDrop request" only). The kept balance opens on load once per tab (sessionStorage guard; later loads show **Open my balance**), newest kept card first until one covers the send or those opened so far do together, at most 5 key releases; several cards are spent in one payment, and the page says so. The tap: recheck status and session, refresh a stale price, rescan (pays only what was shown), make the recipient's card as /s does (r + s envelopes, sender proof, short link), save the change card on the site (`POST /keeps`), mark the request sent (`POST /api/attestor/requests/<p>`, once site-wide), then pay from the kept card or cards in the Worker (engine `pay`: card output = face + 10,000 reserve, change to the new kept card). Short balance: the kept part goes, the gap is a ZIP 321 QR into the card with the funding watch; no balance: the whole amount by QR. Settling money says how long. Above $50 a day (this browser) the sender types the handle. After: **Tell @bob in this thread** (X reply intent, a tap) and **Done**. A reload or second tap never pays twice (this tab's record + the site's mark). /k: **Add to my ZecDrop balance** (a fresh kept card saved on the site, then its address as a QR, watched). E2E `test/request.spec.mjs` (26). |
| `dev-server.mjs` | Serves the pages with the CSP header, maps `/lib/seal.browser.js` → `packages/seal/dist`, `/lib/card/*` → `packages/card/pkg`, proxies `/api/attestor/*`, `/api/keyservice/*` and `/api/near/*` (with `cookie` / `set-cookie` passed through, for the attestor's OAuth state cookie) to `services/dev.mjs` (spawned, ports picked free; it runs the relayer with its **mock** backend, network `t`, wired to the mock attestor's key) or to running services (`--no-services` + `ATTESTOR_URL`, `KEYSERVICE_URL`, `RELAYER_URL`). When the relayer is the mock (its `GET /config` has an `mpk`), `/api/config` carries `devNear: { t: { gate, mpk, attestors } }` (`attestors` = the mock attestor's key, from the mock relayer's `attestor_public_key`) and `/js/dev-flag.js` is answered with `DEV_SERVER = true`: the only combination in which the pages use the dev gate, MPK and attestor key instead of the pinned ones. A real relayer reports no `mpk`, so the pages keep the pinned constants. With `LIGHTWALLETD_URL` set, streams `/api/lightwalletd/*` to that gRPC-web server (only gRPC-web headers pass up; `grpc-status` / `grpc-message` pass down) and serves `/lib/engine/*` from `packages/engine/pkg`. |
| E2E (`test/e2e.spec.mjs`) | Testnet card for X id 1234 made on /s (sealed with the NEAR mapping, no key-service request), opened on /c as `mock:1234` through `/api/attestor/attest` + `/api/near/claim` only (mock relayer); the copied Zodl link's key is decoded with `@scure/base` bech32m (independently of packages/card) and equals the 32 bytes in the send page's backup. `mock:9999` is refused with a clear message (both envelopes tried, two relayer claims), then the sender `mock:5678` opens the reclaim copy. A regtest card goes through `/api/keyservice/mpk` + `/release` and never the relayer. **Static deploy:** with `/js/dev-flag.js` replaced by the shipped file (`false`), the send page seals with the pinned testnet gate and MPK even though `/api/config` offers an override, and the claim page refuses the dev relayer's key (pairing check) before decrypting anything. Relayer errors (`daily_cap_reached`, `attestation_expired`, `near_timeout`) show as sentences and a retry then opens the card. The real sign-in button on a testnet card sends a 144-byte `app_pk` to `/oauth/start` and stashes the scalar so that it rebuilds the same key; a stash of the wrong kind is refused before any relayer call. iPhone X-app UA shows the viewer hint and Copy this page's link, no Open in Safari (H1 fix 25). Card WASM blocked → the labelled CLI fallback works end to end. CSP header on every route, no inline script or handlers, no off-origin request and no CSP violation during any flow. Crafted `/s#to=1234&a=0.5&from=9999`: refused without the tick, made with it, and a signed-in sender (5678) is the default instead. Handle hint `/s#h=Alice&a=0.5` (FORMAT-v1 §6, rev 8): X mode, To filled as `@Alice` and looked up (dev resolver, and the production `/api/attestor/lookup`), refused without the same tick as a linked `to=` (also after the field is edited to the same handle in another case), made with it and opened on /c as `mock:1234`; a handle the sender typed over it needs no tick; `to=` wins over `h=`, and an invalid `h=` opens nothing and says nothing. With the production lookup: the card made opens on /c as `mock:1234`; a 404 shows "No X account with that @handle" under the field and on Make card, a 429 shows the lookup-down line on both, and neither shows the tick or makes a card; a switch to Send by message and back keeps `@Alice`, the amount and the tick; a late answer for the hint's handle after the sender started typing is dropped. Claim page labels a forged `from=` as the link's claim. Sender checked with X (A2): a sender signed in on /s gets `&from=bob&p=…`, and a fresh browser's claim page shows "@bob — checked with X" before sign-in, then opens the card; an edited signature, X id, amount or `from`, a dropped reclaim copy, a proof moved to another card and a removed proof all show "the link says" (an edited proof still opens); a signed-out sender's link has no `p`; the real sign-in button sends `signin=1` and the typed fields survive the return. Sign-in returns: `#error=` restores the card, stray `x_id`/`error` fragments are cleared, and the success path (`#x_id=&expiry=&i0=&a0=…` built from the mock attestor's `/attest`, for a testnet and a regtest card) opens the card with one key request, wipes the attestations from the URL and the stash from the tab. Send by message: link decoded with `@scure/base` (32 bytes, HRP per network, testnet and regtest) and parsed by the card WASM to the same secret and address; no X, key-service or attestor request; share sheet gets the link as `url`. Plain card link on `/c`: opens with no sign-in, the Zodl copy carries the same 32 bytes; claiming here off without a light-wallet server, off for a mainnet card; a transparent address is refused with no gRPC-web request; a damaged key is refused; engine files served with the CSP and `application/wasm`. |

## Mocked / dev only

- **X sign-in**: mock only in dev (`mock:<id>`). The real path (button → attestor `/oauth/start` → X → attestor callback →
  `/c#x_id=&expiry=&i0=&a0=[&i1=&a1=]` or `/c#error=<code>`, with the card fragment and the one-time app key kept in
  `sessionStorage` across the redirect: `{frag, kind: 'ckd', a, pk}` for a testnet card, `{frag, appSk, pk}` for regtest;
  removed the moment the page comes back) ran against X on the deployed site once, 2026-12-04, when the owner opened
  a sealed testnet card with his own X account; not since (no test X account: the owner's final round runs it). Its start (the `/oauth/start` query) and its
  return half are tested end to end with a stash written the way the button writes it.
- **NEAR key network in dev**: the relayer's mock backend (gate + MPC stand-in with a local msk, gate name
  `zcard-gate-dev.test`) answers `/api/near/claim` in the same shape as testnet. The pages use its MPK only when the
  dev server serves them. The live NEAR testnet path (real relayer → `zcard-gate-fd10ef.testnet` → `v1.signer-prod.testnet`)
  is not run by these tests; `services/relayer` has an opt-in `npm run live-testnet`.
- ~~**Signed-in sender on /s**: the send page has no sign-in yet. It reads the sender's numeric X id from
  `sessionStorage['zcard-signed-in-sender']`.~~ **Sender sign-in on /s (BACKLOG A2)**: Post mode offers "Sign in with X"
  (optional, recommended). Real mode: `/api/attestor/oauth/start?signin=1` (session only), the typed fields and the
  send link kept in `sessionStorage['zecdrop-send-pending']` across the trip; mock mode: an id + handle form that calls
  `/api/attestor/session/mock`. Signed in, the reclaim account defaults to the sender, `from=` is the sender's handle,
  and "Make card" asks `/api/attestor/session/sender` to sign the link's hash (`p`, `docs/FORMAT-v1.md` §2.1). The claim
  page checks `p` against the attestor key pinned in `js/near-constants.js` (`/api/near/config` is a cross-check only:
  a gate key that is not pinned means unchecked) and shows "@handle — checked with X" (handle lowercased) before
  sign-in; anything else shows "the link says". The send page's sign-in is a 1-hour sender session that cannot open
  cards (the claim page ignores it and the attestor refuses to attest on it); the send page says so, and says when the
  browser instead holds a 30-day session from opening a card, which can. The real X round trip has not run yet (the owner's final round, with his own X account).
- **Time limits** (all in `js/util.js`, with the arithmetic): every site call has one (30 s by default, the deployed
  proxy's own limit for `/api/attestor/`; `/api/config` 10 s, then the defaults; the key release `/api/near/claim` 100 s,
  above the proxy's 90 s and the relayer's 80 s). Inside "Make card" each step has a shorter one that names it: site calls
  (session, X lookup, sender proof) 10 s, the card module 30 s ("The part of this page that makes the card key took too
  long to load …"). A session read that does not answer stops the make ("Could not check your X sign-in just now …")
  instead of making an unsigned card. The whole make's limit (45 s) is derived from those, so one slow step is always named
  first; it catches several slow steps in a row ("Making the card took too long … Tap Make card to try again"). A
  stopped make changes nothing on the page when its late answers arrive. The claim page sets no limit on the card module:
  it loads while the key is released, and cutting it would throw the released key away. Timers are
  AbortController + setTimeout (Safari 15.4+, like the rest of the pages; `AbortSignal.timeout` needs 16). The legitimate
  times are an emulation, not phones: desktop Chromium on one machine at phone size (390x844) with DevTools network
  throttling and CPU x4, cold cache, against the live site (`tests/testnet/make-timing-live.mjs`; Slow 3G, 8 runs:
  21.7-21.8 s per make, 17.1-17.2 s of it the card module; 3G 5.9-6.4 s). No real phone was available. A stopped make
  can leave on the server only a sender proof (stateless, a log line) or, if stopped during the short-link step, one
  stored short link for a card never shown (one of the 60 per address per hour); a retry makes a fresh card and works.
  E2E: `test/make-limits.spec.mjs` (faked clock).
- **Short links (BACKLOG A3/A4)**: after sealing, Post mode sends the link's fragment to `/api/attestor/drops` and posts
  `/d/<id>` when the answer's id equals the page's own hash of the fragment (`util.js` `dropId`) and `HEAD /d/<id>`
  answers on the site (a host that does not forward `/d/*` would make it dead); the long link stays
  under "Long link". Store refusing, slow (5 s) or answering another id: the long link is posted and the page says why.
  `/d/<id>` (served by the attestor, proxied by the dev server) carries X's preview tags and refreshes to `/c#<link>`;
  the claim page is unchanged. E2E: the preview as X's crawler fetches it (checked sender and "says 0.05", or no
  sender), the short link opening the same card, a copy rewritten in flight refused after the key release, and the
  fallbacks.
- **X account lookup** (`/api/dev/x-user`): a fixed table (1234 @alice, 5678 @bob, 9999 @mallory, a 5-day-old account).
  Production needs a server-side users lookup (one X API read).
- **Birthday height** (`/api/dev/tip`): in dev without `LIGHTWALLETD_URL`, a placeholder (3,900,000 or
  `ZCARD_TIP_HEIGHT`), not read from a node, and nothing talks to Zcash (no funding check, no on-chain amount, no claim
  transaction). With a light-wallet server (the deployed site, or `LIGHTWALLETD_URL`) the birthday is the live tip
  minus 5 (`util.js` `tipBirthday`; the clock estimate is the fallback).
- **Card CLI fallback** (`/api/dev/card`): only when the card WASM fails to load and only on the dev server; the page
  shows a red "dev only: the dev server saw the card key" banner. Secrets go to the CLI over stdin, not argv.
- Key service (regtest cards only) and attestor are the mocks from `services/` (one msk in a dev file each).
- ~~"Keep it in this browser" (passkey wallet) is a disabled button.~~ Replaced by **Keep it with my X account** (BACKLOG
  D4, `docs/KEEP.md`): in dev the kept-card store is the mock attestor's, in memory for the run. Prove-by-posting is not built.
- **Claiming in the browser needs a light-wallet server** routed at `/api/lightwalletd` (gRPC-web). In dev: regtest
  (Zebra behind Envoy, `tests/regtest`). The deployed site routes it through its Envoy to a public testnet server
  (`deploy/envoy.yaml`); no mainnet server is set up.
- ~~After "Pass it on", the new link lives only on the screen~~ (fixed 2026-12-11). "Pass it on" is two taps: the first
  makes the new card and shows its link; **Move the money into the new card** stays off until the link is copied,
  shared, or the "I have saved this link" box is ticked. The new card is also kept in this browser's localStorage under
  the old card's address, so reopening the old link here shows it again (after a closed tab, a reload or a crash), and a
  retry reuses it instead of minting another. A successful send to the user's own address removes it from the page and
  the browser (that new card then stays empty). Anyone using this browser can read that copy, as they can the old link
  in its history. A `beforeunload` prompt asks before leaving while the money moves (desktop only).

## Funding a card (BACKLOG E2)

After a card is made (either mode), step 2 shows a **ZIP 321 payment request** for face value + the 10,000-zat fee
reserve to the card's address, `zcash:<card UA>?amount=<ZEC>` (address in the path, nothing but the amount: the minimal
form every parser reads), as a QR code, a tap link and copy buttons (amount, request, address). Zodl's scanner reads
ZIP 321 codes (`zodl-ios` `ScanChecker.swift` `RequestZecScanChecker`, single payment only, which this is); Zodl on iPhone
refuses incoming `zcash:` links, so the page leads with the code and the copy buttons and says so under the link.
The card address is the Orchard-only Unified Address the card module makes; after NU6.3 a payment to an Orchard
receiver lands in the Ironwood pool (`packages/card/README.md`, `tests/testnet/FUNDER.md`, regtest step 5), so the
request never targets the Orchard pool.

The page then **watches the card** with the claim engine's scan (`js/engine.js`, the same Web Worker the claim page
uses), every `confirmPollMs` (25 s live) and at once when the tab comes back to the front: *waiting* (nothing in a
block yet: a payment waiting for a block cannot be seen, and the text says so), *server behind*, *seen in a block*
(n of 10 confirmations; the request is hidden so nobody pays twice), *funded* (10 confirmations: what a claim needs;
the watch stops), *less than asked* (says what arrived and switches the request and code to the missing amount), and
*already claimed*. A failed check is said in words and retried. Only the network `/api/config` names is watched (a
regtest card on the testnet site says it cannot be watched). The scan reads compact blocks and decrypts them in the
browser: the light-wallet server learns which blocks were read, not which card.

**QR encoder: `qr` 0.7.2** (paulmillr/qr, MIT or Apache-2.0, 0 dependencies, 395 stars, pushed 2026-12-08), pinned
exactly in `package.json` with its hash in `package-lock.json`; `npm run build` copies its encoder file
(`node_modules/qr/index.js`, self-contained, no imports) to `/lib/qr.js`, so it is served from our origin under
`script-src 'self'`. It is not audited (its README says "auditable"; no QR encoder we found has an audit). Chosen
because it is from the same maintainer as the audited `@noble`/`@scure` libraries the seal already uses, is maintained,
and cross-tests against python-qrcode. ~~On this page it only ever sees the public request (address + amount), never a
key~~ (false, corrected 2026-12-12, BACKLOG F10): it is imported into the send page itself, the same JavaScript realm as
the card it was just made for, so it could read that card's link (the money) like any of our own scripts. It is
handed only the request text, but it is trusted as our own code is, on these grounds: the exact version pin in
`package.json`, the lock file's sha512 hash of the package (`npm ci` refuses any other bytes), the build copying that
one file byte for byte and serving it from our origin, and a file that reaches nothing outside itself: no imports and
no network, storage, page, worker or code-from-text API (the static build unit test checks all of these; a version
bump is a reviewed change). Rendering it in a Web Worker instead would keep it away from the card. The page asks it
for the module matrix only and draws one SVG path itself (no markup from the library, no
`data:` image, which `img-src 'self'` would refuse). Tests decode the drawn code back from pixels (unit: our path
data rasterised; e2e: the page's SVG rendered by Chromium; regtest step 8: paid by a wallet library from the decoded
text).

## Choices made where the spec is silent

1. **CSP is `script-src 'self' 'wasm-unsafe-eval'`**, not bare `'self'`: Chromium refuses to compile the card WASM
   without it. It allows WebAssembly compilation only, not JS `eval` and not other origins. Full policy:
   `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self'; connect-src 'self';
   base-uri 'none'; form-action 'none'; frame-ancestors 'none'` (header; the `<meta>` copy omits `frame-ancestors`).
2. **Services are same-origin** (`/api/attestor/*`, `/api/near/*`, `/api/keyservice/*`, `/api/lightwalletd/*`) so `connect-src 'self'` holds. A deployment
   needs the same routing (`npm run build` writes `_redirects` only for `/s`, `/c`, `/k`, `/r` and `/r/*`).
3. **The claim page drops the advisory amount from the Zodl link.** Zodl shows the real balance anyway. ~~`a=` and `h=`
   sit outside the envelope's AEAD … worth a spec decision (put `h` in the aad or the sealed bytes, with a `v` bump).~~
   Done as `v=2` (FORMAT-v1 rev 3, 2026-12-11): the send page makes `v=2` links, whose envelopes bind `n`, `h`, `a`
   and `from`. In `v=1` links (still opened) they stay unauthenticated: a tampered `h` can only make the wallet scan
   from the wrong height.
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
    receives at least that face value (the sweep fee is 2,000 under ZIP 2009, not the whole 10,000); the page waits for 10 confirmations, the engine's default before a card's money
    can be spent again.
11. **NEAR GATE and MPK are code, not config.** `js/near-constants.js` is the one place the pages take them from (a
    unit test ties it to `packages/seal` `NEAR_CKD` and `docs/NEAR.md`). `/api/config` is served by the backend in
    production, and whoever chooses the MPK or the gate chooses who can open every card, so a dev override is honoured
    only when `js/dev-flag.js` says `true`, which only the running dev server answers; the file in the repo and in every
    build says `false`, and `npm run build` refuses to build otherwise.
12. **The claim page checks `e(d, G2) == e(Q, MPK)` itself** (`ckdCheckKey`) before opening, on top of the signer's
    on-chain check of the `AppPublicKeyPV` answer: a relayer that returned someone else's key, or a key under another
    MPK, gets a clear "does not belong to this card" error and nothing is decrypted.

## Files

`send.html`, `claim.html`, `kept.html`, `request.html`, `index.html`, `favicon.ico` (32×32, the icon browsers ask for on every page
load), `css/pages.css`; `js/send.js`, `js/claim.js`, `js/kept.js`, `js/request.js` (the /r page), `js/kept-open.js` (list, open and make kept cards: /r and /k), `js/qr-draw.js`, `js/bot-constants.js` (pinned bot request keys), `js/common.js` (config,
key network per card network, service calls, card module loader with the dev fallback, clipboard), `js/util.js` (pure
helpers, unit-tested), `js/near-constants.js` (pinned NEAR gate, signer, domain, MPK), `js/dev-flag.js` (`false`;
only the dev server answers `true`),
`js/engine.js` + `js/engine-worker.js` (the claim engine in a Web Worker, also the send page's funding watch);
`dev-server.mjs`; `scripts/build.mjs`; `playwright.config.mjs`; `test/unit.test.mjs`, `test/e2e.spec.mjs`,
`test/fund.spec.mjs` (the funding request and watch), `test/wait.spec.mjs`, `test/request.spec.mjs` (the /r page and the /k top-up).
