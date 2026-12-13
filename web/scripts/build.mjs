#!/usr/bin/env node
// Assembles a static deploy in web/dist/: the pages, their scripts, the seal bundle and the card WASM, plus
// _headers / _redirects files (Netlify / Cloudflare Pages syntax) carrying the CSP and the /s, /c, /k, /r routes.
// The host must also route /api/attestor/* to the attestor, /api/near/* to the claim relayer (testnet cards),
// /api/lightwalletd/* to a gRPC-web light-wallet server (claiming in the browser), and serve /api/config (README),
// all same origin (connect-src 'self'). /api/keyservice/* is needed only for regtest cards.
// The NEAR GATE and MPK are pinned in js/near-constants.js; js/dev-flag.js must ship `false` (checked below), so no
// /api/config can swap them in a deploy.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CSP } from '../dev-server.mjs';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(WEB, '..');
const OUT = path.join(WEB, 'dist');
const HSTS = 'max-age=63072000';

rmSync(OUT, { recursive: true, force: true });
mkdirSync(path.join(OUT, 'lib/card'), { recursive: true });
mkdirSync(path.join(OUT, 'lib/engine'), { recursive: true });
// favicon.ico: browsers ask for /favicon.ico on every page load; without it each load logs a 404.
for (const f of ['index.html', 'send.html', 'claim.html', 'kept.html', 'request.html', 'favicon.ico']) cpSync(path.join(WEB, f), path.join(OUT, f));
cpSync(path.join(WEB, 'js'), path.join(OUT, 'js'), { recursive: true });
if (!/^export const DEV_SERVER = false;$/m.test(readFileSync(path.join(OUT, 'js/dev-flag.js'), 'utf8'))) {
  rmSync(OUT, { recursive: true, force: true });
  throw new Error('js/dev-flag.js must export DEV_SERVER = false in a static build');
}
cpSync(path.join(WEB, 'css'), path.join(OUT, 'css'), { recursive: true });
cpSync(path.join(ROOT, 'packages/seal/dist/seal.browser.js'), path.join(OUT, 'lib/seal.browser.js'));
for (const f of ['zcard.js', 'zcard_bg.wasm']) cpSync(path.join(ROOT, 'packages/card/pkg', f), path.join(OUT, 'lib/card', f));
for (const f of ['zcard_engine.js', 'zcard_engine_bg.wasm']) cpSync(path.join(ROOT, 'packages/engine/pkg', f), path.join(OUT, 'lib/engine', f));
// QR encoder for the send page's payment request: the `qr` package's encoder (self-contained, no imports), pinned
// exactly in package.json with its hash in package-lock.json, served from our origin like everything else.
const QR = path.join(WEB, 'node_modules/qr/index.js');
if (!existsSync(QR)) {
  rmSync(OUT, { recursive: true, force: true });
  throw new Error('node_modules/qr/index.js is missing: run npm ci in web/ first');
}
cpSync(QR, path.join(OUT, 'lib/qr.js'));
// web/probe (the week-0 phone probe) is dev tooling and is not shipped: on this origin it would be same-origin code
// beside the claim page's localStorage, where pass-on cards' links are kept (G2 review).
// /r/<post id> is the bot's one-tap confirm page (FORMAT-v1 §6.1). The page reads the post id from the signed fragment
// too, so a host that answers the rewrite with a redirect to /request (dropping the path, keeping the #…) still works.
writeFileSync(path.join(OUT, '_redirects'), '/s /send.html 200\n/c /claim.html 200\n/k /kept.html 200\n/r /request.html 200\n/r/* /request.html 200\n');
writeFileSync(
  path.join(OUT, '_headers'),
  `/*\n  Content-Security-Policy: ${CSP}\n  Referrer-Policy: no-referrer\n  X-Content-Type-Options: nosniff\n  Cross-Origin-Opener-Policy: same-origin\n` +
    // HSTS (G2 review): once a browser has seen the site over https it never loads it over plain http again, where
    // anyone on the network path could rewrite the pages. Two years; the edge also answers http with a 301 to https.
    `  Strict-Transport-Security: ${HSTS}\n` +
    // no-transform: a CDN must not rewrite the pages (Cloudflare's analytics auto-injection adds a third-party script).
    `  Cache-Control: no-transform\n` +
    `/lib/card/zcard_bg.wasm\n  Content-Type: application/wasm\n/lib/engine/zcard_engine_bg.wasm\n  Content-Type: application/wasm\n`,
);
console.log(`built ${OUT}`);
