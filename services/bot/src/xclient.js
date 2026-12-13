// X client interface used by the bot, with a mock, a real (X API v2, pay-per-use) and a dry-run implementation.
//
//   getMentions({ sinceId, bootstrap, maxPosts }) -> { posts: Post[], newestId: string|null, includedUsers: number }
//        maxPosts caps the posts read (the spend guard's allowance); X pages newest first, so a capped read keeps the
//        newest and the older ones in between are never read or billed.
//   lookupUserByUsername(u)   -> { id, username } | null          (null = X says no such user)
//   createReply({ inReplyToPostId, text, excludeReplyUserIds, replySettings }) -> { id }
//   Post = { id, text, author_id, author_username|null, in_reply_to_user_id|null, in_reply_to_username|null,
//            display_text_range|null, replied_to_post_id|null, mention_ids: { [lowercased username]: numeric id } }
//          mention_ids from X's entities.mentions (when X gives ids); author_username and in_reply_to_username from
//          includes.users (the expansions already asked for; the handle only labels the confirm page).
//
// Real endpoints (docs.x.com, checked 2026-12-13):
//   GET  /2/users/{id}/mentions   since_id, max_results 5..100, pagination_token, expansions, post.fields;
//        meta.newest_id/next_token. author_id and in_reply_to_user_id are expansions in the current docs (not
//        post.fields values), so they are asked for as expansions; the user objects X then includes may bill as user
//        reads (unpriced; counted by the bot's budget, settled by the live check). entities.mentions[] items carry
//        optional id + username.
//   GET  /2/users/by/username/{username}
//   GET  /2/users/me
//   POST /2/tweets  { text, reply: { in_reply_to_tweet_id, exclude_reply_user_ids[] }, reply_settings }
//        reply_settings in following | mentionedUsers | subscribers | verified. Needs a user-context token (tweet.write).
// Older clients used `tweet.fields` / `referenced_tweets`; X_FIELDS_PARAM switches the name, both response spellings
// are read.

const ID_RE = /^[1-9][0-9]{0,19}$/;
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
export const MENTION_EXPANSIONS = 'author_id,in_reply_to_user_id';
export const MENTION_FIELDS = 'created_at,display_text_range,conversation_id,entities';
const MIN_PAGE = 5; // X's smallest max_results

function mentionIds(p) {
  const out = {};
  for (const m of p?.entities?.mentions ?? []) {
    if (typeof m?.username === 'string' && HANDLE_RE.test(m.username) && ID_RE.test(m?.id ?? '')) out[m.username.toLowerCase()] = m.id;
  }
  return out;
}

/** includes.users -> Map(id -> username), valid entries only. */
function usernamesById(users) {
  const out = new Map();
  for (const u of Array.isArray(users) ? users : []) {
    if (ID_RE.test(u?.id ?? '') && HANDLE_RE.test(u?.username ?? '')) out.set(u.id, u.username);
  }
  return out;
}

function normalisePost(p, usernames = new Map()) {
  if (!p || typeof p.id !== 'string' || !ID_RE.test(p.id) || typeof p.text !== 'string') return null;
  const refs = p.referenced_posts || p.referenced_tweets || [];
  const authorId = ID_RE.test(p.author_id ?? '') ? p.author_id : null;
  return {
    id: p.id,
    text: p.text,
    author_id: authorId,
    author_username: usernames.get(authorId) ?? null,
    in_reply_to_user_id: ID_RE.test(p.in_reply_to_user_id ?? '') ? p.in_reply_to_user_id : null,
    in_reply_to_username: usernames.get(p.in_reply_to_user_id) ?? null,
    display_text_range: Array.isArray(p.display_text_range) ? p.display_text_range : null,
    replied_to_post_id: refs.find((r) => r.type === 'replied_to')?.id ?? null,
    mention_ids: mentionIds(p),
  };
}

/** An X API error: the status, and for 429 when X says the window resets (epoch ms). Never X's body. */
export class XApiError extends Error {
  constructor(what, status, retryAt = null) {
    super(`${what}: HTTP ${status}`);
    this.status = status;
    this.retryAt = retryAt;
  }
}

