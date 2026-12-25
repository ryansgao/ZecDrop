// The H1 objective fixes (BACKLOG H1-F): wrong or broken things
// on the pages, fixed without touching the look. Each test failed before its fix.
import { bech32m } from '@scure/base';
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

const cardWasm = await import('../../packages/card/pkg/zcard.js');
await cardWasm.default({ module_or_path: readFileSync(new URL('../../packages/card/pkg/zcard_bg.wasm', import.meta.url)) });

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

test('no page sends a tester to a testnet Zodl: none exists, so the banner says to claim in the browser', async ({ page }) => {
  for (const path of ['/', '/s', '/c']) {
    await page.goto(path);
    await expect(page.locator('#testnet-banner')).toContainText('Test network: coins here (TAZ) have no value.');
    await expect(page.locator('body')).not.toContainText('Redeem in Zodl');
    await expect(page.locator('body')).not.toContainText('testnet build of Zodl');
    await expect(page.locator('body')).not.toContainText('redeem with a testnet wallet');
  }
});

// ---- send page (items 3-8, 10-13; review A and B) ----

async function waitMade(page, resultSel) {
  await page.locator(`${resultSel}[data-ready="1"]:visible, #form-error:visible`).first().waitFor({ timeout: 30_000 });
  if (await page.locator('#form-error').isVisible()) throw new Error(`send form error: ${(await page.locator('#form-error').textContent()).trim()}`);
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

/** The card made earlier is still on the page (shown again by "Back to your card" from step 1). */
async function cardKept(page, sel = '#result') {
  expect(await page.locator(sel).evaluate((el) => el.hidden)).toBe(false);
  await expect(page.locator(sel)).toHaveAttribute('data-ready', '1');
}

/** Opens every fold ("Details") that holds `sel`, as a tap on its summary would. */
async function openFold(page, sel) {
  await page.locator(`details:has(${sel})`).evaluateAll((ds) => ds.forEach((d) => { d.open = true; }));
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
  await expect(ask).toContainText("Includes 0.0001 for the claim's network fee");
  await expect(ask).not.toContainText('Zodl');
  await expect(page.locator('#bearer-result .step-2 .testnet-line')).toHaveText('Pay from a testnet wallet. Store apps use mainnet only.');
  const link = await page.locator('#bearer-link').inputValue();
  await expect(page.locator('#bearer-result')).toContainText('To take it back, open your copy on this site and use Send to my Zcash address.');
  await expect(page.locator('#bearer-result')).not.toContainText('redeeming the same link in your Zodl');
  await expect(page.locator('#bearer-here-link')).toHaveText(`${baseURL}/c#${link.split('#')[1]}`);
});

test('Post to @handle: the reclaim field\'s placeholder fits a phone and its help line says it can stay empty; Regtest is a dev-only choice (items 6, 12)', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/s');
  await page.locator('#mode-x').check();
  await page.locator('#from-open').click(); // signed out, the take-back field opens on request (design Z2 recheck 2)
  await expect(page.locator('#from')).toHaveAttribute('placeholder', '@yourhandle');
  expect(await page.locator('#from').evaluate((el) => {
    const c = document.createElement('canvas').getContext('2d');
    const st = getComputedStyle(el);
    c.font = `${st.fontSize} ${st.fontFamily}`;
    return c.measureText(el.placeholder).width <= el.clientWidth - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight);
  })).toBe(true);
  await expect(page.locator('#from-help')).toContainText('Leave empty for none.');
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
  await expect(page.locator('#to-info')).toHaveText("Couldn't look up @handles just now. Try again in a minute.");
  answer = { status: 404, json: { error: 'no_such_account' } };
  await page.locator('#to').fill('@nobody_here');
  await page.locator('#to').blur();
  await expect(page.locator('#to-info')).toHaveText('No X account with that @handle. Check the spelling.');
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
  expect(text).toBe(`ZEC for one X account (only that account can open it): ${await page.locator('#post-link').inputValue()}`);
});

