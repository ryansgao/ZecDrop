// ZecDrop on Discord (FORMAT-v1 section 6.2): /zec send @bob 0.01, in any chat, for whoever added the app.
//
//   1. The command gets a private reply with a Pay button: https://<host>/r/<id>#<signed request>, the same signed
//      request and page as on X, with Discord ids (d<number>) and this bot's own signing key.
//   2. The sender pays on that page. When the page sees the money in a block it tells the site; this bot asks the site.
//   3. Only then does the chat get a message naming the recipient, with a button to the card. Nothing is posted for a
//      request nobody paid.
//
// The reply to a command may be used for 15 minutes. Money that takes longer is announced by the "Post it" button, whose
// press brings a fresh 15 minutes; the same button is the way on after a restart. A message is posted at most once per
// request (state.replied, written before the post).
//
// The bot sees a request and a card's public short id. It holds no money, no card key, reads no chat, sends no DM, takes
// no fee, and acts on nothing but its own command and buttons. It trusts the paying page's word that the money arrived:
// a sender who fakes it only gets an empty card announced in their own name, and the card's page says it is empty.
import { DEFAULT_BOUNDS } from '../bot.js';
import { formatUsdCents, formatZec } from '../amount.js';
import { readAmount } from '../grammar.js';
import { assertHost } from '../reply.js';
import { REQUEST_TTL_SEC, buildRequestLink, signRequest } from '../request.js';
import { EPHEMERAL } from './api.js';

const USE_EXTERNAL_APPS = 1n << 50n;
const DISCORD_NAME_RE = /^[a-z0-9._]{2,32}$/;
const CARD_RE = /^[A-Za-z0-9_-]{16}$/;
/** The reply's token lives 15 minutes; stop a minute before, to still be able to edit it. */
export const WATCH_MS = 14 * 60 * 1000;

/** "0.01", "0.01 zec", "$5", "5 usd" -> { unit, zats|cents, amount } within the bounds, or { error } for the sender. */
export function readCommandAmount(text, bounds = DEFAULT_BOUNDS) {
  const tokens = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  const a = tokens.length ? readAmount(tokens, 0) : null;
  if (!a || a.kind === 'bad' || a.used !== tokens.length) return { error: 'I can\'t read that amount. Write it like `0.01` (ZEC) or `$5`.' };
  if (a.kind === 'usd') {
    if (a.cents < bounds.minUsdCents || a.cents > bounds.maxUsdCents) return { error: `Between $${formatUsdCents(bounds.minUsdCents)} and $${formatUsdCents(bounds.maxUsdCents)} at a time.` };
    return { unit: 'usd', cents: a.cents, amount: formatUsdCents(a.cents) };
  }
  if (a.zats < bounds.minZats || a.zats > bounds.maxZats) return { error: `Between ${formatZec(bounds.minZats)} and ${formatZec(bounds.maxZats)} ZEC at a time.` };
  return { unit: 'zec', zats: a.zats, amount: formatZec(a.zats) };
}

const LIMIT_TEXT = {
  sender_rate_limited: "That's a lot of sends in one hour. Try again later.",
  sender_daily_cap: "That's over what one person can send in a day here. Try a smaller amount, or tomorrow.",
  global_daily_cap: 'ZecDrop reached its limit for today. Try again tomorrow.',
  open_requests_at_once: 'You have 3 sends you haven\'t paid yet. Pay one of them first, or let it run out (24 hours).',
  open_requests_daily: "You started 10 sends today that weren't paid. Try again tomorrow.",
};

const button = (style, label, rest) => ({ type: 2, style, label, ...rest });
const row = (...components) => [{ type: 1, components }];

