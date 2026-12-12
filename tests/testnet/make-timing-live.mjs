#!/usr/bin/env node
// Measurement, not a check: how long each step of "Make card" on /s takes on a deployed site, at phone size with the
// network and CPU slowed (Chrome DevTools Protocol), so the send page's time limits (web/js/send.js, web/js/common.js)
// can be set well above the slowest legitimate time. Read-only for money: makes cards to a made-up X id and never funds
// them (each Post-mode run spends one of the site's short links).
//
//   node tests/testnet/make-timing-live.mjs --base https://zecdrop.ships.sh [--runs 3] [--profiles none,slow4g,3g,slow3g]
//
// Prints one JSON line per run: ms from the tap to the result, and each request the tap caused (start, duration).
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../../web/package.json'));
const { chromium } = require('@playwright/test');

const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
};
const base = arg('--base');
const runs = Number(arg('--runs', '3'));
const to = arg('--to', '18446744073709551009'); // made up: keeps these cards apart from the checks' in the logs
// Lighthouse's "slow 4G" (150 ms, 1.6 Mbit/s down, 750 kbit/s up, CPU x4) and DevTools' "3G" (562.5 ms, 1.6 / 0.75).
const PROFILES = {
  none: null,
  slow4g: { latency: 150, down: 1_600_000, up: 750_000, cpu: 4 },
  '3g': { latency: 562.5, down: 1_600_000, up: 750_000, cpu: 4 },
  // DevTools' "Slow 3G" (2 s, 400 kbit/s both ways): far below what a phone sending money usually has, the outer bound.
  slow3g: { latency: 2000, down: 400_000, up: 400_000, cpu: 4 },
};
const profiles = arg('--profiles', 'none,slow4g,3g').split(',');

async function measure(browser, profile, mode) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  });
  const page = await context.newPage();
  const p = PROFILES[profile];
  if (p) {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: p.latency, downloadThroughput: p.down / 8, uploadThroughput: p.up / 8,
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: p.cpu });
  }
  const reqs = new Map();
  let tap = null;
  page.on('request', (r) => reqs.set(r, { path: new URL(r.url()).pathname, method: r.method(), at: Date.now() }));
  const done = (r, failed) => {
    const e = reqs.get(r);
    if (e) Object.assign(e, { ms: Date.now() - e.at, ...(failed ? { failed: r.failure()?.errorText } : {}) });
  };
  page.on('requestfinished', (r) => done(r, false));
  page.on('requestfailed', (r) => done(r, true));

  const t0 = Date.now();
  await page.goto(mode === 'x' ? `${base}/s#to=${to}&a=0.001` : `${base}/s#a=0.001`, { timeout: 120_000 });
  if (mode === 'bearer') await page.locator('#amount').fill('0.001');
  const loaded = Date.now() - t0;
  const tip = await page.waitForFunction(() => /From the latest block/.test(document.getElementById('height-note')?.textContent || ''), null, { timeout: 30_000 })
    .then(() => Date.now() - t0, () => null);
  if (await page.locator('#to-confirm-row').isVisible()) await page.locator('#to-confirm').check();
  tap = Date.now();
  await page.locator('#make').click();
  const out = mode === 'x' ? '#result' : '#bearer-result';
  const res = await page.locator(`${out}[data-ready="1"], #form-error:visible`).first().waitFor({ timeout: 180_000 }).then(() => Date.now() - tap, () => null);
  const error = (await page.locator('#form-error').isVisible()) ? await page.locator('#form-error').textContent() : null;
  const after = [...reqs.values()].filter((e) => e.at >= tap).map((e) => ({ ...e, at: e.at - tap }));
  const before = [...reqs.values()].filter((e) => e.at < tap && /\/api\/|\/lib\//.test(e.path)).map((e) => ({ ...e, at: e.at - t0 }));
  await context.close();
  return { profile, mode, page_load_ms: loaded, tip_in_field_ms: tip, tap_to_result_ms: res, error, during_make: after, before_tap: before };
}

async function main() {
  if (!base) throw new Error('--base is required');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true });
  try {
    for (const profile of profiles) {
      for (let i = 0; i < runs; i++) {
        for (const mode of ['x', 'bearer']) console.log(JSON.stringify({ run: i, ...(await measure(browser, profile, mode)) }));
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
