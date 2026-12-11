import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { attestationMessage } from '../src/attestation.js';
import { deriveD, mpkFromMsk, randomScalar } from '../src/bls.js';
import { openEnvelope, sealEnvelope } from '../src/envelope-reference.js';
import { clientIp } from '../src/http.js';
import { computeIdentity, isXId } from '../src/identity.js';
import { loadOrCreateMsk } from '../src/msk-store.js';
import { openD } from '../src/release.js';
import { createKeyService } from '../src/server.js';

const attestorSk = ed25519.utils.randomSecretKey();
const attestorPk = ed25519.getPublicKey(attestorSk);
const msk = randomScalar();
let clock = Date.UTC(2026, 11, 4, 12, 0, 0);
const nowSec = () => Math.floor(clock / 1000);
let server, base;

before(async () => {
  const ks = createKeyService({
    msk,
    attestorPublicKey: attestorPk,
    attestorMode: 'mock',
    now: () => clock,
    perIdentity: { limit: 3, windowMs: 60_000 },
    perIp: { limit: 1000, windowMs: 60_000 },
  });
  server = ks.server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function attest(identity, appPk, expiry, sk = attestorSk, mode = 'mock') {
  return bytesToHex(ed25519.sign(attestationMessage(identity, appPk, expiry, mode), sk));
}
function newApp() {
  const sk = x25519.utils.randomSecretKey();
  return { sk, pk: x25519.getPublicKey(sk) };
}
async function release(body, b = base, headers = {}) {
  const r = await fetch(`${b}/release`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}
function id(xId, salt = randomBytes(16)) {
  return computeIdentity(xId, salt, 't');
}

test('GET /mpk returns msk·G2', async () => {
  const r = await fetch(`${base}/mpk`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { mpk: bytesToHex(mpkFromMsk(msk)) });
});

test('valid attestation: encrypted_d opens to msk·Q and decrypts the envelope sealed to that identity', async () => {
  const salt = randomBytes(16);
  const identity = id('1234', salt);
  const mpk = hexToBytes((await (await fetch(`${base}/mpk`)).json()).mpk);
  const secret = randomBytes(32);
  const envelope = sealEnvelope({ mpk, identity, salt, secret });

  const app = newApp();
  const expiry = nowSec() + 300;
  const { status, json } = await release({ identity, app_pk: bytesToHex(app.pk), expiry, attestation: attest(identity, app.pk, expiry) });
  assert.equal(status, 200);
  const d = openD(hexToBytes(json.encrypted_d), app.sk);
  assert.deepEqual(d, deriveD(msk, identity));
  assert.deepEqual(openEnvelope(envelope, d), secret);
});

test('forged attestation (signed by another key) is rejected', async () => {
  const identity = id('1234');
  const app = newApp();
  const expiry = nowSec() + 300;
  const forged = attest(identity, app.pk, expiry, ed25519.utils.randomSecretKey());
  const { status, json } = await release({ identity, app_pk: bytesToHex(app.pk), expiry, attestation: forged });
  assert.equal(status, 401);
  assert.equal(json.error, 'bad_attestation');
  assert.equal(json.encrypted_d, undefined);
});

test('expired attestation is rejected, and so is one that claims a too-long lifetime', async () => {
  const identity = id('1234');
  const app = newApp();
  for (const [expiry, code] of [
    [nowSec() - 1, 'attestation_expired'],
    [nowSec(), 'attestation_expired'],
    [nowSec() + 3600, 'attestation_ttl_too_long'],
  ]) {
    const { status, json } = await release({ identity, app_pk: bytesToHex(app.pk), expiry, attestation: attest(identity, app.pk, expiry) });
    assert.equal(status, 401, code);
    assert.equal(json.error, code);
  }
});

test('attestation for one identity cannot release d for another (mismatched id)', async () => {
  const salt = randomBytes(16);
  const attacker = id('999', salt);
  const victim = id('1234', salt);
  const app = newApp();
  const expiry = nowSec() + 300;
  const sig = attest(attacker, app.pk, expiry);
  const r = await release({ identity: victim, app_pk: bytesToHex(app.pk), expiry, attestation: sig });
  assert.equal(r.status, 401);
  assert.equal(r.json.error, 'bad_attestation');
});

test('attestation bound to app_pk: swapping in an attacker app_pk or changing expiry is rejected', async () => {
  const identity = id('1234');
  const app = newApp();
  const evil = newApp();
  const expiry = nowSec() + 300;
  const sig = attest(identity, app.pk, expiry);
  assert.equal((await release({ identity, app_pk: bytesToHex(evil.pk), expiry, attestation: sig })).status, 401);
  assert.equal((await release({ identity, app_pk: bytesToHex(app.pk), expiry: expiry + 1, attestation: sig })).status, 401);
});

test('d released only for the attested identity: another identity\'s envelope stays shut', async () => {
  const saltA = randomBytes(16);
  const saltB = randomBytes(16);
  const attested = id('1234', saltA);
  const other = id('5678', saltB);
  const mpk = mpkFromMsk(msk);
  const envOther = sealEnvelope({ mpk, identity: other, salt: saltB, secret: randomBytes(32) });
  const app = newApp();
  const expiry = nowSec() + 300;
  const { json } = await release({ identity: attested, app_pk: bytesToHex(app.pk), expiry, attestation: attest(attested, app.pk, expiry) });
  const d = openD(hexToBytes(json.encrypted_d), app.sk);
  assert.throws(() => openEnvelope(envOther, d));
  assert.deepEqual(d, deriveD(msk, attested));
});

test('malformed requests are 400, never 500', async () => {
  const app = newApp();
  const identity = id('1');
  const expiry = nowSec() + 300;
  const good = { identity, app_pk: bytesToHex(app.pk), expiry, attestation: attest(identity, app.pk, expiry) };
  const cases = [
    { ...good, identity: 'x/1234' },
    { ...good, identity: good.identity.toUpperCase() },
    { ...good, app_pk: 'zz' },
    { ...good, attestation: good.attestation.slice(2) },
    { ...good, expiry: '123' },
    { ...good, expiry: 1.5 },
  ];
  for (const c of cases) assert.equal((await release(c)).status, 400, JSON.stringify(c));
  const bad = await fetch(`${base}/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
  assert.equal(bad.status, 400);
  const big = await fetch(`${base}/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ p: 'a'.repeat(20000) }) });
  assert.equal(big.status, 413);
});

