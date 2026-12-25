// End to end: dev server + mock attestor + mock relayer (NEAR gate + MPC stand-in) + mock key service + system Chromium.
// Send page makes a testnet card for X id 1234 (sealed with the NEAR CKD mapping) -> claim page opens it as mock:1234
// through /api/near/claim (d = C − a·Y) -> the copied gift.zodl.com link carries the same 32-byte secret. mock:9999
// must fail. One regtest card goes through the key service instead. X's in-app viewer gets the "Open in Safari" hint.
import { bech32m } from '@scure/base';
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

const IPHONE_X_APP_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone/11.20';
const HRP = { m: 'zgift', t: 'zgifttest', r: 'zgiftregtest' };

/** Decodes the key= of a gift.zodl.com link to its 32 bytes, independently of packages/card (via @scure/base). */
function giftSecret(link, network = 't') {
  expect(link.startsWith('https://gift.zodl.com/#v=1&')).toBe(true);
  const params = new URLSearchParams(link.split('#')[1]);
  const { prefix, words } = bech32m.decode(params.get('key'), 1000);
  expect(prefix).toBe(HRP[network]);
  const bytes = bech32m.fromWords(words);
  expect(bytes.length).toBe(32);
  return { hex: Buffer.from(bytes).toString('hex'), height: params.get('height'), amount: params.get('amount') };
}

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

async function clipboard(page) {
  return page.evaluate(() => navigator.clipboard.readText());
}

/**
 * Waits for "Make card" to finish: the result section ready, or a form error, which fails the test at once with the
 * page's own message (instead of a 30 s timeout on a result that will never come).
 */
async function waitMade(page, resultSel = '#result') {
  const err = page.locator('#form-error');
  await page.locator(`${resultSel}[data-ready="1"]:visible, #form-error:visible`).first().waitFor({ timeout: 30_000 });
  if (await err.isVisible()) throw new Error(`send form error: ${(await err.textContent()).trim()}`);
  await expect(page.locator(resultSel)).toBeVisible();
}

/**
 * Makes a card on /s from a bot-style send link (Post mode). The recipient and a reclaim id that came from the link
 * must be confirmed with their ticks ("This is the person I mean", "This is my own X account"). Returns the sealed
 * link, the backup's secret, and the card address.
 */
async function makeCard(page, { to = '1234', amount = '0.05', from = '5678', network = null } = {}) {
  await page.goto(`/s#to=${to}&a=${amount}&from=${from}`);
  // The same link again on this page is the same document (no reload): its last card shows; Back reaches the form.
  if ((await page.locator('main').getAttribute('data-step')) !== '1') await toStep(page, 1);
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#to')).toHaveValue(to);
  await expect(page.locator('#height')).not.toHaveValue('');
  if (network) {
    await page.locator('details:has(#network) summary').click();
    await page.locator('#network').selectOption(network);
  }
  await page.locator('#to-confirm').check();
  if (from) await page.locator('#from-confirm').check();
  await page.locator('#make').click();
  await waitMade(page);
  const sealed = await page.locator('#sealed').inputValue();
  const posted = await page.locator('#post-link').inputValue();
  const address = (await page.locator('#address').textContent()).trim();
  await toStep(page, 3);
  // On testnet the gift.zodl.com backup is not on screen (no Zodl build opens it, H1-F4); its button still copies it.
  await openFold(page, '#copy-backup');
  await page.locator('#copy-backup').dispatchEvent('click');
  const backup = await clipboard(page);
  await toStep(page, 2);
  return { sealed, posted, address, backup, secret: giftSecret(backup, network || 't').hex };
}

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

/** Opens every fold ("Details") that holds `sel`, as a tap on its summary would. */
async function openFold(page, sel) {
  await page.locator(`details:has(${sel})`).evaluateAll((ds) => ds.forEach((d) => { d.open = true; }));
}

/** Records the paths of every /api/ request a page (or context) makes. */
function apiCalls(target) {
  const calls = [];
  target.on('request', (r) => {
    const p = new URL(r.url()).pathname;
    if (p.startsWith('/api/')) calls.push(p);
  });
  return calls;
}

/** Signs the context's browser out of its X session, from a fresh page where the card is not opened (the line shows). */
async function signOutOn(context, link) {
  const p = await context.newPage();
  await p.goto(link);
  await p.locator('#signout-btn').click();
  await expect(p.locator('#session')).toBeHidden();
  await p.close();
}

async function signIn(page, xId) {
  await page.locator('#signin-btn').click();
  await page.locator('#mock-id').fill(xId);
  await page.locator('#mock-go').click();
}

test.beforeEach(async ({ context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  // The send page asks before it replaces a card whose link was not copied (H1 fix 11; tested in plain.spec.mjs):
  // these tests make one card after another, so the sender says yes.
  context.on('page', (p) => p.on('dialog', (d) => d.accept().catch(() => {})));
});

test('testnet card for X id 1234: sealed on /s (NEAR mapping), opened on /c as mock:1234 through the relayer, same secret in the Zodl link', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const sendCalls = apiCalls(page);
  const card = await makeCard(page);
  // Sealed offline with the dev relayer's gate and MPK (the dev server's override): no key service request at all.
  await expect(page.locator('#sealed-to')).toHaveText('Locked with the dev key network (zcard-gate-dev.test), not NEAR testnet: dev only.');
  expect(sendCalls.filter((p) => p.startsWith('/api/keyservice') || p.startsWith('/api/near'))).toEqual([]);

  // Send page: the recipient lookup, the WASM path, the post intent, funding amount, sealed link shape.
  await expect(page.locator('#to-info')).toContainText('@alice');
  await expect(page.locator('#made-by')).toContainText('Your browser made the card key');
  await expect(page.locator('#cli-banner')).toBeHidden();
  await expect(page.locator('#fund-amount')).toHaveText('0.0501');
  expect(card.address).toMatch(/^utest1[0-9a-z]+$/);
  expect(card.sealed).toMatch(new RegExp(`^${baseURL}/c#v=2&n=t&h=\\d+&r=[A-Za-z0-9_-]{247}&s=[A-Za-z0-9_-]{247}&a=0\\.05&from=bob$`));
  const post = new URL(await page.locator('#post').getAttribute('href'));
  expect(post.origin + post.pathname).toBe('https://x.com/intent/tweet');
  // What is posted is the short link (BACKLOG A3); the long one stays under "Long link".
  expect(card.posted).toMatch(new RegExp(`^${baseURL}/d/[A-Za-z0-9_-]{16}$`));
  expect(post.searchParams.get('text')).toBe(`@alice I sent you ZEC. Only your X account can open it: ${card.posted}`);
  await expect(page.locator('#post')).toHaveText('Post to @alice');
  await page.locator('#copy-address').click();
  expect(await clipboard(page)).toBe(card.address);

  // Claim page as the recipient.
  const claim = await page.context().newPage();
  const claimProblems = guard(claim, baseURL);
  const claimCalls = apiCalls(claim);
  await claim.goto(card.sealed);
  await expect(claim.locator('#card')).toBeVisible();
  await expect(claim.locator('#inapp')).toBeHidden();
  await expect(claim.locator('#from')).toHaveText('@bob');
  // The link's amount is never shown as fact before the card opens (FORMAT-v2 §2).
  await expect(claim.locator('#amount-note')).toHaveText('0.05 testnet ZEC');
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-as')).toHaveText('Opened as X account #1234. Choose where it goes.');
  // The sender kept a reclaim copy: the recipient is told it races their claim (F6).
  await expect(claim.locator('#race-note')).toContainText('The sender can still take it back until you claim it.');
  // No light-wallet server in this run, so the page says what the amount rests on: the v=2 binding, then the wallet.
  await expect(claim.locator('#opened-amount')).toHaveText('The link says (not edited since it was made). Your wallet shows the real amount.');
  await expect(claim.locator('#card-address')).toHaveText(card.address);
  await claim.locator('#copy-gift').dispatchEvent('click');
  const gift = await clipboard(claim);
  const got = giftSecret(gift);
  expect(got.hex).toBe(card.secret); // the same 32-byte card secret, decoded independently
  expect(got.height).toBe(new URL(card.sealed).hash.match(/&h=(\d+)/)[1]);
  expect(got.amount).toBeNull(); // the advisory amount is not authenticated, so it is not copied into the card
  // The NEAR path: one attestation, one relayer claim (the recipient's envelope opened first), no key service.
  expect(claimCalls.filter((p) => p !== '/api/config')).toEqual(['/api/attestor/session', '/api/attestor/attest', '/api/near/claim']);

  expect(problems).toEqual([]);
  expect(claimProblems).toEqual([]);
});

test('a second link pasted into the same tab (only the part after # changes) loads that link, on the claim and send pages', async ({ page, baseURL }) => {
  const card = await makeCard(page, { from: '' });
  const other = card.sealed.replace('&a=0.05', '&a=7');
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  await expect(claim.locator('#amount-note')).toHaveText('0.05 testnet ZEC');
  // What Safari does with a new link pasted over one that differs only after '#': a same-document navigation.
  await claim.evaluate((h) => { location.hash = h; }, new URL(other).hash);
  await expect(claim.locator('#amount-note')).toHaveText('7 testnet ZEC');
  const send = await page.context().newPage();
  await send.goto('/s#to=9999&a=0.5');
  await expect(send.locator('#to')).toHaveValue('9999');
  await send.evaluate(() => { location.hash = 'to=4242&a=0.25'; });
  await expect(send.locator('#to')).toHaveValue('4242');
  expect(problems).toEqual([]);
});

test('an edited amount (the 11 Dec report: &a=10000000) is shown only as the link\'s claim, and the card then refuses to open', async ({ page, baseURL }) => {
  // No reclaim copy, so each try is one relayer claim (the mock relayer allows 10 per minute per address).
  const card = await makeCard(page, { from: '' });
  const edited = card.sealed.replace('&a=0.05', '&a=10000000');
  expect(edited).not.toBe(card.sealed);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(edited);
  await expect(claim.locator('#amount-note')).toHaveText('10000000 testnet ZEC');
  await signIn(claim, '1234');
  await expect(claim.locator('#claim-error')).toContainText('or the link was changed', { timeout: 30_000 });
  await expect(claim.locator('#opened')).toBeHidden();
  // Removing the amount is an edit too (other fields: packages/seal link tests). This browser is signed in now, so the
  // next visits open through the session (B2) with one tap: the edit is refused on that path too.
  await claim.goto('about:blank');
  await claim.goto(card.sealed.replace('&a=0.05', ''));
  await claim.locator('#session-open').click();
  await expect(claim.locator('#claim-error')).toContainText('or the link was changed', { timeout: 30_000 });
  // The unedited link still opens.
  await claim.goto('about:blank');
  await claim.goto(card.sealed);
  await claim.locator('#session-open').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  expect(problems).toEqual([]);
});

test('regtest card: sealed with the key service MPK, opened through /api/keyservice/release, never the relayer', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const card = await makeCard(page, { network: 'r' });
  await expect(page.locator('#sealed-to')).toHaveText('Locked with the regtest key service (dev only).');
  expect(card.sealed).toContain('#v=2&n=r&');
  const claim = await page.context().newPage();
  const claimProblems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  await claim.goto(card.sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await claim.locator('#copy-gift').dispatchEvent('click');
  expect(giftSecret(await clipboard(claim), 'r').hex).toBe(giftSecret(card.backup, 'r').hex);
  expect(calls.filter((p) => p !== '/api/config')).toEqual(['/api/attestor/session', '/api/keyservice/mpk', '/api/attestor/attest', '/api/keyservice/release']);
  expect(problems).toEqual([]);
  expect(claimProblems).toEqual([]);
});

test('signing in as mock:9999 does not open a card sealed to 1234 (and the sender 5678 opens the reclaim copy)', async ({ page, baseURL }) => {
  const card = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  await claim.goto(card.sealed);
  await signIn(claim, '9999');
  await expect(claim.locator('#claim-error')).toContainText("X account #9999 can't open this card. It was sent to another account, or the link was changed", { timeout: 30_000 });
  // Both envelopes were tried through the NEAR path: d is released for 9999's own identities, which open neither.
  expect(calls.filter((p) => p !== '/api/config')).toEqual(['/api/attestor/session', '/api/attestor/attest', '/api/near/claim', '/api/attestor/attest', '/api/near/claim']);
  await expect(claim.locator('#opened')).toBeHidden();
  // Right after the sign-in that failed (no session named yet), the main button still signs out first (design Z2 G5).
  await expect(claim.locator('#wrong-signout')).toHaveText('Sign out and use another account');
  await expect(claim.locator('#signin')).toBeHidden();
  await claim.locator('#wrong-signout').click();
  await expect(claim.locator('#wrong-signout')).toBeHidden();
  // The failed try's steps go with it: the sign-in screen starts clean, no red "Opening it" left with nothing saying why.
  await expect(claim.locator('#open-steps')).toBeHidden();
  await expect(claim.locator('h1')).not.toHaveText('Wrong X account');

  // The sender's reclaim envelope opens for 5678, with the same secret.
  await signIn(claim, '5678');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-as')).toContainText('#5678, the sender');
  await expect(claim.locator('#race-note')).toContainText('If they claim it at the same moment, the first claim in a block gets the money.');
  await claim.locator('#copy-gift').dispatchEvent('click');
  expect(giftSecret(await clipboard(claim)).hex).toBe(card.secret);
  expect(problems).toEqual([]);
});

test('returning visitor (B2): after one sign-in the next card opens with one tap and no trip to X; Not you? Sign out ends it', async ({ page, baseURL }) => {
  const first = await makeCard(page);
  const second = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(first.sealed);
  // First visit: nobody signed in, so the page explains the sign-in and waits for the tap.
  await expect(claim.locator('#signin-why')).toContainText('ZecDrop reads your account number once');
  await expect(claim.locator('#signin-why')).toContainText("It can't post, read your messages, or follow anyone.");
  await expect(claim.locator('#signin-inapp')).toBeHidden();
  await expect(claim.locator('#session')).toBeHidden();
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  // Second card, same browser: the X sign-in is replaced by "Open the card as …"; nothing is claimed before the tap.
  const again = await page.context().newPage();
  const againProblems = guard(again, baseURL);
  const calls = apiCalls(again);
  await again.goto(second.sealed);
  await expect(again.locator('#session')).toContainText('Signed in as X account #1234');
  await expect(again.locator('#session-open')).toHaveText('Open the card as X account #1234');
  await expect(again.locator('#signin')).toBeHidden();
  await again.waitForTimeout(300);
  expect(calls.filter((p) => p !== '/api/config')).toEqual(['/api/attestor/session']);
  // C3: while the key network works, the page shows which stage it is in (held here for 1.5 s to look).
  await again.route('**/api/near/claim', async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await again.locator('#session-open').click();
  await expect(again.locator('#ostep-signin')).toHaveAttribute('data-state', 'done');
  await expect(again.locator('#ostep-key')).toHaveAttribute('data-state', 'active');
  await expect(again.locator('#ostep-key .keybar')).toBeVisible();
  await expect(again.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(again.locator('#open-steps')).toBeHidden();
  await expect(again.locator('#opened-as')).toHaveText('Opened as X account #1234. Choose where it goes.');
  await expect(again.locator('#session-open')).toBeHidden();
  await again.locator('#copy-gift').dispatchEvent('click');
  expect(giftSecret(await clipboard(again)).hex).toBe(second.secret);
  expect(calls.filter((p) => p !== '/api/config')).toEqual(['/api/attestor/session', '/api/attestor/session/attest', '/api/near/claim']);

  // Sign out: the line goes, and the next visit offers the X sign-in again.
  await again.locator('#signout-btn').click();
  await expect(again.locator('#session')).toBeHidden();
  await expect(again.locator('#signin')).toBeHidden(); // already opened: nothing to sign in for
  const third = await page.context().newPage();
  const thirdCalls = apiCalls(third);
  await third.goto(first.sealed);
  await expect(third.locator('#signin-btn')).toBeVisible();
  await expect(third.locator('#signin-btn')).toBeEnabled();
  await expect(third.locator('#session')).toBeHidden();
  await third.waitForTimeout(500);
  await expect(third.locator('#opened')).toBeHidden();
  expect(thirdCalls.filter((p) => p !== '/api/config')).toEqual(['/api/attestor/session']);
  // The session cookie is HttpOnly: the page itself never sees it.
  expect(await third.evaluate(() => document.cookie)).toBe('');
  expect(problems).toEqual([]);
  expect(againProblems).toEqual([]);
});

test('returning visitor signed in as another account: the card does not open, and the page offers another sign-in', async ({ page, baseURL }) => {
  const card = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  await signIn(claim, '9999');
  await expect(claim.locator('#claim-error')).toContainText("X account #9999 can't open this card", { timeout: 30_000 });
  await claim.reload();
  await expect(claim.locator('#session')).toContainText('X account #9999');
  await claim.locator('#session-open').click();
  await expect(claim.locator('#claim-error')).toContainText("X account #9999 can't open this card.", { timeout: 30_000 });
  await expect(claim.locator('h1')).toHaveText('Wrong X account');
  await expect(claim.locator('#wrong-signout')).toBeVisible(); // H1 fix 19: Sign out beside the line
  await expect(claim.locator('#session-open')).toBeHidden();
  // The key arrived; it just is not this card's key: the key step is done and the last step failed, not the key network.
  await expect(claim.locator('#ostep-key')).toHaveAttribute('data-state', 'done');
  await expect(claim.locator('#ostep-open')).toHaveAttribute('data-state', 'failed');
  await expect(claim.locator('#signin-btn')).toBeHidden(); // the main button signs out first (design Z2 G5)
  await expect(claim.locator('#opened')).toBeHidden();
  // Signing out, then in as the right account, opens it.
  await claim.locator('#wrong-signout').click();
  await expect(claim.locator('#signin-btn')).toBeEnabled();
  await expect(claim.locator('#open-steps')).toBeHidden(); // no failed step left on the sign-in screen
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  expect(problems).toEqual([]);
});

test('wrong X account: when signing out fails, the amber button itself says so and stays to try again (checker defect 2)', async ({ page, baseURL }) => {
  const card = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  await signIn(claim, '9999');
  await expect(claim.locator('h1')).toHaveText('Wrong X account', { timeout: 30_000 });
  let fail = true;
  await claim.route('**/api/attestor/session/end', (route) => (fail ? route.fulfill({ status: 503, json: { error: 'unavailable' } }) : route.continue()));
  await claim.locator('#wrong-signout').click();
  // The page's own "Not you? Sign out" is hidden on this screen: the failure shows on the button that was tapped.
  await expect(claim.locator('#wrong-signout')).toHaveText('Could not sign out just now. Try again');
  await expect(claim.locator('#wrong-signout')).toBeVisible();
  await expect(claim.locator('h1')).toHaveText('Wrong X account');
  await expect(claim.locator('#wrong-signout')).toHaveText('Sign out and use another account', { timeout: 5_000 });
  fail = false;
  await claim.locator('#wrong-signout').click();
  await expect(claim.locator('#wrong-signout')).toBeHidden();
  await expect(claim.locator('#signin-btn')).toBeVisible();
  expect(problems).toEqual([]);
});

test('returning visitor whose session ended elsewhere: the tap says so, clears the steps and offers the X sign-in', async ({ page, baseURL }) => {
  const card = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  await signIn(claim, '9999');
  await expect(claim.locator('#claim-error')).toBeVisible({ timeout: 30_000 });
  await claim.reload();
  await expect(claim.locator('#session-open')).toBeVisible();
  // Ended on another browser: this browser still shows the session, the server now refuses it.
  await claim.route('**/api/attestor/session/attest', (r) => r.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"no_session"}' }));
  await claim.locator('#session-open').click();
  await expect(claim.locator('#claim-error')).toContainText('Your sign-in has ended. Sign in with X again.');
  await expect(claim.locator('#open-steps')).toBeHidden();
  await expect(claim.locator('#signin-btn')).toBeVisible();
  await expect(claim.locator('#signin-btn')).toBeEnabled();
  expect(problems).toEqual([]);
});

test("X's in-app viewer (iPhone UA) shows the viewer hint with Copy this page's link (Open in Safari is held back, H1 fix 25), and the claim still works there", async ({ browser, page, baseURL }) => {
  const card = await makeCard(page);
  const ctx = await browser.newContext({ userAgent: IPHONE_X_APP_UA });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const claim = await ctx.newPage();
  await claim.goto(card.sealed);
  await expect(claim.locator('#inapp')).toBeVisible();
  await expect(claim.locator('#inapp')).toContainText("In X's viewer, X may ask you to log in again. If a step stalls here, open the link in Safari.");
  await expect(claim.locator('#card-ticket #inapp')).toBeVisible(); // in the ticket's lower half, not a box above it
  await expect(claim.locator('#signin-note')).toBeHidden(); // the viewer note takes the sign-in note's place
  await expect(claim.locator('#open-safari')).toBeHidden();
  await expect(claim.locator('#signin-inapp')).toContainText("X's viewer doesn't share the X app's login");
  await claim.locator('#copy-page').click();
  expect(await claim.evaluate(() => navigator.clipboard.readText())).toBe(card.sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await ctx.close();
});

test('dev-only CLI fallback is used and labelled when the card WASM cannot load', async ({ page, request }) => {
  const config = await (await request.get('/api/config')).json();
  test.skip(!config.devCardCli, 'zcard CLI not built (packages/card/target/release/zcard): /api/config reports devCardCli=false');
  await page.route('**/lib/card/zcard_bg.wasm', (r) => r.abort());
  const card = await makeCard(page, { to: '1234', amount: '0.25', from: '' });
  await expect(page.locator('#cli-banner')).toBeVisible();
  await expect(page.locator('#made-by')).toContainText('dev server');
  expect(card.sealed).not.toContain('&s='); // no reclaim copy without a sender id
  const claim = await page.context().newPage();
  await claim.route('**/lib/card/zcard_bg.wasm', (r) => r.abort());
  await claim.goto(card.sealed);
  await expect(claim.locator('#from')).toHaveText('Not shown');
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await claim.locator('#copy-gift').dispatchEvent('click');
  expect(giftSecret(await clipboard(claim)).hex).toBe(card.secret);
});

test('typing a @handle (mock resolver) with no bot link and no reclaim copy', async ({ page }) => {
  await page.goto('/s');
  await page.locator('#mode-x').check();
  await page.locator('#to').fill('@alice');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toContainText('✓ @alice · joined 2019 · 1,200 followers · X account #1234');
  await page.locator('#amount').fill('0.1');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await waitMade(page);
  const sealed = await page.locator('#sealed').inputValue();
  expect(sealed).toMatch(/#v=2&n=t&h=\d+&r=[A-Za-z0-9_-]{247}&a=0\.1$/);
  await expect(page.locator('#post')).toHaveText('Post to @alice');
  // Bad input is refused on the page, not "repaired".
  await toStep(page, 1);
  await page.locator('#amount').fill('0.123456789');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('up to 8 decimals');
});

test('pages ship the strict CSP header; a damaged link is refused', async ({ page, request }) => {
  for (const p of ['/s', '/c', '/js/claim.js', '/js/near-constants.js', '/js/dev-flag.js', '/lib/seal.browser.js']) {
    const r = await request.get(p);
    expect(r.status()).toBe(200);
    const csp = r.headers()['content-security-policy'];
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/https?:|unsafe-inline|'unsafe-eval'/);
    expect(r.headers()['referrer-policy']).toBe('no-referrer');
  }
  for (const p of ['/s', '/c']) {
    const html = await (await request.get(p)).text();
    expect(html).not.toMatch(/<script(?![^>]*\ssrc="\/)/); // no inline script
    expect(html).not.toMatch(/\son[a-z]+=/i); // no inline handlers
    expect(html).not.toMatch(/src="https?:|<link[^>]+href="https?:/); // nothing LOADED from another origin
    // Links that only navigate away (e.g. to the source on GitHub) are fine: they must not pass a referrer or keep a
    // handle on this page (the card key sits in this page's URL fragment).
    for (const a of html.match(/<a\s[^>]*href="https?:[^>]*>/g) || []) expect(a).toMatch(/rel="noopener noreferrer"/);
  }
  await page.goto('/c#v=1&n=t&h=5');
  await expect(page.locator('#bad-link')).toContainText("It's cut off or was changed."); // H1 fix 20
  await expect(page.locator('#card')).toBeHidden();
});

test('every page loads with no failed request and the site answers /favicon.ico (one 404 per page load before)', async ({ page, request }) => {
  const ico = await request.get('/favicon.ico');
  expect(ico.status()).toBe(200);
  expect(ico.headers()['content-type']).toBe('image/x-icon');
  expect([...(await ico.body()).subarray(0, 4)]).toEqual([0, 0, 1, 0]);
  // The browser's own /favicon.ico request is not a page request: it shows only as a console error.
  const failed = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && /Failed to load resource/.test(m.text())) failed.push(`console: ${m.text()}`);
  });
  page.on('response', (r) => {
    if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`);
  });
  page.on('requestfailed', (r) => failed.push(`failed ${r.url()}`));
  for (const p of ['/', '/s', '/c', '/k']) {
    await page.goto(p);
    await page.waitForLoadState('networkidle');
  }
  expect(failed).toEqual([]);
});

// ---- reclaim account from the send link (from=) is never trusted silently ----

test('crafted /s#to=1234&a=0.5&from=9999: reclaim account shown outside <details>, named, and needs an explicit tick', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.goto('/s#to=1234&a=0.5&from=9999');
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#from')).toBeVisible();
  expect(await page.locator('details #from').count()).toBe(0);
  await expect(page.locator('#from')).toHaveValue('9999');
  await expect(page.locator('#from-info')).toContainText("@mallory can take it back until it's claimed. X account #9999");
  await expect(page.locator('#from-info')).toContainText('New account (under 30 days)');
  await expect(page.locator('#from-confirm-row')).toBeVisible();
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check(); // the recipient from the link (its own test below)

  // Without the tick: refused, nothing made.
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('The link you opened chose @mallory (X account #9999) to take the money back.');
  await expect(page.locator('#result')).toBeHidden();

  // Editing the field resets the tick; a value the sender typed needs none.
  await page.locator('#from-confirm').check();
  await page.locator('#from').fill('5678');
  await page.locator('#from').blur();
  await expect(page.locator('#from-confirm')).not.toBeChecked();
  await expect(page.locator('#from-info')).toContainText("@bob can take it back until it's claimed.");
  await expect(page.locator('#from-info')).toContainText('X account #5678');
  await expect(page.locator('#from-confirm-row')).toBeHidden();
  await page.locator('#make').click();
  await waitMade(page);
  expect(await page.locator('#sealed').inputValue()).toMatch(/&s=[A-Za-z0-9_-]{247}&a=0\.5&from=bob$/);

  // Back to the link's value: the tick is required again, and with it the card is made.
  await toStep(page, 1);
  await page.locator('#from').fill('9999');
  await page.locator('#from').blur();
  await expect(page.locator('#from-confirm-row')).toBeVisible();
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('Tick "This is my own X account"');
  await page.locator('#from-confirm').check();
  await page.locator('#make').click();
  await waitMade(page);
  expect(await page.locator('#sealed').inputValue()).toMatch(/&from=mallory$/);

  // Cleared: no reclaim copy at all.
  await toStep(page, 1);
  await page.locator('#from').fill('');
  await page.locator('#from').blur();
  await expect(page.locator('#from-info')).toBeHidden();
  await page.locator('#make').click();
  await waitMade(page);
  expect(await page.locator('#sealed').inputValue()).not.toContain('&s=');
  expect(problems).toEqual([]);
});

// ---- the recipient from the send link (to=) is never trusted silently either (G2 review) ----

test('crafted /s#to=<id>: the recipient needs "this is the person I mean", with a same-tab tap to the account on X; a typed @handle needs none and is named in the post', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const api = apiCalls(page);
  await page.goto('/s#to=9999&a=0.5');
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#to-info')).toContainText('X account #9999');
  await expect(page.locator('#to-confirm-row')).toBeVisible();
  await expect(page.locator('#to-confirm')).not.toBeChecked();
  // The account's X profile by its number: a plain link, same tab (no target), opened only by the sender's tap.
  const profile = page.locator('#to-profile');
  await expect(profile).toHaveAttribute('href', 'https://x.com/i/user/9999');
  expect(await profile.getAttribute('target')).toBeNull();
  await expect(profile).toHaveText('@mallory on X'); // the dev resolver knows the handle
  await expect(page.locator('#height')).not.toHaveValue('');

  // Without the tick: refused, nothing made, no card asked of anyone.
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('The link you opened chose who gets it: @mallory (X account #9999). Anyone can write such a link.');
  await expect(page.locator('#form-error')).toContainText('Check the account on X, then tick "Yes, this is who I mean"');
  await expect(page.locator('#result')).toBeHidden();
  expect(api.filter((p) => p.startsWith('/api/attestor/drops'))).toEqual([]);

  // Ticked: made, and the post names the recipient (the handle is known here).
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page);
  await expect(page.locator('#post')).toHaveText('Post to @mallory');
  expect(new URL(await page.locator('#post').getAttribute('href')).searchParams.get('text')).toMatch(/^@mallory I sent you ZEC\. Only your X account can open it: /);
  await expect(page.locator('#post-untagged')).toBeHidden();

  // Editing the field drops the tick; a @handle the sender typed is their own choice: no tick, and named in the post.
  await toStep(page, 1);
  await page.locator('#to').fill('@alice');
  await page.locator('#to').blur();
  await expect(page.locator('#to-confirm')).not.toBeChecked();
  await expect(page.locator('#to-info')).toContainText('✓ @alice · joined 2019 · 1,200 followers · X account #1234');
  await expect(page.locator('#to-confirm-row')).toBeHidden();
  await page.locator('#make').click();
  await waitMade(page);
  await expect(page.locator('#post')).toHaveText('Post to @alice');

  // Back to the link's id: the tick is needed again.
  await toStep(page, 1);
  await page.locator('#to').fill('9999');
  await page.locator('#to').blur();
  await expect(page.locator('#to-confirm-row')).toBeVisible();
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('The link you opened chose who gets it');
  expect(problems).toEqual([]);
});

test('send link handle hint /s#h=<handle> (the extension, when x.com hides the id): X mode, To filled as @handle and looked up, the same tick as a linked to=, the card keyed to the id the lookup returned', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const api = apiCalls(page);
  await page.goto('/s#h=Alice&a=0.5');
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#to')).toHaveValue('@Alice'); // the hint's case kept
  await expect(page.locator('#amount')).toHaveValue('0.5');
  await expect(page.locator('#to-info')).toContainText('✓ @alice · joined 2019 · 1,200 followers · X account #1234');
  // The link chose the handle, not the sender: the same tick and same-tab profile tap (by the id) as a linked to=.
  await expect(page.locator('#to-confirm-row')).toBeVisible();
  await expect(page.locator('#to-confirm')).not.toBeChecked();
  await expect(page.locator('#to-profile')).toHaveAttribute('href', 'https://x.com/i/user/1234');
  await expect(page.locator('#to-profile')).toHaveText('@alice on X');
  await expect(page.locator('#height')).not.toHaveValue('');

  // Without the tick: refused, nothing made.
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('The link you opened chose who gets it: @alice (X account #1234). Anyone can write such a link.');
  await expect(page.locator('#result')).toBeHidden();
  expect(api.filter((p) => p.startsWith('/api/attestor/drops'))).toEqual([]);

  // Editing the field drops the tick and the line; the same handle in another case is the same account: the tick again.
  await page.locator('#to-confirm').check();
  await page.locator('#to').fill('@ALICE');
  await expect(page.locator('#to-confirm')).not.toBeChecked();
  await expect(page.locator('#to-confirm-row')).toBeHidden();
  await page.locator('#to').blur();
  await expect(page.locator('#to-confirm-row')).toBeVisible();
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('The link you opened chose who gets it: @alice (X account #1234)');

  // Ticked: made, posted to the account the lookup returned.
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page);
  await expect(page.locator('#post')).toHaveText('Post to @alice');
  const sealed = await page.locator('#sealed').inputValue();

  // The card is sealed to X account #1234 (the lookup's id), never to the handle text: #1234 opens it.
  const claim = await page.context().newPage();
  const claimProblems = guard(claim, baseURL);
  await claim.goto(sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-as')).toHaveText('Opened as X account #1234. Choose where it goes.');
  await claim.close();

  // A handle the sender typed over the hint is their own choice: no tick.
  await toStep(page, 1);
  await page.locator('#to').fill('@bob');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toContainText('✓ @bob');
  await expect(page.locator('#to-confirm-row')).toBeHidden();
  await page.locator('#make').click();
  await waitMade(page);
  await expect(page.locator('#post')).toHaveText('Post to @bob');
  expect(problems).toEqual([]);
  expect(claimProblems).toEqual([]);
});

test('send link handle hint: to= wins over h=, and an invalid h= is ignored without a word', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const api = [];
  page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname === '/api/dev/x-user') api.push(u.search); });
  await page.goto('/s#to=9999&h=alice&a=0.5');
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#to')).toHaveValue('9999');
  await expect(page.locator('#to-info')).toContainText('X account #9999');
  await expect(page.locator('#to-profile')).toHaveText('@mallory on X');
  await expect(page.locator('#to-confirm-row')).toBeVisible();
  expect(api.some((q) => q.includes('handle='))).toBe(false); // the hint is never looked up
  for (const bad of ['@alice', 'abcdefghijklmnop', 'al-ice', '%40alice']) {
    await page.goto(`/s#h=${bad}&a=0.5`);
    await expect(page.locator('#mode-bearer')).toBeChecked(); // not a send link: the default mode
    await expect(page.locator('#amount')).toHaveValue('0.5');
    await expect(page.locator('#to')).toHaveValue('');
    await expect(page.locator('#form-error')).toBeHidden();
  }
  expect(api.some((q) => q.includes('handle='))).toBe(false);
  expect(problems).toEqual([]);
});

test('send link handle hint with the production lookup (no dev resolver): the handle goes to the site lookup, the tick is needed, the card is made for the id it returned', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devResolver: false, lookup: true } });
  });
  const asked = [];
  await page.route('**/api/attestor/lookup*', (route) => {
    asked.push(new URL(route.request().url()).searchParams.get('handle'));
    return route.fulfill({ status: 200, json: { id: '1234', handle: 'alice', created_at: '2015-01-01T00:00:00Z', followers: 10 } });
  });
  await page.goto('/s#h=Alice&a=0.5');
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#to')).toHaveValue('@Alice');
  await expect(page.locator('#to-info')).toContainText('✓ @alice · joined 2015 · 10 followers · X account #1234');
  expect(asked).toEqual(['Alice']);
  await expect(page.locator('#to-confirm-row')).toBeVisible();
  await expect(page.locator('#to-profile')).toHaveAttribute('href', 'https://x.com/i/user/1234');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('The link you opened chose who gets it: @alice (X account #1234)');
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page);
  await expect(page.locator('#post')).toHaveText('Post to @alice');
  // Sealed to the id the site lookup returned: #1234 opens it, another account does not.
  const sealed = await page.locator('#sealed').inputValue();
  const claim = await page.context().newPage();
  const claimProblems = guard(claim, baseURL);
  await claim.goto(sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-as')).toHaveText('Opened as X account #1234. Choose where it goes.');
  await claim.close();
  expect(problems).toEqual([]);
  expect(claimProblems).toEqual([]);
});

