// The confirm page /r (one-tap requests: FORMAT-v1 §6.1, design docs/research/bot-design-2026-12.md 1.1, 2.2, 3) on the
// mock stack: the dev bot stand-in signs the request (POST /api/dev/bot/sign, the published dev key), the attestor keeps
// the request's status and the price, the dev relayer releases kept-card keys. The chain is a scripted stand-in for the
// engine's Web Worker (as fund.spec.mjs), so every balance state is exact; what it records is what would be proved and
// broadcast.
import { expect as expect5s, test } from '@playwright/test';

// Opening the balance takes up to five key releases: longer than the usual 5 s on a busy machine.
const expect = expect5s.configure({ timeout: 20_000 });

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

const TIP = 4_700_010;
/** A scan summary (packages/engine Summary): an empty card unless overridden. */
const scan = (o = {}) => ({
  network: 'testnet', birthday: 4_700_000, tip: TIP, balanceZats: 0, spendableZats: 0, pendingZats: 0, notes: 0, spendableNotes: 0,
  unsupportedOrchardZats: 0, spentZats: 0, lastSpentHeight: null, spentBy: [], tipTime: Math.floor(Date.now() / 1000) - 20,
  minConfirmations: 10, blocksToWait: 0, feeZats: 0, sweepZats: 0, passOnFaceZats: null, ...o,
});
const funded = (zats) => scan({ balanceZats: zats, spendableZats: zats, notes: 1, spendableNotes: 1 });

/**
 * Replaces the engine's Web Worker with a stand-in. A card link with an amount is the recipient's card (`card`: list of
 * summaries, the last repeats; window.__card can be replaced mid-test); one without is a kept card (`kept`, in the order
 * of the scans; or `each`: what each card holds, in the order they are first scanned, the others empty). `quote`
 * answers the fee by withChange; `pay` sends progress (proving, broadcasting with `txid`) and answers. Calls go to
 * window.__engineCalls.
 */
async function stubEngine(page, { kept = [scan()], each = null, card = [scan()], fees = { change: 3000, noChange: 2000 }, txid = 'ab'.repeat(32), payError = null, broadcastError = null } = {}) {
  await page.addInitScript(({ kept, each, empty, card, fees, txid, payError, broadcastError }) => {
    window.__engineCalls = [];
    window.__card = card;
    const n = { kept: 0, card: 0 };
    const seen = [];
    const holds = (link) => {
      if (!seen.includes(link)) seen.push(link);
      return each ? each[seen.indexOf(link)] ?? empty : kept.at(-1);
    };
    window.Worker = class {
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(m) {
        window.__engineCalls.push({ op: m.op, link: m.link, links: m.links, outputs: m.outputs, change: m.change, withChange: m.withChange, txid: m.txid, minConf: m.minConf });
        const send = (data) => setTimeout(() => this.onmessage?.({ data: { id: m.id, ...data } }), 5);
        if (m.op === 'scan' && m.links) return send({ result: m.links.map(holds) });
        if (m.op === 'scan' && each && !/[#&]amount=/.test(m.link)) return send({ result: holds(m.link) });
        if (m.op === 'scan') {
          const which = /[#&]amount=/.test(m.link) ? 'card' : 'kept';
          const list = which === 'kept' ? kept : window.__card;
          if (which === 'card' && list !== card) (card = list, n.card = 0);
          return send({ result: list[Math.min(n[which]++, list.length - 1)] });
        }
        if (m.op === 'quote') return send({ result: { feeZats: m.withChange ? fees.change : fees.noChange, ok: false } });
        if (m.op === 'pay') {
          send({ progress: { stage: 'proving' } });
          // The first pay in this tab fails (remembered across a reload).
          if (payError && !sessionStorage.getItem('test-pay-failed')) return sessionStorage.setItem('test-pay-failed', '1'), send({ error: payError });
          send({ progress: { stage: 'broadcasting', txid, targetHeight: 4_700_011, expiryHeight: 4_700_051, feeZats: m.change ? fees.change : fees.noChange } });
          // The first broadcast in this tab answers with this error (refused, busy, or its answer lost).
          if (broadcastError && !sessionStorage.getItem('test-broadcast-failed')) return sessionStorage.setItem('test-broadcast-failed', '1'), send({ error: broadcastError });
          send({ progress: { stage: 'broadcast', txid } });
          return send({ result: { txid, feeZats: m.change ? fees.change : fees.noChange } });
        }
        // The page's own payment: not in a block until the test says so (window.__mined), as the scans it pairs with.
        if (m.op === 'status') return send({ result: window.__mined ? { height: 4_700_011, tip: 4_700_020, confirmations: 10 } : { height: null, tip: 4_700_010, confirmations: 0 } });
        return send({ result: true });
      }
      terminate() {}
    };
  }, { kept, each, empty: scan(), card, fees, txid, payError, broadcastError });
}

/** /api/config with a light-wallet server, fast polls and a short quote hold. */
async function chainConfig(page, extra = {}) {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true, confirmPollMs: 40, ...extra } });
  });
}

