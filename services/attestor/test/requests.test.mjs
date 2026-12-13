// One-tap request status (FORMAT-v1 6.1, src/requests.js; design 1.3, 7). The bot signs requests with its own Ed25519
// key; the attestor pins the public key and marks a request sent exactly once, only for a session of the signed sender
// and a short link it stores. Stored: post id -> card (+ expiry, to delete it) only; deleted 7 days after expiry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { DropStore } from '../src/drops.js';
import { RequestStore, parseBotPublicKey, parseRequest, requestMessage, verifyRequest } from '../src/requests.js';
import { signSenderProof } from '../src/sender.js';
import { createAttestor } from '../src/server.js';

const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);
const PAGE = 'https://zec.example';
const DAY = 24 * 60 * 60 * 1000;
// Shared vector (services/bot/test/request.test.mjs, FORMAT-v1 6.1): seed = bytes 1..32.
const BOT_SEED = new Uint8Array(32).map((_, i) => i + 1);
const BOT_PUB_HEX = '79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664';
const VECTOR = 'v=1&n=t&p=1867000000000000001&from=1234&to=5678&h=bob&a=10&u=usd&e=1797240000&sig=k75FfsUyNAzMztw4wj3SNDFEWvFoYyNC0Os-auGGXIQWPV0CMyGpAtsrtuyS2qqbxOmpCu7oRzo-sWn8wk1HCA';
const SENDER = '1234';
const POST = '1867000000000000042';

function envelope() {
  const u = bls12_381.G2.Point.BASE.multiply(BigInt(1 + Math.floor(Math.random() * 1e9))).toBytes(true);
  return Buffer.from(new Uint8Array([2, ...randomBytes(16), ...u, ...randomBytes(24), ...randomBytes(48)])).toString('base64url');
}
const cardLink = (from = 'alice') => `v=2&n=t&h=4735000&r=${envelope()}&s=${envelope()}&a=0.0138&from=${from}`;

/** Signs as the bot does (the bot uses Node's crypto; Ed25519 is deterministic, so the bytes are the same). */
function sign({ n = 't', p = POST, from = SENDER, to = '5678', h = 'bob', a = '10', u = 'usd', e = T0 / 1000 + 86400 } = {}, seed = BOT_SEED) {
  const fields = `v=1&n=${n}&p=${p}&from=${from}&to=${to}${h ? `&h=${h}` : ''}&a=${a}&u=${u}&e=${e}`;
  return `${fields}&sig=${Buffer.from(ed25519.sign(requestMessage(fields), seed)).toString('base64url')}`;
}

