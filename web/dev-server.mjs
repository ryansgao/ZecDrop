#!/usr/bin/env node
// Dev server for the send (/s) and claim (/c) pages. DEV ONLY: it mocks X lookups and the chain tip, and can run the
// `zcard` CLI for pages whose WASM failed to load (which sends the card key to this server).
//
//   node web/dev-server.mjs                     start services/dev.mjs (mock attestor, key service, relayer) and serve web/
//   node web/dev-server.mjs --no-services       proxy to already-running services (ATTESTOR_URL, KEYSERVICE_URL,
//                                               RELAYER_URL)
//
// Env: WEB_PORT (8790; 0 = free port), WEB_HOST (127.0.0.1), ATTESTOR_URL / KEYSERVICE_URL / RELAYER_URL / BOT_SIM_URL (with --no-services),
// ZCARD_TIP_HEIGHT (mocked birthday height, default 3900000), ZCARD_CLI (default packages/card/target/release/zcard),
// LIGHTWALLETD_URL (a gRPC-web CompactTxStreamer, http or https, e.g. Envoy in front of Zebra, or a deployed site's
// /api/lightwalletd; unset = claiming in the browser is off),
// CONFIRM_POLL_MS (how often the claim page polls for confirmations and the send page for funding, default 5000),
// WEB_NETWORK (the network /api/config reports, t; r when LIGHTWALLETD_URL is a regtest node, so the send page watches
// regtest cards being funded).
// Routes: /s -> send.html, /c -> claim.html, /k -> kept.html, /r and /r/<post id> -> request.html (the one-tap confirm
// page; the static host's _redirects does the same), /favicon.ico, /js /css -> web/, /lib/seal.browser.js -> packages/seal/dist,
// /lib/card/* -> packages/card/pkg, /lib/engine/* -> packages/engine/pkg, /lib/qr.js -> the pinned `qr` package's
// encoder (node_modules/qr/index.js), /api/attestor/*, /api/keyservice/* and
// /api/near/* (the claim relayer) -> the services, /d/* (short links) -> the attestor, /api/lightwalletd/* -> LIGHTWALLETD_URL (streamed), /api/config,
// /api/dev/* (with services/dev.mjs's bot stand-in: POST /api/dev/bot/sign -> its /sign, so tests make signed /r links).
// NEAR overrides (dev only): when the relayer is the MOCK backend, its GET /config carries its dev gate and MPK; this
// server puts them in /api/config as `devNear: { t: { gate, mpk, attestors } }` and answers /js/dev-flag.js with
// `DEV_SERVER = true`, the only way the pages accept them (js/dev-flag.js ships `false`; a static deploy cannot flip it).
// The bot stand-in's request key reaches /api/config as `devBotKeys: { t: [<hex>] }` the same way (js/bot-constants.js
// pins the real one; the /r page takes devBotKeys only when DEV_SERVER is true).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(WEB, '..');
const env = process.env;
const HOST = env.WEB_HOST || '127.0.0.1';
const PORT = Number(env.WEB_PORT ?? 8790);
const CLI = env.ZCARD_CLI || path.join(ROOT, 'packages/card/target/release/zcard');
const TIP = Number(env.ZCARD_TIP_HEIGHT || 3_900_000);
const LIGHTWALLETD = (env.LIGHTWALLETD_URL || '').replace(/\/+$/, '');

