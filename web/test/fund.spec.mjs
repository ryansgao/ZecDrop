// Funding a card from the send page (BACKLOG E2): the ZIP 321 payment request and its QR code (face value + fee
// reserve to the card's address), and the funding watch (waiting, seen in a block, enough confirmations, less than
// asked, already claimed). The chain is a scripted stand-in for the claim engine's Web Worker, so each state is exact;
// tests/regtest/run.sh step 8 runs the same page against a real Zebra node.
import decodeQR from 'qr/decode.js';
import { expect, test } from '@playwright/test';

/** Fails the test on any CSP violation, page error, or request that leaves our origin. */
function guard(page, origin) {
  const problems = [];
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('request', (r) => {
    const u = r.url();
    if (!u.startsWith(origin + '/') && !u.startsWith('data:') && !u.startsWith('blob:')) problems.push(`off-origin request: ${u}`);
  });
  return problems;
}

/**
 * Replaces the claim engine's Web Worker with a scripted stand-in: each scan answers the next summary in `scans` (the
 * last repeats; { error } fails that scan). Calls are recorded in window.__engineCalls with the link and minConf.
 */
async function stubScans(page, scans) {
  await page.addInitScript((scans) => {
    window.__engineCalls = [];
    let n = 0;
    window.Worker = class {
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(m) {
        window.__engineCalls.push({ op: m.op, link: m.link, minConf: m.minConf });
        const a = m.op === 'scan' ? scans[Math.min(n++, scans.length - 1)] : { result: true };
        setTimeout(() => this.onmessage?.({ data: { id: m.id, ...(a.error ? { error: a.error } : { result: a.result ?? a }) } }), 5);
      }
      terminate() {}
    };
  }, scans);
}

/** /api/config with a light-wallet server and a fast funding poll. */
async function chainConfig(page, extra = {}) {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true, confirmPollMs: 40, ...extra } });
  });
}

const TIP = 4_700_010;
/** A scan summary (packages/engine Summary) of an empty card; override what the state needs. */
const scan = (o = {}) => ({
  network: 'testnet', birthday: 4_700_000, tip: TIP, balanceZats: 0, spendableZats: 0, pendingZats: 0, notes: 0, spendableNotes: 0,
  unsupportedOrchardZats: 0, spentZats: 0, lastSpentHeight: null, spentBy: [], tipTime: Math.floor(Date.now() / 1000) - 20,
  minConfirmations: 10, blocksToWait: 0, feeZats: 0, sweepZats: 0, passOnFaceZats: null, ...o,
});

/** Makes a Send-by-message card of `amount` on `network`; returns its link and card address. */
async function makeBearer(page, { amount = '0.05', network = null } = {}) {
  await page.goto('/s');
  await page.locator('#amount').fill(amount);
  await expect(page.locator('#height')).not.toHaveValue('');
  if (network) {
    await page.locator('details:has(#network) summary').click();
    await page.locator('#network').selectOption(network);
  }
  await page.locator('#make').click();
  await page.locator('#bearer-result[data-ready="1"]:visible, #form-error:visible').first().waitFor({ timeout: 30_000 });
  if (await page.locator('#form-error').isVisible()) throw new Error(`send form error: ${await page.locator('#form-error').textContent()}`);
  return { link: await page.locator('#bearer-link').inputValue(), address: (await page.locator('#bearer-address').textContent()).trim() };
}

/** The QR code as the page draws it (its SVG markup, rendered by the browser), decoded from pixels in Node. */
async function scanQr(page) {
  const svg = await page.locator('#fund-qr').evaluate((el) => el.outerHTML);
  // Rendered on a blank page (the send page's CSP rightly refuses data: images): same markup, same renderer.
  const blank = await page.context().newPage();
  const img = await blank.evaluate(async (svg) => {
    const im = new Image();
    im.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await im.decode();
    const size = 400;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const ctx = c.getContext('2d');
    ctx.drawImage(im, 0, 0, size, size);
    return { width: size, height: size, data: Array.from(ctx.getImageData(0, 0, size, size).data) };
  }, svg);
  await blank.close();
  return decodeQR({ width: img.width, height: img.height, data: Uint8Array.from(img.data) });
}

