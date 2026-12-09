/**
 * ASTF-218 (owner decision, BRD 18.3): work the owner authorized resumes by itself after a crash, an interrupted process or a reboot;
 * an INTENTIONAL owner stop is respected until the owner runs the wave again.
 *  - a recorded owner stop (`stop`, or Ctrl-C in `run`): tick and sweep settle what already ran and launch nothing; `run` clears it;
 *  - the wave's two LaunchAgents are registered on the first tick of `run` and removed when the wave is finished, through an
 *    injected launchctl and a temporary home only (no test reaches the real launchctl or ~/Library/LaunchAgents);
 *  - a crash never duplicates an operation, and a drive lost at an unchanged engine seq is retried, never parked forever.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as SUP from './supervisor.mjs';
import { makeWorld, worldDeps, opts, effects, journal, readState } from './supervisor.test-helper.mjs';
import { waitFor } from './test-wait.test-helper.mjs';
import { fixture } from './engine-test-fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, 'supervisor.test-helper.mjs');
const SKIP = process.platform === 'win32' ? 'process groups and the durable launcher are POSIX here' : false;

const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function world(t, tickets, o) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup218-')));
  t.after(async () => {
    const ops = Object.values(journal(dir)?.ops ?? {});
    for (const o of ops) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ }
    await waitFor(() => !ops.some((o) => o.pgid && alive(o.pgid)), 'groups gone', { ms: 5000 }).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  return makeWorld(dir, tickets, o).dir;
}
const drives = (dir, key = 'T1') => Object.values(journal(dir).ops).filter((o) => o.ticket === key && o.op === 'drive');
const ended = (dir, o) => { const x = journal(dir).ops[o.op_id]; return !x.pgid || !alive(x.pgid); };

test('ASTF-218 (4): a drive lost at an unchanged engine seq (crashed with no envelope, settled while its state read failed) is retried under a new op id, never parked no_progress', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  await SUP.tick(opts(dir), worldDeps(dir)); // launches the drive at s1; it hangs
  const [d] = drives(dir);
  assert.equal(d.op_id, 'rtest:T1:drive:s1');
  await waitFor(() => d.pgid && alive(d.pgid), 'the drive runs', { ms: 10000 }).catch(() => {});
  process.kill(-journal(dir).ops[d.op_id].pgid, 'SIGKILL'); // the crash: the whole group dies, no envelope
  await waitFor(() => ended(dir, d), 'the group is gone', { ms: 10000 });
  // the settle happens while the engine state cannot be read (a reboot mid-write): the op is recorded `lost`
  // (only that read fails: once the op is recorded the state reads again, and this tick steps the ticket as the next one would)
  const r = await SUP.tick(opts(dir), worldDeps(dir, { readState: (x) => (journal(dir).ops[d.op_id].state === 'recorded' ? readState(dir, x.key) : null) }));
  assert.equal(journal(dir).ops[d.op_id].result?.outcome, 'lost', JSON.stringify(journal(dir).ops[d.op_id]));
  assert.equal(readState(dir, 'T1').seq, 1, 'precondition: the engine seq did not move');
  assert.notEqual(r.out.tickets.T1?.parked, 'no_progress', JSON.stringify(r.out.tickets.T1));
  assert.deepEqual(drives(dir).map((o) => o.op_id).sort(), ['rtest:T1:drive:s1', 'rtest:T1:drive:s1.r1'], 'relaunched once, under a fixed new id');
});

// ---------------------------------------------------------------------------------------------------- the owner stop

const launches = (dir) => effects(dir).filter((e) => e.kind !== 'reconcile').length; // reconcile is the sweep's bookkeeping
const stopCmd = (dir, deps = worldDeps(dir)) => SUP.main(['stop', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir], deps);
/** `run` over a world with a virtual clock (one minute per pause), as supervisor-recovery.test.mjs bounds it. */
function bounded(dir, extra = {}, max = 40) {
  let now = 1e12, pauses = 0;
  const sleep = async () => {
    if (++pauses > max) throw new Error('RUN_NEVER_ENDED');
    now += 60_000;
    await waitFor(() => Object.values(journal(dir)?.ops ?? {}).every((o) => !o.pgid || o.state === 'recorded' || !alive(o.pgid)), 'work ended', { ms: 10000 }).catch(() => {});
  };
  return { deps: { ...worldDeps(dir, { now: () => now, fingerprint: () => 'f' }), sleep, runPaceMs: 0, ...extra } };
}

