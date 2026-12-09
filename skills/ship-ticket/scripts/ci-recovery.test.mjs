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
import { spawnSync } from 'node:child_process';
import { readDiagnosis, correctionShape, isCiDefinition, failedOf, deviationIdOf, evidenceKey, materialOf, headPaths, ciRecover, DIAGNOSE_OP, CORRECT_OP } from './ci-recovery.mjs';
import { ciEvidence, runRerun, rerunSettled, rerunMarker, INPUT_SCHEMA } from './merge-ops.mjs';
import { opId } from './supervisor-journal.mjs';

const tmp = (t) => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'ci-rec-'))); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const HEAD = 'a'.repeat(40);

test('readDiagnosis: one of four classes; a correction needs evidence, a brief and exact paths, and answers the recurrence judgment (repeats a shown identity with same_approach, or distinct); a missing or unknown answer is unreadable; a defect is named by a stable field code', () => {
  const ok = { class: 'implementation', cause: 'c', evidence: ['line'], paths: ['src/a.js'], brief: 'fix' };
  assert.deepEqual(readDiagnosis(ok), { ok: true, d: { ...ok, rca: null } }, 'no candidate: nothing to repeat');
  assert.equal(readDiagnosis({ class: 'external', cause: 'registry down' }, { identities: ['ci-1'] }).ok, true, 'external needs no paths and no identity answer');
  const ids = { identities: ['ci-111111111111'] };
  for (const [bad, code, opts] of [[{ ...ok, class: 'flaky' }, 'class'], [{ ...ok, cause: ' ' }, 'cause'], [{ ...ok, evidence: [] }, 'evidence'],
    [{ ...ok, brief: '' }, 'brief'], [{ ...ok, paths: [] }, 'paths'], [{ ...ok, paths: ['src/*.js'] }, 'paths'], [{ ...ok, paths: ['../x'] }, 'paths'],
    [{ ...ok, paths: ['/etc/x'] }, 'paths'], [null, 'reply'], ['text', 'reply'],
    [ok, 'identity', ids], [{ ...ok, repeats: 'ci-999999999999', same_approach: true }, 'identity', ids], [{ ...ok, repeats: 'ci-111111111111', distinct: true, same_approach: true }, 'identity', ids],
    [{ ...ok, repeats: 'ci-111111111111' }, 'same_approach', ids], [{ ...ok, repeats: 'ci-111111111111', same_approach: true }, 'identity']]) {
    const r = readDiagnosis(bad, opts);
    assert.deepEqual([r.ok, r.code], [false, code], JSON.stringify(bad));
  }
  assert.deepEqual(readDiagnosis({ ...ok, repeats: 'ci-111111111111', same_approach: false }, ids).d, { ...ok, repeats: 'ci-111111111111', same_approach: false, rca: null });
  assert.equal(readDiagnosis({ ...ok, distinct: true }, ids).ok, true);
  const rca = { why_earlier_failed: 'w', changed_approach: 'c' };
  assert.deepEqual(readDiagnosis({ ...ok, rca }).d.rca, rca);
  assert.equal(readDiagnosis({ ...ok, rca: { why_earlier_failed: 'w' } }).d.rca, null, 'no changed approach: none');
});

