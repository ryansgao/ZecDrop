# @zcard/seal

The envelope library for sealed cards: FORMAT-v1 sections 2 (sealed link), 3 (envelope) and 4 (`d` sealed to
`app_pk`). TypeScript ESM, runs in Node 24 and in the browser. All curve, pairing, hash and AEAD code is
`@noble/curves`, `@noble/ciphers`, `@noble/hashes`, `@scure/base` 2.4.0 (pinned); this package only composes them.

## Status

| Part | State |
|---|---|
| Identity string, identity point (RFC 9380 hash_to_curve G1, spec DST) | works, tested; default map checked against RFC 9380 J.9.1 |
| `sealCard` / `openEnvelope` (185 bytes, 247 base64url chars) | works, tested; known-answer vectors in `test/vectors/envelope-v1.json` |
| Sealed link build / parse | works, tested (strict parser) |
| `sealToAppKey` / `openWithAppKey` (X25519 + HKDF-SHA256 + XChaCha20-Poly1305) | works, tested; blob layout now pinned in FORMAT-v1 section 4 |
| Browser bundle `dist/seal.browser.js` | built by esbuild, no external imports; tested in headless Chromium under `script-src 'self'` |
| NEAR CKD mapping (`src/near.ts`: `nearHashToG1`, `ckdAppKey`, `ckdUnmask`, `ckdCheckKey`, `ckdCheckResponse`) | works, tested: reproduces all 4 near/mpc CKD vectors, the 16-entry `app_id` snapshot and the contract's hash-point snapshot; replays a real testnet response (`test/vectors/near-testnet-e2e.json`, 2026-12-04, `docs/NEAR.md`) |
| Master key | mock (`mockMasterKey` / `mockExtract`) for regtest and the mock key service; real NEAR testnet CKD through `contracts/gate` (one live run, `docs/NEAR.md`) |

## Run

```bash
npm install          # local only
npm test             # tsc build + esbuild bundle + node --test (58 tests, ~8 s)
npm run typecheck    # src + tests + scripts
npm run vectors      # regenerate the known-answer vectors (only when the format changes on purpose)
```

The Chromium test uses `/usr/bin/chromium` via `playwright-core` and skips itself if no Chromium is installed.

## API

```ts
import {
  identityString, identityPoint, sealCard, openEnvelope, parseEnvelope, envelopeSalt, envelopeIdentity,
  mockMasterKey, mockExtract, buildSealedLink, parseSealedLink,
  appKeypair, sealToAppKey, openWithAppKey, SealError,
} from '@zcard/seal';          // browser: import from './seal.browser.js'

identityString(xId, salt16, network)                // 'zcard:v1:<n>:x:' + hex(sha256(utf8(id) || salt))
identityPoint(identity, hashToG1?)                  // Q, 48-byte compressed G1
sealCard(secret32, xId, network, mpkG2Hex, { hashToG1? })   // -> { bytes (185), b64 (247) }
openEnvelope(envelope, dG1Hex, xId, network, { hashToG1?, mpkG2Hex? })  // -> secret32, or throws SealError
envelopeIdentity(envelope, xId, network)            // identity the attestor / key service needs
mockMasterKey()                                      // -> { msk: bigint, mskHex, mpkHex }
mockExtract(msk | mskHex, identity, hashToG1?)       // -> dHex = msk·Q
buildSealedLink({ origin, network, height, recipient, sender?, amount?, from?, proof? }) // -> https://host/c#v=1&...
parseSealedLink(urlOrFragment)                       // -> same object (envelopes as Uint8Array; p kept as written)

// Sender proof (FORMAT-v1 section 2.1, src/sender.ts; BACKLOG A2)
sealedLinkFields(link)                               // 'v=..&n=..&h=..&r=..[&s=..][&a=..][&from=..]', fixed order, no p
senderProofDigest(link)                              // SHA-256 of that: the card_hash the attestor signs over
senderProofMessage({ xId, handle, iat, digest, mode }) // the signed bytes
senderProofParam(xId, iat, signature64)              // -> the p value
verifySenderProof(parsedLink, attestorPubHex, mode)  // -> { xId, handle, iat } or null; never throws
appKeypair() / sealToAppKey(dBytesOrHex, appPkHex) / openWithAppKey(encryptedDHex, appSk)

// NEAR CKD (FORMAT-v1 section 3.1, src/near.ts)
NEAR_CKD.testnet.signer / NEAR_CKD.testnet.domains[2|6]   // signer account, pinned MPK hex (mainnet too)
nearHashToG1(mpkG2, gateAccountId)                   // -> HashToG1 for sealCard / identityPoint / openEnvelope
nearAppId(predecessor, derivationPath) / nearHashPoint(mpkG2, appId)   // the two steps, exposed for tests
ckdAppKey()                                          // -> { a, aHex, pk1Hex, pk2Hex, appPkHex (144 B), nearAppPublicKey }
ckdAppKeyFromScalar(aHex | a)                        // same, from a stored scalar
ckdUnmask({ big_y, big_c }, a)                       // -> dHex = C − a·Y (accepts bls12381g1:<base58> or hex)
ckdCheckKey(d, Q, mpk)                               // e(d, G2) == e(Q, MPK); never throws
ckdCheckResponse(resp, pk2, Q, mpk)                  // e(C, G2) == e(Y, A2)·e(Q, MPK), the signer's own check
nearAttestationMessage(identity, appPk144, expiry, mode?)  // FORMAT-v1 section 4 bytes, NEAR version
parseNearPoint(s, 'g1'|'g2') / nearPointString(bytes, 'g1'|'g2')
```

