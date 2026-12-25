#!/usr/bin/env node
// Daily live smoke of a deployed testnet site (BACKLOG G1). Runs the two live scripts next to this one and sums them up:
//
//   node tests/testnet/smoke.mjs --base https://zecdrop.ships.sh --card-file <file with the smoke card's sealed link> \
//     --attest-cmd '<command that prints an operator attestation for {req}>' [--log <file>]
//
//   1. sealed-live.mjs       /s seals a card offline; /c's Sign in with X reaches the attestor, which answers 302 to x.com
//                            and sets its __Host- state cookie through the edge. Moves no money (the card is never funded).
//   2. sealed-open-live.mjs  opens the SMOKE CARD through the real NEAR key network with an operator attestation (see
//                            services/attestor/README.md, "Operator attestations"): an edited copy must be refused after
//                            the key release, the real link must open, the Amount row must read the card's balance.
//
//   3. the live tip         the site's light-wallet server's latest block must sit under the send page's clock ceiling
//                            (web/js/util.js tipBirthday), else every new card falls back to the clock estimate.
//
//   4. x-app-oauth.mjs      a NOTICE, not a check of our site (BACKLOG B4): reads x.com's apple-app-site-association and
//                            says when a production X iOS app claims /i/oauth2/authorize (Sign in with X from a browser
//                            then opens the X app). A failed fetch is no failure: it is logged as "unchecked", and only a
//                            week of unchecked runs in a row becomes a notice.
//
//   5. open-time.mjs        a NOTICE (BACKLOG C4): the wait for the amount after opening passed its limit. "ok" never
//                            says the open was quick; the run's timings and `slowOpen` do.
//
// Money: this funds nothing and sweeps nothing. The smoke card is one card, funded once (0.0101 TAZ), reopened every run;
// opening only reads its balance. Each run costs two NEAR testnet claims (gas, paid by the relayer account). Do not sweep
// the smoke card; if it ever is, the Amount check fails loudly ("still holds").
// Why daily and not only after a deploy: the parts that break without a deploy of ours are outside this repo (NEAR
// testnet and its MPC signer, the public light-wallet server, X's OAuth, the API host); a pages deploy runs this run's
// two scripts on its own cards before and after it (deploy/README.md "Updating"), never on this card.
//
// Exit 0: every check passed. Exit 3: a check failed. Exit 1: this script crashed. Notices never change the exit code.
// Last stdout line: {"ok", "failed": [...], "notices": [{"id", "text"}...], "xapp": "claimed|clear|unchecked", "secs"}.
// A notice's id is its kind (x-app-oauth.mjs: xapp-claimed, xapp-blind; open-time.mjs: slow-open) and stays the same from run to run.
// --log appends one JSON line per run. --x-aasa-url overrides x.com's file (tests only).
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openTimeNotice } from './open-time.mjs';
import { AASA_URL, checkXAppOAuth, xAppNotices } from './x-app-oauth.mjs';
import { latestBlockHeight, tipBirthday } from '../../web/js/util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
};
const base = arg('--base');
const cardFile = arg('--card-file');
const attestCmd = arg('--attest-cmd');
const logFile = arg('--log');
const WANT_ZATS = arg('--want-zats', '1010000'); // the smoke card's balance: 0.01 ZEC face value + 0.0001 fee reserve
if (!base || !cardFile || !attestCmd) {
  console.error('usage: smoke.mjs --base <url> --card-file <file> --attest-cmd <cmd with {req}> [--log <file>]');
  process.exit(1);
}

function run(script, args, timeoutMs) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(here, script), ...args], { encoding: 'utf8', timeout: timeoutMs });
  const steps = [];
  for (const line of (r.stdout || '').split('\n')) {
    try {
      const j = JSON.parse(line);
      if (j && typeof j === 'object') steps.push(j);
    } catch {}
  }
  const code = r.error?.code === 'ETIMEDOUT' ? 124 : r.status ?? 1;
  return { code, secs: Math.round((Date.now() - t0) / 100) / 10, steps };
}

const rec = { ts: new Date().toISOString(), base };
rec.signin = run('sealed-live.mjs', ['--base', base, '--from', ''], 180_000);
if (!existsSync(cardFile)) {
  rec.open = { code: 2, steps: [{ step: 'smoke card', ok: false, detail: `${cardFile} missing` }] };
} else {
  const card = readFileSync(cardFile, 'utf8').trim();
  rec.open = run('sealed-open-live.mjs', ['--base', base, '--card', card, '--attest-cmd', attestCmd], 600_000);
  const amount = rec.open.steps.find((s) => String(s.step || '').startsWith('Amount row'));
  const zats = amount?.detail?.zats;
  if (zats != null && zats !== WANT_ZATS) {
    rec.open.steps.push({ step: 'smoke card still holds its 0.0101 TAZ', ok: false, detail: `chain says ${zats} zats` });
  }
}
// The send page takes the live tip as a new card's birthday only under its clock ceiling (util.js TIP_CEILINGS); a
// tip above it makes every new card fall back to the clock estimate (days early, minutes-long scans). Catch the drift.
rec.tip = { steps: [] };
try {
  const r = await fetch(`${base}/api/lightwalletd/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLatestBlock`, {
    method: 'POST', headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' }, body: new Uint8Array(5),
    signal: AbortSignal.timeout(20_000),
  });
  const tip = r.ok ? latestBlockHeight(new Uint8Array(await r.arrayBuffer())) : null;
  if (tip === null) rec.tip.steps.push({ step: "live tip read from the site's light-wallet proxy", ok: false, detail: { http: r.status } });
  else {
    // A tip above the ceiling means testnet ran faster than the ceiling allows: the step name says the repair.
    const ok = tipBirthday('t', tip, Date.now()) !== null;
    rec.tip.steps.push({ step: `live tip under the send page ceiling${ok ? '' : ` (re-anchor TIP_CEILINGS.t in web/js/util.js at ${tip})`}`, ok, detail: { tip } });
  }
} catch (e) {
  rec.tip.steps.push({ step: "live tip read from the site's light-wallet proxy", ok: false, detail: String(e?.message || e) });
}
rec.tip.code = 0;
const failed = [];
for (const k of ['signin', 'open', 'tip']) {
  const bad = rec[k].steps.filter((s) => s.ok === false).map((s) => `${k}: ${s.step}`);
  failed.push(...(bad.length ? bad : rec[k].code !== 0 ? [`${k}: exit ${rec[k].code}`] : []));
}
rec.ok = failed.length === 0;
rec.xapp = await checkXAppOAuth({ url: arg('--x-aasa-url', AASA_URL) });
const previousLog = logFile && existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
const openTime = openTimeNotice(rec.open.steps, previousLog);
rec.slowOpen = openTime.slowOpen;
const notices = [...xAppNotices(rec.xapp, previousLog), ...openTime.notices];
if (logFile) appendFileSync(logFile, JSON.stringify(rec) + '\n');
const secs = { signin: rec.signin.secs, open: rec.open.secs };
console.log(JSON.stringify({ ok: rec.ok, failed, notices, xapp: rec.xapp.state, secs }));
process.exit(rec.ok ? 0 : 3);
