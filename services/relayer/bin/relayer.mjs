#!/usr/bin/env node
// Env (all backends): RELAYER_BACKEND (near|mock, REQUIRED: no default), RELAYER_PORT (8789), RELAYER_HOST (127.0.0.1),
//      RELAYER_DAILY_CAP (claims per 24 h, default 300), ALLOWED_ORIGINS (comma list; default none for near, * for mock),
//      TRUSTED_PROXY (comma list of proxy IPs; X-Forwarded-For is read only from these peers, default none)
// near: GATE_ACCOUNT_ID, RELAYER_ACCOUNT_ID, RELAYER_KEY_PATH (all required),
//      NEAR_RPC_URL (comma list, tried in order; default https://rpc.testnet.fastnear.com,https://near-testnet.drpc.org),
//      RELAYER_CONFIG_REFRESH_S (re-read the gate config, default 300), RELAYER_ALLOW_FULL_ACCESS_KEY=1 (testing only)
// mock (loopback only): ATTESTOR_PUBKEY (hex, required), ATTESTOR_MODE (mock|real, default mock),
//      MOCK_GATE_ACCOUNT_ID (default zcard-gate-dev.test), MOCK_NETWORK (t|m|r, default t),
//      RELAYER_MSK_PATH (./.dev-data/msk.json)
import { fileURLToPath } from 'node:url';
import { FailoverRpcProvider, JsonRpcProvider } from 'near-api-js';
import { hexToBytes } from '@noble/hashes/utils.js';
import { isLoopbackAddress, parseTrustedProxies } from '../src/http.js';
import { loadSigner } from '../src/keyfile.js';
import { createMockBackend } from '../src/mock-backend.js';
import { loadOrCreateMsk } from '../src/msk-store.js';
import { createNearBackend } from '../src/near-backend.js';
import { createRelayer } from '../src/server.js';

const DEFAULT_RPC = ['https://rpc.testnet.fastnear.com', 'https://near-testnet.drpc.org'];

const env = process.env;
const fail = (msg) => {
  console.error(msg);
  process.exit(2);
};
const log = (e) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'relayer', ...e }));
const kind = env.RELAYER_BACKEND;
const port = Number(env.RELAYER_PORT || 8789);
const host = env.RELAYER_HOST || '127.0.0.1';
if (kind !== 'near' && kind !== 'mock') fail('RELAYER_BACKEND must be set explicitly to "near" or "mock"');
if (kind === 'mock' && !isLoopbackAddress(host)) fail(`RELAYER_BACKEND=mock only binds to loopback, not ${host}`);
let trustedProxies;
try {
  trustedProxies = parseTrustedProxies(env.TRUSTED_PROXY || '');
} catch (e) {
  fail(`TRUSTED_PROXY: ${e.message}`);
}
const dailyCap = Number(env.RELAYER_DAILY_CAP ?? 300);
if (!Number.isSafeInteger(dailyCap) || dailyCap < 0) fail('RELAYER_DAILY_CAP must be a non-negative integer');

let backend;
if (kind === 'near') {
  for (const v of ['GATE_ACCOUNT_ID', 'RELAYER_ACCOUNT_ID', 'RELAYER_KEY_PATH']) if (!env[v]) fail(`${v} is required for RELAYER_BACKEND=near`);
  const urls = (env.NEAR_RPC_URL || DEFAULT_RPC.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
  // Few library retries: the backend bounds every wait itself and FailoverRpcProvider moves to the next URL.
  const provider = new FailoverRpcProvider(urls.map((url) => new JsonRpcProvider({ url }, { retries: 3, wait: 300, backoff: 1.5 })));
  let signer;
  try {
    signer = loadSigner(env.RELAYER_KEY_PATH, (w) => console.error(`warning: ${w}`));
  } catch (e) {
    fail(`RELAYER_KEY_PATH: ${e.message}`);
  }
  backend = createNearBackend({
    provider,
    signer,
    accountId: env.RELAYER_ACCOUNT_ID,
    gateAccountId: env.GATE_ACCOUNT_ID,
    allowFullAccessKey: env.RELAYER_ALLOW_FULL_ACCESS_KEY === '1',
    log,
  });
  try {
    const cfg = await backend.init();
    const chain = await provider.getNetworkId();
    const expect = { testnet: 't', mainnet: 'm' }[chain];
    if (expect !== cfg.network) throw new Error(`RPC is on ${chain} but the gate serves network "${cfg.network}"`);
  } catch (e) {
    fail(`cannot start: ${e.message}`); // the gate is the source of truth for the attestor key: no config, no relayer
  }
  // Pick up a rotated attestor key (set_attestor_public_key) without a restart; a failed check also re-reads it.
  const every = Number(env.RELAYER_CONFIG_REFRESH_S || 300) * 1000;
  setInterval(() => backend.refresh().catch((e) => log({ event: 'refresh_failed', message: String(e.message || e) })), every).unref();
} else {
  if (!env.ATTESTOR_PUBKEY) fail('ATTESTOR_PUBKEY (hex Ed25519 public key of the attestor) is required for RELAYER_BACKEND=mock');
  const attestorMode = env.ATTESTOR_MODE || 'mock';
  if (attestorMode !== 'mock' && attestorMode !== 'real') fail('ATTESTOR_MODE must be "mock" or "real"');
  const mskPath = env.RELAYER_MSK_PATH || fileURLToPath(new URL('../.dev-data/msk.json', import.meta.url));
  try {
    backend = createMockBackend({
      msk: loadOrCreateMsk(mskPath),
      gateAccountId: env.MOCK_GATE_ACCOUNT_ID || 'zcard-gate-dev.test',
      network: env.MOCK_NETWORK || 't',
      attestorPublicKey: hexToBytes(env.ATTESTOR_PUBKEY),
      attestorMode,
      log,
    });
    await backend.init();
  } catch (e) {
    fail(`cannot start: ${e.message}`);
  }
}

const relayer = createRelayer({
  backend,
  trustedProxies,
  dailyCap,
  allowedOrigins: (env.ALLOWED_ORIGINS ?? (kind === 'mock' ? '*' : '')).split(',').filter(Boolean),
  log,
});
const srv = relayer.server();
srv.on('error', (e) => fail(String(e.message || e)));
srv.listen(port, host, () =>
  console.log(`relayer (${kind}) on http://${host}:${srv.address().port}  gate=${relayer.config.gate} network=${relayer.config.network}` +
    (relayer.config.mpk ? `  mpk=${relayer.config.mpk}` : '')),
);
// As PID 1 in a container node has no default SIGTERM handler; close and exit so `docker stop` does not wait 10 s.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => srv.close(() => process.exit(0)).closeAllConnections());
