// Runs in a real browser under CSP script-src 'self'. Imports only the built bundle.
import * as S from '../../dist/seal.browser.js';

const out = document.getElementById('out');
try {
  const mk = S.mockMasterKey();
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const env = S.sealCard(secret, '1234', 't', mk.mpkHex);
  if (env.bytes.length !== 185 || env.b64.length !== 247) throw new Error('bad length');
  const app = S.appKeypair();
  const encD = S.sealToAppKey(S.mockExtract(mk.msk, S.envelopeIdentity(env.b64, '1234', 't')), app.pkHex);
  const d = S.openWithAppKey(encD, app.sk);
  const dHex = Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
  const got = S.openEnvelope(env.b64, dHex, '1234', 't', { mpkG2Hex: mk.mpkHex });
  if (got.join() !== secret.join()) throw new Error('round trip mismatch');
  const link = S.buildSealedLink({ origin: location.origin, network: 't', height: 7, recipient: env.bytes });
  if (S.parseSealedLink(link).recipient.join() !== env.bytes.join()) throw new Error('link mismatch');
  let wrong = false;
  try { S.openEnvelope(env.b64, S.mockExtract(mk.msk, S.envelopeIdentity(env.b64, '1235', 't')), '1235', 't'); } catch (e) { wrong = e.code === 'decrypt-failed'; }
  if (!wrong) throw new Error('wrong id opened');
  out.textContent = 'PASS';
} catch (e) {
  out.textContent = 'FAIL ' + (e && e.stack || e);
}
