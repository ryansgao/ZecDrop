// BACKLOG B4: the smoke's notice for the day a production X iOS app claims /i/oauth2/authorize.
//   node --test tests/testnet/*.test.mjs
// Fixture: x.com's real apple-app-site-association, saved 2026-12-12 (only the internal dogfood build claims authorize).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkXAppOAuth,
  productionAppsClaiming,
  UNCHECKED_STREAK_NOTICE,
  uncheckedStreak,
  xAppNotices,
} from './x-app-oauth.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const REAL = readFileSync(path.join(here, 'fixtures/x-aasa-2026-12-12.json'), 'utf8');
const TWEETIE = '8248RGMF2D.com.atebits.Tweetie2';
const fresh = () => JSON.parse(REAL);
const detailOf = (aasa, id) => aasa.applinks.details.find((d) => (d.appIDs || [d.appID]).includes(id));
// The real file with one component put first in an app's rules (first match decides).
function withFirst(id, component) {
  const a = fresh();
  detailOf(a, id).components.unshift(component);
  return a;
}

test('real file of 2026-12-12: no production app claims authorize (dogfood does, and is ignored)', () => {
  assert.deepEqual(productionAppsClaiming(fresh()), []);
});

test('real dogfood rules, given to a production app id, claim authorize', () => {
  const a = fresh();
  const dog = a.applinks.details.find((d) => d.appIDs.some((i) => i.includes('dogfood')));
  dog.appIDs = [TWEETIE];
  assert.deepEqual(productionAppsClaiming(a), [TWEETIE]);
});

test('with the entry: production apps listing /i/oauth2/authorize are reported', () => {
  assert.deepEqual(productionAppsClaiming(withFirst(TWEETIE, { '/': '/i/oauth2/authorize' })), [TWEETIE]);
  const id = 'N66CZ3Y3BX.com.twitter.twttr';
  assert.deepEqual(productionAppsClaiming(withFirst(id, { '/': '/i/oauth2/*' })), [id]);
});

test('an exclude, or an entry after the existing exclude, keeps authorize in the browser', () => {
  assert.deepEqual(productionAppsClaiming(withFirst(TWEETIE, { '/': '/i/oauth2/authorize', exclude: true })), []);
  const a = fresh();
  detailOf(a, TWEETIE).components.push({ '/': '/i/oauth2/authorize' });
  assert.deepEqual(productionAppsClaiming(a), []);
});

test('query conditions are matched against the parameters our attestor sends', () => {
  const hit = { '/': '/i/oauth2/authorize', '?': { client_id: '?*', code_challenge_method: 'S256' } };
  assert.deepEqual(productionAppsClaiming(withFirst(TWEETIE, hit)), [TWEETIE]);
  const miss = { '/': '/i/oauth2/authorize', '?': { prompt: '*' } };
  assert.deepEqual(productionAppsClaiming(withFirst(TWEETIE, miss)), []);
});

test('legacy paths (no components): NOT excludes, first match decides', () => {
  const file = (paths) => ({ applinks: { details: [{ appID: TWEETIE, paths }] } });
  assert.deepEqual(productionAppsClaiming(file(['/i/oauth2/authorize'])), [TWEETIE]);
  assert.deepEqual(productionAppsClaiming(file(['NOT /i/oauth2/*', '/i/*'])), []);
});

test('fetch: failures and junk are "unchecked", never a throw', async () => {
  const stub = (impl) => ({ fetchImpl: async () => impl() });
  assert.equal((await checkXAppOAuth(stub(() => { throw new Error('getaddrinfo ENOTFOUND x.com'); }))).state, 'unchecked');
  assert.equal((await checkXAppOAuth(stub(() => new Response('no', { status: 503 })))).state, 'unchecked');
  assert.equal((await checkXAppOAuth(stub(() => new Response('<html>')))).state, 'unchecked');
  assert.equal((await checkXAppOAuth(stub(() => new Response('{}')))).state, 'unchecked');
  assert.deepEqual(await checkXAppOAuth(stub(() => new Response(REAL))), { state: 'clear', apps: [], detail: '' });
  const claimed = JSON.stringify(withFirst(TWEETIE, { '/': '/i/oauth2/authorize' }));
  assert.equal((await checkXAppOAuth(stub(() => new Response(claimed)))).state, 'claimed');
});

