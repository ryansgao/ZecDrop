#!/usr/bin/env node
// Live check of OPENING a sealed (Post to @handle) card on a deployed site, through the real key network: the claim
// page's sign-in return path -> /api/near/claim -> relayer -> NEAR testnet gate -> MPC CKD -> unmask -> card -> scan.
// The one step it replaces is X itself: instead of a real X sign-in, the operator's attestor signs the attestation
// (services/attestor/bin/operator-attest.mjs, testnet only, run where the attestor key lives). X sign-in on its own was
// proven live on 2026-12-04; this proves everything after it, and times each leg (BACKLOG C1).
//
//   node tests/testnet/sealed-open-live.mjs --base https://zecdrop.ships.sh \
//     --attest-cmd '<shell command that prints operator-attest JSON; {req} = its base64url argument>' \
//     [--fund-cmd '<shell command that pays {zats} zatoshis to {address}>'] [--to 18446744073709551000] [--amount 0.01]
//     [--wait-min 20] [--card <sealed link>]   (--card: reuse a card made and funded earlier; no new card, no funding)
//     [--skip-edited]   (with --card: no edited-link check, so a timing run spends one key release, not two)
//     [--pages <web/dist of a local build>]   (serve the pages from that build, API still live: compare two builds on
//                                             the same card without deploying either)
//
// Checks (one JSON line each): the send page seals a v=2 card to the made-up id; the link with its amount edited is
// refused only after the key release ("the link was changed"); the unedited link opens; the Amount row then shows the
// card's balance read from the chain (with --fund-cmd, waits until the funding is mined and the balance equals what was
// paid). Ends with {"timings": …} and {"result": {sealed, address}}: sweep the card afterwards. Needs web/node_modules
// and Chromium (CHROMIUM_PATH, default /usr/bin/chromium). Use made-up ids only, never a real person's account.
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../../web/package.json'));
const { chromium } = require('@playwright/test');

const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
};
const base = arg('--base');
const to = arg('--to', '18446744073709551000');
const amount = arg('--amount', '0.01');
const attestCmd = arg('--attest-cmd');
const fundCmd = arg('--fund-cmd');
const waitMin = Number(arg('--wait-min', '20'));
const reuse = arg('--card');
const skipEdited = process.argv.includes('--skip-edited');
const pagesDir = arg('--pages');
let failed = false;
const report = (step, ok, detail = {}) => {
  if (!ok) failed = true;
  console.log(JSON.stringify({ step, ok, detail }));
};
const sh = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 10 * 60_000 });
const zatsOf = (zec) => {
  const [w, f = ''] = zec.split('.');
  return BigInt(w) * 100_000_000n + BigInt((f + '00000000').slice(0, 8));
};

/** Operator attestations for `xId` over the link's envelope salts and a fresh app key made in the page; stashes the
 *  key in this tab the way the sign-in button does, and returns the fragment the attestor's callback would return. */
async function signInReturn(page, frag) {
  const req = await page.evaluate(async (frag) => {
    const seal = await import('/lib/seal.browser.js');
    const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    const link = seal.parseSealedLink(`#${frag}`);
    const app = seal.ckdAppKey();
    sessionStorage.setItem('zcard-claim-pending', JSON.stringify({ frag, kind: 'ckd', a: app.aHex, pk: app.appPkHex }));
    return { network: link.network, app_pk: app.appPkHex, salts: [link.recipient, link.sender].filter(Boolean).map((e) => hex(seal.envelopeSalt(e))) };
  }, frag);
  const b64 = Buffer.from(JSON.stringify({ x_id: to, ...req })).toString('base64url');
  const t0 = Date.now();
  const out = JSON.parse(sh(attestCmd.replaceAll('{req}', b64)).trim().split('\n').pop());
  const params = new URLSearchParams({ x_id: out.x_id, expiry: String(out.expiry) });
  out.attestations.forEach((a, i) => params.set(`i${i}`, a.identity) || params.set(`a${i}`, a.attestation));
  return { ret: params.toString(), attestMs: Date.now() - t0 };
}

/** Serves every non-/api request of `origin` from a local `web/dist` (its _redirects and _headers applied), so the
 *  pages of that build run against the live API under the live origin. */
