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
