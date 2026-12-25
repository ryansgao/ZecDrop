// Sender proof (FORMAT-v1 section 2, key p; BACKLOG A2): "whoever made this card was signed in with X as id N, handle H"
// (or with Discord: x_id is then `d<id>`, src/identity.js).
//   msg = utf8("zecdrop-sender-v1:<mode>") || 0x00 || utf8(x_id) || 0x00 || utf8(handle) || 0x00 || u64_be(iat) || card_hash[32]
// card_hash = SHA-256 of the link's keys without p (packages/seal senderProofDigest), computed by the sender's page: the
// attestor never sees the envelopes. It signs only its own session's id and handle, so a proof can name no one else.
// The tag differs from the release attestation's ("zcard-attest-v1:") at its second byte, so neither signature can
// stand for the other. Must produce exactly packages/seal senderProofMessage (test/sender.test.mjs pins the vector).
import { ed25519 } from '@noble/curves/ed25519.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { attestationTag } from './attestation.js';
import { isAccountId, isHandle, platformOf } from './identity.js';

export function senderProofMessage(xId, handle, iat, cardHash, mode) {
  attestationTag(mode); // mode must be mock or real
  if (!isAccountId(xId)) throw new Error('bad x id');
  if (!isHandle(platformOf(xId), handle)) throw new Error('bad handle');
  if (!Number.isSafeInteger(iat) || iat < 0) throw new Error('iat must be unix seconds');
  if (!(cardHash instanceof Uint8Array) || cardHash.length !== 32) throw new Error('card_hash must be 32 bytes');
  const t = new Uint8Array(8);
  new DataView(t.buffer).setBigUint64(0, BigInt(iat), false);
  const nul = new Uint8Array(1);
  return concatBytes(utf8ToBytes(`zecdrop-sender-v1:${mode}`), nul, utf8ToBytes(xId), nul, utf8ToBytes(handle), nul, t, cardHash);
}

export function signSenderProof(secretKey, xId, handle, iat, cardHash, mode) {
  return ed25519.sign(senderProofMessage(xId, handle, iat, cardHash, mode), secretKey);
}