test('small-order app_pk is rejected', async () => {
  const identity = id('1');
  const zero = new Uint8Array(32);
  const expiry = nowSec() + 300;
  const r = await release({ identity, app_pk: bytesToHex(zero), expiry, attestation: attest(identity, zero, expiry) });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'bad_app_pk');
});

test('rate limit per identity (3 per window here), not burned by forged requests; window resets', async () => {
  const identity = id('4242');
  const app = newApp();
  const expiry = nowSec() + 300;
  const sig = attest(identity, app.pk, expiry);
  const forged = attest(identity, app.pk, expiry, ed25519.utils.randomSecretKey());
  for (let i = 0; i < 5; i++) await release({ identity, app_pk: bytesToHex(app.pk), expiry, attestation: forged });
  const ok = { identity, app_pk: bytesToHex(app.pk), expiry, attestation: sig };
  for (let i = 0; i < 3; i++) assert.equal((await release(ok)).status, 200);
  assert.equal((await release(ok)).status, 429);
  // another identity is unaffected
  const id2 = id('4243');
  assert.equal((await release({ identity: id2, app_pk: bytesToHex(app.pk), expiry, attestation: attest(id2, app.pk, expiry) })).status, 200);
  clock += 61_000;
  const e2 = nowSec() + 300;
  assert.equal((await release({ ...ok, expiry: e2, attestation: attest(identity, app.pk, e2) })).status, 200);
});