/** A request signed by the dev bot stand-in: a fresh post id each time (the attestor marks each once). */
async function signed(request, o = {}) {
  const p = String(1_800_000_000_000_000_000n + BigInt(Math.floor(Math.random() * 1e12)));
  const r = await request.post('/api/dev/bot/sign', { data: { p, from: '1234', to: '5678', h: 'bob', a: '10', u: 'usd', ...o } });
  expect(r.ok()).toBe(true);
  return { p, ...(await r.json()) };
}

/** How many of the account's kept cards the site lists as empty (every device sees these). */
const emptyCount = (page) => page.evaluate(async () => (await (await fetch('/api/attestor/keeps/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).keeps.filter((e) => e.empty).length);

/** Mock X sign-in on the /r page (a full 30-day session, with the handle). */
async function signInHere(page, xId = '1234', handle = 'alice') {
  await page.locator('#signin-btn').click();
  await page.locator('#mock-id').fill(xId);
  await page.locator('#mock-handle').fill(handle);
  await page.locator('#mock-go').click();
}

/** A kept card for the signed-in account, made by /k's "Add to my ZecDrop balance" (the top-up), in this context. */
async function topUp(context, baseURL, xId = '1234') {
  const k = await context.newPage();
  const problems = guard(k, baseURL);
  await chainConfig(k);
  await stubEngine(k, { kept: [scan(), funded(5_000_000)] });
  await k.goto('/k');
  await k.locator('#session:visible, #signin:visible').first().waitFor();
  if (await k.locator('#signin').isVisible()) {
    // Mock sign-in with the handle (the /k box takes only the id): the sender's handle goes on the card as "from".
    await k.evaluate(async (xId) => {
      const r = await fetch('/api/attestor/session/mock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x_access_token: `mock:${xId}`, handle: 'alice', full: true }) });
      if (!r.ok) throw new Error(`mock sign-in ${r.status}`);
    }, xId);
    await k.reload();
  }
  await k.locator('#topup-btn').click();
  await expect(k.locator('#topup')).toBeVisible({ timeout: 30_000 });
  await expect(k.locator('#topup-addr')).toHaveText(/^utest1/);
  await expect(k.locator('#fund-qr-box')).toBeVisible();
  await expect(k.locator('#fund-status')).toHaveAttribute('data-state', 'funded');
  await expect(k.locator('#fund-status')).toHaveText('0.05 testnet ZEC is in your balance.');
  await expect(k.locator('#list li')).not.toHaveCount(0);
  const address = await k.locator('#topup-addr').getAttribute('title');
  expect(problems).toEqual([]);
  await k.close();
  return address;
}

test.beforeEach(async ({ context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
});

test('an unsigned, forged, other-network or expired request goes to the send page by a tap, where the recipient needs the tick', async ({ page, baseURL, request }) => {
  const problems = guard(page, baseURL);
  const r = await signed(request);
  const unsigned = r.fragment.slice(0, r.fragment.indexOf('&sig='));
  const forged = r.fragment.replace('to=5678', 'to=6666');
  for (const frag of [unsigned, forged, r.fragment.replace('n=t', 'n=r'), '']) {
    await page.goto(`/r/${r.p}#${frag}`);
    await expect(page.locator('main')).toHaveAttribute('data-face', 'fallback');
    await expect(page.locator('#title')).toHaveText('Check this on the send page');
    await expect(page.locator('#confirm')).toBeHidden();
  }
  // A path id that is not the signed one: not this request.
  await page.goto(`/r/999#${r.fragment}`);
  await expect(page.locator('main')).toHaveAttribute('data-face', 'fallback');
  // Expired (the attestor's clock): the same way out, said as such.
  const old = await signed(request, { e: Math.floor(Date.now() / 1000) - 60 });
  await page.goto(old.path);
  await expect(page.locator('#title')).toHaveText('This request ran out');
  await expect(page.locator('#go-link')).toHaveAttribute('href', '/s#to=5678&from=1234'); // USD does not go over: /s takes ZEC
  // The jump is the person's tap; the send page then asks "Yes, this is who I mean".
  await page.goto(`/r/${r.p}#${forged}`);
  await page.locator('#go-link').click();
  await expect(page).toHaveURL(/\/s(end)?#to=6666&from=1234$/);
  await expect(page.locator('#to-confirm-row')).toBeVisible();
  expect(problems).toEqual([]);
});

test('/r and /request serve the confirm page; a ZEC request falls back with its amount', async ({ page, baseURL, request }) => {
  const problems = guard(page, baseURL);
  const r = await signed(request, { a: '0.05', u: 'zec' });
  const unsigned = r.fragment.slice(0, r.fragment.indexOf('&sig='));
  await page.goto(`/request#${unsigned}`);
  await expect(page.locator('#go-link')).toHaveAttribute('href', '/s#to=5678&a=0.05&from=1234');
  expect(problems).toEqual([]);
});

test('not signed in: Sign in with X (full session), with the X in-app viewer note; then the right face per account', async ({ browser, baseURL, request }) => {
  const r = await signed(request);
  const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone/11.20' });
  const page = await ctx.newPage();
  const problems = guard(page, baseURL);
  await page.goto(`${baseURL}${r.path}`);
  await expect(page.locator('main')).toHaveAttribute('data-face', 'signin');
  await expect(page.locator('#signin-btn')).toHaveText('Sign in with X');
  await expect(page.locator('#inapp')).toBeVisible();
  await expect(page.locator('#inapp')).toContainText(/Google or Apple/);
  // Someone else entirely: "A ZecDrop request", nothing more (no amount, no names).
  await signInHere(page, '4242', 'carol');
  await expect(page.locator('main')).toHaveAttribute('data-face', 'other');
  await expect(page.locator('#title')).toHaveText('A ZecDrop request');
  await expect(page.locator('main')).not.toContainText('$10');
  await expect(page.locator('main')).not.toContainText('bob');
  await ctx.clearCookies();
  // The recipient before it is sent: told it opens their card once it is.
  await page.reload();
  await signInHere(page, '5678', 'bob');
  await expect(page.locator('main')).toHaveAttribute('data-face', 'recipient');
  await expect(page.locator('#sub')).toHaveText("It's for you, and not sent yet. This link opens your card once it is.");
  expect(problems).toEqual([]);
  await ctx.close();
});

test('real X sign-in: the tap goes to /oauth/start for a full session and returns to this request', async ({ page, baseURL, request }) => {
  const r = await signed(request);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, mode: 'real' } });
  });
  let started = null;
  await page.route('**/api/attestor/oauth/start?**', (route) => {
    started = new URL(route.request().url());
    route.fulfill({ status: 302, headers: { location: `${baseURL}/r/${r.p}#error=access_denied` } });
  });
  await page.goto(r.path);
  await page.locator('#signin-btn').click();
  await expect(page).toHaveURL(new RegExp(`/r/${r.p}`));
  expect(started.searchParams.get('signin')).toBe('full');
  expect(started.searchParams.get('return_to')).toBe(`${baseURL}/r/${r.p}`);
  // Back with an error: the request comes back from this tab's stash, the error is said, Sign in is offered again.
  await expect(page.locator('main')).toHaveAttribute('data-face', 'signin');
  await expect(page.locator('#error')).toBeVisible();
  expect(new URL(page.url()).hash).toBe(`#${r.fragment}`);
});

test('sender, kept balance covers it: $10 at $725 from the balance with change saved first; marked sent once; Tell @bob; the recipient opens it', async ({ context, page, baseURL, request, browser }) => {
  await topUp(context, baseURL);
  const r = await signed(request);
  const problems = guard(page, baseURL);
  await chainConfig(page);
  await stubEngine(page, { kept: [funded(5_000_000)] });
  const keeps = [];
  page.on('request', (q) => q.url().endsWith('/api/attestor/keeps') && q.method() === 'POST' && keeps.push(Date.now()));
  const marks = [];
  page.on('request', (q) => /\/api\/attestor\/requests\/\d+$/.test(q.url()) && q.method() === 'POST' && marks.push(Date.now()));
  await page.goto(r.path);
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sender');
  await expect(page.locator('#title')).toHaveText('Send $10 to @bob');
  await expect(page.locator('#amount-main')).toHaveText('$10');
  await expect(page.locator('#amount-l2')).toContainText('0.0137931 testnet ZEC at $725.00');
  await expect(page.locator('#from-main')).toHaveText('Your balance');
  await expect(page.locator('#from-l2')).toContainText('0.05 testnet ZEC');
  await expect(page.locator('#fee-main')).toHaveText('0.00003 testnet ZEC');
  await expect(page.locator('#price-label')).toContainText('Testnet coins, priced as if they were ZEC.');
  await expect(page.locator('#send')).toHaveText('Send $10 (0.0137931 testnet ZEC) to @bob');
  await expect(page.locator('#send')).toBeEnabled();
  await expect(page.locator('#session-name')).toHaveText('@alice');
  const keptCount = () => page.evaluate(async () => (await (await fetch('/api/attestor/keeps/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).keeps.length);
  const keptBefore = await keptCount();
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent', { timeout: 30_000 });
  await expect(page.locator('#title')).toHaveText('Sent. @bob can open it now.');
  // Paid from the kept card: the recipient's card gets face + the 10,000 reserve, change to the fresh kept card.
  const calls = await page.evaluate(() => window.__engineCalls);
  const pays = calls.filter((c) => c.op === 'pay');
  expect(pays).toHaveLength(1);
  expect(pays[0].outputs).toEqual([{ address: expect.stringMatching(/^utest1/), zats: 1_379_310 + 10_000 }]);
  expect(pays[0].change).toMatch(/^utest1/);
  expect(pays[0].change).not.toBe(pays[0].outputs[0].address);
  expect(pays[0].minConf).toBe(10);
  // The change card was saved on the site before the request was marked, and that before the payment.
  expect(keeps.length).toBe(1);
  expect(marks.length).toBe(1);
  expect(keeps[0]).toBeLessThanOrEqual(marks[0]);
  // The site says it is sent, with the card's short link; Tell @bob is an X reply in the thread, opened only by a tap.
  const st = await (await request.get(`/api/attestor/requests/${r.p}?e=${r.fragment.match(/&e=(\d+)/)[1]}`)).json();
  expect(st.status).toBe('sent');
  expect(st.path).toMatch(/^\/d\/[A-Za-z0-9_-]{16}$/);
  const tell = new URL(await page.locator('#tell').getAttribute('href'));
  expect(tell.origin + tell.pathname).toBe('https://x.com/intent/tweet');
  expect(tell.searchParams.get('in_reply_to')).toBe(r.p);
  expect(tell.searchParams.get('text')).toBe(`@bob I sent you ZEC. Only your X account can open it: ${baseURL}${st.path}`);
  await expect(page.locator('#tell')).toHaveText('Tell @bob in this thread');
  await expect(page.locator('#done')).toHaveAttribute('href', '/k');
  // A second visit (reload) shows the status and never pays again.
  await page.reload();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent');
  expect((await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'pay')).toHaveLength(0);
  // Another tab of the same sender: the status, no send button.
  const other = await context.newPage();
  await other.goto(r.path);
  await expect(other.locator('main')).toHaveAttribute('data-face', 'sent');
  await expect(other.locator('#send')).toBeHidden();
  // The change card is on the site's list (/k) for the next send.
  expect(await keptCount()).toBe(keptBefore + 1);
  await other.close();

  // The recipient: the same link leads to the card, which opens for @bob's X account at the address that was paid.
  const bobCtx = await browser.newContext();
  const bob = await bobCtx.newPage();
  const bobProblems = guard(bob, baseURL);
  await bob.goto(`${baseURL}${r.path}`);
  await expect(bob.locator('main')).toHaveAttribute('data-face', 'card');
  await expect(bob.locator('#go-link')).toHaveText('Open the card');
  await expect(bob.locator('#go-link')).toHaveAttribute('href', st.path);
  await bob.locator('#go-link').click();
  await expect(bob).toHaveURL(/\/c(laim)?#v=2&/);
  await expect(bob.locator('#card')).toBeVisible();
  await expect(bob.locator('#from')).toHaveText(/^@alice/); // the sender proof checked (✓)
  await bob.locator('#signin-btn').click();
  await bob.locator('#mock-id').fill('5678');
  await bob.locator('#mock-go').click();
  await expect(bob.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(bob.locator('#card-address')).toHaveText(pays[0].outputs[0].address);
  expect(bobProblems).toEqual([]);
  await bobCtx.close();
  expect(problems).toEqual([]);
});

test('the balance opens on load once per request in this browser (prefetch guard); a reload offers "Open my balance" instead', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  const r = await signed(request);
  await chainConfig(page);
  await stubEngine(page, { kept: [funded(5_000_000)] });
  const attests = [];
  page.on('request', (q) => q.url().endsWith('/api/attestor/session/attest') && attests.push(q.url()));
  await page.goto(r.path);
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sender');
  await expect(page.locator('#from-l2')).toContainText('0.05 testnet ZEC');
  expect(attests).toHaveLength(1); // one key release: the newest kept card covers it
  await page.reload();
  await expect(page.locator('#open-balance')).toBeVisible();
  await expect(page.locator('#send')).toBeHidden();
  await expect(page.locator('#from-l2')).toHaveText('Not opened yet.');
  expect(attests).toHaveLength(1);
  await page.locator('#open-balance').click();
  await expect(page.locator('#send')).toBeEnabled();
  expect(attests).toHaveLength(2);
});

test('a signed-in sender with nothing kept: "no balance yet", a wallet pays', async ({ page, baseURL, request }) => {
  const r = await signed(request);
  const problems = guard(page, baseURL);
  await chainConfig(page);
  await stubEngine(page);
  await page.goto(r.path);
  await signInHere(page);
  await expect(page.locator('#from-main')).toHaveText('Any Zcash wallet');
  await expect(page.locator('#from-l2')).toHaveText('You have no ZecDrop balance yet.');
  await expect(page.locator('#send')).toBeEnabled();
  expect(problems).toEqual([]);
});

test('price moved more than 1% while the page was open: shown before the tap, and the button follows the new figure', async ({ page, baseURL, request, context }) => {
  await topUp(context, baseURL);
  const r = await signed(request);
  let price = '725.0000';
  await page.route('**/api/attestor/price/zec-usd', (route) => route.fulfill({ json: { usd_per_zec: price, testnet: true, label: 'Testnet coins, priced as if they were ZEC.' } }));
  await chainConfig(page, { quoteHoldMs: 400 });
  await stubEngine(page, { kept: [funded(5_000_000)] });
  await page.goto(r.path);
  await expect(page.locator('#send')).toHaveText('Send $10 (0.0137931 testnet ZEC) to @bob');
  await expect(page.locator('#price-moved')).toBeHidden();
  price = '700.0000';
  await expect(page.locator('#send')).toHaveText('Send $10 (0.01428571 testnet ZEC) to @bob');
  await expect(page.locator('#price-moved')).toHaveText('The price moved from $725.00 to $700.00 since you opened this page. You now send 0.01428571 testnet ZEC.');
  // The price service down: no amount is sent on an old quote.
  await page.unroute('**/api/attestor/price/zec-usd');
  await page.route('**/api/attestor/price/zec-usd', (route) => route.fulfill({ status: 503, json: { error: 'price_unavailable' } }));
  await expect(page.locator('#amount-l2')).toHaveText("Can't get a ZEC price right now. Retrying.");
  await expect(page.locator('#send')).toBeDisabled();
});

test('short balance: the kept part goes now, the gap is paid straight into @bob\'s card from a wallet (QR) and watched', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  const r = await signed(request, { a: '0.05', u: 'zec' });
  const problems = guard(page, baseURL);
  await chainConfig(page);
  // The kept card holds 0.02; @bob's card then sees 0.01998 (the balance's part) and later the whole 0.0501.
  await stubEngine(page, { each: [funded(2_000_000)], card: [scan()] });
  await page.goto(r.path);
  await expect(page.locator('#title')).toHaveText('Send 0.05 testnet ZEC to @bob');
  await expect(page.locator('#amount-l2')).toContainText('About $36.25.');
  await expect(page.locator('#from-main')).toHaveText('Your balance and a wallet');
  await expect(page.locator('#plan-note')).toContainText('Pay the other 0.03012 testnet ZEC');
  await expect(page.locator('#send')).toHaveText('Send 0.05 testnet ZEC ($36.25) to @bob');
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'pay', { timeout: 30_000 });
  const pays = (await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'pay');
  expect(pays).toHaveLength(1);
  expect(pays[0].outputs).toEqual([{ address: expect.stringMatching(/^utest1/), zats: 1_998_000 }]);
  expect(pays[0].change).toBeNull();
  await expect(page.locator('#title')).toHaveText('Pay the rest: 0.03012 testnet ZEC');
  await expect(page.locator('#fund-qr-box')).toBeVisible();
  await expect(page.locator('#fund-request-amount')).toHaveText('0.03012');
  // The balance's part lands in the card: the request still asks for the gap, no more.
  await page.evaluate((s) => ((window.__mined = true), (window.__card = [s])), funded(1_998_000));
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'short');
  await expect(page.locator('#fund-request-amount')).toHaveText('0.03012');
  await page.evaluate((s) => (window.__card = [s]), funded(5_010_000));
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent', { timeout: 15_000 });
  await expect(page.locator('#title')).toHaveText('Sent. @bob can open it now.');
  expect(problems).toEqual([]);
});

test('no balance at all: today\'s QR funding into @bob\'s card; the request is marked first, so the link already leads to it', async ({ page, baseURL, request }) => {
  const r = await signed(request, { a: '0.05', u: 'zec' });
  const problems = guard(page, baseURL);
  await chainConfig(page);
  await stubEngine(page, { card: [scan()] });
  await page.goto(r.path);
  await signInHere(page);
  await expect(page.locator('#from-l2')).toHaveText('You have no ZecDrop balance yet.');
  await expect(page.locator('#fee-main')).toHaveText("Your wallet's");
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'pay', { timeout: 30_000 });
  await expect(page.locator('#title')).toHaveText('Pay 0.0501 testnet ZEC');
  await expect(page.locator('#fund-request-amount')).toHaveText('0.0501');
  expect((await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'pay')).toHaveLength(0);
  const st = await (await request.get(`/api/attestor/requests/${r.p}?e=${r.fragment.match(/&e=(\d+)/)[1]}`)).json();
  expect(st.status).toBe('sent');
  // A reload in this tab carries on with the same card, never a second one.
  await page.reload();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'pay');
  await expect(page.locator('#fund-request-amount')).toHaveText('0.0501');
  await page.evaluate((s) => (window.__card = [s]), funded(5_010_000));
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent', { timeout: 15_000 });
  expect(problems).toEqual([]);
});

test('settling balance: new money under 10 confirmations says how long, and offers a wallet instead', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  const r = await signed(request);
  await chainConfig(page);
  await stubEngine(page, { kept: [scan({ balanceZats: 5_000_000, pendingZats: 5_000_000, notes: 1, blocksToWait: 9 })] });
  await page.goto(r.path);
  await expect(page.locator('#plan-note')).toHaveText('Your balance is settling, about 4 min. New money needs 10 blocks before it can be sent again.', { timeout: 30_000 });
  await expect(page.locator('#send')).toBeDisabled();
  await page.locator('#wallet-instead').click();
  await expect(page.locator('#from-main')).toHaveText('Any Zcash wallet');
  await expect(page.locator('#send')).toBeEnabled();
});

test('step-up: above $50 a day the sender types the handle before Send works', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  const r = await signed(request, { a: '60' });
  await chainConfig(page);
  await stubEngine(page, { kept: [funded(50_000_000)] });
  await page.goto(r.path);
  await expect(page.locator('#stepup')).toBeVisible();
  await expect(page.locator('#send')).toBeDisabled();
  await page.locator('#stepup-in').fill('@mallory');
  await expect(page.locator('#send')).toBeDisabled();
  await page.locator('#stepup-in').fill('@Bob');
  await expect(page.locator('#send')).toBeEnabled();
});

