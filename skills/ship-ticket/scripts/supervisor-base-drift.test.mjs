/**
 * ASTF-135 (BRD 6.6, 9.9, 15.4, 15.5, 18.7): routine base drift is recovered by the supervisor itself, through the real supervised
 * path (supervisor.tick over the real engine, a real origin): no owner RETRY, no plan re-approval, completed work kept, only the
 * evidence the drift invalidates renewed, never a force-push, never another's work overwritten, never stale review evidence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fixture, primaryReview, secondOpinion, withOrigin, BEGIN, END, narrativeDigest } from './engine-test-fixture.mjs';
import { enginePaths } from './lib/run-placement.mjs';
import { markerPath } from './engine-supervised.mjs';
import { waitFor } from './test-wait.test-helper.mjs';
import { CODEX_ROUTE } from './supervisor.test-helper.mjs';
import { exhaustiveTest } from './lib/exhaustive.test-helper.mjs';
import { prepareWorkspace } from './workspace.mjs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const POSIX = process.platform !== 'win32';
const SKIP = POSIX ? false : 'process groups and the durable launcher are POSIX here';
const BRANCH = 'feature/T-1';
const PASS_CMD = { cmd: process.execPath, args: ['-e', ''] };
const leaderAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Bounded: a promise that rejects after `ms` (a test never waits without a limit). */
const within = (ms, p, what) => Promise.race([p, new Promise((_, no) => { const h = setTimeout(() => no(new Error(`${what}: not done within ${ms} ms`)), ms); h.unref(); })]);

/** A succession run on a real origin, supervised by a one-ticket wave on its own ticket branch. */
/**
 * A fake `gh` for the supervised publication tests (first on fx.env's PATH): `pr list` answers the stored PRs with their head read from
 * the bare origin (as GitHub does after a push), `pr create` and `pr edit` store; anything else (the Owner Merge validation's `api`) fails.
 */
const FAKE_GH = (store, bare, git) => `#!${process.execPath}
const fs = require('node:fs'), { spawnSync } = require('node:child_process');
const a = process.argv.slice(2), flag = (k) => { const i = a.indexOf('--' + k); if (i >= 0) return a[i + 1]; const e = a.find((x) => x.startsWith('--' + k + '=')); return e ? e.slice(k.length + 3) : undefined; };
const st = fs.existsSync(${JSON.stringify(store)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(store)}, 'utf8')) : { prs: [], next: 100, calls: [] };
st.calls.push(a.slice(0, 2).join(' '));
const save = () => fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(st));
const head = (b) => (spawnSync(${JSON.stringify(git)}, ['--git-dir', ${JSON.stringify(bare)}, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + b], { encoding: 'utf8' }).stdout || '').trim();
if (a[0] === 'pr' && a[1] === 'list') { for (const p of st.prs) if (p.state === 'OPEN') p.headRefOid = head(p.headRefName) || p.headRefOid; save(); process.stdout.write(JSON.stringify(st.prs)); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const [owner, name] = flag('repo').split('/').slice(-2), n = st.next++;
  st.prs.push({ number: n, state: 'OPEN', headRefName: flag('head'), headRefOid: head(flag('head')), baseRefName: flag('base'), headRepository: { name }, headRepositoryOwner: { login: owner },
    isCrossRepository: false, url: 'https://github.com/' + owner + '/' + name + '/pull/' + n, body: fs.readFileSync(flag('body-file'), 'utf8') });
  save(); process.stdout.write('https://github.com/' + owner + '/' + name + '/pull/' + n + '\\n'); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'edit') { const p = st.prs.find((x) => x.number === Number(a[2])); p.body = fs.readFileSync(flag('body-file'), 'utf8'); save(); process.exit(0); }
save(); process.stderr.write('fake gh: not served'); process.exit(1);
`;

/**
 * `workspace: true` (ASTF-135): the ticket's work tree is created by code (workspace.mjs, as the Factory's PLAN step does: a new branch from
 * the fetched base OID, so it has NO upstream), the DAG is the committed `.specs/plans/T-1.dag.json` and the SUPERVISOR runs init. Otherwise
 * the fixture repo is the work tree, on a branch tracking origin/main, initialized here.
 */
export function driftWave(t, { nodes = [{ id: 'a', writes: ['src/a.txt'] }], behaviour = { a: { write: { 'src/a.txt': 'a1\n' } } }, config = {}, base = {}, publication, dependency = false, github = null, workspace = false, narrativeExtra = '', startAt } = {}) {
  const fx = fixture(t, { commit: true, nodes, behaviour, narrativeExtra, ...(startAt ? { startAt } : {}), config: { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, width: 1, base: 'main',
    pinnedBase: { remote: 'origin' }, succession: { version: 1 }, redEnvironment: { setup: [] }, testCommands: { proof: PASS_CMD, unit: PASS_CMD }, ...config } });
  if (startAt) { // a plan approved after the debate cutoff records its classification: a light (low + STANDARD) plan, approved at `startAt`
    const at = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).stdout.trim().slice(0, 12), text = readFileSync(fx.planFile, 'utf8');
    const narrative = `${text.slice(0, text.indexOf(BEGIN))}risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${at}; head=planned; declaration=none\nclassification: complexity=low\n\n`;
    writeFileSync(fx.planFile, `${narrative}${BEGIN}\n${JSON.stringify({ run_id: 'run-1', event: 'START', timestamp: startAt, approved_plan_digest: narrativeDigest(`${narrative}${BEGIN}\n${END}\n`) })}\n${END}\n`);
  }
  for (const [p, c] of Object.entries(base)) { mkdirSync(join(fx.repo, dirname(p)), { recursive: true }); writeFileSync(join(fx.repo, p), c); }
  const dagRel = '.specs/plans/T-1.dag.json';
  if (workspace) writeFileSync(join(fx.repo, dagRel), readFileSync(fx.dagFile)); // the approved DAG bytes, committed with the base
  const o = withOrigin(fx, github ? { github } : {});
  const wt = workspace ? join(fx.root, 'wt', 'T-1') : fx.repo;
  if (workspace) {
    const made = prepareWorkspace({ repo: fx.repo, worktree: wt, branch: BRANCH, base: 'origin/main', fetch: true });
    assert.equal(made.ok, true, JSON.stringify(made));
  } else o.feature('HEAD', BRANCH);
  if (github) {
    // the SHIP commit is made with the repository's own identity (as `git commit` would be): a CI runner has no global one
    o.git('config', 'user.name', 't'); o.git('config', 'user.email', 't@example.com');
    const git = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(fx.root, 'bin', 'gh'), FAKE_GH(join(fx.root, 'gh.json'), o.origin, git), { mode: 0o755 });
  }
  if (!workspace) {
    const init = fx.cli('init', { dag: fx.dagFile });
    assert.equal(init.status, 0, init.stdout + init.stderr);
  }
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: 'W-D', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [CODEX_ROUTE], ...(publication ? { publication } : {}),
    tickets: [...(dependency ? [{ key: 'T-0', plan: '.specs/plans/T-0.md', run_id: 'run-0', worktree: join(fx.root, 'gone-T-0'), branch: 'feature/T-0', deps: [], dep_mode: 'merged', resources: [] }] : []),
      { key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: wt, branch: BRANCH, deps: dependency ? ['T-0'] : [], dep_mode: 'merged', resources: [], ...(workspace ? { dag: dagRel } : {}) }] };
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
  // teardown (registered after the fixture's removal hook, so it runs first): no launched group outlives the test
  t.after(() => { try { for (const x of Object.values(J().ops)) if (x.pgid) try { process.kill(-x.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* no journal */ } });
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
    const gates = existsSync(fx.stateFile()) ? S().events.filter((e) => e.type === 'GATE').slice(-6) : 'no engine state';
    throw new Error(`not reached: ${JSON.stringify({ last, blocked: J().blocked, gates, ops: ops().map((x) => [x.op_id, x.state, x.result?.outcome ?? x.phase ?? null, x.result?.cause ?? null]) })}`);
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
  const read = (p) => readFileSync(join(wt, p), 'utf8');
  const wtGit = (...a) => spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
  const wtSha = (ref) => wtGit('rev-parse', ref).stdout.trim();
  /** The candidate of the work tree as it is now (measured from HEAD, as fx.candidate does in the fixture repo). */
  const candidate = () => {
    const r = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'candidate-id.mjs'), '--repo', wt, '--base', 'HEAD', '--exclude', '.specs/plans/T-1.md', '--exclude', 'session-log.md'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).candidate_id;
  };
  // a tick in its own process (the run's pinned supervisor copy) that SIGKILLs itself at the first hit of crash point `kill`
  const driver = join(fx.root, 'kill-tick.mjs'), killed = join(fx.root, 'killed');
  writeFileSync(driver, `import { readFileSync, writeFileSync } from 'node:fs';
const c = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const sup = await import(c.url);
const hit = (b) => { if (b === c.kill) { writeFileSync(c.killed, b); process.kill(process.pid, 'SIGKILL'); } };
const deps = { verifyWave: () => ({ ok: true, digest: c.D }), readManifest: () => ({ ok: true, manifest: c.manifest, digest: c.D, problems: [] }),
  admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: c.env, verifySubscription: () => true,
  agentSpec: (plan) => ({ file: process.execPath, args: [c.agent, plan.provider], shell: false }), hooks: { boundary: async (b) => hit(b), syncPoint: hit } };
const r = await sup.tick(c.opts, deps);
process.stdout.write(JSON.stringify(r.out));
`);
  /** Ticks in child processes until one is killed at `kill` (or `max` ticks pass). -> whether it was killed. */
  const killTick = async (kill, max = 12) => {
    const cfg = join(fx.root, 'kill-tick.json');
    writeFileSync(cfg, JSON.stringify({ url: fx.moduleUrl('supervisor.mjs'), kill, killed, D, manifest, env: fx.env, agent, opts }));
    for (let i = 0; i < max && !existsSync(killed); i++) {
      const r = spawnSync(process.execPath, [driver, cfg], { encoding: 'utf8', env: fx.env, timeout: 120000 });
      assert.ok(r.status === 0 || r.signal === 'SIGKILL', `kill tick: ${r.status} ${r.signal} ${r.stderr}`);
      for (const x of Object.values(J().ops)) if (x.kind === 'launch' && x.state !== 'recorded' && x.pgid) await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id);
    }
    return existsSync(killed);
  };
  return { fx, o, deps, opts, manifest, J, S, art, ops, run, land, read, killTick, wt, wtGit, wtSha, candidate };
}

const reviewOp = (J, rx) => Object.values(J.ops).find((x) => x.op === 'review.primary' && (!rx || x.gen === rx || x.op_id.endsWith(`:${rx}`)));

/** The recorded base moves of the ticket (`n`: how many must be recorded `synced`). */
const syncs = (J) => Object.values(J.ops).filter((x) => x.op === 'basesync');
const synced = (J, n = 1) => syncs(J).filter((x) => x.result?.outcome === 'synced').length >= n;

test('ASTF-135 scenario 1: an UNRELATED change lands on main during BUILD: the supervisor moves the run onto it before the review, with no owner step', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  const pinned = w.S().base.merge_base;
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive')); // the build ran on the pinned base; the change lands before the next tick
  const tip = w.land({ 'docs/unrelated.md': 'merged by someone else\n' });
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
  assert.deepEqual([done.base.merge_base, done.local_proof.base_commit, Number.isInteger(done.succession.generations[0].renewed.local_proof)], [tip, tip, true], 'the proof ran on the current base, in the generation');
  assert.deepEqual(done.review_chain.map((r) => [r.review_execution, r.kind, r.outcome]), [['rx-1', 'original', 'PASS']]);
  // the reviewer is given the run's verified merge base (the moved pin), never a range from a local base branch
  for (const leg of ['review.primary', 'review.second']) {
    const prompt = readFileSync(Object.values(w.J().ops).find((x) => x.op === leg).files.prompt, 'utf8');
    assert.ok(prompt.includes(`measured from the run's verified merge base ${tip}`) && prompt.includes(`git diff ${tip}`), `${leg}: the prompt names review_base ${tip}`);
  }
  assert.equal(w.J().blocked['T-1'], undefined);
  assert.equal(readFileSync(w.fx.planFile, 'utf8').match(/"event":"RETRY"/g), null, 'no RETRY');
});

