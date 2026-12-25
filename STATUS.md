# Status (2026-12-13; deployed: API and pages from main after `373ad5a`)

Dates before 13 Dec 2026 have no time zone and may be one day late; commit times are exact.

## Finish line for the club's evaluation (set 2026-12-13)
The club evaluates once, when all of this is done:
1. **Polished site live.** Every page restyled to a launchable-product bar: the task first, three numbered steps, few
   words, safety notes in one line or a fold-out; no button on a testnet card that hands out a link nothing opens there
   (BACKLOG H1-F4). The owner sees the new designs once, side by side, before they go live.
2. **Chrome extension** (BACKLOG I1): start a card from X; testnet.
3. **Reply bot** (BACKLOG E1): in this round (owner, 2026-12-13); its X account is being set up.
4. **The mainnet gate asked.** The NEAR MPC maintainers are asked whether this use of confidential key derivation is
   sound. Their answer is not needed for the testnet evaluation; mainnet waits for it.
5. **One evaluation round** with everything above in place.
Mainnet is not part of this round.

## Now

**ZecDrop on Discord, first slice (2026-12-25, test network).** `/zec send to:@bob amount:0.01` in any chat, for whoever
added the app; the server does not have to. A private reply with a Pay button -> our page, sign in with Discord, pay ->
once the money is seen, one public message naming Bob with an "Open it" button -> Bob signs in with Discord and claims.
Format: `docs/FORMAT-v1.md` rev 10 (section 6.2). Bot: `services/bot/src/discord/`. Run and switch off:
`deploy/README.md`, "The Discord bot". What was seen live and what was not: "Discord: checked live" below.

Decisions made while building it:
- An account id is a bare number for X and `d<number>` for Discord, in the seal, gate, attestor, sessions and links, so
  every X card made before keeps opening. A link says `i=d`. A sign-in proof only counts from the card's own platform.
- The Discord bot has its own request-signing key; a stolen X bot key cannot sign Discord requests, or the reverse.
- One browser holds one sign-in at a time (X or Discord).
- "Paid" is the sender's page telling the site, not a chain check by the bot. A sender who fakes it only gets an empty
  card announced in their own name, and the card's page says it is empty.
- The bot asks Discord for nothing: no chat reading, no DMs, no server permissions. It may only answer a command for 15
  minutes, so it watches for 14 and the "Post it" button covers slower money and restarts.
- In a server that hides messages from apps people bring themselves, the bot says so before anyone pays. If the setting
  changes between paying and posting, the sender gets the card's link to pass on.
- Apps and the sender are refused as recipients. `/s` links stay X only.
- A Pay link Discord refused to deliver does not count against the sender's limits. The pay page gives the sender the card's
  link before they pay: ZecDrop's private reply is gone after Discord restarts, and the link is also how to take money back.
- A send may spend up to five kept cards at once, opened newest first and only as many as it needs. Before, only the one
  largest card counted, so someone who had been sent 0.01 several times could not send 0.01 on.
- The site keeps an "empty" label on a kept card, on the owner's word, so all their devices agree (`docs/KEEP.md`). Before, only
  the browser that spent it knew. Seen live both ways on 2026-12-26.
- Switching off has two steps, the bot and the Pay links already handed out (`deploy/README.md`).
- The access token Discord hands over at sign-in is used once and dropped, not revoked: revoking could take the person's
  own install of the app with it.

**Discord: checked live (2026-12-25, test network, the deployed site and bot, one Discord account that owns the test server).**

| Step | Seen live |
|---|---|
| Sending in a server that has not added ZecDrop | yes, three times: private reply -> Pay -> sign in -> paid from a wallet -> the public message by itself, 2 to 6 s after the page saw the money |
| Bot restarted between the Pay link and the payment | yes: nothing is posted by itself, "Post it" posts it. Before the payment "Post it" says it is not paid yet |
| Sending where an admin added ZecDrop | yes: the install asks for "Create commands" only; the send works the same |
| Sending in a DM | the private reply only, not paid through |
| "Use External Apps" off (role, channel, or between the Pay link and the payment) | only as the server's owner, who keeps every permission: the message stayed public. The refusal and "this chat hides my messages" are tested in code only |
| Claiming | yes, twice: signed out -> Sign in with Discord -> opened through the live gate and NEAR's key network -> the amount in 13 s -> kept with the Discord account |
| Taking the money back as the sender | yes (2026-12-26): the card opened as "the sender" in 17 s, the money went back into the sender's balance |
| On a phone | partly (2026-12-26): Safari's engine (WebKit 26) at iPhone 15 size, a profile with nothing stored, two CPU cores: 0.06 paid from two kept cards, balance after 23 s, paid after 90 s, message in the chat. **Not on a real phone, and not inside Discord's own app**: how its browser hands over the page, and what happens when someone switches back to the chat while it pays, is unknown |
| A second person | no: the message named a placeholder account, and the claimed cards were made for the testing account. Whether the named person gets a notification is not known |
| Paying from a kept balance | yes (2026-12-26): two kept cards of 0.01008 paid one 0.01 send together; balance shown after 22 s, paid after 51 s, the message in the chat 5 s later |
| Test money into a Discord account's balance (`docs/TRY.md`) | yes (2026-12-26): add to balance -> send a plain card to that address -> "in your balance" after about 4 min |

One independent review (2026-12-25) found no way to open someone else's card and no leak, and six reliability gaps, all fixed
the same day with a test each: a bot that could go deaf while looking healthy, a sender losing the way back to a paid card,
undelivered replies using up the limit, a signed-out page asking for ever, the off switch, a restart in the middle of a post.

**The engine knows NU8 on the main network (2026-12-25).** From height 3,685,000, set in our code until the pinned
crates carry it (`packages/engine/src/lib.rs`, `MAINNET_NU8`; a test fails when they do). The main network stays off.

**An old card's amount shows in about 10 s, not a minute (2026-12-25, BACKLOG C4).** Sending it on still waits for the
rest of the scan.

**On hold since 2026-12-25: the @zecdrop X account and the extension's first run on real X.** The owner is widening the
product to other platforms, Discord first (picked 2026-12-25), where a bot needs neither. Lifted when the Discord
version has been judged; X comes after it.

