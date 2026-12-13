/**
 * PR-4b (STAB S3-min, P4) base and candidate succession (engine-succession.mjs), driven through the REAL engine CLI on a temp
 * repository with a bare `origin` (engine-test-fixture.mjs withOrigin). No network, no Docker. C2 SAFE DEFAULT (a): every
 * generation that follows a review gets ONE generation-authorized fresh full review; there is no assessment and no retention.
 * The §8 P4 negatives and §14.4 #7:
 *
 *   P4-1  base move after the freeze -> in-run generation (policy twin 417), RED renewed in a worktree of the new base (parser 2
 *         recorded), a generation-authorized fresh review (no RETRY written), the proof re-run, SHIP_READY; 0 restarts; the
 *         predecessor head retained by a run-private ref; no declared path overlaps the base delta and a full re-review is
 *         still demanded (no assessment input exists); a real node assert-diff elision (the 348 shape) earns RED
 *   P4-4  chmod without a record -> refused; with a kind mode record -> a recorded generation
 *   P4-5  a corrected spec after BUILD -> RED renewed on the base, no hand revert
 *   P4-7  overlay and environment: a candidate-changed helper -> refused; a new client file -> Blocked without a designed
 *         harness; no checkout node_modules ancestor; no declared environment -> red_baseline_missing (Blocked); a declared
 *         setup prepares the base worktree (base dependencies, never the checkout's), a failing setup refuses
 *   P4-8  crash at each point of the transition: exactly one authoritative generation; --prepare retains the pre-rebase head
 *   P4-9  a finding's third failed review -> a further review-opening generation needs an RCA record (no review-reset loophole)
 *   P4-10 guards: a run without the flag keeps its frozen route, wording and refusals; DAG validation; the policy twin
 *   P4-11 units: two consecutive base moves rebind unit evidence; re-checks spend no ceiling and count no storm
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync, readdirSync, realpathSync, mkdtempSync, statSync, rmSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { POSIX, fixture, withOrigin, passReview, failReview, confirmReview, asLegacyRun } from './engine-test-fixture.mjs';
import { findingRecurrence, rcaCandidates } from './gate.mjs';
import { validateEngineDag } from './engine-dag.mjs';
import { tmpDir } from './lib/test-tmp.test-helper.mjs';

const J = JSON.stringify;
const SKIP = POSIX ? false : 'POSIX process groups (Windows quiescence is unknown)';
/** win32: symlinks need privileges, there is no exec bit, and file systems are case-insensitive by default (D-RED export semantics are POSIX-only). */
const FS_SKIP = POSIX ? false : 'platform_unsupported: POSIX file semantics (symlinks, exec bit, case-sensitive names) on win32';
const CANDIDATE_CLI = fileURLToPath(new URL('./candidate-id.mjs', import.meta.url));
const engine = () => import('./run-engine.mjs');
const PIN = { base: 'main', pinnedBase: { remote: 'origin' } };
const SUCCESSION = { ...PIN, succession: { version: 1 }, redEnvironment: { setup: [] } };
const TAP = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'spec/red.test.mjs'], format: 'tap' };
const PASS = { cmd: process.execPath, args: ['-e', ''] };
const digestOf = (b) => 'sha256:' + createHash('sha256').update(b).digest('hex');

/** The spec: a deepStrictEqual over 30 rows, so node's assert diff elides lines with a 4-space `...` (the 348 shape). */
const spec = (extra = '', from = '../src/impl.mjs') => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '${from}';\n${extra}`
  + "const rows = (v) => Array.from({ length: 30 }, (_, i) => ({ i, label: 'row ' + i, v: i === 29 ? v : 0 }));\n"
  + "test('fails on assertion', () => { assert.deepStrictEqual(rows(value()), rows(2)); });\n";
const IMPL_V1 = 'export const value = () => 1;\n', IMPL_V2 = 'export const value = () => 2;\n';

/**
 * A pinned run on a repo with origin: the base commit carries src/impl.mjs v1; node r writes the RED spec, node impl (after r)
 * writes v2. `config` replaces the run config (SUCCESSION by default). Returns { fx, o }.
 */
function run(t, { config = SUCCESSION, nodes, behaviour, base = { 'src/impl.mjs': IMPL_V1 }, testCommands = { unit: TAP } } = {}) {
  const fx = fixture(t, { config: { width: 1, testCommands, ...config },
    nodes: nodes ?? [{ id: 'r', writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
      { id: 'impl', deps: ['r'], reads: ['docs/in.txt'], writes: ['src/impl.mjs'] }],
    behaviour: behaviour ?? { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  for (const [p, c] of Object.entries(base)) { mkdirSync(join(fx.repo, dirname(p)), { recursive: true }); writeFileSync(join(fx.repo, p), c); }
  const o = withOrigin(fx);
  o.feature();
  return { fx, o };
}
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
/** G11: nothing could be asserted on the base: recorded with the comparison's own code, never credited. */
const notCompared = (fx, r, comparison) => {
  ok(r);
  assert.deepEqual([r.out.code, r.out.comparison], ['red_not_comparable', comparison], r.stdout);
  assert.equal(stateOf(fx).gates.red.r, undefined);
  return r;
};
const refused = (r, code) => { assert.equal(r.status, 2, `want ${code}: ${r.stdout}${r.stderr}`); assert.equal(r.out?.code, code, r.stdout); return r; };
const durableFile = (fx) => join(fx.repo, '.git', 'ai-skills', 'ship-ticket', 'runs', 'T-1', 'state.json');
const stateOf = (fx, durable = true) => JSON.parse(readFileSync(durable ? durableFile(fx) : fx.stateFile(), 'utf8'));
const candidate = (fx, S) => {
  const r = spawnSync(process.execPath, [CANDIDATE_CLI, '--repo', fx.repo, '--base', S.base.merge_base, '--exclude', '.specs/plans/T-1.md', '--exclude', 'session-log.md'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).candidate_id;
};
const succeed = (fx, input, flags = {}) => {
  if (input === undefined) return fx.cli('succeed', flags);
  const file = join(fx.root, `succeed-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(input));
  return fx.cli('succeed', { input: file, ...flags });
};
/** The registered worktrees of the fixture repo (the RED base worktree is removed on every exit path). */
const worktrees = (o) => o.git('worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length;
/** init, drive r, RED (on the base worktree), drive impl, original PASS review, ship-ready. */
function shipped(fx, durable = true, { legacy = false } = {}) {
  ok(fx.cli('init', { dag: fx.dagFile }), 'init');
  if (legacy) asLegacyRun(fx);
  ok(fx.cli('drive'), 'drive r');
  ok(fx.gate('red', { node: 'r', command: 'unit' }), 'RED');
  const d = fx.cli('drive');
  ok(d, 'drive impl');
  assert.equal(d.out.outcome, 'done', JSON.stringify(d.out));
  ok(fx.gate('review', passReview('rx1', candidate(fx, stateOf(fx, durable)))), 'review');
  const s = fx.gate('ship-ready', {});
  ok(s, 'ship-ready');
  assert.equal(s.out.code, 'ship_ready', s.stdout);
  return stateOf(fx, durable);
}
/** Commit the ticket work, push `files` to origin as another developer would, fetch and rebase the ticket branch onto it. */
function baseMoves(fx, o, files, { commit = true } = {}) {
  if (commit) { o.git('add', '-A'); o.git('commit', '-q', '--allow-empty', '-m', 'ticket work'); }
  const up = join(fx.root, 'upstream');
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@example.com', ...a], { cwd: up, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('pull', '-q', 'origin', 'main');
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(up, dirname(p)), { recursive: true }); writeFileSync(join(up, p), c); }
  git('add', '-A'); git('commit', '-q', '-m', 'predecessor merged'); git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  o.fetch();
  o.pre = o.sha('HEAD'); // the ticket tip the rebase rewrites
  o.git('rebase', '-q', 'origin/main');
  return o.sha('origin/main');
}
// ---------------------------------------------------------------------------

for (const legacy of [false, true]) test(`P4-1${legacy ? ' legacy run' : ''} base move after the freeze: in-run generation, RED renewed on the new base, generation-authorized review, proof re-run; 0 restarts`, { skip: SKIP }, (t) => {
  const { fx, o } = run(t);
  const before = shipped(fx, true, { legacy });
  assert.equal(before.policy_version, legacy ? 417 : 517, 'a succession run records the succession twin of the pinned durable row (17 + 400, + 100 early checks)');
  assert.equal(before.gates.red.r.parser, 2, 'the RED evidence names the parser that read it');
  const redOut = readFileSync(join(fx.repo, '.git', 'ai-skills', 'ship-ticket', 'runs', 'T-1', 'attempts', `${before.gates.red.r.attempt_id}.out`), 'utf8');
  assert.ok(/\n {4}\.\.\.\n/.test(redOut) && /Skipped lines/.test(redOut), 'the 348 shape: the runner output carries the 4-space elision line, and RED was accepted');
  assert.equal(before.gates.red.r.base_tree.commit, before.base.merge_base, 'RED ran in a worktree of the approved base, not on the candidate');
  assert.equal(worktrees(o), 1, 'the RED base worktree is removed after RED');
  const newTip = baseMoves(fx, o, { 'upstream/f1.txt': 'merged predecessor\n' });
  if (!legacy) {
    refused(fx.gate('ship-ready', {}), 'prove_required'); // the candidate against the OLD pin now carries the base delta: it was never proven
    fx.gate('prove', {});
  }
  refused(fx.gate('ship-ready', {}), 'candidate_mismatch'); // and proving it does not make it the reviewed one
  const p = succeed(fx, undefined, { plan: 'true' });
  ok(p, 'plan');
  assert.deepEqual([p.out.transition.kind, p.out.transition.base_moved, p.out.transition.review_required], ['base', true, true]);
  // the actual base delta (no declared path overlaps it), never a declared-path intersection; and there is no assessment input
  assert.deepEqual(p.out.transition.base_delta, [{ path: 'upstream/f1.txt', status: 'A' }]);
  refused(succeed(fx, { kind: 'base', reason: 'rebase', assessment: { brief_digest: 'x', assessors: [] } }), 'bad_input');
  assert.equal(stateOf(fx).succession.g, 0, 'a refused record installs no generation');
  const g = succeed(fx, { kind: 'base', reason: 'predecessor merged; ticket branch rebased' });
  ok(g, 'succeed');
  assert.equal(g.out.code, 'generation_recorded');
  let S = stateOf(fx);
  assert.equal(S.run_id, 'run-1', 'same run');
  assert.equal(S.base.sha, newTip);
  assert.equal(S.base.merge_base, newTip);
  const gen = S.succession.generations[0];
  assert.deepEqual({ g: gen.g, kind: gen.kind, old: gen.old.base, new: gen.new.base }, { g: 1, kind: 'base', old: before.base.merge_base, new: newTip });
  assert.deepEqual(gen.delta.base.map(e => [e.status, e.path]), [['A', 'upstream/f1.txt']]);
  assert.equal(gen.review_required, true, 'C2 (a): a full fresh review');
  assert.equal('retention' in gen, false, 'no retention field exists');
  assert.deepEqual(gen.invalidated.red, ['r']);
  assert.notEqual(o.gitRaw('merge-base', '--is-ancestor', o.pre, 'HEAD').status, 0, 'the rebase rewrote the ticket commit');
  assert.deepEqual([gen.git.old_head, gen.git.old_head_source, gen.git.preserved], [o.pre, 'orig_head', true], 'without --prepare, the rewritten tip (ORIG_HEAD) is found');
  assert.equal(o.sha(gen.git.retained_ref), o.pre, 'the rewritten predecessor commit is retained by a run-private ref');
  assert.equal(o.gitRaw('merge-base', '--is-ancestor', before.succession.head, gen.git.retained_ref).status, 0, 'it descends from the head recorded at the freeze');
  assert.equal(gen.git.new_head, o.sha('HEAD'));
  assert.equal(S.succession.transition, undefined, 'the transition record is gone in the same commit');
  assert.equal(S.local_proof, null);
  assert.equal(S.ship_ready, undefined);
  assert.equal(S.gates.red.r, undefined, 'the predecessor RED no longer binds');
  refused(fx.gate('ship-ready', {}), 'red_renewal_pending');
  // RED renewed in-run on the NEW base (its src/impl.mjs is still v1): accepted with no hand revert of the implementation
  ok(fx.gate('red', { node: 'r', command: 'unit' }), 'RED renewal');
  S = stateOf(fx);
  assert.equal(S.gates.red.r.base_commit, newTip);
  assert.equal(S.gates.red.r.base_tree.commit, newTip);
  assert.equal(S.succession.generations[0].renewed.red.r, S.gates.red.r.attempt_id);
  assert.equal(readFileSync(join(fx.repo, 'src', 'impl.mjs'), 'utf8'), IMPL_V2, 'the work tree keeps the implementation');
  refused(fx.gate('ship-ready', {}), 'review_generation_stale');
  const cand = candidate(fx, S);
  // a fresh original without the generation still needs an owner RETRY (frozen rule); naming the generation is authorized once
  refused(fx.gate('review', passReview('rx2', cand)), 'retry_unauthorized');
  ok(fx.gate('review', passReview('rx2', cand, { generation: 1 })), 'generation-authorized review');
  refused(fx.gate('review', passReview('rx3', cand, { generation: 1 })), 'retry_unauthorized');
  const ship = fx.gate('ship-ready', {});
  ok(ship, 'ship-ready on the new base');
  assert.equal(ship.out.code, 'ship_ready');
  S = stateOf(fx);
  assert.equal(legacy ? S.local_proof.base_commit : S.local_proof.inputs.merge_base, newTip, 'the proof is bound to the new base');
  if (legacy) assert.equal(S.local_proof.generation, 1);
  else assert.deepEqual([S.early_checks.base_commit, S.local_proof.generation], [newTip, S.prove_generation.id]);
  assert.equal(S.review_chain.filter(r => r.kind === 'retry').length, 0, 'no RETRY record');
  const planText = readFileSync(fx.planFile, 'utf8');
  assert.equal((planText.match(/"event":"START"/g) ?? []).length, 1, '0 restarts: still the one START');
  assert.ok(!/"event":"RETRY"/.test(planText), 'the engine wrote no RETRY');
  assert.ok(/"event":"GENERATION"/.test(planText), 'the generation is reported in RUN-STATE');
  assert.ok(/"event":"SHIP_READY","event_id":"ship-ready-[^"]+-g1"[^\n]*"generation":1/.test(planText), 'each generation has its own SHIP_READY');
});

test('P4-4 chmod after the freeze: no record -> refused; a mode record -> a recorded generation and a fresh review', { skip: SKIP }, (t) => {
  const { fx } = run(t);
  shipped(fx);
  chmodSync(join(fx.repo, 'src', 'impl.mjs'), 0o755);
  refused(succeed(fx, {}), 'succession_record_missing');
  refused(succeed(fx, { kind: 'correction', reason: 'chmod', paths: ['src/impl.mjs'] }), 'succession_record_mismatch');
  refused(succeed(fx, { kind: 'mode', reason: 'chmod', paths: ['src/other.mjs'] }), 'succession_record_mismatch');
  refused(succeed(fx, { kind: 'mode', reason: 'chmod', paths: ['src/impl.mjs'], candidate: '0'.repeat(64) }), 'succession_candidate_moved'); // ASTF-203: not the tree the caller named
  const g = succeed(fx, { kind: 'mode', reason: 'repair worker set the exec bit; recorded instead of an owner RETRY', paths: ['src/impl.mjs'] });
  ok(g);
  const gen = g.out.generation;
  assert.deepEqual(gen.delta.candidate.map(d => [d.path, d.change, d.old.mode, d.new.mode]), [['src/impl.mjs', 'mode', '100644', '100755']]);
  assert.deepEqual(gen.invalidated.red, [], 'the spec bytes are unchanged: RED stays');
  assert.equal(gen.review_required, true);
  const S = stateOf(fx);
  ok(fx.gate('review', passReview('rx2', candidate(fx, S), { generation: 1 })));
  const ship = fx.gate('ship-ready', {});
  ok(ship);
  assert.equal(ship.out.code, 'ship_ready');
});

test('P4-5 a corrected spec after BUILD: a correction generation and RED renewed on the base, with no hand revert', { skip: SKIP }, (t) => {
  const { fx } = run(t);
  shipped(fx);
  writeFileSync(join(fx.repo, 'spec', 'red.test.mjs'), spec('// corrected after BUILD: the expected rows are built the same way\n'));
  refused(succeed(fx, { kind: 'correction', reason: 'spec fix', paths: ['spec/red.test.mjs'], rca: 'x' }), 'bad_input');
  const g = succeed(fx, { kind: 'correction', reason: 'the spec named the wrong rows', paths: ['spec/red.test.mjs'] });
  ok(g);
  assert.deepEqual(g.out.generation.invalidated.red, ['r']);
  ok(fx.gate('red', { node: 'r', command: 'unit' }), 'RED renewed on the base worktree while the implementation stays in the work tree');
  assert.equal(readFileSync(join(fx.repo, 'src', 'impl.mjs'), 'utf8'), IMPL_V2);
  assert.equal(stateOf(fx).gates.red.r.spec_digests['spec/red.test.mjs'], digestOf(readFileSync(join(fx.repo, 'spec', 'red.test.mjs'))));
});

