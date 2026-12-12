// BACKLOG B2: the attestor's first-party session for returning recipients (src/session.js, server.js /session*).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { attestationMessage } from '../src/attestation.js';
import { computeIdentity } from '../src/identity.js';
import { createAttestor } from '../src/server.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SESSION_TTL_SEC, SessionCutoffs, mintSession, readSession, sessionKeyFrom } from '../src/session.js';

const T0 = Date.UTC(2026, 11, 11, 12, 0, 0);
const G1 = bls12_381.G1.Point;
const G2 = bls12_381.G2.Point;
const a = bls12_381.fields.Fr.create(BigInt('0x' + bytesToHex(randomBytes(32)))) || 1n;
const ckdPk = bytesToHex(G1.BASE.multiply(a).toBytes(true)) + bytesToHex(G2.BASE.multiply(a).toBytes(true));
const salt = bytesToHex(randomBytes(16));
const salt2 = bytesToHex(randomBytes(16));
const PAGE = 'https://zec.example';
const OAUTH = { clientId: 'cid', redirectUri: 'https://zec.example/api/attestor/oauth/callback', returnOrigins: [PAGE] };

function fakeX(meId = '1234', username = 'alice') {
  return async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/2/users/me') return new Response(JSON.stringify({ data: { id: meId, username } }), { status: 200 });
    if (u.pathname === '/2/oauth2/token') return new Response(JSON.stringify({ access_token: 'good-token-abc' }), { status: 200 });
    if (u.pathname === '/2/oauth2/revoke') return new Response('{}', { status: 200 });
    return new Response('{}', { status: 404 });
  };
}

async function start(opts) {
  const clock = { t: T0 };
  const sk = opts.signingKey ?? ed25519.utils.randomSecretKey();
  const att = createAttestor({ signingKey: sk, now: () => clock.t, ...opts });
  const server = att.server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { att, sk, clock, base, close: () => server.close() };
}

/** Full OAuth sign-in against the fake X; returns the session cookie (name=value) and its Set-Cookie line. */
async function signIn(s, page = PAGE) {
  const st = await fetch(`${s.base}/oauth/start?` + new URLSearchParams({ return_to: `${page}/c`, app_pk: ckdPk, network: 't', salts: salt }), { redirect: 'manual' });
  const state = new URL(st.headers.get('location')).searchParams.get('state');
  const stateCookie = st.headers.get('set-cookie').split(';')[0];
  const cb = await fetch(`${s.base}/oauth/callback?code=the-code&state=${state}`, { redirect: 'manual', headers: { cookie: stateCookie } });
  assert.equal(cb.status, 302);
  const line = cb.headers.getSetCookie().find((c) => /zecdrop_session=/.test(c));
  assert.ok(line, 'callback sets the session cookie');
  return { line, cookie: line.split(';')[0], cb };
}

