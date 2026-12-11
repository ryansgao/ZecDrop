// End to end: dev server + mock attestor + mock relayer (NEAR gate + MPC stand-in) + mock key service + system Chromium.
// Send page makes a testnet card for X id 1234 (sealed with the NEAR CKD mapping) -> claim page opens it as mock:1234
// through /api/near/claim (d = C − a·Y) -> the copied gift.zodl.com link carries the same 32-byte secret. mock:9999
// must fail. One regtest card goes through the key service instead. X's in-app viewer gets the "Open in Safari" hint.
import { bech32m } from '@scure/base';
import { expect, test } from '@playwright/test';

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
 * Makes a card on /s from a bot-style send link (Post mode). A reclaim id that came from the link must be confirmed
 * with the "This is my own X account" tick. Returns the sealed link, the backup's secret, and the card address.
 */
async function makeCard(page, { to = '1234', amount = '0.05', from = '5678', network = null } = {}) {
  await page.goto(`/s#to=${to}&a=${amount}&from=${from}`);
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#to')).toHaveValue(to);
  await expect(page.locator('#height')).not.toHaveValue('');
  if (network) {
    await page.locator('details summary').click();
    await page.locator('#network').selectOption(network);
  }
  if (from) await page.locator('#from-confirm').check();
  await page.locator('#make').click();
  await waitMade(page);
  const sealed = await page.locator('#sealed').inputValue();
  const address = (await page.locator('#address').textContent()).trim();
  await page.locator('#copy-backup').click();
  const backup = await clipboard(page);
  return { sealed, address, backup, secret: giftSecret(backup, network || 't').hex };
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

async function signIn(page, xId) {
  await page.locator('#signin-btn').click();
  await page.locator('#mock-id').fill(xId);
  await page.locator('#mock-go').click();
}

test.beforeEach(async ({ context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
});

test('testnet card for X id 1234: sealed on /s (NEAR mapping), opened on /c as mock:1234 through the relayer, same secret in the Zodl link', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  const sendCalls = apiCalls(page);
  const card = await makeCard(page);
  // Sealed offline with the dev relayer's gate and MPK (the dev server's override): no key service request at all.
  await expect(page.locator('#sealed-to')).toHaveText('Sealed to the dev key network (gate zcard-gate-dev.test), not NEAR testnet: dev only.');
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
  expect(post.searchParams.get('text')).toBe(`@alice I sent you some ZEC (private Zcash). Only your X account can claim it: ${card.sealed}`);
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
  await expect(claim.locator('#from')).toHaveText('the link says it is from @bob');
  // The link's amount is never shown as fact before the card opens (FORMAT-v2 §2).
  await expect(claim.locator('#amount-note')).toHaveText('the link says 0.05 ZEC; the real amount shows once the card opens');
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-as')).toHaveText('Opened as X account #1234.');
  // No light-wallet server in this run, so the page says what the amount rests on: the v=2 binding, then the wallet.
  await expect(claim.locator('#amount-note')).toHaveText('the link says 0.05 ZEC (the link was not edited after it was made); your wallet shows the real amount');
  await expect(claim.locator('#card-address')).toHaveText(card.address);
  await claim.locator('#copy-gift').click();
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

test('an edited amount (the 11 Dec report: &a=10000000) is shown only as the link\'s claim, and the card then refuses to open', async ({ page, baseURL }) => {
  // No reclaim copy, so each try is one relayer claim (the mock relayer allows 10 per minute per address).
  const card = await makeCard(page, { from: '' });
  const edited = card.sealed.replace('&a=0.05', '&a=10000000');
  expect(edited).not.toBe(card.sealed);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.goto(edited);
  await expect(claim.locator('#amount-note')).toHaveText('the link says 10000000 ZEC; the real amount shows once the card opens');
  await signIn(claim, '1234');
  await expect(claim.locator('#claim-error')).toContainText('the link was changed after it was made', { timeout: 30_000 });
  await expect(claim.locator('#opened')).toBeHidden();
  // Removing the amount is an edit too (other fields: packages/seal link tests). This browser is signed in now, so the
  // next visits open through the session (B2) with one tap: the edit is refused on that path too.
  await claim.goto('about:blank');
  await claim.goto(card.sealed.replace('&a=0.05', ''));
  await claim.locator('#session-open').click();
  await expect(claim.locator('#claim-error')).toContainText('the link was changed after it was made', { timeout: 30_000 });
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
  await expect(page.locator('#sealed-to')).toHaveText('Sealed with the regtest key service (dev only).');
  expect(card.sealed).toContain('#v=2&n=r&');
  const claim = await page.context().newPage();
  const claimProblems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  await claim.goto(card.sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await claim.locator('#copy-gift').click();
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
  await expect(claim.locator('#claim-error')).toContainText("X account #9999 can't open this card. Either it was sealed to a different account, or the link was changed", { timeout: 30_000 });
  // Both envelopes were tried through the NEAR path: d is released for 9999's own identities, which open neither.
  expect(calls.filter((p) => p !== '/api/config')).toEqual(['/api/attestor/session', '/api/attestor/attest', '/api/near/claim', '/api/attestor/attest', '/api/near/claim']);
  await expect(claim.locator('#opened')).toBeHidden();

  // The sender's reclaim envelope opens for 5678, with the same secret.
  await claim.locator('#mock-id').fill('5678');
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-as')).toContainText('#5678, the sender');
  await claim.locator('#copy-gift').click();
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
  await expect(claim.locator('#signin-why')).toContainText('ZecDrop reads only your numeric account id, once');
  await expect(claim.locator('#signin-why')).toContainText('It can never post, read your messages, or follow anyone.');
  await expect(claim.locator('#signin-inapp')).toBeHidden();
  await expect(claim.locator('#session')).toBeHidden();
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  // Second card, same browser: the X sign-in is replaced by "Open the card as …"; nothing is claimed before the tap.
  const again = await page.context().newPage();
  const againProblems = guard(again, baseURL);
  const calls = apiCalls(again);
  await again.goto(second.sealed);
  await expect(again.locator('#session')).toContainText('Signed in as X account #1234 on this browser.');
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
  await expect(again.locator('#opened-as')).toHaveText('Opened as X account #1234.');
  await expect(again.locator('#session-open')).toBeHidden();
  await again.locator('#copy-gift').click();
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
  await expect(claim.locator('#claim-error')).toContainText('If you have another X account, sign in with that one below.', { timeout: 30_000 });
  await expect(claim.locator('#session-open')).toBeHidden();
  // The key arrived; it just is not this card's key: the key step is done and the last step failed, not the key network.
  await expect(claim.locator('#ostep-key')).toHaveAttribute('data-state', 'done');
  await expect(claim.locator('#ostep-open')).toHaveAttribute('data-state', 'failed');
  await expect(claim.locator('#signin-btn')).toBeVisible();
  await expect(claim.locator('#signin-btn')).toBeEnabled();
  await expect(claim.locator('#opened')).toBeHidden();
  // Signing in as the right account from here still works (the mock sign-in replaces the session).
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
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
  await expect(claim.locator('#claim-error')).toContainText('Your sign-in on this browser has ended');
  await expect(claim.locator('#open-steps')).toBeHidden();
  await expect(claim.locator('#signin-btn')).toBeVisible();
  await expect(claim.locator('#signin-btn')).toBeEnabled();
  expect(problems).toEqual([]);
});

test("X's in-app viewer (iPhone UA) shows the Open in Safari hint, and the claim still works there", async ({ browser, page, baseURL }) => {
  const card = await makeCard(page);
  const ctx = await browser.newContext({ userAgent: IPHONE_X_APP_UA });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const claim = await ctx.newPage();
  await claim.goto(card.sealed);
  await expect(claim.locator('#inapp')).toBeVisible();
  await expect(claim.locator('#inapp')).toContainText("You're in X's built-in viewer");
  await expect(claim.locator('#open-safari')).toBeVisible();
  await expect(claim.locator('#signin-inapp')).toContainText('X asks you to sign in once in this window');
  expect(await claim.locator('#open-safari').getAttribute('href')).toBe(`x-safari-${card.sealed}`);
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
  await expect(claim.locator('#from')).toHaveText('not given');
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await claim.locator('#copy-gift').click();
  expect(giftSecret(await clipboard(claim)).hex).toBe(card.secret);
});

test('typing a @handle (mock resolver) with no bot link and no reclaim copy', async ({ page }) => {
  await page.goto('/s');
  await page.locator('#mode-x').check();
  await page.locator('#to').fill('@alice');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toContainText('X account #1234 · @alice');
  await page.locator('#amount').fill('0.1');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await waitMade(page);
  const sealed = await page.locator('#sealed').inputValue();
  expect(sealed).toMatch(/#v=2&n=t&h=\d+&r=[A-Za-z0-9_-]{247}&a=0\.1$/);
  await expect(page.locator('#post')).toHaveText('Post to @alice');
  // Bad input is refused on the page, not "repaired".
  await page.locator('#amount').fill('0.123456789');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('at most 8 decimals');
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
  await expect(page.locator('#bad-link')).toContainText('damaged or incomplete');
  await expect(page.locator('#card')).toBeHidden();
});

// ---- reclaim account from the send link (from=) is never trusted silently ----

test('crafted /s#to=1234&a=0.5&from=9999: reclaim account shown outside <details>, named, and needs an explicit tick', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.goto('/s#to=1234&a=0.5&from=9999');
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#from')).toBeVisible();
  expect(await page.locator('details #from').count()).toBe(0);
  await expect(page.locator('#from')).toHaveValue('9999');
  await expect(page.locator('#from-info')).toContainText('Reclaim copy goes to @mallory (X account #9999)');
  await expect(page.locator('#from-info')).toContainText('new account (under 30 days)');
  await expect(page.locator('#from-confirm-row')).toBeVisible();
  await expect(page.locator('#height')).not.toHaveValue('');

  // Without the tick: refused, nothing made.
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('the link you opened chose @mallory (X account #9999)');
  await expect(page.locator('#result')).toBeHidden();

  // Editing the field resets the tick; a value the sender typed needs none.
  await page.locator('#from-confirm').check();
  await page.locator('#from').fill('5678');
  await page.locator('#from').blur();
  await expect(page.locator('#from-confirm')).not.toBeChecked();
  await expect(page.locator('#from-info')).toContainText('@bob (X account #5678)');
  await expect(page.locator('#from-confirm-row')).toBeHidden();
  await page.locator('#make').click();
  await waitMade(page);
  expect(await page.locator('#sealed').inputValue()).toMatch(/&s=[A-Za-z0-9_-]{247}&a=0\.5&from=bob$/);

  // Back to the link's value: the tick is required again, and with it the card is made.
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
  await page.locator('#from').fill('');
  await page.locator('#from').blur();
  await expect(page.locator('#from-info')).toBeHidden();
  await page.locator('#make').click();
  await waitMade(page);
  expect(await page.locator('#sealed').inputValue()).not.toContain('&s=');
  expect(problems).toEqual([]);
});

/** The send page's sign-in (mock mode: POST /api/attestor/session/mock); the real one goes to X (tested below). */
async function senderSignIn(page, xId = '5678', handle = 'bob') {
  await page.locator('#sender-signin-btn').click();
  await page.locator('#sender-mock-id').fill(xId);
  await page.locator('#sender-mock-handle').fill(handle);
  await page.locator('#sender-mock-go').click();
  await expect(page.locator('#sender-name')).toHaveText(`@${handle} (X account #${xId})`);
}

test('signed-in sender: the reclaim account defaults to them, not to the link\'s from=', async ({ page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.goto('/s#to=1234&a=0.5&from=9999');
  await expect(page.locator('#from')).toHaveValue('9999');
  await senderSignIn(page);
  await expect(page.locator('#from')).toHaveValue('5678');
  await expect(page.locator('#from-info')).toContainText('@bob (X account #5678), the account you are signed in with');
  await expect(page.locator('#from-note')).toContainText('asked for the reclaim copy to go to @mallory (X account #9999)');
  await expect(page.locator('#from-confirm-row')).toBeHidden();
  await page.locator('#make').click();
  await waitMade(page);
  expect(await page.locator('#sealed').inputValue()).toMatch(/&s=[A-Za-z0-9_-]{247}&a=0\.5&from=bob&p=5678\.\d+\.[A-Za-z0-9_-]{86}$/);

  // Choosing the link's account instead (different from the signed-in sender) needs the explicit tick.
  await page.locator('#from').fill('9999');
  await page.locator('#from').blur();
  await expect(page.locator('#from-confirm-row')).toBeVisible();
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('@mallory (X account #9999)');
  await expect(page.locator('#result')).toBeHidden();
  expect(problems).toEqual([]);
});

// ---- sender checked with X (BACKLOG A2) ----

test('signed-in sender (A2): the link carries a sender proof, and the claim page shows "@bob — checked with X" before anyone signs in', async ({ browser, page, baseURL }) => {
  const problems = guard(page, baseURL);
  await page.goto('/s#to=1234&a=0.05');
  await expect(page.locator('#sender-signin')).toContainText('Recommended: sign in with X.');
  await senderSignIn(page);
  await expect(page.locator('#sender-session')).toContainText('the claim page will show this card is from you, checked with X');
  await expect(page.locator('#from')).toHaveValue('5678');
  await page.locator('#make').click();
  await waitMade(page);
  const sealed = await page.locator('#sealed').inputValue();
  expect(sealed).toMatch(new RegExp(`^${baseURL}/c#v=2&n=t&h=\\d+&r=[A-Za-z0-9_-]{247}&s=[A-Za-z0-9_-]{247}&a=0\\.05&from=bob&p=5678\\.\\d{10}\\.[A-Za-z0-9_-]{86}$`));
  await expect(page.locator('#sender-line')).toHaveText('The claim page shows this card as sent by @bob, checked with X.');
  const post = new URL(await page.locator('#post').getAttribute('href'));
  expect(post.searchParams.get('text')).toContain(sealed);

  // The recipient's own browser: nobody signed in there.
  const ctx = await browser.newContext();
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const claim = await ctx.newPage();
  const claimProblems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  await claim.goto(sealed);
  await expect(claim.locator('#from')).toHaveText('@bob — checked with X');
  await expect(claim.locator('#from')).toHaveAttribute('data-checked', '1');
  await expect(claim.locator('#fields-note')).toContainText('signed in with X as @bob (X account #5678)');
  await expect(claim.locator('#signin-btn')).toBeVisible(); // shown before the recipient signs in
  await expect(claim.locator('#session')).toBeHidden();
  expect(calls).toContain('/api/near/config'); // the attestor key, as the gate holds it
  expect(calls).not.toContain('/api/attestor/attest');
  // The proof sits outside the envelopes: the card opens as usual and the sender stays checked.
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#from')).toHaveText('@bob — checked with X');
  expect(problems).toEqual([]);
  expect(claimProblems).toEqual([]);
  await ctx.close();
});

test('sender proof tampered, moved to another card or removed: the claim page falls back to "the link says"', async ({ browser, page, baseURL }) => {
  await page.goto('/s#to=1234&a=0.05');
  await senderSignIn(page);
  await page.locator('#make').click();
  await waitMade(page);
  const signed = await page.locator('#sealed').inputValue();
  // A second card, from a sender who did not sign in.
  await page.locator('#sender-signout').click();
  await expect(page.locator('#sender-signin-btn')).toBeVisible();
  await page.locator('#from').fill('');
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
    await expect(claim.locator('#from'), what).toHaveText(`the link says it is from @${from}`);
    await expect(claim.locator('#from'), what).not.toHaveAttribute('data-checked', '1');
    await expect(claim.locator('#fields-note'), what).toContainText('never shows them as fact');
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
  await expect(page.locator('#sender-signin-btn')).toBeVisible();
  await expect(page.locator('#sender-line')).toHaveText('You are not signed in with X, so the claim page shows the sender only as "the link says".');
  expect(calls.filter((p) => p.startsWith('/api/attestor/session/') || p.startsWith('/api/near'))).toEqual([]);
  const claim = await page.context().newPage();
  await claim.goto(card.sealed);
  await expect(claim.locator('#from')).toHaveText('the link says it is from @bob');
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
  await expect(page.locator('#sender-name')).toHaveText('@bob (X account #5678)');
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
  await expect(page.locator('#sender-error')).toHaveText('X sign-in was cancelled or refused. Try signing in again.');
  await expect(page.locator('#amount')).toHaveValue('0.3');
  expect(new URL(page.url()).hash).toBe('#to=1234');
  expect(problems).toEqual([]);
});

// ---- claim page: from= is the link's claim; X sign-in returns ----

test('claim page: from= is labelled as what the link says, even a forged one', async ({ page, baseURL }) => {
  const card = await makeCard(page);
  const claim = await page.context().newPage();
  await claim.goto(card.sealed.replace('&from=bob', '&from=elonmusk'));
  await expect(claim.locator('#from')).toHaveText('the link says it is from @elonmusk');
  await expect(claim.locator('#card')).toContainText('never shows them as fact');
  await claim.goto(`${baseURL}/s`);
  await claim.goto(card.sealed.replace('&from=bob', '&from=5678'));
  await expect(claim.locator('#from')).toHaveText('the link says it is from X account #5678');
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
  for (const [stray, says] of [['/c#x_id=1234&expiry=1&i0=aa&a0=bb', 'You are signed in with X now'], ['/c#error=x_denied', 'sign in from there']]) {
    const p = await context.newPage();
    await p.goto(stray);
    await expect(p.locator('#bad-link')).toContainText('the card is not in this tab');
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
    await expect(claim.locator('#opened-as')).toHaveText('Opened as X account #1234.');
    expect(new URL(claim.url()).hash).toBe(`#${frag}`); // the attestations are gone from the address bar
    expect(await claim.evaluate(() => sessionStorage.getItem('zcard-claim-pending'))).toBeNull(); // the app key is wiped
    await claim.locator('#copy-gift').click();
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
  await expect(claim.locator('#claim-error')).toHaveText('Could not open the card: The one-time sign-in proof expired before the key network answered (it lasts 5 minutes). Try again.');
  fail = 'near_timeout';
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#claim-error')).toContainText('taking longer than usual'); // and Try again is offered (wait.spec.mjs)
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
  await expect(err).toContainText('tried many times with your X account in the last hour. Try again in 25 minutes', { timeout: 30_000 });
  await expect(err).not.toContainText('connection');
  fail = 'down';
  await claim.locator('#mock-go').click();
  await expect(err).toHaveText("Could not open the card: This site's claim service is not answering right now. Try again in a few minutes; the card stays sealed and safe.");
  fail = 'offline';
  await claim.locator('#mock-go').click();
  // No answer at all: the key may still arrive, so the sign-in is kept for Try again (wait.spec.mjs).
  await expect(err).toHaveText('Could not open the card: The connection dropped while waiting for the key network. The card stays sealed and safe. Tap Try again and keep this page open while it works; it picks up the same request, with no new sign-in.');
  fail = 'edge_timeout';
  await claim.locator('#mock-go').click();
  // The edge's bare 504 is the same wait as near_timeout.
  await expect(err).toHaveText('Could not open the card: The key network is taking longer than usual to answer. The card stays sealed and safe. Tap Try again and keep this page open while it works; it picks up the same request, with no new sign-in.');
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
    const params = new URLSearchParams({ x_id: xId });
    const envs = [link.recipient, link.sender].filter(Boolean);
    for (let i = 0; i < envs.length; i++) {
      const r = await fetch('/api/attestor/attest', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ x_access_token: `mock:${xId}`, x_id: xId, salt: hex(seal.envelopeSalt(envs[i])), network: link.network, app_pk: app.appPkHex }),
      });
      const att = await r.json();
      if (i === 0) params.set('expiry', String(att.expiry));
      params.set(`i${i}`, att.identity);
      params.set(`a${i}`, att.attestation);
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
  for (const [status, code, says] of [[502, 'near_unavailable', 'Could not reach the key network'], [401, 'attestation_expired', 'proof expired'], [504, 'near_timeout', 'stays sealed and safe; try again']]) {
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
  await expect(other.locator('#signin-btn')).toBeVisible();
  await expect(other.locator('#signin-btn')).toBeEnabled();
});

test('returning visitor: a key network failure after "Open the card as …" says to try again, and the same button retries', async ({ page, baseURL }) => {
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
  for (const [status, code, says] of [[502, 'near_unavailable', 'Could not reach the key network'], [504, 'near_timeout', 'took too long'], [401, 'attestation_expired', 'proof expired'], [503, 'ckd_failed', 'did not answer this time']]) {
    fail = [status, code];
    await again.locator('#session-open').click();
    await expect(again.locator('#claim-error')).toContainText(says, { timeout: 30_000 });
    // The advice fits the screen: no "Sign in again" while the only button is "Open the card as …".
    await expect(again.locator('#claim-error')).not.toContainText('Sign in');
    await expect(again.locator('#ostep-key')).toHaveAttribute('data-state', 'failed');
    await expect(again.locator('#session-open')).toBeVisible();
    await expect(again.locator('#session-open')).toBeEnabled();
    await expect(again.locator('#signout-btn')).toBeEnabled();
    await expect(again.locator('#signin')).toBeHidden();
  }
  await again.locator('#session-open').click();
  await expect(again.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await again.locator('#copy-gift').click();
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
  await claim.goto(card.sealed);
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
  // X signs the browser in (the callback sets the session) and comes back in a new tab.
  await start.evaluate(() => fetch('/api/attestor/session/mock', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x_access_token: 'mock:1234', handle: 'alice' }),
  }));
  const other = await context.newPage();
  const problems = guard(other, baseURL);
  await other.goto('/c#x_id=1234&expiry=1&i0=aa&a0=bb');
  await expect(other.locator('#card')).toBeVisible();
  expect(new URL(other.url()).hash).toBe(`#${frag}`);
  await expect(other.locator('#bad-link')).toBeHidden();
  await expect(other.locator('#session-open')).toHaveText('Open the card as @alice');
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
  await expect(late.locator('#bad-link')).toContainText('You are signed in with X now, but the card is not in this tab');
  await expect(late.locator('#bad-link')).toContainText('Open the card as @alice');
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
  await expect(claim.locator('#claim-error')).toHaveText('Could not open the card: The one-time sign-in proof expired before the key network answered (it lasts 5 minutes). Try again.', { timeout: 30_000 });
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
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
  await expect(claim.locator('#claim-error')).toContainText('This X account was used to open cards many times in the last hour. Try again in an hour; the card stays sealed and safe.');
  code = 'rate_limited';
  await claim.locator('#session-open').click();
  await expect(claim.locator('#claim-error')).toContainText('Too many tries from this network just now. Wait a minute, then try again.');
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
  await expect(page.locator('#sealed-to')).toHaveText('Sealed to the NEAR testnet key network (gate zcard-gate-fd10ef.testnet).');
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
  await expect(page.locator('#bearer-warning')).toHaveText('Anyone who sees this link can take the money — send it privately, never in a public post.');
  await expect(page.locator('#bearer-result')).toContainText('The recipient pastes it into Zodl → Redeem Gift Card');
  await expect(page.locator('#bearer-result .made-by')).toContainText('Your browser made the card key');

  const link = await page.locator('#bearer-link').inputValue();
  expect(link).toMatch(/^https:\/\/gift\.zodl\.com\/#v=1&key=zgifttest1[02-9ac-hj-np-z]+&height=\d+&amount=0\.05$/);
  await page.locator('#copy-link').click();
  expect(await clipboard(page)).toBe(link);
  const scure = giftSecret(link, 't'); // 32 bytes, HRP zgifttest, decoded independently of packages/card
  const parsed = await wasmParse(page, link);
  expect(parsed.secretHex).toBe(scure.hex);
  expect(parsed.n).toBe('t');
  expect(String(parsed.height)).toBe(scure.height);
  await expect(page.locator('#bearer-address')).toHaveText(parsed.address);
  await expect(page.locator('#bearer-result .fund-amount')).toHaveText('0.0501');
  await page.locator('#copy-bearer-address').click();
  expect(await clipboard(page)).toBe(parsed.address);
  // The share button exists only where the browser has a share sheet.
  expect(await page.locator('#share-link').isVisible()).toBe(await page.evaluate(() => typeof navigator.share === 'function'));

  // Regtest: the key's HRP follows the network.
  await page.locator('details summary').click();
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
  await expect(page.locator('#share-link')).toBeVisible();
  await page.locator('#share-link').click();
  const shared = await page.evaluate(() => window.__shared);
  expect(shared).toHaveLength(1);
  expect(shared[0].url).toBe(await page.locator('#bearer-link').inputValue());
  expect(shared[0].text).toContain('Redeem Gift Card');
  expect(shared[0].text).not.toContain('http');

  await page.locator('#mode-x').check();
  await expect(page.locator('#bearer-result')).toBeHidden();
  await expect(page.locator('#x-fields')).toBeVisible();
  // Post mode without a recipient: refused with a message, and waitMade fails fast on it.
  await page.locator('#make').click();
  await expect(waitMade(page)).rejects.toThrow('send form error: Enter who gets it');
  expect(problems).toEqual([]);
});

// ---- plain card links on /c and claiming in the browser (packages/engine) ----

/** A plain card link for 32 known bytes, built with @scure/base (independently of packages/card). */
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
  await expect(page.locator('#opened-as')).toContainText('The link says 0.25 ZEC');
  await page.locator('#copy-gift').click();
  const gift = await clipboard(page);
  expect(gift).toBe(`https://gift.zodl.com/#${frag.replace('&amount=0.25', '')}&amount=0.25`);
  expect(giftSecret(gift).hex).toBe('07'.repeat(32));
  await expect(page.locator('#card-address')).toHaveText(/^utest1/);
  // The e2e dev server has no LIGHTWALLETD_URL: the section says why and offers no buttons.
  await expect(page.locator('#here')).toBeVisible();
  await expect(page.locator('#here-off')).toContainText('no Zcash network connection');
  await expect(page.locator('#here-actions')).toBeHidden();
  // D1/D3: where to get Zodl, and which wallets take the money (research 2026-12-11).
  await expect(page.locator('#get-zodl a').first()).toHaveAttribute('href', 'https://apps.apple.com/us/app/zodl-zcash-wallet/id1672392439');
  await expect(page.locator('#get-zodl a').nth(1)).toHaveAttribute('href', 'https://play.google.com/store/apps/details?id=co.electriccoin.zcash');
  await page.locator('#wallets summary').click();
  await expect(page.locator('#wallets')).toContainText('Zodl, Vizor, Zingo, Zkool, Cake Wallet, Edge');
  await expect(page.locator('#wallets')).toContainText('Put it in Zodl first');
  await expect(page.locator('#wallets')).toContainText('it starts with utest1). This card is on testnet');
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
  await expect(page.locator('#here-error')).toHaveText('The money on this card is not confirmed yet. Keep this page open and press the button again in about 3 blocks (2 min).');
  await expect(page.locator('#pass-start')).toBeEnabled(); // pressing again re-checks from this page

  balance = 0;
  await page.goto('/');
  await page.goto(`/c#${bearerFragment('t', 9)}`);
  await expect(page.locator('#here-actions')).toBeVisible();
  await page.locator('#pass-start').click();
  await expect(page.locator('#here-error')).toHaveText('This card is empty: it was already claimed, or it has not been funded yet. If it is still being funded, keep this page open and press the button again in a few minutes.');
  expect(problems).toEqual([]);
});

test('plain card links: a mainnet card is not claimable here (testnet only); a damaged one is refused', async ({ page, request }) => {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true } });
  });
  await page.goto(`/c#${bearerFragment('m')}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#here-off')).toContainText('testnet-only');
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
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill('tmBsTi2xWTjUdEXnuTceL7fecEQKeWaPDJd');
  const grpc = [];
  page.context().on('request', (r) => r.url().includes('/api/lightwalletd/') && grpc.push(r.url()));
  await page.locator('#send-go').click();
  // D2: the refusal says what the address is and the way out.
  await expect(page.locator('#here-error')).toContainText('This is a transparent address (it starts with t), which would make the money public');
  await expect(page.locator('#here-error')).toContainText('put the money in Zodl first');
  await page.locator('#send-to').fill('hello');
  await page.locator('#send-go').click();
  await expect(page.locator('#here-error')).toContainText('This is not a testnet Zcash address. A shielded address starts with utest1.');
  expect(grpc).toEqual([]);

  // Damaged key (checksum): refused, nothing shown.
  const bad = bearerFragment('t').replace(/key=(z[a-z0-9]+)/, (_, k) => `key=${k.slice(0, -1)}${k.endsWith('q') ? 'p' : 'q'}`);
  await page.goto('/');
  await page.goto(`/c#${bad}`);
  await expect(page.locator('#bad-link')).toContainText('damaged or incomplete');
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
  const DOWN = 'Could not look up @handles just now. Enter the numeric X id, or try again in a minute.';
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
  await page.locator('#from').fill('@carol');
  await page.locator('#from').blur();
  await expect(page.locator('#from-info')).toHaveText(DOWN);
  await expect(page.locator('#from-confirm-row')).toBeHidden();
  // An account X says does not exist is still "Unknown".
  answer = { status: 404, json: { error: 'no_such_account' } };
  await page.locator('#to').fill('@nobody_here');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toHaveText('Unknown account. Check the @handle, or enter the numeric X id.');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText('Enter who gets it: a numeric X id.');
  // And a working lookup still resolves.
  answer = { status: 200, json: { id: '1234', handle: 'alice', created_at: '2015-01-01T00:00:00Z', followers: 10 } };
  await page.locator('#to').fill('@alice');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toContainText('X account #1234 · @alice');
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

  for (const bad of ['fail', tip + 100_000]) {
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
  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  await expect(page.locator('#height')).toHaveValue(String(tip - 5));
  await expect(page.locator('#height-note')).toHaveText(`From the latest block (${tip}), 5 blocks back.`);
  expect(new URLSearchParams((await page.locator('#bearer-link').inputValue()).split('#')[1]).get('height')).toBe(String(tip - 5));
  expect(problems).toEqual([]);
});

