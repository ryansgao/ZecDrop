// Send page (/s). Two modes:
//  - "Send by message" (bearer, the default for private channels): makes the card in this browser and hands back the
//    plain https://gift.zodl.com/#… link. Anyone holding it can claim. No X lookup, no key service, no sign-in.
//  - "Post to @handle" (x): makes the card, seals two envelopes (recipient, sender) with packages/seal, and hands back
//    the sealed link to post, the card address to fund, and an optional backup. Testnet (t) seals to the NEAR key
//    network with the pinned GATE and MPK (js/near-constants.js, FORMAT-v1 §3.1); regtest (r) to the mock key service's MPK.
// Design: docs/design.html sections 2 and 2b. Format: docs/FORMAT-v1.md sections 1-3 and 6.
import { buildSealedLink, linkMeta, sealCard } from '/lib/seal.browser.js';
import { $, copyText, flash, getJSON, keyNetwork, loadCardModule, loadConfig, setText, show } from './common.js';
import {
  accountName, aboveDust, safeBirthdayHeight, latestBlockHeight, TIP_BIRTHDAY_MARGIN, bearerShareText, composeIntent, errorLine, fundingAmount, isGiftLink, isNewAccount, normAmount,
  normHandle, normXId, parseSendFragment, reclaimNeedsConfirm, replyText, sendModeFor,
} from './util.js';

// The signed-in sender, when this page knows one. Nothing on /s signs the sender in yet; a future sender sign-in
// writes the attested numeric X id here (sessionStorage: this tab only, never from the URL).
const SIGNED_IN_KEY = 'zcard-signed-in-sender';

const config = await loadConfig();
const state = { card: null, sealed: null, cardModule: null, recipient: null, reclaim: null };
const signedIn = normXId(sessionStorage.getItem(SIGNED_IN_KEY));

show('dev-banner', config.mode === 'mock');
show('handle-ok', !!config.devResolver);
$('network').value = config.network || 't';

// ---- mode switch ----

function mode() {
  return $('mode-x').checked ? 'x' : 'bearer';
}
function applyMode() {
  show('x-fields', mode() === 'x');
  show('result', false);
  show('bearer-result', false);
  show('form-error', false);
}
$(sendModeFor(location.hash) === 'x' ? 'mode-x' : 'mode-bearer').checked = true;
$('mode-x').addEventListener('change', applyMode);
$('mode-bearer').addEventListener('change', applyMode);
applyMode();

// Bot send link: #to=<recipient id>&a=<amount>&from=<sender id> (FORMAT-v1 §6). The page shows each value and lets
// the user correct it; nothing is acted on until "Make card" is tapped. from= is never trusted silently: anyone can
// write a send link, so a reclaim account taken from it needs an explicit tick (see reclaimNeedsConfirm).
const frag = parseSendFragment(location.hash);
if (frag.to) $('to').value = frag.to;
if (frag.amount) $('amount').value = frag.amount;
$('from').value = signedIn || frag.from || '';

// Settles once the live-tip birthday is in the field (or the lookup gave up). "Make card" waits for it, at most
// TIP_WAIT_MS: a card made on the clock estimate starts its scan ~50,000 testnet blocks early, which made a live claim
// scan for over 3 minutes (2026-12-11) instead of seconds. 5 s: GetLatestBlock answers in under 1 s live, so the wait
// only runs out when the light-wallet server is down, and then the clock estimate is only slower to scan, never wrong.
let tipReady = Promise.resolve();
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
    tipReady = latestTip()
      .then((tip) => {
        if (!tip || $('height').value !== shown || $('network').value !== (config.network || 't')) return;
        $('height').value = String(tip - TIP_BIRTHDAY_MARGIN);
        setText('height-note', `From the latest block (${tip}), ${TIP_BIRTHDAY_MARGIN} blocks back.`);
      })
      .catch(() => {});
  }
}

/** Chain tip from the site's light-wallet server (gRPC-web GetLatestBlock), or null. */
async function latestTip() {
  const r = await fetch('/api/lightwalletd/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLatestBlock', {
    method: 'POST',
    headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' },
    body: new Uint8Array(5),
    cache: 'no-store',
  });
  if (!r.ok) return null;
  return latestBlockHeight(new Uint8Array(await r.arrayBuffer()));
}

// ---- X accounts (Post mode only) ----

/** Mocked X lookup: handle or id -> { id, handle, name, created_at, followers }. Without the dev resolver, ids only. */
async function resolveAccount(input) {
  const id = normXId(input);
  if (!config.devResolver) {
    if (id) return { id, handle: null };
    const h = normHandle(input);
    if (!h || !config.lookup) return null;
    try {
      return await getJSON(`/api/attestor/lookup?handle=${encodeURIComponent(h)}`);
    } catch {
      return null;
    }
  }
  const q = id ? `id=${id}` : normHandle(input) ? `handle=${normHandle(input)}` : null;
  if (!q) return null;
  try {
    return await getJSON(`/api/dev/x-user?${q}`);
  } catch {
    return id ? { id, handle: null } : null;
  }
}

