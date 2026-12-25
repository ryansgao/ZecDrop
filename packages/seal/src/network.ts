import { SealError } from './errors.ts';

/** FORMAT-v1 network letter: m = mainnet, t = testnet, r = regtest. */
export type NetworkCode = 'm' | 't' | 'r';
export type NetworkName = 'mainnet' | 'testnet' | 'regtest';
export type Network = NetworkCode | NetworkName;

const NAMES: Record<NetworkName, NetworkCode> = { mainnet: 'm', testnet: 't', regtest: 'r' };

/** Normalise 'mainnet' | 'm' (etc.) to the one-letter code used on the wire. */
export function networkCode(n: Network): NetworkCode {
  if (n === 'm' || n === 't' || n === 'r') return n;
  const c = (NAMES as Record<string, NetworkCode | undefined>)[n as string];
  if (!c) throw new SealError('bad-input', `unknown network ${JSON.stringify(n)}`);
  return c;
}

const U64_MAX = (1n << 64n) - 1n;

/**
 * Canonical decimal form of a numeric X user id. X ids are unsigned 64-bit integers
 * (snowflakes); handles are never accepted. Leading zeros are rejected so one account
 * has exactly one identity string.
 */
export function canonicalXId(xId: string | bigint | number): string {
  let s: string;
  if (typeof xId === 'bigint') s = xId.toString();
  else if (typeof xId === 'number') {
    if (!Number.isSafeInteger(xId)) throw new SealError('bad-input', 'numeric X id exceeds 2^53; pass it as a string');
    s = String(xId);
  } else s = xId;
  if (typeof s !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(s) || s === '0')
    throw new SealError('bad-input', `X id must be a positive decimal integer without leading zeros, got ${JSON.stringify(s)}`);
  if (BigInt(s) > U64_MAX) throw new SealError('bad-input', 'X id exceeds 2^64-1');
  return s;
}

/** Identity tag of FORMAT-v1 section 3: which platform a numeric id belongs to. x = X, d = Discord (rev 10). */
export type Platform = 'x' | 'd';

/**
 * Canonical account id: a numeric X id as it is ("1234"), or a Discord user id with a `d` in front ("d1234"). Both
 * platforms number accounts with unsigned 64-bit integers, so the letter is what keeps X account N and Discord account N
 * two different accounts everywhere an id travels (sessions, limits, kept cards, proofs, requests).
 */
export function canonicalAccountId(id: string | bigint | number): string {
  if (typeof id !== 'string' || !id.startsWith('d')) return canonicalXId(id);
  try {
    return `d${canonicalXId(id.slice(1))}`;
  } catch {
    throw new SealError('bad-input', `Discord id must be "d" and a positive 64-bit decimal without leading zeros, got ${JSON.stringify(id)}`);
  }
}

/** The platform and bare numeric id of an account id. */
export function splitAccountId(id: string | bigint | number): { platform: Platform; num: string } {
  const c = canonicalAccountId(id);
  return c.startsWith('d') ? { platform: 'd', num: c.slice(1) } : { platform: 'x', num: c };
}
