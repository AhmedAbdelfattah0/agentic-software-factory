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
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixture, POSIX } from './engine-test-fixture.mjs';
import { skillCommit } from './engine-policy.mjs';
import { runtimeRoot, pinnedDigest, pinRuntime, sourceDigest, runLocator, resolvePinned as resolvePinnedFn } from './engine-runtime.mjs';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const SKILL = join(SCRIPTS, '..');
const REPO_SCRIPTS = join(SKILL, '..', '..', 'scripts');
const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown (known limit N7)';
const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const notTest = (src) => !/\.test\.mjs$|\.test-helper\.mjs$/.test(src);
/**
 * The edits that make version B observable: B's `status` and `resume` (a mutating command) and B's candidate-id.mjs (a
 * sibling script the engine SPAWNS) each append a line naming themselves to $B_MARK.
 */
const STATUS = 'export async function status(ctx) {';
const RESUME = 'export async function resume(ctx) {';
const probe = (who) => `\n  if (process.env.B_MARK) (await import('node:fs')).appendFileSync(process.env.B_MARK, 'B-${who}\\n');`;
const B_SPAWNED = `\nif (process.env.B_MARK) (await import('node:fs')).appendFileSync(process.env.B_MARK, 'B-candidate-id\\n');\n`;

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
      assert.ok(text.includes(STATUS) && text.includes(RESUME));
      writeFileSync(f, text.replace(STATUS, STATUS + probe('status')).replace(RESUME, RESUME + probe('resume')));
      appendFileSync(join(other, 'skills', 'ship-ticket', 'scripts', 'candidate-id.mjs'), B_SPAWNED);
      const sup = join(other, 'skills', 'ship-ticket', 'scripts', 'supervisor.mjs');
      const TICKED = /( {2}if \(pinnedRun\) return pinnedRun;)(\r?\n)/; // a Windows checkout has CRLF
      const st = readFileSync(sup, 'utf8');
      assert.ok(TICKED.test(st));
      writeFileSync(sup, st.replace(TICKED, (_, line, eol) => line + eol + probe('tick').slice(1) + eol));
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

