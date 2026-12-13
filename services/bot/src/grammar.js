// Strict mention grammar (docs/research/bot-design-2026-12.md section 1.2; FORMAT-v1 section 6).
//
//   post      := … MENTION command [anything ignored]
//   MENTION   := exactly one "@<bot>" in the visible text (display_text_range)
//   command   := [verb] part part?          each part at most once, parts in either order
//   verb      := send | give | tip | pay    (case-insensitive)
//   part      := amount | recipient | "to" recipient
//   recipient := "@" [A-Za-z0-9_]{1,15}     whole token; not the bot
//   amount    := NUM [unit] | NUM unit-glued | unit NUM       unit := zec | zcash | taz (case-insensitive)
//   NUM       := (0|[1-9][0-9]{0,7})(\.[0-9]{1,8})?           (amount.js)
//
// "Strict" means it accepts a few spellings of the same three things and never guesses:
//   - Only the first WINDOW (5) whitespace-separated tokens after the mention are looked at. The command is read from
//     the front; the first token that is not part of it ends it. Command tokens are ASCII by construction (every
//     accepted form is an ASCII pattern), so full-width digits or look-alike letters never form a command.
//   - USD forms ($10, 10$, 10 usd, 10usd, 10 dollars) are recognised and REJECTED (usd_not_supported): the bot has
//     no price source (design 3.4 puts the quote on a confirm page that does not exist yet), and it never guesses.
//   - Rejected (silently, by the caller): two amounts, two recipients, a malformed "@…" or amount in the command,
//     commas, exponents, signs, k/m suffixes, non-ASCII digits, bounds, and — after the command ends — any recipient-
//     or amount-like token left in the window (e.g. "@zecdrop 0.05 for @carol": carol is not silently dropped).
//   - Everything past the window is ignored. Nothing from the post is ever echoed back.
// "Visible text" = the post's text from the start of display_text_range when X supplies it, so the auto-prefixed reply
// mentions (e.g. "@zecdrop" when someone replies to the bot) never count as a summons. The range's END is not used:
// X v2 text is HTML-escaped (&amp; &lt; &gt;) and the range may count the unescaped text, so an end cut could fall
// inside the command ("1.25" read as "1"). What lies past the end is attachment/quote URLs, which never parse as
// command parts. The start is safe either way: the hidden prefix is only "@handle " mentions, which hold no "&<>".
import { formatZec, parseZec } from './amount.js';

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

/**
 * Reads an amount starting at tokens[i].
 * @returns {null | {kind:'zec', zats:bigint, used:number} | {kind:'usd', used:number} | {kind:'bad', used:number}}
 *   null = this token does not look like an amount at all.
 */
export function readAmount(tokens, i) {
  const t = tokens[i];
  if (t === undefined) return null;
  const lo = t.toLowerCase();
  const next = tokens[i + 1]?.toLowerCase();
  if (lo.includes('$')) return { kind: 'usd', used: 1 }; // $10, 10$, $10.50, $ alone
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
  if (glued !== undefined && USD_UNITS.has(glued)) return { kind: 'usd', used: 1 };
  if (glued !== undefined && !ZEC_UNITS.has(glued)) return { kind: 'bad', used: 1 }; // 10k, 5m, 1e3
  const zats = parseZec(num);
  if (zats === null) return { kind: 'bad', used: 1 };
  if (glued !== undefined) return { kind: 'zec', zats, used: 1 };
  if (next !== undefined && USD_UNITS.has(next)) return { kind: 'usd', used: 2 };
  if (next !== undefined && ZEC_UNITS.has(next)) return { kind: 'zec', zats, used: 2 };
  return { kind: 'zec', zats, used: 1 };
}

/** A token left in the window after the command that a reader could take as part of it. */
function looksLikePart(tokens, j) {
  const t = tokens[j];
  return t.startsWith('@') || t.startsWith('＠') /* full-width @ */ || readAmount(tokens, j) !== null;
}

/**
 * @returns {{ok:true, zats:bigint, amount:string, handle:string|null} | {ok:false, reason:string}}
 */
export function parseCommand(text, { botHandle, displayRange, minZats, maxZats }) {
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
  let zats = null;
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
    if (a.kind === 'usd') return fail('usd_not_supported');
    if (a.kind === 'bad') return fail('bad_amount');
    if (zats !== null) return fail('two_amounts');
    zats = a.zats;
    i += a.used;
  }
  // No amount: stopped at an unknown word ("@zecdrop five") vs. ran out of tokens ("@zecdrop send @bob").
  if (zats === null) return fail(i < tokens.length ? 'bad_amount' : 'no_amount');
  for (let j = i; j < tokens.length; j++) {
    if (looksLikePart(tokens, j)) return fail('ambiguous_trailing');
  }
  if (zats < minZats || zats > maxZats) return fail('amount_out_of_bounds');
  return { ok: true, zats, amount: formatZec(zats), handle };
}
