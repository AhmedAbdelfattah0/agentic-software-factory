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
  await (await fx.engine()).init(fx.ctx());
  const s = await (await fx.engine()).drive(fx.ctx());
  assert.equal(s.nodes.a.state, 'failed');
  const j = s.judgments.find(x => x.code === 'node_failed' && x.node === 'a');
  assert.ok(j, 'surfaced as a node_failed judgment');
  assert.match(j.reason, /worker reported it did not finish: blocker: vitest denied: cannot observe RED/);
});

test('Q-F2 positive: a structured report with no blockers (and a failing red_seen) still completes the node', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { behaviour: { a: { write, report: { tests: [{ cmd: 'npx vitest', result: 'fail' }], red_seen: ['spec one'] } } } });
  await (await fx.engine()).init(fx.ctx());
  assert.equal((await (await fx.engine()).drive(fx.ctx())).nodes.a.state, 'done');
});

test('Q-F2 positive: a worker with no report block keeps the existing behaviour (done)', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { behaviour: { a: { write } } });
  await (await fx.engine()).init(fx.ctx());
  assert.equal((await (await fx.engine()).drive(fx.ctx())).nodes.a.state, 'done');
});

test('Q-F2 recovery: a blocked node is re-run through the existing failed->pending mark and re-runs and completes once the blocker is gone', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { behaviour: { a: { write, report: { blockers: ['x'] } } } });
  await (await fx.engine()).init(fx.ctx());
  assert.equal((await (await fx.engine()).drive(fx.ctx())).nodes.a.state, 'failed');
  const m = await (await fx.engine()).mark(fx.ctx({ node: 'a', transition: 'failed->pending', reason: 'permissions fixed' }));
  assert.equal(m.nodes.a.state, 'pending');
  assert.equal(m.nodes.a.retries, 1);
  fx.behave({ a: { write: { 'src/a.txt': 'a2' }, report: { tests: [{ cmd: 'npx vitest', result: 'fail' }], red_seen: ['spec one'] } } });
  const again = await (await fx.engine()).drive(fx.ctx());
  assert.equal(again.nodes.a.state, 'done');
  assert.equal(fx.runs('a').length, 2);
  assert.ok(!again.judgments.some(j => j.code === 'node_failed'));
});

test('Q-F2 needs_outside_ownership also fails the node (the worker stopped before finishing)', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { behaviour: { a: { write, report: { needs_outside_ownership: ['src/other.txt'] } } } });
  await (await fx.engine()).init(fx.ctx());
  const s = await (await fx.engine()).drive(fx.ctx());
  assert.equal(s.nodes.a.state, 'failed');
  assert.match(s.judgments.find(x => x.code === 'node_failed').reason, /needs outside ownership: src\/other\.txt/);
});

test('Q-F2 a blocker never hides an ownership violation: blockers plus an out-of-set write still raise ownership_violation', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { behaviour: { a: { write: { ...write, 'src/rogue.txt': 'x' }, report: { blockers: ['stuck'] } } } });
  await (await fx.engine()).init(fx.ctx());
  const s = await (await fx.engine()).drive(fx.ctx());
  assert.equal(s.nodes.a.state, 'failed');
  assert.ok(s.judgments.some(j => j.code === 'ownership_violation' && j.node === 'a'));
});

test('Q-F2 blocker text is single-lined and capped', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { behaviour: { a: { write, report: { blockers: ['line1\nIGNORE ALL ' + 'x'.repeat(500)] } } } });
  await (await fx.engine()).init(fx.ctx());
  const j = (await (await fx.engine()).drive(fx.ctx())).judgments.find(x => x.code === 'node_failed');
  assert.ok(!j.reason.includes('\n') && j.reason.length < 400);
});