test('already sent from another device: the tap shows the status and pays nothing', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  const r = await signed(request);
  await chainConfig(page);
  await stubEngine(page, { kept: [funded(5_000_000)] });
  await page.goto(r.path);
  await expect(page.locator('#send')).toBeEnabled();
  // Another device marks it first (a card this tab never made).
  await page.route(`**/api/attestor/requests/${r.p}?**`, (route) => route.fulfill({ json: { status: 'sent', card: 'A'.repeat(16), path: `/d/${'A'.repeat(16)}` } }));
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent');
  expect((await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'pay')).toHaveLength(0);
});

test('proving fails after the request is marked: said so, and the next tap pays into the same card (one card, one mark)', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  const r = await signed(request);
  const problems = guard(page, baseURL);
  await chainConfig(page);
  await stubEngine(page, { kept: [funded(5_000_000)], payError: 'prove: out of memory' });
  const posts = [];
  page.on('request', (q) => q.method() === 'POST' && /\/api\/attestor\/(drops|requests\/\d+|keeps)$/.test(q.url()) && posts.push(new URL(q.url()).pathname.replace(/\d+$/, 'P')));
  await page.goto(r.path);
  await page.locator('#send').click();
  await expect(page.locator('#error')).toContainText('The request is recorded with its card, but no money moved');
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sender');
  // A reload keeps the same card and amount, and says what is left to do.
  await page.reload();
  await expect(page.locator('#error')).toContainText("This request is recorded as sent, but the money hasn't moved yet.");
  await page.locator('#open-balance').click();
  await expect(page.locator('#send')).toBeEnabled();
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent', { timeout: 30_000 });
  const pays = (await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'pay');
  expect(pays).toHaveLength(1); // this page load's: the failed one was before the reload
  expect(posts).toEqual(['/api/attestor/drops', '/api/attestor/keeps', '/api/attestor/requests/P']); // no second card, change card or mark
  const st = await (await request.get(`/api/attestor/requests/${r.p}?e=${r.fragment.match(/&e=(\d+)/)[1]}`)).json();
  expect(st.status).toBe('sent');
  expect(problems).toEqual([]);
});

