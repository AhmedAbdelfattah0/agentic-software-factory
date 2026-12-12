/**
 * ASTF-218 (owner decision, BRD 18.3): work the owner authorized resumes by itself after a crash, an interrupted process or a reboot;
 * an INTENTIONAL owner stop is respected until the owner runs the wave again.
 *  - the owner's stop is `stop`, or a deliberate Ctrl-C at a terminal (any other signal, or SIGINT with no TTY, is an interruption): tick
 *    and sweep settle what already ran and launch nothing; `run` clears it;
 *  - a job's tick launches nothing while a live `run` of the wave (another process) steps it;
 *  - the wave's two LaunchAgents are registered before the first tick of `run` and removed when the wave is finished or refused,
 *    through an injected launchctl and a temporary home only (`jobsHost`: no test reaches the real launchctl or ~/Library/LaunchAgents);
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
import { makeWorld, worldDeps, opts, effects, journal, journalFile, readState } from './supervisor.test-helper.mjs';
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

test('ASTF-218 (4): a drive that crashed with no envelope, settled while the engine state could not be read, is not taken for progress: it is retried under a new op id, never parked no_progress', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  await SUP.tick(opts(dir), worldDeps(dir)); // launches the drive at s1; it hangs
  const [d] = drives(dir);
  assert.equal(d.op_id, 'rtest:T1:drive:s1');
  await waitFor(() => d.pgid && alive(d.pgid), 'the drive runs', { ms: 10000 }).catch(() => {});
  process.kill(-journal(dir).ops[d.op_id].pgid, 'SIGKILL'); // the crash: the whole group dies, no envelope
  await waitFor(() => ended(dir, d), 'the group is gone', { ms: 10000 });
  // the next tick settles it while the engine state cannot be read (the default readState answers null on any read error: a reboot
  // mid-write); the ticket is not ready in that tick, so only the settle reads the state
  await SUP.tick(opts(dir), worldDeps(dir, { readState: () => null, readTicket: () => ({ state: 'waiting_owner', reason: 'unreadable' }) }));
  assert.notEqual(journal(dir).ops[d.op_id].result?.outcome, 'lost', 'an unreadable state is no evidence the engine moved');
  assert.equal(readState(dir, 'T1').seq, 1, 'precondition: the engine seq did not move');
  const r = await SUP.tick(opts(dir), worldDeps(dir));
  assert.notEqual(r.out.tickets.T1?.parked, 'no_progress', JSON.stringify(r.out.tickets.T1));
  assert.deepEqual(drives(dir).map((o) => o.op_id).sort(), ['rtest:T1:drive:s1', 'rtest:T1:drive:s1.r1'], 'relaunched once, under a fixed new id');
});

test('ASTF-218: a drive that printed its status and crashed before its envelope is recorded with its output, so its route wait is paced, never parked no_progress', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'route_wait' } }]);
  await SUP.tick(opts(dir), worldDeps(dir));
  const [d] = drives(dir);
  await waitFor(() => existsSync(journal(dir).ops[d.op_id].files.envelope) && ended(dir, d), 'the drive ended', { ms: 20000 });
  // the launcher writes the output, then the envelope: a crash between the two leaves exactly this
  assert.match(readFileSync(journal(dir).ops[d.op_id].files.out, 'utf8'), /route_unavailable/);
  rmSync(journal(dir).ops[d.op_id].files.envelope);
  const r = await SUP.tick(opts(dir), worldDeps(dir));
  assert.deepEqual([journal(dir).ops[d.op_id].result?.outcome, Boolean(journal(dir).ops[d.op_id].result?.out)], ['ran', true], JSON.stringify(journal(dir).ops[d.op_id].result));
  assert.equal(r.out.tickets.T1?.parked, 'route_unavailable', JSON.stringify(r.out.tickets.T1));
  assert.ok(r.out.tickets.T1.retry_after_ms > 0);
});

test('D1: a ticket not started because its work tree is dirty ends `run` naming that cause, not only its state', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const { deps } = bounded(dir, { readTicket: () => ({ state: 'corrupt', reason: 'worktree_dirty' }), warn: () => {} });
  const r = await SUP.main(['run', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir], deps);
  assert.deepEqual([r.out.outcome, r.out.tickets.T1], ['stalled', 'waiting:corrupt'], JSON.stringify(r.out));
  assert.deepEqual(r.out.reasons.T1, { decision: 'corrupt', cause: 'worktree_dirty' });
  assert.doesNotMatch(r.out.reason, /run again/, 'wave summary leaves recovery instructions to each ticket');
  const tick = await SUP.tick(opts(dir), { ...deps });
  assert.deepEqual([tick.out.decisions.T1, tick.out.decision_causes?.T1], ['corrupt', 'worktree_dirty'], 'the tick output names it too');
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
  const at = journal(dir).wave_stop?.at;
  assert.ok(Number.isFinite(at), 'recorded in the journal');
  assert.equal((await stopCmd(dir)).out.wave_stop.at, at, 'idempotent: the first stop keeps its time');
  assert.equal(SUP.status(opts(dir), worldDeps(dir)).out.wave_stop?.at, at, 'a reopened session reads it in `status`');
  const before = launches(dir);
  for (let i = 0; i < 3; i++) {
    const r = await SUP.tick(opts(dir), worldDeps(dir));
    assert.equal(r.out.outcome, 'owner_stopped', JSON.stringify(r.out));
  }
  assert.equal(journal(dir).ops[d.op_id].state, 'recorded', 'the finished drive was settled (bookkeeping)');
  await SUP.sweep(opts(dir), worldDeps(dir)); // launches nothing anyway (the engine's reconcile: bookkeeping)
  assert.equal(launches(dir), before, 'nothing new was launched while the stop is recorded');
  assert.equal(journal(dir).wave_stop?.at, at, 'tick and sweep never clear it');
  const { deps } = bounded(dir);
  const r = await SUP.run(opts(dir), deps);
  assert.equal(journal(dir).wave_stop, undefined, '`run` cleared it');
  assert.equal(r.out.tickets.T1, 'owner', JSON.stringify(r.out));
  assert.equal(effects(dir).filter((e) => e.kind === 'drive').length, 1, 'the drive that already ran was not repeated');
  assert.equal(effects(dir).filter((e) => e.kind === 'gate ship-ready').length, 1, 'the work went on after the resume');
});

test('ASTF-218: `stop` kills nothing already running; the stopped wave\'s ticks leave it running and launch nothing; a `stop` during `run` ends that run', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  await SUP.tick(opts(dir), worldDeps(dir));
  const [d] = drives(dir);
  await waitFor(() => launches(dir) === 1 && journal(dir).ops[d.op_id].pgid && alive(journal(dir).ops[d.op_id].pgid), 'the drive has recorded its launch', { ms: 10000 });
  assert.equal((await stopCmd(dir)).code, 0);
  const pgid = journal(dir).ops[d.op_id].pgid, before = launches(dir);
  // every signal silent, ticked well past the quiet window (the ASTF-148 recipe that cancels a confirmed stall): under a stop it is not cancelled
  const clock = { now: 5_000_000 }, quiet = { now: () => clock.now, stallQuietMs: 60_000, groupCpu: () => '1:0.01', fingerprint: () => 'fp' };
  for (let i = 0; i < 6; i++) { clock.now += 25_000; assert.equal((await SUP.tick(opts(dir), worldDeps(dir, quiet))).out.outcome, 'owner_stopped'); }
  assert.ok(alive(pgid), 'the running work was not signalled');
  assert.notEqual(journal(dir).ops[d.op_id].state, 'recorded');
  assert.equal(launches(dir), before);
  // a `run` that is going on when the owner stops the wave: its first tick resumed it; the stop recorded later ends it
  let n = 0;
  const { deps } = bounded(dir, { sleep: async () => { if (++n === 2) await stopCmd(dir); if (n > 20) throw new Error('RUN_NEVER_ENDED'); } });
  const r = await SUP.run(opts(dir), deps);
  assert.deepEqual([r.code, r.out.outcome], [2, 'owner_stopped'], JSON.stringify(r.out));
  assert.ok(Number.isFinite(journal(dir).wave_stop?.at), 'the stop stays recorded');
  assert.ok(alive(pgid), 'still not signalled');
});

test('ASTF-218: `run` clears only the stop it was started over: a stop recorded after it started (here while it registers its jobs) stays, and that `run` ends', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  await SUP.tick(opts(dir), worldDeps(dir)); // the journal exists, with no stop
  const recordStopNow = () => { const J = journal(dir); J.wave_stop = { at: 42 }; writeFileSync(journalFile(dir), JSON.stringify(J)); return { auto_resume: 'registered' }; };
  const r = await SUP.run({ ...opts(dir), jobs: { register: recordStopNow, remove: () => ({ auto_resume: 'removed' }) } }, bounded(dir).deps);
  assert.deepEqual([r.code, r.out.outcome], [2, 'owner_stopped'], JSON.stringify(r.out));
  assert.deepEqual(journal(dir).wave_stop, { at: 42 }, 'the later stop was not erased');
});

test('ASTF-218: under a stop a publication op waiting at intent is left as it is (its settle could act on it); it is settled after the resume', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  await SUP.tick(opts(dir), worldDeps(dir));
  const [d] = drives(dir);
  await waitFor(() => ended(dir, d), 'the drive finished', { ms: 20000 });
  assert.equal((await stopCmd(dir)).code, 0);
  const J = journal(dir), id = 'rtest:T1:push:x';
  J.ops[id] = { op_id: id, ticket: 'T1', op: 'push', gen: 'x', kind: 'launch', spec_kind: 'publish', state: 'intent', probes: 0, attempt: 1 };
  writeFileSync(journalFile(dir), JSON.stringify(J));
  const before = launches(dir);
  assert.equal((await SUP.tick(opts(dir), worldDeps(dir))).out.outcome, 'owner_stopped');
  assert.deepEqual(journal(dir).ops[id], J.ops[id], 'untouched');
  assert.deepEqual([journal(dir).blocked, launches(dir)], [{}, before]);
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

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) test(`ASTF-218: ${sig} to \`run\` with no terminal on stdin (background, host-driven) is an interruption, never a stop: nothing is recorded and the job's tick resumes the work without launching it again`, { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  const { p, closed } = childRun(dir);
  t.after(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } });
  // released (acted): a launcher whose parent dies before the release byte runs nothing by design, which is not what is tested here
  await waitFor(() => drives(dir).some((o) => o.state === 'acted' && o.pgid && alive(o.pgid)), 'the run launched its work', { ms: 30000 });
  const tickNotBusy = async () => { for (let i = 0; i < 300; i++) { const r = await SUP.tick(opts(dir), worldDeps(dir)); if (r.out.outcome !== 'busy') return r; await new Promise((res) => setTimeout(res, 100)); } throw new Error('the journal stayed busy'); };
  p.kill(sig);
  const { code, signal } = await closed;
  assert.equal(signal, sig, `ended by the signal (${code})`);
  assert.equal(journal(dir).wave_stop, undefined, 'no stop recorded');
  const n = drives(dir).length;
  const r = await tickNotBusy();
  assert.equal(r.out.outcome, 'ticked', JSON.stringify(r.out));
  assert.equal(drives(dir).length, n, 'the running work is not launched again');
  assert.ok(drives(dir).every((o) => !o.pgid || alive(o.pgid)), 'the launched work was not signalled');
});

test('ASTF-218 (owner decision): a deliberate Ctrl-C at a terminal (SIGINT, stdin a TTY) is the owner\'s stop: `run` records it and ends; the job\'s next tick launches nothing', { skip: SKIP || (spawnSync('script', ['-q', '/dev/null', 'true']).error ? 'no script(1) for a pseudo-terminal' : false), timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  const pidFile = join(dir, 'run.pid'), driverFile = join(dir, 'driver.mjs');
  writeFileSync(driverFile, `import { writeFileSync } from 'node:fs';
    const SUP = await import(${JSON.stringify(new URL('./supervisor.mjs', import.meta.url).href)});
    const H = await import(${JSON.stringify(new URL('./supervisor.test-helper.mjs', import.meta.url).href)});
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    await SUP.run(H.opts(${JSON.stringify(dir)}), { ...H.worldDeps(${JSON.stringify(dir)}), runPaceMs: 100 });\n`);
  // script(1) gives the run a pseudo-terminal on stdin, as an owner's shell does (BSD and util-linux spell it differently)
  const argv = process.platform === 'darwin' ? ['-q', '/dev/null', process.execPath, driverFile] : ['-qec', `${process.execPath} ${driverFile}`, '/dev/null'];
  const p = spawn('script', argv, { env: { ...process.env, SUP_WORLD: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', () => {}); p.stderr.on('data', () => {});
  const closed = new Promise((res) => p.once('close', res));
  t.after(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* gone */ } });
  await waitFor(() => drives(dir).some((o) => o.state === 'acted' && o.pgid && alive(o.pgid)), 'the run launched its work', { ms: 30000 });
  const runPid = Number(readFileSync(pidFile, 'utf8'));
  process.kill(runPid, 'SIGINT');
  await waitFor(() => { try { process.kill(runPid, 0); return false; } catch { return true; } }, 'the run ended', { ms: 40000 });
  await closed;
  assert.ok(Number.isFinite(journal(dir).wave_stop?.at), 'the stop is recorded');
  const before = launches(dir);
  assert.equal((await SUP.tick(opts(dir), worldDeps(dir))).out.outcome, 'owner_stopped');
  assert.equal(launches(dir), before);
  assert.ok(drives(dir).every((o) => !o.pgid || alive(o.pgid)), 'the launched work was not signalled');
});

