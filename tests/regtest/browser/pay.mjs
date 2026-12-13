#!/usr/bin/env node
// Headless Chromium runs the engine's partial spend (buildPayment) in a page of this site against the regtest chain
// (run.sh step 9). There is no page button for it yet (the bot's confirm page is a separate build), so the script loads
// the same modules the pages load (/lib/engine, /lib/card) into the claim page and calls them there: scan over the
// same-origin gRPC-web route, mint the recipient and change cards (both links exist before any proof), quote, prove,
// broadcast. Fails on any CSP violation, page error or request that leaves the page's origin.
//
//   node tests/regtest/browser/pay.mjs --base http://127.0.0.1:<port> --face <ZEC>   < card link(s), one per line
//
// Prints one JSON line per check ({"step","ok","detail"}) and a final {"result": {recipientLink, changeLink, txid, …}}.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../../../web/package.json'));
const { chromium } = require('@playwright/test');

const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
};
const base = arg('--base');
const face = arg('--face');
const report = (step, ok, detail = {}) => console.log(JSON.stringify({ step, ok, detail }));

async function stdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main() {
  if (!base || !face) throw new Error('--base and --face are required');
  const links = (await stdin()).split('\n').map((l) => l.trim()).filter(Boolean);
  const origin = new URL(base).origin;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true });
  const problems = [];
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('console', (m) => {
      if (/Content Security Policy|Refused to/i.test(m.text())) problems.push(`console: ${m.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    const offOrigin = (u) => !u.startsWith(origin + '/') && !u.startsWith('data:') && !u.startsWith('blob:');
    context.on('request', (r) => offOrigin(r.url()) && problems.push(`off-origin request: ${r.url()}`));
    let sends = 0;
    context.on('request', (r) => r.url().endsWith('/SendTransaction') && sends++);

    await page.goto(`${base}/c`);
    const csp = (await page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content)) || null;
    const t0 = Date.now();
    const r = await page.evaluate(
      async ({ links, face }) => {
        const engine = await import('/lib/engine/zcard_engine.js');
        await engine.default({ module_or_path: '/lib/engine/zcard_engine_bg.wasm' });
        const card = await import('/lib/card/zcard.js');
        await card.default({ module_or_path: '/lib/card/zcard_bg.wasm' });
        const endpoint = `${location.origin}/api/lightwalletd`;
        const stages = [];
        const w = links.length === 1 ? await engine.scanCard(links[0], endpoint, null) : await engine.scanCards(links, endpoint, null);
        try {
          const summaries = links.length === 1 ? [w.summary(10)] : w.summaries(10);
          const { network, tip } = summaries[0];
          const recipient = card.newCard(network, tip, face, null);
          const change = w.changeCard();
          const before = { recipientLink: recipient.link, changeLink: change.link, provedYet: stages.length > 0 };
          const outputs = [{ address: recipient.address, zats: recipient.amountZats + recipient.feeReserveZats }];
          const quote = w.quotePayment(outputs, true, 10);
          const t = performance.now();
          const p = w.buildPayment(outputs, change.address, 10, (s) => stages.push(s.stage));
          const provedMs = Math.round(performance.now() - t);
          await engine.broadcast(endpoint, p.rawHex);
          const { rawHex, ...payment } = p;
          return { summaries, before, quote, payment, stages, provedMs };
        } finally {
          w.free();
        }
      },
      { links, face },
    );
    report('browser: both new card links exist before any proof (recipient with the face value, change with none)',
      !r.before.provedYet && /^https:\/\/gift\.zodl\.com\/#v=1&key=zgiftregtest1[a-z0-9]+&height=[0-9]+&amount=[0-9.]+$/.test(r.before.recipientLink) &&
        /^https:\/\/gift\.zodl\.com\/#v=1&key=zgiftregtest1[a-z0-9]+&height=[0-9]+$/.test(r.before.changeLink),
      { height: r.summaries[0].tip });
    report(`browser: ${links.length} card(s) scanned, payment quoted, proved (WASM, page CSP) and broadcast`,
      r.quote.ok && /^[0-9a-f]{64}$/.test(r.payment.txid) && r.payment.feeZats === r.quote.feeZats && r.payment.spends === r.quote.spends &&
        r.payment.change.zats === r.quote.changeZats && sends === 1 && r.stages.join() === 'proving,proved',
      { quote: r.quote, payment: r.payment, provedMs: r.provedMs, seconds: Math.round((Date.now() - t0) / 1000), csp });
    report('browser: no CSP violation, page error or off-origin request during the payment', problems.length === 0, { problems });
    console.log(JSON.stringify({ result: { recipientLink: r.before.recipientLink, changeLink: r.before.changeLink, txid: r.payment.txid,
      changeZats: r.payment.change.zats, outputZats: r.payment.outputs[0].zats } }));
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  report('browser payment flow', false, { error: String(e?.message ?? e), problems: [] });
  process.exit(1);
});