test('send link handle hint while the @handle lookup is rate limited: the line and Make card say the lookup is down, no tick row, nothing made', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const api = apiCalls(page);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devResolver: false, lookup: true } });
  });
  await page.route('**/api/attestor/lookup*', (route) => route.fulfill({ status: 429, json: { error: 'rate_limited' } }));
  const DOWN = "Couldn't look up @handles just now. Try again in a minute.";
  await page.goto('/s#h=Alice&a=0.5');
  await expect(page.locator('#to')).toHaveValue('@Alice');
  await expect(page.locator('#to-info')).toHaveText(DOWN);
  await expect(page.locator('#to-confirm-row')).toBeHidden();
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText(DOWN);
  await expect(page.locator('#result')).toBeHidden();
  expect(api.filter((p) => p.startsWith('/api/attestor/drops'))).toEqual([]);
  expect(problems).toEqual([]);
});

test('send link handle hint survives a switch to "Send by message" and back: the field, the amount and the tick it needs', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.goto('/s#h=Alice&a=0.5');
  await expect(page.locator('#to-info')).toContainText('✓ @alice');
  await page.locator('#mode-bearer').check();
  await expect(page.locator('#x-fields')).toBeHidden();
  await page.locator('#mode-x').check();
  await expect(page.locator('#to')).toHaveValue('@Alice');
  await expect(page.locator('#amount')).toHaveValue('0.5');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('The link you opened chose who gets it: @alice (X account #1234)');
  await expect(page.locator('#to-confirm-row')).toBeVisible();
  await expect(page.locator('#result')).toBeHidden();
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page);
  await expect(page.locator('#post')).toHaveText('Post to @alice');
  expect(problems).toEqual([]);
});

test('send link handle hint: a slow lookup of the link\'s handle that answers after the sender started typing is dropped, never shown under To', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devResolver: false, lookup: true } });
  });
  let release;
  const held = new Promise((r) => { release = r; });
  const asked = [];
  await page.route('**/api/attestor/lookup*', async (route) => {
    const h = new URL(route.request().url()).searchParams.get('handle');
    asked.push(h);
    if (h === 'Alice') await held; // the link's handle answers late
    return route.fulfill({ status: 200, json: h === 'Alice' ? { id: '1234', handle: 'alice', created_at: '2015-01-01T00:00:00Z', followers: 10 } : { id: '5678', handle: 'bob', created_at: '2016-01-01T00:00:00Z', followers: 20 } });
  });
  await page.goto('/s#h=Alice&a=0.5');
  await expect.poll(() => asked).toEqual(['Alice']);
  await page.locator('#to').fill('@bob'); // the focus stays in the field: no change event, no new lookup yet
  const late = page.waitForResponse((r) => r.url().includes('handle=Alice'));
  release();
  await late;
  await page.waitForTimeout(300); // time for the late answer to be drawn, were it kept
  const line = await page.locator('#to-info').evaluate((el) => (el.hidden ? '' : el.textContent));
  expect(line).not.toContain('alice');
  await expect(page.locator('#to-confirm-row')).toBeHidden();
  // Leaving the field looks up what the sender typed: their own choice, no tick.
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toContainText('✓ @bob');
  await expect(page.locator('#to-confirm-row')).toBeHidden();
  await page.locator('#make').click();
  await waitMade(page);
  await expect(page.locator('#post')).toHaveText('Post to @bob');
  expect(problems).toEqual([]);
});

test('send link handle hint for an account X does not have: the line says so, no tick row, and Make card says the same, not "enter their @handle"; nothing is made', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const api = apiCalls(page);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devResolver: false, lookup: true } });
  });
  await page.route('**/api/attestor/lookup*', (route) => route.fulfill({ status: 404, json: { error: 'no_such_account' } }));
  const UNKNOWN = 'No X account with that @handle. Check the spelling.';
  await page.goto('/s#h=Ghost&a=0.5');
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#to')).toHaveValue('@Ghost');
  await expect(page.locator('#to-info')).toHaveText(UNKNOWN);
  await expect(page.locator('#to-confirm-row')).toBeHidden();
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText(UNKNOWN);
  await expect(page.locator('#to-confirm-row')).toBeHidden();
  await expect(page.locator('#result')).toBeHidden();
  expect(api.filter((p) => p.startsWith('/api/attestor/drops'))).toEqual([]);
  // An empty field still asks for the @handle.
  await page.locator('#to').fill('');
  await page.locator('#to').blur();
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText("Enter who it's for: their @handle.");
  expect(problems).toEqual([]);
});

test('the recipient label offers "or @handle" only when a handle can be looked up', async ({ page }) => {
  for (const [cfg, shown, id] of [[{ devResolver: false, lookup: true }, true, '9999'], [{ devResolver: false, lookup: false }, false, '8888']]) {
    await page.unroute('**/api/config');
    await page.route('**/api/config', async (route) => {
      const body = await (await route.fetch()).json();
      await route.fulfill({ json: { ...body, ...cfg } });
    });
    await page.goto(`/s#to=${id}&a=0.5`); // a different link each time: the hash change reloads the page and its config
    await expect(page.locator('#to-info')).toHaveText(`X account #${id}`);
    // The field offers an @handle only when one can be looked up; otherwise it asks for the account number.
    await expect(page.locator('#to')).toHaveAttribute('placeholder', shown ? '@handle' : 'X account number');
  }
});

test('production lookup (no dev resolver): a send link\'s numeric id has no handle, so the tick and the profile tap are the check; the post names nobody', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devResolver: false, lookup: true } });
  });
  await page.goto('/s#to=9999&a=0.5');
  await expect(page.locator('#to-info')).toHaveText('X account #9999');
  await expect(page.locator('#to-profile')).toHaveText('X account #9999 on X');
  expect(await page.locator('#to-handle-hint').evaluate((el) => el.hidden)).toBe(false); // a typed @handle goes through the site's capped lookup (the hint is empty in design Z2)
  await expect(page.locator('#to')).toHaveAttribute('placeholder', '@handle'); // the field offers @handle, as the lookup takes one
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('The link you opened chose who gets it: X account #9999');
  await expect(page.locator('#form-error')).toContainText('Check the account on X');
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page);
  await expect(page.locator('#post')).toHaveText('Post on X');
  // The post tags nobody, so the page says so and what to do (G2 review).
  await toStep(page, 3);
  await expect(page.locator('#post-untagged')).toBeVisible();
  await expect(page.locator('#post-untagged')).toHaveText("Only that X account can open it. X won't tell them, so send them the link too.");
  expect(new URL(await page.locator('#post').getAttribute('href')).searchParams.get('text')).toMatch(/^ZEC for one X account \(only that account can open it\): /);
  expect(problems).toEqual([]);
});

// ---- G2 review: storage blocked, the copy fallback, the dev card fallback, plain http ----

/** Makes a page's sessionStorage and localStorage throw on any use, as a browser that blocks site data does. */
async function blockStorage(page) {
  await page.addInitScript(() => {
    for (const name of ['sessionStorage', 'localStorage']) {
      Object.defineProperty(window, name, { configurable: true, get() { throw new DOMException('The operation is insecure.', 'SecurityError'); } });
    }
  });
}

test('storage blocked: Sign in with X on /c and /s says so in words and stays on the page; a sign-in return still shows a page', async ({ page, context, baseURL }) => {
  const card = await makeCard(page);
  const claim = await context.newPage();
  await blockStorage(claim);
  const problems = guard(claim, baseURL);
  await claim.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, mode: 'real' } });
  });
  let starts = 0;
  await context.route('**/api/attestor/oauth/start?*', (route) => {
    starts++;
    return route.fulfill({ status: 200, contentType: 'text/plain', body: 'stop here' });
  });
  await claim.goto(card.sealed);
  await expect(claim.locator('#signin-btn')).toBeVisible();
  await claim.locator('#signin-btn').click();
  await expect(claim.locator('#claim-error')).toHaveText('This browser blocks storage for this site, which X sign-in needs: allow site data for this site, or use another browser.');
  expect(new URL(claim.url()).pathname).toBe('/c');
  // Back from X in a browser like this: the page says why the card is not here, instead of a blank page.
  await claim.goto(`${baseURL}/`); // a real return is a full page load; a hash-only change would not reload /c
  await claim.goto(`${baseURL}/c#x_id=1234&expiry=9999999999&i0=x&a0=y`);
  await expect(claim.locator('#bad-link')).toContainText("You came back from X sign-in, but the card isn't here. This browser blocks storage for this site");
  expect(new URL(claim.url()).hash).toBe('');

  const send = await context.newPage();
  await blockStorage(send);
  const sendProblems = guard(send, baseURL);
  await send.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, mode: 'real' } });
  });
  await send.goto('/s#to=1234&a=0.5');
  await send.locator('#sender-signin-btn').click();
  await expect(send.locator('#sender-error')).toHaveText('This browser blocks storage for this site, which X sign-in needs: allow site data for this site, or use another browser.');
  expect(new URL(send.url()).pathname).toBe('/s');
  // A sign-in return on /s with storage blocked: the page still loads (the form is there), the fragment is dropped.
  await send.goto(`${baseURL}/`);
  await send.goto(`${baseURL}/s#signed_in=1`);
  await expect(send.locator('#make')).toBeVisible();
  await expect(send.locator('#mode-bearer')).toBeChecked();
  expect(new URL(send.url()).hash).toBe('');
  expect(starts).toBe(0);
  expect(problems).toEqual([]);
  expect(sendProblems).toEqual([]);
});

test('copy fallback (no async clipboard): the field that held the unsealed link is emptied and hidden after the copy, or on blur when the copy failed', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: () => ({ writeText: () => Promise.reject(new Error('blocked')) }) });
  });
  const frag = bearerFragment('t', 21);
  await page.goto(`/c#${frag}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await page.locator('#copy-gift').dispatchEvent('click');
  await expect(page.locator('#copy-gift')).toHaveText('Copied'); // a testnet card: no Zodl to paste it in (H1-F3)
  await expect(page.locator('#clip-fallback')).toBeHidden();
  await expect(page.locator('#clip-fallback')).toHaveValue('');
  // The copy itself failing too: the field stays to be copied by hand, then goes once it loses focus.
  await page.evaluate(() => { document.execCommand = () => false; });
  await page.locator('#copy-gift').dispatchEvent('click');
  await expect(page.locator('#clip-fallback')).toBeVisible();
  await expect(page.locator('#clip-fallback')).toHaveValue(/^https:\/\/gift\.zodl\.com\/#v=1&key=/);
  await page.locator('h1').first().click();
  await expect(page.locator('#clip-fallback')).toBeHidden();
  await expect(page.locator('#clip-fallback')).toHaveValue('');
  expect(problems).toEqual([]);
});

test('a static deploy ignores /api/config devCardCli: with the card WASM failing, no card secret or link is sent to the server', async ({ context, page, baseURL }) => {
  const { readFileSync } = await import('node:fs');
  const shipped = readFileSync(new URL('../js/dev-flag.js', import.meta.url), 'utf8');
  expect(shipped).toMatch(/^export const DEV_SERVER = false;$/m);
  await context.route('**/js/dev-flag.js', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: shipped }));
  await context.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devCardCli: true } }); // a compromised or misconfigured API host
  });
  await context.route('**/lib/card/zcard_bg.wasm', (r) => r.abort());
  const devCard = [];
  await context.route('**/api/dev/card', (route) => {
    devCard.push(route.request().postData());
    return route.fulfill({ status: 500, json: { error: 'should not be called' } });
  });
  const problems = guard(page, baseURL);
  await page.goto('/s');
  await page.locator('#amount').fill('0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('Could not make the card: card module failed to load');
  await expect(page.locator('#bearer-result')).toBeHidden();
  const claim = await context.newPage();
  await claim.goto(`/c#${bearerFragment('t', 22)}`);
  await expect(claim.locator('#bad-link')).toContainText('card module failed to load');
  expect(devCard).toEqual([]);
  expect(problems).toEqual([]);
});

test('plain http on a real host name: the send page makes no card, and the claim page does not pass on or keep one (G2 review)', async ({ baseURL }) => {
  const { chromium } = await import('@playwright/test');
  const port = new URL(baseURL).port;
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args: ['--host-resolver-rules=MAP plain-http.test 127.0.0.1'],
  });
  try {
    const page = await browser.newPage();
    const origin = `http://plain-http.test:${port}`;
    const problems = guard(page, origin);
    const api = apiCalls(page);
    await page.goto(`${origin}/s`);
    await page.locator('#amount').fill('0.05');
    await expect(page.locator('#height')).not.toHaveValue('');
    await page.locator('#make').click();
    await expect(page.locator('#form-error')).toHaveText(/^This page was opened over plain http:\/\/, which anyone on the network can change, so it does not make or pass on cards here\./);
    await expect(page.locator('#bearer-result')).toBeHidden();
    await page.locator('#mode-x').check();
    await page.locator('#to').fill('1234');
    await page.locator('#make').click();
    await expect(page.locator('#form-error')).toHaveText(/^This page was opened over plain http:\/\//);
    await expect(page.locator('#result')).toBeHidden();
    expect(api.filter((p) => p.startsWith('/api/attestor/drops') || p.startsWith('/api/attestor/session/sender'))).toEqual([]);

    await page.route('**/api/config', async (route) => {
      const body = await (await route.fetch({ url: `${baseURL}/api/config` })).json(); // the name resolves in the browser only
      await route.fulfill({ json: { ...body, lightwalletd: true } });
    });
    await page.goto(`${origin}/c#${bearerFragment('t', 23)}`);
    await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
    await page.locator('#pass-start').click();
    await expect(page.locator('#here-error')).toHaveText(/^This page was opened over plain http:\/\//);
    await expect(page.locator('#new-card')).toBeHidden();
    expect(problems.filter((p) => !p.includes('/api/lightwalletd/'))).toEqual([]);
  } finally {
    await browser.close();
  }
});

/** The send page's sign-in (mock mode: POST /api/attestor/session/mock); the real one goes to X (tested below). */
async function senderSignIn(page, xId = '5678', handle = 'bob') {
  await page.locator('#sender-signin-btn').click();
  await page.locator('#sender-mock-id').fill(xId);
  await page.locator('#sender-mock-handle').fill(handle);
  await page.locator('#sender-mock-go').click();
  await expect(page.locator('#sender-name')).toHaveText(`@${handle}`);
}

