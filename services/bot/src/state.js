// Bot state: newest mention id seen, whether the first-run backlog skip has happened, ids already answered (reply at
// most once), the senders who said "stop" (never answered again: X's developer rules), and the spend guard.
// FileState writes atomically (tmp + rename). Holds no secrets: ids, counters and dates only.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const MAX_REPLIED = 5000;

export class MemoryState {
  constructor(data = {}) {
    this.sinceId = data.sinceId ?? null;
    // Set by the first poll even when it finds no mentions (a new account has none, so sinceId stays null), so later
    // polls never take the first real mention for backlog. A sinceId alone also means the bootstrap happened.
    this.bootstrapped = data.bootstrapped === true;
    this.replied = new Set(data.replied ?? []);
    // Never trimmed: dropping an id would answer someone who asked never to be answered again.
    this.stopped = new Set(data.stopped ?? []);
    this.guard = data.guard ?? null;
  }
  isStopped(id) {
    return this.stopped.has(id);
  }
  stop(id) {
    this.stopped.add(id);
  }
  hasReplied(id) {
    return this.replied.has(id);
  }
  markReplied(id) {
    this.replied.add(id);
    if (this.replied.size > MAX_REPLIED) this.replied.delete(this.replied.values().next().value);
  }
  toJSON() {
    return { sinceId: this.sinceId, bootstrapped: this.bootstrapped, replied: [...this.replied], stopped: [...this.stopped], guard: this.guard };
  }
  save(guard) {
    if (guard) this.guard = guard.toJSON();
  }
}

export class FileState extends MemoryState {
  constructor(path) {
    super(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});
    this.path = path;
  }
  save(guard) {
    if (guard) this.guard = guard.toJSON();
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.toJSON()) + '\n', { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}
