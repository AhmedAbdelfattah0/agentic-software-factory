/**
 * Q-F1 (auto permission mode widens what a claude worker can run): a worker's commit, branch switch or stash is an
 * ownership violation, because the working-tree diff alone would hide it. Real engine, fake provider CLI.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { init, drive } from './run-engine.mjs';
import * as io from './engine-io.mjs';
import { POSIX, fixture } from './engine-test-fixture.mjs';

const SKIP = POSIX ? false : 'known Windows quiescence limit N7: a node never reaches done, so this path cannot run on Windows';
const write = { 'src/a.txt': 'a1' };
const run = async (t, git) => {
  const fx = fixture(t, { commit: true, behaviour: { a: { write, ...(git ? { git } : {}) } } });
  await (await fx.engine()).init(fx.ctx());
  return (await fx.engine()).drive(fx.ctx());
};
const violated = (s) => s.nodes.a.state === 'failed' && s.judgments.some(j => j.code === 'ownership_violation' && j.node === 'a'
  && /git:(HEAD|stash)/.test(j.reason));

test('Q-F1 negative: a worker that commits its in-set edit is an ownership violation', { skip: SKIP }, async (t) => {
  assert.ok(violated(await run(t, [['add', '-A'], ['commit', '-q', '-m', 'w']])));
});

test('Q-F1 negative: a worker that stashes its edits is an ownership violation', { skip: SKIP }, async (t) => {
  assert.ok(violated(await run(t, [['stash', '-q', '--include-untracked']])));
});

test('Q-F1 negative: a worker that switches branch is an ownership violation', { skip: SKIP }, async (t) => {
  assert.ok(violated(await run(t, [['checkout', '-q', '-b', 'other']])));
});

test('Q-F1 positive: a worker that only writes inside its write set is done, with HEAD and the stash untouched', { skip: SKIP }, async (t) => {
  const s = await run(t, null);
  assert.equal(s.nodes.a.state, 'done');
  assert.ok(!s.judgments.some(j => j.code === 'ownership_violation'));
});

test('Q-F1 positive: read-only git use (status, log) by a worker is not a violation', { skip: SKIP }, async (t) => {
  assert.equal((await run(t, [['status', '-s'], ['log', '--oneline']])).nodes.a.state, 'done');
});

test('Q-F1 positive: a pre-snapshot taken before the HEAD/stash entries existed is not a violation', () => {
  const { diffSnapshots } = io;
  assert.deepEqual(diffSnapshots({ 'src/a.txt': 'x' }, { 'src/a.txt': 'x', '\0git:HEAD': 'abc ref', '\0git:stash': '' }), []);
  assert.deepEqual(diffSnapshots({ '\0git:HEAD': 'abc ref' }, { '\0git:HEAD': 'def ref' }), ['\0git:HEAD']);
});
