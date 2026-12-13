// D3 (installed-product acceptance): a dispatched reviewer runs in the target work tree, where the skill's references/review.md
// cannot be read by a relative path. Its brief must carry the artifact's exact shape (the gate's ARTIFACT_BRIEF), the retry after
// a refusal must show what was carried in the reviewer's own flat shape (never the gate's { "primary": ... } envelope, which a
// reviewer copies), and a reply in that envelope is lifted to the flat artifact; nothing else is reshaped.
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { assembleDispositions, ARTIFACT_BRIEF, CONTRACT, gateReview } from './gate.mjs';
import { reexamineRows, reviewControls, reviewPrompt, liftEnvelope, carriedFor, refusedInput, preserve, mergeEvidence, originalRepairBrief } from './supervisor.mjs';

const T = { key: 'K-1', run_id: 'run-1' };
const C = 'c'.repeat(64);
const named = (text, field) => text.includes(`"${field}"`);

// built ONLY from the field names the original brief gives (the identity is stamped by the Factory from the launch)
const flatPrimary = () => ({ candidate_id: C, reviewed_paths: ['src/a.mjs'], reasoned_exclusions: [], coverage_partitions: [{ identity: 'all', owned: ['src/'], outcome: 'PASS' }],
  acceptance_criteria: [{ criterion: 'AC1', outcome: 'PASS', evidence: 'test a' }], rule_rows: [{ subject_id: 'UNIVERSAL', outcome: 'PASS', evidence: 'read' }],
  parity_outcome: 'NOT_TRIGGERED', attack_review_outcome: 'NOT_TRIGGERED', security_outcome: 'NOT_TRIGGERED', findings: [], overflow: false, outcome: 'PASS' });

test('D3 every leg\'s brief names the exact fields the gate reads, and an artifact built from it alone passes the real gate', () => {
  const prompt = (leg, kind) => reviewPrompt(T, leg, kind, 'rx-1', { candidate_id: C });
  const original = prompt('primary', 'original');
  const missing = CONTRACT.filter((f) => f !== 'reviewer_identity' && !named(original, f));
  assert.deepEqual(missing, [], 'the original primary prompt names every contract field');
  assert.match(original, /never wrapped in a "primary"/);
  assert.doesNotMatch(original, /Review per references\/review\.md/, 'never a path the reviewer cannot resolve from the target work tree');
  for (const k of Object.keys(flatPrimary())) assert.ok(named(ARTIFACT_BRIEF.original, k), k);
  for (const f of ['candidate_id', 'findings', 'overflow', 'outcome']) assert.ok(named(prompt('second', 'original'), f), `second opinion: ${f}`);
  for (const f of ['candidate_id', 'checked_findings', 'failed_findings', 'outcome', 'evidence']) assert.ok(named(prompt('primary', 'confirmation'), f), `confirmation: ${f}`);
  assert.ok(prompt('primary', 'confirmation').includes(ARTIFACT_BRIEF.confirmation) && !prompt('primary', 'confirmation').includes(ARTIFACT_BRIEF.original));
  assert.ok(prompt('second', 'confirmation').includes(ARTIFACT_BRIEF.confirmation), 'a second confirmation has the confirmation shape');

  const state = { frozen_candidate: C, review_chain: [], builders: [] };
  const so = { route: 'codex:m', reviewer_identity: 'codex:m', candidate_id: C, findings: [], overflow: false, outcome: 'PASS' };
  const v = gateReview({ kind: 'original', review_execution: 'rx-1', primary: { ...flatPrimary(), reviewer_identity: 'claude:m' }, second_opinion: so, reconciliation: { dispositions: [] }, state });
  assert.equal(v.ok, true, JSON.stringify(v));
  // the gate's envelope as a reply: refused, and the first reason says why (never unwrapped by the gate)
  const nested = gateReview({ kind: 'original', review_execution: 'rx-1', primary: { primary: flatPrimary(), reviewer_identity: 'claude:m' }, second_opinion: so, reconciliation: { dispositions: [] }, state });
  assert.equal(nested.code, 'incomplete_contract');
  assert.match(nested.reasons[0], /wrapped in a "primary"/);
});

