import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { attestationMessage } from '../src/attestation.js';
import { HttpError, clientIp, isLoopbackAddress } from '../src/http.js';
import { PendingStore } from '../src/oauth.js';
import { computeIdentity, isXId } from '../src/identity.js';
import { STATE_COOKIE, createAttestor } from '../src/server.js';
import { mockWhoAmI } from '../src/x-identity.js';

const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
const G1 = bls12_381.G1.Point;
const G2 = bls12_381.G2.Point;

async function start(opts) {
  const sk = ed25519.utils.randomSecretKey();
  const a = createAttestor({ signingKey: sk, now: () => T0, ...opts });
  const server = a.server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { a, sk, server, base, close: () => server.close() };
}

async function post(base, body, headers = {}) {
  const r = await fetch(`${base}/attest`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}

const appPk = bytesToHex(randomBytes(32)); // X25519 app key: network r
const salt = bytesToHex(randomBytes(16));
/** NEAR CKD app key for networks t / m: a·G1 (48 B) || a·G2 (96 B), as packages/seal ckdAppKey makes it. */
const ckdKeyHex = (a, b = a) => bytesToHex(G1.BASE.multiply(a).toBytes(true)) + bytesToHex(G2.BASE.multiply(b).toBytes(true));
const ckdPk = ckdKeyHex(bls12_381.fields.Fr.create(BigInt('0x' + bytesToHex(randomBytes(32)))) || 1n);

test('mock mode: attest signs identity || app_pk || expiry with the published key', async (t) => {
  const s = await start({ mode: 'mock' });
  t.after(s.close);
  const { status, json } = await post(s.base, { x_access_token: 'mock:1234', x_id: '1234', salt, network: 'r', app_pk: appPk });
  assert.equal(status, 200);
  const expectHash = createHash('sha256').update('1234').update(Buffer.from(salt, 'hex')).digest('hex');
  assert.equal(json.identity, `zcard:v1:r:x:${expectHash}`);
  assert.equal(json.expiry, T0 / 1000 + 300);
  const pub = hexToBytes((await (await fetch(`${s.base}/pubkey`)).json()).pubkey);
  const msg = attestationMessage(json.identity, hexToBytes(appPk), json.expiry, 'mock');
  assert.ok(ed25519.verify(hexToBytes(json.attestation), msg, pub));
  assert.equal(msg.length, 21 + 77 + 32 + 8);
  assert.equal(Buffer.from(msg.subarray(0, 21)).toString('latin1'), 'zcard-attest-v1:mock\0', 'domain tag names the mode');
  // the same signature is worthless as a real-mode attestation or in the old untagged layout
  assert.ok(!ed25519.verify(hexToBytes(json.attestation), attestationMessage(json.identity, hexToBytes(appPk), json.expiry, 'real'), pub));
  assert.ok(!ed25519.verify(hexToBytes(json.attestation), msg.subarray(21), pub));
  assert.throws(() => attestationMessage(json.identity, hexToBytes(appPk), json.expiry), /mode/);
});

test('mismatched id: token for #999 cannot attest x_id 1234', async (t) => {
  const s = await start({ mode: 'mock' });
  t.after(s.close);
  const r = await post(s.base, { x_access_token: 'mock:999', x_id: '1234', salt, network: 'r', app_pk: appPk });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'x_id_mismatch');
  assert.equal(r.json.attestation, undefined);
});

test('mock mode rejects non-mock tokens and malformed input', async (t) => {
  const s = await start({ mode: 'mock' });
  t.after(s.close);
  const good = { x_access_token: 'mock:1234', x_id: '1234', salt, network: 'r', app_pk: appPk };
  assert.equal((await post(s.base, { ...good, x_access_token: 'real-looking-token' })).status, 401);
  assert.equal((await post(s.base, { ...good, x_access_token: 'mock:01234' })).status, 401);
  for (const bad of [
    { ...good, x_id: '01234' },
    { ...good, x_id: 1234 },
    { ...good, salt: salt.slice(2) },
    { ...good, network: 'mainnet' },
    { ...good, app_pk: 'nothex' },
  ]) {
    assert.equal((await post(s.base, bad)).status, 400, JSON.stringify(bad));
  }
});

