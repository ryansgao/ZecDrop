import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { randomBytes } from '@noble/hashes/utils.js';
import { buildSealedLink, parseSealedLink, sealCard, mockMasterKey, SealError, type SealedLink } from '../src/index.ts';

const mk = mockMasterKey();
const envR = sealCard(randomBytes(32), '1234', 't', mk.mpkHex);
const envS = sealCard(randomBytes(32), '5678', 't', mk.mpkHex);
const isCode = (code: string) => (e: unknown) => e instanceof SealError && e.code === code;

test('parse(build(x)) == x, full link', () => {
  const x: SealedLink = {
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
  const x: SealedLink = { origin: 'http://localhost:8080', network: 'r', height: 0, recipient: envR.bytes };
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
  assert.throws(() => parseSealedLink(good.replace('v=1', 'v=2')), isCode('bad-version'));
  assert.throws(() => buildSealedLink({ origin: 'https://zcard.example/path', network: 't', height: 1, recipient: envR.bytes }), isCode('bad-link'));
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
        const x: SealedLink = { origin: 'https://zcard.example', network: n as 'm', height: h, recipient: envR.bytes };
        if (withS) x.sender = envS.bytes;
        if (amt) x.amount = amt[1] == null ? String(amt[0]) : `${amt[0]}.${String(amt[1]).padStart(8, '0')}`;
        if (from) x.from = from;
        assert.deepEqual(parseSealedLink(buildSealedLink(x)), x);
      },
    ),
    { numRuns: 200 },
  );
});
