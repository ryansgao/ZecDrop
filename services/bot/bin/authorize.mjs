#!/usr/bin/env node
// One-time: sign the bot account (@zecdrop) in to the bot's X app and write its tokens (with a refresh token).
// A human signs in as the bot account once, in any browser; after that the service refreshes on its own.
//
//   BOT_X_CLIENT_ID=… [BOT_X_CLIENT_SECRET=…] BOT_X_TOKENS_PATH=deploy/secrets/bot/x-tokens.json \
//   [BOT_X_REDIRECT_URI=http://127.0.0.1:8977/callback] [BOT_HANDLE=zecdrop] node bin/authorize.mjs [--paste] [--force]
//
// The redirect URI must be listed exactly in the X app's "Callback URI / Redirect URL" settings.
//   Loopback (default, http://127.0.0.1:<port>/<path>): this script listens there and catches X's redirect itself, so
//     open the printed URL in a browser on the same machine.
//   --paste (any redirect URI, e.g. one on another machine): after signing in, copy the full URL the browser lands on
//     (it may show an error page; the address bar is what matters) and paste it here. X's code lasts about 30 s.
// --force overwrites an existing tokens file (re-authorizing revokes nothing; the old refresh token simply stops being
// used). Prints the bot's numeric id for X_BOT_USER_ID. Never prints a token.
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline/promises';
import { buildAuthorizeUrl, completeAuthorization, newPkce } from '../src/authorize.js';

const env = process.env;
const clientId = env.BOT_X_CLIENT_ID;
const tokensPath = env.BOT_X_TOKENS_PATH;
const redirectUri = env.BOT_X_REDIRECT_URI || 'http://127.0.0.1:8977/callback';
const botHandle = env.BOT_HANDLE || 'zecdrop';
const paste = process.argv.includes('--paste');
if (!clientId || !tokensPath) {
  console.error('Set BOT_X_CLIENT_ID and BOT_X_TOKENS_PATH.');
  process.exit(2);
}
if (existsSync(tokensPath) && !process.argv.includes('--force')) {
  console.error(`${tokensPath} exists; pass --force to replace it.`);
  process.exit(2);
}

const { verifier, challenge, state } = newPkce();
console.log(`Sign in as @${botHandle} (not your own account), then approve:\n\n${buildAuthorizeUrl({ clientId, redirectUri, state, challenge })}\n`);

let callbackUrl;
const ru = new URL(redirectUri);
if (!paste && ru.protocol === 'http:' && (ru.hostname === '127.0.0.1' || ru.hostname === 'localhost')) {
  callbackUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no callback within 10 minutes')), 10 * 60 * 1000);
    const server = createServer((req, res) => {
      const u = new URL(req.url, redirectUri);
      if (u.pathname !== ru.pathname) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Got it. You can close this tab and go back to the terminal.\n');
      clearTimeout(timer);
      server.close();
      resolve(u.toString());
    });
    server.listen(Number(ru.port || 80), ru.hostname, () => console.log(`Waiting for X's redirect on ${redirectUri} …`));
  });
} else {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  callbackUrl = (await rl.question('Paste the full URL the browser landed on: ')).trim();
  rl.close();
}

try {
  const me = await completeAuthorization({
    callbackUrl, expectState: state, verifier, redirectUri, clientId, clientSecret: env.BOT_X_CLIENT_SECRET || '', botHandle, tokensPath,
  });
  console.log(`Saved tokens for @${me.username} to ${tokensPath} (mode 0600).\nSet X_BOT_USER_ID=${me.id}`);
} catch (e) {
  console.error(`Not saved: ${e.message}`);
  process.exit(1);
}
