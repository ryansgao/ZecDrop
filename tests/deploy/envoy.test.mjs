// deploy/envoy.yaml, run in the Envoy image the server runs (G2 review), against local stand-ins for its upstreams:
//   - a light-wallet request reaches the third-party server with only what gRPC needs: no cookie (the X sign-in
//     session), no client address in any header, nothing from the edge (cf-*, sec-*, origin, referer, user agent);
//   - the attestor and relayer routes still get the visitor's address in x-forwarded-for (and only that one);
//   - a block stream ends at the route's max_stream_duration however long it trickles, and grpc-timeout cannot lift it;
//   - block streams have their own circuit breaker: when it is full, unary calls (tip, tree state, send) still work;
//   - the per-visitor buckets count an IPv6 /64 as one visitor, and a client cannot pick its own key;
//   - every route to the light-wallet server runs lwd_allow (read from Envoy's own config dump, so a route added later
//     without it fails here), and HSTS is on Envoy's own answers and on proxied ones.
// The config is used as committed, with five mechanical changes for a local run: the listener port, the upstream
// addresses (127.0.0.1), no TLS to the stand-in light-wallet server (h2c), an admin listener on loopback (for the
// config dump), and, for the stream checks only, the stream time (120 s -> 2 s) and the stream breaker (1,000 -> 2).
//   node --test tests/deploy/*.test.mjs        (needs Docker and the envoyproxy/envoy image named in deploy/compose.yml)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IMAGE = /image: (envoyproxy\/envoy:[^\s]+)/.exec(readFileSync(path.join(repo, 'deploy/compose.yml'), 'utf8'))[1];
const haveImage = spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' }).status === 0;

const VISITOR = '203.0.113.9';
const SESSION = 'c2Vzc2lvbi1zZWNyZXQ.bWFj'; // stands in for a __Host-zecdrop_session value
const STATE = 'b2F1dGgtc3RhdGU';
/** What a browser behind the edge sends on a same-origin request with the X sign-in session set. */
const visitorHeaders = {
  cookie: `__Host-zecdrop_session=${SESSION}; __Host-zcard_oauth_state=${STATE}`,
  'cf-connecting-ip': VISITOR,
  'x-forwarded-for': `${VISITOR}, 198.51.100.77`,
  'true-client-ip': VISITOR,
  'x-real-ip': VISITOR,
  'cf-connecting-ipv6': '2001:db8::9',
  'cf-ray': '8f00000000000000-SJC',
  'cf-ipcountry': 'US',
  'cf-visitor': '{"scheme":"https"}',
  'cdn-loop': 'cloudflare',
  'x-forwarded-proto': 'https',
  origin: 'https://zecdrop.example',
  referer: 'https://zecdrop.example/c',
  'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)',
  'accept-language': 'en-US',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  authorization: 'Bearer should-not-pass',
};
const GRPC_WEB = { 'content-type': 'application/grpc-web+proto', accept: 'application/grpc-web+proto', 'x-grpc-web': '1', 'x-user-agent': 'grpc-web-rust/0.1' };
const ALLOWED = (k) => k.startsWith(':') || ['content-type', 'te', 'x-grpc-web', 'x-user-agent'].includes(k) || k.startsWith('grpc-');
const EMPTY_FRAME = Buffer.from([0, 0, 0, 0, 0]); // one gRPC message of zero bytes

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

/** The light-wallet stand-in (h2c gRPC): records every request; GetBlockRange trickles a frame every 200 ms until closed. */
function lightwalletd() {
  const seen = [];
  const open = new Set();
  const srv = http2.createServer();
  srv.on('stream', (stream, headers) => {
    const rec = { path: headers[':path'], headers: { ...headers }, closedAt: null };
    seen.push(rec);
    stream.on('close', () => (rec.closedAt = Date.now()));
    stream.on('error', () => {});
    if (headers[':path'].endsWith('/GetBlockRange')) {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
      open.add(stream);
      const timer = setInterval(() => stream.write(EMPTY_FRAME), 200);
      stream.on('close', () => {
        clearInterval(timer);
        open.delete(stream);
      });
      return;
    }
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
    stream.end(EMPTY_FRAME);
  });
  return { srv, seen, open };
}