test('phone: the short link is shown whole without its scheme, never cut off, its Copy link beside it (design Z2 layout check; was an ellipsis), and link fields are 16 px so iOS does not zoom in', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/s#to=1234&a=0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  const field = page.locator('#post-link');
  expect(await field.evaluate((el) => el.tagName)).toBe('TEXTAREA');
  await toStep(page, 3);
  // Shown whole without https://, nothing cut off, its Copy link pill beside it in the same row (design Z2 layout check).
  const shown = page.locator('#post-link-shown');
  await expect(shown).toHaveText((await field.inputValue()).replace(/^https?:\/\//, ''));
  expect(await shown.evaluate((el) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).overflowX === 'visible')).toBe(true);
  const [a, b] = [await shown.boundingBox(), await page.locator('#copy-post-link').boundingBox()];
  expect(a.height).toBeLessThan(50); // at most two lines
  // When it wraps, it wraps between the site and the path, never inside the host or the short id (checker nit 4). A short
  // id may hold a "-" (a break point): an id with one early is the hard case, so the shown id is swapped for one.
  const tops = await shown.evaluate((el) => {
    el.lastChild.textContent = 'd/a-bcdefghijklmn';
    const out = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      for (let i = 0; i < n.length; i++) {
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + 1);
        out.push([n.data[i], Math.round(r.getBoundingClientRect().top)]);
      }
    }
    return out;
  });
  const text = tops.map(([c]) => c).join('');
  const cut = text.indexOf('/d/') + 1; // the host with its slash, then "d/<id>"
  expect(cut).toBeGreaterThan(0);
  expect(new Set(tops.slice(0, cut).map(([, t]) => t)).size).toBe(1);
  expect(new Set(tops.slice(cut).map(([, t]) => t)).size).toBe(1);
  expect(a.x + a.width).toBeLessThanOrEqual(b.x);
  for (const sel of ['#post-link', '#sealed']) expect(parseFloat(await page.locator(sel).evaluate((el) => getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
});

test('a card with no reclaim copy: step 3 says the take-back link is the only way back and how to use it, with the unsealed key never on screen (item 10; review 1)', async ({ page, baseURL }) => {
  await page.goto('/s#to=1234&a=0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  // The way back is in step 2, before paying: the take-back link, which opens on this site.
  await expect(page.locator('#wayback-none')).toBeVisible();
  await expect(page.locator('#wayback-none')).toContainText('Take-back link');
  await expect(page.locator('#backup-how')).toHaveText('Your only way back. Keep it private; open it on this site to take the money back.');
  // Two take-back copies: the claim-page link (review round 2, finding 2), and the unsealed gift.zodl.com backup in step
  // 3's Details. A testnet card: no Zodl build opens that form, so it is not shown at all (H1-F4); its button still works.
  await expect(page.locator('#backup-head')).toHaveText('Take-back link for Zodl');
  await expect(page.locator('#copy-backup')).toHaveText('Copy take-back link for Zodl');
  await toStep(page, 3);
  await openFold(page, '#copy-backup');
  await expect(page.locator('#backup-block')).toBeHidden();
  await toStep(page, 2);
  await expect(page.locator('#copy-backup-here')).toHaveText('Copy');
  // The key is copied, never shown (G2: an unsealed link does not stay on screen; a screenshot of the result is safe).
  expect(await page.locator('#result').evaluate((el) => el.innerText)).not.toMatch(/key=zgift/);
  await page.locator('#copy-backup-here').click();
  await expect(page.locator('#copy-backup-here')).toHaveText('Copied');
  const here = await page.evaluate(() => navigator.clipboard.readText());
  expect(here).toMatch(new RegExp(`^${baseURL.replace(/[.]/g, '\\.')}/c#v=1&key=zgifttest`));
  await toStep(page, 3);
  await openFold(page, '#copy-backup');
  await page.locator('#copy-backup').dispatchEvent('click');
  await expect(page.locator('#copy-backup')).toHaveText('Copied backup');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`https://gift.zodl.com/#${here.split('#')[1]}`);
  // With a reclaim copy, the backup stays optional, and the take-back line and button are not shown.
  await page.goto('/s#to=1234&a=0.05&from=5678');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#from-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  await expect(page.locator('#backup-head')).toHaveText('Extra backup: the take-back link');
  await expect(page.locator('#backup-how')).toBeHidden();
  await expect(page.locator('#copy-backup-here')).toBeHidden();
  await expect(page.locator('#wayback-copy')).toBeVisible(); // the card link opens for the take-back account too
  await expect(page.locator('#wayback-copy-line')).toHaveText(/^It opens for (@bob|X account #5678) too, to take the money back\.$/);
  expect(await page.locator('#result').evaluate((el) => el.innerText)).not.toMatch(/key=zgift/);
});

test('Make card with a form error does not ask to replace the card on the page, and leaves it there (review 3)', async ({ page }) => {
  await chainConfig(page);
  await stubScan(page);
  await makeBearer(page, '0.05');
  const asked = [];
  page.on('dialog', (d) => {
    asked.push(d.message());
    d.dismiss();
  });
  await toStep(page, 1);
  await page.locator('#amount').fill('abc');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText('Enter an amount in testnet ZEC, up to 8 decimals.');
  expect(asked).toEqual([]);
  await cardKept(page, '#bearer-result');
});

/** A Post card on the page whose link was not copied: Make card would ask before replacing it. */
async function postCardNotCopied(page) {
  await page.goto('/s#to=1234&a=0.05&from=5678');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#from-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  await toStep(page, 1); // back to the form to change it
  const asked = [];
  page.on('dialog', (d) => {
    asked.push(d.message());
    d.dismiss();
  });
  return asked;
}

test('Post mode: an empty recipient is said before "Replace this card?", and the card stays (review round 2, finding 1)', async ({ page }) => {
  const asked = await postCardNotCopied(page);
  await page.locator('#to').fill('');
  await page.locator('#to').blur(); // the press without leaving the field first: review round 3 below
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText("Enter who it's for");
  expect(asked).toEqual([]);
  await cardKept(page);
});

// A press on Make card blurs the field being edited first, and its change event looks the account up: a line that
// appears or goes then must not move the button between press and release, or the click is lost (review round 3).
test('Post mode: editing "Who gets it" and pressing Make card straight away is not a lost click, by mouse or by touch (review round 3)', async ({ page, browser }) => {
  const asked = await postCardNotCopied(page);
  await page.locator('#to').fill('');
  await page.locator('#make').click(); // no blur first: the press itself leaves the field
  await expect(page.locator('#form-error')).toContainText("Enter who it's for");
  expect(asked).toEqual([]);
  await cardKept(page);
  // A phone: a tap on Make card blurs the field the same way.
  const ctx = await browser.newContext({ hasTouch: true, viewport: { width: 375, height: 800 } });
  const phone = await ctx.newPage();
  const tapped = await postCardNotCopied(phone);
  await phone.locator('#to').fill('');
  await phone.locator('#make').tap();
  await expect(phone.locator('#form-error')).toContainText("Enter who it's for");
  expect(tapped).toEqual([]);
  await ctx.close();
});

test('Post mode: editing the reclaim field and pressing Make card straight away is not a lost click (review round 3)', async ({ page }) => {
  const asked = await postCardNotCopied(page);
  await page.locator('#from').fill(''); // its account line and tick go on blur
  await page.locator('#make').click();
  await expect.poll(() => asked.length).toBe(1); // the press reached Make card: it asks before replacing the card
});

// A card on the page stays until a new one is drawn: typed accounts are looked up before the question, and a make that
// fails after it leaves the old card as it was (review round 4).
const leaveAsks = (page) => page.evaluate(() => {
  const e = new Event('beforeunload', { cancelable: true });
  dispatchEvent(e);
  return e.defaultPrevented;
});

test('Post mode: a typed @handle with no X account is looked up before "Replace this card?": the error, no question, the card stays (review round 4, B1)', async ({ page }) => {
  const asked = await postCardNotCopied(page);
  const first = await page.locator('#sealed').inputValue();
  await page.locator('#to').fill('@nobody_here');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText('No X account with that @handle. Check the spelling.');
  await expect(page.locator('#to-info')).toContainText('No X account with that @handle');
  expect(asked).toEqual([]);
  await cardKept(page);
  expect(await page.locator('#sealed').inputValue()).toBe(first);
});

test('Post mode: a typed reclaim number equal to the recipient number fails with no network and no question; the card stays (review round 4, B2)', async ({ page }) => {
  const asked = await postCardNotCopied(page);
  const first = await page.locator('#sealed').inputValue();
  const calls = [];
  page.on('request', (r) => calls.push(r.url()));
  await page.locator('#from').fill('1234');
  await page.evaluate(() => document.getElementById('make').click()); // the click alone: no change event, no lookup
  await expect(page.locator('#form-error')).toContainText("The take-back account is the person you're sending to.");
  // Shown under the take-back field it is about, not under Make card (design Z2 recheck).
  expect(await page.locator('#form-error').evaluate((el) => el.previousElementSibling?.id)).toBe('from-confirm-row');
  expect(asked).toEqual([]);
  expect(calls).toEqual([]);
  await cardKept(page);
  expect(await page.locator('#sealed').inputValue()).toBe(first);
});

test('a make that fails after "Replace this card?" leaves the old card on the page, uncopied, with the leave-page warning (review round 4)', async ({ page }) => {
  await chainConfig(page); // the funding watch runs: leaving the page then asks
  await stubScan(page);
  const asked = await postCardNotCopied(page);
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => {
    asked.push(d.message());
    d.accept();
  });
  expect(await leaveAsks(page)).toBe(true);
  const first = await page.locator('#sealed').inputValue();
  await page.route('**/api/keyservice/mpk', (route) => route.fulfill({ status: 503, body: 'down' }));
  await page.locator('details:has(#network) > summary').click();
  await page.locator('#network').selectOption('r'); // a regtest card asks the key service: that fails
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('Could not make the card');
  expect(asked).toEqual(["Replace this card? You haven't copied its link."]);
  await cardKept(page);
  expect(await page.locator('#sealed').inputValue()).toBe(first);
  await toStep(page, 2);
  await expect(page.locator('#result .stale-note')).toBeVisible(); // still the old card, still out of date
  expect(await leaveAsks(page)).toBe(true);
});

test('a make that goes ahead after "Replace this card?" swaps the card for the new one (review round 4)', async ({ page }) => {
  await chainConfig(page);
  await stubScan(page);
  const asked = await postCardNotCopied(page);
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => {
    asked.push(d.message());
    d.accept();
  });
  const first = await page.locator('#sealed').inputValue();
  await page.locator('#amount').fill('0.07');
  await page.locator('#make').click();
  await expect(page.locator('#sealed')).not.toHaveValue(first);
  await waitMade(page, '#result');
  expect(asked).toEqual(["Replace this card? You haven't copied its link."]);
  expect(await page.locator('#sealed').inputValue()).toMatch(/&a=0\.07&/);
  await expect(page.locator('#result .stale-note')).toBeHidden();
  expect(await leaveAsks(page)).toBe(true); // the new card's link was not copied either
});

test('money that lands on the card on the page while a replace runs: asked again before it goes, and No keeps it and drops the new card', async ({ page }) => {
  await chainConfig(page);
  await stubScan(page);
  const asked = await postCardNotCopied(page);
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => {
    asked.push(d.message());
    if (asked.length === 1) d.accept(); // "Replace this card?" while it has no money
    else d.dismiss();
  });
  const first = await page.locator('#sealed').inputValue();
  // The make is past the question and waits for its short link: the money lands on the old card now.
  await page.route('**/api/attestor/drops', async (route) => {
    await page.evaluate(() => (window.__sum = { balanceZats: 5_010_000, spendableZats: 5_010_000 }));
    await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'funded');
    await route.continue();
  });
  await page.locator('#make').click();
  await expect.poll(() => asked.length).toBe(2);
  expect(asked).toEqual(["Replace this card? You haven't copied its link.", 'This card just got money. Replace it anyway? Save its link first.']);
  await expect(page.locator('#make')).toBeEnabled();
  await expect(page.locator('#make')).toHaveText('Make card');
  await expect(page.locator('#result')).toHaveAttribute('data-ready', '1');
  expect(await page.locator('#sealed').inputValue()).toBe(first);
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'funded'); // its watch still runs
  // Asked with the money already on it: one question, and yes replaces it.
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => {
    asked.push(d.message());
    d.accept();
  });
  await page.locator('#make').click();
  await expect(page.locator('#sealed')).not.toHaveValue(first);
  await waitMade(page, '#result');
  expect(asked.slice(2)).toEqual(['Replace this card? It has money on it. Save its link first.']);
});

