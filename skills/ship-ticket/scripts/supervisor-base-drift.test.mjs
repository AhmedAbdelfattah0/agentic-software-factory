/**
 * ASTF-135 (BRD 6.6, 9.9, 15.4, 15.5, 18.7): routine base drift is recovered by the supervisor itself, through the real supervised
 * path (supervisor.tick over the real engine, a real origin): no owner RETRY, no plan re-approval, completed work kept, only the
 * evidence the drift invalidates renewed, never a force-push, never another's work overwritten, never stale review evidence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fixture, primaryReview, secondOpinion, withOrigin } from './engine-test-fixture.mjs';
import { waitFor } from './test-wait.test-helper.mjs';
import { CODEX_ROUTE } from './supervisor.test-helper.mjs';

const POSIX = process.platform !== 'win32';
const SKIP = POSIX ? false : 'process groups and the durable launcher are POSIX here';
const BRANCH = 'feature/T-1';
const PASS_CMD = { cmd: process.execPath, args: ['-e', ''] };
const leaderAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** A succession run on a real origin, supervised by a one-ticket wave on its own ticket branch. */
export function driftWave(t, { nodes = [{ id: 'a', writes: ['src/a.txt'] }], behaviour = { a: { write: { 'src/a.txt': 'a1\n' } } }, config = {}, base = {} } = {}) {
  const fx = fixture(t, { commit: true, nodes, behaviour, config: { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, width: 1, base: 'main',
    pinnedBase: { remote: 'origin' }, succession: { version: 1 }, redEnvironment: { setup: [] }, testCommands: { proof: PASS_CMD, unit: PASS_CMD }, ...config } });
  for (const [p, c] of Object.entries(base)) { mkdirSync(join(fx.repo, dirname(p)), { recursive: true }); writeFileSync(join(fx.repo, p), c); }
  const o = withOrigin(fx);
  o.feature('HEAD', BRANCH);
  const init = fx.cli('init', { dag: fx.dagFile });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: 'W-D', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [CODEX_ROUTE],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch: BRANCH, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '2'.repeat(64);
  const arts = join(fx.root, 'arts');
  mkdirSync(arts, { recursive: true });
  const agent = join(fx.root, 'agent.cjs');
  writeFileSync(agent, `const fs = require('node:fs'); let p = ''; process.stdin.on('data', (c) => { p += c; }); process.stdin.on('end', () => {
    const leg = /leg (\\w+)/.exec(p)?.[1] || 'rca', kind = /# ship-ticket (\\w+) review/.exec(p)?.[1] || 'rca';
    const f = ${JSON.stringify(arts)} + '/' + leg + '-' + kind + '.json';
    const out = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : JSON.stringify({ hypothesis: 'h', evidence: [], differs: '', path: 'blocked' });
    process.stdout.write(process.argv[2] === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: out } }) + '\\n'
      : JSON.stringify({ type: 'result', is_error: false, result: out })); });`);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [agent, plan.provider], shell: false }) };
  const opts = { manifestPath: join(fx.root, 'W-D.wave.json'), stateDir: join(fx.root, 'journal') };
  const J = () => JSON.parse(readFileSync(join(opts.stateDir, 'W-D', 'journal.json'), 'utf8'));
  const S = () => JSON.parse(readFileSync(fx.stateFile(), 'utf8'));
  const art = (name, v) => writeFileSync(join(arts, `${name}.json`), JSON.stringify(v));
  const ops = () => Object.values(J().ops);
  /** Tick (the run's pinned supervisor copy), then wait until no launched op runs; stops when `until(J, out)` holds. */
  const run = async (until, max = 30) => {
    let last = null;
    for (let i = 0; i < max; i++) {
      const r = await (await fx.runModule('supervisor.mjs')).tick(opts, deps);
      last = r.out;
      for (const x of Object.values(J().ops)) if (x.kind === 'launch' && x.state !== 'recorded' && x.pgid) await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id);
      if (until(J(), r.out)) return r.out;
    }
    throw new Error(`not reached: ${JSON.stringify({ last, blocked: J().blocked, gates: S().events.filter((e) => e.type === 'GATE').slice(-6), ops: ops().map((x) => [x.op_id, x.state, x.result?.outcome ?? x.phase ?? null]) })}`);
  };
  const up = join(fx.root, 'upstream');
  const ug = (...a) => { const r = spawnSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@example.com', ...a], { cwd: up, encoding: 'utf8' }); assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  /** Another developer merges `files` into origin/main (path -> content, null deletes). -> the new tip. */
  const land = (files, msg = 'another change lands on main') => {
    ug('pull', '-q', 'origin', 'main');
    for (const [p, c] of Object.entries(files)) { if (c === null) ug('rm', '-q', p); else { mkdirSync(join(up, dirname(p)), { recursive: true }); writeFileSync(join(up, p), c); ug('add', p); } }
    ug('commit', '-q', '-m', msg); ug('push', '-q', 'origin', 'HEAD:refs/heads/main');
    return ug('rev-parse', 'HEAD');
  };
  const read = (p) => readFileSync(join(fx.repo, p), 'utf8');
  return { fx, o, deps, opts, J, S, art, ops, run, land, read };
}

