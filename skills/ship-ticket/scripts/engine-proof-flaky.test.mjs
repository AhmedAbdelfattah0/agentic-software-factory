/**
 * ASTF-183 (B59, reconciliation C05 / Claude F-05, U-06b, probe H1): a flaky proof is not accepted through repeated execution.
 *
 * Before: `gate ship-ready` re-ran an unproven proof on every call and overwrote S.local_proof, so a command that failed and then
 * passed on the unchanged candidate reached ship_ready, and the failure survived only as a LOCAL_PROOF event. Now every failed run
 * is kept in S.proof_failures, and a verification failure holds the proof of that code (candidate, base commit, merge base) until
 * the code changes or a transient-infrastructure diagnosis is recorded for it (consumed by one re-run).
 *
 *   F1  probe H1, policy 1 and 2: fail-then-pass on the unchanged candidate. The second call does not run the proof
 *       (proof_failure_unresolved, a judgment point); a transient_infrastructure diagnosis re-runs it once, which passes and
 *       ships; the failure record is kept; a second use of the consumed diagnosis is refused.
 *   F2  a genuine infrastructure failure (the runner could not start the command: spawn ENOENT) holds nothing: the next call
 *       re-runs it without a diagnosis and ships.
 *   F3  remediation by code: a base commit that fixes the proof (the code under test moved) releases the hold; the old record stays.
 *   F4  an environment change alone does not release the hold (it is not the code under test).
 *   F5  gate prove (config.earlyChecks): a failed entry is not re-run by the next prove until diagnosed; then once.
 *   F6  a diagnosis that names no unresolved failure of this code, or is malformed, is refused (no pre-authorization).
 *   F7  a diagnosed re-run that fails again is a new record that needs a new diagnosis (no count or duration bound anywhere).
 *   F8  flaky_test and implementation_defect are final for their record: a later transient_infrastructure diagnosis is refused
 *       (proof_remediation_required) and nothing runs; a code change then proves the new candidate.
 *   F9  a branch base whose tip advances while HEAD, the merge base and the candidate stay put does not release the hold.
 *   F12 a failure is kept even when an entry of the same run ends in quiescence_unknown, that entry's own exit included.
 *   F16 a diagnosed re-run that fails again supersedes the record it was diagnosed for: once the next diagnosed run passes, the
 *       ship-time check (proofShipBlock) finds nothing open (no stranded older record).
 *   F17 (pure) recordResult: a typed refusal before the launcher started (no pid) is infrastructure; after it started, verification.
 *   F18 (pure) openFailure: an unreadable merge base on either side holds (fails closed); a new merge base releases.
 *   F19 ASTF-124 kept: an owed RED is reported beside a security refusal, a diagnosis given or not.
 *   F11 ASTF-124 kept: a diagnosis given while a RED is owed refuses with red_missing still among the reasons.
 *   F15 (ASTF-191, pure) an env shebang whose lookup the resolver does not model (an assignment, any other option, a quoted name)
 *       leaves the script unresolved; `env name` and `env -S name ...` resolve the name on PATH.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture, passReview, asLegacyRun } from './engine-test-fixture.mjs';
import * as SP from './security-plan.mjs';
import * as prove from './engine-prove.mjs';
import { proofShipBlock, openFailure } from './engine-dag.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment';

function policy2() {
  const cat = SP.loadCatalog();
  assert.ok(cat.ok, 'catalog loads');
  const bools = Object.entries(cat.catalog.fact_vocabulary).filter(([, d]) => d.type === 'bool').map(([k]) => k);
  const sel = SP.selectControls(cat, { security_policy: 2, surfaces: [], facts: Object.fromEntries(bools.map(k => [k, false])),
    evidence: Object.fromEntries(bools.map(k => [k, 'docs/in.txt:1'])) });
  assert.ok(sel.ok, 'empty selection');
  return { startAt: '2026-11-15T00:00:00Z', narrativeExtra: SP.renderSection3a(sel) + '\n\n', config: { securityPolicy: 2, catalogDigest: cat.digest, controlCoverage: [] } };
}
const gitIn = (repo) => (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: repo, encoding: 'utf8' });
/** This test's own scratch directory, outside every repository (never part of a candidate; no path shared with concurrent runs). */
function scratch(t) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'proof-flaky-')));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
/** Fails on its first run, passes on every later one (the counter lives in `dir`). */
const flaky = (dir) => ({ cmd: process.execPath, args: ['-e',
  `const fs=require('fs'),f=${JSON.stringify(join(dir, 'count'))};const n=(fs.existsSync(f)?+fs.readFileSync(f,'utf8'):0)+1;fs.writeFileSync(f,String(n));process.exit(n>=2?0:1)`] });
