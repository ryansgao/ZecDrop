// A Discord request and card end to end on the mock stack (FORMAT-v1 rev 10): the same pages as for X, in Discord's
// words, plus the "paid" mark that lets the bot speak in the chat. The chain is a scripted stand-in for the engine's
// Web Worker (as request.spec.mjs).
import { expect, test } from '@playwright/test';

const CARD_SCAN = {
  network: 'testnet', birthday: 4_700_000, tip: 4_700_010, balanceZats: 0, spendableZats: 0, pendingZats: 0, notes: 0, spendableNotes: 0,
  unsupportedOrchardZats: 0, spentZats: 0, lastSpentHeight: null, spentBy: [], minConfirmations: 10, blocksToWait: 0, feeZats: 0, sweepZats: 0, passOnFaceZats: null,
};
const scan = (o = {}) => ({ ...CARD_SCAN, tipTime: Math.floor(Date.now() / 1000) - 20, ...o });
const funded = (zats) => scan({ balanceZats: zats, spendableZats: zats, notes: 1, spendableNotes: 1, feeZats: 2000, sweepZats: zats - 2000 });
const seen = (zats) => scan({ balanceZats: zats, pendingZats: zats, notes: 1, blocksToWait: 7 });

/** Off-origin requests, CSP violations and page errors fail the test. */
function guard(page, origin) {
  const problems = [];
  page.on('console', (m) => /Content Security Policy|Refused to/i.test(m.text()) && problems.push(m.text()));
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('request', (r) => !/^(data|blob):/.test(r.url()) && !r.url().startsWith(origin + '/') && problems.push(r.url()));
  return problems;
}

async function chain(page, { kept = scan(), card = scan() } = {}) {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true, confirmPollMs: 40 } });
  });
  await page.addInitScript(({ kept, card }) => {
    window.__card = card;
    window.__pays = 0;
    window.Worker = class {
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(m) {
        const send = (data) => setTimeout(() => this.onmessage?.({ data: { id: m.id, ...data } }), 5);
        if (m.op === 'scan') return send({ result: /[#&]amount=/.test(m.link) ? window.__card : kept });
        if (m.op === 'quote') return send({ result: { feeZats: 3000, ok: false } });
        if (m.op === 'status') return send({ result: window.__mined ? { height: 4_700_011, tip: 4_700_011, confirmations: 1 } : { height: null, tip: 4_700_010, confirmations: 0 } });
        if (m.op === 'pay') {
          window.__pays += 1;
          send({ progress: { stage: 'broadcasting', txid: 'ab'.repeat(32) } });
          return send({ result: { txid: 'ab'.repeat(32), feeZats: 3000 } });
        }
        // Keep: a new card made by the real card module, then the sweep into it.
        if (m.op === 'passOnCard') {
          return void import('/lib/card/zcard.js').then(async (z) => {
            await z.default({ module_or_path: '/lib/card/zcard_bg.wasm' });
            const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) => x.toString(16).padStart(2, '0')).join('');
            send({ result: z.makeCard(secret, 't', 4_700_010, '0.0099', null) });
          });
        }
        if (m.op === 'sweep') {
          window.__mined = true;
          return send({ result: { txid: 'cd'.repeat(32), feeZats: 2000, valueZats: 1_008_000, spends: 1, targetHeight: 4_700_011, expiryHeight: 4_700_051 } });
        }
        return send({ result: true });
      }
      terminate() {}
    };
  }, { kept, card });
}

async function signed(request, o = {}) {
  const p = `d${1_580_000_000_000_000_000n + BigInt(Math.floor(Math.random() * 1e12))}`;
  const r = await request.post('/api/dev/bot/sign', { data: { p, from: 'd1234', to: 'd5678', h: 'bob.b', a: '0.01', u: 'zec', ...o } });
  expect(r.ok()).toBe(true);
  const j = await r.json();
  const status = async () => (await request.get(`/api/attestor/requests/${p}?e=${/&e=(\d+)/.exec(j.fragment)[1]}`)).json();
  return { p, status, ...j };
}

async function signIn(page, id, handle = null) {
  await page.locator('#signin-btn').click();
  await page.locator('#mock-id').fill(id);
  if (handle) await page.locator('#mock-handle').fill(handle);
  await page.locator('#mock-go').click();
}

/** No sentence on the page, folded or not, speaks of X (parts marked as X's own are not shown at all). */
async function noX(page) {
  const said = await page.evaluate(() => {
    const out = [];
    const walk = document.createTreeWalker(document.querySelector('main'), NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const n = walk.currentNode;
      if (!n.parentElement.closest('.not-here, .mock-box') && /(?<![\w@.-])X(?![\w-])|your post|@zecdrop/.test(n.data)) out.push(n.data.trim());
    }
    return out;
  });
  expect(said).toEqual([]);
}