test('switching mode while a card is being made stops that make: nothing drawn under the new mode, Make card back at once, and a new make is not stopped by the old one', async ({ page }) => {
  const held = []; // each short-link request waits here until the test lets it go
  await page.route('**/api/attestor/drops', async (route) => {
    await new Promise((r) => held.push(r));
    await route.continue().catch(() => {});
  });
  await page.goto('/s#to=1234&a=0.05&from=5678');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#from-confirm').check();
  const asked = [];
  page.on('dialog', (d) => {
    asked.push(d.message());
    d.accept();
  });
  let drop = page.waitForRequest('**/api/attestor/drops');
  await page.locator('#make').click();
  await drop;
  await page.locator('#mode-bearer').check();
  expect(await page.locator('#make').isEnabled()).toBe(true);
  expect(await page.locator('#make').textContent()).toBe('Make card');
  let served = page.waitForResponse('**/d/*');
  held.shift()();
  await served;
  await page.waitForTimeout(300);
  await expect(page.locator('#result')).toBeHidden();
  await expect(page.locator('#bearer-result')).toBeHidden();
  // Again, then back to Post mode and a new make; the stopped make's short link answers while the new one runs.
  drop = page.waitForRequest('**/api/attestor/drops');
  await page.locator('#mode-x').check();
  await page.locator('#make').click();
  await drop;
  await page.locator('#mode-bearer').check();
  await page.locator('#mode-x').check();
  drop = page.waitForRequest('**/api/attestor/drops');
  await page.locator('#make').click();
  await drop;
  served = page.waitForResponse('**/d/*');
  held.shift()();
  await served;
  await page.waitForTimeout(300);
  held.shift()();
  await waitMade(page, '#result');
  expect(await page.locator('#sealed').inputValue()).toMatch(/&a=0\.05&/);
  expect(asked).toEqual([]);
});

test('Send by message: money that lands on the card on the page while a replace runs is asked about again, and No keeps it', async ({ page }) => {
  await chainConfig(page, { devTip: false });
  await stubScan(page);
  // The latest-block lookup never answers: every make waits its full tip wait, after the question.
  await page.route('**/api/lightwalletd/**/GetLatestBlock', () => new Promise(() => {}));
  await page.goto('/s');
  await page.locator('#amount').fill('0.05');
  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  const first = await page.locator('#bearer-link').inputValue();
  await toStep(page, 1);
  const asked = [];
  page.on('dialog', async (d) => {
    asked.push(d.message());
    if (asked.length === 1) {
      await d.accept(); // "Replace this card?" while it has no money; the money lands during the tip wait
      await page.evaluate(() => (window.__sum = { balanceZats: 5_010_000, spendableZats: 5_010_000 }));
    } else await d.dismiss();
  });
  await page.locator('#make').click();
  await expect.poll(() => asked.length, { timeout: 15_000 }).toBe(2);
  expect(asked[1]).toBe('This card just got money. Replace it anyway? Save its link first.');
  await expect(page.locator('#make')).toBeEnabled();
  await expect(page.locator('#make')).toHaveText('Make card');
  await expect(page.locator('#bearer-result')).toHaveAttribute('data-ready', '1');
  expect(await page.locator('#bearer-link').inputValue()).toBe(first);
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'funded');
});

test('switching mode while typed accounts are looked up before "Replace this card?" stops that tap: no question later, and a card made in the new mode stays', async ({ page }) => {
  const asked = await postCardNotCopied(page);
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => {
    asked.push(d.message());
    d.accept();
  });
  let release;
  const held = new Promise((r) => (release = r));
  await page.route('**/api/dev/x-user*', async (route) => {
    await held;
    await route.continue();
  });
  await page.locator('#to').fill('4321');
  await page.locator('#make').click();
  await page.locator('#mode-bearer').check(); // "Replace this card?": yes
  await expect.poll(() => asked.length).toBe(1);
  await expect(page.locator('#make')).toBeEnabled();
  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  const second = await page.locator('#bearer-link').inputValue();
  const looked = page.waitForResponse('**/api/dev/x-user*');
  release();
  await looked;
  await page.waitForTimeout(500);
  expect(asked).toEqual(["Replace this card? You haven't copied its link."]);
  expect(await page.locator('#bearer-link').inputValue()).toBe(second);
  await expect(page.locator('#make')).toBeEnabled();
  await expect(page.locator('#make')).toHaveText('Make card');
  await expect(page.locator('#bearer-result')).toHaveAttribute('data-ready', '1');
});

test('switching mode while typed accounts are looked up before "Replace this card?", with no new tap: the stopped tap draws nothing', async ({ page }) => {
  const asked = await postCardNotCopied(page);
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => {
    asked.push(d.message());
    d.accept();
  });
  let release;
  const held = new Promise((r) => (release = r));
  await page.route('**/api/dev/x-user*', async (route) => {
    await held;
    await route.continue();
  });
  await page.locator('#to').fill('4321');
  await page.locator('#make').click();
  await page.locator('#mode-bearer').check();
  await expect.poll(() => asked.length).toBe(1);
  const looked = page.waitForResponse('**/api/dev/x-user*');
  release();
  await looked;
  await page.waitForTimeout(1000);
  await expect(page.locator('#bearer-result')).toBeHidden();
  await expect(page.locator('#result')).toBeHidden();
  await expect(page.locator('#make')).toBeEnabled();
  await expect(page.locator('#make')).toHaveText('Make card');
  expect(asked).toEqual(["Replace this card? You haven't copied its link."]);
});

test('the done mark leaves the card on the page while typed accounts are looked up before "Replace this card?", and comes back on No', async ({ page }) => {
  const asked = await postCardNotCopied(page);
  let release;
  const held = new Promise((r) => (release = r));
  await page.route('**/api/dev/x-user*', async (route) => {
    await held;
    await route.continue();
  });
  await page.locator('#to').fill('4321');
  await page.locator('#make').click();
  await expect(page.locator('#result')).not.toHaveAttribute('data-ready', '1');
  expect(asked).toEqual([]);
  release();
  await expect.poll(() => asked.length).toBe(1);
  await expect(page.locator('#result')).toHaveAttribute('data-ready', '1');
  await cardKept(page);
});

