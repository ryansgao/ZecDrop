// The layout check of notes/design-z2/capture.mjs (layoutCheck), run on the screens it flagged and their neighbours, on a
// phone and a Mac: no horizontal overflow, nothing past the right edge, no text cut off by its box, no input value cut.
import { expect, test } from '@playwright/test';

const PHONE = { width: 390, height: 844 };
const MAC = { width: 1440, height: 900 };

/** Same rules as capture.mjs layoutCheck; returns the list of problems ([] when clean). */
async function layoutProblems(page) {
  return page.evaluate(() => {
    const W = document.documentElement.clientWidth;
    const name = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : '');
    const visible = (el) => {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const out = [];
    if (document.documentElement.scrollWidth > W + 1) out.push(`horizontal overflow: ${document.documentElement.scrollWidth}px in ${W}px`);
    for (const el of document.querySelectorAll('body *')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.right > W + 1 || r.left < -1) out.push(`past the right edge: ${name(el)}`);
      const cs = getComputedStyle(el);
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        if (el.scrollWidth > el.clientWidth + 1 && el.value) out.push(`input value cut off: ${name(el)}`);
        continue;
      }
      if (/hidden|clip/.test(cs.overflowX + cs.overflowY) && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) && el.textContent.trim())
        out.push(`clipped text: ${name(el)}`);
    }
    return out;
  });
}

async function made(page, sel) {
  await page.locator(`${sel}[data-ready="1"]:visible, #form-error:visible`).first().waitFor({ timeout: 30_000 });
  await expect(page.locator('#form-error')).toBeHidden();
}

for (const [size, viewport] of [['phone', PHONE], ['mac', MAC]]) {
  test(`layout check is clean on the send page, both modes, and on the landing page (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/');
    expect(await layoutProblems(page)).toEqual([]);
    await page.goto('/s');
    await expect(page.locator('#height')).not.toHaveValue('');
    expect(await layoutProblems(page)).toEqual([]);
    await page.locator('label.mode:has(#mode-x)').click();
    expect(await layoutProblems(page)).toEqual([]);
  });

  test(`layout check is clean on an X card's pay and share steps (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/s#to=1234&a=0.05');
    await expect(page.locator('#height')).not.toHaveValue('');
    await page.locator('#to-confirm').check();
    await page.locator('#make').click();
    await made(page, '#result');
    expect(await layoutProblems(page)).toEqual([]);
    await page.locator('#to-step-3').click();
    await expect(page.locator('main')).toHaveAttribute('data-step', '3');
    await expect(page.locator('#post-link-shown')).not.toHaveText('');
    expect(await layoutProblems(page)).toEqual([]);
  });
}

test('Mac: the short headlines the pages use sit on one line (design Z2 G2: "Nothing on / this card yet")', async ({ page }) => {
  await page.setViewportSize(MAC);
  await page.goto('/s');
  const heads = [
    'Nothing on this card yet', '0.05 testnet ZEC is yours', '0.0501 testnet ZEC is yours', 'Kept with your X account', 'Kept with @alice',
    "You've been sent ZEC", 'Send the link privately', 'Pay 0.0501 testnet ZEC', 'Send ZEC to anyone on X', 'Someone sent you ZEC',
    '@alice sent you ZEC', 'Wrong X account', 'Already claimed', 'Your card is open',
  ];
  const lines = await page.evaluate((heads) => {
    const h = document.querySelector('#form h1');
    return heads.map((t) => {
      h.textContent = t;
      return [t, Math.round(h.getBoundingClientRect().height / parseFloat(getComputedStyle(h).lineHeight))];
    });
  }, heads);
  expect(lines).toEqual(heads.map((t) => [t, 1]));
});

// A real X id is 18-19 digits on accounts made in recent years (up to 20 for a u64). Headlines never carry one (it is
// wider than the column at headline size); the 17 px sub-lines that do carry it keep it whole on one line (design Z2 G7).
for (const [label, size] of [['phone', PHONE], ['Mac', MAC]]) {
  test(`${label}: a long X id fits whole on a sub-line (design Z2 G7, real ids)`, async ({ page }) => {
    await page.setViewportSize(size);
    await page.goto('/s');
    const fit = await page.evaluate(() => {
      const sub = document.createElement('p');
      sub.className = 'sub';
      const name = document.createElement('span');
      name.style.whiteSpace = 'nowrap';
      name.textContent = 'X account #18446744073709551615';
      sub.append(name);
      document.querySelector('#form h1').after(sub);
      return { name: Math.ceil(name.getBoundingClientRect().width), column: sub.clientWidth };
    });
    expect(fit.name).toBeLessThanOrEqual(fit.column);
  });
}

// Every waiting line is one line in the waiting row, on a phone and a Mac (design Z2 G6, as zec2url's), the longest
// forms included (59 minutes so far / ago). Measured in the real row of an X card's pay step; the claim page's rows are
// the same .wait block in the same ticket.
for (const [label, size] of [['phone', PHONE], ['Mac', MAC]]) {
  test(`${label}: every waiting line fits one line of the waiting row (design Z2 G6)`, async ({ page }) => {
    await page.setViewportSize(size);
    await page.goto('/s#to=1234&a=0.05');
    await expect(page.locator('#height')).not.toHaveValue('');
    await page.locator('#to-confirm').check();
    await page.locator('#make').click();
    await made(page, '#result');
    await expect(page.locator('#fund-status')).toBeVisible();
    const lines = await page.evaluate(async () => {
      const u = await import('/js/util.js');
      const now = 1_765_000_000_000;
      const sum = (network) => ({ network, birthday: 4_700_000, tip: 4_700_010, balanceZats: 0, spendableZats: 0, pendingZats: 0,
        unsupportedOrchardZats: 0, spentZats: 0, spentBy: [], tipTime: now / 1000 - 30, minConfirmations: 10, blocksToWait: 0 });
      const card = { stated: '0.05', balanceZats: 0, spendableZats: 0, spentZats: 0, tip: 1000, birthday: 990, tipTime: now / 1000 - 30, minConfirmations: 10 };
      const texts = [
        u.fundingState(sum('testnet'), 5_010_000n, now).text,
        u.fundingState(sum('testnet'), 5_010_000n, now, { sinceMs: now - 59 * 60_000 }).text,
        u.fundingState(sum('mainnet'), 5_010_000n, now).text,
        u.cardChainState({ ...card, network: 'testnet' }, now).waitLine,
        u.cardChainState({ ...card, network: 'mainnet' }, now).waitLine,
        u.watchLineText({ kind: 'send', network: 't', sinceMs: Date.now() - 59 * 60_000 }),
      ];
      const p = document.querySelector('#fund-status');
      p.textContent = 'x';
      const lh = p.getBoundingClientRect().height; // one line
      const out = texts.map((t) => {
        p.textContent = t;
        return [t, Math.round(p.getBoundingClientRect().height / lh)];
      });
      return out;
    });
    expect(lines).toEqual(lines.map(([t]) => [t, 1]));
  });
}