test('D3 a reply in the gate\'s envelope is lifted to the flat artifact; any other shape goes to the gate unchanged', () => {
  const rows = { security_rows: [{ subject: 'omissions', outcome: 'PASS', evidence: 'x' }] };
  assert.deepEqual(liftEnvelope({ primary: flatPrimary(), ...rows }, 'primary'), { ...flatPrimary(), ...rows });
  assert.deepEqual(liftEnvelope({ second_opinion: { candidate_id: C, findings: [], overflow: false, outcome: 'PASS' } }, 'second_opinion'), { candidate_id: C, findings: [], overflow: false, outcome: 'PASS' });
  const flat = { ...flatPrimary(), ...rows };
  assert.equal(liftEnvelope(flat, 'primary'), flat, 'a flat artifact is the artifact');
  const half = { primary: flatPrimary(), outcome: 'FAIL' };
  assert.equal(liftEnvelope(half, 'primary'), half, 'artifact fields beside the envelope: not reshaped');
  const clash = { primary: { ...flatPrimary(), ...rows }, security_rows: [] };
  assert.equal(liftEnvelope(clash, 'primary'), clash, 'a field in both places is never merged');
  assert.equal(liftEnvelope({ primary: flatPrimary() }, 'second_opinion').primary !== undefined, true, 'only the leg\'s own key');
  for (const x of [null, [], 'text', { primary: 'x' }]) assert.equal(liftEnvelope(x, 'primary'), x);
});

test('D3 the retry after a refusal names every reason and shows what was carried in the reviewer\'s flat shape, never the gate envelope', () => {
  const reasons = CONTRACT.map((f) => `missing primary.${f}`);
  const carried = { primary: { reviewer_identity: 'claude:m', outcome: 'FAIL', findings: [{ id: 'F1', severity: 'major', path: 'a' }] }, second_opinion: { route: 'codex:m', reviewer_identity: 'codex:m', outcome: 'FAIL', findings: [{ id: 'S1' }] },
    security_rows: [{ subject: 'check:sast', outcome: 'FAIL', evidence: 'stub' }] };
  const p = reviewPrompt(T, 'primary', 'original', 'rx-1', { candidate_id: C, refused: { code: 'incomplete_contract', reasons, carried } });
  for (const r of reasons) assert.ok(p.includes(r), r);
  const shown = JSON.stringify(carriedFor('primary', carried));
  assert.ok(p.includes(shown));
  assert.deepEqual(JSON.parse(shown), { outcome: 'FAIL', findings: carried.primary.findings, security_rows: carried.security_rows });
  assert.doesNotMatch(p, /\{"primary":/, 'never the gate\'s envelope');
  assert.deepEqual(carriedFor('second', carried), { outcome: 'FAIL', findings: [{ id: 'S1' }] }, 'the second opinion sees its own carried artifact');
});

test('every review leg receives the ticket-specific authority and separates defects from preferences', () => {
  const t = { ...T, plan: '.specs/plans/approved-K-1.md' };
  for (const kind of ['original', 'confirmation']) {
    for (const leg of kind === 'original' ? ['primary', 'second', 'reconcile'] : ['primary', 'second']) {
      const prompt = reviewPrompt(t, leg, kind, 'rx-1', { candidate_id: C });
      assert.ok(prompt.includes(t.plan));
      assert.match(prompt, /approved objective and ticket acceptance criteria/);
      assert.match(prompt, /owner decisions and engineering constraints/);
      assert.match(prompt, /mandatory Factory safety and verification/);
      assert.match(prompt, /optional suggestions or scope expansion/);
      assert.match(prompt, leg === 'reconcile' ? /Reject unsupported demands with evidence/ : /Assess independently/);
    }
  }
});

test('D3 mixed envelopes cannot hide a blocker in a flat PASS or lose it on a fresh review', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-envelope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const op = { files: { input: join(dir, 'input.json') } };
  const review_execution = 'rx-1';
  for (const kind of ['original', 'confirmation']) {
    const check = { candidate_id: C, checked_findings: ['F1'], outcome: 'PASS', evidence: 'checked' };
    const state = { frozen_candidate: C, builders: [], review_chain: kind === 'original' ? [] : [
      { kind: 'original', review_execution, outcome: 'FAIL', fix_findings: ['F1'] },
      { kind: 'repair', review_execution, new_candidate: C }] };
    const clean = { kind, review_execution, state, reconciliation: { dispositions: [] },
      primary: { ...(kind === 'original' ? flatPrimary() : check), reviewer_identity: 'claude:m' },
      second_opinion: { ...(kind === 'original' ? { candidate_id: C, findings: [], overflow: false, outcome: 'PASS' } : check),
        route: 'codex:m', reviewer_identity: 'codex:m' } };
    const gate = (input) => gateReview(input, { confirmationSecondOpinion: 'required' });
    assert.equal(gate(clean).record.outcome, 'PASS');
    const bad = kind === 'original' ? { outcome: 'FAIL', findings: [{ id: 'B', severity: 'blocker', path: 'src/a.mjs' }] }
      : { outcome: 'FAIL', failed_findings: ['F1'] };
    for (const leg of ['primary', 'second_opinion']) {
      for (const outer of [{ candidate_id: C }, clean[leg]]) {
        const mixed = { ...clean, [leg]: liftEnvelope({ ...outer, [leg]: bad }, leg) };
        const refused = gate(mixed);
        assert.equal(refused.code, 'incomplete_contract');
        assert.match(refused.reasons[0], /wrapped/);
        writeFileSync(op.files.input, JSON.stringify(mixed));
        assert.equal(refusedInput(op), null, 'ambiguous negative stays on the refused op and blocks a clean retry');
        assert.equal(gate(preserve(clean, mixed)).ok, false, 'even a previously carried nested negative cannot pass');
      }
    }
    const harmless = { ...clean, primary: { ...clean.primary, primary: { outcome: 'PASS' } } };
    writeFileSync(op.files.input, JSON.stringify(harmless));
    assert.equal(gate(preserve(clean, refusedInput(op))).record.outcome, 'PASS', 'no negative evidence to lose');
  }
});

