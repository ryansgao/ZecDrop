// bin/operator-attest.mjs: the testnet operator tool refuses misuse and signs only testnet/regtest identities.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { attestationMessage } from '../src/attestation.js';

const tool = join(dirname(fileURLToPath(import.meta.url)), '../bin/operator-attest.mjs');
const seed = bytesToHex(randomBytes(32));
const pub = ed25519.getPublicKey(hexToBytes(seed));
const dir = mkdtempSync(join(tmpdir(), 'opattest-'));
const keyPath = join(dir, 'key.json');
writeFileSync(keyPath, JSON.stringify({ ed25519_seed: seed }));
test.after(() => rmSync(dir, { recursive: true, force: true }));

// A valid 144-byte NEAR CKD app key: a·G1 || a·G2, compressed (the shape session.test.mjs uses).
const a = BigInt('0x' + bytesToHex(randomBytes(31))) + 1n;
const ckdPk = bytesToHex(bls12_381.G1.Point.BASE.multiply(a).toBytes(true)) + bytesToHex(bls12_381.G2.Point.BASE.multiply(a).toBytes(true));
const salt = bytesToHex(randomBytes(16));

function run(req, env = {}) {
  const arg = typeof req === 'string' ? req : Buffer.from(JSON.stringify(req)).toString('base64url');
  return spawnSync(process.execPath, [tool, arg], { env: { PATH: process.env.PATH, ATTESTOR_KEY_PATH: keyPath, ...env }, encoding: 'utf8' });
}

test('refuses mainnet, bad ids, salts and keys with exit 2 and prints nothing to stdout', () => {
  const good = { x_id: '18446744073709551000', salts: [salt], network: 't', app_pk: ckdPk };
  for (const bad of [
    { ...good, network: 'm' },
    { ...good, network: 'x' },
    { ...good, x_id: '0123' },
    { ...good, x_id: 'alice' },
    { ...good, salts: [] },
    { ...good, salts: [salt, salt, salt] },
    { ...good, salts: [salt.slice(2)] },
    { ...good, app_pk: ckdPk.slice(2) },
    { ...good, app_pk: bytesToHex(randomBytes(144)) },
    { ...good, network: 'r' }, // a 144-byte CKD key is the wrong length for regtest (32-byte X25519)
  ]) {
    const r = run(bad);
    assert.equal(r.status, 2, JSON.stringify(bad).slice(0, 90));
    assert.equal(r.stdout, '');
  }
  for (const raw of ['', 'not base64url!', Buffer.from('not json').toString('base64url')]) {
    const r = run(raw);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
  }
  const r = run(good, { ATTESTOR_KEY_PATH: '' });
  assert.equal(r.status, 2);
});

test('signs testnet identities only, verifiable with the attestor key, expiring in 300 s, and logs each run', () => {
  const before = Math.floor(Date.now() / 1000);
  const r = run({ x_id: '18446744073709551000', salts: [salt, bytesToHex(randomBytes(16))], network: 't', app_pk: ckdPk });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.x_id, '18446744073709551000');
  // Bounded by the clock before and after the run, not by a fixed slack: a loaded machine can take seconds to spawn.
  const after = Math.floor(Date.now() / 1000);
  assert.ok(out.expiry >= before + 300 && out.expiry <= after + 300, `expiry ${out.expiry} outside [${before}, ${after}] + 300`);
  assert.equal(out.attestations.length, 2);
  for (const a of out.attestations) {
    assert.match(a.identity, /^zcard:v1:t:x:[0-9a-f]{64}$/);
    assert.ok(ed25519.verify(hexToBytes(a.attestation), attestationMessage(a.identity, hexToBytes(ckdPk), out.expiry, 'real'), pub));
  }
  assert.match(r.stderr, /"event":"operator_attest"/);
});

test('G2: refuses a network the attestor itself does not sign for (ATTESTOR_NETWORKS, inherited by docker exec)', () => {
  const good = { x_id: '18446744073709551000', salts: [salt], network: 't', app_pk: ckdPk };
  assert.equal(run(good, { ATTESTOR_NETWORKS: 't' }).status, 0);
  const r = run(good, { ATTESTOR_NETWORKS: 'r' });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /network t is not one this attestor signs for/);
  // m stays refused even when listed.
  assert.equal(run({ ...good, network: 'm' }, { ATTESTOR_NETWORKS: 'm,t' }).status, 2);
});