async function start(opts = {}) {
  const clock = { t: T0 };
  const sk = ed25519.utils.randomSecretKey();
  const drops = new DropStore({ now: () => clock.t });
  const requests = opts.requests ?? new RequestStore({ now: () => clock.t, path: opts.path ?? null });
  const att = createAttestor({
    mode: 'mock', signingKey: sk, now: () => clock.t, drops, requests, botPublicKey: parseBotPublicKey(BOT_PUB_HEX), publicOrigin: PAGE,
    networks: ['t'], ...opts.attestor,
  });
  const server = att.server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { att, sk, clock, drops, requests, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const post = (s, path, body, headers = {}) =>
  fetch(`${s.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: PAGE, ...headers }, body: JSON.stringify(body) });
async function session(s, xId, { full = true, handle } = {}) {
  const r = await post(s, '/session/mock', { x_access_token: `mock:${xId}`, ...(handle ? { handle } : {}), ...(full ? { full: true } : {}) });
  assert.equal(r.status, 200);
  return r.headers.get('set-cookie').split(';')[0];
}
async function drop(s, link = cardLink()) {
  const r = await post(s, '/drops', { link });
  assert.equal(r.status, 200);
  return (await r.json()).id;
}
const mark = async (s, cookie, body, path = POST, headers = {}) => {
  const r = await post(s, `/requests/${path}`, body, { cookie, ...headers });
  return { status: r.status, body: await r.json() };
};
const status = async (s, path, e) => {
  const r = await fetch(`${s.base}/requests/${path}${e !== undefined ? `?e=${e}` : ''}`);
  return { status: r.status, body: await r.json() };
};

test('signed request: shared vector verifies under the pinned key (strict RFC 8032); parse is strict; key parsing', () => {
  const pk = parseBotPublicKey(BOT_PUB_HEX);
  assert.deepEqual(verifyRequest(pk, VECTOR), { n: 't', p: '1867000000000000001', from: '1234', to: '5678', h: 'bob', a: '10', u: 'usd', e: 1797240000 });
  assert.equal(verifyRequest(pk, VECTOR.replace('a=10', 'a=11')), null);
  assert.equal(verifyRequest(parseBotPublicKey(Buffer.from(ed25519.getPublicKey(randomBytes(32))).toString('hex')), VECTOR), null);
  for (const bad of [VECTOR.replace('n=t', 'n=m'), VECTOR.replace('a=10', 'a=10.00'), `${VECTOR}&x=1`, VECTOR.replace('to=5678', 'to=1234'),
    VECTOR.replace('v=1&n=t', 'n=t&v=1')]) assert.equal(parseRequest(bad), null, bad);
  assert.equal(verifyRequest(pk, VECTOR.replace('&h=bob', '')), null, 'the handle is signed too');
  assert.equal(parseRequest(VECTOR.replace('&h=bob', '').replace(/&sig=.*/, '&sig=' + 'A'.repeat(86))).req.h, null);
  assert.throws(() => parseBotPublicKey('xyz'), /64 lowercase hex/);
  assert.throws(() => parseBotPublicKey('f'.repeat(64)), /not an Ed25519 public key/);
});

test('GET /requests/<post id>: open or expired from the caller\'s expiry; sent with its card once marked; 503 without a pinned key', async () => {
  const s = await start();
  try {
    const e = T0 / 1000 + 86400;
    assert.deepEqual(await status(s, POST, e), { status: 200, body: { post_id: POST, status: 'open' } });
    assert.deepEqual(await status(s, POST, T0 / 1000), { status: 200, body: { post_id: POST, status: 'expired' } });
    assert.equal((await status(s, POST)).body.error, 'bad_expiry');
    assert.equal((await status(s, '0123', e)).body.error, 'bad_post_id');
    assert.equal((await status(s, 'abc', e)).status, 400);
    const card = await drop(s);
    const cookie = await session(s, SENDER);
    const m = await mark(s, cookie, { request: sign(), card });
    assert.deepEqual(m, { status: 200, body: { post_id: POST, status: 'sent', card, path: `/d/${card}`, created: true } });
    // Sent wins over the expiry the caller gives (the recipient reads it to find the card).
    assert.deepEqual((await status(s, POST, T0 / 1000)).body, { post_id: POST, status: 'sent', card, path: `/d/${card}` });
    assert.deepEqual((await status(s, POST)).body.status, 'sent');
  } finally {
    s.close();
  }
  const off = await start({ attestor: { botPublicKey: null } });
  try {
    assert.deepEqual(await status(off, POST, 1), { status: 503, body: { error: 'requests_not_configured' } });
    assert.equal((await mark(off, '', { request: sign(), card: 'x' })).body.error, 'requests_not_configured');
  } finally {
    off.close();
  }
});

test('POST marks sent exactly once, only for the signed sender\'s session, a bot-signed unexpired request and a stored card', async () => {
  const s = await start();
  try {
    const card = await drop(s);
    const other = await drop(s);
    const me = await session(s, SENDER);
    const senderOnly = await session(s, SENDER, { full: false });
    const someone = await session(s, '5678');
    const req = sign();
    const err = async (cookie, body, path, headers) => {
      const r = await mark(s, cookie, body, path, headers);
      return `${r.status} ${r.body.error}`;
    };
    assert.equal(await err('', { request: req, card }), '401 no_session');
    assert.equal(await err(me, { request: req, card }, POST, { origin: 'https://evil.example' }), '403 origin_not_allowed');
    assert.equal(await err(me, { request: req, card }, POST, { 'sec-fetch-site': 'cross-site' }), '403 origin_not_allowed');
    assert.equal(await err(someone, { request: req, card }), '403 not_request_sender', 'the recipient cannot mark it');
    assert.equal(await err(me, { request: req.replace('a=10', 'a=1'), card }), '400 bad_request_signature');
    assert.equal(await err(me, { request: sign({}, randomBytes(32)), card }), '400 bad_request_signature', 'not the pinned bot key');
    assert.equal(await err(me, { request: req, card }, '1867000000000000043'), '400 request_post_mismatch');
    assert.equal(await err(me, { request: sign({ n: 'r' }), card }), '400 bad_network', 'this deployment signs t only');
    assert.equal(await err(me, { request: sign({ e: T0 / 1000 }), card }), '410 request_expired');
    assert.equal(await err(me, { request: sign({ e: T0 / 1000 + 2 * 86400 }), card }), '400 bad_expiry', 'longer than the bot ever signs');
    assert.equal(await err(me, { request: req, card: 'A'.repeat(16) }), '404 unknown_card');
    assert.equal(await err(me, { request: req, card: 'short' }), '400 bad_card');
    assert.equal(await err(me, { request: req, card, amount: '10' }), '400 bad_request', 'nothing else is accepted');
    // A sender session (the send page's one-hour sign-in) proves the same X id: accepted.
    const ok = await mark(s, senderOnly, { request: req, card });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.created, true);
    // Once: the same card again is a retry (200, created false); another card is refused.
    assert.deepEqual((await mark(s, me, { request: req, card })).body.created, false);
    assert.equal(await err(me, { request: req, card: other }), '409 request_already_sent');
    // A retry of the same mark still answers after the request expired.
    s.clock.t += 2 * DAY;
    assert.equal((await mark(s, me, { request: req, card })).status, 200);
  } finally {
    s.close();
  }
});

test('a card whose sender proof names another account is refused', async () => {
  const s = await start();
  try {
    const fields = cardLink('mallory');
    const sig = signSenderProof(s.sk, '9999', 'mallory', T0 / 1000 - 60, sha256(utf8ToBytes(fields)), 'mock');
    const theirs = await drop(s, `${fields}&p=9999.${T0 / 1000 - 60}.${Buffer.from(sig).toString('base64url')}`);
    const fields2 = cardLink('alice');
    const sig2 = signSenderProof(s.sk, SENDER, 'alice', T0 / 1000 - 60, sha256(utf8ToBytes(fields2)), 'mock');
    const mine = await drop(s, `${fields2}&p=${SENDER}.${T0 / 1000 - 60}.${Buffer.from(sig2).toString('base64url')}`);
    const me = await session(s, SENDER);
    assert.equal((await mark(s, me, { request: sign(), card: theirs })).body.error, 'card_sender_mismatch');
    assert.equal((await mark(s, me, { request: sign(), card: mine })).status, 200);
  } finally {
    s.close();
  }
});

test('store: post id -> card and expiry only (no amount, sender or recipient); survives a restart; deleted 7 days after expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'requests-'));
  const path = join(dir, 'requests.jsonl');
  try {
    const s = await start({ path });
    let card;
    try {
      card = await drop(s);
      const me = await session(s, SENDER);
      assert.equal((await mark(s, me, { request: sign({ a: '12.34', to: '5678', h: 'bob' }), card })).status, 200);
    } finally {
      s.close();
    }
    const text = readFileSync(path, 'utf8');
    const line = JSON.parse(text.trim());
    assert.deepEqual(Object.keys(line).sort(), ['c', 'p', 't', 'x']);
    for (const leak of ['12.34', SENDER, '5678', 'bob', 'usd']) assert.ok(!text.includes(leak), leak);
    // Restart: the mark is still there (same volume as drops.jsonl).
    const clock = { t: T0 + DAY };
    const again = new RequestStore({ path, now: () => clock.t });
    assert.deepEqual(again.get(POST), { card, sent: T0 });
    // A second send after a restart is still refused.
    assert.deepEqual(again.markSent(POST, 'B'.repeat(16), T0 / 1000 + 86400), { conflict: true, card });
    // 7 days after the request's expiry: gone, from memory and (prune) from the file.
    clock.t = T0 + DAY + 7 * DAY - 1;
    assert.ok(again.get(POST));
    clock.t += 1;
    assert.equal(again.get(POST), null);
    assert.equal(again.prune(), 1);
    assert.equal(readFileSync(path, 'utf8'), '');
    // A file holding an old record and a line this code cannot read: the old one is dropped on load and pruned; the
    // unreadable line is carried over (a code change never destroys a sent mark).
    writeFileSync(path, `${JSON.stringify({ p: POST, c: card, t: T0, x: T0 / 1000 + 86400 })}\n{"future":1}\n`);
    const logs = [];
    const third = new RequestStore({ path, now: () => clock.t, log: (e) => logs.push(e) });
    assert.equal(third.size, 0);
    assert.deepEqual(logs[0], { event: 'requests_skipped_on_load', n: 1, expired: 1 });
    third.prune();
    assert.equal(readFileSync(path, 'utf8'), '{"future":1}\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bounds: per-account marks an hour; a full store is 507', async () => {
  const s = await start({ requests: new RequestStore({ maxEntries: 2, now: () => T0 }), attestor: { requestLimits: { perXIdHour: { limit: 1, windowMs: 3600_000 } } } });
  try {
    const me = await session(s, SENDER);
    const c1 = await drop(s);
    const c2 = await drop(s);
    assert.equal((await mark(s, me, { request: sign({ p: '11' }), card: c1 }, '11')).status, 200);
    assert.equal((await mark(s, me, { request: sign({ p: '12' }), card: c2 }, '12')).body.error, 'request_rate_limited');
  } finally {
    s.close();
  }
  const f = await start({ requests: new RequestStore({ maxEntries: 1, now: () => T0 }) });
  try {
    const me = await session(f, SENDER);
    assert.equal((await mark(f, me, { request: sign({ p: '11' }), card: await drop(f) }, '11')).status, 200);
    assert.equal((await mark(f, me, { request: sign({ p: '12' }), card: await drop(f) }, '12')).status, 507);
  } finally {
    f.close();
  }
});

test('GET /pubkey names the pinned bot key; real mode refuses the published dev key and a malformed one', async () => {
  const s = await start();
  try {
    assert.equal((await (await fetch(`${s.base}/pubkey`)).json()).bot_request_pubkey, BOT_PUB_HEX);
  } finally {
    s.close();
  }
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { DEV_BOT_REQUEST_PUBKEY } = await import('../src/requests.js');
  const bin = fileURLToPath(new URL('../bin/attestor.mjs', import.meta.url));
  const run = (env) => spawnSync(process.execPath, [bin], { encoding: 'utf8', timeout: 10_000, env: { PATH: process.env.PATH, ATTESTOR_MODE: 'real', ATTESTOR_KEY_PATH: '/nonexistent/k.json', ...env } });
  const dev = run({ BOT_REQUEST_PUBKEY: DEV_BOT_REQUEST_PUBKEY });
  assert.equal(dev.status, 2);
  assert.match(dev.stderr, /published dev test key/);
  const bad = run({ BOT_REQUEST_PUBKEY: 'abc' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /64 lowercase hex/);
  assert.equal(run({ BOT_REQUEST_PUBKEY: BOT_PUB_HEX, PRICE_QUOTES: 'yes' }).status, 2);
});
