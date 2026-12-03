/**
 * ASTF-133 (B10; Claude backlog B-13a/b/f, B-08): routine technical authority is separated from the decisions the owner
 * reserves. Behavioural tests through the real engine CLI (engine-test-fixture.mjs, fake provider):
 *  - (b) a technical plan edit is recorded as an audited amendment (`run-engine amend`) with its diff, its actor class and
 *    the objective it keeps, instead of an `approval_mismatch` owner stop; an UNRECORDED edit still stops, and an edit of
 *    the business objective (title/header, §1, §3a, §3b, §5, §7) is refused even when recorded;
 *  - (a) a technical path outside the Design Contract proceeds as a recorded deviation of one node; a path that raises a
 *    business-surface signal (a new route) or that another node owns is refused;
 *  - (f) the corrective work continues without a new START (no ExitPlanMode);
 *  - B-08 (probe P4): a RETRY records a trusted actor class, a factory RETRY of a new original review is accepted, a label
 *    outside the closed vocabulary authorizes nothing, and a factory-signed security waiver or addendum is refused.
 * Fails on 690fb03: there is no `amend` or `retry` command and no actor class.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, passReview, failReview, confirmReview, primaryReview, secondOpinion, sha, narrativeDigest } from './engine-test-fixture.mjs';
import { approvedChain, parseRunState } from './run-state.mjs';
import { objectiveDigest, lineDiff, additiveKept } from './engine-dag.mjs';
import { actorClass, authorizes, retryEvent, securityEvents, waiverState } from './engine-authority.mjs';
import { retryViaEngine } from './supervisor.mjs';
import { startCheck, boundDigestOf } from './brief.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment';
const SCOPE_CLI = fileURLToPath(new URL('./check-pr-scope.mjs', import.meta.url));
const SECTIONS = '## 1. What & why (read this first)\nThe customer sees the total.\n\n'
  + '## 2. Integration contract and execution DAG\n\n### Integration contract\n| operations | GET /total |\n\n### Execution DAG\nNode a writes src/a.txt.\n\n'
  + '## 3. Risks & unknowns\n| rounding | wrong total | test it |\n\n### 3a. Security risk assessment\nNo security-relevant surface: read-only total.\n\n'
  + '### 3b. Impact and check applicability\n| total | business | unit test | PROVE | pricing changes | planned |\n\n'
  + '## 4. How I\'ll prove it works\n- a unit test of the total\n\n'
  + '## 5. Not in this ticket\n- refunds\n\n## 6. Rejected alternative\nnone\n\n## 7. Cross-model planning debate\nConverged.\n\n'
  + '## 8. Proof and review routing\n| builder | sonnet |\n\n';
/** Two nodes (b after a), so a drive --until a leaves the build open: amend's window (it is frozen once every node is done). */
const BUILD = { nodes: [{ id: 'a', writes: ['src/a.txt'] }, { id: 'b', deps: ['a'], writes: ['src/b.txt'] }],
  behaviour: { a: { write: { 'src/a.txt': 'a1' } }, b: { write: { 'src/b.txt': 'b1' } } } };
const codes = (r) => (r.out?.judgments ?? []).map(j => j.code);
const edit = (fx, from, to) => writeFileSync(fx.planFile, readFileSync(fx.planFile, 'utf8').replace(from, to));
const amend = (fx, flags = {}, devs = []) => {
  const args = [fileURLToPath(new URL('./run-engine.mjs', import.meta.url)), 'amend', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1',
    ...Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]), ...devs.flatMap(d => ['--deviation', d])];
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', env: fx.env, timeout: 60000 });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { status: r.status, out, stdout: r.stdout, stderr: r.stderr };
};
const refusedWith = (r, code) => { assert.notEqual(r.status, 0, r.stdout); assert.match(r.stderr + r.stdout, new RegExp(code), r.stdout + r.stderr); };
const runState = (fx) => parseRunState(readFileSync(fx.planFile, 'utf8')).events;

