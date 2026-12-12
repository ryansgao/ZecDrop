// G2 review: the claim engine's chain reads (/api/lightwalletd/*, gRPC-web from the engine's Web Worker) are
// same-origin, so a browser would attach this site's cookies to them, the X sign-in session among them, and the
// proxy would hand them to the third-party light-wallet server. The engine sends them with credentials omitted
// (packages/engine src/wasm.rs); the proxy strips them too (deploy/envoy.yaml, tests/deploy/envoy.test.mjs).
import { bech32m } from '@scure/base';
import { expect, test } from '@playwright/test';

/** A plain testnet card link for 32 known bytes (as e2e.spec.mjs bearerFragment). */
const plainCard = () => `v=1&key=${bech32m.encode('zgifttest', bech32m.toWords(new Uint8Array(32).fill(9)), 1000)}&height=3700000&amount=0.25`;

test('with an X sign-in session set, the engine\'s chain reads carry no cookie (the site\'s own calls still do)', async ({ page, baseURL }) => {
  // A full session, as an X sign-in on the claim page sets it (mock mode's stand-in), in this browser's cookie jar.
  const signedIn = await (await page.request.post(`${baseURL}/api/attestor/session/mock`, {
    headers: { origin: baseURL }, data: { x_access_token: 'mock:1234', handle: 'alice', full: true },
  })).json();
  expect(signedIn.signed_in).toBe(true);
  expect((await page.context().cookies()).map((c) => c.name)).toContain('zecdrop_session');

  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, lightwalletd: true } });
  });
  const chain = [];
  const own = [];
  page.context().on('request', (r) => {
    if (r.url().includes('/api/lightwalletd/')) chain.push(r);
    else if (r.url().endsWith('/api/config')) own.push(r); // the page's own start-up read
  });
  await page.goto(`/c#${plainCard()}`);
  await expect(page.locator('#opened')).toHaveAttribute('data-ready', '1');
  // The amount check right after opening reads the chain (from the engine's Worker; this run has no server: 502).
  await expect(page.locator('#opened-amount')).toContainText('could not read the Zcash network', { timeout: 30_000 });
  expect(chain.length).toBeGreaterThan(0);
  for (const r of chain) expect(Object.keys(await r.allHeaders()), r.url()).not.toContain('cookie');
  // Control: the page's own same-origin call does carry the session, so a cookie on a chain read would be seen.
  expect(own.length).toBeGreaterThan(0);
  expect((await own[0].allHeaders()).cookie ?? '').toContain('zecdrop_session=');
});

test('the send page\'s own tip read carries no cookie either, with an X sign-in session set', async ({ page, baseURL }) => {
  await page.request.post(`${baseURL}/api/attestor/session/mock`, {
    headers: { origin: baseURL }, data: { x_access_token: 'mock:1234', handle: 'alice', full: true },
  });
  expect((await page.context().cookies()).map((c) => c.name)).toContain('zecdrop_session');
  await page.route('**/api/config', async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, devTip: false, lightwalletd: true } });
  });
  const tip = [];
  await page.route('**/api/lightwalletd/**/GetLatestBlock', async (route) => {
    tip.push(await route.request().allHeaders());
    await route.fulfill({ status: 502, body: '' });
  });
  const own = [];
  page.context().on('request', (r) => {
    if (r.url().endsWith('/api/config')) own.push(r); // the page's own start-up read
  });
  await page.goto('/s');
  await expect.poll(() => tip.length).toBeGreaterThan(0);
  for (const h of tip) expect(Object.keys(h)).not.toContain('cookie');
  // Control: the page's own same-origin call carries the cookie, so a cookie on the tip read would be seen.
  await expect.poll(() => own.length).toBeGreaterThan(0);
  expect((await own[0].allHeaders()).cookie ?? '').toContain('zecdrop_session=');
});