test('D3 neither confirmation can PASS with a failed fix, even after envelope lifting or carry', () => {
  const review_execution = 'rx-1';
  const state = { frozen_candidate: C, builders: [], review_chain: [
    { kind: 'original', review_execution, outcome: 'FAIL', fix_findings: ['F1'] },
    { kind: 'repair', review_execution, new_candidate: C }] };
  const check = { candidate_id: C, checked_findings: ['F1'], outcome: 'PASS', evidence: 'checked' };
  const clean = { kind: 'confirmation', review_execution, state, primary: { ...check, reviewer_identity: 'claude:m' },
    second_opinion: { ...check, reviewer_identity: 'codex:m', route: 'codex:m' } };
  const gate = input => gateReview(input, { confirmationSecondOpinion: 'required' });
  for (const leg of ['primary', 'second_opinion']) {
    const pass = clean[leg];
    for (const bad of [{ [leg]: pass, failed_findings: ['F1'] }, { ...pass, failed_findings: ['F1'] }, { ...pass, failed_findings: 'F1' }]) {
      const refused = { ...clean, [leg]: liftEnvelope(bad, leg) };
      assert.equal(gate(refused).code, 'incomplete_contract');
    }
    const prior = { [leg]: { ...pass, failed_findings: ['F1'] } };
    assert.equal(gate(preserve(clean, prior)).record.outcome, 'FAIL', 'a fresh PASS cannot erase the reported failure');
    const corrected = preserve({ ...clean, [leg]: { ...pass, outcome: 'FAIL' } }, prior);
    assert.equal(gate(corrected).record.outcome, 'FAIL');
    assert.equal(gate({ ...clean, [leg]: { ...pass, failed_findings: [] } }).record.outcome, 'PASS');
  }
});

test('fallback keeps the reporting model and adjudicates a carried claim even when that model changes roles', () => {
  const f = { id: 'F1', severity: 'major', path: 'src/a.mjs', fix: 'check the return value' };
  const old = { second_opinion: { reviewer_identity: 'codex:m', route: 'codex:m', outcome: 'FAIL', findings: [f] } };
  const fresh = { primary: { ...flatPrimary(), reviewer_identity: 'codex:m', findings: [f], outcome: 'FAIL' },
    second_opinion: { reviewer_identity: 'claude:m', route: 'claude:m', candidate_id: C, findings: [], overflow: false, outcome: 'PASS' } };
  assert.deepEqual(carriedFor('second', old, 'claude:m'), {}, 'a replacement assesses the work independently');
  assert.deepEqual(carriedFor('second', old, 'openai:m').findings, [f], 'the original model sees its own earlier claim');
  const artifacts = preserve(fresh, preserve({}, old));
  const asm = assembleDispositions(artifacts.primary, artifacts.second_opinion);
  assert.deepEqual(asm.dispositions, [], 'the same model does not get two votes');
  assert.equal(artifacts.second_opinion.outcome, 'PASS');
  assert.equal(asm.disputed.length, 2);
  const combined = preserve(preserve({}, old), artifacts);
  assert.deepEqual(combined.second_opinion.findings, [f], 'another refusal does not duplicate the same claim under a new id');
  assert.deepEqual(preserve(fresh, combined).second_opinion, artifacts.second_opinion);
  assert.equal(asm.disputed[1].finding.carried_from, 'codex:m');
  const prompt = reviewPrompt(T, 'reconcile', 'original', 'rx-1', { candidate_id: C }, artifacts, [], null, asm);
  assert.match(prompt, /"carried_from":"codex:m"/);
  const gate = dispositions => gateReview({ kind: 'original', review_execution: 'rx-1', state: { frozen_candidate: C, review_chain: [], builders: [] },
    ...artifacts, reconciliation: { dispositions } });
  assert.equal(gate([]).code, 'missing_reconciliation');
  const result = gate(asm.disputed.map(({ source, finding }) => ({ source, finding_id: finding.id, disposition: 'fix', approach: f.fix })));
  assert.equal(result.record.outcome, 'FAIL');
  assert.equal(result.record.second_opinion_outcome, 'PASS');
  assert.equal(result.record.findings[1].carried_from, 'codex:m');
  assert.equal(result.record.findings[1].identity, 'rx-1:F1', 'one underlying defect');
  const bothFail = preserve({ ...fresh, second_opinion: { ...fresh.second_opinion, outcome: 'FAIL', findings: [{ ...f, id: 'F2', fix: 'other defect' }] } }, old);
  assert.equal(assembleDispositions(bothFail.primary, bothFail.second_opinion).disputed.length, 3);
  assert.deepEqual(preserve(bothFail, old), bothFail);
});

