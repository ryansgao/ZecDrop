#!/usr/bin/env node
// One-time: make the bot's Ed25519 request-signing key (FORMAT-v1 section 6.1) and print its public key.
//   node services/bot/bin/request-keygen.mjs [path]      default: $BOT_REQUEST_KEY_PATH, else deploy/secrets/bot/request-key.pem
// Writes a PKCS#8 PEM, mode 0600, and never replaces an existing file: run again to print the existing key's public key.
// This key is the bot's own, separate from the attestor's key. It cannot move money: a stolen one can only make fake
// confirm prompts (design 1.3). The public key goes to the site: deploy/.env BOT_REQUEST_PUBKEY (the attestor checks
// requests with it before marking one sent) and the /r page's pinned constant.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequestKeyFile, loadRequestKey, publicKeyHex } from '../src/request.js';

const path = process.argv[2] || process.env.BOT_REQUEST_KEY_PATH || fileURLToPath(new URL('../../../deploy/secrets/bot/request-key.pem', import.meta.url));
try {
  const existed = existsSync(path);
  const pub = existed ? publicKeyHex(loadRequestKey(path)) : createRequestKeyFile(path);
  console.log(`${existed ? 'existing' : 'new'} request key: ${path}`);
  console.log(`BOT_REQUEST_PUBKEY=${pub}`);
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
