// ZEC/USD quote (src/price.js, design 3.4): median of three public sources, refused with fewer than two fresh sources
// agreeing within 2%, a source older than 60 s never counts, cached 10 s, labelled on testnet. Sources are mocked: no
// test touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519.js';
import { SOURCES, TESTNET_LABEL, createPriceQuote, decide } from '../src/price.js';
import { createAttestor } from '../src/server.js';

const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);

/** A fake fetch answering each exchange in the shape it really uses (read live 2026-12-13). */
function exchanges({ kraken = 729.6, coinbase = 729.8, gecko = 729.5, geckoAgeS = 20, fail = [] } = {}, calls = []) {
  return async (url) => {
    calls.push(url);
    const name = SOURCES.find((s) => s.url === url)?.name;
    if (!name) throw new Error(`unexpected URL ${url}`);
    if (fail.includes(name)) throw new Error('down');
    if (name === 'kraken') {
      return Response.json({ error: [], result: { XZECZUSD: { a: [(kraken + 0.1).toFixed(5), '2', '2.000'], b: [(kraken - 0.1).toFixed(5), '1', '1.000'], c: ['730.0', '0.05'] } } });
    }
    if (name === 'coinbase') return Response.json({ ask: (coinbase + 0.15).toFixed(2), bid: (coinbase - 0.15).toFixed(2), price: '729.71', time: '2026-12-13T08:36:18Z' });
    return Response.json({ zcash: { usd: gecko, last_updated_at: Math.floor(T0 / 1000) - geckoAgeS } });
  };
}

test('rule: median of the agreeing fresh prices; stale and outliers never count; fewer than two agreeing is refused', () => {
  const at = T0;
  const r = (name, price, ageS = 0) => ({ name, price, atMs: at - ageS * 1000 });
  assert.equal(decide([r('a', 100), r('b', 101), r('c', 100.5)], at).price, 100.5);
  // One outlier (5% off): left out, median of the two others (their mean).
  const o = decide([r('a', 100), r('b', 101), r('c', 106)], at);
  assert.deepEqual([o.ok, o.price, o.used], [true, 100.5, ['a', 'b']]);
  assert.equal(o.sources.find((s) => s.name === 'c').why, 'disagrees');
  // 2% is the edge.
  assert.equal(decide([r('a', 100), r('b', 102)], at).ok, true);
  assert.equal(decide([r('a', 100), r('b', 102.1)], at).reason, 'sources_disagree');
  // Agreement is a spread: sources 3.8% apart never agree, even though both are within 2% of the middle one; of the
  // two pairs that do, the tighter is used.
  const spread = decide([r('a', 100), r('b', 101.9), r('c', 103.8)], at);
  assert.deepEqual([spread.ok, spread.used, spread.price], [true, ['b', 'c'], 102.85]);
  assert.equal(decide([r('a', 100), r('c', 103.8)], at).reason, 'sources_disagree');
  // All three disagree.
  assert.equal(decide([r('a', 100), r('b', 110), r('c', 121)], at).reason, 'sources_disagree');
  // Stale: older than 60 s never counts.
  const st = decide([r('a', 100), r('b', 100.2, 61), r('c', 100.1, 60)], at);
  assert.deepEqual([st.ok, st.used], [true, ['a', 'c']]);
  assert.equal(decide([r('a', 100), r('b', 100, 61), { name: 'c', error: 'unreachable' }], at).reason, 'too_few_fresh_sources');
  assert.equal(decide([r('a', 100), r('b', 100, -3600)], at).reason, 'too_few_fresh_sources', 'a timestamp far in the future');
  // A manipulated single market cannot move the quote: it is the outlier.
  assert.equal(decide([r('a', 729.6), r('b', 729.8), r('c', 900)], at).price, 729.7);
});

