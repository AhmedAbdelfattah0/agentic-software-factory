/**
 * ASTF-173 (BRD 18, 23.4, 23.5): execution state an earlier engine left behind is recovered without deleting it.
 * - A state from before quiescence tracking (`legacy_state`) names the way out (retire it, adopt its work in a new run) and never
 *   tells anyone to delete it; `archive --retire` keeps every byte once each attempt it names is PROVEN gone (a recorded process
 *   group that no longer exists) and refuses, changing nothing, while that is not proven; a new run of the same plan adopts the work.
 * - A run whose recorded DAG file is gone continues under the supervisor (the normal entry: a real wave line, the real wave check),
 *   which hands the engine the manifest's DAG; the engine checks its digest. Nothing is written into the worktree.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { fixture, POSIX, BEGIN, END, narrativeDigest } from './engine-test-fixture.mjs';
import { archiveRoot } from './engine-adopt.mjs';
import { enginePaths } from './lib/run-placement.mjs';
import { singleManifest } from './wave.mjs';
import { CODEX_ROUTE } from './supervisor.test-helper.mjs';
import { waitFor } from './test-wait.test-helper.mjs';

const SKIP = POSIX ? false : 'process groups and the durable launcher are POSIX here';
const spawn = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: 'utf8' });
const ok = (r) => assert.equal(r.status, 0, r.stdout + r.stderr);
const TWO = { nodes: [{ id: 'a', writes: ['src/a.txt'] }, { id: 'b', deps: ['a'], writes: ['src/b.txt'] }],
  behaviour: { a: { write: { 'src/a.txt': 'a1\n' } }, b: { write: { 'src/b.txt': 'b1\n' } } } };

/** A durable run whose node `a` is done, then rewritten as an engine before quiescence tracking left it (no `quiesced`). */
function legacyRun(t) {
  const fx = fixture(t, { commit: true, ...TWO });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive', { until: 'a' }));
  assert.equal(fx.readState().nodes.a.state, 'done');
  fx.editState((s) => { for (const a of s.attempts) delete a.quiesced; });
  return fx;
}
const runDirs = (fx) => { const root = archiveRoot(fx.repo, 'T-1'); return existsSync(root) ? readdirSync(root).filter((d) => !d.startsWith('.')) : []; };

test('ASTF-173 legacy_state: every entry names the way out and never says delete; retire keeps the whole state once its groups are gone; a new run adopts the done work through the CLI', { skip: SKIP }, (t) => {
  const fx = legacyRun(t);
  const before = readFileSync(fx.stateFile());
  const attempt = fx.readState().attempts[0];
  for (const cmd of ['status', 'resume', 'drive']) {
    const r = fx.cli(cmd);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /legacy_state: .*archive --retire true.*adopt --from/, r.stderr);
    assert.doesNotMatch(r.stderr, /delete the state|re-run init/i, 'no instruction to delete state');
  }
  assert.deepEqual(readFileSync(fx.stateFile()), before, 'a refused load changes nothing');

  const retired = fx.cli('archive', { retire: 'true' });
  ok(retired);
  const dir = retired.out.archive;
  // C5: before anything is observed or rewritten, the untouched files are copied out (a plain archive of the original bytes)
  assert.deepEqual(readFileSync(join(retired.out.original, 'state.json')), before, 'the original state bytes are kept byte for byte');
  assert.notEqual(retired.out.original, dir);
  // retire finishes the RUN-STATE observation and writes the state once before copying it (engine formatting): every value is kept
  const json = (buf) => JSON.parse(buf.toString('utf8'));
  assert.deepEqual(json(readFileSync(join(dir, 'state.json'))), json(before), 'the archive holds the whole state');
  assert.deepEqual(readFileSync(join(dir, 'retired', 'state.json')), readFileSync(join(dir, 'state.json')), 'the live state was moved, not deleted');
  assert.equal(existsSync(fx.stateFile()), false);
  const rec = JSON.parse(readFileSync(join(dir, 'retired', 'retire.json'), 'utf8'));
  assert.deepEqual(rec.legacy_quiesced, [{ attempt_id: attempt.attempt_id, pgid: attempt.pgid, proof: 'group_gone' }]);

  // a new run of the same approved plan (its own trusted START, same narrative) adopts the done node and builds the rest
  fx.appendRunState({ run_id: 'run-2', event: 'START', timestamp: '2026-11-05T00:00:00Z', approved_plan_digest: narrativeDigest(readFileSync(fx.planFile, 'utf8')) });
  ok(fx.cli('init', { dag: fx.dagFile }, { runId: 'run-2' }));
  const adopted = fx.cli('adopt', { from: dir }, { runId: 'run-2' });
  ok(adopted);
  assert.deepEqual(adopted.out.adoption.adopted, ['a'], JSON.stringify(adopted.out.adoption));
  assert.equal(adopted.out.outcome, 'adopted');
  ok(fx.cli('drive', {}, { runId: 'run-2' }));
  const S = fx.readState();
  assert.equal(S.run_id, 'run-2');
  assert.deepEqual([S.nodes.a.state, S.nodes.b.state], ['done', 'done']);
  assert.equal(fx.runs('a').length, 1, 'the adopted node is not built again');
  assert.equal(S.nodes.a.adopted.run_id, 'run-1');
});