test.beforeEach(async ({ context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  // The send page asks before it replaces a card whose link was not copied (H1 fix 11; tested in plain.spec.mjs):
  // these tests make one card after another, so the sender says yes.
  context.on('page', (p) => p.on('dialog', (d) => d.accept().catch(() => {})));
});

test('payment request: the QR code scans to zcash:<card address>?amount=<face value + 0.0001>, copy buttons, tap link; no chain here, so it says it cannot watch', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const qrLoads = [];
  page.on('request', (r) => r.url().endsWith('/lib/qr.js') && qrLoads.push(r.url()));
  const card = await makeBearer(page);
  expect(card.address).toMatch(/^utest1[0-9a-z]+$/);
  const want = `zcash:${card.address}?amount=0.0501`;

  await expect(page.locator('#bearer-result #fund-pay')).toBeVisible();
  await expect(page.locator('#fund-qr-box')).toBeVisible();
  expect(await scanQr(page)).toBe(want);
  await expect(page.locator('#fund-request-amount')).toHaveText('0.0501');
  await expect(page.locator('#fund-uri')).toHaveAttribute('href', want);
  await expect(page.locator('#fund-uri')).toHaveText(want);
  await page.locator('#copy-amount').click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('0.0501');
  await page.locator('#copy-request').click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(want);
  await expect(page.locator('#bearer-result')).toContainText('if yours does not, scan the code or copy instead'); // no store Zodl named on testnet (H1 review 4)
  expect(qrLoads).toEqual([`${baseURL}/lib/qr.js`]);

  // The e2e dev server has no light-wallet server: the page says it will not report funding, and never scans.
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'off');
  await expect(page.locator('#fund-status')).toHaveText(/^This page cannot watch this network, so it will not say when the card is funded\./);
  expect(problems).toEqual([]);
});

test('funding watch: waiting, then seen in a block (1 of 10), then enough confirmations; the request goes once the money is there and the watch stops', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await chainConfig(page);
  await stubScans(page, [
    scan(), scan(),
    scan({ balanceZats: 5_010_000, pendingZats: 5_010_000, notes: 1, blocksToWait: 9 }),
    scan({ balanceZats: 5_010_000, spendableZats: 5_010_000, notes: 1, spendableNotes: 1 }),
  ]);
  const card = await makeBearer(page);
  const status = page.locator('#fund-status');
  await expect(status).toHaveAttribute('data-state', /waiting|seen|funded/);
  await expect(status).toHaveAttribute('data-state', 'funded');
  await expect(status).toHaveText('Funded: 0.0501 ZEC on the card, with the 10 confirmations a claim needs. The recipient can claim it now.');
  await expect(page.locator('#fund-request')).toBeHidden(); // nobody pays it twice
  const calls = await page.evaluate(() => window.__engineCalls);
  // Every scan read this card (its own link, never sent anywhere else) with the claim's 10 confirmations.
  expect(calls.length).toBe(4);
  for (const c of calls) expect(c).toEqual({ op: 'scan', link: card.link, minConf: 10 });
  await page.waitForTimeout(300); // eight poll periods: a stopped watch makes no further scans
  expect((await page.evaluate(() => window.__engineCalls)).length).toBe(4);
  expect(problems).toEqual([]);
});

test('funding watch states shown one by one: waiting text, then seen in a block with the request hidden', async ({ page }) => {
  await chainConfig(page, { confirmPollMs: 60_000 }); // one scan per visit to the front: each state stays on screen
  await stubScans(page, [scan(), scan({ balanceZats: 5_010_000, pendingZats: 5_010_000, notes: 1, blocksToWait: 9 })]);
  await makeBearer(page);
  const status = page.locator('#fund-status');
  await expect(status).toHaveAttribute('data-state', 'waiting');
  await expect(status).toHaveText(/^Waiting for the payment\. Usually a few minutes; on the test network it can take 10 minutes or more\. This page updates by itself\. If you already paid, do not pay again\./); // H1 fix 9
  await expect(page.locator('#fund-request')).toBeVisible();
  // Back from the wallet app: the page checks at once.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(status).toHaveAttribute('data-state', 'seen');
  await expect(status).toHaveText('Seen in a block: 0.0501 ZEC on the card, 1 of 10 confirmations: it can be claimed in about 9 blocks (4 min). This page keeps checking.');
  await expect(page.locator('#fund-request')).toBeHidden();
});

