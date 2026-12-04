// The browser bundle: (1) imports and round-trips in Node, (2) has no Node built-ins or external URLs,
// (3) runs in real headless Chromium under a strict CSP (script-src 'self'), if a Chromium is available.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, normalize, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundlePath = join(root, 'dist/seal.browser.js');

test('bundle exists, is self-contained', () => {
  assert.ok(existsSync(bundlePath), 'run `npm run build` first');
  const src = readFileSync(bundlePath, 'utf8');
  assert.doesNotMatch(src, /\brequire\(/);
  assert.doesNotMatch(src, /from\s*["']node:/);
  assert.doesNotMatch(src, /^\s*import\s.*from\s*["'](?!\.)/m, 'no bare or URL imports left in the bundle');
  assert.doesNotMatch(src, /https?:\/\/(cdn|unpkg|esm\.sh|jsdelivr)/);
});

test('bundle round-trips in Node', async () => {
  const S = await import(bundlePath);
  const mk = S.mockMasterKey();
  const secret = new Uint8Array(32).fill(7);
  const env = S.sealCard(secret, '42', 'r', mk.mpkHex);
  assert.deepEqual(S.openEnvelope(env.b64, S.mockExtract(mk.msk, S.envelopeIdentity(env.b64, '42', 'r')), '42', 'r'), secret);
});

const chromium = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find(existsSync);

test('bundle runs in headless Chromium under CSP script-src self', { skip: chromium ? false : 'no Chromium on this machine' }, async () => {
  const { chromium: pw } = await import('playwright-core');
  const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript' };
  const server = createServer((req, res) => {
    const p = normalize(join(root, decodeURIComponent(new URL(req.url!, 'http://x').pathname)));
    if (!p.startsWith(root) || !existsSync(p)) return void res.writeHead(404).end();
    res.writeHead(200, {
      'content-type': types[extname(p)] ?? 'application/octet-stream',
      'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'none'",
    });
    res.end(readFileSync(p));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const browser = await pw.launch({ executablePath: chromium, headless: true });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.goto(`http://127.0.0.1:${port}/test/browser/index.html`);
    await page.waitForFunction(() => document.getElementById('out')!.textContent !== 'running', null, { timeout: 30_000 });
    const result = await page.textContent('#out');
    assert.equal(result, 'PASS', `${result}\n${errors.join('\n')}`);
  } finally {
    await browser.close();
    server.close();
  }
});