test('material: annotations as path:line: message and the captured failed log tails, as written; the evidence key binds the captured attempt and the content shown', (t) => {
  const dir = tmp(t), input = join(dir, 'in.json');
  mkdirSync(join(`${input}.ci`, 'annotations'), { recursive: true }); mkdirSync(join(`${input}.ci`, 'logs'), { recursive: true });
  writeFileSync(join(`${input}.ci`, 'annotations', '501.jsonl'), JSON.stringify({ path: 'a.txt', start_line: 3, message: 'expected 2, got 1' }) + '\n');
  const log = join(`${input}.ci`, 'logs', '77.txt');
  writeFileSync(log, 'not ok 1 - adds the second item\n');
  const m = materialOf({ files: { input }, result: { ci_evidence: { failed: ['test'], logs: [log] } } });
  assert.deepEqual(m, { annotations: ['a.txt:3: expected 2, got 1'], logs: [{ name: '77.txt', text: 'not ok 1 - adds the second item\n' }] }, 'the log named by its basename (the job id)');
  const e = (over = {}) => ({ result: { ci_evidence: { failed: ['test'], jobs: [{ id: 1 }], checks: [{ id: 501 }], run_attempts: [{ id: 9, attempt: 1 }], ...over } } });
  const k1 = evidenceKey(e(), { annotations: [], logs: [] });
  assert.equal(k1, evidenceKey(e(), { annotations: [], logs: [] }));
  assert.notEqual(k1, evidenceKey(e({ run_attempts: [{ id: 9, attempt: 2 }] }), { annotations: [], logs: [] }), 'a new attempt is new evidence');
  assert.notEqual(evidenceKey(e(), { annotations: ['expected 2, got 1'], logs: [] }), evidenceKey(e(), { annotations: ['expected 3, got 1'], logs: [] }), 'the same ids with other content shown are other evidence');
  assert.deepEqual(failedOf({ result: { failures: [{ code: 'ci_failed', detail: 'test, lint' }] } }), ['lint', 'test']);
  assert.equal(deviationIdOf(HEAD), 'ci-aaaaaaaaaaaa');
});

