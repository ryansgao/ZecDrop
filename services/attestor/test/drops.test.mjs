// BACKLOG A3/A4: short links /d/<id> (src/drops.js). The store keeps only a v=2 link's public fields, under the hash of
// its canonical fragment; GET /d/<id> serves X's link-preview tags (sender only when its proof verifies here, amount
// always as "says") and a same-site refresh to /c#<link>. Growth is bounded (size, count, expiry, write limits).
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { DropStore, canonicalDrop, dropId, dropPreview } from '../src/drops.js';
import { signSenderProof } from '../src/sender.js';
import { createAttestor } from '../src/server.js';

const T0 = Date.UTC(2026, 11, 12, 12, 0, 0);
const PAGE = 'https://zec.example';
const DAY = 24 * 60 * 60 * 1000;

/** A structurally valid v=2 envelope (version 2, U a real G2 point); its AEAD is random, so it opens for nobody. */
function envelope(version = 2) {
  const u = bls12_381.G2.Point.BASE.multiply(BigInt(1 + Math.floor(Math.random() * 1e9))).toBytes(true);
  const b = new Uint8Array([version, ...randomBytes(16), ...u, ...randomBytes(24), ...randomBytes(48)]);
  return Buffer.from(b).toString('base64url');
}

function link({ n = 't', a = '0.05', from = 'bob', s = true } = {}) {
  const parts = ['v=2', `n=${n}`, 'h=3712345', `r=${envelope()}`];
  if (s) parts.push(`s=${envelope()}`);
  if (a !== null) parts.push(`a=${a}`);
  if (from !== null) parts.push(`from=${from}`);
  return parts.join('&');
}

/** Adds a sender proof as the attestor signs it (POST /session/sender) for `fields`. */
function withProof(fields, sk, { xId = '5678', handle = 'bob', iat = T0 / 1000 - 60, mode = 'mock' } = {}) {
  const sig = signSenderProof(sk, xId, handle, iat, sha256(utf8ToBytes(fields)), mode);
  return `${fields}&p=${xId}.${iat}.${Buffer.from(sig).toString('base64url')}`;
}

async function start(opts = {}) {
  const clock = { t: T0 };
  const sk = opts.signingKey ?? ed25519.utils.randomSecretKey();
  const drops = opts.drops ?? new DropStore({ now: () => clock.t, ...(opts.store ?? {}) });
  const att = createAttestor({ mode: 'mock', signingKey: sk, now: () => clock.t, drops, publicOrigin: PAGE, ...opts });
  const server = att.server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { att, sk, clock, base, drops, close: () => server.close() };
}

const put = (s, body, headers = {}) =>
  fetch(`${s.base}/drops`, { method: 'POST', headers: { 'content-type': 'application/json', origin: PAGE, ...headers }, body: JSON.stringify(body) });
const meta = (html, key) => {
  const m = new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)">`).exec(html);
  return m ? m[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"') : null;
};

test('id: the first 12 bytes of SHA-256("zecdrop-drop-v1" 0x00 fragment), base64url (vector shared with web unit tests)', () => {
  assert.equal(dropId('v=2&n=t&h=1&r=x'), 'aqV5YUiJ2MVSa1ec');
  assert.match(dropId(link()), /^[A-Za-z0-9_-]{16}$/);
});

test('canonical form: keys in builder order whatever the posted order; only v=2 testnet/regtest links, strictly', () => {
  const l = link();
  const shuffled = l.split('&').reverse().join('&');
  assert.equal(canonicalDrop(shuffled).fragment, l);
  assert.equal(canonicalDrop(`#${l}`).fragment, l);
  const sk = ed25519.utils.randomSecretKey();
  const proved = withProof(l, sk);
  assert.equal(canonicalDrop(proved).fields, l);
  const bad = [
    l.replace('v=2', 'v=1'), // unbound fields
    l.replace('n=t', 'n=m'), // mainnet sealed cards are refused
    `${l}&x=1`, `${l}&a=1`, // unknown, duplicate
    l.replace('a=0.05', 'a=0.123456789'), l.replace('from=bob', 'from=b%20b'),
    l.replace(/r=[^&]+/, `r=${envelope(1)}`), // a version 1 envelope
    l.replace(/r=[^&]+/, `r=${'A'.repeat(247)}`), // U is not a curve point
    l.replace(/r=[^&]+/, 'r=AAAA'),
    `${l}&p=junk`,
    'v=2&n=t&h=1', '', `${l}&from2=${'x'.repeat(1100)}`,
  ];
  for (const b of bad) assert.throws(() => canonicalDrop(b), /bad_link/, b.slice(0, 60));
});