test('Post mode: an unticked confirm (recipient or reclaim copy) is said before "Replace this card?", and the card stays (review round 2, finding 1)', async ({ page }) => {
  const asked = await postCardNotCopied(page);
  await page.locator('#to-confirm').uncheck();
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('tick "Yes, this is who I mean"');
  await page.locator('#to-confirm').check();
  await page.locator('#from-confirm').uncheck();
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toContainText('Tick "This is my own X account" only if it\'s yours');
  expect(asked).toEqual([]);
  await cardKept(page);
  // All ticked: the make can go ahead, so now it asks.
  await page.locator('#from-confirm').check();
  await page.locator('#make').click();
  await expect.poll(() => asked.length).toBe(1);
});

test('the "seen signed in" mark is kept by every page that reads the session: the claim and kept pages set it, signing out there clears it (review 2)', async ({ page, baseURL }) => {
  const mark = () => page.evaluate(() => localStorage.getItem('zecdrop-sender-seen'));
  await fullSession(page, baseURL, '1234', 'alice');
  await page.goto('/k');
  await expect(page.locator('#session')).toBeVisible();
  expect(await mark()).toBe('1');
  await page.locator('#signout-btn').click();
  await expect(page.locator('#signin')).toBeVisible();
  expect(await mark()).toBeNull();
  // The claim page: a sealed card with a 30-day session sets it; Not you? Sign out clears it.
  await page.evaluate(() => localStorage.removeItem('zecdrop-sender-seen'));
  const link = await sealedCard(page);
  await fullSession(page, baseURL, '1234', 'alice');
  await page.goto(link);
  await expect(page.locator('#session')).toBeVisible();
  expect(await mark()).toBe('1');
  await page.locator('#signout-btn').click();
  await expect(page.locator('#session')).toBeHidden();
  expect(await mark()).toBeNull();
});

test('Send by message on testnet: the recipient line and the payment request do not send anyone to the store Zodl (review 4)', async ({ page }) => {
  await makeBearer(page);
  await toStep(page, 3);
  await expect(page.locator('#bearer-zodl-testnet')).toHaveText("Opens on this site, in their browser. Hidden here because it's the money.");
  await expect(page.locator('#bearer-zodl-testnet')).toBeVisible();
  await expect(page.locator('#fund-pay')).not.toContainText('Zodl');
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
  await toStep(page, 1);
  await page.locator('#amount').fill('0.07');
  await expect(page.locator('#bearer-result .stale-note')).toHaveText('Out of date: this card is still for 0.05 testnet ZEC. Go back and tap Make card for a new one.');
  for (const id of ['#copy-amount', '#copy-request', '#copy-bearer-address']) await expect(page.locator(id)).toBeDisabled();
  await expect(page.locator('#fund-request')).toBeHidden();
  // The link was not copied: Make card asks, and No keeps the card.
  const asked = [];
  page.once('dialog', (d) => {
    asked.push(d.message());
    d.dismiss();
  });
  await page.locator('#make').click();
  expect(asked).toEqual(["Replace this card? You haven't copied its link."]);
  await cardKept(page, '#bearer-result');
  const first = await page.locator('#bearer-link').inputValue();
  // Leaving the page asks too, while the funding watch runs and the link was not copied.
  expect(await page.evaluate(() => {
    const e = new Event('beforeunload', { cancelable: true });
    dispatchEvent(e);
    return e.defaultPrevented;
  })).toBe(true);
  // Copied: no more asking; Make card makes a fresh card for 0.07.
  await toStep(page, 2);
  await toStep(page, 3);
  await page.locator('#copy-bearer-here-2').click(); // testnet: the card link for this site is the step's Copy link
  await expect(page.locator('#copy-bearer-here-2')).toHaveText('Copied');
  expect(await page.evaluate(() => {
    const e = new Event('beforeunload', { cancelable: true });
    dispatchEvent(e);
    return e.defaultPrevented;
  })).toBe(false);
  await toStep(page, 1);
  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  expect(await page.locator('#bearer-link').inputValue()).not.toBe(first);
  await expect(page.locator('#bearer-result .stale-note')).toBeHidden();
  await expect(page.locator('#copy-amount')).toBeEnabled();
  await expect(page.locator('#bearer-result h1 .fund-amount')).toHaveText('0.0701');
});

test('a funded card whose link was copied: Make card still asks before replacing it (item 11)', async ({ page }) => {
  await chainConfig(page);
  await stubScan(page, { balanceZats: 5_010_000, spendableZats: 5_010_000 });
  await makeBearer(page, '0.05');
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'funded');
  await toStep(page, 3);
  await page.locator('#copy-bearer-here-2').click(); // testnet: the card link for this site is the step's Copy link
  const asked = [];
  page.once('dialog', (d) => {
    asked.push(d.message());
    d.dismiss();
  });
  await toStep(page, 1);
  await page.locator('#make').click();
  expect(asked).toEqual(['Replace this card? It has money on it. Save its link first.']);
  await cardKept(page, '#bearer-result');
});

test('the session read fails (502, 429, or no answer): a sender with no sign of a sign-in still makes a card, unsigned; a tab back from sign-in is stopped (review A, B)', async ({ page }) => {
  for (const status of [502, 429]) {
    await page.unroute(/\/api\/attestor\/session$/).catch(() => {});
    await page.route(/\/api\/attestor\/session$/, (r) => r.fulfill({ status, json: { error: status === 429 ? 'rate_limited' : 'bad_gateway' } }));
    await page.goto('about:blank'); // a real page load: only the part after # differs from the round before, and /s reloads itself then
    await page.goto(`/s#to=1234&a=0.0${status === 502 ? 5 : 6}`);
    await expect(page.locator('#height')).not.toHaveValue('');
    await expect(page.locator('#sender-signin')).toBeVisible();
    await page.locator('#to-confirm').check();
    await page.locator('#make').click();
    await waitMade(page, '#result');
    await expect(page.locator('#sender-line')).toContainText("You're not signed in");
    expect(new URLSearchParams((await page.locator('#sealed').inputValue()).split('#')[1]).get('p')).toBeNull();
  }
  // Back from X sign-in, the read fails: Make card stops, naming a busy site too.
  await page.goto('about:blank');
  await page.goto('/s#signed_in=1');
  await page.locator('#mode-x').check();
  await page.locator('#to').fill('1234');
  await page.locator('#amount').fill('0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#make').click();
  await expect(page.locator('#form-error')).toHaveText("Couldn't check your X sign-in (the site did not answer or is busy), so no card was made. Try again in a minute.");
  await expect(page.locator('#result')).toBeHidden();
});

// ---- claim page (items 7, 8, 16-21, 23-25) ----

const HRP = { m: 'zgift', t: 'zgifttest', r: 'zgiftregtest' };
function bearerFragment(network, byte = 7, amount = '0.25') {
  const key = bech32m.encode(HRP[network], bech32m.toWords(new Uint8Array(32).fill(byte)), 1000);
  return `v=1&key=${key}&height=3700000&amount=${amount}`;
}
const IPHONE_X_APP_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone/11.20';

