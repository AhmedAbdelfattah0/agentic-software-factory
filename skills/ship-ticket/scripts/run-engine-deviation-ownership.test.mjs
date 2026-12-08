/**
 * ASTF-196 (BRD 7.2, 17.9, 21.5): a technical deviation that needs a path another node writes is recorded and SCHEDULED, never
 * Blocked: the deviating node waits for that node, then writes, and neither makes the other's finished work stale. Covers an
 * exact declared write and a file inside another node's directory write, through supervisor ticks on the real engine.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { POSIX, fixture, waitUntil } from './engine-test-fixture.mjs';
import { makeWorld, worldDeps, opts, journal } from './supervisor.test-helper.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown';
const J = JSON.stringify;
const PROOF = { proof: { cmd: process.execPath, args: ['-e', ''] } };

/**
 * `a` reports that it needs `shared`, which belongs to `b` (declared as `bWrites`). `b` and `d` depend on `c`; a first drive scoped to `a`
 * leaves b unstarted.
 */
function run(t, { shared, bWrites, deps = {} }) {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF },
    nodes: [{ id: 'a', writes: ['src/a.txt'], ...deps.a }, { id: 'b', deps: ['c'], writes: [bWrites], ...deps.b }, { id: 'c', writes: ['src/c.txt'] }, { id: 'd', deps: ['c'], writes: ['src/d.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: [shared] } }, b: { write: { [shared]: 'from-b' } },
      c: { write: { 'src/c.txt': 'c1' }  }, d: { write: { 'src/d.txt': 'd1' } } } });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  return fx;
}

/** Supervisor ticks on the real engine until `done`. */
async function supervise(t, fx, done, max = 12) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-own-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeWorld(dir, [{ key: 'T-1', phase: 'judgment' }]);
  const M = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  Object.assign(M.tickets[0], { worktree: fx.repo, run_id: 'run-1' });
  writeFileSync(join(dir, 'manifest.json'), J(M));
  const supervisor = await fx.runModule('supervisor.mjs');
  for (let i = 0; i < max && !done(dir); i++) {
    await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => fx.readState() }));
    if (fx.readState().deviations?.length) fx.cli('drive'); // the world's drive op is a stub: the engine is driven as the supervisor would
  }
  return dir;
}

const states = (S) => Object.fromEntries(Object.entries(S.nodes).map(([k, n]) => [k, n.state]));
const ALL_DONE = { a: 'done', b: 'done', c: 'done', d: 'done' };

