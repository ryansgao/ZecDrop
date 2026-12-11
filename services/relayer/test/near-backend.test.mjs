// NEAR backend against an injected fake provider (no network): config at start, the transaction it signs, FINAL
// polling (timeouts, unknown tx, not-yet-final), gate panics -> error codes, and nonces under concurrent claims.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FailoverRpcProvider, KeyPair, KeyPairSigner, baseEncode } from 'near-api-js';
import {
  AccessKeyDoesNotExistError,
  AccessKeyNotEnoughAllowanceActionError,
  AccessKeyNotFoundActionError,
  InvalidNonceError,
  NotEnoughBalanceError,
  TransactionTimeoutError,
  UnknownTransactionError,
} from 'near-api-js/rpc-errors';
import { sha256 } from '@noble/hashes/sha2.js';
import { HttpError } from '../src/http.js';
import { CLAIM_GAS, NEAR_TIMEOUTS, checkKeyPermission, createNearBackend, failureToError, parseOutcome, rpcCause } from '../src/near-backend.js';

const GATE = 'zcard-gate-fd10ef.testnet';
const RELAYER = 'zcard-relayer.testnet';
const vector = JSON.parse(readFileSync(new URL('../../../packages/seal/test/vectors/near-testnet-e2e.json', import.meta.url), 'utf8'));
const REAL = vector.claims[0].response; // a real v1.signer-prod.testnet answer (docs/NEAR.md)
const successValue = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const ARGS = { identity: vector.identity, expiry: 1_900_000_000, attestation: 'ab'.repeat(64), app_public_key: vector.app_public_key };
const panic = (msg) => ({ Failure: { ActionError: { index: 0, kind: { FunctionCallError: { ExecutionError: `Smart contract panicked: ${msg}` } } } } });
const GATE_CONFIG = {
  attestor_public_key: '8e0e10e1fe8688f057ab33b4e9c1fa4bbe7966c045e57285e7eb978747d3df02',
  signer: 'v1.signer-prod.testnet',
  domain_id: 2,
  network: 't',
  attest_tag: 'zcard-attest-v1:real',
  max_expiry_ahead_s: 600,
};
const fcKey = { FunctionCall: { allowance: null, receiver_id: GATE, method_names: ['claim'] } };

/**
 * Fake near-api-js Provider. `outcome(hash, call)` decides what viewTransactionStatus returns on its call-th poll;
 * `onSend(signedTx)` may throw to emulate RPC errors. Records sends and checks they never overlap.
 */
