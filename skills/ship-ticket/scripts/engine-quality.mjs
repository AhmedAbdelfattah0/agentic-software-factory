/**
 * ASTF-167 (BRD 13.1, 13.5, 13.7, 13.8, 13.11; INV-28): the quality rows an ORIGINAL review owes on a run initialised with
 * `S.quality_rows = 1`. The primary's `rule_rows` carry exactly one row each for:
 *  - UNIVERSAL and AI-FM: always in force (code-quality Verification Pass); NOT_APPLICABLE is refused;
 *  - TEST and DOC: always reported; NOT_APPLICABLE is refused when a changed path is in that class.
 *
 * The classes are a FLOOR read from classifiers the Factory already has (never project-specific globs): a test file is one
 * the test-kind evidence counts (BUILTIN_TEST_GLOBS plus the repository's declared `tests.globs`) or one under a supporting
 * test segment of the PR scope check (its supporting segments, `docs` aside); a documentation file is a text document by
 * extension or one under a `docs` segment. The floor only ADDS obligations: a reviewer still reports a TEST or DOC surface no
 * path shows (a docstring, an inline example). A run recorded without the flag keeps its old contract.
 */
import { globMatches } from './risk-floor.mjs';
import { BUILTIN_TEST_GLOBS } from './engine-test-kinds-io.mjs';

export const QUALITY_SUBJECTS = Object.freeze(['UNIVERSAL', 'AI-FM', 'TEST', 'DOC']);
const ALWAYS = new Set(['UNIVERSAL', 'AI-FM']);
/** The text-document subset of the PR scope check's docs allow-list (images, data and `.txt` say nothing a reader is told). */
const DOC_TEXT = /\.(md|mdx|markdown|rst|adoc)$/i;
/**
 * The PR scope check's supporting segments, `docs` aside: kept local because no engine module imports that script (a separation its
 * own test pins); parity with its SUPPORTING_SEGMENTS is pinned by run-engine-quality-rows.test.mjs.
 */
export const TEST_SEGMENTS = Object.freeze(['tests', 'test', '__tests__', 'spec', 'e2e', 'fixtures', '__fixtures__']);
const TEST_SEGMENT_SET = new Set(TEST_SEGMENTS);

export const qualityRowsOn = (S) => S?.quality_rows === 1;

const dirsOf = (p) => p.split('/').slice(0, -1).map((s) => s.toLowerCase());
/** A glob that cannot be read, or a path it cannot be matched against, counts as a match: the floor fails closed. */
const globHit = (g, p) => { try { return globMatches(g, p); } catch { return true; } };

/** The changed paths in each class: { TEST: [path], DOC: [path] }. `testGlobs`: the repository's declared test globs. */
export function pathClasses(paths, testGlobs = []) {
  const globs = [...BUILTIN_TEST_GLOBS, ...testGlobs];
  return {
    TEST: paths.filter((p) => dirsOf(p).some((s) => TEST_SEGMENT_SET.has(s)) || globs.some((g) => globHit(g, p))),
    DOC: paths.filter((p) => DOC_TEXT.test(p) || dirsOf(p).includes('docs')),
  };
}

/** The brief line every producer of an original primary review gives its reviewer (the supervisor's, and review.md). */
export const QUALITY_BRIEF = 'Quality rows (BRD 13): "rule_rows" holds exactly one row each with subject_id "UNIVERSAL", "AI-FM", "TEST" and "DOC" '
  + '(those exact strings), each { subject_id, outcome: PASS | FAIL | NOT_APPLICABLE, evidence }. UNIVERSAL and AI-FM are always in force. TEST covers the '
  + 'changed tests (meaningful assertions, negative and boundary cases, no excessive mocking) and DOC the changed documentation (every claim true of '
  + 'the code); NOT_APPLICABLE is accepted for them only when no test or documentation surface changed, and the engine refuses it when a changed path '
  + 'is a test or documentation file. Numeric size and complexity figures are signals to investigate, never a FAIL by themselves: a FAIL names the '
  + 'demonstrated harm with its evidence.';

/**
 * Refusal (null when acceptable) of an original review's quality rows. `paths`: the candidate's changed paths, or null when they
 * could not be read (then TEST and DOC are treated as changed).
 */
export function qualityRowsRefusal(S, input, paths) {
  if (input?.kind !== 'original' || !qualityRowsOn(S)) return null;
  const rows = Array.isArray(input.primary?.rule_rows) ? input.primary.rule_rows : [];
  const classes = paths ? pathClasses(paths, S.test_kinds?.tests?.globs ?? []) : { TEST: ['(changed paths unreadable)'], DOC: ['(changed paths unreadable)'] };
  const gaps = [];
  for (const s of QUALITY_SUBJECTS) {
    const mine = rows.filter((r) => r?.subject_id === s);
    if (mine.length !== 1) gaps.push(`primary.rule_rows must hold exactly one row with subject_id "${s}" (found ${mine.length})`);
    else if (mine[0].outcome === 'NOT_APPLICABLE' && ALWAYS.has(s)) gaps.push(`the ${s} row is always in force: NOT_APPLICABLE is refused (walk it against the diff, PASS or FAIL with evidence)`);
    else if (mine[0].outcome === 'NOT_APPLICABLE' && classes[s].length) gaps.push(`the ${s} row cannot be NOT_APPLICABLE: changed ${s === 'TEST' ? 'test' : 'documentation'} path(s) ${classes[s].slice(0, 5).join(', ')}`);
  }
  return gaps.length ? { ok: false, code: 'incomplete_contract', judgment_point: false, reasons: [...gaps, QUALITY_BRIEF] } : null;
}
