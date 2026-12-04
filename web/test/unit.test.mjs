// Unit tests for the pure page helpers (node:test).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { bech32m } from '@scure/base';
import {
  accountName, bearerShareText, composeIntent, fromClaimText, fundingAmount, inXViewer, isGiftLink, isNewAccount,
  normAmount, normHandle, normXId, oauthErrorText, oauthReturn, parseFragment, parseSendFragment, reclaimNeedsConfirm,
  replyText, safariLink, sendModeFor, toHex, zatsToZec, zecToZats,
} from '../js/util.js';

test('bot send link fragment: valid values kept, invalid dropped', () => {
  assert.deepEqual(parseSendFragment('#to=1234&a=0.05&from=5678'), { to: '1234', amount: '0.05', from: '5678' });
  assert.deepEqual(parseSendFragment('#to=@alice&a=1e3&from=0123'), { to: null, amount: null, from: null });
  assert.deepEqual(parseSendFragment('#to=1&to=2'), { to: null, amount: null, from: null });
  assert.deepEqual(parseSendFragment(''), { to: null, amount: null, from: null });
});

test('X ids are canonical decimal below 2^64; handles are not ids', () => {
  assert.equal(normXId(' 1234 '), '1234');
  assert.equal(normXId('18446744073709551615'), '18446744073709551615');
  assert.equal(normXId('18446744073709551616'), null);
  for (const bad of ['0', '012', 'alice', '@1234', '12.0', '-5', '']) assert.equal(normXId(bad), null, bad);
  assert.equal(normHandle('@Alice_1'), 'Alice_1');
  assert.equal(normHandle('a-b'), null);
});

test('amounts: at most 8 decimals, non-zero, exact zats arithmetic', () => {
  assert.equal(normAmount('0.05'), '0.05');
  for (const bad of ['0', '0.0', '.5', '1.123456789', '01', '1e3', '-1']) assert.equal(normAmount(bad), null, bad);
  assert.equal(zecToZats('0.05'), 5_000_000n);
  assert.equal(zecToZats('21000000'), 2_100_000_000_000_000n);
  assert.equal(zatsToZec(5_010_000n), '0.0501');
  assert.equal(fundingAmount('0.05'), '0.0501');
  assert.equal(fundingAmount('1'), '1.0001');
  assert.equal(fundingAmount('0.00000001'), '0.00010001');
});

test("X's in-app viewer detected by user agent", () => {
  assert.ok(inXViewer('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Twitter for iPhone/11.20'));
  assert.ok(inXViewer('Mozilla/5.0 (Linux; Android 14; Pixel 8) TwitterAndroid'));
  assert.ok(inXViewer('Mozilla/5.0 (Linux; Android 14; K; wv) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36'));
  assert.ok(!inXViewer('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'));
  assert.ok(!inXViewer('Mozilla/5.0 (X11; Linux x86_64) Chrome/131 Safari/537.36'));
});

test('reply text, compose intent and Safari link', () => {
  const link = 'https://zec.to/c#v=1&n=t&h=1&r=AAAA';
  const t = replyText('alice', link);
  assert.equal(t, `@alice I sent you some ZEC (private Zcash). Only your X account can claim it: ${link}`);
  assert.ok(!replyText(null, link).includes('@'));
  const u = new URL(composeIntent(t));
  assert.equal(u.origin + u.pathname, 'https://x.com/intent/tweet');
  assert.equal(u.searchParams.get('text'), t); // & and # in the sealed link survive encoding
  assert.equal(safariLink(link), 'x-safari-' + link);
  assert.equal(safariLink('http://127.0.0.1/c#x'), 'x-safari-http://127.0.0.1/c#x');
  assert.equal(safariLink('javascript:alert(1)'), null);
});

test('fragment parser and hex', () => {
  assert.deepEqual([...parseFragment('#a=1&b=x%20y')], [['a', '1'], ['b', 'x y']]);
  assert.throws(() => parseFragment('#=1'));
  assert.equal(toHex(new Uint8Array([0, 15, 255])), '000fff');
});

