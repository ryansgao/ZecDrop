import { base64urlnopad, hex } from '@scure/base';
import { SealError } from './errors.ts';

export function fromHex(h: string, len: number | undefined, what: string): Uint8Array {
  if (typeof h !== 'string') throw new SealError('bad-input', `${what} must be a hex string`);
  const s = h.startsWith('0x') ? h.slice(2) : h;
  let b: Uint8Array;
  try {
    b = hex.decode(s.toLowerCase());
  } catch {
    throw new SealError('bad-input', `${what} is not valid hex`);
  }
  if (len !== undefined && b.length !== len) throw new SealError('bad-input', `${what} must be ${len} bytes, got ${b.length}`);
  return b;
}

export const toHex = (b: Uint8Array): string => hex.encode(b);

export function b64uEncode(b: Uint8Array): string {
  return base64urlnopad.encode(b);
}

export function b64uDecode(s: string, what: string): Uint8Array {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new SealError('bad-input', `${what} is not base64url`);
  try {
    return base64urlnopad.decode(s);
  } catch {
    throw new SealError('bad-input', `${what} is not canonical base64url (no padding)`);
  }
}

export function asBytes(x: Uint8Array | string, len: number | undefined, what: string): Uint8Array {
  if (x instanceof Uint8Array) {
    if (len !== undefined && x.length !== len) throw new SealError('bad-input', `${what} must be ${len} bytes, got ${x.length}`);
    return x;
  }
  return fromHex(x, len, what);
}
