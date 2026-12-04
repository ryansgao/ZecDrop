// FORMAT-v1 section 4: attestation = Ed25519 signature (attestor key) over a mode tag, identity, app_pk and expiry.
// Byte encoding (the attestor's src/attestation.js produces the same bytes):
//   msg = utf8("zcard-attest-v1:<mode>") || 0x00 || utf8(identity) || app_pk[32] || u64_be(expiry)
//   mode = "mock" | "real", expiry = unix seconds
// identity is fixed-length ASCII ("zcard:v1:<n>:x:" + 64 hex) and the tag is NUL-terminated, so the concatenation is
// unambiguous. The key service is configured with ONE mode and accepts only that mode's tag: a mock attestation
// (any id, "mock:<id>" token) never releases d from a real-mode key service.
import { ed25519 } from '@noble/curves/ed25519.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { isIdentity } from './identity.js';

export const ATTEST_MODES = Object.freeze(['mock', 'real']);

export function attestationTag(mode) {
  if (!ATTEST_MODES.includes(mode)) throw new Error('attestation mode must be mock or real');
  return utf8ToBytes(`zcard-attest-v1:${mode}\0`);
}

export function attestationMessage(identity, appPk, expiry, mode) {
  const tag = attestationTag(mode);
  if (!isIdentity(identity)) throw new Error('malformed identity');
  if (!(appPk instanceof Uint8Array) || appPk.length !== 32) throw new Error('app_pk must be 32 bytes');
  if (!Number.isSafeInteger(expiry) || expiry < 0) throw new Error('expiry must be unix seconds');
  const e = new Uint8Array(8);
  new DataView(e.buffer).setBigUint64(0, BigInt(expiry), false);
  return concatBytes(tag, utf8ToBytes(identity), appPk, e);
}

/** Strict RFC 8032 verification (zip215: false rejects non-canonical encodings). Never throws. */
export function verifyAttestation({ identity, appPk, expiry, signature, attestorPublicKey, mode }) {
  try {
    if (signature.length !== 64) return false;
    return ed25519.verify(signature, attestationMessage(identity, appPk, expiry, mode), attestorPublicKey, { zip215: false });
  } catch {
    return false;
  }
}
