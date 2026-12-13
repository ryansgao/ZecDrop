// OAuth 2.0 user-context tokens for the bot account (@zecdrop), with refresh.
//
// X (docs.x.com fundamentals/authentication/oauth-2-0/authorization-code, checked 2026-12-13):
//   authorize https://x.com/i/oauth2/authorize, token POST https://api.x.com/2/oauth2/token (form-encoded).
//   Access tokens last 2 h; a refresh token is issued only with the `offline.access` scope.
//   Refresh: grant_type=refresh_token, refresh_token, client_id (public clients put client_id in the body;
//   confidential clients add HTTP Basic client_id:client_secret).
//   The page does not say whether refresh tokens rotate. Treat them as single-use: every refresh response's
//   refresh_token replaces the stored one, saved to disk before the new access token is used. If X returns none, the
//   old one is kept.
//
// What can go wrong with a rotating token, and what the bot does:
//   - The save fails (EACCES, ENOSPC, read-only mount): the new tokens stay in memory so this process keeps working;
//     it logs `tokens_not_saved` and tries the save again on every later token() call until it works (`tokens_saved`).
//     A restart while unsaved finds the spent token on disk and ends in the fatal case below.
//   - X rejects the refresh token (HTTP 400/401: spent or revoked). Another process may have rotated it and saved the
//     new one (bin/live-check.mjs, authorize.mjs --force, run while the service is up), so the file is read again and
//     its token used. If the file has nothing newer, the error is fatal (AuthDeadError): the loop stops and the process
//     exits, so it shows in the logs and Docker restarts it, picking up a new file once someone signs in again.
//   - X rotates the token but the response never arrives (timeout, the process killed mid-request): the new token is
//     lost and nothing on this side can recover it; the fatal case follows. The token request waits 30 s, and
//     SIGTERM lets the current poll finish (deploy: stop_grace_period), to keep that window small.
//
// The secrets file (BOT_X_TOKENS_PATH) is separate from the state file, mode 0600, written atomically (tmp, fsync,
// rename in the same directory, fsync the directory). Tokens live only in private fields; errors and logs carry HTTP
// statuses and error codes, never token text or X's response bodies.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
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
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, JSON.stringify(tokens) + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  try {
    const d = openSync(dir, 'r');
    try {
      fsyncSync(d);
    } finally {
      closeSync(d);
    }
  } catch {
    /* some filesystems refuse to fsync a directory; the rename has still happened */
  }
}

/** The refresh token is dead and no newer one is on disk: only a new sign-in fixes it. */
export class AuthDeadError extends Error {
  constructor(status) {
    super(`oauth token: HTTP ${status}: X rejected the bot's refresh token and the tokens file has no newer one; sign in again as the bot account with bin/authorize.mjs --force`);
    this.status = status;
    this.fatal = true;
  }
}

const rejected = (e) => e?.status === 400 || e?.status === 401;

function readTokenFileQuietly(path) {
  try {
    return readTokenFile(path);
  } catch {
    return null;
  }
}

function clientAuthHeader(clientId, clientSecret) {
  return clientSecret ? { authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64') } : {};
}

/** POST /2/oauth2/token. Returns X's JSON; throws with the status only. */
export async function tokenRequest({ params, clientId, clientSecret, fetch = globalThis.fetch, base = X_API_BASE, timeoutMs = 30_000 }) {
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
  if (!res.ok) throw Object.assign(new Error(`oauth token: HTTP ${res.status}`), { status: res.status });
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
  #unsaved = false;
  constructor({ path, clientId, clientSecret = '', fetch = globalThis.fetch, base = X_API_BASE, now = () => Date.now(), write = writeTokenFile, log = () => {} }) {
    if (!clientId) throw new Error('BOT_X_CLIENT_ID is required for token refresh');
    const t = readTokenFile(path);
    if (!t) throw new Error(`no bot tokens at ${path}: run bin/authorize.mjs once, signed in as the bot account`);
    this.#tokens = t;
    this.#secret = clientSecret;
    Object.assign(this, { path, clientId, fetch, base, now, write, log });
  }

  toJSON() {
    return { path: this.path, clientId: this.clientId };
  }

  async token() {
    if (this.#unsaved) this.#save();
    const t = this.#tokens;
    if (this.#fresh(t)) return t.access_token;
    await this.#refresh();
    return this.#tokens.access_token;
  }

  /** Called after a 401: the next token() refreshes. */
  async invalidate() {
    this.#tokens = { ...this.#tokens, access_token: null, expires_at: 0 };
  }

  #fresh(t) {
    return !!t.access_token && Number(t.expires_at) - REFRESH_EARLY_MS > this.now();
  }

  #save() {
    try {
      this.write(this.path, this.#tokens);
      if (this.#unsaved) this.log({ event: 'tokens_saved' });
      this.#unsaved = false;
    } catch (e) {
      this.#unsaved = true;
      this.log({ event: 'tokens_not_saved', code: e?.code ?? 'error', note: 'the refresh token on disk is spent; a restart now needs authorize.mjs' });
    }
  }

  #request(refreshToken) {
    return tokenRequest({
      params: { grant_type: 'refresh_token', refresh_token: refreshToken },
      clientId: this.clientId,
      clientSecret: this.#secret,
      fetch: this.fetch,
      base: this.base,
    });
  }

  #refresh() {
    if (!this.#inflight) {
      this.#inflight = (async () => {
        let base = this.#tokens;
        let j;
        try {
          j = await this.#request(base.refresh_token);
        } catch (e) {
          if (!rejected(e)) throw e;
          // Spent or revoked. Another process may have rotated it and saved the new one: use the file's.
          const disk = readTokenFileQuietly(this.path);
          if (!disk || disk.refresh_token === base.refresh_token) throw new AuthDeadError(e.status);
          this.log({ event: 'tokens_reloaded' });
          if (this.#fresh(disk)) {
            this.#tokens = disk;
            this.#unsaved = false;
            return;
          }
          base = disk;
          try {
            j = await this.#request(base.refresh_token);
          } catch (e2) {
            throw rejected(e2) ? new AuthDeadError(e2.status) : e2;
          }
        }
        // Memory first (so this process keeps working if the save fails), then disk, both before the new access token
        // is used: the old refresh token is spent from here on.
        this.#tokens = { ...base, ...tokensFromResponse(j, this.now(), base.refresh_token) };
        this.#save();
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
