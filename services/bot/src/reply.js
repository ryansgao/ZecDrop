// The bot's only output. Built from validated values and config: never from post text.
//   Tap to confirm. Only you can approve it. https://<host>/r/<post id>#<signed request>   (one-tap, FORMAT-v1 6.1;
//     when the bot has a request key and knows the recipient's numeric id)
//   I didn't understand that. Try: @<bot> send @<name> $5                                    (help, at most 1 a sender a day)
//   https://<host>/s#to=<recipient id>&a=<amount>&from=<sender id>     (FORMAT-v1 section 6)
//   https://<host>/s#h=<handle>&a=<amount>&from=<sender id>            only when no recipient id is known (FORMAT-v1
//     section 6, rev 8: the send page looks the handle up and seals to the id it gets back, behind the same tick)
// The wording follows the send page (web/send.html: title "Send ZEC · ZecDrop", "Only the X account you pick can open
// it.", amounts shown as "testnet ZEC"). The bot is testnet only.
import { formatZec } from './amount.js';

export const DEFAULT_HOST = 'zecdrop.ships.sh';
export const UNIT_LABEL = 'testnet ZEC';
const ID_RE = /^[1-9][0-9]{0,19}$/;
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/;

export function assertHost(host) {
  if (typeof host !== 'string' || !HOST_RE.test(host)) throw new Error('bad send host');
  return host;
}

/** `to` (numeric id) wins; `handle` is used only when `to` is null. */
export function buildSendLink({ host, to = null, handle = null, zats, from }) {
  assertHost(host);
  if (!ID_RE.test(from)) throw new Error('ids must be numeric X ids');
  let who;
  if (to !== null) {
    if (!ID_RE.test(to)) throw new Error('ids must be numeric X ids');
    who = `to=${to}`;
  } else {
    if (!HANDLE_RE.test(handle ?? '')) throw new Error('no recipient');
    who = `h=${handle}`;
  }
  return `https://${host}/s#${who}&a=${formatZec(zats)}&from=${from}`;
}

export const REQUEST_REPLY_TEXT = 'Tap to confirm. Only you can approve it.';

/** The one-tap reply: fixed words and the signed link. Names no one and no amount in its text (design 1.1 step 3). */
export function buildRequestReplyText(link) {
  if (!/^https:\/\/[^\s#]+\/r\/[1-9][0-9]{0,19}#[A-Za-z0-9_=&.-]+$/.test(link)) throw new Error('bad request link');
  return `${REQUEST_REPLY_TEXT} ${link}`;
}

/**
 * The help reply (design 1.2): a fixed template, no link, nothing from the post. "@<name>" is not a valid handle, so the
 * text mentions no real account (X restricts programmatic @mentions, 2026-02-23); "@name" would mention whoever owns it.
 * Without a request key the bot reads ZEC only, so the example is a ZEC amount then.
 */
export function buildHelpText({ botHandle, usd }) {
  if (!HANDLE_RE.test(botHandle)) throw new Error('bad bot handle');
  return `I didn't understand that. Try: @${botHandle} send @<name> ${usd ? '$5' : '0.01'}`;
}

export function buildReplyText({ host, to = null, handle = null, zats, from }) {
  const link = buildSendLink({ host, to, handle, zats, from });
  return `Send ZEC · ZecDrop: ${formatZec(zats)} ${UNIT_LABEL}. Only the X account you pick can open it. ` +
    `The card key is made on your device; this bot never sees it. ${link}`;
}
