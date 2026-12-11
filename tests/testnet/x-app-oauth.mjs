// Watch for the day X's iOS app takes over OAuth authorize (BACKLOG B4). Used by smoke.mjs; pure apart from the fetch.
//
// Why: our "Sign in with X" sends the browser to https://x.com/i/oauth2/authorize. While X's apple-app-site-association
// file excludes that path for the production iOS apps, iOS keeps it in the browser (sign in to X there, password or
// passkey). The day a production app lists it, iOS opens the signed-in X app instead (one tap, no password), which
// changes the sign-in design. On 2026-12-12 only an internal dogfood build claimed it.
//
// Rules evaluated as iOS does (Apple, "Supporting associated domains" / applinks components): per app, the first
// component whose path, query and fragment patterns match the URL decides, and `exclude: true` means "not this app".
// `*` matches any run of characters, `?` one character. A detail with `components` ignores its legacy `paths`; legacy
// `paths` use a "NOT " prefix for excludes and match the path only.
//
// This is a notice, never a failure of our site: a fetch that fails, times out or returns something unreadable gives
// state "unchecked" and no notice (only a long run of unchecked days becomes a notice, so the watch cannot die silently).

export const AASA_URL = 'https://x.com/.well-known/apple-app-site-association';
// Production iOS app ids, from the task that set up this watch. Anything else (dogfood, mac catalyst) is ignored.
export const PRODUCTION_APP = /^(8248RGMF2D\.com\.atebits\.Tweetie2|N66CZ3Y3BX\.com\.twitter\..+)$/;
// The shape of the URL our attestor redirects to (services/attestor/src/oauth.js, buildAuthorizeUrl). Values are placeholders;
// only the path and the parameter names matter to the rules.
export const AUTHORIZE_URL =
  'https://x.com/i/oauth2/authorize?response_type=code&client_id=c&redirect_uri=https%3A%2F%2Fzecdrop.ships.sh%2Fapi%2Fattestor%2Foauth%2Fcallback&scope=users.read%20tweet.read&state=s&code_challenge=c&code_challenge_method=S256';
export const UNCHECKED_STREAK_NOTICE = 7; // runs in a row (the smoke runs daily): a week without a readable file

function globRe(pattern, caseSensitive) {
  const body = String(pattern)
    .split('')
    .map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[.+^${}()|[\]\\/]/g, '\\$&')))
    .join('');
  return new RegExp(`^${body}$`, caseSensitive ? 's' : 'si');
}

const matches = (pattern, value, cs) => pattern === undefined || globRe(pattern, cs).test(value);

function componentMatches(c, url, cs) {
  const sens = c.caseSensitive === undefined ? cs : c.caseSensitive !== false;
  if (!matches(c['/'], url.pathname, sens)) return false;
  if (!matches(c['#'], url.hash.replace(/^#/, ''), sens)) return false;
  const q = c['?'];
  if (q === undefined) return true;
  if (typeof q === 'string') return matches(q, url.search.replace(/^\?/, ''), sens);
  if (q && typeof q === 'object') {
    return Object.entries(q).every(([k, v]) => url.searchParams.has(k) && matches(v, url.searchParams.get(k), sens));
  }
  return false;
}

// true = this detail sends the URL to its apps, false = excluded or not listed.
function detailClaims(detail, url, cs) {
  if (Array.isArray(detail.components)) {
    for (const c of detail.components) {
      if (c && typeof c === 'object' && componentMatches(c, url, cs)) return c.exclude !== true;
    }
    return false;
  }
  for (const p of Array.isArray(detail.paths) ? detail.paths : []) {
    const not = typeof p === 'string' && p.startsWith('NOT ');
    if (typeof p === 'string' && globRe(not ? p.slice(4) : p, cs).test(url.pathname)) return !not;
  }
  return false;
}

// App ids (production only) whose rules send `url` to the app instead of the browser.
export function productionAppsClaiming(aasa, url = AUTHORIZE_URL) {
  const u = new URL(url);
  const links = aasa?.applinks;
  if (!links || !Array.isArray(links.details)) throw new Error('no applinks.details');
  const cs = links.defaults?.caseSensitive !== false;
  const out = [];
  for (const d of links.details) {
    if (!d || typeof d !== 'object') continue;
    const ids = (Array.isArray(d.appIDs) ? d.appIDs : [d.appID]).filter((id) => typeof id === 'string');
    const prod = ids.filter((id) => PRODUCTION_APP.test(id));
    if (prod.length && detailClaims(d, u, cs)) out.push(...prod);
  }
  return out;
}

// Fetch the file and judge it. Never throws: { state: 'claimed' | 'clear' | 'unchecked', apps, detail }.
export async function checkXAppOAuth({ url = AASA_URL, fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    if (!r.ok) return { state: 'unchecked', apps: [], detail: `HTTP ${r.status}` };
    const apps = productionAppsClaiming(JSON.parse(await r.text()));
    return { state: apps.length ? 'claimed' : 'clear', apps, detail: '' };
  } catch (e) {
    return { state: 'unchecked', apps: [], detail: String(e?.message || e).slice(0, 120) };
  }
}

// Runs in a row, newest last, whose check was 'unchecked' (log = smoke.mjs's --log file, one JSON line a run).
export function uncheckedStreak(logText) {
  let n = 0;
  for (const line of String(logText || '').trim().split('\n').reverse()) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec?.xapp?.state !== 'unchecked') break;
    n += 1;
  }
  return n;
}

// The notices for one run, each { id, text }. `previousLog` is the log before this run is appended. The id names the
// kind of notice and never changes between runs, so a reader can keep the two kinds apart whatever the text says (a
// week of blind runs must never hide, or be mistaken for, the day the app claims the path).
export function xAppNotices(result, previousLog = '') {
  if (result.state === 'claimed') {
    return [{
      id: 'xapp-claimed',
      // Readable first: a reporter downstream may cut this to 200 characters and mask long tokens such as app ids.
      text: 'X iOS app now claims /i/oauth2/authorize: Sign in with X from a browser opens the signed-in X app (one tap, ' +
        `no password); revisit the sign-in design (BACKLOG B4). Apps: ${result.apps.join(', ')}`,
    }];
  }
  if (result.state === 'unchecked') {
    const streak = uncheckedStreak(previousLog) + 1;
    if (streak >= UNCHECKED_STREAK_NOTICE) {
      return [{ id: 'xapp-blind', text: `x.com app-site file unreadable ${streak} runs in a row (${result.detail}): the B4 watch is blind` }];
    }
  }
  return [];
}
