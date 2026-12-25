// Unit tests for the pure page helpers (node:test).
import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { bech32m } from '@scure/base';
import {
  accountName, amountBeforeOpenText, amountOnChainText, amountUncheckedText, bearerShareText, composeIntent, fromClaimText, unsignedSenderLine, RECLAIM_IS_RECIPIENT_TEXT, fundingAmount, inXViewer, isGiftLink, isNewAccount,
  normAmount, normHandle, normXId, oauthErrorText, oauthReturn, parseFragment, parseSendFragment, reclaimNeedsConfirm,
  replyText, safariLink, sendModeFor, toHex, zatsToZec, zecToZats,
  bearerLinkFromFragment, claimHereLink, progressLine, progressStep, keyNetworkFor, relayerErrorText, sessionErrorText,
  dayText, fromCheckedText, senderCheckedNote, senderFromGate, senderProofMode, sendSignInReturn,
  blocksWaitText, cardChainState, engineErrorKind, engineErrorText, raceNoteText, sentText, serverBehind, sweepDroppedText,
  sweepExpiredText, sweepFailureText, sweepRefusalText, watchLineText, SEALED_STAY,
  sendSignInErrorText, senderScopeText, shownHandle, dropId, shortLinkFailText, keepDaysOf, postFirstText, shortLinkNote,
  FUNDED_CONFIRMATIONS, fundingCheckErrorText, fundingCheckStops, fundingState, fundStepText, paymentRequest, qrPathData,
} from '../js/util.js';
import { NEAR_SEAL } from '../js/near-constants.js';
import { KEY_STILL_WAITING, keyWaitKind, keyWaitText } from '../js/util.js';
import { insecurePageText, recipientNeedsConfirm, siteFailCode, STORAGE_BLOCKED_TEXT, xProfileLink } from '../js/util.js';
import { FROM_CHECKED, FROM_UNCHECKED, amountBeforeOpenLine, unitOf, watchTitleText } from '../js/util.js'; // design-z2
import { BAD_LINK_TEXT, engineErrorDetail, replaceCardQuestion, SENDER_CHECK_FAILED_TEXT, staleCardText } from '../js/util.js'; // H1 fixes
import { keptRowLines, noBreakName, redeemNoteText } from '../js/util.js'; // design Z2 gaps

test('bot send link fragment: valid values kept, invalid dropped', () => {
  assert.deepEqual(parseSendFragment('#to=1234&a=0.05&from=5678'), { to: '1234', amount: '0.05', from: '5678', handle: null });
  assert.deepEqual(parseSendFragment('#to=@alice&a=1e3&from=0123'), { to: null, amount: null, from: null, handle: null });
  assert.deepEqual(parseSendFragment('#to=1&to=2'), { to: null, amount: null, from: null, handle: null });
  assert.deepEqual(parseSendFragment(''), { to: null, amount: null, from: null, handle: null });
});

test('send link handle hint h= (FORMAT-v1 §6): X handle rules, case kept, no @; ignored when to= is there; invalid dropped', () => {
  assert.deepEqual(parseSendFragment('#h=Alice_1&a=0.5'), { to: null, amount: '0.5', from: null, handle: 'Alice_1' });
  assert.equal(parseSendFragment('#h=abcdefghijklmno').handle, 'abcdefghijklmno'); // 15 characters, the most X allows
  assert.equal(parseSendFragment('#h=_').handle, '_');
  // to= wins: the hint is ignored whenever the link carries a to=, even one that is dropped as invalid.
  assert.deepEqual(parseSendFragment('#to=1234&h=alice&a=0.5'), { to: '1234', amount: '0.5', from: null, handle: null });
  assert.equal(parseSendFragment('#to=@alice&h=alice').handle, null);
  // Invalid hints are dropped silently, never "repaired".
  for (const bad of ['', '@alice', '%40alice', 'abcdefghijklmnop', 'a-b', 'a.b', 'al ice', 'alice%20', '%20alice', 'ali%C3%A7e', '1234%26to%3D5']) {
    assert.equal(parseSendFragment(`#h=${bad}`).handle, null, bad);
  }
  assert.equal(parseSendFragment('#h=alice&h=bob').handle, null); // duplicate keys: the whole fragment is refused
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
  assert.equal(t, `@alice I sent you ZEC. Only your X account can open it: ${link}`);
  assert.ok(!replyText(null, link).includes('@'));
  // H1 fix 4: a post that tags nobody is read by every follower, so it does not say "you".
  assert.equal(replyText(null, link), `ZEC for one X account (only that account can open it): ${link}`);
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
  for (const f of ['send.html', 'claim.html', 'kept.html', 'js/send.js', 'js/claim.js', 'js/kept.js', 'js/common.js', 'js/util.js', 'css/pages.css',
    'js/near-constants.js', 'js/dev-flag.js', 'request.html', 'js/request.js', 'js/bot-constants.js', 'js/kept-open.js', 'js/qr-draw.js',
    'lib/seal.browser.js', 'lib/card/zcard.js', 'lib/card/zcard_bg.wasm', 'lib/qr.js']) assert.ok(existsSync(`${web}dist/${f}`), f);
  // The QR encoder ships as the pinned package's own file, byte for byte, and imports nothing (no other origin, no other file).
  const qr = readFileSync(`${web}dist/lib/qr.js`, 'utf8');
  assert.equal(qr, readFileSync(`${web}node_modules/qr/index.js`, 'utf8'));
  assert.ok(!/^\s*import\s/m.test(qr) && !/\bimport\(/.test(qr), 'qr.js has no imports');
  assert.equal(JSON.parse(readFileSync(`${web}package.json`, 'utf8')).devDependencies.qr, '0.7.2'); // exact pin
  // F10: it runs in the send page's own realm, beside the card it draws a request for, so it is trusted as our code is:
  // the exact pin, the lock file's hash of the package, served from our origin, and a file that reaches nothing outside
  // itself (no network, storage, page, worker or code-from-text API).
  const lock = JSON.parse(readFileSync(`${web}package-lock.json`, 'utf8')).packages['node_modules/qr'];
  assert.equal(lock.version, '0.7.2');
  assert.match(lock.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  const qrCode = qr.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^(\s*|.*?[;{}),]\s*)\/\/.*$/gm, '$1'); // without comments
  for (const api of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'importScripts', 'Worker', 'localStorage',
    'sessionStorage', 'indexedDB', 'document', 'window', 'location', 'navigator', 'globalThis', 'self', 'postMessage', 'eval', 'Function'])
    assert.doesNotMatch(qrCode, new RegExp(`\\b${api}\\b`), `qr.js uses ${api}`);
  assert.match(readFileSync(`${web}dist/js/dev-flag.js`, 'utf8'), /^export const DEV_SERVER = false;$/m); // no override in a deploy
  assert.match(readFileSync(`${web}dist/_headers`, 'utf8'), /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(readFileSync(`${web}dist/_headers`, 'utf8'), /Cache-Control: no-transform/);
  // G2 review: HSTS on every path (two years), and the week-0 phone probe is not shipped on the site's origin.
  assert.match(readFileSync(`${web}dist/_headers`, 'utf8'), /^\/\*\n(  .+\n)*  Strict-Transport-Security: max-age=63072000\n/);
  assert.ok(!existsSync(`${web}dist/probe`), 'dist/probe is not built');
  assert.match(readFileSync(`${web}dist/_redirects`, 'utf8'), /^\/s \/send\.html 200\n\/c \/claim\.html 200\n\/k \/kept\.html 200\n\/r \/request\.html 200\n\/r\/\* \/request\.html 200\n$/);
  // The icon browsers ask for on every page load (a missing one logged a 404 per load): shipped byte for byte, an ICO
  // file (reserved 0, type 1 = icon) holding one 32x32 PNG.
  const ico = readFileSync(`${web}dist/favicon.ico`);
  assert.deepEqual(ico, readFileSync(`${web}favicon.ico`));
  assert.deepEqual([...ico.subarray(0, 8)], [0, 0, 1, 0, 1, 0, 32, 32]);
  assert.deepEqual([...ico.subarray(22, 26)], [0x89, 0x50, 0x4e, 0x47]);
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
  // The row shows who the link names; its second line (FROM_UNCHECKED) says the link says so, unchecked.
  assert.equal(fromClaimText('bob'), '@bob');
  assert.equal(fromClaimText('5678'), 'X account #5678');
  assert.equal(fromClaimText(undefined), 'Not shown');
  assert.match(FROM_UNCHECKED, /^the link says, not checked$/);
});

test('X sign-in returns: success, error, and plain card fragments told apart', () => {
  assert.deepEqual(oauthReturn('#x_id=1234&expiry=9&i0=aa&a0=bb'), { kind: 'success', error: null });
  assert.deepEqual(oauthReturn('#error=x_denied'), { kind: 'error', error: 'x_denied' });
  assert.deepEqual(oauthReturn('#error=x_denied&error=x'), { kind: 'error', error: 'malformed' });
  assert.equal(oauthReturn('#v=1&n=t&h=5&r=AAAA&from=bob'), null);
  assert.equal(oauthReturn(''), null);
  assert.match(oauthErrorText('x_denied'), /cancelled or refused\. Try signing in again\.$/);
  assert.match(oauthErrorText('x_token_rejected'), /would not share your account id\. .*suspended, locked or restricted/);
  assert.match(oauthErrorText('weird_code'), /^X sign-in failed\. Try signing in again\. \(weird_code\)$/);
  assert.match(oauthErrorText('<script>'), /\(unknown\)$/); // codes from the URL are never echoed raw
  // The per-X-id hour says the true wait, with no raw code and no "sign in again" right away.
  const xid = oauthErrorText('xid_rate_limited');
  assert.match(xid, /in the last hour\. Try again in an hour; the card stays sealed and safe\.$/);
  assert.ok(!/minute|Try signing in again|_/.test(xid), xid);
  assert.match(oauthErrorText('constructor'), /\(constructor\)$/); // not an inherited property
  // The per-X-id day (G2 review) says a day, not an hour.
  const day = oauthErrorText('xid_daily_limited');
  assert.equal(day, 'This X account was used to open cards many times today. Try again tomorrow; the card stays sealed and safe.');
  assert.match(sessionErrorText({ message: 'xid_daily_limited', status: 429 }), /many times today\. Come back tomorrow, then start again from the button above; the card stays sealed and safe\.$/);
});

test('every code the attestor can send back from a sign-in has words and a next step, never a raw code', () => {
  // /oauth/callback: x_denied, x_error, token_exchange_failed, state_not_bound_to_browser, signin_expired, X's own
  // failures (x-identity.js XAuthError), the per-id rate limit, internal. /oauth/start: its per-IP limit, busy, and the
  // card-parameter checks.
  const codes = ['x_denied', 'x_error', 'token_exchange_failed', 'state_not_bound_to_browser', 'signin_expired', 'signin_crowded',
    'x_unreachable', 'x_token_rejected', 'x_rate_limited', 'x_bad_response', 'bad_token', 'rate_limited', 'internal',
    'busy', 'xid_rate_limited', 'xid_daily_limited', 'bad_network', 'bad_salts', 'bad_salt', 'bad_app_pk', 'signin_takes_no_card'];
  for (const c of codes) {
    const t = oauthErrorText(c);
    assert.ok(!t.includes(c) && !t.includes('_') && !/\([a-z0-9_]+\)$/.test(t) && !t.startsWith('X sign-in failed.'), `${c}: ${t}`);
    assert.ok(!/token exchange/.test(t), `${c}: ${t}`);
    assert.ok(/(try|sign in|check it)/i.test(t), `${c} names a next step: ${t}`);
  }
  // An X-side rate limit or outage does not say to retry at once.
  assert.match(oauthErrorText('x_rate_limited'), /15 minutes/);
  assert.match(oauthErrorText('x_unreachable'), /in a minute/);
  assert.doesNotMatch(oauthErrorText('x_error'), /cancelled|refused/);
  // A sign-in pushed out by newer ones from the same network is not called slow (G2-F).
  assert.match(oauthErrorText('signin_crowded'), /^Too many X sign-ins were started from your network at once/);
  assert.doesNotMatch(oauthErrorText('signin_crowded'), /10 minutes/);
  assert.match(sendSignInErrorText('signin_crowded'), /^Too many X sign-ins were started from your network at once.*without signing in/);
});