export class MockXClient {
  constructor({ users = [], mentions = [] } = {}) {
    this.users = new Map(users.map((u) => [u.username.toLowerCase(), u]));
    // Like X's includes.users for the expansions: the known users' handles by id.
    this.usernames = usernamesById(users);
    this.mentions = mentions.map((p) => normalisePost(p, this.usernames)).filter(Boolean);
    this.posted = [];
    this.calls = [];
  }
  addMention(p) {
    this.mentions.push(normalisePost(p, this.usernames));
  }
  async getMentions({ sinceId, maxPosts = Infinity } = {}) {
    this.calls.push({ op: 'getMentions', sinceId, maxPosts });
    const all = this.mentions.filter((p) => !sinceId || BigInt(p.id) > BigInt(sinceId));
    const newestId = all.reduce((m, p) => (m === null || BigInt(p.id) > BigInt(m) ? p.id : m), null);
    // Like X: newest first, capped.
    const posts = [...all].sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1)).slice(0, maxPosts);
    return { posts, newestId, includedUsers: 0 };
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
  #auth;
  constructor({ auth, botUserId, fetch = globalThis.fetch, base = 'https://api.x.com', fieldsParam = 'post.fields', maxPages = 5, timeoutMs = 10_000 }) {
    if (!auth || typeof auth.token !== 'function') throw new Error('auth required');
    if (!ID_RE.test(botUserId)) throw new Error('botUserId must be the numeric X id');
    // Tokens stay inside the auth object's private fields; never logged, never in errors.
    this.#auth = auth;
    Object.assign(this, { botUserId, fetch, base, fieldsParam, maxPages, timeoutMs });
  }

  async #send(method, path, body) {
    const res = await this.fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.#auth.token()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    let j = null;
    try {
      j = await res.json();
    } catch {
      /* non-JSON */
    }
    const reset = Number(res.headers?.get?.('x-rate-limit-reset'));
    return { status: res.status, ok: res.ok, json: j, retryAt: Number.isFinite(reset) && reset > 0 ? reset * 1000 : null, headers: res.headers };
  }

  /** One retry after a 401, with a refreshed token (the access token may have been revoked or expired early). */
  async req(method, path, body) {
    let r = await this.#send(method, path, body);
    if (r.status === 401) {
      await this.#auth.invalidate();
      r = await this.#send(method, path, body);
    }
    return r;
  }

  #fail(what, r) {
    return new XApiError(what, r.status, r.status === 429 ? r.retryAt : null);
  }

  /** Query for one mention page; the live check uses the same one. */
  mentionQuery({ sinceId, maxResults = 100, next } = {}) {
    const q = new URLSearchParams({ max_results: String(maxResults), expansions: MENTION_EXPANSIONS, [this.fieldsParam]: MENTION_FIELDS });
    if (sinceId) q.set('since_id', sinceId);
    if (next) q.set('pagination_token', next);
    return `/2/users/${this.botUserId}/mentions?${q}`;
  }

  /**
   * bootstrap: first run with no since_id. Only newest_id is needed, so one page of 5 (the minimum) is read rather than
   * up to 500 old mentions billed at $0.001-0.005 each.
   */
  async getMentions({ sinceId, bootstrap = false, maxPosts = Infinity } = {}) {
    const posts = [];
    let newestId = null;
    let includedUsers = 0;
    let next = null;
    const pages = bootstrap ? 1 : this.maxPages;
    let left = bootstrap ? MIN_PAGE : maxPosts; // X returns at most max_results posts per page
    for (let page = 0; page < pages && left >= MIN_PAGE; page++) {
      const maxResults = Math.min(100, left);
      const r = await this.req('GET', this.mentionQuery({ sinceId, maxResults, next }));
      if (!r.ok) throw this.#fail('mentions', r);
      const usernames = usernamesById(r.json?.includes?.users);
      const data = Array.isArray(r.json?.data) ? r.json.data.slice(0, maxResults) : [];
      for (const p of data) {
        const n = normalisePost(p, usernames);
        if (n) posts.push(n);
      }
      left -= data.length;
      includedUsers += Array.isArray(r.json?.includes?.users) ? r.json.includes.users.length : 0;
      if (page === 0) newestId = r.json?.meta?.newest_id ?? null;
      next = r.json?.meta?.next_token;
      if (!next) break;
    }
    return { posts, newestId, includedUsers };
  }

  async lookupUserByUsername(username) {
    if (!HANDLE_RE.test(username)) return null;
    const r = await this.req('GET', `/2/users/by/username/${username}`);
    if (r.status === 404 || (r.ok && !r.json?.data)) return null;
    if (!r.ok) throw this.#fail('user lookup', r);
    const { id, username: u } = r.json.data;
    return ID_RE.test(id ?? '') ? { id, username: u } : null;
  }

  async createReply({ inReplyToPostId, text, excludeReplyUserIds = [], replySettings }) {
    const body = { text, reply: { in_reply_to_tweet_id: inReplyToPostId, exclude_reply_user_ids: excludeReplyUserIds } };
    if (replySettings) body.reply_settings = replySettings;
    const r = await this.req('POST', '/2/tweets', body);
    if (!r.ok) throw this.#fail('create post', r);
    return { id: r.json?.data?.id };
  }
}

/**
 * DRY RUN: real X reads (mentions, lookups) through `inner`, but createReply only reports what it would post.
 * Nothing is ever POSTed to /2/tweets.
 */
export class DryRunXClient {
  constructor(inner, { print = (e) => console.log(JSON.stringify(e)) } = {}) {
    Object.assign(this, { inner, print, wouldPost: [] });
  }
  getMentions(o) {
    return this.inner.getMentions(o);
  }
  lookupUserByUsername(u) {
    return this.inner.lookupUserByUsername(u);
  }
  async createReply(req) {
    this.wouldPost.push(req);
    this.print({ t: new Date().toISOString(), svc: 'bot', event: 'dry_run_would_reply', ...req });
    return { id: null };
  }
}