/** A plain HTTP stand-in for the attestor or the relayer: records every request's headers. */
function service() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ path: req.url, headers: { ...req.headers } });
    if (req.url.startsWith('/d/')) {
      // As the attestor answers a short link (services/attestor/src/drops.js): HTML with no-transform.
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store, no-transform' });
      res.end('<!doctype html><title>ZecDrop</title>');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  return { srv, seen };
}

/** The committed config, changed only as the header comment says. */
function localConfig(text, { port, admin, lwd, attestor, relayer, streamSeconds, streamBreaker }) {
  const must = (re, to) => {
    assert.match(text, re, `deploy/envoy.yaml no longer has ${re}`);
    text = text.replace(re, to);
  };
  must(/port_value: 8080\b/, `port_value: ${port}`);
  must(/\{ address: testnet\.zec\.rocks, port_value: 443 \}/g, `{ address: 127.0.0.1, port_value: ${lwd} }`);
  must(/\n      transport_socket:\n(?: {8,}.*\n)+/g, '\n');
  must(/\{ address: attestor, port_value: 8787 \}/, `{ address: 127.0.0.1, port_value: ${attestor} }`);
  must(/\{ address: relayer, port_value: 8789 \}/, `{ address: 127.0.0.1, port_value: ${relayer} }`);
  if (streamSeconds) text = text.replace(/max_stream_duration: \{ max_stream_duration: 120s \}/, `max_stream_duration: { max_stream_duration: ${streamSeconds}s }`);
  if (streamBreaker) must(/max_requests: 1000\b/, `max_requests: ${streamBreaker}`);
  return `admin:\n  address:\n    socket_address: { address: 127.0.0.1, port_value: ${admin} }\n${text}`;
}

const ctx = {};

