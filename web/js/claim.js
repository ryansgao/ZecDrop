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
  appKeypair, ckdAppKey, ckdAppKeyFromScalar, ckdCheckKey, ckdUnmask, envelopeIdentity, envelopeSalt, identityPoint,
  openEnvelope, openWithAppKey, parseSealedLink,
} from '/lib/seal.browser.js';
import {
  $, checkedSender, copyText, flash, getJSON, keyNetwork, loadCardModule, loadConfig, postJSON, readSession, setText, show,
} from './common.js';
import { createEngine, LIGHTWALLETD_PATH } from './engine.js';
import {
  amountBeforeOpenText, amountOnChainText, amountUncheckedText, bearerLinkFromFragment, bearerShareText, claimHereLink, errorLine, fromCheckedText, fromClaimText, inXViewer, isIOS, normXId,
  oauthErrorText, oauthReturn, parseFragment, progressLine, progressStep, relayerErrorText, safariLink, senderCheckedNote, toHex, zatsToZec,
} from './util.js';
import { KEY_STILL_WAITING, keyWaitKind, keyWaitText } from './util.js'; // own line: keeps merges with other branches small

const NETWORK_NAME = { m: 'Mainnet', t: 'Testnet', r: 'Regtest' };
const STASH = 'zcard-claim-pending';
// The sealed card fragment alone, in localStorage, so a sign-in that comes back in another tab (sessionStorage is per
// tab) can still show the card. Not a secret: the card is sealed to an X account. The one-time app key never goes here.
const CARD_KEPT = 'zcard-claim-card';
const CARD_KEPT_MS = 15 * 60 * 1000;
const SIGNIN_DOWN = 'X sign-in is unavailable right now: the sign-in service did not answer. The card is safe on this page; ' +
  'try again in a minute.';
const config = await loadConfig();
const state = { link: null, frag: null, gift: null, net: null };
let attestorUp = null; // the sign-in service's last health check (checkAttestor): true, false, or not known yet

show('dev-banner', config.mode === 'mock');

// X's in-app viewer (by user agent, never by a feature probe). Every escape is a tap; nothing redirects by itself.
const ua = navigator.userAgent;
if (inXViewer(ua)) {
  show('inapp', true);
  show('signin-inapp', true);
  if (isIOS(ua) && safariLink(location.href)) {
    $('open-safari').href = safariLink(location.href);
    show('open-safari', true);
  }
}
$('copy-page').addEventListener('click', async () => {
  if (await copyText(location.href, 'clip-fallback')) show('copy-page-note', true);
});

// Returning from real X sign-in: the attestor put #x_id=&expiry=&i0=&a0=[&i1=&a1=] (or #error=<code>) where the card
// was; the card fragment and the one-time app key were stashed in sessionStorage before leaving. Either way the
// sign-in fragment is replaced at once: by the stashed card fragment, or (no stash in this tab) by nothing, so
// attestations never linger in the address bar or history.
let oauthDone = null;
let oauthError = null;
let restored = false; // a sign-in that came back in another tab: the card is shown again from CARD_KEPT
const returned = oauthReturn(location.hash);
if (returned) {
  const pending = sessionStorage.getItem(STASH);
  sessionStorage.removeItem(STASH);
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
  } else if (!stash) {
    setText('bad-link', 'You came back from X sign-in, but the card is not in this tab (it was opened in another tab, ' +
      'or the browser cleared it). Open the card link again and sign in from there.');
    show('bad-link', true);
    // A successful sign-in set the session even so: then the card link needs one tap, not another sign-in.
    if (returned.kind === 'success') {
      readSession().then((s) => {
        if (!s) return;
        const name = s.handle ? `@${s.handle}` : `X account #${s.x_id}`;
        setText('bad-link', `You are signed in with X now, but the card is not in this tab. Open the card link again and tap "Open the card as ${name}".`);
      });
    }
  } else if (returned.kind === 'error') {
    oauthError = oauthErrorText(returned.error);
  } else {
    oauthDone = { stash, params };
  }
}

