// How long the smoke card's owner waits for the amount after the card opens (BACKLOG C4). A NOTICE, not a failure: the
// card's birthday is fixed, so the wait grows with its age. Without this, the smoke stayed green while the wait went
// from 1.6 s to 46.5 s (2026-12-12 to 12-24). Said once when the wait passes the limit, again only after it has been
// under it (each run logs `slowOpen`).
export const SLOW_OPEN_MS = 30_000;

export function openTimeNotice(steps, previousLog = '', limitMs = SLOW_OPEN_MS) {
  const t = steps.map((s) => s?.timings?.open1).find(Boolean);
  const ms = t?.openedToAmountMs;
  if (!Number.isFinite(ms)) return { slowOpen: null, notices: [] };
  const slowOpen = ms > limitMs;
  let before = null;
  for (const line of previousLog.split('\n')) {
    try {
      const j = JSON.parse(line);
      if (typeof j?.slowOpen === 'boolean') before = j.slowOpen;
    } catch {}
  }
  const notices = slowOpen && before !== true
    ? [{ id: 'slow-open', text: `The smoke card took ${Math.round(ms / 1000)} s to show its amount after opening (limit ${limitMs / 1000} s, ${t.blocksScanned ?? '?'} blocks read): BACKLOG C4` }]
    : [];
  return { slowOpen, notices };
}
