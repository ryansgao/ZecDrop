// One-tap signed requests (FORMAT-v1 6.1, design 1.3) and the new per-sender limits (design 4.4): help replies,
// "stop", open requests 3 at once / 10 a day, 10 replies an hour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBot } from '../src/bot.js';
import { loadConfig } from '../src/config.js';
import { isStopCommand, parseCommand } from '../src/grammar.js';
import { SpendGuard } from '../src/limits.js';
import {
  REQUEST_TAG, buildRequestLink, createRequestKeyFile, loadRequestKey, parseRequest, privateKeyFromSeed, publicKeyFromRaw,
  publicKeyHex, requestMessage, signRequest, verifyRequest,
} from '../src/request.js';
import { FileState, MemoryState } from '../src/state.js';
import { createStatusClient } from '../src/status.js';
import { MockXClient } from '../src/xclient.js';

// Shared vector (also pinned in services/attestor/test/requests.test.mjs and FORMAT-v1 6.1).
const SEED = new Uint8Array(32).map((_, i) => i + 1);
const VECTOR_PUB = '79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664';
const VECTOR_VALUES = { n: 't', p: '1867000000000000001', from: '1234', to: '5678', h: 'bob', a: '10', u: 'usd', e: 1797240000 };
const VECTOR = 'v=1&n=t&p=1867000000000000001&from=1234&to=5678&h=bob&a=10&u=usd&e=1797240000&sig=k75FfsUyNAzMztw4wj3SNDFEWvFoYyNC0Os-auGGXIQWPV0CMyGpAtsrtuyS2qqbxOmpCu7oRzo-sWn8wk1HCA';
const KEY = privateKeyFromSeed(SEED);
const PUB = publicKeyFromRaw(VECTOR_PUB);

const BOT = '100';
const SENDER = '200';
const ALICE = '201';
const T0 = Date.UTC(2026, 11, 13, 12);
const LINK_RE = /^Tap to confirm\. Only you can approve it\. https:\/\/zec\.example\/r\/([1-9][0-9]*)#(v=1&[^\s]+)$/;

test('encoding: shared vector; Node crypto, WebCrypto (as a browser) and the parser agree', async () => {
  assert.equal(publicKeyHex(KEY), VECTOR_PUB);
  assert.equal(signRequest(KEY, VECTOR_VALUES), VECTOR);
  assert.deepEqual(verifyRequest(PUB, VECTOR), VECTOR_VALUES);
  assert.deepEqual(verifyRequest(PUB, `#${VECTOR}`), VECTOR_VALUES);
  // A browser checks the same bytes with WebCrypto Ed25519 (the /r page: no third-party script).
  const fields = VECTOR.slice(0, VECTOR.indexOf('&sig='));
  const sig = Buffer.from(VECTOR.slice(VECTOR.indexOf('&sig=') + 5), 'base64url');
  const wk = await crypto.subtle.importKey('raw', Buffer.from(VECTOR_PUB, 'hex'), { name: 'Ed25519' }, false, ['verify']);
  const msg = new Uint8Array([...new TextEncoder().encode(REQUEST_TAG), 0, ...new TextEncoder().encode(fields)]);
  assert.equal(await crypto.subtle.verify({ name: 'Ed25519' }, wk, sig, msg), true);
  assert.deepEqual(requestMessage(fields), Buffer.from(msg));
  // No handle, ZEC unit.
  const z = signRequest(KEY, { n: 't', p: '9', from: '1', to: '2', a: '0.05', u: 'zec', e: 1797240000 });
  assert.match(z, /^v=1&n=t&p=9&from=1&to=2&a=0\.05&u=zec&e=1797240000&sig=[A-Za-z0-9_-]{86}$/);
  assert.equal(verifyRequest(PUB, z).h, null);
  assert.equal(buildRequestLink({ host: 'zec.example', fragment: z, postId: '9' }), `https://zec.example/r/9#${z}`);
});