function fakeX({ meId = '1234', meStatus = 200 } = {}) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const u = new URL(url);
    if (u.pathname === '/2/users/me') {
      if (init.headers?.authorization !== 'Bearer good-token-abc') return new Response('{}', { status: 401 });
      return new Response(JSON.stringify({ data: { id: meId, username: 'alice', name: 'A' } }), { status: meStatus });
    }
    if (u.pathname === '/2/oauth2/token') {
      const p = new URLSearchParams(String(init.body));
      if (p.get('code') !== 'the-code' || !p.get('code_verifier')) return new Response('{}', { status: 400 });
      return new Response(JSON.stringify({ access_token: 'good-token-abc', token_type: 'bearer' }), { status: 200 });
    }
    if (u.pathname === '/2/oauth2/revoke') return new Response('{"revoked":true}', { status: 200 });
    return new Response('{}', { status: 404 });
  };
  f.calls = calls;
  return f;
}

test('real mode: POST /attest is 403 for every token (even a valid one) and never calls X', async (t) => {
  const fetch = fakeX();
  const s = await start({ mode: 'real', fetch, xApiBase: 'https://api.x.com' });
  t.after(s.close);
  for (const tok of ['good-token-abc', 'bad-token-xyz', 'mock:1234']) {
    const r = await post(s.base, { x_access_token: tok, x_id: '1234', salt, network: 'm', app_pk: appPk });
    assert.equal(r.status, 403, tok);
    assert.equal(r.json.error, 'attest_disabled_in_real_mode');
    assert.equal(r.json.attestation, undefined);
  }
  assert.equal(fetch.calls.length, 0, 'a bearer token from the caller is never even looked up');
  assert.equal((await (await globalThis.fetch(`${s.base}/pubkey`)).json()).mode, 'real');
});

test('rate limit per X id', async (t) => {
  const s = await start({ mode: 'mock', perXId: { limit: 2, windowMs: 60_000 } });
  t.after(s.close);
  const b = { x_access_token: 'mock:77', x_id: '77', salt, network: 'r', app_pk: appPk };
  assert.equal((await post(s.base, b)).status, 200);
  assert.equal((await post(s.base, b)).status, 200);
  assert.deepEqual(await post(s.base, b), { status: 429, json: { error: 'xid_rate_limited' } });
});

test('OAuth: over the per-X-id hour the callback returns #error=xid_rate_limited (not the per-IP code)', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH, perXId: { limit: 1, windowMs: 3_600_000 } });
  t.after(s.close);
  for (const want of [null, 'xid_rate_limited']) {
    const { state, cookie } = await oauthStart(s, { return_to: 'https://zec.example/c', app_pk: ckdPk, network: 't', salts: salt });
    const frag = new URLSearchParams(new URL((await callback(s, `code=the-code&state=${state}`, cookie)).headers.get('location')).hash.slice(1));
    assert.equal(frag.get('error'), want);
  }
});

const OAUTH = { clientId: 'cid', redirectUri: 'https://att.example/oauth/callback', returnOrigins: ['https://zec.example'] };