before(async () => {
  if (!haveImage) return;
  ctx.lwd = lightwalletd();
  ctx.att = service();
  ctx.rel = service();
  const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const [lwd, attestor, relayer, port, admin] = [await listen(ctx.lwd.srv), await listen(ctx.att.srv), await listen(ctx.rel.srv), await freePort(), await freePort()];
  ctx.dir = mkdtempSync(path.join(os.tmpdir(), 'envoy-front-'));
  chmodSync(ctx.dir, 0o755);
  const cfg = localConfig(readFileSync(path.join(repo, 'deploy/envoy.yaml'), 'utf8'), { port, admin, lwd, attestor, relayer, streamSeconds: 2, streamBreaker: 2 });
  writeFileSync(path.join(ctx.dir, 'envoy.yaml'), cfg, { mode: 0o644 });
  copyFileSync(path.join(repo, 'deploy/config.json'), path.join(ctx.dir, 'config.json'));
  chmodSync(path.join(ctx.dir, 'config.json'), 0o644);
  ctx.name = `zecdrop-envoy-test-${process.pid}`;
  // As deploy/compose.yml runs it: the image's envoy binary as its envoy user (101). Host network, so the stand-ins on
  // 127.0.0.1 are reachable; a dynamic base id, so another Envoy on the same host does not stop it.
  execFileSync('docker', ['run', '-d', '--name', ctx.name, '--network', 'host', '--user', '101:101', '--entrypoint', 'envoy',
    '-v', `${ctx.dir}:/etc/envoy:ro`, IMAGE, '-c', '/etc/envoy/envoy.yaml', '--log-level', 'warn', '--use-dynamic-base-id'], { stdio: 'ignore' });
  ctx.base = `http://127.0.0.1:${port}`;
  ctx.admin = `http://127.0.0.1:${admin}`;
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${ctx.base}/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (i > 100) {
      const logs = spawnSync('docker', ['logs', ctx.name], { encoding: 'utf8' }).stderr;
      throw new Error(`Envoy did not start:\n${logs.split('\n').filter((l) => /\]\[(critical|error)\]/.test(l)).join('\n') || logs.slice(-2000)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
});

after(() => {
  if (!ctx.name) return;
  spawnSync('docker', ['rm', '-f', ctx.name], { stdio: 'ignore' });
  for (const s of ctx.lwd.open) s.close();
  ctx.lwd.srv.close();
  ctx.att.srv.close();
  ctx.rel.srv.close();
  rmSync(ctx.dir, { recursive: true, force: true });
});

const lwdCall = (method, extra = {}, signal) =>
  fetch(`${ctx.base}/api/lightwalletd/cash.z.wallet.sdk.rpc.CompactTxStreamer/${method}`, {
    method: 'POST', headers: { ...visitorHeaders, ...GRPC_WEB, ...extra }, body: EMPTY_FRAME, signal,
  });

/** Reads a streamed body until it ends or fails; resolves with how it ended and when. */
async function drain(res) {
  const reader = res.body.getReader();
  try {
    for (;;) if ((await reader.read()).done) return { how: 'ended', at: Date.now() };
  } catch {
    return { how: 'failed', at: Date.now() };
  }
}

test('light-wallet requests reach the third-party server with no cookie, no client address and nothing from the edge', { skip: !haveImage && `no ${IMAGE} image` }, async () => {
  const methods = ['GetLightdInfo', 'GetLatestBlock', 'GetTreeState', 'GetTransaction', 'SendTransaction'];
  for (const m of methods) {
    const res = await lwdCall(m);
    assert.equal(res.status, 200, m);
    assert.equal(res.headers.get('grpc-status') ?? '0', '0', m);
    await res.arrayBuffer();
  }
  const ac = new AbortController();
  const stream = await lwdCall('GetBlockRange', {}, ac.signal);
  assert.equal(stream.status, 200);
  ac.abort();
  const reached = ctx.lwd.seen.filter((r) => r.path.startsWith('/cash.z.wallet.sdk.rpc.CompactTxStreamer/'));
  assert.deepEqual(reached.map((r) => r.path.split('/').pop()), [...methods, 'GetBlockRange'], 'every call reached the stand-in, path rewritten');
  for (const r of reached) {
    const keys = Object.keys(r.headers);
    assert.deepEqual(keys.filter((k) => !ALLOWED(k)), [], `${r.path}: only gRPC headers go upstream`);
    const all = JSON.stringify(r.headers);
    for (const secret of [SESSION, STATE, VISITOR, '198.51.100.77', '2001:db8::9', 'zecdrop.example', 'iPhone', 'should-not-pass']) {
      assert.ok(!all.includes(secret), `${r.path}: ${secret} reached the light-wallet server`);
    }
    assert.equal(r.headers[':authority'], 'testnet.zec.rocks');
    assert.match(r.headers['content-type'], /^application\/grpc/);
  }
});

test('the attestor and relayer routes get the visitor\'s address in x-forwarded-for, and only that one; their cookies still arrive', { skip: !haveImage && `no ${IMAGE} image` }, async () => {
  for (const [p, seen] of [['/api/attestor/health', ctx.att.seen], ['/d/AAAAAAAAAAAAAAAA', ctx.att.seen], ['/api/near/health', ctx.rel.seen]]) {
    const res = await fetch(`${ctx.base}${p}`, { headers: visitorHeaders });
    assert.equal(res.status, 200, p);
    const r = seen.at(-1);
    assert.equal(r.headers['x-forwarded-for'], VISITOR, `${p}: the client's own x-forwarded-for is replaced`);
    assert.match(r.headers.cookie, /__Host-zecdrop_session=/, `${p}: the session cookie the attestor needs`);
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=63072000', `${p}: HSTS on a proxied answer`);
  }
  for (const p of ['/health', '/api/config', '/nothing-here']) {
    const res = await fetch(`${ctx.base}${p}`);
    await res.arrayBuffer();
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=63072000', `${p}: HSTS on Envoy's own answer`);
  }
});

test('no-transform reaches the edge on every answer, /d HTML included: without it Cloudflare injects its analytics script (H1 fix 15)', { skip: !haveImage && `no ${IMAGE} image` }, async () => {
  for (const p of ['/d/AAAAAAAAAAAAAAAA', '/api/attestor/health', '/api/near/health', '/health', '/api/config', '/nothing-here']) {
    const res = await fetch(`${ctx.base}${p}`, { headers: { accept: 'text/html' } });
    await res.arrayBuffer();
    assert.equal(res.headers.get('cache-control'), 'no-store, no-transform', `${p}: cache-control at the edge`);
  }
});

test('every route to the light-wallet server runs lwd_allow and a per-visitor bucket keyed on x-client-key', { skip: !haveImage && `no ${IMAGE} image` }, async () => {
  const dump = await (await fetch(`${ctx.admin}/config_dump?resource=static_route_configs`)).json();
  const routes = dump.configs.flatMap((c) => c.route_config.virtual_hosts.flatMap((v) => v.routes));
  const lwd = routes.filter((r) => r.route?.cluster?.startsWith('lightwalletd'));
  assert.ok(lwd.length >= 6, `${lwd.length} light-wallet routes`);
  for (const r of lwd) {
    const where = JSON.stringify(r.match);
    assert.equal(r.typed_per_filter_config?.['envoy.filters.http.lua']?.name, 'lwd_allow', `${where}: no lwd_allow`);
    const rl = r.typed_per_filter_config?.['envoy.filters.http.local_ratelimit'];
    assert.deepEqual(rl?.rate_limits?.[0]?.actions, [{ request_headers: { header_name: 'x-client-key', descriptor_key: 'client' } }], `${where}: per-visitor key`);
  }
});

test('the per-visitor bucket counts an IPv6 /64 as one visitor; a client-sent x-client-key is replaced', { skip: !haveImage && `no ${IMAGE} image` }, async () => {
  // GetLightdInfo's per-visitor bucket: 120 a minute. One host rotating through 121 addresses of its /64, each request
  // also naming its own x-client-key, gets 120; another /64, and an IPv4 visitor, still get theirs.
  const status = async (ip, extra = {}) => {
    const res = await lwdCall('GetLightdInfo', { 'cf-connecting-ip': ip, ...extra });
    await res.arrayBuffer();
    return res.status;
  };
  const codes = [];
  for (let i = 0; i < 120; i++) codes.push(await status(`2001:db8:77:1:${i.toString(16)}::${(i + 1).toString(16)}`, { 'x-client-key': `spoof-${i}` }));
  assert.deepEqual([...new Set(codes)], [200]);
  assert.equal(await status('2001:DB8:77:1:ffff:ffff:ffff:ffff', { 'x-client-key': 'fresh' }), 429, 'the 121st from that /64');
  assert.equal(await status('2001:db8:77:1:abcd::1.2.3.4'), 429, 'also written with an IPv4 tail');
  assert.equal(await status('2001:db8:77:2::1'), 200, 'another /64');
  assert.equal(await status('198.51.100.40'), 200, 'an IPv4 visitor');
});

test('a block stream ends at the route\'s time limit however long it trickles, and grpc-timeout cannot lift it', { skip: !haveImage && `no ${IMAGE} image` }, async () => {
  const t0 = Date.now();
  const res = await lwdCall('GetBlockRange', { 'grpc-timeout': '1000S' }, AbortSignal.timeout(10_000));
  assert.equal(res.status, 200);
  const end = await drain(res);
  // 2 s in this run (120 s as committed); a stream with no limit would trickle on until the 10 s abort.
  assert.ok(end.at - t0 < 6_000, `stream ran ${end.at - t0} ms`);
  const upstream = ctx.lwd.seen.filter((r) => r.path.endsWith('/GetBlockRange')).at(-1);
  for (let i = 0; i < 20 && !upstream.closedAt; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(upstream.closedAt && upstream.closedAt - t0 < 6_000, 'the upstream stream was closed too');
});

test('block streams have their own breaker: when it is full, a further stream is refused at once and unary calls still work', { skip: !haveImage && `no ${IMAGE} image` }, async () => {
  const held = await Promise.all([1, 2].map(() => lwdCall('GetBlockRange', {}, AbortSignal.timeout(10_000))));
  const draining = held.map((r) => drain(r));
  for (let i = 0; i < 20 && ctx.lwd.open.size < 2; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(ctx.lwd.open.size, 2, 'two streams held open');
  const third = await lwdCall('GetBlockRange', {}, AbortSignal.timeout(10_000));
  const refused = third.status === 503 || third.headers.get('grpc-status') === '14';
  await third.arrayBuffer().catch(() => {});
  assert.ok(refused, `third stream: HTTP ${third.status}, grpc-status ${third.headers.get('grpc-status')}`);
  for (const m of ['GetLatestBlock', 'GetTreeState', 'SendTransaction']) {
    const res = await lwdCall(m);
    assert.equal(res.status, 200, m);
    assert.equal(res.headers.get('grpc-status') ?? '0', '0', `${m} while the stream breaker is full`);
    await res.arrayBuffer();
  }
  await Promise.all(draining);
});
