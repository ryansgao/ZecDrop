// The mock backend end to end with packages/seal (its built output; skipped if packages/seal/dist is absent, like the
// key service's interop test): the claim page's steps against a running mock relayer, and byte agreement between this
// package's pre-checks and packages/seal / the real testnet vector.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { attestationMessage, nearHashPoint, parseAppKey, parseG1String } from '../src/ckd.js';
import { createMockBackend } from '../src/mock-backend.js';
import { loadOrCreateMsk } from '../src/msk-store.js';
import { createRelayer } from '../src/server.js';

const distUrl = new URL('../../../packages/seal/dist/node/index.js', import.meta.url);
const skip = existsSync(distUrl) ? false : 'packages/seal/dist not built';
const DEV_GATE = 'zcard-gate-dev.test';
const vector = JSON.parse(readFileSync(new URL('../../../packages/seal/test/vectors/near-testnet-e2e.json', import.meta.url), 'utf8'));

const attestorSk = ed25519.utils.randomSecretKey();
const attestorPk = ed25519.getPublicKey(attestorSk);
let seal, srv, base, dir;

before(async () => {
  if (skip) return;
  seal = await import(distUrl.href);
  dir = mkdtempSync(join(tmpdir(), 'relayer-test-'));
  const backend = createMockBackend({ msk: loadOrCreateMsk(join(dir, 'msk.json')), gateAccountId: DEV_GATE, attestorPublicKey: attestorPk });
  await backend.init();
  srv = createRelayer({ backend }).server();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => {
  srv?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const post = async (body) => {
  const r = await fetch(`${base}/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};

test('mock e2e: seal -> ckdAppKey -> attest -> /claim -> ckdUnmask -> ckdCheckKey -> openEnvelope', { skip }, async () => {
  const cfg = await (await fetch(`${base}/config`)).json();
  assert.equal(cfg.gate, DEV_GATE);
  assert.equal(cfg.network, 't');
  assert.match(cfg.mpk, /^[0-9a-f]{192}$/);
  const hashToG1 = seal.nearHashToG1(cfg.mpk, cfg.gate);

  // Sender: seal a card to X id 1234 with the NEAR mapping and the (mock) MPK.
  const secret = randomBytes(32);
  const env = seal.sealCard(secret, '1234', 't', cfg.mpk, { hashToG1 });
  const envBytes = Uint8Array.from(Buffer.from(env.b64, 'base64url'));
  const identity = seal.envelopeIdentity(envBytes, '1234', 't');

  // Claim page: fresh app key; the (mock) attestor signs the 144 bytes in the app_pk slot.
  const app = seal.ckdAppKey();
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const attestation = bytesToHex(ed25519.sign(seal.nearAttestationMessage(identity, app.appPkHex, expiry, 'mock'), attestorSk));
  const { status, json } = await post({ identity, expiry, attestation, app_public_key: app.appPkHex });
  assert.equal(status, 200, JSON.stringify(json));
  assert.match(json.big_y, /^bls12381g1:/);
  assert.match(json.big_c, /^bls12381g1:/);
  assert.match(json.tx, /^mock-[0-9a-f]{32}$/);

  const d = seal.ckdUnmask(json, app.a);
  const Q = seal.identityPoint(identity, hashToG1);
  assert.equal(seal.ckdCheckKey(d, Q, cfg.mpk), true);
  assert.equal(seal.ckdCheckResponse(json, app.pk2Hex, Q, cfg.mpk), true, 'what v1.signer checks on chain holds too');
  assert.deepEqual(Uint8Array.from(seal.openEnvelope(envBytes, d, '1234', 't', { hashToG1, mpkG2Hex: cfg.mpk })), secret);

  // The same body again is a replay: the first answer, no second transaction.
  assert.deepEqual((await post({ identity, expiry, attestation, app_public_key: app.appPkHex })).json, json);
  // A new attestation (another expiry) for the same identity and app key: a new (Y, C), same d (as on testnet).
  const att1 = bytesToHex(ed25519.sign(seal.nearAttestationMessage(identity, app.appPkHex, expiry + 1, 'mock'), attestorSk));
  const again = await post({ identity, expiry: expiry + 1, attestation: att1, app_public_key: app.appPkHex });
  assert.notEqual(again.json.big_y, json.big_y);
  assert.equal(seal.ckdUnmask(again.json, app.a), d);

  // Another identity's d does not pass the check for this one.
  const other = seal.identityString('1234', randomBytes(16), 't');
  const att2 = bytesToHex(ed25519.sign(seal.nearAttestationMessage(other, app.appPkHex, expiry, 'mock'), attestorSk));
  const r2 = await post({ identity: other, expiry, attestation: att2, app_public_key: app.appPkHex });
  assert.equal(seal.ckdCheckKey(seal.ckdUnmask(r2.json, app.a), Q, cfg.mpk), false);
});

test('mock e2e: a real-tag attestation, an r-network identity and a wrong-gate mapping all fail', { skip }, async () => {
  const cfg = await (await fetch(`${base}/config`)).json();
  const app = seal.ckdAppKey();
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const identity = seal.identityString('99', randomBytes(16), 't');
  const real = bytesToHex(ed25519.sign(seal.nearAttestationMessage(identity, app.appPkHex, expiry, 'real'), attestorSk));
  assert.equal((await post({ identity, expiry, attestation: real, app_public_key: app.appPkHex })).json.error, 'bad_attestation');
  const rId = seal.identityString('99', randomBytes(16), 'r');
  const rAtt = bytesToHex(ed25519.sign(seal.nearAttestationMessage(rId, app.appPkHex, expiry, 'mock'), attestorSk));
  assert.equal((await post({ identity: rId, expiry, attestation: rAtt, app_public_key: app.appPkHex })).json.error, 'bad_identity');
  // A page that sealed with another gate name cannot open what this relayer releases.
  const att = bytesToHex(ed25519.sign(seal.nearAttestationMessage(identity, app.appPkHex, expiry, 'mock'), attestorSk));
  const ok = await post({ identity, expiry, attestation: att, app_public_key: app.appPkHex });
  const d = seal.ckdUnmask(ok.json, app.a);
  assert.equal(seal.ckdCheckKey(d, seal.identityPoint(identity, seal.nearHashToG1(cfg.mpk, 'zcard-gate-fd10ef.testnet')), cfg.mpk), false);
});

test('bytes agree with packages/seal: attestation message, hash point, app key', { skip }, () => {
  const app = seal.ckdAppKey();
  const identity = seal.identityString('42', randomBytes(16), 't');
  for (const mode of ['mock', 'real']) {
    assert.deepEqual(attestationMessage(identity, hexToBytes(app.appPkHex), 1_800_000_000, mode), Uint8Array.from(seal.nearAttestationMessage(identity, app.appPkHex, 1_800_000_000, mode)));
  }
  const mpk = seal.NEAR_CKD.testnet.domains[2];
  assert.equal(bytesToHex(nearHashPoint(hexToBytes(mpk), vector.gate, identity).toBytes(true)), bytesToHex(seal.nearHashToG1(mpk, vector.gate)(utf8ToBytes(identity))));
  assert.ok(parseAppKey(hexToBytes(app.appPkHex)));
});

test('the real testnet vector passes the relayer pre-checks and its response parses', () => {
  // The app key the live gate and v1.signer accepted, and Q from the pinned testnet MPK and gate.
  assert.ok(parseAppKey(hexToBytes(vector.app_public_key)));
  assert.equal(bytesToHex(nearHashPoint(hexToBytes(vector.mpk), vector.gate, vector.identity).toBytes(true)), vector.Q);
  for (const c of vector.claims) {
    assert.ok(parseG1String(c.response.big_y));
    assert.ok(parseG1String(c.response.big_c));
  }
});

test('mock msk file is created 0600 and reused', () => {
  const d = mkdtempSync(join(tmpdir(), 'relayer-msk-'));
  try {
    const p = join(d, 'sub', 'msk.json');
    const a = loadOrCreateMsk(p);
    assert.equal(statSync(p).mode & 0o777, 0o600);
    assert.equal(loadOrCreateMsk(p), a);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('bin: refuses to start without RELAYER_BACKEND, mock on a public host, or near without its env', async () => {
  const bin = fileURLToPath(new URL('../bin/relayer.mjs', import.meta.url));
  const run = (env) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [bin], { env: { PATH: process.env.PATH, ...env } });
      let err = '';
      p.stderr.on('data', (c) => (err += c));
      p.on('exit', (code) => resolve({ code, err }));
    });
  let r = await run({});
  assert.equal(r.code, 2);
  assert.match(r.err, /RELAYER_BACKEND/);
  r = await run({ RELAYER_BACKEND: 'mock', RELAYER_HOST: '0.0.0.0', ATTESTOR_PUBKEY: bytesToHex(attestorPk) });
  assert.equal(r.code, 2);
  assert.match(r.err, /loopback/);
  r = await run({ RELAYER_BACKEND: 'near', GATE_ACCOUNT_ID: DEV_GATE });
  assert.equal(r.code, 2);
  assert.match(r.err, /RELAYER_ACCOUNT_ID is required/);
});