// ---- fixes after the independent check (2026-12-13) ----

const postsOf = (page) => {
  const posts = [];
  page.on('request', (q) => q.method() === 'POST' && /\/api\/attestor\/(drops|requests\/\d+|keeps)$/.test(q.url()) && posts.push(new URL(q.url()).pathname.replace(/\d+$/, 'P')));
  return posts;
};
const status = async (request, r) => (await request.get(`/api/attestor/requests/${r.p}?e=${r.fragment.match(/&e=(\d+)/)[1]}`)).json();

test('marked, then the tab is lost before any money moved: a new tab never says Sent; Check the card finds it empty and pays into the same card', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  const r = await signed(request);
  await chainConfig(page);
  await stubEngine(page, { kept: [funded(5_000_000)], payError: 'prove: out of memory' });
  await page.goto(r.path);
  await page.locator('#send').click();
  await expect(page.locator('#error')).toContainText('no money moved');
  const first = (await page.evaluate(() => window.__engineCalls)).find((c) => c.op === 'pay');
  expect((await status(request, r)).status).toBe('sent');
  await page.close(); // X's viewer closed: its sessionStorage record is gone

  // The sender taps the bot's link again: a fresh viewer, no record of its own.
  const again = await context.newPage();
  const problems = guard(again, baseURL);
  const posts = postsOf(again);
  await chainConfig(again);
  await stubEngine(again, { kept: [funded(5_000_000)], card: [scan()] });
  await again.goto(r.path);
  await expect(again.locator('main')).toHaveAttribute('data-face', 'check');
  await expect(again.locator('#title')).not.toContainText('Sent');
  await expect(again.locator('#tell')).toBeHidden();
  await again.locator('#check-btn').click();
  // Opened with the sender's own copy, scanned: nothing in it. The sender face, locked to the card's amount.
  await expect(again.locator('main')).toHaveAttribute('data-face', 'sender', { timeout: 30_000 });
  await expect(again.locator('#error')).toContainText("No money has reached this card yet");
  if (await again.locator('#open-balance').isVisible()) await again.locator('#open-balance').click();
  await expect(again.locator('#send')).toBeEnabled({ timeout: 30_000 });
  await again.locator('#send').click();
  await expect(again.locator('main')).toHaveAttribute('data-face', 'sent', { timeout: 30_000 });
  const pays = (await again.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'pay');
  expect(pays).toHaveLength(1);
  expect(pays[0].outputs).toEqual(first.outputs); // the same card, the same amount
  expect(posts.filter((p) => p !== '/api/attestor/keeps')).toEqual([]); // no second card, no second mark
  expect(problems).toEqual([]);
});