for (const [name, shared, bWrites] of [['an exact declared write', 'src/shared.txt', 'src/shared.txt'], ['a file inside a declared directory write', 'src/gen/x.txt', 'src/gen']]) {
  test(`a deviation on ${name} of another node waits for that node, then writes; no Block, no re-run of finished work`, { skip: WIN_SKIP, timeout: 120000 }, async (t) => {
    const fx = run(t, { shared, bWrites });
    const planBefore = readFileSync(fx.planFile, 'utf8').split('RUN-STATE')[0], dagBefore = readFileSync(fx.dagFile, 'utf8');
    assert.equal(fx.cli('drive', { until: 'a' }).status, 2);
    assert.equal(fx.readState().nodes.b.state, 'pending', 'the owner of the path has not run yet');
    fx.behave({ a: { write: { 'src/a.txt': 'a1', [shared]: 'from-b+a' } }, b: { write: { [shared]: 'from-b' } }, c: { write: { 'src/c.txt': 'c1' } }, d: { write: { 'src/d.txt': 'd1' } } });
    const dir = await supervise(t, fx, () => J(states(fx.readState())) === J(ALL_DONE));
    assert.deepEqual(journal(dir).blocked, {});
    assert.deepEqual(states(fx.readState()), ALL_DONE);
    const order = fx.runs();
    assert.ok(order.lastIndexOf('a') > order.indexOf('b'), `a writes only after b: ${order}`);
    assert.equal(readFileSync(join(fx.repo, shared), 'utf8'), 'from-b+a');
    // a later command finds nothing stale: neither writer undid the other's evidence
    assert.equal(fx.cli('drive').status, 0);
    assert.deepEqual(states(fx.readState()), ALL_DONE);
    assert.deepEqual(['a', 'b', 'c', 'd'].map((n) => fx.runs(n).length), [2, 1, 1, 1]);
    assert.equal(readFileSync(fx.dagFile, 'utf8'), dagBefore);
    assert.equal(readFileSync(fx.planFile, 'utf8').split('RUN-STATE')[0], planBefore);
  });

  test(`${name}: the owner already finished: the deviating node writes it and the owner stays done`, { skip: WIN_SKIP, timeout: 120000 }, async (t) => {
    const fx = run(t, { shared, bWrites, deps: { a: { deps: ['b'] } } });
    assert.equal(fx.cli('drive').status, 2);
    assert.equal(fx.readState().nodes.b.state, 'done');
    fx.behave({ a: { write: { 'src/a.txt': 'a1', [shared]: 'from-b+a' } } });
    const dir = await supervise(t, fx, () => fx.readState().nodes.a.state === 'done');
    assert.deepEqual(journal(dir).blocked, {});
    assert.equal(fx.cli('drive').status, 0);
    assert.deepEqual(states(fx.readState()), ALL_DONE);
    assert.deepEqual(['a', 'b'].map((n) => fx.runs(n).length), [2, 1]);
  });

  test(`${name}: an owner ordered AFTER the deviating node cannot be waited for; both finish once`, { skip: WIN_SKIP, timeout: 120000 }, async (t) => {
    const fx = run(t, { shared, bWrites, deps: { b: { deps: ['a'] } } });
    assert.equal(fx.cli('drive').status, 2);
    fx.behave({ a: { write: { 'src/a.txt': 'a1', [shared]: 'from-a' } }, b: { write: { [shared]: 'from-a+b' } }, c: { write: { 'src/c.txt': 'c1' } }, d: { write: { 'src/d.txt': 'd1' } } });
    const dir = await supervise(t, fx, () => J(states(fx.readState())) === J(ALL_DONE));
    assert.deepEqual(journal(dir).blocked, {});
    assert.equal(fx.cli('drive').status, 0);
    assert.deepEqual(states(fx.readState()), ALL_DONE);
    assert.deepEqual(['a', 'b'].map((n) => fx.runs(n).length), [2, 1]);
    assert.equal(readFileSync(join(fx.repo, shared), 'utf8'), 'from-a+b');
  });
}

test('independent work runs while the deviating node waits, and a drive killed during the owner is resumed: one writer at a time, nothing re-run', { skip: WIN_SKIP, timeout: 120000 }, async (t) => {
  const shared = 'src/shared.txt';
  const fx = run(t, { shared, bWrites: shared });
  assert.equal(fx.cli('drive', { until: 'a' }).status, 2);
  const state = fx.readState(), input = join(fx.root, 'dev.json');
  writeFileSync(input, J({ id: 'dev-a', objective: state.plan_digest, authorized_by: 'factory', reason: 'needed for the objective', node: 'a', paths: [shared] }));
  assert.equal(fx.cli('deviate', { input }).status, 0);
  const next = { a: { write: { 'src/a.txt': 'a1', [shared]: 'from-b+a' } }, c: { write: { 'src/c.txt': 'c1' } }, d: { write: { 'src/d.txt': 'd1' } } };
  fx.behave({ ...next, b: { hang: true } });
  const child = fx.spawnCli('drive');
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  assert.ok(await waitUntil(() => fx.readState().nodes.d.state === 'done' && fx.runs('b').length === 1, 60000), 'd finished while b still runs');
  assert.equal(fx.readState().nodes.a.state, 'pending', 'a waits for b');
  assert.equal(fx.runs('a').length, 1);
  const exited = new Promise((r) => child.on('exit', r));
  child.kill('SIGKILL');
  await exited; // reaped: its engine lock is a dead owner's
  const live = fx.readState().attempts.find((x) => x.node === 'b');
  process.kill(-live.pgid, 'SIGKILL');
  assert.ok(await waitUntil(() => { try { process.kill(-live.pgid, 0); return false; } catch { return true; } }, 30000));
  fx.behave({ ...next, b: { write: { [shared]: 'from-b' } } });
  for (let i = 0; i < 4 && J(states(fx.readState())) !== J(ALL_DONE); i++) { fx.cli('resume'); fx.cli('drive'); }
  assert.deepEqual(states(fx.readState()), ALL_DONE);
  assert.deepEqual(['a', 'b', 'c', 'd'].map((n) => fx.runs(n).length), [2, 2, 1, 1], `${fx.runs()}`);
  const order = fx.runs();
  assert.ok(order.lastIndexOf('a') > order.lastIndexOf('b'));
  assert.equal(readFileSync(join(fx.repo, shared), 'utf8'), 'from-b+a');
  assert.equal(fx.readState().deviations.length, 1);
});

