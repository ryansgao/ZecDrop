#!/usr/bin/env node
// Assembles a static deploy in web/dist/: the pages, their scripts, the seal bundle and the card WASM, plus
// _headers / _redirects files (Netlify / Cloudflare Pages syntax) carrying the CSP and the /s, /c routes.
// The host must also route /api/attestor/* and /api/keyservice/* to the services, and /api/lightwalletd/* to a gRPC-web
// light-wallet server (claiming in the browser), all same origin (connect-src 'self').
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CSP } from '../dev-server.mjs';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(WEB, '..');
const OUT = path.join(WEB, 'dist');

rmSync(OUT, { recursive: true, force: true });
mkdirSync(path.join(OUT, 'lib/card'), { recursive: true });
mkdirSync(path.join(OUT, 'lib/engine'), { recursive: true });
for (const f of ['index.html', 'send.html', 'claim.html']) cpSync(path.join(WEB, f), path.join(OUT, f));
cpSync(path.join(WEB, 'js'), path.join(OUT, 'js'), { recursive: true });
cpSync(path.join(WEB, 'css'), path.join(OUT, 'css'), { recursive: true });
cpSync(path.join(ROOT, 'packages/seal/dist/seal.browser.js'), path.join(OUT, 'lib/seal.browser.js'));
for (const f of ['zcard.js', 'zcard_bg.wasm']) cpSync(path.join(ROOT, 'packages/card/pkg', f), path.join(OUT, 'lib/card', f));
for (const f of ['zcard_engine.js', 'zcard_engine_bg.wasm']) cpSync(path.join(ROOT, 'packages/engine/pkg', f), path.join(OUT, 'lib/engine', f));
cpSync(path.join(WEB, 'probe'), path.join(OUT, 'probe'), { recursive: true });
writeFileSync(path.join(OUT, '_redirects'), '/s /send.html 200\n/c /claim.html 200\n');
writeFileSync(
  path.join(OUT, '_headers'),
  `/*\n  Content-Security-Policy: ${CSP}\n  Referrer-Policy: no-referrer\n  X-Content-Type-Options: nosniff\n  Cross-Origin-Opener-Policy: same-origin\n` +
    `/lib/card/zcard_bg.wasm\n  Content-Type: application/wasm\n/lib/engine/zcard_engine_bg.wasm\n  Content-Type: application/wasm\n`,
);
console.log(`built ${OUT}`);
