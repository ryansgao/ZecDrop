// DEV ONLY: a published test key for signed requests, so services/dev.mjs, the web page's e2e tests and a local /r page
// all know it without a key file. Anyone can sign with it: the attestor refuses it as BOT_REQUEST_PUBKEY in real mode.
//   seed = SHA-256(utf8("zecdrop dev bot request key v1"))
import { createHash } from 'node:crypto';
import { privateKeyFromSeed, publicKeyHex } from './request.js';

export const DEV_REQUEST_SEED = new Uint8Array(createHash('sha256').update('zecdrop dev bot request key v1').digest());
export const DEV_REQUEST_PUBKEY = 'f777ef973cca713d8151acd04e6c082b1113c4c8307559a06c66a96efa327bdd';

export function devRequestKey() {
  const k = privateKeyFromSeed(DEV_REQUEST_SEED);
  if (publicKeyHex(k) !== DEV_REQUEST_PUBKEY) throw new Error('dev request key does not match its pinned public key');
  return k;
}
