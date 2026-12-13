// Where the wait goes, on the dev stack: sign-in -> key release -> card open -> Amount row from the chain. A measurement,
// not a check: skipped unless WAIT_TIMING=1. Prints one JSON line per run (times in ms from the tap on "Continue").
//
//   WAIT_TIMING=1 [DEV_MPC_DELAY_MS=6500] [SCAN_MS=2000] [RUNS=5] npx playwright test test/wait-timing.spec.mjs
//
// The dev stack has no chain, so the light-wallet server is a stand-in: config says it exists, and each request to it
// answers 502 after SCAN_MS (the live scan takes ~2 s, STATUS "Where the wait goes"); the Amount row then says it could
// not read the network, which marks the moment a real balance would have appeared. DEV_MPC_DELAY_MS makes the mock MPC
// answer as late as the live one (6-7 s), so the timings show what loads during the key release.
// Only uses page ids that exist since before the amount read (4635a9d), so it also runs against older pages.
import { expect, test } from '@playwright/test';

const RUNS = Number(process.env.RUNS || 5);
const SCAN_MS = Number(process.env.SCAN_MS || 2000);

test.skip(!process.env.WAIT_TIMING, 'a measurement: set WAIT_TIMING=1');

test.beforeEach(async ({ context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
});

for (let run = 0; run < RUNS; run++) {
  test(`timing run ${run}`, async ({ page, context }) => {
    test.setTimeout(120_000);
    await page.goto('/s#to=1234&a=0.05&from=5678');
    await expect(page.locator('#height')).not.toHaveValue('');
    await page.locator('#to-confirm').check(); // the recipient came from the send link (G2)
    await page.locator('#from-confirm').check();
    await page.locator('#make').click();
    await page.locator('#result[data-ready="1"]').waitFor({ timeout: 30_000 });
    const sealed = await page.locator('#sealed').inputValue();

    const claim = await context.newPage();
    const at = {};
    await context.route('**/api/config', async (route) => {
      const body = await (await route.fetch()).json();
      await route.fulfill({ json: { ...body, lightwalletd: true } });
    });
    await context.route('**/api/lightwalletd/**', async (route) => {
      at.chain ??= Date.now();
      await new Promise((r) => setTimeout(r, SCAN_MS));
      await route.fulfill({ status: 502, body: '' });
    });
    claim.on('request', (r) => {
      const p = new URL(r.url()).pathname;
      if (p === '/api/near/claim') at.keySent ??= Date.now();
      if (p === '/lib/engine/zcard_engine_bg.wasm') at.engineWasm ??= Date.now();
      if (p === '/lib/card/zcard_bg.wasm') at.cardWasm ??= Date.now();
    });
    claim.on('response', (r) => {
      if (new URL(r.url()).pathname === '/api/near/claim') at.keyBack ??= Date.now();
    });
    await claim.goto(sealed);
    await claim.locator('#signin-btn').click();
    await claim.locator('#mock-id').fill('1234');
    await claim.evaluate(() => {
      window.__t = {};
      const amount = document.getElementById('opened-amount');
      const before = amount.textContent;
      new MutationObserver(() => {
        if (document.getElementById('opened').dataset.ready === '1') window.__t.open ??= Date.now();
        const a = amount.textContent;
        if (/could not read|on the Zcash network|has left/i.test(a) && a !== before) window.__t.amount ??= Date.now();
      }).observe(document.body, { subtree: true, attributes: true, childList: true, characterData: true });
      document.getElementById('mock-go').addEventListener('click', () => (window.__t.tap = Date.now()), { capture: true });
    });
    await claim.locator('#mock-go').click();
    await expect(claim.locator('#opened')).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
    // Usable the moment it opens: the Zodl link copies while the amount read may still be running.
    await claim.locator('#copy-gift').dispatchEvent('click');
    expect(await claim.evaluate(() => navigator.clipboard.readText())).toMatch(/^https:\/\/gift\.zodl\.com\/#/);
    await claim.waitForTimeout(SCAN_MS + 3000);
    const t = { ...at, ...(await claim.evaluate(() => window.__t)) };
    const ms = (x) => (t[x] ? t[x] - t.tap : null);
    console.log(JSON.stringify({
      run, mpc_delay_ms: Number(process.env.DEV_MPC_DELAY_MS || 0), scan_stand_in_ms: SCAN_MS,
      key_sent: ms('keySent'), key_back: ms('keyBack'), card_open: ms('open'),
      engine_wasm_fetch: ms('engineWasm'), card_wasm_fetch: ms('cardWasm'), first_chain_request: ms('chain'),
      amount_row: ms('amount'),
      open_to_chain_request: t.chain && t.open ? t.chain - t.open : null,
      open_to_amount_row: t.amount && t.open ? t.amount - t.open : null,
      amount_text: await claim.locator('#opened-amount').textContent(),
    }));
  });
}