test('ASTF-218: a recorded owner stop: tick and sweep settle what already ran and launch nothing; `run` (the explicit resume) clears it and the work goes on', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  await SUP.tick(opts(dir), worldDeps(dir)); // the drive runs
  const [d] = drives(dir);
  await waitFor(() => ended(dir, d), 'the drive finished', { ms: 20000 });
  const s = await stopCmd(dir);
  assert.deepEqual([s.code, s.out.outcome], [0, 'owner_stopped'], JSON.stringify(s.out));
  assert.match(s.out.note, /Nothing already running was signalled or killed/);
  const at = journal(dir).owner_stop?.at;
  assert.ok(Number.isFinite(at), 'recorded in the journal');
  assert.equal((await stopCmd(dir)).out.owner_stop.at, at, 'idempotent: the first stop keeps its time');
  assert.equal(SUP.status(opts(dir), worldDeps(dir)).out.owner_stop?.at, at, 'a reopened session reads it in `status`');
  const before = launches(dir);
  for (let i = 0; i < 3; i++) {
    const r = await SUP.tick(opts(dir), worldDeps(dir));
    assert.equal(r.out.outcome, 'owner_stopped', JSON.stringify(r.out));
  }
  assert.equal(journal(dir).ops[d.op_id].state, 'recorded', 'the finished drive was settled (bookkeeping)');
  const sw = await SUP.sweep(opts(dir), worldDeps(dir));
  assert.equal(sw.out.owner_stop?.at, at, 'the sweep reports the stop');
  assert.equal(launches(dir), before, 'nothing new was launched while the stop is recorded');
  assert.equal(journal(dir).owner_stop?.at, at, 'tick and sweep never clear it');
  const { deps } = bounded(dir);
  const r = await SUP.run(opts(dir), deps);
  assert.equal(journal(dir).owner_stop, undefined, '`run` cleared it');
  assert.equal(r.out.tickets.T1, 'owner', JSON.stringify(r.out));
  assert.equal(effects(dir).filter((e) => e.kind === 'drive').length, 1, 'the drive that already ran was not repeated');
  assert.equal(effects(dir).filter((e) => e.kind === 'gate ship-ready').length, 1, 'the work went on after the resume');
});

test('ASTF-218: `stop` kills nothing already running; the stopped wave\'s ticks leave it running and launch nothing; a `stop` during `run` ends that run', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  await SUP.tick(opts(dir), worldDeps(dir));
  const [d] = drives(dir);
  await waitFor(() => journal(dir).ops[d.op_id].pgid && alive(journal(dir).ops[d.op_id].pgid), 'the drive runs', { ms: 10000 });
  assert.equal((await stopCmd(dir)).code, 0);
  const pgid = journal(dir).ops[d.op_id].pgid, before = launches(dir);
  for (let i = 0; i < 2; i++) assert.equal((await SUP.tick(opts(dir), worldDeps(dir, { stallQuietMs: 0 }))).out.outcome, 'owner_stopped');
  assert.ok(alive(pgid), 'the running work was not signalled');
  assert.notEqual(journal(dir).ops[d.op_id].state, 'recorded');
  assert.equal(launches(dir), before);
  // a `run` that is going on when the owner stops the wave: its first tick resumed it; the stop recorded later ends it
  let n = 0;
  const { deps } = bounded(dir, { sleep: async () => { if (++n === 2) await stopCmd(dir); if (n > 20) throw new Error('RUN_NEVER_ENDED'); } });
  const r = await SUP.run(opts(dir), deps);
  assert.deepEqual([r.code, r.out.outcome], [2, 'owner_stopped'], JSON.stringify(r.out));
  assert.ok(Number.isFinite(journal(dir).owner_stop?.at), 'the stop stays recorded');
  assert.ok(alive(pgid), 'still not signalled');
});