test('signed-in sender: the reclaim account defaults to them, not to the link\'s from=', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.goto('/s#to=1234&a=0.5&from=9999');
  await expect(page.locator('#from')).toHaveValue('9999');
  await senderSignIn(page);
  await expect(page.locator('#from')).toHaveValue('5678');
  await expect(page.locator('#from-info')).toContainText("You (@bob) can take it back until it's claimed.");
  await expect(page.locator('#from-note')).toContainText('asked for a take-back copy for @mallory');
  await expect(page.locator('#from-confirm-row')).toBeHidden();
  await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
  await page.locator('#make').click();
  await waitMade(page);
  expect(await page.locator('#sealed').inputValue()).toMatch(/&s=[A-Za-z0-9_-]{247}&a=0\.5&from=bob&p=5678\.\d+\.[A-Za-z0-9_-]{86}$/);

  // Choosing the link's account instead (different from the signed-in sender) needs the explicit tick.
  await toStep(page, 1);
  // Signed in, the take-back account is a line ("You (@bob) …") with Change, not a second field (design Z2 recheck 2).
  await expect(page.locator('#from')).toBeHidden();
  await expect(page.locator('#from-open')).toHaveText('Change');
  await page.locator('#from-open').click();
  await page.locator('#from').fill('9999');
  await page.locator('#from').blur();
  await expect(page.locator('#from-confirm-row')).toBeVisible();
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('@mallory (X account #9999)');
  // A form error leaves the card on the page (H1 review 3): still made, one tap away on the form step.
  expect(await page.locator('#result').evaluate((el) => el.hidden)).toBe(false);
  await expect(page.locator('#to-step-2b')).toBeVisible();
  expect(problems).toEqual([]);
});

// ---- sender checked with X (BACKLOG A2) ----

test('signed-in sender (A2): the link carries a sender proof, and the claim page shows "@bob — checked with X" before anyone signs in', async ({ browser, page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.goto('/s#to=1234&a=0.05');
  await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
  await expect(page.locator('#sender-signin')).toContainText("Sign in so they see it's from you and you can take it back.");
  await expect(page.locator('details:has(#sender-scope)')).toContainText("Signing in only adds your name to cards you make here. It lasts one hour and can't open any card.");
  await senderSignIn(page);
  await expect(page.locator('#sender-session')).toHaveText('From @bob ✓ Sign out', { useInnerText: true });
  await expect(page.locator('#sender-scope')).toHaveText("This sign-in only adds your name to cards you make here, can't open any card, and ends within an hour.");
  await expect(page.locator('#from')).toHaveValue('5678');
  await page.locator('#make').click();
  await waitMade(page);
  const sealed = await page.locator('#sealed').inputValue();
  expect(sealed).toMatch(new RegExp(`^${baseURL}/c#v=2&n=t&h=\\d+&r=[A-Za-z0-9_-]{247}&s=[A-Za-z0-9_-]{247}&a=0\\.05&from=bob&p=5678\\.\\d{10}\\.[A-Za-z0-9_-]{86}$`));
  await expect(page.locator('#sender-line')).toHaveText("They'll see it's from @bob, checked with X.");
  const post = new URL(await page.locator('#post').getAttribute('href'));
  expect(post.searchParams.get('text')).toContain(await page.locator('#post-link').inputValue());

  // The recipient's own browser: nobody signed in there.
  const ctx = await browser.newContext();
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const claim = await ctx.newPage();
  const claimProblems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  await claim.goto(sealed);
  await expect(claim.locator('#from')).toHaveText('@bob ✓');
  await expect(claim.locator('#from')).toHaveAttribute('data-checked', '1');
  await expect(claim.locator('#fields-note')).toContainText('@bob was signed in with X as account #5678');
  await expect(claim.locator('#fields-note')).toContainText("A link changed after it was made won't open."); // a v=2 link
  await expect(claim.locator('#fields-note')).toContainText("only the account it was sent to can open it, and the sender's take-back account."); // s= present
  await expect(claim.locator('#signin-btn')).toBeVisible(); // shown before the recipient signs in
  await expect(claim.locator('#session')).toBeHidden();
  expect(calls).toContain('/api/near/config'); // the attestor key, as the gate holds it
  expect(calls).not.toContain('/api/attestor/attest');
  // The proof sits outside the envelopes: the card opens as usual and the sender stays checked.
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#from')).toHaveText('@bob ✓');
  expect(problems).toEqual([]);
  expect(claimProblems).toEqual([]);
  await ctx.close();
});

test('the send page\'s sign-in cannot open cards on that browser, not even the sender\'s own reclaim copy (review A2)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.goto('/s#to=1234&a=0.05');
  await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
  await senderSignIn(page);
  await page.locator('#make').click();
  await waitMade(page);
  const sealed = await page.locator('#sealed').inputValue();
  expect(sealed).toContain('&s='); // the reclaim copy is sealed to the signed-in sender, 5678
  // The same browser (a shared computer) opens the posted link: no "Open the card as @bob", only the X sign-in.
  const claim = await page.context().newPage();
  const claimProblems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  await claim.goto(sealed);
  await expect(claim.locator('#from')).toHaveText('@bob ✓');
  await expect(claim.locator('#signin-btn')).toBeVisible();
  await claim.waitForLoadState('networkidle');
  await expect(claim.locator('#session')).toBeHidden();
  await expect(claim.locator('#session-open')).toBeHidden();
  expect(calls).not.toContain('/api/attestor/session/attest');
  // And the attestor itself refuses to attest on that session, whatever a page asks.
  const r = await claim.request.post(`${baseURL}/api/attestor/session/attest`, {
    headers: { origin: baseURL }, data: { network: 't', salts: ['00'.repeat(16)], app_pk: '00' },
  });
  expect(r.status()).toBe(401);
  expect((await r.json()).error).toBe('sender_only_session');
  expect(problems).toEqual([]);
  expect(claimProblems).toEqual([]);
});

test('sender check uses the pinned attestor key: the relayer\'s config is only a cross-check (review A2)', async ({ browser, page, baseURL }) => {
  await page.goto('/s#to=1234&a=0.05');
  await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
  await senderSignIn(page);
  await page.locator('#make').click();
  await waitMade(page);
  const sealed = await page.locator('#sealed').inputValue();
  const ctx = await browser.newContext();
  const claim = await ctx.newPage();
  const problems = guard(claim, baseURL);
  // A relayer that names the gate with a key the page does not pin: the page is out of step, so nothing is checked.
  await claim.route('**/api/near/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, attestor_public_key: 'ab'.repeat(32) } });
  });
  await claim.goto(sealed);
  await expect(claim.locator('#card')).toBeVisible();
  await claim.waitForLoadState('networkidle');
  await expect(claim.locator('#from')).toHaveText('@bob');
  await expect(claim.locator('#from')).not.toHaveAttribute('data-checked', '1');
  // The relayer down: the pinned key alone decides, and the proof is genuine.
  await claim.unroute('**/api/near/config');
  await claim.route('**/api/near/config', (route) => route.fulfill({ status: 503, json: { error: 'near_unavailable' } }));
  await claim.goto(`${baseURL}/s`);
  await claim.goto(sealed);
  await expect(claim.locator('#from')).toHaveText('@bob ✓');
  expect(problems).toEqual([]);
  await ctx.close();
});

test('sender proof tampered, moved to another card or removed: the claim page falls back to "the link says"', async ({ browser, page, baseURL }) => {
  await page.goto('/s#to=1234&a=0.05');
  await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
  await senderSignIn(page);
  await page.locator('#make').click();
  await waitMade(page);
  const signed = await page.locator('#sealed').inputValue();
  // A second card, from a sender who did not sign in.
  await toStep(page, 1);
  await page.locator('#sender-signout').click();
  await expect(page.locator('#sender-signin-btn')).toBeVisible();
  await expect(page.locator('#from')).toHaveValue(''); // signed out: no take-back account, and no field asking for one
  await expect(page.locator('#from')).toBeHidden();
  await page.locator('#make').click();
  await waitMade(page);
  const unsigned = await page.locator('#sealed').inputValue();
  expect(unsigned).not.toContain('&p=');
  const proof = signed.match(/&p=(.*)$/)[1];

  const ctx = await browser.newContext();
  const claim = await ctx.newPage();
  const problems = guard(claim, baseURL);
  const sig = proof.split('.')[2];
  const cases = {
    'signature edited': signed.replace(sig, (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1)),
    'X id edited': signed.replace('&p=5678.', '&p=5679.'),
    'amount edited': signed.replace('&a=0.05&', '&a=500&'),
    'from edited': signed.replace('&from=bob&', '&from=elonmusk&'),
    'reclaim copy dropped': signed.replace(/&s=[^&]+/, ''),
    'moved to another card (forged from=)': `${unsigned}&from=bob&p=${proof}`,
    'removed': signed.replace(/&p=.*$/, ''),
  };
  for (const [what, link] of Object.entries(cases)) {
    await claim.goto(`${baseURL}/s`); // a fresh page load for each link
    await claim.goto(link);
    await expect(claim.locator('#card'), what).toBeVisible();
    await claim.waitForLoadState('networkidle'); // the check is async: give a wrong "checked" time to appear
    const from = what === 'from edited' ? 'elonmusk' : 'bob';
    await expect(claim.locator('#from'), what).toHaveText(`@${from}`);
    await expect(claim.locator('#from'), what).not.toHaveAttribute('data-checked', '1');
    await expect(claim.locator('#fields-note'), what).toContainText('Anyone can write any sender or amount into a link.');
  }
  // An edited proof alone leaves the card openable: the recipient still gets the money.
  await claim.goto(`${baseURL}/s`);
  await claim.goto(cases['signature edited']);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  expect(problems).toEqual([]);
  await ctx.close();
});

test('signed-out sender still works: no proof in the link, the result says so, the claim page shows "the link says"', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const calls = apiCalls(page);
  const card = await makeCard(page);
  expect(card.sealed).not.toContain('&p=');
  await expect(page.locator('#sender-line')).toHaveText('You\'re not signed in, so they see the sender only as "the link says".');
  await toStep(page, 1);
  await expect(page.locator('#sender-signin-btn')).toBeVisible();
  expect(calls.filter((p) => p.startsWith('/api/attestor/session/') || p.startsWith('/api/near'))).toEqual([]);
  const claim = await page.context().newPage();
  await claim.goto(card.sealed);
  await expect(claim.locator('#from')).toHaveText('@bob');
  expect(problems).toEqual([]);
});

test('real sender sign-in on /s: session-only X sign-in (signin=1), typed fields survive the trip, #signed_in=1 is cleared', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, mode: 'real' } });
  });
  let start = null;
  await page.route('**/api/attestor/oauth/start?*', async (route) => {
    start = new URL(route.request().url());
    await route.fulfill({ status: 200, contentType: 'text/plain', body: 'stop here' });
  });
  await page.goto('/s#to=1234&a=0.5&from=9999');
  await page.locator('#amount').fill('0.25');
  await page.locator('#sender-signin-btn').click();
  await expect.poll(() => start).not.toBeNull();
  expect(Object.fromEntries(start.searchParams)).toEqual({ return_to: `${baseURL}/s`, signin: '1' });
  // Back from X: the attestor set the session (here: the mock one) and sent the browser to /s#signed_in=1.
  await page.unroute('**/api/attestor/oauth/start?*');
  const r = await page.request.post(`${baseURL}/api/attestor/session/mock`, { headers: { origin: baseURL }, data: { x_access_token: 'mock:5678', handle: 'bob' } });
  expect(r.status()).toBe(200);
  await page.goto('/s#signed_in=1');
  await expect(page.locator('#sender-name')).toHaveText('@bob');
  expect(new URL(page.url()).hash).toBe('#to=1234&a=0.5&from=9999');
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#amount')).toHaveValue('0.25');
  await expect(page.locator('#from')).toHaveValue('5678');
  expect(await page.evaluate(() => sessionStorage.getItem('zecdrop-send-pending'))).toBeNull();
  // A failed sign-in comes back as #error=…: said in words, fields kept.
  await page.locator('#sender-signout').click();
  await page.evaluate(() => sessionStorage.setItem('zecdrop-send-pending', JSON.stringify({ hash: '#to=1234', mode: 'x', amount: '0.3' })));
  await page.goto('/'); // a real return is a full page load; a hash-only change would not reload /s
  await page.goto('/s#error=x_denied');
  await expect(page.locator('#sender-error')).toHaveText('X sign-in was cancelled or refused. Try signing in again. ' +
    'You can also make the card without signing in: it works the same, only without "checked with X".');
  await expect(page.locator('#amount')).toHaveValue('0.3');
  expect(new URL(page.url()).hash).toBe('#to=1234');
  // The common phone failure (X opened its own app, the state cookie stayed in the browser) and codes the claim page
  // has no words for: plain sentences with a next step, never a raw code.
  for (const [code, words] of [
    ['state_not_bound_to_browser', 'open this page in your browser (not inside the X app), sign in again, and finish in the same browser.'],
    ['bad_state', 'X sign-in took more than 10 minutes, or the site restarted during it. Sign in again.'],
    ['internal', 'Something went wrong on our side while signing you in. Try again in a minute.'],
    ['some_new_code', 'X sign-in did not finish. Sign in again.'],
  ]) {
    await page.goto('/');
    await page.goto(`/s#error=${code}`);
    await expect(page.locator('#sender-error'), code).toContainText(words);
    await expect(page.locator('#sender-error'), code).not.toContainText(code);
    await expect(page.locator('#sender-error'), code).toContainText('You can also make the card without signing in');
  }
  expect(problems).toEqual([]);
});

// ---- claim page: from= is the link's claim; X sign-in returns ----

test('claim page: from= is labelled as what the link says, even a forged one', async ({ page, baseURL }) => {
  const card = await makeCard(page);
  const claim = await page.context().newPage();
  await claim.goto(card.sealed.replace('&from=bob', '&from=elonmusk'));
  await expect(claim.locator('#from')).toHaveText('@elonmusk');
  await expect(claim.locator('#card')).toContainText('Anyone can write any sender or amount into a link.');
  await claim.goto(`${baseURL}/s`);
  await claim.goto(card.sealed.replace('&from=bob', '&from=5678'));
  await expect(claim.locator('#from')).toHaveText('X account #5678');
});

/** Writes the stash the real "Sign in with X" button writes before leaving (claim.js startOAuth), from a /s tab. */
async function stashForSignIn(page, frag, appSkHex, pkHex) {
  await page.evaluate(({ frag, appSk, pk }) => sessionStorage.setItem('zcard-claim-pending', JSON.stringify({ frag, appSk, pk })),
    { frag, appSk: appSkHex, pk: pkHex });
}

test('X sign-in error return (#error=…) restores the card and shows the error; stray sign-in fragments are cleared', async ({ page, context, baseURL }) => {
  const card = await makeCard(page);
  const frag = card.sealed.split('#')[1];
  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  await claim.goto('/s'); // same tab, same origin: sessionStorage carries over to /c like it does across X's redirect
  await stashForSignIn(claim, frag, '11'.repeat(32), '22'.repeat(32));
  await claim.goto('/c#error=x_denied');
  await expect(claim.locator('#card')).toBeVisible();
  expect(new URL(claim.url()).hash).toBe(`#${frag}`);
  await expect(claim.locator('#claim-error')).toHaveText('X sign-in was cancelled or refused. Try signing in again.');
  await expect(claim.locator('#bad-link')).toBeHidden();
  expect(await claim.evaluate(() => sessionStorage.getItem('zcard-claim-pending'))).toBeNull();
  // Signing in again works on the restored card.
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  // Unknown error codes are not echoed raw.
  await claim.goto('/s');
  await stashForSignIn(claim, frag, '11'.repeat(32), '22'.repeat(32));
  await claim.goto('/c#error=%3Cb%3Ehi');
  await expect(claim.locator('#claim-error')).toHaveText('X sign-in failed. Try signing in again. (unknown)');

  // No stash in this tab: the attestation fragment is wiped from the address bar, and the page says why. A success
  // return set the session (this browser signed in as 1234 above), so it says so instead of "sign in from there".
  // An error return says what went wrong and does not claim a card was there: a send-page sign-in that took over 10
  // minutes also lands here (#error=signin_expired), with no card at all (F9).
  for (const [stray, says] of [
    ['/c#x_id=1234&expiry=1&i0=aa&a0=bb', 'You came back from X sign-in, but this tab lost the card.'],
    ['/c#error=x_denied', 'X sign-in was cancelled or refused. Try signing in again. No card is waiting for this sign-in in this tab: open the card link again (or go back to the send page) and sign in from there.'],
    ['/c#error=signin_expired', 'The X sign-in took more than 10 minutes, or the site restarted during it. Try signing in again. No card is waiting'],
  ]) {
    const p = await context.newPage();
    await p.goto(stray);
    if (stray.includes('error=')) await expect(p.locator('#bad-link')).not.toContainText('the card is not in this tab');
    await expect(p.locator('#bad-link')).toContainText(says);
    expect(new URL(p.url()).hash).toBe('');
    await expect(p.locator('#card')).toBeHidden();
    await p.close();
  }
  expect(problems).toEqual([]);
});

// The stash the sign-in button writes: for a testnet card the CKD scalar a and the 144-byte app key it attested
// (opened through the relayer); for a regtest card the X25519 key pair (opened through the key service).
for (const [network, opened] of [['t', ['/api/near/claim']], ['r', ['/api/keyservice/mpk', '/api/keyservice/release']]]) {
  test(`X sign-in success return (#x_id=&i0=&a0=…) with the stash opens the card and replaces the fragment (network ${network})`, async ({ page, context, baseURL }) => {
    const card = await makeCard(page, { network: network === 't' ? null : network });
    const frag = card.sealed.split('#')[1];
    const claim = await context.newPage();
    const problems = guard(claim, baseURL);
    await claim.goto('/s');
    // What the attestor's OAuth callback returns for X account 1234, built from the mock attestor's /attest.
    const ret = await claim.evaluate(async (frag) => {
      const seal = await import('/lib/seal.browser.js');
      const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
      const link = seal.parseSealedLink(`#${frag}`);
      let pk;
      let stash;
      if (link.network === 'r') {
        const app = seal.appKeypair();
        pk = app.pkHex;
        stash = { appSk: hex(app.sk), pk };
      } else {
        const app = seal.ckdAppKey();
        pk = app.appPkHex;
        stash = { kind: 'ckd', a: app.aHex, pk };
      }
      const params = new URLSearchParams({ x_id: '1234' });
      const envs = [link.recipient, link.sender].filter(Boolean);
      for (let i = 0; i < envs.length; i++) {
        const r = await fetch('/api/attestor/attest', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ x_access_token: 'mock:1234', x_id: '1234', salt: hex(seal.envelopeSalt(envs[i])), network: link.network, app_pk: pk }),
        });
        const att = await r.json();
        if (i === 0) params.set('expiry', String(att.expiry));
        params.set(`i${i}`, att.identity);
        params.set(`a${i}`, att.attestation);
      }
      sessionStorage.setItem('zcard-claim-pending', JSON.stringify({ frag, ...stash }));
      return params.toString();
    }, frag);
    const calls = apiCalls(claim);
    await claim.goto(`/c#${ret}`);
    await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
    await expect(claim.locator('#opened-as')).toHaveText('Opened as X account #1234. Choose where it goes.');
    expect(new URL(claim.url()).hash).toBe(`#${frag}`); // the attestations are gone from the address bar
    expect(await claim.evaluate(() => sessionStorage.getItem('zcard-claim-pending'))).toBeNull(); // the app key is wiped
    await claim.locator('#copy-gift').dispatchEvent('click');
    expect(giftSecret(await clipboard(claim), network).hex).toBe(card.secret);
    expect(calls.filter((p) => p !== '/api/config' && p !== '/api/attestor/session')).toEqual(opened); // the recipient's i0 opened: one key request
    expect(calls).toContain('/api/attestor/session'); // asked who is signed in, to show the session line (B2)
    expect(problems).toEqual([]);
  });
}

test('X sign-in return with a stash that does not fit the card (an X25519 key for a testnet card) is refused', async ({ page, context, baseURL }) => {
  const card = await makeCard(page);
  const frag = card.sealed.split('#')[1];
  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  await claim.goto('/s');
  await stashForSignIn(claim, frag, '11'.repeat(32), '22'.repeat(32));
  await claim.goto(`/c#x_id=1234&expiry=${Math.floor(Date.now() / 1000) + 300}&i0=${'zcard:v1:t:x:' + 'a'.repeat(64)}&a0=${'b'.repeat(128)}`);
  await expect(claim.locator('#claim-error')).toContainText('the sign-in key in this tab does not fit this card');
  await expect(claim.locator('#opened')).toBeHidden();
  expect(calls.filter((p) => p.startsWith('/api/near'))).toEqual([]); // refused before any relayer call
  expect(problems).toEqual([]);
});

test('real sign-in button (testnet card): 144-byte CKD app key to /oauth/start, scalar stashed in this tab only', async ({ page, context, baseURL }) => {
  const card = await makeCard(page);
  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  await claim.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, mode: 'real' } });
  });
  let start = null;
  await claim.route('**/api/attestor/oauth/start?*', async (route) => {
    start = new URL(route.request().url());
    await route.fulfill({ status: 200, contentType: 'text/plain', body: 'stop here' });
  });
  await claim.goto(card.sealed);
  await claim.locator('#signin-btn').click();
  await expect.poll(() => start).not.toBeNull();
  expect(start.searchParams.get('network')).toBe('t');
  expect(start.searchParams.get('app_pk')).toMatch(/^[0-9a-f]{288}$/);
  expect(start.searchParams.get('salts')).toMatch(/^[0-9a-f]{32},[0-9a-f]{32}$/);
  expect(start.searchParams.get('return_to')).toBe(`${baseURL}/c`);
  const stash = JSON.parse(await claim.evaluate(() => sessionStorage.getItem('zcard-claim-pending')));
  expect(stash.frag).toBe(card.sealed.split('#')[1]);
  expect(stash.kind).toBe('ckd');
  expect(stash.pk).toBe(start.searchParams.get('app_pk'));
  // The stashed scalar rebuilds exactly the attested key (what the return half checks before any relayer call).
  expect(await claim.evaluate(async (a) => (await import('/lib/seal.browser.js')).ckdAppKeyFromScalar(a).appPkHex, stash.a)).toBe(stash.pk);
  expect(problems).toEqual([]);
});

test('relayer errors are shown in plain words, and the sign-in can be retried', async ({ page, baseURL }) => {
  const card = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  let fail = 'daily_cap_reached';
  await claim.route('**/api/near/claim', async (route) => {
    if (!fail) return route.continue();
    const status = { daily_cap_reached: 429, attestation_expired: 401, near_timeout: 504 }[fail];
    await route.fulfill({ status, json: { error: fail, ...(status === 504 ? { tx: 'abc' } : {}) } });
  });
  await claim.goto(card.sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#claim-error')).toContainText("as many cards today as it pays network fees for", { timeout: 30_000 });
  await expect(claim.locator('#claim-error')).toContainText('the card stays sealed and safe');
  await expect(claim.locator('#ostep-key')).toHaveAttribute('data-state', 'failed'); // the stage that failed is marked
  fail = 'attestation_expired';
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#claim-error')).toHaveText("Couldn't open the card: Your sign-in ran out before the key network answered (it lasts 5 minutes). Start again from the button above.");
  fail = 'near_timeout';
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#claim-error')).toContainText('The key network is slow.'); // and Try again is offered (wait.spec.mjs)
  fail = null;
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  expect(problems).toEqual([]);
});

test('relayer limits and outages: the per-card hour with its real wait, the service down or unreachable, the edge timeout; then a retry opens', async ({ page, baseURL }) => {
  const card = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  let fail = 'identity_rate_limited';
  await claim.route('**/api/near/claim', async (route) => {
    if (fail === 'identity_rate_limited') return route.fulfill({ status: 429, json: { error: fail, retry_after_s: 1499 } });
    if (fail === 'down') return route.fulfill({ status: 503, contentType: 'text/plain', body: 'no healthy upstream' });
    if (fail === 'edge_timeout') return route.fulfill({ status: 504, contentType: 'text/plain', body: 'upstream request timeout' });
    if (fail === 'offline') return route.abort('failed');
    return route.continue();
  });
  await claim.goto(card.sealed);
  await signIn(claim, '1234');
  const err = claim.locator('#claim-error');
  await expect(err).toContainText('tried many times with your X account in the last hour. Wait 25 minutes, then start again from the button above', { timeout: 30_000 });
  await expect(err).not.toContainText('connection');
  fail = 'down';
  await claim.locator('#mock-go').click();
  await expect(err).toHaveText("Couldn't open the card: This site's claim service is not answering right now. Wait a few minutes, then start again from the button above; the card stays sealed and safe.");
  fail = 'offline';
  await claim.locator('#mock-go').click();
  // No answer at all: the key may still arrive, so the sign-in is kept for Try again (wait.spec.mjs).
  await expect(err).toHaveText("Couldn't open the card: The connection dropped. The card stays sealed and safe. Tap Try again and keep this page open.");
  fail = 'edge_timeout';
  await claim.locator('#mock-go').click();
  // The edge's bare 504 is the same wait as near_timeout.
  await expect(err).toHaveText("Couldn't open the card: The key network is slow. The card stays sealed and safe. Tap Try again and keep this page open.");
  fail = null;
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  expect(problems).toEqual([]);
});

/** What the attestor's OAuth callback returns for `xId` (built from the mock attestor's /attest, which also sets the
 *  session cookie as the real callback does), with the matching stash written to this tab. Network t cards. */
async function oauthReturnFor(page, frag, xId) {
  return page.evaluate(async ({ frag, xId }) => {
    const seal = await import('/lib/seal.browser.js');
    const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    const link = seal.parseSealedLink(`#${frag}`);
    const app = seal.ckdAppKey();
    const envs = [link.recipient, link.sender].filter(Boolean);
    let params;
    // The real callback signs every salt with one expiry. Two mock /attest calls can straddle a second and get two
    // (the sender envelope's then fails as bad_attestation), so ask again until they agree.
    for (let tries = 0; tries < 3; tries++) {
      params = new URLSearchParams({ x_id: xId });
      const expiries = new Set();
      for (let i = 0; i < envs.length; i++) {
        const r = await fetch('/api/attestor/attest', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ x_access_token: `mock:${xId}`, x_id: xId, salt: hex(seal.envelopeSalt(envs[i])), network: link.network, app_pk: app.appPkHex }),
        });
        const att = await r.json();
        expiries.add(att.expiry);
        if (i === 0) params.set('expiry', String(att.expiry));
        params.set(`i${i}`, att.identity);
        params.set(`a${i}`, att.attestation);
      }
      if (expiries.size === 1) break;
    }
    sessionStorage.setItem('zcard-claim-pending', JSON.stringify({ frag, kind: 'ckd', a: app.aHex, pk: app.appPkHex }));
    return params.toString();
  }, { frag, xId });
}