const node = (code) => ({ cmd: process.execPath, args: ['-e', code] });

/** A driven run whose base is the committed fixture. A new run proves at `gate prove`; `legacy` (no config.earlyChecks) is reviewed
 * and runs its proof at ship-ready. */
function run(t, { policy = 1, command, config = {}, after = () => {}, legacy = false }) {
  const p = policy === 2 ? policy2() : { config: {} };
  const fx = fixture(t, { commit: true, ...p, config: { width: 1, testCommands: { unit: command }, ...config, ...p.config } });
  const git = gitIn(fx.repo);
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  after(git);
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0, 'init');
  assert.equal(fx.cli('drive').status, 0, 'drive');
  if (legacy) asLegacyRun(fx);
  if (policy === 2) assert.equal(fx.gate('reassess', {}).out?.code, 'reassessed');
  if (legacy) assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  return { fx, git };
}
const ship = (fx) => {
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  return fx.gate('ship-ready', {});
};
const failureId = (fx, i = 0) => fx.readState().proof_failures[i].id;
const proofs = (fx) => fx.readState().attempts.filter(a => a.kind === 'proof').length;
const diag = (failure, classification, extra = {}) => ({ proof_diagnosis: { failure, classification,
  diagnosis: 'the local database socket was dropped by the host during the run', remediation: 'restarted the local database service', ...extra } });

for (const policy of [1, 2]) for (const legacy of [false, true]) {
  const gate = legacy ? 'ship-ready' : 'prove', done = legacy ? 'ship_ready' : 'proved';
  test(`F1 policy ${policy}${legacy ? ' legacy run' : ''} (H1): a fail-then-pass proof on the unchanged candidate does not ship without a diagnosis; the failure is kept`, { skip: WIN_SKIP }, (t) => {
    const { fx } = run(t, { policy, command: flaky(scratch(t)), legacy });
    const X = fx.candidate();
    const first = fx.gate(gate, {});
    assert.equal(first.out?.ok, false, JSON.stringify(first.out));
    assert.equal(proofs(fx), 1);
    let S = fx.readState();
    assert.equal(S.proof_failures.length, 1);
    assert.equal(S.proof_failures[0].failed[0].class, 'verification');
    assert.equal(S.proof_failures[0].candidate_id, X);

    const second = fx.gate(gate, {});
    assert.equal(second.status, 2, second.stdout + second.stderr);
    assert.equal(second.out?.code, 'proof_failure_unresolved', JSON.stringify(second.out));
    assert.equal(second.out?.judgment_point, true);
    assert.equal(proofs(fx), 1, 'the failing proof is not re-run on the unchanged candidate');
    assert.equal(fx.candidate(), X);
    assert.equal(fx.readState().ship_ready ?? null, null);

    const id = failureId(fx);
    const rerun = fx.gate(gate, diag(id, 'transient_infrastructure'));
    assert.equal(rerun.out?.code, done, JSON.stringify(rerun.out));
    assert.equal(proofs(fx), 2, 'the diagnosed re-run ran once');
    S = fx.readState();
    assert.equal(S.proof_failures.length, 1, 'the failed record is retained after the passing re-run');
    assert.equal(S.proof_failures[0].failed[0].exit_code, 1);
    assert.deepEqual(S.proof_failures[0].diagnoses.map(d => d.classification), ['transient_infrastructure']);
    assert.ok(S.proof_failures[0].rerun, 'the diagnosis was consumed by that run');
    assert.ok(S.events.some(e => e.type === 'PROOF_FAILED') && S.events.some(e => e.type === 'PROOF_DIAGNOSED'));

    const reuse = fx.gate(gate, diag(id, 'transient_infrastructure'));
    assert.equal(reuse.out?.code, 'proof_diagnosis_invalid', 'a consumed diagnosis authorizes nothing more: ' + JSON.stringify(reuse.out));
    assert.equal(proofs(fx), 2);
    if (!legacy) assert.equal(ship(fx).out?.code, 'ship_ready', 'the diagnosed pass is reviewed and ships');
  });
}