/** The claim engine's Web Worker replaced by a script per call kind (as e2e.spec.mjs stubEngine). */
async function stubEngine(page, script) {
  await page.addInitScript((script) => {
    window.__engineCalls = [];
    const counts = {};
    window.Worker = class {
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(m) {
        window.__engineCalls.push({ op: m.op, to: m.to });
        const list = script[m.op] || [{ result: true }];
        counts[m.op] = (counts[m.op] ?? 0) + 1;
        const a = list[Math.min(counts[m.op], list.length) - 1];
        const send = (data) => setTimeout(() => this.onmessage?.({ data: { id: m.id, ...data } }), 5);
        for (const p of a.progress ?? []) send({ progress: p });
        send(a.error ? { error: a.error } : { result: a.result });
      }
      terminate() {}
    };
  }, script);
}
async function claimConfig(page) {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true, confirmPollMs: 30 } });
  });
}
const TIP = 3_700_100;
const summary = (o = {}) => ({
  network: 'testnet', birthday: 3_700_000, tip: TIP, balanceZats: 25_010_000, spendableZats: 25_010_000, pendingZats: 0,
  notes: 1, spendableNotes: 1, unsupportedOrchardZats: 0, spentZats: 0, lastSpentHeight: null, spentBy: [],
  tipTime: Math.floor(Date.now() / 1000) - 30, minConfirmations: 10, blocksToWait: 0, feeZats: 10_000, sweepZats: 25_000_000,
  passOnFaceZats: 24_990_000, ...o,
});
const TX_A = 'aa'.repeat(32);
const sweepAnswer = (txid, end = {}) => ({
  progress: [
    { stage: 'proving', spends: 1 }, { stage: 'proved', txid },
    { stage: 'broadcasting', txid, targetHeight: TIP + 1, expiryHeight: TIP + 41, valueZats: 25_000_000 },
  ],
  ...(end.error ? end : { result: { txid, feeZats: 10_000, valueZats: 25_000_000, spends: 1, targetHeight: TIP + 1, expiryHeight: TIP + 41 } }),
});
const MINED = { result: { height: TIP + 1, tip: TIP + 10, confirmations: 10 } };

async function openBearerCard(page, byte) {
  await page.goto(`/c#${bearerFragment('t', byte)}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#opened-amount')).not.toContainText('checking');
}

/** A sealed testnet card for 1234 (reclaim copy for 5678) made on /s; returns the long link. */
async function sealedCard(page) {
  await page.goto('/s#to=1234&a=0.05&from=5678');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#from-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  await toStep(page, 3);
  await openFold(page, '#copy-sealed');
  await page.locator('#copy-sealed').click();
  await expect(page.locator('#copy-sealed')).toHaveText('Copied'); // the link went out: leaving the page asks nothing
  return page.locator('#sealed').inputValue();
}

async function fullSession(page, baseURL, id, handle) {
  const r = await page.request.post(`${baseURL}/api/attestor/session/mock`, { headers: { origin: baseURL }, data: { x_access_token: `mock:${id}`, handle, full: true } });
  expect(r.ok()).toBe(true);
}

test('a testnet card: Put it in Zodl offers no store app (it opens main-network cards only), and the heading promises no app only where Keep is offered (items 16, 17)', async ({ page, baseURL }) => {
  await claimConfig(page);
  await stubEngine(page, { scan: [{ result: summary() }] });
  await openBearerCard(page, 31);
  await expect(page.locator('#get-zodl')).toBeHidden();
  await openFold(page, '#zodl-testnet'); // the testnet fact is a line in Details; no Zodl step on testnet (H1-F4)
  await expect(page.locator('#zodl-testnet')).toBeVisible();
  await expect(page.locator('#zodl-testnet')).toHaveText('No Zodl build opens test cards yet, so claim it on this page.');
  await expect(page.locator('#copy-gift')).toBeHidden();
  // The wallet list says the same for this card: no Zodl paste, no detour through Zodl.
  // On testnet the wallet list is one line under the field (its fold names mainnet wallets and is not shown).
  await page.locator('#send-start').click();
  await expect(page.locator('#wallets')).toBeHidden();
  const helper = page.locator('#send-form p.line');
  await expect(helper).toHaveText('A shielded address from a testnet wallet (utest1…).');
  expect(await page.locator('#send-form').evaluate((el) => el.innerText)).not.toMatch(/Zodl/);
  await expect(page.locator('#here-head')).toHaveText('Or send it to a wallet you already have');
  // A sealed card its recipient opened offers Keep: no app needed there.
  const link = await sealedCard(page);
  const claim = await page.context().newPage();
  await stubEngine(claim, { scan: [{ result: summary() }] });
  await claim.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true, confirmPollMs: 30 } });
  });
  await claim.goto(link);
  await claim.locator('#signin-btn').click();
  await claim.locator('#mock-id').fill('1234');
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#keep-start')).toBeVisible();
  await expect(claim.locator('#here-head')).toHaveText('Or claim it right here, no app');
  // A sealed card opens only for its X accounts: its Details never says anyone with a copied link can take it (Z2 G3).
  await expect(claim.locator('#redeem-note')).toHaveText("A copied link opens only for this card's X account and the sender's take-back account.");
  // The done tick of the key step sits on its text line, not under the bar (item 18).
  const ticks = await claim.locator('#ostep-key').evaluate((li) => ({
    li: getComputedStyle(li, '::after').content,
    label: getComputedStyle(li.querySelector('.label'), '::after').content,
  }));
  expect(ticks).toEqual({ li: 'none', label: '" ✓"' });
});

test('wrong X account: the error names the @handle and offers Sign out beside it; the right account is "Opened as @handle" (item 19)', async ({ page, baseURL }) => {
  const link = await sealedCard(page);
  await fullSession(page, baseURL, '9999', 'mallory');
  await page.goto(link);
  await page.locator('#session-open').click();
  const err = page.locator('#claim-error');
  await expect(err).toHaveText("@mallory can't open this card. It was sent to another account, or the link was changed.", { timeout: 30_000 });
  await expect(page.locator('h1')).toHaveText('Wrong X account');
  await expect(page.locator('#wrong-v2')).toHaveText('Sign in with the account it was sent to, or ask the sender for the original link.');
  // The one main button signs out and leaves the page ready for another account (design Z2 G5); Sign in with X with the
  // same account is not offered beside it.
  await expect(page.locator('#wrong-signout')).toHaveText('Sign out and use another account');
  await expect(page.locator('#wrong-signout')).toHaveClass(/\bprimary\b/);
  await expect(page.locator('#signin-btn')).toBeHidden();
  await page.locator('#wrong-signout').click();
  await expect(page.locator('#session')).toBeHidden();
  expect(await page.evaluate(() => fetch('/api/attestor/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json()))).toMatchObject({ signed_in: false });
  await expect(page.locator('#signin-btn')).toBeVisible();
  await expect(err).toBeHidden();
  await expect(page.locator('#wrong-signout')).toBeHidden();
  await expect(page.locator('#wrong-v2')).toBeHidden();
  await fullSession(page, baseURL, '1234', 'alice');
  await page.reload(); // the same link: a goto would only move within the page
  await page.locator('#session-open').click();
  await expect(page.locator('#opened-as')).toHaveText('Opened as @alice. Choose where it goes.', { timeout: 30_000 });
});

test('a damaged link: a plain heading and sentence, the parser\'s words folded under Technical details (item 20)', async ({ page }) => {
  await page.goto('/c#v=1&n=t&h=5');
  await expect(page.locator('h1')).toHaveText("This link can't be opened");
  await expect(page.locator('#bad-link > p')).toHaveText("It's cut off or was changed. Ask the sender to send it again, and copy all of it.");
  await expect(page.locator('#bad-link details summary')).toHaveText('Technical details');
  await expect(page.locator('#bad-link details')).not.toHaveAttribute('open', '');
  expect(await page.locator('#bad-link details code').textContent()).toMatch(/\S/);
});

test('engine errors with no written sentence, and a refusal in the node\'s own words: a sentence with a next step, the raw text folded (item 21)', async ({ page }) => {
  await claimConfig(page);
  await stubEngine(page, {
    scan: [{ result: summary() }],
    sweep: [{ error: 'build: anchor: TreeError(CheckpointPruned)' }, sweepAnswer(TX_A, { error: 'server: transaction rejected (-25): bad-txns-sapling-binding-signature-invalid' })],
  });
  await openBearerCard(page, 32);
  await page.locator('#send-start').click();
  // The send form is its own screen: the "Choose where it goes" line is gone once the choice is made (design Z2 G7).
  await expect(page.locator('#opened-as')).toBeHidden();
  await page.locator('#send-to').fill((await page.locator('#card-address').textContent()).trim());
  await page.locator('#send-go').click();
  const err = page.locator('#here-error');
  await expect(err.locator('p').first()).toHaveText('This page could not build the transaction. Nothing moved: the money is still on this card. Reload the page and try again.');
  await expect(err.locator('details code')).toHaveText('build: anchor: TreeError(CheckpointPruned)');
  await page.locator('#send-go').click();
  await expect(err.locator('p').first()).toContainText('The Zcash network refused this transaction. Nothing moved: the money is still on this card. Try again in a minute.');
  await expect(err.locator('p').first()).not.toContainText('bad-txns');
  await expect(err.locator('details code')).toContainText('bad-txns-sapling-binding-signature-invalid');
});

test('after this page sends the money: no more Zodl steps, copy button or claim buttons, and one success line (item 23)', async ({ page }) => {
  await claimConfig(page);
  await stubEngine(page, { scan: [{ result: summary() }], sweep: [sweepAnswer(TX_A)], status: [MINED] });
  await openBearerCard(page, 33);
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill((await page.locator('#card-address').textContent()).trim());
  await page.locator('#send-go').click();
  await expect(page.locator('#tx-line')).toHaveText('0.25 testnet ZEC is in your wallet. This card is now empty.');
  await expect(page.locator('#tx-title')).toHaveText('Confirmed'); // "Done" is the step row's word (design Z2 recheck)
  await expect(page.locator('h1')).toHaveText('Sent');
  for (const id of ['#zodl-head', '#zodl-steps', '#copy-gift', '#redeem-note', '#here-actions', '#here-balance']) await expect(page.locator(id)).toBeHidden();
});

const ORCHARD_STAYS = 'Another 0.0501 ZEC on the card is in the old Orchard pool and stays there: this page cannot move it, and no wallet opens testnet cards yet.';
test('money in the old Orchard pool beside the rest: the lines shown before and while the rest moves say that part stays (testnet card)', async ({ page }) => {
  await claimConfig(page);
  // The engine answers the scans; the sweep never answers, so the line shown while it runs can be read.
  const newLink = `https://gift.zodl.com/#${bearerFragment('t', 5, '0.2499')}`;
  const newCard = { link: newLink, address: cardWasm.parseLink(newLink).address, amount: '0.2499' };
  await page.addInitScript(([sum, newCard]) => {
    window.Worker = class {
      constructor() { setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0); }
      postMessage(m) {
        if (m.op === 'sweep') return;
        const result = m.op === 'scan' ? sum : m.op === 'passOnCard' ? newCard : true;
        setTimeout(() => this.onmessage?.({ data: { id: m.id, result } }), 5);
      }
      terminate() {}
    };
  }, [summary({ unsupportedOrchardZats: 5_010_000 }), newCard]);
  await openBearerCard(page, 44);
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill((await page.locator('#card-address').textContent()).trim());
  await page.locator('#send-go').click();
  await expect(page.locator('#here-balance')).toBeVisible();
  await expect(page.locator('#here-balance')).toHaveText('The card holds 0.2501 testnet ZEC. Moving 0.25 after the 0.0001 network fee. ' +
    ORCHARD_STAYS);
  // Pass it on says it before the move is agreed to: on the screen that shows the new card's link.
  await page.goto('/');
  await openBearerCard(page, 45);
  await page.locator('#pass-start').click();
  await expect(page.locator('#new-card')).toBeVisible();
  await expect(page.locator('#here-balance')).toHaveText("The card holds 0.2501 testnet ZEC. Will move 0.25 (after the 0.0001 network fee) once the new card's link is saved. " +
    ORCHARD_STAYS);
  // A new card another tab of this browser made, with its link already saved: the line says the next tap moves the money,
  // and still that the Orchard part stays.
  await page.goto('/');
  await openBearerCard(page, 46);
  const address = (await page.locator('#card-address').textContent()).trim();
  await page.evaluate(([address, card]) => localStorage.setItem(`zecdrop-pass-on:${address}`,
    JSON.stringify({ ...card, saved: true, moveStarted: false })), [address, newCard]);
  await page.locator('#pass-start').click();
  await expect(page.locator('#new-card')).toBeVisible();
  await expect(page.locator('#here-balance')).toHaveText('The card holds 0.2501 testnet ZEC. Will move 0.25 (after the 0.0001 network fee) into the new card ' +
    `when you tap Move the money into the new card. ${ORCHARD_STAYS}`);
});

