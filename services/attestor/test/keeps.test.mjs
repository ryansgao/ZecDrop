// BACKLOG D4: "Keep it with my X account" (src/keeps.js). The store keeps only a kept card's sealed public fields
// (v=2, n, h, r) under an HMAC of the X id; only a full sign-in session of that same id can write or list them; nothing
// that could carry a card secret is accepted; growth is bounded; the file is append-only and never rewritten.
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { KEEP_MAX_LEN, KeepStore, canonicalKeep, keepId, loadOrCreateKeepKey, ownerTag } from '../src/keeps.js';
import { createAttestor } from '../src/server.js';

const T0 = Date.UTC(2026, 11, 12, 12, 0, 0);
const PAGE = 'https://zec.example';
const DAY = 24 * 60 * 60 * 1000;
const OAUTH = { clientId: 'cid', redirectUri: 'https://zec.example/api/attestor/oauth/callback', returnOrigins: [PAGE] };

/** A structurally valid v=2 envelope (version 2, U a real G2 point); its AEAD is random, so it opens for nobody. */
function envelope(version = 2) {
  const u = bls12_381.G2.Point.BASE.multiply(BigInt(1 + Math.floor(Math.random() * 1e9))).toBytes(true);
  return Buffer.from(new Uint8Array([version, ...randomBytes(16), ...u, ...randomBytes(24), ...randomBytes(48)])).toString('base64url');
}
const kept = ({ n = 't', h = '4735000' } = {}) => `v=2&n=${n}&h=${h}&r=${envelope()}`;

