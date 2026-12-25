// "Make card" on /s always ends: a request or the card module that never answers stops the tap with a "took too long,
// try again" line naming the slow step and gives the button back (no "Making card…" for minutes), and the stopped make
// hands nothing out later. Several slow steps in a row end at the whole make's limit. What a stopped make leaves on the
// server, and that a retry works. Mock mode; the page's clock is faked (page.clock) so the limits run out without the
// test waiting them. The limits and their arithmetic: web/js/util.js (time limits).
import { expect, test } from '@playwright/test';
import { CARD_MODULE_SLOW_TEXT, CARD_MODULE_WAIT_MS, MAKE_REQUEST_WAIT_MS, MAKE_SLOW_TEXT, makeWaitMs, SENDER_CHECK_FAILED_TEXT } from '../js/util.js';

const TIP_WAIT_MS = 5000; // send.js; the unit tests check makeWaitMs is called with it
const MAKE_WAIT_MS = makeWaitMs(TIP_WAIT_MS);

/** Holds every request matching `match` unanswered. go(): to the server now (it does the work); answer(): and back to the
 *  page (which may have stopped waiting); free(): later requests pass. */
async function stall(page, match) {
  const held = [];
  const handler = (route) => held.push(route);
  await page.route(match, handler);
  return {
    held,
    async free() {
      await page.unroute(match, handler);
    },
    /** Sends every held request to the server; returns the server's answers (JSON) without giving them to the page. */
    async go() {
      const out = [];
      for (const route of held) {
        const resp = await route.fetch();
        out.push({ route, resp, json: await resp.json().catch(() => null) });
      }
      return out;
    },
    async answer(sent) {
      for (const { route, resp } of sent) await route.fulfill({ response: resp }).catch(() => {}); // aborted: nothing to answer
      held.splice(0);
    },
  };
}

/**
 * Stops the page's clock (after clock.install): from here only fastForward moves it. Without this it also runs in real
 * time, and on a busy machine the seconds a test takes between two steps used up the "just under the limit" margins.
 */
const freeze = async (page) => page.clock.pauseAt((await page.evaluate(() => Date.now())) + 5_000);

/** Counts the page's requests to each /api/ path. */
function apiCount(page) {
  const n = {};
  page.on('request', (r) => {
    const p = new URL(r.url()).pathname;
    if (p.startsWith('/api/')) n[p] = (n[p] || 0) + 1;
  });
  return n;
}

async function waitMade(page, resultSel) {
  await page.locator(`${resultSel}[data-ready="1"]:visible, #form-error:visible`).first().waitFor({ timeout: 30_000 });
  const err = page.locator('#form-error');
  if (await err.isVisible()) throw new Error(`send form error: ${(await err.textContent()).trim()}`);
}

async function expectStillMaking(page) {
  await expect(page.locator('#make')).toBeDisabled();
  await expect(page.locator('#make')).toHaveText('Making card…');
  await expect(page.locator('#form-error')).toBeHidden();
}

async function expectStopped(page, resultSel, text) {
  await expect(page.locator('#form-error')).toBeVisible({ timeout: 5_000 });
  await expect(page.locator('#form-error')).toContainText(text);
  await expect(page.locator('#form-error')).toContainText('took too long');
  await expect(page.locator('#form-error')).toContainText(/try again/i);
  await expect(page.locator('#make')).toBeEnabled();
  await expect(page.locator('#make')).toHaveText('Make card');
  await expect(page.locator(resultSel)).toBeHidden();
}

/** /s in Post mode, signed in as @bob (mock), the recipient typed (no tick needed). */
async function postModeSignedIn(page, to) {
  await page.goto('/s#a=0.05');
  await page.locator('#mode-x').check();
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#sender-signin-btn').click();
  await page.locator('#sender-mock-id').fill('5678');
  await page.locator('#sender-mock-handle').fill('bob');
  await page.locator('#sender-mock-go').click();
  await expect(page.locator('#sender-name')).toHaveText('@bob');
  await expect(page.locator('#from-info')).toContainText("You (@bob) can take it back");
  await page.locator('#to').fill(to);
}