/** GET /oauth/start; returns the X authorize URL, the state and the Set-Cookie header. */
async function oauthStart(s, params) {
  const res = await globalThis.fetch(`${s.base}/oauth/start?` + new URLSearchParams(params), { redirect: 'manual' });
  assert.equal(res.status, 302);
  const auth = new URL(res.headers.get('location'));
  const setCookie = res.headers.get('set-cookie');
  return { auth, state: auth.searchParams.get('state'), setCookie, cookie: setCookie.split(';')[0] };
}
const callback = (s, query, cookie) =>
  globalThis.fetch(`${s.base}/oauth/callback?${query}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });

test('OAuth 2.0 PKCE: start redirects with S256 challenge; callback exchanges, attests both salts, revokes, never leaks the token', async (t) => {
  const fetch = fakeX({ meId: '1234' });
  const s = await start({ mode: 'real', fetch, oauth: OAUTH });
  t.after(s.close);
  const salt2 = bytesToHex(randomBytes(16));
  const { auth, state, cookie } = await oauthStart(s, { return_to: 'https://zec.example/c#v=1&r=SECRET', app_pk: ckdPk, network: 't', salts: `${salt},${salt2}` });
  assert.equal(auth.origin + auth.pathname, 'https://x.com/i/oauth2/authorize');
  assert.equal(auth.searchParams.get('response_type'), 'code');
  assert.equal(auth.searchParams.get('client_id'), 'cid');
  assert.equal(auth.searchParams.get('scope'), 'users.read tweet.read');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(auth.searchParams.get('redirect_uri'), OAUTH.redirectUri);

  const cb = await callback(s, `code=the-code&state=${state}`, cookie);
  assert.equal(cb.status, 302);
  assert.match(cb.headers.get('set-cookie'), new RegExp(`^${STATE_COOKIE}=; Max-Age=0;`), 'state cookie is cleared');
  const loc = new URL(cb.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, 'https://zec.example/c', 'return_to fragment (card) is dropped');
  const frag = new URLSearchParams(loc.hash.slice(1));
  assert.equal(frag.get('x_id'), '1234');
  assert.equal(frag.get('i0'), computeIdentity('1234', hexToBytes(salt), 't'));
  assert.equal(frag.get('i1'), computeIdentity('1234', hexToBytes(salt2), 't'));
  const pub = hexToBytes(s.a.pubkey);
  for (const i of ['0', '1']) {
    const args = [frag.get('i' + i), hexToBytes(ckdPk), Number(frag.get('expiry'))];
    assert.ok(ed25519.verify(hexToBytes(frag.get('a' + i)), attestationMessage(...args, 'real'), pub), 'real-mode tag');
    assert.ok(!ed25519.verify(hexToBytes(frag.get('a' + i)), attestationMessage(...args, 'mock'), pub));
  }
  assert.ok(!cb.headers.get('location').includes('good-token-abc'), 'access token never reaches the browser');

  // the token used for /2/users/me is the one our own code exchange returned
  const me = fetch.calls.find((c) => c.url.endsWith('/2/users/me'));
  assert.equal(me.init.headers.authorization, 'Bearer good-token-abc');
  // PKCE verifier matches the challenge sent to X
  const tokenCall = fetch.calls.find((c) => c.url.endsWith('/2/oauth2/token'));
  const verifier = new URLSearchParams(String(tokenCall.init.body)).get('code_verifier');
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), auth.searchParams.get('code_challenge'));
  assert.ok(fetch.calls.some((c) => c.url.endsWith('/2/oauth2/revoke')));

  // state is single-use: a replay attests nothing and goes back to the claim page as an expired sign-in
  const again = await callback(s, `code=the-code&state=${state}`, cookie);
  assert.equal(again.status, 302);
  assert.equal(again.headers.get('location'), 'https://zec.example/c#error=signin_expired');
});

test('OAuth state is bound to the starting browser: HttpOnly/SameSite=Lax/Secure cookie with H(state), required at callback', async (t) => {
  const fetch = fakeX({ meId: '1234' });
  const s = await start({ mode: 'real', fetch, oauth: OAUTH });
  t.after(s.close);
  const q = { return_to: 'https://zec.example/c', app_pk: ckdPk, network: 't', salts: salt };
  const victim = await oauthStart(s, q);
  const attrs = victim.setCookie.split(';').map((x) => x.trim());
  assert.equal(attrs[0], `${STATE_COOKIE}=${createHash('sha256').update(victim.state).digest('base64url')}`, 'value is H(state), not state');
  for (const a of ['HttpOnly', 'SameSite=Lax', 'Secure', 'Path=/', 'Max-Age=600']) assert.ok(attrs.includes(a), a);
  assert.match(attrs[0], /^__Host-zcard_oauth_state=/, 'a sibling subdomain cannot plant a __Host- cookie');

  // Login CSRF: an attacker starts a sign-in, gets X's code for HIS account, and sends the victim the callback URL.
  const attacker = await oauthStart(s, q);
  // A known state without its cookie goes back to the card page with a readable error, never with an attestation.
  const errOf = (r) => new URLSearchParams(new URL(r.headers.get('location')).hash.slice(1));
  const noCookie = await callback(s, `code=the-code&state=${attacker.state}`);
  assert.equal(noCookie.status, 302);
  assert.equal(errOf(noCookie).get('error'), 'state_not_bound_to_browser');
  assert.equal(errOf(noCookie).get('x_id'), null);
  const wrongCookie = await callback(s, `code=the-code&state=${attacker.state}`, victim.cookie);
  assert.equal(wrongCookie.status, 302);
  assert.equal(errOf(wrongCookie).get('error'), 'state_not_bound_to_browser');
  // An unknown state goes to the pages' own claim page (fixed by config, not by the request) as an expired sign-in.
  const unknown = await callback(s, 'code=the-code&state=unknown-state');
  assert.equal(unknown.status, 302);
  assert.equal(unknown.headers.get('location'), 'https://zec.example/c#error=signin_expired');
  // A callback with no state at all is still a bare 400.
  assert.equal((await callback(s, 'code=the-code')).status, 400);
  assert.equal(fetch.calls.length, 0, 'no code exchange without the cookie');

  // Neither failure consumed a pending entry: the real owners still finish.
  const ok = await callback(s, `code=the-code&state=${victim.state}`, `other=1; ${victim.cookie}`);
  assert.equal(ok.status, 302);
  assert.equal(new URLSearchParams(new URL(ok.headers.get('location')).hash.slice(1)).get('x_id'), '1234');
  assert.equal((await callback(s, `code=the-code&state=${attacker.state}`, attacker.cookie)).status, 302);
});

test('OAuth state cookie drops Secure only when the callback is on loopback', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: { ...OAUTH, redirectUri: 'http://127.0.0.1:8787/api/attestor/oauth/callback' } });
  t.after(s.close);
  const { setCookie } = await oauthStart(s, { return_to: 'https://zec.example/c', app_pk: ckdPk, network: 't', salts: salt });
  const attrs = setCookie.split(';').map((x) => x.trim());
  assert.ok(!attrs.includes('Secure'));
  for (const a of ['HttpOnly', 'SameSite=Lax', 'Path=/api/attestor/oauth/callback']) assert.ok(attrs.includes(a), a);
});

test('OAuth: return_to outside the allowlist is refused; X denial returns an error fragment', async (t) => {
  const fetch = fakeX();
  const s = await start({ mode: 'real', fetch, oauth: OAUTH });
  t.after(s.close);
  const q = (rt) => `${s.base}/oauth/start?` + new URLSearchParams({ return_to: rt, app_pk: ckdPk, network: 't', salts: salt });
  assert.equal((await globalThis.fetch(q('https://evil.example/c'), { redirect: 'manual' })).status, 400);
  assert.equal((await globalThis.fetch(q('https://zec.example.evil.com/c'), { redirect: 'manual' })).status, 400);
  const { state, cookie } = await oauthStart(s, { return_to: 'https://zec.example/c', app_pk: ckdPk, network: 't', salts: salt });
  const denied = await callback(s, `error=access_denied&state=${state}`, cookie);
  assert.equal(new URL(denied.headers.get('location')).hash, '#error=x_denied');
});

test('OAuth: an X-side error (server_error, temporarily_unavailable) or a callback with no code is x_error, not "refused"', async (t) => {
  const fetch = fakeX();
  const s = await start({ mode: 'real', fetch, oauth: OAUTH });
  t.after(s.close);
  for (const q of ['error=server_error', 'error=temporarily_unavailable', 'error=invalid_request', '']) {
    const { state, cookie } = await oauthStart(s, { return_to: 'https://zec.example/c', app_pk: ckdPk, network: 't', salts: salt });
    const r = await callback(s, `${q}${q ? '&' : ''}state=${state}`, cookie);
    assert.equal(r.status, 302, q);
    assert.equal(r.headers.get('location'), 'https://zec.example/c#error=x_error', q);
  }
  assert.equal(fetch.calls.length, 0, 'no code exchange');
});

test('OAuth: a sign-in slower than 10 minutes, or one the attestor forgot in a restart, returns to the claim page as signin_expired', async (t) => {
  let clock = T0;
  const fetch = fakeX({ meId: '1234' });
  const s = await start({ mode: 'real', fetch, oauth: OAUTH, now: () => clock });
  t.after(s.close);
  const q = { return_to: 'https://zec.example/c', app_pk: ckdPk, network: 't', salts: salt };
  // Cookie still sent (a browser that kept it), entry past its 10 minutes.
  const slow = await oauthStart(s, q);
  clock += 601_000;
  const late = await callback(s, `code=the-code&state=${slow.state}`, slow.cookie);
  assert.equal(late.status, 302);
  assert.equal(late.headers.get('location'), 'https://zec.example/c#error=signin_expired');
  assert.match(late.headers.get('set-cookie'), new RegExp(`^${STATE_COOKIE}=; Max-Age=0;`), 'the stale state cookie is cleared');
  // Cookie gone too (its Max-Age is the same 10 minutes): the same readable return, not a bare 400.
  const slow2 = await oauthStart(s, q);
  clock += 601_000;
  const late2 = await callback(s, `code=the-code&state=${slow2.state}`);
  assert.equal(late2.headers.get('location'), 'https://zec.example/c#error=signin_expired');
  // A restarted attestor (a new instance with the same config) does not know the state.
  const before = await oauthStart(s, q);
  const restarted = await start({ mode: 'real', fetch, oauth: OAUTH, now: () => clock });
  t.after(restarted.close);
  const after = await callback(restarted, `code=the-code&state=${before.state}`, before.cookie);
  assert.equal(after.status, 302);
  assert.equal(after.headers.get('location'), 'https://zec.example/c#error=signin_expired');
  assert.equal(fetch.calls.length, 0, 'no code exchange, no attestation');
});

test('OAuth start: failures after return_to is checked go back to the page as #error=<code> with no state cookie; a bad return_to stays a JSON 400', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH, perIp: { limit: 1, windowMs: 60_000 } });
  t.after(s.close);
  const q = (extra) => `${s.base}/oauth/start?` + new URLSearchParams({ return_to: 'https://zec.example/c', app_pk: ckdPk, network: 't', salts: salt, ...extra });
  assert.equal((await globalThis.fetch(q(), { redirect: 'manual' })).status, 302); // uses the one request this minute
  const limited = await globalThis.fetch(q(), { redirect: 'manual' });
  assert.equal(limited.status, 302);
  assert.equal(limited.headers.get('location'), 'https://zec.example/c#error=rate_limited');
  assert.equal(limited.headers.get('set-cookie'), null);
  assert.equal(limited.headers.get('cache-control'), 'no-store');
  // Never an open redirect: a foreign return_to is refused as JSON even with the limiter spent.
  const evil = await globalThis.fetch(q({ return_to: 'https://evil.example/c' }), { redirect: 'manual' });
  assert.equal(evil.status, 400);
  assert.equal((await evil.json()).error, 'return_to_not_allowed');

  const s2 = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH });
  t.after(s2.close);
  const bad = await globalThis.fetch(`${s2.base}/oauth/start?` + new URLSearchParams({ return_to: 'https://zec.example/c', app_pk: ckdPk, network: 'x', salts: salt }), { redirect: 'manual' });
  assert.equal(bad.headers.get('location'), 'https://zec.example/c#error=bad_network');
  assert.equal(bad.headers.get('set-cookie'), null);
});

test('OAuth: the per-id limit spent at the callback returns #error=xid_rate_limited, with the session still set (X proved the id)', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX({ meId: '1234' }), oauth: OAUTH, perXId: { limit: 1, windowMs: 3_600_000 } });
  t.after(s.close);
  const q = { return_to: 'https://zec.example/c', app_pk: ckdPk, network: 't', salts: salt };
  const first = await oauthStart(s, q);
  const ok = await callback(s, `code=the-code&state=${first.state}`, first.cookie);
  assert.equal(new URLSearchParams(new URL(ok.headers.get('location')).hash.slice(1)).get('x_id'), '1234');
  const second = await oauthStart(s, q);
  const limited = await callback(s, `code=the-code&state=${second.state}`, second.cookie);
  assert.equal(limited.status, 302);
  const frag = new URLSearchParams(new URL(limited.headers.get('location')).hash.slice(1));
  assert.equal(frag.get('error'), 'xid_rate_limited'); // its own code: the hour, not the per-IP minute
  for (const k of ['x_id', 'i0', 'a0']) assert.equal(frag.get(k), null, k);
  assert.ok(limited.headers.getSetCookie().some((c) => /zecdrop_session=[^;]+; Max-Age=/.test(c)), 'session cookie set');
});

test('PendingStore: too many sign-ins in flight is a 503 busy (sent back to the page), not an internal error', () => {
  const p = new PendingStore({ max: 1, now: () => T0 });
  p.put({});
  assert.throws(() => p.put({}), (e) => e instanceof HttpError && e.status === 503 && e.code === 'busy');
});

test('PendingStore: a few addresses cannot fill it; an address at its bound loses its own oldest sign-in; expired ones go on every put', () => {
  let t = T0;
  const p = new PendingStore({ max: 100, perKey: 10, now: () => t });
  // The G2 flood: 5 addresses each starting sign-ins as fast as their limit allows.
  const first = p.put({ who: 'a' }, '198.51.100.1');
  for (let i = 0; i < 2400; i++) p.put({ who: 'flood' }, `198.51.100.${1 + (i % 5)}`);
  assert.equal(p.map.size, 50, '10 live per address, not 2,400');
  assert.equal(p.take(first), null, 'the flooding address lost its own oldest one');
  // Someone else still signs in, and finishes.
  const mine = p.put({ who: 'visitor' }, '203.0.113.7');
  assert.equal(p.take(mine).who, 'visitor');
  // Expired entries are dropped on the next put, not only when the store is full.
  t += 10 * 60 * 1000 + 1;
  p.put({}, '203.0.113.8');
  assert.equal(p.map.size, 1);
  assert.deepEqual([...p.byKey.keys()], ['203.0.113.8']);
});

test('G2: five addresses flooding /oauth/start cannot block anyone else\'s sign-in, nor push out one already started', async (t) => {
  // Five flooding addresses arrive through the trusted proxy (X-Forwarded-For), as on the box; the per-IP minute is
  // lifted so the flood is limited by nothing but the pending store (10,000 in all before the fix: 2,000 each fill it).
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH, trustedProxies: ['127.0.0.1'], perIp: { limit: 1_000_000, windowMs: 60_000 } });
  t.after(s.close);
  const startAs = (ip) => globalThis.fetch(`${s.base}/oauth/start?` + new URLSearchParams({ return_to: 'https://zec.example/k', signin: 'full' }), { redirect: 'manual', headers: { 'x-forwarded-for': ip } });
  const flood = async (n) => {
    for (let i = 0; i < n; i += 100) await Promise.all(Array.from({ length: 100 }, (_, j) => startAs(`198.51.100.${1 + ((i + j) % 5)}`)));
  };
  await flood(10_100);
  const res = await startAs('203.0.113.7');
  const auth = new URL(res.headers.get('location'));
  assert.equal(auth.origin, 'https://x.com', 'sent on to X, not back with #error=busy');
  await flood(100); // the flood goes on while the visitor is at X
  const cb = await callback(s, `code=the-code&state=${auth.searchParams.get('state')}`, res.headers.get('set-cookie').split(';')[0]);
  assert.equal(cb.headers.get('location'), 'https://zec.example/k#signed_in=1', 'the visitor\'s own sign-in finishes');
});

test('ATTESTOR_NETWORKS: a deployment signs only its own networks (the testnet box: t); others are 400 bad_network everywhere', async (t) => {
  assert.throws(() => createAttestor({ mode: 'mock', signingKey: ed25519.utils.randomSecretKey(), networks: [] }), /networks/);
  assert.throws(() => createAttestor({ mode: 'mock', signingKey: ed25519.utils.randomSecretKey(), networks: ['x'] }), /networks/);
  const s = await start({ mode: 'mock', networks: ['t'] });
  t.after(s.close);
  const body = { x_access_token: 'mock:1234', x_id: '1234', salt, app_pk: ckdPk };
  assert.equal((await post(s.base, { ...body, network: 't' })).status, 200);
  assert.deepEqual(await post(s.base, { ...body, network: 'm' }), { status: 400, json: { error: 'bad_network' } });
  assert.deepEqual(await post(s.base, { ...body, network: 'r', app_pk: appPk }), { status: 400, json: { error: 'bad_network' } });
  const o = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH, networks: ['t'] });
  t.after(o.close);
  const m = await globalThis.fetch(`${o.base}/oauth/start?` + new URLSearchParams({ return_to: 'https://zec.example/c', app_pk: ckdPk, network: 'm', salts: salt }), { redirect: 'manual' });
  assert.equal(m.headers.get('location'), 'https://zec.example/c#error=bad_network');
  assert.equal(m.headers.get('set-cookie'), null);
  // The server binary: default t,r (never m unless set), and a bad list stops the start.
  const bin = fileURLToPath(new URL('../bin/attestor.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [bin], { env: { PATH: process.env.PATH, ATTESTOR_MODE: 'mock', ATTESTOR_NETWORKS: 't,q' }, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /ATTESTOR_NETWORKS must be a comma list of m, t, r/);
});

test('OAuth: an X id of 2^64 or more from /2/users/me is refused', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX({ meId: '18446744073709551616' }), oauth: OAUTH });
  t.after(s.close);
  const { state, cookie } = await oauthStart(s, { return_to: 'https://zec.example/c', app_pk: ckdPk, network: 't', salts: salt });
  const cb = await callback(s, `code=the-code&state=${state}`, cookie);
  assert.equal(new URL(cb.headers.get('location')).hash, '#error=x_bad_response');
});

test('OAuth endpoints are 501 when no client id is configured', async (t) => {
  const s = await start({ mode: 'mock' });
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/oauth/start`, { redirect: 'manual' })).status, 501);
});

