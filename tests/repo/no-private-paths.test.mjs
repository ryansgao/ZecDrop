// The repo is public; the maintainers' working notes live in an untracked notes/ folder. No tracked file may point
// into it (a path there is a dead link for every reader and says what the private folder holds).
//   node --test tests/repo/*.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SELF = 'tests/repo/no-private-paths.test.mjs';

test('no tracked text file points into the untracked notes/ folder', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8' }).split('\0').filter(Boolean);
  const hits = [];
  for (const f of files) {
    if (f === SELF || /\.(wasm|png|jpe?g|gif|ico|mov|mp4|woff2?|ttf|zip|gz)$/i.test(f)) continue;
    let text;
    try { text = readFileSync(path.join(repo, f), 'utf8'); } catch { continue; }
    if (text.includes('\0')) continue; // binary
    text.split('\n').forEach((line, i) => { if (/(^|[^\w.-])notes\/[\w.-]/.test(line)) hits.push(`${f}:${i + 1}`); });
  }
  assert.deepEqual(hits, [], `tracked files point into notes/: ${hits.join(', ')}`);
});
