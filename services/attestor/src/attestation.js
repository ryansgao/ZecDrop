// FORMAT-v1 section 4/5: attestation = Ed25519(attestor_sk, tag || utf8(identity) || app_pk || u64_be(expiry)),
//   tag = utf8("zcard-attest-v1:<mode>") || 0x00, mode = "mock" | "real".
//   app_pk = 32-byte X25519 key for network r; 144-byte NEAR CKD key (pk1 || pk2) for networks t and m.
// The tag keeps a mock-mode signature (anyone can claim any id with a "mock:<id>" token) from ever passing a
// real-mode verifier, even if the same signing key were reused. Must produce exactly the bytes the verifiers check:
// services/keyservice/src/attestation.js (r), contracts/gate attestation_message and packages/seal
// nearAttestationMessage (t, m).
import { ed25519 } from '@noble/curves/ed25519.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { appPkLength } from './appkey.js';
import { isIdentity } from './identity.js';

export const ATTEST_MODES = Object.freeze(['mock', 'real']);

export function attestationTag(mode) {
  if (!ATTEST_MODES.includes(mode)) throw new Error('attestation mode must be mock or real');
  return utf8ToBytes(`zcard-attest-v1:${mode}\0`);
}

export function attestationMessage(identity, appPk, expiry, mode) {
  const tag = attestationTag(mode);
  if (!isIdentity(identity)) throw new Error('malformed identity');
  // The network letter inside the identity fixes the app_pk length, so a key for one path is never signed for another.
  const need = appPkLength(identity.split(':')[2]);
  if (!(appPk instanceof Uint8Array) || appPk.length !== need) throw new Error(`app_pk must be ${need} bytes`);
  if (!Number.isSafeInteger(expiry) || expiry < 0) throw new Error('expiry must be unix seconds');
  const e = new Uint8Array(8);
  new DataView(e.buffer).setBigUint64(0, BigInt(expiry), false);
  return concatBytes(tag, utf8ToBytes(identity), appPk, e);
}

export function signAttestation(secretKey, identity, appPk, expiry, mode) {
  return ed25519.sign(attestationMessage(identity, appPk, expiry, mode), secretKey);
}
