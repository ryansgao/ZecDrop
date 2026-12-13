// Send page (/s). Two modes:
//  - "Send by message" (bearer, the default for private channels): makes the card in this browser and hands back the
//    plain https://gift.zodl.com/#… link. Anyone holding it can claim. No X lookup, no key service, no sign-in.
//  - "Post to @handle" (x): makes the card, seals two envelopes (recipient, sender) with packages/seal, and hands back
//    the sealed link to post, the card address to fund, and an optional backup. Testnet (t) seals to the NEAR key
//    network with the pinned GATE and MPK (js/near-constants.js, FORMAT-v1 §3.1); regtest (r) to the mock key service's MPK.
// Signing in with X here is optional and recommended (BACKLOG A2): the attestor then signs that this link was made by a
// browser signed in as @handle, and the claim page shows "@handle — checked with X" before the recipient signs in.
// Design: docs/design.html sections 2 and 2b. Format: docs/FORMAT-v1.md sections 1-3, 5 and 6.
import { buildSealedLink, linkMeta, parseSealedLink, sealCard, senderProofDigest, senderProofParam } from '/lib/seal.browser.js';
import { $, checkedSender, copyText, flash, getJSON, keyNetwork, loadCardModule, loadConfig, postJSON, setText, show } from './common.js';
import { createEngine, LIGHTWALLETD_PATH } from './engine.js';
import {
  accountName, aboveDust, dropId, shortLinkFailText, safeBirthdayHeight, latestBlockHeight, tipBirthday, TIP_BIRTHDAY_MARGIN, bearerShareText, composeIntent, errorLine, fundingAmount, isGiftLink, isNewAccount, normAmount,
  keepDaysOf, normHandle, normXId, parseSendFragment, postFirstText, reclaimNeedsConfirm, replyText, sendModeFor, shortLinkNote, sendSignInErrorText, sendSignInReturn, senderScopeText, shownHandle, toHex,
  FEE_RESERVE_ZATS, FUNDED_CONFIRMATIONS, fundingCheckErrorText, fundingCheckStops, fundingState, fundStepText, paymentRequest, qrPathData, zatsToZec, zecToZats,
} from './util.js';
import { insecurePageText, recipientNeedsConfirm, siteFailCode, STORAGE_BLOCKED_TEXT, UNTAGGED_POST_TEXT, xProfileLink, unsignedSenderLine, RECLAIM_IS_RECIPIENT_TEXT } from './util.js'; // G2, own line: keeps merges small
import { CARD_MODULE_SLOW_TEXT, CARD_MODULE_WAIT_MS, MAKE_REQUEST_WAIT_MS, MAKE_SLOW_TEXT, makeWaitMs, SENDER_CHECK_FAILED_TEXT, within } from './util.js'; // time limits (util.js), own line: keeps merges small
import { CARD_GOT_MONEY_QUESTION, claimHereLink, replaceCardQuestion, staleCardText } from './util.js'; // H1 fixes, own line: keeps merges small
import { markSignedIn, seenSignedIn } from './common.js'; // H1 review, own line: keeps merges small

// What survives the trip to X sign-in (this tab only): the send link's fragment and what was typed.
const SEND_STASH = 'zecdrop-send-pending';
const STASHED_FIELDS = ['to', 'amount', 'from', 'height', 'network'];

const config = await loadConfig();
// sealed: the long link; postLink: what to post (the short link when the site kept one, else the long link).
const state = { card: null, sealed: null, postLink: null, cardModule: null, recipient: null, reclaim: null };
// The signed-in sender ({ x_id, handle, expires } from the attestor's session), or null. Only a session with a handle
// can sign for a link (the proof names the handle); X always gives one, the claim page's mock sign-in does not.
let sender = null;
const signedInId = () => sender?.x_id ?? null;

// Back from X sign-in (#signed_in=1 or #error=…): put the send link and the typed fields back, then drop the fragment.
const signInReturn = sendSignInReturn(location.hash);
let restored = null;
if (signInReturn) {
  try {
    restored = JSON.parse(sessionStorage.getItem(SEND_STASH) || 'null');
  } catch {
    restored = null;
  }
  try {
    sessionStorage.removeItem(SEND_STASH);
  } catch {
    // storage blocked: nothing was stashed either (the sign-in tap says so before leaving)
  }
  const hash = typeof restored?.hash === 'string' && !sendSignInReturn(restored.hash) ? restored.hash : '';
  history.replaceState(null, '', `/s${hash}`);
}

// A new link pasted into the address bar of a tab that already shows one changes only the part after '#', which a
// browser applies without loading the page again; this page reads its link once at load, so it would keep showing the
// old card. The page's own address rewrites use history.replaceState, which fires no hashchange.
window.addEventListener('hashchange', () => location.reload());

show('dev-banner', config.mode === 'mock');
show('handle-ok', !!(config.lookup || config.devResolver)); // the label offers @handle wherever resolveAccount can look one up
if (!(config.lookup || config.devResolver)) {
  // No @handle lookup on this site: both fields take an X account number.
  $('to').placeholder = 'X account number';
  $('from').placeholder = 'your X account number';
}
// Regtest is the dev server's chain: no visitor's wallet pays it and the live site cannot watch it (H1 fix 12).
if (config.mode !== 'mock') $('network').querySelector('option[value="r"]')?.remove();
$('network').value = config.network || 't';

// ---- presentation: the three steps (main[data-step]), the unit, the short address (design Z2; no behaviour) ----

/** Shows step `n` of 3 (1: the form, 2: pay, 3: share): the page's CSS picks what shows; the step's heading gets focus. */
function setStep(n) {
  document.querySelector('main').dataset.step = String(n);
  scrollTo(0, 0);
  const vis = n === 1 ? $('form') : [$('result'), $('bearer-result')].find((el) => !el.hidden)?.querySelector(`.step-${n}`);
  vis?.querySelector('h1')?.focus({ preventScroll: true });
}
$('to-step-1').addEventListener('click', () => setStep(1));
$('to-step-2').addEventListener('click', () => setStep(2));
$('to-step-2b').addEventListener('click', () => setStep(2));
$('to-step-3').addEventListener('click', () => setStep(3));

/** "testnet ZEC" on testnet and regtest, "ZEC" on mainnet: after every amount on the page. */
const unitOf = (network) => (network === 'm' ? 'ZEC' : 'testnet ZEC');
function showUnit(network) {
  for (const el of document.querySelectorAll('.unit-name')) el.textContent = unitOf(network);
  for (const el of document.querySelectorAll('.testnet-line')) el.hidden = network === 'm';
  for (const el of document.querySelectorAll('.mainnet-line')) el.hidden = network !== 'm';
}
showUnit($('network').value);
$('network').addEventListener('change', () => {
  if (!onPage.shown) showUnit($('network').value);
});

/** An address as "utest1abcd…qepjfe": first 10 and last 6 characters (the full one is copied, never typed). */
const shortAddress = (a) => (a.length > 20 ? `${a.slice(0, 10)}…${a.slice(-6)}` : a);
function showAddress(section, address) {
  const el = $(section).querySelector('.addr-short');
  el.textContent = shortAddress(address);
  el.title = address;
}

// ---- mode switch ----

// ---- the card on the page (H1 fix 11): out of date after an edit, never replaced or left without asking ----

// shown: the card on screen ({ amount }), or null. copied: its link (or the post, the long link, the backup) went out
// of this page. stale: a form field changed since it was made. moneyAtAnswer: it had money when the sender last said it
// may be replaced (a make asks again if money lands on it before it goes).
const onPage = { shown: null, copied: false, stale: false, moneyAtAnswer: false };

