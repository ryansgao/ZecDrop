// Sealing d to the claim page's one-time X25519 key (FORMAT-v1 section 4, `encrypted_d`).
// Byte-for-byte the construction packages/seal (src/appkey.ts) defines, so its openWithAppKey() opens our output:
//
//   esk      = random X25519 secret (fresh per response);  eph_pk = X25519(esk, basepoint)
//   shared   = X25519(esk, app_pk)                 (rejected if all-zero, i.e. app_pk of small order)
//   k        = HKDF-SHA256(ikm = shared, salt = eph_pk || app_pk, info = utf8("zcard v1 release"), L = 32)
//   nonce    = 24 random bytes
//   blob     = 0x01 || eph_pk[32] || nonce[24] || XChaCha20-Poly1305(k, nonce).encrypt(d, aad = 0x01 || eph_pk || app_pk)
//   encrypted_d = hex(blob); with d = 48-byte compressed G1 it is 121 bytes = 242 hex chars
//
// The claim page opens it with app_sk (shared = X25519(app_sk, eph_pk)) and then checks e(d, G2) == e(Q, MPK),
// which is what binds d to the identity it asked for.
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';

const INFO = utf8ToBytes('zcard v1 release');
export const RELEASE_BLOB_VERSION = 0x01;
export const D_LEN = 48;
export const SEALED_D_LEN = 1 + 32 + 24 + D_LEN + 16;

function deriveKey(shared, ephPk, appPk) {
  if (shared.every((b) => b === 0)) throw new Error('zero X25519 shared secret');
  return hkdf(sha256, shared, concatBytes(ephPk, appPk), INFO, 32);
}

/** Seal d to app_pk. Throws on a small-order app_pk. */
export function sealD(d, appPk, { esk = x25519.utils.randomSecretKey(), nonce = randomBytes(24) } = {}) {
  if (d.length !== D_LEN) throw new Error('d must be 48 bytes');
  if (appPk.length !== 32) throw new Error('app_pk must be 32 bytes');
  const ephPk = x25519.getPublicKey(esk);
  const k = deriveKey(x25519.getSharedSecret(esk, appPk), ephPk, appPk);
  const ver = Uint8Array.of(RELEASE_BLOB_VERSION);
  const ct = xchacha20poly1305(k, nonce, concatBytes(ver, ephPk, appPk)).encrypt(d);
  return concatBytes(ver, ephPk, nonce, ct);
}

/** Client side (claim page / tests): open encrypted_d with the app's X25519 secret. */
export function openD(blob, appSk) {
  if (blob.length !== SEALED_D_LEN || blob[0] !== RELEASE_BLOB_VERSION) throw new Error('bad encrypted_d');
  const ephPk = blob.subarray(1, 33);
  const nonce = blob.subarray(33, 57);
  const ct = blob.subarray(57);
  const appPk = x25519.getPublicKey(appSk);
  const k = deriveKey(x25519.getSharedSecret(appSk, ephPk), ephPk, appPk);
  return xchacha20poly1305(k, nonce, concatBytes(blob.subarray(0, 1), ephPk, appPk)).decrypt(ct);
}
