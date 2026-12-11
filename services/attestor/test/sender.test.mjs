// BACKLOG A2: the sender proof (src/sender.js, POST /session/sender) and the send page's sign-in without a card
// (GET /oauth/start?signin=1, POST /session/mock).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { createAttestor } from '../src/server.js';
import { senderProofMessage, signSenderProof } from '../src/sender.js';
import { SENDER_SESSION_TTL_SEC, mintSession, sessionKeyFrom } from '../src/session.js';

const T0 = Date.UTC(2026, 11, 11, 12, 0, 0);
const PAGE = 'https://zec.example';
const OAUTH = { clientId: 'cid', redirectUri: 'https://zec.example/api/attestor/oauth/callback', returnOrigins: [PAGE] };
const HASH = bytesToHex(sha256(utf8ToBytes('v=2&n=t&h=1&r=…')));
const VEC = JSON.parse(readFileSync(new URL('../../../packages/seal/test/vectors/sender-proof-v1.json', import.meta.url), 'utf8'));

function fakeX(meId = '1234', username = 'alice', calls = []) {
  return async (url) => {
    const u = new URL(url);
    calls.push(u.pathname);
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

/** The send page's sign-in: /oauth/start?signin=1 -> (fake) X -> callback. Returns the session cookie and the redirect. */
async function signInOnly(s) {
  const st = await fetch(`${s.base}/oauth/start?` + new URLSearchParams({ return_to: `${PAGE}/s`, signin: '1' }), { redirect: 'manual' });
  assert.equal(st.status, 302);
  const state = new URL(st.headers.get('location')).searchParams.get('state');
  const cb = await fetch(`${s.base}/oauth/callback?code=the-code&state=${state}`, { redirect: 'manual', headers: { cookie: st.headers.get('set-cookie').split(';')[0] } });
  assert.equal(cb.status, 302);
  const line = cb.headers.getSetCookie().find((c) => /zecdrop_session=/.test(c));
  return { cookie: line?.split(';')[0], line, location: cb.headers.get('location') };
}

const post = (s, path, body, headers = {}) =>
  fetch(`${s.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: PAGE, ...headers }, body: JSON.stringify(body) });

test('known-answer vector: the attestor signs the bytes packages/seal checks (independent Ed25519 agrees)', () => {
  const msg = senderProofMessage(VEC.xId, VEC.handle, VEC.iat, hexToBytes(VEC.digestHex), VEC.mode);
  assert.equal(bytesToHex(msg), VEC.messageHex);
  assert.equal(bytesToHex(ed25519.getPublicKey(hexToBytes(VEC.seedHex))), VEC.attestorPublicKeyHex);
  assert.equal(bytesToHex(signSenderProof(hexToBytes(VEC.seedHex), VEC.xId, VEC.handle, VEC.iat, hexToBytes(VEC.digestHex), VEC.mode)), VEC.signatureHex);
  assert.throws(() => senderProofMessage('1234', 'al-ice', 0, new Uint8Array(32), 'real'), /handle/);
  assert.throws(() => senderProofMessage('1234', 'alice', 0, new Uint8Array(32), 'other'), /mock or real/);
  assert.throws(() => senderProofMessage('1234', 'alice', 0, new Uint8Array(31), 'real'), /32 bytes/);
});

test('send-page sign-in (signin=1): X proves the id, a session is set, nothing is attested, the X token is revoked', async (t) => {
  const calls = [];
  const s = await start({ mode: 'real', fetch: fakeX('1234', 'alice', calls), oauth: OAUTH });
  t.after(s.close);
  const { cookie, line, location } = await signInOnly(s);
  assert.equal(location, `${PAGE}/s#signed_in=1`);
  assert.match(cookie, /^__Host-zecdrop_session=/);
  assert.ok(line.split(';').map((x) => x.trim()).includes(`Max-Age=${SENDER_SESSION_TTL_SEC}`), 'the cookie lasts an hour, not 30 days');
  assert.ok(calls.includes('/2/oauth2/revoke'));
  const st = await post(s, '/session', {}, { cookie });
  assert.deepEqual(await st.json(), { signed_in: true, x_id: '1234', handle: 'alice', expires: T0 / 1000 + 3600, sender_only: true });
  // card parameters with signin=1 are refused, and return_to must still be one of ours
  for (const extra of [{ app_pk: '00' }, { salts: '00' }, { network: 't' }]) {
    const r = await fetch(`${s.base}/oauth/start?` + new URLSearchParams({ return_to: `${PAGE}/s`, signin: '1', ...extra }), { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `${PAGE}/s#error=signin_takes_no_card`);
    assert.equal(r.headers.get('set-cookie'), null);
  }
  const evil = await fetch(`${s.base}/oauth/start?` + new URLSearchParams({ return_to: 'https://evil.example/s', signin: '1' }), { redirect: 'manual' });
  assert.equal(evil.status, 400);
});

test('the send page\'s sign-in can never open a card: /session/attest refuses it; it ends after an hour', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX('1234', 'alice'), oauth: OAUTH });
  t.after(s.close);
  const { cookie } = await signInOnly(s);
  const attest = await post(s, '/session/attest', { network: 't', salts: ['00'.repeat(16), '11'.repeat(16)], app_pk: '00' }, { cookie });
  assert.equal(attest.status, 401);
  assert.equal((await attest.json()).error, 'sender_only_session');
  assert.equal((await post(s, '/session/sender', { card_hash: HASH }, { cookie })).status, 200);
  // the kind is inside the MAC: dropping "sc" to turn it into a full session breaks the cookie
  const [payload, mac] = cookie.split('=')[1].split('.');
  const full = JSON.parse(Buffer.from(payload, 'base64url'));
  assert.equal(full.sc, 'sender');
  delete full.sc;
  const stripped = `__Host-zecdrop_session=${Buffer.from(JSON.stringify(full)).toString('base64url')}.${mac}`;
  assert.deepEqual(await (await post(s, '/session', {}, { cookie: stripped })).json(), { signed_in: false });
  assert.equal((await post(s, '/session/attest', { network: 't', salts: ['00'.repeat(16)], app_pk: '00' }, { cookie: stripped })).status, 401);
  // an unknown kind is refused, not read as a full session
  const odd = `__Host-zecdrop_session=${Buffer.from(JSON.stringify({ ...full, sc: 'admin' })).toString('base64url')}.${mac}`;
  assert.deepEqual(await (await post(s, '/session', {}, { cookie: odd })).json(), { signed_in: false });
  s.clock.t = T0 + SENDER_SESSION_TTL_SEC * 1000;
  assert.deepEqual(await (await post(s, '/session', {}, { cookie })).json(), { signed_in: false });
  assert.equal((await post(s, '/session/sender', { card_hash: HASH }, { cookie })).status, 401, 'an hour later');
});

