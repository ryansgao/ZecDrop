// Handle -> X account lookup for the send page, with the product's OWN X app (app-only Bearer token), never a
// personal posting app. X bills $0.010 per user returned; a monthly cap in code bounds the spend, and a cache keeps
// one handle to at most one billed read per cacheMs. Result is what the send page shows before sealing to the id.
//
// The cap holds under load and across restarts:
// - A lookup reserves its cost before it calls X, so lookups running at the same time cannot all pass the check
//   before any is charged. The reservation is given back only when X certainly returned no user (a 404, an error
//   body, a non-2xx answer) or the call never reached X (the connection could not be made). A timeout keeps it: X may
//   have answered and billed.
// - At most `maxInFlight` calls to X run at once; up to `maxWaiting` more wait for a slot, and beyond that a lookup is
//   refused (503 lookup_busy) without reaching X.
// - Each call has a timeout (`timeoutMs`, 5 s like the sign-in's X calls), so a slow X cannot pile up open sockets.
// - With `statePath`, the month's spend is written there (atomically) at every change and read back at start, so a
//   restart does not start the month at $0 again. An unreadable file counts as the cap used up for its month.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { HttpError } from './http.js';

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const FIELDS = 'created_at,public_metrics,profile_image_url,name';
// Spend is kept in millionths of a dollar: whole numbers, so reserving and giving back never drifts.
const UNIT = 1e6;
// Error codes of a connection that was never made: the request cannot have reached X.
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

export function createLookup({ bearer, fetch = globalThis.fetch, base = 'https://api.x.com', capUsdPerMonth = 2,
  costPerUserUsd = 0.01, cacheMs = 24 * 60 * 60 * 1000, now = () => Date.now(), maxInFlight = 4, maxWaiting = 32,
  timeoutMs = 5000, statePath = null, log = () => {} } = {}) {
  const cache = new Map();
  const cost = Math.round(costPerUserUsd * UNIT);
  const cap = Math.round(capUsdPerMonth * UNIT);
  const monthOf = (t) => new Date(t).toISOString().slice(0, 7);
  let month = '', spent = 0;
  if (statePath && existsSync(statePath)) {
    try {
      const o = JSON.parse(readFileSync(statePath, 'utf8'));
      if (!/^\d{4}-\d{2}$/.test(o?.month) || !Number.isSafeInteger(o.spent_micro_usd) || o.spent_micro_usd < 0) throw new Error('bad fields');
      ({ month, spent_micro_usd: spent } = o);
    } catch (e) {
      month = monthOf(now());
      spent = cap;
      log({ event: 'lookup_spend_unreadable', message: String(e?.message || e) });
    }
  }
  function save() {
    if (!statePath) return;
    try {
      writeFileSync(`${statePath}.tmp`, JSON.stringify({ month, spent_micro_usd: spent }) + '\n', { mode: 0o600 });
      renameSync(`${statePath}.tmp`, statePath);
    } catch (e) {
      // The spend in memory still holds the cap until a restart.
      log({ event: 'lookup_spend_write_failed', message: String(e?.message || e) });
    }
  }

  let inFlight = 0;
  const waiting = [];
  async function slot() {
    if (inFlight < maxInFlight) {
      inFlight += 1;
      return;
    }
    if (waiting.length >= maxWaiting) throw new HttpError(503, 'lookup_busy');
    await new Promise((resolve) => waiting.push(resolve)); // release() hands its slot over
  }
  function release() {
    const next = waiting.shift();
    if (next) next();
    else inFlight -= 1;
  }

  function cached(key) {
    const hit = cache.get(key);
    return hit && now() - hit.at < cacheMs ? hit.user : null;
  }

  async function call(h, key) {
    const t = now();
    if (monthOf(t) !== month) {
      month = monthOf(t);
      spent = 0;
    }
    if (spent + cost > cap) throw new HttpError(429, 'lookup_monthly_cap_reached');
    const reservedIn = month;
    spent += cost;
    save();
    const refund = () => {
      if (month !== reservedIn) return;
      spent = Math.max(0, spent - cost);
      save();
    };
    let r;
    try {
      r = await fetch(`${base}/2/users/by/username/${encodeURIComponent(h)}?user.fields=${FIELDS}`, {
        headers: { authorization: `Bearer ${bearer}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      if (NOT_SENT.has(e?.cause?.code ?? e?.code)) refund();
      throw new HttpError(502, 'x_lookup_failed');
    }
    if (r.status === 404) {
      refund();
      throw new HttpError(404, 'no_such_account');
    }
    if (!r.ok) {
      refund();
      throw new HttpError(502, 'x_lookup_failed');
    }
    let body;
    try {
      body = await r.json();
    } catch {
      throw new HttpError(502, 'x_bad_response'); // the body may have carried a user: the reservation stays
    }
    if (!body?.data?.id) {
      refund();
      if (Array.isArray(body?.errors)) throw new HttpError(404, 'no_such_account');
      throw new HttpError(502, 'x_bad_response');
    }
    const d = body.data;
    const user = { id: String(d.id), handle: d.username, name: d.name ?? null, created_at: d.created_at ?? null,
      followers: d.public_metrics?.followers_count ?? null, avatar: d.profile_image_url ?? null };
    cache.set(key, { at: t, user });
    return user;
  }

  async function byHandle(handle) {
    const h = String(handle ?? '').trim().replace(/^@/, '');
    if (!HANDLE_RE.test(h)) throw new HttpError(400, 'bad_handle');
    const key = h.toLowerCase();
    const hit = cached(key);
    if (hit) return hit;
    if (!bearer) throw new HttpError(503, 'lookup_not_configured');
    await slot();
    try {
      return cached(key) ?? (await call(h, key)); // another lookup of the same handle may have finished meanwhile
    } finally {
      release();
    }
  }
  return { byHandle, spentThisMonth: () => spent / UNIT };
}
