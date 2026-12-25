// Short links (BACKLOG A3/A4, FORMAT-v1 section 2.2, docs/SHORT-LINKS.md): https://<site>/d/<id> stands for one v=2
// sealed link. The server keeps only the link's public fields (the envelopes, n, i, h, a, from, p): nothing here can open
// a card, which still needs the recipient's X sign-in and the key network.
//   id = base64url(first 12 bytes of SHA-256(utf8("zecdrop-drop-v1") || 0x00 || utf8(fragment)))   16 characters
// where `fragment` is the link's canonical fragment (keys in the builder's order v, n, i, h, r, s, a, from, p). The id is
// the content's own hash, so a stored copy that was changed no longer matches its id and is not served; whatever the
// server returns, the claim page still opens only what the envelopes' AEAD accepts (A1).
// GET /d/<id> answers HTML with the link-preview tags X reads (it never runs scripts) and a same-site refresh to
// /c#<fragment>, where the claim page takes over exactly as for the long link.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { equalBytes } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { HttpError } from './http.js';
import { isAccountId, isHandle, platformOf } from './identity.js';
import { senderProofMessage } from './sender.js';

export const DROP_ID_RE = /^[A-Za-z0-9_-]{16}$/;
/** Longest fragment stored: a v=2 link with both envelopes, a 15-character `from` and a sender proof is ~680. */
export const DROP_MAX_LEN = 1024;
export const DROP_DEFAULTS = Object.freeze({
  maxEntries: 20_000, // ~16 MB at ~800 bytes a line
  ttlDays: 365,
  perIp: { limit: 60, windowMs: 60 * 60 * 1000 },
  perDay: { limit: 2_000, windowMs: 24 * 60 * 60 * 1000 },
  // Reads of /d/<id> per visitor address: a flood guard only (a read is a map lookup and one signature check). A room
  // behind one NAT makes about two reads per card (the send page's check of a new short link, then the recipient's
  // open), and X's preview crawler reads every posted link from a few addresses, so 600 a minute is ~300 cards a minute.
  readPerIp: { limit: 600, windowMs: 60 * 1000 },
});

const KEYS = ['v', 'n', 'i', 'h', 'r', 's', 'a', 'from', 'p'];
const NETWORKS = ['t', 'r']; // mainnet sealed cards are refused everywhere (no gate yet)
export const HEIGHT_RE = /^(0|[1-9][0-9]{0,9})$/;
const AMOUNT_RE = /^(0|[1-9][0-9]{0,7})(\.[0-9]{1,8})?$/;
const FROM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FROM_D_RE = /^[A-Za-z0-9._-]{1,64}$/; // a Discord card's sender (i=d): usernames may hold dots
const ENV_RE = /^[A-Za-z0-9_-]{247}$/; // 185 bytes, base64url without padding
const PROOF_RE = /^(d?[1-9][0-9]{0,19})\.(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{86})$/;
const ENVELOPE_VERSION_META = 0x02;
const G2 = bls12_381.G2.Point;

const bad = () => new HttpError(400, 'bad_link');

/** A v=2 envelope: canonical base64url, 185 bytes, version 2, and U (bytes 17..113) a valid G2 point. */
export function checkEnvelope(s) {
  if (typeof s !== 'string' || !ENV_RE.test(s)) throw bad();
  const b = new Uint8Array(Buffer.from(s, 'base64url'));
  if (b.length !== 185 || Buffer.from(b).toString('base64url') !== s || b[0] !== ENVELOPE_VERSION_META) throw bad();
  try {
    const u = b.subarray(17, 113);
    const p = G2.fromBytes(u);
    p.assertValidity();
    if (p.is0() || !equalBytes(p.toBytes(true), u)) throw new Error();
  } catch {
    throw bad();
  }
}

/**
 * Parses a sealed link's fragment (with or without '#'), strictly, and returns its canonical form. Only v=2 links
 * (fields bound into the envelopes) on testnet or regtest, with a well-formed `p` if any: the send page makes exactly
 * these. Throws HttpError 400 bad_link otherwise.
 * @returns {{ fragment: string, fields: string, link: Record<string,string> }}  fields = without p (the proof digest's input)
 */
