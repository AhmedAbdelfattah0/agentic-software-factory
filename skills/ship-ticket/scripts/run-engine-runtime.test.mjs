/**
 * ASTF-131 (B08, V-10 subset; BRD 23.4-23.6, INV-26): a run keeps the Factory version it started on.
 *
 * ============================ CONTRACT ============================
 * Pin: `init` copies the skill it runs from into `<git-common-dir>/ai-skills/ship-ticket/runtime/<hex>/` (content-addressed,
 *   every file but *.test.mjs / *.test-helper.mjs) and records `runtime: { digest: 'sha256:<hex>' }` beside skill_commit.
 * Continue: every later command of that run, invoked through the INSTALLED run-engine.mjs, is executed by the pinned copy
 *   (in-process), so an explicit `update` to version B never changes what a run started on A executes; a new run starts on B.
 * Recover: a pinned copy that is missing or altered is rebuilt from an installed skill with the same digest, else the command
 *   is refused (`runtime_unavailable`, exit 1; a gate exit 2) without writing; `archive` stays open on the installed engine.
 * Legacy: a state without `runtime` runs on the installed engine and is never back-filled.
 * Traceability: engine usage rows carry the run's skill_commit and runtime_digest; run-log start/end rows carry the writer's
 *   skill_commit.
 * Install side (temp HOME, the real scripts/cli.mjs against a local bare remote): only an explicit update changes installed
 *   bytes; an interrupted promotion is rolled back by the next update; plans, state and evidence are never touched by either.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixture, POSIX } from './engine-test-fixture.mjs';
import { skillCommit } from './engine-policy.mjs';
import { runtimeRoot, pinnedDigest } from './engine-runtime.mjs';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const SKILL = join(SCRIPTS, '..');
const REPO_SCRIPTS = join(SKILL, '..', '..', 'scripts');
const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown (known limit N7)';
const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const notTest = (src) => !/\.test\.mjs$|\.test-helper\.mjs$/.test(src);
/** The edit that makes version B observable: B's `status` appends "B" to $B_MARK. */
const STATUS = 'export async function status(ctx) {';
const B_EDIT = `${STATUS}\n  if (process.env.B_MARK) (await import('node:fs')).appendFileSync(process.env.B_MARK, 'B\\n');`;

function cleanEnv(over) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^git_/i.test(k) && k !== 'NODE_TEST_CONTEXT') env[k] = v;
  return Object.assign(env, over);
}

