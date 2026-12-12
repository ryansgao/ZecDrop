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
