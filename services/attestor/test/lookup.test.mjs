import assert from 'node:assert/strict';
import test from 'node:test';
import { createLookup } from '../src/lookup.js';

const fakeX = (users) => {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, auth: init?.headers?.authorization });
    const h = decodeURIComponent(new URL(url).pathname.split('/').pop()).toLowerCase();
    const u = users[h];
    if (!u) return new Response(JSON.stringify({ errors: [{ title: 'Not Found Error' }] }), { status: 200 });
    return new Response(JSON.stringify({ data: u }), { status: 200 });
  };
  f.calls = calls;
  return f;
};
const ALICE = { id: '1234', username: 'alice', name: 'Alice', created_at: '2019-01-01T00:00:00Z', public_metrics: { followers_count: 1200 } };

test('lookup: resolves a handle to its id with the app bearer, caches per handle, refuses bad input', async () => {
  const fetch = fakeX({ alice: ALICE });
  const l = createLookup({ bearer: 'APPTOKEN', fetch });
  const u = await l.byHandle('@Alice');
  assert.deepEqual([u.id, u.handle, u.followers], ['1234', 'alice', 1200]);
  assert.equal(fetch.calls[0].auth, 'Bearer APPTOKEN');
  await l.byHandle('alice');
  assert.equal(fetch.calls.length, 1, 'second lookup of the same handle is cached');
  await assert.rejects(l.byHandle('not a handle!'), { code: 'bad_handle' });
  await assert.rejects(l.byHandle('nobody'), { code: 'no_such_account' });
});

test('lookup: monthly spend cap stops billed reads; resets next month; unconfigured is 503', async () => {
  let t = Date.parse('2026-12-04T00:00:00Z');
  const users = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`u${i}`, { id: String(100 + i), username: `u${i}` }]));
  const l = createLookup({ bearer: 'T', fetch: fakeX(users), capUsdPerMonth: 0.03, now: () => t });
  for (const h of ['u0', 'u1', 'u2']) await l.byHandle(h);
  await assert.rejects(l.byHandle('u3'), { code: 'lookup_monthly_cap_reached' });
  t = Date.parse('2027-01-02T00:00:00Z');
  assert.equal((await l.byHandle('u3')).id, '103');
  await assert.rejects(createLookup({ bearer: '' }).byHandle('alice'), { code: 'lookup_not_configured' });
});
