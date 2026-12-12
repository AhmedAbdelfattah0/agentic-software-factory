/**
 * ASTF-212 (owner decision 4): no arbitrary limits on parallel execution, observed at the engine DRIVE level.
 *   - config.width omitted: every ready, non-conflicting node runs at once; a declared write conflict still serializes.
 *   - config.width N explicit: N is enforced.
 *   - a spawn that fails with EMFILE/EAGAIN (no pid, no stdin) is an infra retry, never a crash.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nativeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fixture, POSIX } from './engine-test-fixture.mjs';

const span = (a) => [Date.parse(a.started_at), Date.parse(a.envelope.ended_at)];
const overlap = (x, y) => x[0] < y[1] && y[0] < x[1];
const spans = (fx) => Object.fromEntries(fx.readState().attempts.filter(a => a.kind === 'node' && a.envelope).map(a => [a.node, span(a)]));
const NODES = ['a', 'b', 'c'].map(id => ({ id, writes: [`src/${id}.txt`] })).concat([{ id: 'd', writes: ['src/c.txt'] }]);
const behaviour = Object.fromEntries(NODES.map(n => [n.id, { delayMs: 700, write: { [n.writes[0]]: n.id } }]));

test('ASTF-212: no config.width overlaps independent nodes and still serializes a declared write conflict', { skip: !POSIX }, async (t) => {
  const fx = fixture(t, { commit: true, config: { width: undefined }, nodes: NODES, behaviour });
  await (await fx.engine()).init(fx.ctx());
  assert.equal('width' in fx.readState().config, false, 'init adds no default width');
  await (await fx.engine()).drive(fx.ctx());
  const s = spans(fx);
  assert.ok(overlap(s.a, s.b) && overlap(s.b, s.c) && overlap(s.a, s.c), `a, b and c ran together: ${JSON.stringify(s)}`);
  assert.ok(!overlap(s.c, s.d), `d writes c's path and ran after it: ${JSON.stringify(s)}`);
});

test('ASTF-212: an explicit config.width is enforced', { skip: !POSIX }, async (t) => {
  const fx = fixture(t, { commit: true, config: { width: 1 }, nodes: NODES.slice(0, 3), behaviour });
  await (await fx.engine()).init(fx.ctx());
  await (await fx.engine()).drive(fx.ctx());
  const s = spans(fx);
  assert.ok(!overlap(s.a, s.b) && !overlap(s.b, s.c) && !overlap(s.a, s.c), `width 1 serializes: ${JSON.stringify(s)}`);
});

test('ASTF-212: a spawn that returns no pid and no stdin (EMFILE) is an infra retry, not a crash', { skip: !POSIX }, async (t) => {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { write: { 'src/a.txt': 'a' } } } });
  await (await fx.engine()).init(fx.ctx());
  let calls = 0;
  const spawn = () => { calls++; const e = new EventEmitter(); setImmediate(() => e.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' }))); return e; };
  await (await fx.engine()).drive(fx.ctx({ spawn }));
  assert.ok(calls >= 1);
  const types = fx.readState().events.map(e => e.type);
  assert.ok(types.includes('INFRA_RETRY'), JSON.stringify(types));
});

test('ASTF-215: launcher recovery does not exhaust recovery from a later provider failure', { skip: !POSIX }, async (t) => {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { exit: 1 } } });
  const engine = await fx.engine();
  await engine.init(fx.ctx());
  let calls = 0;
  const spawn = (...args) => {
    if (++calls > 1) return nativeSpawn(...args);
    const e = new EventEmitter();
    setImmediate(() => e.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })));
    return e;
  };
  const out = await engine.drive(fx.ctx({ spawn }));
  assert.equal(out.nodes.a.state, 'failed', 'the repeated provider error returns for diagnosis');
  assert.equal(fx.runs('a').length, 2, 'the provider was retried after launcher recovery');
  assert.deepEqual(fx.readState().events.filter(e => e.type === 'INFRA_RETRY').map(e => e.cause), ['launcher_spawn_failed', 'provider_error']);
});

test('ASTF-212: a runner spawned after descriptors are used up (no pid, no stdin) hits the launcher-failed-to-spawn error, not a TypeError', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { gateRunner } = await import('./engine-io.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'no-pid-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spawnFn = () => { const e = new EventEmitter(); setImmediate(() => e.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' }))); return e; };
  const run = gateRunner({ repoRoot: dir, dir, platform: 'linux', env: {}, toSpec: (cmd, args) => ({ cmd, args }), alive: () => false, spawnFn });
  await assert.rejects(run({ attempt_id: 'a1', command: { cmd: 'x', args: [] } }), /runner launcher failed to spawn/);
});