test('a full session (the claim page\'s sign-in) still signs sender proofs on the send page', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX('1234', 'alice'), oauth: OAUTH });
  t.after(s.close);
  const full = `__Host-zecdrop_session=${mintSession(sessionKeyFrom(s.sk), { xId: '1234', handle: 'alice', nowMs: T0 })}`;
  assert.deepEqual(await (await post(s, '/session', {}, { cookie: full })).json(), { signed_in: true, x_id: '1234', handle: 'alice', expires: T0 / 1000 + 30 * 86400 });
  const r = await post(s, '/session/sender', { card_hash: HASH }, { cookie: full });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).handle, 'alice');
});

test('/session/sender signs the session id, handle and sign-in time over the page hash; no CORS', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX('1234', 'alice'), oauth: OAUTH });
  t.after(s.close);
  const { cookie } = await signInOnly(s);
  s.clock.t = T0 + 30 * 60e3; // the proof carries when X checked the handle, not when the card was made
  // id and handle in the body are ignored: only the session's are signed
  const r = await post(s, '/session/sender', { card_hash: HASH, x_id: '9999', handle: 'mallory' }, { cookie, 'sec-fetch-site': 'same-origin' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  const j = await r.json();
  assert.deepEqual(Object.keys(j).sort(), ['handle', 'iat', 'signature', 'x_id']);
  assert.equal(j.x_id, '1234');
  assert.equal(j.handle, 'alice');
  assert.equal(j.iat, T0 / 1000);
  const pub = hexToBytes(s.att.pubkey);
  const sig = hexToBytes(j.signature);
  assert.ok(ed25519.verify(sig, senderProofMessage('1234', 'alice', j.iat, hexToBytes(HASH), 'real'), pub, { zip215: false }));
  // not over another hash, another handle, another time, or the mock tag
  assert.ok(!ed25519.verify(sig, senderProofMessage('1234', 'alice', j.iat, sha256(utf8ToBytes('other')), 'real'), pub));
  assert.ok(!ed25519.verify(sig, senderProofMessage('1234', 'mallory', j.iat, hexToBytes(HASH), 'real'), pub));
  assert.ok(!ed25519.verify(sig, senderProofMessage('1234', 'alice', j.iat + 1, hexToBytes(HASH), 'real'), pub));
  assert.ok(!ed25519.verify(sig, senderProofMessage('1234', 'alice', j.iat, hexToBytes(HASH), 'mock'), pub));
});

