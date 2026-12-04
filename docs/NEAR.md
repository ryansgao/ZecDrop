# NEAR CKD on testnet (2026-12-04)

**Result: a card sealed offline to a test X id opened with a key released by the live NEAR testnet MPC network.**
The seal (`packages/seal`) computed the identity point from public data only. The gate contract
(`contracts/gate`) checked a test attestation and asked `v1.signer-prod.testnet` for the key. The MPC network
answered in about 5 seconds, and the answer unmasked to `d`. `d` passed both pairing checks and opened the envelope
back to the sealed bytes. The same identity, asked again with the same app key, gave a different `(Y, C)` and the same `d`.

Testnet only. The attestor key is a test key, so this shows the cryptography and the contract wiring. It does not
show the X sign-in. Nothing here holds money.

## Accounts and constants

| What | Value |
|---|---|
| MPC signer | `v1.signer-prod.testnet` (contract version 3.19.0) |
| CKD domain | **2** (provisional: domains 2 and 6 both exist; upstream examples use 2; the near/mpc maintainers have not been asked yet) |
| MPK, domain 2 | `bls12381g2:xeYho48G2Sr9oJz4gw9sLGZGspeeKpHZvMDAwWvoNTRnVMFJH96GxX98TT2MRhTtsot1wcGR1Ti2Xh8PCsbYJ2enbLNdJXDvTYSK8aTE3nJ5NZXU7Kt1F6mFtReWs5pR4kj` (live `public_key({"domain_id":2})`), hex `a18ae5dd…3efb84`, the constant in FORMAT-v1 section 3.1 and `NEAR_CKD.testnet.domains[2]` |
| Gate contract | `zcard-gate-fd10ef.testnet` |
| Gate code | `contracts/gate` built with `cargo near build non-reproducible-wasm`: 124,606 bytes, sha256 `9eab5cddd81cfc193d416083b1f6bbf64700f910c0d37bab1debe31e1c6d7128` (base58 `BgNyHDycH4hoBB67gHqyUrNguiYEhCH2Bat5vxAACHyH`, the on-chain code hash) |
| Gate init | `new({ attestor_public_key: "8e0e10e1fe8688f057ab33b4e9c1fa4bbe7966c045e57285e7eb978747d3df02", signer_account_id: "v1.signer-prod.testnet", domain_id: 2, network: "t" })` |
| Test attestor | Ed25519 public key above. Test key only; its secret stays in a gitignored folder (`contracts/gate/testnet-keys/`) |
| Caller | `zcard-claim-fd10ef.testnet` (a second faucet account that sends `claim` and pays its gas) |

Both accounts were made with the public faucet through near-cli-rs (`sponsor-by-faucet-service`). Their keys are
in `contracts/gate/.near-credentials/`, which is gitignored. **The gate is not locked**: it still has its one
full-access key (`ed25519:6SiwnKRZRAJQnjDHMh1CvJsU9ifett8peoVDSy1HTBCi`). That is on purpose for testnet, so the
contract can be fixed or re-initialised with the real attestor key. A production gate must have no full-access key
(FORMAT-v1 section 3.1). Whoever holds that key can redeploy and request `d` for every identity.

## Transactions

| Step | Transaction | Block | Result |
|---|---|---|---|
| Create gate account (faucet) | `FyQskd7LQYJoN6CHZE71FoPwuws2xQ9VedNcVDzJPkBU` | 280536453 | success |
| Create caller account (faucet) | `4sNHgQjBSjR8AT8YVBHQG7ywBHrts798ENqgjASvjFAz` | 280536525 | success |
| Deploy gate + `new` | `5KBYQXuNwunwSebESdjUEe3xwEoHPus1XbRCZJQ3ghaE` | 280536594 | success |
| **End-to-end `claim`** | `8TpPbzHLyQoyAkR2LZL1rbDfWa4hGLotDhRc8TRiMRHm` | 280536641 → response 280536649 | **success**: `{ big_y, big_c }` returned, unmasked, both checks pass, envelope opens |
| Same attestation, expiry field changed | `418BHsDU6VuxHNLKmBhYAVzi6kXb48ZmvQt5gDKrJN97` | 280536765 | refused: `Smart contract panicked: attestation signature is not valid` |
| Same claim sent again, before expiry | `DQwBf1pkNTtgCEWuEdoDAbUo8Lea8PH1L97S5GRuZnc4`, `EvCuEDjKmXjXECVvn8iL6wY5iemeNpLR9etBzJsXGbXf`, `2z3cYseL6r2u3g1zdsYWHygBYLRCpKKKu21AoJBgJK6M` | 280536792, 280536884, 280537038 | success: each a new `(Y, C)` for the same `d`, encrypted to the same app key (see "Replays" below) |
| Same claim after expiry | `9JADBsYaH9FG2NFw26VLxpPTWB25sSByzgFxGGhWyN85` | 280537163 | refused: `Smart contract panicked: attestation expired` |

## The end-to-end run, step by step