// ---------------------------------------------------------------------------------------------------- crash and restart

test('ASTF-218: a tick killed right after recording a launch intent, then restarted, launches that work once under the same op id (no duplicate dispatch)', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const killed = spawnSync(process.execPath, [HELPER, 'tick', dir, 'after-intent:1 kill'], { encoding: 'utf8', timeout: 60000, env: { ...process.env, SUP_WORLD: dir } });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  assert.deepEqual(drives(dir).map((o) => [o.op_id, o.state, o.pid ?? null]), [['rtest:T1:drive:s1', 'intent', null]], 'precondition: an intent, nothing launched');
  assert.equal(effects(dir).filter((e) => e.kind === 'drive').length, 0);
  // a stop recorded now: the intent is never released (settling it would launch it)
  assert.equal((await stopCmd(dir)).code, 0);
  assert.equal((await SUP.tick(opts(dir), worldDeps(dir))).out.outcome, 'owner_stopped');
  assert.deepEqual([drives(dir)[0].state, effects(dir).filter((e) => e.kind === 'drive').length], ['intent', 0], 'not launched under the stop');
  const { deps } = bounded(dir);
  const r = await SUP.run(opts(dir), deps);
  assert.equal(r.out.tickets.T1, 'owner', JSON.stringify(r.out));
  assert.equal(effects(dir).filter((e) => e.kind === 'drive').length, 1, 'launched once');
  assert.deepEqual(drives(dir).map((o) => o.op_id), ['rtest:T1:drive:s1'], 'under the op id the killed tick fixed');
});

