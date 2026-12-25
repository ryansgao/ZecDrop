/**
 * FORMAT-v1 section 3.1: the NEAR MPC confidential key derivation (CKD) binding.
 *
 *   app_id = SHA3-256(utf8("near-mpc v0.1.0 app_id derivation:" + GATE + "," + identity))
 *   Q      = hash_to_curve_G1(DST = "NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_", msg = MPK_compressed || app_id)
 *   d      = msk·Q, released by v1.signer as EC-ElGamal on G1: { big_y = y·G1, big_c = d + y·A1 }, d = C − a·Y
 *
 * Mirrors near/mpc `crates/near-mpc-crypto-types/src/kdf.rs` (app_id) and
 * `crates/threshold-signatures/src/confidential_key_derivation.rs` (hash point, unmask). All curve, pairing and hash
 * code is @noble/* (audited); this file only composes it.
 */
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { concatBytes, randomBytes as nobleRandomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { base58 } from '@scure/base';
import { SealError } from './errors.ts';
import { asBytes, toHex } from './bytes.ts';
import type { HashToG1, RandomBytes } from './envelope.ts';

/** RFC 9380 DST near/mpc uses for the CKD hash point (`crates/threshold-signatures/src/crypto/constants.rs`). */
export const NEAR_CKD_DST = 'NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_';
/** app_id prefix (`crates/near-mpc-crypto-types/src/kdf.rs`, APP_ID_DERIVATION_PREFIX). */
export const NEAR_APP_ID_PREFIX = 'near-mpc v0.1.0 app_id derivation:';

/**
 * The deployed MPC signer contracts and their CKD domains' master public keys (96-byte compressed G2, hex), read from
 * the live `state` view on 2026-12-04 (FORMAT-v1 section 3.1). Which domain FORMAT v1 uses is not decided yet.
 */
export const NEAR_CKD = Object.freeze({
  testnet: Object.freeze({
    signer: 'v1.signer-prod.testnet',
    domains: Object.freeze({
      2: 'a18ae5dd0ddb30510816de1ee82464ab02e0712355e0f4bb7b85b18be73e4aab41fedac4e8f429458689fbdddffa501e0c66c4dec1d33fc7c432797314dd8bc7bffe9ba255f13e46a080769f3302bd724cbd540906c982e7335a0583c83efb84',
      6: '8124c345d8fbcde5d9f82fc1e62cedf14af85cc3e02d9ec4babfa7a1db8aec428b54407122a603c40b7c7b552d7921cb073810c40599f0c2dda54ca4228530eb120010d3248b68819d9ca5753634962603bd9b7adc958be2bcb3be899ac1d7c8',
    } as Record<number, string>),
  }),
  mainnet: Object.freeze({
    signer: 'v1.signer',
    domains: Object.freeze({
      2: 'b35176b6b2c088c534c54d253499a623217fc92589562ad0c3ef2886c5adb9674b6fa71bfd1ff9556ebb98cb4cb56d8a188e69307db1f43794cca8aa8f5ac7b2dd847d15707ffbb2e478fb92e189b36899769a654313e0dcd37f282e82cc1728',
      6: 'b24fff512e37239c8dc19a7dfc948975b42ddbefd96a13169b1960d2c05dde628477ccd7f45b767831e35e088b468e3404e7c4e0f104265251b16d919285df51cc4282c8f88b58f221ff102f3ff4886d1b2f8fc2fec14b370b0466c29e9a5bd1',
    } as Record<number, string>),
  }),
});

const G1 = bls12_381.G1.Point;
const G2 = bls12_381.G2.Point;
const Fr = bls12_381.fields.Fr;
const Fp12 = bls12_381.fields.Fp12;
type G1P = ReturnType<typeof G1.fromBytes>;
type G2P = ReturnType<typeof G2.fromBytes>;

// NEAR account id rules (nearcore `near-account-id`): 2..64 chars, lowercase alphanumeric parts separated by
// single '-', '_' or '.'. In particular no ',' (the app_id separator).
const ACCOUNT_ID_RE = /^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/;

function checkAccountId(id: string): string {
  if (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id)) throw new SealError('bad-input', `not a NEAR account id: ${String(id)}`);
  return id;
}

function g1(b: Uint8Array | string, what: string, allowZero = false): G1P {
  let p: G1P;
  try {
    p = G1.fromBytes(typeof b === 'string' ? parseNearPoint(b, 'g1', what) : asBytes(b, 48, what));
    p.assertValidity();
  } catch (e) {
    if (e instanceof SealError) throw e;
    throw new SealError('bad-point', `${what}: ${(e as Error).message}`);
  }
  if (!allowZero && p.is0()) throw new SealError('bad-point', `${what} is the point at infinity`);
  return p;
}

