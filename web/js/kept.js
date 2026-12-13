// Kept-cards page (/k, BACKLOG D4). Lists the cards kept with the signed-in X account ("Keep it with my X account" on
// the claim page; services/attestor src/keeps.js): the site answers only a full sign-in session of that same account.
// Sign-in is X's (GET /oauth/start?signin=full: a full session, no card), or the 30-day session already on this
// browser. A tap on a card opens it on the claim page at once (one tap, through the usual key release); from there it
// can be sent to an address or passed on. This browser's own copy of what it kept is merged in as a backup.
import { parseSealedLink } from '/lib/seal.browser.js';
import { $, loadConfig, postJSON, readSession, setText, show } from './common.js';
import { markSignedIn } from './common.js'; // H1 review, own line: keeps merges small
import { isKeptCard, keptRowLines, noBreakName, normXId, oauthErrorText, sendSignInReturn } from './util.js';
import { copyText, flash, loadCardModule } from './common.js'; // top-up (design 3.3), own lines: keep merges small
import { createEngine, LIGHTWALLETD_PATH } from './engine.js';
import { cardBirthday, listKept, makeKeptCard } from './kept-open.js';
import { drawQr } from './qr-draw.js';
import { addressRequest, errorLine, FUNDED_CONFIRMATIONS, fundingCheckErrorText, fundingCheckStops, topUpState } from './util.js';

const KEPT_LIST = 'zecdrop-kept'; // claim.js: this browser's backup, [{ x, f, t, z? }] (z: zats moved in)
const OPEN_KEPT = 'zecdrop-open-kept'; // claim.js takeOpenKept: open this card at once (this tab, 2 minutes)

const config = await loadConfig();
show('dev-banner', config.mode === 'mock');

// Back from X sign-in (#signed_in=1 or #error=<code>): the fragment goes at once.
const returned = sendSignInReturn(location.hash);
if (location.hash) history.replaceState(null, '', '/k');
if (returned?.kind === 'error') showError(oauthErrorText(returned.error));

function showError(text) {
  setText('error', text);
  show('error', !!text);
}

function localKept(xId) {
  try {
    const list = JSON.parse(localStorage.getItem(KEPT_LIST) || '[]');
    return Array.isArray(list) ? list.filter((e) => e?.x === xId && typeof e.f === 'string') : [];
  } catch {
    return [];
  }
}

/** A kept card's fragment, parsed and checked to be one; null otherwise (never shown). */
function keptLink(f) {
  try {
    const l = parseSealedLink(`#${f}`);
    return isKeptCard(l) ? l : null;
  } catch {
    return null;
  }
}

function signedOut() {
  for (const id of ['session', 'list', 'empty', 'loading', 'local-note', 'topup-actions', 'topup']) show(id, false);
  show('signin', true);
}

async function refresh() {
  const s = await readSession(); // a full session only: the send page's one-hour sign-in lists nothing
  const xId = normXId(s?.x_id);
  if (!xId) return signedOut();
  show('signin', false);
  markSignedIn(true); // the send page's check reads it (review 2)
  setText('session-name', s.handle ? `@${s.handle}` : noBreakName(`X account #${xId}`));
  show('session', true);
  show('topup-actions', !topUp);
  show('loading', true);
  let server = [];
  let serverOk = false;
  try {
    const j = await postJSON('/api/attestor/keeps/list', {});
    if (normXId(j.x_id) !== xId || !Array.isArray(j.keeps)) throw new Error('mismatch');
    server = j.keeps;
    serverOk = true;
  } catch (e) {
    if (e.status === 401) {
      markSignedIn(false);
      signedOut();
      return showError('Your sign-in has ended. Sign in with X again.');
    }
    showError("Couldn't load your kept cards just now. Reload in a minute. Cards this browser kept are shown below.");
  } finally {
    show('loading', false);
  }
  const rows = [];
  const seen = new Set();
  const local = localKept(xId);
  const amountOf = new Map(local.map((e) => [e.f, e.z])); // the site keeps no amount; this browser may know it
  for (const e of server) {
    const link = keptLink(e?.link);
    if (link && !seen.has(e.link)) (seen.add(e.link), rows.push({ f: e.link, t: e.t, n: link.network, z: amountOf.get(e.link), local: false }));
  }
  for (const e of local) {
    const link = keptLink(e.f);
    if (link && !seen.has(e.f)) (seen.add(e.f), rows.push({ f: e.f, t: e.t, n: link.network, z: e.z, local: true }));
  }
  rows.sort((a, b) => (b.t ?? 0) - (a.t ?? 0));
  const ul = $('list');
  ul.replaceChildren(...rows.map(row));
  show('list', rows.length > 0);
  show('empty', rows.length === 0 && serverOk);
  show('local-note', rows.some((r) => r.local));
}

