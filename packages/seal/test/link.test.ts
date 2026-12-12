import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { randomBytes } from '@noble/hashes/utils.js';
import {
  buildSealedLink, linkMeta, mockExtract, openEnvelope, parseSealedLink, sealCard, envelopeIdentity, mockMasterKey,
  SealError, type SealedLink,
} from '../src/index.ts';

const mk = mockMasterKey();
const envR = sealCard(randomBytes(32), '1234', 't', mk.mpkHex);
const envS = sealCard(randomBytes(32), '5678', 't', mk.mpkHex);
const isCode = (code: string) => (e: unknown) => e instanceof SealError && e.code === code;

test('parse(build(x)) == x, full link', () => {
  const x: SealedLink = {
    version: 1,
    origin: 'https://zcard.example',
    network: 't',
    height: 3_600_000,
    recipient: envR.bytes,
    sender: envS.bytes,
    amount: '0.25',
    from: 'alice_99',
  };
  const link = buildSealedLink(x);
  assert.equal(
    link,
    `https://zcard.example/c#v=1&n=t&h=3600000&r=${envR.b64}&s=${envS.b64}&a=0.25&from=alice_99`,
  );
  assert.deepEqual(parseSealedLink(link), x);
});

test('parse(build(x)) == x, minimal link (no s, a, from)', () => {
  const x: SealedLink = { version: 1, origin: 'http://localhost:8080', network: 'r', height: 0, recipient: envR.bytes };
  const link = buildSealedLink(x);
  assert.deepEqual(parseSealedLink(link), x);
  assert.ok(!link.includes('&s='));
});

test('build accepts base64url envelopes and network names; fragment-only parse', () => {
  const link = buildSealedLink({ origin: 'https://zcard.example', network: 'mainnet', height: 1, recipient: envR.b64 });
  const p = parseSealedLink(link);
  assert.equal(p.network, 'm');
  const f = parseSealedLink(link.slice(link.indexOf('#')));
  assert.equal(f.origin, '');
  assert.deepEqual(f.recipient, envR.bytes);
});

test('link uses only the allowed characters in the fragment', () => {
  const link = buildSealedLink({ origin: 'https://zcard.example', network: 't', height: 42, recipient: envR.bytes, sender: envS.bytes, amount: '12.5', from: 'Bob-x_1' });
  const frag = link.slice(link.indexOf('#') + 1);
  assert.match(frag, /^[A-Za-z0-9_\-&=.]+$/);
});

test('vector link parses', () => {
  const v = JSON.parse(readFileSync(new URL('./vectors/envelope-v1.json', import.meta.url), 'utf8'));
  const p = parseSealedLink(v.link);
  assert.equal(buildSealedLink(p), v.link);
});

test('rejects malformed links', () => {
  const good = buildSealedLink({ origin: 'https://zcard.example', network: 't', height: 5, recipient: envR.bytes });
  const bad = [
    good.replace('v=1', 'v=2'),
    good.replace('n=t', 'n=x'),
    good.replace('h=5', 'h=05'),
    good.replace('h=5', 'h=-5'),
    good.replace('/c#', '/x#'),
    good.replace('/c#', '/c?q=1#'),
    good + '&zz=1',
    good + '&a=1&a=2',
    good + '&a=1e5',
    good + '&a=0.123456789',
    good + '&from=al%20ice',
    good.replace(/r=[^&]+/, 'r=' + envR.b64.slice(0, 246)),
    good.replace(/r=[^&]+/, 'r=' + envR.b64 + '='),
    good.replace(/&r=[^&]+/, ''),
  ];
  for (const b of bad) assert.throws(() => parseSealedLink(b), (e: unknown) => e instanceof SealError, b.slice(0, 80));
  assert.throws(() => parseSealedLink(good.replace('v=1', 'v=3')), isCode('bad-version'));
  // v=2 claims bound fields, but these envelopes are version 1
  assert.throws(() => parseSealedLink(good.replace('v=1', 'v=2')), isCode('bad-link'));
  assert.throws(() => buildSealedLink({ origin: 'https://zcard.example/path', network: 't', height: 1, recipient: envR.bytes }), isCode('bad-link'));
});

test('a sealed link is built only for an https origin, or plain http on this machine (G2 review)', () => {
  const mk = (origin: string) => buildSealedLink({ origin, network: 't', height: 1, recipient: envR.bytes });
  for (const o of ['http://zcard.example', 'http://zecdrop.ships.sh', 'http://10.0.0.5:8790', 'ftp://zcard.example'])
    assert.throws(() => mk(o), isCode('bad-link'), o);
  for (const o of ['https://zcard.example', 'http://localhost:8790', 'http://127.0.0.1:18790', 'http://[::1]:8790'])
    assert.ok(mk(o).startsWith(`${o}/c#v=1&`), o);
});