// Same policy as the pages' <meta> tag, plus what only a header can carry. 'wasm-unsafe-eval' lets the card module's
// WASM compile; it does not allow eval() of JavaScript or any script from another origin.
export const CSP = [
  "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self'", "img-src 'self'",
  "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');
const SECURITY_HEADERS = {
  'content-security-policy': CSP,
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cross-origin-opener-policy': 'same-origin',
  'cache-control': 'no-store',
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.ico': 'image/x-icon' };

const STATIC = new Map([
  ['/', path.join(WEB, 'index.html')],
  ['/s', path.join(WEB, 'send.html')],
  ['/c', path.join(WEB, 'claim.html')],
  ['/k', path.join(WEB, 'kept.html')],
  ['/r', path.join(WEB, 'request.html')],
  ['/request', path.join(WEB, 'request.html')], // where the static host's asset server lands /r/<id> (it drops .html)
  ['/favicon.ico', path.join(WEB, 'favicon.ico')],
  ['/lib/seal.browser.js', path.join(ROOT, 'packages/seal/dist/seal.browser.js')],
  ['/lib/card/zcard.js', path.join(ROOT, 'packages/card/pkg/zcard.js')],
  ['/lib/card/zcard_bg.wasm', path.join(ROOT, 'packages/card/pkg/zcard_bg.wasm')],
  ['/lib/engine/zcard_engine.js', path.join(ROOT, 'packages/engine/pkg/zcard_engine.js')],
  ['/lib/engine/zcard_engine_bg.wasm', path.join(ROOT, 'packages/engine/pkg/zcard_engine_bg.wasm')],
  ['/lib/qr.js', path.join(WEB, 'node_modules/qr/index.js')],
]);

/** Mocked X user lookup. A real deployment calls X's users lookup (one API read) from a server. */
const MOCK_USERS = [
  { id: '1234', handle: 'alice', name: 'Alice', created_at: '2019-03-02T00:00:00Z', followers: 1200 },
  { id: '5678', handle: 'bob', name: 'Bob', created_at: '2015-07-11T00:00:00Z', followers: 310 },
  { id: '9999', handle: 'mallory', name: 'Mallory', created_at: new Date(Date.now() - 5 * 86400e3).toISOString(), followers: 3 },
];

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), { 'content-type': 'application/json' });

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function runCli(args, stdin) {
  return new Promise((resolve) => {
    const p = spawn(CLI, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', (e) => resolve({ error: `zcard CLI: ${e.message}` }));
    p.on('close', () => {
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve({ error: 'zcard CLI gave no JSON' });
      }
    });
    p.stdin.end(stdin ?? '');
  });
}

/** POST /api/dev/card: the dev-only CLI fallback. Arguments are validated; secrets go over stdin, never argv. */
async function devCard(body) {
  const net = ['m', 't', 'r'].includes(body.network) ? body.network : null;
  const h = Number.isSafeInteger(body.height) && body.height >= 0 ? String(body.height) : null;
  const amt = body.amount == null ? [] : /^(0|[1-9][0-9]{0,7})(\.[0-9]{1,8})?$/.test(body.amount) ? ['--amount', body.amount] : null;
  if (body.op === 'parse') return typeof body.link === 'string' ? runCli(['parse', '-'], body.link) : { error: 'bad link' };
  if (!net || !h || !amt) return { error: 'bad network, height or amount' };
  if (body.op === 'new') return runCli(['new', '--network', net, '--height', h, ...amt]);
  if (body.op === 'link') {
    if (!/^[0-9a-f]{64}$/.test(body.secretHex || '')) return { error: 'bad secret' };
    return runCli(['link', '--secret', '-', '--network', net, '--height', h, ...amt], body.secretHex);
  }
  return { error: 'unknown op' };
}

async function proxy(req, res, base, rest) {
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
  // Cookies pass both ways: the attestor binds the OAuth state to the browser with a cookie scoped to the callback path,
  // and keeps its sign-in session in another. Origin and Sec-Fetch-Site pass up: the session routes answer only the
  // pages' own origin (production forwards them too: the Pages Worker copies the request, Envoy keeps headers).
  const fwd = {};
  for (const h of ['content-type', 'cookie', 'origin', 'sec-fetch-site']) if (req.headers[h]) fwd[h] = req.headers[h];
  const r = await fetch(base + rest, { method: req.method, headers: fwd, body, redirect: 'manual' });
  const headers = { 'content-type': r.headers.get('content-type') || 'application/octet-stream' };
  const loc = r.headers.get('location');
  if (loc) headers.location = loc;
  // The short-link pages (/d/<id>) carry their own, stricter CSP: no script at all.
  const csp = r.headers.get('content-security-policy');
  if (csp) headers['content-security-policy'] = csp;
  const cookies = r.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  send(res, r.status, Buffer.from(await r.arrayBuffer()), headers);
}

/**
 * /api/lightwalletd/* -> the gRPC-web server, streamed both ways (GetBlockRange is a server stream). gRPC-web needs
 * its own headers (content-type, x-grpc-web, grpc-timeout) passed up and grpc-status / grpc-message passed down.
 */