// ---- Pass it on: the new card's link is saved before money moves into it (stubbed claim engine) ----

test('Pass it on: no money moves until the new link is copied, shared or ticked; the new card survives a closed tab', async ({ context, page, baseURL }) => {
  const NEW = { link: `https://gift.zodl.com/#${bearerFragment('t', 12, '0.4999')}`, address: 'utest1stubnewcardaddress', amount: '0.4999' };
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
  await expect(page.locator('#pass-start')).toHaveText('Move the money into the new card');
  await expect(page.locator('#pass-start')).toBeDisabled();
  await expect(page.locator('#new-saved')).not.toBeChecked();
  await expect(page.locator('#here-balance')).toHaveText("The card holds 0.5 ZEC. Will move 0.4999 ZEC (after the 0.0001 ZEC network fee) once the new card's link is saved.");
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
  // Copy saves it.
  await again.locator('#copy-new').click();
  expect(await clipboard(again)).toBe(NEW.link);
  await expect(again.locator('#new-saved')).toBeChecked();
  await expect(again.locator('#pass-start')).toBeEnabled();
  expect(ops.map((o) => o.op)).not.toContain('sweep');
  await again.locator('#pass-start').click();
  await expect(again.locator('#tx')).toHaveAttribute('data-txid', TXID);
  await expect(again.locator('#tx-line')).toContainText('Moved 0.4999 ZEC into the new card');
  await expect(again.locator('#new-saved-row')).toBeHidden();
  // One new card in all, and the money went to it.
  expect(ops.filter((o) => o.op === 'passOnCard')).toHaveLength(1);
  expect(ops.filter((o) => o.op === 'sweep')).toEqual([{ op: 'sweep', to: NEW.address }]);
  await expect(again.locator('#step-confirm')).toHaveAttribute('data-state', 'done');
  expect(problems2).toEqual([]);
});