async function start(opts = {}) {
  const clock = { t: T0 };
  const sk = opts.signingKey ?? ed25519.utils.randomSecretKey();
  const keeps = opts.keeps ?? new KeepStore({ key: randomBytes(32), now: () => clock.t, ...(opts.store ?? {}) });
  const att = createAttestor({ mode: 'mock', signingKey: sk, now: () => clock.t, keeps, publicOrigin: PAGE, ...opts });
  const server = att.server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { att, sk, clock, keeps, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const post = (s, path, body, headers = {}) =>
  fetch(`${s.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: PAGE, ...headers }, body: JSON.stringify(body) });

/** A mock sign-in session cookie for `xId`: full (as the claim page's and the kept page's sign-in) or the sender's. */
async function session(s, xId, { full = true } = {}) {
  const r = await post(s, '/session/mock', { x_access_token: `mock:${xId}`, ...(full ? { full: true } : {}) });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(!!body.sender_only, !full);
  return r.headers.get('set-cookie').split(';')[0];
}
const keep = (s, cookie, body, headers = {}) => post(s, '/keeps', body, { cookie, ...headers });
const list = async (s, cookie) => {
  const r = await post(s, '/keeps/list', {}, { cookie });
  return { status: r.status, body: await r.json() };
};

test('id and owner tag (vector shared with web unit tests): content hash of the fragment; HMAC of the numeric id under the keep key', () => {
  assert.equal(keepId('v=2&n=t&h=1&r=x'), 'TJR6lXvphYvmZgPq'); // vector shared with the web unit tests
  assert.match(keepId(kept()), /^[A-Za-z0-9_-]{16}$/);
  assert.notEqual(keepId('v=2&n=t&h=1&r=x'), 'aqV5YUiJ2MVSa1ec', 'not the short-link id (another tag)');
  const k = randomBytes(32);
  assert.match(ownerTag(k, '1234'), /^[0-9a-f]{64}$/);
  assert.equal(ownerTag(k, '1234'), ownerTag(k, '1234'));
  assert.notEqual(ownerTag(k, '1234'), ownerTag(randomBytes(32), '1234'));
  assert.notEqual(ownerTag(k, '1234'), ownerTag(k, '12345'));
  assert.throws(() => ownerTag(k, '01234'), /bad x id/);
});

test('canonical form: exactly v=2, n (t|r), h, r in any order; a secret, a reclaim copy or any other key is refused', () => {
  const l = kept();
  assert.equal(canonicalKeep(l.split('&').reverse().join('&')), l);
  assert.equal(canonicalKeep(`#${l}`), l);
  assert.equal(canonicalKeep(kept({ n: 'r' })).slice(0, 8), 'v=2&n=r&');
  const secret = 'zgifttest1' + 'q'.repeat(52);
  const bad = [
    `${l}&key=${secret}`, // a ZIP 324 card secret
    `v=1&key=${secret}&height=4735000`, // a whole plain card link
    `${l}&s=${envelope()}`, // a reclaim copy: a kept card has none
    `${l}&a=0.05`, `${l}&from=bob`, `${l}&p=1.2.${'A'.repeat(86)}`, `${l}&x=1`, `${l}&h=1`,
    l.replace('v=2', 'v=1'), l.replace('n=t', 'n=m'), l.replace('h=4735000', 'h=01'),
    l.replace(/r=[^&]+/, `r=${envelope(1)}`), l.replace(/r=[^&]+/, `r=${'A'.repeat(247)}`), l.replace(/r=[^&]+/, 'r=AAAA'),
    'v=2&n=t&h=1', '', `${l}${'&'.repeat(40)}`, null, 42,
  ];
  for (const b of bad) assert.throws(() => canonicalKeep(b), /bad_keep/, String(b).slice(0, 60));
  // The same refusals well under the length cap, so only the four-key rule can be what refuses them.
  const short = `v=2&n=t&h=1&r=${envelope()}`;
  assert.equal(canonicalKeep(short), short);
  for (const extra of ['key=x', 's=x', 'a=1', 'from=b', 'p=1', 'x=1', 'height=1']) {
    const b = short.replace('&r=', `&${extra}&r=`);
    assert.ok(b.length < KEEP_MAX_LEN, b.length);
    assert.throws(() => canonicalKeep(b), /bad_keep/, extra);
  }
});

test('keep and list: only a full session of that id; another id sees nothing of it; no session, a sender session or another origin is refused', async (t) => {
  const s = await start();
  t.after(s.close);
  const alice = await session(s, '1234');
  const l = kept();
  const r = await keep(s, alice, { link: l.split('&').reverse().join('&') });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { id: keepId(l), x_id: '1234', count: 1 });
  // The same card again (a retry after a lost answer): the same id, nothing new.
  assert.deepEqual(await (await keep(s, alice, { link: l })).json(), { id: keepId(l), x_id: '1234', count: 1 });
  assert.equal(s.keeps.size, 1);
  assert.deepEqual(await list(s, alice), { status: 200, body: { x_id: '1234', keeps: [{ id: keepId(l), link: l, t: T0 }] } });

  // Another account: lists only its own (none), and cannot file the same card under itself.
  const mallory = await session(s, '9999');
  assert.deepEqual(await list(s, mallory), { status: 200, body: { x_id: '9999', keeps: [] } });
  const stolen = await keep(s, mallory, { link: l });
  assert.equal(stolen.status, 409);
  assert.deepEqual(await stolen.json(), { error: 'keep_id_taken' });
  assert.equal(s.keeps.count('9999'), 0);

  // No session, a forged cookie, the send page's one-hour sender session: refused for both routes.
  const sender = await session(s, '1234', { full: false });
  for (const [cookie, code] of [[undefined, 'no_session'], ['zecdrop_session=forged.cookie', 'no_session'], [sender, 'sender_only_session']]) {
    const w = await keep(s, cookie, { link: kept() });
    assert.equal(w.status, 401);
    assert.deepEqual(await w.json(), { error: code });
    assert.deepEqual(await list(s, cookie), { status: 401, body: { error: code } });
  }
  // Signed out (on any browser): the old cookie lists nothing any more.
  s.clock.t += 1000;
  await post(s, '/session/end', {}, { cookie: alice });
  assert.deepEqual(await list(s, alice), { status: 401, body: { error: 'no_session' } });

  // Same-origin only, like the session routes; no CORS headers.
  s.clock.t += 1000; // a sign-in after the sign-out
  const alice2 = await session(s, '1234');
  for (const h of [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await keep(s, alice2, { link: kept() }, h)).status, 403);
    assert.equal((await post(s, '/keeps/list', {}, { cookie: alice2, ...h })).status, 403);
  }
  const ok = await post(s, '/keeps/list', {}, { cookie: alice2 });
  assert.equal(ok.headers.get('access-control-allow-origin'), null);
  assert.equal(s.keeps.size, 1);
});