/** Script the three review legs of `rx` (kind original) to PASS the CURRENT candidate (stamped as the launch stamps them). */
function passingReview(w, kind, rx, { rows, cand = w.fx.candidate() } = {}) {
  const primary = primaryReview(cand, { outcome: 'PASS' });
  w.art(`primary-${kind}`, rows ? { ...primary, deviation_rows: rows } : primary); // the supervisor lifts the rows to the gate input itself
  w.art(`second-${kind}`, secondOpinion(cand));
  w.art(`reconcile-${kind}`, { kind, review_execution: rx, primary: { ...primary, reviewer_identity: 'claude:claude-strong-x' },
    second_opinion: { ...secondOpinion(cand), route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' }, reconciliation: { dispositions: [] } });
  return cand;
}

test('ASTF-135 scenario 2: an incoming change to a file the task also changed merges cleanly: the merged file is what is reviewed, on the new base', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { base: { 'src/a.txt': 'one\ntwo\nthree\n' }, behaviour: { a: { write: { 'src/a.txt': 'ONE (task)\ntwo\nthree\n' } } } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive')); // the build ran on the pinned base; the change lands before the next tick
  const tip = w.land({ 'src/a.txt': 'one\ntwo\nTHREE (main)\n' });
  await w.run((J) => synced(J));
  const S = w.S();
  assert.equal(S.base.merge_base, tip);
  assert.equal(w.read('src/a.txt'), 'ONE (task)\ntwo\nTHREE (main)\n', 'both changes are in the work tree, merged by git');
  assert.equal(S.succession.generations[0].delta.base.map((e) => e.path).join(), 'src/a.txt', 'the generation records the incoming change it absorbed');
  const cand = passingReview(w, 'original', 'rx-1');
  await w.run(() => Boolean(w.S().ship_ready), 40);
  const done = w.S();
  assert.deepEqual([done.ship_ready.candidate_id, done.review_chain.at(-1).candidate_id], [cand, cand], 'the merged candidate is the reviewed and SHIP_READY one');
  assert.deepEqual([done.local_proof.base_commit, Number.isInteger(done.succession.generations[0].renewed.local_proof)], [tip, true]);
  assert.equal(w.J().blocked['T-1'], undefined);
});

test('ASTF-135 scenario 3: a conflict inside the approved writes is resolved by corrective work under drive (a recorded deviation); markers never reach the review', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { base: { 'src/a.txt': 'value = 1\n' }, behaviour: { a: { write: { 'src/a.txt': 'value = 2 (task)\n' } } } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive')); // the build ran on the pinned base; the change lands before the next tick
  const tip = w.land({ 'src/a.txt': 'value = 3 (main)\n' });
  const dev = `base-${tip.slice(0, 12)}-a`;
  w.fx.behave({ a: { write: { 'src/a.txt': 'value = 2 (task)\n' } }, [dev]: { write: { 'src/a.txt': 'value = 3 (main) + 2 (task)\n' } } }); // the resolving writer
  // the move: the conflict is applied with its markers and the corrective work is recorded; no review leg runs on it
  await w.run((J) => syncs(J).some((x) => x.phase === 'deviated'));
  assert.match(w.read('src/a.txt'), /^<<<<<<< [\s\S]*=======[\s\S]*>>>>>>> /m, 'git merged it with conflict markers');
  assert.deepEqual(w.S().deviations.map((d) => [d.id, d.node, d.authorized_by]), [[dev, 'a', 'factory:supervisor']], 'the existing deviation mechanism carries the corrective work');
  assert.equal(reviewOp(w.J()), undefined, 'no review leg ran on the conflicted tree');
  // the drive resolves it; only then does the move complete and the review start
  await w.run((J) => synced(J));
  assert.equal(w.read('src/a.txt'), 'value = 3 (main) + 2 (task)\n');
  assert.equal(reviewOp(w.J()), undefined, 'still no review before the move is recorded');
  const cand = passingReview(w, 'original', 'rx-1', { rows: [{ id: dev, outcome: 'PASS', evidence: 'src/a.txt keeps the incoming value and the task change' }] });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  const done = w.S();
  assert.equal(done.ship_ready.candidate_id, cand);
  assert.equal(done.review_chain.at(-1).deviations_reviewed?.includes(dev), true, 'the review covered the deviation');
  assert.equal(w.J().blocked['T-1'], undefined);
  assert.equal(readFileSync(w.fx.planFile, 'utf8').match(/"event":"RETRY"/g), null, 'no RETRY');
});

test('ASTF-135 scenario 4: drift AFTER review and verification: SHIP_READY is re-validated before publication; the generation owes ONE fresh review, never a retained one', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { publication: 'pull_request' });
  const first = passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  await w.run(() => Boolean(w.S().ship_ready), 40); // reviewed, proved, SHIP_READY on the pinned base
  const before = w.S();
  assert.equal(before.ship_ready.candidate_id, first);
  const tip = w.land({ 'docs/unrelated.md': 'merged after the review\n' });
  await w.run((J) => synced(J));
  const S = w.S();
  assert.equal(S.ship_ready, undefined, 'the old SHIP_READY is no longer accepted');
  assert.deepEqual(S.succession.generations.map((g) => [g.kind, g.review_required, g.new.base]), [['base', true, tip]], 'the generation owes its fresh review');
  assert.equal(S.freeze, null, 'the review freeze is released, never carried over');
  passingReview(w, 'original', 'rx-g1');
  await w.run(() => Boolean(w.S().ship_ready), 40);
  const done = w.S();
  assert.deepEqual(done.review_chain.map((r) => [r.review_execution, r.outcome, r.generation ?? 0]), [['rx-1', 'PASS', 0], ['rx-g1', 'PASS', 1]], 'exactly one fresh review, authorized by the generation');
  assert.deepEqual([done.local_proof.base_commit, Number.isInteger(done.succession.generations[0].renewed.local_proof), done.succession.generations[0].renewed.review], [tip, true, 'rx-g1']);
  assert.equal(readFileSync(w.fx.planFile, 'utf8').match(/"event":"RETRY"/g), null, 'no RETRY');
  assert.equal(w.J().blocked['T-1'], undefined);
});

/** A SHIP_READY run whose base then moves and breaks the repository's own check; ticks until the Factory has recorded its correction deviation. */
async function brokenByBase(t) {
  // once main carries docs/rule.txt, the task's file must satisfy it
  const CHECK = { cmd: process.execPath, args: ['-e', "const fs=require('fs');if(fs.existsSync('docs/rule.txt')&&!fs.readFileSync('src/a.txt','utf8').includes('rule')){console.log('not ok 1 - rule');process.exit(1)}"] };
  const w = driftWave(t, { publication: 'pull_request', config: { testCommands: { proof: CHECK, unit: CHECK } } });
  const first = passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  const tip = w.land({ 'docs/rule.txt': 'every a.txt names the rule\n' });
  await w.run((J) => (w.S().deviations ?? []).length > 0 || Boolean(J.blocked['T-1']), 40);
  const dev = w.S().deviations[0].id;
  w.fx.behave({ unknown: { write: { 'src/a.txt': 'a1 rule\n' } } }); // the supervisor's own correction brief carries no NODE= line
  const cand = predicted(w, { 'src/a.txt': 'a1 rule\n' });
  passingReview(w, 'original', 'rx-g2', { cand, rows: [{ id: dev, outcome: 'PASS', evidence: 'src/a.txt satisfies the rule' }] });
  return { w, first, tip, cand, dev };
}

test('ASTF-203: a check broken by the moved base is corrected after the base generation: the correction is re-recorded, re-proved and reviewed on the corrected candidate; stale evidence never ships; an independent ticket keeps running', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { w, first, tip, cand } = await brokenByBase(t);
  const other = fixture(t, { commit: true, config: { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, width: 1, candidateExclusions: ['.specs/plans/T-2.md', 'session-log.md'], testCommands: { proof: PASS_CMD, unit: PASS_CMD } } });
  const sh = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: other.repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  writeFileSync(join(other.repo, '.specs', 'plans', 'T-2.md'), readFileSync(other.planFile));
  writeFileSync(join(other.repo, '.specs', 'plans', 'T-2.dag.json'), readFileSync(other.dagFile));
  sh('add', '-A'); sh('commit', '-q', '-m', 'T-2 base');
  w.manifest.heavy_slots = 2;
  w.manifest.tickets.push({ key: 'T-2', plan: '.specs/plans/T-2.md', run_id: 'run-1', worktree: other.repo, branch: sh('rev-parse', '--abbrev-ref', 'HEAD'), deps: [], dep_mode: 'merged', resources: [], dag: '.specs/plans/T-2.dag.json' });
  await w.run((J) => Boolean(w.S().ship_ready) || Boolean(J.blocked['T-1']), 40);
  const done = w.S();
  assert.equal(w.J().blocked['T-1'], undefined);
  assert.deepEqual(done.succession.generations.map((g) => [g.kind, g.renewed.review]), [['base', null], ['correction', 'rx-g2']], "the base generation's review never ran; the correction's did");
  assert.equal(reviewOp(w.J(), 'rx-g1'), undefined);
  assert.deepEqual(done.review_chain.map((r) => [r.candidate_id, r.outcome]), [[first, 'PASS'], [cand, 'PASS']], 'the old review is history; the corrected candidate has its own');
  assert.deepEqual([done.ship_ready.candidate_id, done.local_proof.candidate_id, done.local_proof.base_commit], [cand, cand, tip]);
  assert.ok(w.ops().some((x) => x.ticket === 'T-2' && x.op === 'drive' && x.result?.outcome === 'ran'), 'the independent ticket was built meanwhile');
  assert.equal(readFileSync(w.fx.planFile, 'utf8').match(/"event":"RETRY"/g), null, 'no RETRY');
});

test('ASTF-203: a change no recorded work explains is never adopted into a new generation: nothing is reviewed into SHIP_READY', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { w } = await brokenByBase(t);
  await w.run(() => Boolean(w.S().deviations[0].bound), 40);
  writeFileSync(join(w.wt, 'src', 'a.txt'), 'a1 rule, then an unrecorded edit\n');
  await w.run((J, out) => out.tickets?.['T-1']?.parked === 'gate_refused' || Boolean(J.blocked['T-1']), 40);
  const S = w.S();
  assert.deepEqual([S.succession.generations.map((g) => g.kind), S.ship_ready, S.review_chain.length], [['base'], undefined, 1]);
  assert.equal(S.events.findLast((e) => e.type === 'GATE').code, 'stale_candidate');
});

test('ASTF-135 scenario 5: protected user work: an uncommitted change outside the approved writes that the incoming change touches, or an ignored file it would overwrite, Blocks only this ticket and nothing is written', { skip: SKIP, timeout: 600000 }, async (t) => {
  for (const [what, setup, code] of [
    ['an uncommitted edit outside the writes', (w) => writeFileSync(join(w.fx.repo, 'docs', 'in.txt'), 'my local notes\n'), 'base_drift_protected_change'],
    ['an ignored local file where the base adds one', (w) => { writeFileSync(join(w.fx.repo, '.git', 'info', 'exclude'), 'docs/new.md\n'); writeFileSync(join(w.fx.repo, 'docs', 'new.md'), 'my ignored file\n'); }, 'base_sync_would_overwrite'],
  ]) {
    const w = driftWave(t);
    setup(w);
    const head = w.o.sha('HEAD'), before = w.S();
    w.land({ 'docs/in.txt': 'input v2\n', 'docs/new.md': 'from main\n' });
    await w.run((J) => Boolean(J.blocked['T-1']));
    assert.equal(w.S().attempts.length, 0, `${what}: found at the first BUILD dispatch, before anything was built on the old base`);
    assert.equal(w.J().blocked['T-1'].code, code, what);
    assert.equal(w.o.sha('HEAD'), head, `${what}: the branch is not moved`);
    assert.equal(w.S().base.merge_base, before.base.merge_base, `${what}: the run is not moved`);
    assert.equal(w.S().succession?.transition, undefined, `${what}: no transition was even prepared`);
    assert.equal(readFileSync(join(w.fx.repo, code === 'base_sync_would_overwrite' ? 'docs/new.md' : 'docs/in.txt'), 'utf8'), code === 'base_sync_would_overwrite' ? 'my ignored file\n' : 'my local notes\n', `${what}: the user's file is untouched`);
    assert.equal(reviewOp(w.J()), undefined, `${what}: no review of the old base either`);
  }
});

test('ASTF-135 scenario 5b: a rewound (force-pushed) base is not routine: Blocked base_rewound, nothing written', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  const pinned = w.S().base.merge_base, head = w.o.sha('HEAD');
  w.o.rewind(w.o.sha(`${pinned}~1`)); // main is force-pushed below the commit the run was built on
  await w.run((J) => Boolean(J.blocked['T-1']));
  assert.equal(w.J().blocked['T-1'].code, 'base_rewound');
  assert.deepEqual([w.o.sha('HEAD'), w.S().base.merge_base, w.S().succession?.transition], [head, pinned, undefined], 'nothing moved, nothing prepared');
});

