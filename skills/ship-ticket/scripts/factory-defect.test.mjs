/** ASTF-171 (BRD 22.1-22.3, 22.7, 22.9; V-09): a Factory fault is told from a target failure and an environmental one. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, realpathSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tick, rcaViaEngine, deviateViaEngine } from './supervisor.mjs';
import { journalPaths, withJournal, readJournal } from './supervisor-journal.mjs';
import { cli } from './run-engine.mjs';
import { faultOf, diagnostic, stageOf } from './factory-defect.mjs';
import { makeWorld, worldDeps, opts, effects, journal } from './supervisor.test-helper.mjs';
import { waitFor } from './test-wait.test-helper.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKIP = process.platform === 'win32' ? 'process groups and the durable launcher are POSIX here' : false;
// seeded private markers: a credential, a source excerpt, a private path and branch, a customer name
const CANARIES = ['sk-live-CANARY123', 'const SECRET_SOURCE = 1', '/home/canary-user/acme', 'feat/CANARY-branch', 'ACME-CUSTOMER'];
const MESSAGE = CANARIES.join(' | ');

function world(t, tickets) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fd-')));
  t.after(() => { try { for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* none */ } rmSync(dir, { recursive: true, force: true }); });
  return makeWorld(dir, tickets).dir;
}
const running = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const settled = (dir) => waitFor(() => Object.values(journal(dir)?.ops ?? {}).every((o) => o.state === 'recorded' || !o.pgid || (existsSync(o.files.envelope) && !running(o.pid))), 'ops finished');
async function ticks(dir, n, over) { let r; for (let i = 0; i < n; i++) { await settled(dir); r = await tick(opts(dir), worldDeps(dir, over)); } await settled(dir); return r.out; }
/** Tick until `done(journal)`; the number of ticks a world needs depends on how fast its fake processes end. */
async function until(dir, over, done) { let out; for (let i = 0; i < 80; i++) { out = await ticks(dir, 1, over); if (done(journal(dir))) return out; } assert.fail(`not reached: ${JSON.stringify([out.tickets, journal(dir).blocked, journal(dir).defects])}`); }
const factorySource = () => createHash('sha256').update(readdirSync(HERE).filter((f) => f.endsWith('.mjs')).sort().map((f) => f + readFileSync(join(HERE, f), 'utf8')).join('\0')).digest('hex');
const noCanaries = (value) => { const s = JSON.stringify(value); for (const c of [...CANARIES, HERE, tmpdir(), 'run-T', 'wt/T']) assert.ok(!s.includes(c), `${c} leaked: ${s}`); };

test('two Factory faults are recorded once each, sanitized and pending; a target failure and an environmental fault are not; independent work continues', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }, { key: 'T2' }, { key: 'T3', phase: 'judgment' }, { key: 'T4' }, { key: 'T5' }]);
  const source = factorySource();
  const base = worldDeps(dir);
  let disk = 0;
  const over = {
    next: async (x) => {
      if (x.key === 'T1') { const broken = null; return broken[MESSAGE]; }
      if (x.key === 'T2') throw new ReferenceError(MESSAGE);
      if (x.key === 'T5' && disk++ === 0) throw Object.assign(new Error(MESSAGE), { code: 'ENOSPC', syscall: 'write' });
      return base.next(x);
    },
  };
  const first = await ticks(dir, 1, over);
  assert.equal(first.tickets.T1.parked, 'factory_fault', 'the first occurrence is retried, not Blocked');
  assert.equal(first.tickets.T5.parked, 'environment_fault');
  assert.deepEqual(first.factory_defects.map((d) => [d.confidence, d.tracking]), [['suspected', null], ['suspected', null]]);
  const out = await until(dir, over, (j) => j.blocked.T1 && j.blocked.T2 && j.ship_ready.T4 && j.ship_ready.T5);
  const J = journal(dir);
  const records = Object.values(J.defects);
  assert.deepEqual(records.map((d) => d.error).sort(), ['ReferenceError', 'TypeError']);
  for (const d of records) {
    assert.deepEqual([d.confidence, d.tracking, d.issue_url, d.occurrences, d.recovery, d.stage], ['confirmed', 'pending', null, 2, 'task_blocked', 'step']);
    assert.match(d.factory_version, /^[0-9a-f]{7,64}$/);
    assert.match(d.frames[0], /^factory-defect\.test\.mjs:\d+$/);
    assert.ok(d.node && d.platform);
  }
  noCanaries(records);
  noCanaries(out.factory_defects);
  assert.equal(J.blocked.T1.code, 'factory_defect');
  assert.equal(J.blocked.T2.code, 'factory_defect');
  noCanaries([J.blocked.T1, J.blocked.T2]);
  assert.equal(J.blocked.T3, undefined);
  assert.equal(J.blocked.T5, undefined);
  assert.ok(J.ship_ready.T4 && J.ship_ready.T5, `independent and recovered tasks finished: ${JSON.stringify(J.ship_ready)}`);
  assert.equal(factorySource(), source, 'the Factory never edits itself (BRD 22.3)');
});