- `xId` is the numeric X id (string, bigint or safe integer). Handles and leading zeros are rejected.
- `network` accepts `m|t|r` or `mainnet|testnet|regtest`; the wire always carries the letter.
- Every failure is a `SealError` with `.code`: `bad-input`, `bad-version`, `bad-length`, `bad-point`,
  `key-mismatch` (only when `mpkG2Hex` is passed to `openEnvelope`), `decrypt-failed`, `bad-link`.
- Passing `mpkG2Hex` to `openEnvelope` is recommended on the claim page: it checks `e(d, G2) == e(Q, MPK)` and so
  proves the key service handed back the key for *this* identity before trying to decrypt.

## Choices this package made that FORMAT-v1 now pins (rev 2, 2026-12-04)

These started as choices where FORMAT-v1 rev 1 was silent; rev 2 writes them into the spec, so they are no longer
this package's to change without a `v` bump.

1. **`serialize(K)`** = noble's `Fp12.toBytes`: 576 bytes, twelve 48-byte big-endian Fp limbs in tower order
   (c0.c0.c0, c0.c0.c1, c0.c1.c0, ... c1.c2.c1; checked 2026-12-04 by encoding an Fp12 with coefficients 1..12).
   Any other implementation (a Rust port) must match this byte order; the vectors pin it. FORMAT-v1 section 3.
2. **`K = e(Q, MPK)^r`** is computed as `e(r·Q, MPK)`: the same GT element by bilinearity, without a GT exponentiation.
3. **Scalar `r` and the mock `msk`** come from 48 random bytes reduced into [1, n−1] (noble `randomSecretKey`).
4. **Release blob** (`encrypted_d`), FORMAT-v1 section 4:
   `0x01 || eph_pk[32] || nonce[24] || XChaCha20-Poly1305(k, nonce, d, aad = 0x01 || eph_pk || app_pk)`,
   `k = HKDF-SHA256(ikm = X25519(eph_sk, app_pk), salt = eph_pk || app_pk, info = "zcard v1 release")[32]`.
   For a 48-byte `d` it is 121 bytes (242 hex chars). An all-zero shared secret (low-order `app_pk`) is rejected.