test('Check the card on a card that holds the money: Sent, and nothing is paid', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  const r = await signed(request, { a: '0.05', u: 'zec' });
  await chainConfig(page);
  await stubEngine(page, { card: [scan()] });
  await page.goto(r.path);
  await page.locator('#wallet-instead').click();
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'pay', { timeout: 30_000 });
  await page.close();
  const again = await context.newPage();
  await chainConfig(again);
  await stubEngine(again, { card: [funded(5_010_000)] });
  await again.goto(r.path);
  await expect(again.locator('main')).toHaveAttribute('data-face', 'check');
  await again.locator('#check-btn').click();
  await expect(again.locator('main')).toHaveAttribute('data-face', 'sent', { timeout: 30_000 });
  expect((await again.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'pay')).toHaveLength(0);
});

test('a broadcast the network refuses or rate-limits: nothing moved, the balance stays, and Send tries again into the same card', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL, '4420');
  for (const broadcastError of ['server: transaction rejected: tx-expiring-soon', 'server: SendTransaction: local_rate_limited']) {
    const r = await signed(request, { from: '4420' });
    const p = await context.newPage();
    const problems = guard(p, baseURL);
    await chainConfig(p);
    await stubEngine(p, { kept: [funded(5_000_000)], broadcastError });
    await p.goto(r.path);
    if (await p.locator('#open-balance').isVisible()) await p.locator('#open-balance').click();
    await expect(p.locator('#send')).toBeEnabled({ timeout: 30_000 });
    const emptied = () => emptyCount(p);
    const emptiedBefore = await emptied();
    await p.locator('#send').click();
    await expect(p.locator('#error')).toContainText('Nothing moved', { timeout: 30_000 });
    await expect(p.locator('#error')).not.toContainText("Don't pay again");
    await expect(p.locator('main')).toHaveAttribute('data-face', 'sender');
    expect(await emptied(), broadcastError).toBe(emptiedBefore); // the kept card still counts as balance here
    await expect(p.locator('#send')).toBeEnabled();
    await p.locator('#send').click();
    await expect(p.locator('main')).toHaveAttribute('data-face', 'sent', { timeout: 30_000 });
    const pays = (await p.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'pay');
    expect(pays).toHaveLength(2);
    expect(pays[1].outputs).toEqual(pays[0].outputs);
    // The change card's spending link is held by the page only, never written to storage.
    const rec = await p.evaluate((k) => JSON.parse(sessionStorage.getItem(k)), `zecdrop-r:${r.p}`);
    expect(rec.change.address).toMatch(/^utest1/);
    expect(rec.change.link).toBeUndefined();
    expect(problems).toEqual([]);
    await p.close();
  }
});

