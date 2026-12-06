/**
 * AIS-HARNESS-3 Wave 3.5: mutation check of the Wave 3.5 harness. Each mutant is a copy of this
 * scripts directory in a temp dir with ONE engine guard patched out (an exact string replacement
 * that must match exactly once; the repo is never edited). The new property harness
 * (engine-explore.test.mjs: bounded exploration plus the directed gap-A and property rows) must
 * FAIL against every mutant with an ORACLE verdict naming the property the mutant's guard protects
 * (a non-zero exit from an engine-string assertion alone is not a catch), and must PASS against the
 * unpatched copy (the control), or the result would say nothing.
 *
 * Slow (one harness run per mutant), so it runs only with ENGINE_MUTATION=1: the POSIX
 * engine-properties CI job sets it. ENGINE_MUTATION_BUDGET sets the exploration budget per ceiling
 * inside each run (default 50, the exploration's own default, so the control also asserts its coverage signals).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { POSIX } from './engine-test-fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKIP = !POSIX ? 'POSIX process groups (known limit D4)'
  : process.env.ENGINE_MUTATION !== '1' ? 'slow: runs in the engine-properties CI job (ENGINE_MUTATION=1)' : false;
const BUDGET = process.env.ENGINE_MUTATION_BUDGET ?? '50';
const CONCURRENCY = 4;
/** One harness run (control or mutant) is killed after this long (a hang is reported, never caught). */
const RUN_TIMEOUT_MS = 10 * 60 * 1000;

/** One guard each: the property it protects, the file, and the exact text replaced. */
export const MUTANTS = [
  { name: 'freshness: unit evidence never goes stale', property: 'P5', file: 'engine-units.mjs',
    from: 'function causeOf(S, ev, now, depsVerified) {\n', to: 'function causeOf(S, ev, now, depsVerified) {\n  return null;\n' },
  { name: 'quiescence: retire() records an attempt without proving its group gone', property: 'P4', file: 'engine-quiesce.mjs',
    from: 'const quiet = unreleased ? false : await quiesce(a.pgid, isAlive);', to: 'const quiet = false;' },
  { name: 'retry authorization: an untrusted (dispatched) RETRY authorizes a review', property: 'P2', file: 'engine-authority.mjs',
    from: "const trusted = trustedEvents(S, 'RETRY').filter(match);", to: "const trusted = [...trustedEvents(S, 'RETRY'), ...untrustedEvents(S, 'RETRY')].filter(match);" },
  // D11: the one-retry cap, the unit allowance refusals and the invalidation storm were demoted to telemetry. These mutants put
  // each back (or drop the cycle-integrity hold check that replaced the incidental ceiling refusal); the corrected oracle must
  // catch each on its own property.
  { name: 'D11: mark refuses a second retry again (retry_cap)', property: 'P11', file: 'run-engine.mjs',
    from: "      n.retries = (n.retries ?? 0) + 1;\n      cleared = S.judgments", to: "      if ((n.retries ?? 0) >= 1) throw coded('retry_cap', 'mutant');\n      n.retries = (n.retries ?? 0) + 1;\n      cleared = S.judgments" },
  { name: 'D11: a unit re-check past the allowance raises parent_ceiling again', property: 'P8', file: 'engine-units.mjs',
    from: "  const { limit } = ceiling(S), held = holds(S, u, 'recheck');\n", to: "  const { limit } = ceiling(S), held = holds(S, u, 'recheck');\n  if (!held && (S.unit_ceiling?.used ?? 0) >= limit) pushJudgment(S, 'parent_ceiling', u, 'mutant');\n" },
  { name: 'D11: a repeated invalidation raises unit_invalidation_storm again', property: 'P8', file: 'engine-units.mjs',
    from: "    rec.causes = [...(rec.causes ?? []), { seq: S.seq, evidence: rec.evidence.id, cause }].slice(-20);\n",
    to: "    rec.causes = [...(rec.causes ?? []), { seq: S.seq, evidence: rec.evidence.id, cause }].slice(-20);\n    if ((rec.invalidations ?? 0) > 1) pushJudgment(S, 'unit_invalidation_storm', u, 'mutant');\n" },
  { name: 'D11: a unit FAIL past the allowance opens no repair again', property: 'P8', file: 'engine-unit-review.mjs',
    from: 'const { limit } = ceiling(S), opensNow = opens;', to: 'const { limit, used } = ceiling(S), opensNow = opens && used < limit;' },
  // engine-explore.test.mjs "P8 (Codex trace)": a cycle released while stale and then restored must not confirm.
  { name: 'cycle integrity: a confirmation whose cycle hold was released is accepted', property: 'P8', file: 'engine-unit-review.mjs',
    from: "  if (!confirmationHeld(S, u, rx)) return no('unit_review_open'", to: "  if (false) return no('unit_review_open'" },
  { name: 'drift: a done node whose declared paths changed is never stale nor post_freeze_drift', property: 'P12', file: 'run-engine.mjs',
    from: 'function drift(E, { mutate = true } = {}) {\n', to: 'function drift(E, { mutate = true } = {}) {\n  return [];\n' },
];

