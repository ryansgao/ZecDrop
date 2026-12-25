// One-tap request status (FORMAT-v1 section 6.1; design docs/research/bot-design-2026-12.md 1.3, 7 privacy row).
// The bot's link https://<site>/r/<post id>#<signed request> carries the request in its fragment; this server sees it
// only when the sender's page marks it sent, to check the bot's signature with the pinned public key.
//
// A Discord request (rev 10) has `d<id>` in p, from and to: p is the id of the /zec command (its interaction id).
// Stored: post id -> { card short-link id, sent time, the request's expiry, when it was paid } and nothing else: no amount, no sender, no
// recipient. A record is deleted 7 days after the request's expiry. Until then a second send is refused (one use).
// Store file: requests.jsonl next to the attestor key (the same volume as drops.jsonl), append-only between prunes.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { ed25519 } from '@noble/curves/ed25519.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { DROP_ID_RE } from './drops.js';
import { isAccountId, isHandle, platformOf } from './identity.js';

export const REQUEST_TAG = 'zecdrop-request-v1';
export const REQUEST_TTL_SEC = 24 * 60 * 60;
export const REQUEST_KEEP_AFTER_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
export const REQUEST_DEFAULTS = Object.freeze({
  maxEntries: 50_000, // a record is ~90 bytes; the bot's own X budget allows a few hundred requests a day
  // Marks per X account: one per send, so an hour of 30 is far above use; reads per visitor as the short links'.
  perXIdHour: { limit: 30, windowMs: 60 * 60 * 1000 },
  readPerIp: { limit: 600, windowMs: 60 * 1000 },
});
const KEYS = ['v', 'n', 'p', 'from', 'to', 'h', 'a', 'u', 'e', 'sig'];
const ZEC_RE = /^(0|[1-9][0-9]{0,7})(\.[0-9]{0,7}[1-9])?$/;
const USD_RE = /^(0|[1-9][0-9]{0,7})(\.[0-9]?[1-9])?$/;
const EXP_RE = /^[1-9][0-9]{0,10}$/;
const SIG_RE = /^[A-Za-z0-9_-]{86}$/;
export const REQUEST_NETWORKS = Object.freeze(['t', 'r']);
/** services/bot/src/dev-key.js: its seed is published, so real mode refuses it (bin/attestor.mjs). */
export const DEV_BOT_REQUEST_PUBKEY = 'f777ef973cca713d8151acd04e6c082b1113c4c8307559a06c66a96efa327bdd';

export const requestMessage = (fields) => concatBytes(utf8ToBytes(REQUEST_TAG), new Uint8Array(1), utf8ToBytes(fields));

/**
 * Strict parse of a signed request fragment (with or without '#'): keys in the order v, n, p, from, to, h?, a, u, e,
 * sig, each once; canonical values. Returns { fields, sig, req } or null. Does not check the signature.
 */
export function parseRequest(raw) {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  const frag = raw.replace(/^#/, '');
  const m = new Map();
  for (const kv of frag.split('&')) {
    const i = kv.indexOf('=');
    if (i <= 0) return null;
    const k = kv.slice(0, i);
    if (!KEYS.includes(k) || m.has(k)) return null;
    m.set(k, kv.slice(i + 1));
  }
  const o = Object.fromEntries(m);
  if (o.v !== '1' || !REQUEST_NETWORKS.includes(o.n) || !isAccountId(o.p) || !isAccountId(o.from) || !isAccountId(o.to) || o.from === o.to) return null;
  // One platform per request: the post (or Discord command), the sender and the recipient all on X or all on Discord.
  const platform = platformOf(o.p);
  if (platformOf(o.from) !== platform || platformOf(o.to) !== platform) return null;
  if (o.h !== undefined && !isHandle(platform, o.h)) return null;
  if (!(o.u === 'zec' ? ZEC_RE : o.u === 'usd' ? USD_RE : null)?.test(o.a ?? '')) return null;
  if (!EXP_RE.test(o.e ?? '') || !SIG_RE.test(o.sig ?? '')) return null;
  const fields = `v=1&n=${o.n}&p=${o.p}&from=${o.from}&to=${o.to}${o.h !== undefined ? `&h=${o.h}` : ''}&a=${o.a}&u=${o.u}&e=${o.e}`;
  if (`${fields}&sig=${o.sig}` !== frag) return null;
  const sig = new Uint8Array(Buffer.from(o.sig, 'base64url'));
  if (sig.length !== 64 || Buffer.from(sig).toString('base64url') !== o.sig) return null;
  return { fields, sig, req: { n: o.n, p: o.p, from: o.from, to: o.to, h: o.h ?? null, a: o.a, u: o.u, e: Number(o.e) } };
}

/** The request when its signature verifies under the bot's pinned key (strict RFC 8032, as the bot's Node crypto). */
export function verifyRequest(botPublicKey, raw) {
  const p = parseRequest(raw);
  if (!p) return null;
  try {
    return ed25519.verify(p.sig, requestMessage(p.fields), botPublicKey, { zip215: false }) ? p.req : null;
  } catch {
    return null;
  }
}

/** Parses BOT_REQUEST_PUBKEY: 64 hex characters, a valid Ed25519 point. Throws otherwise. */
export function parseBotPublicKey(hex, name = 'BOT_REQUEST_PUBKEY') {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/.test(hex)) throw new Error(`${name} must be 64 lowercase hex characters (bin/request-keygen.mjs prints it)`);
  const pk = Uint8Array.from(Buffer.from(hex, 'hex'));
  try {
    ed25519.Point.fromBytes(pk);
  } catch {
    throw new Error(`${name} is not an Ed25519 public key`);
  }
  return pk;
}