test('fallback keeps both PASS votes while reconciliation decides carried fixes and the repair brief', () => {
  const f = { id: 'F1', severity: 'major', path: 'src/a.mjs', fix: 'check the return value' };
  const fresh = { primary: { ...flatPrimary(), reviewer_identity: 'codex:m' },
    second_opinion: { reviewer_identity: 'claude:m', route: 'claude:m', candidate_id: C, findings: [], overflow: false, outcome: 'PASS' } };
  for (const leg of ['primary', 'second_opinion']) {
    const old = { [leg]: { reviewer_identity: 'codex:old', findings: [f], outcome: 'FAIL' } };
    const artifacts = preserve(fresh, preserve({}, old));
    const asm = assembleDispositions(artifacts.primary, artifacts.second_opinion);
    assert.equal(asm.disputed.length, 1);
    assert.equal(artifacts[leg].outcome, 'PASS');
    const row = { source: asm.disputed[0].source, finding_id: f.id, disposition: 'fix', approach: f.fix };
    const input = { kind: 'original', review_execution: 'rx-1', state: { frozen_candidate: C, review_chain: [], builders: [] },
      ...artifacts, reconciliation: { dispositions: [row] } };
    const result = gateReview(input, { recordVerdicts: true });
    assert.equal(result.record.outcome, 'FAIL');
    assert.equal(result.record.primary_outcome, 'PASS');
    assert.equal(result.record.second_opinion_outcome, 'PASS');
    assert.equal(result.record.findings[0].carried_from, 'codex:old');
    assert.deepEqual(result.repair.write_set, [f.path]);
    const brief = originalRepairBrief(T, 'rx-1', input);
    assert.match(brief, /^NODE=repair-rx-1/);
    assert.match(brief, /F1: .*"carried_from":"codex:old"/);

    const rejected = { ...input, reconciliation: { dispositions: [{ ...row, disposition: 'reject — factually wrong', evidence: 'src/a.mjs:8 checks the return value' }] } };
    assert.equal(gateReview(rejected).record.outcome, 'PASS');
    assert.equal(originalRepairBrief(T, 'rx-1', rejected), null);
    for (const extra of [{ rule_rows: [{ ...input.primary.rule_rows[0], outcome: 'FAIL' }] }, { overflow: true }])
      assert.equal(gateReview({ ...input, primary: { ...input.primary, ...extra } }).code, 'outcome_inconsistent');
    const mixed = { ...input, primary: { ...input.primary, findings: [...input.primary.findings, { ...f, id: 'F2' }] },
      reconciliation: { dispositions: [row, { ...row, source: 'primary', finding_id: 'F2' }] } };
    assert.equal(gateReview(mixed).code, 'outcome_inconsistent');
  }
});

