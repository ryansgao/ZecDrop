// First-party sign-in session (BACKLOG B2). X never skips its consent screen for a returning user (X staff,
// 2026-04-20; docs/research/x-signin-2026-12.md §2), so after one successful X sign-in the attestor remembers
// "this browser proved X id N" in its own cookie, and later claims on the same browser get attestations with no trip
// to X. What it proves is exactly that: this browser completed X sign-in as N within the session's lifetime — the same
// trust model as any website's login session. Sign-out clears it; rotating the attestor key ends every session.
//
// Cookie value: base64url(payload) "." base64url(HMAC-SHA256(key, "zecdrop-session-v1\0" || payload)), payload =
// JSON { v: 1, x: "<numeric id>", u: "<handle or empty>", iat, exp } (seconds). The HMAC key is derived from the
// attestor's signing seed, so there is no second secret to keep. Integrity only: nothing in it is secret.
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

export function mintSession(key, { xId, handle = '', nowSec, ttlSec = SESSION_TTL_SEC }) {
  if (!isXId(xId)) throw new Error('bad x id');
  const payload = Buffer.from(JSON.stringify({ v: 1, x: xId, u: cleanHandle(handle), iat: nowSec, exp: nowSec + ttlSec })).toString('base64url');
  return `${payload}.${mac(key, payload)}`;
}

/** The session in a cookie value, or null if it is missing, malformed, forged or expired. */
export function readSession(key, value, nowSec) {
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
  if (s.exp <= nowSec || s.iat > nowSec + 60) return null;
  return { xId: s.x, handle: cleanHandle(s.u), iat: s.iat, exp: s.exp };
}
