// Sender proof (FORMAT-v1 section 2, key p, rev 4; src/sender.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ed25519 } from '@noble/curves/ed25519.js';
import { randomBytes } from '@noble/hashes/utils.js';
import {
  buildSealedLink, linkMeta, mockMasterKey, nearAttestationMessage, parseSealedLink, sealCard, sealedLinkFields,
  senderProofDigest, senderProofMessage, senderProofParam, verifySenderProof, SealError,
} from '../src/index.ts';

const mk = mockMasterKey();
const isCode = (code: string) => (e: unknown) => e instanceof SealError && e.code === code;
const sk = ed25519.utils.randomSecretKey();
const pub = ed25519.getPublicKey(sk);
const IAT = 1_796_976_000;

/** A v=2 card from `from`, sealed to 1234 with a reclaim copy for 5678, and its signed link. */
function card(from = 'alice', amount = '0.25', height = 3_600_000) {
  const fields = { network: 't' as const, height, amount, from };
  const meta = linkMeta(fields);
  const secret = randomBytes(32);
  const r = sealCard(secret, '1234', 't', mk.mpkHex, { meta }).bytes;
  const s = sealCard(secret, '5678', 't', mk.mpkHex, { meta }).bytes;
  const input = { origin: 'https://zec.example', ...fields, recipient: r, sender: s };
  const digest = senderProofDigest(input);
  const sig = ed25519.sign(senderProofMessage({ xId: '5678', handle: from, iat: IAT, digest, mode: 'real' }), sk);
  const proof = senderProofParam('5678', IAT, sig);
  return { input, proof, link: buildSealedLink({ ...input, proof }) };
}

test('known-answer vector: digest, message and signature over the v=2 vector link (independent Ed25519 agrees)', () => {
  const v = JSON.parse(readFileSync(new URL('./vectors/sender-proof-v1.json', import.meta.url), 'utf8'));
  const base = JSON.parse(readFileSync(new URL(`./vectors/${v.linkVector}`, import.meta.url), 'utf8'));
  const link = parseSealedLink(base.link);
  assert.equal(Buffer.from(senderProofDigest(link)).toString('hex'), v.digestHex);
  const msg = senderProofMessage({ xId: v.xId, handle: v.handle, iat: v.iat, digest: v.digestHex, mode: v.mode });
  assert.equal(Buffer.from(msg).toString('hex'), v.messageHex);
  assert.equal(Buffer.from(ed25519.sign(msg, Buffer.from(v.seedHex, 'hex'))).toString('hex'), v.signatureHex);
  assert.equal(senderProofParam(v.xId, v.iat, v.signatureHex), v.p);
  const withP = parseSealedLink(`${base.link}&p=${v.p}`);
  assert.deepEqual(verifySenderProof(withP, v.attestorPublicKeyHex, 'real'), { xId: v.xId, handle: v.handle, iat: v.iat });
  assert.equal(verifySenderProof(withP, v.attestorPublicKeyHex, 'mock'), null, 'the mode is part of the message');
});

test('a signed link round-trips: p comes last, parses back, verifies; key order in the link does not matter', () => {
  const c = card();
  assert.match(c.link, /&from=alice&p=5678\.1796976000\.[A-Za-z0-9_-]{86}$/);
  const p = parseSealedLink(c.link);
  assert.equal(p.proof, c.proof);
  assert.deepEqual(verifySenderProof(p, pub, 'real'), { xId: '5678', handle: 'alice', iat: IAT });
  const frag = c.link.split('#')[1].split('&');
  const shuffled = `https://zec.example/c#${[frag[7], ...frag.slice(0, 7).reverse()].join('&')}`;
  assert.deepEqual(verifySenderProof(parseSealedLink(shuffled), pub, 'real'), { xId: '5678', handle: 'alice', iat: IAT });
  assert.equal(sealedLinkFields(p), c.link.split('#')[1].replace(/&p=.*$/, ''));
});

