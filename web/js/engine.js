// Page side of the claim engine: one Web Worker (js/engine-worker.js), request/response by id, progress callbacks.
// The light-wallet server is same-origin (/api/lightwalletd, gRPC-web), so the CSP's connect-src 'self' holds.

export const LIGHTWALLETD_PATH = '/api/lightwalletd';

export function createEngine() {
  const worker = new Worker('/js/engine-worker.js', { type: 'module' });
  const pending = new Map();
  let next = 1;
  worker.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (!p) return;
    if (data.progress) return p.onProgress?.(data.progress);
    pending.delete(data.id);
    if (data.error) p.reject(new Error(data.error));
    else p.resolve(data.result);
  };
  worker.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(`claim engine failed to load: ${e.message || 'worker error'}`));
    pending.clear();
  };
  const call = (op, args = {}, onProgress) =>
    new Promise((resolve, reject) => {
      const id = next++;
      pending.set(id, { resolve, reject, onProgress });
      worker.postMessage({ id, op, ...args });
    });
  return { call, terminate: () => worker.terminate() };
}
