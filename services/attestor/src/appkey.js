// FORMAT-v1 section 4: the claim page's one-time app key, whose bytes fill the attestation's app_pk slot.
//   network r (regtest, mock key service /release):  32-byte X25519 public key
//   network t / m (NEAR CKD through the gate):        144 bytes = pk1 (a·G1, 48 B compressed) || pk2 (a·G2, 96 B compressed)
// The gate contract checks only the length; the MPC signer parses the points. A malformed or inconsistent key would
// waste the relayer's gas or yield a CKD answer the page cannot unmask, so the attestor refuses it before signing.
// All curve and pairing code is @noble/curves (packages/seal ckdAppKey makes these keys with the same library).
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { equalBytes } from '@noble/curves/utils.js';

export const APP_PK_LEN = Object.freeze({ r: 32, t: 144, m: 144 });
export const CKD_PK1_LEN = 48;
export const CKD_PK2_LEN = 96;

const G1 = bls12_381.G1.Point;
const G2 = bls12_381.G2.Point;
const Fp12 = bls12_381.fields.Fp12;

/** The app_pk length for a network letter (throws on anything but m, t, r). */
export function appPkLength(network) {
  const n = Object.hasOwn(APP_PK_LEN, network) ? APP_PK_LEN[network] : undefined;
  if (!n) throw new Error('network must be m, t or r');
  return n;
}

/** Decode a compressed point; null unless it is on the curve, in the prime-order subgroup, not the identity, and the
 *  bytes are its canonical encoding (re-encoding gives the same bytes, so no reduced or flag-variant x slips through). */
function point(P, bytes) {
  try {
    const p = P.fromBytes(bytes);
    p.assertValidity(); // on curve + prime-order subgroup
    if (p.is0() || !equalBytes(p.toBytes(true), bytes)) return null;
    return p;
  } catch {
    return null;
  }
}

/**
 * True iff `bytes` is a NEAR CKD app key: pk1 a valid non-identity G1 point, pk2 a valid non-identity G2 point, and
 * both carry the same scalar: e(pk1, G2) == e(G1, pk2). Never throws.
 */
export function isCkdAppKey(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== CKD_PK1_LEN + CKD_PK2_LEN) return false;
  const pk1 = point(G1, bytes.subarray(0, CKD_PK1_LEN));
  const pk2 = point(G2, bytes.subarray(CKD_PK1_LEN));
  if (!pk1 || !pk2) return false;
  return Fp12.eql(bls12_381.pairing(pk1, G2.BASE), bls12_381.pairing(G1.BASE, pk2));
}

/** True iff `bytes` is an acceptable app_pk for `network`: 32 bytes for r, a valid 144-byte CKD key for t and m. */
export function isAppPkFor(network, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== appPkLength(network)) return false;
  return network === 'r' ? true : isCkdAppKey(bytes);
}