test('empty label: only on the account\'s own card, on every device, kept over a restart; "holds money again" waits an hour; nothing else changes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keeps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'keeps.jsonl');
  const key = randomBytes(32);
  const clock = { t: T0 };
  const keeps = new KeepStore({ path, key, now: () => clock.t });
  const s = await start({ keeps, keepLimits: { perIp: { limit: 6, windowMs: DAY } } });
  t.after(s.close);
  const alice = await session(s, '1234');
  const phone = await session(s, '1234');
  const mallory = await session(s, '9999');
  const [a, b] = [kept(), kept()];
  for (const l of [a, b]) assert.equal((await keep(s, alice, { link: l })).status, 200); // 2 of 6 writes
  const label = async (cookie, body) => {
    const r = await post(s, '/keeps/empty', body, { cookie });
    return [r.status, await r.json()];
  };
  const id = keepId(a);
  assert.deepEqual(await label(alice, { id, empty: true }), [200, { id, x_id: '1234', empty: true }]);
  assert.deepEqual(await label(alice, { id, empty: true }), [200, { id, x_id: '1234', empty: true }]); // a repeat writes nothing
  const empties = async (cookie) => Object.fromEntries((await list(s, cookie)).body.keeps.map((e) => [e.id, e.empty]));
  assert.deepEqual(await empties(phone), { [id]: T0, [keepId(b)]: undefined });
  // Another account learns nothing and changes nothing; malformed bodies and no session are refused.
  assert.deepEqual(await label(mallory, { id, empty: false }), [404, { error: 'keep_not_found' }]);
  for (const bad of [{ id }, { id, empty: 1 }, { id: 'x', empty: true }, { id, empty: true, key: 'k' }]) assert.equal((await label(alice, bad))[0], 400);
  assert.equal((await label(undefined, { id, empty: true }))[0], 401);
  // A page that reads the chain before the payment is in a block still sees the money: the label holds for an hour.
  assert.deepEqual(await label(phone, { id, empty: false }), [200, { id, x_id: '1234', empty: true }]);
  assert.deepEqual(new KeepStore({ path, key }).list('1234').find((e) => e.id === id).empty, T0);
  clock.t += 60 * 60 * 1000;
  assert.deepEqual(await label(phone, { id, empty: false }), [200, { id, x_id: '1234', empty: false }]);
  assert.deepEqual(await empties(alice), { [id]: undefined, [keepId(b)]: undefined });
  const logs = [];
  const again = new KeepStore({ path, key, log: (e) => logs.push(e) });
  assert.deepEqual([again.size, again.list('1234').some((e) => e.empty), logs], [2, false, []]);
  // Writes count toward the address's hour (4 used: 2 cards, 2 changes); past it a change is refused, a repeat is not.
  assert.equal((await label(alice, { id, empty: true }))[0], 200);
  assert.equal((await label(alice, { id: keepId(b), empty: true }))[0], 200);
  clock.t += 60 * 60 * 1000;
  assert.deepEqual(await label(alice, { id, empty: false }), [429, { error: 'keep_rate_limited' }]);
  assert.equal((await label(alice, { id, empty: true }))[0], 200);
});

test('no secret is ever accepted: any body field besides link, or a link carrying a key, is refused and nothing is stored', async (t) => {
  const logs = [];
  const s = await start({ log: (e) => logs.push(e) });
  t.after(s.close);
  const cookie = await session(s, '1234');
  const secretHex = 'ab'.repeat(32);
  const giftKey = 'zgifttest1' + 'q'.repeat(52);
  const bodies = [
    { link: kept(), secretHex },
    { link: kept(), key: giftKey },
    { link: kept(), gift: `https://gift.zodl.com/#v=1&key=${giftKey}&height=4735000` },
    { link: `${kept()}&key=${giftKey}` },
    { link: `https://gift.zodl.com/#v=1&key=${giftKey}&height=4735000` },
    { link: `${kept()}&s=${envelope()}` },
    { link: `v=2&n=t&h=1&key=${'a'.repeat(8)}&r=${envelope()}` }, // under the length cap: the key rule refuses it
    { link: `v=2&n=t&h=1&s=AAAA&r=${envelope()}` },
    { secretHex },
    {},
  ];
  for (const b of bodies) {
    const r = await keep(s, cookie, b);
    assert.equal(r.status, 400, JSON.stringify(b).slice(0, 80));
    assert.deepEqual(await r.json(), { error: 'bad_keep' });
  }
  assert.equal(s.keeps.size, 0);
  assert.ok(!JSON.stringify(logs).includes(secretHex) && !JSON.stringify(logs).includes(giftKey), 'never logged');
  // The list route takes no fields at all.
  assert.equal((await post(s, '/keeps/list', { x_id: '9999' }, { cookie })).status, 400);
});