/** The candidate the work tree WILL have once `files` are written (computed on the tree, then the tree restored). */
function predicted(w, files) {
  const saved = Object.fromEntries(Object.keys(files).map((p) => [p, existsSync(join(w.fx.repo, p)) ? readFileSync(join(w.fx.repo, p)) : null]));
  for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(w.fx.repo, p)), { recursive: true }); writeFileSync(join(w.fx.repo, p), c); }
  const cand = w.fx.candidate();
  for (const [p, b] of Object.entries(saved)) if (b === null) rmSync(join(w.fx.repo, p)); else writeFileSync(join(w.fx.repo, p), b);
  return cand;
}

test('ASTF-135 scenario 3b: a conflict AFTER review: the resolution is recorded by succeed again and the ONE fresh review sees the resolved candidate', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { publication: 'pull_request', base: { 'src/a.txt': 'value = 1\n' }, behaviour: { a: { write: { 'src/a.txt': 'value = 2 (task)\n' } } } });
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'value = 2 (task)\n' }) });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  const tip = w.land({ 'src/a.txt': 'value = 3 (main)\n' });
  const dev = `base-${tip.slice(0, 12)}-a`;
  w.fx.behave({ [dev]: { write: { 'src/a.txt': 'value = 3 (main) + 2 (task)\n' } } });
  await w.run((J) => synced(J));
  const S = w.S();
  assert.deepEqual(S.succession.generations.map((g) => [g.kind, g.review_required]), [['base', true], ['correction', true]], 'the base generation, then the resolution recorded by succeed again');
  assert.equal(w.read('src/a.txt'), 'value = 3 (main) + 2 (task)\n');
  assert.equal(reviewOp(w.J(), 'rx-g1') ?? reviewOp(w.J(), 'rx-g2'), undefined, 'no review leg ran on the conflicted tree');
  const cand = passingReview(w, 'original', 'rx-g2', { rows: [{ id: dev, outcome: 'PASS', evidence: 'src/a.txt keeps both values' }] });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  const done = w.S();
  assert.deepEqual(done.review_chain.map((r) => [r.review_execution, r.outcome, r.generation ?? 0]), [['rx-1', 'PASS', 0], ['rx-g2', 'PASS', 2]], 'one fresh review, of the resolved candidate');
  assert.deepEqual([done.ship_ready.candidate_id, done.local_proof.base_commit], [cand, tip]);
  assert.equal(w.J().blocked['T-1'], undefined);
});

test('ASTF-135 (the former base_sync_failed path): a dependent whose succession run was initialized on the old base is moved onto the base holding its merged dependency, then launched; no owner RETRY', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { dependency: true });
  const pinned = w.S().base.merge_base;
  await (await w.fx.runModule('supervisor.mjs')).tick(w.opts, w.deps); // binds the wave; T-1 waits for T-0
  assert.equal(Object.values(w.J().ops).some((x) => x.ticket === 'T-1'), false, 'the dependent waits');
  // the dependency was merged by its owner: its merge commit is on main and recorded in the journal (ASTF-157 observes it so)
  const tip = w.land({ 'docs/from-T-0.md': 'the merged dependency\n' }, 'T-0 merged');
  const file = join(w.opts.stateDir, 'W-D', 'journal.json'), doc = JSON.parse(readFileSync(file, 'utf8'));
  doc.ship_ready['T-0'] = { at_seq: 1, merge: 'merged', shipped: true, merge_commit_sha: tip, observed: 'owner_merge' };
  writeFileSync(file, JSON.stringify(doc));
  await w.run((J) => Object.values(J.ops).some((x) => x.ticket === 'T-1' && x.op === 'drive'));
  const S = w.S();
  assert.deepEqual(S.succession.generations.map((g) => [g.kind, g.old.base, g.new.base]), [['base', pinned, tip]], 'the pin moved by a recorded generation');
  assert.equal(w.o.sha('HEAD'), tip, 'the dependent branch holds the merged dependency');
  assert.equal(syncs(w.J())[0].why, 'dependency');
  assert.deepEqual([w.J().blocked['T-1'], w.J().base_sync?.['T-1']], [undefined, undefined], 'neither Blocked nor named base_sync_failed');
});

// scenario 6: interruption and restart during the recovery. A tick is SIGKILLed at a crash point of the move (each recorded phase, each
// effect whose phase is not yet recorded, inside the Git step between the work tree and the branch and between the branch and the index);
// fresh ticks then resume from the journal and the actual Git and engine state
const CRASH_POINTS = ['base-sync-engine-prepare', 'base-sync-prepared', 'base-sync-staged', 'base-sync-tree', 'base-sync-branch', 'base-sync-applied', 'base-sync-engine-base', 'base-sync-done'];
async function crashAt(t, point) {
  const w = driftWave(t, { base: { 'src/a.txt': 'one\ntwo\nthree\n' }, behaviour: { a: { write: { 'src/a.txt': 'ONE (task)\ntwo\nthree\n' } } } });
  const pinned = w.S().base.merge_base;
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive')); // the build ran on the pinned base; the change lands before the next tick
  const tip = w.land({ 'src/a.txt': 'one\ntwo\nTHREE (main)\n', 'docs/unrelated.md': 'x\n' });
  assert.equal(await w.killTick(point), true, `the tick was killed at ${point}`);
  await w.run((J) => synced(J));
  const S = w.S();
  assert.equal(w.J().blocked['T-1'], undefined, `${point}: ${JSON.stringify(w.J().blocked)}`);
  assert.deepEqual(S.succession.generations.map((g) => [g.kind, g.old.base, g.new.base]), [['base', pinned, tip]], `${point}: exactly one generation`);
  assert.equal(S.succession.transition, undefined, `${point}: no transition left prepared`);
  assert.equal(w.o.sha('HEAD'), tip, `${point}: the branch is on the new base`);
  assert.equal(w.read('src/a.txt'), 'ONE (task)\ntwo\nTHREE (main)\n', `${point}: the completed work is kept, merged`);
  assert.equal(w.read('docs/unrelated.md'), 'x\n');
  const status = w.o.gitRaw('status', '--porcelain', '--untracked-files=all').stdout.split('\n').filter(Boolean).map((l) => l.trim()).sort();
  assert.deepEqual(status, ['M .specs/plans/T-1.md', 'M src/a.txt'], `${point}: the index is the new head; only the task delta is uncommitted`);
  assert.equal(w.o.git('for-each-ref', 'refs/ship-ticket/base-sync'), '', `${point}: the move's pinned objects are released`);
  assert.equal(syncs(w.J()).filter((x) => x.result?.outcome === 'synced').length, 1, `${point}: one recorded move`);
  // and the run continues to its review on the new base
  const cand = passingReview(w, 'original', 'rx-1');
  await w.run(() => Boolean(w.S().ship_ready), 40);
  assert.deepEqual([w.S().ship_ready.candidate_id, w.S().local_proof.base_commit], [cand, tip]);
}
test('ASTF-135 scenario 6: a tick killed between the work-tree move and the branch move: the restart completes the one move', { skip: SKIP, timeout: 600000 }, (t) => crashAt(t, 'base-sync-tree'));
exhaustiveTest('exhaustive: ASTF-135 scenario 6: a tick killed at every crash point of a base move: one generation, the work kept, nothing lost or repeated', { skip: SKIP, timeout: 1800000 }, async (t) => {
  for (const point of CRASH_POINTS) await t.test(point, (tt) => crashAt(tt, point));
});

// ---- review round 1 (ASTF-135) ----

/** Nothing of the move happened: the branch, the pin, no prepared transition, no pinned objects. */
function unmoved(w, head, pinned, what) {
  assert.deepEqual([w.o.sha('HEAD'), w.S().base.merge_base, w.S().succession?.transition], [head, pinned, undefined], `${what}: nothing moved, nothing prepared`);
  assert.equal(w.o.git('for-each-ref', 'refs/ship-ticket/base-sync'), '', `${what}: no pinned objects left`);
}

test('ASTF-135 review #2: a conflict git leaves WITHOUT markers (binary, modify/delete) is refused before anything moves; a resolution that leaves a marker line is never reviewed', { skip: SKIP, timeout: 600000 }, async (t) => {
  for (const [what, base, task, incoming] of [
    ['a binary conflict', { 'src/a.txt': Buffer.from([0, 1, 2, 3, 0]) }, Buffer.from([0, 9, 9, 9, 0]).toString('latin1'), { 'src/a.txt': Buffer.from([0, 7, 7, 7, 0]) }],
    ['a modify/delete conflict (the task file even holds a literal marker line)', { 'src/a.txt': 'one\n' }, 'one (task)\n>>>>>>> a literal line\n', { 'src/a.txt': null }],
  ]) {
    const w = driftWave(t, { base, publication: 'pull_request', behaviour: { a: { write: { 'src/a.txt': task } } } });
    const pinned = w.S().base.merge_base, head = w.o.sha('HEAD');
    passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': task }) }); // built and reviewed on the pinned base
    await w.run(() => Boolean(w.S().ship_ready), 40); // publication then parks here (no github.com remote): the check point re-validates
    const before = readFileSync(join(w.fx.repo, 'src/a.txt'));
    w.land(incoming);
    await w.run((J) => Boolean(J.blocked['T-1']));
    assert.equal(w.J().blocked['T-1'].code, 'base_conflict_unsupported', what);
    unmoved(w, head, pinned, what);
    assert.deepEqual(readFileSync(join(w.fx.repo, 'src/a.txt')), before, `${what}: the task's bytes are kept`);
  }
  // a writer that resolves only part of the conflict: its remaining marker line refuses it
  const w = driftWave(t, { base: { 'src/a.txt': 'value = 1\n' }, behaviour: { a: { write: { 'src/a.txt': 'value = 2 (task)\n' } } } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive')); // the build ran on the pinned base; the change lands before the next tick
  const tip = w.land({ 'src/a.txt': 'value = 3 (main)\n' });
  w.fx.behave({ a: { write: { 'src/a.txt': 'value = 2 (task)\n' } }, [`base-${tip.slice(0, 12)}-a`]: { write: { 'src/a.txt': 'value = 3 (main)\n>>>>>>> left over\n' } } });
  await w.run((J) => Boolean(J.blocked['T-1']));
  assert.equal(w.J().blocked['T-1'].code, 'base_conflict_unresolved');
  assert.equal(reviewOp(w.J()), undefined, 'never reviewed');
});

test('ASTF-135 review #3: staged-only content (staged, then edited) is never lost: the move is refused before any write', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  writeFileSync(join(w.fx.repo, 'docs', 'in.txt'), 'staged by the user\n');
  w.o.git('add', 'docs/in.txt');
  writeFileSync(join(w.fx.repo, 'docs', 'in.txt'), 'then edited\n');
  const pinned = w.S().base.merge_base, head = w.o.sha('HEAD');
  w.land({ 'docs/other.md': 'unrelated\n' });
  await w.run((J) => Boolean(J.blocked['T-1']));
  assert.equal(w.J().blocked['T-1'].code, 'base_sync_staged_change');
  unmoved(w, head, pinned, 'staged');
  assert.equal(w.o.git('show', ':docs/in.txt'), 'staged by the user', 'the staged content is still in the index');
});

test('ASTF-135 review #5: drift after the review legs ran is recovered before the base-dependent ship-ready gate (never SHIP_READY on the old base)', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  await w.run((J) => Boolean(reviewOp(J)));
  const tip = w.land({ 'docs/late.md': 'landed during the review\n' });
  await w.run((J) => synced(J));
  assert.equal(w.S().ship_ready, undefined, 'no SHIP_READY on the old base');
  assert.ok(Object.values(w.J().ops).some((x) => x.op === 'review' && x.state === 'recorded'), 'the review in flight was collected first');
  assert.equal(syncs(w.J())[0].why, 'gate ship-ready');
  passingReview(w, 'original', 'rx-g1');
  await w.run(() => Boolean(w.S().ship_ready), 40);
  assert.deepEqual([w.S().local_proof.base_commit, w.S().review_chain.at(-1).review_execution], [tip, 'rx-g1']);
});

test('ASTF-135 review #6: a further advance while a move was interrupted: the journalled move completes, then the further drift is recovered too', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  const tip1 = w.land({ 'docs/one.md': '1\n' });
  assert.equal(await w.killTick('base-sync-applied'), true);
  const tip2 = w.land({ 'docs/two.md': '2\n' }); // not fetched by anyone yet
  await w.run((J) => synced(J, 2));
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(w.S().succession.generations.map((g) => g.new.base), [tip1, tip2], 'the interrupted move, then the further one');
  assert.equal(w.o.sha('HEAD'), tip2);
});

test('ASTF-135 review #7: a local base branch that cannot follow (local-only commits) is refused before anything moves', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  const pinned = w.S().base.merge_base, head = w.o.sha('HEAD');
  const local = w.o.git('commit-tree', '-m', 'local only', `${pinned}^{tree}`, '-p', pinned); // a commit only the local main has
  w.o.git('update-ref', 'refs/heads/main', local);
  w.land({ 'docs/other.md': 'x\n' });
  await w.run((J) => Boolean(J.blocked['T-1']));
  assert.equal(w.J().blocked['T-1'].code, 'base_sync_local_base');
  unmoved(w, head, pinned, 'local base');
  assert.equal(w.o.sha('refs/heads/main'), local, 'the local base is untouched');
});

