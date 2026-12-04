# Status (2026-12-04)

**Nothing here can move real money yet.** Every part works against mocks; the four blockers are at the bottom.
States: **works** (built and its own tests pass), **mocked** (works, but a stand-in replaces the real service),
**untested** (written, never run against the real thing), **not built**.

Test results below: clean-state rerun by an independent verifier on 2026-12-04 after round 2, plus the follow-up fixes
(dust floor, readable sign-in error) run the same day. Seal, key service, attestor, relayer, web and gate rows rerun
2026-12-04 after the NEAR claim path was wired.

## Parts

| Part | State | What is real / what is not | Test command (from the repo root) | Last result |
|---|---|---|---|---|
| Card: secret, Bech32m key, gift.zodl.com link, Orchard-only card address (`packages/card`, Rust) | works | ZODL's own `liberated_payment.rs` vendored; checked against ZODL's vectors. Touches no chain | `cd packages/card && scripts/dock.sh cargo test` (Docker; no host Rust) | 42 pass (21 upstream + 18 facade + 3 CLI) |
| Card in the browser (`packages/card/pkg`, WASM) | works | Same code compiled to WASM, 717 KB | `cd packages/card && node --test tests/wasm.test.mjs` | 6 pass |
| Seal: identity, envelope, sealed link, release blob, browser bundle (`packages/seal`) | works | All crypto from @noble 2.4.0; known-answer vectors; bundle tested in headless Chromium under the page CSP | `cd packages/seal && npm test` | 46 pass (whole package, with the row below) |
| Seal ↔ NEAR mapping (`nearHashToG1`, FORMAT-v1 §3.1) | works | Reproduces all 4 upstream near/mpc CKD vectors and the app_id snapshots; replays a real testnet response offline | `cd packages/seal && npm test` | 46 pass |
| Key service (`services/keyservice`) | mocked, regtest only | ~~Stands in for the NEAR gate + MPC network~~ Since 2026-12-04 serves only regtest (`r`) cards: one `msk` in a dev file releases `d = msk·Q`, sealed to an X25519 app key, on a valid attestation; expiry and rate limits real. Testnet cards go through the relayer | `cd services/keyservice && npm test` | 28 pass |
| Attestor: "signed in to X as #id" (`services/attestor`) | mocked / untested | Mock mode (`mock:<id>` tokens) works. For testnet/mainnet cards it signs the 144-byte CKD app key the gate verifies (32-byte X25519 key for regtest). Real mode and the OAuth PKCE flow run only against a fake X so far (an X developer account with credits exists; no OAuth client with this site's callback yet) | `cd services/attestor && npm test` | 25 pass |
| Reply bot `@zcard` (`services/bot`) | mocked / untested | Grammar, limits, injection resistance tested against a mock X; never run against the live API | `cd services/bot && npm test` | 17 pass |
| Send page `/s` and claim page `/c` (`web/`) | mocked | Real card WASM and seal bundle. Testnet cards are sealed to the pinned NEAR gate and MPK (`web/js/near-constants.js`) and claimed through `/api/near/claim`; in tests the relayer's mock backend stands in for gate + MPC, and a unit test opens the recorded live testnet answer with the pages' pinned key network. Mock sign-in, mock X lookup, placeholder block height; regtest cards use the mock key service. Not yet run in a browser against the live gate | `cd web && npm test` (unit + Playwright e2e; needs `npm install` in `services/attestor`, `services/keyservice` and `services/relayer`) | Unit 24 pass, e2e 21 pass |
| Send by message (FORMAT-v1 §7, plain gift link for DMs) | works | Mode switch on `/s`: card made in the browser, plain gift.zodl.com link, copy/share, 'send it privately' warning; no sign-in or key service | `cd web && npm test` | covered by unit + e2e |
| Phone probe (`web/probe`) | untested | Static week-0 page that checks X's in-app viewer, clipboard and link handling on real phones; no automated test, not yet run on devices | open `web/probe/index.html` on a phone | — |
| NEAR gate contract (`contracts/gate`) | works on NEAR testnet, not locked | Checks the real-mode attestation and expiry, calls `v1.signer-prod.testnet` CKD; live end-to-end claims opened sealed cards; six attacks refused on chain (`docs/NEAR.md`). Its attestor key can be rotated in place (`set_attestor_public_key`, signed by the gate account; `scripts/set-attestor-key.sh`); it still holds the test attestor key, and its deploy key is kept until it is locked | `cd contracts/gate && scripts/dock.sh cargo test`; live: `scripts/e2e-testnet.sh` | 27 pass; live ok |
| Claim relayer (`services/relayer`) | works on NEAR testnet | Checks a claim the way the gate would, then sends `gate.claim` from a function-call key (gate's `claim` only) and pays the gas; per-IP, per-identity and daily limits; a replayed claim body sends no second transaction. Mock backend (local msk standing in for gate + MPC, loopback only) for dev and e2e. The NEAR backend ran one live claim through `bin/relayer.mjs` (`docs/NEAR.md`) | `cd services/relayer && npm test`; live (opt-in, spends testnet gas): `npm run live-testnet` | 38 pass; live ok |
| Claim in the browser: Send to my address / Pass it on (`packages/engine` WASM + claim page) | works on regtest | Scans the card, builds and proves a fully shielded v6 sweep in the browser; pass-it-on mints a new card first; double pass-on rejected by the mempool. Mainnet claiming switched off; no public light-wallet server behind gRPC-web yet; Keep-in-browser wallet not built | `cd packages/engine && npm test`; chain: `tests/regtest/run.sh` | 5+5 pass; regtest 59/59 |
| Zcash chain: fund a card, claim it (`tests/regtest`) | works on regtest | Zebra 7.2.0 with NU7: funding tx is v6 and Ironwood-only, claim sweeps it fully shielded, OVK discarded, a second claim fails. Not on testnet or mainnet; not the Zodl app itself | `tests/regtest/run.sh` (Docker) | all steps pass, 59 checks incl. the browser pass-it-on |
| Hosting | built, not deployed | `cd web && npm run build` writes a static `dist/` with CSP headers. `deploy/` runs the API host (Envoy front + attestor + relayer in locked containers; `deploy/README.md`); the two services were started in that container shape against the live testnet gate, the whole stack has not run on the server | `docker compose -f deploy/compose.yml config` | config ok |

## What blocks real use

1. **NEAR CKD: sign-off, then mainnet.** Wired and proven on NEAR testnet (`docs/NEAR.md`). Still open: near/mpc maintainers confirm CKD-as-IBE is sound (project rule: no mainnet before); telling the testnet gate the deployed attestor's key (`set-attestor-key.sh`; until then real sign-ins are refused); a browser run against the live gate; locking the gate. ~~The claim page calling the gate instead of the mock key service; the attestor signing the 144-byte app key; who pays NEAR gas~~: done 2026-12-04 (claim page → `/api/near/claim` → relayer, which pays the gas; attestor `appkey.js`).
2. ~~**X developer app.**~~ Corrected 2026-12-04: Ryan's X developer account exists, with prepaid credits. Still needed for the product: (a) an OAuth 2.0 client in that account with this site's callback URL, for real "Sign in with X"; (b) a host for the attestor and the bot (they are servers, not static files); (c) the bot's own X account and token; (d) handle → id lookups, billed per user.
   Both are tested only against fakes.
3. ~~**Zebra regtest proof.**~~ Done 2026-12-04 (`tests/regtest/run.sh`). Still open: the same on public testnet, and a claim through the real Zodl app.
4. **Hosting.** A domain for the pages (static, strict CSP, same-origin `/api/*` routes), and a host for the attestor
   (a TEE later, per the design). ~~The mock key service is retired once NEAR is wired.~~ NEAR is wired for testnet;
   the key service stays for regtest only. The API host stack is written (`deploy/`), not yet running on a server.

Outside our control, still open: zcash/zips PR #1460 (the gift link format) is unmerged; Zodl's Android app links
return 404, so recipients copy and paste.