Run with `GATE=zcard-gate-fd10ef.testnet CLAIMER=zcard-claim-fd10ef.testnet contracts/gate/scripts/e2e-testnet.sh`.

1. **Seal, offline.** A random 32-byte card secret was sealed to test X id `1000000001` on network `t`, with
   `hashToG1 = nearHashToG1(MPK_domain2, "zcard-gate-fd10ef.testnet")`. Before sealing, the script read the live MPK
   and checked that it equals the pinned constant.
   - identity `zcard:v1:t:x:c3bc60bbf8bfbd0fcc249cbc371b069a673c0f52441bbdc1640ed02186e0eb3a`
   - `Q = 8dcc4c872f6b48eca933dc535f017255d5b425e55701fe74cb99d722d202064a6abb179114982badf4adb13603f6778e`
2. **Attest.** A fresh app scalar `a` gave `A = (a·G1, a·G2)` (144 bytes). The test attestor signed
   `"zcard-attest-v1:real" 0x00 ‖ identity ‖ A ‖ u64_be(expiry)` with expiry = now + 300 s.
3. **Claim.** The caller called the gate's `claim(identity, expiry, attestation, app_public_key)` with 300 Tgas.
   The gate checked the identity format, the expiry against block time and the signature. Then it called
   `v1.signer-prod.testnet.request_app_private_key({ request: { derivation_path: identity, app_public_key:
   { AppPublicKeyPV: { pk1, pk2 } }, domain_id: 2 } })` with 1 yoctoNEAR and 15 Tgas plus the leftover gas. The
   signer's log confirms `predecessor=AccountId("zcard-gate-fd10ef.testnet")` and our identity as `derivation_path`.
   The MPC nodes answered 6 blocks later (about 5 s after the transaction).
4. **Response** (the transaction's return value; public on chain):
   `big_y = bls12381g1:7n8nt3KdULt6GeFCJKmQUCoP7WFBRQafw9hFAWNTfWj66JH5VNcmGpGChEt6pwEBGu`,
   `big_c = bls12381g1:7i2ktMyPg1ugMJo5Zw93HCm2PCdKRwZ5bveptBz91TPsFxXrAqp5gCdZRT1RSyqy3C`.
5. **Unmask and check.** `d = C − a·Y =
   b820ef803e675e8d7a45d3359350992b70e6eac1e090767790a89de2d8bd09f29309e0fce9b88ffc0c67565095582c11`.
   - `e(C, G2) == e(Y, A2)·e(Q, MPK)`: true (the signer had already run this check on chain before it answered).
   - `e(d, G2) == e(Q, MPK)`: true.
6. **Open.** `openEnvelope(envelope, d, "1000000001", "t", { hashToG1, mpkG2Hex: MPK })` returned the sealed
   secret, byte for byte.

Cost: the claim burnt 0.00185 NEAR of gas in total. The gate paid the signer's 1 yoctoNEAR deposit from its own
balance.

The card, the app scalar `a` and both responses are kept as a test vector in
`packages/seal/test/vectors/near-testnet-e2e.json`, and `npm test` replays them offline. They are test data and
never held funds. Publishing `a` reveals `d` for this one test identity, and nothing else.

## Replays

A valid attestation can be sent again until it expires (at most 600 s; the attestor issues 300 s). Each replay makes
the MPC network answer again. The answer is encrypted to the same app key `A`, so only the holder of `a` can unmask
it. A replay gives an observer nothing new. It does cost the replayer gas and the gate 1 yoctoNEAR. Expired replays
are refused (`9JADBsYa…` above).

## What this does not cover yet

- **The real attestor.** `services/attestor` signs a 32-byte X25519 `app_pk`. On the NEAR path it must sign the
  144-byte `A` in that slot (FORMAT-v1 section 4, NEAR version). `packages/seal` exports `nearAttestationMessage`
  for those bytes. The gate's attestor key is fixed at init, so the real key means a re-initialised or new gate.
- **The claim page.** It still uses the mock key service. On the NEAR path it calls `ckdAppKey()`, sends the claim
  (who signs and pays the transaction, a relayer or a function-call key, is still open), then runs `ckdUnmask` and
  `openEnvelope(..., { hashToG1: nearHashToG1(MPK, GATE), mpkG2Hex: MPK })`.
- **Final constants.** `GATE` and the domain become FORMAT v1 constants only after the near/mpc maintainers answer
  (domain 2 or 6, and whether this use of CKD is sound). Until then, cards sealed to this test gate are testnet-only.
- **Locking** the gate (above), and mainnet.
- **Strict signature check.** NEAR's `ed25519_verify` host function uses ed25519-dalek `verify`, not
  `verify_strict`. It accepts some non-canonical encodings that FORMAT-v1 section 4 says to refuse. Forging still
  needs the attestor key.
- **Contract integration tests.** The gate has 19 unit tests on near-sdk's mocked chain. It has no sandbox or
  near-workspaces tests: the live testnet run above stands in for them.
