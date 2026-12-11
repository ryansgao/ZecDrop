// bin/relayer.mjs with RELAYER_BACKEND=near against a local fake NEAR JSON-RPC node: exercises the real near-api-js
// JsonRpcProvider / FailoverRpcProvider wiring (request and response shapes), the key file, and the start-up checks.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KeyPair, baseEncode, decodeSignedTransaction } from 'near-api-js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { attestationMessage } from '../src/ckd.js';
import { parseKeyFile } from '../src/keyfile.js';

const GATE = 'zcard-gate-fd10ef.testnet';
const RELAYER = 'zcard-relayer.testnet';
const vector = JSON.parse(readFileSync(new URL('../../../packages/seal/test/vectors/near-testnet-e2e.json', import.meta.url), 'utf8'));
const attestorSk = ed25519.utils.randomSecretKey();
const attestorPk = ed25519.getPublicKey(attestorSk);
const dir = mkdtempSync(join(tmpdir(), 'relayer-bin-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** `sendErrors`: what send_tx answers, one entry per call in order (null = accept; an entry may also move the chain
 *  nonce); once it is empty every send is accepted. */
function fakeRpc({ permission, chainId = 'testnet', sendErrors = [] }) {
  const state = { nonce: 41n, sent: [], polls: 0 };
  const results = {
    status: () => ({ chain_id: chainId, sync_info: {} }),
    block: () => ({ header: { hash: baseEncode(new Uint8Array(32).fill(9)), height: 100 }, chunks: [] }),
    query: (p) => {
      const base = { block_height: 100, block_hash: baseEncode(new Uint8Array(32).fill(9)) };
      if (p.request_type === 'call_function') {
        assert.equal(p.account_id, GATE);
        assert.equal(p.method_name, 'config');
        const cfg = { attestor_public_key: bytesToHex(attestorPk), signer: 'v1.signer-prod.testnet', domain_id: 2, network: 't', attest_tag: 'zcard-attest-v1:real', max_expiry_ahead_s: 600 };
        return { ...base, result: [...Buffer.from(JSON.stringify(cfg))], logs: [] };
      }
      if (p.request_type === 'view_access_key') return { ...base, nonce: Number(state.nonce), permission };
      throw new Error(`unexpected query ${p.request_type}`);
    },
    send_tx: (p) => {
      const signed = decodeSignedTransaction(Buffer.from(p.signed_tx_base64, 'base64'));
      state.sent.push({ tx: signed.transaction, hash: baseEncode(sha256(signed.transaction.encode())), waitUntil: p.wait_until });
      const next = sendErrors.shift();
      if (next) {
        if (next.chainNonce) state.nonce = next.chainNonce;
        return { error: next.error };
      }
      return { final_execution_status: 'INCLUDED' };
    },
    tx: (p) => {
      state.polls++;
      if (state.polls === 1) return { error: { name: 'HANDLER_ERROR', cause: { name: 'TIMEOUT_ERROR', info: {} }, code: -32000, message: 'Server error' } };
      assert.equal(p.sender_account_id, RELAYER);
      assert.equal(p.wait_until, 'EXECUTED_OPTIMISTIC'); // the real RPC client asks for the executed outcome
      assert.equal(p.tx_hash, state.sent.at(-1).hash);
      const value = Buffer.from(JSON.stringify(vector.claims[0].response)).toString('base64');
      return {
        final_execution_status: 'FINAL',
        status: { SuccessValue: value },
        transaction: {},
        transaction_outcome: { id: p.tx_hash, outcome: { status: { SuccessReceiptId: 'x' }, logs: [], receipt_ids: [] } },
        receipts_outcome: [],
      };
    },
  };
  const srv = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { id, method, params } = JSON.parse(body);
    let out;
    try {
      const r = results[method](params);
      out = r && r.error ? { jsonrpc: '2.0', id, error: r.error } : { jsonrpc: '2.0', id, result: r };
    } catch (e) {
      out = { jsonrpc: '2.0', id, error: { name: 'INTERNAL_ERROR', cause: { name: 'INTERNAL_ERROR', info: {} }, code: -32000, message: String(e.message) } };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
  return { srv, state };
}

function startBin(env) {
  const bin = fileURLToPath(new URL('../bin/relayer.mjs', import.meta.url));
  const p = spawn(process.execPath, [bin], { env: { PATH: process.env.PATH, RELAYER_PORT: '0', ...env } });
  let out = '';
  let err = '';
  const ready = new Promise((resolve) => {
    p.stdout.on('data', (c) => {
      out += c;
      const m = /on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) resolve({ base: m[1] });
    });
    p.stderr.on('data', (c) => (err += c));
    p.on('exit', (code) => resolve({ code, err }));
  });
  return { p, ready };
}

async function listen(srv) {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${srv.address().port}`;
}

test('near backend through the real RPC client: start, /config, one claim, FINAL after an RPC timeout', async () => {
  const kp = KeyPair.fromRandom('ed25519');
  const keyPath = join(dir, 'relayer.json');
  writeFileSync(keyPath, JSON.stringify({ account_id: RELAYER, public_key: kp.getPublicKey().toString(), private_key: kp.toString() }), { mode: 0o600 });
  const { srv, state } = fakeRpc({ permission: { FunctionCall: { allowance: null, receiver_id: GATE, method_names: ['claim'] } } });
  const rpc = await listen(srv);
  // First URL is dead: FailoverRpcProvider moves to the second.
  const { p, ready } = startBin({ RELAYER_BACKEND: 'near', NEAR_RPC_URL: `http://127.0.0.1:1,${rpc}`, GATE_ACCOUNT_ID: GATE, RELAYER_ACCOUNT_ID: RELAYER, RELAYER_KEY_PATH: keyPath });
  try {
    const r = await ready;
    assert.ok(r.base, `bin did not start: ${r.err}`);
    assert.deepEqual(await (await fetch(`${r.base}/config`)).json(), {
      gate: GATE,
      signer: 'v1.signer-prod.testnet',
      domain_id: 2,
      network: 't',
      attestor_public_key: bytesToHex(attestorPk),
    });
    const expiry = Math.floor(Date.now() / 1000) + 300;
    const attestation = bytesToHex(ed25519.sign(attestationMessage(vector.identity, hexToBytes(vector.app_public_key), expiry, 'real'), attestorSk));
    const res = await fetch(`${r.base}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identity: vector.identity, expiry, attestation, app_public_key: vector.app_public_key }),
    });
    const json = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    assert.deepEqual(json, { ...vector.claims[0].response, tx: state.sent[0].hash });
    assert.equal(state.sent.length, 1);
    assert.equal(state.sent[0].waitUntil, 'INCLUDED');
    assert.equal(state.sent[0].tx.nonce, 42n);
    assert.equal(state.sent[0].tx.receiverId, GATE);
    assert.equal(state.sent[0].tx.publicKey.toString(), kp.getPublicKey().toString());
    assert.equal(state.polls, 2);
  } finally {
    p.kill();
    srv.close();
  }
});

// nearcore's JSON-RPC error for a refused transaction (INVALID_TRANSACTION with the TxExecutionError in data).
const invalidTx = (InvalidTxError) => ({
  name: 'HANDLER_ERROR',
  cause: { name: 'INVALID_TRANSACTION', info: {} },
  code: -32000,
  message: 'Server error',
  data: { TxExecutionError: { InvalidTxError } },
});

test('near backend through the real RPC client: InvalidNonce from the node re-signs; NotEnoughBalance is relayer_unfunded', async () => {
  const kp = KeyPair.fromRandom('ed25519');
  const keyPath = join(dir, 'relayer-nonce.json');
  writeFileSync(keyPath, JSON.stringify({ account_id: RELAYER, public_key: kp.getPublicKey().toString(), private_key: kp.toString() }), { mode: 0o600 });
  const { srv, state } = fakeRpc({
    permission: { FunctionCall: { allowance: null, receiver_id: GATE, method_names: ['claim'] } },
    sendErrors: [
      { error: invalidTx({ InvalidNonce: { ak_nonce: 60, tx_nonce: 42 } }), chainNonce: 60n }, // the key was used elsewhere
      null,
      { error: invalidTx({ NotEnoughBalance: { signer_id: RELAYER, balance: '0', cost: '1' } }) },
    ],
  });
  const rpc = await listen(srv);
  const { p, ready } = startBin({ RELAYER_BACKEND: 'near', NEAR_RPC_URL: rpc, GATE_ACCOUNT_ID: GATE, RELAYER_ACCOUNT_ID: RELAYER, RELAYER_KEY_PATH: keyPath });
  const claimOnce = async () => {
    const expiry = Math.floor(Date.now() / 1000) + 300;
    const app = vector.app_public_key;
    const attestation = bytesToHex(ed25519.sign(attestationMessage(vector.identity, hexToBytes(app), expiry, 'real'), attestorSk));
    const res = await fetch(`${(await ready).base}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identity: vector.identity, expiry, attestation, app_public_key: app }),
    });
    return { status: res.status, json: await res.json() };
  };
  try {
    const r = await ready;
    assert.ok(r.base, `bin did not start: ${r.err}`);
    const first = await claimOnce();
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.deepEqual(state.sent.map((x) => x.tx.nonce), [42n, 61n], 'refused at 42, re-signed with the chain nonce + 1');
    assert.equal(first.json.tx, state.sent[1].hash);
    // A later second (new expiry, so not a replay): the node says the account cannot pay.
    await new Promise((ok) => setTimeout(ok, 1100));
    const second = await claimOnce();
    assert.deepEqual(second, { status: 503, json: { error: 'relayer_unfunded' } });
  } finally {
    p.kill();
    srv.close();
  }
});