async function servePages(context, origin, dir) {
  const routes = Object.fromEntries(readFileSync(path.join(dir, '_redirects'), 'utf8').trim().split('\n').map((l) => l.split(/\s+/)));
  const headers = {}; // the `/*` block of _headers (the CSP and the rest every page gets)
  let all = false;
  for (const l of readFileSync(path.join(dir, '_headers'), 'utf8').split('\n')) {
    if (!l.startsWith(' ')) all = l === '/*';
    else if (all) headers[l.trim().split(': ')[0]] = l.trim().split(': ').slice(1).join(': ');
  }
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png' };
  // /api/* and the short links /d/* are the live site's (the Worker forwards /d to the attestor); only pages come from `dir`.
  await context.route((u) => u.origin === origin && !u.pathname.startsWith('/api/') && !u.pathname.startsWith('/d/'), (route) => {
    const u = new URL(route.request().url());
    let p = routes[u.pathname] ?? u.pathname;
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(dir, path.normalize(p));
    if (!file.startsWith(dir) || !existsSync(file) || !statSync(file).isFile()) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, headers: { ...headers, 'Content-Type': types[path.extname(file)] || 'application/octet-stream' }, body: readFileSync(file) });
  });
}

/** Opens `sealed` on /c through the sign-in return path; resolves with what happened and how long each leg took. */
async function openCard(context, origin, sealed, problems) {
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => /Content Security Policy|Refused to/i.test(m.text()) && problems.push(`console: ${m.text()}`));
  const frag = sealed.split('#')[1];
  await page.goto(`${origin}/s`); // any page of the site (not /c: a hash-only change would not reload it)
  const { ret, attestMs } = await signInReturn(page, frag);
  const legs = { attestMs };
  const relayer = page.waitForResponse((r) => r.url() === `${origin}/api/near/claim`, { timeout: 120_000 });
  let tEngine = null; // when the claim engine's WASM was asked for: during the key release, or only after the card opened
  page.on('request', (r) => r.url() === `${origin}/lib/engine/zcard_engine_bg.wasm` && (tEngine ??= Date.now()));
  const tNav = Date.now();
  await page.goto(`${origin}/c#${ret}`);
  const tLoaded = Date.now();
  const resp = await relayer;
  const tRelayer = Date.now();
  legs.pageLoadMs = tLoaded - tNav;
  const timing = resp.request().timing();
  legs.relayerMs = Math.round(timing.responseEnd > 0 ? timing.responseEnd - timing.requestStart : tRelayer - tLoaded);
  legs.relayerStatus = resp.status();
  await page.locator('#opened[data-ready="1"], #claim-error:visible').first().waitFor({ timeout: 120_000 });
  const tOpenedOrRefused = Date.now();
  legs.afterRelayerToOpenedMs = tOpenedOrRefused - tRelayer;
  legs.signInReturnToOpenedMs = tOpenedOrRefused - tNav;
  const opened = await page.locator('#opened').isVisible();
  const error = opened ? null : (await page.locator('#claim-error').textContent()).trim();
  let amountText = null;
  let zats = null;
  if (opened) {
    await page.waitForFunction(() => document.getElementById('amount-note')?.dataset.zats !== undefined ||
      /could not read/.test(document.getElementById('amount-note')?.textContent || ''), null, { timeout: 300_000 });
    legs.openedToAmountMs = Date.now() - tOpenedOrRefused;
    legs.engineWasmAfterOpenedMs = tEngine === null ? null : tEngine - tOpenedOrRefused; // < 0: loaded during the key release
    // The scan runs from the card's birthday to the tip, so a reused card (the smoke card) scans more blocks every day:
    // compare openedToAmountMs only between runs with similar blocksScanned (BACKLOG F9).
    const tip = await page.evaluate(async () => {
      const { latestBlockHeight } = await import('/js/util.js');
      const r = await fetch('/api/lightwalletd/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLatestBlock', {
        method: 'POST', headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' }, body: new Uint8Array(5), cache: 'no-store',
      });
      return r.ok ? latestBlockHeight(new Uint8Array(await r.arrayBuffer())) : null;
    }).catch(() => null);
    const birthday = Number(new URLSearchParams(frag).get('h'));
    legs.blocksScanned = tip && birthday ? tip - birthday + 1 : null;
    legs.signInReturnToAmountMs = Date.now() - tNav;
    amountText = (await page.locator('#amount-note').textContent()).trim();
    zats = await page.locator('#amount-note').getAttribute('data-zats');
  }
  await page.close();
  return { opened, error, amountText, zats: zats === null ? null : BigInt(zats), legs };
}