test('Pass it on: the native share sheet also counts as saving the new link', async ({ context, page, baseURL }) => {
  const NEW = { link: `https://gift.zodl.com/#${bearerFragment('t', 14, '0.1')}`, address: 'utest1stubsharedcard', amount: '0.1' };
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
  await expect(page.locator('#here-error')).toContainText('Keep the new card link above');
  await expect(page.locator('#pass-start')).toBeEnabled();
  expect(problems).toEqual([]);
  // Opened again in this browser: the kept card says a move into it was started.
  const again = await context.newPage();
  await again.goto(`/c#${bearerFragment('t', 13)}`);
  await expect(again.locator('#new-card')).toHaveAttribute('data-link', NEW.link);
  await expect(again.locator('#new-card-restored')).toContainText('started moving the money into it. If that move went through, the money is in this new card.');
});

test('Pass it on, then Send to my address: the unused new card is not shown as holding money, and a failed send does not point at it', async ({ context, page, baseURL }) => {
  const NEW = { link: `https://gift.zodl.com/#${bearerFragment('t', 16, '0.4999')}`, address: 'utest1stubunusedcard', amount: '0.4999' };
  const TXID = 'cd'.repeat(32);
  // Stand-in engine worker; a send to an address containing "fail" is refused by the network.
  const worker = `
    self.onmessage = ({ data: m }) => {
      const reply = (o) => self.postMessage({ id: m.id, ...o });
      if (m.op === 'checkAddress') return reply({ result: true });
      if (m.op === 'scan') return reply({ result: { balanceZats: 50000000, spendableZats: 50000000, sweepZats: 49990000, feeZats: 10000, unsupportedOrchardZats: 0, blocksToWait: 0 } });
      if (m.op === 'passOnCard') return reply({ result: ${JSON.stringify(NEW)} });
      if (m.op === 'sweep') return m.to.includes('fail') ? reply({ error: 'server: the network server refused it' }) : reply({ result: { txid: '${TXID}', valueZats: 49990000, feeZats: 10000 } });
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
  // The user switches to Send; the first send fails: the error does not send them to the unused new card.
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill('utest1failaddress');
  await page.locator('#send-go').click();
  await expect(page.locator('#here-error')).toContainText('the network server refused it');
  await expect(page.locator('#here-error')).not.toContainText('new card');
  // The second send goes through: the new card that never got money is gone from the page and from this browser.
  await page.locator('#send-to').fill('utest1myownaddress');
  await page.locator('#send-go').click();
  await expect(page.locator('#tx')).toHaveAttribute('data-txid', TXID);
  await expect(page.locator('#tx-line')).toContainText('Sent 0.4999 ZEC to your address');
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
