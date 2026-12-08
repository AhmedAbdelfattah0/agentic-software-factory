/**
 * ASTF-124 (B01, reconciliation C04 / Claude F-04, probe P1): SHIP_READY refuses while any RED is owed.
 *
 * The RED dispatch barrier lives on a node's DEPENDENTS (engine-attempts.mjs redReady), so a LEAF node that
 * declares redSpecs had no barrier at all: `gate red` could refuse it (spec_not_failing), `status` kept listing
 * it in red_pending, and ship-ready still returned ship_ready. Ship-ready now applies the one RED-eligibility
 * definition (gate.mjs redOwed, which status's redPending also reads) and refuses `red_missing` before the proof.
 *
 *   R1  P1 / lifecycle C4: a leaf whose spec already passes at RED (refused spec_not_failing) is refused red_missing,
 *       policy 1 and policy 2; no proof runs and no SHIP_READY is recorded.
 *   R2  a leaf whose RED was never run at all (missing evidence) is refused red_missing.
 *   R3  the P1 control: failing-first spec, RED accepted, then the implementation node -> ship_ready (policy 1 and 2).
 *   R4  stale evidence on a leaf: a spec rewritten after its RED was accepted is still refused (post_freeze_drift).
 *   R6  stale evidence before the freeze: a leaf's spec rewritten to pass after RED was accepted (the drive never
 *       revalidates a leaf) is invalidated at ship-ready (RED_INVALIDATED, evidence kept) and refused red_missing.
 *   R7  a non-leaf (its RED checked when its dependent dispatched): a review repair strengthening the spec after the
 *       implementation still ships; ship-ready re-judges only nodes the drive never revalidates.
 *   R8  an invalidated leaf recovers through gate red once its spec fails again; restored bytes alone restore nothing.
 *   R9  a proof command rewriting a git-ignored leaf spec (candidate unchanged) is refused after the proof; no proof binds.
 *   R5  gateShipReady (pure): red_missing reads OWN object records of state.gates.red, counts done nodes only, comes
 *       before missing_local_proof, and fails closed on a missing or malformed gates map.
 * R1/R2 also prove nothing ran repository code (no proof and no S1 evidence attempt).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture, passReview, failReview, confirmReview, asLegacyRun } from './engine-test-fixture.mjs';
import { gateShipReady } from './gate.mjs';
import { redPending } from './engine-attempts.mjs';
import * as SP from './security-plan.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment';
const SPEC = 'src/leaf.test.mjs';
const TAP = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', SPEC], format: 'tap' };
const PASSING = `import test from 'node:test';\ntest('leaf', () => {});\n`;
const FAILING_UNTIL_IMPL = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\n`
  + `test('leaf', () => { assert.ok(existsSync('src/impl.txt')); });\n`;
/** Fails until `green(fx)`: RED sees a failing spec, and the pre-review prove (ASTF-126) can pass afterwards. The marker is outside the repository. */
const FAILING = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\ntest('leaf', () => { assert.ok(existsSync('../green')); });\n`;
const green = (fx) => writeFileSync(join(fx.repo, '..', 'green'), '');

/** Policy 2 as lifecycle C4 runs it (post-cutoff START, empty §3a assessment); policy 1 is the fixture default. */
function policy2() {
  const cat = SP.loadCatalog();
  assert.ok(cat.ok, 'catalog loads');
  const bools = Object.entries(cat.catalog.fact_vocabulary).filter(([, d]) => d.type === 'bool').map(([k]) => k);
  const sel = SP.selectControls(cat, { security_policy: 2, surfaces: [], facts: Object.fromEntries(bools.map(k => [k, false])),
    evidence: Object.fromEntries(bools.map(k => [k, 'docs/in.txt:1'])) });
  assert.ok(sel.ok, 'empty selection');
  return { startAt: '2026-11-15T00:00:00Z', narrativeExtra: SP.renderSection3a(sel) + '\n\n', config: { securityPolicy: 2, catalogDigest: cat.digest, controlCoverage: [] } };
}

function run(t, { policy, nodes, behaviour }) {
  const p = policy === 2 ? policy2() : { config: {} };
  const fx = fixture(t, { commit: true, ...p, config: { width: 1, testCommands: { unit: TAP }, ...p.config }, nodes, behaviour });
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: fx.repo, encoding: 'utf8' });
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0, 'init');
  assert.equal(fx.cli('drive').status, 0, 'drive');
  return fx;
}
const proofs = (fx) => fx.readState().attempts.filter(a => a.kind === 'proof').length;
/** Attempts that ran repository code at ship-ready (the proof or the S1 evidence runner). */
const repoRuns = (fx) => fx.readState().attempts.filter(a => a.kind === 'proof' || a.kind === 'evidence').length;
/** reassess (policy 2 only), then an accepted original review of the current candidate. */
function reviewed(fx, policy) {
  if (policy === 2) assert.equal(fx.gate('reassess', {}).out?.code, 'reassessed');
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
}
const leaf = (spec) => ({ nodes: [{ id: 'r', writes: [SPEC], redSpecs: [{ file: SPEC, name: 'leaf' }] }], behaviour: { r: { write: { [SPEC]: spec } } } });

for (const policy of [1, 2]) {
  test(`R1 policy ${policy}: a leaf whose RED was refused (spec_not_failing) is refused red_missing; no proof, no SHIP_READY`, { skip: WIN_SKIP }, (t) => {
    const fx = run(t, { policy, ...leaf(PASSING) });
    assert.equal(fx.gate('red', { node: 'r', command: 'unit' }).out?.code, 'spec_not_failing');
    assert.deepEqual(fx.cli('status').out.red_pending, ['r']);
    reviewed(fx, policy);
    const ran = repoRuns(fx);
    const r = fx.gate('ship-ready', {});
    assert.equal(r.status, 2);
    assert.equal(r.out?.code, 'red_missing');
    assert.equal(r.out?.ok, false);
    const S = fx.readState();
    assert.ok(r.out?.reasons?.includes('red_missing'), JSON.stringify(r.out));
    assert.equal(repoRuns(fx), ran, 'refused before the proof or any evidence runner runs repository commands');
    assert.equal(S.ship_ready ?? null, null, 'no SHIP_READY bound');
    assert.equal(S.events.filter(e => e.type === 'SHIP_READY').length, 0);
    assert.deepEqual(fx.cli('status').out.red_pending, ['r'], 'still owed');
  });

  test(`R3 policy ${policy}: the P1 control (failing-first spec, RED accepted, implementation after it) still ships`, { skip: WIN_SKIP }, (t) => {
    const fx = run(t, { policy, nodes: [{ id: 'api', writes: [SPEC], redSpecs: [{ file: SPEC, name: 'leaf' }] }, { id: 'impl', deps: ['api'], writes: ['src/impl.txt'] }],
      behaviour: { api: { write: { [SPEC]: FAILING_UNTIL_IMPL } }, impl: { write: { 'src/impl.txt': 'done' } } } });
    assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted');
    assert.equal(fx.cli('drive').status, 0);
    assert.deepEqual(fx.cli('status').out.red_pending, []);
    reviewed(fx, policy);
    const r = fx.gate('ship-ready', {});
    assert.equal(r.out?.code, 'ship_ready', JSON.stringify(r.out));
    assert.equal(proofs(fx), 1);
    assert.equal(fx.readState().ship_ready?.candidate_id, fx.candidate());
  });
}

test('R2 a leaf whose RED never ran (missing evidence) is refused red_missing', { skip: WIN_SKIP }, (t) => {
  const fx = run(t, { policy: 1, ...leaf(PASSING) });
  assert.deepEqual(fx.cli('status').out.red_pending, ['r']);
  reviewed(fx, 1);
  const ran = repoRuns(fx);
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'red_missing');
  assert.equal(repoRuns(fx), ran);
});

test('R4 stale evidence on a leaf: the spec rewritten to pass after its RED was accepted is refused', { skip: WIN_SKIP }, (t) => {
  const fx = run(t, { policy: 1, ...leaf(FAILING) });
  assert.equal(fx.gate('red', { node: 'r', command: 'unit' }).out?.code, 'red_accepted');
  assert.deepEqual(fx.cli('status').out.red_pending, []);
  green(fx);
  reviewed(fx, 1);
  const ran = proofs(fx);
  writeFileSync(join(fx.repo, SPEC), PASSING);
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.ok, false);
  assert.equal(r.out?.code, 'post_freeze_drift');
  assert.equal(proofs(fx), ran);
});

test('R6 stale evidence on a leaf BEFORE the freeze: a spec rewritten to pass after RED was accepted is invalidated and refused red_missing', { skip: WIN_SKIP }, (t) => {
  const fx = run(t, { policy: 1, ...leaf(FAILING) });
  assert.equal(fx.gate('red', { node: 'r', command: 'unit' }).out?.code, 'red_accepted');
  const failingDigests = fx.readState().gates.red.r.spec_digests;
  fx.behave({ r: { write: { [SPEC]: PASSING } } });
  writeFileSync(join(fx.repo, SPEC), PASSING);
  assert.equal(fx.cli('drive').status, 0);
  assert.equal(fx.cli('drive').status, 0);
  assert.deepEqual(fx.cli('status').out.red_pending, [], 'the drive never revalidates a leaf: the stale record still reads as accepted');
  reviewed(fx, 1);
  const ran = repoRuns(fx);
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'red_missing', JSON.stringify(r.out));
  assert.equal(repoRuns(fx), ran);
  const S = fx.readState();
  assert.equal(S.gates.red.r, undefined, 'the stale evidence no longer counts');
  assert.deepEqual(S.gates.red_invalid.r.evidence.spec_digests, failingDigests, 'kept, never silent');
  assert.deepEqual(S.gates.red_invalid.r.changed, [SPEC]);
  assert.ok(S.events.some(e => e.type === 'RED_INVALIDATED' && e.node === 'r'));
  assert.deepEqual(fx.cli('status').out.red_pending, ['r']);
  assert.equal(fx.gate('red', { node: 'r', command: 'unit' }).out?.code, 'spec_not_failing', 'a passing spec cannot re-establish RED');
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'red_missing');
});

test('R7 a non-leaf: a review repair that strengthens the spec after the implementation still ships (no ship-ready re-judgment)', { skip: WIN_SKIP }, (t) => {
  const F2 = FAILING_UNTIL_IMPL + `test('leaf2', () => { assert.ok(existsSync('src/impl.txt')); });\n`;
  const fx = run(t, { policy: 1, nodes: [{ id: 'api', writes: [SPEC], redSpecs: [{ file: SPEC, name: 'leaf' }] }, { id: 'impl', deps: ['api'], writes: ['src/impl.txt'] }],
    behaviour: { api: { write: { [SPEC]: FAILING_UNTIL_IMPL } }, impl: { write: { 'src/impl.txt': 'done' } }, fix: { write: { [SPEC]: F2 } } } });
  assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted');
  assert.equal(fx.cli('drive').status, 0);
  assert.equal(fx.gate('review', failReview('rx-1', fx.candidate(), SPEC, fx.prompt('fix'))).out?.ok, true, 'the FAIL review opens a repair');
  assert.equal(fx.cli('drive').status, 0);
  assert.equal(fx.gate('review', confirmReview('rx-1', fx.candidate())).out?.ok, true);
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'ship_ready', JSON.stringify(r.out));
  assert.equal(fx.readState().gates.red_invalid?.api, undefined, 'no invalidation');
});

test('R8 an invalidated leaf recovers through gate red once its spec fails again (no silent restore)', { skip: WIN_SKIP }, (t) => {
  const fx = run(t, { policy: 1, ...leaf(FAILING) });
  assert.equal(fx.gate('red', { node: 'r', command: 'unit' }).out?.code, 'red_accepted');
  fx.behave({ r: { write: { [SPEC]: PASSING } } });
  writeFileSync(join(fx.repo, SPEC), PASSING);
  assert.equal(fx.cli('drive').status, 0);
  const owes = () => fx.gate('ship-ready', {}).out?.reasons?.some(r => r === 'red_missing' || /without accepted RED: r/.test(r));
  assert.ok(owes(), 'refused with the owed RED among the reasons (no prove or review yet)');
  fx.behave({ r: { write: { [SPEC]: FAILING } } });
  writeFileSync(join(fx.repo, SPEC), FAILING);
  assert.equal(fx.cli('drive').status, 0);
  assert.ok(owes(), 'restored bytes alone restore nothing');
  assert.deepEqual(fx.cli('status').out.red_pending, ['r']);
  assert.equal(fx.gate('red', { node: 'r', command: 'unit' }).out?.code, 'red_accepted', 'the failing spec re-establishes RED');
  const S = fx.readState();
  assert.equal(S.gates.red_invalid?.r, undefined);
  assert.deepEqual(fx.cli('status').out.red_pending, []);
  assert.ok(!owes());
});

test('R9 a proof command that rewrites a git-ignored leaf spec (candidate unchanged) is refused red_missing; the proof binds nothing', { skip: WIN_SKIP }, (t) => {
  const IGN = 'spec-ignored/leaf.test.mjs';
  const tap = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', IGN], format: 'tap' };
  const rewrite = { cmd: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(IGN)}, ${JSON.stringify(PASSING)})`] };
  shipAfterRewrite(t, IGN, tap, rewrite);
});