test('F2 a command the runner could not start (spawn ENOENT) is infrastructure: the next call re-runs it without a diagnosis', { skip: WIN_SKIP }, (t) => {
  const tool = join(scratch(t), 'tool');
  const { fx } = run(t, { command: { cmd: tool } });
  assert.equal(fx.gate('prove', {}).out?.ok, false);
  const S = fx.readState();
  assert.equal(S.proof_failures[0].failed[0].class, 'infrastructure', JSON.stringify(S.proof_failures));
  assert.match(S.proof_failures[0].failed[0].error, /failed to start/);
  writeFileSync(tool, '#!/bin/sh\nexit 0\n'); chmodSync(tool, 0o755);
  const r = fx.gate('prove', {});
  assert.equal(r.out?.code, 'proved', JSON.stringify(r.out));
  assert.equal(proofs(fx), 2, 'recovered automatically');
  assert.equal(fx.readState().proof_failures.length, 1, 'the infrastructure failure is kept too');
  assert.equal(ship(fx).out?.code, 'ship_ready');
});

test('F3 remediation that moves the code under test (a base commit that fixes the proof) releases the hold; the record stays', { skip: WIN_SKIP }, (t) => {
  const { fx, git } = run(t, { command: node("process.exit(require('fs').existsSync('fixed.txt') ? 0 : 1)") });
  const X = fx.candidate();
  assert.equal(fx.gate('prove', {}).out?.ok, false);
  assert.equal(fx.gate('prove', {}).out?.code, 'proof_failure_unresolved');
  writeFileSync(join(fx.repo, 'fixed.txt'), 'fix\n');
  git('add', 'fixed.txt'); git('commit', '-qm', 'base fixes the build');
  assert.equal(fx.candidate(), X, 'the delta is unchanged; the base moved');
  const r = fx.gate('prove', {});
  assert.equal(r.out?.code, 'proved', JSON.stringify(r.out));
  assert.equal(proofs(fx), 2);
  assert.equal(ship(fx).out?.code, 'ship_ready');
  assert.equal(fx.readState().proof_failures.length, 1);
});

test('F4 an environment change alone does not release the hold (it is not the code under test)', { skip: WIN_SKIP }, (t) => {
  const { fx } = run(t, { command: node("process.exit(process.env.FLAKE_MODE === 'bad' ? 1 : 0)") });
  fx.env.FLAKE_MODE = 'bad';
  assert.equal(fx.gate('prove', {}).out?.ok, false);
  delete fx.env.FLAKE_MODE;
  const r = fx.gate('prove', {});
  assert.equal(r.out?.code, 'proof_failure_unresolved', JSON.stringify(r.out));
  assert.equal(proofs(fx), 1);
});

test('F5 gate prove (config.earlyChecks): a failed entry is not re-run by the next prove until diagnosed, then once', { skip: WIN_SKIP }, (t) => {
  const { fx } = run(t, { command: flaky(scratch(t)), config: { earlyChecks: { version: 1 } } });
  assert.equal(fx.gate('prove', {}).out?.code, 'proof_failed');
  const again = fx.gate('prove', {});
  assert.equal(again.out?.code, 'proof_failure_unresolved', JSON.stringify(again.out));
  assert.equal(proofs(fx), 1, 'prove did not re-run the failed entry');
  assert.equal(fx.readState().prove_generation.state, 'completed', 'a refused prove opens no generation');
  const r = fx.gate('prove', diag(failureId(fx), 'transient_infrastructure'));
  assert.equal(r.out?.code, 'proved', JSON.stringify(r.out));
  assert.equal(proofs(fx), 2);
  assert.equal(fx.readState().proof_failures[0].phase, 'prove');
});

test('F6 a diagnosis naming no unresolved failure of this code, or malformed, is refused (no pre-authorization)', { skip: WIN_SKIP }, (t) => {
  const { fx } = run(t, { command: node('process.exit(1)') });
  const early = fx.gate('prove', diag('proof-failure-1-00000000', 'transient_infrastructure'));
  assert.equal(early.out?.code, 'proof_diagnosis_invalid', JSON.stringify(early.out));
  assert.equal(proofs(fx), 0, 'nothing ran on a diagnosis given ahead of any failure');
  assert.equal(fx.gate('prove', {}).out?.ok, false);
  const wrong = fx.gate('prove', diag('proof-failure-9-00000000', 'transient_infrastructure'));
  assert.equal(wrong.out?.code, 'proof_diagnosis_invalid', JSON.stringify(wrong.out));
  for (const bad of [diag('proof-failure-1', 'cosmic_rays'), diag('proof-failure-1', 'transient_infrastructure', { diagnosis: ' ' }),
    diag('proof-failure-1', 'transient_infrastructure', { remediation: 'x'.repeat(4001) }), diag('proof-failure-1', 'transient_infrastructure', { approved_by: 'me' }),
    { proof_diagnosis: 'transient' }, { proof_diagnosis: null }]) {
    const r = fx.gate('prove', bad);
    assert.equal(r.status, 1, JSON.stringify(bad) + ' is a usage error: ' + r.stdout + r.stderr);
    assert.match(r.stderr, /bad_input: gate prove: proof_diagnosis/);
  }
  assert.equal(proofs(fx), 1);
  assert.equal(fx.readState().proof_failures[0].diagnoses, undefined, 'nothing invalid was recorded');
});

