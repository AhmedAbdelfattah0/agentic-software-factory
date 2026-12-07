/**
 * ASTF-156: the pure parts of CI recovery (ci-recovery.mjs, merge-ops.mjs ciEvidence, runRerun and rerunSettled) and the reservation of a
 * correction's paths. The supervised journeys (Manual and Automatic, the default config, transient, external, recurrence, refusals,
 * interruption) are in merge-ops.test.mjs; the engine side (a factory deviation after SHIP_READY reaches a new SHIP_READY; RED stays
 * honest; exact-path scope) in run-engine-deviation.test.mjs; the follow-up PR step in publish-ops.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDiagnosis, correctionShape, isCiDefinition, failedOf, deviationIdOf, failureIdentity, sameFailure, evidenceKey, ciRecover, DIAGNOSE_OP, CORRECT_OP } from './ci-recovery.mjs';
import { ciEvidence, runRerun, rerunSettled, rerunMarker, INPUT_SCHEMA } from './merge-ops.mjs';
import { opId } from './supervisor-journal.mjs';

const tmp = (t) => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'ci-rec-'))); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const HEAD = 'a'.repeat(40);

test('readDiagnosis: one of four classes; a correction needs evidence, a brief and exact paths; an RCA, when owed, names why and a changed approach', () => {
  const ok = { class: 'implementation', cause: 'c', evidence: ['line'], paths: ['src/a.js'], brief: 'fix' };
  assert.deepEqual(readDiagnosis(ok), { ok: true, d: { ...ok } });
  assert.equal(readDiagnosis({ class: 'external', cause: 'registry down' }).ok, true, 'external needs no paths');
  for (const [bad, why] of [[{ ...ok, class: 'flaky' }, 'unknown class'], [{ ...ok, cause: ' ' }, 'no cause'], [{ ...ok, evidence: [] }, 'no evidence'],
    [{ ...ok, brief: '' }, 'no brief'], [{ ...ok, paths: [] }, 'no path'], [{ ...ok, paths: ['src/*.js'] }, 'a glob'], [{ ...ok, paths: ['../x'] }, 'a parent step'],
    [{ ...ok, paths: ['/etc/x'] }, 'absolute'], [null, 'not an object'], ['text', 'a string']]) assert.equal(readDiagnosis(bad).ok, false, why);
  assert.equal(readDiagnosis({ ...ok, repeats: 'abc' }).d.repeats, undefined, 'the model\'s own repeat claim is not read: recurrence is the failure\'s');
  const after = readDiagnosis({ ...ok, same_finding: false, same_finding_evidence: 'another assertion fails' }, { afterRca: true });
  assert.deepEqual([after.ok, after.d.same_finding], [true, false]);
  assert.equal(readDiagnosis(ok, { afterRca: true }).ok, false, 'after a root-cause correction the diagnosis must say whether it is the same finding, with evidence');
  const rca = { why_earlier_failed: 'w', changed_approach: 'c' };
  assert.deepEqual(readDiagnosis({ ...ok, rca }, { rca: true }).d.rca, rca);
  assert.equal(readDiagnosis({ ...ok, rca: { why_earlier_failed: 'w' } }, { rca: true }).d.rca, null, 'no changed approach: none');
});

test('correctionShape: the diagnosis\' exact paths; CI definitions (any case) only inside the approved write set; an existing file outside it is refused, a new one added; RED specs (a directory too) are the owner\'s on a default run; one node', () => {
  const S = { nodes: { a: { writes: ['src/a.js', 'test/a.test.js'] }, b: { writes: ['src/b'] }, w: { writes: ['.github/workflows/lint.yml'] } } };
  const there = new Set(['src/a.js', 'test/a.test.js', 'src/b/x.js', 'README.md', '.github/workflows/ci.yml']);
  const shape = (paths, s = S) => correctionShape(s, paths, { exists: (p) => there.has(p) });
  assert.deepEqual(shape(['src/a.js', 'test/a.test.js']), { ok: true, node: 'a', paths: ['src/a.js', 'test/a.test.js'] }, 'exact paths, never the node\'s whole set');
  assert.deepEqual(shape(['src/b/x.js']), { ok: true, node: 'b', paths: ['src/b/x.js'] }, 'a directory write covers its files');
  assert.deepEqual(shape(['src/new.js']), { ok: true, node: 'a', paths: ['src/new.js'] }, 'a genuinely new file');
  assert.deepEqual(shape(['src/a.js', 'test/a2.test.js']), { ok: true, node: 'a', paths: ['src/a.js', 'test/a2.test.js'] }, 'an edit and a new test, at once');
  assert.equal(shape(['README.md']).code, 'ci_correction_out_of_scope', 'an existing file outside every write set');
  assert.equal(shape(['src/a.js', 'README.md']).code, 'ci_correction_out_of_scope');
  assert.deepEqual(shape(['.github/workflows/lint.yml']), { ok: true, node: 'w', paths: ['.github/workflows/lint.yml'] }, 'an approved CI file stays approved');
  for (const p of ['.github/workflows/ci.yml', '.GITHUB/workflows/ci.yml', '.GitLab-CI.yml', '.circleci/config.yml', 'jenkinsfile', 'Azure-Pipelines.yml'])
    assert.equal(shape([p]).code, 'ci_correction_protected_path', p);
  assert.equal(shape(['.github/workflows/x.yml'], { ...S, deviations: [{ added: ['.github/workflows/x.yml'] }], nodes: { ...S.nodes, a: { writes: [...S.nodes.a.writes, '.github/workflows/x.yml'] } } }).code,
    'ci_correction_protected_path', 'a CI file a deviation added is not approved');
  assert.equal(shape(['src/a.js', 'src/b/x.js']).code, 'ci_correction_unsupported', 'two nodes');
  const R = { nodes: { a: { writes: ['spec/a.test.js', 'src/a.js'], redSpecs: [{ file: 'spec/a.test.js', name: 'x' }] }, d: { writes: ['specs'], redSpecs: [{ file: 'specs', name: 'dir' }] } } };
  assert.equal(shape(['spec/a.test.js'], R).code, 'ci_correction_red_spec');
  assert.equal(shape(['specs/b.test.js'], R).code, 'ci_correction_red_spec', 'a file inside a RED spec directory');
  assert.equal(shape(['spec/a.test.js'], { ...R, succession: { g: 0 } }).ok, true, 'a succession run re-establishes RED in the base tree');
  assert.equal(isCiDefinition('src/.github/x'), false);
});

test('failure identity: the failing checks and failed steps, never the wording; the same failure when the checks (and the steps both captured) intersect; the evidence key binds the captured attempt', () => {
  const ev = (failed, jobs = [], extra = {}) => ({ result: { ci_evidence: { failed, jobs, ...extra } } });
  const a = failureIdentity(ev(['test', 'lint'], [{ name: 'test', failed_steps: ['unit'] }]));
  assert.deepEqual(a, { checks: ['lint', 'test'], steps: ['test:unit'] });
  assert.equal(sameFailure(a, failureIdentity(ev(['test'], [{ name: 'test', failed_steps: ['unit'] }]))), true);
  assert.equal(sameFailure(a, failureIdentity(ev(['test'], [{ name: 'test', failed_steps: ['e2e'] }]))), false, 'same check, another failing step');
  assert.equal(sameFailure(a, failureIdentity(ev(['build']))), false);
  assert.equal(sameFailure(a, failureIdentity(ev(['lint']))), true, 'no steps captured: the checks decide');
  assert.deepEqual(failedOf({ result: { failures: [{ code: 'ci_failed', detail: 'test, lint' }] } }), ['lint', 'test']);
  const k1 = evidenceKey(ev(['test'], [{ id: 1 }], { checks: [{ id: 501 }], run_attempts: [{ id: 9, attempt: 1 }] }));
  assert.equal(k1, evidenceKey(ev(['test'], [{ id: 1 }], { checks: [{ id: 501 }], run_attempts: [{ id: 9, attempt: 1 }] })));
  assert.notEqual(k1, evidenceKey(ev(['test'], [{ id: 2 }], { checks: [{ id: 504 }], run_attempts: [{ id: 9, attempt: 2 }] })), 'a new attempt is new evidence');
  const same = ev(['test'], [{ id: 1 }], { checks: [{ id: 501 }], run_attempts: [{ id: 9, attempt: 1 }] });
  assert.notEqual(evidenceKey(same, { annotations: ['expected 2, got 1'], logs: [] }), evidenceKey(same, { annotations: ['expected 3, got 1'], logs: [] }), 'the same ids with other content shown to the diagnosis are other evidence');
  assert.equal(deviationIdOf(HEAD), 'ci-aaaaaaaaaaaa');
});

const job = (id, run, attempt, conclusion, steps, runner = 'r1') => ({ id, run_id: run, run_attempt: attempt, status: 'completed', conclusion, runner_name: runner, steps,
  check_run_url: `https://api.github.com/repos/o/r/check-runs/${id}` });
function capture(t, jobs) {
  const dir = tmp(t);
  mkdirSync(join(dir, 'jobs'), { recursive: true });
  for (const [k, list] of Object.entries(jobs)) writeFileSync(join(dir, 'jobs', `run-${k}.jsonl`), [{ total_count: list.length }, ...list].map((x) => JSON.stringify(x)).join('\n') + '\n');
  return dir;
}

test('ciEvidence: not_started only on positive evidence for EVERY red item; re-request targets are exactly those runs and attempts; the latest attempt decides; failed log tails are captured', (t) => {
  const ran = [{ name: 'test', conclusion: 'failure' }], none = [];
  const gh = (args) => (args[1].endsWith('/77/logs') ? { status: 0, stdout: 'x'.repeat(20000) + 'END' } : { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' });
  const red = (checks, runs = []) => ({ failed: [...checks.map((c) => c.name), ...runs.map((r) => `workflow:${r.name}`)], red: { checks, runs } });
  const silent = capture(t, { '9-1': [job(76, 9, 1, 'failure', none, '')], '8-1': [job(78, 8, 1, 'failure', ran)] }); // run 8: another run's executed failure, superseded (not red)
  const s = ciEvidence(gh, 'o/r', silent, red([{ id: 76, name: 'build' }]));
  assert.deepEqual([s.not_started, s.rerun_targets], [true, [{ id: 9, attempt: 1 }]], 'only the never-started run is a target');
  const executed = capture(t, { '9-1': [job(77, 9, 1, 'failure', ran)] });
  const e = ciEvidence(gh, 'o/r', executed, red([{ id: 77, name: 'test' }]));
  assert.deepEqual([e.not_started, e.rerun_targets, e.runs, e.jobs[0].failed_steps, e.checks], [false, [], [9], ['test'], [{ name: 'test', id: 77 }]]);
  assert.ok(readFileSync(e.logs[0], 'utf8').endsWith('END') && readFileSync(e.logs[0], 'utf8').length === 16 * 1024, 'the tail, bounded');
  const mixed = capture(t, { '9-1': [job(76, 9, 1, 'failure', none, '')], '8-1': [job(78, 8, 1, 'failure', ran)] });
  assert.equal(ciEvidence(gh, 'o/r', mixed, red([{ id: 76, name: 'build' }, { id: 78, name: 'test' }])).not_started, false, 'one executed failure: not transient');
  assert.equal(ciEvidence(gh, 'o/r', capture(t, {}), red([{ id: 79, name: 'status-only' }])).not_started, false, 'a check with no job is no evidence');
  const startup = ciEvidence(gh, 'o/r', capture(t, {}), red([], [{ id: 5, name: 'ci', run_attempt: 2 }]));
  assert.deepEqual([startup.not_started, startup.rerun_targets], [true, [{ id: 5, attempt: 2 }]], 'a red run that created no job (startup_failure)');
  const later = capture(t, { '9-1': [job(76, 9, 1, 'failure', none, '')], '9-2': [job(80, 9, 2, 'failure', ran)] });
  assert.equal(ciEvidence(gh, 'o/r', later, red([{ id: 80, name: 'build' }])).not_started, false, 'the latest attempt executed');
  const unreadable = ciEvidence(gh, 'o/r', capture(t, { '9-1': [job(81, 9, 1, 'failure', ran)] }), red([{ id: 81, name: 'test' }]));
  assert.match(readFileSync(unreadable.logs[0], 'utf8'), /log unreadable: gh: Not Found/);
});

test('runRerun: each run re-read right before its own marker and POST (one that moved on is skipped); requested / refused / unconfirmed; a child killed between POSTs leaves the unsent runs not_sent', async (t) => {
  const dir = tmp(t), file = join(dir, 'in.json');
  const input = { schema: INPUT_SCHEMA, mode: 'rerun', repo: 'o/r', head_sha: HEAD, runs: [{ id: 9, attempt: 1 }, { id: 10, attempt: 1 }] };
  writeFileSync(file, JSON.stringify(input));
  const runs = { 9: { id: 9, head_sha: HEAD, status: 'completed', conclusion: 'failure', run_attempt: 1 }, 10: { id: 10, head_sha: HEAD, status: 'completed', conclusion: 'startup_failure' } };
  const sent = [];
  const jobsOf = { 9: [{ id: 91, run_id: 9, status: 'completed', conclusion: 'failure', steps: [] }], 10: [] };
  const fake = (post, over = {}) => (args) => {
    if (args.includes('POST')) { const id = Number(/runs\/(\d+)\/rerun/.exec(args.at(-1))[1]); sent.push(id); assert.ok(existsSync(rerunMarker(file, id)), 'the run\'s marker exists before its POST'); return post(id); }
    const jm = /runs\/(\d+)\/attempts\/\d+\/jobs/.exec(args.at(-1));
    if (jm) { const list = over.jobs?.[jm[1]] ?? jobsOf[jm[1]]; return { status: 0, stdout: JSON.stringify(args.includes('--slurp') ? [{ total_count: list.length, jobs: list }] : { total_count: list.length, jobs: list }), stderr: '' }; }
    const id = Number(/runs\/(\d+)$/.exec(args.at(-1))[1]);
    return { status: 0, stdout: JSON.stringify({ ...runs[id], ...over[id] }), stderr: '' };
  };
  const run = async (post, over, inp = input) => { for (const id of [9, 10]) rmSync(rerunMarker(file, id), { force: true }); sent.length = 0; return runRerun(inp, file, { gh: fake(post, over) }); };
  assert.deepEqual(await run(() => ({ status: 0 })).then((r) => [r.outcome, r.runs]), ['requested', [{ run: 9, outcome: 'requested' }, { run: 10, outcome: 'requested' }]]);
  assert.deepEqual(sent, [9, 10]);
  assert.equal((await run(() => ({ status: 1, stderr: 'gh: cannot be rerun (HTTP 403)' }))).outcome, 'refused');
  assert.equal((await run(() => ({ status: 1, stderr: 'gh: API rate limit exceeded (HTTP 403)' }))).outcome, 'unconfirmed', 'a rate limit is not a definite refusal');
  assert.equal((await run(() => ({ status: null, timedOut: true }))).outcome, 'unconfirmed');
  const moved = await run(() => ({ status: 0 }), { 9: { run_attempt: 2, status: 'in_progress', conclusion: null } });
  assert.deepEqual([moved.runs[0].outcome, sent], ['skipped', [10]], 'a run that moved on since the capture is never re-requested');
  const executed = await run(() => ({ status: 0 }), { jobs: { 9: [{ id: 92, name: 'test', run_id: 9, status: 'completed', conclusion: 'failure', steps: [{ name: 'test', conclusion: 'failure' }] }] } });
  assert.deepEqual([executed.runs[0].outcome, sent], ['skipped', [10]], 'a run with a job that executed and failed is never re-requested');
  const bad = await run(() => ({ status: 0 }), {}, { ...input, runs: [9] });
  assert.deepEqual([bad.outcome, sent.length], ['refused', 0], 'the input names runs with their attempts');
  // a child killed after run 9's marker (its POST may have gone) and before run 10's: per run, never all `requested`
  for (const id of [9, 10]) rmSync(rerunMarker(file, id), { force: true });
  writeFileSync(rerunMarker(file, 9), 'acting\n');
  assert.deepEqual([rerunSettled(file).outcome, rerunSettled(file).runs], ['unconfirmed', [{ run: 9, outcome: 'unconfirmed' }, { run: 10, outcome: 'not_sent' }]]);
  rmSync(rerunMarker(file, 9), { force: true });
  assert.deepEqual([rerunSettled(file).outcome, rerunSettled(file).acted], ['nothing_ran', false], 'killed before any POST');
});

test('ciRecover: a correction whose path another ticket holds is parked (reservation, as the supervisor\'s own deviations), nothing recorded; once free it is recorded and the paths join this ticket\'s owns', async (t) => {
  const dir = tmp(t), H = 'b'.repeat(40);
  const ev = { op_id: 'ev1', files: { input: join(dir, 'in.json') }, result: { failures: [{ code: 'ci_failed', kind: 'hard', detail: 'test' }], ci_evidence: { failed: ['test'], jobs: [], not_started: false } } };
  const gen = `h${H}.e${evidenceKey(ev)}`, did = opId('r', 'T1', DIAGNOSE_OP, gen);
  const doc = { ops: { [did]: { op_id: did, ticket: 'T1', op: DIAGNOSE_OP, gen, state: 'recorded', result: { outcome: 'ran', at: 0 }, head: H,
    diagnosis: { class: 'implementation', cause: 'c', evidence: ['e'], paths: ['src/a.js'], brief: 'fix' } } }, blocked: {} };
  const J = { doc, op: (id) => doc.ops[id] ?? null, commit: async () => {}, block: async (k, code) => { doc.blocked[k] = { code }; return doc.blocked[k]; },
    intent: async (rec) => (doc.ops[rec.op_id] ??= { ...rec, state: 'intent' }), move: async (id, to, f) => Object.assign(doc.ops[id], f, { state: to }), update: async (id, f) => Object.assign(doc.ops[id], f) };
  let holder = 'T2';
  const deviated = [], owns = [];
  const ctx = { repo: () => 'r', manifest: { wave_id: 'W' }, providerWait: () => null, agentJson: () => null, reservedBy: (k, paths) => (holder && paths.includes('src/a.js') ? holder : null),
    addOwns: (k, paths) => owns.push([k, paths]), deps: { now: () => 1, runDir: () => dir, deviate: async (tk, input) => { deviated.push(input); return { code: 'deviation_recorded' }; } } };
  const S = { plan_digest: 'sha256:x', nodes: { a: { writes: ['src/a.js'] } } };
  const pub = { head_sha: H, repo: 'o/r', number: 1, base: 'main' };
  const t1 = { key: 'T1', run_id: 'run-1', worktree: dir };
  const held = await ciRecover(J, ctx, t1, S, pub, ev, { recheck: async () => ({}), rerun: async () => ({}) });
  assert.deepEqual([held.parked, held.by, deviated.length, Object.values(doc.ops).some((o) => o.op === CORRECT_OP)], ['held_reservation', 'T2', 0, false]);
  holder = null;
  const done = await ciRecover(J, ctx, t1, S, pub, ev, { recheck: async () => ({}), rerun: async () => ({}) });
  assert.deepEqual([done.ci_corrected, deviated[0].paths, owns], [deviationIdOf(H), ['src/a.js'], [['T1', ['src/a.js']]]]);
});