/** A `run` in a child process (as the CLI runs it) over world `dir`, paced in real time, whose work hangs. */
function childRun(dir) {
  const driver = `const SUP = await import(${JSON.stringify(new URL('./supervisor.mjs', import.meta.url).href)});
    const H = await import(${JSON.stringify(new URL('./supervisor.test-helper.mjs', import.meta.url).href)});
    const r = await SUP.run(H.opts(${JSON.stringify(dir)}), { ...H.worldDeps(${JSON.stringify(dir)}), runPaceMs: 100 });
    process.stdout.write(JSON.stringify(r.out)); process.exit(r.code);`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', driver], { env: { ...process.env, SUP_WORLD: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  p.stdout.on('data', (c) => { stdout += c; });
  const closed = new Promise((res) => p.once('close', (code, signal) => res({ code, signal, stdout })));
  return { p, closed };
}

for (const [sig, stops] of [['SIGINT', true], ['SIGTERM', false], ['SIGHUP', false]]) test(`ASTF-218: ${sig} to \`run\` ${stops ? 'is the owner\'s stop: recorded before `run` ends, and the job\'s next tick launches nothing' : 'is no owner stop (a logout or shutdown): nothing is recorded and the job resumes the work'}`, { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  const { p, closed } = childRun(dir);
  t.after(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } });
  // released (acted): a launcher whose parent dies before the release byte runs nothing by design, which is not what is tested here
  await waitFor(() => drives(dir).some((o) => o.state === 'acted' && o.pgid && alive(o.pgid)), 'the run launched its work', { ms: 30000 });
  p.kill(sig);
  const { code, signal, stdout } = await closed;
  if (stops) {
    assert.equal(code, 130, stdout);
    assert.equal(JSON.parse(stdout).outcome, 'owner_stopped', stdout);
    assert.ok(Number.isFinite(journal(dir).owner_stop?.at), 'recorded');
    const before = launches(dir);
    assert.equal((await SUP.tick(opts(dir), worldDeps(dir))).out.outcome, 'owner_stopped');
    assert.equal(launches(dir), before);
  } else {
    assert.equal(signal, sig, `ended by the signal (${code})`);
    assert.equal(journal(dir).owner_stop, undefined, 'no stop recorded');
    const n = drives(dir).length;
    let r;
    await waitFor(async () => { r = await SUP.tick(opts(dir), worldDeps(dir)); return r.out.outcome !== 'busy'; }, 'the killed run\'s lock is reclaimed', { ms: 30000 });
    assert.equal(r.out.outcome, 'ticked', JSON.stringify(r.out));
    assert.equal(drives(dir).length, n, 'the running work is not launched again');
  }
  assert.ok(drives(dir).every((o) => !o.pgid || alive(o.pgid)), 'the launched work was not signalled');
});

// ---------------------------------------------------------------------------------------------------- crash and restart

test('ASTF-218: a tick killed right after recording a launch intent, then restarted, launches that work once under the same op id (no duplicate dispatch)', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const killed = spawnSync(process.execPath, [HELPER, 'tick', dir, 'after-intent:1 kill'], { encoding: 'utf8', timeout: 60000, env: { ...process.env, SUP_WORLD: dir } });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  assert.deepEqual(drives(dir).map((o) => [o.op_id, o.state, o.pid ?? null]), [['rtest:T1:drive:s1', 'intent', null]], 'precondition: an intent, nothing launched');
  assert.equal(effects(dir).filter((e) => e.kind === 'drive').length, 0);
  const { deps } = bounded(dir);
  const r = await SUP.run(opts(dir), deps);
  assert.equal(r.out.tickets.T1, 'owner', JSON.stringify(r.out));
  assert.equal(effects(dir).filter((e) => e.kind === 'drive').length, 1, 'launched once');
  assert.deepEqual(drives(dir).map((o) => o.op_id), ['rtest:T1:drive:s1'], 'under the op id the killed tick fixed');
});

// ---------------------------------------------------------------------------------------------------- the LaunchAgents

