// The confirm page (/r/<post id>#<signed request>): the bot's one-tap link (FORMAT-v1 §6.1; design
// docs/research/bot-design-2026-12.md 1.1 steps 4-9, 2.2, 2.3, 3.1-3.4).
//
// The bot replies to "@zecdrop send @bob $10" with this link. The fragment is the request, signed by the bot's key (pinned
// in js/bot-constants.js, checked here with the platform's WebCrypto Ed25519). One page, by who is looking:
//  - SENDER (this browser's X session is the signed sender): the amount in both units (USD at our own price API, held
//    60 s), where it is paid from (the sender's kept balance), the network fee, and one button. The tap is the yes: the
//    page makes @bob's card (sealed to @bob, with the sender's take-back envelope, as /s makes it), saves a fresh change
//    card on the site, marks the request sent with the card's short link, and pays from the kept balance in this
//    browser (packages/engine partial spend, proved in the Web Worker). What the balance does not cover is paid straight
//    into @bob's card from any wallet (ZIP 321 QR and the funding watch, as /s).
//  - RECIPIENT, once sent: the link leads to the card (/d/<id>, then /c), one tap.
//  - ANYONE ELSE: "A ZecDrop request", nothing more.
//  - Not signed in: Sign in with X (a full 30-day session, as /k), back to this request.
// A Discord request (rev 10: d<id> in p, from and to, signed by the Discord bot's own key) is the same page in Discord's
// words, with two differences. Once this page sees the money in a block it tells the site (POST /requests/<p>/paid),
// which is what makes the bot name the recipient in the chat. And no link leads to the send page, which is X only.
// An unsigned, forged or expired link (or a site where one-tap is off) goes to the send page, where a recipient taken from
// a link needs the "Yes, this is who I mean" tick. Every jump is a tap: this page never navigates by itself.
//
// Never twice: the request is marked sent (POST /api/attestor/requests/<post id>, once per request, site-wide) at the
// tap, before any money moves; a second tap, tab or device then sees the status. This tab keeps its own record of the
// send (sessionStorage), so a retry reuses the same card and never pays a second time. A "sent" mark is not proof that
// money moved (the tab that made it may have died while proving): the sender's other tabs and devices say "Sent" only
// when this browser saw the payment go out; otherwise "Check the card" opens the card with the sender's own copy (its
// take-back envelope), scans it, and either says Sent or carries on paying into that same card.
import { buildSealedLink, linkMeta, parseSealedLink, sealCard, senderProofDigest, senderProofParam } from '/lib/seal.browser.js';
import { $, copyText, flash, getJSON, keyNetwork, loadCardModule, loadConfig, markSignedIn, postJSON, readSession, setPlatform, setText, show } from './common.js';
import { BOT_REQUEST_KEYS, DISCORD_REQUEST_KEYS } from './bot-constants.js';
import { DEV_SERVER } from './dev-flag.js';
import { createEngine, LIGHTWALLETD_PATH } from './engine.js';
import { cardBirthday, keptCards, listKept, makeKeptCard, markKeptEmptied, openKept, openSealed } from './kept-open.js';
import { drawQr } from './qr-draw.js';
import {
  accountText, botKeysFor, centsText, composeReplyIntent, dropId, engineErrorKind, errorLine, FEE_RESERVE_ZATS, fetchJSON, FUNDED_CONFIRMATIONS, fundingCheckErrorText,
  fundingCheckStops, fundingState, inXViewer, isHandleOf, joinSummaries, keptPlan, oauthErrorText, oauthStartPath, parseBotRequest, paymentRequest, platformOf,
  priceMoved, priceText, priceUnits, progressLine, replyText, REQUEST_WAIT_MS, requestFallbackLink, requestName, requestPathId,
  sendSignInReturn, settlingText, siteFailCode, stepUpMatches, stepUpNeeded, toHex,
  unitOf, usdCents, usdToZats, verifyBotRequest, zatsToCents, zatsToZec, zecToZats,
} from './util.js';

const config = await loadConfig();
show('dev-banner', config.mode === 'mock');
const HOLD_MS = config.quoteHoldMs || 60_000; // design 3.4: a quote is held 60 s, then refreshed
const POLL_MS = config.confirmPollMs || 25_000;
const SETTLE_MS = 1500; // after the figure on the button changes, a tap that was already on its way does not count
const MAX_OPENS = 5; // kept cards opened per visit, newest first (each is one key release, of an account's 24 a day)
const STASH = 'zecdrop-request-pending'; // the request across the X sign-in (this tab)
// Design 2.2 and 4.4: the balance opens on load once per request in this browser (not per tab: X's iPhone app opens a
// new viewer on every tap, and each open is a key release counted against the sender's hour and day); later visits
// offer "Open my balance". localStorage map { <post id>: time }.
const RELEASED = 'zecdrop-r-released';
// Requests this browser saw paid ({ <post id>: { card, txid } }): another tab or viewer here says Sent without a key release.
const SENT_HERE = 'zecdrop-r-sent';
const RECORD = (p) => `zecdrop-r:${p}`; // this tab's send for request p (its card, change card's address, stage, txid)
const TODAY = 'zecdrop-r-today'; // what this browser sent today per account, for the step-up (design 2.2)
const endpoint = location.origin + LIGHTWALLETD_PATH;
const unit = unitOf(config.network || 't');

function readJson(store, key) {
  try {
    return JSON.parse(globalThis[store].getItem(key) || 'null');
  } catch {
    return null;
  }
}
function writeJson(store, key, v) {
  try {
    globalThis[store].setItem(key, JSON.stringify(v));
  } catch {
    // storage blocked: the page still holds it; only a reload loses it
  }
}
/** A localStorage map { <post id>: value }, the newest 100 kept. */
const mapGet = (key, p) => readJson('localStorage', key)?.[p] ?? null;
function mapSet(key, p, v) {
  const m = { ...(readJson('localStorage', key) || {}) };
  delete m[p];
  m[p] = v;
  writeJson('localStorage', key, Object.fromEntries(Object.entries(m).slice(-100)));
}

// ---- the request: back from X sign-in, then parse and verify ----