test('X id bound: below 2^64, matching packages/seal canonicalXId', async (t) => {
  assert.ok(isXId('18446744073709551615'));
  for (const bad of ['18446744073709551616', '99999999999999999999', '0', '01', '', 1234]) assert.ok(!isXId(bad), String(bad));
  assert.throws(() => computeIdentity('18446744073709551616', hexToBytes(salt), 't'));
  assert.equal(mockWhoAmI('mock:18446744073709551615'), '18446744073709551615');
  assert.throws(() => mockWhoAmI('mock:18446744073709551616'));
  const s = await start({ mode: 'mock' });
  t.after(s.close);
  const b = { x_access_token: 'mock:18446744073709551616', x_id: '18446744073709551616', salt, network: 'r', app_pk: appPk };
  assert.equal((await post(s.base, b)).status, 400);
  const max = '18446744073709551615';
  assert.equal((await post(s.base, { ...b, x_access_token: `mock:${max}`, x_id: max })).status, 200);
});

test('mock mode refuses a non-loopback bind; real mode may bind anywhere', async () => {
  const sk = ed25519.utils.randomSecretKey();
  const mock = createAttestor({ mode: 'mock', signingKey: sk }).server();
  const err = await new Promise((resolve) => {
    mock.on('error', resolve);
    mock.listen(0, '0.0.0.0');
  });
  assert.match(err.message, /non-loopback/);
  assert.equal(mock.listening, false);
  const real = createAttestor({ mode: 'real', signingKey: sk }).server();
  await new Promise((r) => real.listen(0, '0.0.0.0', r));
  assert.equal(real.listening, true);
  real.close();
  assert.throws(() => createAttestor({ signingKey: sk }), /mode/);
  for (const a of ['127.0.0.1', '127.5.6.7', '::1', '::ffff:127.0.0.1', 'localhost']) assert.ok(isLoopbackAddress(a), a);
  for (const a of ['0.0.0.0', '::', '10.0.0.1', '::ffff:10.0.0.1', '128.0.0.1', 'example.com']) assert.ok(!isLoopbackAddress(a), a);
});