function shown(card, f) {
  onPage.shown = { amount: f.amount, network: f.network };
  onPage.copied = false;
  setStale(false);
}

/** Money was seen on the card on screen (in a block, short, enough, or already moved out). */
function cardHasMoney() {
  return ['short', 'seen', 'funded', 'claimed'].includes($('fund-status').dataset.state);
}

/** Money is on the card on screen and still there (not claimed): replacing it would lose track of that money. */
function moneyOnCard() {
  return cardHasMoney() && $('fund-status').dataset.state !== 'claimed';
}

/** Before the card on screen goes away: true to go on (nothing to lose, or the sender said yes). */
function mayReplaceCard() {
  if (!onPage.shown) return true;
  const money = moneyOnCard();
  const q = replaceCardQuestion({ copied: onPage.copied, money });
  if (q && !confirm(q)) return false;
  onPage.moneyAtAnswer = money;
  return true;
}

/** Marks the card on screen out of date (or current again): its pay buttons ask for what it was made with. */
function setStale(on) {
  onPage.stale = on;
  for (const el of document.querySelectorAll('.stale-note')) {
    el.textContent = on ? staleCardText(onPage.shown.amount, onPage.shown.network) : '';
    el.hidden = !on;
  }
  for (const id of ['copy-amount', 'copy-request', 'copy-address', 'copy-bearer-address']) $(id).disabled = on;
  if (on) show('fund-request', false);
  else if (funding.request) show('fund-request', true);
}

for (const id of ['to', 'from', 'amount', 'height', 'network']) {
  $(id).addEventListener('input', () => {
    if (onPage.shown && !onPage.stale) setStale(true);
  });
}

function linkWentOut() {
  onPage.copied = true;
}

// Leaving the page while the card's money may be on its way and no copy of its link left the page (a phone can close a
// tab without asking: this is the desktop net).
addEventListener('beforeunload', (e) => {
  if (!onPage.shown || onPage.copied) return;
  const st = $('fund-status').dataset.state;
  if (st === 'off' || st === 'claimed') return;
  e.preventDefault();
  e.returnValue = '';
});

function mode() {
  return $('mode-x').checked ? 'x' : 'bearer';
}
function applyMode() {
  stopFunding();
  show('x-fields', mode() === 'x');
  show('result', false);
  show('bearer-result', false);
  show('form-error', false);
  if (mode() === 'x') loadSender(); // only Post mode signs anyone in: Send by message never asks the attestor
}
$(sendModeFor(location.hash) === 'x' || restored?.mode === 'x' ? 'mode-x' : 'mode-bearer').checked = true;
let modeShown = mode();
function modeChanged() {
  if (!mayReplaceCard()) {
    $(modeShown === 'x' ? 'mode-x' : 'mode-bearer').checked = true; // the sender kept the card: stay where it is
    return;
  }
  modeShown = mode();
  onPage.shown = null;
  makeSeq++; // a make still running would draw its card under this mode: it stops itself at its next step
  $('make').disabled = false;
  $('make').textContent = 'Make card';
  applyMode();
}
$('mode-x').addEventListener('change', modeChanged);
$('mode-bearer').addEventListener('change', modeChanged);

// Bot send link: #to=<recipient id>&a=<amount>&from=<sender id> (FORMAT-v1 §6). The page shows each value and lets
// the user correct it; nothing is acted on until "Make card" is tapped. Neither to= nor from= is trusted silently:
// anyone can write a send link, so a recipient or a reclaim account taken from it needs an explicit tick
// (recipientNeedsConfirm, reclaimNeedsConfirm). The extension's h=<handle> (when x.com shows no numeric id) fills the
// field as @handle for the usual lookup, and needs the same tick; the card is keyed to the id the lookup returns.
const frag = parseSendFragment(location.hash);
if (frag.to) $('to').value = frag.to;
else if (frag.handle) $('to').value = `@${frag.handle}`;
if (frag.amount) $('amount').value = frag.amount;
$('from').value = frag.from || '';
// The reclaim field follows the signed-in sender until the user types in it.
let fromTyped = false;
if (restored) {
  for (const k of STASHED_FIELDS) if (typeof restored[k] === 'string') $(k).value = restored[k];
  if (!$('network').value) $('network').value = config.network || 't'; // a stashed network this page no longer offers
  fromTyped = !!restored.fromTyped;
}
if (signInReturn?.kind === 'error') {
  setText('sender-error', sendSignInErrorText(signInReturn.error));
  show('sender-error', true);
}

// Settles once the live-tip birthday is in the field (or the lookup gave up). "Make card" waits for it, at most
// TIP_WAIT_MS: a card made on the clock estimate starts its scan ~50,000 testnet blocks early, which made a live claim
// scan for over 3 minutes (2026-12-11) instead of seconds. 5 s: GetLatestBlock answers in under 1 s live, so the wait
// only runs out when the light-wallet server is down, and then the clock estimate is only slower to scan, never wrong.
// Once "Make card" stops waiting (tipClosed), a tip that arrives later leaves the card being made, and the field and note
// it was made from, alone: it is held (lateTip) and applied when "Make card" is pressed again, for the next card.
let tipReady = Promise.resolve();
let tipClosed = false;
let lateTip = null;
let applyTip = () => {};
const TIP_WAIT_MS = 5000;
if (config.devTip) {
  getJSON('/api/dev/tip')
    .then((t) => {
      if (!$('height').value) $('height').value = String(t.height);
      setText('height-note', `Prefilled from the dev server (${t.source}).`);
    })
    .catch(() => setText('height-note', 'Enter a block height at or before funding.'));
} else {
  const est = safeBirthdayHeight($('network').value, Date.now());
  if (est && !$('height').value) {
    $('height').value = String(est);
    setText('height-note', 'Estimated from the clock, kept a few days early on purpose (an early height only makes scanning slower). Change it if you know the current block.');
  } else {
    setText('height-note', 'Enter a block height at or before funding.');
  }
  // The site's light-wallet server knows the real tip: a birthday a few blocks back makes claiming scan seconds, not
  // the days the clock estimate leaves. Only for the network that server serves, and only if nobody typed a height.
  if (config.lightwalletd && $('network').value === (config.network || 't')) {
    const shown = $('height').value;
    applyTip = (tip) => {
      if (!tip || $('height').value !== shown || $('network').value !== (config.network || 't')) return;
      const birthday = tipBirthday($('network').value, tip, Date.now());
      if (birthday === null) {
        setText('height-note', `The Zcash network server's latest block (${tip}) is further ahead than the clock allows, so this page kept ` +
          'the clock estimate (a few days early on purpose: claiming may take a few minutes longer to find the money). Change it if you know the current block.');
        return;
      }
      $('height').value = String(birthday);
      setText('height-note', `From the latest block (${tip}), ${TIP_BIRTHDAY_MARGIN} blocks back.`);
    };
    tipReady = latestTip()
      .then((tip) => {
        if (tipClosed) lateTip = tip;
        else applyTip(tip);
      })
      .catch(() => {});
  }
}

/** Chain tip from the site's light-wallet server (gRPC-web GetLatestBlock), or null. */
async function latestTip() {
  // No cookies: the X sign-in session must not go out on a chain read (the front strips them too; G2 review).
  const r = await fetch('/api/lightwalletd/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLatestBlock', {
    method: 'POST',
    headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' },
    body: new Uint8Array(5),
    cache: 'no-store',
    credentials: 'omit',
  });
  if (!r.ok) return null;
  return latestBlockHeight(new Uint8Array(await r.arrayBuffer()));
}

// ---- X accounts (Post mode only) ----