test('quote: three mocked exchanges -> median, testnet label, the sources it used; cached 10 s; one fetch for concurrent asks', async () => {
  const calls = [];
  const clock = { t: T0 };
  const q = createPriceQuote({ fetch: exchanges({}, calls), now: () => clock.t, networks: ['t'] });
  const [a, b] = await Promise.all([q.quote(), q.quote()]);
  assert.equal(calls.length, 3, 'concurrent askers share one round');
  assert.equal(a, b);
  assert.equal(a.status, 200);
  assert.equal(a.body.usd_per_zec, '729.6000');
  assert.deepEqual(a.body.used, ['kraken', 'coinbase', 'coingecko']);
  assert.equal(a.body.at, T0 / 1000);
  assert.equal(a.body.max_age_s, 60);
  assert.equal(a.body.testnet, true);
  assert.equal(a.body.label, TESTNET_LABEL);
  assert.deepEqual(a.body.sources.map((s) => [s.name, s.ok, s.price]), [['kraken', true, '729.6000'], ['coinbase', true, '729.8000'], ['coingecko', true, '729.5000']]);
  clock.t += 9_999;
  await q.quote();
  assert.equal(calls.length, 3, 'cached');
  clock.t += 1;
  await q.quote();
  assert.equal(calls.length, 6, 'refreshed after 10 s');
  const main = await createPriceQuote({ fetch: exchanges(), now: () => T0, networks: ['m'] }).quote();
  assert.equal(main.body.testnet, undefined);
  assert.equal(main.body.label, undefined);
});

test('quote: a down or stale source is left out; two down, or two that disagree, is a 503 refusal (cached 5 s)', async () => {
  const one = await createPriceQuote({ fetch: exchanges({ fail: ['coinbase'] }), now: () => T0 }).quote();
  assert.equal(one.status, 200);
  assert.deepEqual(one.body.used, ['kraken', 'coingecko']);
  assert.equal(one.body.usd_per_zec, '729.5500');
  // CoinGecko's public aggregate lags the books (83 s old in a live sample, 2026-12-13 09:43Z): it counts up to 180 s,
  // so three sources stay three; past that it is stale. The live books (Kraken, Coinbase) are read at fetch time.
  const lagging = await createPriceQuote({ fetch: exchanges({ geckoAgeS: 83 }), now: () => T0 }).quote();
  assert.deepEqual(lagging.body.used, ['kraken', 'coinbase', 'coingecko']);
  const stale = await createPriceQuote({ fetch: exchanges({ geckoAgeS: 181 }), now: () => T0 }).quote();
  assert.deepEqual(stale.body.used, ['kraken', 'coinbase']);
  assert.equal(stale.body.sources[2].why, 'stale');
  const calls = [];
  const clock = { t: T0 };
  const q = createPriceQuote({ fetch: exchanges({ fail: ['coinbase', 'kraken'] }, calls), now: () => clock.t });
  const r = await q.quote();
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'price_unavailable');
  assert.equal(r.body.reason, 'too_few_fresh_sources');
  await q.quote();
  assert.equal(calls.length, 3, 'a refusal is cached briefly too');
  clock.t += 5_000;
  await q.quote();
  assert.equal(calls.length, 6);
  const split = await createPriceQuote({ fetch: exchanges({ kraken: 700, coinbase: 730, gecko: 760 }), now: () => T0 }).quote();
  assert.equal(split.body.reason, 'sources_disagree');
  // Malformed answers (an error list, a crossed book, no timestamp) count as no price.
  const bad = createPriceQuote({
    now: () => T0,
    fetch: async (url) => {
      if (url.includes('kraken')) return Response.json({ error: ['EQuery:Unknown asset pair'], result: {} });
      if (url.includes('coinbase')) return Response.json({ ask: '700', bid: '800' });
      return Response.json({ zcash: { usd: 729 } });
    },
  });
  const b = await bad.quote();
  assert.equal(b.status, 503);
  assert.deepEqual(b.body.sources.map((s) => s.why), ['bad_response', 'bad_response', 'bad_response']);
});

test('GET /price/zec-usd on the attestor (our own API: the page keeps connect-src self); 503 when not configured', async () => {
  const start = async (price) => {
    const att = createAttestor({ mode: 'mock', signingKey: ed25519.utils.randomSecretKey(), now: () => T0, price });
    const server = att.server();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
  };
  const s = await start(createPriceQuote({ fetch: exchanges(), now: () => T0 }));
  try {
    const r = await fetch(`${s.base}/price/zec-usd`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal((await r.json()).usd_per_zec, '729.6000');
  } finally {
    s.close();
  }
  const d = await start(createPriceQuote({ fetch: exchanges({ fail: ['kraken', 'coinbase', 'coingecko'] }), now: () => T0 }));
  try {
    const r = await fetch(`${d.base}/price/zec-usd`);
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error, 'price_unavailable');
  } finally {
    d.close();
  }
  const off = await start(null);
  try {
    assert.equal((await (await fetch(`${off.base}/price/zec-usd`)).json()).error, 'price_not_configured');
  } finally {
    off.close();
  }
});