test('D3 malformed findings go to the gate before assembly and cannot hide adverse evidence', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-shape-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const op = { files: { input: join(dir, 'input.json') } };
  const clean = { kind: 'original', review_execution: 'rx-1', state: { frozen_candidate: C },
    primary: { ...flatPrimary(), reviewer_identity: 'claude:m' },
    second_opinion: { candidate_id: C, route: 'codex:m', reviewer_identity: 'codex:m', findings: [], overflow: false, outcome: 'PASS' } };
  for (const leg of ['primary', 'second_opinion']) {
    const finding = { id: 'F1', severity: 'major', path: 'src/a.mjs' };
    const bad = { ...clean, [leg]: { ...clean[leg], findings: finding } };
    const input = preserve(bad, { [leg]: { findings: [{ ...finding, id: 'F2' }] } });
    assert.equal(assembleDispositions(input.primary, input.second_opinion), null);
    assert.equal(gateReview(input).code, leg === 'primary' ? 'incomplete_contract' : 'second_opinion_unusable');
    writeFileSync(op.files.input, JSON.stringify(input));
    assert.equal(refusedInput(op), null, 'an uncarryable claim remains on the refused op');
    assert.deepEqual(input[leg].findings, finding);
  }
});

test('refused overflow binds the review without attributing it to a replacement', () => {
  const clean = { kind: 'original', review_execution: 'rx-1', state: { frozen_candidate: C },
    primary: { ...flatPrimary(), reviewer_identity: 'claude:m' },
    second_opinion: { candidate_id: C, route: 'codex:m', reviewer_identity: 'codex:m', findings: [], overflow: false, outcome: 'PASS' } };
  for (const leg of ['primary', 'second_opinion']) {
    for (const findings of [[], [{ id: 'F', severity: 'major', path: 'src/a.mjs' }]]) {
      const old = { [leg]: { ...clean[leg], reviewer_identity: 'codex:old', findings, outcome: 'FAIL', overflow: true } };
      const input = preserve(clean, preserve({}, old));
      assert.equal(input[leg].outcome, 'PASS');
      assert.equal(input[leg].overflow, false);
      const { disputed } = assembleDispositions(input.primary, input.second_opinion);
      const dispositions = disputed.map(({ source, finding }) => ({ source, finding_id: finding.id, disposition: 'fix', approach: 'validate' }));
      const result = gateReview({ ...input, reconciliation: { dispositions } }, { recordVerdicts: true });
      assert.equal(result.code, 'review_terminal');
      assert.equal(result.record.primary_outcome, 'PASS');
      assert.equal(result.record.second_opinion_outcome, 'PASS');
      assert.equal(result.record.outcome, 'FAIL');
      assert.equal(result.record.overflow, true);
      assert.equal(result.repair, undefined);
    }
  }
});

test('an invalid vote supplies neither a verdict nor missing contract fields to a replacement', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const op = { files: { input: join(dir, 'input.json') } };
  const clean = { kind: 'original', review_execution: 'rx-1', state: { frozen_candidate: C }, reconciliation: { dispositions: [] },
    primary: { ...flatPrimary(), reviewer_identity: 'claude:m' },
    second_opinion: { candidate_id: C, route: 'codex:m', reviewer_identity: 'codex:m', findings: [], overflow: false, outcome: 'PASS' } };
  const unusable = { ...clean, second_opinion: { ...clean.second_opinion, reviewer_identity: 'codex:old', findings: {}, outcome: 'FAIL' } };
  assert.equal(gateReview(unusable).code, 'second_opinion_unusable');
  writeFileSync(op.files.input, JSON.stringify(unusable));
  const retry = preserve(clean, preserve({}, refusedInput(op)));
  assert.deepEqual(retry.second_opinion, clean.second_opinion);
  assert.equal(gateReview(retry).record.outcome, 'PASS');
  for (const leg of ['primary', 'second_opinion']) {
    const old = { [leg]: { ...clean[leg], reviewer_identity: 'codex:old', findings: [{ id: 'F', path: 'src/a.mjs' }], outcome: 'FAIL' } };
    const absent = { ...clean };
    delete absent[leg];
    assert.equal(gateReview(preserve(absent, old)).code, leg === 'primary' ? 'incomplete_contract' : 'missing_second_opinion');
    for (const field of Object.keys(clean[leg])) {
      const bad = { ...clean, [leg]: { ...clean[leg] } };
      delete bad[leg][field];
      const input = preserve(bad, old);
      assert.deepEqual(input, bad, field);
      assert.equal(gateReview(input).code, leg === 'primary' ? 'incomplete_contract' : 'second_opinion_unusable', field);
    }
  }
});

