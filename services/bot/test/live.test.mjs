// Going-live pieces: OAuth refresh with rotation, the one-time authorize helper, start-up refusals, dry run, live check.
// All against a fake fetch: nothing here talks to X.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RefreshingAuth, readTokenFile } from '../src/auth.js';
import { buildAuthorizeUrl, completeAuthorization, newPkce } from '../src/authorize.js';
import { createBot } from '../src/bot.js';
import { loadConfig } from '../src/config.js';
import { FIRST_MENTION_CHECKLIST, liveCheck } from '../src/livecheck.js';
import { FileState, MemoryState } from '../src/state.js';
import { DryRunXClient, RealXClient } from '../src/xclient.js';

const BOT = '100';
const withDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-live-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Fake X: token endpoint rotates refresh tokens (each usable once); API routes check the bearer token. */
function fakeX({ mentions = [], meId = BOT, meName = 'zecdrop' } = {}) {
  const x = { calls: [], refreshCount: 0, valid: new Set(['access-0']), live: new Set(['refresh-0']), posted: [] };
  x.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    x.calls.push({ method, path: u.pathname, url: u });
    if (u.pathname === '/2/oauth2/token') {
      const b = new URLSearchParams(init.body);
      if (b.get('grant_type') === 'refresh_token') {
        if (!x.live.has(b.get('refresh_token'))) return Response.json({ error: 'invalid_request' }, { status: 400 });
        x.live.delete(b.get('refresh_token')); // single use
        const n = ++x.refreshCount;
        x.valid.add(`access-${n}`);
        x.live.add(`refresh-${n}`);
        return Response.json({ token_type: 'bearer', expires_in: 7200, access_token: `access-${n}`, refresh_token: `refresh-${n}`, scope: 'tweet.read tweet.write users.read offline.access' });
      }
      if (b.get('grant_type') === 'authorization_code') {
        if (b.get('code') !== 'good-code' || !b.get('code_verifier')) return Response.json({}, { status: 400 });
        x.valid.add('access-a');
        return Response.json({ expires_in: 7200, access_token: 'access-a', refresh_token: 'refresh-a', scope: x.grantScope ?? 'tweet.read tweet.write users.read offline.access' });
      }
    }
    const auth = init.headers?.authorization || '';
    if (!x.valid.has(auth.replace('Bearer ', ''))) return Response.json({ title: 'Unauthorized' }, { status: 401 });
    if (u.pathname === '/2/users/me') return Response.json({ data: { id: meId, username: meName } });
    if (u.pathname === `/2/users/${BOT}/mentions`) {
      return Response.json({ data: mentions, includes: { users: [{ id: '200' }] }, meta: { newest_id: mentions[0]?.id, result_count: mentions.length } }, { headers: { 'x-rate-limit-remaining': '299' } });
    }
    if (u.pathname === '/2/usage/tweets') return Response.json({ title: 'Forbidden' }, { status: 403 });
    if (u.pathname === '/2/tweets' && method === 'POST') {
      x.posted.push(JSON.parse(init.body));
      return Response.json({ data: { id: '9' } }, { status: 201 });
    }
    return Response.json({}, { status: 404 });
  };
  return x;
}

