// Claim page (/c). Parses the sealed link, signs the visitor in with X, gets d for their identity, opens the envelope,
// and re-emits the card as Zodl's gift.zodl.com link. Where d comes from depends on the card's network:
//  - t (testnet): NEAR CKD. A one-time app key A = (a·G1, a·G2) is attested with the identity; the claim relayer
//    (/api/near/claim) sends gate.claim on NEAR and returns the MPC network's { big_y, big_c }; d = C − a·Y, checked
//    against the pinned MPK (js/near-constants.js) before use (FORMAT-v1 §3.1 and §4, NEAR version).
//  - r (regtest): the mock key service's /release, d sealed to a one-time X25519 app key (FORMAT-v1 §4).
// A plain card link (/c#v=1&key=…&height=…, FORMAT-v1 §7) opens directly, with no sign-in.
// Either way the card can then be claimed right here (packages/engine in a Web Worker): "Send to my Zcash address"
// sweeps it to a unified address, "Pass it on" sweeps it into a brand-new card and hands out that card's link.
// Design: docs/design.html sections 2, 2b and 4. Format: docs/FORMAT-v1.md sections 1-5 and 7.
import {
  appKeypair, buildSealedLink, ckdAppKey, ckdAppKeyFromScalar, ckdCheckKey, ckdUnmask, envelopeIdentity, envelopeSalt, identityPoint,
  linkMeta, openEnvelope, openWithAppKey, parseSealedLink, sealCard,
} from '/lib/seal.browser.js';
import {
  $, checkedSender, copyText, flash, getJSON, keyNetwork, loadCardModule, loadConfig, postJSON, readSession, setText, show,
} from './common.js';
import { createEngine, LIGHTWALLETD_PATH } from './engine.js';
import {
  amountBeforeOpenText, amountUncheckedText, bearerLinkFromFragment, bearerShareText, cardChainState, claimHereLink, engineErrorKind, engineErrorText, errorLine, fromCheckedText, fromClaimText, inXViewer, accountText, normAccount, normXId, oauthStartPath, platformOf,
  oauthErrorText, oauthReturn, orchardPartText, parseFragment, progressLine, progressStep, raceNoteText, relayerErrorText, sessionErrorText, senderCheckedNote, sentText, sweepDroppedText, sweepExpiredText, sweepFailureText,
  sweepRefusalText, toHex, watchLineText, zatsToZec,
} from './util.js';
import { FEE_RESERVE_ZATS, zecToZats } from './util.js'; // own line: keeps merges with other branches small
import { KEY_STILL_WAITING, keyWaitKind, keyWaitText } from './util.js'; // own line: keeps merges with other branches small
import { labelKept } from './kept-open.js';
import { isKeptCard, keepErrorText, keepId, keptText, keptTitleText } from './util.js'; // BACKLOG D4, own line for the same reason
import { insecurePageText, siteFailCode, STORAGE_BLOCKED_TEXT } from './util.js'; // G2 review, own line for the same reason
import { NEAR_CLAIM_WAIT_MS } from './util.js'; // time limits, own line for the same reason
import { BAD_LINK_TEXT, engineErrorDetail } from './util.js'; // H1 fixes, own line for the same reason
import { markSignedIn, setPlatform, setTextWithDetails } from './common.js'; // H1 fixes, own line for the same reason
import { amountBeforeOpenLine, FROM_CHECKED, FROM_UNCHECKED, shownHandle, unitOf, watchTitleText } from './util.js'; // design Z2, own line for the same reason
import { noBreakName, platformWords, redeemNoteText } from './util.js'; // design Z2 gaps, own line for the same reason

/** A plain card's sub-line once the heading carries the amount (design Z2 G6: the amount said once), or with none stated. */
const PLAIN_SUB = 'Someone sent you ZEC by link. Choose where it goes.';

const NETWORK_NAME = { m: 'Mainnet', t: 'Testnet', r: 'Regtest' };
const STASH = 'zcard-claim-pending';
// The sealed card fragment alone, in localStorage, so a sign-in that comes back in another tab (sessionStorage is per
// tab) can still show the card. Not a secret: the card is sealed to an X account. The one-time app key never goes here.
const CARD_KEPT = 'zcard-claim-card';
const CARD_KEPT_MS = 15 * 60 * 1000;
// "Keep it with my X account" (BACKLOG D4; the section at the end). Up here: the code below the card's load uses them.
/**
 * This browser's backup of kept cards: [{ x, f, t, z }] (X id, fragment, kept at, zats moved in). Not secret: each opens
 * for one account. z only labels the row on /k (the site's copy carries no amount).
 */
const KEPT_LIST = 'zecdrop-kept';
/** The kept card made for the card on this page, under the old card's address: a retry or a reload reuses it. */
const KEEP_FOR = () => `zecdrop-keep:${$('card-address').textContent.trim()}`;
/** Set by the kept-cards page in the tap that opens a card (this tab only): open it at once, no second tap. */
const OPEN_KEPT = 'zecdrop-open-kept';
const SIGNIN_DOWN = 'X sign-in is unavailable right now: the sign-in service did not answer. The card is safe on this page; ' +
  'try again in a minute.';
const config = await loadConfig();
const state = { link: null, frag: null, gift: null, net: null, role: null, xId: null };
let attestorUp = null; // the sign-in service's last health check (checkAttestor): true, false, or not known yet

show('dev-banner', config.mode === 'mock');

// X's in-app viewer (by user agent, never by a feature probe). Every escape is a tap; nothing redirects by itself.
const ua = navigator.userAgent;
if (inXViewer(ua)) {
  show('inapp', true);
  show('signin-inapp', true);
  // "Open in Safari" (util.js safariLink, x-safari-https:) stays hidden: whether Safari keeps the part after '#' (the whole
  // card) is unchecked on a real iPhone, and without it the visitor lands on a damaged-link page (H1 fix 25). Copy this
  // page's link is the way to Safari until a phone check shows the fragment survives.
}
$('copy-page').addEventListener('click', async () => {
  if (await copyText(location.href, 'clip-fallback')) show('copy-page-note', true);
});

// Returning from real X sign-in: the attestor put #x_id=&expiry=&i0=&a0=[&i1=&a1=] (or #error=<code>) where the card
// was; the card fragment and the one-time app key were stashed in sessionStorage before leaving. Either way the
// sign-in fragment is replaced at once: by the stashed card fragment, or (no stash in this tab) by nothing, so
// attestations never linger in the address bar or history.
let oauthDone = null;
let badLinkTitle = null; // the heading over #bad-link (paintTitle)
let oauthError = null;
let restored = false; // a sign-in that came back in another tab: the card is shown again from CARD_KEPT
const returned = oauthReturn(location.hash);
if (returned) {
  let pending = null;
  let storageBlocked = false; // a browser that blocks site storage throws on any use of it
  try {
    pending = sessionStorage.getItem(STASH);
    sessionStorage.removeItem(STASH);
  } catch {
    storageBlocked = true;
  }
  const kept = takeKeptCard(); // read once on every return, then gone
  let stash = null;
  try {
    stash = pending ? JSON.parse(pending) : null;
    if (typeof stash?.frag !== 'string' || /(^|&)(x_id|error)=/.test(stash.frag)) stash = null;
  } catch {
    stash = null;
  }
  const params = returned.kind === 'success' ? parseFragment(location.hash) : null;
  history.replaceState(null, '', stash ? `/c#${stash.frag}` : kept ? `/c#${kept}` : '/c');
  if (!stash && kept) {
    // Back in another tab of the browser that started the sign-in. Its attestations were made for the other tab's
    // one-time key, so they are dropped; on success the attestor also set the session, so the card below offers
    // "Open the card as …" (one tap, no second trip to X).
    restored = true;
    if (returned.kind === 'error') oauthError = oauthErrorText(returned.error);
  } else if (!stash && storageBlocked) {
    // Nothing could have been stashed (the sign-in button says so before leaving): say why, not that a tab lost it.
    badLinkTitle = "The card isn't in this tab";
    setText('bad-link', `You came back from X sign-in, but the card isn't here. ${STORAGE_BLOCKED_TEXT} Then open the card link again.`);
    show('bad-link', true);
  } else if (!stash && returned.kind === 'error') {
    // Not necessarily a card: an expired send-page sign-in also comes back here (the attestor no longer knows where
    // it started), so say what went wrong and both ways back, without claiming a card was in this tab.
    badLinkTitle = "The card isn't in this tab";
    setText('bad-link', `${oauthErrorText(returned.error)} No card is waiting for this sign-in in this tab: open the card ` +
      'link again (or go back to the send page) and sign in from there.');
    show('bad-link', true);
  } else if (!stash) {
    badLinkTitle = "The card isn't in this tab";
    setText('bad-link', 'You came back from X sign-in, but this tab lost the card. Open the card link again and sign in from there.');
    show('bad-link', true);
    // A successful sign-in set the session even so: then the card link needs one tap, not another sign-in.
    if (returned.kind === 'success') {
      readSession().then((s) => {
        if (!s) return;
        setPlatform(platformOf(s.x_id));
        const name = s.handle ? `@${s.handle}` : noBreakName(accountText(s.x_id));
        setText('bad-link', `You came back from X sign-in, but this tab lost the card. Open the card link again, then tap Open the card as ${name}.`);
      });
    }
  } else if (returned.kind === 'error') {
    oauthError = oauthErrorText(returned.error);
  } else {
    oauthDone = { stash, params };
  }
}

// A new link pasted into the address bar of a tab that already shows one changes only the part after '#', which a
// browser applies without loading the page again; this page reads its link once at load, so it would keep showing the
// old card. The page's own address rewrites use history.replaceState, which fires no hashchange.
window.addEventListener('hashchange', () => location.reload());

// A card kept for a sign-in that never came back (Back from X, a closed tab) is only a record of which card was viewed:
// a later visit removes it once it is too old to be used (takeKeptCard).
if (!returned) dropStaleKeptCard();