test('R10 a proof command that replaces a git-ignored leaf spec with a directory is refused red_missing (no throw); the proof binds nothing', { skip: WIN_SKIP }, (t) => {
  const IGN = 'spec-ignored/leaf.test.mjs';
  const tap = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', IGN], format: 'tap' };
  const toDir = { cmd: process.execPath, args: ['-e', `const fs = require('fs'); fs.rmSync(${JSON.stringify(IGN)}); fs.mkdirSync(${JSON.stringify(IGN)}); fs.writeFileSync(${JSON.stringify(IGN + '/x.test.mjs')}, ${JSON.stringify(PASSING)})`] };
  const fx = rewriteRun(t, IGN, { cmd: process.execPath, args: ['--test', '--test-reporter=tap', IGN + '/x.test.mjs'], format: 'tap' }, toDir, tap);
  // ASTF-126: the proof first runs at prove, where the RED command now names a directory
  const p = fx.gate('prove', {});
  assert.equal(p.out?.code, 'proof_failed', JSON.stringify(p.out));
  assert.equal(proofs(fx), 3, 'the proof ran every command (one moved the spec)');
  const r = fx.gate('ship-ready', {});
  assert.ok(r.out?.reasons?.includes('red_missing'), JSON.stringify(r.out));
  assert.equal(fx.readState().ship_ready ?? null, null);
});

