/**
 * ASTF-215 review repair batch: gate-level guards on the per-finding repair loop (gate.mjs, pure). Each case is written against a
 * defect the review found:
 *   G1  a failed confirmation opens a further repair only for findings inside the original write set. A stray regression or a
 *       reopened rejection elsewhere opens none, so the write set never widens;
 *   G2  an original review that judges an RCA remedy negatively (rca_verdict) opens no ordinary repair. The RCA route owns the finding,
 *       so a remedy that restates the old approach cannot reach a PASS through a repair and its confirmation;
 *   G3  each repair's confirmation is its own occurrence record (`<rx>:confirmation-<n>`), so occurrences, since_rca and record_ids
 *       count every failed round. Legacy records keep `<rx>:confirmation`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { gateReview, findingRecurrence, rcaCandidates, recordIdOf } from './gate.mjs';
import { failReview } from './engine-test-fixture.mjs';

const C1 = 'sha256:c1', C2 = 'sha256:c2';
const state = (chain = [], frozen = C1) => ({ frozen_candidate: frozen, builders: [{ node: 'a', identity: 'sonnet:build' }], review_chain: chain });
/** The accepted original FAIL record of rx-1 (one fix finding F1 on src/a.txt) and a primary rejection R1 on src/other.txt. */
function originalRecord() {
  const input = failReview('rx-1', C1, 'src/a.txt', '/brief');
  input.primary.findings.push({ id: 'R1', severity: 'minor', path: 'src/other.txt' });
  input.reconciliation.dispositions.push({ finding_id: 'R1', source: 'primary', disposition: 'reject — factually wrong', evidence: 'the code already checks it' });
  const v = gateReview({ ...input, state: state() });
  assert.equal(v.ok, true, JSON.stringify(v));
  return v.record;
}
const repairRec = (n, from, to) => ({ review_execution: 'rx-1', kind: 'repair', old_candidate: from, new_candidate: to, write_set: ['src/a.txt'], round: n });
const policy = (chain) => ({ confirmationRepairs: true, rcaFirst: { records: chain, generations: [] } });
const confirmation = (cand, over = {}) => ({ review_execution: 'rx-1', kind: 'confirmation',
  primary: { reviewer_identity: 'opus:review', candidate_id: cand, checked_findings: ['F1'], outcome: 'FAIL', evidence: 'F1 still reproduces', ...over } });

test('G1: a failed fix inside the original write set opens the next repair over exactly that write set', () => {
  const chain = [originalRecord(), repairRec(1, C1, C2)];
  const v = gateReview({ ...confirmation(C2, { revalidated_rejections: [{ finding_id: 'R1', source: 'primary', holds: true, evidence: 'still wrong' }] }), state: state(chain, C2) }, policy(chain));
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.deepEqual([v.record.repair_opened, v.repair], [true, { review_execution: 'rx-1', write_set: ['src/a.txt'] }]);
});

test('G1: a stray regression (none of the fixes) or a reopened rejection outside the write set opens NO repair (no widening)', () => {
  const chain = [originalRecord(), repairRec(1, C1, C2)];
  const stray = gateReview({ ...confirmation(C2, { failed_findings: ['NEW'], revalidated_rejections: [{ finding_id: 'R1', source: 'primary', holds: true, evidence: 'still wrong' }] }), state: state(chain, C2) }, policy(chain));
  assert.equal(stray.ok, true, JSON.stringify(stray));
  assert.deepEqual(stray.record.finding_keys, ['unattributed']);
  assert.equal(stray.repair, undefined, 'a failure that names nothing repairable opens no repair');
  assert.equal(stray.record.repair_opened, undefined);
  const reopened = gateReview({ ...confirmation(C2, { failed_findings: [], revalidated_rejections: [{ finding_id: 'R1', source: 'primary', holds: false, evidence: 'R1 is real after all' }] }), state: state(chain, C2) }, policy(chain));
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  assert.deepEqual(reopened.record.reopened_rejections.map((o) => o.paths), [['src/other.txt']]);
  assert.equal(reopened.repair, undefined, 'src/other.txt is outside the original write set: the write set is never widened');
});