test('confirmation fallback requires complete fresh votes and carries only the earlier failed fix into repair', () => {
  const review_execution = 'rx-1';
  const fixed = ['F1', 'F2'];
  const state = { frozen_candidate: C, builders: [], review_chain: [
    { kind: 'original', review_execution, outcome: 'FAIL', fix_findings: fixed, write_set: ['src'],
      findings: fixed.map(id => ({ id, source: 'primary', disposition: 'fix', paths: ['src/a.mjs'] })) },
    { kind: 'repair', review_execution, new_candidate: C }] };
  const check = { candidate_id: C, checked_findings: fixed, outcome: 'PASS', evidence: 'checked both' };
  const clean = { kind: 'confirmation', review_execution, state, primary: { ...check, reviewer_identity: 'claude:m' },
    second_opinion: { ...check, reviewer_identity: 'codex:m', route: 'codex:m' } };
  const gate = input => gateReview(input, { confirmationSecondOpinion: 'required', recordVerdicts: true, confirmationRepairs: true,
    rcaFirst: { records: state.review_chain, generations: [] } });
  for (const leg of ['primary', 'second_opinion']) {
    const prior = { ...clean[leg], reviewer_identity: 'codex:old', checked_findings: ['F1'], failed_findings: ['F1'], outcome: 'FAIL', evidence: 'F1 still fails' };
    delete prior.candidate_id;
    const old = { ...clean, [leg]: prior };
    const code = leg === 'primary' ? 'incomplete_contract' : 'second_opinion_unusable';
    assert.equal(gate(old).code, code);
    const carried = mergeEvidence({}, old);
    for (const outcome of [undefined, 'PASS']) {
      const refused = { ...clean, [leg]: { ...clean[leg], outcome, failed_findings: ['F2'] } };
      assert.equal(gate(refused).code, !outcome ? code : 'incomplete_contract');
      for (const acc of [{}, carried]) {
        const merged = preserve(clean, mergeEvidence(acc, refused));
        assert.equal(merged[leg].failed_findings, undefined);
        const { record } = gate(merged);
        assert.equal(record.outcome, 'FAIL');
        assert.equal(record.primary_outcome, 'PASS');
        assert.equal(record.second_opinion_outcome, 'PASS');
        // The gate omits finding_keys precisely when all fixes failed.
        assert.deepEqual(record.finding_keys, acc === carried ? undefined : ['rx-1:F2']);
      }
    }
    for (const field of Object.keys(clean[leg])) {
      const bad = { ...clean, [leg]: { ...clean[leg] } };
      delete bad[leg][field];
      assert.equal(gate(preserve(bad, carried)).code, code, field);
    }
    const input = preserve(clean, carried);
    const { carried_failures, ...vote } = input[leg];
    assert.deepEqual(vote, clean[leg]);
    assert.equal(carried_failures[0].reviewer_identity, 'codex:old');
    assert.equal(carried_failures[0].evidence, 'F1 still fails');
    const result = gate(input);
    assert.equal(result.record.primary_outcome, 'PASS');
    assert.equal(result.record.second_opinion_outcome, 'PASS');
    assert.equal(result.record.outcome, 'FAIL');
    assert.deepEqual(result.record.finding_keys, ['rx-1:F1']);
    assert.deepEqual(result.repair.write_set, ['src']);
  }

  state.review_chain[0].findings.push({ id: 'R', source: 'primary', disposition: 'reject — factually wrong', paths: ['src/a.mjs'] });
  const rejection = { finding_id: 'R', source: 'primary', holds: false, evidence: 'the repair exposes the bug' };
  const reopened = { ...clean, primary: { ...clean.primary, reviewer_identity: 'codex:old', outcome: 'FAIL',
    failed_findings: [], revalidated_rejections: [rejection] } };
  const carried = preserve({}, reopened);
  assert.equal(gate(preserve(clean, carried)).code, 'incomplete_contract', 'a prior row cannot replace mandatory revalidation');
  const fresh = { ...clean, primary: { ...clean.primary, revalidated_rejections: [{ ...rejection, holds: true, evidence: 'rechecked' }] } };
  const blank = { ...clean, primary: { ...clean.primary, revalidated_rejections: [{ ...rejection, evidence: ' ' }] } };
  assert.equal(gate(blank).code, 'incomplete_contract');
  for (const outcome of ['PASS', 'FAIL']) {
    const prior = { ...blank, primary: { ...blank.primary, outcome, failed_findings: [] } };
    const rechecked = gate(preserve(fresh, mergeEvidence({}, prior)));
    assert.equal(rechecked.record.outcome, 'PASS');
    assert.equal(rechecked.repair, undefined);
  }
  const result = gate(preserve(fresh, carried));
  assert.equal(result.record.primary_outcome, 'PASS');
  assert.equal(result.record.outcome, 'FAIL');
  assert.deepEqual(result.record.finding_keys, ['rx-1:R']);
  assert.equal(result.record.reopened_rejections[0].evidence, rejection.evidence);
});

