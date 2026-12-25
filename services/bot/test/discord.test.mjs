// The Discord bot (src/discord): the command's private reply, the message only after the money is seen, at most once,
// the Post it button, the refusals; and the gateway client against a real local WebSocket-shaped stand-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, EPHEMERAL, createApi } from '../src/discord/api.js';
import { createDiscordBot, readCommandAmount } from '../src/discord/bot.js';
import { runGateway } from '../src/discord/gateway.js';
import { SpendGuard } from '../src/limits.js';
import { privateKeyFromSeed, publicKeyFromRaw, publicKeyHex, verifyRequest } from '../src/request.js';
import { MemoryState } from '../src/state.js';

const KEY = privateKeyFromSeed(new Uint8Array(32).fill(9));
const PUB = publicKeyFromRaw(publicKeyHex(KEY));
const ANN = '1570000000000000007';
const BOB = '1570000000000000001';
const CARD = 'AbCdEfGhIjKlMnOp';
const EXTERNAL = String(1n << 50n);
let nextId = 1585946691356332000n;

function command({ to = { id: BOB, username: 'bob.b' }, amount = '0.01', from = ANN, permissions = EXTERNAL, context = 0, owners = { 1: ANN } } = {}) {
  const user = { id: from, username: 'ann' };
  return {
    id: String(nextId++), token: `tok-${nextId}`, type: 2, context, authorizing_integration_owners: owners,
    ...(context === 0 ? { member: { user, permissions } } : { user }),
    data: { name: 'zec', options: [{ name: 'send', type: 1, options: [{ name: 'to', type: 6, value: to.id }, { name: 'amount', type: 3, value: amount }] }], resolved: { users: { [to.id]: to } } },
  };
}
const press = (custom_id, from = ANN) => ({ id: String(nextId++), token: `tok-${nextId}`, type: 3, member: { user: { id: from }, permissions: EXTERNAL }, data: { custom_id } });

/** The bot on a stepped clock: each `sleep` advances it; `site` is what GET /requests answers. */
function rig({ followFlags = 0, failFollow = null, failRespond = null, state = new MemoryState() } = {}) {
  const clock = { t: Date.UTC(2026, 11, 24, 12) };
  const calls = [];
  const site = { answer: { status: 'open' }, reads: 0 };
  let release = null;
  const api = {
    respond: async (i, type, data) => {
      calls.push({ op: 'respond', token: i.token, type, data });
      if (failRespond) throw failRespond;
    },
    followUp: async (token, data) => {
      calls.push({ op: 'followUp', token, data });
      if (failFollow && !(data.flags & EPHEMERAL)) throw failFollow;
      return { id: '1', flags: data.flags ?? followFlags };
    },
    editReply: async (token, data) => void calls.push({ op: 'edit', token, data }),
  };
  const bot = createDiscordBot({
    api, state, requestKey: KEY, host: 'zec.example', now: () => clock.t,
    guard: new SpendGuard({ replyCostMicroUsd: 0 }, { now: () => clock.t, saved: state.guard }),
    status: { read: async () => (site.reads++, site.answer) },
    sleep: (ms) => new Promise((r) => (release = () => ((clock.t += ms), r()))),
  });
  /** Lets every waiting poll run once. */
  const tick = async (n = 1) => {
    for (let k = 0; k < n; k++) {
      release?.();
      for (let j = 0; j < 20; j++) await null;
    }
  };
  return { api, bot, calls, site, clock, tick, state, publics: () => calls.filter((c) => c.op === 'followUp' && !(c.data.flags & EPHEMERAL)) };
}

test('/zec send: a private reply with a Pay link signed by this bot, and nothing in the chat', async () => {
  const r = rig();
  const i = command();
  const e = r.clock.t / 1000 + 86400;
  await r.bot.onInteraction(i);
  await r.tick(5);
  assert.equal(r.calls.length, 1);
  const { type, data } = r.calls[0];
  assert.deepEqual([type, data.flags], [4, EPHEMERAL]);
  const [pay, post] = data.components[0].components;
  const url = new URL(pay.url);
  assert.ok(pay.url.length <= 512 && post.custom_id.length <= 100, "Discord's limits");
  assert.equal(url.pathname, `/r/d${i.id}`);
  assert.deepEqual(verifyRequest(PUB, url.hash.slice(1)), { n: 't', p: `d${i.id}`, from: `d${ANN}`, to: `d${BOB}`, h: 'bob.b', a: '0.01', u: 'zec', e });
  assert.equal(r.publics().length, 0);
});