test('(b)(f) a technical plan edit continues as a recorded, audited amendment; an unrecorded edit and an objective edit stop', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, narrativeExtra: SECTIONS, ...BUILD });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive', { until: 'a' }).status, 0);
  const S0 = fx.readState();
  assert.equal(S0.authority_model, 2, 'init records classed authority');
  assert.equal(S0.objective_digest, objectiveDigest(readFileSync(fx.planFile, 'utf8')));

  // an unrecorded technical edit is still an approval_mismatch (the 690fb03 behaviour, now with its remedy named)
  edit(fx, '- a unit test of the total', '- a unit test of the total\n- a property test of rounding');
  const unrecorded = fx.cli('drive', { until: 'a' });
  assert.deepEqual(codes(unrecorded), ['approval_mismatch'], unrecorded.stdout);
  assert.match(unrecorded.stdout, /run-engine amend/);

  // recorded: the factory amends the technical section; nothing returns to the owner and no new START is written
  refusedWith(amend(fx, { reason: 'add the rounding property test', by: 'bob' }), 'amend_refused'); // outside the vocabulary
  const a = amend(fx, { reason: 'add the rounding property test', by: 'factory:orchestrator' });
  assert.equal(a.status, 0, a.stdout + a.stderr);
  assert.equal(a.out.amendment.actor, 'factory');
  assert.equal(a.out.amendment.from, S0.plan_digest);
  assert.equal(a.out.amendment.objective_digest, S0.objective_digest);
  assert.match(a.out.amendment.diff, /^\+- a property test of rounding$/m, 'the amendment records its diff');
  assert.equal(runState(fx).filter(e => e.event === 'START').length, 1, 'no new START: no ExitPlanMode');
  const ev = runState(fx).find(e => e.event === 'PLAN_AMENDED');
  assert.ok(ev && ev.to === a.out.amendment.to && ev.authorized_by === 'factory:orchestrator', 'PLAN_AMENDED reaches RUN-STATE');
  assert.equal(approvedChain(runState(fx), 'run-1').digest, a.out.amendment.to, 'raw RUN-STATE readers resolve the same digest');
  // start-check approves the amended narrative only with the engine state's binding, never from the raw chain alone
  const sc = (boundDigest) => startCheck(readFileSync(fx.planFile, 'utf8'), { runId: 'run-1', boundDigest }).errors.map(e => e.code);
  assert.ok(sc(null).includes('start_amendment_unbound'), JSON.stringify(sc(null)));
  assert.ok(!sc(a.out.amendment.to).some(c => /start_amendment|start_digest_stale/.test(c)), JSON.stringify(sc(a.out.amendment.to)));
  // the CLI reads the binding from the engine state itself, as wave verifyWave does (boundDigestOf)
  const cliCheck = JSON.parse(spawnSync(process.execPath, [fileURLToPath(new URL('./brief.mjs', import.meta.url)), 'start-check', '--plan', fx.planFile, '--run-id', 'run-1'],
    { encoding: 'utf8', env: fx.env }).stdout);
  assert.ok(!cliCheck.errors.some(e => /start_amendment/.test(e.code)), JSON.stringify(cliCheck));
  assert.equal(boundDigestOf({ worktree: fx.repo, key: 'T-1', run_id: 'run-1' }), a.out.amendment.to);
  assert.equal(boundDigestOf({ worktree: fx.repo, key: 'T-1', run_id: 'run-2' }), null, 'another run\'s state binds nothing');
  const after = fx.cli('drive', { until: 'a' });
  assert.equal(after.status, 0, after.stdout);
  assert.deepEqual(codes(after), [], 'the run continues on the amended plan');

  // the scope check (a raw RUN-STATE reader) accepts the amended narrative
  const scope = spawnSync(process.execPath, [SCOPE_CLI, 'check', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--base', 'HEAD', '--plan', fx.planFile],
    { encoding: 'utf8', env: fx.env });
  assert.doesNotMatch(scope.stdout + scope.stderr, /approval_mismatch/, scope.stdout + scope.stderr);

  // a second unrecorded edit after the amendment stops again
  edit(fx, 'Node a writes src/a.txt.', 'Node a writes src/a.txt (twice).');
  assert.deepEqual(codes(fx.cli('drive', { until: 'a' })), ['approval_mismatch']);
  edit(fx, 'Node a writes src/a.txt (twice).', 'Node a writes src/a.txt.');

  // the business objective: every protected section refuses a recorded amendment too
  for (const [from, to] of [['The customer sees the total.', 'The customer sees the total and a discount.'], ['- refunds', '- nothing'],
    ['Approved narrative.', 'Approved narrative, widened.'],
    ['| operations | GET /total |', '| operations | GET /total, DELETE /admin/all |'], // the integration contract (a new operation)
    ['| builder | sonnet |', '| builder | haiku |'], // §8 routing
    ['- a unit test of the total', '- a smoke check'], // §4 is add-only: a proof line may not be weakened
    ['none\n', 'none\nsecurity-pairs catalog sha256:x pairs []\n'], // an owner-approved machine line, wherever it sits
    ['none\n', 'none\nwave: W-1 sha256:' + '0'.repeat(64) + '\n'], // the batch binding (publication, merge and review routes)
    ['none\n', 'none\n\n## 1. What & why (again)\nmore\n'], // a protected heading twice: the whole narrative is the objective
    ['## 6. Rejected alternative', '```\n## 6. Rejected alternative'], // a fence that swallows headings changes the sections
  ]) {
    edit(fx, from, to);
    refusedWith(amend(fx, { reason: 'try to widen', by: 'factory' }), 'amend_objective_changed');
    refusedWith(amend(fx, { reason: 'owner widening', by: 'owner' }), 'amend_objective_changed'); // re-approval, not an amendment
    assert.deepEqual(codes(fx.cli('drive', { until: 'a' })), ['approval_mismatch'], from);
    edit(fx, to, from);
  }
  assert.deepEqual(codes(fx.cli('drive', { until: 'a' })), [], 'restored: the amended plan is bound again');
  refusedWith(amend(fx, { reason: 'nothing changed', by: 'factory' }), 'amend_nothing');
  // once the build is complete the plan is frozen: reviewers are dispatched on it (they are not engine attempts)
  assert.equal(fx.cli('drive').out.outcome, 'done');
  edit(fx, '- a unit test of the total', '- a unit test of the total\n- one more');
  refusedWith(amend(fx, { reason: 'too late', by: 'factory' }), 'amend_frozen');
});

