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

/** A fake X that answers each lookup only when the test lets it (`release()`), so lookups overlap. */
const slowX = (users) => {
  const calls = [];
  const gates = [];
  const f = (url, init) => {
    calls.push({ url, signal: init?.signal });
    const h = decodeURIComponent(new URL(url).pathname.split('/').pop()).toLowerCase();
    return new Promise((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal.reason));
      gates.push(() => resolve(users[h] ? new Response(JSON.stringify({ data: users[h] })) : new Response('{}', { status: 404 })));
    });
  };
  f.calls = calls;
  f.release = () => gates.splice(0).forEach((g) => g());
  return f;
};
const someUsers = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`u${i}`, { id: String(100 + i), username: `u${i}` }]));
const tick = () => new Promise((r) => setTimeout(r, 0));

test('G2: lookups running at the same time cannot pass the cap together (the cost is reserved before X is called)', async () => {
  // The review's run: 600 concurrent lookups of distinct handles against a $2 cap made 600 billed calls ($6.00).
  const fetch = slowX(someUsers(600));
  const l = createLookup({ bearer: 'T', fetch, capUsdPerMonth: 2, maxInFlight: 1000, maxWaiting: 1000 });
  const all = Promise.allSettled(Array.from({ length: 600 }, (_, i) => l.byHandle(`u${i}`)));
  await tick();
  fetch.release();
  const out = await all;
  assert.equal(fetch.calls.length, 200, 'at most cap / cost calls reach X');
  assert.equal(out.filter((r) => r.status === 'fulfilled').length, 200);
  assert.ok(out.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'lookup_monthly_cap_reached'));
  assert.equal(l.spentThisMonth(), 2);
});

test('G2: a lookup that returned no user, or never reached X, gives its reservation back; a timeout keeps it', async () => {
  let mode = 'notfound';
  const fetch = async (url, init) => {
    if (mode === 'notfound') return new Response('{}', { status: 404 });
    if (mode === 'errors') return new Response(JSON.stringify({ errors: [{ title: 'Not Found Error' }] }));
    if (mode === 'down') return new Response('{}', { status: 503 });
    if (mode === 'refused') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    // 'slow': X never answers; the lookup's own timeout ends it.
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  };
  const l = createLookup({ bearer: 'T', fetch, capUsdPerMonth: 0.05, timeoutMs: 50 });
  await assert.rejects(l.byHandle('nobody'), { code: 'no_such_account' });
  mode = 'errors';
  await assert.rejects(l.byHandle('nobody2'), { code: 'no_such_account' });
  mode = 'down';
  await assert.rejects(l.byHandle('alice'), { code: 'x_lookup_failed' });
  mode = 'refused';
  await assert.rejects(l.byHandle('alice'), { code: 'x_lookup_failed' });
  assert.equal(l.spentThisMonth(), 0);
  mode = 'slow';
  const t0 = Date.now();
  await assert.rejects(l.byHandle('alice'), { code: 'x_lookup_failed' });
  assert.ok(Date.now() - t0 < 2000, 'the timeout ended it');
  assert.equal(l.spentThisMonth(), 0.01, 'X may have answered and billed: the reservation stays');
});

test('G2: at most maxInFlight calls to X at once; a few more wait; beyond that lookup_busy without reaching X', async () => {
  const fetch = slowX(someUsers(20));
  const l = createLookup({ bearer: 'T', fetch, maxInFlight: 4, maxWaiting: 2 });
  const running = Array.from({ length: 6 }, (_, i) => l.byHandle(`u${i}`));
  await tick();
  assert.equal(fetch.calls.length, 4);
  await assert.rejects(l.byHandle('u7'), { code: 'lookup_busy' });
  while (fetch.calls.length < 6) {
    fetch.release();
    await tick();
  }
  fetch.release();
  assert.deepEqual((await Promise.all(running)).map((u) => u.id), ['100', '101', '102', '103', '104', '105']);
  assert.equal(fetch.calls.length, 6);
  // Every call carries a timeout signal.
  assert.ok(fetch.calls.every((c) => c.signal instanceof AbortSignal));
});

test('G2: the month\'s spend survives a restart (statePath); an unreadable file counts as the cap used up', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'lookup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'lookup-spend.json');
  const now = () => Date.parse('2026-12-13T00:00:00Z');
  const users = someUsers(5);
  const first = createLookup({ bearer: 'T', fetch: fakeX(users), capUsdPerMonth: 0.03, statePath, now });
  for (const h of ['u0', 'u1']) await first.byHandle(h);
  const restarted = createLookup({ bearer: 'T', fetch: fakeX(users), capUsdPerMonth: 0.03, statePath, now });
  assert.equal(restarted.spentThisMonth(), 0.02);
  await restarted.byHandle('u2');
  await assert.rejects(restarted.byHandle('u3'), { code: 'lookup_monthly_cap_reached' });
  // Next month starts at zero again.
  assert.equal((await createLookup({ bearer: 'T', fetch: fakeX(users), capUsdPerMonth: 0.03, statePath, now: () => Date.parse('2027-01-01T00:00:00Z') }).byHandle('u3')).id, '103');
  writeFileSync(statePath, 'not json');
  const logs = [];
  const broken = createLookup({ bearer: 'T', fetch: fakeX(users), capUsdPerMonth: 0.03, statePath, now, log: (e) => logs.push(e.event) });
  await assert.rejects(broken.byHandle('u4'), { code: 'lookup_monthly_cap_reached' });
  assert.deepEqual(logs, ['lookup_spend_unreadable']);
});