test('paid from a wallet: the site hears "paid" once the money is in a block, not before; @bob.b opens the card with Discord and no one else; kept', async ({ page, baseURL, request, browser }) => {
  const r = await signed(request);
  const problems = guard(page, baseURL);
  await chain(page);
  await page.goto(r.path);
  await expect(page.locator('#signin-btn')).toHaveText('Sign in with Discord');
  await noX(page);
  await signIn(page, '1234', 'ann.a');
  await expect(page.locator('#title')).toHaveText('Send 0.01 testnet ZEC to @bob.b');
  await expect(page.locator('#session-name')).toHaveText('@ann.a');
  await expect(page.locator('#to-l2')).toHaveText('Discord account #5678');
  await expect(page.locator('#from-l2')).toHaveText('You have no ZecDrop balance yet.');
  await noX(page);
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'pay', { timeout: 30_000 });
  await expect(page.locator('#sub')).toContainText('ZecDrop tells @bob.b in your chat');
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'waiting');
  await expect(page.locator('#keep-link')).toContainText('Save this link before you pay');
  await expect(page.locator('#copy-link')).toHaveAttribute('data-link', `${baseURL}${(await r.status()).path}`);
  expect((await r.status()).paid).toBeUndefined();
  await noX(page);
  await page.evaluate((s) => (window.__card = s), seen(1_010_000));
  await expect.poll(async () => (await r.status()).paid).toBe(true);
  await page.evaluate((s) => (window.__card = s), funded(1_010_000));
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent');
  await expect(page.locator('#title')).toHaveText('Paid. @bob.b hears about it in your chat.');
  await expect(page.locator('#tell')).toBeHidden();
  await expect(page.locator('#copy-link')).toBeVisible();
  await noX(page);
  await page.reload();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent');
  // The sender taps the message's button in their own chat: told it is theirs, not that they were sent money.
  await page.goto((await r.status()).path);
  await expect(page.locator('#title')).toHaveText('You sent this card');
  await expect(page.locator('#session-open')).toHaveText('Open it to take the money back');
  await expect(page.locator('#who')).toContainText('you can take the money back until they claim it');
  await noX(page);
  await page.locator('#signout-btn').click();
  await expect(page.locator('#title')).toHaveText('@ann.a sent you ZEC');
  await expect(page.locator('#who-mine')).toBeHidden();
  expect(problems).toEqual([]);

  // The recipient, from the message's button: /d/<card>.
  const { path } = await r.status();
  const ctx = await browser.newContext();
  const bob = await ctx.newPage();
  const bobProblems = guard(bob, baseURL);
  await chain(bob, { kept: funded(1_010_000), card: funded(1_010_000) }); // the opened card's link states no amount
  // Signed in with X account 5678 already: the same number is not the same account, so the card asks for Discord.
  await bob.goto(`${baseURL}/k`);
  await signIn(bob, '5678');
  await expect(bob.locator('#session-name')).toHaveText(/X.account.#5678/);
  await bob.goto(`${baseURL}${path}`);
  await expect(bob).toHaveURL(/#v=2&n=t&i=d&/);
  await expect(bob.locator('#title')).toHaveText('@ann.a sent you ZEC');
  await expect(bob.locator('#signin-btn')).toHaveText('Sign in with Discord');
  await expect(bob.locator('#session')).toBeHidden();
  await noX(bob);
  await signIn(bob, '999');
  await expect(bob.locator('#title')).toHaveText('Wrong Discord account', { timeout: 30_000 });
  await noX(bob);
  await bob.locator('#wrong-signout').click();
  await expect(bob.locator('#signin-btn')).toBeVisible();
  await signIn(bob, '5678');
  await expect(bob.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await noX(bob);
  await bob.locator('#keep-start').click();
  await expect(bob.locator('#kept-line')).toHaveText(/^Kept with Discord\saccount\s#5678\. Only that account can open it/, { timeout: 30_000 });
  await noX(bob);
  expect(bobProblems).toEqual([]);
  await ctx.close();
});

test('paid from the balance: the chat is told only after the payment is in a block; another tab of the sender says paid', async ({ context, page, baseURL, request }) => {
  const k = await context.newPage();
  await chain(k, { kept: funded(5_000_000) });
  await k.goto('/k');
  await k.locator('#signin-discord').click();
  await k.locator('#mock-id').fill('4320');
  await k.locator('#mock-go').click();
  await expect(k.locator('#session-name')).toHaveText(/Discord.account.#4320/);
  await k.locator('#topup-btn').click();
  await expect(k.locator('#fund-status')).toHaveAttribute('data-state', 'funded', { timeout: 30_000 });
  await noX(k);
  await k.close();
  const r = await signed(request, { from: 'd4320' });
  const problems = guard(page, baseURL);
  await chain(page, { kept: funded(5_000_000) });
  await page.goto(r.path);
  await expect(page.locator('#send')).toBeEnabled({ timeout: 30_000 });
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sending', { timeout: 30_000 });
  await noX(page);
  await page.waitForTimeout(300);
  expect((await r.status()).paid).toBeUndefined();
  // The site away for a moment when the block comes: asked again until it has it.
  let refused = 0;
  await page.route('**/requests/*/paid', (route) => (refused++ < 2 ? route.abort() : route.continue()));
  await page.evaluate(() => (window.__mined = true));
  await expect(page.locator('main')).toHaveAttribute('data-face', 'sent');
  expect(refused).toBe(3);
  expect((await r.status()).paid).toBe(true);
  expect(await page.evaluate(() => window.__pays)).toBe(1);
  const other = await context.newPage();
  await chain(other);
  await other.goto(r.path);
  await expect(other.locator('#title')).toHaveText('Paid. @bob.b hears about it in your chat.');
  expect(problems).toEqual([]);
});

test('signed out before the money came: the page stops asking, says so, and signing in again tells the chat', async ({ page, baseURL, request, browser }) => {
  const r = await signed(request, { from: 'd4321' }); // its own account: signing out ends every session of it
  const problems = guard(page, baseURL);
  await chain(page);
  await page.goto(r.path);
  await signIn(page, '4321', 'ann.a');
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'pay', { timeout: 30_000 });
  await page.evaluate(() => fetch('/api/attestor/session/end', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
  let asked = 0;
  await page.route('**/requests/*/paid', (route) => (asked++, route.continue()));
  await page.evaluate((s) => (window.__card = s), seen(1_010_000));
  await expect(page.locator('#title')).toHaveText('Paid. Sign in once more');
  await expect(page.locator('#copy-link')).toBeVisible();
  await noX(page);
  await page.waitForTimeout(300);
  expect(asked).toBe(1);
  // The same link in a browser that knows nothing: it may be the sender's, so signing in is offered next to the card.
  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  await other.goto(`${baseURL}${r.path}`);
  await expect(other.locator('#go-link')).toHaveText('Open the card');
  await expect(other.locator('#signin-btn')).toBeVisible();
  await noX(other);
  await signIn(page, '4321', 'ann.a');
  await expect.poll(async () => (await r.status()).paid).toBe(true);
  await other.reload();
  await expect(other.locator('#go-link')).toBeVisible();
  await expect(other.locator('#signin-btn')).toBeHidden(); // told: nothing left for a sender to do
  await ctx.close();
  expect(problems).toEqual([]);
});

test('switched off after the card was made: the page leads to the card and does not say nothing was sent', async ({ page, request }) => {
  const r = await signed(request, { from: 'd4322' });
  await chain(page);
  await page.goto(r.path);
  await signIn(page, '4322', 'ann.a');
  await page.locator('#send').click();
  await expect(page.locator('main')).toHaveAttribute('data-face', 'pay', { timeout: 30_000 });
  const { path } = await r.status();
  await page.route(`**/api/attestor/requests/${r.p}?*`, (route) => route.fulfill({ status: 503, json: { error: 'requests_not_configured' } }));
  await page.reload();
  await expect(page.locator('#title')).toHaveText('Sending is off right now');
  await expect(page.locator('#go-link')).toHaveAttribute('href', path);
  await expect(page.locator('#sub')).not.toContainText('Nothing was sent');
  await noX(page);
});

test('real mode: sign-in goes to Discord\'s start route; a forged or expired link points back to the command, never to the X send page', async ({ page, baseURL, request }) => {
  const r = await signed(request);
  await page.route('**/api/config', async (route) => route.fulfill({ json: { ...(await (await route.fetch()).json()), mode: 'real' } }));
  let start = null;
  await page.route('**/oauth/**', (route) => ((start = new URL(route.request().url())), route.fulfill({ body: 'discord' })));
  await page.goto(r.path);
  await page.locator('#signin-btn').click();
  await expect.poll(() => start?.pathname).toBe('/api/attestor/oauth/discord/start');
  expect(start.searchParams.get('return_to')).toBe(`${baseURL}/r/${r.p}`);
  for (const [path, title] of [[r.path.replace('a=0.01', 'a=0.02'), "This link can't be used"], [(await signed(request, { ttl_s: -60 })).path, 'This request ran out']]) {
    const p = await page.context().newPage();
    await p.goto(path);
    await expect(p.locator('#title')).toHaveText(title);
    await expect(p.locator('#go-link')).toBeHidden();
    await noX(p);
    await p.close();
  }
});
