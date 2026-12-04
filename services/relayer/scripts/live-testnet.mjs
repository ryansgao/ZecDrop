#!/usr/bin/env node
// OPT-IN live test against NEAR testnet (not part of `npm test`; it sends ONE real claim transaction and spends gas).
// Seals a random card secret to a test X id with the pinned testnet MPK and the gate, makes a fresh CKD app key, signs a
// 'real' attestation with the TEST attestor key the gate was initialised with, POSTs /claim to the relayer, unmasks
// d = C − a·Y, checks e(d, G2) == e(Q, MPK) and opens the envelope. Prints a JSON summary; exit 0 = ok, 1 = mismatch.
//
// Env: ATTESTOR_KEY_PATH  JSON { "sk": "<32-byte hex>" } of the gate's test attestor (never a production key)
//      RELAYER_URL        a running relayer (e.g. http://127.0.0.1:8789); if unset, bin/relayer.mjs is started here
//                         with RELAYER_BACKEND=near and GATE_ACCOUNT_ID, RELAYER_ACCOUNT_ID, RELAYER_KEY_PATH
//                         [, NEAR_RPC_URL] from the environment
//      LIVE_GATE          expected gate (default zcard-gate-fd10ef.testnet); LIVE_DOMAIN (default 2); LIVE_X_ID (default 1000000001)
// Needs packages/seal built (cd packages/seal && npm test, or npm run build).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';

const env = process.env;
if (!env.ATTESTOR_KEY_PATH) {
  console.error('set ATTESTOR_KEY_PATH (and RELAYER_URL or the relayer env); see the header of this script');
  process.exit(2);
}
const seal = await import(new URL('../../../packages/seal/dist/node/index.js', import.meta.url).href);
const gate = env.LIVE_GATE || 'zcard-gate-fd10ef.testnet';
const domain = Number(env.LIVE_DOMAIN || 2);
const xId = env.LIVE_X_ID || '1000000001';
const mpk = seal.NEAR_CKD.testnet.domains[domain];
if (!mpk) throw new Error(`no pinned testnet MPK for domain ${domain}`);
const attestorSk = hexToBytes(JSON.parse(readFileSync(env.ATTESTOR_KEY_PATH, 'utf8')).sk);

let child;
let base = env.RELAYER_URL;
if (!base) {
  const bin = fileURLToPath(new URL('../bin/relayer.mjs', import.meta.url));
  child = spawn(process.execPath, [bin], { env: { ...env, RELAYER_BACKEND: 'near', RELAYER_PORT: '0', RELAYER_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'inherit'] });
  base = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (c) => {
      out += c;
      const m = /on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) resolve(m[1]);
    });
    child.on('exit', (code) => reject(new Error(`relayer exited with ${code}`)));
  });
}

try {
  const cfg = await (await fetch(`${base}/config`)).json();
  const pub = bytesToHex(ed25519.getPublicKey(attestorSk));
  if (cfg.gate !== gate || cfg.network !== 't' || cfg.domain_id !== domain || cfg.attestor_public_key !== pub) {
    throw new Error(`relayer config does not match this test: ${JSON.stringify(cfg)} (attestor key here ${pub})`);
  }
  const hashToG1 = seal.nearHashToG1(mpk, gate);
  const secret = randomBytes(32);
  const env1 = seal.sealCard(secret, xId, 't', mpk, { hashToG1 });
  const envBytes = Uint8Array.from(Buffer.from(env1.b64, 'base64url'));
  const identity = seal.envelopeIdentity(envBytes, xId, 't');
  const app = seal.ckdAppKey();
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const attestation = bytesToHex(ed25519.sign(seal.nearAttestationMessage(identity, app.appPkHex, expiry, 'real'), attestorSk));

  const t0 = Date.now();
  const r = await fetch(`${base}/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identity, expiry, attestation, app_public_key: app.appPkHex }),
  });
  const json = await r.json();
  const ms = Date.now() - t0;
  if (r.status !== 200) throw new Error(`claim failed: HTTP ${r.status} ${JSON.stringify(json)}`);
  const d = seal.ckdUnmask(json, app.a);
  const Q = seal.identityPoint(identity, hashToG1);
  const keyCheck = seal.ckdCheckKey(d, Q, mpk);
  let opened = false;
  try {
    opened = bytesToHex(seal.openEnvelope(envBytes, d, xId, 't', { hashToG1, mpkG2Hex: mpk })) === bytesToHex(secret);
  } catch {}
  const ok = keyCheck && opened;
  console.log(JSON.stringify({ ok, tx: json.tx, ms, identity, keyCheck, opened }, null, 2));
  process.exitCode = ok ? 0 : 1;
} finally {
  child?.kill();
}