/** X lookup: handle or id -> { id, handle, name, created_at, followers }, null for an account that does not exist, or
 *  { error: true } when the handle lookup itself failed (busy, rate limited, down): the account may well exist. */
async function resolveAccount(input) {
  const id = normXId(input);
  if (!config.devResolver) {
    if (id) return { id, handle: null };
    const h = normHandle(input);
    if (!h || !config.lookup) return null;
    try {
      return await getJSON(`/api/attestor/lookup?handle=${encodeURIComponent(h)}`, { timeoutMs: MAKE_REQUEST_WAIT_MS });
    } catch (e) {
      return /: (no_such_account|bad_handle|HTTP 404)$/.test(String(e?.message)) ? null : { error: true };
    }
  }
  const q = id ? `id=${id}` : normHandle(input) ? `handle=${normHandle(input)}` : null;
  if (!q) return null;
  try {
    return await getJSON(`/api/dev/x-user?${q}`, { timeoutMs: MAKE_REQUEST_WAIT_MS });
  } catch {
    return id ? { id, handle: null } : null;
  }
}

/** The lookup's answer under the To field: "✓ @alice · joined 2019 · 1,200 followers · X account #1234", and a red line for a new account. */
function describe(u) {
  const el = document.createDocumentFragment();
  const parts = [];
  if (u.created_at) parts.push(`joined ${u.created_at.slice(0, 4)}`);
  if (u.followers != null) parts.push(`${Number(u.followers).toLocaleString('en-US')} followers`);
  parts.push(`X account #${u.id}`);
  if (u.handle) {
    const ok = document.createElement('span');
    ok.className = 'okmark';
    ok.textContent = `✓ @${u.handle}`;
    el.append(ok);
  }
  const rest = document.createElement('span');
  rest.className = 'muted';
  rest.textContent = `${u.handle ? ' · ' : ''}${parts.join(' · ')}${u.mocked ? ' (mock lookup)' : ''}`;
  el.append(rest);
  if (isNewAccount(u.created_at)) {
    const warn = document.createElement('span');
    warn.className = 'newacct';
    warn.textContent = "New account (under 30 days). Check it's the right person.";
    el.append(warn);
  }
  return el;
}

const LOOKUP_DOWN = "Couldn't look up @handles just now. Try again in a minute.";
const unknownText = () => (config.devResolver || config.lookup ? 'No X account with that @handle. Check the spelling.' : 'Enter their X account number, not the @handle.');

/** Puts a lookup's answer (text, or describe()'s nodes) into a line. */
function setInfo(id, v) {
  if (typeof v === 'string') setText(id, v);
  else $(id).replaceChildren(v);
}

// A press (mouse, touch or pen) lasts from its down to just after its click. Pressing a button blurs the field being
// edited, whose change event looks the account up; a line shown or hidden in between would move the button between press
// and release, and the release would land elsewhere: a lost click (review round 3). So the lines the lookups and the
// session read show or hide wait for the press to end. Only what is drawn waits: the state they set does not.
let pressing = false;
let pressCap = null;
const afterPress = [];
function whenNotPressed(draw) {
  if (pressing) afterPress.push(draw);
  else draw();
}
function pressEnded() {
  clearTimeout(pressCap);
  pressing = false;
  for (const draw of afterPress.splice(0)) draw();
}
for (const t of ['pointerdown', 'mousedown']) {
  addEventListener(t, () => {
    pressing = true;
    clearTimeout(pressCap);
    pressCap = setTimeout(pressEnded, 3000); // a press whose end never reaches the page (released outside the window)
  }, true);
}
// After the click: its handler runs first, with the page as it was when the press began.
for (const t of ['pointerup', 'pointercancel', 'mouseup', 'click']) addEventListener(t, () => setTimeout(pressEnded), true);

let lookupSeq = 0;
async function lookup() {
  const seq = ++lookupSeq;
  const v = $('to').value.trim();
  state.recipient = null;
  if (!v) return whenNotPressed(() => seq === lookupSeq && show('to-info', false));
  const u = await resolveAccount(v);
  if (seq !== lookupSeq) return;
  state.recipient = u?.error ? null : u;
  state.recipientLookupDown = !!u?.error;
  whenNotPressed(() => {
    if (seq !== lookupSeq) return;
    setInfo('to-info', u?.error ? LOOKUP_DOWN : u ? describe(u) : unknownText());
    show('to-info', true);
    toConfirmRow();
  });
}
/** The recipient came from the link: a tap to see the account on X, and the tick that says it is the person meant. */
function toConfirmRow() {
  const need = !!state.recipient && recipientNeedsConfirm({ toValue: $('to').value, linkTo: frag.to, linkHandle: frag.handle });
  if (need) {
    $('to-profile').href = xProfileLink(state.recipient.id); // same tab, only on the sender's tap
    setText('to-profile', state.recipient.handle ? `@${normHandle(state.recipient.handle)} on X` : `X account #${state.recipient.id} on X`);
    show('to-handle-hint', !!(config.lookup || config.devResolver));
  }
  show('to-confirm-row', need);
}
$('to').addEventListener('input', () => {
  $('to-confirm').checked = false; // a tick belongs to the value it was given for
  ++lookupSeq; // a lookup still out answers for the old value: dropped (a slow one for the link's h= drew its account here)
  state.recipient = null;
  show('to-confirm-row', false);
});
$('to').addEventListener('change', lookup);
if ($('to').value) lookup();

/** The reclaim account, resolved and shown as "@handle (X account #N)" with the new-account warning. */
let fromSeq = 0;
async function lookupFrom() {
  const seq = ++fromSeq;
  const v = $('from').value.trim();
  state.reclaim = null;
  if (!v) {
    whenNotPressed(() => {
      if (seq !== fromSeq) return;
      show('from-info', false);
      show('from-confirm-row', false);
    });
    return;
  }
  const u = await resolveAccount(v);
  if (seq !== fromSeq) return;
  state.reclaim = u?.error ? null : u;
  state.reclaimLookupDown = !!u?.error;
  whenNotPressed(() => seq === fromSeq && drawFrom(u));
}
function drawFrom(u) {
  if (u?.error) {
    setText('from-info', LOOKUP_DOWN);
  } else if (!u) {
    setText('from-info', unknownText());
  } else {
    const h = normHandle(u.handle);
    const frag = document.createDocumentFragment();
    const own = u.id === signedInId();
    const who = h ? `@${h}` : `X account #${u.id}`;
    frag.append(own ? `You (${who}) can take it back until it's claimed.` : `${who} can take it back until it's claimed.`);
    const rest = document.createElement('span');
    rest.className = 'muted';
    const facts = own ? [] : [h ? `X account #${u.id}` : '', u.created_at ? `joined ${u.created_at.slice(0, 4)}` : ''].filter(Boolean);
    rest.textContent = `${facts.length ? ` ${facts.join(' · ')}` : ''}${u.mocked ? ' (mock lookup)' : ''}`;
    frag.append(rest);
    if (isNewAccount(u.created_at)) {
      const warn = document.createElement('span');
      warn.className = 'newacct';
      warn.textContent = "New account (under 30 days). Make sure it's yours.";
      frag.append(warn);
    }
    setInfo('from-info', frag);
  }
  show('from-info', true);
  show('from-confirm-row', !!state.reclaim && reclaimNeedsConfirm({ reclaimId: u.id, linkFrom: frag.from, signedIn: signedInId() }));
}
$('from').addEventListener('input', () => {
  $('from-confirm').checked = false; // a tick belongs to the value it was given for
  state.reclaim = null;
  fromTyped = true;
});
$('from').addEventListener('change', lookupFrom);
if ($('from').value) lookupFrom();

