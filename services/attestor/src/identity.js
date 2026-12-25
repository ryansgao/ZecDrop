// FORMAT-v1 section 3: identity string.
//   identity = "zcard:v1:<n>:<x|d>:" + hex(SHA-256(utf8(<numeric id>) || salt))        x = X, d = Discord (rev 10)
// Account id: how an account travels through this service (sessions, limits, kept cards, proofs, requests). A bare number
// is an X account; `d<number>` a Discord one. Both platforms number accounts with 64-bit integers, so the letter is what
// keeps X account N and Discord account N apart everywhere.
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

/** Canonical account id: an X id, or `d` + a Discord user id (packages/seal canonicalAccountId). */
export const isAccountId = (s) => isXId(s) || isDiscordId(s);
export const isDiscordId = (s) => typeof s === 'string' && s.startsWith('d') && isXId(s.slice(1));
/** 'x' or 'd' for a checked account id. */
export const platformOf = (id) => (id.startsWith('d') ? 'd' : 'x');

/** An X handle; a Discord username. Display only, never a key. */
const HANDLE_RES = { x: /^[A-Za-z0-9_]{1,15}$/, d: /^[a-z0-9._]{2,32}$/ };
export const isHandle = (platform, h) => typeof h === 'string' && HANDLE_RES[platform].test(h);

/** Compute the identity string from an account id (above), a 16-byte salt and a network letter. */
export function computeIdentity(xId, salt, network) {
  if (!isAccountId(xId)) throw new Error('x_id must be a decimal string below 2^64, or d and one');
  if (!(salt instanceof Uint8Array) || salt.length !== SALT_LEN) throw new Error('salt must be 16 bytes');
  if (!NETWORKS.includes(network)) throw new Error('network must be m, t or r');
  const platform = platformOf(xId);
  return `zcard:v1:${network}:${platform}:` + bytesToHex(sha256(concatBytes(utf8ToBytes(platform === 'd' ? xId.slice(1) : xId), salt)));
}
