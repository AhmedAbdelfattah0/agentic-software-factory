/**
 * ASTF-168 (BRD 17.4, 21.2, 21.5): continuation comes from the process, its durable result and the engine record, never from a
 * host notification or a marker; and an operation that can no longer be settled never leaves `run` waiting forever.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as SUP from './supervisor.mjs';
import { startLauncher, RELEASE } from './engine-io.mjs';
import { listRuns } from './engine-list.mjs';
import { makeWorld, worldDeps, opts, effects, journal, journalFile, unswept } from './supervisor.test-helper.mjs';
import { waitFor } from './test-wait.test-helper.mjs';
import { fixture } from './engine-test-fixture.mjs';

const SKIP = process.platform === 'win32' ? 'process groups and the durable launcher are POSIX here' : false;

function world(t, tickets, o) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup168-')));
  t.after(() => {
    for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return makeWorld(dir, tickets, o).dir;
}
/** `run` with a virtual clock that moves one minute per pause; ends the test instead of hanging when `run` never returns. */
function bounded(dir, over = {}, max = 40, each = () => {}) {
  let now = 1e12, pauses = 0;
  const sleep = async () => {
    if (++pauses > max) throw new Error('RUN_NEVER_ENDED');
    now += 60_000;
    each();
    await waitFor(() => Object.values(journal(dir)?.ops ?? {}).every((o) => !o.pid || o.state === 'recorded' || o.probes > 0 || done(o)), 'work ended', { ms: 5000 }).catch(() => {});
  };
  return SUP.run(opts(dir), { ...worldDeps(dir, { now: () => now, fingerprint: () => 'f', ...over }), sleep, runPaceMs: 0 });
}
const done = (o) => { try { process.kill(o.pid, 0); return false; } catch { return true; } };

test('ASTF-168: a finished operation nothing can settle (a leftover process, no valid result, no progress) ends `run` stalled and names it, without signalling or replaying it; independent tickets ship', { skip: SKIP, timeout: 180000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'linger_lock' } }, { key: 'T2' }], { slots: 1 });
  let turn = 0; // as an orphaned `until grep …; do sleep …; done` loop looks: a new process at every look, nothing written
  const r = await bounded(dir, { startLauncher: unswept, stallQuietMs: 3 * 60_000, groupCpu: () => String(++turn) }, 14);
  assert.deepEqual([r.code, r.out.outcome], [2, 'stalled'], JSON.stringify(r.out));
  const d = journal(dir).ops['rtest:T1:drive:s1'];
  assert.deepEqual(r.out.reasons.T1.unsettled.map((u) => [u.op, u.pgid]), [[d.op_id, d.pgid]]);
  assert.doesNotThrow(() => process.kill(-d.pgid, 0), 'the leftover group is not signalled');
  assert.equal(effects(dir).filter((e) => e.kind === 'drive' && e.ticket === 'T1').length, 1, 'never replayed');
  for (let i = 0; i < 3 && !journal(dir).ship_ready.T2; i++) await bounded(dir, { startLauncher: unswept, stallQuietMs: 3 * 60_000, groupCpu: () => String(++turn) }, 14);
  assert.ok(journal(dir).ship_ready.T2, 'the independent ticket got the only slot and continued');
});

test('ASTF-168: a leftover process that is still working is waited for, however long (never cancelled or reported for elapsed time)', { skip: SKIP, timeout: 180000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'linger_lock' } }]);
  const writes = () => { const o = journal(dir)?.ops['rtest:T1:drive:s1']; if (o) appendFileSync(o.files.out, '.'); };
  await assert.rejects(bounded(dir, { startLauncher: unswept, stallQuietMs: 3 * 60_000 }, 12, writes), /RUN_NEVER_ENDED/);
});

