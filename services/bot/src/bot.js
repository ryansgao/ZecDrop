// Summoned @zecdrop bot (FORMAT-v1 section 6). Holds no money and no card secrets; never acts on free text.
// One mention -> at most one reply, to the sender's post, with a send link and exclude_reply_user_ids=[recipient].
import { parseCommand } from './grammar.js';
import { SpendGuard } from './limits.js';
import { assertHost, buildReplyText } from './reply.js';

export const DEFAULT_BOUNDS = Object.freeze({
  minZats: 100_000n, // 0.001 ZEC: must clear the card's 10,000-zat fee reserve with room to spare
  maxZats: 100_000_000n, // 1 ZEC per card while on testnet / under per-card caps
});

/**
 * @param {object} o
 * @param {object} o.client       X client (xclient.js interface)
 * @param {string} o.botUserId    numeric X id of the bot account
 * @param {string} o.botHandle    handle without "@", e.g. "zecdrop"
 * @param {string} o.host         send page host, e.g. "zec.to"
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

    let recipientId;
    if (cmd.handle) {
      if (!guard.canRead()) return ignore('api_budget_exhausted');
      guard.chargeReads(1);
      const u = await client.lookupUserByUsername(cmd.handle);
      if (!u) return ignore('unknown_handle');
      recipientId = u.id;
    } else {
      recipientId = post.in_reply_to_user_id;
      if (!recipientId) return ignore('no_recipient');
    }
    if (recipientId === post.author_id) return ignore('self_send');
    if (recipientId === botUserId) return ignore('recipient_is_bot');

    const verdict = guard.checkReply(post.author_id, cmd.zats);
    if (!verdict.ok) return ignore(verdict.reason);

    const text = buildReplyText({ host, to: recipientId, zats: cmd.zats, from: post.author_id });
    // At most once: mark and count before the network call, so a crash or error never double-replies.
    state.markReplied(post.id);
    guard.commitReply(post.author_id, cmd.zats);
    state.save(guard);
    const res = await client.createReply({
      inReplyToPostId: post.id,
      text,
      excludeReplyUserIds: [recipientId],
      replySettings,
    });
    log({ event: 'replied', post_id: post.id, reply_id: res.id, to: recipientId, from: post.author_id, amount: cmd.amount });
    return { action: 'replied', replyId: res.id, recipientId, amount: cmd.amount, text };
  }

  async function pollOnce() {
    if (!guard.canRead()) {
      log({ event: 'poll_skipped', reason: 'api_budget_exhausted' });
      return [];
    }
    const { posts, newestId } = await client.getMentions({ sinceId: state.sinceId });
    guard.chargeReads(Math.max(posts.length, 1));
    const bootstrap = state.sinceId === null && skipBacklog;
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
    state.save(guard);
    return results;
  }

  async function runLoop({ intervalMs = 60_000, signal } = {}) {
    while (!signal?.aborted) {
      try {
        await pollOnce();
      } catch (e) {
        log({ event: 'poll_error', message: String(e?.message || e) });
      }
      await new Promise((r) => {
        const t = setTimeout(r, intervalMs);
        signal?.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
      });
    }
  }

  return { handleMention, pollOnce, runLoop, guard, state };
}
