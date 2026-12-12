// "Make card" on /s always ends: a request or the card module that never answers stops the tap with a "took too long,
// try again" line and gives the button back (no "Making card…" for minutes), and the stopped make hands nothing out
// later. Mock mode; the page's clock is faked (page.clock) so the time limits run out without the test waiting them.
// The limits themselves and their measurements: web/js/send.js MAKE_WAIT_MS, web/js/common.js REQUEST_WAIT_MS.
import { expect, test } from '@playwright/test';

/** Holds every request matching `pattern` unanswered until release() (then they go on to the server). */
async function stall(page, pattern) {
  const held = [];
  await page.route(pattern, (route) => held.push(route));
  return {
    held,
    async release() {
      await page.unroute(pattern);
      for (const r of held.splice(0)) await r.continue().catch(() => {}); // an aborted request cannot go on
    },
  };
}

/** The page's own form error, or the result, once "Make card" finished; fails the test on neither within 30 s. */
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

async function expectStoppedTooLong(page, resultSel) {
  await expect(page.locator('#form-error')).toBeVisible({ timeout: 5_000 });
  await expect(page.locator('#form-error')).toContainText('took too long');
  await expect(page.locator('#form-error')).toContainText(/try again/i);
  await expect(page.locator('#make')).toBeEnabled();
  await expect(page.locator('#make')).toHaveText('Make card');
  await expect(page.locator(resultSel)).toBeHidden();
}

test('send page: a stalled request (the sender proof) ends "Make card" after 30 s with "took too long" and the button back', async ({ page }) => {
  await page.clock.install();
  await page.goto('/s#to=1234&a=0.05');
  await expect(page.locator('#mode-x')).toBeChecked();
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#sender-signin-btn').click();
  await page.locator('#sender-mock-id').fill('5678');
  await page.locator('#sender-mock-handle').fill('bob');
  await page.locator('#sender-mock-go').click();
  await expect(page.locator('#sender-name')).toHaveText('@bob (X account #5678)');
  await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
  const proof = await stall(page, '**/api/attestor/session/sender');

  await page.locator('#make').click();
  await expect.poll(() => proof.held.length).toBe(1);
  await page.clock.fastForward(29_000);
  await expectStillMaking(page);
  await page.clock.fastForward(2_000);
  await expectStoppedTooLong(page, '#result');

  // The site answering late changes nothing on the page: that make is over.
  const said = await page.locator('#form-error').textContent();
  await proof.release();
  await page.waitForTimeout(1_000);
  await expect(page.locator('#result')).toBeHidden();
  await expect(page.locator('#form-error')).toHaveText(said);

  // Tapping again makes the card, signed as before.
  await page.locator('#make').click();
  await waitMade(page, '#result');
  expect(await page.locator('#sealed').inputValue()).toMatch(/&from=bob&p=5678\./);
});

test('send page: a card module that never loads ends "Make card" after 45 s with "took too long"; it hands out no card later', async ({ page }) => {
  await page.clock.install();
  const wasm = await stall(page, '**/lib/card/zcard_bg.wasm');
  await page.goto('/s');
  await expect(page.locator('#mode-bearer')).toBeChecked();
  await page.locator('#amount').fill('0.05');
  await expect(page.locator('#height')).not.toHaveValue('');

  await page.locator('#make').click();
  await expect.poll(() => wasm.held.length).toBe(1);
  await page.clock.fastForward(44_000);
  await expectStillMaking(page);
  await page.clock.fastForward(2_000);
  await expectStoppedTooLong(page, '#bearer-result');

  // The module arriving after the page said it stopped must not show a card made by that tap.
  const said = await page.locator('#form-error').textContent();
  await wasm.release();
  await page.waitForTimeout(1_500);
  await expect(page.locator('#bearer-result')).toBeHidden();
  await expect(page.locator('#form-error')).toHaveText(said);

  await page.locator('#make').click();
  await waitMade(page, '#bearer-result');
  await expect(page.locator('#bearer-link')).toHaveValue(/^https:\/\/gift\.zodl\.com\/#v=1&key=zgifttest1/);
});
