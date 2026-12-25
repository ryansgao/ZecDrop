// Discord sign-in (FORMAT-v1 rev 10): OAuth 2.0 authorization code with PKCE (S256), scope "identify" (id and username,
// no mail address, no servers, no messages). Same flow, state, cookie and session rules as X (server.js); only the
// addresses and the "who is this" call differ. Endpoints checked 2026-12-24 against docs.discord.com (OAuth2, Users).
//   authorize: https://discord.com/oauth2/authorize   token: https://discord.com/api/v10/oauth2/token
import { isXId } from './identity.js';
import { XAuthError } from './x-identity.js';

export const DISCORD_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
export const DISCORD_API_BASE = 'https://discord.com/api/v10';
export const DISCORD_SCOPE = 'identify';
/** Discord asks API clients for this form and refuses some requests without one. */
export const DISCORD_HEADERS = Object.freeze({ 'user-agent': 'DiscordBot (https://github.com/ryansgao/ZecDrop, 1)' });

/** The account behind a token this service just exchanged a code for: { id: "d<numeric id>", username }. */
export function discordMe({ fetch = globalThis.fetch, base = DISCORD_API_BASE, timeoutMs = 5000 } = {}) {
  return async function whoAmI(token) {
    let res;
    try {
      res = await fetch(`${base}/users/@me`, { headers: { ...DISCORD_HEADERS, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new XAuthError('discord_unreachable', 502);
    }
    if (res.status === 401 || res.status === 403) throw new XAuthError('discord_token_rejected', 401);
    if (res.status === 429) throw new XAuthError('discord_rate_limited', 503);
    if (!res.ok) throw new XAuthError('discord_error', 502);
    let me;
    try {
      me = await res.json();
    } catch {
      throw new XAuthError('discord_bad_response', 502);
    }
    if (!isXId(me?.id)) throw new XAuthError('discord_bad_response', 502);
    return { id: `d${me.id}`, username: typeof me.username === 'string' ? me.username : '' };
  };
}
