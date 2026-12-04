// Handle -> X account lookup for the send page, with the product's OWN X app (app-only Bearer token), never a
// personal posting app. X bills $0.010 per user returned; a monthly cap in code bounds the spend, and a cache keeps
// one handle to at most one billed read per cacheMs. Result is what the send page shows before sealing to the id.
import { HttpError } from './http.js';

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const FIELDS = 'created_at,public_metrics,profile_image_url,name';

export function createLookup({ bearer, fetch = globalThis.fetch, base = 'https://api.x.com', capUsdPerMonth = 2,
  costPerUserUsd = 0.01, cacheMs = 24 * 60 * 60 * 1000, now = () => Date.now() } = {}) {
  const cache = new Map();
  let month = '', spent = 0;
  const monthOf = (t) => new Date(t).toISOString().slice(0, 7);

  async function byHandle(handle) {
    const h = String(handle ?? '').trim().replace(/^@/, '');
    if (!HANDLE_RE.test(h)) throw new HttpError(400, 'bad_handle');
    const key = h.toLowerCase();
    const t = now();
    const hit = cache.get(key);
    if (hit && t - hit.at < cacheMs) return hit.user;
    if (!bearer) throw new HttpError(503, 'lookup_not_configured');
    if (monthOf(t) !== month) { month = monthOf(t); spent = 0; }
    if (spent + costPerUserUsd > capUsdPerMonth + 1e-9) throw new HttpError(429, 'lookup_monthly_cap_reached');
    const r = await fetch(`${base}/2/users/by/username/${encodeURIComponent(h)}?user.fields=${FIELDS}`, {
      headers: { authorization: `Bearer ${bearer}` },
    });
    if (r.status === 404) throw new HttpError(404, 'no_such_account');
    if (!r.ok) throw new HttpError(502, 'x_lookup_failed');
    const body = await r.json();
    if (!body?.data?.id) {
      if (Array.isArray(body?.errors)) throw new HttpError(404, 'no_such_account');
      throw new HttpError(502, 'x_bad_response');
    }
    spent += costPerUserUsd;
    const d = body.data;
    const user = { id: String(d.id), handle: d.username, name: d.name ?? null, created_at: d.created_at ?? null,
      followers: d.public_metrics?.followers_count ?? null, avatar: d.profile_image_url ?? null };
    cache.set(key, { at: t, user });
    return user;
  }
  return { byHandle, spentThisMonth: () => spent };
}
