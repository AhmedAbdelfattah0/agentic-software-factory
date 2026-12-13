/**
 * G11 (ASTF-208): a base comparison in which nothing could be asserted blocks no dispatch and earns no credit; the named specs are
 * then owed by the candidate's own proof next to the review's test-effectiveness row. Real engine CLI on a temp repository.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, withOrigin, passReview } from './engine-test-fixture.mjs';
import { uncompared, gateShipReady } from './gate.mjs';
import { uncomparableRerun } from './supervisor.mjs';

const SKIP = POSIX ? false : 'POSIX process groups';
const CANDIDATE_CLI = fileURLToPath(new URL('./candidate-id.mjs', import.meta.url));
const NAME = 'the new capability answers 2';
const FILE = 'spec/red.test.mjs';
const spec = (body, opts = '') => "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
  + `${body}\ntest('${NAME}', ${opts}() => { assert.equal(value(), 2); });\n`;
const NEW_MODULE = spec("import { value } from '../src/new.mjs';");
const NEW_EXPORT = "import * as m from '../src/impl.mjs';\nconst value = () => m.added();";
const V1 = 'export const one = () => 1;\n';

function run(t, { source, implPath = 'src/impl.mjs', impl, base = { 'src/impl.mjs': V1 } }) {
  const fx = fixture(t, {
    config: { width: 1, base: 'main', pinnedBase: { remote: 'origin' }, succession: { version: 1 }, redEnvironment: { setup: [] },
      testCommands: { unit: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', FILE], format: 'tap' } } },
    nodes: [{ id: 'r', writes: [FILE], redSpecs: [{ file: FILE, name: NAME }] }, { id: 'impl', deps: ['r'], writes: [implPath] }],
    behaviour: { r: { write: { [FILE]: source } }, impl: { write: { [implPath]: impl } } },
  });
  for (const [p, c] of Object.entries(base)) { mkdirSync(join(fx.repo, dirname(p)), { recursive: true }); writeFileSync(join(fx.repo, p), c); }
  withOrigin(fx).feature();
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  return fx;
}
const ok = (r) => assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
const stateOf = (fx) => JSON.parse(readFileSync(join(fx.repo, '.git', 'ai-skills', 'ship-ticket', 'runs', 'T-1', 'state.json'), 'utf8'));
const candidate = (fx) => JSON.parse(spawnSync(process.execPath, [CANDIDATE_CLI, '--repo', fx.repo, '--base', stateOf(fx).base.merge_base,
  '--exclude', '.specs/plans/T-1.md', '--exclude', 'session-log.md'], { encoding: 'utf8' }).stdout).candidate_id;
const compare = (fx) => fx.gate('red', { node: 'r', command: 'unit' });
/** gate red is recorded without credit, the dependent is built, and the candidate is reviewed. */
function built(fx, comparison) {
  const r = compare(fx);
  ok(r);
  assert.deepEqual([r.out.code, r.out.comparison], ['red_not_comparable', comparison]);
  assert.equal(stateOf(fx).gates.red?.r, undefined, 'nothing is credited');
  assert.deepEqual(fx.cli('status').out.red_pending, []);
  const d = fx.cli('drive');
  ok(d);
  assert.equal(stateOf(fx).nodes.impl.state, 'done', d.stdout);
  ok(fx.gate('review', passReview('rx1', candidate(fx))));
}

for (const [label, comparison, o] of [
  ['a new module with no historical implementation', 'red_baseline_missing', { source: NEW_MODULE, implPath: 'src/new.mjs', impl: 'export const value = () => 2;\n' }],
  ['a new export: the base run fails before any assertion', 'non_assertion_failure', { source: spec(NEW_EXPORT), impl: `${V1}export const added = () => 2;\n` }],
]) test(`${label}: dispatched without a comparison and shipped on the candidate's passing spec`, { skip: SKIP }, (t) => {
  const fx = run(t, o);
  built(fx, comparison);
  const s = fx.gate('ship-ready', {});
  ok(s);
  assert.equal(s.out.code, 'ship_ready', s.stdout);
  assert.deepEqual(stateOf(fx).local_proof.spec_results, [{ file: FILE, name: NAME, status: 'pass' }]);
});

test('a candidate that skips the uncompared spec does not ship, although its commands exit 0', { skip: SKIP }, (t) => {
  const fx = run(t, { source: spec(NEW_EXPORT, "{ skip: typeof m.added === 'function' }, "), impl: `${V1}export const added = () => 2;\n` });
  ok(compare(fx));
  ok(fx.cli('drive'));
  const r = fx.gate('review', passReview('rx1', candidate(fx)));
  assert.equal(r.out.code, 'prove_required', r.stdout);
  assert.equal(stateOf(fx).prove_generation.ok, false, 'the skip is refused at prove, not first at ship-ready');
  const p = fx.gate('prove', {});
  assert.equal(p.out.code, 'proof_failure_unresolved', 'a recorded failure, routed like any other');
  assert.match(p.out.reasons[0], /spec r:the new capability answers 2/);
});

