// Discord accounts beside X ones (FORMAT-v1 rev 10): sign-in with Discord, `d<id>` account ids, Discord cards in the
// short-link and kept-card stores, Discord one-tap requests under their own bot key, and the "paid" mark.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { DropStore, canonicalDrop, checkedDropSender, dropPageLine, dropPreview } from '../src/drops.js';
import { computeIdentity, isAccountId } from '../src/identity.js';
import { KeepStore } from '../src/keeps.js';
import { RequestStore, parseRequest, requestMessage } from '../src/requests.js';
import { senderProofMessage, signSenderProof } from '../src/sender.js';
import { createAttestor } from '../src/server.js';
import { mintSession, readSession } from '../src/session.js';

const T0 = Date.UTC(2026, 11, 24, 12, 0, 0);
const PAGE = 'https://zec.example';
const BOB = '1570000000000000007';
const CMD = 'd1585946691356332115';
const DBOT = new Uint8Array(32).fill(3);
const XBOT = new Uint8Array(32).fill(4);
const G1 = bls12_381.G1.Point.BASE;
const G2 = bls12_381.G2.Point.BASE;
const appPk = () => { const k = 7n; return bytesToHex(G1.multiply(k).toBytes(true)) + bytesToHex(G2.multiply(k).toBytes(true)); };
const env = () => Buffer.from(new Uint8Array([2, ...randomBytes(16), ...G2.multiply(BigInt(2 + randomBytes(1)[0])).toBytes(true), ...randomBytes(72)])).toString('base64url');
const card = (from = 'ann.a') => `v=2&n=t&i=d&h=4800000&r=${env()}&a=0.01&from=${from}`;
const signReq = (seed, { p = CMD, from = 'd42', to = `d${BOB}`, h = 'bob_b', e = T0 / 1000 + 86400 } = {}) => {
  const f = `v=1&n=t&p=${p}&from=${from}&to=${to}&h=${h}&a=0.01&u=zec&e=${e}`;
  return `${f}&sig=${Buffer.from(ed25519.sign(requestMessage(f), seed)).toString('base64url')}`;
};

/** Discord as the attestor meets it: one code, one token, one account. */
function fakeDiscord({ id = BOB, username = 'bob_b', status = 200 } = {}) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/oauth2/token')) return Response.json({ access_token: 'dtoken', token_type: 'Bearer', scope: 'identify' });
    if (String(url).endsWith('/users/@me')) return Response.json({ id, username }, { status });
    throw new Error(`unexpected call ${url}`);
  };
  return Object.assign(f, { calls });
}