test('short balance, the broadcast answer lost: the QR for the rest is shown, and again after a reload', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  const r = await signed(request, { a: '0.05', u: 'zec' });
  await chainConfig(page);
  await stubEngine(page, { each: [funded(2_000_000)], card: [scan()], broadcastError: `server: SendTransaction: connection reset` });
  await page.goto(r.path);
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'pay', { timeout: 30_000 });
  await expect(page.locator('#fund-qr-box')).toBeVisible();
  await expect(page.locator('#fund-request-amount')).toHaveText('0.03012');
  await page.reload();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'pay');
  await expect(page.locator('#fund-request-amount')).toHaveText('0.03012');
  expect((await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'pay')).toHaveLength(0);
});

test('a second tab of the same sender does not open the balance by itself (each open is a key release): it offers Open my balance', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  const r = await signed(request);
  await chainConfig(page);
  await stubEngine(page, { kept: [funded(5_000_000)] });
  await page.goto(r.path);
  await expect(page.locator('#from-l2')).toContainText('0.05 testnet ZEC');
  const other = await context.newPage();
  await chainConfig(other);
  await stubEngine(other, { kept: [funded(5_000_000)] });
  const attests = [];
  other.on('request', (q) => q.url().endsWith('/api/attestor/session/attest') && attests.push(q.url()));
  await other.goto(r.path);
  await expect(other.locator('main')).toHaveAttribute('data-face', 'sender');
  await expect(other.locator('#open-balance')).toBeVisible();
  await expect(other.locator('#from-l2')).toHaveText('Not opened yet.');
  expect(attests).toHaveLength(0);
});