test('F7 a diagnosed re-run that fails again is a new record needing a new diagnosis (no count bound)', { skip: WIN_SKIP }, (t) => {
  const { fx } = run(t, { command: node('process.exit(3)') });
  assert.equal(fx.gate('prove', {}).out?.ok, false);
  for (let i = 1; i <= 3; i++) {
    const id = failureId(fx, i - 1);
    const r = fx.gate('prove', diag(id, 'transient_infrastructure'));
    assert.equal(r.out?.ok, false, JSON.stringify(r.out));
    assert.equal(proofs(fx), i + 1);
    const held = fx.gate('prove', {});
    assert.equal(held.out?.code, 'proof_failure_unresolved');
    assert.ok(held.out.reasons[0].includes(failureId(fx, i)), held.out.reasons[0]);
    assert.equal(fx.gate('prove', diag(id, 'transient_infrastructure')).out?.code, 'proof_diagnosis_invalid', 'the consumed record authorizes nothing');
  }
  assert.equal(fx.readState().proof_failures.length, 4);
});

test('F8 flaky_test and implementation_defect are final for their record; a code change then proves the new candidate', { skip: WIN_SKIP }, (t) => {
  for (const final of ['flaky_test', 'implementation_defect']) {
    const { fx, git } = run(t, { command: node("process.exit(require('fs').existsSync('fixed.txt') ? 0 : 1)") });
    assert.equal(fx.gate('prove', {}).out?.ok, false);
    const id = failureId(fx);
    const r = fx.gate('prove', diag(id, final));
    assert.equal(r.out?.code, 'proof_remediation_required', JSON.stringify(r.out));
    const relabel = fx.gate('prove', diag(id, 'transient_infrastructure'));
    assert.equal(relabel.out?.code, 'proof_remediation_required', `a ${final} diagnosis is never relabelled: ` + JSON.stringify(relabel.out));
    assert.equal(proofs(fx), 1, 'nothing re-ran the unchanged code');
    assert.deepEqual(fx.readState().proof_failures[0].diagnoses.map(d => d.classification), [final, 'transient_infrastructure'], 'both diagnoses are recorded');
    writeFileSync(join(fx.repo, 'fixed.txt'), 'fix\n');
    git('add', 'fixed.txt'); git('commit', '-qm', 'remediation on the base');
    assert.equal(fx.gate('prove', {}).out?.code, 'proved', 'the remediated code is proved');
    assert.equal(ship(fx).out?.code, 'ship_ready');
  }
});

test('F9 a branch base whose tip advances (HEAD, merge base and candidate unchanged) does not release the hold', { skip: WIN_SKIP }, (t) => {
  const { fx, git } = run(t, { command: flaky(scratch(t)), config: { base: 'basebr' }, after: (git) => git('branch', 'basebr') });
  const X = fx.candidate();
  assert.equal(fx.gate('prove', {}).out?.ok, false);
  const tree = git('rev-parse', 'basebr^{tree}').stdout.trim();
  const tip = git('commit-tree', tree, '-p', 'basebr', '-m', 'the base branch advances (a fetch)').stdout.trim();
  git('update-ref', 'refs/heads/basebr', tip);
  assert.equal(fx.candidate(), X, 'HEAD and the delta did not move');
  const r = fx.gate('prove', {});
  assert.equal(r.out?.code, 'proof_failure_unresolved', JSON.stringify(r.out));
  assert.equal(proofs(fx), 1);
});