function g2(b: Uint8Array | string, what: string): G2P {
  let p: G2P;
  try {
    p = G2.fromBytes(typeof b === 'string' ? parseNearPoint(b, 'g2', what) : asBytes(b, 96, what));
    p.assertValidity();
  } catch (e) {
    if (e instanceof SealError) throw e;
    throw new SealError('bad-point', `${what}: ${(e as Error).message}`);
  }
  if (p.is0()) throw new SealError('bad-point', `${what} is the point at infinity`);
  return p;
}

/**
 * Decode a point given as NEAR's `bls12381g1:<base58>` / `bls12381g2:<base58>` string or as plain hex.
 * Returns the compressed bytes (48 for G1, 96 for G2). Does not check the curve; callers decode.
 */
export function parseNearPoint(s: string, group: 'g1' | 'g2', what = 'point'): Uint8Array {
  const len = group === 'g1' ? 48 : 96;
  if (typeof s !== 'string') throw new SealError('bad-input', `${what} must be a string`);
  const prefix = `bls12381${group}:`;
  if (s.startsWith(prefix)) {
    let b: Uint8Array;
    try {
      b = base58.decode(s.slice(prefix.length));
    } catch {
      throw new SealError('bad-input', `${what} is not valid base58`);
    }
    if (b.length !== len) throw new SealError('bad-input', `${what} must be ${len} bytes, got ${b.length}`);
    return b;
  }
  if (s.startsWith('bls12381')) throw new SealError('bad-input', `${what} must be a ${prefix} key`);
  return asBytes(s, len, what);
}

/** Encode compressed point bytes as NEAR's `bls12381g1:` / `bls12381g2:` string. */
export function nearPointString(b: Uint8Array | string, group: 'g1' | 'g2'): string {
  const bytes = asBytes(b, group === 'g1' ? 48 : 96, 'point');
  return `bls12381${group}:${base58.encode(bytes)}`;
}

/** app_id = SHA3-256(utf8(prefix + predecessor + "," + derivation_path)), 32 bytes (near/mpc kdf.rs). */
export function nearAppId(predecessorAccountId: string, derivationPath: string): Uint8Array {
  checkAccountId(predecessorAccountId);
  if (typeof derivationPath !== 'string') throw new SealError('bad-input', 'derivation path must be a string');
  return sha3_256(utf8ToBytes(`${NEAR_APP_ID_PREFIX}${predecessorAccountId},${derivationPath}`));
}

/** H = hash_to_curve_G1(NEAR DST, MPK_compressed[96] || app_id[32]) as 48-byte compressed G1. */
export function nearHashPoint(mpkG2: Uint8Array | string, appId: Uint8Array | string): Uint8Array {
  const mpk = g2(mpkG2, 'mpk').toBytes(true);
  const id = asBytes(appId, 32, 'app_id');
  return bls12_381.G1.hashToCurve(concatBytes(mpk, id), { DST: NEAR_CKD_DST }).toBytes(true);
}

/**
 * The seal's `hashToG1` hook for the NEAR key service (FORMAT-v1 section 3.1): identity → Q, with the gate contract
 * account and the CKD domain's MPK fixed. Pass it as `{ hashToG1 }` to `sealCard`, `identityPoint` and `openEnvelope`.
 * Everything in it is public, so the sender's browser computes it offline.
 */
export function nearHashToG1(mpkG2: Uint8Array | string, gateAccountId: string): HashToG1 {
  const mpk = g2(mpkG2, 'mpk').toBytes(true); // validate once, keep the canonical compressed bytes
  const prefix = utf8ToBytes(`${NEAR_APP_ID_PREFIX}${checkAccountId(gateAccountId)},`);
  return (identityUtf8: Uint8Array): Uint8Array => {
    const appId = sha3_256(concatBytes(prefix, identityUtf8));
    return bls12_381.G1.hashToCurve(concatBytes(mpk, appId), { DST: NEAR_CKD_DST }).toBytes(true);
  };
}

/** A fresh app key for one CKD request: scalar `a`, A1 = a·G1, A2 = a·G2. */
export interface CkdAppKey {
  a: bigint;
  /** 32-byte big-endian scalar, hex. Secret: whoever holds it can unmask the response. */
  aHex: string;
  pk1Hex: string; // a·G1, 48-byte compressed
  pk2Hex: string; // a·G2, 96-byte compressed
  /** pk1 || pk2 (144 bytes, hex): the bytes the attestation signs in its app_pk slot (FORMAT-v1 section 4). */
  appPkHex: string;
  /** The `app_public_key` argument of `request_app_private_key`, in NEAR's JSON form. */
  nearAppPublicKey: { AppPublicKeyPV: { pk1: string; pk2: string } };
}

function appKeyFromScalar(a: bigint): CkdAppKey {
  if (a <= 0n || a >= Fr.ORDER) throw new SealError('bad-input', 'app key scalar out of range');
  const pk1 = G1.BASE.multiply(a).toBytes(true);
  const pk2 = G2.BASE.multiply(a).toBytes(true);
  return {
    a,
    aHex: toHex(Fr.toBytes(a)),
    pk1Hex: toHex(pk1),
    pk2Hex: toHex(pk2),
    appPkHex: toHex(concatBytes(pk1, pk2)),
    nearAppPublicKey: { AppPublicKeyPV: { pk1: nearPointString(pk1, 'g1'), pk2: nearPointString(pk2, 'g2') } },
  };
}

