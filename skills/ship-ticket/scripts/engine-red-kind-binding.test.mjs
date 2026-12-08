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
 *   K6  stale RED: a kinded spec rewritten after its dependent finished loses the kind credit (acceptance: stale evidence
 *       refused); restoring the RED-verified bytes restores it. A strengthened spec needs a new RED (a succession run's base-tree RED).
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

/** A LEAF whose specs fail until `../green` exists (outside the repository): RED sees them failing, the pre-review prove (ASTF-126) passing. */
const LEAF = two("fs.existsSync('../green')").replace("assert from 'node:assert/strict';\n", "assert from 'node:assert/strict';\nimport fs from 'node:fs';\n");
const green = (fx) => writeFileSync(join(fx.repo, '..', 'green'), '');

function run(t, redSpecs, { init = true } = {}) {
  const fx = fixture(t, { commit: true, config: { width: 1, riskLabels: ['payments'], testCommands: { unit: TAP } },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs }], behaviour: { api: { write: { [SPEC]: LEAF } } } });
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: fx.repo, encoding: 'utf8' });
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  const r = fx.cli('init', { dag: fx.dagFile });
  if (!init) return r;
  assert.equal(r.status, 0, 'init');
  assert.equal(fx.cli('drive').status, 0, 'drive');
  assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted');
  green(fx);
  return fx;
}
/** ship-ready with the risk evidence, after the pre-review prove of the current tree. */
const shipReady = (fx) => {
  assert.equal(fx.gate('prove', {}).out?.code, 'proved');
  return fx.gate('ship-ready', { risk_evidence: evidence });
};
const missing = (fx) => shipReady(fx).out?.missing ?? [];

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
  const r = shipReady(fx);
  assert.ok(r.out?.reasons?.includes('red_missing'), JSON.stringify(r.out));
  assert.deepEqual(r.out?.missing, KINDS);
});

test('K4 an unknown kind on a redSpecs entry is refused at init', { skip: WIN_SKIP }, (t) => {
  const r = run(t, [{ file: SPEC, name: 'failure', kind: 'whatever-spec' }], { init: false });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /redSpecs kind must be one of/);
});

test('K5 a named pin without kinds plus input specs that claim kinds earns no kind credit; a plain-path pin is refused at init (ASTF-152)', { skip: WIN_SKIP }, (t) => {
  const plain = fixture(t, { commit: true, config: { width: 1, riskLabels: ['payments'], testCommands: { unit: TAP } },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: [SPEC] }], behaviour: { api: { write: { [SPEC]: two('false') } } } });
  const refused = plain.cli('init', { dag: plain.dagFile });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /dag_invalid.*named spec \{ file, name \}/, 'the plain path is named as the cause');
  const fx = fixture(t, { commit: true, config: { width: 1, riskLabels: ['payments'], testCommands: { unit: TAP } },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: [{ file: SPEC, name: 'failure' }, { file: SPEC, name: 'replay' }] }], behaviour: { api: { write: { [SPEC]: LEAF } } } });
  spawnSync('git', ['add', '-A'], { cwd: fx.repo });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture base'], { cwd: fx.repo });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0, 'init');
  assert.equal(fx.cli('drive').status, 0, 'drive');
  const specs = [{ file: SPEC, name: 'failure', kind: 'failure-path-spec' }, { file: SPEC, name: 'replay', kind: 'idempotency-spec' }];
  assert.equal(fx.gate('red', { node: 'api', command: 'unit', specs }).out?.code, 'spec_unpinned', 'input specs that differ from the named pins (here: they claim kinds) are refused');
  assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted', 'the pinned named specs, as `next` names the command');
  green(fx);
  assert.deepEqual(missing(fx), KINDS);
});

/** A kinded RED node with a finished dependent whose implementation turns the spec green (the real shape: RED ran before it). */
const IMPL_DEP = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n`
  + `test('failure', () => { assert.ok(fs.existsSync('src/impl.txt')); });\ntest('replay', () => { assert.ok(fs.existsSync('src/impl.txt')); });\n`;
function consumed(t) {
  const fx = fixture(t, { commit: true, config: { width: 1, riskLabels: ['payments'], testCommands: { unit: TAP } },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: [{ file: SPEC, name: 'failure', kind: 'failure-path-spec' }, { file: SPEC, name: 'replay', kind: 'idempotency-spec' }] },
      { id: 'impl', deps: ['api'], writes: ['src'] }],
    behaviour: { api: { write: { [SPEC]: IMPL_DEP } }, impl: { write: { 'src/impl.txt': 'done' } } } });
  spawnSync('git', ['add', '-A'], { cwd: fx.repo });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture base'], { cwd: fx.repo });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0, 'init');
  assert.equal(fx.cli('drive').status, 0, 'drive');
  assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted');
  assert.equal(fx.cli('drive').status, 0, 'drive impl');
  assert.deepEqual(missing(fx), [], 'credited before the rewrite');
  return fx;
}

test('K6 a kinded spec weakened after its dependent finished loses the kind; restored bytes restore it', { skip: WIN_SKIP }, (t) => {
  const fx = consumed(t);
  writeFileSync(join(fx.repo, SPEC), two('true'));
  assert.deepEqual(missing(fx), KINDS, 'stale RED earns nothing');
  writeFileSync(join(fx.repo, SPEC), IMPL_DEP);
  assert.deepEqual(missing(fx), [], 'the RED-verified bytes bind again');
});