test('F11 ASTF-124 kept: a diagnosis given while a RED is owed refuses with red_missing still among the reasons', { skip: WIN_SKIP }, (t) => {
  const SPEC = 'src/leaf.test.mjs';
  const fx = fixture(t, { commit: true, config: { width: 1, testCommands: { unit: node('process.exit(0)') } },
    nodes: [{ id: 'r', writes: [SPEC], redSpecs: [{ file: SPEC, name: 'leaf' }] }], behaviour: { r: { write: { [SPEC]: "import test from 'node:test';\ntest('leaf', () => {});\n" } } } });
  const git = gitIn(fx.repo);
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  const r = fx.gate('ship-ready', diag('proof-failure-1-00000000', 'transient_infrastructure'));
  assert.equal(r.out?.code, 'proof_diagnosis_invalid', JSON.stringify(r.out));
  assert.ok(r.out.reasons.includes('red_missing'), JSON.stringify(r.out.reasons));
});

test('F12 a failed entry is recorded even when a later entry of the same run ends in quiescence_unknown', { skip: WIN_SKIP }, async (t) => {
  const fx = fixture(t, { commit: true, config: { width: 1, testCommands: { a: node('process.exit(1)'), b: node('process.exit(2)') } } }); // b fails too: a passing runner left alive is only a leftover note (D10)
  const git = gitIn(fx.repo);
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  const seen = []; // the first runner group (a) is proven gone; the second (b) never is
  const { gate: gateCmd } = await fx.engine(); // the run's pinned engine copy (ASTF-131)
  const r = await gateCmd({ ...fx.ctx({ groupAlive: (pg) => { if (!seen.includes(pg)) seen.push(pg); return seen.indexOf(pg) > 0; } }), gate: 'prove', input: {} });
  assert.equal(r.code, 'quiescence_unknown', JSON.stringify(r));
  const S = fx.readState();
  assert.equal(S.proof_failures?.length, 1, 'the failure of a survived the refusal');
  assert.deepEqual(S.proof_failures[0].failed.map(f => [f.name, f.class, f.exit_code]), [['a', 'verification', 1], ['b', 'verification', 2]],
    'b returned exit 2 before its group went unproven: its own failure is kept too');
});


test('F16 a failed diagnosed re-run supersedes the record it was diagnosed for; after the next diagnosed pass nothing is open at ship time', { skip: WIN_SKIP }, (t) => {
  const dir = scratch(t), f = join(dir, 'count');
  const { fx } = run(t, { command: node(`const fs=require('fs'),f=${JSON.stringify(f)};const n=(fs.existsSync(f)?+fs.readFileSync(f,'utf8'):0)+1;fs.writeFileSync(f,String(n));process.exit(n>=3?0:1)`) });
  assert.equal(fx.gate('prove', {}).out?.ok, false);
  const r1 = failureId(fx, 0);
  assert.equal(fx.gate('prove', diag(r1, 'transient_infrastructure')).out?.ok, false, 'the diagnosed re-run failed again');
  const S1 = fx.readState();
  assert.equal(S1.proof_failures[0].superseded_by, S1.proof_failures[1].id, 'the older record is superseded by the newer one');
  assert.equal(fx.gate('prove', diag(S1.proof_failures[1].id, 'transient_infrastructure')).out?.code, 'proved');
  assert.equal(ship(fx).out?.code, 'ship_ready');
  const S = fx.readState();
  assert.equal(proofShipBlock(S, S.ship_ready.candidate_id, S.ship_ready.seq), null, 'nothing open: publication may proceed');
});

// ASTF-126: a run recorded without config.earlyChecks still proves (and holds a failed proof) at ship-ready.
test('F2 legacy run: a command the runner could not start (spawn ENOENT) is infrastructure: the next call re-runs it without a diagnosis', { skip: WIN_SKIP }, (t) => {
  const tool = join(scratch(t), 'tool');
  const { fx } = run(t, { legacy: true, command: { cmd: tool } });
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false);
  const S = fx.readState();
  assert.equal(S.proof_failures[0].failed[0].class, 'infrastructure', JSON.stringify(S.proof_failures));
  assert.match(S.proof_failures[0].failed[0].error, /failed to start/);
  writeFileSync(tool, '#!/bin/sh\nexit 0\n'); chmodSync(tool, 0o755);
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'ship_ready', JSON.stringify(r.out));
  assert.equal(proofs(fx), 2, 'recovered automatically');
  assert.equal(fx.readState().proof_failures.length, 1, 'the infrastructure failure is kept too');
});

