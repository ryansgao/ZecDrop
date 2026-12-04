// FORMAT-v1 section 3.1: the NEAR CKD binding, checked against near/mpc's own vectors and snapshots
// (test/vectors/near-ckd-upstream.json, copied verbatim from near/mpc at a pinned commit).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { hex } from '@scure/base';
import {
  NEAR_CKD,
  NEAR_CKD_DST,
  SealError,
  ckdAppKey,
  ckdAppKeyFromScalar,
  ckdCheckKey,
  ckdCheckResponse,
  ckdUnmask,
  envelopeIdentity,
  identityPoint,
  identityString,
  mockMasterKey,
  nearAppId,
  nearAttestationMessage,
  nearHashPoint,
  nearHashToG1,
  nearPointString,
  openEnvelope,
  parseNearPoint,
  sealCard,
} from '../src/index.ts';

const up = JSON.parse(readFileSync(new URL('./vectors/near-ckd-upstream.json', import.meta.url), 'utf8'));
const G1 = bls12_381.G1.Point;
const G2 = bls12_381.G2.Point;
const Fr = bls12_381.fields.Fr;
const isCode = (code: string) => (e: unknown) => e instanceof SealError && e.code === code;
const g1hex = (p: ReturnType<typeof G1.fromBytes>) => hex.encode(p.toBytes(true));

test('upstream vectors are the ones we expect (DST, count)', () => {
  assert.match(up._source, /40479822b8896cf4101db6d94d1b500275d6afd6/);
  assert.equal(up.ckd_vectors._encoding.hash_to_curve_dst, NEAR_CKD_DST);
  assert.equal(up.ckd_vectors.vectors.length, 4);
  assert.equal(up.app_id_snapshot.entries.length, 16);
});

for (const [i, v] of up.ckd_vectors.vectors.entries()) {
  test(`upstream CKD vector ${i}: hash point, app key, unmask, pairing checks, HKDF`, () => {
    // H = hash_to_curve(pk || app_id)
    assert.equal(hex.encode(nearHashPoint(v.pk, v.app_id)), v.hash_point);
    // app key A = (a·G1, a·G2)
    const ak = ckdAppKeyFromScalar(v.a);
    assert.equal(ak.pk1Hex, v.app_pk1);
    assert.equal(ak.pk2Hex, v.app_pk2);
    assert.equal(ak.appPkHex, v.app_pk1 + v.app_pk2);
    // sig = msk·H, pk = msk·G2
    const msk = Fr.fromBytes(hexToBytes(v.msk));
    assert.equal(hex.encode(G2.BASE.multiply(msk).toBytes(true)), v.pk);
    assert.equal(g1hex(G1.fromBytes(hexToBytes(v.hash_point)).multiply(msk)), v.sig);
    // d = C − a·Y, given as hex and as NEAR strings
    assert.equal(ckdUnmask({ big_y: v.big_y, big_c: v.big_c }, v.a), v.sig);
    const nearResp = { big_y: nearPointString(v.big_y, 'g1'), big_c: nearPointString(v.big_c, 'g1') };
    assert.equal(ckdUnmask(nearResp, ak.a), v.sig);
    // e(d, G2) == e(H, MPK) and the contract's on-chain check
    assert.ok(ckdCheckKey(v.sig, v.hash_point, v.pk));
    assert.ok(ckdCheckResponse(nearResp, v.app_pk2, v.hash_point, v.pk));
    // the upstream app-level secret s = HKDF-SHA256(sig) (not used by the seal, checked for completeness)
    assert.equal(hex.encode(hkdf(sha256, hexToBytes(v.sig), undefined, new Uint8Array(0), 32)), v.s);
  });
}

