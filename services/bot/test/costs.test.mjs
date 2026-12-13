// Prices (notes/bot-x-facts-2026-12-13.md), the recipient id path (mention entity -> lookup -> h=), polling cost,
// bootstrap, and 429 backoff.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StaticAuth } from '../src/auth.js';
import { DEFAULT_POLL_MS, createBot } from '../src/bot.js';
import { DEFAULT_LIMITS, SpendGuard } from '../src/limits.js';
import { DEFAULT_HOST, buildReplyText, buildSendLink } from '../src/reply.js';
import { MemoryState } from '../src/state.js';
import { MockXClient, RealXClient, XApiError } from '../src/xclient.js';

const BOT = '100';
const SENDER = '200';
const ALICE = '201';
let nextId = 50_000;
const mention = (text, extra = {}) => ({ id: String(nextId++), text, author_id: SENDER, in_reply_to_user_id: ALICE, ...extra });

function setup({ limits = {}, client = new MockXClient({ users: [{ id: '300', username: 'carol' }] }), log } = {}) {
  const state = new MemoryState({ sinceId: '1' });
  const guard = new SpendGuard(limits, { now: () => Date.UTC(2026, 11, 13, 12) });
  const bot = createBot({ client, botUserId: BOT, botHandle: 'zecdrop', host: 'zec.example', state, guard, log });
  return { client, state, guard, bot };
}

test('defaults match the X facts file: reply $0.01, user read $0.010, mention read $0.005 (owned $0.001), poll 15 s, live host', () => {
  assert.equal(DEFAULT_LIMITS.replyCostMicroUsd, 10_000);
  assert.equal(DEFAULT_LIMITS.userReadCostMicroUsd, 10_000);
  assert.equal(DEFAULT_LIMITS.mentionReadCostMicroUsd, 5_000);
  assert.equal(DEFAULT_LIMITS.dailyBudgetMicroUsd, 5_000_000);
  assert.equal(DEFAULT_POLL_MS, 15_000);
  assert.equal(DEFAULT_HOST, 'zecdrop.ships.sh');
});

test('reply link: to=<id> when an id is known, h=<handle> only when not; wording follows the send page', () => {
  assert.equal(buildSendLink({ host: DEFAULT_HOST, to: '201', handle: 'bob', zats: 1_000_000n, from: '200' }), 'https://zecdrop.ships.sh/s#to=201&a=0.01&from=200');
  assert.equal(buildSendLink({ host: DEFAULT_HOST, handle: 'Bob_1', zats: 1_000_000n, from: '200' }), 'https://zecdrop.ships.sh/s#h=Bob_1&a=0.01&from=200');
  assert.throws(() => buildSendLink({ host: DEFAULT_HOST, zats: 1n, from: '200' }), /no recipient/);
  assert.throws(() => buildSendLink({ host: DEFAULT_HOST, handle: 'bad-handle', zats: 1n, from: '200' }));
  const text = buildReplyText({ host: DEFAULT_HOST, to: '201', zats: 1_000_000n, from: '200' });
  assert.equal(text, 'Send ZEC · ZecDrop: 0.01 testnet ZEC. Only the X account you pick can open it. The card key is made on your device; this bot never sees it. https://zecdrop.ships.sh/s#to=201&a=0.01&from=200');
});

test('empty poll costs nothing; mentions bill per post plus included users', async () => {
  const client = new MockXClient();
  const { bot, guard } = setup({ client });
  await bot.pollOnce();
  assert.equal(guard.spentMicroUsd, 0, 'empty poll: $0');
  client.getMentions = async () => ({ posts: [], newestId: null, includedUsers: 0 });
  for (let i = 0; i < 100; i++) await bot.pollOnce();
  assert.equal(guard.spentMicroUsd, 0, '100 empty polls: still $0');
  client.getMentions = async () => ({ posts: [mention('gm'), mention('hi')], newestId: null, includedUsers: 3 });
  await bot.pollOnce();
  assert.equal(guard.spentMicroUsd, 2 * 5_000 + 3 * 10_000);
});

test('owned-app mention price and budget gate before polling', async () => {
  const guard = new SpendGuard({ mentionReadCostMicroUsd: 1_000, dailyBudgetMicroUsd: 1_500 });
  assert.equal(guard.canRead(), true);
  guard.chargeMentionPage({ posts: 1 });
  assert.equal(guard.canRead(), false, '1,000 + 1,000 > 1,500');
});

test('recipient id: mention entity first (no lookup), then a $0.010 lookup, then h= when no id can be had', async () => {
  const { bot, client, guard } = setup({ limits: { perSenderPerHour: 99 } });
  // 1. entity carries the id: no lookup, no lookup cost
  const r1 = await bot.handleMention({ ...mention('@zecdrop send @Carol 0.01'), mention_ids: { carol: '300' } });
  assert.equal(r1.recipientId, '300');
  assert.equal(r1.idSource, 'mention_entity');
  assert.ok(!client.calls.some((c) => c.op === 'lookup'));
  assert.equal(guard.spentMicroUsd, 10_000, 'reply only');
  // 2. no entity id: one lookup, charged
  const r2 = await bot.handleMention(mention('@zecdrop send @carol 0.01'));
  assert.equal(r2.idSource, 'lookup');
  assert.equal(r2.recipientId, '300');
  assert.equal(guard.spentMicroUsd, 10_000 + 10_000 + 10_000);
  assert.ok(client.posted[1].text.includes('s#to=300&'));
  // 3. lookup errors: the link carries h=, no exclude list (no id), the reply still goes out
  client.lookupUserByUsername = async () => {
    throw new XApiError('user lookup', 503);
  };
  const r3 = await bot.handleMention(mention('@zecdrop 0.01 @Dave_2'));
  assert.equal(r3.idSource, 'handle_only');
  assert.ok(r3.text.endsWith(`s#h=Dave_2&a=0.01&from=${SENDER}`));
  assert.deepEqual(client.posted.at(-1).excludeReplyUserIds, []);
  // 4. X says no such user: ignored, nothing posted
  client.lookupUserByUsername = async () => null;
  assert.equal((await bot.handleMention(mention('@zecdrop 0.01 @ghost'))).reason, 'unknown_handle');
  assert.equal(client.posted.length, 3);
});