test('refresh: stale token refreshed, rotated refresh token persisted 0600 before use, old one never reused, nothing logged', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'secrets', 'x-tokens.json');
    let t = 1_000_000;
    const x = fakeX({ mentions: [{ id: '501', text: '@zecdrop 0.05', author_id: '200', in_reply_to_user_id: '201' }] });
    mkdirSync(join(dir, 'secrets'));
    writeFileSync(path, JSON.stringify({ access_token: 'access-0', refresh_token: 'refresh-0', expires_at: t + 7_200_000, user_id: BOT }));
    const auth = new RefreshingAuth({ path, clientId: 'cid', fetch: x.fetch, now: () => t });
    assert.equal(await auth.token(), 'access-0', 'fresh: no refresh');
    t += 7_200_000 - 4 * 60_000; // inside the 5-minute margin
    const [a, b] = await Promise.all([auth.token(), auth.token()]);
    assert.equal(a, 'access-1');
    assert.equal(b, 'access-1');
    assert.equal(x.refreshCount, 1, 'one refresh for concurrent callers');
    const saved = readTokenFile(path);
    assert.equal(saved.refresh_token, 'refresh-1');
    assert.equal(saved.user_id, BOT, 'extra fields kept');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    // A 401 (token revoked early): one refresh with the NEW refresh token, then the call is retried.
    x.valid.delete('access-1');
    const logs = [];
    const client = new RealXClient({ auth, botUserId: BOT, fetch: x.fetch });
    const state = new FileState(join(dir, 'state.json'));
    state.sinceId = '500';
    const bot = createBot({ client, botUserId: BOT, botHandle: 'zecdrop', host: 'zec.example', state, log: (e) => logs.push(e) });
    const r = await bot.pollOnce();
    assert.equal(r[0].action, 'replied');
    assert.equal(x.refreshCount, 2);
    assert.equal(readTokenFile(path).refresh_token, 'refresh-2');
    // No token text anywhere the bot writes or shows.
    const everything = JSON.stringify(logs) + readFileSync(join(dir, 'state.json'), 'utf8') + JSON.stringify(x.posted) + JSON.stringify(auth) + JSON.stringify(client);
    for (const s of ['access-', 'refresh-']) assert.ok(!everything.includes(s), s);
  });
});

test('refresh failure reports only the status; a missing tokens file refuses to construct', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'x-tokens.json');
    writeFileSync(path, JSON.stringify({ access_token: 'old', refresh_token: 'spent-secret-refresh', expires_at: 0 }));
    const x = fakeX();
    const auth = new RefreshingAuth({ path, clientId: 'cid', fetch: x.fetch });
    const err = await auth.token().catch((e) => e);
    assert.match(err.message, /^oauth token: HTTP 400: /);
    assert.ok(!err.message.includes('spent-secret-refresh'));
    assert.throws(() => new RefreshingAuth({ path: join(dir, 'none.json'), clientId: 'cid' }), /run bin\/authorize\.mjs/);
    assert.throws(() => new RefreshingAuth({ path, clientId: '' }), /BOT_X_CLIENT_ID/);
  });
});

test('confidential client: refresh sends HTTP Basic and client_id', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 't.json');
    writeFileSync(path, JSON.stringify({ refresh_token: 'refresh-0', expires_at: 0 }));
    const x = fakeX();
    let seen;
    const fetch = (url, init) => ((seen = init), x.fetch(url, init));
    await new RefreshingAuth({ path, clientId: 'cid', clientSecret: 'sec', fetch }).token();
    assert.equal(seen.headers.authorization, 'Basic ' + Buffer.from('cid:sec').toString('base64'));
    assert.equal(new URLSearchParams(seen.body).get('client_id'), 'cid');
  });
});

test('authorize helper: PKCE S256 URL with offline.access; writes tokens for the bot account only', async () => {
  await withDir(async (dir) => {
    const { verifier, challenge, state } = newPkce();
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    const url = new URL(buildAuthorizeUrl({ clientId: 'cid', redirectUri: 'http://127.0.0.1:8977/callback', state, challenge }));
    assert.equal(url.origin + url.pathname, 'https://x.com/i/oauth2/authorize');
    assert.equal(url.searchParams.get('scope'), 'tweet.read tweet.write users.read offline.access');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const base = { expectState: state, verifier, redirectUri: 'http://127.0.0.1:8977/callback', clientId: 'cid', botHandle: 'zecdrop' };
    const cb = (q) => `http://127.0.0.1:8977/callback?${q}`;

    const path = join(dir, 'x-tokens.json');
    await assert.rejects(completeAuthorization({ ...base, callbackUrl: cb(`state=other&code=good-code`), tokensPath: path, fetch: fakeX().fetch }), /state does not match/);
    await assert.rejects(completeAuthorization({ ...base, callbackUrl: cb(`state=${state}&error=access_denied`), tokensPath: path, fetch: fakeX().fetch }), /refused/);
    await assert.rejects(completeAuthorization({ ...base, callbackUrl: cb(`state=${state}&code=good-code`), tokensPath: path, fetch: fakeX({ meName: 'ryan' }).fetch }), /signed in as @ryan, not @zecdrop/);
    const noOffline = fakeX();
    noOffline.grantScope = 'tweet.read tweet.write users.read';
    await assert.rejects(completeAuthorization({ ...base, callbackUrl: cb(`state=${state}&code=good-code`), tokensPath: path, fetch: noOffline.fetch }), /offline\.access/);
    assert.equal(readTokenFile(path), null, 'nothing written on any failure');

    const me = await completeAuthorization({ ...base, callbackUrl: cb(`state=${state}&code=good-code`), tokensPath: path, fetch: fakeX().fetch, now: () => 0 });
    assert.deepEqual(me, { id: BOT, username: 'zecdrop' });
    const saved = readTokenFile(path);
    assert.equal(saved.refresh_token, 'refresh-a');
    assert.equal(saved.expires_at, 7_200_000);
    assert.equal(saved.user_id, BOT);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });
});