test('P4-7 overlay rules: a candidate-changed helper is refused', { skip: SKIP }, (t) => {
  const helperSpec = spec().replace("import { value } from '../src/impl.mjs';", "import { value } from '../src/impl.mjs';\nimport { rows as _r } from '../test/helpers/h.mjs';");
  const { fx } = run(t, { base: { 'src/impl.mjs': IMPL_V1, 'test/helpers/h.mjs': 'export const rows = 1;\n' },
    nodes: [{ id: 'other', writes: ['test/helpers'] }, { id: 'r', deps: ['other'], writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
      { id: 'impl', deps: ['r'], writes: ['src/impl.mjs'] }],
    behaviour: { other: { write: { 'test/helpers/h.mjs': 'export const rows = 2;\n' } }, r: { write: { 'spec/red.test.mjs': helperSpec } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive')); ok(fx.cli('drive'));
  refused(fx.gate('red', { node: 'r', command: 'unit' }), 'red_helper_dependency');
});

test('P4-7b a spec importing a file the implementation adds: no comparison without redBaseline, compared with a designed harness', { skip: SKIP }, (t) => {
  const clientSpec = spec().replace('../src/impl.mjs', '../src/new-client.mjs');
  for (const harness of [false, true]) {
    const { fx } = run(t, { base: {},
      nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }],
        ...(harness ? { redBaseline: [{ path: 'src/new-client.mjs', harness: 'spec/harness/new-client.baseline.mjs' }] } : {}) },
      { id: 'impl', deps: ['r'], writes: ['src/new-client.mjs'] }],
      behaviour: { r: { write: { 'spec/red.test.mjs': clientSpec, 'spec/harness/new-client.baseline.mjs': IMPL_V1 } }, impl: { write: { 'src/new-client.mjs': IMPL_V2 } } } });
    ok(fx.cli('init', { dag: fx.dagFile }));
    ok(fx.cli('drive'));
    const r = fx.gate('red', { node: 'r', command: 'unit' });
    if (!harness) notCompared(fx, r, 'red_baseline_missing');
    else {
      ok(r, 'RED with the designed baseline harness');
      assert.deepEqual(stateOf(fx).gates.red.r.base_tree.overlay.map(x => [x.path, x.from]),
        [['spec/harness/new-client.baseline.mjs', 'spec/harness/new-client.baseline.mjs'], ['spec/red.test.mjs', 'spec/red.test.mjs'], ['src/new-client.mjs', 'spec/harness/new-client.baseline.mjs']],
        'every changed file of the RED node\'s own writes is overlaid (round 2), plus the designed harness at the client path');
    }
  }
});

test('P4-7c the base worktree resolves no bare import from the checkout (no node_modules ancestor): the spec cannot load candidate dependencies', { skip: SKIP }, (t) => {
  const { fx } = run(t, { base: { '.gitignore': 'node_modules\n', 'src/impl.mjs': IMPL_V1 },
    behaviour: { r: { write: { 'spec/red.test.mjs': spec('', 'leak-pkg') } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  mkdirSync(join(fx.repo, 'node_modules', 'leak-pkg'), { recursive: true });
  writeFileSync(join(fx.repo, 'node_modules', 'leak-pkg', 'package.json'), JSON.stringify({ name: 'leak-pkg', type: 'module', exports: './index.js' }));
  writeFileSync(join(fx.repo, 'node_modules', 'leak-pkg', 'index.js'), 'export const value = () => 1;\n'); // would make the spec fail "on the base"
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  notCompared(fx, fx.gate('red', { node: 'r', command: 'unit' }), 'non_assertion_failure'); // a load failure: setup, never RED credit
});

test('P4-7d no declared RED environment -> red_baseline_missing (Blocked), never an accepted RED', { skip: SKIP }, (t) => {
  const { fx, o } = run(t, { config: { ...PIN, succession: { version: 1 } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const r = refused(fx.gate('red', { node: 'r', command: 'unit' }), 'red_baseline_missing');
  assert.equal(r.out.judgment_point, true);
  assert.match(r.out.reasons[0], /no declared RED environment/);
  assert.equal(stateOf(fx).gates.red.r, undefined);
  assert.equal(worktrees(o), 1);
});

test('P4-7e a declared setup prepares the base worktree with BASE dependencies (never the checkout\'s); a failing setup refuses', { skip: SKIP }, (t) => {
  // the base vendors dep-pkg v1; the declared setup installs it into the base worktree (an `npm ci` stand-in). The checkout's own
  // node_modules carries dep-pkg v2, which would make the spec PASS: had RED linked candidate dependencies it would be refused.
  const install = { cmd: process.execPath, args: ['-e', "require('fs').cpSync('vendor/dep-pkg', 'node_modules/dep-pkg', { recursive: true })"] };
  const pkg = (v) => ({ 'package.json': JSON.stringify({ name: 'dep-pkg', type: 'module', exports: './index.js' }), 'index.js': `export const value = () => ${v};\n` });
  const base = { '.gitignore': 'node_modules\n', 'src/impl.mjs': IMPL_V1, ...Object.fromEntries(Object.entries(pkg(1)).map(([f, c]) => [`vendor/dep-pkg/${f}`, c])) };
  for (const failing of [false, true]) {
    const { fx, o } = run(t, { base, config: { ...PIN, succession: { version: 1 }, redEnvironment: { setup: failing ? [{ cmd: process.execPath, args: ['-e', 'process.exit(3)'] }] : [install] } },
      behaviour: { r: { write: { 'spec/red.test.mjs': spec('', 'dep-pkg') } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
    for (const [f, c] of Object.entries(pkg(2))) { mkdirSync(join(fx.repo, 'node_modules', 'dep-pkg'), { recursive: true }); writeFileSync(join(fx.repo, 'node_modules', 'dep-pkg', f), c); }
    ok(fx.cli('init', { dag: fx.dagFile }));
    ok(fx.cli('drive'));
    const r = fx.gate('red', { node: 'r', command: 'unit' });
    const S = stateOf(fx);
    const setups = S.attempts.filter(a => a.kind === 'gate-red' && a.setup === 0);
    assert.equal(setups.length, 1, 'the setup ran once under the runner protocol');
    assert.ok(setups[0].deadline && setups[0].status === 'exited', 'with a persisted deadline, retired');
    if (failing) { refused(r, 'red_environment_failed'); assert.equal(S.gates.red.r, undefined); }
    else {
      ok(r, 'RED on the base with the base dependency');
      assert.deepEqual(S.gates.red.r.base_tree.environment.steps.map(s => s.exit_code), [0]);
      assert.match(S.gates.red.r.base_tree.environment.digest, /^sha256:[0-9a-f]{64}$/);
    }
    assert.equal(worktrees(o), 1, 'the base worktree is removed on every path');
  }
});

test('P4-8 crash at each point of the transition: the predecessor stays authoritative; exactly one generation commits', { skip: SKIP }, async (t) => {
  const { fx, o } = run(t);
  const before = shipped(fx);
  baseMoves(fx, o, { 'upstream/f1.txt': 'x\n' });
  const { succeed: succeedCmd } = await fx.engine(); // ASTF-131: the run is pinned by its CLI init
  const input = { kind: 'base', reason: 'rebase' };
  const crashAt = (name) => ({ boundary: async (b) => { if (b === name) throw new Error(`crash at ${name}`); } });
  const ref = (S) => o.gitRaw('rev-parse', '--verify', '--quiet', S.succession.transition.retained_ref);
  // point 1: transition recorded (prepared), ref not yet created
  await assert.rejects(succeedCmd(fx.ctx({ input, hooks: crashAt('succession-prepared') })), /crash at succession-prepared/);
  let S = stateOf(fx);
  assert.deepEqual([S.succession.g, S.succession.transition.phase, S.succession.transition.g], [0, 'prepared', 1]);
  assert.equal(ref(S).status, 1, 'no retained ref yet');
  assert.ok(S.gates.red.r && S.ship_ready && S.base.merge_base === before.base.merge_base, 'the predecessor is what the gates read');
  // point 2: ref created, nothing installed
  await assert.rejects(succeedCmd(fx.ctx({ input, hooks: crashAt('succession-retained') })), /crash at succession-retained/);
  S = stateOf(fx);
  assert.equal(ref(S).stdout.trim(), o.pre);
  assert.equal(S.succession.g, 0);
  // point 3: successor built, crash just before its one commit (also a throwing beforeCommit)
  await assert.rejects(succeedCmd(fx.ctx({ input, hooks: crashAt('succession-commit') })), /crash at succession-commit/);
  await assert.rejects(succeedCmd(fx.ctx({ input, beforeSuccessionCommit: () => { throw new Error('crash before commit'); } })), /crash before commit/);
  S = stateOf(fx);
  assert.deepEqual([S.succession.g, S.succession.generations.length, S.succession.transition.phase], [0, 0, 'prepared']);
  assert.ok(S.gates.red.r && S.ship_ready, 'still the predecessor');
  const st = fx.cli('status');
  assert.equal(st.out.succession.phase, 'prepared');
  // the resumed transition commits exactly once, idempotently over the existing ref
  ok(succeed(fx, input), 'resumed');
  S = stateOf(fx);
  assert.deepEqual([S.succession.g, S.succession.generations.length, S.succession.transition], [1, 1, undefined]);
  assert.equal(o.sha(S.succession.generations[0].git.retained_ref), o.pre);
  refused(succeed(fx, input), 'succession_nothing_changed'); // a repeat never records a second generation
  assert.equal(stateOf(fx).succession.generations.length, 1);
});

test('P4-8b --prepare before a destructive rebase retains the pre-rebase head; the generation then records old and new OIDs', { skip: SKIP }, (t) => {
  const { fx, o } = run(t);
  shipped(fx);
  o.git('add', '-A'); o.git('commit', '-q', '-m', 'ticket work');
  const preRebase = o.sha('HEAD');
  const p = succeed(fx, undefined, { prepare: 'true' });
  ok(p, 'prepare');
  assert.equal(p.out.transition.old_head, preRebase);
  assert.equal(o.sha(p.out.transition.retained_ref), preRebase);
  baseMoves(fx, o, { 'upstream/f1.txt': 'x\n' }, { commit: false });
  assert.notEqual(o.gitRaw('merge-base', '--is-ancestor', preRebase, 'HEAD').status, 0, 'the rebase rewrote the ticket commit');
  const g = succeed(fx, { kind: 'base', reason: 'rebase' });
  ok(g);
  assert.deepEqual([g.out.generation.git.old_head, g.out.generation.git.old_head_source, g.out.generation.git.new_head, g.out.generation.git.preserved], [preRebase, 'prepare', o.sha('HEAD'), true]);
  assert.equal(o.sha(g.out.generation.git.retained_ref), preRebase, 'the rewritten predecessor commit stays reachable');
});

test('P4-9 real FAIL rounds across generations: a moved base never ships an unfinished review line; an RCA is the way past a third failure of one finding (ASTF-137)', { skip: SKIP }, (t) => {
  const { fx, o } = run(t, { behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } },
    fix: { write: { 'src/impl.mjs': IMPL_V2 + '// fix 1\n' } }, fix2: { write: { 'src/impl.mjs': IMPL_V2 + '// fix 2\n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx1', candidate(fx, stateOf(fx)), 'src/impl.mjs', fx.prompt('fix'), { distinct: true, approach: 'patch the formatter' })), 'round 1 FAIL');
  const repaired = fx.cli('drive');
  ok(repaired, 'repair 1');
  assert.equal(repaired.out.repairs[0].state, 'done');
  // the base moves between the repair and its confirmation: the generation opens a full review
  baseMoves(fx, o, { 'upstream/f1.txt': 'x\n' });
  const g1 = succeed(fx, { kind: 'base', reason: 'rebase mid-repair' });
  ok(g1);
  assert.equal(g1.out.generation.review_required, true, 'an unfinished review line is still a review to renew');
  ok(fx.gate('red', { node: 'r', command: 'unit' }), 'RED renewed');
  const c = candidate(fx, stateOf(fx));
  ok(fx.gate('review', confirmReview('rx1', c)), 'the old line confirms');
  refused(fx.gate('ship-ready', {}), 'review_generation_stale'); // a confirmation of the predecessor line never carries ship past the generation
  refused(fx.gate('review', judged(failReview('rx2', c, 'src/impl.mjs', fx.prompt('fix2')), { distinct: true })), 'retry_unauthorized'); // without generation: 1
  refused(fx.gate('review', { ...failReview('rx2', c, 'src/impl.mjs', fx.prompt('fix2'), {}), generation: 1 }), 'incomplete_contract'); // ASTF-137: the same file as an earlier fix finding: the reconciler must say repeats or distinct
  ok(fx.gate('review', { ...judged(failReview('rx2', c, 'src/impl.mjs', fx.prompt('fix2')), { distinct: true }), generation: 1 }), 'round 2: the generation-authorized original FAILs');
  ok(fx.cli('drive'), 'repair 2');
  // a mode generation after two failed rounds on DIFFERENT findings needs no RCA
  chmodSync(join(fx.repo, 'src', 'impl.mjs'), 0o755);
  const g2 = succeed(fx, { kind: 'mode', reason: 'exec bit', paths: ['src/impl.mjs'] });
  ok(g2, 'no finding has failed three times: no RCA');
  assert.equal(g2.out.generation.rca, undefined);
  assert.equal(stateOf(fx).review_chain.filter(r => r.outcome === 'FAIL').length, 2, 'the chain is append-only across generations');
});

/** A fix disposition row with the reconciler's identity judgment (repeats / distinct) and approach merged in. */
/** The independent reviewer's verdict on an RCA remedy (BRD 12.9, 12.10): carried out, and a materially changed approach. */
const verdict = (review, over = {}) => ({ ...review, primary: { ...review.primary, rca_verdict: { remedy_carried_out: true, approach_changed: true, evidence: 'src/impl.mjs now reseeds at the producer; the formatter patch is gone', ...over } } });
function judged(review, row) { return { ...review, reconciliation: { dispositions: review.reconciliation.dispositions.map(d => ({ ...d, ...row })) } }; }
const failConfirm = (rx, c, brief) => ({ ...confirmReview(rx, c), primary: { ...confirmReview(rx, c).primary, outcome: 'FAIL' }, ...(brief ? { repair_prompt_file: brief } : {}) }); // ASTF-215: the brief of the repair a FAIL may open
const RCA = (over = {}) => ({ cause: 'the fix patched the formatter but the stale value comes from the cached fixture', evidence: ['rx1:F1 failed review twice: the patch to the formatter did not hold'],
  remedy: 'invalidate the fixture cache where the value is produced instead of patching the formatter', verification: 'the spec fails before and passes after the cache is invalidated',
  paths: ['src/impl.mjs'], ...over });
const gateRca = (fx, input) => fx.gate('rca', input);
/** ASTF-215: a confirmation FAIL of a finding failed once opens the next repair in the same execution; drive runs it. */
function secondRepair(fx) {
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), 'repair-rx1-2': { write: { 'src/impl.mjs': IMPL_V2 + '// fix 2\n' } } });
  ok(fx.cli('drive'), 'the second repair');
}
/** ASTF-215: ... and its confirmation FAILs too: the finding's third occurrence, so the RCA is required (BRD 12.8-12.10). */
function secondRound(fx) {
  secondRepair(fx);
  const r = fx.gate('review', failConfirm('rx1', candidate(fx, stateOf(fx)), fx.prompt('repair-rx1-2')));
  ok(r, 'the second confirmation FAILs: the third occurrence');
  assert.deepEqual(r.out.rca_required, ['rx1:F1'], r.stdout);
}

test('ASTF-137 (engine): a failed confirmation -> gate rca (substance checked) -> the remedy repair -> a generation records the RCA by digest -> the generation review runs without a RETRY', { skip: SKIP }, (t) => {
  const { fx } = run(t, { behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } }, fix: { write: { 'src/impl.mjs': IMPL_V2 + '// fix 1\n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('review', judged(failReview('rx1', candidate(fx, stateOf(fx)), 'src/impl.mjs', fx.prompt('fix')), { approach: 'patch the formatter' })), 'round 1 FAIL');
  ok(fx.cli('drive'), 'the one repair');
  ok(fx.gate('review', failConfirm('rx1', candidate(fx, stateOf(fx)), fx.prompt('repair-rx1-2'))), 'the confirmation FAILs: the next repair opens (ASTF-215)');
  assert.equal(gateRca(fx, RCA()).out?.code, 'rca_not_due', 'a finding failed twice is no RCA yet: the second repair comes first');
  secondRound(fx);
  assert.equal(stateOf(fx).review_chain.filter(r => r.outcome === 'FAIL').length, 3);
  // substance: machine checks on recorded facts
  const refusedRca = (over, code) => { const r = gateRca(fx, RCA(over)); assert.equal(r.out?.code, code, r.stdout); };
  refusedRca({ cause: '' }, 'incomplete_contract');
  refusedRca({ evidence: ['it was bad'] }, 'rca_not_substantive');
  refusedRca({ evidence: ['see src/impl.mjs'] }, 'rca_not_substantive'); // a path alone is no evidence
  assert.equal(gateRca(fx, RCA({ finding_keys: ['rx1:F1', 'rx9:nope'] })).out.code, 'bad_input'); // one RCA answers exactly the findings owed one (no partial RCA)
  refusedRca({ paths: ['src'] }, 'rca_out_of_scope'); // a parent directory of an approved write is not inside it
  // ASTF-215 (G16): no word comparison refuses an RCA; whether its approach changed is the generation reviewer's verdict below (engine-rca-verdict.test.mjs)
  refusedRca({ paths: ['docs/elsewhere.md'] }, 'rca_out_of_scope');
  const rec = gateRca(fx, RCA());
  ok(rec, rec.stdout);
  assert.equal(rec.out.code, 'rca_recorded');
  const id = rec.out.record.id;
  assert.equal(stateOf(fx).repairs.find(r => r.id === id).rca.digest, rec.out.record.digest, 'the repair carries the digest-bound RCA');
  assert.equal(gateRca(fx, RCA({ remedy: 'a second remedy at the same time, different words' })).out.code, 'rca_pending', 'one remedy at a time');
  chmodSync(join(fx.repo, 'src', 'impl.mjs'), 0o755);
  refused(succeed(fx, { kind: 'mode', reason: 'x', paths: ['src/impl.mjs'] }), 'succession_busy'); // the generation waits for the open remedy repair
  chmodSync(join(fx.repo, 'src', 'impl.mjs'), 0o644);
  // the fixture's fake worker picks its behaviour from a NODE= line of the brief the engine wrote
  writeFileSync(stateOf(fx).repairs.find(r => r.id === id).promptFile, 'NODE=remedy\n');
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), remedy: { write: { 'src/impl.mjs': IMPL_V2 + '// the different approach\n' } } });
  const d = fx.cli('drive');
  ok(d, 'the remedy runs through the carrier');
  assert.equal(stateOf(fx).repairs.find(r => r.id === id).state, 'done');
  assert.equal(stateOf(fx).review_chain.filter(r => r.kind === 'repair').length, 2, 'the remedy records no review-chain repair and no freeze (the two are the finding-bound repairs)');
  const g = succeed(fx, { kind: 'correction', reason: 'RCA remedy', paths: ['src/impl.mjs'] });
  ok(g, g.stdout);
  const gen = g.out.generation;
  assert.deepEqual([gen.rca.digest, gen.rca_repair, gen.rca_answered], [rec.out.record.digest, id, ['rx1:F1@rx1:confirmation', 'rx1:F1@rx1:confirmation-2', 'rx1:F1@rx1:original']], 'the generation binds the RCA by digest and answers the failed records it named (each repair\'s confirmation its own record, ASTF-215)');
  assert.equal(gen.review_required, true);
  // the generation's own review: no RETRY, exactly one
  const c = candidate(fx, stateOf(fx));
  // the generation's review records the independent reviewer's verdict on the remedy: required, and a denial cannot PASS (a restatement is caught HERE, by judgment; ASTF-215 removed the word floor)
  refused(fx.gate('review', { ...passReview('rx-g1', c), generation: 1 }), 'rca_verdict_missing');
  // nor does an owner RETRY skip the verdict: the first original after the RCA generation owes it however it is authorized
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-r', predecessor: stateOf(fx).review_chain.filter(r => r.kind === 'original').at(-1).review_execution, authorized_by: 'owner' });
  refused(fx.gate('review', passReview('rx-r', c)), 'rca_verdict_missing');
  refused(fx.gate('review', { ...verdict(passReview('rx-g1', c), { approach_changed: false }), generation: 1 }), 'rca_verdict_negative');
  refused(fx.gate('review', { ...verdict(passReview('rx-g1', c), { evidence: '' }), generation: 1 }), 'rca_verdict_missing');
  ok(fx.gate('review', { ...verdict(passReview('rx-g1', c)), generation: 1 }), 'the generation review is authorized without a RETRY');
  assert.equal(stateOf(fx).review_chain.filter(r => r.kind === 'retry').length, 0);
  assert.equal(stateOf(fx).review_chain.filter(r => r.outcome === 'FAIL').length, 3, 'the failure history is kept');
});

test('ASTF-215 (engine): a generation review that rejects the RCA remedy and FAILs opens no repair; neither an owner nor a factory RETRY passes the RCA it requires', { skip: SKIP }, (t) => {
  const { fx } = run(t, { behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } }, fix: { write: { 'src/impl.mjs': IMPL_V2 + '// fix 1\n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('review', judged(failReview('rx1', candidate(fx, stateOf(fx)), 'src/impl.mjs', fx.prompt('fix')), { approach: 'patch the formatter' })), 'round 1 FAIL');
  ok(fx.cli('drive'), 'the repair');
  ok(fx.gate('review', failConfirm('rx1', candidate(fx, stateOf(fx)), fx.prompt('repair-rx1-2'))));
  secondRound(fx);
  const rec = gateRca(fx, RCA());
  ok(rec, rec.stdout);
  writeFileSync(stateOf(fx).repairs.find(r => r.id === rec.out.record.id).promptFile, 'NODE=remedy\n');
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), remedy: { write: { 'src/impl.mjs': IMPL_V2 + '// a restated patch\n' } } });
  ok(fx.cli('drive'), 'the remedy');
  ok(succeed(fx, { kind: 'correction', reason: 'RCA remedy', paths: ['src/impl.mjs'] }), 'the generation');
  const c = candidate(fx, stateOf(fx));
  // the bypass: the reviewer finds the remedy restates the old approach and FAILs the finding with a fix row; no ordinary repair may open
  const denied = fx.gate('review', { ...verdict(judged(failReview('rx-g1', c, 'src/impl.mjs', fx.prompt('fix-g1')), { repeats: 'rx1:F1', same_approach: true, evidence: 'the same formatter patch' }), { approach_changed: false }), generation: 1 });
  ok(denied, denied.stdout);
  assert.deepEqual(denied.out.rca_required, ['rx1:F1'], denied.stdout);
  assert.equal(stateOf(fx).repairs.filter(r => r.review_execution === 'rx-g1').length, 0, 'no repair of the rejected approach');
  assert.deepEqual(rcaCandidates(stateOf(fx)).due.map(k => k.key), ['rx1:F1'], 'the RCA is due again');
  for (const [rx, by] of [['rx-o', 'owner'], ['rx-f', 'factory:bounded-retry']]) {
    fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: rx, predecessor: 'rx-g1', authorized_by: by });
    refused(fx.gate('review', verdict(passReview(rx, c))), 'rca_required');
  }
});

test('ASTF-137 (engine): a remedy that changes nothing fails; a new RCA supersedes it (one tier up); the generation records exactly the remedy\'s outcome', { skip: SKIP }, (t) => {
  const { fx } = run(t, { config: { ...SUCCESSION, modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' } }, behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } }, fix: { write: { 'src/impl.mjs': IMPL_V2 + '// fix 1\n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx1', candidate(fx, stateOf(fx)), 'src/impl.mjs', fx.prompt('fix'), { distinct: true, approach: 'patch the formatter' })), 'round 1 FAIL');
  ok(fx.cli('drive'), 'repair');
  ok(fx.gate('review', failConfirm('rx1', candidate(fx, stateOf(fx)), fx.prompt('repair-rx1-2'))), 'confirmation FAIL');
  secondRound(fx);
  const first = gateRca(fx, RCA());
  ok(first, first.stdout);
  const id1 = first.out.record.id;
  writeFileSync(stateOf(fx).repairs.find(r => r.id === id1).promptFile, 'NODE=noop\n'); // a worker that writes nothing
  fx.cli('drive');
  const failedRemedy = stateOf(fx).repairs.find(r => r.id === id1);
  assert.equal(failedRemedy.state, 'failed');
  assert.match(failedRemedy.reason, /changed nothing/);
  refused(succeed(fx, { kind: 'correction', reason: 'x', paths: ['src/impl.mjs'] }), 'rca_remedy_failed'); // no generation on a failed remedy
  // a refused replacement leaves the failed remedy exactly as it was (the guard and the escalation context survive)
  assert.equal(gateRca(fx, RCA({ evidence: ['it was bad'] })).out.code, 'rca_not_substantive'); // (an uncited finding: ASTF-215 removed the word floor this used)
  assert.deepEqual([stateOf(fx).repairs.find(r => r.id === id1).state, stateOf(fx).repairs.find(r => r.id === id1).reason.includes('changed nothing')], ['failed', true], 'the refused replacement did not cancel it');
  const second = gateRca(fx, RCA({ remedy: 'invalidate the cache at the producer and add a regression spec for the stale read', verification: 'the new regression spec fails before and passes after' }));
  ok(second, second.stdout);
  assert.equal(second.out.record.repeat, true, 'a superseding RCA is a repeat');
  const repairs = stateOf(fx).repairs.filter(r => r.kind === 'rca');
  assert.deepEqual(repairs.map(r => [r.id === id1 ? 'first' : 'second', r.state, r.complexity ?? null]), [['first', 'cancelled', null], ['second', 'pending', null]], 'the failed remedy is kept as history; the new one is not routed to the review tier (its builder could not review)');
  const id2 = second.out.record.id;
  writeFileSync(repairs[1].promptFile, 'NODE=remedy\n');
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), remedy: { write: { 'src/impl.mjs': IMPL_V2 + '// the different approach\n' } } });
  ok(fx.cli('drive'), 'the remedy');
  const done = stateOf(fx).repairs.find(r => r.id === id2);
  assert.equal(done.state, 'done');
  assert.ok(done.rca.result_candidate, 'the remedy\'s outcome is recorded');
  const att = stateOf(fx).attempts.filter(a => a.kind === 'repair').at(-1);
  assert.ok(!JSON.stringify(att).includes('claude-strong-x'), 'the repeat remedy did NOT run on the review tier (its builder could not review): ' + JSON.stringify(att).slice(0, 300));
  writeFileSync(join(fx.repo, 'src', 'impl.mjs'), IMPL_V2 + '// something else changed afterwards\n');
  refused(succeed(fx, { kind: 'correction', reason: 'x', paths: ['src/impl.mjs'] }), 'rca_remedy_drift'); // the generation records the remedy's outcome, not later edits
  writeFileSync(join(fx.repo, 'src', 'impl.mjs'), IMPL_V2 + '// the different approach\n');
  const g = succeed(fx, { kind: 'correction', reason: 'RCA remedy', paths: ['src/impl.mjs'] });
  ok(g, g.stdout);
  assert.equal(g.out.generation.rca_repair, id2);
});

test('ASTF-137 (engine): a remedy that wrote edits and then failed is the OWNER\'s (the engine does not build on partial edits); one that changed nothing is superseded', { skip: SKIP }, (t) => {
  const { fx } = run(t, { behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } }, fix: { write: { 'src/impl.mjs': IMPL_V2 + '// fix 1\n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx1', candidate(fx, stateOf(fx)), 'src/impl.mjs', fx.prompt('fix'), { distinct: true, approach: 'patch the formatter' })), 'round 1 FAIL');
  ok(fx.cli('drive'), 'repair');
  ok(fx.gate('review', failConfirm('rx1', candidate(fx, stateOf(fx)), fx.prompt('repair-rx1-2'))), 'confirmation FAIL');
  secondRound(fx);
  const first = gateRca(fx, RCA());
  ok(first, first.stdout);
  const p1 = stateOf(fx).repairs.find(r => r.id === first.out.record.id).promptFile;
  writeFileSync(p1, 'NODE=halfway\n');
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), halfway: { write: { 'src/impl.mjs': IMPL_V2 + '// half of the remedy\n' }, exit: 1 } }); // writes, then the provider fails
  fx.cli('drive');
  const dead = stateOf(fx).repairs.find(r => r.id === first.out.record.id);
  assert.deepEqual([dead.state, dead.edited], ['failed', true]);
  const again = gateRca(fx, RCA({ remedy: 'invalidate the cache at the producer and add a regression spec for the stale read', verification: 'the new regression spec fails before and passes after' }));
  // ASTF-137 (owner 2026-12-07): a failed remedy that edited is recovered, not parked on the owner: a new RCA supersedes it, keeps the work as it is,
  // (the repeat's DIAGNOSIS is escalated by the supervisor; its remedy is not routed to the review tier); the failed attempt stays in the record
  ok(again, again.stdout);
  assert.equal(again.out.code, 'rca_recorded');
  assert.deepEqual(dead.changed, ['src/impl.mjs'], 'the failed remedy names what it changed (the next RCA is told)');
  const after = stateOf(fx);
  assert.equal(after.repairs.find(r => r.id === first.out.record.id).state, 'cancelled', 'superseded, kept as history');
  assert.equal(after.repairs.find(r => r.id === again.out.record.id).complexity, undefined, 'the remedy is never routed to the review tier: its builder could not review');
  assert.equal(readFileSync(join(fx.repo, 'src/impl.mjs'), 'utf8'), IMPL_V2 + '// half of the remedy\n', 'the partial edits are preserved, never reverted');
  assert.deepEqual(fx.cli('status').out.judgments.map(j => j.code), [], 'no standing owner judgment: the failure is recovered by the new RCA');
});


