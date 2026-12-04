/**
 * FORMAT-v1 section 4: the identity key d, sealed to the claimant page's one-time X25519 key app_pk.
 *
 *   blob = 0x01 || eph_pk[32] || nonce[24] || XChaCha20-Poly1305(k, nonce, payload, aad = 0x01 || eph_pk || app_pk)
 *   k    = HKDF-SHA256(ikm = X25519(eph_sk, app_pk), salt = eph_pk || app_pk, info = "zcard v1 release")[32]
 *
 * The blob layout is defined here (FORMAT-v1 section 4 names the operation but not the bytes).
 */
import { x25519 } from '@noble/curves/ed25519.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, randomBytes as nobleRandomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { SealError } from './errors.ts';
import { asBytes, toHex } from './bytes.ts';
import type { RandomBytes } from './envelope.ts';

export const APP_BLOB_VERSION = 0x01;
const INFO = utf8ToBytes('zcard v1 release');

export interface AppKeypair {
  sk: Uint8Array; // 32 bytes, keep in page memory only
  pkHex: string; // 32 bytes hex, sent as app_pk
}

/** One-time X25519 key pair for a claim page. */
export function appKeypair(randomBytes: RandomBytes = nobleRandomBytes): AppKeypair {
  const sk = randomBytes(32);
  return { sk, pkHex: toHex(x25519.getPublicKey(sk)) };
}

function deriveKey(shared: Uint8Array, ephPk: Uint8Array, appPk: Uint8Array): Uint8Array {
  if (shared.every((b) => b === 0)) throw new SealError('bad-point', 'X25519 shared secret is zero (low-order public key)');
  return hkdf(sha256, shared, concatBytes(ephPk, appPk), INFO, 32);
}

function ecdh(sk: Uint8Array, pk: Uint8Array): Uint8Array {
  try {
    return x25519.getSharedSecret(sk, pk);
  } catch (e) {
    throw new SealError('bad-point', `X25519: ${(e as Error).message}`);
  }
}

/** Key-service side: seal a payload (d, 48 bytes) to app_pk. Returns the blob as hex (`encrypted_d`). */
export function sealToAppKey(payload: Uint8Array | string, appPkHex: string, randomBytes: RandomBytes = nobleRandomBytes): string {
  const msg = asBytes(payload, undefined, 'payload');
  const appPk = asBytes(appPkHex, 32, 'app_pk');
  const ephSk = randomBytes(32);
  const ephPk = x25519.getPublicKey(ephSk);
  const k = deriveKey(ecdh(ephSk, appPk), ephPk, appPk);
  const nonce = randomBytes(24);
  const ver = Uint8Array.of(APP_BLOB_VERSION);
  const ct = xchacha20poly1305(k, nonce, concatBytes(ver, ephPk, appPk)).encrypt(msg);
  return toHex(concatBytes(ver, ephPk, nonce, ct));
}

/** Claim-page side: open `encrypted_d` with the page's one-time secret key. */
export function openWithAppKey(blob: Uint8Array | string, appSk: Uint8Array | string): Uint8Array {
  const b = asBytes(blob, undefined, 'encrypted_d');
  const sk = asBytes(appSk, 32, 'app_sk');
  if (b.length < 1 + 32 + 24 + 16) throw new SealError('bad-length', 'encrypted_d too short');
  if (b[0] !== APP_BLOB_VERSION) throw new SealError('bad-version', `encrypted_d version ${b[0]} is not supported`);
  const ephPk = b.subarray(1, 33);
  const nonce = b.subarray(33, 57);
  const ct = b.subarray(57);
  const appPk = x25519.getPublicKey(sk);
  const k = deriveKey(ecdh(sk, ephPk), ephPk, appPk);
  try {
    return xchacha20poly1305(k, nonce, concatBytes(b.subarray(0, 1), ephPk, appPk)).decrypt(ct);
  } catch {
    throw new SealError('decrypt-failed', 'encrypted_d does not open with this app key');
  }
}
