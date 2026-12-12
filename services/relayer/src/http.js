// Tiny node:http helpers (same as services/keyservice): bounded JSON body, JSON replies, CORS for the claim page,
// client address behind a proxy. HttpError also carries optional extra body fields.
import { isIP } from 'node:net';

export const MAX_BODY = 4 * 1024; // a claim body is ~600 bytes

export class HttpError extends Error {
  /** `extra` is merged into the JSON error body (e.g. { tx } when a NEAR transaction was sent). */
  constructor(status, code, extra = undefined) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export async function readJson(req) {
  const type = String(req.headers['content-type'] || '');
  if (!type.startsWith('application/json')) throw new HttpError(415, 'content_type_must_be_json');
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'body_too_large');
    chunks.push(c);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
}

export function corsHeaders(req, allowedOrigins) {
  const origin = req.headers.origin;
  if (!origin) return {};
  if (allowedOrigins.includes('*')) return { 'access-control-allow-origin': '*' };
  if (allowedOrigins.includes(origin)) return { 'access-control-allow-origin': origin, vary: 'Origin' };
  return {};
}

export function sendJson(res, status, body, extra = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(data);
}

/** '::ffff:1.2.3.4' -> '1.2.3.4' (IPv4-mapped IPv6, as a dual-stack socket reports it); other strings lowercased. */
export function normalizeIp(a) {
  if (typeof a !== 'string') return '';
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(a);
  return (m ? m[1] : a).toLowerCase();
}

/** True for 127.0.0.0/8, ::1 (and their IPv4-mapped forms) and the name 'localhost'. */
export function isLoopbackAddress(a) {
  const ip = normalizeIp(a);
  return ip === 'localhost' || ip === '::1' || (isIP(ip) === 4 && ip.startsWith('127.'));
}

/** Validate a trusted-proxy list (exact IP addresses). Throws on anything that is not an IP. */
export function parseTrustedProxies(list) {
  const out = (Array.isArray(list) ? list : String(list || '').split(','))
    .map((s) => normalizeIp(String(s).trim()))
    .filter(Boolean);
  for (const ip of out) if (!isIP(ip)) throw new Error(`trusted proxy must be an IP address, got ${JSON.stringify(ip)}`);
  return out;
}

/**
 * Client address for rate limiting. X-Forwarded-For is client-controlled, so it is read ONLY when the TCP peer is one
 * of `trustedProxies`; then the rightmost entry (the address that proxy itself saw) is used. One trusted hop only.
 * Any other peer, or a missing / malformed header, gives the socket peer.
 */
export function clientIp(req, trustedProxies = []) {
  const peer = normalizeIp(req.socket?.remoteAddress);
  if (!peer) return 'unknown';
  if (!trustedProxies.includes(peer)) return peer;
  const raw = req.headers['x-forwarded-for'];
  const hops = String(Array.isArray(raw) ? raw.join(',') : raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const last = normalizeIp(hops.at(-1));
  return isIP(last) ? last : peer;
}

/**
 * '2001:db8:a:b:1:2:3:4' -> '2001:db8:a:b::/64'; an IPv4 address (or anything else) unchanged. One IPv6 host holds a
 * whole /64 (it can pick a new address within it for every request), so a per-address limit keyed on the full IPv6
 * address bounds nothing: every per-visitor limit keys on this instead. A whole IPv6 network behind one router is then
 * one visitor, as an IPv4 network behind one NAT already is, so the limits are sized for a room (G2 review).
 */
export function rateKey(ip) {
  if (isIP(ip) !== 6) return ip;
  let s = ip.replace(/%.*$/, '');
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    s = s.slice(0, v4.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [left, right] = s.split('::');
  const l = left ? left.split(':') : [];
  const r = right === undefined ? null : right ? right.split(':') : [];
  const groups = r === null ? l : [...l, ...Array(8 - l.length - r.length).fill('0'), ...r];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':') + '::/64';
}

/** The per-visitor key for rate limits and bounds: clientIp, with IPv6 cut to its /64 (rateKey). */
export function clientKey(req, trustedProxies = []) {
  return rateKey(clientIp(req, trustedProxies));
}

const HEX_RE = /^(?:[0-9a-f]{2})+$/;
export function hexField(v, bytes, name) {
  if (typeof v !== 'string' || v.length !== bytes * 2 || !HEX_RE.test(v)) throw new HttpError(400, `bad_${name}`);
  return Uint8Array.from(Buffer.from(v, 'hex'));
}