test('F3 legacy run: remediation that moves the code under test (a base commit that fixes the proof) releases the hold; the record stays', { skip: WIN_SKIP }, (t) => {
  const { fx, git } = run(t, { legacy: true, command: node("process.exit(require('fs').existsSync('fixed.txt') ? 0 : 1)") });
  const X = fx.candidate();
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false);
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'proof_failure_unresolved');
  writeFileSync(join(fx.repo, 'fixed.txt'), 'fix\n');
  git('add', 'fixed.txt'); git('commit', '-qm', 'base fixes the build');
  assert.equal(fx.candidate(), X, 'the delta is unchanged; the base moved');
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'ship_ready', JSON.stringify(r.out));
  assert.equal(proofs(fx), 2);
  assert.equal(fx.readState().proof_failures.length, 1);
});

test('F4 legacy run: an environment change alone does not release the hold (it is not the code under test)', { skip: WIN_SKIP }, (t) => {
  const { fx } = run(t, { legacy: true, command: node("process.exit(process.env.FLAKE_MODE === 'bad' ? 1 : 0)") });
  fx.env.FLAKE_MODE = 'bad';
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false);
  delete fx.env.FLAKE_MODE;
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'proof_failure_unresolved', JSON.stringify(r.out));
  assert.equal(proofs(fx), 1);
});

test('F6 legacy run: a diagnosis naming no unresolved failure of this code, or malformed, is refused (no pre-authorization)', { skip: WIN_SKIP }, (t) => {
  const { fx } = run(t, { legacy: true, command: node('process.exit(1)') });
  const early = fx.gate('ship-ready', diag('proof-failure-1-00000000', 'transient_infrastructure'));
  assert.equal(early.out?.code, 'proof_diagnosis_invalid', JSON.stringify(early.out));
  assert.ok(early.out.reasons.includes('missing_local_proof'), "the gate's own reasons are kept: " + JSON.stringify(early.out.reasons));
  assert.equal(proofs(fx), 0, 'nothing ran on a diagnosis given ahead of any failure');
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false);
  const wrong = fx.gate('ship-ready', diag('proof-failure-9-00000000', 'transient_infrastructure'));
  assert.equal(wrong.out?.code, 'proof_diagnosis_invalid', JSON.stringify(wrong.out));
  for (const bad of [diag('proof-failure-1', 'cosmic_rays'), diag('proof-failure-1', 'transient_infrastructure', { diagnosis: ' ' }),
    diag('proof-failure-1', 'transient_infrastructure', { remediation: 'x'.repeat(4001) }), diag('proof-failure-1', 'transient_infrastructure', { approved_by: 'me' }),
    { proof_diagnosis: 'transient' }, { proof_diagnosis: null }]) {
    const r = fx.gate('ship-ready', bad);
    assert.equal(r.status, 1, JSON.stringify(bad) + ' is a usage error: ' + r.stdout + r.stderr);
    assert.match(r.stderr, /bad_input: gate ship-ready: proof_diagnosis/);
  }
  assert.equal(proofs(fx), 1);
  assert.equal(fx.readState().proof_failures[0].diagnoses, undefined, 'nothing invalid was recorded');
});

test('F7 legacy run: a diagnosed re-run that fails again is a new record needing a new diagnosis (no count bound)', { skip: WIN_SKIP }, (t) => {
  const { fx } = run(t, { legacy: true, command: node('process.exit(3)') });
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false);
  for (let i = 1; i <= 3; i++) {
    const id = failureId(fx, i - 1);
    const r = fx.gate('ship-ready', diag(id, 'transient_infrastructure'));
    assert.equal(r.out?.ok, false, JSON.stringify(r.out));
    assert.equal(proofs(fx), i + 1);
    const held = fx.gate('ship-ready', {});
    assert.equal(held.out?.code, 'proof_failure_unresolved');
    assert.ok(held.out.reasons[0].includes(failureId(fx, i)), held.out.reasons[0]);
    assert.equal(fx.gate('ship-ready', diag(id, 'transient_infrastructure')).out?.code, 'proof_diagnosis_invalid', 'the consumed record authorizes nothing');
  }
  assert.equal(fx.readState().proof_failures.length, 4);
});

