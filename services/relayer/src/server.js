// Claim relayer (FORMAT-v1 section 4, NEAR version). The claim page cannot pay NEAR gas, so it hands the relayer the
// gate.claim arguments and the relayer sends the transaction from its own account.
//   POST /claim { identity, expiry, attestation, app_public_key } -> { big_y, big_c, tx }
//   GET  /config -> { gate, signer, domain_id, network, attestor_public_key [, mpk (mock only)] }
//   GET  /health -> { ok, backend, gate, network }
// Gas is paid by our account, so every claim is checked here first, the way the gate would check it: an invalid
// claim is refused before any transaction and costs nothing. Then per-identity and global daily limits.
// Replays: gate.claim's arguments are public on NEAR once the first transaction lands, so anyone can re-post a real
// claim body until it expires. One claim tuple is sent at most once: a repeat shares the first request's outcome
// (in flight or settled) and counts against no limit. The cached answer is harmless to hand out, because only the holder
// of the app key's scalar can unmask it. A shared outcome that timed out (near_timeout, with its tx) is read again on a
// repeat (backend.outcome): the MPC may have answered since, and the page's "Try again" re-sends the same body.
import { createServer } from 'node:http';
import { isGateIdentity, parseAppKey, verifyAttestation } from './ckd.js';
import { HttpError, clientKey, corsHeaders, hexField, isLoopbackAddress, parseTrustedProxies, readJson, sendJson } from './http.js';
import { RateLimiter } from './ratelimit.js';

export const DEFAULTS = Object.freeze({
  // Per IP: a flood guard only, sized for a room behind one NAT (a hackathon, campus wifi): each claimer makes 1-2
  // claims (recipient, then the sender's reclaim copy), so 120 a minute lets ~60 people open cards in the same minute.
  // It never guards gas: a claim that sends a transaction needs an attestor-signed attestation, and those are bounded by
  // the per-identity limit and the daily cap below; a replayed body is answered from cache and sends nothing.
  perIp: { limit: 120, windowMs: 60 * 1000 },
  perIdentity: { limit: 6, windowMs: 60 * 60 * 1000 },
  dailyCap: 300,
  minExpiryMarginSec: 5, // the transaction needs a block or two; an attestation about to expire would fail on chain
  refreshAfterMs: 60 * 1000, // a failed signature check re-reads the gate's attestor key at most once a minute
});
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @param {object} o
 * @param {object} o.backend               near-backend.js or mock-backend.js, already init()ed (backend.config set)
 * @param {string[]} [o.trustedProxies]    IPs of the reverse proxy; X-Forwarded-For is read only from these peers
 * @param {string[]} [o.allowedOrigins]    CORS origins (the pages are same-origin behind /api/near; '*' only for dev)
 * @param {number} [o.dailyCap]            claims sent per 24 h window, all callers together
 */