test('the chat is told once the money is seen: names the recipient, pings only them, no amount, one time', async () => {
  const r = rig();
  await r.bot.onInteraction(command());
  r.site.answer = { status: 'sent', card: CARD };
  await r.tick(3);
  assert.equal(r.publics().length, 0, 'sent is not paid');
  r.site.answer = { status: 'sent', card: CARD, paid: true };
  await r.tick(4);
  const [msg, ...more] = r.publics();
  assert.equal(more.length, 0);
  assert.match(msg.data.content, new RegExp(`^<@${BOB}>, <@${ANN}> sent you testnet ZEC`));
  assert.doesNotMatch(msg.data.content, /0\.01/);
  assert.deepEqual(msg.data.allowed_mentions, { users: [BOB] });
  assert.equal(msg.data.components[0].components[0].url, `https://zec.example/d/${CARD}`);
  const edit = r.calls.at(-1);
  assert.equal(edit.op, 'edit');
  assert.match(edit.data.content, /Paid and posted/);
  assert.deepEqual(edit.data.components, [], 'no button left to press');
});

test('money after 15 minutes: watching stops, Post it posts, and a second press does not', async () => {
  const r = rig();
  await r.bot.onInteraction(command());
  const id = r.calls[0].data.components[0].components[1].custom_id;
  await r.tick(200);
  assert.equal(r.bot.watching.size, 0);
  const reads = r.site.reads;
  await r.tick(5);
  assert.equal(r.site.reads, reads, 'no polling past the token');
  r.site.answer = { status: 'sent', card: CARD, paid: true };
  await r.bot.onInteraction(press(id));
  assert.equal(r.publics().length, 1);
  await r.bot.onInteraction(press(id));
  assert.equal(r.publics().length, 1);
  assert.match(r.calls.at(-1).data.content, /posted already/);
});

