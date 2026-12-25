/**
 * FORMAT-v1 section 3: Boneh–Franklin style identity-based envelope over BLS12-381.
 *
 *   envelope = version || salt[16] || U[96] (G2 compressed) || nonce[24] || ct[32 + 16]
 *
 * Version 0x01: aad = 0x01 || salt || U. Version 0x02 (FORMAT-v2): aad = 0x02 || salt || U || SHA-256(meta), where
 * meta is the sealed link's canonical field string (link.ts `linkMeta`), so editing n, h, a or from in a posted link
 * makes the envelope refuse to open. Key derivation, identity strings and the NEAR path are the same for both.
 *
 * All curve, pairing, hash and AEAD code is @noble/* (audited); this file only composes it.
 */
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, randomBytes as nobleRandomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { SealError } from './errors.ts';
import { networkCode, splitAccountId, type Network } from './network.ts';
import { asBytes, b64uDecode, b64uEncode, toHex } from './bytes.ts';

export const ENVELOPE_VERSION = 0x01;
/** Envelope whose AEAD also binds the sealed link's fields (FORMAT-v2). */
export const ENVELOPE_VERSION_META = 0x02;
const META_TAG = utf8ToBytes('zcard v2 meta\0');
export const SALT_LEN = 16;
export const U_LEN = 96;
export const NONCE_LEN = 24;
export const SECRET_LEN = 32;
export const TAG_LEN = 16;
export const ENVELOPE_LEN = 1 + SALT_LEN + U_LEN + NONCE_LEN + SECRET_LEN + TAG_LEN; // 185
export const ENVELOPE_B64_LEN = 247;

/** DST of the mock key service's RFC 9380 hash_to_curve on G1 (FORMAT-v1 section 3). */
export const MOCK_H2C_DST = 'ZCARD-V1-BLS12381G1_XMD:SHA-256_SSWU_RO_';
const KDF_INFO = utf8ToBytes('zcard v1 key');

const G1 = bls12_381.G1.Point;
const G2 = bls12_381.G2.Point;
const Fp12 = bls12_381.fields.Fp12;
type G1P = ReturnType<typeof G1.fromBytes>;
type G2P = ReturnType<typeof G2.fromBytes>;

/**
 * Pluggable identity → G1 map. Input: utf8 bytes of the identity string. Output: the
 * 48-byte compressed G1 point Q. The key service and both browsers MUST use the same one.
 */
export type HashToG1 = (identityUtf8: Uint8Array) => Uint8Array;
/** Injectable randomness (tests / known-answer vectors only). */
export type RandomBytes = (n: number) => Uint8Array;

/** Default HashToG1: RFC 9380 hash_to_curve(BLS12381G1_XMD:SHA-256_SSWU_RO_) with the mock DST. */
export const mockHashToG1: HashToG1 = (msg) =>
  bls12_381.G1.hashToCurve(msg, { DST: MOCK_H2C_DST }).toBytes(true);

/**
 * `zcard:v1:<n>:<x|d>:` + hex(SHA-256(utf8(<numeric id>) || salt)). `xId` is an account id (network.ts): a bare number is
 * an X account, `d<number>` a Discord one; the tag keeps the two apart at the key network.
 */
export function identityString(xId: string | bigint | number, salt: Uint8Array | string, network: Network): string {
  const { platform, num } = splitAccountId(xId);
  const s = asBytes(salt, SALT_LEN, 'salt');
  const n = networkCode(network);
  return `zcard:v1:${n}:${platform}:${toHex(sha256(concatBytes(utf8ToBytes(num), s)))}`;
}

function decodeG1(b: Uint8Array, what: string): G1P {
  let p: G1P;
  try {
    p = G1.fromBytes(b);
    p.assertValidity(); // on curve + prime-order subgroup
  } catch (e) {
    throw new SealError('bad-point', `${what}: ${(e as Error).message}`);
  }
  if (p.is0()) throw new SealError('bad-point', `${what} is the point at infinity`);
  return p;
}

function decodeG2(b: Uint8Array, what: string): G2P {
  let p: G2P;
  try {
    p = G2.fromBytes(b);
    p.assertValidity();
  } catch (e) {
    throw new SealError('bad-point', `${what}: ${(e as Error).message}`);
  }
  if (p.is0()) throw new SealError('bad-point', `${what} is the point at infinity`);
  return p;
}