test('no budget for a lookup but enough for the reply: h= link, no lookup made', async () => {
  const { bot, client, guard } = setup({ limits: { dailyBudgetMicroUsd: 15_000 } });
  const r = await bot.handleMention(mention('@zecdrop 0.01 @carol'));
  assert.equal(r.idSource, 'handle_only');
  assert.ok(!client.calls.some((c) => c.op === 'lookup'));
  assert.equal(guard.spentMicroUsd, 10_000);
});

test('self-send and bot-as-recipient are caught on entity ids too', async () => {
  const { bot } = setup();
  assert.equal((await bot.handleMention({ ...mention('@zecdrop 0.01 @me'), mention_ids: { me: SENDER } })).reason, 'self_send');
  assert.equal((await bot.handleMention({ ...mention('@zecdrop 0.01 @zecdrop_x'), mention_ids: { zecdrop_x: BOT } })).reason, 'recipient_is_bot');
});

test('RealXClient: first run reads one page of 5 (bootstrap); since_id polls page; included users and entity ids are read', async () => {
  const urls = [];
  const fetch = async (url) => {
    const u = new URL(url);
    urls.push(u);
    return Response.json({
      data: [{ id: '20', text: '@zecdrop send @bob 0.01', author_id: '5', entities: { mentions: [{ start: 0, end: 8, username: 'zecdrop', id: BOT }, { start: 14, end: 18, username: 'Bob', id: '42' }, { start: 0, end: 1, username: 'x' }] } }],
      includes: { users: [{ id: '5' }, { id: '6' }] },
      meta: { newest_id: '20', next_token: 'more' },
    });
  };
  const c = new RealXClient({ auth: new StaticAuth('t'), botUserId: BOT, fetch });
  const b = await c.getMentions({ sinceId: null, bootstrap: true });
  assert.equal(urls.length, 1, 'bootstrap: one page even with next_token');
  assert.equal(urls[0].searchParams.get('max_results'), '5');
  assert.equal(urls[0].searchParams.get('since_id'), null);
  assert.equal(b.includedUsers, 2);
  assert.deepEqual(b.posts[0].mention_ids, { zecdrop: BOT, bob: '42' });
  urls.length = 0;
  await c.getMentions({ sinceId: '19' });
  assert.equal(urls.length, 5, 'follows next_token up to maxPages');
  assert.equal(urls[0].searchParams.get('since_id'), '19');
  assert.equal(urls[0].searchParams.get('max_results'), '100');
  assert.equal(urls[0].searchParams.get('expansions'), 'author_id,in_reply_to_user_id');
  assert.ok(urls[0].searchParams.get('post.fields').split(',').includes('entities'));
});

test('bot first run passes bootstrap to the client and replies to nothing', async () => {
  const client = new MockXClient({ mentions: [mention('@zecdrop 0.05')] });
  const seen = [];
  const orig = client.getMentions.bind(client);
  client.getMentions = (o) => (seen.push(o), orig(o));
  const state = new MemoryState();
  const bot = createBot({ client, botUserId: BOT, botHandle: 'zecdrop', host: 'zec.example', state });
  assert.deepEqual(await bot.pollOnce(), []);
  assert.equal(seen[0].bootstrap, true);
  assert.ok(state.sinceId);
  await bot.pollOnce();
  assert.equal(seen[1].bootstrap, false);
});

test('429: X_API error carries x-rate-limit-reset; runLoop waits until then instead of 15 s', async () => {
  const fetch = async () => new Response('{}', { status: 429, headers: { 'x-rate-limit-reset': '2000000000' } });
  const c = new RealXClient({ auth: new StaticAuth('t'), botUserId: BOT, fetch });
  const err = await c.getMentions({ sinceId: '1' }).catch((e) => e);
  assert.ok(err instanceof XApiError);
  assert.equal(err.status, 429);
  assert.equal(err.retryAt, 2_000_000_000_000);
  assert.equal(err.message, 'mentions: HTTP 429');

  const client = new MockXClient();
  let polls = 0;
  client.getMentions = async () => {
    polls++;
    throw Object.assign(new Error('mentions: HTTP 429'), { retryAt: 1_000 + 60_000 });
  };
  const { bot } = setup({ client });
  const waits = [];
  const realSetTimeout = globalThis.setTimeout;
  const ac = new AbortController();
  globalThis.setTimeout = (fn, ms) => {
    waits.push(ms);
    ac.abort();
    return realSetTimeout(fn, 0);
  };
  try {
    await bot.runLoop({ intervalMs: 15_000, signal: ac.signal, now: () => 1_000 });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.equal(polls, 1);
  assert.deepEqual(waits, [60_000]);
});
