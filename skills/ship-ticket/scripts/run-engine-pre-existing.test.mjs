// ASTF-180 (BRD 13.12, 14.5, 14.6): a pre-existing defect on the touched feature's call path is diagnosed, corrected through a recorded
// technical deviation (ASTF-133) and verified, to SHIP_READY; an unrelated pre-existing problem is reported separately (it reaches the PR body) and never
// billed to the candidate, while an unrelated blocker or major finding stays exactly as strict as before (no gate is relaxed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture, passReview, primaryReview, secondOpinion } from './engine-test-fixture.mjs';
import { publishBody } from './publish-ops.mjs';

const SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown (known limit N7)';
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const J = JSON.stringify;

// the existing access check the new feature calls: it never compares the owner (a pre-existing IDOR-shaped defect)
const SCOPE_DEFECT = 'export function canRead(user, doc) { return Boolean(user); }\n';
const SCOPE_FIXED = 'export function canRead(user, doc) { return Boolean(user) && user.id === doc.owner; }\n';
const FEATURE = "import { canRead } from './scope.mjs';\nexport function exportDoc(user, doc) { if (!canRead(user, doc)) throw new Error('forbidden'); return doc.body; }\n";
const PROBE = "import('./src/feature.mjs').then(({ exportDoc }) => { try { exportDoc({ id: 'b' }, { owner: 'a', body: 'x' }); process.exit(1); } catch { process.exit(0); } })";
const crossUserRefused = (fx) => spawnSync(process.execPath, ['--input-type=module', '-e', PROBE], { cwd: fx.repo }).status === 0;

function seeded(t) {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'impl', writes: ['src/feature.mjs'] }],
    behaviour: { impl: { write: { 'src/feature.mjs': FEATURE } }, fix: { write: { 'src/scope.mjs': SCOPE_FIXED } } } });
  mkdirSync(join(fx.repo, 'src'), { recursive: true });
  writeFileSync(join(fx.repo, 'src', 'scope.mjs'), SCOPE_DEFECT);
  writeFileSync(join(fx.repo, 'src', 'legacy.mjs'), 'export const unused = 1;\n'); // an unrelated, pre-existing piece of debt
  writeFileSync(join(fx.repo, 'package.json'), J({ type: 'module' }));
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'base with the seeded defect').status, 0);
  return fx;
}