const sessionPost = (s, path, body, headers = {}) =>
  fetch(`${s.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: PAGE, ...headers }, body: JSON.stringify(body) });

test('sign-in sets a __Host- session cookie: HttpOnly, Secure, SameSite=Strict, Path=/, 30 days, no Domain', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH });
  t.after(s.close);
  const { line, cb } = await signIn(s);
  const attrs = line.split(';').map((x) => x.trim());
  assert.match(attrs[0], /^__Host-zecdrop_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  for (const x of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', `Max-Age=${SESSION_TTL_SEC}`]) assert.ok(attrs.includes(x), x);
  assert.ok(!attrs.some((x) => /^domain=/i.test(x)), 'host-only');
  assert.ok(cb.headers.getSetCookie().some((c) => /^__Host-zcard_oauth_state=; Max-Age=0/.test(c)), 'state cookie still cleared');
  assert.equal(SESSION_TTL_SEC, 30 * 24 * 3600);
});

test('returning visitor: /session names the account, /session/attest signs both salts with no trip to X', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX('1234', 'alice'), oauth: OAUTH });
  t.after(s.close);
  const { cookie } = await signIn(s);
  const st = await sessionPost(s, '/session', {}, { cookie });
  assert.equal(st.status, 200);
  assert.equal(st.headers.get('access-control-allow-origin'), null, 'no CORS headers on session routes');
  assert.deepEqual(await st.json(), { signed_in: true, x_id: '1234', handle: 'alice', expires: T0 / 1000 + SESSION_TTL_SEC });

  const r = await sessionPost(s, '/session/attest', { network: 't', salts: [salt, salt2], app_pk: ckdPk }, { cookie });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.x_id, '1234');
  assert.equal(j.expiry, T0 / 1000 + 300);
  assert.equal(j.attestations.length, 2);
  const pub = hexToBytes(s.att.pubkey);
  [salt, salt2].forEach((sl, i) => {
    const { identity, attestation } = j.attestations[i];
    assert.equal(identity, computeIdentity('1234', hexToBytes(sl), 't'));
    assert.ok(ed25519.verify(hexToBytes(attestation), attestationMessage(identity, hexToBytes(ckdPk), j.expiry, 'real'), pub));
  });
});

test('session routes refuse other origins, cross-site fetches, and requests with no Origin', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH });
  t.after(s.close);
  const { cookie } = await signIn(s);
  const body = { network: 't', salts: [salt], app_pk: ckdPk };
  for (const [why, headers] of [
    ['sibling subdomain', { origin: 'https://evil.example', cookie }],
    ['opaque origin', { origin: 'null', cookie }],
    ['cross-site fetch metadata', { cookie, 'sec-fetch-site': 'same-site' }],
  ]) {
    for (const path of ['/session', '/session/attest', '/session/end']) {
      const r = await sessionPost(s, path, body, headers);
      assert.equal(r.status, 403, `${why} ${path}`);
      assert.equal((await r.json()).error, 'origin_not_allowed');
    }
  }
  const noOrigin = await fetch(`${s.base}/session/attest`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  assert.equal(noOrigin.status, 403);
  // a same-origin fetch from the page passes
  assert.equal((await sessionPost(s, '/session/attest', body, { cookie, 'sec-fetch-site': 'same-origin' })).status, 200);
  // a form post (no JSON) is refused before anything is signed
  const form = await fetch(`${s.base}/session/attest`, { method: 'POST', headers: { 'content-type': 'text/plain', origin: PAGE, cookie }, body: '{}' });
  assert.equal(form.status, 415);
});

test('forged, expired, foreign-key and missing session cookies attest nothing', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH });
  t.after(s.close);
  const { cookie } = await signIn(s);
  const [name, value] = cookie.split('=');
  const [payload, mac] = value.split('.');
  const p = JSON.parse(Buffer.from(payload, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...p, x: '9999' })).toString('base64url');
  const other = mintSession(sessionKeyFrom(ed25519.utils.randomSecretKey()), { xId: '1234', nowMs: T0 });
  const body = { network: 't', salts: [salt], app_pk: ckdPk };
  for (const [why, c] of [
    ['no cookie', ''],
    ['payload edited to another id', `${name}=${forged}.${mac}`],
    ['made with another attestor key', `${name}=${other}`],
    ['garbage', `${name}=abc`],
    ['two dots', `${name}=${payload}.${mac}.x`],
    ['wrong cookie name', `zecdrop_session=${value}`],
  ]) {
    const r = await sessionPost(s, '/session/attest', body, c ? { cookie: c } : {});
    assert.equal(r.status, 401, why);
    assert.equal((await r.json()).error, 'no_session');
    assert.deepEqual(await (await sessionPost(s, '/session', {}, c ? { cookie: c } : {})).json(), { signed_in: false }, why);
  }
  s.clock.t = T0 + (SESSION_TTL_SEC - 1) * 1000;
  assert.equal((await sessionPost(s, '/session/attest', body, { cookie })).status, 200, 'valid until the end');
  s.clock.t = T0 + SESSION_TTL_SEC * 1000;
  assert.equal((await sessionPost(s, '/session/attest', body, { cookie })).status, 401, 'expired');
});

test('the session is checked like a sign-in: bad network, salts and app keys refused; per-id rate limit applies', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH, perXId: { limit: 2, windowMs: 60_000 } });
  t.after(s.close);
  const { cookie } = await signIn(s); // the callback used 1 of the 2
  for (const bad of [
    { network: 'x', salts: [salt], app_pk: ckdPk },
    { network: 't', salts: [], app_pk: ckdPk },
    { network: 't', salts: [salt, salt, salt], app_pk: ckdPk },
    { network: 't', salts: salt, app_pk: ckdPk },
    { network: 't', salts: [salt.slice(2)], app_pk: ckdPk },
    { network: 't', salts: [salt], app_pk: bytesToHex(randomBytes(144)) },
    { network: 'r', salts: [salt], app_pk: ckdPk },
  ]) assert.equal((await sessionPost(s, '/session/attest', bad, { cookie })).status, 400, JSON.stringify(bad).slice(0, 80));
  const ok = { network: 't', salts: [salt], app_pk: ckdPk };
  assert.equal((await sessionPost(s, '/session/attest', ok, { cookie })).status, 200);
  const over = await sessionPost(s, '/session/attest', ok, { cookie });
  assert.equal(over.status, 429);
  assert.equal((await over.json()).error, 'xid_rate_limited', 'the per-account hour, told apart from the per-IP minute');
});

test('per-id budget: reading the session costs nothing; each attestation costs one (a card with a reclaim copy, two salts, costs two); a refused request costs nothing', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH, perXId: { limit: 4, windowMs: 60_000 } });
  t.after(s.close);
  const { cookie } = await signIn(s); // 1 of 4: the X sign-in itself attests the first card (one salt)
  for (let i = 0; i < 10; i++) {
    const r = await sessionPost(s, '/session', {}, { cookie });
    assert.equal((await r.json()).signed_in, true);
  }
  // Each salt is an identity the relayer sends its own claim for (G2 review): two salts are two units.
  const two = { network: 't', salts: [salt, salt2], app_pk: ckdPk };
  assert.equal((await sessionPost(s, '/session/attest', two, { cookie })).status, 200); // 3 of 4
  const over = await sessionPost(s, '/session/attest', two, { cookie }); // would be 5 of 4
  assert.equal(over.status, 429);
  assert.equal((await over.json()).error, 'xid_rate_limited');
  // The refused request was not charged: one salt still fits.
  assert.equal((await sessionPost(s, '/session/attest', { ...two, salts: [salt] }, { cookie })).status, 200); // 4 of 4
  assert.equal((await sessionPost(s, '/session/attest', { ...two, salts: [salt] }, { cookie })).status, 429);
  // Over the budget the session itself is untouched: the visitor is still signed in, just told to wait.
  assert.equal((await (await sessionPost(s, '/session', {}, { cookie })).json()).signed_in, true);
});

test('per-id day: its own code (xid_daily_limited), at the callback too, and it opens again after 24 hours', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH, perXIdDay: { limit: 3, windowMs: 24 * 3_600_000 } });
  t.after(s.close);
  const { cookie } = await signIn(s); // 1 of 3
  const two = { network: 't', salts: [salt, salt2], app_pk: ckdPk };
  assert.equal((await sessionPost(s, '/session/attest', two, { cookie })).status, 200); // 3 of 3
  const over = await sessionPost(s, '/session/attest', two, { cookie });
  assert.equal(over.status, 429);
  assert.equal((await over.json()).error, 'xid_daily_limited', 'the account\'s day, told apart from its hour');
  const again = await signIn(s); // X proved the id (the session is set), but no attestation today
  assert.equal(new URLSearchParams(new URL(again.cb.headers.get('location')).hash.slice(1)).get('error'), 'xid_daily_limited');
  s.clock.t += 24 * 3_600_000;
  assert.equal((await sessionPost(s, '/session/attest', two, { cookie })).status, 200);
});

test('G2: one X account cannot use up the relayer\'s day (300) by asking for fresh salts: at most 24 attestations a day at the defaults', async (t) => {
  // The attack: a 30-day session, /session/attest every few minutes with two random salts; each attestation is a new
  // identity, so the relayer's per-identity limit never applies and every one costs the site-wide day.
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH });
  t.after(s.close);
  const { cookie } = await signIn(s);
  let signed = 1;
  for (let i = 0; i < 24 * 6 - 1; i++) {
    s.clock.t += 10 * 60_000; // every 10 minutes, within the day the sign-in started
    const salts = [bytesToHex(randomBytes(16)), bytesToHex(randomBytes(16))];
    const r = await sessionPost(s, '/session/attest', { network: 't', salts, app_pk: ckdPk }, { cookie });
    if (r.status === 200) signed += (await r.json()).attestations.length;
    else assert.match((await r.json()).error, /^xid_(rate|daily)_limited$/);
  }
  assert.ok(signed <= 24, `${signed} attestations for one account in a day`);
  assert.ok(signed >= 23, 'an honest day still gets its share');
});

test('one NAT, a room of visitors (default limits): 60 people x 4 requests in a minute pass; the flood guard stops the 241st', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH }); // DEFAULTS.perIp: 240/min
  t.after(s.close);
  for (let i = 0; i < 240; i++) assert.equal((await sessionPost(s, '/session', {})).status, 200, `request ${i + 1}`);
  assert.equal((await sessionPost(s, '/session', {})).status, 429);
});

test('sign-out clears the cookie', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH });
  t.after(s.close);
  const { cookie } = await signIn(s);
  const r = await sessionPost(s, '/session/end', {}, { cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { signed_in: false });
  const attrs = r.headers.get('set-cookie').split(';').map((x) => x.trim());
  assert.equal(attrs[0], '__Host-zecdrop_session=');
  for (const x of ['Max-Age=0', 'Path=/', 'Secure', 'HttpOnly']) assert.ok(attrs.includes(x), x);
});

test('a failed X sign-in sets no session; a loopback callback uses a non-__Host- cookie without Secure', async (t) => {
  const s = await start({ mode: 'real', fetch: async () => new Response('{}', { status: 400 }), oauth: OAUTH });
  t.after(s.close);
  const st = await fetch(`${s.base}/oauth/start?` + new URLSearchParams({ return_to: `${PAGE}/c`, app_pk: ckdPk, network: 't', salts: salt }), { redirect: 'manual' });
  const state = new URL(st.headers.get('location')).searchParams.get('state');
  const cb = await fetch(`${s.base}/oauth/callback?code=the-code&state=${state}`, { redirect: 'manual', headers: { cookie: st.headers.get('set-cookie').split(';')[0] } });
  assert.match(cb.headers.get('location'), /error=token_exchange_failed/);
  assert.ok(!cb.headers.getSetCookie().some((c) => /zecdrop_session=/.test(c)));

  const l = await start({ mode: 'real', fetch: fakeX(), oauth: { ...OAUTH, redirectUri: 'http://127.0.0.1:1/api/attestor/oauth/callback', returnOrigins: ['http://127.0.0.1:1'] } });
  t.after(l.close);
  const { line } = await signIn(l, 'http://127.0.0.1:1');
  const attrs = line.split(';').map((x) => x.trim());
  assert.match(attrs[0], /^zecdrop_session=/);
  assert.ok(!attrs.includes('Secure'));
  assert.ok(attrs.includes('SameSite=Strict') && attrs.includes('HttpOnly'));
});

test('mock mode (loopback dev only): a mock sign-in sets the session; only loopback page origins may use it', async (t) => {
  const s = await start({ mode: 'mock' });
  t.after(s.close);
  const r = await fetch(`${s.base}/attest`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x_access_token: 'mock:77', x_id: '77', salt, network: 't', app_pk: ckdPk }),
  });
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^zecdrop_session=/);
  const body = { network: 't', salts: [salt], app_pk: ckdPk };
  const ok = await sessionPost(s, '/session/attest', body, { cookie, origin: 'http://127.0.0.1:18790' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).x_id, '77');
  assert.equal((await sessionPost(s, '/session/attest', body, { cookie, origin: 'http://localhost:3000' })).status, 200);
  assert.equal((await sessionPost(s, '/session/attest', body, { cookie, origin: 'https://zecdrop.ships.sh' })).status, 403);
});

test('readSession: unit edges (iat in the future, oversize, non-canonical id)', () => {
  const key = sessionKeyFrom(new Uint8Array(32).fill(7));
  const now = T0;
  assert.equal(readSession(key, mintSession(key, { xId: '42', nowMs: now }), now).xId, '42');
  assert.equal(readSession(key, mintSession(key, { xId: '42', nowMs: now + 3600_000 }), now), null, 'issued in the future');
  assert.equal(readSession(key, 'a'.repeat(600) + '.b', now), null);
  assert.throws(() => mintSession(key, { xId: '042', nowMs: now }));
  assert.equal(readSession(key, mintSession(key, { xId: '42', handle: 'a b<script>', nowMs: now }), now).handle, '', 'odd handles dropped');
  const v = mintSession(key, { xId: '42', nowMs: now });
  assert.equal(readSession(key, v, now + 1, () => now), null, 'issued at the cutoff: dead');
  assert.equal(readSession(key, v, now + 1, () => now - 1).xId, '42', 'issued after the cutoff: alive');
});

test('sign-out ends every session of that id, on every browser (a copied cookie dies too); other ids are untouched', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX('1234'), oauth: OAUTH });
  t.after(s.close);
  const phone = (await signIn(s)).cookie;
  s.clock.t += 1000;
  const laptop = (await signIn(s)).cookie;
  const body = { network: 't', salts: [salt], app_pk: ckdPk };
  assert.equal((await sessionPost(s, '/session/attest', body, { cookie: phone })).status, 200);
  assert.equal((await sessionPost(s, '/session/end', {}, { cookie: laptop })).status, 200);
  for (const c of [phone, laptop]) {
    assert.equal((await sessionPost(s, '/session/attest', body, { cookie: c })).status, 401, 'ended everywhere');
    assert.deepEqual(await (await sessionPost(s, '/session', {}, { cookie: c })).json(), { signed_in: false });
  }
  s.clock.t += 1; // a new sign-in after the sign-out works again
  const fresh = (await signIn(s)).cookie;
  assert.equal((await sessionPost(s, '/session/attest', body, { cookie: fresh })).status, 200);
  // sign-out with no live session changes nothing and still clears the cookie
  const r = await sessionPost(s, '/session/end', {}, {});
  assert.match(r.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await sessionPost(s, '/session/attest', body, { cookie: fresh })).status, 200);
});

test('sign-out cutoffs survive a restart (file next to the key), and old entries are pruned', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zecdrop-cutoffs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'session-cutoffs.json');
  const sk = ed25519.utils.randomSecretKey();
  const clock = { t: T0 };
  const a = await start({ mode: 'real', fetch: fakeX('1234'), oauth: OAUTH, signingKey: sk, sessionCutoffs: new SessionCutoffs({ path, now: () => clock.t }) });
  a.clock.t = T0;
  const { cookie } = await signIn(a);
  // make the attestor's clock and the store's clock move together
  a.clock.t = clock.t = T0 + 5000;
  assert.equal((await sessionPost(a, '/session/end', {}, { cookie })).status, 200);
  a.close();
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { cutoffs: { 1234: T0 + 5000 } });
  const b = await start({ mode: 'real', fetch: fakeX('1234'), oauth: OAUTH, signingKey: sk, sessionCutoffs: new SessionCutoffs({ path, now: () => clock.t }) });
  t.after(b.close);
  b.clock.t = T0 + 6000;
  assert.equal((await sessionPost(b, '/session/attest', { network: 't', salts: [salt], app_pk: ckdPk }, { cookie })).status, 401, 'still ended after restart');
  // an entry older than the session lifetime is dropped at the next write
  const store = new SessionCutoffs({ path, now: () => clock.t });
  clock.t = T0 + 5000 + SESSION_TTL_SEC * 1000 + 1;
  store.bump('77');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, 'utf8')).cutoffs), ['77']);
});

test('a planted, un-prefixed state cookie (as a sibling subdomain could set) does not finish a sign-in', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX('666', 'attacker'), oauth: OAUTH });
  t.after(s.close);
  const st = await fetch(`${s.base}/oauth/start?` + new URLSearchParams({ return_to: `${PAGE}/c`, app_pk: ckdPk, network: 't', salts: salt }), { redirect: 'manual' });
  const state = new URL(st.headers.get('location')).searchParams.get('state');
  const value = st.headers.get('set-cookie').split(';')[0].split('=')[1];
  const cb = await fetch(`${s.base}/oauth/callback?code=the-code&state=${state}`, { redirect: 'manual', headers: { cookie: `zcard_oauth_state=${value}` } });
  assert.match(cb.headers.get('location'), /error=state_not_bound_to_browser/);
  assert.ok(!cb.headers.getSetCookie().some((c) => /zecdrop_session=/.test(c)), 'no session planted');
});

test('G2: sessions made under the v1 session key (cookies the light-wallet route forwarded to a third party) are refused', async (t) => {
  const sk = ed25519.utils.randomSecretKey();
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH, signingKey: sk });
  t.after(s.close);
  const v1Key = sha256(new Uint8Array([...Buffer.from('zecdrop-session-key-v1\0'), ...sk]));
  const old = `__Host-zecdrop_session=${mintSession(v1Key, { xId: '1234', handle: 'alice', nowMs: T0 })}`;
  assert.deepEqual(await (await sessionPost(s, '/session', {}, { cookie: old })).json(), { signed_in: false });
  assert.equal((await sessionPost(s, '/session/attest', { network: 't', salts: [salt], app_pk: ckdPk }, { cookie: old })).status, 401);
  // A sign-in now gives a session that works.
  const { cookie } = await signIn(s);
  assert.equal((await (await sessionPost(s, '/session', {}, { cookie })).json()).signed_in, true);
});
