// The H1 objective fixes (notes/design-h1/decisions.json "objective_fixes"; branch h-fix-plain): wrong or broken things
// on the pages, fixed without touching the look. Each test failed before its fix.
import { bech32m } from '@scure/base';
import { expect, test } from '@playwright/test';

test.beforeEach(async ({ context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
});

// ---- every page (items 1, 2) ----

test('every page links the source at its current name, and the landing page does not describe a link form the site never hands out (items 1, 2)', async ({ page }) => {
  for (const path of ['/', '/s', '/c', '/k']) {
    await page.goto(path);
    await expect(page.locator('#testnet-banner a')).toHaveAttribute('href', 'https://github.com/ryansgao/ZecDrop');
  }
  await page.goto('/');
  await expect(page.locator('main')).toContainText('Got a ZecDrop link? Just open it.');
  await expect(page.locator('main')).not.toContainText('/c#');
});

// ---- send page (items 3-8, 10-13; lead 7's A and B) ----

async function waitMade(page, resultSel) {
  await page.locator(`${resultSel}[data-ready="1"]:visible, #form-error:visible`).first().waitFor({ timeout: 30_000 });
  if (await page.locator('#form-error').isVisible()) throw new Error(`send form error: ${(await page.locator('#form-error').textContent()).trim()}`);
}

/** Replaces the claim engine's Web Worker: every scan answers `sum` (an empty card unless given). */
async function stubScan(page, sum = {}) {
  await page.addInitScript((sum) => {
    window.Worker = class {
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(m) {
        const s = {
          network: 'testnet', birthday: 4_700_000, tip: 4_700_010, balanceZats: 0, spendableZats: 0, pendingZats: 0, notes: 0, spendableNotes: 0,
          unsupportedOrchardZats: 0, spentZats: 0, lastSpentHeight: null, spentBy: [], tipTime: Math.floor(Date.now() / 1000) - 20,
          minConfirmations: 10, blocksToWait: 0, feeZats: 0, sweepZats: 0, passOnFaceZats: null, ...(window.__sum ?? sum),
        };
        setTimeout(() => this.onmessage?.({ data: { id: m.id, result: m.op === 'scan' ? s : true } }), 5);
      }
      terminate() {}
    };
  }, sum);
}

async function chainConfig(page, extra = {}) {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true, confirmPollMs: 40, ...extra } });
  });
}

async function makeBearer(page, amount = '0.05') {
  await page.goto('/s');
  await page.locator('#amount').fill(amount);
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
}

test('Send by message: funding steps name no wallet the test network cannot use, and the take-back is this site\'s claim page with its link (item 3)', async ({ page, baseURL }) => {
  await makeBearer(page);
  const ask = page.locator('#bearer-result .fund-ask');
  await expect(ask).toContainText("Pay it from your Zcash wallet: scan the code, or copy the payment request and paste it in your wallet's Send.");
  await expect(ask).not.toContainText('Zodl');
  const link = await page.locator('#bearer-link').inputValue();
  await expect(page.locator('#bearer-result')).toContainText('To take it back, open your copy of the link on this site and use Send to my Zcash address');
  await expect(page.locator('#bearer-result')).not.toContainText('redeeming the same link in your Zodl');
  await expect(page.locator('#bearer-here-link')).toHaveText(`${baseURL}/c#${link.split('#')[1]}`);
});

test('Post to @handle: the reclaim field\'s placeholder fits a phone and its help line says it can stay empty; Regtest is a dev-only choice (items 6, 12)', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/s');
  await page.locator('#mode-x').check();
  await expect(page.locator('#from')).toHaveAttribute('placeholder', '@yourhandle');
  expect(await page.locator('#from').evaluate((el) => {
    const c = document.createElement('canvas').getContext('2d');
    const st = getComputedStyle(el);
    c.font = `${st.fontSize} ${st.fontFamily}`;
    return c.measureText(el.placeholder).width <= el.clientWidth - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight);
  })).toBe(true);
  await expect(page.locator('#from-help')).toContainText('Leave it empty for no take-back through X.');
  await expect(page.locator('#network option[value="r"]')).toHaveCount(1); // the dev server is mock mode
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, mode: 'real' } });
  });
  await page.goto('/s#a=0.1');
  await expect(page.locator('#network option[value="r"]')).toHaveCount(0);
  await expect(page.locator('#network')).toHaveValue('t');
});

test('@handle lookup down or the account unknown: the line asks for the @handle again, with the numeric id as a second sentence (item 5)', async ({ page }) => {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devResolver: false, lookup: true } });
  });
  let answer = { status: 502, json: { error: 'x_lookup_failed' } };
  await page.route('**/api/attestor/lookup*', (route) => route.fulfill(answer));
  await page.goto('/s');
  await page.locator('#mode-x').check();
  await page.locator('#to').fill('@alice');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toHaveText('Could not look up @handles just now. Try again in a minute. You can also enter the numeric X id.');
  answer = { status: 404, json: { error: 'no_such_account' } };
  await page.locator('#to').fill('@nobody_here');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toHaveText('No X account with that @handle. Check the spelling. You can also enter the numeric X id.');
});

test('production lookup, numeric id: the untagged post does not speak to every follower as "you" (item 4)', async ({ page }) => {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devResolver: false, lookup: true } });
  });
  await page.goto('/s#to=9999&a=0.5');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  const text = new URL(await page.locator('#post').getAttribute('href')).searchParams.get('text');
  expect(text).toBe(`A ZecDrop for one X account (only that account can open it): ${await page.locator('#post-link').inputValue()}`);
});

