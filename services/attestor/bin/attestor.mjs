#!/usr/bin/env node
// Env: ATTESTOR_MODE (mock|real, REQUIRED: no default; mock only on a loopback ATTESTOR_HOST),
//      ATTESTOR_PORT (8787), ATTESTOR_HOST (127.0.0.1; real mode in a container: 0.0.0.0),
//      ATTESTOR_KEY_PATH (./.dev-data/attestor-key.json; created on first start, put it on a persistent volume),
//      ALLOWED_ORIGINS (comma list, default *), TRUSTED_PROXY (comma list of proxy IPs; X-Forwarded-For is read only
//      from these peers, default none)
//      ATTESTOR_NETWORKS (comma list of network letters this key signs for, default t,r: never m unless set. The
//      testnet box sets t. A mainnet gate gets a freshly made attestor key that never lived on a testnet box.)
//      Handle lookup (enables GET /lookup?handle=): X_BEARER_TOKEN (the product's own X app, app-only), X_LOOKUP_CAP_USD
//      (default 2/month; the month's spend is kept in lookup-spend.json next to the key, so a restart does not reset it)
//      OAuth (enables /oauth/*; the only way to attest in real mode): X_CLIENT_ID, X_CLIENT_SECRET (confidential
//      clients only), OAUTH_REDIRECT_URI (must match the X app's registered callback), OAUTH_RETURN_ORIGINS (comma list)
//      Discord sign-in (enables /oauth/discord/*; src/discord.js): DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET,
//      DISCORD_REDIRECT_URI (as registered on the Discord app). Return origins are OAUTH_RETURN_ORIGINS.
//      DISCORD_REQUEST_PUBKEY: the Discord bot's request-signing public key (as BOT_REQUEST_PUBKEY below, its own key).
//      Short links (POST /drops, GET /d/<id>; src/drops.js): PUBLIC_ORIGIN (the pages' origin, for the preview's og:url and
//      the same-origin check; default the first OAUTH_RETURN_ORIGINS), DROPS_MAX (20000), DROPS_TTL_DAYS (365). The store
//      is drops.jsonl next to the key (the same persistent volume).
//      Kept cards (POST /keeps, /keeps/list; src/keeps.js, BACKLOG D4): KEEPS_MAX (50000), KEEPS_PER_ACCOUNT (200). The store
//      is keeps.jsonl and its HMAC key keeps-key.json, both next to the attestor key (created on first start).
//      One-tap requests (GET/POST /requests/<post id>; src/requests.js, FORMAT-v1 6.1): BOT_REQUEST_PUBKEY (the bot's
//      request-signing public key, 64 hex, printed by services/bot/bin/request-keygen.mjs; unset = the routes answer 503),
//      REQUESTS_MAX (50000). The store is requests.jsonl next to the key; records go 7 days after their request expires
//      (pruned hourly and at start).
//      Price (GET /price/zec-usd; src/price.js): PRICE_QUOTES (1 = on, 0 = off; default on in real mode, off in mock
//      mode, which would otherwise call the exchanges from a dev machine).
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLoopbackAddress, parseTrustedProxies } from '../src/http.js';
import { loadOrCreateSigningKey } from '../src/keystore.js';
import { DropStore } from '../src/drops.js';
import { KeepStore, loadOrCreateKeepKey } from '../src/keeps.js';
import { createPriceQuote } from '../src/price.js';
import { DEV_BOT_REQUEST_PUBKEY, RequestStore, parseBotPublicKey } from '../src/requests.js';
import { SessionCutoffs } from '../src/session.js';
import { createAttestor } from '../src/server.js';
import { createLookup } from '../src/lookup.js';

const env = process.env;
const fail = (msg) => {
  console.error(msg);
  process.exit(2);
};
/** A positive whole-number setting, or exit: Number('20k') is NaN, which would quietly lift the store's bound. */
const positiveIntEnv = (name) => {
  const v = env[name];
  if (!/^[1-9][0-9]{0,15}$/.test(v) || !Number.isSafeInteger(Number(v))) fail(`${name} must be a positive whole number, not "${v}"`);
  return Number(v);
};
const mode = env.ATTESTOR_MODE;
const networks = (env.ATTESTOR_NETWORKS ?? 't,r').split(',').map((n) => n.trim()).filter(Boolean);
if (!networks.length || !networks.every((n) => ['m', 't', 'r'].includes(n))) fail(`ATTESTOR_NETWORKS must be a comma list of m, t, r, not "${env.ATTESTOR_NETWORKS}"`);
const port = Number(env.ATTESTOR_PORT || 8787);
const host = env.ATTESTOR_HOST || '127.0.0.1';
if (mode !== 'mock' && mode !== 'real') fail('ATTESTOR_MODE must be set explicitly to "mock" or "real"');
if (mode === 'mock' && !isLoopbackAddress(host)) fail(`ATTESTOR_MODE=mock only binds to loopback, not ${host}`);
let trustedProxies;
try {
  trustedProxies = parseTrustedProxies(env.TRUSTED_PROXY || '');
} catch (e) {
  fail(`TRUSTED_PROXY: ${e.message}`);
}
// Checked before anything is read or written (a bad DROPS_TTL_DAYS would otherwise hide every older drop, and the next
// prune of a full store would remove them from drops.jsonl).
const dropBounds = {
  ...(env.DROPS_MAX ? { maxEntries: positiveIntEnv('DROPS_MAX') } : {}),
  ...(env.DROPS_TTL_DAYS ? { ttlDays: positiveIntEnv('DROPS_TTL_DAYS') } : {}),
};
const keepBounds = {
  ...(env.KEEPS_MAX ? { maxEntries: positiveIntEnv('KEEPS_MAX') } : {}),
  ...(env.KEEPS_PER_ACCOUNT ? { perOwner: positiveIntEnv('KEEPS_PER_ACCOUNT') } : {}),
};
const requestBounds = env.REQUESTS_MAX ? { maxEntries: positiveIntEnv('REQUESTS_MAX') } : {};
function botKeyEnv(name) {
  if (!env[name]) return null;
  // The dev test key's seed is published (services/bot/src/dev-key.js): anyone could sign requests with it.
  if (mode === 'real' && env[name] === DEV_BOT_REQUEST_PUBKEY) fail(`${name} is the published dev test key: run services/bot/bin/request-keygen.mjs for a real one`);
  try {
    return parseBotPublicKey(env[name], name);
  } catch (e) {
    return fail(e.message);
  }
}
const botPublicKey = botKeyEnv('BOT_REQUEST_PUBKEY');
const discordBotPublicKey = botKeyEnv('DISCORD_REQUEST_PUBKEY');
const priceOn = (env.PRICE_QUOTES ?? (mode === 'real' ? '1' : '0')) === '1';
if (!['0', '1', undefined].includes(env.PRICE_QUOTES)) fail(`PRICE_QUOTES must be 1 or 0, not "${env.PRICE_QUOTES}"`);
const keyPath = env.ATTESTOR_KEY_PATH || fileURLToPath(new URL('../.dev-data/attestor-key.json', import.meta.url));
const oauth = env.X_CLIENT_ID
  ? {
      clientId: env.X_CLIENT_ID,
      clientSecret: env.X_CLIENT_SECRET || undefined,
      redirectUri: env.OAUTH_REDIRECT_URI,
      returnOrigins: (env.OAUTH_RETURN_ORIGINS || '').split(',').filter(Boolean),
    }
  : null;