test('bin: ATTESTOR_MODE must be explicit, and mock refuses a non-loopback ATTESTOR_HOST', () => {
  const bin = fileURLToPath(new URL('../bin/attestor.mjs', import.meta.url));
  const run = (extra) => {
    const env = { PATH: process.env.PATH, ATTESTOR_KEY_PATH: '/nonexistent/never-created.json', ...extra };
    return spawnSync(process.execPath, [bin], { env, encoding: 'utf8', timeout: 60_000 }); // generous: a loaded machine starts node slowly
  };
  const none = run({});
  assert.equal(none.status, 2);
  assert.match(none.stderr, /ATTESTOR_MODE must be set/);
  assert.equal(run({ ATTESTOR_MODE: 'Mock' }).status, 2);
  const pub = run({ ATTESTOR_MODE: 'mock', ATTESTOR_HOST: '0.0.0.0' });
  assert.equal(pub.status, 2);
  assert.match(pub.stderr, /loopback/);
  assert.equal(run({ ATTESTOR_MODE: 'real', TRUSTED_PROXY: 'not-an-ip' }).status, 2);
});

test('trusted proxy: X-Forwarded-For is used only when the socket peer is the configured proxy', async (t) => {
  const fakeReq = (peer, xff) => ({ socket: { remoteAddress: peer }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });
  assert.equal(clientIp(fakeReq('203.0.113.9', '1.2.3.4')), '203.0.113.9', 'no proxy configured: header ignored');
  assert.equal(clientIp(fakeReq('203.0.113.9', '1.2.3.4'), ['10.0.0.5']), '203.0.113.9', 'peer is not the proxy: header ignored');
  assert.equal(clientIp(fakeReq('::ffff:10.0.0.5', '6.6.6.6, 1.2.3.4'), ['10.0.0.5']), '1.2.3.4', 'rightmost hop = what the proxy saw');
  assert.equal(clientIp(fakeReq('10.0.0.5', 'garbage'), ['10.0.0.5']), '10.0.0.5', 'malformed header: fall back to peer');
  assert.equal(clientIp(fakeReq('10.0.0.5'), ['10.0.0.5']), '10.0.0.5');

  const b = { x_access_token: 'mock:5', x_id: '5', salt, network: 'r', app_pk: appPk };
  const perIp = { limit: 2, windowMs: 60_000 };
  // Untrusted: spoofed X-Forwarded-For values all count against the real peer (127.0.0.1).
  const plain = await start({ mode: 'mock', perIp });
  t.after(plain.close);
  assert.equal((await post(plain.base, b, { 'x-forwarded-for': '1.1.1.1' })).status, 200);
  assert.equal((await post(plain.base, b, { 'x-forwarded-for': '2.2.2.2' })).status, 200);
  assert.equal((await post(plain.base, b, { 'x-forwarded-for': '3.3.3.3' })).status, 429);
  // Trusted (the test client connects from 127.0.0.1, standing in for the proxy): each forwarded client has its own bucket.
  const proxied = await start({ mode: 'mock', perIp, trustedProxies: ['127.0.0.1'] });
  t.after(proxied.close);
  for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) assert.equal((await post(proxied.base, b, { 'x-forwarded-for': ip })).status, 200, ip);
  assert.equal((await post(proxied.base, b, { 'x-forwarded-for': '1.1.1.1' })).status, 200);
  assert.equal((await post(proxied.base, b, { 'x-forwarded-for': '1.1.1.1' })).status, 429);
  assert.throws(() => createAttestor({ mode: 'mock', signingKey: ed25519.utils.randomSecretKey(), trustedProxies: ['proxy.local'] }));
});