test('ASTF-173 F1: a legacy state that also holds an attempt in a LIVE status is retired once both groups are proven gone; while not, retire never points at resume', { skip: SKIP }, async (t) => {
  const fx = legacyRun(t);
  const c = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
  const exited = new Promise((r) => c.once('exit', r));
  t.after(() => { try { process.kill(-c.pid, 'SIGKILL'); } catch { /* gone */ } });
  fx.editState((s) => { s.attempts.push({ ...structuredClone(s.attempts[0]), attempt_id: 'att-live', node: 'b', status: 'running', pid: c.pid, pgid: c.pid }); s.nodes.b.state = 'running'; });
  const r = fx.cli('status');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /legacy_state/);
  const before = readFileSync(fx.stateFile());
  const held = fx.cli('archive', { retire: 'true' });
  assert.equal(held.status, 1, held.stdout + held.stderr);
  assert.match(held.stderr, /retire_live_attempts: .*att-live.*still running/);
  assert.doesNotMatch(held.stderr, /resume/, 'never sent to a command that refuses this state');
  assert.deepEqual(readFileSync(fx.stateFile()), before);
  assert.deepEqual(runDirs(fx), []);
  process.kill(-c.pid, 'SIGKILL');
  await exited;
  const retired = fx.cli('archive', { retire: 'true' });
  ok(retired);
  const rec = JSON.parse(readFileSync(join(retired.out.archive, 'retired', 'retire.json'), 'utf8'));
  assert.deepEqual(rec.legacy_quiesced.map((p) => p.attempt_id).sort(), [JSON.parse(before).attempts[0].attempt_id, 'att-live'].sort());
  // and a new run adopts the done node (the proven LIVE attempt is not a live source)
  fx.appendRunState({ run_id: 'run-2', event: 'START', timestamp: '2026-11-05T00:00:00Z', approved_plan_digest: narrativeDigest(readFileSync(fx.planFile, 'utf8')) });
  ok(fx.cli('init', { dag: fx.dagFile }, { runId: 'run-2' }));
  const adopted = fx.cli('adopt', { from: retired.out.archive }, { runId: 'run-2' });
  ok(adopted);
  assert.deepEqual(adopted.out.adoption.adopted, ['a']);
});

test('ASTF-173 legacy_state: retire refuses, changing nothing and creating no archive, while an attempt it names is not proven gone', { skip: SKIP }, async (t) => {
  for (const [label, edit, alive, why] of [
    ['live group', null, () => true, /still running/],
    ['unknowable probe', null, () => null, /cannot be read/],
    ['no recorded group (pid null)', (s) => { s.attempts[0].pid = null; s.attempts[0].pgid = null; }, () => false, /records no process group/],
  ]) {
    const fx = legacyRun(t);
    if (edit) fx.editState(edit);
    const before = readFileSync(fx.stateFile());
    const E = await fx.engine();
    await assert.rejects(E.archive(fx.ctx({ retire: true, groupAlive: alive })), (e) => {
      assert.equal(e.code, 'retire_live_attempts', `${label}: ${e.message}`);
      assert.match(e.message, why, label);
      assert.doesNotMatch(e.message, /delete the state|re-run init/i);
      return true;
    });
    assert.deepEqual(readFileSync(fx.stateFile()), before, `${label}: the state bytes are unchanged`);
    assert.deepEqual(runDirs(fx), [], `${label}: no archive was made`);
  }
});

// ------------------------------------------------------------------ the supervised continuation (normal entry)

/**
 * A run initialized by hand from a DAG outside the worktree (a scratch copy) that is gone now, then handed to the supervisor through
 * the normal entry: `wave.mjs one`'s manifest and line in the approved plan, the real wave check, the manifest naming the committed DAG.
 */
