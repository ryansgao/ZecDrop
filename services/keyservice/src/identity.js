// FORMAT-v1 section 3: identity string.
//   identity = "zcard:v1:<n>:x:" + hex(SHA-256(utf8(<numeric X id>) || salt))
// The key service never learns the X id: it only checks that the identity string is well formed.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export const NETWORKS = Object.freeze(['m', 't', 'r']);
export const SALT_LEN = 16;
export const IDENTITY_RE = /^zcard:v1:[mtr]:[xd]:[0-9a-f]{64}$/;
export const X_ID_RE = /^[1-9][0-9]{0,19}$/;
export const U64_MAX = 2n ** 64n - 1n;

export function isIdentity(s) {
  return typeof s === 'string' && IDENTITY_RE.test(s);
}

/** Canonical numeric X id: positive decimal, no leading zeros, at most 2^64-1 (packages/seal canonicalXId). */
export function isXId(s) {
  return typeof s === 'string' && X_ID_RE.test(s) && BigInt(s) <= U64_MAX;
}

/** Compute the identity string from a numeric X id (decimal string), a 16-byte salt and a network letter. */
export function computeIdentity(xId, salt, network) {
  if (!isXId(xId)) throw new Error('x_id must be a decimal string below 2^64');
  if (!(salt instanceof Uint8Array) || salt.length !== SALT_LEN) throw new Error('salt must be 16 bytes');
  if (!NETWORKS.includes(network)) throw new Error('network must be m, t or r');
  return `zcard:v1:${network}:x:` + bytesToHex(sha256(concatBytes(utf8ToBytes(xId), salt)));
}
