// Per-sender rate limit and daily caps. Serialisable so a restart does not reset a day's spend.
//
// "Spend" has two meanings and both are capped per UTC day:
//   - X API money: pay-per-use reads (mention reads, user reads) and writes (replies). Costs are config, in
//     micro-USD, because X's price list moves. Defaults: notes/bot-x-facts-2026-12-13.md (X pricing page and
//     changelog, checked 2026-12-12). Reads bill per resource returned, so an empty poll is charged nothing.
//   - ZEC requested through send links: per sender and globally. The bot moves no ZEC; this caps how much
//     value it advertises per day (abuse/visibility guard), as the design asks.
const HOUR = 60 * 60 * 1000;

export const DEFAULT_LIMITS = Object.freeze({
  perSenderPerHour: 3,
  perSenderDailyZats: 100_000_000n, // 1 ZEC
  globalDailyZats: 2_000_000_000n, // 20 ZEC
  dailyBudgetMicroUsd: 5_000_000, // $5 / day of X API
  // Summoned reply with a link: $0.01 per X's announcement (changelog 2026-04-16: "summoned replies remain $0.01").
  // The pricing table lists only "Post: Create (with URL) $0.200"; set BOT_REPLY_COST_USD=0.20 until a live reply
  // settles it (design section 8, Q1).
  replyCostMicroUsd: 10_000,
  // "User: Read $0.010 per resource": a handle lookup, and each user object X includes with a mention page
  // (expansions=author_id,in_reply_to_user_id; whether those bill is unpriced in the docs, so counted until a live
  // check says otherwise).
  userReadCostMicroUsd: 10_000,
  // GET /2/users/{id}/mentions: $0.001 per post only when the bot account owns the developer app ("Owned Reads"),
  // else "Posts: Read $0.005". Default is the higher one; X_BOT_OWNS_APP=1 picks the owned price.
  mentionReadCostMicroUsd: 5_000,
});

export const OWNED_MENTION_READ_MICRO_USD = 1_000;
// X's smallest mentions page (max_results 5..100).
export const MIN_MENTION_PAGE = 5;
// One poll may spend at most this share of the day on reads, so a flood of mentions takes many polls (minutes, in the
// logs) rather than one 15 s poll to use up the day. Never less than one minimum page.
const POLL_SHARE_OF_DAY = 0.1;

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

  get limits() {
    return this.l;
  }

  canSpend(microUsd) {
    this.rollDay();
    return this.spentMicroUsd + microUsd <= this.l.dailyBudgetMicroUsd;
  }

  /** Worst-case read cost of one mention: the post plus both user objects its expansions can bring (author, reply-to). */
  get worstMentionMicroUsd() {
    return this.l.mentionReadCostMicroUsd + 2 * this.l.userReadCostMicroUsd;
  }

  /**
   * How many mentions the next poll may read, priced at the worst case, so the poll can never take the day past its
   * budget: what is left today, and at most a tenth of the day per poll (never less than one minimum page).
   */
  readAllowance() {
    this.rollDay();
    const per = this.worstMentionMicroUsd;
    if (per <= 0) return Infinity;
    const left = this.l.dailyBudgetMicroUsd - this.spentMicroUsd;
    const perPoll = Math.max(Math.floor(this.l.dailyBudgetMicroUsd * POLL_SHARE_OF_DAY), MIN_MENTION_PAGE * per);
    return Math.max(0, Math.floor(Math.min(left, perPoll) / per));
  }

  /** Enough left for one minimum mention page at the worst case: else the bot does not poll at all. */
  canRead() {
    return this.readAllowance() >= MIN_MENTION_PAGE;
  }

  charge(microUsd) {
    this.rollDay();
    this.spentMicroUsd += microUsd;
  }

  /** One mention page: posts returned + user objects X included with them. An empty page costs nothing. */
  chargeMentionPage({ posts = 0, includedUsers = 0 } = {}) {
    this.charge(posts * this.l.mentionReadCostMicroUsd + includedUsers * this.l.userReadCostMicroUsd);
  }

  chargeUserRead() {
    this.charge(this.l.userReadCostMicroUsd);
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
