import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { hex } from '@scure/base';
import { randomBytes } from '@noble/hashes/utils.js';
import {
  ENVELOPE_LEN,
  ENVELOPE_B64_LEN,
  SealError,
  identityString,
  identityPoint,
  sealCard,
  openEnvelope,
  parseEnvelope,
  envelopeSalt,
  envelopeIdentity,
  mockMasterKey,
  mockExtract,
  mockHashToG1,
} from '../src/index.ts';
import { detRandom } from './helpers.ts';

const mk = mockMasterKey();
const secret = randomBytes(32);

function keyFor(env: Uint8Array | string, xId: string, n: 'm' | 't' | 'r') {
  return mockExtract(mk.msk, envelopeIdentity(env, xId, n));
}
const isCode = (code: string) => (e: unknown) => e instanceof SealError && e.code === code;

test('round trip: seal then open with the extracted key', () => {
  const env = sealCard(secret, '1234', 't', mk.mpkHex);
  const got = openEnvelope(env.bytes, keyFor(env.bytes, '1234', 't'), '1234', 't');
  assert.deepEqual(got, secret);
  // base64url form opens too, and mpk check passes
  assert.deepEqual(openEnvelope(env.b64, keyFor(env.b64, '1234', 't'), '1234', 't', { mpkG2Hex: mk.mpkHex }), secret);
});

test('envelope is 185 bytes and 247 base64url characters, layout as specified', () => {
  const env = sealCard(secret, '1234', 'mainnet', mk.mpkHex);
  assert.equal(env.bytes.length, ENVELOPE_LEN);
  assert.equal(ENVELOPE_LEN, 185);
  assert.equal(env.b64.length, ENVELOPE_B64_LEN);
  assert.equal(env.b64.length, 247);
  assert.match(env.b64, /^[A-Za-z0-9_-]+$/);
  const p = parseEnvelope(env.bytes);
  assert.equal(p.version, 1);
  assert.equal(p.salt.length, 16);
  assert.equal(p.U.length, 96);
  assert.equal(p.nonce.length, 24);
  assert.equal(p.ciphertext.length, 48);
  bls12_381.G2.Point.fromBytes(p.U).assertValidity(); // U is a valid compressed G2 point
});

test('identity string format and per-card salt', () => {
  const salt = hex.decode('00112233445566778899aabbccddeeff');
  const id = identityString('1234', salt, 'testnet');
  assert.match(id, /^zcard:v1:t:x:[0-9a-f]{64}$/);
  assert.equal(id, identityString(1234n, salt, 't'));
  assert.equal(id, identityString(1234, salt, 't'));
  assert.notEqual(id, identityString('1234', salt, 'm'));
  assert.notEqual(id, identityString('1235', salt, 't'));
  assert.throws(() => identityString('@alice', salt, 't'), isCode('bad-input'));
  assert.throws(() => identityString('01234', salt, 't'), isCode('bad-input'));
  assert.throws(() => identityString('18446744073709551616', salt, 't'), isCode('bad-input'));
  assert.throws(() => identityString('1234', salt.subarray(0, 15), 't'), isCode('bad-input'));
  assert.throws(() => identityString('1234', salt, 'x' as never), isCode('bad-input'));
});

test('two seals of the same card differ (random salt, r, nonce)', () => {
  const a = sealCard(secret, '1234', 't', mk.mpkHex);
  const b = sealCard(secret, '1234', 't', mk.mpkHex);
  assert.notEqual(a.b64, b.b64);
  assert.notDeepEqual(envelopeSalt(a.bytes), envelopeSalt(b.bytes));
});

test('wrong X id fails', () => {
  const env = sealCard(secret, '1234', 't', mk.mpkHex);
  const dWrong = keyFor(env.bytes, '1235', 't');
  assert.throws(() => openEnvelope(env.bytes, dWrong, '1235', 't'), isCode('decrypt-failed'));
  // claiming to be 1234 while holding 1235's key: still fails
  assert.throws(() => openEnvelope(env.bytes, dWrong, '1234', 't'), isCode('decrypt-failed'));
  // with the MPK supplied, the mismatch is caught before AEAD
  assert.throws(() => openEnvelope(env.bytes, dWrong, '1234', 't', { mpkG2Hex: mk.mpkHex }), isCode('key-mismatch'));
});