test('R9 legacy run: a proof command that rewrites a git-ignored leaf spec (candidate unchanged) is refused red_missing; the proof binds nothing', { skip: WIN_SKIP }, (t) => {
  const IGN = 'spec-ignored/leaf.test.mjs';
  const tap = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', IGN], format: 'tap' };
  const rewrite = { cmd: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(IGN)}, ${JSON.stringify(PASSING)})`] };
  shipAfterRewrite(t, IGN, tap, rewrite, tap, true);
});

test('R10 legacy run: a proof command that replaces a git-ignored leaf spec with a directory is refused red_missing (no throw); the proof binds nothing', { skip: WIN_SKIP }, (t) => {
  const IGN = 'spec-ignored/leaf.test.mjs';
  const tap = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', IGN], format: 'tap' };
  const toDir = { cmd: process.execPath, args: ['-e', `const fs = require('fs'); fs.rmSync(${JSON.stringify(IGN)}); fs.mkdirSync(${JSON.stringify(IGN)}); fs.writeFileSync(${JSON.stringify(IGN + '/x.test.mjs')}, ${JSON.stringify(PASSING)})`] };
  shipAfterRewrite(t, IGN, { cmd: process.execPath, args: ['--test', '--test-reporter=tap', IGN + '/x.test.mjs'], format: 'tap' }, toDir, tap, true);
});

function rewriteRun(t, IGN, tap, rewrite, redTap = tap, legacy = false) {
  const fx = fixture(t, { commit: true, config: { width: 1, testCommands: { a_rewrite: rewrite, unit: tap, red: redTap } },
    nodes: [{ id: 'r', writes: ['spec-ignored'], redSpecs: [{ file: IGN, name: 'leaf' }] }, { id: 'impl', writes: ['src/impl.txt'] }],
    behaviour: { r: { write: { [IGN]: FAILING } }, impl: { write: { 'src/impl.txt': 'x' } } } });
  writeFileSync(join(fx.repo, '.gitignore'), 'spec-ignored/\n');
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A'], { cwd: fx.repo });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture base'], { cwd: fx.repo });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  if (legacy) asLegacyRun(fx);
  assert.equal(fx.gate('red', { node: 'r', command: 'red' }).out?.code, 'red_accepted');
  green(fx);
  return fx;
}

function shipAfterRewrite(t, IGN, tap, rewrite, redTap = tap, legacy = false) {
  const fx = rewriteRun(t, IGN, tap, rewrite, redTap, legacy);
  if (legacy) reviewed(fx, 1);
  const r = fx.gate(legacy ? 'ship-ready' : 'prove', {}); // ASTF-126: a new run meets the rewrite at the pre-review prove
  assert.equal(r.out?.code, 'red_missing', JSON.stringify(r.out));
  const S = fx.readState();
  assert.equal(proofs(fx), 3, 'the proof ran every command (one moved the spec)');
  assert.equal(S.local_proof?.candidate_id, null);
  assert.deepEqual(S.local_proof?.dropped, ['red_missing']);
  assert.equal(S.ship_ready ?? null, null);
}

test('R5 gateShipReady: red_missing from state.gates.red, done nodes only, before missing_local_proof, fail closed', () => {
  const PINNED = ['.specs/plans/AIS-1.md', 'session-log.md'];
  const node = (state, redSpecs = [{ file: 's', name: 'n' }]) => ({ state, redSpecs });
  const ship = (over = {}) => ({ ticket: 'AIS-1', pinned_exclusions: [...PINNED],
    review_chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: 'c1' }],
    local_proof: { candidate_id: 'c1', commands: [{ cmd: 'node', result: 'pass' }] },
    nodes: { r: node('done'), plain: node('done', []) }, gates: { red: {} }, ...over });
  const cur = { candidate_id: 'c1', exclusions: [...PINNED], artifact_digests: {} };
  const v = (over) => gateShipReady({ state: ship(over), current: cur });

  assert.deepEqual([v().ok, v().code, v().reasons], [false, 'red_missing', ['red_missing']]);
  assert.equal(v({ gates: { red: { r: { command: 'unit', attempt_id: 'a-1', spec_digests: { s: 'sha256:x' } } } } }).code, 'ship_ready', 'accepted RED discharges it');
  assert.equal(v({ gates: { red: { r: true } } }).code, 'red_missing', 'a non-object record is not accepted RED');
  assert.equal(v({ nodes: { constructor: node('done') } }).code, 'red_missing', 'a node id on Object.prototype does not resolve through it');
  assert.equal(v({ nodes: { constructor: node('done') }, gates: { red: { constructor: {} } } }).code, 'ship_ready');
  assert.equal(v({ gates: undefined }).code, 'red_missing', 'no gates map: fail closed');
  assert.equal(v({ gates: { red: null } }).code, 'red_missing', 'a malformed gates.red: fail closed');
  assert.equal(v({ nodes: { r: node('cancelled') } }).code, 'ship_ready', 'a cancelled node owes no RED');
  assert.deepEqual(v({ nodes: { r: node('pending') } }).reasons, ['nodes_unfinished'], 'an unfinished node is not yet due');
  assert.deepEqual(v({ local_proof: undefined }).reasons, ['red_missing', 'missing_local_proof'],
    'red_missing precedes missing_local_proof, so ship-ready never runs the proof for a run that owes RED');
  assert.equal(gateShipReady({ state: { ...ship(), nodes: undefined }, current: cur }).code, 'ship_ready', 'no nodes: nothing owed');

  // one definition: status's red_pending and ship-ready's red_missing read the same set
  const S = ship({ nodes: { a: node('done'), b: node('done'), c: node('cancelled'), d: node('done', []) }, gates: { red: { b: {} } } });
  assert.deepEqual(redPending(S), ['a']);
  assert.deepEqual(gateShipReady({ state: S, current: cur }).reasons, ['red_missing'], 'ship-ready refuses on the set status reports');
});