/** `gate ship-ready` with an empty input through `L`'s installed engine (refused or not, it computes the candidate). */
function gateShipReady(L, fx, mark) {
  const input = join(fx.root, `ship-ready-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(input, '{}');
  return engineCli(L.engine, fx, 'gate ship-ready', mark, { input });
}

/** What a failed or successful promotion must never touch: the approved plan, the run's state and its event log. */
const evidence = (fx) => ({ plan: readFileSync(fx.planFile, 'utf8'), state: readFileSync(fx.stateFile(), 'utf8'),
  log: existsSync(fx.engineLog()) ? readFileSync(fx.engineLog(), 'utf8') : null });
const ranB = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');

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

    // The old run, driven through the INSTALLED (now B) engine, executes A: a read, a mutating command, and (POSIX) a drive
    // whose worker dispatch and candidate computation spawn sibling scripts.
    const before = evidence(fx);
    const st = engineCli(L.engine, fx, 'status', mark);
    assert.equal(st.status, 0, st.stdout + st.stderr);
    assert.equal(engineCli(L.engine, fx, 'resume', mark).status, 0);
    if (POSIX) {
      const d = engineCli(L.engine, fx, 'drive', mark);
      assert.equal(d.status, 0, d.stdout + d.stderr);
      assert.equal(d.out?.nodes?.a?.state, 'done', d.stdout);
      assert.match(gateShipReady(L, fx, mark).stdout, /"candidate_id": "[0-9a-f]{64}"/, 'the gate computed the candidate (a spawned sibling)');
    }
    assert.equal(ranB(mark), '', 'no B code ran for the A run');
    const S1 = fx.readState();
    assert.deepEqual([S1.runtime, S1.skill_commit, S1.policy_version], [S0.runtime, S0.skill_commit, S0.policy_version], 'never re-pinned');
    assert.equal(readFileSync(fx.planFile, 'utf8'), before.plan, 'the approved plan is untouched');
    const info = engineCli(L.engine, fx, 'runtime', mark);
    assert.equal(info.status, 0, info.stdout + info.stderr);
    assert.deepEqual([info.out.pinned, info.out.runtime, info.out.scripts_dir], [true, S0.runtime, join(pinnedDir, 'ship-ticket', 'scripts')],
      'runtime names the pinned scripts directory the orchestrator runs this run\'s scripts from');

    // A new run starts on B: the same probes fire (positive control).
    const fx2 = fixture(t, { commit: true });
    const mark2 = join(fx2.root, 'b-ran');
    assert.equal(engineCli(L.engine, fx2, 'init', mark2, { dag: fx2.dagFile }).status, 0);
    assert.notEqual(fx2.readState().runtime.digest, S0.runtime.digest, 'B has its own runtime');
    assert.equal(fx2.readState().skill_commit, mode === 'link' ? headB : 'unknown', 'init ran from B\'s pinned copy and took its commit from the provenance');
    assert.equal(engineCli(L.engine, fx2, 'status', mark2).status, 0);
    assert.equal(engineCli(L.engine, fx2, 'resume', mark2).status, 0);
    if (POSIX) { assert.equal(engineCli(L.engine, fx2, 'drive', mark2).status, 0); gateShipReady(L, fx2, mark2); }
    assert.match(ranB(mark2), /B-status/);
    assert.match(ranB(mark2), /B-resume/);
    if (POSIX) assert.match(ranB(mark2), /B-candidate-id/, 'the spawned-sibling probe works, so its absence above is meaningful');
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
  assert.equal(ranB(mark), '', 'the old run continues on A');
  assert.deepEqual(fx.readState().runtime, S0.runtime);
  assert.deepEqual(evidence(fx), before, 'plan, state and evidence survive the failed promotion and its rollback');
});

test('a run whose pinned copy is altered is refused (never repaired in place); a missing one is rebuilt from an identical install, refused otherwise; archive stays open', (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0);
  const hex = fx.readState().runtime.digest.slice(7);
  const pinned = join(runtimeRoot(fx.repo), hex);
  const victim = join(pinned, 'ship-ticket', 'scripts', 'engine-dag.mjs');

  // Altered: refused, naming the directory; the copy is left exactly as found (a run may be executing from it).
  appendFileSync(victim, '\n// tampered\n');
  const tampered = readFileSync(victim, 'utf8');
  const altered = engineCli(L.engine, fx, 'status', mark);
  assert.equal(altered.status, 1, altered.stdout + altered.stderr);
  assert.match(altered.stderr, /runtime_unavailable: the pinned runtime at .* is never repaired in place/);
  assert.equal(readFileSync(victim, 'utf8'), tampered, 'not repaired in place');

  // Deleted by the owner: rebuilt from the identical installed skill, and the command runs.
  rmSync(pinned, { recursive: true, force: true });
  const rebuilt = engineCli(L.engine, fx, 'status', mark);
  assert.equal(rebuilt.status, 0, rebuilt.stdout + rebuilt.stderr);
  assert.match(rebuilt.stderr, /was missing; rebuilt from the identical installed skill/);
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
  assert.equal(ranB(mark), '', 'B never ran the A run');
  assert.deepEqual(evidence(fx), before, 'a refusal writes nothing');
  const arch = engineCli(L.engine, fx, 'archive', mark);
  assert.equal(arch.status, 0, arch.stdout + arch.stderr);
  assert.match(arch.stderr, /archiving with the installed engine/);
});

test('a run from before pinning (no runtime field) runs on the installed engine after an update, and is never back-filled', (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0);
  fx.editState((s) => { delete s.runtime; }); // as an engine before ASTF-131 wrote it
  L.publishB();
  assert.equal(L.cli(['update']).status, 0);
  const r = engineCli(L.engine, fx, 'resume', mark);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(ranB(mark), /B-resume/, 'the installed (B) engine ran it, as before pinning');
  assert.equal(Object.hasOwn(fx.readState(), 'runtime'), false);
});

test('the runtime guard: B imported in-process refuses an A run (runtime_mismatch, nothing written); the accepted view is computed by A', async (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0);
  L.publishB();
  assert.equal(L.cli(['update']).status, 0);
  const before = evidence(fx);
  const was = process.env.B_MARK;
  process.env.B_MARK = mark;
  t.after(() => { if (was === undefined) delete process.env.B_MARK; else process.env.B_MARK = was; });
  const B = await import(pathToFileURL(L.engine).href);
  await assert.rejects(B.resume({ repoRoot: fx.repo, ticket: 'T-1', runId: 'run-1', handleSignals: false }), /runtime_mismatch: this run is pinned to runtime sha256:/);
  assert.deepEqual(evidence(fx), before, 'refused at the state load: nothing read past it, nothing written');
  rmSync(mark, { force: true });
  const accepted = await import(pathToFileURL(join(L.installed, 'scripts', 'engine-accepted.mjs')).href);
  const view = await accepted.readRun({ repoRoot: fx.repo, ticket: 'T-1', runId: 'run-1' });
  assert.equal(JSON.stringify(view).includes('runtime_mismatch'), false, 'readRun went to the pinned copy, not to B\'s guarded status');
  assert.equal(ranB(mark), '', 'B\'s status never ran for the A run\'s accepted view');
  assert.deepEqual(evidence(fx), before);
});

test('a malformed runtime refuses every command but a plain archive, which copies the run out with the installed engine', async (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0);
  fx.editState((s) => { s.runtime = { digest: 'sha256:../../etc' }; });
  const st = engineCli(L.engine, fx, 'status', mark);
  assert.equal(st.status, 1);
  assert.match(st.stderr, /runtime_unavailable: the run records a malformed runtime/);
  const retire = engineCli(L.engine, fx, 'archive', mark, { retire: 'true' });
  assert.equal(retire.status, 1, 'retirement rewrites the run: it needs the run\'s own version, never the fallback');
  assert.match(retire.stderr, /runtime_unavailable/);
  const accepted = await import(pathToFileURL(join(L.installed, 'scripts', 'engine-accepted.mjs')).href);
  const view = await accepted.readRun({ repoRoot: fx.repo, ticket: 'T-1', runId: 'run-1' });
  assert.match(JSON.stringify(view), /runtime_unavailable/, 'the accepted view stops, as the CLI refuses');
  const arch = engineCli(L.engine, fx, 'archive', mark);
  assert.equal(arch.status, 0, arch.stdout + arch.stderr);
  assert.match(arch.stderr, /archiving with the installed engine/);
});

test('code loaded before an update keeps its own identity: it refuses a run pinned to the newer version', async (t) => {
  const L = library(t, 'copy');
  const A = await import(pathToFileURL(L.engine).href); // this process now runs A
  L.publishB();
  assert.equal(L.cli(['update']).status, 0);              // the files on disk are B
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0); // a B run
  assert.equal(fx.readState().runtime.digest, `sha256:${sourceDigest(L.installed)}`);
  await assert.rejects(A.status({ repoRoot: fx.repo, ticket: 'T-1', runId: 'run-1' }), /runtime_mismatch/, 'A never passes for B');
});

test('pinRuntime refuses to record a version other than the code that asks (an update between load and pin)', (t) => {
  const fx = fixture(t, { commit: true });
  assert.throws(() => pinRuntime(fx.repo, SKILL, 'unknown', '0'.repeat(64)), /runtime_source_changed/);
  const ok = pinRuntime(fx.repo, SKILL, 'unknown', sourceDigest(SKILL));
  const dir = join(runtimeRoot(fx.repo), ok.digest.slice(7));
  const prov = JSON.parse(readFileSync(join(dir, '.ship-ticket-runtime.json'), 'utf8'));
  assert.deepEqual([prov.digest, prov.skill_commit], [ok.digest, 'unknown'], 'provenance is published inside the copy, with it');
  assert.equal(pinnedDigest(dir), ok.digest.slice(7), 'and is not part of the digest');
});

test('an altered pinned copy run directly by its own path is refused, never executed', (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0);
  const pinned = join(runtimeRoot(fx.repo), fx.readState().runtime.digest.slice(7), 'ship-ticket');
  const before = evidence(fx);
  const file = join(pinned, 'scripts', 'run-engine.mjs');
  writeFileSync(file, readFileSync(file, 'utf8').replace(RESUME, RESUME + probe('tampered')));
  const r = engineCli(join(pinned, 'scripts', 'run-engine.mjs'), fx, 'resume', mark);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /runtime_unavailable|runtime_mismatch/);
  assert.equal(ranB(mark), '', 'the altered code did not run the command');
  assert.deepEqual(evidence(fx), before);
});

test('the shared CLI entry rule: a run-scoped script run from the installed (B) skill for an A run is executed by A\'s copy', (t) => {
  const L = library(t, 'link');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0);
  const headB = L.publishB();
  assert.equal(L.cli(['update']).status, 0);
  const log = (op) => spawnSync(process.execPath, [join(L.installed, 'scripts', 'run-log.mjs'), op, '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1',
    '--kind', 'phase', '--name', 'BUILD', '--event-id', 'e-1'], { env: fx.env, encoding: 'utf8' });
  for (const op of ['start', 'end']) { const r = log(op); assert.equal(r.status, 0, r.stderr); }
  const rows = readFileSync(fx.runLog(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.name === 'BUILD');
  assert.deepEqual(rows.map((r) => r.skill_commit), [L.headA, L.headA], `written by A's run-log (B is ${headB})`);
});

