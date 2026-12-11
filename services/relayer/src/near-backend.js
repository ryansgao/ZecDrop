// NEAR backend: sends gate.claim(identity, expiry, attestation, app_public_key) as a function call from the relayer's
// function-call access key, waits for the EXECUTED outcome (the MPC network answers through a yield/resume callback a few
// blocks later) and returns the signer's { big_y, big_c }.
// Why executed, not FINAL (BACKLOG C2, 2026-12-11): waiting for finality added ~1-2 s to every claim, and finality buys
// nothing here. The answer is checked by the claim page before use (e(d, G2) == e(Q, MPK) against the pinned master
// key), so a relayer or a fork can never pass off a wrong key; the gate writes no state on claim (`&self`), so a fork
// that dropped the claim undoes nothing; and the key is deterministic anyway (d = msk·H(identity), the same on any retry).
//
// Nonces: every send goes through one queue. Inside it the relayer reserves nonce+1, signs, and submits with
// wait_until INCLUDED, so transaction n is in a block before n+1 is signed and two claims at once can never collide or
// overtake each other. Only the inclusion is serialised; waiting for the outcome happens outside the queue.
// InvalidNonce (another process used the key, or our cached nonce is stale) refetches the nonce and re-signs: the
// rejected transaction never executed, so re-signing cannot double-send. (One edge remains: if an earlier attempt at the
// same signed transaction reached a node but its answer was lost, InvalidNonce can mean "ours already landed", and the
// re-signed copy is a second claim with the same arguments: extra gas, same correct answer.)
// Errors arrive wrapped by FailoverRpcProvider; rpcCause() unwraps them before any check.
import { actions, baseDecode, baseEncode, createTransaction } from 'near-api-js';
import {
  AccessKeyDoesNotExistError,
  AccessKeyNotEnoughAllowanceActionError,
  AccessKeyNotFoundActionError,
  InvalidNonceError,
  NotEnoughBalanceError,
  RpcError,
  TransactionTimeoutError,
  UnknownTransactionError,
} from 'near-api-js/rpc-errors';
import { HttpError } from './http.js';
import { isAccountId, parseG1String } from './ckd.js';

export const CLAIM_GAS = 300n * 10n ** 12n; // 300 Tgas; the gate needs >= 50 and passes the rest to the signer
const CLAIM_METHOD = 'claim';
const REAL_TAG = 'zcard-attest-v1:real';

/** Gate panic text (contracts/gate src/lib.rs) -> stable relayer error. Matched after "Smart contract panicked: ". */
const GATE_PANICS = [
  [/^attestation expired$/, 401, 'attestation_expired'],
  [/^attestation expiry too far ahead$/, 401, 'attestation_ttl_too_long'],
  [/^attestation signature is not valid$/, 401, 'bad_attestation'],
  [/^identity must be /, 400, 'bad_identity'],
  [/^attestation must be \d+ bytes/, 400, 'bad_attestation'],
  [/^app_public_key must be \d+ bytes/, 400, 'bad_app_public_key'],
  [/^attach at least /, 500, 'gas_too_low'],
];

/** Map an executed `status.Failure` to an HttpError. Any failure the gate does not name (e.g. in v1.signer) is ckd_failed. */
export function failureToError(failure, tx) {
  const exec = failure?.ActionError?.kind?.FunctionCallError?.ExecutionError;
  if (typeof exec === 'string') {
    const msg = exec.replace(/^Smart contract panicked: /, '');
    for (const [re, status, code] of GATE_PANICS) if (re.test(msg)) return new HttpError(status, code, { tx });
    return new HttpError(502, 'ckd_failed', { tx });
  }
  return new HttpError(502, 'near_failed', { tx });
}

/** Turn an executed transaction response into { big_y, big_c, tx } or throw the mapped error. */
export function parseOutcome(r, tx) {
  const status = r?.status;
  if (status && typeof status === 'object' && 'Failure' in status) throw failureToError(status.Failure, tx);
  if (!status || typeof status !== 'object' || typeof status.SuccessValue !== 'string') {
    throw new HttpError(502, 'near_bad_response', { tx });
  }
  let v;
  try {
    v = JSON.parse(Buffer.from(status.SuccessValue, 'base64').toString('utf8'));
  } catch {
    throw new HttpError(502, 'near_bad_response', { tx });
  }
  if (!v || !parseG1String(v.big_y) || !parseG1String(v.big_c)) throw new HttpError(502, 'near_bad_response', { tx });
  return { big_y: v.big_y, big_c: v.big_c, tx };
}