test('F8 legacy run: flaky_test and implementation_defect are final for their record; a code change then proves the new candidate', { skip: WIN_SKIP }, (t) => {
  for (const final of ['flaky_test', 'implementation_defect']) {
    const { fx, git } = run(t, { legacy: true, command: node("process.exit(require('fs').existsSync('fixed.txt') ? 0 : 1)") });
    assert.equal(fx.gate('ship-ready', {}).out?.ok, false);
    const id = failureId(fx);
    const r = fx.gate('ship-ready', diag(id, final));
    assert.equal(r.out?.code, 'proof_remediation_required', JSON.stringify(r.out));
    const relabel = fx.gate('ship-ready', diag(id, 'transient_infrastructure'));
    assert.equal(relabel.out?.code, 'proof_remediation_required', `a ${final} diagnosis is never relabelled: ` + JSON.stringify(relabel.out));
    assert.equal(proofs(fx), 1, 'nothing re-ran the unchanged code');
    assert.deepEqual(fx.readState().proof_failures[0].diagnoses.map(d => d.classification), [final, 'transient_infrastructure'], 'both diagnoses are recorded');
    writeFileSync(join(fx.repo, 'fixed.txt'), 'fix\n');
    git('add', 'fixed.txt'); git('commit', '-qm', 'remediation on the base');
    assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready', 'the remediated code is proved');
  }
});

test('F9 legacy run: a branch base whose tip advances (HEAD, merge base and candidate unchanged) does not release the hold', { skip: WIN_SKIP }, (t) => {
  const { fx, git } = run(t, { legacy: true, command: flaky(scratch(t)), config: { base: 'basebr' }, after: (git) => git('branch', 'basebr') });
  const X = fx.candidate();
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false);
  const tree = git('rev-parse', 'basebr^{tree}').stdout.trim();
  const tip = git('commit-tree', tree, '-p', 'basebr', '-m', 'the base branch advances (a fetch)').stdout.trim();
  git('update-ref', 'refs/heads/basebr', tip);
  assert.equal(fx.candidate(), X, 'HEAD and the delta did not move');
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'proof_failure_unresolved', JSON.stringify(r.out));
  assert.equal(proofs(fx), 1);
});

test('F16 legacy run: a failed diagnosed re-run supersedes the record it was diagnosed for; after the next diagnosed pass nothing is open at ship time', { skip: WIN_SKIP }, (t) => {
  const dir = scratch(t), f = join(dir, 'count');
  const { fx } = run(t, { legacy: true, command: node(`const fs=require('fs'),f=${JSON.stringify(f)};const n=(fs.existsSync(f)?+fs.readFileSync(f,'utf8'):0)+1;fs.writeFileSync(f,String(n));process.exit(n>=3?0:1)`) });
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false);
  const r1 = failureId(fx, 0);
  assert.equal(fx.gate('ship-ready', diag(r1, 'transient_infrastructure')).out?.ok, false, 'the diagnosed re-run failed again');
  const S1 = fx.readState();
  assert.equal(S1.proof_failures[0].superseded_by, S1.proof_failures[1].id, 'the older record is superseded by the newer one');
  assert.equal(fx.gate('ship-ready', diag(S1.proof_failures[1].id, 'transient_infrastructure')).out?.code, 'ship_ready');
  const S = fx.readState();
  assert.equal(proofShipBlock(S, S.ship_ready.candidate_id, S.ship_ready.seq), null, 'nothing open: publication may proceed');
});

test('F17 recordResult (pure): a typed refusal before the launcher started is infrastructure; once started it is verification', async () => {
  const mk = () => ({ S: { seq: 1, events: [] }, commit: async () => {} });
  const inputs = { candidate_id: 'X', merge_base: 'm' };
  for (const [a, cls] of [[{ attempt_id: 'a1' }, 'infrastructure'], [{ attempt_id: 'a2', pid: 42 }, 'verification']]) {
    const E = mk(), sink = { inputs, phase: 'ship-ready', rec: null };
    await prove.recordResult(E, sink, 'unit', a, { exitCode: null, timedOut: false, error: 'channel unsupported', error_code: 'channel_unsupported' });
    assert.equal(sink.rec.failed[0].class, cls, JSON.stringify(a));
  }
  const E = mk(), sink = { inputs, phase: 'ship-ready', rec: null };
  await prove.recordResult(E, sink, 'unit', { attempt_id: 'a3', pid: 7 }, { exitCode: null, timedOut: false, signal: 'SIGKILL' });
  assert.equal(sink.rec.failed[0].class, 'verification', 'a signal: it ran');
  await prove.recordResult(E, sink, 'lint', { attempt_id: 'a4', pid: 8 }, { exitCode: 0, timedOut: false });
  assert.equal(sink.rec.failed.length, 1, 'a pass writes nothing');
  await prove.recordResult(E, sink, 'win', { attempt_id: 'a5', pid: 9 }, { exitCode: null, timedOut: false, spawn_error: 'ENOENT' });
  assert.equal(sink.rec.failed.at(-1).class, 'infrastructure', 'a start failure whose group stayed unproven (win32) is still a start failure');
});

