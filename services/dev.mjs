#!/usr/bin/env node
// Dev launcher: attestor (mock X mode), key service (network r) and the claim relayer with its MOCK backend (networks t:
// emulates the NEAR gate + MPC network with a local msk), on localhost, wired to the attestor's key.
//   node services/dev.mjs              start all three and keep running (Ctrl-C to stop)
//   node services/dev.mjs --selftest   start them, run one mock claim round trip per path over HTTP, exit 0/1
// Env: ATTESTOR_PORT (8787), KEYSERVICE_PORT (8788), RELAYER_PORT (8789), DEV_HOST (127.0.0.1, loopback only: mock
// mode), DEV_GATE_ACCOUNT_ID (the mock gate's name, default zcard-gate-dev.test). Ports 0 = free ports.
// Slow-MPC mode (to see and test the long key wait): DEV_MPC_DELAY_MS (the mock MPC answers this long after a claim,
// default 0) and DEV_MPC_TIMEOUT_MS (the relayer's wait bound, default 60000: a later answer is a 504 near_timeout, and
// a repeat of the same claim reads it once it has arrived, as on NEAR).
// Keys persist in services/{attestor,keyservice,relayer}/.dev-data (gitignored, dev only).
// Run `npm install` in services/attestor, services/keyservice and services/relayer first.
import { fileURLToPath } from 'node:url';
import { isLoopbackAddress } from './attestor/src/http.js';
import { loadOrCreateSigningKey } from './attestor/src/keystore.js';
import { DropStore } from './attestor/src/drops.js';
import { KeepStore } from './attestor/src/keeps.js';
import { randomBytes } from 'node:crypto';
import { createAttestor } from './attestor/src/server.js';
import { loadOrCreateMsk } from './keyservice/src/msk-store.js';
import { createKeyService } from './keyservice/src/server.js';
import { createMockBackend } from './relayer/src/mock-backend.js';
import { loadOrCreateMsk as loadOrCreateCkdMsk } from './relayer/src/msk-store.js';
import { createRelayer } from './relayer/src/server.js';

const env = process.env;
const host = env.DEV_HOST || '127.0.0.1';
if (!isLoopbackAddress(host)) {
  console.error(`DEV_HOST=${host}: the mock attestor signs for anyone, so dev.mjs binds to loopback only`);
  process.exit(2);
}
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const log = (svc) => (e) => console.log(JSON.stringify({ t: new Date().toISOString(), svc, ...e }));
const listen = (srv, port) => new Promise((r) => srv.listen(port, host, () => r(srv.address().port)));

// One browser on loopback signs in as the same few mock ids for the whole e2e run (and returning-visitor sessions add
// attestations), so the per-id limits are raised here; the production defaults (20 an hour, 24 a day, per attestation)
// are tested in services/attestor.
// The per-IP minute is raised too, as for the relayer below: a fast e2e run (session polls every 100 ms) passes the
// production 240 a minute and later sign-ins get 429 rate_limited; the per-IP limit itself is tested in services/attestor.
const attestor = createAttestor({
  mode: 'mock',
  perXId: { limit: 1000, windowMs: 60 * 60 * 1000 },
  perXIdDay: { limit: 1000, windowMs: 24 * 60 * 60 * 1000 },
  perIp: { limit: 1000, windowMs: 60_000 },
  // Short links in memory only (a dev run starts empty); every e2e card is written from one address, so its limit is raised.
  drops: new DropStore(),
  dropLimits: { perIp: { limit: 1000, windowMs: 60 * 60 * 1000 } },
  // Kept cards (BACKLOG D4) in memory only, under a key for this run; one address and a few mock ids write them all.
  keeps: new KeepStore({ key: new Uint8Array(randomBytes(32)) }),
  keepLimits: { perIp: { limit: 1000, windowMs: 60 * 60 * 1000 }, perOwnerDay: { limit: 1000, windowMs: 24 * 60 * 60 * 1000 } },
  signingKey: loadOrCreateSigningKey(here('./attestor/.dev-data/attestor-key.json')),
  log: log('attestor'),
});
const keyservice = createKeyService({
  msk: loadOrCreateMsk(here('./keyservice/.dev-data/msk.json')),
  attestorPublicKey: Uint8Array.from(Buffer.from(attestor.pubkey, 'hex')),
  attestorMode: 'mock',
  log: log('keyservice'),
});
// Network t claims: the relayer's mock backend stands in for gate.claim + v1.signer (FORMAT-v1 section 4, NEAR
// version). Its MPK and gate name are dev values: the pages use them only when served by web/dev-server.mjs.
const ckd = createMockBackend({
  msk: loadOrCreateCkdMsk(here('./relayer/.dev-data/msk.json')),
  gateAccountId: env.DEV_GATE_ACCOUNT_ID || 'zcard-gate-dev.test',
  network: 't',
  attestorPublicKey: Uint8Array.from(Buffer.from(attestor.pubkey, 'hex')),
  attestorMode: 'mock',
  delayMs: Number(env.DEV_MPC_DELAY_MS || 0),
  timeoutMs: Number(env.DEV_MPC_TIMEOUT_MS || 60_000),
  log: log('relayer'),
});
await ckd.init();
// One browser on loopback makes every e2e claim, so the per-IP limit is raised; per-identity and daily limits stay.
const relayer = createRelayer({ backend: ckd, perIp: { limit: 1000, windowMs: 60_000 }, log: log('relayer') });