test('Post it before the money: said privately, then posted by itself on the new token; the old watch stands down', async () => {
  const r = rig();
  await r.bot.onInteraction(command());
  const id = r.calls[0].data.components[0].components[1].custom_id;
  const p = press(id);
  await r.bot.onInteraction(p);
  assert.match(r.calls.at(-1).data.content, /isn't paid yet/);
  assert.equal(r.calls.at(-1).data.flags, EPHEMERAL);
  r.site.answer = { status: 'sent', card: CARD, paid: true };
  await r.tick(4);
  assert.deepEqual(r.publics().map((c) => c.token), [p.token]);
});

test('a restart keeps what was posted, and the button still works for what was not', async () => {
  const a = rig();
  await a.bot.onInteraction(command());
  const done = a.calls[0].data.components[0].components[1].custom_id;
  a.site.answer = { status: 'sent', card: CARD, paid: true };
  await a.tick(2);
  await a.bot.onInteraction(command());
  const open = a.calls.filter((c) => c.op === 'respond').at(-1).data.components[0].components[1].custom_id;
  const b = rig({ state: new MemoryState(JSON.parse(JSON.stringify(a.state))) });
  b.site.answer = { status: 'sent', card: CARD, paid: true };
  await b.bot.onInteraction(press(done));
  assert.equal(b.publics().length, 0);
  await b.bot.onInteraction(press(open));
  assert.equal(b.publics().length, 1);
});

test('Discord refuses the message: the sender hears it and the button may try again; no answer at all: never posted twice', async () => {
  const paid = { status: 'sent', card: CARD, paid: true };
  const r = rig({ failFollow: Object.assign(new Error('403'), { status: 403 }) });
  await r.bot.onInteraction(command());
  const id = r.calls[0].data.components[0].components[1].custom_id;
  r.site.answer = paid;
  await r.tick(2);
  assert.match(r.calls.at(-1).data.content, /Tap Post it/);
  await r.bot.onInteraction(press(id));
  assert.equal(r.publics().length, 2, 'tried again');
  const lost = rig({ failFollow: new Error('timeout') });
  await lost.bot.onInteraction(command());
  lost.site.answer = paid;
  await lost.tick(2);
  assert.match(lost.calls.at(-1).data.content, new RegExp(`https://zec.example/d/${CARD}`));
  await lost.bot.onInteraction(press(lost.calls[0].data.components[0].components[1].custom_id));
  assert.equal(lost.publics().length, 1);
  assert.match(lost.calls.at(-1).data.content, new RegExp(`posted already.*https://zec.example/d/${CARD}`), 'and the link, in case it is not there');
});

test('an answer Discord refused costs the sender nothing; one whose fate is unknown still counts', async () => {
  const late = rig({ failRespond: Object.assign(new Error('Unknown interaction'), { status: 404 }) });
  for (let k = 0; k < 12; k++) await late.bot.onInteraction(command());
  assert.equal(late.calls.filter((c) => c.data.components.length).length, 12, 'never told of a limit');
  assert.equal(late.bot.watching.size, 0);
  const { requests, senderHits, senderZats, globalZats } = late.state.guard;
  assert.deepEqual([Object.values(requests ?? {}).flat().length, Object.keys(senderHits).length, globalZats], [0, 0, '0']);
  assert.ok(Object.values(senderZats).every((v) => v === '0'));
  const unknown = rig({ failRespond: new Error('timeout') });
  for (let k = 0; k < 4; k++) await unknown.bot.onInteraction(command());
  assert.match(unknown.calls.at(-1).data.content, /3 sends/);
});

test('a stop waits for the message being posted and starts no other', async () => {
  const r = rig();
  const { followUp } = r.api;
  let arrive;
  r.api.followUp = (...a) => new Promise((res) => (arrive = () => res(followUp(...a))));
  await r.bot.onInteraction(command());
  const button = r.calls[0].data.components[0].components[1].custom_id;
  await r.bot.onInteraction(command());
  const other = r.calls[1].data.components[0].components[1].custom_id;
  r.site.answer = { status: 'sent', card: CARD, paid: true };
  const first = r.bot.onInteraction(press(button));
  await r.tick(0);
  for (let k = 0; k < 20; k++) await null;
  let done = false;
  const settled = r.bot.settle(5000).then(() => (done = true));
  await r.bot.onInteraction(press(other));
  assert.equal(done, false);
  arrive();
  await Promise.all([settled, first]);
  assert.equal(r.publics().length, 1);
  assert.equal(r.state.replied.size, 1, 'the other one can still be posted after the restart');
});

test('a chat that hid the message anyway: the sender gets the link to pass on', async () => {
  const r = rig({ followFlags: EPHEMERAL });
  await r.bot.onInteraction(command());
  r.site.answer = { status: 'sent', card: CARD, paid: true };
  await r.tick(2);
  assert.match(r.calls.at(-1).data.content, /hides my messages/);
});

test('refused before any money: yourself, an app, a server that hides such apps, a bad amount, too many at once', async () => {
  const said = async (o, before = () => {}) => {
    const r = rig();
    await before(r);
    r.calls.length = 0;
    await r.bot.onInteraction(command(o));
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].data.flags, EPHEMERAL);
    assert.deepEqual(r.calls[0].data.components, []);
    return r.calls[0].data.content;
  };
  assert.match(await said({ to: { id: ANN, username: 'ann' } }), /That's you/);
  assert.match(await said({ to: { id: '5', username: 'mee6', bot: true } }), /app/);
  assert.match(await said({ permissions: '0' }), /hides messages/);
  assert.match(await said({ amount: 'lots' }), /can't read/);
  assert.match(await said({ amount: '0.01 zec please' }), /can't read/);
  assert.match(await said({ amount: '5' }), /Between 0.001 and 1 ZEC/);
  assert.match(await said({}, async (r) => { for (let k = 0; k < 3; k++) await r.bot.onInteraction(command()); }), /3 sends/);
  // The same permission does not matter in a DM, nor where the server itself added the app.
  for (const o of [{ context: 2, permissions: '0' }, { permissions: '0', owners: { 0: '77' } }]) {
    const r = rig();
    await r.bot.onInteraction(command(o));
    assert.equal(r.calls[0].data.components.length, 1);
  }
});

test('amounts: ZEC and dollars, whole text only', () => {
  assert.equal(readCommandAmount('0.010').amount, '0.01');
  assert.deepEqual([readCommandAmount('$5').unit, readCommandAmount('$5').amount, readCommandAmount('5 usd').unit], ['usd', '5', 'usd']);
  for (const bad of ['', '1,000', '-1', '1e3', '0.01 0.02', '@bob']) assert.ok(readCommandAmount(bad).error, bad);
});

test('api: an error names Discord\'s code, never the interaction token; the command asks for nothing it should not', async () => {
  const api = createApi({ appId: '1', token: 'T', fetch: async () => Response.json({ code: 50001, message: 'Missing Access' }, { status: 403 }) });
  await assert.rejects(api.followUp('SECRET-TOKEN', {}), (e) => e.status === 403 && /50001/.test(e.message) && !/SECRET/.test(e.message));
  assert.deepEqual(COMMANDS[0].contexts, [0, 2]);
});

test('gateway: identifies with no intents, resumes after a drop, stops for good on a refused token', async () => {
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      Object.assign(this, { url, readyState: 1, sent: [] });
      sockets.push(this);
      setImmediate(() => this.onmessage({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }) }));
    }
    send(s) {
      this.sent.push(JSON.parse(s));
    }
    close(code) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      setImmediate(() => this.onclose({ code }));
    }
    say(o) {
      this.onmessage({ data: JSON.stringify(o) });
    }
  }
  const got = [];
  const until = async (f) => {
    for (let k = 0; k < 500 && !f(); k++) await new Promise((r) => setTimeout(r, 2));
    assert.ok(f());
  };
  const run = runGateway({ token: 'T', WebSocket: FakeSocket, baseBackoffMs: 1, onInteraction: (i) => got.push(i.id) });
  run.catch(() => {});
  await until(() => sockets[0]?.sent.length);
  assert.deepEqual([sockets[0].sent[0].op, sockets[0].sent[0].d.intents], [2, 0]);
  sockets[0].say({ t: 'READY', s: 1, op: 0, d: { session_id: 'S', resume_gateway_url: 'wss://resume.example' } });
  sockets[0].say({ t: 'INTERACTION_CREATE', s: 2, op: 0, d: { id: 'one' } });
  sockets[0].say({ op: 7 });
  await until(() => sockets[1]?.sent.length);
  assert.match(sockets[1].url, /^wss:\/\/resume\.example/);
  assert.deepEqual(sockets[1].sent[0], { op: 6, d: { token: 'T', session_id: 'S', seq: 2 } });
  sockets[1].say({ op: 9, d: false });
  await until(() => sockets[2]?.sent.length);
  assert.equal(sockets[2].sent[0].op, 2, 'a session Discord forgot starts anew');
  assert.deepEqual(got, ['one']);
  sockets[2].close(4004);
  await assert.rejects(run, /4004/);
});