test('every bound key edited, added or removed: the proof no longer verifies (the card still parses)', () => {
  const c = card();
  const other = card('alice', '0.25');
  const otherR = other.link.match(/&r=([^&]+)/)![1];
  const otherS = other.link.match(/&s=([^&]+)/)![1];
  const edits: [string, string][] = [
    ['n', c.link.replace('&n=t&', '&n=r&')],
    ['h', c.link.replace('&h=3600000&', '&h=3600001&')],
    ['a edited', c.link.replace('&a=0.25&', '&a=25&')],
    ['a removed', c.link.replace('&a=0.25&', '&')],
    ['from edited', c.link.replace('&from=alice&', '&from=alicf&')],
    ['from removed', c.link.replace('&from=alice&', '&')],
    ['r swapped', c.link.replace(/&r=[^&]+/, `&r=${otherR}`)],
    ['s swapped', c.link.replace(/&s=[^&]+/, `&s=${otherS}`)],
    ['s removed', c.link.replace(/&s=[^&]+/, '')],
    ['p x id', c.link.replace('&p=5678.', '&p=5679.')],
    ['p time', c.link.replace('.1796976000.', '.1796976001.')],
    ['p signature', c.link.replace(/(&p=[^.]+\.[^.]+\.)(.)/, (_, a, ch) => a + (ch === 'A' ? 'B' : 'A'))],
    ['p truncated', c.link.slice(0, -1)],
    ['p garbage', c.link.replace(/&p=.*$/, '&p=hello%20world')],
  ];
  for (const [what, link] of edits) {
    assert.notEqual(link, c.link, what);
    const p = parseSealedLink(link);
    assert.equal(verifySenderProof(p, pub, 'real'), null, what);
  }
  const added = parseSealedLink(buildSealedLink({ ...c.input, amount: undefined, proof: c.proof }));
  assert.equal(verifySenderProof(added, pub, 'real'), null, 'a removed');
  const withS = card();
  const sAdded = { ...withS.input };
  delete (sAdded as { sender?: Uint8Array }).sender;
  const signedWithoutS = senderProofDigest(sAdded);
  const sig = ed25519.sign(senderProofMessage({ xId: '5678', handle: 'alice', iat: IAT, digest: signedWithoutS, mode: 'real' }), sk);
  assert.equal(verifySenderProof(parseSealedLink(buildSealedLink({ ...withS.input, proof: senderProofParam('5678', IAT, sig) })), pub, 'real'), null, 's added');
});

test('a proof moved to another card, or checked with another key or mode, does not verify', () => {
  const a = card('alice');
  const b = card('alice');
  const moved = parseSealedLink(buildSealedLink({ ...b.input, proof: a.proof }));
  assert.equal(verifySenderProof(moved, pub, 'real'), null);
  const p = parseSealedLink(a.link);
  assert.equal(verifySenderProof(p, ed25519.getPublicKey(ed25519.utils.randomSecretKey()), 'real'), null);
  assert.equal(verifySenderProof(p, pub, 'mock'), null);
  assert.equal(verifySenderProof(p, 'not hex', 'real'), null, 'a bad key is "not checked", never a throw');
});

test('a proof needs an X handle in from: a dash or 16 characters is not one (digits alone are: X allows them)', () => {
  for (const from of ['al-ice', 'a234567890123456', '-']) {
    const fields = { network: 't' as const, height: 1, from };
    const env = sealCard(randomBytes(32), '1234', 't', mk.mpkHex, { meta: linkMeta(fields) }).bytes;
    const input = { ...fields, recipient: env };
    const digest = senderProofDigest(input);
    // The attestor never signs a non-handle; a forger who did sign one still gets nothing shown.
    assert.throws(() => senderProofMessage({ xId: '5678', handle: from, iat: IAT, digest, mode: 'real' }), isCode('bad-input'), from);
    const link = parseSealedLink(buildSealedLink({ origin: 'https://zec.example', ...input, proof: `5678.${IAT}.${'A'.repeat(86)}` }));
    assert.equal(verifySenderProof(link, pub, 'real'), null, from);
  }
});

test('the parser keeps any p (bounded) so a damaged proof never makes the card unopenable; the builder is strict', () => {
  const c = card();
  for (const bad of ['', 'x', '0.1.' + 'A'.repeat(86), '5678.1.' + 'A'.repeat(85), '05678.1.' + 'A'.repeat(86)]) {
    const p = parseSealedLink(c.link.replace(/&p=.*$/, `&p=${bad}`));
    assert.equal(p.proof, bad);
    assert.equal(verifySenderProof(p, pub, 'real'), null, bad);
    assert.throws(() => buildSealedLink({ ...c.input, proof: bad }), isCode('bad-link'), bad);
  }
  assert.throws(() => parseSealedLink(c.link.replace(/&p=.*$/, `&p=${'A'.repeat(257)}`)), isCode('bad-link'));
  assert.throws(() => parseSealedLink(`${c.link}&p=${c.proof}`), isCode('bad-link'), 'duplicate p');
});

test('the signature cannot stand in for a release attestation or the other way round: the tags differ at the second byte', () => {
  const sender = senderProofMessage({ xId: '1', handle: 'a', iat: 0, digest: new Uint8Array(32), mode: 'real' });
  const release = nearAttestationMessage(`zcard:v1:t:x:${'0'.repeat(64)}`, new Uint8Array(144), 0, 'real');
  assert.equal(Buffer.from(sender.slice(0, 18)).toString(), 'zecdrop-sender-v1:');
  assert.equal(Buffer.from(release.slice(0, 16)).toString(), 'zcard-attest-v1:');
  assert.notDeepEqual(sender.slice(0, 2), release.slice(0, 2));
});
