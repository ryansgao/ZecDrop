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

/**
 * The send page shows one step at a time once a card is made (main[data-step]: 1 the form, 2 pay, 3 share). Moves to
 * step `n` with the page's own buttons, as a person does.
 */
async function toStep(page, n) {
  const at = await page.locator('main').getAttribute('data-step');
  if (at === String(n)) return undefined;
  if (n === 1 && at === '3') return toStep(page, 2).then(() => toStep(page, 1)); // Back goes one step at a time
  const btn = n === 3 ? '#to-step-3' : n === 1 ? '#to-step-1' : at === '3' ? '#to-step-2' : '#to-step-2b';
  await page.locator(btn).click();
  await expect(page.locator('main')).toHaveAttribute('data-step', String(n));
}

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
  await expect(page.locator('#fund-uri')).toHaveText('Open in a wallet app'); // the request itself is not shown as text
  await page.locator('#copy-amount').click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('0.0501');
  // One secondary on the pay screen (design Z2 recheck): Copy payment request is the first line of step 2's Details.
  await expect(page.locator('#copy-request')).toBeHidden();
  await page.locator('#bearer-result .step-2 details.fold summary').click();
  await expect(page.locator('#bearer-result .step-2 details.fold li').first()).toHaveAttribute('id', 'request-row');
  await page.locator('#copy-request').click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(want);
  // No store Zodl named as the way to pay a testnet card (H1 review 4).
  await expect(page.locator('#fund-after')).not.toContainText('Zodl');
  await expect(page.locator('#bearer-result .fund-ask')).not.toContainText('Zodl');
  expect(qrLoads).toEqual([`${baseURL}/lib/qr.js`]);

  // The e2e dev server has no light-wallet server: the page says it will not report funding, and never scans.
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'off');
  await expect(page.locator('#fund-status')).toHaveText("This page can't watch this network. The claim page shows the amount once it opens.");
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
  await expect(status).toHaveText('0.0501 testnet ZEC is on the card. It can be claimed now.');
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
  await expect(status).toHaveText(/^Testnet can take 10\+ minutes.*\. Don't pay twice\.$/); // H1 fix 9; one line (design Z2 G6)
  await expect(page.locator('#fund-request')).toBeVisible();
  // Back from the wallet app: the page checks at once.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(status).toHaveAttribute('data-state', 'seen');
  await expect(status).toHaveText('0.0501 testnet ZEC arrived. Ready to claim in about 9 blocks (4 min).');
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
  await expect(status).toContainText('0.05 testnet ZEC arrived. Send the missing 0.0001 testnet ZEC to the same address; the code now asks for it.');
  // Paid the 0.05 entered, not the reserve: the card holds the face value, and the line says so (ZIP 2009 fee).
  await expect(status).toContainText("The card already holds the 0.05 testnet ZEC you entered; the rest is the claim's fee reserve. " +
    'Claimed now, the recipient gets 0.04998 testnet ZEC.');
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
  await expect(page.locator('#fund-status')).toHaveText('The money has left this card: claimed or taken back.');
  await expect(page.locator('#fund-check-error')).toBeHidden();
  await expect(page.locator('#fund-request')).toBeHidden();
  expect(problems).toEqual([]);
});

test('a failed check: plain words, the page retries by itself', async ({ page }) => {
  await chainConfig(page, { confirmPollMs: 60_000 });
  await stubScans(page, [{ error: 'server: local_rate_limited' }, scan()]);
  await makeBearer(page);
  await expect(page.locator('#fund-check-error')).toHaveText("This site's connection to the Zcash network is busy right now. Retrying. " +
    'A payment you sent is not affected.');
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
  await toStep(page, 1);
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
  await expect(ask).toHaveText("Includes 0.0001 for the claim's network fee, so they get at least 0.05 testnet ZEC.");
  await expect(page.locator('#bearer-result h1 .fund-amount')).toHaveText('0.0501');
  await expect(page.locator('#bearer-result .step-2 h1')).toHaveText('Pay 0.0501 testnet ZEC', { useInnerText: true });
  await expect(done).toBeHidden();
  await expect(copy).toBeVisible();
  await front();
  await expect(status).toHaveAttribute('data-state', 'short');
  await expect(ask).toBeHidden();
  await expect(done).toHaveText('Send the missing 0.0001 testnet ZEC.');
  await expect(page.locator('#bearer-result .step-2 h1')).toHaveText('Pay 0.0501 testnet ZEC', { useInnerText: true });
  await expect(copy).toBeVisible();
  await front();
  await expect(status).toHaveAttribute('data-state', 'seen');
  await expect(done).toHaveText('Nothing more to send. Waiting for confirmations.');
  await expect(copy).toBeHidden();
  await expect(page.locator('#bearer-result .addr-short')).toBeVisible(); // the address is still shown, for the record
  await expect(page.locator('#bearer-result .addr-k')).toBeVisible(); // and labelled, once its Copy button is gone
  // The heading follows the payment (design Z2 recheck): never "Pay …" once it is paid.
  await expect(page.locator('#bearer-result .step-2 h1')).toHaveText('Payment seen', { useInnerText: true });
  await front();
  await expect(status).toHaveAttribute('data-state', 'funded');
  await expect(done).toHaveText('Nothing more to send.');
  await expect(page.locator('#bearer-result .step-2 h1')).toHaveText('Paid', { useInnerText: true });
  await expect(copy).toBeHidden();
  // A new card starts with the ask again (a regtest card on this testnet site: not watched, so it stays that way).
  await toStep(page, 1);
  await page.locator('details:has(#network) summary').click();
  await page.locator('#network').selectOption('r');
  await page.locator('#make').click();
  await expect(status).toHaveAttribute('data-state', 'off');
  await expect(page.locator('#bearer-result .step-2 h1')).toHaveText('Pay 0.0501 testnet ZEC', { useInnerText: true });
  await expect(page.locator('#bearer-result .addr-k')).toBeHidden();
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
  await expect(page.locator('#result .fund-done')).toHaveText('Nothing more to send. The money has moved out.');
  await expect(page.locator('#result .step-2 h1')).toHaveText('Already claimed', { useInnerText: true });
  await expect(page.locator('#copy-address')).toBeHidden();
});