test('gateway: a peer that went silent or never said hello is left at once for a new connection; a stop does not wait for it', async () => {
  const sockets = [];
  let hello = false;
  // The other end is gone: close() starts, and its close event never comes.
  class DeadSocket {
    constructor() {
      Object.assign(this, { readyState: 1, sent: [], closed: null });
      sockets.push(this);
      if (hello) setImmediate(() => this.onmessage({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 10 } }) }));
    }
    send(s) {
      this.sent.push(JSON.parse(s));
      if (this.sent.at(-1).op === 2) this.onmessage({ data: JSON.stringify({ t: 'READY', s: 1, op: 0, d: { session_id: 'S', resume_gateway_url: 'wss://r' } }) });
    }
    close(code) {
      this.closed = code;
    }
  }
  const until = async (f) => {
    for (let k = 0; k < 500 && !f(); k++) await new Promise((r) => setTimeout(r, 2));
    assert.ok(f());
  };
  const ac = new AbortController();
  const got = [];
  const run = runGateway({ token: 'T', WebSocket: DeadSocket, baseBackoffMs: 1, readyMs: 30, signal: ac.signal, onInteraction: (i) => got.push(i.id) });
  await until(() => sockets.length === 2);
  assert.equal(sockets[0].closed, 4000, 'no hello');
  hello = true;
  const ready = () => sockets.find((s) => s.sent[0]?.op === 2 && s.closed);
  await until(ready);
  assert.equal(ready().closed, 4000, 'no heartbeat answer');
  ready().onmessage({ data: JSON.stringify({ t: 'INTERACTION_CREATE', s: 9, op: 0, d: { id: 'late' } }) });
  assert.deepEqual(got, [], 'a left socket is not listened to');
  ac.abort();
  await run;
});