test('config: mock needs nothing; dry and real refuse to start without every key; prices and interval from env', async () => {
  await withDir(async (dir) => {
    const m = loadConfig({});
    assert.equal(m.mode, 'mock');
    assert.equal(m.host, 'zecdrop.ships.sh');
    assert.equal(m.pollMs, 15_000);
    assert.equal(m.limits.replyCostMicroUsd, 10_000);
    assert.equal(m.limits.mentionReadCostMicroUsd, 5_000);
    for (const mode of ['real', 'dry']) {
      assert.throws(() => loadConfig({ X_MODE: mode }), new RegExp(`X_MODE=${mode} refuses to start without: X_BOT_USER_ID.*BOT_X_CLIENT_ID.*BOT_X_TOKENS_PATH.*BOT_STATE_PATH`));
    }
    const tokens = join(dir, 'x-tokens.json');
    const env = { X_MODE: 'real', X_BOT_USER_ID: BOT, BOT_X_CLIENT_ID: 'cid', BOT_X_TOKENS_PATH: tokens, BOT_STATE_PATH: join(dir, 's.json') };
    assert.throws(() => loadConfig(env), /a refresh token in BOT_X_TOKENS_PATH/);
    writeFileSync(tokens, 'not json');
    assert.throws(() => loadConfig(env), /a refresh token in BOT_X_TOKENS_PATH/);
    writeFileSync(tokens, JSON.stringify({ refresh_token: 'r', user_id: '999' }));
    assert.throws(() => loadConfig(env), /tokens file is for account 999/);
    writeFileSync(tokens, JSON.stringify({ refresh_token: 'r', user_id: BOT }));
    const c = loadConfig({ ...env, X_BOT_OWNS_APP: '1', BOT_REPLY_COST_USD: '0.20', POLL_INTERVAL_MS: '30000' });
    assert.equal(c.mode, 'real');
    assert.equal(c.limits.mentionReadCostMicroUsd, 1_000);
    assert.equal(c.limits.replyCostMicroUsd, 200_000);
    assert.equal(c.pollMs, 30_000);
    assert.throws(() => loadConfig({ X_MODE: 'live' }), /mock, dry or real/);
    assert.throws(() => loadConfig({ BOT_REPLY_COST_USD: '1e-2' }), /USD amount/);
    assert.throws(() => loadConfig({ SEND_HOST: 'evil.example/x?' }), /bad send host/);
    // The refusal message never carries the tokens file's content.
    writeFileSync(tokens, '{"refresh_token": ""}');
    const err = (() => { try { loadConfig(env); } catch (e) { return e; } })();
    assert.ok(!err.message.includes('{'));
  });
});

