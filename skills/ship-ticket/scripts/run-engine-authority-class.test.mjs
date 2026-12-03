/**
 * ASTF-133 (B10, Claude backlog B-08): every RETRY records a trusted actor class. `authorized_by` is a recorded declaration from
 * a closed vocabulary (`owner` | `factory`, optional `:<detail>`); a label outside it authorizes nothing. A factory line
 * authorizes a routine new original review (engine-authority retryClass: only where a new review is the remedy, never while a
 * repair is owed, never of the candidate that FAILed, never after a failed security or attack review); a security waiver, a
 * security addendum, a test-kind waiver, a unit RETRY and a UNIT_CLEAR are reserved for the owner. Scope expansion is refused
 * because no Factory path to it exists (no Factory event changes the plan, the DAG or a write set). Probe P4: a drift RETRY
 * recorded as `factory:bounded-retry` is accepted. Fails on 690fb03: there is no `retry` command and any non-empty label authorizes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, passReview, failReview, primaryReview, secondOpinion } from './engine-test-fixture.mjs';
import { parseRunState } from './run-state.mjs';
import { readFileSync } from 'node:fs';
import { actorClass, authorizes, retryEvent, securityEvents, waiverState } from './engine-authority.mjs';
import { retryViaEngine } from './supervisor.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment';
const refusedWith = (r, code) => { assert.notEqual(r.status, 0, r.stdout); assert.match(r.stderr + r.stdout, new RegExp(code), r.stdout + r.stderr); };
const codes = (r) => (r.out?.judgments ?? []).map(j => j.code);
const runState = (fx) => parseRunState(readFileSync(fx.planFile, 'utf8')).events;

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

test('B-08: a factory RETRY only where a new original review is the remedy; a security or attack FAIL\'s RETRY is the owner\'s', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } } });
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

test('RETRY recording is idempotent: an undelivered event is re-delivered, never duplicated; an observed unused one is reused', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').out.outcome, 'done');
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).status, 0);
  writeFileSync(join(fx.repo, 'src', 'late.txt'), 'moved');
  refusedWith(fx.cli('retry', { 'review-execution': 'rx-2', reason: 'has a ``` fence', by: 'factory' }), 'retry_refused');
  const plansDir = join(fx.repo, '.specs', 'plans');
  chmodSync(plansDir, 0o555); // the RUN-STATE append writes a temp file and renames it: a read-only directory fails it
  try {
    const first = fx.cli('retry', { 'review-execution': 'rx-2', reason: 'moved', by: 'factory' });
    assert.equal(first.out?.delivered, false, first.stdout + first.stderr);
    const again = fx.cli('retry', { 'review-execution': 'rx-2', reason: 'moved', by: 'factory' });
    assert.equal(again.out?.retry?.event_id, first.out.retry.event_id, 'the same pending event');
    assert.equal(fx.readState().outbox.filter(e => e.event === 'RETRY').length, 1);
  } finally { chmodSync(plansDir, 0o755); }
  const delivered = fx.cli('retry', { 'review-execution': 'rx-2', reason: 'moved', by: 'factory' });
  assert.equal(delivered.out?.delivered, true, delivered.stdout + delivered.stderr);
  const reused = fx.cli('retry', { 'review-execution': 'rx-9', reason: 'another id', by: 'factory' });
  assert.equal(reused.out?.retry?.review_execution, 'rx-2', 'an observed, unused RETRY of the predecessor is reused');
  assert.equal(runState(fx).filter(e => e.event === 'RETRY').length, 1, 'exactly one RETRY reaches RUN-STATE');
});
