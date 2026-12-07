/** ASTF-172 (BRD 22.4-22.8, V-09) and the ASTF-171 residuals, through `tick`/`run` with a stub `gh` on a PATH of its own. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, chmodSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tick, run } from './supervisor.mjs';
import { ghRunner } from './merge-ops.mjs';
import { authorizationFile } from './defect-report.mjs';
import { makeWorld, worldDeps, opts, journal, writeState, readState } from './supervisor.test-helper.mjs';
import { waitFor } from './test-wait.test-helper.mjs';

const SKIP = process.platform === 'win32' ? 'process groups and the durable launcher are POSIX here' : false;
const CANARIES = ['sk-live-CANARY123', '/home/canary-user/acme', 'ACME-CUSTOMER'];

const authorize = (home, record = { authorized: true, host: 'github.com', repo: 'AhmedAbdelfattah0/agentic-software-factory' }) => {
  mkdirSync(join(home, '.ai-skills-state'), { recursive: true });
  writeFileSync(authorizationFile(home), JSON.stringify(record));
};

/** A GitHub of one repository in `<bin>/github.json`; `offline` fails every call, `lose` creates and then loses the answer. */
const STUB = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const dir = __dirname, db = path.join(dir, 'github.json');
const G = JSON.parse(fs.readFileSync(db));
const a = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify(a) + '\\n');
const url = a.find((x) => x.startsWith('repos/'));
if (G.revoke && !a.includes('POST')) fs.rmSync(path.join(dir, '..', '.ai-skills-state', 'defect-reporting.json'), { force: true });
if (G.offline || a[0] !== 'api' || a[a.indexOf('--hostname') + 1] !== 'github.com' || !url || !url.startsWith('repos/AhmedAbdelfattah0/agentic-software-factory/issues')) process.exit(1);
const field = (n) => { const f = a.find((x) => x.startsWith(n + '=')); return f && f.slice(n.length + 1); };
const m = /issues\\/(\\d+)\\/comments/.exec(url);
let out;
if (a.includes('POST')) {
  if (m) { G.issues[m[1] - 1].comments.push({ body: field('body') }); out = {}; }
  else { G.issues.push({ number: G.issues.length + 1, title: field('title'), body: field('body'), comments: [] }); out = { number: G.issues.length }; }
  fs.writeFileSync(db, JSON.stringify(G));
  if (G.lose) { G.lose = false; fs.writeFileSync(db, JSON.stringify(G)); process.exit(1); }
} else { const page = Number(/[?&]page=(\\d+)/.exec(url)[1]); out = (m ? G.issues[m[1] - 1].comments : G.issues).slice((page - 1) * 100, page * 100); }
process.stdout.write(JSON.stringify(out));
`;

function world(t, tickets, options) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dr-')));
  t.after(() => { try { for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* none */ } rmSync(dir, { recursive: true, force: true }); });
  makeWorld(dir, tickets, options);
  authorize(dir);
  const bin = join(dir, 'ghbin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), STUB);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(bin, 'github.json'), JSON.stringify({ offline: true, issues: [] }));
  let now = Date.now();
  const github = (patch) => { const G = JSON.parse(readFileSync(join(bin, 'github.json'))); if (patch) writeFileSync(join(bin, 'github.json'), JSON.stringify({ ...G, ...patch })); return { ...G, ...patch }; };
  // the stub's directory is the whole PATH: the real gh is unreachable
  const deps = (over) => worldDeps(dir, { reportGh: ghRunner({ PATH: bin }), now: () => now, ...over });
  return { dir, github, deps, later: () => { now += 60 * 60 * 1000; }, calls: () => (existsSync(join(bin, 'calls.jsonl')) ? readFileSync(join(bin, 'calls.jsonl'), 'utf8') : '') };
}
const running = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const settled = (dir) => waitFor(() => Object.values(journal(dir)?.ops ?? {}).every((o) => o.state === 'recorded' || !o.pgid || (existsSync(o.files.envelope) && !running(o.pid))), 'ops finished');
async function ticks(w, n, over) { let r; for (let i = 0; i < n; i++) { await settled(w.dir); r = await tick(opts(w.dir), w.deps(over)); } await settled(w.dir); return r.out; }
async function until(w, over, done) { let out; for (let i = 0; i < 80; i++) { out = await ticks(w, 1, over); if (done(journal(w.dir))) return out; } assert.fail(`not reached: ${JSON.stringify([out.tickets, journal(w.dir).blocked, journal(w.dir).defects])}`); }
/** T1 hits the same Factory defect every time it is scheduled. */
const crashing = (w, over = {}) => { const base = w.deps(); return { next: async (x) => { if (x.key === 'T1') { const broken = null; return broken[CANARIES.join('|')]; } return base.next(x); }, ...over }; };
const only = (w) => Object.values(journal(w.dir).defects)[0];

test('V-09: the same fault twice with GitHub offline, then online: one sanitized issue, a comment for a later occurrence, the URL kept; work is never held', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }, { key: 'T2' }, { key: 'T3', phase: 'judgment' }]);
  const over = crashing(w);
  const offline = await until(w, over, (j) => j.blocked.T1 && j.ship_ready.T2);
  assert.deepEqual([only(w).tracking, only(w).occurrences, only(w).issue_url], ['pending', 2, null]);
  assert.equal(offline.factory_defects.length, 1);
  assert.equal(w.github().issues.length, 0);

  w.github({ offline: false });
  w.later();
  const out = await ticks(w, 3, over);
  const [issue, ...more] = w.github().issues;
  assert.equal(more.length, 0, 'one issue');
  assert.equal(out.factory_defects[0].issue_url, 'https://github.com/AhmedAbdelfattah0/agentic-software-factory/issues/1');
  assert.equal(only(w).tracking, 'filed');
  assert.match(issue.body, /Occurrences recorded by one run: 2/);
  for (const part of ['## Expected behavior', '## Actual behavior', '## Impact', '## Reproduction', '## Evidence', 'Not confirmed', '## Permanent remediation', '## Suggested acceptance criteria']) assert.ok(issue.body.includes(part), part);
  const sent = issue.title + issue.body + w.calls();
  for (const c of [...CANARIES, w.dir, tmpdir(), 'T1', 'T2', 'run-T', 'W-S', 'wt/']) assert.ok(!sent.includes(c), `${c} leaked`);

  // a second wave on the same host state meets the same defect: the issue is updated once, never duplicated
  const J = journal(w.dir);
  J.defects[only(w).id].occurrences = 3;
  writeFileSync(join(w.dir, 'journal', 'W-S', 'journal.json'), JSON.stringify(J));
  await ticks(w, 3, over);
  assert.equal(w.github().issues.length, 1);
  assert.equal(w.github().issues[0].comments.length, 1);
});

test('an answer lost after the issue was created: the next delivery adopts it', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }]);
  w.github({ offline: false, lose: true });
  await until(w, crashing(w), (j) => j.blocked.T1);
  assert.equal(only(w).issue_url, null);
  w.later();
  await ticks(w, 2, crashing(w));
  assert.equal(w.github().issues.length, 1);
  assert.equal(w.github().issues[0].comments.length, 0, 'its own evidence is not posted again');
  assert.match(only(w).issue_url, /\/issues\/1$/);
});

test('a supervisor killed right after the create adopts the issue on restart', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }]);
  const over = crashing(w);
  await until(w, over, (j) => j.blocked.T1);
  w.github({ offline: false });
  w.later();
  await assert.rejects(ticks(w, 1, { ...over, hooks: { boundary: async (b) => { if (b === 'after-issue-created') throw Object.assign(new Error('killed'), { simulatedCrash: true }); } } }), /killed/);
  assert.equal(only(w).issue_url, null);
  await ticks(w, 1, over);
  assert.equal(w.github().issues.length, 1);
  assert.match(only(w).issue_url, /\/issues\/1$/);
});

test('a dead end the Engine leaves no path out of is recorded and reported once; a project failure is not; the peer finishes', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }, { key: 'T2' }, { key: 'T3', phase: 'judgment' }]);
  const idle = join(w.dir, 'idle.cjs');
  writeFileSync(idle, "process.stdout.write(JSON.stringify({ schema: 'ship-ticket-engine-status-v1', outcome: 'running' }));");
  const base = w.deps();
  w.github({ offline: false });
  const over = { admitted: (argv) => (argv.includes('T1') ? { file: process.execPath, args: [idle], shell: false } : base.admitted(argv)) };
  await until(w, over, (j) => j.ship_ready.T2 && Object.keys(j.defects ?? {}).length);
  await ticks(w, 4, over);
  assert.deepEqual([only(w).code, only(w).confidence, only(w).occurrences, only(w).recovery], ['dead_end', 'confirmed', 1, 'task_parked']);
  assert.equal(journal(w.dir).blocked.T1, undefined);
  assert.equal(w.github().issues.length, 1);
});

test('a ready task the scheduler drops is a missed_schedule defect', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }]);
  const out = await ticks(w, 1, { planAdmissions: () => ({ admit: [], held: [], skips: {} }) });
  assert.equal(out.tickets.T1.parked, 'missed_schedule');
  assert.equal(only(w).code, 'missed_schedule');
});

test('an environmental failure is paced, then held until something changes; the peer finishes and a new run tries again', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }, { key: 'T2' }]);
  const base = w.deps();
  let calls = 0, broken = true;
  const over = { next: async (x) => { if (x.key === 'T1' && broken) { calls += 1; throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); } return base.next(x); } };
  await ticks(w, 2, over);
  await ticks(w, 3, over);
  assert.equal(calls, 2, 'the third attempt waits for its pace');
  w.later();
  const held = await ticks(w, 1, over);
  assert.equal(held.tickets.T1.parked, 'environment_unresolved');
  w.later();
  await ticks(w, 3, over);
  assert.equal(calls, 3, 'not retried while nothing changed');
  assert.equal(journal(w.dir).defects, undefined);
  assert.equal(journal(w.dir).environment.T1.cause, 'ECONNRESET');
  broken = false;
  writeState(w.dir, 'T1', { ...readState(w.dir, 'T1'), seq: readState(w.dir, 'T1').seq + 1 });
  await until(w, over, (j) => j.ship_ready.T1 && j.ship_ready.T2);
  assert.equal(journal(w.dir).environment.T1, undefined);
});

test('`run` ends with the unresolved cause instead of retrying forever', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }]);
  const r = await run(opts(w.dir), w.deps({ next: async () => { throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); }, now: () => { w.later(); return w.deps().now(); }, runPaceMs: 1, sleep: async () => {} }));
  assert.equal(r.out.outcome, 'stalled');
  assert.equal(r.out.reasons.T1.parked, 'environment_unresolved');
});

test('an environmental failure while settling a finished command is held too, not repeated every tick', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }]);
  await ticks(w, 1);
  let reads = 0;
  const base = w.deps();
  const over = { readState: (x) => base.readState(x), opResult: () => { reads += 1; throw Object.assign(new Error('x'), { code: 'EIO', syscall: 'read' }); } };
  await ticks(w, 3, over);
  w.later();
  await ticks(w, 1, over);
  w.later();
  const out = await ticks(w, 4, over);
  assert.equal(reads, 3);
  assert.equal(out.tickets.T1.parked, 'environment_unresolved');
});

test('a gate that answers success and records no decision is a dead end, not an endless relaunch', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }]);
  const silent = join(w.dir, 'silent.cjs');
  writeFileSync(silent, 'process.stdout.write(JSON.stringify({ ok: true }));');
  const over = { next: async () => ({ action: 'run', command: { cmd: 'gate red' } }), admitted: () => ({ file: process.execPath, args: [silent], shell: false }) };
  await until(w, over, (j) => Object.keys(j.defects ?? {}).length);
  assert.equal(only(w).code, 'dead_end');
  assert.equal(Object.values(journal(w.dir).ops).length, 2);
});

test('a signed-in gh is not permission: without the user\'s authorization for this repository nothing is sent and the report waits; once given it goes out', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }, { key: 'T2' }]);
  rmSync(authorizationFile(w.dir));
  w.github({ offline: false });
  const out = await until(w, crashing(w), (j) => j.blocked.T1 && j.ship_ready.T2);
  assert.match(out.defect_reporting, /unauthorized/);
  assert.equal(only(w).tracking, 'pending');
  authorize(w.dir, { authorized: true, host: 'github.com', repo: 'someone/else' });
  await ticks(w, 2, crashing(w));
  assert.equal(w.calls(), '', 'gh is never called');
  authorize(w.dir);
  await ticks(w, 1, crashing(w));
  assert.equal(w.github().issues.length, 1);
});

test('through `run`, a finished command that keeps failing to settle ends the run instead of looping; a task waiting for a slot is not a missed schedule', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }, { key: 'T2' }], { slots: 1 });
  const first = await ticks(w, 1);
  assert.equal(first.held.T2 !== undefined, true);
  assert.equal(journal(w.dir).defects, undefined);
  const r = await run(opts(w.dir), w.deps({ opResult: () => { throw Object.assign(new Error('x'), { code: 'EIO', syscall: 'read' }); }, now: () => { w.later(); return w.deps().now(); }, runPaceMs: 1, sleep: () => new Promise((r) => setTimeout(r, 100)) })); // the clock jumps hours: commands need real time to end
  assert.equal(r.out.reasons.T1.parked, 'environment_unresolved');
  assert.equal(journal(w.dir).defects, undefined);
});

test('authorization revoked while the lookup runs: nothing is written and the report stays pending', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }]);
  w.github({ offline: false, revoke: true });
  await until(w, crashing(w), (j) => j.blocked.T1);
  assert.equal(w.github().issues.length, 0);
  assert.equal(only(w).tracking, 'pending');
  assert.ok(!w.calls().includes('POST'));
});

test('two commands of one ticket that both fail to settle each reach the hold; neither resets the other', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }]);
  const J = () => journal(w.dir);
  const over = { opResult: () => { throw Object.assign(new Error('x'), { code: 'EIO', syscall: 'read' }); } };
  await ticks(w, 1);
  const doc = J(), [first] = Object.values(doc.ops);
  doc.ops['rtest:T1:drive:s1-b'] = { ...first, op_id: 'rtest:T1:drive:s1-b' };
  writeFileSync(join(w.dir, 'journal', 'W-S', 'journal.json'), JSON.stringify(doc));
  for (let i = 0; i < 4; i++) { await ticks(w, 2, over); w.later(); }
  assert.deepEqual(Object.values(J().environment).map((r) => r.count), [3, 3]);
});

test('a command that cannot be launched is held after the same few attempts, not retried every tick', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = world(t, [{ key: 'T1' }]);
  let launches = 0;
  const over = { startLauncher: () => { launches += 1; throw Object.assign(new Error('x'), { code: 'EAGAIN', syscall: 'spawn' }); } };
  let out;
  for (let i = 0; i < 6; i++) { out = await ticks(w, 2, over); w.later(); }
  assert.equal(out.tickets.T1.parked, 'environment_unresolved');
  const settledAt = launches;
  await ticks(w, 3, over);
  assert.equal(launches, settledAt);
  assert.ok(settledAt <= 4, `${settledAt} launches`);
});
