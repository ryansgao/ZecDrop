// The wait for the card's key (claim page, testnet path through /api/near/claim), end to end: a slow key release says
// it is still working; a timeout or a dropped connection keeps the sign-in, and "Try again" re-sends the identical
// request (the relayer re-reads its transaction, so a late key is used); the session path, the X sign-in return, a reload
// mid-wait and the sender's reclaim copy. The last tests start a second dev stack in slow-MPC mode (DEV_MPC_DELAY_MS) to
// run the long wait through the real relayer, and time the amount read from the chain against the usable card.
// Helpers are copies of the ones in e2e.spec.mjs (a spec file cannot import another without running its tests).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const STILL_WAITING = 'Still unlocking. It can take a minute. Keep this page open.';
const TRY_AGAIN = 'Tap Try again and keep this page open.';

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

/** Makes a testnet card for X id `to` with reclaim id 5678 on /s; returns its sealed link. */
async function makeCard(page, { to = '1234', from = '5678' } = {}) {
  await page.goto(`/s#to=${to}&a=0.05&from=${from}`);
  // The same link again on this page is the same document (no reload): its last card shows; Back reaches the form.
  if ((await page.locator('main').getAttribute('data-step')) !== '1') {
    await page.locator('#to-step-1').click();
    await expect(page.locator('main')).toHaveAttribute('data-step', '1');
  }
  await expect(page.locator('#height')).not.toHaveValue('');
  await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
  await page.locator('#from-confirm').check();
  await page.locator('#make').click();
  await page.locator('#result[data-ready="1"]:visible, #form-error:visible').first().waitFor({ timeout: 30_000 });
  await expect(page.locator('#result')).toBeVisible();
  return page.locator('#sealed').inputValue();
}

async function signIn(page, xId) {
  await page.locator('#signin-btn').click();
  await page.locator('#mock-id').fill(xId);
  await page.locator('#mock-go').click();
}

/** Records every POST body sent to /api/near/claim and answers it as `plan()` says: 'abort', 'timeout', a delay, or pass. */
async function claimRoute(page, plan) {
  const bodies = [];
  await page.route('**/api/near/claim', async (route) => {
    bodies.push(route.request().postData());
    const what = await plan(bodies.length);
    if (what === 'abort') return route.abort('failed');
    if (what === 'timeout') return route.fulfill({ status: 504, json: { error: 'near_timeout', tx: 'LateTx' } });
    return route.continue().catch(() => {}); // a request the page dropped (reload) cannot be continued
  });
  return bodies;
}

/** Records the paths of every /api/ request a page makes. */
function apiCalls(page) {
  const calls = [];
  page.on('request', (r) => {
    const p = new URL(r.url()).pathname;
    if (p.startsWith('/api/')) calls.push(p);
  });
  return calls;
}

