// Summoned @zecdrop bot (FORMAT-v1 section 6). Holds no money and no card secrets; never acts on free text.
// One mention -> at most one reply, to the sender's post, with exclude_reply_user_ids=[recipient]:
//   - with a request key (design 1.3) and the recipient's numeric id: "Tap to confirm. Only you can approve it." and
//     https://<host>/r/<post id>#<signed request> (FORMAT-v1 section 6.1). USD amounts pass through unconverted.
//   - otherwise (no key configured, or no recipient id): today's prefilled https://<host>/s#… link, ZEC only (step 1,
//     the fallback).
// A command the grammar refuses (a verb or an amount after the mention; praise is not a command) gets at most one fixed
// help reply per sender per UTC day; a sender who says "stop" is
// never answered again.
import { isStopCommand, looksLikeCommand, parseCommand } from './grammar.js';
import { SpendGuard } from './limits.js';
import { assertHost, buildHelpText, buildReplyText, buildRequestReplyText } from './reply.js';
import { REQUEST_TTL_SEC, buildRequestLink, signRequest } from './request.js';

export const DEFAULT_POLL_MS = 15_000;
const MAX_BACKOFF_MS = 15 * 60 * 1000;

export const DEFAULT_BOUNDS = Object.freeze({
  minZats: 100_000n, // 0.001 ZEC: must clear the card's 10,000-zat fee reserve with room to spare
  maxZats: 100_000_000n, // 1 ZEC per card while on testnet / under per-card caps
  minUsdCents: 100n, // $1 (design 1.2: a $0.10 card is worth less than its own 10,000-zat reserve)
  maxUsdCents: 50_000n, // $500: under 1 ZEC at ZEC ≈ $725 (design 3.4); the confirm page holds the card caps
});

// Grammar refusals that earn the one help reply a day, when the post was a command attempt (grammar.js looksLikeCommand:
// a verb first, or an amount in the first tokens); praise and greetings are silent ('not_a_command'), as are
// not_summoned / no_text.
const HELP_REASONS = new Set(['ambiguous_multiple_commands', 'no_amount', 'bad_amount', 'usd_not_supported', 'two_amounts',
  'two_recipients', 'bad_handle', 'ambiguous_trailing', 'amount_out_of_bounds']);

/**
 * @param {object} o
 * @param {object} o.client       X client (xclient.js interface)
 * @param {string} o.botUserId    numeric X id of the bot account
 * @param {string} o.botHandle    handle without "@", e.g. "zecdrop"
 * @param {string} o.host         send page host, e.g. "zecdrop.ships.sh"
 * @param {import('node:crypto').KeyObject} [o.requestKey]  Ed25519 key for signed requests; null = /s links only
 * @param {'t'|'r'} [o.network]   network the signed requests are for (testnet only)
 * @param {object} [o.status]      request status client (src/status.js); null = open requests count until expiry
 */