function supervisedWithoutDag(t) {
  const fx = fixture(t, { commit: true, ...TWO });
  const dagRel = '.specs/plans/T-1.dag.json';
  writeFileSync(join(fx.repo, dagRel), readFileSync(fx.dagFile)); // the approved DAG bytes in the worktree
  const one = singleManifest({ ticket: 'T-1', runId: 'run-1', worktree: fx.repo, branch: 'feature/T-1', dag: dagRel, routes: [CODEX_ROUTE], publication: 'none' });
  assert.equal(one.ok, true, JSON.stringify(one));
  const text = readFileSync(fx.planFile, 'utf8');
  const narrative = `${text.slice(0, text.indexOf(BEGIN))}${one.wave_line}\n\n`;
  writeFileSync(fx.planFile, `${narrative}${BEGIN}\n${JSON.stringify({ run_id: 'run-1', event: 'START', timestamp: '2026-11-05T00:00:00Z', approved_plan_digest: narrativeDigest(`${narrative}${BEGIN}\n${END}\n`) })}\n${END}\n`);
  const manifestPath = join(fx.repo, '.specs', 'plans', one.file);
  writeFileSync(manifestPath, one.text);
  for (const a of [['checkout', '-q', '-b', 'feature/T-1'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'plan']]) {
    const r = spawn('git', a, fx.repo); assert.equal(r.status, 0, r.stderr);
  }
  ok(fx.cli('init', { dag: fx.dagFile })); // the scratch DAG: dag_file records a path outside the worktree
  rmSync(fx.dagFile);
  return { fx, manifestPath };
}
test('ASTF-173 a run whose recorded DAG file is gone continues under the supervisor: the manifest\'s DAG is handed over and digest-checked by the engine', { skip: SKIP }, async (t) => {
  const { fx, manifestPath } = supervisedWithoutDag(t);
  const opts = { manifestPath, stateDir: join(fx.root, 'journal') };
  const journal = () => JSON.parse(readFileSync(join(opts.stateDir, 'T-1-run-1', 'journal.json'), 'utf8'));
  t.after(() => { try { for (const o of Object.values(journal().ops)) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* no journal */ } });
  const deps = { admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true };
  const sup = await fx.runModule('supervisor.mjs');
  const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  let last = null;
  for (let i = 0; i < 6 && fx.readState().nodes.b.state !== 'done'; i++) {
    const r = await sup.tick(opts, deps);
    last = r.out;
    assert.notEqual(r.out.outcome, 'refused', JSON.stringify(r.out));
    // bounded, and ended by the launched group's exit (never by an output marker)
    for (const o of Object.values(journal().ops)) if (o.kind === 'launch' && o.state !== 'recorded' && o.pgid) await waitFor(() => !alive(o.pgid), o.op_id);
  }
  const S = fx.readState();
  assert.deepEqual([S.nodes.a.state, S.nodes.b.state], ['done', 'done'], JSON.stringify({ last, judgments: S.judgments }));
  assert.equal(S.dag_file, fx.dagFile, 'the recorded binding is unchanged');
  const drives = Object.values(journal().ops).filter((o) => o.op === 'drive');
  assert.ok(drives.length > 0 && drives.every((o) => o.argv.includes('--dag') && o.argv[o.argv.indexOf('--dag') + 1] === join(fx.repo, '.specs/plans/T-1.dag.json')), JSON.stringify(drives.map((o) => o.argv)));
  assert.equal(spawn('git', ['status', '--porcelain', '--untracked-files=all', '--', '.specs'], fx.repo).stdout, '', 'nothing written into the worktree\'s plan directory');
});

test('ASTF-173 C4: a run already parked on dag_mismatch (its DAG unreadable) continues once the manifest names a DAG with the bound digest', { skip: SKIP }, async (t) => {
  const { fx, manifestPath } = supervisedWithoutDag(t);
  const dagPath = join(fx.repo, '.specs/plans/T-1.dag.json'), held = join(fx.root, 'held-dag.json');
  writeFileSync(held, readFileSync(dagPath)); rmSync(dagPath); // the manifest's DAG is not readable yet: the drive runs without one
  const opts = { manifestPath, stateDir: join(fx.root, 'journal') };
  const journal = () => JSON.parse(readFileSync(join(opts.stateDir, 'T-1-run-1', 'journal.json'), 'utf8'));
  t.after(() => { try { for (const o of Object.values(journal().ops)) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* no journal */ } });
  const deps = { admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true };
  const sup = await fx.runModule('supervisor.mjs');
  const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const tick = async () => {
    const r = await sup.tick(opts, deps);
    for (const o of Object.values(journal().ops)) if (o.kind === 'launch' && o.state !== 'recorded' && o.pgid) await waitFor(() => !alive(o.pgid), o.op_id);
    return r.out;
  };
  let out = null;
  for (let i = 0; i < 4; i++) out = await tick();
  assert.equal(out.tickets?.['T-1']?.parked, 'dag_mismatch', JSON.stringify(out));
  assert.equal(fx.readState().nodes.a.state, 'pending');
  // the park is the engine's `next` reading the binding (no drive ran, nothing is retained): a stop recomputed every tick
  assert.deepEqual(Object.values(journal().ops).filter((o) => o.op === 'drive'), [], 'no drive ran while the DAG was unreadable');
  assert.deepEqual(fx.readState().judgments, [], 'a binding judgment is never stored in the state');
  writeFileSync(dagPath, readFileSync(held)); // the manifest's DAG is back, with the bound bytes
  for (let i = 0; i < 8 && fx.readState().nodes.b.state !== 'done'; i++) out = await tick();
  const S = fx.readState();
  assert.deepEqual([S.nodes.a.state, S.nodes.b.state], ['done', 'done'], JSON.stringify({ out, judgments: S.judgments }));
});