async function main() {
  if (!base || !attestCmd) throw new Error('--base and --attest-cmd are required');
  const origin = new URL(base).origin;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true });
  const problems = [];
  const timings = {};
  try {
    const context = await browser.newContext();
    if (pagesDir) await servePages(context, origin, path.resolve(pagesDir));
    context.on('request', (r) => {
      const u = r.url();
      if (!u.startsWith(origin + '/') && !u.startsWith('data:') && !u.startsWith('blob:')) problems.push(`off-origin request: ${u}`);
    });
    let sealed = reuse;
    let address = null;
    if (!sealed) {
      const page = await context.newPage();
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      await page.goto(`${origin}/s#to=${to}&a=${amount}`);
      await page.waitForFunction(() => /From the latest block/.test(document.getElementById('height-note')?.textContent || ''), null, { timeout: 20_000 }).catch(() => {});
      if (await page.locator('#to-confirm-row').isVisible()) await page.locator('#to-confirm').check(); // G2: a link's recipient needs the tick
      await page.locator('#make').click();
      // The result, not the long-link box: that box stays closed when no short link was made (the long link is then the one to post).
      await page.locator('#result').waitFor({ state: 'visible', timeout: 60_000 });
      sealed = await page.locator('#sealed').inputValue();
      address = (await page.locator('#address').textContent()).trim();
      await page.close();
      report('send page seals a v=2 testnet card to the made-up id (no reclaim copy)', /\/c#v=2&n=t&h=\d+&r=[A-Za-z0-9_-]{247}&a=/.test(sealed) && !/&s=/.test(sealed),
        { linkLength: sealed.length, address });
      if (fundCmd) {
        const zats = zatsOf(amount) + 10_000n; // face value + the fee reserve (ZIP 324)
        const out = sh(fundCmd.replaceAll('{address}', address).replaceAll('{zats}', String(zats)));
        const txid = (out.match(/\b[0-9a-f]{64}\b/g) || []).pop() || null;
        report('card funded from the testnet funder', !!txid, { zats: String(zats), txid });
      }
    }
    console.log(JSON.stringify({ result: { sealed, address } }));

    if (skipEdited && !reuse) throw new Error('--skip-edited needs --card');
    const edited = sealed.includes(`&a=${amount}`) ? sealed.replace(`&a=${amount}`, '&a=10000000') : `${sealed}&a=10000000`;
    if (!skipEdited) {
      const bad = await openCard(context, origin, edited, problems);
      timings.edited = bad.legs;
      report('link with its amount edited (&a=10000000) is refused after the key release', !bad.opened && /link was changed/.test(bad.error || '') && bad.legs.relayerStatus === 200,
        { error: bad.error, relayerStatus: bad.legs.relayerStatus });
    }

    const want = fundCmd && !reuse ? zatsOf(amount) + 10_000n : null;
    const deadline = Date.now() + waitMin * 60_000;
    let good;
    for (let round = 1; ; round++) {
      good = await openCard(context, origin, sealed, problems);
      timings[`open${round}`] = good.legs;
      if (!good.opened || want === null || good.zats === want || Date.now() > deadline) break;
      console.log(JSON.stringify({ step: 'waiting for the funding to be mined', detail: { round, amount: good.amountText } }));
      await new Promise((r) => setTimeout(r, 60_000));
    }
    report('unedited link opens through the NEAR key network', good.opened, { error: good.error });
    report('Amount row shows the balance read from the chain', good.opened && good.zats !== null && (want === null || good.zats === want),
      { amount: good.amountText, zats: good.zats === null ? null : String(good.zats), expectedZats: want === null ? null : String(want) });
    report('no CSP violation, page error or off-origin request', problems.length === 0, { problems });
    console.log(JSON.stringify({ timings }));
  } finally {
    await browser.close();
  }
}

main().then(() => process.exit(failed ? 1 : 0), (e) => {
  report('sealed open flow', false, { error: String(e?.message ?? e) });
  process.exit(1);
});