/**
 * One way to say who you are (design Z2 recheck 2): signing in makes the take-back account you, shown as a line with
 * Change; the take-back field itself shows only when asked for (Take it back without signing in, Change), when it holds
 * another account (a send link's from=, a value typed earlier), or when a form error is about it.
 */
let fromOpen = false;
function drawFromField() {
  const v = $('from').value.trim();
  const own = !!sender && v === String(sender.x_id);
  const field = fromOpen || (!!v && !own);
  show('from-field', field);
  show('from-open', !field);
  $('from-open').textContent = own ? 'Change' : 'Take it back without signing in';
}
$('from-open').addEventListener('click', () => {
  fromOpen = true;
  drawFromField();
  $('from').focus();
});
drawFromField();

/** The link named a reclaim account other than the signed-in sender: say so, and use the sender's own account. */
function fromNote() {
  const me = signedInId();
  if (!me || !frag.from || frag.from === me) return whenNotPressed(() => show('from-note', false));
  resolveAccount(frag.from).then((u) => whenNotPressed(() => {
    if (signedInId() !== me) return;
    const who = u?.handle ? `@${normHandle(u.handle)}` : `X account #${frag.from}`;
    setText('from-note', `The link you opened asked for a take-back copy for ${who}, which isn't the account you're signed in with. ` +
      "It goes to your account unless you change it.");
    show('from-note', true);
  }));
}

// ---- the sender's X sign-in (optional, recommended; BACKLOG A2) ----

function drawSender() {
  show('sender-session', !!sender);
  show('sender-signin', !sender);
  if (sender) {
    setText('sender-name', `@${sender.handle}`);
    setText('sender-scope', senderScopeText(sender)); // what this sign-in can do on this browser (BACKLOG A2 review)
    show('sender-error', false);
    show('sender-mock', false);
  }
}

/** Shows who is signed in (or the sign-in offer) and points the untouched reclaim field at the signed-in account. */
function setSender(s) {
  sender = s && normXId(s.x_id) && /^[A-Za-z0-9_]{1,15}$/.test(s.handle || '') ? s : null;
  markSignedIn(!!s); // only an answer from the site, or a sign-out, gets here: never a failed read
  whenNotPressed(drawSender);
  if (!fromTyped) {
    const want = sender ? sender.x_id : frag.from || '';
    if ($('from').value !== want) {
      $('from').value = want;
      $('from-confirm').checked = false;
      lookupFrom();
    }
  }
  if (state.reclaim) lookupFrom(); // re-word "the account you are signed in with"
  drawFromField();
  fromNote();
}

let senderLoad = null;
let senderAnswered = false; // a session read here has answered (formChecks: the reclaim tick depends on who is signed in)
/**
 * Asks the attestor who is signed in (once; again after a failure or once reset). Resolves true when it answered
 * (setSender has run, with the sender or null), false when it did not, or answered with an error: then nothing on the
 * page changes and the next call asks again. Not common.js readSession, which reads any failure as "not signed in".
 */
function loadSender() {
  senderLoad ??= postJSON('/api/attestor/session', {}, { timeoutMs: MAKE_REQUEST_WAIT_MS }).then(
    (s) => {
      setSender(s.signed_in && normXId(s.x_id) ? s : null);
      senderAnswered = true;
      return true;
    },
    () => {
      senderLoad = null;
      // Nothing says this browser is signed in: offer the sign-in, and Make card goes on without the sender proof.
      if (!sender && !signInSeen()) whenNotPressed(() => !sender && show('sender-signin', true));
      return false;
    },
  );
  return senderLoad;
}

/**
 * Whether this browser shows signs of a send-page sign-in: this tab is back from X sign-in, or a session read here said
 * "signed in" and none has said "signed out" since. Only then does a failed session read stop Make card (review R11): a
 * card made without the proof of someone who is signed in would look like a stranger's.
 */
function signInSeen() {
  return !!signInReturn || seenSignedIn();
}

$('sender-signin-btn').addEventListener('click', () => {
  show('sender-error', false);
  if (config.mode === 'mock') {
    show('sender-mock', true);
    $('sender-mock-id').focus();
    return;
  }
  // Real X sign-in through the attestor, session only (no card yet). Runs only inside this tap.
  const stash = { hash: location.hash, mode: mode(), fromTyped };
  for (const k of STASHED_FIELDS) stash[k] = $(k).value;
  try {
    sessionStorage.setItem(SEND_STASH, JSON.stringify(stash));
  } catch {
    // storage blocked (it can throw on any use): the sign-in's cookie is refused too, so stay on the page and say so
    setText('sender-error', STORAGE_BLOCKED_TEXT);
    return show('sender-error', true);
  }
  location.assign(`/api/attestor/oauth/start?${new URLSearchParams({ return_to: `${location.origin}/s`, signin: '1' })}`);
});

$('sender-mock-go').addEventListener('click', async () => {
  const id = normXId($('sender-mock-id').value);
  const handle = $('sender-mock-handle').value.trim().replace(/^@/, '');
  if (!id || !/^[A-Za-z0-9_]{1,15}$/.test(handle)) {
    setText('sender-error', 'Enter an X account number and a handle.');
    return show('sender-error', true);
  }
  $('sender-mock-go').disabled = true;
  try {
    setSender(await postJSON('/api/attestor/session/mock', { x_access_token: `mock:${id}`, handle }));
  } catch (e) {
    setText('sender-error', `Couldn't sign in: ${errorLine(e)}`);
    show('sender-error', true);
  } finally {
    $('sender-mock-go').disabled = false;
  }
});

$('sender-signout').addEventListener('click', async () => {
  $('sender-signout').disabled = true;
  try {
    await postJSON('/api/attestor/session/end', {});
    setSender(null);
  } catch {
    flash($('sender-signout'), "Couldn't sign out. Try again");
  } finally {
    $('sender-signout').disabled = false;
  }
});

// ---- make the card ----

/** Shows a form error under the part of the form it is about: the take-back field (`near` 'from'), else Make card. */
function fail(msg, near = null) {
  if (near === 'from') {
    fromOpen = true; // the error is about the take-back field: it shows
    drawFromField();
    $('from-confirm-row').after($('form-error'));
  }
  else $('make').after($('form-error'));
  setText('form-error', msg);
  show('form-error', true);
}

/**
 * Every check of the form that needs no network, for the current mode, in the order a make says them: shows the first
 * error and returns undefined, else the commonFields values. Make card runs it before "Replace this card?" (review 3), so
 * a form error never costs the card on the page; the makes run it again once their lookups have answered. What waits for
 * an answer passes until it has one: an account not looked up yet (`toLooked`, `fromLooked`), and the reclaim tick, which
 * depends on who is signed in (`senderRead`; before it, only once a session read here has answered).
 */
