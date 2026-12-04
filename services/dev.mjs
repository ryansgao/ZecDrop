#!/usr/bin/env node
// Dev launcher: attestor (mock X mode) + key service on localhost, wired together.
//   node services/dev.mjs              start both and keep running (Ctrl-C to stop)
//   node services/dev.mjs --selftest   start both, run one mock claim round trip over HTTP, exit 0/1
// Env: ATTESTOR_PORT (8787), KEYSERVICE_PORT (8788), DEV_HOST (127.0.0.1, loopback only: mock mode). Ports 0 = free ports.
// Keys persist in services/attestor/.dev-data and services/keyservice/.dev-data (gitignored, dev only).
// Run `npm install` in services/attestor and services/keyservice first.
import { fileURLToPath } from 'node:url';
import { isLoopbackAddress } from './attestor/src/http.js';
import { loadOrCreateSigningKey } from './attestor/src/keystore.js';
import { createAttestor } from './attestor/src/server.js';
import { loadOrCreateMsk } from './keyservice/src/msk-store.js';
import { createKeyService } from './keyservice/src/server.js';

const env = process.env;
const host = env.DEV_HOST || '127.0.0.1';
if (!isLoopbackAddress(host)) {
  console.error(`DEV_HOST=${host}: the mock attestor signs for anyone, so dev.mjs binds to loopback only`);
  process.exit(2);
}
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const log = (svc) => (e) => console.log(JSON.stringify({ t: new Date().toISOString(), svc, ...e }));
const listen = (srv, port) => new Promise((r) => srv.listen(port, host, () => r(srv.address().port)));

const attestor = createAttestor({
  mode: 'mock',
  signingKey: loadOrCreateSigningKey(here('./attestor/.dev-data/attestor-key.json')),
  log: log('attestor'),
});
const keyservice = createKeyService({
  msk: loadOrCreateMsk(here('./keyservice/.dev-data/msk.json')),
  attestorPublicKey: Uint8Array.from(Buffer.from(attestor.pubkey, 'hex')),
  attestorMode: 'mock',
  log: log('keyservice'),
});
const aSrv = attestor.server();
const kSrv = keyservice.server();
const aPort = await listen(aSrv, Number(env.ATTESTOR_PORT ?? 8787));
const kPort = await listen(kSrv, Number(env.KEYSERVICE_PORT ?? 8788));
const A = `http://${host}:${aPort}`;
const K = `http://${host}:${kPort}`;

console.log(`attestor   (mock X: token "mock:<id>")  ${A}   pubkey ${attestor.pubkey}`);
console.log(`keyservice (mock NEAR CKD)              ${K}   mpk ${keyservice.mpk.slice(0, 24)}…`);
console.log(`  POST ${A}/attest   { x_access_token, x_id, salt, network, app_pk }`);
console.log(`  GET  ${K}/mpk     POST ${K}/release { identity, attestation, app_pk, expiry }`);

if (process.argv.includes('--selftest')) {
  const { x25519 } = await import('./keyservice/node_modules/@noble/curves/ed25519.js');
  const { openD } = await import('./keyservice/src/release.js');
  const { bls12_381, identityPoint } = await import('./keyservice/src/bls.js');
  const appSk = x25519.utils.randomSecretKey();
  const app_pk = Buffer.from(x25519.getPublicKey(appSk)).toString('hex');
  const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex');
  const post = (u, b) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  let ok = false;
  try {
    const a = await (await post(`${A}/attest`, { x_access_token: 'mock:1234', x_id: '1234', salt, network: 't', app_pk })).json();
    const r = await (await post(`${K}/release`, { identity: a.identity, attestation: a.attestation, app_pk, expiry: a.expiry })).json();
    const d = openD(Uint8Array.from(Buffer.from(r.encrypted_d, 'hex')), appSk);
    // d is msk·Q for this identity iff e(d, G2) == e(Q, MPK)
    const mpk = bls12_381.G2.Point.fromHex((await (await fetch(`${K}/mpk`)).json()).mpk);
    const D = bls12_381.G1.Point.fromBytes(d);
    ok = bls12_381.fields.Fp12.eql(bls12_381.pairing(D, bls12_381.G2.Point.BASE), bls12_381.pairing(identityPoint(a.identity), mpk));
    console.log(`selftest: identity ${a.identity}  d ${Buffer.from(d).toString('hex').slice(0, 24)}…  ${ok ? 'OK' : 'FAIL'}`);
  } catch (e) {
    console.error('selftest FAILED:', e.message);
  }
  aSrv.close();
  kSrv.close();
  process.exit(ok ? 0 : 1);
}

const stop = () => {
  aSrv.close();
  kSrv.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