test('strict: any edit, reorder, extra key or non-canonical value is refused; another key does not verify', () => {
  const fields = VECTOR.slice(0, VECTOR.indexOf('&sig='));
  const sig = VECTOR.slice(VECTOR.indexOf('&sig='));
  const edits = [
    VECTOR.replace('to=5678', 'to=6666'), VECTOR.replace('a=10', 'a=11'), VECTOR.replace('u=usd', 'u=zec'),
    VECTOR.replace('h=bob', 'h=mallory'), VECTOR.replace('e=1797240000', 'e=1797240001'), VECTOR.replace('from=1234', 'from=1235'),
  ];
  for (const e of edits) assert.equal(verifyRequest(PUB, e), null, e);
  const malformed = [
    fields.split('&').reverse().join('&') + sig, // order
    `${fields}&x=1${sig}`, `${VECTOR}&x=1`, `${fields}&h=bob${sig}`, // extra / repeated keys
    VECTOR.replace('v=1', 'v=2'), VECTOR.replace('n=t', 'n=m'), VECTOR.replace('a=10', 'a=10.0'), VECTOR.replace('a=10', 'a=010'),
    VECTOR.replace('a=10&u=usd', 'a=10.505&u=usd'), VECTOR.replace('a=10&u=usd', 'a=0.050&u=zec'), VECTOR.replace('to=5678', 'to=1234'),
    VECTOR.replace('to=5678', 'to=05678'), VECTOR.replace('h=bob', 'h=bob!'), VECTOR.replace('e=1797240000', 'e=1.5'),
    VECTOR.replace('u=usd', 'u=eur'), VECTOR.slice(0, -1), VECTOR.slice(0, -2) + 'A_', fields, '', 'x'.repeat(600),
  ];
  for (const m of malformed) assert.equal(parseRequest(m), null, m);
  assert.equal(verifyRequest(publicKeyFromRaw(Buffer.alloc(32, 7).toString('hex')), VECTOR), null, 'another key');
  assert.throws(() => signRequest(KEY, { ...VECTOR_VALUES, n: 'm' }), /network/);
  assert.throws(() => signRequest(KEY, { ...VECTOR_VALUES, to: '1234' }), /same account/);
});

test('grammar in signed mode: USD forms read as cents and pass through; a currency sign fixes the unit; bounds $1..$500', () => {
  const opts = { botHandle: 'zecdrop', minZats: 100_000n, maxZats: 100_000_000n, usd: true };
  const p = (t) => parseCommand(t, opts);
  const usd = (t, amount, handle = null) => assert.deepEqual(p(t), { ok: true, unit: 'usd', cents: BigInt(Math.round(Number(amount) * 100)), amount, handle }, t);
  usd('@zecdrop send @bob $10', '10', 'bob');
  usd('@zecdrop $10.50', '10.5');
  usd('@zecdrop $1.05 @bob', '1.05', 'bob');
  usd('@zecdrop 10$', '10');
  usd('@zecdrop tip 10 usd', '10');
  usd('@zecdrop 10USD to @bob', '10', 'bob');
  usd('@zecdrop pay 5 dollars', '5');
  usd('@zecdrop send @carol $10 zcash', '10', 'carol');
  assert.equal(p('@zecdrop send @bob 0.05').unit, 'zec');
  for (const [t, reason] of Object.entries({
    '@zecdrop $10 zec': 'bad_amount', '@zecdrop $10 taz': 'bad_amount', '@zecdrop $10.505': 'bad_amount', '@zecdrop $': 'bad_amount',
    '@zecdrop $1,000': 'bad_amount', '@zecdrop 10.505 usd': 'bad_amount', '@zecdrop 0.05 $1': 'two_amounts',
    '@zecdrop $0.99': 'amount_out_of_bounds', '@zecdrop $500.01': 'amount_out_of_bounds', '@zecdrop 0.05 not $5': 'ambiguous_trailing',
  })) assert.deepEqual(p(t), { ok: false, reason }, t);
  assert.equal(p('@zecdrop $500').amount, '500');
  assert.equal(p('@zecdrop $1').amount, '1');
});

