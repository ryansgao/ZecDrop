// Summoned @zecdrop bot (FORMAT-v1 section 6). Holds no money and no card secrets; never acts on free text.
// One mention -> at most one reply, to the sender's post, with a send link and exclude_reply_user_ids=[recipient].
import { parseCommand } from './grammar.js';
import { SpendGuard } from './limits.js';
import { assertHost, buildReplyText } from './reply.js';

export const DEFAULT_POLL_MS = 15_000;
const MAX_BACKOFF_MS = 15 * 60 * 1000;

export const DEFAULT_BOUNDS = Object.freeze({
  minZats: 100_000n, // 0.001 ZEC: must clear the card's 10,000-zat fee reserve with room to spare
  maxZats: 100_000_000n, // 1 ZEC per card while on testnet / under per-card caps
});

/**
 * @param {object} o
 * @param {object} o.client       X client (xclient.js interface)
 * @param {string} o.botUserId    numeric X id of the bot account
 * @param {string} o.botHandle    handle without "@", e.g. "zecdrop"
 * @param {string} o.host         send page host, e.g. "zecdrop.ships.sh"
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
  replySettings = 'mentionedUsers',
  skipBacklog = true,
  log = () => {},
}) {
  assertHost(host);

  async function handleMention(post) {
    const ignore = (reason) => {
      log({ event: 'ignored', post_id: post.id, reason });
      return { action: 'ignored', reason };
    };
    if (state.hasReplied(post.id)) return ignore('already_replied');
    if (!post.author_id) return ignore('no_author');
    if (post.author_id === botUserId) return ignore('own_post');

    const cmd = parseCommand(post.text, { botHandle, displayRange: post.display_text_range, minZats, maxZats });
    if (!cmd.ok) return ignore(cmd.reason);
    // Limits first, so a sender who would get no reply anyway costs no $0.010 lookup.
    const verdict = guard.checkReply(post.author_id, cmd.zats);
    if (!verdict.ok) return ignore(verdict.reason);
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

    const text = buildReplyText({ host, to: recipientId, handle: recipientHandle, zats: cmd.zats, from: post.author_id });
    // At most once: mark and count before the network call, so a crash or error never double-replies.
    state.markReplied(post.id);
    guard.commitReply(post.author_id, cmd.zats);
    state.save(guard);
    const res = await client.createReply({
      inReplyToPostId: post.id,
      text,
      excludeReplyUserIds: recipientId ? [recipientId] : [],
      replySettings,
    });
    log({ event: 'replied', post_id: post.id, reply_id: res.id, to: recipientId, id_source: idSource, from: post.author_id, amount: cmd.amount });
    return { action: 'replied', replyId: res.id, recipientId, idSource, amount: cmd.amount, text };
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
