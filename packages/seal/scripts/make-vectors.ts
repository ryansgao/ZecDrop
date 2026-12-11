// Regenerate test/vectors/envelope-v1.json and envelope-v2.json. Run: node scripts/make-vectors.ts
// Only rerun on purpose: the vectors pin the wire format; a diff means the format changed.
import { writeFileSync, mkdirSync } from 'node:fs';
import { hex } from '@scure/base';
import { detRandom } from '../test/helpers.ts';
import { mockMasterKey, sealCard, identityString, envelopeSalt, mockExtract, identityPoint, sealToAppKey, appKeypair, buildSealedLink, linkMeta } from '../src/index.ts';

const mk = mockMasterKey(detRandom('zcard vector msk'));
const cases = [
  { xId: '1234', network: 't' as const },
  { xId: '44196397', network: 'm' as const },
  { xId: '18446744073709551615', network: 'r' as const },
];
const envelopes = cases.map((c, i) => {
  const secret = detRandom(`zcard vector secret ${i}`)(32);
  const env = sealCard(secret, c.xId, c.network, mk.mpkHex, { randomBytes: detRandom(`zcard vector env ${i}`) });
  const identity = identityString(c.xId, envelopeSalt(env.bytes), c.network);
  return {
    ...c,
    cardSecretHex: hex.encode(secret),
    identity,
    QHex: hex.encode(identityPoint(identity)),
    dHex: mockExtract(mk.msk, identity),
    envelopeHex: hex.encode(env.bytes),
    envelopeB64: env.b64,
  };
});
const app = appKeypair(detRandom('zcard vector app'));
const release = {
  appSkHex: hex.encode(app.sk),
  appPkHex: app.pkHex,
  payloadHex: envelopes[0].dHex,
  encryptedDHex: sealToAppKey(envelopes[0].dHex, app.pkHex, detRandom('zcard vector release')),
};
const link = buildSealedLink({
  origin: 'https://zcard.example',
  network: 't',
  height: 3_600_000,
  recipient: envelopes[0].envelopeB64,
  sender: envelopes[1].envelopeB64,
  amount: '0.25',
  from: 'alice_99',
});
mkdirSync(new URL('../test/vectors/', import.meta.url), { recursive: true });
writeFileSync(
  new URL('../test/vectors/envelope-v1.json', import.meta.url),
  JSON.stringify({ format: 'FORMAT-v1 section 3/2/4', dst: 'ZCARD-V1-BLS12381G1_XMD:SHA-256_SSWU_RO_', mskHex: mk.mskHex, mpkHex: mk.mpkHex, envelopes, release, link }, null, 2) + '\n',
);
console.log('wrote test/vectors/envelope-v1.json');

// v=2 (FORMAT rev 3): a link whose two envelopes bind its fields.
const v2Fields = { network: 't' as const, height: 3_600_000, amount: '0.25', from: 'alice_99' };
const meta = linkMeta(v2Fields);
const v2Secret = detRandom('zcard v2 vector secret')(32);
const v2Env = [['1234', 'r'], ['5678', 's']].map(([xId, role]) => {
  const env = sealCard(v2Secret, xId, 't', mk.mpkHex, { meta, randomBytes: detRandom(`zcard v2 vector env ${role}`) });
  const identity = identityString(xId, envelopeSalt(env.bytes), 't');
  return { role, xId, identity, dHex: mockExtract(mk.msk, identity), envelopeHex: hex.encode(env.bytes) };
});
const v2Link = buildSealedLink({
  origin: 'https://zcard.example', ...v2Fields, recipient: hex.decode(v2Env[0].envelopeHex), sender: hex.decode(v2Env[1].envelopeHex),
});
writeFileSync(
  new URL('../test/vectors/envelope-v2.json', import.meta.url),
  JSON.stringify({ format: 'FORMAT rev 3: v=2 link, envelope version 0x02 binds linkMeta', mskHex: mk.mskHex, mpkHex: mk.mpkHex,
    meta, cardSecretHex: hex.encode(v2Secret), envelopes: v2Env, link: v2Link }, null, 2) + '\n',
);
console.log('wrote test/vectors/envelope-v2.json');