function proxyLightwalletd(req, res, base, rest) {
  const target = new URL(base + rest);
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (/^(content-type|content-length|accept|x-grpc-web|x-user-agent|grpc-timeout|te)$/.test(k)) headers[k] = v;
  }
  const up = (target.protocol === 'https:' ? https : http).request(target, { method: req.method, headers }, (r) => {
    const out = { ...SECURITY_HEADERS };
    for (const [k, v] of Object.entries(r.headers)) {
      if (/^(content-type|grpc-status|grpc-message|grpc-encoding|content-length)$/.test(k)) out[k] = v;
    }
    res.writeHead(r.statusCode, out);
    r.pipe(res);
  });
  up.on('error', () => {
    if (!res.headersSent) json(res, 502, { error: 'lightwalletd_unavailable' });
    else res.destroy();
  });
  req.pipe(up);
}

/** The dev-only flag module: lets the pages take the dev relayer's GATE/MPK from /api/config (see js/dev-flag.js). */
export const DEV_FLAG_JS = 'export const DEV_SERVER = true; // served by web/dev-server.mjs only\n';

/**
 * The `devNear` override for /api/config from the relayer's GET /config: only a mock relayer reports an `mpk`; a real
 * (near) relayer gets none, so the pages keep the pinned constants. The mock gate's attestor key (the mock attestor's)
 * comes along, so sender proofs made in dev can show as checked against the dev gate.
 */
export async function devNearFrom(relayerUrl) {
  if (!relayerUrl) return null;
  const c = await (await fetch(`${relayerUrl}/config`)).json();
  if (!(c.mpk && c.gate && c.network)) return null;
  const attestors = /^[0-9a-f]{64}$/.test(c.attestor_public_key || '') ? [c.attestor_public_key] : [];
  return { [c.network]: { gate: c.gate, mpk: c.mpk, attestors } };
}

/** The bot stand-in's public key as `devBotKeys` for /api/config (services/dev.mjs GET <bot>/pubkey), or null. */
export async function devBotKeysFrom(botUrl) {
  if (!botUrl) return null;
  const { pubkey } = await (await fetch(`${botUrl}/pubkey`)).json();
  return /^[0-9a-f]{64}$/.test(pubkey || '') ? { t: [pubkey], r: [pubkey] } : null;
}

export function createDevServer({
  attestorUrl, keyserviceUrl, relayerUrl = null, devNear = null, mode = 'mock', network = env.WEB_NETWORK || 't', lightwalletdUrl = LIGHTWALLETD,
  botUrl = null, devBotKeys = null,
}) {
  const config = {
    mode, network, devCardCli: existsSync(CLI), devResolver: true, devTip: true,
    lightwalletd: !!lightwalletdUrl, confirmPollMs: Number(env.CONFIRM_POLL_MS || 5000),
    ...(devNear ? { devNear } : {}),
    ...(devBotKeys ? { devBotKeys } : {}),
  };
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      if (p.startsWith('/api/attestor/')) return await proxy(req, res, attestorUrl, p.slice('/api/attestor'.length) + url.search);
      // Short links (BACKLOG A3/A4): the attestor serves /d/<id> itself, as the production edge forwards it.
      if (p.startsWith('/d/')) return await proxy(req, res, attestorUrl, p + url.search);
      if (p.startsWith('/api/keyservice/')) return await proxy(req, res, keyserviceUrl, p.slice('/api/keyservice'.length) + url.search);
      if (p.startsWith('/api/near/') && relayerUrl) return await proxy(req, res, relayerUrl, p.slice('/api/near'.length) + url.search);
      if (p.startsWith('/api/lightwalletd/') && lightwalletdUrl) return proxyLightwalletd(req, res, lightwalletdUrl, p.slice('/api/lightwalletd'.length));
      if (p === '/api/config') return json(res, 200, config);
      if (p === '/api/dev/tip') return json(res, 200, { height: TIP, source: 'mocked placeholder, not read from a node' });
      if (p === '/api/dev/x-user') {
        const id = url.searchParams.get('id');
        const handle = url.searchParams.get('handle')?.toLowerCase();
        const u = MOCK_USERS.find((x) => x.id === id || x.handle === handle);
        if (u) return json(res, 200, { ...u, mocked: true });
        if (id && /^[1-9][0-9]{0,19}$/.test(id)) return json(res, 200, { id, handle: null, mocked: true });
        return json(res, 404, { error: 'not_found' });
      }
      if (p === '/api/dev/bot/sign' && req.method === 'POST' && botUrl) return await proxy(req, res, botUrl, '/sign');
      if (p === '/api/dev/card' && req.method === 'POST') {
        const out = await devCard(JSON.parse((await readBody(req)).toString('utf8') || '{}'));
        return json(res, out.error ? 400 : 200, out);
      }
      if (p.startsWith('/api/')) return json(res, 404, { error: 'not_found' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '');

      if (p === '/js/dev-flag.js') return send(res, 200, DEV_FLAG_JS, { 'content-type': TYPES['.js'] });
      let file = STATIC.get(p) ?? STATIC.get(p.replace(/\.html$/, '')) ?? (/^\/r\/[^/]*$/.test(p) ? STATIC.get('/r') : undefined);
      if (!file && /^\/(js|css)\/[A-Za-z0-9._-]+$/.test(p)) file = path.join(WEB, p);
      if (!file || !existsSync(file)) return send(res, 404, 'not found', { 'content-type': 'text/plain' });
      return send(res, 200, await readFile(file), { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    } catch (e) {
      return json(res, e.status || 502, { error: e.status ? e.message : 'upstream_unavailable' });
    }
  });
}