test('ASTF-168: a completion nobody was told about (the host lost its notification) is collected from the durable result by the next `run`, and each effect happens once', { skip: SKIP, timeout: 180000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  await SUP.tick(opts(dir), worldDeps(dir)); // launches the drive; nothing waits for it and nothing is notified
  const [launched] = Object.values(journal(dir).ops);
  await waitFor(() => done(launched), 'the work finished', { ms: 20000 });
  assert.notEqual(journal(dir).ops[launched.op_id].state, 'recorded', 'precondition: the result is not collected yet');
  const r = await bounded(dir);
  assert.equal(r.out.tickets.T1, 'owner', JSON.stringify(r.out));
  const kinds = effects(dir).filter((e) => e.ticket === 'T1').map((e) => e.kind);
  assert.equal(kinds.filter((k) => k === 'drive').length, 1, kinds.join());
  assert.equal(kinds.filter((k) => k === 'gate ship-ready').length, 1, kinds.join());
});

// The ASTF-135 incident (orphaned `until grep` loops for hours) through the real Engine and a fake provider CLI.
for (const [what, behaviour, state] of [
  ['finishes', { write: { 'src/a.txt': 'a1' } }, 'done'],
  ['ends without the summary it was to print', { noSummary: true }, 'failed'],
]) test(`ASTF-168: a worker that ${what} and leaves its own polling loop behind: the Engine decides from the exit and result, and ends the loop it owns`, { skip: SKIP, timeout: 180000 }, async (t) => {
  const fx = fixture(t, { behaviour: { a: {} } });
  const pidFile = join(fx.root, 'waiter.pid');
  fx.behave({ a: { ...behaviour, waiter: pidFile } });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  const r = fx.cli('drive', {}, { timeout: 120000 });
  assert.ok(r.out, `drive returned: ${r.stderr}`);
  assert.equal(fx.readState().nodes.a.state, state, r.stdout.slice(0, 600));
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await waitFor(() => done({ pid }), 'the orphaned loop was ended', { ms: 10000 });
});

test('ASTF-168: a finished operation that left a process behind is named in the result of `run`, never silently, and the ticket continues', { skip: SKIP, timeout: 180000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'linger' } }]);
  const r = await bounded(dir, { startLauncher: unswept });
  assert.equal(r.out.tickets.T1, 'owner', JSON.stringify(r.out));
  assert.deepEqual(r.out.leftover_processes?.map((l) => [l.ticket, l.op]), [['T1', 'rtest:T1:drive:s1']], JSON.stringify(r.out));
});

test('ASTF-168: `list` names a dependent ticket of the wave that nothing was dispatched for yet', { skip: SKIP, timeout: 180000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }, { key: 'T2', deps: ['T1'] }]);
  for (const w of ['T1', 'T2']) { const wt = join(dir, 'wt', w); spawnSync('git', ['init', '-q'], { cwd: wt }); }
  await SUP.tick(opts(dir), worldDeps(dir));
  const repo = join(dir, 'wt', 'T2'), marker = join(dir, 'repo-marker');
  mkdirSync(join(repo, '.git', 'ai-skills', 'ship-ticket'), { recursive: true });
  writeFileSync(join(repo, '.git', 'ai-skills', 'ship-ticket', 'T1.supervised.json'), JSON.stringify({ wave_id: 'W-S', ticket: 'T1', run_id: 'run-T1', journal: journalFile(dir) }));
  const { runs } = listRuns({ repoRoot: repo });
  assert.deepEqual(runs.map((r) => [r.ticket, r.status]).filter(([k]) => k === 'T2'), [['T2', 'not_started']], JSON.stringify(runs));
  assert.ok(runs.find((r) => r.ticket === 'T2').resume.includes('--state-dir'), 'resumed on the journal that records it');
  const other = join(dir, 'other');
  mkdirSync(other);
  spawnSync('git', ['init', '-q'], { cwd: other });
  assert.deepEqual(listRuns({ repoRoot: other }).runs, [], 'another repository sees none of this wave');
});

