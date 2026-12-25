// Signed request (FORMAT-v1 section 6.1, design docs/research/bot-design-2026-12.md section 1.3).
//
// The bot's one-tap link:  https://<host>/r/<post id>#<fragment>
//   fragment = fields "&sig=" base64url(Ed25519 signature, 64 bytes)
//   fields   = "v=1&n=<t|r>&p=<post id>&from=<sender id>&to=<recipient id>[&h=<handle>]&a=<amount>&u=<zec|usd>&e=<expiry>"
//   signed message = utf8("zecdrop-request-v1") || 0x00 || utf8(fields)
// Keys in exactly that order, each once; ids canonical decimal (no leading zeros, at most 2^64-1), on Discord with a "d"
// in front (rev 10: p is the /zec command's own id; one platform per request); `a` canonical decimal
// with no trailing fraction zeros (zec: up to 8 decimals, usd: up to 2); `e` = unix seconds (the bot writes now + 24 h).
// The fragment is SIGNED, NOT HIDDEN: it sits in a public reply, so anyone can read who pays whom and how much.
//
// Crypto: Node's built-in Ed25519 (node:crypto, OpenSSL), so the bot keeps no dependencies. Ed25519 signatures are
// deterministic (RFC 8032), so the attestor (@noble/curves, strict RFC 8032 verify) and a browser (WebCrypto Ed25519)
// check the same bytes; test/request.test.mjs and the attestor's test/requests.test.mjs pin one shared vector.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const REQUEST_TAG = 'zecdrop-request-v1';
export const REQUEST_TTL_SEC = 24 * 60 * 60;
export const REQUEST_NETWORKS = Object.freeze(['t', 'r']); // mainnet waits on the near/mpc answer (CLAUDE.md)
const ID_RE = /^d?[1-9][0-9]{0,19}$/;
const HANDLE_RE = { x: /^[A-Za-z0-9_]{1,15}$/, d: /^[a-z0-9._]{2,32}$/ };
const ZEC_RE = /^(0|[1-9][0-9]{0,7})(\.[0-9]{0,7}[1-9])?$/;
const USD_RE = /^(0|[1-9][0-9]{0,7})(\.[0-9]?[1-9])?$/;
const EXP_RE = /^[1-9][0-9]{0,10}$/;
const SIG_RE = /^[A-Za-z0-9_-]{86}$/;
const U64_MAX = 2n ** 64n - 1n;
const KEYS = ['v', 'n', 'p', 'from', 'to', 'h', 'a', 'u', 'e', 'sig'];
// PKCS#8 / SPKI prefixes for a raw 32-byte Ed25519 key (RFC 8410).
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const isId = (s) => typeof s === 'string' && ID_RE.test(s) && BigInt(s.replace(/^d/, '')) <= U64_MAX;
const platformOf = (id) => (id.startsWith('d') ? 'd' : 'x');

/** Canonical amount text for a unit, or null. */
export function canonicalAmount(a, u) {
  if (typeof a !== 'string') return null;
  if (u === 'zec') return ZEC_RE.test(a) ? a : null;
  if (u === 'usd') return USD_RE.test(a) ? a : null;
  return null;
}

/** The signed part, from values. Throws on anything not canonical. */
export function requestFields({ n, p, from, to, h = null, a, u, e }) {
  if (!REQUEST_NETWORKS.includes(n)) throw new Error('bad network');
  if (!isId(p) || !isId(from) || !isId(to)) throw new Error('ids must be numeric X ids, or d and a Discord id');
  if (platformOf(from) !== platformOf(p) || platformOf(to) !== platformOf(p)) throw new Error('one platform per request');
  if (from === to) throw new Error('sender and recipient are the same account');
  if (h !== null && !HANDLE_RE[platformOf(p)].test(h)) throw new Error('bad handle');
  if (canonicalAmount(a, u) === null) throw new Error('bad amount');
  if (!Number.isSafeInteger(e) || !EXP_RE.test(String(e))) throw new Error('bad expiry');
  return `v=1&n=${n}&p=${p}&from=${from}&to=${to}${h !== null ? `&h=${h}` : ''}&a=${a}&u=${u}&e=${e}`;
}