function formChecks({ toLooked = false, fromLooked = false, senderRead = false }) {
  const insecure = insecurePageText(location);
  if (insecure) return fail(insecure);
  const post = mode() === 'x';
  const rec = state.recipient;
  if (post && !rec && (toLooked || !$('to').value.trim())) {
    const typed = $('to').value.trim(); // looked up and not found: say so, as the line under the field does
    return fail(typed ? (state.recipientLookupDown ? LOOKUP_DOWN : unknownText()) : config.lookup || config.devResolver ? "Enter who it's for: their @handle." : 'Enter their X account number.');
  }
  if (post && rec && recipientNeedsConfirm({ toValue: $('to').value, linkTo: frag.to, linkHandle: frag.handle }) && !$('to-confirm').checked) {
    toConfirmRow();
    return fail(`The link you opened chose who gets it: ${accountName(rec)}. Anyone can write such a link. ` +
      'Check the account on X, then tick "Yes, this is who I mean", or change it.');
  }
  const f = commonFields();
  if (!f || !post) return f;
  const fromRaw = $('from').value.trim();
  const senderId = fromRaw ? state.reclaim?.id ?? null : null;
  if (fromRaw && !senderId && fromLooked) return fail(`Take-back account: ${state.reclaimLookupDown ? LOOKUP_DOWN : 'enter your @handle or X account number, or leave it empty.'}`, 'from');
  const typedSame = !!normXId(fromRaw) && normXId(fromRaw) === normXId($('to').value); // two numbers: no lookup needed
  if (typedSame || (senderId && rec && senderId === rec.id)) return fail(RECLAIM_IS_RECIPIENT_TEXT, 'from');
  if (senderId && (senderRead || senderAnswered) && reclaimNeedsConfirm({ reclaimId: senderId, linkFrom: frag.from, signedIn: signedInId() }) && !$('from-confirm').checked) {
    show('from-confirm-row', true);
    return fail(`The link you opened chose ${accountName(state.reclaim)} to take the money back. ` +
      'Tick "This is my own X account" only if it\'s yours. Otherwise change it or clear it.', 'from');
  }
  return f;
}

/** Amount, network and height, shared by both modes. Returns null after showing the error. */
function commonFields() {
  const amount = normAmount($('amount').value);
  const unit = unitOf($('network').value);
  if (!amount) return fail(`Enter an amount in ${unit}, up to 8 decimals.`);
  if (!aboveDust(amount)) return fail(`The smallest card is 0.0001 ${unit}.`);
  const heightStr = $('height').value.trim();
  if (!/^(0|[1-9][0-9]{0,9})$/.test(heightStr)) {
    // The field sits in the closed "Network and scan height" fold: open it and put the cursor there (H1 fix 13).
    $('height').closest('details').open = true;
    $('height').focus();
    return fail('Enter the birthday height (a block number).');
  }
  return { amount, network: $('network').value, height: Number(heightStr) };
}

function madeBy() {
  const wasm = state.cardModule.kind === 'wasm';
  document.querySelectorAll('.made-by').forEach((el) => {
    el.textContent = wasm ? 'Your browser made the card key. No server saw it.' : 'Made by the dev server (dev only).';
  });
  show('cli-banner', !wasm);
}

async function newCard({ network, height, amount }) {
  try {
    state.cardModule ??= await loadCardModule(config, { timeoutMs: CARD_MODULE_WAIT_MS });
  } catch (e) {
    if (e.timeout) throw Object.assign(new Error(CARD_MODULE_SLOW_TEXT), { said: true }); // the line names the slow step
    throw e;
  }
  const card = await state.cardModule.newCard(network, height, amount);
  if (!card || !/^[0-9a-f]{64}$/.test(card.secretHex || '')) throw new Error('card module returned no secret');
  return card;
}

/** "Send by message": the card itself is the message. No X, no key service, no sign-in. `live` as for makeSealed. */
/** The amounts and units of the card just made: what to pay (face value + fee reserve) and what they get. */
function showAmounts(f) {
  document.querySelectorAll('.fund-amount').forEach((el) => (el.textContent = fundingAmount(f.amount)));
  document.querySelectorAll('.face-amount').forEach((el) => (el.textContent = f.amount));
  showUnit(f.network);
}

async function makeBearer(live) {
  const f = formChecks({});
  if (!f) return;
  const card = live(await newCard(f));
  if (!isGiftLink(card.link)) throw new Error('card module gave no gift.zodl.com link');
  if (!takeDownCard()) return;
  state.card = card;
  $('bearer-link').value = card.link;
  setText('bearer-here-link', claimHereLink(location.origin, card.link));
  show('bearer-zodl-testnet', f.network !== 'm'); // the store Zodl opens main-network cards only (H1 fix 17)
  setText('bearer-address', card.address);
  showAddress('bearer-result', card.address);
  showAmounts(f);
  const canShare = typeof navigator.share === 'function';
  show('share-link', canShare);
  const testnet = f.network !== 'm';
  show('bearer-link-name', !testnet);
  show('bearer-zodl-name', testnet);
  setText('bearer-link-line', testnet ? 'For Zodl on mainnet. Nothing opens it on testnet yet.' : "Hidden here because it's the money.");
  if (testnet) {
    // Testnet (H1-F4): no Zodl build opens the card, so the link for this site is the card link and the step's one amber
    // button. The gift.zodl.com form gets no Copy at all: nothing on testnet opens it (design Z2 G4). Share, which hands
    // out that form (D4), stays in the step's Details.
    $('bearer-result').querySelector('.step-3 details.fold').append($('bearer-link-row'));
    show('bearer-link-row', false);
    $('copy-bearer-here-2').className = 'primary';
    $('copy-bearer-here-2').textContent = 'Copy link';
    $('bearer-actions').prepend($('copy-bearer-here-2'));
    $('copy-link').className = 'pill';
    $('copy-link').textContent = 'Copy';
    $('bearer-link-row').append($('copy-link'));
    // Share hands out the same gift.zodl.com form (D4), so on testnet it sits with that form in Details and says what
    // the friend does with it, instead of a second button under Copy link that looks alike (design Z2 recheck 2).
    $('bearer-link-row').after($('share-zodl-row'));
    setText('share-zodl-line', `Your share sheet sends the Zodl form with a note: to open it, they change gift.zodl.com/ in it to ${location.host}/c.`);
    $('share-zodl-row').append($('share-link'));
    $('share-link').className = 'pill';
    show('share-zodl-row', canShare);
  } else {
    show('bearer-link-row', true);
    $('bearer-result').querySelector('.step-3 .ticket').prepend($('bearer-link-row'));
    $('bearer-link-row').after($('bearer-here-row'));
    $('copy-bearer-here-2').className = 'pill';
    $('copy-bearer-here-2').textContent = 'Copy';
    $('bearer-here-row').append($('copy-bearer-here-2'));
    $('copy-link').textContent = 'Copy link';
    $('bearer-actions').append($('share-link'));
    show('share-zodl-row', false);
    $('share-link').className = 'primary';
    // No share sheet: Copy link is the share step's one amber button, under the ticket (presentation only).
    if (canShare) {
      $('copy-link').className = 'pill';
      $('bearer-link-row').append($('copy-link'));
    } else {
      $('copy-link').className = 'primary';
      $('bearer-actions').prepend($('copy-link'));
    }
  }
  madeBy();
  shown(card, f);
  startFunding('bearer-result', card, f);
  show('bearer-result', true);
  $('bearer-result').dataset.ready = '1';
  setStep(2);
}

/**
 * The sender proof for a sealed card (FORMAT-v1 §2 key p): the attestor signs the session's id and handle over the
 * hash of the link's other keys. The hash leaves this page; the envelopes do not. Returns the `p` value, or null after
 * saying why (no card is handed out then: the sender asked for a checked link).
 */
async function senderProof(signer, linkFields, live) {
  let j;
  try {
    j = await postJSON('/api/attestor/session/sender', { card_hash: toHex(senderProofDigest(linkFields)) }, { timeoutMs: MAKE_REQUEST_WAIT_MS });
  } catch (e) {
    live();
    if (e.status === 401 || e.status === 409) {
      senderLoad = null;
      live(await loadSender());
      fail('Your X sign-in on this browser has ended (signed out, or its time ran out), so the card was not made. ' +
        'Sign in again, or make it without signing in.');
      return null;
    }
    fail(`Could not get your X sign-in checked just now (${errorLine(e)}). Try again, or sign out to make the card without it.`);
    return null;
  }
  live();
  if (j.x_id !== signer.x_id || j.handle !== signer.handle) {
    // Signed in again as someone else in another tab meanwhile: the handle in from= would not match the proof.
    senderLoad = null;
    live(await loadSender());
    fail('Your X sign-in changed while the card was being made. Check who is signed in above, then make the card again.');
    return null;
  }
  return senderProofParam(j.x_id, j.iat, j.signature);
}

