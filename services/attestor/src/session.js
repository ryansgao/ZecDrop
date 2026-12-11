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
// JSON { v: 1, x: "<numeric id>", u: "<handle or empty>", iat, exp } (unix milliseconds). The HMAC key is derived from
// the attestor's signing seed, so there is no second secret to keep. Integrity only: nothing in it is secret.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { isXId } from './identity.js';

export const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const TAG = utf8ToBytes('zecdrop-session-v1\0');
const MAX_COOKIE = 512;
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

export const sessionKeyFrom = (signingSeed) => sha256(concatBytes(utf8ToBytes('zecdrop-session-key-v1\0'), signingSeed));
export const cleanHandle = (h) => (typeof h === 'string' && HANDLE_RE.test(h) ? h : '');

const mac = (key, payloadB64) => Buffer.from(hmac(sha256, key, concatBytes(TAG, utf8ToBytes(payloadB64)))).toString('base64url');

export function mintSession(key, { xId, handle = '', nowMs, ttlSec = SESSION_TTL_SEC }) {
  if (!isXId(xId)) throw new Error('bad x id');
  const payload = Buffer.from(JSON.stringify({ v: 1, x: xId, u: cleanHandle(handle), iat: nowMs, exp: nowMs + ttlSec * 1000 })).toString('base64url');
  return `${payload}.${mac(key, payload)}`;
}

/** The session in a cookie value, or null if it is missing, malformed, forged, expired, or issued at or before
 *  `cutoffMs(xId)` (the id's last sign-out). */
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
  if (s?.v !== 1 || !isXId(s.x) || !Number.isSafeInteger(s.exp) || !Number.isSafeInteger(s.iat)) return null;
  if (s.exp <= nowMs || s.iat > nowMs + 60_000 || s.iat <= cutoffMs(s.x)) return null;
  return { xId: s.x, handle: cleanHandle(s.u), iat: s.iat, exp: s.exp };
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
      for (const [id, t] of Object.entries(o.cutoffs || {})) if (isXId(id) && Number.isSafeInteger(t)) this.map.set(id, t);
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