const noCard = returned && !oauthDone && !oauthError && !restored; // a sign-in return with no card: explained above
const bearerGift = returned ? null : bearerLinkFromFragment(location.hash);
if (bearerGift) {
  openBearer(bearerGift).catch((e) => {
    setText('bad-link', `This card link is damaged or incomplete (${errorLine(e)}). Ask the sender for it again.`);
    show('bad-link', true);
  });
} else if (!noCard) {
  try {
    state.frag = location.hash.replace(/^#/, '');
    state.link = parseSealedLink(location.hash);
  } catch (e) {
    setText('bad-link', `This card link is damaged or incomplete (${errorLine(e)}). Ask the sender to post it again.`);
    show('bad-link', true);
  }
}

if (state.link) {
  const l = state.link;
  // Nothing from the link is shown as fact (FORMAT-v2 §2). v=2 binds from= and a= into the envelope, so an edited link
  // refuses to open; either way the amount shown after opening is the card's balance on the chain.
  setText('from', fromClaimText(l.from));
  setText('amount-note', amountBeforeOpenText(l.amount));
  setText('network', NETWORK_NAME[l.network]);
  show('card', true);
  // The one exception (BACKLOG A2): a sender proof that verifies against the gate's attestor key upgrades the From row
  // to "@handle — checked with X", before anyone signs in. Missing, forged or edited: the row stays "the link says".
  checkedSender(l, config).then((who) => {
    if (!who) return;
    setText('from', fromCheckedText(who));
    $('from').classList.add('ok');
    $('from').dataset.checked = '1';
    setText('fields-note', senderCheckedNote(who));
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
    readSession().then((s) => showSession(s, { offerOpen: true }));
  }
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
  if (state.link.network !== 'm' && config.lightwalletd !== false) here.engine ??= createEngine();
}

function showClaimError(e) {
  progress('');
  openStagesEnd(false);
  setText('claim-error', typeof e === 'string' ? e : `Could not open the card: ${errorLine(e)}`);
  show('claim-error', true);
  show('retry-key', !!state.retry);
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
    return await postJSON('/api/near/claim', body);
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
// state.retry while a key is kept: { app, wait, run, timer }. Kept on `state`, as showClaimError can run before this point.

/** Wipe the kept app key, if any, and hide "Try again". */
function dropRetry() {
  if (!state.retry) return;
  clearTimeout(state.retry.timer);
  state.retry.app.wipe();
  state.retry = null;
  show('retry-key', false);
}

/**
 * For an error from openOne: if its key may still arrive and the attestation (expiry, seconds) has time left, keep the
 * app key for "Try again" (`run` resumes the claim with it) and return the error to show; otherwise return `e`.
 */
function keepForRetry(e, app, expiry, run) {
  const left = expiry * 1000 - Date.now() - RETRY_MARGIN_MS;
  if (!e?.wait || left <= 0) return e;
  dropRetry();
  state.retry = { app, wait: e.wait, run, timer: setTimeout(retryExpired, left) };
  return new Error(keyWaitText(e.wait, true));
}

/** The kept attestation ran out before "Try again": say to sign in again instead. */
function retryExpired() {
  const { wait } = state.retry;
  dropRetry();
  if (!isOpened() && !$('claim-error').hidden) setText('claim-error', `Could not open the card: ${keyWaitText(wait, false)}`);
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
  setText('opened-as', role === 'recipient'
    ? `Opened as X account #${xId}.`
    : `Opened as X account #${xId}, the sender: this is your reclaim copy. Redeeming it takes the money back.`);
  setText('card-address', card.address);
  progress('');
  openStagesEnd(true);
  show('signin', false);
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
  setText('opened-as', card.amount
    ? `Someone sent you a ZEC card by link. The link says ${card.amount} ZEC.`
    : 'Someone sent you a ZEC card by link.');
  setText('card-address', card.address);
  show('bearer-note', true);
  show('opened', true);
  $('opened').dataset.ready = '1';
  setupHere();
  checkAmount(card.amount, 'bearer', 'opened-amount');
}

// ---- claim right here: packages/engine in a Web Worker ----

const CONFIRMATIONS_WANTED = 10; // the engine's default: notes need 10 confirmations before they can be spent again
const here = { engine: null, busy: false, done: false, newCard: null, moveStarted: false, scan: null, scanAt: 0, amountRow: null, passing: false };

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
  here.engine ??= createEngine();
  here.progress = onProgress;
  const sum = await here.engine.call('scan', { link: state.gift, endpoint: location.origin + LIGHTWALLETD_PATH }, (p) => here.progress?.(p));
  here.scanAt = Date.now();
  showAmount(sum);
  return sum;
}

/** The Amount row from a scan: the chain's balance, with a warning when it is less than the link stated. */
function showAmount(sum) {
  const { row, stated } = here.amountRow ?? {};
  if (!row) return;
  const { text, warn } = amountOnChainText({ stated, balanceZats: sum.balanceZats, spendableZats: sum.spendableZats });
  setText(row, text);
  $(row).dataset.zats = String(sum.balanceZats);
  setText('amount-warn', warn);
  show('amount-warn', !!warn);
}

/**
 * The amount, from the chain (FORMAT-v2 §2): right after a card opens, scan it and put its balance in the Amount row.
 * Where this page cannot read the chain, say what the amount rests on instead. `row` is the element that shows it.
 */
async function checkAmount(stated, version, row = 'amount-note') {
  if (!canReadChain()) {
    setText(row, amountUncheckedText({ stated, version }));
    show(row, true);
    return;
  }
  here.amountRow = { row, stated };
  const says = stated ? `the link says ${stated} ZEC; ` : '';
  setText(row, `${says}checking the Zcash network…`);
  show(row, true);
  try {
    await scanOnce((p) => {
      const line = progressLine(p);
      if (line && !here.busy) setText(row, `${says}${line}`);
    });
  } catch (e) {
    setText(row, `${says}could not read the Zcash network just now (${engineMessage(e)})`);
  }
}

const UA_PREFIX = { m: 'u1', t: 'utest1', r: 'uregtest1' };

function setupHere() {
  show('here', true);
  // Address hints follow the card's network (a testnet card needs a testnet address).
  const ua = UA_PREFIX[state.net] || 'u1';
  for (const el of document.querySelectorAll('.ua-prefix')) el.textContent = ua;
  for (const el of document.querySelectorAll('.testnet-only')) el.hidden = state.net === 'm';
  $('send-to').placeholder = `${ua}…`;
  let off = null;
  if (state.net === 'm') off = 'Claiming in the browser is testnet-only for now. Use Zodl above.';
  else if (config.lightwalletd === false) off = 'This site has no Zcash network connection set up, so claiming here is off. Use Zodl above.';
  if (off) {
    setText('here-off', off);
    show('here-off', true);
    show('here-actions', false);
  }
  restorePassOn();
}

function step(name, st) {
  const li = $(`step-${name}`);
  if (li) li.dataset.state = st;
}

function hereButtons(on) {
  for (const id of ['send-start', 'pass-start', 'send-go']) $(id).disabled = !on;
}

/** Engine errors arrive as "<kind>: <message>"; the page shows the message. */
function engineMessage(e) {
  const m = errorLine(e);
  return m.replace(/^(link|server|chain|scan|recipient|funds|build): /, '');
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
  const clickedAt = Date.now();
  // A move into the new card was started before this tap (here, or in an earlier visit): money may already be there.
  const movedBefore = here.moveStarted;
  here.busy = true;
  hereButtons(false);
  show('here-error', false);
  show('steps', true);
  for (const n of ['scan', 'prove', 'send', 'confirm']) step(n, '');
  here.engine ??= createEngine();
  const endpoint = location.origin + LIGHTWALLETD_PATH;
  let reachedScan = false;
  try {
    // A bad address is refused before anything touches the network.
    if (kind === 'send') await here.engine.call('checkAddress', { network: state.net, address: to });
    step('scan', 'active');
    reachedScan = true;
    // A scan that finishes after the click: the amount check's scan if it is still running, else a new one.
    here.progress = onEngineProgress;
    const sum = await scanOnce(onEngineProgress, clickedAt);
    step('scan', 'done');
    if (sum.unsupportedOrchardZats > 0) {
      setText('here-balance', `This card also holds ${zatsToZec(BigInt(sum.unsupportedOrchardZats))} ZEC in the old Orchard pool, which this page cannot move. Use Zodl for that part.`);
    }
    if (sum.spendableZats === 0) {
      // Checking again from this page is free; a sealed card reopened by reload costs a sign-in and one of its few
      // opens an hour (relayer per-identity limit), so say to stay.
      const reopen = state.link ? ' Reloading or reopening the link means signing in again, and a card can be opened only a few times an hour.' : '';
      throw new Error(sum.balanceZats > 0
        ? `The money on this card is not confirmed yet. Keep this page open and press the button again in about ${sum.blocksToWait} blocks (${Math.ceil(sum.blocksToWait * 25 / 60)} min).${reopen}`
        : `This card is empty: it was already claimed, or it has not been funded yet. If it is still being funded, keep this page open and press the button again in a few minutes.${reopen}`);
    }
    const holds = `The card holds ${zatsToZec(BigInt(sum.spendableZats))} ZEC.`;
    const moving = `${zatsToZec(BigInt(sum.sweepZats))} ZEC`;
    const fee = `${zatsToZec(BigInt(sum.feeZats))} ZEC network fee`;
    setText('here-balance', `${holds} Moving ${moving} after the ${fee}.`);
    show('here-balance', true);
    if (kind === 'pass') {
      // Two taps. The first makes the new card and shows its link; the money moves into it only once the link is saved
      // (Copy, Share or the tick), so it never sits in a card nobody has a copy of. The card is also kept in this
      // browser, so a retry, a reload or a closed tab finds the same card: if a broadcast got through, it is there.
      here.newCard ??= await here.engine.call('passOnCard', {});
      keepPassOn(here.newCard);
      showNewCard(here.newCard);
      if (!$('new-saved').checked) {
        hereButtons(true);
        passOnGate();
        setText('here-balance', `${holds} Will move ${moving} (after the ${fee}) once the new card's link is saved.`);
        return;
      }
      to = here.newCard.address;
      // Recorded before the broadcast, so a closed tab or a later failure knows the money may be in the new card.
      here.moveStarted = true;
      keepPassOn(here.newCard);
      here.passing = true;
    }
    step('prove', 'active');
    const sweep = await here.engine.call('sweep', { to, endpoint }, onEngineProgress);
    step('send', 'done');
    here.done = true;
    $('txid').textContent = sweep.txid;
    setText('tx-line', kind === 'pass'
      ? `Moved ${zatsToZec(BigInt(sweep.valueZats))} ZEC into the new card. The old link is now empty.`
      : `Sent ${zatsToZec(BigInt(sweep.valueZats))} ZEC to your address. This card is now empty.`);
    show('tx', true);
    $('tx').dataset.txid = sweep.txid;
    $('tx').dataset.wasmMb = String(sweep.wasmMemoryMb ?? '');
    show('here-actions', false);
    show('send-form', false);
    show('new-saved-row', false);
    if (kind === 'send') {
      // The money went to the user's address: a new card made earlier stays empty, so it is no longer shown or kept.
      forgetPassOn();
      here.newCard = null;
      here.moveStarted = false;
      show('new-card', false);
      show('new-card-restored', false);
    }
    watchConfirmations(sweep.txid, endpoint, kind).catch(() => {});
  } catch (e) {
    // A retry scans again (the failure may come from chain state that has moved on), unless it failed before the scan
    // step (e.g. a bad address), where clearing would start a second scan beside the one still running.
    if (reachedScan) here.scan = null;
    here.passing = false;
    for (const n of ['scan', 'prove', 'send']) if ($(`step-${n}`).dataset.state === 'active') step(n, 'failed');
    const raced = /already spent|-25\b/.test(String(e && e.message));
    // Only a move into the new card that was started (now or before) can have put money there.
    const mayBeInNewCard = here.newCard && here.moveStarted;
    setText('here-error', raced && movedBefore && mayBeInNewCard
      ? 'The money on this card was already spent: by the earlier move into the new card above, or by someone else. ' +
        'Keep the new card link: if that move went through, the money is there.'
      : (raced
        ? 'Someone else claimed this card a moment before you, so nothing moved from your side.'
        : engineMessage(e)) + (!raced && mayBeInNewCard
        ? ' Keep the new card link above: if the money did move, it is there.'
        : ''));
    show('here-error', true);
    show('here-progress', false);
    hereButtons(true);
    if (here.newCard) passOnGate();
  } finally {
    here.busy = false;
  }
}

/** Pass it on, once the new card is on screen: the button moves the money, and only after its link is saved. */
function passOnGate() {
  $('pass-start').textContent = 'Move the money into the new card';
  show('new-saved-row', true);
  $('pass-start').disabled = !$('new-saved').checked;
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

/** On opening a card this browser already started to pass on: show that new card again, with what is known. */
function restorePassOn() {
  let kept = null;
  try {
    kept = JSON.parse(localStorage.getItem(PASS_ON_KEY()) || 'null');
  } catch {
    kept = null;
  }
  if (!kept || typeof kept.link !== 'string' || !kept.link.startsWith('https://gift.zodl.com/#') || typeof kept.address !== 'string' || !kept.address) return;
  here.newCard = { link: kept.link, address: kept.address, amount: kept.amount };
  $('new-saved').checked = kept.saved === true;
  here.moveStarted = kept.moveStarted === true;
  showNewCard(here.newCard);
  setText('new-card-restored', here.moveStarted
    ? 'This browser made this new card earlier, to pass the card on, and started moving the money into it. If that move went through, the money is in this new card.'
    : 'This browser made this new card earlier, to pass the card on, and did not start moving the money into it.');
  show('new-card-restored', true);
  passOnGate();
}

function showNewCard(card) {
  $('new-link').value = card.link;
  $('new-card').dataset.link = card.link;
  setText('new-amount', card.amount ?? '?');
  setText('new-here-link', claimHereLink(location.origin, card.link));
  show('share-new', typeof navigator.share === 'function');
  show('new-card', true);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function watchConfirmations(txid, endpoint, kind) {
  step('confirm', 'active');
  setText('confirmations', 'Waiting for the first block (about 25 seconds)…');
  for (;;) {
    let st = null;
    try {
      st = await here.engine.call('status', { endpoint, txid });
    } catch {
      // a failed poll is retried
    }
    if (st && st.confirmations > 0) {
      const n = st.confirmations;
      $('confirmations').dataset.n = String(n);
      if (n >= CONFIRMATIONS_WANTED) {
        step('confirm', 'done');
        here.passing = false;
        setText('confirmations', `${n} confirmations (mined in block ${st.height}). Done${kind === 'pass' ? ': the new card can be claimed now.' : '.'}`);
        here.engine.call('forget').catch(() => {});
        return;
      }
      setText('confirmations', `${n} of ${CONFIRMATIONS_WANTED} confirmations (mined in block ${st.height}).` +
        (kind === 'pass' ? ' The new card can be claimed once all are in.' : ''));
    }
    await sleep(config.confirmPollMs || 5000);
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
        throw keepForRetry(e, app, att.expiry, () => mockClaim(xId, { kn, app, i, att }));
      }
      if (secret) return unsealed(secret, xId, role);
    }
  } finally {
    wipeUnlessKept(app);
  }
  if ($('ostep-key').dataset.state === 'active') openStage('open');
  showClaimError(cannotOpenText(xId));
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
  if (s) {
    const name = s.handle ? `@${s.handle}` : `X account #${s.x_id}`;
    setText('session-name', s.handle ? `@${s.handle} (X account #${s.x_id})` : `X account #${s.x_id}`);
    setText('session-open', `Open the card as ${name}`);
  }
  const offer = !!s && offerOpen && !isOpened();
  show('session', !!s);
  show('session-open', offer);
  if (offer) show('signin', false);
}

function signedOut() {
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
        // The session ended in the meantime (signed out elsewhere, or expired): back to the X sign-in.
        progress('');
        openStagesHide();
        signedOut();
        setText('claim-error', 'Your sign-in on this browser has ended (signed out elsewhere, or 30 days passed). Sign in with X to open the card.');
        show('claim-error', true);
        for (const id of ['signin-btn', 'signout-btn']) $(id).disabled = false;
        return;
      }
      throw new Error(sessionErrorText(e));
    }
    const xId = normXId(r.x_id);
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

/** A failed /session/attest in plain words: never a raw code, never advice to sign in with X again. */
function sessionErrorText(e) {
  if (e.message === 'xid_rate_limited') return 'This X account was used to open cards many times in the last hour. Try again in an hour; the card stays sealed and safe.';
  if (e.message === 'rate_limited') return 'Too many tries from this network just now. Wait a minute, then try again.';
  if (e.status === undefined || e.status >= 500) return 'Could not reach the sign-in checker just now. Try again in a minute.';
  return 'Could not open the card with your sign-in on this browser. Try again, or sign out and sign in with X.';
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
      throw keepForRetry(e, app, expiry, () => openAttested(xId, expiry, atts, app, kn, fromSession, i));
    }
    if (secret) return unsealed(secret, xId, list[i].role);
  }
  // The key network did its part; this account's key just does not open this card. Fail the last step, not the key step.
  if ($('ostep-key').dataset.state === 'active') openStage('open');
  showClaimError(cannotOpenText(xId) + (fromSession ? ' If you have another X account, sign in with that one below.' : ''));
  if (fromSession) {
    // As sessionClaim's ending does; needed here too when this was reached through "Try again", where that does not run.
    show('session-open', false);
    show('signin', true);
  }
}