/** The relayer's key must be a function-call key for receiver = gate, methods = [claim]. Throws otherwise. */
export function checkKeyPermission(permission, gateAccountId, allowFullAccess = false) {
  if (permission === 'FullAccess') {
    if (allowFullAccess) return;
    throw new Error('relayer key is a full-access key; add a function-call key for the gate\'s claim method instead');
  }
  const fc = permission?.FunctionCall;
  if (!fc) throw new Error(`relayer key has an unknown permission: ${JSON.stringify(permission)}`);
  if (fc.receiver_id !== gateAccountId) throw new Error(`relayer key is for ${fc.receiver_id}, not the gate ${gateAccountId}`);
  const m = fc.method_names ?? [];
  if (m.length !== 1 || m[0] !== CLAIM_METHOD) throw new Error(`relayer key methods must be exactly ["claim"], got ${JSON.stringify(m)}`);
}

/**
 * The error that decides what to do next. FailoverRpcProvider (bin/relayer.mjs) tries every RPC URL and then throws one
 * FailoverRpcError holding each URL's error in `.errors`, so none of the typed checks below would match it. Pick, in
 * order: a TransactionTimeoutError (some node may have accepted the transaction: it may still land, so it must not be
 * re-signed), else the first typed RPC answer (InvalidNonce, NotEnoughBalance, ...), else the last error.
 */
export function rpcCause(e) {
  if (e?.name !== 'FailoverRpcError' || !Array.isArray(e.errors) || e.errors.length === 0) return e;
  return e.errors.find((x) => x instanceof TransactionTimeoutError) ?? e.errors.find((x) => x instanceof RpcError) ?? e.errors.at(-1);
}

const DONE_STATUSES = ['EXECUTED_OPTIMISTIC', 'EXECUTED', 'FINAL'];
/** All receipts executed (the yield/resume callback included) and an outcome is known. */
function isFinal(r) {
  const s = r?.status;
  return (
    DONE_STATUSES.includes(r?.final_execution_status) &&
    s && typeof s === 'object' && ('SuccessValue' in s || 'Failure' in s)
  );
}

/** Race a promise against a deadline (the library has no per-request timeout). */
function withDeadline(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => (t = setTimeout(() => rej(new TransactionTimeoutError()), Math.max(0, ms))))]).finally(
    () => clearTimeout(t),
  );
}

/** Default waits (ms). The whole claim and a re-read each stay under the edge's 90 s route timeout (test/budget). */
export const NEAR_TIMEOUTS = Object.freeze({ sendTimeoutMs: 20_000, finalTimeoutMs: 60_000, claimBudgetMs: 80_000, repollTimeoutMs: 15_000 });

/**
 * @param {object} o
 * @param {object} o.provider        near-api-js Provider (JsonRpcProvider / FailoverRpcProvider) or a test fake with
 *                                   callFunction, viewAccessKey, viewBlock, sendTransactionUntil, viewTransactionStatus
 * @param {object} o.signer          near-api-js Signer (KeyPairSigner) holding the relayer's function-call key
 * @param {string} o.accountId       the relayer account that signs and pays gas
 * @param {string} o.gateAccountId   the gate contract
 * @param {number} [o.finalTimeoutMs] bound on waiting for the executed outcome after submission (default 60 s)
 * @param {number} [o.sendTimeoutMs]  bound on one submit (default 20 s)
 * @param {number} [o.claimBudgetMs]  bound on a whole claim, queue wait included (default 80 s): under the edge proxy's
 *                                   90 s route timeout (deploy/envoy.yaml), so the relayer always answers near_timeout
 *                                   itself (with the tx once one was sent) and the page never sees the proxy's bodyless 504
 * @param {number} [o.repollTimeoutMs] bound on re-reading a timed-out claim's outcome (outcome(); default 15 s)
 * @param {number} [o.pollMs]        pause between tx status polls (default 1 s)
 * @param {number} [o.nonceRetries]  re-signs after InvalidNonce (default 3)
 * @param {boolean} [o.allowFullAccessKey] accept a full-access key (default false: the key must be a function-call key
 *                                   for the gate's claim method, so a stolen relayer key can only send claims)
 */
