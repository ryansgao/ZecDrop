import test from 'node:test';
import assert from 'node:assert/strict';
import { openTimeNotice } from './open-time.mjs';

const steps = (ms) => [{ step: 'x', ok: true }, { timings: { open1: { openedToAmountMs: ms, blocksScanned: 42359 } } }];

test('a fast open says nothing', () => {
  assert.deepEqual(openTimeNotice(steps(1560)), { slowOpen: false, notices: [] });
});
test('the first slow open is said, also when older log lines never recorded it', () => {
  const r = openTimeNotice(steps(46546), '{"ok":true}\nnot json\n');
  assert.equal(r.slowOpen, true);
  assert.equal(r.notices[0].id, 'slow-open');
  assert.match(r.notices[0].text, /47 s .*42359 blocks/);
});
test('it is not repeated while it stays slow, and is said again after a fast run', () => {
  assert.equal(openTimeNotice(steps(46546), '{"slowOpen":true}').notices.length, 0);
  assert.equal(openTimeNotice(steps(46546), '{"slowOpen":true}\n{"slowOpen":false}\n').notices.length, 1);
});
test('a run with no timing neither says nor resets anything', () => {
  assert.deepEqual(openTimeNotice([{ step: 'x', ok: false }]), { slowOpen: null, notices: [] });
  assert.equal(openTimeNotice(steps(46546), '{"slowOpen":true}\n{"slowOpen":null}').notices.length, 0);
});