test('wrong network fails', () => {
  const env = sealCard(secret, '1234', 'm', mk.mpkHex);
  const dTestnet = keyFor(env.bytes, '1234', 't');
  assert.throws(() => openEnvelope(env.bytes, dTestnet, '1234', 't'), isCode('decrypt-failed'));
  assert.throws(() => openEnvelope(env.bytes, dTestnet, '1234', 'm', { mpkG2Hex: mk.mpkHex }), isCode('key-mismatch'));
});

test('wrong master key fails', () => {
  const env = sealCard(secret, '1234', 't', mk.mpkHex);
  const other = mockMasterKey();
  const d = mockExtract(other.msk, envelopeIdentity(env.bytes, '1234', 't'));
  assert.throws(() => openEnvelope(env.bytes, d, '1234', 't'), isCode('decrypt-failed'));
});

test('tampering with any field fails', () => {
  const env = sealCard(secret, '1234', 't', mk.mpkHex);
  const d = keyFor(env.bytes, '1234', 't');
  const regions: Record<string, [number, number]> = {
    salt: [1, 17],
    U: [17, 113],
    nonce: [113, 137],
    ciphertext: [137, 169],
    tag: [169, 185],
  };
  for (const [name, [lo, hi]] of Object.entries(regions)) {
    for (const pos of [lo, Math.floor((lo + hi) / 2), hi - 1]) {
      const t = env.bytes.slice();
      t[pos] ^= 0x01;
      assert.throws(
        () => openEnvelope(t, d, '1234', 't'),
        (e: unknown) => e instanceof SealError && ['decrypt-failed', 'bad-point'].includes(e.code),
        `flip in ${name} at ${pos} must fail`,
      );
    }
  }
  // version byte
  const v = env.bytes.slice();
  v[0] = 3;
  assert.throws(() => openEnvelope(v, d, '1234', 't'), isCode('bad-version'));
  // 1 -> 2 changes the aad: refused without link fields, fails to open with them
  v[0] = 2;
  assert.throws(() => openEnvelope(v, d, '1234', 't'), isCode('bad-input'));
  assert.throws(() => openEnvelope(v, d, '1234', 't', { meta: 'v=2&n=t&h=1' }), isCode('decrypt-failed'));
  // length
  assert.throws(() => openEnvelope(env.bytes.subarray(0, 184), d, '1234', 't'), isCode('bad-length'));
  assert.throws(() => openEnvelope(env.b64 + 'A', d, '1234', 't'), (e: unknown) => e instanceof SealError);
});

test('substituting a different valid U fails (no malleability across envelopes)', () => {
  const a = sealCard(secret, '1234', 't', mk.mpkHex);
  const b = sealCard(secret, '1234', 't', mk.mpkHex);
  const t = a.bytes.slice();
  t.set(b.bytes.subarray(17, 113), 17);
  assert.throws(() => openEnvelope(t, keyFor(t, '1234', 't'), '1234', 't'), isCode('decrypt-failed'));
});

test('rejects malformed keys and secrets', () => {
  const env = sealCard(secret, '1234', 't', mk.mpkHex);
  assert.throws(() => sealCard(secret.subarray(0, 31), '1234', 't', mk.mpkHex), isCode('bad-input'));
  assert.throws(() => sealCard(secret, '1234', 't', 'c0' + '00'.repeat(95)), isCode('bad-point')); // infinity MPK
  assert.throws(() => sealCard(secret, '1234', 't', 'zz'), isCode('bad-input'));
  assert.throws(() => openEnvelope(env.bytes, 'c0' + '00'.repeat(47), '1234', 't'), isCode('bad-point')); // infinity d
  assert.throws(() => openEnvelope(env.bytes, 'ff'.repeat(48), '1234', 't'), isCode('bad-point'));
});

test('Boneh-Franklin algebra: e(d, G2) == e(Q, MPK)', () => {
  const id = identityString('99', randomBytes(16), 'r');
  const Q = bls12_381.G1.Point.fromBytes(identityPoint(id));
  const d = bls12_381.G1.Point.fromHex(mockExtract(mk.msk, id));
  const mpk = bls12_381.G2.Point.fromHex(mk.mpkHex);
  assert.ok(bls12_381.fields.Fp12.eql(bls12_381.pairing(d, bls12_381.G2.Point.BASE), bls12_381.pairing(Q, mpk)));
  // msk can be passed as hex too
  assert.equal(mockExtract(mk.mskHex, id), mockExtract(mk.msk, id));
});

