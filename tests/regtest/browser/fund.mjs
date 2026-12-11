#!/usr/bin/env node
// Funding a card from the send page against the regtest chain (run.sh step 8, BACKLOG E2).
//
//   node tests/regtest/browser/fund.mjs --base http://127.0.0.1:<port> --height <tip> [--amount 0.2]
//
// Makes a Send-by-message regtest card on <base>/s, reads its payment request from the QR code the page draws
// (rendered by Chromium, decoded from pixels), and pays exactly what the code says: the regtest harness parses it with
// upstream `zip321` (as a wallet does a scanned code) and funds it, mined into one block. The send page must go
// waiting → seen in a block (1 of 10) → funded (after nine more blocks), and the claim page must open the card with
// face value + fee reserve on the chain. The dev server must report WEB_NETWORK=r and have LIGHTWALLETD_URL set.
// Prints one JSON line per check ({"step","ok","detail"}) and a final {"result": {link, uri}}.
// Needs web/node_modules (npm ci in web/) and Chromium (CHROMIUM_PATH, default /usr/bin/chromium).
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../../../web/package.json'));
const { chromium } = require('@playwright/test');
const { default: decodeQR } = await import(pathToFileURL(path.join(here, '../../../web/node_modules/qr/decode.js')).href);

const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
};
const base = arg('--base');
const height = arg('--height');
const amount = arg('--amount', '0.2');
const report = (step, ok, detail = {}) => console.log(JSON.stringify({ step, ok, detail }));

/** Runs the regtest harness; returns its JSON lines (each check line is passed through). */
function harness(args) {
  const r = spawnSync(path.join(here, '..', 'dock.sh'), ['/target/release/zcard-regtest', ...args], { encoding: 'utf8' });
  const rows = r.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  for (const row of rows) if ('step' in row) console.log(JSON.stringify(row));
  if (r.status !== 0) throw new Error(`harness ${args[0]}: ${r.stdout}${r.stderr}`);
  return rows;
}

/** The send page's QR code as Chromium renders its SVG, decoded from pixels. */
async function scanQr(page) {
  const svg = await page.locator('#fund-qr').evaluate((el) => el.outerHTML);
  const blank = await page.context().newPage(); // the send page's CSP rightly refuses data: images
  const img = await blank.evaluate(async (svg) => {
    const im = new Image();
    im.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await im.decode();
    const c = document.createElement('canvas');
    c.width = c.height = 400;
    c.getContext('2d').drawImage(im, 0, 0, 400, 400);
    return Array.from(c.getContext('2d').getImageData(0, 0, 400, 400).data);
  }, svg);
  await blank.close();
  return decodeQR({ width: 400, height: 400, data: Uint8Array.from(img) });
}

async function main() {
  if (!base || !height) throw new Error('--base and --height are required');
  const origin = new URL(base).origin;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true });
  const problems = [];
  try {
    const context = await browser.newContext();
    const offOrigin = (u) => !u.startsWith(origin + '/') && !u.startsWith('data:') && !u.startsWith('blob:');
    context.on('request', (r) => offOrigin(r.url()) && problems.push(`off-origin request: ${r.url()}`));
    const page = await context.newPage();
    page.on('console', (m) => /Content Security Policy|Refused to/i.test(m.text()) && problems.push(`console: ${m.text()}`));
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));

    await page.goto(`${base}/s`);
    await page.locator('#amount').fill(amount);
    await page.locator('details:has(#network) summary').click();
    await page.locator('#network').selectOption('r');
    await page.locator('#height').fill(String(height));
    await page.locator('#make').click();
    await page.locator('#bearer-result[data-ready="1"]:visible, #form-error:visible').first().waitFor({ timeout: 60_000 });
    if (await page.locator('#form-error').isVisible()) throw new Error(`send form error: ${(await page.locator('#form-error').textContent()).trim()}`);
    const link = await page.locator('#bearer-link').inputValue();
    const address = (await page.locator('#bearer-address').textContent()).trim();
    const fund = (await page.locator('#bearer-result .fund-amount').textContent()).trim();

    const uri = await scanQr(page);
    const shown = await page.locator('#fund-uri').getAttribute('href');
    report('send page QR code decodes to the ZIP 321 request for face value + fee reserve to the card address', uri === shown &&
      uri === `zcash:${address}?amount=${fund}` && /^uregtest1/.test(address), { uri, amount, fund });

    const status = page.locator('#fund-status');
    const waitState = async (st, timeout = 90_000) => {
      await page.locator(`#fund-status[data-state="${st}"]`).waitFor({ timeout }).catch(() => {});
      return { state: await status.getAttribute('data-state'), text: (await status.textContent()).trim() };
    };
    // Nothing paid yet. Regtest blocks keep timestamps near the 2011 genesis time, so the page's stale-tip check
    // (newest block over 15 min old) honestly reads "server behind" here; on testnet and mainnet it reads "waiting".
    await page.locator('#fund-status[data-state="waiting"], #fund-status[data-state="behind"]').waitFor({ timeout: 90_000 }).catch(() => {});
    let s = { state: await status.getAttribute('data-state'), text: (await status.textContent()).trim() };
    report('send page watches the card before payment: nothing seen yet (a real scan of the regtest chain; "behind" because regtest block times are 2011)',
      ['waiting', 'behind'].includes(s.state) && (await page.locator('#fund-request').isVisible()), s);

    // Pay exactly what the QR code says; one block, no more.
    harness(['fund', '--uri', uri, '--then-mine', '0']);
    s = await waitState('seen');
    report('send page: seen in a block, 1 of 10 confirmations, request hidden', s.state === 'seen' &&
      s.text.startsWith(`Seen in a block: ${fund} ZEC on the card, 1 of 10 confirmations`) && !(await page.locator('#fund-request').isVisible()), s);

    harness(['mine', '--blocks', '9']);
    s = await waitState('funded');
    report('send page: funded once the payment has 10 confirmations', s.state === 'funded' &&
      s.text === `Funded: ${fund} ZEC on the card, with the 10 confirmations a claim needs. The recipient can claim it now.`, s);

    // The card opens with what the request asked for, read from the chain by the claim page.
    const claim = await context.newPage();
    claim.on('console', (m) => /Content Security Policy|Refused to/i.test(m.text()) && problems.push(`console: ${m.text()}`));
    claim.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    await claim.goto(`${base}/c#${link.split('#')[1]}`);
    await claim.waitForFunction(() => /on the Zcash network|could not read/.test(document.getElementById('opened-amount')?.textContent || ''),
      null, { timeout: 120_000 }).catch(() => {});
    const row = claim.locator('#opened-amount');
    const text = (await row.textContent()).trim();
    const zats = await row.getAttribute('data-zats');
    const want = String(Math.round(Number(fund) * 1e8));
    report('claim page opens the card funded from the QR code with face value + fee reserve on the chain, all confirmed',
      zats === want && text === `${fund} ZEC on the Zcash network` && (await claim.locator('#amount-warn').isHidden()), { text, zats, want });

    report('no CSP violation, page error or off-origin request during the flow', problems.length === 0, { problems });
    console.log(JSON.stringify({ result: { link, uri } }));
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  report('send page funding flow', false, { error: String(e?.message ?? e) });
  process.exit(1);
});