test('stop words: only the whole visible text, mentions taken out', () => {
  for (const t of ['stop', 'STOP', 'Stop.', '@zecdrop stop', '@zecdrop STOP!', 'unsubscribe', 'opt out', '@zecdrop @bob stop']) assert.ok(isStopCommand(t), t);
  for (const t of ['stop sending me this', 'please stop', '@zecdrop send @bob 1', 'stopp', '', 'don\'t stop']) assert.ok(!isStopCommand(t), t);
  assert.ok(isStopCommand('@zecdrop stop', { displayRange: [9, 13] }), 'reply to the bot: the bot is in the hidden prefix');
});

function setup({ limits = {}, now = () => T0, signed = true, status = null, users = [{ id: '300', username: 'carol' }] } = {}) {
  const clock = { t: now() };
  const client = new MockXClient({ users: [...users, { id: ALICE, username: 'alice' }] });
  const state = new MemoryState({ sinceId: '1' });
  const guard = new SpendGuard(limits, { now: () => clock.t });
  const bot = createBot({ client, botUserId: BOT, botHandle: 'zecdrop', host: 'zec.example', state, guard, requestKey: signed ? KEY : null, status });
  return { client, state, guard, bot, clock };
}
let nextId = 1_867_000_000_000_000_000n;
const mention = (text, extra = {}) => ({ id: String(nextId++), text, author_id: SENDER, in_reply_to_user_id: ALICE, ...extra });

test('signed reply: fixed words + /r/<post id>#<signed request>; ids from the mention; USD passes through unconverted', async () => {
  const { bot, client, clock } = setup();
  const m1 = mention('@zecdrop send @carol $10');
  const r1 = await bot.handleMention(m1);
  assert.equal(r1.action, 'replied');
  assert.equal(r1.kind, 'request');
  const [, path, frag] = LINK_RE.exec(client.posted[0].text);
  assert.equal(path, m1.id);
  const req = verifyRequest(PUB, frag);
  assert.deepEqual(req, { n: 't', p: m1.id, from: SENDER, to: '300', h: 'carol', a: '10', u: 'usd', e: Math.floor(clock.t / 1000) + 86400 });
  assert.deepEqual(client.posted[0].excludeReplyUserIds, ['300']);
  // The text names no one and no amount; only the link carries them (signed, not hidden).
  const words = client.posted[0].text.slice(0, client.posted[0].text.indexOf('https://'));
  for (const bad of ['carol', '10', '$', '@']) assert.ok(!words.includes(bad), bad);
  // Reply-target recipient: its handle from the mention page's users labels the page.
  const r2 = await bot.handleMention(mention('@zecdrop tip 0.05 zec', { in_reply_to_username: 'alice' }));
  assert.equal(r2.kind, 'request');
  const req2 = verifyRequest(PUB, LINK_RE.exec(client.posted[1].text)[2]);
  assert.deepEqual([req2.to, req2.h, req2.a, req2.u], [ALICE, 'alice', '0.05', 'zec']);
  // A recipient id from the post's own mention entity: no lookup.
  // (handleMention takes the client's normalised post: mention_ids is entities.mentions by handle.)
  await bot.handleMention(mention('@zecdrop send @dave 0.01', { mention_ids: { dave: '400' } }));
  assert.equal(verifyRequest(PUB, LINK_RE.exec(client.posted[2].text)[2]).to, '400');
  assert.ok(!client.calls.some((c) => c.op === 'lookup' && c.username === 'dave'));
});

test('no request key: today\'s /s reply (step 1 keeps working), USD refused with the ZEC help example', async () => {
  const { bot, client } = setup({ signed: false });
  const r = await bot.handleMention(mention('@zecdrop send @carol 0.05'));
  assert.equal(r.kind, 'send_link');
  assert.ok(client.posted[0].text.endsWith('https://zec.example/s#to=300&a=0.05&from=200'));
  const h = await bot.handleMention(mention('@zecdrop send @carol $10'));
  assert.equal(h.action, 'help');
  assert.equal(client.posted[1].text, "I didn't understand that. Try: @zecdrop send @<name> 0.01");
});

