// ASTF-167 (BRD 13.1, 13.3, 13.5, 13.7, 13.8, 13.11; INV-28): an original review of a new run owes the UNIVERSAL and AI-FM rows, and
// TEST and DOC rows that are not NOT_APPLICABLE when a changed path is a test or documentation file. Numeric ceilings in the
// code-quality references are signals to investigate, not FAIL triggers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, passReview, primaryReview } from './engine-test-fixture.mjs';
import { pathClasses, qualityRowsRefusal, QUALITY_SUBJECTS, TEST_SEGMENTS } from './engine-quality.mjs';
import { SUPPORTING_SEGMENTS } from './check-pr-scope.mjs';

const SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown (known limit N7)';
const HERE = dirname(fileURLToPath(import.meta.url));
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const row = (subject_id, outcome = 'PASS') => ({ subject_id, outcome, evidence: `${subject_id} walked against the diff` });
const rows = (over = {}) => QUALITY_SUBJECTS.map((s) => row(s, over[s] ?? 'PASS'));
const review = (fx, ruleRows) => passReview('rx-1', fx.candidate(), { primary: primaryReview(fx.candidate(), { rule_rows: ruleRows }) });

function built(t, write) {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'impl', writes: ['src', 'test', 'README.md'] }], behaviour: { impl: { write } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  fx.noQualityRows = true; // the review below states its own rows
  return fx;
}

test('Q1 a new run records the flag; a review without the UNIVERSAL and AI-FM rows is refused and records nothing', { skip: SKIP }, (t) => {
  const fx = built(t, { 'src/a.txt': 'a1' });
  assert.equal(fx.readState().quality_rows, 1);
  const r = fx.gate('review', review(fx, [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }]));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(r.out.code, 'incomplete_contract');
  for (const s of QUALITY_SUBJECTS) assert.ok(r.out.reasons.some((x) => x.includes(`"${s}"`)), `names ${s}: ${JSON.stringify(r.out.reasons)}`);
  assert.equal(fx.readState().review_chain.length, 0, 'a refusal records no review');
  const na = fx.gate('review', review(fx, rows({ UNIVERSAL: 'NOT_APPLICABLE' })));
  assert.equal(na.out.code, 'incomplete_contract', 'UNIVERSAL is always in force');
  // the fixture's untracked docs/in.txt is a candidate path under a docs segment: DOC stays owed; no test path changed, so TEST may be not applicable
  assert.match(fx.gate('review', review(fx, rows({ DOC: 'NOT_APPLICABLE' }))).out.reasons[0], /DOC row cannot be NOT_APPLICABLE: changed documentation path\(s\) docs\/in\.txt/);
  ok(fx.gate('review', review(fx, rows({ TEST: 'NOT_APPLICABLE' }))), 'no test path changed: TEST may be not applicable');
});

test('Q2 a changed test file refuses a NOT_APPLICABLE TEST row; a changed document refuses a NOT_APPLICABLE DOC row', { skip: SKIP }, (t) => {
  const fx = built(t, { 'src/a.txt': 'a1', 'test/a.test.mjs': "import test from 'node:test';\ntest('x', () => {});\n", 'README.md': '# a\n' });
  for (const s of ['TEST', 'DOC']) {
    const r = fx.gate('review', review(fx, rows({ [s]: 'NOT_APPLICABLE' })));
    assert.equal(r.out?.code, 'incomplete_contract', r.stdout + r.stderr);
    assert.ok(r.out.reasons.some((x) => x.includes(`the ${s} row cannot be NOT_APPLICABLE`)), JSON.stringify(r.out.reasons));
  }
  ok(fx.gate('review', review(fx, rows())), 'PASS rows with evidence are accepted');
});

test('Q3 a run recorded without the flag keeps its old contract', { skip: SKIP }, (t) => {
  const fx = built(t, { 'src/a.txt': 'a1' });
  fx.editState((S) => { delete S.quality_rows; });
  ok(fx.gate('review', review(fx, [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }])));
});

test('Q4 the path classes are a floor from the existing classifiers; the declared test globs only add', () => {
  const c = pathClasses(['src/a.ts', 'src/a.spec.ts', 'pkg/__tests__/b.js', 'e2e/flow.js', 'checks/c_check.py', 'docs/guide.png', 'README.md', 'requirements.txt']);
  assert.deepEqual(c.TEST, ['src/a.spec.ts', 'pkg/__tests__/b.js', 'e2e/flow.js']);
  assert.deepEqual(c.DOC, ['docs/guide.png', 'README.md']);
  assert.deepEqual(pathClasses(['checks/c_check.py'], ['**/*_check.py']).TEST, ['checks/c_check.py']);
  assert.deepEqual([...TEST_SEGMENTS], SUPPORTING_SEGMENTS.filter((s) => s !== 'docs'), 'the local copy equals the PR scope check\'s segments');
  const S = { quality_rows: 1 };
  const input = (r) => ({ kind: 'original', primary: { rule_rows: r } });
  assert.equal(qualityRowsRefusal(S, input(rows({ TEST: 'NOT_APPLICABLE' })), null)?.code, 'incomplete_contract', 'unreadable paths fail closed');
  assert.equal(qualityRowsRefusal(S, input([...rows(), row('TEST')]), [])?.code, 'incomplete_contract', 'a repeated row is refused');
  assert.equal(qualityRowsRefusal(S, { ...input([]), kind: 'confirmation' }, []), null, 'a confirmation owes no quality rows');
  assert.equal(qualityRowsRefusal({}, input([]), []), null, 'a legacy run owes none');
});

test('Q6 test files are recognised by the names common runners use, on any stack; look-alikes and code files are not', () => {
  const tests = ['pkg/user/user_test.go', 'app/test_models.py', 'app/tests.py', 'src/MyApp.Tests/UserServiceTests.cs', 'src/Billing/InvoiceTest.cs',
    'src/Service/UserTest.php', 'lib/models/user_spec.rb', 'web/src/app.test.tsx', 'web/src/app.spec.ts'];
  const others = ['pkg/user/user.go', 'app/contest.py', 'app/latest.py', 'src/Attestation.cs', 'lib/models/user.rb', 'app/models.py', 'src/inspect.php'];
  const c = pathClasses([...tests, ...others]);
  assert.deepEqual(c.TEST, tests);
  assert.deepEqual(c.DOC, [], 'a docstring inside a code file is the DOC row\'s judgment, not a documentation path');
});

test('Q5 numeric ceilings in the code-quality references are signals to investigate, never a FAIL by themselves (BRD 13.3, 13.11)', () => {
  const ref = (f) => readFileSync(join(HERE, '..', '..', 'code-quality', f), 'utf8');
  for (const f of ['references/universal-principles.md', 'references/constitution.md', 'references/ai-failure-modes.md']) {
    const text = ref(f);
    assert.match(text, /signal/i, `${f} calls its figures signals`);
    assert.doesNotMatch(text, /refactor ceiling|Refactor before\s+exceeding|Complexity ceilings:/i, `${f} still states a figure as a ceiling`);
  }
  assert.match(ref('references/universal-principles.md'), /demonstrated harm/i);
  assert.doesNotMatch(ref('SKILL.md'), /complexity ceilings/i);
});
