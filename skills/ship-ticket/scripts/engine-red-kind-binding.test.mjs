/**
 * ASTF-184 (B60, BRD 9.7, 10.4, 14.4, 14.8; reconciliation probe H2): accepted RED satisfies a *-spec risk-evidence
 * kind only when a named redSpecs entry of that kind and file was accepted. An unrelated accepted RED that merely
 * names the same file (no kind, or another kind) does not.
 *
 *   K1  H2: an accepted RED of kind-less specs in the file -> both payments kinds stay missing_risk_evidence.
 *   K2  a spec of one kind satisfies only that kind; the other stays missing.
 *   K3  both kinds, each a named spec in the file, accepted -> no missing_risk_evidence; a spec rewritten to pass
 *       afterwards (stale RED, invalidated) -> missing again.
 *   K4  an unknown `kind` on a redSpecs entry is refused at init (fail closed).
 *   K6  stale RED: a kinded spec rewritten to pass after its dependent finished loses the kind credit (ASTF-184 acceptance:
 *       stale-candidate evidence refused); K7 a legitimately strengthened spec (still failing at the base) regains it with one gate red.
 *   K5  gate input cannot claim a kind: a plain-path pin plus input specs carrying `kind` earns nothing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture } from './engine-test-fixture.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment';
const SPEC = 'spec/x.test.mjs';
const TAP = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', SPEC], format: 'tap' };
const two = (pass) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\n`
  + `test('failure', () => { assert.ok(${pass}); });\ntest('replay', () => { assert.ok(${pass}); });\n`;
const KINDS = ['failure-path-spec', 'idempotency-spec'];
const evidence = KINDS.map(kind => ({ kind, path: SPEC }));

function run(t, redSpecs, { init = true } = {}) {
  const fx = fixture(t, { commit: true, config: { width: 1, riskLabels: ['payments'], testCommands: { unit: TAP } },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs }], behaviour: { api: { write: { [SPEC]: two('false') } } } });
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: fx.repo, encoding: 'utf8' });
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  const r = fx.cli('init', { dag: fx.dagFile });
  if (!init) return r;
  assert.equal(r.status, 0, 'init');
  assert.equal(fx.cli('drive').status, 0, 'drive');
  assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted');
  return fx;
}
const missing = (fx) => fx.gate('ship-ready', { risk_evidence: evidence }).out?.missing ?? [];

test('K1 H2: an accepted RED of kind-less specs in the file satisfies neither payments kind', { skip: WIN_SKIP }, (t) => {
  const fx = run(t, [{ file: SPEC, name: 'failure' }, { file: SPEC, name: 'replay' }]);
  assert.deepEqual(missing(fx), KINDS);
});

test('K2 a spec of one kind satisfies only that kind', { skip: WIN_SKIP }, (t) => {
  const fx = run(t, [{ file: SPEC, name: 'failure', kind: 'failure-path-spec' }, { file: SPEC, name: 'replay' }]);
  assert.deepEqual(missing(fx), ['idempotency-spec']);
});

test('K3 each kind a named accepted spec passes; a stale (rewritten) RED is refused again', { skip: WIN_SKIP }, (t) => {
  const fx = run(t, [{ file: SPEC, name: 'failure', kind: 'failure-path-spec' }, { file: SPEC, name: 'replay', kind: 'idempotency-spec' }]);
  assert.deepEqual(missing(fx), []);
  writeFileSync(join(fx.repo, SPEC), two('true'));
  const r = fx.gate('ship-ready', { risk_evidence: evidence });
  assert.ok(r.out?.reasons?.includes('red_missing'), JSON.stringify(r.out));
  assert.deepEqual(r.out?.missing, KINDS);
});

test('K4 an unknown kind on a redSpecs entry is refused at init', { skip: WIN_SKIP }, (t) => {
  const r = run(t, [{ file: SPEC, name: 'failure', kind: 'whatever-spec' }], { init: false });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /redSpecs kind must be one of/);
});

test('K5 a plain-path pin plus input specs that claim kinds earns no kind credit', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { width: 1, riskLabels: ['payments'], testCommands: { unit: TAP } },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: [SPEC] }], behaviour: { api: { write: { [SPEC]: two('false') } } } });
  spawnSync('git', ['add', '-A'], { cwd: fx.repo });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture base'], { cwd: fx.repo });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0, 'init');
  assert.equal(fx.cli('drive').status, 0, 'drive');
  const specs = [{ file: SPEC, name: 'failure', kind: 'failure-path-spec' }, { file: SPEC, name: 'replay', kind: 'idempotency-spec' }];
  assert.equal(fx.gate('red', { node: 'api', command: 'unit', specs }).out?.code, 'red_accepted');
  assert.deepEqual(missing(fx), KINDS);
});

/** A kinded RED node with a finished dependent: the case leafRedRefusal does not judge (the node is consumed). */
function consumed(t) {
  const fx = fixture(t, { commit: true, config: { width: 1, riskLabels: ['payments'], testCommands: { unit: TAP } },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: [{ file: SPEC, name: 'failure', kind: 'failure-path-spec' }, { file: SPEC, name: 'replay', kind: 'idempotency-spec' }] },
      { id: 'impl', deps: ['api'], writes: ['src'] }],
    behaviour: { api: { write: { [SPEC]: two('false') } }, impl: { write: { 'src/impl.txt': 'done' } } } });
  spawnSync('git', ['add', '-A'], { cwd: fx.repo });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture base'], { cwd: fx.repo });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0, 'init');
  assert.equal(fx.cli('drive').status, 0, 'drive');
  assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted');
  assert.equal(fx.cli('drive').status, 0, 'drive impl');
  assert.deepEqual(missing(fx), [], 'credited before the rewrite');
  return fx;
}

test('K6 a kinded spec rewritten to pass after its dependent finished no longer earns the kind', { skip: WIN_SKIP }, (t) => {
  const fx = consumed(t);
  writeFileSync(join(fx.repo, SPEC), two('true'));
  const r = fx.gate('ship-ready', { risk_evidence: evidence });
  assert.deepEqual(r.out?.missing, KINDS, JSON.stringify(r.out));
  assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'spec_not_failing', 'a weakened spec cannot re-earn RED');
});

test('K7 a strengthened spec (still failing at the base) regains the kind after one gate red', { skip: WIN_SKIP }, (t) => {
  const fx = consumed(t);
  writeFileSync(join(fx.repo, SPEC), two('false') + `test('extra', () => { assert.ok(false); });\n`);
  assert.deepEqual(fx.gate('ship-ready', { risk_evidence: evidence }).out?.missing, KINDS);
  assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted');
  assert.deepEqual(missing(fx), []);
});
