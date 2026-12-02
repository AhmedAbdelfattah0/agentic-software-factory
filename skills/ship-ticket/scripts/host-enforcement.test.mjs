/**
 * ASTF-129 (B06): host admission is removed at every entry point. No CPU count, free memory, memory estimate, memory pressure,
 * load, swap or heavy-slot reading vetoes a permitted operation; the host is not sampled before a heavy command. What still
 * makes work wait: config.width (the agreed slots), a genuine R/W or W/W ownership conflict, a durable lock, a duplicate
 * claim, and a claimer or holder whose identity cannot be proven.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init, drive } from './run-engine.mjs';
import { POSIX, fixture } from './engine-test-fixture.mjs';
import { claim, listClaims } from './host-claims.mjs';
import { run as hostAdmit } from './host-admit.mjs';

const POSIX_ONLY = POSIX ? false : 'POSIX process groups: on Windows every attempt ends in quiescence_unknown';
const SLOW_MS = 5000; // node a's run time after its first write: the window in which b must have started
/** A host that would refuse everything: one CPU, about 32 MB free. Ignored after B06; on 690fb03 it serialized dispatch. */
const STARVED_HOST = { cpus: () => [{}], freemem: () => 32 * 1024 ** 2, totalmem: () => 64 * 1024 ** 3, platform: 'darwin' };
const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'astf129-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const mtime = (fx, p) => statSync(join(fx.repo, p)).mtimeMs;
const types = (fx) => fx.readState().events.map(e => e.type);

/** Sets `name` to `value` for the rest of test `t`. */
function withEnv(t, name, value) {
  const saved = process.env[name];
  process.env[name] = value;
  t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
}

/** A host snapshot source that reports critical memory pressure and high load, and counts how often it is read. */
function pressuredHost() {
  let calls = 0;
  const snapshot = async () => {
    calls++;
    const s = (t) => ({ t_ms: t, pressure_level: 4, swap_used_kb100: 10240000 + t, load1: 64, load5: 64, load15: 64 });
    return { schema: 'ship-ticket-host-snapshot-v1', platform: 'darwin', cores: 1, now_ms: 2_001_000, samples: [s(1_980_000), s(2_000_000)], provider_errors: 3 };
  };
  return { snapshot, now: () => 2_001_000, calls: () => calls };
}

test('dispatch: under a starved host and the default env, two conflict-free nodes start together within width', { skip: POSIX_ONLY }, async (t) => {
  const fx = fixture(t, { config: { width: 2, memoryBudgetMb: undefined },
    nodes: [{ id: 'a', writes: ['src/a0.txt', 'src/a.txt'], estimatedMemoryMb: 60000 }, { id: 'b', writes: ['src/b.txt'], estimatedMemoryMb: 60000 }],
    behaviour: { a: { write: { 'src/a0.txt': 'a' }, delayMs: SLOW_MS }, b: { write: { 'src/b.txt': 'b' } } } });
  await init(fx.ctx());
  const r = await drive(fx.ctx({ admissionProbe: STARVED_HOST }));
  assert.deepEqual([r.nodes.a.state, r.nodes.b.state], ['done', 'done'], JSON.stringify(r.nodes));
  assert.ok(!types(fx).includes('ADMISSION_REFUSED'), `no admission refusal: ${types(fx)}`);
  const gap = mtime(fx, 'src/b.txt') - mtime(fx, 'src/a0.txt');
  assert.ok(gap < SLOW_MS - 500, `b started while a was still running (b wrote ${gap} ms after a's first write; a runs ${SLOW_MS} ms)`);
});

test('dispatch: legacy full-mode env, a tiny memory budget and huge estimates still start both; a conflicting writer waits', { skip: POSIX_ONLY }, async (t) => {
  withEnv(t, 'AI_SKILLS_HOST_ENFORCEMENT', 'full');
  const fx = fixture(t, { config: { width: 2, memoryBudgetMb: 1 },
    nodes: [{ id: 'a', writes: ['src/a0.txt', 'src/a.txt'], estimatedMemoryMb: 60000 }, { id: 'b', writes: ['src/b.txt'], estimatedMemoryMb: 60000 },
      { id: 'c', writes: ['src/a.txt', 'src/c.txt'], estimatedMemoryMb: 60000 }],
    behaviour: { a: { write: { 'src/a0.txt': 'a', 'src/a.txt': 'a' }, delayMs: SLOW_MS }, b: { write: { 'src/b.txt': 'b' } },
      c: { write: { 'src/c.txt': 'c', 'src/a.txt': 'c' } } } });
  await init(fx.ctx());
  const r = await drive(fx.ctx({ admissionProbe: STARVED_HOST }));
  assert.deepEqual(['a', 'b', 'c'].map(id => r.nodes[id].state), ['done', 'done', 'done'], JSON.stringify(r.nodes));
  assert.ok(!types(fx).includes('ADMISSION_REFUSED'), `no admission refusal: ${types(fx)}`);
  const start = mtime(fx, 'src/a0.txt');
  assert.ok(mtime(fx, 'src/b.txt') - start < SLOW_MS - 500, 'b started beside a: memory estimates and the budget veto nothing');
  assert.ok(mtime(fx, 'src/c.txt') - start >= SLOW_MS - 500, 'c (W/W on src/a.txt) waited for a to finish');
  assert.equal(readFileSync(join(fx.repo, 'src/a.txt'), 'utf8'), 'c', 'c ran after a, never beside it');
});

