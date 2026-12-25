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

// ---- X or Discord (FORMAT-v1 rev 10) ----
// An account travels as its account id: a bare number is an X account, `d<number>` a Discord one (packages/seal
// canonicalAccountId; services/attestor src/identity.js). The pages' sentences are written for X; on a Discord card or
// request common.js setPlatform passes every one of them through platformWords.

/** A canonical account id (an X id, or `d` + a Discord id), or null. */
export function normAccount(v) {
  const s = String(v ?? '').trim();
  if (!s.startsWith('d')) return normXId(s);
  return normXId(s.slice(1)) === s.slice(1) ? s : null;
}
/** 'd' for a Discord account id, else 'x'. */
export const platformOf = (id) => (String(id ?? '').startsWith('d') ? 'd' : 'x');
/** A handle as that platform writes them (display only, never a key). */
export const isHandleOf = (platform, h) => typeof h === 'string' && (platform === 'd' ? /^[a-z0-9._]{2,32}$/ : HANDLE_RE).test(h);
/** "X account #5678" or "Discord account #5678". */
export const accountText = (id) => (platformOf(id) === 'd' ? `Discord account #${String(id).slice(1)}` : `X account #${id}`);
/** Where a sign-in with that platform starts (services/attestor). */
export const oauthStartPath = (platform) => `/api/attestor/oauth/${platform === 'd' ? 'discord/' : ''}start`;
/** A sentence written for X, said for `platform`: the word X becomes Discord ("an X account" -> "a Discord account"). */
export function platformWords(text, platform) {
  if (platform !== 'd') return text;
  return String(text).replace(/\b([Aa])n X\b(?!-)/g, '$1 Discord').replace(/(?<![@\w.-])X(?![\w-])/g, 'Discord').replace(/\bx\.com\b/g, 'discord.com');
}

/** Smallest card face value, in ZEC. Found on regtest before ZIP 2009 (tests/regtest README): at or below 5,000 zats
 *  the claimant's wallet counted a note as uneconomic and showed 0. Under ZIP 2009 (testnet since 4,465,026) wallets
 *  use a 1,000-zat marginal fee, so the 5,000-zat floor is now a margin, kept so a card is worth claiming in any
 *  wallet. Pass it on (packages/engine `pass_on_face_zats`) uses the lower floor on purpose: it refuses only faces at
 *  or below the height's marginal fee, so a small card passed on a few times can get a face under 5,000 zats. That is
 *  fine: a card holds its face plus the 10,000-zat reserve, so its claimant's note (face + 8,000 under ZIP 2009) stays
 *  above any wallet's dust line. */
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

/** A send link's handle hint h= (FORMAT-v1 §6): exactly an X handle as X writes it (case kept, no @, no spaces), or
 *  null. Stricter than normHandle, which tidies what a person typed: a link value is taken as written or not at all. */
function hintHandle(v) {
  return typeof v === 'string' && HANDLE_RE.test(v) ? v : null;
}

/**
 * Reads the send link fragment (FORMAT-v1 §6): #to=<recipient id>&a=<amount>&from=<sender id>, or h=<handle> in place
 * of to= (the extension's hint when x.com shows no numeric id). A link with to= never uses h=, even when to= is invalid.
 * Invalid values are dropped (the page asks for them instead), never "repaired".
 */
export function parseSendFragment(hash) {
  let m;
  try {
    m = parseFragment(hash);
  } catch {
    return { to: null, amount: null, from: null, handle: null };
  }
  return {
    to: normXId(m.get('to')),
    amount: normAmount(m.get('a')),
    from: normXId(m.get('from')),
    handle: m.has('to') ? null : hintHandle(m.get('h')),
  };
}

/**
 * Which send mode the page opens in. A send link (#to= / #from= / a valid #h=, FORMAT-v1 §6) is the X flow ("x"), and
 * so is #mode=x (the landing page's Send ZEC, which offers sending to an X account); anything else opens in "Send by
 * message" ("bearer"), the default for private channels.
 */