function identityPointInternal(identity: string, hashToG1: HashToG1 = mockHashToG1): G1P {
  if (typeof identity !== 'string' || !identity.startsWith('zcard:v1:'))
    throw new SealError('bad-input', 'identity must be a zcard:v1 identity string');
  return decodeG1(hashToG1(utf8ToBytes(identity)), 'hashToG1 output');
}

/** Q = H_G1(identity), as a 48-byte compressed G1 point. */
export function identityPoint(identity: string, hashToG1: HashToG1 = mockHashToG1): Uint8Array {
  return identityPointInternal(identity, hashToG1).toBytes(true);
}

function randomScalar(rand: RandomBytes): bigint {
  // randomSecretKey(seed) reduces a 48-byte seed into [1, n-1] (noble's hash-to-field reduction).
  const sk = bls12_381.utils.randomSecretKey(rand(48));
  return bls12_381.fields.Fr.fromBytes(sk);
}

/** serialize(K): noble's Fp12.toBytes — 12 big-endian 48-byte Fp limbs, c0.c0.c0 first (576 bytes). */
function kdf(K: ReturnType<typeof bls12_381.pairing>, salt: Uint8Array): Uint8Array {
  return hkdf(sha256, Fp12.toBytes(K), salt, KDF_INFO, 32);
}

/** aad for an envelope: version || salt || U, plus SHA-256(tag || meta) for version 2. */
function envelopeAad(version: number, salt: Uint8Array, U: Uint8Array, meta: string | undefined): Uint8Array {
  const head = concatBytes(Uint8Array.of(version), salt, U);
  if (version === ENVELOPE_VERSION) return head;
  if (typeof meta !== 'string') throw new SealError('bad-input', 'a version 2 envelope needs the link fields (meta)');
  return concatBytes(head, sha256(concatBytes(META_TAG, utf8ToBytes(meta))));
}

export interface SealOptions {
  hashToG1?: HashToG1;
  /**
   * The sealed link's canonical field string (link.ts `linkMeta`). Given: a version 2 envelope that binds it.
   * Absent: a version 1 envelope (fields unauthenticated).
   */
  meta?: string;
  /** Override randomness. Only for deterministic test vectors; never set this in production. */
  randomBytes?: RandomBytes;
}

export interface Envelope {
  bytes: Uint8Array; // 185 bytes
  b64: string; // 247 base64url chars, no padding
}

/** Seal 32 opaque bytes (the card secret) to one X or Discord account (network.ts account id) on one network. */
export function sealCard(
  cardSecret32: Uint8Array,
  xId: string | bigint | number,
  network: Network,
  mpkG2Hex: string,
  opts: SealOptions = {},
): Envelope {
  const rand = opts.randomBytes ?? nobleRandomBytes;
  const secret = asBytes(cardSecret32, SECRET_LEN, 'card secret');
  const mpk = decodeG2(asBytes(mpkG2Hex, U_LEN, 'mpk'), 'mpk');
  const salt = rand(SALT_LEN);
  const Q = identityPointInternal(identityString(xId, salt, network), opts.hashToG1);
  const r = randomScalar(rand);
  const U = G2.BASE.multiply(r);
  // K = e(Q, MPK)^r, computed as e(r·Q, MPK) (bilinearity; same GT element, avoids a GT exponentiation).
  const K = bls12_381.pairing(Q.multiply(r), mpk);
  const k = kdf(K, salt);
  const nonce = rand(NONCE_LEN);
  const version = opts.meta === undefined ? ENVELOPE_VERSION : ENVELOPE_VERSION_META;
  const Ub = U.toBytes(true);
  const header = concatBytes(Uint8Array.of(version), salt, Ub);
  const ct = xchacha20poly1305(k, nonce, envelopeAad(version, salt, Ub, opts.meta)).encrypt(secret);
  const bytes = concatBytes(header, nonce, ct);
  if (bytes.length !== ENVELOPE_LEN) throw new Error('internal: envelope length');
  return { bytes, b64: b64uEncode(bytes) };
}

