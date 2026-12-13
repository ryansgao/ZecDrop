// Environment -> bot config. Throws (and the process exits non-zero) on anything missing or malformed, so a real or
// dry run never starts half-configured. Env names: README.md "Configuration".
import { DEFAULT_POLL_MS } from './bot.js';
import { readTokenFile } from './auth.js';
import { DEFAULT_LIMITS, OWNED_MENTION_READ_MICRO_USD } from './limits.js';
import { DEFAULT_HOST, assertHost } from './reply.js';
import { loadRequestKey } from './request.js';

const ID_RE = /^[1-9][0-9]{0,19}$/;
const MODES = new Set(['mock', 'dry', 'real']);

function usdToMicro(name, v, fallback) {
  if (v === undefined || v === '') return fallback;
  if (!/^[0-9]+(\.[0-9]{1,6})?$/.test(v)) throw new Error(`${name} must be a USD amount like 0.01`);
  const [w, f = ''] = v.split('.');
  return Number(w) * 1_000_000 + Number(f.padEnd(6, '0'));
}

function positiveInt(name, v, fallback) {
  if (v === undefined || v === '') return fallback;
  if (!/^[1-9][0-9]*$/.test(v)) throw new Error(`${name} must be a positive whole number`);
  return Number(v);
}

function flag(name, v) {
  if (v === undefined || v === '' || v === '0' || v === 'false') return false;
  if (v === '1' || v === 'true') return true;
  throw new Error(`${name} must be 1 or 0`);
}

export function loadConfig(env) {
  const mode = env.X_MODE || 'mock';
  if (!MODES.has(mode)) throw new Error('X_MODE must be mock, dry or real');
  const host = assertHost(env.SEND_HOST || DEFAULT_HOST);
  const cfg = {
    mode,
    host,
    botHandle: env.BOT_HANDLE || 'zecdrop',
    replySettings: (env.BOT_REPLY_SETTINGS ?? 'mentionedUsers') || null,
    statePath: env.BOT_STATE_PATH || null,
    pollMs: positiveInt('POLL_INTERVAL_MS', env.POLL_INTERVAL_MS, DEFAULT_POLL_MS),
    fieldsParam: env.X_FIELDS_PARAM || 'post.fields',
    limits: {
      dailyBudgetMicroUsd: usdToMicro('BOT_DAILY_BUDGET_USD', env.BOT_DAILY_BUDGET_USD, DEFAULT_LIMITS.dailyBudgetMicroUsd),
      replyCostMicroUsd: usdToMicro('BOT_REPLY_COST_USD', env.BOT_REPLY_COST_USD, DEFAULT_LIMITS.replyCostMicroUsd),
      userReadCostMicroUsd: usdToMicro('BOT_USER_READ_COST_USD', env.BOT_USER_READ_COST_USD, DEFAULT_LIMITS.userReadCostMicroUsd),
      mentionReadCostMicroUsd: flag('X_BOT_OWNS_APP', env.X_BOT_OWNS_APP) ? OWNED_MENTION_READ_MICRO_USD : DEFAULT_LIMITS.mentionReadCostMicroUsd,
    },
  };
  if (!/^[A-Za-z0-9_]{1,15}$/.test(cfg.botHandle)) throw new Error('BOT_HANDLE must be an X handle without @');
  if (!['following', 'mentionedUsers', 'subscribers', 'verified', null].includes(cfg.replySettings)) throw new Error('bad BOT_REPLY_SETTINGS');
  if (!['post.fields', 'tweet.fields'].includes(cfg.fieldsParam)) throw new Error('X_FIELDS_PARAM must be post.fields or tweet.fields');
  // Signed one-tap requests (FORMAT-v1 6.1): on when BOT_REQUEST_KEY_PATH names the bot's Ed25519 key file (made by
  // bin/request-keygen.mjs); unset or empty = today's /s links. A path that is set but unreadable refuses the start, so
  // a typo never silently drops the bot back to /s links.
  cfg.network = env.BOT_NETWORK || 't';
  if (!['t', 'r'].includes(cfg.network)) throw new Error('BOT_NETWORK must be t (testnet) or r (regtest): mainnet waits on the near/mpc answer');
  cfg.requestKey = env.BOT_REQUEST_KEY_PATH ? loadRequestKey(env.BOT_REQUEST_KEY_PATH) : null;
  // Where the bot asks whether a sender's requests were sent (only when a sender is at the open-request limit).
  // Default: the site's own API; "off" = never ask (open requests then count until they expire). Mock mode: off.
  const statusUrl = env.BOT_REQUEST_STATUS_URL ?? (mode === 'mock' ? 'off' : `https://${host}/api/attestor/requests`);
  if (statusUrl !== 'off' && statusUrl !== '') {
    try {
      const u = new URL(statusUrl);
      if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error();
    } catch {
      throw new Error('BOT_REQUEST_STATUS_URL must be an https URL (or "off")');
    }
    cfg.statusUrl = statusUrl;
  } else cfg.statusUrl = null;
  if (mode === 'mock') return cfg;

  // dry and real both read X with the bot account's own token: both need every key.
  const missing = [];
  if (!ID_RE.test(env.X_BOT_USER_ID || '')) missing.push('X_BOT_USER_ID (numeric id of the bot account)');
  if (!env.BOT_X_CLIENT_ID) missing.push('BOT_X_CLIENT_ID');
  if (!env.BOT_X_TOKENS_PATH) missing.push('BOT_X_TOKENS_PATH');
  else {
    let t = null;
    try {
      t = readTokenFile(env.BOT_X_TOKENS_PATH);
    } catch {
      /* unreadable or not JSON: reported below without its content */
    }
    if (!t) missing.push(`a refresh token in BOT_X_TOKENS_PATH (run bin/authorize.mjs once as @${cfg.botHandle})`);
    else if (t.user_id && t.user_id !== env.X_BOT_USER_ID) missing.push(`tokens for X_BOT_USER_ID (the tokens file is for account ${t.user_id})`);
  }
  if (!cfg.statePath) missing.push('BOT_STATE_PATH');
  // A dry run keeps its own state next to the real one, so its answered test mentions, sender counters and spend never
  // carry into real mode.
  else if (mode === 'dry') cfg.statePath = cfg.statePath.endsWith('.json') ? `${cfg.statePath.slice(0, -5)}.dry.json` : `${cfg.statePath}.dry`;
  if (missing.length) throw new Error(`X_MODE=${mode} refuses to start without: ${missing.join('; ')}`);
  return {
    ...cfg,
    botUserId: env.X_BOT_USER_ID,
    clientId: env.BOT_X_CLIENT_ID,
    clientSecret: env.BOT_X_CLIENT_SECRET || '',
    tokensPath: env.BOT_X_TOKENS_PATH,
  };
}