test('successive refusals retain each reporter and adjudicate failed checks apart from current votes', () => {
  const clean = { kind: 'original', review_execution: 'rx-1', state: { frozen_candidate: C },
    primary: { ...flatPrimary(), reviewer_identity: 'claude:m' },
    second_opinion: { candidate_id: C, route: 'codex:m', reviewer_identity: 'codex:m', findings: [], overflow: false, outcome: 'PASS' } };
  const finding = id => ({ id, path: 'src/a.mjs', severity: 'major' });
  const first = { primary: { ...clean.primary, findings: [finding('A')] } };
  const second = { primary: { ...clean.primary, reviewer_identity: 'other:m', outcome: 'FAIL', findings: [finding('B')] } };
  const review = (b, policy = {}) => {
    const evidence = [first, b].reduce((acc, x) => mergeEvidence(acc, x), {});
    const input = preserve(clean, evidence);
    const { findings, carried_failures, ...vote } = input.primary;
    assert.deepEqual({ ...vote, findings: [] }, clean.primary);
    assert.equal(carried_failures.length, 2);
    assert.deepEqual(Object.fromEntries(findings.map(f => [f.id, f.carried_from])), { A: 'claude:m', B: 'other:m' });
    const { disputed } = assembleDispositions(input.primary, input.second_opinion);
    const dispositions = disputed.map(({ source, finding }) => ({ source, finding_id: finding.id, disposition: 'fix', approach: 'check' }));
    const result = gateReview({ ...input, reconciliation: { dispositions } }, { recordVerdicts: true, ...policy });
    assert.equal(result.record.primary_outcome, 'PASS');
    assert.equal(result.record.outcome, 'FAIL');
    return result;
  };
  assert.deepEqual(review(second).repair.write_set, ['src/a.mjs']);
  const overflow = { primary: { ...second.primary, overflow: true, acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'test' }] } };
  assert.equal(review(overflow).code, 'review_terminal');
  clean.primary.rca_verdict = { remedy_carried_out: true, approach_changed: true, evidence: 'rechecked' };
  const priorDenial = { primary: { ...second.primary, rca_verdict: { ...clean.primary.rca_verdict, approach_changed: false } } };
  const denied = review(priorDenial, { rcaVerdict: true });
  assert.equal(denied.repair, undefined);
  assert.ok(denied.rca_required.length);
  assert.deepEqual(denied.record.rca_verdict, clean.primary.rca_verdict);
});

test('ASTF-208 first primary brief supplies the gate control IDs, citations and only matching proof', async t => {
  const OB = await import('./security-obligations.test-helper.mjs');
  const SP = await import('./security-plan.mjs');
  const worktree = mkdtempSync(join(tmpdir(), 'review-controls-'));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const ticket = { ...T, worktree, plan: 'plan.md' };
  const sel = OB.sel3(OB.gated(), [OB.surf('A', 'request-handler', 'src/a.ts', ['persistent_write']), OB.surf('K', 'request-handler', 'src/k.ts')]);
  writeFileSync(join(worktree, ticket.plan), SP.renderSection3a(sel));
  const controlCoverage = sel.pairs.map(p => ({ boundary: p.boundary_id, control: p.control_id, specs: [{ file: 'test.mjs', name: p.pair_id }] }));
  const S = { config: { securityPolicy: 2, controlCoverage }, local_proof: { candidate_id: C, commands: [{ name: 'api', result: 'pass' }],
    spec_results: [{ file: 'test.mjs', name: 'K:VAPT-API-04', status: 'pass' }] } };
  const controls = await reviewControls(ticket, S, C);
  assert.deepEqual(controls.effective, sel.pairs.map(p => p.pair_id));
  assert.deepEqual(controls.dropped, [{ subject_id: 'A:VAPT-API-04', citations: ['src/a.ts:persistent_writeFree'] }]);
  const brief = (leg, kind) => reviewPrompt(ticket, leg, kind, 'rx-1', { candidate_id: C, controls, quality_rows: true });
  const text = brief('primary', 'original');
  assert.ok(text.includes(JSON.stringify(controls)) && text.includes('rule_rows') && text.includes('UNIVERSAL'));
  assert.deepEqual(controls.spec_results, S.local_proof.spec_results);
  assert.deepEqual(controls.commands, [['api', 'pass']]);
  assert.doesNotMatch(brief('primary', 'confirmation') + brief('second', 'original'), /persistent_writeFree/);
  controls.baseline_passes = [{ path: 'src/k.ts', subject_id: 'K:VAPT-API-04' }];
  for (const leg of ['primary', 'second']) assert.match(brief(leg, 'original'), /negative control/);
  // I1: a passing check of the plan's own node RED reaches the reviewer's negative-control challenge like a supplemental one
  const initial = { path: 'src/k.ts', subject_id: 'K:VAPT-API-04' };
  S.gates = { red: { api: { baseline_passes: [initial] } } };
  assert.deepEqual((await reviewControls(ticket, S, C)).baseline_passes, [initial]);
  const stale = await reviewControls(ticket, S, 'another');
  assert.equal(stale.spec_results, undefined);
  assert.equal(stale.commands, undefined);
});