test('wrong app scalar or wrong identity fails the pairing check', () => {
  const v = up.ckd_vectors.vectors[0];
  const wrongA = (Fr.fromBytes(hexToBytes(v.a)) + 1n) % Fr.ORDER;
  const dWrong = ckdUnmask({ big_y: v.big_y, big_c: v.big_c }, wrongA);
  assert.notEqual(dWrong, v.sig);
  assert.equal(ckdCheckKey(dWrong, v.hash_point, v.pk), false);
  assert.equal(ckdCheckKey(v.sig, up.ckd_vectors.vectors[1].hash_point, v.pk), false);
  assert.equal(ckdCheckResponse({ big_y: v.big_y, big_c: v.big_c }, up.ckd_vectors.vectors[1].app_pk2, v.hash_point, v.pk), false);
  assert.equal(ckdCheckKey('00'.repeat(48), v.hash_point, v.pk), false); // garbage never throws
});

test('app_id matches upstream derive_app_id__has_not_changed snapshot (16 entries)', () => {
  for (const e of up.app_id_snapshot.entries) {
    assert.equal(hex.encode(nearAppId(e.predecessor, e.derivation_path)), e.app_id, `${e.predecessor},${e.derivation_path}`);
  }
});

test('hash point matches upstream contract snapshot (G2 generator, zero app_id)', () => {
  const s = up.hash_point_snapshot;
  assert.equal(hex.encode(nearHashPoint(G2.BASE.toBytes(true), s.app_id)), s.hash_point);
});

test('nearHashToG1 = nearHashPoint(mpk, nearAppId(gate, identity)), distinct per identity and per gate', () => {
  const mpk = NEAR_CKD.testnet.domains[2];
  const idA = identityString('1234', new Uint8Array(16).fill(1), 't');
  const idB = identityString('1234', new Uint8Array(16).fill(2), 't');
  const h = nearHashToG1(mpk, 'gate.example.testnet');
  const qA = identityPoint(idA, h);
  assert.equal(hex.encode(qA), hex.encode(nearHashPoint(mpk, nearAppId('gate.example.testnet', idA))));
  assert.notEqual(hex.encode(qA), hex.encode(identityPoint(idB, h)));
  assert.notEqual(hex.encode(qA), hex.encode(identityPoint(idA, nearHashToG1(mpk, 'other-gate.testnet'))));
  assert.notEqual(hex.encode(qA), hex.encode(identityPoint(idA, nearHashToG1(NEAR_CKD.testnet.domains[6], 'gate.example.testnet'))));
  // the identity string is the derivation path verbatim: utf8 in, same bytes as nearAppId's string form
  assert.deepEqual(h(utf8ToBytes(idA)), qA);
});

test('every pinned MPK decodes as a valid G2 point and builds a hashToG1', () => {
  for (const net of [NEAR_CKD.testnet, NEAR_CKD.mainnet]) {
    for (const k of [2, 6]) {
      const mpk = net.domains[k];
      assert.equal(mpk.length, 192);
      G2.fromBytes(hexToBytes(mpk)).assertValidity();
      nearHashToG1(mpk, 'gate.example.testnet');
    }
  }
});

test('seal → simulated CKD response → unmask → open, with nearHashToG1 (local msk stands in for the network)', () => {
  const mk = mockMasterKey();
  const gate = 'zcard-gate.testnet';
  const h = nearHashToG1(mk.mpkHex, gate);
  const secret = randomBytes(32);
  const env = sealCard(secret, '44196397', 't', mk.mpkHex, { hashToG1: h });
  const identity = envelopeIdentity(env.b64, '44196397', 't');
  const Q = G1.fromBytes(identityPoint(identity, h));
  // what v1.signer returns for AppPublicKeyPV A: Y = y·G1, C = msk·Q + y·A1
  const ak = ckdAppKey();
  const y = Fr.fromBytes(bls12_381.utils.randomSecretKey(randomBytes(48)));
  const resp = {
    big_y: nearPointString(G1.BASE.multiply(y).toBytes(true), 'g1'),
    big_c: nearPointString(Q.multiply(mk.msk).add(G1.fromBytes(hexToBytes(ak.pk1Hex)).multiply(y)).toBytes(true), 'g1'),
  };
  assert.ok(ckdCheckResponse(resp, ak.pk2Hex, Q.toBytes(true), mk.mpkHex));
  const d = ckdUnmask(resp, ak.aHex);
  assert.ok(ckdCheckKey(d, Q.toBytes(true), mk.mpkHex));
  assert.deepEqual(openEnvelope(env.b64, d, '44196397', 't', { hashToG1: h, mpkG2Hex: mk.mpkHex }), secret);
  // the mock mapping does not open it, and the pairing check names the mismatch
  assert.throws(() => openEnvelope(env.b64, d, '44196397', 't', { mpkG2Hex: mk.mpkHex }), isCode('key-mismatch'));
});

