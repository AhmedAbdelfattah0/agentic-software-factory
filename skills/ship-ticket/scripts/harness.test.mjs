import test from 'node:test';
import assert from 'node:assert/strict';
import { schedule, routeModel, validateNodes, resourceSnapshot, availableMemoryBytes, memoryEstimate, darwinAvailableBytes } from './harness.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const node = (id, extras = {}) => ({ id, ...extras });
const run = (phase, nodes, maxConcurrency = 4) => schedule({ phase, nodes, maxConcurrency });

test('PLAN is protected and cannot be scheduled or routed', () => {
  assert.throws(() => run('PLAN', []), /PLAN is protected/);
  assert.throws(() => routeModel('PLAN', node('a')), /PLAN model selection/);
});
test('dispatches disjoint ready nodes in same wave', () => {
  const result = run('BUILD', [node('a', { writes: ['frontend'] }), node('b', { writes: ['backend'] }), node('c', { deps: ['a', 'b'] })]);
  assert.deepEqual(result.waves.map(w => w.nodes.map(n => n.id)), [['a', 'b'], ['c']]);
});
test('serializes write/write and write/read collisions', () => {
  const result = run('BUILD', [node('a', { writes: ['src'] }), node('b', { writes: ['src/app'] }),
    node('c', { reads: ['src/file.ts'] })]);
  assert.deepEqual(result.waves.map(w => w.nodes.map(n => n.id)), [['a'], ['b', 'c']]);
});
test('serializes exclusive runtime resources and honors width', () => {
  const result = run('PROVE', [node('a', { resources: ['db:integration'] }), node('b', { resources: ['db:integration'] }),
    node('c'), node('d')], 2);
  assert.deepEqual(result.waves.map(w => w.nodes.map(n => n.id)), [['a', 'c'], ['b', 'd']]);
});
test('rejects cycles, unknown deps and unsafe paths', () => {
  assert.throws(() => run('BUILD', [node('a', { deps: ['b'] }), node('b', { deps: ['a'] })]), /cycle/);
  assert.throws(() => run('BUILD', [node('a', { deps: ['missing'] })]), /unknown dependency/);
  assert.throws(() => run('BUILD', [node('a', { writes: ['../escape'] })]), /repository-relative/);
  assert.throws(() => run('BUILD', [node('a', { writes: ['/tmp/escape'] })]), /repository-relative/);
  assert.throws(() => run('BUILD', [node('a', { resources: ['docker'] })]), /resources must use/);
});
test('preserves strong review and security-sensitive tiers', () => {
  assert.equal(routeModel('REVIEW', node('review', { complexity: 'low', model: 'economy', risk: [] })), 'strong');
  assert.equal(routeModel('BUILD', node('auth', { complexity: 'low', risk: ['auth'], model: 'economy' })), 'strong');
  assert.equal(routeModel('BUILD', node('simple', { complexity: 'low', risk: [] })), 'economy');
  assert.equal(routeModel('BUILD', node('complex', { complexity: 'high', risk: [] })), 'strong');
  assert.equal(routeModel('BUILD', node('medium', { risk: [] })), 'inherit', 'no implicit downgrade');
  assert.equal(routeModel('PROVE', node('prove', { risk: [] })), 'inherit', 'PROVE is not silently economy');
});
test('resource probe emits numeric host snapshot without secrets', () => {
  const snap = resourceSnapshot();
  assert.ok(snap.total_memory_bytes > 0);
  assert.ok(snap.cpu_count >= 1);
  assert.equal(snap.schema, 'ship-ticket-harness-resources-v1');
  assert.equal(JSON.stringify(snap).includes('token'), false);
});
test('input is not mutated', () => {
  const input = { phase: 'BUILD', nodes: [node('a', { writes: ['src'] })] };
  validateNodes(input);
  schedule(input);
  assert.deepEqual(input, { phase: 'BUILD', nodes: [node('a', { writes: ['src'] })] });
});

