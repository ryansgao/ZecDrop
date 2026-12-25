// "Keep it with my X account" (BACKLOG D4; docs/KEEP.md): after a card opens, the claim page sweeps it into a fresh card
// sealed ONLY to the signed-in X id (no sender envelope, so nobody else can take it back) and sends that card's sealed
// public fields here. This store keeps them under an HMAC of the X id, and only a sign-in session of that same id can
// list them, so the recipient finds the card again on any device after an X sign-in.
//
// What is kept: the fragment `v=2&n=<t|r>&h=<birthday>&r=<envelope>`, nothing else. No amount, no sender, no proof, and
// never a card secret: the parser accepts exactly these keys (and `i=d` after n on a card kept by a Discord account), so a `key=` (a ZIP 324 secret), an `s=` envelope or
// any other key is refused (400 bad_keep), as is a request body with any field besides `link`. The envelope opens only
// through the key network for that X id (FORMAT-v1 section 3), so the store cannot open a card. A leak of the file alone
// shows how many cards some unknown ids keep and when (the owner tag is an HMAC under a key the file does not hold);
// with the key file too, which ids keep cards. Neither opens a card; the attestor's signing key beside them does (it can
// attest any X id), so the volume and its backups need that key's protection (docs/KEEP.md).
//
// Separate from the short-link store (src/drops.js) on purpose: different lifetime (no expiry: a kept card has no
// on-chain expiry and this is its store), different reader (a session of one id, not anyone with the id), different
// bounds. Shared design: content-addressed ids, write-once, append-only JSONL next to the attestor key, bounded.
// Unlike drops.jsonl, keeps.jsonl is never rewritten: a line that does not parse or match its id is skipped and logged,
// and stays in the file for an operator to look at. Nothing here deletes a kept card.
//
// Emptied cards: the owner's pages say when a kept card was spent (or holds money again), so that every device of the
// account lists it as empty and does not open it for a balance. It is the owner's own word, a label and nothing more: the
// card stays listed and opens as before, and the page that opens it reads the chain and corrects the label. A change is
// one more line, `{ id, o: owner, e: <unix ms it was emptied, or 0> }`; the last one counts.
//
//   id    = base64url(first 12 bytes of SHA-256(utf8("zecdrop-keep-v1") || 0x00 || utf8(fragment)))   16 characters
//   owner = hex(HMAC-SHA256(keep key, utf8("zecdrop-keep-owner-v1") || 0x00 || utf8(<numeric X id>)))
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { HEIGHT_RE, checkEnvelope } from './drops.js';
import { HttpError } from './http.js';
import { isAccountId } from './identity.js';

export const KEEP_ID_RE = /^[A-Za-z0-9_-]{16}$/;
/** A kept fragment is ~280 characters (`v=2&n=t&h=<10 digits>&r=<247>`); anything longer is not one. */
export const KEEP_MAX_LEN = 300;
export const KEEP_DEFAULTS = Object.freeze({
  maxEntries: 50_000, // ~20 MB at ~400 bytes a line
  perOwner: 200, // kept cards one X account can hold here
  perIp: { limit: 60, windowMs: 60 * 60 * 1000 },
  perOwnerDay: { limit: 50, windowMs: 24 * 60 * 60 * 1000 },
  perDay: { limit: 2_000, windowMs: 24 * 60 * 60 * 1000 },
  // How long an "empty" label holds against a page that still sees the money: the payment that spent the card may not be
  // in a block yet, and it can be mined for up to 120 blocks (50 min).
  emptyHoldMs: 60 * 60 * 1000,
});
/** Share of maxEntries at which the store logs `keeps_high_water` (on load, and once when a write reaches it). */
export const KEEP_HIGH_WATER = 0.8;

const KEYS = ['v', 'n', 'i', 'h', 'r'];
const NETWORKS = ['t', 'r']; // as for drops: mainnet sealed cards are refused everywhere (no gate yet)
const OWNER_RE = /^[0-9a-f]{64}$/;
const badKeep = () => new HttpError(400, 'bad_keep');

/**
 * Parses a kept card's fragment (with or without '#'), strictly: exactly v=2, n (t or r), h, r, in any order, each once,
 * with r a v=2 envelope whose U is a valid G2 point; and i=d when a Discord account keeps it. Returns the canonical
 * fragment (keys in the order v, n, i, h, r).
 * Throws HttpError 400 bad_keep otherwise.
 */
