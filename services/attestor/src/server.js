// Attestor / sign-in checker (FORMAT-v1 section 5).
//   GET  /pubkey                                            -> { pubkey, mode[, bot_request_pubkey] }   (hex Ed25519; key service / gate
//                                                              are configured with pubkey; bot_request_pubkey when /requests is on)
//   GET  /health                                            -> { ok: true, mode }
//   POST /attest { x_access_token, x_id, salt, network, app_pk } -> { identity, attestation, expiry }   MOCK MODE ONLY
//   GET  /oauth/start?return_to=&app_pk=&network=&salts=<hex>[,<hex>]   -> 302 to X's authorize page (PKCE S256)
//                                                              + HttpOnly cookie holding H(state)
//   GET  /oauth/callback?code=&state=                       -> 302 to return_to#x_id=&expiry=&i0=&a0=[&i1=&a1=]
// Sign-in failures after return_to is known come back as 302 to return_to#error=<code> (never a raw JSON page); a
// state the attestor no longer knows (expired or restarted) goes to <first return origin>/c#error=signin_expired.
// One pushed out by newer sign-ins from the same address (src/oauth.js PendingStore) goes to its return_to#error=signin_crowded.
// In real mode the only way to an attestation is /oauth/callback: the X token there came from our own code exchange
// (our client id, our PKCE verifier), so it was issued to this app for this sign-in. POST /attest would trust any
// bearer token the caller holds, e.g. one minted for some other X app the victim once authorised, so it is 403.
// The OAuth path never hands the X access token to the browser: the attestor uses it once and revokes it.
// app_pk: 32-byte X25519 key for network r; 144-byte NEAR CKD key for t and m, checked (points + pairing) before
// anything is signed or a sign-in is started (src/appkey.js).
// Returning visitors (BACKLOG B2, src/session.js): a successful sign-in also sets a first-party session cookie
// (HttpOnly, Secure, SameSite=Strict, host-only, 30 days) saying "this browser proved X id N". Then, same-origin only:
//   POST /session                                           -> { signed_in, x_id?, handle?, expires?, sender_only? }
//   POST /session/attest { network, salts: [hex], app_pk }  -> { x_id, expiry, attestations: [{ identity, attestation }] }
//                                                              (a full session only; a sender session gets 401)
//   POST /session/end                                       -> { signed_in: false }  (clears the cookie)
//   POST /session/sender { card_hash }                      -> { x_id, handle, iat, signature }  (BACKLOG A2, src/sender.js:
//                                                              "this card was made by a browser signed in as @handle")
//   POST /session/mock { x_access_token: "mock:<id>", handle } -> { signed_in, x_id, handle, expires, sender_only }  MOCK MODE ONLY
// Short links (BACKLOG A3/A4, src/drops.js), when a drop store is configured:
//   POST /drops { link: <v=2 sealed link fragment> }       -> { id, path: "/d/<id>", keep_days }   (same-origin only, like /session*)
//   GET  /d/<id>                                            -> HTML: link-preview tags + a same-site refresh to /c#<link>
// Kept cards (BACKLOG D4, src/keeps.js), when a keep store is configured; same-origin only, a full session of the id only:
//   POST /keeps { link: <v=2&n=&h=&r= fragment> }          -> { id, x_id, count }   (kept under HMAC(keep key, session id))
//   POST /keeps/list {}                                     -> { x_id, keeps: [{ id, link, t, empty? }] }   (that id's only)
//   POST /keeps/empty { id, empty: true|false }              -> { id, x_id, empty }   (a label on that id's own card)
// One-tap requests (FORMAT-v1 6.1, src/requests.js), when a request store and the bot's public key are configured:
//   GET  /requests/<post id>?e=<expiry unix s>              -> { post_id, status: "open"|"expired" }
//                                                              | { post_id, status: "sent", card, path: "/d/<card>" }
//                                                              (+ paid: true once the sender's page saw the money)
//   POST /requests/<post id> { request: <signed fragment>, card: <short-link id> }   (same-origin only, a session of
//                                                              the request's signed sender) -> { post_id, status: "sent", card, path, created }
//   POST /requests/<post id>/paid { request, card }         -> { post_id, status: "sent", card, path, paid: true }  (the same
//                                                              checks; the Discord bot posts its message after this)
// Discord accounts (FORMAT-v1 rev 10, src/discord.js), when a Discord client is configured: GET /oauth/discord/start and
// /oauth/discord/callback take the same parameters and answer the same way as /oauth/start and /oauth/callback. Everywhere
// above, an x_id of a Discord account is `d<Discord user id>` (src/identity.js), so its sessions, limits, kept cards and
// proofs never mix with an X account's. A browser holds one session at a time: a new sign-in replaces it.
// ZEC price (src/price.js), when configured:
//   GET  /price/zec-usd                                     -> { pair, usd_per_zec, at, max_age_s, used, sources[, testnet, label] }
//                                                              | 503 { error: "price_unavailable", reason, sources }
// A full session without a card (the kept-cards page): GET /oauth/start?return_to=&signin=full -> X -> #signed_in=1.
// A sender signs in on the send page without a card: GET /oauth/start?return_to=&signin=1 -> X -> return_to#signed_in=1
// (no attestation). That sign-in sets a SENDER session (src/session.js): 1 hour, sender proofs only, refused by
// /session/attest, so it can never open a card (the sender's reclaim copies included) on the device it was made on. These answer only a request whose Origin is one of the pages' own origins (Sec-Fetch-Site, when sent, must be
// same-origin) and send no CORS headers: an attestation for the victim's id under an attacker's app key would release
// the victim's card key, so no other origin — not even a sibling subdomain, which is "same-site" — may obtain one.
import { createServer } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { appPkLength, isAppPkFor } from './appkey.js';
import { signAttestation } from './attestation.js';
import { HttpError, clientKey, corsHeaders, hexField, isLoopbackAddress, parseTrustedProxies, readJson, sendJson } from './http.js';
import { NETWORKS, computeIdentity, isAccountId, platformOf } from './identity.js';
import { PendingStore, buildAuthorizeUrl, exchangeCode, newPkce, revokeToken } from './oauth.js';
import { DROP_DEFAULTS, DROP_PAGE_HEADERS, canonicalDrop, checkedDropSender, dropBusyPage, dropId, dropMissingPage, dropPage } from './drops.js';
import { DISCORD_API_BASE, DISCORD_AUTHORIZE_URL, DISCORD_HEADERS, DISCORD_SCOPE, discordMe } from './discord.js';
import { KEEP_DEFAULTS, KEEP_ID_RE, canonicalKeep, keepPlatform } from './keeps.js';
import { REQUEST_DEFAULTS, REQUEST_TTL_SEC, parseRequest, verifyRequest } from './requests.js';
import { RateLimiter } from './ratelimit.js';
import { signSenderProof } from './sender.js';
import { SENDER_SESSION_TTL_SEC, SESSION_TTL_SEC, SessionCutoffs, cleanHandle, mintSession, readSession, sessionKeyFrom } from './session.js';
import { XAuthError, mockWhoAmI, realMe } from './x-identity.js';