const noCard = returned && !oauthDone && !oauthError && !restored; // a sign-in return with no card: explained above
const bearerGift = returned ? null : bearerLinkFromFragment(location.hash);
if (bearerGift) {
  openBearer(bearerGift).catch(showBadLink);
} else if (!noCard) {
  try {
    state.frag = location.hash.replace(/^#/, '');
    state.link = parseSealedLink(location.hash);
    setPlatform(linkPlatform());
  } catch (e) {
    showBadLink(e);
  }
}

/** A link this page cannot read: a plain heading and sentence, the parser's words folded (H1 fix 20). */
function showBadLink(e) {
  badLinkTitle = "This link can't be opened";
  setText('title', badLinkTitle);
  setTextWithDetails('bad-link', BAD_LINK_TEXT, errorLine(e));
  // The button first, its Technical details under it, as on every other screen.
  const tech = $('bad-link').querySelector('details');
  if (tech) {
    tech.classList.add('fold');
    tech.before($('bad-link-home'));
  }
  show('bad-link', true);
}

if (state.link) {
  const l = state.link;
  // Nothing from the link is shown as fact (FORMAT-v2 §2). v=2 binds from= and a= into the envelope, so an edited link
  // refuses to open; either way the amount shown after opening is the card's balance on the chain.
  setText('from', fromClaimText(l.from));
  setText('from-l2', l.from ? FROM_UNCHECKED : '');
  show('from-row', !!l.from); // no sender named: no From row (a bold "Not shown" read like a fault)
  setText('amount-note', amountBeforeOpenText(l.amount, l.network));
  setText('amount-l2', amountBeforeOpenLine(l.amount));
  setText('network', NETWORK_NAME[l.network]);
  document.querySelector('main').dataset.kind = 'sealed';
  show('card', true);
  showViewerWays(l.network);
  // The one exception (BACKLOG A2): a sender proof that verifies against the gate's attestor key upgrades the From row
  // to "@handle — checked with X", before anyone signs in. Missing, forged or edited: the row stays "the link says".
  checkedSender(l, config).then((who) => {
    if (!who) return;
    setText('from', fromCheckedText(who));
    setText('from-l2', FROM_CHECKED);
    show('from-row', true);
    $('from').classList.add('ok');
    $('from').dataset.checked = '1';
    state.checkedHandle = shownHandle(who.handle);
    state.checkedId = who.xId;
    paintMine();
    paintTitle();
    setText('fields-note', senderCheckedNote(who, l.version, !!l.sender));
  });
  if (oauthError) showClaimError(oauthError);
  if (config.mode !== 'mock' && l.network !== 'm') checkAttestor();
  if (oauthDone) {
    // After the X round trip the attestor also set a session; name it once the card has opened (or failed to). If
    // opening failed (key network, relayer, a stale stash), that session is the retry: "Open the card as …" is one tap,
    // where the X sign-in is a second trip to X. A resolved finishOAuth either opened the card or met another
    // account's card (wrong account); the one-tap offer stays hidden then.
    finishOAuth(oauthDone)
      .then(() => false, (e) => {
        showClaimError(e);
        return true;
      })
      .then((failed) => readSession().then((s) => showSession(s, { offerOpen: failed })));
  } else if (l.network !== 'm') {
    // Returning visitor (BACKLOG B2): signed in on this browser before, so one tap opens the card, with no trip to X.
    // Coming from "Your kept cards" (BACKLOG D4), that tap was the one on the list: the card opens at once.
    const fromList = takeOpenKept();
    readSession().then((s) => {
      showSession(s, { offerOpen: true });
      if (s && fromList) sessionClaim().catch(showClaimError);
    });
  }
}

/** 'd' for a card sealed to a Discord account (its link says i=d), else 'x'. */
function linkPlatform() {
  return state.link?.platform ?? 'x';
}

function progress(text) {
  setText('progress', text);
  show('progress', !!text);
}

// ---- the wait while a card opens (BACKLOG C3) ----
// Measured on live testnet 2026-12-11: sign-in check ~1 s, key release 8.5-9.2 s (NEAR claim + MPC answer), opening
// ~0.5 s, then the amount from the chain ~2 s. Honest stages, not an optimistic "success": the page cannot know the card
// is yours, or what it holds, until the key arrives and opens it.
function openStage(name) {
  const order = ['signin', 'key', 'open'];
  const at = order.indexOf(name);
  show('open-steps', true);
  order.forEach((n, i) => {
    const li = $(`ostep-${n}`);
    const want = i < at ? 'done' : i === at ? 'active' : '';
    // A second key release (the sender's reclaim copy) restarts the bar instead of leaving it at 90%.
    if (want === 'active' && li.dataset.state === 'active') {
      li.dataset.state = '';
      void li.offsetWidth;
    }
    li.dataset.state = want;
  });
}

function openStagesHide() {
  for (const n of ['signin', 'key', 'open']) $(`ostep-${n}`).dataset.state = '';
  show('open-steps', false);
}

function openStagesEnd(ok) {
  for (const n of ['signin', 'key', 'open']) {
    const li = $(`ostep-${n}`);
    if (li.dataset.state === 'active') li.dataset.state = ok ? 'done' : 'failed';
  }
  if (ok) show('open-steps', false);
}

// Loaded once and shared: started while the key is released, so opening does not wait for it (BACKLOG C2).
let cardModuleP = null;
const cardModule = () => (cardModuleP ??= loadCardModule(config).catch((e) => {
  cardModuleP = null;
  throw e;
}));

/** While the key network works: fetch the card module, and start the claim engine (its WASM) if this page will scan. */
function warmUp() {
  cardModule().catch(() => {});
  if (state.link.network !== 'm' && config.lightwalletd !== false) here.engine ??= newEngine();
}

/** Show or hide "Try again". While it shows it is the one primary button: it is free and the line above names it,
 *  whereas signing in or opening again costs a new attestation and one more of the card's opens. */
function showRetry(on) {
  show('retry-key', on);
  for (const id of ['signin-btn', 'session-open']) $(id).classList.toggle('primary', !on);
}

function showClaimError(e) {
  show('wrong-signout', false);
  progress('');
  openStagesEnd(false);
  setText('claim-error', typeof e === 'string' ? e : `Couldn't open the card: ${errorLine(e)}`);
  $('claim-error').classList.remove('as-sub'); // the wrong-account line is the screen's sub-line (showWrongAccount)
  state.wrongXId = null;
  show('wrong-v2', false);
  show('claim-error', true);
  showRetry(!!state.retry);
  for (const id of ['signin-btn', 'mock-go', 'signout-btn']) $(id).disabled = false;
}

/** The envelopes to try, in order: the recipient's, then the sender's reclaim copy. */
function envelopes() {
  const out = [{ role: 'recipient', env: state.link.recipient }];
  if (state.link.sender) out.push({ role: 'sender', env: state.link.sender });
  return out;
}

/**
 * The one-time app key for a sign-in, by network. t: a CKD key (scalar `a`, A = a·G1 || a·G2, 144 bytes) for the
 * NEAR relayer. r: an X25519 key pair for the key service's release blob. `pk` is what the attestor signs as app_pk.
 * `stash()` is what survives the X redirect (sessionStorage, this tab only); `wipe()` drops the secret after use.
 */
function newAppKey(kn) {
  if (kn.kind === 'near') {
    const k = ckdAppKey();
    return { kind: 'ckd', pk: k.appPkHex, a: k.a, stash: () => ({ kind: 'ckd', a: k.aHex, pk: k.appPkHex }), wipe() { this.a = null; } };
  }
  const k = appKeypair();
  return { kind: 'x25519', pk: k.pkHex, sk: k.sk, stash: () => ({ appSk: toHex(k.sk), pk: k.pkHex }), wipe() { k.sk.fill(0); } };
}

/** The app key back from the stash; refused if it does not fit the card's key network or its public half. */
function appKeyFromStash(stash, kn) {
  if (kn.kind === 'near') {
    if (stash.kind !== 'ckd' || !/^[0-9a-f]{64}$/.test(stash.a || '')) throw new Error('the sign-in key in this tab does not fit this card. Try again');
    const k = ckdAppKeyFromScalar(stash.a);
    if (k.appPkHex !== stash.pk) throw new Error('the sign-in key in this tab is damaged. Try again');
    return { kind: 'ckd', pk: k.appPkHex, a: k.a, wipe() { this.a = null; } };
  }
  if (!/^[0-9a-f]{64}$/.test(stash.appSk || '')) throw new Error('the sign-in key in this tab does not fit this card. Try again');
  const sk = Uint8Array.from(stash.appSk.match(/../g), (h) => parseInt(h, 16));
  return { kind: 'x25519', pk: stash.pk, sk, wipe: () => sk.fill(0) };
}

/**
 * POST /api/near/claim; relayer error codes become plain sentences (util.js relayerErrorText). A timeout or a dropped
 * connection is not the key network failing: its key may still arrive, so the error carries `wait` (util.js keyWaitKind)
 * and the caller can keep the sign-in for "Try again" (keepForRetry).
 */
async function relayerClaim(body) {
  try {
    return await postJSON('/api/near/claim', body, { timeoutMs: NEAR_CLAIM_WAIT_MS });
  } catch (e) {
    // A key that may still arrive (timeout, or no answer at all) keeps the sign-in for Try again (keyWaitKind); every
    // other failure is a relayer or edge answer in words, with its real wait.
    const wait = keyWaitKind(e);
    const text = wait ? keyWaitText(wait, false) : relayerErrorText(e.message, { status: e.status ?? 0, retryAfterS: e.body?.retry_after_s });
    throw Object.assign(new Error(text), { wait });
  }
}

/** The key release usually takes 7-10 s (C1); past this the page says it is still working. */
const KEY_SLOW_MS = 15_000;

/** d for an attested identity, as 48-byte G1 hex, from the card's key network. Checked against MPK before it is used. */
async function getKey(att, app, kn) {
  openStage('key');
  progress('');
  warmUp();
  // A slow MPC answer can take a minute or more (the relayer waits up to ~80 s): without this line the page looks hung.
  // Set per call, so the sender's second key release (the reclaim copy) gets its own.
  const slow = setTimeout(() => progress(KEY_STILL_WAITING), KEY_SLOW_MS);
  try {
    if (kn.kind === 'near') {
      const resp = await relayerClaim({ identity: att.identity, expiry: att.expiry, attestation: att.attestation, app_public_key: app.pk });
      const d = ckdUnmask(resp, app.a);
      // e(d, G2) == e(Q, MPK): the answer is the key for THIS identity under the pinned master key, whoever relayed it.
      if (!ckdCheckKey(d, identityPoint(att.identity, kn.hashToG1), kn.mpk)) {
        throw new Error('The key network answered with a key that does not belong to this card, so nothing was opened. Try again later.');
      }
      return d;
    }
    let released;
    try {
      released = await postJSON('/api/keyservice/release', {
        identity: att.identity, attestation: att.attestation, app_pk: app.pk, expiry: att.expiry,
      });
    } catch (e) {
      throw new Error(relayerErrorText(e.message)); // the key service answers with the relayer's codes
    }
    return toHex(openWithAppKey(released.encrypted_d, app.sk));
  } finally {
    clearTimeout(slow);
    if ($('progress').textContent === KEY_STILL_WAITING) progress('');
  }
}

// ---- "Try again" after a key release that may still arrive (a late key) ----
// The relayer stopped waiting, or the connection dropped. The claim's transaction may land later, and the relayer
// answers a repeat of the same request from it (services/relayer server.js repeat). So the page keeps the one-time app
// key and attestation while the attestation still has time left, and "Try again" re-sends the identical request: no new
// sign-in, quota or gas. Any new sign-in drops the kept key; so does running out of time.

/** Room the relayer needs before the attestation's expiry (its 5 s margin, plus the round trip). */
const RETRY_MARGIN_MS = 15_000;
// state.retry while a key is kept: { app, wait, run, timer, xId }. Kept on `state`, as showClaimError can run before
// this point. `xId` is the account whose sign-in asked for the key: every sign-in path (X return, "Open the card as …",
// the mock sign-in) leaves this browser's session as that account, and the kept key is only good while it still is.

/** Wipe the kept app key, if any, and hide "Try again". Returns whether a key was kept. */
function dropRetry() {
  if (!state.retry) return false;
  clearTimeout(state.retry.timer);
  state.retry.app.wipe();
  state.retry = null;
  showRetry(false);
  return true;
}

/**
 * For an error from openOne: if its key may still arrive and the attestation (expiry, seconds) has time left, keep the
 * app key for "Try again" (`run` resumes the claim with it) and return the error to show; otherwise return `e`.
 */
function keepForRetry(e, app, expiry, run, xId) {
  const left = expiry * 1000 - Date.now() - RETRY_MARGIN_MS;
  if (!e?.wait || left <= 0) return e;
  dropRetry();
  state.retry = { app, wait: e.wait, run, xId, timer: setTimeout(retryExpired, left) };
  return new Error(keyWaitText(e.wait, true));
}

/** The kept attestation ran out before "Try again": say to sign in again instead. */
function retryExpired() {
  const { wait } = state.retry;
  dropRetry();
  if (!isOpened() && !$('claim-error').hidden) setText('claim-error', `Couldn't open the card: ${keyWaitText(wait, false)}`);
}

/** The kept app key is wiped after use, unless that use failed the same way and kept it again. */
const wipeUnlessKept = (app) => {
  if (app && state.retry?.app !== app) app.wipe();
};

/**
 * One envelope: d for an attested identity, then open. Returns the secret, or null when this envelope is sealed to
 * someone else (the key matched the identity, but the envelope does not open with it).
 */
async function openOne(env, xId, att, app, kn) {
  const n = state.link.network;
  if (att.identity !== envelopeIdentity(env, xId, n)) throw new Error('the sign-in checker attested a different identity');
  const d = await getKey(att, app, kn);
  try {
    return openEnvelope(env, d, xId, n, {
      mpkG2Hex: kn.mpk, ...(kn.hashToG1 ? { hashToG1: kn.hashToG1 } : {}), ...(state.link.meta ? { meta: state.link.meta } : {}),
    });
  } catch (e) {
    if (e.code === 'decrypt-failed') return null;
    throw e; // key-mismatch: the key network returned a key for another identity
  }
}

/** The card's key network with its MPK: pinned (t) or fetched from the mock key service (r). */
async function cardKeyNetwork() {
  const kn = keyNetwork(state.link.network, config);
  return kn.kind === 'near' ? kn : { ...kn, mpk: (await getJSON('/api/keyservice/mpk')).mpk };
}

async function unsealed(secret, xId, role) {
  openStage('open');
  const cards = await cardModule();
  const card = await cards.makeCard(toHex(secret), state.link.network, state.link.height, null);
  secret.fill(0);
  if (!card.link || !card.link.startsWith('https://gift.zodl.com/#')) throw new Error('card module gave no gift.zodl.com link');
  state.gift = card.link;
  state.xId = xId;
  state.role = role;
  setText('opened-as', openedAsText(nameFor(xId)));
  // Whoever holds the other copy can claim too, and the first claim in a block wins (FORMAT-v1: minter and claimant race).
  const race = raceNoteText({ role, hasSenderCopy: !!state.link.sender });
  setText('race-note', race);
  show('race-note', !!race);
  setText('redeem-note', redeemNoteText({ sealed: true, hasSenderCopy: !!state.link.sender }));
  setText('card-address', card.address);
  progress('');
  openStagesEnd(true);
  show('signin', false);
  openedFrame(state.link.network);
  show('opened', true);
  $('opened').dataset.ready = '1';
  state.net = state.link.network;
  setupHere();
  checkAmount(state.link.amount, state.link.version);
}

/** A plain card link (bearer, FORMAT-v1 §7): no seal, no sign-in. The card module checks the key and the address. */
async function openBearer(giftLink) {
  const cards = await loadCardModule(config);
  const card = await cards.parseLink(giftLink);
  if (!card.link || !card.link.startsWith('https://gift.zodl.com/#')) throw new Error('not a card link');
  state.gift = card.link;
  state.net = card.n;
  state.plainSub = card.amount ? `The link says ${card.amount} ${unitOf(card.n)}. Choose where it goes.` : PLAIN_SUB;
  setText('opened-as', state.plainSub);
  setText('card-address', card.address);
  show('bearer-note', true);
  document.querySelector('main').dataset.kind = 'plain';
  openedFrame(card.n);
  show('opened', true);
  $('opened').dataset.ready = '1';
  setupHere();
  checkAmount(card.amount, 'bearer', 'opened-amount');
}

// ---- claim right here: packages/engine in a Web Worker ----

const CONFIRMATIONS_WANTED = 10; // the engine's default: notes need 10 confirmations before they can be spent again
const here = {
  engine: null, busy: false, done: false, newCard: null, moveStarted: false, scan: null, scanAt: 0, early: false, amountRow: null, passing: false,
  // A pass-on card restored from this browser with a move into it started on an earlier visit (restorePassOn) or in
  // another tab (the storage listener): that move left no entry in `sent`, so until this page sees where the money went
  // the new card may hold it.
  movedEarlier: false,
  // This page's sweeps that reached the network and were not refused, until one is in a block or none can be any more:
  // { txid, targetHeight, expiryHeight, valueZats, kind }. While any is here, nothing may say "nothing moved".
  sent: [], watching: false, kind: null,
  keptHandle: '', // the kept card's @handle once the session names it (showKept), for the heading
};
/** The engine, with the deadlines of /api/config (tests shorten them; js/engine.js has the defaults). */
const newEngine = () => createEngine(config.engineDeadlines || {});

const canReadChain = () => state.net !== 'm' && config.lightwalletd !== false;

/**
 * Scan the card (the engine keeps the scanned wallet for the sweep). The amount check right after opening and the
 * claim buttons share one scan queue. `finishedAfter` (ms since epoch) says how fresh the caller needs it:
 *  - the Amount row takes any scan (0);
 *  - a sweep passes the moment of the click, so it is always built from a scan that finished after the click: a scan
 *    still running when the button was pressed is reused, a finished one is redone. Rescanning costs ~2-3 s live
 *    (birthdays sit a few blocks behind the tip), and an older scan would miss a note that arrived since: the sweep
 *    would leave it on the card while the page says "now empty". A note spent by someone else since the scan makes the
 *    broadcast fail as already spent, which the page reports; the sweep's expiry counts from the scanned tip.
 * A failed scan, or one with nothing spendable yet, is always redone.
 */
function scanOnce(onProgress, finishedAfter = 0) {
  const fresh = () => freshScan(onProgress);
  if (!here.scan) return (here.scan = fresh());
  here.scan = here.scan.then(
    (sum) => (sum.spendableZats > 0 && here.scanAt >= finishedAfter ? sum : fresh()),
    fresh,
  );
  return here.scan;
}

async function freshScan(onProgress) {
  here.engine ??= newEngine();
  here.progress = onProgress;
  here.early = false;
  const sum = await here.engine.call('scan', { link: state.gift, endpoint: location.origin + LIGHTWALLETD_PATH }, (p) => {
    if (p.stage === 'found') return showEarly(p.summary);
    here.progress?.(p);
  });
  here.scanAt = Date.now();
  showAmount(sum);
  return sum;
}

/**
 * An old card's amount, before its scan ends (the engine's `found`): shown when it says the card can
 * move and holds what the link says. Anything else (money still confirming, less than stated) waits for the whole scan,
 * which may find more. A tap on Send or Pass it on waits for that scan too, with its progress shown (scanOnce).
 */
function showEarly(sum) {
  const { row, stated } = here.amountRow ?? {};
  const st = cardChainState({ stated, ...sum });
  if (!row || here.busy || st.state !== 'ready' || st.warn) return;
  here.early = true;
  showAmount(sum);
}

/**
 * The Amount row from a scan: the chain's balance, with a warning when it is less than the link stated, or what an
 * empty card means. A card whose money already left it offers nothing to redeem or move: those would only fail.
 */
function showAmount(sum) {
  const { row, stated } = here.amountRow ?? {};
  if (!row) return;
  const st = cardChainState({ stated, ...sum, keepable: !!here.keepable });
  // Emptied by this page's own sweep: the result below says where the money went; no "ask the sender" warning.
  if (st.state === 'claimed' && minedSweep(sum)) Object.assign(st, { text: 'Moved out by your claim on this page.', warn: '' });
  show('claimed-kept', st.state === 'claimed' && !!st.warn && !!here.keepable); // the warning's "Your kept cards", as a link
  // One amount story (design Z2 recheck 2): once it can move, the heading and the big number are what a claim gives
  // (the engine's sweep, after the network fee), the same figure Send and Pass it on move; the balance and the fee are
  // the line under it.
  const bal = BigInt(sum.balanceZats);
  const sweep = BigInt(sum.sweepZats ?? 0);
  const gets = st.state === 'ready' && sweep > 0n && sweep < bal ? sweep : null;
  const unit = unitOf(state.net);
  // The heading carries the amount; the line under it says the fee is already off it, not the balance a second time
  // (design Z2 G6: each thing said once).
  setText(row, gets === null ? st.text : `${st.text} The ${zatsToZec(bal - sweep)} ${unit} network fee is already taken off.`);
  if (st.waitLine) setText('empty-line', st.waitLine);
  // A kept card: the account's list (/k) and balance learn from this reading of the chain that it is empty, or that one
  // listed as empty holds money again.
  const empty = st.state === 'claimed';
  if (state.link && state.xId && isKeptCard(state.link) && (empty || bal > 0n) && empty !== !!state.listedEmpty) {
    state.listedEmpty = empty;
    labelKept(state.frag, empty);
  }
  $(row).dataset.zats = String(sum.balanceZats);
  $(row).dataset.gets = gets === null ? '' : String(gets);
  $(row).dataset.state = st.state;
  setDisplay(st.state === 'claimed' ? '0' : st.state === 'behind' ? '—' : zatsToZec(gets ?? bal));
  // An empty plain card: what the link says and how long a payment takes are the screen's sub-line.
  const emptyPlain = !state.link && st.state === 'unfunded';
  const titled = ['ready', 'pending', 'partial'].includes(st.state); // the heading says the amount (paintTitle)
  setText('opened-as', emptyPlain ? st.warn : state.plainSub ? (titled ? PLAIN_SUB : state.plainSub) : $('opened-as').textContent);
  setText('amount-warn', emptyPlain ? '' : st.warn);
  $('amount-warn').classList.toggle('loss', st.state === 'ready' && !!st.warn);
  show('amount-warn', !!st.warn && !emptyPlain);
  // Check again reads the chain once more: offered while the money is not all there to move yet, never once this page
  // has sent it or the card is empty for good.
  show('amount-recheck', !here.done && !here.sent.length && st.state !== 'ready' && st.state !== 'claimed');
  if (st.state === 'claimed' && !here.sent.length) {
    showZodl(false);
    for (const id of ['here-actions', 'keep-why', 'send-form']) show(id, false);
    if (state.role === 'sender') setText('opened-as', `${$('opened-as').textContent.replace(/ Claiming it takes the money back\.$/, '')} It was already claimed, so there is nothing left to take back.`);
  }
}

/**
 * The amount, from the chain (FORMAT-v2 §2): right after a card opens, scan it and put its balance in the Amount row.
 * Where this page cannot read the chain, say what the amount rests on instead. `row` is the element that shows it.
 */
async function checkAmount(stated, version, row = 'opened-amount') {
  if (!canReadChain()) {
    setText(row, amountUncheckedText({ stated, version }));
    setDisplay(stated || '—');
    show(row, true);
    return;
  }
  here.amountRow = { row, stated };
  await readAmount();
}

/**
 * Reads the card's amount from the chain into the Amount row (here.amountRow). `finishedAfter` as for scanOnce: Check
 * again passes the moment of the tap, so it never shows an older scan. A failed read offers Check again, except on a
 * server on another Zcash network, where reading again cannot help.
 */
async function readAmount(finishedAfter = 0) {
  const { row, stated } = here.amountRow;
  show('amount-recheck', false);
  setText(row, 'Checking the Zcash network…');
  $(row).dataset.state = 'checking';
  setDisplay(stated || '—');
  show(row, true);
  try {
    await scanOnce((p) => {
      const line = progressLine(p);
      if (line && !here.busy && !here.early) setText(row, line);
    }, finishedAfter);
  } catch (e) {
    setText(row, engineMessage(e, { amountRow: true }));
    // The row's state says what its words say: the read ended, without an amount (not still 'checking').
    $(row).dataset.state = 'failed';
    show('amount-recheck', !here.done && engineErrorKind(errorLine(e)) !== 'chain');
  }
}

$('amount-recheck').addEventListener('click', () => {
  if (here.busy || here.done || !here.amountRow) return;
  readAmount(Date.now()).catch(() => {});
});

const UA_PREFIX = { m: 'u1', t: 'utest1', r: 'uregtest1' };

function setupHere() {
  show('here', true);
  // The store Zodl opens main-network cards only (it answered "Wrong Network" to a testnet card in the owner's final
  // round, BACKLOG G7): no store links for any other network (H1 fix 17).
  show('get-zodl', state.net === 'm');
  show('zodl-testnet', state.net !== 'm'); // in Details: on testnet the page shows no Zodl step at all (H1-F4)
  show('copy-gift', state.net === 'm');
  show('new-zodl-testnet', state.net !== 'm'); // the new card in Pass it on is on the same network
  if (state.net !== 'm') {
    // Testnet: the link for this site is the new card's link; the gift.zodl.com form (D4) stays, in Details (nothing on
    // testnet opens it, so it is not a second row in the new card: design Z2 recheck).
    $('zodl-testnet').after($('new-link-row'));
    setText('new-link-name', 'Zodl form of the new card link');
    setText('new-link-line', 'For Zodl on mainnet. Nothing opens it on testnet yet.');
    $('copy-new').textContent = 'Copy';
  }
  showViewerWays(state.net);
  // Address hints follow the card's network (a testnet card needs a testnet address).
  const ua = UA_PREFIX[state.net] || 'u1';
  for (const el of document.querySelectorAll('.ua-prefix')) el.textContent = ua;
  for (const el of document.querySelectorAll('.testnet-only')) el.hidden = state.net === 'm';
  for (const el of document.querySelectorAll('.mainnet-only')) el.hidden = state.net !== 'm';
  $('send-to').placeholder = `${ua}…`;
  let off = null;
  if (state.net === 'm') off = 'Claiming on this page is off right now (testnet only for now). Copy the link for Zodl instead.';
  else if (config.lightwalletd === false) off = 'Claiming on this page is off right now: this site has no Zcash network connection. Nothing has moved; open the link here again later.';
  if (off) {
    setText('here-off', off);
    show('here-off', true);
    show('here-actions', false);
  }
  // Keep (BACKLOG D4): a sealed card opened with an X sign-in by its recipient (the sender's reclaim copy takes the money
  // back to a wallet), not a plain card link, and not already a kept card.
  const keepable = !off && !!state.link && !!state.xId && state.role === 'recipient' && !isKeptCard(state.link);
  show('keep-start', keepable);
  show('keep-why', keepable);
  here.keepable = keepable;
  // Send and Pass it on both need a wallet: "no app" only where Keep is offered (H1 fix 16).
  setText('here-head', keepable ? 'Or claim it right here, no app' : 'Or send it to a wallet you already have');
  show('inapp-keep', keepable && inXViewer(navigator.userAgent)); // the viewer banner names Keep only where it is offered
  restorePassOn();
  if (keepable) restoreKept();
}

/**
 * The X viewer banner's way to carry on, once the card's network is known: Zodl's paste for a main-network card, this
 * page's claim buttons for another (no Zodl build opens it; H1-F3), nothing where those buttons are off.
 */
function showViewerWays(net) {
  show('inapp-zodl', net === 'm');
  show('inapp-here', net !== 'm' && config.lightwalletd !== false);
}

function step(name, st) {
  const li = $(`step-${name}`);
  if (li) li.dataset.state = st;
}

function hereButtons(on) {
  for (const id of ['send-start', 'pass-start', 'keep-start', 'send-go', 'amount-recheck']) $(id).disabled = !on;
}

/** Engine errors arrive as "<kind>: <message>"; the page shows them in words with a next step for the card's network (util.js). */
function engineMessage(e, opts) {
  return engineErrorText(errorLine(e), { ...opts, network: state.net });
}

function onEngineProgress(p) {
  const s = progressStep(p.stage);
  if (s === 'prove' || s === 'send') step('scan', 'done');
  if (s === 'send') step('prove', 'done');
  if (s) step(s, /^(scanned|proved|broadcast)$/.test(p.stage) ? 'done' : 'active');
  const line = progressLine(p);
  setText('here-progress', line);
  show('here-progress', !!line);
}

async function claimHere(kind, to) {
  if (here.busy || here.done) return;
  // Pass it on and Keep make a card and hand out a link built from this page's address: never over plain http (G2).
  const insecure = kind !== 'send' ? insecurePageText(location) : null;
  if (insecure) {
    setText('here-error', insecure);
    return show('here-error', true);
  }
  const clickedAt = Date.now();
  here.busy = true;
  here.kind = kind;
  hereButtons(false);
  show('here-error', false);
  show('steps', true);
  for (const n of ['scan', 'prove', 'send', 'confirm']) step(n, '');
  here.engine ??= newEngine();
  const endpoint = location.origin + LIGHTWALLETD_PATH;
  let reachedScan = false;
  let refusal = null;
  let cardGone = false; // the refusal is that the card was already claimed
  let attempt = null; // this try's sweep, once it is handed to the network
  try {
    // A bad address is refused before anything touches the network.
    if (kind === 'send') await here.engine.call('checkAddress', { network: state.net, address: to });
    step('scan', 'active');
    reachedScan = true;
    // A scan that finishes after the click: the amount check's scan if it is still running, else a new one.
    here.progress = onEngineProgress;
    const sum = await scanOnce(onEngineProgress, clickedAt);
    step('scan', 'done');
    // An earlier try of this page that is in a block by now: that is the result, there is nothing left to move.
    const ours = minedSweep(sum);
    if (ours) {
      showSent(ours.c, true);
      watchSent(endpoint).catch(() => {});
      return;
    }
    // Someone else's claim is in a block: an earlier try of this page that spent the same money never can be.
    if (here.sent.length && BigInt(sum.balanceZats) === 0n && BigInt(sum.spentZats ?? 0) > 0n) return showDropped();
    // Checking again from this page is free; a sealed card reopened by reload costs one of its few opens an hour
    // (relayer per-identity limit), so a wait says to stay (sweepRefusalText `sealed`).
    refusal = sweepRefusalText(sum, Date.now(), { sealed: !!state.link });
    if (refusal) {
      cardGone = cardChainState(sum).state === 'claimed';
      throw new Error(refusal);
    }
    const unit = unitOf(state.net);
    const holds = `The card holds ${zatsToZec(BigInt(sum.balanceZats))} ${unit}.`;
    // The unit once per sentence (design Z2 recheck): "holds 0.0501 testnet ZEC. Moving 0.05 after the 0.0001 network fee."
    const moving = zatsToZec(BigInt(sum.sweepZats));
    const fee = `${zatsToZec(BigInt(sum.feeZats))} network fee`;
    // Money in the old Orchard pool is not swept: said on the same line, so it is seen while the rest moves.
    const orchard = sum.unsupportedOrchardZats > 0 ? ` ${orchardPartText(sum.unsupportedOrchardZats, state.net)}` : '';
    setText('here-balance', `${holds} Moving ${moving} after the ${fee}.${orchard}`);
    show('here-balance', true);
    if (kind === 'pass') {
      // Two taps. The first makes the new card and shows its link; the money moves into it only once the link is saved
      // (Copy, Share or the tick), so it never sits in a card nobody has a copy of. The card is also kept in this
      // browser, so a retry, a reload or a closed tab finds the same card: if a broadcast got through, it is there.
      // A card another tab of this browser made for this card meanwhile is the one to use: minting another here would
      // overwrite the kept copy of a card money may already be moving into.
      if (!here.newCard && adoptStoredPassOn()) return passOnShown(holds, moving, fee, orchard);
      if (!here.newCard) {
        const minted = await here.engine.call('passOnCard', {});
        const matches = await newCardMatches(minted); // its address is the one its key pays to (G2), before it is kept
        // Read again after the mint: another tab may have kept its card meanwhile (this tab ignores storage events while
        // busy). Its entry may be the only copy of a card money is moving into, so it is taken up, never overwritten.
        if (!here.newCard && adoptStoredPassOn()) return passOnShown(holds, moving, fee, orchard);
        if (!here.newCard && !matches) throw new Error('the new card does not match its key');
        here.newCard ??= minted;
      }
      keepPassOn(here.newCard);
      showNewCard(here.newCard);
      if (!$('new-saved').checked) return passOnShown(holds, moving, fee, orchard);
      // The money goes to the address of the key in the saved link, checked here rather than taken from the engine's
      // word or from this browser's storage (another tab, or any page of this site, can write it), as Keep does (G2).
      if (!(await newCardMatches(here.newCard))) throw new Error('the new card does not match its key');
      to = here.newCard.address;
      // Recorded before the broadcast, so a closed tab or a later failure knows the money may be in the new card.
      here.moveStarted = true;
      keepPassOn(here.newCard);
      here.passing = true;
    }
    if (kind === 'keep') {
      // The kept card first: sealed to this account only, saved in this browser and on the site. Only once the site
      // holds it does the money move, so it never sits in a card nobody can find again. A failure here moved nothing.
      // Run on every try, even for a card shown as kept: only the site's checked answer (on this try or an earlier one
      // in this browser) counts as kept, never a copy in this browser alone. The site's write is idempotent.
      try {
        here.keepCard = await makeKeptCard();
      } catch (e) {
        if (e.keep) refusal = e.message; // the site's or the sign-in's answer; an engine error keeps its own words
        throw e;
      }
      to = here.keepCard.address;
    }
    step('prove', 'active');
    const sweep = await here.engine.call('sweep', { to, endpoint }, (p) => {
      // From here on the transaction may be on the network, whatever its answer says (or if none comes).
      if (p.stage === 'broadcasting' && p.txid) {
        attempt = { txid: p.txid, targetHeight: p.targetHeight, expiryHeight: p.expiryHeight, valueZats: p.valueZats, kind, at: Date.now() };
        here.sent.push(attempt);
        if (kind === 'keep') {
          showKept(here.keepCard); // not before: the page says "Done" from here on (it said so for the whole proof)
          listKept(here.keepCard, p.valueZats);
        }
      }
      onEngineProgress(p);
    });
    step('send', 'done');
    attempt ??= { txid: sweep.txid, targetHeight: sweep.targetHeight, expiryHeight: sweep.expiryHeight, valueZats: sweep.valueZats, kind, at: Date.now() };
    if (!here.sent.includes(attempt)) here.sent.push(attempt);
    if (kind === 'keep') {
      showKept(here.keepCard);
      listKept(here.keepCard, attempt.valueZats);
    }
    showSent(attempt, false);
    $('tx').dataset.wasmMb = String(sweep.wasmMemoryMb ?? '');
    show('new-saved-row', false);
    if (kind === 'send' || kind === 'keep') sendReplacesNewCard(false);
    watchSent(endpoint).catch(() => {});
  } catch (e) {
    // A retry scans again (the failure may come from chain state that has moved on), unless it failed before the scan
    // step (e.g. a bad address), where clearing would start a second scan beside the one still running.
    if (reachedScan) here.scan = null;
    for (const n of ['scan', 'prove', 'send']) if ($(`step-${n}`).dataset.state === 'active') step(n, 'failed');
    const message = String(e?.message ?? e);
    const cls = refusal ? 'refusal' : engineErrorKind(message);
    // A refused broadcast never entered the mempool, nor did one turned away by a rate limit: this try is not on the
    // network (an earlier one may be).
    if (attempt && (cls === 'conflict' || cls === 'refused' || cls === 'busy')) here.sent = here.sent.filter((c) => c !== attempt);
    // The node's refusal text is not proof of a race (Zebra gives every refusal one code): read the card again.
    let rescan = null;
    if ((cls === 'conflict' || cls === 'refused') && !here.sent.length) {
      rescan = await scanOnce(null, Date.now()).catch(() => null);
      if (!rescan) here.scan = null;
      if (cls === 'conflict' && rescan && BigInt(rescan.balanceZats) > 0n && here.amountRow) {
        setText(here.amountRow.row, `${zatsToZec(BigInt(rescan.balanceZats))} ZEC on the Zcash network, but another transaction is already moving it (waiting for a block)`);
      }
    }
    if (here.done) return; // an earlier try was confirmed meanwhile: the page shows that instead
    // A pass-on that may still be on its way keeps the leave-page warning; anything else ends it.
    here.passing = here.sent.some((c) => c.kind === 'pass');
    const { text, hideNewCard } = sweepFailureText({
      message, kind, refusal, rescan, newCard: !!here.newCard && !$('new-card').hidden, mayHaveSent: here.sent.length > 0,
      sentKinds: here.sent.map((c) => c.kind), movedEarlier: here.movedEarlier, cardGone, kept: !!here.keepCard, network: state.net,
    });
    if (hideNewCard) passOnStartOver();
    setTextWithDetails('here-error', text, refusal ? '' : engineErrorDetail(message));
    show('here-error', true);
    show('here-progress', false);
    if (here.sent.length) watchSent(endpoint).catch(() => {});
    if (!$('here-actions').hidden) hereButtons(true);
    if (here.newCard && !$('new-card').hidden) passOnGate();
  } finally {
    here.busy = false;
    paintBack();
  }
}

/** Whether a new card's address is the one its link's key pays to (the card module reads the link here). */
async function newCardMatches(card) {
  try {
    return (await (await cardModule()).parseLink(card.link)).address === card.address;
  } catch {
    return false;
  }
}

/** The new card is on screen, and the money not moving yet: the next tap moves it, once the new card's link is saved. */
function passOnShown(holds, moving, fee, orchard = '') {
  hereButtons(true);
  passOnGate();
  setText('here-balance', $('new-saved').checked
    ? `${holds} Will move ${moving} (after the ${fee}) into the new card when you tap Move the money into the new card.${orchard}`
    : `${holds} Will move ${moving} (after the ${fee}) once the new card's link is saved.${orchard}`);
}

/** Pass it on, once the new card is on screen: the button moves the money, and only after its link is saved. */
function passOnGate() {
  $('pass-start').textContent = 'Move the money into the new card';
  show('new-saved-row', true);
  placePassButton(true);
  $('pass-start').disabled = !$('new-saved').checked;
}

/**
 * The new card was hidden because nothing reached it (the page says not to send its link): Pass it on starts over.
 * The same card comes back on the next tap (it is kept), but its link must be saved again before money moves into it.
 */
function passOnStartOver() {
  show('new-card', false);
  show('new-saved-row', false);
  placePassButton(false);
  $('pass-start').textContent = 'Pass it on';
  $('new-saved').checked = false;
  here.moveStarted = false;
  if (here.newCard) keepPassOn(here.newCard);
}

// The new card made for "Pass it on", kept in this browser (localStorage) under the old card's address with no expiry:
// a closed tab or a crash after the money moved must not lose the only copy of its key. It is removed only after a
// successful send to the user's own address (the new card then stays empty). It is readable by anyone using this
// browser, like the old card's link in its history.
const PASS_ON_KEY = () => `zecdrop-pass-on:${$('card-address').textContent.trim()}`;

function keepPassOn(card) {
  try {
    localStorage.setItem(PASS_ON_KEY(), JSON.stringify({ link: card.link, address: card.address, amount: card.amount ?? null, saved: $('new-saved').checked, moveStarted: here.moveStarted }));
  } catch {
    // storage full or blocked: the link on screen and the save step still hold
  }
}

function forgetPassOn() {
  try {
    localStorage.removeItem(PASS_ON_KEY());
  } catch {
    // nothing kept
  }
}

// Another tab of this browser started the move into the same new card (it writes the kept entry before its broadcast;
// the storage event reaches only the other tabs): from then on this tab treats it as a move started earlier, so a
// failure here never says to drop that card, and this tab's own writes keep the move on record. A tab that has no new
// card yet takes that one up and shows it, as on a reload, so it never makes a second card that would replace it.
addEventListener('storage', (e) => {
  if (e.key !== PASS_ON_KEY()) return;
  const kept = keptPassOn(e.newValue);
  if (kept?.moveStarted !== true) return;
  if (!here.newCard) {
    if (!here.busy && !here.done && !$('opened').hidden && !$('here').hidden) adoptStoredPassOn();
    return;
  }
  if (kept.link === here.newCard.link) {
    here.moveStarted = true;
    here.movedEarlier = true;
  }
});

/** A kept pass-on entry (keepPassOn's JSON), checked, or null. */
function keptPassOn(json) {
  let kept = null;
  try {
    kept = JSON.parse(json || 'null');
  } catch {
    return null;
  }
  if (!kept || typeof kept.link !== 'string' || !kept.link.startsWith('https://gift.zodl.com/#') || typeof kept.address !== 'string' || !kept.address) return null;
  return kept;
}

/** The new card this browser keeps for this card, read now (another tab may have written it since this one opened). */
function storedPassOn() {
  try {
    return keptPassOn(localStorage.getItem(PASS_ON_KEY()));
  } catch {
    return null;
  }
}

/** On opening a card this browser already started to pass on: show that new card again, with what is known. */
function restorePassOn() {
  adoptStoredPassOn();
}

/** Takes up the new card kept in this browser for this card, if any, and shows it with what is known; true if it did. */
function adoptStoredPassOn() {
  const kept = storedPassOn();
  if (!kept) return false;
  here.newCard = { link: kept.link, address: kept.address, amount: kept.amount };
  $('new-saved').checked = kept.saved === true;
  here.moveStarted = kept.moveStarted === true;
  here.movedEarlier = here.moveStarted;
  showNewCard(here.newCard);
  setText('new-card-restored', here.moveStarted
    ? 'This browser made this new card earlier, to pass the card on, and started moving the money into it. If that move went through, the money is in this new card.'
    : 'This browser made this new card earlier, to pass the card on, and did not start moving the money into it.');
  show('new-card-restored', true);
  passOnGate();
  return true;
}

/** The sweep of this page (in here.sent) that a scan saw spend the card, with its height and confirmations, or null. */
function minedSweep(sum) {
  for (const s of sum.spentBy ?? []) {
    const c = here.sent.find((x) => x.txid === s.txid);
    if (c) return { c, height: s.height, confirmations: Math.max(1, sum.tip - s.height + 1) };
  }
  return null;
}

/**
 * The "Put it in Zodl" block: its heading, store links (main network only), steps, Copy link for Zodl and the redeem
 * note. Hidden once the card's money is gone or on its way out from this page (H1 fix 23).
 */
function showZodl(on) {
  for (const id of ['zodl-head', 'zodl-steps', 'redeem-note']) show(id, on);
  show('copy-gift', on && state.net === 'm'); // no Zodl step on testnet (H1-F4)
  show('get-zodl', on && state.net === 'm');
}

/** A sweep of this page is on the network (`confirmed`: in a block): the result replaces the buttons. */
function showSent(c, confirmed) {
  here.done = true;
  showZodl(false);
  placePassButton(false);
  // In a block: one success line, the result below, says where the money went (H1 fix 23).
  if (confirmed) {
    show('here-balance', false);
    show('kept-line', false);
  }
  $('txid').textContent = c.txid;
  $('tx').dataset.txid = c.txid;
  $('tx').dataset.kind = c.kind;
  setText('tx-line', sentText({ kind: c.kind, zec: c.valueZats != null ? zatsToZec(BigInt(c.valueZats)) : null, confirmed, network: state.net }));
  if (!confirmed) setText('tx-title', watchTitleText({ confirmations: 0 }));
  show('tx', true);
  for (const id of ['here-error', 'here-progress', 'here-actions', 'keep-why', 'send-form', 'new-saved-row', 'amount-recheck']) show(id, false);
  if (confirmed) {
    for (const n of ['scan', 'prove', 'send']) step(n, 'done');
    here.sent = [c];
    here.movedEarlier = false; // this page now knows where the money went
    // The send (or keep) is in a block: no pass-on into the new card can be any more (it spent the same money).
    if (c.kind === 'send' || c.kind === 'keep') sendReplacesNewCard(true);
  }
}

/**
 * A send to the user's own address, or a keep into the card kept with their X account, went out (`mined`: it is in a
 * block). A new card made earlier for Pass it on stays empty then, so it is no longer shown or kept. While a pass-on into it may still be on the network (an earlier try of
 * this page, or a move started on an earlier visit), the send may yet lose the race to it: the card stays shown and
 * kept until the send is in a block.
 */
function sendReplacesNewCard(mined) {
  if (!here.newCard) return;
  if (!mined && (here.sent.some((c) => c.kind === 'pass') || here.movedEarlier)) return;
  placePassButton(false);
  forgetPassOn();
  here.newCard = null;
  here.moveStarted = false;
  here.movedEarlier = false;
  show('new-card', false);
  show('new-card-restored', false);
}

/** Another claim is in a block, so none of this page's sweeps can ever be: say so, and nothing more to do here. */
function showDropped() {
  const pass = here.sent.some((c) => c.kind === 'pass');
  const keep = here.sent.some((c) => c.kind === 'keep');
  // The claim in a block may be the move into the new card started on an earlier visit: then the card stays.
  const movedEarlier = here.movedEarlier && !!here.newCard;
  here.sent = [];
  here.done = true;
  here.passing = false;
  step('confirm', 'failed');
  show('tx', false);
  if (pass && !movedEarlier) show('new-card', false);
  for (const id of ['here-actions', 'send-form', 'here-progress', 'new-saved-row']) show(id, false);
  placePassButton(false);
  setText('here-error', sweepDroppedText({ pass, keep, movedEarlier }));
  show('here-error', true);
  here.engine?.call('forget').catch(() => {});
}

/** Every sweep of this page is past its expiry height unmined, and the card still holds the money: offer a new try. */
function showExpired() {
  here.sent = [];
  here.done = false;
  showZodl(true);
  show('kept-line', !!here.keepCard);
  here.passing = false;
  here.scan = null;
  step('confirm', 'failed');
  show('tx', false);
  setText('here-error', sweepExpiredText({ newCard: !!here.newCard && !$('new-card').hidden }));
  show('here-error', true);
  show('here-actions', true);
  if (here.kind === 'send') show('send-form', true);
  if (!here.busy) hereButtons(true);
  if (here.newCard && !$('new-card').hidden) passOnGate();
}

function showNewCard(card) {
  $('new-link').value = card.link;
  $('new-card').dataset.link = card.link;
  setText('new-amount', card.amount ?? '?');
  // The new card receives the whole sweep: its face value plus the fee reserve its own claim pays from (ZIP 2009 takes
  // 2,000 zats of it for one note, so its claimant gets more than the face value).
  let total = '?';
  try { if (card.amount) total = zatsToZec(zecToZats(card.amount) + FEE_RESERVE_ZATS); } catch { /* shown as '?' */ }
  setText('new-total', total);
  setText('new-here-link', claimHereLink(location.origin, card.link));
  show('share-new', typeof navigator.share === 'function');
  show('new-card', true);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Watches this page's sweeps (here.sent) until one has CONFIRMATIONS_WANTED confirmations, or none can be mined any
 * more. Before the first block the page cannot tell "waiting in the mempool" from "never arrived" (both have no height),
 * so it also reads the card itself now and then: a scan sees which transaction spent it (spentBy), and once the chain
 * is past a sweep's expiry height an unmined sweep never will be. One poll per block (config.confirmPollMs, 25 s), slower
 * after failures (at most 2 min), so many open pages do not use up the server's shared rate limit.
 */
async function watchSent(endpoint) {
  if (here.watching) return;
  here.watching = true;
  try {
    await watchLoop(endpoint);
  } finally {
    here.watching = false;
  }
}

async function watchLoop(endpoint) {
  const base = config.confirmPollMs || 25_000;
  let failures = 0;
  let mined = null;
  let lastCheck = { tip: 0, at: Date.now() };
  for (;;) {
    if (!here.sent.length) return;
    // A retry is running: its own scan sees an earlier sweep that is in a block (minedSweep). A poll now would wait
    // behind the retry's proof in the one engine worker and run into its deadline, which stops the worker mid-proof.
    if (here.busy) {
      await sleep(base);
      continue;
    }
    let tip = null;
    for (const c of mined ? [mined.c] : here.sent) {
      try {
        const st = await here.engine.call('status', { endpoint, txid: c.txid });
        tip = Math.max(tip ?? 0, st.tip);
        if (st.height) {
          mined = { c, height: st.height, confirmations: st.confirmations };
          break;
        }
        if (mined && mined.c === c) mined = null; // a reorg took it out again
      } catch {
        // counted below: a failed poll is retried
      }
    }
    failures = tip == null ? failures + 1 : 0;
    if (!mined && !here.busy) {
      // Read the card itself: from three blocks after the sweep's target height (one block past is normal waiting),
      // every four blocks, and once the chain is past every sweep's expiry; while the server fails, every 2 minutes.
      const minTarget = Math.min(...here.sent.map((c) => c.targetHeight ?? Infinity));
      const maxExpiry = Math.max(...here.sent.map((c) => c.expiryHeight ?? 0));
      const due = tip != null
        ? tip > maxExpiry || (tip >= minTarget + 3 && tip >= lastCheck.tip + 4)
        : failures >= 6 && Date.now() - lastCheck.at > 120_000;
      if (due) {
        lastCheck = { tip: tip ?? lastCheck.tip, at: Date.now() };
        here.scan = null;
        const sum = await scanOnce(null, Date.now()).catch(() => null);
        if (sum) {
          lastCheck.tip = Math.max(lastCheck.tip, sum.tip);
          const ours = minedSweep(sum);
          if (ours) mined = ours;
          else if (BigInt(sum.balanceZats) === 0n && BigInt(sum.spentZats ?? 0) > 0n) return showDropped();
          else if (BigInt(sum.balanceZats) > 0n && sum.tip > maxExpiry) return showExpired();
        } else {
          here.scan = null;
        }
      }
    }
    if (!here.sent.length) return; // a retry settled it meanwhile
    if (mined) {
      showSent(mined.c, true);
      $('confirmations').dataset.n = String(mined.confirmations);
    }
    const n = mined?.confirmations ?? 0;
    const kind = (mined?.c ?? here.sent[0]).kind;
    if (!here.done) {
      // An earlier try's answer was lost: show what the page is checking for, beside the error line above.
      const c = here.sent[here.sent.length - 1];
      $('txid').textContent = c.txid;
      setText('tx-line', sentText({ kind: c.kind, zec: c.valueZats != null ? zatsToZec(BigInt(c.valueZats)) : null, maybe: true, network: state.net }));
    }
    setText('tx-title', watchTitleText({ confirmations: n, failures, wanted: CONFIRMATIONS_WANTED }));
    $('tx').dataset.n = String(n);
    setText('confirmations', watchLineText({
      confirmations: n, height: mined?.height, kind, failures, wanted: CONFIRMATIONS_WANTED, network: state.net, sinceMs: (mined?.c ?? here.sent[0]).at,
    }));
    show('tx', true);
    if (n >= CONFIRMATIONS_WANTED) {
      step('confirm', 'done');
      here.passing = false;
      here.engine.call('forget').catch(() => {});
      return;
    }
    step('confirm', 'active');
    await sleep(failures ? Math.min(base * 2 ** failures, Math.max(120_000, base)) : base);
  }
}

// ---- mock sign-in: token "mock:<id>" (attestor mock mode) ----

async function mockClaim(xId, resume = null) {
  const n = state.link.network;
  if (!resume) dropRetry();
  const kn = resume?.kn ?? (await cardKeyNetwork());
  const app = resume?.app ?? newAppKey(kn); // one-time key; d comes back encrypted to it
  try {
    const list = envelopes();
    for (let i = resume?.i ?? 0; i < list.length; i++) {
      const { role, env } = list[i];
      let att = i === resume?.i ? resume.att : null;
      if (!att) {
        openStage('signin');
        const salt = toHex(envelopeSalt(env));
        att = await postJSON('/api/attestor/attest', {
          x_access_token: `mock:${xId}`, x_id: xId, salt, network: n, app_pk: app.pk,
        });
      }
      let secret;
      try {
        secret = await openOne(env, xId, att, app, kn);
      } catch (e) {
        throw keepForRetry(e, app, att.expiry, () => mockClaim(xId, { kn, app, i, att }), xId);
      }
      if (secret) return unsealed(secret, xId, role);
    }
  } finally {
    wipeUnlessKept(app);
  }
  if ($('ostep-key').dataset.state === 'active') openStage('open');
  showWrongAccount(xId);
}

// ---- returning visitors: the attestor's own sign-in session (BACKLOG B2; services/attestor/src/session.js) ----
// After one X sign-in the attestor keeps an HttpOnly cookie "this browser proved X id N" (30 days). The page never
// sees the cookie; it asks the attestor who is signed in (common.js readSession), and for attestations under its
// one-time app key.

const isOpened = () => $('opened').dataset.ready === '1';

/**
 * The session block: "Signed in as … · Not you? Sign out", and with `offerOpen` (card not opened yet) an "Open the card
 * as …" button that replaces the X sign-in. Not opened automatically: each try is a claim on the key network, recorded
 * on NEAR as a hash of (X id, card) that anyone holding the link can test, so a visitor who is not the recipient must not
 * send one just by viewing the page; and a page elsewhere could otherwise make a signed-in browser spend its quota.
 */
function showSession(s, { offerOpen }) {
  if (s) markSignedIn(true); // the send page's check reads it (review 2); a null here may be a failed read, so no clearing
  // An X sign-in opens no Discord card, nor the other way: on such a card this browser counts as not signed in yet.
  if (s && state.link && platformOf(s.x_id) !== linkPlatform()) s = null;
  state.session = s;
  // Lines written before this page knew the session's @handle use it now (H1 fix 19).
  if (s && state.wrongXId === s.x_id && !$('claim-error').hidden && !isOpened()) {
    setText('claim-error', cannotOpenText(nameFor(s.x_id)));
    show('wrong-signout', true);
  }
  if (s && isOpened() && state.xId === s.x_id && $('opened-as').textContent === openedAsText(noBreakName(accountText(s.x_id)))) {
    setText('opened-as', openedAsText(nameFor(s.x_id)));
  }
  if (s) {
    const name = s.handle ? `@${s.handle}` : noBreakName(accountText(s.x_id));
    setText('session-name', name);
  }
  paintMine();
  const offer = !!s && offerOpen && !isOpened();
  show('session', !!s);
  show('session-open', offer);
  if (offer) show('signin', false);
}

/** Whether the signed-in account is the card's checked sender, who holds a copy to take the money back with. */
const isMine = () => !!state.session && state.checkedId === state.session.x_id && !!state.link?.sender;

/** The sender looking at their own card (on Discord its button sits in their own chat): what opening it is for. */
function paintMine() {
  show('who-mine', isMine());
  if (state.session) setText('session-open', isMine() ? 'Open it to take the money back' : `Open the card as ${$('session-name').textContent}`);
}

function signedOut() {
  state.session = null;
  paintMine();
  markSignedIn(false);
  show('session', false);
  if (!isOpened()) show('signin', true);
}

async function sessionClaim() {
  dropRetry();
  for (const id of ['session-open', 'signout-btn', 'signin-btn']) $(id).disabled = true;
  show('claim-error', false);
  openStage('signin');
  let app = null;
  const list = envelopes();
  try {
    const kn = await cardKeyNetwork();
    app = newAppKey(kn);
    let r;
    try {
      r = await postJSON('/api/attestor/session/attest', {
        network: state.link.network, salts: list.map(({ env }) => toHex(envelopeSalt(env))), app_pk: app.pk,
      });
    } catch (e) {
      if (e.status === 401) {
        // The session ended in the meantime (signed out elsewhere, or expired), or a send-page sign-in in another tab
        // replaced it with its one-hour sender session, which opens nothing: back to the X sign-in.
        progress('');
        openStagesHide();
        signedOut();
        setText('claim-error', e.message === 'sender_only_session'
          ? "This browser's sign-in is now the send page's one-hour sign-in, which can't open cards. Sign in with X to open the card."
          : 'Your sign-in has ended. Sign in with X again.');
        show('claim-error', true);
        for (const id of ['signin-btn', 'signout-btn']) $(id).disabled = false;
        return;
      }
      throw new Error(sessionErrorText(e));
    }
    const xId = normAccount(r.x_id);
    if (!xId || !Number.isSafeInteger(r.expiry) || !Array.isArray(r.attestations)) throw new Error('the sign-in checker gave an incomplete answer');
    await openAttested(xId, r.expiry, list.map((_, i) => r.attestations[i] ?? null), app, kn, true);
  } finally {
    wipeUnlessKept(app);
    $('session-open').disabled = false;
    $('signout-btn').disabled = false;
  }
  show('session-open', false);
  // This account cannot open it: offer the X sign-in for another account (it replaces the session).
  if (!isOpened()) show('signin', true);
}

/**
 * Open the card with attestations for `xId` (one per envelope, in envelopes() order; null = none). Recipient first, then
 * the sender's reclaim copy: on NEAR each try is one transaction, so stop at the first that opens.
 */
async function openAttested(xId, expiry, atts, app, kn, fromSession = false, from = 0) {
  const list = envelopes();
  for (let i = from; i < list.length; i++) {
    const a = atts[i];
    if (!a?.identity || !a?.attestation) continue;
    let secret;
    try {
      secret = await openOne(list[i].env, xId, { identity: a.identity, attestation: a.attestation, expiry }, app, kn);
    } catch (e) {
      // "Try again" resumes at this envelope with the same key and attestations (the same request to the relayer).
      throw keepForRetry(e, app, expiry, () => openAttested(xId, expiry, atts, app, kn, fromSession, i), xId);
    }
    if (secret) return unsealed(secret, xId, list[i].role);
  }
  // The key network did its part; this account's key just does not open this card. Fail the last step, not the key step.
  if ($('ostep-key').dataset.state === 'active') openStage('open');
  showWrongAccount(xId);
  if (fromSession) {
    // As sessionClaim's ending does; needed here too when this was reached through "Try again", where that does not run.
    show('session-open', false);
    show('signin', true);
  }
}

$('session-open').addEventListener('click', () => sessionClaim().catch(showClaimError));

/**
 * End this browser's sign-in. `btn` is the button tapped ("Not you? Sign out", or the wrong-account screen's "Sign out
 * and use another account", where the first is hidden): a failure is said on it, so it is seen where the tap was.
 */
async function signOut(btn) {
  btn.disabled = true;
  // A key kept for "Try again" was asked for with this account's sign-in: signing out ends it too, even if the
  // session end below fails (the next person at this tab must not open the card with it).
  const dropped = dropRetry();
  try {
    await postJSON('/api/attestor/session/end', {});
    signedOut();
    if (!isOpened()) {
      show('claim-error', false);
      show('wrong-signout', false);
      show('wrong-v2', false);
      // The last try's steps go too: with its error line gone, a red "Opening it" would be left with nothing saying why.
      openStagesHide();
      progress('');
    }
  } catch {
    // The kept key is gone either way: its error line pointed at "Try again", which is no longer on screen.
    if (dropped) show('claim-error', false);
    flash(btn, 'Could not sign out just now. Try again');
  } finally {
    btn.disabled = false;
  }
}

$('signout-btn').addEventListener('click', () => signOut($('signout-btn')));
$('wrong-signout').addEventListener('click', () => signOut($('wrong-signout')));

// ---- real sign-in: X OAuth 2.0 through the attestor ----

/**
 * Whether the sign-in service answers (GET /api/attestor/health, not rate limited, no state), checked when the card
 * shows. "Sign in with X" leaves the page, so with the service down the tap would land on the proxy's error page with
 * no card and no way on. The check runs ahead of the tap because the jump to X must happen in the tap itself.
 */
function checkAttestor() {
  return fetch('/api/attestor/health', { cache: 'no-store' })
    .then((r) => r.ok, () => false)
    .then((ok) => (attestorUp = ok));
}

/** The card a sign-in in this browser started from (any tab), if it is under 15 minutes old. Removed once read. */
function takeKeptCard() {
  let kept = null;
  try {
    const raw = localStorage.getItem(CARD_KEPT);
    localStorage.removeItem(CARD_KEPT);
    kept = JSON.parse(raw);
  } catch {
    return null;
  }
  const age = Date.now() - kept?.t;
  if (typeof kept?.frag !== 'string' || !(age >= 0 && age <= CARD_KEPT_MS) || /(^|&)(x_id|error|i0|a0)=/.test(kept.frag)) return null;
  try {
    parseSealedLink(`#${kept.frag}`);
  } catch {
    return null;
  }
  return kept.frag;
}

function dropStaleKeptCard() {
  try {
    const kept = JSON.parse(localStorage.getItem(CARD_KEPT));
    const age = Date.now() - kept?.t;
    if (kept !== null && !(age >= 0 && age <= CARD_KEPT_MS)) localStorage.removeItem(CARD_KEPT);
  } catch {
    try {
      localStorage.removeItem(CARD_KEPT); // unreadable: never usable
    } catch {
      // storage blocked
    }
  }
}

async function startOAuth() {
  dropRetry();
  const kn = keyNetwork(state.link.network, config); // throws for a network with no key network (mainnet)
  if (attestorUp === false) {
    // Down when last checked: check again, and either way ask for a fresh tap (no jump to X after async work).
    $('signin-btn').disabled = true;
    const up = await checkAttestor();
    $('signin-btn').disabled = false;
    return showClaimError(up ? 'The sign-in service is answering again. Tap "Sign in with X" once more.' : SIGNIN_DOWN);
  }
  const app = newAppKey(kn);
  const salts = envelopes().map(({ env }) => toHex(envelopeSalt(env)));
  try {
    sessionStorage.setItem(STASH, JSON.stringify({ frag: state.frag, ...app.stash() }));
  } catch {
    // storage blocked: the sign-in could not come back to this card (and its cookie is refused too), so stay here
    app.wipe();
    return showClaimError(STORAGE_BLOCKED_TEXT);
  }
  try {
    localStorage.setItem(CARD_KEPT, JSON.stringify({ frag: state.frag, t: Date.now() }));
  } catch {
    // storage refused (private mode, full): only a return in another tab loses the card
  }
  const q = new URLSearchParams({
    return_to: `${location.origin}/c`, app_pk: app.pk, network: state.link.network, salts: salts.join(','),
  });
  location.assign(`${oauthStartPath(linkPlatform())}?${q}`); // runs only inside the sign-in button's click handler
}

async function finishOAuth({ stash, params }) {
  $('signin-btn').disabled = true;
  openStage('signin');
  const xId = normAccount(params.get('x_id'));
  const expiry = Number(params.get('expiry'));
  if (!xId || !Number.isSafeInteger(expiry)) throw new Error('sign-in returned no X account');
  const kn = await cardKeyNetwork();
  const app = appKeyFromStash(stash, kn);
  try {
    const atts = envelopes().map((_, i) => ({ identity: params.get(`i${i}`), attestation: params.get(`a${i}`) }));
    await openAttested(xId, expiry, atts, app, kn);
  } finally {
    wipeUnlessKept(app);
  }
}

/**
 * Neither envelope opened with a correct key: another account's card, or (v=2) a link edited after it was made. `name`
 * is the account (nameFor). The likeliest fix, signing in with the other account, comes first (H1 fix 19).
 */
function cannotOpenText(name) {
  return state.link.version === 2
    ? `${name} can't open this card. It was sent to another account, or the link was changed.`
    : `${name} can't open this card. Sign in with the account it was sent to.`;
}

// The account named on the page: its @handle once this page has read a session for it (showSession), else its number.
/** "@bob" when this browser's session is X account `xId` and has a handle, else "X account #N". */
function nameFor(xId) {
  const s = state.session;
  return s && s.x_id === xId && s.handle ? `@${s.handle}` : noBreakName(accountText(xId));
}

function openedAsText(name) {
  return state.role === 'recipient'
    ? `Opened as ${name}. Choose where it goes.`
    : `Opened as ${name}, the sender. Claiming it takes the money back.`;
}

/**
 * The wrong-account line, and "Sign out and use another account" as the screen's one button (design Z2 G5): signing in
 * again would pick the same X account, so the way on is to end this browser's sign-in first, whether or not the page has
 * read that session yet (a sign-in that just failed set one).
 */
function showWrongAccount(xId) {
  showClaimError(cannotOpenText(nameFor(xId)));
  state.wrongXId = xId;
  $('claim-error').classList.add('as-sub'); // the screen's sub-line, under "Wrong X account"
  show('wrong-v2', state.link.version === 2);
  show('wrong-signout', true);
  paintTitle();
}

// ---- buttons ----

$('signin-btn').addEventListener('click', () => {
  show('claim-error', false);
  if (config.mode === 'mock') {
    show('mock-signin', true);
    $('mock-id').focus();
  } else {
    startOAuth().catch(showClaimError);
  }
});

$('mock-go').addEventListener('click', () => {
  show('claim-error', false);
  const num = normXId($('mock-id').value);
  if (!num) return showClaimError('Enter a numeric X id.');
  const xId = linkPlatform() === 'd' ? `d${num}` : num;
  $('mock-go').disabled = true;
  mockClaim(xId)
    .catch(showClaimError)
    .finally(() => ($('mock-go').disabled = false));
});

/**
 * The account this browser is signed in as now (a full session's x_id), null when there is none (signed out here or on
 * any browser, expired, or only the send page's sender session), or undefined when the sign-in checker did not say.
 * Only its 200 answer says "signed out" ({signed_in: false}); an error status never does: a 429 is the attestor's
 * per-IP minute (a room behind one NAT), a 403 an origin refusal. Those keep the key, like no answer at all.
 */
async function sessionNow() {
  try {
    const s = await postJSON('/api/attestor/session', {});
    return s.signed_in && !s.sender_only ? normAccount(s.x_id) : null;
  } catch {
    return undefined;
  }
}

/**
 * The kept key's sign-in has ended (`now` is the session's account now, or null): wipe the key, never send it, and say
 * why. Signing out on any browser ends the sign-in everywhere (claim.html), so a kept key must end with it.
 */
function retrySessionEnded(now) {
  dropRetry();
  if (now) {
    readSession().then((s) => showSession(s, { offerOpen: true }));
    setText('claim-error', 'This browser is now signed in as another account, so nothing was sent. Open the card again.');
  } else {
    signedOut();
    setText('claim-error', 'Your sign-in has ended. Sign in with X again.');
  }
  if (!isOpened()) show('claim-error', true);
}

$('retry-key').addEventListener('click', async () => {
  const r = state.retry;
  if (!r) return;
  const busy = ['signin-btn', 'mock-go', 'session-open', 'signout-btn', 'retry-key'];
  for (const id of busy) $(id).disabled = true;
  // The page reads the session only at load: ask again now, so a sign-out (or another sign-in) elsewhere since the
  // key was kept stops it here, before the request that would open the card is sent.
  const now = await sessionNow();
  for (const id of busy) $(id).disabled = false;
  if (state.retry !== r) return; // dropped meanwhile (a new sign-in, a sign-out, the attestation ran out)
  if (now === undefined) {
    setText('claim-error', "Couldn't check your sign-in, so nothing was sent. Tap Try again.");
    return show('claim-error', true);
  }
  if (now !== r.xId) return retrySessionEnded(now);
  clearTimeout(r.timer);
  state.retry = null; // the run owns the key now; it is kept again only if this try ends the same way
  showRetry(false);
  show('claim-error', false);
  for (const id of busy) $(id).disabled = true;
  r.run()
    .catch(showClaimError)
    .finally(() => {
      wipeUnlessKept(r.app);
      for (const id of busy) $(id).disabled = false;
    });
});

// A second net for a tab left open: when it is looked at again, a kept key whose sign-in has ended goes at once.
async function recheckKeptSignIn() {
  const r = state.retry;
  if (!r || document.visibilityState !== 'visible') return;
  const now = await sessionNow();
  if (state.retry === r && now !== undefined && now !== r.xId) retrySessionEnded(now);
}
document.addEventListener('visibilitychange', recheckKeptSignIn);
addEventListener('focus', recheckKeptSignIn);

/**
 * Where Pass it on's button sits: with the other buttons, or (`underTick`, once the new card is shown) right under
 * "I have saved this link", the tick that enables it as "Move the money into the new card" (H1 fix 24).
 */
function placePassButton(underTick) {
  const b = $('pass-start');
  if (underTick) $('new-saved-row').after(b);
  else if (b.parentElement.id !== 'here-actions') $('send-form').after(b);
}

$('send-start').addEventListener('click', () => {
  // One money-moving form at a time (H1 fix 24): a new card shown for Pass it on, with nothing moving into it, goes
  // (it stays kept in this browser, and Pass it on shows it again); one money may be moving into stays.
  if (here.newCard && !$('new-card').hidden && !here.moveStarted && !here.sent.length && !here.busy) {
    passOnStartOver();
    show('here-balance', false);
  }
  show('send-form', true);
  $('send-to').focus();
});

$('send-go').addEventListener('click', () => {
  const to = $('send-to').value.trim();
  if (!to) {
    setText('here-error', `Paste your Zcash address first. It starts with ${UA_PREFIX[state.net] || 'u1'}.`);
    return show('here-error', true);
  }
  claimHere('send', to);
});

$('pass-start').addEventListener('click', () => {
  show('send-form', false); // one money-moving form at a time (H1 fix 24)
  claimHere('pass');
});
$('keep-start').addEventListener('click', () => claimHere('keep'));

/** The new card's link is saved (copied, shared, or ticked by hand): the money may now move into it. */
function newCardSaved(on = true) {
  $('new-saved').checked = on;
  if (here.newCard) keepPassOn(here.newCard);
  if (!here.busy && !here.done) passOnGate();
}
$('new-saved').addEventListener('change', () => newCardSaved($('new-saved').checked));

$('copy-new').addEventListener('click', async (ev) => {
  const link = $('new-card').dataset.link;
  if (link && (await copyText(link, 'clip-fallback'))) {
    flash(ev.target, 'Copied: send it privately');
    newCardSaved();
  }
});

$('share-new').addEventListener('click', async () => {
  try {
    await navigator.share({ title: 'ZEC gift card', text: bearerShareText({ network: state.net, host: location.host }), url: $('new-card').dataset.link });
    newCardSaved();
  } catch {
    // cancelled, or the share sheet is unavailable: the Copy link button still works
  }
});

// A backup on desktop only (a phone can close a tab without asking): leaving while money moves into a passed-on card,
// before it is confirmed, asks first. The new card's link is saved and kept in this browser either way.
addEventListener('beforeunload', (e) => {
  if (!here.passing) return;
  e.preventDefault();
  e.returnValue = '';
});

$('copy-gift').addEventListener('click', async (ev) => {
  // No Zodl build opens a testnet card, so only a main-network card is told to paste it there (H1-F3).
  if (state.gift && (await copyText(state.gift, 'clip-fallback'))) flash(ev.target, state.net === 'm' ? 'Copied: now paste it in Zodl' : 'Copied');
});

// The new card's link for this site (testnet: no Zodl build opens it, so this is the one to send).
$('copy-new-here').addEventListener('click', async (ev) => {
  const link = $('new-card').dataset.link;
  if (link && (await copyText(claimHereLink(location.origin, link), 'clip-fallback'))) {
    flash(ev.target, 'Copied');
    newCardSaved();
  }
});

// ---- "Keep it with my X account" (BACKLOG D4; services/attestor src/keeps.js) ----
// The card is swept into a fresh card sealed ONLY to the account that opened it (no reclaim envelope, so the sender's
// copy can no longer take it back), and that card's sealed fields (v=2, n, h, r; never its key) go to the site, which
// keeps them for that X account. "Your kept cards" (/k) lists them on any device after an X sign-in. This browser keeps
// a copy too (a backup, never the store), and the keep link can be copied.


/** JSON from `localStorage` or `sessionStorage` (by name: a browser that blocks storage can throw on the name itself), or null. */
function readJsonStore(name, key) {
  try {
    return JSON.parse(globalThis[name].getItem(key) || 'null');
  } catch {
    return null;
  }
}

/** The card the kept-cards page asked to open in this tab, if it is this one and the tap was under 2 minutes ago. */
function takeOpenKept() {
  const m = readJsonStore('sessionStorage', OPEN_KEPT);
  try {
    sessionStorage.removeItem(OPEN_KEPT);
  } catch {
    // storage blocked: nothing was set either
  }
  const age = Date.now() - m?.t;
  if (m?.f === state.frag) state.listedEmpty = m.empty === true;
  return !!m && m.f === state.frag && age >= 0 && age < 120_000;
}

/**
 * The kept card made for this card, saved under the old card's address so a retry or a reload reuses it. `stored` is
 * set only once the site's answer to the write was checked (makeKeptCard).
 */
function rememberKept(kept) {
  try {
    localStorage.setItem(KEEP_FOR(), JSON.stringify(kept));
  } catch {
    // storage full or blocked: the site's copy is the store, and the keep link can still be copied
  }
}

/** Adds a kept card to this browser's backup list (/k), once money may be moving into it: never an empty, refused one. */
function listKept(kept, valueZats) {
  try {
    const list = (readJsonStore('localStorage', KEPT_LIST) ?? []).filter((e) => e?.f !== kept.frag);
    const z = valueZats != null && /^\d+$/.test(String(valueZats)) ? String(valueZats) : undefined;
    list.push({ x: kept.xId, f: kept.frag, t: Date.now(), z });
    localStorage.setItem(KEPT_LIST, JSON.stringify(list.slice(-200)));
  } catch {
    // as above
  }
}

/**
 * On opening a card this browser already kept (as the same account, and the site's answer to that write was checked):
 * show that kept card again. One the site never confirmed is not shown; the next Keep tap reuses it and asks the site.
 */
function restoreKept() {
  const k = readJsonStore('localStorage', KEEP_FOR());
  if (!k || k.stored !== true || k.xId !== state.xId || typeof k.frag !== 'string' || typeof k.address !== 'string') return;
  try {
    if (!isKeptCard(parseSealedLink(`#${k.frag}`))) return;
  } catch {
    return;
  }
  here.keepCard = k;
  showKept(k);
}

function showKept(k) {
  here.keptHandle = '';
  readSession().then((s) => {
    here.keptHandle = s?.x_id === k.xId ? s.handle || '' : '';
    setText('kept-line', noBreakName(keptText({ xId: k.xId, handle: here.keptHandle })));
    paintTitle(); // a text change alone does not wake the page's observer
  });
  setText('kept-line', noBreakName(keptText({ xId: k.xId })));
  $('kept').dataset.link = `${location.origin}/c#${k.frag}`;
  show('kept', true);
}

/**
 * Makes (or finds again) the kept card for this card, saves it here and on the site, and returns
 * { frag, address, xId, stored: true }. A card found again is sent to the site again unless this browser already holds
 * the site's checked answer for it (`stored`): a copy here alone is never taken as kept.
 */
async function makeKeptCard() {
  const xId = state.xId;
  const fail = (code) => Object.assign(new Error(keepErrorText(code)), { keep: true });
  // The site files it under the session's account: that must be the account that opened this card (and is sealed to).
  // Asked here rather than through readSession, which answers null for any failure: a limit or a site that did not
  // answer is said as such, not as a sign-in that ended.
  let s;
  try {
    s = await postJSON('/api/attestor/session', {});
  } catch (e) {
    throw fail(siteFailCode(e)); // a code the page has words for, any other answer, or none
  }
  if (!s?.signed_in || !normAccount(s.x_id)) throw fail('no_session');
  if (s.sender_only) throw fail('sender_only_session');
  if (normAccount(s.x_id) !== xId) throw fail('other_account');
  // This page's own draft first (it holds even where this browser's storage is blocked or full), then the copy saved in
  // this browser (a reload, or another tab).
  const usable = (k) => k?.xId === xId && typeof k.frag === 'string' && typeof k.address === 'string';
  let kept = [here.keepDraft, readJsonStore('localStorage', KEEP_FOR())].find(usable);
  if (!kept) {
    const card = await here.engine.call('passOnCard', {});
    if (!/^[0-9a-f]{64}$/.test(card?.secretHex || '') || !Number.isSafeInteger(card.height)) throw new Error('the claim engine made no new card');
    // The money goes to the address of the key that is sealed, checked here rather than taken from the engine's word.
    const check = await (await cardModule()).makeCard(card.secretHex, state.net, card.height, null);
    if (check.address !== card.address) throw new Error('the new card does not match its key');
    const kn = await cardKeyNetwork();
    const fields = { network: state.net, height: card.height, ...(platformOf(xId) === 'd' ? { platform: 'd' } : {}) };
    const secret = Uint8Array.from(card.secretHex.match(/../g), (h) => parseInt(h, 16));
    let env;
    try {
      env = sealCard(secret, xId, state.net, kn.mpk, { meta: linkMeta(fields), ...(kn.hashToG1 ? { hashToG1: kn.hashToG1 } : {}) });
    } finally {
      secret.fill(0);
    }
    const frag = new URL(buildSealedLink({ origin: location.origin, ...fields, recipient: env.bytes })).hash.slice(1);
    kept = { frag, address: card.address, xId, stored: false };
    here.keepDraft = kept; // before the site's write: a retry reuses this card, never a second one
    rememberKept(kept); // and a reload too, where this browser's storage works
  }
  if (kept.stored === true) return (here.keepDraft = kept);
  let j;
  try {
    j = await postJSON('/api/attestor/keeps', { link: kept.frag });
  } catch (e) {
    throw fail(siteFailCode(e)); // a code the page has words for, any other answer, or none
  }
  if (normAccount(j.x_id) !== xId || j.id !== (await keepId(kept.frag))) throw fail('mismatch');
  kept = { frag: kept.frag, address: kept.address, xId, stored: true };
  here.keepDraft = kept;
  rememberKept(kept);
  return kept;
}

$('copy-keep').addEventListener('click', async (ev) => {
  const link = $('kept').dataset.link;
  if (link && (await copyText(link, 'clip-fallback'))) flash(ev.target, 'Copied: it opens only for your X account');
});

// ---- presentation (design Z2): the heading, the opened ticket's big amount, X's viewer strip. No behaviour here. ----

/**
 * The opened card's frame: unit, X's viewer strip moved under the sub-line of the opened screen, and the session line
 * ("Signed in as … · Not you? Sign out") moved above the opened screen's Details, so Sign out stays on the page once
 * the sealed screen is gone.
 */
function openedFrame(net) {
  for (const el of document.querySelectorAll('.unit-name')) el.textContent = unitOf(net);
  // X's viewer strip is part of the ticket (one block, never a second one above it: design Z2 recheck).
  $('opened-ticket').append($('inapp'));
  $('opened-fold').before($('session'));
}

/** The big amount in the opened ticket. */
function setDisplay(text) {
  setText('opened-display', text);
}

/** "Kept with @bob", or "Kept with your X account" (keptTitleText). */
function keptTitle() {
  return keptTitleText({ handle: here.keptHandle });
}

/**
 * "‹ Back" in the step row: shown while the send form is open, or while Pass it on's new card is on screen with nothing
 * moving into it, so those screens carry only their own task. It closes the form, or sets the new card aside the way
 * opening the send form always has (passOnStartOver: the card stays kept in this browser and comes back on Pass it on).
 */
function backOffered() {
  if (here.busy || here.done || $('here').hidden) return null;
  if (!$('send-form').hidden) return 'send';
  if (here.newCard && !$('new-card').hidden && !here.moveStarted && !here.sent.length) return 'pass';
  return null;
}
function paintBack() {
  $('here-back').classList.toggle('on', !!backOffered());
}

/**
 * The balance line (what moves, the fee, an Orchard part that stays) sits in the ticket on screen: the new card's while
 * Pass it on shows it (its own screen, without the old card's ticket), else the opened card's under its progress list.
 */
function placeBalance() {
  const inNew = !$('new-card').hidden;
  if (inNew && $('here-balance').parentElement.id !== 'new-card') $('new-holds').after($('here-balance'));
  if (!inNew && $('here-balance').parentElement.id !== 'opened-ticket') $('here-progress').after($('here-balance'));
  // Passed on: the confirmations row closes the new card's ticket (one ticket, not a second one holding a line).
  const waitInNew = inNew && !$('tx').hidden;
  if (waitInNew && $('tx-wait').parentElement.id !== 'new-card') $('new-card').append($('tx-wait'));
  if (!waitInNew && $('tx-wait').parentElement.id !== 'tx-ticket') $('tx-ticket').append($('tx-wait'));
}
$('here-back').addEventListener('click', () => {
  const what = backOffered();
  if (what === 'send') show('send-form', false);
  if (what === 'pass') {
    passOnStartOver();
    show('here-balance', false);
    show('steps', false);
  }
  if (what) show('here-error', false);
  paintBack();
  scrollTo(0, 0);
});

/** The page's heading for what is on screen now; called whenever the page changes (MutationObserver below). */
function paintTitle() {
  const vis = (id) => !$(id).hidden;
  const unit = unitOf(state.net ?? state.link?.network);
  let t;
  if (vis('bad-link')) t = badLinkTitle ?? "This link can't be opened";
  else if (vis('tx')) {
    const kind = $('tx').dataset.kind || here.kind;
    t = kind === 'pass' ? 'Passed on' : kind === 'keep' ? keptTitle() : 'Sent';
  } else if (vis('kept')) t = keptTitle();
  else if (vis('new-card')) t = 'Pass it on';
  else if (vis('opened')) {
    const st = $('opened-amount').dataset.state;
    const z = $('opened-amount').dataset.gets || $('opened-amount').dataset.zats;
    if (st === 'unfunded') t = 'Nothing on this card yet';
    else if (st === 'claimed') t = 'Already claimed';
    else if (st === 'behind' || st === 'checking' || st === 'failed' || !z || z === '0') t = 'Your card is open';
    else t = `${zatsToZec(BigInt(z))} ${unit} is yours`;
  } else if (state.wrongXId && vis('claim-error') && $('claim-error').classList.contains('as-sub')) t = 'Wrong X account';
  else if (vis('card')) t = isMine() ? 'You sent this card' : state.checkedHandle ? `@${state.checkedHandle} sent you ZEC` : 'Someone sent you ZEC';
  else return;
  t = platformWords(t, linkPlatform());
  if ($('title').textContent !== t) $('title').textContent = t;
}
/**
 * Where the screen's amber button sits (design Z2 recheck 2: always under the ticket, never inside it): on an empty
 * card, Check again leaves the ticket's row; once Pass it on has moved the money, the new card's Copy link is the
 * screen's primary (handing the new link over is what is left to do).
 */
function placePrimary() {
  const empty = $('opened-amount').dataset.state === 'unfunded';
  const recheck = $('amount-recheck');
  if (empty && recheck.parentElement.id === 'recheck-row') $('opened-ticket').after(recheck);
  if (!empty && recheck.parentElement.id !== 'recheck-row') $('recheck-row').append(recheck);
  const moved = !$('new-card').hidden && !$('tx').hidden;
  const testnet = (state.net ?? state.link?.network) !== 'm';
  const copy = testnet ? $('copy-new-here') : $('copy-new');
  const home = testnet ? $('new-here-row') : $('new-link-row');
  if (moved && copy.parentElement === home) {
    $('new-card').after(copy);
    copy.className = 'primary new-copy';
  }
  if (!moved && copy.parentElement !== home) {
    home.append(copy);
    copy.className = 'pill';
  }
}
new MutationObserver(() => { paintTitle(); paintBack(); placeBalance(); placePrimary(); }).observe(document.querySelector('main'), {
  subtree: true, attributes: true, attributeFilter: ['hidden', 'data-state', 'data-zats', 'data-gets', 'class'],
});
paintTitle();
