// Fixed-window counter per key. In-memory: one process (limits reset on restart). `now` is injectable for tests.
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

  /** Give back one hit for `key` (a counted request that cost nothing). Never below zero: if the window rolled over
   *  since the hit, the new bucket may hold no hit of this request, and a refund must not lend a free one. */
  undo(key) {
    const b = this.buckets.get(key);
    if (b && b.count > 0) b.count -= 1;
  }

  /** Milliseconds until `key`'s current window ends (when its count resets), or 0 if it has no live window. */
  retryAfterMs(key) {
    const b = this.buckets.get(key);
    return b ? Math.max(0, b.start + this.windowMs - this.now()) : 0;
  }

  prune(t = this.now()) {
    for (const [k, b] of this.buckets) if (t - b.start >= this.windowMs) this.buckets.delete(k);
  }
}