test('bounds: per-account cap and store cap (507), per-address, per-account-day and site-day write limits', async (t) => {
  const s = await start({ store: { maxEntries: 3, perOwner: 2 } });
  t.after(s.close);
  const a = await session(s, '1234');
  const b = await session(s, '5678');
  for (let i = 0; i < 2; i++) assert.equal((await keep(s, a, { link: kept() })).status, 200);
  const mine = await keep(s, a, { link: kept() });
  assert.equal(mine.status, 507);
  assert.deepEqual(await mine.json(), { error: 'keeps_full_for_account' });
  assert.equal((await keep(s, b, { link: kept() })).status, 200);
  const full = await keep(s, b, { link: kept() });
  assert.equal(full.status, 507);
  assert.deepEqual(await full.json(), { error: 'store_full' });
  assert.equal((await list(s, a)).body.keeps.length, 2);

  const w = await start({ keepLimits: { perIp: { limit: 4, windowMs: 3_600_000 }, perOwnerDay: { limit: 3, windowMs: DAY }, perDay: { limit: 6, windowMs: DAY } } });
  t.after(w.close);
  const c = await session(w, '1234');
  const d = await session(w, '5678');
  for (let i = 0; i < 3; i++) assert.equal((await keep(w, c, { link: kept() })).status, 200);
  assert.deepEqual(await (await keep(w, c, { link: kept() })).json(), { error: 'keep_account_daily_limit' });
  assert.deepEqual(await (await keep(w, d, { link: kept() })).json(), { error: 'keep_rate_limited' }); // 5th from this address
  w.clock.t += 3_600_000; // a new hour, the same day
  const d2 = await session(w, '5678');
  const e = await session(w, '7777');
  // Refused tries count only up to the limit that refused them: the site has 3 of its 6 so far.
  for (const who of [d2, d2, e]) assert.equal((await keep(w, who, { link: kept() })).status, 200);
  assert.deepEqual(await (await keep(w, e, { link: kept() })).json(), { error: 'keep_daily_limit' });
  assert.equal((await list(w, d2)).status, 200, 'listing is never write-limited');
});

test('the account\'s and the site\'s write days count stored cards only (as short links, F10): a repeat, a 409 or a 507 costs nothing, and a repeat is answered when the day is used up', async (t) => {
  const s = await start({ store: { perOwner: 3 }, keepLimits: { perIp: { limit: 100, windowMs: 3_600_000 }, perOwnerDay: { limit: 2, windowMs: DAY }, perDay: { limit: 3, windowMs: DAY } } });
  t.after(s.close);
  const a = await session(s, '1234');
  const b = await session(s, '5678');
  const first = kept();
  const r1 = await keep(s, a, { link: first });
  assert.equal(r1.status, 200); // account 1 of 2, site 1 of 3
  for (let i = 0; i < 3; i++) assert.equal((await keep(s, a, { link: first })).status, 200); // repeats: still 1 and 1
  assert.equal((await keep(s, b, { link: first })).status, 409); // another account's card: costs b and the site nothing
  assert.equal((await keep(s, a, { link: kept() })).status, 200); // account 2 of 2, site 2 of 3
  const over = await keep(s, a, { link: kept() });
  assert.deepEqual(await over.json(), { error: 'keep_account_daily_limit' });
  // The account's day used up: a card it already keeps still gets its answer (the claim page's retry).
  assert.deepEqual(await (await keep(s, a, { link: first })).json(), { id: keepId(first), x_id: '1234', count: 2 });
  assert.equal((await keep(s, b, { link: kept() })).status, 200); // site 3 of 3
  const site = await keep(s, b, { link: kept() });
  assert.deepEqual(await site.json(), { error: 'keep_daily_limit' });
  assert.equal((await keep(s, a, { link: first })).status, 200, 'a repeat is answered when the site\'s day is used up');

  // A full account (507) costs the days nothing either.
  const f = await start({ store: { perOwner: 1 }, keepLimits: { perIp: { limit: 100, windowMs: 3_600_000 }, perOwnerDay: { limit: 5, windowMs: DAY }, perDay: { limit: 2, windowMs: DAY } } });
  t.after(f.close);
  const c = await session(f, '1234');
  const d = await session(f, '5678');
  assert.equal((await keep(f, c, { link: kept() })).status, 200); // site 1 of 2
  for (let i = 0; i < 3; i++) assert.equal((await keep(f, c, { link: kept() })).status, 507);
  assert.equal((await keep(f, d, { link: kept() })).status, 200, 'site 2 of 2: the 507s were not charged');
});

