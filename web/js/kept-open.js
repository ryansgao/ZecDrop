// The sender's kept balance, for the confirm page (/r) and the kept-cards page's top-up (/k): list the account's kept
// cards, open one with this browser's 30-day session (no second trip to X), and make a fresh kept card (a change card,
// or a top-up card) that the site holds before any money moves into it. BACKLOG D4 (docs/KEEP.md), design
// docs/research/bot-design-2026-12.md 3.1.
//
// Opening is the claim page's returning-visitor path (claim.js sessionClaim -> openOne -> getKey), for a kept card, which
// has one envelope (r, sealed to the owner only): POST /api/attestor/session/attest -> the key network (t: the NEAR
// relayer, d = C − a·Y checked against the pinned MPK; r: the mock key service) -> openEnvelope -> the card module turns
// the secret into the card's link. The key exists only in this tab. claim.js keeps its own copy of these steps, which are
// tied to its screen; this is the same sequence without a screen.
import {
  appKeypair, buildSealedLink, ckdAppKey, ckdCheckKey, ckdUnmask, envelopeIdentity, envelopeSalt, identityPoint, linkMeta, openEnvelope,
  openWithAppKey, parseSealedLink, sealCard,
} from '/lib/seal.browser.js';
import { getJSON, keyNetwork, postJSON } from './common.js';
import {
  isKeptCard, keepId, latestBlockHeight, NEAR_CLAIM_WAIT_MS, normAccount, platformOf, relayerErrorText, safeBirthdayHeight, sessionErrorText, siteFailCode,
  TIP_BIRTHDAY_MARGIN, tipBirthday, toHex,
} from './util.js';

/** This browser's backup of kept cards (claim.js KEPT_LIST): [{ x, f, t, z? }]. */
const KEPT_LIST = 'zecdrop-kept';
/** Kept cards this browser emptied by a send from /r ({ <fragment>: time }): not opened again for a balance. */
const KEPT_EMPTIED = 'zecdrop-kept-emptied';

