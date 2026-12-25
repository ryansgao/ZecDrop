#!/usr/bin/env node
// OPERATOR TOOL, TESTNET ONLY: sign attestations with the attestor's own key, without an X sign-in.
//
//   node bin/operator-attest.mjs <base64url(JSON { x_id, salts: [hex], network: "t", app_pk: hex })>
//   -> { x_id, expiry, attestations: [{ identity, attestation }] }   (the shape of POST /session/attest)
//
// Why: live tests of the deployed claim path (claim page -> relayer -> NEAR gate -> MPC -> unmask -> scan) need an
// attestation the gate accepts, and the only other source is a real X sign-in. Whoever holds the attestor key can
// already sign anything, so this adds no power; it only makes the operator's own test runs scriptable. It runs where
// the key is (inside the attestor container: `docker exec <attestor container> node bin/operator-attest.mjs …`), reads
// ATTESTOR_KEY_PATH, signs in the attestor's mode (real), and refuses network m: mainnet cards are never opened this way.
// It also refuses any network the attestor itself does not sign for (ATTESTOR_NETWORKS, inherited by `docker exec`;
// default t,r as in bin/attestor.mjs).
// Each run is logged to stderr with the id and identities. Use made-up ids for test cards (e.g. 18446744073709551000,
// above every real X id), never a real person's account.
import { readFileSync } from 'node:fs';
import { hexToBytes, bytesToHex } from '@noble/hashes/utils.js';
import { isAppPkFor, appPkLength } from '../src/appkey.js';
import { signAttestation } from '../src/attestation.js';
import { computeIdentity, isAccountId } from '../src/identity.js';

const fail = (m) => {
  console.error(`operator-attest: ${m}`);
  process.exit(2);
};
const raw = process.argv[2];
if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw)) fail('one argument: base64url(JSON { x_id, salts, network, app_pk })');
let req;
try {
  req = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
} catch {
  fail('argument is not base64url JSON');
}
const { x_id: xId, salts, network, app_pk: appPkHex } = req;
if (network !== 't' && network !== 'r') fail('network must be t (testnet) or r (regtest); mainnet is refused');
const allowed = (process.env.ATTESTOR_NETWORKS ?? 't,r').split(',').map((n) => n.trim());
if (!allowed.includes(network)) fail(`network ${network} is not one this attestor signs for (ATTESTOR_NETWORKS=${allowed.join(',')})`);
if (!isAccountId(xId)) fail('x_id must be a canonical decimal X id, or d and a Discord id');
if (!Array.isArray(salts) || salts.length < 1 || salts.length > 2 || !salts.every((s) => /^[0-9a-f]{32}$/.test(s))) fail('salts: 1 or 2 hex strings of 16 bytes');
if (typeof appPkHex !== 'string' || appPkHex.length !== appPkLength(network) * 2) fail('app_pk has the wrong length for the network');
const appPk = hexToBytes(appPkHex);
if (!isAppPkFor(network, appPk)) fail('app_pk is not a valid key for the network');
const mode = process.env.ATTESTOR_MODE === 'mock' ? 'mock' : 'real';
const keyPath = process.env.ATTESTOR_KEY_PATH || fail('ATTESTOR_KEY_PATH is not set');
const sk = hexToBytes(JSON.parse(readFileSync(keyPath, 'utf8')).ed25519_seed);
const expiry = Math.floor(Date.now() / 1000) + 300;
const attestations = salts.map((s) => {
  const identity = computeIdentity(xId, hexToBytes(s), network);
  return { identity, attestation: bytesToHex(signAttestation(sk, identity, appPk, expiry, mode)) };
});
console.error(JSON.stringify({ t: new Date().toISOString(), svc: 'attestor', event: 'operator_attest', x_id: xId, network, identities: attestations.map((a) => a.identity) }));
console.log(JSON.stringify({ x_id: xId, expiry, attestations }));