5. **Sealed link parser is strict**: unknown or duplicate keys, a query string, a path other than `/c`, padded or
   wrong-length envelopes, `a` with more than 8 decimals, and `from` outside `[A-Za-z0-9_-]{1,64}` are all rejected.
   `build` emits the keys in the order `v, n, h, r, s, a, from`. FORMAT-v1 section 2.
6. **The birthday height lives only in the link.** Rev 1 said `h` was "also inside the envelopes"; the envelope seals
   exactly 32 bytes, so rev 2 dropped that line and states that `h`, `a` and `from` are unauthenticated advisory fields.

## How to plug NEAR CKD

**Steps 1, 2 and 5 are done** (2026-12-04): `src/near.ts`, tests in `test/near.test.ts`, and one real testnet run
through the gate contract in `contracts/gate` (accounts, transactions and results in `docs/NEAR.md`). Step 3 is done
for testnet only with a provisional domain (2) and an unlocked test gate; step 4 works in the end-to-end script
(`scripts/near-testnet-e2e.ts`) and in the pages (`web/`, through `services/relayer`; tested against the relayer's
mock backend); step 6 is still open. The text below is the original
plan, kept for its sources.

Facts read from `near/mpc` `main@40479822b889` (2026-12-03) on 2026-12-04, with file paths and line numbers, are in
FORMAT-v1 section 3.1. The deployed contracts (`v1.signer`, `v1.signer-prod.testnet`) run version 3.19.0, the same in
substance. Summary of what the seal needs:

| Question | Answer (source) |
|---|---|
| Per-card keys? | **Yes.** `request_app_private_key` takes a per-call `derivation_path: String`; `app_id = SHA3-256("near-mpc v0.1.0 app_id derivation:" + caller + "," + path)` (`crates/near-mpc-crypto-types/src/kdf.rs` L17-39), so every identity string gives a different `d` under one gate contract. The design holds. |
| Hash to G1 | RFC 9380 `hash_to_curve` on G1, DST `NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_` (`crates/threshold-signatures/src/crypto/constants.rs` L26), msg = `MPK_compressed[96] \|\| app_id[32]` (`crates/threshold-signatures/src/confidential_key_derivation.rs` L71-77) |
| MPK group | G2, 96-byte compressed; CKD domains 2 and 6 exist on both networks (hex keys in FORMAT-v1 section 3.1) |
| Response | `{ big_y, big_c }`, two G1 points as `bls12381g1:<base58>`: EC-ElGamal on G1, `d = C − a·Y` (`confidential_key_derivation.rs` L52-56; crypto-types `primitives.rs` L144-147) |
| App key | `{"AppPublicKey": a·G1}` or `{"AppPublicKeyPV": {pk1: a·G1, pk2: a·G2}}`; PV lets the contract check the answer on chain (crypto-types `ckd.rs` L15-18, L71-74; contract `api/ckd.rs` L104-117) |
| Cost | 1 yoctoNEAR deposit (`api/ckd.rs` L169); 15 Tgas attached (live `config`, 2026-12-04) |

Steps, in order:

1. **`nearHashToG1`** — the closure the seal's `hashToG1` hook takes (identity → `h2c(NEAR DST, mpk || app_id)`), one
   per network, with the gate account and MPK as constants:
   ```ts
   import { bls12_381 } from '@noble/curves/bls12-381.js';
   import { sha3_256 } from '@noble/hashes/sha3.js';
   import { concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

   const NEAR_CKD_DST = 'NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_';
   export function makeNearHashToG1(gateAccountId: string, mpkG2Hex: string) {
     const mpk = hexToBytes(mpkG2Hex);                       // 96 B, the chosen CKD domain's key
     return (identityUtf8: Uint8Array): Uint8Array => {      // identityUtf8 = utf8(identity) = utf8(derivation_path)
       const appId = sha3_256(concatBytes(
         utf8ToBytes(`near-mpc v0.1.0 app_id derivation:${gateAccountId},`), identityUtf8));
       return bls12_381.G1.hashToCurve(concatBytes(mpk, appId), { DST: NEAR_CKD_DST }).toBytes(true);
     };
   }
   ```
   Pass it as `{ hashToG1 }` to `sealCard` and `openEnvelope`. Everything in it is public, so the sender's browser
   computes it offline. Checked on 2026-12-04 with a scratch script (not yet a test in this package; step 5): all 4
   vectors in `crates/threshold-signatures/tests/vectors/ckd_test_vectors.json` reproduce under noble (`H`,
   `d = C − a·Y`, pairing, HKDF); the SHA3 `app_id` matches upstream's `derive_app_id__has_not_changed` snapshot; and
   this exact function, passed as `hashToG1`, seals and opens a card through `sealCard` / `openEnvelope` (with a
   local `msk` standing in for the network), giving distinct points for distinct identities.