/** Fails the next /api/near/claim with `status` + `{ error: code }`, then lets the rest through. */
async function failNextClaim(page, status, code) {
  let failed = false;
  await page.route('**/api/near/claim', async (route) => {
    if (failed) return route.continue();
    failed = true;
    await route.fulfill({ status, json: { error: code } });
  });
}

test('X sign-in return, then the key network fails: the retry is one tap on "Open the card as …", not another trip to X', async ({ page, context, baseURL }) => {
  const card = await makeCard(page);
  const frag = card.sealed.split('#')[1];
  for (const [status, code, says] of [[502, 'near_unavailable', 'Could not reach the key network'], [401, 'attestation_expired', 'sign-in ran out'], [504, 'near_timeout', 'is slow. The card stays sealed and safe.']]) {
    const claim = await context.newPage();
    const problems = guard(claim, baseURL);
    await claim.goto('/s');
    const ret = await oauthReturnFor(claim, frag, '1234');
    await failNextClaim(claim, status, code);
    await claim.goto(`/c#${ret}`);
    await expect(claim.locator('#claim-error')).toContainText(says, { timeout: 30_000 });
    await expect(claim.locator('#claim-error')).not.toContainText('Sign in');
    await expect(claim.locator('#ostep-key')).toHaveAttribute('data-state', 'failed');
    // Nothing secret is left behind: the stash and the attestations are gone from the tab and the address bar.
    expect(await claim.evaluate(() => sessionStorage.getItem('zcard-claim-pending'))).toBeNull();
    expect(new URL(claim.url()).hash).toBe(`#${frag}`);
    // The callback set the session, so the retry is one tap and the X sign-in steps aside.
    await expect(claim.locator('#session-open')).toBeVisible();
    await expect(claim.locator('#session-open')).toBeEnabled();
    await expect(claim.locator('#signin')).toBeHidden();
    await claim.locator('#session-open').click();
    await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
    expect(problems).toEqual([]);
    await claim.close();
  }

  // Returning as an account that cannot open the card is not a key network failure: no one-tap offer to repeat it.
  const other = await context.newPage();
  await other.goto('/s');
  const ret = await oauthReturnFor(other, frag, '9999');
  await other.goto(`/c#${ret}`);
  await expect(other.locator('#claim-error')).toContainText("X account #9999 can't open this card", { timeout: 30_000 });
  await expect(other.locator('#session')).toContainText('X account #9999');
  await expect(other.locator('#session-open')).toBeHidden();
  await expect(other.locator('#wrong-signout')).toHaveText('Sign out and use another account'); // design Z2 G5
  await expect(other.locator('#signin-btn')).toBeHidden();
});

test('returning visitor: a key network failure after "Open the card as …" says to start again from it, and the same button retries', async ({ page, baseURL }) => {
  const first = await makeCard(page);
  const second = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(first.sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  const again = await page.context().newPage();
  const againProblems = guard(again, baseURL);
  await again.goto(second.sealed);
  await expect(again.locator('#session-open')).toBeVisible();
  let fail = null;
  await again.route('**/api/near/claim', async (route) => {
    if (!fail) return route.continue();
    const [status, code] = fail;
    fail = null;
    await route.fulfill({ status, json: { error: code } });
  });
  for (const [status, code, says] of [[502, 'near_unavailable', 'Could not reach the key network'], [504, 'near_timeout', 'is slow. The card stays sealed and safe.'], [401, 'attestation_expired', 'sign-in ran out'], [503, 'ckd_failed', 'did not answer this time']]) {
    fail = [status, code];
    await again.locator('#session-open').click();
    await expect(again.locator('#claim-error')).toContainText(says, { timeout: 30_000 });
    // The advice fits the screen: no "Sign in again" while the only button is "Open the card as …", and no "try
    // again" unless the Try again button is there (a kept key); otherwise it names the button above (F9).
    await expect(again.locator('#claim-error')).not.toContainText('Sign in');
    if (await again.locator('#retry-key').isHidden()) {
      await expect(again.locator('#claim-error')).not.toContainText(/try again/i);
      await expect(again.locator('#claim-error')).toContainText(/[Ss]tart again from the button above/);
    }
    await expect(again.locator('#ostep-key')).toHaveAttribute('data-state', 'failed');
    await expect(again.locator('#session-open')).toBeVisible();
    await expect(again.locator('#session-open')).toBeEnabled();
    await expect(again.locator('#signout-btn')).toBeEnabled();
    await expect(again.locator('#signin')).toBeHidden();
  }
  await again.locator('#session-open').click();
  await expect(again.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await again.locator('#copy-gift').dispatchEvent('click');
  expect(giftSecret(await clipboard(again)).hex).toBe(second.secret);
  expect(problems).toEqual([]);
  expect(againProblems).toEqual([]);
});

test('X sign-in error returns from the sign-in service (expired, rate limited, X failing, lost browser) restore the card with words, never a raw code', async ({ page, context, baseURL }) => {
  const card = await makeCard(page);
  const frag = card.sealed.split('#')[1];
  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  for (const [code, says] of [
    ['signin_expired', 'took more than 10 minutes, or the site restarted during it'],
    ['rate_limited', 'Too many sign-in attempts'],
    ['x_error', 'X could not finish the sign-in'],
    ['x_rate_limited', 'Try again in 15 minutes'],
    ['state_not_bound_to_browser', 'finish in this same browser'],
    ['bad_app_pk', 'Reload the page and try again'],
  ]) {
    await claim.goto('/s');
    await stashForSignIn(claim, frag, '11'.repeat(32), '22'.repeat(32));
    await claim.goto(`/c#error=${code}`);
    await expect(claim.locator('#card')).toBeVisible();
    expect(new URL(claim.url()).hash).toBe(`#${frag}`);
    await expect(claim.locator('#claim-error')).toContainText(says);
    await expect(claim.locator('#claim-error')).not.toContainText(code);
    await expect(claim.locator('#claim-error')).not.toContainText('X sign-in failed.');
    await expect(claim.locator('#signin-btn')).toBeEnabled();
  }
  expect(problems).toEqual([]);
});

test('sign-in service down: "Sign in with X" stays on the card with a message instead of leaving for an error page', async ({ page, context, baseURL }) => {
  const card = await makeCard(page);
  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  await claim.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, mode: 'real' } });
  });
  let down = true;
  await claim.route('**/api/attestor/health', (route) => (down ? route.fulfill({ status: 503, body: 'no healthy upstream' }) : route.continue()));
  let starts = 0;
  await claim.route('**/api/attestor/oauth/start?*', (route) => {
    starts++;
    return route.fulfill({ status: 200, contentType: 'text/plain', body: 'stop here' });
  });
  // The check runs when the card shows; wait for its answer, so the tap does not race it.
  const health = claim.waitForResponse('**/api/attestor/health');
  await claim.goto(card.sealed);
  await health;
  await claim.locator('#signin-btn').click();
  await expect(claim.locator('#claim-error')).toContainText('X sign-in is unavailable right now');
  await expect(claim.locator('#claim-error')).toContainText('The card is safe on this page');
  expect(new URL(claim.url()).pathname).toBe('/c');
  expect(new URL(claim.url()).hash).toBe(`#${card.sealed.split('#')[1]}`);
  expect(await claim.evaluate(() => sessionStorage.getItem('zcard-claim-pending'))).toBeNull();
  await expect(claim.locator('#signin-btn')).toBeEnabled();
  // Back up: the next tap says so (no jump to X after waiting on the network), and the tap after it goes.
  down = false;
  await claim.locator('#signin-btn').click();
  await expect(claim.locator('#claim-error')).toContainText('answering again');
  expect(starts).toBe(0);
  await claim.locator('#signin-btn').click();
  await expect.poll(() => starts).toBe(1);
  expect(problems).toEqual([]);
});

test('a card kept for a sign-in that never came back is removed on the next card visit once past 15 minutes; a newer one stays (F9)', async ({ page, context }) => {
  const card = await makeCard(page);
  const frag = card.sealed.split('#')[1];
  const p = await context.newPage();
  await p.goto('/s');
  const keep = (t) => p.evaluate(({ frag, t }) => localStorage.setItem('zcard-claim-card', JSON.stringify({ frag, t })), { frag, t });
  const kept = () => p.evaluate(() => localStorage.getItem('zcard-claim-card'));
  await keep(Date.now() - 5 * 60 * 1000); // a sign-in still in progress elsewhere: kept
  await p.goto(card.sealed);
  await expect(p.locator('#card')).toBeVisible();
  expect(await kept()).not.toBeNull();
  await keep(Date.now() - 16 * 60 * 1000); // abandoned (Back from X, tab closed): a record of which card was viewed
  await p.goto('/s');
  await p.goto(card.sealed);
  await expect(p.locator('#card')).toBeVisible();
  await expect.poll(kept).toBeNull();
  await p.evaluate(() => localStorage.setItem('zcard-claim-card', 'not json'));
  await p.goto('/s');
  await p.goto(card.sealed);
  await expect.poll(kept).toBeNull();
});

test('X sign-in that comes back in another tab: the card is shown again there and opens with one tap', async ({ page, context, baseURL }) => {
  const card = await makeCard(page);
  const frag = card.sealed.split('#')[1];
  const start = await context.newPage();
  await start.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, mode: 'real' } });
  });
  let started = false;
  await start.route('**/api/attestor/oauth/start?*', (route) => {
    started = true;
    return route.fulfill({ status: 200, contentType: 'text/plain', body: 'stop here' });
  });
  await start.goto(card.sealed);
  await start.locator('#signin-btn').click();
  await expect.poll(() => started).toBe(true);
  // The sealed card fragment is kept for other tabs; the one-time key is not.
  const kept = JSON.parse(await start.evaluate(() => localStorage.getItem('zcard-claim-card')));
  expect(kept.frag).toBe(frag);
  expect(Object.keys(kept).sort()).toEqual(['frag', 't']);
  // X signs the browser in (the callback sets the session) and comes back in a new tab. The mock /attest sets the same
  // full session the callback does (/session/mock sets the send page's sender session, which cannot open cards).
  await oauthReturnFor(start, frag, '1234');
  const other = await context.newPage();
  const problems = guard(other, baseURL);
  await other.goto('/c#x_id=1234&expiry=1&i0=aa&a0=bb');
  await expect(other.locator('#card')).toBeVisible();
  expect(new URL(other.url()).hash).toBe(`#${frag}`);
  await expect(other.locator('#bad-link')).toBeHidden();
  await expect(other.locator('#session-open')).toHaveText('Open the card as X account #1234');
  expect(await other.evaluate(() => localStorage.getItem('zcard-claim-card'))).toBeNull(); // read once
  await other.locator('#session-open').click();
  await expect(other.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  expect(problems).toEqual([]);

  // An error return in another tab shows the card and the error.
  const keep = (t) => other.evaluate(({ frag, t }) => localStorage.setItem('zcard-claim-card', JSON.stringify({ frag, t })), { frag, t });
  await keep(Date.now());
  const err = await context.newPage();
  await err.goto('/c#error=x_denied');
  await expect(err.locator('#card')).toBeVisible();
  await expect(err.locator('#claim-error')).toHaveText('X sign-in was cancelled or refused. Try signing in again.');
  // A kept card older than 15 minutes is not used.
  await keep(Date.now() - 16 * 60 * 1000);
  const late = await context.newPage();
  await late.goto('/c#x_id=1234&expiry=1&i0=aa&a0=bb');
  await expect(late.locator('#bad-link')).toContainText('You came back from X sign-in, but this tab lost the card.');
  await expect(late.locator('#bad-link')).toContainText('Open the card as X account #1234');
  await expect(late.locator('#card')).toBeHidden();
  expect(new URL(late.url()).hash).toBe('');
});

test('regtest card: key service errors are shown in words, not as a raw code', async ({ page, baseURL }) => {
  const card = await makeCard(page, { network: 'r' });
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  let failed = false;
  await claim.route('**/api/keyservice/release', async (route) => {
    if (failed) return route.continue();
    failed = true;
    await route.fulfill({ status: 401, json: { error: 'attestation_expired' } });
  });
  await claim.goto(card.sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#claim-error')).toHaveText("Couldn't open the card: Your sign-in ran out before the key network answered (it lasts 5 minutes). Start again from the button above.", { timeout: 30_000 });
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  expect(problems).toEqual([]);
});

test('returning visitor: the session became the send page\'s one-hour sign-in meanwhile; the page says that, not that the sign-in ended (F9)', async ({ page, baseURL }) => {
  const card = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  await signIn(claim, '9999');
  await expect(claim.locator('#claim-error')).toBeVisible({ timeout: 30_000 });
  await claim.reload();
  await expect(claim.locator('#session-open')).toBeVisible();
  // A send-page sign-in in another tab replaced the cookie after this page read the full session.
  await claim.route('**/api/attestor/session/attest', (r) => r.fulfill({ status: 401, json: { error: 'sender_only_session' } }));
  await claim.locator('#session-open').click();
  await expect(claim.locator('#claim-error')).toHaveText("This browser's sign-in is now the send page's one-hour sign-in, which can't open cards. Sign in with X to open the card.");
  await expect(claim.locator('#signin-btn')).toBeVisible();
  expect(problems).toEqual([]);
});

test("returning visitor over a limit: the X account's hour and the network's minute read differently", async ({ page, baseURL }) => {
  const card = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  await signIn(claim, '9999');
  await expect(claim.locator('#claim-error')).toBeVisible({ timeout: 30_000 });
  await claim.reload();
  await expect(claim.locator('#session-open')).toBeVisible();
  let code = 'xid_rate_limited';
  await claim.route('**/api/attestor/session/attest', (r) => r.fulfill({ status: 429, json: { error: code } }));
  await claim.locator('#session-open').click();
  await expect(claim.locator('#claim-error')).toContainText('This X account was used to open cards many times in the last hour. Wait an hour, then start again from the button above; the card stays sealed and safe.');
  code = 'rate_limited';
  await claim.locator('#session-open').click();
  await expect(claim.locator('#claim-error')).toContainText('Too many tries from this network just now. Wait a minute, then start again from the button above.');
  expect(problems).toEqual([]);
});

test('a static deploy ignores /api/config NEAR overrides: pinned gate + MPK, and a swapped key is refused', async ({ context, page, baseURL, request }) => {
  // The dev server alone answers /js/dev-flag.js with true; the file every deploy ships says false.
  expect(await (await request.get('/js/dev-flag.js')).text()).toContain('DEV_SERVER = true');
  const { readFileSync } = await import('node:fs');
  const shipped = readFileSync(new URL('../js/dev-flag.js', import.meta.url), 'utf8');
  expect(shipped).toMatch(/^export const DEV_SERVER = false;$/m);
  await context.route('**/js/dev-flag.js', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: shipped }));
  const problems = guard(page, baseURL);
  const sendCalls = apiCalls(page);
  const card = await makeCard(page);
  // /api/config still carries devNear, but the page sealed with the pinned NEAR testnet constants.
  await expect(page.locator('#sealed-to')).toHaveText("Locked with NEAR's testnet key network (zcard-gate-fd10ef.testnet).");
  expect(sendCalls.filter((p) => p.startsWith('/api/keyservice') || p.startsWith('/api/near'))).toEqual([]);
  // The claim page also uses the pinned MPK, so the dev relayer's answer (d under the dev msk) fails the pairing check
  // before anything is decrypted: a relayer or /api/config that swaps the master key opens nothing.
  const claim = await context.newPage();
  const claimProblems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#claim-error')).toContainText('does not belong to this card, so nothing was opened', { timeout: 30_000 });
  await expect(claim.locator('#opened')).toBeHidden();
  expect(problems).toEqual([]);
  expect(claimProblems).toEqual([]);
});

// ---- Send by message (bearer mode) ----

/** Parses a gift link with packages/card's WASM, loaded the way the pages load it. */
async function wasmParse(page, link) {
  return page.evaluate(async (l) => {
    const m = await import('/lib/card/zcard.js');
    await m.default({ module_or_path: '/lib/card/zcard_bg.wasm' });
    const c = m.parseLink(l);
    return { secretHex: c.secretHex, n: c.n, height: c.height, address: c.address };
  }, link);
}

test('Send by message (default): card made in the browser, plain gift.zodl.com link, no X lookup, key service or sign-in', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const api = [];
  page.on('request', (r) => {
    const p = new URL(r.url()).pathname;
    if (p.startsWith('/api/')) api.push(p);
  });
  await page.goto('/s');
  await expect(page.locator('#mode-bearer')).toBeChecked();
  await expect(page.locator('#x-fields')).toBeHidden();
  await page.locator('#amount').fill('0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  await expect(page.locator('#result')).toBeHidden();
  await expect(page.locator('#bearer-warning')).toHaveText('Whoever has it can take the money. Use a DM, not a public post.');
  // Testnet: Details says how the friend opens it (in their browser, on this site); the Zodl paste lines are mainnet's.
  await expect(page.locator('#bearer-result .step-3 details.fold li:not([hidden])').first()).toHaveText('They open it in their browser and claim it on this site. No app needed.');
  await expect(page.locator('#bearer-result .step-3 li.mainnet-line').first()).toHaveJSProperty('hidden', true);
  await expect(page.locator('#bearer-result .made-by')).toContainText('Your browser made the card key');

  const link = await page.locator('#bearer-link').inputValue();
  expect(link).toMatch(/^https:\/\/gift\.zodl\.com\/#v=1&key=zgifttest1[02-9ac-hj-np-z]+&height=\d+&amount=0\.05$/);
  await toStep(page, 3);
  const scure = giftSecret(link, 't'); // 32 bytes, HRP zgifttest, decoded independently of packages/card
  const parsed = await wasmParse(page, link);
  expect(parsed.secretHex).toBe(scure.hex);
  expect(parsed.n).toBe('t');
  expect(String(parsed.height)).toBe(scure.height);
  await expect(page.locator('#bearer-address')).toHaveText(parsed.address);
  await expect(page.locator('#bearer-result .fund-amount')).toHaveText('0.0501');
  // The share button exists only where the browser has a share sheet. On testnet the step's primary is the copy of the
  // link for this site (no Zodl build opens the card, H1-F4); the gift.zodl.com form has no Copy there (design Z2 G4).
  const canShare = await page.evaluate(() => typeof navigator.share === 'function');
  expect(await page.locator('#share-link').isVisible()).toBe(canShare);
  await expect(page.locator('#bearer-actions #copy-bearer-here-2')).toHaveClass(/\bprimary\b/);
  await expect(page.locator('#bearer-link-row')).toBeHidden(); // no Copy for the Zodl form on testnet (design Z2 G4)
  await toStep(page, 2);
  await page.locator('#copy-bearer-address').click();
  expect(await clipboard(page)).toBe(parsed.address);

  // Regtest: the key's HRP follows the network.
  await toStep(page, 1);
  await page.locator('details:has(#network) summary').click();
  await page.locator('#network').selectOption('r');
  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  const reg = await page.locator('#bearer-link').inputValue();
  expect(reg).not.toBe(link);
  const regSecret = giftSecret(reg, 'r');
  expect((await wasmParse(page, reg)).secretHex).toBe(regSecret.hex);

  expect(api.filter((p) => !['/api/config', '/api/dev/tip'].includes(p))).toEqual([]);
  expect(problems).toEqual([]);
});

test('Send by message: native share sheet gets the link; switching modes hides the other result', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.addInitScript(() => {
    window.__shared = [];
    Object.defineProperty(navigator, 'share', { configurable: true, value: async (d) => void window.__shared.push(d) });
  });
  await page.goto('/s');
  await page.locator('#amount').fill('0.2');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  await toStep(page, 3);
  await page.locator('#bearer-result .step-3 details.fold summary').click(); // testnet: Share is with the Zodl form
  await expect(page.locator('#share-link')).toBeVisible();
  await page.locator('#share-link').click();
  const shared = await page.evaluate(() => window.__shared);
  expect(shared).toHaveLength(1);
  expect(shared[0].url).toBe(await page.locator('#bearer-link').inputValue());
  expect(shared[0].text).toContain(`change gift.zodl.com/ in the link to ${new URL(baseURL).host}/c`); // a testnet card (H1-F3)
  expect(shared[0].text).not.toContain('http');

  await toStep(page, 1);
  await page.locator('#mode-x').check();
  await expect(page.locator('#bearer-result')).toBeHidden();
  await expect(page.locator('#x-fields')).toBeVisible();
  // Post mode without a recipient: refused with a message, and waitMade fails fast on it.
  await page.locator('#make').click();
  await expect(waitMade(page)).rejects.toThrow("send form error: Enter who it's for");
  expect(problems).toEqual([]);
});

// ---- plain card links on /c and claiming in the browser (packages/engine) ----

/** A plain card link for 32 known bytes, built with @scure/base (independently of packages/card). */
/**
 * The address a gift link's key pays to, read by packages/card's WASM here in the test: a stand-in engine's new card must
 * carry its real address, because the claim page checks it against the link before money moves (G2 review).
 */
function cardAddress(link) {
  return cardWasm.parseLink(link).address;
}
const cardWasm = await import('../../packages/card/pkg/zcard.js');
await cardWasm.default({ module_or_path: readFileSync(new URL('../../packages/card/pkg/zcard_bg.wasm', import.meta.url)) });

function bearerFragment(network, byte = 7, amount = '0.25') {
  const key = bech32m.encode(HRP[network], bech32m.toWords(new Uint8Array(32).fill(byte)), 1000);
  return `v=1&key=${key}&height=3700000&amount=${amount}`;
}

test('plain card link on /c opens with no sign-in; claiming here is off without a light-wallet server', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const frag = bearerFragment('t');
  await page.goto(`/c#${frag}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#card')).toBeHidden(); // no sealed-card sign-in
  await expect(page.locator('#bearer-note')).toBeVisible();
  await expect(page.locator('#opened-as')).toContainText('The link says 0.25 testnet ZEC');
  await page.locator('#copy-gift').dispatchEvent('click');
  const gift = await clipboard(page);
  expect(gift).toBe(`https://gift.zodl.com/#${frag.replace('&amount=0.25', '')}&amount=0.25`);
  expect(giftSecret(gift).hex).toBe('07'.repeat(32));
  await expect(page.locator('#card-address')).toHaveText(/^utest1/);
  // The e2e dev server has no LIGHTWALLETD_URL: the section says why and offers no buttons.
  await expect(page.locator('#here-off')).toBeVisible();
  await expect(page.locator('#here-off')).toContainText('no Zcash network connection');
  await expect(page.locator('#here-actions')).toBeHidden();
  // D1/D3: where to get Zodl, and which wallets take the money (research 2026-12-11). The store links are for main-network
  // cards only: the store Zodl refuses a testnet card ("Wrong Network", H1 fix 17).
  await expect(page.locator('#get-zodl a').first()).toHaveAttribute('href', 'https://apps.apple.com/us/app/zodl-zcash-wallet/id1672392439');
  await expect(page.locator('#get-zodl a').nth(1)).toHaveAttribute('href', 'https://play.google.com/store/apps/details?id=co.electriccoin.zcash');
  await expect(page.locator('#get-zodl')).toBeHidden();
  await expect(page.locator('#zodl-testnet')).toBeAttached(); // in Details (design Z2): no Zodl step on testnet
  await expect(page.locator('#zodl-testnet')).not.toHaveAttribute('hidden', '');
  // The wallet list sits in the send form, which claiming-off does not offer; its words are there for when it is.
  await expect(page.locator('#wallets')).toContainText('Zodl, Vizor, Zingo, Zkool, Cake Wallet, Edge');
  await expect(page.locator('#wallets')).toContainText('Move it to Zodl first.');
  await expect(page.locator('#wallets')).toContainText("On testnet, use a testnet wallet's shielded address (utest1…).");
  await expect(page.locator('#wallets .mainnet-only').first()).toHaveAttribute('hidden', ''); // Zodl is not named for a testnet card
  await expect(page.locator('#send-to')).toHaveAttribute('placeholder', 'utest1…');
  expect(problems).toEqual([]);
});