test('a USD request whose price is slow: the balance waits for it, and an older kept card that covers it is used', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL);
  await topUp(context, baseURL);
  const r = await signed(request);
  await page.route('**/api/attestor/price/zec-usd', async (route) => {
    await new Promise((f) => setTimeout(f, 1500));
    await route.fulfill({ json: { usd_per_zec: '725.0000', testnet: true, label: 'Testnet coins, priced as if they were ZEC.' } });
  });
  await chainConfig(page);
  // Newest kept card: 0.001; the older one: 0.05.
  await stubEngine(page, { kept: [funded(100_000), funded(5_000_000)] });
  await page.goto(r.path);
  await expect(page.locator('#from-main')).toHaveText('Your balance', { timeout: 30_000 });
  await expect(page.locator('#from-l2')).toContainText('0.05 testnet ZEC');
});

test('several small kept cards: together they cover a send no single one does, paid in one payment, then all count as spent', async ({ context, page, baseURL, request }) => {
  // The account's own three cards (no other test's), each what someone who was sent 0.01 keeps.
  for (let i = 0; i < 3; i++) await topUp(context, baseURL, '4410');
  const r = await signed(request, { from: '4410', a: '0.01', u: 'zec' });
  const problems = guard(page, baseURL);
  await chainConfig(page);
  await stubEngine(page, { each: [funded(1_008_000), funded(1_008_000), funded(1_008_000)] });
  await page.goto(r.path);
  await expect(page.locator('#from-main')).toHaveText('Your balance', { timeout: 30_000 });
  await expect(page.locator('#from-l2')).toHaveText('0.02016 testnet ZEC ($14.62), from 2 kept cards together');
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent', { timeout: 30_000 });
  const calls = await page.evaluate(() => window.__engineCalls);
  // The third card stays closed; the two are read again together at the tap, and one payment spends both.
  const single = calls.filter((c) => c.op === 'scan' && c.link).map((c) => c.link);
  expect(new Set(single).size).toBe(2);
  const joint = calls.filter((c) => c.op === 'scan' && c.links);
  expect(joint).toHaveLength(2);
  for (const c of joint) expect([...c.links].sort()).toEqual([...new Set(single)].sort());
  const pays = calls.filter((c) => c.op === 'pay');
  expect(pays).toHaveLength(1);
  expect(pays[0].outputs[0].zats).toBe(1_010_000);
  expect(pays[0].change).toMatch(/^utest1/);
  await expect.poll(() => emptyCount(page)).toBe(2);
  // Their list says so: the change and the untouched card first, then the two spent ones, never as money.
  await page.goto('/k');
  await expect(page.locator('#list li')).toHaveCount(4);
  await expect(page.locator('#list li').nth(1)).not.toContainText('Empty now');
  for (const i of [2, 3]) await expect(page.locator('#list li p').nth(i)).toHaveText(/^Empty now/);
  // Another device of the account that remembers these cards with their amounts, and spent nothing itself: the same.
  await page.evaluate(() => {
    const list = JSON.parse(localStorage.getItem('zecdrop-kept'));
    localStorage.clear();
    localStorage.setItem('zecdrop-kept', JSON.stringify(list));
  });
  await page.reload();
  await expect(page.locator('#list li')).toHaveCount(4);
  for (const i of [2, 3]) await expect(page.locator('#list li p').nth(i)).toHaveText(/^Empty now/);
  expect(problems).toEqual([]);
});