function row(r) {
  const li = document.createElement('li');
  li.dataset.link = r.f;
  const p = document.createElement('p');
  // The amount leads when this browser knows it (rows kept the same day then differ), else when it was kept (keptRowLines).
  const { title, sub } = keptRowLines(r);
  p.textContent = title;
  const l2 = document.createElement('span');
  l2.className = 'l2';
  l2.textContent = sub;
  p.append(l2);
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'pill'; // one pill per row: several rows never show several amber buttons
  b.textContent = 'Open';
  // The tap that opens it: the claim page reads this (same tab, same origin) and opens the card with no second tap.
  b.addEventListener('click', () => {
    try {
      sessionStorage.setItem(OPEN_KEPT, JSON.stringify({ f: r.f, t: Date.now() }));
    } catch {
      // storage blocked: the claim page then offers "Open the card as …", one more tap
    }
    location.assign(`/c#${r.f}`);
  });
  li.append(p, b);
  return li;
}

$('signin-btn').addEventListener('click', () => {
  showError('');
  if (config.mode === 'mock') {
    show('mock-signin', true);
    $('mock-id').focus();
    return;
  }
  // Runs only inside the tap: the jump to X is the user's.
  const q = new URLSearchParams({ return_to: `${location.origin}/k`, signin: 'full' });
  location.assign(`/api/attestor/oauth/start?${q}`);
});

$('mock-go').addEventListener('click', async () => {
  const xId = normXId($('mock-id').value);
  if (!xId) return showError('Enter an X account number.');
  try {
    await postJSON('/api/attestor/session/mock', { x_access_token: `mock:${xId}`, full: true });
    show('mock-signin', false);
    showError('');
    // ---- Add to my ZecDrop balance (design 3.3): a fresh kept card, saved on the site BEFORE its address is shown ----

let topUp = null; // { xId, address, link, frag }
let watcher = null;

$('topup-btn').addEventListener('click', async () => {
  showError('');
  const s = await readSession();
  const xId = normXId(s?.x_id);
  if (!xId) return signedOut();
  const btn = $('topup-btn');
  btn.disabled = true;
  try {
    const network = config.network || 't';
    const card = await makeKeptCard({ xId, network, height: await cardBirthday(network, config), config, cards: await loadCardModule(config) });
    listKept(xId, card.frag, null); // this browser's backup copy, as Keep makes it
    topUp = { xId, ...card };
    show('topup-actions', false);
    show('topup', true);
    const a = $('topup-addr');
    a.textContent = card.address.length > 20 ? `${card.address.slice(0, 10)}…${card.address.slice(-6)}` : card.address;
    a.title = card.address;
    show('fund-qr-box', await drawQr(addressRequest(card.address)));
    watchTopUp();
    refresh();
  } catch (e) {
    showError(e.text || `Couldn't make a new card: ${errorLine(e)}. Nothing moved.`);
  } finally {
    btn.disabled = false;
  }
});

$('topup-copy').addEventListener('click', async (ev) => {
  if (topUp && (await copyText(topUp.address, 'clip-fallback'))) flash(ev.target, 'Copied address');
});

function setStatus(state, text) {
  $('fund-status').dataset.state = state;
  setText('fund-status', text);
}

/** Watches the new card in the engine (packages/engine scan) until the payment is spendable. */
function watchTopUp() {
  if (config.lightwalletd === false) return setStatus('off', "This page can't watch the payment here. It shows in your kept cards.");
  const card = topUp;
  setStatus('', 'Looking for it on the Zcash network…');
  watcher ??= createEngine(config.engineDeadlines || {});
  const poll = async () => {
    if (topUp !== card) return;
    try {
      const sum = await watcher.call('scan', { link: card.link, endpoint: location.origin + LIGHTWALLETD_PATH, minConf: FUNDED_CONFIRMATIONS });
      const st = topUpState(sum);
      setStatus(st.state, st.text);
      show('fund-check-error', false);
      if (st.state !== 'waiting') listKept(card.xId, card.frag, String(sum.balanceZats));
      if (st.done) {
        watcher.terminate();
        watcher = null;
        return refresh();
      }
    } catch (e) {
      const line = errorLine(e);
      if (fundingCheckStops(line)) return setStatus('stopped', fundingCheckErrorText(line, { network: config.network || 't' }));
      setText('fund-check-error', fundingCheckErrorText(line, { network: config.network || 't' }));
      show('fund-check-error', true);
    }
    setTimeout(poll, config.confirmPollMs || 25_000);
  };
  poll();
}

await refresh();
  } catch (e) {
    showError(`Mock sign-in failed (${e.message}).`);
  }
});

