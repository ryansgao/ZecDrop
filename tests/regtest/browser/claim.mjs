#!/usr/bin/env node
// Headless Chromium drives the claim page's in-browser claim against the regtest chain (run.sh step 7).
//
//   node tests/regtest/browser/claim.mjs --base http://127.0.0.1:<port> --action pass             < card link
//   node tests/regtest/browser/claim.mjs --base http://127.0.0.1:<port> --action send --to <UA>   < card link
//
// Opens <base>/c#<card fragment> (a plain bearer card link) and presses "Pass it on" (the new card's link must be on
// screen, and copied, before the money moves; then "Move the money into the new card") or "Send to my Zcash address" (pastes --to). Then waits for the transaction id and
// for confirmations as blocks are mined (this script mines them through the regtest harness: one block, then nine
// more). Fails on any CSP violation, page error or request that leaves the page's origin. Prints one JSON line per
// check ({"step","ok","detail"}) and a final {"result": {oldLink, newLink, txid}}.
// With --live (a public chain, e.g. testnet through zecdrop.ships.sh) nothing is mined: the script waits for real blocks
// (25 s each) up to --confirm-timeout-ms (default 15 min).
// With --expect-error <text> the flow must instead stop with a page error containing <text> (e.g. a card that was
// already claimed), and nothing is broadcast.
// Needs web/node_modules (npm install in web/) and Chromium (CHROMIUM_PATH, default /usr/bin/chromium).
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../../../web/package.json'));
const { chromium } = require('@playwright/test');

const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
};
const base = arg('--base');
const action = arg('--action', 'pass');
const to = arg('--to');
const expectError = arg('--expect-error');
const proveTimeout = Number(arg('--prove-timeout-ms', 600_000));
const live = process.argv.includes('--live');
// --resolve <ip>: send the site's hostname to this address (a machine whose DNS still caches a fresh name as missing).
const resolveIp = arg('--resolve');
const confirmTimeout = Number(arg('--confirm-timeout-ms', live ? 900_000 : 60_000));
const report = (step, ok, detail = {}) => console.log(JSON.stringify({ step, ok, detail }));