$('session-open').addEventListener('click', () => sessionClaim().catch(showClaimError));

$('signout-btn').addEventListener('click', async () => {
  $('signout-btn').disabled = true;
  // A key kept for "Try again" was asked for with this account's sign-in: signing out ends it too, even if the
  // session end below fails (the next person at this tab must not open the card with it).
  dropRetry();
  try {
    await postJSON('/api/attestor/session/end', {});
    signedOut();
    if (!isOpened()) show('claim-error', false);
  } catch {
    flash($('signout-btn'), 'Could not sign out just now. Try again');
  } finally {
    $('signout-btn').disabled = false;
  }
});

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
  sessionStorage.setItem(STASH, JSON.stringify({ frag: state.frag, ...app.stash() }));
  try {
    localStorage.setItem(CARD_KEPT, JSON.stringify({ frag: state.frag, t: Date.now() }));
  } catch {
    // storage refused (private mode, full): only a return in another tab loses the card
  }
  const q = new URLSearchParams({
    return_to: `${location.origin}/c`, app_pk: app.pk, network: state.link.network, salts: salts.join(','),
  });
  location.assign(`/api/attestor/oauth/start?${q}`); // runs only inside the sign-in button's click handler
}

async function finishOAuth({ stash, params }) {
  $('signin-btn').disabled = true;
  openStage('signin');
  const xId = normXId(params.get('x_id'));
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

/** Neither envelope opened with a correct key: another account's card, or (v=2) a link edited after it was made. */
function cannotOpenText(xId) {
  return state.link.version === 2
    ? `X account #${xId} can't open this card. Either it was sealed to a different account, or the link was changed ` +
      'after it was made (for example, its amount or sender was edited). Ask the sender for the original link.'
    : `X account #${xId} can't open this card: it was sealed to a different account.`;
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
  const xId = normXId($('mock-id').value);
  if (!xId) return showClaimError('Enter a numeric X id.');
  $('mock-go').disabled = true;
  mockClaim(xId)
    .catch(showClaimError)
    .finally(() => ($('mock-go').disabled = false));
});