export interface ParsedEnvelope {
  version: number;
  salt: Uint8Array;
  U: Uint8Array;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

/** Split an envelope (bytes or base64url) into its fields. Checks version and length only. */
export function parseEnvelope(envelope: Uint8Array | string): ParsedEnvelope {
  const b = typeof envelope === 'string' ? b64uDecode(envelope, 'envelope') : envelope;
  if (b.length !== ENVELOPE_LEN) throw new SealError('bad-length', `envelope must be ${ENVELOPE_LEN} bytes, got ${b.length}`);
  if (b[0] !== ENVELOPE_VERSION && b[0] !== ENVELOPE_VERSION_META)
    throw new SealError('bad-version', `envelope version ${b[0]} is not supported`);
  let o = 1;
  const take = (n: number) => b.subarray(o, (o += n));
  return { version: b[0], salt: take(SALT_LEN), U: take(U_LEN), nonce: take(NONCE_LEN), ciphertext: take(SECRET_LEN + TAG_LEN) };
}

/** The per-card salt, needed by the attestor (section 5) to recompute the identity. */
export function envelopeSalt(envelope: Uint8Array | string): Uint8Array {
  return parseEnvelope(envelope).salt.slice();
}

/** The identity an envelope is sealed to, given the X id and network the claimant asserts. */
export function envelopeIdentity(envelope: Uint8Array | string, xId: string | bigint | number, network: Network): string {
  return identityString(xId, parseEnvelope(envelope).salt, network);
}

export interface OpenOptions {
  hashToG1?: HashToG1;
  /**
   * If given, check e(d, G2) == e(Q, MPK) before decrypting, so a wrong key gives
   * 'key-mismatch' instead of a bare 'decrypt-failed'. Decryption is sound without it.
   */
  mpkG2Hex?: string;
  /** The link's canonical field string; required for a version 2 envelope, ignored for version 1. */
  meta?: string;
}

/** Open an envelope with the identity key d = msk·Q (48-byte compressed G1, hex). */
export function openEnvelope(
  envelope: Uint8Array | string,
  dG1Hex: string,
  xId: string | bigint | number,
  network: Network,
  opts: OpenOptions = {},
): Uint8Array {
  const e = parseEnvelope(envelope);
  const identity = identityString(xId, e.salt, network); // validates xId and network
  const d = decodeG1(asBytes(dG1Hex, 48, 'd'), 'd');
  const U = decodeG2(e.U, 'U');
  if (opts.mpkG2Hex !== undefined) {
    const mpk = decodeG2(asBytes(opts.mpkG2Hex, U_LEN, 'mpk'), 'mpk');
    const Q = identityPointInternal(identity, opts.hashToG1);
    if (!Fp12.eql(bls12_381.pairing(d, G2.BASE), bls12_381.pairing(Q, mpk)))
      throw new SealError('key-mismatch', `d is not the key for ${identity}`);
  }
  const aad = envelopeAad(e.version, e.salt, e.U, opts.meta);
  const k = kdf(bls12_381.pairing(d, U), e.salt);
  try {
    return xchacha20poly1305(k, e.nonce, aad).decrypt(e.ciphertext);
  } catch {
    throw new SealError('decrypt-failed', e.version === ENVELOPE_VERSION_META
      ? 'envelope does not open with this key (wrong X id, wrong network, or the link was changed after it was made)'
      : 'envelope does not open with this key (wrong X id, wrong network, or tampered)');
  }
}

// ---- Mock key service (tests and the mock /mpk + /release server only) ----

export interface MockMasterKey {
  msk: bigint;
  mskHex: string; // 32-byte big-endian scalar
  mpkHex: string; // MPK = msk·G2, 96-byte compressed
}

/** A fresh master key pair. The mock key service holds msk; real deployments use NEAR's MPC network. */
export function mockMasterKey(randomBytes: RandomBytes = nobleRandomBytes): MockMasterKey {
  const msk = randomScalar(randomBytes);
  return { msk, mskHex: toHex(bls12_381.fields.Fr.toBytes(msk)), mpkHex: toHex(G2.BASE.multiply(msk).toBytes(true)) };
}

/** d = msk·Q for an identity string; returns 48-byte compressed G1 hex. */
export function mockExtract(msk: bigint | string, identity: string, hashToG1: HashToG1 = mockHashToG1): string {
  const s = typeof msk === 'bigint' ? msk : bls12_381.fields.Fr.fromBytes(asBytes(msk, 32, 'msk'));
  if (s <= 0n || s >= bls12_381.fields.Fr.ORDER) throw new SealError('bad-input', 'msk out of range');
  return toHex(identityPointInternal(identity, hashToG1).multiply(s).toBytes(true));
}
