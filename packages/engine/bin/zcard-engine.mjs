#!/usr/bin/env node
// Command-line runner for the engine's WASM build (pkg/), Node 18+. Same code the browser runs.
//
//   zcard-engine.mjs scan    --endpoint <gRPC-web URL> [--min-conf N]               < card link
//   zcard-engine.mjs sweep   --endpoint <URL> --to <unified address> [--min-conf N] < card link
//   zcard-engine.mjs pass-on --endpoint <URL> [--min-conf N]                        < card link
//   zcard-engine.mjs status  --endpoint <URL> --txid <txid>
//
// The card link is read from stdin (never argv: it is a bearer secret). Every progress event and
// the result are printed as one JSON object per line on stdout; errors as {"error": "..."} with exit 1.
// `pass-on` mints a new card and prints its link ({"newCard": …}) BEFORE proving, then sweeps into it.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import init, { broadcast, scanCard, txStatus } from '../pkg/zcard_engine.js';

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

main().catch((e) => {
  out({ error: String(e?.message ?? e) });
  process.exit(1);
});
