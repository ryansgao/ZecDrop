// Discord gateway client: one outbound WebSocket that brings the /zec commands and button presses (INTERACTION_CREATE).
// intents = 0: Discord sends no messages, members or presence, so this bot cannot read a chat. No port is opened and no
// library is used (Node's own WebSocket). Docs: https://docs.discord.com/developers/events/gateway (checked 2026-12-24).
const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
// 4004 bad token, 4010-4014 bad shard, version or intents: trying again answers the same.
const FATAL_CLOSE = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const MAX_BACKOFF_MS = 60_000;
/** Discord says hello and accepts the session within a second or two; a peer silent for this long is not there. */
const READY_MS = 20_000;

/**
 * Keeps one session open until `signal` aborts: identify, heartbeat (a missed answer reconnects), resume after a drop so
 * commands sent meanwhile still arrive, growing waits between failures. Resolves on abort, rejects on a fatal close.
 * `onInteraction(i)` is not awaited; its errors are the caller's.
 */
export async function runGateway({ token, onInteraction, onReady = () => {}, signal, log = () => {}, WebSocket = globalThis.WebSocket, url = GATEWAY_URL, random = Math.random, baseBackoffMs = 1000, readyMs = READY_MS }) {
  let session = null; // { id, url } to resume
  let seq = null;
  let failures = 0;

  /**
   * One connection. Resolves { code } when it is over. When this side ends it, that is at once: a dead peer never answers
   * the close, so waiting for the socket's own close event could leave the bot deaf for good.
   */
  const connect = () => new Promise((resolve) => {
    const ws = new WebSocket(session ? `${session.url}/?v=10&encoding=json` : url);
    let beat = null;
    let acked = true;
    const over = (code) => {
      clearTimeout(beat);
      clearInterval(beat);
      clearTimeout(unready);
      signal?.removeEventListener('abort', stop);
      ws.onmessage = ws.onclose = () => {}; // a late word from this socket is not this session's any more
      resolve({ code });
    };
    const leave = (code, reason) => {
      over(code);
      ws.close(code, reason);
    };
    const unready = setTimeout(() => leave(4000, 'not ready in time'), readyMs);
    const send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
    const heartbeat = () => {
      if (!acked) return leave(4000, 'no heartbeat answer');
      acked = false;
      send({ op: 1, d: seq });
    };
    const stop = () => leave(1000);
    signal?.addEventListener('abort', stop, { once: true });
    ws.onmessage = (ev) => {
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.s) seq = m.s;
      if (m.op === 10) {
        const every = m.d.heartbeat_interval;
        beat = setTimeout(() => {
          heartbeat();
          beat = setInterval(heartbeat, every);
        }, every * random());
        if (session) send({ op: 6, d: { token, session_id: session.id, seq } });
        else send({ op: 2, d: { token, intents: 0, properties: { os: 'linux', browser: 'zecdrop', device: 'zecdrop' } } });
      } else if (m.op === 11) acked = true;
      else if (m.op === 1) send({ op: 1, d: seq });
      else if (m.op === 7) leave(4000, 'asked to reconnect');
      else if (m.op === 9) {
        if (!m.d) (session = null, seq = null);
        leave(4000, 'invalid session');
      } else if (m.t === 'READY') {
        clearTimeout(unready);
        failures = 0;
        session = { id: m.d.session_id, url: m.d.resume_gateway_url };
        log({ event: 'gateway_ready' });
        onReady();
      } else if (m.t === 'RESUMED') {
        clearTimeout(unready);
        failures = 0;
        log({ event: 'gateway_resumed' });
        onReady();
      } else if (m.t === 'INTERACTION_CREATE') onInteraction(m.d);
    };
    ws.onerror = () => {}; // a close follows
    ws.onclose = (ev) => over(ev.code);
  });

  while (!signal?.aborted) {
    const { code } = await connect();
    if (signal?.aborted) return;
    if (FATAL_CLOSE.has(code)) throw new Error(`Discord closed the connection for good (code ${code})`);
    failures += 1;
    if (failures > 3) session = null; // resuming keeps failing: start a new session
    const wait = Math.min(baseBackoffMs * 2 ** (failures - 1), MAX_BACKOFF_MS) * (0.5 + random() / 2);
    log({ event: 'gateway_closed', code, retry_ms: Math.round(wait) });
    await new Promise((r) => {
      const t = setTimeout(r, wait);
      signal?.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
    });
  }
}