test('(a) a technical path outside the Design Contract proceeds as a recorded deviation; a route or another node\'s path stops', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, narrativeExtra: SECTIONS, config: { width: 1 }, // serial: a node's ownership check sees only its own writes
    nodes: [{ id: 'a', writes: ['src/a.txt'] }, { id: 'b', deps: ['a'], reads: ['docs/in.txt'], writes: ['src/b.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1', 'src/a-helper.txt': 'helper' } }, b: { write: { 'src/b.txt': 'b1' } } } });
  // the approved engine-mode scope contract (the DAG writes), re-approved by a START over the narrative that carries it
  const body = JSON.stringify({ v: 1, mode: 'engine', dag: fx.dagDigest, planned: ['src/a.txt', 'src/b.txt'], supporting: [] });
  const withContract = readFileSync(fx.planFile, 'utf8').replace('Node a writes src/a.txt.',
    `Node a writes src/a.txt.\n\n\`\`\`scope-contract\n${body}\n\`\`\`\n\ncontract body: ${sha(body)}`);
  writeFileSync(fx.planFile, withContract.replace(/"approved_plan_digest":"[^"]+"/, `"approved_plan_digest":"${narrativeDigest(withContract)}"`));
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  const first = fx.cli('drive');
  assert.ok(codes(first).includes('ownership_violation'), first.stdout);

  refusedWith(amend(fx, { reason: 'route', by: 'factory' }, ['a=src/api/refund.ts']), 'amend_business_surface');
  refusedWith(amend(fx, { reason: 'steal', by: 'factory' }, ['a=src/b.txt']), 'amend_path_owned');
  refusedWith(amend(fx, { reason: 'plan', by: 'factory' }, ['a=.specs/plans/T-1.md']), 'amend_refused');
  refusedWith(amend(fx, { reason: 'glob', by: 'factory' }, ['a=src/*']), 'amend_refused');
  refusedWith(amend(fx, { reason: 'climb', by: 'factory' }, ['a=../x.txt']), 'amend_refused');
  refusedWith(amend(fx, { reason: 'plan root', by: 'factory' }, ['a=.specs']), 'amend_refused'); // it contains the plan
  refusedWith(amend(fx, { reason: 'directory', by: 'factory' }, ['a=docs']), 'amend_refused'); // a deviation is one file
  refusedWith(amend(fx, { reason: 'excluded', by: 'factory' }, ['a=session-log.md']), 'amend_refused');
  refusedWith(amend(fx, { reason: 'input', by: 'factory' }, ['a=docs/in.txt']), 'amend_path_owned'); // node b reads it
  refusedWith(amend(fx, { reason: 'twins', by: 'factory' }, ['a=src/x.txt', 'b=SRC/X.txt']), 'amend_refused'); // overlapping proposals (case-folded)
  refusedWith(amend(fx, { reason: 'empty segment', by: 'factory' }, ['a=src//x.txt']), 'amend_refused');
  refusedWith(amend(fx, { reason: 'ci gate', by: 'factory' }, ['a=.github/workflows/validate.yml']), 'amend_refused');
  const d = amend(fx, { reason: 'the helper the total needs', by: 'factory:orchestrator' }, ['a=src/a-helper.txt']);
  assert.equal(d.status, 0, d.stdout + d.stderr);
  assert.deepEqual(d.out.amendment.deviations, [{ node: 'a', path: 'src/a-helper.txt' }]);
  assert.equal(d.out.amendment.from, d.out.amendment.to, 'a deviation alone keeps the plan digest');
  assert.deepEqual(approvedChain(runState(fx), 'run-1').deviations, [{ node: 'a', path: 'src/a-helper.txt' }]);

  // the approved scope contract is objective: widening its supporting entries is the owner's
  edit(fx, '"supporting":[]', '"supporting":["src"]');
  refusedWith(amend(fx, { reason: 'widen supporting', by: 'factory' }), 'amend_objective_changed');
  edit(fx, '"supporting":["src"]', '"supporting":[]');

  // a technical amendment while the build is open (node a failed): the risk table
  edit(fx, '| rounding | wrong total | test it |', '| rounding | wrong total | test it twice |');
  assert.equal(amend(fx, { reason: 'risk note', by: 'factory' }).status, 0);
  assert.equal(fx.cli('mark', { node: 'a', transition: 'failed->pending', reason: 'rerun after the recorded deviation' }).status, 0);
  const rerun = fx.cli('drive');
  assert.equal(rerun.out.outcome, 'done', rerun.stdout);
  assert.deepEqual(codes(rerun), []);
  assert.deepEqual(fx.readState().nodes.a.deviations, ['src/a-helper.txt']);

  // the scope check takes deviations from the ENGINE's state, never from a raw RUN-STATE line dispatched code could append
  const tip = fx.readState().plan_digest;
  fx.appendRunState({ run_id: 'run-1', event: 'PLAN_AMENDED', from: tip, to: tip, deviations: [{ node: 'a', path: 'src/forged.txt' }] });
  writeFileSync(join(fx.repo, 'src', 'forged.txt'), 'x');
  const scope = spawnSync(process.execPath, [SCOPE_CLI, 'check', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--base', 'HEAD', '--plan', fx.planFile,
    '--dag', fx.dagFile], { encoding: 'utf8', env: fx.env });
  assert.equal(scope.status, 1, scope.stdout + scope.stderr);
  const rec = JSON.parse(scope.stdout.slice(scope.stdout.indexOf('{')));
  const cls = Object.fromEntries((rec.files ?? rec.record?.files ?? []).map(f => [f.path, f.class]));
  assert.equal(cls['src/forged.txt'], 'material', scope.stdout);
  assert.equal(cls['src/a-helper.txt'], 'planned', scope.stdout);

  // the original narrative restored after the technical amendment: the scope check refuses the obsolete narrative
  edit(fx, '| rounding | wrong total | test it twice |', '| rounding | wrong total | test it |');
  const stale = spawnSync(process.execPath, [SCOPE_CLI, 'check', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--base', 'HEAD', '--plan', fx.planFile,
    '--dag', fx.dagFile], { encoding: 'utf8', env: fx.env });
  assert.match(stale.stdout + stale.stderr, /approval_mismatch/, stale.stdout + stale.stderr);
});

