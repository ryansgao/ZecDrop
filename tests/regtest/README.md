# tests/regtest — a sealed card on a real NU7 (or NU8) node

**Result (2026-12-04): every step passes.** A card minted by `packages/card` is funded on a Zebra 7.2.0 regtest
chain with NU7 active, the note lands in the Ironwood pool, and a wallet restored from the card link alone sweeps
it to a second wallet, which receives ~~exactly the face value~~ the face value plus the part of the 10,000 reserve the
fee did not use (face + 8,000 since the NU8 crates: ZIP 2009 fee 2,000, finding 2). **Step 7: the same works in a browser with no wallet
app** — headless Chromium opens a card link on the claim page, presses "Pass it on" (the card is swept into a new
card made in the browser), then "Send to my Zcash address" on the new card; scanning, the Halo 2 proof and the
broadcast all run in the page (`packages/engine`, WASM, gRPC-web through Envoy). One product finding: cards of
5,000 zats or less arrive as dust (section "Findings").

```bash
tests/regtest/run.sh                 # fresh chain, ~20 s after the first build (first build ~1-3 min)
AMOUNT=0.25 tests/regtest/run.sh     # another face value (default 1.5 ZEC)
KEEP=1 tests/regtest/run.sh          # leave the node (container zcard-zebra), proxy (zcard-envoy) and wallets up
BROWSER=0 tests/regtest/run.sh       # skip steps 7-8
NU8=1 tests/regtest/run.sh           # Zebra 8.0.0-rc.1 with NU8 at height 8 (zebrad-nu8.toml): everything under NU8
PAY_ONLY=1 tests/regtest/run.sh      # steps 1-6, then only step 9 (partial spend)
```

**Partial spend (2026-12-13, step 9).** `PAY_ONLY=1`: `out/run-20261213T084328Z.jsonl` (Zebra 7.2.0, NU7), 62 checks, 0
failed. Payments: `c53b2ffb…` (E → 15,010,000 + change 24,998,000, fee 2,000), `3a7c37c0…` (F + G, 2 spends → 25,010,000
+ change 5,008,000, fee 2,000), `38100d07…` (browser, H → 10,010,000 + change 19,998,000, fee 2,000); proving 19.7-20.2 s
(Node peak RSS 240-247 MB). `NU8=1 PAY_ONLY=1`: `out/run-20261213T084552Z.jsonl` (Zebra 8.0.0-rc.1), 63 checks, 0 failed,
all three payments v6 on branch `42e13092` at heights 148 / 180 / 201, 2 actions, fee 2,000. ~~**The full run (`run.sh`) fails at step 7 on main 08c0dcc, before step 9:** `browser/claim.mjs`
expects the claim page's old text (`on the Zcash network`, now `On the Zcash network`) and the old `#copy-new` button (hidden
on testnet/regtest since D4; the page shows `#copy-new-here`), so it waits 180 s and then cannot click.~~

