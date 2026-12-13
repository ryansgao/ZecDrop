// ZEC amounts as integer zatoshis (1 ZEC = 1e8 zats). No floats anywhere.
// Accepted text: ASCII digits, optional '.', 1..8 fractional digits, no sign, no exponent, no leading zeros
// ("0.05", "1", "12.5"); rejected: ".5", "1.", "01", "1e3", "１", "0,05", "+1".
export const ZATS_PER_ZEC = 100_000_000n;
const AMOUNT_RE = /^(0|[1-9][0-9]{0,7})(?:\.([0-9]{1,8}))?$/;

export function parseZec(s) {
  if (typeof s !== 'string') return null;
  const m = AMOUNT_RE.exec(s);
  if (!m) return null;
  return BigInt(m[1]) * ZATS_PER_ZEC + BigInt((m[2] || '').padEnd(8, '0') || '0');
}

/** Canonical decimal text: "0.05", "1", "12.5". */
export function formatZec(zats) {
  if (typeof zats !== 'bigint' || zats < 0n) throw new Error('zats must be a non-negative bigint');
  const whole = zats / ZATS_PER_ZEC;
  const frac = (zats % ZATS_PER_ZEC).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

// US dollars as integer cents, for commands the bot passes through to the confirm page unconverted (design 3.4).
// Same number syntax as ZEC, with at most 2 decimals: "10", "10.5", "10.50", "0.99"; rejected: "10.505", "1,000", ".5".
const USD_RE = /^(0|[1-9][0-9]{0,7})(?:\.([0-9]{1,2}))?$/;

export function parseUsdCents(s) {
  if (typeof s !== 'string') return null;
  const m = USD_RE.exec(s);
  if (!m) return null;
  return BigInt(m[1]) * 100n + BigInt((m[2] || '').padEnd(2, '0') || '0');
}

/** Canonical decimal text, no trailing fraction zeros: "10", "10.5", "0.05". */
export function formatUsdCents(cents) {
  if (typeof cents !== 'bigint' || cents < 0n) throw new Error('cents must be a non-negative bigint');
  const frac = (cents % 100n).toString().padStart(2, '0').replace(/0+$/, '');
  return frac ? `${cents / 100n}.${frac}` : `${cents / 100n}`;
}