const reviewOp = (J, rx) => Object.values(J.ops).find((x) => x.op === 'review.primary' && (!rx || x.gen === rx || x.op_id.endsWith(`:${rx}`)));

/** The recorded base moves of the ticket (`n`: how many must be recorded `synced`). */
const syncs = (J) => Object.values(J.ops).filter((x) => x.op === 'basesync');
const synced = (J, n = 1) => syncs(J).filter((x) => x.result?.outcome === 'synced').length >= n;

test('ASTF-135 scenario 1: an UNRELATED change lands on main during BUILD: the supervisor moves the run onto it before the review, with no owner step', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  const pinned = w.S().base.merge_base;
  const tip = w.land({ 'docs/unrelated.md': 'merged by someone else\n' }); // lands while the run builds on its pinned base
  await w.run((J) => synced(J));
  assert.equal(reviewOp(w.J()), undefined, 'no review leg launched before the base moved');
  const S = w.S();
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.equal(S.base.merge_base, tip, `the run is on the new base before its review (was ${pinned})`);
  assert.deepEqual(S.succession.generations.map((g) => [g.g, g.kind, g.old.base, g.new.base]), [[1, 'base', pinned, tip]], 'one base generation, recorded in-run');
  assert.equal(w.o.sha('HEAD'), tip, 'the ticket branch follows the new base (no merge commit is needed while nothing is committed)');
  assert.equal(w.read('docs/unrelated.md'), 'merged by someone else\n', 'the incoming change is in the work tree');
  assert.equal(w.read('src/a.txt'), 'a1\n', 'the completed work is kept, uncommitted');
  assert.equal(S.nodes.a.state, 'done', 'the build is not redone');
  assert.equal(S.review_chain.length, 0);
  // the review runs on the new base and the run reaches SHIP_READY there: the proof is recomputed on it, nothing is retained across
  passingReview(w, 'original', 'rx-1');
  await w.run(() => Boolean(w.S().ship_ready), 40);
  const done = w.S();
  assert.equal(done.ship_ready.candidate_id, done.review_chain.at(-1).candidate_id, 'SHIP_READY of the reviewed candidate');
  assert.deepEqual([done.base.merge_base, done.local_proof.base_commit, done.local_proof.generation], [tip, tip, 1], 'the proof ran on the current base, in the generation');
  assert.deepEqual(done.review_chain.map((r) => [r.review_execution, r.kind, r.outcome]), [['rx-1', 'original', 'PASS']]);
  assert.equal(w.J().blocked['T-1'], undefined);
  assert.equal(readFileSync(w.fx.planFile, 'utf8').match(/"event":"RETRY"/g), null, 'no RETRY');
});

/** Script the three review legs of `rx` (kind original) to PASS the CURRENT candidate (stamped as the launch stamps them). */
function passingReview(w, kind, rx, { rows } = {}) {
  const cand = w.fx.candidate();
  const extra = rows ? { deviation_rows: rows } : {};
  const primary = primaryReview(cand, { outcome: 'PASS', ...extra });
  w.art(`primary-${kind}`, primary);
  w.art(`second-${kind}`, secondOpinion(cand));
  w.art(`reconcile-${kind}`, { kind, review_execution: rx, primary: { ...primary, reviewer_identity: 'claude:claude-strong-x' },
    second_opinion: { ...secondOpinion(cand), route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' }, reconciliation: { dispositions: [] }, ...extra });
  return cand;
}
