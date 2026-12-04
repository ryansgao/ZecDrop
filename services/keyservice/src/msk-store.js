// DEV ONLY: the master secret lives in a local JSON file (mode 0600). The NEAR version has no msk anywhere:
// it is threshold-shared across the MPC network and d comes from v1.signer's confidential key derivation.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { randomScalar, scalarFromBytes, scalarToBytes } from './bls.js';

export function loadOrCreateMsk(path) {
  if (existsSync(path)) {
    const { msk } = JSON.parse(readFileSync(path, 'utf8'));
    return scalarFromBytes(hexToBytes(msk));
  }
  const msk = randomScalar();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ msk: bytesToHex(scalarToBytes(msk)), note: 'dev mock master secret' }) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  return msk;
}