test.beforeEach(async ({ context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  // A second card made on the same send page asks before it replaces the first, whose link was not copied (H1 fix 11;
  // tested in plain.spec.mjs): the sender says yes.
  context.on('page', (p) => p.on('dialog', (d) => d.accept().catch(() => {})));
});

test('a slow key release: past 15 s the page says it is still working (keep the page open), then the card opens', async ({ page, baseURL }) => {
  const sealed = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.clock.install(); // fastForward jumps it, so the test does not wait 15 s
  let release;
  const held = new Promise((r) => (release = r));
  const bodies = await claimRoute(claim, () => held);
  await claim.goto(sealed);
  await expect(claim.locator('#signin-btn')).toBeVisible();
  await claim.clock.pauseAt((await claim.evaluate(() => Date.now())) + 5_000); // only fastForward moves it now: a busy machine uses up no margin
  await signIn(claim, '1234');
  await expect.poll(() => bodies.length).toBe(1);
  await expect(claim.locator('#ostep-key')).toHaveAttribute('data-state', 'active');
  await claim.clock.fastForward(14_000);
  await expect(claim.locator('#progress')).toBeHidden();
  await claim.clock.fastForward(2_000);
  await expect(claim.locator('#progress')).toHaveText(STILL_WAITING);
  await expect(claim.locator('#ostep-key')).toHaveAttribute('data-state', 'active');
  await expect(claim.locator('#mock-go')).toBeDisabled(); // no second claim while this one is pending
  await claim.clock.resume();
  release();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#progress')).toBeHidden();
  expect(problems).toEqual([]);
});

test('the connection drops while waiting: said in plain words, the key step failed, and Try again re-sends the same request', async ({ page, baseURL }) => {
  const sealed = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  const calls = apiCalls(claim);
  let plan = 'abort';
  const bodies = await claimRoute(claim, () => plan);
  await claim.goto(sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#claim-error')).toHaveText(
    `Couldn't open the card: The connection dropped. The card stays sealed and safe. ${TRY_AGAIN}`,
    { timeout: 30_000 },
  );
  await expect(claim.locator('#ostep-key')).toHaveAttribute('data-state', 'failed');
  await expect(claim.locator('#retry-key')).toBeVisible();
  // Try again is the one primary button while it shows: signing in again costs a new attestation and an open.
  await expect(claim.locator('#retry-key')).toHaveClass('primary');
  for (const id of ['#mock-go', '#signin-btn', '#session-open']) await expect(claim.locator(id)).not.toHaveClass(/primary/);
  // Then the relayer times out on the retry: the same offer, with the timeout's words.
  plan = 'timeout';
  await claim.locator('#retry-key').click();
  await expect(claim.locator('#claim-error')).toHaveText(
    `Couldn't open the card: The key network is slow. The card stays sealed and safe. ${TRY_AGAIN}`,
  );
  await expect(claim.locator('#retry-key')).toBeVisible();
  plan = 'pass';
  await claim.locator('#retry-key').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#retry-key')).toBeHidden();
  await expect(claim.locator('#claim-error')).toBeHidden();
  for (const id of ['#signin-btn', '#session-open']) await expect(claim.locator(id)).toHaveClass(/primary/);
  await expect(claim.locator('#mock-go')).not.toHaveClass(/primary/); // the dev box's button never takes the amber (one per screen)
  expect(bodies).toHaveLength(3);
  expect(new Set(bodies).size).toBe(1); // byte-identical: the same app key and attestation, so the relayer can re-read it
  expect(calls.filter((p) => p === '/api/attestor/attest')).toHaveLength(1); // no new sign-in
  expect(problems).toEqual([]);
});

test('after a timeout a new sign-in drops the kept key: a fresh request, and Try again is gone', async ({ page, baseURL }) => {
  const sealed = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  let plan = 'timeout';
  const bodies = await claimRoute(claim, () => plan);
  await claim.goto(sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#retry-key')).toBeVisible({ timeout: 30_000 });
  plan = 'pass';
  await claim.locator('#mock-go').click();
  await expect(claim.locator('#retry-key')).toBeHidden();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  expect(bodies).toHaveLength(2);
  expect(JSON.parse(bodies[1]).app_public_key).not.toBe(JSON.parse(bodies[0]).app_public_key);
  expect(problems).toEqual([]);
});

test('returning visitor: a key release that times out keeps the sign-in; Try again opens the card, Open stays usable', async ({ page, baseURL }) => {
  const first = await makeCard(page);
  const second = await makeCard(page);
  const claim = await page.context().newPage();
  await claim.goto(first);
  await signIn(claim, '1234'); // leaves a sign-in session on this browser
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  const again = await page.context().newPage();
  const problems = guard(again, baseURL);
  const calls = apiCalls(again);
  let release;
  const held = new Promise((r) => (release = r));
  const bodies = await claimRoute(again, (n) => (n === 1 ? held.then(() => 'timeout') : 'pass'));
  await again.goto(second);
  await again.locator('#session-open').click();
  await expect.poll(() => bodies.length).toBe(1);
  await expect(again.locator('#session-open')).toBeDisabled(); // pending: no second tap
  release();
  await expect(again.locator('#claim-error')).toContainText('The key network is slow.', { timeout: 30_000 });
  await expect(again.locator('#ostep-key')).toHaveAttribute('data-state', 'failed');
  await expect(again.locator('#retry-key')).toBeVisible();
  await expect(again.locator('#session-open')).toBeVisible();
  await expect(again.locator('#session-open')).toBeEnabled();
  await again.locator('#retry-key').click();
  await expect(again.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  expect(calls.filter((p) => p === '/api/attestor/session/attest')).toHaveLength(1);
  expect(problems).toEqual([]);
});

test('returning visitor: Sign out after a timeout drops the kept key; Try again is gone and nothing opens the card', async ({ page, baseURL }) => {
  const first = await makeCard(page);
  const second = await makeCard(page);
  const claim = await page.context().newPage();
  await claim.goto(first);
  await signIn(claim, '1234'); // leaves a sign-in session on this browser
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  const again = await page.context().newPage();
  const problems = guard(again, baseURL);
  const bodies = await claimRoute(again, (n) => (n === 1 ? 'timeout' : 'pass'));
  await again.goto(second);
  await again.locator('#session-open').click();
  await expect(again.locator('#retry-key')).toBeVisible({ timeout: 30_000 });
  await again.locator('#signout-btn').click();
  await expect(again.locator('#retry-key')).toBeHidden();
  await expect(again.locator('#session-open')).toBeHidden();
  await expect(again.locator('#signin-btn')).toBeVisible();
  await expect(again.locator('#opened')).not.toHaveAttribute('data-ready', '1');
  expect(bodies).toHaveLength(1);
  expect(problems).toEqual([]);
});

test('returning visitor: signed out in another tab after a timeout, Try again sends nothing and says the sign-in ended', async ({ page, baseURL }) => {
  const first = await makeCard(page);
  const second = await makeCard(page);
  const claim = await page.context().newPage();
  await claim.goto(first);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  const again = await page.context().newPage();
  const problems = guard(again, baseURL);
  const bodies = await claimRoute(again, (n) => (n === 1 ? 'timeout' : 'pass'));
  await again.goto(second);
  await again.locator('#session-open').click();
  await expect(again.locator('#retry-key')).toBeVisible({ timeout: 30_000 });
  // Sign out elsewhere (here: the first tab's own route, which ends the id's sessions on every browser).
  const end = await claim.evaluate(() => fetch('/api/attestor/session/end', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status));
  expect(end).toBe(200);
  await again.locator('#retry-key').click();
  await expect(again.locator('#claim-error')).toHaveText('Your sign-in has ended. Sign in with X again.');
  await expect(again.locator('#retry-key')).toBeHidden();
  await expect(again.locator('#signin-btn')).toBeVisible();
  await expect(again.locator('#opened')).not.toHaveAttribute('data-ready', '1');
  expect(bodies).toHaveLength(1);
  expect(problems).toEqual([]);
});

test('returning visitor: another account signs in elsewhere after a timeout; looking at the tab again drops the kept key, nothing is sent', async ({ page, baseURL }) => {
  const first = await makeCard(page);
  const second = await makeCard(page);
  const claim = await page.context().newPage();
  await claim.goto(first);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  const again = await page.context().newPage();
  const problems = guard(again, baseURL);
  const bodies = await claimRoute(again, (n) => (n === 1 ? 'timeout' : 'pass'));
  await again.goto(second);
  await again.locator('#session-open').click();
  await expect(again.locator('#retry-key')).toBeVisible({ timeout: 30_000 });
  // Account 9999 signs in on this browser in another tab: the mock attestor's /attest sets its session, as the X
  // callback does, replacing the session cookie.
  const other = await page.context().newPage();
  await other.goto('/s');
  const status = await other.evaluate(async () => {
    const seal = await import('/lib/seal.browser.js');
    const r = await fetch('/api/attestor/attest', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x_access_token: 'mock:9999', x_id: '9999', salt: '00'.repeat(16), network: 't', app_pk: seal.ckdAppKey().appPkHex }),
    });
    return r.status;
  });
  expect(status).toBe(200);
  const before = bodies.length;
  await again.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(again.locator('#retry-key')).toBeHidden();
  await expect(again.locator('#claim-error')).toHaveText('This browser is now signed in as another account, so nothing was sent. Open the card again.');
  await expect(again.locator('#session-open')).toHaveText('Open the card as X account #9999');
  await expect(again.locator('#opened')).not.toHaveAttribute('data-ready', '1');
  expect(bodies).toHaveLength(before);
  expect(problems).toEqual([]);
});