test('ASTF-168: a hold that never clears is said once while `run` keeps waiting for it (no Block, no cancellation)', { skip: SKIP, timeout: 180000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'held' } }]);
  const notices = [];
  let now = 1e12, pauses = 0;
  const sleep = async () => {
    if (++pauses > 40) throw new Error('STILL_WAITING');
    now += 2 * 60 * 60_000; // longer than the longest pacing wait
    await waitFor(() => Object.values(journal(dir)?.ops ?? {}).every((o) => !o.pid || o.state === 'recorded' || done(o)), 'work ended', { ms: 5000 });
  };
  await assert.rejects(SUP.run(opts(dir), { ...worldDeps(dir, { now: () => now }), sleep, runPaceMs: 0, warn: (l) => notices.push(JSON.parse(l)) }), /STILL_WAITING/);
  assert.deepEqual(notices.map((n) => [n.notice, n.ticket, n.held]), [['long_hold', 'T1', 'admission']]);
  assert.deepEqual(journal(dir).blocked, {});
});

// ASTF-198: the ASTF-135 shape (`until grep …; do sleep …; done` left behind) at the launcher that owns it.
for (const [what, leader, ended] of [['the launcher leads its group', true, true], ['the launcher does not lead its group (nothing is provably its own)', false, false]])
  test(`ASTF-198: when ${what}, a polling loop a command left behind is ${ended ? 'ended' : 'left alone'}, and a process in a group of its own is never touched`, { skip: SKIP, timeout: 60000 }, async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup198-'))), f = (n) => join(dir, n), pids = [];
    t.after(() => { for (const p of pids) try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); });
    const script = `const { spawn } = require('node:child_process'), fs = require('node:fs');
      const loop = spawn('sh', ['-c', 'until grep -q "ok 1" never 2>/dev/null; do sleep 1; done'], { stdio: 'ignore' });
      const own = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true });
      fs.writeFileSync(${JSON.stringify(f('pids'))}, loop.pid + ' ' + own.pid); loop.unref(); own.unref(); console.log('ok');`;
    writeFileSync(f('prompt'), '');
    const child = startLauncher({ spec: { file: process.execPath, args: ['-e', script], shell: false, sweep: true }, cwd: dir, env: process.env,
      platform: leader ? process.platform : 'win32', // 'win32' only drops `detached`: the launcher stays in this test's group
      files: { promptFile: f('prompt'), outFile: f('out'), envelopeFile: f('env.json'), attemptId: 'a1' } });
    child.stdin.end(RELEASE);
    await new Promise((r) => child.on('exit', r));
    const [loop, own] = readFileSync(f('pids'), 'utf8').split(' ').map(Number);
    pids.push(loop, own);
    const envelope = JSON.parse(readFileSync(f('env.json'), 'utf8'));
    assert.equal(envelope.exit_code, 0);
    if (ended) { await waitFor(() => done({ pid: loop }), 'the loop was ended', { ms: 10000 }); assert.ok(envelope.swept_processes >= 1); }
    else { assert.equal(done({ pid: loop }), false); assert.equal(envelope.swept_processes, undefined); }
    assert.equal(done({ pid: own }), false, 'a process in its own group is not this operation\'s leftover to end');
  });

test('ASTF-198: a live operation that records nothing is reported once with what is running and what to do, is not cancelled for it, and independent tickets ship', { skip: SKIP, timeout: 180000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }, { key: 'T2' }]);
  const notices = [];
  let turn = 0; // CPU moves at every look: alive, and no confirmed stall
  await assert.rejects(bounded(dir, { waitQuietMs: 3 * 60_000, groupCpu: () => String(++turn), warn: (l) => notices.push(JSON.parse(l)) }, 14), /RUN_NEVER_ENDED/);
  const mine = notices.filter((n) => n.ticket === 'T1');
  assert.deepEqual(mine.map((n) => [n.notice, n.cause]), [['persistent_wait', 'quiet_operation']]);
  const drive = journal(dir).ops['rtest:T1:drive:s1'];
  assert.doesNotThrow(() => process.kill(-drive.pgid, 0), 'it was not ended');
  assert.ok(journal(dir).ship_ready.T2);
  assert.equal(SUP.operatorView(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')), journal(dir)).tickets.T1.persistent_wait.cause, 'quiet_operation');
});