function fakeProvider({ outcome = () => ({ final_execution_status: 'FINAL', status: { SuccessValue: successValue(REAL) } }), onSend = () => {}, chainNonce = 100n, permission = fcKey, config = GATE_CONFIG } = {}) {
  const p = {
    sends: [],
    polls: new Map(),
    inFlight: 0,
    maxInFlight: 0,
    chainNonce,
    accessKeyReads: 0,
    async callFunction({ contractId, method }) {
      assert.equal(contractId, GATE);
      assert.equal(method, 'config');
      if (config instanceof Error) throw config;
      return config;
    },
    async viewAccessKey() {
      p.accessKeyReads++;
      return { nonce: p.chainNonce, permission, block_hash: 'x', block_height: 1 };
    },
    async viewBlock({ finality }) {
      assert.equal(finality, 'final');
      return { header: { hash: baseEncode(new Uint8Array(32).fill(7)), height: 1 } };
    },
    async sendTransactionUntil(signed, waitUntil) {
      assert.equal(waitUntil, 'INCLUDED');
      p.inFlight++;
      p.maxInFlight = Math.max(p.maxInFlight, p.inFlight);
      try {
        await new Promise((r) => setTimeout(r, 5));
        const tx = signed.transaction;
        const hash = baseEncode(sha256(tx.encode()));
        p.sends.push({ tx, hash });
        onSend(signed, p);
        if (tx.nonce <= p.chainNonce) throw new InvalidNonceError(p.chainNonce, tx.nonce, hash, 'x');
        p.chainNonce = tx.nonce;
        return { final_execution_status: 'INCLUDED' };
      } finally {
        p.inFlight--;
      }
    },
    async viewTransactionStatus({ txHash, accountId, waitUntil }) {
      assert.equal(accountId, RELAYER);
      assert.equal(waitUntil, 'EXECUTED_OPTIMISTIC'); // executed is enough: the page checks the key (BACKLOG C2)
      const n = (p.polls.get(txHash) ?? 0) + 1;
      p.polls.set(txHash, n);
      const r = outcome(txHash, n);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return p;
}

async function backend(provider, opts = {}) {
  const b = createNearBackend({
    provider,
    signer: new KeyPairSigner(KeyPair.fromRandom('ed25519')),
    accountId: RELAYER,
    gateAccountId: GATE,
    pollMs: 1,
    ...opts,
  });
  await b.init();
  return b;
}

test('init reads the gate config view (the source of truth for the attestor key)', async () => {
  const b = await backend(fakeProvider());
  assert.deepEqual(b.config, {
    gate: GATE,
    signer: 'v1.signer-prod.testnet',
    domain_id: 2,
    network: 't',
    attestor_public_key: GATE_CONFIG.attestor_public_key,
    attestor_mode: 'real',
    max_expiry_ahead_s: 600,
  });
});

test('init refuses to start without a usable gate config or with the wrong key', async () => {
  await assert.rejects(backend(fakeProvider({ config: new Error('rpc down') })), /rpc down/);
  await assert.rejects(backend(fakeProvider({ config: { ...GATE_CONFIG, attest_tag: 'zcard-attest-v1:mock' } })), /attest_tag/);
  await assert.rejects(backend(fakeProvider({ config: { ...GATE_CONFIG, attestor_public_key: 'zz' } })), /attestor_public_key/);
  await assert.rejects(backend(fakeProvider({ config: { ...GATE_CONFIG, network: 'r' } })), /network/);
  await assert.rejects(backend(fakeProvider({ permission: 'FullAccess' })), /full-access/);
  await backend(fakeProvider({ permission: 'FullAccess' }), { allowFullAccessKey: true }); // explicit opt-in only
  assert.throws(() => checkKeyPermission({ FunctionCall: { receiver_id: 'other.testnet', method_names: ['claim'] } }, GATE), /not the gate/);
  assert.throws(() => checkKeyPermission({ FunctionCall: { receiver_id: GATE, method_names: [] } }, GATE), /exactly \["claim"\]/);
  assert.throws(() => checkKeyPermission({ FunctionCall: { receiver_id: GATE, method_names: ['claim', 'new'] } }, GATE), /exactly/);
  assert.throws(() => createNearBackend({ provider: {}, signer: {}, accountId: 'Bad,Id', gateAccountId: GATE }), /account id/);
});

test('success: one function call gate.claim(args), 300 Tgas, no deposit; returns the real response and the tx hash', async () => {
  const p = fakeProvider();
  const b = await backend(p);
  const out = await b.claim(ARGS);
  assert.equal(p.sends.length, 1);
  const { tx, hash } = p.sends[0];
  assert.equal(out.tx, hash);
  assert.deepEqual(out, { big_y: REAL.big_y, big_c: REAL.big_c, tx: hash });
  assert.equal(tx.signerId, RELAYER);
  assert.equal(tx.receiverId, GATE);
  assert.equal(tx.nonce, 101n);
  assert.equal(tx.actions.length, 1);
  const fc = tx.actions[0].functionCall;
  assert.equal(fc.methodName, 'claim');
  assert.equal(fc.gas, CLAIM_GAS);
  assert.equal(CLAIM_GAS, 300_000_000_000_000n);
  assert.equal(fc.deposit, 0n);
  assert.deepEqual(JSON.parse(Buffer.from(fc.args).toString('utf8')), ARGS);
});

test('gate panics map to stable error codes, with the tx hash', async () => {
  const cases = [
    ['attestation expired', 401, 'attestation_expired'],
    ['attestation expiry too far ahead', 401, 'attestation_ttl_too_long'],
    ['attestation signature is not valid', 401, 'bad_attestation'],
    ['identity must be zcard:v1:t:x:<64 lowercase hex>', 400, 'bad_identity'],
    ['attestation must be 64 bytes of lowercase hex', 400, 'bad_attestation'],
    ['app_public_key must be 144 bytes of lowercase hex', 400, 'bad_app_public_key'],
    ['attach at least 50 Tgas', 500, 'gas_too_low'],
    ['something inside v1.signer', 502, 'ckd_failed'],
  ];
  for (const [msg, status, code] of cases) {
    const p = fakeProvider({ outcome: () => ({ final_execution_status: 'FINAL', status: panic(msg) }) });
    const b = await backend(p);
    await assert.rejects(b.claim(ARGS), (e) => {
      assert.ok(e instanceof HttpError);
      assert.equal(e.status, status, msg);
      assert.equal(e.code, code, msg);
      assert.equal(e.extra.tx, p.sends[0].hash);
      return true;
    });
  }
  assert.equal(failureToError({ InvalidTxError: { NotEnoughBalance: {} } }, 'h').code, 'near_failed');
});

test('timeout then executed: send times out, polls see TIMEOUT / UNKNOWN_TRANSACTION / not executed, then EXECUTED_OPTIMISTIC', async () => {
  const seq = [
    new TransactionTimeoutError(),
    new UnknownTransactionError('h'),
    { final_execution_status: 'INCLUDED', status: { SuccessValue: '' } }, // included, receipts not executed yet
    { final_execution_status: 'EXECUTED_OPTIMISTIC', status: 'Started' }, // the yield/resume callback still pending
    { final_execution_status: 'EXECUTED_OPTIMISTIC', status: { SuccessValue: successValue(REAL) } },
  ];
  const p = fakeProvider({
    onSend: () => {
      throw new TransactionTimeoutError();
    },
    outcome: (_h, n) => seq[n - 1],
  });
  const b = await backend(p);
  const out = await b.claim(ARGS);
  assert.equal(out.big_c, REAL.big_c);
  assert.equal(p.polls.get(out.tx), 5);
  // The timed-out transaction keeps its nonce: the next claim uses the one after it.
  await b.claim(ARGS).catch(() => {});
  assert.equal(p.sends[1].tx.nonce, p.sends[0].tx.nonce + 1n);
});

test('a transaction that never becomes final is bounded: 504 near_timeout with the tx hash', async () => {
  let clock = 0;
  const p = fakeProvider({ outcome: () => new TransactionTimeoutError() });
  const b = await backend(p, {
    finalTimeoutMs: 60_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += Math.max(ms, 1000);
    },
  });
  await assert.rejects(b.claim(ARGS), (e) => e.status === 504 && e.code === 'near_timeout' && e.extra.tx === p.sends[0].hash);
  assert.ok(p.polls.get(p.sends[0].hash) >= 50, 'kept polling until the deadline');
});

test('a whole claim answers within its 80 s budget, under the edge proxy timeout, even when every RPC step is slow', async () => {
  // Each read and the send take their full 20 s (fake clock); the send's fate is unknown, the outcome never arrives.
  // Unbounded that is 20 + 20 + 20 + 60 = 120 s, past Envoy's 90 s /api/near/ route timeout (deploy/envoy.yaml).
  let clock = 0;
  const slow = (fn) => async (...a) => {
    clock += 20_000;
    return fn(...a);
  };
  const p = fakeProvider({ outcome: () => new TransactionTimeoutError() });
  p.viewBlock = slow(p.viewBlock);
  const send = p.sendTransactionUntil;
  p.sendTransactionUntil = async (...a) => {
    await send(...a);
    clock += 20_000;
    throw new TransactionTimeoutError();
  };
  const b = await backend(p, { now: () => clock, sleep: async (ms) => { clock += Math.max(ms, 1000); } });
  p.viewAccessKey = slow(p.viewAccessKey); // after init: the claim's own nonce read is slow too
  await assert.rejects(b.claim(ARGS), (e) => e.status === 504 && e.code === 'near_timeout' && e.extra?.tx === p.sends[0].hash);
  assert.ok(clock <= 80_000, `answered at ${clock / 1000} s`);
});

test('a claim whose budget runs out before its transaction is sent answers near_timeout with no tx (a retry is free)', async () => {
  let clock = 0;
  const p = fakeProvider();
  const b = await backend(p, { now: () => clock, claimBudgetMs: 30_000 });
  const read = p.viewAccessKey;
  p.viewAccessKey = async (...a) => {
    clock += 31_000; // the nonce read alone outlives the budget (e.g. waiting behind other claims' submits)
    return read(...a);
  };
  await assert.rejects(b.claim(ARGS), (e) => e.status === 504 && e.code === 'near_timeout' && !e.extra?.tx);
  assert.equal(p.sends.length, 0, 'nothing was signed or sent');
});

test('a late key: outcome(tx) re-reads a timed-out claim, bounded by repollTimeoutMs, and sends nothing', async () => {
  let clock = 0;
  let landed = false;
  const p = fakeProvider({
    outcome: () => (landed ? { final_execution_status: 'EXECUTED_OPTIMISTIC', status: { SuccessValue: successValue(REAL) } } : new TransactionTimeoutError()),
  });
  const b = await backend(p, {
    now: () => clock,
    sleep: async (ms) => {
      clock += Math.max(ms, 1000);
    },
  });
  const err = await b.claim(ARGS).catch((e) => e);
  assert.equal(err.code, 'near_timeout');
  const tx = err.extra.tx;
  // Still not executed: another near_timeout after the re-read bound (15 s), not the full 60 s.
  const t0 = clock;
  await assert.rejects(b.outcome(tx), (e) => e.code === 'near_timeout' && e.extra.tx === tx);
  assert.ok(clock - t0 >= NEAR_TIMEOUTS.repollTimeoutMs && clock - t0 <= NEAR_TIMEOUTS.repollTimeoutMs + 1000, `${clock - t0} ms`);
  landed = true;
  const out = await b.outcome(tx);
  assert.equal(out.big_c, REAL.big_c);
  assert.equal(out.tx, tx);
  assert.equal(p.sends.length, 1, 'no second transaction');
});

test('a slow submission shortens the outcome wait: the whole claim stays inside claimBudgetMs', async () => {
  let clock = 0;
  const p = fakeProvider({
    onSend: () => {
      clock += 70_000; // queue + RPC retries took 70 s
    },
    outcome: () => new TransactionTimeoutError(),
  });
  const b = await backend(p, {
    now: () => clock,
    sleep: async (ms) => {
      clock += Math.max(ms, 1);
    },
  });
  await assert.rejects(b.claim(ARGS), (e) => e.code === 'near_timeout' && e.extra.tx === p.sends[0].hash);
  assert.ok(clock <= NEAR_TIMEOUTS.claimBudgetMs + 1000, `claim took ${clock} ms`);
  assert.ok(p.polls.get(p.sends[0].hash) >= 1, 'polled at least once');
});

test('the relayer answers before the edge cuts it: claim budget and re-read bound are under the 90 s route timeout', () => {
  const yaml = readFileSync(new URL('../../../deploy/envoy.yaml', import.meta.url), 'utf8');
  const m = /route:\s*\{\s*cluster:\s*relayer\b[^}]*\btimeout:\s*(\d+)s/.exec(yaml);
  assert.ok(m, 'deploy/envoy.yaml routes /api/near to the relayer with a timeout');
  const edgeMs = Number(m[1]) * 1000;
  // 5 s of slack for the last poll's own round trip and the response.
  assert.ok(NEAR_TIMEOUTS.claimBudgetMs + 5_000 <= edgeMs, `claim budget ${NEAR_TIMEOUTS.claimBudgetMs} vs edge ${edgeMs}`);
  assert.ok(NEAR_TIMEOUTS.finalTimeoutMs <= NEAR_TIMEOUTS.claimBudgetMs);
  assert.ok(NEAR_TIMEOUTS.repollTimeoutMs + 5_000 <= edgeMs);
});

test('malformed success values are refused', () => {
  for (const v of [{ big_y: REAL.big_y }, { big_y: REAL.big_y, big_c: 'bls12381g1:1111' }, 'not json']) {
    const status = { SuccessValue: typeof v === 'string' ? Buffer.from(v).toString('base64') : successValue(v) };
    assert.throws(() => parseOutcome({ status }, 'h'), (e) => e.code === 'near_bad_response');
  }
});

test('concurrent claims: sends are serialised, nonces strictly increase by one, none collide', async () => {
  const p = fakeProvider();
  const b = await backend(p);
  const outs = await Promise.all(Array.from({ length: 8 }, () => b.claim(ARGS)));
  assert.equal(p.maxInFlight, 1, 'one submission at a time');
  assert.deepEqual(p.sends.map((s) => s.tx.nonce), [101n, 102n, 103n, 104n, 105n, 106n, 107n, 108n]);
  assert.equal(new Set(outs.map((o) => o.tx)).size, 8);
  assert.equal(p.accessKeyReads, 2, 'nonce read once at init and once for the first send, then tracked locally');
});

test('InvalidNonce (key used elsewhere): refetch the nonce from chain and re-sign once', async () => {
  const p = fakeProvider();
  const b = await backend(p);
  await b.claim(ARGS); // nonce 101
  p.chainNonce = 150n; // another process used the key
  const out = await b.claim(ARGS);
  assert.deepEqual(p.sends.map((s) => s.tx.nonce), [101n, 102n, 151n]);
  assert.equal(out.tx, p.sends[2].hash);
});

test('a refused transaction frees the queue; transport and funding errors map to their codes', async () => {
  let mode = 'rpc-down';
  const p = fakeProvider({
    onSend: () => {
      if (mode === 'rpc-down') throw new TypeError('fetch failed');
      if (mode === 'broke') throw new NotEnoughBalanceError(0n, 1n, RELAYER, 'h', 'b');
    },
  });
  const b = await backend(p);
  await assert.rejects(b.claim(ARGS), (e) => e.status === 502 && e.code === 'near_unavailable');
  mode = 'broke';
  await assert.rejects(b.claim(ARGS), (e) => e.status === 503 && e.code === 'relayer_unfunded');
  mode = 'ok';
  const viewBlock = p.viewBlock;
  p.viewBlock = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(b.claim(ARGS), (e) => e.status === 502 && e.code === 'near_unavailable');
  p.viewBlock = viewBlock;
  const out = await b.claim(ARGS);
  assert.equal(out.big_y, REAL.big_y);
});

test('refresh picks up a rotated attestor key; signer/domain/network changes are refused', async () => {
  const p = fakeProvider();
  const b = await backend(p);
  assert.equal(await b.refresh(), false);
  p.callFunction = async () => ({ ...GATE_CONFIG, attestor_public_key: 'cd'.repeat(32) });
  const [x, y] = await Promise.all([b.refresh(), b.refresh()]); // concurrent callers share one read
  assert.equal(x, true);
  assert.equal(y, true);
  assert.equal(b.config.attestor_public_key, 'cd'.repeat(32));
  p.callFunction = async () => ({ ...GATE_CONFIG, attestor_public_key: 'cd'.repeat(32), domain_id: 6 });
  await assert.rejects(b.refresh(), /domain_id changed/);
  assert.equal(b.config.domain_id, 2);
});

// bin/relayer.mjs wraps the RPC URLs in FailoverRpcProvider, which rethrows every failure as one FailoverRpcError holding
// each URL's error. These run the backend through the real wrapper (two URLs, here the same fake twice).
function failover(p) {
  const f = new FailoverRpcProvider([p, p]);
  f.fake = p;
  return f;
}
async function quietly(fn) {
  const err = console.error; // FailoverRpcProvider logs every error it collects
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = err;
  }
}