**Full run green again (2026-12-13, branch `fix-regtest-claim`):** `out/run-20261213T101420Z.jsonl` (Zebra 7.2.0), 119
checks + the unit test, 0 failed; `NU8=1`: `out/run-20261213T101807Z.jsonl` (Zebra 8.0.0-rc.1), 119 + the unit test, 0 failed. The browser scripts had drifted from the claim and send pages redesigned
on 12 Dec (pages unchanged; only the scripts were fixed). They now wait on the pages' own state attributes, not their
wording: `#opened-amount[data-state]` (util.js `cardChainState`: `ready`, `claimed`, …) for the amount and for the
already-claimed refusal, `#fund-status[data-state]` (`fundingState`) with only the amount checked in its text,
`#tx[data-n]` for 10 confirmations, and `#step-confirm[data-state="done"]` as attached (the steps list is hidden now).
Pass it on copies with `#copy-new-here` (this site's `/c#` link, design D4) and checks that `#copy-new` is hidden.
**Rule for the scripts: match ids and `data-*` attributes, never visible wording**, which changes every design round.

**Flake 2026-12-13 10:23Z (branch `fix-amount-read-flake`).** One full run on main db5afbe failed only step 7's first check:
`amountState: "checking"`, text "could not read the Zcash network just now…", `scanMs: 180105`
(`out/run-20261213T102319Z.jsonl` in the main checkout). What happened:
- **The 180 s was the script's own timeout, not a hang.** The page's first amount read had already failed and shown its
  error, but `readAmount` (web/js/claim.js) left the row's `data-state` at `checking`, so `claim.mjs` waited its full
  180 s. Fixed: a failed read sets `data-state="failed"` (title stays "Your card is open"); e2e tests "never answers"
  and "server that is down" now check it (red on the old page, green now). The script now stops at once on `failed`.
- **The read failed on the first light-wallet call.** That flow made 10 gRPC-web calls against 13 in a passing run; the
  pass-on accounts for 9 (two scans of 4, one SendTransaction), so the failed read made exactly one: GetLatestBlock,
  the first call ever through the freshly started dev server → Envoy → Zebra route, ~4 s after Envoy started. Every
  later call on that route worked (pass-on, broadcast, confirmations).
- **Not reproduced:** 43 probe reads on a warm node (300-330 ms each), 6 full runs as at 10:18-10:23Z (NU8 run, then a
  standard run right after it; 3 pairs, 720 checks, 0 failed), and 5 back-to-back full runs on the final code (standard ×3, `NU8=1`, standard; `out/run-20261213T110222Z` … `T111640Z`, 120 checks each, 0 failed). Ruled out: a concurrent run
  (no other `run.sh`/docker use in any session 10:15-10:31Z; the NU8 run's cleanup removed its containers at 10:21:41),
  a slow Envoy start in normal conditions (6 cold starts initialised in 60-90 ms; 8 more answered through the port within 1 s), and an engine scan race (the scan
  never got past its first call).
- **Guards, so a recurrence names its hop:** `run.sh` now waits until a GetLatestBlock through the pages' own route
  answers before any browser opens (fails the run as "light-wallet route … not answering" otherwise); Envoy writes an
  access log (call, HTTP status, response flags such as UF/UH, upstream host), saved as `out/run-<stamp>-envoy.log`
  after every run, with `out/run-<stamp>-zebra.log` (last 300 lines) after a failed one; `claim.mjs` adds every
  light-wallet call (start, end, HTTP status, trailers-only grpc-status, network error) to the amount check's detail
  when it fails.

**NU8 (2026-12-12, BACKLOG G4).** `NU8=1` runs the same steps on `zfnd/zebra:8.0.0-rc.1` with `zebrad-nu8.toml` (NU8 at
height 8; Zebra 7.2.0 refuses that key, so the default run stays on 7.2.0 with `zebrad.toml`, which stops at NU7). The
harness wallets take the NU8 height from that file (`ZCARD_REGTEST_NU8`), and every funding, claim and engine sweep is
checked to commit to the node's consensus branch at the height it was mined (`consensus_branch_id` = `branch_at_height`
in the log). Both runs: 63 checks + the unit test, 0 failed: `out/run-20261212T011317Z.jsonl` (7.2.0, every tx
`77190ad9`) and `out/run-20261212T011920Z.jsonl` (8.0.0-rc.1, every tx `42e13092`, all mined above height 114, NU8
from 8), every tx v6 with fee 2,000.

Needs Docker and host `python3`; steps 7-8 also need Node 18+, Chromium (`/usr/bin/chromium`, or `CHROMIUM_PATH`) and
`web/node_modules` (`npm ci` runs in `web/` if missing). A full run takes about 2 minutes after the first build. Exit code = number of failed stages. Every check prints `PASS`/`FAIL` and
appends a JSON line with its evidence (txids, pool values, balances) to `out/run-<UTC time>.jsonl` (gitignored).

## What runs

| # | Step | How | State |
|---|---|---|---|
| a | Zebra regtest, NU7 live | `zfnd/zebra:7.2.0` (official image, `zebrad 7.2.0+git.d4f8d4c`), `zebrad.toml`: Canopy 1, NU5 2, NU6 3, NU6.1 4, NU6.2 5, **NU6.3 (Ironwood) 6, NU7 7**, ephemeral state. Blocks mined with the `generatetoaddress` RPC (getblocktemplate + submitblock inside zebrad; regtest skips PoW only, transactions and proofs are fully verified) | **pass** |
| b | Spendable funds | Funder wallet's Orchard-only UA as coinbase address: from NU6.3 Zebra pays the reward into **Ironwood** (pool goes 0 → 10.4 ZEC, Orchard stays 0). 101 more blocks for coinbase maturity (ZIP 213). Funder wallet syncs and sees it spendable | **pass** |
| c | Mint + fund a card | `zcard new --network regtest --height <tip> --amount 1.5` (the package's own CLI, built in Docker). Checks: Orchard-only UA, `https://gift.zodl.com/#v=1&key=zgiftregtest1…` link, 10,000 reserve. Funder pays face value + 10,000 with upstream `zcash_client_backend` 0.25.0 `propose_transfer` → `create_proposed_transactions` (ZIP 317, change to Ironwood), broadcast through Zebra's built-in lightwalletd-compatible gRPC | **pass** |
| d | Note lands in Ironwood | From the node: funding tx is **v6**, 2 Ironwood actions, 0 Orchard actions, no transparent parts; `getblockchaininfo` Ironwood pool changes by exactly −fee (~~10,000~~ 2,000 since the NU8 crates) in that block and Orchard stays 0. From the card wallet: Ironwood balance = 150,010,000 (face + reserve), Orchard 0, Sapling 0 | **pass** |
| e | Claim to a second wallet | Card wallet restored from the link only (`zcard::LiberatedPayment::parse` → BIP 39 seed → ZIP 32 account 0, imported with `import_account_hd`), synced from the link's `height`. Sweep = ZODL's gift-card path (`zodl-swift-wallet-sdk` `rust/src/send_max.rs`): `propose_send_max_transfer` over Sapling + Orchard + Ironwood, `StandardFeeRule::Zip317`, `MaxSpendMode::Everything`, `LockedInputPolicy::Exclude`, `check_transaction_size`, built with **`OvkPolicy::Discard`**. Checks: v6, Ironwood-only, ~~fee 10,000 (= the reserve); claimant receives exactly 150,000,000~~ fee = upstream `zip317::minimum_fee` at the mined height and at most the 10,000 reserve (2,000 under ZIP 2009, finding 2); claimant receives the card's value minus that fee, 150,008,000 (face + 8,000); card wallet empty; card key recovers **no** output of the claim tx (OVK discarded; positive control: the funder's OVK does recover its own funding output); a second claim of the same link fails "Insufficient balance (have 0 …)" | **pass** |
| 7 | Claim in the browser | Envoy (`envoyproxy/envoy:v1.40.2`, `envoy.yaml`) puts gRPC-web in front of Zebra's gRPC; `web/dev-server.mjs` serves the pages with `/api/lightwalletd` streamed to it. Card B (0.5 ZEC) is minted by the CLI and funded as in step 5. `browser/claim.mjs` (Playwright, headless Chromium) opens `/c#<B's fragment>`: **Pass it on** → the new card C's link is on screen before proving → txid → 1 confirmation after one mined block → 10. Harness `passed-on`: tx v6, Ironwood only, fee ~~10,000~~ 2,000 (checked as in step e); B empty; C holds ~~50,000,000~~ 50,008,000 = its link's face value (49,998,000) + 10,000; B's key recovers nothing (OVK discarded), C's key sees one note. Then on C: a transparent address is refused with no network call; **Send to my Zcash address** with the claimant's UA → harness `swept`: C empty, claimant's IVK sees ~~49,990,000 (= C's face value)~~ 50,006,000 (C's face value + 8,000), the claimant's sqlite wallet counts it as spendable. B opened again: "… card was already claimed" (no claim buttons, no Copy link for Zodl). Finally card D is passed on from **Node** with the same WASM (`packages/engine/bin/zcard-engine.mjs`) and checked with `passed-on`. No CSP violation, page error or off-origin request in any browser run | **pass** |
| 8 | Fund from the send page (BACKLOG E2) | Same pages, with `WEB_NETWORK=r` so the send page watches regtest cards. `browser/fund.mjs` makes a Send-by-message card (0.2 ZEC, birthday = tip) on `/s`, decodes the payment request from the QR code as Chromium draws it, and hands that text to harness `fund --uri <zip321> --then-mine 0`: upstream `zip321` 0.10.0 parses it (one payment, an amount, a `uregtest1` UA) and the funder pays it, mined into one block (shape checks as in step 5). The send page must show nothing seen yet before the payment (*server behind* on regtest: its block times stay near the 2011 genesis time, so the page's 15-minute stale-tip check fires; *waiting* on a live chain, covered in e2e), *seen in a block, 1 of 10 confirmations* (request hidden) after that block, and *funded* after nine more; the claim page then opens the card with 0.2001 ZEC (face value + 10,000 reserve) read from the chain and no warning. No CSP violation, page error or off-origin request | **pass** |
| 9 | Partial spend (bot design 3.1, engine `buildPayment`) | Node (`bin/zcard-engine.mjs pay`): card E (0.4 ZEC) pays a new 0.15 ZEC card (face + 10,000) and the rest minus the fee to a fresh change card; cards F (0.2) + G (0.1) pay a 0.25 ZEC card + change **in one transaction** (two spends, each card's own key); headless Chromium (`browser/pay.mjs`, the engine and card modules loaded into the claim page under its CSP, gRPC-web through the same-origin route): card H (0.3) pays a 0.1 ZEC card + change. Both new card links exist before any proof. Harness `paid` (`zcash_client_sqlite` wallets restored from the links): tx v6, Ironwood only, node's branch, fee = upstream ZIP 317 marginal fee × actions (2,000 for 2 actions); paying cards empty; recipient card holds exactly face + 10,000, spendable; change card holds input − output − fee, spendable, link without amount; paying cards' keys recover no output (OVK discarded). Then the engine opens both new cards and finds the same values | **pass** |
| – | Offline guard | `cargo test`: the wallet's activation heights equal `zebrad.toml` (mutation-checked: changing NU7 to 8 fails it) | **pass** |

Last full runs: see "Full run green again" above (2026-12-13). Before: `out/run-20261211T094005Z.jsonl` (2026-12-11), 63 checks, 0 failed. Earlier: `out/run-20261204T030128Z.jsonl`, 58 checks + the unit test (steps 1-6 also all pass at
0.00005001 ZEC; see finding 1 for 0.00005 and below). In-browser claim: 21-22 s from opening the page to broadcast,
WASM memory 100 MB; Node: 19.6 s to build and prove, peak RSS 234 MB.

## Findings

1. **Cards of 5,000 zats or less are dust to the claimant** (reproduced: `AMOUNT=0.00005` and `AMOUNT=0.00001`
   fail only the check "claimed value shows as spendable balance"). The money arrives on chain (claimant's
   IVK decrypts a 1,000-zat note), but `zcash_client_backend` counts a note ≤ the ZIP 317 marginal fee as
   `uneconomic_value`, which `Balance::total()` excludes (`zcash_client_backend` 0.25.0 `src/data_api.rs`,
   `Balance::uneconomic_value` / `total`). So the wallet shows 0. **The send page should refuse face values
   ≤ 5,000 zats** (better: a floor well above it). At 5,001 zats every check passes.
2. ~~**Fee reserve = claim fee, exactly.** On Zebra 7.2.0 + `zcash_client_backend` 0.25.0 the one-note sweep is 2
   Ironwood actions (1 spend, 1 output, padded) → ZIP 317 fee 2 × 5,000 = 10,000, so the claimant receives exactly
   the face value. The marginal fee is still 5,000 here (not 1,000).~~ Since the NU8 crates (2026-12-12): they apply
   ZIP 2009, 1,000 per action from NU7 (regtest) / 4,465,026 (testnet) / 3,590,000 (mainnet), so the 2-action sweep pays
   2,000 and the claimant receives face value + 8,000. The checks now compare the fee with upstream's
   `zip317::minimum_fee` at the mined height and require it to be at most the 10,000 reserve. Zebra's mempool accepts it
   (its ZIP 317 marginal fee is 400, `zebra-chain` `transaction/unmined/zip317.rs`, 7.2.0 and 8.0.0-rc.1).
3. **NU7 fee split is visible on regtest**: the miner's coinbase gets 4,000 of a 10,000 fee; 60% goes to the NSM
   reserve (ZIP 235, as Zebra's regtest doc says). Irrelevant to cards, but it explains the transparent-pool deltas
   in the log.
4. **The birthday works as FORMAT-v1 says**: the card is minted at the tip (114), funded in block 115; the card wallet
   scans from the link's `height` (account birthday built from the tree state at `height − 1`) and finds the note.

## Not covered (and why)

- **Zaino / lightwalletd**: not needed. Zebra 7.2.0 serves the lightwalletd `CompactTxStreamer` gRPC itself
  (`[rpc] lightwalletd_listen_addr`, experimental); Envoy translates gRPC-web for the browser. A real deployment's
  light-wallet server is not exercised.
- **The browser claim of a sealed card**: step 7 uses plain (bearer) links. A sealed card reaches the same code after
  the X sign-in unseals it, but that path needs the key service and attestor, which run only as mocks.
- **The Zodl app's paste flow**: the claim is the same upstream calls ZODL's SDK makes, run by this harness, not
  ZODL's binary. ZODL's `send_max.rs` is not vendored (only `liberated_payment.rs` is, in `packages/card`).
- **Orchard → Ironwood turnstile, ZIP 218 per-pool action limits, sealed links, NEAR, X**: out of scope; no Orchard
  funds exist on this chain (NU6.3 activates at height 6, before any shielded value).
- **Testnet**: regtest only.

## Files

| File | What |
|---|---|
| `run.sh` | the whole test, one command |
| `zebrad.toml` | node config (regtest, activation heights, RPC on 18232, gRPC on 9067, no cookie auth) |
| `dock.sh` | runs cargo / the harness in the `zcard-card-builder:3` image on docker network `zcard-regtest`; `packages/card` mounted read-only; target, registry and wallet data in volumes `zcard-regtest-*` |
| `harness/` | Rust harness `zcard-regtest` (`prepare`, `fund` (`--address --zats`, or `--uri <zip321>`; `--then-mine <n>`, default 10), `claim`, `passed-on`, `paid`, `swept`, `address`, `mine`, `tip`): `zcash_client_sqlite` wallets (funder, claimant, and card wallets restored from links) |
| `envoy.yaml` | gRPC-web → gRPC proxy config for Zebra's `CompactTxStreamer` (step 7) |
| `browser/claim.mjs` | headless Chromium on the claim page: `--action pass` or `--action send --to <UA>`, `--expect-error <text>` |
| `browser/pay.mjs` | headless Chromium: the engine's partial spend in a page of this site (step 9) |
| `browser/fund.mjs` | headless Chromium on the send page: make a card, pay it from its QR code through the harness, watch it get funded, open it on the claim page (step 8) |

Pinned crates: every librustzcash crate (`zcash_client_backend`, `zcash_client_sqlite`, `zcash_primitives`,
`zcash_proofs` with the bundled Sapling params, `zcash_keys`, `zcash_protocol`, `zcash_address`, `zip321`) from
librustzcash main `6a663d8a7cb0` (2026-12-11), the same revision as `packages/engine` and `packages/card`: the first code
with NU8, and no release of `zcash_client_backend` / `zcash_client_sqlite` has it yet (reason in `harness/Cargo.toml`).
`zip32 =0.3.0`. ~~`=0.25.0` / `=0.23.0` / `=0.31.1` / `=0.31.0` / `=0.17.0` / `=0.11.0` / `=0.14.0` / `=0.10.0`
(2026-12-04): no NU8.~~

Docker leftovers after a run: network `zcard-regtest`, volumes `zcard-regtest-{target,cargo-registry,cargo-git,data}`
(and the `envoyproxy/envoy` image).
Remove with `docker network rm zcard-regtest; docker volume rm zcard-regtest-target zcard-regtest-cargo-registry
zcard-regtest-cargo-git zcard-regtest-data`.
