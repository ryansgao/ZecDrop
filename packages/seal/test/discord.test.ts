// Discord accounts beside X ones (FORMAT-v1 rev 10): account id `d<number>`, identity tag `d`, link key `i=d`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519.js';
import { randomBytes } from '@noble/hashes/utils.js';
import {
  buildSealedLink, canonicalAccountId, envelopeIdentity, identityString, linkMeta, mockExtract, mockMasterKey, nearAttestationMessage,
  openEnvelope, parseSealedLink, sealCard, sealedLinkFields, senderProofDigest, senderProofMessage, senderProofParam, splitAccountId,
  verifySenderProof, SealError,
} from '../src/index.ts';

const mk = mockMasterKey();
const isCode = (code: string) => (e: unknown) => e instanceof SealError && e.code === code;
const BOB = '1570000000000000007';
const sk = ed25519.utils.randomSecretKey();
const pub = ed25519.getPublicKey(sk);

function discordCard(from = 'bob.b_') {
  const fields = { network: 't' as const, platform: 'd' as const, height: 4_800_000, amount: '0.01', from };
  const secret = randomBytes(32);
  const meta = linkMeta(fields);
  const recipient = sealCard(secret, `d${BOB}`, 't', mk.mpkHex, { meta }).bytes;
  return { secret, input: { origin: 'https://zec.example', ...fields, recipient } };
}

test('account ids: a Discord id is d + digits; X ids are unchanged; nothing else passes', () => {
  assert.equal(canonicalAccountId('1234'), '1234');
  assert.equal(canonicalAccountId(`d${BOB}`), `d${BOB}`);
  assert.deepEqual(splitAccountId(`d${BOB}`), { platform: 'd', num: BOB });
  assert.deepEqual(splitAccountId(1234), { platform: 'x', num: '1234' });
  for (const bad of ['d', 'd0', 'd01', 'dd1', 'D1', 'x1', 'd-1', 'd1 ', 'd18446744073709551616', ''])
    assert.throws(() => canonicalAccountId(bad), isCode('bad-input'), bad);
});

test('the same number on X and on Discord is two identities, and neither key opens the other card', () => {
  const salt = new Uint8Array(16).fill(7);
  const x = identityString(BOB, salt, 't');
  const d = identityString(`d${BOB}`, salt, 't');
  assert.match(d, /^zcard:v1:t:d:[0-9a-f]{64}$/);
  assert.equal(d.replace(':d:', ':x:'), x);
  assert.equal(nearAttestationMessage(d, new Uint8Array(144), 1).length, nearAttestationMessage(x, new Uint8Array(144), 1).length);

  const { secret, input } = discordCard();
  const link = parseSealedLink(buildSealedLink(input));
  const key = (id: string) => mockExtract(mk.msk, envelopeIdentity(link.recipient, id, 't'));
  assert.deepEqual(openEnvelope(link.recipient, key(`d${BOB}`), `d${BOB}`, 't', { meta: link.meta, mpkG2Hex: mk.mpkHex }), secret);
  assert.throws(() => openEnvelope(link.recipient, key(BOB), BOB, 't', { meta: link.meta }), isCode('decrypt-failed'));
});

test('link: i=d sits after n, is bound into the envelopes, and exists only in v=2', () => {
  const { input } = discordCard();
  const url = buildSealedLink(input);
  assert.match(url, /#v=2&n=t&i=d&h=4800000&r=[^&]+&a=0\.01&from=bob\.b_$/);
  const link = parseSealedLink(url);
  assert.equal(link.platform, 'd');
  assert.equal(link.meta, 'v=2&n=t&i=d&h=4800000&a=0.01&from=bob.b_');
  assert.equal(sealedLinkFields(link), url.split('#')[1]);
  // Taking i=d off gives an X link whose envelope refuses to open, whoever signs in.
  const stripped = parseSealedLink(url.replace('&i=d', '').replace('bob.b_', 'bob'));
  assert.equal(stripped.platform, undefined);
  const k = mockExtract(mk.msk, envelopeIdentity(link.recipient, `d${BOB}`, 't'));
  assert.throws(() => openEnvelope(stripped.recipient, k, `d${BOB}`, 't', { meta: stripped.meta }), isCode('decrypt-failed'));

  for (const bad of [url.replace('i=d', 'i=x'), url.replace('i=d', 'i='), url.replace('&i=d', '&i=d&i=d'), url.replace('&i=d', '')])
    assert.throws(() => parseSealedLink(bad), isCode('bad-link'), bad.slice(0, 60)); // the last: a dot in an X card's from
  const v1 = sealCard(randomBytes(32), `d${BOB}`, 't', mk.mpkHex).bytes;
  assert.throws(() => buildSealedLink({ ...input, recipient: v1 }), isCode('bad-link'));
  assert.throws(() => parseSealedLink(`#v=1&n=t&i=d&h=1&r=${Buffer.from(v1).toString('base64url')}`), isCode('bad-link'));
});

test('an X link is byte for byte what it was: no i, same meta', () => {
  assert.equal(linkMeta({ network: 't', height: 5, from: 'bob' }), 'v=2&n=t&h=5&from=bob');
  assert.equal(linkMeta({ network: 't', platform: 'x', height: 5, from: 'bob' }), 'v=2&n=t&h=5&from=bob');
});

test('sender proof: a Discord sign-in vouches for a Discord card only', () => {
  const { input } = discordCard();
  const digest = senderProofDigest(input);
  const proofBy = (xId: string, handle: string) =>
    senderProofParam(xId, 1_797_000_000, ed25519.sign(senderProofMessage({ xId, handle, iat: 1_797_000_000, digest, mode: 'real' }), sk));
  const ok = parseSealedLink(buildSealedLink({ ...input, proof: proofBy('d42', 'bob.b_') }));
  assert.deepEqual(verifySenderProof(ok, pub, 'real'), { xId: 'd42', handle: 'bob.b_', iat: 1_797_000_000 });
  // An X account that happens to hold the same handle signs: the platforms do not match, so it proves nothing.
  const c2 = discordCard('bob_b').input;
  const p2 = senderProofParam('42', 1_797_000_000, ed25519.sign(
    senderProofMessage({ xId: '42', handle: 'bob_b', iat: 1_797_000_000, digest: senderProofDigest(c2), mode: 'real' }), sk));
  assert.equal(verifySenderProof(parseSealedLink(buildSealedLink({ ...c2, proof: p2 })), pub, 'real'), null);
  assert.throws(() => senderProofMessage({ xId: '42', handle: 'bob.b_', iat: 1, digest, mode: 'real' }), isCode('bad-input'));
});