/** Under the result: what the claim page will show about the sender, checked here the way the claim page checks it. */
async function showSenderLine(signer, sealed) {
  show('sender-line', false);
  $('sender-line').classList.remove('warn-text');
  if (!signer) {
    setText('sender-line', unsignedSenderLine(parseSealedLink(sealed).from));
    return show('sender-line', true);
  }
  const who = await checkedSender(parseSealedLink(sealed), config);
  if (state.sealed !== sealed) return;
  if (who) {
    setText('sender-line', `They'll see it's from @${shownHandle(who.handle)}, checked with X.`);
  } else {
    $('sender-line').classList.add('warn-text');
    setText('sender-line', "Your sign-in was added to the link, but this page couldn't confirm it just now, " +
      'so they may see the sender as unchecked.');
  }
  show('sender-line', true);
}

const SHORT_WAIT_MS = 5000;

/**
 * The short link for a sealed link (BACKLOG A3/A4): the site keeps the link's public fields (envelopes and the fields
 * they bind; nothing that opens the card) under the hash of the fragment, and /d/<id> gives X a preview. The id is
 * checked here against the page's own hash of the link it made, and the short link must answer on this site (a host
 * that does not forward /d/ would make it dead). Returns { url } or { error: <code> }; on any failure the long link is
 * posted instead, which works the same.
 */
async function shortLink(sealed) {
  const fragment = new URL(sealed).hash.slice(1);
  try {
    const id = await dropId(fragment);
    const made = async () => {
      const j = await postJSON('/api/attestor/drops', { link: fragment });
      if (j.id !== id || j.path !== `/d/${id}`) return { error: 'mismatch' };
      const r = await fetch(`/d/${id}`, { method: 'HEAD', cache: 'no-store', redirect: 'manual' });
      return r.ok ? { url: `${location.origin}/d/${id}`, keepDays: keepDaysOf(j.keep_days) } : { error: 'not_served' };
    };
    return await Promise.race([made(), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), SHORT_WAIT_MS))]);
  } catch (e) {
    return { error: siteFailCode(e) };
  }
}

/**
 * "Post to @handle": seal to the recipient's X id (and the sender's, for reclaim), post the sealed link. `live(x)` returns
 * x while this make is still the one on screen and throws once it is not (Make card stopped it for taking too long): it
 * follows every wait, so a make that was stopped says and shows nothing when its late answers come in.
 */