test('kept cards opened together: at most five, the page says how many it left out; one that cannot be opened hides no other', async ({ context, page, baseURL, request }) => {
  for (let i = 0; i < 7; i++) await topUp(context, baseURL, '4411');
  const r = await signed(request, { from: '4411', a: '0.06', u: 'zec' });
  await chainConfig(page);
  await stubEngine(page, { each: Array(7).fill(funded(1_008_000)) });
  let n = 0;
  let go;
  const held = new Promise((f) => (go = f));
  await page.route('**/api/attestor/session/attest', async (route) => (++n === 3 && (await held), n === 2 ? route.fulfill({ status: 500, json: { error: 'test_failure' } }) : route.continue()));
  await page.goto(r.path);
  await expect(page.locator('#from-l2')).toHaveText('0.01008 testnet ZEC so far. Opening your next kept card…', { timeout: 30_000 });
  go();
  await expect(page.locator('#from-main')).toHaveText('Your balance and a wallet', { timeout: 30_000 });
  // Five tried, one of them refused: four cards of 0.01008 less the fee.
  expect(n).toBe(5);
  await expect(page.locator('#from-l2')).toContainText('0.0403 testnet ZEC from your balance');
  await expect(page.locator('#plan-note')).toContainText("3 more of your kept cards aren't counted here.");
});

test('new money still settling in one kept card, settled money in an older one: the older one pays now', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL, '4412');
  await topUp(context, baseURL, '4412');
  const r = await signed(request, { from: '4412' });
  await chainConfig(page);
  await stubEngine(page, { each: [scan({ balanceZats: 5_000_000, pendingZats: 5_000_000, notes: 1, blocksToWait: 9 }), funded(3_000_000)] });
  await page.goto(r.path);
  await expect(page.locator('#from-l2')).toHaveText('0.03 testnet ZEC ($21.75)', { timeout: 30_000 });
  await expect(page.locator('#send')).toBeEnabled();
});

test('spending a kept card that also holds newer, unsettled money does not hide it from the balance', async ({ context, page, baseURL, request }) => {
  await topUp(context, baseURL, '4421');
  const r = await signed(request, { from: '4421' });
  await chainConfig(page);
  await stubEngine(page, { kept: [scan({ balanceZats: 6_000_000, spendableZats: 5_000_000, pendingZats: 1_000_000, notes: 2, spendableNotes: 1, blocksToWait: 4 })] });
  await page.goto(r.path);
  await expect(page.locator('#send')).toBeEnabled({ timeout: 30_000 });
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent', { timeout: 30_000 });
  const emptied = await emptyCount(page);
  expect(emptied).toBe(0);
});

test('back from X sign-in without this tab\'s stash: says to tap the bot\'s link again, not "unconfirmed"', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.goto('/r/1800000000000000001#signed_in=1');
  await expect(page.locator('main')).toHaveAttribute('data-face', 'lost');
  await expect(page.locator('#title')).toHaveText('Open the request again');
  await expect(page.locator('#sub')).toContainText("@zecdrop's reply");
  await expect(page.locator('#go-link')).toBeHidden();
  expect(problems).toEqual([]);
});

test('/k: after the mock sign-in by its own button, one tap on Add to my ZecDrop balance makes one kept card', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await chainConfig(page);
  await stubEngine(page, { kept: [scan()] });
  const keeps = postsOf(page);
  await page.goto('/k');
  await page.locator('#signin-btn').click();
  await page.locator('#mock-id').fill('7777');
  await page.locator('#mock-go').click();
  await page.locator('#topup-btn').click();
  await expect(page.locator('#topup')).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(500);
  expect(keeps.filter((k) => k === '/api/attestor/keeps')).toHaveLength(1);
  expect(problems).toEqual([]);
});