$('retry-key').addEventListener('click', () => {
  const r = state.retry;
  if (!r) return;
  clearTimeout(r.timer);
  state.retry = null; // the run owns the key now; it is kept again only if this try ends the same way
  show('retry-key', false);
  show('claim-error', false);
  const busy = ['signin-btn', 'mock-go', 'session-open', 'signout-btn'];
  for (const id of busy) $(id).disabled = true;
  r.run()
    .catch(showClaimError)
    .finally(() => {
      wipeUnlessKept(r.app);
      for (const id of busy) $(id).disabled = false;
    });
});

$('send-start').addEventListener('click', () => {
  show('send-form', true);
  $('send-to').focus();
});

$('send-go').addEventListener('click', () => {
  const to = $('send-to').value.trim();
  if (!to) {
    setText('here-error', `Paste your Zcash address first (a unified address, starting ${UA_PREFIX[state.net] || 'u1'}).`);
    return show('here-error', true);
  }
  claimHere('send', to);
});

$('pass-start').addEventListener('click', () => claimHere('pass'));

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
    await navigator.share({ title: 'ZEC gift card', text: bearerShareText(), url: $('new-card').dataset.link });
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
  if (state.gift && (await copyText(state.gift, 'clip-fallback'))) flash(ev.target, 'Copied: now paste it in Zodl');
});