test('ASTF-137 (engine): the third occurrence opens no repair, a RETRY is refused, and only a recorded RCA + remedy + generation continues it', { skip: SKIP }, (t) => {
  const { fx } = run(t, { behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } }, fix: { write: { 'src/impl.mjs': IMPL_V2 + '// fix 1\n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx1', candidate(fx, stateOf(fx)), 'src/impl.mjs', fx.prompt('fix'), { distinct: true, approach: 'patch the formatter' })), 'round 1 FAIL');
  ok(fx.cli('drive'), 'repair');
  ok(fx.gate('review', failConfirm('rx1', candidate(fx, stateOf(fx)), fx.prompt('repair-rx1-2'))), 'confirmation FAIL');
  secondRepair(fx); // ASTF-215: the repair the failed confirmation opened is owed: a RETRY never cancels it, so it runs first
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx2', predecessor: 'rx1', authorized_by: 'owner' });
  const c = candidate(fx, stateOf(fx));
  refused(fx.gate('review', failReview('rx2', c, 'src/impl.mjs', fx.prompt('fix'), {})), 'incomplete_contract'); // the same finding again: repeats or distinct
  const third = fx.gate('review', failReview('rx2', c, 'src/impl.mjs', fx.prompt('fix'), { repeats: 'rx1:F1' }));
  ok(third, third.stdout);
  assert.deepEqual(third.out.rca_required, ['rx1:F1']);
  assert.equal(stateOf(fx).repairs.filter(r => r.review_execution === 'rx2').length, 0, 'the third occurrence opens no ordinary repair');
  // owner AND factory RETRY, in each state of the RCA: owed, remedy pending, remedy failed (the changed-nothing remedy): none lets the finding past (decision 1)
  const retried = (n, by, pred) => { fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: n, predecessor: pred, authorized_by: by }); refused(fx.gate('review', failReview(n, c, 'src/impl.mjs', fx.prompt('fix'), { repeats: 'rx1:F1' })), 'rca_required'); };
  retried('rx3', 'factory:bounded-retry', 'rx2'); // RCA owed (factory)
  retried('rx3o', 'owner', 'rx2'); // RCA owed (owner)
  chmodSync(join(fx.repo, 'src', 'impl.mjs'), 0o755);
  refused(succeed(fx, { kind: 'mode', reason: 'x', paths: ['src/impl.mjs'] }), 'rca_required'); // no generation without the RCA and its remedy
  chmodSync(join(fx.repo, 'src', 'impl.mjs'), 0o644);
  const rec = gateRca(fx, RCA({ finding_keys: ['rx1:F1'] }));
  ok(rec, rec.stdout);
  assert.equal(gateRca(fx, RCA({ finding_keys: ['rx1:F1'], remedy: 'a different remedy in other words altogether' })).out.code, 'rca_pending');
  assert.equal(rcaRepairHistory(fx).length, 1);
  retried('rx4', 'factory:bounded-retry', 'rx2'); // remedy pending
  retried('rx4o', 'owner', 'rx2');
  fx.cli('drive'); // the remedy's brief names no behaviour: it changes nothing and FAILS
  assert.equal(rcaRepairHistory(fx)[0].state, 'failed', 'the remedy failed');
  retried('rx5', 'factory:bounded-retry', 'rx2'); // remedy failed
  retried('rx5o', 'owner', 'rx2');
});
const rcaRepairHistory = (fx) => stateOf(fx).repairs.filter(r => r.kind === 'rca');