test('send page: a sender proof past its own limit is named; it then finishes on the server, and a retry makes a fresh signed card', async ({ page }) => {
  await page.clock.install();
  const n = apiCount(page);
  await postModeSignedIn(page, '1234');
  const proof = await stall(page, '**/api/attestor/session/sender');

  await freeze(page);
  await page.locator('#make').click();
  await expect.poll(() => proof.held.length).toBe(1);
  await page.clock.fastForward(MAKE_REQUEST_WAIT_MS - 1_000);
  await expectStillMaking(page);
  await page.clock.fastForward(2_000);
  await expectStopped(page, '#result', 'Could not get your X sign-in checked just now (the site took too long to answer)');
  const said = await page.locator('#form-error').textContent();

  // The request now reaches the server, which signs it: a proof for a card that was never shown or handed out.
  const late = await proof.go();
  expect(late[0].resp.status()).toBe(200);
  expect(late[0].json).toMatchObject({ x_id: '5678', handle: 'bob' });
  await proof.answer(late); // the page stopped waiting: nothing reaches it
  await proof.free();
  await page.waitForTimeout(500);
  await expect(page.locator('#form-error')).toHaveText(said);
  await expect(page.locator('#result')).toBeHidden();
  expect(n['/api/attestor/drops'] ?? 0).toBe(0); // the stopped make stored no short link

  await page.clock.resume();
  // Retry: a new card, its own proof (the late one signed another card's hash), one short link in all.
  await page.locator('#make').click();
  await waitMade(page, '#result');
  const sealed = await page.locator('#sealed').inputValue();
  const p = new URLSearchParams(sealed.split('#')[1]).get('p');
  expect(p).toMatch(/^5678\.\d+\./);
  expect(p.endsWith(late[0].json.signature)).toBe(false);
  expect(n['/api/attestor/session/sender']).toBe(2);
  expect(n['/api/attestor/drops']).toBe(1);
  const short = await page.locator('#post-link').inputValue();
  expect(short).toMatch(/\/d\/[A-Za-z0-9_-]+$/);
  expect((await page.request.head(short, { maxRedirects: 0 })).status()).toBe(200);
});

test('send page: a card module that never loads is named after its own limit; it hands out no card later, and a retry works', async ({ page }) => {
  await page.clock.install();
  const wasm = await stall(page, '**/lib/card/zcard_bg.wasm');
  await page.goto('/s');
  await expect(page.locator('#mode-bearer')).toBeChecked();
  await page.locator('#amount').fill('0.05');
  await expect(page.locator('#height')).not.toHaveValue('');

  await freeze(page);
  await page.locator('#make').click();
  await expect.poll(() => wasm.held.length).toBe(1);
  await page.clock.fastForward(CARD_MODULE_WAIT_MS - 1_000);
  await expectStillMaking(page);
  await page.clock.fastForward(2_000);
  await expectStopped(page, '#bearer-result', CARD_MODULE_SLOW_TEXT);

  // The module arriving after the page said it stopped must not show a card made by that tap.
  const said = await page.locator('#form-error').textContent();
  await page.clock.resume();
  await wasm.answer(await wasm.go());
  await wasm.free();
  await page.waitForTimeout(1_500);
  await expect(page.locator('#bearer-result')).toBeHidden();
  await expect(page.locator('#form-error')).toHaveText(said);

  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  await expect(page.locator('#bearer-link')).toHaveValue(/^https:\/\/gift\.zodl\.com\/#v=1&key=zgifttest1/);
});

test('send page: several slow steps, each within its own limit, end at the whole make\'s limit; the late proof then changes nothing', async ({ page }) => {
  // Lookup and card module each just under their limits, then the sender proof: the whole make's limit runs out while
  // the proof is still inside its own.
  const proofAt = (MAKE_REQUEST_WAIT_MS - 1_000) + (CARD_MODULE_WAIT_MS - 1_000);
  const left = MAKE_WAIT_MS - proofAt;
  expect(left > 1_000 && left < MAKE_REQUEST_WAIT_MS - 1_000).toBe(true);

  await page.clock.install();
  const n = apiCount(page);
  await postModeSignedIn(page, '@alice');
  const lookup = await stall(page, (u) => u.pathname === '/api/dev/x-user' && u.searchParams.has('handle'));
  const wasm = await stall(page, '**/lib/card/zcard_bg.wasm');
  const proof = await stall(page, '**/api/attestor/session/sender');

  await freeze(page);
  await page.locator('#make').click();
  await expect.poll(() => lookup.held.length).toBeGreaterThan(0);
  await page.clock.fastForward(MAKE_REQUEST_WAIT_MS - 1_000);
  await expectStillMaking(page);
  await lookup.free();
  await lookup.answer(await lookup.go());
  await expect.poll(() => wasm.held.length).toBe(1);
  await page.clock.fastForward(CARD_MODULE_WAIT_MS - 1_000);
  await expectStillMaking(page);
  await wasm.free();
  await wasm.answer(await wasm.go());
  await expect.poll(() => proof.held.length).toBe(1);
  await page.clock.fastForward(left - 1_000);
  await expectStillMaking(page);
  await page.clock.fastForward(2_000);
  await expectStopped(page, '#result', MAKE_SLOW_TEXT);
  const said = await page.locator('#form-error').textContent();

  await page.clock.resume();
  // The proof now finishes on the server and its answer reaches the page, which no longer acts on it.
  await proof.free();
  const late = await proof.go();
  expect(late[0].resp.status()).toBe(200);
  await proof.answer(late);
  await page.waitForTimeout(1_000);
  await expect(page.locator('#result')).toBeHidden();
  await expect(page.locator('#form-error')).toHaveText(said);
  expect(n['/api/attestor/drops'] ?? 0).toBe(0);

  // Retry: the account already looked up and the module already loaded are reused; a new proof, one short link.
  await page.locator('#make').click();
  await waitMade(page, '#result');
  await expect(page.locator('#post')).toHaveText('Post to @alice');
  expect(new URLSearchParams((await page.locator('#sealed').inputValue()).split('#')[1]).get('p')).toMatch(/^5678\./);
  expect(n['/api/attestor/session/sender']).toBe(2);
  expect(n['/api/attestor/drops']).toBe(1);
});

test('send page: a session read that does not answer stops "Make card" where this browser was seen signed in (no unsigned card made in silence); a retry asks again', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('zecdrop-sender-seen', '1')); // a session read here said "signed in" before
  await page.clock.install();
  const session = await stall(page, (u) => u.pathname === '/api/attestor/session');
  await page.goto('/s#to=1234&a=0.05');
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await expect.poll(() => session.held.length).toBe(1); // asked at page load
  await page.locator('#make').click();
  await page.clock.fastForward(MAKE_REQUEST_WAIT_MS + 1_000);
  await expect(page.locator('#form-error')).toHaveText(SENDER_CHECK_FAILED_TEXT, { timeout: 5_000 });
  await expect(page.locator('#make')).toBeEnabled();
  await expect(page.locator('#result')).toBeHidden();
  // The site answers again: the next tap asks once more and makes the card.
  await session.free();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  await expect(page.locator('#sender-line')).toContainText("You're not signed in"); // true now: the site said so
});