/** Make a fresh app key (one per claim). `a` comes from 48 random bytes reduced into [1, n−1]. */
export function ckdAppKey(randomBytes: RandomBytes = nobleRandomBytes): CkdAppKey {
  return appKeyFromScalar(Fr.fromBytes(bls12_381.utils.randomSecretKey(randomBytes(48))));
}

/** Rebuild an app key from its 32-byte scalar (hex or bigint), e.g. after a page reload. */
export function ckdAppKeyFromScalar(a: bigint | string | Uint8Array): CkdAppKey {
  return appKeyFromScalar(typeof a === 'bigint' ? a : Fr.fromBytes(asBytes(a, 32, 'a')));
}

/** The `{ big_y, big_c }` response of `request_app_private_key` (NEAR strings or hex). */
export interface CkdResponse {
  big_y: string;
  big_c: string;
}

/** d = C − a·Y: unmask the CKD response with the app key scalar. Returns d as 48-byte compressed G1 hex. */
export function ckdUnmask(response: CkdResponse, a: bigint | string | Uint8Array): string {
  const s = typeof a === 'bigint' ? a : Fr.fromBytes(asBytes(a, 32, 'a'));
  if (s <= 0n || s >= Fr.ORDER) throw new SealError('bad-input', 'app key scalar out of range');
  if (!response || typeof response !== 'object') throw new SealError('bad-input', 'CKD response must be an object');
  const Y = g1(response.big_y, 'big_y');
  const C = g1(response.big_c, 'big_c');
  const d = C.subtract(Y.multiply(s));
  if (d.is0()) throw new SealError('bad-point', 'unmasked key is the point at infinity');
  return toHex(d.toBytes(true));
}

/** e(d, G2) == e(H, MPK): d is the CKD key for hash point H under MPK. Never throws on bad points (returns false). */
export function ckdCheckKey(dG1: Uint8Array | string, hashPointG1: Uint8Array | string, mpkG2: Uint8Array | string): boolean {
  try {
    return Fp12.eql(bls12_381.pairing(g1(dG1, 'd'), G2.BASE), bls12_381.pairing(g1(hashPointG1, 'H'), g2(mpkG2, 'mpk')));
  } catch {
    return false;
  }
}

/**
 * The check the signer contract runs on an `AppPublicKeyPV` request before it answers (near/mpc
 * `crates/contract/src/primitives/ckd.rs` ckd_output_check): e(C, G2) == e(Y, A2) · e(H, MPK).
 */
export function ckdCheckResponse(
  response: CkdResponse,
  pk2G2: Uint8Array | string,
  hashPointG1: Uint8Array | string,
  mpkG2: Uint8Array | string,
): boolean {
  try {
    const lhs = bls12_381.pairing(g1(response.big_c, 'big_c'), G2.BASE);
    const rhs = Fp12.mul(
      bls12_381.pairing(g1(response.big_y, 'big_y'), g2(pk2G2, 'pk2')),
      bls12_381.pairing(g1(hashPointG1, 'H'), g2(mpkG2, 'mpk')),
    );
    return Fp12.eql(lhs, rhs);
  } catch {
    return false;
  }
}

/** Attestation modes of FORMAT-v1 section 4. */
export type AttestMode = 'mock' | 'real';

/**
 * FORMAT-v1 section 4, NEAR version: the bytes the attestor signs and the gate contract verifies.
 *   msg = utf8("zcard-attest-v1:<mode>") || 0x00 || utf8(identity) || app_pk[144] || u64_be(expiry)
 * app_pk = pk1[48] || pk2[96] (CkdAppKey.appPkHex).
 */
export function nearAttestationMessage(identity: string, appPk144: Uint8Array | string, expiry: number, mode: AttestMode = 'real'): Uint8Array {
  if (mode !== 'mock' && mode !== 'real') throw new SealError('bad-input', 'attestation mode must be mock or real');
  if (typeof identity !== 'string' || !/^zcard:v1:[mtr]:[xd]:[0-9a-f]{64}$/.test(identity))
    throw new SealError('bad-input', 'identity must be a zcard:v1 identity string');
  const pk = asBytes(appPk144, 144, 'app_pk');
  if (!Number.isSafeInteger(expiry) || expiry < 0) throw new SealError('bad-input', 'expiry must be unix seconds');
  const e = new Uint8Array(8);
  new DataView(e.buffer).setBigUint64(0, BigInt(expiry), false);
  return concatBytes(utf8ToBytes(`zcard-attest-v1:${mode}\0`), utf8ToBytes(identity), pk, e);
}
