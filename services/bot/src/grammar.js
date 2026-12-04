// Strict mention grammar (FORMAT-v1 section 6):   @zecdrop <amount> [@handle]
//
// The bot never acts on free text. Exactly three things are read from a post, by position, and nothing else:
//   1. exactly one "@<bot>" mention token in the visible text (zero or two+ -> ignore the post);
//   2. the next whitespace-separated token must be an amount (amount.js) within bounds, else ignore;
//   3. if the token after that starts with "@", it must be a whole valid handle (1-15 [A-Za-z0-9_]) -> explicit
//      recipient; a malformed "@..." token rejects the post (never silently falls back to another recipient).
// Everything after that is ignored. "Visible text" = the post's display_text_range when X supplies it, so the
// auto-prefixed reply mentions (e.g. "@zecdrop" when someone replies to the bot) never count as a summons.
import { formatZec, parseZec } from './amount.js';

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

export function visibleText(text, displayRange) {
  if (!Array.isArray(displayRange) || displayRange.length !== 2) return text;
  const cps = Array.from(text); // X ranges count Unicode code points
  return cps.slice(displayRange[0], displayRange[1]).join('');
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @returns {{ok:true, zats:bigint, amount:string, handle:string|null} | {ok:false, reason:string}}
 */
export function parseCommand(text, { botHandle, displayRange, minZats, maxZats }) {
  if (typeof text !== 'string' || text.length > 10_000) return { ok: false, reason: 'no_text' };
  if (!HANDLE_RE.test(botHandle)) throw new Error('bad bot handle');
  const t = visibleText(text, displayRange);
  const mentionRe = new RegExp(`(?<![A-Za-z0-9_@])@${escapeRe(botHandle)}(?![A-Za-z0-9_])`, 'gi');
  const hits = [...t.matchAll(mentionRe)];
  if (hits.length === 0) return { ok: false, reason: 'not_summoned' };
  if (hits.length > 1) return { ok: false, reason: 'ambiguous_multiple_commands' };

  const rest = t.slice(hits[0].index + hits[0][0].length);
  if (!/^\s/.test(rest)) return { ok: false, reason: 'no_amount' };
  const tokens = rest.trim().split(/\s+/);
  const zats = parseZec(tokens[0]);
  if (zats === null) return { ok: false, reason: 'bad_amount' };
  if (zats < minZats || zats > maxZats) return { ok: false, reason: 'amount_out_of_bounds' };

  let handle = null;
  const next = tokens[1];
  if (next !== undefined && next.startsWith('@')) {
    const h = next.slice(1);
    if (!HANDLE_RE.test(h)) return { ok: false, reason: 'bad_handle' };
    if (h.toLowerCase() === botHandle.toLowerCase()) return { ok: false, reason: 'bad_handle' };
    handle = h;
  }
  return { ok: true, zats, amount: formatZec(zats), handle };
}