function mine(n) {
  const r = spawnSync(path.join(here, '..', 'dock.sh'), ['/target/release/zcard-regtest', 'mine', '--blocks', String(n)], {
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`mine ${n}: ${r.stdout}${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').pop()).tip;
}

async function stdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main() {
  if (!base) throw new Error('--base is required');
  const oldLink = await stdin();
  const fragment = oldLink.split('#')[1];
  if (!oldLink.startsWith('https://gift.zodl.com/#') || !fragment) throw new Error('expected a gift.zodl.com card link on stdin');
  const origin = new URL(base).origin;

  const args = resolveIp ? [`--host-resolver-rules=MAP ${new URL(base).hostname} ${resolveIp}`] : [];
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args });
  const problems = [];
  try {
    let t0 = Date.now(); // reset at the page's navigation, below
    const context = await browser.newContext();
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const page = await context.newPage();
    page.on('console', (m) => {
      if (/Content Security Policy|Refused to/i.test(m.text())) problems.push(`console: ${m.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    const offOrigin = (u) => !u.startsWith(origin + '/') && !u.startsWith('data:') && !u.startsWith('blob:');
    page.on('request', (r) => offOrigin(r.url()) && problems.push(`off-origin request: ${r.url()}`));
    // Requests made by the Web Worker (the gRPC-web calls) are seen at the context level.
    context.on('request', (r) => offOrigin(r.url()) && problems.push(`off-origin request: ${r.url()}`));
    let grpcWeb = 0;
    let sends = 0;
    context.on('request', (r) => r.url().includes('/api/lightwalletd/cash.z.wallet.sdk.rpc.CompactTxStreamer/') && grpcWeb++);
    // Each light-wallet call with its timing and answer, for the report of a failed amount read (which call failed or
    // went silent, and how: HTTP status, a trailers-only grpc-status, or the browser's network error).
    const calls = new Map();
    context.on('request', (r) => {
      if (r.url().includes('/api/lightwalletd/')) calls.set(r, { call: r.url().split('/').pop(), startMs: Date.now() - t0 });
    });
    context.on('response', async (res) => {
      const c = calls.get(res.request());
      if (!c) return;
      c.headersMs = Date.now() - t0;
      c.http = res.status();
      c.grpcStatus = (await res.allHeaders().catch(() => ({})))['grpc-status'] ?? null;
    });
    context.on('requestfinished', (r) => { const c = calls.get(r); if (c) c.endMs = Date.now() - t0; });
    context.on('requestfailed', (r) => {
      const c = calls.get(r);
      if (c) Object.assign(c, { endMs: Date.now() - t0, error: r.failure()?.errorText ?? 'failed' });
    });
    context.on('request', (r) => r.url().endsWith('/SendTransaction') && sends++);

    t0 = Date.now();
    await page.goto(`${base}/c#${fragment}`);
    await page.locator('#opened[data-ready="1"]').waitFor({ timeout: 30_000 });
    const hereOn = (await page.locator('#here').isVisible()) && !(await page.locator('#here-off').isVisible());
    report('claim page opens the bearer link with no sign-in and offers claiming here', hereOn, {
      openedAs: (await page.locator('#opened-as').textContent()).trim(),
      hereOff: hereOn ? null : (await page.locator('#here-off').textContent()).trim(),
    });
    if (!hereOn) throw new Error('claiming in the browser is off on this page');
    // The amount comes from the chain, not from the link (FORMAT rev 3): the page scans right after opening. The row's
    // data-state (util.js cardChainState: 'checking' while it reads, then ready / pending / partial / unfunded / behind /
    // claimed, or 'failed' when the read ended without an amount) is what this waits on, not its wording, which changes
    // with design rounds.
    const amountRow = page.locator('#opened-amount');
    await page.locator('#opened-amount[data-state]:not([data-state="checking"])').waitFor({ timeout: 180_000 }).catch(() => {});
    const amountText = (await amountRow.textContent()).trim();
    const amountState = await amountRow.getAttribute('data-state');
    // (an already-claimed card is 'claimed': still read from the chain)
    report('claim page shows the card\'s on-chain balance as its amount right after opening',
      ['ready', 'claimed'].includes(amountState) && (await amountRow.getAttribute('data-zats')) !== null,
      { amountState, amountText, zats: await amountRow.getAttribute('data-zats'), warn: (await page.locator('#amount-warn').textContent()).trim() || null,
        scanMs: Date.now() - t0, ...(['ready', 'claimed'].includes(amountState) ? {} : { calls: [...calls.values()] }) });

    let newLink = null;
    if (expectError && !(await page.locator('#here-actions').isVisible())) {
      // An already-claimed card offers no claim buttons: the amount row's state 'claimed' (and the warning under it) is
      // the refusal. --expect-error only names the case here; the page's wording is reported, not matched.
      const text = `${(await amountRow.textContent()).trim()} ${(await page.locator('#amount-warn').textContent()).trim()}`;
      report(`claim page refuses: "${expectError}" (amount row 'claimed', no claim buttons)`,
        amountState === 'claimed' && !(await page.locator('#copy-gift').isVisible()), { amountState, pageText: text });
      report('no CSP violation, page error or off-origin request during the flow', problems.length === 0, { problems });
      console.log(JSON.stringify({ result: { oldLink, newLink: null, txid: null } }));
      return;
    }
    if (expectError) {
      await page.locator(action === 'pass' ? '#pass-start' : '#send-start').click();
      if (action === 'send') {
        await page.locator('#send-to').fill(to || '');
        await page.locator('#send-go').click();
      }
      await page.locator('#here-error:visible, #tx[data-txid]:visible').first().waitFor({ timeout: 120_000 });
      const text = (await page.locator('#here-error').isVisible()) ? (await page.locator('#here-error').textContent()).trim() : null;
      report(`claim page refuses: "${expectError}"`, !!text && text.includes(expectError) && !(await page.locator('#tx').isVisible()) &&
        !(await page.locator('#new-card').isVisible()), { pageError: text });
      report('no CSP violation, page error or off-origin request during the flow', problems.length === 0, { problems });
      console.log(JSON.stringify({ result: { oldLink, newLink: null, txid: null } }));
      return;
    }
    if (action === 'pass') {
      await page.locator('#pass-start').click();
      const first = page.locator('#new-card[data-link]:visible, #here-error:visible').first();
      await first.waitFor({ timeout: 120_000 });
      if (await page.locator('#here-error').isVisible()) throw new Error(`page error: ${(await page.locator('#here-error').textContent()).trim()}`);
      newLink = await page.locator('#new-card').getAttribute('data-link');
      const shown = await page.locator('#new-link').inputValue();
      const hereLink = (await page.locator('#new-here-link').textContent()).trim();
      const proving = await page.locator('#tx').isVisible();
      report(`new card link is on screen before the money moves (gift.zodl.com, ${live ? 'testnet' : 'regtest'} key)`,
        !proving && newLink === shown && (live ? /^https:\/\/gift\.zodl\.com\/#v=1&key=zgifttest1[a-z0-9]+&height=[0-9]+&amount=[0-9.]+$/ : /^https:\/\/gift\.zodl\.com\/#v=1&key=zgiftregtest1[a-z0-9]+&height=[0-9]+&amount=[0-9.]+$/).test(newLink) &&
          hereLink === `${origin}/c#${newLink.split('#')[1]}` && newLink !== oldLink,
        { newLinkAmount: new URL(newLink.replace('#', '?')).searchParams.get('amount'), balance: (await page.locator('#here-balance').textContent()).trim() });
      // The money moves only after the new link is saved: nothing is proved or sent until Copy succeeds. On testnet and
      // regtest the new card's Copy is #copy-new-here (this site's /c# link: no Zodl build opens a testnet card, design
      // D4); the gift.zodl.com form's #copy-new is folded away in Details.
      await page.waitForTimeout(2_000);
      const gated = (await page.locator('#pass-start').isDisabled()) && !(await page.locator('#tx').isVisible()) && sends === 0;
      const zodlCopyHidden = !(await page.locator('#copy-new').isVisible());
      await page.locator('#copy-new-here').click();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      report('no money moves until the new card link is copied; Copy (this site\'s link, the Zodl form hidden) then enables the move',
        gated && zodlCopyHidden && copied === hereLink && (await page.locator('#new-saved').isChecked()) &&
        (await page.locator('#pass-start').isEnabled()), { sendTransactionBeforeCopy: sends, zodlCopyHidden, copiedIsHereLink: copied === hereLink });
      await page.locator('#pass-start').click();
    } else if (action === 'send') {
      if (!to) throw new Error('--to is required for --action send');
      await page.locator('#send-start').click();
      await page.locator('#send-to').fill(to);
      await page.locator('#send-go').click();
    } else {
      throw new Error(`unknown --action ${action}`);
    }

    const done = page.locator('#tx[data-txid]:visible, #here-error:visible').first();
    await done.waitFor({ timeout: proveTimeout });
    if (await page.locator('#here-error').isVisible()) throw new Error(`page error: ${(await page.locator('#here-error').textContent()).trim()}`);
    const txid = await page.locator('#tx').getAttribute('data-txid');
    const states = await page.locator('#steps li').evaluateAll((ls) => ls.map((l) => `${l.id}=${l.dataset.state || ''}`));
    report(`${action === 'pass' ? 'pass it on' : 'send to my Zcash address'}: scanned, proved and broadcast in the browser (Web Worker, WASM)`,
      /^[0-9a-f]{64}$/.test(txid) && states.slice(0, 3).every((s) => s.endsWith('=done')),
      { txid, steps: states, seconds: Math.round((Date.now() - t0) / 1000), wasmMemoryMb: Number(await page.locator('#tx').getAttribute('data-wasm-mb')),
        grpcWebRequests: grpcWeb, line: (await page.locator('#tx-line').textContent()).trim() });

    const tip1 = live ? null : mine(1);
    await page.locator('#confirmations:not([data-n="0"])[data-n]').waitFor({ timeout: confirmTimeout });
    report('page shows the first confirmation after one block is mined', true, {
      tip: tip1, text: (await page.locator('#confirmations').textContent()).trim(),
    });
    const tip10 = live ? null : mine(9);
    // The steps list is hidden in the current design (its states still drive the page): wait on the attribute only.
    await page.locator('#step-confirm[data-state="done"]').waitFor({ state: 'attached', timeout: confirmTimeout });
    const n10 = Number(await page.locator('#tx').getAttribute('data-n'));
    report('page shows 10 confirmations and says it is done', n10 >= 10, {
      tip: tip10, n: n10, title: (await page.locator('#tx-title').textContent()).trim(), text: (await page.locator('#confirmations').textContent()).trim(),
    });

    report('no CSP violation, page error or off-origin request during the flow', problems.length === 0, { problems });
    console.log(JSON.stringify({ result: { oldLink, newLink, txid } }));
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  report(`browser claim flow (${action})`, false, { error: String(e?.message ?? e) });
  process.exit(1);
});
