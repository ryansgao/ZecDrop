import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hex } from '@scure/base';
import { randomBytes } from '@noble/hashes/utils.js';
import {
  appKeypair,
  sealToAppKey,
  openWithAppKey,
  mockMasterKey,
  mockExtract,
  sealCard,
  envelopeIdentity,
  openEnvelope,
  SealError,
} from '../src/index.ts';
import { detRandom } from './helpers.ts';

const isCode = (code: string) => (e: unknown) => e instanceof SealError && e.code === code;

test('d sealed to app_pk round-trips', () => {
  const app = appKeypair();
  const d = randomBytes(48);
  const blob = sealToAppKey(d, app.pkHex);
  assert.equal(blob.length, 2 * (1 + 32 + 24 + 48 + 16));
  assert.deepEqual(openWithAppKey(blob, app.sk), d);
  assert.deepEqual(openWithAppKey(hex.decode(blob), hex.encode(app.sk)), d);
});

test('wrong app key fails, tampering fails', () => {
  const app = appKeypair();
  const other = appKeypair();
  const blob = hex.decode(sealToAppKey(randomBytes(48), app.pkHex));
  assert.throws(() => openWithAppKey(blob, other.sk), isCode('decrypt-failed'));
  for (const pos of [1, 20, 33, 50, 60, blob.length - 1]) {
    const t = blob.slice();
    t[pos] ^= 1;
    assert.throws(() => openWithAppKey(t, app.sk), (e: unknown) => e instanceof SealError, `pos ${pos}`);
  }
  const v = blob.slice();
  v[0] = 9;
  assert.throws(() => openWithAppKey(v, app.sk), isCode('bad-version'));
  assert.throws(() => openWithAppKey(blob.subarray(0, 70), app.sk), isCode('bad-length'));
});

test('low-order app_pk is rejected', () => {
  assert.throws(() => sealToAppKey(randomBytes(48), '00'.repeat(32)), isCode('bad-point'));
});

test('end to end: seal card, mock release of d to app_pk, page opens card', () => {
  const mk = mockMasterKey();
  const secret = randomBytes(32);
  const env = sealCard(secret, '1234', 't', mk.mpkHex);
  const app = appKeypair(); // claim page
  const identity = envelopeIdentity(env.b64, '1234', 't'); // attestor recomputes this
  const encryptedD = sealToAppKey(mockExtract(mk.msk, identity), app.pkHex); // key service
  const d = openWithAppKey(encryptedD, app.sk); // page
  assert.deepEqual(openEnvelope(env.b64, hex.encode(d), '1234', 't', { mpkG2Hex: mk.mpkHex }), secret);
});

test('release vector', () => {
  const v = JSON.parse(readFileSync(new URL('./vectors/envelope-v1.json', import.meta.url), 'utf8')).release;
  const app = appKeypair(detRandom('zcard vector app'));
  assert.equal(app.pkHex, v.appPkHex);
  assert.equal(sealToAppKey(v.payloadHex, v.appPkHex, detRandom('zcard vector release')), v.encryptedDHex);
  assert.equal(hex.encode(openWithAppKey(v.encryptedDHex, v.appSkHex)), v.payloadHex);
});