test('send mode: bot links open in Post mode, everything else in Send by message', () => {
  assert.equal(sendModeFor('#to=1234&a=0.5&from=9999'), 'x');
  assert.equal(sendModeFor('#from=5678'), 'x');
  assert.equal(sendModeFor(''), 'bearer');
  assert.equal(sendModeFor('#a=0.5'), 'bearer');
  assert.equal(sendModeFor('#garbage'), 'bearer');
  assert.equal(sendModeFor('#mode=x'), 'x'); // the landing page's Send ZEC
  assert.equal(sendModeFor('#mode=bearer'), 'bearer');
  // The extension's handle hint (FORMAT-v1 §6) is the X flow too; an invalid one is ignored, so it opens nothing.
  assert.equal(sendModeFor('#h=alice&a=0.5'), 'x');
  assert.equal(sendModeFor('#h=Alice_1'), 'x');
  assert.equal(sendModeFor('#h=@alice'), 'bearer');
  assert.equal(sendModeFor('#h=abcdefghijklmnop'), 'bearer');
  assert.equal(sendModeFor('#h='), 'bearer');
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
  assert.doesNotMatch(bearerShareText(), /Zodl/); // H1 fix 3: no wallet the test network cannot use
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

test('claim page: a plain card fragment is a bearer link; sealed links and sign-in returns are not', () => {
  const frag = '#v=1&key=zgiftregtest1d9a6wfl4pj8zaz3y4h8cc6qm46zn9wfl6tas4r4dk6fzyw4etaqqkq9sxe&height=179&amount=0.4999';
  assert.equal(bearerLinkFromFragment(frag), `https://gift.zodl.com/${frag}`);
  assert.equal(bearerLinkFromFragment(frag.replace('&amount=0.4999', '')), `https://gift.zodl.com/${frag.replace('&amount=0.4999', '')}`);
  assert.equal(bearerLinkFromFragment(frag + '&desc=hi%20there'), `https://gift.zodl.com/${frag}&desc=hi%20there`);
  for (const bad of [
    '#v=1&n=t&h=5&r=abc', // sealed
    '#x_id=1&expiry=2&i0=a&a0=b', // sign-in return
    '#error=x_denied',
    frag.replace('v=1', 'v=2'),
    frag + '&r=abc', // unknown key
    frag + '&key=zgift1abc', // duplicate key
    '#v=1&key=zgift1&height=5', // key too short
    frag.replace('height=179', 'height=abc'),
    '',
  ]) assert.equal(bearerLinkFromFragment(bad), null, bad);
  assert.equal(claimHereLink('https://cards.example', `https://gift.zodl.com/${frag}`), `https://cards.example/c${frag}`);
});

test('claim engine progress: one line per stage, grouped into scan / prove / send steps', () => {
  assert.match(progressLine({ stage: 'scanning', height: 150, start: 136, tip: 160 }), /136–160: at 150/);
  assert.match(progressLine({ stage: 'proving', spends: 1 }), /private transaction/);
  assert.equal(progressLine({ stage: 'nope' }), '');
  assert.deepEqual(['connecting', 'scanning', 'scanned', 'proving', 'proved', 'broadcasting', 'broadcast', 'x'].map(progressStep),
    ['scan', 'scan', 'scan', 'prove', 'prove', 'send', 'send', null]);
});

test('dev server streams /api/lightwalletd/* to the gRPC-web server with gRPC-web headers both ways', async () => {
  const { createDevServer } = await import('../dev-server.mjs');
  const http = await import('node:http');
  const seen = {};
  const up = http.createServer((req, res) => {
    seen.path = req.url;
    seen.headers = req.headers;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.body = Buffer.concat(chunks).toString('hex');
      res.writeHead(200, { 'content-type': 'application/grpc-web+proto', 'grpc-status': '0', 'x-other': 'dropped' });
      res.write(Buffer.from([0, 0, 0, 0, 1, 0x2a]));
      setTimeout(() => res.end(Buffer.from([0x80, 0, 0, 0, 0])), 20); // streamed in two pieces
    });
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const dev = createDevServer({ attestorUrl: 'http://127.0.0.1:9', keyserviceUrl: 'http://127.0.0.1:9', lightwalletdUrl: `http://127.0.0.1:${up.address().port}` });
  await new Promise((r) => dev.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${dev.address().port}`;
    assert.equal((await (await fetch(`${base}/api/config`)).json()).lightwalletd, true);
    const res = await fetch(`${base}/api/lightwalletd/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLatestBlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1', cookie: 'secret=1' },
      body: Buffer.from([0, 0, 0, 0, 0]),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/grpc-web+proto');
    assert.equal(res.headers.get('grpc-status'), '0');
    assert.equal(res.headers.get('x-other'), null);
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('hex'), '00000000012a8000000000');
    assert.equal(seen.path, '/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLatestBlock');
    assert.equal(seen.headers['x-grpc-web'], '1');
    assert.equal(seen.headers.cookie, undefined); // nothing but gRPC-web headers goes upstream
    assert.equal(seen.body, '0000000000');
  } finally {
    dev.close();
    up.close();
  }
  // Without a configured server, the route is off and the page says so.
  const off = createDevServer({ attestorUrl: 'http://127.0.0.1:9', keyserviceUrl: 'http://127.0.0.1:9', lightwalletdUrl: '' });
  await new Promise((r) => off.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${off.address().port}`;
    assert.equal((await (await fetch(`${base}/api/config`)).json()).lightwalletd, false);
    assert.equal((await fetch(`${base}/api/lightwalletd/x`, { method: 'POST' })).status, 404);
  } finally {
    off.close();
  }
});

test('safeBirthdayHeight: never above the anchor-based estimate, never below the anchor', async () => {
  const { safeBirthdayHeight } = await import('../js/util.js');
  assert.equal(safeBirthdayHeight('t', Date.parse('2026-10-01T00:00:00Z')), 4465026);
  const h = safeBirthdayHeight('t', Date.parse('2026-12-04T00:00:00Z'));
  assert.ok(h > 4465026 && h < 4465026 + (57 * 86400) / 25, String(h));
  assert.equal(safeBirthdayHeight('r', Date.now()), null);
});

// ---- NEAR CKD path (network t) ----

test('pinned NEAR constants: MPK is packages/seal NEAR_CKD testnet domain 2, gate and signer as in docs/NEAR.md', async () => {
  const seal = await import(new URL('../../packages/seal/dist/seal.browser.js', import.meta.url).href);
  const t = NEAR_SEAL.t;
  assert.equal(t.mpk, seal.NEAR_CKD.testnet.domains[t.domainId]);
  assert.equal(t.signer, seal.NEAR_CKD.testnet.signer);
  assert.equal(t.domainId, 2);
  const near = readFileSync(new URL('../../docs/NEAR.md', import.meta.url), 'utf8');
  assert.ok(near.includes(`| Gate contract | \`${t.gate}\` |`), 'gate account matches docs/NEAR.md');
  // The pinned attestor key is the one docs/NEAR.md says the gate was set to (set_attestor_public_key 5cc0874b…bf85).
  assert.deepEqual(t.attestors, ['5cc0874b7826ab032bd9d53b91eb2b87500088595223b0220cf171c3bce0bf85']);
  const set = near.match(/set_attestor_public_key` to the deployed attestor's key `([0-9a-f]+)…([0-9a-f]+)`/);
  assert.ok(set && t.attestors[0].startsWith(set[1]) && t.attestors[0].endsWith(set[2]), 'attestor key matches docs/NEAR.md');
  assert.ok(Object.isFrozen(NEAR_SEAL) && Object.isFrozen(t) && Object.isFrozen(t.attestors));
  assert.equal(NEAR_SEAL.m, undefined); // mainnet has no gate yet
  // The mapping the pages build from them is a valid seal hashToG1 (G2 MPK, NEAR account id).
  assert.equal(seal.nearHashToG1(t.mpk, t.gate)(new TextEncoder().encode('zcard:v1:t:x:' + '0'.repeat(64))).length, 48);
});

test('the key network the pages use for t opens a card through a real testnet CKD answer (docs/NEAR.md vector)', async () => {
  const seal = await import(new URL('../../packages/seal/dist/seal.browser.js', import.meta.url).href);
  const v = JSON.parse(readFileSync(new URL('../../packages/seal/test/vectors/near-testnet-e2e.json', import.meta.url), 'utf8'));
  // What send.js seals with and claim.js opens with on a deployed page (no dev override).
  const kn = keyNetworkFor('t', { pinned: NEAR_SEAL });
  const hashToG1 = seal.nearHashToG1(kn.mpk, kn.gate);
  assert.equal(seal.envelopeIdentity(v.envelope, v.x_id, 't'), v.identity);
  assert.equal(Buffer.from(seal.identityPoint(v.identity, hashToG1)).toString('hex'), v.Q, 'Q under the pinned GATE + MPK is the one the real gate used');
  for (const c of v.claims) {
    const d = seal.ckdUnmask(c.response, v.a);
    assert.equal(seal.ckdCheckKey(d, v.Q, kn.mpk), true, c.tx);
    assert.equal(Buffer.from(seal.openEnvelope(v.envelope, d, v.x_id, 't', { hashToG1, mpkG2Hex: kn.mpk })).toString('hex'), v.secret, c.tx);
  }
});

test('key network per card network: t pinned, dev override only from the dev server, r key service, m refused', () => {
  const pinned = NEAR_SEAL;
  const devNear = { t: { gate: 'zcard-gate-dev.test', mpk: 'ab'.repeat(96) } };
  const pinnedT = { kind: 'near', gate: pinned.t.gate, mpk: pinned.t.mpk, attestors: pinned.t.attestors, dev: false };
  assert.deepEqual(keyNetworkFor('t', { pinned }), pinnedT);
  // An override in /api/config is ignored unless the page was served by the dev server (js/dev-flag.js).
  assert.deepEqual(keyNetworkFor('t', { pinned, devNear, devServer: false }), pinnedT);
  assert.deepEqual(keyNetworkFor('t', { pinned, devNear, devServer: true }), { kind: 'near', gate: 'zcard-gate-dev.test', mpk: 'ab'.repeat(96), attestors: [], dev: true });
  const devKey = 'ef'.repeat(32);
  assert.deepEqual(keyNetworkFor('t', { pinned, devNear: { t: { ...devNear.t, attestors: [devKey] } }, devServer: true }).attestors, [devKey]);
  // the dev attestor keys never reach a page the dev server did not serve
  assert.deepEqual(keyNetworkFor('t', { pinned, devNear: { t: { ...devNear.t, attestors: [devKey] } }, devServer: false }).attestors, pinned.t.attestors);
  assert.deepEqual(keyNetworkFor('t', { pinned, devNear: { r: devNear.t }, devServer: true }).dev, false);
  for (const bad of [{ gate: 'Bad,Gate', mpk: 'ab'.repeat(96) }, { gate: 'ok.test', mpk: 'ab' }, { gate: 'ok.test' },
    { gate: 'ok.test', mpk: 'ab'.repeat(96), attestors: 'ef'.repeat(32) }, { gate: 'ok.test', mpk: 'ab'.repeat(96), attestors: ['EF'.repeat(32)] }]) {
    assert.throws(() => keyNetworkFor('t', { pinned, devNear: { t: bad }, devServer: true }), /malformed NEAR override/);
  }
  assert.deepEqual(keyNetworkFor('r', { pinned, devNear, devServer: true }), { kind: 'keyservice' });
  assert.throws(() => keyNetworkFor('m', { pinned }), /Mainnet cards are not available yet/);
  assert.throws(() => keyNetworkFor('x', { pinned }), /unknown network/);
  assert.throws(() => keyNetworkFor('__proto__', { pinned }), /unknown network/);
  // The source file every deploy copies keeps the override off.
  assert.match(readFileSync(new URL('../js/dev-flag.js', import.meta.url), 'utf8'), /^export const DEV_SERVER = false;$/m);
});

test('relayer error codes become plain sentences; unknown codes are not echoed raw', () => {
  const codes = ['bad_identity', 'bad_attestation', 'bad_app_public_key', 'bad_expiry', 'invalid_json', 'attestation_expired',
    'attestation_ttl_too_long', 'rate_limited', 'identity_rate_limited', 'upstream_unavailable', 'daily_cap_reached', 'gas_too_low', 'internal', 'ckd_failed', 'near_failed',
    'near_bad_response', 'near_rejected', 'near_unavailable', 'relayer_unfunded', 'near_timeout'];
  for (const c of codes) {
    const t = relayerErrorText(c);
    assert.ok(!t.includes(c) && !t.includes('_') && t.endsWith('.'), `${c}: ${t}`);
  }
  assert.match(relayerErrorText('daily_cap_reached'), /stays sealed and safe/);
  // The retry advice fits every path (X sign-in, "Open the card as …", mock sign-in): never "sign in again".
  for (const c of [...codes, 'bad_app_pk']) assert.doesNotMatch(relayerErrorText(c), /sign in again/i, c);
  for (const c of ['near_timeout', 'ckd_failed']) assert.match(relayerErrorText(c), /stays sealed and safe; start again from the button above\.$/, c);
  assert.equal(relayerErrorText('HTTP 404'), 'The key network did not open the card this time (error code: HTTP 404). Wait a minute, then start again from the button above.');
  assert.equal(relayerErrorText('<b>x</b>'), 'The key network did not open the card this time (error code: unknown). Wait a minute, then start again from the button above.');
  assert.equal(relayerErrorText('constructor'), 'The key network did not open the card this time (error code: constructor). Wait a minute, then start again from the button above.');
  // No kept key comes with these lines, so the Try again button is not on screen: they never say "try again" (its
  // label), and the ones that send the person back name the button that is there (F9).
  const lines = [...codes, 'bad_app_pk', 'HTTP 404'].flatMap((c) => [0, 401, 429, 502, 504, undefined].map((status) => relayerErrorText(c, { status })));
  lines.push(relayerErrorText('identity_rate_limited', { status: 429, retryAfterS: 90 }));
  for (const e of [{ message: 'xid_rate_limited', status: 429 }, { message: 'xid_daily_limited', status: 429 }, { message: 'rate_limited', status: 429 }, { message: 'internal', status: 500 }, { message: 'x', status: undefined }, { message: 'bad_salts', status: 400 }]) {
    lines.push(sessionErrorText(e));
  }
  for (const t of lines) assert.doesNotMatch(t, /try again/i, t);
  for (const t of lines.filter((t) => /again/.test(t) && !/Reload/.test(t))) assert.match(t, /[Ss]tart again from the button above/, t);
});

test('relayer limits: per-network minute vs per-card hour, with the real wait when the relayer gives it', () => {
  assert.match(relayerErrorText('rate_limited'), /from this network just now\. Wait a minute/);
  const hour = relayerErrorText('identity_rate_limited');
  assert.match(hour, /many times with your X account in the last hour\. Wait up to an hour, then start again from the button above; the card stays sealed and safe/);
  assert.ok(!/minute|connection/.test(hour), hour);
  assert.match(relayerErrorText('identity_rate_limited', { status: 429, retryAfterS: 1499 }), /Wait 25 minutes, then start again from the button above; the card stays sealed and safe/);
  assert.match(relayerErrorText('identity_rate_limited', { status: 429, retryAfterS: 30 }), /Wait 1 minute, then/);
  for (const bad of [0, -5, 1.5, '600', null]) assert.equal(relayerErrorText('identity_rate_limited', { retryAfterS: bad }), hour);
});

test('relayer unreachable or edge-only answers: the claim service, not the key network, and the card is safe', () => {
  // fetch rejected (offline; "Failed to fetch", Safari "Load failed", Firefox's dotted NetworkError): status 0.
  for (const m of ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.']) {
    assert.equal(relayerErrorText(m, { status: 0 }), "Could not reach this site's claim service. Check your connection, then start again from the button above; the card stays sealed and safe.");
  }
  // Envoy / tunnel 5xx with a text body: no relayer code.
  const down = "This site's claim service is not answering right now. Wait a few minutes, then start again from the button above; the card stays sealed and safe.";
  for (const st of [502, 503, 530]) assert.equal(relayerErrorText(`HTTP ${st}`, { status: st }), down);
  assert.equal(relayerErrorText('upstream_unavailable', { status: 502 }), down); // the dev server's proxy
  // The edge's own 504 (route timeout): the plain timeout sentence, never "HTTP 504".
  assert.equal(relayerErrorText('HTTP 504', { status: 504 }), relayerErrorText('near_timeout'));
  // A relayer code at 5xx keeps its own text.
  assert.equal(relayerErrorText('relayer_unfunded', { status: 503 }), relayerErrorText('relayer_unfunded'));
  assert.equal(relayerErrorText('near_timeout', { status: 504 }), relayerErrorText('near_timeout'));
  // 4xx without a code is still shown as a sanitised code.
  assert.equal(relayerErrorText('HTTP 404', { status: 404 }), 'The key network did not open the card this time (error code: HTTP 404). Wait a minute, then start again from the button above.');
});

test('a key that may still arrive: timeout and dropped connection are told apart from relayer errors, in plain words', () => {
  // fetch's own TypeError has no status (Chrome "Failed to fetch", Safari "Load failed", Firefox "NetworkError when…").
  for (const m of ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.']) {
    assert.equal(keyWaitKind(new TypeError(m)), 'dropped', m);
  }
  assert.equal(keyWaitKind(Object.assign(new Error('near_timeout'), { status: 504 })), 'timeout');
  assert.equal(keyWaitKind(Object.assign(new Error('HTTP 504'), { status: 504 })), 'timeout', "the edge's bare 504");
  for (const [m, status] of [['daily_cap_reached', 429], ['ckd_failed', 502], ['HTTP 502', 502], ['attestation_expired', 401]]) {
    assert.equal(keyWaitKind(Object.assign(new Error(m), { status })), null, m);
  }
  for (const kind of ['timeout', 'dropped']) {
    for (const canRetry of [true, false]) {
      const t = keyWaitText(kind, canRetry);
      assert.match(t, /The card stays sealed and safe\./);
      // Without a kept key the "Try again" button is gone: the line names no control that is not on screen, and says no
      // "sign in again" (the button above may be "Open the card as …", "Sign in with X" or the mock sign-in).
      assert.match(t, canRetry ? /Tap Try again/ : /^(?!.*Sign in again)(?!.*Try again).*Start again from the button above, and keep this page open/);
      assert.ok(!/_|\(|Failed to fetch|Load failed/.test(t), t);
    }
  }
  assert.match(keyWaitText('dropped', true), /^The connection dropped\./);
  assert.match(keyWaitText('timeout', true), /^The key network is slow\./);
  assert.match(KEY_STILL_WAITING, /^Still unlocking\. It can take a minute\. Keep this page open\./);
});

test('dev server: /api/near/* goes to the relayer, its mock gate + MPK reach /api/config, /js/dev-flag.js says true', async () => {
  const http = await import('node:http');
  const { createDevServer, devNearFrom } = await import('../dev-server.mjs');
  const seen = [];
  const mockCfg = { gate: 'zcard-gate-dev.test', signer: 'mock-signer', domain_id: 2, network: 't', attestor_public_key: '00'.repeat(32), mpk: 'cd'.repeat(96) };
  const up = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, body });
    res.writeHead(req.url === '/claim' ? 429 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/config' ? mockCfg : { error: 'rate_limited' }));
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const relayerUrl = `http://127.0.0.1:${up.address().port}`;
  const devNear = await devNearFrom(relayerUrl);
  assert.deepEqual(devNear, { t: { gate: 'zcard-gate-dev.test', mpk: 'cd'.repeat(96), attestors: ['00'.repeat(32)] } });
  const dev = createDevServer({ attestorUrl: 'http://127.0.0.1:9', keyserviceUrl: 'http://127.0.0.1:9', relayerUrl, devNear });
  await new Promise((r) => dev.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${dev.address().port}`;
  try {
    const r = await fetch(`${base}/api/near/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"identity":"x"}' });
    assert.equal(r.status, 429);
    assert.deepEqual(await r.json(), { error: 'rate_limited' });
    assert.deepEqual(seen.at(-1), { method: 'POST', url: '/claim', body: '{"identity":"x"}' });
    assert.deepEqual((await (await fetch(`${base}/api/config`)).json()).devNear, devNear);
    const flag = await fetch(`${base}/js/dev-flag.js`);
    assert.match(flag.headers.get('content-type'), /^text\/javascript/);
    assert.match(flag.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(await flag.text(), /^export const DEV_SERVER = true;/);
  } finally {
    dev.close();
  }
  // A real (near) relayer reports no mpk: no override, the pages keep the pinned constants.
  delete mockCfg.mpk;
  assert.equal(await devNearFrom(relayerUrl), null);
  assert.equal(await devNearFrom(null), null);
  up.close();
  // Without a relayer the dev server has no /api/near route and no override.
  const bare = createDevServer({ attestorUrl: 'http://127.0.0.1:9', keyserviceUrl: 'http://127.0.0.1:9' });
  await new Promise((r) => bare.listen(0, '127.0.0.1', r));
  try {
    const b = `http://127.0.0.1:${bare.address().port}`;
    assert.equal((await fetch(`${b}/api/near/claim`, { method: 'POST' })).status, 404);
    assert.equal((await (await fetch(`${b}/api/config`)).json()).devNear, undefined);
  } finally {
    bare.close();
  }
});

test('latestBlockHeight reads the height from a gRPC-web GetLatestBlock answer', async () => {
  const { latestBlockHeight } = await import('../js/util.js');
  // Shaped like the public testnet server's answer: data frame with BlockID { height: 4693605, hash: 32 B }, then a trailer frame
  const hash = new Uint8Array(32).fill(0xab);
  const msg = new Uint8Array([0x08, 0xe5, 0xbc, 0x9e, 0x02, 0x12, 0x20, ...hash]);
  const frame = new Uint8Array([0x00, 0, 0, 0, msg.length, ...msg, 0x80, 0, 0, 0, 15, ...new TextEncoder().encode('grpc-status:0\r\n')]);
  assert.equal(latestBlockHeight(frame), 4693605);
  // hash first, height second
  assert.equal(latestBlockHeight(new Uint8Array([0x00, 0, 0, 0, msg.length, 0x12, 0x20, ...hash, 0x08, 0xe5, 0xbc, 0x9e, 0x02])), 4693605);
  assert.equal(latestBlockHeight(new Uint8Array([0x80, 0, 0, 0, 0])), null, 'trailer only');
  assert.equal(latestBlockHeight(new Uint8Array([0x00, 0, 0, 0, 9, 0x08])), null, 'truncated');
  assert.equal(latestBlockHeight(new Uint8Array([0x00, 0, 0, 0, 0])), null, 'empty message');
  assert.equal(latestBlockHeight(new Uint8Array([0x00, 0, 0, 0, 1, 0x08])), null, 'unterminated varint');
});

test('tipBirthday: a light-wallet server tip is taken only if the clock allows it; else null (keep the clock estimate)', async () => {
  const { tipBirthday, safeBirthdayHeight, TIP_BIRTHDAY_MARGIN } = await import('../js/util.js');
  // The public testnet server's real tip that day (see the latestBlockHeight test): taken, 5 blocks back.
  const dec4 = Date.parse('2026-12-04T07:54:04Z');
  assert.equal(tipBirthday('t', 4693605, dec4), 4693605 - TIP_BIRTHDAY_MARGIN);
  // A week later at the live testnet's measured pace (~21.7 s blocks): still taken.
  const dec11 = Date.parse('2026-12-11T07:54:04Z');
  const real11 = 4693605 + Math.round((dec11 - dec4) / 21700);
  assert.equal(tipBirthday('t', real11, dec11), real11 - TIP_BIRTHDAY_MARGIN);
  // A real tip on 2026-12-12 (~07:18Z; testnet ran ~16.4 s blocks since 12-04, so the old 20 s ceiling refused it): taken.
  const dec12 = Date.parse('2026-12-12T06:45:00Z');
  assert.equal(tipBirthday('t', 4_736_521, dec12), 4_736_521 - TIP_BIRTHDAY_MARGIN);
  // Three months on at that pace (and at 16 s blocks): still taken, so the ceiling does not drift under a fast testnet.
  const mar12 = Date.parse('2027-03-12T06:45:00Z');
  assert.ok(tipBirthday('t', 4_736_437 + Math.round((mar12 - dec12) / 17_900), mar12) !== null);
  assert.ok(tipBirthday('t', 4_736_437 + Math.round((mar12 - dec12) / 16_000), mar12) !== null);
  // ~16,000 blocks (~3 days) ahead of the real tip today, or ~100,000 ahead 3 months on: refused (a birthday there
  // sits after the funding).
  assert.equal(tipBirthday('t', 4_736_521 + 16_000, dec12), null);
  assert.equal(tipBirthday('t', 4_736_437 + Math.round((mar12 - dec12) / 17_900) + 120_000, mar12), null);
  assert.equal(tipBirthday('t', 99_999_999, dec11), null, 'far future');
  // Far behind (another chain, a stale server): only makes scanning slower, so it is taken.
  assert.equal(tipBirthday('t', 4_000_000, dec11), 4_000_000 - TIP_BIRTHDAY_MARGIN);
  // Mainnet: NU7 activation height (ZIP 259) a month on at 25 s blocks is taken; a year ahead is not.
  const jan5 = Date.parse('2027-01-05T00:00:00Z');
  const main = 3543405 + Math.floor((jan5 - Date.parse('2026-11-05T00:00:00Z')) / 25000);
  assert.equal(tipBirthday('m', main, jan5), main - TIP_BIRTHDAY_MARGIN);
  assert.equal(tipBirthday('m', main + 1_261_440, jan5), null);
  // The clock estimate itself is always under the ceiling.
  assert.ok(tipBirthday('t', safeBirthdayHeight('t', dec11) + 12_000, dec11) !== null);
  // Unknown network, or not a height.
  assert.equal(tipBirthday('r', 500, dec11), null);
  assert.equal(tipBirthday('x', 4693605, dec11), null);
  assert.equal(tipBirthday('t', null, dec11), null);
  assert.equal(tipBirthday('t', 4.5, dec11), null);
});

test('amount rows: the link\'s amount is never shown as fact; the chain balance is (FORMAT-v2 section 2)', () => {
  // Before opening: the row shows the link's amount, and its second line always says it is only what the link says.
  assert.equal(amountBeforeOpenText('0.05'), '0.05 testnet ZEC');
  assert.equal(amountBeforeOpenText('0.05', 'm'), '0.05 ZEC');
  assert.equal(amountBeforeOpenLine('0.05'), 'the link says · checked when it opens');
  assert.equal(amountBeforeOpenText(undefined), 'Shown when it opens');
  assert.equal(amountBeforeOpenLine(undefined), '');
  // on-chain: balance is the amount (the display shows it); less than stated warns; unconfirmed part is said
  assert.deepEqual(amountOnChainText({ stated: '0.05', balanceZats: 5_010_000, spendableZats: 5_010_000 }),
    { text: 'On the Zcash network. Ready to move.', warn: '' });
  assert.deepEqual(amountOnChainText({ stated: '10000000', balanceZats: 5_010_000, spendableZats: 5_010_000, network: 'm' }),
    { text: 'On the Zcash network. Ready to move.', warn: 'The link said 10000000 ZEC; the card holds 0.0501 ZEC.' });
  // none of it confirmed: says so (not "some of it"), with the wait from the scan
  assert.equal(amountOnChainText({ stated: '0.05', balanceZats: 5_010_000, spendableZats: 0, blocksToWait: 7 }).text,
    'Not confirmed yet. Ready in about 7 blocks (3 min).');
  // no wait known (the server's tip lags): no "about 0 blocks"
  assert.equal(amountOnChainText({ stated: '0.05', balanceZats: 5_010_000, spendableZats: 0, blocksToWait: 0 }).text,
    'Not confirmed yet. Ready in a few minutes.');
  // part of it confirmed: what is ready now, and when all of it is
  assert.equal(amountOnChainText({ stated: '0.05', balanceZats: 10_010_000, spendableZats: 5_010_000, blocksToWait: 1, network: 'm' }).text,
    '0.0501 ZEC ready now, all of it in about 1 block (1 min).');
  // empty cards are covered by the "empty card" test below
  // no chain access: say what it rests on
  // never fact, even on a v=2 link: anyone can seal a fresh link with any amount
  assert.equal(amountUncheckedText({ stated: '0.05', version: 2 }),
    'The link says (not edited since it was made). Your wallet shows the real amount.');
  assert.equal(amountUncheckedText({ stated: '0.05', version: 1 }), 'The link says (an older link: not checked). Your wallet shows the real amount.');
  assert.equal(amountUncheckedText({ stated: '0.05', version: 'bearer' }), 'The link says. Your wallet shows the real amount.');
  assert.equal(amountUncheckedText({ version: 2 }), 'Your wallet shows it after you claim.');
});

const NOW = Date.parse('2026-12-11T12:00:00Z');
const FRESH = NOW / 1000 - 60; // the server's tip block a minute old

test('empty card: claimed, not funded yet, and a server that is behind each say so, with a next step (F4/F5/F6/F7)', () => {
  // The money arrived and left: "already claimed", how long ago, and what to do (own claim, or ask the sender).
  const claimedArgs = { stated: '0.05', balanceZats: 0, spendableZats: 0, spentZats: 5_010_000, lastSpentHeight: 988, tip: 1000, tipTime: FRESH };
  const claimed = cardChainState(claimedArgs, NOW);
  assert.equal(claimed.state, 'claimed');
  assert.equal(claimed.text, 'The money has left this card about 5 minutes ago.');
  assert.match(claimed.warn, /^Claimed it yourself\? It's in your wallet, or the new card link you were shown\./);
  assert.doesNotMatch(claimed.warn, /kept/);
  // A sealed card opened by its recipient could have been kept with their X account (D4): the warning names that place.
  const keptClaimed = cardChainState({ ...claimedArgs, keepable: true }, NOW);
  assert.match(keptClaimed.warn, /It's in your wallet, or the new card link you were shown, or Your kept cards\. If not,/);
  assert.match(claimed.warn, /If not, ask the sender\.$/);
  assert.match(cardChainState({ balanceZats: 0, spendableZats: 0, spentZats: 1, lastSpentHeight: 1, tip: 10000, tipTime: FRESH }, NOW).text, /^The money has left this card about 3 days ago\.$/);
  // Nothing ever arrived: not "already claimed"; when it can show up, and to keep the page open.
  const unfunded = cardChainState({ stated: '0.05', balanceZats: 0, spendableZats: 0, spentZats: 0, tip: 1000, birthday: 990, tipTime: FRESH, minConfirmations: 10, network: 'm' }, NOW);
  assert.equal(unfunded.state, 'unfunded');
  assert.equal(unfunded.text, 'Not there yet');
  // Design Z2: one sentence above the card; one time, when it can be claimed, and the next step are the waiting row's line.
  assert.equal(unfunded.warn, 'The link says 0.05 ZEC. Nothing has arrived yet.');
  assert.equal(unfunded.waitLine, 'About 6 min. If not, ask the sender.');
  assert.doesNotMatch(unfunded.warn, /already claimed|has left/);
  // A server whose newest block is old, or that is below the card's birthday, cannot see the money: not "empty".
  const stale = cardChainState({ balanceZats: 0, spendableZats: 0, spentZats: 0, tip: 1000, birthday: 990, tipTime: NOW / 1000 - 40 * 60 }, NOW);
  assert.equal(stale.state, 'behind');
  assert.equal(stale.text, 'Our Zcash server is behind (its newest block is 40 minutes old). Nothing has moved.');
  assert.equal(stale.warn, 'Use Copy link for Zodl, or tap Check again in a few minutes.');
  const ahead = cardChainState({ balanceZats: 0, spendableZats: 0, tip: 100, birthday: 120, tipTime: null }, NOW);
  assert.equal(ahead.state, 'behind');
  assert.equal(ahead.text, 'Our Zcash server is behind. Nothing has moved.');
  assert.deepEqual(serverBehind({ birthday: 990, tip: 1000, tipTime: FRESH }, NOW), null);
  assert.deepEqual(serverBehind({ birthday: 990, tip: 1000 }, NOW), null); // unknown: not behind
  // A claimed card is claimed even on a slow server (the spend is in a block it has).
  assert.equal(cardChainState({ balanceZats: 0, spendableZats: 0, spentZats: 5, lastSpentHeight: 90, tip: 100, tipTime: 1 }, NOW).state, 'claimed');
  // Claimed, but money in the old Orchard pool (not in the balance) is still on the card: said, never "nothing is left".
  for (const network of ['testnet', 'regtest']) {
    const orchardLeft = cardChainState({ ...claimedArgs, network, unsupportedOrchardZats: 5_010_000 }, NOW);
    assert.equal(orchardLeft.state, 'claimed', network);
    assert.equal(orchardLeft.text, 'The money has left this card about 5 minutes ago, except 0.0501 testnet ZEC in the old Orchard pool.', network);
    assert.match(orchardLeft.warn, /^The 0\.0501 testnet ZEC in the old Orchard pool stays on the card: this page can't move it, and no wallet opens testnet cards yet\. Claimed it yourself\?/, network);
    assert.equal(sweepRefusalText({ ...claimedArgs, network, unsupportedOrchardZats: 5_010_000 }, NOW), `This card was already claimed. ${orchardLeft.warn}`, network);
  }
  const orchardLeftMain = cardChainState({ ...claimedArgs, network: 'mainnet', unsupportedOrchardZats: 5_010_000 }, NOW);
  assert.match(orchardLeftMain.warn, /^The 0\.0501 ZEC in the old Orchard pool stays on the card: this page can't move it, but Zodl can\. Claimed it yourself\?/);
  // amountOnChainText is the same text
  assert.deepEqual(amountOnChainText({ stated: '0.05', balanceZats: 0, spendableZats: 0, spentZats: 5_010_000, lastSpentHeight: 988, tip: 1000 }, NOW),
    { text: claimed.text, warn: claimed.warn });
});

test('sweep refusals: empty, nothing confirmed, part confirmed (no partial sweeps), or none (F5)', () => {
  const base = { tip: 1000, birthday: 900, tipTime: FRESH, feeZats: 10_000 };
  assert.equal(sweepRefusalText({ ...base, balanceZats: 5_010_000, spendableZats: 5_010_000, blocksToWait: 0 }, NOW), null);
  assert.equal(sweepRefusalText({ ...base, balanceZats: 5_010_000, spendableZats: 0, blocksToWait: 7 }, NOW),
    'Not confirmed yet, so nothing moved. Try again in about 7 blocks (3 min).');
  // A card with a confirmed note and a newer one (e.g. a top-up) is not swept at all: the page would call it empty.
  assert.equal(sweepRefusalText({ ...base, balanceZats: 10_010_000, spendableZats: 5_010_000, blocksToWait: 4 }, NOW),
    "0.05 of 0.1001 testnet ZEC isn't confirmed yet, so nothing moved. Try again in about 4 blocks (2 min).");
  assert.match(sweepRefusalText({ ...base, balanceZats: 0, spendableZats: 0, spentZats: 9, lastSpentHeight: 999 }, NOW), /^This card was already claimed/);
  assert.match(sweepRefusalText({ ...base, balanceZats: 0, spendableZats: 0, spentZats: 0 }, NOW), /^Nothing has arrived on this card yet, so nothing moved\. Tap Check again/);
  // Paid straight to the card address, less than the claim's network fee (the engine's sweep is 0): refused in words
  // before the engine is asked to build it.
  assert.equal(sweepRefusalText({ ...base, balanceZats: 1_500, spendableZats: 1_500, feeZats: 0, sweepZats: 0 }, NOW),
    "This card holds too little to pay a claim's fee. Nothing moved.");
  assert.equal(sweepRefusalText({ ...base, balanceZats: 1_500, spendableZats: 1_500, feeZats: 0, sweepZats: 0 }, NOW, { sealed: true }),
    "This card holds too little to pay a claim's fee. Nothing moved.");
  assert.equal(sweepRefusalText({ ...base, balanceZats: 5_010_000, spendableZats: 5_010_000, sweepZats: 5_008_000 }, NOW), null);
  assert.equal(blocksWaitText(1), 'about 1 block (1 min)');
  assert.equal(blocksWaitText(10), 'about 10 blocks (5 min)');
});

// Engine error strings as the WASM gives them (packages/engine wasm.rs server(): "<method>: <tonic status>").
const DOWN_502 = "server: GetLatestBlock: code: 'Unknown error', message: \"invalid content type: application/json\", source: InvalidContentType(\"application/json\")";
const DOWN_REFUSED = "server: GetLatestBlock: code: 'Unknown error', message: \"JS API error: TypeError: fetch failed\"";
/** The Amount row's warning for an empty card that is `behind` (an old server tip) or `unfunded`. */
// The next step an empty card names: the warning for a server that is behind; for a card nothing reached yet, the waiting
// row's line inside the card (design Z2), as the warning above it is one short sentence.
const stateWarn = (kind) => {
  const st = cardChainState({ balanceZats: 0, spendableZats: 0, spentZats: 0, tip: 1000, birthday: 990,
    tipTime: kind === 'behind' ? Date.now() / 1000 - 40 * 60 : Date.now() / 1000 - 20 });
  return kind === 'unfunded' ? st.waitLine : st.warn;
};
const DOWN_ENVOY = "server: GetLatestBlock: code: 'The service is currently unavailable', message: \"upstream connect error\"";
const RATE_LIMITED = "server: GetLatestBlock: code: 'The service is currently unavailable', message: \"local_rate_limited\"";
const TRUNCATED = 'scan: server stopped at block 120, tip is 160';
const LOST = "server: SendTransaction: code: 'Unknown error', message: \"JS API error: TypeError: network error\"";
const ZEBRA_CONFLICT = 'server: transaction rejected (-25): transaction rejected because another transaction in the mempool has already spent some of its inputs';
const ZEBRA_EXPIRED = 'server: transaction rejected (-25): best chain tip has reached transaction expiry height';
const ZEBRA_DUP_NULLIFIER = 'server: transaction rejected (-25): transaction did not pass consensus validation: duplicate ironwood nullifier';

test('engine errors in words: no raw gRPC text, "nothing moved" only when true, and a next step (F3)', () => {
  for (const m of [DOWN_502, DOWN_REFUSED, DOWN_ENVOY, TRUNCATED]) {
    assert.equal(engineErrorKind(m), 'unreachable', m);
    const t = engineErrorText(m);
    assert.equal(t, 'Could not reach the Zcash network server just now. Nothing moved. Try again in a minute, or use Copy link for Zodl above.');
    const row = engineErrorText(m, { amountRow: true });
    assert.equal(row, 'could not read the Zcash network just now. Use Copy link for Zodl below, or tap Check again in a minute.');
  }
  // F10: the way to read the network again is Check again, never a button that moves money.
  for (const m of [DOWN_502, RATE_LIMITED]) {
    assert.match(engineErrorText(m, { amountRow: true }), /tap Check again in a minute\.$/, m);
    assert.doesNotMatch(engineErrorText(m, { amountRow: true }), /Send to my|Pass it on/, m);
  }
  // Behind: the warning names Check again. Unfunded: Check again is the amber button right under the waiting row, so its
  // one line names the step after it (design Z2 G6); neither names a button that moves money.
  assert.match(stateWarn('behind'), /[Tt]ap Check again/);
  assert.match(stateWarn('unfunded'), /ask the sender/);
  for (const w of [stateWarn('behind'), stateWarn('unfunded')]) assert.doesNotMatch(w, /Send to my|Pass it on/);
  // The Amount row and its warning sit above the Copy link for Zodl button (claim.html), the claim-here lines below it.
  for (const m of [DOWN_502, RATE_LIMITED, 'chain: wrong network']) {
    assert.doesNotMatch(engineErrorText(m, { amountRow: true }), /above/, m);
    assert.match(engineErrorText(m, { amountRow: true }), /Copy link for Zodl below\b/, m);
    assert.match(engineErrorText(m), /Copy link for Zodl above\./, m);
  }
  assert.equal(engineErrorKind(RATE_LIMITED), 'busy');
  assert.equal(engineErrorText(RATE_LIMITED), "This site's connection to the Zcash network is busy. Nothing moved. Try again in a minute, or use Copy link for Zodl above.");
  assert.match(engineErrorText(RATE_LIMITED, { amountRow: true }), /^could not read the Zcash network just now: this site's connection to it is busy\./);
  // A lost broadcast answer is never "nothing moved": the transaction may have gone out.
  assert.equal(engineErrorKind(LOST), 'lost');
  // A broadcast the edge refused for its rate limit never reached the node: busy, not lost (F9).
  const SEND_LIMITED = "server: SendTransaction: code: 'The service is currently unavailable', message: \"local_rate_limited\"";
  assert.equal(engineErrorKind(SEND_LIMITED), 'busy');
  assert.match(engineErrorText(SEND_LIMITED), /^This site's connection to the Zcash network is busy\. Nothing moved\./);
  assert.equal(engineErrorKind("server: SendTransaction: the Zcash network server is not answering"), 'lost'); // the page's own deadline
  assert.doesNotMatch(engineErrorText(LOST), /[Nn]othing moved/);
  assert.match(engineErrorText(LOST), /may still go through/);
  assert.equal(engineErrorKind('chain: the server is on `main`, the card is for `test`'), 'chain');
  // Messages written for the person pass through without the kind prefix.
  assert.equal(engineErrorText('recipient: This is a transparent address.'), 'This is a transparent address.');
  assert.equal(engineErrorKind('recipient: x'), 'user');
  for (const m of [DOWN_502, DOWN_ENVOY, RATE_LIMITED, LOST, ZEBRA_EXPIRED]) {
    for (const t of [engineErrorText(m), engineErrorText(m, { amountRow: true })]) assert.doesNotMatch(t, /code:|GetLatestBlock|SendTransaction|\(-25\)/, t);
  }
});

test('broadcast refusals: only spend-conflict texts mean another claim; a bare -25 never does (F4/F6)', () => {
  assert.equal(engineErrorKind(ZEBRA_CONFLICT), 'conflict');
  assert.equal(engineErrorKind(ZEBRA_DUP_NULLIFIER), 'conflict');
  assert.equal(engineErrorKind(ZEBRA_EXPIRED), 'refused');
  assert.equal(engineErrorKind('server: transaction rejected (-25): transaction did not pass consensus validation: bad proof'), 'refused');
  assert.equal(engineErrorText(ZEBRA_EXPIRED),
    'The Zcash network refused this transaction because it expired before reaching a block. Nothing moved: the money is still on this card. Try again in a minute.');
  // H1 fix 21: a reason with no written sentence is not quoted in the line; its words go under Technical details.
  assert.equal(engineErrorText('server: transaction rejected (-25): transaction is non-standard'),
    'The Zcash network refused this transaction. Nothing moved: the money is still on this card. Try again in a minute.');
  assert.equal(engineErrorDetail('server: transaction rejected (-25): transaction is non-standard'), 'server: transaction rejected (-25): transaction is non-standard');
  assert.equal(engineErrorDetail(ZEBRA_EXPIRED), '');
  // A conflict does not blame "someone else": it can be the person's own earlier visit, or the sender taking it back.
  const c = engineErrorText(ZEBRA_CONFLICT);
  assert.match(c, /already being moved by another transaction \(from an earlier visit to this page, the sender taking it back, or someone else with the link\)\. Nothing moved from this try\./);
  assert.doesNotMatch(c, /Someone else claimed/);
});

test('failed claim: what the page says depends on whether a sweep of its own may be on the network (F3/F4/F6/F7)', () => {
  const funded = { balanceZats: 5_010_000 };
  const empty = { balanceZats: 0 };
  // Lost answer on a pass-on: may have moved, keep the new card's link, never "nothing moved".
  let r = sweepFailureText({ message: LOST, kind: 'pass', newCard: true, mayHaveSent: true });
  assert.match(r.text, /may still go through, with the money on its way into the new card above/);
  assert.match(r.text, /Keep the new card link above until this page shows the result: if the money moved, it is there\./);
  assert.doesNotMatch(r.text, /[Nn]othing moved/);
  assert.equal(r.hideNewCard, false);
  // The retry is refused as a spend conflict with that earlier try: still "may have moved", the link stays.
  for (const message of [ZEBRA_CONFLICT, ZEBRA_EXPIRED, DOWN_502]) {
    r = sweepFailureText({ message, kind: 'pass', newCard: true, mayHaveSent: true, rescan: empty });
    assert.match(r.text, /An earlier try from this page may already have moved the money into the new card above/, message);
    assert.match(r.text, /Keep the new card link above/);
    assert.doesNotMatch(r.text, /[Nn]othing moved|Someone else|Another claim/);
    assert.equal(r.hideNewCard, false);
  }
  // Send mode: the earlier send may be on its way to the person's own address.
  r = sweepFailureText({ message: ZEBRA_CONFLICT, kind: 'send', mayHaveSent: true });
  assert.match(r.text, /may already have moved the money to your address/);
  // The page's own refusal (card empty) after an earlier try: the earlier try is what to wait for.
  r = sweepFailureText({ message: 'x', kind: 'pass', newCard: true, mayHaveSent: true, refusal: 'This card was already claimed' });
  assert.doesNotMatch(r.text, /already claimed/);
  assert.match(r.text, /earlier try from this page may already have moved the money/);
  // Nothing of ours went out, and the card is still funded: a conflict says another transaction is moving it.
  r = sweepFailureText({ message: ZEBRA_CONFLICT, kind: 'pass', newCard: true, rescan: funded });
  assert.match(r.text, /already being moved by another transaction/);
  assert.match(r.text, /Nothing was moved into the new card that was shown, so do not send its link\.$/);
  assert.equal(r.hideNewCard, true);
  // ... and once the other claim is in a block: confirmed, card empty.
  r = sweepFailureText({ message: ZEBRA_CONFLICT, kind: 'send', rescan: empty });
  assert.match(r.text, /^Another claim of this card \(the sender taking it back, or someone else with the link\) was confirmed just before yours, so nothing moved from your side\. This card is now empty\.$/);
  // A refusal for another reason on a card that still holds the money: not a race.
  r = sweepFailureText({ message: ZEBRA_EXPIRED, kind: 'send', rescan: funded });
  assert.match(r.text, /^The Zcash network refused this transaction because it expired/);
  // An empty card after a lost race, with the old new-card panel: no "keep the new card" hint, the panel goes.
  r = sweepFailureText({ message: 'x', kind: 'pass', newCard: true, refusal: 'This card was already claimed about 1 minute ago.', cardGone: true });
  assert.match(r.text, /^This card was already claimed/);
  assert.doesNotMatch(r.text, /Keep the new card/);
  assert.equal(r.hideNewCard, true);
  // A server failure before any broadcast: nothing moved, try again.
  r = sweepFailureText({ message: DOWN_502, kind: 'send' });
  assert.equal(r.text, 'Could not reach the Zcash network server just now. Nothing moved. Try again in a minute, or use Copy link for Zodl above.');
  // Pass it on in two taps: the new card's link was saved before the move. A failure that sent nothing, on a card that
  // still holds the money, keeps that card (the next try moves the money into it); a send that fails says nothing of it.
  r = sweepFailureText({ message: DOWN_502, kind: 'pass', newCard: true });
  assert.equal(r.hideNewCard, false);
  assert.match(r.text, /Nothing moved\. .* Nothing has moved into the new card yet\. Its link stays the same: the next try moves the money into it\.$/);
  r = sweepFailureText({ message: ZEBRA_EXPIRED, kind: 'send', newCard: true, rescan: funded });
  assert.equal(r.hideNewCard, false);
  assert.doesNotMatch(r.text, /new card/);
  // ... but a card whose money is gone or being taken: the panel goes (as above).
  r = sweepFailureText({ message: ZEBRA_EXPIRED, kind: 'pass', newCard: true, rescan: empty });
  assert.equal(r.hideNewCard, true);
  // Earlier tries decide where the money may be going, not this click: an earlier pass-on, then a Send.
  r = sweepFailureText({ message: LOST, kind: 'send', newCard: true, mayHaveSent: true, sentKinds: ['pass'] });
  assert.match(r.text, /on its way into the new card above/);
  r = sweepFailureText({ message: ZEBRA_CONFLICT, kind: 'send', newCard: true, mayHaveSent: true, sentKinds: ['pass'] });
  assert.match(r.text, /may already have moved the money into the new card above/);
  r = sweepFailureText({ message: LOST, kind: 'send', mayHaveSent: true, sentKinds: ['pass', 'send'] });
  assert.match(r.text, /on its way to your address or into the new card above/);
  // A new card restored from this browser, with a move into it started on an earlier visit this page never saw end:
  // the money may be in it, so it is never hidden or called empty, whatever this try met.
  for (const o of [
    { message: 'x', refusal: 'This card was already claimed about 1 minute ago.', cardGone: true },
    { message: ZEBRA_CONFLICT, rescan: funded },
    { message: ZEBRA_EXPIRED, rescan: empty },
    { message: DOWN_502 },
  ]) {
    r = sweepFailureText({ kind: 'pass', newCard: true, movedEarlier: true, ...o });
    assert.equal(r.hideNewCard, false, o.message);
    assert.match(r.text, /started moving the money into the new card above, on an earlier visit or in another tab: keep its link/, o.message);
    assert.doesNotMatch(r.text, /do not send its link|Another claim of this card/, o.message);
  }
  assert.match(sweepDroppedText({ pass: true, movedEarlier: true }), /keep its link, because if that move is the one that went through, the money is there\.$/);
  assert.doesNotMatch(sweepDroppedText({ pass: true, movedEarlier: true }), /do not send its link/);
});

test('sealed cards: a refusal that means waiting says to wait on this page (each reopen costs one of the card\'s opens)', () => {
  const pending = { balanceZats: 5_000_000, spendableZats: 0, blocksToWait: 3, tip: 100, birthday: 90 };
  assert.equal(sweepRefusalText(pending, Date.now()), 'Not confirmed yet, so nothing moved. Try again in about 3 blocks (2 min).');
  assert.equal(sweepRefusalText(pending, Date.now(), { sealed: true }), `Not confirmed yet, so nothing moved. Try again in about 3 blocks (2 min). ${SEALED_STAY}`);
  assert.match(SEALED_STAY, /^Try again from this page; reopening the link uses one of its few opens an hour\.$/);
  const unfunded = { balanceZats: 0, spendableZats: 0, tip: 100, birthday: 90, tipTime: Math.floor(Date.now() / 1000) };
  assert.ok(sweepRefusalText(unfunded, Date.now(), { sealed: true }).endsWith(SEALED_STAY));
  // Already claimed is not a wait: no tail.
  const claimed = { balanceZats: 0, spendableZats: 0, spentZats: 5_000_000, lastSpentHeight: 99, tip: 100 };
  assert.ok(!sweepRefusalText(claimed, Date.now(), { sealed: true }).includes(SEALED_STAY));
});

test('sent, confirmations, dropped and expired lines: "now empty" only once it is in a block (F3/F4/F7)', () => {
  assert.equal(sentText({ kind: 'send', zec: '0.05' }), '0.05 testnet ZEC is on its way to your address. Keep this link until the first block.');
  assert.equal(sentText({ kind: 'pass', zec: '0.05' }), '0.05 testnet ZEC is moving into the new card. Keep the old link until the first block.');
  assert.equal(sentText({ kind: 'send', zec: '0.05', confirmed: true, network: 'm' }), '0.05 ZEC is in your wallet. This card is now empty.');
  assert.equal(sentText({ kind: 'pass', zec: '0.05', confirmed: true }), '0.05 testnet ZEC is in the new card. The old link is empty.');
  for (const kind of ['send', 'pass']) {
    assert.doesNotMatch(sentText({ kind, zec: '1' }), /empty/);
    assert.doesNotMatch(sentText({ kind, zec: '1', maybe: true }), /empty/);
  }
  // The waiting row: a title (watchTitleText) and a line under it (watchLineText).
  assert.equal(watchTitleText({ kind: 'send' }), 'Waiting for the first block');
  assert.equal(watchLineText({ kind: 'send' }), 'About 25 seconds.');
  assert.equal(watchTitleText({ kind: 'send', failures: 2 }), 'Waiting for the first block');
  assert.equal(watchLineText({ kind: 'send', failures: 2 }), 'About 25 seconds.');
  assert.equal(watchTitleText({ kind: 'send', failures: 3 }), 'Checking');
  assert.match(watchLineText({ kind: 'send', failures: 3 }), /^Can't reach the Zcash server; still trying\. If it went out it shows in your wallet within 20 minutes\./);
  assert.match(watchLineText({ kind: 'pass', failures: 3 }), /shows on the new card within/);
  assert.equal(watchTitleText({ kind: 'pass', confirmations: 3 }), '3 of 10 confirmations');
  assert.equal(watchLineText({ kind: 'pass', confirmations: 3, height: 200 }), 'In block 200.');
  assert.match(watchLineText({ kind: 'send', confirmations: 3, height: 200, failures: 4 }), /Can't reach the Zcash server to count more; still trying\.$/);
  // "Done" is the step row's word; the title and line do not repeat it (design Z2 recheck).
  assert.equal(watchTitleText({ kind: 'pass', confirmations: 10 }), 'Confirmed');
  assert.equal(watchLineText({ kind: 'pass', confirmations: 10, height: 200 }), 'In block 200. The new card can be claimed now.');
  assert.equal(watchLineText({ kind: 'keep', confirmations: 10, height: 200 }), 'In block 200. You can send it on now.');
  assert.match(sweepDroppedText({ pass: true }), /was confirmed first\. Your transaction was dropped, so nothing reached the new card: do not send its link\.$/);
  assert.match(sweepDroppedText(), /nothing reached your address\.$/);
  assert.equal(sweepExpiredText({ newCard: true }),
    'The transaction expired without going through. Nothing moved: the money is still on this card. Try again. The new card link above stays the same: a new try moves the money into it.');
});

test('race note: a recipient learns the sender can take it back; the sender learns the first claim wins (F6)', () => {
  assert.equal(raceNoteText({ role: 'recipient', hasSenderCopy: true }), 'The sender can still take it back until you claim it.');
  assert.equal(raceNoteText({ role: 'recipient', hasSenderCopy: false }), '');
  assert.match(raceNoteText({ role: 'sender', hasSenderCopy: true }), /the first claim in a block gets the money/);
});

test('engine deadlines: a silent scan fails as a server error and the next call gets a fresh worker; progress keeps it alive (F3)', async () => {
  const workers = [];
  class FakeWorker {
    constructor() {
      this.sent = [];
      this.terminated = false;
      workers.push(this);
      queueMicrotask(() => this.onmessage?.({ data: { ready: true } }));
    }
    postMessage(m) { this.sent.push(m); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage?.({ data }); }
  }
  const saved = globalThis.Worker;
  globalThis.Worker = FakeWorker;
  try {
    const { createEngine } = await import('../js/engine.js');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const engine = createEngine({ scanStallMs: 60, statusMs: 60, sendStallMs: 60 });
    // A scan that reports progress more often than the deadline is not cut off.
    const seen = [];
    const p1 = engine.call('scan', {}, (p) => seen.push(p.stage));
    await sleep(0);
    const w1 = workers[0];
    for (let i = 0; i < 4; i++) {
      await sleep(30);
      w1.reply({ id: w1.sent[0].id, progress: { stage: 'scanning' } });
    }
    w1.reply({ id: w1.sent[0].id, result: { ok: 1 } });
    assert.deepEqual(await p1, { ok: 1 });
    assert.equal(seen.length, 4);
    // A silent scan: rejected as a server error, the worker stopped, a status call waiting beside it fails too.
    const p2 = engine.call('scan', {});
    const p3 = engine.call('status', {});
    await assert.rejects(p2, /^Error: server: GetBlockRange: the Zcash network server is not answering$/);
    await assert.rejects(p3, /not answering/);
    assert.equal(w1.terminated, true);
    // The next call starts a new worker.
    const p4 = engine.call('checkAddress', {});
    await sleep(0);
    assert.equal(workers.length, 2);
    workers[1].reply({ id: workers[1].sent[0].id, result: true });
    assert.equal(await p4, true);
    // A sweep has no deadline while it proves; once it reports "broadcasting" a silent server fails it as a lost send.
    const p5 = engine.call('sweep', {});
    await sleep(100);
    const w2 = workers[1];
    const id5 = w2.sent[1].id;
    w2.reply({ id: id5, progress: { stage: 'proved' } });
    await sleep(100);
    w2.reply({ id: id5, progress: { stage: 'broadcasting' } });
    await assert.rejects(p5, /^Error: server: SendTransaction: the Zcash network server is not answering$/);
  } finally {
    globalThis.Worker = saved;
  }
});

test('engine deadlines: a status poll stuck behind a sweep that is proving fails alone; the proof goes on (F9)', async () => {
  const workers = [];
  class FakeWorker {
    constructor() {
      this.sent = [];
      this.terminated = false;
      workers.push(this);
      queueMicrotask(() => this.onmessage?.({ data: { ready: true } }));
    }
    postMessage(m) { this.sent.push(m); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage?.({ data }); }
  }
  const saved = globalThis.Worker;
  globalThis.Worker = FakeWorker;
  try {
    const { createEngine } = await import('../js/engine.js');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const engine = createEngine({ scanStallMs: 60, statusMs: 60, sendStallMs: 60 });
    await sleep(0);
    const w = workers[0];
    // A retry's sweep is proving (CPU in the worker); the confirmation poll's answer cannot be read until it is done.
    const sweep = engine.call('sweep', {});
    w.reply({ id: w.sent[0].id, progress: { stage: 'proving' } });
    const poll = engine.call('status', {});
    await assert.rejects(poll, /^Error: server: GetTransaction: the Zcash network server is not answering$/);
    assert.equal(w.terminated, false);
    w.reply({ id: w.sent[0].id, result: { txid: 'aa' } });
    assert.deepEqual(await sweep, { txid: 'aa' });
    // With no proof running, a silent poll still stops the worker.
    const lone = engine.call('status', {});
    await assert.rejects(lone, /not answering/);
    assert.equal(w.terminated, true);
  } finally {
    globalThis.Worker = saved;
  }
});

// ---- sender checked with X (BACKLOG A2; FORMAT-v1 section 2, key p) ----
// The pages' own bundle verifies; the signatures here come from node:crypto's Ed25519 (OpenSSL), not @noble, so the
// two implementations are checked against each other.

const sealBundle = () => import(new URL('../../packages/seal/dist/seal.browser.js', import.meta.url).href);

function ed25519Signer() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  return { pub, sign: (msg) => cryptoSign(null, Buffer.from(msg), privateKey) };
}

/** A v=2 card as /s makes it for a signed-in sender @bob (#5678): sealed to 1234, reclaim copy to 5678, proof p. */
async function signedCard(signer, { mode = 'real', from = 'bob', xId = '5678', iat = 1_796_976_000 } = {}) {
  const seal = await sealBundle();
  const mk = seal.mockMasterKey();
  const fields = { network: 't', height: 3_900_000, amount: '0.05', from };
  const meta = seal.linkMeta(fields);
  const secret = new Uint8Array(32).fill(9);
  const linkFields = {
    ...fields,
    recipient: seal.sealCard(secret, '1234', 't', mk.mpkHex, { meta }).bytes,
    sender: seal.sealCard(secret, '5678', 't', mk.mpkHex, { meta }).bytes,
  };
  const digest = seal.senderProofDigest(linkFields);
  const sig = signer.sign(seal.senderProofMessage({ xId, handle: from, iat, digest, mode }));
  const proof = seal.senderProofParam(xId, iat, sig);
  return { seal, linkFields, proof, link: seal.buildSealedLink({ origin: 'https://zec.example', ...linkFields, proof }) };
}

const PINNED_T = { kind: 'near', gate: NEAR_SEAL.t.gate, mpk: NEAR_SEAL.t.mpk, attestors: NEAR_SEAL.t.attestors, dev: false };
/** The pinned testnet key network as if `pubs` were the keys in js/near-constants.js (the real key's secret is not here). */
const pinnedWith = (...pubs) => ({ ...PINNED_T, attestors: pubs });

test('sender proof: a signed link from /s verifies against the gate\'s attestor key; the From row says who, by account', async () => {
  const signer = ed25519Signer();
  const { seal, link } = await signedCard(signer);
  const gate = { gate: NEAR_SEAL.t.gate, attestor_public_key: signer.pub };
  const who = senderFromGate(seal.parseSealedLink(link), gate, pinnedWith(signer.pub), seal.verifySenderProof);
  assert.deepEqual(who, { xId: '5678', handle: 'bob', iat: 1_796_976_000 });
  assert.equal(fromCheckedText(who), '@bob ✓');
  assert.equal(FROM_CHECKED, 'checked with X');
  assert.match(senderCheckedNote(who, 2), /^@bob was signed in with X as account #5678 when making this link \(checked 11 Dec 2026\)\./);
  assert.equal(dayText(0), '1 Jan 1970');
  // no p at all: nothing to check
  const bare = seal.parseSealedLink(link.replace(/&p=.*$/, ''));
  assert.equal(senderFromGate(bare, gate, pinnedWith(signer.pub), seal.verifySenderProof), null);
});

test('sender proof: tampering with any bound field, or with p itself, falls back to unchecked; the card still parses', async () => {
  const signer = ed25519Signer();
  const { seal, link } = await signedCard(signer);
  const other = await signedCard(signer);
  const gate = { gate: NEAR_SEAL.t.gate, attestor_public_key: signer.pub };
  const check = (l) => senderFromGate(seal.parseSealedLink(l), gate, pinnedWith(signer.pub), seal.verifySenderProof);
  assert.ok(check(link));
  const rOther = other.link.match(/&r=([^&]+)/)[1];
  const sOther = other.link.match(/&s=([^&]+)/)[1];
  const tampered = {
    'n (network)': link.replace('&n=t&', '&n=r&'),
    'h (birthday)': link.replace('&h=3900000&', '&h=3899999&'),
    'a edited': link.replace('&a=0.05&', '&a=10000000&'),
    'a removed': link.replace('&a=0.05&', '&'),
    'from edited': link.replace('&from=bob&', '&from=elonmusk&'),
    'from removed': link.replace('&from=bob&', '&'),
    'r swapped': link.replace(/&r=[^&]+/, `&r=${rOther}`),
    's swapped': link.replace(/&s=[^&]+/, `&s=${sOther}`),
    's removed': link.replace(/&s=[^&]+/, ''),
    'p: other X id': link.replace('&p=5678.', '&p=5679.'),
    'p: other time': link.replace('.1796976000.', '.1796976060.'),
    'p: signature edited': link.replace(/(&p=\d+\.\d+\.)(.)/, (_, a, c) => a + (c === 'Q' ? 'R' : 'Q')),
    'p: garbage': link.replace(/&p=.*$/, '&p=not-a-proof'),
  };
  for (const [what, l] of Object.entries(tampered)) {
    assert.notEqual(l, link, what);
    assert.equal(check(l), null, what);
  }
  // added fields: a card signed without a= or without its reclaim copy, which is then put in
  const { linkFields } = await signedCard(signer);
  for (const key of ['amount', 'sender']) {
    const without = { ...linkFields };
    delete without[key];
    const sig = signer.sign(seal.senderProofMessage({ xId: '5678', handle: 'bob', iat: 1, digest: seal.senderProofDigest(without), mode: 'real' }));
    const proof = seal.senderProofParam('5678', 1, sig);
    assert.ok(check(seal.buildSealedLink({ origin: 'https://zec.example', ...without, proof })), `signed without ${key}`);
    assert.equal(check(seal.buildSealedLink({ origin: 'https://zec.example', ...linkFields, proof })), null, `${key} added`);
  }
});

test('sender proof: moved to another card, or checked against another gate, key or mode, it does not count', async () => {
  const signer = ed25519Signer();
  const a = await signedCard(signer);
  const b = await signedCard(signer);
  const { seal } = a;
  const gate = { gate: NEAR_SEAL.t.gate, attestor_public_key: signer.pub };
  const kn = pinnedWith(signer.pub);
  const moved = seal.parseSealedLink(seal.buildSealedLink({ origin: 'https://zec.example', ...b.linkFields, proof: a.proof }));
  assert.equal(senderFromGate(moved, gate, kn, seal.verifySenderProof), null, 'proof moved to another card');
  const own = seal.parseSealedLink(a.link);
  assert.equal(senderFromGate(own, { ...gate, gate: 'someone-else.testnet' }, kn, seal.verifySenderProof), null, 'relayer names another gate');
  assert.equal(senderFromGate(own, { ...gate, attestor_public_key: ed25519Signer().pub }, kn, seal.verifySenderProof), null, 'the gate holds a key that is not pinned');
  // The relayer is a cross-check, never the source: with no config, or a config without a key, the pinned key decides.
  assert.ok(senderFromGate(own, { gate: NEAR_SEAL.t.gate }, kn, seal.verifySenderProof), 'no key in the config');
  assert.ok(senderFromGate(own, null, kn, seal.verifySenderProof), 'relayer down');
  // ...and a proof made with a key that is not pinned never counts, whatever the relayer says.
  assert.equal(senderFromGate(own, gate, PINNED_T, seal.verifySenderProof), null, 'signed by a key the page does not pin');
  assert.equal(senderFromGate(own, null, PINNED_T, seal.verifySenderProof), null);
  assert.equal(senderFromGate(own, gate, { kind: 'keyservice' }, seal.verifySenderProof), null, 'regtest has no attestor keys');
  // A mock-attestor proof (anyone can get one in dev) never counts on the pinned gate, and a real one never in dev.
  const mock = await signedCard(signer, { mode: 'mock' });
  assert.equal(senderFromGate(seal.parseSealedLink(mock.link), gate, kn, seal.verifySenderProof), null);
  const devT = { kind: 'near', gate: 'zcard-gate-dev.test', mpk: NEAR_SEAL.t.mpk, attestors: [signer.pub], dev: true };
  assert.ok(senderFromGate(seal.parseSealedLink(mock.link), { ...gate, gate: devT.gate }, devT, seal.verifySenderProof));
  assert.equal(senderFromGate(own, { ...gate, gate: devT.gate }, devT, seal.verifySenderProof), null);
  assert.equal(senderProofMode({ kind: 'keyservice' }), 'mock');
  assert.equal(senderProofMode(PINNED_T), 'real');
});

test('sender proof: a hostile relayer cannot make a forged proof show as checked (review A2, important 2)', async () => {
  // The relayer controls /config: it names the pinned gate and its own key, and signs a proof naming @zcash.
  const attacker = ed25519Signer();
  const forged = await signedCard(attacker, { from: 'zcash', xId: '1' });
  const link = forged.seal.parseSealedLink(forged.link);
  const liar = { gate: NEAR_SEAL.t.gate, attestor_public_key: attacker.pub };
  assert.equal(senderFromGate(link, liar, PINNED_T, forged.seal.verifySenderProof), null);
  // Rotation: the page pins old and new; a proof by the old key stays checked once the gate holds the new one.
  const oldKey = ed25519Signer();
  const newKey = ed25519Signer();
  const old = await signedCard(oldKey);
  const both = pinnedWith(newKey.pub, oldKey.pub);
  assert.ok(senderFromGate(old.seal.parseSealedLink(old.link), { gate: NEAR_SEAL.t.gate, attestor_public_key: newKey.pub }, both, old.seal.verifySenderProof));
  // ...but not while the gate holds a key the page has not shipped yet (the page is out of step: unchecked, not wrong).
  assert.equal(senderFromGate(old.seal.parseSealedLink(old.link), { gate: NEAR_SEAL.t.gate, attestor_public_key: ed25519Signer().pub }, both, old.seal.verifySenderProof), null);
});

test('sender display: handles lowercased; the note says what an edit does for this link version and who can open it', async () => {
  const who = { xId: '5678', handle: 'EIonMusk', iat: 1_796_976_000 };
  // capital I passes for l in a sans-serif font; lowercase shows it as the different account it is
  assert.equal(shownHandle('EIonMusk'), 'eionmusk');
  assert.equal(fromCheckedText(who), '@eionmusk ✓');
  const v2 = senderCheckedNote(who, 2);
  const v1 = senderCheckedNote(who, 1);
  assert.match(v2, /^@eionmusk was signed in with X as account #5678/);
  assert.doesNotMatch(v2 + v1, /EIonMusk/);
  assert.match(v2, /A link changed after it was made won't open\./);
  assert.doesNotMatch(v1, /won't open/);
  assert.match(v1, /An older link: if it was changed, its sender no longer shows as checked\./);
  for (const n of [v1, v2]) {
    assert.match(n, /A checked sender doesn't mean the card was meant for you: only the account it was sent to can open it\./);
  }
  // With a reclaim copy (s=) a second account can open it too: "only that account" would be untrue (F9). Which account
  // is not bound by the proof (it covers the copy's bytes, not whose it is), so it is not named as the sender's (G2).
  const reclaim = senderCheckedNote(who, 2, true);
  assert.doesNotMatch(reclaim, /only the account it was sent to can open it\./);
  assert.doesNotMatch(reclaim, /@eionmusk too|@eionmusk's take-back/);
  assert.match(reclaim, /A checked sender doesn't mean the card was meant for you: only the account it was sent to can open it, and the sender's take-back account\./);
});

test('send page: a failed X sign-in in plain words with a next step, never a raw code; the way on without signing in', () => {
  const codes = ['state_not_bound_to_browser', 'bad_state', 'signin_expired', 'signin_crowded', 'internal', 'malformed', 'x_denied', 'token_exchange_failed',
    'rate_limited', 'x_token_rejected', 'weird_code', '<script>', 'constructor', undefined];
  for (const c of codes) {
    const t = sendSignInErrorText(c);
    assert.ok(!/[a-z]+_[a-z_]+/.test(t) && !t.includes('<') && !t.includes('constructor'), `${c}: ${t}`);
    assert.ok(t.endsWith('You can also make the card without signing in: it works the same, only without "checked with X".'), String(c));
  }
  assert.match(sendSignInErrorText('state_not_bound_to_browser'), /open this page in your browser \(not inside the X app\), sign in again, and finish in the same browser/);
  assert.match(sendSignInErrorText('x_denied'), /^X sign-in was cancelled or refused\./);
});

test('send page, signed in: says what the sign-in can do on this browser', () => {
  assert.equal(senderScopeText({ x_id: '5678', handle: 'bob', expires: 1, sender_only: true }),
    "This sign-in only adds your name to cards you make here, can't open any card, and ends within an hour.");
  const full = senderScopeText({ x_id: '5678', handle: 'bob', expires: 1_799_568_000 });
  // Not "from opening a card here": a send-page sign-in before the sender-session change also made a 30-day one (F9).
  assert.match(full, /^Your sign-in lasts until 10 Jan 2027 on this browser\. It also opens cards sent to this account, your take-back copies included: sign out when you are done if others use this device\.$/);
});

test('send page sign-in return: #signed_in=1 or #error=…, nothing else', () => {
  assert.deepEqual(sendSignInReturn('#signed_in=1'), { kind: 'success', error: null });
  assert.deepEqual(sendSignInReturn('#error=x_denied'), { kind: 'error', error: 'x_denied' });
  assert.deepEqual(sendSignInReturn('#signed_in=1&signed_in=1'), { kind: 'error', error: 'malformed' });
  for (const h of ['', '#', '#to=1234&a=0.5&from=5678', '#signed_in=0']) assert.equal(sendSignInReturn(h), null, h);
});

test('short link id (A3): same bytes as the attestor (services/attestor test/drops.test.mjs vector); failure lines in words', async () => {
  assert.equal(await dropId('v=2&n=t&h=1&r=x'), 'aqV5YUiJ2MVSa1ec');
  assert.match(await dropId('v=2&n=t&h=3712345&r=' + 'A'.repeat(247)), /^[A-Za-z0-9_-]{16}$/);
  assert.equal(shortLinkFailText('drop_daily_limit'), 'No short link this time (the site made its most short links for today). The long link in Details works the same; X shows it without a preview.');
  assert.match(shortLinkFailText('drop_rate_limited'), /many links in the last hour/);
  assert.match(shortLinkFailText('not_served'), /did not open on this site/);
  assert.match(shortLinkFailText('HTTP 502'), /\(the site answered with an error \(HTTP 502\); try again in a minute\)/);
  assert.match(shortLinkFailText('unreachable'), /\(the site did not answer\)/);
  assert.match(shortLinkFailText('__proto__'), /\(the site did not answer\)/);
});

test('post-first line (A3 review): with a short link the reclaim copy is promised only for the days the site keeps it', () => {
  // The store's answer: a positive whole number of days, else unknown.
  assert.equal(keepDaysOf(365), 365);
  for (const v of [undefined, null, 0, -1, 1.5, '365', 1e6, NaN]) assert.equal(keepDaysOf(v), null, String(v));
  // Long link posted: the post itself carries the reclaim copy (as before short links).
  assert.equal(postFirstText({ reclaim: true, short: false, keepDays: null }),
    "Post first, then fund: the post carries your sealed reclaim copy, so funded money can't be stranded if this page is closed.");
  // Short link: only for as long as the site keeps it, and what to keep for longer.
  const short = postFirstText({ reclaim: true, short: true, keepDays: 365 });
  assert.equal(short, "Post first, then fund: for 365 days the short link also leads to your sealed reclaim copy, so funded money can't be " +
    'stranded if this page is closed. To keep it longer, or in case this site loses it, copy the long link below or save the reclaim backup (step 3).');
  assert.match(postFirstText({ reclaim: true, short: true, keepDays: null }), /^Post first, then fund: for a limited time the short link/);
  // No reclaim copy: never claims one.
  for (const sh of [true, false]) {
    const t = postFirstText({ reclaim: false, short: sh, keepDays: 365 });
    assert.doesNotMatch(t, /leads to your|carries your/);
    assert.match(t, /no reclaim copy: if nobody claims it, only the take-back link \(step 3\) gets the money back/);
  }
  assert.equal(postFirstText({ reclaim: false, short: false, keepDays: null }),
    'Post first, then fund. This card has no reclaim copy: if nobody claims it, only the take-back link (step 3) gets the money back.');
  assert.match(postFirstText({ reclaim: false, short: true, keepDays: 30 }), /back\. The short link is kept on this site for 30 days; copy the long link below to keep the card longer\.$/);
  assert.equal(shortLinkNote(365), 'This short link lasts 365 days. The long link never expires.');
  assert.match(shortLinkNote(null), /^This short link lasts a limited time\./);
});

// ---- funding from the send page (BACKLOG E2) ----

// The testnet card address of secret 0x11…11 (packages/card cardAddress: an Orchard-only UA).
const CARD_UA = 'utest15nhspte8had4n0a3c9vl2yg8gur78r5zchufcc5ydnc7t7kxmwvr9ae4pgj2pjkp36q4cvz55l56hhrfw0v8zrzvf3l86c4jgyuvvvcs';

test('ZIP 321 payment request: one payment, address in the path, amount in decimal ZEC within the grammar', () => {
  const uri = paymentRequest(CARD_UA, 5_010_000n);
  assert.equal(uri, `zcash:${CARD_UA}?amount=0.0501`);
  // ZIP 321 ABNF: zcashaddress = 1*(ALPHA / DIGIT); amountparam = "amount=" 1*DIGIT ["." 1*8DIGIT].
  assert.match(uri, /^zcash:[A-Za-z0-9]+\?amount=[0-9]+(\.[0-9]{1,8})?$/);
  assert.equal(paymentRequest(CARD_UA, '1'), `zcash:${CARD_UA}?amount=0.00000001`);
  assert.equal(paymentRequest(CARD_UA, 100_000_000n), `zcash:${CARD_UA}?amount=1`);
  assert.equal(paymentRequest(CARD_UA, 21_000_000n * 100_000_000n), `zcash:${CARD_UA}?amount=21000000`);
  for (const a of ['', 'utest1 abc', 'utest1abc?amount=9', 'utest1abc&address.1=t1x', null]) assert.throws(() => paymentRequest(a, 1n), /bad address/, String(a));
  for (const z of [0n, -1n, 21_000_000n * 100_000_000n + 1n]) assert.throws(() => paymentRequest(CARD_UA, z), /bad amount/, String(z));
});

test('payment request round trip: our QR path data, drawn as pixels, decodes to the exact request', async () => {
  const { default: encodeQR } = await import('qr');
  const { default: decodeQR } = await import('qr/decode.js');
  const uri = paymentRequest(CARD_UA, 5_010_000n);
  const m = encodeQR(uri, 'raw', { ecc: 'medium', border: 4 });
  // Rasterise qrPathData's squares (not the matrix itself): what the page draws is what must scan.
  const d = qrPathData(m);
  const scale = 4, size = m.length * scale;
  const px = new Uint8Array(size * size * 4).fill(255);
  for (const [, x, y] of d.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const i = ((Number(y) * scale + dy) * size + Number(x) * scale + dx) * 4;
      px[i] = px[i + 1] = px[i + 2] = 0;
    }
  }
  assert.equal(decodeQR({ width: size, height: size, data: px }), uri);
  assert.equal(d.match(/M/g).length, m.flat().filter(Boolean).length);
  assert.ok(m[0].every((v) => !v) && m.at(-1).every((v) => !v), 'quiet zone: the outer rows are light');
});

const scanOf = (o = {}) => ({ network: 'testnet', birthday: 4_700_000, tip: 4_700_010, balanceZats: 0, spendableZats: 0, pendingZats: 0,
  unsupportedOrchardZats: 0, spentZats: 0, spentBy: [], tipTime: 1_765_000_000, minConfirmations: 10, blocksToWait: 0, ...o });
const FUND_NOW = 1_765_000_000_000 + 30_000;
const FUND_WANT = 5_010_000n;

test('funding states: waiting, server behind, seen in a block (n of 10), enough confirmations, already claimed', () => {
  assert.equal(FUNDED_CONFIRMATIONS, 10);
  let st = fundingState(scanOf({ network: 'mainnet' }), FUND_WANT, FUND_NOW);
  assert.equal(st.state, 'waiting');
  assert.equal(st.done, false);
  assert.equal(st.requestZats, FUND_WANT);
  assert.equal(st.text, 'About a minute after your wallet sends it.');

  st = fundingState(scanOf({ tipTime: 1_765_000_000 - 40 * 60 }), FUND_WANT, FUND_NOW);
  assert.equal(st.state, 'behind');
  assert.equal(st.text, 'Our Zcash server is behind (its newest block is 41 minutes old). This page keeps checking.');
  assert.equal(st.requestZats, FUND_WANT);
  assert.equal(fundingState(scanOf({ birthday: 4_700_020 }), FUND_WANT, FUND_NOW).state, 'behind');

  // One block deep (blocksToWait 9 of 10): seen, not yet claimable; the request is hidden so nobody pays twice.
  st = fundingState(scanOf({ balanceZats: 5_010_000, pendingZats: 5_010_000, blocksToWait: 9 }), FUND_WANT, FUND_NOW);
  assert.equal(st.state, 'seen');
  assert.equal(st.requestZats, null);
  assert.equal(st.done, false);
  assert.equal(st.text, '0.0501 testnet ZEC arrived. Ready to claim in about 9 blocks (4 min).');
  assert.match(fundingState(scanOf({ balanceZats: 5_010_000, blocksToWait: 1 }), FUND_WANT, FUND_NOW).text, /Ready to claim in about 1 block \(1 min\)/);

  st = fundingState(scanOf({ balanceZats: 5_010_000, spendableZats: 5_010_000 }), FUND_WANT, FUND_NOW);
  assert.equal(st.state, 'funded');
  assert.equal(st.done, true);
  assert.equal(st.requestZats, null);
  assert.equal(st.text, '0.0501 testnet ZEC is on the card. It can be claimed now.');
  assert.match(fundingState(scanOf({ balanceZats: 6_000_000, spendableZats: 6_000_000 }), FUND_WANT, FUND_NOW).text,
    /^0\.06 testnet ZEC \(more than asked\) is on the card/);

  st = fundingState(scanOf({ spentZats: 5_010_000 }), FUND_WANT, FUND_NOW);
  assert.equal(st.state, 'claimed');
  assert.equal(st.done, true);
  assert.equal(st.text, 'The money has left this card: claimed or taken back.');
});

test('funding: less than asked asks for the rest, and says what arrived; Orchard-pool money is named, not counted', () => {
  let st = fundingState(scanOf({ balanceZats: 5_000_000, pendingZats: 5_000_000, blocksToWait: 7 }), FUND_WANT, FUND_NOW);
  assert.equal(st.state, 'short');
  assert.equal(st.requestZats, 10_000n);
  assert.equal(st.done, false);
  assert.equal(st.text, '0.05 testnet ZEC arrived. Send the missing 0.0001 testnet ZEC to the same address; the code now asks for it. ' +
    "The card already holds the 0.05 testnet ZEC you entered; the rest is the claim's fee reserve.");
  // Paid the face value only, confirmed: the engine's sweep (after its actual fee) is what the recipient would get.
  st = fundingState(scanOf({ balanceZats: 5_000_000, spendableZats: 5_000_000, sweepZats: 4_998_000 }), FUND_WANT, FUND_NOW);
  assert.equal(st.state, 'short');
  assert.equal(st.requestZats, 10_000n);
  assert.match(st.text, / The card already holds the 0\.05 testnet ZEC you entered; the rest is the claim's fee reserve\. Claimed now, the recipient gets 0\.04998 testnet ZEC\.$/);
  assert.doesNotMatch(st.text, /less than you entered/);
  // Face + 2,000 or more, short of the reserve: the recipient already gets at least the face value.
  st = fundingState(scanOf({ balanceZats: 5_002_000, spendableZats: 5_002_000, sweepZats: 5_000_000 }), FUND_WANT, FUND_NOW);
  assert.equal(st.state, 'short');
  assert.equal(st.requestZats, 8_000n);
  assert.match(st.text, /The card already holds the 0\.05 testnet ZEC you entered; the rest is the claim's fee reserve\. Claimed now, the recipient gets 0\.05 testnet ZEC\.$/);
  st = fundingState(scanOf({ balanceZats: 1_000_000, spendableZats: 1_000_000, sweepZats: 998_000 }), FUND_WANT, FUND_NOW);
  assert.equal(st.state, 'short');
  assert.match(st.text, /^0\.01 testnet ZEC arrived\. Send the missing 0\.0401 testnet ZEC/);
  assert.match(st.text, / Until then the card holds less than you entered\. Claimed now, the recipient gets 0\.00998 testnet ZEC\.$/);
  // Not all confirmed yet: no recipient figure (the engine's sweep covers confirmed money only).
  assert.match(fundingState(scanOf({ balanceZats: 1_000_000, pendingZats: 1_000_000, blocksToWait: 3 }), FUND_WANT, FUND_NOW).text,
    / Until then the card holds less than you entered\.$/);
  // Even confirmed, a short card is not "funded": the watch goes on for the rest.
  assert.equal(st.done, false);

  st = fundingState(scanOf({ unsupportedOrchardZats: 5_010_000 }), FUND_WANT, FUND_NOW);
  assert.equal(st.state, 'waiting');
  assert.equal(st.warn, "0.0501 testnet ZEC came in the old Orchard pool and can't be claimed here. Pay from a wallet that sends to Ironwood.");
  assert.equal(fundingState(scanOf({ network: 'mainnet', unsupportedOrchardZats: 5_010_000 }), FUND_WANT, FUND_NOW).warn,
    "0.0501 ZEC came in the old Orchard pool and can't be claimed here (Zodl can). Pay from a wallet that sends to Ironwood.");
  assert.equal(fundingState(scanOf(), FUND_WANT, FUND_NOW).warn, '');
});

test('funding: a failed check says so in words and that the page retries; never a raw engine error', () => {
  for (const [m, why] of [
    ["server: GetBlockRange: the Zcash network server is not answering", "Can't reach the Zcash network right now."],
    ['server: local_rate_limited', "This site's connection to the Zcash network is busy right now."],
    ['scan: boom', "Can't reach the Zcash network right now."],
  ]) {
    assert.equal(fundingCheckStops(m), false, m);
    const t = fundingCheckErrorText(m);
    assert.equal(t, `${why} Retrying. A payment you sent is not affected.`, m);
  }
});

test('F10: a funding check against a server on another Zcash network stops the watch and gives a next step, never "tries again by itself"', () => {
  const m = 'chain: the server is on `main`, the card is for `test`';
  assert.equal(fundingCheckStops(m), true);
  assert.equal(fundingCheckErrorText(m), 'Our Zcash server is on another network, so this page stopped checking. A payment you sent is not ' +
    'affected; the card can still be redeemed in Zodl.');
  // The claim page uses the same server, so it cannot read the card either: never promised (wave 2 review).
  assert.doesNotMatch(fundingCheckErrorText(m), /reads what is on the card/);
  assert.doesNotMatch(fundingCheckErrorText(m), /right now|Retrying/);
  assert.equal(fundingCheckStops('server: local_rate_limited'), false);
});

test('F10: the send page\'s "Fund it" step says what is true per watch state: the ask, the missing amount, or nothing more to send', () => {
  for (const st of ['waiting', 'behind', 'off', 'stopped', undefined]) assert.equal(fundStepText(st, 5_010_000n), null, String(st));
  assert.equal(fundStepText('short', 10_000n), 'Send the missing 0.0001 testnet ZEC.');
  assert.equal(fundStepText('short', 10_000n, 'm'), 'Send the missing 0.0001 ZEC.');
  assert.doesNotMatch(fundStepText('short', 10_000n), /Zodl/); // H1 fix 3: the store Zodl cannot pay a testnet card
  for (const st of ['seen', 'funded', 'claimed']) {
    assert.match(fundStepText(st, null), /nothing more to send/i, st);
    assert.doesNotMatch(fundStepText(st, null), /\bSend \d|scan the code/i, st);
  }
});

// ---- "Keep it with my X account" (BACKLOG D4) ----
import { isKeptCard, keepErrorText, keepId, keptAmountText, keptRowText, keptText, keptTitleText } from '../js/util.js';

test('kept cards: the id matches the attestor\'s (shared vector); only a recipient-only v=2 link with no fields is a kept card', async () => {
  assert.equal(await keepId('v=2&n=t&h=1&r=x'), 'TJR6lXvphYvmZgPq');
  assert.notEqual(await keepId('v=2&n=t&h=1&r=x'), await dropId('v=2&n=t&h=1&r=x'));
  const kept = { version: 2, network: 't', height: 1, recipient: new Uint8Array(185) };
  assert.equal(isKeptCard(kept), true);
  for (const extra of [{ sender: new Uint8Array(185) }, { amount: '0.05' }, { from: 'bob' }, { proof: '1.2.x' }, { version: 1 }]) {
    assert.equal(isKeptCard({ ...kept, ...extra }), false, JSON.stringify(Object.keys(extra)));
  }
  assert.equal(isKeptCard(null), false);
});

test('kept cards: words for keeping, a failed keep (nothing moved), the list rows and the sweep lines', () => {
  assert.equal(keptText({ xId: '1234', handle: 'Alice' }), 'Kept with @alice. Only that account can open it. Find it under Your kept cards.');
  assert.match(keptText({ xId: '1234' }), /^Kept with X account #1234\. .*Find it under Your kept cards\.$/);
  // The heading never carries the numeric id: a recent account's 18-19 digits are wider than the headline column and
  // broke mid-number ("X account #18765432109 / 87654321"); the sub-line (keptText) names it (design Z2 G7 recheck).
  assert.equal(keptTitleText({ handle: 'Alice' }), 'Kept with @alice');
  assert.equal(keptTitleText({ handle: '' }), 'Kept with your X account');
  assert.equal(keptTitleText({}), 'Kept with your X account');
  for (const code of ['no_session', 'sender_only_session', 'store_full', 'keeps_full_for_account', 'keep_daily_limit', 'mismatch', 'other_account', 'whatever']) {
    const t = keepErrorText(code);
    assert.match(t, /^Could not keep it with your X account: /, code);
    assert.match(t, /Nothing moved: the money is still on this card\./, code);
    assert.doesNotMatch(t, /_/, `${code}: no raw code`);
  }
  assert.match(keepErrorText('whatever'), /the site did not answer/);
  assert.match(keepErrorText('HTTP 503'), /the site answered with an error \(HTTP 503\); try again in a minute\. Nothing moved/);
  // Day and time in the browser's zone (design Z2 recheck: cards kept the same day differ).
  const tz = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    assert.equal(keptRowText({ t: Date.UTC(2026, 11, 12, 20, 5), n: 't' }), 'Kept 12 Dec 2026, 12:05');
    assert.equal(keptRowText({ t: Date.UTC(2026, 11, 12, 7, 30), n: 'r' }), 'Kept 11 Dec 2026, 23:30 · regtest');
    assert.equal(keptRowText({ t: undefined, n: 't' }), 'Kept earlier');
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
  // A row leads with the amount this browser kept (design Z2 recheck); none known, nothing (the date leads).
  assert.equal(keptAmountText({ z: '5000000', n: 't' }), '0.05 testnet ZEC');
  assert.equal(keptAmountText({ z: '5000000', n: 'm' }), '0.05 ZEC');
  for (const z of [undefined, null, '', '0', '-5', '1e9', 5000000, 'abc']) assert.equal(keptAmountText({ z, n: 't' }), '', String(z));
  assert.equal(sentText({ kind: 'keep', zec: '0.25', confirmed: true }),
    "0.25 testnet ZEC is in the card kept with your X account. The sender can't take it back anymore.");
  assert.match(sentText({ kind: 'keep', zec: '0.25' }), /moving into the card kept with your X account\. Keep the old link/);
  assert.match(watchLineText({ confirmations: 10, height: 5, kind: 'keep' }), /^In block 5\. You can send it on now\.$/);
  assert.match(sweepDroppedText({ keep: true }), /nothing reached the card kept with your X account \(it stays listed, empty\)\.$/);
  const lost = "server: SendTransaction: code: 'Unknown error', message: \"JS API error: TypeError: network error\"";
  assert.match(sweepFailureText({ message: lost, kind: 'keep', mayHaveSent: true }).text, /on its way into the card kept with your X account/);
  // A failure before the site held the kept card: only the reason (nothing about a kept card that does not exist).
  assert.equal(sweepFailureText({ message: 'x', kind: 'keep', refusal: keepErrorText('store_full') }).text, keepErrorText('store_full'));
  assert.match(sweepFailureText({ message: 'x', kind: 'keep', kept: true, refusal: 'Wait for confirmations.' }).text, /stays listed .* the next try moves the money into it\.$/);
});

test('G2: a send link\'s recipient needs the "this is the person I mean" tick while the field holds the link\'s id', () => {
  assert.equal(recipientNeedsConfirm({ toValue: '1234', linkTo: '1234' }), true);
  assert.equal(recipientNeedsConfirm({ toValue: ' 1234 ', linkTo: '1234' }), true); // the same id, spaces aside
  assert.equal(recipientNeedsConfirm({ toValue: '4242', linkTo: '1234' }), false); // typed by the sender
  assert.equal(recipientNeedsConfirm({ toValue: '@bob', linkTo: '1234' }), false); // a handle the sender typed
  assert.equal(recipientNeedsConfirm({ toValue: '1234', linkTo: null }), false); // no send link
  assert.equal(recipientNeedsConfirm({ toValue: '', linkTo: '1234' }), false);
  // A handle hint (h=) came from the link too: the tick is needed while the field still names that handle (X handles
  // ignore case, so a change of case is the same account); another handle or an id the sender typed is their own choice.
  assert.equal(recipientNeedsConfirm({ toValue: '@Alice_1', linkHandle: 'Alice_1' }), true);
  assert.equal(recipientNeedsConfirm({ toValue: ' Alice_1 ', linkHandle: 'Alice_1' }), true);
  assert.equal(recipientNeedsConfirm({ toValue: '@alice_1', linkHandle: 'Alice_1' }), true);
  assert.equal(recipientNeedsConfirm({ toValue: '@bob', linkHandle: 'Alice_1' }), false);
  assert.equal(recipientNeedsConfirm({ toValue: '1234', linkHandle: 'Alice_1' }), false);
  assert.equal(recipientNeedsConfirm({ toValue: '', linkHandle: 'Alice_1' }), false);
  assert.equal(recipientNeedsConfirm({ toValue: '@alice', linkHandle: null }), false);
  assert.equal(recipientNeedsConfirm({ toValue: '@alice', linkTo: null }), false);
  assert.equal(xProfileLink('1234'), 'https://x.com/i/user/1234');
  assert.equal(xProfileLink('12a'), null);
  // The post names the recipient when the handle is known, and nobody otherwise.
  assert.match(replyText('bob', 'https://z.example/d/x'), /^@bob I sent you/);
  assert.doesNotMatch(replyText(null, 'https://z.example/d/x'), /@/);
});

test('G2: cards are made or passed on only over https (or plain http on this machine)', () => {
  for (const loc of [
    { protocol: 'https:', hostname: 'zecdrop.ships.sh' },
    { protocol: 'http:', hostname: '127.0.0.1' },
    { protocol: 'http:', hostname: 'localhost' },
    { protocol: 'http:', hostname: '[::1]' },
  ]) assert.equal(insecurePageText(loc), null, JSON.stringify(loc));
  for (const loc of [{ protocol: 'http:', hostname: 'zecdrop.ships.sh' }, { protocol: 'http:', hostname: '192.168.1.5' }, { protocol: 'file:', hostname: '' }]) {
    const t = insecurePageText(loc);
    assert.match(t, /^This page was opened over plain http:\/\/, which anyone on the network can change, so it does not make or pass on cards here\. Open the same address with https:\/\/ at the start instead/);
  }
  assert.match(STORAGE_BLOCKED_TEXT, /^This browser blocks storage for this site, which X sign-in needs: allow site data for this site, or use another browser\.$/);
});

test('d5fa602 review: an answer with a code the page has no words for is an answer, not "did not answer"', () => {
  const err = (status, body = {}) => Object.assign(new Error('x'), status === undefined ? {} : { status, body });
  assert.equal(siteFailCode(err(503)), 'HTTP 503');
  assert.equal(siteFailCode(err(403, { error: 'cross_site' })), 'HTTP 403'); // a code with no words: still an answer
  assert.equal(siteFailCode(err(429, { error: 'keep_rate_limited' })), 'keep_rate_limited');
  assert.equal(siteFailCode(err(429, { error: 'drop_rate_limited' })), 'drop_rate_limited');
  assert.equal(siteFailCode(err(400, { error: '__proto__' })), 'HTTP 400');
  assert.equal(siteFailCode(err(undefined)), 'unreachable'); // fetch failed: nothing answered
  assert.equal(siteFailCode(new Error('timeout')), 'unreachable');
  assert.match(keepErrorText(siteFailCode(err(403, { error: 'cross_site' }))), /the site answered with an error \(HTTP 403\)/);
  assert.match(shortLinkFailText(siteFailCode(err(500, { error: 'internal' }))), /\(the site answered with an error \(HTTP 500\); try again in a minute\)/);
  assert.match(shortLinkFailText(siteFailCode(new TypeError('Failed to fetch'))), /\(the site did not answer\)/);
});

// Release gate for the live scripts the daily check runs (tests/testnet/*.mjs). On 2026-12-12 a new required tick on the
// send page ("This is the person I mean") passed every suite here and still broke the live check on its first deploy,
// because those scripts drive /s with their own selectors and nothing here read them. Every checkbox on the send page
// must be handled by every live script that makes a card on /s, or be listed below with the reason it does not apply.
test('live testnet scripts that make a card on /s handle every checkbox the send page has', () => {
  const send = readFileSync(new URL('../send.html', import.meta.url), 'utf8');
  const boxes = [...send.matchAll(/<input\b[^>]*>/g)].map((m) => m[0])
    .filter((tag) => /\btype=["']checkbox["']/.test(tag)).map((tag) => /\bid=["']([^"']+)["']/.exec(tag)?.[1]).filter(Boolean);
  assert.ok(boxes.includes('to-confirm') && boxes.includes('from-confirm'), `send page checkboxes read: ${boxes}`);
  const notApplicable = {
    'sealed-open-live.mjs': { 'from-confirm': 'makes cards with no from= (no reclaim copy), so the tick never shows' },
    'make-timing-live.mjs': { 'from-confirm': 'makes cards with no from= (no reclaim copy), so the tick never shows' },
  };
  const dir = new URL('../../tests/testnet/', import.meta.url);
  const scripts = readdirSync(dir).filter((f) => f.endsWith('.mjs'))
    .filter((f) => /\/s#/.test(readFileSync(new URL(f, dir), 'utf8')));
  // A new live script that makes a card on /s must be added here on purpose, with its own exceptions if any.
  assert.deepEqual(scripts.sort(), ['make-timing-live.mjs', 'sealed-live.mjs', 'sealed-open-live.mjs']);
  for (const name of scripts) {
    const src = readFileSync(new URL(name, dir), 'utf8');
    for (const id of boxes) {
      if (notApplicable[name]?.[id]) continue;
      // The tick itself, not a mention: '#to-confirm-row' must not count for '#to-confirm'.
      const ticks = new RegExp(`locator\\(\\s*['"\`]#${id}['"\`]\\s*\\)\\s*\\.check\\(`);
      assert.match(src, ticks, `${name} never ticks the send page's checkbox #${id}: a live run would stall on it`);
    }
  }
});

test('signed-out sender line says what the claim page will show: "the link says" only when the link names a sender', () => {
  for (const from of ['bob', '5678']) {
    const line = unsignedSenderLine(from);
    assert.match(line, /^You're not signed in, so they see the sender only as "the link says"\.$/);
    assert.match(FROM_UNCHECKED, /^the link says/); // the claim page's From row, second line
  }
  for (const from of [undefined, null, '']) {
    assert.equal(fromClaimText(from), 'Not shown');
    assert.equal(unsignedSenderLine(from), "You're not signed in and there's no take-back copy, so no sender is shown.");
  }
});

test('a card to yourself: the reclaim error names the field to empty and why, and the send page uses it', () => {
  const label = readFileSync(new URL('../send.html', import.meta.url), 'utf8').match(/<label for="from">([^<]+)<\/label>/)[1];
  assert.ok(RECLAIM_IS_RECIPIENT_TEXT.includes(`Clear the ${label.toLowerCase()}.`), 'names the field by its label');
  assert.match(RECLAIM_IS_RECIPIENT_TEXT, /to yourself/);
  const send = readFileSync(new URL('../js/send.js', import.meta.url), 'utf8');
  assert.match(send, /fail\(RECLAIM_IS_RECIPIENT_TEXT, 'from'\)/); // shown under the take-back field
});

// ---- time limits on the pages' requests and steps (a stalled request must never leave a page waiting for minutes) ----
import { fetchJSON, within, MAKE_SLOW_TEXT, CARD_MODULE_SLOW_TEXT, makeWaitMs, SLOWEST_MAKE } from '../js/util.js'; // own line: keeps merges small
import { CARD_MODULE_WAIT_MS, CONFIG_WAIT_MS, MAKE_REQUEST_WAIT_MS, NEAR_CLAIM_WAIT_MS, REQUEST_WAIT_MS } from '../js/util.js';

test('within: the value when in time; past the limit a rejection with `timeout` set and no status', async () => {
  assert.equal(await within(Promise.resolve(7), 1_000), 7);
  await assert.rejects(within(Promise.reject(new Error('boom')), 1_000), /boom/);
  const t0 = Date.now();
  const e = await within(new Promise(() => {}), 100).catch((x) => x);
  assert.equal(e.timeout, true);
  assert.equal(e.status, undefined);
  assert.match(e.message, /took too long/);
  assert.ok(Date.now() - t0 < 1_000);
});

test('fetchJSON: a site that never answers, or stops halfway through its answer, ends at the limit as a timeout', async () => {
  // Safari 15.4-15.x has no AbortSignal.timeout: fetchJSON must not need it.
  const had = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
  delete AbortSignal.timeout;
  try {
    await fetchJSONCases();
  } finally {
    Object.defineProperty(AbortSignal, 'timeout', had);
  }
});

async function fetchJSONCases() {
  const http = await import('node:http');
  const open = new Set();
  const srv = http.createServer((req, res) => {
    open.add(res);
    if (req.url === '/silent') return; // nothing, ever
    if (req.url === '/half') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.write('{"a":'); // the headers, then the body stops
    }
    if (req.url === '/text') return res.end('not json');
    res.writeHead(req.url === '/err' ? 409 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: req.url !== '/err', error: req.url === '/err' ? 'conflict' : undefined }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    for (const path of ['/silent', '/half']) {
      const t0 = Date.now();
      const e = await fetchJSON(`${base}${path}`, {}, 300).catch((x) => x);
      assert.equal(e.timeout, true, path);
      assert.equal(e.status, undefined, path);
      assert.equal(e.message, 'the site took too long to answer', path);
      assert.ok(Date.now() - t0 < 2_000, `${path} ended near its limit`);
      // The pages word it as nothing having answered: kept for "Try again" on a key release, "did not answer" elsewhere.
      assert.equal(keyWaitKind(e), 'dropped');
      assert.equal(siteFailCode(e), 'unreachable');
    }
    const ok = await fetchJSON(`${base}/ok`, {}, 2_000);
    assert.equal(ok.r.status, 200);
    assert.deepEqual(ok.body, { ok: true });
    const err = await fetchJSON(`${base}/err`, {}, 2_000);
    assert.equal(err.r.status, 409);
    assert.equal(err.body.error, 'conflict');
    assert.deepEqual((await fetchJSON(`${base}/text`, {}, 2_000)).body, {}); // not JSON: an empty body, as before
    await assert.rejects(fetchJSON('http://127.0.0.1:1/', {}, 2_000), (x) => !x.timeout); // refused: not a timeout
  } finally {
    for (const res of open) res.destroy();
    srv.close();
  }
}

test('time limits: never shorter than the deployed proxy waits, well above the slowest measured, and one slow step fires before the whole make', () => {
  const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
  const envoy = src('../../deploy/envoy.yaml');
  const proxyMs = (prefix) => 1000 * Number(envoy.match(new RegExp(`prefix: "${prefix}"[\\s\\S]*?timeout: (\\d+)s`))[1]);
  // Per route. /api/attestor/: an answer can arrive as late as the proxy allows; by default the page waits that long.
  assert.ok(REQUEST_WAIT_MS >= proxyMs('/api/attestor/'));
  // /api/near/ (proxy 90 s, above the relayer's 80 s): the key release waits longer, so a slow one ends with near_timeout.
  assert.ok(NEAR_CLAIM_WAIT_MS > proxyMs('/api/near/'));
  assert.match(src('../js/claim.js'), /postJSON\('\/api\/near\/claim', body, \{ timeoutMs: NEAR_CLAIM_WAIT_MS \}\)/);
  // Every other /api/near/ call is the gate's config view, a cross-check only (common.js checkedSender: the pinned keys
  // decide alone when it fails), so it keeps the 30 s default on purpose: shorter than the proxy, never waited on.
  const nearCalls = ['../js/common.js', '../js/claim.js', '../js/send.js', '../js/kept.js']
    .flatMap((f) => [...src(f).matchAll(/(getJSON|postJSON)\('\/api\/near\/([a-z]+)'/g)].map((m) => m[2]));
  assert.deepEqual([...new Set(nearCalls)].sort(), ['claim', 'config']);
  assert.match(src('../js/common.js'), /gateConfig \?\?= getJSON\('\/api\/near\/config'\)\.catch\(/);
  // Well above the slowest legitimate time measured (emulated Slow 3G), for every step with its own limit.
  assert.ok(SLOWEST_MAKE.runs >= 5 && SLOWEST_MAKE.make > 0 && SLOWEST_MAKE.cardModule > 0 && SLOWEST_MAKE.request > 0);
  assert.ok(MAKE_REQUEST_WAIT_MS >= 4 * SLOWEST_MAKE.request && CONFIG_WAIT_MS >= 4 * SLOWEST_MAKE.request);
  assert.ok(CARD_MODULE_WAIT_MS >= 1.5 * SLOWEST_MAKE.cardModule);
  // The whole make: from the step limits, so one stalled step (all others at their slowest) is named by its own line.
  const send = src('../js/send.js');
  const tip = Number(send.match(/const TIP_WAIT_MS = ([0-9_]+);/)[1].replaceAll('_', ''));
  const short = Number(send.match(/const SHORT_WAIT_MS = ([0-9_]+);/)[1].replaceAll('_', ''));
  assert.match(send, /const MAKE_WAIT_MS = makeWaitMs\(TIP_WAIT_MS\);/);
  const make = makeWaitMs(tip);
  const s = SLOWEST_MAKE;
  assert.ok(make >= tip + CARD_MODULE_WAIT_MS + (s.make - s.cardModule) + 2 * s.request, 'a stalled card module fires first');
  assert.ok(make >= tip + MAKE_REQUEST_WAIT_MS + s.make + s.request, 'a stalled site call fires first');
  assert.ok(make >= tip + short + CARD_MODULE_WAIT_MS, 'the short link wait fits too');
  assert.ok(make % 5000 === 0 && make < 60_000, `a person waits at most a minute (${make} ms)`);
  // Moving a step limit moves the whole make's limit with it.
  assert.equal(makeWaitMs(tip, { ...s, make: s.make + 10_000 }) >= make + 5000, true);
  // The site calls a make waits on use the make's limit, not the 30 s default.
  for (const call of ["/api/attestor/session/sender'", 'api/attestor/lookup?handle=', '/api/dev/x-user?', "'/api/keyservice/mpk'"]) {
    const at = send.indexOf(call);
    assert.ok(at > 0, call);
    assert.match(send.slice(at, send.indexOf('\n', at)), /timeoutMs: MAKE_REQUEST_WAIT_MS/, call);
  }
  assert.match(send, /postJSON\('\/api\/attestor\/session', \{\}, \{ timeoutMs: MAKE_REQUEST_WAIT_MS \}\)/);
  assert.match(send, /loadCardModule\(config, \{ timeoutMs: CARD_MODULE_WAIT_MS \}\)/);
  // The claim page never bounds the card module: it loads while the key is released (util.js CARD_MODULE_WAIT_MS).
  assert.doesNotMatch(src('../js/claim.js'), /loadCardModule\([^)]*timeoutMs/);
  for (const t of [MAKE_SLOW_TEXT, CARD_MODULE_SLOW_TEXT]) {
    assert.match(t, /took too long/);
    assert.match(t, /No card was made and no money moved\. Tap Make card to try again\.$/);
  }
});

test('H1 fix 11: the out-of-date line names the amount the card was made for; Make card asks before replacing an uncopied or funded card', () => {
  assert.equal(staleCardText('0.05'), 'Out of date: this card is still for 0.05 testnet ZEC. Go back and tap Make card for a new one.');
  assert.equal(staleCardText('0.05', 'm'), 'Out of date: this card is still for 0.05 ZEC. Go back and tap Make card for a new one.');
  assert.equal(replaceCardQuestion({ copied: false, money: false }), "Replace this card? You haven't copied its link.");
  assert.equal(replaceCardQuestion({ copied: true, money: true }), 'Replace this card? It has money on it. Save its link first.');
  assert.equal(replaceCardQuestion({ copied: false, money: true }), 'Replace this card? It has money on it. Save its link first.');
  assert.equal(replaceCardQuestion({ copied: true, money: false }), null);
});

test('review B: the sender-check line says the site may have answered busy, not only not at all', () => {
  assert.match(SENDER_CHECK_FAILED_TEXT, /did not answer or is busy/);
});

test('H1 fix 9: wait times on the test network say 10 minutes or more (mainnet keeps its figures), with the time waited so far', () => {
  const T10 = /^Testnet: 10\+ min\b/; // design Z2 G6: one line in the waiting row, phone and Mac
  // Send page, funding watch: testnet, with the minutes since the watch started; mainnet unchanged.
  let st = fundingState(scanOf(), FUND_WANT, FUND_NOW, { sinceMs: FUND_NOW - 3 * 60_000 - 5_000 });
  assert.equal(st.state, 'waiting');
  assert.equal(st.text, "Testnet: 10+ min, 3 so far. Don't pay twice.");
  assert.match(st.text, T10);
  assert.doesNotMatch(fundingState(scanOf(), FUND_WANT, FUND_NOW, { sinceMs: FUND_NOW - 20_000 }).text, /so far/);
  assert.match(fundingState(scanOf(), FUND_WANT, FUND_NOW, { sinceMs: FUND_NOW - 61_000 }).text, /, 1 so far\./);
  assert.match(fundingState(scanOf({ network: 'mainnet' }), FUND_WANT, FUND_NOW).text, /^About a minute after your wallet sends it\.$/);
  // Claim page, nothing arrived yet: testnet says 10 minutes or more and to tap Check again (this line does not update itself).
  const NOW = 1_765_000_000_000;
  const args = { stated: '0.05', balanceZats: 0, spendableZats: 0, spentZats: 0, tip: 1000, birthday: 990, tipTime: NOW / 1000 - 30, minConfirmations: 10 };
  const tst = cardChainState({ ...args, network: 'testnet' }, NOW);
  const t = tst.waitLine;
  assert.match(t, T10);
  assert.doesNotMatch(t, /about \d+ minutes/);
  assert.doesNotMatch(tst.warn, /minute/); // one time on the screen (design Z2 recheck 2)
  assert.equal(tst.waitLine, 'Testnet: 10+ min. If not, ask the sender.');
  assert.match(cardChainState({ ...args, network: 'mainnet' }, NOW).waitLine, /^About 6 min\. /);
  // Claim page, a sent sweep before its first block (title «Waiting for the first block», watchTitleText).
  assert.equal(watchLineText({ kind: 'send', network: 't' }), 'Testnet: 10+ min.');
  assert.equal(watchLineText({ kind: 'send', network: 't', sinceMs: Date.now() - 4 * 60_000 }), 'Testnet: 10+ min. Sent 4 min ago.');
  // Design Z2 G6: every waiting line is one short line (its width in the row is test/layout.spec.mjs's check).
  const waits = [
    st.text, fundingState(scanOf(), FUND_WANT, FUND_NOW, { sinceMs: FUND_NOW - 59 * 60_000 }).text,
    fundingState(scanOf({ network: 'mainnet' }), FUND_WANT, FUND_NOW).text, tst.waitLine,
    cardChainState({ ...args, network: 'mainnet' }, NOW).waitLine,
    watchLineText({ kind: 'send', network: 't', sinceMs: Date.now() - 59 * 60_000 }),
  ];
  for (const w of waits) assert.ok(w.length <= 50, `${w.length}: ${w}`);
  assert.equal(watchLineText({ kind: 'send', network: 'm' }), 'About 25 seconds.');
});

test('H1 fix 21: engine errors with no written line get a sentence with a next step; their words go under Technical details', () => {
  const cases = [
    ['build: anchor: TreeError(CheckpointPruned)', /^This page could not build the transaction\. Nothing moved: the money is still on this card\. Reload the page and try again\.$/],
    ['link: bad bech32m checksum', /^This page could not read the card in this link\. Nothing moved\. Ask the sender to send the link again, and copy the whole link\.$/],
    ["funds: the card's money is not confirmed yet (3 more blocks)", /^The money on this card is not confirmed yet, so nothing moved\. Try again in a few minutes\.$/],
    ['funds: this card holds only Orchard-pool funds, which this page cannot move', /old Orchard pool.*Copy link for Zodl above\.$/],
    ['funds: the card holds 0.00001 ZEC, too little to pay the 0.00002 ZEC network fee of a claim', /too little to pay the network fee of a claim/],
    ['funds: this card is empty (already claimed, or not funded yet)', /already claimed, or the money has not arrived yet\. Nothing moved\. Tap Check again/],
    ['the new card does not match its key', /^Something went wrong on this page\. Nothing moved: the money is still on this card\. Reload the page and try again\.$/],
  ];
  for (const [m, re] of cases) {
    assert.match(engineErrorText(m), re, m);
    assert.equal(engineErrorDetail(m), m, m);
    assert.doesNotMatch(engineErrorText(m), /zats|bech32|TreeError|anchor/, m);
  }
  // The engine's recipient lines are written for the person: shown as they are, nothing folded.
  assert.equal(engineErrorDetail('recipient: This is a transparent address.'), '');
  // Lines with their own sentence fold nothing.
  for (const m of ['server: GetLatestBlock: unavailable', 'chain: server is on mainnet']) assert.equal(engineErrorDetail(m), '', m);
  assert.equal(BAD_LINK_TEXT, "It's cut off or was changed. Ask the sender to send it again, and copy all of it.");
  // Relayer lines say "your sign-in", never the one-time proof or key.
  for (const c of ['attestation_expired', 'bad_attestation', 'bad_identity', 'bad_expiry', 'bad_app_public_key', 'bad_app_pk', 'invalid_json']) {
    assert.doesNotMatch(relayerErrorText(c), /one-time|malformed|proof/, c);
  }
});

// ---- H1-F3: no build of Zodl opens a testnet card, so testnet text never names Zodl as the next step ----
import { orchardPartText } from '../js/util.js';

const TEST_NETS = ['t', 'testnet', 'r', 'regtest'];
const MAIN_NETS = [undefined, null, 'm', 'mainnet'];
const F3_ERRORS = {
  unreachable: [DOWN_502, 'scan: server stopped at block 120, tip is 160'],
  busy: [RATE_LIMITED],
  chain: ['chain: the server is on `main`, the card is for `test`'],
  orchard: ['funds: this card holds only Orchard-pool funds, which this page cannot move'],
  other: ['boom'],
};

test('H1-F3: claim-page engine errors on a testnet card give a step that works there, never Zodl; mainnet text unchanged', () => {
  const want = {
    unreachable: ['Could not reach the Zcash network server just now. Nothing moved. Try again in a minute.',
      'could not read the Zcash network just now. Tap Check again in a minute.'],
    busy: ["This site's connection to the Zcash network is busy. Nothing moved. Try again in a minute.",
      "could not read the Zcash network just now: this site's connection to it is busy. Tap Check again in a minute."],
    chain: ['The Zcash network server this site uses is on a different Zcash network, so this page cannot move the card. ' +
      'Nothing moved: keep the link and open it on this site again later.',
    'could not read the Zcash network: the server this site uses is on a different Zcash network. Nothing has moved: keep ' +
      'the link and open it on this site again later.'],
    orchard: ['This card holds only money in the old Orchard pool, which this page cannot move, and no wallet opens testnet ' +
      'cards yet. Nothing moved. Ask the sender: they can pay the card again from a wallet that sends to the Ironwood pool.',
    'could not read this card just now. Tap Check again in a minute.'],
  };
  for (const [kind, msgs] of Object.entries(F3_ERRORS)) {
    for (const m of msgs) {
      const old = [engineErrorText(m), engineErrorText(m, { amountRow: true })];
      for (const network of MAIN_NETS) {
        assert.deepEqual([engineErrorText(m, { network }), engineErrorText(m, { amountRow: true, network })], old, `${m} ${network}`);
      }
      for (const network of TEST_NETS) {
        const t = [engineErrorText(m, { network }), engineErrorText(m, { amountRow: true, network })];
        for (const line of t) assert.doesNotMatch(line, /Zodl/, `${m} ${network}`);
        if (want[kind]) assert.deepEqual(t, want[kind], `${m} ${network}`);
      }
    }
  }
  // The mainnet wording, pinned: Zodl is a working next step there.
  assert.equal(engineErrorText(DOWN_502, { network: 'm' }), 'Could not reach the Zcash network server just now. Nothing moved. Try again in a minute, or use Copy link for Zodl above.');
  assert.match(engineErrorText(F3_ERRORS.orchard[0], { network: 'm' }), /Use Copy link for Zodl above\.$/);
  assert.match(engineErrorText(F3_ERRORS.chain[0], { amountRow: true, network: 'm' }), /Use Copy link for Zodl below\.$/);
  // After a failed Send / Pass it on, the same line, by the card's network.
  const failed = (network) => sweepFailureText({ message: DOWN_502, kind: 'send', network }).text;
  assert.equal(failed('t'), 'Could not reach the Zcash network server just now. Nothing moved. Try again in a minute.');
  assert.equal(failed('m'), failed(undefined));
  assert.match(failed('m'), /Copy link for Zodl above\.$/);
  const earlier = (network) => sweepFailureText({ message: F3_ERRORS.orchard[0], kind: 'send', mayHaveSent: true, sentKinds: ['send'], network }).text;
  assert.doesNotMatch(earlier('t'), /Zodl/);
  assert.match(earlier('m'), /Copy link for Zodl above\./);
});

test('H1-F3: a server that is behind tells a testnet card to Check again, not to use Zodl; mainnet text unchanged', () => {
  const NOW = Date.UTC(2026, 11, 13);
  const behind = (network) => cardChainState({ balanceZats: 0, spendableZats: 0, spentZats: 0, tip: 1000, birthday: 990,
    tipTime: NOW / 1000 - 40 * 60, network }, NOW).warn;
  for (const network of TEST_NETS) assert.equal(behind(network), 'Tap Check again in a few minutes.');
  for (const network of MAIN_NETS) assert.equal(behind(network), 'Use Copy link for Zodl, or tap Check again in a few minutes.');
});

test('H1-F3: Orchard money on a testnet card says it stays there, never "use Zodl"; mainnet text unchanged', () => {
  for (const network of TEST_NETS) {
    // One paragraph after "The card holds X ZEC. Moving Y ZEC…": no second "this card holds", no repeat of what moves.
    assert.equal(orchardPartText(5_010_000n, network), 'Another 0.0501 ZEC on the card is in the old Orchard pool and stays ' +
      'there: this page cannot move it, and no wallet opens testnet cards yet.');
  }
  for (const network of MAIN_NETS) {
    assert.equal(orchardPartText(5_010_000n, network), 'This card also holds 0.0501 ZEC in the old Orchard pool, which this page cannot move. Use Zodl for that part.');
  }
  // The send page's funding watch: the scan's network decides.
  const sum = (network) => ({ network, balanceZats: 0, spendableZats: 0, unsupportedOrchardZats: 5_010_000, tip: 100, birthday: 90, tipTime: Date.now() / 1000 });
  assert.equal(fundingState(sum('testnet'), 5_010_000n).warn, "0.0501 testnet ZEC came in the old Orchard pool and can't be claimed here. " +
    'Pay from a wallet that sends to Ironwood.');
  assert.doesNotMatch(fundingState(sum('testnet'), 5_010_000n).warn, /Zodl/);
  assert.equal(fundingState(sum('mainnet'), 5_010_000n).warn, "0.0501 ZEC came in the old Orchard pool and can't be claimed here (Zodl can). " +
    'Pay from a wallet that sends to Ironwood.');
});

test('H1-F3: a funding watch stopped by a server on another network names no Zodl step for a testnet card; mainnet text unchanged', () => {
  const m = F3_ERRORS.chain[0];
  for (const network of ['t', 'r']) {
    assert.equal(fundingCheckErrorText(m, { network }), 'Our Zcash server is on another network, so this page stopped checking. ' +
      'A payment you sent is not affected; keep the card link and open it later.');
  }
  for (const network of [undefined, 'm']) assert.equal(fundingCheckErrorText(m, { network }), fundingCheckErrorText(m));
  assert.match(fundingCheckErrorText(m, { network: 'm' }), /redeemed in Zodl/);
  // A check that is retried says the same on every network.
  assert.equal(fundingCheckErrorText(DOWN_502, { network: 't' }), fundingCheckErrorText(DOWN_502));
});

test('H1-F3: the share sheet text for a testnet card says how to claim it on this site; mainnet text unchanged', () => {
  for (const network of ['t', 'r']) {
    const t = bearerShareText({ network, host: 'zecdrop.example' });
    assert.equal(t, 'I sent you testnet ZEC (no value). To claim it, change gift.zodl.com/ in the link to zecdrop.example/c and open it in your browser.');
    assert.ok(!t.includes('http')); // the link travels as the share's url, once
    assert.doesNotMatch(t, /Redeem Gift Card|wallet's/);
  }
  const main = "I sent you ZEC. Copy this link, then paste it in your Zcash wallet's Redeem Gift Card.";
  assert.equal(bearerShareText(), main);
  assert.equal(bearerShareText({ network: 'm', host: 'zecdrop.example' }), main);
});

test("H1-F3: the claim engine's address refusals send a testnet card to Pass it on, not to Zodl; mainnet lines unchanged", () => {
  // The engine writes these lines for the person (packages/engine ironwood_recipient); its Zodl sentence, word for word.
  const VIA_ZODL = 'Or put the money in Zodl first (Copy link for Zodl, above), then send it on from there.';
  const engineSrc = readFileSync(new URL('../../packages/engine/src/lib.rs', import.meta.url), 'utf8');
  assert.ok(engineSrc.includes(`let via_zodl = "${VIA_ZODL}";`), 'the engine still writes this sentence');
  const line = 'recipient: This is a transparent address (it starts with t), which would make the money public. Paste your ' +
    `wallet's shielded address (utest1…). Exchanges and wallets such as Trust, Exodus and Coinbase only give transparent addresses. ${VIA_ZODL}`;
  const said = line.replace(/^recipient: /, '');
  for (const network of MAIN_NETS) assert.equal(engineErrorText(line, { network }), said, String(network));
  for (const network of TEST_NETS) {
    assert.equal(engineErrorText(line, { network }), said.replace(VIA_ZODL,
      'Or use Pass it on: it moves the money into a new card link that you can send on.'), network);
  }
  // A unified address with no Orchard receiver: the wallets it names include Zodl, which gives main-network addresses only.
  const noOrchard = 'recipient: This unified address has no Orchard receiver, so the money could not arrive privately. ' +
    `Copy your wallet's shielded address instead (Zodl, Zingo, Zkool and Cake give one that works). ${VIA_ZODL}`;
  assert.ok(engineSrc.includes("Copy your wallet's shielded address instead (Zodl, Zingo, Zkool and Cake give one that works)."), 'the engine still writes this sentence');
  for (const network of MAIN_NETS) assert.equal(engineErrorText(noOrchard, { network }), noOrchard.replace(/^recipient: /, ''));
  for (const network of TEST_NETS) {
    const t = engineErrorText(noOrchard, { network });
    assert.doesNotMatch(t, /Zodl/, network);
    // The wallet is named for the card's network, as the engine's own wrong-network line does ("a regtest wallet").
    const net = network === 'r' || network === 'regtest' ? 'regtest' : 'testnet';
    assert.equal(t, 'This unified address has no Orchard receiver, so the money could not arrive privately. Copy your ' +
      `${net} wallet's shielded address instead. Or use Pass it on: it moves the money into a new card link that you can send on.`, network);
  }
  // A line without the Zodl sentence is shown as it is on every network.
  const other = 'recipient: This is a testnet address, but this card is on regtest. Use an address from a regtest wallet (uregtest1…).';
  for (const network of [...MAIN_NETS, ...TEST_NETS]) assert.equal(engineErrorText(other, { network }), other.replace(/^recipient: /, ''));
});

test('design Z2 G3: the opened card\'s Details says who a copied link lets take it: anyone for a plain card, only its X accounts for a sealed one', () => {
  assert.equal(redeemNoteText({ sealed: false }), 'Until you claim it, anyone with a copied link can take it.');
  assert.equal(redeemNoteText({ sealed: true }), "A copied link opens only for this card's X account.");
  assert.equal(redeemNoteText({ sealed: true, hasSenderCopy: true }), "A copied link opens only for this card's X account and the sender's take-back account.");
  for (const hasSenderCopy of [false, true]) assert.doesNotMatch(redeemNoteText({ sealed: true, hasSenderCopy }), /anyone/);
});

test('design Z2 G7: a kept-list row leads with the amount and the time, never a bare "Card"; an X account name never breaks', () => {
  const t = Date.UTC(2026, 11, 12, 20, 5);
  const tz = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    assert.deepEqual(keptRowLines({ t, n: 't', z: '5000000' }), { title: '0.05 testnet ZEC', sub: 'Kept 12 Dec 2026, 12:05' });
    assert.deepEqual(keptRowLines({ t, n: 't', z: '5000000', local: true }), { title: '0.05 testnet ZEC', sub: 'Kept 12 Dec 2026, 12:05 · this browser only' });
    assert.deepEqual(keptRowLines({ t, n: 't' }), { title: 'Kept 12 Dec 2026, 12:05', sub: 'Amount shows when you open it' });
    assert.deepEqual(keptRowLines({ t, n: 't', z: '5000000', emptied: true }), { title: 'Empty now', sub: 'Held 0.05 testnet ZEC · Kept 12 Dec 2026, 12:05' });
    assert.deepEqual(keptRowLines({ t, n: 't', emptied: true }), { title: 'Empty now', sub: 'Kept 12 Dec 2026, 12:05' });
    assert.deepEqual(keptRowLines({ n: 'r', local: true }), { title: 'Kept earlier · regtest', sub: 'Amount shows when you open it · this browser only' });
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
  assert.equal(noBreakName('Kept with X account #1234. Only that account'), 'Kept with X\u00a0account\u00a0#1234. Only that account');
  assert.equal(noBreakName('@bob'), '@bob');
});

// ---- one-tap requests: the confirm page /r ----
import {
  botKeysFor, botRequestMessage, centsText, composeReplyIntent, joinSummaries, keptPlan, parseBotRequest, priceMoved, priceText, priceUnits, requestFallbackLink,
  requestName, requestPathId, settlingText, stepUpMatches, stepUpNeeded, topUpState, addressRequest, usdCents, usdToZats, verifyBotRequest, zatsToCents,
} from '../js/util.js';
import { BOT_REQUEST_KEYS } from '../js/bot-constants.js';
import { createPrivateKey } from 'node:crypto';

// The bot's shared test vector (services/bot/test/request.test.mjs): seed 01..20, this public key, this signed fragment.
const RQ_SEED = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const RQ_PUB = '79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664';
const RQ_VECTOR = 'v=1&n=t&p=1867000000000000001&from=1234&to=5678&h=bob&a=10&u=usd&e=1797240000&sig=k75FfsUyNAzMztw4wj3SNDFEWvFoYyNC0Os-auGGXIQWPV0CMyGpAtsrtuyS2qqbxOmpCu7oRzo-sWn8wk1HCA';
const RQ_KEY = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), RQ_SEED]), format: 'der', type: 'pkcs8' });
const rqSign = (fields) => `${fields}&sig=${cryptoSign(null, botRequestMessage(fields), RQ_KEY).toString('base64url')}`;

test('one-tap /r: the bot\'s signed request parses and verifies with WebCrypto Ed25519 against the pinned key, and nothing else', async () => {
  const req = { n: 't', p: '1867000000000000001', from: '1234', to: '5678', h: 'bob', a: '10', u: 'usd', e: 1797240000 };
  assert.deepEqual(parseBotRequest(`#${RQ_VECTOR}`).req, req);
  assert.deepEqual(await verifyBotRequest(`#${RQ_VECTOR}`, [RQ_PUB]), req);
  assert.deepEqual(await verifyBotRequest(RQ_VECTOR, ['00'.repeat(32), RQ_PUB]), req); // any pinned key
  assert.equal(await verifyBotRequest(RQ_VECTOR, []), null); // nothing pinned (today's deploy): every link falls back
  assert.equal(await verifyBotRequest(RQ_VECTOR, ['07'.repeat(32)]), null); // another key
  assert.equal(await verifyBotRequest(RQ_VECTOR, [RQ_PUB], null), null); // no WebCrypto: not verified
  // Node's signer and the page's message agree with the bot's vector byte for byte.
  assert.equal(rqSign(RQ_VECTOR.slice(0, RQ_VECTOR.indexOf('&sig='))), RQ_VECTOR);
  for (const edit of [['to=5678', 'to=6666'], ['a=10', 'a=11'], ['u=usd', 'u=zec'], ['h=bob', 'h=mallory'], ['from=1234', 'from=1235'], ['e=1797240000', 'e=1797240001']])
    assert.equal(await verifyBotRequest(RQ_VECTOR.replace(...edit), [RQ_PUB]), null, edit[1]);
  for (const bad of ['', 'v=1', RQ_VECTOR.replace('v=1', 'v=2'), RQ_VECTOR.replace('n=t', 'n=m'), `${RQ_VECTOR}&x=1`, RQ_VECTOR.replace('a=10', 'a=010'),
    RQ_VECTOR.replace('to=5678', 'to=1234'), RQ_VECTOR.replace('h=bob', 'h=bob!'), RQ_VECTOR.slice(0, -1), 'x'.repeat(600)])
    assert.equal(parseBotRequest(bad), null, bad);
  const z = rqSign('v=1&n=t&p=9&from=1&to=2&a=0.05&u=zec&e=1797240000');
  assert.deepEqual(await verifyBotRequest(z, [RQ_PUB]), { n: 't', p: '9', from: '1', to: '2', h: null, a: '0.05', u: 'zec', e: 1797240000 });
});

test('one-tap /r: a deploy pins no bot key yet and never the published dev key; only the dev server swaps in its stand-in\'s', () => {
  const DEV = 'f777ef973cca713d8151acd04e6c082b1113c4c8307559a06c66a96efa327bdd';
  for (const net of Object.keys(BOT_REQUEST_KEYS)) assert.ok(!BOT_REQUEST_KEYS[net].includes(DEV), net);
  assert.ok(!Object.hasOwn(BOT_REQUEST_KEYS, 'm'), 'no mainnet key until near/mpc answers');
  assert.ok(Object.isFrozen(BOT_REQUEST_KEYS) && Object.isFrozen(BOT_REQUEST_KEYS.t));
  assert.deepEqual(botKeysFor('t', { pinned: { t: ['aa'.repeat(32)] }, devBotKeys: { t: [DEV] }, devServer: false }), ['aa'.repeat(32)]);
  assert.deepEqual(botKeysFor('t', { pinned: { t: [] }, devBotKeys: { t: [DEV] }, devServer: true }), [DEV]);
  assert.deepEqual(botKeysFor('t', { pinned: { t: [] }, devBotKeys: { t: ['nothex'] }, devServer: true }), []);
  assert.deepEqual(botKeysFor('m', { pinned: BOT_REQUEST_KEYS }), []);
});

test('one-tap /r: path id, fallback to the send page (with the tick), names', () => {
  assert.equal(requestPathId('/r/1867000000000000001'), '1867000000000000001');
  assert.equal(requestPathId('/r'), '');
  assert.equal(requestPathId('/request'), '');
  assert.equal(requestPathId('/r/01'), null);
  assert.equal(requestPathId('/r/abc'), null);
  assert.equal(requestFallbackLink(RQ_VECTOR), '/s#to=5678&from=1234'); // a USD amount does not go over: /s takes ZEC
  assert.equal(requestFallbackLink('v=1&to=2&a=0.05&u=zec&from=1&sig=x'), '/s#to=2&a=0.05&from=1');
  assert.equal(requestFallbackLink('to=@mallory&a=1e9&u=zec'), '/s');
  assert.equal(requestFallbackLink('%%'), '/s');
  assert.equal(requestName({ h: 'bob', to: '5678' }), '@bob');
  assert.equal(requestName({ h: null, to: '5678' }), 'X account #5678');
});

test('one-tap /r: USD quote at our own price, held and compared (>1% shown before the tap)', () => {
  assert.equal(priceUnits('729.6000'), 7_296_000n);
  assert.equal(priceUnits('725'), 7_250_000n);
  for (const bad of ['', '0', '-1', '1e3', '7.12345', 'NaN', null]) assert.equal(priceUnits(bad), null, String(bad));
  assert.equal(usdCents('10'), 1000n);
  assert.equal(usdCents('10.5'), 1050n);
  assert.equal(usdCents('0.05'), 5n);
  assert.equal(usdToZats(1000n, priceUnits('725')), 1_379_310n); // $10 at $725 = 0.0137931 ZEC
  assert.equal(usdToZats(1000n, priceUnits('729.6')), 1_370_614n);
  assert.equal(zatsToCents(5_000_000n, priceUnits('725')), 3625n);
  assert.equal(centsText(3625n), '$36.25');
  assert.equal(centsText(0n, { positive: true }), 'under $0.01');
  assert.equal(priceText(priceUnits('729.6')), '$729.60');
  assert.equal(priceMoved(priceUnits('725'), priceUnits('732.25')), false); // exactly 1%
  assert.equal(priceMoved(priceUnits('725'), priceUnits('732.26')), true);
  assert.equal(priceMoved(priceUnits('725'), priceUnits('717.74')), true);
});

test('one-tap /r: how a send is paid from the kept balance (covered, settling, short, none)', () => {
  const plan = (spendable, pending = 0n) => keptPlan({ spendable, pending, want: 1_010_000n, feeChange: 3000n, feeNoChange: 2000n });
  assert.deepEqual(plan(5_000_000n), { kind: 'covered', keptZats: 1_010_000n, gapZats: 0n, changeZats: 3_987_000n });
  // Enough for the card but not a change output too: the card takes the whole note less the smaller fee (no dust change).
  assert.deepEqual(plan(1_012_500n), { kind: 'covered', keptZats: 1_010_500n, gapZats: 0n, changeZats: null });
  assert.deepEqual(plan(0n, 5_000_000n), { kind: 'settling', keptZats: 0n, gapZats: 1_010_000n, changeZats: null });
  assert.deepEqual(plan(500_000n), { kind: 'short', keptZats: 498_000n, gapZats: 512_000n, changeZats: null });
  assert.deepEqual(plan(0n), { kind: 'none', keptZats: 0n, gapZats: 1_010_000n, changeZats: null });
  assert.deepEqual(plan(1500n), { kind: 'none', keptZats: 0n, gapZats: 1_010_000n, changeZats: null }); // dust below the fee
  assert.match(settlingText(9), /^Your balance is settling, about 4 min\. New money needs 10 blocks/);
});

test('one-tap /r: kept cards scanned together count as one balance', () => {
  const a = { spendableZats: 1_008_000, pendingZats: 0, blocksToWait: 0, tip: 9 };
  assert.deepEqual(joinSummaries([a, { spendableZats: 0, pendingZats: 5, blocksToWait: 7, tip: 9 }, a]), { spendableZats: 2_016_000n, pendingZats: 5n, blocksToWait: 7, tip: 9 });
  assert.deepEqual(joinSummaries([a]), { spendableZats: 1_008_000n, pendingZats: 0n, blocksToWait: 0, tip: 9 });
});

test('one-tap /r: step-up past the sender\'s $50 a day, the reply intent, the top-up watch', () => {
  assert.equal(stepUpNeeded({ todayCents: 0n, thisCents: 1000n }), false);
  assert.equal(stepUpNeeded({ todayCents: 4500n, thisCents: 600n }), true);
  assert.equal(stepUpNeeded({ todayCents: 0n, thisCents: null }), true); // no price: unknown value asks
  assert.equal(stepUpMatches('@Bob', { h: 'bob', to: '5678' }), true);
  assert.equal(stepUpMatches('bobby', { h: 'bob', to: '5678' }), false);
  assert.equal(stepUpMatches('#5678', { h: null, to: '5678' }), true);
  assert.equal(stepUpMatches('5679', { h: null, to: '5678' }), false);
  assert.equal(composeReplyIntent('@bob hi https://z.example/d/abc', '1867'), 'https://x.com/intent/tweet?in_reply_to=1867&text=%40bob%20hi%20https%3A%2F%2Fz.example%2Fd%2Fabc');
  assert.deepEqual(topUpState({ network: 'testnet', balanceZats: 0, spendableZats: 0 }).state, 'waiting');
  assert.deepEqual(topUpState({ network: 'testnet', balanceZats: 5, spendableZats: 0, blocksToWait: 3 }).state, 'seen');
  assert.deepEqual(topUpState({ network: 'testnet', balanceZats: 5, spendableZats: 5 }), { state: 'funded', text: '0.00000005 testnet ZEC is in your balance.', done: true });
  assert.equal(addressRequest('utest1abc'), 'zcash:utest1abc');
  assert.throws(() => addressRequest('utest1abc?amount=1'));
});
