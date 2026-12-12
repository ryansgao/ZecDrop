# Status (2026-12-11)

Since 2026-12-11 the build to a finished product is tracked in `docs/BACKLOG.md` (items, checks, definition of finished).

Product name: **ZecDrop** (since 2026-12-04; earlier working names zcard and Passnote). Wire formats keep their
`zcard` tags (identity strings, attestation tag, gate account) because they are part of what is signed and sealed.

**Nothing here can move real money yet: testnet only.** Live at https://zecdrop.ships.sh (testnet): send by message
and claim in the browser work end to end on public testnet; Post to @handle reaches X's sign-in page (the site's X app is configured since 2026-12-04); a real sign-in opening a
sealed drop is the last unproven step. The blockers are at the bottom.
States: **works** (built and its own tests pass), **mocked** (works, but a stand-in replaces the real service),
**untested** (written, never run against the real thing), **not built**.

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

## Parts

| Part | State | What is real / what is not | Test command (from the repo root) | Last result |
|---|---|---|---|---|
| Card: secret, Bech32m key, gift.zodl.com link, Orchard-only card address (`packages/card`, Rust) | works | ZODL's own `liberated_payment.rs` vendored; checked against ZODL's vectors. Touches no chain | `cd packages/card && scripts/dock.sh cargo test` (Docker; no host Rust) | 42 pass (21 upstream + 18 facade + 3 CLI) |
| Card in the browser (`packages/card/pkg`, WASM) | works | Same code compiled to WASM, 619 KB (NU8 crates, 2026-12-12) | `cd packages/card && node --test tests/wasm.test.mjs` | 6 pass |
| Seal: identity, envelope, sealed link, release blob, browser bundle (`packages/seal`) | works | All crypto from @noble 2.4.0; known-answer vectors; bundle tested in headless Chromium under the page CSP. Since 2026-12-11 the send page makes **v=2 links**: the envelopes bind `n`, `h`, `a`, `from`, so an edited link refuses to open (FORMAT rev 3); v=1 links still open | `cd packages/seal && npm test` | 58 pass (whole package, with the row below; 2026-12-12) |
| Seal ↔ NEAR mapping (`nearHashToG1`, FORMAT-v1 §3.1) | works | Reproduces all 4 upstream near/mpc CKD vectors and the app_id snapshots; replays a real testnet response offline | `cd packages/seal && npm test` | 46 pass |
| Key service (`services/keyservice`) | mocked, regtest only | ~~Stands in for the NEAR gate + MPC network~~ Since 2026-12-04 serves only regtest (`r`) cards: one `msk` in a dev file releases `d = msk·Q`, sealed to an X25519 app key, on a valid attestation; expiry and rate limits real. Testnet cards go through the relayer | `cd services/keyservice && npm test` | 28 pass |
| Attestor: "signed in to X as #id" (`services/attestor`) | mocked / untested | **Since 2026-12-12 (built, not deployed): the short-link store** (`POST /drops`, `GET /d/<id>`, BACKLOG A3/A4): public sealed fields only, content-addressed, bounded; works in tests, not yet on the server. Mock mode (`mock:<id>` tokens) works. For testnet/mainnet cards it signs the 144-byte CKD app key the gate verifies (32-byte X25519 key for regtest). Real mode and the OAuth PKCE flow run only against a fake X so far (an X developer account with credits exists; no OAuth client with this site's callback yet) Since 2026-12-11: a successful X sign-in also sets a 30-day first-party session (HttpOnly `__Host-` cookie, same-origin-only `/session*` routes), so a returning recipient opens the next card with one tap and no trip to X; sign-out ends the id's sessions on every browser (BACKLOG B2). Shared device trade (30 days, one tap as the shown account, sign-out everywhere): attestor README. **Not yet run with a real X sign-in** (the test X account is suspended; the live smoke uses an operator attestation and does not cover X sign-in): closed by the owner's final-review run with his own X account. `bin/operator-attest.mjs`: testnet-only attestations from the attestor key, for live tests of the claim path without X | `cd services/attestor && npm test` | 84 pass (2026-12-12, branch `integrate-r4`: F10 and D4 together); 100 pass (2026-12-13, branch `g2-services`: G2 services fixes, BACKLOG G2-S) |
| Reply bot `@zecdrop` (`services/bot`) | mocked / untested | Grammar, limits, injection resistance tested against a mock X; never run against the live API | `cd services/bot && npm test` | 17 pass |
| Keep it with my X account + Your kept cards `/k` (BACKLOG D4; `web/js/claim.js`, `web/js/kept.js`, `services/attestor/src/keeps.js`) | built, not deployed (branch `r4-d4`; with F10 on `integrate-r4`) | Kept-card store and its routes real (same-origin, full session of the id only, bounded, append-only); in dev the store is in memory. The sweep is the real engine's pass-on sweep, but in e2e it runs against a scripted fake chain; never run on public testnet yet. `docs/KEEP.md` | `cd services/attestor && npm test`; `cd web && npm test` | attestor 87, web unit 60, Playwright 103 (6 skipped), 2026-12-12 (branch `integrate-r4`, with F10 and the review fixes) |
| Send page `/s` and claim page `/c` (`web/`) | works on testnet up to X sign-in | Real card WASM and seal bundle. Since 2026-12-12 (built, not deployed; BACKLOG A3/A4): Post mode posts the short link `/d/<id>` when the site stored and serves it, else the long link with the reason; the claim page is unchanged. Since 2026-12-11 the claim page never shows a link field as fact: before opening, "the link says …"; after opening it scans the card and shows the on-chain balance as the amount (warning if less than stated or empty), and the claim buttons reuse that scan. Testnet cards are sealed to the pinned NEAR gate and MPK (`web/js/near-constants.js`) and claimed through `/api/near/claim`; in tests the relayer's mock backend stands in for gate + MPC, and a unit test opens the recorded live testnet answer with the pages' pinned key network. Mock sign-in and mock X lookup in tests; on a site with a light-wallet server the birthday is the live chain tip minus 5 (clock estimate as fallback); regtest cards use the mock key service. Live 2026-12-04 (`tests/testnet/sealed-live.mjs`): the deployed /s sealed a testnet card with the pinned constants (no key-service call), /c sent Sign in with X to the attestor with network t and a 144-byte app key; the attestor answered 501 before the X app existed and 302 to X's authorize page after (same day). Not yet opened through real X sign-in | `cd web && npm test` (unit + Playwright e2e; needs `npm install` in `services/attestor`, `services/keyservice` and `services/relayer`) | Unit 60 pass, e2e 98 pass and 6 skipped (the dev-only CLI fallback and 5 opt-in wait-timing runs) (2026-12-12, branch `integrate-r4`: F10 and D4 on main d68b5cb). Live 2026-12-11 on zecdrop.ships.sh: v=2 link sealed, sign-in reaches X; a funded link card showed `0.0101 ZEC on the Zcash network` 3.4 s after opening (birthday 5 blocks behind the tip; a clock-estimate birthday had made the same scan take 3+ min, fixed: Make card waits for the live tip) |
| Send by message (FORMAT-v1 §7, plain gift link for DMs) | works | Mode switch on `/s`: card made in the browser, plain gift.zodl.com link, copy/share, 'send it privately' warning; no sign-in or key service | `cd web && npm test` | covered by unit + e2e |
| Funding from the send page (BACKLOG E2, `web/`) | works on regtest; built, not deployed (branch `r3-e2`) | After a card is made (both modes) the page shows a ZIP 321 request `zcash:<card UA>?amount=<face + 0.0001>` as a QR code (vendored `qr` 0.7.2 encoder, served from our origin), a tap link and copy buttons, then watches the card with the claim engine's scan: waiting / server behind / seen in a block (n of 10) / funded (10 confirmations, watch stops) / less than asked (the request switches to the missing amount) / already claimed. Regtest step 8: a card paid from its decoded QR code (parsed by upstream `zip321`) goes seen → funded and opens on the claim page with face value + reserve. Not yet tried with a phone wallet scanning the code, nor on public testnet | `cd web && npm test`; `tests/regtest/run.sh` step 8 | web unit 60, Playwright 98 (6 skipped), regtest `NU8=1` all steps (2026-12-12, branch `integrate-r4`) |
| Phone probe (`web/probe`) | untested | Static week-0 page that checks X's in-app viewer, clipboard and link handling on real phones; no automated test, not yet run on devices. Not in the production build since G2 (branch `g2-pages`): it runs from another origin, never the site's | open `web/probe/index.html` on a phone, served from another origin | — |
| NEAR gate contract (`contracts/gate`) | works on NEAR testnet, not locked | Checks the real-mode attestation and expiry, calls `v1.signer-prod.testnet` CKD; live end-to-end claims opened sealed cards; six attacks refused on chain (`docs/NEAR.md`). Its attestor key can be rotated in place (`set_attestor_public_key`, signed by the gate account; `scripts/set-attestor-key.sh`); since 2026-12-04 it holds the deployed attestor's key (`5cc0874b…`, tx `Psne7rhV…`), so test-key attestations are refused; its deploy key is kept until it is locked | `cd contracts/gate && scripts/dock.sh cargo test`; live: `scripts/e2e-testnet.sh` | 27 pass; live ok; 28 pass (2026-12-13, branch `g2-services`: `new` is `#[private]`, code only, the live gate is not redeployed) |
| Claim relayer (`services/relayer`) | works on NEAR testnet | Checks a claim the way the gate would, then sends `gate.claim` from a function-call key (gate's `claim` only) and pays the gas; per-IP, per-identity and daily limits; a replayed claim body sends no second transaction. Mock backend (local msk standing in for gate + MPC, loopback only) for dev and e2e. The NEAR backend ran one live claim through `bin/relayer.mjs`, and one through the deployed site (`RELAYER_URL=https://zecdrop.ships.sh/api/near`, tx `Ha1ifWUX…`, 9.4 s, card opened). A gate refusal re-reads the gate's attestor key at once | `cd services/relayer && npm test`; live (opt-in, spends testnet gas): `npm run live-testnet` | 52 pass (2026-12-12, branch `integrate-r4`); live ok |
| Claim in the browser: Send to my address / Pass it on (`packages/engine` WASM + claim page) | works on regtest and public testnet | Scans the card, builds and proves a fully shielded v6 sweep in the browser; pass-it-on mints a new card first. A second claim of a card already claimed is refused from the chain (regtest "already claimed" step); a second broadcast while the first is still unmined is covered only by stubbed-engine e2e tests (the page reads a refusal as a race only when a fresh scan finds the card empty), not yet by a recorded run on a node. **Live on testnet 2026-12-04** through https://zecdrop.ships.sh (gRPC-web → a public testnet light-wallet server): Send to my address `e7309454…` (69 s to broadcast, 10 confirmations shown), Pass it on `74dbe4ea…` (new card link on screen before the money moved). Same day on https://zecdrop.ships.sh after the rename: the passed-on card claimed to an address, `363f8fb8…` (25 s to broadcast). Mainnet claiming switched off; Keep-in-browser wallet not built | `cd packages/engine && npm test`; chain: `tests/regtest/run.sh`; live: `tests/regtest/browser/claim.mjs --base https://zecdrop.ships.sh --live` (fund the card first, `tests/testnet/FUNDER.md`) | engine 14 Rust + 7 WASM, regtest `NU8=1` all steps (2026-12-12, branch `integrate-r4`); testnet 2/2 flows; engine 14 Rust + 10 WASM, regtest `NU8=1` all steps (2026-12-13, branch `g2-services`, `out/run-20261212T120523Z.jsonl`: chain reads with credentials omitted, block ranges of at most 5,000, a stream the front cuts resumes from the next block) |
| Zcash chain: fund a card, claim it (`tests/regtest`) | works on regtest | Zebra 7.2.0 with NU7: funding tx is v6 and Ironwood-only, claim sweeps it fully shielded, OVK discarded, a second claim fails. Public testnet too (cards funded from a test wallet, `tests/testnet/FUNDER.md`; claims above). Not the Zodl app itself | `tests/regtest/run.sh` (Docker) | all steps pass with `NU8=1` incl. the browser pass-it-on and funding from the send page's QR code (2026-12-12, branch `integrate-r4`, `out/run-20261212T071558Z.jsonl`) |
| Hosting | works (testnet) | Pages: static `dist/` on a CDN at https://zecdrop.ships.sh, which forwards `/api/*` to the API host (short links need `/d/*` forwarded too, and the Envoy `/d/` route: built 2026-12-12, not deployed). API host: `deploy/` (Envoy front + real-mode attestor + NEAR relayer, locked containers; `deploy/README.md`) running on a test server since 2026-12-04, revived by its health timer when a service stops (tested) | live checks above; `docker compose -f deploy/compose.yml config` | all routes answer; config ok |
| Daily live smoke + X app watch (`tests/testnet/smoke.mjs`, BACKLOG G1, B4) | smoke works; X app watch built, not deployed | The smoke re-runs `sealed-live.mjs` and `sealed-open-live.mjs` on the live testnet site daily; a failed check exits 3 and is reported to the maintainer. Since B4 (2026-12-12) it also reads x.com's apple-app-site-association and adds a **notice** (summary field `notices`, never a failure, never a different exit code) when a production X iOS app (`8248RGMF2D.com.atebits.Tweetie2`, `N66CZ3Y3BX.com.twitter.*`) would take `/i/oauth2/authorize`, judged with iOS's first-match rules on our real authorize URL. A failed fetch is logged as `unchecked`; only 7 unchecked runs in a row become a notice. 2026-12-12: only the internal dogfood build claims it | `node --test tests/testnet/*.test.mjs` (fixture: x.com's file saved 2026-12-12) | 9 pass (2026-12-12) |

## Where the wait goes (BACKLOG C1, live testnet, 2026-12-11)

Measured on https://zecdrop.ships.sh with `tests/testnet/sealed-open-live.mjs` (an operator attestation stands in for X's
sign-in, so the X redirect itself is not timed) and the relayer's own logs.

| Leg | Before C2 | After C2 (deployed baf8ed4) | Deployed ca97382 (2026-12-12, 3 smoke runs) |
|---|---|---|---|
| Attestation (sign-in check) | 1.2-1.6 s | 1.4 s | 1.2-1.6 s |
| Claim page load after the sign-in return | 0.3-0.9 s | 0.4-0.6 s | 0.4 s |
| Key release: relayer → NEAR gate → MPC answer | 8.5-9.2 s (submit 1.8-2.5 s, final 5.8-6.7 s) | 6.1-7.1 s (waits for the executed answer, not finality) | 6.3-7.0 s |
| Key arrives → card open (unmask, check against the pinned master key, card module) | 0.35-0.6 s | 0.5-0.7 s (module loaded during the release) | 0.7 s |
| Card open → Amount row from the chain (scan) | ~2.0 s | ~2.1 s | 2.8-5.8 s: mostly the light-wallet server's call times and the smoke card's age, plus the engine's WASM loading only after opening (fixed in 38ae3e8, not deployed); see below |
| **Sign-in return → card open** | **~9-10 s** | **7.2-8.3 s** | **7.9-8.2 s** |
| **Sign-in return → money visible (Amount row)** | ~11-12 s (sum of the rows) | 8.8-11.1 s | **10.7-13.9 s** |

Why the Amount row slowed after ca97382 (BACKLOG F9, measured 2026-12-11/12): three things, and the build is the
smallest. (1) The light-wallet server: the read makes four calls one after another to a public testnet server
(latest block, server info, tree state, then the blocks); each usually takes 0.2-0.3 s but single calls took 1.5-3.2 s,
so the same build read the same smoke card (446 blocks) in 5.8 s and then 2.8 s, 40 s apart. (2) The smoke card's age:
its birthday is fixed, so each run scans more blocks (de05522's ~2 s runs scanned 72-225 blocks, ca97382's 442-1211);
an empty card reads in 1.6-1.9 s at 5 blocks, 2.3 s at 300 and 8-11 s at 1000-2000 (BACKLOG C4). (3) ca97382 loaded the
claim engine's WASM only after the card opened (fixed in 38ae3e8, not deployed). Same card, same minutes, builds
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

1. **NEAR CKD: sign-off, then mainnet.** Wired and proven on NEAR testnet (`docs/NEAR.md`). Still open: near/mpc maintainers confirm CKD-as-IBE is sound (project rule: no mainnet before); a browser claim through real X sign-in (waits on 2a); locking the gate; the four before-mainnet items from the G2 review (`docs/BACKLOG.md`, Deferred by rule: an attestation bound to its gate account, a revocable attestor key for a locked gate, IPv6 /64 keying, log linkability). ~~Telling the testnet gate the deployed attestor's key~~: done 2026-12-04. ~~The claim page calling the gate instead of the mock key service; the attestor signing the 144-byte app key; who pays NEAR gas~~: done 2026-12-04 (claim page → `/api/near/claim` → relayer, which pays the gas; attestor `appkey.js`).
2. ~~**X developer app.**~~ Corrected 2026-12-04: Ryan's X developer account exists, with prepaid credits. Still needed for the product: (a) an OAuth 2.0 client in that account with this site's callback URL (`https://zecdrop.ships.sh/api/attestor/oauth/callback`), for real "Sign in with X", plus its app-only bearer for handle lookups — the site is ready for both (empty `X_CLIENT_ID` → `/oauth/*` answers 501); ~~(b) a host for the attestor~~ (done 2026-12-04; the bot is not deployed); (c) the bot's own X account and token; (d) handle → id lookups, billed per user.
   Both are tested only against fakes.
3. ~~**Zebra regtest proof.**~~ Done 2026-12-04 (`tests/regtest/run.sh`). ~~Still open: the same on public testnet~~ (done 2026-12-04 in the browser). Still open: a claim through the real Zodl app.
4. ~~**Hosting.**~~ Done for testnet 2026-12-04 (rows above). Was: a domain for the pages (static, strict CSP, same-origin `/api/*` routes), and a host for the attestor
   (a TEE later, per the design). ~~The mock key service is retired once NEAR is wired.~~ NEAR is wired for testnet;
   the key service stays for regtest only. The API host stack is written (`deploy/`), not yet running on a server.

Outside our control, still open: zcash/zips PR #1460 (the gift link format) is unmerged; Zodl's Android app links
return 404, so recipients copy and paste.