test('static build has every page asset, the CSP and the routes', async () => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, readFileSync } = await import('node:fs');
  const web = new URL('..', import.meta.url).pathname;
  execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: web });
  for (const f of ['send.html', 'claim.html', 'js/send.js', 'js/claim.js', 'js/common.js', 'js/util.js', 'css/pages.css',
    'lib/seal.browser.js', 'lib/card/zcard.js', 'lib/card/zcard_bg.wasm']) assert.ok(existsSync(`${web}dist/${f}`), f);
  assert.match(readFileSync(`${web}dist/_headers`, 'utf8'), /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(readFileSync(`${web}dist/_redirects`, 'utf8'), /^\/s \/send\.html 200\n\/c \/claim\.html 200\n$/);
});

test('reclaim id from a send link is never trusted silently (crafted /s#to=1234&a=0.5&from=9999)', () => {
  const frag = parseSendFragment('#to=1234&a=0.5&from=9999');
  assert.equal(frag.from, '9999');
  // Came from the link, no signed-in sender: an explicit tick is required.
  assert.equal(reclaimNeedsConfirm({ reclaimId: '9999', linkFrom: frag.from, signedIn: null }), true);
  // Signed in as 5678 and the link says 9999: the page uses 5678 (no tick), but switching back to 9999 needs one.
  assert.equal(reclaimNeedsConfirm({ reclaimId: '5678', linkFrom: '9999', signedIn: '5678' }), false);
  assert.equal(reclaimNeedsConfirm({ reclaimId: '9999', linkFrom: '9999', signedIn: '5678' }), true);
  // The link's from= is the signed-in sender: confirmed by the sign-in.
  assert.equal(reclaimNeedsConfirm({ reclaimId: '9999', linkFrom: '9999', signedIn: '9999' }), false);
  // Typed by the sender (not what the link said), or empty: no tick.
  assert.equal(reclaimNeedsConfirm({ reclaimId: '4242', linkFrom: '9999', signedIn: null }), false);
  assert.equal(reclaimNeedsConfirm({ reclaimId: '4242', linkFrom: null, signedIn: null }), false);
  assert.equal(reclaimNeedsConfirm({ reclaimId: null, linkFrom: '9999', signedIn: null }), false);
});

test('account names are keyed to the id; new accounts are flagged', () => {
  assert.equal(accountName({ id: '9999', handle: 'mallory' }), '@mallory (X account #9999)');
  assert.equal(accountName({ id: '9999', handle: null }), 'X account #9999');
  assert.equal(accountName({ id: '9999', handle: 'bad handle!' }), 'X account #9999');
  const now = Date.parse('2026-12-04T00:00:00Z');
  assert.equal(isNewAccount('2026-11-29T00:00:00Z', now), true);
  assert.equal(isNewAccount('2019-03-02T00:00:00Z', now), false);
  assert.equal(isNewAccount(undefined, now), false);
});

test("claim page labels the link's from= as unverified", () => {
  assert.equal(fromClaimText('bob'), 'the link says it is from @bob');
  assert.equal(fromClaimText('5678'), 'the link says it is from X account #5678');
  assert.equal(fromClaimText(undefined), 'not given');
});

test('X sign-in returns: success, error, and plain card fragments told apart', () => {
  assert.deepEqual(oauthReturn('#x_id=1234&expiry=9&i0=aa&a0=bb'), { kind: 'success', error: null });
  assert.deepEqual(oauthReturn('#error=x_denied'), { kind: 'error', error: 'x_denied' });
  assert.deepEqual(oauthReturn('#error=x_denied&error=x'), { kind: 'error', error: 'malformed' });
  assert.equal(oauthReturn('#v=1&n=t&h=5&r=AAAA&from=bob'), null);
  assert.equal(oauthReturn(''), null);
  assert.match(oauthErrorText('x_denied'), /cancelled or refused\. Try signing in again\.$/);
  assert.match(oauthErrorText('weird_code'), /^X sign-in failed\. Try signing in again\. \(weird_code\)$/);
  assert.match(oauthErrorText('<script>'), /\(unknown\)$/); // codes from the URL are never echoed raw
});

