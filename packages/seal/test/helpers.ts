import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';

/** Deterministic byte stream: SHA-256(label || counter) blocks. For known-answer vectors only. */
export function detRandom(label: string) {
  let ctr = 0;
  return (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const blk = sha256(concatBytes(utf8ToBytes(label), Uint8Array.of(ctr >>> 24, ctr >>> 16, ctr >>> 8, ctr)));
      ctr++;
      const take = Math.min(32, n - o);
      out.set(blk.subarray(0, take), o);
      o += take;
    }
    return out;
  };
}