**One-tap bot flow live on the site, bot still off (2026-12-13, BACKLOG E1).** `@zecdrop send @bob $10` -> the bot replies with a signed `/r/<post id>` link -> the sender taps Send on our page -> the browser pays @bob's sealed card from the sender's kept balance (change to a fresh kept card) or by QR. The API host serves `/price/zec-usd` and `/requests/<post id>` and pins the bot's testnet request key; the pages pin the same key. The bot service stays off until the owner's @zecdrop account and its developer app exist (`services/bot/README.md`, "Going live").

**H1 objective fixes live (2026-12-12, main `c8b44c7`, API host and pages; BACKLOG H1-F).** Plain wording and a next step on
every error the design pass found, no unsealed key on screen, a made card kept until its replacement is drawn, time limits
on every site call and on Make card, `/d` short-link pages styled like the site, and testnet text that no longer sends
anyone to a testnet Zodl (none exists: testnet cards are claimed in the browser). First pages release `0dd61b0` at
23:48Z; second release `c8b44c7` at 00:09Z added the API host fix for Cloudflare's script injection on `/d` (its front
replaced the attestor's `no-transform`; `deploy/envoy.yaml`, test through Envoy) and the testnet Zodl wording. Checked
live after each: the release gate and the post-deploy open check (`ship-pages.py`) ok; the live JS and CSS equal the
commit; `/d/<id>` as Twitterbot and as an iPhone browser answers `no-store, no-transform` with no script, the site
stylesheet, the preview tags and the refresh to `/c#`. The design choices themselves (BACKLOG H1) wait for the owner. Third pages release `5a4d1bc` at
00:20Z (BACKLOG H1-F2): money landing on the card on the page during a replace asks again, and a mode switch stops a
running make; release gate and post-deploy check ok, live JS equal to the commit. Fourth pages release `026cba8` at
00:35Z (BACKLOG H1-F3): on a testnet card, error, share and copy texts name a step that works there instead of Zodl;
mainnet wording unchanged; release gate and post-deploy check ok, live JS and claim page equal to the commit. Fifth pages release `772f2b8` at
01:05Z (after review of H1-F3): the claim page's note that money in the old Orchard pool stays on the card is now
shown (it was set, then overwritten), also on Pass it on's first screen; on testnet the send page's backup button reads
'Copy unsealed backup' and the no-Orchard address refusal names a testnet wallet; release gate and post-deploy check ok,
live JS equal to the commit. Sixth pages release `7867dbc` at 01:35Z (the release-5 check's lows): a claimed card that
still holds money in the old Orchard pool says so instead of "nothing is left"; the Orchard line reads as one paragraph;
a regtest card's address line names a regtest wallet; release gate and post-deploy check ok, live JS equal to the commit.

**Testnet only; nothing here can move real money.** Live at https://zecdrop.ships.sh: main `6627c0b` on the API host
(rebuilt, Envoy front recreated 2026-12-12 12:47Z) and the pages (Worker `76d5803c`). It carries the G2 security review's
fixes (BACKLOG G2, G2-S, G2-F: the light-wallet route passes on only gRPC headers, so no cookie or visitor address reaches
the public server; bounded block streams with resume; per-attestation X id limits with a 24 a day cap; bounded pending
sign-ins; the X lookup cap reserved before each call; https only with HSTS; a send link's recipient needs a tick;
`devCardCli` dev-only; the gate's `new` is `#[private]` in code only, the live gate is not redeployed) and the G3 docs.
The deploy rotated the session key (v2), so every earlier 30-day session ended once. Checked live after the deploy:
http answers 301 to https, HSTS on every response, favicon 200, `/probe/` 404, a chain read with a cookie set carries
none, no console error on /send, / and /kept. The daily check failed twice right after the deploy (its live scripts did not
tick the new recipient check) and was green at 12:51Z once they did (`8ce7a98`); two runs after that hit the relayer's
6-opens-an-hour limit for the check's identity, as designed. Release check after the 13:35Z pages deploy: the daily check green three
times (13:51, 13:53, 13:55Z). The daily check then moved to a fresh card (birthday 4,737,445, funded 0.0101), so its open
stays fast (first run on it green at 14:20Z: open 20.8 s, no notices); the old card is kept, not swept.

Pages redeployed 2026-12-12 13:35Z (main `41c54bd`, Worker `080486ee`, BACKLOG G5): the claim and send pages follow a
new link pasted into the same tab, and the send page's recipient label offers @handle. The API host is unchanged since
`6627c0b` (later commits touch only docs and tests there).

Money moves on the test network can wait minutes for a block (8-11 minutes for some on 2026-12-12, ~27 blocks once on
2026-12-11). Cause, checked 2026-12-12 from node source and decoded blocks: since NU8 the test network
carries a flood of large post-quantum transparent transactions, and blocks take few shielded ones; shielded transactions
paying 10,000-15,000 zats waited as long as ours (2,000; Zebra 8.0.0-rc.1 `zebra-chain/src/transaction/unmined/zip317.rs` L24 and Zakura 1.9.3
`crates/zakura-chain/src/transaction/unmined/zip317.rs` L25 price an action at 400 zats in their mempools, below the ZIP 2009 1,000 we pay, so ours has no unpaid actions). The fee is not the cause; the main network has no NU8 and is not affected.

Open: the G2 follow-ups G2-F (d)-(i) (minor); the four before-mainnet items (BACKLOG, Deferred by rule); C4 (deferred,
reason in BACKLOG); the owner's final review (A2 checked sender, B1 consent screen, B2 one-tap second card, B3 consent
explainer, D4 keep with a real X sign-in, E3 X's in-app viewer) were the final round (passed 2026-12-12, BACKLOG G7; D5 Zodl app was tried and is still open: the App Store Zodl refuses test-network cards), run with the owner's
own X account;
A5 domain deferred to the last step (after the club agrees on the name; nothing waits on it); E1 reply bot: the owner wants it; designed 2026-12-12 in
`docs/research/bot-design-2026-12.md` (command, confirmation, funding, who pays X's API costs); built after the live X checks it lists. After the owner's review: the club evaluates it as if public (`docs/TRY.md`).

| Flow | Proven live on testnet, through the deployed site | Not yet live |
|---|---|---|
| Send by message → claim in the browser | Send to my address and Pass it on (2026-12-04); a card funded from its QR code, then claimed, fee 2,000 zats (2026-12-12, E2); a card paid its face value only, passed on, then claimed (2026-12-12 wave-2 checks) | Paying the QR from a phone wallet; redeeming in the Zodl app (D5) |
| Post to @handle → open the sealed card | Daily: a v=2 card opens through the NEAR key network with an operator attestation standing in for X; an edited copy is refused; the Amount row reads the chain (smoke). Short link `/d/<id>` and its X preview (2026-12-12) | — |
| Real "Sign in with X" | Once: the owner opened a sealed card with his own X account (2026-12-04, v=1 card). The deployed `/oauth/start` answers 302 to X daily | Since then nothing through a real X sign-in (no test X account; the owner's own account is used in the final round): v=2 cards, the 30-day one-tap session (B2), the sender proof (A2), Keep it with my X account and `/k` (D4). The owner's final review covers them |
| Reply bot `@zecdrop` | — | Never run against X (E1) |

Tests on `integrate-g2` (2026-12-12, this tree): attestor 104, relayer 52, key service 28, seal 59, bot 17,
live-smoke unit 9, Envoy config 6 (`tests/deploy/envoy.test.mjs`, envoyproxy/envoy:v1.40.2), web unit 63, Playwright
113 pass and 6 skipped (E2E_PORT 19461), rerun after the G2-F fixes; card WASM 6, engine WASM 10, engine 14 Rust, gate
28 and regtest (paths unchanged by G2-F, from the integration run: E2E_PORT 19431) with `NU8=1`
all steps passed (76 checks, 0 fail, `out/run-20261212T122220Z.jsonl`). Card 42 Rust not rerun (unchanged since `integrate-r4`).

Product name: **ZecDrop** (since 2026-12-04; earlier working names zcard and Passnote). Wire formats keep their
`zcard` tags (identity strings, attestation tag, gate account) because they are part of what is signed and sealed.
States in the table below: **works** (built and its own tests pass), **mocked** (works, but a stand-in replaces the
real service), **untested** (written, never run against the real thing), **not built**. Blockers: "What blocks real
use", below the tables. Dated history (what each round built and measured): "History", at the end.

## Parts

| Part | State | What is real / what is not | Test command (from the repo root) | Last result |
|---|---|---|---|---|
| Card: secret, Bech32m key, gift.zodl.com link, Orchard-only card address (`packages/card`, Rust) | works | ZODL's own `liberated_payment.rs` vendored; checked against ZODL's vectors. Touches no chain | `cd packages/card && scripts/dock.sh cargo test` (Docker; no host Rust) | 42 pass (21 upstream + 18 facade + 3 CLI) |
| Card in the browser (`packages/card/pkg`, WASM) | works | Same code compiled to WASM, 619 KB (NU8 crates, 2026-12-12) | `cd packages/card && node --test tests/wasm.test.mjs` | 6 pass |
| Seal: identity, envelope, sealed link, release blob, browser bundle (`packages/seal`) | works | All crypto from @noble 2.4.0; known-answer vectors; bundle tested in headless Chromium under the page CSP. Since 2026-12-11 the send page makes **v=2 links**: the envelopes bind `n`, `h`, `a`, `from`, so an edited link refuses to open (FORMAT rev 3); v=1 links still open | `cd packages/seal && npm test` | ~~58 pass (2026-12-12)~~ 59 pass (whole package, with the row below; 2026-12-12, `integrate-g2`: sealed links for https origins only) |
| Seal ↔ NEAR mapping (`nearHashToG1`, FORMAT-v1 §3.1) | works | Reproduces all 4 upstream near/mpc CKD vectors and the app_id snapshots; replays a real testnet response offline | `cd packages/seal && npm test` | 46 pass |
| Key service (`services/keyservice`) | mocked, regtest only | ~~Stands in for the NEAR gate + MPC network~~ Since 2026-12-04 serves only regtest (`r`) cards: one `msk` in a dev file releases `d = msk·Q`, sealed to an X25519 app key, on a valid attestation; expiry and rate limits real. Testnet cards go through the relayer | `cd services/keyservice && npm test` | 28 pass (2026-12-12) |
| Attestor: "signed in to X as #id" (`services/attestor`) | ~~mocked / untested~~ works on testnet; real X sign-in run once (2026-12-04); sessions, sender proofs and kept cards not yet through a real sign-in | **Since 2026-12-12 (deployed 06:35Z): the short-link store** (`POST /drops`, `GET /d/<id>`, BACKLOG A3/A4): public sealed fields only, content-addressed, bounded; ~~works in tests, not yet on the server~~ live on the server since 2026-12-12. Mock mode (`mock:<id>` tokens) works. For testnet/mainnet cards it signs the 144-byte CKD app key the gate verifies (32-byte X25519 key for regtest). ~~Real mode and the OAuth PKCE flow run only against a fake X so far (an X developer account with credits exists; no OAuth client with this site's callback yet)~~ The site's X app (OAuth client with this site's callback) exists since 2026-12-04; the tests use a fake X Since 2026-12-11: a successful X sign-in also sets a 30-day first-party session (HttpOnly `__Host-` cookie, same-origin-only `/session*` routes), so a returning recipient opens the next card with one tap and no trip to X; sign-out ends the id's sessions on every browser (BACKLOG B2). Shared device trade (30 days, one tap as the shown account, sign-out everywhere): attestor README. ~~**Not yet run with a real X sign-in**~~ Run once with a real X sign-in: the owner opened a sealed card on the deployed site on 2026-12-04. Not since (no test X account; the live smoke uses an operator attestation and does not cover X sign-in): sessions, sender proofs and kept cards wait for the owner's final-review run with his own X account. `bin/operator-attest.mjs`: testnet-only attestations from the attestor key, for live tests of the claim path without X | `cd services/attestor && npm test` | 87 pass (2026-12-12, `b005ab2`); 101 pass (2026-12-12, `integrate-g2`: the G2 fixes, BACKLOG G2) |
| Reply bot `@zecdrop` (`services/bot`) | mocked / untested | Grammar, limits, injection resistance tested against a mock X; never run against the live API | `cd services/bot && npm test` | 17 pass |
| Keep it with my X account + Your kept cards `/k` (BACKLOG D4; `web/js/claim.js`, `web/js/kept.js`, `services/attestor/src/keeps.js`) | ~~built, not deployed (branch `r4-d4`; with F10 on `integrate-r4`)~~ deployed 2026-12-12 11:00Z (`b005ab2`); not run live (needs a real X sign-in) | Kept-card store and its routes real (same-origin, full session of the id only, bounded, append-only); in dev the store is in memory. The sweep is the real engine's pass-on sweep, but in e2e it runs against a scripted fake chain; never run on public testnet yet. Live: `/keeps/list` answers 401 without a session and 403 from another origin; `/k` loads with no CSP error. `docs/KEEP.md` | `cd services/attestor && npm test`; `cd web && npm test` | attestor 87, web unit 60, Playwright 104 (6 skipped), 2026-12-12 (`b005ab2` + favicon); attestor 101, web unit 63, Playwright 112 (6 skipped), 2026-12-12 (`integrate-g2`) |
| Send page `/s` and claim page `/c` (`web/`) | ~~works on testnet up to X sign-in~~ works on testnet; real X sign-in run once (2026-12-04, v=1 card); v=2 cards, sessions and keeps not yet through a real sign-in | Real card WASM and seal bundle. Since 2026-12-12 (deployed; BACKLOG A3/A4): Post mode posts the short link `/d/<id>` when the site stored and serves it, else the long link with the reason; the claim page is unchanged. Since 2026-12-11 the claim page never shows a link field as fact: before opening, "the link says …"; after opening it scans the card and shows the on-chain balance as the amount (warning if less than stated or empty), and the claim buttons reuse that scan. Testnet cards are sealed to the pinned NEAR gate and MPK (`web/js/near-constants.js`) and claimed through `/api/near/claim`; in tests the relayer's mock backend stands in for gate + MPC, and a unit test opens the recorded live testnet answer with the pages' pinned key network. Mock sign-in and mock X lookup in tests; on a site with a light-wallet server the birthday is the live chain tip minus 5 (clock estimate as fallback); regtest cards use the mock key service. Live 2026-12-04 (`tests/testnet/sealed-live.mjs`): the deployed /s sealed a testnet card with the pinned constants (no key-service call), /c sent Sign in with X to the attestor with network t and a 144-byte app key; the attestor answered 501 before the X app existed and 302 to X's authorize page after (same day). ~~Not yet opened through real X sign-in~~ Opened once through a real X sign-in by the owner (2026-12-04, v=1 card); v=2 cards not yet. Since G2 (deployed 2026-12-12 12:47Z, main `6627c0b`): the pages make, pass on or keep a card only over https (or localhost); a send link's `to=` needs the tick "This is the person I mean"; `devCardCli` only on the dev server; Pass it on checks the new card's address against its link | `cd web && npm test` (unit + Playwright e2e; needs `npm install` in `services/attestor`, `services/keyservice` and `services/relayer`) | Unit 60 pass, e2e 104 pass and 6 skipped (the dev-only CLI fallback and 5 opt-in wait-timing runs) (2026-12-12, `b005ab2` + favicon; E2E_PORT 19311). Unit 63, e2e 112 pass and 6 skipped (2026-12-12, `integrate-g2`, E2E_PORT 19431). Live 2026-12-11 on zecdrop.ships.sh: v=2 link sealed, sign-in reaches X; a funded link card showed `0.0101 ZEC on the Zcash network` 3.4 s after opening (birthday 5 blocks behind the tip; a clock-estimate birthday had made the same scan take 3+ min, fixed: Make card waits for the live tip) |
| Send by message (FORMAT-v1 §7, plain gift link for DMs) | works | Mode switch on `/s`: card made in the browser, plain gift.zodl.com link, copy/share, 'send it privately' warning; no sign-in or key service | `cd web && npm test` | covered by unit + e2e |
| Funding from the send page (BACKLOG E2, `web/`) | works on regtest and public testnet (deployed 2026-12-12) | After a card is made (both modes) the page shows a ZIP 321 request `zcash:<card UA>?amount=<face + 0.0001>` as a QR code (vendored `qr` 0.7.2 encoder, served from our origin), a tap link and copy buttons, then watches the card with the claim engine's scan: waiting / server behind / seen in a block (n of 10) / funded (10 confirmations, watch stops) / less than asked (the request switches to the missing amount) / already claimed. Regtest step 8: a card paid from its decoded QR code (parsed by upstream `zip321`) goes seen → funded and opens on the claim page with face value + reserve. Not yet tried with a phone wallet scanning the code; ~~nor on public testnet~~ live on public testnet 2026-12-12: a card's QR decoded from the page's pixels, paid from the funder wallet, watched waiting → seen → funded, then claimed (BACKLOG E2) | `cd web && npm test`; `tests/regtest/run.sh` step 8 | web unit 60, Playwright 104 (6 skipped) (2026-12-12, `b005ab2` + favicon), regtest `NU8=1` all steps (2026-12-12, branch `integrate-r4`); web unit 63, Playwright 112 (6 skipped), regtest `NU8=1` all steps passed (76 checks, 0 fail, `out/run-20261212T122220Z.jsonl`) (2026-12-12, `integrate-g2`) |
| Phone probe (`web/probe`) | untested | Static week-0 page that checks X's in-app viewer, clipboard and link handling on real phones; no automated test, not yet run on devices. Not in the site's build since G2: it runs from another origin, never the site's | open `web/probe/index.html` on a phone, served from another origin | — |
| NEAR gate contract (`contracts/gate`) | works on NEAR testnet, not locked | Checks the real-mode attestation and expiry, calls `v1.signer-prod.testnet` CKD; live end-to-end claims opened sealed cards; six attacks refused on chain (`docs/NEAR.md`). Its attestor key can be rotated in place (`set_attestor_public_key`, signed by the gate account; `scripts/set-attestor-key.sh`); since 2026-12-04 it holds the deployed attestor's key (`5cc0874b…`, tx `Psne7rhV…`), so test-key attestations are refused; its deploy key is kept until it is locked | `cd contracts/gate && scripts/dock.sh cargo test`; live: `scripts/e2e-testnet.sh` | 27 pass; live ok; 28 pass (2026-12-12, `integrate-g2`: `new` is `#[private]`, code only, the live gate is not redeployed) |
| Claim relayer (`services/relayer`) | works on NEAR testnet | Checks a claim the way the gate would, then sends `gate.claim` from a function-call key (gate's `claim` only) and pays the gas; per-IP, per-identity and daily limits; a replayed claim body sends no second transaction. Mock backend (local msk standing in for gate + MPC, loopback only) for dev and e2e. The NEAR backend ran one live claim through `bin/relayer.mjs`, and one through the deployed site (`RELAYER_URL=https://zecdrop.ships.sh/api/near`, tx `Ha1ifWUX…`, 9.4 s, card opened). A gate refusal re-reads the gate's attestor key at once | `cd services/relayer && npm test`; live (opt-in, spends testnet gas): `npm run live-testnet` | 52 pass (2026-12-12, `b005ab2`; 2026-12-12, `integrate-g2`); live ok |
| Claim in the browser: Send to my address / Pass it on (`packages/engine` WASM + claim page) | works on regtest and public testnet | Scans the card, builds and proves a fully shielded v6 sweep in the browser; pass-it-on mints a new card first. A second claim of a card already claimed is refused from the chain (regtest "already claimed" step); a second broadcast while the first is still unmined is covered only by stubbed-engine e2e tests (the page reads a refusal as a race only when a fresh scan finds the card empty), not yet by a recorded run on a node. **Live on testnet 2026-12-04** through https://zecdrop.ships.sh (gRPC-web → a public testnet light-wallet server): Send to my address `e7309454…` (69 s to broadcast, 10 confirmations shown), Pass it on `74dbe4ea…` (new card link on screen before the money moved). Same day on https://zecdrop.ships.sh after the rename: the passed-on card claimed to an address, `363f8fb8…` (25 s to broadcast). Mainnet claiming switched off; ~~Keep-in-browser wallet not built~~ replaced by Keep it with my X account (row above) | `cd packages/engine && npm test`; chain: `tests/regtest/run.sh`; live: `tests/regtest/browser/claim.mjs --base https://zecdrop.ships.sh --live` (fund the card first, `tests/testnet/FUNDER.md`) | engine 14 Rust + 7 WASM, regtest `NU8=1` all steps (2026-12-12, branch `integrate-r4`); testnet 2/2 flows; engine 14 Rust + 10 WASM, regtest `NU8=1` all steps passed (76 checks, 0 fail, `out/run-20261212T122220Z.jsonl`) (2026-12-12, `integrate-g2`: chain reads with credentials omitted, block ranges of at most 5,000, a stream the front cuts resumes from the next block) |
| Zcash chain: fund a card, claim it (`tests/regtest`) | works on regtest | Zebra 7.2.0 with NU7: funding tx is v6 and Ironwood-only, claim sweeps it fully shielded, OVK discarded, a second claim fails. Public testnet too (cards funded from a test wallet, `tests/testnet/FUNDER.md`; claims above). Not the Zodl app itself | `tests/regtest/run.sh` (Docker) | all steps pass with `NU8=1` incl. the browser pass-it-on and funding from the send page's QR code (2026-12-12, branch `integrate-r4`, `out/run-20261212T071558Z.jsonl`) |
| Hosting | works (testnet) | Pages: static `dist/` on a CDN at https://zecdrop.ships.sh, which forwards `/api/*` to the API host (and `/d/*` for short links: deployed 2026-12-12 06:35Z; runbook `deploy/README.md`). API host: `deploy/` (Envoy front + real-mode attestor + NEAR relayer, locked containers; `deploy/README.md`) running on a test server since 2026-12-04, revived by its health timer when a service stops (tested). Since G2 (deployed 2026-12-12 12:47Z, main `6627c0b`): the light-wallet routes pass on only gRPC headers, block streams have their own cluster and a 120 s limit, HSTS on every answer, and the pages' Worker redirects plain http to https | live checks above; `docker compose -f deploy/compose.yml config`; `node --test tests/deploy/envoy.test.mjs` (Docker) | all routes answer (2026-12-12, `b005ab2`); config ok; Envoy config 4 pass (2026-12-12, `integrate-g2`) |
| Daily live smoke + X app watch (`tests/testnet/smoke.mjs`, BACKLOG G1, B4) | works; X app watch deployed 2026-12-12 | The smoke re-runs `sealed-live.mjs` and `sealed-open-live.mjs` on the live testnet site daily; a failed check exits 3 and is reported to the maintainer. Since B4 (2026-12-12) it also reads x.com's apple-app-site-association and adds a **notice** (summary field `notices`, never a failure, never a different exit code) when a production X iOS app (`8248RGMF2D.com.atebits.Tweetie2`, `N66CZ3Y3BX.com.twitter.*`) would take `/i/oauth2/authorize`, judged with iOS's first-match rules on our real authorize URL. A failed fetch is logged as `unchecked`; only 7 unchecked runs in a row become a notice. 2026-12-12: only the internal dogfood build claims it | `node --test tests/testnet/*.test.mjs` (fixture: x.com's file saved 2026-12-12) | 9 pass (2026-12-12; 2026-12-12, `integrate-g2`); live smoke green, last 11:01Z |

## Where the wait goes (BACKLOG C1, live testnet, 2026-12-11)

Measured on https://zecdrop.ships.sh with `tests/testnet/sealed-open-live.mjs` (an operator attestation stands in for X's
sign-in, so the X redirect itself is not timed) and the relayer's own logs.

| Leg | Before C2 | After C2 (deployed baf8ed4) | Deployed ca97382 (2026-12-12, 3 smoke runs) |
|---|---|---|---|
| Attestation (sign-in check) | 1.2-1.6 s | 1.4 s | 1.2-1.6 s |
| Claim page load after the sign-in return | 0.3-0.9 s | 0.4-0.6 s | 0.4 s |
| Key release: relayer → NEAR gate → MPC answer | 8.5-9.2 s (submit 1.8-2.5 s, final 5.8-6.7 s) | 6.1-7.1 s (waits for the executed answer, not finality) | 6.3-7.0 s |
| Key arrives → card open (unmask, check against the pinned master key, card module) | 0.35-0.6 s | 0.5-0.7 s (module loaded during the release) | 0.7 s |
| Card open → Amount row from the chain (scan) | ~2.0 s | ~2.1 s | 2.8-5.8 s: mostly the light-wallet server's call times and the smoke card's age, plus the engine's WASM loading only after opening (fixed in 38ae3e8, ~~not deployed~~ deployed with `b005ab2`, 2026-12-12); see below |
| **Sign-in return → card open** | **~9-10 s** | **7.2-8.3 s** | **7.9-8.2 s** |
| **Sign-in return → money visible (Amount row)** | ~11-12 s (sum of the rows) | 8.8-11.1 s | **10.7-13.9 s** |

Why the Amount row slowed after ca97382 (BACKLOG F9, measured 2026-12-11/12): three things, and the build is the
smallest. (1) The light-wallet server: the read makes four calls one after another to a public testnet server
(latest block, server info, tree state, then the blocks); each usually takes 0.2-0.3 s but single calls took 1.5-3.2 s,
so the same build read the same smoke card (446 blocks) in 5.8 s and then 2.8 s, 40 s apart. (2) The smoke card's age:
its birthday is fixed, so each run scans more blocks (de05522's ~2 s runs scanned 72-225 blocks, ca97382's 442-1211);
an empty card reads in 1.6-1.9 s at 5 blocks, 2.3 s at 300 and 8-11 s at 1000-2000 (BACKLOG C4). (3) ca97382 loaded the
claim engine's WASM only after the card opened (fixed in 38ae3e8, ~~not deployed~~ deployed with `b005ab2`, 2026-12-12). Same card, same minutes, builds
alternating, 2146-2150 blocks: ca97382 8.6 / 8.4 / 8.0 s with the WASM asked for 0-45 ms after opening; r3-f9
8.5 / 6.8 / 8.6 s with it asked for 6.2-6.5 s before opening, during the key release. The live script logs
`blocksScanned`, so compare smoke timings only between runs with similar counts.

Live testnet, 2026-12-11 from ~19:58Z: the public light-wallet server's node reports consensus branch 0x42E13092 (NU8);
~~its lightwalletd's latest block stops at ~4728300 and goes down~~ (true until ~2026-12-12 00:38Z; since then its
lightwalletd tip equals the node height, e.g. 4735547 at 13:52Z, so the server follows NU8). ~~Our engine still refuses
the server ("on a different Zcash network"), so amount reads and claims on the live claim page fail until NU8 support
lands in the pinned crates and the engine is rebuilt (BACKLOG G4).~~ Fixed: G4 deployed 2026-12-12 (main ce9332a, NU8 note
above).

Waiting for the executed answer instead of finality is safe on mainnet too: the gate writes no state and the released
key is the same every time, so a dropped block undoes nothing (relayer README, "Executed, not final").

The amount comes from a chain read that starts when the card opens, so the key release and the chain read add up: the
time to "money visible" is the last row, not the card-open row. The read cannot start earlier, because the card's
address is known only once the key arrives.

Claiming after that (Send to my address): scan ~2-5 s, prove and broadcast 25-70 s in the browser, then confirmations
at 25 s a block.

## What blocks real use

1. **NEAR CKD: sign-off, then mainnet.** Wired and proven on NEAR testnet (`docs/NEAR.md`). ~~Still open: near/mpc maintainers confirm CKD-as-IBE is sound~~ Asked 2026-12-13 in https://github.com/near/mpc/issues/5630 and answered 2026-12-17 by SimonRastikian (near/mpc contributor): "What you’re building should probably be fine (this statement is not backed by a formal proof what so ever)"; they guarantee CKD with the sig hashed is a VRF, the same derivation path always gives the same secret, and the construction is supported indefinitely; a post-quantum CKD is expected "in Q1" (written 2026-12-17, so Q1 2027) and they advise targeting it or migrating once it ships. Not answered: whether anything other than the gate can obtain `sig`, which domain to pin, which parts of the call stay fixed. The owner thanked them and closed the issue the same day. An informal yes, not a confirmation: mainnet stays the owner's decision (project rule), and a post-quantum CKD migration is now on the backlog; ~~a browser claim through real X sign-in (waits on 2a)~~ (done once by the owner, 2026-12-04); locking the gate; the four before-mainnet items from the G2 review (`docs/BACKLOG.md`, Deferred by rule: an attestation bound to its gate account, a revocable attestor key for a locked gate, IPv6 /64 keying, log linkability). ~~Telling the testnet gate the deployed attestor's key~~: done 2026-12-04. ~~The claim page calling the gate instead of the mock key service; the attestor signing the 144-byte app key; who pays NEAR gas~~: done 2026-12-04 (claim page → `/api/near/claim` → relayer, which pays the gas; attestor `appkey.js`).
2. ~~**X developer app.**~~ Corrected 2026-12-04: Ryan's X developer account exists, with prepaid credits. Still needed for the product: ~~(a) an OAuth 2.0 client in that account with this site's callback URL (`https://zecdrop.ships.sh/api/attestor/oauth/callback`), for real "Sign in with X", plus its app-only bearer for handle lookups — the site is ready for both (empty `X_CLIENT_ID` → `/oauth/*` answers 501)~~ (done 2026-12-04: the X app "ZecDrop" with this callback and its bearer are configured on the API host; lookups on); ~~(b) a host for the attestor~~ (done 2026-12-04; the bot is not deployed); (c) the bot's own X account and token; (d) handle → id lookups, billed per user.
   ~~Both are tested only against fakes.~~ The bot (c, d) is tested only against a fake X.
3. ~~**Zebra regtest proof.**~~ Done 2026-12-04 (`tests/regtest/run.sh`). ~~Still open: the same on public testnet~~ (done 2026-12-04 in the browser). Still open: a claim through the real Zodl app.
4. ~~**Hosting.**~~ Done for testnet 2026-12-04 (rows above). Was: a domain for the pages (static, strict CSP, same-origin `/api/*` routes), and a host for the attestor
   (a TEE later, per the design). ~~The mock key service is retired once NEAR is wired.~~ NEAR is wired for testnet;
   the key service stays for regtest only. ~~The API host stack is written (`deploy/`), not yet running on a server.~~ Running since 2026-12-04 (`deploy/README.md`).

Outside our control, still open: zcash/zips PR #1460 (the gift link format) is unmerged; Zodl's Android app links
return 404, so recipients copy and paste.

## History

Dated entries, kept as written (only claims later found wrong are struck). "Now" and the tables above supersede them.

**2026-12-12 summary (the "Now" of `g3-docs`; replaced by "Now" on 2026-12-12):**

**Testnet only; nothing here can move real money.** Live at https://zecdrop.ships.sh: main `b005ab2` on the API host
(rebuilt 2026-12-12 11:00Z) and the pages (Worker `35e662ea`); every page file the site serves matches the commit byte
for byte (checked 2026-12-12 ~11:10Z). Everything in `docs/BACKLOG.md` groups A to G up to F11 and D4 is built and deployed. Open:
~~G2 (security review), G3 (these docs)~~ (built 2026-12-12, branch `integrate-g2`), C4 (optional), the owner's items (A5 domain, B1 consent screenshot, D5 Zodl
app, E1 bot account, E3 phone probe) and the hand-over.

| Flow | Proven live on testnet, through the deployed site | Not yet live |
|---|---|---|
| Send by message → claim in the browser | Send to my address and Pass it on (2026-12-04); a card funded from its QR code, then claimed, fee 2,000 zats (2026-12-12, E2) | Paying the QR from a phone wallet; redeeming in the Zodl app (D5) |
| Post to @handle → open the sealed card | Daily: a v=2 card opens through the NEAR key network with an operator attestation standing in for X; an edited copy is refused; the Amount row reads the chain (smoke, last green 2026-12-12 11:01Z). Short link `/d/<id>` and its X preview (2026-12-12) | — |
| Real "Sign in with X" | Once: the owner opened a sealed card with his own X account (2026-12-04, v=1 card). The deployed `/oauth/start` answers 302 to X daily | Since then nothing through a real X sign-in (the test X account is suspended): v=2 cards, the 30-day one-tap session (B2), the sender proof (A2), Keep it with my X account and `/k` (D4). The owner's final review covers them |
| Reply bot `@zecdrop` | — | Never run against X (E1) |

Tests on the `g3-docs` branch (this commit's code = `b005ab2` + the favicon), 2026-12-12: attestor 87, relayer 52,
key service 28, seal 58, bot 17, live-smoke unit 9, card WASM 6, engine WASM 7, web unit 60, Playwright 104 pass and 6
skipped (E2E_PORT 19311). Not rerun since `integrate-r4` (their code is unchanged): engine 14 Rust, card 42 Rust, gate
27, regtest with `NU8=1` all steps (`out/run-20261212T071558Z.jsonl`, 75 checks, every tx branch 42e13092).

~~Since 2026-12-11 the build to a finished product is tracked in `docs/BACKLOG.md` (items, checks, definition of finished).~~
Still true; moved here.

~~**Nothing here can move real money yet: testnet only.** Live at https://zecdrop.ships.sh (testnet): send by message
and claim in the browser work end to end on public testnet; Post to @handle reaches X's sign-in page (the site's X app is configured since 2026-12-04); a real sign-in opening a
sealed drop is the last unproven step. The blockers are at the bottom.~~ (2026-12-11 summary; replaced by "Now".)

**2026-12-12, testnet NU8 (BACKLOG G4; deployed 2026-12-12 05:41Z (Cloudflare deploy record): main ce9332a, pages Worker 81e8a030; live smoke green 3 times, smoke card read 0.0101 TAZ from the NU8 chain and opened through NEAR):** public testnet activated NU8 (ZIP 280,
branch 0x42E13092) at 4,726,000 on 12-11, and the deployed engine (crates without NU8) refuses its light-wallet server,
~~so no amount read or claim works live until `r3-g4` is deployed~~ (fixed: deployed, see the heading). `r3-g4` moves every librustzcash crate (engine, card,
regtest harness) to one git revision with NU8 (librustzcash main `6a663d8a`: no published `zcash_client_backend` builds against `zcash_protocol` 0.12 yet, and mixing git and crates.io crates gives two copies of `zcash_protocol`; back to exact crates.io pins once `zcash_client_backend` 0.26 ships, librustzcash #3210), keeps the branch check (now NU8-aware; mainnet unchanged, no NU8 height
there), follows a regtest node's own upgrade, and restarts a scan further back when the server's tree state belongs to
the abandoned branch (testnet.zec.rocks still serves those for 4,726,000..4,727,984; the smoke card was born at
4,726,151). Fees now follow ZIP 2009 (2,000 zats for a one-note sweep instead of 10,000; measured live 2026-12-12: claim tx `e47ee1ac…`, v6 under NU8, card 110,000 → claimant 108,000). Proven: engine 13 Rust + 7
WASM, card 42 + 6, regtest 63 checks + unit test on Zebra 7.2.0 and on Zebra 8.0.0-rc.1 with NU8 (every tx v6 under
the node's branch), web unit 48, Playwright 68 (6 skipped), services as below; live with these pages against the live
API: the smoke card opens and its Amount row reads the chain (0: its 12-11 funding was NU7-built and exists only on the
dead branch; re-funded on the NU8 chain, tx `ede71807…`), and a new card funded from the rebuilt funder
(`tests/testnet/FUNDER.md`) was claimed to an address at height 4,735,675, tx `a8bca95c…`, v6, branch 42e13092,
10 confirmations.

**2026-12-12, after the F1-F8 fixes (ca97382, deployed):** attestor 58, relayer 51, key service 28, seal 58, web unit 48,
web Playwright 68 pass (6 skipped: 5 timing runs off by default, 1 needs a local binary), engine 7 Rust + 6 WASM,
regtest 64 checks, each run on the merged head by the integrator and again by two reviewers who did not build it. Where a
row's last result below differs, this line is newer.

**2026-12-12, short links and the X preview (BACKLOG A3/A4, branch `r3-a3a4`, built, not deployed):** the send page posts
`https://<site>/d/<id>` (43 characters instead of 562-682); the attestor keeps the link's public sealed fields and
answers `/d/<id>` with X's preview tags and a refresh to the long link (`docs/SHORT-LINKS.md`). Review fixes the same
day: the send page no longer says the post always leads to the reclaim copy (a short link reaches it only for the
store's `keep_days`, 365 by default; the long link is shown open to keep), the preview names the sender's reclaim
account as a second reader, a `/d` read over the limit gets an HTML page, bad `DROPS_*` settings stop the start, and
store-full and per-address write tags are logged (live check of the per-address limit: `deploy/README.md`). Attestor 68,
relayer 51, key service 28, seal 58, web unit 50, web Playwright 71 pass (6 skipped, as before) on that branch.

Test results below: clean-state rerun by an independent verifier on 2026-12-04 after round 2, plus the follow-up fixes
(dust floor, readable sign-in error) run the same day. Seal, key service, attestor, relayer, web and gate rows rerun
2026-12-04 after the NEAR claim path was wired.

**2026-12-12, branch `r3-e2` (BACKLOG E2, funding from the send page, not deployed):** web unit 53, Playwright 75 (6
skipped as before), regtest 76 checks (step 8 added); attestor 58, relayer 51, key service 28, seal 58 unchanged.

**2026-12-12, branch `r3-f9` (BACKLOG F9, minors and the amount-read slowdown, not deployed):** attestor 58, relayer 52,
key service 28, seal 58, web unit 49, Playwright 77 (6 skipped as before) on that branch.

**2026-12-12, branch `integrate-r3` (B4, A3/A4, E2 and F9 together, not deployed):** attestor 68, relayer 52, key
service 28, seal 58, live-smoke unit 9, web unit 56, Playwright 87 (6 skipped as before). Engine and regtest are
unchanged by F9 (last results: engine 7 Rust + 6 WASM on ca97382, regtest 76 checks on `r3-e2`). ~~The lines above are
older than this one; where they differ, this line is newer.~~ Superseded by the next line.

**2026-12-12, branch `integrate-r3` rebased onto main 7aaff41 (round 3 on top of G4/NU8, not deployed):** attestor 68,
relayer 52, key service 28, seal 58, live-smoke unit 9, web unit 56, Playwright 87 (6 skipped as before), engine 13 Rust
+ 7 WASM, regtest with `NU8=1` 76 checks + the unit test, 0 failed (`out/run-20261212T060409Z.jsonl`: every tx branch
42e13092, fee 2,000; step 8 pays a card from its decoded QR code under NU8). The dev stack's attestor per-IP minute is
raised as the relayer's is (a fast Playwright run passed 240 a minute and three sign-ins got 429, before the rebase too).
~~The lines above are older than this one; where they differ, this line is newer.~~ Superseded by the next line.

**2026-12-12, branch `r4-f10` (BACKLOG F10: round 3's review minors, on top of `integrate-r3`, not deployed):** the claim
page's Amount row gets a **Check again** button (the way to read the chain again, instead of naming Send / Pass it on);
a second tab with no new card takes up the one another tab made or is moving money into; the send page's step 2 says what
is true per funding state and drops Copy card address once nothing more is asked; a server on another Zcash network ends
the funding watch with a next step; the attestor charges the site's short-link day only for a stored link, gives `/d`
reads their own per-address minute (600), never rewrites `drops.jsonl` on load, and the preview says "@bob made a
ZecDrop"; the web README states the QR encoder's real trust basis (it runs beside the card). Attestor 71, relayer 52, key
service 28, seal 58, live-smoke unit 9, web unit 58, Playwright 93 (6 skipped as before), engine 14 Rust (new: a
restarted scan finds, witnesses and sweeps a card note) + 7 WASM (WASM unchanged), regtest with `NU8=1` all steps passed
(`out/run-20261212T062902Z.jsonl`, every tx branch 42e13092).

**2026-12-12, branch `r4-d4` (BACKLOG D4 "Keep it with my X account", rebased onto `main` d68b5cb, built, not deployed):**
after a sealed card opens, the claim page can move its money into a fresh card sealed only to the signed-in X account (no
reclaim copy, so the sender can no longer take it back); the site keeps that card's sealed fields (never its key) under
an HMAC of the X id, and "Your kept cards" (`/k`) lists and opens them on any device after an X sign-in (`docs/KEEP.md`).
Review fixes: a kept card counts as kept only after the site's checked answer (a reload no longer shows, or sweeps
into, a card the site never stored); the backup list on `/k` gets a card only once money moves into it; a torn last line
in `keeps.jsonl` no longer takes the next card with it; a high-water log at 80% of the store's cap.
Attestor 80, relayer 52, key service 28, seal 58, live-smoke unit 9, web unit 58, Playwright 92 (6 skipped as before).
Engine and regtest unchanged by D4 (the keep sweep is pass-on's sweep). Not yet run live.

**2026-12-12, branch `integrate-r4` (F10 and D4 together on `main` d68b5cb, not deployed):** `r4-f10`'s four commits
and `r4-d4`'s two, picked in that order, plus one integration commit: the keep routes' account and site days count
stored cards only, as F10 made the short-link day (a repeat, a 409 or a 507 costs nothing). Attestor 84, relayer 52, key
service 28, seal 58, live-smoke unit 9, web unit 60, Playwright 98 (6 skipped as before; E2E_PORT 19111), engine 14
Rust + 7 WASM (the committed WASM is main's, and a rebuild from this head reproduced it byte for byte: F10's engine
change is test-only), regtest with `NU8=1` all steps passed (`out/run-20261212T071558Z.jsonl`: 75 checks passed, 0 failed, the same
check list as the `integrate-r3` and `r4-f10` runs; every tx branch 42e13092). The lines above are older than this one; where they differ,
this line is newer.

**2026-12-12, `integrate-r4` review fixes (rebased onto `main` 0771f09 with F11, not deployed):** attestor: a keep write
that fails part-way at runtime marks the file torn, so the next acknowledged card survives a restart; a missing keep key
beside a store with cards stops the start; a full short-link store pruning while the clock is still wrong keeps lines
that only looked expired at load. Claim page: Keep replaces the empty card of a first Pass it on tap; with storage
blocked a retry reuses one kept card and the Amount row is still read; a sign-in check the site turned away is said as
that; Keep is offered to the recipient only; the in-app banner names Keep only where it is offered; a claimed card names
Your kept cards; Pass it on re-reads another tab's card after its mint. Send page: the 'chain' stop names Zodl. KEEP.md:
the attestor volume (store + signing key) opens every kept card. Attestor 87, relayer 52, key service 28, seal 58,
live-smoke unit 9, web unit 60, Playwright 103 (6 skipped as before; E2E_PORT 19141). Engine and regtest paths
unchanged by these fixes (their last runs are in the line above).
