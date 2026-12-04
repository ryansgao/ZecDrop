// End to end over HTTP: real attestor (mock X mode) -> real key service -> reference envelope opens.
// Requires services/attestor's dependencies to be installed (npm install there).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { createAttestor } from '../../attestor/src/server.js';
import { randomScalar } from '../src/bls.js';
import { openEnvelope, sealEnvelope } from '../src/envelope-reference.js';
import { computeIdentity } from '../src/identity.js';
import { openD } from '../src/release.js';
import { createKeyService } from '../src/server.js';

let att, ks, ksReal, A, K, KR;
before(async () => {
  const a = createAttestor({ mode: 'mock', signingKey: ed25519.utils.randomSecretKey() });
  att = a.server();
  await new Promise((r) => att.listen(0, '127.0.0.1', r));
  A = `http://127.0.0.1:${att.address().port}`;
  const pub = hexToBytes((await (await fetch(`${A}/pubkey`)).json()).pubkey);
  ks = createKeyService({ msk: randomScalar(), attestorPublicKey: pub, attestorMode: 'mock' }).server();
  await new Promise((r) => ks.listen(0, '127.0.0.1', r));
  K = `http://127.0.0.1:${ks.address().port}`;
  // same attestor key, but configured for real mode: must refuse everything the mock attestor signs
  ksReal = createKeyService({ msk: randomScalar(), attestorPublicKey: pub, attestorMode: 'real' }).server();
  await new Promise((r) => ksReal.listen(0, '127.0.0.1', r));
  KR = `http://127.0.0.1:${ksReal.address().port}`;
});
after(() => {
  att.close();
  ks.close();
  ksReal.close();
});

const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function claim(token, xId, salt, appSk, keyservice = K) {
  const app_pk = bytesToHex(x25519.getPublicKey(appSk));
  const at = await fetch(`${A}/attest`, json({ x_access_token: token, x_id: xId, salt: bytesToHex(salt), network: 't', app_pk }));
  if (at.status !== 200) return { status: at.status };
  const a = await at.json();
  const rel = await fetch(`${keyservice}/release`, json({ identity: a.identity, attestation: a.attestation, app_pk, expiry: a.expiry }));
  if (rel.status !== 200) return { status: rel.status };
  return { status: 200, identity: a.identity, d: openD(hexToBytes((await rel.json()).encrypted_d), appSk) };
}

test('recipient #1234 opens the card; #999 cannot', async () => {
  const mpk = hexToBytes((await (await fetch(`${K}/mpk`)).json()).mpk);
  const salt = randomBytes(16);
  const secret = randomBytes(32);
  const envelope = sealEnvelope({ mpk, identity: computeIdentity('1234', salt, 't'), salt, secret });

  const ok = await claim('mock:1234', '1234', salt, x25519.utils.randomSecretKey());
  assert.equal(ok.status, 200);
  assert.deepEqual(openEnvelope(envelope, ok.d), secret);

  // #999 asking the attestor to vouch for 1234 is refused...
  assert.equal((await claim('mock:999', '1234', salt, x25519.utils.randomSecretKey())).status, 403);
  // ...and its own honest attestation yields d for a different identity, which cannot open the envelope.
  const other = await claim('mock:999', '999', salt, x25519.utils.randomSecretKey());
  assert.equal(other.status, 200);
  assert.throws(() => openEnvelope(envelope, other.d));
});

test('a mock-mode attestation is rejected by a real-mode key service', async () => {
  const r = await claim('mock:1234', '1234', randomBytes(16), x25519.utils.randomSecretKey(), KR);
  assert.equal(r.status, 401);
});