for (const status of [429, 403]) {
  test(`returning visitor: the sign-in check answering ${status} after a timeout is not a sign-out; the key and Try again stay`, async ({ page, baseURL }) => {
    const first = await makeCard(page);
    const second = await makeCard(page);
    const claim = await page.context().newPage();
    await claim.goto(first);
    await signIn(claim, '1234');
    await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

    const again = await page.context().newPage();
    const problems = guard(again, baseURL);
    const bodies = await claimRoute(again, (n) => (n === 1 ? 'timeout' : 'pass'));
    await again.goto(second);
    await again.locator('#session-open').click();
    await expect(again.locator('#retry-key')).toBeVisible({ timeout: 30_000 });
    // The attestor's per-IP minute (a room behind one NAT) or an origin refusal: neither says the sign-in ended.
    let refuse = true;
    await again.route('**/api/attestor/session', (route) => (refuse
      ? route.fulfill({ status, json: { error: status === 429 ? 'rate_limited' : 'origin_not_allowed' } })
      : route.continue()));
    await again.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await again.locator('#retry-key').click();
    await expect(again.locator('#claim-error')).toHaveText("Couldn't check your sign-in, so nothing was sent. Tap Try again.");
    await expect(again.locator('#retry-key')).toBeVisible();
    await expect(again.locator('#signin-btn')).toBeHidden();
    expect(bodies).toHaveLength(1);
    // Once the checker answers, the same kept key opens the card with no new sign-in.
    refuse = false;
    await again.locator('#retry-key').click();
    await expect(again.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
    expect(bodies).toEqual([bodies[0], bodies[0]]);
    expect(problems).toEqual([]);
  });
}

test('returning visitor: Sign out after a timeout, when the sign-out itself fails, still drops the key and its "Try again" line', async ({ page, baseURL }) => {
  const first = await makeCard(page);
  const second = await makeCard(page);
  const claim = await page.context().newPage();
  await claim.goto(first);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });

  const again = await page.context().newPage();
  const bodies = await claimRoute(again, (n) => (n === 1 ? 'timeout' : 'pass'));
  await again.route('**/api/attestor/session/end', (route) => route.fulfill({ status: 500, json: { error: 'internal' } }));
  await again.goto(second);
  await again.locator('#session-open').click();
  await expect(again.locator('#claim-error')).toContainText(TRY_AGAIN, { timeout: 30_000 });
  await again.locator('#signout-btn').click();
  await expect(again.locator('#retry-key')).toBeHidden();
  await expect(again.locator('#claim-error')).toBeHidden(); // no line pointing at a Try again that is gone
  expect(bodies).toHaveLength(1);
});