test('POST /drops stores the public fields under the content id; the same link again is the same id; /d/<id> previews and refreshes to /c', async (t) => {
  const s = await start();
  t.after(s.close);
  const l = link({ s: true });
  const r = await put(s, { link: l });
  assert.equal(r.status, 200);
  const { id, path } = await r.json();
  assert.equal(id, dropId(l));
  assert.equal(path, `/d/${id}`);
  const again = await put(s, { link: l.split('&').reverse().join('&') });
  // keep_days: how long the short link (and so a reclaim copy reached through it) is kept; the send page says it.
  assert.deepEqual(await again.json(), { id, path, keep_days: 365 });
  assert.equal(s.drops.size, 1);

  const page = await fetch(`${s.base}/d/${id}`, { headers: { 'user-agent': 'Twitterbot/1.0' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(page.headers.get('content-security-policy'), /^default-src 'none';/);
  const html = await page.text();
  assert.doesNotMatch(html, /<script/i);
  assert.equal(meta(html, 'twitter:card'), 'summary');
  // No sender proof: no sender at all (from=bob is just text), and the amount is the link's word.
  assert.equal(meta(html, 'og:title'), 'A ZecDrop: the link says 0.05 testnet ZEC');
  assert.equal(meta(html, 'twitter:title'), 'A ZecDrop: the link says 0.05 testnet ZEC');
  for (const k of ['og:title', 'og:description', 'twitter:title', 'twitter:description']) assert.doesNotMatch(meta(html, k), /bob/, k);
  assert.match(meta(html, 'og:description'), /^The sender is not checked\./);
  assert.equal(meta(html, 'og:url'), `${PAGE}/d/${id}`);
  assert.ok(html.includes(`<meta http-equiv="refresh" content="0; url=/c#${l.replace(/&/g, '&amp;')}">`));
  assert.ok(html.includes(`<a href="/c#${l.replace(/&/g, '&amp;')}">Open the card</a>`));

  const missing = await fetch(`${s.base}/d/AAAAAAAAAAAAAAAA`);
  assert.equal(missing.status, 404);
  const mhtml = await missing.text();
  assert.match(mhtml, /unknown here, or it expired/);
  assert.doesNotMatch(mhtml, /refresh/);
  assert.equal((await fetch(`${s.base}/d/not-an-id`)).status, 404);
});

test('the preview names the sender only when the sender proof verifies with this attestor\'s key (A2), lowercased, and still says "says"', async (t) => {
  const s = await start();
  t.after(s.close);
  const plain = link({ from: 'Bob' });
  const proved = withProof(plain, s.sk, { handle: 'Bob' });
  const { id } = await (await put(s, { link: proved })).json();
  const html = await (await fetch(`${s.base}/d/${id}`)).text();
  assert.equal(meta(html, 'og:title'), '@bob sent you a ZecDrop that says 0.05 testnet ZEC');
  assert.match(meta(html, 'og:description'), /^@bob \(X account #5678\) was signed in with X when making this link\./);

  const cases = {
    'another key': withProof(plain, ed25519.utils.randomSecretKey(), { handle: 'Bob' }),
    'real-mode tag on a mock attestor': withProof(plain, s.sk, { handle: 'Bob', mode: 'real' }),
    'proof moved onto another card': `${link({ from: 'Bob' })}&p=${proved.split('&p=')[1]}`,
    'regtest card (no checked senders there)': withProof(link({ n: 'r', from: 'Bob' }), s.sk, { handle: 'Bob' }),
    'from is not a handle': withProof(link({ from: '5678' }), s.sk, { handle: 'bob' }),
  };
  for (const [what, l] of Object.entries(cases)) {
    const r = await put(s, { link: l });
    assert.equal(r.status, 200, what);
    const h = await (await fetch(`${s.base}/d/${(await r.json()).id}`)).text();
    assert.match(meta(h, 'og:title'), /^A ZecDrop/, what);
    for (const k of ['og:title', 'og:description']) assert.doesNotMatch(meta(h, k), /bob|5678/i, what);
  }
  // No amount in the link: nothing about money in the title.
  assert.deepEqual(dropPreview({ n: 't' }, null).title, 'A ZecDrop for one X account');
  assert.deepEqual(dropPreview({ n: 't' }, { xId: '1', handle: 'Al' }).title, '@al sent you a ZecDrop');
});

test('a stored copy that was changed is not served: its id no longer matches its content (and a restart drops the line)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'drops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'drops.jsonl');
  const l = link();
  const store = new DropStore({ path, now: () => T0 });
  const { id } = store.put(canonicalDrop(l));
  const other = store.put(canonicalDrop(link())).id;
  assert.equal(new DropStore({ path, now: () => T0 }).get(id).fragment, l); // survives a restart
  // Someone with write access to the volume raises the amount.
  writeFileSync(path, readFileSync(path, 'utf8').replace('a=0.05', 'a=10000000'));
  const reloaded = new DropStore({ path, now: () => T0 });
  assert.equal(reloaded.get(id), null);
  assert.ok(reloaded.get(other), 'the untouched drop still opens');
  assert.ok(!readFileSync(path, 'utf8').includes(id), 'the changed line is gone from the file');
  // In memory too: a changed entry is refused at serve time.
  store.map.get(other).fragment = store.map.get(other).fragment.replace('a=0.05', 'a=1');
  assert.equal(store.get(other), null);

  const s = await start({ drops: reloaded });
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/d/${id}`)).status, 404);
});

test('bounds: entry cap (507 store_full; expired entries make room), expiry, per-IP and daily write limits, same-origin only, write-once ids', async (t) => {
  const s = await start({ store: { maxEntries: 2, ttlDays: 10 }, dropLimits: { perIp: { limit: 4, windowMs: 3_600_000 }, perDay: { limit: 6, windowMs: DAY } } });
  t.after(s.close);
  const a = await (await put(s, { link: link() })).json();
  s.clock.t += 5 * DAY;
  assert.equal((await put(s, { link: link() })).status, 200);
  const full = await put(s, { link: link() });
  assert.equal(full.status, 507);
  assert.deepEqual(await full.json(), { error: 'store_full' });
  // Day 11: the first drop expired, so it is gone and its room is reused.
  s.clock.t += 6 * DAY;
  assert.equal((await fetch(`${s.base}/d/${a.id}`)).status, 404);
  assert.equal((await put(s, { link: link() })).status, 200);
  assert.equal(s.drops.size, 2);

  // Write limits (store cap out of the way): 4 an hour per address, 6 a day for the whole site.
  const w = await start({ dropLimits: { perIp: { limit: 4, windowMs: 3_600_000 }, perDay: { limit: 6, windowMs: DAY } } });
  t.after(w.close);
  for (let i = 0; i < 4; i++) assert.equal((await put(w, { link: link() })).status, 200);
  const limited = await put(w, { link: link() });
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: 'drop_rate_limited' });
  w.clock.t += 3_600_000; // a new hour, the same day: 4 of the site's 6 used
  for (let i = 0; i < 2; i++) assert.equal((await put(w, { link: link() })).status, 200);
  const daily = await put(w, { link: link() });
  assert.equal(daily.status, 429);
  assert.deepEqual(await daily.json(), { error: 'drop_daily_limit' });

  // Only the pages themselves may write; reading /d needs no origin (X's crawler sends none).
  const s2 = await start();
  t.after(s2.close);
  assert.equal((await put(s2, { link: link() }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(`${s2.base}/drops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ link: link() }) })).status, 403);
  assert.equal((await put(s2, { link: link() }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.deepEqual(await (await put(s2, { link: 'v=1&n=t' })).json(), { error: 'bad_link' });
  // A colliding id never overwrites (simulated: the slot holds other content).
  const l = link();
  s2.drops.map.set(dropId(l), { fragment: link(), t: T0 });
  assert.deepEqual(await (await put(s2, { link: l })).json(), { error: 'drop_id_taken' });
});

test('review fixes: keep_days follows the store, the reclaim reader is named, a /d 429 is a page, writes leave an address tag, store_full is logged', async (t) => {
  const logs = [];
  const s = await start({
    store: { maxEntries: 2, ttlDays: 30 },
    trustedProxies: ['127.0.0.1'],
    perIp: { limit: 6, windowMs: 60_000 },
    log: (e) => logs.push(e),
  });
  t.after(s.close);
  const withS = link({ s: true });
  const r = await put(s, { link: withS }, { 'x-forwarded-for': '198.51.100.1' });
  const { id, keep_days } = await r.json();
  assert.equal(keep_days, 30);

  // The reclaim copy (s) is a second reader: the preview says so; without it, only the recipient.
  const html = await (await fetch(`${s.base}/d/${id}`)).text();
  assert.equal(meta(html, 'og:description'),
    'The sender is not checked. Only the X account it was sealed to, and the sender\'s own account (to take it back), can open it; the amount is read from the Zcash network when it opens.');
  assert.match(dropPreview({ n: 't' }, null).description, /Only the X account it was sealed to can open it;/);

  // Two visitors (as the proxy reports them) land in two write buckets, and the log tells them apart without the address.
  await put(s, { link: link() }, { 'x-forwarded-for': '203.0.113.7' });
  const tags = logs.filter((e) => e.event === 'drop_put').map((e) => e.ip_tag);
  assert.equal(tags.length, 2);
  assert.match(tags[0], /^[0-9a-f]{8}$/);
  assert.notEqual(tags[0], tags[1]);
  assert.ok(!JSON.stringify(logs).includes('198.51.100.1'), 'no raw address in the log');
  const full = await put(s, { link: link() }, { 'x-forwarded-for': '203.0.113.7' });
  assert.equal(full.status, 507);
  assert.deepEqual(logs.filter((e) => e.event === 'drop_store_full'), [{ event: 'drop_store_full', n: 2 }]);

  // A read over the per-address limit: people and X's crawler land here, so a page, not a JSON body.
  let last;
  for (let i = 0; i < 6; i++) last = await fetch(`${s.base}/d/${id}`, { headers: { 'x-forwarded-for': '203.0.113.7' } });
  assert.equal(last.status, 429);
  assert.equal(last.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(last.headers.get('content-security-policy'), /^default-src 'none';/);
  assert.equal(last.headers.get('retry-after'), '60');
  const busy = await last.text();
  assert.match(busy, /too many requests/i);
  assert.doesNotMatch(busy, /refresh|<script|"error"/);
});

test('store bounds are positive whole numbers: the constructor refuses others, and the server will not start on them', () => {
  for (const bad of [NaN, 0, -1, 1.5, Infinity, '20000']) {
    assert.throws(() => new DropStore({ maxEntries: bad }), /maxEntries/, String(bad));
    assert.throws(() => new DropStore({ ttlDays: bad }), /ttlDays/, String(bad));
  }
  const bin = fileURLToPath(new URL('../bin/attestor.mjs', import.meta.url));
  const run = (extra) => spawnSync(process.execPath, [bin], {
    env: { PATH: process.env.PATH, ATTESTOR_MODE: 'mock', ATTESTOR_PORT: '0', ATTESTOR_KEY_PATH: '/nonexistent/never-created.json', ...extra },
    encoding: 'utf8',
    timeout: 60_000,
  });
  for (const [k, v] of [['DROPS_MAX', '20k'], ['DROPS_MAX', '0'], ['DROPS_TTL_DAYS', '1e400'], ['DROPS_TTL_DAYS', '-3'], ['DROPS_TTL_DAYS', '7.5']]) {
    const r = run({ [k]: v });
    assert.equal(r.status, 2, `${k}=${v}`);
    assert.match(r.stderr, new RegExp(`${k} must be a positive whole number`), `${k}=${v}`);
  }
});

test('no drop store configured: /drops and /d are plain 404s', async (t) => {
  const sk = ed25519.utils.randomSecretKey();
  const att = createAttestor({ mode: 'mock', signingKey: sk });
  const server = att.server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/d/AAAAAAAAAAAAAAAA`)).status, 404);
  assert.equal((await fetch(`${base}/drops`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1' }, body: '{}' })).status, 404);
});

// Interop with packages/seal (built output): what the send page builds is what the store accepts and keeps, byte for
// byte, and the server's sender check agrees with the claim page's. Skipped when packages/seal/dist is absent.
const sealUrl = new URL('../../../packages/seal/dist/node/index.js', import.meta.url);
const skipSeal = existsSync(sealUrl) ? false : 'packages/seal/dist not built';

test('packages/seal interop: a link from buildSealedLink is stored as written, and its preview sender matches verifySenderProof', { skip: skipSeal }, async (t) => {
  const seal = await import(sealUrl.href);
  const s = await start();
  t.after(s.close);
  const mk = seal.mockMasterKey();
  const fields = { network: 't', height: 3_900_000, amount: '0.05', from: 'Alice' };
  const bound = seal.linkMeta(fields);
  const secret = randomBytes(32);
  const input = { origin: PAGE, ...fields, recipient: seal.sealCard(secret, '1234', 't', mk.mpkHex, { meta: bound }).bytes, sender: seal.sealCard(secret, '5678', 't', mk.mpkHex, { meta: bound }).bytes };
  const iat = T0 / 1000 - 60;
  const sig = signSenderProof(s.sk, '5678', 'Alice', iat, seal.senderProofDigest(input), 'mock');
  const long = seal.buildSealedLink({ ...input, proof: seal.senderProofParam('5678', iat, sig) });
  const fragment = new URL(long).hash.slice(1);
  const { id } = await (await put(s, { link: fragment })).json();
  assert.equal(id, dropId(fragment));
  assert.equal(s.drops.get(id).fragment, fragment);
  assert.ok(seal.verifySenderProof(seal.parseSealedLink(long), s.att.pubkey, 'mock'));
  const html = await (await fetch(`${s.base}/d/${id}`)).text();
  assert.equal(meta(html, 'og:title'), '@alice sent you a ZecDrop that says 0.05 testnet ZEC');
  assert.ok(html.includes(`url=/c#${fragment.replace(/&/g, '&amp;')}`));
});
