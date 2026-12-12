# Testnet funder wallet

A command-line Zcash **testnet** wallet on the test server that pays test cards with real TAZ. Built and proven
2026-12-04: funded from a public faucet, and a 0.001 TAZ send to an Orchard-only Unified Address was mined as a
**v6 / NU7** transaction whose outputs are all Ironwood. Testnet only; nothing here touches mainnet.

## Since NU8 (2026-12-12): use `zcash-devtool-nu8.bin`

Public testnet activated NU8 (ZIP 280, branch 0x42E13092) at 4,726,000 on 2026-12-11. The binary below (librustzcash
`e5915cc1`) knows only NU7, so everything it built after that height carries the NU7 branch id and exists only on the
abandoned pre-NU8 branch: on the NU8 chain the 12-11 sends (`21ec533e…`, `da3a2ec6…`, `58dc59ec…` to the smoke card) are
**Expired** and the money never left the funder. Rebuilt 2026-12-12 on the test server as `zcash-devtool-nu8.bin` from
`zcash-devtool` main `8e760fe8` (librustzcash `5cb957bc`, `zcash_protocol 0.12.0-pre.1`), in a separate checkout
`zcash-devtool-nu8/` (12 min 41 s, same `docker run` as `build.sh` with target volume `passnote-funder-target-nu8`). The
wallet was copied to `wallet.bak-20261212-pre-nu8/` first (the new binary may migrate the wallet database); its first
`sync` found the split itself ("Chain reorg detected at 4726157", rewinding 10 blocks at a time to 4,725,659) and
ended at balance 0.989 TAZ, all Ironwood. Sends from it pay ZIP 2009 fees (2,000 zats for 2 actions). Since 2026-12-12
`zcash-devtool.bin` is a link to it (so `./zdt` and the commands further down use it); the old NU7 build is kept as
`zcash-devtool-nu7.bin` and must not be used for sends (they would be built for the abandoned branch):

```bash
./zcash-devtool-nu8.bin wallet -w wallet sync
./zcash-devtool-nu8.bin wallet -w wallet send -i wallet/age-identity.txt --address <utest1… UA> --value <zats>
```

**After switching binaries, run `wallet upgrade` once.** The NU8 build opened the old wallet database without its
migrations: after the first few sends, `sync` failed every run (`no such table: transparent_tx_address_observations`) and
`balance` showed 0 Ironwood spendable. `./zcash-devtool-nu8.bin wallet -w wallet upgrade -i wallet/age-identity.txt`
(2026-12-12 07:22Z, wallet copied to `wallet.bak-20261212-pre-upgrade/` first) applied them; `sync` and `balance` work
again (0.9788 TAZ, all Ironwood spendable). `list-tx` still stopped with `Invalid column type Null … expired_unmined`:
one received note's transaction had no height, expiry or raw data in the database (written around the reorg rewind), and
`enhance` could not fetch it. `wallet reset -i wallet/age-identity.txt` (rebuilds the database from the seed; copy
`wallet.bak-20261212-pre-nullfix/` first) plus `sync` rescanned the NU8 chain from the birthday in a few minutes: same
balance (0.9788 TAZ, so that 0.01 TAZ note is real), `list-tx` completes (12 transactions). Use `reset` + `sync`
whenever the wallet database looks inconsistent after a network upgrade.

The faucet (fauzec.com) answered `chain_tip_height 4727886` on 2026-12-12 01:xxZ: still on the abandoned branch, so a drip
from it would not reach the NU8 chain until it upgrades.

## What it is

