/**
 * FORMAT-v1 section 2: the sealed link posted on X.
 *
 *   https://<our host>/c#v=<1|2>&n=<m|t|r>&h=<birthday>&r=<envelope>&s=<envelope>[&a=<ZEC>][&from=<sender display>][&p=<sender proof>]
 *
 * v=1: n, h, a and from are unauthenticated (anyone can edit them). v=2 (FORMAT-v2): the envelopes are version 2
 * and their AEAD binds `linkMeta(...)`, so an edited field makes the card refuse to open. Same keys, same order.
 * i=d (rev 10, v=2 only, after n): the ids behind r and s are Discord accounts; absent = X. Bound like n.
 * p (rev 4): the attestor's signature that the sender signed in with X as `from` (sender.ts). Never needed to open.
 */
import { SealError } from './errors.ts';
import { networkCode, type Network, type NetworkCode, type Platform } from './network.ts';
import { b64uDecode, b64uEncode } from './bytes.ts';
import { ENVELOPE_LEN, ENVELOPE_VERSION, ENVELOPE_VERSION_META, parseEnvelope } from './envelope.ts';

export interface SealedLink {
  /** Link version: 1 (fields unauthenticated) or 2 (fields bound into the envelopes). */
  version?: 1 | 2;
  /** Origin of our claim site, e.g. "https://zcard.example". No path, no trailing slash. */
  origin: string;
  network: NetworkCode;
  /** 'd' = the envelopes are sealed to Discord accounts (key `i=d`, v=2 only). Absent (or 'x' to the builder) = X. */
  platform?: Platform;
  /** Birthday height (scan start). */
  height: number;
  /** Envelope sealed to the recipient's X id (185 bytes). */
  recipient: Uint8Array;
  /** Envelope sealed to the sender's X id; absent = no reclaim via X. */
  sender?: Uint8Array;
  /** ZEC amount stated by the sender, decimal string (e.g. "0.5"). v=1: unchecked. v=2: checked when an envelope opens. */
  amount?: string;
  /** Sender display (X handle characters / base64url alphabet only). Same rule as `amount`. */
  from?: string;
  /** v=2 only: the canonical field string the envelopes bind; pass it to openEnvelope as `meta`. */
  meta?: string;
  /**
   * Sender proof (`p`) as written in the link. Advisory: the parser keeps any bounded value (a malformed or forged one
   * only means "not checked") and `verifySenderProof` decides. The builder accepts only a well-formed one.
   */
  proof?: string;
}

export interface SealedLinkInput extends Omit<SealedLink, 'network' | 'recipient' | 'sender' | 'version' | 'meta'> {
  network: Network;
  recipient: Uint8Array | string;
  sender?: Uint8Array | string;
}

const AMOUNT_RE = /^(0|[1-9][0-9]{0,7})(\.[0-9]{1,8})?$/; // ≤ 21M ZEC, ≤ 8 decimals (zatoshi)
const FROM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FROM_D_RE = /^[A-Za-z0-9._-]{1,64}$/; // Discord usernames may hold dots
const HEIGHT_RE = /^(0|[1-9][0-9]{0,9})$/;
const KEYS = ['v', 'n', 'i', 'h', 'r', 's', 'a', 'from', 'p'] as const;
/** p = <sender account id>.<sign-in time, unix s>.<Ed25519 signature, 64 bytes base64url> (sender.ts). */
export const SENDER_PROOF_RE = /^(d?[1-9][0-9]{0,19})\.(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{86})$/;
const PROOF_MAX = 256;

function envBytes(e: Uint8Array | string, what: string): Uint8Array {
  const b = typeof e === 'string' ? b64uDecode(e, what) : e;
  if (b.length !== ENVELOPE_LEN) throw new SealError('bad-link', `${what} envelope must be ${ENVELOPE_LEN} bytes`);
  parseEnvelope(b);
  return b;
}

const ENV_VERSION_FOR_LINK = { 1: ENVELOPE_VERSION, 2: ENVELOPE_VERSION_META } as const;

/**
 * The canonical field string a v=2 link's envelopes bind (FORMAT-v2 section 2):
 * `v=2&n=<n>[&i=d]&h=<h>[&a=<a>][&from=<from>]`, the link's own encoding of those keys in a fixed order (v, n, i, h, a, from) whatever order the link uses, absent keys left out.
 * Seal with it (`sealCard(..., { meta })`) before building the link, and open with it.
 */
export function linkMeta(x: { network: Network; platform?: Platform; height: number; amount?: string; from?: string }): string {
  checkFields(x);
  let n: NetworkCode;
  try {
    n = networkCode(x.network);
  } catch (e) {
    throw new SealError('bad-link', (e as Error).message);
  }
  const parts = ['v=2', `n=${n}`, ...(x.platform === 'd' ? ['i=d'] : []), `h=${x.height}`];
  if (x.amount !== undefined) parts.push(`a=${x.amount}`);
  if (x.from !== undefined) parts.push(`from=${x.from}`);
  return parts.join('&');
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function checkOrigin(origin: string): string {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    throw new SealError('bad-link', `origin ${JSON.stringify(origin)} is not a URL`);
  }
  if (u.origin !== origin || (u.protocol !== 'https:' && u.protocol !== 'http:'))
    throw new SealError('bad-link', `origin must be a bare http(s) origin like https://host, got ${JSON.stringify(origin)}`);
  // Plain http only for a dev server on this machine: a link to an http page can be rewritten by anyone on the network
  // path, who then reads the card from the fragment (G2 review).
  if (u.protocol === 'http:' && !LOCAL_HOSTS.has(u.hostname))
    throw new SealError('bad-link', `origin must be https (plain http only for localhost), got ${JSON.stringify(origin)}`);
  return u.origin;
}