async function makeSealed(live) {
  if (!state.recipient) live(await lookup());
  if (!formChecks({ toLooked: true })) return;
  // A signed-in sender's link carries the proof: never race the session check, and never guess it when it did not answer.
  if (!live(await loadSender()) && (sender || signInSeen())) return fail(SENDER_CHECK_FAILED_TEXT);
  if ($('from').value.trim() && !state.reclaim) live(await lookupFrom());
  const f = formChecks({ toLooked: true, fromLooked: true, senderRead: true });
  if (!f) return;
  const { amount, network, height } = f;
  const rec = state.recipient;
  const senderId = state.reclaim && $('from').value.trim() ? state.reclaim.id : null;

  $('make').textContent = 'Making card…';
  // t: NEAR CKD, sealed offline with the pinned GATE + MPK (no request). r: the mock key service's MPK.
  const kn = keyNetwork(network, config);
  const mpk = kn.kind === 'near' ? kn.mpk : live(await getJSON('/api/keyservice/mpk', { timeoutMs: MAKE_REQUEST_WAIT_MS })).mpk;
  // from= names the sender: a signed-in sender's own handle (the proof below checks it), else the reclaim account's.
  const signer = sender;
  const fromDisplay = signer ? signer.handle : senderId ? normHandle(state.reclaim.handle) || senderId : null;
  const fields = { network, height, amount, ...(fromDisplay ? { from: fromDisplay } : {}) };
  // v=2: both envelopes bind the link's fields, so an edited amount or sender makes the card refuse to open.
  const opts = { meta: linkMeta(fields), ...(kn.kind === 'near' ? { hashToG1: kn.hashToG1 } : {}) };
  const card = live(await newCard(f));
  const secret = Uint8Array.from(card.secretHex.match(/../g), (h) => parseInt(h, 16));
  const r = sealCard(secret, rec.id, network, mpk, opts);
  const s = senderId ? sealCard(secret, senderId, network, mpk, opts) : null;
  secret.fill(0);

  const linkFields = { ...fields, recipient: r.bytes, ...(s ? { sender: s.bytes } : {}) };
  const proof = signer ? await senderProof(signer, linkFields, live) : undefined;
  if (signer && !proof) return; // the reason is on the page
  const sealed = buildSealedLink({ origin: location.origin, ...linkFields, ...(proof ? { proof } : {}) });
  const short = live(await shortLink(sealed));
  if (!takeDownCard()) return;
  state.card = card;
  state.sealed = sealed;
  state.postLink = short.url ?? sealed;
  showSenderLine(signer, sealed);

  $('sealed').value = sealed;
  $('post-link').value = state.postLink;
  // Shown whole without its scheme (nothing cut off: design Z2 layout check); Copy link copies the whole link. A short
  // link that needs two lines breaks after the site (a <wbr>), never inside "d/<id>" (an id may hold a "-").
  const bare = state.postLink.replace(/^https?:\/\//, '');
  const slash = bare.indexOf('/') + 1;
  const path = document.createElement('span');
  path.className = 'path';
  path.textContent = bare.slice(slash);
  $('post-link-shown').replaceChildren(...(short.url && slash > 0 ? [bare.slice(0, slash), document.createElement('wbr'), path] : [bare]));
  // With a short link the long one is the copy that does not depend on this site's store (which keeps a short link
  // for a limited time): shown open, not tucked away. Without, the long link is the one to post, shown above.
  show('long-link', !!short.url);
  $('long-link').open = !!short.url;
  setText('post-first', postFirstText({ reclaim: !!s, short: !!short.url, keepDays: short.keepDays ?? null }));
  // A short link: how long it lasts, in Details. None: a note under the post button (the long link is posted instead).
  setText('short-days', short.url ? shortLinkNote(short.keepDays ?? null) : '');
  show('short-days', !!short.url);
  setText('short-note', short.url ? '' : shortLinkFailText(short.error));
  show('short-note', !short.url);
  $('post').href = composeIntent(replyText(rec.handle, state.postLink));
  $('post').textContent = rec.handle ? `Post to @${rec.handle}` : 'Post on X';
  setText('post-h1', rec.handle ? `Post it to @${rec.handle}` : 'Post it on X');
  setText('post-sub', rec.handle ? `Only @${rec.handle} can open it. Your post tags them.` : '');
  show('post-sub', !!rec.handle);
  setText('post-untagged', rec.handle ? '' : UNTAGGED_POST_TEXT);
  show('post-untagged', !rec.handle);
  setText('address', card.address);
  showAddress('result', card.address);
  // The way back. Without a take-back copy it is the take-back link, which opens on this site on every network (step 2,
  // before paying). With one, the card link (it opens for the take-back account too). The gift.zodl.com form of the
  // unsealed card (Copy take-back link for Zodl) is in step 3's Details: on testnet nothing opens it (design Z2).
  const testnet = network !== 'm';
  setText('wayback-copy-line', s ? `It opens for ${state.reclaim.handle ? `@${normHandle(state.reclaim.handle)}` : `X account #${senderId}`} too, to take the money back.` : '');
  // On testnet nothing opens the gift.zodl.com form, so the block is not shown at all (H1-F4); the way back is step 2's.
  setText('backup-head', s ? 'Extra backup: the take-back link' : 'Take-back link for Zodl');
  setText('copy-backup', s ? 'Copy take-back link' : 'Copy take-back link for Zodl');
  setText('backup-line', 'Anyone holding it can take the money. Keep it in a password manager.');
  show('backup-block', !testnet);
  // The unsealed card is copied, never shown (G2: an unsealed link does not stay on screen; a sender screenshots this
  // result to post it). Without a reclaim copy, how to take the money back, and its claim-page link to copy (review 1).
  show('backup-how', !s);
  show('copy-backup-here', !s);
  showAmounts(f);
  madeBy();
  shown(card, f);
  startFunding('result', card, f);
  setText('sealed-to', kn.kind === 'keyservice' ? 'Locked with the regtest key service (dev only).'
    : kn.dev ? `Locked with the dev key network (${kn.gate}), not NEAR testnet: dev only.`
    : `Locked with NEAR's testnet key network (${kn.gate}).`);
  show('result', true);
  $('result').dataset.ready = '1';
  setStep(2);
}

// A whole tap on "Make card", from the tap to the result. Every wait in it has its own, shorter limit (TIP_WAIT_MS,
// SHORT_WAIT_MS, and in util.js MAKE_REQUEST_WAIT_MS and CARD_MODULE_WAIT_MS), so one slow step is named by its own line;
// this one is derived from them (util.js makeWaitMs, with the arithmetic) and catches several slow steps in a row.
const MAKE_WAIT_MS = makeWaitMs(TIP_WAIT_MS);
let makeSeq = 0;
const STOPPED = Symbol('make stopped');

/**
 * With a card on the page: everything that can stop the make before it starts, typed accounts looked up first, then the
 * question. A make that cannot go ahead never asks (review 3, round 4); the card stays either way. A mode switch during
 * the lookups (it moves makeSeq) stops this tap: the card it would ask about may be gone, or be a newer tap's.
 */
async function mayMakeOverCard() {
  if (!formChecks({})) return false;
  const tap = makeSeq;
  const toPending = () => mode() === 'x' && !state.recipient && !!$('to').value.trim();
  const fromPending = () => mode() === 'x' && !state.reclaim && !!$('from').value.trim();
  if (toPending() || fromPending()) {
    $('make').disabled = true;
    try {
      if (toPending()) await lookup();
      if (tap === makeSeq && fromPending()) await lookupFrom();
    } finally {
      if (tap === makeSeq) $('make').disabled = false; // stopped: the button is the mode switch's, or a newer make's
    }
    if (tap !== makeSeq) return STOPPED;
    if (!formChecks({ toLooked: true, fromLooked: true })) return false;
  }
  return mayReplaceCard();
}

/**
 * The card on the page goes, at the moment the new one is drawn (round 4): until then it stays, with its funding watch,
 * its copied state and the leave-page warning, so a make that fails or stops leaves it as it was. Money that landed on it
 * since the sender said it may be replaced asks again: false when the sender keeps it (the new card, which nothing was
 * paid to yet, is dropped).
 */
function takeDownCard() {
  if (onPage.shown && !onPage.moneyAtAnswer && moneyOnCard() && !confirm(CARD_GOT_MONEY_QUESTION)) return false;
  stopFunding();
  show('result', false);
  show('bearer-result', false);
  onPage.shown = null;
  setStale(false);
  return true;
}

/** "Done" marks (tests wait on them) on the result shown, if any. */
function markReady() {
  for (const id of ['result', 'bearer-result']) if (!$(id).hidden) $(id).dataset.ready = '1';
}

$('make').addEventListener('click', async () => {
  show('form-error', false);
  // The "done" marks go while this make runs, lookups before the question included, and come back on the card still
  // shown if it does not go ahead or fails.
  for (const id of ['result', 'bearer-result']) delete $(id).dataset.ready;
  if (onPage.shown) {
    const go = await mayMakeOverCard();
    if (go === STOPPED) return; // the card it was about went with the mode switch; any card shown now is a newer tap's
    if (!go) return markReady();
  }
  show('form-error', false);
  const btn = $('make');
  btn.disabled = true;
  btn.textContent = 'Making card…';
  const seq = ++makeSeq;
  const live = (x) => {
    if (seq !== makeSeq) throw STOPPED;
    return x;
  };
  const make = async () => {
    await Promise.race([tipReady, new Promise((r) => setTimeout(r, TIP_WAIT_MS))]);
    live();
    tipClosed = true;
    if (lateTip !== null) {
      applyTip(lateTip); // a tip that missed an earlier card's wait: this card can use it
      lateTip = null;
    }
    await (mode() === 'x' ? makeSealed(live) : makeBearer(live));
  };
  try {
    await within(make(), MAKE_WAIT_MS);
  } catch (e) {
    if (e !== STOPPED && seq === makeSeq) fail(e?.said ? e.message : e?.timeout ? MAKE_SLOW_TEXT : `Could not make the card: ${errorLine(e)}`);
  } finally {
    // Stopped by a mode switch, this make no longer owns the button: a newer make may be running.
    if (seq === makeSeq) {
      makeSeq++; // this make is over: anything of it still running finds itself stopped
      markReady();
      btn.disabled = false;
      btn.textContent = 'Make card';
    }
  }
});

// ---- funding the card: payment request, QR code, and watching the chain until it is funded (BACKLOG E2) ----

// One watch at a time, for the card on screen. `gen` changes whenever that card goes away (a new card, a mode switch),
// so an answer about an older card is dropped. The scan runs in the claim engine's Web Worker (js/engine.js), the same
// one the claim page uses: it reads compact blocks from the site's light-wallet server and decrypts them here, so the
// server learns which blocks were read, not which card.
const funding = { gen: 0, engine: null, timer: null, poll: null, request: null, card: null };

function stopFunding() {
  funding.gen++;
  clearTimeout(funding.timer);
  funding.timer = null;
  funding.poll = null;
  funding.engine?.terminate(); // the worker holds the scanned card's key until it goes
  funding.engine = null;
  funding.card = null;
  funding.request = null;
  show('fund-pay', false);
}

let qrModule = null;
/** Draws `text` as a QR code into #fund-qr (qr, vendored at /lib/qr.js: no third-party origin). False if it could not. */
async function drawQr(text) {
  try {
    qrModule ??= import('/lib/qr.js');
    const encodeQR = (await qrModule).default;
    const m = encodeQR(text, 'raw', { ecc: 'medium', border: 4 }); // 4 light modules round it: the quiet zone QR readers need
    const n = String(m.length);
    $('fund-qr').setAttribute('viewBox', `0 0 ${n} ${n}`);
    for (const a of ['width', 'height']) $('fund-qr-bg').setAttribute(a, n);
    $('fund-qr-path').setAttribute('d', qrPathData(m));
    $('fund-qr').dataset.text = text;
    return true;
  } catch {
    qrModule = null;
    return false;
  }
}

/** Shows the payment request for `zats` (the whole funding amount, or what is still missing), or hides it (null). */
async function showRequest(zats) {
  const gen = funding.gen;
  if (zats === null) {
    funding.request = null;
    return show('fund-request', false);
  }
  const uri = paymentRequest(funding.card.address, zats);
  if (uri === funding.request) return;
  funding.request = uri;
  setText('fund-request-amount', zatsToZec(zats));
  $('fund-uri').href = uri; // a wallet app opens only when the sender taps it
  show('fund-request', true);
  show('fund-qr-box', false);
  const drawn = await drawQr(uri);
  if (gen === funding.gen && funding.request === uri) show('fund-qr-box', drawn);
}

function setFundStatus(state, text) {
  $('fund-status').dataset.state = state;
  setText('fund-status', text);
}

/**
 * The "Fund it" step of the shown result says what is true for watch state `st` (null: nothing seen yet): the ask for
 * face value + fee reserve, the missing amount, or that nothing more is needed; Copy card address only while the card
 * still asks for money.
 */
function setFundStep(st) {
  const section = $('fund-pay').closest('section');
  const text = st ? fundStepText(st.state, st.requestZats, onPage.shown?.network) : null;
  for (const el of section.querySelectorAll('.fund-ask')) el.hidden = text !== null;
  for (const el of section.querySelectorAll('.fund-done')) {
    el.textContent = text ?? '';
    el.hidden = text === null;
  }
  const asking = !st || st.requestZats !== null;
  for (const id of ['copy-address', 'copy-bearer-address']) show(id, asking);
}

/** After a card is made: the request (face value + fee reserve) in the shown result, then watch the chain for it. */
function startFunding(section, card, { amount, network }) {
  stopFunding();
  const gen = funding.gen;
  funding.card = card;
  const want = zecToZats(amount) + FEE_RESERVE_ZATS;
  $(section).querySelector('.fund-slot').append($('fund-pay'));
  $(section).querySelector('.fund-after-slot').append($('fund-after'));
  $(section).querySelector('.step-2 details.fold ul').prepend($('request-row')); // the pay screen keeps one secondary
  show('request-row', true);
  // Store wallet apps are mainnet only (and Zodl iOS refuses zcash: links), so on testnet "Open in a wallet app" is a
  // line in Details, not a button under the QR (design Z2 recheck 2: the same dead end as the testnet Zodl buttons).
  if (network === 'm') {
    $('fund-uri').className = 'button secondary';
    $('fund-after').append($('fund-uri'));
  } else {
    $('fund-uri').className = '';
    $('uri-row').append($('fund-uri'));
    $('request-row').after($('uri-row'));
  }
  show('uri-row', network !== 'm');
  show('fund-warn', false);
  show('fund-check-error', false);
  show('fund-pay', true);
  setFundStep(null);
  showRequest(want);
  // Only the network the site's light-wallet server is on can be watched (a regtest card on a testnet site cannot).
  if (config.lightwalletd === false || network === 'm' || network !== (config.network || 't')) {
    return setFundStatus('off', "This page can't watch this network. The claim page shows the amount once it opens.");
  }
  setFundStatus('', 'Looking for it on the Zcash network…');
  const pollMs = config.confirmPollMs || 25_000;
  const since = Date.now(); // the waiting line counts from here (H1 fix 9)
  const poll = async () => {
    clearTimeout(funding.timer);
    funding.timer = null;
    if (gen !== funding.gen) return;
    funding.poll = null; // a poll is running: a tab coming back to the front waits for the next one
    let st = null;
    try {
      funding.engine ??= createEngine(config.engineDeadlines || {});
      const sum = await funding.engine.call('scan', { link: card.link, endpoint: location.origin + LIGHTWALLETD_PATH, minConf: FUNDED_CONFIRMATIONS });
      if (gen !== funding.gen) return;
      st = fundingState(sum, want, Date.now(), { sinceMs: since });
      setFundStatus(st.state, st.text);
      setFundStep(st);
      setText('fund-warn', st.warn);
      show('fund-warn', !!st.warn);
      show('fund-check-error', false);
      showRequest(st.requestZats);
    } catch (e) {
      if (gen !== funding.gen) return;
      const line = errorLine(e);
      // A server on another Zcash network stays there: the watch ends, and the status line says so with a next step.
      if (fundingCheckStops(line)) {
        setFundStatus('stopped', fundingCheckErrorText(line, { network }));
        show('fund-check-error', false);
        funding.engine?.terminate();
        funding.engine = null;
        return;
      }
      setText('fund-check-error', fundingCheckErrorText(line, { network }));
      show('fund-check-error', true);
    }
    if (st?.done) {
      funding.engine?.terminate();
      funding.engine = null;
      return;
    }
    funding.poll = poll;
    funding.timer = setTimeout(poll, pollMs);
  };
  poll();
}

// Back from the wallet app (same phone): check at once instead of waiting for the next poll.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && funding.poll) funding.poll();
});

