/**
 * Sender proof (FORMAT-v1 section 2, key `p`, rev 4): the attestor's Ed25519 signature that whoever made this link was
 * signed in with X as the account in `p`, under the handle in `from`, and that the link's every other key is as made.
 *
 *   p      = <sender account id> "." <sign-in time, unix seconds> "." base64url(signature[64])
 *   digest = SHA-256(utf8(sealedLinkFields(link)))       # v, n, i, h, r, s, a, from in the fixed order, without p
 *   msg    = utf8("zecdrop-sender-v1:<mode>") || 0x00 || utf8(x_id) || 0x00 || utf8(handle) || 0x00
 *            || u64_be(iat) || digest[32]
 *
 * `handle` is the link's `from`, which must be an X handle ([A-Za-z0-9_]{1,15}); `iat` is when X confirmed the id and
 * handle (the attestor's sign-in session). The attestor signs only its own session's id and handle, over a digest the
 * page sends, so a proof cannot name another account, and moving it to another card or editing any key breaks it.
 * The tag differs from the release attestation's (`zcard-attest-v1:`) from its first bytes, so neither signature can
 * stand for the other. Verification is RFC 8032 strict (@noble/curves, zip215 off), like the gate and the relayer.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { SealError } from './errors.ts';
import { asBytes, b64uDecode, b64uEncode } from './bytes.ts';
import { SENDER_PROOF_RE, sealedLinkFields, type SealedLink, type SealedLinkInput } from './link.ts';
import { canonicalAccountId, type Platform } from './network.ts';
import type { AttestMode } from './near.ts';

/** An X handle as the attestor keeps it (services/attestor session.js cleanHandle). */
export const X_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
/** A Discord username, the same way (rev 10: a Discord card's sender signed in with Discord; `x_id` is then `d<id>`). */
export const DISCORD_HANDLE_RE = /^[a-z0-9._]{2,32}$/;
const handleOk = (platform: Platform, h: unknown): h is string => typeof h === 'string' && (platform === 'd' ? DISCORD_HANDLE_RE : X_HANDLE_RE).test(h);
const platformOf = (id: string): Platform => (id.startsWith('d') ? 'd' : 'x');

export interface SenderProof {
  xId: string;
  handle: string;
  /** When X confirmed this id and handle, unix seconds. */
  iat: number;
}

/** SHA-256 of the link's keys without `p` (what the sender's page sends the attestor as `card_hash`). */
export function senderProofDigest(link: Omit<SealedLinkInput, 'origin'> | SealedLink): Uint8Array {
  return sha256(utf8ToBytes(sealedLinkFields(link)));
}

export function senderProofMessage(x: { xId: string; handle: string; iat: number; digest: Uint8Array | string; mode: AttestMode }): Uint8Array {
  if (x.mode !== 'mock' && x.mode !== 'real') throw new SealError('bad-input', 'attestation mode must be mock or real');
  const id = canonicalAccountId(x.xId);
  if (!handleOk(platformOf(id), x.handle)) throw new SealError('bad-input', 'handle must be a handle of that platform');
  if (!Number.isSafeInteger(x.iat) || x.iat < 0) throw new SealError('bad-input', 'iat must be unix seconds');
  const digest = asBytes(x.digest, 32, 'digest');
  const t = new Uint8Array(8);
  new DataView(t.buffer).setBigUint64(0, BigInt(x.iat), false);
  const nul = new Uint8Array(1);
  return concatBytes(utf8ToBytes(`zecdrop-sender-v1:${x.mode}`), nul, utf8ToBytes(id), nul, utf8ToBytes(x.handle), nul, t, digest);
}

/** The `p` value from the attestor's answer. */
export function senderProofParam(xId: string, iat: number, signature: Uint8Array | string): string {
  const p = `${canonicalAccountId(xId)}.${iat}.${b64uEncode(asBytes(signature, 64, 'signature'))}`;
  if (!SENDER_PROOF_RE.test(p)) throw new SealError('bad-input', 'iat must be unix seconds');
  return p;
}

/**
 * Checks a parsed link's `p` against the attestor key the gate holds. Returns who sent it, or null for anything else:
 * no `p`, a malformed one, no handle in `from`, a wrong key or mode, or any key of the link changed. Never throws on
 * link content, so a bad proof can only make the sender "not checked", never make the card unopenable.
 */
export function verifySenderProof(link: SealedLink, attestorPublicKey: Uint8Array | string, mode: AttestMode): SenderProof | null {
  try {
    const m = typeof link.proof === 'string' ? SENDER_PROOF_RE.exec(link.proof) : null;
    const platform = link.platform ?? 'x';
    if (!m || !handleOk(platform, link.from)) return null;
    const xId = canonicalAccountId(m[1]);
    if (platformOf(xId) !== platform) return null; // an X sign-in never vouches for a Discord card, nor the other way
    const iat = Number(m[2]);
    if (!Number.isSafeInteger(iat)) return null;
    const sig = b64uDecode(m[3], 'p signature');
    if (sig.length !== 64 || b64uEncode(sig) !== m[3]) return null;
    const msg = senderProofMessage({ xId, handle: link.from, iat, digest: senderProofDigest(link), mode });
    return ed25519.verify(sig, msg, asBytes(attestorPublicKey, 32, 'attestor key'), { zip215: false }) ? { xId, handle: link.from, iat } : null;
  } catch {
    return null;
  }
}
