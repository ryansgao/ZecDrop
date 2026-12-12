// The H1 objective fixes (notes/design-h1/decisions.json "objective_fixes"; branch h-fix-plain): wrong or broken things
// on the pages, fixed without touching the look. Each test failed before its fix.
import { bech32m } from '@scure/base';
import { expect, test } from '@playwright/test';

test.beforeEach(async ({ context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
});

// ---- every page (items 1, 2, 26) ----

test('every page links the source at its current name, and the landing page does not describe a link form the site never hands out (items 1, 2)', async ({ page }) => {
  for (const path of ['/', '/s', '/c', '/k']) {
    await page.goto(path);
    await expect(page.locator('#testnet-banner a')).toHaveAttribute('href', 'https://github.com/ryansgao/ZecDrop');
  }
  await page.goto('/');
  await expect(page.locator('main')).toContainText('Got a ZecDrop link? Just open it.');
  await expect(page.locator('main')).not.toContainText('/c#');
});

test('the chosen mode border and the key bar use the darker accent (3:1 on the light background); the button fill keeps the amber (item 26)', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/s');
  await expect(page.locator('label.mode:has(#mode-bearer)')).toHaveCSS('border-top-color', 'rgb(171, 100, 0)');
  await expect(page.locator('#make')).toHaveCSS('background-color', 'rgb(201, 138, 0)');
  await page.goto('/c#v=2');
  const bar = await page.evaluate(() => {
    const s = document.createElement('span');
    s.className = 'keybar';
    const i = document.createElement('span');
    s.append(i);
    document.body.append(s);
    return getComputedStyle(i).backgroundColor;
  });
  expect(bar).toBe('rgb(171, 100, 0)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/s');
  await expect(page.locator('label.mode:has(#mode-bearer)')).toHaveCSS('border-top-color', 'rgb(242, 182, 50)');
});
