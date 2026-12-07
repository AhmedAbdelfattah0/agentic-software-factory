/**
 * ASTF-156: the pure parts of CI recovery (ci-recovery.mjs, merge-ops.mjs ciEvidence and runRerun). The supervised journeys (Manual and
 * Automatic, transient, external, no progress, protected paths, interruption) are in merge-ops.test.mjs; the engine side (a factory
 * deviation after SHIP_READY reaches a new SHIP_READY; RED stays honest) in run-engine-deviation.test.mjs; the follow-up PR step in
 * publish-ops.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDiagnosis, correctionShape, isCiDefinition, failedOf, deviationIdOf } from './ci-recovery.mjs';
import { ciEvidence, runRerun, INPUT_SCHEMA, markerOf } from './merge-ops.mjs';

const tmp = (t) => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'ci-rec-'))); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const HEAD = 'a'.repeat(40);

test('readDiagnosis: one of four classes; a correction needs evidence, a brief and exact paths (never a glob or a directory step)', () => {
  const ok = { class: 'implementation', cause: 'c', evidence: ['line'], paths: ['src/a.js'], brief: 'fix', repeats: null };
  assert.deepEqual(readDiagnosis(ok), { ok: true, d: { ...ok } });
  assert.equal(readDiagnosis({ class: 'external', cause: 'registry down' }).ok, true, 'external needs no paths');
  for (const [bad, why] of [[{ ...ok, class: 'flaky' }, 'unknown class'], [{ ...ok, cause: ' ' }, 'no cause'], [{ ...ok, evidence: [] }, 'no evidence'],
    [{ ...ok, brief: '' }, 'no brief'], [{ ...ok, paths: [] }, 'no path'], [{ ...ok, paths: ['src/*.js'] }, 'a glob'], [{ ...ok, paths: ['../x'] }, 'a parent step'],
    [{ ...ok, paths: ['/etc/x'] }, 'absolute'], [null, 'not an object']]) assert.equal(readDiagnosis(bad).ok, false, why);
  assert.equal(readDiagnosis({ ...ok, repeats: ' abc ' }).d.repeats, 'abc');
});

test('correctionShape: CI definitions only inside the approved write set; RED specs are the owner\'s on a default run; one node, or new files only', () => {
  const S = { nodes: { a: { writes: ['src/a.js', 'test/a.test.js'] }, b: { writes: ['src/b'] }, w: { writes: ['.github/workflows/lint.yml'] } } };
  assert.deepEqual(correctionShape(S, ['src/a.js', 'test/a.test.js']), { ok: true, node: 'a', paths: [] }, 'brief-only on the covering node');
  assert.deepEqual(correctionShape(S, ['src/b/x.js']), { ok: true, node: 'b', paths: [] }, 'a directory write covers its files');
  assert.deepEqual(correctionShape(S, ['src/new.js']), { ok: true, node: 'a', paths: ['src/new.js'] }, 'new files only: added by the deviation');
  assert.deepEqual(correctionShape(S, ['.github/workflows/lint.yml']), { ok: true, node: 'w', paths: [] }, 'an approved CI file stays approved');
  for (const p of ['.github/workflows/ci.yml', '.gitlab-ci.yml', '.circleci/config.yml', 'Jenkinsfile', 'azure-pipelines.yml'])
    assert.equal(correctionShape(S, [p]).code, 'ci_correction_protected_path', p);
  // a path a deviation ADDED is not approved: a CI file once added stays outside the approved set
  assert.equal(correctionShape({ ...S, deviations: [{ added: ['.github/workflows/x.yml'] }], nodes: { ...S.nodes, a: { writes: [...S.nodes.a.writes, '.github/workflows/x.yml'] } } }, ['.github/workflows/x.yml']).code, 'ci_correction_protected_path');
  assert.equal(correctionShape(S, ['src/a.js', 'src/b/x.js']).code, 'ci_correction_unsupported', 'two nodes');
  assert.equal(correctionShape(S, ['src/a.js', 'src/new.js']).code, 'ci_correction_unsupported', 'existing and new files');
  const R = { nodes: { a: { writes: ['spec/a.test.js', 'src/a.js'], redSpecs: [{ file: 'spec/a.test.js', name: 'x' }] } } };
  assert.equal(correctionShape(R, ['spec/a.test.js']).code, 'ci_correction_red_spec');
  assert.equal(correctionShape({ ...R, succession: { g: 0 } }, ['spec/a.test.js']).ok, true, 'a succession run re-establishes RED in the base tree');
  assert.equal(isCiDefinition('src/.github/x'), false);
});

test('failedOf and the deviation id: the child evidence first, else the ci_failed detail; keyed by the head', () => {
  assert.deepEqual(failedOf({ result: { ci_evidence: { failed: ['b', 'a'] } } }), ['a', 'b']);
  assert.deepEqual(failedOf({ result: { failures: [{ code: 'ci_failed', detail: 'test, lint' }] } }), ['lint', 'test']);
  assert.equal(deviationIdOf(HEAD), 'ci-aaaaaaaaaaaa');
  assert.match(deviationIdOf(HEAD), /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'a valid deviation id');
});

const job = (id, run, attempt, conclusion, steps, runner = 'r1') => ({ id, run_id: run, run_attempt: attempt, status: 'completed', conclusion, runner_name: runner, steps,
  check_run_url: `https://api.github.com/repos/o/r/check-runs/${id}` });
function capture(t, jobs) {
  const dir = tmp(t);
  mkdirSync(join(dir, 'jobs'), { recursive: true });
  for (const [k, list] of Object.entries(jobs)) writeFileSync(join(dir, 'jobs', `run-${k}.jsonl`), [{ total_count: list.length }, ...list].map((x) => JSON.stringify(x)).join('\n') + '\n');
  return dir;
}

test('ciEvidence: not_started only on positive evidence for EVERY red item; the latest attempt decides; failed log tails are captured, unreadable ones named', (t) => {
  const ran = [{ name: 'test', conclusion: 'failure' }], none = [];
  const gh = (args) => (args[1].endsWith('/77/logs') ? { status: 0, stdout: 'x'.repeat(20000) + 'END' } : { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' });
  const red = (checks, runs = []) => ({ failed: [...checks.map((c) => c.name), ...runs.map((r) => `workflow:${r.name}`)], red: { checks, runs } });
  const silent = capture(t, { '9-1': [job(76, 9, 1, 'failure', none, '')] });
  assert.equal(ciEvidence(gh, 'o/r', silent, red([{ id: 76, name: 'build' }])).not_started, true, 'no step, no runner');
  const executed = capture(t, { '9-1': [job(77, 9, 1, 'failure', ran)] });
  const e = ciEvidence(gh, 'o/r', executed, red([{ id: 77, name: 'test' }]));
  assert.deepEqual([e.not_started, e.runs, e.jobs[0].failed_steps], [false, [9], ['test']]);
  assert.ok(readFileSync(e.logs[0], 'utf8').endsWith('END') && readFileSync(e.logs[0], 'utf8').length === 16 * 1024, 'the tail, bounded');
  const mixed = capture(t, { '9-1': [job(76, 9, 1, 'failure', none, '')], '8-1': [job(78, 8, 1, 'failure', ran)] });
  assert.equal(ciEvidence(gh, 'o/r', mixed, red([{ id: 76, name: 'build' }, { id: 78, name: 'test' }])).not_started, false, 'one executed failure: not transient');
  assert.equal(ciEvidence(gh, 'o/r', capture(t, {}), red([{ id: 79, name: 'status-only' }])).not_started, false, 'a check with no job is no evidence');
  assert.equal(ciEvidence(gh, 'o/r', capture(t, {}), red([], [{ id: 5, name: 'ci' }])).not_started, true, 'a red run that created no job (startup_failure)');
  const later = capture(t, { '9-1': [job(76, 9, 1, 'failure', none, '')], '9-2': [job(80, 9, 2, 'failure', ran)] });
  assert.equal(ciEvidence(gh, 'o/r', later, red([{ id: 80, name: 'build' }])).not_started, false, 'the latest attempt executed');
  const unreadable = ciEvidence(gh, 'o/r', capture(t, { '9-1': [job(81, 9, 1, 'failure', ran)] }), red([{ id: 81, name: 'test' }]));
  assert.match(readFileSync(unreadable.logs[0], 'utf8'), /log unreadable: gh: Not Found/);
});

test('runRerun: the marker before the POST; requested / refused (a definite 4xx) / unconfirmed (anything else); an invalid input sends nothing', async (t) => {
  const dir = tmp(t);
  const input = { schema: INPUT_SCHEMA, mode: 'rerun', repo: 'o/r', head_sha: HEAD, runs: [9, 10] };
  const sent = [];
  const answer = (fn) => (args) => { sent.push(args); assert.ok(existsSync(markerOf(join(dir, 'in.json'))), 'the marker exists before the POST'); return fn(args); };
  const run = async (fn, inp = input) => { rmSync(markerOf(join(dir, 'in.json')), { force: true }); sent.length = 0; return runRerun(inp, join(dir, 'in.json'), { gh: answer(fn) }); };
  assert.equal((await run(() => ({ status: 0 }))).outcome, 'requested');
  assert.deepEqual(sent.map((a) => a.at(-1)), ['repos/o/r/actions/runs/9/rerun', 'repos/o/r/actions/runs/10/rerun']);
  assert.ok(sent.every((a) => a.includes('POST')));
  assert.equal((await run(() => ({ status: 1, stderr: 'gh: cannot be rerun (HTTP 403)' }))).outcome, 'refused');
  assert.equal((await run(() => ({ status: 1, stderr: 'gh: API rate limit exceeded (HTTP 403)' }))).outcome, 'unconfirmed', 'a rate limit is not a definite refusal');
  assert.equal((await run(() => ({ status: null, timedOut: true }))).outcome, 'unconfirmed');
  assert.equal((await run((a) => (a.at(-1).includes('/9/') ? { status: 0 } : { status: 1, stderr: 'HTTP 404' }))).outcome, 'unconfirmed', 'one of two sent: never "refused"');
  const bad = await run(() => ({ status: 0 }), { ...input, runs: [] });
  assert.deepEqual([bad.outcome, sent.length], ['refused', 0]);
});