test('money not confirmed yet, or not there yet: the page says to keep it open and press again (checking here is free)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true } });
  });
  // A stand-in claim engine: every scan answers with the balance set here; nothing reaches a light-wallet server.
  let balance = 100_000;
  await page.route('**/js/engine-worker.js', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `const sum = { balanceZats: ${balance}, spendableZats: 0, blocksToWait: 3, unsupportedOrchardZats: 0 };
      self.onmessage = ({ data: m }) => self.postMessage({ id: m.id, result: m.op === 'scan' ? sum : {} });`,
  }));
  await page.goto(`/c#${bearerFragment('t', 9)}`);
  await expect(page.locator('#here-actions')).toBeVisible();
  await page.locator('#pass-start').click();
  // A plain card: no reopen cost, so no stay-on-this-page tail (a sealed card gets sweepRefusalText's SEALED_STAY).
  await expect(page.locator('#here-error')).toHaveText('Not confirmed yet, so nothing moved. Try again in about 3 blocks (2 min).');
  await expect(page.locator('#pass-start')).toBeEnabled(); // pressing again re-checks from this page

  balance = 0;
  await page.goto('/');
  await page.goto(`/c#${bearerFragment('t', 9)}`);
  // An empty card offers only Check again (design Z2 recheck); a tap that came before the scan answered still refuses.
  await expect(page.locator('#opened-amount')).toHaveAttribute('data-state', 'unfunded');
  await expect(page.locator('#pass-start')).toBeHidden();
  await page.locator('#pass-start').dispatchEvent('click');
  await expect(page.locator('#here-error')).toContainText('Nothing has arrived on this card yet, so nothing moved.');
  await expect(page.locator('#here-error')).toContainText('Tap Check again in a few minutes.');
  expect(problems).toEqual([]);
});

test('an old card shows its amount before the scan ends; less than the link says waits for the end', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true } });
  });
  let early = 50_000_000;
  // The engine stand-in: "found", then a block report, then nothing until the page's test says `end`.
  await page.route('**/js/engine-worker.js', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `const sum = (z) => ({ balanceZats: z, spendableZats: z, sweepZats: z - 2000, feeZats: 2000, blocksToWait: 0, unsupportedOrchardZats: 0 });
      const end = new BroadcastChannel('end');
      self.onmessage = ({ data: m }) => {
        const reply = (o) => self.postMessage({ id: m.id, ...o });
        if (m.op !== 'scan') return reply({ result: {} });
        reply({ progress: { stage: 'found', summary: sum(${early}) } });
        reply({ progress: { stage: 'scanning', start: 1, height: 50, tip: 9000 } });
        end.onmessage = () => reply({ result: sum(60000000) });
      };`,
  }));
  const end = () => page.evaluate(() => new BroadcastChannel('end').postMessage(1));
  const row = page.locator('#opened-amount');
  await page.goto(`/c#${bearerFragment('t', 9)}`);
  await expect(row).toHaveAttribute('data-state', 'ready');
  await expect(row).toHaveAttribute('data-zats', '50000000');
  await expect(row).not.toContainText('Checking blocks'); // the rest of the scan does not write over the amount
  await expect(page.locator('#pass-start')).toBeEnabled();
  await end();
  await expect(row).toHaveAttribute('data-zats', '60000000'); // the whole scan has the last word

  early = 1_000; // a small first payment on a card whose link says more
  await page.goto('/');
  await page.goto(`/c#${bearerFragment('t', 9)}`);
  await expect(row).toContainText('Checking blocks');
  await expect(row).toHaveAttribute('data-state', 'checking');
  await end();
  await expect(row).toHaveAttribute('data-zats', '60000000');
  expect(problems).toEqual([]);
});

test('a sealed card, money not confirmed yet: pressing again re-checks from this page and never opens the card again (one relayer claim)', async ({ page, baseURL }) => {
  const card = await makeCard(page, { from: '' }); // no reclaim copy: the open is exactly one relayer claim
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  await claim.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true } });
  });
  await claim.route('**/js/engine-worker.js', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `const sum = { balanceZats: 100000, spendableZats: 0, blocksToWait: 3, unsupportedOrchardZats: 0 };
      self.onmessage = ({ data: m }) => self.postMessage({ id: m.id, result: m.op === 'scan' ? sum : {} });`,
  }));
  await claim.goto(card.sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#here-actions')).toBeVisible();
  for (let press = 1; press <= 2; press++) {
    await claim.locator('#here-error').evaluate((e) => { e.textContent = ''; });
    await claim.locator('#pass-start').click();
    // A sealed card adds why to stay on this page (reopening costs one of the card's few opens an hour).
    await expect(claim.locator('#here-error')).toHaveText('Not confirmed yet, so nothing moved. Try again in about 3 blocks (2 min). ' +
      'Try again from this page; reopening the link uses one of its few opens an hour.');
    await expect(claim.locator('#pass-start')).toBeEnabled();
  }
  expect(calls.filter((p) => p === '/api/near/claim')).toEqual(['/api/near/claim']); // the open only: re-checking is free
  expect(problems).toEqual([]);
});

test('plain card links: a mainnet card is not claimable here (testnet only); a damaged one is refused', async ({ page, request }) => {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true } });
  });
  await page.goto(`/c#${bearerFragment('m')}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#here-off')).toContainText('testnet only');
  await expect(page.locator('#here-actions')).toBeHidden();

  // Testnet with a (claimed) light-wallet server: the buttons are offered.
  await page.goto('/');
  await page.goto(`/c#${bearerFragment('t', 9)}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#here-actions')).toBeVisible();
  await expect(page.locator('#pass-start')).toBeEnabled();
  // A bad address is refused by the engine before anything touches the network.
  // The amount check right after opening reads the chain (this run's claimed server answers 502); wait for it first.
  await expect(page.locator('#opened-amount')).toContainText('could not read the Zcash network');
  // F3: in words, with a next step; no raw gRPC text.
  await expect(page.locator('#opened-amount')).toContainText('Tap Check again in a minute.');
  await expect(page.locator('#opened-amount')).not.toContainText('code:');
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill('tmBsTi2xWTjUdEXnuTceL7fecEQKeWaPDJd');
  const grpc = [];
  page.context().on('request', (r) => r.url().includes('/api/lightwalletd/') && grpc.push(r.url()));
  await page.locator('#send-go').click();
  // D2: the refusal says what the address is and the way out.
  await expect(page.locator('#here-error')).toContainText('This is a transparent address (it starts with t), which would make the money public');
  await expect(page.locator('#here-error')).toContainText('Or use Pass it on: it moves the money into a new card link that you can send on.'); // a testnet card (H1-F3)
  await expect(page.locator('#here-error')).not.toContainText('Zodl');
  await page.locator('#send-to').fill('hello');
  await page.locator('#send-go').click();
  await expect(page.locator('#here-error')).toContainText('This is not a testnet Zcash address. A shielded address starts with utest1.');
  expect(grpc).toEqual([]);

  // Damaged key (checksum): refused, nothing shown.
  const bad = bearerFragment('t').replace(/key=(z[a-z0-9]+)/, (_, k) => `key=${k.slice(0, -1)}${k.endsWith('q') ? 'p' : 'q'}`);
  await page.goto('/');
  await page.goto(`/c#${bad}`);
  await expect(page.locator('#bad-link')).toContainText("It's cut off or was changed."); // H1 fix 20
  await expect(page.locator('#opened')).toBeHidden();

  for (const p of ['/js/engine-worker.js', '/js/engine.js', '/lib/engine/zcard_engine.js', '/lib/engine/zcard_engine_bg.wasm']) {
    const r = await request.get(p);
    expect(r.status(), p).toBe(200);
    expect(r.headers()['content-security-policy']).toContain("script-src 'self' 'wasm-unsafe-eval'");
  }
  expect((await request.get('/lib/engine/zcard_engine_bg.wasm')).headers()['content-type']).toBe('application/wasm');
});

// ---- the send page's helpers that reach outside: the @handle lookup and the chain tip ----

test('@handle lookup busy or down: the page says so and offers the numeric id; a real unknown account still says Unknown', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devResolver: false, lookup: true } });
  });
  let answer = { status: 429, json: { error: 'rate_limited' } };
  await page.route('**/api/attestor/lookup*', (route) => (answer === 'down' ? route.abort() : route.fulfill(answer)));
  const DOWN = "Couldn't look up @handles just now. Try again in a minute.";
  await page.goto('/s');
  await page.locator('#mode-x').check();
  await page.locator('#to').fill('@alice');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toHaveText(DOWN);
  await page.locator('#amount').fill('0.1');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText(DOWN);
  for (const a of [{ status: 429, json: { error: 'lookup_monthly_cap_reached' } }, { status: 502, json: { error: 'x_lookup_failed' } }, 'down']) {
    answer = a;
    await page.locator('#to').fill(`@bob${a.status || ''}`);
    await page.locator('#to').blur();
    await expect(page.locator('#to-info')).toHaveText(DOWN);
  }
  // The reclaim field uses the same lookup.
  await page.locator('#from-open').click(); // signed out: the take-back field opens on request (design Z2 recheck 2)
  await page.locator('#from').fill('@carol');
  await page.locator('#from').blur();
  await expect(page.locator('#from-info')).toHaveText(DOWN);
  await expect(page.locator('#from-confirm-row')).toBeHidden();
  // An account X says does not exist is still "Unknown".
  answer = { status: 404, json: { error: 'no_such_account' } };
  await page.locator('#to').fill('@nobody_here');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toHaveText('No X account with that @handle. Check the spelling.');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText('No X account with that @handle. Check the spelling.'); // the field holds a @handle: say what is wrong with it
  // And a working lookup still resolves.
  answer = { status: 200, json: { id: '1234', handle: 'alice', created_at: '2015-01-01T00:00:00Z', followers: 10 } };
  await page.locator('#to').fill('@alice');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toContainText('✓ @alice · joined 2015 · 10 followers · X account #1234');
  expect(problems).toEqual([]);
});

/** A gRPC-web GetLatestBlock answer for `height` (BlockID field 1, varint), as the light-wallet server sends it. */
function tipFrame(height) {
  const v = [];
  for (let h = height; ; h = Math.floor(h / 128)) {
    if (h < 128) { v.push(h); break; }
    v.push((h % 128) | 0x80);
  }
  const msg = [0x08, ...v];
  return Buffer.from([0x00, 0, 0, 0, msg.length, ...msg, 0x80, 0, 0, 0, 15, ...Buffer.from('grpc-status:0\r\n')]);
}

/** /s with the live tip lookup on (no dev tip): `tip` answers GetLatestBlock (a height, 'fail' for 502), after `delayMs`. */
async function sendWithTip(page, { tip, delayMs = 0 }) {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devTip: false, lightwalletd: true } });
  });
  const answered = { at: 0 };
  await page.route('**/api/lightwalletd/**/GetLatestBlock', async (route) => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    answered.at = Date.now();
    if (tip === 'fail') return route.fulfill({ status: 502, json: { error: 'lightwalletd_unavailable' } }).catch(() => {});
    return route.fulfill({ status: 200, contentType: 'application/grpc-web+proto', body: tipFrame(tip) }).catch(() => {});
  });
  await page.goto('/s');
  await expect(page.locator('#height')).not.toHaveValue(''); // the page's script has run: its clock estimate or the tip is in
  return answered;
}

test('send page, live tip: a plausible tip sets the birthday; a failed or implausible one keeps the clock estimate', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const { safeBirthdayHeight } = await import('../js/util.js');
  // A tip at the clock's own pace (no back-off) is well within what the clock allows.
  const tip = safeBirthdayHeight('t', Date.now()) + 12_000;
  await sendWithTip(page, { tip });
  await expect(page.locator('#height-note')).toHaveText(`From the latest block (${tip}), 5 blocks back.`);
  await expect(page.locator('#height')).toHaveValue(String(tip - 5));

  // Far past any ceiling (a fixed offset from the clock estimate drifts under the ceiling within weeks).
  for (const bad of ['fail', 99_999_999]) {
    const p2 = await page.context().newPage();
    const answered = await sendWithTip(p2, { tip: bad });
    const clock = await p2.locator('#height').inputValue();
    await expect.poll(() => answered.at).toBeGreaterThan(0);
    await p2.waitForTimeout(300);
    await expect(p2.locator('#height')).toHaveValue(clock);
    await expect(p2.locator('#height-note')).toContainText(bad === 'fail' ? 'Estimated from the clock' : `latest block (${bad}) is further ahead than the clock allows, so this page kept the clock estimate`);
    expect(Math.abs(Number(clock) - safeBirthdayHeight('t', Date.now()))).toBeLessThan(5);
    await p2.close();
  }
  expect(problems).toEqual([]);
});

test('send page, live tip slower than 5 s: "Making card…" shows while waiting, the card uses the clock, the late tip leaves it alone and goes to the next card', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const { safeBirthdayHeight } = await import('../js/util.js');
  const tip = safeBirthdayHeight('t', Date.now()) + 12_000;
  const answered = await sendWithTip(page, { tip, delayMs: 7_000 });
  const clock = await page.locator('#height').inputValue();
  const note = await page.locator('#height-note').textContent();
  expect(note).toContain('Estimated from the clock');
  await page.locator('#amount').fill('0.05');
  const t0 = Date.now();
  await page.locator('#make').click();
  await expect(page.locator('#make')).toHaveText('Making card…');
  await waitMade(page, '#bearer-result');
  expect(Date.now() - t0).toBeLessThan(6_500);
  await expect(page.locator('#make')).toHaveText('Make card');
  expect(new URLSearchParams((await page.locator('#bearer-link').inputValue()).split('#')[1]).get('height')).toBe(clock);
  // The tip lands after the card was made: neither the field nor the note changes to describe another height.
  await expect.poll(() => answered.at, { timeout: 10_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  await expect(page.locator('#height')).toHaveValue(clock);
  await expect(page.locator('#height-note')).toHaveText(note);
  // The next card made on this page uses the tip that arrived late.
  await toStep(page, 1);
  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  await expect(page.locator('#height')).toHaveValue(String(tip - 5));
  await expect(page.locator('#height-note')).toHaveText(`From the latest block (${tip}), 5 blocks back.`);
  expect(new URLSearchParams((await page.locator('#bearer-link').inputValue()).split('#')[1]).get('height')).toBe(String(tip - 5));
  expect(problems).toEqual([]);
});

// ---- Pass it on: the new card's link is saved before money moves into it (stubbed claim engine) ----

test('Pass it on: no money moves until the new link is copied, shared or ticked; the new card survives a closed tab', async ({ context, page, baseURL }) => {
  const NEW = { link: `https://gift.zodl.com/#${bearerFragment('t', 12, '0.4999')}`, address: cardAddress(`https://gift.zodl.com/#${bearerFragment('t', 12, '0.4999')}`), amount: '0.4999' };
  const TXID = 'ab'.repeat(32);
  // A stand-in for the claim engine's Web Worker: same messages, no chain. Every op is reported to /api/lightwalletd/stub/.
  const worker = `
    const NEW = ${JSON.stringify(NEW)};
    self.onmessage = async ({ data: m }) => {
      await fetch('/api/lightwalletd/stub/' + m.op + (m.to ? '?to=' + encodeURIComponent(m.to) : ''), { method: 'POST' }).catch(() => {});
      const reply = (o) => self.postMessage({ id: m.id, ...o });
      if (m.op === 'scan') return reply({ result: { balanceZats: 50000000, spendableZats: 50000000, sweepZats: 49990000, feeZats: 10000, unsupportedOrchardZats: 0, blocksToWait: 0 } });
      if (m.op === 'passOnCard') return reply({ result: NEW });
      if (m.op === 'sweep') return reply({ result: { txid: '${TXID}', valueZats: 49990000, feeZats: 10000 } });
      if (m.op === 'status') return reply({ result: { confirmations: 10, height: 100, tip: 109 } });
      if (m.op === 'forget') return reply({ result: true });
      reply({ error: 'unknown op ' + m.op });
    };`;
  const ops = [];
  await context.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true, confirmPollMs: 200 } });
  });
  await context.route('**/js/engine-worker.js', (route) => route.fulfill({ contentType: 'text/javascript', body: worker }));
  await context.route('**/api/lightwalletd/stub/**', (route) => {
    const u = new URL(route.request().url());
    ops.push({ op: u.pathname.split('/').pop(), ...(u.searchParams.get('to') ? { to: u.searchParams.get('to') } : {}) });
    return route.fulfill({ json: {} });
  });
  const old = bearerFragment('t', 11);
  const problems = guard(page, baseURL);

  await page.goto(`/c#${old}`);
  await expect(page.locator('#here-actions')).toBeVisible();
  await expect(page.locator('#new-card')).toBeHidden();
  await page.locator('#pass-start').click();
  // First tap: the new card is made and shown; the money has not moved.
  await expect(page.locator('#new-card')).toHaveAttribute('data-link', NEW.link);
  await expect(page.locator('#new-link')).toHaveValue(NEW.link);
  // The new card receives the whole sweep (0.4999 face + 0.0001 reserve), and the text says so.
  await expect(page.locator('#new-total')).toHaveText('0.5'); // the new card's 0.4999 plus the fee reserve for its claim
  await expect(page.locator('#new-amount')).toHaveText('0.4999');
  await expect(page.locator('#pass-start')).toHaveText('Move the money into the new card');
  await expect(page.locator('#pass-start')).toBeDisabled();
  await expect(page.locator('#new-saved')).not.toBeChecked();
  await expect(page.locator('#here-balance')).toHaveText("The card holds 0.5 testnet ZEC. Will move 0.4999 (after the 0.0001 network fee) once the new card's link is saved.");
  await page.waitForTimeout(300);
  expect(ops.map((o) => o.op)).not.toContain('sweep');
  await expect(page.locator('#tx')).toBeHidden();
  expect(problems).toEqual([]);

  // The tab is closed before the link was saved. The old link, opened again in this browser, shows the same new card.
  await page.close();
  const again = await context.newPage();
  const problems2 = guard(again, baseURL);
  await again.goto(`/c#${old}`);
  await expect(again.locator('#new-card')).toHaveAttribute('data-link', NEW.link);
  await expect(again.locator('#new-card-restored')).toHaveText('This browser made this new card earlier, to pass the card on, and did not start moving the money into it.');
  await expect(again.locator('#pass-start')).toHaveText('Move the money into the new card');
  await expect(again.locator('#pass-start')).toBeDisabled();
  // The tick by hand (for a browser that cannot copy) enables the move; untick and it is off again.
  await again.locator('#new-saved').check();
  await expect(again.locator('#pass-start')).toBeEnabled();
  await again.locator('#new-saved').uncheck();
  await expect(again.locator('#pass-start')).toBeDisabled();
  // Copy saves it (on testnet the Zodl form's Copy is in Details).
  await again.locator('#opened-fold > summary').click();
  await again.locator('#copy-new').click();
  expect(await clipboard(again)).toBe(NEW.link);
  await expect(again.locator('#new-saved')).toBeChecked();
  await expect(again.locator('#pass-start')).toBeEnabled();
  expect(ops.map((o) => o.op)).not.toContain('sweep');
  await again.locator('#pass-start').click();
  await expect(again.locator('#tx')).toHaveAttribute('data-txid', TXID);
  await expect(again.locator('#tx-line')).toContainText('0.4999 testnet ZEC is in the new card');
  await expect(again.locator('#new-saved-row')).toBeHidden();
  // One new card in all, and the money went to it.
  expect(ops.filter((o) => o.op === 'passOnCard')).toHaveLength(1);
  expect(ops.filter((o) => o.op === 'sweep')).toEqual([{ op: 'sweep', to: NEW.address }]);
  await expect(again.locator('#step-confirm')).toHaveAttribute('data-state', 'done');
  expect(problems2).toEqual([]);
});

test('Pass it on: the native share sheet also counts as saving the new link', async ({ context, page, baseURL }) => {
  const NEW = { link: `https://gift.zodl.com/#${bearerFragment('t', 14, '0.1')}`, address: cardAddress(`https://gift.zodl.com/#${bearerFragment('t', 14, '0.1')}`), amount: '0.1' };
  const worker = `
    self.onmessage = ({ data: m }) => {
      const reply = (o) => self.postMessage({ id: m.id, ...o });
      if (m.op === 'scan') return reply({ result: { balanceZats: 20000000, spendableZats: 20000000, sweepZats: 19990000, feeZats: 10000, unsupportedOrchardZats: 0, blocksToWait: 0 } });
      if (m.op === 'passOnCard') return reply({ result: ${JSON.stringify(NEW)} });
      reply({ error: 'build: stub stops here' });
    };`;
  await context.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true } });
  });
  await context.route('**/js/engine-worker.js', (route) => route.fulfill({ contentType: 'text/javascript', body: worker }));
  await page.addInitScript(() => {
    window.__shared = [];
    Object.defineProperty(navigator, 'share', { configurable: true, value: async (d) => void window.__shared.push(d) });
  });
  const problems = guard(page, baseURL);
  await page.goto(`/c#${bearerFragment('t', 13)}`);
  await page.locator('#pass-start').click();
  await expect(page.locator('#pass-start')).toBeDisabled();
  await page.locator('#share-new').click();
  expect((await page.evaluate(() => window.__shared))[0].url).toBe(NEW.link);
  await expect(page.locator('#new-saved')).toBeChecked();
  await expect(page.locator('#pass-start')).toBeEnabled();
  // A failure after the link is saved leaves the move on offer, and says to keep the new link.
  await page.locator('#pass-start').click();
  await expect(page.locator('#here-error')).toContainText('stub stops here');
  // Nothing was broadcast (no 'broadcasting' step), so nothing is in the new card; its saved link stays for the next try.
  await expect(page.locator('#here-error')).toContainText('Nothing has moved into the new card yet. Its link stays the same: the next try moves the money into it.');
  await expect(page.locator('#new-card')).toBeVisible();
  await expect(page.locator('#pass-start')).toBeEnabled();
  expect(problems).toEqual([]);
  // Opened again in this browser: the kept card says a move into it was started.
  const again = await context.newPage();
  await again.goto(`/c#${bearerFragment('t', 13)}`);
  await expect(again.locator('#new-card')).toHaveAttribute('data-link', NEW.link);
  await expect(again.locator('#new-card-restored')).toContainText('started moving the money into it. If that move went through, the money is in this new card.');
});

test('Pass it on, then Send to my address: the unused new card is not shown as holding money, and a failed send does not point at it', async ({ context, page, baseURL }) => {
  const NEW = { link: `https://gift.zodl.com/#${bearerFragment('t', 16, '0.4999')}`, address: cardAddress(`https://gift.zodl.com/#${bearerFragment('t', 16, '0.4999')}`), amount: '0.4999' };
  const TXID = 'cd'.repeat(32);
  // Stand-in engine worker; a send to an address containing "fail" is refused by the network.
  const worker = `
    self.onmessage = ({ data: m }) => {
      const reply = (o) => self.postMessage({ id: m.id, ...o });
      if (m.op === 'checkAddress') return reply({ result: true });
      if (m.op === 'scan') return reply({ result: { balanceZats: 50000000, spendableZats: 50000000, sweepZats: 49990000, feeZats: 10000, unsupportedOrchardZats: 0, blocksToWait: 0 } });
      if (m.op === 'passOnCard') return reply({ result: ${JSON.stringify(NEW)} });
      if (m.op === 'sweep') return m.to.includes('fail') ? reply({ error: 'server: transaction rejected (-25): the network server refused it' }) : reply({ result: { txid: '${TXID}', valueZats: 49990000, feeZats: 10000 } });
      if (m.op === 'status') return reply({ result: { confirmations: 10, height: 100, tip: 109 } });
      if (m.op === 'forget') return reply({ result: true });
      reply({ error: 'unknown op ' + m.op });
    };`;
  await context.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true, confirmPollMs: 200 } });
  });
  await context.route('**/js/engine-worker.js', (route) => route.fulfill({ contentType: 'text/javascript', body: worker }));
  const problems = guard(page, baseURL);
  const old = bearerFragment('t', 15);
  await page.goto(`/c#${old}`);
  // Tap 1 of Pass it on: the new card is made and kept, no money moves.
  await page.locator('#pass-start').click();
  await expect(page.locator('#new-card')).toHaveAttribute('data-link', NEW.link);
  // The user goes back to the choices and switches to Send; the first send fails: the error does not send them to the
  // unused new card.
  await page.locator('#here-back').click();
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill('utest1failaddress');
  await page.locator('#send-go').click();
  await expect(page.locator('#here-error')).toContainText('the network server refused it');
  await expect(page.locator('#here-error')).not.toContainText('new card');
  // The second send goes through: the new card that never got money is gone from the page and from this browser.
  await page.locator('#send-to').fill('utest1myownaddress');
  await page.locator('#send-go').click();
  await expect(page.locator('#tx')).toHaveAttribute('data-txid', TXID);
  await expect(page.locator('#tx-line')).toContainText('0.4999 testnet ZEC is in your wallet');
  await expect(page.locator('#new-card')).toBeHidden();
  await expect(page.locator('#new-card-restored')).toBeHidden();
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('zecdrop-pass-on:')))).toEqual([]);
  await expect(page.locator('#step-confirm')).toHaveAttribute('data-state', 'done');
  expect(problems).toEqual([]);
  const again = await context.newPage();
  await again.goto(`/c#${old}`);
  await expect(again.locator('#here-actions')).toBeVisible();
  await expect(again.locator('#new-card')).toBeHidden();
});