test('claim: critical pressure, high load, provider errors and the legacy full env admit, and the host is never sampled', { skip: process.platform === 'win32' ? 'POSIX host claims' : false }, async (t) => {
  withEnv(t, 'AI_SKILLS_HOST_ENFORCEMENT', 'full');
  const dir = tmp(t), h = pressuredHost();
  const a = await claim({ dir, opId: 'h1', cls: 'heavy', weight: 3, snapshot: h.snapshot, now: h.now, enforcement: 'full' });
  const b = await claim({ dir, opId: 'h2', cls: 'heavy', weight: 3, snapshot: h.snapshot, now: h.now, enforcement: 'full' });
  assert.equal(a.admit, true, `first heavy claim: ${a.reasons}`);
  assert.equal(b.admit, true, `second heavy claim beside it (no heavy-slot cap): ${b.reasons}`);
  assert.equal(h.calls(), 0, 'no host sampling before a heavy command');
  assert.deepEqual(listClaims(dir).map(x => x.id).sort(), ['h1', 'h2']);
});

test('claim: a genuine write conflict and a duplicate op id still hold', { skip: process.platform === 'win32' ? 'POSIX host claims' : false }, async (t) => {
  const dir = tmp(t), h = pressuredHost(), res = [{ resource: join(dir, 'shared'), mode: 'W' }];
  const first = await claim({ dir, opId: 'w1', cls: 'heavy', resources: res, snapshot: h.snapshot, now: h.now });
  const second = await claim({ dir, opId: 'w2', cls: 'light', resources: [{ resource: join(dir, 'shared'), mode: 'R' }], snapshot: h.snapshot, now: h.now });
  const dup = await claim({ dir, opId: 'w1', cls: 'heavy', snapshot: h.snapshot, now: h.now });
  assert.equal(first.admit, true, `${first.reasons}`);
  assert.deepEqual([second.admit, second.reasons], [false, ['held_resource']]);
  assert.deepEqual([dup.admit, dup.reasons], [false, ['claim_exists']]);
});

test('host-admit run: a heavy command under critical pressure and the full env starts without sampling (exit mirrored, claim released)', { skip: process.platform === 'win32' ? 'POSIX host claims' : false }, async (t) => {
  const dir = tmp(t), h = pressuredHost(), lines = [], ran = join(dir, 'ran');
  const env = { ...process.env, AI_SKILLS_HOST_ENFORCEMENT: 'full' };
  const r = await hostAdmit(['run', '--class', 'heavy', '--weight', '3', '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(ran)}, 'ran')`],
    { platform: 'darwin', snapshot: h.snapshot, now: h.now, dir, env, log: l => lines.push(l) });
  assert.equal(r.code, 0, JSON.stringify(lines));
  assert.ok(existsSync(ran), 'the command ran');
  assert.equal(h.calls(), 0, 'no host sampling before the heavy command');
  assert.deepEqual(listClaims(dir), [], 'the claim was released');
});

test('claim: an ambiguous holder (an unreadable claim record) still makes a resource claim wait, and stays charged', { skip: process.platform === 'win32' ? 'POSIX host claims' : false }, async (t) => {
  const dir = tmp(t);
  await claim({ dir, opId: 'seed', cls: 'light' }); // creates the store layout
  const { releaseClaim } = await import('./host-claims.mjs');
  await releaseClaim({ dir, opId: 'seed' });
  writeFileSync(join(dir, 'claims', 'mystery.json'), '{ not json');
  const w = await claim({ dir, opId: 'w', cls: 'heavy', resources: [{ resource: join(dir, 'shared'), mode: 'W' }] });
  assert.deepEqual([w.admit, w.reasons, w.unknown], [false, ['held_resource'], ['mystery']], 'the unknown owner may hold any resource');
  const plain = await claim({ dir, opId: 'p', cls: 'heavy', weight: 2 });
  assert.equal(plain.admit, true, `a heavy claim with no shared resource is not capped by the unknown holder's weight: ${plain.reasons}`);
  assert.equal(plain.occupancy, 1, 'the unknown holder is still charged as occupancy (reported, not enforced)');
});

test('host-admit: the advisory --class check is removed (usage error naming run), and nothing is sampled or claimed', async (t) => {
  const dir = tmp(t);
  for (const argv of [['--class', 'heavy'], ['--class', 'light'], ['--class', 'heavy', '--running', '1']]) {
    const r = await hostAdmit(argv, { platform: 'darwin', dir, env: { ...process.env, AI_SKILLS_HOST_ENFORCEMENT: 'full' } });
    assert.equal(r.code, 2, JSON.stringify(r.line));
    assert.equal(r.line.reason, 'usage');
    assert.match(r.line.note, /removed.*host-admit\.mjs run/);
  }
  assert.ok(!existsSync(join(dir, 'samples.jsonl')), 'no decision row: nothing was evaluated');
});
