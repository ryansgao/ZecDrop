// Interop with packages/seal (built output). Skipped when packages/seal/dist is absent; the key service itself
// never imports packages/seal. Proves: the identity strings agree, an envelope sealed by packages/seal opens with
// the d this service releases, and packages/seal's openWithAppKey opens our encrypted_d.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { x25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { deriveD, mpkFromMsk, randomScalar } from '../src/bls.js';
import { openEnvelope as refOpen } from '../src/envelope-reference.js';
import { computeIdentity } from '../src/identity.js';
import { sealD } from '../src/release.js';

const distUrl = new URL('../../../packages/seal/dist/node/index.js', import.meta.url);
const skip = existsSync(distUrl) ? false : 'packages/seal/dist not built';

test('packages/seal interop: identity, envelope, encrypted_d', { skip }, async () => {
  const seal = await import(distUrl.href);
  const msk = randomScalar();
  const mpkHex = bytesToHex(mpkFromMsk(msk));
  const salt = randomBytes(16);
  assert.equal(seal.identityString('1234', salt, 't'), computeIdentity('1234', salt, 't'));

  const secret = randomBytes(32);
  const env = seal.sealCard(secret, '1234', 't', mpkHex);
  const envBytes = Uint8Array.from(Buffer.from(env.b64, 'base64url')); // sealCard -> { bytes, b64 }
  const identity = seal.envelopeIdentity(envBytes, '1234', 't');
  const d = deriveD(msk, identity);
  assert.deepEqual(Uint8Array.from(seal.openEnvelope(envBytes, bytesToHex(d), '1234', 't', { mpkG2Hex: mpkHex })), secret);
  assert.deepEqual(refOpen(envBytes, d), secret, 'our reference opens packages/seal envelopes too');

  const app = seal.appKeypair();
  const blob = sealD(d, hexToBytes(app.pkHex));
  assert.deepEqual(Uint8Array.from(seal.openWithAppKey(bytesToHex(blob), app.sk)), d);
  // and the other direction
  const sk2 = x25519.utils.randomSecretKey();
  const theirs = seal.sealToAppKey(d, bytesToHex(x25519.getPublicKey(sk2)));
  const { openD } = await import('../src/release.js');
  assert.deepEqual(openD(hexToBytes(theirs), sk2), d);
});
