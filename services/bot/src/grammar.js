// Strict mention grammar (docs/research/bot-design-2026-12.md section 1.2; FORMAT-v1 section 6).
//
//   post      := … MENTION command [anything ignored]
//   MENTION   := exactly one "@<bot>" in the visible text (display_text_range)
//   command   := [verb] part part?          each part at most once, parts in either order
//   verb      := send | give | tip | pay    (case-insensitive)
//   part      := amount | recipient | "to" recipient
//   recipient := "@" [A-Za-z0-9_]{1,15}     whole token; not the bot
//   amount    := zec | usd
//   zec       := NUM [unit] | NUM unit-glued | unit NUM       unit := zec | zcash | taz (case-insensitive)
//   usd       := "$" NUM | NUM "$" | NUM ("usd" | "dollar" | "dollars"), glued or apart   (NUM with at most 2 decimals)
//   NUM       := (0|[1-9][0-9]{0,7})(\.[0-9]{1,8})?           (amount.js)
//
// "Strict" means it accepts a few spellings of the same three things and never guesses:
//   - Only the first WINDOW (5) whitespace-separated tokens after the mention are looked at. The command is read from
//     the front; the first token that is not part of it ends it. Command tokens are ASCII by construction (every
//     accepted form is an ASCII pattern), so full-width digits or look-alike letters never form a command.
//   - USD forms ($10, 10$, 10 usd, 10usd, 10 dollars; at most 2 decimals) are read only with { usd: true }, which the
//     bot sets when it signs one-tap requests (design 1.3, 3.4: the dollar figure passes through unchanged and the
//     confirm page quotes it). Without it they are REJECTED (usd_not_supported): the /s fallback link carries ZEC only,
//     and the bot never guesses a price. A currency sign fixes the unit: "$10 zcash" is $10; "$10 zec" / "$10 taz" is a
//     conflict (bad_amount).
//   - Rejected (silently, by the caller): two amounts, two recipients, a malformed "@…" or amount in the command,
//     commas, exponents, signs, k/m suffixes, non-ASCII digits, bounds, and — after the command ends — any recipient-
//     or amount-like token left in the window (e.g. "@zecdrop 0.05 for @carol": carol is not silently dropped).
//   - Everything past the window is ignored. Nothing from the post is ever echoed back.
// "Visible text" = the post's text from the start of display_text_range when X supplies it, so the auto-prefixed reply
// mentions (e.g. "@zecdrop" when someone replies to the bot) never count as a summons. The range's END is not used:
// X v2 text is HTML-escaped (&amp; &lt; &gt;) and the range may count the unescaped text, so an end cut could fall
// inside the command ("1.25" read as "1"). What lies past the end is attachment/quote URLs, which never parse as
// command parts. The start is safe either way: the hidden prefix is only "@handle " mentions, which hold no "&<>".
import { formatUsdCents, formatZec, parseUsdCents, parseZec } from './amount.js';

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
export const WINDOW = 5;
const VERBS = new Set(['send', 'give', 'tip', 'pay']);
const ZEC_UNITS = new Set(['zec', 'zcash', 'taz']);
const USD_UNITS = new Set(['usd', 'dollar', 'dollars']);
// A number with an optional glued unit: "0.5", "0.5zec", "10usd". The number part is checked by parseZec.
const NUM_UNIT_RE = /^([0-9][0-9.]*)([a-z]+)?$/;