test('signed mode without a recipient id: ZEC falls back to the /s h= link; USD is not answered (the /s link carries ZEC only)', async () => {
  const { bot, client } = setup({ users: [] });
  client.lookupUserByUsername = async () => {
    throw new Error('X down');
  };
  const r = await bot.handleMention(mention('@zecdrop send @erin 0.05'));
  assert.equal(r.kind, 'send_link');
  assert.ok(client.posted[0].text.endsWith('/s#h=erin&a=0.05&from=200'));
  const u = await bot.handleMention(mention('@zecdrop send @erin $5'));
  assert.deepEqual(u, { action: 'ignored', reason: 'usd_needs_recipient_id' });
  assert.equal(client.posted.length, 1);
});

test('help reply: fixed template, no link, nothing echoed; one per sender per UTC day; not for non-commands', async () => {
  const { bot, client, clock } = setup();
  const r = await bot.handleMention(mention('@zecdrop send @mallory 1,000,000 https://evil.example', { mention_ids: { mallory: '666' } }));
  assert.equal(r.action, 'help');
  assert.equal(client.posted[0].text, "I didn't understand that. Try: @zecdrop send @<name> $5");
  assert.ok(!/https?:|mallory|evil|1,000/.test(client.posted[0].text));
  assert.deepEqual(client.posted[0].excludeReplyUserIds.sort(), [ALICE, '666'].sort(), 'notifies no one but the sender');
  assert.deepEqual(await bot.handleMention(mention('@zecdrop send five')), { action: 'ignored', reason: 'bad_amount' });
  assert.deepEqual(await bot.handleMention(mention('@alice nice', { display_text_range: [7, 11] })), { action: 'ignored', reason: 'not_summoned' });
  assert.equal(client.posted.length, 1);
  clock.t += 24 * 60 * 60 * 1000; // next UTC day
  assert.equal((await bot.handleMention(mention('@zecdrop send five'))).action, 'help');
  assert.equal(client.posted.length, 2);
});

test('casual mentions are not commands: no help reply (design 1.2 answers a rejected command, not praise)', async () => {
  const { bot, client } = setup();
  for (const text of ['thanks @zecdrop', 'shoutout to @zecdrop!', '@zecdrop is so cool', 'gm @zecdrop 👋', '@zecdrop @carol check this out', '@zecdrop @zecdrop']) {
    const r = await bot.handleMention(mention(text));
    assert.deepEqual(r, { action: 'ignored', reason: 'not_a_command' }, text);
  }
  assert.equal(client.posted.length, 0);
  // A command that went wrong still gets the day's help: a verb first, or an amount in the first tokens.
  assert.equal((await bot.handleMention(mention('@zecdrop send @carol'))).action, 'help');
  const { bot: b2 } = setup();
  assert.equal((await b2.handleMention(mention('@zecdrop @carol 10k'))).action, 'help');
});

