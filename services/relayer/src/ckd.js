// The relayer's pre-checks and the mock backend's CKD, composed from @noble/* 2.4.0 (no curve or hash code here).
// Byte layouts are FORMAT-v1 sections 3.1 and 4; packages/seal (src/near.ts) and contracts/gate (src/lib.rs) define the
// same bytes and test/seal-interop.test.mjs checks them against packages/seal.
//
//   identity  = "zcard:v1:<n>:<x|d>:" + 64 lowercase hex                    (77 ASCII chars; n = the gate's network)
//   attest    = Ed25519 over utf8("zcard-attest-v1:<mode>") || 0x00 || utf8(identity) || pk1[48] || pk2[96] || u64_be(expiry)
//   app key   = pk1 = a·G1 (48 B compressed) || pk2 = a·G2 (96 B compressed)
//   Q         = hash_to_curve_G1(DST "NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_", MPK[96] || app_id[32]),
//               app_id = SHA3-256(utf8("near-mpc v0.1.0 app_id derivation:" + GATE + "," + identity))
//   response  = { big_y = y·G1, big_c = msk·Q + y·pk1 } as NEAR "bls12381g1:<base58>" strings
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { base58 } from '@scure/base';

export const NEAR_CKD_DST = 'NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_';
export const NEAR_APP_ID_PREFIX = 'near-mpc v0.1.0 app_id derivation:';
export const ATTEST_MODES = Object.freeze(['mock', 'real']);
export const APP_PK_LEN = 144;

const G1 = bls12_381.G1.Point;
const G2 = bls12_381.G2.Point;
const Fr = bls12_381.fields.Fr;
const Fp12 = bls12_381.fields.Fp12;

// NEAR account id rules (nearcore near-account-id): 2..64 chars, lowercase alphanumeric parts separated by single
// '-', '_' or '.'. No ',' (the app_id separator). Same regex as packages/seal.
const ACCOUNT_ID_RE = /^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/;
export function isAccountId(s) {
  return typeof s === 'string' && ACCOUNT_ID_RE.test(s);
}

/** The exact format the gate's check_identity accepts for its network ('t' or 'm'; 'r' for a mock gate). */
export function isGateIdentity(s, network) {
  return typeof s === 'string' && s.length === 77 && new RegExp(`^zcard:v1:${network}:[xd]:[0-9a-f]{64}$`).test(s);
}

/** FORMAT-v1 section 4, NEAR version: the bytes the attestor signs and the gate verifies (contracts/gate attestation_message). */
export function attestationMessage(identity, appPk144, expiry, mode) {
  if (!ATTEST_MODES.includes(mode)) throw new Error('attestation mode must be mock or real');
  if (!/^zcard:v1:[mtr]:[xd]:[0-9a-f]{64}$/.test(identity)) throw new Error('malformed identity');
  if (!(appPk144 instanceof Uint8Array) || appPk144.length !== APP_PK_LEN) throw new Error('app_public_key must be 144 bytes');
  if (!Number.isSafeInteger(expiry) || expiry < 0) throw new Error('expiry must be unix seconds');
  const e = new Uint8Array(8);
  new DataView(e.buffer).setBigUint64(0, BigInt(expiry), false);
  return concatBytes(utf8ToBytes(`zcard-attest-v1:${mode}\0`), utf8ToBytes(identity), appPk144, e);
}

/** Strict RFC 8032 (zip215: false: non-canonical encodings refused, FORMAT-v1 section 4). Never throws. */
export function verifyAttestation({ identity, appPk, expiry, signature, attestorPublicKey, mode }) {
  try {
    if (signature.length !== 64) return false;
    return ed25519.verify(signature, attestationMessage(identity, appPk, expiry, mode), attestorPublicKey, { zip215: false });
  } catch {
    return false;
  }
}

function decodeG1(bytes) {
  const p = G1.fromBytes(bytes);
  p.assertValidity();
  if (p.is0()) throw new Error('point at infinity');
  return p;
}
function decodeG2(bytes) {
  const p = G2.fromBytes(bytes);
  p.assertValidity();
  if (p.is0()) throw new Error('point at infinity');
  return p;
}

/**
 * The 144-byte CKD app key: both halves must be valid non-zero subgroup points and the same scalar
 * (e(pk1, G2) == e(G1, pk2)), or v1.signer refuses the request after we paid gas. Returns null if not.
 */
export function parseAppKey(appPk144) {
  try {
    if (!(appPk144 instanceof Uint8Array) || appPk144.length !== APP_PK_LEN) return null;
    const pk1 = decodeG1(appPk144.subarray(0, 48));
    const pk2 = decodeG2(appPk144.subarray(48));
    if (!Fp12.eql(bls12_381.pairing(pk1, G2.BASE), bls12_381.pairing(G1.BASE, pk2))) return null;
    return { pk1, pk2 };
  } catch {
    return null;
  }
}

/** NEAR's `bls12381g1:<base58>` string for a G1 point. */
export function g1String(point) {
  return `bls12381g1:${base58.encode(point.toBytes(true))}`;
}

/** Decode a `bls12381g1:<base58>` response field into a valid, non-zero G1 point; null if it is not one. */
export function parseG1String(s) {
  try {
    if (typeof s !== 'string' || !s.startsWith('bls12381g1:')) return null;
    const b = base58.decode(s.slice('bls12381g1:'.length));
    return b.length === 48 ? decodeG1(b) : null;
  } catch {
    return null;
  }
}

/** Q for one identity under (MPK, gate): the same mapping as packages/seal nearHashToG1. */
export function nearHashPoint(mpkG2Bytes, gateAccountId, identity) {
  if (!isAccountId(gateAccountId)) throw new Error(`not a NEAR account id: ${gateAccountId}`);
  const appId = sha3_256(utf8ToBytes(`${NEAR_APP_ID_PREFIX}${gateAccountId},${identity}`));
  return bls12_381.G1.hashToCurve(concatBytes(mpkG2Bytes, appId), { DST: NEAR_CKD_DST });
}

/** A uniformly random non-zero scalar (48 random bytes reduced mod r: bias < 2^-128). */
export function randomScalar() {
  for (;;) {
    const s = Fr.create(bytesToNumberBE(randomBytes(48)));
    if (s !== 0n) return s;
  }
}
export function scalarToBytes(s) {
  return numberToBytesBE(s, 32);
}
export function scalarFromBytes(b) {
  if (!(b instanceof Uint8Array) || b.length !== 32) throw new Error('scalar must be 32 bytes');
  const s = bytesToNumberBE(b);
  if (s === 0n || s >= Fr.ORDER) throw new Error('scalar out of range');
  return s;
}

/** MPK = msk·G2, 96-byte compressed. */
export function mpkFromMsk(msk) {
  return G2.BASE.multiply(msk).toBytes(true);
}

/** The MPC network's answer, emulated with a local msk: EC-ElGamal of d = msk·Q to pk1 (near/mpc CKD). */
export function ckdRespond({ msk, mpk, gateAccountId, identity, pk1 }) {
  const y = randomScalar();
  const Q = nearHashPoint(mpk, gateAccountId, identity);
  return { big_y: g1String(G1.BASE.multiply(y)), big_c: g1String(Q.multiply(msk).add(pk1.multiply(y))) };
}