test('correctionShape: the diagnosis\' exact paths; ownership is the engine\'s (a directory covers its files, a deviation-added path only itself); CI definitions (any case) only inside the approved write set; an existing file outside it is refused, a new one added, an unreadable tree waits; RED specs are the owner\'s on a default run; one node', () => {
  const S = { nodes: { a: { writes: ['src/a.js', 'test/a.test.js'] }, b: { writes: ['src/b'] }, w: { writes: ['.github/workflows/lint.yml'] } } };
  const there = new Set(['src/a.js', 'test/a.test.js', 'src/b/x.js', 'README.md', '.github/workflows/ci.yml']);
  const shape = (paths, s = S, exists = (p) => there.has(p)) => correctionShape(s, paths, { exists });
  assert.deepEqual(shape(['src/a.js', 'test/a.test.js']), { ok: true, node: 'a', paths: ['src/a.js', 'test/a.test.js'] }, 'exact paths, never the node\'s whole set');
  assert.deepEqual(shape(['src/b/x.js']), { ok: true, node: 'b', paths: ['src/b/x.js'] }, 'a directory write covers its files');
  assert.deepEqual(shape(['src/new.js']), { ok: true, node: 'a', paths: ['src/new.js'] }, 'a genuinely new file');
  assert.deepEqual(shape(['src/a.js', 'test/a2.test.js']), { ok: true, node: 'a', paths: ['src/a.js', 'test/a2.test.js'] }, 'an edit and a new test, at once');
  assert.equal(shape(['README.md']).code, 'ci_correction_out_of_scope', 'an existing file outside every write set');
  assert.equal(shape(['src/a.js', 'README.md']).code, 'ci_correction_out_of_scope');
  assert.deepEqual([shape(['src/new.js'], S, () => null).code, shape(['src/new.js'], S, () => null).wait], ['ci_head_tree_unreadable', true], 'a tree that cannot be read is never "new"');
  assert.equal(shape(['src/a.js'], S, () => null).ok, true, 'an owned path needs no tree read');
  // a deviation-added path is owned exactly: a file under it is outside every write set
  const D = { nodes: { a: { writes: ['src/a.js', 'gen/out'] } }, deviations: [{ added: ['gen/out'] }] };
  assert.equal(shape(['gen/out/x.js'], D, () => true).code, 'ci_correction_out_of_scope');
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

test('headPaths: existence is read from the head COMMIT\'s tree (an ignored or untracked file of the work tree is absent); a failed read is null, never "absent"', (t) => {
  const dir = tmp(t);
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q'); mkdirSync(join(dir, 'src')); writeFileSync(join(dir, 'src', 'a.js'), 'a'); writeFileSync(join(dir, '.gitignore'), 'ignored.js\n');
  g('add', '.'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'x');
  const H = g('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'ignored.js'), 'i'); writeFileSync(join(dir, 'untracked.js'), 'u');
  assert.deepEqual([...headPaths(dir, H, ['src/a.js', 'ignored.js', 'untracked.js', 'src/new.js', '*.js'])], ['src/a.js'], 'a pathspec is literal: * matches nothing');
  assert.deepEqual([...headPaths(dir, H, ['SRC/A.js', 'src/A.JS'])], ['SRC/A.js', 'src/A.JS'], 'a path differing only in letter case from a file of the head is that file, never new (read from the object store, whatever the file system)');
  writeFileSync(join(dir, 'src', 'Σ.js'), 's'); g('add', '.'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'y');
  assert.deepEqual([...headPaths(dir, g('rev-parse', 'HEAD'), ['src/ς.js'])], ['src/ς.js'], 'letters one case-folding checkout treats as the same');
  assert.deepEqual([...headPaths(dir, g('rev-parse', 'HEAD'), ['SRC/Σ.JS'])], ['SRC/Σ.JS']);
  writeFileSync(join(dir, 'src', 'pass.js'), 'p'); g('add', '.'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'z');
  assert.deepEqual([...headPaths(dir, g('rev-parse', 'HEAD'), ['src/paẞ.js'])], ['src/paẞ.js']);
  assert.equal(headPaths(dir, 'f'.repeat(40), ['src/a.js']), null);
  assert.equal(headPaths(join(dir, 'nope'), H, ['src/a.js']), null);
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
  const startup = ciEvidence(gh, 'o/r', capture(t, { '5-2': [] }), red([], [{ id: 5, name: 'ci', run_attempt: 2 }]));
  assert.deepEqual([startup.not_started, startup.rerun_targets], [true, [{ id: 5, attempt: 2 }]], 'a red run whose captured job list is empty (startup_failure)');
  assert.equal(ciEvidence(gh, 'o/r', capture(t, {}), red([], [{ id: 5, name: 'ci', run_attempt: 2 }])).not_started, false, 'no captured job list for that attempt is no evidence');
  assert.equal(ciEvidence(gh, 'o/r', capture(t, { '9-1': [{ ...job(83, 9, 1, 'failure', none, ''), runner_id: 7 }] }), red([{ id: 83, name: 'build' }])).not_started, false, 'a job assigned a runner (runner_id) started');
  // a job whose steps were not read proves nothing: missing steps are never "no step executed"
  const { steps: _s, ...unread } = job(82, 9, 1, 'failure', none, '');
  assert.equal(ciEvidence(gh, 'o/r', capture(t, { '9-1': [unread] }), red([{ id: 82, name: 'build' }])).not_started, false, 'a check whose job has no steps array');
  assert.equal(ciEvidence(gh, 'o/r', capture(t, { '9-1': [unread] }), red([], [{ id: 9, name: 'ci', run_attempt: 1 }])).not_started, false, 'a run whose only job has no steps array');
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
  // positive evidence only: a job whose steps are missing, or one that got a runner, is not proven never started
  const unread = await run(() => ({ status: 0 }), { jobs: { 9: [{ id: 93, name: 'build', run_id: 9, status: 'completed', conclusion: 'failure' }] } });
  assert.deepEqual([unread.runs[0].outcome, sent], ['skipped', [10]], 'missing steps are no proof');
  const runner = await run(() => ({ status: 0 }), { jobs: { 9: [{ id: 94, name: 'build', run_id: 9, status: 'completed', conclusion: 'failure', runner_name: 'r1', steps: [] }] } });
  assert.deepEqual([runner.runs[0].outcome, sent], ['skipped', [10]], 'a job a runner picked up started');
  const assigned = await run(() => ({ status: 0 }), { jobs: { 9: [{ id: 95, name: 'build', run_id: 9, status: 'completed', conclusion: 'failure', runner_name: '', runner_id: 7, steps: [] }] } });
  assert.deepEqual([assigned.runs[0].outcome, sent], ['skipped', [10]], 'a job with a runner id was assigned a runner: it is not "never started"');
  // an attempt with more jobs than the page returned (total_count): the unseen jobs prove nothing, never re-requested
  const partial = (args) => { const jm = /runs\/9\/attempts\/\d+\/jobs/.exec(args.at(-1));
    return jm ? { status: 0, stdout: JSON.stringify([{ total_count: 150, jobs: jobsOf[9] }]), stderr: '' } : fake(() => ({ status: 0 }))(args); };
  for (const id of [9, 10]) rmSync(rerunMarker(file, id), { force: true }); sent.length = 0;
  const part = await runRerun(input, file, { gh: (args) => (args.includes('POST') ? fake(() => ({ status: 0 }))(args) : partial(args)) });
  assert.deepEqual([part.runs[0].outcome, sent], ['skipped', [10]], 'a partial job list is never proof that the attempt never started');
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
  const ctx = { repo: () => 'r', manifest: { wave_id: 'W' }, providerWait: () => null, agentJson: () => null, agentFailed: () => false, reservedBy: (k, paths) => (holder && paths.includes('src/a.js') ? holder : null),
    addOwns: (k, paths) => owns.push([k, paths]), deps: { now: () => 1, runDir: () => dir, deviate: async (tk, input) => { deviated.push(input); return { code: 'deviation_recorded' }; } } };
  const S = { plan_digest: 'sha256:x', nodes: { a: { writes: ['src/a.js'] } } };
  const pub = { head_sha: H, repo: 'o/r', number: 1, base: 'main' };
  const t1 = { key: 'T1', run_id: 'run-1', worktree: dir };
  // ASTF-171: an engine CRASH on the deviate is not a refusal: it surfaces as a Factory fault, the call stays unsettled, nothing is Blocked
  holder = null;
  const real = ctx.deps.deviate;
  ctx.deps.deviate = async () => { throw Object.assign(new Error('boom'), { fault: true }); };
  await assert.rejects(ciRecover(J, ctx, t1, S, pub, ev, { recheck: async () => ({}), rerun: async () => ({}) }), /boom/);
  assert.deepEqual([Object.values(doc.ops).find((o) => o.op === CORRECT_OP)?.state, doc.blocked.T1], ['intent', undefined]);
  delete doc.ops[opId('r', 'T1', CORRECT_OP, `h${H}`)];
  ctx.deps.deviate = real; holder = 'T2';
  const held = await ciRecover(J, ctx, t1, S, pub, ev, { recheck: async () => ({}), rerun: async () => ({}) });
  assert.deepEqual([held.parked, held.by, deviated.length, Object.values(doc.ops).some((o) => o.op === CORRECT_OP)], ['held_reservation', 'T2', 0, false]);
  holder = null;
  const done = await ciRecover(J, ctx, t1, S, pub, ev, { recheck: async () => ({}), rerun: async () => ({}) });
  assert.deepEqual([done.ci_corrected, deviated[0].paths, owns], [deviationIdOf(H), ['src/a.js'], [['T1', ['src/a.js']]]]);
});

/**
 * A unit journal and supervisor context for ciRecover: each `red(head, log, failed)` is a red head of checks `failed` whose failed log is `log`; `answer(reply)`
 * records the live diagnosis with that reply. The k-th correction is recorded by ciRecover itself (the engine call is faked).
 */
function unit(t, { nodes = { a: { writes: ['a.txt'] } } } = {}) {
  const dir = tmp(t), doc = { ops: {}, blocked: {} }, deviated = [], routed = [];
  const J = { doc, op: (id) => doc.ops[id] ?? null, commit: async () => {}, block: async (k, code, reason) => { doc.blocked[k] = { code, reason }; return doc.blocked[k]; },
    intent: async (rec) => (doc.ops[rec.op_id] ??= { ...rec, state: 'intent' }), move: async (id, to, f) => Object.assign(doc.ops[id], f, { state: to }), update: async (id, f) => Object.assign(doc.ops[id], f) };
  const ctx = { repo: () => 'r', manifest: { wave_id: 'W' }, providerWait: () => null, agentBound: 1, reservedBy: () => null, addOwns: () => {},
    agentJson: (o) => o.reply ?? null, agentFailed: (o) => o.result?.outcome !== 'ran' || o.envelope_error === true,
    strongRoute: (S, failed) => { routed.push(failed.map((o) => o.op_id)); return { route: { provider: 'claude', modelMap: {} } }; },
    launch: async (J_, c, tk, spec) => { const id = opId('r', tk.key, spec.op, spec.gen); doc.ops[id] = { op_id: id, ticket: tk.key, op: spec.op, gen: spec.gen, state: 'intent', prompt: spec.prompt, ...spec.record }; return id; },
    deps: { now: () => 1, runDir: () => dir, deviate: async (tk, input) => { deviated.push(input); return { code: 'deviation_recorded' }; } } };
  const S = { plan_digest: 'sha256:x', nodes };
  const tk = { key: 'T1', run_id: 'run-1', worktree: dir };
  let n = 0;
  const red = (head, log, failed = ['test']) => {
    const input = join(dir, `ev${++n}.json`), file = join(`${input}.ci`, 'logs', `${n}.txt`);
    mkdirSync(join(`${input}.ci`, 'logs'), { recursive: true }); writeFileSync(file, log);
    return { op_id: `ev${n}`, files: { input }, result: { failures: [{ code: 'ci_failed', kind: 'hard', detail: failed.join(', ') }], ci_evidence: { failed, jobs: [{ id: n }], logs: [file], not_started: false } } };
  };
  const step = (head, ev) => ciRecover(J, ctx, tk, S, { head_sha: head, repo: 'o/r', number: 7, base: 'main' }, ev, { recheck: async () => ({ rechecked: true }), rerun: async () => ({}) });
  const live = () => Object.values(doc.ops).filter((o) => o.op === DIAGNOSE_OP).at(-1);
  const answer = (reply, extra = {}) => Object.assign(live(), { state: 'recorded', result: { outcome: 'ran', at: 0 }, reply, ...extra });
  /** One red head through to its outcome: diagnosis launched, answered with `reply`, then the correction (or a refusal). */
  const correct = async (head, log, reply, failed) => { const ev = red(head, log, failed); const first = await step(head, ev); if (!first.ci_diagnosis) return { first }; answer(reply); return { first, out: await step(head, ev), diag: live() }; };
  return { doc, deviated, routed, red, step, answer, live, correct, set newRun(v) { ctx.deps.newRun = v; } };
}
const H = (k) => String(k).repeat(40).slice(0, 40);
const fix = (over = {}) => ({ class: 'implementation', cause: 'the adder is off by one', evidence: ['e'], paths: ['a.txt'], brief: 'make add() count the second item', ...over });
const RCA = { why_earlier_failed: 'both patched the symptom', changed_approach: 'compute the count from the input' };
const LOG = 'not ok 1 - adds the second item\n  AssertionError: expected 2, got 1\n';
const rep = (identity, same_approach, over = {}) => fix({ repeats: identity, same_approach, ...over });

test('recurrence by identity (the engine\'s repeats/distinct convention): the candidates are all earlier CORRECTED attempts; a repeat keeps the identity whatever the log now shows, a distinct answer starts at 1 even on the same log; the 3rd occurrence of one approach needs the RCA; a changed approach starts a new run; a repeat after the RCA correction parks (ASTF-215: never a Block)', async (t) => {
  const u = unit(t);
  const a = await u.correct(H(1), LOG, fix());
  assert.deepEqual([a.diag.identity, a.diag.occurrence, a.diag.run, a.out.ci_corrected], ['ci-111111111111', 1, 1, 'ci-111111111111']);
  assert.match(a.diag.prompt, /no earlier corrected failure:/);
  // 2nd: the earlier line is GONE from the log (reworded failure output) but the diagnosis says it repeats: still counted
  const b = await u.correct(H(2), 'not ok 1 - add() returned one item\n', rep('ci-111111111111', true, { cause: 'an off-by-one in add(), worded otherwise' }));
  assert.deepEqual([b.diag.identity, b.diag.occurrence, b.diag.run, b.diag.candidates], ['ci-111111111111', 2, 2, ['ci-111111111111']], 'the same identity, never reset by wording');
  assert.match(b.diag.prompt, /"identity":"ci-111111111111".*"approach":"make add\(\) count the second item"/, 'the candidate is shown with its cause and approach (from its record)');
  // 3rd with the same approach: the RCA is owed; none names a changed approach: no progress
  const c1 = u.red(H(3), LOG);
  await u.step(H(3), c1);
  u.answer(rep('ci-111111111111', true));
  assert.deepEqual([(await u.step(H(3), c1)).parked, u.live().run, u.doc.blocked.T1], ['ci_recovery_no_progress', 3, undefined], 'the 3rd without a changed approach parks, never a journal Block');
  // the same 3rd with an RCA is corrected, and the RCA rides in the deviation
  const v = unit(t);
  await v.correct(H(1), LOG, fix());
  await v.correct(H(2), LOG, rep('ci-111111111111', true));
  const c = await v.correct(H(3), LOG, rep('ci-111111111111', true, { rca: RCA }));
  assert.deepEqual([c.diag.occurrence, c.out.ci_corrected, v.deviated[2].rca?.remedy], [3, 'ci-333333333333', RCA.changed_approach]);
  // the same log but judged a DISTINCT failure: a new identity from occurrence 1, no RCA carried
  const d = await v.correct(H(4), LOG, fix({ distinct: true, rca: RCA }));
  assert.deepEqual([d.diag.identity, d.diag.occurrence, d.out.ci_corrected, v.deviated[3].rca], ['ci-444444444444', 1, 'ci-444444444444', undefined]);
  // a repeat of the identity whose RCA correction was made: parked, whatever the approach
  const e1 = v.red(H(5), LOG);
  await v.step(H(5), e1);
  v.answer(rep('ci-111111111111', false));
  const e = await v.step(H(5), e1);
  assert.deepEqual([e.parked, v.doc.blocked.T1], ['ci_recovery_no_progress', undefined]);
  assert.match(e.reason, /ci-111111111111 recurred after its root-cause correction/);
  v.newRun = true; // the operator's entry: the exact head's CI is read again, never decided from the cached red evidence
  assert.deepEqual(await v.step(H(5), e1), { ci_recheck: 'resume', rechecked: true });
  v.newRun = false;
  assert.equal((await v.step(H(5), e1)).parked, 'ci_recovery_no_progress', 'a later tick parks on the same evidence again');
  // a changed approach (same_approach: false) starts a new run of one approach (the engine's findingRecurrence), the identity keeps counting
  const w = unit(t);
  await w.correct(H(1), LOG, fix());
  await w.correct(H(2), LOG, rep('ci-111111111111', true));
  const f = await w.correct(H(3), LOG, rep('ci-111111111111', false));
  assert.deepEqual([f.diag.occurrence, f.diag.run, f.out.ci_corrected, w.deviated[2].rca], [3, 1, 'ci-333333333333', undefined]);
  // the same defect surfacing through ANOTHER check is still offered and counted: its third occurrence of one approach owes the RCA
  await w.correct(H(4), LOG, rep('ci-111111111111', true));
  const g = await w.correct(H(5), 'TypeError: header is undefined\n', rep('ci-111111111111', true, { rca: RCA }), ['lint']);
  assert.deepEqual([g.diag.identity, g.diag.occurrence, g.diag.run, w.deviated.at(-1).rca?.remedy], ['ci-111111111111', 5, 3, RCA.changed_approach]);
});

test('diagnosis replies: a provider error envelope (exit 0) is a provider failure (the route cools, an alternate is launched), never an unreadable reply; an unreadable reply is retried; the same FIELD defect twice parks (never a Block; the next operator run asks again) whatever its wording, different fields keep being retried; replies without a recorded field code never compare equal', async (t) => {
  const u = unit(t);
  await u.correct(H(9), LOG, fix()); // a corrected earlier attempt: the next red of `test` must answer the identity judgment
  const ev = u.red(H(1), LOG);
  await u.step(H(1), ev);
  u.answer(null, { envelope_error: true });
  const failed = u.live().op_id;
  const again = await u.step(H(1), ev);
  assert.ok(again.ci_diagnosis, JSON.stringify(again));
  assert.deepEqual([u.doc.ops[failed].unreadable, u.routed.at(-1)], [undefined, [failed]], 'not read as a reply; fed to the route choice as a failure');
  u.answer(fix()); // no identity answer
  await u.step(H(1), ev);
  u.answer(fix({ distinct: true, paths: ['../a'] })); // another field
  await u.step(H(1), ev);
  assert.deepEqual(Object.values(u.doc.ops).filter((o) => o.unreadable_code).map((o) => o.unreadable_code), ['identity', 'paths']);
  assert.deepEqual(u.doc.blocked, {});
  u.answer(rep('ci-unknown', true)); // the identity field again, in other words
  const b = await u.step(H(1), ev);
  assert.deepEqual([b.parked, u.doc.blocked], ['ci_diagnosis_unreadable', {}]);
  u.newRun = true; // ASTF-215: the operator's entry (`run`) asks once more
  assert.ok((await u.step(H(1), ev)).ci_diagnosis, 'asked again on the next run');
  // older records: an unreadable reply recorded without a field code, twice, beside a provider failure, is retried, never Blocked
  const o = unit(t);
  const ev2 = o.red(H(2), LOG);
  await o.step(H(2), ev2);
  o.answer(null, { envelope_error: true });
  await o.step(H(2), ev2);
  for (let i = 0; i < 2; i++) { o.answer(null, { unreadable: 'the reply is not a JSON object' }); assert.ok((await o.step(H(2), ev2)).ci_diagnosis, 'retried'); }
  o.answer(null, { unreadable: 'the reply is not a JSON object' });
  const r = await o.step(H(2), ev2);
  assert.deepEqual([r.blocked, o.doc.blocked], [undefined, {}], JSON.stringify(r));
});

test('the review of a CI correction carrying an RCA judges it even when a successor generation is reviewed too: both remedies, or the deviation\'s alone when the generation carries none (the gate owes the verdict for either)', async () => {
  const { owedRemedies } = await import('./supervisor.mjs');
  const dev = { cause: 'both patched the symptom', remedy: 'compute the count from the input', verification: 'test passes' };
  const gen = { cause: 'the base moved', remedy: 'rebase the parser', verification: 'v', finding_keys: ['rx-1:F1'] };
  const S = { review_chain: [{ kind: 'original', review_execution: 'rx-1' }], deviations: [{ id: 'ci-0123456789ab', rca: dev }] };
  assert.deepEqual(owedRemedies(S, { kind: 'original', rca: gen }), [{ ...gen }, { ...dev, finding_keys: undefined }], 'a successor generation AND an RCA deviation: both');
  assert.deepEqual(owedRemedies(S, { kind: 'original', rca: null }), { ...dev, finding_keys: undefined }, 'a generation without an RCA never hides the deviation\'s');
  assert.equal(owedRemedies(S, { kind: 'confirmation' }), null);
  assert.equal(owedRemedies(S, { kind: 'original', unit: 'api' }), null, 'a unit review does not judge a final-review deviation');
  const reviewed = { ...S, review_chain: [...S.review_chain, { kind: 'original', review_execution: 'rx-dev-ci-0123456789ab', deviations_reviewed: ['ci-0123456789ab'] }] };
  assert.deepEqual(owedRemedies(reviewed, { kind: 'original', rca: gen }), { ...gen }, 'a deviation an accepted original already covered is not owed again');
});

test('the REAL engine on the default config (a named config.base, no pinnedBase, no auditRecord): its review, proof and SHIP_READY records satisfy the merge step\'s engine conditions (the second opinion\'s verdict recorded, the range of record from the proof)', { skip: process.platform === 'win32' ? 'POSIX process groups (the engine fixture)' : false }, async (t) => {
  const { fixture, passReview } = await import('./engine-test-fixture.mjs');
  const { engineFailures, recordedBase } = await import('./merge-ops.mjs');
  const fx = fixture(t, { commit: true, config: { base: 'main', testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } } });
  const ok = (r) => assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', { ...passReview('rx-1', fx.candidate()), reviewed_merge_base: spawnSync('git', ['merge-base', 'HEAD', 'main'], { cwd: fx.repo, encoding: 'utf8' }).stdout.trim() })); // as the supervisor collects it
  ok(fx.gate('ship-ready', {}));
  const S = fx.readState(), X = S.ship_ready.candidate_id;
  assert.deepEqual([S.base, S.config.pinnedBase, S.config.auditRecord], [undefined, undefined, undefined], 'the default config');
  assert.deepEqual([S.review_chain.at(-1).second_opinion_route, S.review_chain.at(-1).second_opinion_outcome], ['codex', 'PASS'], 'the verdict is on the record without the audit switch');
  assert.equal(S.review_chain.at(-1).primary_outcome, undefined, 'nothing else of the audit record is added');
  const mb = S.local_proof.inputs.merge_base;
  assert.match(mb, /^[0-9a-f]{40}$/);
  assert.deepEqual(recordedBase(S, 'main'), { ref: 'main', sha: mb, merge_base: mb });
  assert.deepEqual(engineFailures(S, X, 'main'), []);
  assert.deepEqual(engineFailures(S, X).map((f) => f.code), ['range_unbound'], 'without the publication\'s base branch there is no range of record');
});

test('the REAL engine, default config: the review freeze records the merge base it reviewed; a branch rebased onto a moved base that keeps its bytes (same candidate id, silently reverting the base\'s change) and re-proven is range_unbound, never merged on the reviewed range', { skip: process.platform === 'win32' ? 'POSIX process groups (the engine fixture)' : false }, async (t) => {
  const { fixture, passReview } = await import('./engine-test-fixture.mjs');
  const { engineFailures } = await import('./merge-ops.mjs');
  const fx = fixture(t, { commit: true, config: { base: 'main', testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } } });
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: fx.repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('branch', '-M', 'main');
  const ok = (r) => assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', { ...passReview('rx-1', fx.candidate()), reviewed_merge_base: git('rev-parse', 'main') })); // as the supervisor collects it
  ok(fx.gate('ship-ready', {}));
  let S = fx.readState();
  const X = S.ship_ready.candidate_id, M1 = git('rev-parse', 'main');
  assert.deepEqual([S.freeze.merge_base, S.local_proof.inputs.merge_base], [M1, M1], 'the freeze records the merge base the review saw');
  assert.deepEqual(engineFailures(S, X, 'main'), [], 'the control: the reviewed range is the proven range');
  // the base moves and changes the very file the candidate writes; the branch is moved onto it keeping its own bytes
  const mine = readFileSync(join(fx.repo, 'src', 'a.txt'), 'utf8');
  rmSync(join(fx.repo, 'src', 'a.txt'));
  writeFileSync(join(fx.repo, 'src', 'a.txt'), 'the base\'s own change\n');
  git('add', 'src/a.txt'); git('commit', '-qm', 'base changes src/a.txt');
  writeFileSync(join(fx.repo, 'src', 'a.txt'), mine);
  const M2 = git('rev-parse', 'main');
  assert.equal(fx.candidate(), X, 'the delta digest did not change: the review would be reused on another range');
  ok(fx.gate('ship-ready', {}));
  S = fx.readState();
  assert.deepEqual([S.local_proof.inputs.merge_base, S.freeze.merge_base, S.ship_ready.candidate_id], [M2, M1, X], 'proven again on the new merge base; the review saw the old one');
  assert.deepEqual(engineFailures(S, X, 'main').map((f) => f.code), ['range_unbound'], 'the proof\'s merge base is not the reviewed one');
  // an older record without the reviewed merge base fails closed too
  const { merge_base: _m, ...old } = S.freeze;
  assert.deepEqual(engineFailures({ ...S, freeze: old, local_proof: { ...S.local_proof, inputs: { ...S.local_proof.inputs, merge_base: M1 } } }, X, 'main').map((f) => f.code), ['range_unbound']);
});

test('the REAL engine: the freeze records the merge base the dispatcher says the reviewers saw, not the one on disk at collection', { skip: process.platform === 'win32' ? 'POSIX process groups (the engine fixture)' : false }, async (t) => {
  const { fixture, passReview } = await import('./engine-test-fixture.mjs');
  const fx = fixture(t, { commit: true, config: { base: 'main' } });
  assert.equal(spawnSync('git', ['branch', '-M', 'main'], { cwd: fx.repo }).status, 0);
  for (const r of [fx.cli('init', { dag: fx.dagFile }), fx.cli('drive')]) assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  const seen = 'a'.repeat(40);
  const r = fx.gate('review', { ...passReview('rx-1', fx.candidate()), reviewed_merge_base: seen });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(fx.readState().freeze.merge_base, seen);
  const other = fixture(t, { commit: true, config: { base: 'main' } });
  assert.equal(spawnSync('git', ['branch', '-M', 'main'], { cwd: other.repo }).status, 0);
  for (const x of [other.cli('init', { dag: other.dagFile }), other.cli('drive'), other.gate('review', passReview('rx-1', other.candidate()))]) assert.equal(x.status, 0, `${x.stdout}${x.stderr}`);
  assert.equal(other.readState().freeze.merge_base, undefined, 'a collection that names no reviewed merge base records none: the range stays unbound');
});