export function canonicalDrop(raw) {
  if (typeof raw !== 'string') throw bad();
  const frag = raw.replace(/^#/, '');
  if (frag.length === 0 || frag.length > DROP_MAX_LEN) throw bad();
  const m = new Map();
  for (const kv of frag.split('&')) {
    const i = kv.indexOf('=');
    if (i <= 0) throw bad();
    const k = kv.slice(0, i);
    if (!KEYS.includes(k) || m.has(k)) throw bad();
    m.set(k, kv.slice(i + 1));
  }
  const link = Object.fromEntries(m);
  if (link.v !== '2' || !NETWORKS.includes(link.n) || !HEIGHT_RE.test(link.h ?? '')) throw bad();
  if (link.i !== undefined && link.i !== 'd') throw bad(); // i=d: a Discord card; absent = X
  checkEnvelope(link.r);
  if (link.s !== undefined) checkEnvelope(link.s);
  if (link.a !== undefined && !AMOUNT_RE.test(link.a)) throw bad();
  if (link.from !== undefined && !(link.i === 'd' ? FROM_D_RE : FROM_RE).test(link.from)) throw bad();
  if (link.p !== undefined && !PROOF_RE.test(link.p)) throw bad();
  const parts = [];
  for (const k of KEYS.slice(0, -1)) if (link[k] !== undefined) parts.push(`${k}=${link[k]}`);
  const fields = parts.join('&');
  return { fragment: link.p !== undefined ? `${fields}&p=${link.p}` : fields, fields, link };
}

/** The short id of a canonical fragment (see top). */
export function dropId(fragment) {
  const h = sha256(concatBytes(utf8ToBytes('zecdrop-drop-v1'), new Uint8Array(1), utf8ToBytes(fragment)));
  return Buffer.from(h.subarray(0, 12)).toString('base64url');
}

/**
 * The sender a drop's preview may name: its proof (FORMAT-v1 section 2.1) verified with this attestor's own key and
 * mode, on testnet only (regtest has no attestor key on the claim page, so it never shows a checked sender there
 * either). Returns { xId, handle } or null. Never throws.
 */
export function checkedDropSender(drop, publicKey, mode) {
  try {
    const { link, fields } = drop;
    const m = link.p !== undefined ? PROOF_RE.exec(link.p) : null;
    const platform = link.i ?? 'x';
    // The proof is by an account of the card's own platform (packages/seal verifySenderProof).
    if (!m || link.n !== 't' || !isHandle(platform, link.from) || !isAccountId(m[1]) || platformOf(m[1]) !== platform) return null;
    const iat = Number(m[2]);
    const sig = new Uint8Array(Buffer.from(m[3], 'base64url'));
    if (!Number.isSafeInteger(iat) || sig.length !== 64 || Buffer.from(sig).toString('base64url') !== m[3]) return null;
    const msg = senderProofMessage(m[1], link.from, iat, sha256(utf8ToBytes(fields)), mode);
    return ed25519.verify(sig, msg, publicKey, { zip215: false }) ? { xId: m[1], handle: link.from } : null;
  } catch {
    return null;
  }
}


/**
 * The preview's words. A verified sender proof binds the link to the sender's X (or Discord) sign-in, so then the title names them;
 * with no verified proof the preview names no sender at all (a link's `from` is just text anyone can write). The amount
 * is left out: the post already hides it, and a stated amount is only what the link says until the card opens.
 */
const accountWord = (link) => (link.i === 'd' ? 'Discord account' : 'X account');

export function dropPreview(link, sender) {
  const who = sender ? `@${sender.handle.toLowerCase()}` : null;
  const account = accountWord(link);
  // "sent ZEC to one X account", not "sent you": the crawler and anyone who sees the post read this title.
  const title = who ? `${who} sent ZEC to one ${account}` : `ZEC for one ${account}`;
  // A link with a take-back copy (s) has a second reader: the account the sender chose for it. Nothing in the link proves
  // that account is the sender's own (a sender proof binds the copy's bytes, not whose it is), so it is not said (G2).
  const description = link.s !== undefined
    ? "Only that account, and the sender's take-back account, can open it. Claim it in your browser on ZecDrop."
    : 'Only that account can open it. Claim it in your browser on ZecDrop.';
  return { title, description };
}

/**
 * The /d page's own line under its heading (design Z2 G9): the preview's words with the amount the link carries, e.g.
 * "0.01 testnet ZEC for one X account". Only the page a person lands on says it; the preview tags X shows in the post
 * stay as dropPreview has them (D10). The link's `a` is checked by canonicalDrop (AMOUNT_RE); NETWORKS are test networks.
 */
export function dropPageLine(link, sender) {
  const zec = link.a !== undefined && AMOUNT_RE.test(link.a) ? `${link.a} ${link.n === 'm' ? 'ZEC' : 'testnet ZEC'}` : 'ZEC';
  return sender ? `@${sender.handle.toLowerCase()} sent ${zec} to one ${accountWord(link)}` : `${zec} for one ${accountWord(link)}`;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * Response headers for the /d pages: no script, image or frame of any kind; one style source, the site's own stylesheet
 * (/css/pages.css: served by the pages host, which is this page's origin because it forwards /d here).
 */
export const DROP_PAGE_HEADERS = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  // no-transform, as the pages' _headers: Cloudflare's Web Analytics injects its beacon script into proxied HTML unless
  // this is set (seen on /d 2026-12-12; the CSP blocked it, with a console error on every tap). H1 fix 15.
  'cache-control': 'no-store, no-transform',
  // HSTS (G2 review), as the pages' _headers: a browser that saw the site over https never loads it over plain http.
  'strict-transport-security': 'max-age=63072000',
});

const STYLESHEET = '<link rel="stylesheet" href="/css/pages.css">';

/** The visible part of every /d page: the site stylesheet's <main>, header and footer, as on the other pages. */
const dropBody = (inner) => `<body>
<main>
<header class="top"><a class="brand" href="/">ZecDrop</a><span class="pill-net">Testnet</span></header>
${inner}
<p class="foot">Test network: coins here (TAZ) have no value. Unaudited. <a href="https://github.com/ryansgao/ZecDrop" rel="noopener noreferrer">Source</a></p>
</main>
</body>`;

/** The page at /d/<id>: preview tags for X (Twitterbot reads the HTML it is sent), then a same-site refresh to /c. */
export function dropPage({ id, drop, sender, origin = null }) {
  const { title, description } = dropPreview(drop.link, sender);
  const target = `/c#${drop.fragment}`;
  const url = origin ? `${origin}/d/${id}` : null;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="ZecDrop">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
${url ? `<meta property="og:url" content="${esc(url)}">\n` : ''}<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta http-equiv="refresh" content="0; url=${esc(target)}">
${STYLESHEET}
</head>
${dropBody(`<h1>Your card is ready</h1>
<p class="sub">${esc(dropPageLine(drop.link, sender))}.</p>
<div class="actions"><a class="button primary" href="${esc(target)}">Open the card</a></div>`)}
</html>
`;
}

/** The page for an unknown or expired id: no refresh, and what to do instead. */
export function dropMissingPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ZecDrop: link not found</title>
${STYLESHEET}
</head>
${dropBody(`<h1>This link has expired</h1>
<p class="sub">Or it was mistyped. Ask the sender for the longer link.</p>
<div class="actions"><a class="button secondary" href="/">Go to ZecDrop</a></div>`)}
</html>
`;
}

/** The page for a /d read over the per-address limit: a page, not a JSON body (people and X's crawler land here). */
export function dropBusyPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ZecDrop: too many requests</title>
${STYLESHEET}
</head>
${dropBody(`<h1>Too many links opened</h1>
<p class="sub">Too many short links were opened from your network. Try again in a minute.</p>`)}
</html>
`;
}

const positiveInt = (name, v) => {
  if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(`${name} must be a positive whole number, not ${String(v)}`);
  return v;
};

/**
 * Write-once store of drops: id -> { fragment, t (created, unix ms) }. In memory, and appended to a JSONL file next to
 * the attestor key when `path` is given. Bounded: at most `maxEntries` live entries, each kept `ttlDays` from creation.
 * Loading never writes the file: a line whose id does not match its content, that does not parse or pass today's
 * checks, or that looks expired, is only left out of memory (counted in the log), so a code change or a wrong clock at
 * start cannot destroy entries. The file is rewritten only by a prune (the store full, expired entries removed); lines
 * left out on load for any reason other than expiry are carried over verbatim then, and so are lines that looked expired
 * at load but are within the ttl of the newest line the file held (a clock that was wrong at start and is still wrong at
 * the prune must not destroy them either; a line expired by the file's own newest time really is).
 */
export class DropStore {
  constructor({ path = null, maxEntries = DROP_DEFAULTS.maxEntries, ttlDays = DROP_DEFAULTS.ttlDays, now = () => Date.now(), log = () => {} } = {}) {
    // A bad bound would be silent and harmful: NaN entries never fill (no cap), a too-small ttl drops every older line.
    positiveInt('maxEntries', maxEntries);
    positiveInt('ttlDays', ttlDays);
    // unread: raw lines left out on load that a rewrite must keep. hidden: lines left out as expired, with their time.
    Object.assign(this, { path, maxEntries, ttlDays, ttlMs: ttlDays * 24 * 60 * 60 * 1000, now, log, map: new Map(), unread: [], hidden: [], torn: false });
    if (path && existsSync(path)) {
      let skipped = 0;
      let newest = -Infinity;
      const t = this.now();
      const text = readFileSync(path, 'utf8');
      // A crash during an append can leave a last line with no newline: the next write starts a new line, so the torn
      // line is skipped alone and never takes a new, acknowledged short link with it (as keeps.jsonl, src/keeps.js).
      this.torn = text.length > 0 && !text.endsWith('\n');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const e = this.#entry(line);
        if (!e) {
          skipped += 1;
          this.unread.push(line);
          continue;
        }
        newest = Math.max(newest, e.t);
        if (t - e.t >= this.ttlMs) this.hidden.push({ line, t: e.t });
        else this.map.set(e.id, { fragment: e.fragment, t: e.t });
      }
      const expired = this.hidden.length;
      if (skipped || expired) log({ event: 'drops_skipped_on_load', n: skipped, expired });
      // A prune carries over the hidden lines that the file's own newest time does not show as expired.
      this.hidden = this.hidden.filter((h) => newest - h.t < this.ttlMs).map((h) => h.line);
    }
  }

  /** A stored line, checked: parses, canonical, id = its content's hash. Else null. */
  #entry(line) {
    try {
      const o = JSON.parse(line);
      if (!DROP_ID_RE.test(o?.id) || !Number.isSafeInteger(o.t)) return null;
      const c = canonicalDrop(o.f);
      if (c.fragment !== o.f || dropId(c.fragment) !== o.id) return null;
      return { id: o.id, fragment: c.fragment, t: o.t };
    } catch {
      return null;
    }
  }

  #rewrite() {
    if (!this.path) return;
    const tmp = `${this.path}.tmp`;
    const kept = [...this.unread, ...this.hidden].map((line) => line + '\n').join('');
    const body = [...this.map].map(([id, e]) => JSON.stringify({ id, f: e.fragment, t: e.t }) + '\n').join('');
    writeFileSync(tmp, kept + body, { mode: 0o600 });
    renameSync(tmp, this.path);
    this.torn = false; // every line written whole, each ending in a newline
  }

  #prune() {
    const t = this.now();
    let n = 0;
    for (const [id, e] of this.map) if (t - e.t >= this.ttlMs) (this.map.delete(id), (n += 1));
    if (n) this.#rewrite();
  }

  get size() {
    return this.map.size;
  }

  /** The drop for `id`, re-checked against its id; null if unknown, expired or not matching. */
  get(id) {
    if (!DROP_ID_RE.test(id ?? '')) return null;
    const e = this.map.get(id);
    if (!e || this.now() - e.t >= this.ttlMs) return null;
    try {
      const c = canonicalDrop(e.fragment);
      return dropId(c.fragment) === id ? { ...c, t: e.t } : null;
    } catch {
      return null;
    }
  }

  /** Stores a canonical drop; the same content again returns its id (created false). 507 store_full when full. */
  put(drop) {
    const id = dropId(drop.fragment);
    const have = this.map.get(id);
    if (have) {
      if (have.fragment === drop.fragment) return { id, created: false };
      throw new HttpError(409, 'drop_id_taken'); // 96-bit collision: never overwrite
    }
    if (this.map.size >= this.maxEntries) this.#prune();
    if (this.map.size >= this.maxEntries) throw new HttpError(507, 'store_full');
    const e = { fragment: drop.fragment, t: this.now() };
    if (this.path) {
      try {
        appendFileSync(this.path, (this.torn ? '\n' : '') + JSON.stringify({ id, f: e.fragment, t: e.t }) + '\n', { mode: 0o600 });
      } catch (err) {
        // A write that failed part-way (disk full, an I/O error) may have left part of a line: the next write starts a
        // new line, so that part is the only line lost, never the next, acknowledged short link (at worst a blank line).
        this.torn = true;
        throw err;
      }
      this.torn = false;
    }
    this.map.set(id, e);
    return { id, created: true };
  }
}
