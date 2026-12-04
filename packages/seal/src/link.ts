/**
 * FORMAT-v1 section 2: the sealed link posted on X.
 *
 *   https://<our host>/c#v=1&n=<m|t|r>&h=<birthday>&r=<envelope>&s=<envelope>[&a=<ZEC>][&from=<sender display>]
 */
import { SealError } from './errors.ts';
import { networkCode, type Network, type NetworkCode } from './network.ts';
import { b64uDecode, b64uEncode } from './bytes.ts';
import { ENVELOPE_LEN, parseEnvelope } from './envelope.ts';

export interface SealedLink {
  /** Origin of our claim site, e.g. "https://zcard.example". No path, no trailing slash. */
  origin: string;
  network: NetworkCode;
  /** Birthday height (scan start). */
  height: number;
  /** Envelope sealed to the recipient's X id (185 bytes). */
  recipient: Uint8Array;
  /** Envelope sealed to the sender's X id; absent = no reclaim via X. */
  sender?: Uint8Array;
  /** Advisory ZEC amount, decimal string (e.g. "0.5"). Display only. */
  amount?: string;
  /** Advisory sender display (X handle characters / base64url alphabet only). Display only. */
  from?: string;
}

export interface SealedLinkInput extends Omit<SealedLink, 'network' | 'recipient' | 'sender'> {
  network: Network;
  recipient: Uint8Array | string;
  sender?: Uint8Array | string;
}

const AMOUNT_RE = /^(0|[1-9][0-9]{0,7})(\.[0-9]{1,8})?$/; // ≤ 21M ZEC, ≤ 8 decimals (zatoshi)
const FROM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HEIGHT_RE = /^(0|[1-9][0-9]{0,9})$/;
const KEYS = ['v', 'n', 'h', 'r', 's', 'a', 'from'] as const;

function envBytes(e: Uint8Array | string, what: string): Uint8Array {
  const b = typeof e === 'string' ? b64uDecode(e, what) : e;
  if (b.length !== ENVELOPE_LEN) throw new SealError('bad-link', `${what} envelope must be ${ENVELOPE_LEN} bytes`);
  parseEnvelope(b);
  return b;
}

function checkOrigin(origin: string): string {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    throw new SealError('bad-link', `origin ${JSON.stringify(origin)} is not a URL`);
  }
  if (u.origin !== origin || (u.protocol !== 'https:' && u.protocol !== 'http:'))
    throw new SealError('bad-link', `origin must be a bare http(s) origin like https://host, got ${JSON.stringify(origin)}`);
  return u.origin;
}

function checkFields(x: { height: number; amount?: string; from?: string }) {
  if (!Number.isSafeInteger(x.height) || x.height < 0 || x.height > 9_999_999_999)
    throw new SealError('bad-link', 'height must be a non-negative integer');
  if (x.amount !== undefined && !AMOUNT_RE.test(x.amount)) throw new SealError('bad-link', 'amount must be a decimal ZEC value');
  if (x.from !== undefined && !FROM_RE.test(x.from)) throw new SealError('bad-link', 'from must use only [A-Za-z0-9_-]');
}

/** Build the sealed link. Parameter order is fixed: v, n, h, r, s, a, from. */
export function buildSealedLink(x: SealedLinkInput): string {
  const origin = checkOrigin(x.origin);
  checkFields(x);
  let n: NetworkCode;
  try {
    n = networkCode(x.network);
  } catch (e) {
    throw new SealError('bad-link', (e as Error).message);
  }
  const parts = [`v=1`, `n=${n}`, `h=${x.height}`, `r=${b64uEncode(envBytes(x.recipient, 'recipient'))}`];
  if (x.sender !== undefined) parts.push(`s=${b64uEncode(envBytes(x.sender, 'sender'))}`);
  if (x.amount !== undefined) parts.push(`a=${x.amount}`);
  if (x.from !== undefined) parts.push(`from=${x.from}`);
  return `${origin}/c#${parts.join('&')}`;
}

/**
 * Parse a sealed link (full URL, or just the fragment starting with '#' or 'v=').
 * Strict: v must be 1, n/h/r required, no unknown or duplicate keys, canonical encodings only.
 * When only a fragment is given, `origin` is returned as ''.
 */
export function parseSealedLink(link: string): SealedLink {
  if (typeof link !== 'string') throw new SealError('bad-link', 'link must be a string');
  let origin = '';
  let frag: string;
  if (link.startsWith('#') || link.startsWith('v=')) frag = link.replace(/^#/, '');
  else {
    let u: URL;
    try {
      u = new URL(link);
    } catch {
      throw new SealError('bad-link', 'not a URL');
    }
    if (u.pathname !== '/c') throw new SealError('bad-link', `path must be /c, got ${u.pathname}`);
    if (u.search !== '') throw new SealError('bad-link', 'sealed links carry no query string');
    origin = u.origin;
    frag = u.hash.replace(/^#/, '');
  }
  const m = new Map<string, string>();
  for (const kv of frag.split('&')) {
    const i = kv.indexOf('=');
    if (i <= 0) throw new SealError('bad-link', `malformed parameter ${JSON.stringify(kv)}`);
    const k = kv.slice(0, i);
    const v = kv.slice(i + 1);
    if (!(KEYS as readonly string[]).includes(k)) throw new SealError('bad-link', `unknown parameter ${JSON.stringify(k)}`);
    if (m.has(k)) throw new SealError('bad-link', `duplicate parameter ${k}`);
    m.set(k, v);
  }
  if (m.get('v') !== '1') throw new SealError('bad-version', `sealed link version ${JSON.stringify(m.get('v'))} is not supported`);
  const n = m.get('n');
  if (n !== 'm' && n !== 't' && n !== 'r') throw new SealError('bad-link', 'n must be m, t or r');
  const h = m.get('h');
  if (h === undefined || !HEIGHT_RE.test(h)) throw new SealError('bad-link', 'h must be a decimal height');
  const r = m.get('r');
  if (r === undefined) throw new SealError('bad-link', 'missing r');
  const out: SealedLink = { origin, network: n, height: Number(h), recipient: envBytes(r, 'recipient') };
  const s = m.get('s');
  if (s !== undefined) out.sender = envBytes(s, 'sender');
  if (m.has('a')) out.amount = m.get('a');
  if (m.has('from')) out.from = m.get('from');
  checkFields(out);
  return out;
}
