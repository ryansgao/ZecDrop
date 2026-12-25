// First-party sign-in session (BACKLOG B2). X never skips its consent screen for a returning user (X staff,
// 2026-04-20; docs/research/x-signin-2026-12.md §2), so after one successful X sign-in the attestor remembers
// "this browser proved X id N" in its own cookie, and later claims on the same browser get attestations with no trip
// to X. What it proves is exactly that: this browser completed X sign-in as N within the session's lifetime — the same
// trust model as any website's login session.
// Ending sessions: signing out from any browser ends EVERY session of that X id issued before it (a per-id cutoff,
// persisted with the attestor key), so a copied cookie stops working once the owner signs out anywhere. A cookie is
// stateless otherwise. Rotating the attestor key ends every session of everyone.
//
// Cookie value: base64url(payload) "." base64url(HMAC-SHA256(key, "zecdrop-session-v1\0" || payload)), payload =
// JSON { v: 1, x: "<account id: numeric X id, or d<Discord id>>", u: "<handle or empty>", iat, exp [, sc: "sender"] } (unix milliseconds). The HMAC key
// is derived from the attestor's signing seed, so there is no second secret to keep. Integrity only: nothing in it is
// secret.
// Two kinds. A full session (the claim page's X sign-in; no `sc`) lasts 30 days and gets attestations, so it opens any
// card sealed to that id on this browser, the sender's reclaim copies included. A sender session (`sc: "sender"`, the
// send page's sign-in, BACKLOG A2) lasts SENDER_SESSION_TTL_SEC and only signs sender proofs: /session/attest refuses
// it, so signing in to send on a shared or borrowed device leaves nothing there that can open a card.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { isAccountId, isHandle, platformOf } from './identity.js';

export const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
export const SENDER_SESSION_TTL_SEC = 60 * 60; // 1 hour: long enough to make a few cards, short on a shared device
const TAG = utf8ToBytes('zecdrop-session-v1\0');
const MAX_COOKIE = 512;

// Key tag v2 since the G2 review: until then the light-wallet route forwarded these cookies to a third-party server,
// so every session issued under the v1 key is treated as seen there and refused (one new X sign-in each).
export const sessionKeyFrom = (signingSeed) => sha256(concatBytes(utf8ToBytes('zecdrop-session-key-v2\0'), signingSeed));
/** The handle as `xId`'s platform writes them, or '' (display only). */
export const cleanHandle = (h, xId = '') => (isHandle(platformOf(xId), h) ? h : '');

const mac = (key, payloadB64) => Buffer.from(hmac(sha256, key, concatBytes(TAG, utf8ToBytes(payloadB64)))).toString('base64url');

export function mintSession(key, { xId, handle = '', nowMs, ttlSec = SESSION_TTL_SEC, senderOnly = false }) {
  if (!isAccountId(xId)) throw new Error('bad x id');
  const p = { v: 1, x: xId, u: cleanHandle(handle, xId), iat: nowMs, exp: nowMs + ttlSec * 1000, ...(senderOnly ? { sc: 'sender' } : {}) };
  const payload = Buffer.from(JSON.stringify(p)).toString('base64url');
  return `${payload}.${mac(key, payload)}`;
}

/** The session in a cookie value ({ xId, handle, iat, exp, senderOnly }), or null if it is missing, malformed, forged,
 *  expired, of an unknown kind, or issued at or before `cutoffMs(xId)` (the id's last sign-out). */
export function readSession(key, value, nowMs, cutoffMs = () => 0) {
  if (typeof value !== 'string' || value.length > MAX_COOKIE) return null;
  const dot = value.indexOf('.');
  if (dot <= 0 || dot !== value.lastIndexOf('.')) return null;
  const payload = value.slice(0, dot);
  const got = Buffer.from(value.slice(dot + 1));
  const want = Buffer.from(mac(key, payload));
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let s;
  try {
    s = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (s?.v !== 1 || !isAccountId(s.x) || !Number.isSafeInteger(s.exp) || !Number.isSafeInteger(s.iat)) return null;
  if (s.sc !== undefined && s.sc !== 'sender') return null;
  if (s.exp <= nowMs || s.iat > nowMs + 60_000 || s.iat <= cutoffMs(s.x)) return null;
  return { xId: s.x, handle: cleanHandle(s.u, s.x), iat: s.iat, exp: s.exp, senderOnly: s.sc === 'sender' };
}

/**
 * Per-X-id sign-out cutoffs (unix ms): a session issued at or before its id's cutoff is dead. In memory, and written to
 * `path` (atomically, next to the attestor key) when given, so a restart does not revive ended sessions. Entries older
 * than the session lifetime can never matter again and are dropped on write.
 */
export class SessionCutoffs {
  constructor({ path = null, ttlSec = SESSION_TTL_SEC, now = () => Date.now() } = {}) {
    Object.assign(this, { path, ttlMs: ttlSec * 1000, now, map: new Map() });
    if (path && existsSync(path)) {
      const o = JSON.parse(readFileSync(path, 'utf8'));
      for (const [id, t] of Object.entries(o.cutoffs || {})) if (isAccountId(id) && Number.isSafeInteger(t)) this.map.set(id, t);
    }
  }
  get(xId) {
    return this.map.get(xId) ?? 0;
  }
  bump(xId) {
    const t = this.now();
    this.map.set(xId, Math.max(t, this.get(xId)));
    for (const [id, c] of this.map) if (c < t - this.ttlMs) this.map.delete(id);
    if (this.path) {
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ cutoffs: Object.fromEntries(this.map) }) + '\n', { mode: 0o600 });
      renameSync(tmp, this.path);
    }
  }
}