/** A library clone at version A (this skill), pushed to a local bare remote, installed into a temporary HOME with `mode`. */
function library(t, mode) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ais-runtime-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lib = join(root, 'lib'), home = join(root, 'home'), remote = join(root, 'remote.git');
  const gitconfig = join(root, 'gitconfig');
  writeFileSync(gitconfig, '');
  const env = cleanEnv({ HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'),
    LOCALAPPDATA: join(root, 'localappdata'), APPDATA: join(root, 'appdata'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitconfig,
    AI_SKILLS_NO_AUTOUPDATE: '1' });
  const git = (cwd, args) => { const r = spawnSync('git', [...GIT_ID, ...args], { cwd, env, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  mkdirSync(join(lib, 'scripts'), { recursive: true });
  mkdirSync(home, { recursive: true });
  for (const f of ['cli.mjs', 'autoupdate.mjs']) cpSync(join(REPO_SCRIPTS, f), join(lib, 'scripts', f));
  for (const name of ['ship-ticket', 'vapt']) cpSync(join(SKILL, '..', name), join(lib, 'skills', name), { recursive: true, filter: notTest });
  git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
  git(lib, ['init', '-q', '-b', 'main']);
  git(lib, ['add', '-A']);
  git(lib, ['commit', '-q', '-m', 'A']);
  git(lib, ['remote', 'add', 'origin', remote]);
  git(lib, ['push', '-q', '-u', 'origin', 'main']);
  const cli = (args) => {
    const r = spawnSync(process.execPath, [join(lib, 'scripts', 'cli.mjs'), ...args], { env, encoding: 'utf8', timeout: 120000 });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const i = cli(['install', `--${mode}`, 'ship-ticket', 'vapt']);
  assert.equal(i.status, 0, i.out);
  const installed = join(home, '.claude', 'skills', 'ship-ticket');
  return {
    root, lib, home, installed, cli, git,
    engine: join(installed, 'scripts', 'run-engine.mjs'),
    headA: git(lib, ['rev-parse', 'HEAD']),
    /** Somebody publishes version B (the B_EDIT) to the remote; the clone does not move until an update. */
    publishB() {
      const other = join(root, 'other');
      git(root, ['clone', '-q', remote, other]);
      const f = join(other, 'skills', 'ship-ticket', 'scripts', 'run-engine.mjs');
      const text = readFileSync(f, 'utf8');
      assert.ok(text.includes(STATUS));
      writeFileSync(f, text.replace(STATUS, B_EDIT));
      git(other, ['commit', '-q', '-am', 'B']);
      git(other, ['push', '-q', 'origin', 'main']);
      return git(other, ['rev-parse', 'HEAD']);
    },
  };
}

/** `node <engine> <cmd> --repo --ticket T-1 --run-id run-1 ...` with $B_MARK pointing at `mark`. */
function engineCli(engine, fx, cmd, mark, flags = {}) {
  const args = [engine, ...cmd.split(' '), '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', ...Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v])];
  const r = spawnSync(process.execPath, args, { env: { ...fx.env, B_MARK: mark }, encoding: 'utf8', timeout: 60000 });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { status: r.status, out, stdout: r.stdout, stderr: r.stderr };
}

/** What a failed or successful promotion must never touch: the approved plan, the run's state and its event log. */
const evidence = (fx) => ({ plan: readFileSync(fx.planFile, 'utf8'), state: readFileSync(fx.stateFile(), 'utf8'),
  log: existsSync(fx.engineLog()) ? readFileSync(fx.engineLog(), 'utf8') : null });
const ranB = (mark) => existsSync(mark) && readFileSync(mark, 'utf8').includes('B');

for (const mode of ['copy', 'link']) {
  test(`[V-10] a run started on A keeps running A after an explicit update to B; a new run starts on B (${mode})`, (t) => {
    const L = library(t, mode);
    const fx = fixture(t, { commit: true });
    const mark = join(fx.root, 'b-ran');
    const init = engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile });
    assert.equal(init.status, 0, init.stdout + init.stderr);
    const S0 = fx.readState();
    assert.match(S0.runtime?.digest ?? '', /^sha256:[0-9a-f]{64}$/, 'init pins the runtime');
    assert.equal(S0.skill_commit, mode === 'link' ? L.headA : 'unknown', 'a link install runs from the clone (its HEAD); a copy is not a checkout');
    const pinnedDir = join(runtimeRoot(fx.repo), S0.runtime.digest.slice('sha256:'.length));
    assert.equal(pinnedDigest(pinnedDir), S0.runtime.digest.slice(7), 'the pinned copy holds exactly the recorded bytes');
    assert.equal(existsSync(join(pinnedDir, 'ship-ticket', 'SKILL.md')), true, 'the whole skill is pinned, references included');
    assert.deepEqual(readdirSync(join(pinnedDir, 'ship-ticket', 'scripts')).filter(f => !notTest(f)), [], 'no test file is pinned');
    assert.deepEqual(readdirSync(join(pinnedDir, 'vapt')).sort(), ['controls.json', 'controls.mjs'], 'the vapt catalog the engine loads is pinned, nothing else of vapt');

    // An unattended check changes nothing; an explicit update installs B.
    const headB = L.publishB();
    assert.equal(L.cli(['update', '--auto']).status, 0);
    assert.equal(readFileSync(L.engine, 'utf8').includes('B_MARK'), false, 'update --auto installs nothing');
    const u = L.cli(['update']);
    assert.equal(u.status, 0, u.out);
    assert.equal(readFileSync(L.engine, 'utf8').includes('B_MARK'), true, 'the explicit update installed B');
    assert.equal(L.git(L.lib, ['rev-parse', 'HEAD']), headB);

    // The old run, driven through the INSTALLED (now B) engine, executes A.
    const before = evidence(fx);
    const st = engineCli(L.engine, fx, 'status', mark);
    assert.equal(st.status, 0, st.stdout + st.stderr);
    assert.equal(ranB(mark), false, 'the A run was executed by B');
    assert.equal(engineCli(L.engine, fx, 'resume', mark).status, 0);
    assert.equal(ranB(mark), false);
    const S1 = fx.readState();
    assert.deepEqual([S1.runtime, S1.skill_commit, S1.policy_version], [S0.runtime, S0.skill_commit, S0.policy_version], 'never re-pinned');
    assert.equal(readFileSync(fx.planFile, 'utf8'), before.plan, 'the approved plan is untouched');

    // A new run starts on B.
    const fx2 = fixture(t, { commit: true });
    const mark2 = join(fx2.root, 'b-ran');
    assert.equal(engineCli(L.engine, fx2, 'init', mark2, { dag: fx2.dagFile }).status, 0);
    assert.notEqual(fx2.readState().runtime.digest, S0.runtime.digest, 'B has its own runtime');
    assert.equal(engineCli(L.engine, fx2, 'status', mark2).status, 0);
    assert.equal(ranB(mark2), true, 'a run started after the update runs B');
  });
}