test('phone: the short link wraps instead of being cut off, and link fields are 16 px so iOS does not zoom in (items 7, 8)', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/s#to=1234&a=0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  const field = page.locator('#post-link');
  expect(await field.evaluate((el) => el.tagName)).toBe('TEXTAREA');
  expect(await field.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const sel of ['#post-link', '#sealed']) expect(parseFloat(await page.locator(sel).evaluate((el) => getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
});

test('a card with no reclaim copy: step 3 says the backup is the only way back, shows it and how to use it (item 10)', async ({ page, baseURL }) => {
  await page.goto('/s#to=1234&a=0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  await expect(page.locator('#backup-head')).toHaveText('3. Save your take-back link (your only way back)');
  const backup = await page.locator('#backup-link').inputValue();
  expect(backup).toMatch(/^https:\/\/gift\.zodl\.com\/#v=1&key=zgifttest/);
  await expect(page.locator('#result')).toContainText('To take the money back, open this link on this site and use Send to my Zcash address');
  await expect(page.locator('#backup-here-link')).toHaveText(`${baseURL}/c#${backup.split('#')[1]}`);
  // With a reclaim copy, the backup stays optional.
  await page.goto('/s#to=1234&a=0.05&from=5678');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#from-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  await expect(page.locator('#backup-head')).toHaveText('3. Optional: save a reclaim backup');
});

test('missing birthday height: the error opens the folded field and puts the cursor in it (item 13)', async ({ page }) => {
  await page.goto('/s');
  await page.locator('#amount').fill('0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#height').evaluate((el) => (el.value = ''));
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText('Enter the birthday height (a block number).');
  await expect(page.locator('details:has(#height)')).toHaveAttribute('open', '');
  await expect(page.locator('#height')).toBeFocused();
});

test('a made card goes out of date when the form changes; Make card and leaving ask first while its link was not copied (item 11)', async ({ page }) => {
  await chainConfig(page);
  await stubScan(page);
  await makeBearer(page, '0.05');
  // Editing the amount: the result says it is still for 0.05 and its pay buttons are off.
  await page.locator('#amount').fill('0.07');
  await expect(page.locator('#bearer-result .stale-note')).toHaveText('Out of date: this card is still for 0.05 ZEC. Its pay buttons are off; tap Make card for a card with what you changed.');
  for (const id of ['#copy-amount', '#copy-request', '#copy-bearer-address']) await expect(page.locator(id)).toBeDisabled();
  await expect(page.locator('#fund-request')).toBeHidden();
  // The link was not copied: Make card asks, and No keeps the card.
  const asked = [];
  page.once('dialog', (d) => {
    asked.push(d.message());
    d.dismiss();
  });
  await page.locator('#make').click();
  expect(asked).toEqual(['Replace this card? Its link was not copied.']);
  await expect(page.locator('#bearer-result')).toBeVisible();
  const first = await page.locator('#bearer-link').inputValue();
  // Leaving the page asks too, while the funding watch runs and the link was not copied.
  expect(await page.evaluate(() => {
    const e = new Event('beforeunload', { cancelable: true });
    dispatchEvent(e);
    return e.defaultPrevented;
  })).toBe(true);
  // Copied: no more asking; Make card makes a fresh card for 0.07.
  await page.locator('#copy-link').click();
  await expect(page.locator('#copy-link')).toHaveText('Copied: send it privately');
  expect(await page.evaluate(() => {
    const e = new Event('beforeunload', { cancelable: true });
    dispatchEvent(e);
    return e.defaultPrevented;
  })).toBe(false);
  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  expect(await page.locator('#bearer-link').inputValue()).not.toBe(first);
  await expect(page.locator('#bearer-result .stale-note')).toBeHidden();
  await expect(page.locator('#copy-amount')).toBeEnabled();
  await expect(page.locator('#bearer-result .fund-ask')).toContainText('0.0701');
});

test('a funded card whose link was copied: Make card still asks before replacing it (item 11)', async ({ page }) => {
  await chainConfig(page);
  await stubScan(page, { balanceZats: 5_010_000, spendableZats: 5_010_000 });
  await makeBearer(page, '0.05');
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'funded');
  await page.locator('#copy-link').click();
  const asked = [];
  page.once('dialog', (d) => {
    asked.push(d.message());
    d.dismiss();
  });
  await page.locator('#make').click();
  expect(asked).toEqual(['Replace this card? It has money on it: keep its link before you make another.']);
  await expect(page.locator('#bearer-result')).toBeVisible();
});

test('the session read fails (502, 429, or no answer): a sender with no sign of a sign-in still makes a card, unsigned; a tab back from sign-in is stopped (lead 7 A, B)', async ({ page }) => {
  for (const status of [502, 429]) {
    await page.unroute(/\/api\/attestor\/session$/).catch(() => {});
    await page.route(/\/api\/attestor\/session$/, (r) => r.fulfill({ status, json: { error: status === 429 ? 'rate_limited' : 'bad_gateway' } }));
    await page.goto(`/s#to=1234&a=0.0${status === 502 ? 5 : 6}`);
    await expect(page.locator('#height')).not.toHaveValue('');
    await expect(page.locator('#sender-signin')).toBeVisible();
    await page.locator('#to-confirm').check();
    await page.locator('#make').click();
    await waitMade(page, '#result');
    await expect(page.locator('#sender-line')).toContainText('not signed in with X');
    expect(new URLSearchParams((await page.locator('#sealed').inputValue()).split('#')[1]).get('p')).toBeNull();
  }
  // Back from X sign-in, the read fails: Make card stops, naming a busy site too.
  await page.goto('/s#signed_in=1');
  await page.locator('#mode-x').check();
  await page.locator('#to').fill('1234');
  await page.locator('#amount').fill('0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText('Could not check your X sign-in just now (this site did not answer or is busy), so the card was not made. Try again in a minute.');
  await expect(page.locator('#result')).toBeHidden();
});