test('notices: a claim is a notice; unchecked only after a week in a row', () => {
  assert.equal(xAppNotices({ state: 'clear', apps: [] }).length, 0);
  const [n] = xAppNotices({ state: 'claimed', apps: [TWEETIE] });
  assert.equal(n.id, 'xapp-claimed');
  assert.match(n.text, /^X iOS app now claims \/i\/oauth2\/authorize.*Apps: 8248RGMF2D\.com\.atebits\.Tweetie2$/);
  const log = (states) => states.map((s) => JSON.stringify({ xapp: { state: s } })).join('\n') + '\n';
  const u = { state: 'unchecked', apps: [], detail: 'HTTP 503' };
  const before = UNCHECKED_STREAK_NOTICE - 1;
  assert.equal(xAppNotices(u, log(Array(before - 1).fill('unchecked'))).length, 0);
  const blind = xAppNotices(u, log(Array(before).fill('unchecked')));
  assert.equal(blind.length, 1);
  assert.equal(blind[0].id, 'xapp-blind'); // its own id: a reader never folds it into the claim notice
  assert.match(blind[0].text, /unreadable 7 runs in a row \(HTTP 503\)/);
  assert.equal(uncheckedStreak(log(['unchecked', 'clear', 'unchecked', 'unchecked'])), 2);
  assert.equal(uncheckedStreak(log([undefined, 'unchecked'])), 1); // runs from before B4 have no xapp: they end a streak
});

// The whole smoke, against a site that is not there (its checks fail, exit 3) and a local copy of x.com's file.
function serve(body, status = 200) {
  return new Promise((resolve) => {
    const s = http.createServer((_q, r) => r.writeHead(status, { 'content-type': 'application/json' }).end(body));
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}
// Async: the copy of x.com's file is served from this process, so a blocking spawn would starve it.
function smoke(aasaUrl, logFile) {
  const args = [path.join(here, 'smoke.mjs'), '--base', 'http://127.0.0.1:9', '--card-file', '/nonexistent/smoke-card.txt',
    '--attest-cmd', 'true', '--x-aasa-url', aasaUrl, '--log', logFile];
  return new Promise((resolve) => {
    execFile(process.execPath, args, { encoding: 'utf8', timeout: 120_000 }, (err, stdout) => {
      resolve({ code: err ? err.code : 0, out: JSON.parse(stdout.trim().split('\n').pop()) });
    });
  });
}

test('smoke summary carries notices separately from failures; an unreadable x.com file adds neither', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zd-b4-'));
  const claimed = await serve(JSON.stringify(withFirst(TWEETIE, { '/': '/i/oauth2/authorize' })));
  const broken = await serve('oops', 502);
  try {
    const a = await smoke(`http://127.0.0.1:${claimed.address().port}/aasa`, path.join(dir, 'a.log'));
    const b = await smoke(`http://127.0.0.1:${broken.address().port}/aasa`, path.join(dir, 'b.log'));
    assert.equal(a.code, 3);
    assert.equal(a.out.xapp, 'claimed');
    assert.deepEqual(a.out.notices.map((n) => n.id), ['xapp-claimed']);
    assert.equal(b.code, 3);
    assert.equal(b.out.xapp, 'unchecked');
    assert.deepEqual(b.out.notices, []);
    assert.deepEqual(a.out.failed, b.out.failed); // the x.com file never shows up as a failure of our site
    assert.ok(!a.out.failed.some((f) => /x\.com|aasa|app-site/i.test(f)));
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'b.log'), 'utf8')).xapp.state, 'unchecked');
  } finally {
    claimed.close();
    broken.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