test('send mode: bot links open in Post mode, everything else in Send by message', () => {
  assert.equal(sendModeFor('#to=1234&a=0.5&from=9999'), 'x');
  assert.equal(sendModeFor('#from=5678'), 'x');
  assert.equal(sendModeFor(''), 'bearer');
  assert.equal(sendModeFor('#a=0.5'), 'bearer');
  assert.equal(sendModeFor('#garbage'), 'bearer');
});

// Send by message: the link the page hands out, built by the same card WASM the page loads (packages/card/pkg).
const HRP = { m: 'zgift', t: 'zgifttest', r: 'zgiftregtest' };
const cardWasm = async () => {
  const pkg = new URL('../../packages/card/pkg/', import.meta.url);
  const m = await import(new URL('zcard.js', pkg));
  m.initSync({ module: readFileSync(new URL('zcard_bg.wasm', pkg)) });
  return m;
};

test('bearer link: made and parsed by packages/card WASM, 32-byte secret, HRP matches the network', async () => {
  const m = await cardWasm();
  for (const n of ['t', 'r']) {
    const card = m.newCard(n, 3_900_000, '0.05', null);
    assert.ok(isGiftLink(card.link), card.link);
    const parsed = m.parseLink(card.link);
    assert.equal(parsed.secretHex, card.secretHex);
    assert.equal(parsed.n, n);
    assert.equal(parsed.height, 3_900_000);
    assert.equal(parsed.address, card.address);
    const key = new URLSearchParams(card.link.split('#')[1]).get('key');
    const { prefix, words } = bech32m.decode(key, 1000);
    assert.equal(prefix, HRP[n]);
    const bytes = bech32m.fromWords(words);
    assert.equal(bytes.length, 32);
    assert.equal(toHex(bytes), card.secretHex);
  }
  assert.ok(!isGiftLink('https://evil.example/#v=1&key=zgifttest1abc&height=1'));
  assert.ok(!isGiftLink('https://gift.zodl.com/#v=1&height=1'));
  assert.ok(!bearerShareText().includes('http')); // the link travels as the share's url, once
});

test('dev server proxy passes cookies both ways (the attestor binds OAuth state to the browser with one)', async () => {
  const http = await import('node:http');
  const { createDevServer } = await import('../dev-server.mjs');
  const up = http.createServer((req, res) => {
    res.writeHead(302, { location: 'https://x.com/i/oauth2/authorize?x=1', 'set-cookie': ['a=1; Path=/api/attestor/oauth/callback', 'b=2'] });
    res.end(JSON.stringify({ cookie: req.headers.cookie ?? null }));
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const dev = createDevServer({ attestorUrl: `http://127.0.0.1:${up.address().port}`, keyserviceUrl: 'http://127.0.0.1:9' });
  await new Promise((r) => dev.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${dev.address().port}/api/attestor/oauth/start?q=1`, { headers: { cookie: 'zcard_oauth_state=abc' }, redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.deepEqual(res.headers.getSetCookie(), ['a=1; Path=/api/attestor/oauth/callback', 'b=2']);
    assert.deepEqual(await res.json(), { cookie: 'zcard_oauth_state=abc' });
  } finally {
    dev.close();
    up.close();
  }
});

test('dust floor: 5,000 zats or less is refused, 5,001 and up allowed', async () => {
  const { aboveDust } = await import('../js/util.js');
  for (const a of ['0.00005', '0.00001', '0.00000001', '0']) assert.equal(aboveDust(a), false, a);
  for (const a of ['0.00005001', '0.0001', '1', '12.5']) assert.equal(aboveDust(a), true, a);
});
