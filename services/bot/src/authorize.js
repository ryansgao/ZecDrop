// One-time sign-in of the bot account: OAuth 2.0 Authorization Code with PKCE (S256), scopes BOT_SCOPES (with
// offline.access, so X issues a refresh token). bin/authorize.mjs drives it; this module is the testable core.
import { createHash, randomBytes } from 'node:crypto';
import { AUTHORIZE_URL, BOT_SCOPES, X_API_BASE, tokenRequest, tokensFromResponse, writeTokenFile } from './auth.js';

const b64url = (b) => Buffer.from(b).toString('base64url');

export function newPkce() {
  const verifier = b64url(randomBytes(32)); // 43 chars, within RFC 7636's 43..128
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()), state: b64url(randomBytes(24)) };
}

export function buildAuthorizeUrl({ clientId, redirectUri, state, challenge }) {
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', BOT_SCOPES);
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

/**
 * Takes the URL X redirected the browser to, exchanges the code (X gives about 30 s), checks the signed-in account
 * is the bot, and writes the tokens file. Returns { id, username } of the bot account. Never returns or prints tokens.
 */
export async function completeAuthorization({
  callbackUrl, expectState, verifier, redirectUri, clientId, clientSecret = '', botHandle, tokensPath,
  fetch = globalThis.fetch, base = X_API_BASE, now = () => Date.now(),
}) {
  const u = new URL(callbackUrl);
  if (u.searchParams.get('error')) throw new Error(`X refused the sign-in: ${u.searchParams.get('error').slice(0, 64)}`);
  if (u.searchParams.get('state') !== expectState) throw new Error('state does not match this run: start again');
  const code = u.searchParams.get('code');
  if (!code) throw new Error('no code in the callback URL');
  const j = await tokenRequest({
    params: { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier },
    clientId, clientSecret, fetch, base,
  });
  const scopes = new Set(String(j.scope || '').split(/\s+/));
  for (const s of BOT_SCOPES.split(' ')) {
    if (j.scope !== undefined && !scopes.has(s)) throw new Error(`X granted no ${s} scope: tick it in the app's settings and start again`);
  }
  if (typeof j.refresh_token !== 'string' || !j.refresh_token) throw new Error('X returned no refresh token (offline.access missing)');
  const me = await fetch(`${base}/2/users/me`, { headers: { authorization: `Bearer ${j.access_token}` }, signal: AbortSignal.timeout(10_000) });
  if (!me.ok) throw new Error(`users/me: HTTP ${me.status}`);
  const { id, username } = (await me.json())?.data ?? {};
  if (!/^[1-9][0-9]{0,19}$/.test(id ?? '')) throw new Error('users/me gave no numeric id');
  if (String(username).toLowerCase() !== botHandle.toLowerCase()) {
    throw new Error(`signed in as @${username}, not @${botHandle}: sign out of X in that browser, sign in as @${botHandle}, start again (nothing written)`);
  }
  writeTokenFile(tokensPath, { ...tokensFromResponse(j, now()), user_id: id, username });
  return { id, username };
}