test('dry run: real reads, prints the reply, never POSTs /2/tweets', async () => {
  const x = fakeX({ mentions: [{ id: '601', text: '@zecdrop send @bob 0.02', author_id: '200', in_reply_to_user_id: '201', entities: { mentions: [{ username: 'bob', id: '42' }] } }] });
  const printed = [];
  const client = new DryRunXClient(new RealXClient({ auth: { token: async () => 'access-0', invalidate: async () => {} }, botUserId: BOT, fetch: x.fetch }), { print: (e) => printed.push(e) });
  const bot = createBot({ client, botUserId: BOT, botHandle: 'zecdrop', host: 'zecdrop.ships.sh', state: new MemoryState({ sinceId: '600' }) });
  const r = await bot.pollOnce();
  assert.equal(r[0].action, 'replied');
  assert.ok(!x.calls.some((c) => c.method === 'POST'));
  assert.equal(x.posted.length, 0);
  assert.equal(printed[0].event, 'dry_run_would_reply');
  assert.ok(printed[0].text.endsWith('https://zecdrop.ships.sh/s#to=42&a=0.02&from=200'));
  assert.ok(x.calls.some((c) => c.path === `/2/users/${BOT}/mentions`));
});

test('live check: reads users/me, one mention page, usage; posts nothing; prints billed fields, never post text', async () => {
  const x = fakeX({ mentions: [{ id: '701', text: '@zecdrop secret words 0.01', author_id: '200', display_text_range: [0, 26], entities: { mentions: [{ username: 'zecdrop', id: BOT }] } }] });
  const out = [];
  const client = new RealXClient({ auth: { token: async () => 'access-0', invalidate: async () => {} }, botUserId: BOT, fetch: x.fetch });
  const r = await liveCheck({ client, botUserId: BOT, botHandle: 'zecdrop', print: (o) => out.push(o) });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.deepEqual(x.calls.map((c) => `${c.method} ${c.path}`), ['GET /2/users/me', `GET /2/users/${BOT}/mentions`, 'GET /2/usage/tweets']);
  assert.equal(x.calls[1].url.searchParams.get('max_results'), '5');
  assert.equal(x.calls[1].url.searchParams.get('since_id'), null);
  assert.deepEqual(r.mentions.billed, { posts_returned: 1, included_users: 1, included_other: [] });
  assert.equal(r.mentions.rate_limit.remaining, '299');
  assert.deepEqual(r.mentions.posts[0].mention_entities, [{ username: 'zecdrop', has_id: true }]);
  assert.equal(r.usage.status, 403);
  assert.ok(!JSON.stringify(out).includes('secret words'));
  // Wrong account behind the token: reported, exit code path is r.ok === false.
  const wrong = await liveCheck({ client: new RealXClient({ auth: { token: async () => 'access-0', invalidate: async () => {} }, botUserId: BOT, fetch: fakeX({ meName: 'someone' }).fetch }), botUserId: BOT, botHandle: 'zecdrop', print: () => {} });
  assert.equal(wrong.ok, false);
  assert.match(wrong.problems[0], /@someone/);
  assert.ok(FIRST_MENTION_CHECKLIST.length >= 4 && FIRST_MENTION_CHECKLIST.length <= 6);
});

test('token file cannot be written: the bot keeps working, says so every time, and saves as soon as it can', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'x-tokens.json');
    let t = 1_000_000;
    writeFileSync(path, JSON.stringify({ access_token: 'access-0', refresh_token: 'refresh-0', expires_at: t, user_id: BOT }));
    const x = fakeX();
    const logs = [];
    let failWrites = 2;
    const write = (p, tokens) => {
      if (failWrites-- > 0) throw Object.assign(new Error(`EACCES: permission denied, open '${p}.tmp'`), { code: 'EACCES' });
      writeFileSync(p, JSON.stringify(tokens));
    };
    const auth = new RefreshingAuth({ path, clientId: 'cid', fetch: x.fetch, now: () => t, write, log: (e) => logs.push(e) });
    assert.equal(await auth.token(), 'access-1', 'the refresh itself succeeds; a failed save does not fail the call');
    assert.equal(readTokenFile(path).refresh_token, 'refresh-0', 'not saved yet');
    assert.equal(logs.at(-1).event, 'tokens_not_saved');
    assert.equal(await auth.token(), 'access-1');
    assert.equal(logs.filter((e) => e.event === 'tokens_not_saved').length, 2, 'retried and reported again');
    assert.equal(await auth.token(), 'access-1');
    assert.equal(readTokenFile(path).refresh_token, 'refresh-1', 'saved on the next try that works');
    assert.equal(logs.at(-1).event, 'tokens_saved');
    assert.equal(x.refreshCount, 1);
    assert.ok(!JSON.stringify(logs).includes('access-') && !JSON.stringify(logs).includes('refresh-'), 'no token text in logs');
  });
});