const positiveInt = (name, v) => {
  if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(`${name} must be a positive whole number, not ${String(v)}`);
  return v;
};

/**
 * post id -> { c: card short-link id, t: sent (unix ms), x: request expiry (unix s)[, m: the sender's page saw the money
 * reach the card (unix ms)] }. A paid mark is a second line for the same post id; the last line wins. In memory, and in a JSONL file
 * when `path` is given (one line per mark, rewritten without the deleted records when a prune removes any). Lines that
 * do not parse are carried over verbatim (a code change must not destroy a "sent" mark); records past their expiry + 7
 * days are dropped from memory on load and from the file on the next prune.
 */
const rec = (e) => ({ c: e.c, t: e.t, x: e.x, ...(e.m !== undefined ? { m: e.m } : {}) });

export class RequestStore {
  constructor({ path = null, maxEntries = REQUEST_DEFAULTS.maxEntries, now = () => Date.now(), log = () => {} } = {}) {
    positiveInt('maxEntries', maxEntries);
    Object.assign(this, { path, maxEntries, now, log, map: new Map(), unread: [], torn: false, stale: 0 });
    if (path && existsSync(path)) {
      const text = readFileSync(path, 'utf8');
      this.torn = text.length > 0 && !text.endsWith('\n');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const e = RequestStore.#entry(line);
        if (!e) {
          this.unread.push(line);
          continue;
        }
        if (this.#gone(e)) this.stale += 1;
        else this.map.set(e.p, rec(e));
      }
      if (this.unread.length || this.stale) log({ event: 'requests_skipped_on_load', n: this.unread.length, expired: this.stale });
    }
  }

  static #entry(line) {
    try {
      const o = JSON.parse(line);
      if (!isAccountId(o?.p) || !DROP_ID_RE.test(o.c ?? '') || !Number.isSafeInteger(o.t) || !Number.isSafeInteger(o.x)) return null;
      if (o.m !== undefined && !Number.isSafeInteger(o.m)) return null;
      return { p: o.p, ...rec(o) };
    } catch {
      return null;
    }
  }

  #gone(e) {
    return this.now() >= e.x * 1000 + REQUEST_KEEP_AFTER_EXPIRY_MS;
  }

  get size() {
    return this.map.size;
  }

  /** Deletes records 7 days past their request's expiry; rewrites the file when it held any. Returns how many. */
  prune() {
    let n = 0;
    for (const [p, e] of this.map) if (this.#gone(e)) (this.map.delete(p), (n += 1));
    if ((n || this.stale) && this.path) {
      const tmp = `${this.path}.tmp`;
      const body = [...this.map].map(([p, e]) => JSON.stringify({ p, ...rec(e) }) + '\n').join('');
      writeFileSync(tmp, this.unread.map((l) => l + '\n').join('') + body, { mode: 0o600 });
      renameSync(tmp, this.path);
      this.torn = false;
      if (n + this.stale) this.log({ event: 'requests_pruned', n: n + this.stale, left: this.map.size });
      this.stale = 0;
    }
    return n;
  }

  /** { card, sent[, paid] } for a sent request still kept, else null. */
  get(postId) {
    const e = this.map.get(postId);
    if (!e || this.#gone(e)) return null;
    return { card: e.c, sent: e.t, ...(e.m !== undefined ? { paid: e.m } : {}) };
  }

  /**
   * Marks a request sent, once. The same card again answers { created: false } (a page retrying after a lost answer);
   * any other card is 409 request_already_sent. 507 store_full when full after a prune.
   */
  markSent(postId, card, expiry) {
    const have = this.get(postId);
    if (have) {
      if (have.card === card) return { created: false, card };
      return { conflict: true, card: have.card };
    }
    if (this.map.size >= this.maxEntries) this.prune();
    if (this.map.size >= this.maxEntries) return { full: true };
    this.#write(postId, { c: card, t: this.now(), x: expiry });
    return { created: true, card };
  }

  /** Marks a sent request's card paid, once (a repeat changes nothing). False when that card is not this request's. */
  markPaid(postId, card) {
    const have = this.get(postId);
    if (!have || have.card !== card) return false;
    if (have.paid === undefined) this.#write(postId, { ...this.map.get(postId), m: this.now() });
    return true;
  }

  #write(postId, e) {
    if (this.path) {
      try {
        appendFileSync(this.path, (this.torn ? '\n' : '') + JSON.stringify({ p: postId, ...e }) + '\n', { mode: 0o600 });
      } catch (err) {
        this.torn = true;
        throw err;
      }
      this.torn = false;
    }
    this.map.set(postId, e);
  }
}