test('/session/sender refuses other origins, cross-site fetches and requests with no Origin', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH });
  t.after(s.close);
  const { cookie } = await signInOnly(s);
  const cases = [
    ['no origin', { origin: '', cookie }],
    ['other site', { origin: 'https://evil.example', cookie }],
    ['sibling subdomain', { origin: 'https://x.zec.example', cookie }],
    ['opaque origin', { origin: 'null', cookie }],
    ['same-site fetch metadata', { cookie, 'sec-fetch-site': 'same-site' }],
    ['cross-site fetch metadata', { cookie, 'sec-fetch-site': 'cross-site' }],
  ];
  for (const [what, headers] of cases) {
    const h = { ...headers };
    if (h.origin === '') delete h.origin;
    const r = await fetch(`${s.base}/session/sender`, { method: 'POST', headers: { 'content-type': 'application/json', ...(what === 'no origin' ? {} : { origin: PAGE }), ...h }, body: JSON.stringify({ card_hash: HASH }) });
    assert.equal(r.status, 403, what);
    assert.equal((await r.json()).error, 'origin_not_allowed', what);
  }
});

test('/session/sender: no, forged, foreign-key or signed-out session -> 401; a session without a handle -> 409', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH });
  t.after(s.close);
  const status = async (cookie) => (await post(s, '/session/sender', { card_hash: HASH }, cookie ? { cookie } : {})).status;
  assert.equal(await status(null), 401);
  const forged = `__Host-zecdrop_session=${mintSession(sessionKeyFrom(randomBytes(32)), { xId: '1234', handle: 'alice', nowMs: T0 })}`;
  assert.equal(await status(forged), 401, 'session minted under another key');
  const { cookie } = await signInOnly(s);
  const [payload, mac] = cookie.split('=')[1].split('.');
  const edited = JSON.parse(Buffer.from(payload, 'base64url'));
  edited.u = 'mallory';
  assert.equal(await status(`__Host-zecdrop_session=${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${mac}`), 401, 'handle edited');
  const noHandle = `__Host-zecdrop_session=${mintSession(sessionKeyFrom(s.sk), { xId: '1234', handle: '', nowMs: T0 })}`;
  const r = await post(s, '/session/sender', { card_hash: HASH }, { cookie: noHandle });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'no_handle');
  assert.equal(await status(cookie), 200);
  s.clock.t += 1;
  assert.equal((await post(s, '/session/end', {}, { cookie })).status, 200);
  assert.equal(await status(cookie), 401, 'signed out');
});

test('/session/sender validates card_hash: 32 bytes of lowercase hex, JSON only', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH });
  t.after(s.close);
  const { cookie } = await signInOnly(s);
  for (const card_hash of [undefined, '', HASH.slice(2), HASH + '00', HASH.toUpperCase(), 'zz' + HASH.slice(2), 42, [HASH]]) {
    const r = await post(s, '/session/sender', { card_hash }, { cookie });
    assert.equal(r.status, 400, String(card_hash));
    assert.equal((await r.json()).error, 'bad_card_hash');
  }
  const form = await fetch(`${s.base}/session/sender`, { method: 'POST', headers: { 'content-type': 'text/plain', origin: PAGE, cookie }, body: JSON.stringify({ card_hash: HASH }) });
  assert.equal(form.status, 415);
});