test('a claimed card that still holds money in the old Orchard pool says so, never "nothing is left" (testnet card)', async ({ page }) => {
  await claimConfig(page);
  await stubEngine(page, { scan: [{ result: summary({ balanceZats: 0, spendableZats: 0, spentZats: 25_010_000, lastSpentHeight: TIP - 20,
    unsupportedOrchardZats: 5_010_000, sweepZats: 0 }) }] });
  await openBearerCard(page, 47);
  await expect(page.locator('#opened-amount')).toHaveText(/^The money has left this card about \d+ minutes ago, except 0\.0501 testnet ZEC in the old Orchard pool\.$/);
  await expect(page.locator('#amount-warn')).toContainText("The 0.0501 testnet ZEC in the old Orchard pool stays on the card: this page can't move it, " +
    'and no wallet opens testnet cards yet.');
});

test('Pass it on and Send to my address are never open together; the move button sits under the save tick; the new link wraps at 16 px (items 7, 8, 24)', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await claimConfig(page);
  const newLink = `https://gift.zodl.com/#${bearerFragment('t', 3, '0.2499')}`;
  const NEW = { link: newLink, address: cardWasm.parseLink(newLink).address, amount: '0.2499' };
  await stubEngine(page, { scan: [{ result: summary() }], passOnCard: [{ result: NEW }] });
  await openBearerCard(page, 34);
  await page.locator('#send-start').click();
  await expect(page.locator('#send-form')).toBeVisible();
  // The send form is its own screen (design Z2 recheck): Pass it on is not offered beside it; ‹ Back closes the form.
  await expect(page.locator('#pass-start')).toBeHidden();
  await page.locator('#here-back').click();
  await expect(page.locator('#send-form')).toBeHidden();
  await page.locator('#pass-start').click();
  await expect(page.locator('#new-card')).toBeVisible();
  await expect(page.locator('#send-form')).toBeHidden();
  // A testnet card's new card: the link for this site is its card link, and says why (review round 2, finding 3; H1-F4).
  await expect(page.locator('#new-zodl-testnet')).toBeVisible();
  await expect(page.locator('#new-zodl-testnet')).toHaveText("Opens on this site, in their browser. Hidden here because it's the money.");
  const field = page.locator('#new-link');
  expect(await field.evaluate((el) => el.tagName)).toBe('TEXTAREA');
  expect(parseFloat(await field.evaluate((el) => getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
  expect(await page.locator('#pass-start').evaluate((b) => b.previousElementSibling?.id)).toBe('new-saved-row');
  // Send is not offered beside the new card; ‹ Back sets the new card aside (nothing moved into it yet), and Pass it on
  // starts over; then Send opens.
  await expect(page.locator('#send-start')).toBeHidden();
  await page.locator('#here-back').click();
  await expect(page.locator('#new-card')).toBeHidden();
  await expect(page.locator('#pass-start')).toHaveText('Pass it on');
  expect(await page.locator('#pass-start').evaluate((b) => b.parentElement.id)).toBe('here-actions');
  await page.locator('#send-start').click();
  await expect(page.locator('#send-form')).toBeVisible();
  await expect(page.locator('#new-card')).toBeHidden();
});

test("X's in-app viewer on iPhone: no Open in Safari button until it is proven to keep the card; Copy this page's link stays (item 25)", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ userAgent: IPHONE_X_APP_UA });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const page = await ctx.newPage();
  await page.goto(`/c#${bearerFragment('t', 35)}`);
  await expect(page.locator('#inapp')).toBeVisible();
  await expect(page.locator('#open-safari')).toBeHidden();
  await page.locator('#copy-page').click();
  await expect(page.locator('#copy-page-note')).toBeVisible();
  await ctx.close();
});

