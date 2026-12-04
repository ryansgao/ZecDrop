// Mock key service (FORMAT-v1 section 4). Stands in for the NEAR gate contract + v1.signer CKD.
//   GET  /mpk                                         -> { mpk }
//   POST /release { identity, attestation, app_pk, expiry } -> { encrypted_d }
// `expiry` is required because the attestation signs identity || app_pk || expiry (section 4); see README.
import { createServer } from 'node:http';
import { bytesToHex } from '@noble/hashes/utils.js';
import { ATTEST_MODES, verifyAttestation } from './attestation.js';
import { deriveD, mpkFromMsk } from './bls.js';
import { HttpError, clientIp, corsHeaders, hexField, parseTrustedProxies, readJson, sendJson } from './http.js';
import { isIdentity } from './identity.js';
import { RateLimiter } from './ratelimit.js';
import { sealD } from './release.js';

export const DEFAULTS = Object.freeze({
  maxAttestationTtlSec: 600, // reject attestations that claim to live longer than this
  perIdentity: { limit: 10, windowMs: 60 * 60 * 1000 },
  perIp: { limit: 60, windowMs: 60 * 1000 },
});

/**
 * @param {object} o
 * @param {bigint} o.msk                    master secret scalar
 * @param {Uint8Array} o.attestorPublicKey  32-byte Ed25519 public key of the attestor
 * @param {'mock'|'real'} o.attestorMode    the ONLY attestation tag accepted (attestation.js); no default
 * @param {string[]} [o.trustedProxies]     IPs of the reverse proxy; X-Forwarded-For is read only from these peers
 * @param {() => number} [o.now]            ms clock (tests)
 * @param {string[]} [o.allowedOrigins]     CORS origins ('*' for dev)
 */
export function createKeyService({
  msk,
  attestorPublicKey,
  attestorMode,
  trustedProxies = [],
  now = () => Date.now(),
  allowedOrigins = ['*'],
  maxAttestationTtlSec = DEFAULTS.maxAttestationTtlSec,
  perIdentity = DEFAULTS.perIdentity,
  perIp = DEFAULTS.perIp,
  log = () => {},
}) {
  if (!(attestorPublicKey instanceof Uint8Array) || attestorPublicKey.length !== 32) {
    throw new Error('attestorPublicKey must be 32 bytes');
  }
  if (!ATTEST_MODES.includes(attestorMode)) throw new Error('attestorMode must be mock or real');
  const proxies = parseTrustedProxies(trustedProxies);
  const mpkHex = bytesToHex(mpkFromMsk(msk));
  const idLimiter = new RateLimiter({ ...perIdentity, now });
  const ipLimiter = new RateLimiter({ ...perIp, now });

  async function release(req) {
    if (!ipLimiter.hit(clientIp(req, proxies))) throw new HttpError(429, 'rate_limited');
    const body = await readJson(req);
    const { identity, expiry } = body;
    if (!isIdentity(identity)) throw new HttpError(400, 'bad_identity');
    const appPk = hexField(body.app_pk, 32, 'app_pk');
    const signature = hexField(body.attestation, 64, 'attestation');
    if (!Number.isSafeInteger(expiry) || expiry <= 0) throw new HttpError(400, 'bad_expiry');

    const nowSec = Math.floor(now() / 1000);
    if (expiry <= nowSec) throw new HttpError(401, 'attestation_expired');
    if (expiry - nowSec > maxAttestationTtlSec) throw new HttpError(401, 'attestation_ttl_too_long');
    if (!verifyAttestation({ identity, appPk, expiry, signature, attestorPublicKey, mode: attestorMode })) {
      throw new HttpError(401, 'bad_attestation');
    }
    // Counted only after a valid attestation, so forged requests cannot burn a victim's quota.
    if (!idLimiter.hit(identity)) throw new HttpError(429, 'rate_limited');

    let sealed;
    try {
      sealed = sealD(deriveD(msk, identity), appPk);
    } catch {
      throw new HttpError(400, 'bad_app_pk'); // small-order X25519 key
    }
    log({ event: 'release', identity });
    return { encrypted_d: bytesToHex(sealed) };
  }

  async function handler(req, res) {
    const cors = corsHeaders(req, allowedOrigins);
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          ...cors,
          'access-control-allow-methods': 'GET, POST',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '600',
        });
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/mpk') return sendJson(res, 200, { mpk: mpkHex }, cors);
      if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { ok: true }, cors);
      if (req.method === 'POST' && url.pathname === '/release') return sendJson(res, 200, await release(req), cors);
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.code }, cors);
      log({ event: 'error', message: String(e?.message || e) });
      return sendJson(res, 500, { error: 'internal' }, cors);
    }
  }

  return { handler, mpk: mpkHex, attestorMode, server: () => createServer(handler) };
}