export const requestMessage = (fields) => Buffer.concat([Buffer.from(REQUEST_TAG, 'utf8'), Buffer.alloc(1), Buffer.from(fields, 'utf8')]);

/** Parses a fragment strictly (keys in order, each once, canonical values). Returns { fields, sig, req } or null. */
export function parseRequest(raw) {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  const frag = raw.replace(/^#/, '');
  const m = new Map();
  for (const kv of frag.split('&')) {
    const i = kv.indexOf('=');
    if (i <= 0) return null;
    const k = kv.slice(0, i);
    if (!KEYS.includes(k) || m.has(k)) return null;
    m.set(k, kv.slice(i + 1));
  }
  const o = Object.fromEntries(m);
  if (o.v !== '1' || !SIG_RE.test(o.sig ?? '')) return null;
  const e = EXP_RE.test(o.e ?? '') ? Number(o.e) : NaN;
  let fields;
  try {
    fields = requestFields({ n: o.n, p: o.p, from: o.from, to: o.to, h: o.h ?? null, a: o.a, u: o.u, e });
  } catch {
    return null;
  }
  if (`${fields}&sig=${o.sig}` !== frag) return null; // key order, nothing extra
  const sig = Buffer.from(o.sig, 'base64url');
  if (sig.length !== 64 || sig.toString('base64url') !== o.sig) return null;
  return { fields, sig, req: { n: o.n, p: o.p, from: o.from, to: o.to, h: o.h ?? null, a: o.a, u: o.u, e } };
}

export function privateKeyFromSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error('Ed25519 seed must be 32 bytes');
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
}

export function publicKeyFromRaw(raw) {
  const b = typeof raw === 'string' ? Buffer.from(raw, 'hex') : Buffer.from(raw);
  if (b.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, b]), format: 'der', type: 'spki' });
}

/** Raw 32-byte public key, hex. */
export function publicKeyHex(key) {
  const der = createPublicKey(key).export({ format: 'der', type: 'spki' });
  return Buffer.from(der.subarray(SPKI_PREFIX.length)).toString('hex');
}

/** Signs the request; returns the fragment (without '#'). */
export function signRequest(privateKey, values) {
  const fields = requestFields(values);
  const sig = sign(null, requestMessage(fields), privateKey);
  return `${fields}&sig=${sig.toString('base64url')}`;
}

/** The parsed request when the fragment is canonical and signed by `publicKey`; else null. */
export function verifyRequest(publicKey, fragment) {
  const p = parseRequest(fragment);
  if (!p) return null;
  try {
    return verify(null, requestMessage(p.fields), publicKey, p.sig) ? p.req : null;
  } catch {
    return null;
  }
}

export function buildRequestLink({ host, fragment, postId }) {
  if (!isId(postId)) throw new Error('post id must be numeric');
  return `https://${host}/r/${postId}#${fragment}`;
}

/** Loads the bot's request key (PKCS#8 PEM, written by bin/request-keygen.mjs). Throws with a plain reason. */
export function loadRequestKey(path) {
  let pem;
  try {
    pem = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`cannot read the request key file ${path} (run bin/request-keygen.mjs)`);
  }
  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error(`the request key file ${path} is not a PEM private key`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`the request key file ${path} is not an Ed25519 key`);
  return key;
}

/** Makes a new key file (mode 0600; refuses to overwrite). Returns the raw public key, hex. */
export function createRequestKeyFile(path) {
  if (existsSync(path)) throw new Error(`${path} exists: refusing to replace a request key (delete it by hand to rotate)`);
  const { privateKey } = generateKeyPairSync('ed25519');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
  return publicKeyHex(privateKey);
}