test('P4-10 guards: a run without the flag keeps the frozen route, refusals and wording; DAG validation', { skip: SKIP }, (t) => {
  const simple = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '../src/impl.mjs';\ntest('fails on assertion', () => { assert.equal(value(), 2); });\n";
  const { fx: legacy348 } = run(t, { config: PIN });
  ok(legacy348.cli('init', { dag: legacy348.dagFile }));
  assert.equal(stateOf(legacy348).policy_version, 117, 'a pinned durable run without the flag keeps its version');
  ok(legacy348.cli('drive'));
  legacy348.noExamRows = true; // the byte-pinned refusal names only the field under test
  notCompared(legacy348, legacy348.gate('red', { node: 'r', command: 'unit' }), 'non_assertion_failure'); // the frozen parser credits no 348 shape
  // `generation` on a run without the flag: the frozen unknown-field refusal, byte for byte
  const gen = legacy348.gate('review', { ...passReview('rx1', 'sha256:x'), generation: 1 });
  assert.equal(gen.status, 1);
  assert.equal(gen.stderr, 'run-engine: bad_input: gate review: unknown input field(s): generation (commands, formats, resources and local proof come from the bound DAG)\n');
  const { fx, o } = run(t, { config: PIN, behaviour: { r: { write: { 'spec/red.test.mjs': simple } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  const S0 = shipped(fx);
  assert.equal(S0.succession, undefined);
  assert.equal(S0.gates.red.r.parser, undefined, 'the frozen RED evidence has no parser field');
  refused(succeed(fx, { kind: 'base', reason: 'x' }), 'succession_off');
  baseMoves(fx, o, { 'upstream/f1.txt': 'x\n' });
  refused(fx.gate('ship-ready', {}), 'prove_required');
  fx.gate('prove', {});
  refused(fx.gate('ship-ready', {}), 'candidate_mismatch'); // frozen: only an owner RETRY review or a new run continues
  const nodes = [{ id: 'a', writes: ['src/a.txt'], promptFile: 'p' }];
  const dag = (config) => ({ schema: 'ship-ticket-engine-dag-v1', config: { provider: 'claude', timeoutMs: 120000, ...config }, nodes });
  assert.throws(() => validateEngineDag(dag({ succession: { version: 1 } })), /succession needs config.pinnedBase, a durable run/);
  assert.throws(() => validateEngineDag(dag({ ...PIN, durableRun: false, succession: { version: 1 } })), /succession needs/);
  assert.throws(() => validateEngineDag(dag({ ...PIN, repoIdentity: true, succession: { version: 1 } })), /no config.repoIdentity/);
  assert.throws(() => validateEngineDag(dag({ ...PIN, succession: { version: 2 } })), /exactly \{ version: 1 \}/);
  // ASTF-135: a RED environment (and a redBaseline) may be declared where init supplies succession (a durable run without repoIdentity)
  assert.ok(validateEngineDag(dag({ redEnvironment: { setup: [] } })));
  assert.throws(() => validateEngineDag(dag({ ...PIN, durableRun: false, redEnvironment: { setup: [] } })), /redEnvironment needs config.succession/);
  assert.throws(() => validateEngineDag(dag({ ...PIN, repoIdentity: true, redEnvironment: { setup: [] } })), /redEnvironment needs config.succession/);
  assert.throws(() => validateEngineDag(dag({ ...SUCCESSION, redEnvironment: { setup: [{ cmd: '' }] } })), /redEnvironment must be exactly/);
  assert.throws(() => validateEngineDag(dag({ ...SUCCESSION, redEnvironment: { setup: [], link: true } })), /redEnvironment must be exactly/);
  assert.throws(() => validateEngineDag({ ...dag({ ...PIN, durableRun: false }), nodes: [{ ...nodes[0], redSpecs: [{ file: 's.mjs', name: 'n' }], redBaseline: [{ path: 'a', harness: 'b' }] }] }), /redBaseline needs config.succession/);
  assert.ok(validateEngineDag({ ...dag(PIN), nodes: [{ ...nodes[0], redSpecs: [{ file: 's.mjs', name: 'n' }], redBaseline: [{ path: 'a', harness: 'b' }] }] }));
  assert.ok(validateEngineDag(dag(SUCCESSION)));
  assert.ok(validateEngineDag(dag({ ...SUCCESSION, durableRun: { version: 1 } })));
});

test('P4-10b the moved-base wording: frozen text for a run without the flag, the successor route with it', async () => {
  const { movedRoute } = await import('./engine-base-read.mjs');
  assert.equal(movedRoute({ config: {} }), 'archive the run and start a new one (it pins the new base)');
  assert.match(movedRoute({ config: { succession: { version: 1 } } }), /record a successor generation in this run \(run-engine.mjs succeed/);
  for (const f of ['./engine-identity.mjs', './engine-base-read.mjs']) {
    const text = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/during the run; archive the run and start a new one/.test(text), `${f}: the restart text is only movedRoute's frozen branch`);
  }
});

test('P4-10c the policy twin is derived for every flag combination (core, stage, early checks, host claims), outermost, never hand-assigned', async () => {
  const P = await import('./engine-policy.mjs');
  const table = P.POLICY_SEMANTICS, rows = Object.entries(table).map(([v, f]) => [Number(v), f]);
  const below = rows.filter(([v]) => v < P.SUCCESSION_OFFSET), above = rows.filter(([v]) => v >= P.SUCCESSION_OFFSET);
  assert.ok(below.every(([, f]) => f.succession !== true), 'no row below the offset carries succession');
  assert.deepEqual(above.map(([v]) => v), below.filter(([, f]) => P.successionEligible(f)).map(([v]) => v + P.SUCCESSION_OFFSET), 'one twin per eligible row, nothing else');
  for (const [v, f] of above) assert.deepEqual({ ...f }, { ...table[v - P.SUCCESSION_OFFSET], succession: true }, `row ${v}`);
  // every combination of the composable flags on an eligible (pinned, durable, no repoIdentity) row has a twin
  for (const testKinds of [false, true]) for (const securityObligations of [false, true]) for (const stageObligations of [false, true])
    for (const earlyChecks of [false, true]) for (const hostClaimRequired of [false, true]) {
      const want = { ...(testKinds ? { testKinds } : {}), ...(securityObligations ? { securityObligations } : {}), pinnedBase: true, durableRun: true,
        ...(stageObligations ? { stageObligations } : {}), ...(earlyChecks ? { earlyChecks } : {}), ...(hostClaimRequired ? { hostClaimRequired } : {}) };
      const hit = below.find(([, f]) => JSON.stringify(Object.keys(f).sort()) === JSON.stringify(Object.keys(want).sort()) && Object.keys(want).every(k => f[k] === true));
      assert.ok(hit, JSON.stringify(want));
      assert.equal(P.successionVersion(hit[0]), hit[0] + P.SUCCESSION_OFFSET);
    }
  assert.equal(P.successionVersion(21), null, 'repoIdentity rows have no twin (the DAG refuses the combination)');
  assert.equal(P.successionVersion(5), null, 'a legacy-placement pinned row has no twin');
  assert.equal(P.successionVersion(17, P.withHostClaimTwins(P.withEarlyChecksTwins(P.PRE_EARLY_CHECKS_SEMANTICS))), null, 'an engine without PR-4b has none');
  assert.throws(() => P.withSuccessionTwins({ 400: { pinnedBase: true, durableRun: true } }), (e) => e.code === 'policy_table_ceiling');
  assert.throws(() => P.withSuccessionTwins(table), (e) => e.code === 'policy_table_ceiling', 'applying it twice is refused');
  assert.throws(() => P.runPolicy({ policy_version: 417 }, { semantics: P.withHostClaimTwins(P.withEarlyChecksTwins(P.PRE_EARLY_CHECKS_SEMANTICS)) }), (e) => e.code === 'policy_version_unsupported');
});

test('P4-11 units: two consecutive base moves rebind unit evidence; each re-check is generation-authorized (no ceiling spend, no storm)', { skip: SKIP }, (t) => {
  const { fx, o } = run(t, { config: { ...SUCCESSION, unitRecheckCeiling: 1 }, testCommands: { unit: TAP, ok: PASS },
    nodes: [{ id: 'r', unit: 'u-r', checks: ['ok'], writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
      { id: 'impl', deps: ['r'], unit: 'u-impl', checks: ['ok'], reads: ['docs/in.txt'], writes: ['src/impl.mjs'] },
      { id: 'side', unit: 'u-side', checks: ['ok'], writes: ['src/side.txt'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } }, side: { write: { 'src/side.txt': 's1' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'r', command: 'unit' }));
  for (let i = 0; i < 3 && Object.values(stateOf(fx).unit_checks).some(u => u.evidence?.state !== 'verified'); i++) ok(fx.cli('drive'), 'drive');
  let S = stateOf(fx);
  assert.deepEqual(Object.values(S.unit_checks).map(u => u.evidence?.state), ['verified', 'verified', 'verified']);
  ok(fx.gate('review', passReview('rx1', candidate(fx, S))), 'review');
  ok(fx.gate('ship-ready', {}));
  let rx = 1;
  for (const move of [1, 2]) {
    baseMoves(fx, o, { [`upstream/m${move}.txt`]: `move ${move}\n` });
    const g = succeed(fx, { kind: 'base', reason: `rebase ${move}` });
    ok(g, `succeed ${move}`);
    assert.deepEqual(g.out.generation.invalidated.units.sort(), ['u-impl', 'u-r', 'u-side'], 'every unit evidence bound the old base');
    const d = fx.cli('drive');
    ok(d, `drive after generation ${move}`);
    S = stateOf(fx);
    assert.deepEqual(S.judgments.map(j => j.code), [], 'no parent_ceiling, no unit_invalidation_storm');
    assert.deepEqual(Object.values(S.unit_checks).map(u => u.evidence?.state), ['verified', 'verified', 'verified'], `units re-verified on base ${move}`);
    assert.deepEqual(Object.values(S.unit_checks).map(u => u.invalidations), [0, 0, 0], 'generation invalidations are not churn');
    assert.equal(S.unit_ceiling?.used ?? 0, 0, 'no re-check slot spent');
    assert.ok(Object.values(S.unit_checks).every(u => u.evidence.binding.base_commit === S.base.merge_base), 'rebound to the new base');
    ok(fx.gate('red', { node: 'r', command: 'unit' }), `RED renewed ${move}`);
    ok(fx.gate('review', passReview(`rx${++rx}`, candidate(fx, S), { generation: move })), `review g${move}`);
    const ship = fx.gate('ship-ready', {});
    ok(ship);
    assert.equal(ship.out.code, 'ship_ready');
  }
});

test('P4-12 composition: stage obligations (PR-3) survive a generation; an early-checks (S5) pre-review prove of the old base is never accepted after it', { skip: SKIP }, async (t) => {
  const STAGE = { merge_stage: 'merge', stages: ['local', 'merge'],
    rows: [{ id: 'R1', check: 'unit + negative spec', stage: 'local' }, { id: 'R2', check: 'production RLS read-only probe', stage: 'production' }],
    deferred: [{ row: 'R2', stage: 'production', environment: 'production', subject: 'api release of this candidate', required_evidence: 'probe output after deploy', tracker_ref: 'TRK-1' }] };
  const SCAN = "const fs = require('fs'); const hit = process.argv.slice(2).some(f => /SECRET-/.test(fs.readFileSync(f, 'utf8'))); process.exit(hit ? 1 : 0);\n";
  const fx = fixture(t, { narrativeExtra: 'stage-policy-v1: ' + JSON.stringify(STAGE) + '\n\n',
    config: { width: 1, testCommands: { unit: TAP }, ...SUCCESSION, earlyChecks: { version: 1 }, stagePolicy: { version: 1 } },
    nodes: [{ id: 'r', writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
      { id: 'impl', deps: ['r'], writes: ['src/impl.mjs'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  const base = { 'src/impl.mjs': IMPL_V1, 'tools/scan.cjs': SCAN,
    '.ship-ticket/t0.json': JSON.stringify({ checks: [{ name: 'secrets', kind: 'secrets', cmd: [process.execPath, 'tools/scan.cjs', '{files}'], files: true, timeout_ms: 30000 }] }) };
  for (const [p, c] of Object.entries(base)) { mkdirSync(join(fx.repo, dirname(p)), { recursive: true }); writeFileSync(join(fx.repo, p), c); }
  const o = withOrigin(fx);
  o.feature();
  ok(fx.cli('init', { dag: fx.dagFile }), 'init');
  ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('prove', {}), 'pre-review prove');
  ok(fx.gate('review', passReview('rx1', candidate(fx, stateOf(fx)))), 'review');
  const first = fx.gate('ship-ready', {});
  ok(first);
  assert.deepEqual(first.out.stage, { verified_through: 'merge', obligations_open: ['R2'] });
  const stageBefore = stateOf(fx).stage;
  baseMoves(fx, o, { 'upstream/f1.txt': 'x\n' });
  ok(succeed(fx, { kind: 'base', reason: 'rebase' }));
  let S = stateOf(fx);
  assert.deepEqual(S.stage, stageBefore, 'the outstanding obligation record is preserved, untouched');
  ok(fx.gate('red', { node: 'r', command: 'unit' }));
  const cand = candidate(fx, S);
  refused(fx.gate('review', passReview('rx2', cand, { generation: 1 }), { prove: false }), 'prove_required'); // the old base's prove never carries over
  ok(fx.gate('prove', {}), 'prove on the new base');
  ok(fx.gate('review', passReview('rx2', cand, { generation: 1 })), 'generation review');
  const ship = fx.gate('ship-ready', {});
  ok(ship);
  assert.deepEqual(ship.out.stage, { verified_through: 'merge', obligations_open: ['R2'] }, 'the obligation stays open across the generation');
  S = stateOf(fx);
  assert.deepEqual(S.stage.obligations.map(x => [x.row, x.status]), [['R2', 'open']]);
});

test('P4-13 (342 replay shape) a rename inside the approved writes after the freeze: a correction generation plus a fresh review, no owner RETRY', { skip: SKIP }, (t) => {
  const { fx } = run(t, { nodes: [{ id: 'r', writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
    { id: 'impl', deps: ['r'], writes: ['src'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2, 'src/old-name.mjs': 'export const x = 1;\n' } } } });
  shipped(fx);
  writeFileSync(join(fx.repo, 'src', 'new-name.mjs'), readFileSync(join(fx.repo, 'src', 'old-name.mjs')));
  spawnSync('rm', [join(fx.repo, 'src', 'old-name.mjs')]);
  const p = succeed(fx, undefined, { plan: 'true' });
  ok(p);
  assert.deepEqual(p.out.transition.changes, [{ path: 'src/new-name.mjs', change: 'added' }, { path: 'src/old-name.mjs', change: 'removed' }]);
  refused(succeed(fx, { kind: 'correction', reason: 'rename', paths: ['src/new-name.mjs'] }), 'succession_record_mismatch');
  const g = succeed(fx, { kind: 'correction', reason: 'rename after the freeze, inside the approved writes', paths: ['src/new-name.mjs', 'src/old-name.mjs'] });
  ok(g);
  assert.deepEqual(g.out.generation.invalidated.red, [], 'the spec is unchanged: RED stays on the same base');
  ok(fx.gate('review', passReview('rx2', candidate(fx, stateOf(fx)), { generation: 1 })), 'fresh review, no RETRY');
  const ship = fx.gate('ship-ready', {});
  ok(ship);
  assert.equal(ship.out.code, 'ship_ready');
  assert.ok(!/"event":"RETRY"/.test(readFileSync(fx.planFile, 'utf8')));
});

test('P4-14 a base move never absorbs the candidate\'s own change: a chmod in the rebase window is recorded in the generation; an out-of-scope change is refused', { skip: SKIP }, (t) => {
  for (const outside of [false, true]) {
    const { fx, o } = run(t);
    shipped(fx);
    baseMoves(fx, o, { 'upstream/f1.txt': 'x\n' });
    chmodSync(join(fx.repo, 'src', 'impl.mjs'), 0o755);
    if (outside) writeFileSync(join(fx.repo, 'docs', 'in.txt'), 'a declared READ changed by the ticket: outside every node\'s writes\n');
    const g = succeed(fx, { kind: 'base', reason: 'rebase' });
    if (outside) { refused(g, 'succession_out_of_scope'); assert.match(g.out.reasons[0], /docs\/in\.txt/); assert.equal(stateOf(fx).succession.g, 0); continue; }
    ok(g);
    assert.deepEqual(g.out.generation.delta.candidate.map(d => [d.path, d.change]), [['src/impl.mjs', 'mode']], 'the chmod is on the record');
    assert.equal(g.out.generation.review_required, true);
  }
});

test('P4-11b unit reviews (config.unitReview): after a base move each rebound unit gets ONE fresh unit review without RETRY or ceiling spend; the final review consumes the new evidence', { skip: SKIP }, (t) => {
  const { fx, o } = run(t, { config: { ...SUCCESSION, unitReview: true, unitRecheckCeiling: 1, acceptanceIds: ['AC1'] }, testCommands: { unit: TAP, ok: PASS },
    nodes: [{ id: 'r', unit: 'u-r', checks: ['ok'], acceptance: ['AC1'], writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
      { id: 'impl', deps: ['r'], unit: 'u-impl', checks: ['ok'], writes: ['src/impl.mjs'] }] });
  const units = () => fx.cli('status').out.units;
  const unitReview = (u, rx) => { const S = stateOf(fx), ev = units()[u].evidence;
    return { unit: u, approved_plan_digest: S.plan_digest, dag_digest: S.dag_digest, base_commit: ev.base_commit, ...passReview(rx, ev.id) }; };
  const consumed = () => Object.entries(units()).map(([unit, p]) => ({ unit, evidence_id: p.evidence.id }));
  const reviewUnits = (tag) => { for (const u of ['u-r', 'u-impl']) { const { second_opinion: _s, ...input } = unitReview(u, `urx-${u}-${tag}`); ok(fx.gate('unit-review', input), `unit review ${u} ${tag}`); } };
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'r', command: 'unit' }));
  ok(fx.cli('drive'));
  if (units()['u-r'].review.state === 'unreviewed' && units()['u-impl'].state !== 'verified') ok(fx.cli('drive'));
  reviewUnits('1');
  const final = (rx, extra = {}) => ({ ...passReview(rx, candidate(fx, stateOf(fx)), extra), units_consumed: consumed() });
  ok(fx.gate('review', final('rx1')), 'final review');
  ok(fx.gate('ship-ready', {}));
  baseMoves(fx, o, { 'upstream/f1.txt': 'x\n' });
  const g = succeed(fx, { kind: 'base', reason: 'rebase' });
  ok(g);
  assert.deepEqual(g.out.generation.invalidated.units.sort(), ['u-impl', 'u-r']);
  ok(fx.cli('drive'), 'unit re-checks on the new base');
  assert.deepEqual(Object.values(units()).map(u => [u.state, u.review.state]), [['verified', 'stale'], ['verified', 'stale']]);
  reviewUnits('2'); // a stale unit review: one fresh original each, no RETRY
  const S = stateOf(fx);
  assert.equal(S.unit_ceiling?.used ?? 0, 0, 'no unit ceiling slot spent by the generation');
  assert.deepEqual(S.judgments.map(j => j.code), []);
  assert.ok(S.events.some(e => e.type === 'UNIT_REVIEW_CYCLE' && e.trigger?.cause === 'generation'), 'the free re-review is on the record');
  ok(fx.gate('red', { node: 'r', command: 'unit' }));
  ok(fx.gate('review', final('rx2', { generation: 1 })), 'final review of generation 1 consuming the new unit evidence');
  const ship = fx.gate('ship-ready', {});
  ok(ship);
  assert.equal(ship.out.code, 'ship_ready');
});

test('ASTF-137 (unit-only): a unit whose confirmation failed -> gate rca -> remedy -> a generation with no final review -> the unit gets its ONE fresh review without a RETRY', { skip: SKIP }, (t) => unitOnly(t, {}));
test('ASTF-215 (unit-only): a release review that judges the RCA remedy negatively and FAILs records rca_required and opens no repair', { skip: SKIP }, (t) => unitOnly(t, { deny: true }));
function unitOnly(t, { deny }) {
  const { fx } = run(t, { config: { ...SUCCESSION, unitReview: true, unitRecheckCeiling: 1, acceptanceIds: ['AC1'] }, testCommands: { unit: TAP, ok: PASS },
    nodes: [{ id: 'r', unit: 'u-r', checks: ['ok'], acceptance: ['AC1'], writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
      { id: 'impl', deps: ['r'], unit: 'u-impl', checks: ['ok'], writes: ['src/impl.mjs'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } }, fix: { write: { 'src/impl.mjs': IMPL_V2 + '// fix 1\n' } } } });
  const units = () => fx.cli('status').out.units;
  const bind = (u) => { const S = stateOf(fx), ev = units()[u].evidence; return { b: { unit: u, approved_plan_digest: S.plan_digest, dag_digest: S.dag_digest, base_commit: ev.base_commit }, id: ev.id }; };
  const unitGate = (u, make) => { const { b, id } = bind(u); const { second_opinion: _s, ...r } = make(id); return fx.gate('unit-review', { ...b, ...r }); };
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  if (units()['u-r'].review.state === 'unreviewed' && units()['u-impl'].state !== 'verified') ok(fx.cli('drive'));
  ok(unitGate('u-r', (id) => passReview('urx-r', id)), 'u-r passes');
  ok(unitGate('u-impl', (id) => judged(failReview('urx-1', id, 'src/impl.mjs', fx.prompt('fix')), { approach: 'patch the formatter' })), 'unit review FAIL');
  ok(fx.cli('drive'), 'the unit repair');
  const next = unitGate('u-impl', (id) => failConfirm('urx-1', id, fx.prompt('repair-rx1-2')));
  ok(next);
  assert.equal(next.out.record.repair_opened, true);
  secondRepair(fx);
  const stalled = unitGate('u-impl', (id) => failConfirm('urx-1', id));
  assert.equal(stalled.out.code, 'unit_review_terminal', stalled.stdout);
  assert.deepEqual(stalled.out.record.rca_required, ['urx-1:F1']);
  assert.equal(stateOf(fx).repairs.filter(r => r.kind === 'unit-review' && r.review_execution === 'urx-1').length, 2);
  const rec = gateRca(fx, RCA({ evidence: ['urx-1:F1 failed review three times: the patches to the formatter did not hold'] }));
  ok(rec, rec.stdout);
  const id = rec.out.record.id;
  // while the remedy is open, not even an owner RETRY re-reviews the unit (the stalled finding's RCA is recorded: it is carried out first)
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'urx-open', predecessor: 'urx-1', authorized_by: 'owner' });
  refused(unitGate('u-impl', (eid) => passReview('urx-open', eid)), 'rca_required');
  writeFileSync(stateOf(fx).repairs.find(r => r.id === id).promptFile, 'NODE=remedy\n');
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), remedy: { write: { 'src/impl.mjs': IMPL_V2 + '// the different approach\n' } } });
  fx.cli('drive'); // exits 2: the unit's terminal judgment stands until the generation; the remedy itself ran
  assert.equal(stateOf(fx).repairs.find(r => r.id === id).state, 'done', 'the remedy ran through the carrier');
  assert.equal(stateOf(fx).review_chain.length, 0, 'no final review exists');
  // no review has frozen the candidate, so there is no generation to record (changed work is simply re-run, before the first review); the carried-out remedy itself releases the unit
  refused(succeed(fx, { kind: 'correction', reason: 'RCA remedy', paths: ['src/impl.mjs'] }), 'succession_pre_review');
  assert.deepEqual(findingRecurrence(stateOf(fx).unit_reviews['u-impl'].chain, [{ rca_answered: stateOf(fx).repairs.find(r => r.id === id).rca.answered }]).keys.map(k => k.since_rca), [0], 'the answered failures no longer count');
  fx.cli('drive'); // the unit re-checks on the changed tree
  // the release review must record the reviewer's verdict on the remedy, and a verdict that denies it cannot PASS (BRD 12.9, 12.10: judged, never scored)
  refused(unitGate('u-impl', (eid) => passReview('urx-2', eid)), 'rca_verdict_missing');
  refused(unitGate('u-impl', (eid) => verdict(passReview('urx-2', eid), { approach_changed: false })), 'rca_verdict_negative');
  refused(unitGate('u-impl', (eid) => verdict(passReview('urx-2', eid), { remedy_carried_out: false })), 'rca_verdict_negative');
  if (deny) { // ASTF-215 (BRD 12.10): the reviewer rejects the remedy and FAILs the finding: no ordinary repair of the rejected approach, the RCA again
    const d = unitGate('u-impl', (eid) => verdict(judged(failReview('urx-2', eid, 'src/impl.mjs', fx.prompt('fix')), { distinct: true, approach: 'reseed the fixture' }), { approach_changed: false }));
    assert.equal(d.out?.code, 'unit_review_terminal', d.stdout);
    assert.deepEqual(stateOf(fx).unit_reviews['u-impl'].chain.at(-1).rca_required, ['urx-2:F1']);
    assert.match(d.out.reasons.join(' '), /rejected its RCA remedy/);
    assert.ok(!d.out.reasons.join(' ').includes('a third time'), 'never named a third occurrence');
    assert.equal(stateOf(fx).repairs.filter(r => r.kind === 'unit-review' && r.review_execution === 'urx-2').length, 0, 'no repair opens');
    assert.deepEqual(rcaCandidates(stateOf(fx)).due.map(k => k.key), ['urx-2:F1'], 'the RCA is due again');
    return;
  }
  const fresh = unitGate('u-impl', (eid) => verdict(passReview('urx-2', eid)));
  ok(fresh, 'the unit is re-reviewed once without a RETRY: ' + fresh.stdout);
  assert.equal(stateOf(fx).unit_reviews['u-impl'].chain.find(r => r.kind === 'retry').rca_repair, id, 'the release is on the record, bound to the remedy');
  refused(unitGate('u-impl', (eid) => failReview('urx-3', eid, 'src/impl.mjs', fx.prompt('fix'))), 'unit_review_current'); // spent: one release per remedy
  // the final review then freezes the candidate: the spent remedy opens nothing again (it was consumed when it released the unit)
  const cons = Object.entries(units()).map(([unit, p]) => ({ unit, evidence_id: p.evidence.id }));
  ok(fx.gate('review', { ...passReview('rx1', candidate(fx, stateOf(fx))), units_consumed: cons }), 'the final review after the unit-only remedy is accepted');
  assert.equal(gateRca(fx, RCA()).out.code, 'rca_not_due', 'the remedy is not open again once a review has frozen the work');
  assert.equal(stateOf(fx).repairs.find(r => r.id === id).consumed, 'pre-review', 'consumed when it completed (no review had frozen the work)');
  assert.equal(units()['u-impl'].review.state, 'pass');
}

// ------------------------------------------------------------------ review round 1 regressions (REVIEW-PR4b-OPUS MAJOR-1..3, Codex 4/5, m1)

const HSPEC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '../src/impl.mjs';\nimport { expected } from './helpers/h.mjs';\n"
  + "test('fails on assertion', () => { assert.equal(value(), expected(value())); });\n";
const helperRun = (t) => run(t, { nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
  { id: 'impl', deps: ['r'], reads: ['docs/in.txt'], writes: ['src/impl.mjs'] }],
  behaviour: { r: { write: { 'spec/red.test.mjs': HSPEC, 'spec/helpers/h.mjs': 'export const expected = () => 2;\n' } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });

test('R1-1 (MAJOR-1) a correction of an OVERLAID test helper invalidates RED (one predicate for drive and succeed); the vacuous RED never ships', { skip: SKIP }, (t) => {
  const { fx } = helperRun(t);
  const S0 = shipped(fx);
  assert.deepEqual(S0.gates.red.r.base_tree.overlay.map(x => x.path), ['spec/helpers/h.mjs', 'spec/red.test.mjs']);
  writeFileSync(join(fx.repo, 'spec', 'helpers', 'h.mjs'), 'export const expected = (v) => v;\n'); // the spec now passes on the base too
  const g = succeed(fx, { kind: 'correction', reason: 'helper fix', paths: ['spec/helpers/h.mjs'] });
  ok(g);
  assert.deepEqual(g.out.generation.invalidated.red, ['r'], 'the overlaid helper is a RED input');
  ok(fx.gate('review', passReview('rx2', candidate(fx, stateOf(fx)), { generation: 1 })));
  refused(fx.gate('ship-ready', {}), 'red_renewal_pending');
  refused(fx.gate('red', { node: 'r', command: 'unit' }), 'spec_not_failing'); // the corrected test no longer fails on the base: never RED
});

test('R1-1b (MAJOR-1) a generation re-records only the fingerprints it authorizes: a later unrecorded change is post_freeze_drift again', { skip: SKIP }, (t) => {
  const { fx, o } = run(t);
  shipped(fx);
  baseMoves(fx, o, { 'upstream/f1.txt': 'x\n' });
  ok(succeed(fx, { kind: 'base', reason: 'rebase' }));
  ok(fx.gate('red', { node: 'r', command: 'unit' }));
  ok(fx.gate('review', passReview('rx2', candidate(fx, stateOf(fx)), { generation: 1 })));
  writeFileSync(join(fx.repo, 'docs', 'in.txt'), 'an unrecorded change of a declared read\n');
  refused(fx.gate('ship-ready', {}), 'post_freeze_drift');
});

test('R1-2 (MAJOR-2) gate red killed during a setup step: re-entry refuses runner_alive, spawns no second setup and keeps the lock', { skip: SKIP }, async (t) => {
  const marks = join(realpathTmp(), `pr4b-marks-${process.pid}-${Date.now()}`); mkdirSync(marks);
  t.after(() => { for (const f of readdirSync(marks)) if (f.startsWith('m-')) try { process.kill(-Number(f.slice(2)), 'SIGKILL'); } catch { /* gone */ } });
  const slow = { cmd: process.execPath, args: ['-e', `require('fs').writeFileSync(require('path').join(${JSON.stringify(marks)}, 'm-' + process.pid), ''); setTimeout(() => {}, 30000)`] };
  const { fx } = run(t, { config: { ...PIN, timeoutMs: 120000, succession: { version: 1 }, redEnvironment: { setup: [slow] } },
    nodes: [{ id: 'r', writes: ['spec/red.test.mjs'], resources: ['db:main'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
      { id: 'impl', deps: ['r'], writes: ['src/impl.mjs'] }] });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  const inp = join(fx.root, 'red-in.json'); writeFileSync(inp, JSON.stringify({ node: 'r', command: 'unit' }));
  // the killed runner's export root is the engine's own recorded leftover (S.succession.red_trees); this test never re-enters to let the engine remove it
  let leftovers = []; // read while the state still exists: the fixture's own teardown removes it first
  t.after(() => { for (const p of leftovers) rmSync(p, { recursive: true, force: true }); rmSync(marks, { recursive: true, force: true }); });
  const c = fx.spawnCli('gate red', { input: inp });
  const started = () => readdirSync(marks).filter(f => f.startsWith('m-'));
  for (let i = 0; i < 300 && !started().length; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(started().length, 1, 'the setup step started');
  for (let i = 0; i < 100 && !stateOf(fx).attempts.some(a => a.setup === 0 && a.status === 'running'); i++) await new Promise(r => setTimeout(r, 100));
  c.kill('SIGKILL'); await new Promise(r => c.on('exit', r));
  const before = stateOf(fx); leftovers = before.succession?.red_trees ?? [];
  const holder = before.locks['db:main'];
  assert.ok(holder && before.attempts.find(a => a.attempt_id === holder)?.setup === 0, 'the killed setup holds db:main');
  refused(fx.gate('red', { node: 'r', command: 'unit' }), 'runner_alive');
  assert.equal(started().length, 1, 'no second setup launched over the live group');
  const after = stateOf(fx);
  assert.equal(after.locks['db:main'], holder, 'the live group keeps its lock');
  assert.equal(after.attempts.filter(a => a.setup === 0).length, 1);
});

test('R1-3 (MAJOR-3) a generation before the first unit review authorizes nothing later: an unrelated re-review is recorded against the allowance (D11: telemetry, past the limit)', { skip: SKIP }, (t) => {
  const { fx, o } = run(t, { config: { ...SUCCESSION, unitReview: true, unitRecheckCeiling: 1, acceptanceIds: ['AC1'] }, testCommands: { unit: TAP, ok: PASS },
    nodes: [{ id: 'r', unit: 'u-r', checks: ['ok'], acceptance: ['AC1'], writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
      { id: 'impl', deps: ['r'], unit: 'u-impl', checks: ['ok'], reads: ['docs/in.txt'], writes: ['src/impl.mjs'] }] });
  const units = () => fx.cli('status').out.units;
  const review = (u, rx) => { const S = stateOf(fx), ev = units()[u].evidence;
    const { second_opinion: _s, ...input } = { unit: u, approved_plan_digest: S.plan_digest, dag_digest: S.dag_digest, base_commit: ev.base_commit, ...passReview(rx, ev.id) };
    return fx.gate('unit-review', input); };
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  if (units()['u-impl'].state !== 'verified') ok(fx.cli('drive'));
  baseMoves(fx, o, { 'upstream/f1.txt': 'x\n' });
  ok(succeed(fx, { kind: 'base', reason: 'rebase before any unit review' }));
  ok(fx.cli('drive'), 're-checks');
  ok(review('u-impl', 'urx-1'), 'first unit review (free anyway)');
  assert.equal(stateOf(fx).unit_checks['u-impl'].generation?.rereview ?? false, false, 'a first review consumes the re-review authorization');
  writeFileSync(join(fx.repo, 'docs', 'in.txt'), 'changed read, unrelated to the generation\n');
  for (let i = 0; i < 3 && units()['u-impl'].state !== 'verified'; i++) fx.cli('drive');
  const before = stateOf(fx).unit_ceiling?.used ?? 0;
  const r = review('u-impl', 'urx-2');
  ok(r, 'D11: the allowance never refuses a re-review');
  assert.equal(stateOf(fx).unit_ceiling.used, before + 1, 'the unrelated re-review is counted (a generation-authorized one is not)');
  assert.ok(stateOf(fx).events.some(e => e.type === 'UNIT_REVIEW_CYCLE' && e.kind === 'unit_rereview' && e.trigger?.cause === 'stale' && e.trigger?.predecessor === 'urx-1'));
  assert.ok(!stateOf(fx).events.some(e => e.type === 'UNIT_REVIEW_CYCLE' && e.trigger?.cause === 'generation' && e.trigger?.predecessor === 'urx-1'));
});

test('R1-4 (Codex 4) RED setup and tests run with a scrubbed environment: no GIT_* or module-resolution variable points at the candidate', { skip: SKIP }, (t) => {
  const dump = { cmd: process.execPath, args: ['-e', "require('fs').writeFileSync(process.env.PR4B_ENV_OUT, JSON.stringify({ env: process.env, cwd: process.cwd() }))"] };
  const { fx } = run(t, { config: { ...PIN, succession: { version: 1 }, redEnvironment: { setup: [dump] } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  const out = join(fx.root, 'env.json'), inp = join(fx.root, 'red-env.json');
  writeFileSync(inp, JSON.stringify({ node: 'r', command: 'unit' }));
  writeFileSync(join(fx.root, 'evil.cjs'), ''); // a module the candidate would inject into every node child
  const env = { ...fx.env, PR4B_ENV_OUT: out, GIT_DIR: join(fx.repo, '.git'), GIT_WORK_TREE: fx.repo, NODE_PATH: join(fx.repo, 'node_modules'),
    NODE_OPTIONS: `--require ${join(fx.root, 'evil.cjs')}`, npm_config_prefix: fx.repo, INIT_CWD: fx.repo };
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./run-engine.mjs', import.meta.url)), 'gate', 'red', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--input', inp], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const seen = JSON.parse(readFileSync(out, 'utf8'));
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'NODE_PATH', 'NODE_OPTIONS', 'npm_config_prefix', 'INIT_CWD']) assert.equal(seen.env[k], undefined, k);
  assert.ok(!seen.cwd.startsWith(fx.repo), `the setup runs in the base tree, not the candidate: ${seen.cwd}`);
});

test('R1-5 (Codex 5) the candidate repository\'s filters cannot transform the base tree: a planted smudge filter is not applied, the bytes are the base blobs', { skip: SKIP }, (t) => {
  const { fx, o } = run(t);
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  // a hostile repository configuration that would rewrite the base implementation to v2 on checkout (RED would then pass)
  o.git('config', 'filter.evil.smudge', `${process.execPath} -e "process.stdin.pipe(require('stream').Transform({transform(c,e,cb){cb(null,String(c).replace('=> 1','=> 2'))}})).pipe(process.stdout)"`);
  mkdirSync(join(fx.repo, '.git', 'info'), { recursive: true });
  writeFileSync(join(fx.repo, '.git', 'info', 'attributes'), '*.mjs filter=evil\n');
  const r = fx.gate('red', { node: 'r', command: 'unit' });
  ok(r, 'RED fails on the true base bytes');
  const S = stateOf(fx);
  assert.equal(S.gates.red.r.base_tree.verified, true, 'the exported bytes were verified against the base blobs');
  assert.ok(!existsSync(S.gates.red.r.base_tree.dir ?? '/nonexistent'), 'the export is removed after RED');
  assert.deepEqual(S.succession.red_trees ?? [], [], 'no recorded leftover');
});

test('R1-6 (m1) the generation-authorized review binds the generation\'s candidate: a change written after succeed needs succeed again', { skip: SKIP }, (t) => {
  const { fx } = run(t);
  shipped(fx);
  chmodSync(join(fx.repo, 'src', 'impl.mjs'), 0o755);
  ok(succeed(fx, { kind: 'mode', reason: 'exec bit', paths: ['src/impl.mjs'] }));
  mkdirSync(join(fx.repo, 'other'), { recursive: true }); writeFileSync(join(fx.repo, 'other', 'x.txt'), 'out of scope');
  refused(fx.gate('review', passReview('rx2', candidate(fx, stateOf(fx)), { generation: 1 })), 'stale_candidate');
  refused(succeed(fx, { kind: 'correction', reason: 'out of scope', paths: ['other/x.txt'] }), 'succession_out_of_scope');
});
const realpathTmp = () => realpathSync(tmpdir());

// ------------------------------------------------------------------ review round 2 regressions (REVIEW-PR4b-OPUS-R1-CONFIRM MAJOR-1R, m9-m11, m14; Codex PATH)

const baseResident = (t, base, spec) => run(t, { base: { 'src/impl.mjs': IMPL_V1, ...base },
  nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], reads: ['docs/in.txt'], writes: ['src/impl.mjs'] }],
  behaviour: { r: { write: { 'spec/red.test.mjs': spec } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
const vacuousStaysOut = (fx, path) => {
  const g = succeed(fx, { kind: 'correction', reason: 'test input fix', paths: [path] });
  ok(g);
  assert.deepEqual(g.out.generation.invalidated.red, ['r'], 'a change of the RED node\'s own test input invalidates its RED');
  ok(fx.gate('review', passReview('rx2', candidate(fx, stateOf(fx)), { generation: 1 })));
  refused(fx.gate('ship-ready', {}), 'red_renewal_pending');
  refused(fx.gate('red', { node: 'r', command: 'unit' }), 'spec_not_failing');
};

test('R2-1 (MAJOR-1R, PROBE-D) a base-resident helper in the RED node\'s writes, never overlaid, corrected after the freeze: RED invalidated', { skip: SKIP }, (t) => {
  const { fx } = baseResident(t, { 'spec/helpers/h.mjs': 'export const expected = () => 2;\n' }, HSPEC);
  const S0 = shipped(fx);
  assert.deepEqual(S0.gates.red.r.base_tree.overlay.map(x => x.path), ['spec/red.test.mjs'], 'the helper ran in its base version (not overlaid)');
  writeFileSync(join(fx.repo, 'spec', 'helpers', 'h.mjs'), 'export const expected = (v) => v;\n');
  vacuousStaysOut(fx, 'spec/helpers/h.mjs');
});

test('R2-2 (MAJOR-1R, PROBE-E) a base-resident fixture read with readFileSync (not imported), corrected after the freeze: RED invalidated', { skip: SKIP }, (t) => {
  const FSPEC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nimport { value } from '../src/impl.mjs';\n"
    + "test('fails on assertion', () => { const fx = JSON.parse(readFileSync(new URL('./fixtures/x.json', import.meta.url), 'utf8')); assert.equal(value(), fx.want ?? value()); });\n";
  const { fx } = baseResident(t, { 'spec/fixtures/x.json': '{"want":2}\n' }, FSPEC);
  shipped(fx);
  writeFileSync(join(fx.repo, 'spec', 'fixtures', 'x.json'), '{}\n');
  vacuousStaysOut(fx, 'spec/fixtures/x.json');
});

test('R2-3 (m10, PROBE-B) RED left without base_commit (a kill between gateRed\'s commit and the post-assign) is invalidated by a correction generation and renews', { skip: SKIP }, (t) => {
  // a correction, not a base generation (which invalidates every RED before the binding is read); the same correction with the
  // binding intact invalidates nothing (P4-15), so only the missing base_commit can invalidate here
  const { fx } = run(t);
  shipped(fx);
  const f = durableFile(fx), S = JSON.parse(readFileSync(f, 'utf8'));
  delete S.gates.red.r.base_commit; writeFileSync(f, JSON.stringify(S));
  writeFileSync(join(fx.repo, 'src', 'impl.mjs'), IMPL_V2 + 'export const fix = true;\n');
  const g = succeed(fx, { kind: 'correction', reason: 'a fix outside RED\'s inputs', paths: ['src/impl.mjs'] });
  ok(g);
  assert.equal(g.out.code, 'generation_recorded', g.stdout);
  assert.deepEqual(g.out.generation.invalidated.red, ['r']);
  const red = fx.gate('red', { node: 'r', command: 'unit' });
  ok(red, 'RED renews (no dispatched_before_red dead end)');
  assert.equal(red.out.code, 'red_accepted', red.stdout);
});

test('R2-4 (Codex PATH, m9, PROBE-C) a candidate bin dir on PATH is never used by a bare setup command; HOME and TMPDIR are pinned inside the export root', { skip: SKIP }, (t) => {
  const out = join(realpathSync(tmpdir()), `pr4b-r24-${process.pid}-${Date.now()}.json`);
  t.after(() => { try { rmSync(out, { force: true }); } catch { /* none */ } });
  const { fx } = run(t, { config: { ...PIN, succession: { version: 1 }, redEnvironment: { setup: [{ cmd: 'pr4b-tool', args: [] }] } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  const bin = join(fx.repo, 'node_modules', '.bin'), sys = join(fx.root, 'sysbin'), mark = join(fx.root, 'candidate-tool-ran');
  mkdirSync(bin, { recursive: true }); mkdirSync(sys, { recursive: true });
  writeFileSync(join(bin, 'pr4b-tool'), `#!/bin/sh\necho candidate > ${mark}\n`); chmodSync(join(bin, 'pr4b-tool'), 0o755);
  writeFileSync(join(sys, 'pr4b-tool'), `#!/bin/sh\nprintf '{"home":"%s","tmp":"%s","path":"%s"}' "$HOME" "$TMPDIR" "$PATH" > ${out}\n`); chmodSync(join(sys, 'pr4b-tool'), 0o755);
  const inp = join(fx.root, 'red-in.json'); writeFileSync(inp, JSON.stringify({ node: 'r', command: 'unit' }));
  const env = { ...fx.env, PATH: `${bin}:${sys}:${process.env.PATH}` };
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./run-engine.mjs', import.meta.url)), 'gate', 'red', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--input', inp], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(mark), false, 'the candidate binary never ran');
  const seen = JSON.parse(readFileSync(out, 'utf8'));
  assert.ok(!seen.path.split(':').includes(bin), 'the candidate bin dir is not on the child PATH');
  assert.match(seen.home, /ship-ticket-red-base-[0-9a-f-]+\/home$/);
  assert.match(seen.tmp, /ship-ticket-red-base-[0-9a-f-]+\/tmp$/);
  assert.ok(!existsSync(dirname(seen.home)), 'the whole export root is removed after RED');
});

test('R2-5 (m11, m14) the raw-blob export fails closed on case-fold collisions, a symlink ancestor and .GIT; it verifies the exec bit', { skip: FS_SKIP }, async (t) => {
  const { exportBaseTree } = await import('./engine-succession.mjs');
  const T = tmpDir('pr4b-exp-');
  t.after(() => spawnSync('rm', ['-rf', T]));
  let n = 0;
  const tree = (ents) => {
    const repo = join(T, `r${++n}`); mkdirSync(repo); spawnSync('git', ['init', '-q'], { cwd: repo });
    const blob = (s) => spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: s }).stdout.toString().trim();
    const mk = (es) => { const top = [], subs = new Map();
      for (const e of es) { const i = e.name.indexOf('/'); if (i < 0) top.push(e); else { const d = e.name.slice(0, i); if (!subs.has(d)) subs.set(d, []); subs.get(d).push({ ...e, name: e.name.slice(i + 1) }); } }
      const lines = top.map(e => `${e.mode} blob ${blob(e.body)}\t${e.name}`);
      for (const [d, x] of subs) lines.push(`040000 tree ${mk(x)}\t${d}`);
      return spawnSync('git', ['mktree'], { cwd: repo, input: lines.join('\n') + '\n', encoding: 'utf8' }).stdout.trim(); };
    const commit = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit-tree', mk(ents), '-m', 'x'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
    const dir = join(T, `out${n}`); mkdirSync(dir);
    return () => exportBaseTree(repo, commit, dir);
  };
  const sink = join(T, 'sink'); mkdirSync(sink);
  const refuses = (ents, re) => assert.throws(tree(ents), (e) => e.code === 'red_base_unsupported' && re.test(e.message), JSON.stringify(ents.map(e => e.name)));
  refuses([{ mode: '120000', name: 'A', body: sink }, { mode: '100644', name: 'a/x.txt', body: 'escaped\n' }], /symlink|case folding/);
  assert.deepEqual(readdirSync(sink), [], 'nothing was written through the symlink');
  refuses([{ mode: '100644', name: '.GIT/config', body: '[core]\n' }], /refused tree path/);
  refuses([{ mode: '100644', name: 'README', body: 'u\n' }, { mode: '100644', name: 'readme', body: 'l\n' }], /case folding/);
  refuses([{ mode: '100644', name: 'A', body: 'f\n' }, { mode: '100644', name: 'a/x.txt', body: 'x\n' }], /case folding/);
  const okTree = tree([{ mode: '100755', name: 'tools/run.sh', body: '#!/bin/sh\n' }, { mode: '100644', name: 'docs/in.txt', body: 'p\n' }]);
  assert.equal(okTree(), 2);
  assert.equal(statSync(join(T, `out${n}`, 'tools', 'run.sh')).mode & 0o111, 0o111, 'the exec bit is applied (and verified)');
  assert.equal(statSync(join(T, `out${n}`, 'docs', 'in.txt')).mode & 0o111, 0);
});

// ------------------------------------------------------------------ round 3 regressions (owner-authorized: REVIEW-PR4b-OPUS-R2-CONFIRM m15, m16)

const nestedImpl = (t) => run(t, { base: { 'src/impl.mjs': IMPL_V1, 'spec/helpers/h.mjs': 'export const expected = () => 2;\n', 'spec/gen/g.mjs': 'export const g = 1;\n' },
  nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
    { id: 'impl', deps: ['r'], reads: ['docs/in.txt'], writes: ['src/impl.mjs', 'spec/gen'] }],
  behaviour: { r: { write: { 'spec/red.test.mjs': HSPEC } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });

test('R3-1 (m15, PROBE-F2) an implementation write nested inside the RED node\'s write scope does not hide its test inputs: a helper correction invalidates RED', { skip: SKIP }, (t) => {
  const { fx } = nestedImpl(t);
  shipped(fx);
  writeFileSync(join(fx.repo, 'spec', 'helpers', 'h.mjs'), 'export const expected = (v) => v;\n');
  vacuousStaysOut(fx, 'spec/helpers/h.mjs');
});

test('R3-1b (m15) a correction of only the nested implementation path does not invalidate RED (no invalidation loop)', { skip: SKIP }, (t) => {
  const { fx } = nestedImpl(t);
  shipped(fx);
  writeFileSync(join(fx.repo, 'spec', 'gen', 'g.mjs'), 'export const g = 2;\n');
  const g = succeed(fx, { kind: 'correction', reason: 'generated code fix', paths: ['spec/gen/g.mjs'] });
  ok(g);
  assert.deepEqual(g.out.generation.invalidated.red, [], 'an implementation path is never a RED test input');
  ok(fx.gate('review', passReview('rx2', candidate(fx, stateOf(fx)), { generation: 1 })));
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
});

test('R3-2 (m16, PROBE-H) a candidate-deleted own test input is deleted in the base export too: the renewed RED runs without it, no vacuous RED ships', { skip: SKIP }, (t) => {
  const FSPEC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\nimport { value } from '../src/impl.mjs';\n"
    + "test('fails on assertion', () => { assert.equal(value(), existsSync(new URL('./fixtures/x.json', import.meta.url)) ? 2 : value()); });\n";
  const { fx } = baseResident(t, { 'spec/fixtures/x.json': '{}\n' }, FSPEC);
  shipped(fx);
  rmSync(join(fx.repo, 'spec', 'fixtures', 'x.json'));
  const g = succeed(fx, { kind: 'correction', reason: 'drop fixture', paths: ['spec/fixtures/x.json'] });
  ok(g);
  assert.deepEqual(g.out.generation.invalidated.red, ['r']);
  refused(fx.gate('red', { node: 'r', command: 'unit' }), 'spec_not_failing'); // without the fixture the spec passes on the base: never RED
  ok(fx.gate('review', passReview('rx2', candidate(fx, stateOf(fx)), { generation: 1 })));
  refused(fx.gate('ship-ready', {}), 'red_renewal_pending');
});

test('R3-2b (m16) the deletion is bound in the RED evidence (a re-appearance invalidates); a deletion outside the RED node\'s writes is not applied', { skip: SKIP }, (t) => {
  // the spec fails while src/extra.mjs (an implementation file on the base) exists; the candidate deleted it before RED
  const XSPEC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\n"
    + "test('fails on assertion', () => { assert.equal(existsSync(new URL('../src/extra.mjs', import.meta.url)) && !existsSync(new URL('./fixtures/gone.json', import.meta.url)), false); });\n";
  const { fx } = run(t, { base: { 'src/impl.mjs': IMPL_V1, 'src/extra.mjs': 'export const x = 1;\n', 'spec/fixtures/gone.json': '{}\n' },
    nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], writes: ['src'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': XSPEC } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  rmSync(join(fx.repo, 'src', 'extra.mjs')); rmSync(join(fx.repo, 'spec', 'fixtures', 'gone.json'));
  ok(fx.gate('red', { node: 'r', command: 'unit' }), 'RED: the implementation file stays (base version), the own fixture is gone');
  const ev = stateOf(fx).gates.red.r;
  assert.deepEqual(ev.base_tree.overlay.filter(x => x.absent).map(x => x.path), ['spec/fixtures/gone.json'], 'only the own-write deletion is applied and recorded');
  assert.ok(!ev.base_tree.overlay.some(x => x.path === 'src/extra.mjs'));
  writeFileSync(join(fx.repo, 'spec', 'fixtures', 'gone.json'), '{}\n');
  const d = fx.cli('drive');
  assert.ok(d.status === 0 || d.status === 2, d.stderr);
  assert.ok(!stateOf(fx).gates.red.r || stateOf(fx).gates.red_invalid?.r, 'the re-appeared input no longer binds RED');
});

// ------------------------------------------------------------------ round 3b regressions (owner-authorized, m16 only: VERIFY-PR4b-DIRDELETE)

/** Fails on assertion while `check` (relative to the spec) exists (impl v1 != 2); passes trivially when it is absent. */
const DSPEC = (check) => "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\nimport { value } from '../src/impl.mjs';\n"
  + `test('fails on assertion', () => { assert.equal(value(), existsSync(new URL('${check}', import.meta.url)) ? 2 : value()); });\n`;
test('R3b-DIRNEST (m16) a correction deleting the fixture directory: the export loses the emptied directories too, no vacuous RED', { skip: SKIP }, (t) => {
  const files = { 'spec/fixtures/a.json': '{}\n', 'spec/fixtures/sub/b.json': '{}\n' };
  const { fx } = baseResident(t, files, DSPEC('./fixtures'));
  shipped(fx);
  rmSync(join(fx.repo, 'spec', 'fixtures'), { recursive: true });
  const g = succeed(fx, { kind: 'correction', reason: 'drop fixtures', paths: Object.keys(files) });
  ok(g);
  assert.deepEqual(g.out.generation.invalidated.red, ['r']);
  refused(fx.gate('red', { node: 'r', command: 'unit' }), 'spec_not_failing'); // the candidate has no fixtures dir: neither has the export
  ok(fx.gate('review', passReview('rx2', candidate(fx, stateOf(fx)), { generation: 1 })));
  refused(fx.gate('ship-ready', {}), 'red_renewal_pending');
});

test('R3b-KEEP (m16 negative) a directory that still holds another tracked file is not removed from the export', { skip: SKIP }, (t) => {
  const { fx } = baseResident(t, { 'spec/fixtures/x.json': '{}\n', 'spec/fixtures/keep.json': '{}\n' }, DSPEC('./fixtures'));
  shipped(fx);
  rmSync(join(fx.repo, 'spec', 'fixtures', 'x.json'));
  ok(succeed(fx, { kind: 'correction', reason: 'drop one fixture', paths: ['spec/fixtures/x.json'] }));
  ok(fx.gate('red', { node: 'r', command: 'unit' }), 'the fixtures dir still exists in the export (keep.json): RED fails on the base');
  assert.deepEqual(stateOf(fx).gates.red.r.base_tree.overlay.filter(x => x.absent).map(x => x.path), ['spec/fixtures/x.json']);
});

test('R3b-SYM (m16) a deleted test input re-added as a DANGLING symlink is present, not absent: RED is invalidated', { skip: SKIP }, (t) => {
  const { fx } = baseResident(t, { 'spec/fixtures/x.json': '{}\n', 'spec/fixtures/keep.json': '{}\n' }, DSPEC('./fixtures/keep.json'));
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  rmSync(join(fx.repo, 'spec', 'fixtures', 'x.json'));
  ok(fx.gate('red', { node: 'r', command: 'unit' }));
  assert.deepEqual(stateOf(fx).gates.red.r.base_tree.overlay.filter(x => x.absent).map(x => x.path), ['spec/fixtures/x.json']);
  symlinkSync('does-not-exist', join(fx.repo, 'spec', 'fixtures', 'x.json'));
  fx.cli('drive');
  const S = stateOf(fx);
  assert.ok(!S.gates.red.r && S.gates.red_invalid?.r, 'the recorded absence no longer holds: RED invalidated');
  assert.deepEqual(S.gates.red_invalid.r.changed, ['spec/fixtures/x.json']);
  const again = fx.gate('red', { node: 'r', command: 'unit' });
  assert.notEqual(again.out?.code, 'red_accepted', 'the symlink is never re-recorded as absent (no repeated renewal)');
});

test('R3b-FG (m16, Git-defined export) file-granular RED node writes: deleting the last fixture leaves no emptied directory in the export', { skip: SKIP }, (t) => {
  const { fx } = run(t, { base: { 'src/impl.mjs': IMPL_V1, 'spec/fixtures/a.json': '{}\n' },
    nodes: [{ id: 'r', writes: ['spec/red.test.mjs', 'spec/fixtures/a.json'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], reads: ['docs/in.txt'], writes: ['src/impl.mjs'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': DSPEC('./fixtures') } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  shipped(fx);
  rmSync(join(fx.repo, 'spec', 'fixtures', 'a.json')); // a plain rm: the live worktree keeps spec/fixtures/ empty; git (and a fresh clone) has no such dir
  const g = succeed(fx, { kind: 'correction', reason: 'drop fixture', paths: ['spec/fixtures/a.json'] });
  ok(g);
  assert.deepEqual(g.out.generation.invalidated.red, ['r']);
  refused(fx.gate('red', { node: 'r', command: 'unit' }), 'spec_not_failing');
  ok(fx.gate('review', passReview('rx2', candidate(fx, stateOf(fx)), { generation: 1 })));
  refused(fx.gate('ship-ready', {}), 'red_renewal_pending');
});

// ------------------------------------------------------------------ RED inputs are part of the Git-defined candidate (VERIFY-PR4b-REDOVERLAY)

const GSPEC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '../src/impl.mjs';\nimport { want } from './helper.mjs';\n"
  + "test('fails on assertion', () => { assert.equal(value(), want); });\n";
for (const [tag, base, accepted] of [
  ['TRK', { 'spec/helper.mjs': 'export const want = 0;\n' }, true],   // tracked helper on the base, modified by the candidate
  ['UNTR', {}, true],                                                 // untracked, not ignored: in the candidate
  ['IGN', { '.gitignore': 'spec/helper.mjs\n' }, false],             // gitignored helper: only on disk, absent from a fresh clone
  ['SPECIGN', { '.gitignore': 'spec/red.test.mjs\n' }, false],       // the RED spec itself gitignored
]) test(`RO-${tag} a RED input must be part of the Git-defined candidate (tracked or untracked-not-ignored), else the renewal refuses`, { skip: SKIP }, (t) => {
  const { fx } = run(t, { base: { 'src/impl.mjs': IMPL_V1, ...base },
    nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], reads: ['docs/in.txt'], writes: ['src/impl.mjs'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': GSPEC, 'spec/helper.mjs': 'export const want = 2;\n' } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  const red = fx.gate('red', { node: 'r', command: 'unit' });
  if (!accepted) {
    refused(red, 'red_input_not_in_candidate');
    assert.match(red.out.reasons[0], tag === 'IGN' ? /spec\/helper\.mjs/ : /spec\/red\.test\.mjs/);
    return;
  }
  ok(red, 'RED');
  ok(fx.cli('drive'));
  ok(fx.gate('review', passReview('rx1', candidate(fx, stateOf(fx)))));
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
});

for (const [tag, base, target] of [
  ['SYMIGN', { '.gitignore': 'ignored/\n' }, '../ignored/want.mjs'], // a candidate-owned link to an ignored file
  ['SYMTRK', { 'spec/target.mjs': 'export const want = 2;\n' }, 'target.mjs'], // a link to a tracked file: symlinked RED inputs are unsupported
]) test(`RO-${tag} a symlinked RED input is never dereferenced into the export: the renewal refuses red_input_symlink`, { skip: SKIP }, (t) => {
  const { fx } = run(t, { base: { 'src/impl.mjs': IMPL_V1, ...base },
    nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], reads: ['docs/in.txt'], writes: ['src/impl.mjs'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': GSPEC } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  if (tag === 'SYMIGN') { mkdirSync(join(fx.repo, 'ignored')); writeFileSync(join(fx.repo, 'ignored', 'want.mjs'), 'export const want = 2;\n'); }
  symlinkSync(target, join(fx.repo, 'spec', 'helper.mjs'));
  const red = refused(fx.gate('red', { node: 'r', command: 'unit' }), 'red_input_symlink');
  assert.match(red.out.reasons[0], /spec\/helper\.mjs/);
});

test('RO-DOT a ./-prefixed redSpecs path is judged by its normalised path (accepted when it is part of the candidate)', { skip: SKIP }, (t) => {
  const { fx } = run(t, { nodes: [{ id: 'r', writes: ['spec/red.test.mjs'], redSpecs: [{ file: './spec/red.test.mjs', name: 'fails on assertion' }] },
    { id: 'impl', deps: ['r'], reads: ['docs/in.txt'], writes: ['src/impl.mjs'] }] });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  const red = fx.gate('red', { node: 'r', command: 'unit' });
  assert.notEqual(red.out?.code, 'red_input_not_in_candidate', red.stdout);
  ok(red, 'RED');
});

// ------------------------------------------------------------------ one canonical overlay path (RCA-PR4B-REDOVERLAY-ROUND2: a different mechanism)

for (const sp of ['.//README.md']) // the other spellings: RC-TABLE
  test(`RC-IMPL ${JSON.stringify(sp)}: a candidate-added file in a DEPENDENT's writes is refused red_overlay_implementation, whatever its spelling`, { skip: SKIP }, (t) => {
    const { fx } = run(t, { nodes: [{ id: 'r', writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }, { file: sp, name: 'x' }] },
      { id: 'impl', deps: ['r'], reads: ['docs/in.txt'], writes: ['src/impl.mjs', 'README.md'] }] });
    ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
    writeFileSync(join(fx.repo, 'README.md'), 'candidate implementation\n');
    const r = refused(fx.gate('red', { node: 'r', command: 'unit' }), 'red_overlay_implementation');
    assert.match(r.out.reasons[0], /^README\.md is overlaid \(README\.md\)/, 'judged and named by the canonical path');
  });

test('RC-TABLE the same file in four spellings reaches every overlay consumer with one canonical path and identical outcomes', { skip: FS_SKIP }, async (t) => {
  const { redOverlay } = await import('./engine-succession.mjs');
  const repo = tmpDir('pr4b-canon-');
  t.after(() => spawnSync('rm', ['-rf', repo]));
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...a], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  for (const [p, c] of Object.entries({ 'spec/base.mjs': 'b\n', 'spec/gone.mjs': 'g\n', 'lib/x.mjs': 'i\n' })) { mkdirSync(join(repo, dirname(p)), { recursive: true }); writeFileSync(join(repo, p), c); }
  writeFileSync(join(repo, '.gitignore'), 'spec/ign.mjs\nignored/\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  const commit = git('rev-parse', 'HEAD').stdout.trim();
  mkdirSync(join(repo, 'ignored', 'd'), { recursive: true }); writeFileSync(join(repo, 'ignored', 'd', 'x.mjs'), 'ignored bytes\n');
  symlinkSync('../ignored/d', join(repo, 'spec', 'ld')); // an intermediate symlinked directory
  writeFileSync(join(repo, 'spec', 'a.mjs'), 'a\n'); writeFileSync(join(repo, 'spec', 'ign.mjs'), 'i\n'); writeFileSync(join(repo, 'lib', 'x.mjs'), 'i2\n');
  symlinkSync('base.mjs', join(repo, 'spec', 'l.mjs'));
  spawnSync('rm', [join(repo, 'spec', 'gone.mjs')]);
  const S = { nodes: { r: { id: 'r', writes: ['spec'], deps: [] }, impl: { id: 'impl', writes: ['lib'], deps: ['r'] } } };
  writeFileSync(join(repo, 'spec', 'base.mjs'), 'modified helper');
  const files = ['spec/a.mjs', 'spec/base.mjs'];
  const overlay = (subjects, file = files[0]) => redOverlay(repo, S, 'r', [{ file, name: 'n' }], commit, files, subjects);
  assert.ok(overlay([]).overlay.some(x => x.from === files[1]));
  assert.deepEqual(overlay(['./spec/base.mjs']).overlay.map(x => x.from), [files[0]]);
  assert.equal(overlay([files[1]], files[1]).code, 'red_overlay_implementation');
  writeFileSync(join(repo, 'spec', 'base.mjs'), 'b\n');
  const spell = (c) => [c, `./${c}`, `.//${c}`, c.replace('/', '//')];
  const changed = (extra = []) => ['spec/a.mjs', 'spec/l.mjs', 'spec/gone.mjs', 'lib/x.mjs', ...extra];
  const seen = (r) => JSON.stringify(r.ok ? { overlay: r.overlay, absent: r.absent } : { code: r.code, reasons: r.reasons });
  for (const [what, c, chg, want] of [
    ['copy destination', 'spec/a.mjs', ['spec/a.mjs'], (r) => r.ok && r.overlay.some(x => x.path === 'spec/a.mjs' && x.from === 'spec/a.mjs')],
    ['membership', 'spec/ign.mjs', ['spec/a.mjs'], (r) => r.code === 'red_input_not_in_candidate' && /^spec\/ign\.mjs /.test(r.reasons[0])],
    ['implementation overlap', 'lib/x.mjs', ['lib/x.mjs'], (r) => r.code === 'red_overlay_implementation' && /^lib\/x\.mjs /.test(r.reasons[0])],
    ['symlink refusal', 'spec/l.mjs', ['spec/l.mjs'], (r) => r.code === 'red_input_symlink' && /^spec\/l\.mjs /.test(r.reasons[0])],
  ]) {
    const outs = spell(c).map(sp => redOverlay(repo, S, 'r', [{ file: sp, name: 'n' }], commit, chg));
    assert.ok(want(outs[0]), `${what}: ${seen(outs[0])}`);
    assert.deepEqual(outs.map(seen), outs.map(() => seen(outs[0])), `${what}: identical for ${spell(c).join(' | ')}`);
  }
  for (const sp of spell('spec/ld/x.mjs')) assert.notEqual(redOverlay(repo, S, 'r', [{ file: sp, name: 'n' }], commit, ['spec/ld']).ok, true, `${sp}: never read through a symlinked directory`);
  // the absence record, from the change set in any spelling
  const abs = spell('spec/gone.mjs').map(sp => redOverlay(repo, S, 'r', [{ file: 'spec/a.mjs', name: 'n' }], commit, ['spec/a.mjs', sp]));
  assert.deepEqual(abs.map(r => r.absent), abs.map(() => ['spec/gone.mjs']));
  for (const bad of ['../x.mjs', '/etc/passwd', 'spec/../../x.mjs'])
    assert.equal(redOverlay(repo, S, 'r', [{ file: bad, name: 'n' }], commit, changed()).code, 'red_input_path_invalid', bad);
});


// ------------------------------------------------------------------ one reader of candidate bytes (canon round 1 repair)

for (const [tag, specPath, req, writes] of [['ROOT', 'red.test.cjs', './', ['red.test.cjs']], ['UP', 'spec/red.test.cjs', '../', ['spec']]])
  test(`RD-${tag} a valid import of the repository root directory (require('${req}')) is resolved, not refused`, { skip: SKIP }, (t) => {
    const cjs = `const test = require('node:test'); const assert = require('node:assert/strict'); const { value } = require('${req}');\n`
      + "test('fails on assertion', () => { assert.equal(value(), 2); });\n";
    const { fx } = run(t, { base: { 'index.js': 'module.exports = { value: () => 1 };\n' }, testCommands: { unit: { ...TAP, args: ['--test', '--test-reporter=tap', specPath] } },
      nodes: [{ id: 'r', writes, redSpecs: [{ file: specPath, name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], writes: ['lib'] }],
      behaviour: { r: { write: { [specPath]: cjs } }, impl: { write: { 'lib/x.js': '1' } } } });
    ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
    ok(fx.gate('red', { node: 'r', command: 'unit' }), `require('${req}') resolves the base index.js`);
  });

const LSPEC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '../src/impl.mjs';\nimport { want } from './lib/h.mjs';\n"
  + "test('fails on assertion', () => { assert.equal(value(), want); });\n";
test('RD-M1 a file removed from the index (git rm --cached), ignored and left on disk is refused: the SHIP commit cannot contain it', { skip: SKIP }, (t) => {
  const { fx, o } = run(t, { base: { 'src/impl.mjs': IMPL_V1, 'spec/lib/h.mjs': 'export const want = 2;\n' },
    nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], writes: ['src/impl.mjs'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': LSPEC } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  o.git('rm', '-q', '--cached', 'spec/lib/h.mjs');
  writeFileSync(join(fx.repo, '.gitignore'), 'spec/lib\n');
  writeFileSync(join(fx.repo, 'spec', 'lib', 'h.mjs'), 'export const want = 3;\n'); // ignored bytes on disk (RED would fail on them for the wrong reason)
  const red = refused(fx.gate('red', { node: 'r', command: 'unit' }), 'red_input_not_in_candidate');
  assert.match(red.out.reasons[0], /spec\/lib\/h\.mjs .*ignored and untracked: the SHIP commit cannot contain it/);
});

test('RD-M2 a tracked directory replaced by a symlink to an ignored directory: RED never reads through it', { skip: SKIP }, (t) => {
  const { fx } = run(t, { base: { 'src/impl.mjs': IMPL_V1, 'spec/lib/h.mjs': 'export const want = 2;\n', '.gitignore': 'ignored/\n' },
    nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], writes: ['src/impl.mjs'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': LSPEC } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  mkdirSync(join(fx.repo, 'ignored', 'lib'), { recursive: true }); writeFileSync(join(fx.repo, 'ignored', 'lib', 'h.mjs'), 'export const want = 3;\n');
  rmSync(join(fx.repo, 'spec', 'lib'), { recursive: true });
  symlinkSync('../ignored/lib', join(fx.repo, 'spec', 'lib'));
  writeFileSync(join(fx.repo, '.gitignore'), 'ignored/\nspec/lib\n'); // after init: the tracked helper now lies below an ignored symlinked ancestor
  const red = fx.gate('red', { node: 'r', command: 'unit' });
  assert.notEqual(red.out?.code, 'red_accepted', red.stdout);
  refused(red, 'red_input_symlink');
  assert.match(red.out.reasons[0], /^spec\/lib\/h\.mjs is \(or lies below\) a symbolic link/);
});

test('RD-NFD an NFD spelling of a base-tracked non-ASCII file is the same path as its NFC spelling for every consumer; NUL is refused by code', { skip: FS_SKIP }, async (t) => {
  const { redOverlay } = await import('./engine-succession.mjs');
  const repo = tmpDir('pr4b-nfd-');
  t.after(() => spawnSync('rm', ['-rf', repo]));
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', '-c', 'core.precomposeunicode=true', ...a], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  const nfc = 'lib/é.mjs', nfd = 'lib/é.mjs';
  mkdirSync(join(repo, 'lib')); writeFileSync(join(repo, nfc), 'v1\n'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  const commit = git('rev-parse', 'HEAD').stdout.trim();
  writeFileSync(join(repo, nfc), 'v2\n');
  const S = { nodes: { r: { id: 'r', writes: ['spec'], deps: [] }, impl: { id: 'impl', writes: [nfc], deps: ['r'] } } };
  const outs = [nfc, nfd].map(sp => redOverlay(repo, S, 'r', [{ file: sp, name: 'n' }], commit, [nfc]));
  assert.equal(outs[0].code, 'red_overlay_implementation', JSON.stringify(outs[0]));
  assert.deepEqual(outs[1], outs[0], 'NFD and NFC give the identical refusal (one canonical NFC spelling)');
  assert.equal(redOverlay(repo, S, 'r', [{ file: 'spec/a\0.mjs', name: 'n' }], commit, [nfc]).code, 'red_input_path_invalid');
});

// ------------------------------------------------------------------ membership from candidate-id's own listing (RCA addendum)

test('RE-EXCL a pinned-excluded file (untracked session-log.md) never supplies RED bytes, even as a designed harness', { skip: SKIP }, (t) => {
  const NSPEC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '../lib/new.js';\ntest('fails on assertion', () => { assert.equal(value(), 2); });\n";
  const { fx } = run(t, { base: { 'src/impl.mjs': IMPL_V1 },
    nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }], redBaseline: [{ path: 'lib/new.js', harness: 'session-log.md' }] },
      { id: 'impl', deps: ['r'], writes: ['lib'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': NSPEC } }, impl: { write: { 'lib/new.js': 'export const value = () => 2;\n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  writeFileSync(join(fx.repo, 'session-log.md'), 'export const value = () => 1;\n'); // pinned exclusion: outside the candidate identity
  refused(fx.gate('red', { node: 'r', command: 'unit' }), 'red_input_not_in_candidate');
});

test('RE-NFD-OWN an NFD spelling in a dependent\'s writes cannot bypass the implementation exclusion', { skip: FS_SKIP }, async (t) => {
  const { redOverlay } = await import('./engine-succession.mjs');
  const repo = tmpDir('pr4b-nfdown-');
  t.after(() => spawnSync('rm', ['-rf', repo]));
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...a], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  const nfc = 'lib/é.mjs', nfd = 'lib/é.mjs';
  mkdirSync(join(repo, 'lib')); writeFileSync(join(repo, nfc), 'v1\n'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  const commit = git('rev-parse', 'HEAD').stdout.trim();
  writeFileSync(join(repo, nfc), 'v2\n');
  const S = { nodes: { r: { id: 'r', writes: ['lib'], deps: [] }, impl: { id: 'impl', writes: [nfd], deps: ['r'] } } }; // impl declared in NFD
  const r = redOverlay(repo, S, 'r', [{ file: nfc, name: 'n' }], commit, [nfc]);
  assert.equal(r.code, 'red_overlay_implementation', JSON.stringify(r));
});

test('RE-TOCTOU bytes that change between the candidate listing and the read are refused (red_input_changed)', { skip: FS_SKIP }, async (t) => {
  const { candidateReader } = await import('./engine-succession.mjs');
  const repo = tmpDir('pr4b-toctou-');
  t.after(() => spawnSync('rm', ['-rf', repo]));
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...a], { cwd: repo, encoding: 'utf8' });
  git('init', '-q'); writeFileSync(join(repo, 'base.txt'), 'b\n'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  const commit = git('rev-parse', 'HEAD').stdout.trim();
  mkdirSync(join(repo, 'spec')); writeFileSync(join(repo, 'spec', 'h.mjs'), 'listed\n');
  const R = candidateReader(repo, commit, []);
  assert.equal(R.read('spec/h.mjs').bytes?.toString(), 'listed\n');
  writeFileSync(join(repo, 'spec', 'h.mjs'), 'swapped\n'); // after the listing, before the read
  assert.equal(R.read('spec/h.mjs').code, 'red_input_changed');
  rmSync(join(repo, 'spec', 'h.mjs')); symlinkSync('../base.txt', join(repo, 'spec', 'h.mjs'));
  assert.equal(R.read('spec/h.mjs').code, 'red_input_symlink', 'a symlink swapped in is refused by the lstat walk');
});

test('RE-O1 an overlaid RED input that leaves the candidate after RED (ignored later) refuses ship-ready (the recorded overlay is revalidated)', { skip: SKIP }, (t) => {
  const { fx } = helperRun(t);
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  writeFileSync(join(fx.repo, '.gitignore'), 'spec/helpers\n'); // the helper RED ran with is no longer part of the candidate
  ok(fx.gate('review', passReview('rx1', candidate(fx, stateOf(fx)))));
  refused(fx.gate('ship-ready', {}), 'red_renewal_pending');
});

// ------------------------------------------------------------------ freshness in candidate-id's representation (single-source round 1)

test('RF-CRLF a Git-clean base spec checked out with CRLF (core.autocrlf) is not invalidated: RED stays valid, ship-ready accepts; a real edit still invalidates', { skip: SKIP }, (t) => {
  const SPEC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '../src/impl.mjs';\ntest('fails on assertion', () => { assert.equal(value(), 2); });\n";
  const { fx, o } = run(t, { base: { 'src/impl.mjs': IMPL_V1, 'spec/red.test.mjs': SPEC },
    nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], writes: ['src/impl.mjs'] }],
    behaviour: { r: { write: { 'spec/marker.txt': 'r ran\n' } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  o.git('config', 'core.autocrlf', 'true');
  rmSync(join(fx.repo, 'spec', 'red.test.mjs')); o.git('checkout', '--', 'spec/red.test.mjs');
  assert.ok(readFileSync(join(fx.repo, 'spec', 'red.test.mjs'), 'utf8').includes('\r\n'), 'the work tree holds CRLF');
  assert.equal(o.git('status', '--porcelain', '--', 'spec/red.test.mjs'), '', 'and Git reports it clean');
  ok(fx.gate('red', { node: 'r', command: 'unit' }));
  ok(fx.cli('drive'));
  let S = stateOf(fx);
  assert.ok(S.gates.red.r && !S.gates.red_invalid?.r, 'RED is not invalidated by the CRLF representation');
  ok(fx.gate('review', passReview('rx1', candidate(fx, S))));
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  writeFileSync(join(fx.repo, 'spec', 'red.test.mjs'), SPEC.replace("equal(value(), 2)", "equal(value(), 3)"));
  const after = fx.gate('ship-ready', {}); // a genuine edit of the spec still never ships (drift of the frozen node, or RED unbound)
  assert.equal(after.status, 2, after.stdout);
  assert.ok(['post_freeze_drift', 'red_renewal_pending'].includes(after.out?.code), after.stdout);
});

test('RF-ANCESTOR freshness uses the same reader: a listed helper whose ancestor directory became a symlink is no longer the recorded digest', { skip: FS_SKIP }, async (t) => {
  const { candidateReader } = await import('./engine-succession.mjs');
  const repo = tmpDir('pr4b-anc-');
  t.after(() => spawnSync('rm', ['-rf', repo]));
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...a], { cwd: repo, encoding: 'utf8' });
  git('init', '-q'); mkdirSync(join(repo, 'spec', 'lib'), { recursive: true }); writeFileSync(join(repo, 'spec', 'lib', 'h.mjs'), 'v1\n'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  const commit = git('rev-parse', 'HEAD').stdout.trim();
  writeFileSync(join(repo, 'spec', 'lib', 'h.mjs'), 'v2\n');
  const before = candidateReader(repo, commit, []).digestOf('spec/lib/h.mjs');
  assert.match(before, /^sha256:/);
  mkdirSync(join(repo, 'elsewhere')); writeFileSync(join(repo, 'elsewhere', 'h.mjs'), 'v2\n');
  rmSync(join(repo, 'spec', 'lib'), { recursive: true }); symlinkSync('../elsewhere', join(repo, 'spec', 'lib'));
  assert.notEqual(candidateReader(repo, commit, []).digestOf('spec/lib/h.mjs'), before, 'an identical byte stream through a symlinked ancestor is not the recorded input');
});

test('RD-M1b the fixture variant (read with existsSync, not imported): de-tracked + ignored + left on disk is refused, never a vacuous RED', { skip: SKIP }, (t) => {
  const { fx, o } = baseResident(t, { 'spec/fixtures/x.json': '{}\n' }, DSPEC('./fixtures/x.json'));
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  o.git('rm', '-q', '--cached', 'spec/fixtures/x.json');
  writeFileSync(join(fx.repo, '.gitignore'), 'spec/fixtures\n'); // the file stays on disk; a fresh clone of the SHIP commit has no fixture
  const red = refused(fx.gate('red', { node: 'r', command: 'unit' }), 'red_input_not_in_candidate');
  assert.match(red.out.reasons[0], /spec\/fixtures\/x\.json .*ignored and untracked/);
});

test('RD-M1c a force-added ignored file (tracked, in the index) is part of the SHIP commit and stays accepted', { skip: SKIP }, (t) => {
  const { fx, o } = run(t, { base: { 'src/impl.mjs': IMPL_V1, '.gitignore': 'spec/helper.mjs\n' },
    nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], reads: ['docs/in.txt'], writes: ['src/impl.mjs'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': GSPEC, 'spec/helper.mjs': 'export const want = 2;\n' } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  o.git('add', '-f', 'spec/helper.mjs');
  ok(fx.gate('red', { node: 'r', command: 'unit' }), 'tracked (force-added) although ignored: accepted');
});

for (const [tag, globallyIgnored] of [['IGN', true], ['NOTIGN', false]])
  test(`RD-M1-GLOBAL-${tag} the ignore check sees exactly the Git configuration candidate-id sees (a user-global core.excludesFile)`, { skip: SKIP }, (t) => {
    const { fx, o } = run(t, { base: { 'src/impl.mjs': IMPL_V1, 'spec/lib/h.mjs': 'export const want = 2;\n' },
      nodes: [{ id: 'r', writes: ['spec'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], writes: ['src/impl.mjs'] }],
      behaviour: { r: { write: { 'spec/red.test.mjs': LSPEC } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
    ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
    const home = join(fx.root, 'home'); mkdirSync(home);
    writeFileSync(join(home, 'excludes'), globallyIgnored ? 'spec/lib/\n' : 'nothing-here\n');
    writeFileSync(join(home, '.gitconfig'), `[core]\n\texcludesFile = ${join(home, 'excludes')}\n`);
    o.git('rm', '-q', '--cached', 'spec/lib/h.mjs'); // de-tracked, left on disk; ignored (if at all) ONLY by the user-global excludes file
    const inp = join(fx.root, 'red-g.json'); writeFileSync(inp, JSON.stringify({ node: 'r', command: 'unit' }));
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('./run-engine.mjs', import.meta.url)), 'gate', 'red', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--input', inp],
      { encoding: 'utf8', env: { ...fx.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config') }, timeout: 60000 });
    const out = JSON.parse(r.stdout || '{}');
    if (globallyIgnored) { assert.equal(out.code, 'red_input_not_in_candidate', r.stdout); assert.match(out.reasons[0], /ignored and untracked/); }
    else { // untracked, not ignored: the SHIP commit can contain it, so RED runs and is accepted
      assert.notEqual(out.code, 'red_input_not_in_candidate', r.stdout);
      assert.deepEqual([r.status, out.code], [0, 'red_accepted'], r.stdout + r.stderr);
    }
  });

// ------------------------------------------------------------------ D-13 / WP-2b: a ui run's own design-parity artifact is a legitimate correction path

const PARITY_ART = '.specs/design-parity/T-1.md';
const writeRepo = (fx, p, c) => { mkdirSync(join(fx.repo, dirname(p)), { recursive: true }); writeFileSync(join(fx.repo, p), c); };
/** A shipped run whose review is on the chain; `ui` adds the label. The artifact is written before the freeze is irrelevant: succession reads the candidate delta. */
const parityShipped = (t, ui) => {
  const { fx } = run(t, { config: { ...SUCCESSION, ...(ui ? { riskLabels: ['ui'] } : {}) } });
  ok(fx.cli('init', { dag: fx.dagFile }), 'init'); ok(fx.cli('drive'), 'drive r'); ok(fx.gate('red', { node: 'r', command: 'unit' }), 'RED');
  const d = fx.cli('drive'); ok(d, 'drive impl'); assert.equal(d.out.outcome, 'done', JSON.stringify(d.out));
  ok(fx.gate('review', passReview('rx1', candidate(fx, stateOf(fx)))), 'review');
  return fx;
};

test('D13-1 a ui run: a correction covering exactly the parity artifact is recorded; the fresh review still applies', { skip: SKIP }, (t) => {
  const fx = parityShipped(t, true);
  writeRepo(fx, PARITY_ART, 'corrected measured values\n');
  const g = succeed(fx, { kind: 'correction', reason: 'a review finding corrects a measured value', paths: [PARITY_ART] });
  ok(g);
  assert.equal(g.out.generation.review_required, true, 'a correction after a review still demands a fresh review');
  refused(fx.gate('review', passReview('rx2', candidate(fx, stateOf(fx)))), 'retry_unauthorized'); // no bypass: a review without the generation is not a fresh one
  ok(fx.gate('review', passReview('rx3', candidate(fx, stateOf(fx)), { generation: 1 })), 'the generation-authorized fresh review is accepted');
});

test('D13-2 the same path in a run WITHOUT the ui label is still succession_out_of_scope', { skip: SKIP }, (t) => {
  const fx = parityShipped(t, false);
  writeRepo(fx, PARITY_ART, 'x\n');
  const r = refused(succeed(fx, { kind: 'correction', reason: 'artifact', paths: [PARITY_ART] }), 'succession_out_of_scope');
  assert.equal(stateOf(fx).succession.g, 0);
  assert.match(r.out.reasons[0], /design-parity/);
});

test('D13-3 a ui run: every lookalike of the parity artifact stays succession_out_of_scope', { skip: SKIP }, (t) => {
  const fx = parityShipped(t, true);
  for (const [name, path, made = path] of [
    ['another ticket parity file', '.specs/design-parity/OTHER-1.md'],
    ['a sibling .mdx', '.specs/design-parity/T-1.mdx'],
    ['a path below the artifact', `${PARITY_ART}/inner.md`, PARITY_ART],
    ['a sibling .json', '.specs/design-parity/T-1.json'],
    ['another .specs file', '.specs/reviews/T-1.md'],
  ]) {
    writeRepo(fx, path, 'x\n');
    const r = refused(succeed(fx, { kind: 'correction', reason: 'lookalike', paths: [path] }), 'succession_out_of_scope');
    assert.ok(r.out.reasons[0].includes(path), `${name}: ${r.out.reasons[0]}`);
    assert.equal(stateOf(fx).succession.g, 0, name);
    rmSync(join(fx.repo, made), { recursive: true }); // one lookalike at a time
  }
});

test('D13-4 a ui run: the artifact plus an in-scope node write is recorded; the artifact plus an outside path is refused', { skip: SKIP }, (t) => {
  const fx = parityShipped(t, true);
  writeRepo(fx, PARITY_ART, 'corrected\n');
  writeRepo(fx, 'src/impl.mjs', 'export const value = () => 3;\n');
  writeRepo(fx, 'other/x.txt', 'outside\n');
  refused(succeed(fx, { kind: 'correction', reason: 'mixed with outside', paths: [PARITY_ART, 'src/impl.mjs', 'other/x.txt'] }), 'succession_out_of_scope');
  rmSync(join(fx.repo, 'other'), { recursive: true });
  const g = succeed(fx, { kind: 'correction', reason: 'artifact and an in-scope fix', paths: [PARITY_ART, 'src/impl.mjs'] });
  ok(g);
  assert.equal(g.out.generation.review_required, true);
});

// ---------------------------------------------------------------------------
// Phase 0, recovery path 1 qualification: a CI failure found AFTER SHIP_READY, the commit and the push is repaired by the
// EXISTING correction generation (no new mechanism): same run, proof renewed, a generation-authorized fresh review, ship-ready
// again, a follow-up commit pushed without force. Nothing here runs CI (the project's CI is outside the engine): the "CI fix"
// is the edit an orchestrator makes after reading a red CI result.

test('P4-15 P4-15b a CI-driven correction after SHIP_READY, the commit and the push: correction generation, renewed proof, fresh review, ship-ready, fast-forward follow-up push; no owner RETRY; a CI fix outside every node\'s writes is refused', { skip: SKIP }, (t) => ciCorrection(t));
// ASTF-135: the same correction on a run whose recovery init SUPPLIED (the DAG declares only its RED environment): the base has not moved, so
// the correction re-reviews and republishes fast-forward exactly as on a declared succession run; the default never blocks it
test('ASTF-135 P4-15 on a defaulted run: a CI correction re-reviews and republishes on the same branch, base unmoved', { skip: SKIP }, (t) => {
  const fx = ciCorrection(t, { redEnvironment: { setup: [] } });
  const S = stateOf(fx);
  assert.deepEqual([S.config.pinnedBase, S.config.succession, S.events.find((e) => e.type === 'FACTORY_DEFAULTS').applied], [{ remote: 'origin' }, { version: 1 }, ['pinnedBase', 'succession']]);
});
function ciCorrection(t, config = SUCCESSION) {
  const { fx, o } = run(t, { config, nodes: [{ id: 'r', writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
    { id: 'impl', deps: ['r'], writes: ['src'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } } });
  const before = shipped(fx);
  // SHIP: one commit, one push (the PR branch)
  o.git('add', '-A'); o.git('commit', '-q', '-m', 'ticket work');
  o.git('push', '-q', 'origin', 'HEAD:refs/heads/feat/t-1');
  const pushed = o.sha('HEAD');
  // the project's CI is red (a lint rule on a file the ticket owns): the orchestrator fixes it inside the approved writes
  writeFileSync(join(fx.repo, 'src', 'impl.mjs'), IMPL_V2 + 'export const lintFix = true;\n');
  const p = succeed(fx, undefined, { plan: 'true' });
  ok(p, 'plan');
  assert.deepEqual([p.out.transition.kind, p.out.transition.base_moved, p.out.transition.review_required], ['correction', false, true]);
  const g = succeed(fx, { kind: 'correction', reason: 'CI lint failure on a ticket-owned file', paths: ['src/impl.mjs'] });
  ok(g, 'succeed');
  assert.equal(g.out.code, 'generation_recorded');
  let S = stateOf(fx);
  assert.equal(S.run_id, before.run_id, 'same run: 0 restarts');
  assert.equal(S.succession.generations.length, 1);
  assert.equal(S.local_proof, null, 'the proof of the predecessor candidate is gone');
  assert.equal(S.ship_ready, undefined, 'SHIP_READY of the predecessor is gone');
  assert.deepEqual(g.out.generation.invalidated.red, [], 'the RED spec is untouched: RED stays valid on the same base');
  // no delivery continues on stale evidence
  const early = fx.gate('ship-ready', {});
  assert.notEqual(early.status, 0, 'ship-ready is refused until the fresh review is recorded: ' + early.stdout);
  // the independent fresh review of exactly the corrected candidate, then ship-ready (the proof is re-run by the engine)
  ok(fx.gate('review', passReview('rx2', candidate(fx, S), { generation: 1 })), 'fresh generation-authorized review');
  const ship = fx.gate('ship-ready', {});
  ok(ship, 'ship-ready');
  assert.equal(ship.out.code, 'ship_ready');
  S = stateOf(fx);
  assert.equal(S.local_proof.candidate_id, candidate(fx, S), 'the proof is bound to the corrected candidate');
  assert.ok(!/"event":"RETRY"/.test(readFileSync(fx.planFile, 'utf8')), 'no owner RETRY written');
  // delivery continues: a follow-up commit on the PR branch, pushed fast-forward (never a force push)
  o.git('add', '-A'); o.git('commit', '-q', '-m', 'fix: CI correction');
  o.git('push', '-q', 'origin', 'HEAD:refs/heads/feat/t-1');
  const remote = o.git('ls-remote', 'origin', 'refs/heads/feat/t-1').toString().split('\t')[0];
  assert.equal(remote, o.sha('HEAD'), 'the follow-up commit is on the PR branch');
  const ff = spawnSync('git', ['merge-base', '--is-ancestor', pushed, remote], { cwd: fx.repo, encoding: 'utf8' });
  assert.deepEqual([ff.status, remote !== pushed], [0, true], 'the first pushed head is an ancestor of the new remote head: a fast-forward');
  // the limit: a CI fix OUTSIDE every node's writes is never this run's generation
  mkdirSync(join(fx.repo, 'other'), { recursive: true });
  writeFileSync(join(fx.repo, 'other', 'broken-elsewhere.mjs'), 'export const fixed = true;\n');
  refused(succeed(fx, { kind: 'correction', reason: 'CI blocker outside the ticket', paths: ['other/broken-elsewhere.mjs'] }), 'succession_out_of_scope');
  return fx;
}

// ---------------------------------------------------------------------------
// SCRUM-124 pilot defect: a review REPAIR that edits a RED spec, accepted and CONFIRMed, left RED unbound with nothing to renew it
// (every node done, no pending repair): ship-ready answered red_renewal_pending, `gate red` dispatched_before_red, `succeed` found
// nothing changed (the repaired tree IS the recorded candidate), and no existing command resets the RED state. refreshRed now also
// runs after a done repair on a succession run, the same RED re-validation that every other spec edit already gets.

/** init, RED, impl, an original FAIL whose repair rewrites the RED spec with `repaired`, the repair, and its CONFIRM. */
function repairedSpec(t, repaired, { legacy = false } = {}) {
  const { fx } = run(t, { behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } },
    fix: { write: { 'spec/red.test.mjs': repaired } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  if (legacy) asLegacyRun(fx);
  ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx1', candidate(fx, stateOf(fx)), 'spec/red.test.mjs', fx.prompt('fix'))), 'round 1 FAIL on the RED spec');
  assert.equal(fx.cli('drive').out.repairs[0].state, 'done', 'the repair edited the RED spec');
  ok(fx.gate('review', confirmReview('rx1', candidate(fx, stateOf(fx)))), 'CONFIRM PASS');
  return fx;
}

test('P4-16 SCRUM-124 sequence: a repaired RED spec is renewed on the approved base by the next drive; ship-ready follows with no new review and no RETRY', { skip: SKIP }, (t) => {
  const repaired = spec('// repaired: the finding was about the spec\n');
  const fx = repairedSpec(t, repaired);
  const before = stateOf(fx);
  assert.equal(before.gates.red.r.spec_digests['spec/red.test.mjs'], digestOf(spec()), 'the RED evidence still names the OLD spec bytes');
  const d = fx.cli('drive');
  assert.equal(d.out.judgments[0]?.code, 'red_invalidated', d.stdout);
  assert.match(d.out.judgments[0].reason, /red_accepted/, 'the engine re-ran RED and it was accepted: ' + d.stdout);
  const S = stateOf(fx);
  assert.equal(S.gates.red.r.spec_digests['spec/red.test.mjs'], digestOf(repaired), 'RED is bound to the repaired spec bytes');
  assert.equal(S.gates.red.r.base_commit, S.base.merge_base, 'RED ran on the approved base, not on the candidate');
  const ship = fx.gate('ship-ready', {});
  ok(ship, 'ship-ready');
  assert.equal(ship.out.code, 'ship_ready');
  assert.equal(stateOf(fx).review_chain.length, before.review_chain.length, 'no further review was needed: the candidate is the one the CONFIRM passed');
  assert.ok(!/"event":"RETRY"/.test(readFileSync(fx.planFile, 'utf8')));
});

test('P4-16b the repaired spec no longer fails on the base: the engine re-run is refused, RED stays unbound and nothing ships', { skip: SKIP }, (t) => {
  // rows(1) equals rows(value()) on the base (value() is 1): the repaired spec passes without the implementation, so it proves nothing
  const vacuous = spec().replace('rows(2)', 'rows(1)');
  // ASTF-126: legacy run. In a new run this spec also fails on the candidate, so the CONFIRM is refused (P4-16b new run)
  const fx = repairedSpec(t, vacuous, { legacy: true });
  const d = fx.cli('drive');
  assert.equal(d.out.judgments[0]?.code, 'red_invalidated', d.stdout);
  assert.doesNotMatch(d.out.judgments[0].reason, /red_accepted/, 'the vacuous spec is not accepted as RED: ' + d.stdout);
  const ship = fx.gate('ship-ready', {});
  assert.notEqual(ship.status, 0, 'a spec that does not fail on the base never ships as RED evidence: ' + ship.stdout);
  assert.notEqual(ship.out?.code, 'ship_ready');
});

test('P4-16b new run: a repaired spec that fails on the candidate never reaches the CONFIRM and nothing ships', { skip: SKIP }, (t) => {
  const { fx } = run(t, { behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } },
    fix: { write: { 'spec/red.test.mjs': spec().replace('rows(2)', 'rows(1)') } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx1', candidate(fx, stateOf(fx)), 'spec/red.test.mjs', fx.prompt('fix'))));
  assert.equal(fx.cli('drive').out.repairs[0].state, 'done');
  assert.equal(fx.gate('prove', {}).out?.code, 'proof_failed');
  refused(fx.gate('review', confirmReview('rx1', candidate(fx, stateOf(fx))), { prove: false }), 'prove_required');
  assert.notEqual(fx.gate('ship-ready', {}).status, 0);
});

test('P4-16c one repair rewrites the specs of TWO RED nodes: both are re-validated on the approved base by the next drive, ship-ready follows', { skip: SKIP }, (t) => {
  const TAPB = { ...TAP, args: ['--test', '--test-reporter=tap', 'spec/red-b.test.mjs'] };
  const fixed = (tag) => spec(`// repaired ${tag}\n`);
  const { fx } = run(t, { testCommands: { unit: TAP, unitB: TAPB },
    nodes: [{ id: 'r', writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] },
      { id: 'rb', writes: ['spec/red-b.test.mjs'], redSpecs: [{ file: 'spec/red-b.test.mjs', name: 'fails on assertion' }] },
      { id: 'impl', deps: ['r', 'rb'], writes: ['src/impl.mjs'] }],
    behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, rb: { write: { 'spec/red-b.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } },
      fix: { write: { 'spec/red.test.mjs': fixed('a'), 'spec/red-b.test.mjs': fixed('b') } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.gate('red', { node: 'rb', command: 'unitB' })); ok(fx.cli('drive'));
  const rv = failReview('rx1', candidate(fx, stateOf(fx)), 'spec/red.test.mjs', fx.prompt('fix'));
  rv.primary.findings.push({ id: 'F2', severity: 'major', path: 'spec/red-b.test.mjs' });
  rv.reconciliation.dispositions.push({ finding_id: 'F2', source: 'primary', disposition: 'fix', approach: 'fix the finding', evidence: 'a defect of its own', distinct: true });
  ok(fx.gate('review', rv), 'FAIL naming both RED specs');
  assert.equal(fx.cli('drive').out.repairs[0].state, 'done');
  const cf = confirmReview('rx1', candidate(fx, stateOf(fx)));
  cf.primary.checked_findings = ['F1', 'F2'];
  ok(fx.gate('review', cf), 'CONFIRM PASS');
  const d = fx.cli('drive');
  assert.deepEqual(d.out.judgments.map(j => j.node).sort(), ['r', 'rb'], d.stdout);
  assert.ok(d.out.judgments.every(j => /red_accepted/.test(j.reason)), d.stdout);
  const S = stateOf(fx);
  assert.equal(S.gates.red.r.spec_digests['spec/red.test.mjs'], digestOf(fixed('a')));
  assert.equal(S.gates.red.rb.spec_digests['spec/red-b.test.mjs'], digestOf(fixed('b')));
  const ship = fx.gate('ship-ready', {});
  ok(ship, 'ship-ready');
  assert.equal(ship.out.code, 'ship_ready');
});

test('P4-16d idempotence: after the renewal the next drive is a no-op; a done repair that did not touch a RED spec renews nothing', { skip: SKIP }, (t) => {
  const repaired = spec('// repaired: the finding was about the spec\n');
  const fx = repairedSpec(t, repaired);
  assert.equal(fx.cli('drive').out.judgments[0]?.code, 'red_invalidated');
  const again = fx.cli('drive');
  assert.deepEqual(again.out.judgments, [], 'the renewed RED binds the repaired spec: nothing left to re-validate: ' + again.stdout);
  assert.equal(again.out.outcome, 'done');
  ok(fx.gate('ship-ready', {}));
  // a repair of the IMPLEMENTATION (no RED spec written): no judgment, no RED re-run, ship-ready follows
  const { fx: g } = run(t, { behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } },
    fix: { write: { 'src/impl.mjs': IMPL_V2 + '// fix\n' } } } });
  ok(g.cli('init', { dag: g.dagFile })); ok(g.cli('drive')); ok(g.gate('red', { node: 'r', command: 'unit' })); ok(g.cli('drive'));
  ok(g.gate('review', failReview('rx1', candidate(g, stateOf(g)), 'src/impl.mjs', g.prompt('fix'))));
  assert.equal(g.cli('drive').out.repairs[0].state, 'done');
  ok(g.gate('review', confirmReview('rx1', candidate(g, stateOf(g)))));
  const before = stateOf(g).gates.red.r;
  const d = g.cli('drive');
  assert.deepEqual(d.out.judgments, [], d.stdout);
  assert.deepEqual(stateOf(g).gates.red.r, before, 'RED evidence untouched');
  ok(g.gate('ship-ready', {}));
});

for (const exit of [0, 1, 'crash']) test(`ASTF-137, ASTF-216 (E2): a remedy that writes OUTSIDE its write set (${exit === 'crash' ? 'killed after writing' : `exit ${exit}`}) stands judged until a recorded factory deviation covers its stray paths; then the existing supersede path runs one new RCA (never one beside an open remedy)`, { skip: SKIP }, async (t) => {
  const { fx } = run(t, { behaviour: { r: { write: { 'spec/red.test.mjs': spec() } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } }, fix: { write: { 'src/impl.mjs': IMPL_V2 + '// fix 1\n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx1', candidate(fx, stateOf(fx)), 'src/impl.mjs', fx.prompt('fix'), { distinct: true, approach: 'patch the formatter' })), 'round 1 FAIL');
  ok(fx.cli('drive'), 'repair');
  ok(fx.gate('review', failConfirm('rx1', candidate(fx, stateOf(fx)), fx.prompt('repair-rx1-2'))), 'confirmation FAIL');
  secondRound(fx);
  const rec = gateRca(fx, RCA());
  ok(rec, rec.stdout);
  const id = rec.out.record.id;
  writeFileSync(stateOf(fx).repairs.find(r => r.id === id).promptFile, 'NODE=stray\n');
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), stray: { write: { 'src/impl.mjs': IMPL_V2 + '// remedy\n', 'src/elsewhere.mjs': 'export const x = 1;\n' }, ...(exit === 'crash' ? { killGroup: true } : { exit }) } });
  fx.cli('drive');
  assert.equal(stateOf(fx).repairs.find(r => r.id === id).state, 'failed');
  assert.ok(fx.cli('status').out.judgments.some(j => ['repair_outside_findings', 'ownership_violation', 'crash_with_writes'].includes(j.code) && j.node === id), 'the out-of-scope write stands as the remedy\'s judgment: ' + JSON.stringify(fx.cli('status').out.judgments));
  // a crash that wrote outside is the judgment alone, never also a failed-remedy note (integration review: the dangling else)
  assert.equal(stateOf(fx).events.filter(e => e.type === 'RCA_REMEDY_FAILED' && e.repair === id).length, 0, J(stateOf(fx).events.filter(e => e.type === 'RCA_REMEDY_FAILED')));
  const RCA2 = RCA({ remedy: 'invalidate the cache at the producer and add a regression spec', paths: ['src/impl.mjs', 'src/elsewhere.mjs'] });
  assert.equal(gateRca(fx, RCA2).out.code, 'rca_remedy_outside', 'no new RCA supersedes it while its stray paths are uncovered');
  // ASTF-216 (E2): the stray paths are a Factory deviation request; the deviation covers them and takes the remedy's judgment (retained)
  const q = fx.cli('status').out.deviation_requests;
  assert.deepEqual(q, [{ node: 'impl', paths: ['src/elsewhere.mjs'], cause: 'repair_outside_findings', remedy: id }], J(q));
  const { makeWorld, worldDeps, opts, WAVE_ID } = await import('./supervisor.test-helper.mjs');
  const { SUPERVISOR_ENV } = await import('./engine-supervised.mjs');
  const dir = join(fx.root, 'wave');
  const { manifest } = makeWorld(dir, [{ key: 'T-1' }]);
  Object.assign(manifest.tickets[0], { worktree: fx.repo, run_id: 'run-1' });
  writeFileSync(join(dir, 'manifest.json'), J(manifest));
  const supervisor = await fx.runModule('supervisor.mjs');
  const cover = async () => {
    const r = await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => stateOf(fx) }));
    assert.ok(r.out.tickets?.['T-1']?.deviated, J(r.out));
    return r.out.tickets['T-1'].deviated;
  };
  const first = await cover();
  fx.env[SUPERVISOR_ENV] = WAVE_ID;
  const st = fx.cli('status').out;
  assert.ok(!st.judgments.some(j => j.node === id), J(st.judgments));
  assert.equal(st.deviation_requests, undefined, 'answered');
  assert.ok(stateOf(fx).deviations.find(d => d.id === first).retained.some(x => x.judgment?.node === id), 'the judgment is retained in the record');
  // a later, unrelated deviation never clears the remedy again or rebinds drift on its behalf (the remedy changed src/impl.mjs: a later
  // change of it is drift the remedy's record must not absorb)
  const implBefore = readFileSync(join(fx.repo, 'src', 'impl.mjs'), 'utf8');
  writeFileSync(join(fx.repo, 'src', 'impl.mjs'), implBefore + '// drift after the covering deviation\n');
  const fpsBefore = J(Object.fromEntries(Object.entries(stateOf(fx).nodes).map(([k, n]) => [k, n.fps ?? null])));
  const other = join(fx.root, 'dev-other.json');
  writeFileSync(other, J({ id: 'dev-other', objective: stateOf(fx).plan_digest, authorized_by: 'factory:supervisor', reason: 'an unrelated path the objective needs', node: 'impl', paths: ['src/unrelated.mjs'] }));
  ok(fx.cli('deviate', { input: other }));
  assert.equal(J(Object.fromEntries(Object.entries(stateOf(fx).nodes).map(([k, n]) => [k, n.fps ?? null]))), fpsBefore, 'no fingerprint rebound by the unrelated deviation');
  assert.ok(!(stateOf(fx).deviations.find(d => d.id === 'dev-other').retained ?? []).some(x => x.judgment?.node === id || x.rebound), J(stateOf(fx).deviations.find(d => d.id === 'dev-other').retained));
  writeFileSync(join(fx.repo, 'src', 'impl.mjs'), implBefore); // undo the drift for the rest of the run
  if (exit === 0) {
    // A different remedy also strays onto that file. Its judgment needs a new reviewed record, with no new grant.
    const repeated = gateRca(fx, RCA({ remedy: 'change the fixture loader to reject stale rows' }));
    ok(repeated);
    const nextId = repeated.out.record.id;
    writeFileSync(stateOf(fx).repairs.find(r => r.id === nextId).promptFile, 'NODE=strayAgain\n');
    fx.behave({ strayAgain: { write: { 'src/elsewhere.mjs': 'export const x = 3;\n' } } });
    fx.cli('drive');
    assert.equal(gateRca(fx, RCA2).out.code, 'rca_remedy_outside');
    const second = await cover();
    assert.notEqual(second, first);
    const d = stateOf(fx).deviations.find(x => x.id === second);
    assert.deepEqual(d.added, []);
    assert.ok(d.retained.some(x => x.judgment?.node === nextId));
  }
  const rec2 = gateRca(fx, RCA2);
  ok(rec2, rec2.stdout);
  assert.equal(stateOf(fx).repairs.find(r => r.id === id).state, 'cancelled', 'the failed remedy is superseded');
  assert.equal(stateOf(fx).repairs.filter(r => r.kind === 'rca' && !['cancelled', 'replaced'].includes(r.state)).length, 1, 'one open remedy');
  assert.equal(gateRca(fx, RCA({ remedy: 'yet another remedy beside it, other words' })).out.code, 'rca_pending', 'never a second RCA beside it');
  // the new remedy is carried out, the formerly stray path now inside its write set
  const id2 = rec2.out.record.id;
  writeFileSync(stateOf(fx).repairs.find(r => r.id === id2).promptFile, 'NODE=remedy2\n');
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), remedy2: { write: { 'src/impl.mjs': IMPL_V2 + '// remedy 2\n', 'src/elsewhere.mjs': 'export const x = 2;\n' } } });
  const dr = fx.cli('drive');
  assert.equal(stateOf(fx).repairs.find(r => r.id === id2).state, 'done', dr.stdout.slice(0, 1500));
  assert.ok(!fx.cli('status').out.judgments.some(j => ['repair_outside_findings', 'ownership_violation'].includes(j.code)));
});