test('rpcCause: unwraps FailoverRpcError; a timeout anywhere wins, then the first typed RPC error, then the last', () => {
  const nonce = new InvalidNonceError(5n, 5n, 'h', 'b');
  const timeout = new TransactionTimeoutError();
  const net = new TypeError('fetch failed');
  const wrap = (...errors) => Object.assign(new Error('Exceeded 2 providers'), { name: 'FailoverRpcError', errors });
  assert.equal(rpcCause(nonce), nonce, 'unwrapped errors pass through');
  assert.equal(rpcCause(wrap(net, nonce)), nonce);
  assert.equal(rpcCause(wrap(nonce, timeout)), timeout, 'some node may have accepted it: never re-sign');
  assert.equal(rpcCause(wrap(net, net)), net);
  assert.equal(rpcCause(null), null);
});

test('through FailoverRpcProvider: InvalidNonce re-signs with the chain nonce', async () => {
  await quietly(async () => {
    const f = failover(fakeProvider());
    const b = await backend(f);
    await b.claim(ARGS); // nonce 101
    f.fake.chainNonce = 150n; // another process used the key
    const out = await b.claim(ARGS);
    assert.equal(f.fake.sends.at(-1).tx.nonce, 151n);
    assert.equal(out.tx, f.fake.sends.at(-1).hash);
    assert.equal(out.big_c, REAL.big_c);
  });
});

