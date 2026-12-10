/**
 * ASTF-215 (G16): `gate rca` no longer compares words. The wording floors are gone: the cause, remedy and verification no longer
 * have to be three different strings, and a remedy that rewords a recorded approach is no longer refused. Whether the approach
 * really changed (BRD 12.10) is decided by the independent reviewer of the generation that follows. That review records
 * rca_verdict, and one that finds the approach unchanged cannot PASS (run-engine-succession.test.mjs, rca_verdict_negative).
 * The checks on recorded facts stay: each finding is cited by its key, a repair approach is recorded for it, and the paths stay
 * inside the approved writes (rca_out_of_scope, E1).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rcaGate } from './engine-rca.mjs';

const APPROACH = 'patch the formatter';
const finding = (rx, extra = {}) => ({ id: 'F1', source: 'primary', severity: 'major', paths: ['src/a.mjs'], disposition: 'fix', approach: APPROACH, ...extra });
const original = (rx, extra) => ({ review_execution: rx, kind: 'original', outcome: 'FAIL', fix_findings: ['F1'], findings: [finding(rx, extra)], write_set: ['src/a.mjs'] });
/** rx-1:F1 failed three times with the same approach: an RCA is due. */
const chain = () => [original('rx-1'), original('rx-2', { identity: 'rx-1:F1', same_approach: true }), original('rx-3', { identity: 'rx-1:F1', same_approach: true })];

function withRun(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rca-verdict-'));
  try { return fn(() => ({ S: { review_chain: chain(), repairs: [], nodes: { n: { writes: ['src/a.mjs'] } }, events: [], seq: 0 }, P: { runDir: dir } })); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
const RCA = (over = {}) => ({ cause: 'the stale value comes from the cached fixture', evidence: ['rx-1:F1 failed review three times'],
  remedy: 'invalidate the fixture cache where the value is produced', verification: 'the spec fails before and passes after', paths: ['src/a.mjs'], ...over });

test('ASTF-215 (G16): a remedy that rewords the recorded approach is recorded; the generation reviewer judges whether the approach changed', () => withRun((mk) => {
  for (const remedy of ['Patch the formatter!', 'The formatter: patch it']) {
    const E = mk();
    const r = rcaGate(E, RCA({ remedy }), 'c1');
    assert.equal(r.code, 'rca_recorded', JSON.stringify(r));
    const repair = E.S.repairs.find((x) => x.id === r.record.id);
    assert.equal(repair.rca.remedy, remedy, 'recorded as written: no wording floor refuses it');
    // the remedy's brief still names the earlier approach so the builder does not repeat it
    assert.match(readFileSync(repair.promptFile, 'utf8'), /Earlier approaches \(do not repeat\)\n- patch the formatter/);
  }
}));

test('ASTF-215 (G16): a cause, remedy and verification worded alike are no longer refused for their wording', () => withRun((mk) => {
  const same = 'invalidate the fixture cache where the value is produced';
  const r = rcaGate(mk(), RCA({ cause: same, remedy: same, verification: same }), 'c1');
  assert.equal(r.code, 'rca_recorded', JSON.stringify(r));
}));

test('ASTF-215 (G16): the checks on recorded facts stay: the citation of each finding, its recorded approach and the approved scope', () => withRun((mk) => {
  assert.equal(rcaGate(mk(), RCA({ evidence: ['it was bad'] }), 'c1').code, 'rca_not_substantive', 'each finding is cited by its key');
  assert.equal(rcaGate(mk(), RCA({ paths: ['docs/elsewhere.md'] }), 'c1').code, 'rca_out_of_scope', 'the remedy stays inside the approved writes (E1)');
  const E = mk();
  E.S.review_chain = E.S.review_chain.map((r) => ({ ...r, findings: r.findings.map(({ approach: _a, ...f }) => f) }));
  const bare = rcaGate(E, RCA(), 'c1');
  assert.equal(bare.code, 'rca_not_substantive', 'a finding with no recorded approach has nothing the remedy could differ from');
  assert.match(bare.reasons.join(' '), /no repair approach is recorded/);
}));
