// X OAuth 2.0 Authorization Code flow with PKCE (S256), scopes "users.read tweet.read".
// Endpoints checked 2026-12-04 against docs.x.com (fundamentals/authentication/oauth-2-0/authorization-code):
//   authorize: https://x.com/i/oauth2/authorize   token: https://api.x.com/2/oauth2/token
//   Public clients send client_id in the body; confidential clients add HTTP Basic client_id:client_secret.
//   Authorization codes live ~30 s; access tokens 2 h (no offline.access requested, so no refresh token).
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { HttpError } from './http.js';
import { X_API_BASE } from './x-identity.js';

export const AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize';
export const SCOPES = 'users.read tweet.read';

const b64url = (b) => Buffer.from(b).toString('base64url');

export function newPkce() {
  const verifier = b64url(randomBytes(32)); // 43 chars, within RFC 7636's 43..128
  return { verifier, challenge: b64url(sha256(utf8ToBytes(verifier))) };
}

export function buildAuthorizeUrl({ clientId, redirectUri, state, challenge, authorizeUrl = AUTHORIZE_URL, scope = SCOPES }) {
  const u = new URL(authorizeUrl);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', scope);
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

/**
 * One-time `state` -> pending sign-in, with TTL. In-memory (single process).
 * Bounded per address as well as in all: starting a sign-in costs nothing (no X call), so without the per-address
 * bound a few addresses could hold every slot and turn everyone else's sign-in into 503 busy. An address at its bound
 * loses its own oldest pending sign-in, never someone else's. Expired entries are dropped on every put, so only live
 * sign-ins count. The bound is 100: the attestor's per-address minute is sized for a room behind one NAT (~60 people
 * signing in within a minute, server.js DEFAULTS.perIp), and an IPv6 /64 is one address here (http.js rateKey), so a
 * whole room fits; filling the 10,000 still takes 100 addresses (5 before the per-address bound).
 * A sign-in pushed out this way is remembered (state -> where it came from, at most `max`, same TTL), so its return
 * from X says what happened (`evicted`) instead of "took more than 10 minutes".
 */
export class PendingStore {
  constructor({ ttlMs = 10 * 60 * 1000, max = 10_000, perKey = 100, now = () => Date.now() } = {}) {
    Object.assign(this, { ttlMs, max, perKey, now, map: new Map(), byKey: new Map(), pushedOut: new Map() });
  }
  #drop(state) {
    const v = this.map.get(state);
    if (!v) return;
    this.map.delete(state);
    const list = this.byKey.get(v.key);
    if (!list) return;
    const i = list.indexOf(state);
    if (i >= 0) list.splice(i, 1);
    if (!list.length) this.byKey.delete(v.key);
  }
  /** `key`: who started it (the client address); entries without one share a single bucket. */
  put(value, key = '') {
    const t = this.now();
    // Insertion order is age order, so the expired ones are at the front.
    for (const [k, v] of this.map) {
      if (t - v.at <= this.ttlMs) break;
      this.#drop(k);
    }
    for (const [k, v] of this.pushedOut) {
      if (t - v.at <= this.ttlMs) break;
      this.pushedOut.delete(k);
    }
    const mine = this.byKey.get(key);
    if (mine && mine.length >= this.perKey) {
      const oldest = mine[0];
      const { returnTo, at } = this.map.get(oldest);
      this.#drop(oldest);
      this.pushedOut.set(oldest, { returnTo, at });
      if (this.pushedOut.size > this.max) this.pushedOut.delete(this.pushedOut.keys().next().value);
    }
    if (this.map.size >= this.max) throw new HttpError(503, 'busy'); // too many sign-ins in flight
    const state = b64url(randomBytes(32));
    this.map.set(state, { ...value, at: t, key });
    this.byKey.set(key, [...(this.byKey.get(key) ?? []), state]);
    return state;
  }
  /** A live sign-in pushed out by newer ones from the same address: `{ returnTo }` once, else null. */
  evicted(state) {
    const v = typeof state === 'string' ? this.pushedOut.get(state) : undefined;
    if (!v) return null;
    this.pushedOut.delete(state);
    return this.now() - v.at <= this.ttlMs ? v : null;
  }
  /** Read without consuming (used only to find where to send a browser back with an error). */
  peek(state) {
    const v = this.map.get(state);
    return v && this.now() - v.at <= this.ttlMs ? v : null;
  }
  /** Single use: the entry is deleted whether or not it is still fresh. */
  take(state) {
    if (typeof state !== 'string') return null;
    const v = this.map.get(state);
    if (!v) return null;
    this.#drop(state);
    return this.now() - v.at > this.ttlMs ? null : v;
  }
}

function clientAuth({ clientId, clientSecret }) {
  return clientSecret ? { authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64') } : {};
}

export async function exchangeCode({ code, verifier, clientId, clientSecret, redirectUri, fetch = globalThis.fetch, base = X_API_BASE, tokenUrl = `${base}/2/oauth2/token`, headers = {} }) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    client_id: clientId,
  });
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded', ...clientAuth({ clientId, clientSecret }) },
    body,
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`token exchange failed: ${res.status}`);
  const j = await res.json();
  if (typeof j.access_token !== 'string') throw new Error('token exchange: no access_token');
  return j.access_token;
}

/** Best effort: the attestor only needs the token for one /2/users/me call. */
export async function revokeToken({ token, clientId, clientSecret, fetch = globalThis.fetch, base = X_API_BASE }) {
  try {
    await fetch(`${base}/2/oauth2/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...clientAuth({ clientId, clientSecret }) },
      body: new URLSearchParams({ token, token_type_hint: 'access_token', client_id: clientId }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    /* ignore */
  }
}