test('ASTF-135 review #9 and refs: a branch moved during an interrupted move refuses BEFORE the work tree moves, and the pinned objects are released', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { base: { 'src/a.txt': 'one\ntwo\nthree\n' }, behaviour: { a: { write: { 'src/a.txt': 'ONE (task)\ntwo\nthree\n' } } } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive')); // the build ran on the pinned base; the change lands before the next tick
  w.land({ 'src/a.txt': 'one\ntwo\nTHREE (main)\n' });
  assert.equal(await w.killTick('base-sync-staged'), true);
  const tree = w.read('src/a.txt');
  w.o.git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'someone commits on the ticket branch');
  await w.run((J) => Boolean(J.blocked['T-1']));
  assert.equal(w.J().blocked['T-1'].code, 'base_sync_branch_moved');
  assert.equal(w.read('src/a.txt'), tree, 'the work tree did not move');
  assert.equal(w.o.git('for-each-ref', 'refs/ship-ticket/base-sync'), '', 'no pinned objects left after the Block');
});

// ASTF-135: the former 'default config (no succession)' stop is now the run init could not supply recovery to: see 'by default, skipped' below

test('ASTF-135 round 2 (low): a marker-like line the file already had before the merge is content, not a leftover: the resolution is accepted', { skip: SKIP, timeout: 600000 }, async (t) => {
  const lit = '>>>>>>> a literal line this file has always had\n';
  const w = driftWave(t, { base: { 'src/a.txt': `value = 1\n${lit}` }, behaviour: { a: { write: { 'src/a.txt': `value = 2 (task)\n${lit}` } } } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive')); // the build ran on the pinned base; the change lands before the next tick
  const tip = w.land({ 'src/a.txt': `value = 3 (main)\n${lit}` });
  w.fx.behave({ a: { write: { 'src/a.txt': `value = 2 (task)\n${lit}` } }, [`base-${tip.slice(0, 12)}-a`]: { write: { 'src/a.txt': `value = 3 (main) + 2 (task)\n${lit}` } } });
  await w.run((J) => synced(J) || Boolean(J.blocked['T-1']));
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.equal(w.read('src/a.txt'), `value = 3 (main) + 2 (task)\n${lit}`);
});

test('ASTF-135 round 2 #6: a fetch that fails once while an applied move is resumed is retried, never a permanent Block', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive'));
  const tip1 = w.land({ 'docs/one.md': '1\n' });
  assert.equal(await w.killTick('base-sync-applied'), true);
  const tip2 = w.land({ 'docs/two.md': '2\n' });
  const real = w.deps.baseTip;
  w.deps.baseTip = () => ({ ok: false, code: 'base_tip_unreadable', reason: 'test: the fetch fails this once' });
  const out = await w.run(() => true, 1);
  assert.equal(w.J().blocked['T-1'], undefined, `a failed fetch is not a Block: ${JSON.stringify(out.tickets)}`);
  assert.equal(out.tickets['T-1']?.waiting, 'base_sync_generation', JSON.stringify(out.tickets));
  if (real) w.deps.baseTip = real; else delete w.deps.baseTip;
  await w.run((J) => synced(J, 2));
  assert.deepEqual(w.S().succession.generations.map((g) => g.new.base), [tip1, tip2]);
});

test('ASTF-135 round 2 #7: a wave WITHOUT publication re-validates SHIP_READY before the hand-off: the run follows the moved base and is SHIP_READY again on it', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  const cand = passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  passingReview(w, 'original', 'rx-g1', { cand }); // the unrelated move keeps the candidate: the fresh review is dispatched in the tick that follows the base
  const tip = w.land({ 'docs/late.md': 'x\n' });
  await w.run((J) => synced(J));
  assert.equal(syncs(w.J())[0].why, 'publication', 'the move ran in the ticket\'s own step (the hand-off check only found it)');
  assert.equal(w.S().ship_ready, undefined, 'the stale SHIP_READY no longer stands');
  await w.run(() => Boolean(w.S().ship_ready), 40);
  assert.deepEqual([w.S().local_proof.base_commit, w.S().review_chain.at(-1).review_execution], [tip, 'rx-g1']);
});

test('ASTF-135 round 2 #8 + coverage: drift between the push and the PR, through supervisor.tick: the PR child waits, the run follows the base, the waiting op is superseded and the next generation publishes (merge commit, fast-forward push, one PR)', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = driftWave(t, { publication: 'pull_request', github: 'acme/widget' });
  const cand = passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  const pub = (op, outcome = 'published') => Object.values(w.J().ops).filter((x) => x.op === op && x.spec_kind === 'publish' && (!outcome || x.result?.outcome === outcome));
  await w.run(() => pub('push', null).length === 1, 40); // the push ran (its record is settled by the next tick, which then starts the PR)
  const C = pub('commit')[0].result.commit;
  // the base moves; this tick the supervisor cannot read it (the remote answers late), so only the PR child, reading it right before
  // its write, sees it: a no-effect wait
  const tip = w.land({ 'docs/late.md': 'x\n' });
  passingReview(w, 'original', 'rx-g1', { cand }); // the unrelated move keeps the candidate
  w.deps.baseTip = () => ({ ok: false, code: 'base_tip_unreadable', reason: 'test: late' });
  await w.run(() => pub('pr', null).some((x) => x.wait?.cause === 'base_moved'), 6);
  assert.equal(JSON.parse(readFileSync(join(w.fx.root, 'gh.json'), 'utf8')).prs.length, 0, 'no PR on the stale base');
  delete w.deps.baseTip;
  await w.run(() => pub('pr').length === 1, 60);
  const J = w.J(), S = w.S();
  assert.deepEqual(J.blocked, {});
  assert.ok(Object.values(J.ops).some((x) => x.op === 'pr' && x.result?.outcome === 'superseded'), 'the waiting PR op of the old generation is superseded, not left live');
  assert.deepEqual(S.succession.generations.map((g) => [g.kind, g.new.base]), [['base', tip]]);
  const S2 = pub('commit').at(-1).result.commit, N = w.o.sha(`${S2}^`);
  assert.deepEqual([w.o.sha(`${N}^1`), w.o.sha(`${N}^2`), w.o.sha(`${N}^{tree}`)], [C, tip, w.o.sha(`${tip}^{tree}`)], 'the SHIP commit sits on the generation merge commit of the pushed head and the new base');
  assert.equal(w.o.gitRaw('--git-dir', w.o.origin, 'rev-parse', 'refs/heads/feature/T-1').stdout.trim(), S2, 'pushed as a fast-forward (no force exists in the path)');
  const gh = JSON.parse(readFileSync(join(w.fx.root, 'gh.json'), 'utf8'));
  assert.deepEqual(gh.prs.map((x) => [x.number, x.headRefOid]), [[100, S2]], 'one PR, on the new head');
  assert.deepEqual(S.review_chain.map((r) => r.review_execution), ['rx-1', 'rx-g1']);
});

// ---- review round 3 (ASTF-135) ----

test('ASTF-135 round 3 A1: a hand-off (no publication) is recorded in the journal; a later base move never touches the handed-over run', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  await w.run((J) => Boolean(J.handed_off?.['T-1']), 40);
  const rec = w.J().handed_off['T-1'], head = w.o.sha('HEAD'), pinned = w.S().base.merge_base;
  assert.deepEqual([rec.candidate, rec.base], [w.S().ship_ready.candidate_id, pinned], 'the hand-off names the candidate and the base it was checked on');
  w.land({ 'docs/after.md': 'after the hand-off\n' });
  for (let i = 0; i < 3; i++) await w.run(() => true, 1);
  assert.deepEqual([syncs(w.J()).length, w.o.sha('HEAD'), w.S().base.merge_base, w.S().succession?.g ?? 0], [0, head, pinned, 0], 'the owner holds it: nothing moved');
});

test('ASTF-135 round 3 A2: the hand-off check runs behind the supervision claim: a run another journal manages is never moved by this one', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'gate.ship-ready'), 40); // SHIP_READY ran; the next tick would hand over
  const other = join(w.fx.root, 'other-journal.json');
  writeFileSync(other, JSON.stringify({ wave_id: 'W-OTHER', ops: {}, blocked: {}, ship_ready: {} }));
  writeFileSync(markerPath(enginePaths(w.fx.repo, 'T-1').dir, 'T-1'), JSON.stringify({ wave_id: 'W-OTHER', ticket: 'T-1', run_id: 'run-1', journal: other }));
  const head = w.o.sha('HEAD');
  w.land({ 'docs/x.md': 'x\n' });
  const out = await w.run(() => true, 1);
  assert.equal(out.tickets['T-1']?.parked, 'run_supervised_elsewhere', JSON.stringify(out.tickets));
  assert.deepEqual([syncs(w.J()).length, w.o.sha('HEAD'), w.J().handed_off?.['T-1']], [0, head, undefined]);
});

test('ASTF-135 round 3 A3: run() reports a hand-off only after a successful base check (never without succession on an unreadable base)', { skip: SKIP, timeout: 900000 }, async (t) => {
  // A3: no succession and an unreadable base: never reported as handed over
  // (ASTF-135: a run init supplies no succession to: RED-bearing, no declared RED environment)
  const d = driftWave(t, { ...RED_RUN, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined, testCommands: { proof: PASS_CMD, unit: RED_TAP } } });
  assert.equal(d.S().config.succession, undefined);
  passingReview(d, 'original', 'rx-1', { cand: predicted(d, RED_DONE) });
  const sup = await d.fx.runModule('supervisor.mjs'), fast = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), runPaceMs: 500 };
  const r1 = await within(240000, sup.run(d.opts, { ...d.deps, ...fast, baseTip: () => ({ ok: false, code: 'base_tip_unreadable', reason: 'test: unreadable' }) }), 'run() with an unreadable base');
  assert.equal(r1.out.outcome, 'stalled', JSON.stringify(r1.out));
  assert.equal(r1.out.tickets['T-1'], 'parked:handoff_unverified');
  assert.equal(d.J().handed_off?.['T-1'], undefined);
  const r2 = await within(240000, sup.run(d.opts, { ...d.deps, ...fast }), 'run() with a readable base'); // the base reads, and it did not move: handed over
  assert.deepEqual([r2.out.outcome, r2.out.tickets['T-1']], ['settled', 'ship_ready'], JSON.stringify(r2.out));
});

test('ASTF-135 round 3 C: an in-flight base move waiting on the remote for longer than the stall limit is never a run() stall', { skip: SKIP, timeout: 900000 }, async (t) => {
  const fast = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), runPaceMs: 500 };
  const w = driftWave(t);
  w.land({ 'docs/x.md': 'x\n' }); // found at the first BUILD dispatch
  const S2 = await w.fx.runModule('supervisor.mjs');
  let fails = 0;
  const flaky = async (tk, step) => { if (step === 'base' && fails++ < S2.RUN_STALLED_TICKS + 2) throw Object.assign(new Error('test: the remote answers late'), { code: 'base_remote_unavailable' }); return S2.syncSuccessionViaEngine(tk, step); };
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  const r3 = await within(300000, S2.run(w.opts, { ...w.deps, ...fast, syncSuccession: flaky }), 'run() through a waiting base move');
  assert.deepEqual([r3.out.outcome, r3.out.tickets['T-1']], ['settled', 'ship_ready'], JSON.stringify(r3.out));
  assert.ok(fails > S2.RUN_STALLED_TICKS, `the wait outlasted the stall limit (${fails} failed reads)`);
  assert.equal(w.S().succession.generations.length, 1);
});

test('ASTF-135 round 3 B: a real conflict-marker-size attribute: a leftover marker of THAT width is never reviewed', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { base: { 'src/a.txt': 'value = 1\n', '.gitattributes': 'src/a.txt conflict-marker-size=12\n' }, behaviour: { a: { write: { 'src/a.txt': 'value = 2 (task)\n' } } } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive')); // the build ran on the pinned base; the change lands before the next tick
  const tip = w.land({ 'src/a.txt': 'value = 3 (main)\n' });
  w.fx.behave({ a: { write: { 'src/a.txt': 'value = 2 (task)\n' } }, [`base-${tip.slice(0, 12)}-a`]: { write: { 'src/a.txt': 'value = 3 (main) + 2 (task)\n>>>>>>>>>>>> left over\n' } } });
  await w.run((J) => syncs(J).some((x) => x.phase === 'deviated') || Boolean(J.blocked['T-1']));
  assert.match(w.read('src/a.txt'), /^<{12} /m, 'git wrote 12-wide markers (the attribute)');
  assert.equal(syncs(w.J())[0].widths['src/a.txt'], 12, 'the width git used is recorded with the move');
  await w.run((J) => Boolean(J.blocked['T-1']));
  assert.equal(w.J().blocked['T-1'].code, 'base_conflict_unresolved');
  assert.equal(reviewOp(w.J()), undefined);
});

