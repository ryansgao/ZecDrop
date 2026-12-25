// "Who is this X access token?" — real (GET https://api.x.com/2/users/me) and mock ("mock:<id>").
// Returns the numeric X id as a decimal string, or throws XAuthError.
import { isAccountId, isXId } from './identity.js';

export const X_API_BASE = 'https://api.x.com';

export class XAuthError extends Error {
  constructor(code, status = 401) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const MOCK_RE = /^mock:(d?[1-9][0-9]{0,19})$/; // mock:d<id> stands for a Discord sign-in

export function mockWhoAmI(token) {
  const m = typeof token === 'string' && MOCK_RE.exec(token);
  if (!m || !isAccountId(m[1])) throw new XAuthError('bad_mock_token');
  return m[1];
}

/** Like realWhoAmI, but resolves to { id, username } (username as X returned it; display only, never a key). */
export const realMe = (opts = {}) => realWhoAmI({ ...opts, full: true });

export function realWhoAmI({ fetch = globalThis.fetch, base = X_API_BASE, timeoutMs = 5000, full = false } = {}) {
  return async function whoAmI(token) {
    if (typeof token !== 'string' || token.length < 10 || token.length > 4096 || /\s/.test(token)) {
      throw new XAuthError('bad_token');
    }
    if (token.startsWith('mock:')) throw new XAuthError('mock_token_in_real_mode');
    let res;
    try {
      res = await fetch(`${base}/2/users/me`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new XAuthError('x_unreachable', 502);
    }
    if (res.status === 401 || res.status === 403) throw new XAuthError('x_token_rejected', 401);
    if (res.status === 429) throw new XAuthError('x_rate_limited', 503);
    if (!res.ok) throw new XAuthError('x_error', 502);
    let body;
    try {
      body = await res.json();
    } catch {
      throw new XAuthError('x_bad_response', 502);
    }
    const id = body?.data?.id;
    if (!isXId(id)) throw new XAuthError('x_bad_response', 502);
    return full ? { id, username: typeof body.data.username === 'string' ? body.data.username : '' } : id;
  };
}
