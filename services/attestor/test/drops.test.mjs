// BACKLOG A3/A4: short links /d/<id> (src/drops.js). The store keeps only a v=2 link's public fields, under the hash of
// its canonical fragment; GET /d/<id> serves X's link-preview tags (sender only when its proof verifies here, amount
// always as "says") and a same-site refresh to /c#<link>. Growth is bounded (size, count, expiry, write limits).
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { DropStore, canonicalDrop, dropId, dropPageLine, dropPreview } from '../src/drops.js';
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
  assert.equal(page.headers.get('strict-transport-security'), 'max-age=63072000'); // G2: https only, two years
  const html = await page.text();
  assert.doesNotMatch(html, /<script/i);
  assert.equal(meta(html, 'twitter:card'), 'summary');
  // No sender proof: no sender at all (from=bob is just text), and no amount (the post hides it too).
  assert.equal(meta(html, 'og:title'), 'ZEC for one X account');
  assert.equal(meta(html, 'twitter:title'), 'ZEC for one X account');
  for (const k of ['og:title', 'og:description', 'twitter:title', 'twitter:description']) assert.doesNotMatch(meta(html, k), /bob/, k);
  assert.match(meta(html, 'og:description'), /^Only that account(, and the sender's take-back account,)? can open it\. Claim it in your browser on ZecDrop\.$/);
  for (const k of ['og:title', 'og:description']) assert.doesNotMatch(meta(html, k), /0\.05/, k);
  assert.equal(meta(html, 'og:url'), `${PAGE}/d/${id}`);
  assert.ok(html.includes(`<meta http-equiv="refresh" content="0; url=/c#${l.replace(/&/g, '&amp;')}">`));
  assert.ok(html.includes(`<a class="button primary" href="/c#${l.replace(/&/g, '&amp;')}">Open the card</a>`));

  const missing = await fetch(`${s.base}/d/AAAAAAAAAAAAAAAA`);
  assert.equal(missing.status, 404);
  const mhtml = await missing.text();
  assert.match(mhtml, /This link has expired/);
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
  assert.equal(meta(html, 'og:title'), '@bob sent ZEC to one X account');
  assert.match(meta(html, 'og:description'), /^Only that account(, and the sender's take-back account,)? can open it\. Claim it in your browser on ZecDrop\.$/);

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
    assert.equal(meta(h, 'og:title'), 'ZEC for one X account', what);
    for (const k of ['og:title', 'og:description']) assert.doesNotMatch(meta(h, k), /bob|5678/i, what);
  }
  // No amount in the link: nothing about money in the title.
  assert.deepEqual(dropPreview({ n: 't' }, null).title, 'ZEC for one X account');
  assert.deepEqual(dropPreview({ n: 't' }, { xId: '1', handle: 'Al' }).title, '@al sent ZEC to one X account');
});

test('H1 fix 14/15: the /d pages use the site stylesheet, a <main> and the ZecDrop name linking home; the preview tags and the refresh are unchanged; no CDN script injection', async (t) => {
  const s = await start({ dropLimits: { readPerIp: { limit: 2, windowMs: 60_000 } } });
  t.after(s.close);
  const l = link({ s: false });
  const { id } = await (await put(s, { link: l })).json();
  const target = `/c#${l.replace(/&/g, '&amp;')}`;
  const shell = (html) => {
    assert.ok(html.includes('<link rel="stylesheet" href="/css/pages.css">'), 'links the site stylesheet');
    assert.match(html, /<body>\n<main>\n<header class="top"><a class="brand" href="\/">ZecDrop<\/a><span class="pill-net">Testnet<\/span><\/header>\n[\s\S]*<p class="foot">[\s\S]*<\/main>\n<\/body>/);
    assert.doesNotMatch(html, /<script|style=|<style/i);
  };
  const headers = (r) => {
    // style-src 'self' only for the stylesheet (served by the pages host, the same origin as /d through its forward);
    // nothing else is allowed. no-transform keeps Cloudflare from injecting its analytics script (fix 15).
    assert.equal(r.headers.get('content-security-policy'), "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    assert.equal(r.headers.get('cache-control'), 'no-store, no-transform');
  };

  const page = await fetch(`${s.base}/d/${id}`, { headers: { 'user-agent': 'Twitterbot/1.0' } });
  assert.equal(page.status, 200);
  headers(page);
  const html = await page.text();
  shell(html);
  // The head X reads is exactly as before (D10: the preview design is the owner's choice), stylesheet aside.
  const title = 'ZEC for one X account';
  const description = 'Only that account can open it. Claim it in your browser on ZecDrop.';
  assert.equal(/<head>\n([\s\S]*)<\/head>/.exec(html)[1].replace('<link rel="stylesheet" href="/css/pages.css">\n', ''), [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<meta name="description" content="${description}">`,
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="ZecDrop">',
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta property="og:url" content="${PAGE}/d/${id}">`,
    '<meta name="twitter:card" content="summary">',
    `<meta name="twitter:title" content="${title}">`,
    `<meta name="twitter:description" content="${description}">`,
    `<meta http-equiv="refresh" content="0; url=${target}">`,
    '',
  ].join('\n'));
  assert.ok(html.includes(`<h1>Your card is ready</h1>`));
  // The page's own line says the amount the link carries (design Z2 G9); the preview tags above stay without it.
  assert.ok(html.includes('<p class="sub">0.05 testnet ZEC for one X account.</p>'));
  assert.ok(html.includes(`<div class="actions"><a class="button primary" href="${target}">Open the card</a></div>`));

  const missing = await fetch(`${s.base}/d/AAAAAAAAAAAAAAAA`);
  assert.equal(missing.status, 404);
  headers(missing);
  const mhtml = await missing.text();
  shell(mhtml);
  assert.ok(mhtml.includes('<h1>This link has expired</h1>\n<p class="sub">Or it was mistyped. Ask the sender for the longer link.</p>'));
  assert.doesNotMatch(mhtml, /refresh|\/c#|v=2/);

  await fetch(`${s.base}/d/${id}`);
  const busy = await fetch(`${s.base}/d/${id}`);
  assert.equal(busy.status, 429);
  headers(busy);
  const bhtml = await busy.text();
  shell(bhtml);
  // The limit is per visitor address (a network behind one router counts once), so the words say "this network".
  assert.ok(bhtml.includes('<h1>Too many links opened</h1>\n<p class="sub">Too many short links were opened from your network. Try again in a minute.</p>'));
  assert.doesNotMatch(bhtml, /refresh|\/c#|v=2/);
});

test('a stored copy that was changed is not served: its id no longer matches its content (a restart leaves it out, and leaves the file alone)', async (t) => {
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
  const changed = readFileSync(path, 'utf8');
  const reloaded = new DropStore({ path, now: () => T0 });
  assert.equal(reloaded.get(id), null);
  assert.ok(reloaded.get(other), 'the untouched drop still opens');
  assert.equal(readFileSync(path, 'utf8'), changed, 'loading writes nothing (F10: the line is left out in memory only)');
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
    dropLimits: { readPerIp: { limit: 5, windowMs: 60_000 } },
    log: (e) => logs.push(e),
  });
  t.after(s.close);
  const withS = link({ s: true });
  const r = await put(s, { link: withS }, { 'x-forwarded-for': '198.51.100.1' });
  const { id, keep_days } = await r.json();
  assert.equal(keep_days, 30);

  // The reclaim copy (s) is a second reader: the preview says so; without it, only the recipient. It names the account
  // the sender chose, never "the sender's own": nothing in the link binds whose that copy is (G2 review).
  const html = await (await fetch(`${s.base}/d/${id}`)).text();
  assert.equal(meta(html, 'og:description'),
    "Only that account, and the sender's take-back account, can open it. Claim it in your browser on ZecDrop.");
  assert.doesNotMatch(dropPreview({ n: 't', s: 'x' }, { xId: '5678', handle: 'bob' }).description, /sender's own|@bob too/);
  assert.equal(dropPreview({ n: 't' }, null).description, 'Only that account can open it. Claim it in your browser on ZecDrop.');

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
  assert.equal(last.headers.get('strict-transport-security'), 'max-age=63072000');
  assert.equal(last.headers.get('retry-after'), '60');
  const busy = await last.text();
  assert.match(busy, /too many requests/i);
  assert.doesNotMatch(busy, /refresh|<script|"error"/);
});

test('F10: the site\'s write day counts stored links only (not malformed writes, repeats or a full store), and a repeat is answered when the day is used up', async (t) => {
  const s = await start({ store: { maxEntries: 3 }, dropLimits: { perIp: { limit: 100, windowMs: 3_600_000 }, perDay: { limit: 2, windowMs: DAY } } });
  t.after(s.close);
  const a = link();
  assert.equal((await put(s, { link: a })).status, 200); // 1 of 2
  for (let i = 0; i < 3; i++) assert.equal((await put(s, { link: 'v=1&n=t' })).status, 400);
  assert.equal((await put(s, { link: a })).status, 200); // a repeat: still 1 of 2
  assert.equal((await put(s, { link: link() })).status, 200); // 2 of 2
  const over = await put(s, { link: link() });
  assert.equal(over.status, 429);
  assert.deepEqual(await over.json(), { error: 'drop_daily_limit' });
  // The day used up: a link already stored still gets its id back.
  assert.deepEqual(await (await put(s, { link: a })).json(), { id: dropId(a), path: `/d/${dropId(a)}`, keep_days: 365 });
  // A full store (507) costs the day nothing either.
  const f = await start({ store: { maxEntries: 1 }, dropLimits: { perIp: { limit: 100, windowMs: 3_600_000 }, perDay: { limit: 2, windowMs: DAY } } });
  t.after(f.close);
  assert.equal((await put(f, { link: link() })).status, 200); // 1 of 2
  for (let i = 0; i < 3; i++) assert.equal((await put(f, { link: link() })).status, 507);
  f.drops.map.clear(); // room again (as when entries expire)
  assert.equal((await put(f, { link: link() })).status, 200); // 2 of 2
});

test('F10: /d reads have their own per-address minute (default 600): a room\'s sign-ins do not use it up, nor the other way round', async (t) => {
  const s = await start(); // DEFAULTS.perIp 240 a minute for sign-ins, DROP_DEFAULTS.readPerIp 600 for /d
  t.after(s.close);
  const { id } = await (await put(s, { link: link() })).json();
  const session = () => fetch(`${s.base}/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: PAGE }, body: '{}' });
  for (let i = 1; i < 240; i++) assert.equal((await session()).status, 200, `sign-in request ${i + 1}`); // the put above was 1
  assert.equal((await session()).status, 429); // the sign-in minute is used up...
  for (let i = 0; i < 600; i++) {
    const r = await fetch(`${s.base}/d/${id}`, { method: i % 2 ? 'GET' : 'HEAD' });
    assert.equal(r.status, 200, `/d read ${i + 1}`); // ...and every link still opens
    await r.arrayBuffer();
  }
  const over = await fetch(`${s.base}/d/${id}`);
  assert.equal(over.status, 429);
  assert.match(await over.text(), /too many requests/i);
  s.clock.t += 60_000;
  assert.equal((await fetch(`${s.base}/d/${id}`)).status, 200);
  assert.equal((await session()).status, 200);
});

test('F10: loading drops.jsonl never rewrites it: lines that fail today\'s checks or look expired by a wrong clock come back with a right one; a prune keeps the unreadable ones', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'drops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'drops.jsonl');
  const early = new DropStore({ path, now: () => T0 });
  const old = early.put(canonicalDrop(link())).id;
  const fresh = new DropStore({ path, now: () => T0 + 9 * DAY }).put(canonicalDrop(link())).id;
  const odd = '{"id":"AAAAAAAAAAAAAAAA","f":"v=3&n=t","t":1}'; // e.g. a format a later version writes
  writeFileSync(path, `${readFileSync(path, 'utf8')}${odd}\nnot json\n`);
  const before = readFileSync(path, 'utf8');
  // A clock 400 days fast at start: the first drop looks expired. Nothing is written, and it is only hidden.
  const logs = [];
  const fast = new DropStore({ path, ttlDays: 365, now: () => T0 + 400 * DAY, log: (e) => logs.push(e) });
  assert.equal(fast.get(old), null);
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.deepEqual(logs, [{ event: 'drops_skipped_on_load', n: 2, expired: 2 }]);
  // The clock put right: every drop is back.
  const right = new DropStore({ path, now: () => T0 + 10 * DAY });
  assert.ok(right.get(old) && right.get(fresh));
  assert.equal(readFileSync(path, 'utf8'), before);
  // A full store prunes what has really expired and rewrites the file: the lines it could not read stay as they were.
  const clock = { t: T0 + 10 * DAY };
  const full = new DropStore({ path, maxEntries: 2, ttlDays: 5, now: () => clock.t });
  assert.equal(full.size, 1); // the first drop is past 5 days
  const kept = full.put(canonicalDrop(link())).id;
  assert.throws(() => full.put(canonicalDrop(link())), /store_full/); // nothing in memory has expired: no rewrite
  assert.ok(readFileSync(path, 'utf8').startsWith(before));
  clock.t = T0 + 14.5 * DAY; // the second drop (day 9) has expired, the third (day 10) has not
  const last = full.put(canonicalDrop(link())).id;
  const after = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  assert.ok(after.includes(odd) && after.includes('not json'), 'unreadable lines kept');
  assert.ok(!after.some((l) => l.includes(old) || l.includes(fresh)), 'the expired drops are gone');
  assert.deepEqual(after.filter((l) => l.startsWith('{"id"') && !l.includes('v=3')).map((l) => JSON.parse(l).id), [kept, last]);
});

test('a prune while the clock is still wrong keeps the lines that only looked expired at load (the file\'s own newest time shows them live); a line expired by that time goes (wave 2 review)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'drops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'drops.jsonl');
  const gone = new DropStore({ path, ttlDays: 5, now: () => T0 - 10 * DAY }).put(canonicalDrop(link())).id;
  const a = new DropStore({ path, ttlDays: 5, now: () => T0 }).put(canonicalDrop(link())).id;
  const b = new DropStore({ path, ttlDays: 5, now: () => T0 + 3 * DAY }).put(canonicalDrop(link())).id;
  // A clock 400 days fast at start, still fast when the full store prunes (an entry it wrote itself expires).
  const clock = { t: T0 + 400 * DAY };
  const fast = new DropStore({ path, maxEntries: 1, ttlDays: 5, now: () => clock.t });
  assert.equal(fast.size, 0);
  const c = fast.put(canonicalDrop(link())).id;
  clock.t += 6 * DAY;
  const d = fast.put(canonicalDrop(link())).id; // the prune: c is gone, the file is rewritten
  const ids = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id);
  assert.ok(!ids.includes(c) && ids.includes(d));
  assert.ok(ids.includes(a) && ids.includes(b), 'the drops that only looked expired are still in the file');
  assert.ok(!ids.includes(gone), 'a drop past the ttl of the newest line the file held is gone');
  // The clock put right: they are back.
  const right = new DropStore({ path, ttlDays: 5, now: () => T0 + 4 * DAY });
  assert.ok(right.get(a) && right.get(b));
});

test('G2: a torn last line in drops.jsonl (a crash during an append) is skipped alone; the next short link goes on its own line and survives a restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'drops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'drops.jsonl');
  const a = canonicalDrop(link());
  new DropStore({ path, now: () => T0 }).put(a);
  const whole = readFileSync(path, 'utf8');
  const torn = whole + whole.slice(0, 120); // half of a second line, no newline
  writeFileSync(path, torn);
  const logs = [];
  const store = new DropStore({ path, now: () => T0 + 1, log: (e) => logs.push(e) });
  assert.deepEqual(logs, [{ event: 'drops_skipped_on_load', n: 1, expired: 0 }]);
  const b = canonicalDrop(link());
  assert.equal(store.put(b).created, true);
  assert.ok(readFileSync(path, 'utf8').startsWith(torn), 'appended only, nothing rewritten');
  const after = [];
  const restarted = new DropStore({ path, now: () => T0 + 2, log: (e) => after.push(e) });
  assert.ok(restarted.get(dropId(a.fragment)) && restarted.get(dropId(b.fragment)), 'the acknowledged link is still served');
  assert.deepEqual(after, [{ event: 'drops_skipped_on_load', n: 1, expired: 0 }], 'only the torn line is lost');
  // A file that ends cleanly gets no blank line.
  restarted.put(canonicalDrop(link()));
  assert.ok(!readFileSync(path, 'utf8').includes('\n\n'));
});

test('G2: an append to drops.jsonl that fails part-way (disk full) loses only its own line; the next short link survives a restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'drops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'drops.jsonl');
  let clock = T0;
  const store = new DropStore({ path, now: () => (clock += 1) });
  const a = canonicalDrop(link());
  store.put(a);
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
  const lost = canonicalDrop(link());
  assert.throws(() => store.put(lost), /ENOSPC/);
  restore();
  assert.equal(store.get(dropId(lost.fragment)), null, 'a failed write is never served');
  const b = canonicalDrop(link());
  assert.equal(store.put(b).created, true);
  // A write that fails before any byte reaches the file costs at most a blank line.
  fs.appendFileSync = failing(0);
  syncBuiltinESMExports();
  assert.throws(() => store.put(canonicalDrop(link())), /ENOSPC/);
  restore();
  const c = canonicalDrop(link());
  store.put(c);
  const logs = [];
  const restarted = new DropStore({ path, now: () => clock + 1, log: (e) => logs.push(e) });
  for (const d of [a, b, c]) assert.ok(restarted.get(dropId(d.fragment)), 'every acknowledged link is still served');
  assert.deepEqual(logs, [{ event: 'drops_skipped_on_load', n: 1, expired: 0 }], 'only the part-written line is lost');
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
  assert.equal(meta(html, 'og:title'), '@alice sent ZEC to one X account');
  assert.ok(html.includes(`url=/c#${fragment.replace(/&/g, '&amp;')}`));
});

test('the API host adds HSTS to every answer it gives, /d and /api alike (G2 review: deploy/envoy.yaml)', () => {
  const yaml = readFileSync(new URL('../../../deploy/envoy.yaml', import.meta.url), 'utf8');
  // The route_config-level list (before virtual_hosts) applies to every route, direct answers included.
  const top = /route_config:[\s\S]*?response_headers_to_add:([\s\S]*?)virtual_hosts:/.exec(yaml);
  assert.ok(top, 'route_config has its own response_headers_to_add');
  assert.match(top[1], /key: strict-transport-security, value: "max-age=63072000"/);
});

test('design Z2 G9: the /d page\'s line says the amount when the link carries one; the preview title does not', () => {
  assert.equal(dropPageLine({ n: 't', a: '0.01' }, null), '0.01 testnet ZEC for one X account');
  assert.equal(dropPageLine({ n: 'r', a: '2' }, null), '2 testnet ZEC for one X account');
  assert.equal(dropPageLine({ n: 't', a: '0.01' }, { xId: '1', handle: 'Al' }), '@al sent 0.01 testnet ZEC to one X account');
  assert.equal(dropPageLine({ n: 't' }, null), 'ZEC for one X account');
  assert.equal(dropPageLine({ n: 't' }, { xId: '1', handle: 'Al' }), '@al sent ZEC to one X account');
  assert.equal(dropPreview({ n: 't', a: '0.01' }, null).title, 'ZEC for one X account');
});
