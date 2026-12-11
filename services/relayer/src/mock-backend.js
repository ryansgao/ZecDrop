// MOCK backend (dev and e2e only, loopback only): emulates the gate contract plus the MPC network with one local msk.
// It applies the gate's checks (identity format for its network, expiry, attestation under the configured tag) and
// answers like v1.signer with AppPublicKeyPV: y random, Y = y·G1, C = msk·Q + y·pk1, Q = nearHashToG1(mockMPK, gate).
// The claim page unmasks d = C − a·Y exactly as on testnet; only MPK and GATE differ (both shown in GET /config).
import { bytesToHex } from '@noble/hashes/utils.js';
import { randomBytes } from 'node:crypto';
import { ATTEST_MODES, ckdRespond, isAccountId, isGateIdentity, mpkFromMsk, parseAppKey, verifyAttestation } from './ckd.js';
import { HttpError } from './http.js';

export const MOCK_DOMAIN_ID = 2;
const MAX_EXPIRY_AHEAD_S = 600;

/**
 * @param {object} o
 * @param {bigint} o.msk                    dev master secret (msk-store.js)
 * @param {string} o.gateAccountId          the dev gate name that goes into app_id
 * @param {'t'|'m'|'r'} [o.network]         identities this mock gate accepts (default 't', the network the page uses)
 * @param {Uint8Array} o.attestorPublicKey  32-byte Ed25519 key of the (mock) attestor
 * @param {'mock'|'real'} [o.attestorMode]  attestation tag accepted (default 'mock')
 * @param {number} [o.delayMs]              slow-MPC mode (dev only): the answer comes this long after the claim (default 0)
 * @param {number} [o.timeoutMs]            the wait bound in slow-MPC mode, like the NEAR backend's: a later answer is a
 *                                          504 near_timeout with the tx, and outcome(tx) reads it once it has "landed"
 */
export function createMockBackend({
  msk, gateAccountId, network = 't', attestorPublicKey, attestorMode = 'mock', delayMs = 0, timeoutMs = 60_000,
  now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {},
}) {
  if (!isAccountId(gateAccountId)) throw new Error(`dev gate is not a NEAR account id: ${gateAccountId}`);
  if (!['t', 'm', 'r'].includes(network)) throw new Error('network must be t, m or r');
  if (!(attestorPublicKey instanceof Uint8Array) || attestorPublicKey.length !== 32) throw new Error('attestorPublicKey must be 32 bytes');
  if (!ATTEST_MODES.includes(attestorMode)) throw new Error('attestorMode must be mock or real');
  if (!Number.isSafeInteger(delayMs) || delayMs < 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('delayMs must be >= 0 and timeoutMs > 0 (integers, ms)');
  }
  /** Slow-MPC mode: tx -> { out, readyAt } for answers still "on their way". */
  const late = new Map();
  const mpk = mpkFromMsk(msk);
  const config = Object.freeze({
    gate: gateAccountId,
    signer: 'mock-signer',
    domain_id: MOCK_DOMAIN_ID,
    network,
    attestor_public_key: bytesToHex(attestorPublicKey),
    attestor_mode: attestorMode,
    max_expiry_ahead_s: MAX_EXPIRY_AHEAD_S,
    mpk: bytesToHex(mpk),
  });

  // The relayer's pre-checks already ran; the mock repeats the gate's own checks so it fails the way the gate would
  // when called directly (tests call claim() without the server).
  async function claim({ identity, expiry, attestation, app_public_key }) {
    if (!isGateIdentity(identity, network)) throw new HttpError(400, 'bad_identity');
    const nowSec = Math.floor(now() / 1000);
    if (!(expiry > nowSec)) throw new HttpError(401, 'attestation_expired');
    if (expiry > nowSec + MAX_EXPIRY_AHEAD_S) throw new HttpError(401, 'attestation_ttl_too_long');
    const appPk = Uint8Array.from(Buffer.from(app_public_key, 'hex'));
    const signature = Uint8Array.from(Buffer.from(attestation, 'hex'));
    if (!verifyAttestation({ identity, appPk, expiry, signature, attestorPublicKey, mode: attestorMode })) {
      throw new HttpError(401, 'bad_attestation');
    }
    const key = parseAppKey(appPk);
    if (!key) throw new HttpError(400, 'bad_app_public_key');
    const out = ckdRespond({ msk, mpk, gateAccountId, identity, pk1: key.pk1 });
    const tx = `mock-${randomBytes(16).toString('hex')}`;
    log({ event: 'mock_claim', tx, identity, delay_ms: delayMs });
    if (delayMs > 0) {
      late.set(tx, { out, readyAt: now() + delayMs });
      await sleep(Math.min(delayMs, timeoutMs));
      if (delayMs > timeoutMs) throw new HttpError(504, 'near_timeout', { tx });
      late.delete(tx);
    }
    return { ...out, tx };
  }

  /** Re-read a timed-out claim (slow-MPC mode): its answer once it is ready, else near_timeout again after timeoutMs. */
  async function outcome(tx) {
    const l = late.get(tx);
    if (!l) throw new HttpError(504, 'near_timeout', { tx });
    const wait = l.readyAt - now();
    await sleep(Math.max(0, Math.min(wait, timeoutMs)));
    if (wait > timeoutMs) throw new HttpError(504, 'near_timeout', { tx });
    late.delete(tx);
    return { ...l.out, tx };
  }

  return {
    kind: 'mock',
    init: async () => config,
    claim,
    outcome,
    get config() {
      return config;
    },
  };
}