// ---- review round 4 (ASTF-135): every base move goes through a claimed, fault-handled ticket path ----

/** An engine crash in the Factory's own code (ASTF-171 shape): the engine refused nothing. */
const crash = () => Object.assign(new Error('test: the engine crashed'), { code: 'factory_fault', fault: { error: 'TypeError', frames: ['supervisor.mjs:10'], node: process.versions.node, platform: process.platform } });

test('ASTF-135 round 4 (a): a tick killed after the `checked` phase of a move found at the hand-off (no publication) is resumed by the next ticks', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  const cand = passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  // deterministic: while the base cannot be read the hand-off parks (never handed over), so the scenario below always runs
  w.deps.baseTip = () => ({ ok: false, code: 'base_tip_unreadable', reason: 'test: held' });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  await w.run(() => true, 1);
  assert.equal(w.J().handed_off?.['T-1'], undefined, 'not handed over while the base is unread');
  delete w.deps.baseTip;
  passingReview(w, 'original', 'rx-g1', { cand });
  const tip = w.land({ 'docs/late.md': 'x\n' });
  assert.equal(await w.killTick('base-sync-engine-prepare'), true, 'killed right after the checked phase, its prepare done');
  assert.equal(syncs(w.J())[0].phase, 'checked');
  await w.run((J) => Boolean(J.handed_off?.['T-1']), 40);
  assert.deepEqual([w.S().base.merge_base, syncs(w.J()).filter((x) => x.result?.outcome === 'synced').length, w.J().blocked['T-1']], [tip, 1, undefined]);
});

test('ASTF-135 round 4 (b): an engine FAULT in a move found at the hand-off or for a dependent never fails the tick: recorded on that ticket and retried', { skip: SKIP, timeout: 600000 }, async (t) => {
  // the hand-off check found the drift; the ticket's own step runs the move and its fault handling records the crash
  const w = driftWave(t);
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  // deterministic: while the base cannot be read the hand-off parks (never handed over), so the scenario below always runs
  w.deps.baseTip = () => ({ ok: false, code: 'base_tip_unreadable', reason: 'test: held' });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  await w.run(() => true, 1);
  assert.equal(w.J().handed_off?.['T-1'], undefined, 'not handed over while the base is unread');
  delete w.deps.baseTip;
  w.land({ 'docs/late.md': 'x\n' });
  {
    const sup = await w.fx.runModule('supervisor.mjs');
    const r = await sup.tick(w.opts, { ...w.deps, syncSuccession: async () => { throw crash(); } });
    assert.equal(r.code, 0, JSON.stringify(r.out));
    assert.equal(r.out.tickets['T-1']?.parked, 'factory_fault', `the hand-off scenario ran: ${JSON.stringify(r.out.tickets)}`);
  }
  // a dependent's move: the same handling, through the same claimed path
  const d = driftWave(t, { dependency: true });
  await (await d.fx.runModule('supervisor.mjs')).tick(d.opts, d.deps);
  const tip = d.land({ 'docs/from-T-0.md': 'the merged dependency\n' }, 'T-0 merged');
  const file = join(d.opts.stateDir, 'W-D', 'journal.json'), doc = JSON.parse(readFileSync(file, 'utf8'));
  doc.ship_ready['T-0'] = { at_seq: 1, merge: 'merged', shipped: true, merge_commit_sha: tip, observed: 'owner_merge' };
  writeFileSync(file, JSON.stringify(doc));
  const sup = await d.fx.runModule('supervisor.mjs');
  const r1 = await sup.tick(d.opts, { ...d.deps, syncSuccession: async () => { throw crash(); } });
  assert.equal(r1.code, 0, JSON.stringify(r1.out));
  assert.equal(r1.out.tickets['T-1']?.parked, 'factory_fault', JSON.stringify(r1.out.tickets));
  // (c) a retryable remote wait of the dependent's move is reported as the typed wait run() treats as self-ending, never a failure
  let calls = 0;
  const r2 = await sup.tick(d.opts, { ...d.deps, syncSuccession: async (tk, step) => { if (step === 'base' && calls++ < 2) throw Object.assign(new Error('late'), { code: 'base_remote_unavailable' }); return sup.syncSuccessionViaEngine(tk, step); } });
  assert.equal(r2.out.tickets['T-1']?.waiting, 'base_sync_generation', JSON.stringify(r2.out.tickets));
  assert.equal(d.J().base_sync?.['T-1'], undefined, 'not named a base sync failure');
  await d.run((J) => synced(J));
  assert.equal(d.S().base.merge_base, tip);
});

// ---- review round 5 (ASTF-135) ----

test('ASTF-135 round 5 (1): a post-review move killed after it was applied (a fingerprinted task file changed) is resumed before readiness reads the engine drift', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { publication: 'pull_request', base: { 'src/a.txt': 'one\ntwo\nthree\n' }, behaviour: { a: { write: { 'src/a.txt': 'ONE (task)\ntwo\nthree\n' } } } });
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'ONE (task)\ntwo\nthree\n' }) });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  const tip = w.land({ 'src/a.txt': 'one\ntwo\nTHREE (main)\n' });
  assert.equal(await w.killTick('base-sync-applied'), true);
  assert.equal(w.read('src/a.txt'), 'ONE (task)\ntwo\nTHREE (main)\n', 'the work tree moved before the kill: the engine sees a changed fingerprinted file');
  await w.run((J) => synced(J), 6);
  assert.deepEqual([w.S().base.merge_base, w.S().succession.generations.length, w.J().blocked['T-1']], [tip, 1, undefined]);
});

test('ASTF-135 round 5 (2): no publication: a SHIP_READY whose base cannot be re-read at the hand-off step is parked, never recorded as handed over', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t);
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'a1\n' }) });
  // deterministic: while the base cannot be read the hand-off parks (never handed over), so the scenario below always runs
  w.deps.baseTip = () => ({ ok: false, code: 'base_tip_unreadable', reason: 'test: held' });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  await w.run(() => true, 1);
  assert.equal(w.J().handed_off?.['T-1'], undefined, 'not handed over while the base is unread');
  delete w.deps.baseTip;
  w.land({ 'docs/late.md': 'x\n' });
  // the hand-off check reads the moved base (and has the ticket stepped); the step's own read then fails, transiently
  let reads = 0;
  const sup = await w.fx.runModule('supervisor.mjs');
  const real = (await import('./base-recovery.mjs')).baseTip;
  const r = await sup.tick(w.opts, { ...w.deps, baseTip: (...a) => (reads++ === 0 ? real(...a) : { ok: false, code: 'base_tip_unreadable', reason: 'test: transient' }) });
  assert.ok(reads >= 2, `the step read the base too (${reads})`);
  assert.equal(r.out.tickets['T-1']?.parked, 'handoff_unverified', JSON.stringify(r.out.tickets));
  assert.deepEqual([w.J().ship_ready['T-1'], w.J().handed_off?.['T-1'], syncs(w.J()).length], [undefined, undefined, 0], 'nothing recorded on the stale SHIP_READY');
});

test('ASTF-135 round 5 (3): a literal `=======` the file had once does not hide a generated one: occurrences are counted', { skip: SKIP, timeout: 600000 }, async (t) => {
  const lit = '=======\n';
  const w = driftWave(t, { base: { 'src/a.txt': `value = 1\n${lit}` }, behaviour: { a: { write: { 'src/a.txt': `value = 2 (task)\n${lit}` } } } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive'));
  const tip = w.land({ 'src/a.txt': `value = 3 (main)\n${lit}` });
  w.fx.behave({ a: { write: { 'src/a.txt': `value = 2 (task)\n${lit}` } }, [`base-${tip.slice(0, 12)}-a`]: { write: { 'src/a.txt': `value = 3 (main)\n${lit}value = 2 (task)\n${lit}` } } });
  await w.run((J) => Boolean(J.blocked['T-1']) || synced(J));
  assert.equal(w.J().blocked['T-1']?.code, 'base_conflict_unresolved', JSON.stringify(w.J().blocked));
});

test('ASTF-135 round 6: an interrupted move is not resumed once the ticket\'s plan binding fails; its remote wait is reported at ticket level', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { publication: 'pull_request', base: { 'src/a.txt': 'one\ntwo\nthree\n' }, behaviour: { a: { write: { 'src/a.txt': 'ONE (task)\ntwo\nthree\n' } } } });
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, { 'src/a.txt': 'ONE (task)\ntwo\nthree\n' }) });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  w.land({ 'src/a.txt': 'one\ntwo\nTHREE (main)\n' });
  assert.equal(await w.killTick('base-sync-applied'), true);
  const before = syncs(w.J())[0].phase;
  const sup = await w.fx.runModule('supervisor.mjs');
  const late = async () => { throw Object.assign(new Error('late'), { code: 'base_remote_unavailable' }); };
  const unbound = () => ({ ok: false, code: 'wave_unapproved', digest: 'sha256:' + '2'.repeat(64), tickets: { 'T-1': { ok: false, reason: 'the approved plan changed' } } });
  const r1 = await sup.tick(w.opts, { ...w.deps, verifyWave: unbound, syncSuccession: late });
  assert.equal(r1.code, 0, JSON.stringify(r1.out));
  assert.deepEqual([syncs(w.J())[0].phase, r1.out.tickets['T-1']?.waiting], [before, undefined], 'no authority: the move is left where it was');
  const r2 = await sup.tick(w.opts, { ...w.deps, syncSuccession: late });
  assert.equal(r2.out.tickets['T-1']?.waiting, 'base_sync_generation', JSON.stringify(r2.out.tickets));
});

// ------------------------------------------------------------------------------------------------- ASTF-135: recovery by default

const RED_TAP = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'spec/red.test.mjs'], format: 'tap' };
const RED_SPEC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '../src/impl.mjs';\ntest('fails on assertion', () => { assert.equal(value(), 2); });\n";
/** A RED-bearing run: r writes the RED spec, impl (after r) makes it pass; the base carries impl v1. */
const RED_RUN = {
  nodes: [{ id: 'r', writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], writes: ['src/impl.mjs'] }],
  behaviour: { r: { write: { 'spec/red.test.mjs': RED_SPEC } }, impl: { write: { 'src/impl.mjs': 'export const value = () => 2;\n' } } },
  base: { 'src/impl.mjs': 'export const value = () => 1;\n' },
};
const RED_DONE = { 'spec/red.test.mjs': RED_SPEC, 'src/impl.mjs': 'export const value = () => 2;\n' };
const defaultsEvent = (S) => S.events.filter((e) => e.type === 'FACTORY_DEFAULTS');

test('ASTF-135 by default: a run whose workspace workspace.mjs created (no upstream) and whose DAG declares no succession is initialized BY THE SUPERVISOR with recovery supplied; drift then recovers with no RETRY; the plan and DAG bytes are untouched', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { workspace: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  const planBefore = readFileSync(join(w.wt, '.specs/plans/T-1.md')), dagBefore = readFileSync(join(w.wt, '.specs/plans/T-1.dag.json'));
  assert.equal(w.wtGit('rev-parse', '--abbrev-ref', '@{upstream}').status === 0, false, 'precondition: the created ticket branch has no upstream');
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive'));
  const S0 = w.S();
  assert.equal(Object.values(w.J().ops).filter((x) => x.op === 'init' && x.result?.outcome === 'ran').length, 1, 'the supervisor ran init');
  assert.deepEqual([S0.config.pinnedBase, S0.config.succession, S0.config.redEnvironment], [{ remote: 'origin' }, { version: 1 }, undefined], 'pinnedBase and succession supplied, nothing else');
  assert.deepEqual(defaultsEvent(S0).map((e) => [e.applied, e.skipped]), [[['pinnedBase', 'succession'], null]], 'the record of what init supplied');
  assert.ok(S0.policy_version >= 400, `the succession twin is recorded (policy and config agree): ${S0.policy_version}`);
  assert.equal(S0.base.merge_base, w.wtSha('HEAD'), 'pinned to the remote base');
  assert.deepEqual(JSON.parse(dagBefore).config.succession, undefined, 'the approved DAG declares nothing');
  const tip = w.land({ 'docs/unrelated.md': 'merged by someone else\n' });
  await w.run((J) => synced(J));
  const S = w.S();
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(S.succession.generations.map((g) => [g.kind, g.new.base]), [['base', tip]], 'one in-run base generation');
  assert.equal(w.wtSha('HEAD'), tip, 'the ticket branch follows the new base');
  assert.equal(w.read('docs/unrelated.md'), 'merged by someone else\n');
  assert.equal(w.read('src/a.txt'), 'a1\n', 'the completed work is kept');
  passingReview(w, 'original', 'rx-1', { cand: w.candidate() });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  assert.deepEqual([w.S().local_proof.base_commit, w.S().ship_ready.base?.merge_base ?? w.S().base.merge_base], [tip, tip], 'proved and SHIP_READY on the new base');
  assert.equal(readFileSync(join(w.wt, '.specs/plans/T-1.md'), 'utf8').match(/"event":"RETRY"/g), null, 'no RETRY');
  assert.ok(readFileSync(join(w.wt, '.specs/plans/T-1.dag.json')).equals(dagBefore), 'the DAG bytes are unchanged');
  const narrative = (b) => { const s = b.toString('utf8'); return s.slice(0, s.indexOf('<!-- RUN-STATE')); };
  assert.equal(narrative(readFileSync(join(w.wt, '.specs/plans/T-1.md'))), narrative(planBefore), 'the approved narrative is unchanged');
});