// ---- result buttons ----

$('post').addEventListener('click', linkWentOut); // the post carries the link

$('copy-link').addEventListener('click', async (ev) => {
  if (state.card?.link && (await copyText(state.card.link, 'clip-fallback'))) {
    linkWentOut();
    flash(ev.target, 'Copied: send it privately');
  }
});
$('share-link').addEventListener('click', async () => {
  if (!state.card?.link) return;
  try {
    await navigator.share({ title: 'ZEC gift card', text: bearerShareText({ network: state.card.n, host: location.host }), url: state.card.link });
    linkWentOut();
  } catch {
    // cancelled, or the share sheet is unavailable: the Copy link button still works
  }
});
$('copy-bearer-address').addEventListener('click', async (ev) => {
  if (state.card && (await copyText(state.card.address, 'clip-fallback'))) flash(ev.target, 'Copied address');
});
$('copy-post-link').addEventListener('click', async (ev) => {
  if (state.postLink && (await copyText(state.postLink, 'clip-fallback'))) {
    linkWentOut();
    flash(ev.target, 'Copied');
  }
});
$('copy-sealed').addEventListener('click', async (ev) => {
  if (state.sealed && (await copyText(state.sealed, 'clip-fallback'))) {
    linkWentOut();
    flash(ev.target, 'Copied');
  }
});
$('copy-address').addEventListener('click', async (ev) => {
  if (state.card && (await copyText(state.card.address, 'clip-fallback'))) flash(ev.target, 'Copied address');
});
$('copy-amount').addEventListener('click', async (ev) => {
  const amount = $('fund-request-amount').textContent;
  if (funding.request && (await copyText(amount, 'clip-fallback'))) flash(ev.target, `Copied ${amount}`);
});
$('copy-request').addEventListener('click', async (ev) => {
  if (funding.request && (await copyText(funding.request, 'clip-fallback'))) flash(ev.target, 'Copied payment request');
});
$('copy-backup-here').addEventListener('click', async (ev) => {
  if (state.card?.link && (await copyText(claimHereLink(location.origin, state.card.link), 'clip-fallback'))) {
    linkWentOut();
    flash(ev.target, 'Copied');
  }
});
// The way-back rows of step 2 and the this-site row of step 3 (design Z2): the claim-page form of the same card.
for (const id of ['copy-bearer-here', 'copy-bearer-here-2']) {
  $(id).addEventListener('click', async (ev) => {
    if (state.card?.link && (await copyText(claimHereLink(location.origin, state.card.link), 'clip-fallback'))) {
      linkWentOut();
      flash(ev.target, 'Copied');
    }
  });
}
$('copy-post-link-2').addEventListener('click', async (ev) => {
  if (state.postLink && (await copyText(state.postLink, 'clip-fallback'))) {
    linkWentOut();
    flash(ev.target, 'Copied');
  }
});
$('copy-backup').addEventListener('click', async (ev) => {
  if (state.card?.link && (await copyText(state.card.link, 'clip-fallback'))) {
    linkWentOut();
    flash(ev.target, 'Copied backup');
  }
});

// Last, once every handler and field above is in place: show the chosen mode (Post mode also asks who is signed in).
applyMode();