test('default hash-to-G1 is RFC 9380 hash_to_curve (checked against RFC 9380 J.9.1 vector)', () => {
  // RFC 9380 Appendix J.9.1, suite BLS12381G1_XMD:SHA-256_SSWU_RO_, msg = "" (same algorithm, the RFC's DST).
  const P = bls12_381.G1.hashToCurve(new Uint8Array(), { DST: 'QUUX-V01-CS02-with-BLS12381G1_XMD:SHA-256_SSWU_RO_' }).toAffine();
  assert.equal(P.x.toString(16).padStart(96, '0'), '052926add2207b76ca4fa57a8734416c8dc95e24501772c814278700eed6d1e4e8cf62d9c09db0fac349612b759e79a1');
  assert.equal(P.y.toString(16).padStart(96, '0'), '08ba738453bfed09cb546dbb0783dbb3a5f1f566ed67bb6be0e8c67e2e81a4cc68ee29813bb7994998f3eae0c9c6a265');
  // and ours uses the spec DST
  const msg = new TextEncoder().encode('zcard:v1:t:x:00');
  const ours = bls12_381.G1.hashToCurve(msg, { DST: 'ZCARD-V1-BLS12381G1_XMD:SHA-256_SSWU_RO_' }).toBytes(true);
  assert.deepEqual(mockHashToG1(msg), ours);
});

test('pluggable hashToG1 is used on both sides', () => {
  // A different (valid) map: same RFC 9380 algorithm, different DST. Stands in for NEAR's mapping.
  const alt = (m: Uint8Array) => bls12_381.G1.hashToCurve(m, { DST: 'ALT-DST-FOR-TEST_XMD:SHA-256_SSWU_RO_' }).toBytes(true);
  const env = sealCard(secret, '777', 't', mk.mpkHex, { hashToG1: alt });
  const id = envelopeIdentity(env.bytes, '777', 't');
  const dAlt = mockExtract(mk.msk, id, alt);
  assert.deepEqual(openEnvelope(env.bytes, dAlt, '777', 't', { hashToG1: alt, mpkG2Hex: mk.mpkHex }), secret);
  // the default map's key does not open it
  assert.throws(() => openEnvelope(env.bytes, mockExtract(mk.msk, id), '777', 't'), isCode('decrypt-failed'));
  // a map returning garbage is rejected
  assert.throws(() => sealCard(secret, '777', 't', mk.mpkHex, { hashToG1: () => new Uint8Array(48) }), isCode('bad-point'));
});

test('known-answer vectors (pins the wire format)', () => {
  const v = JSON.parse(readFileSync(new URL('./vectors/envelope-v1.json', import.meta.url), 'utf8'));
  assert.equal(mockMasterKey(detRandom('zcard vector msk')).mpkHex, v.mpkHex);
  v.envelopes.forEach((c: any, i: number) => {
    const env = sealCard(hex.decode(c.cardSecretHex), c.xId, c.network, v.mpkHex, { randomBytes: detRandom(`zcard vector env ${i}`) });
    assert.equal(hex.encode(env.bytes), c.envelopeHex);
    assert.equal(env.b64, c.envelopeB64);
    assert.equal(envelopeIdentity(env.bytes, c.xId, c.network), c.identity);
    assert.equal(hex.encode(identityPoint(c.identity)), c.QHex);
    assert.equal(mockExtract(v.mskHex, c.identity), c.dHex);
    assert.equal(hex.encode(openEnvelope(c.envelopeB64, c.dHex, c.xId, c.network, { mpkG2Hex: v.mpkHex })), c.cardSecretHex);
  });
});

test('property: random ids, networks and secrets round-trip; neighbouring ids do not', () => {
  const nets = ['m', 't', 'r'] as const;
  fc.assert(
    fc.property(
      fc.bigInt({ min: 1n, max: (1n << 64n) - 2n }),
      fc.constantFrom(...nets),
      fc.uint8Array({ minLength: 32, maxLength: 32 }),
      (id, n, s) => {
        const xId = id.toString();
        const env = sealCard(s, xId, n, mk.mpkHex);
        assert.equal(env.b64.length, 247);
        assert.deepEqual(openEnvelope(env.b64, keyFor(env.b64, xId, n), xId, n), s);
        const other = (id + 1n).toString();
        assert.throws(() => openEnvelope(env.b64, keyFor(env.b64, other, n), other, n), isCode('decrypt-failed'));
      },
    ),
    { numRuns: 25 },
  );
});
