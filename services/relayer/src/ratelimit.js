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

  /** Start of `key`'s current window (read right after `hit`, it names the window that hit was counted in). */
  windowStart(key) {
    return this.buckets.get(key)?.start ?? null;
  }

  /** Give back one hit for `key` (a counted request that cost nothing), only while `start` (windowStart right after
   *  that hit) is still the current window: once the window has rolled over, the hit is already gone with the old
   *  window, and taking one from the new window would lend a free hit. */
  undo(key, start) {
    const b = this.buckets.get(key);
    if (b && b.start === start && b.count > 0) b.count -= 1;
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
