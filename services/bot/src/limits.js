// Per-sender rate limit and daily caps. Serialisable so a restart does not reset a day's spend.
//
// "Spend" has two meanings and both are capped per UTC day:
//   - X API money: pay-per-use reads (mention reads, user lookups) and writes (replies; a post with a URL is
//     the expensive one). Costs are config, in micro-USD, because X's price list moves.
//   - ZEC requested through send links: per sender and globally. The bot moves no ZEC; this caps how much
//     value it advertises per day (abuse/visibility guard), as the design asks.
const HOUR = 60 * 60 * 1000;

export const DEFAULT_LIMITS = Object.freeze({
  perSenderPerHour: 3,
  perSenderDailyZats: 100_000_000n, // 1 ZEC
  globalDailyZats: 2_000_000_000n, // 20 ZEC
  dailyBudgetMicroUsd: 5_000_000, // $5 / day of X API
  replyCostMicroUsd: 200_000, // $0.20: X API post containing a URL (design.html, checked 2026-12-01)
  readCostMicroUsd: 1_000, // $0.001 per post/user read
});

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

export class SpendGuard {
  constructor(limits = {}, { now = () => Date.now(), saved = null } = {}) {
    this.l = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
    this.day = saved?.day ?? utcDay(now());
    this.spentMicroUsd = saved?.spentMicroUsd ?? 0;
    this.globalZats = BigInt(saved?.globalZats ?? 0);
    this.senderZats = new Map(Object.entries(saved?.senderZats ?? {}).map(([k, v]) => [k, BigInt(v)]));
    this.senderHits = new Map(Object.entries(saved?.senderHits ?? {})); // id -> [ms timestamps]
  }

  rollDay() {
    const d = utcDay(this.now());
    if (d !== this.day) {
      this.day = d;
      this.spentMicroUsd = 0;
      this.globalZats = 0n;
      this.senderZats.clear();
    }
  }

  canRead() {
    this.rollDay();
    return this.spentMicroUsd + this.l.readCostMicroUsd <= this.l.dailyBudgetMicroUsd;
  }

  chargeReads(n) {
    this.rollDay();
    this.spentMicroUsd += n * this.l.readCostMicroUsd;
  }

  /** @returns {{ok:true}|{ok:false, reason:string}} */
  checkReply(senderId, zats) {
    this.rollDay();
    const t = this.now();
    const hits = (this.senderHits.get(senderId) || []).filter((h) => t - h < HOUR);
    if (hits.length >= this.l.perSenderPerHour) return { ok: false, reason: 'sender_rate_limited' };
    if ((this.senderZats.get(senderId) || 0n) + zats > this.l.perSenderDailyZats) return { ok: false, reason: 'sender_daily_cap' };
    if (this.globalZats + zats > this.l.globalDailyZats) return { ok: false, reason: 'global_daily_cap' };
    if (this.spentMicroUsd + this.l.replyCostMicroUsd > this.l.dailyBudgetMicroUsd) return { ok: false, reason: 'api_budget_exhausted' };
    return { ok: true };
  }

  commitReply(senderId, zats) {
    const t = this.now();
    const hits = (this.senderHits.get(senderId) || []).filter((h) => t - h < HOUR);
    hits.push(t);
    this.senderHits.set(senderId, hits);
    this.senderZats.set(senderId, (this.senderZats.get(senderId) || 0n) + zats);
    this.globalZats += zats;
    this.spentMicroUsd += this.l.replyCostMicroUsd;
  }

  toJSON() {
    const t = this.now();
    const hits = {};
    for (const [k, v] of this.senderHits) {
      const live = v.filter((h) => t - h < HOUR);
      if (live.length) hits[k] = live;
    }
    return {
      day: this.day,
      spentMicroUsd: this.spentMicroUsd,
      globalZats: this.globalZats.toString(),
      senderZats: Object.fromEntries([...this.senderZats].map(([k, v]) => [k, v.toString()])),
      senderHits: hits,
    };
  }
}