function describe(u) {
  const parts = [`X account #${u.id}`];
  if (u.handle) parts.push(`@${u.handle}`);
  if (u.created_at) parts.push(`joined ${u.created_at.slice(0, 4)}`);
  if (u.followers != null) parts.push(`${u.followers} followers`);
  let s = parts.join(' · ');
  if (isNewAccount(u.created_at)) s += ' · new account (under 30 days): check it is the right person';
  if (u.mocked) s += ' (mock lookup)';
  return s;
}

const unknownText = () => (config.devResolver || config.lookup ? 'Unknown account. Check the @handle, or enter the numeric X id.' : 'Enter the numeric X id (not the handle).');

let lookupSeq = 0;
async function lookup() {
  const seq = ++lookupSeq;
  const v = $('to').value.trim();
  state.recipient = null;
  if (!v) return show('to-info', false);
  const u = await resolveAccount(v);
  if (seq !== lookupSeq) return;
  state.recipient = u;
  setText('to-info', u ? describe(u) : unknownText());
  show('to-info', true);
}
$('to').addEventListener('change', lookup);
if ($('to').value) lookup();

/** The reclaim account, resolved and shown as "@handle (X account #N)" with the new-account warning. */
let fromSeq = 0;
async function lookupFrom() {
  const seq = ++fromSeq;
  const v = $('from').value.trim();
  state.reclaim = null;
  if (!v) {
    show('from-info', false);
    show('from-confirm-row', false);
    return;
  }
  const u = await resolveAccount(v);
  if (seq !== fromSeq) return;
  state.reclaim = u;
  if (!u) {
    setText('from-info', unknownText());
  } else {
    let s = `Reclaim copy goes to ${accountName(u)}`;
    if (u.id === signedIn) s += ', the account you are signed in with';
    if (u.created_at) s += ` · joined ${u.created_at.slice(0, 4)}`;
    if (isNewAccount(u.created_at)) s += ' · new account (under 30 days): make sure it is yours';
    if (u.mocked) s += ' (mock lookup)';
    setText('from-info', s);
  }
  show('from-info', true);
  show('from-confirm-row', !!u && reclaimNeedsConfirm({ reclaimId: u.id, linkFrom: frag.from, signedIn }));
}
$('from').addEventListener('input', () => {
  $('from-confirm').checked = false; // a tick belongs to the value it was given for
  state.reclaim = null;
});
$('from').addEventListener('change', lookupFrom);
if ($('from').value) lookupFrom();

// The link named a reclaim account other than the signed-in sender: say so, and use the sender's own account.
if (signedIn && frag.from && frag.from !== signedIn) {
  resolveAccount(frag.from).then((u) => {
    setText('from-note', `The link you opened asked for the reclaim copy to go to ${accountName(u || { id: frag.from })}, ` +
      'which is not the account you are signed in with. It goes to your account unless you change it.');
    show('from-note', true);
  });
}

// ---- make the card ----

function fail(msg) {
  setText('form-error', msg);
  show('form-error', true);
}

/** Amount, network and height, shared by both modes. Returns null after showing the error. */
function commonFields() {
  const amount = normAmount($('amount').value);
  if (!amount) return fail('Enter an amount in ZEC, at most 8 decimals.');
  if (!aboveDust(amount)) return fail('Amounts of 0.00005 ZEC or less arrive as dust and show as 0 in the recipient\'s wallet. Send at least 0.0001 ZEC.');
  const heightStr = $('height').value.trim();
  if (!/^(0|[1-9][0-9]{0,9})$/.test(heightStr)) return fail('Enter the birthday height (a block number).');
  return { amount, network: $('network').value, height: Number(heightStr) };
}

function madeBy() {
  const wasm = state.cardModule.kind === 'wasm';
  document.querySelectorAll('.made-by').forEach((el) => {
    el.textContent = wasm ? 'Your browser made the card key; no server saw it.' : 'Made by the dev server (dev only).';
  });
  show('cli-banner', !wasm);
}

async function newCard({ network, height, amount }) {
  state.cardModule ??= await loadCardModule(config);
  const card = await state.cardModule.newCard(network, height, amount);
  if (!card || !/^[0-9a-f]{64}$/.test(card.secretHex || '')) throw new Error('card module returned no secret');
  return card;
}

/** "Send by message": the card itself is the message. No X, no key service, no sign-in. */
async function makeBearer() {
  const f = commonFields();
  if (!f) return;
  const card = await newCard(f);
  if (!isGiftLink(card.link)) throw new Error('card module gave no gift.zodl.com link');
  state.card = card;
  $('bearer-link').value = card.link;
  setText('bearer-address', card.address);
  document.querySelectorAll('.fund-amount').forEach((el) => (el.textContent = fundingAmount(f.amount)));
  show('share-link', typeof navigator.share === 'function');
  madeBy();
  show('bearer-result', true);
  $('bearer-result').dataset.ready = '1';
  $('copy-link').focus();
}

