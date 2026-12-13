// OAuth 2.0 user-context tokens for the bot account (@zecdrop), with refresh.
//
// X (docs.x.com fundamentals/authentication/oauth-2-0/authorization-code, checked 2026-12-13):
//   authorize https://x.com/i/oauth2/authorize, token POST https://api.x.com/2/oauth2/token (form-encoded).
//   Access tokens last 2 h; a refresh token is issued only with the `offline.access` scope.
//   Refresh: grant_type=refresh_token, refresh_token, client_id (public clients put client_id in the body;
//   confidential clients add HTTP Basic client_id:client_secret).
//   The page does not say whether refresh tokens rotate. Treat them as single-use: every refresh response's
//   refresh_token replaces the stored one, written to disk before the new access token is used, so a crash can never
//   leave only a spent refresh token on disk. If X returns none, the old one is kept.
//
// The secrets file (BOT_X_TOKENS_PATH) is separate from the state file, mode 0600, written atomically (tmp + rename
// in the same directory). Tokens live only in private fields; errors and logs carry HTTP statuses, never token text
// or X's response bodies.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize';
export const X_API_BASE = 'https://api.x.com';
// tweet.write: the reply. users.read + tweet.read: mentions and lookups. offline.access: the refresh token.
export const BOT_SCOPES = 'tweet.read tweet.write users.read offline.access';
const REFRESH_EARLY_MS = 5 * 60 * 1000;

export function readTokenFile(path) {
  if (!existsSync(path)) return null;
  const j = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof j?.refresh_token !== 'string' || !j.refresh_token) return null;
  return j;
}

export function writeTokenFile(path, tokens) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(tokens) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

function clientAuthHeader(clientId, clientSecret) {
  return clientSecret ? { authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64') } : {};
}

/** POST /2/oauth2/token. Returns X's JSON; throws with the status only. */
export async function tokenRequest({ params, clientId, clientSecret, fetch = globalThis.fetch, base = X_API_BASE, timeoutMs = 10_000 }) {
  const res = await fetch(`${base}/2/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...clientAuthHeader(clientId, clientSecret) },
    body: new URLSearchParams({ ...params, client_id: clientId }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let j = null;
  try {
    j = await res.json();
  } catch {
    /* non-JSON */
  }
  if (!res.ok) throw new Error(`oauth token: HTTP ${res.status}`);
  if (typeof j?.access_token !== 'string' || !j.access_token) throw new Error('oauth token: no access_token');
  return j;
}

/** What gets stored: the tokens and when the access token runs out. Nothing else from X's response. */
export function tokensFromResponse(j, now, previousRefresh = null) {
  const ttl = Number.isFinite(j.expires_in) && j.expires_in > 0 ? j.expires_in : 7200;
  return {
    access_token: j.access_token,
    refresh_token: typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : previousRefresh,
    expires_at: now + ttl * 1000,
    scope: typeof j.scope === 'string' ? j.scope : undefined,
  };
}

/**
 * Hands out a valid access token, refreshing (and persisting the rotated refresh token) when it is within 5 minutes of
 * expiry or after X answers 401. One refresh at a time.
 * Interface used by RealXClient: token() -> Promise<string>, invalidate() -> Promise<void>.
 */
export class RefreshingAuth {
  #tokens;
  #secret;
  #inflight = null;
  constructor({ path, clientId, clientSecret = '', fetch = globalThis.fetch, base = X_API_BASE, now = () => Date.now() }) {
    if (!clientId) throw new Error('BOT_X_CLIENT_ID is required for token refresh');
    const t = readTokenFile(path);
    if (!t) throw new Error(`no bot tokens at ${path}: run bin/authorize.mjs once, signed in as the bot account`);
    this.#tokens = t;
    this.#secret = clientSecret;
    Object.assign(this, { path, clientId, fetch, base, now });
  }

  toJSON() {
    return { path: this.path, clientId: this.clientId };
  }

  async token() {
    const t = this.#tokens;
    if (t.access_token && Number(t.expires_at) - REFRESH_EARLY_MS > this.now()) return t.access_token;
    await this.#refresh();
    return this.#tokens.access_token;
  }

  /** Called after a 401: the next token() refreshes. */
  async invalidate() {
    this.#tokens = { ...this.#tokens, access_token: null, expires_at: 0 };
  }

  #refresh() {
    if (!this.#inflight) {
      this.#inflight = (async () => {
        const j = await tokenRequest({
          params: { grant_type: 'refresh_token', refresh_token: this.#tokens.refresh_token },
          clientId: this.clientId,
          clientSecret: this.#secret,
          fetch: this.fetch,
          base: this.base,
        });
        const next = { ...this.#tokens, ...tokensFromResponse(j, this.now(), this.#tokens.refresh_token) };
        // Memory first (if the disk write fails, this process keeps working), then disk, both before the new access
        // token is used: the old refresh token is spent from here on.
        this.#tokens = next;
        writeTokenFile(this.path, next);
      })().finally(() => {
        this.#inflight = null;
      });
    }
    return this.#inflight;
  }
}

/** A fixed token (tests, or a short manual run with X_BOT_USER_TOKEN). It cannot refresh. */
export class StaticAuth {
  #token;
  constructor(token) {
    if (!token) throw new Error('token required');
    this.#token = token;
  }
  async token() {
    return this.#token;
  }
  async invalidate() {}
}