test('ASTF-135 by default, RED: a RED-bearing run that declares only config.redEnvironment gets recovery supplied, and RED is renewed on the moved base', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { ...RED_RUN, config: { pinnedBase: undefined, succession: undefined, redEnvironment: { setup: [] }, testCommands: { proof: PASS_CMD, unit: RED_TAP } } });
  assert.deepEqual([w.S().config.succession, defaultsEvent(w.S())[0].applied], [{ version: 1 }, ['pinnedBase', 'succession']]);
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive' && x.state === 'recorded') && Boolean(w.S().gates.red.r));
  const tip = w.land({ 'docs/unrelated.md': 'x\n' });
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, RED_DONE) });
  await w.run(() => Boolean(w.S().ship_ready), 60);
  const S = w.S();
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(S.succession.generations.map((g) => [g.kind, g.new.base]), [['base', tip]]);
  assert.equal(S.gates.red.r.base_commit, tip, 'RED renewed on the new base');
  assert.equal(S.local_proof.base_commit, tip);
});

test('ASTF-135 by default, skipped: a RED-bearing run that declares no config.redEnvironment keeps the archive route; a moved base parks it naming the recorded reason, never published stale', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { ...RED_RUN, publication: 'pull_request', config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined, testCommands: { proof: PASS_CMD, unit: RED_TAP } } });
  const S0 = w.S();
  assert.deepEqual([S0.config.pinnedBase, S0.config.succession, S0.base], [undefined, undefined, undefined], 'nothing supplied: the run is byte-for-byte today\'s config');
  assert.deepEqual(defaultsEvent(S0).map((e) => e.skipped?.code), ['red_environment_undeclared']);
  assert.ok(S0.policy_version < 400, 'no succession twin');
  passingReview(w, 'original', 'rx-1', { cand: predicted(w, RED_DONE) });
  await w.run(() => Boolean(w.S().ship_ready), 60);
  const head = w.o.sha('HEAD');
  w.land({ 'docs/other.md': 'x\n' });
  const out = await w.run((J, o) => o.tickets?.['T-1']?.parked === 'base_drift_needs_succession');
  assert.match(out.tickets['T-1'].reason, /red_environment_undeclared/, 'the park names the recorded skip reason');
  assert.equal(Object.values(w.J().ops).some((x) => ['commit', 'push', 'pr', 'basesync'].includes(x.op)), false, 'nothing published, nothing moved');
  assert.deepEqual([w.o.sha('HEAD'), w.J().blocked['T-1'], w.J().ship_ready['T-1']], [head, undefined, undefined]);
});

test('ASTF-135 by default: an origin unreachable at init is refused (base_remote_unavailable) and retried by the next tick, never initialized without the pin', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { workspace: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  const url = w.wtGit('config', '--get', 'remote.origin.url').stdout.trim();
  assert.equal(w.wtGit('config', 'remote.origin.url', join(w.fx.root, 'offline.git')).status, 0);
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'init' && x.state === 'recorded'), 5);
  const refusedInit = Object.values(w.J().ops).find((x) => x.op === 'init');
  // held: an unavailable remote is retried on the supervisor's hold pacing, never parked as permanent nor Blocked
  assert.deepEqual([refusedInit.result.outcome, refusedInit.result.cause], ['held', 'base_remote_unavailable']);
  assert.equal(existsSync(w.fx.stateFile()), false, 'no state: never initialized without the pin');
  assert.equal(w.J().blocked['T-1'], undefined);
  assert.equal(w.wtGit('config', 'remote.origin.url', url).status, 0); // the remote is back
  w.deps.now = () => Date.now() + 2 * 60 * 60 * 1000; // past the hold pacing (the clock paces only)
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'init' && x.result?.outcome === 'ran'));
  assert.deepEqual([w.S().config.succession, w.S().base.merge_base], [{ version: 1 }, w.wtSha('HEAD')], 'initialized with recovery once the remote answers');
  assert.equal(w.J().blocked['T-1'], undefined);
});

test('ASTF-135 by default: declared values win (a declared remote and RED environment are kept as written)', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { config: { pinnedBase: { remote: 'origin' }, succession: undefined, redEnvironment: { setup: [{ cmd: process.execPath, args: ['-e', ''] }] } } });
  const S = w.S();
  assert.deepEqual([S.config.pinnedBase, S.config.redEnvironment, S.config.succession], [{ remote: 'origin' }, { setup: [{ cmd: process.execPath, args: ['-e', ''] }] }, { version: 1 }]);
  assert.deepEqual(defaultsEvent(S)[0].applied, ['succession'], 'only what was missing is supplied');
  const full = driftWave(t);
  assert.deepEqual(defaultsEvent(full.S()).map((e) => e.skipped?.code), ['declared'], 'a DAG declaring succession is used exactly as approved');
});

test('ASTF-135 by default, policy 2 on a Factory workspace: the caller checkout keeps main checked out BEHIND the pin, dirty; init pins, reassess passes, the review range is the task alone, drift recovers; the caller checkout is byte-identical', { skip: SKIP, timeout: 600000 }, async (t) => {
  const SP = await import('./security-plan.mjs');
  const cat = SP.loadCatalog();
  const bools = Object.entries(cat.catalog.fact_vocabulary).filter(([, d]) => d.type === 'bool').map(([k]) => k);
  const sel = SP.selectControls(cat, { security_policy: 2, surfaces: [], facts: Object.fromEntries(bools.map((k) => [k, false])), evidence: Object.fromEntries(bools.map((k) => [k, 'src/a.txt:1'])) });
  assert.equal(sel.ok, true);
  const w = driftWave(t, { workspace: true, narrativeExtra: SP.renderSection3a(sel) + '\n\n',
    config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined, securityPolicy: 2, catalogDigest: cat.digest, controlCoverage: [] } });
  // before init: origin moves on and the ticket branch is on the new tip; the user's own checkout keeps main where it was, with work in it
  w.land({ 'docs/early.md': 'merged before init\n' });
  assert.equal(w.wtGit('fetch', '-q', 'origin').status, 0); assert.equal(w.wtGit('merge', '-q', '--ff-only', 'origin/main').status, 0);
  writeFileSync(join(w.fx.repo, 'docs', 'in.txt'), 'the user edits main\n'); writeFileSync(join(w.fx.repo, 'notes.txt'), 'untracked user notes\n');
  const caller = () => [w.o.sha('HEAD'), w.o.git('status', '--porcelain'), readFileSync(join(w.fx.repo, 'docs', 'in.txt'), 'utf8'), readFileSync(join(w.fx.repo, 'notes.txt'), 'utf8')];
  const before = caller();
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive') || Boolean(J.blocked['T-1']));
  const S0 = w.S();
  assert.deepEqual([S0.config.securityPolicy, S0.config.succession, S0.base.merge_base], [2, { version: 1 }, w.wtSha('origin/main')], JSON.stringify(defaultsEvent(S0)));
  assert.notEqual(w.o.sha('main'), S0.base.merge_base, 'the local main lags behind the pin');
  const tip = w.land({ 'docs/unrelated.md': 'x\n' });
  await w.run((J) => synced(J) || Boolean(J.blocked['T-1']));
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.equal(w.S().base.merge_base, tip);
  // gate reassess measures from the pin (policy 2): no upstream file is the task's, nothing latched
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'gate.reassess' && x.state === 'recorded') || Boolean(J.blocked['T-1']));
  assert.equal(w.S().security?.reapproval, undefined, 'never latched');
  assert.ok(w.S().events.some((e) => e.type === 'GATE' && e.gate === 'reassess' && e.ok === true), JSON.stringify(w.S().events.filter((e) => e.type === 'GATE')));
  // the review range is the verified pin: only the task's change; a range from the lagging local main would carry the base's commits
  const lines = (r) => r.stdout.trim().split('\n').filter(Boolean);
  const range = (from) => [...lines(w.wtGit('diff', '--name-only', from)), ...lines(w.wtGit('ls-files', '-o', '--exclude-standard'))]
    .filter((p) => !['.specs/plans/T-1.md', 'session-log.md'].includes(p)).sort(); // the candidate's paths (its two exclusions aside)
  assert.deepEqual(range(w.S().base.merge_base), ['src/a.txt'], 'the task alone');
  assert.ok(range('main').includes('docs/unrelated.md'), 'the lagging local ref would not be');
  assert.deepEqual(caller(), before, 'the caller checkout: HEAD, status, tracked and untracked user files byte-identical');
});

test('ASTF-135 by default on a Factory workspace: the caller checkout has main checked out, dirty and behind: the drift recovers without writing to it', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { workspace: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive'));
  writeFileSync(join(w.fx.repo, 'docs', 'in.txt'), 'the user edits main\n');
  const callerHead = w.o.sha('HEAD'), callerStatus = w.o.git('status', '--porcelain');
  const tip = w.land({ 'docs/unrelated.md': 'x\n' });
  await w.run((J) => synced(J) || Boolean(J.blocked['T-1']));
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual([w.S().base.merge_base, w.wtSha('HEAD'), w.read('src/a.txt')], [tip, tip, 'a1\n'], 'the ticket moved onto the new base, its work kept');
  assert.deepEqual([w.o.sha('HEAD'), w.o.git('status', '--porcelain'), readFileSync(join(w.fx.repo, 'docs', 'in.txt'), 'utf8')], [callerHead, callerStatus, 'the user edits main\n'], 'the caller checkout is byte-identical');
  // ...and the run then reviews and reaches SHIP_READY on the new base with the local main still behind
  passingReview(w, 'original', 'rx-1', { cand: w.candidate() });
  await w.run(() => Boolean(w.S().ship_ready), 40);
  assert.equal(w.S().local_proof.base_commit, tip);
  assert.equal(w.o.sha('HEAD'), callerHead);
});

// ------------------------------------------------------------------------------------------- ASTF-135 review batch (D1, C1, C3, C4, D2)

/** A policy-2 Factory-workspace wave (preflight needs a security policy): `config` over the defaulted shape. */
async function p2Wave(t, { config = {}, ...more } = {}) {
  const SP = await import('./security-plan.mjs');
  const cat = SP.loadCatalog();
  const bools = Object.entries(cat.catalog.fact_vocabulary).filter(([, d]) => d.type === 'bool').map(([k]) => k);
  const sel = SP.selectControls(cat, { security_policy: 2, surfaces: [], facts: Object.fromEntries(bools.map((k) => [k, false])), evidence: Object.fromEntries(bools.map((k) => [k, 'src/a.txt:1'])) });
  assert.equal(sel.ok, true);
  return driftWave(t, { workspace: true, narrativeExtra: SP.renderSection3a(sel) + '\n\n', ...more,
    config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined, securityPolicy: 2, catalogDigest: cat.digest, controlCoverage: [], ...config } });
}
const preflightOf = async (w) => (await import('./run-engine.mjs')).preflight({ repoRoot: w.wt, ticket: 'T-1', dagFile: join(w.wt, '.specs/plans/T-1.dag.json') });
const initOp = (J) => Object.values(J.ops).filter((x) => x.op === 'init').at(-1);
const ENGINE = join(dirname(fileURLToPath(import.meta.url)), 'run-engine.mjs');
/** The engine's own init in the ticket work tree (a run started by hand, outside a wave). */
const cliInit = (w) => spawnSync(process.execPath, [ENGINE, 'init', '--repo', w.wt, '--ticket', 'T-1', '--run-id', 'run-1', '--dag', join(w.wt, '.specs/plans/T-1.dag.json')], { encoding: 'utf8', env: w.fx.env });