test('(a) a node with a deviation never runs beside another node, so the shared work tree check attributes every write', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, narrativeExtra: SECTIONS, config: { width: 2 },
    nodes: [{ id: 'a', writes: ['src/a.txt'] }, { id: 'c', writes: ['src/c.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1', 'src/a-helper.txt': 'helper' } }, c: { write: { 'src/c.txt': 'c1' } } } });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.ok(codes(fx.cli('drive')).includes('ownership_violation'));
  assert.equal(amend(fx, { reason: 'helper', by: 'factory' }, ['a=src/a-helper.txt']).status, 0);
  for (const id of ['a', 'c']) if (fx.readState().nodes[id].state === 'failed') fx.cli('mark', { node: id, transition: 'failed->pending', reason: 'rerun' });
  const r = fx.cli('drive');
  assert.equal(r.out.outcome, 'done', r.stdout);
  assert.deepEqual(codes(r), []);
});

test('an amended plan binds the first review to the plan it was dispatched on; audit text never carries a plan-block keyword', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, narrativeExtra: SECTIONS, ...BUILD });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive', { until: 'a' }).status, 0);
  refusedWith(amend(fx, { reason: 'mentions the scope-contract block', by: 'factory' }), 'amend_refused');
  refusedWith(amend(fx, { reason: 'two\nlines', by: 'factory' }), 'amend_refused');
  edit(fx, '- a unit test of the total', '- a unit test of the total\n- a new proof obligation');
  const a = amend(fx, { reason: 'a new proof', by: 'factory' });
  assert.equal(a.status, 0, a.stderr);
  const ev = runState(fx).find(e => e.event === 'PLAN_AMENDED');
  assert.ok(ev.diff_sha256 && !('diff' in ev), 'RUN-STATE carries the diff digest; the state record keeps the diff');
  refusedWith(amend(fx, { reason: 'a docs helper', by: 'factory' }, ['a=docs/scope-contract.md']), 'amend_refused'); // a keyword in any field
  assert.equal(fx.cli('drive').out.outcome, 'done');
  const c = fx.candidate();
  assert.equal(fx.gate('review', passReview('rx-1', c)).out?.code, 'review_plan_stale', 'reviewers dispatched before the amendment are not credited');
  assert.equal(fx.gate('review', { ...passReview('rx-1', c), plan_digest: a.out.amendment.to }).status, 0);
  assert.equal(fx.readState().review_chain.at(-1).plan_revision, 1);
});

