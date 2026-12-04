// DEV ONLY: the attestor's Ed25519 signing seed in a local 0600 JSON file. Production: a TEE / HSM-held key.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

export function loadOrCreateSigningKey(path) {
  if (existsSync(path)) {
    const sk = hexToBytes(JSON.parse(readFileSync(path, 'utf8')).ed25519_seed);
    if (sk.length !== 32) throw new Error('bad attestor key file');
    return sk;
  }
  const sk = ed25519.utils.randomSecretKey();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ ed25519_seed: bytesToHex(sk), note: 'dev attestor signing key' }) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  return sk;
}