// ---- claiming here when things go wrong (F3-F7): the light-wallet server down or silent, broadcasts lost or refused,
// sweeps that never confirm, cards that are empty or not confirmed. A scripted stand-in replaces the engine's worker
// (page side only), so each case is exact; the real engine runs where a server failure is enough. ----

/**
 * Replaces the claim engine's Web Worker with a scripted stand-in. `script` maps an op to its answers, one per call
 * (the last repeats): { result } | { error } | { hang: true }, with `progress` events first. A page can override an
 * op's answer later with window.__answers[op] (for status: { byTxid: { <txid>: answer }, default: answer }).
 * Calls are recorded in window.__engineCalls, workers counted in window.__workers.
 */
async function stubEngine(page, script) {
  await page.addInitScript((script) => {
    window.__engineCalls = [];
    window.__answers = {};
    window.__workers = 0;
    const counts = {};
    window.Worker = class {
      constructor() {
        window.__workers++;
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(m) {
        window.__engineCalls.push({ op: m.op, txid: m.txid, to: m.to });
        let a = window.__answers[m.op];
        if (a?.byTxid) a = a.byTxid[m.txid] ?? a.default;
        if (!a) {
          const list = script[m.op] || [{ result: true }];
          counts[m.op] = (counts[m.op] ?? 0) + 1;
          a = list[Math.min(counts[m.op], list.length) - 1];
        }
        if (a.hang) return;
        const send = (data) => setTimeout(() => this.onmessage?.({ data: { id: m.id, ...data } }), a.delay ?? 5);
        for (const p of a.progress ?? []) send({ progress: p });
        send(a.error ? { error: a.error } : { result: a.result });
      }
      terminate() {}
    };
  }, script);
}

/** /api/config with a light-wallet server, a fast confirmation poll and optional engine deadlines. */
async function claimConfig(page, extra = {}) {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true, confirmPollMs: 30, ...extra } });
  });
}

const TIP = 3_700_100;
/** A scan summary (packages/engine Summary): a funded, confirmed card unless overridden. */
const summary = (o = {}) => ({
  network: 'testnet', birthday: 3_700_000, tip: TIP, balanceZats: 25_010_000, spendableZats: 25_010_000, pendingZats: 0,
  notes: 1, spendableNotes: 1, unsupportedOrchardZats: 0, spentZats: 0, lastSpentHeight: null, spentBy: [],
  tipTime: Math.floor(Date.now() / 1000) - 30, minConfirmations: 10, blocksToWait: 0, feeZats: 10_000, sweepZats: 25_000_000,
  passOnFaceZats: 24_990_000, ...o,
});
const CLAIMED = summary({ balanceZats: 0, spendableZats: 0, spendableNotes: 0, notes: 0, sweepZats: 0, feeZats: 0, passOnFaceZats: null,
  spentZats: 25_010_000, lastSpentHeight: TIP - 2, spentBy: [{ txid: 'ff'.repeat(32), height: TIP - 2 }] });
const NEW_CARD = { link: `https://gift.zodl.com/#${bearerFragment('t', 3, '0.2499')}`, address: cardAddress(`https://gift.zodl.com/#${bearerFragment('t', 3, '0.2499')}`), amount: '0.2499' };
const TX_A = 'aa'.repeat(32);
const TX_B = 'bb'.repeat(32);
/** A sweep's events up to the broadcast, then `end` ({ error } or nothing for a result). */
const sweepAnswer = (txid, end = {}) => ({
  progress: [
    { stage: 'proving', spends: 1 }, { stage: 'proved', txid },
    { stage: 'broadcasting', txid, targetHeight: TIP + 1, expiryHeight: TIP + 41, valueZats: 25_000_000 },
  ],
  ...(end.error ? end : { result: { txid, feeZats: 10_000, valueZats: 25_000_000, spends: 1, targetHeight: TIP + 1, expiryHeight: TIP + 41 } }),
});
const LOST_ANSWER = "server: SendTransaction: code: 'Unknown error', message: \"JS API error: TypeError: network error\"";
const SPEND_CONFLICT = 'server: transaction rejected (-25): transaction rejected because another transaction in the mempool has already spent some of its inputs';
const unmined = (tip = TIP) => ({ result: { height: null, tip, confirmations: 0 } });

/** Pass it on in its two taps (the money moves only once the new card's link is saved): make the card, tick saved, move. */
async function passOnAndMove(page) {
  await page.locator('#pass-start').click();
  await expect(page.locator('#new-card')).toBeVisible();
  await page.locator('#new-saved').check();
  await page.locator('#pass-start').click();
}

/** The opened card's line under the heading once it can move (the heading carries the amount, after the fee). */
const FEE_LINE = 'On the Zcash network. Ready to move. The 0.0001 testnet ZEC network fee is already taken off.';

async function openStubbedCard(page, byte) {
  await page.goto(`/c#${bearerFragment('t', byte)}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#opened-amount')).not.toContainText('checking');
}

test('lost broadcast answer, then a retry refused as a conflict with it: never "nothing moved", the new card stays, and the first try shows once mined (F3/F4/F6)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await claimConfig(page);
  await stubEngine(page, {
    scan: [{ result: summary() }],
    passOnCard: [{ result: NEW_CARD }],
    sweep: [sweepAnswer(TX_A, { error: LOST_ANSWER }), sweepAnswer(TX_B, { error: SPEND_CONFLICT })],
    status: [unmined()],
  });
  await openStubbedCard(page, 11);
  await expect(page.locator('#opened-amount')).toHaveText(FEE_LINE);
  await expect(page.locator('#opened-display')).toHaveText('0.25'); // what a claim gives, after the network fee (design Z2 recheck 2)
  // The amount is said once on the screen: the heading. No Amount row repeating it, no balance in the fee line (Z2 G6).
  await expect(page.locator('#title')).toHaveText('0.25 testnet ZEC is yours');
  await expect(page.locator('#amount-row')).toBeHidden();
  expect((await page.locator('main').innerText()).match(/\b0\.25\d*\b/g)).toEqual(['0.25']);
  await passOnAndMove(page);
  const err = page.locator('#here-error');
  await expect(err).toBeVisible();
  await expect(err).toContainText('It may still go through, with the money on its way into the new card above.');
  await expect(err).toContainText('Keep the new card link above until this page shows the result: if the money moved, it is there.');
  await expect(err).not.toContainText(/othing moved|code:|SendTransaction/);
  await expect(page.locator('#new-card')).toBeVisible();
  const link = await page.locator('#new-link').inputValue();
  // The page watches the first try; a retry is allowed and lands in the same new card.
  await expect(page.locator('#tx-line')).toContainText('Checking whether this transaction reached the network');
  await expect(page.locator('#pass-start')).toBeEnabled();
  await page.locator('#pass-start').click();
  await expect(err).toContainText('An earlier try from this page may already have moved the money into the new card above.');
  await expect(err).toContainText('Keep the new card link above');
  await expect(err).not.toContainText(/Someone else|othing moved|Another claim/);
  await expect(page.locator('#new-card')).toBeVisible();
  expect(await page.locator('#new-link').inputValue()).toBe(link);
  // The first try reaches a block: the page shows it as the result.
  await page.evaluate(([a, tip]) => {
    window.__answers.status = { byTxid: { [a]: { result: { height: tip + 1, tip: tip + 3, confirmations: 3 } } }, default: { result: { height: null, tip: tip + 3, confirmations: 0 } } };
  }, [TX_A, TIP]);
  await expect(page.locator('#tx')).toHaveAttribute('data-txid', TX_A);
  await expect(page.locator('#tx-line')).toHaveText('0.25 testnet ZEC is in the new card. The old link is empty.');
  await expect(page.locator('#tx-title')).toHaveText('3 of 10 confirmations');
  await expect(page.locator('#confirmations')).toContainText(`In block ${TIP + 1}.`);
  // The confirmations row sits in the new card's ticket while the new card shows (design Z2 recheck).
  await expect(page.locator('#new-card #tx-wait')).toBeVisible();
  await expect(page.locator('#new-card #tx-title')).toHaveText('3 of 10 confirmations');
  await expect(err).toBeHidden();
  await expect(page.locator('#here-actions')).toBeHidden();
  const calls = await page.evaluate(() => window.__engineCalls);
  expect(calls.filter((c) => c.op === 'passOnCard')).toHaveLength(1);
  expect(calls.filter((c) => c.op === 'sweep').map((c) => c.to)).toEqual([NEW_CARD.address, NEW_CARD.address]);
  expect(problems).toEqual([]);
});

test('lost broadcast answer, then the retry\'s scan finds the first try in a block: the result shows, and the Amount row does not warn the person about their own claim (F3/F7)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await claimConfig(page);
  const minedOurs = summary({ balanceZats: 0, spendableZats: 0, spendableNotes: 0, notes: 0, sweepZats: 0, feeZats: 0, passOnFaceZats: null,
    spentZats: 25_010_000, lastSpentHeight: TIP + 1, tip: TIP + 2, spentBy: [{ txid: TX_A, height: TIP + 1 }] });
  await stubEngine(page, {
    scan: [{ result: summary() }, { result: summary() }, { result: minedOurs }],
    sweep: [sweepAnswer(TX_A, { error: LOST_ANSWER })],
    status: [unmined()],
  });
  await openStubbedCard(page, 21);
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill((await page.locator('#card-address').textContent()).trim());
  await page.locator('#send-go').click();
  await expect(page.locator('#here-error')).toContainText('It may still go through, with the money on its way to your address.');
  await page.locator('#send-go').click();
  await expect(page.locator('#tx')).toHaveAttribute('data-txid', TX_A);
  await expect(page.locator('#tx-line')).toHaveText('0.25 testnet ZEC is in your wallet. This card is now empty.');
  await expect(page.locator('#opened-amount')).toHaveText('Moved out by your claim on this page.');
  await expect(page.locator('#amount-warn')).toBeHidden();
  await expect(page.locator('#here-error')).toBeHidden();
  expect((await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'sweep')).toHaveLength(1);
  expect(problems).toEqual([]);
});

test('a refused broadcast with nothing of ours out: "another transaction is moving it", the unfunded new card goes; once that claim is in a block, the card reads claimed (F4/F6/F7)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await claimConfig(page);
  await stubEngine(page, {
    scan: [{ result: summary() }, { result: summary() }, { result: summary() }, { result: summary() }, { result: CLAIMED }],
    passOnCard: [{ result: NEW_CARD }],
    sweep: [sweepAnswer(TX_A, { error: SPEND_CONFLICT })],
    status: [unmined()],
  });
  await openStubbedCard(page, 12);
  await passOnAndMove(page);
  const err = page.locator('#here-error');
  await expect(err).toContainText("This card's money is already being moved by another transaction (from an earlier visit to this page, the sender taking it back, or someone else with the link). Nothing moved from this try.");
  await expect(err).toContainText('Nothing was moved into the new card that was shown, so do not send its link.');
  await expect(err).not.toContainText('Someone else claimed');
  await expect(page.locator('#new-card')).toBeHidden();
  await expect(page.locator('#opened-amount')).toContainText('another transaction is already moving it');
  await expect(page.locator('#pass-start')).toBeEnabled();
  // A minute later the other claim is in a block: already claimed, nothing to redeem or move, no "keep the new card".
  await page.locator('#pass-start').click();
  await expect(err).toContainText('This card was already claimed');
  await expect(err).toContainText('ask the sender');
  await expect(err).not.toContainText('Keep the new card');
  await expect(page.locator('#opened-amount')).toHaveText(/^The money has left this card/);
  for (const id of ['#copy-gift', '#here-actions', '#zodl-steps', '#new-card']) await expect(page.locator(id)).toBeHidden();
  expect((await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'sweep')).toHaveLength(1);
  expect(problems).toEqual([]);
});

test('a pass-on refused as a conflict hides the new card: Pass it on starts over, and its card needs saving again before money moves (F9)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await claimConfig(page);
  await stubEngine(page, {
    scan: Array.from({ length: 6 }, () => ({ result: summary() })),
    passOnCard: [{ result: NEW_CARD }],
    sweep: [sweepAnswer(TX_A, { error: SPEND_CONFLICT })],
    status: [unmined()],
  });
  await openStubbedCard(page, 13);
  await passOnAndMove(page);
  const err = page.locator('#here-error');
  await expect(err).toContainText('Nothing was moved into the new card that was shown, so do not send its link.');
  await expect(page.locator('#new-card')).toBeHidden();
  // The button no longer names a card that is not on screen, and the save tick is gone with the card.
  await expect(page.locator('#pass-start')).toHaveText('Pass it on');
  await expect(page.locator('#pass-start')).toBeEnabled();
  await expect(page.locator('#new-saved-row')).toBeHidden();
  await expect(page.locator('#new-saved')).not.toBeChecked();
  const kept = await page.evaluate(() => Object.entries(localStorage).find(([k]) => k.startsWith('zecdrop-pass-on:'))?.[1]);
  expect(JSON.parse(kept)).toMatchObject({ saved: false, moveStarted: false }); // a reload does not say money may be in it
  // One tap shows the same card again and waits for its link to be saved: no money moves on that tap.
  const link = await page.locator('#new-link').inputValue();
  await page.locator('#pass-start').click();
  await expect(page.locator('#new-card')).toBeVisible();
  await expect(page.locator('#new-link')).toHaveValue(link);
  await expect(page.locator('#pass-start')).toHaveText('Move the money into the new card');
  await expect(page.locator('#pass-start')).toBeDisabled();
  expect((await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'sweep')).toHaveLength(1);
  expect(problems).toEqual([]);
});

test('a broadcast refused by the site\'s rate limit is not "may still go through": nothing moved, nothing is watched, Send works again (F9)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await claimConfig(page);
  await stubEngine(page, {
    scan: [{ result: summary() }],
    sweep: [sweepAnswer(TX_A, { error: "server: SendTransaction: code: 'The service is currently unavailable', message: \"local_rate_limited\"" })],
  });
  await openStubbedCard(page, 14);
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill((await page.locator('#card-address').textContent()).trim());
  await page.locator('#send-go').click();
  const err = page.locator('#here-error');
  await expect(err).toHaveText("This site's connection to the Zcash network is busy. Nothing moved. Try again in a minute.");
  await expect(page.locator('#send-go')).toBeEnabled();
  await expect(page.locator('#tx')).toBeHidden();
  await page.waitForTimeout(300); // the confirmation poll runs every 30 ms here: none may start
  expect((await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'status')).toHaveLength(0);
  expect(problems).toEqual([]);
});

test('a refusal for another reason (Zebra answers -25 for all) is not called a race: the money is still on the card (F4)', async ({ page, baseURL }) => {
  await claimConfig(page);
  await stubEngine(page, {
    scan: [{ result: summary() }],
    sweep: [sweepAnswer(TX_A, { error: 'server: transaction rejected (-25): best chain tip has reached transaction expiry height' })],
  });
  await openStubbedCard(page, 13);
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill((await page.locator('#card-address').textContent()).trim());
  await page.locator('#send-go').click();
  const err = page.locator('#here-error');
  await expect(err).toHaveText('The Zcash network refused this transaction because it expired before reaching a block. Nothing moved: the money is still on this card. Try again in a minute.');
  await expect(page.locator('#send-go')).toBeEnabled();
  await expect(page.locator('#opened-amount')).toHaveText(FEE_LINE);
  await expect(page.locator('#opened-display')).toHaveText('0.25'); // what a claim gives, after the network fee (design Z2 recheck 2)
});

test('a sweep the server took but that never confirms: dropped when another claim is in a block; expired with a retry into the same new card while the money is still there (F3/F4/F6/F7)', async ({ page, browser, baseURL }) => {
  const problems = guard(page, baseURL);
  await claimConfig(page);
  // Dropped: our transaction is unknown three blocks on, and the card was spent by someone else's.
  await stubEngine(page, {
    scan: [{ result: summary() }, { result: summary() }, { result: summary() }, { result: CLAIMED }],
    passOnCard: [{ result: NEW_CARD }],
    sweep: [sweepAnswer(TX_A)],
    status: [unmined(TIP), unmined(TIP), unmined(TIP + 4)],
  });
  await openStubbedCard(page, 14);
  await passOnAndMove(page);
  await expect(page.locator('#tx-line')).toHaveText('0.25 testnet ZEC is moving into the new card. Keep the old link until the first block.');
  const err = page.locator('#here-error');
  await expect(err).toHaveText('Another claim of this card (the sender taking it back, or someone else with the link) was confirmed first. Your transaction was dropped, so nothing reached the new card: do not send its link.');
  await expect(page.locator('#new-card')).toBeHidden();
  await expect(page.locator('#tx')).toBeHidden();
  await expect(page.locator('#tx-line')).not.toContainText('now empty');
  await expect(page.locator('#step-confirm')).toHaveAttribute('data-state', 'failed');
  expect(problems).toEqual([]);

  // Expired: the chain is past the sweep's expiry height, it is not mined, and the card still holds the money.
  const p2 = await browser.newPage();
  await p2.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  await claimConfig(p2);
  await stubEngine(p2, {
    scan: [{ result: summary() }, { result: summary() }, { result: summary() }, { result: summary({ tip: TIP + 42 }) }],
    passOnCard: [{ result: NEW_CARD }],
    sweep: [sweepAnswer(TX_A), sweepAnswer(TX_B)],
    status: [unmined(TIP + 42)],
  });
  await openStubbedCard(p2, 15);
  await passOnAndMove(p2);
  await expect(p2.locator('#here-error')).toHaveText('The transaction expired without going through. Nothing moved: the money is still on this card. Try again. The new card link above stays the same: a new try moves the money into it.');
  await expect(p2.locator('#tx')).toBeHidden();
  await expect(p2.locator('#here-actions')).toBeVisible();
  await expect(p2.locator('#pass-start')).toBeEnabled();
  await expect(p2.locator('#new-card')).toBeVisible();
  const link = await p2.locator('#new-link').inputValue();
  await p2.evaluate(() => { window.__answers.status = { result: { height: null, tip: 3_700_100, confirmations: 0 } }; });
  await p2.locator('#pass-start').click();
  await expect(p2.locator('#tx')).toHaveAttribute('data-txid', TX_B);
  expect(await p2.locator('#new-link').inputValue()).toBe(link);
  const calls = await p2.evaluate(() => window.__engineCalls);
  expect(calls.filter((c) => c.op === 'passOnCard')).toHaveLength(1);
  await p2.close();
});

test('two tabs on one card: a move into the new card started in the other tab is known here, so this tab\'s conflict never says to drop that card (F9)', async ({ context, baseURL }) => {
  // Tab A makes the new card and saves its link.
  const a = await context.newPage();
  await claimConfig(a);
  await stubEngine(a, { scan: [{ result: summary() }], passOnCard: [{ result: NEW_CARD }], sweep: [{ hang: true }] });
  await openStubbedCard(a, 29);
  await a.locator('#pass-start').click();
  await expect(a.locator('#new-card')).toBeVisible();
  await a.locator('#new-saved').check();
  // Tab B opens the same card: it shows A's new card, no move started yet.
  const b = await context.newPage();
  const problems = guard(b, baseURL);
  await claimConfig(b);
  await stubEngine(b, { scan: [{ result: summary() }], sweep: [sweepAnswer(TX_B, { error: SPEND_CONFLICT })] });
  await openStubbedCard(b, 29);
  await expect(b.locator('#new-card-restored')).toContainText('did not start moving the money into it');
  await expect(b.locator('#new-link')).toHaveValue(NEW_CARD.link);
  // A starts the move (its sweep is proving); then B taps Move too and meets A's transaction as a conflict.
  await a.locator('#pass-start').click();
  await expect.poll(() => b.evaluate(() => Object.values(localStorage).some((v) => JSON.parse(v).moveStarted === true))).toBe(true);
  await b.locator('#pass-start').click();
  const err = b.locator('#here-error');
  await expect(err).toContainText('keep its link');
  await expect(err).not.toContainText('do not send its link');
  await expect(b.locator('#new-card')).toBeVisible();
  // B's own writes keep the started move on record for a later visit.
  await b.locator('#new-saved').uncheck();
  await b.locator('#new-saved').check();
  expect(await b.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('zecdrop-pass-on:')).map(([, v]) => JSON.parse(v).moveStarted))).toEqual([true]);
  expect(problems).toEqual([]);
});

test('two tabs on one card: a tab with no new card yet takes up the card the other tab starts moving money into, and never makes a second one (F10)', async ({ context, baseURL }) => {
  // Tab B opens the card first: no new card anywhere yet.
  const b = await context.newPage();
  const problems = guard(b, baseURL);
  await claimConfig(b);
  const OTHER = { ...NEW_CARD, link: `https://gift.zodl.com/#${bearerFragment('t', 4, '0.2499')}`, address: cardAddress(`https://gift.zodl.com/#${bearerFragment('t', 4, '0.2499')}`) };
  await stubEngine(b, { scan: [{ result: summary() }], passOnCard: [{ result: OTHER }], sweep: [sweepAnswer(TX_B, { error: SPEND_CONFLICT })] });
  await openStubbedCard(b, 52);
  await expect(b.locator('#new-card')).toBeHidden();
  // Tab A opens it too, makes the new card and starts moving the money into it (its proof is still running).
  const a = await context.newPage();
  await claimConfig(a);
  await stubEngine(a, { scan: [{ result: summary() }], passOnCard: [{ result: NEW_CARD }], sweep: [{ hang: true }] });
  await openStubbedCard(a, 52);
  await passOnAndMove(a);
  // B learns it from the storage event: it shows A's card and that a move into it started, as a reload would.
  await expect(b.locator('#new-card')).toBeVisible();
  await expect(b.locator('#new-link')).toHaveValue(NEW_CARD.link);
  await expect(b.locator('#new-card-restored')).toContainText('started moving the money into it');
  // Moving from B meets A's transaction: the advice is to keep that card's link, and no other card was made.
  await b.locator('#pass-start').click();
  await expect(b.locator('#here-error')).toContainText('keep its link');
  await expect(b.locator('#here-error')).not.toContainText('do not send its link');
  expect((await b.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'passOnCard')).toEqual([]);
  const kept = await b.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('zecdrop-pass-on:')).map(([, v]) => JSON.parse(v)));
  expect(kept.map((k) => [k.link, k.moveStarted])).toEqual([[NEW_CARD.link, true]]);
  expect(problems).toEqual([]);
});

test('two tabs on one card: Pass it on takes up the new card the other tab made since this one opened, instead of minting another over it (F10)', async ({ context, baseURL }) => {
  const b = await context.newPage();
  const problems = guard(b, baseURL);
  await claimConfig(b);
  await stubEngine(b, { scan: [{ result: summary() }], passOnCard: [{ result: { ...NEW_CARD, link: `https://gift.zodl.com/#${bearerFragment('t', 4, '0.2499')}` } }] });
  await openStubbedCard(b, 53);
  const a = await context.newPage();
  await claimConfig(a);
  await stubEngine(a, { scan: [{ result: summary() }], passOnCard: [{ result: NEW_CARD }] });
  await openStubbedCard(a, 53);
  await a.locator('#pass-start').click();
  await expect(a.locator('#new-card')).toBeVisible();
  // No move started, so no storage event reached B; its tap reads what this browser keeps before making a card.
  await b.locator('#pass-start').click();
  await expect(b.locator('#new-link')).toHaveValue(NEW_CARD.link);
  await expect(b.locator('#new-card-restored')).toContainText('did not start moving the money into it');
  await expect(b.locator('#pass-start')).toHaveText('Move the money into the new card');
  await expect(b.locator('#pass-start')).toBeDisabled(); // its link is not saved yet
  expect((await b.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'passOnCard')).toEqual([]);
  const links = await b.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('zecdrop-pass-on:')).map(([, v]) => JSON.parse(v).link));
  expect(links).toEqual([NEW_CARD.link]);
  expect(problems).toEqual([]);
});