test('B-08 probe P4: a RETRY records its actor class; a factory RETRY of a new original review is accepted, an unclassed label is not', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').out.outcome, 'done');
  const c = fx.candidate();
  assert.equal(fx.gate('review', passReview('rx-1', c)).status, 0);
  const second = fx.gate('review', passReview('rx-2', c));
  assert.equal(second.out?.code, 'retry_unauthorized', second.stdout);

  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'bench-owner' });
  assert.equal(fx.gate('review', passReview('rx-2', c)).out?.code, 'retry_unauthorized', 'a label outside the vocabulary authorizes nothing');

  // the candidate moves after the accepted review (a file outside every node's fingerprints, so no node drift and no rebind):
  // the remedy is a new original review (probe P4 records it as `factory:bounded-retry`)
  writeFileSync(join(fx.repo, 'src', 'late.txt'), 'late');
  const c2 = fx.candidate();
  const r = fx.cli('retry', { 'review-execution': 'rx-2', reason: 'moved candidate: a new original review', by: 'factory:bounded-retry' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.out.retry.predecessor, 'rx-1');
  const accepted = fx.gate('review', passReview('rx-2', c2));
  assert.equal(accepted.status, 0, accepted.stdout);
  assert.deepEqual(fx.readState().review_chain.find(r => r.kind === 'retry'), { review_execution: 'rx-2', kind: 'retry', predecessor: 'rx-1',
    authorized_by: 'factory:bounded-retry' }, 'the chain records who authorized the retry');
  assert.notEqual(fx.cli('retry', { 'review-execution': 'rx-2', reason: 'again', by: 'factory' }).status, 0, 'an id that already ran is refused');

  // a moved candidate: engine-accepted names the Factory RETRY, then the review it authorizes (a dispatch, never an owner stop)
  writeFileSync(join(fx.repo, 'src', 'extra.txt'), 'moved');
  const nextStep = () => {
    const lastFile = join(fx.root, `drive-${Date.now()}.json`);
    writeFileSync(lastFile, fx.cli('drive').stdout);
    const nx = spawnSync(process.execPath, [fileURLToPath(new URL('./engine-accepted.mjs', import.meta.url)), 'next', '--repo', fx.repo, '--ticket', 'T-1',
      '--run-id', 'run-1', '--last', lastFile], { encoding: 'utf8', env: fx.env });
    return JSON.parse(nx.stdout);
  };
  const moved = nextStep();
  assert.deepEqual([moved.code, moved.stop_class, moved.facts.retry?.by], ['candidate_moved', 'off_happy_path', 'factory'], JSON.stringify(moved));
  assert.equal(fx.cli('retry', { 'review-execution': 'rx-3', reason: 'moved candidate', by: 'factory' }).status, 0);
  const owed = nextStep();
  assert.deepEqual([owed.action, owed.command?.cmd, owed.command?.input?.review_execution], ['dispatch', 'gate review', 'rx-3'], JSON.stringify(owed));
  assert.equal(fx.gate('review', passReview('rx-3', fx.candidate())).status, 0);
});

test('B-08: an older state keeps its rule (any non-empty label); a classed run reserves waivers and addenda for the owner', () => {
  const legacy = { run_id: 'run-1' }, classed = { run_id: 'run-1', authority_model: 2 };
  assert.equal(authorizes(legacy, 'bench-owner'), true);
  assert.equal(authorizes(legacy, ''), false);
  assert.equal(authorizes(classed, 'bench-owner'), false);
  assert.equal(authorizes(classed, 'factory:bounded-retry'), true);
  assert.equal(authorizes(classed, 'factory', { reserved: true }), false);
  assert.equal(authorizes(classed, 'owner:ahmed', { reserved: true }), true);
  for (const bad of ['owner ', 'Owner', 'owner:', 'factory::x', 'factoryx', null, 1]) assert.equal(actorClass(bad), null, String(bad));

  const line = (e) => JSON.stringify(e);
  const retryLine = (by) => line({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: by });
  for (const [S, by, ok] of [[legacy, 'bench-owner', true], [classed, 'bench-owner', false], [classed, 'factory:bounded-retry', true], [classed, 'owner', true]]) {
    const st = { ...S, authority: { through: 0, trusted: [retryLine(by)], untrusted: [] } };
    assert.equal(Boolean(retryEvent(st, 'rx-2', 'rx-1').retry), ok, `${by} (${S.authority_model ?? 'legacy'})`);
  }

  const covered = { ...classed, config: { controlCoverage: [{ boundary: 'b1', control: 'VAPT-API-01', node: 'a', specs: [] }] }, nodes: {} };
  const addendum = (by) => line({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'ad-1', authorized_by: by, reason: 'r',
    pairs: [{ boundary: 'b2', control: 'VAPT-API-02', node: 'a', specs: [] }] });
  const waiver = (by) => line({ run_id: 'run-1', event: 'SECURITY_WAIVER', policy_version: 2, candidate: 'c1', boundary: 'b1', control: 'VAPT-API-01', authorized_by: by, reason: 'r' });
  for (const [by, effective] of [['factory:security', false], ['owner', true]]) {
    const st = { ...covered, authority: { through: 0, trusted: [addendum(by), waiver(by)], untrusted: [] } };
    const sec = securityEvents(st);
    assert.equal(/reserved for the owner/.test(JSON.stringify(sec.conflicts)), !effective, `addendum by ${by}: ${JSON.stringify(sec.conflicts)}`);
    const w = waiverState(st, sec, 'c1');
    assert.deepEqual(w.waived, effective ? ['b1:VAPT-API-01'] : [], `waiver by ${by}`);
    assert.deepEqual(w.unauthorized, effective ? [] : ['b1:VAPT-API-01'], `a factory waiver is reported unauthorized (${by})`);
  }
});