test('ASTF-129: memory estimates and a legacy memory budget never shape or refuse a schedule', () => {
  const nodes = [node('a', { estimatedMemoryMb: 700 }), node('b', { estimatedMemoryMb: 600 }), node('c', { estimatedMemoryMb: 999999 })];
  for (const memoryBudgetMb of [undefined, 1, 100, 'auto']) {
    const r = schedule({ phase: 'BUILD', memoryBudgetMb, maxConcurrency: 3, nodes });
    assert.deepEqual(r.waves.map(w => w.nodes.map(n => n.id)), [['a', 'b', 'c']], `budget ${memoryBudgetMb}: width alone bounds the wave`);
    assert.equal(r.waves[0].estimated_memory_mb, 700 + 600 + 999999, 'the estimate is reported, never enforced');
    for (const gone of ['memory_budget_mb', 'memory_budget_source', 'memory_safety']) assert.equal(gone in r, false, gone);
    assert.equal('requires_admission' in r.waves[0], false);
  }
});

const GB = 1024 * 1024 * 1024;
const probe = (free, total = 16 * GB, extra = {}) => ({ freemem: () => free, totalmem: () => total,
  availableMemory: () => NaN, constrainedMemory: () => 0, cpus: () => new Array(4).fill({}), ...extra });

test('memory observation respects a cgroup limit (resources report only)', () => {
  assert.equal(availableMemoryBytes(probe(8 * GB, 16 * GB, { constrainedMemory: () => 2 * GB, cgroupUsage: () => 1.5 * GB })), 0.5 * GB,
    'a cgroup limit counts only after subtracting its usage (CX-12)');
  assert.deepEqual(memoryEstimate(probe(8 * GB, 16 * GB, { constrainedMemory: () => 2 * GB, cgroupUsage: () => null })),
    { bytes: 8 * GB, verified: false });
});

test('ASTF-129: the harness CLI has no admit command', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'in.json');
  writeFileSync(input, JSON.stringify({ phase: 'BUILD', estimatedMemoryMb: 999999, members: 32 }));
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./harness.mjs', import.meta.url)), 'admit', input], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Usage: harness\.mjs resources \| schedule <input\.json>$/m);
});

test('group prefix makes wave IDs unique across phases of one run', () => {
  const b = schedule({ phase: 'BUILD', groupPrefix: 'run-1', nodes: [node('a')] });
  const p = schedule({ phase: 'PROVE', groupPrefix: 'run-1', nodes: [node('a')] });
  const b2 = schedule({ phase: 'BUILD', groupPrefix: 'run-1', nodes: [node('a')] });
  assert.notEqual(b.waves[0].parallel_group, p.waves[0].parallel_group);
  assert.notEqual(b.waves[0].parallel_group, b2.waves[0].parallel_group, 'repeated BUILD scheduling stays unique (CX-13)');
  assert.equal(b.group_ids_unique, true);
  assert.throws(() => schedule({ phase: 'BUILD', groupPrefix: 'bad prefix', nodes: [] }), /groupPrefix/);
});

