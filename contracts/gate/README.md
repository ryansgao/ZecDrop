# zcard-gate (NEAR contract)

The gate between the seal and NEAR MPC confidential key derivation (FORMAT-v1 sections 3.1 and 4). `claim` checks the
X attestor's Ed25519 signature and its expiry, then calls `request_app_private_key` on the MPC signer with the
identity string as `derivation_path`, and returns the signer's `{ big_y, big_c }`. The signer binds the derived key to
the calling account (this gate), so only this account can obtain `d` for our identities.

Deployed on NEAR testnet and run end to end on 2026-12-04: see `docs/NEAR.md` at the repo root.

## Interface

| Method | Arguments | Notes |
|---|---|---|
| `new` (init) | `attestor_public_key` (32 B hex), `signer_account_id`, `domain_id`, `network` (`"t"` or `"m"`) | `#[private]`: only the gate account itself, so deploy and init go in one transaction (`with-init-call new`); otherwise a watcher could init it first with its own attestor key. Signer, domain and network never change later. (Since the G2 review; the live testnet gate was deployed before it and is not redeployed: it was initialised in the deploy transaction) |
| `set_attestor_public_key` | `attestor_public_key` (32 B lowercase hex) | `#[private]`: only the gate account itself (a transaction signed with its own key). Logs `attestor_public_key changed from <old> to <new>`. A locked gate can never call it |
| `config` (view) | — | `{ attestor_public_key, signer, domain_id, network, attest_tag, max_expiry_ahead_s }` |
| `claim` | `identity` (77 chars, `zcard:v1:<network>:x:<64 hex>`), `expiry` (unix s), `attestation` (64 B hex), `app_public_key` (144 B hex = a·G1 ‖ a·G2) | Attach ≥ 50 Tgas (300 is safe), no deposit. The gate pays the signer's 1 yoctoNEAR deposit |

Attestation message (tag `real` only; a `mock` attestation never passes):

```
utf8("zcard-attest-v1:real") || 0x00 || utf8(identity) || pk1[48] || pk2[96] || u64_be(expiry)
```

Refused: expiry not after the block time or more than 600 s ahead, an identity for another network or not in the
exact format, hex that is not lowercase or has the wrong length, a bad signature, prepaid gas under 50 Tgas.

## Build and test (Docker only)

```bash
scripts/dock.sh cargo test                              # 28 unit tests on near-sdk's mocked chain
scripts/dock.sh cargo near build non-reproducible-wasm  # target/near/zcard_gate.wasm
```

`scripts/dock.sh` builds `docker/Dockerfile` (Rust 1.100.1, cargo-near 0.23.0, near-cli-rs 0.31.1, release binaries
checked by sha256) on first use. If your network inspects TLS, set `ZCARD_EXTRA_CA_DIR` to a directory holding its CA
as `*.pem`.

## Deploy and the live run

```bash
scripts/dock.sh near account create-account sponsor-by-faucet-service <gate>.testnet \
  autogenerate-new-keypair save-to-legacy-keychain network-config testnet create
scripts/dock.sh near contract deploy <gate>.testnet use-file target/near/zcard_gate.wasm \
  with-init-call new json-args '{"attestor_public_key":"<hex>","signer_account_id":"v1.signer-prod.testnet","domain_id":2,"network":"t"}' \
  prepaid-gas '30 Tgas' attached-deposit '0 NEAR' network-config testnet sign-with-legacy-keychain send
GATE=<gate>.testnet CLAIMER=<caller>.testnet scripts/e2e-testnet.sh
scripts/set-attestor-key.sh <64 hex>                    # rotate the attestor key (signed by GATE), then print config
scripts/add-relayer-key.sh ed25519:<pubkey> [NEAR]      # function-call key on CLAIMER: gate `claim` only, allowance 2 NEAR
```

Both key scripts default to `GATE=zcard-gate-fd10ef.testnet`, `CLAIMER=zcard-claim-fd10ef.testnet`, `NETWORK=testnet`.
`add-relayer-key.sh` adds only the public half; the relayer server keeps the secret key.

Keys stay in gitignored folders: `.near-credentials/` (NEAR account keys) and `testnet-keys/` (the test attestor key
and each run's secret state).

## Not done here

- **Locking.** A production gate must have no full-access key (and so no upgrade path), or whoever holds the key can
  redeploy and request `d` for every identity. The testnet gate keeps its key on purpose, so it can be fixed and its
  attestor key rotated in place (`set_attestor_public_key`) without changing the gate account, which would strand every
  card sealed to it. Locking also freezes the attestor key for good.
- `env::ed25519_verify` is NEAR's host check (ed25519-dalek `verify`, not `verify_strict`): it accepts some
  non-canonical encodings that FORMAT-v1 section 4 says to refuse. A forger still needs the attestor key; this only
  allows another encoding of a signature the attestor already made.