// ---------------------------------------------------------------------------------------------------- the LaunchAgents

/** A launchctl stand-in: records every call; `loaded` is launchd's set of loaded labels. Never the real one. */
function fakeLaunchctl({ fail = null, lag = 0 } = {}) {
  const calls = [], loaded = new Set(), leaving = new Map(); // D2: `lag` prints a booted-out label still answers loaded, as launchd's asynchronous bootout does
  const launchctl = (args) => {
    calls.push(args);
    const [verb, a, b] = args;
    if (verb === fail) return { status: 5, stdout: '', stderr: `${verb}: Input/output error` };
    if (verb === 'print') { const l = a.split('/').pop(); if (leaving.get(l) > 0) { leaving.set(l, leaving.get(l) - 1); return { status: 0, stdout: '', stderr: '' }; } leaving.delete(l); return { status: loaded.has(l) ? 0 : 113, stdout: '', stderr: '' }; } // 113: no such service
    if (verb === 'bootstrap') { const l = b.split('/').pop().replace(/\.plist$/, ''); if (leaving.has(l)) return { status: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }; assert.ok(existsSync(b), 'bootstrapped from a written plist'); loaded.add(l); return { status: 0 }; }
    if (verb === 'bootout') { const l = a.split('/').pop(); loaded.delete(l); if (lag) leaving.set(l, lag); return { status: 0 }; }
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
  const jobs = SUP.resumeJobs({ ...opts(dir), home, launchctl: f.launchctl, platform: 'darwin', uid: 501, envPath: '/the-run/bin:not-absolute' }, worldDeps(dir));
  const a = jobs.register();
  assert.equal(a.auto_resume, 'registered', JSON.stringify(a));
  const labels = ['tick', 'sweep'].map((j) => SUP.label('W-S', j));
  assert.deepEqual(listAgents(home), labels.map((l) => `${l}.plist`).sort());
  assert.doesNotMatch(readFileSync(join(agentsDir(home), `${labels[0]}.plist`), 'utf8'), /<string>Background<\/string>/, 'resumed engineering commands inherit normal scheduling');
  assert.match(readFileSync(join(agentsDir(home), `${labels[0]}.plist`), 'utf8'), /<string>tick<\/string>/, 'the job runs `tick`, never `run`');
  assert.doesNotMatch(readFileSync(join(agentsDir(home), `${labels[0]}.plist`), 'utf8'), /<string>run<\/string>/);
  assert.match(readFileSync(join(agentsDir(home), `${labels[0]}.plist`), 'utf8'), new RegExp(`<key>PATH</key><string>${dirname(process.execPath)}:/the-run/bin:`), 'the PATH of the run that registered it, before the fixed list');
  assert.doesNotMatch(readFileSync(join(agentsDir(home), `${labels[0]}.plist`), 'utf8'), /not-absolute/);
  assert.deepEqual(verbs(f.calls, 'bootstrap').map((c) => c.slice(0, 2)), [['bootstrap', 'gui/501'], ['bootstrap', 'gui/501']]);
  assert.equal(jobs.register().auto_resume, 'already_registered', 'a second registration bootstraps nothing');
  assert.equal(verbs(f.calls, 'bootstrap').length, 2);
  const r = jobs.remove('tick');
  assert.equal(r.auto_resume, 'removed', JSON.stringify(r));
  assert.deepEqual(listAgents(home), []);
  assert.deepEqual(verbs(f.calls, 'bootout').map((c) => c[1]), [`gui/501/${labels[1]}`, `gui/501/${labels[0]}`], 'its own job (tick) is booted out last');
  assert.equal(jobs.remove().auto_resume, 'removed', 'removing nothing is fine');
  // a loaded job whose plist changed (another node binary, copy or state dir) is reloaded: bootout, then bootstrap from the new file
  jobs.register();
  writeFileSync(join(agentsDir(home), `${labels[0]}.plist`), '<!-- the job an older run wrote -->');
  const f0 = f.calls.length;
  assert.equal(jobs.register().auto_resume, 'registered');
  assert.deepEqual(f.calls.slice(f0).filter((c) => c[0] !== 'print').map((c) => [c[0], (c[0] === 'bootout' ? c[1] : c[2]).split('/').pop()]),
    [['bootout', labels[0]], ['bootstrap', `${labels[0]}.plist`]], 'only the changed job, reloaded');
  assert.doesNotMatch(readFileSync(join(agentsDir(home), `${labels[0]}.plist`), 'utf8'), /older run/);
  // a print that fails is not "absent": remove reports it (the plists are still removed)
  const pf = fakeLaunchctl({ fail: 'print' });
  const unsure = SUP.resumeJobs({ ...opts(dir), home, launchctl: pf.launchctl, platform: 'darwin', uid: 501 }, worldDeps(dir)).remove();
  assert.equal(unsure.auto_resume, 'failed');
  assert.match(unsure.reason, /could not be checked.*print unknown: print: Input\/output error/);
  assert.deepEqual([verbs(pf.calls, 'bootout'), listAgents(home)], [[], []]);
  // a changed job whose reload fails keeps the bytes launchd loaded, so it never reads as already registered
  const bo = fakeLaunchctl({ fail: 'bootout' });
  const jb = SUP.resumeJobs({ ...opts(dir), home, launchctl: bo.launchctl, platform: 'darwin', uid: 501 }, worldDeps(dir));
  assert.equal(jb.register().auto_resume, 'registered');
  writeFileSync(join(agentsDir(home), `${labels[0]}.plist`), '<!-- loaded -->');
  assert.equal(jb.register().auto_resume, 'failed');
  assert.equal(readFileSync(join(agentsDir(home), `${labels[0]}.plist`), 'utf8'), '<!-- loaded -->', 'the loaded bytes were put back');
  assert.equal(jb.register().auto_resume, 'failed', 'still seen as changed');
  rmSync(agentsDir(home), { recursive: true, force: true });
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

test('D2: a changed loaded job is bootstrapped again only once launchd has finished booting it out (its bootout is asynchronous)', { skip: SKIP }, (t) => {
  const dir = world(t, [{ key: 'T1' }]), home = tempHome(t);
  const f = fakeLaunchctl({ lag: 3 });
  const naps = [];
  const jobs = SUP.resumeJobs({ ...opts(dir), home, launchctl: f.launchctl, platform: 'darwin', uid: 501, nap: (ms) => naps.push(ms) }, worldDeps(dir));
  assert.equal(jobs.register().auto_resume, 'registered');
  const labels = ['tick', 'sweep'].map((j) => SUP.label('W-S', j));
  writeFileSync(join(agentsDir(home), `${labels[0]}.plist`), '<!-- the job an older run wrote -->');
  const f0 = f.calls.length;
  const r = jobs.register();
  assert.equal(r.auto_resume, 'registered', JSON.stringify(r));
  const seq = f.calls.slice(f0).map((c) => c[0]);
  assert.deepEqual(seq.slice(seq.indexOf('bootout')), ['bootout', 'print', 'print', 'print', 'print', 'bootstrap', 'print'], 'polled until the label is gone, then bootstrapped');
  assert.equal(naps.length, 3, 'one short nap per poll that still saw it loaded');
  assert.ok(f.loaded.has(labels[0]), 'the changed job is loaded again in the same run');
  const changed = join(agentsDir(home), `${labels[0]}.plist`);
  writeFileSync(changed, '<!-- prior job -->');
  const interrupted = SUP.resumeJobs({ ...opts(dir), home, launchctl: f.launchctl, platform: 'darwin', uid: 501,
    nap: () => { throw new Error('interrupted after bootout'); } }, worldDeps(dir));
  assert.match(interrupted.register().reason, /interrupted after bootout/);
  assert.equal(readFileSync(changed, 'utf8'), '<!-- prior job -->');
  assert.equal(jobs.register().auto_resume, 'registered');
  assert.ok(f.loaded.has(labels[0]));
  // a label that never leaves within the bound: never replace its plist or bootstrap against a retiring label
  const stuck = fakeLaunchctl({ lag: 1e9 });
  const sj = SUP.resumeJobs({ ...opts(dir), home, launchctl: stuck.launchctl, platform: 'darwin', uid: 501, nap: () => {} }, worldDeps(dir));
  sj.register();
  writeFileSync(join(agentsDir(home), `${labels[0]}.plist`), '<!-- older -->');
  const out = sj.register();
  assert.equal(out.auto_resume, 'failed');
  assert.match(out.reason, /cannot confirm removal/);
  assert.equal(verbs(stuck.calls, 'bootstrap').length, 2, 'only the initial registration');
  assert.equal(readFileSync(join(agentsDir(home), `${labels[0]}.plist`), 'utf8'), '<!-- older -->');
  assert.equal(sj.register().auto_resume, 'failed', 'a still-retiring job cannot count as already registered');
});

test('ASTF-218: `run` registers the jobs once, before its first tick, and removes them when every ticket has ended; a later job tick of a finished wave removes them too, its own label last', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]), home = tempHome(t);
  const f = fakeLaunchctl();
  const { deps } = bounded(dir);
  const notices = [];
  const host = { jobsHost: { launchctl: f.launchctl, home, platform: 'darwin', uid: 501 } };
  const r = await SUP.main(['run', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir], { ...deps, warn: (l) => notices.push(JSON.parse(l)) }, host);
  assert.equal(r.out.tickets.T1, 'owner', JSON.stringify(r.out));
  assert.ok(r.out.ticks > 2, 'several ticks ran');
  assert.equal(verbs(f.calls, 'bootstrap').length, 2, 'registered once');
  assert.ok(f.calls.findIndex((c) => c[0] === 'bootstrap') < f.calls.findIndex((c) => c[0] === 'bootout'));
  assert.deepEqual(notices.filter((n) => n.notice === 'auto_resume').map((n) => n.auto_resume), ['registered']);
  assert.equal(r.out.auto_resume?.auto_resume, 'removed', JSON.stringify(r.out.auto_resume));
  assert.deepEqual([listAgents(home), [...f.loaded]], [[], []], 'no stale agent remains');
  // the job's own tick on a finished wave (an agent left from an earlier run)
  SUP.resumeJobs({ ...opts(dir), home, launchctl: f.launchctl, platform: 'darwin', uid: 501 }, worldDeps(dir)).register();
  const n = f.calls.length;
  const tk = await SUP.main(['tick', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir], { ...worldDeps(dir), sleep: async () => {} }, host);
  assert.equal(tk.out.auto_resume?.auto_resume, 'removed', JSON.stringify(tk.out));
  assert.deepEqual(verbs(f.calls.slice(n), 'bootout').map((c) => c[1].split('.').pop()), ['sweep', 'tick']);
  assert.deepEqual(listAgents(home), []);
  // without the entrypoint's authority (jobsHost) main never touches the jobs, whatever its dependencies say
  SUP.resumeJobs({ ...opts(dir), home, launchctl: f.launchctl, platform: 'darwin', uid: 501 }, worldDeps(dir)).register();
  const m = f.calls.length;
  const quiet = await SUP.main(['tick', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir], { ...worldDeps(dir), sleep: async () => {}, launchctl: f.launchctl, home, platform: 'darwin', uid: 501 });
  assert.equal(quiet.out.auto_resume, undefined);
  assert.equal(f.calls.length, m, 'no launchctl call');
  assert.equal(listAgents(home).length, 2, 'nothing removed');
});