test('approvedChain follows only a contiguous chain of PLAN_AMENDED from the last START; objectiveDigest and lineDiff', () => {
  const d = (c) => 'sha256:' + c.repeat(64);
  const ev = [{ event: 'START', run_id: 'r', approved_plan_digest: d('1') },
    { event: 'PLAN_AMENDED', run_id: 'r', from: d('9'), to: d('8') }, // not from the chain: ignored
    { event: 'PLAN_AMENDED', run_id: 'x', from: d('1'), to: d('7') }, // another run: ignored
    { event: 'PLAN_AMENDED', run_id: 'r', from: d('1'), to: d('2'), deviations: [{ node: 'a', path: 'src/h.txt' }] },
    { event: 'PLAN_AMENDED', run_id: 'r', from: d('2'), to: 'sha256:short' }]; // malformed: ignored
  assert.deepEqual(approvedChain(ev, 'r'), { start: ev[0], digest: d('2'), deviations: [{ node: 'a', path: 'src/h.txt' }] });
  assert.equal(approvedChain([...ev, { event: 'START', run_id: 'r', approved_plan_digest: d('5') }], 'r').digest, d('5'), 'a newer START resets the chain');
  assert.equal(approvedChain(ev, 'none'), null);

  const plan = (one, four) => `# P\n\n${SECTIONS.replace('The customer sees the total.', one).replace('- a unit test of the total', four)}<!-- RUN-STATE:BEGIN -->\n<!-- RUN-STATE:END -->\n`;
  assert.equal(objectiveDigest(plan('A', 'x')), objectiveDigest(plan('A', 'y')), '§4 is not objective (it is add-only)');
  const retitled = (t) => t.replace("## 4. How I'll prove it works", '## 4 Proof');
  assert.notEqual(objectiveDigest(retitled(plan('A', 'x'))), objectiveDigest(retitled(plan('A', 'y'))), 'a section the allowlist does not name is objective');
  const renumbered = (t) => t.replace('## 5. Not in this ticket', '## 6. Not in this ticket').replace('## 6. Rejected alternative', '## 5. Rejected alternative');
  assert.notEqual(objectiveDigest(renumbered(plan('A', 'x')).replace('- refunds', '- nothing')), objectiveDigest(renumbered(plan('A', 'x'))),
    'sections are matched by title, never by number: a renumbered Not-in-this-ticket stays objective');
  assert.equal(objectiveDigest(plan('A', 'x').replace('| rounding | wrong total | test it |', '| rounding | wrong total | test twice |')), objectiveDigest(plan('A', 'x')),
    'the risk table is technical');
  assert.notEqual(objectiveDigest(plan('A', 'x').replace('No security-relevant surface: read-only total.', 'No security-relevant surface.')), objectiveDigest(plan('A', 'x')),
    '### 3a nested in the technical Risks section is objective again');
  assert.equal(additiveKept(plan('A', 'x'), plan('A', 'x\n- more')), true, 'adding a proof line is allowed');
  assert.notEqual(objectiveDigest(plan('A', 'x')), objectiveDigest(plan('B', 'x')), '§1 is the objective');
  const bare = (s) => `# P\n\n${s}\n<!-- RUN-STATE:BEGIN -->\n<!-- RUN-STATE:END -->\n`;
  assert.notEqual(objectiveDigest(bare('x')), objectiveDigest(bare('y')), 'no §1/§5 headings: every edit is an objective edit (fail closed)');
  assert.deepEqual(lineDiff('a\nb\nc', 'a\nB\nc'), { diff: '@@ 2\n-b\n+B', truncated: false });
  assert.equal(lineDiff('a', 'x'.repeat(100), 10).truncated, true);
});

