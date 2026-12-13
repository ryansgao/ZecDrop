// ZEC/USD quote for the one-tap confirm page (design docs/research/bot-design-2026-12.md 3.4). The page keeps
// connect-src 'self' and asks only this route; the server asks the exchanges.
//
// Sources (public, no key; response shapes read live 2026-12-13):
//   kraken     GET https://api.kraken.com/0/public/Ticker?pair=ZECUSD      mid of best ask a[0] / bid b[0] (live book)
//   coinbase   GET https://api.exchange.coinbase.com/products/ZEC-USD/ticker  mid of ask / bid (live book)
//   coingecko  GET https://api.coingecko.com/api/v3/simple/price?ids=zcash&vs_currencies=usd&include_last_updated_at=true
//              usd, as of last_updated_at (an aggregate that can lag the books by a minute)
// Rule: a source's price counts only if it is at most 60 s old (its own timestamp when it gives one, else the time we
// fetched it); CoinGecko's public aggregate, which updates about once a minute and was 83 s old in a live sample
// (2026-12-13 09:43Z), counts up to 180 s (its maxAgeMs), so the quote normally rests on three sources, not two. The
// 2% agreement with the live books still holds it to them. Fresh prices "agree" when the highest of them is at most 2% above the lowest: the largest such group
// is used (ties: the tighter one), and with fewer than two in it the quote is refused (503 price_unavailable). The
// quote is the median of that group (for two, their mean). A stale, failing or outlying source is left out, never
// averaged in. A quote is cached 10 s; concurrent askers share one fetch.
// Testnet: TAZ has no price, so the answer is the mainnet ZEC price with a label saying testnet coins are worth nothing.
export const PRICE_DEFAULTS = Object.freeze({ maxAgeMs: 60_000, agreeRatio: 0.02, cacheMs: 10_000, refusalCacheMs: 5_000, timeoutMs: 4_000 });
export const TESTNET_LABEL = 'Testnet coins, priced as if they were ZEC. They are worth nothing.';

const num = (v) => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 && n < 1e7 ? n : null;
};
const mid = (a, b) => (num(a) !== null && num(b) !== null && num(b) <= num(a) ? (num(a) + num(b)) / 2 : null);

/** Each: { name, url, read(json, fetchedAtMs) -> { price, atMs } | null }. */
export const SOURCES = Object.freeze([
  {
    name: 'kraken',
    url: 'https://api.kraken.com/0/public/Ticker?pair=ZECUSD',
    read(j, at) {
      if (!Array.isArray(j?.error) || j.error.length) return null;
      const t = j?.result?.XZECZUSD;
      const price = mid(t?.a?.[0], t?.b?.[0]);
      return price === null ? null : { price, atMs: at };
    },
  },
  {
    name: 'coinbase',
    url: 'https://api.exchange.coinbase.com/products/ZEC-USD/ticker',
    read(j, at) {
      const price = mid(j?.ask, j?.bid);
      return price === null ? null : { price, atMs: at };
    },
  },
  {
    name: 'coingecko',
    maxAgeMs: 180_000,
    url: 'https://api.coingecko.com/api/v3/simple/price?ids=zcash&vs_currencies=usd&include_last_updated_at=true',
    read(j) {
      const price = num(j?.zcash?.usd);
      const s = j?.zcash?.last_updated_at;
      return price === null || !Number.isSafeInteger(s) ? null : { price, atMs: s * 1000 };
    },
  },
]);

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Pure rule (exported for tests): readings [{ name, price, atMs } | { name, error }] at `nowMs` -> quote or refusal.
 * @returns {{ ok: true, price: number, used: string[], sources: object[] } | { ok: false, reason: string, sources: object[] }}
 */
