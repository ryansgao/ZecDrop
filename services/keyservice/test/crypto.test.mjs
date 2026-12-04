import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { x25519 } from '@noble/curves/ed25519.js';
import { hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { H2C_DST, bls12_381, deriveD, identityPoint, mpkFromMsk, randomScalar } from '../src/bls.js';
import { ENVELOPE_LEN, openEnvelope, sealEnvelope } from '../src/envelope-reference.js';
import { computeIdentity, isIdentity } from '../src/identity.js';
import { openD, sealD, SEALED_D_LEN } from '../src/release.js';

const salt = hexToBytes('000102030405060708090a0b0c0d0e0f');

test('identity string matches FORMAT-v1 (independent SHA-256 via node:crypto)', () => {
  const id = computeIdentity('1234', salt, 't');
  const h = createHash('sha256').update(Buffer.from('1234', 'utf8')).update(salt).digest('hex');
  assert.equal(id, `zcard:v1:t:x:${h}`);
  assert.ok(isIdentity(id));
  assert.throws(() => computeIdentity('01234', salt, 't'));
  assert.throws(() => computeIdentity('1234', salt.slice(1), 't'));
  assert.throws(() => computeIdentity('1234', salt, 'mainnet'));
  assert.equal(isIdentity(id.toUpperCase()), false);
});

test('H_G1 is RFC 9380 hash_to_curve with the FORMAT-v1 DST, deterministic and identity-separated', () => {
  assert.equal(H2C_DST, 'ZCARD-V1-BLS12381G1_XMD:SHA-256_SSWU_RO_');
  const a = computeIdentity('1', salt, 't');
  const b = computeIdentity('2', salt, 't');
  assert.ok(identityPoint(a).equals(identityPoint(a)));
  assert.ok(!identityPoint(a).equals(identityPoint(b)));
  const direct = bls12_381.G1.hashToCurve(new TextEncoder().encode(a), { DST: H2C_DST });
  assert.ok(identityPoint(a).equals(direct));
});

test('pairing identity: e(d, U) == e(Q, MPK)^r', () => {
  const msk = randomScalar();
  const r = randomScalar();
  const id = computeIdentity('42', salt, 'r');
  const Q = identityPoint(id);
  const MPK = bls12_381.G2.Point.fromBytes(mpkFromMsk(msk));
  const d = bls12_381.G1.Point.fromBytes(deriveD(msk, id));
  const U = bls12_381.G2.Point.BASE.multiply(r);
  const Fp12 = bls12_381.fields.Fp12;
  assert.ok(Fp12.eql(bls12_381.pairing(d, U), Fp12.pow(bls12_381.pairing(Q, MPK), r)));
});

test('reference envelope (185 bytes) opens with d for its identity and not with another', () => {
  const msk = randomScalar();
  const mpk = mpkFromMsk(msk);
  const id = computeIdentity('1234', salt, 't');
  const other = computeIdentity('1235', salt, 't');
  const secret = randomBytes(32);
  const env = sealEnvelope({ mpk, identity: id, salt, secret });
  assert.equal(env.length, ENVELOPE_LEN);
  assert.equal(Buffer.from(env).toString('base64url').length, 247);
  assert.deepEqual(openEnvelope(env, deriveD(msk, id)), secret);
  assert.throws(() => openEnvelope(env, deriveD(msk, other)));
  assert.throws(() => openEnvelope(env, deriveD(randomScalar(), id)), 'd from a different msk must fail');
  const tampered = env.slice();
  tampered[5] ^= 1; // salt is AAD
  assert.throws(() => openEnvelope(tampered, deriveD(msk, id)));
});

test('sealD/openD round trip; wrong app key and tampering fail', () => {
  const appSk = x25519.utils.randomSecretKey();
  const appPk = x25519.getPublicKey(appSk);
  const id = computeIdentity('7', salt, 'm');
  const d = deriveD(randomScalar(), id);
  const sealed = sealD(d, appPk);
  assert.equal(sealed.length, SEALED_D_LEN);
  assert.deepEqual(openD(sealed, appSk), d);
  assert.equal(sealed[0], 0x01);
  assert.throws(() => openD(sealed, x25519.utils.randomSecretKey()));
  const t = sealed.slice();
  t[t.length - 1] ^= 1;
  assert.throws(() => openD(t, appSk));
});

test('sealD rejects a small-order app_pk (all-zero shared secret)', () => {
  const id = computeIdentity('7', salt, 'm');
  assert.throws(() => sealD(new Uint8Array(48), new Uint8Array(32)));
});