test('through FailoverRpcProvider: balance, allowance and a removed key are 503 relayer_unfunded', async () => {
  await quietly(async () => {
    for (const make of [
      () => new NotEnoughBalanceError(0n, 1n, RELAYER, 'h', 'b'),
      () => new AccessKeyNotEnoughAllowanceActionError(RELAYER, 0n, 1n, KeyPair.fromRandom('ed25519').getPublicKey(), 0, 'h', 'b'),
      () => new AccessKeyNotFoundActionError(RELAYER, KeyPair.fromRandom('ed25519').getPublicKey(), 0, 'h', 'b'),
    ]) {
      const f = failover(fakeProvider({ onSend: () => {
        throw make();
      } }));
      const b = await backend(f);
      await assert.rejects(b.claim(ARGS), (e) => e.status === 503 && e.code === 'relayer_unfunded', make().constructor.name);
    }
    // Key removed while the nonce is being re-read (first send, or after any failed send).
    const f = failover(fakeProvider());
    const b = await backend(f);
    f.fake.viewAccessKey = async () => {
      throw new AccessKeyDoesNotExistError(KeyPair.fromRandom('ed25519').getPublicKey(), 'b', 1);
    };
    await assert.rejects(b.claim(ARGS), (e) => e.status === 503 && e.code === 'relayer_unfunded');
  });
});