test('ASTF-173 a legacy run whose worktree is gone: retiring it from another worktree is refused before anything is written (it could not be observed); retired from its worktree added again at the recorded path, a new run adopts its work', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { commit: true, ...TWO });
  const git = (cwd, ...a) => { const r = spawn('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], cwd); assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`); return r.stdout; };
  const eng = (repo, runId, ...a) => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, 'run-engine.mjs'), ...a, '--repo', repo, '--ticket', 'T-1', '--run-id', runId], { env: fx.env, encoding: 'utf8' });
    let out = null; try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
    return { status: r.status, out, stderr: r.stderr, stdout: r.stdout };
  };
  const wt = join(fx.root, 'wt-T-1'), plan = join(wt, '.specs', 'plans', 'T-1.md');
  git(fx.repo, 'worktree', 'add', '-q', '-b', 'feature/T-1', wt, 'HEAD');
  mkdirSync(join(wt, '.specs', 'plans'), { recursive: true });
  writeFileSync(plan, readFileSync(fx.planFile));
  git(wt, 'add', '.specs'); git(wt, 'commit', '-q', '-m', 'plan');
  ok(eng(wt, 'run-1', 'init', '--dag', fx.dagFile));
  ok(eng(wt, 'run-1', 'drive', '--until', 'a'));
  git(wt, 'add', 'src'); git(wt, 'commit', '-q', '-m', 'node a');
  // the legacy shape: an attempt without `quiesced`, and a `running` attempt beyond the observed point whose group is gone
  const c = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
  await new Promise((r) => { c.once('exit', r); process.kill(-c.pid, 'SIGKILL'); });
  const stateFile = enginePaths(wt, 'T-1').state;
  const S0 = JSON.parse(readFileSync(stateFile, 'utf8'));
  for (const a of S0.attempts) delete a.quiesced;
  S0.attempts.push({ ...structuredClone(S0.attempts[0]), attempt_id: 'att-live', node: 'b', status: 'running', pid: c.pid, pgid: c.pid });
  S0.nodes.b.state = 'running';
  writeFileSync(stateFile, JSON.stringify(S0));
  assert.ok(S0.attempts.length > S0.authority.through, 'the observation is not complete');
  git(fx.repo, 'worktree', 'remove', '--force', wt);
  const before = readFileSync(stateFile);
  // from the surviving worktree: refused first, naming the way that works; nothing copied or written
  const foreign = eng(fx.repo, 'run-1', 'archive', '--retire', 'true');
  assert.equal(foreign.status, 1, foreign.stdout + foreign.stderr);
  assert.match(foreign.stderr, /retire_unobserved: .*git worktree add .*wt-T-1/);
  assert.deepEqual(readFileSync(stateFile), before);
  assert.deepEqual(runDirs(fx), [], 'no archive was made');
  // the working action: the worktree added again at its recorded path, retire from there, then the new run's START, init, adopt
  git(fx.repo, 'worktree', 'prune');
  git(fx.repo, 'worktree', 'add', '-q', wt, 'feature/T-1');
  const retired = eng(wt, 'run-1', 'archive', '--retire', 'true');
  ok(retired);
  assert.deepEqual(readFileSync(join(retired.out.original, 'state.json')), before, 'the untouched copy');
  writeFileSync(plan, readFileSync(plan, 'utf8').replace(END, JSON.stringify({ run_id: 'run-2', event: 'START', timestamp: '2026-11-05T00:00:00Z', approved_plan_digest: narrativeDigest(readFileSync(plan, 'utf8')) }) + '\n' + END));
  ok(eng(wt, 'run-2', 'init', '--dag', fx.dagFile));
  const adopted = eng(wt, 'run-2', 'adopt', '--from', retired.out.archive);
  ok(adopted);
  assert.deepEqual(adopted.out.adoption.adopted, ['a']);
});