/** A launchctl stand-in: records every call; `loaded` is launchd's set of loaded labels. Never the real one. */
function fakeLaunchctl({ fail = null } = {}) {
  const calls = [], loaded = new Set();
  const launchctl = (args) => {
    calls.push(args);
    const [verb, a, b] = args;
    if (verb === 'print') return { status: loaded.has(a.split('/').pop()) ? 0 : 113, stdout: '', stderr: '' };
    if (verb === fail) return { status: 5, stdout: '', stderr: `${verb}: Input/output error` };
    if (verb === 'bootstrap') { assert.ok(existsSync(b), 'bootstrapped from a written plist'); loaded.add(b.split('/').pop().replace(/\.plist$/, '')); return { status: 0 }; }
    if (verb === 'bootout') { loaded.delete(a.split('/').pop()); return { status: 0 }; }
    return { status: 64, stderr: 'unexpected' };
  };
  return { launchctl, calls, loaded };
}
function tempHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sup218-home-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
const agentsDir = (home) => join(home, 'Library', 'LaunchAgents');
const listAgents = (home) => (existsSync(agentsDir(home)) ? readdirSync(agentsDir(home)).sort() : []);
const verbs = (calls, verb) => calls.filter((c) => c[0] === verb);

test('ASTF-218: resumeJobs writes and bootstraps the wave\'s two jobs (idempotent), reports a launchctl failure without throwing, removes them with its own job last, and is a declared degradation off macOS', { skip: SKIP }, (t) => {
  const dir = world(t, [{ key: 'T1' }]), home = tempHome(t);
  const f = fakeLaunchctl();
  const jobs = SUP.resumeJobs({ ...opts(dir), home, launchctl: f.launchctl, platform: 'darwin', uid: 501 }, worldDeps(dir));
  const a = jobs.register();
  assert.equal(a.auto_resume, 'registered', JSON.stringify(a));
  const labels = ['tick', 'sweep'].map((j) => SUP.label('W-S', j));
  assert.deepEqual(listAgents(home), labels.map((l) => `${l}.plist`).sort());
  assert.match(readFileSync(join(agentsDir(home), `${labels[0]}.plist`), 'utf8'), /<string>tick<\/string>/, 'the job runs `tick`, never `run`');
  assert.doesNotMatch(readFileSync(join(agentsDir(home), `${labels[0]}.plist`), 'utf8'), /<string>run<\/string>/);
  assert.deepEqual(verbs(f.calls, 'bootstrap').map((c) => c.slice(0, 2)), [['bootstrap', 'gui/501'], ['bootstrap', 'gui/501']]);
  assert.equal(jobs.register().auto_resume, 'already_registered', 'a second registration bootstraps nothing');
  assert.equal(verbs(f.calls, 'bootstrap').length, 2);
  const r = jobs.remove('tick');
  assert.equal(r.auto_resume, 'removed', JSON.stringify(r));
  assert.deepEqual(listAgents(home), []);
  assert.deepEqual(verbs(f.calls, 'bootout').map((c) => c[1]), [`gui/501/${labels[1]}`, `gui/501/${labels[0]}`], 'its own job (tick) is booted out last');
  assert.equal(jobs.remove().auto_resume, 'removed', 'removing nothing is fine');
  // a launchctl failure is returned, never thrown
  const bad = fakeLaunchctl({ fail: 'bootstrap' });
  const failed = SUP.resumeJobs({ ...opts(dir), home, launchctl: bad.launchctl, platform: 'darwin', uid: 501 }, worldDeps(dir)).register();
  assert.equal(failed.auto_resume, 'failed');
  assert.match(failed.reason, /bootstrap failed.*Input\/output error.*run the wave again/);
  rmSync(agentsDir(home), { recursive: true, force: true });
  // not macOS: nothing written, launchctl never called
  const linux = fakeLaunchctl();
  const u = SUP.resumeJobs({ ...opts(dir), home, launchctl: linux.launchctl, platform: 'linux', uid: 501 }, worldDeps(dir));
  assert.match(u.register().reason, /unavailable on this OS \(linux/);
  assert.equal(u.remove().auto_resume, 'unavailable');
  assert.deepEqual([linux.calls, listAgents(home)], [[], []]);
});

test('ASTF-218: `run` registers the jobs on its first tick only, and removes them when every ticket has ended; a later job tick of a finished wave removes them too, its own label last', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]), home = tempHome(t);
  const f = fakeLaunchctl();
  const { deps } = bounded(dir);
  const notices = [];
  const r = await SUP.main(['run', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir], { ...deps, warn: (l) => notices.push(JSON.parse(l)), launchctl: f.launchctl, home, platform: 'darwin', uid: 501 });
  assert.equal(r.out.tickets.T1, 'owner', JSON.stringify(r.out));
  assert.ok(r.out.ticks > 2, 'several ticks ran');
  assert.equal(verbs(f.calls, 'bootstrap').length, 2, 'registered once, on the first tick');
  assert.deepEqual(notices.filter((n) => n.notice === 'auto_resume').map((n) => n.auto_resume), ['registered']);
  assert.equal(r.out.auto_resume?.auto_resume, 'removed', JSON.stringify(r.out.auto_resume));
  assert.deepEqual([listAgents(home), [...f.loaded]], [[], []], 'no stale agent remains');
  // the job's own tick on a finished wave (an agent left from an earlier run)
  SUP.resumeJobs({ ...opts(dir), home, launchctl: f.launchctl, platform: 'darwin', uid: 501 }, worldDeps(dir)).register();
  const n = f.calls.length;
  const tk = await SUP.main(['tick', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir], { ...worldDeps(dir), sleep: async () => {}, launchctl: f.launchctl, home, platform: 'darwin', uid: 501 });
  assert.equal(tk.out.auto_resume?.auto_resume, 'removed', JSON.stringify(tk.out));
  assert.deepEqual(verbs(f.calls.slice(n), 'bootout').map((c) => c[1].split('.').pop()), ['sweep', 'tick']);
  assert.deepEqual(listAgents(home), []);
  // a library call with injected dependencies but no launchctl never touches the jobs
  const quiet = await SUP.main(['tick', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir], { ...worldDeps(dir), sleep: async () => {} });
  assert.equal(quiet.out.auto_resume, undefined);
});