test('send page: a session read that does not answer, on a browser never seen signed in, makes the card without the sender proof and offers the sign-in (review R11)', async ({ page }) => {
  await page.clock.install();
  const session = await stall(page, (u) => u.pathname === '/api/attestor/session');
  await page.goto('/s#to=1234&a=0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await expect.poll(() => session.held.length).toBe(1);
  await page.locator('#make').click();
  await page.clock.fastForward(MAKE_REQUEST_WAIT_MS + 1_000);
  await waitMade(page, '#result');
  await page.locator('#to-step-1').click(); // the sign-in offer is on the form (step 1)
  await expect(page.locator('#sender-signin')).toBeVisible();
  await expect(page.locator('#sender-line')).toContainText("You're not signed in");
  expect(new URLSearchParams((await page.locator('#sealed').inputValue()).split('#')[1]).get('p')).toBeNull();
  await session.free();
});

/** A sealed testnet card for X id 1234 made on /s (Post mode, signed out). */
async function sealedFor1234(page) {
  await page.goto('/s#to=1234&a=0.05');
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check();
  await page.locator('#make').click();
  await waitMade(page, '#result');
  return page.locator('#sealed').inputValue();
}

test('claim page: a card module slower than any send-page limit, after the key was released, is waited for: one key release, the card opens', async ({ page, context }) => {
  const sealed = await sealedFor1234(page);
  const claim = await context.newPage();
  await claim.clock.install();
  let releases = 0;
  claim.on('request', (r) => new URL(r.url()).pathname === '/api/near/claim' && releases++);
  const wasm = await stall(claim, '**/lib/card/zcard_bg.wasm');
  await claim.goto(sealed);
  await claim.locator('#signin-btn').click();
  await claim.locator('#mock-id').fill('1234');
  await claim.locator('#mock-go').click();
  await expect.poll(() => releases).toBe(1);
  await expect.poll(() => wasm.held.length).toBe(1);
  await claim.clock.fastForward(3 * CARD_MODULE_WAIT_MS);
  await expect(claim.locator('#claim-error')).toBeHidden();
  await wasm.free();
  await wasm.answer(await wasm.go());
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 15_000 });
  expect(releases).toBe(1);
});

test('a browser without AbortSignal.timeout (Safari 15.4-15.x): the send page makes a card and the claim page opens it', async ({ page, context }) => {
  await context.addInitScript(() => {
    delete AbortSignal.timeout;
  });
  const sealed = await sealedFor1234(page);
  expect(await page.evaluate(() => typeof AbortSignal.timeout)).toBe('undefined');
  await expect(page.locator('#short-note')).not.toHaveClass(/warn-text/); // the short link was made: its calls worked
  const claim = await context.newPage();
  await claim.goto(sealed);
  await claim.locator('#signin-btn').click();
  await claim.locator('#mock-id').fill('1234');
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
});