test('a server on another Zcash network: the watch stops at once and says what to do, instead of retrying forever (F10)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await chainConfig(page); // a 40 ms poll: a watch that kept going would scan many times below
  await stubScans(page, [{ error: 'chain: the server is on `main`, the card is for `test`' }, scan()]);
  await makeBearer(page);
  const status = page.locator('#fund-status');
  await expect(status).toHaveAttribute('data-state', 'stopped');
  await expect(status).toHaveText(/^Our Zcash server is on another network, so this page stopped checking\./);
  // A testnet card: no Zodl build opens it, so no "redeem it in Zodl" (H1-F3).
  await expect(status).toContainText('A payment you sent is not affected; keep the card link and open it later.');
  await expect(status).not.toContainText('Zodl');
  await expect(status).not.toContainText('Retrying');
  await expect(page.locator('#fund-check-error')).toBeHidden();
  await expect(page.locator('#fund-request')).toBeVisible(); // the card still needs paying
  await page.waitForTimeout(300);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(100);
  expect((await page.evaluate(() => window.__engineCalls)).length).toBe(1);
  expect(problems).toEqual([]);
});

test('send page steps (design Z2): Step 1 of 3 is the form; a made card goes to Step 2 (pay), Back and Back to your card move between them, and the skip link becomes "Next: share it" once the money is seen', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await chainConfig(page, { confirmPollMs: 60_000 }); // one scan per visit to the front: each funding state stays on screen
  await stubScans(page, [scan(), scan({ balanceZats: 5_010_000, pendingZats: 5_010_000, notes: 1, blocksToWait: 9 })]);
  const main = page.locator('main');
  const label = page.locator('.steps-row .prog');
  await page.goto('/s');
  await expect(main).toHaveAttribute('data-step', '1');
  await expect(label).toHaveText('Step 1 of 3', { useInnerText: true });
  for (const id of ['#to-step-1', '#to-step-2', '#to-step-2b']) await expect(page.locator(id)).toBeHidden();

  await makeBearer(page);
  await expect(main).toHaveAttribute('data-step', '2');
  await expect(label).toHaveText('Step 2 of 3', { useInnerText: true });
  await expect(page.locator('#form')).toBeHidden();
  await expect(page.locator('#bearer-result .step-2 h1')).toBeVisible();
  await expect(page.locator('#bearer-result .step-2 h1')).toBeFocused();
  await expect(page.locator('#bearer-result .step-3')).toBeHidden();
  await expect(page.locator('#to-step-1')).toBeVisible();
  await expect(page.locator('#to-step-2')).toBeHidden();
  // Nothing paid yet: sharing is a skip, not the next step.
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'waiting');
  await expect(page.locator('#to-step-3')).toHaveText('Skip to sharing ›', { useInnerText: true });

  // Back to the form: the card stays, and a link leads back to it.
  await page.locator('#to-step-1').click();
  await expect(main).toHaveAttribute('data-step', '1');
  await expect(label).toHaveText('Step 1 of 3', { useInnerText: true });
  await expect(page.locator('#form h1')).toBeFocused();
  await expect(page.locator('#to-step-2b')).toHaveText('Back to your card ›');
  await expect(page.locator('#bearer-result .step-2')).toBeHidden();
  await page.locator('#to-step-2b').click();
  await expect(main).toHaveAttribute('data-step', '2');

  // The money is seen: the same link now reads as the next step.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'seen');
  await expect(page.locator('#to-step-3')).toHaveText('Next: share it', { useInnerText: true });
  await page.locator('#to-step-3').click();
  await expect(main).toHaveAttribute('data-step', '3');
  await expect(label).toHaveText('Step 3 of 3', { useInnerText: true });
  await expect(page.locator('#bearer-result .step-3 h1')).toHaveText('Send the link privately');
  await expect(page.locator('#bearer-result .step-3 h1')).toBeFocused();
  await expect(page.locator('#bearer-result .step-2')).toBeHidden();
  await expect(page.locator('#to-step-2')).toBeVisible();
  await expect(page.locator('#to-step-1')).toBeHidden();
  await page.locator('#to-step-2').click();
  await expect(main).toHaveAttribute('data-step', '2');
  await expect(page.locator('#bearer-result .step-2 h1')).toBeVisible();
  expect(problems).toEqual([]);
});