export function canonicalKeep(raw) {
  if (typeof raw !== 'string') throw badKeep();
  const frag = raw.replace(/^#/, '');
  if (frag.length === 0 || frag.length > KEEP_MAX_LEN) throw badKeep();
  const m = new Map();
  for (const kv of frag.split('&')) {
    const i = kv.indexOf('=');
    if (i <= 0) throw badKeep();
    const k = kv.slice(0, i);
    if (!KEYS.includes(k) || m.has(k)) throw badKeep();
    m.set(k, kv.slice(i + 1));
  }
  const link = Object.fromEntries(m);
  if (link.v !== '2' || !NETWORKS.includes(link.n) || !HEIGHT_RE.test(link.h ?? '')) throw badKeep();
  if (link.i !== undefined && link.i !== 'd') throw badKeep();
  try {
    checkEnvelope(link.r);
  } catch {
    throw badKeep();
  }
  return `v=2&n=${link.n}${link.i ? '&i=d' : ''}&h=${link.h}&r=${link.r}`;
}

/** The platform a canonical kept fragment is sealed for: 'd' (Discord) or 'x'. */
export const keepPlatform = (fragment) => (fragment.includes('&i=d&') ? 'd' : 'x');

/** The id of a canonical kept fragment (see top). */
export function keepId(fragment) {
  const h = sha256(concatBytes(utf8ToBytes('zecdrop-keep-v1'), new Uint8Array(1), utf8ToBytes(fragment)));
  return Buffer.from(h.subarray(0, 12)).toString('base64url');
}

/** The store's owner tag for an X id under `key` (see top). */
export function ownerTag(key, xId) {
  if (!isAccountId(xId)) throw new Error('bad x id');
  return bytesToHex(hmac(sha256, key, concatBytes(utf8ToBytes('zecdrop-keep-owner-v1'), new Uint8Array(1), utf8ToBytes(xId))));
}

/**
 * The keep key (32 random bytes) in a 0600 JSON file next to the attestor key, created on first start. Its own file, not
 * derived from the signing key: rotating the attestor key must not make every kept card unlistable. With `store` (the
 * keeps.jsonl path): a missing key file next to a store that holds cards is an error, never a new key, because a new key
 * would make every card in it unlistable for its owner while they still count toward the caps (a partial restore, a
 * file deleted by hand: restore the key file instead).
 */
export function loadOrCreateKeepKey(path, { store = null } = {}) {
  if (existsSync(path)) {
    const k = hexToBytes(JSON.parse(readFileSync(path, 'utf8')).keep_key);
    if (k.length !== 32) throw new Error('bad keep key file');
    return k;
  }
  if (store && existsSync(store) && readFileSync(store, 'utf8').trim()) {
    throw new Error(`the keep key ${path} is missing but ${store} holds kept cards: restore the key file from the same ` +
      'backup as the store (a new key would make every kept card in it unlistable)');
  }
  const k = randomBytes(32);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ keep_key: bytesToHex(k), note: 'HMAC key for the kept-card store (BACKLOG D4)' }) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  return k;
}

const positiveInt = (name, v) => {
  if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(`${name} must be a positive whole number, not ${String(v)}`);
  return v;
};

/**
 * Write-once, append-only store of kept cards: id -> { owner, fragment, t (created, unix ms) }. In memory, and appended
 * to a JSONL file when `path` is given. Bounded: at most `maxEntries` in all and `perOwner` per X id; no expiry.
 */
export class KeepStore {
  constructor({ path = null, key, maxEntries = KEEP_DEFAULTS.maxEntries, perOwner = KEEP_DEFAULTS.perOwner, now = () => Date.now(), log = () => {} } = {}) {
    if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error('KeepStore needs a 32-byte key');
    positiveInt('maxEntries', maxEntries);
    positiveInt('perOwner', perOwner);
    Object.assign(this, { path, key, maxEntries, perOwner, now, log, map: new Map(), owners: new Map(), torn: false });
    this.highWater = Math.ceil(maxEntries * KEEP_HIGH_WATER);
    if (path && existsSync(path)) {
      let skipped = 0;
      const text = readFileSync(path, 'utf8');
      // A crash during an append can leave a last line with no newline: the next write starts a new line, so the torn
      // line is skipped alone and never takes a new, acknowledged card with it.
      this.torn = text.length > 0 && !text.endsWith('\n');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const e = KeepStore.#entry(line);
        if (this.#label(line)) continue;
        if (e && !this.map.has(e.id)) this.#add(e.id, e);
        else if (!e) skipped += 1;
      }
      // Kept in the file as they are: an operator can look at them; nothing is rewritten away.
      if (skipped) log({ event: 'keeps_skipped_on_load', n: skipped });
      if (this.size >= this.highWater) log({ event: 'keeps_high_water', n: this.size, max: maxEntries });
    }
  }

