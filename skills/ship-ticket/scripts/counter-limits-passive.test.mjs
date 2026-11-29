/**
 * D11 (owner decision 2026-11-28, "no artificial execution limits"): counters are passive telemetry. No count alone
 * stops, parks or Blocks legitimate progressing work. What stops work is proven NO PROGRESS (the same cause on the same
 * evidence twice: the existing `no_progress` path), real conditions, and the mandatory two-review-round rule with its RCA,
 * which stays UNCHANGED.
 *
 * Covered here (the conversions of the existing suites cover the rest: run-engine.test AC1, run-engine-units, run-engine-
 * unit-review, engine-explore, supervisor.test, brief-debate):
 *  (a) per-defect history across a RETRY: the RETRY review must report on every carried-forward finding id (the
 *      confirmation's checked_findings shape), and a NEW defect in the same round never hides the recurring one:
 *      {A}, then {A,B}: A failed twice, and the supervisor's never-reset count routes the ticket to the mandatory RCA;
 *  (b) state compatibility: an old run's persisted parent_ceiling / unit_invalidation_storm is cleared as spent by `resume`;
 *  (c) a source and policy guard against reintroducing the removed limits, with positive anchors on the kept assurance.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, passReview, failReview, retryReview, primaryReview } from './engine-test-fixture.mjs';
import { failedRounds, MAX_FAILED_ROUNDS } from './supervisor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment (known limit N7)';
const J = JSON.stringify;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const refused = (r, code) => { assert.equal(r.status, 2, r.stdout + r.stderr); assert.equal(r.out?.code, code, r.stdout); };
const PASS = { cmd: process.execPath, args: ['-e', ''] };

// ------------------------------------------------------------------ (a) per-defect history across a RETRY

test('D11 (a) a RETRY review must report on every carried-forward finding; {A} then {A,B}: A recurs, so the second FAIL routes to the mandatory RCA', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const cand = fx.candidate();
  ok(fx.gate('review', failReview('rx-1', cand, 'src/a.txt', fx.prompt('fix'))), 'round 1 FAIL: defect A (F1)');
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'factory:bounded-retry' });
  // Without a report on F1 the RETRY review is refused: the recurring defect's history cannot be dropped.
  const silent = fx.gate('review', passReview('rx-2', cand));
  refused(silent, 'incomplete_contract');
  assert.match(silent.out.reasons.join(' '), /carried forward from rx-1.*F1/);
  assert.equal(fx.readState().review_chain.filter(r => r.review_execution === 'rx-2').length, 0, 'a refusal records nothing');
  // Round 2: A still present (same id F1) beside a NEW defect B (F2).
  const findings = [{ id: 'F1', severity: 'major', path: 'src/a.txt' }, { id: 'F2', severity: 'major', path: 'src/a.txt' }];
  const round2 = retryReview('rx-2', cand, {
    primary: primaryReview(cand, { outcome: 'FAIL', findings, acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/a.txt' }] }),
    reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix' }, { finding_id: 'F2', source: 'primary', disposition: 'fix' }] },
    repair_prompt_file: fx.prompt('fix') }, ['F1']);
  ok(fx.gate('review', round2), 'the RETRY review reporting on F1 is accepted');
  const S = fx.readState();
  const rx2 = S.review_chain.find(r => r.review_execution === 'rx-2' && r.kind === 'original');
  assert.deepEqual(rx2.checked_findings, ['F1'], 'the carried-forward report is recorded on the original record');
  const failsWithA = S.review_chain.filter(r => r.kind === 'original' && r.outcome === 'FAIL' && (r.fix_findings ?? []).includes('F1'));
  assert.equal(failsWithA.length, 2, `defect A failed in both rounds although B is new: ${J(S.review_chain.map(r => [r.review_execution, r.kind, r.fix_findings]))}`);
  assert.ok(failedRounds(S) >= MAX_FAILED_ROUNDS, 'the never-reset count reaches the two-round rule: the supervisor routes to the mandatory RCA');
});

test('D11 (a) a RETRY after a PASS-only predecessor carries nothing: no report is required', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const cand = fx.candidate();
  ok(fx.gate('review', passReview('rx-1', cand)));
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'owner' });
  ok(fx.gate('review', passReview('rx-2', cand)), 'nothing was carried forward');
});

// ------------------------------------------------------------------ (b) state compatibility

test('D11 (b) an old run\'s persisted count-based unit judgments are cleared as spent by resume, and the run continues', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { ok: PASS } },
    nodes: [{ id: 'n', unit: 'u', writes: ['src/n.txt'], reads: ['docs/in.txt'], checks: ['ok'] }], behaviour: { n: { write: { 'src/n.txt': 'n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  fx.editState((st) => st.judgments.push(
    { code: 'parent_ceiling', node: 'u', reason: 'older engine: this run already spent its 4 unit re-check(s)' },
    { code: 'unit_invalidation_storm', node: 'u', reason: 'older engine: invalidated 3 times' }));
  const stopped = fx.cli('drive');
  assert.equal(stopped.status, 2, 'the persisted judgments still load and stop dispatch until resume (old runs load unchanged)');
  const r = fx.cli('resume');
  ok(r, 'resume');
  assert.deepEqual(r.out.judgments, [], J(r.out.judgments));
  const ev = fx.readState().events.findLast(e => e.type === 'RESUME');
  assert.deepEqual(ev.cleared_judgments.map(c => c.code).sort(), ['parent_ceiling', 'unit_invalidation_storm']);
  ok(fx.cli('drive'), 'the run continues');
});

// ------------------------------------------------------------------ (c) source and policy guard

const SOURCES = ['', 'lib', 'measure'].flatMap(d => readdirSync(join(HERE, d)).filter(f => f.endsWith('.mjs') && !/\.test(-helper)?\.mjs$|\.capture\./.test(f))
  .map(f => (d ? `${d}/${f}` : f)));
const src = (f) => readFileSync(join(HERE, f), 'utf8');

test('D11 (c) no source raises a count-based stop again; the two-review-round rule and its RCA stay (positive anchors)', () => {
  assert.ok(['run-engine.mjs', 'supervisor.mjs', 'engine-units.mjs', 'engine-unit-review.mjs', 'brief.mjs', 'engine-attempts.mjs'].every(f => SOURCES.includes(f)),
    'the scan reads the engine, the supervisor, the unit modules and the debate checker');
  const REMOVED = [
    [/\bretry_cap\b/, 'the one-retry cap of mark'],
    [/\bRETRY_LIMITS\b|\bretries_exhausted\b/, 'the supervisor nothing-ran/held count Block'],
    [/\bMAX_UNIT_INVALIDATIONS\b|pushJudgment\(S, 'unit_invalidation_storm'/, 'the invalidation storm'],
    [/pushJudgment\(S, 'parent_ceiling'|no\('parent_ceiling'/, 'the unit re-check ceiling'],
    [/\bREPAIR_RESERVE\b|\bceilingRefused\b|ceiling_refused: true/, 'the unit allowance refusal of a repair'],
    [/rounds\.length > 64/, 'the debate round cap'],
  ];
  // PR-6a/6b's publication and merge ops still Block after CONSECUTIVE genuine launch failures (nothing ran: a real
  // infrastructure failure); a wait there is never counted. This bound is an OPEN OWNER-DECISION item (D11 review MINOR-1:
  // no owner ruling records it); it is pinned here only so a change to it is deliberate. Every other source has no count Block.
  const GENUINE_LAUNCH_FAILURES = new Set(['publish-ops.mjs']);
  for (const f of SOURCES) for (const [re, what] of REMOVED) {
    if (GENUINE_LAUNCH_FAILURES.has(f) && what.startsWith('the supervisor')) continue;
    assert.doesNotMatch(src(f), re, `${f} reintroduces ${what}`);
  }
  assert.match(src('publish-ops.mjs'), /did not run \$\{failures\} times in a row \(a genuine launch failure/);
  assert.match(src('publish-ops.mjs'), /Owner D11: a WAIT is never counted/);
  // Kept assurance (owner clarification 2026-11-28): one repair and one confirmation per review execution, a new original
  // review only through a RETRY, two failed review rounds => the mandatory RCA, never a third review.
  assert.match(src('engine-attempts.mjs'), /MAX_REVIEW_REPAIRS = 1/);
  assert.match(src('engine-attempts.mjs'), /code: 'round_limit'/);
  assert.match(src('gate.mjs'), /'confirmation_spent'/);
  assert.match(src('engine-gates.mjs'), /'retry_unauthorized'/);
  assert.match(src('supervisor.mjs'), /export const MAX_FAILED_ROUNDS = 2;/);
  assert.match(src('supervisor.mjs'), /if \(rounds >= MAX_FAILED_ROUNDS\) \{/);
  assert.match(src('supervisor.mjs'), /return recover\(J, ctx, t, S\); \/\/ §7\.1: the loop ends; never a third review, never a stale drive/);
  // The replacement is the existing no-progress path only: the same cause on the same evidence twice.
  assert.match(src('run-engine.mjs'), /throw coded\('no_progress'/);
  assert.match(src('supervisor.mjs'), /parked: 'no_progress'/);
  // owner clarification 2026-11-29: an identical repeat is DIAGNOSED by the existing recovery (RCA, then a different path
  // through succession, or a Block carrying the evidence), never parked or Blocked because it happened twice
  assert.match(src('supervisor.mjs'), /if \(!prior && g\.stuck\) return recover\(J, ctx, t, S, repeatOf\(op, g, seqOf\(S\)\)\);/);
  assert.match(src('supervisor.mjs'), /if \(!prior && g\.stuck\) return recover\(J, ctx, t, ctx\.deps\.readState\(t\), repeatOf\(prefix, g, seq\)\);/);
  assert.doesNotMatch(src('supervisor.mjs'), /g\.stuck\) return \{ parked/, 'an identical repeat never parks');
  // Waits are never counted: a host hold, a held run lock and an UNCODED (transient) cause re-try without limit (RCA-D11-ROUND2).
  assert.match(src('supervisor.mjs'), /const waitKind = \(r\) => \(r\?\.outcome === 'held' \? 'held' : r\?\.outcome !== 'nothing_ran' \? null : LOCK_CODES\.has\(r\.cause\) \? 'lock' : r\.coded === true && !WAIT_CODES\.has\(r\.cause\) \? null : 'transient'\);/);
  assert.match(src('supervisor.mjs'), /const isWait = \(r\) => waitKind\(r\) !== null;/);
});