if (oauth && !oauth.redirectUri) fail('OAUTH_REDIRECT_URI is required when X_CLIENT_ID is set');
const discord = env.DISCORD_CLIENT_ID
  ? { clientId: env.DISCORD_CLIENT_ID, clientSecret: env.DISCORD_CLIENT_SECRET, redirectUri: env.DISCORD_REDIRECT_URI }
  : null;
if (discord && (!discord.clientSecret || !discord.redirectUri)) fail('DISCORD_CLIENT_SECRET and DISCORD_REDIRECT_URI are required when DISCORD_CLIENT_ID is set');
if (discord && !oauth?.returnOrigins.length) fail('DISCORD_CLIENT_ID needs OAUTH_RETURN_ORIGINS and the X sign-in settings');
if (mode === 'real' && !oauth)
  console.error('warning: real mode without X_CLIENT_ID cannot attest anyone (POST /attest is mock-only); /pubkey, /health, /lookup still serve');
// The keep key before the store: a missing key next to a store with cards stops the start (src/keeps.js).
let keepKey;
try {
  keepKey = loadOrCreateKeepKey(join(dirname(keyPath), 'keeps-key.json'), { store: join(dirname(keyPath), 'keeps.jsonl') });
} catch (e) {
  fail(e.message);
}
const logLine = (e) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'attestor', ...e }));
const lookup = env.X_BEARER_TOKEN
  ? createLookup({ bearer: env.X_BEARER_TOKEN, capUsdPerMonth: Number(env.X_LOOKUP_CAP_USD ?? 2),
      statePath: join(dirname(keyPath), 'lookup-spend.json'), log: logLine })
  : null;
// One-tap request marks: only with the bot's key pinned (a store without it would accept nothing).
const requests = botPublicKey || discordBotPublicKey ? new RequestStore({ path: join(dirname(keyPath), 'requests.jsonl'), ...requestBounds, log: logLine }) : null;
if (requests) {
  requests.prune(); // records 7 days past their expiry go at start, and then every hour
  setInterval(() => {
    try {
      requests.prune();
    } catch (e) {
      logLine({ event: 'requests_prune_failed', message: String(e?.message || e) });
    }
  }, 60 * 60 * 1000).unref();
}
const a = createAttestor({
  lookup,
  mode,
  networks,
  signingKey: loadOrCreateSigningKey(keyPath),
  oauth,
  discord,
  trustedProxies,
  // Sign-out cutoffs live next to the key (the same persistent volume), so a restart does not revive ended sessions.
  sessionCutoffs: new SessionCutoffs({ path: join(dirname(keyPath), 'session-cutoffs.json') }),
  allowedOrigins: (env.ALLOWED_ORIGINS || '*').split(','),
  drops: new DropStore({
    path: join(dirname(keyPath), 'drops.jsonl'),
    ...dropBounds,
  }),
  // Kept cards: no expiry and never rewritten (src/keeps.js); the HMAC key has its own file so a new attestor key
  // does not make them unlistable.
  keeps: new KeepStore({
    path: join(dirname(keyPath), 'keeps.jsonl'),
    key: keepKey,
    ...keepBounds,
  }),
  requests,
  botPublicKey,
  discordBotPublicKey,
  price: priceOn ? createPriceQuote({ networks, log: logLine }) : null,
  publicOrigin: env.PUBLIC_ORIGIN || null,
  log: logLine,
});
const srv = a.server();
srv.on('error', (e) => fail(String(e.message || e)));
srv.listen(port, host, () => console.log(`attestor (${mode}, networks ${networks.join(',')}) on http://${host}:${srv.address().port}  pubkey=${a.pubkey}` +
  `  requests=${botPublicKey ? `on (bot key ${env.BOT_REQUEST_PUBKEY})` : 'off'}  discord=${discord ? 'on' : 'off'}  price=${priceOn ? 'on' : 'off'}`));
// As PID 1 in a container node has no default SIGTERM handler; close and exit so `docker stop` does not wait 10 s.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => srv.close(() => process.exit(0)).closeAllConnections());