test('less than asked: says what arrived, and the QR code now asks for the missing amount; topped up, it is funded', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await chainConfig(page, { confirmPollMs: 60_000 });
  await stubScans(page, [
    scan({ balanceZats: 5_000_000, spendableZats: 5_000_000, notes: 1, spendableNotes: 1, sweepZats: 4_998_000, feeZats: 2_000 }),
    scan({ balanceZats: 5_010_000, spendableZats: 5_010_000, notes: 2, spendableNotes: 2 }),
  ]);
  const card = await makeBearer(page);
  const status = page.locator('#fund-status');
  await expect(status).toHaveAttribute('data-state', 'short');
  await expect(status).toContainText('Less than asked: 0.05 ZEC arrived (with the 10 confirmations a claim needs), 0.0001 ZEC short of the 0.0501 ZEC asked.');
  // Paid the 0.05 entered, not the reserve: the card holds the face value, and the line says so (ZIP 2009 fee).
  await expect(status).toContainText('The card holds the 0.05 ZEC you entered, but not all of the fee reserve that pays for the claim. ' +
    'Claimed now, the recipient gets 0.04998 ZEC.');
  await expect(status).not.toContainText('less than you entered');
  await expect(page.locator('#fund-request-amount')).toHaveText('0.0001');
  await expect(page.locator('#fund-uri')).toHaveAttribute('href', `zcash:${card.address}?amount=0.0001`);
  await expect(page.locator('#fund-qr-box')).toBeVisible();
  expect(await scanQr(page)).toBe(`zcash:${card.address}?amount=0.0001`);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(status).toHaveAttribute('data-state', 'funded');
  expect(problems).toEqual([]);
});

test('Post to @handle: the same request and watch under the sealed result; a failed check is said in words and retried; already claimed ends the watch', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await chainConfig(page);
  await stubScans(page, [
    { error: 'server: GetBlockRange: the Zcash network server is not answering' },
    scan({ spentZats: 5_010_000, lastSpentHeight: TIP - 1, spentBy: [{ txid: 'ff'.repeat(32), height: TIP - 1 }] }),
  ]);
  await page.goto('/s#to=1234&a=0.05');
  await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
  await page.locator('#make').click();
  await page.locator('#result[data-ready="1"]:visible, #form-error:visible').first().waitFor({ timeout: 30_000 });
  const address = (await page.locator('#address').textContent()).trim();
  await expect(page.locator('#result #fund-pay')).toBeVisible();
  expect(await scanQr(page)).toBe(`zcash:${address}?amount=0.0501`);
  // The failed check is shown until the next check answers; then the watch ends on the claimed card.
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'claimed');
  await expect(page.locator('#fund-status')).toHaveText(/^This card was funded and its money has already moved out: it was claimed, or taken back\./);
  await expect(page.locator('#fund-check-error')).toBeHidden();
  await expect(page.locator('#fund-request')).toBeHidden();
  expect(problems).toEqual([]);
});

test('a failed check: plain words, the page retries by itself', async ({ page }) => {
  await chainConfig(page, { confirmPollMs: 60_000 });
  await stubScans(page, [{ error: 'server: local_rate_limited' }, scan()]);
  await makeBearer(page);
  await expect(page.locator('#fund-check-error')).toHaveText("Could not check the Zcash network just now: this site's connection to it is busy. " +
    'This page tries again by itself; a payment already sent is not affected.');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'waiting');
  await expect(page.locator('#fund-check-error')).toBeHidden();
});

test('a card on a network the site does not serve is not watched; a new card replaces the old watch', async ({ page }) => {
  await chainConfig(page);
  await stubScans(page, [scan()]);
  const first = await makeBearer(page);
  await expect.poll(() => page.evaluate(() => window.__engineCalls.length)).toBeGreaterThan(1);
  // A regtest card on this testnet site: nothing to watch it with.
  await page.locator('details:has(#network) summary').click();
  await page.locator('#network').selectOption('r');
  await page.locator('#make').click();
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'off');
  await expect(page.locator('#fund-uri')).toHaveAttribute('href', /^zcash:uregtest1[0-9a-z]+\?amount=0\.0501$/);
  const n = await page.evaluate(() => window.__engineCalls.length);
  await page.waitForTimeout(300);
  const calls = await page.evaluate(() => window.__engineCalls);
  expect(calls.length).toBe(n); // the first card's watch stopped with it
  expect(calls.every((c) => c.link === first.link)).toBe(true);
});