test('CORS preflight and unknown routes', async () => {
  const pre = await fetch(`${base}/release`, { method: 'OPTIONS', headers: { origin: 'http://localhost:5173' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});

test('msk persists in a 0600 file and reloads to the same mpk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ks-'));
  try {
    const p = join(dir, 'sub', 'msk.json');
    const a = loadOrCreateMsk(p);
    assert.equal(statSync(p).mode & 0o777, 0o600);
    const b = loadOrCreateMsk(p);
    assert.equal(a, b);
    assert.equal(bytesToHex(mpkFromMsk(a)), bytesToHex(mpkFromMsk(b)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A second key service with its own options, closed after the test. */
async function startKs(t, opts) {
  const srv = createKeyService({ msk, attestorPublicKey: attestorPk, now: () => clock, ...opts }).server();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return `http://127.0.0.1:${srv.address().port}`;
}

test('mode tag: a real-mode key service rejects a mock-mode signature from the same attestor key, and vice versa', async (t) => {
  const real = await startKs(t, { attestorMode: 'real' });
  const identity = id('1234');
  const app = newApp();
  const expiry = nowSec() + 300;
  const body = (mode) => ({ identity, app_pk: bytesToHex(app.pk), expiry, attestation: attest(identity, app.pk, expiry, attestorSk, mode) });
  const mockSigned = await release(body('mock'), real);
  assert.equal(mockSigned.status, 401);
  assert.equal(mockSigned.json.error, 'bad_attestation');
  assert.equal(mockSigned.json.encrypted_d, undefined);
  assert.equal((await release(body('real'), real)).status, 200);
  assert.equal((await release(body('real'))).status, 401, 'the mock-mode service refuses a real-mode tag');
  // the pre-tag layout (identity || app_pk || expiry) no longer verifies anywhere
  const untagged = bytesToHex(ed25519.sign(attestationMessage(identity, app.pk, expiry, 'real').subarray(21), attestorSk));
  assert.equal((await release({ ...body('real'), attestation: untagged }, real)).status, 401);
  assert.throws(() => createKeyService({ msk, attestorPublicKey: attestorPk }), /attestorMode/);
  assert.throws(() => createKeyService({ msk, attestorPublicKey: attestorPk, attestorMode: 'test' }), /attestorMode/);
});

test('bin: ATTESTOR_MODE must be set explicitly', () => {
  const bin = fileURLToPath(new URL('../bin/keyservice.mjs', import.meta.url));
  const run = (extra) =>
    spawnSync(process.execPath, [bin], {
      env: { PATH: process.env.PATH, ATTESTOR_PUBKEY: bytesToHex(attestorPk), KEYSERVICE_MSK_PATH: '/nonexistent/msk.json', ...extra },
      encoding: 'utf8',
      timeout: 60_000, // generous: a loaded machine starts node slowly
    });
  const r = run({});
  assert.equal(r.status, 2);
  assert.match(r.stderr, /ATTESTOR_MODE must be set/);
  assert.equal(run({ ATTESTOR_MODE: 'both' }).status, 2);
  assert.equal(run({ ATTESTOR_MODE: 'real', TRUSTED_PROXY: '10.0.0.1,nope' }).status, 2);
});

test('X id bound in the identity helper: below 2^64 (packages/seal canonicalXId)', () => {
  const salt = randomBytes(16);
  assert.ok(isXId('18446744073709551615'));
  assert.ok(!isXId('18446744073709551616'));
  assert.ok(!isXId('99999999999999999999'));
  assert.doesNotThrow(() => computeIdentity('18446744073709551615', salt, 't'));
  assert.throws(() => computeIdentity('18446744073709551616', salt, 't'));
});

test('trusted proxy: X-Forwarded-For counts per forwarded client only when the peer is the configured proxy', async (t) => {
  const fakeReq = (peer, xff) => ({ socket: { remoteAddress: peer }, headers: { 'x-forwarded-for': xff } });
  assert.equal(clientIp(fakeReq('203.0.113.9', '1.2.3.4'), ['10.0.0.5']), '203.0.113.9');
  assert.equal(clientIp(fakeReq('10.0.0.5', '6.6.6.6, 1.2.3.4'), ['10.0.0.5']), '1.2.3.4');
  const perIp = { limit: 2, windowMs: 60_000 };
  const junk = { identity: 'x' }; // 400 after the per-IP check; 429 once the IP bucket is full
  const plain = await startKs(t, { attestorMode: 'mock', perIp });
  const st = async (b, ip) => (await release(junk, b, { 'x-forwarded-for': ip })).status;
  assert.deepEqual([await st(plain, '1.1.1.1'), await st(plain, '2.2.2.2'), await st(plain, '3.3.3.3')], [400, 400, 429], 'spoofed header ignored');
  const proxied = await startKs(t, { attestorMode: 'mock', perIp, trustedProxies: ['127.0.0.1'] });
  assert.deepEqual([await st(proxied, '1.1.1.1'), await st(proxied, '2.2.2.2'), await st(proxied, '3.3.3.3')], [400, 400, 400]);
  assert.deepEqual([await st(proxied, '1.1.1.1'), await st(proxied, '1.1.1.1')], [400, 429]);
});