test('ASTF-208 rejected omission and scope votes stay adverse without overwriting independent judgments', () => {
  const original = { kind: 'original', review_execution: 'rx-1', state: { frozen_candidate: C },
    primary: { ...flatPrimary(), reviewer_identity: 'codex:first' },
    second_opinion: { candidate_id: C, route: 'codex:second', reviewer_identity: 'codex:second', findings: [], overflow: false, outcome: 'PASS' } };
  const omission = { subject: 'omissions', outcome: 'FAIL', paths: [], evidence: 'incomplete' };
  const scope = { id: 'technical', outcome: 'FAIL', evidence: 'purpose unavailable' };
  const fresh = { ...original, primary: { ...original.primary, reviewer_identity: 'codex:replacement' },
    security_rows: [{ subject: 'omissions', outcome: 'PASS', evidence: 'reviewed all changed routes' }],
    deviation_rows: [{ id: scope.id, outcome: 'PASS', evidence: 'adds the approved database verification' }] };
  for (const rows of [{ security_rows: [omission] }, { deviation_rows: [scope] }]) {
    const claims = [];
    const old = reexamineRows({ ...original, ...rows }, claims);
    const next = preserve(fresh, mergeEvidence({}, old));
    assert.equal(claims[0].reviewer_identity, original.primary.reviewer_identity);
    assert.deepEqual(next.security_rows, fresh.security_rows);
    assert.deepEqual(next.deviation_rows, fresh.deviation_rows);
    assert.equal(gateReview({ ...next, reconciliation: { dispositions: [] } }).record.outcome, 'FAIL');
    assert.equal(preserve({ ...fresh, deviation_rows: [scope] }, old).deviation_rows[0].outcome, 'FAIL');
  }
  const scenarios = ['inputs-boundaries', 'repeat-concurrency', 'partial-failure', 'authority-integrity'].map(subject => ({ subject, outcome: 'FAIL', evidence: 'incomplete' }));
  const unsupported = { ...original, adversarial_rows: scenarios }, claims = [];
  assert.equal(reexamineRows(unsupported, []), unsupported, 'no runner requires no probe');
  const prior = reexamineRows(unsupported, claims, { name: 'spec' });
  assert.deepEqual(claims.map(r => r.subject), scenarios.map(r => r.subject));
  const reviewed = scenarios.map(r => ({ ...r, outcome: 'PASS', evidence: 'tested' }));
  const replacement = preserve({ ...fresh, adversarial_rows: reviewed }, mergeEvidence({}, prior));
  assert.deepEqual(replacement.adversarial_rows, reviewed);
  assert.equal(gateReview({ ...replacement, reconciliation: { dispositions: [] } }).record.outcome, 'FAIL');
  const backedRows = [{ ...scenarios[0], probe: { file: 'test.mjs', name: 'input', source: 'spec' } }, { ...scenarios[1], subject: 'test-effectiveness' }];
  assert.deepEqual(reexamineRows({ ...original, adversarial_rows: backedRows }, [], { name: 'spec' }).adversarial_rows, backedRows);
  const confirmation = { kind: 'confirmation', primary: { ...original.primary, checked_findings: ['F'] }, security_rows: [omission] };
  assert.equal(reexamineRows(confirmation, []), confirmation);
  assert.deepEqual(mergeEvidence({}, reexamineRows(confirmation, [])).security_rows, [omission]);
  const backed = { ...omission, paths: ['src/a.mjs'] };
  const kept = preserve(fresh, reexamineRows({ ...original, security_rows: [backed] }, []));
  assert.equal(kept.security_rows[0].outcome, 'FAIL');
  assert.deepEqual(kept.security_rows[0].paths, backed.paths);
  const prompt = reviewPrompt(T, 'primary', 'original', 'rx-1', { candidate_id: C, deviations: [{ id: scope.id, reason: 'verify tenant grants', paths: ['db.sql'] }] });
  assert.match(prompt, /verify tenant grants.*db.sql/);
});