test('two tabs on one card: a card the other tab keeps while this tab is making its own is taken up after the mint, never overwritten (F10 review)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await claimConfig(page);
  const OTHER = { ...NEW_CARD, link: `https://gift.zodl.com/#${bearerFragment('t', 5, '0.2499')}`, address: cardAddress(`https://gift.zodl.com/#${bearerFragment('t', 5, '0.2499')}`) };
  await stubEngine(page, { scan: [{ result: summary() }], passOnCard: [{ result: NEW_CARD, delay: 1500 }] });
  await openStubbedCard(page, 57);
  await page.locator('#pass-start').click();
  await expect.poll(() => page.evaluate(() => window.__engineCalls.some((c) => c.op === 'passOnCard'))).toBe(true);
  // While this tab's mint runs (busy: it ignores storage events), another tab of this browser keeps its own new card and
  // starts moving the money into it. Written here directly: a tab gets no storage event for its own writes either.
  await page.evaluate((o) => {
    const key = `zecdrop-pass-on:${document.getElementById('card-address').textContent.trim()}`;
    localStorage.setItem(key, JSON.stringify({ link: o.link, address: o.address, amount: o.amount, saved: true, moveStarted: true }));
  }, OTHER);
  await expect(page.locator('#new-card')).toBeVisible();
  await expect(page.locator('#new-link')).toHaveValue(OTHER.link);
  await expect(page.locator('#new-card-restored')).toContainText('started moving the money into it');
  const kept = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('zecdrop-pass-on:')).map(([, v]) => JSON.parse(v)));
  expect(kept.map((k) => [k.link, k.moveStarted])).toEqual([[OTHER.link, true]]);
  expect((await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'sweep')).toEqual([]);
  expect(problems).toEqual([]);
});

test('Pass it on checks the new card\'s address against its key before money moves, as Keep does: an engine answer or a kept entry that pairs another address is refused (G2 review)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await claimConfig(page);
  const OTHER_ADDRESS = cardAddress(`https://gift.zodl.com/#${bearerFragment('t', 31, '0.2499')}`);
  // The engine's new card: its link, but another card's address.
  await stubEngine(page, { scan: [{ result: summary() }], passOnCard: [{ result: { ...NEW_CARD, address: OTHER_ADDRESS } }] });
  await openStubbedCard(page, 58);
  await page.locator('#pass-start').click();
  await expect(page.locator('#here-error')).toContainText('the new card does not match its key');
  await expect(page.locator('#new-card')).toBeHidden();
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('zecdrop-pass-on:')))).toEqual([]);

  // A kept entry (another tab, or anything else that writes this site's storage) pairing the link with another address:
  // shown as kept, but the money never moves into it.
  await page.evaluate(([link, address]) => {
    const key = `zecdrop-pass-on:${document.getElementById('card-address').textContent.trim()}`;
    localStorage.setItem(key, JSON.stringify({ link, address, amount: '0.2499', saved: true, moveStarted: false }));
  }, [NEW_CARD.link, OTHER_ADDRESS]);
  await page.reload();
  await expect(page.locator('#new-card')).toBeVisible();
  await expect(page.locator('#pass-start')).toBeEnabled();
  await page.locator('#pass-start').click();
  await expect(page.locator('#here-error')).toContainText('the new card does not match its key');
  expect((await page.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'sweep')).toEqual([]);
  expect(await page.evaluate(() => Object.values(localStorage).filter((v) => v.includes('moveStarted":true')))).toEqual([]);
  expect(problems).toEqual([]);
});

test('Check again re-reads the chain from the Amount row: a failed read, then a server behind, then the money; no claim button is needed for it (F10)', async ({ page, browser, baseURL }) => {
  const problems = guard(page, baseURL);
  await claimConfig(page);
  const behind = summary({ balanceZats: 0, spendableZats: 0, notes: 0, spendableNotes: 0, sweepZats: 0, feeZats: 0, passOnFaceZats: null,
    tipTime: Math.floor(Date.now() / 1000) - 40 * 60 });
  await stubEngine(page, { scan: [{ error: 'server: GetBlockRange: the Zcash network server is not answering' }, { result: behind }, { result: summary() }] });
  await page.goto(`/c#${bearerFragment('t', 51)}`);
  const row = page.locator('#opened-amount');
  const again = page.locator('#amount-recheck');
  await expect(row).toHaveText('could not read the Zcash network just now. Tap Check again in a minute.');
  await expect(again).toBeVisible();
  await again.click();
  await expect(row).toHaveText(/^Our Zcash server is behind/);
  await expect(page.locator('#amount-warn')).toContainText('Tap Check again in a few minutes.'); // a testnet card (H1-F3)
  await expect(page.locator('#amount-warn')).not.toContainText('Pass it on');
  await expect(again).toBeVisible();
  await again.click();
  await expect(row).toHaveText(FEE_LINE);
  await expect(page.locator('#opened-display')).toHaveText('0.25'); // what a claim gives, after the network fee (design Z2 recheck 2)
  await expect(again).toBeHidden(); // all of it can be moved: nothing to wait for
  await expect(page.locator('#amount-warn')).toBeHidden();
  const ops = (await page.evaluate(() => window.__engineCalls)).map((c) => c.op);
  expect(ops.filter((o) => o === 'scan')).toHaveLength(3);
  expect(ops).not.toContain('sweep');
  expect(ops).not.toContain('passOnCard');
  expect(problems).toEqual([]);

  // Part of the money confirmed: that scan could serve a sweep, so only the tap's own time makes Check again read the
  // chain again rather than show the scan it already has (wave 2 review: readAmount(0) passed the steps above).
  const p3 = await browser.newPage();
  await claimConfig(p3);
  await stubEngine(p3, { scan: [{ result: summary({ spendableZats: 10_000_000, pendingZats: 15_010_000, blocksToWait: 3 }) }, { result: summary() }] });
  await p3.goto(`/c#${bearerFragment('t', 56)}`);
  await expect(p3.locator('#opened-amount')).toHaveText(/^0\.1 testnet ZEC ready now, all of it in /);
  await expect(p3.locator('#amount-recheck')).toBeVisible();
  await p3.locator('#amount-recheck').click();
  await expect(p3.locator('#opened-amount')).toHaveText(FEE_LINE);
  await expect(p3.locator('#opened-display')).toHaveText('0.25'); // what a claim gives, after the network fee (design Z2 recheck 2)
  expect((await p3.evaluate(() => window.__engineCalls)).filter((c) => c.op === 'scan')).toHaveLength(2);
  await p3.close();

  // A server on another Zcash network: reading again cannot help, so no Check again.
  const p2 = await browser.newPage();
  await claimConfig(p2);
  await stubEngine(p2, { scan: [{ error: 'chain: the server is on `main`, the card is for `test`' }] });
  await p2.goto(`/c#${bearerFragment('t', 54)}`);
  await expect(p2.locator('#opened-amount')).toContainText('on a different Zcash network');
  await expect(p2.locator('#amount-recheck')).toBeHidden();
  await p2.close();
});

test('a new card kept from an earlier visit, with a move into it started then: a conflict or a claimed card never hides it or says not to send its link', async ({ context, baseURL }) => {
  // Visit 1: the move's broadcast answer is lost, then the tab is closed.
  const first = await context.newPage();
  await claimConfig(first);
  await stubEngine(first, { scan: [{ result: summary() }], passOnCard: [{ result: NEW_CARD }], sweep: [sweepAnswer(TX_A, { error: LOST_ANSWER })], status: [unmined()] });
  await openStubbedCard(first, 23);
  await passOnAndMove(first);
  await expect(first.locator('#here-error')).toContainText('It may still go through');
  await first.close();
  // Visit 2: the card still shows its money (that move is not in a block yet); moving again meets it as a conflict.
  const page = await context.newPage();
  const problems = guard(page, baseURL);
  await claimConfig(page);
  await stubEngine(page, {
    scan: [{ result: summary() }, { result: summary() }, { result: summary() }, { result: CLAIMED }],
    sweep: [sweepAnswer(TX_B, { error: SPEND_CONFLICT })],
  });
  await openStubbedCard(page, 23);
  await expect(page.locator('#new-card-restored')).toContainText('started moving the money into it');
  await expect(page.locator('#new-link')).toHaveValue(NEW_CARD.link);
  await page.locator('#pass-start').click();
  const err = page.locator('#here-error');
  await expect(err).toContainText('This browser started moving the money into the new card above, on an earlier visit or in another tab: keep its link');
  await expect(err).not.toContainText('do not send its link');
  await expect(page.locator('#new-card')).toBeVisible();
  // That move is now in a block: the card reads claimed, and the new card still stays, with the same advice.
  await page.locator('#pass-start').click();
  await expect(err).toContainText('This card was already claimed');
  await expect(err).toContainText('keep its link');
  await expect(err).not.toContainText('do not send its link');
  await expect(page.locator('#new-card')).toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('zecdrop-pass-on:')))).toHaveLength(1);
  expect(problems).toEqual([]);
});

test('status polls failing after a broadcast: the line says the server cannot be reached, and the sent transaction stays shown (F3)', async ({ page }) => {
  await claimConfig(page);
  await stubEngine(page, {
    scan: [{ result: summary() }],
    sweep: [sweepAnswer(TX_A)],
    status: [{ error: "server: GetTransaction: code: 'The service is currently unavailable', message: \"upstream connect error\"" }],
  });
  await openStubbedCard(page, 16);
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill((await page.locator('#card-address').textContent()).trim());
  await page.locator('#send-go').click();
  await expect(page.locator('#tx')).toHaveAttribute('data-txid', TX_A);
  await expect(page.locator('#confirmations')).toContainText("Can't reach the Zcash server; still trying. If it went out it shows in your wallet within 20 minutes.");
  await expect(page.locator('#tx-line')).toContainText('on its way to your address');
  await expect(page.locator('#here-error')).toBeHidden();
});

test('a light-wallet server that never answers: the amount check and a claim fail with a next step, and the buttons come back (F3)', async ({ page }) => {
  await claimConfig(page, { engineDeadlines: { scanStallMs: 400, statusMs: 400, sendStallMs: 400 } });
  await stubEngine(page, { scan: [{ hang: true }] });
  await page.goto(`/c#${bearerFragment('t', 17)}`);
  await expect(page.locator('#opened-amount')).toHaveText('could not read the Zcash network just now. Tap Check again in a minute.');
  // The row's state follows its words: the read is over, not still 'checking' (a test waiting on the state saw 'checking'
  // for 180 s after this text, regtest run 2026-12-13 10:23Z).
  await expect(page.locator('#opened-amount')).toHaveAttribute('data-state', 'failed');
  await expect(page.locator('#title')).toHaveText('Your card is open');
  await page.locator('#pass-start').click();
  await expect(page.locator('#here-error')).toHaveText('Could not reach the Zcash network server just now. Nothing moved. Try again in a minute.');
  await expect(page.locator('#step-scan')).toHaveAttribute('data-state', 'failed');
  await expect(page.locator('#pass-start')).toBeEnabled();
  await expect(page.locator('#send-start')).toBeEnabled();
  // Each silent call stopped its worker; the claim ran on a fresh one.
  expect(await page.evaluate(() => window.__workers)).toBeGreaterThanOrEqual(2);
});

test('money on the card but not (all) confirmed: the Amount row says when, and a claim refuses rather than move only part (F5)', async ({ page, browser, baseURL }) => {
  await claimConfig(page);
  const partial = summary({ balanceZats: 50_020_000, spendableZats: 25_010_000, pendingZats: 25_010_000, notes: 2, blocksToWait: 4 });
  await stubEngine(page, { scan: [{ result: partial }] });
  await openStubbedCard(page, 18);
  await expect(page.locator('#opened-amount')).toHaveText('0.2501 testnet ZEC ready now, all of it in about 4 blocks (2 min).');
  await page.locator('#pass-start').click();
  await expect(page.locator('#here-error')).toHaveText("0.2501 of 0.5002 testnet ZEC isn't confirmed yet, so nothing moved. Try again in about 4 blocks (2 min).");
  await expect(page.locator('#pass-start')).toBeEnabled();
  expect((await page.evaluate(() => window.__engineCalls)).map((c) => c.op)).not.toContain('sweep');
  expect((await page.evaluate(() => window.__engineCalls)).map((c) => c.op)).not.toContain('passOnCard');

  // Nothing has arrived yet (e.g. a passed-on card shared before its transaction is in a block): not "already claimed".
  const p2 = await browser.newPage();
  await claimConfig(p2);
  await stubEngine(p2, { scan: [{ result: summary({ balanceZats: 0, spendableZats: 0, notes: 0, spendableNotes: 0, sweepZats: 0, feeZats: 0, passOnFaceZats: null }) }] });
  await openStubbedCard(p2, 19);
  await expect(p2.locator('#opened-amount')).toHaveText('Not there yet');
  // An empty plain card: the warning is the screen's sub-line (design Z2).
  await expect(p2.locator('#opened-as')).toHaveText('The link says 0.25 testnet ZEC. Nothing has arrived yet.');
  await expect(p2.locator('#empty-line')).toContainText('If not, ask the sender.'); // the step after Check again, in the waiting row
  await expect(p2.locator('#opened-as')).not.toContainText('already claimed');
  await expect(p2.locator('#amount-warn')).toBeHidden();
  await expect(p2.locator('#copy-gift')).toBeHidden(); // a testnet card: no Zodl step (H1-F4)
  await expect(p2.locator('#pass-start')).toBeEnabled();
  await p2.close();
});

test('the real engine against a server that is down (502, gRPC unavailable) or silent: plain words, buttons back, a retry reads the chain again (F3)', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await claimConfig(page, { engineDeadlines: { scanStallMs: 1500, statusMs: 1500, sendStallMs: 1500 } });
  let mode = 'unavailable';
  const latest = [];
  await page.context().route('**/api/lightwalletd/**', async (route) => {
    if (route.request().url().endsWith('/GetLatestBlock')) latest.push(mode);
    if (mode === 'silent') return; // never answered
    await route.fulfill({ status: 200, headers: { 'content-type': 'application/grpc-web+proto', 'grpc-status': '14', 'grpc-message': 'unavailable' }, body: '' });
  });
  await page.goto(`/c#${bearerFragment('t', 20)}`);
  await expect(page.locator('#opened-amount')).toContainText('could not read the Zcash network just now. Tap Check again in a minute.');
  await expect(page.locator('#opened-amount')).toHaveAttribute('data-state', 'failed');
  const address = (await page.locator('#card-address').textContent()).trim();
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill(address);
  await page.locator('#send-go').click();
  const err = page.locator('#here-error');
  await expect(err).toHaveText('Could not reach the Zcash network server just now. Nothing moved. Try again in a minute.');
  await expect(page.locator('#send-go')).toBeEnabled();
  const before = latest.length;
  mode = 'silent';
  await page.locator('#send-go').click();
  await expect(page.locator('#send-go')).toBeDisabled();
  await expect(page.locator('#send-go')).toBeEnabled({ timeout: 15_000 });
  await expect(err).toHaveText('Could not reach the Zcash network server just now. Nothing moved. Try again in a minute.');
  expect(latest.length).toBeGreaterThan(before);
  expect(problems).toEqual([]);
});

// ---- short links and the X preview (BACKLOG A3/A4) ----

/** The link-preview tags of a /d page, as X's crawler fetches it (no script runs; it reads the HTML it is sent). */
async function previewTags(request, url) {
  const r = await request.get(url, { headers: { 'user-agent': 'Twitterbot/1.0' }, maxRedirects: 0 });
  expect(r.status()).toBe(200);
  expect(r.headers()['content-security-policy']).toMatch(/^default-src 'none';/);
  const html = await r.text();
  expect(html).not.toMatch(/<script/i);
  const tag = (k) => /content="([^"]*)"/.exec(html.match(new RegExp(`<meta (?:property|name)="${k}"[^>]*>`))?.[0] ?? '')?.[1] ?? null;
  return { title: tag('og:title'), twitterTitle: tag('twitter:title'), card: tag('twitter:card'), description: tag('og:description') };
}

test('short link (A3/A4): the post carries /d/<id>; X\'s crawler sees "@bob … says 0.05"; the short link opens the same card', async ({ browser, page, baseURL, request }) => {
  const problems = guard(page, baseURL);
  await page.goto('/s#to=1234&a=0.05');
  await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
  await senderSignIn(page);
  await page.locator('#make').click();
  await waitMade(page);
  const long = await page.locator('#sealed').inputValue();
  const short = await page.locator('#post-link').inputValue();
  // The id is the hash of the link the page made (the server's answer is checked against it).
  const id = await page.evaluate(async (frag) => (await import('/js/util.js')).dropId(frag), new URL(long).hash.slice(1));
  expect(short).toBe(`${baseURL}/d/${id}`);
  expect(short.length).toBeLessThan(60);
  expect(long.length).toBeGreaterThan(600);
  await expect(page.locator('#short-note')).toBeHidden(); // a note only when there is no short link (design Z2)
  await expect(page.locator('#short-days')).toHaveText('This short link lasts 365 days. The long link never expires.');
  await toStep(page, 3);
  await openFold(page, '#short-days');
  await expect(page.locator('#long-link')).toBeVisible();
  // The reclaim copy now sits behind the site's store: the page says for how long, and shows the long link open.
  await expect(page.locator('#post-first')).toContainText('for 365 days the short link also leads to your sealed reclaim copy');
  await expect(page.locator('#long-link')).toHaveAttribute('open', '');
  await expect(page.locator('#sealed')).toBeVisible();
  expect(new URL(await page.locator('#post').getAttribute('href')).searchParams.get('text')).toContain(short);
  await page.locator('#copy-post-link').click();
  expect(await clipboard(page)).toBe(short);

  // The preview: sender named because its proof verifies on the server; the amount is the link's word.
  const tags = await previewTags(request, short);
  expect(tags).toMatchObject({ card: 'summary', title: '@bob sent ZEC to one X account', twitterTitle: '@bob sent ZEC to one X account' });
  expect(tags.description.replaceAll('&#39;', "'")).toBe("Only that account, and the sender's take-back account, can open it. Claim it in your browser on ZecDrop.");

  // The recipient taps the short link: the page hands over to the claim page with the full link, which works as ever.
  const ctx = await browser.newContext();
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const claim = await ctx.newPage();
  const claimProblems = guard(claim, baseURL);
  await claim.goto(short);
  await claim.waitForURL((u) => u.pathname === '/c');
  expect(claim.url()).toBe(long);
  await expect(claim.locator('#from')).toHaveText('@bob ✓');
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  // A link made without signing in: the preview names nobody.
  await toStep(page, 1);
  await page.locator('#sender-signout').click();
  await expect(page.locator('#sender-signin')).toBeVisible();
  await expect(page.locator('#from')).toHaveValue(''); // signed out: the take-back account went with the sign-in
  await page.locator('#make').click();
  await waitMade(page);
  const unsigned = await previewTags(request, await page.locator('#post-link').inputValue());
  expect(unsigned.title).toBe('ZEC for one X account'); // no checked sender: nobody named
  expect(unsigned.description).toBe('Only that account can open it. Claim it in your browser on ZecDrop.');
  expect(problems).toEqual([]);
  expect(claimProblems).toEqual([]);
  await ctx.close();
});

test('short link whose server copy was changed (a=0.05 -> 10000000): shown only as "the link says", and the card refuses to open (A1)', async ({ page, baseURL }) => {
  const card = await makeCard(page, { from: '' }); // no reclaim copy: one relayer claim
  expect(card.posted).toMatch(/\/d\/[A-Za-z0-9_-]{16}$/);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  // The server (or whoever can write its store) hands out an edited copy of the fields.
  await claim.route('**/d/*', async (route) => {
    const r = await route.fetch();
    const body = (await r.text()).replaceAll('a=0.05', 'a=10000000');
    expect(body).toContain('a=10000000');
    await route.fulfill({ response: r, body });
  });
  await claim.goto(card.posted);
  await claim.waitForURL((u) => u.pathname === '/c');
  await expect(claim.locator('#amount-note')).toHaveText('10000000 testnet ZEC');
  await signIn(claim, '1234');
  await expect(claim.locator('#claim-error')).toContainText('or the link was changed', { timeout: 30_000 });
  await expect(claim.locator('#opened')).toBeHidden();
  expect(problems).toEqual([]);
});

test('short-link store refusing or down: the send page posts the long link and says why; old long links still open on /c', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.route('**/api/attestor/drops', (route) => route.fulfill({ status: 507, contentType: 'application/json', body: '{"error":"store_full"}' }));
  const card = await makeCard(page, { from: '' });
  expect(card.posted).toBe(card.sealed);
  await expect(page.locator('#short-note')).toHaveText('No short link this time (the short-link store is full). The long link in Details works the same; X shows it without a preview.');
  await expect(page.locator('#long-link')).toBeHidden();
  // Made without a reclaim copy: the page never says the post leads to one.
  await expect(page.locator('#post-first')).toHaveText('Post first, then fund. This card has no reclaim copy: if nobody claims it, only the take-back link (step 3) gets the money back.');
  expect(new URL(await page.locator('#post').getAttribute('href')).searchParams.get('text')).toContain(card.sealed);
  // A server that answers with another id than the page's own hash of the link is not trusted either.
  await page.unroute('**/api/attestor/drops');
  await page.route('**/api/attestor/drops', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"id":"AAAAAAAAAAAAAAAA","path":"/d/AAAAAAAAAAAAAAAA"}' }));
  await toStep(page, 1);
  await page.locator('#make').click();
  await waitMade(page);
  expect(await page.locator('#post-link').inputValue()).toBe(await page.locator('#sealed').inputValue());
  await expect(page.locator('#short-note')).toContainText('No short link this time (the site answered for another link).');
  // Stored, but the site does not serve /d/ (a host without the forward): a dead short link is never posted.
  await page.unroute('**/api/attestor/drops');
  await page.route('**/d/*', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }));
  await toStep(page, 1);
  await page.locator('#make').click();
  await waitMade(page);
  expect(await page.locator('#post-link').inputValue()).toBe(await page.locator('#sealed').inputValue());
  await expect(page.locator('#short-note')).toContainText('No short link this time (the short link did not open on this site).');
  await page.unroute('**/d/*');
  // An unknown short id is a plain page with what to do, not a redirect.
  const r = await page.request.get('/d/AAAAAAAAAAAAAAAA');
  expect(r.status()).toBe(404);
  expect(await r.text()).toContain('This link has expired');
  expect(problems).toEqual([]);
});

// ---- "Keep it with my X account" (BACKLOG D4) ----

/**
 * A small fake chain shared by every browser of a test: the claim engine's Web Worker is replaced by a stand-in that
 * derives real card addresses with the card module (packages/card WASM), and asks the test (over /api/lightwalletd/stub/)
 * what the chain says. Balances are by card address; a sweep moves a card's money to the address it names.
 */
function fakeChain() {
  const balances = new Map();
  const spent = new Map();
  const sweeps = [];
  let n = 0;
  const answer = (op, b) => {
    if (op === 'scan') {
      const bal = balances.get(b.address) ?? 0;
      if (bal > 0) return { result: summary({ balanceZats: bal, spendableZats: bal, sweepZats: bal - 10_000, passOnFaceZats: bal - 20_000 }) };
      const sp = spent.get(b.address);
      if (sp) return { result: { ...CLAIMED, spentZats: sp.zats, lastSpentHeight: sp.height, spentBy: [{ txid: sp.txid, height: sp.height }] } };
      return { result: summary({ balanceZats: 0, spendableZats: 0, notes: 0, spendableNotes: 0, sweepZats: 0, feeZats: 0, passOnFaceZats: null }) };
    }
    if (op === 'sweep') {
      const bal = balances.get(b.from) ?? 0;
      if (!bal) return { error: SPEND_CONFLICT };
      const txid = (++n).toString(16).padStart(64, 'c');
      balances.set(b.from, 0);
      spent.set(b.from, { txid, height: TIP + 1, zats: bal });
      balances.set(b.to, (balances.get(b.to) ?? 0) + bal - 10_000);
      sweeps.push({ from: b.from, to: b.to, txid });
      return { result: { txid, feeZats: 10_000, valueZats: bal - 10_000, spends: 1, targetHeight: TIP + 1, expiryHeight: TIP + 41 } };
    }
    if (op === 'status') return { result: { height: TIP + 1, tip: TIP + 10, confirmations: 10 } };
    return { result: true };
  };
  const worker = `
    import init, { makeCard, parseLink } from '/lib/card/zcard.js';
    const ready = init({ module_or_path: '/lib/card/zcard_bg.wasm' });
    let scanned = null;
    const ask = async (op, body) => (await fetch('/api/lightwalletd/stub/' + op, { method: 'POST', body: JSON.stringify(body) })).json();
    self.onmessage = async ({ data: m }) => {
      const reply = (o) => self.postMessage({ id: m.id, ...o });
      try {
        await ready;
        if (m.op === 'scan') {
          scanned = parseLink(m.link).address;
          return reply(await ask('scan', { address: scanned }));
        }
        if (m.op === 'passOnCard') {
          const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) => x.toString(16).padStart(2, '0')).join('');
          return reply({ result: makeCard(secret, 't', ${TIP}, '0.0499', null) });
        }
        if (m.op === 'sweep') return reply(await ask('sweep', { from: scanned, to: m.to }));
        if (m.op === 'status') return reply(await ask('status', { txid: m.txid }));
        return reply({ result: true });
      } catch (e) {
        reply({ error: String(e?.message ?? e) });
      }
    };`;
  /** Routes a browser context through the fake chain (config with a light-wallet server, the stand-in worker). */
  const use = async (context) => {
    await context.route('**/api/config', async (route) => {
      const body = await (await route.fetch()).json();
      await route.fulfill({ json: { ...body, lightwalletd: true, confirmPollMs: 50 } });
    });
    await context.route('**/js/engine-worker.js', (route) => route.fulfill({ contentType: 'text/javascript', body: worker }));
    await context.route('**/api/lightwalletd/stub/**', (route) => {
      const op = new URL(route.request().url()).pathname.split('/').pop();
      return route.fulfill({ json: answer(op, JSON.parse(route.request().postData() || '{}')) });
    });
  };
  return { balances, spent, sweeps, use };
}

