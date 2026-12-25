# packages/engine — claim a card without a wallet app (`zcard-engine`)

Given a ZIP 324 card link and a light-wallet server, the engine finds the card's money and moves all of it in one
fully shielded transaction: to a Unified Address ("Send to my Zcash address"), or into a brand-new card ("Pass it
on"), or pays part of it to other addresses and keeps the rest in a fresh change card (a payment, below). It is Rust compiled to WASM; the same build runs in a page's Web Worker, in Node 18+, and natively for tests.
No Zodl, no seed phrase, and the card key never leaves the process that runs the engine.

**State (2026-12-04): works on regtest.** In headless Chromium and in Node, against Zebra 7.2.0 (NU7) behind Envoy
(gRPC-web): scan, Halo 2 proof, broadcast, confirmations. Every transaction is checked from the node and from the
reference wallet (`tests/regtest/run.sh` step 7). Not run on testnet or mainnet; the claim page keeps mainnet cards
off.

## What it does

| Step | How | Upstream code used |
|---|---|---|
| Read the card | `zcard::LiberatedPayment::parse` → BIP 39 seed → ZIP 32 account 0 spending key | `packages/card` (vendored ZODL `liberated_payment.rs`) |
| Check the server | `GetLightdInfo`: chain name and consensus branch id for the next block must match ours (Zebra calls regtest `test`). Testnet has NU8 (0x42E13092) from 4,726,000; mainnet from 3,685,000 (set here until the pinned crates have it). Regtest has no fixed heights: the engine takes the node's own upgrade from its branch id (NU7 or NU8) | `zcash_protocol` `BranchId::for_height` |
| Scan | `GetTreeState(birthday − 1)` seeds an in-memory note commitment tree; `GetBlockRange(birthday..=tip)` is trial-decrypted block by block, asked for at most 5,000 blocks a call; a stream the
site's front cuts after some progress (it ends each stream after 120 s) resumes from the next block, and one cut before
any block fails with no retry loop (G2 review). Every gRPC-web call is made with fetch credentials `omit`, so no cookie
of the page's site goes with a chain read. If that tree state is not the parent of the first block (a server serving tree states of an abandoned branch, as testnet.zec.rocks did for 4,726,000..4,727,984 after NU8), the scan starts again 500, then 5,000, then 50,000 blocks back. Keys tried: the card's own address, plus its internal (change) address from the first block that spends one of its notes; never Sapling (a card has no Sapling address). Once a note is found, the blocks after it are first only checked for a spend, and the progress event `found` tells the page the amount; the full scan then runs over the same blocks and its summary is final. Measured 2026-12-25 on a live card 45,360 blocks old, both builds at once: amount after 64.8 s before this, 10.2 s with it. The whole scan on recorded blocks: 59.5 s before, 43.6 s with it (about half hashing the note tree, half trial decryption) | `zcash_client_backend::scanning::scan_block`, `SpendIdentifiers` (spend detection by nullifier), `shardtree` `MemoryShardStore` |
| Choose notes | every unspent Ironwood note with at least `minConfirmations` (default **10**, the upstream wallet default for received notes, `ConfirmationsPolicy::default().untrusted`); anchor = tree root at `tip − minConfirmations + 1` | `shardtree` checkpoints and witnesses |
| Fee | ZIP 317 with ZIP 2009 (1,000 zats per action on testnet since 4,465,026: 2,000 for a one-note sweep), computed by the builder for this exact shape at the target height (no constant in our code) | `zcash_primitives` `zip317::FeeRule::standard()`, `Builder::get_fee` |
| Build + prove | one Ironwood bundle: all notes in, one output of `total − fee`, **OVK discarded** (`None`), empty memo; v6 transaction, expiry = upstream default delta | `zcash_primitives` `Builder::add_ironwood_spend` / `add_ironwood_output` / `build` (Halo 2, cached proving key) |
| Broadcast, confirm | `SendTransaction`; `GetTransaction` + `GetLatestBlock` for confirmations | — |

This is ZODL's gift-card sweep (`zodl-swift-wallet-sdk` `rust/src/send_max.rs`: send-max over all pools, ZIP 317,
`OvkPolicy::Discard`), done without ZODL's sqlite wallet, which does not compile for the browser (`rusqlite` has no
`wasm32-unknown-unknown` build). `tests/regtest` runs the reference path (`zcash_client_sqlite`) and this engine
against the same node and compares the results.

