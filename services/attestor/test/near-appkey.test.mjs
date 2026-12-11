// NEAR CKD app keys (networks t, m): 144-byte app_pk validation, the exact bytes the gate contract verifies, /health,
// and the bin as a container runs it (real mode, 0.0.0.0, key from ATTESTOR_KEY_PATH, no X app yet).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { APP_PK_LEN, isAppPkFor, isCkdAppKey } from '../src/appkey.js';
import { attestationMessage, signAttestation } from '../src/attestation.js';
import { computeIdentity } from '../src/identity.js';
import { createAttestor } from '../src/server.js';

const G1 = bls12_381.G1.Point;
const G2 = bls12_381.G2.Point;
const Fp = bls12_381.fields.Fp;
const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
const salt = bytesToHex(randomBytes(16));
const scalar = () => bls12_381.fields.Fr.create(BigInt('0x' + bytesToHex(randomBytes(32)))) || 1n;
const g1Hex = (a) => bytesToHex(G1.BASE.multiply(a).toBytes(true));
const g2Hex = (a) => bytesToHex(G2.BASE.multiply(a).toBytes(true));
const ckdKeyHex = (a, b = a) => g1Hex(a) + g2Hex(b);

async function start(opts) {
  const a = createAttestor({ signingKey: ed25519.utils.randomSecretKey(), now: () => T0, ...opts });
  const server = a.server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { a, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const post = async (base, body) => {
  const r = await fetch(`${base}/attest`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};

// Fixed vector: the inputs of contracts/gate src/tests.rs (attestor seed [7; 32], IDENTITY, app_pk = bytes 0..143,
// expiry 0x0102030405). MSG was computed with packages/seal nearAttestationMessage; SIG was cross-checked with an
// independent Ed25519 implementation over the gate's attestation_message layout (tag || identity || app_pk || u64_be).
const VEC = {
  seed: '07'.repeat(32),
  pubkey: 'ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c',
  identity: 'zcard:v1:t:x:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  appPk: bytesToHex(Uint8Array.from({ length: 144 }, (_, i) => i)),
  expiry: 0x0102030405,
  msg:
    '7a636172642d6174746573742d76313a7265616c00' + // "zcard-attest-v1:real" || 0x00
    bytesToHex(new TextEncoder().encode('zcard:v1:t:x:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef')) +
    bytesToHex(Uint8Array.from({ length: 144 }, (_, i) => i)) +
    '0000000102030405',
  sig: '6f9e66542e9c693f76360ce123244664664c002dd9f8e0eb2470b5b16d7f8a5a43e6d641736819e74e326610f21cfee5a4eab2d13af0a9b095b7753eb5244e0d',
};

test('NEAR attestation bytes: equal the gate / seal fixed vector, byte for byte', () => {
  const m = attestationMessage(VEC.identity, hexToBytes(VEC.appPk), VEC.expiry, 'real');
  assert.equal(m.length, 21 + 77 + 144 + 8);
  assert.equal(bytesToHex(m), VEC.msg);
  const sk = hexToBytes(VEC.seed);
  assert.equal(bytesToHex(ed25519.getPublicKey(sk)), VEC.pubkey);
  assert.equal(bytesToHex(signAttestation(sk, VEC.identity, hexToBytes(VEC.appPk), VEC.expiry, 'real')), VEC.sig);
});

test('attestationMessage: the identity network fixes the app_pk length (r 32, t/m 144)', () => {
  assert.deepEqual(APP_PK_LEN, { r: 32, t: 144, m: 144 });
  const id = (n) => computeIdentity('1234', hexToBytes(salt), n);
  for (const n of ['t', 'm']) {
    assert.equal(attestationMessage(id(n), new Uint8Array(144), 1, 'real').length, 21 + 77 + 144 + 8);
    assert.throws(() => attestationMessage(id(n), new Uint8Array(32), 1, 'real'), /144 bytes/);
  }
  assert.equal(attestationMessage(id('r'), new Uint8Array(32), 1, 'mock').length, 21 + 77 + 32 + 8);
  assert.throws(() => attestationMessage(id('r'), new Uint8Array(144), 1, 'mock'), /32 bytes/);
});

test('isCkdAppKey: valid pair passes; identity, off-subgroup, non-canonical, mismatched or garbage keys fail', () => {
  const a = scalar();
  const good = hexToBytes(ckdKeyHex(a));
  assert.ok(isCkdAppKey(good));
  assert.ok(isAppPkFor('t', good) && isAppPkFor('m', good));
  assert.ok(!isAppPkFor('r', good), '144 bytes is not an r key');
  assert.ok(isAppPkFor('r', randomBytes(32)) && !isAppPkFor('t', randomBytes(32)));
  assert.throws(() => isAppPkFor('x', good), /network/);

  const zero1 = bytesToHex(G1.ZERO.toBytes(true));
  const zero2 = bytesToHex(G2.ZERO.toBytes(true));
  // x = 4 is on E(Fp) but outside the prime-order subgroup.
  const offSubgroup = '80' + '00'.repeat(46) + '04';
  // A subgroup point encoded with x + p (fits in 381 bits for 2·G1): same point, non-canonical bytes.
  const twoG = G1.BASE.multiply(2n).toBytes(true);
  const x = BigInt('0x' + bytesToHex(twoG)) & ((1n << 381n) - 1n);
  assert.ok(x + Fp.ORDER < 1n << 381n);
  const nonCanon = hexToBytes((x + Fp.ORDER).toString(16).padStart(96, '0'));
  nonCanon[0] |= twoG[0] & 0xe0;
  const bad = {
    'pk1 identity': zero1 + g2Hex(a),
    'pk2 identity': g1Hex(a) + zero2,
    'pk1 off subgroup': offSubgroup + g2Hex(a),
    'pk1 non-canonical': bytesToHex(nonCanon) + g2Hex(2n),
    'pk1 uncompressed flag cleared': bytesToHex(Uint8Array.of(good[0] & 0x7f, ...good.subarray(1, 48))) + g2Hex(a),
    'different scalars': ckdKeyHex(a, a + 1n),
    'pk1 negated': bytesToHex(G1.BASE.multiply(a).negate().toBytes(true)) + g2Hex(a),
    'swapped halves': g2Hex(a) + g1Hex(a),
    'random bytes': bytesToHex(randomBytes(144)),
    'all zero': '00'.repeat(144),
  };
  for (const [name, h] of Object.entries(bad)) assert.equal(isCkdAppKey(hexToBytes(h)), false, name);
  assert.equal(isCkdAppKey(good.subarray(0, 143)), false);
  assert.equal(isCkdAppKey('not bytes'), false);
});

test('POST /attest (mock) on t/m: signs a valid 144-byte CKD key; refuses wrong length or a bad pair with 400 bad_app_pk', async (t) => {
  const s = await start({ mode: 'mock' });
  t.after(s.close);
  const pk = ckdKeyHex(scalar());
  const good = { x_access_token: 'mock:1234', x_id: '1234', salt, network: 't', app_pk: pk };
  const { status, json } = await post(s.base, good);
  assert.equal(status, 200);
  assert.equal(json.identity, computeIdentity('1234', hexToBytes(salt), 't'));
  const msg = attestationMessage(json.identity, hexToBytes(pk), json.expiry, 'mock');
  assert.ok(ed25519.verify(hexToBytes(json.attestation), msg, hexToBytes(s.a.pubkey)));
  assert.equal((await post(s.base, { ...good, network: 'm' })).status, 200);

  for (const [what, body] of [
    ['32-byte key on t', { ...good, app_pk: bytesToHex(randomBytes(32)) }],
    ['144-byte key on r', { ...good, network: 'r' }],
    ['inconsistent pair', { ...good, app_pk: ckdKeyHex(5n, 6n) }],
    ['identity pk1', { ...good, app_pk: bytesToHex(G1.ZERO.toBytes(true)) + pk.slice(96) }],
    ['uppercase hex', { ...good, app_pk: pk.toUpperCase() }],
  ]) {
    const r = await post(s.base, body);
    assert.equal(r.status, 400, what);
    assert.equal(r.json.error, 'bad_app_pk', what);
    assert.equal(r.json.attestation, undefined, what);
  }
});

const OAUTH = { clientId: 'cid', redirectUri: 'https://zecdrop.example/api/attestor/oauth/callback', returnOrigins: ['https://zecdrop.example'] };

test('GET /oauth/start on t/m: a valid CKD key starts the sign-in; a bad one goes back to the page as #error=bad_app_pk before any state or cookie', async (t) => {
  const s = await start({ mode: 'real', oauth: OAUTH, fetch: async () => new Response('{}', { status: 500 }) });
  t.after(s.close);
  const start_ = (params) => fetch(`${s.base}/oauth/start?` + new URLSearchParams({ return_to: 'https://zecdrop.example/c', salts: salt, ...params }), { redirect: 'manual' });
  for (const network of ['t', 'm']) {
    const ok = await start_({ network, app_pk: ckdKeyHex(scalar()) });
    assert.equal(ok.status, 302, network);
    assert.match(ok.headers.get('set-cookie'), /^__Host-zcard_oauth_state=[^;]+; Max-Age=600; Path=\/; HttpOnly; SameSite=Lax; Secure$/);
  }
  for (const [what, params] of [
    ['inconsistent pair', { network: 't', app_pk: ckdKeyHex(5n, 6n) }],
    ['32-byte key on t', { network: 't', app_pk: bytesToHex(randomBytes(32)) }],
    ['144-byte key on r', { network: 'r', app_pk: ckdKeyHex(5n) }],
  ]) {
    // Refused before any state or cookie, and sent back to the page with a readable code (never a raw JSON page).
    const r = await start_(params);
    assert.equal(r.status, 302, what);
    assert.equal(r.headers.get('location'), 'https://zecdrop.example/c#error=bad_app_pk', what);
    assert.equal(r.headers.get('set-cookie'), null, what);
  }
  assert.equal((await start_({ network: 'r', app_pk: bytesToHex(randomBytes(32)) })).status, 302, 'r keeps the X25519 key');
});

test('GET /health reports ok and the mode', async (t) => {
  for (const mode of ['mock', 'real']) {
    const s = await start({ mode });
    t.after(s.close);
    const r = await fetch(`${s.base}/health`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, mode });
  }
});

// Interop with packages/seal (built output), like services/keyservice/test/interop-seal.test.mjs. Skipped when
// packages/seal/dist is absent; the attestor itself never imports packages/seal.
const sealUrl = new URL('../../../packages/seal/dist/node/index.js', import.meta.url);
const skipSeal = existsSync(sealUrl) ? false : 'packages/seal/dist not built';

test('packages/seal interop: an attestation over a seal ckdAppKey verifies against seal nearAttestationMessage', { skip: skipSeal }, async (t) => {
  const seal = await import(sealUrl.href);
  assert.equal(bytesToHex(seal.nearAttestationMessage(VEC.identity, VEC.appPk, VEC.expiry)), VEC.msg, 'fixed vector');
  const s = await start({ mode: 'mock' });
  t.after(s.close);
  const ak = seal.ckdAppKey();
  const { status, json } = await post(s.base, { x_access_token: 'mock:42', x_id: '42', salt, network: 't', app_pk: ak.appPkHex });
  assert.equal(status, 200);
  const msg = seal.nearAttestationMessage(json.identity, ak.appPkHex, json.expiry, 'mock');
  assert.ok(ed25519.verify(hexToBytes(json.attestation), msg, hexToBytes(s.a.pubkey)));
  assert.equal(json.identity, seal.identityString('42', hexToBytes(salt), 't'));
});

/** Spawn the bin; resolve with { child, port, pubkey } once it prints its listening line. */
function spawnBin(env) {
  const bin = fileURLToPath(new URL('../bin/attestor.mjs', import.meta.url));
  const child = spawn(process.execPath, [bin], { env: { PATH: process.env.PATH, ATTESTOR_PORT: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => (child.kill('SIGKILL'), reject(new Error(`bin did not start: ${err}`))), 60_000); // generous: slow under load
    child.on('exit', (code) => (clearTimeout(timer), reject(new Error(`bin exited ${code}: ${err}`))));
    child.stdout.on('data', (d) => {
      out += d;
      const m = /on http:\/\/[^:]+:(\d+)\s+pubkey=([0-9a-f]{64})/.exec(out);
      if (m) {
        clearTimeout(timer);
        child.removeAllListeners('exit');
        resolve({ child, port: Number(m[1]), pubkey: m[2], stderr: () => err });
      }
    });
  });
}
const stop = (child) => new Promise((r) => (child.once('exit', (code, sig) => r({ code, sig })), child.kill('SIGTERM')));

test('bin in a container: real mode binds 0.0.0.0 without an X app, key from ATTESTOR_KEY_PATH, prints the pubkey', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'attestor-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyPath = join(dir, 'keys', 'attestor-key.json');
  const env = { ATTESTOR_MODE: 'real', ATTESTOR_HOST: '0.0.0.0', ATTESTOR_KEY_PATH: keyPath };
  const first = await spawnBin(env);
  try {
    assert.match(first.stderr(), /warning: real mode without X_CLIENT_ID/);
    const seed = hexToBytes(JSON.parse(readFileSync(keyPath, 'utf8')).ed25519_seed);
    assert.equal(first.pubkey, bytesToHex(ed25519.getPublicKey(seed)), 'printed pubkey is the key file at ATTESTOR_KEY_PATH');
    const base = `http://127.0.0.1:${first.port}`;
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true, mode: 'real' });
    assert.deepEqual(await (await fetch(`${base}/pubkey`)).json(), { pubkey: first.pubkey, mode: 'real' });
    const lookup = await fetch(`${base}/lookup?handle=alice`);
    assert.equal(lookup.status, 503);
    assert.equal((await lookup.json()).error, 'lookup_not_configured');
    assert.equal((await fetch(`${base}/oauth/start`, { redirect: 'manual' })).status, 501);
  } finally {
    assert.deepEqual(await stop(first.child), { code: 0, sig: null }, 'SIGTERM closes the server and exits 0');
  }
  const second = await spawnBin(env);
  t.after(() => second.child.kill('SIGKILL'));
  assert.equal(second.pubkey, first.pubkey, 'restart reuses the key file');
  await stop(second.child);
});