function readJson(store, key, fallback) {
  try {
    return JSON.parse(globalThis[store].getItem(key) || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

/** A kept card's fragment, parsed and checked to be one (v=2, recipient envelope only); null otherwise. */
export function keptLink(f) {
  try {
    const l = parseSealedLink(`#${f}`);
    return isKeptCard(l) ? l : null;
  } catch {
    return null;
  }
}

/**
 * The account's kept cards on `network`, newest first: the site's list (a full session of that account), merged with
 * this browser's copies, without the ones known to be empty. [{ f, t, z, link, local }]. Throws with
 * `.status` 401 when the session has ended.
 */
export async function keptCards(xId, network) {
  const j = await postJSON('/api/attestor/keeps/list', {});
  if (normAccount(j.x_id) !== xId || !Array.isArray(j.keeps)) throw new Error('the site answered for another account');
  const isEmpty = emptyKept(j.keeps);
  const local = readJson('localStorage', KEPT_LIST, []).filter?.((e) => e?.x === xId && typeof e.f === 'string') ?? [];
  const amountOf = new Map(local.map((e) => [e.f, e.z]));
  const rows = [];
  const seen = new Set();
  const add = (f, t, local) => {
    const link = keptLink(f);
    if (!link || link.network !== network || seen.has(f) || isEmpty(f)) return;
    seen.add(f);
    rows.push({ f, t: Number.isSafeInteger(t) ? t : 0, z: amountOf.get(f), link, local });
  };
  for (const e of j.keeps) add(e?.link, e?.t, false);
  for (const e of local) add(e.f, e.t, true);
  return rows.sort((a, b) => b.t - a.t);
}

/**
 * Whether a kept card (its fragment) is known to be empty, given the site's list `keeps`: the site keeps that label for
 * the account, so every device agrees. This browser holds only labels the site has not taken yet (it did not answer, or
 * it does not hold the card), and sends them again here.
 */
export function emptyKept(keeps) {
  const waiting = readJson('localStorage', KEPT_EMPTIED, {});
  const site = new Map(keeps.map((e) => [e?.link, !!e?.empty]));
  for (const f of Object.keys(waiting)) if (site.has(f)) labelKept(f, true);
  return (f) => site.get(f) === true || Object.hasOwn(waiting, f);
}

/**
 * Labels a kept card empty after a payment or a scan showed it is (not opened again for a balance; /k says so on every
 * device), or, with `empty` false, holding money again. Never throws and never holds a payment up.
 */
export async function labelKept(f, empty) {
  const waiting = (change) => {
    try {
      const m = readJson('localStorage', KEPT_EMPTIED, {});
      change(m);
      localStorage.setItem(KEPT_EMPTIED, JSON.stringify(Object.fromEntries(Object.entries(m).slice(-200))));
    } catch {
      // storage blocked: the site's label is the one that counts
    }
  };
  waiting((m) => (empty ? (m[f] = Date.now()) : delete m[f]));
  try {
    await postJSON('/api/attestor/keeps/empty', { id: await keepId(f), empty });
    if (empty) waiting((m) => delete m[f]);
  } catch {
    // no answer, or a card only this browser lists: the label stays here
  }
}

/** Adds a kept card to this browser's backup list (shown on /k), once money may be moving into it. */
export function listKept(xId, f, valueZats) {
  try {
    const list = readJson('localStorage', KEPT_LIST, []).filter((e) => e?.f !== f);
    const z = valueZats != null && /^\d+$/.test(String(valueZats)) ? String(valueZats) : undefined;
    list.push({ x: xId, f, t: Date.now(), z });
    localStorage.setItem(KEPT_LIST, JSON.stringify(list.slice(-200)));
  } catch {
    // storage full or blocked: the site's copy is the store
  }
}

/** The key network for a card of `network`, with its MPK (the mock key service's for r, as claim.js cardKeyNetwork). */
async function cardKeyNetwork(network, config) {
  const kn = keyNetwork(network, config);
  return kn.kind === 'near' ? kn : { ...kn, mpk: (await getJSON('/api/keyservice/mpk')).mpk };
}

/** A failure with words for the page (`.text`) and, where known, the site's code (`.code`). */
const failure = (text, code = null) => Object.assign(new Error(text), { text, code });

/**
 * Opens kept card `row` (keptCards) of account `xId` with this browser's session: one key release. `cards` is the card
 * module (common.js loadCardModule). Returns { gift, address, height }: `gift` is the card's unsealed link (the money:
 * held by the page, never stored). `onStage('signin' | 'key' | 'open')` follows the steps.
 */
export function openKept(row, xId, config, cards, onStage = () => {}) {
  return openSealed(row.link, row.link.recipient, xId, config, cards, { onStage });
}

/**
 * Opens envelope `env` of sealed link `link` (parseSealedLink) for account `xId`: one key release, the same steps as a
 * kept card. The confirm page uses it with a request card's sender envelope (the take-back copy) to check, from any tab
 * or device, whether the money reached a card that another page marked sent. `amount` goes into the card's link (as the
 * card was made). Returns { gift, address, height }.
 */
export async function openSealed(link, env, xId, config, cards, { amount = null, onStage = () => {} } = {}) {
  const kept = env === link.recipient && !link.sender;
  const n = link.network;
  onStage('signin');
  const kn = await cardKeyNetwork(n, config);
  const app = kn.kind === 'near' ? ckdAppKey() : appKeypair();
  const appPk = kn.kind === 'near' ? app.appPkHex : app.pkHex;
  let r;
  try {
    r = await postJSON('/api/attestor/session/attest', { network: n, salts: [toHex(envelopeSalt(env))], app_pk: appPk });
  } catch (e) {
    if (e.status === 401) throw failure('Your sign-in on this browser has ended. Sign in with X again.', 'no_session');
    throw failure(sessionErrorText(e).replace(/,? ?then start again from the button above/i, ', then reload this page'), e.message);
  }
  if (normAccount(r.x_id) !== xId || !Number.isSafeInteger(r.expiry) || !r.attestations?.[0]?.identity) {
    throw failure('This browser is now signed in to another X account. Reload the page.', 'other_account');
  }
  const att = r.attestations[0];
  if (att.identity !== envelopeIdentity(env, xId, n)) throw failure('The sign-in checker answered for another card. Reload the page.');
  onStage('key');
  let d;
  if (kn.kind === 'near') {
    let resp;
    try {
      resp = await postJSON('/api/near/claim', { identity: att.identity, expiry: r.expiry, attestation: att.attestation, app_public_key: appPk }, { timeoutMs: NEAR_CLAIM_WAIT_MS });
    } catch (e) {
      throw failure(relayerErrorText(e.message, { status: e.status ?? 0, retryAfterS: e.body?.retry_after_s }).replace(/start again from the button above/gi, 'reload this page'), e.message);
    }
    d = ckdUnmask(resp, app.a);
    // e(d, G2) == e(Q, MPK): the key for THIS identity under the pinned master key, whoever relayed it.
    if (!ckdCheckKey(d, identityPoint(att.identity, kn.hashToG1), kn.mpk)) {
      throw failure('The key network answered with a key that does not belong to this card, so nothing was opened.');
    }
  } else {
    let released;
    try {
      released = await postJSON('/api/keyservice/release', { identity: att.identity, attestation: att.attestation, app_pk: appPk, expiry: r.expiry });
    } catch (e) {
      throw failure(relayerErrorText(e.message).replace(/start again from the button above/gi, 'reload this page'), e.message);
    }
    d = toHex(openWithAppKey(released.encrypted_d, app.sk));
    app.sk.fill(0);
  }
  onStage('open');
  let secret;
  try {
    secret = openEnvelope(env, d, xId, n, { mpkG2Hex: kn.mpk, ...(kn.hashToG1 ? { hashToG1: kn.hashToG1 } : {}), ...(link.meta ? { meta: link.meta } : {}) });
  } catch (e) {
    const what = kept ? 'kept card' : 'card';
    throw failure(e.code === 'decrypt-failed' ? `This ${what} doesn't open with your X account.` : `Couldn't open your ${what} (${e.message}).`);
  }
  const card = await cards.makeCard(toHex(secret), n, link.height, amount);
  secret.fill(0);
  if (!card?.link?.startsWith('https://gift.zodl.com/#')) throw failure('The card module gave no card link.');
  return { gift: card.link, address: card.address, height: link.height };
}

/**
 * A fresh kept card for account `xId` (a change card, or a top-up), made in this browser with the card module (new
 * secret, birthday `height`), sealed ONLY to `xId` (v=2, r only, as Keep makes it: docs/KEEP.md), and saved on the site
 * (POST /api/attestor/keeps, the answer checked) BEFORE anything pays into it. Returns { frag, address, link } (`link`
 * is the unsealed card: the money, held by the page). Throws `.text` / `.code` on a refusal: then nothing has moved.
 */
export async function makeKeptCard({ xId, network, height, config, cards }) {
  const card = await cards.newCard(network, height, null);
  if (!/^[0-9a-f]{64}$/.test(card?.secretHex || '') || !card.address) throw failure('The card module made no card.');
  const kn = await cardKeyNetwork(network, config);
  const fields = { network, height, ...(platformOf(xId) === 'd' ? { platform: 'd' } : {}) }; // a Discord account's card says so (i=d)
  const secret = Uint8Array.from(card.secretHex.match(/../g), (h) => parseInt(h, 16));
  let env;
  try {
    env = sealCard(secret, xId, network, kn.mpk, { meta: linkMeta(fields), ...(kn.hashToG1 ? { hashToG1: kn.hashToG1 } : {}) });
  } finally {
    secret.fill(0);
  }
  const frag = new URL(buildSealedLink({ origin: location.origin, ...fields, recipient: env.bytes })).hash.slice(1);
  let j;
  try {
    j = await postJSON('/api/attestor/keeps', { link: frag });
  } catch (e) {
    throw failure(`The site didn't keep your new card (${siteFailCode(e)}). Nothing moved.`, siteFailCode(e));
  }
  if (normAccount(j.x_id) !== xId || j.id !== (await keepId(frag))) throw failure('The site answered for another card or account. Nothing moved.', 'mismatch');
  return { frag, address: card.address, link: card.link };
}

/**
 * A birthday height for a new card (a recipient's card, a change card, a top-up card): a few blocks behind a tip this
 * page already scanned, else the dev server's tip, else the site's light-wallet server (GetLatestBlock, no cookies, as
 * send.js latestTip), else the clock estimate (days early on purpose: only slower to scan, never wrong).
 */
export async function cardBirthday(network, config, scannedTip = null) {
  if (Number.isSafeInteger(scannedTip) && scannedTip > TIP_BIRTHDAY_MARGIN) return scannedTip - TIP_BIRTHDAY_MARGIN;
  if (config.devTip) {
    try {
      return (await getJSON('/api/dev/tip')).height;
    } catch {
      // the estimate below
    }
  }
  if (config.lightwalletd && network === (config.network || 't')) {
    try {
      const r = await fetch('/api/lightwalletd/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLatestBlock', {
        method: 'POST', headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' }, body: new Uint8Array(5), cache: 'no-store', credentials: 'omit',
      });
      const b = r.ok ? tipBirthday(network, latestBlockHeight(new Uint8Array(await r.arrayBuffer())), Date.now()) : null;
      if (b !== null) return b;
    } catch {
      // the estimate below
    }
  }
  return safeBirthdayHeight(network, Date.now());
}