let signInError = '';
let stashLost = false; // back from X sign-in in a tab or viewer without the request's stash
let frag = location.hash.replace(/^#/, '');
const back = sendSignInReturn(location.hash);
if (back) {
  const st = readJson('sessionStorage', STASH);
  try {
    sessionStorage.removeItem(STASH);
  } catch {
    // nothing was stashed either
  }
  frag = typeof st?.frag === 'string' && !sendSignInReturn(st.frag) ? st.frag : '';
  stashLost = !frag;
  history.replaceState(null, '', frag ? `${location.pathname}#${frag}` : location.pathname);
  if (back.kind === 'error') signInError = oauthErrorText(back.error);
}
addEventListener('hashchange', () => location.reload()); // a new link pasted over this one

const pathId = requestPathId(location.pathname);
const parsed = parseBotRequest(frag);
const network = config.network || 't';
const platform = platformOf(parsed?.req.p ?? pathId);
const discord = platform === 'd';
setPlatform(platform);
const req = parsed && parsed.req.n === network && pathId !== null && (pathId === '' || pathId === parsed.req.p)
  ? await verifyBotRequest(frag, botKeysFor(network, { pinned: discord ? DISCORD_REQUEST_KEYS : BOT_REQUEST_KEYS, devBotKeys: config.devBotKeys, devServer: DEV_SERVER }))
  : null;
const name = req ? requestName(req) : '';

// ---- faces ----

function face(kind, title, sub) {
  document.querySelector('main').dataset.face = kind;
  setText('title', title);
  setText('sub', sub);
  show('sub', !!sub);
  for (const id of ['go', 'signin', 'confirm', 'pay', 'keep-link', 'sent', 'error', 'retry', 'check-btn']) show(id, false);
  $('go-link').hidden = false;
  $('signin-btn').className = 'primary';
}

function setError(text) {
  setText('error', text);
  show('error', !!text);
}

/**
 * Discord only: the card's link in the sender's hands. ZecDrop's reply, which leads back here, is gone once Discord
 * restarts, so without this link a sender who closed the page could neither pass the card on nor take the money back.
 */
function offerLink(path, text) {
  if (!discord) return;
  setText('keep-link-text', text);
  $('copy-link').dataset.link = `${location.origin}${path}`;
  show('keep-link', true);
}

/** Not a confirmed request (unsigned, forged, another network, expired) or one-tap off here: the send page, by a tap. */
function fallbackFace(why) {
  const made = why === 'off' ? readJson('sessionStorage', RECORD(req.p))?.path : null;
  if (made) {
    face('fallback', 'Sending is off right now', 'A card was already made from this page. If you paid into it, the money is there: open it to take it back.');
    $('go-link').href = made;
    setText('go-link', 'Open the card');
    return show('go', true);
  }
  if (discord) {
    // The send page seals to X accounts only: the way on is the command itself.
    return face('fallback', why === 'expired' ? 'This request ran out' : "This link can't be used",
      why === 'expired' ? 'A request lasts 24 hours. Type /zec send in Discord again.'
        : why === 'off' ? 'Sending from Discord is off on this site right now. Nothing was sent.'
          : "It isn't a confirmed request from ZecDrop. Type /zec send in Discord again and use the button you get.");
  }
  face('fallback', why === 'expired' ? 'This request ran out' : 'Check this on the send page',
    why === 'expired' ? 'Requests from @zecdrop last 24 hours. The send page has the same details; check who it\'s for there.'
      : why === 'off' ? 'One-tap requests are off on this site right now. The send page has the same details; check who it\'s for there.'
        : "This link isn't a confirmed request from @zecdrop. The send page shows what it asks for, and you check who it's for.");
  $('go-link').href = requestFallbackLink(frag);
  setText('go-link', 'Open the send page');
  show('go', true);
}

/** Back from X sign-in where the request's stash is not (the sign-in ended in another viewer or tab). */
function lostFace() {
  face('lost', 'Open the request again', `X's sign-in came back to a different page from the one that started it, so this page lost the request. Tap ${discord ? "Pay in ZecDrop's reply" : "the link in @zecdrop's reply"} again.`);
  if (signInError) setError(signInError);
}

function retryFace(title, text) {
  face('retry', title, text);
  $('go-link').hidden = true;
  show('retry', true);
  show('go', true);
}
$('retry').addEventListener('click', () => location.reload());

/** The request's status on the site: { status: open | sent | expired, card?, path? } or { error }. */
async function requestStatus() {
  const { r, body } = await fetchJSON(`/api/attestor/requests/${req.p}?e=${req.e}`, { cache: 'no-store' }, REQUEST_WAIT_MS);
  if (r.status === 503 && body.error === 'requests_not_configured') return { error: 'off' };
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}

let session = null;

async function route() {
  let st;
  try {
    st = await requestStatus();
  } catch {
    return retryFace("Couldn't check this request", "The site didn't answer just now. Nothing was sent.");
  }
  if (st.error === 'off') return fallbackFace('off');
  session = await readSession(); // a full session only: the send page's one-hour sign-in opens no balance
  if (session) markSignedIn(true);
  const me = session?.x_id ?? null;
  if (st.status === 'sent') {
    const rec = readJson('sessionStorage', RECORD(req.p));
    if (discord && st.paid && me === req.from) return sentFace({ path: st.path, card: st.card, paid: true });
    if (me === req.from && rec?.cardId === st.card) return resume(rec);
    if (me === req.from) {
      const here = mapGet(SENT_HERE, req.p);
      return here?.card === st.card ? sentFace({ path: st.path, card: st.card, txid: here.txid }) : checkFace(st);
    }
    if (me && me !== req.to) return otherFace();
    return cardHereFace(st, !me);
  }
  if (st.status === 'expired') return fallbackFace('expired');
  if (st.status !== 'open') return retryFace("Couldn't check this request", 'The site gave an answer this page cannot read.');
  if (!me) return signInFace();
  if (me === req.from) return senderFace();
  if (me === req.to) return face('recipient', 'A ZecDrop request', "It's for you, and not sent yet. This link opens your card once it is.");
  return otherFace();
}

function otherFace() {
  face('other', 'A ZecDrop request', 'Only the people in it can use this link.');
}

/**
 * Sent, seen by its sender in a tab with no record of the send (another viewer or device; the first may have died
 * before paying). Nothing is claimed: "Check the card" opens it with the sender's own copy and looks.
 */
let checking = null;
function checkFace(st) {
  checking = st;
  face('check', 'Check this send', `It's recorded as sent from another page, with a card for ${name}. This page can't tell yet whether the money reached that card.`);
  $('go-link').hidden = true;
  show('check-btn', true);
  show('go', true);
}
$('check-btn').addEventListener('click', () => {
  if (busy) return;
  busy = true;
  $('check-btn').disabled = true;
  setError('');
  checkCard(checking).catch((e) => {
    setError(e.said ? e.message : `Couldn't check the card: ${e.text || engineLine(e)}`);
  }).finally(() => {
    busy = false;
    $('check-btn').disabled = false;
  });
});

/** The sealed fragment of short link `id`, from its /d page (the same one the recipient opens), checked against the id. */
async function dropFragment(id) {
  let html;
  try {
    const r = await fetch(`/d/${id}`, { cache: 'no-store', credentials: 'omit' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    html = await r.text();
  } catch (e) {
    throw said(`The site didn't give the card (${errorLine(e)}). Try again.`);
  }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const m = /url=\/c#(.+)$/.exec(doc.querySelector('meta[http-equiv="refresh"]')?.getAttribute('content') || '');
  const fragment = m?.[1] ?? '';
  if (!fragment || (await dropId(fragment)) !== id) throw said('The site answered for another card. Reload the page.');
  return fragment;
}

/** Opens the marked card with the sender's copy (one key release), scans it: Sent, the rest from a wallet, or Send. */
async function checkCard(st) {
  setText('sub', 'Opening the card with your X account…');
  const fragment = await dropFragment(st.card);
  let link = null;
  try {
    link = parseSealedLink(`#${fragment}`);
  } catch {
    // below
  }
  if (!link?.sender || link.network !== req.n || !/^[0-9]/.test(link.amount || '')) throw said("This card has no copy for you, so this page can't check it.");
  const cards = await cardModule();
  const opened = await openSealed(link, link.sender, req.from, config, cards, { amount: link.amount });
  setText('sub', 'Looking for the money on the Zcash network…');
  const eng = createEngine(config.engineDeadlines || {});
  let sum;
  try {
    sum = await eng.call('scan', { link: opened.gift, endpoint, minConf: FUNDED_CONFIRMATIONS });
  } finally {
    eng.terminate();
  }
  const want = zecToZats(link.amount) + FEE_RESERVE_ZATS;
  const inCard = BigInt(sum.balanceZats);
  // Paid (or paid and already claimed): Sent, from now on in this browser too.
  if (inCard >= want || (inCard === 0n && BigInt(sum.spentZats ?? 0) > 0n)) {
    mapSet(SENT_HERE, req.p, { card: st.card, txid: null });
    return sentFace({ path: st.path, card: st.card, seen: true });
  }
  const rec = { p: req.p, want: String(want), cardId: st.card, path: st.path, address: opened.address, gift: opened.gift, stage: 'marked' };
  if (inCard > 0n) {
    Object.assign(rec, { stage: 'wallet', gapZats: String(want - inCard), keptZats: '0', inCardZats: String(inCard) });
    saveRecord(rec);
    return payFace(rec);
  }
  // Empty: this tab carries on as the one that marked it (the same card, its amount fixed).
  saveRecord(rec);
  senderFace();
  setError("No money has reached this card yet. If you tapped Send in the last few minutes, wait a few minutes and check again before paying. Otherwise tap Send: it pays into this same card.");
}

/**
 * Sent, seen by the recipient or someone not signed in: the card, one tap away (it opens only for its X account). On
 * Discord, while the site has not heard of the money, the person not signed in may be the sender: signing in goes on.
 */
function cardHereFace({ path, paid }, signedOut) {
  const maybeSender = discord && signedOut && !paid;
  face('card', 'A ZecDrop card is here', `Only the X account it was sent to can open it.${maybeSender ? ' If you are the one sending it, sign in to finish.' : ''}`);
  $('go-link').href = path;
  setText('go-link', 'Open the card');
  show('go', true);
  show('signin', maybeSender);
  $('signin-btn').className = maybeSender ? 'secondary' : 'primary';
}

// ---- not signed in: Sign in with X (a full session, as the kept-cards page) ----

function signInFace() {
  face('signin', 'A ZecDrop request', 'Is it yours? Sign in with X to confirm it here.');
  show('signin', true);
  show('inapp', !discord && inXViewer(navigator.userAgent));
  if (signInError) setError(signInError);
}

$('copy-page').addEventListener('click', async () => {
  if (await copyText(location.href, 'clip-fallback')) show('copy-page-note', true);
});

$('signin-btn').addEventListener('click', () => {
  setError('');
  if (config.mode === 'mock') {
    show('mock-signin', true);
    return $('mock-id').focus();
  }
  try {
    sessionStorage.setItem(STASH, JSON.stringify({ frag, t: Date.now() }));
  } catch {
    return setError('This browser blocks storage for this site, which X sign-in needs: allow site data for this site, then try again.');
  }
  // Runs only inside the tap: the jump to X is the user's. Back to /r/<post id>#signed_in=1, the request from the stash.
  const q = new URLSearchParams({ return_to: `${location.origin}/r/${req.p}`, signin: 'full' });
  location.assign(`${oauthStartPath(platform)}?${q}`);
});

$('mock-go').addEventListener('click', async () => {
  const typed = $('mock-id').value.trim();
  const id = discord ? `d${typed.replace(/^d/, '')}` : typed;
  const h = $('mock-handle').value.trim().replace(/^@/, '');
  const handle = isHandleOf(platform, h) ? h : null;
  try {
    await postJSON('/api/attestor/session/mock', { x_access_token: `mock:${id}`, ...(handle ? { handle } : {}), full: true });
    await route();
  } catch (e) {
    setError(`Mock sign-in failed (${errorLine(e)}).`);
  }
});

$('signout-btn').addEventListener('click', async () => {
  try {
    await postJSON('/api/attestor/session/end', {});
    markSignedIn(false);
    engine?.terminate();
    engine = null;
    bal.opened = null;
    await route();
  } catch {
    flash($('signout-btn'), "Couldn't sign out. Try again");
  }
});

// ---- the sender's face ----

const isUsd = req?.u === 'usd';
const price = { units: null, at: 0, first: null, timer: null, failed: false, loading: null };
let holdUntil = 0;
// The kept balance: phase idle (not opened: the tap opens it) | opening | ready | none | error.
const bal = { phase: 'idle', opened: null, unopened: 0, soFar: 0n, sum: null, feeChange: 0n, feeNoChange: 0n, error: '' };
let engine = null;
let busy = false;
let shownPlan = null; // the plan the page last showed: the tap pays only that
let cardModuleP = null;
const cardModule = () => (cardModuleP ??= loadCardModule(config).catch((e) => {
  cardModuleP = null;
  throw e;
}));

/** The card's face value in zats: the ZEC amount, or the USD amount at the held price (null until there is one). */
/** The card's amount once the request is marked with this tab's card (fixed from then on), else null. */
function lockedZats() {
  const rec = readJson('sessionStorage', RECORD(req.p));
  return rec && rec.stage !== 'card' && /^\d+$/.test(rec.want || '') ? BigInt(rec.want) - FEE_RESERVE_ZATS : null;
}

function faceZats() {
  const locked = lockedZats();
  if (locked !== null) return locked;
  if (!isUsd) return zecToZats(req.a);
  return price.units ? usdToZats(usdCents(req.a), price.units) : null;
}

/** What this send is worth in cents (the USD amount itself, or the ZEC amount at the price), or null. */
function sendCents() {
  if (isUsd) return usdCents(req.a);
  return price.units ? zatsToCents(zecToZats(req.a), price.units) : null;
}

function today() {
  const t = readJson('localStorage', TODAY);
  const day = new Date().toISOString().slice(0, 10);
  return t?.day === day && t.x === req.from && /^\d+$/.test(String(t.cents)) ? BigInt(t.cents) : 0n;
}
function addToday(cents) {
  if (cents === null) return;
  writeJson('localStorage', TODAY, { day: new Date().toISOString().slice(0, 10), x: req.from, cents: String(today() + BigInt(cents)) });
}

async function loadPrice() {
  clearTimeout(price.timer);
  const before = faceZats();
  try {
    const { r, body } = await fetchJSON('/api/attestor/price/zec-usd', { cache: 'no-store' }, REQUEST_WAIT_MS);
    const units = r.ok ? priceUnits(body.usd_per_zec) : null;
    if (!units) throw new Error(body.reason || body.error || `HTTP ${r.status}`);
    price.units = units;
    price.at = Date.now();
    price.first ??= units;
    price.failed = false;
    setText('price-label', body.testnet ? `${body.label || 'Testnet coins, priced as if they were ZEC.'} ${priceText(units)} a ZEC.` : `${priceText(units)} a ZEC.`);
    show('price-label', true);
    price.timer = setTimeout(loadPrice, HOLD_MS);
  } catch {
    price.failed = true;
    price.units = null; // a quote is used only while it is held: never an old one
    price.timer = setTimeout(loadPrice, 10_000);
  }
  const after = faceZats();
  if (before !== null && after !== before) holdUntil = Date.now() + SETTLE_MS;
  render();
  if (holdUntil > Date.now()) setTimeout(render, SETTLE_MS + 50);
}

function senderFace() {
  face('sender', isUsd ? `Send $${req.a} to ${name}` : `Send ${req.a} ${unit} to ${name}`, 'Only you can approve it.');
  show('confirm', true);
  setText('session-name', session.handle ? `@${session.handle}` : accountText(session.x_id));
  setText('to-name', name);
  setText('to-l2', req.h ? accountText(req.to) : '');
  show('to-l2', !!req.h);
  if (!price.units && !price.timer) price.loading = loadPrice();
  render();
  // Design 2.2: the balance opens on load only for a bot-signed, open request naming this account as sender (all true
  // here), and once per request in this browser: a page that sends a signed-in sender to an old request link, or a
  // sender tapping the link again, cannot burn their key releases (4.4).
  if (bal.phase === 'idle') {
    if (mapGet(RELEASED, req.p)) return render();
    mapSet(RELEASED, req.p, Date.now());
    openBalance();
  }
}

$('open-balance').addEventListener('click', () => openBalance());

function step(id, state) {
  $(id).dataset.state = state;
  show('steps', true);
}

/**
 * Opens the sender's kept balance: the newest kept cards, until one covers the request, or all opened so far do together
 * (a payment can spend several cards at once). Someone who was sent 0.01 a few times can then send 0.01: no single card
 * covers that and the fees.
 */
async function openBalance() {
  if (config.lightwalletd === false) {
    // No light-wallet server on this site: a balance cannot be read or spent here, so a wallet pays (design 3.2).
    bal.phase = 'error';
    bal.error = "this site isn't connected to the Zcash network.";
    return render();
  }
  bal.phase = 'opening';
  bal.soFar = 0n;
  bal.error = '';
  render();
  step('rstep-key', 'active');
  try {
    const rows = await keptCards(req.from, req.n);
    if (!rows.length) {
      bal.phase = 'none';
      step('rstep-key', '');
      show('steps', false);
      return render();
    }
    const cards = await cardModule();
    engine ??= createEngine(config.engineDeadlines || {});
    // A USD amount needs its price to know which card covers it: without it the first card with anything would do.
    if (isUsd && !price.units && price.loading) await price.loading;
    const opened = [];
    let used = null;
    let read = 0;
    let failed = null;
    let held = null; // the engine holds the last card it scanned
    for (const row of rows.slice(0, MAX_OPENS)) {
      let card;
      try {
        card = { row, ...(await openKept(row, req.from, config, cards)) };
      } catch (e) {
        if (e.code === 'no_session' || e.code === 'other_account') throw e;
        failed = e; // one card that can't be opened now does not hide the others
        continue;
      }
      await scanKept([card]);
      held = card;
      read++;
      if (BigInt(card.sum.spendableZats) + BigInt(card.sum.pendingZats) === 0n) {
        if (BigInt(card.sum.spentZats ?? 0) > 0n) markKeptEmptied(row.f);
        continue;
      }
      opened.push(card);
      // Settled money for the card, and as much as its fee reserve again for this payment's own fee (quoted below).
      const want = faceZats();
      const need = want === null ? 1n : want + 2n * FEE_RESERVE_ZATS;
      const covers = (list) => joinSummaries(list.map((c) => c.sum)).spendableZats >= need;
      if (covers([card])) used = [card];
      else if (covers(opened)) used = opened;
      if (used) break;
      bal.soFar += BigInt(card.sum.spendableZats) + BigInt(card.sum.pendingZats);
      render();
    }
    used ??= opened;
    if (!used.length && failed) throw failed;
    bal.unopened = rows.length - read;
    if (!used.length) {
      bal.phase = 'none';
    } else {
      const sum = used.length === 1 && used[0] === held ? joinSummaries([held.sum]) : await scanKept(used);
      bal.opened = used;
      await quoteFees(sum);
      bal.phase = 'ready';
    }
    step('rstep-key', 'done');
    show('steps', false);
  } catch (e) {
    bal.phase = 'error';
    bal.error = e.text || engineLine(e);
    step('rstep-key', 'failed');
    if (e.code === 'no_session') return route();
  }
  render();
}

/** Scans opened kept cards, together when there are several (one tip, so that one payment can spend them all). */
async function scanKept(list) {
  const at = { endpoint, minConf: FUNDED_CONFIRMATIONS };
  const sums = list.length === 1 ? [await engine.call('scan', { link: list[0].gift, ...at })] : await engine.call('scan', { links: list.map((c) => c.gift), ...at });
  list.forEach((c, i) => (c.sum = sums[i]));
  return joinSummaries(sums);
}

function engineLine(e) {
  const m = errorLine(e);
  if (/^(server|chain):/.test(m) || /not answering/.test(m)) return "Couldn't reach the Zcash network just now.";
  return m;
}

/** The two fees the engine quotes for the opened cards' notes: to the card with a change card, and without one. */
async function quoteFees(sum) {
  bal.sum = sum;
  if (BigInt(sum.spendableZats) === 0n) {
    bal.feeChange = 0n;
    bal.feeNoChange = 0n;
    return;
  }
  const out = [{ address: bal.opened[0].address, zats: 1 }];
  const withChange = await engine.call('quote', { outputs: out, withChange: true, minConf: FUNDED_CONFIRMATIONS });
  const without = await engine.call('quote', { outputs: out, withChange: false, minConf: FUNDED_CONFIRMATIONS });
  bal.feeChange = BigInt(withChange.feeZats);
  bal.feeNoChange = BigInt(without.feeZats);
}

/** How this send would be paid now, or null while the amount or the balance is not known yet. */
function currentPlan() {
  const face = faceZats();
  if (face === null) return null;
  const want = face + FEE_RESERVE_ZATS;
  if (bal.phase === 'ready') {
    return keptPlan({ spendable: bal.sum.spendableZats, pending: bal.sum.pendingZats, want, feeChange: bal.feeChange, feeNoChange: bal.feeNoChange });
  }
  if (bal.phase === 'none' || bal.phase === 'error' || walletOnly) return keptPlan({ spendable: 0n, want, feeChange: 0n, feeNoChange: 0n });
  return null;
}
let walletOnly = false;
$('wallet-instead').addEventListener('click', () => {
  walletOnly = true;
  render();
});

const usdOf = (zats) => (price.units ? centsText(zatsToCents(zats, price.units), { positive: zats > 0n }) : '');

/** Draws the sender's face from the state: amount, from, fee, notes, the button. Changes nothing else. */
function render() {
  if (!req || document.querySelector('main').dataset.face !== 'sender') return;
  const face = faceZats();
  const zec = face === null ? null : zatsToZec(face);
  if (isUsd) {
    setText('amount-main', `$${req.a}`);
    setText('amount-l2', zec ? `${zec} ${unit}${price.units ? ` at ${priceText(price.units)}` : ''}. Plus 0.0001 for their claim's network fee.`
      : price.failed ? "Can't get a ZEC price right now. Retrying." : 'Getting the ZEC price…');
  } else {
    setText('amount-main', `${req.a} ${unit}`);
    setText('amount-l2', `${price.units ? `About ${usdOf(face)}. ` : ''}Plus 0.0001 for their claim's network fee.`);
  }
  const moved = isUsd && lockedZats() === null && price.units && price.first && priceMoved(price.first, price.units);
  setText('price-moved', moved ? `The price moved from ${priceText(price.first)} to ${priceText(price.units)} since you opened this page. You now send ${zec} ${unit}.` : '');
  show('price-moved', !!moved);

  const plan = (walletOnly && bal.phase !== 'opening') ? keptPlan({ spendable: 0n, want: (face ?? 0n) + FEE_RESERVE_ZATS, feeChange: 0n, feeNoChange: 0n }) : currentPlan();
  shownPlan = plan;
  const balZec = bal.sum ? zatsToZec(BigInt(bal.sum.spendableZats) + BigInt(bal.sum.pendingZats)) : '0';
  let from = 'Your balance';
  let fromL2 = '';
  let fee = '';
  let feeL2 = '';
  let note = '';
  if (bal.phase === 'idle') fromL2 = 'Not opened yet.';
  else if (bal.phase === 'opening') fromL2 = bal.soFar > 0n ? `${zatsToZec(bal.soFar)} ${unit} so far. Opening your next kept card…` : 'Opening it…';
  else if (bal.phase === 'error') {
    from = 'Any Zcash wallet';
    fromL2 = `Couldn't open your balance: ${bal.error}`;
  }
  if (plan) {
    if (plan.kind === 'covered') {
      fromL2 = `${balZec} ${unit}${usdOf(BigInt(bal.sum.spendableZats)) ? ` (${usdOf(BigInt(bal.sum.spendableZats))})` : ''}${bal.opened.length > 1 ? `, from ${bal.opened.length} kept cards together` : ''}`;
      const f = plan.changeZats === null ? BigInt(bal.sum.spendableZats) - plan.keptZats : bal.feeChange;
      fee = `${zatsToZec(f)} ${unit}`;
      feeL2 = usdOf(f);
    } else if (plan.kind === 'settling') {
      fromL2 = `${balZec} ${unit}`;
      note = settlingText(bal.sum.blocksToWait);
      fee = `${zatsToZec(bal.feeChange)} ${unit}`;
    } else if (plan.kind === 'short') {
      from = 'Your balance and a wallet';
      fromL2 = `${zatsToZec(plan.keptZats)} ${unit} from your balance, ${zatsToZec(plan.gapZats)} from any Zcash wallet.`;
      note = `You have ${zatsToZec(plan.keptZats)} ${unit}${usdOf(plan.keptZats) ? ` (${usdOf(plan.keptZats)})` : ''} to send. Pay the other ${zatsToZec(plan.gapZats)} ${unit}${usdOf(plan.gapZats) ? ` (${usdOf(plan.gapZats)})` : ''} from any Zcash wallet, straight into their card.${bal.unopened ? ` ${bal.unopened} more of your kept cards ${bal.unopened === 1 ? "isn't" : "aren't"} counted here.` : ''}`;
      fee = `${zatsToZec(bal.feeNoChange)} ${unit}`;
      feeL2 = "Plus your wallet's own fee for the rest.";
    } else {
      from = 'Any Zcash wallet';
      fromL2 = walletOnly ? 'You chose to pay from a wallet.' : bal.phase === 'error' ? fromL2 : 'You have no ZecDrop balance yet.';
      fee = "Your wallet's";
      feeL2 = 'Your wallet shows it.';
    }
  }
  setText('from-main', from);
  setText('from-l2', fromL2);
  setText('fee-main', fee || '—');
  setText('fee-l2', feeL2);
  setText('plan-note', note);
  show('plan-note', !!note);

  // Step-up (design 2.2): above the sender's own $50 a day, type who it's for.
  const up = stepUpNeeded({ todayCents: today(), thisCents: sendCents() });
  show('stepup', up && !!plan);
  setText('stepup-label', req.h ? "Over your $50 a day: type the handle you're sending to" : "Over your $50 a day: type the X account number you're sending to");
  const typedOk = !up || stepUpMatches($('stepup-in').value, req);

  const usdBit = isUsd ? `$${req.a}${zec ? ` (${zec} ${unit})` : ''}` : `${req.a} ${unit}${price.units ? ` (${usdOf(face)})` : ''}`;
  setText('send', `Send ${usdBit} to ${name}`);
  show('open-balance', bal.phase === 'idle' && !walletOnly);
  show('send', !(bal.phase === 'idle' && !walletOnly));
  $('send').disabled = busy || !plan || plan.kind === 'settling' || !typedOk || Date.now() < holdUntil;
  show('wallet-instead', !walletOnly && !busy && (bal.phase === 'idle' || bal.phase === 'opening' || plan?.kind === 'settling' || plan?.kind === 'short'));
}
$('stepup-in').addEventListener('input', render);

// ---- the tap ----

const saveRecord = (rec) => writeJson('sessionStorage', RECORD(req.p), rec);

/** A failure with words for the page. */
const said = (text) => Object.assign(new Error(text), { said: true });

$('send').addEventListener('click', () => send().catch((e) => {
  busy = false;
  for (const id of ['rstep-build', 'rstep-send']) if ($(id).dataset.state === 'active') step(id, 'failed');
  show('progress', false);
  const rec = readJson('sessionStorage', RECORD(req.p));
  if (rec?.txid) {
    const kind = engineErrorKind(e?.message);
    if (kind === 'refused' || kind === 'busy' || kind === 'conflict') {
      // The network turned it down, or it never got there (a rate limit): nothing moved from this try, and the kept
      // card still holds the money. The same card, the same mark: Send tries again.
      delete rec.txid;
      rec.stage = 'marked';
      saveRecord(rec);
      setError(kind === 'conflict'
        ? `Your balance's money is already being moved by another payment (from another page, perhaps). Nothing moved from this try. Wait a few minutes, then reload this page.`
        : kind === 'busy'
          ? `The Zcash network server is busy (${errorLine(e)}). Nothing moved. Wait a moment, then tap Send: it pays into the same card.`
          : `The Zcash network didn't take the payment (${errorLine(e)}). Nothing moved. Tap Send to try again: it pays into the same card.`);
      return render();
    }
    // Handed to the network and its answer lost: it may well have gone. Never paid again from here.
    keptSpent();
    if (rec.gapZats) {
      // The balance paid part: a wallet still owes the rest, into the same card.
      rec.stage = 'wallet';
      saveRecord(rec);
      payFace(rec);
      return setError(`Your balance's part went to the Zcash network, but its answer didn't come back (${errorLine(e)}). Don't pay that part again: pay the rest below.`);
    }
    mapSet(SENT_HERE, req.p, { card: rec.cardId, txid: rec.txid });
    sentFace({ path: rec.path, card: rec.cardId, txid: rec.txid });
    return setError(`The payment went to the Zcash network, but its answer didn't come back (${errorLine(e)}). Don't pay again: the card shows the money once it's in a block.`);
  }
  if (!e.said && rec?.stage === 'marked') {
    setError(`The request is recorded with its card, but no money moved (${errorLine(e)}). Tap Send to try again: it pays into the same card.`);
  } else {
    setError(e.said ? e.message : `Nothing was sent: ${errorLine(e)}`);
  }
  render();
}));

async function send() {
  if (busy || Date.now() < holdUntil) return;
  busy = true;
  setError('');
  render();
  // The request is still open, and this browser is still its sender.
  const st = await requestStatus();
  const rec0 = readJson('sessionStorage', RECORD(req.p));
  const mine = rec0?.p === req.p && rec0.cardId === st.card;
  // Sent already: only this tab's own send that was marked and never paid carries on (into the same card).
  if (st.status === 'sent' && !(mine && rec0.stage === 'marked')) {
    busy = false;
    return mine ? resume(rec0) : discord ? checkFace(st) : sentFace({ path: st.path });
  }
  if (st.status !== 'open' && st.status !== 'sent') {
    busy = false;
    return fallbackFace('expired');
  }
  const s = await readSession();
  if (s?.x_id !== req.from) throw said('Your X sign-in on this browser changed. Reload the page.');
  // A quote older than its hold is refreshed first; if the amount changed, the new one is shown and nothing is sent.
  if (isUsd && rec0?.stage !== 'marked' && Date.now() - price.at > HOLD_MS) {
    const before = faceZats();
    await loadPrice();
    if (faceZats() !== before) {
      busy = false;
      render();
      throw said('The price was refreshed. Check the amount, then tap again.');
    }
  }
  const face = faceZats();
  if (face === null) throw said("There's no ZEC price right now, so nothing was sent. Try again in a minute.");
  const want = face + FEE_RESERVE_ZATS;
  // The balance read again: the tap pays what the page showed, or nothing.
  let plan = shownPlan;
  if (bal.opened && !walletOnly) {
    step('rstep-build', 'active');
    setText('progress', 'Checking your balance…');
    show('progress', true);
    await quoteFees(await scanKept(bal.opened));
    plan = keptPlan({ spendable: bal.sum.spendableZats, pending: bal.sum.pendingZats, want, feeChange: bal.feeChange, feeNoChange: bal.feeNoChange });
    if (plan.kind !== shownPlan?.kind || plan.keptZats !== shownPlan?.keptZats) {
      busy = false;
      step('rstep-build', '');
      show('progress', false);
      render();
      throw said('Your balance changed since this page showed it. Check it, then tap again.');
    }
  }
  if (!plan || plan.kind === 'settling') throw said('Your balance is settling. Nothing was sent.');

  // This tab's card for the request: reused once the request is marked with it (its amount is then fixed, faceZats).
  const rec = rec0?.p === req.p && (rec0.stage !== 'card' || rec0.want === String(want)) ? rec0 : await makeCard(face);
  if (plan.kind === 'covered' && plan.changeZats !== null && !rec.change) {
    setText('progress', 'Saving a new kept card for your change…');
    // Its address and sealed fragment only: the change card's spending link stays out of storage (kept-open.js).
    const kc = await makeKeptCard({ xId: req.from, network: req.n, height: await cardBirthday(req.n, config, bal.sum.tip), config, cards: await cardModule() });
    rec.change = { frag: kc.frag, address: kc.address };
    saveRecord(rec);
  }
  // What a wallet still owes if the balance pays part (kept for a reload, and for a lost broadcast answer).
  if (plan.kind === 'short') Object.assign(rec, { gapZats: String(plan.gapZats), keptZats: String(plan.keptZats) });
  else if (plan.kind === 'covered') {
    delete rec.gapZats;
    delete rec.keptZats;
  }
  saveRecord(rec);
  await markSent(rec);
  if (plan.kind === 'covered' || plan.kind === 'short') {
    await payFromBalance(rec, plan);
    if (plan.kind === 'covered') {
      busy = false;
      mapSet(SENT_HERE, req.p, { card: rec.cardId, txid: rec.txid });
      return sentFace({ path: rec.path, card: rec.cardId, txid: rec.txid });
    }
  }
  busy = false;
  rec.gapZats = String(plan.kind === 'short' ? plan.gapZats : want);
  rec.keptZats = String(plan.kind === 'short' ? plan.keptZats : 0n);
  rec.stage = 'wallet';
  saveRecord(rec);
  payFace(rec);
}

/**
 * The recipient's card, as /s makes it: a new card in this browser, sealed to the recipient's id and (the take-back copy)
 * to the sender's, with the sender proof when the session has a handle, kept on the site as a short link (the request is
 * marked with it). Saved in this tab's record before anything else, so a retry reuses it.
 */
async function makeCard(face) {
  setText('progress', 'Making their card…');
  show('progress', true);
  const cards = await cardModule();
  const height = await cardBirthday(req.n, config, bal.sum?.tip);
  const amount = zatsToZec(face);
  const card = await cards.newCard(req.n, height, amount);
  if (!/^[0-9a-f]{64}$/.test(card?.secretHex || '')) throw new Error('the card module made no card');
  const kn = keyNetwork(req.n, config);
  const mpk = kn.kind === 'near' ? kn.mpk : (await getJSON('/api/keyservice/mpk')).mpk;
  const handle = isHandleOf(platform, session?.handle) ? session.handle : null;
  const fields = { network: req.n, height, amount, ...(discord ? { platform } : {}), ...(handle ? { from: handle } : {}) };
  const opts = { meta: linkMeta(fields), ...(kn.kind === 'near' ? { hashToG1: kn.hashToG1 } : {}) };
  const secret = Uint8Array.from(card.secretHex.match(/../g), (h) => parseInt(h, 16));
  let r;
  let s;
  try {
    r = sealCard(secret, req.to, req.n, mpk, opts);
    s = sealCard(secret, req.from, req.n, mpk, opts);
  } finally {
    secret.fill(0);
  }
  const linkFields = { ...fields, recipient: r.bytes, sender: s.bytes };
  let proof;
  if (handle) {
    const j = await postJSON('/api/attestor/session/sender', { card_hash: toHex(senderProofDigest(linkFields)) });
    if (j.x_id !== req.from || j.handle !== handle) throw said('Your X sign-in changed while the card was being made. Reload the page.');
    proof = senderProofParam(j.x_id, j.iat, j.signature);
  }
  const sealed = buildSealedLink({ origin: location.origin, ...linkFields, ...(proof ? { proof } : {}) });
  const fragment = new URL(sealed).hash.slice(1);
  const id = await dropId(fragment);
  let j;
  try {
    j = await postJSON('/api/attestor/drops', { link: fragment });
  } catch (e) {
    throw said(`The site didn't keep the card's link (${siteFailCode(e)}). Nothing was sent.`);
  }
  if (j.id !== id) throw said('The site answered for another card. Nothing was sent.');
  const rec = { p: req.p, want: String(face + FEE_RESERVE_ZATS), cardId: id, path: `/d/${id}`, address: card.address, gift: card.link, stage: 'card' };
  saveRecord(rec);
  return rec;
}

/** Marks the request sent with the card (once per request on the site): from here a second tap only sees the status. */
async function markSent(rec) {
  if (rec.stage !== 'card') return;
  setText('progress', 'Recording the send…');
  let j;
  try {
    j = await postJSON(`/api/attestor/requests/${req.p}`, { request: frag, card: rec.cardId });
  } catch (e) {
    const code = e.body?.error;
    if (code === 'request_already_sent') throw said('This request was already sent from another page. Nothing more was sent. Reload to see it.');
    if (code === 'request_expired') throw said('This request ran out (24 hours). Nothing was sent.');
    if (code === 'not_request_sender' || code === 'no_session') throw said('Your X sign-in on this browser changed. Nothing was sent. Reload the page.');
    if (code === 'request_rate_limited') throw said('You sent many requests in the last hour. Nothing was sent. Try again later.');
    throw said(`The site didn't record the send (${code || errorLine(e)}). Nothing was sent. Try again.`);
  }
  if (j.status !== 'sent' || j.card !== rec.cardId) throw said('The site answered for another card. Reload the page.');
  rec.stage = 'marked';
  saveRecord(rec);
  if (j.created) addToday(sendCents());
}

/**
 * The opened kept cards were spent: not opened again for a balance in this browser, except one that also holds money under
 * 10 confirmations, which the payment could not spend (the engine spends only settled notes) and which stays there.
 */
function keptSpent() {
  for (const c of bal.opened ?? []) if (BigInt(c.sum.pendingZats) === 0n) markKeptEmptied(c.row.f);
}

/** Pays from the opened kept cards in the Web Worker, in one transaction: to the card (and change), proved and sent from this browser. */
async function payFromBalance(rec, plan) {
  if (rec.txid) return; // this tab already handed a payment to the network: never a second one
  step('rstep-build', 'active');
  const outputs = [{ address: rec.address, zats: Number(plan.keptZats) }];
  const change = plan.kind === 'covered' && plan.changeZats !== null ? rec.change.address : null;
  await engine.call('pay', { outputs, change, minConf: FUNDED_CONFIRMATIONS, endpoint }, (p) => {
    const line = progressLine(p);
    if (line) setText('progress', line);
    if (p.stage === 'broadcasting') {
      step('rstep-build', 'done');
      step('rstep-send', 'active');
      // From here the payment may be on the network whatever its answer says: recorded before the answer. A refusal
      // or a busy server (engineErrorKind) undoes it in the tap's error handler.
      rec.txid = p.txid;
      rec.stage = 'broadcast';
      saveRecord(rec);
      if (change) listKept(req.from, rec.change.frag, String(plan.changeZats));
    }
  });
  keptSpent();
  step('rstep-send', 'done');
  show('progress', false);
}

// ---- paying into the card from a wallet (design 3.2): the whole amount, or the part the balance did not cover ----

let watch = null;

function payFace(rec) {
  const gap = BigInt(rec.gapZats);
  const kept = BigInt(rec.keptZats || '0');
  const already = BigInt(rec.inCardZats || '0'); // found in the card by Check the card
  face('pay', kept > 0n || already > 0n ? `Pay the rest: ${zatsToZec(gap)} ${unit}` : `Pay ${zatsToZec(gap)} ${unit}`,
    `Into ${name}'s card, from any Zcash wallet.${kept > 0n ? ` Your balance sent ${zatsToZec(kept)} ${unit}.` : already > 0n ? ` ${zatsToZec(already)} ${unit} is in it already.` : ''} ${discord ? `Keep this page open: once the money is seen, ZecDrop tells ${name} in your chat.` : 'The request is on its way: the link in your post leads to this card.'}`);
  show('pay', true);
  const addr = rec.address;
  const a = $('pay-addr-short');
  a.textContent = addr.length > 20 ? `${addr.slice(0, 10)}…${addr.slice(-6)}` : addr;
  a.title = addr;
  offerLink(rec.path, 'Save this link before you pay: if this page closes, it opens the card, and you can take the money back.');
  showRequest(rec, gap);
  if (config.lightwalletd === false) {
    setFundStatus('off', "This page can't watch the payment here. The card shows the amount once it opens.");
    return showSentActions(rec);
  }
  setFundStatus('', 'Looking for it on the Zcash network…');
  watchCard(rec);
}

async function showRequest(rec, zats) {
  if (zats === null || zats <= 0n) return show('fund-request', false);
  const uri = paymentRequest(rec.address, zats);
  rec.uri = uri;
  setText('fund-request-amount', zatsToZec(zats));
  show('fund-request', true);
  show('fund-qr-box', await drawQr(uri));
}

function setFundStatus(state, text) {
  $('fund-status').dataset.state = state;
  setText('fund-status', text);
}

/** Watches the card until it holds face value + reserve with the confirmations a claim needs (send.js startFunding). */
function watchCard(rec) {
  const want = BigInt(rec.want);
  const gap = BigInt(rec.gapZats);
  const since = Date.now();
  watch ??= createEngine(config.engineDeadlines || {});
  const poll = async () => {
    try {
      const sum = await watch.call('scan', { link: rec.gift, endpoint, minConf: FUNDED_CONFIRMATIONS });
      const st = fundingState(sum, want, Date.now(), { sinceMs: since });
      // Until this page's own payment from the balance is in a block, the wallet still owes the whole gap less what came.
      let ask = st.requestZats;
      if (ask !== null && rec.txid) {
        const s = await watch.call('status', { endpoint, txid: rec.txid }).catch(() => null);
        if (!s?.height) ask = gap - BigInt(sum.balanceZats) > 0n ? gap - BigInt(sum.balanceZats) : null;
      }
      setFundStatus(st.state, st.text);
      setText('fund-warn', st.warn);
      show('fund-warn', !!st.warn);
      show('fund-check-error', false);
      showRequest(rec, ask);
      // In a block: the chat may be told now; the card opens for claiming after a few more (its page says so).
      if (discord && (st.state === 'seen' || st.state === 'funded')) await tellPaid(rec.cardId);
      if (signedOut) {
        watch.terminate();
        watch = null;
        return signInToTell(rec.path);
      }
      if (st.state === 'funded') {
        rec.stage = 'done';
        saveRecord(rec);
        mapSet(SENT_HERE, req.p, { card: rec.cardId, txid: rec.txid ?? null });
        watch.terminate();
        watch = null;
        return sentFace({ path: rec.path, card: rec.cardId, txid: rec.txid, seen: true });
      }
    } catch (e) {
      const line = errorLine(e);
      if (fundingCheckStops(line)) return setFundStatus('stopped', fundingCheckErrorText(line, { network: req.n }));
      setText('fund-check-error', fundingCheckErrorText(line, { network: req.n }));
      show('fund-check-error', true);
    }
    setTimeout(poll, POLL_MS);
  };
  poll();
}

$('copy-amount').addEventListener('click', async (ev) => {
  const amount = $('fund-request-amount').textContent;
  if (await copyText(amount, 'clip-fallback')) flash(ev.target, `Copied ${amount}`);
});
$('copy-address').addEventListener('click', async (ev) => {
  const rec = readJson('sessionStorage', RECORD(req.p));
  if (rec?.address && (await copyText(rec.address, 'clip-fallback'))) flash(ev.target, 'Copied address');
});
$('copy-request').addEventListener('click', async (ev) => {
  const rec = readJson('sessionStorage', RECORD(req.p));
  const amount = $('fund-request-amount').textContent;
  if (rec?.address && amount && (await copyText(paymentRequest(rec.address, zecToZats(amount)), 'clip-fallback'))) flash(ev.target, 'Copied payment request');
});

// ---- sent ----

function showSentActions(rec) {
  const link = `${location.origin}${rec.path}`;
  $('copy-card').dataset.link = link;
  show('sent', true);
  if (discord) return offerLink(rec.path, `This link opens the card, for ${name} and for you.`); // the bot tells them in the chat
  $('tell').href = composeReplyIntent(replyText(req.h, link), req.p); // opened only by the sender's tap
  setText('tell', req.h ? `Tell @${req.h} in this thread` : 'Tell them in this thread');
}

/** The sender's view once the request is sent: Tell them in this thread, Done. */
function sentFace({ path, card, txid = null, seen = false, paid = false }) {
  if (discord) return void discordSentFace({ path, card, txid, seen, paid });
  face('sent', `Sent. ${name} can open it now.`, `It's in a card only ${name} can open. The link in your post leads them to it.`);
  showSentActions({ path });
  setText('txid', txid || '');
  show('txid-line', !!txid);
}

/** Tells the site the money reached the card, so the bot names the recipient in the chat. True once the site has it. */
let told = false;
let signedOut = false; // the session ended, or is another account's now: asking again cannot help
async function tellPaid(card) {
  if (told) return true;
  try {
    const j = await postJSON(`/api/attestor/requests/${req.p}/paid`, { request: frag, card });
    told = j.paid === true;
  } catch (e) {
    signedOut = e.status === 401 || e.status === 403; // anything else: asked again by the next poll
  }
  return told;
}

/** Paid, but the site no longer knows this browser as the sender: signing in again comes back here and tells the chat. */
function signInToTell(path) {
  signedOut = false;
  face('signin', 'Paid. Sign in once more', `The money is in the card, but you're signed out here. Sign in with X again and ZecDrop tells ${name} in your chat.`);
  show('signin', true);
  offerLink(path, `This link opens the card, for ${name} and for you.`);
}

/**
 * Discord, the money on its way or there. A payment from the balance is first watched into a block (`txid`, unless
 * `seen`); then the site is told; `paid` = the site knew already. Both steps repeat until they work, so the chat never
 * hears of money that is not there and a site that was away is asked again.
 */
async function discordSentFace({ path, card, txid, seen, paid }) {
  const links = () => {
    showSentActions({ path });
    setText('txid', txid || '');
    show('txid-line', !!txid);
  };
  const pause = () => new Promise((r) => setTimeout(r, Math.min(POLL_MS, 10_000)));
  if (!paid) {
    face('sending', 'Sent. Waiting for a block', `Keep this page open. Once the payment is in a block, about a minute, ZecDrop tells ${name} in your chat.`);
    links();
    if (txid && !seen && config.lightwalletd !== false) {
      watch ??= createEngine(config.engineDeadlines || {});
      while (!(await watch.call('status', { endpoint, txid }).catch(() => null))?.height) await pause();
      watch.terminate();
      watch = null;
    }
    while (!(await tellPaid(card))) {
      if (signedOut) return signInToTell(path);
      setText('sub', `The payment is in. Telling ZecDrop to post in your chat…`);
      await pause();
    }
  }
  face('sent', `Paid. ${name} hears about it in your chat.`, "No message there after a minute? Tap Post it in ZecDrop's reply to you, or send them the link below.");
  links();
}

for (const id of ['copy-card', 'copy-link']) {
  $(id).addEventListener('click', async (ev) => {
    const { link } = $(id).dataset;
    if (link && (await copyText(link, 'clip-fallback'))) flash(ev.target, 'Copied');
  });
}

/** This tab sent the request earlier (a reload): carry on from where it was, never paying twice. */
function resume(rec) {
  if (rec.stage === 'wallet') return payFace(rec);
  if (rec.stage === 'broadcast' && rec.gapZats) {
    // The balance's part went out (its answer lost): the rest is still owed from a wallet.
    rec.stage = 'wallet';
    saveRecord(rec);
    return payFace(rec);
  }
  if (rec.stage === 'marked') {
    // Marked, and no payment was handed to the network from this tab: the money has not moved. The tap finishes it,
    // into the same card (the balance opens again, or the wallet pays).
    senderFace();
    setError("This request is recorded as sent, but the money hasn't moved yet. Tap Send to finish it into the same card.");
    return;
  }
  return sentFace({ path: rec.path, card: rec.cardId, txid: rec.txid, seen: rec.stage === 'done' });
}

// ---- start ----

if (!req) stashLost ? lostFace() : fallbackFace('unsigned');
else if (signInError) {
  signInFace();
  route().catch(() => {});
} else {
  await route();
}