export function visibleText(text, displayRange) {
  if (!Array.isArray(displayRange) || displayRange.length !== 2) return text;
  const cps = Array.from(text); // X ranges count Unicode code points
  return cps.slice(displayRange[0]).join(''); // start only: see the header
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** "$10" / "10$" (+ an optional "zcash" after it, which the sign overrides; "zec"/"taz" after it conflict). */
function readDollarSign(lo, next) {
  const m = /^\$([0-9][0-9.]*)$/.exec(lo) ?? /^([0-9][0-9.]*)\$$/.exec(lo);
  const cents = m ? parseUsdCents(m[1]) : null;
  if (cents === null) return { kind: 'bad', used: 1, usd: true }; // "$", "$1,000", "$1.505", "$$5"
  if (next === 'zcash') return { kind: 'usd', cents, used: 2 };
  if (next === 'zec' || next === 'taz') return { kind: 'bad', used: 2, usd: true };
  return { kind: 'usd', cents, used: 1 };
}

/**
 * Reads an amount starting at tokens[i].
 * @returns {null | {kind:'zec', zats:bigint, used:number} | {kind:'usd', cents:bigint, used:number} | {kind:'bad', used:number, usd?:true}}
 *   null = this token does not look like an amount at all. usd:true on a bad one = it was written as dollars.
 */
export function readAmount(tokens, i) {
  const t = tokens[i];
  if (t === undefined) return null;
  const lo = t.toLowerCase();
  const next = tokens[i + 1]?.toLowerCase();
  if (lo.includes('$')) return readDollarSign(lo, next); // $10, 10$, $10.50, $ alone
  if (ZEC_UNITS.has(lo)) {
    // "zec 0.5"
    if (next === undefined || !/^[0-9]/.test(next)) return null;
    const zats = parseZec(next);
    return zats === null ? { kind: 'bad', used: 2 } : { kind: 'zec', zats, used: 2 };
  }
  if (!/^[0-9]/.test(lo)) return null;
  const m = NUM_UNIT_RE.exec(lo);
  if (!m) return { kind: 'bad', used: 1 }; // 1,000  1e3  0x10  10k  0.5-
  const [, num, glued] = m;
  const usd = (used) => {
    const cents = parseUsdCents(num);
    return cents === null ? { kind: 'bad', used, usd: true } : { kind: 'usd', cents, used };
  };
  if (glued !== undefined && USD_UNITS.has(glued)) return usd(1);
  if (glued !== undefined && !ZEC_UNITS.has(glued)) return { kind: 'bad', used: 1 }; // 10k, 5m, 1e3
  const zats = parseZec(num);
  if (zats === null) return { kind: 'bad', used: 1 };
  if (glued !== undefined) return { kind: 'zec', zats, used: 1 };
  if (next !== undefined && USD_UNITS.has(next)) return usd(2);
  if (next !== undefined && ZEC_UNITS.has(next)) return { kind: 'zec', zats, used: 2 };
  return { kind: 'zec', zats, used: 1 };
}

/** A token left in the window after the command that a reader could take as part of it. */
function looksLikePart(tokens, j) {
  const t = tokens[j];
  return t.startsWith('@') || t.startsWith('＠') /* full-width @ */ || readAmount(tokens, j) !== null;
}

/**
 * usd: read dollar amounts (the signed-request mode); minUsdCents / maxUsdCents bound them.
 * @returns {{ok:true, unit:'zec', zats:bigint, amount:string, handle:string|null}
 *         | {ok:true, unit:'usd', cents:bigint, amount:string, handle:string|null} | {ok:false, reason:string}}
 */
export function parseCommand(text, { botHandle, displayRange, minZats, maxZats, usd = false, minUsdCents = 100n, maxUsdCents = 50_000n }) {
  if (typeof text !== 'string' || text.length > 10_000) return { ok: false, reason: 'no_text' };
  if (!HANDLE_RE.test(botHandle)) throw new Error('bad bot handle');
  const fail = (reason) => ({ ok: false, reason });
  const t = visibleText(text, displayRange);
  const mentionRe = new RegExp(`(?<![A-Za-z0-9_@])@${escapeRe(botHandle)}(?![A-Za-z0-9_])`, 'gi');
  const hits = [...t.matchAll(mentionRe)];
  if (hits.length === 0) return fail('not_summoned');
  if (hits.length > 1) return fail('ambiguous_multiple_commands');

  const rest = t.slice(hits[0].index + hits[0][0].length);
  if (!/^\s/.test(rest)) return fail('no_amount');
  const tokens = rest.trim().split(/\s+/).filter(Boolean).slice(0, WINDOW);

  let i = 0;
  if (tokens[0] !== undefined && VERBS.has(tokens[0].toLowerCase())) i = 1;
  let amt = null; // { kind: 'zec', zats } | { kind: 'usd', cents }
  let handle = null;
  const takeHandle = (tok) => {
    const h = tok.slice(1);
    if (!HANDLE_RE.test(h) || h.toLowerCase() === botHandle.toLowerCase()) return 'bad_handle';
    if (handle !== null) return 'two_recipients';
    handle = h;
    return null;
  };
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.toLowerCase() === 'to' && tokens[i + 1]?.startsWith('@')) {
      const err = takeHandle(tokens[i + 1]);
      if (err) return fail(err);
      i += 2;
      continue;
    }
    if (tok.startsWith('@')) {
      const err = takeHandle(tok);
      if (err) return fail(err);
      i += 1;
      continue;
    }
    const a = readAmount(tokens, i);
    if (a === null) break; // first word that is not part of the command: the command ends here
    if (!usd && (a.kind === 'usd' || a.usd)) return fail('usd_not_supported');
    if (a.kind === 'bad') return fail('bad_amount');
    if (amt !== null) return fail('two_amounts');
    amt = a;
    i += a.used;
  }
  // No amount: stopped at an unknown word ("@zecdrop five") vs. ran out of tokens ("@zecdrop send @bob").
  if (amt === null) return fail(i < tokens.length ? 'bad_amount' : 'no_amount');
  for (let j = i; j < tokens.length; j++) {
    if (looksLikePart(tokens, j)) return fail('ambiguous_trailing');
  }
  if (amt.kind === 'usd') {
    if (amt.cents < minUsdCents || amt.cents > maxUsdCents) return fail('amount_out_of_bounds');
    return { ok: true, unit: 'usd', cents: amt.cents, amount: formatUsdCents(amt.cents), handle };
  }
  const { zats } = amt;
  if (zats < minZats || zats > maxZats) return fail('amount_out_of_bounds');
  return { ok: true, unit: 'zec', zats, amount: formatZec(zats), handle };
}