test('the file: append-only, survives a restart, holds no X id; a changed line is skipped but stays; a new attestor key keeps the list', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keeps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'keeps.jsonl');
  const keyPath = join(dir, 'keeps-key.json');
  const key = loadOrCreateKeepKey(keyPath);
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);
  assert.deepEqual(loadOrCreateKeepKey(keyPath), key);
  const logs = [];
  const store = new KeepStore({ path, key, now: () => T0 });
  const l1 = kept();
  const l2 = kept();
  store.put('1234567890123', canonicalKeep(l1));
  store.put('1234567890123', canonicalKeep(l2));
  const file = readFileSync(path, 'utf8');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(!file.includes('1234567890123'), 'the X id is not in the file');
  assert.ok(file.includes(ownerTag(key, '1234567890123')));

  // Someone with write access to the volume changes one line: it is skipped on load (and logged), never served,
  // and the file is not rewritten (the line is still there for an operator).
  const changed = file.replace(/h=4735000/, 'h=4735001');
  writeFileSync(path, changed);
  const reloaded = new KeepStore({ path, key, now: () => T0, log: (e) => logs.push(e) });
  assert.deepEqual(reloaded.list('1234567890123').map((e) => e.link), [l2]);
  assert.deepEqual(logs, [{ event: 'keeps_skipped_on_load', n: 1 }]);
  assert.equal(readFileSync(path, 'utf8'), changed);

  // A server with a new attestor signing key but the same keep key still lists the cards.
  const s = await start({ keeps: reloaded, signingKey: ed25519.utils.randomSecretKey() });
  t.after(s.close);
  const cookie = await session(s, '1234567890123');
  assert.deepEqual((await list(s, cookie)).body.keeps.map((e) => e.link), [l2]);
  // A key that is not this store's lists nothing (the key file matters, so it lives in the same volume).
  assert.deepEqual(new KeepStore({ path, key: randomBytes(32) }).list('1234567890123'), []);
});

test('the file: a torn last line (a crash during an append) is skipped alone; the next card goes on its own line and survives a restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keeps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'keeps.jsonl');
  const key = randomBytes(32);
  const l1 = kept();
  new KeepStore({ path, key, now: () => T0 }).put('1234', l1);
  const whole = readFileSync(path, 'utf8');
  const torn = whole + whole.slice(0, 120); // half of a second line, no newline
  writeFileSync(path, torn);
  const logs = [];
  const store = new KeepStore({ path, key, now: () => T0 + 1, log: (e) => logs.push(e) });
  assert.deepEqual(logs, [{ event: 'keeps_skipped_on_load', n: 1 }]);
  const l2 = kept();
  assert.deepEqual(store.put('1234', l2), { id: keepId(l2), created: true });
  assert.ok(readFileSync(path, 'utf8').startsWith(torn), 'appended only, nothing rewritten');
  const after = [];
  const restarted = new KeepStore({ path, key, log: (e) => after.push(e) });
  assert.deepEqual(restarted.list('1234').map((e) => e.link), [l2, l1]);
  assert.deepEqual(after, [{ event: 'keeps_skipped_on_load', n: 1 }], 'only the torn line is lost');
  // A file that ends cleanly gets no blank line.
  const l3 = kept();
  restarted.put('1234', l3);
  assert.ok(!readFileSync(path, 'utf8').includes('\n\n'));
});

