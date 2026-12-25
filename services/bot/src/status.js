// Request status from the site (the attestor's GET /requests/<post id>?e=<expiry>, FORMAT-v1 section 6.1), so a sender's
// confirmed requests stop counting against the "3 open at once / 10 a day" limit (design 4.4). Asked only when a sender
// is at that limit. Any failure answers null, and the request keeps counting as open (fail closed: no extra reply).
const ID_RE = /^d?[1-9][0-9]{0,19}$/;
const STATUSES = new Set(['open', 'sent', 'expired']);

export function createStatusClient({ base, fetch = globalThis.fetch, timeoutMs = 5_000 }) {
  const u = new URL(base); // throws on a bad URL: config refuses to start
  if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('status URL must be https');
  const root = u.toString().replace(/\/+$/, '');
  return {
    /** @returns {Promise<'open'|'sent'|'expired'|null>} */
    get: async (postId, expiry) => (await read(postId, expiry))?.status ?? null,
    read,
  };
  /** The same with what the Discord bot posts: { status, card, paid } (paid: the sender's page saw the money), or null. */
  async function read(postId, expiry) {
    if (!ID_RE.test(postId) || !Number.isSafeInteger(expiry)) return null;
    try {
      const r = await fetch(`${root}/${postId}?e=${expiry}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return null;
      const j = await r.json();
      return STATUSES.has(j?.status) ? { status: j.status, card: j.card ?? null, paid: j.paid === true } : null;
    } catch {
      return null;
    }
  }
}