test('the supervisor runs a wave on the version its runs are pinned to: B hands an A wave to A, ticks a B wave itself, refuses a mixed wave', async (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0); // an A run
  L.publishB();
  assert.equal(L.cli(['update']).status, 0);
  const fx2 = fixture(t, { commit: true });
  assert.equal(engineCli(L.engine, fx2, 'init', join(fx2.root, 'b-ran'), { dag: fx2.dagFile }).status, 0); // a B run
  const wave = (name, fxs) => {
    const file = join(fx.root, `${name}.wave.json`);
    writeFileSync(file, JSON.stringify({ schema: 'ship-ticket-wave-v1', wave_id: name, endpoint: 'SHIP_READY', heavy_slots: 1,
      review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
      tickets: fxs.map((f) => ({ key: 'T-1', worktree: f.repo, run_id: 'run-1', deps: [] })) }));
    return file;
  };
  const tick = (file) => spawnSync(process.execPath, [join(L.installed, 'scripts', 'supervisor.mjs'), 'tick', '--wave', file, '--state-dir', join(fx.root, 'sup')],
    { env: { ...fx.env, B_MARK: mark }, encoding: 'utf8', timeout: 120000 });
  const a = tick(wave('W-A', [fx]));
  assert.equal(JSON.parse(a.stdout).schema, 'ship-ticket-supervisor-v1', a.stdout + a.stderr);
  assert.equal(ranB(mark), '', 'the A wave was ticked by A\'s supervisor, never by B');
  const b = tick(wave('W-B', [fx2]));
  assert.equal(JSON.parse(b.stdout).schema, 'ship-ticket-supervisor-v1', b.stdout + b.stderr);
  assert.match(ranB(mark), /B-tick/, 'positive control: B ticks its own wave, so the probe works');
  const mixed = tick(wave('W-M', [fx, fx2]));
  assert.equal(mixed.status, 2, mixed.stdout + mixed.stderr);
  assert.equal(JSON.parse(mixed.stdout).code, 'wave_runtime_mixed');
  assert.equal(existsSync(join(fx.root, 'sup', 'W-M')), false, 'refused before any journal was written');
});

