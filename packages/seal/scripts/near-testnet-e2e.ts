// One real end-to-end run of the seal against NEAR testnet CKD (driven by contracts/gate/scripts/e2e-testnet.sh).
//
//   node scripts/near-testnet-e2e.ts attestor-pk --keys <dir>
//       print the test attestor's Ed25519 public key (hex); creates <dir>/attestor.json on first use.
//   node scripts/near-testnet-e2e.ts prepare --gate <account> --domain <id> --keys <dir> --state <file> [--x-id <id>]
//       check the live MPK against the pinned constant, seal a random card secret to a test X id, make a fresh app
//       key and a 'real'-tag attestation; writes <file> (secret material, keep it out of git) and prints the
//       claim arguments as JSON.
//   node scripts/near-testnet-e2e.ts finish --state <file> --tx <hash> --sender <account>
//       wait for the claim transaction, read { big_y, big_c }, unmask d = C − a·Y, check e(d, G2) == e(Q, MPK),
//       open the envelope, and compare with the sealed secret. Prints a JSON summary; exits 1 on any mismatch.
//
// Testnet only. The attestor key made here is a test key: the gate deployed with it accepts any identity it signs.
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import {
  NEAR_CKD,
  ckdAppKey,
  ckdAppKeyFromScalar,
  ckdCheckKey,
  ckdCheckResponse,
  ckdUnmask,
  envelopeIdentity,
  identityPoint,
  nearAttestationMessage,
  nearHashToG1,
  openEnvelope,
  parseNearPoint,
  sealCard,
} from '../src/index.ts';

const RPC = process.env.NEAR_TESTNET_RPC ?? 'https://rpc.testnet.near.org';
const SIGNER = NEAR_CKD.testnet.signer;

async function rpc(method: string, params: unknown): Promise<any> {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'zcard', method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

async function view(account: string, methodName: string, args: unknown): Promise<any> {
  const r = await rpc('query', {
    request_type: 'call_function',
    finality: 'final',
    account_id: account,
    method_name: methodName,
    args_base64: Buffer.from(JSON.stringify(args)).toString('base64'),
  });
  return JSON.parse(Buffer.from(r.result).toString('utf8'));
}

function attestorKey(dir: string): { sk: Uint8Array; pk: Uint8Array } {
  const f = join(dir, 'attestor.json');
  if (!existsSync(f)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sk = randomBytes(32);
    writeFileSync(f, JSON.stringify({ note: 'TEST attestor key for NEAR testnet only', sk: bytesToHex(sk) }, null, 2) + '\n', { mode: 0o600 });
    chmodSync(f, 0o600);
  }
  const sk = hexToBytes(JSON.parse(readFileSync(f, 'utf8')).sk);
  return { sk, pk: ed25519.getPublicKey(sk) };
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    gate: { type: 'string' },
    domain: { type: 'string', default: '2' },
    keys: { type: 'string' },
    state: { type: 'string' },
    tx: { type: 'string' },
    sender: { type: 'string' },
    'x-id': { type: 'string', default: '1000000001' },
  },
});

const cmd = positionals[0];
if (cmd === 'attestor-pk') {
  console.log(bytesToHex(attestorKey(values.keys!).pk));
} else if (cmd === 'prepare') {
  const gate = values.gate!;
  const domain = Number(values.domain);
  const mpk = NEAR_CKD.testnet.domains[domain];
  if (!mpk) throw new Error(`no pinned MPK for testnet domain ${domain}`);
  // The pinned constant must still be the live key.
  const live = await view(SIGNER, 'public_key', { domain_id: domain });
  const liveHex = bytesToHex(parseNearPoint(live, 'g2', 'live MPK'));
  if (liveHex !== mpk) throw new Error(`live MPK for domain ${domain} differs from the pinned constant: ${live}`);
  const gateCfg = await view(gate, 'config', {});
  if (gateCfg.domain_id !== domain || gateCfg.signer !== SIGNER || gateCfg.network !== 't')
    throw new Error(`gate config does not match: ${JSON.stringify(gateCfg)}`);

  const { sk, pk } = attestorKey(values.keys!);
  if (gateCfg.attestor_public_key !== bytesToHex(pk)) throw new Error('gate attestor key is not our test key');

  const xId = values['x-id']!;
  const secret = randomBytes(32);
  const hashToG1 = nearHashToG1(mpk, gate);
  const env = sealCard(secret, xId, 't', mpk, { hashToG1 });
  const identity = envelopeIdentity(env.b64, xId, 't');
  const Q = bytesToHex(identityPoint(identity, hashToG1));
  const ak = ckdAppKey();
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const attestation = bytesToHex(ed25519.sign(nearAttestationMessage(identity, ak.appPkHex, expiry, 'real'), sk));
  const args = { identity, expiry, attestation, app_public_key: ak.appPkHex };
  const state = { gate, domain, mpk, xId, secret: bytesToHex(secret), envelope: env.b64, identity, Q, a: ak.aHex, pk2: ak.pk2Hex, args };
  writeFileSync(values.state!, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(args));
} else if (cmd === 'finish') {
  const st = JSON.parse(readFileSync(values.state!, 'utf8'));
  let r: any;
  for (let i = 0; i < 60; i++) {
    try {
      r = await rpc('tx', { tx_hash: values.tx, sender_account_id: values.sender, wait_until: 'FINAL' });
      if (r?.status) break;
    } catch (e) {
      if (i === 59) throw e;
    }
    await new Promise((res) => setTimeout(res, 2000));
  }
  const status = r.status;
  if (!('SuccessValue' in status)) {
    console.log(JSON.stringify({ ok: false, step: 'claim transaction', status }, null, 2));
    process.exit(1);
  }
  const resp = JSON.parse(Buffer.from(status.SuccessValue, 'base64').toString('utf8'));
  const responseCheck = ckdCheckResponse(resp, st.pk2, st.Q, st.mpk);
  const d = ckdUnmask(resp, ckdAppKeyFromScalar(st.a).a);
  const keyCheck = ckdCheckKey(d, st.Q, st.mpk);
  let opened: string | null = null;
  let openError: string | null = null;
  try {
    opened = bytesToHex(openEnvelope(st.envelope, d, st.xId, 't', { hashToG1: nearHashToG1(st.mpk, st.gate), mpkG2Hex: st.mpk }));
  } catch (e) {
    openError = (e as Error).message;
  }
  const ok = responseCheck && keyCheck && opened === st.secret;
  const receipts = (r.receipts_outcome ?? []).map((o: any) => ({ id: o.id, executor: o.outcome.executor_id, gas: o.outcome.gas_burnt }));
  console.log(JSON.stringify({ ok, tx: values.tx, identity: st.identity, Q: st.Q, response: resp, d, responseCheck, keyCheck, opened: opened === st.secret, openError, receipts }, null, 2));
  process.exit(ok ? 0 : 1);
} else {
  console.error('usage: near-testnet-e2e.ts attestor-pk|prepare|finish ...');
  process.exit(2);
}
