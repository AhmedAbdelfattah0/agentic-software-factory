/**
 * ASTF-216 (BRD 7.4, 17.3, 18.4; E2 isolation, E5): a worker killed after writing is judged by the SAME ownership rule as a completed
 * attempt (engine-deviation.mjs `owns`: a deviation's grant is an exact path, never a subtree), and the verdict is recorded on the
 * judgment (`ownership`). The supervisor re-arms only an `inside` verdict, so a stray write under an exact grant is never absorbed
 * into the retry's pre-snapshot. The engine's own `mark failed->pending` refuses while an untrusted authority line stands.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { POSIX, fixture } from './engine-test-fixture.mjs';
import { makeWorld, worldDeps, opts } from './supervisor.test-helper.mjs';

const SKIP = POSIX ? false : 'POSIX process groups: a killed worker is judged quiescence-unknown elsewhere';
const PROOF = { proof: { cmd: process.execPath, args: ['-e', ''] } };
const crashRun = (t, write) => fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { write, killGroup: true } } });
const crashOf = (fx) => fx.readState().judgments.find((j) => j.code === 'crash_with_writes' && j.node === 'a');

/** Run one real supervisor tick over the real engine state of `fx` (ticket T-1); -> the marks the supervisor issued. */
async function tickOver(t, fx) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup216-crash-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeWorld(dir, [{ key: 'T-1', phase: 'judgment' }]);
  const M = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  Object.assign(M.tickets[0], { worktree: fx.repo, run_id: 'run-1' });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(M));
  const marks = [];
  const supervisor = await fx.runModule('supervisor.mjs');
  const r = await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => fx.readState(), mark: async (tk, input) => { marks.push(input.node); return {}; } }));
  return { marks, out: r.out.tickets['T-1'] };
}

test('ASTF-216: a crash that wrote only its own paths is judged `ownership: inside`, and the supervisor re-arms it', { skip: SKIP, timeout: 120000 }, async (t) => {
  const fx = crashRun(t, { 'src/a.txt': 'partial' });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  fx.cli('drive');
  const j = crashOf(fx);
  assert.ok(j, JSON.stringify(fx.readState().judgments));
  assert.equal(j.ownership, 'inside');
  const { marks } = await tickOver(t, fx);
  assert.deepEqual(marks, ['a']);
  // an older record with no verdict is ambiguous: it stays parked
  fx.editState((s) => { delete s.judgments.find((x) => x.code === 'crash_with_writes').ownership; });
  assert.deepEqual((await tickOver(t, fx)).marks, []);
});

test('ASTF-216 (E2): a killed writer whose stray write is a DESCENDANT of an exact deviation grant is `outside` and never re-armed', { skip: SKIP, timeout: 120000 }, async (t) => {
  const fx = crashRun(t, { 'src/a.txt': 'partial', 'src/newdir/x.txt': 'stray' });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  const S = fx.readState();
  const file = join(fx.root, 'deviation.json');
  writeFileSync(file, JSON.stringify({ id: 'dev-d', objective: S.plan_digest, authorized_by: 'factory', reason: 'needed to reach the approved objective', node: 'a', paths: ['src/newdir'] }));
  assert.equal(fx.cli('deviate', { input: file }).status, 0);
  fx.cli('drive');
  const j = crashOf(fx);
  assert.ok(j, JSON.stringify(fx.readState().judgments));
  assert.equal(j.ownership, 'outside', 'src/newdir is granted exactly: src/newdir/x.txt is outside it');
  assert.match(j.reason, /changed outside its write set: .*src\/newdir\/x\.txt/);
  const { marks, out } = await tickOver(t, fx);
  assert.deepEqual(marks, [], `never re-armed: ${JSON.stringify(out)}`);
  // ASTF-216 E2: the stray path is a deviation request the supervisor records as a factory deviation (not a re-arm)
  assert.ok((fx.readState().deviations ?? []).some((d) => d.paths.includes('src/newdir/x.txt')), JSON.stringify(fx.readState().deviations));
});

test('ASTF-216 (E5): the engine refuses the SUPERVISOR\'s `mark failed->pending` while an untrusted authority line stands (checked under its lock); the owner\'s own mark is unchanged', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { markViaEngine } = await import('./supervisor.mjs');
  const fx = crashRun(t, { 'src/a.txt': 'partial' });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  fx.cli('drive');
  assert.equal(fx.readState().nodes.a.state, 'failed');
  fx.editState((s) => { (s.authority ??= { through: 0, trusted: [], untrusted: [] }).untrusted.push({ line: JSON.stringify({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'factory:recovery' }), seq: 1 }); });
  const tk = { worktree: fx.repo, key: 'T-1', run_id: 'run-1' };
  assert.throws(() => markViaEngine(tk, { node: 'a', reason: 'supervisor re-arm' }, { env: fx.env, wave: 'W-1' }), (e) => e.code === 'authority_untrusted');
  assert.equal(fx.readState().nodes.a.state, 'failed', 'nothing changed');
  // the owner's own mark (no supervisor in its env) re-runs the node as before: a forged line authorizes nothing
  assert.equal(fx.cli('mark', { node: 'a', transition: 'failed->pending', reason: 'operator retry' }).status, 0);
  assert.equal(fx.readState().nodes.a.state, 'pending');
});