/** A wave pinned to a copy (as supervisor-run-handover.test.mjs builds it) and a preload that stands in for an OLDER pinned copy: its
 *  `run` stays alive (recording a SIGINT it receives), its `stop` fails as a copy before ASTF-218 does (a usage error, no result). */
function pinnedOlderCopy(t) {
  const fx = fixture(t, { commit: true, config: { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } } });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'T-1 base']]) assert.equal(spawnSync('git', args, { cwd: fx.repo }).status, 0);
  const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).stdout.trim();
  const manifestPath = join(fx.root, 'W-H.wave.json');
  writeFileSync(manifestPath, JSON.stringify({ schema: 'ship-ticket-wave-v2', wave_id: 'W-H', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [{ id: 'codex-primary', provider: 'codex', model: 'gpt-5', role: 'primary' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch, deps: [], dep_mode: 'merged', resources: [] }] }));
  const o = { manifestPath, stateDir: join(fx.root, 'journal') };
  const pidFile = join(fx.root, 'pinned.pid'), preload = join(fx.root, 'preload.mjs'), driverFile = join(fx.root, 'driver.mjs');
  writeFileSync(preload, `import { writeFileSync, appendFileSync } from 'node:fs';
if (/runtime.*supervisor\\.mjs$/.test(process.argv[1] ?? '') && process.argv[2] === 'stop') { process.stderr.write('supervisor: usage\\n'); process.exit(1); }
if (/runtime.*supervisor\\.mjs$/.test(process.argv[1] ?? '')) { setInterval(() => {}, 1000); process.stdout.on('error', () => {});
  process.on('SIGINT', () => { appendFileSync(${JSON.stringify(pidFile + '.sig')}, 'INT\\n'); process.exit(130); });
  // Publish readiness only once the child can handle a forwarded signal.
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); }\n`);
  writeFileSync(driverFile, `const { run } = await import(${JSON.stringify(new URL('./supervisor.mjs', import.meta.url).href)});
    const r = await run(${JSON.stringify(o)}); process.stdout.write(JSON.stringify(r)); process.exit(0);\n`);
  return { o, pidFile, driverFile, env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` } };
}
const SCRIPT_SKIP = spawnSync('script', ['-q', '/dev/null', 'true']).error ? 'no script(1) for a pseudo-terminal' : false;
for (const tty of [false, true]) test(`ASTF-218: Ctrl-C to the installed CLI's \`run\` that handed over to a pinned copy ${tty ? 'at a terminal is the owner\'s stop: the parent records it first (an older pinned copy cannot: the owner is told the wave was NOT stopped), then forwards' : 'with no terminal is only forwarded: no stop is recorded'}; the pinned child ends`, { skip: SKIP || (tty && SCRIPT_SKIP), timeout: 120000 }, async (t) => {
  const { o, pidFile, driverFile, env } = pinnedOlderCopy(t);
  const viaPty = process.platform === 'darwin' ? ['script', ['-q', '/dev/null', process.execPath, driverFile]] : ['script', ['-qec', `${process.execPath} ${driverFile}`, '/dev/null']];
  const parent = tty ? spawn(viaPty[0], viaPty[1], { env, stdio: ['ignore', 'pipe', 'pipe'] }) : spawn(process.execPath, [driverFile], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  parent.stdout.on('data', (c) => { out += c; });
  let stderr = '';
  parent.stderr.on('data', (c) => { stderr += c; });
  const exited = new Promise((res) => parent.once('close', (c, sg) => res([c, sg])));
  let child = null;
  t.after(() => { try { parent.kill('SIGKILL'); } catch { /* gone */ } if (child) try { process.kill(child, 'SIGKILL'); } catch { /* gone */ } });
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 'the pinned child started', { ms: 30000 });
  child = Number(readFileSync(pidFile, 'utf8'));
  // the parent ONLY (under script(1) the parent is script's child: the node process whose child is the pinned copy)
  const parentPid = tty ? Number(spawnSync('ps', ['-o', 'ppid=', '-p', String(child)], { encoding: 'utf8' }).stdout.trim()) : parent.pid;
  process.kill(parentPid, 'SIGINT');
  await waitFor(() => { try { process.kill(child, 0); return false; } catch { return true; } }, 'the pinned child is gone', { ms: 40000 });
  await exited;
  assert.equal(readFileSync(pidFile + '.sig', 'utf8'), 'INT\n', 'the child received the forwarded SIGINT');
  if (tty) assert.match(out + stderr, /cannot honor stop: this wave was NOT stopped/, 'the owner is told');
  else assert.doesNotMatch(stderr, /stop/i, 'the parent records no stop');
  const jf = join(o.stateDir, 'W-H', 'journal.json');
  assert.equal(existsSync(jf) ? JSON.parse(readFileSync(jf, 'utf8')).wave_stop : undefined, undefined, 'the older copy\'s wave has no stop');
});

test('ASTF-218: `stop` on a wave pinned to a copy older than ASTF-218 is refused with the reason: the wave was NOT stopped', { skip: SKIP, timeout: 120000 }, (t) => {
  const { o, env } = pinnedOlderCopy(t);
  const r = spawnSync(process.execPath, [new URL('./supervisor.mjs', import.meta.url).pathname, 'stop', '--wave', o.manifestPath, '--state-dir', o.stateDir], { encoding: 'utf8', env, timeout: 60000 });
  const out = JSON.parse(r.stdout);
  assert.deepEqual([r.status, out.outcome, out.code], [2, 'refused', 'handover_failed'], r.stdout);
  assert.match(out.reason, /cannot honor stop: this wave was NOT stopped/);
});

test('ASTF-218: a wave `run` registered jobs for and whose tick then refuses (a changed plan) has them removed: no stale agent', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]), home = tempHome(t);
  const f = fakeLaunchctl();
  const host = { jobsHost: { launchctl: f.launchctl, home, platform: 'darwin', uid: 501 } };
  await SUP.tick(opts(dir), worldDeps(dir)); // binds the journal to this manifest
  const m = JSON.parse(readFileSync(opts(dir).manifestPath, 'utf8'));
  writeFileSync(opts(dir).manifestPath, JSON.stringify({ ...m, review_routes: [] })); // the plan changed since the wave started
  const { deps } = bounded(dir);
  const r = await SUP.main(['run', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir], { ...deps, ...worldDeps(dir, { now: deps.now, fingerprint: () => 'f' }), warn: () => {} }, host);
  assert.deepEqual([r.out.outcome, r.out.code], ['refused', 'wave_plan_changed'], JSON.stringify(r.out));
  assert.equal(verbs(f.calls, 'bootstrap').length, 2, 'registered before the first tick');
  assert.equal(r.out.auto_resume?.auto_resume, 'removed');
  assert.deepEqual([listAgents(home), [...f.loaded]], [[], []]);
});