test('X sign-in return: a timed-out key release offers Try again, which re-sends the same request and opens the card', async ({ page, context, baseURL }) => {
  const sealed = await makeCard(page);
  const frag = sealed.split('#')[1];
  const claim = await context.newPage();
  const problems = guard(claim, baseURL);
  await claim.goto('/s');
  // What the attestor's OAuth callback returns for X account 1234, and the stash the sign-in button leaves.
  const ret = await claim.evaluate(async (frag) => {
    const seal = await import('/lib/seal.browser.js');
    const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    const link = seal.parseSealedLink(`#${frag}`);
    const app = seal.ckdAppKey();
    const params = new URLSearchParams({ x_id: '1234' });
    const envs = [link.recipient, link.sender].filter(Boolean);
    for (let i = 0; i < envs.length; i++) {
      const r = await fetch('/api/attestor/attest', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ x_access_token: 'mock:1234', x_id: '1234', salt: hex(seal.envelopeSalt(envs[i])), network: 't', app_pk: app.appPkHex }),
      });
      const att = await r.json();
      if (i === 0) params.set('expiry', String(att.expiry));
      params.set(`i${i}`, att.identity);
      params.set(`a${i}`, att.attestation);
    }
    sessionStorage.setItem('zcard-claim-pending', JSON.stringify({ frag, kind: 'ckd', a: app.aHex, pk: app.appPkHex }));
    return params.toString();
  }, frag);
  let plan = 'timeout';
  const bodies = await claimRoute(claim, () => plan);
  await claim.goto(`/c#${ret}`);
  await expect(claim.locator('#claim-error')).toContainText('The key network is slow.', { timeout: 30_000 });
  await expect(claim.locator('#claim-error')).toContainText(TRY_AGAIN);
  expect(new URL(claim.url()).hash).toBe(`#${frag}`); // the attestations are still gone from the address bar
  plan = 'pass';
  await claim.locator('#retry-key').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-as')).toHaveText('Opened as X account #1234. Choose where it goes.');
  expect(bodies).toEqual([bodies[0], bodies[0]]);
  expect(problems).toEqual([]);
});

