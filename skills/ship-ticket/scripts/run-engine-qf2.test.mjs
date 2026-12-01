/**
 * Q-F2: a worker that reports `blockers` in its ship-ticket-report is never recorded `done`.
 * Real engine, fake provider CLI. The recovery is the existing failed->pending mark.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { init, drive, mark } from './run-engine.mjs';
import { POSIX, fixture } from './engine-test-fixture.mjs';

const SKIP = POSIX ? false : 'known Windows quiescence limit N7: a node never reaches done, so this path cannot run on Windows';
const write = { 'src/a.txt': 'a1' };

test('Q-F2 negative: exit 0 with a non-empty blockers list fails the node, with the blocker in the reason', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { behaviour: { a: { write, report: { blockers: ['vitest denied: cannot observe RED'] } } } });
  await init(fx.ctx());
  const s = await drive(fx.ctx());
  assert.equal(s.nodes.a.state, 'failed');
  const j = s.judgments.find(x => x.code === 'node_failed' && x.node === 'a');
  assert.ok(j, 'surfaced as a node_failed judgment');
  assert.match(j.reason, /worker reported blockers: vitest denied: cannot observe RED/);
});

test('Q-F2 positive: a structured report with no blockers (and a failing red_seen) still completes the node', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { behaviour: { a: { write, report: { tests: [{ cmd: 'npx vitest', result: 'fail' }], red_seen: ['spec one'] } } } });
  await init(fx.ctx());
  assert.equal((await drive(fx.ctx())).nodes.a.state, 'done');
});

test('Q-F2 positive: a worker with no report block keeps the existing behaviour (done)', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { behaviour: { a: { write } } });
  await init(fx.ctx());
  assert.equal((await drive(fx.ctx())).nodes.a.state, 'done');
});

test('Q-F2 recovery: a blocked node is re-run through the existing failed->pending mark and goes back to pending with the retry counted', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { behaviour: { a: { write, report: { blockers: ['x'] } } } });
  await init(fx.ctx());
  assert.equal((await drive(fx.ctx())).nodes.a.state, 'failed');
  const m = await mark(fx.ctx({ node: 'a', transition: 'failed->pending', reason: 'permissions fixed' }));
  assert.equal(m.nodes.a.state, 'pending');
  assert.equal(m.nodes.a.retries, 1);
});
