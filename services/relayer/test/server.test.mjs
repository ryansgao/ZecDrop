// HTTP layer: every pre-check runs before the backend (so before any gas), limits, proxy handling, endpoints.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { bls12_381 } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, concatBytes, randomBytes } from '@noble/hashes/utils.js';
import { attestationMessage, randomScalar } from '../src/ckd.js';
import { HttpError } from '../src/http.js';
import { createMockBackend } from '../src/mock-backend.js';
import { createRelayer } from '../src/server.js';

const attestorSk = ed25519.utils.randomSecretKey();
const attestorPk = ed25519.getPublicKey(attestorSk);
let clock = Date.UTC(2026, 11, 4, 12, 0, 0);
const nowSec = () => Math.floor(clock / 1000);
const G1 = bls12_381.G1.Point;
const G2 = bls12_381.G2.Point;

/** A fake NEAR backend that records claims; its config is what near-backend.js reads from the gate. */
function fakeBackend(result = () => ({ big_y: 'bls12381g1:y', big_c: 'bls12381g1:c', tx: 'TxHash' })) {
  const calls = [];
  return {
    kind: 'near',
    calls,
    config: {
      gate: 'zcard-gate-fd10ef.testnet',
      signer: 'v1.signer-prod.testnet',
      domain_id: 2,
      network: 't',
      attestor_public_key: bytesToHex(attestorPk),
      attestor_mode: 'real',
      max_expiry_ahead_s: 600,
    },
    async claim(args) {
      calls.push(args);
      return result(args);
    },
  };
}

function appKey(a = randomScalar()) {
  return bytesToHex(concatBytes(G1.BASE.multiply(a).toBytes(true), G2.BASE.multiply(a).toBytes(true)));
}
function identity(n = 't') {
  return `zcard:v1:${n}:x:${bytesToHex(randomBytes(32))}`;
}
function claimBody({ id = identity(), app = appKey(), expiry = nowSec() + 300, mode = 'real', sk = attestorSk } = {}) {
  const attestation = bytesToHex(ed25519.sign(attestationMessage(id, Buffer.from(app, 'hex'), expiry, mode), sk));
  return { identity: id, expiry, attestation, app_public_key: app };
}

let backend, server, base;
async function start(opts = {}, b = fakeBackend()) {
  const r = createRelayer({ backend: b, now: () => clock, ...opts });
  const srv = r.server();
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { srv, base: `http://127.0.0.1:${srv.address().port}`, backend: b };
}
before(async () => {
  ({ srv: server, base, backend } = await start({ perIp: { limit: 1000, windowMs: 60_000 } }));
});
after(() => server.close());

async function post(body, b = base, headers = {}) {
  const r = await fetch(`${b}/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}

test('GET /health and /config', async () => {
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true, backend: 'near', gate: 'zcard-gate-fd10ef.testnet', network: 't' });
  assert.deepEqual(await (await fetch(`${base}/config`)).json(), {
    gate: 'zcard-gate-fd10ef.testnet',
    signer: 'v1.signer-prod.testnet',
    domain_id: 2,
    network: 't',
    attestor_public_key: bytesToHex(attestorPk),
  });
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});

test('a valid claim reaches the backend with exactly the four gate arguments', async () => {
  const body = claimBody();
  const before = backend.calls.length;
  const { status, json } = await post({ ...body, extra: 'ignored' });
  assert.equal(status, 200);
  assert.deepEqual(json, { big_y: 'bls12381g1:y', big_c: 'bls12381g1:c', tx: 'TxHash' });
  assert.deepEqual(backend.calls.at(-1), body);
  assert.equal(backend.calls.length, before + 1);
});

test('invalid claims are refused before the backend (no gas)', async () => {
  const before = backend.calls.length;
  const good = claimBody();
  const cases = [
    [{ ...good, identity: identity('m') }, 400, 'bad_identity'], // another network than the gate's
    [{ ...good, identity: good.identity.toUpperCase() }, 400, 'bad_identity'],
    [{ ...good, identity: good.identity + '0' }, 400, 'bad_identity'],
    [{ ...good, attestation: good.attestation.toUpperCase() }, 400, 'bad_attestation'], // the gate wants lowercase
    [{ ...good, attestation: good.attestation.slice(2) }, 400, 'bad_attestation'],
    [{ ...good, app_public_key: good.app_public_key.slice(0, 64) }, 400, 'bad_app_public_key'],
    [{ ...good, expiry: String(good.expiry) }, 400, 'bad_expiry'],
    [{ ...good, expiry: 1.5 }, 400, 'bad_expiry'],
    [claimBody({ expiry: nowSec() }), 401, 'attestation_expired'],
    [claimBody({ expiry: nowSec() + 3 }), 401, 'attestation_expired'], // would expire before the block lands
    [claimBody({ expiry: nowSec() + 601 }), 401, 'attestation_ttl_too_long'],
    [{ ...good, expiry: good.expiry + 1 }, 401, 'bad_attestation'], // signature covers expiry
    [claimBody({ mode: 'mock' }), 401, 'bad_attestation'], // a mock attestation never passes a real gate
    [claimBody({ sk: ed25519.utils.randomSecretKey() }), 401, 'bad_attestation'],
  ];
  for (const [body, status, code] of cases) {
    const r = await post(body);
    assert.equal(r.status, status, `${code}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error, code);
  }
  // Non-canonical signature (S + L) is refused: strict RFC 8032
  const sig = Buffer.from(good.attestation, 'hex');
  const L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const s = BigInt('0x' + Buffer.from(sig.subarray(32)).reverse().toString('hex')) + L;
  const sBytes = Buffer.from(s.toString(16).padStart(64, '0'), 'hex').reverse();
  const r = await post({ ...good, attestation: Buffer.concat([sig.subarray(0, 32), sBytes]).toString('hex') });
  assert.equal(r.json.error, 'bad_attestation');
  assert.equal(backend.calls.length, before, 'backend never called');
});