/** Cookie binding an OAuth `state` to the browser that started the sign-in (login-CSRF defence). `__Host-` (host-only,
 *  Secure, Path=/) except on a loopback callback: a sibling subdomain must not be able to plant one, or it could finish
 *  its own X sign-in in the victim's browser and leave a session for its own id there. */
export const STATE_COOKIE = '__Host-zcard_oauth_state';
export const STATE_COOKIE_LOOPBACK = 'zcard_oauth_state';
const STATE_COOKIE_MAX_AGE = 600; // = PendingStore TTL
const stateHash = (state) => Buffer.from(sha256(utf8ToBytes(state))).toString('base64url');

function readCookies(req, name) {
  const out = [];
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) out.push(part.slice(i + 1).trim());
  }
  return out;
}

function sameString(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const DEFAULTS = Object.freeze({
  ttlSec: 300,
  // Per X id, counted per attestation (one per salt), not per request: each salt is an identity the relayer sends its
  // own gate.claim for, so these bound one account's share of the relayer's site-wide day (RELAYER_DAILY_CAP, 300).
  // Opening a card signs 1-2 salts (the recipient's and the sender's envelope; a retry after an expired proof signs
  // them again), so the day is 12 two-envelope openings, and one account can take at most 24 of the relayer's 300
  // (8%): using up the site's day takes 13 X accounts, each signed in with X, where one account did it in 7.5 hours
  // when the hour counted requests of 2 salts each.
  perXId: { limit: 20, windowMs: 60 * 60 * 1000 },
  perXIdDay: { limit: 24, windowMs: 24 * 60 * 60 * 1000 },
  // Per IP: a flood guard sized for a room behind one NAT. One recipient makes ~4 requests (session read, sign-in start,
  // callback or session attest, sign-out), so 240 a minute lets ~60 people sign in within the same minute. Cost is not
  // bounded here: attestations by perXId, paid X lookups by the lookup's own monthly cap and 24 h cache (lookup.js).
  perIp: { limit: 240, windowMs: 60 * 1000 },
});

/**
 * @param {object} o
 * @param {'mock'|'real'} o.mode
 * @param {Uint8Array} o.signingKey  Ed25519 seed (32 bytes)
 * @param {object} [o.oauth]          { clientId, clientSecret?, redirectUri, returnOrigins: string[] } enables /oauth/*
 * @param {object} [o.discord]        { clientId, clientSecret, redirectUri } enables /oauth/discord/* (needs oauth's returnOrigins)
 * @param {Uint8Array} [o.discordBotPublicKey]  the Discord bot's request key (its own, not the X bot's)
 * @param {Function} [o.fetch]        injected for tests (X API)
 * @param {string[]} [o.trustedProxies] IPs of the reverse proxy; X-Forwarded-For is read only from these peers
 * @param {string[]} [o.networks]     network letters this deployment signs for (ATTESTOR_NETWORKS); others are 400
 * In mock mode server() refuses to stay bound to a non-loopback address.
 */
export function createAttestor({
  mode,
  lookup = null,
  signingKey,
  oauth = null,
  discord = null,
  discordApiBase = DISCORD_API_BASE,
  fetch = globalThis.fetch,
  xApiBase,
  authorizeUrl,
  now = () => Date.now(),
  ttlSec = DEFAULTS.ttlSec,
  perXId = DEFAULTS.perXId,
  perXIdDay = DEFAULTS.perXIdDay,
  perIp = DEFAULTS.perIp,
  networks = NETWORKS,
  allowedOrigins = ['*'],
  trustedProxies = [],
  sessionTtlSec = SESSION_TTL_SEC,
  senderSessionTtlSec = SENDER_SESSION_TTL_SEC,
  sessionCutoffs = null,
  drops = null,
  dropLimits = {},
  keeps = null,
  keepLimits = {},
  requests = null,
  botPublicKey = null,
  discordBotPublicKey = null,
  requestLimits = {},
  price = null,
  publicOrigin = null,
  log = () => {},
}) {
  if (mode !== 'mock' && mode !== 'real') throw new Error('mode must be mock or real');
  if (!Array.isArray(networks) || !networks.length || !networks.every((n) => NETWORKS.includes(n))) throw new Error(`networks must be a non-empty list of ${NETWORKS.join(', ')}`);
  const proxies = parseTrustedProxies(trustedProxies);
  // Every per-visitor limit and bound keys on this: the address, an IPv6 one cut to its /64 (http.js rateKey).
  const ipOf = (req) => clientKey(req, proxies);
  const publicKey = ed25519.getPublicKey(signingKey);
  const pubkey = bytesToHex(publicKey);
  // Cookie path = the callback's path, so the cookie goes nowhere else; Secure unless the callback is on loopback
  // (plain-http local dev; Safari drops Secure cookies on http://localhost).
  const cbUrl = oauth?.redirectUri ? new URL(oauth.redirectUri) : null;
  const isLoopbackUrl = (u) => isLoopbackAddress(u.hostname.replace(/^\[|\]$/g, ''));
  const loopbackCb = cbUrl ? isLoopbackUrl(cbUrl) : false;
  const stateCookieOf = (redirectUri) => {
    const u = new URL(redirectUri);
    return isLoopbackUrl(u)
      ? { stateName: STATE_COOKIE_LOOPBACK, cookieAttrs: `Path=${u.pathname}; HttpOnly; SameSite=Lax` }
      : { stateName: STATE_COOKIE, cookieAttrs: 'Path=/; HttpOnly; SameSite=Lax; Secure' };
  };
  if (discord && !oauth?.returnOrigins?.length) throw new Error('Discord sign-in needs the return origins of the X sign-in');
  // The two sign-ins. `prefix` starts the page-facing error codes (x_denied, discord_denied).
  const providers = {
    x: oauth && {
      id: 'x', prefix: 'x', client: oauth, ...stateCookieOf(oauth.redirectUri), authorize: { authorizeUrl },
      exchange: { base: xApiBase }, me: realMe({ fetch, base: xApiBase }),
      revoke: (token) => revokeToken({ token, ...oauth, fetch, base: xApiBase }),
    },
    // No revoke: Discord ends every token of the same authorization with it, and this one is dropped here unused after
    // one call (never stored, never sent to the browser; it can read an id and a username).
    d: discord && {
      id: 'd', prefix: 'discord', client: discord, ...stateCookieOf(discord.redirectUri),
      authorize: { authorizeUrl: DISCORD_AUTHORIZE_URL, scope: DISCORD_SCOPE },
      exchange: { tokenUrl: `${discordApiBase}/oauth2/token`, headers: DISCORD_HEADERS }, me: discordMe({ fetch, base: discordApiBase }),
      revoke: () => {},
    },
  };
  // Session cookie: __Host- (host-only, Secure, Path=/: a sibling subdomain cannot set or overwrite it) except on a
  // loopback callback or in mock mode without OAuth, where pages are plain http and Secure cookies are dropped.
  const sessionSecure = cbUrl ? !loopbackCb : mode === 'real';
  const SESSION_COOKIE = sessionSecure ? '__Host-zecdrop_session' : 'zecdrop_session';
  const sessionAttrs = `Path=/; HttpOnly; SameSite=Strict${sessionSecure ? '; Secure' : ''}`;
  const sessionKey = sessionKeyFrom(signingKey);
  const cutoffs = sessionCutoffs ?? new SessionCutoffs({ ttlSec: sessionTtlSec, now });
  const sessionCookie = (xId, handle, { senderOnly = false } = {}) => {
    const ttlSec = senderOnly ? senderSessionTtlSec : sessionTtlSec;
    return `${SESSION_COOKIE}=${mintSession(sessionKey, { xId, handle, nowMs: now(), ttlSec, senderOnly })}; Max-Age=${ttlSec}; ${sessionAttrs}`;
  };
  const clearSessionCookie = `${SESSION_COOKIE}=; Max-Age=0; ${sessionAttrs}`;
  const xidLimiter = new RateLimiter({ ...perXId, now });
  const xidDayLimiter = new RateLimiter({ ...perXIdDay, now });
  const ipLimiter = new RateLimiter({ ...perIp, now });
  // Pending X sign-ins: 10,000 in all, 100 live per address (src/oauth.js).
  const pending = new PendingStore({ now });
  // Short-link writes: per visitor, and for the whole site per day (the store's own cap bounds what is kept).
  const dropIpLimiter = new RateLimiter({ ...(dropLimits.perIp ?? DROP_DEFAULTS.perIp), now });
  const dropDayLimiter = new RateLimiter({ ...(dropLimits.perDay ?? DROP_DEFAULTS.perDay), now });
  // Short-link reads (/d/<id>): their own per-visitor minute, so a room behind one NAT opening its links (and X's
  // crawler reading previews) never uses up the sign-in minute above, nor the other way round.
  const dropReadLimiter = new RateLimiter({ ...(dropLimits.readPerIp ?? DROP_DEFAULTS.readPerIp), now });
  // Kept-card writes: per visitor, per X account a day, and for the whole site a day (the store bounds what is kept).
  const keepIpLimiter = new RateLimiter({ ...(keepLimits.perIp ?? KEEP_DEFAULTS.perIp), now });
  const keepOwnerLimiter = new RateLimiter({ ...(keepLimits.perOwnerDay ?? KEEP_DEFAULTS.perOwnerDay), now });
  const keepDayLimiter = new RateLimiter({ ...(keepLimits.perDay ?? KEEP_DEFAULTS.perDay), now });
  // One-tap request marks: per X account an hour; status reads per visitor a minute (their own bucket, as /d reads).
  const requestXidLimiter = new RateLimiter({ ...(requestLimits.perXIdHour ?? REQUEST_DEFAULTS.perXIdHour), now });
  const requestReadLimiter = new RateLimiter({ ...(requestLimits.readPerIp ?? REQUEST_DEFAULTS.readPerIp), now });
  const pageOrigin = publicOrigin ?? oauth?.returnOrigins?.[0] ?? null;
  // Tells write buckets apart in the log without keeping addresses: an HMAC under a key that lives only in this process.
  const ipTagKey = randomBytes(32);
  const ipTag = (ip) => createHmac('sha256', ipTagKey).update(String(ip)).digest('hex').slice(0, 8);

  /** A network this deployment signs for: the testnet box signs t only, so its key never attests a mainnet identity. */
  function parseNetwork(n) {
    if (!NETWORKS.includes(n) || !networks.includes(n)) throw new HttpError(400, 'bad_network');
    return n;
  }

  /** app_pk for `network` (already parsed): right length for the network, and for t/m a valid CKD key pair. */
  function parseAppPk(v, network) {
    const pk = hexField(v, appPkLength(network), 'app_pk');
    if (!isAppPkFor(network, pk)) throw new HttpError(400, 'bad_app_pk');
    return pk;
  }

  /** Core: the X id is already proven; build signed attestations for each salt. */
  function attestFor(xId, salts, network, appPk) {
    // Its own codes: this is one X account's hour or day, not the per-IP minute ('rate_limited'), and the page says so.
    // Counted per salt (DEFAULTS), and both are checked before either is charged: a refused request costs nothing.
    const n = salts.length;
    if (!xidLimiter.room(xId, n)) throw new HttpError(429, 'xid_rate_limited');
    if (!xidDayLimiter.room(xId, n)) throw new HttpError(429, 'xid_daily_limited');
    xidLimiter.hit(xId, n);
    xidDayLimiter.hit(xId, n);
    const expiry = Math.floor(now() / 1000) + ttlSec;
    return salts.map((salt) => {
      const identity = computeIdentity(xId, salt, network);
      return { identity, attestation: bytesToHex(signAttestation(signingKey, identity, appPk, expiry, mode)), expiry };
    });
  }

  /** Mock mode only: token "mock:<id>" proves <id>. Real mode attests from /oauth/callback alone (see top). */
  async function attest(req) {
    if (mode !== 'mock') throw new HttpError(403, 'attest_disabled_in_real_mode');
    if (!ipLimiter.hit(ipOf(req))) throw new HttpError(429, 'rate_limited');
    const b = await readJson(req);
    if (!isAccountId(b.x_id)) throw new HttpError(400, 'bad_x_id');
    const salt = hexField(b.salt, 16, 'salt');
    const network = parseNetwork(b.network);
    let provenId;
    try {
      provenId = mockWhoAmI(b.x_access_token);
    } catch (e) {
      if (e instanceof XAuthError) throw new HttpError(e.status, e.code);
      throw e;
    }
    if (provenId !== b.x_id) throw new HttpError(403, 'x_id_mismatch');
    const appPk = parseAppPk(b.app_pk, network); // after the cheap checks: the pairing check costs ~25 ms
    const [out] = attestFor(provenId, [salt], network, appPk);
    log({ event: 'attest', x_id: provenId, identity: out.identity });
    return { body: out, cookie: sessionCookie(provenId, '') };
  }

  /** Session endpoints answer only the pages themselves (see top). Mock mode (loopback only) accepts loopback pages. */
  function requirePageOrigin(req) {
    const origin = req.headers.origin;
    let ok = false;
    if (typeof origin === 'string' && origin !== 'null') {
      if (oauth?.returnOrigins?.includes(origin) || origin === publicOrigin) ok = true;
      else if (mode === 'mock') {
        try {
          ok = isLoopbackAddress(new URL(origin).hostname.replace(/^\[|\]$/g, '')) || new URL(origin).hostname === 'localhost';
        } catch {
          ok = false;
        }
      }
    }
    const site = req.headers['sec-fetch-site'];
    if (!ok || (site !== undefined && site !== 'same-origin')) throw new HttpError(403, 'origin_not_allowed');
  }

  function currentSession(req) {
    for (const v of readCookies(req, SESSION_COOKIE)) {
      const s = readSession(sessionKey, v, now(), (id) => cutoffs.get(id));
      if (s) return s;
    }
    return null;
  }

  async function sessionRoute(path, req) {
    requirePageOrigin(req);
    if (!ipLimiter.hit(ipOf(req))) throw new HttpError(429, 'rate_limited');
    const b = await readJson(req);
    const s = currentSession(req);
    if (path === '/session/end') {
      // Ends every session of this id issued until now, on every browser (a copied cookie dies too).
      if (s) {
        try {
          cutoffs.bump(s.xId);
        } catch (e) {
          // The in-memory cutoff is set before the write, so it applies until a restart; the cookie is still cleared.
          log({ event: 'session_cutoff_write_failed', x_id: s.xId, message: String(e?.message || e) });
        }
        log({ event: 'session_end', x_id: s.xId });
      }
      return { body: { signed_in: false }, cookie: clearSessionCookie };
    }
    if (path === '/session') {
      if (!s) return { body: { signed_in: false } };
      const body = { signed_in: true, x_id: s.xId, handle: s.handle, expires: Math.floor(s.exp / 1000) };
      return { body: s.senderOnly ? { ...body, sender_only: true } : body };
    }
    if (path === '/session/mock') {
      // Mock mode's stand-in for the send page's X sign-in (the claim page's mock sign-in is POST /attest).
      if (mode !== 'mock') throw new HttpError(403, 'mock_signin_disabled_in_real_mode');
      let xId;
      try {
        xId = mockWhoAmI(b.x_access_token);
      } catch (e) {
        if (e instanceof XAuthError) throw new HttpError(e.status, e.code);
        throw e;
      }
      const handle = cleanHandle(b.handle, xId);
      if (b.handle !== undefined && b.handle !== '' && !handle) throw new HttpError(400, 'bad_handle');
      // full: the kept-cards page's mock sign-in (a full session, as its real sign-in, signin=full, gives).
      if (b.full === true) {
        return {
          body: { signed_in: true, x_id: xId, handle, expires: Math.floor(now() / 1000) + sessionTtlSec },
          cookie: sessionCookie(xId, handle),
        };
      }
      return {
        body: { signed_in: true, x_id: xId, handle, expires: Math.floor(now() / 1000) + senderSessionTtlSec, sender_only: true },
        cookie: sessionCookie(xId, handle, { senderOnly: true }),
      };
    }
    if (path === '/session/sender') {
      // BACKLOG A2: sign "a browser signed in as (x_id, handle) since iat made the card with this hash". The hash is
      // the page's; the id and handle are the session's, never the request's.
      if (!s) throw new HttpError(401, 'no_session');
      if (!s.handle) throw new HttpError(409, 'no_handle');
      const cardHash = hexField(b.card_hash, 32, 'card_hash');
      const iat = Math.floor(s.iat / 1000);
      const signature = bytesToHex(signSenderProof(signingKey, s.xId, s.handle, iat, cardHash, mode));
      log({ event: 'sender_proof', x_id: s.xId });
      return { body: { x_id: s.xId, handle: s.handle, iat, signature } };
    }
    // /session/attest
    if (!s) throw new HttpError(401, 'no_session');
    // The send page's sign-in signs sender proofs only: it must never open a card (BACKLOG A2 review).
    if (s.senderOnly) throw new HttpError(401, 'sender_only_session');
    const network = parseNetwork(b.network);
    if (!Array.isArray(b.salts) || b.salts.length < 1 || b.salts.length > 2) throw new HttpError(400, 'bad_salts');
    const salts = b.salts.map((x) => hexField(x, 16, 'salt'));
    const appPk = parseAppPk(b.app_pk, network);
    const outs = attestFor(s.xId, salts, network, appPk);
    log({ event: 'session_attest', x_id: s.xId, n: outs.length });
    return { body: { x_id: s.xId, expiry: outs[0].expiry, attestations: outs.map(({ identity, attestation }) => ({ identity, attestation })) } };
  }

  /** POST /drops: keep a sealed link's public fields under its short id (src/drops.js). */
  async function putDrop(req) {
    requirePageOrigin(req);
    const ip = ipOf(req);
    if (!ipLimiter.hit(ip) || !dropIpLimiter.hit(ip)) throw new HttpError(429, 'drop_rate_limited');
    const b = await readJson(req);
    const drop = canonicalDrop(b.link);
    // The site's day counts stored links only: a malformed write, a repeat of a stored link or a full store costs it
    // nothing, and a repeat is answered even when the day is used up. Checked and charged with no wait in between.
    if (!drops.get(dropId(drop.fragment)) && !dropDayLimiter.room('site')) throw new HttpError(429, 'drop_daily_limit');
    let put;
    try {
      put = drops.put(drop);
    } catch (e) {
      if (e instanceof HttpError && e.code === 'store_full') log({ event: 'drop_store_full', n: drops.size });
      throw e;
    }
    if (put.created) {
      dropDayLimiter.hit('site');
      log({ event: 'drop_put', id: put.id, n: drops.size, ip_tag: ipTag(ip) });
    }
    // keep_days: the send page tells the sender how long the short link (and the reclaim copy behind it) is kept.
    return { id: put.id, path: `/d/${put.id}`, keep_days: drops.ttlDays };
  }

  /**
   * POST /keeps, /keeps/list and /keeps/empty (src/keeps.js): a full session's own kept cards. The id is always the session's, never
   * the request's; a sender session (the send page's one-hour sign-in) is refused, as for /session/attest.
   */
  async function keepRoute(path, req) {
    requirePageOrigin(req);
    const ip = ipOf(req);
    if (!ipLimiter.hit(ip)) throw new HttpError(429, 'rate_limited');
    const s = currentSession(req);
    if (!s) throw new HttpError(401, 'no_session');
    if (s.senderOnly) throw new HttpError(401, 'sender_only_session');
    const b = await readJson(req);
    if (path === '/keeps/list') {
      if (Object.keys(b).length) throw new HttpError(400, 'bad_request');
      return { x_id: s.xId, keeps: keeps.list(s.xId) };
    }
    if (path === '/keeps/empty') {
      if (Object.keys(b).sort().join() !== 'empty,id' || typeof b.empty !== 'boolean' || !KEEP_ID_RE.test(b.id)) throw new HttpError(400, 'bad_request');
      const { empty } = keeps.setEmpty(s.xId, b.id, b.empty, () => {
        if (!keepIpLimiter.hit(ip)) throw new HttpError(429, 'keep_rate_limited');
      });
      return { id: b.id, x_id: s.xId, empty };
    }
    // Exactly { link }: nothing else is accepted, so no field can carry a card secret in (see src/keeps.js).
    const fields = Object.keys(b);
    if (fields.length !== 1 || fields[0] !== 'link') throw new HttpError(400, 'bad_keep');
    const fragment = canonicalKeep(b.link);
    // A card says which platform's account opens it; one kept under the other platform could never be opened from there.
    if (keepPlatform(fragment) !== platformOf(s.xId)) throw new HttpError(400, 'bad_keep');
    if (!keepIpLimiter.hit(ip)) throw new HttpError(429, 'keep_rate_limited');
    // The account's and the site's days count stored cards only, as for short links (POST /drops): a repeat of a card
    // this account keeps, a 409 or a 507 costs them nothing, and a repeat is answered when the day is used up (the claim
    // page posts again when it could not check an answer). Checked and charged with no wait in between.
    if (!keeps.holds(s.xId, fragment)) {
      if (!keepOwnerLimiter.room(s.xId)) throw new HttpError(429, 'keep_account_daily_limit');
      if (!keepDayLimiter.room('site')) throw new HttpError(429, 'keep_daily_limit');
    }
    let put;
    try {
      put = keeps.put(s.xId, fragment);
    } catch (e) {
      if (e instanceof HttpError && e.status === 507) log({ event: 'keep_store_full', code: e.code, n: keeps.size });
      throw e;
    }
    if (put.created) {
      keepOwnerLimiter.hit(s.xId);
      keepDayLimiter.hit('site');
      log({ event: 'keep_put', n: keeps.size, ip_tag: ipTag(ip) });
    }
    return { id: put.id, x_id: s.xId, count: keeps.count(s.xId) };
  }

  /** Each platform's bot signs with its own key, so a leak of one cannot make requests in the other's name. */
  const botKeyOf = (accountId) => (platformOf(accountId) === 'd' ? discordBotPublicKey : botPublicKey);

  /**
   * GET /requests/<post id>?e=<expiry>: open | sent (+ card) | expired. Only a sent mark is stored; "open" and "expired"
   * come from the request's own expiry, which the caller reads from the signed link (the server keeps no copy of it).
   */
  function requestStatus(postId, url, req) {
    if (!requests) throw new HttpError(503, 'requests_not_configured');
    if (!requestReadLimiter.hit(ipOf(req))) throw new HttpError(429, 'rate_limited');
    if (!isAccountId(postId)) throw new HttpError(400, 'bad_post_id');
    if (!botKeyOf(postId)) throw new HttpError(503, 'requests_not_configured');
    const have = requests.get(postId);
    if (have) return { post_id: postId, status: 'sent', card: have.card, path: `/d/${have.card}`, ...(have.paid ? { paid: true } : {}) };
    const e = url.searchParams.get('e');
    if (!/^[1-9][0-9]{0,10}$/.test(e ?? '')) throw new HttpError(400, 'bad_expiry');
    return { post_id: postId, status: now() >= Number(e) * 1000 ? 'expired' : 'open' };
  }

  /**
   * POST /requests/<post id> { request, card }: the sender's page says "sent, as this card". Once per request, only by
   * a session of the request's signed sender, only for a request the bot signed (pinned key) that has not expired, and
   * only with a short link this site stores. Nothing but post id -> card (and the expiry, to delete it) is kept.
   * `paid` (POST /requests/<post id>/paid): the same page saw the money reach that card. It is the sender's word: the
   * chain hides who paid what, so nothing here can check it. A false one only gets the bot to announce an empty card in
   * the sender's own name, which the card's page then shows as empty.
   */
  async function markRequest(postId, req, { paid = false } = {}) {
    if (!requests) throw new HttpError(503, 'requests_not_configured');
    requirePageOrigin(req);
    if (!ipLimiter.hit(ipOf(req))) throw new HttpError(429, 'rate_limited');
    if (!isAccountId(postId)) throw new HttpError(400, 'bad_post_id');
    if (!botKeyOf(postId)) throw new HttpError(503, 'requests_not_configured');
    const s = currentSession(req);
    if (!s) throw new HttpError(401, 'no_session');
    const b = await readJson(req);
    const keys = Object.keys(b).sort();
    if (keys.length !== 2 || keys[0] !== 'card' || keys[1] !== 'request') throw new HttpError(400, 'bad_request');
    const from = parseRequest(b.request)?.req.from;
    const r = from && botKeyOf(from) ? verifyRequest(botKeyOf(from), b.request) : null;
    if (!r) throw new HttpError(400, 'bad_request_signature');
    if (r.p !== postId) throw new HttpError(400, 'request_post_mismatch');
    if (!networks.includes(r.n)) throw new HttpError(400, 'bad_network');
    if (s.xId !== r.from) throw new HttpError(403, 'not_request_sender');
    if (typeof b.card !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(b.card)) throw new HttpError(400, 'bad_card');
    if (paid) {
      if (!requests.markPaid(postId, b.card)) throw new HttpError(409, 'request_card_mismatch');
      log({ event: 'request_paid', post_id: postId, card: b.card });
      return { post_id: postId, status: 'sent', card: b.card, path: `/d/${b.card}`, paid: true };
    }
    const done = (card, created) => ({ post_id: postId, status: 'sent', card, path: `/d/${card}`, created });
    // Checked and written with no wait in between (no await below), so two tabs cannot both mark it.
    const have = requests.get(postId);
    if (have) {
      if (have.card === b.card) return done(have.card, false); // a retry after a lost answer
      throw new HttpError(409, 'request_already_sent');
    }
    const nowS = Math.floor(now() / 1000);
    if (nowS >= r.e) throw new HttpError(410, 'request_expired');
    // A bot's request lives 24 h (a little clock slack): a longer one is not the bot's, and would be kept longer.
    if (r.e > nowS + REQUEST_TTL_SEC + 600) throw new HttpError(400, 'bad_expiry');
    if (drops) {
      const drop = drops.get(b.card);
      if (!drop) throw new HttpError(404, 'unknown_card');
      // A card whose sender proof names another account was not made by this sender.
      const sender = checkedDropSender(drop, publicKey, mode);
      if (sender && sender.xId !== r.from) throw new HttpError(409, 'card_sender_mismatch');
    }
    if (!requestXidLimiter.room(s.xId)) throw new HttpError(429, 'request_rate_limited');
    const m = requests.markSent(postId, b.card, r.e);
    if (m.full) {
      log({ event: 'request_store_full', n: requests.size });
      throw new HttpError(507, 'store_full');
    }
    requestXidLimiter.hit(s.xId);
    log({ event: 'request_sent', post_id: postId, card: b.card }); // no amount, no recipient
    return done(m.card, true);
  }

  /** GET /d/<id>: the preview page, or a plain "not found" page (never a JSON body: people and X's crawler land here). */
  function dropRoute(id, req, res) {
    if (!dropReadLimiter.hit(ipOf(req))) {
      res.writeHead(429, { ...DROP_PAGE_HEADERS, 'retry-after': '60' });
      return res.end(dropBusyPage());
    }
    const drop = drops.get(id);
    if (!drop) {
      res.writeHead(404, DROP_PAGE_HEADERS);
      return res.end(dropMissingPage());
    }
    const sender = checkedDropSender(drop, publicKey, mode);
    res.writeHead(200, DROP_PAGE_HEADERS);
    return res.end(dropPage({ id, drop, sender, origin: pageOrigin }));
  }

  function returnTarget(raw) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new HttpError(400, 'bad_return_to');
    }
    if (!oauth.returnOrigins.includes(u.origin)) throw new HttpError(400, 'return_to_not_allowed');
    u.hash = '';
    return u.toString();
  }

  /** Returns { location, cookie }: the cookie carries H(state) so only this browser can finish the sign-in. */
  function oauthStart(url, req, provider) {
    if (!provider) throw new HttpError(501, 'oauth_not_configured');
    const q = url.searchParams;
    // A bad or foreign return_to is the one failure answered here (JSON 400): there is no page of ours to send the
    // browser back to, and sending it to that address would make this an open redirect.
    const returnTo = returnTarget(q.get('return_to'));
    try {
      return oauthStartFor(q, req, returnTo, provider);
    } catch (e) {
      // Every other failure (rate limit, bad card parameters, too many pending sign-ins) is a full-page navigation away
      // from the card: send the browser back to it with a readable #error=<code> instead of a raw JSON page.
      if (!(e instanceof HttpError)) log({ event: 'error', message: String(e?.message || e) });
      return { location: `${returnTo}#${new URLSearchParams({ error: e instanceof HttpError ? e.code : 'internal' })}`, cookie: null };
    }
  }

  function oauthStartFor(q, req, returnTo, provider) {
    const { stateName, cookieAttrs, client } = provider;
    if (!ipLimiter.hit(ipOf(req))) throw new HttpError(429, 'rate_limited');
    const stateCookie = (state) => `${stateName}=${stateHash(state)}; Max-Age=${STATE_COOKIE_MAX_AGE}; ${cookieAttrs}`;
    const authorize = (state, challenge) => buildAuthorizeUrl({ clientId: client.clientId, redirectUri: client.redirectUri, state, challenge, ...provider.authorize });
    if (q.get('signin') === '1' || q.get('signin') === 'full') {
      // Sign-in only: sets the session, attests nothing. signin=1 (the send page, BACKLOG A2) gives a sender session;
      // signin=full (the kept-cards page, BACKLOG D4) a full one, as a claim's sign-in does, so the page can list and
      // open that account's kept cards. Card parameters are refused so a request cannot be one thing in the
      // attestor's eyes and another in the page's.
      if (q.has('app_pk') || q.has('salts') || q.has('network')) throw new HttpError(400, 'signin_takes_no_card');
      const { verifier, challenge } = newPkce();
      const state = pending.put({ provider: provider.id, verifier, returnTo, signinOnly: true, full: q.get('signin') === 'full' }, ipOf(req));
      return { location: authorize(state, challenge), cookie: stateCookie(state) };
    }
    const network = parseNetwork(q.get('network'));
    const saltsRaw = (q.get('salts') || '').split(',');
    if (saltsRaw.length < 1 || saltsRaw.length > 2) throw new HttpError(400, 'bad_salts');
    const salts = saltsRaw.map((s) => hexField(s, 16, 'salt'));
    const appPk = parseAppPk(q.get('app_pk'), network);
    const { verifier, challenge } = newPkce();
    const state = pending.put({ provider: provider.id, verifier, returnTo, appPk, network, salts }, ipOf(req));
    return { location: authorize(state, challenge), cookie: stateCookie(state) };
  }

  async function oauthCallback(url, req, res, provider) {
    if (!provider) throw new HttpError(501, 'oauth_not_configured');
    const { stateName, cookieAttrs, client, prefix } = provider;
    const q = url.searchParams;
    const state = q.get('state');
    if (!state) throw new HttpError(400, 'bad_state');
    // The state must come back to the browser that started it. Checked before take(), so a forged callback (someone
    // else's code + state, no cookie) neither attests nor burns the pending entry.
    const h = stateHash(state);
    // A state this process no longer knows: the sign-in took longer than the pending entry lives (10 min, = the state
    // cookie's Max-Age), or the attestor restarted meanwhile. Its return_to is gone with it, so the browser goes to the
    // pages' own claim page (a fixed origin from config, never one from the request) with a readable error. No code
    // exchange and no attestation happen on this path.
    const expiredBack = () => `${oauth.returnOrigins[0]}/c#${new URLSearchParams({ error: 'signin_expired' })}`;
    if (!readCookies(req, stateName).some((c) => sameString(c, h))) {
      // Not this browser's sign-in (or the cookie was lost, e.g. an app hand-off on a phone). Do not attest and do not
      // burn the entry; if the state is known, send the browser back to its card page with a readable error.
      const known = pending.peek(state);
      if (known) return `${known.returnTo}#${new URLSearchParams({ error: 'state_not_bound_to_browser' })}`;
      return expiredBack();
    }
    const cookies = [`${stateName}=; Max-Age=0; ${cookieAttrs}`];
    res.setHeader('set-cookie', cookies);
    const p = pending.take(state);
    if (!p) {
      // Pushed out by newer sign-ins from the same address (more than 100 in flight from one network: src/oauth.js):
      // back to its own page with words for that, not "took more than 10 minutes".
      const pushed = pending.evicted(state);
      return pushed ? `${pushed.returnTo}#${new URLSearchParams({ error: 'signin_crowded' })}` : expiredBack();
    }
    // A code from one platform never finishes a sign-in started at the other.
    if (p.provider !== provider.id) return expiredBack();
    const back = (params) => `${p.returnTo}#${new URLSearchParams(params)}`;
    // Only access_denied means the person said no; any other error from X (server_error, temporarily_unavailable,
    // invalid_request), or no code at all, is X failing, not the person refusing.
    const xError = q.get('error');
    if (xError === 'access_denied') return back({ error: `${prefix}_denied` });
    if (xError || !q.get('code')) return back({ error: `${prefix}_error` });
    let token;
    try {
      token = await exchangeCode({ code: q.get('code'), verifier: p.verifier, ...client, fetch, ...provider.exchange });
    } catch {
      return back({ error: 'token_exchange_failed' });
    }
    try {
      const me = await provider.me(token);
      const xId = me.id;
      // X proved the id: remember this browser (B2) even if attesting below fails (e.g. rate limited). The send page's
      // sign-in (signin=1) gets a sender session only: 1 hour, no attestations.
      cookies.push(sessionCookie(xId, me.username, { senderOnly: !!p.signinOnly && !p.full }));
      res.setHeader('set-cookie', cookies);
      if (p.signinOnly) {
        log({ event: 'oauth_signin', x_id: xId, ...(p.full ? { full: true } : {}) });
        return back({ signed_in: '1' });
      }
      const outs = attestFor(xId, p.salts, p.network, p.appPk);
      const params = { x_id: xId, expiry: String(outs[0].expiry) };
      outs.forEach((o, i) => Object.assign(params, { [`i${i}`]: o.identity, [`a${i}`]: o.attestation }));
      log({ event: 'oauth_attest', x_id: xId, n: outs.length });
      return back(params);
    } catch (e) {
      return back({ error: e instanceof HttpError ? e.code : e instanceof XAuthError ? e.code : 'internal' });
    } finally {
      await provider.revoke(token);
    }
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
      // bot_request_pubkey: the bot key this attestor pins for /requests (a cross-check for the /r page, which pins its
      // own copy; the dev server passes it to the pages).
      if (req.method === 'GET' && url.pathname === '/pubkey') return sendJson(res, 200, { pubkey, mode, ...(botPublicKey ? { bot_request_pubkey: bytesToHex(botPublicKey) } : {}), ...(discordBotPublicKey ? { discord_request_pubkey: bytesToHex(discordBotPublicKey) } : {}) }, cors);
      if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { ok: true, mode }, cors);
      if (req.method === 'GET' && url.pathname === '/lookup') {
        if (!lookup) throw new HttpError(503, 'lookup_not_configured');
        if (!ipLimiter.hit(ipOf(req))) throw new HttpError(429, 'rate_limited');
        return sendJson(res, 200, await lookup.byHandle(url.searchParams.get('handle')), cors);
      }
      if (req.method === 'POST' && url.pathname === '/attest') {
        const { body, cookie } = await attest(req);
        return sendJson(res, 200, body, { ...cors, 'set-cookie': cookie });
      }
      if (req.method === 'POST' && ['/session', '/session/attest', '/session/end', '/session/sender', '/session/mock'].includes(url.pathname)) {
        const { body, cookie } = await sessionRoute(url.pathname, req);
        return sendJson(res, 200, body, cookie ? { 'set-cookie': cookie } : {}); // no CORS headers: same-origin only
      }
      if (keeps && req.method === 'POST' && ['/keeps', '/keeps/list', '/keeps/empty'].includes(url.pathname)) {
        return sendJson(res, 200, await keepRoute(url.pathname, req)); // no CORS headers: same-origin only
      }
      if (drops && req.method === 'POST' && url.pathname === '/drops') return sendJson(res, 200, await putDrop(req));
      if (url.pathname.startsWith('/requests/')) {
        const [postId, action, ...more] = url.pathname.slice('/requests/'.length).split('/');
        if (more.length || (action !== undefined && (action !== 'paid' || req.method !== 'POST'))) throw new HttpError(404, 'not_found');
        if (req.method === 'GET') return sendJson(res, 200, requestStatus(postId, url, req), cors);
        if (req.method === 'POST') return sendJson(res, 200, await markRequest(postId, req, { paid: action === 'paid' })); // same-origin only
      }
      if (req.method === 'GET' && url.pathname === '/price/zec-usd') {
        if (!price) throw new HttpError(503, 'price_not_configured');
        if (!ipLimiter.hit(ipOf(req))) throw new HttpError(429, 'rate_limited');
        const q = await price.quote();
        return sendJson(res, q.status, q.body, cors);
      }
      if (drops && (req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/d/')) return dropRoute(url.pathname.slice(3), req, res);
      const oauthPath = /^\/oauth\/(discord\/)?(start|callback)$/.exec(url.pathname);
      const provider = oauthPath && providers[oauthPath[1] ? 'd' : 'x'];
      if (req.method === 'GET' && oauthPath?.[2] === 'start') {
        const { location, cookie } = oauthStart(url, req, provider);
        res.writeHead(302, { location, ...(cookie ? { 'set-cookie': cookie } : {}), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        return res.end();
      }
      if (req.method === 'GET' && oauthPath?.[2] === 'callback') {
        const location = await oauthCallback(url, req, res, provider);
        res.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        return res.end();
      }
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.code }, cors);
      log({ event: 'error', message: String(e?.message || e) });
      return sendJson(res, 500, { error: 'internal' }, cors);
    }
  }

  /** node:http server. Mock mode signs for anyone who types "mock:<id>", so it closes itself (and emits 'error')
   *  if it finds itself listening on anything but loopback. */
  function server() {
    const srv = createServer(handler);
    if (mode === 'mock') {
      srv.on('listening', () => {
        const a = srv.address();
        if (a && typeof a === 'object' && !isLoopbackAddress(a.address)) {
          srv.close();
          srv.emit('error', new Error(`mock mode refuses a non-loopback bind (${a.address}); use ATTESTOR_MODE=real`));
        }
      });
    }
    return srv;
  }

  return { handler, pubkey, mode, server };
}