test('property: parse(build(x)) == x over random fields', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('m', 't', 'r'),
      fc.integer({ min: 0, max: 99_999_999 }),
      fc.boolean(),
      fc.option(fc.tuple(fc.integer({ min: 0, max: 21_000_000 }), fc.option(fc.integer({ min: 0, max: 99_999_999 }))), { nil: undefined }),
      fc.option(fc.stringMatching(/^[A-Za-z0-9_-]{1,15}$/), { nil: undefined }),
      (n, h, withS, amt, from) => {
        const x: SealedLink = { version: 1, origin: 'https://zcard.example', network: n as 'm', height: h, recipient: envR.bytes };
        if (withS) x.sender = envS.bytes;
        if (amt) x.amount = amt[1] == null ? String(amt[0]) : `${amt[0]}.${String(amt[1]).padStart(8, '0')}`;
        if (from) x.from = from;
        assert.deepEqual(parseSealedLink(buildSealedLink(x)), x);
      },
    ),
    { numRuns: 200 },
  );
});

// ---- v=2: the envelopes bind n, h, a and from (FORMAT-v2 section 2) ----

const card = randomBytes(32);
const fields = { network: 't' as const, height: 3_600_000, amount: '0.25', from: 'alice_99' };
const meta = linkMeta(fields);
const v2R = sealCard(card, '1234', 't', mk.mpkHex, { meta });
const v2S = sealCard(card, '5678', 't', mk.mpkHex, { meta });
const v2Link = buildSealedLink({ origin: 'https://zcard.example', ...fields, recipient: v2R.bytes, sender: v2S.bytes });
const keyFor = (env: Uint8Array, id: string) => mockExtract(mk.msk, envelopeIdentity(env, id, 't'));

test('linkMeta is the link encoding of v, n, h, a, from in link order', () => {
  assert.equal(meta, 'v=2&n=t&h=3600000&a=0.25&from=alice_99');
  assert.equal(linkMeta({ network: 'regtest', height: 7 }), 'v=2&n=r&h=7');
  assert.throws(() => linkMeta({ network: 't', height: 1, amount: '1e5' }), isCode('bad-link'));
});

test('v=2 link: version 2 envelopes make a v=2 link; parse returns version and meta; both envelopes open', () => {
  assert.ok(v2Link.startsWith('https://zcard.example/c#v=2&n=t&h=3600000&r='));
  const p = parseSealedLink(v2Link);
  assert.equal(p.version, 2);
  assert.equal(p.meta, meta);
  assert.deepEqual(openEnvelope(p.recipient, keyFor(p.recipient, '1234'), '1234', 't', { meta: p.meta }), card);
  assert.deepEqual(openEnvelope(p.sender!, keyFor(p.sender!, '5678'), '5678', 't', { meta: p.meta }), card);
});

test('v=2 link: editing, adding or removing any field makes the envelope refuse to open', () => {
  const edits = [
    v2Link.replace('a=0.25', 'a=10000000'),
    v2Link.replace('a=0.25', 'a=0.250'),
    v2Link.replace('&a=0.25', ''),
    v2Link.replace('from=alice_99', 'from=zcash'),
    v2Link.replace('&from=alice_99', ''),
    v2Link.replace('h=3600000', 'h=3500000'),
    v2Link.replace('n=t', 'n=r'),
  ];
  for (const link of edits) {
    const p = parseSealedLink(link);
    assert.notEqual(p.meta, meta);
    const id = '1234';
    const n = p.network;
    // the key for the (possibly edited) network's identity: a valid key, so only the aad can refuse
    const d = mockExtract(mk.msk, envelopeIdentity(p.recipient, id, n));
    assert.throws(() => openEnvelope(p.recipient, d, id, n, { meta: p.meta }), isCode('decrypt-failed'), link.slice(-60));
  }
  const noAmount = buildSealedLink({ origin: 'https://zcard.example', ...fields, recipient: v2R.bytes });
  assert.equal(parseSealedLink(noAmount).meta, meta); // dropping the sender envelope is not a field edit: s is not bound
});

test('v=2 link: mixed envelope versions and v=1 with version 2 envelopes are refused', () => {
  assert.throws(
    () => buildSealedLink({ origin: 'https://zcard.example', ...fields, recipient: v2R.bytes, sender: envS.bytes }),
    isCode('bad-link'),
  );
  assert.throws(() => parseSealedLink(v2Link.replace('v=2', 'v=1')), isCode('bad-link'));
  // opening a version 2 envelope without the link fields is a caller error, not a silent pass
  assert.throws(() => openEnvelope(v2R.bytes, keyFor(v2R.bytes, '1234'), '1234', 't'), isCode('bad-input'));
});

test('v=2 known-answer vector (pins the rev 3 wire format)', () => {
  const v = JSON.parse(readFileSync(new URL('./vectors/envelope-v2.json', import.meta.url), 'utf8'));
  const p = parseSealedLink(v.link);
  assert.equal(p.version, 2);
  assert.equal(p.meta, v.meta);
  for (const e of v.envelopes) {
    const env = e.role === 'r' ? p.recipient : p.sender!;
    assert.equal(Buffer.from(env).toString('hex'), e.envelopeHex);
    assert.equal(envelopeIdentity(env, e.xId, 't'), e.identity);
    assert.equal(Buffer.from(openEnvelope(env, e.dHex, e.xId, 't', { meta: v.meta, mpkG2Hex: v.mpkHex })).toString('hex'), v.cardSecretHex);
  }
});