test('an engine command that crashes in Factory code: relaunched once, then the task alone is Blocked with one record that keeps only allowlisted fields', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }, { key: 'T2' }]);
  const crash = join(dir, 'crash.cjs');
  const fault = { error: 'TypeError', frames: ['engine-gates.mjs:12', MESSAGE], factory_version: 'abc1234', node: '22.0.0', platform: 'linux', message: MESSAGE };
  writeFileSync(crash, `process.stdout.write(${JSON.stringify(JSON.stringify({ error: true, code: 'factory_fault', fault }))}); process.exit(1);`);
  const base = worldDeps(dir);
  const over = { admitted: (argv) => (argv.includes('T1') ? { file: process.execPath, args: [crash], shell: false } : base.admitted(argv)) };
  await until(dir, over, (j) => j.blocked.T1 && j.ship_ready.T2);
  const J = journal(dir);
  assert.equal(Object.values(J.ops).filter((o) => o.ticket === 'T1').length, 2, 'one safe relaunch, never a loop');
  const [d, ...more] = Object.values(J.defects);
  assert.equal(more.length, 0);
  assert.deepEqual([d.confidence, d.tracking, d.occurrences, d.stage, d.frames], ['confirmed', 'pending', 2, 'drive', ['engine-gates.mjs:12']]);
  noCanaries(d);
  assert.equal(J.blocked.T1.code, 'factory_defect');
  assert.ok(J.ship_ready.T2);
  assert.equal(effects(dir).filter((e) => e.ticket === 'T1').length, 0);
});

test('the engine CLI names its own crash; a coded refusal, an input error, a system error and project-code errors are not Factory faults', async () => {
  const r = await cli(null);
  assert.equal(r.code, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.code, 'factory_fault');
  assert.match(out.fault.frames[0], /^run-engine\.mjs:\d+$/);
  assert.equal(out.message, undefined);
  assert.deepEqual(diagnostic(out.fault), out.fault);
  assert.equal(faultOf(new Error('gate input: bad')), null);
  assert.equal(faultOf(new SyntaxError('Unexpected token')), null);
  assert.equal(faultOf(Object.assign(new TypeError('x'), { code: 'EACCES', syscall: 'open' })), null);
  assert.equal(faultOf(Object.assign(new TypeError('x'), { stack: 'TypeError: x\n    at run (/home/someone/project/src/a.mjs:1:1)' })), null);
});

test('an interruption right after a defect is written replays into the same single record and occurrence', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fd-j-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = journalPaths(dir, 'W');
  const d = diagnostic({ error: 'TypeError', frames: ['gate.mjs:1'], factory_version: 'abc1234', node: '22.0.0', platform: 'linux' });
  const record = (hooks) => withJournal(paths, 'W', (J) => J.fault('T1', d, 'drive', 'op-1'), { hooks });
  await assert.rejects(record({ boundary: async (b) => { if (b === 'after-fault') throw new Error('killed'); } }), /killed/);
  await record();
  const J = readJournal(paths, 'W');
  assert.deepEqual(Object.values(J.defects).map((r) => [r.id, r.occurrences, r.confidence]), [[d.id, 1, 'suspected']]);
});

test('a message shaped like a stack frame leaks nothing; two faults of one file stay two defects; coded refusals are not faults; unit ids never reach a stage', () => {
  const quoted = faultOf(new TypeError(`bad value\n    at x (${join(HERE, 'PRIVATE-CUSTOMER.mjs')}:42:1)\n    at y (${join(HERE, 'gate.mjs')}:7:1)`));
  assert.ok(quoted.frames.every((f) => f.startsWith('factory-defect.test.mjs:')), JSON.stringify(quoted));
  const a = faultOf(new TypeError('a'));
  const b = faultOf(new TypeError('b')); // a different source line of the same file
  assert.notEqual(a.id, b.id);
  assert.equal(faultOf(Object.assign(new TypeError('x'), { code: 'readiness_input_invalid' })), null);
  assert.equal(diagnostic({ error: 'TypeError', frames: ['PRIVATE-CUSTOMER.mjs:42'] }), null);
  const forged = diagnostic({ error: 'TypeError', frames: ['gate.mjs:1'], factory_version: 'PRIVATE', node: 'PRIVATE', platform: 'PRIVATE' });
  assert.ok(!JSON.stringify(forged).includes('PRIVATE'), JSON.stringify(forged));
  assert.equal(stageOf('gate.unit-review'), 'gate.unit-review');
  assert.equal(stageOf('review.unit:ACME-CUSTOMER'), 'engine');
});

test('a repeat is counted and its task Blocked in one commit', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fd-j2-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = journalPaths(dir, 'W');
  const d = diagnostic({ error: 'TypeError', frames: ['gate.mjs:1'] });
  const record = (key, hooks) => withJournal(paths, 'W', (J) => J.fault('T1', d, 'drive', key, { code: 'factory_defect' }), { hooks });
  await record('op-1');
  await assert.rejects(record('op-2', { boundary: async (b) => { if (b === 'after-fault') throw new Error('killed'); } }), /killed/);
  assert.equal(readJournal(paths, 'W').blocked.T1.code, 'factory_defect');
});

test('a synchronous engine call that crashed hands its diagnostic on instead of reading as a refusal', async () => {
  const fault = { error: 'TypeError', frames: ['gate.mjs:1'] };
  const run = () => ({ status: 1, stdout: JSON.stringify({ error: true, code: 'factory_fault', fault }), stderr: '' });
  const t = { worktree: tmpdir(), key: 'T1', run_id: 'run-1' };
  await assert.rejects(rcaViaEngine(t, {}, { run }), (e) => e.fault?.frames[0] === 'gate.mjs:1');
  assert.throws(() => deviateViaEngine(t, {}, { run }), (e) => e.fault?.frames[0] === 'gate.mjs:1');
});