test('near backend refuses to start with a full-access key or an RPC on the wrong chain', async () => {
  const kp = KeyPair.fromRandom('ed25519');
  const keyPath = join(dir, 'bare.key');
  writeFileSync(keyPath, kp.toString() + '\n', { mode: 0o600 });
  for (const [opts, re] of [
    [{ permission: 'FullAccess' }, /full-access/],
    [{ permission: { FunctionCall: { allowance: null, receiver_id: GATE, method_names: ['claim'] } }, chainId: 'mainnet' }, /RPC is on mainnet/],
  ]) {
    const { srv } = fakeRpc(opts);
    const rpc = await listen(srv);
    const { ready } = startBin({ RELAYER_BACKEND: 'near', NEAR_RPC_URL: rpc, GATE_ACCOUNT_ID: GATE, RELAYER_ACCOUNT_ID: RELAYER, RELAYER_KEY_PATH: keyPath });
    const r = await ready;
    srv.close();
    assert.equal(r.code, 2, `expected refusal: ${JSON.stringify(r)}`);
    assert.match(r.err, re);
  }
});

test('key file forms', () => {
  const k = KeyPair.fromRandom('ed25519').toString();
  assert.equal(parseKeyFile(`${k}\n`), k);
  assert.equal(parseKeyFile(JSON.stringify({ private_key: k })), k);
  assert.equal(parseKeyFile(JSON.stringify({ secret_key: k })), k);
  assert.throws(() => parseKeyFile('secp256k1:abc'), /ed25519/);
  assert.throws(() => parseKeyFile('{}'), /ed25519/);
});
