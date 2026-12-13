#!/usr/bin/env node
// Read-only live check (src/livecheck.js). Same env as the service in dry/real mode (README "Configuration").
// Posts nothing. Exit 0 when the token, account and mention query look right, 1 otherwise.
//   docker compose -f deploy/compose.yml -p zecdrop --profile bot run --rm bot node bin/live-check.mjs
import { RefreshingAuth } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { FIRST_MENTION_CHECKLIST, liveCheck } from '../src/livecheck.js';
import { RealXClient } from '../src/xclient.js';

let cfg;
try {
  cfg = loadConfig({ BOT_STATE_PATH: '(unused)', ...process.env, X_MODE: 'dry' }); // the live check keeps no state
} catch (e) {
  console.error(e.message.replace(/^X_MODE=dry refuses to start without: /, 'The live check needs: '));
  process.exit(2);
}
const auth = new RefreshingAuth({ path: cfg.tokensPath, clientId: cfg.clientId, clientSecret: cfg.clientSecret, log: (e) => console.error(JSON.stringify(e)) });
const client = new RealXClient({ auth, botUserId: cfg.botUserId, fieldsParam: cfg.fieldsParam });
const r = await liveCheck({ client, botUserId: cfg.botUserId, botHandle: cfg.botHandle });
console.log('\nOn the first real mention, check:');
FIRST_MENTION_CHECKLIST.forEach((c, i) => console.log(`${i + 1}. ${c}`));
process.exit(r.ok ? 0 : 1);
