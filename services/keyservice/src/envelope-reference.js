// REFERENCE ONLY (tests + interop vectors): FORMAT-v1 section 3 envelope, written against the same @noble primitives
// the key service uses. The production implementation is packages/seal; this file exists so the key service's tests
// can prove that the d it releases actually opens an envelope built exactly as FORMAT-v1 describes.
//
// envelope = 0x01 || salt[16] || U[96] (G2 compressed) || nonce[24] || ciphertext[32 + 16 tag]   (185 bytes)
//   U = r·G2;  K = e(Q, MPK)^r = e(Q, r·MPK);  decrypt: K = e(d, U)
//   k = HKDF-SHA256(ikm = serialize(K), salt = salt, info = "zcard v1 key", L = 32)
//   serialize(K) = @noble/curves bls12_381.fields.Fp12.toBytes(K)  (576 bytes)  <- spec says "serialize(K)"; this is the pin
//   ct = XChaCha20-Poly1305(k, nonce).encrypt(card_secret_32, aad = 0x01 || salt || U)
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { bls12_381, identityPoint, randomScalar } from './bls.js';

export const ENVELOPE_VERSION = 0x01;
export const ENVELOPE_LEN = 1 + 16 + 96 + 24 + 48;
const KDF_INFO = utf8ToBytes('zcard v1 key');
const { G1, G2, pairing } = bls12_381;
const Fp12 = bls12_381.fields.Fp12;

function kdf(K, salt) {
  return hkdf(sha256, Fp12.toBytes(K), salt, KDF_INFO, 32);
}

/** Seal 32 bytes to `identity` under the key service's MPK (compressed G2 bytes). */
export function sealEnvelope({ mpk, identity, salt, secret, r = randomScalar(), nonce = randomBytes(24) }) {
  if (secret.length !== 32) throw new Error('secret must be 32 bytes');
  if (salt.length !== 16) throw new Error('salt must be 16 bytes');
  const MPK = G2.Point.fromBytes(mpk);
  MPK.assertValidity();
  const Q = identityPoint(identity);
  const U = G2.Point.BASE.multiply(r).toBytes(true);
  const K = pairing(Q, MPK.multiply(r));
  const header = concatBytes(Uint8Array.of(ENVELOPE_VERSION), salt, U);
  const ct = xchacha20poly1305(kdf(K, salt), nonce, header).encrypt(secret);
  return concatBytes(header, nonce, ct);
}

/** Open an envelope with d (compressed G1 bytes). Throws if d is for another identity. */
export function openEnvelope(envelope, d) {
  if (envelope.length !== ENVELOPE_LEN || envelope[0] !== ENVELOPE_VERSION) throw new Error('bad envelope');
  const salt = envelope.subarray(1, 17);
  const Ub = envelope.subarray(17, 113);
  const nonce = envelope.subarray(113, 137);
  const ct = envelope.subarray(137);
  const U = G2.Point.fromBytes(Ub);
  U.assertValidity();
  const D = G1.Point.fromBytes(d);
  D.assertValidity();
  const K = pairing(D, U);
  return xchacha20poly1305(kdf(K, salt), nonce, envelope.subarray(0, 113)).decrypt(ct);
}

export function envelopeSalt(envelope) {
  return envelope.slice(1, 17);
}
