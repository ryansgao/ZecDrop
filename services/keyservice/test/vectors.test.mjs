// Re-derives every value in vectors.json. If this fails, the key service no longer interoperates with
// envelopes/claim pages built against the published vectors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { x25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { deriveD, mpkFromMsk, scalarFromBytes } from '../src/bls.js';
import { openEnvelope, sealEnvelope } from '../src/envelope-reference.js';
import { computeIdentity } from '../src/identity.js';
import { openD, sealD } from '../src/release.js';

const v = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'));
const msk = scalarFromBytes(hexToBytes(v.msk));

test('vectors: identity, mpk, d', () => {
  assert.equal(computeIdentity(v.x_id, hexToBytes(v.salt), v.network), v.identity);
  assert.equal(bytesToHex(mpkFromMsk(msk)), v.mpk);
  assert.equal(bytesToHex(deriveD(msk, v.identity)), v.d);
});

test('vectors: envelope is reproduced byte for byte and opens with d', () => {
  const env = sealEnvelope({
    mpk: hexToBytes(v.mpk),
    identity: v.identity,
    salt: hexToBytes(v.salt),
    secret: hexToBytes(v.card_secret),
    r: scalarFromBytes(hexToBytes(v.envelope_r)),
    nonce: hexToBytes(v.envelope_nonce),
  });
  assert.equal(bytesToHex(env), v.envelope_hex);
  assert.equal(Buffer.from(env).toString('base64url'), v.envelope_b64url);
  assert.equal(bytesToHex(openEnvelope(hexToBytes(v.envelope_hex), hexToBytes(v.d))), v.card_secret);
});

test('vectors: encrypted_d is reproduced and opens with app_sk', () => {
  assert.equal(bytesToHex(x25519.getPublicKey(hexToBytes(v.app_sk))), v.app_pk);
  const sealed = sealD(hexToBytes(v.d), hexToBytes(v.app_pk), {
    esk: hexToBytes(v.release_esk),
    nonce: hexToBytes(v.release_nonce),
  });
  assert.equal(bytesToHex(sealed), v.encrypted_d);
  assert.equal(bytesToHex(openD(hexToBytes(v.encrypted_d), hexToBytes(v.app_sk))), v.d);
});