export function decide(readings, nowMs, { maxAgeMs = PRICE_DEFAULTS.maxAgeMs, agreeRatio = PRICE_DEFAULTS.agreeRatio } = {}) {
  const sources = readings.map((r) => {
    if (r.error || r.price == null) return { name: r.name, ok: false, why: r.error || 'no_price' };
    const age = nowMs - r.atMs;
    if (age > (r.maxAgeMs ?? maxAgeMs)) return { name: r.name, ok: false, why: 'stale', price: r.price, age_s: Math.round(age / 1000) };
    if (age < -maxAgeMs) return { name: r.name, ok: false, why: 'from_the_future', price: r.price }; // a clock far off
    return { name: r.name, ok: true, price: r.price, age_s: Math.max(0, Math.round(age / 1000)) };
  });
  const fresh = sources.filter((s) => s.ok);
  if (fresh.length < 2) return { ok: false, reason: 'too_few_fresh_sources', sources };
  // The largest group of fresh prices spanning at most agreeRatio (ties: the smaller span).
  const sorted = [...fresh].sort((a, b) => a.price - b.price);
  let agree = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1].price <= sorted[i].price * (1 + agreeRatio)) j += 1;
    const g = sorted.slice(i, j + 1);
    const span = (x) => x.at(-1).price / x[0].price;
    if (g.length > agree.length || (g.length === agree.length && g.length && span(g) < span(agree))) agree = g;
  }
  agree = fresh.filter((s) => agree.includes(s)); // back to source order
  for (const s of fresh) if (!agree.includes(s)) Object.assign(s, { ok: false, why: 'disagrees' });
  if (agree.length < 2) return { ok: false, reason: 'sources_disagree', sources };
  return { ok: true, price: median(agree.map((s) => s.price)), used: agree.map((s) => s.name), sources };
}

/**
 * @param {object} o
 * @param {Function} o.fetch       injected (tests never touch the network)
 * @param {string[]} o.networks    the deployment's networks: without 'm' the answer carries the testnet label
 */
export function createPriceQuote({ fetch = globalThis.fetch, now = () => Date.now(), sources = SOURCES, networks = ['t'], log = () => {}, ...opts } = {}) {
  const o = { ...PRICE_DEFAULTS, ...opts };
  let cached = null; // { body, status, untilMs }
  let inflight = null;

  async function readOne(src) {
    try {
      const r = await fetch(src.url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(o.timeoutMs) });
      if (!r.ok) return { name: src.name, error: `http_${r.status}` };
      const at = now();
      const got = src.read(await r.json(), at);
      return got ? { name: src.name, ...got, ...(src.maxAgeMs ? { maxAgeMs: src.maxAgeMs } : {}) } : { name: src.name, error: 'bad_response' };
    } catch {
      return { name: src.name, error: 'unreachable' };
    }
  }

  async function compute() {
    const readings = await Promise.all(sources.map(readOne));
    const t = now();
    const d = decide(readings, t, o);
    const sourcesOut = d.sources.map(({ name, ok, price, age_s, why }) => ({ name, ok, ...(price != null ? { price: price.toFixed(4) } : {}), ...(age_s != null ? { age_s } : {}), ...(why ? { why } : {}) }));
    if (!d.ok) {
      log({ event: 'price_refused', reason: d.reason, sources: sourcesOut.map((s) => `${s.name}:${s.ok ? 'ok' : s.why}`).join(',') });
      return { status: 503, body: { error: 'price_unavailable', reason: d.reason, sources: sourcesOut }, untilMs: t + o.refusalCacheMs };
    }
    const testnet = !networks.includes('m');
    const body = {
      pair: 'ZEC-USD',
      usd_per_zec: d.price.toFixed(4),
      at: Math.floor(t / 1000),
      max_age_s: Math.floor(o.maxAgeMs / 1000),
      used: d.used,
      sources: sourcesOut,
      ...(testnet ? { testnet: true, label: TESTNET_LABEL } : {}),
    };
    return { status: 200, body, untilMs: t + o.cacheMs };
  }

  return {
    /** @returns {Promise<{ status: 200|503, body: object }>} */
    async quote() {
      if (cached && now() < cached.untilMs) return cached;
      inflight ??= compute().finally(() => (inflight = null));
      cached = await inflight;
      return cached;
    },
  };
}