export function createRelayer({
  backend,
  trustedProxies = [],
  allowedOrigins = [],
  now = () => Date.now(),
  perIp = DEFAULTS.perIp,
  perIdentity = DEFAULTS.perIdentity,
  dailyCap = DEFAULTS.dailyCap,
  minExpiryMarginSec = DEFAULTS.minExpiryMarginSec,
  refreshAfterMs = DEFAULTS.refreshAfterMs,
  log = () => {},
}) {
  const cfg = backend?.config;
  if (!cfg) throw new Error('backend must be initialised (await backend.init()) before createRelayer');
  if (!Number.isSafeInteger(dailyCap) || dailyCap < 0) throw new Error('dailyCap must be a non-negative integer');
  const proxies = parseTrustedProxies(trustedProxies);
  // The attestor key can be rotated on the gate (set_attestor_public_key), so it is read from backend.config per request.
  const attestorKey = () => Uint8Array.from(Buffer.from(backend.config.attestor_public_key, 'hex'));
  const ipLimiter = new RateLimiter({ ...perIp, now });
  const idLimiter = new RateLimiter({ ...perIdentity, now });
  const dayLimiter = new RateLimiter({ limit: dailyCap, windowMs: DAY_MS, now });
  /** identity|expiry|app_public_key -> { outcome: Promise, expiresMs }. At most dailyCap live entries. */
  const sent = new Map();
  const forgetExpired = (t) => {
    for (const [k, v] of sent) if (v.expiresMs <= t) sent.delete(k);
  };

  const publicConfig = () => {
    const c = backend.config;
    return {
      gate: c.gate,
      signer: c.signer,
      domain_id: c.domain_id,
      network: c.network,
      attestor_public_key: c.attestor_public_key,
      ...(c.mpk ? { mpk: c.mpk } : {}),
    };
  };

  /** Verify against the gate's current key. On failure, if the backend can re-read the gate and its copy is older
   *  than refreshAfterMs, re-read once (a rotated key would otherwise refuse every claim until the next timer). */
  async function attested(args) {
    if (verifyAttestation({ ...args, attestorPublicKey: attestorKey(), mode: cfg.attestor_mode })) return true;
    if (!backend.refresh || now() - backend.configReadAt < refreshAfterMs) return false;
    try {
      if (!(await backend.refresh())) return false;
    } catch (e) {
      log({ event: 'refresh_failed', message: String(e?.message || e) });
      return false;
    }
    return verifyAttestation({ ...args, attestorPublicKey: attestorKey(), mode: cfg.attestor_mode });
  }
  const health = { ok: true, backend: backend.kind, gate: cfg.gate, network: cfg.network };

  async function claim(req) {
    if (!ipLimiter.hit(clientKey(req, proxies))) throw new HttpError(429, 'rate_limited');
    const body = await readJson(req);
    const { identity, expiry } = body;
    if (!isGateIdentity(identity, cfg.network)) throw new HttpError(400, 'bad_identity');
    const signature = hexField(body.attestation, 64, 'attestation');
    const appPk = hexField(body.app_public_key, 144, 'app_public_key');
    if (!Number.isSafeInteger(expiry) || expiry <= 0) throw new HttpError(400, 'bad_expiry');

    const nowSec = Math.floor(now() / 1000);
    if (expiry <= nowSec + minExpiryMarginSec) throw new HttpError(401, 'attestation_expired');
    if (expiry > nowSec + cfg.max_expiry_ahead_s) throw new HttpError(401, 'attestation_ttl_too_long');
    if (!(await attested({ identity, appPk, expiry, signature }))) throw new HttpError(401, 'bad_attestation');
    // After the signature, so only attested requests cost two pairings.
    if (!parseAppKey(appPk)) throw new HttpError(400, 'bad_app_public_key');
    // Hex fields are lowercase-only (hexField), so this string is canonical. The attestation is not part of the key:
    // the tuple is what the gate acts on, and keying on it does not depend on signatures being non-malleable.
    const key = `${identity}|${expiry}|${body.app_public_key}`;
    const t = now();
    forgetExpired(t);
    const earlier = sent.get(key);
    if (earlier) {
      log({ event: 'claim_repeat', identity });
      return repeat(earlier);
    }
    // Counted only on the first sight of a valid attestation, so neither forged requests nor replays of a real one
    // can burn a victim's quota or the daily cap. The identity is one X account's identity for one card, so this
    // refusal has its own code and says when the window resets (the per-IP one above is a minute, this is an hour).
    if (!idLimiter.hit(identity)) {
      throw new HttpError(429, 'identity_rate_limited', { retry_after_s: Math.ceil(idLimiter.retryAfterMs(identity) / 1000) });
    }
    const idWindow = idLimiter.windowStart(identity);
    if (!dayLimiter.hit('all')) {
      idLimiter.undo(identity, idWindow); // nothing was sent: the identity's hour is not charged for the site's cap
      throw new HttpError(429, 'daily_cap_reached');
    }
    const dayWindow = dayLimiter.windowStart('all');

    const outcome = backend.claim({ identity, expiry, attestation: body.attestation, app_public_key: body.app_public_key });
    sent.set(key, { outcome, expiresMs: expiry * 1000 });
    try {
      const out = await outcome;
      log({ event: 'claim', tx: out.tx, identity });
      return out;
    } catch (e) {
      // A failure that carries a tx hash means a transaction was sent (it ran, or may still land): keep it, so a
      // repeat gets the same error and no second transaction. A failure before any transaction was sent (RPC down,
      // relayer unfunded, node refused it) is forgotten, so the claimant can simply try again, and its quota is given
      // back: a NEAR outage must not use up the identity's hour or the site's daily cap while no claim was sent. Inside
      // the same-outcome guard, so concurrent repeats sharing this outcome refund the one counted hit once.
      if (!e?.extra?.tx && sent.get(key)?.outcome === outcome) {
        sent.delete(key);
        idLimiter.undo(identity, idWindow);
        dayLimiter.undo('all', dayWindow);
      }
      // The gate refused a signature our copy of its key accepted: the key was rotated since we read it. Re-read now,
      // so the next forged-or-stale attestation is refused here, before it costs gas.
      if (e?.code === 'bad_attestation' && backend.refresh) {
        backend.refresh().catch((err) => log({ event: 'refresh_failed', message: String(err?.message || err) }));
      }
      throw e;
    }
  }

  /**
   * A repeat shares the first request's outcome. If that was near_timeout with a tx, the transaction may have executed
   * since (a late MPC answer): re-read it, once for all concurrent repeats. A success, or a final failure, replaces the
   * cached outcome; another timeout keeps the first error, and the next repeat reads again.
   */
  function repeat(entry) {
    return entry.outcome.catch((e) => {
      if (e?.code !== 'near_timeout' || !e.extra?.tx || !backend.outcome) throw e;
      entry.repoll ??= backend.outcome(e.extra.tx).then(
        (out) => {
          entry.outcome = Promise.resolve(out);
          return out;
        },
        (err) => {
          entry.repoll = null;
          if (err?.code === 'near_timeout') throw e;
          entry.outcome = Promise.reject(err);
          entry.outcome.catch(() => {});
          throw err;
        },
      );
      return entry.repoll;
    });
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
      if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, health, cors);
      if (req.method === 'GET' && url.pathname === '/config') return sendJson(res, 200, publicConfig(), cors);
      if (req.method === 'POST' && url.pathname === '/claim') return sendJson(res, 200, await claim(req), cors);
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) {
        if (e.status >= 500) log({ event: 'claim_failed', error: e.code, ...e.extra });
        return sendJson(res, e.status, { error: e.code, ...e.extra }, cors);
      }
      log({ event: 'error', message: String(e?.message || e) });
      return sendJson(res, 500, { error: 'internal' }, cors);
    }
  }

  /** node:http server. The mock backend releases keys from a local msk, so it closes itself (and emits 'error') if it
   *  finds itself listening on anything but loopback. */
  function server() {
    const srv = createServer(handler);
    srv.requestTimeout = 120_000; // a claim answers within its 80 s budget (near-backend.js claimBudgetMs)
    if (backend.kind === 'mock') {
      srv.on('listening', () => {
        const a = srv.address();
        if (a && typeof a === 'object' && !isLoopbackAddress(a.address)) {
          srv.close();
          srv.emit('error', new Error(`mock backend refuses a non-loopback bind (${a.address}); use RELAYER_BACKEND=near`));
        }
      });
    }
    return srv;
  }

  return {
    handler,
    server,
    backend: backend.kind,
    get config() {
      return publicConfig();
    },
  };
}