test('reload while the key is on its way: the card opens afterwards with Open the card', async ({ page, baseURL }) => {
  const sealed = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  let release;
  const held = new Promise((r) => (release = r));
  const bodies = await claimRoute(claim, (n) => (n === 1 ? held : 'pass'));
  await claim.goto(sealed);
  await signIn(claim, '1234');
  await expect.poll(() => bodies.length).toBe(1);
  await expect(claim.locator('#ostep-key')).toHaveAttribute('data-state', 'active');
  await claim.reload();
  release();
  await expect(claim.locator('#session-open')).toHaveText('Open the card as X account #1234');
  await expect(claim.locator('#open-steps')).toBeHidden();
  await claim.locator('#session-open').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  expect(problems).toEqual([]);
});

test("sender's reclaim copy: a timeout on the first (recipient) key release says so, not can't open; Try again carries on to the sender's copy", async ({ page, baseURL }) => {
  const sealed = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  let plan = 'timeout';
  const bodies = await claimRoute(claim, () => plan);
  await claim.goto(sealed);
  await signIn(claim, '5678');
  await expect(claim.locator('#claim-error')).toContainText('The key network is slow.', { timeout: 30_000 });
  await expect(claim.locator('#claim-error')).not.toContainText("can't open");
  plan = 'pass';
  await claim.locator('#retry-key').click();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-as')).toContainText('#5678, the sender');
  // The recipient copy's request again (same body), then the sender copy's own.
  expect(bodies).toHaveLength(3);
  expect(bodies[1]).toBe(bodies[0]);
  expect(JSON.parse(bodies[2]).identity).not.toBe(JSON.parse(bodies[0]).identity);
  expect(problems).toEqual([]);
});

test('the amount read never holds up the card: with the chain read hanging, the card opens and its link copies', async ({ page, baseURL }) => {
  const sealed = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true } });
  });
  const chain = [];
  await claim.route('**/api/lightwalletd/**', (route) => chain.push(route)); // never answered
  await claim.goto(sealed);
  await signIn(claim, '1234');
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect.poll(() => chain.length).toBeGreaterThan(0); // the scan started, after the card key was known
  await expect(claim.locator('#opened-amount')).toHaveText(/^(Checking the Zcash network…|Connecting…)$/);
  await claim.locator('#copy-gift').dispatchEvent('click');
  expect(await claim.evaluate(() => navigator.clipboard.readText())).toMatch(/^https:\/\/gift\.zodl\.com\/#/);
  await expect(claim.locator('#ostep-open')).toHaveAttribute('data-state', 'done');
  for (const r of chain) await r.abort('failed').catch(() => {});
  await expect(claim.locator('#opened-amount')).toContainText('could not read the Zcash network just now');
  expect(problems).toEqual([]);
});