test('stop: never answered again (commands, help), kept across a restart; others still answered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-stop-'));
  try {
    const path = join(dir, 'state.json');
    const client = new MockXClient({ users: [{ id: '300', username: 'carol' }] });
    let state = new FileState(path);
    state.sinceId = '1';
    const mk = (s) => createBot({ client, botUserId: BOT, botHandle: 'zecdrop', host: 'zec.example', state: s, guard: new SpendGuard({}, { now: () => T0 }), requestKey: KEY });
    let bot = mk(state);
    // A reply to the bot's reply: "@zecdrop" only in the hidden prefix.
    assert.deepEqual(await bot.handleMention(mention('@zecdrop stop', { display_text_range: [9, 13] })), { action: 'stopped' });
    assert.equal(client.posted.length, 0, 'no confirmation reply either');
    state = new FileState(path); // restart
    bot = mk(state);
    assert.deepEqual(await bot.handleMention(mention('@zecdrop send @carol $5')), { action: 'ignored', reason: 'sender_stopped' });
    assert.deepEqual(await bot.handleMention(mention('@zecdrop five')), { action: 'ignored', reason: 'sender_stopped' });
    assert.equal(client.posted.length, 0);
    assert.equal((await bot.handleMention(mention('@zecdrop send @carol $5', { author_id: '202' }))).action, 'replied');
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).stopped, [SENDER]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('open requests: 3 at once, released when the site says sent or expired; 10 not confirmed a day; status down = still open', async () => {
  const answers = new Map(); // post id -> status
  const asked = [];
  const status = { get: async (p, e) => (asked.push([p, e]), answers.get(p) ?? 'open') };
  const { bot, client, clock, guard } = setup({ status });
  const send = (extra) => bot.handleMention(mention('@zecdrop send @carol $1', extra));
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await send()).replyId && client.posted.at(-1).inReplyToPostId);
  assert.equal(asked.length, 0, 'the site is asked only at the limit');
  assert.deepEqual(await send(), { action: 'ignored', reason: 'open_requests_at_once' });
  assert.equal(asked.length, 3);
  assert.ok(asked.every(([, e]) => e === Math.floor(T0 / 1000) + 86400));
  answers.set(ids[0], 'sent');
  assert.equal((await send()).action, 'replied', 'a sent request frees a slot');
  assert.equal(client.posted.length, 4);
  // A status service that fails keeps them open (no extra reply).
  status.get = async () => null;
  assert.deepEqual(await send(), { action: 'ignored', reason: 'open_requests_at_once' });
  // Expiry frees them without asking.
  clock.t += 24 * 60 * 60 * 1000 + 1000;
  assert.equal((await send()).action, 'replied');
  // 10 not confirmed in one UTC day: mark each sent as it goes so "at once" never binds.
  const g = setup({ status: { get: async () => 'sent' }, limits: { perSenderPerHour: 99 } });
  let replied = 0;
  for (let i = 0; i < 12; i++) if ((await g.bot.handleMention(mention('@zecdrop send @carol $1'))).action === 'replied') replied += 1;
  assert.equal(replied, 12, 'confirmed requests never count');
  const h = setup({ limits: { openRequestsAtOnce: 99, perSenderPerHour: 99 } });
  const out = [];
  for (let i = 0; i < 11; i++) out.push((await h.bot.handleMention(mention('@zecdrop send @carol $1'))).reason ?? 'replied');
  assert.deepEqual(out.slice(9), ['replied', 'open_requests_daily']);
  assert.ok(guard.toJSON().requests[SENDER].length >= 1, 'open requests persist with the state');
});

test('replies per sender: 10 an hour, counting help replies', async () => {
  const { bot } = setup({ limits: { openRequestsAtOnce: 99, openRequestsPerDay: 99 } });
  const out = [];
  out.push((await bot.handleMention(mention('@zecdrop send five'))).action);
  for (let i = 0; i < 10; i++) out.push((await bot.handleMention(mention('@zecdrop send @carol 0.01'))).reason ?? 'replied');
  assert.equal(out[0], 'help');
  assert.deepEqual(out.slice(1), [...Array(9).fill('replied'), 'sender_rate_limited']);
});

test('USD value caps: $500 a sender a day, counted apart from ZEC', async () => {
  const { bot } = setup({ limits: { openRequestsAtOnce: 99, openRequestsPerDay: 99 } });
  assert.equal((await bot.handleMention(mention('@zecdrop send @carol $500'))).action, 'replied');
  assert.deepEqual(await bot.handleMention(mention('@zecdrop send @carol $1')), { action: 'ignored', reason: 'sender_daily_cap' });
  assert.equal((await bot.handleMention(mention('@zecdrop send @carol 0.5'))).action, 'replied', 'ZEC has its own cap');
});