async function start(o = {}) {
  const clock = { t: T0 };
  const sk = ed25519.utils.randomSecretKey();
  const now = () => clock.t;
  const att = createAttestor({
    mode: 'mock', signingKey: sk, now, networks: ['t'], publicOrigin: PAGE,
    oauth: { clientId: 'xc', redirectUri: 'https://att.example/oauth/callback', returnOrigins: [PAGE] },
    discord: { clientId: 'dc', clientSecret: 'ds', redirectUri: 'https://att.example/oauth/discord/callback' },
    drops: new DropStore({ now }), keeps: new KeepStore({ now, key: new Uint8Array(32) }), requests: new RequestStore({ now }),
    botPublicKey: ed25519.getPublicKey(XBOT), discordBotPublicKey: ed25519.getPublicKey(DBOT), ...o,
  });
  const srv = att.server();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = async (path, body, cookie) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: PAGE, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json(), cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const signIn = async (id, handle) => (await post('/session/mock', { x_access_token: `mock:${id}`, handle, full: true })).cookie;
  return { att, sk, clock, base, post, signIn, close: () => srv.close() };
}
const start302 = async (s, path, params) => {
  const r = await fetch(`${s.base}${path}?${new URLSearchParams(params)}`, { redirect: 'manual' });
  const to = new URL(r.headers.get('location'));
  return { to, state: to.searchParams.get('state'), cookie: r.headers.get('set-cookie')?.split(';')[0] };
};
const back = async (s, path, q, cookie) => {
  const r = await fetch(`${s.base}${path}?${new URLSearchParams(q)}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  const u = new URL(r.headers.get('location'));
  return { u, hash: Object.fromEntries(new URLSearchParams(u.hash.slice(1))), cookies: r.headers.getSetCookie() };
};

test('sign-in with Discord attests the d identity for this card and leaves a d session', async () => {
  const fetchD = fakeDiscord();
  const s = await start({ fetch: fetchD });
  const salt = randomBytes(16);
  const a = await start302(s, '/oauth/discord/start', { return_to: `${PAGE}/c`, app_pk: appPk(), network: 't', salts: bytesToHex(salt) });
  assert.equal(a.to.origin + a.to.pathname, 'https://discord.com/oauth2/authorize');
  assert.deepEqual(['client_id', 'scope', 'response_type', 'code_challenge_method', 'redirect_uri'].map((k) => a.to.searchParams.get(k)),
    ['dc', 'identify', 'code', 'S256', 'https://att.example/oauth/discord/callback']);
  const b = await back(s, '/oauth/discord/callback', { code: 'c0de', state: a.state }, a.cookie);
  assert.equal(b.hash.x_id, `d${BOB}`);
  assert.equal(b.hash.i0, computeIdentity(`d${BOB}`, salt, 't'));
  assert.match(b.hash.i0, /^zcard:v1:t:d:/);
  const tok = fetchD.calls.find((c) => c.url.endsWith('/oauth2/token'));
  assert.equal(tok.init.headers.authorization, 'Basic ' + Buffer.from('dc:ds').toString('base64'));
  assert.ok(new URLSearchParams(tok.init.body).get('code_verifier').length >= 43);
  assert.ok(!JSON.stringify(b.hash).includes('dtoken'), 'the token stays here');
  const cookie = b.cookies.find((c) => c.includes('zecdrop_session')).split(';')[0];
  assert.deepEqual((await s.post('/session', {}, cookie)).body, { signed_in: true, x_id: `d${BOB}`, handle: 'bob_b', expires: T0 / 1000 + 30 * 86400 });
  const at = await s.post('/session/attest', { network: 't', salts: [bytesToHex(salt)], app_pk: appPk() }, cookie);
  assert.equal(at.body.attestations[0].identity, b.hash.i0);
  s.close();
});

test('errors name Discord; a state from one platform is not finished at the other; no client = 501', async () => {
  const s = await start({ fetch: fakeDiscord({ status: 500 }) });
  const go = () => start302(s, '/oauth/discord/start', { return_to: `${PAGE}/c`, signin: 'full' });
  let a = await go();
  assert.equal((await back(s, '/oauth/discord/callback', { error: 'access_denied', state: a.state }, a.cookie)).hash.error, 'discord_denied');
  a = await go();
  assert.equal((await back(s, '/oauth/discord/callback', { error: 'server_error', state: a.state }, a.cookie)).hash.error, 'discord_error');
  a = await go();
  assert.equal((await back(s, '/oauth/discord/callback', { code: 'c', state: a.state }, a.cookie)).hash.error, 'discord_error');
  a = await go();
  const crossed = await back(s, '/oauth/callback', { code: 'c', state: a.state }, a.cookie);
  assert.equal(crossed.hash.error, 'signin_expired');
  assert.ok(!crossed.cookies.some((c) => c.includes('zecdrop_session=ey')), 'no session from a crossed callback');
  s.close();
  const none = await start({ discord: null });
  assert.equal((await fetch(`${none.base}/oauth/discord/start?return_to=${PAGE}/c&signin=1`)).status, 501);
  none.close();
});

test('X account N and Discord account N are two accounts: sessions, sign-out, handles', () => {
  assert.ok(isAccountId('d7') && isAccountId('7') && !isAccountId('d07') && !isAccountId('dd7') && !isAccountId('d'));
  const key = new Uint8Array(32);
  const at = (xId, handle, cut) => readSession(key, mintSession(key, { xId, handle, nowMs: T0 }), T0 + 1, cut);
  assert.deepEqual([at('d7', 'a.b').xId, at('d7', 'a.b').handle, at('7', 'a.b').handle], ['d7', 'a.b', '']);
  const cutX = (id) => (id === '7' ? T0 : 0);
  assert.equal(at('7', 'a', cutX), null);
  assert.equal(at('d7', 'aa', cutX).xId, 'd7');
});

test('a Discord card: short link stored with i=d, the page says Discord, only a Discord proof names its sender', () => {
  const sk = ed25519.utils.randomSecretKey();
  const pub = ed25519.getPublicKey(sk);
  const fields = card('ann.a');
  const d = canonicalDrop(fields);
  assert.equal(d.fragment, fields);
  assert.equal(dropPreview(d.link, null).title, 'ZEC for one Discord account');
  assert.equal(dropPageLine(d.link, { handle: 'ann.a' }), '@ann.a sent 0.01 testnet ZEC to one Discord account');
  const signed = (fr, id, h) => canonicalDrop(`${fr}&p=${id}.5.${Buffer.from(signSenderProof(sk, id, h, 5, sha256(utf8ToBytes(fr)), 'real')).toString('base64url')}`);
  assert.deepEqual(checkedDropSender(signed(fields, 'd42', 'ann.a'), pub, 'real'), { xId: 'd42', handle: 'ann.a' });
  const plain = card('anna');
  assert.equal(checkedDropSender(signed(plain, '42', 'anna'), pub, 'real'), null, 'an X sign-in does not vouch for a Discord card');
  assert.throws(() => senderProofMessage('42', 'ann.a', 5, new Uint8Array(32), 'real'));
  for (const bad of [fields.replace('i=d', 'i=x'), fields.replace('&i=d', '')]) assert.throws(() => canonicalDrop(bad), /bad_link/);
});

test('kept cards: a Discord account keeps i=d cards only, an X account X cards only', async () => {
  const s = await start();
  const dc = await s.signIn(`d${BOB}`, 'bob_b');
  const xc = await s.signIn(BOB, 'bob');
  const dl = `v=2&n=t&i=d&h=4800000&r=${env()}`;
  const xl = `v=2&n=t&h=4800000&r=${env()}`;
  assert.equal((await s.post('/keeps', { link: dl }, dc)).status, 200);
  assert.equal((await s.post('/keeps', { link: xl }, xc)).status, 200);
  assert.equal((await s.post('/keeps', { link: xl }, dc)).body.error, 'bad_keep');
  assert.equal((await s.post('/keeps', { link: dl }, xc)).body.error, 'bad_keep');
  assert.deepEqual((await s.post('/keeps/list', {}, dc)).body.keeps.map((k) => k.link), [dl]);
  assert.deepEqual((await s.post('/keeps/list', {}, xc)).body.keeps.map((k) => k.link), [xl]);
  s.close();
});

test('a Discord request: its own bot key, one platform throughout, then sent, then paid', async () => {
  const s = await start();
  const cookie = await s.signIn('d42', 'ann.a');
  const xCookie = await s.signIn('42', 'ann');
  const id = (await s.post('/drops', { link: card() })).body.id;
  const other = (await s.post('/drops', { link: card() })).body.id;
  const request = signReq(DBOT);
  const st = async (q = '?e=1') => (await fetch(`${s.base}/requests/${CMD}${q}`)).json();

  assert.equal((await s.post(`/requests/${CMD}`, { request: signReq(XBOT), card: id }, cookie)).body.error, 'bad_request_signature', "the X bot's key signs no Discord request");
  assert.equal((await s.post(`/requests/${CMD}`, { request, card: id }, xCookie)).body.error, 'not_request_sender', 'X account 42 is not Discord account 42');
  assert.equal((await s.post(`/requests/${CMD}/paid`, { request, card: id }, cookie)).body.error, 'request_card_mismatch', 'paid only after sent');
  assert.equal((await st(`?e=${T0 / 1000 + 5}`)).status, 'open');

  assert.equal((await s.post(`/requests/${CMD}`, { request, card: id }, cookie)).body.created, true);
  assert.deepEqual(await st(), { post_id: CMD, status: 'sent', card: id, path: `/d/${id}` });
  assert.equal((await s.post(`/requests/${CMD}/paid`, { request, card: other }, cookie)).status, 409);
  assert.equal((await s.post(`/requests/${CMD}/paid`, { request, card: id }, xCookie)).status, 403);
  assert.equal((await s.post(`/requests/${CMD}/paid`, { request, card: id })).status, 401);
  s.clock.t = T0 + 2 * 86400_000; // the money may land after the request itself has expired
  for (let i = 0; i < 2; i++) assert.equal((await s.post(`/requests/${CMD}/paid`, { request, card: id }, cookie)).body.paid, true);
  assert.deepEqual(await st(), { post_id: CMD, status: 'sent', card: id, path: `/d/${id}`, paid: true });
  for (const path of [`/requests/${CMD}/paid`, `/requests/${CMD}/x`]) assert.equal((await fetch(s.base + path)).status, 404);
  s.close();
});

test('mixed platforms in one request are refused, and Discord names are checked as Discord names', () => {
  assert.ok(parseRequest(signReq(DBOT)));
  assert.ok(parseRequest(signReq(DBOT, { h: 'a.b_c' })));
  for (const bad of [{ to: BOB }, { from: '42' }, { p: '1585946691356332115' }, { h: 'Bob' }, { to: 'd42' }]) assert.equal(parseRequest(signReq(DBOT, bad)), null, JSON.stringify(bad));
  assert.equal(parseRequest(signReq(DBOT, { p: '9', from: '1', to: '2', h: 'a.b' })), null);
});

test('the paid mark survives a restart and a prune', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zd-'));
  const path = join(dir, 'r.jsonl');
  const clock = { t: T0 };
  const open = () => new RequestStore({ path, now: () => clock.t });
  const a = open();
  a.markSent(CMD, 'A'.repeat(16), T0 / 1000 + 86400);
  a.markSent('d5', 'B'.repeat(16), T0 / 1000 - 6 * 86400);
  a.markPaid(CMD, 'A'.repeat(16));
  clock.t += 3 * 86400_000;
  const b = open();
  assert.equal(b.get(CMD).paid, T0);
  b.prune();
  assert.deepEqual(open().get(CMD), { card: 'A'.repeat(16), sent: T0, paid: T0 });
  assert.equal(open().size, 1);
  rmSync(dir, { recursive: true });
});
