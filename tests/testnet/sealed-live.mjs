#!/usr/bin/env node
// Live check of the sealed (Post to @handle) flow on a deployed site, up to the X sign-in redirect.
//
//   node tests/testnet/sealed-live.mjs --base https://zecdrop.ships.sh [--to 1234] [--from 5678] [--pages web/dist]
//   (--pages: serve the pages from a local build, API still live: the release gate runs this on the new build)
//
// Makes a testnet card on /s from a bot-style link, checks it was sealed with the pinned NEAR testnet constants
// (no key-service call), opens the sealed link on /c, presses "Sign in with X" and checks the redirect the page makes:
// /api/attestor/oauth/start with network t, a 144-byte CKD app key and the card's salts. Prints one JSON line per check
// and the attestor's answer to that redirect (302 to x.com once the site's X app is configured; 501 before). Fails on
// any CSP violation, page error or request that leaves the site's origin (x.com is allowed only as the redirect target).
// Ends with {"result":{sealed,address}}: fund the address (face value + 0.0001 fee reserve) to make it a real drop.
// Moves no money. Needs web/node_modules (npm install in web/) and Chromium (CHROMIUM_PATH, default /usr/bin/chromium).
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { servePages } from './serve-pages.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../../web/package.json'));
const { chromium } = require('@playwright/test');

const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
};
const base = arg('--base');
const to = arg('--to', '1234');
const from = arg('--from', '5678'); // --from '' : no reclaim copy
// --resolve <ip>: send the site's hostname to this address (a machine whose DNS still caches a fresh name as missing).
const resolveIp = arg('--resolve');
const pagesDir = arg('--pages');
let failed = false;
const report = (step, ok, detail = {}) => {
  if (!ok) failed = true;
  console.log(JSON.stringify({ step, ok, detail }));
};

async function main() {
  if (!base) throw new Error('--base is required');
  const origin = new URL(base).origin;
  const args = resolveIp ? [`--host-resolver-rules=MAP ${new URL(base).hostname} ${resolveIp}`] : [];
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args });
  const problems = [];
  try {
    const context = await browser.newContext();
    if (pagesDir) await servePages(context, origin, path.resolve(pagesDir));
    const api = [];
    let startUrl = null;
    context.on('request', (r) => {
      const u = r.url();
      if (u.startsWith(origin + '/api/')) api.push(new URL(u).pathname);
      if (u.startsWith(origin + '/api/attestor/oauth/start')) startUrl = u;
      else if (!u.startsWith(origin + '/') && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('https://x.com/'))
        problems.push(`off-origin request: ${u}`);
    });
    const page = await context.newPage();
    page.on('console', (m) => /Content Security Policy|Refused to/i.test(m.text()) && problems.push(`console: ${m.text()}`));
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));

    await page.goto(`${base}/s#to=${to}&a=${arg('--amount', '0.01')}${from ? `&from=${from}` : ''}`);
    // The page first fills a clock estimate, then the live tip from the light-wallet server; wait for the tip.
    await page.waitForFunction(() => /From the latest block/.test(document.getElementById('height-note')?.textContent || ''), null, { timeout: 20_000 })
      .catch(() => {});
    if (await page.locator('#to-confirm-row').isVisible()) await page.locator('#to-confirm').check(); // G2: a link's recipient needs the tick
    if (from) await page.locator('#from-confirm').check();
    await page.locator('#make').click();
    // The result, not the long-link box: that box stays closed when no short link was made (the long link is then the one to post).
    // Or the page's own error (a failed or too-slow make, web/js/send.js MAKE_WAIT_MS 45 s): reported in its words, not as a bare timeout.
    await page.locator('#result:visible, #form-error:visible').first().waitFor({ timeout: 60_000 });
    if (await page.locator('#form-error').isVisible()) throw new Error(`send page: ${(await page.locator('#form-error').textContent()).trim()}`);
    const sealed = await page.locator('#sealed').inputValue();
    const sealedTo = (await page.locator('#sealed-to').textContent().catch(() => '')).trim();
    const address = (await page.locator('#address').textContent().catch(() => '')).trim();
    report('send page seals a testnet card offline with the pinned NEAR constants (no key-service call)',
      new RegExp(`^https://[^/]+/c#v=2&n=t&h=\\d+&r=[A-Za-z0-9_-]{247}${from ? '&s=[A-Za-z0-9_-]{247}' : ''}`).test(sealed) && !api.some((p) => p.startsWith('/api/keyservice')),
      { sealedTo, linkLength: sealed.length, birthday: Number(sealed.split('&h=')[1]?.split('&')[0]), api: [...new Set(api)] });

    const claim = await context.newPage();
    claim.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    await claim.goto(`${base}/c#${sealed.split('#')[1]}`);
    await claim.locator('#signin-btn').waitFor({ state: 'visible', timeout: 30_000 });
    report('claim page parses the sealed link and offers Sign in with X', true);

    const nav = claim.waitForRequest((r) => r.url().startsWith(origin + '/api/attestor/oauth/start'), { timeout: 30_000 });
    const resp = claim.waitForResponse((r) => r.url().startsWith(origin + '/api/attestor/oauth/start'), { timeout: 30_000 });
    await claim.locator('#signin-btn').click();
    await nav;
    const answer = await resp;
    const q = new URL(startUrl).searchParams;
    const salts = (q.get('salts') || '').split(',');
    report('Sign in with X goes to the attestor with network t, a 144-byte CKD app key and both envelopes\' salts',
      q.get('network') === 't' && /^[0-9a-f]{288}$/.test(q.get('app_pk') || '') && salts.length === (from ? 2 : 1) && salts.every((s) => /^[0-9a-f]{32}$/.test(s)) &&
        q.get('return_to') === `${origin}/c`,
      { network: q.get('network'), appPkHex: (q.get('app_pk') || '').length, salts: salts.length, returnTo: q.get('return_to') });
    const status = answer.status();
    const location = answer.headers().location || null;
    report('attestor answers the sign-in start', status === 302 ? /^https:\/\/x\.com\/i\/oauth2\/authorize\?/.test(location) : status === 501,
      { status, location: location && location.split('?')[0], note: status === 501 ? 'no X app configured on the server yet' : undefined });
    if (status === 302) {
      // The cookie path through the edge Worker and the box's proxy: the sign-in state cookie must arrive with its
      // __Host- prefix intact (Secure, Path=/, no Domain), HttpOnly. The returning-visitor session cookie is set the
      // same way by the callback, so this is the live check that such a cookie can reach the browser at all.
      const jar = await context.cookies(origin);
      const st = jar.find((c) => c.name === '__Host-zcard_oauth_state');
      report('sign-in state cookie reaches the browser through the edge with its __Host- prefix (Secure, HttpOnly, Path=/, host-only)',
        !!st && st.secure && st.httpOnly && st.path === '/' && !st.domain.startsWith('.') && st.sameSite === 'Lax',
        { names: jar.map((c) => c.name), cookie: st && { secure: st.secure, httpOnly: st.httpOnly, path: st.path, domain: st.domain, sameSite: st.sameSite } });
    }
    report('no CSP violation, page error or off-origin request', problems.length === 0, { problems });
    // The sealed link and its card address, so a caller can fund the card and hand the link to the real recipient.
    console.log(JSON.stringify({ result: { sealed, address } }));
  } finally {
    await browser.close();
  }
}

main().then(() => process.exit(failed ? 1 : 0), (e) => {
  report('sealed flow', false, { error: String(e?.message ?? e) });
  process.exit(1);
});
