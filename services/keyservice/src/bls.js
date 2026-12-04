// FORMAT-v1 sections 3-4: the key service's BLS12-381 math, all through @noble/curves (no hand-rolled curve code).
//   Q   = H_G1(identity)  RFC 9380 hash_to_curve, G1, DST below
//   MPK = msk·G2          served as hex of the 96-byte compressed G2 point
//   d   = msk·Q           released as the 48-byte compressed G1 point (sealed to app_pk, see release.js)
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { isIdentity } from './identity.js';

export const H2C_DST = 'ZCARD-V1-BLS12381G1_XMD:SHA-256_SSWU_RO_';
const Fr = bls12_381.fields.Fr;
const G1 = bls12_381.G1;
const G2 = bls12_381.G2;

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

/** Q = H_G1(identity). */
export function identityPoint(identity) {
  if (!isIdentity(identity)) throw new Error('malformed identity');
  return G1.hashToCurve(utf8ToBytes(identity), { DST: H2C_DST });
}

/** MPK = msk·G2, compressed (96 bytes). */
export function mpkFromMsk(msk) {
  return G2.Point.BASE.multiply(msk).toBytes(true);
}

/** d = msk·Q, compressed (48 bytes). */
export function deriveD(msk, identity) {
  return identityPoint(identity).multiply(msk).toBytes(true);
}

export { bls12_381 };
