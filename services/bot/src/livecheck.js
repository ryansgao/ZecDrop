// Live check, read-only: once the bot account and its tokens exist, confirm the wiring before the first real reply.
// It POSTs nothing to X except, when the access token is stale, the OAuth refresh itself (which rotates and saves the
// refresh token, exactly as the service would). It reads:
//   1. GET /2/users/me                         the token's account is X_BOT_USER_ID and @BOT_HANDLE
//   2. GET /2/users/{id}/mentions, one page    with the bot's own query (max_results 5): what X returns for a
//                                              mention, so field names and billed resources can be checked
//   3. GET /2/usage/tweets                     X's usage counter (may need an app-only token; then it reports the status)
// and prints the billed fields: posts returned, user objects included, which fields each post carries, the rate-limit
// headers, and X's usage line. Cost: about $0.03 at most (one users/me read, ≤5 posts, ≤10 included users).
export async function liveCheck({ client, botUserId, botHandle, print = (o) => console.log(JSON.stringify(o, null, 2)) }) {
  const out = { ok: true, problems: [] };
  const rl = (r) => ({
    limit: r.headers?.get?.('x-rate-limit-limit') ?? null,
    remaining: r.headers?.get?.('x-rate-limit-remaining') ?? null,
    reset: r.headers?.get?.('x-rate-limit-reset') ?? null,
  });

  const me = await client.req('GET', '/2/users/me');
  out.me = { status: me.status, id: me.json?.data?.id ?? null, username: me.json?.data?.username ?? null, rate_limit: rl(me) };
  if (!me.ok) out.problems.push(`users/me: HTTP ${me.status}`);
  else {
    if (out.me.id !== botUserId) out.problems.push(`token is for account ${out.me.id}, X_BOT_USER_ID is ${botUserId}`);
    if (String(out.me.username).toLowerCase() !== botHandle.toLowerCase()) out.problems.push(`token is for @${out.me.username}, BOT_HANDLE is ${botHandle}`);
  }

  const path = client.mentionQuery({ maxResults: 5 });
  const m = await client.req('GET', path);
  const data = Array.isArray(m.json?.data) ? m.json.data : [];
  out.mentions = {
    status: m.status,
    query: path.slice(path.indexOf('?') + 1),
    billed: {
      posts_returned: data.length,
      included_users: Array.isArray(m.json?.includes?.users) ? m.json.includes.users.length : 0,
      included_other: Object.keys(m.json?.includes ?? {}).filter((k) => k !== 'users'),
    },
    meta: m.json?.meta ?? null,
    rate_limit: rl(m),
    // Per post: which fields arrived (names only, plus ids), never the text.
    posts: data.map((p) => ({
      id: p.id,
      fields: Object.keys(p).sort(),
      author_id: p.author_id ?? null,
      in_reply_to_user_id: p.in_reply_to_user_id ?? null,
      display_text_range: p.display_text_range ?? null,
      mention_entities: (p.entities?.mentions ?? []).map((e) => ({ username: e.username ?? null, has_id: !!e.id })),
    })),
    errors: Array.isArray(m.json?.errors) ? m.json.errors.map((e) => e.title || e.detail || 'error').slice(0, 5) : [],
  };
  if (!m.ok) out.problems.push(`mentions: HTTP ${m.status}`);
  else if (data.length && data.some((p) => !p.author_id)) out.problems.push('a mention came back without author_id: the bot would ignore it (check expansions / X_FIELDS_PARAM)');

  const u = await client.req('GET', '/2/usage/tweets');
  out.usage = { status: u.status, data: u.ok ? u.json?.data ?? u.json : null };

  out.ok = out.problems.length === 0;
  print(out);
  return out;
}

/** What to check by hand on the first real mention (design section 8), printed by bin/live-check.mjs. */
export const FIRST_MENTION_CHECKLIST = [
  'Reply price: after the first real reply, the console usage line shows $0.01 (summoned reply) or $0.20 (URL rate). ' +
    'If $0.20, set BOT_REPLY_COST_USD=0.20 (design 8 Q1).',
  'Mention read price: the console bills the mention page at $0.001 per post (the bot account owns the app; set ' +
    'X_BOT_OWNS_APP=1) or $0.005 (it does not) (Q2).',
  'Included users: whether the author / reply-to user objects (includes.users) bill as $0.010 user reads. The ' +
    'budget counts them at that price until this shows otherwise; if they are free it only overcounts (Q5).',
  'Mention entity id: a "@zecdrop send @bob 0.01" mention carries entities.mentions[].id for @bob, so the bot logs ' +
    'id_source "mention_entity" and makes no $0.010 lookup (Q5).',
  'Empty polls are free: an hour of 15 s polls with no mentions adds nothing to the usage line (Q6).',
  'The reply itself: it sits under the sender\'s post, X accepts reply_settings "mentionedUsers" (else set ' +
    'BOT_REPLY_SETTINGS=) and exclude_reply_user_ids, the link opens the send page with the right recipient and ' +
    'amount, and a reply-prefix "@zecdrop" outside display_text_range does not summon the bot.',
];
