#!/usr/bin/env node
// ZecDrop's Discord bot (src/discord/bot.js). One outbound WebSocket, no port, no message reading.
// Env: DISCORD_APP_ID, DISCORD_BOT_TOKEN_PATH (a file holding only the bot token), DISCORD_REQUEST_KEY_PATH (this bot's own
//      Ed25519 key, bin/request-keygen.mjs; its public half is the attestor's DISCORD_REQUEST_PUBKEY and js/bot-constants.js),
//      DISCORD_STATE_PATH (default /data/discord-state.json), SEND_HOST (default zecdrop.ships.sh),
//      DISCORD_STATUS_URL (default https://<SEND_HOST>/api/attestor/requests), HEALTH_FILE (default /tmp/discord-ready:
//      touched while Discord answers, for the container's health check).
// Exit codes: 2 = not configured, 3 = Discord refused the token for good.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createApi } from '../src/discord/api.js';
import { createDiscordBot } from '../src/discord/bot.js';
import { runGateway } from '../src/discord/gateway.js';
import { SpendGuard } from '../src/limits.js';
import { assertHost, DEFAULT_HOST } from '../src/reply.js';
import { loadRequestKey, publicKeyHex } from '../src/request.js';
import { FileState } from '../src/state.js';
import { createStatusClient } from '../src/status.js';

const env = process.env;
const log = (e) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'discord', ...e }));
let cfg;
try {
  const host = assertHost(env.SEND_HOST || DEFAULT_HOST);
  if (!/^[1-9][0-9]{0,19}$/.test(env.DISCORD_APP_ID || '')) throw new Error('DISCORD_APP_ID must be the application id');
  if (!env.DISCORD_BOT_TOKEN_PATH || !env.DISCORD_REQUEST_KEY_PATH) throw new Error('DISCORD_BOT_TOKEN_PATH and DISCORD_REQUEST_KEY_PATH are required');
  const token = readFileSync(env.DISCORD_BOT_TOKEN_PATH, 'utf8').trim();
  if (!token) throw new Error('DISCORD_BOT_TOKEN_PATH is an empty file');
  cfg = {
    host, token, appId: env.DISCORD_APP_ID, requestKey: loadRequestKey(env.DISCORD_REQUEST_KEY_PATH),
    state: new FileState(env.DISCORD_STATE_PATH || '/data/discord-state.json'),
    // 1.5 s: a button press must be answered within 3.
    status: createStatusClient({ base: env.DISCORD_STATUS_URL || `https://${host}/api/attestor/requests`, timeoutMs: 1500 }),
  };
} catch (e) {
  log({ event: 'config_error', message: e.message });
  process.exit(2);
}

const healthFile = env.HEALTH_FILE || '/tmp/discord-ready';
rmSync(healthFile, { force: true });
const ac = new AbortController();
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => ac.abort());
const api = createApi({ appId: cfg.appId, token: cfg.token });
// Discord's API costs nothing: the money limits of the X bot's API budget do not apply, the per-sender ones do.
const guard = new SpendGuard({ replyCostMicroUsd: 0 }, { saved: cfg.state.guard });
const bot = createDiscordBot({ api, guard, state: cfg.state, status: cfg.status, requestKey: cfg.requestKey, host: cfg.host, log });
log({ event: 'start', host: cfg.host, app: cfg.appId, request_pubkey: publicKeyHex(cfg.requestKey) });
try {
  await api.registerCommands();
} catch (e) {
  log({ event: 'command_registration_failed', message: e.message }); // the last registered command keeps working
}
try {
  await runGateway({
    token: cfg.token, signal: ac.signal, onInteraction: (i) => void bot.onInteraction(i),
    log: (e) => {
      if (e.event === 'gateway_closed') rmSync(healthFile, { force: true });
      log(e);
    },
    onReady: () => writeFileSync(healthFile, ''),
  });
  await bot.settle(8000); // Docker waits 10 s before it kills
  process.exit(0);
} catch (e) {
  log({ event: 'fatal', message: e.message });
  process.exit(3);
}