test('ASTF-135 D1: a pin init would only SUPPLY never stops an approved run: a push URL of another repository, a detached HEAD, a base naming a remote-tracking ref or no branch: initialized without recovery, the skip recorded; preflight never claims recovery', { skip: SKIP, timeout: 900000 }, async (t) => {
  const cases = [ // [what, config, setup, the skip code, supervised]
    ['a push URL of another repository', {}, (w) => assert.equal(w.wtGit('config', 'remote.origin.pushurl', 'https://github.com/someone/else.git').status, 0), 'remote_unresolved', true],
    // a wave never steps a detached work tree (worktree_wrong_branch): this is a run initialized by hand
    ['a detached HEAD', {}, (w) => assert.equal(w.wtGit('checkout', '-q', '--detach').status, 0), 'head_detached', false],
    ['a remote-tracking base', { base: 'origin/main' }, () => {}, 'base_not_a_branch', true],
    ['a base that is no branch name', { base: 'HEAD~1' }, () => {}, 'base_not_a_branch', true],
    // only the remote can say it has no such branch: preflight reads nothing remote; init's pin reads it (a REACHABLE remote, exit 2)
    ['a base branch the reachable remote does not have', { base: 'release/next' }, () => {}, 'base_ref_missing', true, false],
  ];
  for (const [what, config, setup, code, supervised, local = true] of cases) {
    const w = await p2Wave(t, { config });
    setup(w);
    const pf = await preflightOf(w);
    if (local) assert.deepEqual([pf.base_drift_recovery.available, pf.base_drift_recovery.skipped?.code], [false, code], `${what}: preflight never claims recovery init cannot supply: ${JSON.stringify(pf.base_drift_recovery)}`);
    if (supervised) {
      await w.run((J) => initOp(J)?.state === 'recorded' || Boolean(J.blocked['T-1']), 6);
      assert.equal(w.J().blocked['T-1'], undefined, `${what}: never Blocked: ${JSON.stringify(w.J().blocked)}`);
      assert.equal(initOp(w.J()).result.outcome, 'ran', `${what}: initialized: ${JSON.stringify(initOp(w.J()).result)}`);
    } else {
      const r = cliInit(w);
      assert.equal(r.status, 0, `${what}: initialized: ${r.stdout}${r.stderr}`);
    }
    const S = w.S();
    assert.deepEqual([S.config.pinnedBase, S.config.succession, S.base], [undefined, undefined, undefined], `${what}: nothing supplied`);
    const skipped = defaultsEvent(S)[0]?.skipped;
    assert.ok(skipped?.code === code && skipped.reason, `${what}: the skip is recorded with its reason: ${JSON.stringify(defaultsEvent(S))}`);
  }
});

test('ASTF-135 C1: main advanced after the workspace was created and its tip was never fetched: the supervisor fetches it before init, the engine verifies the pin as always, and the run follows the base', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { workspace: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  const tip = w.land({ 'docs/after-workspace.md': 'landed after the workspace was made\n' });
  assert.notEqual(w.wtGit('cat-file', '-e', `${tip}^{commit}`).status, 0, 'precondition: the new tip is not in the repository');
  await w.run((J) => initOp(J)?.result?.outcome === 'ran' || Boolean(J.blocked['T-1']), 4);
  const S = w.S();
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual([S.config.succession, S.base.sha], [{ version: 1 }, tip], 'pinned to the remote tip the engine verified, recovery supplied');
  await w.run((J) => synced(J) || Boolean(J.blocked['T-1']));
  assert.deepEqual([w.S().base.merge_base, w.wtSha('HEAD')], [tip, tip], 'the run follows the base before its first build');
});

