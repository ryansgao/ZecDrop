// Browser-side plumbing for both pages: config, service calls, the card module, clipboard, small DOM helpers.
// Everything is served from our own origin (CSP connect-src 'self'): the services sit behind /api/ on the same host.
import { nearHashToG1, verifySenderProof } from '/lib/seal.browser.js';
import { DEV_SERVER } from './dev-flag.js';
import { NEAR_SEAL } from './near-constants.js';
import { keyNetworkFor, normXId, senderFromGate } from './util.js';

export const $ = (id) => document.getElementById(id);

export function show(id, on = true) {
  $(id).hidden = !on;
}

export function setText(id, text) {
  $(id).textContent = text;
}

/** Page config from /api/config. A static host without it gets the defaults (real mode, no dev helpers). */
export async function loadConfig() {
  // lightwalletd: a deployment routes /api/lightwalletd to a gRPC-web light-wallet server (claim in the browser).
  const def = { mode: 'real', network: 't', devCardCli: false, devResolver: false, devTip: false, lightwalletd: true };
  try {
    const r = await fetch('/api/config', { cache: 'no-store' });
    if (!r.ok) return def;
    return { ...def, ...(await r.json()) };
  } catch {
    return def;
  }
}

/**
 * The key network for a sealed card of `network` (FORMAT-v1 §3): NEAR CKD for t (and m, not set up yet) with the
 * pinned GATE and MPK and the seal's `hashToG1` for them, or the mock key service for r. Only the dev server can swap
 * GATE/MPK for its mock relayer's (js/dev-flag.js; util.js keyNetworkFor).
 */
export function keyNetwork(network, config) {
  const k = keyNetworkFor(network, { pinned: NEAR_SEAL, devNear: config.devNear, devServer: DEV_SERVER });
  return k.kind === 'near' ? { ...k, hashToG1: nearHashToG1(k.mpk, k.gate) } : k;
}

/**
 * This browser's X sign-in session with the attestor (services/attestor src/session.js): { x_id, handle, expires,
 * sender_only? }, or null (none, expired, or no attestor). The cookie is HttpOnly; the page only ever asks the attestor.
 * A sender session (the send page's 1-hour sign-in) cannot open cards, so it counts only where `senderOk` (the send page).
 */
export async function readSession({ senderOk = false } = {}) {
  try {
    const s = await postJSON('/api/attestor/session', {});
    return s.signed_in && normXId(s.x_id) && (senderOk || !s.sender_only) ? s : null;
  } catch {
    return null;
  }
}

let gateConfig = null;
/**
 * Who sent a sealed link, checked (BACKLOG A2): its sender proof (FORMAT-v1 §2, key p) verified against a PINNED
 * attestor key (js/near-constants.js). The relayer's /config (the gate's `config` view) is a cross-check only: if it
 * answers, it must name the card's gate and a pinned key (util.js senderFromGate). Returns { xId, handle, iat }, or
 * null when the link has no proof, the proof does not verify, or the cross-check disagrees: then the sender is shown
 * only as "the link says". Never throws.
 */
export async function checkedSender(link, config) {
  if (!link?.proof) return null;
  try {
    const kn = keyNetwork(link.network, config);
    gateConfig ??= getJSON('/api/near/config').catch(() => {
      gateConfig = undefined; // ask again next time; this time the pinned keys decide alone
      return null;
    });
    return senderFromGate(link, await gateConfig, kn, verifySenderProof);
  } catch {
    return null;
  }
}

export async function getJSON(url) {
  const r = await fetch(url, { cache: 'no-store' });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ? `${url}: ${body.error}` : `${url}: HTTP ${r.status}`);
  return body;
}

export async function postJSON(url, data) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
    cache: 'no-store',
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(body.error ? `${body.error}` : `HTTP ${r.status}`);
    err.status = r.status;
    err.service = url;
    err.body = body; // the service's other fields (e.g. the relayer's retry_after_s)
    throw err;
  }
  return body;
}

/**
 * The card module (packages/card). Preferred: its WASM build, so the secret never leaves the browser.
 * Fallback (dev server only, labelled on the page): the `zcard` CLI behind /api/dev/card. That sends the
 * secret to the dev server, which is exactly what production must never do, so /api/config's devCardCli switches it
 * on only in a page the dev server served (js/dev-flag.js), as for devNear: a static deploy never takes it from the
 * backend (G2 review).
 * Returns async functions with the CardInfo shape from packages/card/pkg/zcard.d.ts.
 */
export async function loadCardModule(config) {
  try {
    const m = await import('/lib/card/zcard.js');
    await m.default({ module_or_path: '/lib/card/zcard_bg.wasm' });
    return {
      kind: 'wasm',
      newCard: async (network, height, amount) => m.newCard(network, height, amount ?? null, null),
      makeCard: async (secretHex, network, height, amount) => m.makeCard(secretHex, network, height, amount ?? null, null),
      parseLink: async (link) => m.parseLink(link),
    };
  } catch (e) {
    if (!(DEV_SERVER && config.devCardCli)) throw new Error(`card module failed to load: ${e.message}`);
    const call = async (body) => postJSON('/api/dev/card', body);
    return {
      kind: 'dev-cli',
      loadError: e.message,
      newCard: (network, height, amount) => call({ op: 'new', network, height, amount }),
      makeCard: (secretHex, network, height, amount) => call({ op: 'link', secretHex, network, height, amount }),
      parseLink: (link) => call({ op: 'parse', link }),
    };
  }
}

/**
 * Copies text. Falls back to a selected read-only field + execCommand where the async clipboard is unavailable. The
 * text is often a card's unsealed link, so the field never keeps it on screen: emptied and hidden at once after a
 * copy, or (the copy failed, so it stays up to be copied by hand) as soon as it loses focus (G2 review).
 */
export async function copyText(text, fieldId) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const f = fieldId && $(fieldId);
    if (!f) return false;
    const clear = () => {
      f.value = '';
      f.hidden = true;
    };
    f.value = text;
    f.hidden = false;
    f.focus();
    f.select();
    let ok = false;
    try {
      ok = !!(document.execCommand && document.execCommand('copy'));
    } catch {
      ok = false;
    }
    if (ok) {
      clear();
      f.blur();
    } else {
      f.addEventListener('blur', clear, { once: true });
    }
    return ok;
  }
}

/** Briefly changes a button label to confirm an action. */
export function flash(btn, text) {
  const old = btn.dataset.label || btn.textContent;
  btn.dataset.label = old;
  btn.textContent = text;
  setTimeout(() => (btn.textContent = old), 1800);
}