test('ASTF-133 supervisor: a classed run records its RETRY through run-engine retry (the engine writes it); a refusal Blocks the ticket alone', async () => {
  const calls = [], blocks = [];
  const J = { block: async (key, code, why) => { blocks.push([key, code, why]); return { key, code }; } };
  const t = { key: 'T-1', worktree: '/w', run_id: 'run-1' };
  const S = { run_id: 'run-1', authority_model: 2, review_chain: [{ review_execution: 'rx-1' }, { review_execution: 'rx-2' }] };
  const ok = await retryViaEngine(J, t, S, 'review stop candidate_moved', { run: (file, args) => { calls.push(args); return { status: 0, stdout: '{}' }; } });
  assert.deepEqual(ok, { retried: 'rx-3' });
  assert.deepEqual(calls[0].slice(1, 2).concat(calls[0].slice(-6)), ['retry', '--review-execution', 'rx-3', '--reason', 'review stop candidate_moved', '--by', 'factory:supervisor']);
  const no = await retryViaEngine(J, t, S, 'x', { run: () => ({ status: 1, stderr: 'retry_attempts_live' }) });
  assert.ok(no.blocked);
  assert.equal(blocks[0][1], 'retry_refused');
  assert.match(blocks[0][2], /retry_attempts_live/);
  calls.length = 0;
  const withUnits = { ...S, unit_reviews: { u: { chain: [{ review_execution: 'rx-3' }] } } };
  assert.deepEqual(await retryViaEngine(J, t, withUnits, 'x', { run: (file, args) => { calls.push(args); return { status: 0 }; } }), { retried: 'rx-4' },
    'an id a unit review used is skipped');
});

test('B-08: a factory RETRY only where a new original review is the remedy; a security or attack FAIL\'s RETRY is the owner\'s; the plan is frozen once a review ran', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, narrativeExtra: SECTIONS, behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } } });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').out.outcome, 'done');
  const c = fx.candidate();
  // a FAIL whose finding-bound repair is owed: no factory RETRY (the bounded loop continues)
  assert.equal(fx.gate('review', failReview('rx-1', c, 'src/a.txt', fx.prompt('fix'))).out?.code, 'review_accepted');
  refusedWith(fx.cli('retry', { 'review-execution': 'rx-2', reason: 'skip the repair', by: 'factory' }), 'retry_refused');
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'factory:hand' });
  assert.equal(fx.gate('review', passReview('rx-2', c)).out?.code, 'retry_unauthorized', 'the gate re-checks a factory RETRY');
  assert.equal(fx.cli('drive').out.outcome, 'done', 'the owed repair still runs');

  // a repair-less security FAIL on the repaired candidate: re-reviewing needs the owner even once the work changed
  const c2 = fx.candidate();
  const secFail = { review_execution: 'rx-3', kind: 'original', primary: primaryReview(c2, { outcome: 'FAIL', security_outcome: 'FAIL',
    findings: [{ id: 'S1', severity: 'major', path: 'src/a.txt' }] }), second_opinion: secondOpinion(c2),
    reconciliation: { dispositions: [{ finding_id: 'S1', source: 'primary', disposition: 'defer' }] } };
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-3', predecessor: 'rx-1', authorized_by: 'owner' });
  assert.equal(fx.gate('review', secFail).out?.code, 'review_accepted');
  writeFileSync(join(fx.repo, 'src', 'late.txt'), 'changed work');
  refusedWith(fx.cli('retry', { 'review-execution': 'rx-4', reason: 'security re-review', by: 'factory' }), 'retry_reserved');
  assert.equal(fx.cli('retry', { 'review-execution': 'rx-4', reason: 'owner re-review', by: 'owner' }).status, 0);
  const c3 = fx.candidate();
  assert.equal(fx.gate('review', passReview('rx-4', c3)).status, 0);

  // the plan is frozen once a review ran: a technical amendment now is refused (a review, ship-ready and publication bind it)
  refusedWith(fx.cli('retry', { 'review-execution': 'rx-4', reason: 'used id', by: 'factory' }), 'retry_refused');
  edit(fx, '- a unit test of the total', '- a unit test of the total\n- a rounding property test');
  refusedWith(amend(fx, { reason: 'add a proof', by: 'factory' }), 'amend_frozen');
});

test('probe P4: real post-freeze drift on an owned, fingerprinted file: the engine accepts a factory RETRY and its new original review (the automatic sequence is ASTF-135)', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').out.outcome, 'done');
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).status, 0);
  writeFileSync(join(fx.repo, 'src', 'a.txt'), 'hand edit after the freeze'); // node a's own output
  const drifted = fx.cli('drive');
  assert.ok(codes(drifted).includes('post_freeze_drift'), drifted.stdout);
  const r = fx.cli('retry', { 'review-execution': 'rx-2', reason: 'post-freeze drift: review the drifted work', by: 'factory:bounded-retry' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const accepted = fx.gate('review', passReview('rx-2', fx.candidate()));
  assert.equal(accepted.out?.code, 'review_accepted', accepted.stdout);
  assert.equal(fx.readState().review_chain.find(x => x.kind === 'retry').authorized_by, 'factory:bounded-retry');
});

