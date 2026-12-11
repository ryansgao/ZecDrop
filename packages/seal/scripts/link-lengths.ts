// Link lengths for docs/SHORT-LINKS.md (BACKLOG A3): real v=2 sealed links built with this package, measured on the
// deployed origin. Run: node scripts/link-lengths.ts
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { buildSealedLink, linkMeta, mockHashToG1, sealCard } from '../src/index.ts';

const ORIGIN = 'https://zecdrop.ships.sh';
const mpk = bls12_381.G2.Point.BASE.multiply(7n).toBytes(true);
const secret = new Uint8Array(32).fill(9);
const fields = { network: 'testnet' as const, height: 3_712_345, amount: '0.05', from: 'alice' };
const opts = { meta: linkMeta(fields), hashToG1: mockHashToG1 };
const r = sealCard(secret, '1234567890123456789', 'testnet', mpk, opts).bytes;
const s = sealCard(secret, '9876543210987654321', 'testnet', mpk, opts).bytes;
const proof = `9876543210987654321.1765400000.${'A'.repeat(86)}`; // the shape of a real p (19-digit id)

const rows: [string, string][] = [
  ['v=2, recipient only', buildSealedLink({ origin: ORIGIN, ...fields, recipient: r })],
  ['v=2, + reclaim copy (today\'s default)', buildSealedLink({ origin: ORIGIN, ...fields, recipient: r, sender: s })],
  ['v=2, + reclaim copy + sender proof', buildSealedLink({ origin: ORIGIN, ...fields, recipient: r, sender: s, proof })],
  ['v=2, recipient only + sender proof', buildSealedLink({ origin: ORIGIN, ...fields, recipient: r, proof })],
];
// Densest alphabet a fragment allows without percent-encoding (RFC 3986: unreserved, sub-delims, ':', '@', '/', '?'),
// minus '&' and '=' (our separators): 79 symbols. An envelope of 185 bytes needs ceil(1480 / log2(79)) characters.
const dense = Math.ceil((185 * 8) / Math.log2(79));
for (const [what, link] of rows) console.log(`${String(link.length).padStart(4)}  ${what}`);
console.log(`${String(`${ORIGIN}/d/${'x'.repeat(16)}`.length).padStart(4)}  short path, 16-character id`);
console.log(`envelope: 247 base64url characters; ${dense} in a 79-symbol fragment alphabet (saves ${247 - dense} per envelope)`);
