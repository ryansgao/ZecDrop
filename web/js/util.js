// Pure helpers shared by the send and claim pages. No imports, no DOM: unit-tested in Node (test/unit.test.mjs).

export const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Parses a URL fragment "#k=v&k2=v2" into a Map. Values are percent-decoded; duplicate keys are an error. */
export function parseFragment(hash) {
  const m = new Map();
  const s = String(hash || '').replace(/^#/, '');
  if (!s) return m;
  for (const kv of s.split('&')) {
    const i = kv.indexOf('=');
    if (i <= 0) throw new Error(`malformed fragment part ${JSON.stringify(kv)}`);
    const k = kv.slice(0, i);
    if (m.has(k)) throw new Error(`duplicate fragment key ${k}`);
    m.set(k, decodeURIComponent(kv.slice(i + 1)));
  }
  return m;
}

const X_ID_RE = /^[1-9][0-9]{0,19}$/;
const AMOUNT_RE = /^(0|[1-9][0-9]{0,7})(\.[0-9]{1,8})?$/;
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

/** A canonical numeric X id (decimal, no leading zeros, below 2^64), or null. Handles are never ids. */
export function normXId(v) {
  const s = String(v ?? '').trim();
  if (!X_ID_RE.test(s) || BigInt(s) >= 1n << 64n) return null;
  return s;
}

/** Smallest card face value, in ZEC. At or below 5,000 zats a card arrives as dust: the claimant's wallet counts it
 *  as uneconomic and shows 0 (regtest finding, tests/regtest README). */
export const MIN_CARD_ZEC = '0.0001';
export function aboveDust(amount) {
  const [w, f = ''] = String(amount).split('.');
  return BigInt(w) * 100000000n + BigInt((f + '00000000').slice(0, 8)) > 5000n;
}

/** A decimal ZEC amount with at most 8 decimals, or null. */
export function normAmount(v) {
  const s = String(v ?? '').trim();
  return AMOUNT_RE.test(s) && /[1-9]/.test(s) ? s : null;
}

/** An X handle without the @, or null. */
export function normHandle(v) {
  const s = String(v ?? '').trim().replace(/^@/, '');
  return HANDLE_RE.test(s) ? s : null;
}

/**
 * Reads the bot's send link fragment (FORMAT-v1 §6): #to=<recipient id>&a=<amount>&from=<sender id>.
 * Invalid values are dropped (the page asks for them instead), never "repaired".
 */
export function parseSendFragment(hash) {
  let m;
  try {
    m = parseFragment(hash);
  } catch {
    return { to: null, amount: null, from: null };
  }
  return { to: normXId(m.get('to')), amount: normAmount(m.get('a')), from: normXId(m.get('from')) };
}

/**
 * Which send mode the page opens in. A bot link (#to= / #from=, FORMAT-v1 §6) is the X flow ("x"); anything else
 * opens in "Send by message" ("bearer"), the default for private channels.
 */
export function sendModeFor(hash) {
  try {
    const m = parseFragment(hash);
    return m.has('to') || m.has('from') ? 'x' : 'bearer';
  } catch {
    return 'bearer';
  }
}

/** Under 30 days old: the page warns, since a fresh account is how an impersonator looks. */
export function isNewAccount(createdAt, now = Date.now()) {
  const t = Date.parse(createdAt || '');
  return Number.isFinite(t) && now - t < 30 * 86400e3;
}

/** "@bob (X account #5678)", or "X account #5678" when the handle is unknown. Keyed to the id, never the handle. */
export function accountName(u) {
  const h = normHandle(u?.handle);
  return h ? `@${h} (X account #${u.id})` : `X account #${u.id}`;
}

/**
 * Whether the reclaim account needs an explicit "this is my own X account" tick before the card is made.
 * The send link's from= can be written by anyone (a crafted /s#to=…&from=<attacker> would seal the reclaim copy to
 * the attacker), so a reclaim id that came from the link and is not the signed-in sender is never used silently.
 * A value the sender typed themselves, or the signed-in sender's own id, needs no tick.
 */
export function reclaimNeedsConfirm({ reclaimId, linkFrom, signedIn }) {
  if (!reclaimId) return false;
  if (signedIn && reclaimId === signedIn) return false;
  return !!linkFrom && reclaimId === linkFrom;
}

/** Claim page: the sealed link's from= is advisory (outside the envelope), so it is shown as the link's claim only. */
export function fromClaimText(from) {
  if (!from) return 'not given';
  return /^[0-9]+$/.test(from) ? `the link says it is from X account #${from}` : `the link says it is from @${from}`;
}

// ---- sender checked with X (BACKLOG A2; FORMAT-v1 §2 key p) ----

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "11 Dec 2026" for unix seconds, in UTC (the same text on every device). */
export function dayText(unixSec) {
  const d = new Date(unixSec * 1000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** The From row once the link's sender proof verified (`who` from packages/seal verifySenderProof). */
export function fromCheckedText(who) {
  return `@${who.handle} — checked with X`;
}

/**
 * The note under the fields once the sender is checked. Keyed by the account number: a handle can be renamed and
 * later taken by someone else, so the page says which account, and when X confirmed that it had this handle.
 */
export function senderCheckedNote(who) {
  return `Whoever made this link was signed in with X as @${who.handle} (X account #${who.xId}); X confirmed that ` +
    `handle on ${dayText(who.iat)}. Handles can change; the account number does not. Anyone can state any amount in a ` +
    'link, so the amount is read from the Zcash network once the card opens. A link changed after it was made does not ' +
    'open, and its sender no longer shows as checked. Only the X account the card is sealed to can open it.';
}

/**
 * The attestation mode a sender proof must carry for this key network: the pinned (real) gate holds the real
 * attestor's key; the dev server's mock gate and the regtest key service only ever see the mock attestor.
 */
export function senderProofMode(kn) {
  return kn.kind === 'near' && !kn.dev ? 'real' : 'mock';
}

/**
 * The checked sender of a parsed sealed link, or null. `gateConfig` is the relayer's GET /config (the gate's own
 * `config` view: gate account and attestor key); it counts only if it names the card's gate (`kn.gate`, pinned).
 * `verify` is packages/seal verifySenderProof (passed in: this file has no imports).
 */
export function senderFromGate(link, gateConfig, kn, verify) {
  if (!link?.proof || !gateConfig || typeof gateConfig.attestor_public_key !== 'string') return null;
  if (kn.kind === 'near' && gateConfig.gate !== kn.gate) return null;
  return verify(link, gateConfig.attestor_public_key, senderProofMode(kn));
}

/**
 * The send page's return from X sign-in (services/attestor /oauth/start?signin=1): "#signed_in=1" or "#error=<code>".
 * Returns { kind: 'success' | 'error', error } or null for anything else (a send link never carries these keys).
 */
export function sendSignInReturn(hash) {
  let m;
  try {
    m = parseFragment(hash);
  } catch {
    return /(^#?|&)(signed_in|error)=/.test(String(hash || '')) ? { kind: 'error', error: 'malformed' } : null;
  }
  if (m.has('error')) return { kind: 'error', error: m.get('error') };
  if (m.get('signed_in') === '1') return { kind: 'success', error: null };
  return null;
}

/**
 * The Amount row before a sealed card opens. The link's `a` is never shown as fact: on a v=2 link the envelope binds
 * it (an edited link refuses to open), on any link the real amount is read from the chain once the card opens.
 */
export function amountBeforeOpenText(amount) {
  return amount ? `the link says ${amount} ZEC; the real amount shows once the card opens` : 'shows once the card opens';
}

/**
 * The Amount row once the card is open and scanned: the chain's balance is the amount. Returns { text, warn }, with
 * warn set when the card holds less than the link stated (or nothing). `stated` is the link's decimal ZEC string.
 */
export function amountOnChainText({ stated, balanceZats, spendableZats }) {
  const bal = BigInt(balanceZats);
  if (bal === 0n) {
    return {
      text: 'the card is empty on the Zcash network',
      warn: `${stated ? `The link says ${stated} ZEC, but the` : 'The'} card is empty: it was already claimed, or it has not been funded yet.`,
    };
  }
  const pending = BigInt(spendableZats) < bal ? ' (some of it is not confirmed yet)' : '';
  const out = { text: `${zatsToZec(bal)} ZEC on the Zcash network${pending}`, warn: '' };
  if (stated && bal < zecToZats(stated)) out.warn = `The link says ${stated} ZEC, but the card holds only ${zatsToZec(bal)} ZEC.`;
  return out;
}

/**
 * The Amount row once the card is open but this page cannot read the chain (mainnet, or no light-wallet server).
 * Never fact: anyone can seal a fresh v=2 link with any amount; the binding only shows the link was not edited.
 * `version` is 1 or 2 for sealed links, 'bearer' for a plain card link.
 */
export function amountUncheckedText({ stated, version }) {
  if (!stated) return 'your wallet shows it after you redeem';
  const note = version === 2 ? ' (the link was not edited after it was made)' : version === 1 ? ' (an older link: not checked)' : '';
  return `the link says ${stated} ZEC${note}; your wallet shows the real amount`;
}

/**
 * Sign-in return fragments the attestor writes over the card's fragment (FORMAT-v1 §5, services/attestor oauth):
 * success "#x_id=&expiry=&i0=&a0=[&i1=&a1=]" or failure "#error=<code>". Returns { kind: 'success' | 'error', error }
 * or null for anything else (a sealed card link never carries these keys).
 */
export function oauthReturn(hash) {
  let m;
  try {
    m = parseFragment(hash);
  } catch {
    return /(^#?|&)(x_id|error|i0|a0)=/.test(String(hash || '')) ? { kind: 'error', error: 'malformed' } : null;
  }
  if (m.has('error')) return { kind: 'error', error: m.get('error') };
  if (['x_id', 'expiry', 'i0', 'a0', 'i1', 'a1'].some((k) => m.has(k))) return { kind: 'success', error: null };
  return null;
}

// Every code the attestor can put in #error= (services/attestor /oauth/start and /oauth/callback), each in words with
// its own next step: retrying at once is the wrong advice for some (X's rate limit, an outage).
const SIGNIN_BAD_REQUEST = 'This page sent a sign-in request the sign-in service could not read. Reload the page and try again.';
const SIGNIN_OUR_SIDE = 'Something went wrong on our side while signing you in. Try again in a minute.';
const X_NO_ANSWER = 'X did not answer the sign-in just now. Try again in a minute.';
const OAUTH_ERRORS = {
  x_denied: 'X sign-in was cancelled or refused. Try signing in again.',
  // X redirected back with an error other than access_denied (server_error, temporarily_unavailable, …), or no code.
  x_error: 'X could not finish the sign-in (it may be having problems right now). Try signing in again in a minute.',
  x_unreachable: X_NO_ANSWER,
  x_bad_response: X_NO_ANSWER,
  x_rate_limited: 'X is limiting sign-ins right now. Try again in 15 minutes.',
  // The code exchange failed: X's one-time code lives ~30 s, so a slow or interrupted return lands here.
  token_exchange_failed: 'X sign-in took too long to finish or was interrupted. Try signing in again.',
  state_not_bound_to_browser: 'This browser lost track of the sign-in it started (this can happen when a phone hands the ' +
    'sign-in between apps). Sign in again from this page, and finish in this same browser.',
  signin_expired: 'The X sign-in took more than 10 minutes, or the site restarted during it. Try signing in again.',
  x_id_mismatch: 'X returned a different account than expected. Try signing in again.',
  // The per-IP minute at /oauth/start (it now returns here as #error=); the per-X-id hour at the callback has its own code.
  rate_limited: 'Too many sign-in attempts. Wait a few minutes, then try again.',
  xid_rate_limited: 'This X account was used to open cards many times in the last hour. Try again in an hour; the card stays sealed and safe.',
  busy: 'Too many people are signing in right now. Try again in a minute.',
  // X let the account authorize the app but then refused its token on /2/users/me (seen live for a suspended account).
  x_token_rejected: 'X signed you in but would not share your account id. That happens when the X account is suspended, locked or restricted: check it on x.com.',
  bad_token: SIGNIN_OUR_SIDE,
  internal: SIGNIN_OUR_SIDE,
  bad_network: SIGNIN_BAD_REQUEST,
  bad_salts: SIGNIN_BAD_REQUEST,
  bad_salt: SIGNIN_BAD_REQUEST,
  bad_app_pk: SIGNIN_BAD_REQUEST,
  signin_takes_no_card: SIGNIN_BAD_REQUEST,
};

/** One line for a failed X sign-in. The code comes from the URL, so only known codes are shown in words. */
export function oauthErrorText(code) {
  if (Object.hasOwn(OAUTH_ERRORS, code)) return OAUTH_ERRORS[code];
  const safe = /^[a-z0-9_]{1,40}$/.test(code || '') ? code : 'unknown';
  return `X sign-in failed. Try signing in again. (${safe})`;
}

// NEAR account id rules (same regex as packages/seal): 2..64 chars, lowercase alphanumeric parts joined by - _ or .
const NEAR_ACCOUNT_RE = /^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/;

/**
 * Which key network opens a sealed card of `network` (FORMAT-v1 §3): `{ kind: 'near', gate, mpk, dev }` for t and m,
 * `{ kind: 'keyservice' }` for r (the mock key service, its MPK from /api/keyservice/mpk).
 * GATE and MPK come from `pinned` (js/near-constants.js). `devNear` (the dev server's /api/config field,
 * `{ t: { gate, mpk } }`) replaces them only when `devServer` is true, which only the running dev server can make so
 * (js/dev-flag.js); a static deploy ships false, so a backend serving /api/config can never swap the master key.
 */
export function keyNetworkFor(network, { pinned, devNear = null, devServer = false }) {
  if (network === 'r') return { kind: 'keyservice' };
  const p = Object.hasOwn(pinned, network) ? pinned[network] : null;
  if (!p) throw new Error(network === 'm' ? 'Mainnet cards are not available yet (testnet first).' : `unknown network ${network}`);
  const o = devServer && devNear && Object.hasOwn(devNear, network) ? devNear[network] : null;
  if (!o) return { kind: 'near', gate: p.gate, mpk: p.mpk, dev: false };
  if (!NEAR_ACCOUNT_RE.test(o.gate || '') || !/^[0-9a-f]{192}$/.test(o.mpk || '')) throw new Error('dev server sent a malformed NEAR override');
  return { kind: 'near', gate: o.gate, mpk: o.mpk, dev: true };
}

// The claim relayer's error codes (services/relayer README), in words. The card stays sealed in every case. The retry
// advice is "try again", never "sign in again": the button on screen may be the X sign-in, "Open the card as …" (a
// returning visitor) or the mock sign-in, and a fresh sign-in proof comes with each of them.
const RELAYER_ERRORS = {
  attestation_expired: 'The one-time sign-in proof expired before the key network answered (it lasts 5 minutes). Try again.',
  attestation_ttl_too_long: "The sign-in checker's clock is ahead of the key network's. Wait a minute, then try again.",
  bad_attestation: 'The key network did not accept the sign-in proof. Try again.',
  bad_identity: 'The sign-in proof does not fit this card. Try again.',
  bad_app_public_key: 'This browser sent a malformed one-time key. Reload the page and try again.',
  bad_app_pk: 'This browser sent a malformed one-time key. Reload the page and try again.', // the regtest key service's name
  bad_expiry: 'The sign-in proof was malformed. Try again.',
  invalid_json: 'This page sent a malformed request. Reload it and try again.',
  // Per IP, per minute: shared networks (campus wifi, a phone carrier) share it, so it blames no one.
  rate_limited: 'Too many tries from this network just now. Wait a minute, then try again; the card stays sealed and safe.',
  // Per card and X account, per hour (relayer perIdentity); with retry_after_s the page says how long (relayerErrorText).
  identity_rate_limited: 'This card has been tried many times with your X account in the last hour. Try again within the hour; the card stays sealed and safe until then.',
  daily_cap_reached: 'This site has opened as many cards today as it pays network fees for. Try again tomorrow; the card stays sealed and safe until then.',
  relayer_unfunded: "This site's claim service has run out of network fees. Try again later; the card stays sealed and safe until then.",
  near_timeout: 'The key network took too long to answer. The card stays sealed and safe; try again.',
  ckd_failed: 'The key network did not answer this time. The card stays sealed and safe; try again.',
  near_unavailable: 'Could not reach the key network (NEAR). Try again in a minute.',
  near_failed: 'The key network refused the request. Try again in a minute.',
  near_rejected: 'The key network refused the request. Try again in a minute.',
  near_bad_response: 'The key network sent an answer this page cannot read. Try again in a minute.',
  gas_too_low: "This site's claim service is misconfigured. Try again later.",
  internal: "This site's claim service had a problem. Try again in a minute.",
  upstream_unavailable: "This site's claim service is not answering right now. Try again in a few minutes; the card stays sealed and safe.",
};

/**
 * One line for a failed relayer call (POST /api/near/claim). Unknown codes are shown as a sanitised code only.
 * `status` is the HTTP status, 0 when no answer came at all (offline, connection dropped); `retryAfterS` is the
 * relayer's retry_after_s. A bodyless answer (no relayer code) came from the edge, not the relayer: 504 is the proxy's
 * own timeout (the relayer answers near_timeout before it), any other 5xx means the claim service is down.
 */
export function relayerErrorText(code, { status, retryAfterS } = {}) {
  if (code === 'identity_rate_limited' && Number.isSafeInteger(retryAfterS) && retryAfterS > 0) {
    const min = Math.ceil(retryAfterS / 60);
    return `This card has been tried many times with your X account in the last hour. Try again in ${min} minute${min === 1 ? '' : 's'}; the card stays sealed and safe until then.`;
  }
  const known = Object.hasOwn(RELAYER_ERRORS, code) ? RELAYER_ERRORS[code] : null;
  if (known) return known;
  if (status === 0) return "Could not reach this site's claim service. Check your connection, then try again in a minute; the card stays sealed and safe.";
  if (status === 504) return RELAYER_ERRORS.near_timeout;
  if (status >= 500) return RELAYER_ERRORS.upstream_unavailable;
  const safe = /^[A-Za-z0-9_ ]{1,40}$/.test(code || '') ? code : 'unknown';
  return `The key network request failed (${safe}). Try again in a minute.`;
}

/** Shown once a key release runs well past its usual 7-10 s (claim.js getKey): a slow MPC answer can take a minute or more. */
export const KEY_STILL_WAITING = 'Still waiting for the key network. It can take a minute or more; keep this page open. ' +
  'The card stays sealed and safe while you wait.';

/**
 * A failed POST /api/near/claim whose key may still arrive: 'timeout' (the relayer stopped waiting, near_timeout, or the
 * edge cut the request, a bare 504) or 'dropped' (no HTTP status: this browser's connection dropped while it waited,
 * e.g. the phone locked or the visitor switched apps). Anything else is null: a plain relayer error.
 */
export function keyWaitKind(err) {
  if (!err?.status) return 'dropped';
  if (err.message === 'near_timeout' || (err.status === 504 && err.message === 'HTTP 504')) return 'timeout';
  return null;
}

/**
 * The message for a key release that may still arrive (keyWaitKind). `canRetry`: the page kept this sign-in and shows
 * "Try again", which asks for the same release again (the relayer re-reads it: no new sign-in); false once that sign-in
 * has run out.
 */
export function keyWaitText(kind, canRetry) {
  const what = kind === 'dropped'
    ? 'The connection to this site dropped or could not be made.'
    : 'The key network is taking longer than usual to answer.';
  return `${what} The card stays sealed and safe. ` + (canRetry
    ? 'Tap Try again and keep this page open while it works; it picks up the same request, with no new sign-in.'
    : 'Try again, and keep this page open while it works.');
}

/** The unsealed card link the send page hands out in "Send by message" mode: Zodl's gift.zodl.com form only. */
export function isGiftLink(link) {
  return typeof link === 'string' && /^https:\/\/gift\.zodl\.com\/#v=1&key=z[a-z0-9]+&height=[0-9]+(&|$)/.test(link);
}

/** Text for the native share sheet in "Send by message" mode. The link travels separately as `url`. */
export function bearerShareText() {
  return 'I sent you some ZEC (private Zcash). Copy this link, then in Zodl: Redeem Gift Card → Paste.';
}

/** ZEC decimal string -> zats (BigInt). Throws on a bad amount. */
export function zecToZats(zec) {
  const s = normAmount(zec) ?? (zec === '0' ? '0' : null);
  if (s === null) throw new Error(`bad amount ${JSON.stringify(zec)}`);
  const [w, f = ''] = s.split('.');
  return BigInt(w) * 100_000_000n + BigInt((f + '00000000').slice(0, 8));
}

/** zats (BigInt) -> shortest ZEC decimal string. */
export function zatsToZec(z) {
  const w = z / 100_000_000n;
  const f = (z % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return f ? `${w}.${f}` : `${w}`;
}

/** ZIP 324 fee reserve the funder adds on top of the face value (packages/card feeReserveZats). */
export const FEE_RESERVE_ZATS = 10_000n;

/** What to send from Zodl to fund a card of `amount` ZEC: face value + fee reserve. */
export function fundingAmount(amount) {
  return zatsToZec(zecToZats(amount) + FEE_RESERVE_ZATS);
}

/**
 * X's in-app viewer, by user agent (project CLAUDE.md: "Twitter for iPhone", "TwitterAndroid", "; wv)").
 * Feature probes are not used: passkey checks report "available" inside the viewer even though our site can't use them.
 */
export function inXViewer(ua) {
  return /Twitter for iPhone|Twitter for iPad|TwitterAndroid|; wv\)/.test(String(ua || ''));
}

export function isIOS(ua) {
  return /iPhone|iPad|iPod/.test(String(ua || ''));
}

/** iOS 17+ x-safari-https: / x-safari-http: schemes open a URL in Safari. Whether the fragment survives is a week-0 probe item. */
export function safariLink(href) {
  return /^https?:\/\//.test(href) ? 'x-safari-' + href : null;
}

/** Text of the reply the sender posts. Amount is hidden by default (design §0). */
export function replyText(handle, sealedLink) {
  const to = normHandle(handle);
  const lead = to ? `@${to} I sent you some ZEC (private Zcash).` : 'I sent you some ZEC (private Zcash).';
  return `${lead} Only your X account can claim it: ${sealedLink}`;
}

/** X compose intent. Opened only by a user tap. */
export function composeIntent(text) {
  return `https://x.com/intent/tweet?text=${encodeURIComponent(text)}`;
}

/** Turns a thrown error (SealError, fetch error, service {error}) into one line for the page. */
export function errorLine(e) {
  if (e && e.code) return `${e.message} (${e.code})`;
  return e && e.message ? e.message : String(e);
}

const BEARER_KEYS = new Set(['v', 'key', 'height', 'amount', 'desc']);

/**
 * A plain card link opened on our claim page: /c#v=1&key=<zgift…>&height=<n>[&amount=][&desc=] (FORMAT-v1 §1 and §7,
 * the same fragment as the gift.zodl.com link). Returns the canonical gift.zodl.com link to hand to the card module,
 * or null when the fragment is not a plain card (a sealed link, a sign-in return, anything else). Unknown keys are
 * refused, so a sealed link (v, n, h, r, s…) never matches.
 */
export function bearerLinkFromFragment(hash) {
  let m;
  try {
    m = parseFragment(hash);
  } catch {
    return null;
  }
  if (m.get('v') !== '1' || !/^z[a-z0-9]{10,200}$/.test(m.get('key') || '') || !/^[0-9]{1,10}$/.test(m.get('height') || '')) return null;
  if ([...m.keys()].some((k) => !BEARER_KEYS.has(k))) return null;
  return `https://gift.zodl.com/#${String(hash).replace(/^#/, '')}`;
}

/** The same card as a link to our own claim page (claimable in a browser, no app): <origin>/c#<gift fragment>. */
export function claimHereLink(origin, giftLink) {
  return `${origin}/c#${String(giftLink).split('#')[1] ?? ''}`;
}

/** One line for an engine progress event (packages/engine `Progress`). */
export function progressLine(p) {
  switch (p?.stage) {
    case 'connecting':
      return 'Connecting to the Zcash network…';
    case 'scanning':
      return `Checking blocks ${p.start}–${p.tip}: at ${p.height}`;
    case 'scanned':
      return `Checked up to block ${p.tip}.`;
    case 'proving':
      return 'Building the private transaction (the proof can take a minute)…';
    case 'proved':
      return 'Transaction built.';
    case 'broadcasting':
      return 'Sending it to the network…';
    case 'broadcast':
      return 'Sent.';
    default:
      return '';
  }
}

/** Which progress step an engine stage belongs to: scan, prove, send. */
export function progressStep(stage) {
  if (['connecting', 'scanning', 'scanned'].includes(stage)) return 'scan';
  if (['proving', 'proved'].includes(stage)) return 'prove';
  if (['broadcasting', 'broadcast'].includes(stage)) return 'send';
  return null;
}

/** The block height in a gRPC-web GetLatestBlock answer (lightwalletd BlockID: field 1 = height, varint), or null.
 *  Reads the first data frame (flag 0x00, 4-byte big-endian length); trailer frames (flag 0x80) are ignored. */
export function latestBlockHeight(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 5 || b[0] !== 0x00) return null;
  const len = ((b[1] << 24) >>> 0) + (b[2] << 16) + (b[3] << 8) + b[4];
  const msg = b.subarray(5, 5 + len);
  if (msg.length !== len) return null;
  for (let i = 0; i < msg.length; ) {
    const tag = msg[i++];
    if (tag === 0x08) {
      let v = 0, mul = 1;
      for (let k = 0; k < 8 && i < msg.length; k++) {
        const c = msg[i++];
        v += (c & 0x7f) * mul;
        if (!(c & 0x80)) return Number.isSafeInteger(v) && v > 0 ? v : null;
        mul *= 128;
      }
      return null;
    }
    if ((tag & 7) === 2) {
      // length-delimited field (the block hash): skip it
      let l = 0, mul = 1, c;
      do { c = msg[i++]; l += (c & 0x7f) * mul; mul *= 128; } while (c & 0x80 && i < msg.length);
      i += l;
    } else return null;
  }
  return null;
}

/** Card birthday from the chain tip: a few blocks back, so a reorg or a slow page cannot put it after the funding. */
export const TIP_BIRTHDAY_MARGIN = 5;

/** A card birthday height that is safely at or before the chain tip, estimated from the clock: NU7 activation
 *  (ZIP 259) as the anchor with a deliberately late anchor date, 25 s blocks after it (ZIP 218), minus ~3.5 days.
 *  Too early only makes scanning slower; too late would make wallets miss the funding note. Null if unknown. */
const HEIGHT_ANCHORS = {
  t: { height: 4465026, at: Date.parse('2026-10-08T00:00:00Z') },
  m: { height: 3543405, at: Date.parse('2026-11-07T00:00:00Z') },
};
export function safeBirthdayHeight(network, nowMs) {
  const a = HEIGHT_ANCHORS[network];
  if (!a || !(nowMs > a.at)) return a ? a.height : null;
  const est = a.height + Math.floor((nowMs - a.at) / 25000) - 12000;
  return Math.max(a.height, est);
}

/** Ceilings for a light-wallet server's claimed tip: the chain had not passed `height` at time `at`.
 *  m: NU7 activation (ZIP 259) on 2026-11-05, taken at the start of that day. t: the public testnet server's tip seen
 *  on 2026-12-04 (web/test/unit.test.mjs), taken at the start of that day in the earliest time zone. These are not the
 *  late HEIGHT_ANCHORS above: those make a floor, these a ceiling. The live testnet runs ahead of 25 s blocks
 *  (~30,000 blocks ahead of HEIGHT_ANCHORS.t by December), so the ceiling allows 20 s blocks plus TIP_SLACK_BLOCKS. */
const TIP_CEILINGS = {
  t: { height: 4693605, at: Date.parse('2026-12-04T00:00:00+14:00') },
  m: { height: 3543405, at: Date.parse('2026-11-05T00:00:00Z') },
};
const TIP_SLACK_BLOCKS = 3000;

/** The card birthday for a light-wallet server's claimed chain tip, or null when the tip cannot be right: above what
 *  the clock allows (a misreporting or hostile server would put the birthday after the funding, and wallets scanning
 *  from it would never see the money), or an unknown network. A null keeps the clock estimate, which is only slower.
 *  A tip a little too high cannot be caught from the clock: this refuses a gross error, not a small one. */
export function tipBirthday(network, tip, nowMs) {
  const c = TIP_CEILINGS[network];
  if (!c || !Number.isSafeInteger(tip) || tip <= TIP_BIRTHDAY_MARGIN) return null;
  const ceiling = c.height + Math.ceil(Math.max(0, nowMs - c.at) / 20000) + TIP_SLACK_BLOCKS;
  return tip <= ceiling ? tip - TIP_BIRTHDAY_MARGIN : null;
}
