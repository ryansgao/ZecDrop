// Fixed-window counter per key. In-memory: one process, dev mock. `now` is injectable for tests.
export class RateLimiter {
  constructor({ limit, windowMs, now = () => Date.now() }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.buckets = new Map();
  }

  /** Count one hit for `key`; returns true if it is within the limit. */
  hit(key) {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b || t - b.start >= this.windowMs) {
      b = { start: t, count: 0 };
      this.buckets.set(key, b);
    }
    if (this.buckets.size > 10_000) this.prune(t);
    b.count += 1;
    return b.count <= this.limit;
  }

  /** Whether one more hit for `key` would be within the limit, without counting it. */
  room(key) {
    const b = this.buckets.get(key);
    return !b || this.now() - b.start >= this.windowMs || b.count < this.limit;
  }

  prune(t = this.now()) {
    for (const [k, b] of this.buckets) if (t - b.start >= this.windowMs) this.buckets.delete(k);
  }
}