export function sendModeFor(hash) {
  try {
    const m = parseFragment(hash);
    return m.has('to') || m.has('from') || hintHandle(m.get('h')) || m.get('mode') === 'x' ? 'x' : 'bearer';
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

/**
 * Whether the recipient needs an explicit "this is the person I mean" tick before the card is made (G2 review): a send
 * link's to= (FORMAT-v1 §6) can be written by anyone, and in production a numeric id is shown with no handle, so the
 * sender must look at the account first. Needed while the field still holds the link's id; a @handle the sender typed
 * (resolved to an account) or another id the sender typed is their own choice. `toValue` is the field as it stands.
 * The link's handle hint h= (`linkHandle`) is the same: needed while the field still names that handle (any case, as X
 * handles ignore case), since the link, not the sender, chose it.
 */
export function recipientNeedsConfirm({ toValue, linkTo = null, linkHandle = null }) {
  if (linkTo && normXId(toValue) === linkTo) return true;
  const h = normHandle(toValue);
  return !!linkHandle && !!h && h.toLowerCase() === linkHandle.toLowerCase();
}

/** The account's X profile by its number (no handle needed, and it follows renames): opened only by a user tap. */
export function xProfileLink(id) {
  const n = normXId(id);
  return n ? `https://x.com/i/user/${n}` : null;
}

/**
 * Null when this page may make or share a card, else why not (G2 review): only over https (or a local dev server on
 * this machine). Over plain http anyone on the network path can rewrite the page, and every link the page makes would
 * start with http:// too.
 */
export function insecurePageText(loc) {
  if (loc.protocol === 'https:') return null;
  if (loc.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(loc.hostname)) return null;
  return 'This page was opened over plain http://, which anyone on the network can change, so it does not make or pass ' +
    'on cards here. Open the same address with https:// at the start instead, then try again.';
}

/** Said where the browser refuses this site's storage (it can throw on any use): X sign-in needs it. */
export const STORAGE_BLOCKED_TEXT = 'This browser blocks storage for this site, which X sign-in needs: allow site data ' +
  'for this site, or use another browser.';

/** Claim page: the sealed link's from= is advisory (outside the envelope), so the From row names it with FROM_UNCHECKED under it. */
export function fromClaimText(from) {
  if (!from) return 'Not shown';
  return /^[0-9]+$/.test(from) ? `X account #${from}` : `@${from}`; // a Discord username of digits: rare, and only the link's word
}
/** The From row's second line for a sender only the link names. */
export const FROM_UNCHECKED = 'the link says, not checked';
/** The From row's second line once the sender proof verified (fromCheckedText). */
export const FROM_CHECKED = 'checked with X';

/** "testnet ZEC" on testnet and regtest, "ZEC" on mainnet ('m' or the engine's 'mainnet'): said after every amount. */
export function unitOf(network) {
  return network === 'm' || network === 'mainnet' ? 'ZEC' : 'testnet ZEC';
}

/** Send page: the recipient is the reclaim account too (a card to yourself; signing in fills the reclaim field). */
export const RECLAIM_IS_RECIPIENT_TEXT = 'The take-back account is the person you\'re sending to. Sending to yourself? Clear the take-back account.';

/** Send page, sender not signed in: what the claim page's From row will show (fromClaimText of the link's from=). */
export function unsignedSenderLine(from) {
  return from
    ? 'You\'re not signed in, so they see the sender only as "the link says".'
    : "You're not signed in and there's no take-back copy, so no sender is shown.";
}

// ---- sender checked with X (BACKLOG A2; FORMAT-v1 §2 key p) ----

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "11 Dec 2026" for unix seconds, in UTC (the same text on every device). */
export function dayText(unixSec) {
  const d = new Date(unixSec * 1000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * A checked handle as shown: lowercase. X handles are case-insensitive, so this is still the same account, and it
 * stops a lookalike such as @EIonMusk (capital I) passing for @elonmusk in a sans-serif font next to a green "checked".
 */
export const shownHandle = (h) => String(h).toLowerCase();

/** The From row once the link's sender proof verified (`who` from packages/seal verifySenderProof). */
export function fromCheckedText(who) {
  return `@${shownHandle(who.handle)} ✓`;
}

/**
 * The note under the fields once the sender is checked. Keyed by the account number: a handle can be renamed and
 * later taken by someone else, so the page says which account, and when X confirmed that it had this handle.
 * `version` is the link's v: only a v=2 link refuses to open once edited (its envelopes bind the fields); a v=1 link
 * opens anyway, and only loses the checked sender.
 */
export function senderCheckedNote(who, version, hasReclaim = false) {
  const h = shownHandle(who.handle);
  const edited = version === 2 ? " A link changed after it was made won't open." : ' An older link: if it was changed, its sender no longer shows as checked.';
  // A link with a take-back copy (s=) is also sealed to the account the sender chose for it. The proof binds that copy's
  // bytes, not whose it is, so the page does not say it is @h's (G2 review).
  const also = hasReclaim ? ", and the sender's take-back account" : '';
  return `@${h} was signed in with X as account #${String(who.xId).replace(/^d/, '')} when making this link (checked ${dayText(who.iat)}). ` +
    "Handles can change; account numbers don't. A checked sender doesn't mean the card was meant for you: only the " +
    `account it was sent to can open it${also}.${edited}`;
}

/**
 * The attestation mode a sender proof must carry for this key network: the pinned (real) gate holds the real
 * attestor's key; the dev server's mock gate and the regtest key service only ever see the mock attestor.
 */
export function senderProofMode(kn) {
  return kn.kind === 'near' && !kn.dev ? 'real' : 'mock';
}

/**
 * The checked sender of a parsed sealed link, or null. The proof must verify against one of the key network's
 * attestor keys (`kn.attestors`: pinned in js/near-constants.js; the dev server's mock gate brings its own). Nothing
 * from a server can add a key. `gateConfig` is the relayer's GET /config (the gate's own `config` view), used only as
 * a cross-check: if it names another gate, or the gate holds a key that is not pinned, the page is out of step with
 * the gate (a rotation the page has not shipped yet, or a relayer that lies), so nothing shows as checked. With no
 * config (relayer down), the pinned keys alone decide. A network with no attestor keys (regtest's key service) never
 * shows a checked sender. `verify` is packages/seal verifySenderProof (passed in: this file has no imports).
 */
export function senderFromGate(link, gateConfig, kn, verify) {
  const keys = Array.isArray(kn?.attestors) ? kn.attestors : [];
  if (!link?.proof || !keys.length) return null;
  if (gateConfig) {
    if (kn.kind === 'near' && gateConfig.gate !== kn.gate) return null;
    const k = gateConfig.attestor_public_key;
    if (k !== undefined && !keys.includes(k)) return null;
  }
  for (const key of keys) {
    const who = verify(link, key, senderProofMode(kn));
    if (who) return who;
  }
  return null;
}

// The send page's own words for a failed X sign-in (services/attestor /oauth/start?signin=1). Codes not here use the
// claim page's text (OAUTH_ERRORS below); a code neither knows is never shown raw. Every line ends by saying the card
// can be made without signing in, which is always a working next step.
const SEND_SIGNIN_ERRORS = {
  state_not_bound_to_browser: 'X sign-in did not come back to the browser it started in. That happens when X opens its ' +
    'own app: open this page in your browser (not inside the X app), sign in again, and finish in the same browser.',
  bad_state: 'X sign-in took more than 10 minutes, or the site restarted during it. Sign in again.',
  signin_expired: 'X sign-in took more than 10 minutes, or the site restarted during it. Sign in again.',
  internal: 'Something went wrong on our side while signing you in. Try again in a minute.',
  malformed: 'The page came back from X with an address it could not read. Sign in again.',
};
const SEND_WITHOUT_SIGNIN = ' You can also make the card without signing in: it works the same, only without "checked with X".';

/** One line for a failed sign-in on the send page: plain words, a next step, never a raw code. */
export function sendSignInErrorText(code) {
  if (Object.hasOwn(SEND_SIGNIN_ERRORS, code)) return SEND_SIGNIN_ERRORS[code] + SEND_WITHOUT_SIGNIN;
  if (Object.hasOwn(OAUTH_ERRORS, code)) return oauthErrorText(code) + SEND_WITHOUT_SIGNIN;
  return 'X sign-in did not finish. Sign in again.' + SEND_WITHOUT_SIGNIN;
}

/**
 * The send page, signed in: what this browser's sign-in can do. A sender session (the send page's own sign-in) only
 * marks links and ends within the hour. A full session (from opening a card on /c) lasts 30 days and also opens any
 * card sealed to this account on this browser, the reclaim copies of the cards made here included, so it says so.
 */
export function senderScopeText(s) {
  if (s.sender_only) return "This sign-in only adds your name to cards you make here, can't open any card, and ends within an hour.";
  const until = Number.isSafeInteger(s.expires) ? ` until ${dayText(s.expires)}` : '';
  return `Your sign-in lasts${until} on this browser. It also opens cards sent to this account, your take-back copies ` +
    'included: sign out when you are done if others use this device.';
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
export function amountBeforeOpenText(amount, network = null) {
  return amount ? `${amount} ${unitOf(network)}` : 'Shown when it opens';
}
/** The Amount row's second line before a sealed card opens ('' when the link states no amount). */
export function amountBeforeOpenLine(amount) {
  return amount ? 'the link says · checked when it opens' : '';
}

// ---- the card's state on the chain, and what a failed claim means (claim page, packages/engine) ----

/** Seconds per block (ZIP 218, NU7). Only for "about N min" wording; never for consensus decisions. */
export const BLOCK_SECONDS = 25;

/** "about 7 blocks (3 min)", at least 1 min. */
export function blocksWaitText(blocks) {
  const n = Math.max(1, Number(blocks) || 0);
  return `about ${n} block${n === 1 ? '' : 's'} (${Math.max(1, Math.ceil((n * BLOCK_SECONDS) / 60))} min)`;
}

/** " about 3 minutes ago" for a block `blocks` deep (25 s each); '' when unknown. */
function agoText(blocks) {
  if (!Number.isFinite(blocks) || blocks < 0) return '';
  const min = Math.round(((blocks + 1) * BLOCK_SECONDS) / 60);
  if (min < 2) return ' a minute ago';
  if (min < 90) return ` about ${min} minutes ago`;
  const h = Math.round(min / 60);
  return h < 48 ? ` about ${h} hours ago` : ` about ${Math.round(h / 24)} days ago`;
}

// ---- waits on the test network (H1 fix 9) ----
// Measured on public testnet (STATUS "Now", 2026-12-12): a shielded payment waits 8-11 minutes or more for its block, not
// the ~25 s of a mainnet block (ZIP 218). Only the test network's lines say so; mainnet keeps its own figures.

/** Whether a network code ('t') or the engine Summary's network name ('testnet') is the test network. */
export function isTestNetwork(network) {
  return network === 't' || network === 'testnet';
}
export const TESTNET_WAIT = 'on the test network it can take 10 minutes or more';

/**
 * Whether Zodl opens cards of `network` ('m'/'mainnet'; also the engine's names): the store app is main-network only and
 * no Zodl build opens testnet or regtest cards (H1-F3). A caller that does not pass the network (null) keeps the Zodl
 * wording, which is the main-network text.
 */
function zodlOpens(network) {
  return network == null || network === 'm' || network === 'mainnet';
}

/** Whole minutes from `sinceMs` to `nowMs` (the waiting row's "N so far" / "Sent N min ago"), null under one or unknown. */
function minutesSince(sinceMs, nowMs) {
  if (!Number.isFinite(sinceMs) || !Number.isFinite(nowMs)) return null;
  const m = Math.floor((nowMs - sinceMs) / 60_000);
  return m >= 1 ? m : null;
}

/** Older than this, the light-wallet server's newest block means the server is behind (blocks come every ~25 s). */
export const STALE_TIP_SECONDS = 15 * 60;

/**
 * Whether the light-wallet server looks behind the chain, from a scan summary: its tip is below the card's birthday
 * (whoever made the card saw a later block), or its newest block is over 15 minutes old. Returns
 * { minutes } (minutes = null when only the birthday shows it), or null when it looks current or nothing tells.
 */
export function serverBehind({ birthday, tip, tipTime } = {}, nowMs = Date.now()) {
  if (Number.isFinite(birthday) && Number.isFinite(tip) && birthday > tip) return { minutes: null };
  if (Number.isFinite(tipTime) && tipTime > 0 && nowMs / 1000 - tipTime > STALE_TIP_SECONDS) {
    return { minutes: Math.round((nowMs / 1000 - tipTime) / 60) };
  }
  return null;
}

/**
 * What a scan of the card means for the person holding it: { state, text, warn }.
 *  - 'claimed':  nothing left, and the scan saw the card's money leave it (spentZats > 0);
 *  - 'behind':   nothing seen, but the light-wallet server is behind the chain, so it may not see the money yet;
 *  - 'unfunded': nothing has arrived (the sender has not paid yet, or the payment is not in a block yet);
 *  - 'pending' / 'partial': money is there but (some of it) has fewer confirmations than a sweep needs;
 *  - 'ready':    all of it can be moved now.
 * `text` is the Amount row, `warn` the banner under it ('' for none). `stated` is the link's decimal ZEC string. The
 * other fields are the engine's Summary (packages/engine lib.rs); missing ones count as unknown. `keepable`: the reader
 * could have kept this card with their X account (a sealed card opened by its recipient), so 'claimed' names that place.
 */
export function cardChainState({
  stated, balanceZats, spendableZats, blocksToWait = 0, spentZats = 0, lastSpentHeight = null, tip, tipTime = null,
  birthday, minConfirmations = 10, keepable = false, network = null, unsupportedOrchardZats = 0,
} = {}, nowMs = Date.now()) {
  const bal = BigInt(balanceZats ?? 0);
  const spendable = BigInt(spendableZats ?? 0);
  const unit = unitOf(network);
  if (bal === 0n) {
    if (BigInt(spentZats ?? 0) > 0n) {
      const ago = Number.isFinite(lastSpentHeight) && Number.isFinite(tip) ? agoText(tip - lastSpentHeight) : '';
      // The balance leaves out money in the old Orchard pool, which a sweep here never moves: it may still be on the card.
      const orchard = BigInt(unsupportedOrchardZats ?? 0);
      const z = zatsToZec(orchard);
      return {
        state: 'claimed',
        text: orchard > 0n ? `The money has left this card${ago}, except ${z} ${unit} in the old Orchard pool.` : `The money has left this card${ago}.`,
        warn: (orchard > 0n
          ? `The ${z} ${unit} in the old Orchard pool stays on the card: this page can't move it${zodlOpens(network) ? ', but Zodl can' : ', and no wallet opens testnet cards yet'}. `
          : '') +
          `Claimed it yourself? It's in your wallet, or the new card link you were shown${keepable ? ', or Your kept cards' : ''}. ` +
          'If not, ask the sender.',
      };
    }
    const behind = serverBehind({ birthday, tip, tipTime }, nowMs);
    if (behind) {
      return {
        state: 'behind',
        text: `Our Zcash server is behind${behind.minutes ? ` (its newest block is ${behind.minutes} minutes old)` : ''}. Nothing has moved.`,
        warn: zodlOpens(network) ? 'Use Copy link for Zodl, or tap Check again in a few minutes.' : 'Tap Check again in a few minutes.',
      };
    }
    const confirmMin = Math.max(1, Math.ceil((Math.max(1, minConfirmations) * BLOCK_SECONDS) / 60));
    // One time on the screen (design Z2 recheck 2: "10 minutes or more" above the card and "about 5 minutes after it
    // shows up" in it read as two answers): the sentence above the card says what is there, the waiting row inside it
    // how long a payment takes to arrive and be ready to claim (`waitLine`).
    // One line in the waiting row on a phone and a Mac (design Z2 G6; test/layout.spec.mjs); Check again is the button
    // under it, and the row's title says what it waits for.
    return {
      state: 'unfunded',
      text: 'Not there yet',
      warn: `${stated ? `The link says ${stated} ${unit}. ` : ''}Nothing has arrived yet.`,
      waitLine: isTestNetwork(network)
        ? 'Testnet: 10+ min. If not, ask the sender.'
        : `About ${confirmMin + 1} min. If not, ask the sender.`,
    };
  }
  const wait = blocksToWait > 0 ? `in ${blocksWaitText(blocksToWait)}` : 'in a few minutes';
  let state = 'ready';
  let text = 'On the Zcash network. Ready to move.';
  if (spendable === 0n) {
    state = 'pending';
    text = `Not confirmed yet. Ready ${wait}.`;
  } else if (spendable < bal) {
    state = 'partial';
    text = `${zatsToZec(spendable)} ${unit} ready now, all of it ${wait}.`;
  }
  const warn = stated && bal < zecToZats(stated) ? `The link said ${stated} ${unit}; the card holds ${zatsToZec(bal)} ${unit}.` : '';
  return { state, text, warn };
}

/** The Amount row once the card is open and scanned: { text, warn } of cardChainState. */
export function amountOnChainText(args, nowMs = Date.now()) {
  const { text, warn } = cardChainState(args, nowMs);
  return { text, warn };
}

/**
 * Why "Send" / "Pass it on" will not sweep this scan, in words with a next step, or null when it can. A card with any
 * unconfirmed money is not swept at all: a sweep takes only confirmed notes, and the rest would stay on a card the page
 * had just called empty.
 */
export function sweepRefusalText(sum, nowMs = Date.now(), { sealed = false } = {}) {
  const st = cardChainState(sum, nowMs);
  if (st.state === 'claimed') return `This card was already claimed. ${st.warn}`;
  // The answer to every other refusal is to wait. On a sealed card that means waiting here: trying again from this page
  // is free, while each reopen of the link counts against the card's few opens an hour (relayer per-identity limit).
  const stay = sealed ? ` ${SEALED_STAY}` : '';
  if (st.state === 'behind') return `${st.text} ${st.warn}${stay}`;
  if (st.state === 'unfunded') return `Nothing has arrived on this card yet, so nothing moved. Tap Check again in a few minutes.${stay}`;
  const wait = sum.blocksToWait > 0 ? `in ${blocksWaitText(sum.blocksToWait)}` : 'in a few minutes';
  if (st.state === 'pending') return `Not confirmed yet, so nothing moved. Try again ${wait}.${stay}`;
  if (st.state === 'partial') {
    const pending = BigInt(sum.balanceZats) - BigInt(sum.spendableZats);
    return `${zatsToZec(pending)} of ${zatsToZec(BigInt(sum.balanceZats))} ${unitOf(sum.network)} isn't confirmed yet, so nothing moved. ` +
      `Try again ${wait}.${stay}`;
  }
  // All confirmed, but less than the claim's network fee (the engine's sweep is 0; only reachable by paying the card
  // address straight, as the send page refuses such small cards). Waiting does not help, so no "try again".
  if (sum.sweepZats != null && BigInt(sum.sweepZats) === 0n) {
    return "This card holds too little to pay a claim's fee. Nothing moved.";
  }
  return null;
}

/** Why to wait on this page rather than reopen a sealed card's link (sweepRefusalText). */
export const SEALED_STAY = 'Try again from this page; reopening the link uses one of its few opens an hour.';

// Zebra answers every mempool refusal with one code (-25), so the code says nothing; only these texts mean that
// another transaction already spends the card's money (zebra-rpc mempool errors; consensus double-spend errors).
const SPEND_CONFLICT_RE = /already spent|spent some of its inputs|nullifier|double.?spend|conflict/i;
const RATE_LIMIT_RE = /local_rate_limited|rate.?limit|resource.?exhausted|\b429\b|too many requests/i;

/**
 * The kind of an engine error ("<kind>: <message>", packages/engine): 'lost' (the broadcast's answer never came: it may
 * have gone out), 'conflict' (refused because another transaction spends the card's money), 'refused' (refused for
 * another reason: nothing went out), 'busy' (rate limited; a broadcast turned away never reached the node), 'chain'
 * (the server is on another network), 'unreachable' (any other server or scan failure), or 'user' (a message already
 * written for the person: link, address, funds…).
 */
export function engineErrorKind(message) {
  const m = String(message ?? '');
  // A broadcast the site's edge (or the server) refused for its rate limit never reached the node: busy, not lost.
  if (/^server: SendTransaction\b/.test(m)) return RATE_LIMIT_RE.test(m) ? 'busy' : 'lost';
  if (/^server: transaction rejected\b/.test(m)) return SPEND_CONFLICT_RE.test(m) ? 'conflict' : 'refused';
  if (/^(server|scan|chain): /.test(m) && RATE_LIMIT_RE.test(m)) return 'busy';
  if (/^chain: /.test(m)) return 'chain';
  if (/^(server|scan): /.test(m)) return 'unreachable';
  return 'user';
}

// The claim-here lines sit below the Copy link for Zodl button; the Amount row and its warning above it, with Check again
// (claim.html): nothing re-reads the amount by itself, and the way to read it again is Check again, never a button that
// moves money. No Zodl build opens a testnet card, so there the next step is only the one on this page (H1-F3).
const NEXT_ZODL = 'Try again in a minute, or use Copy link for Zodl above.';
const AMOUNT_NEXT = 'Use Copy link for Zodl below, or tap Check again in a minute.';
const nextStep = (network) => (zodlOpens(network) ? NEXT_ZODL : 'Try again in a minute.');
const amountNext = (network) => (zodlOpens(network) ? AMOUNT_NEXT : 'Tap Check again in a minute.');
// A server on another Zcash network: on a testnet card nothing else can move it, so the step is to come back.
const COME_BACK = 'keep the link and open it on this site again later.';

/**
 * Why the network refused a transaction, in words: ' because …', or '' for a reason with no written sentence (the node's
 * own words then go under "Technical details", engineErrorDetail; H1 fix 21).
 */
function refusalReason(m) {
  const said = m.replace(/^server: transaction rejected \(-?\d+\):\s*/, '').trim();
  if (/expir/i.test(said)) return ' because it expired before reaching a block';
  if (/mempool is disabled|behind|not synced|syncing/i.test(said)) return ' because its server is still catching up with the chain';
  if (/queue is full|mempool is full|full/i.test(said)) return ' because it is too busy just now';
  return '';
}

// The engine's address refusals (packages/engine ironwood_recipient) end with this way out, which only a main-network
// card has; on another network Pass it on is the way out on this page (H1-F3; a unit test checks the engine's words).
const VIA_ZODL = 'Or put the money in Zodl first (Copy link for Zodl, above), then send it on from there.';
const VIA_PASS_ON = 'Or use Pass it on: it moves the money into a new card link that you can send on.';

const SHIELDED_WALLETS = "Copy your wallet's shielded address instead (Zodl, Zingo, Zkool and Cake give one that works).";
// Named for the card's network, as the engine's own wrong-network line names "a regtest wallet".
const shieldedTestnet = (network) => `Copy your ${network === 'r' || network === 'regtest' ? 'regtest' : 'testnet'} wallet's shielded address instead.`;
/**
 * An engine error of kind 'user' in written words with one next step (H1 fix 21). 'recipient:' lines are written for the
 * person by the engine (packages/engine ironwood_recipient) and shown as they are; funds, build and link lines, and
 * anything with no kind (this page's own checks), get a sentence here, and their words go under "Technical details".
 */
function userErrorText(m, network) {
  const kind = m.match(/^(link|recipient|funds|build): /)?.[1] ?? null;
  const said = m.replace(/^(link|recipient|funds|build): /, '');
  if (kind === 'recipient') {
    // On testnet no Zodl build opens the card, so the engine's wallet list is narrowed to a testnet wallet (H1-F3 low).
    return zodlOpens(network) ? said : said.replace(VIA_ZODL, VIA_PASS_ON).replace(SHIELDED_WALLETS, shieldedTestnet(network));
  }
  if (kind === 'funds') {
    if (/not confirmed yet/.test(said)) return 'The money on this card is not confirmed yet, so nothing moved. Try again in a few minutes.';
    if (/Orchard/.test(said)) {
      return zodlOpens(network)
        ? 'This card holds only money in the old Orchard pool, which this page cannot move. Nothing moved. Use Copy link for Zodl above.'
        : 'This card holds only money in the old Orchard pool, which this page cannot move, and no wallet opens testnet cards ' +
          'yet. Nothing moved. Ask the sender: they can pay the card again from a wallet that sends to the Ironwood pool.';
    }
    if (/too little/.test(said)) return 'This card holds too little to pay the network fee of a claim, so nothing can be moved from it. Nothing moved.';
    return 'Nothing on this card can be moved right now: it was already claimed, or the money has not arrived yet. Nothing moved. Tap Check again in a few minutes, or ask the sender.';
  }
  if (kind === 'build') return 'This page could not build the transaction. Nothing moved: the money is still on this card. Reload the page and try again.';
  if (kind === 'link') return 'This page could not read the card in this link. Nothing moved. Ask the sender to send the link again, and copy the whole link.';
  return 'Something went wrong on this page. Nothing moved: the money is still on this card. Reload the page and try again.';
}

/**
 * The claim page's line for money on the card in the old Orchard pool, which the claim engine does not sweep (`zats`);
 * the rest of the card still moves. Zodl can take that part only on the main network (H1-F3).
 */
export function orchardPartText(zats, network = null) {
  const z = zatsToZec(BigInt(zats));
  return zodlOpens(network)
    ? `This card also holds ${z} ZEC in the old Orchard pool, which this page cannot move. Use Zodl for that part.`
    : `Another ${z} ZEC on the card is in the old Orchard pool and stays there: this page cannot move it, and no wallet ` +
      'opens testnet cards yet.';
}

/**
 * The raw words behind an engine error whose line does not quote them (userErrorText, a refusal with no written reason),
 * for a folded "Technical details"; '' when the line says it all.
 */
export function engineErrorDetail(message) {
  const m = String(message ?? '');
  const kind = engineErrorKind(m);
  if (kind === 'refused') return refusalReason(m) ? '' : m;
  if (kind === 'user') return /^recipient: /.test(m) ? '' : m;
  return '';
}

/** The claim page's line for a link it cannot read (H1 fix 20); the parser's words go under "Technical details". */
export const BAD_LINK_TEXT = "It's cut off or was changed. Ask the sender to send it again, and copy all of it.";

/**
 * One line for an engine error, with a next step, when nothing of this page's may have reached the network. The claim
 * flow adds what an earlier broadcast means (sweepFailureText); the Amount row uses `{ amountRow: true }`. `network` is the
 * card's ('m', 't', 'r' or the engine's names): only a main-network card is offered Zodl as a next step (H1-F3).
 */
export function engineErrorText(message, { amountRow = false, network = null } = {}) {
  const m = String(message ?? '');
  switch (engineErrorKind(m)) {
    case 'lost':
      return 'The Zcash network server did not confirm it received the transaction. It may still go through: wait a minute before trying again.';
    case 'conflict':
      return "This card's money is already being moved by another transaction (from an earlier visit to this page, the sender " +
        'taking it back, or someone else with the link). Nothing moved from this try. Wait a minute, then try again: once ' +
        'that transaction is in a block, this card shows as claimed.';
    case 'refused':
      return `The Zcash network refused this transaction${refusalReason(m)}. Nothing moved: the money is still on this card. Try again in a minute.`;
    case 'busy':
      return amountRow
        ? `could not read the Zcash network just now: this site's connection to it is busy. ${amountNext(network)}`
        : `This site's connection to the Zcash network is busy. Nothing moved. ${nextStep(network)}`;
    case 'chain':
      if (!zodlOpens(network)) {
        return amountRow
          ? `could not read the Zcash network: the server this site uses is on a different Zcash network. Nothing has moved: ${COME_BACK}`
          : `The Zcash network server this site uses is on a different Zcash network, so this page cannot move the card. Nothing moved: ${COME_BACK}`;
      }
      return amountRow
        ? 'could not read the Zcash network: the server this site uses is on a different Zcash network. Use Copy link for Zodl below.'
        : 'The Zcash network server this site uses is on a different Zcash network, so this page cannot move the card. Nothing moved. Use Copy link for Zodl above.';
    case 'unreachable':
      return amountRow
        ? `could not read the Zcash network just now. ${amountNext(network)}`
        : `Could not reach the Zcash network server just now. Nothing moved. ${nextStep(network)}`;
    default:
      return amountRow ? `could not read this card just now. ${amountNext(network)}` : userErrorText(m, network);
  }
}

/**
 * What the claim page says after a failed "Send" / "Pass it on", and whether the new card's panel must go. Returns
 * { text, hideNewCard }.
 *  - `mayHaveSent`: a sweep of this page reached the network and was not refused (its answer was lost, or it is still
 *    waiting for a block): then nothing may say "nothing moved", the new card's link must stay, and the page watches it.
 *    `sentKinds` are those sweeps' kinds: the money may be on its way where they sent it, not where this click aimed.
 *  - `newCard`: a pass-on card's link is on screen. Its link was saved before any move into it (two taps), and the
 *    next try moves the money into that same card, so it stays while the card can still be passed on; it goes only
 *    when the money is gone or being taken by another transaction (`cardGone`, a spend conflict, or an empty rescan).
 *  - `movedEarlier`: that card was restored from this browser, which started a move into it on an earlier visit that
 *    this page never saw end. The money may be in it, so it always stays, with its link.
 *  - `refusal`: the page's own reason not to sweep (sweepRefusalText), used when nothing went out; `cardGone` when that
 *    reason is that the card was already claimed.
 *  - `rescan`: a scan made right after a refused broadcast: an empty card there means another claim was confirmed.
 *  - `network`: the card's, for the next step (engineErrorText).
 */
export function sweepFailureText({
  message, kind, newCard = false, mayHaveSent = false, refusal = null, rescan = null, sentKinds = null, movedEarlier = false,
  cardGone = false, kept = false, network = null,
}) {
  const cls = refusal ? 'refusal' : engineErrorKind(message);
  if (mayHaveSent) {
    const kinds = new Set(sentKinds?.length ? sentKinds : [kind]);
    const where = kinds.size > 1 ? 'to your address or into the new card above'
      : kinds.has('pass') ? 'into the new card above' : kinds.has('keep') ? 'into the card kept with your X account' : 'to your address';
    const keep = newCard ? ' Keep the new card link above until this page shows the result: if the money moved, it is there.' : '';
    if (cls === 'lost') {
      return {
        text: `The Zcash network server did not confirm it received the transaction. It may still go through, with the money on its way ${where}. ` +
          `This page keeps checking and shows the result here: wait for it before trying again.${keep}`,
        hideNewCard: false,
      };
    }
    const why = cls === 'user' ? `${engineErrorText(message, { network })} ` : '';
    return {
      text: `${why}An earlier try from this page may already have moved the money ${where}. This page is checking the network for it and shows the result here.${keep}`,
      hideNewCard: false,
    };
  }
  const earlier = newCard && movedEarlier;
  const emptied = (cls === 'conflict' || cls === 'refused') && rescan && BigInt(rescan.balanceZats ?? 1) === 0n;
  const gone = cardGone || cls === 'conflict' || emptied;
  let text;
  if (emptied) {
    text = earlier
      ? 'The money on this card was already moved out: by the earlier move into the new card above, or by someone else. ' +
        'Nothing moved from this try. This card is now empty.'
      : 'Another claim of this card (the sender taking it back, or someone else with the link) was confirmed just before yours, ' +
        'so nothing moved from your side. This card is now empty.';
  } else {
    text = cls === 'refusal' ? refusal : engineErrorText(message, { network });
  }
  if (earlier) {
    text += ' This browser started moving the money into the new card above, on an earlier visit or in another tab: keep its link, because if that move went through, the money is there.';
  } else if (newCard && gone) {
    text += ' Nothing was moved into the new card that was shown, so do not send its link.';
  } else if (newCard && kind === 'pass') {
    text += ' Nothing has moved into the new card yet. Its link stays the same: the next try moves the money into it.';
  } else if (kind === 'keep' && kept && !gone) {
    text += ' The card kept with your X account stays listed (empty until the money moves): the next try moves the money into it.';
  }
  return { text, hideNewCard: newCard && gone && !earlier };
}

/** The line above the transaction id once a sweep is handed to the network: in a block (`confirmed`) or not yet. */
export function sentText({ kind, zec, confirmed = false, maybe = false, network = null }) {
  const amount = zec ? `${zec} ${unitOf(network)}` : 'The money';
  if (maybe) {
    const where = kind === 'pass' ? 'into the new card' : kind === 'keep' ? 'into the card kept with your X account' : 'to your address';
    return `Checking whether this transaction reached the network. If it did, ${zec ? amount : 'the money'} is on its way ${where}.`;
  }
  if (confirmed) {
    if (kind === 'pass') return `${amount} is in the new card. The old link is empty.`;
    if (kind === 'keep') return `${amount} is in the card kept with your X account. The sender can't take it back anymore.`;
    return `${amount} is in your wallet. This card is now empty.`;
  }
  if (kind === 'pass') return `${amount} is moving into the new card. Keep the old link until the first block.`;
  if (kind === 'keep') return `${amount} is moving into the card kept with your X account. Keep the old link until the first block.`;
  return `${amount} is on its way to your address. Keep this link until the first block.`;
}

/** The title over the confirmations line (watchLineText): what the watch is waiting for, or that it is done. */
export function watchTitleText({ confirmations = 0, failures = 0, wanted = 10 }) {
  if (!confirmations) return failures >= 3 ? 'Checking' : 'Waiting for the first block';
  return confirmations >= wanted ? 'Confirmed' : `${confirmations} of ${wanted} confirmations`;
}

/**
 * The confirmations line while the page watches a sweep. `failures` counts polls in a row that could not reach the
 * light-wallet server; from 3 on the line says so, and what to expect.
 */
export function watchLineText({ confirmations = 0, height = null, kind, failures = 0, wanted = 10, network = null, sinceMs = null }) {
  const pass = kind === 'pass';
  const down = failures >= 3;
  if (!confirmations) {
    if (!down && isTestNetwork(network)) {
      const ago = minutesSince(sinceMs, Date.now());
      return `Testnet: 10+ min.${ago ? ` Sent ${ago} min ago.` : ''}`; // one line in the waiting row (design Z2 G6)
    }
    if (!down) return 'About 25 seconds.';
    return "Can't reach the Zcash server; still trying. If it went out it shows " +
      `${pass ? 'on the new card' : 'in your wallet'} within 20 minutes.`;
  }
  const keep = kind === 'keep';
  if (confirmations >= wanted) {
    return `In block ${height}.${pass ? ' The new card can be claimed now.' : keep ? ' You can send it on now.' : ''}`;
  }
  return `In block ${height}.` + (down ? " Can't reach the Zcash server to count more; still trying." : '');
}

/** Another claim of the card is in a block, so the page's own sweep can never be. */
export function sweepDroppedText({ pass = false, keep = false, movedEarlier = false } = {}) {
  if (movedEarlier) {
    // The claim in a block may be the move into the new card that this browser started on an earlier visit or in another tab.
    return 'Another transaction moving this card\'s money was confirmed first, so the one from this visit was dropped. ' +
      'This browser started moving the money into the new card above, on an earlier visit or in another tab: keep its ' +
      'link, because if that move is the one that went through, the money is there.';
  }
  return 'Another claim of this card (the sender taking it back, or someone else with the link) was confirmed first. ' +
    `Your transaction was dropped, so nothing reached ${pass ? 'the new card: do not send its link' : keep ? 'the card kept with your X account (it stays listed, empty)' : 'your address'}.`;
}

/** The page's sweep passed its expiry height without being mined, and the card still holds the money. */
export function sweepExpiredText({ newCard = false } = {}) {
  return 'The transaction expired without going through. Nothing moved: the money is still on this card. Try again.' +
    (newCard ? ' The new card link above stays the same: a new try moves the money into it.' : '');
}

/**
 * The note under an opened sealed card about the other copy: the maker of a card keeps a way to claim it too, and the
 * first claim in a block wins. '' when there is nothing to add.
 */
export function raceNoteText({ role, hasSenderCopy }) {
  if (role === 'sender') return 'If they claim it at the same moment, the first claim in a block gets the money.';
  if (role === 'recipient' && hasSenderCopy) return 'The sender can still take it back until you claim it.';
  return '';
}

/**
 * The opened card's Details line on who a copied link lets take the money: anyone, for a plain card (the link is the
 * money); for a sealed card only its X account (and the sender's take-back account when the link carries that copy).
 */
export function redeemNoteText({ sealed, hasSenderCopy = false }) {
  if (!sealed) return 'Until you claim it, anyone with a copied link can take it.';
  return `A copied link opens only for this card's X account${hasSenderCopy ? " and the sender's take-back account" : ''}.`;
}

/**
 * The Amount row once the card is open but this page cannot read the chain (mainnet, or no light-wallet server).
 * Never fact: anyone can seal a fresh v=2 link with any amount; the binding only shows the link was not edited.
 * `version` is 1 or 2 for sealed links, 'bearer' for a plain card link.
 */
export function amountUncheckedText({ stated, version }) {
  if (!stated) return 'Your wallet shows it after you claim.';
  const note = version === 2 ? ' (not edited since it was made)' : version === 1 ? ' (an older link: not checked)' : '';
  return `The link says${note}. Your wallet shows the real amount.`;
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
  // Pushed out by more than 100 newer sign-ins from the same network (services/attestor src/oauth.js PendingStore).
  signin_crowded: 'Too many X sign-ins were started from your network at once, so this one was dropped. Try signing in again.',
  x_id_mismatch: 'X returned a different account than expected. Try signing in again.',
  // The per-IP minute at /oauth/start (it now returns here as #error=); the per-X-id hour at the callback has its own code.
  rate_limited: 'Too many sign-in attempts. Wait a few minutes, then try again.',
  xid_rate_limited: 'This X account was used to open cards many times in the last hour. Try again in an hour; the card stays sealed and safe.',
  // The per-X-id day (24 attestations, services/attestor DEFAULTS.perXIdDay): a day, not an hour.
  xid_daily_limited: 'This X account was used to open cards many times today. Try again tomorrow; the card stays sealed and safe.',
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
  // discord_denied, discord_error, …: the same failures at Discord (services/attestor src/discord.js).
  const discord = /^discord_([a-z_]+)$/.exec(code || '');
  if (discord && Object.hasOwn(OAUTH_ERRORS, `x_${discord[1]}`)) return platformWords(OAUTH_ERRORS[`x_${discord[1]}`], 'd');
  if (Object.hasOwn(OAUTH_ERRORS, code)) return OAUTH_ERRORS[code];
  const safe = /^[a-z0-9_]{1,40}$/.test(code || '') ? code : 'unknown';
  return `X sign-in failed. Try signing in again. (${safe})`;
}

// NEAR account id rules (same regex as packages/seal): 2..64 chars, lowercase alphanumeric parts joined by - _ or .
const NEAR_ACCOUNT_RE = /^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/;

/**
 * Which key network opens a sealed card of `network` (FORMAT-v1 §3): `{ kind: 'near', gate, mpk, attestors, dev }`
 * for t and m, `{ kind: 'keyservice' }` for r (the mock key service, its MPK from /api/keyservice/mpk).
 * GATE, MPK and the attestor keys come from `pinned` (js/near-constants.js). `devNear` (the dev server's /api/config
 * field, `{ t: { gate, mpk, attestors } }`) replaces them only when `devServer` is true, which only the running dev
 * server can make so (js/dev-flag.js); a static deploy ships false, so a backend serving /api/config can never swap the
 * master key or the attestor keys.
 */
export function keyNetworkFor(network, { pinned, devNear = null, devServer = false }) {
  if (network === 'r') return { kind: 'keyservice' };
  const p = Object.hasOwn(pinned, network) ? pinned[network] : null;
  if (!p) throw new Error(network === 'm' ? 'Mainnet cards are not available yet (testnet first).' : `unknown network ${network}`);
  const o = devServer && devNear && Object.hasOwn(devNear, network) ? devNear[network] : null;
  if (!o) return { kind: 'near', gate: p.gate, mpk: p.mpk, attestors: p.attestors ?? [], dev: false };
  if (!NEAR_ACCOUNT_RE.test(o.gate || '') || !/^[0-9a-f]{192}$/.test(o.mpk || '')) throw new Error('dev server sent a malformed NEAR override');
  const attestors = o.attestors ?? [];
  if (!Array.isArray(attestors) || attestors.length > 4 || !attestors.every((k) => /^[0-9a-f]{64}$/.test(k))) {
    throw new Error('dev server sent a malformed NEAR override');
  }
  return { kind: 'near', gate: o.gate, mpk: o.mpk, attestors, dev: true };
}

// The claim relayer's error codes (services/relayer README), in words. The card stays sealed in every case. None of these
// lines comes with a kept key, so the Try again button is not on screen with them: their retry advice names the control
// that is, "start again from the button above" (the X sign-in, "Open the card as …" for a returning visitor, or the mock
// sign-in; each brings a fresh sign-in proof). Never "try again" (the hidden button's label) and never "sign in again".
const AGAIN = 'start again from the button above';
const START_AGAIN = 'Start again from the button above';
const RELAYER_ERRORS = {
  attestation_expired: `Your sign-in ran out before the key network answered (it lasts 5 minutes). ${START_AGAIN}.`,
  attestation_ttl_too_long: `The sign-in checker's clock is ahead of the key network's. Wait a minute, then ${AGAIN}.`,
  bad_attestation: `The key network did not accept your sign-in. ${START_AGAIN}.`,
  bad_identity: `Your sign-in does not fit this card. ${START_AGAIN}.`,
  bad_app_public_key: 'This page sent the key network a request it could not read. Reload the page and start again.',
  bad_app_pk: 'This page sent the key network a request it could not read. Reload the page and start again.', // the regtest key service's name
  bad_expiry: `The key network could not read your sign-in. ${START_AGAIN}.`,
  invalid_json: 'This page sent a request the key network could not read. Reload it and start again.',
  // Per IP, per minute: shared networks (campus wifi, a phone carrier) share it, so it blames no one.
  rate_limited: `Too many tries from this network just now. Wait a minute, then ${AGAIN}; the card stays sealed and safe.`,
  // Per card and X account, per hour (relayer perIdentity); with retry_after_s the page says how long (relayerErrorText).
  identity_rate_limited: `This card has been tried many times with your X account in the last hour. Wait up to an hour, then ${AGAIN}; the card stays sealed and safe until then.`,
  daily_cap_reached: 'This site has opened as many cards today as it pays network fees for. Come back tomorrow; the card stays sealed and safe until then.',
  relayer_unfunded: "This site's claim service has run out of network fees. Come back later; the card stays sealed and safe until then.",
  near_timeout: `The key network took too long to answer. The card stays sealed and safe; ${AGAIN}.`,
  ckd_failed: `The key network did not answer this time. The card stays sealed and safe; ${AGAIN}.`,
  near_unavailable: `Could not reach the key network (NEAR). Wait a minute, then ${AGAIN}.`,
  near_failed: `The key network refused the request. Wait a minute, then ${AGAIN}.`,
  near_rejected: `The key network refused the request. Wait a minute, then ${AGAIN}.`,
  near_bad_response: `The key network sent an answer this page cannot read. Wait a minute, then ${AGAIN}.`,
  gas_too_low: "This site's claim service is misconfigured. Come back later.",
  internal: `This site's claim service had a problem. Wait a minute, then ${AGAIN}.`,
  upstream_unavailable: `This site's claim service is not answering right now. Wait a few minutes, then ${AGAIN}; the card stays sealed and safe.`,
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
    return `This card has been tried many times with your X account in the last hour. Wait ${min} minute${min === 1 ? '' : 's'}, then ${AGAIN}; the card stays sealed and safe until then.`;
  }
  const known = Object.hasOwn(RELAYER_ERRORS, code) ? RELAYER_ERRORS[code] : null;
  if (known) return known;
  if (status === 0) return `Could not reach this site's claim service. Check your connection, then ${AGAIN}; the card stays sealed and safe.`;
  if (status === 504) return RELAYER_ERRORS.near_timeout;
  if (status >= 500) return RELAYER_ERRORS.upstream_unavailable;
  const safe = /^[A-Za-z0-9_ ]{1,40}$/.test(code || '') ? code : 'unknown';
  return `The key network did not open the card this time (error code: ${safe}). Wait a minute, then ${AGAIN}.`;
}

/**
 * A failed /session/attest (the returning visitor's "Open the card as …") in plain words: never a raw code, never
 * "sign in again", and, like the relayer lines, it names the button on screen, not the hidden Try again.
 */
export function sessionErrorText(e) {
  if (e.message === 'xid_rate_limited') return `This X account was used to open cards many times in the last hour. Wait an hour, then ${AGAIN}; the card stays sealed and safe.`;
  if (e.message === 'xid_daily_limited') return `This X account was used to open cards many times today. Come back tomorrow, then ${AGAIN}; the card stays sealed and safe.`;
  if (e.message === 'rate_limited') return `Too many tries from this network just now. Wait a minute, then ${AGAIN}.`;
  if (e.status === undefined || e.status >= 500) return `Could not reach the sign-in checker just now. Wait a minute, then ${AGAIN}.`;
  return `Could not open the card with your sign-in on this browser. ${START_AGAIN}, or sign out and sign in with X.`;
}

/** Shown once a key release runs well past its usual 7-10 s (claim.js getKey): a slow MPC answer can take a minute or more. */
export const KEY_STILL_WAITING = 'Still unlocking. It can take a minute. Keep this page open.';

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
  const what = kind === 'dropped' ? 'The connection dropped.' : 'The key network is slow.';
  return `${what} The card stays sealed and safe. ` + (canRetry
    ? 'Tap Try again and keep this page open.'
    : 'Start again from the button above, and keep this page open.');
}

/** The unsealed card link the send page hands out in "Send by message" mode: Zodl's gift.zodl.com form only. */
export function isGiftLink(link) {
  return typeof link === 'string' && /^https:\/\/gift\.zodl\.com\/#v=1&key=z[a-z0-9]+&height=[0-9]+(&|$)/.test(link);
}

/**
 * Text for the native share sheet in "Send by message" mode. The link travels separately as `url`. No wallet named:
 * the store Zodl opens main-network cards only (H1 fix 3); which link a message carries is design decision D4. A card
 * of another network (`network` not 'm') gets the way it opens: no wallet takes it yet, so the recipient opens the same
 * link on this site (`host`), whose claim page reads the gift.zodl.com fragment as it is (H1-F3).
 */
export function bearerShareText({ network = null, host = null } = {}) {
  if (!zodlOpens(network) && host) {
    return `I sent you testnet ZEC (no value). To claim it, change gift.zodl.com/ in the link to ${host}/c and open it in your browser.`;
  }
  return "I sent you ZEC. Copy this link, then paste it in your Zcash wallet's Redeem Gift Card.";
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

// ---- funding a card from the send page (BACKLOG E2) ----

/** ZIP 321: no amount above 21,000,000 ZEC. */
const MAX_REQUEST_ZATS = 21_000_000n * 100_000_000n;

/**
 * ZIP 321 payment request for one payment of `zats` (BigInt or decimal string of zats) to `address`:
 * `zcash:<address>?amount=<decimal ZEC>`. Address in the path (ZIP 321: SHOULD for a single payment), amount with at
 * most 8 decimals and no trailing zeros, nothing else: no label, message or memo, so every parser that reads the
 * minimal form (Zodl's scanner, librustzcash `zip321`) reads it. Throws on an address outside the grammar
 * (`1*(ALPHA / DIGIT)`) or an amount that is not 1 zat … 21,000,000 ZEC.
 */
export function paymentRequest(address, zats) {
  if (!/^[A-Za-z0-9]+$/.test(String(address ?? ''))) throw new Error('payment request: bad address');
  const z = BigInt(zats);
  if (z <= 0n || z > MAX_REQUEST_ZATS) throw new Error('payment request: bad amount');
  return `zcash:${address}?amount=${zatsToZec(z)}`;
}

/** Notes the claim needs this many confirmations on (packages/engine DEFAULT_MIN_CONFIRMATIONS). */
export const FUNDED_CONFIRMATIONS = 10;

/**
 * What the send page says while it watches the card it asked to be funded, from a scan of the card (packages/engine
 * Summary) and what it asked for (`wantZats` = face value + fee reserve). The scan reads blocks only: a payment still
 * waiting for a block is invisible, and the text says so. Returns { state, text, warn, requestZats, done }:
 *  - 'waiting':  nothing on the card yet;
 *  - 'behind':   nothing seen, but the light-wallet server is behind the chain (serverBehind);
 *  - 'short':    money arrived, less than asked; `requestZats` is what is missing (the request asks for that now); the text
 *                says whether the face value itself is there, and (all confirmed) what a claim now gives (`sweepZats`);
 *  - 'seen':     enough arrived, in a block, with fewer confirmations than a claim needs;
 *  - 'funded':   enough, with the confirmations a claim needs (`done`: stop watching);
 *  - 'claimed':  nothing left and the scan saw the money leave: already claimed or taken back (`done`).
 * `requestZats` is null once enough has arrived (the request is hidden then, so nobody pays twice). `warn` names money
 * that reached the card in the old Orchard pool, which the claim page cannot move ('' for none).
 */
export function fundingState(sum, wantZats, nowMs = Date.now(), { sinceMs = null } = {}) {
  const want = BigInt(wantZats);
  const bal = BigInt(sum?.balanceZats ?? 0);
  const spendable = BigInt(sum?.spendableZats ?? 0);
  const minConf = Math.max(1, Number(sum?.minConfirmations) || FUNDED_CONFIRMATIONS);
  const orchard = BigInt(sum?.unsupportedOrchardZats ?? 0);
  const unit = unitOf(sum?.network);
  const warn = orchard > 0n
    ? `${zatsToZec(orchard)} ${unit} came in the old Orchard pool and can't be claimed here${zodlOpens(sum?.network) ? ' (Zodl can)' : ''}. ` +
      'Pay from a wallet that sends to Ironwood.'
    : '';
  const out = (state, text, requestZats, done = false) => ({ state, text, warn, requestZats, done });
  if (bal === 0n) {
    if (BigInt(sum?.spentZats ?? 0) > 0n) {
      return out('claimed', 'The money has left this card: claimed or taken back.', null, true);
    }
    const behind = serverBehind(sum ?? {}, nowMs);
    if (behind) {
      return out('behind', `Our Zcash server is behind${behind.minutes ? ` (its newest block is ${behind.minutes} minutes old)` : ''}. ` +
        'This page keeps checking.', want);
    }
    if (isTestNetwork(sum?.network)) {
      const so = minutesSince(sinceMs, nowMs);
      return out('waiting', `Testnet: 10+ min${so ? `, ${so} so far` : ''}. Don't pay twice.`, want); // one line in the row (Z2 G6)
    }
    return out('waiting', 'About a minute after your wallet sends it.', want);
  }
  const blocksLeft = Math.max(0, Number(sum?.blocksToWait) || 0);
  if (bal < want) {
    const missing = want - bal;
    // The ask keeps the full 10,000-zat fee reserve, but the claim pays the ZIP 2009 fee (2,000 zats for one note), so a
    // card paid its face value or a little more already gives the recipient about that. Say what the card holds, and what
    // a claim now would give (the engine's sweep after its actual fee; confirmed money only, so only once all of it is).
    const face = want > FEE_RESERVE_ZATS ? want - FEE_RESERVE_ZATS : 0n;
    const holds = bal < face ? 'Until then the card holds less than you entered.'
      : `The card already holds the ${zatsToZec(face)} ${unit} you entered; the rest is the claim's fee reserve.`;
    const sweep = BigInt(sum?.sweepZats ?? 0);
    const gets = spendable >= bal && sweep > 0n ? ` Claimed now, the recipient gets ${zatsToZec(sweep)} ${unit}.` : '';
    return out('short', `${zatsToZec(bal)} ${unit} arrived. Send the missing ${zatsToZec(missing)} ${unit} to the same address; ` +
      `the code now asks for it. ${holds}${gets}`, missing);
  }
  const more = bal > want ? ' (more than asked)' : '';
  if (spendable >= want) {
    return out('funded', `${zatsToZec(bal)} ${unit}${more} is on the card. It can be claimed now.`, null, true);
  }
  return out('seen', `${zatsToZec(bal)} ${unit}${more} arrived. Ready to claim in ${blocksWaitText(Math.max(1, blocksLeft))}.`, null);
}

/**
 * The send page's "Fund it" paragraph for a funding watch state (fundingState), or null to keep the page's own ask (send
 * the face value plus the fee reserve): what is true now, so nobody pays a card twice or pays the full amount again.
 */
export function fundStepText(state, requestZats = null, network = null) {
  switch (state) {
    case 'short':
      return `Send the missing ${zatsToZec(BigInt(requestZats))} ${unitOf(network)}.`;
    case 'seen':
      return 'Nothing more to send. Waiting for confirmations.'; // the heading says Payment seen
    case 'funded':
      return 'Nothing more to send.'; // the heading says Paid
    case 'claimed':
      return 'Nothing more to send. The money has moved out.';
    default:
      return null;
  }
}

/**
 * Whether a failed check of the card ends the funding watch: a server on another Zcash network ('chain') stays there, so
 * checking again would only repeat the same failure.
 */
export function fundingCheckStops(message) {
  return engineErrorKind(message) === 'chain';
}

/**
 * The line under the funding status when a check of the card failed (engine error message), with what happens next.
 * `network` is the card's: only a main-network card can be redeemed in Zodl (H1-F3).
 */
export function fundingCheckErrorText(message, { network = null } = {}) {
  if (fundingCheckStops(message)) {
    return "Our Zcash server is on another network, so this page stopped checking. A payment you sent is not affected" +
      (zodlOpens(network) ? '; the card can still be redeemed in Zodl.' : '; keep the card link and open it later.');
  }
  return engineErrorKind(message) === 'busy'
    ? "This site's connection to the Zcash network is busy right now. Retrying. A payment you sent is not affected."
    : "Can't reach the Zcash network right now. Retrying. A payment you sent is not affected.";
}

/**
 * SVG path data for a QR module matrix (rows of booleans, quiet zone included): one `M x y h1v1h-1z` square per dark
 * module, in module units, for a viewBox of `0 0 <size> <size>`.
 */
export function qrPathData(matrix) {
  let d = '';
  matrix.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) d += `M${x} ${y}h1v1h-1z`;
  }));
  return d;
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

/**
 * Said with the result when the recipient's @handle is not known (a numeric id with production lookup, which never
 * turns an id into a handle): the post then tags nobody, so X tells the recipient nothing (G2 review).
 */
export const UNTAGGED_POST_TEXT = "Only that X account can open it. X won't tell them, so send them the link too.";

/**
 * Text of the reply the sender posts. Amount is hidden by default (design §0). With no @handle known the post tags
 * nobody and every follower reads it, so it does not say "you" (H1 fix 4).
 */
export function replyText(handle, sealedLink) {
  const to = normHandle(handle);
  if (!to) return `ZEC for one X account (only that account can open it): ${sealedLink}`;
  return `@${to} I sent you ZEC. Only your X account can open it: ${sealedLink}`;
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
      return 'Connecting…';
    case 'scanning':
      return `Checking blocks ${p.start}–${p.tip}: at ${p.height}`;
    case 'scanned':
      return 'Checked.';
    case 'proving':
      return 'Building the private transaction (up to a minute)…';
    case 'proved':
      return 'Built.';
    case 'broadcasting':
      return 'Sending…';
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
 *  late HEIGHT_ANCHORS above: those make a floor, these a ceiling. `blockMs` is the fastest block pace the ceiling
 *  allows and `slack` the blocks added on top. Testnet runs ahead of its 25 s target (by block timestamps: ~21 s on
 *  average since 4,600,000, ~16.4 s from 4,693,605 on 12-04 to 4,736,437 at 2026-12-12 06:45Z), so a ceiling at 20 s
 *  from the 12-04 tip fell below the real tip within 8 days and every new card fell back to the clock estimate (~58,000
 *  blocks early, ~3 min scans). Testnet is now anchored at that 12-12 tip (it had not passed 4,736,600 at 06:45Z) with
 *  15 s blocks + 10,000; the slack covers the fastest stretch seen (12-11 02:59Z..12-12 00:38Z, around NU8 activation,
 *  6,557 blocks ahead of a 15 s pace). The ceiling sits ~10,000 blocks above the real tip today, ~25,000 (16.4 s pace)
 *  to ~60,000 (21 s) after 30 days and ~54,000 to ~158,000 after 90. A server claiming more than that is refused; less
 *  cannot be caught from the clock. If testnet runs faster than 15 s the real tip passes the ceiling: the daily smoke
 *  checks the live tip against it (tests/testnet/smoke.mjs) and fails with a step that names this re-anchor, filed
 *  as a site failure the day it happens. Weighed and not taken: a second light-wallet server or the claimed tip's block
 *  time as the check (a lying server can fake a compact block's time, a second server adds a dependency the page reaches
 *  only through our proxy, and either can be down); a constant with a daily check is the smaller part. Mainnet keeps to its
 *  25 s target (ZIP 218), so 20 s + 3,000 from NU7 activation stays. */
const TIP_CEILINGS = {
  t: { height: 4736600, at: Date.parse('2026-12-12T06:45:00Z'), blockMs: 15000, slack: 10000 },
  m: { height: 3543405, at: Date.parse('2026-11-05T00:00:00Z'), blockMs: 20000, slack: 3000 },
};

/** The card birthday for a light-wallet server's claimed chain tip, or null when the tip cannot be right: above what
 *  the clock allows (a misreporting or hostile server would put the birthday after the funding, and wallets scanning
 *  from it would never see the money), or an unknown network. A null keeps the clock estimate, which is only slower.
 *  A tip a little too high cannot be caught from the clock: this refuses a gross error, not a small one. */
export function tipBirthday(network, tip, nowMs) {
  const c = TIP_CEILINGS[network];
  if (!c || !Number.isSafeInteger(tip) || tip <= TIP_BIRTHDAY_MARGIN) return null;
  const ceiling = c.height + Math.ceil(Math.max(0, nowMs - c.at) / c.blockMs) + c.slack;
  return tip <= ceiling ? tip - TIP_BIRTHDAY_MARGIN : null;
}

// ---- short links (BACKLOG A3/A4, FORMAT-v1 §2.2; services/attestor src/drops.js) ----

/**
 * The short id the server files a sealed link's fragment under: base64url of the first 12 bytes of
 * SHA-256(utf8("zecdrop-drop-v1") || 0x00 || utf8(fragment)), 16 characters. The send page computes it itself, so a
 * short link it hands out points at exactly the link it made. Uses the platform's SHA-256 (WebCrypto).
 */
export async function dropId(fragment) {
  const bytes = new TextEncoder().encode(`zecdrop-drop-v1\0${fragment}`);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).subarray(0, 12);
  return btoa(String.fromCharCode(...h)).replace(/\+/g, '-').replace(/\//g, '_');
}

/** Words for a site's failure code: a known code's own words; 'HTTP <status>' (the site answered, with an error and no
 *  code the page knows) says so; anything else (no answer at all) is "the site did not answer". */
function failWhy(table, code) {
  if (Object.hasOwn(table, code)) return table[code];
  const m = /^HTTP (\d{3})$/.exec(String(code));
  return m ? `the site answered with an error (HTTP ${m[1]}); try again in a minute` : 'the site did not answer';
}

/**
 * The failure code to word for a postJSON error `e` (common.js): the site's own code when the page has words for it,
 * 'HTTP <status>' for any other answer (an error code the page does not know is still an answer), and 'unreachable'
 * when nothing answered (no status: the request failed, or timed out).
 */
export function siteFailCode(e) {
  if (!Number.isSafeInteger(e?.status)) return 'unreachable';
  const code = e.body?.error;
  return typeof code === 'string' && (Object.hasOwn(SHORT_FAILS, code) || Object.hasOwn(KEEP_FAILS, code)) ? code : `HTTP ${e.status}`;
}

const SHORT_FAILS = {
  drop_rate_limited: 'this browser made many links in the last hour',
  drop_daily_limit: 'the site made its most short links for today',
  store_full: 'the short-link store is full',
  mismatch: 'the site answered for another link',
  not_served: 'the short link did not open on this site',
};
/** Days the site keeps a short link, from the store's answer (POST /drops keep_days); null if it did not say clearly. */
export function keepDaysOf(v) {
  return Number.isSafeInteger(v) && v > 0 && v <= 36_500 ? v : null;
}
const keptFor = (days) => (days ? `for ${days} days` : 'for a limited time');

/** The line under the made card: a short link is kept a limited time, and only then leads to the reclaim copy. */
export function shortLinkNote(keepDays) {
  return keepDays ? `This short link lasts ${keepDays} days. The long link never expires.` : 'This short link lasts a limited time. The long link never expires.';
}

/**
 * "Post first, then fund", and why, true for this card: the long link posted carries the reclaim copy itself; a short
 * link reaches it only while the site keeps it (365 days by default, or until the store is lost), so the sender is
 * told to keep the long link or the backup; a card without a reclaim copy has only the backup.
 */
export function postFirstText({ reclaim, short, keepDays }) {
  if (!reclaim) {
    return 'Post first, then fund. This card has no reclaim copy: if nobody claims it, only the take-back link (step 3) gets the money back.' +
      (short ? ` The short link is kept on this site ${keptFor(keepDays)}; copy the long link below to keep the card longer.` : '');
  }
  if (!short) return "Post first, then fund: the post carries your sealed reclaim copy, so funded money can't be stranded if this page is closed.";
  return `Post first, then fund: ${keptFor(keepDays)} the short link also leads to your sealed reclaim copy, so funded money can't be ` +
    'stranded if this page is closed. To keep it longer, or in case this site loses it, copy the long link below or save the reclaim backup (step 3).';
}

/** Why there is no short link, then that the long link works the same (it never needs this site's store). */
export function shortLinkFailText(code) {
  const why = failWhy(SHORT_FAILS, code);
  return `No short link this time (${why}). The long link in Details works the same; X shows it without a preview.`;
}

// ---- "Keep it with my X account" (BACKLOG D4; services/attestor src/keeps.js) ----

/**
 * The id the site files a kept card's fragment under: base64url of the first 12 bytes of
 * SHA-256(utf8("zecdrop-keep-v1") || 0x00 || utf8(fragment)), 16 characters. The claim page checks the site's answer
 * against it before any money moves into the kept card.
 */
export async function keepId(fragment) {
  const bytes = new TextEncoder().encode(`zecdrop-keep-v1\0${fragment}`);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).subarray(0, 12);
  return btoa(String.fromCharCode(...h)).replace(/\+/g, '-').replace(/\//g, '_');
}

/**
 * A kept card's shape (packages/seal parseSealedLink output): v=2, the recipient's envelope only, no amount, sender or
 * proof. Keeping one again would only pay a second network fee to move the money between two cards of the same account,
 * so the claim page does not offer it.
 */
export function isKeptCard(link) {
  return !!link && link.version === 2 && !link.sender && link.amount === undefined && link.from === undefined && !link.proof;
}

const KEEP_FAILS = {
  no_session: 'your sign-in on this browser has ended (signed out elsewhere, or 30 days passed). Sign in with X again, then keep it',
  sender_only_session: "this browser's sign-in is the send page's one-hour sign-in, which cannot keep cards. Sign in with X again, then keep it",
  keeps_full_for_account: 'this X account already keeps the most cards this site holds for one account',
  store_full: "the site's store of kept cards is full",
  keep_rate_limited: 'this network kept many cards in the last hour. Try again in an hour',
  keep_account_daily_limit: 'this X account kept many cards today. Try again tomorrow',
  keep_daily_limit: 'the site kept its most cards for today. Try again tomorrow',
  rate_limited: 'too many requests from this network just now. Wait a minute and try again',
  keep_id_taken: 'the site already holds this exact card for another account',
  mismatch: 'the site answered for another card or another account',
  other_account: 'this browser is now signed in to another X account than the one that opened this card. Open the card ' +
    'again as the account you want to keep it with',
};

/** Why a keep did not happen, in words, and that nothing moved (the money moves only after the site has the card). */
export function keepErrorText(code) {
  const why = failWhy(KEEP_FAILS, code);
  return `Could not keep it with your X account: ${why}. Nothing moved: the money is still on this card. ` +
    'You can also send it to your address or pass it on.';
}

/** The line once the site holds the kept card (before or while the money moves into it). */
export function keptText({ xId, handle }) {
  const who = handle ? `@${shownHandle(handle)}` : accountText(xId);
  return `Kept with ${who}. Only that account can open it. Find it under Your kept cards.`;
}

/**
 * The kept screen's heading: "Kept with @bob", or "Kept with your X account" when the handle is not known. Never the
 * numeric id: a recent account's 18-19 digits are wider than the headline column and broke mid-number; the sub-line
 * (keptText) names it (design Z2 G7).
 */
export function keptTitleText({ handle } = {}) {
  return handle ? `Kept with @${shownHandle(handle)}` : 'Kept with your X account';
}

/**
 * One row of the kept-cards list: when it was kept (day and time, in this browser's time zone, so cards kept the same
 * day differ: design Z2 recheck), and on which network.
 */
export function keptRowText({ t, n }) {
  // The site is testnet: only a card of another network says which.
  const net = n === 't' ? '' : n === 'r' ? ' · regtest' : ' · mainnet';
  if (!Number.isSafeInteger(t)) return `Kept earlier${net}`;
  const d = new Date(t);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `Kept ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${hm}${net}`;
}

/**
 * What a kept-cards row leads with (design Z2 recheck: rows kept the same day must differ): the amount moved into the
 * card, when this browser kept it and so knows it (`z`, zats as a string), else '' (the row leads with its date).
 */
export function keptAmountText({ z, n }) {
  if (typeof z !== 'string' || !/^[1-9]\d{0,17}$/.test(z)) return '';
  return `${zatsToZec(BigInt(z))} ${unitOf(n)}`;
}

/**
 * A kept-cards row's two lines (design Z2 G7): the amount and then when it was kept, or, when this browser does not know
 * the amount, when it was kept and then where the amount shows. Never a bare "Card". One this browser emptied
 * (`emptied`) says so first: its old amount is no longer money. { title, sub }.
 */
export function keptRowLines({ t, n, z, local = false, emptied = false }) {
  const amount = keptAmountText({ z, n });
  const when = keptRowText({ t, n });
  const only = local ? ' · this browser only' : '';
  if (emptied) return { title: 'Empty now', sub: `${amount ? `Held ${amount} · ` : ''}${when}${only}` };
  return amount ? { title: amount, sub: `${when}${only}` } : { title: when, sub: `Amount shows when you open it${only}` };
}

/** "X account #1234" with no-break spaces, so the name never breaks across two lines (design Z2 G7). */
export function noBreakName(text) {
  return String(text).replace(/(X|Discord) account #/g, '$1\u00a0account\u00a0#');
}

// ---- time limits (a request or step that never answers must not leave a page waiting for minutes) ----
// One home for the pages' limits. The legitimate times they are set against are an EMULATION, not phones: the live site
// driven by tests/testnet/make-timing-live.mjs on one machine (Chromium at 390x844, cold cache, CPU slowed 4x, the network
// slowed with DevTools' profiles), SLOWEST_MAKE below. No real phone was available to measure on. A call past its limit
// fails as if nothing answered, which every caller already says in words.

/** Any site call by default (common.js getJSON/postJSON): the deployed proxy's own limit for /api/attestor/
 *  (deploy/envoy.yaml), so no answer the site can still give is cut. Calls with a reason to wait less or more pass their own. */
export const REQUEST_WAIT_MS = 30_000;
/** A site call inside "Make card" (session, X lookup, sender proof, regtest MPK): five times the slowest call measured
 *  (SLOWEST_MAKE.request), and twice the attestor's own 5 s limit on its X lookup (services/attestor/src/lookup.js), so a
 *  lookup the page gave up on has ended on the server (and is cached) before the next tap asks again. */
export const MAKE_REQUEST_WAIT_MS = 10_000;
/** /api/config: past this the page starts with the defaults instead of not starting at all. Five times SLOWEST_MAKE.request. */
export const CONFIG_WAIT_MS = 10_000;
/** Loading the card module (zcard.js + its 618 kB WASM) for "Make card" on the send page only: above the slowest load
 *  measured (SLOWEST_MAKE.cardModule, 1.7x). A load cut here goes on in the background: the next tap picks it up, not
 *  starts again. The claim page sets no limit on it: it loads while the key is released, and a limit firing after that
 *  would throw the released key away (a new sign-in, key release and NEAR transaction); with the 4 MB claim engine
 *  loading alongside it took 29.6 s there on the same Slow 3G emulation (independent check, 2026-12-12). */
export const CARD_MODULE_WAIT_MS = 30_000;
/** The key release (claim.js, POST /api/near/claim): usually 7-10 s, a slow one a minute or more. Above the relayer's 80 s
 *  budget and the proxy's 90 s (deploy/envoy.yaml), so a slow release still ends with the relayer's own near_timeout
 *  answer (kept for Try again); past this nothing answered, which keyWaitKind words and keeps the same way. */
export const NEAR_CLAIM_WAIT_MS = 100_000;

/**
 * The slowest legitimate times measured for "Make card", ms (DevTools' Slow 3G: 2 s latency, 400 kbit/s, CPU x4; RUNS
 * cold-cache runs on 2026-12-12, see the module note above): `make` tap to result in Post mode, signed out, numeric
 * recipient (the session read was done before the tap); `cardModule` the part of it spent loading the card module;
 * `request` the slowest single site call (any page). Other profiles, same runs: SPREAD.
 */
export const SLOWEST_MAKE = { make: 21_810, cardModule: 17_210, request: 2_050, runs: 8 };
// SPREAD, same script, Post mode / Send by message tap to result, min-max over the runs (cold cache, CPU x4 in all but none):
//   Slow 3G (8 runs): 21.7-21.8 s / 16.9 s, card module 17.1-17.2 s    3G (562.5 ms, 1.6 Mbit/s; 9 runs): 5.9-6.4 s / 4.5-4.9 s
//   slow 4G (150 ms, 1.6 Mbit/s; 7 runs): 4.4 s / 3.8 s                none (7 runs): 0.3-0.4 s / 0.1 s
// Emulation repeats itself to within 0.2 s, so this spread says little about real networks, whose times vary far more.

/**
 * The limit for a whole "Make card" (send.js MAKE_WAIT_MS), derived from the limits of its steps: when any ONE step
 * stalls, its own limit runs out and its own line names it before the whole make's does, even with every other step at
 * its slowest measured time. The two cases (TIP_WAIT_MS is the tip wait before the make, `slowest` = SLOWEST_MAKE):
 *   the card module stalls:  tip + CARD_MODULE_WAIT_MS + (make - cardModule) + 2 x request
 *                            (the handle lookup and the sender proof, which the measured make did not include)
 *   one site call stalls:    tip + MAKE_REQUEST_WAIT_MS + make + request   (the other of those two calls)
 * The larger, rounded up to whole 5 s. What is left for this limit alone: several slow steps in a row.
 */
export function makeWaitMs(tipWaitMs, slowest = SLOWEST_MAKE) {
  const card = CARD_MODULE_WAIT_MS + (slowest.make - slowest.cardModule) + 2 * slowest.request;
  const call = MAKE_REQUEST_WAIT_MS + slowest.make + slowest.request;
  return Math.ceil((tipWaitMs + Math.max(card, call)) / 5000) * 5000;
}

/** `p`, or a rejection with `timeout` set (and no `status`: nothing answered) once `ms` pass first. The work behind `p`
 *  is not stopped: a caller that gives up must make sure its late result changes nothing. */
export function within(p, ms, message = 'took too long') {
  let timer;
  const late = new Promise((_, no) => {
    timer = setTimeout(() => no(Object.assign(new Error(message), { timeout: true })), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * fetch and its JSON answer under one time limit (`ms`): past it the request is cancelled, also when only the body is
 * still arriving, and the promise rejects with an error that has `timeout` set and no `status` (nothing answered in
 * time; siteFailCode and keyWaitKind read it as no answer). Returns { r, body }; a body that is not JSON is {}.
 */
export async function fetchJSON(url, init, ms, fetchFn = globalThis.fetch) {
  // AbortController + setTimeout, not AbortSignal.timeout: that needs Safari 16, and these pages otherwise run from
  // Safari 15.4 (Object.hasOwn), including X's in-app viewer on iOS 15.
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetchFn(url, { ...init, signal: c.signal });
    const body = await r.json().catch((e) => {
      if (c.signal.aborted) throw e;
      return {};
    });
    return { r, body };
  } catch (e) {
    if (c.signal.aborted) throw Object.assign(new Error('the site took too long to answer'), { timeout: true });
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** The send page's line when "Make card" could not learn whether this browser is signed in with X (no answer, or an
 *  error answer): making the card anyway would silently leave out the sender proof of someone who is signed in. */
export const SENDER_CHECK_FAILED_TEXT = "Couldn't check your X sign-in (the site did not answer or is busy), so no card was made. Try again in a minute.";

/**
 * The send page's line over a made card once a form field changed (H1 fix 11): the card still asks for what it was made
 * with, so its pay buttons are off until Make card makes a new one.
 */
export function staleCardText(amount, network = null) {
  return `Out of date: this card is still for ${amount} ${unitOf(network)}. Go back and tap Make card for a new one.`;
}

/** What "Make card" asks before it replaces a card on the page (H1 fix 11), or null to replace it without asking. */
export function replaceCardQuestion({ copied, money }) {
  if (money) return 'Replace this card? It has money on it. Save its link first.';
  if (!copied) return "Replace this card? You haven't copied its link.";
  return null;
}

/** What "Make card" asks just before the card on the page goes, when money landed on it after replaceCardQuestion was answered. */
export const CARD_GOT_MONEY_QUESTION = 'This card just got money. Replace it anyway? Save its link first.';

/** The send page's line when the card module did not load within CARD_MODULE_WAIT_MS. */
export const CARD_MODULE_SLOW_TEXT = 'Making the card took too long. No card was made and no money moved. Tap Make card to try again.';

/** The send page's line when "Make card" ran past its time limit (send.js MAKE_WAIT_MS) or a step in it did. */
export const MAKE_SLOW_TEXT = 'Making the card took too long. No card was made and no money moved. Tap Make card to try again.';

// ---- one-tap requests: the confirm page /r (FORMAT-v1 §6.1; design docs/research/bot-design-2026-12.md 1.1, 1.3, 2.2, 3) ----

/** The signed request's domain tag (services/bot/src/request.js REQUEST_TAG). */
export const REQUEST_TAG = 'zecdrop-request-v1';
const REQUEST_KEYS = ['v', 'n', 'p', 'from', 'to', 'h', 'a', 'u', 'e', 'sig'];
const REQUEST_NETS = ['t', 'r']; // mainnet waits on the near/mpc answer (project CLAUDE.md)
const REQ_ZEC_RE = /^(0|[1-9][0-9]{0,7})(\.[0-9]{0,7}[1-9])?$/;
const REQ_USD_RE = /^(0|[1-9][0-9]{0,7})(\.[0-9]?[1-9])?$/;
const REQ_EXP_RE = /^[1-9][0-9]{0,10}$/;
const REQ_SIG_RE = /^[A-Za-z0-9_-]{86}$/;

function b64urlBytes(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function bytesB64url(b) {
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The bot's signed request (the /r link's fragment), parsed exactly as the bot and the attestor parse it: keys v, n, p,
 * from, to, [h], a, u, e, sig in that order, each once, canonical values (ids canonical decimal below 2^64 and from ≠ to;
 * zec amounts up to 8 decimals, usd up to 2, no trailing zeros; e unix seconds). Returns { fields, sig, req } or null.
 * `fields` is the signed text; `req` = { n, p, from, to, h, a, u, e }. Nothing in it is trusted until verifyBotRequest.
 */
export function parseBotRequest(hash) {
  const frag = String(hash ?? '').replace(/^#/, '');
  if (!frag || frag.length > 512) return null;
  const m = new Map();
  for (const kv of frag.split('&')) {
    const i = kv.indexOf('=');
    if (i <= 0) return null;
    const k = kv.slice(0, i);
    if (!REQUEST_KEYS.includes(k) || m.has(k)) return null;
    m.set(k, kv.slice(i + 1));
  }
  const o = Object.fromEntries(m);
  if (o.v !== '1' || !REQ_SIG_RE.test(o.sig ?? '') || !REQUEST_NETS.includes(o.n)) return null;
  if (!normAccount(o.p) || normAccount(o.p) !== o.p || normAccount(o.from) !== o.from || normAccount(o.to) !== o.to || o.from === o.to) return null;
  // One platform per request (rev 10): a Discord one has d<id> in p (the /zec command's id), from and to.
  const platform = platformOf(o.p);
  if (platformOf(o.from) !== platform || platformOf(o.to) !== platform) return null;
  if (o.h !== undefined && !isHandleOf(platform, o.h)) return null;
  if (!(o.u === 'zec' ? REQ_ZEC_RE : o.u === 'usd' ? REQ_USD_RE : null)?.test(o.a ?? '')) return null;
  if (!REQ_EXP_RE.test(o.e ?? '') || !Number.isSafeInteger(Number(o.e))) return null;
  const fields = `v=1&n=${o.n}&p=${o.p}&from=${o.from}&to=${o.to}${o.h !== undefined ? `&h=${o.h}` : ''}&a=${o.a}&u=${o.u}&e=${o.e}`;
  if (`${fields}&sig=${o.sig}` !== frag) return null; // the keys' order, nothing extra
  let sig;
  try {
    sig = b64urlBytes(o.sig);
  } catch {
    return null;
  }
  if (sig.length !== 64 || bytesB64url(sig) !== o.sig) return null;
  return { fields, sig, req: { n: o.n, p: o.p, from: o.from, to: o.to, h: o.h ?? null, a: o.a, u: o.u, e: Number(o.e) } };
}

/** The bytes the bot signs: utf8(REQUEST_TAG) || 0x00 || utf8(fields). */
export function botRequestMessage(fields) {
  return new TextEncoder().encode(`${REQUEST_TAG}\0${fields}`);
}

/**
 * The request when the fragment parses and its Ed25519 signature (RFC 8032) verifies against one of `keysHex` (the
 * pinned bot keys, js/bot-constants.js), else null. Verification is the platform's own WebCrypto Ed25519 (no library of
 * ours): a browser without it gets null, and the page falls back to the send page, which needs the "this is who I mean" tick.
 */
export async function verifyBotRequest(hash, keysHex, subtle = globalThis.crypto?.subtle) {
  const p = parseBotRequest(hash);
  if (!p || !subtle || !Array.isArray(keysHex)) return null;
  const msg = botRequestMessage(p.fields);
  for (const k of keysHex) {
    if (!/^[0-9a-f]{64}$/.test(String(k))) continue;
    try {
      const key = await subtle.importKey('raw', Uint8Array.from(k.match(/../g), (h) => parseInt(h, 16)), { name: 'Ed25519' }, false, ['verify']);
      if (await subtle.verify({ name: 'Ed25519' }, key, p.sig, msg)) return p.req;
    } catch {
      // no Ed25519 in this browser, or a key it refuses: not verified
    }
  }
  return null;
}

/** The pinned bot keys for `network`: pinned (js/bot-constants.js), or the dev bot stand-in's only from the dev server. */
export function botKeysFor(network, { pinned, devBotKeys = null, devServer = false }) {
  if (devServer && devBotKeys && Object.hasOwn(devBotKeys, network)) {
    const k = devBotKeys[network];
    return Array.isArray(k) && k.length <= 4 && k.every((x) => /^[0-9a-f]{64}$/.test(x)) ? k : [];
  }
  return Object.hasOwn(pinned, network) ? [...pinned[network]] : [];
}

/** The post id in a /r/<post id> path, '' for a path without one (the static host may have dropped it), null for a bad one. */
export function requestPathId(pathname) {
  const m = /^\/r\/([^/]*)$/.exec(String(pathname ?? ''));
  if (!m) return '';
  return normAccount(m[1]) === m[1] ? m[1] : null;
}

/**
 * Where an unsigned, forged or expired request goes: today's send page with the link's values prefilled as a plain send
 * link (FORMAT-v1 §6), so the recipient taken from it needs the "Yes, this is who I mean" tick. Only values that parse
 * go over; a USD amount does not (the send page takes ZEC only). `frag` is the raw fragment, signed or not.
 */
export function requestFallbackLink(frag) {
  let m;
  try {
    m = parseFragment(frag);
  } catch {
    return '/s';
  }
  const parts = [];
  if (normXId(m.get('to')) === m.get('to')) parts.push(`to=${m.get('to')}`);
  if (m.get('u') === 'zec' && normAmount(m.get('a')) === m.get('a')) parts.push(`a=${m.get('a')}`);
  if (normXId(m.get('from')) === m.get('from') && m.get('from') !== m.get('to')) parts.push(`from=${m.get('from')}`);
  return parts.length ? `/s#${parts.join('&')}` : '/s';
}

/** "@bob" for the request's handle, else "X account #5678" (no-break spaces). */
export function requestName(req) {
  return req.h ? `@${req.h}` : noBreakName(accountText(req.to));
}

/** A price as the attestor sends it ("729.6000") -> ten-thousandths of a dollar (BigInt), or null. */
export function priceUnits(usdPerZec) {
  const m = /^(0|[1-9][0-9]{0,8})(?:\.([0-9]{1,4}))?$/.exec(String(usdPerZec ?? ''));
  if (!m) return null;
  const v = BigInt(m[1]) * 10_000n + BigInt((m[2] ?? '').padEnd(4, '0'));
  return v > 0n ? v : null;
}

/** A canonical USD amount ("10", "10.5") -> cents (BigInt). */
export function usdCents(usd) {
  const [w, f = ''] = String(usd).split('.');
  return BigInt(w) * 100n + BigInt((f + '00').slice(0, 2));
}

/** USD cents at a price (priceUnits) -> zats, rounded to the nearest zat. */
export function usdToZats(cents, price) {
  const num = BigInt(cents) * 10_000_000_000n; // cents/100 $ / (price/1e4 $/ZEC) * 1e8 zats/ZEC
  const den = BigInt(price);
  return (num * 2n + den) / (2n * den);
}

/** zats at a price (priceUnits) -> cents, rounded to the nearest cent. */
export function zatsToCents(zats, price) {
  const num = BigInt(zats) * BigInt(price);
  return (num * 2n + 10_000_000_000n) / 20_000_000_000n;
}

/** "$10", "$10.50", "$1,250.05"; "under $0.01" for a positive amount that rounds to 0. `zats` only says it was positive. */
export function centsText(cents, { positive = false } = {}) {
  const c = BigInt(cents);
  if (c === 0n && positive) return 'under $0.01';
  const d = (c / 100n).toLocaleString('en-US');
  const r = c % 100n;
  return r === 0n ? `$${d}` : `$${d}.${String(r).padStart(2, '0')}`;
}

/** A price (priceUnits) as "$729.60". */
export function priceText(price) {
  const cents = (BigInt(price) + 50n) / 100n;
  return `$${(cents / 100n).toLocaleString('en-US')}.${String(cents % 100n).padStart(2, '0')}`;
}

/** Whether `now` is more than 1% away from `first` (both priceUnits): the confirm page shows such a move before a tap (design 3.4). */
export function priceMoved(first, now) {
  const a = BigInt(first);
  const b = BigInt(now);
  const d = a > b ? a - b : b - a;
  return d * 100n > a;
}

/** The balance of kept cards scanned together (engine summaries): settled and unsettled money, the longest wait, the tip. */
export function joinSummaries(list) {
  const add = (k) => list.reduce((n, s) => n + BigInt(s[k] ?? 0), 0n);
  return { spendableZats: add('spendableZats'), pendingZats: add('pendingZats'), blocksToWait: Math.max(...list.map((s) => Number(s.blocksToWait) || 0)), tip: list[0].tip };
}

/**
 * How the sender's kept balance pays a request (design 3.1, 3.2), from a scan of the kept cards and the two fees the
 * engine quotes for these cards' notes: `feeChange` (to @bob + a change card) and `feeNoChange` (to @bob only). All BigInt
 * zats; `want` is @bob's output (face + reserve). Returns { kind, keptZats, gapZats, changeZats }:
 *  - 'covered': the balance pays it all; change goes to a fresh kept card (changeZats, 0 allowed). When the balance
 *    covers @bob with no change output but not with one (a 1,000-zat band), @bob's output takes the rest (keptZats >
 *    want, changeZats null): a change card for less than its own fee is worth nothing;
 *  - 'settling': confirmed money alone is short, with the unconfirmed part it would cover: wait (blocksToWait);
 *  - 'short': the balance pays keptZats (all of it, less the fee) into @bob's card, and gapZats comes from a wallet;
 *  - 'none': nothing to pay from: the whole want comes from a wallet.
 */
export function keptPlan({ spendable, pending = 0n, want, feeChange, feeNoChange }) {
  const s = BigInt(spendable);
  const w = BigInt(want);
  if (s > 0n && s >= w + BigInt(feeChange)) return { kind: 'covered', keptZats: w, gapZats: 0n, changeZats: s - w - BigInt(feeChange) };
  if (s > 0n && s >= w + BigInt(feeNoChange)) return { kind: 'covered', keptZats: s - BigInt(feeNoChange), gapZats: 0n, changeZats: null };
  if (BigInt(pending) > 0n && s + BigInt(pending) >= w + BigInt(feeChange)) return { kind: 'settling', keptZats: 0n, gapZats: w, changeZats: null };
  const part = s - BigInt(feeNoChange);
  if (s > 0n && part > 0n) return { kind: 'short', keptZats: part, gapZats: w - part, changeZats: null };
  return { kind: 'none', keptZats: 0n, gapZats: w, changeZats: null };
}

/** "Your balance is settling, about 3 min." for blocks still to wait (25 s blocks, ZIP 218). */
export function settlingText(blocks) {
  const n = Math.max(1, Number(blocks) || 0);
  return `Your balance is settling, about ${Math.max(1, Math.ceil((n * BLOCK_SECONDS) / 60))} min. New money needs 10 blocks before it can be sent again.`;
}

/** Above the sender's own day limit (design 2.2: $50 a day by default), the page asks them to type the recipient. */
export const STEP_UP_CENTS = 5_000n;
/** Whether this send needs the step-up: today's sends from this browser plus this one pass the limit. Unknown value: yes. */
export function stepUpNeeded({ todayCents = 0n, thisCents = null, limitCents = STEP_UP_CENTS }) {
  if (thisCents === null) return true;
  return BigInt(todayCents) + BigInt(thisCents) > BigInt(limitCents);
}

/** Whether what the sender typed names the request's recipient: the handle (any case, @ optional), or the id with none. */
export function stepUpMatches(typed, req) {
  const t = String(typed ?? '').trim();
  if (req.h) return t.replace(/^@/, '').toLowerCase() === req.h.toLowerCase();
  return normXId(t.replace(/^#/, '')) === req.to.replace(/^d/, '');
}

/** X compose intent replying to post `inReplyTo` (the sender's post: "Tell @bob in this thread"). Opened only by a tap. */
export function composeReplyIntent(text, inReplyTo) {
  return `https://x.com/intent/tweet?in_reply_to=${encodeURIComponent(inReplyTo)}&text=${encodeURIComponent(text)}`;
}

/** The top-up watch on /k ("Add to my ZecDrop balance"), from a scan of the fresh kept card: { state, text, done }. */
export function topUpState(sum) {
  const bal = BigInt(sum?.balanceZats ?? 0);
  const spendable = BigInt(sum?.spendableZats ?? 0);
  const unit = unitOf(sum?.network);
  if (bal === 0n) return { state: 'waiting', text: isTestNetwork(sum?.network) ? 'Testnet: 10+ min after your wallet sends it.' : 'About a minute after your wallet sends it.', done: false };
  if (spendable >= bal) return { state: 'funded', text: `${zatsToZec(bal)} ${unit} is in your balance.`, done: true };
  return { state: 'seen', text: `${zatsToZec(bal)} ${unit} arrived. Ready to send in ${blocksWaitText(Math.max(1, Number(sum?.blocksToWait) || 1))}.`, done: false };
}

/** ZIP 321 request for an address with no amount (a top-up: any amount), `zcash:<address>`. */
export function addressRequest(address) {
  if (!/^[A-Za-z0-9]+$/.test(String(address ?? ''))) throw new Error('payment request: bad address');
  return `zcash:${address}`;
}