/** "Post to @handle": seal to the recipient's X id (and the sender's, for reclaim), post the sealed link. */
async function makeSealed() {
  if (!state.recipient) await lookup();
  const rec = state.recipient;
  if (!rec) return fail('Enter who gets it: a numeric X id.');
  const f = commonFields();
  if (!f) return;
  const { amount, network, height } = f;

  const fromRaw = $('from').value.trim();
  if (fromRaw && !state.reclaim) await lookupFrom();
  const senderId = fromRaw ? state.reclaim?.id ?? null : null;
  if (fromRaw && !senderId) return fail('Reclaim copy: enter your numeric X id, or leave it empty.');
  if (senderId && senderId === rec.id) return fail('The reclaim copy is for you, the sender: it can not be the recipient.');
  if (reclaimNeedsConfirm({ reclaimId: senderId, linkFrom: frag.from, signedIn }) && !$('from-confirm').checked) {
    show('from-confirm-row', true);
    return fail(`Reclaim copy: the link you opened chose ${accountName(state.reclaim)} to be able to take the money back. ` +
      'Tick "This is my own X account" only if it is yours. Otherwise change it or clear it.');
  }

  $('make').textContent = 'Making card…';
  // t: NEAR CKD, sealed offline with the pinned GATE + MPK (no request). r: the mock key service's MPK.
  const kn = keyNetwork(network, config);
  const mpk = kn.kind === 'near' ? kn.mpk : (await getJSON('/api/keyservice/mpk')).mpk;
  const fromDisplay = senderId ? normHandle(state.reclaim.handle) || senderId : null;
  const fields = { network, height, amount, ...(fromDisplay ? { from: fromDisplay } : {}) };
  // v=2: both envelopes bind the link's fields, so an edited amount or sender makes the card refuse to open.
  const opts = { meta: linkMeta(fields), ...(kn.kind === 'near' ? { hashToG1: kn.hashToG1 } : {}) };
  const card = await newCard(f);
  const secret = Uint8Array.from(card.secretHex.match(/../g), (h) => parseInt(h, 16));
  const r = sealCard(secret, rec.id, network, mpk, opts);
  const s = senderId ? sealCard(secret, senderId, network, mpk, opts) : null;
  secret.fill(0);

  const sealed = buildSealedLink({ origin: location.origin, ...fields, recipient: r.bytes, ...(s ? { sender: s.bytes } : {}) });
  state.card = card;
  state.sealed = sealed;

  $('sealed').value = sealed;
  $('post').href = composeIntent(replyText(rec.handle, sealed));
  $('post').textContent = rec.handle ? `Post to @${rec.handle}` : 'Post on X';
  setText('address', card.address);
  document.querySelectorAll('.fund-amount').forEach((el) => (el.textContent = fundingAmount(amount)));
  madeBy();
  setText('sealed-to', kn.kind === 'keyservice' ? 'Sealed with the regtest key service (dev only).'
    : kn.dev ? `Sealed to the dev key network (gate ${kn.gate}), not NEAR testnet: dev only.`
    : `Sealed to the NEAR testnet key network (gate ${kn.gate}).`);
  show('result', true);
  $('result').dataset.ready = '1';
  $('post').focus();
}

$('make').addEventListener('click', async () => {
  show('form-error', false);
  show('result', false);
  show('bearer-result', false);
  const btn = $('make');
  btn.disabled = true;
  try {
    await Promise.race([tipReady, new Promise((r) => setTimeout(r, TIP_WAIT_MS))]);
    await (mode() === 'x' ? makeSealed() : makeBearer());
  } catch (e) {
    fail(`Could not make the card: ${errorLine(e)}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Make card';
  }
});

// ---- result buttons ----

$('copy-link').addEventListener('click', async (ev) => {
  if (state.card?.link && (await copyText(state.card.link, 'clip-fallback'))) flash(ev.target, 'Copied: send it privately');
});
$('share-link').addEventListener('click', async () => {
  if (!state.card?.link) return;
  try {
    await navigator.share({ title: 'ZEC gift card', text: bearerShareText(), url: state.card.link });
  } catch {
    // cancelled, or the share sheet is unavailable: the Copy link button still works
  }
});
$('copy-bearer-address').addEventListener('click', async (ev) => {
  if (state.card && (await copyText(state.card.address, 'clip-fallback'))) flash(ev.target, 'Copied address');
});
$('copy-sealed').addEventListener('click', async (ev) => {
  if (state.sealed && (await copyText(state.sealed, 'clip-fallback'))) flash(ev.target, 'Copied');
});
$('copy-address').addEventListener('click', async (ev) => {
  if (state.card && (await copyText(state.card.address, 'clip-fallback'))) flash(ev.target, 'Copied address');
});
$('copy-backup').addEventListener('click', async (ev) => {
  if (state.card?.link && (await copyText(state.card.link, 'clip-fallback'))) flash(ev.target, 'Copied backup');
});
