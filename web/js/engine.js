// Page side of the claim engine: one Web Worker (js/engine-worker.js), request/response by id, progress callbacks.
// The light-wallet server is same-origin (/api/lightwalletd, gRPC-web), so the CSP's connect-src 'self' holds.
//
// Deadlines. Nothing on the way to the light-wallet server has one of its own (the gRPC-web client in the WASM has no
// timeout; Envoy only closes an idle stream after 120 s, the dev proxy never), so a server that accepts the connection
// and never answers would leave the page waiting for ever. Each network call here has a deadline that restarts on
// every progress message: a long scan that keeps reporting blocks is fine, a silent one is not. When one fires, the
// call fails with a "server: …" error, the worker is stopped (a WASM future cannot be cancelled) and every other call
// still waiting fails with it; the next call starts a fresh worker, which needs a fresh scan. The deadline starts
// once the worker has loaded its WASM, so a slow download of the engine is not mistaken for a silent server.
//  - scan: 30 s without progress;
//  - status: 20 s in all (while a sweep is proving, only that poll fails: the worker is busy, not silent);
//  - sweep and pay (a partial spend, the confirm page /r): none while it proves (no network, can take a minute), 45 s
//    once it reports "broadcasting". Its error then starts "server: SendTransaction", like a broadcast whose answer was
//    lost: the transaction may have gone out.

export const LIGHTWALLETD_PATH = '/api/lightwalletd';

export const DEFAULT_DEADLINES = { scanStallMs: 30_000, statusMs: 20_000, sendStallMs: 45_000 };

const NOT_ANSWERING = 'the Zcash network server is not answering';

export function createEngine(deadlines = {}) {
  const d = { ...DEFAULT_DEADLINES, ...deadlines };
  let worker = null;
  let loaded = false;
  const pending = new Map();
  let next = 1;

  /** The deadline of a call, or null for none: { ms, error }. `stage` is its last progress stage. */
  const deadlineOf = (p) => {
    if (p.op === 'scan') return { ms: d.scanStallMs, error: `server: GetBlockRange: ${NOT_ANSWERING}` };
    if (p.op === 'status') return { ms: d.statusMs, error: `server: GetTransaction: ${NOT_ANSWERING}` };
    if ((p.op === 'sweep' || p.op === 'pay') && p.stage === 'broadcasting') return { ms: d.sendStallMs, error: `server: SendTransaction: ${NOT_ANSWERING}` };
    return null;
  };

  const arm = (p) => {
    clearTimeout(p.timer);
    p.timer = null;
    if (!loaded) return;
    const dl = deadlineOf(p);
    if (dl && dl.ms > 0) p.timer = setTimeout(() => expire(p, dl.error), dl.ms);
  };

  // A worker proving a sweep is busy, not silent: a status poll queued behind the proof cannot be answered until it
  // ends, so that poll fails alone and the proof goes on (the page polls again). Any other silent call stops the worker.
  const expire = (p, message) => {
    const proving = [...pending.values()].some((q) => (q.op === 'sweep' || q.op === 'pay') && q.stage !== 'broadcasting');
    if (p.op !== 'status' || !proving) return stall(message);
    pending.delete(p.id);
    p.reject(new Error(message));
  };

  const failAll = (message) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(message));
    }
    pending.clear();
  };

  // The worker cannot be interrupted mid-call: stop it, fail everything it held, start afresh on the next call.
  const stall = (message) => {
    worker?.terminate();
    worker = null;
    loaded = false;
    failAll(message);
  };

  const spawn = () => {
    const w = new Worker('/js/engine-worker.js', { type: 'module' });
    w.onmessage = ({ data }) => {
      if (w !== worker) return;
      if (data.ready) {
        loaded = true;
        for (const p of pending.values()) arm(p);
        return;
      }
      const p = pending.get(data.id);
      if (!p) return;
      if (data.progress) {
        p.stage = data.progress.stage;
        arm(p);
        return p.onProgress?.(data.progress);
      }
      clearTimeout(p.timer);
      pending.delete(data.id);
      if (data.error) p.reject(new Error(data.error));
      else p.resolve(data.result);
    };
    w.onerror = (e) => {
      if (w !== worker) return;
      // A worker that failed is not reused: the next call starts a fresh one.
      w.terminate();
      worker = null;
      loaded = false;
      failAll(`claim engine failed to load: ${e.message || 'worker error'}`);
    };
    return w;
  };

  const call = (op, args = {}, onProgress) =>
    new Promise((resolve, reject) => {
      worker ??= spawn();
      const id = next++;
      const p = { id, op, resolve, reject, onProgress, stage: null, timer: null };
      pending.set(id, p);
      arm(p);
      worker.postMessage({ id, op, ...args });
    });
  // Start loading the WASM now, not at the first call: the claim page makes its engine while the key is released, so
  // the scan after opening does not wait for it (BACKLOG C2; lost when the worker became lazy, F9). After a stall or
  // a failed load the next call starts a fresh worker.
  worker = spawn();
  return {
    call,
    terminate: () => {
      worker?.terminate();
      worker = null;
    },
  };
}