/**
 * Copy the scripts dir, apply `mutant` (null: the control), run the target test files (default: the
 * property harness); resolve its exit code and failing test names.
 */
// ASTF-194: the harness needs the FULL exploration (its exhaustive test, VERIFY_EXHAUSTIVE=1), not the short representative that stays in verify:behaviour.
export async function runHarness(t, mutant, { tests = ['engine-explore.test.mjs'] } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'engine-mutant-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'scripts');
  cpSync(HERE, dir, { recursive: true });
  if (mutant) {
    const file = join(dir, mutant.file), text = readFileSync(file, 'utf8');
    assert.equal(text.split(mutant.from).length, 2, `mutant "${mutant.name}": its target text occurs exactly once in ${mutant.file}`);
    writeFileSync(file, text.replace(mutant.from, mutant.to));
  }
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  const child = spawn(process.execPath, ['--test', '--test-skip-pattern=exploration \\(short\\)', ...tests], { cwd: dir, env: { ...env, ENGINE_EXPLORE_BUDGET: BUDGET, VERIFY_EXHAUSTIVE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', timedOut = false;
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, RUN_TIMEOUT_MS);
  const code = await new Promise(r => child.on('close', r));
  clearTimeout(timer);
  if (timedOut) out += `\nmutation harness run killed after ${RUN_TIMEOUT_MS} ms`;
  const failed = [...out.matchAll(/^\s*not ok \d+ - (.+)$/gm)].map(m => m[1]);
  const violations = [...new Set([...out.matchAll(/\b(P\d+) [a-zA-Z-]+(?:@[^:]*)?: /g)].map(m => m[1]))];
  return { code, timedOut, failed, violations, tail: out.slice(-1500) };
}

test('mutation: the property harness passes on the unpatched copy and fails on every guard mutant', { skip: SKIP, timeout: 30 * 60 * 1000 }, async (t) => {
  const jobs = [null, ...MUTANTS];
  const results = [];
  for (let i = 0; i < jobs.length; i += CONCURRENCY) {
    results.push(...await Promise.all(jobs.slice(i, i + CONCURRENCY).map(async (m) => ({ m, ...await runHarness(t, m) }))));
  }
  const [control, ...mutants] = results;
  assert.equal(control.code, 0, `the control (unpatched copy) passes, or the mutation results mean nothing:\n${control.tail}`);
  // Caught = the harness failed AND the oracle reported a violation of the property the mutant's guard protects.
  const caught = (r) => !r.timedOut && r.code !== 0 && r.violations.includes(r.m.property);
  for (const r of mutants) {
    t.diagnostic(JSON.stringify({ mutant: r.m.name, guards: r.m.property, caught: caught(r), exit: r.code, timed_out: r.timedOut, properties_violated: r.violations,
      failing_tests: r.failed.filter(f => !/^ceiling \d/.test(f)) }));
  }
  const survivors = mutants.filter(r => !caught(r)).map(r => `${r.m.name} (exit ${r.code}, violated ${r.violations.join(',') || 'none'})`);
  assert.deepEqual(survivors, [], 'every mutant is caught by an oracle verdict on its own property');
  assert.ok(mutants.length >= 8, 'the freshness, quiescence, retry-authorization, drift, cycle-integrity and D11 (no retry cap, no allowance judgment or terminal FAIL, no storm) guards are all mutated');
});