export function createBot({
  client,
  botUserId,
  botHandle,
  host,
  state,
  guard = new SpendGuard({}, { saved: state?.guard }),
  minZats = DEFAULT_BOUNDS.minZats,
  maxZats = DEFAULT_BOUNDS.maxZats,
  minUsdCents = DEFAULT_BOUNDS.minUsdCents,
  maxUsdCents = DEFAULT_BOUNDS.maxUsdCents,
  requestKey = null,
  network = 't',
  status = null,
  replySettings = 'mentionedUsers',
  skipBacklog = true,
  now = () => guard.now(),
  log = () => {},
}) {
  assertHost(host);
  if (!['t', 'r'].includes(network)) throw new Error('signed requests are testnet (t) or regtest (r) only');
  const signed = requestKey !== null;

  /** Open requests: ask the site about each one only when the sender is at a limit; sent or expired ones stop counting. */
  async function roomForRequest(senderId) {
    let v = guard.checkOpenRequests(senderId);
    if (v.ok || !status) return v;
    for (const r of guard.openRequests(senderId)) {
      const st = await status.get(r.p, r.e);
      if (st === 'sent' || st === 'expired') guard.markRequestDone(senderId, r.p);
    }
    v = guard.checkOpenRequests(senderId);
    return v;
  }

  /** Everyone the help reply should not notify: the post's other mentions and the replied-to author. */
  function othersIn(post) {
    const ids = new Set([...Object.values(post.mention_ids ?? {}), post.in_reply_to_user_id].filter(Boolean));
    ids.delete(post.author_id);
    ids.delete(botUserId);
    return [...ids];
  }

  async function helpReply(post, reason, ignore) {
    if (!HELP_REASONS.has(reason)) return ignore(reason);
    const v = guard.checkHelp(post.author_id);
    if (!v.ok) return ignore(reason);
    const text = buildHelpText({ botHandle, usd: signed });
    state.markReplied(post.id);
    guard.commitHelp(post.author_id);
    state.save(guard);
    const res = await client.createReply({ inReplyToPostId: post.id, text, excludeReplyUserIds: othersIn(post), replySettings });
    log({ event: 'help_replied', post_id: post.id, reply_id: res.id, reason, from: post.author_id });
    return { action: 'help', replyId: res.id, reason, text };
  }

  async function handleMention(post) {
    const ignore = (reason) => {
      log({ event: 'ignored', post_id: post.id, reason });
      return { action: 'ignored', reason };
    };
    if (state.hasReplied(post.id)) return ignore('already_replied');
    if (!post.author_id) return ignore('no_author');
    if (post.author_id === botUserId) return ignore('own_post');
    if (state.isStopped(post.author_id)) return ignore('sender_stopped');
    if (isStopCommand(post.text, { displayRange: post.display_text_range })) {
      // No reply, now or ever (X developer rules). Marked answered so it is never read as a command later.
      state.stop(post.author_id);
      state.markReplied(post.id);
      state.save(guard);
      log({ event: 'stopped', post_id: post.id, from: post.author_id });
      return { action: 'stopped' };
    }

    const cmd = parseCommand(post.text, { botHandle, displayRange: post.display_text_range, minZats, maxZats, usd: signed, minUsdCents, maxUsdCents });
    if (!cmd.ok) {
      if (HELP_REASONS.has(cmd.reason) && !looksLikeCommand(post.text, { botHandle, displayRange: post.display_text_range })) return ignore('not_a_command');
      return helpReply(post, cmd.reason, ignore);
    }
    // Limits first, so a sender who would get no reply anyway costs no $0.010 lookup.
    const verdict = guard.checkReply(post.author_id, cmd);
    if (!verdict.ok) return ignore(verdict.reason);
    if (signed) {
      const room = await roomForRequest(post.author_id);
      if (!room.ok) return ignore(room.reason);
    }
    // The sender's own handle (from the mention page's user objects): self-send is caught even when no id can be had.
    if (cmd.handle && post.author_username && cmd.handle.toLowerCase() === post.author_username.toLowerCase()) return ignore('self_send');

    // Recipient, keyed to the numeric id: the id X put in the post's own mention entity (free), else one user lookup
    // ($0.010). Only when no id can be had (lookup failing, or no budget for it) does the link carry h=<handle>, and
    // the send page looks it up behind its "this is who I mean" tick.
    let recipientId = null;
    let recipientHandle = null;
    let idSource = 'reply_target';
    if (cmd.handle) {
      recipientHandle = cmd.handle;
      recipientId = post.mention_ids?.[cmd.handle.toLowerCase()] ?? null;
      idSource = 'mention_entity';
      if (!recipientId && guard.canSpend(guard.limits.userReadCostMicroUsd + guard.limits.replyCostMicroUsd)) {
        guard.chargeUserRead();
        idSource = 'lookup';
        try {
          const u = await client.lookupUserByUsername(cmd.handle);
          if (!u) return ignore('unknown_handle');
          recipientId = u.id;
        } catch (e) {
          log({ event: 'lookup_failed', post_id: post.id, message: String(e?.message || e) });
        }
      }
      if (!recipientId) idSource = 'handle_only';
    } else {
      recipientId = post.in_reply_to_user_id;
      if (!recipientId) return ignore('no_recipient');
    }
    if (recipientId === post.author_id) return ignore('self_send');
    if (recipientId === botUserId) return ignore('recipient_is_bot');

    let text;
    let kind;
    let expiry = null;
    if (signed && recipientId) {
      // The handle only labels the page: the explicit one, else the replied-to author's from the mention page.
      const h = cmd.handle ?? post.in_reply_to_username ?? null;
      expiry = Math.floor(now() / 1000) + REQUEST_TTL_SEC;
      const fragment = signRequest(requestKey, { n: network, p: post.id, from: post.author_id, to: recipientId, h, a: cmd.amount, u: cmd.unit, e: expiry });
      text = buildRequestReplyText(buildRequestLink({ host, fragment, postId: post.id }));
      kind = 'request';
    } else {
      // The /s fallback carries ZEC only.
      if (cmd.unit !== 'zec') return ignore('usd_needs_recipient_id');
      text = buildReplyText({ host, to: recipientId, handle: recipientHandle, zats: cmd.zats, from: post.author_id });
      kind = 'send_link';
    }
    // At most once: mark and count before the network call, so a crash or error never double-replies.
    state.markReplied(post.id);
    guard.commitReply(post.author_id, cmd);
    if (kind === 'request') guard.commitRequest(post.author_id, post.id, expiry);
    state.save(guard);
    const res = await client.createReply({
      inReplyToPostId: post.id,
      text,
      excludeReplyUserIds: recipientId ? [recipientId] : [],
      replySettings,
    });
    log({ event: 'replied', kind, post_id: post.id, reply_id: res.id, to: recipientId, id_source: idSource, from: post.author_id, amount: cmd.amount, unit: cmd.unit });
    return { action: 'replied', kind, replyId: res.id, recipientId, idSource, amount: cmd.amount, unit: cmd.unit, text };
  }

  async function pollOnce() {
    if (!guard.canRead()) {
      log({ event: 'poll_skipped', reason: 'api_budget_exhausted' });
      return [];
    }
    const bootstrap = skipBacklog && state.sinceId === null && !state.bootstrapped;
    const maxPosts = guard.readAllowance(); // priced at the worst case, so this poll cannot pass the day's budget
    const { posts, newestId, includedUsers = 0 } = await client.getMentions({ sinceId: state.sinceId, bootstrap, maxPosts });
    guard.chargeMentionPage({ posts: posts.length, includedUsers }); // an empty poll costs nothing
    if (!bootstrap && posts.length >= maxPosts) log({ event: 'mentions_capped', read: posts.length, note: 'read cap reached: older new mentions in this burst may be skipped' });
    const results = [];
    if (!bootstrap) {
      const sorted = [...posts].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      for (const p of sorted) {
        try {
          results.push({ id: p.id, ...(await handleMention(p)) });
        } catch (e) {
          log({ event: 'error', post_id: p.id, message: String(e?.message || e) });
          results.push({ id: p.id, action: 'error' });
        }
      }
    } else {
      log({ event: 'bootstrap', skipped: posts.length });
    }
    const maxSeen = [newestId, ...posts.map((p) => p.id)].filter(Boolean).reduce((m, id) => (m === null || BigInt(id) > BigInt(m) ? id : m), state.sinceId);
    state.sinceId = maxSeen;
    state.bootstrapped = true;
    state.save(guard);
    return results;
  }

  // 15 s with since_id (design 4.2): 60 polls per 15 min against X's 300 per 15 min per user for mentions.
  // A 429 waits until X's x-rate-limit-reset (at most 15 min) instead of the usual interval.
  async function runLoop({ intervalMs = DEFAULT_POLL_MS, signal, now = () => Date.now() } = {}) {
    while (!signal?.aborted) {
      let waitMs = intervalMs;
      try {
        await pollOnce();
      } catch (e) {
        // Fatal (the refresh token is dead): stop, so the process exits and the failure is seen, instead of failing
        // the same way every 15 s for ever.
        if (e?.fatal) {
          log({ event: 'fatal', message: String(e.message) });
          throw e;
        }
        log({ event: 'poll_error', message: String(e?.message || e) });
        if (e?.retryAt) waitMs = Math.min(Math.max(intervalMs, e.retryAt - now()), MAX_BACKOFF_MS);
      }
      await new Promise((r) => {
        const t = setTimeout(r, waitMs);
        signal?.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
      });
    }
  }

  return { handleMention, pollOnce, runLoop, guard, state };
}