test('app key: fresh per call, NEAR JSON form decodes back to the same bytes', () => {
  const a = ckdAppKey();
  const b = ckdAppKey();
  assert.notEqual(a.aHex, b.aHex);
  assert.equal(a.appPkHex.length, 288);
  assert.match(a.nearAppPublicKey.AppPublicKeyPV.pk1, /^bls12381g1:[1-9A-HJ-NP-Za-km-z]+$/);
  assert.match(a.nearAppPublicKey.AppPublicKeyPV.pk2, /^bls12381g2:[1-9A-HJ-NP-Za-km-z]+$/);
  assert.equal(hex.encode(parseNearPoint(a.nearAppPublicKey.AppPublicKeyPV.pk1, 'g1')), a.pk1Hex);
  assert.equal(hex.encode(parseNearPoint(a.nearAppPublicKey.AppPublicKeyPV.pk2, 'g2')), a.pk2Hex);
  assert.equal(ckdAppKeyFromScalar(a.aHex).appPkHex, a.appPkHex);
});

test('bad inputs are refused with SealError', () => {
  const mpk = NEAR_CKD.testnet.domains[2];
  assert.throws(() => nearHashToG1(mpk, 'a,b.testnet'), isCode('bad-input')); // ',' would break app_id framing
  assert.throws(() => nearHashToG1(mpk, 'UPPER.testnet'), isCode('bad-input'));
  assert.throws(() => nearHashToG1(mpk, 'x'), isCode('bad-input'));
  assert.throws(() => nearHashToG1('00'.repeat(96), 'gate.testnet'), isCode('bad-point'));
  assert.throws(() => nearAppId('gate.testnet', 5 as unknown as string), isCode('bad-input'));
  assert.throws(() => parseNearPoint('bls12381g2:abc', 'g1'), isCode('bad-input')); // wrong group
  assert.throws(() => parseNearPoint('bls12381g1:0OIl', 'g1'), isCode('bad-input')); // not base58
  assert.throws(() => parseNearPoint('bls12381g1:2', 'g1'), isCode('bad-input')); // wrong length
  assert.throws(() => ckdUnmask({ big_y: 'bls12381g1:2', big_c: 'bls12381g1:2' }, 1n), isCode('bad-input'));
  assert.throws(() => ckdUnmask({ big_y: '00'.repeat(48), big_c: '00'.repeat(48) }, 1n), isCode('bad-point'));
  assert.throws(() => ckdUnmask({ big_y: up.ckd_vectors.vectors[0].big_y, big_c: up.ckd_vectors.vectors[0].big_c }, 0n), isCode('bad-input'));
  assert.throws(() => ckdAppKeyFromScalar(0n), isCode('bad-input'));
});