function checkFields(x: { platform?: Platform; height: number; amount?: string; from?: string }) {
  if (x.platform !== undefined && x.platform !== 'x' && x.platform !== 'd') throw new SealError('bad-link', 'platform must be x or d');
  if (!Number.isSafeInteger(x.height) || x.height < 0 || x.height > 9_999_999_999)
    throw new SealError('bad-link', 'height must be a non-negative integer');
  if (x.amount !== undefined && !AMOUNT_RE.test(x.amount)) throw new SealError('bad-link', 'amount must be a decimal ZEC value');
  if (x.from !== undefined && !(x.platform === 'd' ? FROM_D_RE : FROM_RE).test(x.from))
    throw new SealError('bad-link', `from must use only [A-Za-z0-9_-]${x.platform === 'd' ? ' and dots' : ''}`);
}

/**
 * The link's keys without `p`, in the fixed order v, n, i, h, r, s, a, from: the bytes a sender proof covers (sender.ts).
 * Takes a parsed link or builder input; the result is the same whatever order the original link used.
 */
export function sealedLinkFields(x: Omit<SealedLinkInput, 'origin'> | SealedLink): string {
  checkFields(x);
  let n: NetworkCode;
  try {
    n = networkCode(x.network);
  } catch (e) {
    throw new SealError('bad-link', (e as Error).message);
  }
  const r = envBytes(x.recipient, 'recipient');
  const sb = x.sender !== undefined ? envBytes(x.sender, 'sender') : undefined;
  // The link version follows the envelopes: version 2 envelopes (sealed with linkMeta) make a v=2 link.
  const v = r[0] === ENVELOPE_VERSION_META ? 2 : 1;
  if (sb && sb[0] !== r[0]) throw new SealError('bad-link', 'recipient and sender envelopes have different versions');
  if (x.platform === 'd' && v !== 2) throw new SealError('bad-link', 'a Discord card needs version 2 envelopes');
  const parts = [`v=${v}`, `n=${n}`, ...(x.platform === 'd' ? ['i=d'] : []), `h=${x.height}`, `r=${b64uEncode(r)}`];
  if (sb) parts.push(`s=${b64uEncode(sb)}`);
  if (x.amount !== undefined) parts.push(`a=${x.amount}`);
  if (x.from !== undefined) parts.push(`from=${x.from}`);
  return parts.join('&');
}

/**
 * Build the sealed link. Parameter order is fixed: v, n, i, h, r, s, a, from, p. For v=2, seal the envelopes with
 * `linkMeta` of the same network, height, amount and from; a mismatch only shows when the card is opened.
 */
export function buildSealedLink(x: SealedLinkInput): string {
  const origin = checkOrigin(x.origin);
  const fields = sealedLinkFields(x);
  if (x.proof === undefined) return `${origin}/c#${fields}`;
  if (typeof x.proof !== 'string' || !SENDER_PROOF_RE.test(x.proof))
    throw new SealError('bad-link', 'p must be <account id>.<unix seconds>.<64-byte signature, base64url>');
  return `${origin}/c#${fields}&p=${x.proof}`;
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
  const vs = m.get('v');
  if (vs !== '1' && vs !== '2') throw new SealError('bad-version', `sealed link version ${JSON.stringify(vs)} is not supported`);
  const version = vs === '2' ? 2 : 1;
  const n = m.get('n');
  if (n !== 'm' && n !== 't' && n !== 'r') throw new SealError('bad-link', 'n must be m, t or r');
  const i = m.get('i');
  if (i !== undefined && (i !== 'd' || version !== 2)) throw new SealError('bad-link', 'i must be d, in a v=2 link');
  const h = m.get('h');
  if (h === undefined || !HEIGHT_RE.test(h)) throw new SealError('bad-link', 'h must be a decimal height');
  const r = m.get('r');
  if (r === undefined) throw new SealError('bad-link', 'missing r');
  const out: SealedLink = { version, origin, network: n, height: Number(h), recipient: envBytes(r, 'recipient') };
  if (i === 'd') out.platform = 'd';
  const s = m.get('s');
  if (s !== undefined) out.sender = envBytes(s, 'sender');
  if (m.has('a')) out.amount = m.get('a');
  if (m.has('from')) out.from = m.get('from');
  // p is kept as written (bounded), whatever its shape: it is never needed to open the card, so a damaged or forged
  // one must leave the card openable and only show as "not checked" (sender.ts verifySenderProof).
  const p = m.get('p');
  if (p !== undefined) {
    if (p.length > PROOF_MAX) throw new SealError('bad-link', 'p is too long');
    out.proof = p;
  }
  checkFields(out);
  for (const env of [out.recipient, out.sender]) {
    if (env && env[0] !== ENV_VERSION_FOR_LINK[version])
      throw new SealError('bad-link', `a v=${version} link must carry version ${ENV_VERSION_FOR_LINK[version]} envelopes`);
  }
  if (version === 2) out.meta = linkMeta(out);
  return out;
}