test('through FailoverRpcProvider: a send that times out on every RPC keeps its nonce and is polled to FINAL', async () => {
  await quietly(async () => {
    const f = failover(fakeProvider({ onSend: () => {
      throw new TransactionTimeoutError();
    } }));
    const b = await backend(f);
    const out = await b.claim(ARGS);
    assert.equal(out.big_c, REAL.big_c);
    assert.equal(out.tx, f.fake.sends[0].hash);
    assert.equal(f.fake.sends.length, 2, 'the same signed transaction, once per RPC; never re-signed');
    assert.equal(f.fake.sends[1].hash, f.fake.sends[0].hash);
  });
});

test('block hash: one viewBlock serves claims for 60 s, then it is fetched again (BACKLOG C2: one RPC less per claim)', async () => {
  const p = fakeProvider();
  let reads = 0;
  const vb = p.viewBlock;
  p.viewBlock = async (q) => {
    reads++;
    return vb(q);
  };
  let t = 1_000_000;
  const b = await backend(p, { now: () => t });
  await b.claim(ARGS);
  t += 30_000;
  await b.claim(ARGS);
  assert.equal(reads, 1, 'second claim within 60 s reuses the block hash');
  t += 31_000;
  await b.claim(ARGS);
  assert.equal(reads, 2, 'older than 60 s: fetched again');
});