$('signout-btn').addEventListener('click', async () => {
  try {
    await postJSON('/api/attestor/session/end', {});
    markSignedIn(false);
    $('list').replaceChildren();
    signedOut();
  } catch {
    showError("Couldn't sign out just now. Try again.");
  }
});

// ---- Add to my ZecDrop balance (design 3.3): a fresh kept card, saved on the site BEFORE its address is shown ----

let topUp = null; // { xId, address, link, frag }
let watcher = null;

$('topup-btn').addEventListener('click', async () => {
  showError('');
  const s = await readSession();
  const xId = normXId(s?.x_id);
  if (!xId) return signedOut();
  const btn = $('topup-btn');
  btn.disabled = true;
  try {
    const network = config.network || 't';
    const card = await makeKeptCard({ xId, network, height: await cardBirthday(network, config), config, cards: await loadCardModule(config) });
    listKept(xId, card.frag, null); // this browser's backup copy, as Keep makes it
    topUp = { xId, ...card };
    show('topup-actions', false);
    show('topup', true);
    const a = $('topup-addr');
    a.textContent = card.address.length > 20 ? `${card.address.slice(0, 10)}…${card.address.slice(-6)}` : card.address;
    a.title = card.address;
    show('fund-qr-box', await drawQr(addressRequest(card.address)));
    watchTopUp();
    refresh();
  } catch (e) {
    showError(e.text || `Couldn't make a new card: ${errorLine(e)}. Nothing moved.`);
  } finally {
    btn.disabled = false;
  }
});

$('topup-copy').addEventListener('click', async (ev) => {
  if (topUp && (await copyText(topUp.address, 'clip-fallback'))) flash(ev.target, 'Copied address');
});

function setStatus(state, text) {
  $('fund-status').dataset.state = state;
  setText('fund-status', text);
}

/** Watches the new card in the engine (packages/engine scan) until the payment is spendable. */
function watchTopUp() {
  if (config.lightwalletd === false) return setStatus('off', "This page can't watch the payment here. It shows in your kept cards.");
  const card = topUp;
  setStatus('', 'Looking for it on the Zcash network…');
  watcher ??= createEngine(config.engineDeadlines || {});
  const poll = async () => {
    if (topUp !== card) return;
    try {
      const sum = await watcher.call('scan', { link: card.link, endpoint: location.origin + LIGHTWALLETD_PATH, minConf: FUNDED_CONFIRMATIONS });
      const st = topUpState(sum);
      setStatus(st.state, st.text);
      show('fund-check-error', false);
      if (st.state !== 'waiting') listKept(card.xId, card.frag, String(sum.balanceZats));
      if (st.done) {
        watcher.terminate();
        watcher = null;
        return refresh();
      }
    } catch (e) {
      const line = errorLine(e);
      if (fundingCheckStops(line)) return setStatus('stopped', fundingCheckErrorText(line, { network: config.network || 't' }));
      setText('fund-check-error', fundingCheckErrorText(line, { network: config.network || 't' }));
      show('fund-check-error', true);
    }
    setTimeout(poll, config.confirmPollMs || 25_000);
  };
  poll();
}

await refresh();
