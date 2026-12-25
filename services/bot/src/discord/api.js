// The few Discord REST calls the bot makes. Replies go out on the interaction's own token (valid 15 minutes), never as
// the bot in a channel: an app someone brought themselves can speak only in answer to their command or button.
export const DISCORD_API = 'https://discord.com/api/v10';
export const EPHEMERAL = 1 << 6; // "Only you can see this"
const HEADERS = { 'content-type': 'application/json', 'user-agent': 'DiscordBot (https://github.com/ryansgao/ZecDrop, 1)' };

/** The /zec command: usable by whoever added the app, in servers and in DMs and group chats between people. */
export const COMMANDS = Object.freeze([{
  name: 'zec',
  description: 'Send testnet ZEC to someone in this chat',
  type: 1,
  integration_types: [0, 1], // a server that added the app, and people who added it to themselves
  contexts: [0, 2], // servers, and DMs or groups between people; not the DM with the bot (the recipient is not there)
  options: [{
    type: 1,
    name: 'send',
    description: 'Send testnet ZEC to someone in this chat',
    options: [
      { type: 6, name: 'to', description: 'Who gets it', required: true },
      { type: 3, name: 'amount', description: 'In ZEC, like 0.01, or in dollars, like $5', required: true, max_length: 32 },
    ],
  }],
}]);

export function createApi({ appId, token, fetch = globalThis.fetch, base = DISCORD_API, timeoutMs = 10_000 }) {
  async function call(method, path, body, auth = false) {
    const r = await fetch(base + path, {
      method,
      headers: { ...HEADERS, ...(auth ? { authorization: `Bot ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    let j = null;
    try {
      j = text ? JSON.parse(text) : null;
    } catch {
      // not JSON: the status says enough
    }
    // Discord's own code and message only: a path here holds an interaction token.
    if (!r.ok) throw Object.assign(new Error(`Discord ${method} ${r.status}${j?.code ? ` (${j.code}: ${j.message})` : ''}`), { status: r.status });
    return j;
  }
  return {
    registerCommands: () => call('PUT', `/applications/${appId}/commands`, COMMANDS, true),
    /** The first answer to an interaction (within 3 s). type 4 = a message, 6 = "got it", nothing shown. */
    respond: (i, type, data) => call('POST', `/interactions/${i.id}/${i.token}/callback`, { type, ...(data ? { data } : {}) }),
    /** Another message on the same interaction. Returns the message, whose flags say whether others can see it. */
    followUp: (interactionToken, data) => call('POST', `/webhooks/${appId}/${interactionToken}?wait=true`, data),
    /** Rewrites the private reply the interaction made (or whose button it was). */
    editReply: (interactionToken, data) => call('PATCH', `/webhooks/${appId}/${interactionToken}/messages/@original`, data),
  };
}