test('ASTF-135 F1: every base fetch is objects only (a configured refspec onto a local branch never moves it, pre-init and in a base move); a DAG the approved plan does not bind is never acted on', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { workspace: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  const old = w.o.sha('main');
  w.o.git('branch', 'mirror', old); // a local branch nobody has checked out, which a configured fetch refspec maps origin's main onto
  w.o.git('config', '--add', 'remote.origin.fetch', '+refs/heads/main:refs/heads/mirror');
  const tracking = w.o.sha('refs/remotes/origin/main');
  const tip = w.land({ 'docs/after-workspace.md': 'landed after the workspace was made\n' });
  await w.run((J) => initOp(J)?.result?.outcome === 'ran' || Boolean(J.blocked['T-1']), 4);
  assert.equal(w.S().base.sha, tip, 'the tip was fetched and pinned');
  assert.deepEqual([w.o.sha('mirror'), w.o.sha('refs/remotes/origin/main')], [old, tracking], 'the pre-init fetch moved no ref');
  await w.run((J) => synced(J) || Boolean(J.blocked['T-1']));
  const tip2 = w.land({ 'docs/later.md': 'a second change\n' });
  await w.run((J) => synced(J, 2) || Boolean(J.blocked['T-1']));
  assert.deepEqual([w.S().base.merge_base, w.o.sha('mirror'), w.o.sha('refs/remotes/origin/main')], [tip2, old, tracking], 'the base move fetched objects only');
  // a DAG edited after approval, its new digest on an unrelated RUN-STATE line (not the narrative, no DAG_BOUND): init's own binding
  // check finds it unbound, so nothing is fetched for it; the same DAG authorized by one DAG_BOUND event of the run is acted on
  const editDag = (x, event) => {
    const dagPath = join(x.wt, '.specs/plans/T-1.dag.json'), planPath = join(x.wt, '.specs/plans/T-1.md');
    writeFileSync(dagPath, readFileSync(dagPath, 'utf8') + '\n');
    const digest = `sha256:${createHash('sha256').update(readFileSync(dagPath)).digest('hex')}`, plan = readFileSync(planPath, 'utf8');
    const line = JSON.stringify(event === 'DAG_BOUND' ? { run_id: 'run-1', event: 'DAG_BOUND', dag_digest: digest } : { run_id: 'run-1', event: 'NOTE', text: `see ${digest}` });
    writeFileSync(planPath, plan.replace(END, `${line}\n${END}`));
    assert.equal(x.wtGit('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-am', 'the DAG changed after approval').status, 0); // a clean work tree
  };
  const u = driftWave(t, { workspace: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  editDag(u, 'NOTE');
  const utip = u.land({ 'docs/x.md': 'x\n' });
  await u.run((J) => initOp(J)?.state === 'recorded', 4);
  assert.notEqual(initOp(u.J()).result.outcome, 'ran', 'never initialized');
  assert.notEqual(u.wtGit('cat-file', '-e', `${utip}^{commit}`).status, 0, 'nothing was fetched for an unbound DAG');
  const b = driftWave(t, { workspace: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  editDag(b, 'DAG_BOUND');
  const btip = b.land({ 'docs/x.md': 'x\n' });
  await b.run((J) => initOp(J)?.result?.outcome === 'ran' || Boolean(J.blocked['T-1']), 4);
  assert.deepEqual([b.S().binding, b.S().base.sha], ['dag_bound', btip], 'a DAG_BOUND DAG: its base tip fetched before init, and pinned');
});

test('ASTF-135 F2: an EARLIER approval is admitted exactly as before (the DAG as written, its own base: every refusal kept, none added), the supplied pin applied only after; a later approval is admitted on the pinned base; a local base with local-only commits is never pinned', { skip: SKIP, timeout: 900000 }, async (t) => {
  const DECL = { '.ship-ticket/test-triggers.json': JSON.stringify({ version: 1, tags: { money: ['regression'] } }) + '\n' };
  const onTip = (w, files = DECL) => { w.land(files, 'the test-triggers declaration changes on main'); assert.equal(w.wtGit('fetch', '-q', 'origin').status, 0); assert.equal(w.wtGit('merge', '-q', '--ff-only', 'origin/main').status, 0); };
  // approved before the cutoff: the local main lags (no declaration there), the ticket branch holds the upstream commit adding one
  const early = driftWave(t, { workspace: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  onTip(early);
  await early.run((J) => initOp(J)?.state === 'recorded' || Boolean(J.blocked['T-1']), 4);
  assert.equal(initOp(early.J()).result.outcome, 'ran', JSON.stringify(initOp(early.J()).result));
  const S = early.S();
  // admitted as before (no declaration at its base); the pin would put it under a requirement it was never admitted with: unpinned
  assert.deepEqual([S.base, S.config.succession, S.test_kinds, defaultsEvent(S)[0].skipped?.code], [undefined, undefined, undefined, 'declaration_differs_at_pin'], 'admitted as before, the pin skipped');
  // the declaration the same at both (absent; another change on the ticket's newer base): admitted as before, then pinned
  const same = driftWave(t, { workspace: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  onTip(same, { 'docs/other.md': 'unrelated\n' });
  await same.run((J) => initOp(J)?.state === 'recorded' || Boolean(J.blocked['T-1']), 4);
  assert.equal(initOp(same.J()).result.outcome, 'ran', JSON.stringify(initOp(same.J()).result));
  assert.deepEqual([same.S().base.merge_base, defaultsEvent(same.S())[0].applied], [same.wtSha('HEAD'), ['pinnedBase', 'succession']], 'the pin applied after admission');
  // ...and the reverse: the local main still carries a declaration the newer base removed: the refusal it always had stands
  const kept = driftWave(t, { workspace: true, base: DECL, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  onTip(kept, { '.ship-ticket/test-triggers.json': null });
  await kept.run((J) => initOp(J)?.state === 'recorded', 4);
  assert.equal(initOp(kept.J()).result.cause, 'test_kinds_policy_required', 'the original refusal is kept, never lifted by the pin');
  // approved after the cutoff: the mandatory check reads the pinned (effective) base and refuses
  const late = await p2Wave(t, { startAt: '2026-12-10T00:00:00Z' });
  onTip(late);
  await late.run((J) => initOp(J)?.state === 'recorded', 4);
  assert.equal(initOp(late.J()).result.cause, 'test_kinds_policy_required', JSON.stringify(initOp(late.J()).result));
  // a local base carrying a local-only commit: a pin would stop the run at its first reassess (base_moved_local): never supplied
  const div = driftWave(t, { workspace: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  // (the ticket branch was cut from it: merge-base(HEAD, local main) is the local-only commit, never the remote base)
  writeFileSync(join(div.wt, 'docs', 'local.md'), 'only here\n');
  assert.equal(div.wtGit('add', 'docs/local.md').status, 0);
  assert.equal(div.wtGit('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'local only').status, 0);
  div.o.git('update-ref', 'refs/heads/main', div.wtSha('HEAD'));
  await div.run((J) => initOp(J)?.state === 'recorded' || Boolean(J.blocked['T-1']), 4);
  assert.equal(initOp(div.J()).result.outcome, 'ran');
  assert.deepEqual([div.S().base, defaultsEvent(div.S())[0].skipped?.code], [undefined, 'base_local_diverged']);
});

test('ASTF-135 C4: a NOT-initialized dependent that init will pin follows its merged dependency on its own branch only: the caller checkout (main checked out, dirty, behind) is never written', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = driftWave(t, { workspace: true, dependency: true, config: { pinnedBase: undefined, succession: undefined, redEnvironment: undefined } });
  w.deps.publishIdentity = () => ({ ok: true, identity: 'acme/widget' }); // the dependency's remote names the repository it was published to
  await (await w.fx.runModule('supervisor.mjs')).tick(w.opts, w.deps); // binds the wave; T-1 waits for T-0
  assert.equal(Object.values(w.J().ops).some((x) => x.ticket === 'T-1'), false, 'the dependent waits, not initialized');
  writeFileSync(join(w.fx.repo, 'docs', 'in.txt'), 'the user edits main\n');
  const caller = () => [w.o.sha('HEAD'), w.o.sha('refs/heads/main'), w.o.git('status', '--porcelain'), readFileSync(join(w.fx.repo, 'docs', 'in.txt'), 'utf8')];
  const before = caller();
  const tip = w.land({ 'docs/from-T-0.md': 'the merged dependency\n' }, 'T-0 merged');
  const file = join(w.opts.stateDir, 'W-D', 'journal.json'), doc = JSON.parse(readFileSync(file, 'utf8'));
  doc.ship_ready['T-0'] = { at_seq: 1, merge: 'merged', shipped: true, merge_commit_sha: tip, observed: 'owner_merge', publication: { pushed: { remote: 'origin' }, pr: { repo: 'acme/widget', base: 'main' } } };
  writeFileSync(file, JSON.stringify(doc));
  await w.run((J) => Object.values(J.ops).some((x) => x.ticket === 'T-1' && x.op === 'drive') || Boolean(J.blocked['T-1']) || Boolean(J.base_sync?.['T-1']), 6);
  assert.deepEqual([w.J().blocked['T-1'], w.J().base_sync?.['T-1']], [undefined, undefined], 'neither Blocked nor named base_sync_failed');
  assert.deepEqual([w.wtSha('HEAD'), w.S().base.merge_base, w.S().config.succession], [tip, tip, { version: 1 }], 'the dependent branch holds the merged dependency and is pinned on it');
  assert.deepEqual(caller(), before, 'the caller checkout: HEAD, local main, status and the user file are untouched');
});

test('ASTF-135 C3: a planning challenge answered on the old base is never recorded for the successor candidate: the move comes first, then a fresh challenge of what is now there', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = driftWave(t);
  await w.run(() => w.S().nodes.a.state === 'done', 12);
  // the risk rose after START (as reclassify records it): a post-START planning challenge is owed (ASTF-140)
  const at = w.wtSha('HEAD').slice(0, 12);
  const line = `risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${at}; head=planned; declaration=none`;
  writeFileSync(w.fx.stateFile(), JSON.stringify({ ...w.S(), classification: { complexity: 'medium', severity: 'STANDARD', base: at, line, debate_attested: false } }));
  w.art('rca-rca', { v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: w.S().plan_digest, verdict: 'AGREE', findings: [] });
  const challenges = (J) => Object.values(J.ops).filter((x) => x.op === 'challenge');
  await w.run((J) => challenges(J).length === 1); // dispatched and answered on the pinned base, not yet collected
  assert.equal(w.S().challenges, undefined, 'precondition: the answer is not recorded yet');
  const old = challenges(w.J())[0];
  const tip = w.land({ 'docs/unrelated.md': 'merged by someone else\n' });
  await w.run(() => (w.S().challenges ?? []).length === 1 || Boolean(w.J().blocked['T-1']), 20);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.equal(w.S().base.merge_base, tip, 'the run followed the base');
  const recorded = w.S().challenges[0];
  assert.ok(!recorded.source.startsWith(`${old.op_id} `), `the answer given on the old base is never recorded: ${recorded.source}`);
  const used = challenges(w.J()).find((x) => recorded.source.startsWith(`${x.op_id} `));
  assert.ok(used && used.seq_at >= w.S().succession.generations.at(-1).at_seq, 'the recorded answer was asked after the move, of the candidate on the new base');
});

test('ASTF-215: three unreadable planning replies cannot strand a different eligible challenger', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = driftWave(t);
  w.manifest.review_routes.unshift(...['c1','c2','c3','c4'].map(model => ({ provider: 'codex', role: 'plan_challenger', model })));
  let now = Date.now(); w.deps.now = () => (now += 60_000);
  await w.run(() => w.S().nodes.a.state === 'done', 12);
  const at = w.wtSha('HEAD').slice(0, 12);
  const line = `risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${at}; head=planned; declaration=none`;
  writeFileSync(w.fx.stateFile(), JSON.stringify({ ...w.S(), classification: { complexity: 'medium', severity: 'STANDARD', base: at, line, debate_attested: false } }));
  const legs = () => Object.values(w.J().ops).filter(o => o.op === 'challenge');
  w.art('rca-rca', 'Not an answer');
  await w.run(() => legs().filter(o => o.state === 'recorded').length === 3, 20);
  assert.equal(w.S().challenges, undefined);
  w.art('rca-rca', { v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: w.S().plan_digest, verdict: 'AGREE', findings: [] });
  await w.run((J, out) => w.S().challenges?.length || out?.tickets?.['T-1']?.parked === 'planning_challenge_unreadable', 12);
  assert.deepEqual(legs().map(o => o.route.modelMap.strong), ['c1','c2','c3','c4']);
  assert.equal(w.S().challenges?.length, 1);
});

for (const [what, reply, told] of [['is prose', 'I agree with the plan.', /previous reply could not be read/], ['misses the contract', { verdict: 'AGREE' }, /previous reply did not answer the contract/]]) test(`ASTF-200 (BRD 17.4): a planning challenger whose reply ${what} is told why, asked three times, then the ticket parks (ASTF-215: never a Block) and the next operator run asks again`, { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = driftWave(t);
  let now = Date.now(); w.deps.now = () => (now += 60_000);
  await w.run(() => w.S().nodes.a.state === 'done', 12);
  const at = w.wtSha('HEAD').slice(0, 12);
  const line = `risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${at}; head=planned; declaration=none`;
  writeFileSync(w.fx.stateFile(), JSON.stringify({ ...w.S(), classification: { complexity: 'medium', severity: 'STANDARD', base: at, line, debate_attested: false } }));
  w.art('rca-rca', reply);
  await w.run((J, out) => Boolean(J.blocked['T-1']) || out?.tickets?.['T-1']?.parked === 'planning_challenge_unreadable', 30);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  const legs = () => Object.values(w.J().ops).filter((x) => x.op === 'challenge');
  assert.deepEqual(legs().map((o) => told.test(readFileSync(o.files.prompt, 'utf8'))), [false, true, true]);
  assert.equal(w.S().challenges, undefined);
  w.deps.newRun = true; // an operator `run`
  await w.run(() => true, 1);
  delete w.deps.newRun;
  assert.equal(legs().length, 4, 'asked once more on the next run');
});


test('ASTF-135 F3: a base that cannot be read on the collection tick never lets an answer given before a move be recorded: it waits, then the move and a fresh challenge follow', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = driftWave(t);
  await w.run(() => w.S().nodes.a.state === 'done', 12);
  const at = w.wtSha('HEAD').slice(0, 12);
  const line = `risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${at}; head=planned; declaration=none`;
  writeFileSync(w.fx.stateFile(), JSON.stringify({ ...w.S(), classification: { complexity: 'medium', severity: 'STANDARD', base: at, line, debate_attested: false } }));
  w.art('rca-rca', { v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: w.S().plan_digest, verdict: 'AGREE', findings: [] });
  const challenges = (J) => Object.values(J.ops).filter((x) => x.op === 'challenge');
  await w.run((J) => challenges(J).length === 1);
  const old = challenges(w.J())[0];
  const tip = w.land({ 'docs/unrelated.md': 'merged by someone else\n' });
  const url = w.wtGit('config', '--get', 'remote.origin.url').stdout.trim();
  assert.equal(w.wtGit('config', 'remote.origin.url', join(w.fx.root, 'offline.git')).status, 0); // the base cannot be read now
  for (let i = 0; i < 3; i++) await (await w.fx.runModule('supervisor.mjs')).tick(w.opts, w.deps);
  assert.equal(w.S().challenges, undefined, 'nothing recorded while the base cannot be read');
  assert.equal(w.wtGit('config', 'remote.origin.url', url).status, 0);
  await w.run(() => (w.S().challenges ?? []).length === 1 || Boolean(w.J().blocked['T-1']), 20);
  assert.equal(w.S().base.merge_base, tip);
  assert.ok(!w.S().challenges[0].source.startsWith(`${old.op_id} `), w.S().challenges[0].source);
});

test('ASTF-135 F3 (run): a base unreadable at a challenge collection for longer than the stall limit is a retryable wait, never a run() stall', { skip: SKIP, timeout: 900000 }, async (t) => {
  const fast = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), runPaceMs: 500 };
  const w = driftWave(t);
  await w.run(() => w.S().nodes.a.state === 'done', 12);
  const at = w.wtSha('HEAD').slice(0, 12);
  const line = `risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${at}; head=planned; declaration=none`;
  writeFileSync(w.fx.stateFile(), JSON.stringify({ ...w.S(), classification: { complexity: 'medium', severity: 'STANDARD', base: at, line, debate_attested: false } }));
  w.art('rca-rca', { v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: w.S().plan_digest, verdict: 'AGREE', findings: [] });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'challenge'));
  const S2 = await w.fx.runModule('supervisor.mjs'), { baseTip } = await import('./base-recovery.mjs');
  let fails = 0;
  // at most three base reads a tick (review, challenge recovery, collection): the outage spans more ticks than the stall limit
  const flaky = (...a) => (fails++ < 3 * (S2.RUN_STALLED_TICKS + 3) ? { ok: false, code: 'base_tip_unreadable', reason: 'test: the remote is offline' } : baseTip(...a));
  passingReview(w, 'original', 'rx-1', { cand: w.candidate() });
  const r = await within(300000, S2.run(w.opts, { ...w.deps, ...fast, baseTip: flaky }), 'run() through an unreadable base at collection');
  assert.deepEqual([r.out.outcome, r.out.tickets['T-1']], ['settled', 'ship_ready'], JSON.stringify(r.out));
  assert.ok(fails > S2.RUN_STALLED_TICKS, `the outage outlasted the stall limit (${fails} failed reads)`);
  assert.equal(w.S().challenges.length, 1);
});

test('ASTF-135 C3 (ship-ready path): a challenge owed after an accepted one-reviewer review, answered before the base moved, is collected only after the move: asked again, never recorded for the old candidate', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = driftWave(t);
  await w.run(() => w.S().nodes.a.state === 'done', 12);
  const at = w.wtSha('HEAD').slice(0, 12);
  const line = `risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${at}; head=planned; declaration=none`;
  const classify = (complexity) => writeFileSync(w.fx.stateFile(), JSON.stringify({ ...w.S(), classification: { complexity, severity: 'STANDARD', base: at, line, debate_attested: false } }));
  classify('low');
  w.art('primary-original', primaryReview(w.candidate()));
  await w.run(() => w.S().review_chain.some((r) => r.kind === 'original'), 20);
  assert.equal(w.S().review_chain.at(-1).second_opinion_route, null, 'precondition: a light task, one reviewer');
  classify('medium'); // raised after the review: ship-ready owes the challenge first (raisedReviewStep)
  w.art('rca-rca', { v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: w.S().plan_digest, verdict: 'AGREE', findings: [] });
  const challenges = (J) => Object.values(J.ops).filter((x) => x.op === 'challenge');
  await w.run((J) => challenges(J).length === 1, 10);
  assert.equal(w.S().challenges, undefined, 'precondition: answered, not recorded yet');
  const old = challenges(w.J())[0];
  const tip = w.land({ 'docs/unrelated.md': 'merged by someone else\n' });
  await w.run(() => (w.S().challenges ?? []).length === 1 || Boolean(w.J().blocked['T-1']), 20);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.equal(w.S().base.merge_base, tip, 'the move came before the answer was recorded');
  assert.ok(!w.S().challenges[0].source.startsWith(`${old.op_id} `), `the answer given on the old base is never recorded: ${w.S().challenges[0].source}`);
});

test('ASTF-135 D2: ONE RED-environment rule for a declared and a defaulted succession: preflight and wave.mjs one refuse both; init (durable placement) starts a plan approved after the cutoff with the environment supplied, recorded as a deviation (ASTF-197), and runs an earlier one as approved', { skip: SKIP, timeout: 900000 }, async (t) => {
  const WAVE = join(dirname(fileURLToPath(import.meta.url)), 'wave.mjs');
  const one = (w) => spawnSync(process.execPath, [WAVE, 'one', '--ticket', 'T-1', '--run-id', 'run-1', '--repo', w.wt, '--branch', BRANCH, '--dag', '.specs/plans/T-1.dag.json', '--publication', 'none'], { encoding: 'utf8' });
  for (const declared of [false, true]) {
    const config = { testCommands: { proof: PASS_CMD, unit: RED_TAP }, ...(declared ? { pinnedBase: { remote: 'origin' }, succession: { version: 1 } } : {}) };
    const late = await p2Wave(t, { ...RED_RUN, startAt: '2026-12-10T00:00:00Z', config });
    await assert.rejects(() => preflightOf(late), (e) => e.code === 'red_environment_required', `declared ${declared}: preflight`);
    const o = one(late);
    assert.deepEqual([o.status, JSON.parse(o.stdout).problems?.[0]?.code], [2, 'red_environment_required'], `declared ${declared}: wave.mjs one: ${o.stdout}`);
    await late.run((J) => initOp(J)?.result?.outcome === 'ran' || Boolean(J.blocked['T-1']), 4);
    assert.deepEqual([late.S().config.succession, late.S().config.redEnvironment, late.S().deviations.map((d) => d.id)], [{ version: 1 }, { setup: [] }, ['init-red-environment']], `declared ${declared}: init after the cutoff`);
    assert.equal(Object.values(late.J().ops).filter((x) => x.op === 'init').length, 1);
    const early = await p2Wave(t, { ...RED_RUN, startAt: '2026-12-01T00:00:00Z', config });
    await early.run((J) => initOp(J)?.result?.outcome === 'ran' || Boolean(J.blocked['T-1']), 4);
    const S = early.S();
    assert.ok(S.durable, 'the durable placement');
    assert.deepEqual(defaultsEvent(S).map((e) => e.skipped?.code), [declared ? 'declared' : 'red_environment_undeclared'], `declared ${declared}: an approval before the cutoff runs as approved`);
    // declaring the environment satisfies every entry point
    const ok = await p2Wave(t, { ...RED_RUN, startAt: '2026-12-10T00:00:00Z', config: { ...config, redEnvironment: { setup: [] } } });
    assert.equal((await preflightOf(ok)).code, 'preflight_ok');
    assert.equal(one(ok).status, 0, one(ok).stdout);
  }
});
