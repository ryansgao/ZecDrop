// Serve the pages of a local build (web/dist) in place of the live site's, with the live API: a release can run the
// live checks against the NEW pages before deploying them. Used by sealed-live.mjs and sealed-open-live.mjs (--pages).
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** Serves every non-/api, non-/d request of `origin` from a local `web/dist` (its _redirects and _headers applied), so
 *  the pages of that build run against the live API under the live origin. */
export async function servePages(context, origin, dir) {
  const routes = Object.fromEntries(readFileSync(path.join(dir, '_redirects'), 'utf8').trim().split('\n').map((l) => l.split(/\s+/)));
  const headers = {}; // the `/*` block of _headers (the CSP and the rest every page gets)
  let all = false;
  for (const l of readFileSync(path.join(dir, '_headers'), 'utf8').split('\n')) {
    if (!l.startsWith(' ')) all = l === '/*';
    else if (all) headers[l.trim().split(': ')[0]] = l.trim().split(': ').slice(1).join(': ');
  }
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png' };
  // /api/* and the short links /d/* are the live site's (the Worker forwards /d to the attestor); only pages come from `dir`.
  await context.route((u) => u.origin === origin && !u.pathname.startsWith('/api/') && !u.pathname.startsWith('/d/'), (route) => {
    const u = new URL(route.request().url());
    let p = routes[u.pathname] ?? u.pathname;
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(dir, path.normalize(p));
    if (!file.startsWith(dir) || !existsSync(file) || !statSync(file).isFile()) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, headers: { ...headers, 'Content-Type': types[path.extname(file)] || 'application/octet-stream' }, body: readFileSync(file) });
  });
}