/**
 * Whether a post the grammar refused was an attempt at a command at all (design 1.2: the help reply answers a rejected
 * COMMAND). True when, after the first visible @<bot>, the first token is a verb, or one of the first 3 tokens reads as
 * an amount (well-formed or not: "10k", "$1,000"). Praise and greetings ("thanks @zecdrop", "@zecdrop is so cool",
 * "gm @zecdrop 👋", "@zecdrop @bob check this out") are not, and get no reply: X's rules forbid unsolicited replies.
 */
export function looksLikeCommand(text, { botHandle, displayRange } = {}) {
  if (typeof text !== 'string' || text.length > 10_000 || !HANDLE_RE.test(botHandle ?? '')) return false;
  const t = visibleText(text, displayRange);
  const m = new RegExp(`(?<![A-Za-z0-9_@])@${escapeRe(botHandle)}(?![A-Za-z0-9_])`, 'i').exec(t);
  if (!m) return false;
  const tokens = t.slice(m.index + m[0].length).trim().split(/\s+/).filter(Boolean).slice(0, WINDOW);
  if (tokens[0] !== undefined && VERBS.has(tokens[0].toLowerCase())) return true;
  for (let j = 0; j < Math.min(3, tokens.length); j++) if (readAmount(tokens, j) !== null) return true;
  return false;
}

const STOP_WORDS = new Set(['stop', 'unsubscribe', 'opt out', 'optout']);

/**
 * "stop" (X developer rules: honour opt-out requests immediately; design 4.4). True when the visible text, with every
 * @mention taken out, is only stop / unsubscribe / opt out (any case, trailing . or !). It is read even without a
 * visible @<bot> (a reply to the bot's reply carries the bot only in the hidden prefix). Only ever silences the bot.
 */
export function isStopCommand(text, { displayRange } = {}) {
  if (typeof text !== 'string' || text.length > 10_000) return false;
  const words = visibleText(text, displayRange)
    .split(/\s+/)
    .filter((w) => w && !/^[@＠]/.test(w))
    .join(' ')
    .toLowerCase()
    .replace(/[.!]+$/, '');
  return STOP_WORDS.has(words);
}