test('refresh token spent by another process (live check, authorize --force): the service picks up the newer file', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'x-tokens.json');
    let t = 1_000_000;
    writeFileSync(path, JSON.stringify({ access_token: 'access-0', refresh_token: 'refresh-0', expires_at: t + 7_200_000, user_id: BOT }));
    const x = fakeX();
    const service = new RefreshingAuth({ path, clientId: 'cid', fetch: x.fetch, now: () => t });
    const liveCheck = new RefreshingAuth({ path, clientId: 'cid', fetch: x.fetch, now: () => t });
    await liveCheck.invalidate();
    assert.equal(await liveCheck.token(), 'access-1', 'the live check rotated refresh-0 -> refresh-1 and saved it');
    await service.invalidate(); // e.g. after a 401
    assert.equal(await service.token(), 'access-1', 'service: refresh-0 is spent, so it reads the file and uses its fresh access token');
    t += 7_200_000; // both expired: the service refreshes with the token it took from the file
    assert.equal(await service.token(), 'access-2');
    assert.equal(readTokenFile(path).refresh_token, 'refresh-2');
  });
});

test('refresh token dead and no newer one on disk: a fatal error that stops the loop (the process exits, Docker restarts it)', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'x-tokens.json');
    writeFileSync(path, JSON.stringify({ access_token: 'old', refresh_token: 'spent-secret-refresh', expires_at: 0 }));
    const x = fakeX();
    const auth = new RefreshingAuth({ path, clientId: 'cid', fetch: x.fetch });
    const err = await auth.token().catch((e) => e);
    assert.equal(err.fatal, true);
    assert.match(err.message, /authorize\.mjs/);
    assert.ok(!err.message.includes('spent-secret-refresh'));
    // A server error is not fatal: the loop just tries again next poll.
    const flaky = new RefreshingAuth({ path, clientId: 'cid', fetch: async () => new Response('', { status: 503 }) });
    const e503 = await flaky.token().catch((e) => e);
    assert.notEqual(e503.fatal, true);
    // runLoop: a fatal error ends the loop (rejects) after logging it once.
    const client = new RealXClient({ auth, botUserId: BOT, fetch: x.fetch });
    const logs = [];
    const bot = createBot({ client, botUserId: BOT, botHandle: 'zecdrop', host: 'zec.example', state: new MemoryState({ sinceId: '1' }), log: (e) => logs.push(e) });
    const loopErr = await bot.runLoop({ intervalMs: 10 }).catch((e) => e);
    assert.equal(loopErr.fatal, true);
    assert.deepEqual(logs.map((e) => e.event), ['fatal']);
  });
});

test('dry run keeps its own state file, so its test mentions and counters never reach real mode', async () => {
  await withDir(async (dir) => {
    const tokens = join(dir, 'x-tokens.json');
    writeFileSync(tokens, JSON.stringify({ refresh_token: 'r', user_id: BOT }));
    const env = { X_BOT_USER_ID: BOT, BOT_X_CLIENT_ID: 'cid', BOT_X_TOKENS_PATH: tokens, BOT_STATE_PATH: '/data/bot-state.json' };
    assert.equal(loadConfig({ ...env, X_MODE: 'real' }).statePath, '/data/bot-state.json');
    assert.equal(loadConfig({ ...env, X_MODE: 'dry' }).statePath, '/data/bot-state.dry.json');
    assert.equal(loadConfig({ ...env, X_MODE: 'dry', BOT_STATE_PATH: '/data/state' }).statePath, '/data/state.dry');
  });
});