test('app keys that are not one scalar on G1 and G2 are refused (v1.signer would fail after we paid)', async () => {
  const before = backend.calls.length;
  const a = randomScalar();
  const mixed = bytesToHex(concatBytes(G1.BASE.multiply(a).toBytes(true), G2.BASE.multiply(a + 1n).toBytes(true)));
  const notOnCurve = 'a0' + '00'.repeat(47) + appKey().slice(96);
  for (const app of [mixed, notOnCurve]) {
    const r = await post(claimBody({ app }));
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'bad_app_public_key');
  }
  assert.equal(backend.calls.length, before);
});

test('malformed requests: content type, JSON, body size', async () => {
  assert.equal((await fetch(`${base}/claim`, { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await post('[1]')).json.error, 'invalid_json');
  const big = await post({ pad: 'x'.repeat(5000) });
  assert.equal(big.status, 413);
});

test('per-identity limit counts only attested claims; per-IP limit; daily cap', async () => {
  const { srv, base: b, backend: be } = await start({
    perIp: { limit: 1000, windowMs: 60_000 },
    perIdentity: { limit: 2, windowMs: 3_600_000 },
    dailyCap: 4,
  });
  try {
    const id = identity();
    for (let i = 0; i < 5; i++) assert.equal((await post(claimBody({ id, sk: ed25519.utils.randomSecretKey() }), b)).json.error, 'bad_attestation');
    assert.equal((await post(claimBody({ id }), b)).status, 200);
    assert.equal((await post(claimBody({ id }), b)).status, 200);
    // Its own code (not the per-IP 'rate_limited'), with the time until the hour's window resets.
    clock += 10 * 60 * 1000;
    assert.deepEqual(await post(claimBody({ id }), b), { status: 429, json: { error: 'identity_rate_limited', retry_after_s: 50 * 60 } });
    assert.equal((await post(claimBody(), b)).status, 200);
    assert.equal((await post(claimBody(), b)).status, 200);
    const capped = await post(claimBody(), b);
    assert.equal(capped.status, 429);
    assert.equal(capped.json.error, 'daily_cap_reached');
    assert.equal(be.calls.length, 4);
    clock += 24 * 3600 * 1000; // next day
    assert.equal((await post(claimBody(), b)).status, 200);
  } finally {
    srv.close();
  }

  const ip = await start({ perIp: { limit: 2, windowMs: 60_000 } });
  try {
    assert.equal((await post(claimBody(), ip.base)).status, 200);
    assert.equal((await post({}, ip.base)).status, 400);
    assert.equal((await post(claimBody(), ip.base)).json.error, 'rate_limited');
  } finally {
    ip.srv.close();
  }
});

test('one NAT, a room of claimers (defaults): 15 people x recipient + reclaim copy in a minute all pass; the flood guard stops the 121st', async () => {
  const { srv, base: b } = await start({}, fakeBackend()); // DEFAULTS: perIp 120/min, perIdentity 6/h, daily cap 300
  try {
    for (let i = 0; i < 15; i++) {
      for (let copy = 0; copy < 2; copy++) assert.equal((await post(claimBody(), b)).status, 200, `claimer ${i} copy ${copy}`);
    }
    for (let i = 30; i < 120; i++) assert.notEqual((await post({}, b)).status, 429, `request ${i + 1}`);
    assert.equal((await post(claimBody(), b)).json.error, 'rate_limited');
  } finally {
    srv.close();
  }
});

test('a replayed claim body sends no second transaction and counts against no limit', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let n = 0;
  const be = fakeBackend(() => gate.then(() => ({ big_y: 'bls12381g1:y', big_c: 'bls12381g1:c', tx: `Tx${++n}` })));
  const { srv, base: b } = await start({ perIp: { limit: 1000, windowMs: 60_000 }, perIdentity: { limit: 1, windowMs: 3_600_000 }, dailyCap: 2 }, be);
  try {
    const body = claimBody();
    // Two copies while the first is in flight, then five more after it settled: one backend call, the same answer.
    const inFlight = [post(body, b), post(body, b)];
    await new Promise((r) => setTimeout(r, 20));
    release();
    const first = await Promise.all(inFlight);
    const later = [];
    for (let i = 0; i < 5; i++) later.push(await post(body, b));
    for (const r of [...first, ...later]) assert.deepEqual(r, { status: 200, json: { big_y: 'bls12381g1:y', big_c: 'bls12381g1:c', tx: 'Tx1' } });
    assert.equal(be.calls.length, 1);
    // Neither the identity's quota (1/hour) nor the daily cap (2) was used by the replays.
    assert.equal((await post(claimBody(), b)).status, 200);
    assert.equal((await post(claimBody({ id: body.identity }), b)).json.error, 'identity_rate_limited');
    // Once the attestation has expired the replay is refused like any expired claim.
    clock += 301 * 1000;
    assert.equal((await post(body, b)).json.error, 'attestation_expired');
  } finally {
    srv.close();
  }
});

test('a failed claim: with a tx it is kept (no resend); before any tx it is forgotten (the claimant may retry)', async () => {
  let err;
  const be = fakeBackend(() => {
    if (err) throw err;
    return { big_y: 'bls12381g1:y', big_c: 'bls12381g1:c', tx: 'Ok' };
  });
  const { srv, base: b } = await start({ perIp: { limit: 1000, windowMs: 60_000 } }, be);
  try {
    const sentTx = claimBody();
    err = new HttpError(504, 'near_timeout', { tx: 'Late' });
    assert.deepEqual(await post(sentTx, b), { status: 504, json: { error: 'near_timeout', tx: 'Late' } });
    err = null;
    assert.deepEqual(await post(sentTx, b), { status: 504, json: { error: 'near_timeout', tx: 'Late' } }, 'same error, no second tx');
    assert.equal(be.calls.length, 1);

    const noTx = claimBody();
    err = new HttpError(502, 'near_unavailable');
    assert.equal((await post(noTx, b)).json.error, 'near_unavailable');
    err = null;
    assert.deepEqual(await post(noTx, b), { status: 200, json: { big_y: 'bls12381g1:y', big_c: 'bls12381g1:c', tx: 'Ok' } });
    assert.equal(be.calls.length, 3);
  } finally {
    srv.close();
  }
});

test('a late key: a repeat of a timed-out claim re-reads its tx (once for concurrent repeats) and gets the answer; no second transaction', async () => {
  const be = fakeBackend(() => {
    throw new HttpError(504, 'near_timeout', { tx: 'Late' });
  });
  const reads = [];
  let hold = Promise.resolve();
  let landed = false;
  be.outcome = async (tx) => {
    reads.push(tx);
    await hold;
    if (landed === 'failed') throw new HttpError(502, 'ckd_failed', { tx });
    if (!landed) throw new HttpError(504, 'near_timeout', { tx });
    return { big_y: 'bls12381g1:y', big_c: 'bls12381g1:c', tx };
  };
  let repeats = 0;
  const log = (e) => e.event === 'claim_repeat' && repeats++;
  const { srv, base: b } = await start({ perIp: { limit: 1000, windowMs: 60_000 }, log }, be);
  try {
    const body = claimBody();
    const timedOut = { status: 504, json: { error: 'near_timeout', tx: 'Late' } };
    assert.deepEqual(await post(body, b), timedOut);
    assert.deepEqual(reads, [], 'the first request does not re-read');
    // Not landed yet: two repeats at once share one re-read, and both get the first error back.
    let release;
    hold = new Promise((r) => (release = r));
    const two = [post(body, b), post(body, b)];
    while (repeats < 2) await new Promise((r) => setTimeout(r, 5));
    release();
    for (const r of await Promise.all(two)) assert.deepEqual(r, timedOut);
    assert.deepEqual(reads, ['Late']);
    // The MPC has answered since: the next repeat reads it, and later repeats get the cached answer.
    landed = true;
    const ok = { status: 200, json: { big_y: 'bls12381g1:y', big_c: 'bls12381g1:c', tx: 'Late' } };
    assert.deepEqual(await post(body, b), ok);
    assert.deepEqual(await post(body, b), ok);
    assert.deepEqual(reads, ['Late', 'Late']);
    assert.equal(be.calls.length, 1, 'one transaction for all of it');

    // A re-read that finds the transaction failed on chain keeps that failure (no further reads).
    const other = claimBody();
    landed = 'failed';
    assert.equal((await post(other, b)).json.error, 'near_timeout');
    assert.equal((await post(other, b)).json.error, 'ckd_failed');
    assert.equal((await post(other, b)).json.error, 'ckd_failed');
    assert.equal(reads.length, 3);
    assert.equal(be.calls.length, 2);
  } finally {
    srv.close();
  }
});

test('slow-MPC mode of the mock backend (dev): a late answer is near_timeout with the tx, and the repeat gets it once it lands', async () => {
  let t = clock; // the mock's own clock: its waits advance it, so the test runs in no real time
  const mk = (delayMs, timeoutMs) => createMockBackend({
    msk: randomScalar(), gateAccountId: 'zcard-gate-dev.test', attestorPublicKey: attestorPk, attestorMode: 'real', delayMs, timeoutMs,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });
  const slow = mk(400, 150);
  await slow.init();
  const { srv, base: b } = await start({ perIp: { limit: 1000, windowMs: 60_000 } }, slow);
  try {
    const body = claimBody();
    const first = await post(body, b);
    assert.equal(first.status, 504);
    assert.equal(first.json.error, 'near_timeout');
    assert.match(first.json.tx, /^mock-[0-9a-f]{32}$/);
    assert.equal(t, clock + 150, 'the relayer waited its bound');
    // Still on its way (250 ms left, more than the 150 ms bound): the same error again.
    assert.deepEqual(await post(body, b), first);
    assert.equal(t, clock + 300);
    const late = await post(body, b);
    assert.equal(late.status, 200);
    assert.equal(late.json.tx, first.json.tx);
    assert.match(late.json.big_c, /^bls12381g1:/);
    assert.equal(t, clock + 400, 'answered when it landed');
  } finally {
    srv.close();
  }
  // A delay under the bound is just a slow answer.
  t = clock;
  const slowOk = mk(120, 1000);
  await slowOk.init();
  const s2 = await start({ perIp: { limit: 1000, windowMs: 60_000 } }, slowOk);
  try {
    assert.equal((await post(claimBody(), s2.base)).status, 200);
    assert.equal(t, clock + 120);
  } finally {
    s2.srv.close();
  }
  assert.throws(() => mk(-1, 10), /delayMs/);
});

test('TRUSTED_PROXY: X-Forwarded-For is used only from the configured proxy', async () => {
  const t = await start({ perIp: { limit: 1, windowMs: 60_000 }, trustedProxies: ['127.0.0.1'] });
  try {
    assert.equal((await post({}, t.base, { 'x-forwarded-for': '203.0.113.1' })).status, 400);
    assert.equal((await post({}, t.base, { 'x-forwarded-for': '203.0.113.2' })).status, 400, 'another client, its own bucket');
    assert.equal((await post({}, t.base, { 'x-forwarded-for': '203.0.113.1' })).status, 429);
    // One IPv6 host holds a /64: two of its addresses share one bucket (G2-F); another /64 has its own.
    assert.equal((await post({}, t.base, { 'x-forwarded-for': '2001:db8:5:6::1' })).status, 400);
    assert.equal((await post({}, t.base, { 'x-forwarded-for': '2001:db8:5:6:abcd::2' })).status, 429);
    assert.equal((await post({}, t.base, { 'x-forwarded-for': '2001:db8:5:7::1' })).status, 400);
  } finally {
    t.srv.close();
  }
  const u = await start({ perIp: { limit: 1, windowMs: 60_000 } });
  try {
    assert.equal((await post({}, u.base, { 'x-forwarded-for': '203.0.113.1' })).status, 400);
    assert.equal((await post({}, u.base, { 'x-forwarded-for': '203.0.113.2' })).status, 429, 'header ignored: peer is not a trusted proxy');
  } finally {
    u.srv.close();
  }
});

test('backend errors pass through with their code and tx; unknown errors are 500 internal', async () => {
  let err;
  const t = await start({}, fakeBackend(() => {
    throw err;
  }));
  try {
    err = new HttpError(401, 'attestation_expired', { tx: 'AbC' });
    assert.deepEqual(await post(claimBody(), t.base), { status: 401, json: { error: 'attestation_expired', tx: 'AbC' } });
    err = new HttpError(504, 'near_timeout', { tx: 'DeF' });
    assert.deepEqual(await post(claimBody(), t.base), { status: 504, json: { error: 'near_timeout', tx: 'DeF' } });
    err = new Error('boom');
    assert.deepEqual(await post(claimBody(), t.base), { status: 500, json: { error: 'internal' } });
  } finally {
    t.srv.close();
  }
});

test('CORS: no origin allowed by default (same-origin /api/near); configured origins only', async () => {
  const r = await fetch(`${base}/health`, { headers: { origin: 'https://evil.example' } });
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  const t = await start({ allowedOrigins: ['https://zecdrop.example'] });
  try {
    const ok = await fetch(`${t.base}/health`, { headers: { origin: 'https://zecdrop.example' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://zecdrop.example');
  } finally {
    t.srv.close();
  }
});

test('the gate refusing a signature our stale copy accepted makes the relayer re-read the gate key', async () => {
  const newSk = ed25519.utils.randomSecretKey();
  const b = fakeBackend(() => {
    throw new HttpError(401, 'bad_attestation', { tx: 'RefusedTx' });
  });
  b.configReadAt = clock;
  b.reads = 0;
  b.onChainKey = bytesToHex(ed25519.getPublicKey(newSk));
  b.refresh = async () => {
    b.reads++;
    b.configReadAt = clock;
    b.config = { ...b.config, attestor_public_key: b.onChainKey };
    return true;
  };
  const t = await start({ perIp: { limit: 1000, windowMs: 60_000 } }, b);
  try {
    const r = await post(claimBody(), t.base);
    assert.equal(r.status, 401);
    assert.deepEqual(r.json, { error: 'bad_attestation', tx: 'RefusedTx' });
    await new Promise((ok) => setImmediate(ok));
    assert.equal(b.reads, 1, 're-read after the chain refused');
    assert.equal(b.calls.length, 1);
    assert.equal((await post(claimBody(), t.base)).json.error, 'bad_attestation', 'old key now refused before any gas');
    assert.equal(b.calls.length, 1, 'no second transaction');
  } finally {
    t.srv.close();
  }
});

test('a rotated attestor key is picked up: a failed check re-reads the gate, at most once per minute', async () => {
  const newSk = ed25519.utils.randomSecretKey();
  const b = fakeBackend();
  b.config = { ...b.config };
  b.configReadAt = clock;
  b.reads = 0;
  b.refresh = async () => {
    b.reads++;
    b.configReadAt = clock;
    const changed = b.config.attestor_public_key !== b.onChainKey;
    b.config = { ...b.config, attestor_public_key: b.onChainKey };
    return changed;
  };
  b.onChainKey = bytesToHex(ed25519.getPublicKey(newSk));
  const t = await start({ perIp: { limit: 1000, windowMs: 60_000 } }, b);
  try {
    assert.equal((await post(claimBody({ sk: newSk }), t.base)).json.error, 'bad_attestation', 'copy is fresh: no re-read');
    assert.equal(b.reads, 0);
    clock += 61_000;
    assert.equal((await post(claimBody({ sk: newSk }), t.base)).status, 200, 'stale copy: re-read, new key accepted');
    assert.equal(b.reads, 1);
    assert.equal((await (await fetch(`${t.base}/config`)).json()).attestor_public_key, b.onChainKey);
    assert.equal((await post(claimBody(), t.base)).json.error, 'bad_attestation', 'the old key no longer passes');
    assert.equal(b.reads, 1, 'and does not trigger another read within the minute');
  } finally {
    t.srv.close();
  }
});

test('mock backend refuses a non-loopback bind', async () => {
  const b = createMockBackend({ msk: randomScalar(), gateAccountId: 'zcard-gate-dev.test', attestorPublicKey: attestorPk });
  await b.init();
  const srv = createRelayer({ backend: b }).server();
  const err = await new Promise((resolve) => {
    srv.on('error', resolve);
    srv.listen(0, '0.0.0.0');
  });
  assert.match(String(err.message), /non-loopback/);
  assert.throws(() => createRelayer({ backend: { kind: 'near' } }), /initialised/);
});

test('a claim that failed before any transaction gives its quota back: an outage does not use up the hour or the day', async () => {
  let fail = true;
  const be = fakeBackend(() => {
    if (fail) throw new HttpError(502, 'near_unavailable');
    return { big_y: 'bls12381g1:y', big_c: 'bls12381g1:c', tx: 'TxOk' };
  });
  const { srv, base: b } = await start({ perIp: { limit: 1000, windowMs: 60_000 }, perIdentity: { limit: 2, windowMs: 3_600_000 }, dailyCap: 2 }, be);
  try {
    const id = identity();
    // Five retries through an outage, each a fresh sign-in (a new tuple): all answer the outage, none a limit.
    for (let i = 0; i < 5; i++) assert.deepEqual(await post(claimBody({ id }), b), { status: 502, json: { error: 'near_unavailable' } });
    fail = false;
    assert.equal((await post(claimBody({ id }), b)).status, 200, 'the same identity can still open its card');
    assert.equal((await post(claimBody(), b)).status, 200, 'and the daily cap was not used up by the outage');
    assert.equal((await post(claimBody(), b)).json.error, 'daily_cap_reached');
    // The daily-cap refusal sent nothing, so it did not cost that identity a try either.
    assert.equal(be.calls.length, 7);
  } finally {
    srv.close();
  }
});

test('a failure that carries a tx hash (a transaction was sent) keeps its quota', async () => {
  const be = fakeBackend(() => {
    throw new HttpError(504, 'near_timeout', { tx: 'TxSent' });
  });
  const { srv, base: b } = await start({ perIp: { limit: 1000, windowMs: 60_000 }, perIdentity: { limit: 2, windowMs: 3_600_000 }, dailyCap: 10 }, be);
  try {
    const id = identity();
    for (let i = 0; i < 2; i++) assert.equal((await post(claimBody({ id }), b)).json.error, 'near_timeout');
    assert.equal((await post(claimBody({ id }), b)).json.error, 'identity_rate_limited');
    assert.equal(be.calls.length, 2);
  } finally {
    srv.close();
  }
});

test('a refused daily cap does not charge the identity: it can claim once the cap resets', async () => {
  const { srv, base: b } = await start({ perIp: { limit: 1000, windowMs: 60_000 }, perIdentity: { limit: 1, windowMs: 48 * 3_600_000 }, dailyCap: 1 }); // the identity window outlasts the day
  try {
    assert.equal((await post(claimBody(), b)).status, 200);
    const id = identity();
    for (let i = 0; i < 3; i++) assert.equal((await post(claimBody({ id }), b)).json.error, 'daily_cap_reached');
    clock += 24 * 3600 * 1000;
    assert.equal((await post(claimBody({ id }), b)).status, 200);
  } finally {
    srv.close();
  }
});

test('a failed claim refunds only into the window it was counted in: after a rollover it lends no free claim', async () => {
  const hold = [];
  const done = { big_y: 'bls12381g1:y', big_c: 'bls12381g1:c', tx: 'TxOk' };
  const be = fakeBackend(() => (hold.length < 2 ? new Promise((ok, fail) => hold.push({ ok, fail })) : done)); // the first two are held
  const { srv, base: b } = await start({ perIp: { limit: 1000, windowMs: 60_000 }, perIdentity: { limit: 1, windowMs: 60_000 }, dailyCap: 100 }, be);
  try {
    const id = identity();
    const first = post(claimBody({ id }), b); // counted in window 1, still running
    while (hold.length < 1) await new Promise((r) => setTimeout(r, 5));
    clock += 61_000; // window 1 ends while the claim is in flight
    const second = post(claimBody({ id }), b); // counted in window 2: the identity's one claim this window
    while (hold.length < 2) await new Promise((r) => setTimeout(r, 5));
    hold[1].ok(done);
    assert.equal((await second).status, 200);
    hold[0].fail(new HttpError(502, 'near_unavailable')); // no transaction: refunded, but window 1 is gone
    assert.equal((await first).json.error, 'near_unavailable');
    assert.equal((await post(claimBody({ id }), b)).json.error, 'identity_rate_limited', 'window 2 is still used up');
    assert.equal(be.calls.length, 2);
  } finally {
    srv.close();
  }
});
