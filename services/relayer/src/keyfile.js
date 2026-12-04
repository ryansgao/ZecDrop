// The relayer's NEAR key: a function-call access key ("ed25519:<base58>") for RELAYER_ACCOUNT_ID, restricted to
// receiver = the gate and method = claim. Accepted file forms: the bare key string, or a near-cli credentials JSON
// ({ "account_id", "public_key", "private_key" | "secret_key" }).
import { readFileSync, statSync } from 'node:fs';
import { KeyPairSigner } from 'near-api-js';

export function parseKeyFile(text) {
  const t = text.trim();
  let key = t;
  if (t.startsWith('{')) {
    const j = JSON.parse(t);
    key = j.private_key ?? j.secret_key;
  }
  if (typeof key !== 'string' || !/^ed25519:[1-9A-HJ-NP-Za-km-z]+$/.test(key)) {
    throw new Error('key file must hold an "ed25519:<base58>" secret key');
  }
  return key;
}

/** Load the signer; warns (does not refuse) if the file is readable by group or others. */
export function loadSigner(path, warn = () => {}) {
  const mode = statSync(path).mode & 0o077;
  if (mode) warn(`${path} is readable by group/others (mode ${(statSync(path).mode & 0o777).toString(8)}); chmod 600 it`);
  return KeyPairSigner.fromSecretKey(parseKeyFile(readFileSync(path, 'utf8')));
}
