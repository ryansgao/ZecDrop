#!/usr/bin/env node
// Command-line runner for the engine's WASM build (pkg/), Node 18+. Same code the browser runs.
//
//   zcard-engine.mjs scan    --endpoint <gRPC-web URL> [--min-conf N]               < card link
//   zcard-engine.mjs sweep   --endpoint <URL> --to <unified address> [--min-conf N] < card link
//   zcard-engine.mjs pass-on --endpoint <URL> [--min-conf N]                        < card link
//   zcard-engine.mjs status  --endpoint <URL> --txid <txid>
//   zcard-engine.mjs pay     --endpoint <URL> --face <ZEC> [--min-conf N]       < card link(s), one per line
//
// The card link is read from stdin (never argv: it is a bearer secret). Every progress event and
// the result are printed as one JSON object per line on stdout; errors as {"error": "..."} with exit 1.
// `pass-on` mints a new card and prints its link ({"newCard": …}) BEFORE proving, then sweeps into it.
// `pay` is the partial spend: it mints a recipient card of face value <ZEC> and a change card, prints both links
// ({"recipientCard": …, "changeCard": …}) BEFORE proving, then pays face + 10,000 reserve to the recipient card and the
// rest minus the fee to the change card, from every card on stdin in one transaction.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import init, { broadcast, scanCard, scanCards, txStatus } from '../pkg/zcard_engine.js';
import cardInit, { newCard } from '../../card/pkg/zcard.js';

const pkg = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'pkg');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

/** Peak resident memory of this process (Linux /proc), or null elsewhere. */
function peakRssMb() {
  if (!existsSync('/proc/self/status')) return null;
  const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync('/proc/self/status', 'utf8'));
  return m ? Math.round(Number(m[1]) / 1024) : null;
}

async function stdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main() {
  const cmd = process.argv[2];
  const endpoint = arg('--endpoint');
  if (!endpoint) throw new Error('--endpoint is required');
  const minConf = arg('--min-conf') ? Number(arg('--min-conf')) : undefined;
  const wasm = await init({ module_or_path: readFileSync(path.join(pkg, 'zcard_engine_bg.wasm')) });

  if (cmd === 'status') return out({ status: await txStatus(endpoint, arg('--txid', '')) });

  if (cmd === 'pay') return pay(endpoint, minConf, wasm);

  const link = await stdin();
  const w = await scanCard(link, endpoint, (p) => out({ progress: p }));
  try {
    const summary = w.summary(minConf);
    out({ summary });
    if (cmd === 'scan') return;
    let to = arg('--to');
    if (cmd === 'pass-on') {
      const card = w.passOnCard(minConf);
      out({ newCard: { link: card.link, address: card.address, amount: card.amount, height: card.height } });
      to = card.address;
    } else if (cmd !== 'sweep') {
      throw new Error(`unknown command ${cmd}`);
    }
    if (!to) throw new Error('--to is required');
    const t0 = Date.now();
    const sweep = w.buildSweep(to, minConf, (p) => out({ progress: p }));
    out({ provedMs: Date.now() - t0, wasmMemoryMb: Math.round(wasm.memory.buffer.byteLength / 2 ** 20), peakRssMb: peakRssMb() });
    await broadcast(endpoint, sweep.rawHex);
    const { rawHex, ...rest } = sweep;
    out({ sweep: rest });
  } finally {
    w.free();
  }
}

async function pay(endpoint, minConf, wasm) {
  const face = arg('--face');
  if (!face) throw new Error('--face <ZEC> is required');
  await cardInit({ module_or_path: readFileSync(path.join(pkg, '..', '..', 'card', 'pkg', 'zcard_bg.wasm')) });
  const links = (await stdin()).split('\n').map((l) => l.trim()).filter(Boolean);
  const progress = (p) => out({ progress: p });
  const w = links.length === 1 ? await scanCard(links[0], endpoint, progress) : await scanCards(links, endpoint, progress);
  try {
    const summaries = links.length === 1 ? [w.summary(minConf)] : w.summaries(minConf);
    out({ summaries });
    const { network, tip } = summaries[0];
    // Both new cards exist (and are printed) before any proof: the money never moves into a card nobody holds.
    const recipient = newCard(network, tip, face, null);
    const change = w.changeCard();
    const card = (c) => ({ link: c.link, address: c.address, amount: c.amount, height: c.height });
    out({ recipientCard: card(recipient), changeCard: card(change) });
    const outputs = [{ address: recipient.address, zats: recipient.amountZats + recipient.feeReserveZats }];
    out({ quote: w.quotePayment(outputs, true, minConf) });
    const t0 = Date.now();
    const payment = w.buildPayment(outputs, change.address, minConf, progress);
    out({ provedMs: Date.now() - t0, wasmMemoryMb: Math.round(wasm.memory.buffer.byteLength / 2 ** 20), peakRssMb: peakRssMb() });
    await broadcast(endpoint, payment.rawHex);
    const { rawHex, ...rest } = payment;
    out({ payment: rest });
  } finally {
    w.free();
  }
}

main().catch((e) => {
  out({ error: String(e?.message ?? e) });
  process.exit(1);
});