const aSrv = attestor.server();
const kSrv = keyservice.server();
const rSrv = relayer.server();
const aPort = await listen(aSrv, Number(env.ATTESTOR_PORT ?? 8787));
const kPort = await listen(kSrv, Number(env.KEYSERVICE_PORT ?? 8788));
const rPort = await listen(rSrv, Number(env.RELAYER_PORT ?? 8789));
const A = `http://${host}:${aPort}`;
const K = `http://${host}:${kPort}`;
const R = `http://${host}:${rPort}`;

console.log(`attestor   (mock X: token "mock:<id>")  ${A}   pubkey ${attestor.pubkey}`);
console.log(`keyservice (mock key service, r)        ${K}   mpk ${keyservice.mpk.slice(0, 24)}…`);
console.log(`relayer    (mock NEAR gate + MPC, t)    ${R}   gate ${ckd.config.gate}  mpk ${ckd.config.mpk.slice(0, 24)}…`);
console.log(`  POST ${A}/attest   { x_access_token, x_id, salt, network, app_pk }`);
console.log(`  GET  ${K}/mpk     POST ${K}/release { identity, attestation, app_pk, expiry }`);
console.log(`  GET  ${R}/config  POST ${R}/claim { identity, expiry, attestation, app_public_key }`);
if (env.DEV_MPC_DELAY_MS) console.log(`  slow MPC: answers after ${env.DEV_MPC_DELAY_MS} ms, relayer waits ${env.DEV_MPC_TIMEOUT_MS || 60_000} ms`);

if (process.argv.includes('--selftest')) {
  const { x25519 } = await import('./keyservice/node_modules/@noble/curves/ed25519.js');
  const { openD } = await import('./keyservice/src/release.js');
  const { bls12_381, identityPoint } = await import('./keyservice/src/bls.js');
  // Each service has its own @noble install, so points are checked with the library instance that made them.
  const { bls12_381: blsR } = await import('./relayer/node_modules/@noble/curves/bls12-381.js');
  const { nearHashPoint, parseG1String, randomScalar } = await import('./relayer/src/ckd.js');
  const hex = (b) => Buffer.from(b).toString('hex');
  const fromHex = (h) => Uint8Array.from(Buffer.from(h, 'hex'));
  const pairs = (bls, d, Q, mpk) => bls.fields.Fp12.eql(bls.pairing(d, bls.G2.Point.BASE), bls.pairing(Q, mpk));
  const salt = () => hex(crypto.getRandomValues(new Uint8Array(16)));
  const post = async (u, b) => (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
  let ok = false;
  try {
    // Network r: X25519 app key -> key service /release -> d sealed to it.
    const appSk = x25519.utils.randomSecretKey();
    const app_pk = hex(x25519.getPublicKey(appSk));
    const a = await post(`${A}/attest`, { x_access_token: 'mock:1234', x_id: '1234', salt: salt(), network: 'r', app_pk });
    const r = await post(`${K}/release`, { identity: a.identity, attestation: a.attestation, app_pk, expiry: a.expiry });
    const d = openD(fromHex(r.encrypted_d), appSk);
    const mpk = bls12_381.G2.Point.fromHex((await (await fetch(`${K}/mpk`)).json()).mpk);
    const okR = pairs(bls12_381, bls12_381.G1.Point.fromBytes(d), identityPoint(a.identity), mpk);
    console.log(`selftest r: identity ${a.identity}  d ${hex(d).slice(0, 24)}…  ${okR ? 'OK' : 'FAIL'}`);

    // Network t: CKD app key (a·G1 || a·G2) -> relayer /claim -> d = C − a·Y (FORMAT-v1 section 3.1).
    const s = randomScalar();
    const app144 = hex(new Uint8Array([...blsR.G1.Point.BASE.multiply(s).toBytes(true), ...blsR.G2.Point.BASE.multiply(s).toBytes(true)]));
    const at = await post(`${A}/attest`, { x_access_token: 'mock:1234', x_id: '1234', salt: salt(), network: 't', app_pk: app144 });
    const c = await post(`${R}/claim`, { identity: at.identity, expiry: at.expiry, attestation: at.attestation, app_public_key: app144 });
    const cfg = await (await fetch(`${R}/config`)).json();
    const dT = parseG1String(c.big_c).subtract(parseG1String(c.big_y).multiply(s));
    const okT = pairs(blsR, dT, nearHashPoint(fromHex(cfg.mpk), cfg.gate, at.identity), blsR.G2.Point.fromHex(cfg.mpk));
    console.log(`selftest t: identity ${at.identity}  tx ${c.tx}  ${okT ? 'OK' : 'FAIL'}`);
    ok = okR && okT;
  } catch (e) {
    console.error('selftest FAILED:', e.message);
  }
  aSrv.close();
  kSrv.close();
  rSrv.close();
  process.exit(ok ? 0 : 1);
}

const stop = () => {
  aSrv.close();
  kSrv.close();
  rSrv.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