test('P1 a seeded pre-existing defect on an unplanned path of the touched feature is corrected through a deviation and reaches SHIP_READY', { skip: SKIP }, (t) => {
  const fx = seeded(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  assert.equal(crossUserRefused(fx), false, 'diagnosed: the built feature lets user b read user a\'s document through the existing check');
  const S = fx.readState();
  const file = join(fx.root, 'deviation.json');
  writeFileSync(file, J({ id: 'dev-scope', objective: S.plan_digest, authorized_by: 'factory', node: 'impl', paths: ['src/scope.mjs'], brief: fx.prompt('fix'),
    reason: 'the existing owner check the export calls never compares the owner: a related pre-existing defect the plan did not list (BRD 13.12, 14.6)' }));
  ok(fx.cli('deviate', { input: file }), 'deviate');
  ok(fx.cli('drive'), 'the corrective work runs');
  assert.equal(crossUserRefused(fx), true, 'verified: the cross-user read is refused now');
  const cand = fx.candidate();
  const devRow = { deviation_rows: [{ id: 'dev-scope', outcome: 'PASS', evidence: 'the export the objective adds is only safe with the owner compared' }] };
  // gates unchanged: once raised as a finding, an unrelated major is never put out of scope
  const asFinding = { ...passReview('rx-1', cand, { primary: primaryReview(cand, { findings: [{ id: 'U1', severity: 'major', path: 'src/legacy.mjs' }] }),
    reconciliation: { dispositions: [{ finding_id: 'U1', source: 'primary', disposition: 'reject — out of scope', evidence: 'pre-existing and unrelated; follow-up item FU-1' }] } }), ...devRow };
  assert.equal(fx.gate('review', asFinding).out?.code, 'invalid_disposition', 'an unrelated major finding is never shipped around');
  // the unrelated pre-existing debt is reported separately, not as a finding against the candidate (BRD 14.6)
  const separate = { path: 'src/legacy.mjs', reason: 'pre-existing, unrelated: an exported constant nothing reads Fixes #12', pre_existing: true };
  // the second opinion reports the same entry (merged once) and one only it saw (BRD 14.5: nothing it sees is lost)
  const secondOnly = { path: 'src/report.mjs', reason: 'pre-existing, unrelated: a date is formatted in local time', pre_existing: true };
  const so = secondOpinion(cand, { reasoned_exclusions: [separate, secondOnly] });
  ok(fx.gate('review', { ...passReview('rx-1', cand, { primary: primaryReview(cand, { reasoned_exclusions: [separate, { path: 'package.json', reason: 'unchanged manifest' }] }), second_opinion: so }), ...devRow }));
  ok(fx.gate('ship-ready', {}));
  const S2 = fx.readState(), rec = S2.review_chain.find((r) => r.kind === 'original');
  assert.deepEqual(rec.findings, [], 'not a finding against the candidate');
  assert.deepEqual(rec.reported_separately, [{ path: 'src/legacy.mjs', reason: separate.reason }, { path: 'src/report.mjs', reason: secondOnly.reason }],
    'only pre_existing entries are kept, both reviewers\' merged without a duplicate');
  const body = publishBody({ key: 'T-1', run_id: 'run-1', plan: '.specs/plans/T-1.md' }, { candidate: rec.candidate_id }, { branch: 'b', base: 'main', identity: 'o/r' }, S2, '');
  assert.match(body, /Pre-existing problems reported separately[^\n]*\n- `src\/legacy\.mjs`: pre-existing, unrelated: an exported constant nothing reads/, body);
  assert.match(body, /\n- `src\/report\.mjs`: pre-existing, unrelated: a date is formatted in local time/, 'the second-opinion-only entry reaches the PR body');
  assert.doesNotMatch(body, /Fixes #12/, 'redacted like the rest of the body: no closing reference');
  assert.doesNotMatch(body, /unchanged manifest/, 'an ordinary exclusion is not listed');
});

test('P2 both reviewer briefs of an original (primary and second opinion) put affected call paths and the touched boundary\'s existing controls in scope', async () => {
  const { reviewPrompt } = await import('./supervisor.mjs');
  const t = { key: 'T-1', run_id: 'run-1' };
  for (const leg of ['primary', 'second']) for (const kind of ['original']) {
    const text = reviewPrompt(t, leg, kind, 'rx-1', { candidate_id: 'c1' });
    assert.match(text, /call paths it reaches/, `${leg} ${kind}`);
    assert.match(text, /existing controls of every trust boundary it touches/, `${leg} ${kind}`);
    assert.match(text, /recorded technical deviation/, `${leg} ${kind}`);
    assert.match(text, /blocker or major finding is never shipped around/, `${leg} ${kind}`);
    assert.match(text, /NOT a finding against this candidate/, `${leg} ${kind}`);
    assert.match(text, /\{ "path", "reason" \(what the problem is\), "pre_existing": true \}/, `${leg}: both reviewers report it separately`);
  }
  assert.match(reviewPrompt(t, 'primary', 'original', 'rx-1', { candidate_id: 'c1' }), /"reasoned_exclusions" as \{ "path", "reason" \(what the problem is\), "pre_existing": true \}/);
  assert.doesNotMatch(reviewPrompt(t, 'reconcile', 'original', 'rx-1', { candidate_id: 'c1' }), /call paths it reaches/, 'the reconciler decides disputes only');
  assert.match(reviewPrompt(t, 'reconcile', 'original', 'rx-1', { candidate_id: 'c1' }), /PRE-EXISTING problem: "fix" when it affects the approved objective[^]*"reject — out of scope"[^]*follow-up tracker item opened for it[^]*never put out of scope/,
    'the reconciler puts an unrelated, non-blocking pre-existing finding out of scope with the follow-up item review.md requires');
  assert.doesNotMatch(reviewPrompt(t, 'primary', 'confirmation', 'rx-1', { candidate_id: 'c1' }), /call paths it reaches/, 'a confirmation stays targeted');
});

test('P3 the review wording no longer limits pre-existing problems to an explicit audit, and VAPT GATE covers the touched boundary\'s existing controls', () => {
  const read = (p) => readFileSync(join(import.meta.dirname, '..', '..', p), 'utf8');
  for (const p of ['code-quality/SKILL.md', 'code-quality/references/review-standard.md']) {
    assert.doesNotMatch(read(p), /flagged only in an explicit audit/, p);
    assert.match(read(p), /affected call paths/, p);
  }
  const vapt = read('vapt/SKILL.md');
  assert.match(vapt, /existing controls/);
  assert.match(vapt, /reported\s+separately/);
  assert.match(vapt, /an \*\*unchanged\*\* boundary is in scope too\s+when the change alters its behavior: a route, handler or consumer that calls a\s+shared helper/);
  const review = read('ship-ticket/references/review.md');
  assert.match(review, /pre_existing: true/);
  assert.doesNotMatch([read('code-quality/SKILL.md'), read('code-quality/references/review-standard.md'), read('test-quality/SKILL.md'), review].join('\n'), /recorded separately/, 'no claim that nothing backs');
});