| Part | Choice | Why |
|---|---|---|
| Wallet | [`zcash-devtool`](https://github.com/zcash/zcash-devtool) at commit `9311181c` (2026-11-18), librustzcash pinned to `e5915cc1` | ECC's developer CLI over `zcash_client_backend` / `zcash_client_sqlite` (0.25 / 0.23 line, same as `tests/regtest`). That librustzcash revision has testnet NU7 at 4,465,026 and NU6.3 at 4,134,000 (`components/zcash_protocol/src/consensus.rs` L600-601), knows the Ironwood pool, and picks the tx version from consensus (v6 after NU7). No release binaries exist; built from source in a `rust:1-bookworm` container, 12.5 min on 2 Arm cores |
| Light-wallet server | `testnet.zec.rocks:443` (devtool alias `zecrocks`, the default) | Answered with chain `test`, NU7 branch id; ECC lightwalletd v0.6.3 |
| Faucet | [Fauzec](https://fauzec.com) (Zcash Foundation) | Only testnet faucet up on 2026-12-04 (see "Faucets tried") |

Where things live, inside the funder folder on the test server (folder mode 700):

| Path | What |
|---|---|
| `zcash-devtool/` | source checkout |
| `build.sh` | rebuilds `zcash-devtool.bin` in Docker (cargo registry and target in Docker volumes) |
| `zcash-devtool.bin` | the binary (aarch64, glibc; runs on the host) |
| `zdt` | wrapper: `./zdt <cmd>` = `./zcash-devtool.bin wallet -w wallet <cmd>` |
| `wallet/` | the wallet (mode 700, files 600): `keys.toml` holds the BIP 39 mnemonic **age-encrypted** to `wallet/age-identity.txt`; `data.sqlite` is the wallet DB. The seed never leaves the server |

Account: `passnote-funder`, UUID `d8805cf7-05cc-4305-b131-e9a7b6275a8b`, ZIP 32 account 0, birthday 4,693,564.

## Commands (run from the funder folder on the test server)

```bash
# 1. Balance (always sync first; the wallet does not sync on its own)
./zcash-devtool.bin wallet -w wallet sync
./zcash-devtool.bin wallet -w wallet balance          # last lines: per-pool "Spendable"

# 2. Send N TAZ to a Unified Address. --value is in ZATOSHIS (1 TAZ = 100,000,000).
#    Example: 0.05 TAZ = 5,000,000 zats. A card needs face value + 10,000 reserve.
./zcash-devtool.bin wallet -w wallet sync
./zcash-devtool.bin wallet -w wallet send -i wallet/age-identity.txt \
    --address <utest1… UA> --value <zats>             # prints the proposal, then the txid

# 3. The wallet's own receive addresses
./zcash-devtool.bin wallet -w wallet list-addresses              # default UA (give this to the faucet)
./zcash-devtool.bin wallet -w wallet generate-address -p orchard # a fresh Orchard-only UA

# Confirm a send was mined (and its version / branch id)
./zcash-devtool.bin wallet -w wallet sync && ./zcash-devtool.bin wallet -w wallet list-tx
./zcash-devtool.bin inspect --lookup <txid>          # "Version: V6", "Consensus branch ID: Nu7"
```

`./zdt sync`, `./zdt balance`, `./zdt list-addresses` are the same commands through the wrapper.

Addresses (public, safe to share):

- Default UA (faucet target): `utest18rrmcfc8c6cm88hz7z8cvudmwpsw7ruhp72ca9jqgz66sjgkncayj0exmh8lenx765hu29dzy9cmj65q7kgw83cx960cz9uc65vfu50xetxc47p5xgrdnher3xy4dgwkgpgtge3avuhrmh4nsu24p3wu64dssppf07q37t09m3rxkmtugn286lspu8afwuzx78rvws5vdf0f5p3r4h8`
- An Orchard-only UA of the same account: `utest1uq98y4nmsf3hrqc7974hu2nhvqx24rmqur0qemndhyxw0hswn098dwlpwvjh6qsys68fhuv84sj5v3wjex9zekg7nqxh03cy3cwlkxfs`

## Refill from the faucet

1 TAZ per address per 24 h, also limited per requesting network (/24). Accepts unified and Sapling addresses, **not
transparent**. The web form has a Cloudflare Turnstile check; the API does not need it "for now" (their words):

```bash
curl -sS https://fauzec.com/api/v1/claim -H 'content-type: application/json' \
  --data '{"network":"testnet","address":"<default UA above>"}'
# → {"request_id":"…","state":"broadcasting","outcome":"accepted","txid":"…","claim_amount_zat":100000000}
curl -sS https://fauzec.com/api/v1/status/testnet/<request_id>
curl -sS https://fauzec.com/api/v1/faucet-status   # faucet balance and readiness
```

409 = this address is in its 24 h cooldown (use `generate-address` for a new UA of the same wallet); 429 = the
requesting network is in cooldown. OpenAPI: `https://fauzec.com/.well-known/openapi.json`. The faucet pays into
Ironwood with a full-privacy shielded tx, so no shielding step is needed.

## Behaviour seen (2026-12-04)

- **Faucet drip**: txid `9511f1cb0beef2643c5a9115aebd37eef4c10a4a9750687b33f8ecf24f54f2a9`, mined at 4,693,665
  within ~30 s of the claim; 1.00000000 TAZ in **Ironwood**. Spendable after 10 confirmations (~4 min at 25 s blocks).
- **Test send**: 0.001 TAZ (100,000 zats) to the Orchard-only UA above. txid
  `ffb6486a026ecb1b3f031b64e1e85aeec34de6d9cc9a078c9d3c074719beafb2`, mined at **4,693,675**, `inspect`:
  `Version: V6`, `Consensus branch ID: Nu7`. All five outputs Ironwood, so an Orchard-protocol receiver lands in
  Ironwood after NU6.3 on public testnet too (matches `packages/card/README.md`). Fee **25,000 zats** (ZIP 317:
  5 actions × 5,000; marginal fee is still 5,000 on testnet). Sign + prove + broadcast: 23 s.
- **Note splitting**: by default the wallet keeps 4 notes (`--target-note-count 4`, min split 0.1 TAZ), so change came
  back as four ~0.2497 TAZ notes. That lets several cards be funded in a row without waiting for change to confirm.
  Change is spendable after 3 confirmations, received funds after 10.
- **Balance after the test** (`balance`, after sync at 4,693,678):

```
    Balance:   0.99975000 TAZ
     Sapling Spendable:   0.00000000 TAZ
     Orchard Spendable:   0.00000000 TAZ
    Ironwood Spendable:   0.99875000 TAZ
  Unshielded Spendable:   0.00000000 TAZ
```

## Faucets tried (2026-12-04)

| Faucet | Result |
|---|---|
| fauzec.com (Zcash Foundation) | **works**: API claim accepted, 1 TAZ mined in ~30 s. Faucet held ~20,638 TAZ |
| faucet.testnet.z.cash | HTTP 502 |
| faucet.zecpages.com | HTTP 502 |
| testnet.zecfaucet.com | does not resolve |
| zcashfaucet.jinolabs.xyz (listed on ZecHub) | resolves, HTTPS connection times out |
| zecfaucet.com | mainnet, not used |

If Fauzec stops: the next routes are asking for TAZ on the Zcash community forum, or a Zebra testnet node mining to
the wallet's UA (testnet difficulty is low; slow on 2 Arm cores).

## Rebuild from scratch

```bash
git clone https://github.com/zcash/zcash-devtool && ./build.sh       # ~13 min on 2 Arm cores
mkdir -m 700 wallet
./zcash-devtool.bin wallet -w wallet init --name passnote-funder -i wallet/age-identity.txt -n test -s zecrocks
```

`init` fails with "No such file or directory" if the wallet folder does not exist yet. To restore this wallet
elsewhere, `display-mnemonic` on the test server shows the phrase (never copy it into this repo), then
`restore-mnemonic --birthday 4693564 -n test`.
