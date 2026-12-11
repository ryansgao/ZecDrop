// Node tests for the engine's WASM build (pkg/), no chain needed: address checks, error kinds, and the gRPC-web
// transport against a fake CompactTxStreamer that speaks the wire format (protobuf in gRPC-web frames).
// The full scan -> prove -> broadcast path runs against a real Zebra node in tests/regtest/run.sh (step 7).
//   node --test tests/wasm.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import init, { checkAddress, scanCard, txStatus } from '../pkg/zcard_engine.js';
import cardInit, { makeCard } from '../../card/pkg/zcard.js';

const here = path.dirname(fileURLToPath(import.meta.url));
await init({ module_or_path: readFileSync(path.join(here, '../pkg/zcard_engine_bg.wasm')) });
await cardInit({ module_or_path: readFileSync(path.join(here, '../../card/pkg/zcard_bg.wasm')) });

const SECRET = '07'.repeat(32);
const regtestCard = makeCard(SECRET, 'r', 120, '0.5', null);

// ---- protobuf + gRPC-web framing, just enough for the fake server ----
const varint = (n) => {
  const out = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
};
const fieldVarint = (tag, n) => [...varint((tag << 3) | 0), ...varint(n)];
const fieldString = (tag, s) => {
  const b = [...Buffer.from(s, 'utf8')];
  return [...varint((tag << 3) | 2), ...varint(b.length), ...b];
};
const frame = (flag, bytes) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(bytes.length);
  return Buffer.concat([Buffer.from([flag]), len, Buffer.from(bytes)]);
};
const grpcWebReply = (msg, status = 0, message = '') =>
  Buffer.concat([
    ...(msg ? [frame(0x00, msg)] : []),
    frame(0x80, [...Buffer.from(`grpc-status:${status}\r\n${message ? `grpc-message:${message}\r\n` : ''}`)]),
  ]);

/** A fake light-wallet server: `routes` maps method name -> reply bytes (or a function of the request body). */
async function fakeServer(routes) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const method = req.url.split('/').pop();
      calls.push({ method, contentType: req.headers['content-type'] });
      const r = routes[method];
      const body = typeof r === 'function' ? r(Buffer.concat(chunks)) : r;
      res.writeHead(200, { 'content-type': 'application/grpc-web+proto' });
      res.end(body ?? grpcWebReply(null, 12, 'unimplemented'));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, calls, close: () => srv.close() };
}

test('checkAddress: a Unified Address with an Orchard receiver on the right network only', () => {
  assert.doesNotThrow(() => checkAddress('r', regtestCard.address));
  assert.doesNotThrow(() => checkAddress('regtest', regtestCard.address));
  assert.throws(() => checkAddress('t', regtestCard.address), /^Error: recipient: This is a regtest address, but this card is on testnet/);
  assert.throws(() => checkAddress('r', 'tmBsTi2xWTjUdEXnuTceL7fecEQKeWaPDJd'), /recipient: This is a transparent address .* \(uregtest1…\)/);
  assert.throws(() => checkAddress('r', 'hello'), /recipient: This is not a regtest Zcash address/);
  assert.throws(() => checkAddress('x', regtestCard.address), /unknown network/);
});

test('scanCard: a bad link is a link error; an unreachable server is a server error', async () => {
  await assert.rejects(scanCard('https://gift.zodl.com/#v=1&key=zgift1nope&height=1', 'http://127.0.0.1:9', null), /link:/);
  await assert.rejects(scanCard(regtestCard.link, 'http://127.0.0.1:9', null), /server: GetLatestBlock/);
});

test('scanCard over gRPC-web: refuses a server on another chain, and one on a different consensus branch', async () => {
  const progress = [];
  const mainnet = await fakeServer({
    GetLatestBlock: grpcWebReply(fieldVarint(1, 150)),
    GetLightdInfo: grpcWebReply([...fieldString(4, 'main'), ...fieldString(6, '77190ad9')]),
  });
  try {
    await assert.rejects(scanCard(regtestCard.link, mainnet.url, (p) => progress.push(p)), /chain: the server is on `main`, the card is for `regtest`/);
    assert.deepEqual(progress, [{ stage: 'connecting' }]);
    assert.deepEqual(mainnet.calls.map((c) => c.method), ['GetLatestBlock', 'GetLightdInfo']);
    assert.ok(mainnet.calls.every((c) => c.contentType.startsWith('application/grpc-web')));
  } finally {
    mainnet.close();
  }
  // Regtest chain name, but NU6.3's branch id (37a5165b) where the engine expects NU7 (77190ad9).
  const oldBranch = await fakeServer({
    GetLatestBlock: grpcWebReply(fieldVarint(1, 150)),
    GetLightdInfo: grpcWebReply([...fieldString(4, 'test'), ...fieldString(6, '37a5165b')]),
  });
  try {
    await assert.rejects(scanCard(regtestCard.link, oldBranch.url, null), /chain: server consensus branch 37a5165b != ours 77190ad9/);
  } finally {
    oldBranch.close();
  }
});

test('scanCard: a card born after the tip has nothing to scan (no tree-state or block requests)', async () => {
  const srv = await fakeServer({
    GetLatestBlock: grpcWebReply(fieldVarint(1, 100)),
    GetLightdInfo: grpcWebReply([...fieldString(4, 'test'), ...fieldString(6, '77190ad9')]),
  });
  try {
    const w = await scanCard(regtestCard.link, srv.url, null); // birthday 120 > tip 100
    const s = w.summary(10);
    assert.equal(s.tip, 100);
    assert.equal(s.balanceZats, 0);
    assert.equal(s.sweepZats, 0);
    assert.equal(s.passOnFaceZats, null);
    assert.throws(() => w.passOnCard(10), /funds: 0 zats spendable is too little to pass on/);
    assert.throws(() => w.buildSweep(regtestCard.address, 10, null), /funds: /);
    w.free();
    assert.deepEqual(srv.calls.map((c) => c.method), ['GetLatestBlock', 'GetLightdInfo']);
  } finally {
    srv.close();
  }
});

test('txStatus: mined height and confirmations; unknown transactions are unmined', async () => {
  const txid = 'ab'.repeat(31) + 'cd';
  const srv = await fakeServer({
    GetLatestBlock: grpcWebReply(fieldVarint(1, 205)),
    // RawTransaction { data: 1, height: 2 }; the request carries the txid in internal (reversed) byte order.
    GetTransaction: (body) => {
      const hash = body.subarray(body.length - 32).toString('hex');
      return hash === 'cd' + 'ab'.repeat(31) ? grpcWebReply(fieldVarint(2, 200)) : grpcWebReply(null, 5, 'not found');
    },
  });
  try {
    assert.deepEqual(await txStatus(srv.url, txid), { height: 200, tip: 205, confirmations: 6 });
    assert.deepEqual(await txStatus(srv.url, 'ee'.repeat(32)), { height: null, tip: 205, confirmations: 0 });
  } finally {
    srv.close();
  }
});