test('CLI entrypoint actually runs (portable detection, real subprocess)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'in.json');
  writeFileSync(input, JSON.stringify({ phase: 'BUILD', groupPrefix: 'r1', nodes: [node('a')] }));
  const script = fileURLToPath(new URL('./harness.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [script, 'schedule', input], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).waves[0].parallel_group, /^r1-build-[0-9a-f]{8}-wave-1$/);
  const planInput = join(dir, 'plan.json');
  writeFileSync(planInput, JSON.stringify({ phase: 'PLAN', nodes: [node('a')] }));
  const plan = spawnSync(process.execPath, [script, 'schedule', planInput], { encoding: 'utf8' });
  assert.equal(plan.status, 1);
  assert.match(plan.stderr, /PLAN is protected/);
});

test('macOS observation counts reclaimable pages, not only free pages (live-run regression)', () => {
  const vm = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                                    44035.\n'
    + 'Pages active:                                 504982.\nPages inactive:                               495583.\n'
    + 'Pages speculative:                              8521.\nPages throttled:                                   0.\n'
    + 'Pages wired down:                             188958.\nPages purgeable:                               11121.\n';
  assert.equal(darwinAvailableBytes(vm), (44035 + 495583 + 8521 + 11121) * 16384);
  assert.equal(darwinAvailableBytes('garbage'), null);
  // Live comparison only when vm_stat actually answered; a failed or unparseable read skips it.
  const live = process.platform === 'darwin'
    ? darwinAvailableBytes(spawnSync('vm_stat', [], { encoding: 'utf8', timeout: 5000 }).stdout ?? '') : null;
  if (live !== null) {
    const snap = resourceSnapshot();
    assert.ok(snap.os_available_bytes > snap.free_memory_bytes);
    // Two live vm_stat reads drift slightly; the regression was a ~10x gap.
    assert.ok(Math.abs(snap.available_memory_bytes - snap.os_available_bytes) < snap.os_available_bytes * 0.1,
      'free-pages-only availableMemory() is not consulted off Linux');
  }
});

test('CodeRabbit PR34: drive-qualified paths are rejected', () => {
  assert.throws(() => run('BUILD', [node('a', { writes: ['C:/work/file.ts'] })]), /repository-relative/);
  assert.throws(() => run('BUILD', [node('a', { reads: ['c:file.ts'] })]), /repository-relative/);
});
test('CodeRabbit PR34: write collisions are case-insensitive', () => {
  const r = run('BUILD', [node('a', { writes: ['Src/file.ts'] }), node('b', { writes: ['src/file.ts'] })]);
  assert.deepEqual(r.waves.map(w => w.nodes.map(n => n.id)), [['a'], ['b']]);
  const r2 = run('BUILD', [node('a', { writes: ['SRC'] }), node('b', { reads: ['src/x.ts'] })]);
  assert.equal(r2.waves.length, 2);
});
test('CodeRabbit PR34: risk vocabulary is closed and model tier validated in routeModel', () => {
  assert.throws(() => run('BUILD', [node('a', { risk: ['credential-exposure'] })]), /unknown risk label/);
  assert.throws(() => routeModel('BUILD', { id: 'a', complexity: 'low', risk: ['credential-exposure'] }), /unknown risk label/);
  assert.equal(routeModel('BUILD', { id: 'a', complexity: 'low', risk: ['auth'] }), 'strong');
  assert.throws(() => routeModel('BUILD', { id: 'a', model: 'premium', complexity: 'low' }), /invalid model tier/);
  assert.equal(routeModel('BUILD', { id: 'a', model: 'balanced' }), 'balanced');
});
test('CodeRabbit PR34: groupPrefix accepts a 128-char run ID; scheduleId cannot be supplied', () => {
  const id = 'r' + 'x'.repeat(127);
  const r = schedule({ phase: 'BUILD', nodes: [node('a')], groupPrefix: id });
  assert.ok(r.waves[0].parallel_group.startsWith(id + '-build-'));
  assert.throws(() => schedule({ phase: 'BUILD', nodes: [node('a')], groupPrefix: 'run', scheduleId: 'fixed' }), /cannot be supplied/);
  const a = schedule({ phase: 'BUILD', nodes: [node('a')], groupPrefix: 'run' });
  const b = schedule({ phase: 'BUILD', nodes: [node('a')], groupPrefix: 'run' });
  assert.notEqual(a.waves[0].parallel_group, b.waves[0].parallel_group);
});

test('concurrency risk routes to strong, including REPAIR; REPAIR routes like BUILD otherwise', () => {
  assert.equal(routeModel('BUILD', { id: 'a', complexity: 'low', risk: ['concurrency'] }), 'strong');
  assert.equal(routeModel('REPAIR', { id: 'a', complexity: 'low', risk: ['concurrency'] }), 'strong');
  assert.equal(routeModel('REPAIR', { id: 'a', complexity: 'low' }), 'economy');
  assert.equal(routeModel('REPAIR', { id: 'a' }), 'inherit');
});

test('ASTF-212: an omitted width is no limit (every ready, non-conflicting node), an explicit width N is honored, any positive integer is valid', () => {
  const nodes = ['a', 'b', 'c', 'd'].map(id => node(id));
  assert.equal(schedule({ phase: 'BUILD', nodes }).max_concurrency, 4);
  assert.deepEqual(schedule({ phase: 'BUILD', nodes }).waves.map(w => w.nodes.length), [4]);
  assert.deepEqual(schedule({ phase: 'BUILD', nodes, maxConcurrency: 3 }).waves.map(w => w.nodes.length), [3, 1]);
  const many = Array.from({ length: 40 }, (_, i) => node('n' + i));
  assert.deepEqual(schedule({ phase: 'BUILD', nodes: many }).waves.map(w => w.nodes.length), [40], 'no ceiling of 32');
  assert.deepEqual(schedule({ phase: 'BUILD', nodes: many, maxConcurrency: 33 }).waves.map(w => w.nodes.length), [33, 7]);
  assert.throws(() => schedule({ phase: 'BUILD', nodes, maxConcurrency: 0 }), /positive integer/);
  assert.doesNotMatch(schedule.toString(), /cpus\(/, 'schedule() never reads the CPU count');
});

test('ASTF-138: task severity routes independently of complexity; unknown severity is refused', () => {
  // ASTF-139 (BRD 4.3): severity routes by ROLE; the strongest tier is not assigned to every operation of an ELEVATED task.
  assert.equal(routeModel('BUILD', { id: 'a', complexity: 'low', risk: [], severity: 'ELEVATED' }), 'inherit', 'a tiny sensitive implementation is never economy, yet not strong either');
  assert.equal(routeModel('BUILD', { id: 'a', complexity: 'low', risk: [], severity: 'STANDARD' }), 'economy', 'low severity and low complexity stay economy');
  assert.equal(routeModel('BUILD', { id: 'a', complexity: 'medium', risk: [], severity: 'ELEVATED' }), 'inherit', 'implementation follows complexity');
  assert.equal(routeModel('BUILD', { id: 'a', complexity: 'high', risk: [], severity: 'ELEVATED' }), 'strong', 'high complexity still routes strong');
  assert.equal(routeModel('PROVE', { id: 'a', complexity: 'low', risk: [], severity: 'ELEVATED' }), 'strong', 'assurance roles go up');
  assert.equal(routeModel('REPAIR', { id: 'a', complexity: 'low', risk: [], severity: 'ELEVATED', model: 'economy' }), 'strong', 'a requested tier never wins over severity for repair');
  assert.equal(routeModel('SHIP', { id: 'a', complexity: 'low', risk: [], severity: 'ELEVATED' }), 'inherit');
  assert.equal(routeModel('BUILD', { id: 'a', complexity: 'low', risk: ['auth'], severity: 'ELEVATED' }), 'strong', 'a risk label still forces strong');
  assert.throws(() => routeModel('BUILD', { id: 'a', severity: 'HIGH' }), /severity must be/);
  assert.throws(() => run('BUILD', [node('a', { severity: 'HIGH' })]), /severity must be/);
});

test('ASTF-212: there is no node-count ceiling; a schedule above 100 nodes is valid', () => {
  const many = Array.from({ length: 150 }, (_, i) => node('n' + i));
  assert.deepEqual(schedule({ phase: 'BUILD', nodes: many }).waves.map(w => w.nodes.length), [150]);
  assert.deepEqual(schedule({ phase: 'BUILD', nodes: many, maxConcurrency: 100 }).waves.map(w => w.nodes.length), [100, 50]);
});
