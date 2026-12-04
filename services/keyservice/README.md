# services/keyservice — mock NEAR gate + confidential key derivation

Stands in for the NEAR gate contract calling `v1.signer` CKD (FORMAT-v1 §4). It holds a master secret `msk` in a local
file and releases `d = msk·Q`, `Q = H_G1(identity)`, sealed to the claim page's one-time X25519 key, only for an identity
the attestor signed. **Regtest ("r") cards only:** testnet cards are opened through the NEAR gate (the claim relayer,
`services/relayer`, with its mock backend offline), and the attestor now signs a 144-byte CKD app key for "t"/"m", which
this service's X25519 `/release` does not take. Plain Node 24 ESM, `node:http`, @noble/curves + @noble/ciphers + @noble/hashes 2.4.0 (pinned).

```
npm install
npm test                                   # 28 tests: crypto, vectors, HTTP server, mode tag, trusted proxy,
                                           # attestor→keyservice e2e, packages/seal interop
ATTESTOR_PUBKEY=<hex> ATTESTOR_MODE=mock npm start   # port 8788; or both services: node ../dev.mjs (--selftest)
```
The e2e test imports `../attestor/src`, so run `npm install` in `services/attestor` too.

## What works / what is mocked

| Works | Mocked / not done |
|---|---|
| `GET /mpk`, `POST /release` with Ed25519 attestation check, expiry check (and a 600 s max lifetime), per-identity rate limit (10/h, counted only after a valid attestation) and per-IP limit (60/min), 16 KiB body cap, CORS | `msk` is one scalar in `.dev-data/msk.json` (0600). NEAR has no msk anywhere, and its `H_G1` mapping (FORMAT-v1 §3.1) is not this service's: regtest only |
| `d` sealed to `app_pk` (construction below), small-order `app_pk` rejected | Rate limits are in memory (reset on restart) |
| `ATTESTOR_MODE` (`mock`/`real`, required, must match the attestor): only that mode's attestation tag verifies | |
| `TRUSTED_PROXY=<ip>[,<ip>]`: `X-Forwarded-For` (rightmost entry) used for the per-IP limit only when the TCP peer is one of these; default none | |
| Reference envelope encrypt/decrypt (`src/envelope-reference.js`, tests only) + `test/vectors.json`; interop test against packages/seal's build (skipped if `packages/seal/dist` is absent) | packages/seal is a test-only, optional import; the service never imports it |

## Wire format (packages/seal must match byte for byte)

All binary values in JSON are lowercase hex.

- **identity**: `zcard:v1:<m|t|r>:x:` + hex(SHA-256(utf8(x_id) ‖ salt[16])) — 77 ASCII chars. `x_id` is canonical
  decimal, 1 ≤ x_id ≤ 2^64−1 (packages/seal `canonicalXId`).
- **Q** = RFC 9380 `hash_to_curve` on G1, DST `ZCARD-V1-BLS12381G1_XMD:SHA-256_SSWU_RO_`, msg = utf8(identity)
  (`bls12_381.G1.hashToCurve(msg, { DST })`).
- **`GET /mpk`** → `{ "mpk": hex(96-byte compressed G2 of msk·G2) }`.
- **`POST /release`** body `{ identity, attestation, app_pk, expiry }`:
  - `attestation` = hex(Ed25519 sig, 64 B) over `utf8("zcard-attest-v1:<mode>") ‖ 0x00 ‖ utf8(identity) ‖ app_pk[32] ‖
    u64_be(expiry)`, `<mode>` = the configured `ATTESTOR_MODE` (`mock` or `real`; a signature under the other tag is
    `bad_attestation`); verified strictly (RFC 8032, `zip215: false`).
  - `expiry` = unix seconds (integer). Must be in the future and at most 600 s ahead.
  - `app_pk` = hex(32-byte X25519 public key).
- **`encrypted_d`** = hex of a 121-byte blob, the construction packages/seal defines in `src/appkey.ts` (adopted
  unchanged; `test/interop-seal.test.mjs` opens it with packages/seal's `openWithAppKey` and vice versa):
  ```
  esk random X25519; eph_pk = X25519(esk, 9)
  shared = X25519(esk, app_pk)                         # all-zero → 400 bad_app_pk
  k      = HKDF-SHA256(ikm=shared, salt=eph_pk ‖ app_pk, info="zcard v1 release", L=32)
  blob   = 0x01 ‖ eph_pk[32] ‖ nonce[24] ‖ XChaCha20-Poly1305(k, nonce).encrypt(d, aad = 0x01 ‖ eph_pk ‖ app_pk)
  ```
  `d` = 48-byte compressed G1. The claim page opens with `app_sk`, then checks `e(d, G2) == e(Q, MPK)`, which is what
  ties `d` to the identity it asked for.
- **Envelope KDF pin** (FORMAT-v1 §3 says only "serialize(K)"): `serialize(K) = bls12_381.fields.Fp12.toBytes(K)` from
  @noble/curves 2.4.0 (576 bytes). `k = HKDF-SHA256(ikm=serialize(K), salt=salt, info="zcard v1 key", L=32)`. The vector
  file fixes this; packages/seal uses the same (`src/envelope.ts`), confirmed by the interop test. FORMAT-v1 should name it.
- Errors: `{ "error": "<code>" }` with 400 (malformed), 401 (`bad_attestation`, `attestation_expired`,
  `attestation_ttl_too_long`), 413, 415, 429 (`rate_limited`).

`test/vectors.json` (regenerate only on a format bump: `node scripts/gen-vectors.mjs`) has msk, x_id, salt, identity,
mpk, d, a full 185-byte envelope (fixed r and nonce) and an `encrypted_d` (fixed esk, nonce, app_sk).