test('two nodes that each need the other\'s file do not deadlock', async () => {
  const { deviationWaits, deviationReady } = await import('./engine-deviation.mjs');
  const node = (writes, more = {}) => ({ deps: [], writes, state: 'pending', ...more });
  const S = { nodes: { a: node(['src/a', 'src/b/y']), b: node(['src/b', 'src/a/x']), c: node(['src/c']) },
    deviations: [{ id: '1', node: 'a', added: ['src/b/y'] }, { id: '2', node: 'b', added: ['src/a/x'] }] };
  const w = deviationWaits(S);
  assert.deepEqual([...w].map(([k, v]) => [k, [...v]]), [['a', ['b']]]);
  assert.deepEqual(['a', 'b', 'c'].map((n) => deviationReady(S, n)), [false, true, true]);
  // a node of the waiting node's unit is no gate for a node that needs that unit first
  const U = { nodes: { a: node(['src/a', 'src/b/y'], { unit: 'u' }), k: node(['src/k'], { unit: 'u' }), b: node(['src/b'], { deps: ['k'] }) },
    deviations: [{ id: '1', node: 'a', added: ['src/b/y'] }] };
  assert.deepEqual([...deviationWaits(U)], []);
});

test('corrective work on a path of an unfinished node runs after that node', { skip: WIN_SKIP, timeout: 120000 }, (t) => {
  const shared = 'src/shared.txt';
  const fx = run(t, { shared, bWrites: shared });
  fx.behave({ a: { write: { 'src/a.txt': 'a1' } }, b: { write: { [shared]: 'from-b' } }, c: { write: { 'src/c.txt': 'c1' } }, d: { write: { 'src/d.txt': 'd1' } },
    fix: { write: { [shared]: 'from-b+fix' } } });
  assert.equal(fx.cli('drive', { until: 'a' }).status, 0);
  const input = join(fx.root, 'dev.json');
  writeFileSync(input, J({ id: 'dev-fix', objective: fx.readState().plan_digest, authorized_by: 'factory', reason: 'needed for the objective', node: 'a', paths: [shared], brief: fx.prompt('fix') }));
  assert.equal(fx.cli('deviate', { input }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  const order = fx.runs();
  assert.ok(order.indexOf('fix') > order.indexOf('b'), `${order}`);
  assert.equal(readFileSync(join(fx.repo, shared), 'utf8'), 'from-b+fix');
  assert.equal(fx.cli('drive').status, 0);
  assert.deepEqual(['b', 'fix'].map((n) => fx.runs(n).length), [1, 1]);
});

const record = (fx, doc) => {
  const input = join(fx.root, `${doc.id}.json`);
  writeFileSync(input, J({ objective: fx.readState().plan_digest, authorized_by: 'factory', reason: 'needed for the objective', ...doc }));
  return fx.cli('deviate', { input });
};

test('corrective work on a finished node waits for a writer that depends on it, which would otherwise overwrite it', { skip: WIN_SKIP, timeout: 120000 }, (t) => {
  const shared = 'src/gen/x.txt';
  const fx = run(t, { shared, bWrites: 'src/gen', deps: { b: { deps: ['a'] } } });
  fx.behave({ a: { write: { 'src/a.txt': 'a1' } }, b: { write: { [shared]: 'from-b' } }, c: { write: { 'src/c.txt': 'c1' } }, d: { write: { 'src/d.txt': 'd1' } }, fix: { write: { [shared]: 'from-b+fix' } } });
  assert.equal(fx.cli('drive', { until: 'a' }).status, 0);
  assert.equal(record(fx, { id: 'dev-fix', node: 'a', paths: [shared], brief: fx.prompt('fix') }).status, 0);
  assert.equal(fx.cli('drive', { until: 'a' }).status, 0); // the scope takes b in: the work runs after it
  const order = fx.runs();
  assert.ok(order.indexOf('fix') > order.indexOf('b'), `${order}`);
  assert.equal(fx.cli('drive').status, 0);
  assert.equal(readFileSync(join(fx.repo, shared), 'utf8'), 'from-b+fix');
});

test('the node that waited writes again when the writer it waited for re-runs; a scoped drive runs what it waits for', { skip: WIN_SKIP, timeout: 120000 }, (t) => {
  const shared = 'src/gen/x.txt';
  const fx = run(t, { shared, bWrites: 'src/gen' });
  const behaviour = (c) => ({ a: { write: { 'src/a.txt': 'a1', [shared]: 'from-b+a' } }, b: { write: { [shared]: 'from-b' } }, c: { write: { 'src/c.txt': c } }, d: { write: { 'src/d.txt': 'd1' } } });
  fx.behave(behaviour('c1'));
  assert.equal(record(fx, { id: 'dev-a', node: 'a', paths: [shared] }).status, 0);
  assert.equal(fx.cli('drive', { until: 'a' }).status, 0);
  assert.equal(fx.readState().nodes.a.state, 'done');
  assert.equal(fx.cli('drive').status, 0);
  writeFileSync(join(fx.repo, 'src/c.txt'), 'changed outside'); // c, and b after it, run again
  assert.equal(fx.cli('drive').status, 0); // one drive: it never reports done over the overwritten file
  assert.deepEqual(states(fx.readState()), ALL_DONE);
  assert.equal(readFileSync(join(fx.repo, shared), 'utf8'), 'from-b+a');
  assert.deepEqual(['a', 'b'].map((n) => fx.runs(n).length), [2, 2]);
});

test('a path listed as owned by others is scheduled when a node of this run writes it, and refused when none does', { skip: WIN_SKIP, timeout: 120000 }, (t) => {
  const fx = run(t, { shared: 'src/gen/x.txt', bWrites: 'src/gen', deps: { a: { othersOwned: ['src/gen', 'vendor'] } } });
  fx.behave({ a: { write: { 'src/a.txt': 'a1', 'src/gen/x.txt': 'from-b+a' } }, b: { write: { 'src/gen/x.txt': 'from-b' } }, c: { write: { 'src/c.txt': 'c1' } }, d: { write: { 'src/d.txt': 'd1' } } });
  assert.equal(record(fx, { id: 'dev-v', node: 'a', paths: ['vendor/x.js'] }).out.code, 'deviation_path_protected');
  assert.equal(record(fx, { id: 'dev-a', node: 'a', paths: ['src/gen/x.txt'] }).status, 0);
  const r = fx.cli('drive');
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(states(fx.readState()), ALL_DONE);
});

test('ordering follows units, a live writer\'s shared change is not yet drift, and only writers ordered before are rebound', async () => {
  const { deviationWaits, sharedRebinds, inFlightShared } = await import('./engine-deviation.mjs');
  const node = (writes, more = {}) => ({ deps: [], writes, state: 'done', fps: Object.fromEntries(writes.map((w) => [w, 'x'])), ...more });
  const unit = { nodes: { a: node(['src/a', 'src/b/y']), b: node(['src/b'], { deps: ['c'] }), c: node(['src/c'], { unit: 'u' }), d: node(['src/d'], { unit: 'u', deps: ['a'] }) },
    deviations: [{ id: '1', node: 'a', added: ['src/b/y'] }] };
  assert.deepEqual([...deviationWaits(unit)], [], 'b needs the unit, the unit needs a');
  const S = { nodes: { a: node(['src/a', 'src/gen/x']), b: node(['src/gen']), r: { ...node(['src/r']), fps: { 'src/gen': 'x' } } }, deviations: [{ id: '1', node: 'a', added: ['src/gen/x'] }] };
  S.nodes.a.deps = ['r'];
  assert.deepEqual(sharedRebinds(S, 'a', ['src/gen/x']), [['b', ['src/gen'], false]], 'the reader r is not rebound');
  assert.deepEqual(sharedRebinds(S, 'b', ['src/gen/x']), [['a', ['src/gen/x'], true]], 'a waited for b: it writes again');
  // a wait on one node of a unit is no wait on the whole unit
  const w = deviationWaits({ nodes: { a: node(['src/a', 'src/b/y'], { unit: 'u' }), k: node(['src/k'], { unit: 'u' }), b: node(['src/b', 'src/k/z']) },
    deviations: [{ id: '1', node: 'b', added: ['src/k/z'] }, { id: '2', node: 'a', added: ['src/b/y'] }] });
  assert.deepEqual([...w].map(([k, v]) => [k, [...v]]), [['b', ['k']], ['a', ['b']]]);
  S.attempts = [{ kind: 'node', node: 'a', status: 'launched', allowed: S.nodes.a.writes }];
  assert.deepEqual(inFlightShared(S), ['src/gen/x']);
});

test('replacement work waits for and keeps exactly the paths it inherits; a live corrective attempt\'s shared change is not yet drift', async () => {
  const { workBlockers, owns, inFlightShared } = await import('./engine-deviation.mjs');
  const S = { nodes: { a: { writes: ['src/own', 'src/p'], state: 'done' }, b: { writes: ['src/p'], state: 'pending' } },
    deviations: [{ id: '1', node: 'a', paths: ['src/p', 'src/own/new'], added: ['src/p'], work: 'deviation-1', replaces: [] },
      { id: '2', node: 'a', paths: ['src/q'], added: [], work: 'deviation-2', replaces: ['deviation-1'] }],
    repairs: [{ id: 'deviation-2', kind: 'deviation', deviation: '2', writes: ['src/q', 'src/p', 'src/own/new'] }],
    attempts: [{ kind: 'repair', node: 'deviation-2', status: 'launched', allowed: ['src/q', 'src/p'] }] };
  assert.deepEqual(workBlockers(S, '2'), ['b']);
  assert.equal(owns(S, 'src/own/new/x.js', ['src/own/new'], 'deviation-2'), false);
  assert.deepEqual(inFlightShared(S), ['src/p']);
});

test('corrective work does not run while the writer it follows has failed', { skip: WIN_SKIP, timeout: 120000 }, (t) => {
  const shared = 'src/shared.txt';
  const fx = run(t, { shared, bWrites: shared });
  fx.behave({ a: { write: { 'src/a.txt': 'a1' } }, b: { exit: 1 }, c: { write: { 'src/c.txt': 'c1' } }, d: { write: { 'src/d.txt': 'd1' } }, fix: { write: { [shared]: 'fix' } } });
  assert.equal(fx.cli('drive', { until: 'a' }).status, 0);
  assert.equal(record(fx, { id: 'dev-fix', node: 'a', paths: [shared], brief: fx.prompt('fix') }).status, 0);
  fx.cli('drive');
  assert.deepEqual([fx.readState().nodes.b.state, fx.runs('fix').length], ['failed', 0]);
});

test('a node overwritten by the writer it follows takes its dependents with it in the same drive', { skip: WIN_SKIP, timeout: 120000 }, (t) => {
  const shared = 'src/gen/x.txt';
  const fx = run(t, { shared, bWrites: 'src/gen' });
  assert.equal(record(fx, { id: 'dev-a', node: 'a', paths: [shared] }).status, 0);
  fx.behave({ a: { write: { 'src/a.txt': 'a1', [shared]: 'from-b+a' } }, b: { write: { [shared]: 'from-b' } }, c: { write: { 'src/c.txt': 'c1' } }, d: { write: { 'src/d.txt': 'd1' } } });
  assert.equal(fx.cli('drive').status, 0);
  fx.editState((S) => { S.nodes.d.deps = ['a']; }); // d needs a (the DAG file keeps the approved order; only this run's schedule is probed)
  writeFileSync(join(fx.repo, 'src/c.txt'), 'changed outside');
  assert.equal(fx.cli('drive').status, 0);
  assert.deepEqual(states(fx.readState()), ALL_DONE);
  assert.equal(fx.runs('d').length, 2);
});