test('mock mode: /session/mock signs in a sender with a handle (loopback pages only); proofs carry the mock tag', async (t) => {
  const s = await start({ mode: 'mock' });
  t.after(s.close);
  const LOCAL = 'http://127.0.0.1:18790';
  const r = await post(s, '/session/mock', { x_access_token: 'mock:5678', handle: 'bob' }, { origin: LOCAL });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { signed_in: true, x_id: '5678', handle: 'bob', expires: T0 / 1000 + 3600, sender_only: true });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  assert.equal((await post(s, '/session/attest', { network: 'r', salts: ['00'.repeat(16)], app_pk: '00'.repeat(32) }, { origin: LOCAL, cookie })).status, 401, 'mock sender session opens nothing either');
  assert.match(cookie, /^zecdrop_session=/);
  const p = await (await post(s, '/session/sender', { card_hash: HASH }, { origin: LOCAL, cookie })).json();
  const pub = hexToBytes(s.att.pubkey);
  assert.ok(ed25519.verify(hexToBytes(p.signature), senderProofMessage('5678', 'bob', T0 / 1000, hexToBytes(HASH), 'mock'), pub));
  assert.ok(!ed25519.verify(hexToBytes(p.signature), senderProofMessage('5678', 'bob', T0 / 1000, hexToBytes(HASH), 'real'), pub));
  assert.equal((await post(s, '/session/mock', { x_access_token: 'mock:5678', handle: 'bob' }, { origin: 'https://zecdrop.ships.sh' })).status, 403);
  assert.equal((await post(s, '/session/mock', { x_access_token: 'mock:5678', handle: 'b-o-b' }, { origin: LOCAL })).status, 400);
  assert.equal((await post(s, '/session/mock', { x_access_token: 'real-token', handle: 'bob' }, { origin: LOCAL })).status, 401);
});

test('real mode: /session/mock is 403 even from the page origin', async (t) => {
  const s = await start({ mode: 'real', fetch: fakeX(), oauth: OAUTH });
  t.after(s.close);
  const r = await post(s, '/session/mock', { x_access_token: 'mock:5678', handle: 'bob' });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, 'mock_signin_disabled_in_real_mode');
  assert.equal(r.headers.get('set-cookie'), null);
});

// Interop with packages/seal (built output). Skipped when packages/seal/dist is absent.
const sealUrl = new URL('../../../packages/seal/dist/node/index.js', import.meta.url);
const skipSeal = existsSync(sealUrl) ? false : 'packages/seal/dist not built';

test('packages/seal interop: a proof from /session/sender over a real v=2 link verifies with seal verifySenderProof', { skip: skipSeal }, async (t) => {
  const seal = await import(sealUrl.href);
  const s = await start({ mode: 'real', fetch: fakeX('5678', 'alice'), oauth: OAUTH });
  t.after(s.close);
  const { cookie } = await signInOnly(s);
  const mk = seal.mockMasterKey();
  const fields = { network: 't', height: 3_900_000, amount: '0.05', from: 'alice' };
  const meta = seal.linkMeta(fields);
  const secret = randomBytes(32);
  const input = { origin: PAGE, ...fields, recipient: seal.sealCard(secret, '1234', 't', mk.mpkHex, { meta }).bytes, sender: seal.sealCard(secret, '5678', 't', mk.mpkHex, { meta }).bytes };
  const j = await (await post(s, '/session/sender', { card_hash: bytesToHex(seal.senderProofDigest(input)) }, { cookie })).json();
  const link = seal.buildSealedLink({ ...input, proof: seal.senderProofParam(j.x_id, j.iat, j.signature) });
  assert.deepEqual(seal.verifySenderProof(seal.parseSealedLink(link), s.att.pubkey, 'real'), { xId: '5678', handle: 'alice', iat: T0 / 1000 });
  assert.equal(seal.verifySenderProof(seal.parseSealedLink(link.replace('&a=0.05&', '&a=5&')), s.att.pubkey, 'real'), null);
});