test('keep it with my X account (D4): kept for 1234 only, listed and opened with one tap on a fresh browser; the sender can no longer take it back', async ({ browser, context, page, baseURL }) => {
  const chain = fakeChain();
  const card = await makeCard(page); // before the fake chain: the send page then watches no funding
  await chain.use(context); // sealed to 1234, reclaim copy for 5678
  chain.balances.set(card.address, 5_010_000);

  // The recipient opens it and keeps it.
  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  await claim.goto(card.sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-display')).toHaveText('0.05'); // what a claim gives, after the network fee
  await expect(claim.locator('#keep-start')).toBeVisible();
  await expect(claim.locator('#opened-fold .keep-fact')).toContainText("The sender can't take it back then.");
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#kept-line')).toHaveText(/^Kept with X\saccount\s#1234\. Only that account can open it/);
  // The identity never breaks across lines (design Z2 G7): the heading carries no numeric id (a recent account's 18-19
  // digits are wider than the column), and the sub-line's name has no-break spaces.
  await expect(claim.locator('#title')).toHaveText('Kept with your X account');
  expect(await claim.locator('#kept-line').evaluate((e) => e.textContent)).toMatch(/^Kept with X\u00a0account\u00a0#1234\. /);
  await expect(claim.locator('#tx-line')).toHaveText("0.05 testnet ZEC is in the card kept with your X account. The sender can't take it back anymore.");
  await expect(claim.locator('#kept-line')).toBeHidden(); // one success line once the money is in a block (H1 fix 23)
  await expect(claim.locator('#step-confirm')).toHaveAttribute('data-state', 'done');
  // The site got the kept card before the money moved, and the money went to that card's address.
  expect(calls.filter((p) => p.startsWith('/api/attestor/keeps'))).toEqual(['/api/attestor/keeps']);
  expect(chain.sweeps).toHaveLength(1);
  expect(chain.sweeps[0].from).toBe(card.address);
  const keptAddress = chain.sweeps[0].to;
  expect(chain.balances.get(keptAddress)).toBe(5_000_000);
  // The keep link (a backup): a v=2 link with the recipient's envelope only, no reclaim copy, amount or sender.
  await claim.locator('#copy-keep').click();
  await expect(claim.locator('#copy-keep')).toHaveText('Copied: it opens only for your X account');
  const keepLink = await clipboard(claim);
  expect(keepLink).toMatch(new RegExp(`^${baseURL}/c#v=2&n=t&h=${TIP}&r=[A-Za-z0-9_-]{247}$`));
  // Never a card key: nothing in this browser's storage or the keep request carries a zgift key.
  expect(JSON.stringify(await claim.evaluate(() => ({ ...localStorage })))).not.toMatch(/zgift/);
  // "Your kept cards" on this browser lists it; sign out there, and it lists nothing.
  const list = await context.newPage();
  await list.goto('/k');
  await expect(list.locator('#list li')).toHaveCount(1);
  await expect(list.locator('#list li')).toHaveAttribute('data-link', keepLink.split('#')[1]);
  // This browser kept it, so the row leads with the amount and the date goes under it (design Z2 recheck).
  await expect(list.locator('#list li p')).toHaveText(/^0\.05 testnet ZEC\s*Kept \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}$/, { useInnerText: true });
  await list.locator('#signout-btn').click();
  await expect(list.locator('#signin-btn')).toBeVisible();
  await expect(list.locator('#list')).toBeHidden();
  await list.reload();
  await expect(list.locator('#signin-btn')).toBeVisible();
  await expect(list.locator('#session')).toBeHidden();
  expect(problems).toEqual([]);

  // A fresh browser (nothing stored), and X's in-app viewer on an iPhone at that (no passkeys there): sign in with X on
  // "Your kept cards", the card is listed, one tap opens it.
  const fresh = await browser.newContext({ userAgent: IPHONE_X_APP_UA });
  await fresh.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  await chain.use(fresh);
  const k = await fresh.newPage();
  const kProblems = guard(k, baseURL);
  const kCalls = apiCalls(k);
  await k.goto('/k');
  await expect(k.locator('#signin')).toBeVisible();
  await k.locator('#signin-btn').click();
  await k.locator('#mock-id').fill('1234');
  await k.locator('#mock-go').click();
  await expect(k.locator('#session-name')).toHaveText('X account #1234');
  await expect(k.locator('#list li')).toHaveCount(1);
  // A fresh browser knows no amount: the row leads with when it was kept, never a bare "Card" (design Z2 G7).
  await expect(k.locator('#list li p')).toHaveText(/^Kept \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}Amount shows when you open it$/);
  await expect(k.locator('#list li p .l2')).toHaveText('Amount shows when you open it');
  await expect(k.locator('#list li')).toHaveAttribute('data-link', keepLink.split('#')[1]);
  await k.locator('#list li button').click();
  await expect(k).toHaveURL(keepLink);
  await expect(k.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(k.locator('#opened-as')).toHaveText('Opened as X account #1234. Choose where it goes.');
  await expect(k.locator('#inapp')).toBeVisible();
  await expect(k.locator('#inapp-keep')).toBeHidden(); // a kept card is not kept again: the banner does not name Keep
  await expect(k.locator('#race-note')).toBeHidden(); // no reclaim copy: nobody else can take it
  await expect(k.locator('#card-address')).toHaveText(keptAddress);
  await expect(k.locator('#opened-display')).toHaveText('0.0499'); // the kept 0.05, less the claim's network fee: what a claim gives
  await expect(k.locator('#here-actions')).toBeVisible();
  await expect(k.locator('#keep-start')).toBeHidden(); // already kept
  // One tap: no "Open the card as …" in between.
  expect(kCalls.filter((p) => !['/api/config', '/api/attestor/session'].includes(p) && !p.startsWith('/api/lightwalletd/'))).toEqual([
    '/api/attestor/session/mock', '/api/attestor/keeps/list', '/api/attestor/session/attest', '/api/near/claim',
  ]);
  // From there it is sent on as any card is.
  await k.locator('#send-start').click();
  expect(kProblems).toEqual([]);

  // Another account lists nothing of it.
  const other = await browser.newContext();
  await chain.use(other);
  const o = await other.newPage();
  await o.goto('/k');
  await o.locator('#signin-btn').click();
  await o.locator('#mock-id').fill('9999');
  await o.locator('#mock-go').click();
  await expect(o.locator('#empty')).toBeVisible();
  await expect(o.locator('#list li')).toHaveCount(0);

  // The sender's reclaim copy still opens, but the original card is empty: there is nothing to take back.
  const reclaim = await context.newPage();
  await reclaim.goto(card.sealed);
  await signIn(reclaim, '5678');
  await expect(reclaim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(reclaim.locator('#opened-as')).toContainText('the sender');
  await expect(reclaim.locator('#opened-as')).toContainText('It was already claimed, so there is nothing left to take back.');
  await expect(reclaim.locator('#here-actions')).toBeHidden();
  expect(chain.sweeps).toHaveLength(1);
  expect(chain.balances.get(keptAddress)).toBe(5_000_000);

  // Spent somewhere this site did not see: the device that opens it next reads that on the chain, and the browser that
  // kept it, which remembers 0.05, then lists it as empty too.
  const laptop = await context.newPage();
  await laptop.goto('/k');
  await laptop.evaluate(() => fetch('/api/attestor/session/mock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x_access_token: 'mock:1234', full: true }) }));
  await laptop.reload();
  await expect(laptop.locator('#list li p')).toHaveText(/^0\.05 testnet ZEC/);
  chain.balances.set(keptAddress, 0);
  chain.spent.set(keptAddress, { txid: 'ee'.repeat(32), height: TIP + 5, zats: 5_000_000 });
  await k.goto('/k');
  const labelled = k.waitForResponse((r) => r.url().endsWith('/keeps/empty'));
  await k.locator('#list li button').click();
  await expect(k.locator('#opened-amount')).toHaveAttribute('data-state', 'claimed', { timeout: 30_000 });
  expect((await labelled).status()).toBe(200);
  await laptop.reload();
  await expect(laptop.locator('#list li p')).toHaveText(/^Empty nowHeld 0\.05 testnet ZEC/);
  await fresh.close();
  await other.close();
});

test('keep (D4): the site refusing or a signed-out browser moves nothing; a retry after reload reuses the same kept card', async ({ context, page, baseURL }) => {
  const chain = fakeChain();
  const card = await makeCard(page); // before the fake chain: the send page then watches no funding
  await chain.use(context);
  chain.balances.set(card.address, 5_010_000);
  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  // The store is full: the page says why, nothing moved, the buttons come back.
  await claim.route('**/api/attestor/keeps', (r) => r.fulfill({ status: 507, json: { error: 'store_full' } }));
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#here-error')).toHaveText("Could not keep it with your X account: the site's store of kept cards is full. Nothing moved: the money is still on this card. You can also send it to your address or pass it on.");
  await expect(claim.locator('#keep-start')).toBeEnabled();
  await expect(claim.locator('#kept')).toBeHidden();
  expect(chain.sweeps).toEqual([]);

  // The site answers for another account: refused the same way.
  await claim.unroute('**/api/attestor/keeps');
  await claim.route('**/api/attestor/keeps', async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...(await res.json()), x_id: '9999' } });
  });
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#here-error')).toContainText('the site answered for another card or another account. Nothing moved');
  expect(chain.sweeps).toEqual([]);
  await claim.unroute('**/api/attestor/keeps');

  // Signed out meanwhile (on another tab): nothing moves either.
  const other = await context.newPage();
  await other.goto(card.sealed);
  await other.locator('#signout-btn').click();
  await expect(other.locator('#session')).toBeHidden();
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#here-error')).toContainText('your sign-in on this browser has ended');
  expect(chain.sweeps).toEqual([]);

  // Signed in again and reloaded: the kept card made above is the one reused. This browser never got a checked answer
  // for it (the one above was refused as a mismatch), so it is not shown as kept until the site answers again.
  const made = JSON.parse(await claim.evaluate(() => Object.entries(localStorage).find(([k]) => k.startsWith('zecdrop-keep:'))?.[1]));
  await claim.reload();
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#kept')).toBeHidden();
  const restored = `${baseURL}/c#${made.frag}`;
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#kept')).toHaveAttribute('data-link', restored);
  await expect(claim.locator('#step-confirm')).toHaveAttribute('data-state', 'done');
  expect(chain.sweeps).toHaveLength(1);
  const listed = await claim.evaluate(async () => (await (await fetch('/api/attestor/keeps/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).keeps);
  expect(listed.map((e) => `${baseURL}/c#${e.link}`)).toContain(restored);
  expect(problems).toEqual([]);
});

test('keep (D4): a kept card the site never stored is not shown as kept after a reload, and no money moves into it until the site has it', async ({ context, page, baseURL }) => {
  const chain = fakeChain();
  const card = await makeCard(page, { to: '7777' }); // own account: the dev site's store is shared by the whole run
  await chain.use(context);
  chain.balances.set(card.address, 5_010_000);
  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  const keeps = () => calls.filter((p) => p === '/api/attestor/keeps').length;
  const stored = () => claim.evaluate(() => Object.entries(localStorage).find(([k]) => k.startsWith('zecdrop-keep:'))?.[1]);
  const localList = () => claim.evaluate(() => JSON.parse(localStorage.getItem('zecdrop-kept') || '[]'));
  await claim.goto(card.sealed);
  await signIn(claim, '7777');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  // The store is full, and the request never reached the site: nothing moved, and nothing on /k for this browser.
  await claim.route('**/api/attestor/keeps', (r) => r.fulfill({ status: 507, json: { error: 'store_full' } }));
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#here-error')).toContainText("the site's store of kept cards is full. Nothing moved");
  expect(chain.sweeps).toEqual([]);
  const made = JSON.parse(await stored()); // the card made for this keep, saved here for reuse
  expect(await localList()).toEqual([]);
  await claim.unroute('**/api/attestor/keeps');

  // Reloaded and opened again with the session already on this browser: the site does not hold that card, so the page
  // does not say it is kept.
  await claim.reload();
  await claim.locator('#session-open').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#keep-start')).toBeVisible();
  await expect(claim.locator('#kept')).toBeHidden();

  // Keep again while the site cannot be reached: the page asks the site first, and moves nothing when it fails.
  const before = keeps();
  await claim.route('**/api/attestor/keeps', (r) => r.abort());
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#here-error')).toContainText('Nothing moved');
  expect(keeps()).toBe(before + 1);
  expect(chain.sweeps).toEqual([]);
  await expect(claim.locator('#kept')).toBeHidden();
  await claim.unroute('**/api/attestor/keeps');

  // The site answers: the same kept card is stored, then the money moves into it, and it is listed on /k here.
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#step-confirm')).toHaveAttribute('data-state', 'done');
  expect(keeps()).toBe(before + 2);
  expect(chain.sweeps).toHaveLength(1);
  expect(chain.sweeps[0].to).toBe(made.address);
  await expect(claim.locator('#kept')).toHaveAttribute('data-link', `${baseURL}/c#${made.frag}`);
  const listed = await claim.evaluate(async () => (await (await fetch('/api/attestor/keeps/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).keeps);
  expect(listed.map((e) => e.link)).toEqual([made.frag]);
  expect((await localList()).map((e) => e.f)).toEqual([made.frag]);
  expect(problems).toEqual([]);
});

test('keep (D4): a keep the site refused leaves no empty kept card on /k for this browser', async ({ context, page, baseURL }) => {
  const chain = fakeChain();
  const card = await makeCard(page, { to: '7778' }); // own account, as above
  await chain.use(context);
  chain.balances.set(card.address, 5_010_000);
  const claim = await context.newPage();
  await claim.goto(card.sealed);
  await signIn(claim, '7778');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await claim.route('**/api/attestor/keeps', (r) => r.fulfill({ status: 429, json: { error: 'keep_account_daily_limit' } }));
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#here-error')).toContainText('Nothing moved');
  expect(chain.sweeps).toEqual([]);
  const list = await context.newPage();
  await list.goto('/k');
  await expect(list.locator('#session-name')).toHaveText('X account #7778');
  await expect(list.locator('#empty')).toBeVisible();
  await expect(list.locator('#list li')).toHaveCount(0);
});

test('keep (D4): Keep after a first Pass it on tap replaces that empty new card, as a send does; the old link, reopened, names Your kept cards; the sender\'s reclaim copy is not offered Keep', async ({ context, page, baseURL }) => {
  const chain = fakeChain();
  const card = await makeCard(page, { to: '7780' }); // own account: the dev site's store is shared by the whole run
  await chain.use(context);
  chain.balances.set(card.address, 5_010_000);
  // The sender's reclaim copy: Keep is for the recipient (the texts say the sender can no longer take it back).
  const sender = await context.newPage();
  await sender.goto(card.sealed);
  await signIn(sender, '5678');
  await expect(sender.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(sender.locator('#opened-as')).toContainText('the sender');
  await expect(sender.locator('#here-actions')).toBeVisible();
  await expect(sender.locator('#keep-start')).toBeHidden();
  await expect(sender.locator('#keep-why')).toBeHidden();
  await sender.close();
  await signOutOn(context, card.sealed); // the context's session is the sender's: the recipient signs in next

  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  await signIn(claim, '7780');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-display')).toHaveText('0.05'); // what a claim gives, after the network fee
  // First Pass it on tap: a new card is made and shown, nothing moves yet.
  await claim.locator('#pass-start').click();
  await expect(claim.locator('#new-card')).toBeVisible();
  const passOn = () => claim.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('zecdrop-pass-on:')));
  expect(await passOn()).toHaveLength(1);
  // Then back to the choices and Keep: the money goes to the kept card, so the pass-on card stays empty and must not be
  // shown or kept.
  await claim.locator('#here-back').click();
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#step-confirm')).toHaveAttribute('data-state', 'done');
  await expect(claim.locator('#tx-line')).toContainText('is in the card kept with your X account');
  expect(chain.sweeps).toHaveLength(1);
  await expect(claim.locator('#new-card')).toBeHidden();
  expect(await passOn()).toEqual([]);
  // Reopened (a reload, the session still on this browser): no pass-on card comes back; the card reads claimed, and the
  // warning names Your kept cards, with the link.
  await claim.reload();
  await claim.locator('#session-open').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#amount-warn')).toContainText("Claimed it yourself? It's in your wallet, or the new card link you were shown, or Your kept cards.");
  await expect(claim.locator('#claimed-kept')).toBeVisible();
  await expect(claim.locator('#claimed-kept a')).toHaveAttribute('href', '/k');
  await expect(claim.locator('#new-card')).toBeHidden();
  expect(problems).toEqual([]);
});

test('keep (D4): with this browser\'s storage blocked, a retry reuses the kept card made on the first tap (one card on the site), and the Amount row is still read', async ({ context, page, baseURL }) => {
  const chain = fakeChain();
  const card = await makeCard(page, { to: '7781' }); // own account, as above
  await chain.use(context);
  chain.balances.set(card.address, 5_010_000);
  const claim = await context.newPage();
  // Storage off (as with cookies blocked): even reading `localStorage` throws.
  await claim.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } });
  });
  const problems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  await claim.goto(card.sealed);
  await signIn(claim, '7781');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-display')).toHaveText('0.05'); // what a claim gives, after the network fee
  await expect(claim.locator('#opened-amount')).toHaveAttribute('data-zats', '5010000'); // the Amount row was read from the chain
  await expect(claim.locator('#keep-start')).toBeVisible();
  // Two taps whose answer never comes back (the site stored the card; the page could not check that).
  await claim.route('**/api/attestor/keeps', async (r) => {
    await r.fetch();
    await r.abort();
  });
  for (let i = 0; i < 2; i++) {
    await claim.locator('#keep-start').click();
    await expect(claim.locator('#here-error')).toContainText('Could not keep it with your X account: the site did not answer. Nothing moved');
    await expect(claim.locator('#keep-start')).toBeEnabled();
  }
  expect(chain.sweeps).toEqual([]);
  await claim.unroute('**/api/attestor/keeps');
  // The third gets its answer: the same card, stored once, and the money moves into it.
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#step-confirm')).toHaveAttribute('data-state', 'done');
  expect(calls.filter((p) => p === '/api/attestor/keeps')).toHaveLength(3);
  const listed = await claim.evaluate(async () => (await (await fetch('/api/attestor/keeps/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).keeps);
  expect(listed).toHaveLength(1);
  expect(chain.sweeps).toHaveLength(1);
  await expect(claim.locator('#kept')).toHaveAttribute('data-link', `${baseURL}/c#${listed[0].link}`);
  expect(problems).toEqual([]);
});

test('keep (D4): a sign-in check the site turns away (a limit) is said as that, not as a sign-in that ended; nothing moves', async ({ context, page, baseURL }) => {
  const chain = fakeChain();
  const card = await makeCard(page, { to: '7782' }); // own account, as above
  await chain.use(context);
  chain.balances.set(card.address, 5_010_000);
  const claim = await context.newPage();
  await claim.goto(card.sealed);
  await signIn(claim, '7782');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await claim.route('**/api/attestor/session', (r) => r.fulfill({ status: 429, json: { error: 'rate_limited' } }));
  await claim.locator('#keep-start').click();
  const err = claim.locator('#here-error');
  await expect(err).toHaveText('Could not keep it with your X account: too many requests from this network just now. Wait a minute and try again. Nothing moved: the money is still on this card. You can also send it to your address or pass it on.');
  await expect(err).not.toContainText('sign-in on this browser has ended');
  await claim.unroute('**/api/attestor/session');
  await claim.route('**/api/attestor/session', (r) => r.abort());
  await claim.locator('#keep-start').click();
  await expect(err).toContainText('Could not keep it with your X account: the site did not answer. Nothing moved');
  expect(chain.sweeps).toEqual([]);
});

test("keep (D4) in X's in-app viewer: the banner names Keep only where Keep is offered (a recipient's sealed card), never on a plain card link or the sender's copy", async ({ browser, page, baseURL }) => {
  const chain = fakeChain();
  const card = await makeCard(page, { to: '7783' });
  const ctx = await browser.newContext({ userAgent: IPHONE_X_APP_UA });
  await chain.use(ctx);
  chain.balances.set(card.address, 5_010_000);
  const claim = await ctx.newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  await expect(claim.locator('#inapp')).toBeVisible();
  expect(await claim.locator('#inapp-keep').evaluate((el) => el.hidden)).toBe(true); // not opened yet: no Keep on screen
  await signIn(claim, '7783');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#keep-start')).toBeVisible();
  expect(await claim.locator('#inapp-keep').evaluate((el) => el.hidden)).toBe(false);
  await expect(claim.locator('#inapp')).toContainText("In X's viewer, X may ask you to log in again.", { useInnerText: true });
  // The sender's reclaim copy: no Keep, so the banner does not name it.
  await signOutOn(ctx, card.sealed);
  const sender = await ctx.newPage();
  await sender.goto(card.sealed);
  await signIn(sender, '5678');
  await expect(sender.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(sender.locator('#inapp')).toBeVisible();
  await expect(sender.locator('#keep-start')).toBeHidden();
  expect(await sender.locator('#inapp-keep').evaluate((el) => el.hidden)).toBe(true);
  // A plain card link (sent by message): no sign-in, no Keep, and the banner says only that you can carry on here.
  const plain = await ctx.newPage();
  await plain.goto(`/c#${bearerFragment('t', 58)}`);
  await expect(plain.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(plain.locator('#inapp')).toBeVisible();
  await expect(plain.locator('#inapp')).toHaveText(/^You can claim it here in X's viewer\. This page's link is the money: if you open it in Safari, paste it there and nowhere else\./, { useInnerText: true });
  await expect(plain.locator('#inapp')).not.toContainText('Keep it with my X account', { useInnerText: true });
  await expect(plain.locator('#keep-start')).toBeHidden();
  expect(await plain.locator('#inapp-keep').evaluate((el) => el.hidden)).toBe(true);
  expect(problems).toEqual([]);
  await ctx.close();
});

test('kept cards page, real X sign-in (D4): a full sign-in with no card (signin=full) back to /k; the return fragment goes; errors in words', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, mode: 'real' } });
  });
  let start = null;
  await page.route('**/api/attestor/oauth/start?*', async (route) => {
    start = new URL(route.request().url());
    await route.fulfill({ status: 200, contentType: 'text/plain', body: 'stop here' });
  });
  await page.goto('/k');
  await page.locator('#signin-btn').click();
  await expect.poll(() => start).not.toBeNull();
  expect(Object.fromEntries(start.searchParams)).toEqual({ return_to: `${baseURL}/k`, signin: 'full' });
  // Back from X: the attestor set a full session (here the mock one) and sent the browser to /k#signed_in=1.
  const r = await page.request.post(`${baseURL}/api/attestor/session/mock`, { headers: { origin: baseURL }, data: { x_access_token: 'mock:4242', handle: 'carol', full: true } });
  expect((await r.json()).sender_only).toBeUndefined();
  await page.goto('/k#signed_in=1');
  await expect(page.locator('#session-name')).toHaveText('@carol');
  await expect(page.locator('#empty')).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
  // The send page's one-hour sign-in lists nothing: the page asks for an X sign-in.
  await page.request.post(`${baseURL}/api/attestor/session/mock`, { headers: { origin: baseURL }, data: { x_access_token: 'mock:4242', handle: 'carol' } });
  await page.goto('/k');
  await expect(page.locator('#signin-btn')).toBeVisible();
  await page.goto('/');
  await page.goto('/k#error=x_denied');
  await expect(page.locator('#error')).toHaveText('X sign-in was cancelled or refused. Try signing in again.');
  expect(new URL(page.url()).hash).toBe('');
  expect(problems).toEqual([]);
});

test('claim page steps (design Z2): Step 1 of 2 on a sealed card, Step 2 of 2 once it opens (the sealed screen goes), Done once the money moved; no step row on a plain card link', async ({ context, page, baseURL }) => {
  const chain = fakeChain();
  const card = await makeCard(page); // before the fake chain: the send page then watches no funding
  await chain.use(context);
  chain.balances.set(card.address, 5_010_000);
  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(card.sealed);
  const row = claim.locator('.steps-row');
  await expect(row).toBeVisible();
  await expect(row).toHaveText('Step 1 of 2', { useInnerText: true });
  await expect(claim.locator('#card')).toBeVisible();
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(row).toHaveText('Step 2 of 2', { useInnerText: true });
  await expect(claim.locator('#card')).toBeHidden(); // the opened screen replaces the sealed one
  await claim.locator('#keep-start').click();
  await expect(claim.locator('#step-confirm')).toHaveAttribute('data-state', 'done');
  await expect(row).toHaveText('Done', { useInnerText: true });
  await expect(claim.locator('#card')).toBeHidden();

  const plain = await context.newPage();
  await plain.goto(`/c#${bearerFragment('t', 59)}`);
  await expect(plain.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(plain.locator('.steps-row')).toBeHidden();
  expect(problems).toEqual([]);
});