test('ASTF-218: Ctrl-C to the installed CLI\'s `run` that handed over to a pinned copy: the parent tries to record the stop FIRST, then forwards the signal; the pinned child ends', { skip: SKIP, timeout: 120000 }, async (t) => {
  // as supervisor-run-handover.test.mjs builds a pinned wave (a CLI `init` pins the run to a copy); the wave is not approved here,
  // so the parent's record is refused, and the forward must happen all the same
  const fx = fixture(t, { commit: true, config: { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } } });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'T-1 base']]) assert.equal(spawnSync('git', args, { cwd: fx.repo }).status, 0);
  const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).stdout.trim();
  const manifestPath = join(fx.root, 'W-H.wave.json');
  writeFileSync(manifestPath, JSON.stringify({ schema: 'ship-ticket-wave-v2', wave_id: 'W-H', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [{ id: 'codex-primary', provider: 'codex', model: 'gpt-5', role: 'primary' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch, deps: [], dep_mode: 'merged', resources: [] }] }));
  const o = { manifestPath, stateDir: join(fx.root, 'journal') };
  const pidFile = join(fx.root, 'pinned.pid'), preload = join(fx.root, 'preload.mjs');
  // only the pinned supervisor.mjs stays alive (and ignores SIGINT until the forward, which it records)
  writeFileSync(preload, `import { writeFileSync, appendFileSync } from 'node:fs';
if (/runtime.*supervisor\\.mjs$/.test(process.argv[1] ?? '')) { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000); process.stdout.on('error', () => {});
  process.on('SIGINT', () => { appendFileSync(${JSON.stringify(pidFile + '.sig')}, 'INT\\n'); process.exit(130); }); }\n`);
  const driver = `const { run } = await import(${JSON.stringify(new URL('./supervisor.mjs', import.meta.url).href)});
    const r = await run(${JSON.stringify(o)}); process.stdout.write(JSON.stringify(r)); process.exit(0);`;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', driver], { env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  parent.stderr.on('data', (c) => { stderr += c; });
  const exited = new Promise((res) => parent.once('close', (c, sg) => res([c, sg])));
  let child = null;
  t.after(() => { try { parent.kill('SIGKILL'); } catch { /* gone */ } if (child) try { process.kill(child, 'SIGKILL'); } catch { /* gone */ } });
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 'the pinned child started', { ms: 30000 });
  child = Number(readFileSync(pidFile, 'utf8'));
  process.kill(parent.pid, 'SIGINT'); // the parent ONLY
  await waitFor(() => { try { process.kill(child, 0); return false; } catch { return true; } }, 'the pinned child is gone', { ms: 40000 });
  await exited;
  assert.equal(readFileSync(pidFile + '.sig', 'utf8'), 'INT\n', 'the child received the forwarded SIGINT');
  assert.match(stderr, /the stop was NOT recorded/, 'the parent tried to record the stop first and said it could not');
});
