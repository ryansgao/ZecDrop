# packages/card — ZIP 324 card module (`zcard`)

FORMAT-v1 §1: a card is a ZIP 324 payment link in the zcash/zips PR #1460 format, always on
`https://gift.zodl.com/`:

```
https://gift.zodl.com/#v=1&key=<zgift…>&height=<birthday>[&amount=<ZEC>][&desc=<pct>]
```

## What works

| Piece | Status |
|---|---|
| `new_secret()` — 32 random bytes (OS RNG / `crypto.getRandomValues`) | done |
| `encode_key` / `decode_key` — Bech32m, HRP `zgift` / `zgifttest` / `zgiftregtest`, all PR #1460 rejections (Bech32 checksum, ≠32 bytes, non-zero padding, mixed case, unknown HRP) | done |
| Card address — BIP39(entropy=secret) → seed (empty passphrase) → ZIP 32 account 0 → Unified Address with **Orchard receiver only**, diversifier index 0 | done, checked against ZODL's vector and an independent orchard-crate derivation |
| `to_link(secret, network, height, amount?, desc?)` on `gift.zodl.com`; `parse_link` (any https host, plus Vizor legacy `v1/v2/v3` read-only), re-emits the canonical gift.zodl.com form | done |
| CLI `zcard` — `new` / `link` / `parse` / `address`, one JSON object on stdout | done |
| WASM `pkg/` — `newCard`, `parseLink`, `cardAddress` (+ `makeCard`), TypeScript types | done, 717 KB, tested in Node 24 |

Nothing is mocked: this module touches no network or chain.

## How it is built

- `src/liberated_payment.rs` is **ZODL's reference implementation**, vendored from
  `zodl-inc/zodl-swift-wallet-sdk` tag 8.0.0 `rust/src/liberated_payment.rs` (identical to `main` on 2026-12-04),
  AGPL-3.0-only. Changes are marked `zcard:` (fee constant inlined, accessors added at the end). Its 21 upstream
  tests run unchanged. To re-sync: copy the upstream file over and re-apply the `zcard:` blocks.
- `src/lib.rs` — the facade (networks, RNG, fixed host, receiver check, serialisable `CardInfo`).
- `src/bin/zcard.rs` — CLI. `src/wasm.rs` — browser bindings (`--features wasm`).
- Pinned upstream crates: `zcash_keys`, `zcash_protocol`, `zcash_address` from librustzcash main `6a663d8a7cb0`
  (2026-12-11, the first with NU8; the engine links this crate, so both use one revision; reason in `Cargo.toml`),
  `orchard =0.17.0-pre.0`, `zip32 =0.3.0`, `bip0039 =0.14.0`, `bech32 =0.11.1`. ~~`zcash_keys =0.17.0`,
  `zcash_protocol =0.11.0`, `zcash_address =0.14.0`, `orchard =0.16.0` (2026-12-04)~~: no NU8.

**Ironwood.** No separate Ironwood address encoding exists in these crates: `zcash_keys 0.17.0`
`src/address.rs` L847-848 (`can_receive_as`): *"Ironwood shares the Orchard receiver."* PR #1460 step 5 says the
same and leaves a distinct encoding as an open question. So the card address is an Orchard-only UA (`u1…`,
ZIP 316 revision 0), and funds sent to it after NU6.3 land in the Ironwood pool. If NU6.3 ever gets its own
encoding, only `card_address` changes.

## Run the tests

No Rust on the host; everything runs in Docker (`scripts/dock.sh` builds image `zcard-card-builder:3` on first
use and caches cargo in volumes `zcard-card-cargo-registry` / `zcard-card-cargo-git`).

```bash
scripts/dock.sh cargo test          # 21 upstream + 18 facade + 3 CLI tests
scripts/build-wasm.sh               # rebuilds pkg/
node --test tests/wasm.test.mjs     # 6 WASM tests (host Node, no npm install needed)
```

Behind a TLS-inspecting network, set `ZCARD_EXTRA_CA_DIR` to a directory holding its CA `.pem` before the first build
(see the comment in `docker/Dockerfile`).

Test vectors used (all from ZODL SDK 8.0.0 `liberated_payment.rs`; PR #1460 has none yet, its Test Vectors
section is a TODO):
`link_encoding_is_unchanged` (mainnet 0xA5 link; testnet key `zgifttest1xzr6…` and address `utest1t2md…`),
`derivation_vector`, legacy `v3` link, `orchard_derivation_matches_legacy_bip39_vector`; plus the BIP 39
reference vector (zero entropy, passphrase TREZOR).

## CLI

```bash
zcard new     --network testnet --height 3900000 [--amount 0.5] [--desc "gm"]
zcard link    --secret <hex|-> --network t --height 3900000 [--amount ..] [--desc ..]
zcard parse   [<link>|-]
zcard address --secret <hex|-> --network mainnet
```

Output (new / link / parse):
`{origin, network, n, secretHex, key, height, amount, amountZats, desc, address, receivers, link, feeReserveZats}`.
Errors: `{"error": "..."}` on stdout, exit 1. Pass `-` to read a secret or link from stdin (arguments show in
`ps`). Build: `scripts/dock.sh cargo build --release` → `target/release/zcard` (runs on the host too).

## Browser

```js
import init, { newCard, parseLink, cardAddress, makeCard } from "./pkg/zcard.js";
await init();                                      // fetches pkg/zcard_bg.wasm from 'self'
const card = newCard("testnet", 3900000, "0.5");   // amount is a decimal-ZEC *string*
parseLink(card.link); cardAddress(card.secretHex, "t");
```

Errors are thrown as `Error`. `pkg/` is meant to be committed (the pages' hosts have no Rust); `build-wasm.sh`
removes the `.gitignore` wasm-pack writes. No third-party script, no network fetch other than the `.wasm` file.

## Not done / notes

- No chain interaction (funding, scanning, claiming): that is the wallet side, not this module. Nothing here
  was run against a Zebra node.
- `makeCard` and the optional `desc` argument of `newCard` are additions to the requested JS API.
- Seed-derived minting (`derive_payment_secret`) is available in `liberated_payment` but not exposed in the CLI
  or WASM: cards use random secrets.