test('every run-scoped operation of the installed (B) skill refuses an A run, acting on nothing: carrier dispatch, merge, publication, wave status', async (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  const mark = join(fx.root, 'b-ran');
  assert.equal(engineCli(L.engine, fx, 'init', mark, { dag: fx.dagFile }).status, 0);
  L.publishB();
  assert.equal(L.cli(['update']).status, 0);
  const B = (file) => import(pathToFileURL(join(L.installed, 'scripts', file)).href);
  const before = evidence(fx);
  // carrier: a BUILD dispatch (no REPAIR involved) is refused before any worker starts
  const { dispatch } = await B('carrier.mjs');
  await assert.rejects(dispatch({ provider: 'claude', phase: 'BUILD', nodeId: 'a', workdir: fx.repo, repoRoot: fx.repo, ownership: { writes: ['src/a.txt'] },
    promptFile: fx.prompt('a'), approval: {} }, { verifyApproval: () => ({ ticket: 'T-1', run_id: 'run-1' }), verifySubscription: () => true, env: fx.env }),
  /runtime_mismatch: .*nothing was dispatched/);
  assert.deepEqual(fx.runs(), [], 'no worker ran');
  // merge: held at the engine state, nothing merged
  const { runMerge, INPUT_SCHEMA } = await B('merge-ops.mjs');
  const stateBytes = readFileSync(fx.stateFile());
  const merged = await runMerge({ schema: INPUT_SCHEMA, mode: 'automatic', repo: 'o/r', head_sha: 'a'.repeat(40), ticket: { key: 'T-1', worktree: fx.repo, run_id: 'run-1', deps: [] },
    state_file: fx.stateFile(), state_sha256: createHash('sha256').update(stateBytes).digest('hex'), candidate_id: null, merged: [], earlier_migrations: [] },
    join(fx.root, 'merge-input.json'), { gh: () => { throw new Error('gh must not run'); }, git: () => { throw new Error('git must not run'); } });
  assert.equal(merged.acted, false);
  assert.match(JSON.stringify(merged.failures), /runtime_mismatch/);
  // publication: not applied, nothing pushed
  const { child } = await B('publish-ops.mjs');
  const pub = child('run', { op: 'push', ticket: 'T-1', worktree: fx.repo, branch: 'feature/x', oid: 'b'.repeat(40) });
  assert.deepEqual([pub.outcome, pub.code], ['not_applied', 'runtime_mismatch']);
  const ticketless = child('run', { op: 'push', worktree: fx.repo, branch: 'feature/x', oid: 'b'.repeat(40) });
  assert.deepEqual([ticketless.outcome, ticketless.code], ['not_applied', 'bad_spec'], 'a spec that names no run is never published');
  // wave status of a wave of this run: reported by A (the B probe never fires)
  const file = join(fx.root, 'W.wave.json');
  writeFileSync(file, JSON.stringify({ schema: 'ship-ticket-wave-v1', wave_id: 'W', tickets: [{ key: 'T-1', worktree: fx.repo, run_id: 'run-1', plan: '.specs/plans/T-1.md', deps: [] }] }));
  spawnSync(process.execPath, [join(L.installed, 'scripts', 'wave.mjs'), 'status', '--wave', file], { env: { ...fx.env, B_MARK: mark }, encoding: 'utf8' });
  assert.equal(ranB(mark), '', 'no B code ran for the A run');
  assert.deepEqual(evidence(fx), before, 'nothing written');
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

/**
 * ASTF-131: the enumeration behind the guarantee. Every runtime module that resolves a run's engine state itself (rather than
 * through engine-runtime.mjs readRunState / checkRuntime, or the engine's own guarded load) is listed here with WHY it cannot
 * act on a pinned run with other code. A module that starts resolving engine state fails this test until it is guarded and
 * listed; a listed module that stops resolving it fails too, so the list stays the truth.
 */
const STATE_RESOLVERS = Object.freeze({
  'lib/run-placement.mjs': 'defines the resolver',
  'engine-runtime.mjs': 'the pin resolver and readRunState, the guarded read itself',
  'run-engine.mjs': 'the engine: every state load is checkRuntime-guarded (E.load); a plain archive copies bytes; --retire is guarded',
  'engine-accepted.mjs': 'readRun picks the pinned copy first; its reads follow the guarded engine status',
  'engine-host-claim.mjs': 'the engine CLI entry check, executed by the pinned engine',
  'engine-supervised.mjs': 'the engine CLI entry check, executed by the pinned engine; it locates the run directory and reads only the supervision marker, never the state',
  'carrier.mjs': 'dispatch and REPAIR authorization are guarded (readRunState / checkRuntime)',
  'engine-list.mjs': 'read-only listing of runs of any version (ASTF-168): it reads recorded bytes and acts on no run',
  'check-pr-scope.mjs': 'tests only whether engine state exists (manual-mode evidence); it never reads it',
  'eval.mjs': 'read-only measurement report across runs of any version; it acts on no run',
  'supervisor.mjs': 'waveRuntime picks the version before the wave is read; stepTicket is readRunState-guarded',
  'wave.mjs': 'readTicket: engine status through the pinned engine CLI, ship-ready evidence through the pinned ship-ready-check CLI',
  'engine-test-fixture.mjs': 'test fixture',
});
/** Runtime modules allowed to call the engine's init in-process (a library init is unpinned): none. */
const INPROCESS_INIT = Object.freeze({});

test('every module that resolves engine state itself is listed with its guarantee; no runtime module inits a run in-process', () => {
  const files = [];
  const walk = (dir) => { for (const n of readdirSync(dir, { withFileTypes: true })) { const f = join(dir, n.name);
    if (n.isDirectory()) { if (!['fixtures', 'vendor', 'node_modules'].includes(n.name)) walk(f); }
    else if (/\.mjs$/.test(n.name) && !/\.test\.mjs$|\.test-helper\.mjs$/.test(n.name)) files.push(f); } };
  walk(SCRIPTS);
  const rel = (f) => f.slice(SCRIPTS.length + 1).split(/[\\/]/).join('/');
  const resolving = files.filter((f) => /\b(enginePaths|durablePaths|legacyPaths|legacyStatesAnywhere)\(/.test(readFileSync(f, 'utf8'))).map(rel).sort();
  assert.deepEqual(resolving, Object.keys(STATE_RESOLVERS).sort());
  const initing = files.filter((f) => /import \{[^}]*\binit\b[^}]*\} from '\.\/run-engine\.mjs'|\binit\(\{ *repoRoot/.test(readFileSync(f, 'utf8'))).map(rel)
    .filter((r) => r !== 'run-engine.mjs').sort();
  assert.deepEqual(initing, Object.keys(INPROCESS_INIT).sort());
});

/**
 * ASTF-131: every script with a CLI entry, how it names a run, and what installed code does for a PINNED run. The rule is in
 * code (harness.mjs isEntrypoint / engine-runtime.mjs runLocator, and the guarded reads); this list is what keeps it complete:
 * a new entry file fails here until it is classified.
 */
const ENTRY_POINTS = Object.freeze({
  'run-engine.mjs': 'flags: hands over in-process (cli), every state load guarded',
  'engine-accepted.mjs': 'flags: entry rule; readRun delegates to the copy',
  'run-log.mjs': 'flags: entry rule (telemetry rows carry the writer\'s commit)',
  'check-pr-scope.mjs': 'check: flags, entry rule; lint/contract: plan-time, no run',
  'brief.mjs': 'build: --plan path, entry rule; lint/plan-digest: plan-time, no run',
  'ship-ready-check.mjs': '--run-state plan path: entry rule',
  'security-plan.mjs': '--plan path: entry rule',
  'carrier.mjs': 'config file: refused in-function (dispatch, inspect, REPAIR) unless the copy',
  'merge-ops.mjs': 'input file: refused in-function (run: the state file; probe: the named run) unless the copy',
  'publish-ops.mjs': 'spec file: refused in-function (the spec names its run) unless the copy',
  'deploy-ops.mjs': 'input file: the detached trigger child the supervisor launches from the run\'s own copy; it reads no engine state',
  'supervisor.mjs': 'wave: tick/sweep handed to the runs\' copy before the wave is read; stepTicket guarded',
  'wave.mjs': 'wave: verify/status follow the runs\' copy; ticket: flags, entry rule (read-only)',
  'usage.mjs': 'no run: imports telemetry rows into a ledger file, each stamped with the writer\'s commit',
  'eval.mjs': 'no run: read-only measurement report across runs of any version',
  'fast-checks.mjs': 'run: flags when given, entry rule; verify: a worker report, no engine state',
  'base-drift.mjs': 'no run: compares the repository with a DAG, no engine state',
  'counterpart.mjs': 'no run: launches a host counterpart with a reviewer\'s limits, no engine state',
  'host-admit.mjs': 'host-wide claim store; a wrapped command after -- is its own entry; claims of a pinned run are judged by its copy only',
  'harness.mjs': 'host-wide scheduling library entry, no run',
  'docker-lifecycle.mjs': 'host-wide container labels, no run',
  'ci-snapshot.mjs': 'no run: a CI snapshot of a commit',
  'ci-classify.mjs': 'no run: classifies a CI snapshot',
  'load-record.mjs': 'no run: a measurement record of the skill',
  'engine-bench.mjs': 'no run: a benchmark in temporary repositories',
  'test-kinds.mjs': '--plan path: entry rule',
  'project-facts.mjs': 'no run: ASTF-162 repository discovery cache under the git common dir, reads and writes no engine state',
  'workspace.mjs': 'no run: creates or adopts a task workspace before any run exists (native git worktree), reads and writes no engine state',
  'legacy-golden.mjs': 'no run: captures the legacy golden from a git archive of the base',
});

test('every CLI entry point is classified: how it names a run and what installed code does for a pinned one', () => {
  const entries = readdirSync(SCRIPTS).filter((f) => /\.mjs$/.test(f) && !/\.test\.mjs$|\.test-helper\.mjs$/.test(f))
    .filter((f) => /isEntrypoint\(import\.meta\.url|import\.meta\.url === pathToFileURL\(process\.argv\[1\]\)/.test(readFileSync(join(SCRIPTS, f), 'utf8'))).sort();
  assert.deepEqual(entries, Object.keys(ENTRY_POINTS).sort());
  const src = (f) => readFileSync(join(SCRIPTS, f), 'utf8');
  assert.match(src('run-engine.mjs'), /isEntrypoint\(import\.meta\.url, \{ pinned: false \}\)/, 'run-engine hands over in-process');
  for (const f of ['carrier.mjs', 'merge-ops.mjs', 'publish-ops.mjs', 'supervisor.mjs', 'host-claims.mjs'])
    assert.match(src(f), /readRunState|checkRuntime/, `${f} guards the run it acts on`);
});

test('runLocator names a run by flags or by an approved plan path, never by a wrapped command\'s flags', (t) => {
  const fx = fixture(t, { commit: true });
  assert.deepEqual(runLocator(['check', '--repo', fx.repo, '--ticket', 'T-1']), { repo: fx.repo, ticket: 'T-1' });
  const byPlan = runLocator(['build', '--dag', fx.dagFile, '--plan', fx.planFile]);
  // git names the repository by its long path (C:/Users/... on Windows, where the temp dir may be an 8.3 short name)
  assert.deepEqual([resolve(byPlan.repo), byPlan.ticket], [resolve(realpathSync.native(fx.repo)), 'T-1']);
  assert.equal(runLocator(['run', '--class', 'heavy', '--', 'node', 'run-engine.mjs', 'drive', '--repo', fx.repo, '--ticket', 'T-1']), null);
  assert.equal(runLocator(['lint', join(fx.root, 'brief.md')]), null);
});

test('a state that may exist but cannot be examined (a directory on the way denies traversal) is never taken for "no run"', { skip: !POSIX || process.getuid?.() === 0 ? 'POSIX, non-root (root reads through any mode)' : false }, async (t) => {
  const L = library(t, 'copy');
  const fx = fixture(t, { commit: true });
  assert.equal(engineCli(L.engine, fx, 'init', join(fx.root, 'b-ran'), { dag: fx.dagFile }).status, 0);
  const runDir = dirname(fx.stateFile());
  const stateFile = fx.stateFile();
  const { exists } = await import('./lib/run-placement.mjs');
  chmodSync(runDir, 0o000);
  try {
    assert.throws(() => exists(stateFile), /state_unreadable/);
    assert.throws(() => resolvePinnedFor(fx), /state_unreadable/, 'never null (no run) for a state that may exist');
    const r = engineCli(L.engine, fx, 'status', join(fx.root, 'b-ran'));
    assert.notEqual(r.status, 0, 'refused, never run as a run without a pin');
    // ASTF-190: a gate reports it as every other gate refusal, through the CLI and in process
    const input = join(fx.root, 'gate.json');
    writeFileSync(input, '{}');
    const g = engineCli(L.engine, fx, 'gate prove', join(fx.root, 'b-ran'), { input });
    assert.equal(g.status, 2, g.stderr);
    assert.deepEqual([g.out?.gate, g.out?.ok, g.out?.code, g.out?.judgment_point], ['prove', false, 'state_unreadable', true], g.stdout);
    const { gate } = await import('./run-engine.mjs');
    const direct = await gate({ repoRoot: fx.repo, ticket: 'T-1', runId: 'run-1', gate: 'prove', input: {} });
    assert.deepEqual([direct.ok, direct.code, direct.judgment_point], [false, 'state_unreadable', true], JSON.stringify(direct));
  } finally { chmodSync(runDir, 0o755); } // before the fixture's cleanup
});
const resolvePinnedFor = (fx) => resolvePinnedFn(fx.repo, 'T-1', pathToFileURL(join(SCRIPTS, 'run-engine.mjs')).href);

test('ASTF-208: stopped wave takes a correction in place without a new START, worktree or drive', { skip: WIN_SKIP }, async t => {
  const { parseManifest } = await import('./wave.mjs');
  const { journalPaths, withJournal } = await import('./supervisor-journal.mjs');
  const L = library(t, 'link'), fx = fixture(t, { commit: true }), mark = join(fx.root, 'b-ran');
  const cli = (cmd, flags) => engineCli(L.engine, fx, cmd, mark, flags);
  assert.equal(cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(cli('drive').status, 0);
  // The stopped run is a Codex-provider one with all four tiers mapped. Seeded after the drive, so no provider is launched.
  const seeded = fx.readState();
  Object.assign(seeded.config, { provider: 'codex', modelMap: { strong: 'gpt-strong', balanced: 'gpt-balanced', economy: 'gpt-economy', inherit: 'gpt-inherit' } });
  writeFileSync(fx.stateFile(), JSON.stringify(seeded));
  const old = fx.readState(), before = evidence(fx);
  assert.equal(old.nodes.a.state, 'done');
  const second = fixture(t, { commit: true });
  const id = 'W-C', file = join(fx.root, id + '.wave.json'), state = join(fx.root, 'journal'), paths = journalPaths(state, id);
  const manifest = JSON.stringify({ schema: 'ship-ticket-wave-v2', wave_id: id, endpoint: 'SHIP_READY', heavy_slots: 1,
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch: 'topic', deps: [], dep_mode: 'merged', resources: [] },
      { key: 'T-2', plan: '.specs/plans/T-2.md', run_id: 'run-2', worktree: second.repo, branch: 'topic2', deps: [], dep_mode: 'merged', resources: [] }] });
  writeFileSync(file, manifest);
  const parsed = parseManifest(manifest);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  mkdirSync(paths.dir, { recursive: true });
  await withJournal(paths, id, async J => { J.doc.binding = { manifest_digest: parsed.digest }; await J.commit(); });
  const head = L.publishB();
  assert.equal(L.cli(['update']).status, 0);
  const move = (from = old.runtime.digest, ...extra) => spawnSync(process.execPath, [join(dirname(L.engine), 'supervisor.mjs'), 'handover', '--wave', file, '--state-dir', state,
    '--from', from, '--reason', 'B changes diagnostics only, all prior evidence remains applicable', ...extra], { encoding: 'utf8', env: fx.env });
  assert.match(move().stdout, /handover_busy/);
  await withJournal(paths, id, async J => { J.doc.wave_stop = { at: Date.now() }; await J.commit(); });
  const { writeMarker, releaseMarker, markerPath } = await import('./engine-supervised.mjs');
  const foreign = join(fx.root, 'other-journal.json'), dir = dirname(fx.stateFile());
  writeFileSync(foreign, JSON.stringify({ wave_id: id }));
  writeMarker(dir, { ticket: 'T-1', runId: 'run-1', waveId: id, journal: foreign });
  assert.match(move().stdout, /supervised_run/);
  releaseMarker(dir, 'T-1', foreign);
  const { durablePaths } = await import('./lib/run-placement.mjs');
  const other = durablePaths(second.repo, 'T-2');
  mkdirSync(other.dir, { recursive: true });
  writeFileSync(other.state, JSON.stringify({ ...old, ticket: 'T-2', run_id: 'wrong-run' }));
  writeMarker(other.dir, { ticket: 'T-2', runId: 'wrong-run', waveId: id, journal: foreign });
  const prior = readFileSync(markerPath(other.dir, 'T-2'));
  assert.match(move().stdout, /T-2: run-engine: runtime_unavailable/);
  assert.deepEqual(readFileSync(markerPath(other.dir, 'T-2')), prior);
  assert.deepEqual(evidence(fx), before, 'a refusal on the second ticket leaves the first on its original pin');
  rmSync(other.state);
  assert.equal(move('sha256:' + '0'.repeat(64)).status, 2);
  assert.deepEqual(evidence(fx), before);
  // ASTF-208: the route change travels with the correction in one command.
  const routes = join(fx.root, 'routes.json'), claude = { provider: 'claude', model: 'claude-opus-5-5' };
  const withRoutes = map => { writeFileSync(routes, JSON.stringify(map)); return move(old.runtime.digest, '--model-map', routes); };
  for (const bad of [[], { fast: [claude] }, { strong: [] }, { strong: [{ provider: 'other', model: 'x' }] }]) {
    assert.match(withRoutes(bad).stdout, /handover_refused|handover_failed/, JSON.stringify(bad));
    assert.deepEqual(evidence(fx), before, JSON.stringify(bad));
  }
  const builder = { provider: 'claude', model: 'claude-sonnet-5-5' };
  const map = { strong: [claude], balanced: [builder], economy: [builder], inherit: [builder] };
  const r = withRoutes(map);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const now = fx.readState();
  assert.equal(now.skill_commit, head);
  assert.notEqual(now.runtime.digest, old.runtime.digest);
  for (const key of ['run_id','plan_digest','dag_digest','authority','nodes','attempts','gates','policy_version']) assert.deepEqual(now[key], old[key], key);
  assert.equal(now.events.at(-1).type, 'RUNTIME_HANDOVER');
  assert.equal(now.events.at(-1).from, old.runtime.digest);
  assert.equal(evidence(fx).plan, before.plan);
  assert.ok(JSON.parse(readFileSync(paths.file)).wave_stop);
  assert.equal(move().status, 0);
  assert.equal(fx.readState().seq, now.seq);
  const resumed = engineCli(L.engine, { ...fx, env: { ...fx.env, AI_SKILLS_SUPERVISOR: id } }, 'resume', mark);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(ranB(mark), /B-resume/);
  assert.equal(fx.readState().attempts.length, old.attempts.length);
  assert.equal(pinnedDigest(join(runtimeRoot(fx.repo), old.runtime.digest.slice(7))), old.runtime.digest.slice(7));
  // ASTF-208: routes alone change on the same runtime too, and a second call restores an earlier map.
  assert.deepEqual(now.config.modelMap, map);
  assert.deepEqual(now.events.at(-1).previous_model_map, old.config.modelMap);
  const earlier = now.events.at(-1).previous_model_map;
  const restored = withRoutes(earlier);
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  const after = fx.readState();
  assert.deepEqual([after.events.at(-1).type, after.config.modelMap], ['MODEL_ROUTES', old.config.modelMap]);
  for (const key of ['run_id', 'plan_digest', 'dag_digest', 'runtime', 'authority', 'nodes', 'attempts', 'gates']) assert.deepEqual(after[key], now[key], key);
  assert.equal(withRoutes(earlier).status, 0);
  assert.equal(fx.readState().events.length, after.events.length, 'repeating the command records nothing');
  // An originally empty map is restorable too.
  assert.equal(withRoutes({}).status, 0);
  assert.deepEqual([fx.readState().config.modelMap, fx.readState().events.at(-1).previous_model_map], [{}, old.config.modelMap]);
  assert.equal(engineCli(join(dirname(L.engine), 'run-engine.mjs'), fx, 'status', mark).status, 0);
});
