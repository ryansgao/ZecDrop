#!/usr/bin/env node
// Make a fresh ed25519 NEAR key pair for the relayer and write it to <path> (mode 0600, refuses to overwrite).
// Prints the public key; register it as a function-call key (receiver = the gate, method = claim) on the relayer
// account, e.g. contracts/gate/scripts/add-relayer-key.sh <public key>.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { KeyPair } from 'near-api-js';

const path = process.argv[2];
if (!path) {
  console.error('usage: node scripts/new-key.mjs <path>   (e.g. .dev-data/relayer-key.json)');
  process.exit(2);
}
const kp = KeyPair.fromRandom('ed25519');
mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
writeFileSync(path, JSON.stringify({ public_key: kp.getPublicKey().toString(), private_key: kp.toString() }) + '\n', { mode: 0o600, flag: 'wx' });
console.log(kp.getPublicKey().toString());