"Pass it on" mints the new card with `zcard::new_card` (fresh secret from `crypto.getRandomValues`), birthday = the
scanned tip, face value = `sweep − 10,000` (the new card's own claim fee reserve), so the next claimant receives at
least the face value (exactly it when the sweep fee is 10,000; under ZIP 2009 a one-note sweep pays 2,000, so 8,000 more). The page shows the new link **before** proving, so the money never moves into a card nobody has.

Not covered: Orchard-pool notes on a card (found and reported as `unsupportedOrchardZats`, never swept: Orchard value
leaves only through the NU6.3 turnstile, which this engine does not build); transparent or Sapling funds (a card
address has only an Orchard receiver); memos; mempool (unmined) notes.

## API (JS, `pkg/zcard_engine.js`)

```js
import init, { scanCard, scanCards, broadcast, txStatus, checkAddress, prepareProver } from './pkg/zcard_engine.js';
await init({ module_or_path: '/lib/engine/zcard_engine_bg.wasm' }); // or the bytes, in Node

checkAddress('t', 'utest1…');                         // throws "recipient: …" unless it can take the sweep
const w = await scanCard(link, endpoint, onProgress);  // endpoint = gRPC-web base URL
w.summary(10);   // { balanceZats, spendableZats, pendingZats, blocksToWait, feeZats, sweepZats, passOnFaceZats,
                 //   spentZats, lastSpentHeight, spentBy: [{ txid, height }], tipTime, … }
const next = w.passOnCard(10);                         // CardInfo of a fresh card (show/store next.link first!)
const tx = w.buildSweep(next.address /* or a UA */, 10, onProgress); // proves: CPU heavy, run in a Worker
await broadcast(endpoint, tx.rawHex);
await txStatus(endpoint, tx.txid);                     // { height, tip, confirmations }
w.free();                                              // drops the card's spending key
```

### Partial spend: `buildPayment` (bot design 3.1, 2026-12-13)

Pays part of a card (or of several cards) to outputs and keeps the rest in a fresh change card, in one fully shielded
transaction. This is what the bot's one-tap send needs: the sender's kept card pays a new card sealed to the recipient,
and the change goes to a fresh kept card.

```js
const change = w.changeCard();          // CardInfo: new secret, birthday = scanned tip, no amount. Seal + save it FIRST.
const outputs = [{ address: bobCard.address, zats: faceZats + 10_000 }];           // [{ address, zats }], in order
const q = w.quotePayment(outputs, true /* with a change output */, 10);
// q = { cards, spends, spendableZats, pendingZats, blocksToWait, outputsZats, feeZats, neededZats, shortZats,
//       changeZats, withChange, ok, targetHeight }          (no proof; throws only for a request that can never work)
const pay = w.buildPayment(outputs, change.address, 10, onProgress);               // proves: run in a Worker
// pay = { txid, feeZats, spends, inputZats, outputs: [{ address, zats }], change: { address, zats } | null,
//         targetHeight, expiryHeight, rawHex }
await broadcast(endpoint, pay.rawHex);

const set = await scanCards([linkA, linkB], endpoint, onProgress);  // several cards, scanned up to one tip
set.summaries(10); set.quotePayment(outputs, true); set.buildPayment(outputs, change.address); set.changeCard();
```

Rules (all in `src/lib.rs` `plan` / `build_payment`):

| Rule | What it does |
|---|---|
| Inputs | **Every** spendable Ironwood note of every card given (no coin selection): the old card ends empty and the balance moves to the young change card, which keeps the next scan short. Notes with fewer than `minConfirmations` (default 10) are not spent and are reported as `pendingZats` / `blocksToWait` |
| Outputs | Spent in the order given (the builder shuffles the actions on chain, upstream `orchard` builder). Each address must be a Unified Address with an Orchard receiver on the card's network (same rule and messages as `checkAddress`, prefixed `output N:`); each amount > 0 and the sum ≤ 21 M ZEC. The engine adds nothing to an output: a card as recipient gets face value + the 10,000-zat reserve from the caller. A service-fee output is just another output (left out on testnet) |
| Fee | ZIP 317 from `zcash_primitives` (`FeeRule::standard()`, ZIP 2009 marginal fee at `tip + 1`) for this exact shape: max(spends, outputs incl. change) actions, at least 2. Computed on a probe builder and checked again on the real one. 1 card + recipient + change = 2 actions = 2,000 zats on testnet today; a third output makes it 3,000 |
| Change | With a change address: one more output of `input − outputs − fee`, appended last, **0 allowed** (no rounding: every zatoshi goes to an output or the fee). Without one: `input − outputs − fee` must be exactly 0, else `funds: N zats … would be left over` |
| Short | `funds: short by N zats (X ZEC): the payment needs … (outputs + network fee), and … is spendable` (plus what is still waiting for confirmations). `quotePayment` reports the same as `shortZats` without throwing |
| Privacy | Every output's OVK discarded (ZIP 324), empty memos, v6, Ironwood only, no transparent or Sapling parts |
| Several cards | `scanCards` scans every link up to the tip read once at the start. The build refuses cards on different networks (`link`), the same card twice (`link`), or scans up to different blocks or with different tree roots at the anchor (`scan`: scan them together again). One anchor for the bundle; each card's notes are witnessed in its own tree and signed with its own spend authorizing key (the builder signs each action whose `ak` matches a key it is given). A card with no spendable note is skipped |
| Change card | `changeCard()` = `zcard::new_card(network, tip, no amount)`: a fresh 32-byte secret from `crypto.getRandomValues`. Kept cards carry no amount (KEEP.md), so neither does this link. The page seals and saves it before `buildPayment`, as Keep does |

Errors use the same kinds as the sweep (`recipient` for a bad output or change address or a bad `outputs` shape,
including unknown fields such as a memo; `funds`; `scan`; `link`; `build`). The sweep (`buildSweep`) is unchanged.

Progress events: `connecting`, `scanning {height,start,tip}`, `scanned`, `proving {spends}`, `proved {txid}`,
`broadcasting`, `broadcast`. Errors are `Error("<kind>: <message>")`, kind one of `link server chain scan recipient
funds build`. TypeScript types are in `pkg/zcard_engine.d.ts`.

**Transport.** gRPC-web (`application/grpc-web+proto`) over the global `fetch` (`tonic-web-wasm-client` 0.9.2), to
any lightwalletd-protocol `CompactTxStreamer`. Browsers cannot speak plain gRPC, so the server needs a gRPC-web
front: `tests/regtest/envoy.yaml` is an Envoy config for Zebra's built-in server; lightwalletd and Zaino work the same
way behind it. The claim page calls a same-origin path (`/api/lightwalletd`), so its CSP keeps `connect-src 'self'`.

**Command line (Node).** `bin/zcard-engine.mjs scan | sweep --to <UA> | pass-on | pay --face <ZEC> | status --txid <id>
--endpoint <URL>`, card link(s) on stdin (never argv), one JSON object per line, including proving time and memory.
`pay` mints a recipient card of that face value and a change card, prints both links, then pays face + 10,000 to the
first and the rest to the second from every card on stdin (one link per line) in one transaction.

## Measured (regtest, 2026-12-04, one-note card)

| Where | Time | Memory |
|---|---|---|
| Headless Chromium 155, Web Worker | 21–22 s from opening the page to broadcast (scan + proving key build + one proof) | WASM linear memory 100 MB (high-water mark) |
| Node 24 (`bin/zcard-engine.mjs`) | 19.6 s for build + prove (proving key build included) | WASM linear memory 100 MB, process peak RSS 234 MB |

Proving is single-threaded (no `multicore`: browsers need cross-origin isolation for WASM threads). Each extra note
adds one action to the same proof. `prepareProver(network, height)` builds the proving key ahead of time if a page
wants to hide that part of the wait.

## Build and test

No Rust on the host; everything builds in Docker (`scripts/dock.sh`, the `packages/card` builder image
`zcard-card-builder:3`; cargo caches in volumes `zcard-engine-*`).

```bash
scripts/dock.sh cargo test --release   # 19 unit tests (amounts, params, NU8 branch check, fees, recipient rules, link → key, pass-on card, scan restart;
                                       # payments: ZIP 317 fee per shape, every refusal, two cards proved in one tx, change card)
scripts/build-wasm.sh                  # rebuilds pkg/ (4.1 MB)
node --test tests/wasm.test.mjs        # 12 WASM tests in Node: address rules, error kinds, NU8 server, gRPC-web against a fake server,
                                       # credentials omitted, 5,000-block ranges, resume after a cut stream; payment quote/refusals, scanCards
tests/regtest/run.sh                   # from the repo root: the real chain, browser and Node (step 7; partial spend: step 9)
```

Pinned crates: every librustzcash crate (`zcash_client_backend` with `orchard` + `lightwalletd-tonic`,
`zcash_primitives` with `circuits`, `zcash_keys`, `zcash_protocol`, `zcash_address`, `zcash_transparent`) from one git
revision, librustzcash main `6a663d8a7cb0` (2026-12-11), the first with NU8 (no release of `zcash_client_backend` against
`zcash_protocol` 0.12 yet; reason in `Cargo.toml`); `orchard =0.17.0-pre.0`, `sapling-crypto =0.10.0-pre.0`,
`shardtree =0.8.2`, `incrementalmerkletree =0.9.1`, `tonic =0.14.9`, `tonic-web-wasm-client =0.9.2`,
`wasm-bindgen =0.2.130`. `packages/card` and `tests/regtest/harness` use the same revision.

## Files

| File | What |
|---|---|
| `src/lib.rs` | scan, summary, sweep build, broadcast, status; `LightClient` (the transport the core needs) |
| `src/wasm.rs` | wasm-bindgen API and the gRPC-web `LightClient` |
| `src/prover.rs` | fills the builder's Sapling prover slot (sweeps have no Sapling bundle, so no 50 MB Groth16 parameters) |
| `bin/zcard-engine.mjs` | Node command line over `pkg/` |
| `tests/wasm.test.mjs` | Node tests of `pkg/` with a fake gRPC-web server |
| `pkg/` | the WASM build (committed: hosts that serve the pages have no Rust) |

License: AGPL-3.0-only (links `packages/card`, which vendors AGPL-3.0-only ZODL code).