test('the claim engine loads while the key is released, so the amount read does not wait for it after the card opens (C2)', async ({ page, baseURL }) => {
  // Live 2026-12-11 (BACKLOG F9): the engine's WASM was asked for only once the card had opened, about a second after
  // the key arrived, instead of during the 6-7 s key release.
  const sealed = await makeCard(page);
  const claim = await page.context().newPage();
  const problems = guard(claim, baseURL);
  await claim.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true } });
  });
  await claim.route('**/api/lightwalletd/**', (route) => route.fulfill({ status: 502, body: '' }));
  let release;
  const held = new Promise((r) => (release = r));
  const bodies = await claimRoute(claim, () => held);
  const engineWasm = [];
  claim.on('request', (r) => r.url().endsWith('/lib/engine/zcard_engine_bg.wasm') && engineWasm.push(bodies.length));
  await claim.goto(sealed);
  await signIn(claim, '1234');
  await expect.poll(() => bodies.length).toBe(1);
  await expect.poll(() => engineWasm.length, { timeout: 10_000 }).toBe(1); // asked for while the key is still held
  await expect(claim.locator('#opened')).toBeHidden();
  release();
  await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 30_000 });
  await expect(claim.locator('#opened-amount')).toContainText('could not read the Zcash network just now');
  expect(engineWasm).toEqual([1]); // one engine, loaded once: the scan after opening reused it
  expect(problems).toEqual([]);
});

// ---- a second dev stack in slow-MPC mode: the long wait through the real relayer ----

test.describe('slow key network (dev stack with DEV_MPC_DELAY_MS)', () => {
  let child;
  let origin;
  const logs = [];
  test.beforeAll(async () => {
    child = spawn(process.execPath, [fileURLToPath(new URL('../dev-server.mjs', import.meta.url))], {
      env: { ...process.env, WEB_PORT: '0', ATTESTOR_PORT: '0', KEYSERVICE_PORT: '0', RELAYER_PORT: '0', DEV_MPC_DELAY_MS: '6000', DEV_MPC_TIMEOUT_MS: '4000' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    origin = await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const m = /^web dev server\s+(http:\/\/\S+)/.exec(line);
          if (m) resolve(m[1]);
          if (line.startsWith('{')) logs.push(JSON.parse(line));
        }
      });
      child.on('exit', (code) => reject(new Error(`slow dev stack exited (${code})`)));
    });
  });
  test.afterAll(() => child?.kill());

  test('the MPC answers after the relayer gave up: still-waiting line, then Try again gets the late key with no second transaction', async ({ page, context }) => {
    // Same dev keys (services/*/.dev-data), so a card made on the main stack opens on this one.
    const sealed = await makeCard(page);
    const claim = await context.newPage();
    const problems = guard(claim, origin);
    await claim.clock.install();
    const posts = [];
    claim.on('request', (r) => r.url().endsWith('/api/near/claim') && posts.push(r.postData()));
    await claim.goto(origin + '/c#' + sealed.split('#')[1]);
    await signIn(claim, '1234');
    await expect(claim.locator('#ostep-key')).toHaveAttribute('data-state', 'active');
    await claim.clock.fastForward(16_000);
    await expect(claim.locator('#progress')).toHaveText(STILL_WAITING);
    // The relayer stops waiting at 4 s with near_timeout; the MPC's answer lands at 6 s.
    await expect(claim.locator('#claim-error')).toContainText('The key network is slow.', { timeout: 15_000 });
    await expect(claim.locator('#progress')).toBeHidden();
    await claim.locator('#retry-key').click();
    await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 15_000 });
    expect(posts).toEqual([posts[0], posts[0]]);
    const identity = JSON.parse(posts[0]).identity;
    const mine = logs.filter((e) => e.identity === identity || (e.tx && logs.some((m) => m.event === 'mock_claim' && m.identity === identity && m.tx === e.tx)));
    expect(mine.filter((e) => e.event === 'mock_claim')).toHaveLength(1); // one transaction
    expect(mine.filter((e) => e.event === 'claim_repeat')).toHaveLength(1); // the retry was answered from it
    expect(problems).toEqual([]);
  });
});
