// Fixed-window counter per key. In-memory: one process, dev mock. `now` is injectable for tests.
export class RateLimiter {
  constructor({ limit, windowMs, now = () => Date.now() }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.buckets = new Map();
  }

  /** Count `n` hits (default one) for `key`; returns true if they are within the limit. */
  hit(key, n = 1) {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b || t - b.start >= this.windowMs) {
      b = { start: t, count: 0 };
      this.buckets.set(key, b);
    }
    if (this.buckets.size > 10_000) this.prune(t);
    b.count += n;
    return b.count <= this.limit;
  }

  /** Whether `n` more hits (default one) for `key` would be within the limit, without counting them. */
  room(key, n = 1) {
    const b = this.buckets.get(key);
    const used = !b || this.now() - b.start >= this.windowMs ? 0 : b.count;
    return used + n <= this.limit;
  }

  prune(t = this.now()) {
    for (const [k, b] of this.buckets) if (t - b.start >= this.windowMs) this.buckets.delete(k);
  }
}