export function createNearBackend({
  provider,
  signer,
  accountId,
  gateAccountId,
  finalTimeoutMs = NEAR_TIMEOUTS.finalTimeoutMs,
  sendTimeoutMs = NEAR_TIMEOUTS.sendTimeoutMs,
  claimBudgetMs = NEAR_TIMEOUTS.claimBudgetMs,
  repollTimeoutMs = NEAR_TIMEOUTS.repollTimeoutMs,
  pollMs = 1_000,
  nonceRetries = 3,
  allowFullAccessKey = false,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
}) {
  if (!isAccountId(accountId)) throw new Error(`RELAYER_ACCOUNT_ID is not a NEAR account id: ${accountId}`);
  if (!isAccountId(gateAccountId)) throw new Error(`GATE_ACCOUNT_ID is not a NEAR account id: ${gateAccountId}`);
  let config = null;
  let configReadAt = 0;
  let publicKey = null;
  let nonce = null; // last nonce used (bigint) or null = ask the chain
  let queue = Promise.resolve();
  // A recent final block hash for new transactions, reused for BLOCK_HASH_MAX_AGE_MS (a transaction stays valid for
  // about a day of blocks after its block hash), so a claim saves one RPC round trip. Dropped on any send error.
  let recentBlock = null; // { hash, at }
  const BLOCK_HASH_MAX_AGE_MS = 60_000;

  async function readGateConfig() {
    const c = await provider.callFunction({ contractId: gateAccountId, method: 'config', args: {}, blockQuery: { finality: 'final' } });
    if (!c || typeof c !== 'object') throw new Error(`gate ${gateAccountId} returned no config`);
    if (!/^[0-9a-f]{64}$/.test(c.attestor_public_key ?? '')) throw new Error('gate config: bad attestor_public_key');
    if (c.network !== 't' && c.network !== 'm') throw new Error(`gate config: unknown network ${c.network}`);
    if (c.attest_tag !== REAL_TAG) throw new Error(`gate config: attest_tag ${c.attest_tag}, relayer knows only ${REAL_TAG}`);
    if (!isAccountId(c.signer) || !Number.isSafeInteger(c.domain_id)) throw new Error('gate config: bad signer or domain_id');
    configReadAt = now();
    return Object.freeze({
      gate: gateAccountId,
      signer: c.signer,
      domain_id: c.domain_id,
      network: c.network,
      attestor_public_key: c.attestor_public_key,
      attestor_mode: 'real',
      max_expiry_ahead_s: Number.isSafeInteger(c.max_expiry_ahead_s) ? c.max_expiry_ahead_s : 600,
    });
  }

  /** Read the gate's config view: the gate is the source of truth for the attestor key. Throws if it cannot. */
  async function init() {
    const c = await readGateConfig();
    publicKey = await signer.getPublicKey();
    const ak = await provider.viewAccessKey({ accountId, publicKey, finalityQuery: { finality: 'final' } });
    checkKeyPermission(ak?.permission, gateAccountId, allowFullAccessKey);
    config = c;
    log({ event: 'gate_config', ...config, relayer: accountId, public_key: publicKey.toString() });
    return config;
  }

  /**
   * Re-read the gate config. Only the attestor key can change on a live gate (set_attestor_public_key); signer, domain
   * and network have no setter, so a change there means a different contract: keep the old config and report it.
   * Returns true if the attestor key changed. Concurrent callers share one read.
   */
  let refreshing = null;
  function refresh() {
    refreshing ??= doRefresh().finally(() => (refreshing = null));
    return refreshing;
  }
  async function doRefresh() {
    const c = await readGateConfig();
    for (const k of ['signer', 'domain_id', 'network']) {
      if (c[k] !== config[k]) throw new Error(`gate config ${k} changed from ${config[k]} to ${c[k]}; restart the relayer after review`);
    }
    if (c.attestor_public_key === config.attestor_public_key) return false;
    log({ event: 'attestor_key_changed', from: config.attestor_public_key, to: c.attestor_public_key });
    config = c;
    return true;
  }

  function serial(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  /** Sign and submit one claim; resolves with the tx hash once it is INCLUDED (or once its fate is unknown). Every
   *  step is clipped to the claim's `deadline`; if it runs out before the transaction is sent, 504 near_timeout with no
   *  tx (nothing was sent, so the server forgets the claim and a retry is free). */
  function submit(args, deadline) {
    const step = () => Math.min(sendTimeoutMs, deadline - now());
    const outOfTime = () => new HttpError(504, 'near_timeout');
    return serial(async () => {
      for (let attempt = 0; ; attempt++) {
        let block;
        try {
          if (step() <= 0) throw outOfTime(); // the queue ahead used up this claim's time
          if (nonce === null) {
            const ak = await withDeadline(provider.viewAccessKey({ accountId, publicKey, finalityQuery: { finality: 'optimistic' } }), step());
            nonce = BigInt(ak.nonce);
          }
          if (!recentBlock || now() - recentBlock.at > BLOCK_HASH_MAX_AGE_MS) {
            const b = await withDeadline(provider.viewBlock({ finality: 'final' }), step());
            recentBlock = { hash: b.header.hash, at: now() };
          }
          block = { header: { hash: recentBlock.hash } };
        } catch (err) {
          if (err instanceof HttpError) throw err;
          const e = rpcCause(err);
          log({ event: 'rpc_failed', error: e?.constructor?.name, message: String(e?.message || e) });
          if (e instanceof AccessKeyDoesNotExistError) throw new HttpError(503, 'relayer_unfunded');
          if (deadline - now() <= 0) throw outOfTime();
          throw new HttpError(502, 'near_unavailable');
        }
        if (step() <= 0) throw outOfTime();
        const n = nonce + 1n;
        const tx = createTransaction(accountId, publicKey, gateAccountId, n, [actions.functionCall(CLAIM_METHOD, args, CLAIM_GAS, 0n)], baseDecode(block.header.hash));
        const { txHash, signedTransaction } = await signer.signTransaction(tx);
        const hash = baseEncode(txHash);
        try {
          await withDeadline(provider.sendTransactionUntil(signedTransaction, 'INCLUDED'), step());
          nonce = n;
          return hash;
        } catch (err) {
          const e = rpcCause(err);
          recentBlock = null;
          if (e instanceof InvalidNonceError && attempt < nonceRetries) {
            log({ event: 'invalid_nonce', tx: hash, tried: String(n) });
            nonce = null;
            continue;
          }
          if (e instanceof TransactionTimeoutError) {
            // It may still land. Keep n as used (a gap in nonces is allowed) and let the outcome poll decide.
            nonce = n;
            return hash;
          }
          nonce = null;
          log({ event: 'send_failed', tx: hash, error: e?.constructor?.name, message: String(e?.message || e) });
          if (
            e instanceof NotEnoughBalanceError ||
            e instanceof AccessKeyNotEnoughAllowanceActionError ||
            e instanceof AccessKeyNotFoundActionError ||
            e instanceof AccessKeyDoesNotExistError
          ) {
            throw new HttpError(503, 'relayer_unfunded'); // top up the account / allowance, or the key was removed
          }
          // An RPC error is the node refusing the transaction; anything else is transport (RPC unreachable).
          throw new HttpError(502, e instanceof RpcError ? 'near_rejected' : 'near_unavailable');
        }
      }
    });
  }

  /** Poll the transaction until every receipt has executed (EXECUTED_OPTIMISTIC or later), bounded by finalTimeoutMs
   *  and by the claim's own deadline. */
  async function waitFinal(hash, claimDeadline) {
    const deadline = Math.min(now() + finalTimeoutMs, claimDeadline);
    for (;;) {
      const left = deadline - now();
      if (left <= 0) throw new HttpError(504, 'near_timeout', { tx: hash });
      try {
        const r = await withDeadline(provider.viewTransactionStatus({ txHash: hash, accountId, waitUntil: 'EXECUTED_OPTIMISTIC' }), left);
        if (isFinal(r)) return r;
      } catch (err) {
        const e = rpcCause(err);
        // TIMEOUT_ERROR (the RPC's own wait expired), UNKNOWN_TRANSACTION (not seen yet), transport errors: poll again.
        if (!(e instanceof TransactionTimeoutError || e instanceof UnknownTransactionError)) {
          log({ event: 'poll_error', tx: hash, error: e?.constructor?.name, message: String(e?.message || e) });
        }
      }
      if (deadline - now() <= 0) throw new HttpError(504, 'near_timeout', { tx: hash });
      await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
    }
  }

  async function claim({ identity, expiry, attestation, app_public_key }) {
    if (!config) throw new Error('near backend not initialised');
    const t0 = now();
    const deadline = t0 + claimBudgetMs; // set before the queue, so waiting behind other claims counts
    const hash = await submit({ identity, expiry, attestation, app_public_key }, deadline);
    const t1 = now();
    log({ event: 'claim_sent', tx: hash, identity, submit_ms: t1 - t0 });
    // A timeout carries the tx once one was sent: a repeat of the claim re-reads it (outcome()).
    const r = await waitFinal(hash, deadline);
    log({ event: 'claim_final', tx: hash, final_ms: now() - t1 }); // BACKLOG C1: where the key release's time goes
    return parseOutcome(r, hash);
  }

  /**
   * Re-read a claim that timed out (504 near_timeout with its tx): the MPC may have answered since. Bounded by
   * repollTimeoutMs; answers and fails like claim(), and sends nothing.
   */
  async function outcome(hash) {
    if (!config) throw new Error('near backend not initialised');
    const r = await waitFinal(hash, now() + repollTimeoutMs);
    log({ event: 'claim_late', tx: hash });
    return parseOutcome(r, hash);
  }

  return {
    kind: 'near',
    init,
    refresh,
    claim,
    outcome,
    get config() {
      return config;
    },
    get configReadAt() {
      return configReadAt;
    },
  };
}
