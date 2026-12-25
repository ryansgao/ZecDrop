// Web Worker that runs the claim engine (packages/engine, WASM): scan the card over gRPC-web, then build, prove and
// broadcast the sweep. Proving takes tens of seconds of CPU, so it runs here, off the page's main thread.
// Messages in:  { id, op: 'checkAddress' | 'scan' | 'passOnCard' | 'sweep' | 'quote' | 'pay' | 'status' | 'forget', ...args }
// scan: one card (link), or several to pay from together (links: the result is a list of summaries, in that order).
// quote / pay: a partial spend of the scanned card or cards (packages/engine quotePayment / buildPayment; the confirm page /r):
// outputs [{ address, zats }] in order, and a change address or null.
// Messages out: { ready: true } once the WASM has loaded (js/engine.js starts its deadlines then), and per request
// { id, progress } (any number), then { id, result } or { id, error }.
import init, { broadcast, checkAddress, scanCard, scanCards, txStatus } from '/lib/engine/zcard_engine.js';

const ready = init({ module_or_path: '/lib/engine/zcard_engine_bg.wasm' });
let wallet = null; // the scanned card, or cards (holds their spending keys) until 'forget'
ready.then(() => self.postMessage({ ready: true }), () => {});

self.onmessage = async ({ data: m }) => {
  const reply = (o) => self.postMessage({ id: m.id, ...o });
  const progress = (p) => self.postMessage({ id: m.id, progress: p });
  try {
    await ready;
    if (m.op === 'scan') {
      // Replace the kept wallet only once the new scan is done, freeing the old one (it holds the card's spending key).
      const scanned = m.links ? await scanCards(m.links, m.endpoint, progress) : await scanCard(m.link, m.endpoint, progress);
      wallet?.free();
      wallet = scanned;
      return reply({ result: m.links ? wallet.summaries(m.minConf) : wallet.summary(m.minConf) });
    }
    if (m.op === 'checkAddress') return reply({ result: checkAddress(m.network, m.address) ?? true });
    if (m.op === 'status') return reply({ result: await txStatus(m.endpoint, m.txid) });
    if (m.op === 'forget') {
      wallet?.free();
      wallet = null;
      return reply({ result: true });
    }
    if (!wallet) throw new Error('scan the card first');
    if (m.op === 'passOnCard') return reply({ result: wallet.passOnCard(m.minConf) });
    if (m.op === 'quote') return reply({ result: wallet.quotePayment(m.outputs, m.withChange, m.minConf) });
    if (m.op === 'pay') {
      const pay = wallet.buildPayment(m.outputs, m.change ?? null, m.minConf, progress);
      // As for a sweep: the txid and expiry go out before the broadcast, so a lost answer still leaves them known.
      progress({ stage: 'broadcasting', txid: pay.txid, targetHeight: pay.targetHeight, expiryHeight: pay.expiryHeight, feeZats: pay.feeZats });
      await broadcast(m.endpoint, pay.rawHex);
      progress({ stage: 'broadcast', txid: pay.txid });
      const { rawHex, ...rest } = pay;
      return reply({ result: rest });
    }
    if (m.op === 'sweep') {
      const sweep = wallet.buildSweep(m.to, m.minConf, progress);
      // The txid and expiry go out before the broadcast: if its answer is lost, the page still knows what may be on
      // the network, and until which height it could be mined.
      progress({ stage: 'broadcasting', txid: sweep.txid, targetHeight: sweep.targetHeight, expiryHeight: sweep.expiryHeight, valueZats: sweep.valueZats });
      await broadcast(m.endpoint, sweep.rawHex);
      progress({ stage: 'broadcast', txid: sweep.txid });
      const { rawHex, ...rest } = sweep;
      // WASM linear memory never shrinks, so this is the high-water mark of scanning + proving.
      const wasmMemoryMb = Math.round((await ready).memory.buffer.byteLength / 2 ** 20);
      return reply({ result: { ...rest, wasmMemoryMb } });
    }
    throw new Error(`unknown op ${m.op}`);
  } catch (e) {
    reply({ error: String(e?.message ?? e) });
  }
};
