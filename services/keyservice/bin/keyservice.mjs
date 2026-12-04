#!/usr/bin/env node
// Env: ATTESTOR_PUBKEY (hex, required), ATTESTOR_MODE (mock|real, required: must match the attestor; only that mode's
//      attestation tag is accepted), KEYSERVICE_PORT (8788), KEYSERVICE_HOST (127.0.0.1),
//      KEYSERVICE_MSK_PATH (./.dev-data/msk.json), ALLOWED_ORIGINS (comma list, default *),
//      TRUSTED_PROXY (comma list of proxy IPs; X-Forwarded-For is read only from these peers, default none)
import { fileURLToPath } from 'node:url';
import { hexToBytes } from '@noble/hashes/utils.js';
import { parseTrustedProxies } from '../src/http.js';
import { loadOrCreateMsk } from '../src/msk-store.js';
import { createKeyService } from '../src/server.js';

const env = process.env;
const fail = (msg) => {
  console.error(msg);
  process.exit(2);
};
if (!env.ATTESTOR_PUBKEY) fail('ATTESTOR_PUBKEY (hex Ed25519 public key of the attestor) is required');
if (env.ATTESTOR_MODE !== 'mock' && env.ATTESTOR_MODE !== 'real') {
  fail('ATTESTOR_MODE must be set explicitly to "mock" or "real" (the attestor\'s mode)');
}
let trustedProxies;
try {
  trustedProxies = parseTrustedProxies(env.TRUSTED_PROXY || '');
} catch (e) {
  fail(`TRUSTED_PROXY: ${e.message}`);
}
const mskPath = env.KEYSERVICE_MSK_PATH || fileURLToPath(new URL('../.dev-data/msk.json', import.meta.url));
const ks = createKeyService({
  msk: loadOrCreateMsk(mskPath),
  attestorPublicKey: hexToBytes(env.ATTESTOR_PUBKEY),
  attestorMode: env.ATTESTOR_MODE,
  trustedProxies,
  allowedOrigins: (env.ALLOWED_ORIGINS || '*').split(','),
  log: (e) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'keyservice', ...e })),
});
const port = Number(env.KEYSERVICE_PORT || 8788);
const host = env.KEYSERVICE_HOST || '127.0.0.1';
const srv = ks.server();
srv.listen(port, host, () => console.log(`keyservice (accepts ${ks.attestorMode} attestations) on http://${host}:${srv.address().port}  mpk=${ks.mpk}`));