test('[V-10] an interrupted promotion is rolled back by the next update; the old run then continues on A with its plan, state and evidence intact', (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0);
  const S0 = fx.readState();
  L.publishB();
  L.git(L.lib, ['pull', '-q', '--ff-only']); // the source moved to B ...
  // ... and the promotion of ship-ticket died between its two renames: the old copy (A) is the backup, the destination is gone.
  const tmp = join(dirname(L.installed), '.ai-skills-tmp');
  mkdirSync(tmp, { recursive: true });
  renameSync(L.installed, join(tmp, 'ship-ticket.old.1234-killed'));
  const before = evidence(fx);
  const broken = engineCli(L.engine, fx, 'status', mark);
  assert.notEqual(broken.status, 0, 'no installed engine to run while the promotion is half done');
  assert.deepEqual(evidence(fx), before, 'a failed command writes nothing');

  // Restart: the next explicit update restores the backup, then promotes B as a whole.
  const u = L.cli(['update']);
  assert.equal(u.status, 0, u.out);
  assert.match(u.out, /ship-ticket\s+restored from an interrupted update/);
  assert.equal(readFileSync(L.engine, 'utf8').includes('B_MARK'), true, 'B is installed after the restart');
  const st = engineCli(L.engine, fx, 'status', mark);
  assert.equal(st.status, 0, st.stdout + st.stderr);
  assert.equal(ranB(mark), false, 'the old run continues on A');
  assert.deepEqual(fx.readState().runtime, S0.runtime);
  assert.deepEqual(evidence(fx), before, 'plan, state and evidence survive the failed promotion and its rollback');
});

test('a run whose pinned copy is altered: rebuilt when the installed skill is that version, refused (nothing written) when it is not; archive stays open', (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0);
  const hex = fx.readState().runtime.digest.slice(7);
  const pinned = join(runtimeRoot(fx.repo), hex);
  const victim = join(pinned, 'ship-ticket', 'scripts', 'engine-dag.mjs');

  // Same version installed: the altered copy is rebuilt and the command runs.
  appendFileSync(victim, '\n// tampered\n');
  const rebuilt = engineCli(L.engine, fx, 'status', mark);
  assert.equal(rebuilt.status, 0, rebuilt.stdout + rebuilt.stderr);
  assert.match(rebuilt.stderr, /rebuilt from the identical installed skill/);
  assert.equal(pinnedDigest(pinned), hex);

  // B installed and the copy gone: refused, naming the commit, nothing written; a gate refuses with exit 2.
  L.publishB();
  assert.equal(L.cli(['update']).status, 0);
  rmSync(pinned, { recursive: true, force: true });
  const before = evidence(fx);
  const refused = engineCli(L.engine, fx, 'status', mark);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /runtime_unavailable: this run is pinned to skill_commit unknown/);
  const input = join(fx.root, 'gate.json');
  writeFileSync(input, '{}');
  const gate = engineCli(L.engine, fx, 'gate red', mark, { input });
  assert.equal(gate.status, 2, gate.stdout + gate.stderr);
  assert.deepEqual([gate.out?.gate, gate.out?.ok, gate.out?.code], ['red', false, 'runtime_unavailable']);
  assert.equal(ranB(mark), false, 'B never ran the A run');
  assert.deepEqual(evidence(fx), before, 'a refusal writes nothing');
  const arch = engineCli(L.engine, fx, 'archive', mark);
  assert.equal(arch.status, 0, arch.stdout + arch.stderr);
  assert.match(arch.stderr, /archiving with the installed engine/);
});

test('a run from before pinning (no runtime field) runs on the installed engine and is never back-filled', (t) => {
  const fx = fixture(t, { commit: true });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  fx.editState((s) => { delete s.runtime; });
  const r = fx.cli('resume');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(Object.hasOwn(fx.readState(), 'runtime'), false);
});

test('engine usage rows carry the run\'s skill_commit and runtime digest', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  const d = fx.cli('drive');
  assert.equal(d.status, 0, d.stdout + d.stderr);
  const S = fx.readState();
  assert.ok(S.usage.length > 0, 'the drive recorded usage');
  for (const row of S.usage) assert.deepEqual([row.skill_commit, row.runtime_digest], [S.skill_commit, S.runtime.digest]);
});

test('run-log start and end rows carry the writer\'s skill_commit', (t) => {
  const fx = fixture(t, { commit: true });
  const log = (op, extra = []) => spawnSync(process.execPath, [join(SCRIPTS, 'run-log.mjs'), op, '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1',
    '--kind', 'phase', '--name', 'BUILD', '--event-id', 'e-1', ...extra], { env: fx.env, encoding: 'utf8' });
  for (const op of ['start', 'end']) { const r = log(op); assert.equal(r.status, 0, r.stderr); }
  const rows = readFileSync(fx.runLog(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.name === 'BUILD');
  assert.equal(rows.length, 2);
  for (const r of rows) assert.equal(r.skill_commit, skillCommit(SCRIPTS));
});

test('the pinned copy is closed: with the installed skill and its library deleted, the pinned engine still drives the run (spawned workers, launcher and carrier included)', { skip: WIN_SKIP }, (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0);
  const pinnedEngine = join(runtimeRoot(fx.repo), fx.readState().runtime.digest.slice(7), 'ship-ticket', 'scripts', 'run-engine.mjs');
  rmSync(L.installed, { recursive: true, force: true });
  rmSync(L.lib, { recursive: true, force: true });
  const d = engineCli(pinnedEngine, fx, 'drive', mark);
  assert.equal(d.status, 0, d.stdout + d.stderr);
  assert.equal(d.out?.nodes?.a?.state, 'done', d.stdout);
  assert.equal(engineCli(pinnedEngine, fx, 'status', mark).status, 0);
});