/** Starts services/dev.mjs as a child and reads the three service URLs from its output. */
function startServices() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'services/dev.mjs')], {
      env: { ...env, ATTESTOR_PORT: env.ATTESTOR_PORT ?? '0', KEYSERVICE_PORT: env.KEYSERVICE_PORT ?? '0', RELAYER_PORT: env.RELAYER_PORT ?? '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let buf = '';
    const urls = {};
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const m = /^(attestor|keyservice|relayer|bot)\s.*?(http:\/\/[^\s]+)/.exec(line);
        if (m) urls[m[1]] = m[2];
        else if (line.startsWith('{')) process.stdout.write(line + '\n'); // service request logs
        if (urls.attestor && urls.keyservice && urls.relayer && urls.bot && !urls.done) {
          urls.done = true;
          resolve({ child, attestorUrl: urls.attestor, keyserviceUrl: urls.keyservice, relayerUrl: urls.relayer, botUrl: urls.bot });
        }
      }
    });
    child.on('exit', (code) => reject(new Error(`services/dev.mjs exited (${code})`)));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let child = null;
  let attestorUrl = env.ATTESTOR_URL;
  let keyserviceUrl = env.KEYSERVICE_URL;
  let relayerUrl = env.RELAYER_URL || null;
  let botUrl = env.BOT_SIM_URL || null;
  if (!process.argv.includes('--no-services')) ({ child, attestorUrl, keyserviceUrl, relayerUrl, botUrl } = await startServices());
  if (!attestorUrl || !keyserviceUrl) throw new Error('set ATTESTOR_URL and KEYSERVICE_URL (and RELAYER_URL for testnet claims) with --no-services');
  const devNear = await devNearFrom(relayerUrl);
  const devBotKeys = await devBotKeysFrom(botUrl);
  const srv = createDevServer({ attestorUrl, keyserviceUrl, relayerUrl, devNear, botUrl, devBotKeys });
  srv.listen(PORT, HOST, () => {
    const base = `http://${HOST}:${srv.address().port}`;
    console.log(`web dev server  ${base}   send ${base}/s   claim ${base}/c#…`);
    console.log(`  services: attestor ${attestorUrl}  keyservice ${keyserviceUrl}  relayer ${relayerUrl || 'not set (RELAYER_URL)'}`);
    console.log(`  testnet cards seal to: ${devNear?.t ? `the dev relayer's mock key network (gate ${devNear.t.gate})` : 'the pinned NEAR testnet gate'}`);
    console.log(`  bot stand-in (signs /r requests with the published dev key): ${botUrl || 'not set (BOT_SIM_URL)'}`);
    console.log(`  card CLI fallback: ${existsSync(CLI) ? CLI : 'not built'}`);
    console.log(`  light-wallet server (gRPC-web): ${LIGHTWALLETD || 'not set (LIGHTWALLETD_URL): claiming in the browser is off'}`);
  });
  const stop = () => {
    child?.kill();
    srv.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('exit', () => child?.kill());
}
