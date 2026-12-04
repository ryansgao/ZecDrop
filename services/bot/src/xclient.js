// X client interface used by the bot, with a mock and a real (X API v2, pay-per-use) implementation.
//
//   getMentions({ sinceId })  -> { posts: Post[], newestId: string|null }
//   lookupUserByUsername(u)   -> { id, username } | null
//   createReply({ inReplyToPostId, text, excludeReplyUserIds, replySettings }) -> { id }
//   Post = { id, text, author_id, in_reply_to_user_id|null, display_text_range|null }
//
// Real endpoints (docs.x.com, checked 2026-12-04):
//   GET  /2/users/{id}/mentions   since_id, max_results 5..100, expansions, post.fields; meta.newest_id/next_token
//   GET  /2/users/by/username/{username}
//   POST /2/tweets  { text, reply: { in_reply_to_tweet_id, exclude_reply_user_ids[] }, reply_settings }
//        reply_settings ∈ following | mentionedUsers | subscribers | verified. Needs a user-context token (tweet.write).
// The docs now call the field list `post.fields` and put author_id / in_reply_to_user_id under `expansions`;
// older clients used `tweet.fields`. Both spellings of the response fields are normalised below.

const ID_RE = /^[1-9][0-9]{0,19}$/;

function normalisePost(p) {
  if (!p || typeof p.id !== 'string' || !ID_RE.test(p.id) || typeof p.text !== 'string') return null;
  const refs = p.referenced_posts || p.referenced_tweets || [];
  return {
    id: p.id,
    text: p.text,
    author_id: ID_RE.test(p.author_id ?? '') ? p.author_id : null,
    in_reply_to_user_id: ID_RE.test(p.in_reply_to_user_id ?? '') ? p.in_reply_to_user_id : null,
    display_text_range: Array.isArray(p.display_text_range) ? p.display_text_range : null,
    replied_to_post_id: refs.find((r) => r.type === 'replied_to')?.id ?? null,
  };
}

export class MockXClient {
  constructor({ users = [], mentions = [] } = {}) {
    this.users = new Map(users.map((u) => [u.username.toLowerCase(), u]));
    this.mentions = mentions.map(normalisePost).filter(Boolean);
    this.posted = [];
    this.calls = [];
  }
  addMention(p) {
    this.mentions.push(normalisePost(p));
  }
  async getMentions({ sinceId } = {}) {
    this.calls.push({ op: 'getMentions', sinceId });
    const posts = this.mentions.filter((p) => !sinceId || BigInt(p.id) > BigInt(sinceId));
    const newestId = posts.reduce((m, p) => (m === null || BigInt(p.id) > BigInt(m) ? p.id : m), null);
    return { posts, newestId };
  }
  async lookupUserByUsername(username) {
    this.calls.push({ op: 'lookup', username });
    return this.users.get(username.toLowerCase()) ?? null;
  }
  async createReply(req) {
    this.calls.push({ op: 'createReply' });
    const id = String(9_000_000_000_000_000_000n + BigInt(this.posted.length + 1));
    this.posted.push({ id, ...req });
    return { id };
  }
}

export class RealXClient {
  constructor({ userToken, botUserId, fetch = globalThis.fetch, base = 'https://api.x.com', fieldsParam = 'post.fields', maxPages = 5, timeoutMs = 10_000 }) {
    if (!userToken) throw new Error('userToken required');
    if (!ID_RE.test(botUserId)) throw new Error('botUserId must be the numeric X id');
    // Token kept in a closure-private field; never logged, never in errors.
    this.#token = userToken;
    Object.assign(this, { botUserId, fetch, base, fieldsParam, maxPages, timeoutMs });
  }
  #token;

  async #req(method, path, body) {
    const res = await this.fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.#token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    let j = null;
    try {
      j = await res.json();
    } catch {
      /* non-JSON */
    }
    return { status: res.status, ok: res.ok, json: j };
  }

  async getMentions({ sinceId } = {}) {
    const posts = [];
    let newestId = null;
    let next = null;
    for (let page = 0; page < this.maxPages; page++) {
      const q = new URLSearchParams({
        max_results: '100',
        expansions: 'author_id,in_reply_to_user_id',
        [this.fieldsParam]: 'created_at,display_text_range,conversation_id',
      });
      if (sinceId) q.set('since_id', sinceId);
      if (next) q.set('pagination_token', next);
      const r = await this.#req('GET', `/2/users/${this.botUserId}/mentions?${q}`);
      if (!r.ok) throw new Error(`mentions: HTTP ${r.status}`);
      for (const p of r.json?.data ?? []) {
        const n = normalisePost(p);
        if (n) posts.push(n);
      }
      if (page === 0) newestId = r.json?.meta?.newest_id ?? null;
      next = r.json?.meta?.next_token;
      if (!next) break;
    }
    return { posts, newestId };
  }

  async lookupUserByUsername(username) {
    if (!/^[A-Za-z0-9_]{1,15}$/.test(username)) return null;
    const r = await this.#req('GET', `/2/users/by/username/${username}`);
    if (r.status === 404 || (r.ok && !r.json?.data)) return null;
    if (!r.ok) throw new Error(`user lookup: HTTP ${r.status}`);
    const { id, username: u } = r.json.data;
    return ID_RE.test(id ?? '') ? { id, username: u } : null;
  }

  async createReply({ inReplyToPostId, text, excludeReplyUserIds = [], replySettings }) {
    const body = { text, reply: { in_reply_to_tweet_id: inReplyToPostId, exclude_reply_user_ids: excludeReplyUserIds } };
    if (replySettings) body.reply_settings = replySettings;
    const r = await this.#req('POST', '/2/tweets', body);
    if (!r.ok) throw new Error(`create post: HTTP ${r.status}`);
    return { id: r.json?.data?.id };
  }
}