test('a candidate that fails the uncompared spec is refused before review', { skip: SKIP }, (t) => {
  const fx = run(t, { source: spec(NEW_EXPORT), impl: `${V1}export const added = () => 3;\n` });
  ok(compare(fx));
  ok(fx.cli('drive'));
  const r = fx.gate('review', passReview('rx1', candidate(fx)));
  assert.equal(r.out.code, 'prove_required', r.stdout);
});

test('accepted evidence is replaced by no comparison, never kept, when the rewritten spec cannot load on the base', { skip: SKIP }, (t) => {
  const fx = run(t, { source: spec('const value = () => 1;'), implPath: 'src/new.mjs', impl: 'export const value = () => 2;\n' });
  ok(compare(fx));
  assert.ok(stateOf(fx).gates.red.r, 'a usable comparison is kept');
  writeFileSync(join(fx.repo, FILE), NEW_MODULE);
  const r = compare(fx);
  assert.equal(r.out.code, 'red_not_comparable', r.stdout);
  assert.equal(stateOf(fx).gates.red.r, undefined);
});

test('a run without the effectiveness examination keeps the refusal', { skip: SKIP }, (t) => {
  const fx = run(t, { source: spec(NEW_EXPORT), impl: V1 });
  fx.editState((S) => { delete S.adversarial; });
  assert.equal(compare(fx).out.code, 'non_assertion_failure');
});

test('a spec that passes on the base stays adverse evidence and still holds its dependents', { skip: SKIP }, (t) => {
  const fx = run(t, { source: spec('const value = () => 2;'), impl: V1 });
  const r = compare(fx);
  assert.equal(r.out.code, 'spec_not_failing', r.stdout);
  fx.cli('drive');
  assert.notEqual(stateOf(fx).nodes.impl.state, 'done');
});

test('the latest comparison wins, and a run without the effectiveness row never skips one', () => {
  const ev = (type) => ({ type, slot: 'r' });
  assert.equal(uncompared({ adversarial: 1, events: [ev('RED_UNCOMPARED')] }, 'r'), true);
  assert.equal(uncompared({ adversarial: 1, events: [ev('RED_UNCOMPARED'), ev('RED_ADVERSE')] }, 'r'), false);
  assert.equal(uncompared({ events: [ev('RED_UNCOMPARED')] }, 'r'), false);
  assert.equal(uncompared({ adversarial: 1, events: [ev('RED_UNCOMPARED')] }, 'a/r'), false);
});

test('a -spec risk kind of an uncompared node is owed by the candidate proof, never waived', () => {
  const state = { adversarial: 1, risk_labels: ['auth'], events: [{ type: 'RED_UNCOMPARED', slot: 'r' }],
    nodes: { r: { state: 'done', redSpecs: [{ file: FILE, name: NAME, kind: 'authorization-spec' }, { file: FILE, name: 'n', kind: 'negative-spec' }] } } };
  const lp = (status) => ({ candidate_id: 'c', commands: [{ cmd: 'x', result: 'pass' }], spec_results: [NAME, 'n'].map((name) => ({ file: FILE, name, status })) });
  const judge = (local_proof) => gateShipReady({ state: { ...state, local_proof }, current: { candidate_id: 'c' } });
  assert.ok(!(judge(null).reasons ?? []).includes('red_missing'), 'not judged before the proof can run');
  const bad = judge(lp('skip'));
  assert.ok(bad.reasons.includes('red_missing') && bad.missing.includes('authorization-spec'), JSON.stringify(bad));
  assert.ok(!(judge(lp('pass')).missing ?? []).includes('authorization-spec'));
});

test('a retained refusal is re-run once after a handover, and only a nothing-asserted one', () => {
  const S = { adversarial: 1, events: [{ type: 'RUNTIME_HANDOVER', seq: 9 }] }, op = { seq_at: 5, files: { input: 'i' } };
  assert.equal(uncomparableRerun(S, { code: 'non_assertion_failure' }, op), true);
  assert.equal(uncomparableRerun(S, { code: 'non_assertion_failure' }, { ...op, seq_at: 10 }), false);
  assert.equal(uncomparableRerun(S, { code: 'spec_not_failing' }, op), false);
  assert.equal(uncomparableRerun({ ...S, adversarial: undefined }, { code: 'non_assertion_failure' }, op), false);
});