test('config: request key path, network, status URL; a set but bad key path refuses the start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-cfg-'));
  try {
    assert.equal(loadConfig({}).requestKey, null);
    assert.equal(loadConfig({}).statusUrl, null, 'mock: no status calls');
    const kp = join(dir, 'k.pem');
    const pub = createRequestKeyFile(kp);
    assert.equal(statSync(kp).mode & 0o777, 0o600);
    assert.throws(() => createRequestKeyFile(kp), /refusing to replace/);
    assert.equal(publicKeyHex(loadConfig({ BOT_REQUEST_KEY_PATH: kp }).requestKey), pub);
    assert.equal(publicKeyHex(loadRequestKey(kp)), pub);
    assert.throws(() => loadConfig({ BOT_REQUEST_KEY_PATH: join(dir, 'missing.pem') }), /cannot read/);
    writeFileSync(join(dir, 'bad.pem'), 'not a key');
    assert.throws(() => loadConfig({ BOT_REQUEST_KEY_PATH: join(dir, 'bad.pem') }), /not a PEM/);
    assert.throws(() => loadConfig({ BOT_NETWORK: 'm' }), /BOT_NETWORK/);
    assert.equal(loadConfig({ BOT_REQUEST_STATUS_URL: 'https://zec.example/api/attestor/requests' }).statusUrl, 'https://zec.example/api/attestor/requests');
    assert.throws(() => loadConfig({ BOT_REQUEST_STATUS_URL: 'http://evil.example/' }), /https/);
    // keygen script: prints the public key, never replaces the file
    const bin = fileURLToPath(new URL('../bin/request-keygen.mjs', import.meta.url));
    const k2 = join(dir, 'sub', 'k2.pem');
    const a = spawnSync(process.execPath, [bin, k2], { encoding: 'utf8' });
    assert.equal(a.status, 0);
    const pub2 = /BOT_REQUEST_PUBKEY=([0-9a-f]{64})/.exec(a.stdout)[1];
    assert.match(a.stdout, /^new request key/);
    const b = spawnSync(process.execPath, [bin, k2], { encoding: 'utf8' });
    assert.match(b.stdout, /^existing request key/);
    assert.equal(/BOT_REQUEST_PUBKEY=([0-9a-f]{64})/.exec(b.stdout)[1], pub2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('status client: asks GET <base>/<post id>?e=<expiry>; anything odd is null', async () => {
  const seen = [];
  const fetch = async (url) => {
    seen.push(url);
    if (url.includes('/9?')) return Response.json({ status: 'sent', card: 'x' });
    if (url.includes('/8?')) return Response.json({ status: 'weird' });
    if (url.includes('/7?')) return new Response('no', { status: 503 });
    throw new Error('net down');
  };
  const s = createStatusClient({ base: 'https://zec.example/api/attestor/requests/', fetch });
  assert.equal(await s.get('9', 1797240000), 'sent');
  assert.equal(seen[0], 'https://zec.example/api/attestor/requests/9?e=1797240000');
  assert.equal(await s.get('8', 1), null);
  assert.equal(await s.get('7', 1), null);
  assert.equal(await s.get('6', 1), null);
  assert.equal(await s.get('../x', 1), null);
  assert.throws(() => createStatusClient({ base: 'http://zec.example/' }), /https/);
});

test('RealXClient: the replied-to author\'s handle comes from includes.users (labels the confirm page)', async () => {
  const { RealXClient } = await import('../src/xclient.js');
  const { StaticAuth } = await import('../src/auth.js');
  const fetch = async () => Response.json({
    data: [{ id: '20', text: '@zecdrop tip $5', author_id: '5', in_reply_to_user_id: '6' }],
    includes: { users: [{ id: '5', username: 'sender' }, { id: '6', username: 'Bob_1' }] },
    meta: { newest_id: '20' },
  });
  const c = new RealXClient({ auth: new StaticAuth('t'), botUserId: BOT, fetch, maxPages: 1 });
  const { posts } = await c.getMentions({ sinceId: '19' });
  assert.equal(posts[0].in_reply_to_username, 'Bob_1');
  assert.equal(posts[0].author_username, 'sender');
});

test('dev key: the published test key matches its pinned public key (services/dev.mjs, the web e2e tests)', async () => {
  const { DEV_REQUEST_PUBKEY, devRequestKey } = await import('../src/dev-key.js');
  assert.equal(publicKeyHex(devRequestKey()), DEV_REQUEST_PUBKEY);
});