export function createDiscordBot({ api, guard, state, status, requestKey, host, network = 't', bounds = DEFAULT_BOUNDS, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 5000, log = () => {} }) {
  assertHost(host);
  const posting = new Set(); // posts being made now: a stop waits for them (settle)
  let stopping = false;
  const watching = new Map(); // request id -> { until, token }: this process waits for its money
  const privately = (i, content, components = []) => api.respond(i, 4, { flags: EPHEMERAL, content, components, allowed_mentions: { parse: [] } });
  const postButton = (r) => button(2, 'Post it', { custom_id: `post:${r.p}:${r.to}:${r.e}` });

  async function onInteraction(i) {
    try {
      if (i.type === 2 && i.data?.name === 'zec') return await onSend(i);
      if (i.type === 3 && String(i.data?.custom_id).startsWith('post:')) return await onPostIt(i);
    } catch (e) {
      log({ event: 'error', id: i.id, message: String(e?.message || e) });
    }
  }

  /** Open requests: the site is asked only when the sender is at a limit, all at once (Discord gives 3 seconds). */
  async function roomForRequest(sender) {
    const v = guard.checkOpenRequests(sender);
    if (v.ok) return v;
    await Promise.all(guard.openRequests(sender).map(async (r) => {
      const st = await status.read(r.p, r.e);
      if (st && st.status !== 'open') guard.markRequestDone(sender, r.p);
    }));
    return guard.checkOpenRequests(sender);
  }

  async function onSend(i) {
    const user = i.member?.user ?? i.user;
    const opts = Object.fromEntries((i.data.options?.[0]?.options ?? []).map((o) => [o.name, o.value]));
    const target = i.data.resolved?.users?.[opts.to];
    if (!user?.id || !target?.id) return privately(i, 'Pick who gets it from the list.');
    if (target.id === user.id) return privately(i, "That's you. Pick someone else.");
    if (target.bot) return privately(i, "That's an app, and apps can't claim. Pick a person.");
    // In a server that did not add ZecDrop and that keeps such apps private, nobody but the sender would ever see the
    // message: say so before any money is sent.
    const chat = i.context !== 0 ? 'dm' : i.authorizing_integration_owners?.['0'] ? 'server_with_app' : 'server_without_app';
    const mayShow = chat !== 'server_without_app' || (BigInt(i.member?.permissions ?? 0) & USE_EXTERNAL_APPS) !== 0n;
    if (!mayShow) {
      log({ event: 'refused_hidden', chat });
      return privately(i, `This server hides messages from apps people bring themselves, so <@${target.id}> wouldn't see it here. Use \`/zec send\` in a DM with them.`);
    }
    const amt = readCommandAmount(opts.amount, bounds);
    if (amt.error) return privately(i, amt.error);
    const from = `d${user.id}`;
    const verdict = guard.checkReply(from, amt);
    const room = verdict.ok ? await roomForRequest(from) : verdict;
    if (!room.ok) return privately(i, LIMIT_TEXT[room.reason] ?? 'Not right now. Try again later.');

    const r = { p: `d${i.id}`, from, to: `d${target.id}`, e: Math.floor(now() / 1000) + REQUEST_TTL_SEC };
    const h = DISCORD_NAME_RE.test(target.username ?? '') ? target.username : null;
    const fragment = signRequest(requestKey, { n: network, p: r.p, from: r.from, to: r.to, h, a: amt.amount, u: amt.unit, e: r.e });
    guard.commitReply(from, amt);
    guard.commitRequest(from, r.p, r.e);
    state.save(guard);
    const what = amt.unit === 'usd' ? `$${amt.amount} of testnet ZEC` : `${amt.amount} testnet ZEC`;
    const reply = privately(i, `Send ${what} to <@${target.id}>. Pay on the page and keep it open: once the money is seen, I tell them here. If that takes over 15 minutes, tap Post it.`,
      row(button(5, 'Pay', { url: buildRequestLink({ host, fragment, postId: r.p }) }), postButton(r)));
    try {
      await reply;
    } catch (e) {
      // Discord refused the answer (most often: it came after 3 seconds), so the sender has no link: it costs them nothing.
      // Without a status the answer may have arrived, and the request stands.
      if (e.status) {
        guard.undoRequest(from, r.p, amt);
        state.save(guard);
      }
      throw e;
    }
    log({ event: 'request', id: r.p, chat });
    watch(r, i.token).catch((e) => log({ event: 'error', id: r.p, message: String(e?.message || e) }));
  }

  async function onPostIt(i) {
    const user = i.member?.user ?? i.user;
    const m = /^post:(d[1-9]\d{0,19}):(d[1-9]\d{0,19}):([1-9]\d{0,10})$/.exec(i.data.custom_id);
    if (!m || !user?.id) return privately(i, "I can't read this button anymore. Use /zec send again.");
    // Discord shows the button to the sender alone, and gives back the custom_id it was sent with.
    const r = { p: m[1], from: `d${user.id}`, to: m[2], e: Number(m[3]) };
    const st = await status.read(r.p, r.e);
    if (state.hasReplied(r.p)) {
      return privately(i, `It's posted already.${CARD_RE.test(st?.card ?? '') ? ` If you don't see it here, send <@${r.to.slice(1)}> this link, only they can open it: https://${host}/d/${st.card}` : ''}`);
    }
    if (!st) return privately(i, "I can't reach ZecDrop's site just now. Try again in a minute.");
    if (st.paid) {
      await api.respond(i, 6);
      return post(r, st.card, i.token);
    }
    if (st.status === 'expired') return privately(i, 'This one ran out after 24 hours, unpaid. Use /zec send again.');
    await privately(i, st.status === 'sent'
      ? "The money isn't in a block yet. Keep the payment page open; I post here as soon as it's seen."
      : "It isn't paid yet. Tap Pay first; I post here as soon as the money is seen.");
    watch(r, i.token, { editable: false }).catch((e) => log({ event: 'error', id: r.p, message: String(e?.message || e) }));
  }

  /** Waits for the money as long as `token` can still speak, then posts. A newer token for the same request takes over. */
  async function watch(r, token, { editable = true } = {}) {
    const mine = { token };
    watching.set(r.p, mine);
    const until = now() + WATCH_MS;
    try {
      while (now() < until) {
        await sleep(pollMs);
        if (watching.get(r.p) !== mine || state.hasReplied(r.p)) return;
        const st = await status.read(r.p, r.e);
        if (watching.get(r.p) !== mine) return;
        if (st?.paid) return await post(r, st.card, token, { editable });
      }
    } finally {
      if (watching.get(r.p) === mine) watching.delete(r.p);
    }
  }

  /** The message in the chat: at most once per request, and only counted when others can really see it. */
  function post(...args) {
    const p = postOnce(...args).finally(() => posting.delete(p));
    posting.add(p);
    return p;
  }

  async function postOnce(r, card, token, { editable = true } = {}) {
    if (!CARD_RE.test(card ?? '')) throw new Error('the site named no card');
    if (stopping || state.hasReplied(r.p)) return;
    state.markReplied(r.p);
    state.save(guard);
    const to = r.to.slice(1);
    const tell = (content, components = []) => (editable ? api.editReply(token, { content, components, allowed_mentions: { parse: [] } })
      : api.followUp(token, { flags: EPHEMERAL, content, components, allowed_mentions: { parse: [] } })).catch(() => {});
    let msg;
    try {
      msg = await api.followUp(token, {
        content: `<@${to}>, <@${r.from.slice(1)}> sent you testnet ZEC. Only you can open it: sign in with Discord.`,
        components: row(button(5, 'Open it', { url: `https://${host}/d/${card}` })),
        allowed_mentions: { users: [to] },
      });
    } catch (e) {
      if (e.status) {
        // Discord refused it, so nothing is in the chat: the button may try again.
        state.replied.delete(r.p);
        state.save(guard);
        await tell('Paid, but Discord refused my message here. Tap Post it to try again.', row(postButton(r)));
      } else await tell(`Paid. I couldn't tell whether my message got through. If it isn't here, send <@${to}> this link: https://${host}/d/${card}`);
      throw e;
    }
    guard.markRequestDone(r.from, r.p);
    state.save(guard);
    const seen = !(msg?.flags & EPHEMERAL);
    log({ event: 'posted', id: r.p, public: seen });
    await tell(seen ? `Paid and posted. Only <@${to}> can open it.`
      : `Paid, but this chat hides my messages from everyone else. Send <@${to}> this link yourself, only they can open it: https://${host}/d/${card}`);
  }

  /** Before a stop: starts no new post, and waits (at most `ms`) for those under way, which a restart would swallow. */
  function settle(ms) {
    stopping = true;
    return Promise.race([Promise.allSettled([...posting]), new Promise((r) => setTimeout(r, ms))]);
  }

  return { onInteraction, settle, watching };
}
