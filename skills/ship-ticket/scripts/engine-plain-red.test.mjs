/**
 * ASTF-152 (carried from ASTF-149, BRD 9.8, 21.6): `next` supplies no input specs, so RED must be reachable through exactly the
 * command it names. A plain-path pin (`redSpecs: ['spec/red.test.mjs']`) only bounded which files a MODEL-supplied spec list may
 * name, so the gate refused `next`'s command (`spec_unpinned`) and the ticket parked for good: an artificial deadlock (reproduced
 * on this branch before the fix). The decision: every pin is a named `{ file, name }`; a plain path is refused at preflight and init
 * (the plan is repaired BEFORE approval), and a named pin reaches accepted RED through the command `next` names.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture } from './engine-test-fixture.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const SPEC = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\ntest('fails on assertion', () => { assert.equal(existsSync('src/p.txt'), true); });\n`;
const TAP = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'spec/red.test.mjs'], format: 'tap' };
const world = (t, redSpecs) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { unit: TAP } },
    nodes: [{ id: 'r', writes: ['src/r.txt'], redSpecs }, { id: 'p', deps: ['r'], writes: ['src/p.txt'] }],
    behaviour: { r: { write: { 'src/r.txt': 'r1' } }, p: { write: { 'src/p.txt': 'p1' } } } });
  mkdirSync(join(fx.repo, 'spec'), { recursive: true });
  writeFileSync(join(fx.repo, 'spec', 'red.test.mjs'), SPEC);
  return fx;
};

test('a named pin reaches accepted RED through the command `next` names (no input specs)', { skip: POSIX ? false : 'POSIX process groups', timeout: 120000 }, (t) => {
  const fx = world(t, [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }]);
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  const f = join(fx.root, 'drive.json');
  writeFileSync(f, fx.cli('drive').stdout);
  const n = JSON.parse(spawnSync(process.execPath, [join(HERE, 'engine-accepted.mjs'), 'next', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--last', f], { encoding: 'utf8', env: fx.env }).stdout);
  assert.equal(n.command?.cmd, 'gate red', JSON.stringify(n));
  assert.equal(n.command.input.specs, undefined, 'next supplies no specs: that is the case under test');
  const r = fx.gate('red', n.command.input);
  assert.equal(r.status, 0, `the gate accepts the command next names: ${r.stdout}`);
  assert.ok(fx.readState().gates.red.r, 'accepted RED evidence is recorded for the node');
});

test('a plain-path pin is refused at init with the cause named (it could never reach RED without a model naming the spec)', { skip: POSIX ? false : 'POSIX process groups', timeout: 120000 }, (t) => {
  const fx = world(t, ['spec/red.test.mjs']);
  const r = fx.cli('init', { dag: fx.dagFile });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /dag_invalid.*redSpecs entry must be a named spec \{ file, name \}/);
  assert.equal(spawnSync(process.execPath, [join(HERE, 'run-engine.mjs'), 'status', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1'], { encoding: 'utf8', env: fx.env }).status !== 0, true, 'no run was created');
});