test('wave binding: an amended ticket plan binds only when its engine state binds the amended digest (checkBinding bound)', async () => {
  const { checkBinding, manifestDigest } = await import('./wave.mjs');
  const { planDigest } = await import('./brief.mjs');
  const t = { key: 'T1', plan: '.specs/plans/T1.md', run_id: 'run-T1', worktree: '/work/T1', branch: 'feat/T1', deps: [], dep_mode: 'ship_ready', resources: [] };
  const m = { schema: 'ship-ticket-wave-v2', wave_id: 'W-A', endpoint: 'SHIP_READY', heavy_slots: 1, tickets: [t] };
  const d = manifestDigest(JSON.stringify(m, null, 2) + '\n');
  const B = '<!-- RUN-STATE:BEGIN -->', E = '<!-- RUN-STATE:END -->';
  const plan = (narr, events) => `${narr}${[B, ...events.map(e => JSON.stringify(e)), E, ''].join('\n')}`;
  const before = `# T1\n\nDo it.\nwave: W-A ${d}\n\n`, after = before.replace('Do it.', 'Do it, amended.');
  const from = planDigest(plan(before, [])), to = planDigest(plan(after, []));
  const start = { run_id: 'run-T1', event: 'START', approved_plan_digest: from, approved_at: '2026-11-01T10:00:00Z', approved_by: 'owner' };
  const amended = plan(after, [start, { run_id: 'run-T1', event: 'PLAN_AMENDED', from, to }]);
  assert.equal(checkBinding(m, d, { T1: amended }, { bound: () => to }).tickets.T1.ok, true);
  assert.match(checkBinding(m, d, { T1: amended }, { bound: () => null }).tickets.T1.reason, /start_amendment_unbound/, 'a raw line alone binds nothing');
});

test('round-4 regressions: an indented objective heading stays objective; a done node that gains a deviation re-runs; RETRY delivery is idempotent; an unreadable binding fails', { skip: WIN_SKIP }, async (t) => {
  const { BOUND_UNREADABLE } = await import('./brief.mjs');
  const { chmodSync } = await import('node:fs');
  const base = `# P\n\n${SECTIONS}<!-- RUN-STATE:BEGIN -->\n<!-- RUN-STATE:END -->\n`;
  const indented = base.replace('### 3b. Impact', ' ### 3b. Impact'); // valid Markdown: up to three spaces
  assert.notEqual(objectiveDigest(indented.replace('| pricing changes | planned |', '| never | planned |')), objectiveDigest(indented),
    'an indented ### 3b under Risks is objective, not technical');
  for (const heading of ['Not in this ticket (more)\n---', '<h2>Not in this ticket</h2>']) // what renders as a heading, inside a technical section
    assert.notEqual(objectiveDigest(base.replace('none\n', `none\n${heading}\n- refunds after all\n`)), objectiveDigest(base), heading);

  const fx = fixture(t, { commit: true, narrativeExtra: SECTIONS, ...BUILD });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive', { until: 'a' }).status, 0);
  assert.equal(fx.readState().nodes.a.state, 'done');
  assert.equal(amend(fx, { reason: 'helper', by: 'factory' }, ['a=src/a-helper.txt']).status, 0);
  assert.equal(fx.readState().nodes.a.state, 'stale', 'its evidence never covered the new file: it re-runs');
  assert.equal(fx.cli('drive').out.outcome, 'done');

  assert.ok(startCheck(readFileSync(fx.planFile, 'utf8'), { runId: 'run-1', boundDigest: BOUND_UNREADABLE }).errors.some(e => e.code === 'start_binding_unreadable'));

  // RETRY delivery fails (the plan file cannot be written): the second call re-delivers the same event, never a duplicate
  const c = fx.candidate();
  assert.equal(fx.gate('review', { ...passReview('rx-1', c), plan_digest: fx.readState().plan_digest }).status, 0); // an amended run names its plan
  writeFileSync(join(fx.repo, 'src', 'late.txt'), 'moved');
  const plansDir = join(fx.repo, '.specs', 'plans');
  chmodSync(plansDir, 0o555); // the append writes a temp file and renames it: a read-only directory fails it
  try {
    const first = fx.cli('retry', { 'review-execution': 'rx-2', reason: 'moved', by: 'factory' });
    assert.equal(first.out?.delivered, false, first.stdout + first.stderr);
    const again = fx.cli('retry', { 'review-execution': 'rx-2', reason: 'moved', by: 'factory' });
    assert.equal(again.out?.retry?.event_id, first.out.retry.event_id, 'the same pending event');
    assert.equal(fx.readState().outbox.filter(e => e.event === 'RETRY').length, 1);
  } finally { chmodSync(plansDir, 0o755); }
  const delivered = fx.cli('retry', { 'review-execution': 'rx-2', reason: 'moved', by: 'factory' });
  assert.equal(delivered.out?.delivered, true, delivered.stdout + delivered.stderr);
  assert.equal(runState(fx).filter(e => e.event === 'RETRY').length, 1, 'exactly one RETRY reaches RUN-STATE');
});
