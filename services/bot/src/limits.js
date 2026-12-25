// Per-sender rate limit and daily caps. Serialisable so a restart does not reset a day's spend.
//
// "Spend" has two meanings and both are capped per UTC day:
//   - X API money: pay-per-use reads (mention reads, user reads) and writes (replies). Costs are config, in
//     micro-USD, because X's price list moves. Defaults: notes/bot-x-facts-2026-12-13.md (X pricing page and
//     changelog, checked 2026-12-12). Reads bill per resource returned, so an empty poll is charged nothing.
//   - Value requested through links: per sender and globally, ZEC in zats and USD in cents (a USD request is passed
//     through unconverted, design 3.4, so it is counted in its own unit). The bot moves no money; this caps how much
//     value it advertises per day (abuse/visibility guard), as the design asks.
// Per sender (design 4.4): replies of any kind 10 an hour; one help reply per UTC day; signed one-tap requests not yet
// confirmed ("open") 3 at once and 10 a UTC day. A request stops being open when the site says it was sent (the bot
// asks GET /requests/<post id> only when a sender is at a limit) or when it expires (24 h).
const HOUR = 60 * 60 * 1000;

export const DEFAULT_LIMITS = Object.freeze({
  perSenderPerHour: 10,
  perSenderDailyZats: 100_000_000n, // 1 ZEC
  globalDailyZats: 2_000_000_000n, // 20 ZEC
  // USD requests (signed mode only). $500 a sender a day and $10,000 for the site: about 0.7 and 14 ZEC at ZEC ≈ $725
  // (design 3.4, checked 2026-12-12), so in the same range as the ZEC caps above.
  perSenderDailyUsdCents: 50_000n,
  globalDailyUsdCents: 1_000_000n,
  openRequestsAtOnce: 3,
  openRequestsPerDay: 10,
  helpRepliesPerDay: 1,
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
    this.globalCents = BigInt(saved?.globalCents ?? 0);
    this.senderCents = new Map(Object.entries(saved?.senderCents ?? {}).map(([k, v]) => [k, BigInt(v)]));
    this.helps = new Map(Object.entries(saved?.helps ?? {})); // id -> help replies today (cleared with the day)
    // id -> [{ p: post id, e: expiry unix s, d: UTC day issued, sent?: true }]: signed requests, kept while live or today.
    this.requests = new Map(Object.entries(saved?.requests ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v : []]));
  }

  rollDay() {
    const d = utcDay(this.now());
    if (d !== this.day) {
      this.day = d;
      this.spentMicroUsd = 0;
      this.globalZats = 0n;
      this.senderZats.clear();
      this.globalCents = 0n;
      this.senderCents.clear();
      this.helps.clear();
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

  #hitsNow(senderId) {
    const t = this.now();
    return (this.senderHits.get(senderId) || []).filter((h) => t - h < HOUR);
  }

  /** An amount: a bigint (zats, as before) or { unit: 'zec', zats } / { unit: 'usd', cents }. */
  static #value(amount) {
    if (typeof amount === 'bigint') return { zats: amount, cents: 0n };
    if (amount?.unit === 'usd') return { zats: 0n, cents: amount.cents };
    return { zats: amount?.zats ?? 0n, cents: 0n };
  }

  /** @returns {{ok:true}|{ok:false, reason:string}} */
  checkReply(senderId, amount) {
    this.rollDay();
    const { zats, cents } = SpendGuard.#value(amount);
    if (this.#hitsNow(senderId).length >= this.l.perSenderPerHour) return { ok: false, reason: 'sender_rate_limited' };
    if ((this.senderZats.get(senderId) || 0n) + zats > this.l.perSenderDailyZats) return { ok: false, reason: 'sender_daily_cap' };
    if (this.globalZats + zats > this.l.globalDailyZats) return { ok: false, reason: 'global_daily_cap' };
    if ((this.senderCents.get(senderId) || 0n) + cents > this.l.perSenderDailyUsdCents) return { ok: false, reason: 'sender_daily_cap' };
    if (this.globalCents + cents > this.l.globalDailyUsdCents) return { ok: false, reason: 'global_daily_cap' };
    if (this.spentMicroUsd + this.l.replyCostMicroUsd > this.l.dailyBudgetMicroUsd) return { ok: false, reason: 'api_budget_exhausted' };
    return { ok: true };
  }

  commitReply(senderId, amount) {
    this.rollDay();
    const { zats, cents } = SpendGuard.#value(amount);
    const hits = this.#hitsNow(senderId);
    hits.push(this.now());
    this.senderHits.set(senderId, hits);
    if (zats) this.senderZats.set(senderId, (this.senderZats.get(senderId) || 0n) + zats);
    if (cents) this.senderCents.set(senderId, (this.senderCents.get(senderId) || 0n) + cents);
    this.globalZats += zats;
    this.globalCents += cents;
    this.spentMicroUsd += this.l.replyCostMicroUsd;
  }

  /** The help reply (design 1.2): one per sender per UTC day, inside the hourly reply limit and the budget. */
  checkHelp(senderId) {
    this.rollDay();
    if ((this.helps.get(senderId) || 0) >= this.l.helpRepliesPerDay) return { ok: false, reason: 'help_already_sent_today' };
    if (this.#hitsNow(senderId).length >= this.l.perSenderPerHour) return { ok: false, reason: 'sender_rate_limited' };
    if (this.spentMicroUsd + this.l.replyCostMicroUsd > this.l.dailyBudgetMicroUsd) return { ok: false, reason: 'api_budget_exhausted' };
    return { ok: true };
  }

  commitHelp(senderId) {
    this.helps.set(senderId, (this.helps.get(senderId) || 0) + 1);
    this.commitReply(senderId, 0n);
  }

  #liveRequests(senderId) {
    const nowS = Math.floor(this.now() / 1000);
    const list = (this.requests.get(senderId) || []).filter((r) => r.e > nowS || r.d === this.day);
    if (list.length) this.requests.set(senderId, list);
    else this.requests.delete(senderId);
    return list;
  }

  /** Signed requests of this sender that are neither sent nor expired: the ones the site might still be asked about. */
  openRequests(senderId) {
    this.rollDay();
    const nowS = Math.floor(this.now() / 1000);
    return this.#liveRequests(senderId).filter((r) => !r.sent && r.e > nowS);
  }

  /** Room for one more open request: 3 at once, 10 not confirmed today. */
  checkOpenRequests(senderId) {
    this.rollDay();
    const live = this.openRequests(senderId);
    if (live.length >= this.l.openRequestsAtOnce) return { ok: false, reason: 'open_requests_at_once' };
    const today = this.#liveRequests(senderId).filter((r) => r.d === this.day && !r.sent);
    if (today.length >= this.l.openRequestsPerDay) return { ok: false, reason: 'open_requests_daily' };
    return { ok: true };
  }

  commitRequest(senderId, postId, expiry) {
    this.rollDay();
    const list = this.#liveRequests(senderId);
    list.push({ p: postId, e: expiry, d: this.day });
    this.requests.set(senderId, list);
  }

  /** The sender never got this request's link: as if it had not been asked for. */
  undoRequest(senderId, postId, amount) {
    this.rollDay();
    const { zats, cents } = SpendGuard.#value(amount);
    const less = (a, b) => (a > b ? a - b : 0n);
    this.senderHits.set(senderId, this.#hitsNow(senderId).slice(0, -1));
    this.senderZats.set(senderId, less(this.senderZats.get(senderId) || 0n, zats));
    this.senderCents.set(senderId, less(this.senderCents.get(senderId) || 0n, cents));
    this.globalZats = less(this.globalZats, zats);
    this.globalCents = less(this.globalCents, cents);
    this.requests.set(senderId, (this.requests.get(senderId) || []).filter((r) => r.p !== postId));
  }

  /** The site says this request was sent (or is gone): it no longer counts as open. */
  markRequestDone(senderId, postId) {
    for (const r of this.requests.get(senderId) || []) if (r.p === postId) r.sent = true;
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
      globalCents: this.globalCents.toString(),
      senderCents: Object.fromEntries([...this.senderCents].map(([k, v]) => [k, v.toString()])),
      helps: Object.fromEntries(this.helps),
      requests: Object.fromEntries([...this.requests.keys()].map((k) => [k, this.#liveRequests(k)]).filter(([, v]) => v.length)),
    };
  }
}