test('NEAR attestation message: tag || NUL || identity || pk1 || pk2 || u64_be(expiry), 250 bytes', () => {
  const identity = identityString('1234', new Uint8Array(16), 't');
  const ak = ckdAppKey();
  const m = nearAttestationMessage(identity, ak.appPkHex, 0x0102030405);
  assert.equal(m.length, 20 + 1 + 77 + 144 + 8);
  assert.equal(new TextDecoder().decode(m.subarray(0, 21)), 'zcard-attest-v1:real\0');
  assert.equal(new TextDecoder().decode(m.subarray(21, 98)), identity);
  assert.equal(hex.encode(m.subarray(98, 242)), ak.appPkHex);
  assert.equal(hex.encode(m.subarray(242)), '0000000102030405');
  assert.equal(new TextDecoder().decode(nearAttestationMessage(identity, ak.appPkHex, 1, 'mock').subarray(0, 21)), 'zcard-attest-v1:mock\0');
  assert.throws(() => nearAttestationMessage(identity, ak.pk1Hex, 1), isCode('bad-input'));
  assert.throws(() => nearAttestationMessage('zcard:v1:t:x:00', ak.appPkHex, 1), isCode('bad-input'));
  assert.throws(() => nearAttestationMessage(identity, ak.appPkHex, -1), isCode('bad-input'));
});

test('pinned testnet MPKs equal the live public_key view strings (read 2026-12-04)', () => {
  // v1.signer-prod.testnet `public_key({ domain_id })`, both CKD domains
  const live: Record<number, string> = {
    2: 'bls12381g2:xeYho48G2Sr9oJz4gw9sLGZGspeeKpHZvMDAwWvoNTRnVMFJH96GxX98TT2MRhTtsot1wcGR1Ti2Xh8PCsbYJ2enbLNdJXDvTYSK8aTE3nJ5NZXU7Kt1F6mFtReWs5pR4kj',
    6: 'bls12381g2:mVEM6WaLvzZeaREHTizq9DA44DiWWL61HVjyDzKFmyoiEBw54xCe5MKqwfDVUbNJtYcDtNB2V3A28HJYY7Zb6tLXeq6wWMginGJpNryJgoNDhzLpgM7UtB9wYkmiDWXUrYf',
  };
  for (const k of [2, 6]) {
    assert.equal(hex.encode(parseNearPoint(live[k], 'g2')), NEAR_CKD.testnet.domains[k]);
    assert.equal(nearPointString(NEAR_CKD.testnet.domains[k], 'g2'), live[k]);
  }
});

const e2e = JSON.parse(readFileSync(new URL('./vectors/near-testnet-e2e.json', import.meta.url), 'utf8'));

test('real testnet CKD responses (docs/NEAR.md): Q, unmask, both pairing checks, open the envelope', () => {
  assert.equal(e2e.mpk, NEAR_CKD.testnet.domains[e2e.domain_id]);
  const h = nearHashToG1(e2e.mpk, e2e.gate);
  assert.equal(envelopeIdentity(e2e.envelope, e2e.x_id, 't'), e2e.identity);
  assert.equal(hex.encode(identityPoint(e2e.identity, h)), e2e.Q);
  const ak = ckdAppKeyFromScalar(e2e.a);
  assert.equal(ak.appPkHex, e2e.app_public_key);
  assert.ok(e2e.claims.length >= 2);
  for (const c of e2e.claims) {
    assert.ok(ckdCheckResponse(c.response, ak.pk2Hex, e2e.Q, e2e.mpk), c.tx);
    // a fresh y per request: different (Y, C), the same d
    assert.equal(ckdUnmask(c.response, ak.a), e2e.d, c.tx);
  }
  assert.notEqual(e2e.claims[0].response.big_y, e2e.claims[1].response.big_y);
  assert.ok(ckdCheckKey(e2e.d, e2e.Q, e2e.mpk));
  assert.equal(hex.encode(openEnvelope(e2e.envelope, e2e.d, e2e.x_id, 't', { hashToG1: h, mpkG2Hex: e2e.mpk })), e2e.secret);
  // the same d does not open under another gate's mapping
  assert.throws(
    () => openEnvelope(e2e.envelope, e2e.d, e2e.x_id, 't', { hashToG1: nearHashToG1(e2e.mpk, 'other-gate.testnet'), mpkG2Hex: e2e.mpk }),
    isCode('key-mismatch'),
  );
});