test('the file: an append that fails part-way in a running attestor (disk full) loses only its own line; the next card goes on its own line and survives a restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keeps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'keeps.jsonl');
  const key = randomBytes(32);
  let clock = T0;
  const store = new KeepStore({ path, key, now: () => (clock += 1) });
  const l1 = kept();
  store.put('1234', l1);
  // The disk fills during the next write: part of its line reaches the file, then the write throws.
  const real = fs.appendFileSync;
  const restore = () => {
    fs.appendFileSync = real;
    syncBuiltinESMExports();
  };
  t.after(restore);
  const failing = (written) => (p, data, o) => {
    if (written) real(p, data.slice(0, written), o);
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  };
  fs.appendFileSync = failing(100);
  syncBuiltinESMExports();
  const lost = kept();
  assert.throws(() => store.put('1234', lost), /ENOSPC/);
  restore();
  assert.equal(store.holds('1234', lost), false, 'a failed write is never kept');
  // Space again: the next card is acknowledged, so it must be there after a restart.
  const l2 = kept();
  assert.deepEqual(store.put('1234', l2), { id: keepId(l2), created: true });
  // A write that fails before any byte reaches the file costs at most a blank line.
  fs.appendFileSync = failing(0);
  syncBuiltinESMExports();
  assert.throws(() => store.put('1234', kept()), /ENOSPC/);
  restore();
  const l3 = kept();
  store.put('1234', l3);
  const logs = [];
  const restarted = new KeepStore({ path, key, log: (e) => logs.push(e) });
  assert.deepEqual(restarted.list('1234').map((e) => e.link), [l3, l2, l1]);
  assert.equal(restarted.holds('1234', l2), true);
  assert.deepEqual(logs, [{ event: 'keeps_skipped_on_load', n: 1 }], 'only the part-written line is lost');
});

test('the keep key: a missing key file next to a store that holds cards stops the start (never a new key that hides them); an empty or absent store gets a new key', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keeps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, 'keeps.jsonl');
  const keyPath = join(dir, 'keeps-key.json');
  const key = loadOrCreateKeepKey(keyPath, { store });
  new KeepStore({ path: store, key }).put('1234', kept());
  assert.deepEqual(loadOrCreateKeepKey(keyPath, { store }), key);
  rmSync(keyPath); // a partial restore, or deleted by hand
  assert.throws(() => loadOrCreateKeepKey(keyPath, { store }), /keeps-key\.json is missing but .*keeps\.jsonl holds kept cards: restore the key file/);
  assert.equal(existsSync(keyPath), false, 'no new key was written');
  // The server will not start on it either.
  const bin = fileURLToPath(new URL('../bin/attestor.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [bin], {
    env: { PATH: process.env.PATH, ATTESTOR_MODE: 'mock', ATTESTOR_PORT: '0', ATTESTOR_KEY_PATH: join(dir, 'attestor-key.json') },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /keeps-key\.json is missing but .*keeps\.jsonl holds kept cards/);
  assert.equal(existsSync(keyPath), false);
  // A store with nothing in it (or none at all) is a first start: a new key.
  writeFileSync(store, '\n');
  assert.equal(loadOrCreateKeepKey(keyPath, { store }).length, 32);
});

test('high-water mark: the store logs once when a write reaches 80% of its cap, and on load when it is past it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keeps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'keeps.jsonl');
  const key = randomBytes(32);
  const logs = [];
  const store = new KeepStore({ path, key, maxEntries: 5, log: (e) => logs.push(e) });
  for (let i = 0; i < 5; i++) store.put('1234', kept());
  assert.deepEqual(logs, [{ event: 'keeps_high_water', n: 4, max: 5 }]);
  const onLoad = [];
  new KeepStore({ path, key, maxEntries: 5, log: (e) => onLoad.push(e) });
  assert.deepEqual(onLoad, [{ event: 'keeps_high_water', n: 5, max: 5 }]);
  const roomy = [];
  new KeepStore({ path, key, maxEntries: 100, log: (e) => roomy.push(e) });
  assert.deepEqual(roomy, []);
});

