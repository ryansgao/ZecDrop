// The bot's only output. Built from three validated values and config: never from post text.
//   https://<host>/s#to=<recipient id>&a=<amount>&from=<sender id>     (FORMAT-v1 section 6)
import { formatZec } from './amount.js';

const ID_RE = /^[1-9][0-9]{0,19}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/;

export function assertHost(host) {
  if (typeof host !== 'string' || !HOST_RE.test(host)) throw new Error('bad send host');
  return host;
}

export function buildSendLink({ host, to, zats, from }) {
  assertHost(host);
  if (!ID_RE.test(to) || !ID_RE.test(from)) throw new Error('ids must be numeric X ids');
  return `https://${host}/s#to=${to}&a=${formatZec(zats)}&from=${from}`;
}

export function buildReplyText({ host, to, zats, from }) {
  const link = buildSendLink({ host, to, zats, from });
  return `Tap to make a sealed ${formatZec(zats)} ZEC card. The card key is made on your device; this bot never sees it. ${link}`;
}