test('the "Fund it" step says what is true: the ask, then the missing amount, then nothing more to send; Copy card address only while it asks (F10)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await chainConfig(page, { confirmPollMs: 60_000 }); // one scan per visit to the front
  await stubScans(page, [
    scan(),
    scan({ balanceZats: 5_000_000, spendableZats: 5_000_000, notes: 1, spendableNotes: 1 }),
    scan({ balanceZats: 5_010_000, pendingZats: 10_000, spendableZats: 5_000_000, notes: 2, spendableNotes: 1, blocksToWait: 9 }),
    scan({ balanceZats: 5_010_000, spendableZats: 5_010_000, notes: 2, spendableNotes: 2 }),
  ]);
  await makeBearer(page);
  const status = page.locator('#fund-status');
  const ask = page.locator('#bearer-result .fund-ask');
  const done = page.locator('#bearer-result .fund-done');
  const copy = page.locator('#copy-bearer-address');
  const front = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(status).toHaveAttribute('data-state', 'waiting');
  await expect(ask).toBeVisible();
  await expect(ask).toHaveText(/^Send 0\.0501 ZEC \(the amount plus a 0\.0001 ZEC fee reserve\)/);
  await expect(done).toBeHidden();
  await expect(copy).toBeVisible();
  await front();
  await expect(status).toHaveAttribute('data-state', 'short');
  await expect(ask).toBeHidden();
  await expect(done).toHaveText(/^Send the missing 0\.0001 ZEC to the card's address: the code and the request below now ask for it\./);
  await expect(copy).toBeVisible();
  await front();
  await expect(status).toHaveAttribute('data-state', 'seen');
  await expect(done).toHaveText('The payment is in a block: nothing more to send. This page says below when it has the confirmations a claim needs.');
  await expect(copy).toBeHidden();
  await expect(page.locator('#bearer-address')).toBeVisible(); // still shown, for the record
  await front();
  await expect(status).toHaveAttribute('data-state', 'funded');
  await expect(done).toHaveText('The card is funded: nothing more to send.');
  await expect(copy).toBeHidden();
  // A new card starts with the ask again (a regtest card on this testnet site: not watched, so it stays that way).
  await page.locator('details:has(#network) summary').click();
  await page.locator('#network').selectOption('r');
  await page.locator('#make').click();
  await expect(status).toHaveAttribute('data-state', 'off');
  await expect(ask).toBeVisible();
  await expect(done).toBeHidden();
  await expect(copy).toBeVisible();
  expect(problems).toEqual([]);
});

test('a card already claimed under the sealed result: nothing more to send, no Copy card address (F10)', async ({ page }) => {
  await chainConfig(page);
  await stubScans(page, [scan({ spentZats: 5_010_000, lastSpentHeight: TIP - 1, spentBy: [{ txid: 'ff'.repeat(32), height: TIP - 1 }] })]);
  await page.goto('/s#to=1234&a=0.05');
  await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
  await page.locator('#make').click();
  await page.locator('#result[data-ready="1"]:visible, #form-error:visible').first().waitFor({ timeout: 30_000 });
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'claimed');
  await expect(page.locator('#result .fund-ask')).toBeHidden();
  await expect(page.locator('#result .fund-done')).toHaveText("Nothing more to send: this card's money has already moved out.");
  await expect(page.locator('#copy-address')).toBeHidden();
});

test('a server on another Zcash network: the watch stops at once and says what to do, instead of retrying forever (F10)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await chainConfig(page); // a 40 ms poll: a watch that kept going would scan many times below
  await stubScans(page, [{ error: 'chain: the server is on `main`, the card is for `test`' }, scan()]);
  await makeBearer(page);
  const status = page.locator('#fund-status');
  await expect(status).toHaveAttribute('data-state', 'stopped');
  await expect(status).toHaveText(/^Could not check the Zcash network: the server this site uses is on a different Zcash network, so this page stopped checking for the payment\./);
  // A testnet card: no Zodl build opens it, so no "redeem it in Zodl" (H1-F3).
  await expect(status).toContainText('A payment already sent is not affected: your wallet shows when it is confirmed. The claim page uses the same server, so keep the card link and open it there later.');
  await expect(status).not.toContainText('tries again');
  await expect(page.locator('#fund-check-error')).toBeHidden();
  await expect(page.locator('#fund-request')).toBeVisible(); // the card still needs paying
  await page.waitForTimeout(300);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(100);
  expect((await page.evaluate(() => window.__engineCalls)).length).toBe(1);
  expect(problems).toEqual([]);
});