test('store settings are positive whole numbers: the constructor refuses others, and the server will not start on them', () => {
  for (const bad of [NaN, 0, -1, 1.5, Infinity, '200']) {
    assert.throws(() => new KeepStore({ key: randomBytes(32), maxEntries: bad }), /maxEntries/, String(bad));
    assert.throws(() => new KeepStore({ key: randomBytes(32), perOwner: bad }), /perOwner/, String(bad));
  }
  assert.throws(() => new KeepStore({}), /32-byte key/);
  const bin = fileURLToPath(new URL('../bin/attestor.mjs', import.meta.url));
  for (const [k, v] of [['KEEPS_MAX', '50k'], ['KEEPS_PER_ACCOUNT', '0'], ['KEEPS_PER_ACCOUNT', '2.5']]) {
    const r = spawnSync(process.execPath, [bin], {
      env: { PATH: process.env.PATH, ATTESTOR_MODE: 'mock', ATTESTOR_PORT: '0', ATTESTOR_KEY_PATH: '/nonexistent/never-created.json', [k]: v },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(r.status, 2, `${k}=${v}`);
    assert.match(r.stderr, new RegExp(`${k} must be a positive whole number`), `${k}=${v}`);
  }
});

test('X sign-in for the kept-cards page (signin=full) gives a full session that lists; the send page\'s (signin=1) does not', async (t) => {
  const fakeX = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/2/users/me') return new Response(JSON.stringify({ data: { id: '1234', username: 'alice' } }), { status: 200 });
    if (u.pathname === '/2/oauth2/token') return new Response(JSON.stringify({ access_token: 'good-token-abc' }), { status: 200 });
    return new Response('{}', { status: 200 });
  };
  const s = await start({ mode: 'real', fetch: fakeX, oauth: OAUTH });
  t.after(s.close);
  const signIn = async (signin) => {
    const st = await fetch(`${s.base}/oauth/start?` + new URLSearchParams({ return_to: `${PAGE}/k`, signin }), { redirect: 'manual' });
    assert.equal(st.status, 302);
    const state = new URL(st.headers.get('location')).searchParams.get('state');
    const cb = await fetch(`${s.base}/oauth/callback?code=c&state=${state}`, { redirect: 'manual', headers: { cookie: st.headers.get('set-cookie').split(';')[0] } });
    assert.equal(cb.headers.get('location'), `${PAGE}/k#signed_in=1`);
    return cb.headers.getSetCookie().find((c) => /zecdrop_session=/.test(c)).split(';')[0];
  };
  const full = await signIn('full');
  assert.equal((await keep(s, full, { link: kept() })).status, 200);
  assert.equal((await list(s, full)).body.keeps.length, 1);
  const who = await (await post(s, '/session', {}, { cookie: full })).json();
  assert.equal(who.sender_only, undefined);
  const sender = await signIn('1');
  assert.deepEqual(await list(s, sender), { status: 401, body: { error: 'sender_only_session' } });
  // Card parameters are refused with signin=full, as with signin=1.
  const mixed = await fetch(`${s.base}/oauth/start?` + new URLSearchParams({ return_to: `${PAGE}/k`, signin: 'full', network: 't' }), { redirect: 'manual' });
  assert.equal(new URL(mixed.headers.get('location')).hash, '#error=signin_takes_no_card');
  // Mock sign-in with full is mock mode only.
  assert.equal((await post(s, '/session/mock', { x_access_token: 'mock:1', full: true })).status, 403);
});

test('no keep store configured: the /keeps routes are plain 404s', async (t) => {
  const att = createAttestor({ mode: 'mock', signingKey: ed25519.utils.randomSecretKey() });
  const server = att.server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const p of ['/keeps', '/keeps/list', '/keeps/empty']) {
    assert.equal((await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1' }, body: '{}' })).status, 404);
  }
});

// Interop with packages/seal (built output): the kept card the claim page builds (buildSealedLink with the recipient's
// envelope only, sealed with linkMeta of n and h) is accepted as written.
const sealUrl = new URL('../../../packages/seal/dist/node/index.js', import.meta.url);
const skipSeal = existsSync(sealUrl) ? false : 'packages/seal/dist not built';

test('packages/seal interop: a kept card from buildSealedLink (recipient only) is stored byte for byte', { skip: skipSeal }, async (t) => {
  const seal = await import(sealUrl.href);
  const s = await start();
  t.after(s.close);
  const mk = seal.mockMasterKey();
  const fields = { network: 't', height: 4_735_000 };
  const r = seal.sealCard(randomBytes(32), '1234', 't', mk.mpkHex, { meta: seal.linkMeta(fields) });
  const fragment = new URL(seal.buildSealedLink({ origin: PAGE, ...fields, recipient: r.bytes })).hash.slice(1);
  const cookie = await session(s, '1234');
  const res = await keep(s, cookie, { link: fragment });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, keepId(fragment));
  assert.equal((await list(s, cookie)).body.keeps[0].link, fragment);
  assert.equal(seal.parseSealedLink(`#${fragment}`).sender, undefined);
});