// ---- H1-F3: no build of Zodl opens a testnet card, so no testnet text names Zodl as the next step ----

test('H1-F3: a testnet card whose server does not answer: the Amount row says Check again and the claim says try again, neither names Zodl', async ({ page }) => {
  await claimConfig(page);
  await stubEngine(page, { scan: [{ error: 'server: GetLatestBlock: the Zcash network server is not answering' }] });
  await page.goto(`/c#${bearerFragment('t', 36)}`);
  await expect(page.locator('#opened-amount')).toHaveText('could not read the Zcash network just now. Tap Check again in a minute.');
  await expect(page.locator('#amount-recheck')).toBeVisible();
  await page.locator('#send-start').click();
  await page.locator('#send-to').fill((await page.locator('#card-address').textContent()).trim());
  await page.locator('#send-go').click();
  await expect(page.locator('#here-error')).toHaveText('Could not reach the Zcash network server just now. Nothing moved. Try again in a minute.');
});

test('H1-F3: claiming here switched off: a testnet card is told to come back, never "Use Zodl"; a mainnet card keeps its Zodl line', async ({ page }) => {
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: false } });
  });
  await page.goto(`/c#${bearerFragment('t', 37)}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#here-off')).toHaveText('Claiming on this page is off right now: this site has no Zcash network connection. Nothing has moved; open the link here again later.');
  await expect(page.locator('#here-off')).not.toContainText('Zodl');
  await page.goto('/');
  await page.goto(`/c#${bearerFragment('m', 38)}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#here-off')).toHaveText('Claiming on this page is off right now (testnet only for now). Copy the link for Zodl instead.');
});

test('H1-F3: Copy link for Zodl on a testnet card does not say "now paste it in Zodl"; on a mainnet card it still does', async ({ page }) => {
  await page.goto(`/c#${bearerFragment('t', 39)}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await page.locator('#copy-gift').dispatchEvent('click');
  await expect(page.locator('#copy-gift')).toHaveText('Copied');
  await page.goto('/');
  await page.goto(`/c#${bearerFragment('m', 40)}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await page.locator('#copy-gift').dispatchEvent('click');
  await expect(page.locator('#copy-gift')).toHaveText('Copied: now paste it in Zodl');
});

test("H1-F3: X's in-app viewer banner names this page's buttons on a testnet card and Zodl's paste only on a mainnet card", async ({ browser }) => {
  const ctx = await browser.newContext({ userAgent: IPHONE_X_APP_UA });
  await ctx.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true } });
  });
  const page = await ctx.newPage();
  await page.goto(`/c#${bearerFragment('t', 41)}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#inapp')).toHaveText(/^You can claim it here in X's viewer\. This page's link is the money: if you open it in Safari, paste it there and nowhere else\./, { useInnerText: true });
  expect(await page.locator('#inapp').evaluate((el) => el.innerText)).not.toMatch(/Zodl/);
  await page.goto('/');
  await page.goto(`/c#${bearerFragment('m', 42)}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#inapp')).toHaveText(/^You can claim it here in X's viewer\./, { useInnerText: true });
  await ctx.close();
});

test('H1-F3: the share sheet for a testnet card (Send by message, and Pass it on) says how to open it on this site; the shared link is unchanged', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    window.__shared = [];
    Object.defineProperty(navigator, 'share', { configurable: true, value: async (d) => void window.__shared.push(d) });
  });
  const host = new URL(baseURL).host;
  const want = `I sent you testnet ZEC (no value). To claim it, change gift.zodl.com/ in the link to ${host}/c and open it in your browser.`;
  await makeBearer(page);
  await toStep(page, 3);
  // On testnet Share sends the Zodl form, so it sits with that form in Details (design Z2 recheck 2).
  await page.locator('#bearer-result .step-3 details.fold summary').click();
  await expect(page.locator('#share-zodl-row')).toContainText(`they change gift.zodl.com/ in it to ${host}/c`);
  await page.locator('#share-link').click();
  let shared = await page.evaluate(() => window.__shared);
  expect(shared).toEqual([{ title: 'ZEC gift card', text: want, url: await page.locator('#bearer-link').inputValue() }]);
  // The claim page's Pass it on: the new card's link, with the same words.
  await claimConfig(page);
  const newLink = `https://gift.zodl.com/#${bearerFragment('t', 4, '0.2499')}`;
  await stubEngine(page, { scan: [{ result: summary() }], passOnCard: [{ result: { link: newLink, address: cardWasm.parseLink(newLink).address, amount: '0.2499' } }] });
  await page.goto('/');
  await openBearerCard(page, 43);
  await page.locator('#pass-start').click();
  await expect(page.locator('#new-card')).toBeVisible();
  await page.locator('#share-new').click();
  shared = await page.evaluate(() => window.__shared);
  expect(shared).toEqual([{ title: 'ZEC gift card', text: want, url: newLink }]);
});

// ---- design Z2 recheck: one amber button per screen, own screens for the send form and Pass it on, no Zodl on testnet ----

const AMBER = 'rgb(244, 183, 40)';
/** The ids (or tag names) of the visible elements with the amber fill: a screen has one at most. */
const ambers = (page) => page.evaluate((amber) => [...document.querySelectorAll('button, a')]
  .filter((el) => el.checkVisibility() && getComputedStyle(el).backgroundColor === amber).map((el) => el.id || el.textContent.trim()), AMBER);

