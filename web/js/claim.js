// Claim page (/c). Parses the sealed link, signs the visitor in with X, gets d for their identity from the key service
// (sealed to a one-time X25519 app key), opens the envelope, and re-emits the card as Zodl's gift.zodl.com link.
// Design: docs/design.html sections 2, 2b and 4. Format: docs/FORMAT-v1.md sections 2-5.
import {
  appKeypair, envelopeIdentity, envelopeSalt, openEnvelope, openWithAppKey, parseSealedLink,
} from '/lib/seal.browser.js';
import { $, copyText, flash, getJSON, loadCardModule, loadConfig, postJSON, setText, show } from './common.js';
import {
  errorLine, fromClaimText, inXViewer, isIOS, normXId, oauthErrorText, oauthReturn, parseFragment, safariLink, toHex,
} from './util.js';

const NETWORK_NAME = { m: 'Mainnet', t: 'Testnet', r: 'Regtest' };
const STASH = 'zcard-claim-pending';
const config = await loadConfig();
const state = { link: null, frag: null, gift: null };

show('dev-banner', config.mode === 'mock');

// X's in-app viewer (by user agent, never by a feature probe). Every escape is a tap; nothing redirects by itself.
const ua = navigator.userAgent;
if (inXViewer(ua)) {
  show('inapp', true);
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
const returned = oauthReturn(location.hash);
if (returned) {
  const pending = sessionStorage.getItem(STASH);
  sessionStorage.removeItem(STASH);
  let stash = null;
  try {
    stash = pending ? JSON.parse(pending) : null;
    if (typeof stash?.frag !== 'string' || /(^|&)(x_id|error)=/.test(stash.frag)) stash = null;
  } catch {
    stash = null;
  }
  const params = returned.kind === 'success' ? parseFragment(location.hash) : null;
  history.replaceState(null, '', stash ? `/c#${stash.frag}` : '/c');
  if (!stash) {
    setText('bad-link', 'You came back from X sign-in, but the card is not in this tab (it was opened in another tab, ' +
      'or the browser cleared it). Open the card link again and sign in from there.');
    show('bad-link', true);
  } else if (returned.kind === 'error') {
    oauthError = oauthErrorText(returned.error);
  } else {
    oauthDone = { stash, params };
  }
}

const noCard = returned && !oauthDone && !oauthError; // a sign-in return with no stashed card: explained above
if (!noCard) {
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
  // from= and a= sit outside the envelope: anyone can write them, so they are shown as what the link claims.
  setText('from', fromClaimText(l.from));
  if (l.amount) setText('amount-note', `${l.amount} ZEC`);
  setText('network', NETWORK_NAME[l.network]);
  show('card', true);
  if (oauthError) showClaimError(oauthError);
  if (oauthDone) finishOAuth(oauthDone).catch(showClaimError);
}

function progress(text) {
  setText('progress', text);
  show('progress', !!text);
}

function showClaimError(e) {
  progress('');
  setText('claim-error', typeof e === 'string' ? e : `Could not open the card: ${errorLine(e)}`);
  show('claim-error', true);
  $('signin-btn').disabled = false;
  $('mock-go').disabled = false;
}

/** The envelopes to try, in order: the recipient's, then the sender's reclaim copy. */
function envelopes() {
  const out = [{ role: 'recipient', env: state.link.recipient }];
  if (state.link.sender) out.push({ role: 'sender', env: state.link.sender });
  return out;
}

/**
 * One envelope: d from the key service for an attested identity, then open. Returns the secret, or null when this
 * envelope is sealed to someone else (the key matched the identity, but the envelope does not open with it).
 */
async function openOne(env, xId, att, appSk, mpk) {
  const n = state.link.network;
  if (att.identity !== envelopeIdentity(env, xId, n)) throw new Error('the sign-in checker attested a different identity');
  const { encrypted_d } = await postJSON('/api/keyservice/release', {
    identity: att.identity, attestation: att.attestation, app_pk: att.app_pk, expiry: att.expiry,
  });
  const d = openWithAppKey(encrypted_d, appSk);
  try {
    return openEnvelope(env, toHex(d), xId, n, { mpkG2Hex: mpk });
  } catch (e) {
    if (e.code === 'decrypt-failed') return null;
    throw e; // key-mismatch: the key service returned a key for another identity
  }
}

async function unsealed(secret, xId, role) {
  progress('Opened. Preparing the Zodl link…');
  const cards = await loadCardModule(config);
  const card = await cards.makeCard(toHex(secret), state.link.network, state.link.height, null);
  secret.fill(0);
  if (!card.link || !card.link.startsWith('https://gift.zodl.com/#')) throw new Error('card module gave no gift.zodl.com link');
  state.gift = card.link;
  setText('opened-as', role === 'recipient'
    ? `Opened as X account #${xId}.`
    : `Opened as X account #${xId}, the sender: this is your reclaim copy. Redeeming it takes the money back.`);
  setText('card-address', card.address);
  progress('');
  show('signin', false);
  show('opened', true);
  $('opened').dataset.ready = '1';
}

// ---- mock sign-in: token "mock:<id>" (attestor mock mode) ----

async function mockClaim(xId) {
  const n = state.link.network;
  const app = appKeypair(); // one-time X25519 key; d comes back sealed to it
  progress('Checking your X account…');
  const { mpk } = await getJSON('/api/keyservice/mpk');
  for (const { role, env } of envelopes()) {
    const salt = toHex(envelopeSalt(env));
    const att = await postJSON('/api/attestor/attest', {
      x_access_token: `mock:${xId}`, x_id: xId, salt, network: n, app_pk: app.pkHex,
    });
    progress('Getting your key from the key network…');
    const secret = await openOne(env, xId, { ...att, app_pk: app.pkHex }, app.sk, mpk);
    if (secret) {
      app.sk.fill(0);
      return unsealed(secret, xId, role);
    }
  }
  app.sk.fill(0);
  showClaimError(`X account #${xId} can't open this card: it was sealed to a different account.`);
}

// ---- real sign-in: X OAuth 2.0 through the attestor (never tested against live X; see README) ----

function startOAuth() {
  const app = appKeypair();
  const salts = envelopes().map(({ env }) => toHex(envelopeSalt(env)));
  sessionStorage.setItem(STASH, JSON.stringify({ frag: state.frag, appSk: toHex(app.sk), pk: app.pkHex }));
  const q = new URLSearchParams({
    return_to: `${location.origin}/c`, app_pk: app.pkHex, network: state.link.network, salts: salts.join(','),
  });
  location.assign(`/api/attestor/oauth/start?${q}`); // runs only inside the sign-in button's click handler
}

async function finishOAuth({ stash, params }) {
  $('signin-btn').disabled = true;
  const xId = normXId(params.get('x_id'));
  const expiry = Number(params.get('expiry'));
  if (!xId || !Number.isSafeInteger(expiry)) throw new Error('sign-in returned no X account');
  progress('Getting your key from the key network…');
  const { mpk } = await getJSON('/api/keyservice/mpk');
  const appSk = Uint8Array.from(stash.appSk.match(/../g), (h) => parseInt(h, 16));
  const list = envelopes();
  for (let i = 0; i < list.length; i++) {
    const identity = params.get(`i${i}`);
    const attestation = params.get(`a${i}`);
    if (!identity || !attestation) continue;
    const secret = await openOne(list[i].env, xId, { identity, attestation, expiry, app_pk: stash.pk }, appSk, mpk);
    if (secret) return unsealed(secret, xId, list[i].role);
  }
  showClaimError(`X account #${xId} can't open this card: it was sealed to a different account.`);
}

// ---- buttons ----

$('signin-btn').addEventListener('click', () => {
  show('claim-error', false);
  if (config.mode === 'mock') {
    show('mock-signin', true);
    $('mock-id').focus();
  } else {
    startOAuth();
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

$('copy-gift').addEventListener('click', async (ev) => {
  if (state.gift && (await copyText(state.gift, 'clip-fallback'))) flash(ev.target, 'Copied: now paste it in Zodl');
});