test('F18 openFailure (pure): a merge base that could not be read, on the record or in the query, matches any (fails closed)', () => {
  const r = (merge_base, extra = {}) => ({ id: 'r', candidate_id: 'X', merge_base, failed: [{ name: 'u', class: 'verification' }], ...extra });
  assert.equal(openFailure({ proof_failures: [r('M')] }, 'X', 'M')?.id, 'r');
  assert.equal(openFailure({ proof_failures: [r('M')] }, 'X', null)?.id, 'r', 'the lookup failed now: the hold is not released');
  assert.equal(openFailure({ proof_failures: [r(null)] }, 'X', 'N')?.id, 'r');
  assert.equal(openFailure({ proof_failures: [r('M')] }, 'X', 'N'), null, 'a new merge base (a rebase) is remediation');
  assert.equal(openFailure({ proof_failures: [r('M')] }, 'Y', null), null, 'another candidate is never held');
  assert.equal(openFailure({ proof_failures: [r('M', { rerun: { seq: 1 } })] }, 'X', 'M'), null);
  assert.equal(openFailure({ proof_failures: [r('M', { superseded_by: 'r2' })] }, 'X', 'M'), null);
  assert.equal(openFailure({ proof_failures: [{ ...r('M'), failed: [{ name: 'u', class: 'infrastructure' }] }] }, 'X', 'M'), null);
});

test('F19 ASTF-124 kept: an owed RED is reported beside a security refusal (reassess_stale), with or without a diagnosis', { skip: WIN_SKIP }, (t) => {
  const SPEC = 'src/leaf.test.mjs', p = policy2();
  const fx = fixture(t, { commit: true, ...p, config: { width: 1, testCommands: { unit: node('process.exit(0)') }, ...p.config },
    nodes: [{ id: 'r', writes: [SPEC], redSpecs: [{ file: SPEC, name: 'leaf' }] }], behaviour: { r: { write: { [SPEC]: "import test from 'node:test';\ntest('leaf', () => {});\n" } } } });
  const git = gitIn(fx.repo);
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  const plain = fx.gate('ship-ready', {});
  assert.ok(plain.out?.ok === false && plain.out.reasons.some(r => /without accepted RED: r/.test(r)), JSON.stringify(plain.out));
  const withDiag = fx.gate('ship-ready', diag('proof-failure-1-00000000', 'transient_infrastructure'));
  assert.equal(withDiag.out?.code, 'proof_diagnosis_invalid', JSON.stringify(withDiag.out));
  assert.ok(withDiag.out.reasons.some(r => /without accepted RED: r/.test(r)), JSON.stringify(withDiag.out.reasons));
});

test('F15 an env shebang whose lookup the resolver cannot model (an assignment, another option, a quoted name) leaves the script unresolved', { skip: WIN_SKIP }, (t) => {
  const dir = scratch(t);
  let n = 0;
  const script = (line) => { const f = join(dir, `s${++n}`); writeFileSync(f, `${line}\nexit 0\n`); chmodSync(f, 0o755); return f; };
  const env = { PATH: process.env.PATH };
  const sh = prove.resolveExecutable('sh', env, dir, 'darwin');
  const viaEnv = { ...sh, env: prove.resolveExecutable('/usr/bin/env', env, dir, 'darwin') }; // both files exec runs
  assert.deepEqual(prove.resolveExecutable(script('#!/usr/bin/env sh'), env, dir, 'darwin')?.interpreter, viaEnv, 'control: env sh is sh on PATH');
  assert.deepEqual(prove.resolveExecutable(script('#!/usr/bin/env -S sh -e'), env, dir, 'darwin')?.interpreter, viaEnv, 'env -S sh: the command after -S');
  assert.equal(prove.resolveExecutable(script('#!/usr/bin/env -S PATH=/opt/tools sh'), env, dir, 'darwin'), null, 'an assignment changes the lookup');
  assert.equal(prove.resolveExecutable(script('#!/usr/bin/env -i sh'), env, dir, 'darwin'), null, 'another option');
  assert.equal(prove.resolveExecutable(script('#!/usr/bin/env -S "sh"'), env, dir, 'darwin'), null, 'a quoted name');
  assert.equal(prove.resolveExecutable(script('#!/usr/bin/env'), env, dir, 'darwin'), null, 'no command');
  assert.equal(prove.resolveExecutable(script('#!/usr/bin/env sh'), {}, dir, 'darwin'), null, 'no PATH: env finds nothing to bind');
});