test('design Z2 recheck: an opened testnet card has one amber button, no Zodl step, and its send form and Pass it on each get their own screen with Back', async ({ page }) => {
  await claimConfig(page);
  const newLink = `https://gift.zodl.com/#${bearerFragment('t', 5, '0.2499')}`;
  await stubEngine(page, { scan: [{ result: summary() }], passOnCard: [{ result: { link: newLink, address: cardWasm.parseLink(newLink).address, amount: '0.2499' } }] });
  await openBearerCard(page, 44);
  await expect(page.locator('#title')).toHaveText('0.25 testnet ZEC is yours'); // what a claim gives, after the network fee
  expect(await ambers(page)).toEqual(['send-start']); // no Keep on a plain card: Send is the one amber button
  await expect(page.locator('#pass-start')).toBeVisible();
  await expect(page.locator('#copy-gift')).toBeHidden(); // no Zodl step on testnet (H1-F4)
  await expect(page.locator('#here-back')).toBeHidden();
  // The send form: the other choices step aside; Back brings them back.
  await page.locator('#send-start').click();
  await expect(page.locator('#send-form')).toBeVisible();
  for (const id of ['#send-start', '#pass-start', '#gift-links']) await expect(page.locator(id)).toBeHidden();
  await expect(page.locator('#here-back')).toBeVisible();
  expect(await ambers(page)).toEqual(['send-go']);
  await page.locator('#here-back').click();
  await expect(page.locator('#send-form')).toBeHidden();
  await expect(page.locator('#here-back')).toBeHidden();
  await expect(page.locator('#send-start')).toBeVisible();
  // Pass it on: its own screen, no progress list before anything moves, the link for this site first.
  await page.locator('#pass-start').click();
  await expect(page.locator('#new-card')).toBeVisible();
  await expect(page.locator('#pass-sub')).toBeVisible();
  for (const id of ['#opened-ticket', '#steps', '#here-actions', '#send-start']) await expect(page.locator(id)).toBeHidden();
  await expect(page.locator('#title')).toHaveText('Pass it on');
  // On testnet the new card holds one row, the link for this site; the Zodl form is in Details (design Z2 recheck).
  await expect(page.locator('#new-card .row:visible')).toHaveCount(1);
  await expect(page.locator('#new-card #new-here-row')).toBeVisible();
  await expect(page.locator('#copy-new-here')).toHaveText('Copy link');
  await expect(page.locator('#copy-new')).toHaveText('Copy');
  await expect(page.locator('#new-link-name')).toHaveText('Zodl form of the new card link');
  await expect(page.locator('#opened-fold #new-link-row')).toBeHidden();
  await page.locator('#opened-fold > summary').click();
  await expect(page.locator('#opened-fold #new-link-row')).toBeVisible();
  await page.locator('#opened-fold > summary').click();
  // Off until the link is saved, the move button is muted, not amber (design Z2 recheck: dark mode read it as on).
  await expect(page.locator('#pass-start')).toBeDisabled();
  expect(await ambers(page)).toEqual([]);
  await page.locator('#new-saved').check();
  expect(await ambers(page)).toEqual(['pass-start']);
  await page.locator('#new-saved').uncheck();
  await expect(page.locator('#pass-start')).toBeDisabled();
  await page.locator('#here-back').click();
  await expect(page.locator('#new-card')).toBeHidden();
  await expect(page.locator('#opened-ticket')).toBeVisible();
  await expect(page.locator('#pass-start')).toHaveText('Pass it on');
});

test('design Z2 recheck: an empty card offers only Check again (no claim choices until money arrives), one sentence above it, the timing in the waiting row', async ({ page }) => {
  await claimConfig(page);
  await stubEngine(page, { scan: [{ result: summary({ balanceZats: 0, spendableZats: 0, notes: 0, spendableNotes: 0, sweepZats: 0, feeZats: 0, passOnFaceZats: null }) }] });
  await openBearerCard(page, 45);
  await expect(page.locator('#title')).toHaveText('Nothing on this card yet');
  await expect(page.locator('#opened-as')).toHaveText('The link says 0.25 testnet ZEC. Nothing has arrived yet.');
  await expect(page.locator('#empty-line')).toHaveText('Testnet: 10+ min. If not, ask the sender.'); // one line (design Z2 G6)
  for (const id of ['#send-start', '#pass-start', '#keep-start', '#copy-gift', '#amount-row']) await expect(page.locator(id)).toBeHidden();
  expect(await ambers(page)).toEqual(['amount-recheck']);
});

test('design Z2 recheck: Send by message on testnet, step 3: the link for this site is the card link and the one amber button; no Copy for the Zodl form, which nothing opens on testnet (Z2 G4)', async ({ page, baseURL }) => {
  await makeBearer(page);
  const link = await page.locator('#bearer-link').inputValue();
  await toStep(page, 3);
  expect(await ambers(page)).toEqual(['copy-bearer-here-2']);
  await expect(page.locator('#copy-bearer-here-2')).toHaveText('Copy link');
  // The ticket holds one link row (the link for this site); the Zodl form is in the step's Details (design Z2 recheck).
  await expect(page.locator('#bearer-result .step-3 .ticket .row:visible')).toHaveCount(1);
  await expect(page.locator('#bearer-result .step-3 .ticket #bearer-here-row')).toBeVisible();
  await expect(page.locator('#bearer-link-row')).toBeHidden();
  // Its Details has no Copy for the Zodl form either: nothing opens that form on testnet (design Z2 G4).
  await page.locator('#bearer-result .step-3 details.fold > summary').click();
  await expect(page.locator('#bearer-link-row')).toBeHidden();
  await expect(page.locator('#copy-link')).toBeHidden();
  await expect(page.locator('#bearer-result .step-3 .mirror .wl:visible')).toHaveCount(1); // the waiting row has its line
  await page.locator('#copy-bearer-here-2').click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${baseURL}/c#${link.split('#')[1]}`);
});

test('design Z2 recheck: the step indicator sits at the right on every step, with or without Back; headlines wrap balanced, never a one-word last line', async ({ page }) => {
  await page.goto('/s#to=1234&a=0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  const rightGap = () => page.evaluate(() => {
    const row = document.querySelector('.steps-row').getBoundingClientRect();
    const prog = document.querySelector('.steps-row .prog').getBoundingClientRect();
    return Math.round(row.right - prog.right);
  });
  await expect(page.locator('#to-step-1')).toBeHidden(); // step 1: no Back
  expect(await rightGap()).toBe(0);
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  await expect(page.locator('#to-step-1')).toBeVisible(); // step 2: Back at the left
  expect(await rightGap()).toBe(0);
  expect(await page.locator('h1').first().evaluate((el) => getComputedStyle(el).textWrap || getComputedStyle(el).textWrapMode)).toMatch(/balance/);
});

test('design Z2 G6: the pay step says Paid once (the heading), not again as the waiting row\'s title', async ({ page }) => {
  await chainConfig(page);
  await stubScan(page, { balanceZats: 5_010_000, spendableZats: 5_010_000 });
  await makeBearer(page, '0.05');
  await expect(page.locator('#fund-status')).toHaveAttribute('data-state', 'funded');
  expect(await page.locator('#bearer-result .step-2 h1').innerText()).toBe('Paid');
  const said = (await page.locator('#bearer-result .step-2').innerText()).split('\n').filter((l) => l.trim() === 'Paid');
  expect(said).toHaveLength(1);
  await expect(page.locator('#fund-status')).toBeVisible(); // the one-line status stays
});

test('design Z2 G1: the landing page starts on the amount, in its ticket, and leads into the send flow (X account first, a link second)', async ({ page }) => {
  await page.goto('/');
  const amount = page.locator('.ticket #amount');
  await expect(amount).toBeVisible();
  await expect(amount).toBeFocused(); // ready to type, as zec2url
  await expect(page.locator('.ticket .unit')).toHaveText('testnet ZEC');
  await expect(page.locator('main ol.numbered')).toHaveCount(0); // no intro list
  expect(await ambers(page)).toEqual(['next']);
  // A bad amount stays here and says why; nothing is sent anywhere.
  await amount.fill('1.123456789');
  await page.locator('#next').click();
  await expect(page.locator('#amount-error')).toHaveText('Enter an amount in testnet ZEC, up to 8 decimals.');
  await expect(page).toHaveURL(/\/$/);
  await amount.fill('0.00001');
  await page.locator('#next').click();
  await expect(page.locator('#amount-error')).toHaveText('The smallest card is 0.0001 testnet ZEC.');
  // The other way, one quiet line: a link in a private message, with the same amount.
  await amount.fill('0.05');
  await expect(page.locator('#amount-error')).toBeHidden();
  await expect(page.locator('#by-link')).toHaveText('Or send it as a link in a private message');
  await expect(page.locator('#by-link')).toHaveAttribute('href', '/s#a=0.05');
  // Enter (or the button) goes on to the X account step with the amount filled in.
  await amount.press('Enter');
  await expect(page).toHaveURL(/\/s#mode=x&a=0\.05$/);
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#amount')).toHaveValue('0.05');
  await page.goto('/');
  await page.locator('#amount').fill('0.05');
  await page.locator('#by-link').click();
  await expect(page.locator('#mode-bearer')).toBeChecked();
  await expect(page.locator('#amount')).toHaveValue('0.05');
});
