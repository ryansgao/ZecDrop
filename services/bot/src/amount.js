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