2. **Identity → `derivation_path`**: the 77-character identity string (`zcard:v1:<n>:x:<64 hex>`), verbatim. Its
   `zcard:v1:` prefix already separates it from other uses of the same gate account.
3. **MPK and gate**: per network, fix the gate account id and one CKD domain (2 or 6; upstream's examples use 2) and
   ship its MPK as a constant. Changing either strands every card sealed before (FORMAT `v` bump). The gate must be
   locked (no full-access key, no upgrade path): whoever controls it can request `d` for every identity.
4. **Transport of `d`**: on the NEAR path the claim page makes a fresh scalar `a`, sends `A = (a·G1, a·G2)` (instead
   of `appKeypair()`'s X25519 key) with the attestation, and the gate calls `request_app_private_key({ derivation_path:
   identity, app_public_key: { AppPublicKeyPV: { pk1, pk2 } }, domain_id })`. The page reads `{ big_y, big_c }`,
   computes `d = C − a·Y` with noble, and finishes with
   `openEnvelope(env, dHex, xId, network, { hashToG1: nearHashToG1, mpkG2Hex: NEAR_MPK })`: the pairing check proves
   `d` matches the identity even though the network, not us, produced it. `sealToAppKey` / `openWithAppKey` stay for
   the mock key service only. Open: who pays the NEAR transaction (a relayer or the gate's own key), and the
   attestation then signs the 144-byte `A` in the `app_pk` slot (FORMAT-v1 section 4, "NEAR version").
5. **Tests to add**: (a) the 4 upstream CKD vectors (copy the JSON with its source commit) through noble: `H`, unmask,
   pairing; (b) the `derive_app_id` snapshot entries through `makeNearHashToG1`'s SHA3 step; (c) one real testnet
   response: request `d` for a known identity via a test gate, and assert `e(d, G2) == e(nearHashToG1(identity), MPK)`.
6. **Still for the near/mpc maintainers before mainnet**: that using CKD output as a Boneh–Franklin IBE private key
   (outsiders computing `e(Q, MPK)^r`) is sound, given that any NEAR account can obtain `d` for its own app ids; and
   which CKD domain to use. Also note: the claim transaction is public, and the identity in it can be linked to the
   X post (the salt is in the posted link).

## Files

- `src/envelope.ts`: identity, seal, open, mock key service. `src/link.ts`: sealed link.
  `src/appkey.ts`: section 4 blob. `src/network.ts`, `src/bytes.ts`, `src/errors.ts`: helpers.
- `test/*.test.ts`: node:test suites (fast-check for property tests). `test/browser/`: Chromium smoke page.
- `src/near.ts`: NEAR CKD mapping, app key, unmask, pairing checks. `test/near.test.ts` with
  `test/vectors/near-ckd-upstream.json` (near/mpc's own vectors, copied with their commit) and
  `test/vectors/near-testnet-e2e.json` (a real testnet round trip; test data only).
- `scripts/near-testnet-e2e.ts`: the live testnet run (`prepare` / `finish`), driven by `contracts/gate/scripts/e2e-testnet.sh`.
- `scripts/make-vectors.ts`: regenerates `test/vectors/envelope-v1.json` from deterministic randomness.
- `dist/seal.browser.js`: browser bundle (committed). `dist/node/`: tsc output (gitignored, built by `npm test`).
