/** ASTF-164 (BRD 14.8, 14.9, 19.7): the five security outcomes come from recorded evidence of one candidate; an omission is never a PASS. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { securityOutcomes, outcomeLines } from './engine-security-outcomes.mjs';
import { gateReview } from './gate.mjs';
import { deviationGateRefusal } from './engine-deviation.mjs';
import { securityRequest } from './engine-security-decl.mjs';
import { passReview } from './engine-test-fixture.mjs';

const X = 'a'.repeat(64), OLD = 'b'.repeat(64);
const spec = { file: 's.test.mjs', name: 'p' };
const base = (status, extra = {}) => ({ security: {}, review_chain: [], proof_failures: [], config: {},
  local_proof: { candidate_id: X, commands: [], spec_results: [{ ...spec, status }] }, ...extra });
const one = (S, proven) => securityOutcomes(S, { candidate: X, pairs: [{ boundary: 'api', control: 'C1', proven }], specs: [{ boundary: 'api', control: 'C1', specs: [spec] }] })[0];
const failure = { id: 'proof-failure-1', candidate_id: OLD, failed: [{ name: 'control api:C1', class: 'verification' }] };

test('a control is Passed, Failed, Not Verified or Fixed and Verified from this candidate\'s proof alone', () => {
  assert.equal(one(base('pass'), true).outcome, 'PASSED');
  assert.equal(one(base('fail'), false).outcome, 'FAILED');
  assert.equal(one(base('skip'), false).outcome, 'NOT_VERIFIED');
  const fixed = one(base('pass', { proof_failures: [failure] }), true);
  assert.deepEqual([fixed.outcome, fixed.candidate_id, fixed.failed_on], ['FIXED_AND_VERIFIED', X, { candidate_id: OLD, failure: 'proof-failure-1' }]);
  // a fix without fresh evidence is not verified: another candidate's proof shows nothing here
  const stale = base('pass', { proof_failures: [failure] });
  stale.local_proof.candidate_id = OLD;
  assert.equal(one(stale, false).outcome, 'NOT_VERIFIED');
});

test('a dropped pair is Not Applicable with its cited fact, and Not Verified while disputed; examination defects follow the accepted review', () => {
  const dropped = [{ pair_id: 'api:C2', facts: ['has_ui'], evidence: { has_ui: 'src/a.ts:h' } }];
  const rows = (S) => securityOutcomes(S, { candidate: X, dropped });
  assert.deepEqual([rows(base('pass'))[0].outcome, rows(base('pass'))[0].justification], ['NOT_APPLICABLE', 'has_ui=false (src/a.ts:h)']);
  assert.equal(rows(base('pass', { security: { disputed_na: ['api:C2'] } }))[0].outcome, 'NOT_VERIFIED');
  const original = { kind: 'original', outcome: 'FAIL', candidate_id: OLD, adversarial_rows: [{ subject: 'abuse', outcome: 'FAIL', evidence: 'found' }] };
  assert.equal(rows(base('pass', { review_chain: [original] }))[1].outcome, 'FAILED');
  const fixed = rows(base('pass', { review_chain: [original, { kind: 'confirmation', outcome: 'PASS', candidate_id: X, review_execution: 'rx-1' }] }))[1];
  assert.equal(fixed.outcome, 'FIXED_AND_VERIFIED');
  assert.deepEqual(outcomeLines([fixed]), ['Fixed and Verified: examination abuse.']);
});

test('a PASS that omitted something is refused, on the review and on any of its rows', () => {
  const state = { frozen_candidate: X, builders: [], review_chain: [] };
  const run = (primary) => gateReview({ ...passReview('rx-1', X), primary: { ...passReview('rx-1', X).primary, ...primary }, state });
  assert.equal(run({}).ok, true);
  assert.equal(run({ omitted: [] }).ok, true);
  for (const bad of [{ omitted: ['authz'] }, { omitted: 'authz' }, { rule_rows: [{ subject_id: 'r', outcome: 'PASS', evidence: 'e', omitted: ['x'] }] }]) {
    const r = run(bad);
    assert.deepEqual([r.ok, r.code], [false, 'incomplete_contract'], JSON.stringify(bad));
    assert.match(r.reasons[0], /omitted/);
  }
});

test('a corrected check spec links its status-suffixed failure; a diagnosed re-run of the same code fixed nothing', () => {
  const config = { securityPolicy: 2, securityChecks: { sca: { notApplicable: 'n' }, secrets: { command: 'unit' }, sast: { notApplicable: 'n' } } };
  const S = (failure) => ({ ...base('pass', { authority_model: 2, security_checks: 1, config, proof_failures: [failure] }),
    local_proof: { candidate_id: X, commands: [{ name: 'unit', result: 'pass' }] } });
  const of = (f) => securityOutcomes(S(f), { candidate: X }).find(r => r.subject === 'check secrets').outcome;
  const f = (extra) => ({ id: 'p1', candidate_id: OLD, failed: [{ name: 'check secrets (failed)', class: 'verification' }], ...extra });
  assert.equal(of(f({})), 'FIXED_AND_VERIFIED');
  assert.equal(of(f({ rerun: { seq: 2 } })), 'PASSED');
  assert.equal(of(f({ candidate_id: X })), 'PASSED');
});

test('a deviation row that omitted something cannot PASS', () => {
  const S = { deviations: [{ id: 'd1' }] };
  const row = (extra) => deviationGateRefusal(S, 'review', { kind: 'original' }, [{ id: 'd1', outcome: 'PASS', evidence: 'e', ...extra }]);
  assert.equal(row({}), null);
  assert.equal(row({ omitted: ['the proof'] })?.code, 'deviation_review_missing');
});

test('the correction is asked once per failure: no progress Blocks it, a regression after a passing proof is asked again', () => {
  const rec = (seq, extra = {}) => ({ id: `p${seq}`, seq, candidate_id: X, merge_base: 'm', failed: [{ name: 'control api:C1', class: 'verification' }], ...extra });
  const S = (proof_failures, deviations = []) => ({ authority_model: 2, config: { securityPolicy: 2, controlCoverage: [] }, nodes: { a: { writes: ['src'] } }, security: {},
    local_proof: { candidate_id: X }, proof_failures, deviations, repairs: [] });
  const first = securityRequest(S([rec(1)]));
  assert.match(first.id, /^sec-proof-a-/);
  const done = [{ id: first.id, seq: 2 }];
  assert.equal(securityRequest(S([rec(1)], done)), null, 'its work is done: the next proof speaks');
  assert.ok(securityRequest(S([rec(1, { superseded_by: 'p3' }), rec(3)], done)).blocked, 'the same failure again: no progress');
  const regressed = securityRequest(S([rec(1, { resolved_seq: 3 }), rec(5)], done));
  assert.notEqual(regressed.id, first.id);
  assert.equal(securityRequest(S([rec(1)], [{ id: 'sec-check-a-x', seq: 4 }])), null, 'another correction came after the failure');
});