  /** A stored line, checked: parses, canonical, id = its content's hash, owner a tag. Else null. */
  static #entry(line) {
    try {
      const o = JSON.parse(line);
      if (!KEEP_ID_RE.test(o?.id) || !OWNER_RE.test(o.o) || !Number.isSafeInteger(o.t)) return null;
      const f = canonicalKeep(o.f);
      return f === o.f && keepId(f) === o.id ? { id: o.id, owner: o.o, fragment: f, t: o.t } : null;
    } catch {
      return null;
    }
  }

  /** A stored "emptied" line of a card already loaded, applied: whether `line` was one. */
  #label(line) {
    try {
      const o = JSON.parse(line);
      const card = this.map.get(o?.id);
      if (!card || o.f !== undefined || o.o !== card.owner || !Number.isSafeInteger(o.e) || o.e < 0) return false;
      card.empty = o.e;
      return true;
    } catch {
      return false;
    }
  }

  /** One line to the file, before what it says counts. */
  #append(o) {
    if (!this.path) return;
    try {
      appendFileSync(this.path, (this.torn ? '\n' : '') + JSON.stringify(o) + '\n', { mode: 0o600 });
    } catch (err) {
      // A write that failed part-way (disk full, an I/O error) may have left part of a line: the next write starts a
      // new line, so that part is the only line lost, never the next, acknowledged card (at worst a blank line).
      this.torn = true;
      throw err;
    }
    this.torn = false;
  }

  #add(id, e) {
    this.map.set(id, { owner: e.owner, fragment: e.fragment, t: e.t, empty: 0 });
    const ids = this.owners.get(e.owner) ?? [];
    ids.push(id);
    this.owners.set(e.owner, ids);
  }

  get size() {
    return this.map.size;
  }

  /** How many cards `xId` keeps here. */
  count(xId) {
    return this.owners.get(ownerTag(this.key, xId))?.length ?? 0;
  }

  /** The cards `xId` keeps, newest first: [{ id, link, t, empty? }] (link = the canonical fragment; empty = since
   *  when it is, unix ms). Re-checked against ids. */
  list(xId) {
    const out = [];
    for (const id of this.owners.get(ownerTag(this.key, xId)) ?? []) {
      const e = this.map.get(id);
      if (e && keepId(e.fragment) === id) out.push({ id, link: e.fragment, t: e.t, ...(e.empty ? { empty: e.empty } : {}) });
    }
    return out.sort((a, b) => b.t - a.t);
  }

  /**
   * Labels a card `xId` keeps as empty, or as holding money again (refused quietly while the label is younger than
   * emptyHoldMs). Returns { empty, changed }: what the store now says. 404 for a card this account does not keep.
   * `mayWrite()` runs only before a line is written (the caller's limit; it throws).
   */
  setEmpty(xId, id, empty, mayWrite = () => {}) {
    const e = this.map.get(id);
    if (!e || e.owner !== ownerTag(this.key, xId)) throw new HttpError(404, 'keep_not_found');
    if (!!e.empty === empty || (!empty && this.now() - e.empty < KEEP_DEFAULTS.emptyHoldMs)) return { empty: !!e.empty, changed: false };
    mayWrite();
    const at = empty ? this.now() : 0;
    this.#append({ id, o: e.owner, e: at });
    e.empty = at;
    return { empty, changed: true };
  }

  /** Whether `xId` already keeps this canonical fragment here (a put of it would be a repeat). */
  holds(xId, fragment) {
    const have = this.map.get(keepId(fragment));
    return !!have && have.owner === ownerTag(this.key, xId) && have.fragment === fragment;
  }

  /**
   * Keeps a canonical fragment for `xId`. The same fragment again for the same id returns its id (created false); the
   * same fragment under another id, or a colliding id, is refused (409), never overwritten. 507 when full.
   */
  put(xId, fragment) {
    const owner = ownerTag(this.key, xId);
    const id = keepId(fragment);
    const have = this.map.get(id);
    if (have) {
      if (have.owner === owner && have.fragment === fragment) return { id, created: false };
      throw new HttpError(409, 'keep_id_taken');
    }
    if ((this.owners.get(owner)?.length ?? 0) >= this.perOwner) throw new HttpError(507, 'keeps_full_for_account');
    if (this.map.size >= this.maxEntries) throw new HttpError(507, 'store_full');
    const e = { owner, fragment, t: this.now() };
    // Written before it counts as kept: the page moves money into the card only after this answers.
    this.#append({ id, o: owner, f: fragment, t: e.t });
    this.#add(id, e);
    // Nothing expires here (docs/KEEP.md Bounds): an operator hears well before the store refuses every keep.
    if (this.size === this.highWater) this.log({ event: 'keeps_high_water', n: this.size, max: this.maxEntries });
    return { id, created: true };
  }
}