test('G2: an original that judges the RCA remedy negatively opens no ordinary repair; the RCA route owns the finding', () => {
  const input = failReview('rx-g1', C1, 'src/a.txt', '/brief');
  const denied = gateReview({ ...input, primary: { ...input.primary, rca_verdict: { remedy_carried_out: true, approach_changed: false, evidence: 'the remedy restates the formatter patch' } }, state: state() },
    { rcaVerdict: true, rcaFirst: { records: [], generations: [] } });
  assert.equal(denied.ok, true, JSON.stringify(denied));
  assert.equal(denied.repair, undefined, 'no ordinary repair of the approach the reviewer just rejected');
  assert.deepEqual(denied.record.rca_required, ['rx-g1:F1']);
  assert.match(denied.reasons.join(' '), /judged the RCA remedy/);
  // the RCA is due for that record (whatever its count) until an RCA answers it
  const S = { review_chain: [denied.record], events: [] };
  assert.deepEqual(rcaCandidates(S).due.map((k) => k.key), ['rx-g1:F1']);
  assert.deepEqual(rcaCandidates({ ...S, succession: { generations: [{ rca_answered: ['rx-g1:F1@rx-g1:original'] }] } }).due, [], 'answered: no longer due');
  // nothing to confirm: the bypass (repair, then a confirmation PASS) has no repair to start from
  const pass = gateReview({ review_execution: 'rx-g1', kind: 'confirmation', primary: { reviewer_identity: 'opus:review', candidate_id: C1, checked_findings: ['F1'], outcome: 'PASS', evidence: 'ok' }, state: state([denied.record]) }, { confirmationRepairs: true, rcaFirst: { records: [denied.record], generations: [] } });
  assert.equal(pass.code, 'chain_broken');
  // a positive verdict keeps the ordinary repair
  const kept = gateReview({ ...input, primary: { ...input.primary, rca_verdict: { remedy_carried_out: true, approach_changed: true, evidence: 'reseeded at the producer' } }, state: state() },
    { rcaVerdict: true, rcaFirst: { records: [], generations: [] } });
  assert.deepEqual([kept.ok, kept.repair?.write_set, kept.record.rca_required], [true, ['src/a.txt'], undefined]);
});

test('G3: each repair\'s confirmation is its own occurrence record; legacy ids are kept', () => {
  const o = originalRecord();
  const c1 = { review_execution: 'rx-1', kind: 'confirmation', outcome: 'FAIL' };
  const c2 = { ...c1, round: 2 };
  assert.deepEqual([recordIdOf(o), recordIdOf(c1), recordIdOf(c2)], ['rx-1:original', 'rx-1:confirmation', 'rx-1:confirmation-2']);
  const k = findingRecurrence([o, repairRec(1, C1, C2), c1, repairRec(2, C2, 'sha256:c3'), c2]).keys.find((x) => x.key === 'rx-1:F1');
  assert.deepEqual([k.occurrences, k.since_rca, k.run, k.record_ids], [3, 3, 3, ['rx-1:original', 'rx-1:confirmation', 'rx-1:confirmation-2']]);
  // the gate stamps the round on the confirmation of a later repair (and only there)
  const chain = [o, repairRec(1, C1, C2), { ...c1, candidate_id: C2, reviewer_identity: 'opus:review', checked_findings: ['F1'], repair_opened: true }, repairRec(2, C2, 'sha256:c3')];
  const v = gateReview({ ...confirmation('sha256:c3', { revalidated_rejections: [{ finding_id: 'R1', source: 'primary', holds: true, evidence: 'still wrong' }] }), state: state(chain, 'sha256:c3') }, policy(chain));
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.deepEqual([v.record.round, v.record.rca_required], [2, ['rx-1:F1']], 'the third occurrence: no further repair');
});

