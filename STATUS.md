# Status (2026-12-04)

**Nothing here can move real money yet.** Every part works against mocks; the four blockers are at the bottom.
States: **works** (built and its own tests pass), **mocked** (works, but a stand-in replaces the real service),
**untested** (written, never run against the real thing), **not built**.

Test results below: clean-state rerun by an independent verifier on 2026-12-04 after round 2, plus the follow-up fixes
(dust floor, readable sign-in error) run the same day.

## Parts

| Part | State | What is real / what is not | Test command (from the repo root) | Last result |
|---|---|---|---|---|
| Card: secret, Bech32m key, gift.zodl.com link, Orchard-only card address (`packages/card`, Rust) | works | ZODL's own `liberated_payment.rs` vendored; checked against ZODL's vectors. Touches no chain | `cd packages/card && scripts/dock.sh cargo test` (Docker; no host Rust) | 42 pass (21 upstream + 18 facade + 3 CLI) |
| Card in the browser (`packages/card/pkg`, WASM) | works | Same code compiled to WASM, 717 KB | `cd packages/card && node --test tests/wasm.test.mjs` | 6 pass |
| Seal: identity, envelope, sealed link, release blob, browser bundle (`packages/seal`) | works | All crypto from @noble 2.4.0; known-answer vectors; bundle tested in headless Chromium under the page CSP | `cd packages/seal && npm test` | 30 pass |
| Seal ↔ NEAR mapping (`nearHashToG1`, FORMAT-v1 §3.1) | works | Reproduces all 4 upstream near/mpc CKD vectors and the app_id snapshots; replays a real testnet response offline | `cd packages/seal && npm test` | 46 pass |
| Key service (`services/keyservice`) | mocked | Stands in for the NEAR gate + MPC network: one `msk` in a dev file releases `d = msk·Q` on a valid attestation; expiry and rate limits real | `cd services/keyservice && npm test` | 28 pass |
| Attestor: "signed in to X as #id" (`services/attestor`) | mocked / untested | Mock mode (`mock:<id>` tokens) works. Real mode and the OAuth PKCE flow run only against a fake X so far (an X developer account with credits exists; no OAuth client with this site's callback yet) | `cd services/attestor && npm test` | 15 pass |
| Reply bot `@zcard` (`services/bot`) | mocked / untested | Grammar, limits, injection resistance tested against a mock X; never run against the live API | `cd services/bot && npm test` | 17 pass |
| Send page `/s` and claim page `/c` (`web/`) | mocked | Real card WASM and seal bundle; mock sign-in, mock X lookup, placeholder block height, mock key service | `cd web && npm test` (unit + Playwright e2e; needs `npm install` in `services/attestor` and `services/keyservice`) | Unit 18 pass, e2e 15 pass (14 + 1 skip unless the release CLI is built) |
| Send by message (FORMAT-v1 §7, plain gift link for DMs) | works | Mode switch on `/s`: card made in the browser, plain gift.zodl.com link, copy/share, 'send it privately' warning; no sign-in or key service | `cd web && npm test` | covered by unit + e2e |
| Phone probe (`web/probe`) | untested | Static week-0 page that checks X's in-app viewer, clipboard and link handling on real phones; no automated test, not yet run on devices | open `web/probe/index.html` on a phone | — |
| NEAR gate contract (`contracts/gate`) | works on NEAR testnet, not locked | Checks the real-mode attestation and expiry, calls `v1.signer-prod.testnet` CKD; one live end-to-end claim opened a sealed card; six attacks refused on chain (`docs/NEAR.md`). Its deploy key is kept until the real attestor key exists | `cd contracts/gate && scripts/dock.sh cargo test`; live: `scripts/e2e-testnet.sh` | 19 pass; live ok |
| Claim in the browser: Send to my address / Pass it on (`packages/engine` WASM + claim page) | works on regtest | Scans the card, builds and proves a fully shielded v6 sweep in the browser; pass-it-on mints a new card first; double pass-on rejected by the mempool. Mainnet claiming switched off; no public light-wallet server behind gRPC-web yet; Keep-in-browser wallet not built | `cd packages/engine && npm test`; chain: `tests/regtest/run.sh` | 5+5 pass; regtest 59/59 |
| Zcash chain: fund a card, claim it (`tests/regtest`) | works on regtest | Zebra 7.2.0 with NU7: funding tx is v6 and Ironwood-only, claim sweeps it fully shielded, OVK discarded, a second claim fails. Not on testnet or mainnet; not the Zodl app itself | `tests/regtest/run.sh` (Docker) | all steps pass, 59 checks incl. the browser pass-it-on |
| Hosting | not built | `cd web && npm run build` writes a static `dist/` with CSP headers; nothing is deployed, no domain is set up | — | — |

## What blocks real use

1. **NEAR CKD: sign-off, then mainnet.** Wired and proven on NEAR testnet (`docs/NEAR.md`). Still open: near/mpc maintainers confirm CKD-as-IBE is sound (project rule: no mainnet before); the claim page calling the gate instead of the mock key service; the attestor signing the 144-byte app key; who pays NEAR gas; locking the gate.
2. ~~**X developer app.**~~ Corrected 2026-12-04: Ryan's X developer account exists, with prepaid credits. Still needed for the product: (a) an OAuth 2.0 client in that account with this site's callback URL, for real "Sign in with X"; (b) a host for the attestor and the bot (they are servers, not static files); (c) the bot's own X account and token; (d) handle → id lookups, billed per user.
   Both are tested only against fakes.
3. ~~**Zebra regtest proof.**~~ Done 2026-12-04 (`tests/regtest/run.sh`). Still open: the same on public testnet, and a claim through the real Zodl app.
4. **Hosting.** A domain for the pages (static, strict CSP, same-origin `/api/*` routes), and a host for the attestor
   (a TEE later, per the design). The mock key service is retired once NEAR is wired.

Outside our control, still open: zcash/zips PR #1460 (the gift link format) is unmerged; Zodl's Android app links
return 404, so recipients copy and paste.
