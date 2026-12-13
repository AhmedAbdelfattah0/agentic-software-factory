/**
 * RED specs for the gate verifier (AIS-HARNESS-2 plan P0-2, P1-5, acceptance 6
 * and the round-3 runner-crash requirement r3-1).
 *
 * API CONTRACT the `gate` node implements (scripts/gate.mjs). Gate decisions
 * never throw for a refusal: they RETURN `{ ok, code, ... }`. Only programmer
 * errors (an unknown risk label) throw.
 *
 * parseRunnerOutput(format, text)
 *   format: 'tap' (node --test TAP, nested subtests) | 'vitest-json' | 'jest-json'.
 *   -> { supported: true, results: [{ name, file, status, failure_kind, detail }] }
 *      name    full title path joined with ' > ' ('outer > inner fails'); for a
 *              file that failed to load, the file name as the runner printed it.
 *      file    test file path (TAP: from `location`, path part only; jest/vitest:
 *              testResults[].name).
 *      status  'pass' | 'fail' | 'skip'.
 *      failure_kind (null when status !== 'fail'):
 *              'assertion' node ERR_ASSERTION / AssertionError, jest/vitest expect
 *                          or matcher failures;
 *              'runtime'   any other error thrown in a test body (TypeError, ...);
 *              'load'      the file never ran its tests: ERR_MODULE_NOT_FOUND,
 *                          SyntaxError/compile/transform, "Test suite failed to run";
 *              'subtests'  a TAP parent that failed only because subtests failed.
 *      detail  for 'load': the runner's diagnostic text (for TAP, the `#` comment
 *              lines printed before the file-level `not ok`), e.g. contains
 *              'ERR_MODULE_NOT_FOUND' or 'SyntaxError'.
 *   -> { supported: false, reason } for an unknown format or output that is not
 *      valid for the format. Never throws.
 *
 * gateRed(input, deps) -> Promise<result>        (the engine's RED gate run)
 *   input: { state, node, command:{cmd,args}, format, specs:[{file,name}],
 *            baselineCandidate, timeoutMs, resources:[string] }
 *   state: { run_id, seq, nodes:{[id]:{deps,phase,role}}, events:[{seq,type,node}],
 *            attempts:[attempt], locks:{[resource]:attempt_id}, gates:{red:{}} }
 *   attempt: { attempt_id, kind:'gate-red', node, status:'intent'|'running'|'exited',
 *              pid?, pgid?, resources, envelope?:{exitCode,timedOut} }
 *   deps: { newAttemptId(), commit(state) (one durable state commit; receives a
 *           snapshot), digestFile(path), isGroupAlive(pgid) -> true|false|null
 *           (null = unknown), platform, spawnRunner({attempt_id,command,timeoutMs,
 *           resources}) -> { pid, pgid, release(), done: Promise<{exitCode,stdout,
 *           stderr,timedOut,quiescent}> } (launcher blocks until release();
 *           quiescent is true only when the runner's whole group is proven gone),
 *           verifyBinding?() -> [judgment] (re-checked after the run and before any
 *           evidence is committed; non-empty -> RED_DROPPED, that judgment's code) }
 *   An attempt becomes 'exited' (and releases locks) only through engine-quiesce.mjs
 *   retire(): its group proven gone, or it never recorded a pid.
 *   Durable attempt protocol, in order: commit(intent, locks taken) -> spawnRunner
 *   -> commit(pid+pgid, status running) -> release() -> await done ->
 *   commit(envelope, locks released, verdict). A run whose `quiescent` is not true
 *   is refused 'quiescence_unknown' (judgment point): status 'unknown', locks kept,
 *   no verdict and no evidence.
 *   Before spawning, every earlier attempt with no envelope is reconciled on its
 *   process GROUP (isGroupAlive(pgid)): alive -> 'runner_alive' (no spawn, lock
 *   kept); null on win32 -> 'quiescence_unknown' judgment point; gone -> its lock
 *   is reclaimed and the run proceeds. A resource held by another live attempt ->
 *   'resource_locked'.
 *   result: { ok, code, judgment_point, degraded, reasons:[string], evidence?, state }
 *   codes: 'red_accepted' | 'spec_not_failing' | 'non_assertion_failure' |
 *          'spec_missing' | 'unsupported_output' | 'dispatched_before_red' |
 *          'runner_alive' | 'quiescence_unknown' | 'resource_locked' |
 *          'no_baseline'
 *   Acceptance needs EVERY named spec to fail with failure_kind 'assertion'.
 *   evidence: { node, attempt_id, seq (> every prior event seq), format,
 *               baseline_candidate, spec_digests:{[file]:digest}, specs }
 *   No runner is ended by elapsed time (D10), so there is no timeout verdict; a runner is never re-run automatically.
 *
 * gateReview(input, policy?) -> { ok, code, reasons, record?, repair? }
 *   policy (engine-set, never from an input; default the final review's): { secondOpinion:
 *     'required' | 'optional', confirmationSecondOpinion: 'none' | 'optional' | 'required' }.
 *     'optional' validates a second opinion only when present (record.second_opinion_route null
 *     without one); a confirmation second opinion has the confirmation shape plus `route`, and the
 *     record's outcome is PASS only when both are (engine-unit-review.mjs unit reviews).
 *     `recordVerdicts: true` (W3-record, engine-set from config.auditRecord) only appends keys to an
 *     accepted record: an original gets primary_outcome, second_opinion_outcome,
 *     second_opinion_identity and reconciliation (reconciliation.summary, a string cut to 2000
 *     characters, else null); a confirmation gets primary_outcome. Decisions never change.
 *   input (kind 'original'): { state, review_execution, kind, primary (the full
 *     review.md output contract), second_opinion:{route,reviewer_identity,
 *     candidate_id,findings,overflow,outcome}, reconciliation:{dispositions:
 *     [{finding_id,source,disposition}]}, graded_artifacts:{parity?:digest},
 *     repair_ownership:[path] }
 *   input (kind 'confirmation'): { state, review_execution, kind, primary:
 *     { reviewer_identity, candidate_id, checked_findings:[id], outcome, evidence } }
 *   state: { frozen_candidate, builders:[{node,identity}], review_chain:[record] }
 *   record: { review_execution, kind:'original'|'repair'|'confirmation', outcome,
 *     candidate_id, reviewer_identity, second_opinion_route?, graded_artifacts?,
 *     fix_findings?:[id], findings?:[{id, source, severity, paths:[path], disposition}],
 *     write_set?:[path], overflow? }  (repair records: { review_execution, kind:'repair',
 *     old_candidate, new_candidate, write_set })
 *   An accepted original always records findings[] (primary + second opinion,
 *   severity 'unknown' only for a second-opinion finding without one) and
 *   write_set (the repair write set; [] when no repair opens). Primary findings
 *   need a severity. A finding names `path` or `paths[]`.
 *   codes: 'review_accepted' | 'incomplete_contract' | 'reviewer_is_builder' |
 *     'stale_candidate' | 'missing_second_opinion' | 'second_opinion_unusable' |
 *     'missing_reconciliation' | 'outcome_inconsistent' | 'chain_broken' |
 *     'review_terminal'
 *   An accepted FAIL with 'fix' dispositions returns repair:{review_execution,
 *   write_set} = sorted union of the fixed findings' paths and repair_ownership.
 *   ASTF-215: a confirmation confirms the latest repair once ('chain_broken' otherwise); with
 *   policy.rcaFirst a FAIL returns repair (the original write set) or rca_required.
 *   Overflow on either reviewer: PASS is 'outcome_inconsistent'; a FAIL is recorded
 *   (overflow: true, write_set []) as 'review_terminal' { ok, judgment_point: true,
 *   terminal: true } and opens no repair (only an authorized retry continues).
 *   A builder identity '<provider>:provider-default' (unresolved model) matches every
 *   '<provider>:...' reviewer ('reviewer_is_builder').
 *
 * gateShipReady({ state, current }) -> { ok, code, reasons:[code], missing:[kind], event? }
 *   state: { ticket, pinned_exclusions, review_chain, local_proof:{candidate_id,
 *     commands:[{cmd,result}]}, risk_labels, risk_evidence:[{kind,path,red_accepted?,exists?}]
 *     (exists: false, bound by the engine, refuses a non-spec kind),
 *     config?:{riskLabels}, nodes?:{[id]:{risk}} }  (labels = union of all three)
 *   current: { candidate_id, exclusions, artifact_digests:{parity?} }
 *   reasons: 'candidate_mismatch' | 'exclusions_altered' | 'artifact_changed' |
 *     'missing_risk_evidence' | 'missing_local_proof' | 'review_not_accepted'
 *   ok -> code 'ship_ready', event { type:'SHIP_READY', candidate_id }; else no event.
 *   Exclusions must be exactly ['.specs/plans/<ticket>.md', 'session-log.md']
 *   (order-insensitive, byte-exact strings) in both the pin and the current check.
 *   Risk evidence: every kind from requiredEvidence(risk_labels) needs an entry
 *   with a path; kinds ending in '-spec' also need red_accepted: true.
 *
 * requiredEvidence(labels) -> sorted unique evidence kinds; additive; throws
 *   TypeError /unknown risk label/ for a label outside the table.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rcaGate } from './engine-rca.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseRunnerOutput, gateRed, gateReview, gateShipReady, requiredEvidence, findSpec, specStatus, findingRecurrence, rcaCandidates, unansweredFailedRecords, reviewRecordsOf, canonicalJson, sameContent, assembleDispositions, earlierFixFindings } from './gate.mjs';
import { openRemedy } from './engine-rca.mjs';

// ---------------------------------------------------------------------------
// Fixtures: node --test TAP captured from Node 22 (temp paths replaced by /repo)

const TAP = `TAP version 13
# Subtest: outer
    # Subtest: inner fails
    not ok 1 - inner fails
      ---
      duration_ms: 0.538792
      type: 'test'
      location: '/repo/a.test.mjs:2:38'
      failureType: 'testCodeFailure'
      error: |-
        Expected values to be strictly equal:

        1 !== 2

      code: 'ERR_ASSERTION'
      name: 'AssertionError'
      expected: 2
      actual: 1
      operator: 'strictEqual'
      stack: |-
        TestContext.<anonymous> (file:///repo/a.test.mjs:2:71)
        Test.runInAsyncScope (node:async_hooks:214:14)
      ...
    # Subtest: inner passes
    ok 2 - inner passes
      ---
      duration_ms: 0.245625
      type: 'test'
      ...
    # Subtest: inner throws
    not ok 3 - inner throws
      ---
      duration_ms: 0.095
      type: 'test'
      location: '/repo/a.test.mjs:2:133'
      failureType: 'testCodeFailure'
      error: 'boom'
      code: 'ERR_TEST_FAILURE'
      name: 'TypeError'
      stack: |-
        TestContext.<anonymous> (file:///repo/a.test.mjs:2:168)
      ...
    1..3
not ok 1 - outer
  ---
  duration_ms: 1.669625
  type: 'test'
  location: '/repo/a.test.mjs:2:1'
  failureType: 'subtestsFailed'
  error: '2 subtests failed'
  code: 'ERR_TEST_FAILURE'
  ...
# node:internal/modules/esm/resolve:275
#     throw new ERR_MODULE_NOT_FOUND(
#           ^
# Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/repo/missing.mjs' imported from /repo/b.test.mjs
#     at finalizeResolution (node:internal/modules/esm/resolve:275:11)
#   code: 'ERR_MODULE_NOT_FOUND',
#   url: 'file:///repo/missing.mjs'
# }
# Node.js v22.23.1
# Subtest: b.test.mjs
not ok 2 - b.test.mjs
  ---
  duration_ms: 25.138208
  type: 'test'
  location: '/repo/b.test.mjs:1:1'
  failureType: 'testCodeFailure'
  exitCode: 1
  signal: ~
  error: 'test failed'
  code: 'ERR_TEST_FAILURE'
  ...
# file:///repo/c.test.mjs:1
# const = ;
#       ^
# SyntaxError: Unexpected token '='
#     at compileSourceTextModule (node:internal/modules/esm/utils:346:16)
# Node.js v22.23.1
# Subtest: c.test.mjs
not ok 3 - c.test.mjs
  ---
  duration_ms: 23.755083
  type: 'test'
  location: '/repo/c.test.mjs:1:1'
  failureType: 'testCodeFailure'
  exitCode: 1
  signal: ~
  error: 'test failed'
  code: 'ERR_TEST_FAILURE'
  ...
1..3
# tests 6
# suites 0
# pass 1
# fail 5
# cancelled 0
# skipped 0
# todo 0
# duration_ms 40.60525
`;

// vitest --reporter=json and jest --json: schema-derived (jest-shaped
// testResults[].assertionResults[]); neither runner is a dependency here.
const VITEST = JSON.stringify({
  numTotalTestSuites: 3, numPassedTestSuites: 0, numFailedTestSuites: 3, numPendingTestSuites: 0,
  numTotalTests: 3, numPassedTests: 1, numFailedTests: 2, numPendingTests: 0, numTodoTests: 0,
  startTime: 1762333200000, success: false,
  testResults: [
    {
      assertionResults: [
        { ancestorTitles: ['gate'], fullName: 'gate refuses stale candidate', status: 'failed', title: 'refuses stale candidate',
          duration: 3, failureMessages: ['AssertionError: expected true to be false // Object.is equality\n    at /repo/src/gate.test.ts:9:22'],
          location: { line: 9, column: 5 }, meta: {} },
        { ancestorTitles: ['gate'], fullName: 'gate passes', status: 'passed', title: 'passes', duration: 1, failureMessages: [], meta: {} },
        { ancestorTitles: ['gate'], fullName: 'gate throws', status: 'failed', title: 'throws', duration: 1,
          failureMessages: ["TypeError: Cannot read properties of undefined (reading 'id')\n    at /repo/src/gate.test.ts:20:9"], meta: {} },
      ],
      startTime: 1762333200100, endTime: 1762333200200, status: 'failed', message: '', name: '/repo/src/gate.test.ts',
    },
    { assertionResults: [], startTime: 1762333200100, endTime: 1762333200150, status: 'failed',
      message: 'Failed to load url ./missing (resolved id: ./missing) in /repo/src/load.test.ts. Does the file exist?',
      name: '/repo/src/load.test.ts' },
    { assertionResults: [], startTime: 1762333200100, endTime: 1762333200150, status: 'failed',
      message: 'Transform failed with 1 error:\n/repo/src/syntax.test.ts:1:6: ERROR: Expected identifier but found "="',
      name: '/repo/src/syntax.test.ts' },
  ],
});

const JEST = JSON.stringify({
  numFailedTestSuites: 3, numFailedTests: 2, numPassedTestSuites: 0, numPassedTests: 1, numPendingTestSuites: 0,
  numPendingTests: 0, numRuntimeErrorTestSuites: 2, numTotalTestSuites: 3, numTotalTests: 3, startTime: 1762333200000, success: false,
  testResults: [
    {
      assertionResults: [
        { ancestorTitles: ['gate'], fullName: 'gate refuses stale candidate', status: 'failed', title: 'refuses stale candidate', duration: 4,
          failureDetails: [{ matcherResult: { actual: true, expected: false, message: 'expect(received).toBe(expected)', name: 'toBe', pass: false } }],
          failureMessages: ['Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: false\nReceived: true\n    at Object.toBe (/repo/gate.test.js:9:22)'],
          location: null },
        { ancestorTitles: ['gate'], fullName: 'gate passes', status: 'passed', title: 'passes', duration: 1, failureDetails: [], failureMessages: [], location: null },
        { ancestorTitles: ['gate'], fullName: 'gate throws', status: 'failed', title: 'throws', duration: 1, failureDetails: [{}],
          failureMessages: ["TypeError: Cannot read properties of undefined (reading 'id')\n    at Object.<anonymous> (/repo/gate.test.js:20:9)"],
          location: null },
      ],
      endTime: 1762333200200, message: '', name: '/repo/gate.test.js', startTime: 1762333200100, status: 'failed', summary: '',
    },
    { assertionResults: [], endTime: 1762333200150, name: '/repo/load.test.js', startTime: 1762333200100, status: 'failed', summary: '',
      message: "  ● Test suite failed to run\n\n    Cannot find module './missing' from 'load.test.js'\n\n      at Resolver._throwModNotFoundError (node_modules/jest-resolve/build/resolver.js:427:11)" },
    { assertionResults: [], endTime: 1762333200150, name: '/repo/syntax.test.js', startTime: 1762333200100, status: 'failed', summary: '',
      message: '  ● Test suite failed to run\n\n    Jest encountered an unexpected token\n\n    SyntaxError: /repo/syntax.test.js: Unexpected token (1:6)' },
  ],
});

const byName = (parsed, name) => {
  const hit = parsed.results.find((r) => r.name === name);
  assert.ok(hit, `no result named ${JSON.stringify(name)} in ${JSON.stringify(parsed.results.map((r) => r.name))}`);
  return hit;
};

// ---------------------------------------------------------------------------
// parseRunnerOutput

test('TAP adapter: nested subtests are addressed by joined path and classified', () => {
  const p = parseRunnerOutput('tap', TAP);
  assert.equal(p.supported, true);
  assert.deepEqual(
    { ...byName(p, 'outer > inner fails'), detail: undefined },
    { name: 'outer > inner fails', file: '/repo/a.test.mjs', status: 'fail', failure_kind: 'assertion', detail: undefined },
  );
  assert.equal(byName(p, 'outer > inner passes').status, 'pass');
  assert.equal(byName(p, 'outer > inner passes').failure_kind, null);
  assert.equal(byName(p, 'outer > inner throws').failure_kind, 'runtime', 'a TypeError in a test body is not an assertion failure');
  assert.equal(byName(p, 'outer').failure_kind, 'subtests');
});

test('TAP adapter: file-level ERR_MODULE_NOT_FOUND and SyntaxError are load failures, not assertions', () => {
  const p = parseRunnerOutput('tap', TAP);
  const missing = byName(p, 'b.test.mjs');
  assert.equal(missing.status, 'fail');
  assert.equal(missing.failure_kind, 'load');
  assert.match(missing.detail, /ERR_MODULE_NOT_FOUND/);
  const syntax = byName(p, 'c.test.mjs');
  assert.equal(syntax.failure_kind, 'load');
  assert.match(syntax.detail, /SyntaxError/);
});

for (const [format, fixture, file, loadFile, syntaxFile] of [
  ['vitest-json', VITEST, '/repo/src/gate.test.ts', '/repo/src/load.test.ts', '/repo/src/syntax.test.ts'],
  ['jest-json', JEST, '/repo/gate.test.js', '/repo/load.test.js', '/repo/syntax.test.js'],
]) {
  test(`${format} adapter: assertion vs runtime vs suite-failed-to-run`, () => {
    const p = parseRunnerOutput(format, fixture);
    assert.equal(p.supported, true);
    const hit = byName(p, 'gate > refuses stale candidate');
    assert.equal(hit.file, file);
    assert.equal(hit.status, 'fail');
    assert.equal(hit.failure_kind, 'assertion');
    assert.equal(byName(p, 'gate > passes').status, 'pass');
    assert.equal(byName(p, 'gate > throws').failure_kind, 'runtime');
    const load = p.results.find((r) => r.file === loadFile);
    assert.equal(load?.failure_kind, 'load', 'a missing module is a load failure');
    const syntax = p.results.find((r) => r.file === syntaxFile);
    assert.equal(syntax?.failure_kind, 'load', 'a compile/transform error is a load failure');
  });
}

test('unsupported formats and malformed output are reported, never guessed', () => {
  assert.equal(parseRunnerOutput('mocha-spec', '  1 passing').supported, false);
  assert.equal(parseRunnerOutput('jest-json', 'not json {').supported, false);
  assert.equal(parseRunnerOutput('vitest-json', JSON.stringify({ hello: 'world' })).supported, false);
  assert.equal(parseRunnerOutput('tap', 'random console noise\nwith no plan or results\n').supported, false);
});

// ---------------------------------------------------------------------------
// gateRed: runner-produced evidence + durable attempt protocol

const redState = () => ({
  run_id: 'run-1',
  seq: 2,
  nodes: {
    'red-gate': { deps: [], phase: 'BUILD', role: 'builder' },
    gate: { deps: ['red-gate'], phase: 'BUILD', role: 'builder' },
  },
  events: [{ seq: 1, type: 'DISPATCH', node: 'red-gate' }, { seq: 2, type: 'COMPLETE', node: 'red-gate' }],
  attempts: [],
  locks: {},
  gates: { red: {} },
});

const redInput = (over = {}) => ({
  state: redState(),
  node: 'red-gate',
  command: { cmd: 'node', args: ['--test', '--test-reporter=tap', 'a.test.mjs'] },
  format: 'tap',
  specs: [{ file: 'a.test.mjs', name: 'outer > inner fails' }],
  baselineCandidate: 'sha256:base',
  timeoutMs: 60_000,
  resources: ['db:test'],
  ...over,
});

function fakeDeps({ stdout = TAP, exitCode = 1, timedOut = false, quiescent = true, pid = 4101, pgid = 4100, alive = () => false, platform = 'linux' } = {}) {
  const log = [];
  let n = 0;
  const deps = {
    platform,
    newAttemptId: () => `att-${++n}`,
    commit: (state) => { log.push({ op: 'commit', state: structuredClone(state) }); },
    digestFile: (p) => `sha256:digest-of-${p}`,
    isGroupAlive: (g) => { log.push({ op: 'alive?', pgid: g }); return alive(g); },
    spawnRunner: (req) => {
      log.push({ op: 'spawn', req });
      let release;
      const released = new Promise((r) => { release = r; });
      return {
        pid, pgid,
        release: () => { log.push({ op: 'release' }); release(); },
        done: released.then(() => { log.push({ op: 'done' }); return { exitCode, stdout, stderr: '', timedOut, quiescent }; }),
      };
    },
  };
  return { deps, log };
}

const attemptIn = (entry, id) => entry.op === 'commit' && entry.state.attempts?.find((a) => a.attempt_id === id);
const spawns = (log) => log.filter((e) => e.op === 'spawn');

test('RED accepted only on assertion failures; evidence is bound to spec digests, baseline and sequence', async () => {
  const { deps } = fakeDeps();
  const r = await gateRed(redInput(), deps);
  assert.equal(r.ok, true);
  assert.equal(r.code, 'red_accepted');
  assert.equal(r.evidence.node, 'red-gate');
  assert.equal(r.evidence.baseline_candidate, 'sha256:base');
  assert.deepEqual(r.evidence.spec_digests, { 'a.test.mjs': 'sha256:digest-of-a.test.mjs' });
  assert.equal(r.evidence.attempt_id, 'att-1');
  assert.ok(r.evidence.seq > 2, 'evidence is ordered after every prior event by sequence');
  assert.deepEqual(r.state.gates.red['red-gate'], r.evidence);
});

test('RED gate run follows the durable attempt protocol: intent -> spawn -> pid/pgid -> release -> envelope', async () => {
  const { deps, log } = fakeDeps();
  await gateRed(redInput(), deps);
  const idx = (pred) => log.findIndex(pred);
  const intent = idx((e) => { const a = attemptIn(e, 'att-1'); return a && a.status === 'intent' && a.pgid === undefined; });
  const spawn = idx((e) => e.op === 'spawn');
  const pidCommit = idx((e) => { const a = attemptIn(e, 'att-1'); return a && a.status === 'running' && a.pid === 4101 && a.pgid === 4100; });
  const release = idx((e) => e.op === 'release');
  const envelope = idx((e) => { const a = attemptIn(e, 'att-1'); return a && a.status === 'exited' && a.envelope?.exitCode === 1; });
  assert.ok(intent >= 0 && spawn > intent, 'launch intent is committed before the runner is spawned');
  assert.ok(pidCommit > spawn && release > pidCommit, 'pid and pgid are committed before the launcher is released');
  assert.ok(envelope > release, 'the completion envelope is committed after the run');
  const intentState = log[intent].state;
  assert.equal(intentState.locks['db:test'], 'att-1', 'resource locks are taken with the intent');
  assert.equal(log[envelope].state.locks['db:test'], undefined, 'locks are released with the envelope');
  assert.equal(spawns(log)[0].req.attempt_id, 'att-1');
});

test('a surviving runner from a crashed gate run holds its lock and blocks a re-run (checked by process group)', async () => {
  const input = redInput();
  input.state.attempts.push({ attempt_id: 'att-0', kind: 'gate-red', node: 'red-gate', status: 'running', pid: 4001, pgid: 4000, resources: ['db:test'] });
  input.state.locks['db:test'] = 'att-0';
  const { deps, log } = fakeDeps({ alive: (g) => g === 4000 });
  const r = await gateRed(input, deps);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'runner_alive');
  assert.equal(spawns(log).length, 0, 'no duplicate runner is spawned');
  assert.ok(log.some((e) => e.op === 'alive?' && e.pgid === 4000), 'quiescence is checked on the group, not the pid');
  assert.equal(r.state.locks['db:test'], 'att-0', 'the live runner keeps its lock');
});

test('a crashed gate run whose group is gone is reconciled and its lock reclaimed', async () => {
  const input = redInput();
  input.state.attempts.push({ attempt_id: 'att-0', kind: 'gate-red', node: 'red-gate', status: 'running', pid: 4001, pgid: 4000, resources: ['db:test'] });
  input.state.locks['db:test'] = 'att-0';
  const { deps, log } = fakeDeps({ alive: () => false });
  const r = await gateRed(input, deps);
  assert.equal(r.ok, true);
  assert.equal(spawns(log).length, 1);
  assert.notEqual(spawns(log)[0].req.attempt_id, 'att-0', 'the re-run is a new attempt');
});

test('unknown quiescence on Windows is a judgment point, not a re-run', async () => {
  const input = redInput();
  input.state.attempts.push({ attempt_id: 'att-0', kind: 'gate-red', node: 'red-gate', status: 'running', pid: 4001, pgid: 4000, resources: ['db:test'] });
  input.state.locks['db:test'] = 'att-0';
  const { deps, log } = fakeDeps({ alive: () => null, platform: 'win32' });
  const r = await gateRed(input, deps);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'quiescence_unknown');
  assert.equal(r.judgment_point, true);
  assert.equal(spawns(log).length, 0);
});

test('a resource held by another live attempt blocks the gate run', async () => {
  const input = redInput();
  input.state.attempts.push({ attempt_id: 'att-9', kind: 'worker', node: 'gate', status: 'running', pid: 5001, pgid: 5000, resources: ['db:test'] });
  input.state.locks['db:test'] = 'att-9';
  const { deps, log } = fakeDeps({ alive: (g) => g === 5000 });
  const r = await gateRed(input, deps);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'resource_locked');
  assert.equal(spawns(log).length, 0);
});

test('D10 (ASTF-215, G03): RED has no elapsed-time verdict: a result is judged by its output alone, and the runner is never re-run', async () => {
  // no runner is ended by elapsed time (engine-io spawnRunner reports timedOut false), so the retired runner_timeout refusal is gone:
  // even a result that claims a timeout is read like any other (here its TAP output shows the assertion failures RED needs)
  const { deps, log } = fakeDeps({ timedOut: true, exitCode: 1 });
  const r = await gateRed(redInput(), deps);
  assert.notEqual(r.code, 'runner_timeout');
  assert.equal(r.code, 'red_accepted', JSON.stringify(r.reasons));
  assert.equal(spawns(log).length, 1);
});

test('only eligible regression checks can record a distinct baseline pass, never a runtime error', async () => {
  const slot = { map: 'red_addendum', key: 'extra/red-gate' };
  const spec = { file: 'a.test.mjs', name: 'outer > inner passes' };
  const regression = [{ ...spec, path: 'existing.js', subject_id: 'existing:control' }];
  const run = over => gateRed(redInput({ specs: [spec], regression, slot, ...over }), fakeDeps().deps);
  assert.deepEqual((await run({})).evidence.baseline_passes, regression);
  // I1: node RED takes the same entry, but only when the engine built it from a pair the approved plan marked `existing`
  assert.deepEqual((await run({ slot: undefined })).evidence.baseline_passes, regression);
  assert.equal((await run({ slot: { map: 'red_adversarial', key: 'x' } })).code, 'spec_not_failing');
  assert.equal((await run({ slot: undefined, regression: [] })).code, 'spec_not_failing'); // unmarked: failing-first stays mandatory
  // the exemption is per spec: a mark naming another spec (here another file) never covers this passing one
  assert.equal((await run({ slot: undefined, regression: [{ ...regression[0], file: 'b.test.mjs' }] })).code, 'spec_not_failing');
  assert.equal((await run({ regression: [] })).code, 'spec_not_failing');
  const flat = { ...spec, name: 'passes' };
  for (const files of [['a.test.mjs'], ['b.test.mjs'], ['a.test.mjs', 'b.test.mjs']]) {
    const r = await gateRed(redInput({ specs: [flat], regression: [flat], slot, command: { cmd: 'node', args: ['--test', ...files] } }),
      fakeDeps({ stdout: 'TAP version 13\n# Subtest: passes\nok 1 - passes\n1..1\n', exitCode: 0 }).deps);
    assert.equal(r.code, files.join() === flat.file ? 'red_accepted' : 'spec_not_failing');
  }
  const thrown = { ...spec, name: 'outer > inner throws' };
  assert.equal((await run({ specs: [thrown], regression: [thrown] })).code, 'non_assertion_failure');
});

test('RED refuses a named spec that passes, throws a runtime error, fails to load, or is absent', async () => {
  const cases = [
    [{ file: 'a.test.mjs', name: 'outer > inner passes' }, 'spec_not_failing'],
    [{ file: 'a.test.mjs', name: 'outer > inner throws' }, 'non_assertion_failure'],
    [{ file: 'b.test.mjs', name: 'loads its module' }, 'non_assertion_failure'],
    [{ file: 'c.test.mjs', name: 'compiles' }, 'non_assertion_failure'],
    [{ file: 'a.test.mjs', name: 'outer > never written' }, 'spec_missing'],
  ];
  for (const [spec, code] of cases) {
    const { deps } = fakeDeps();
    const r = await gateRed(redInput({ specs: [{ file: 'a.test.mjs', name: 'outer > inner fails' }, spec] }), deps);
    assert.equal(r.ok, false, `${spec.name} must not establish RED`);
    assert.equal(r.code, code, spec.name);
    assert.equal(r.state.gates.red['red-gate'], undefined, 'no evidence is recorded on refusal');
  }
});

test('RED via vitest and jest adapters: assertion accepted, suite-failed-to-run refused', async () => {
  for (const [format, stdout, okSpec, loadSpec] of [
    ['vitest-json', VITEST, { file: 'src/gate.test.ts', name: 'gate > refuses stale candidate' }, { file: 'src/load.test.ts', name: 'loads' }],
    ['jest-json', JEST, { file: 'gate.test.js', name: 'gate > refuses stale candidate' }, { file: 'load.test.js', name: 'loads' }],
  ]) {
    const accepted = await gateRed(redInput({ format, specs: [okSpec] }), fakeDeps({ stdout }).deps);
    assert.equal(accepted.code, 'red_accepted', format);
    const refused = await gateRed(redInput({ format, specs: [loadSpec] }), fakeDeps({ stdout }).deps);
    assert.equal(refused.code, 'non_assertion_failure', format);
  }
});

test('unsupported runner output cannot establish RED: a judgment point, never a degraded route', async () => {
  for (const [format, stdout] of [['mocha-spec', '  1 failing'], ['tap', 'segfault before any TAP output']]) {
    const r = await gateRed(redInput({ format }), fakeDeps({ stdout }).deps);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'unsupported_output');
    assert.equal(r.judgment_point, true);
    assert.equal(r.degraded, false);
  }
});

test('RED evidence recorded after a dependent production dispatch is refused (ordering by sequence)', async () => {
  const input = redInput();
  input.state.events.push({ seq: 3, type: 'DISPATCH', node: 'gate' });
  input.state.seq = 3;
  const r = await gateRed(input, fakeDeps().deps);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'dispatched_before_red');
  assert.equal(r.judgment_point, true, 'production ran without RED: back to the human (docs list it as a judgment point)');
});

test('X dispatches before a RED invalidation reset do not block re-establishing RED', async () => {
  const input = redInput();
  input.state.events.push({ seq: 3, type: 'DISPATCH', node: 'gate' }, { seq: 4, type: 'RED_INVALIDATED', node: 'red-gate' });
  input.state.seq = 4;
  const r = await gateRed(input, fakeDeps().deps);
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('RED without a baseline candidate is refused', async () => {
  const r = await gateRed(redInput({ baselineCandidate: undefined }), fakeDeps().deps);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'no_baseline');
});

// ---------------------------------------------------------------------------
// gateReview: full binding and review_execution chain

const CONTRACT_FIELDS = ['reviewer_identity', 'candidate_id', 'reviewed_paths', 'reasoned_exclusions', 'coverage_partitions',
  'acceptance_criteria', 'rule_rows', 'parity_outcome', 'attack_review_outcome', 'security_outcome', 'findings', 'overflow', 'outcome'];

const primary = (over = {}) => ({
  reviewer_identity: 'claude-opus:review-1',
  candidate_id: 'sha256:c1',
  reviewed_paths: ['skills/ship-ticket/scripts/gate.mjs'],
  reasoned_exclusions: [],
  coverage_partitions: [{ identity: 'claude-opus:review-1', owned: ['skills/ship-ticket/scripts/'], outcome: 'PASS' }],
  acceptance_criteria: [{ criterion: '6', outcome: 'PASS', evidence: 'gate.test.mjs' }],
  rule_rows: [{ subject_id: 'BE-SEC-1', outcome: 'PASS', evidence: 'gate.mjs:10' }],
  parity_outcome: 'NOT_TRIGGERED',
  attack_review_outcome: 'NOT_TRIGGERED',
  security_outcome: 'PASS',
  findings: [],
  overflow: false,
  outcome: 'PASS',
  ...over,
});
const second = (over = {}) => ({ route: 'codex', reviewer_identity: 'codex:gpt', candidate_id: 'sha256:c1', findings: [], overflow: false, outcome: 'PASS', ...over });
const reviewState = () => ({
  frozen_candidate: 'sha256:c1',
  builders: [{ node: 'gate', identity: 'claude-sonnet:gate' }, { node: 'red-gate', identity: 'claude-opus:red-gate' }],
  review_chain: [],
});
const reviewInput = (over = {}) => ({
  state: reviewState(), review_execution: 'rx-1', kind: 'original', primary: primary(), second_opinion: second(),
  reconciliation: { dispositions: [] }, graded_artifacts: { parity: 'sha256:p1' }, repair_ownership: [], ...over,
});

const FINDING = { id: 'F1', severity: 'major', path: 'skills/ship-ticket/scripts/gate.mjs', evidence: '"x"', consequence: 'c', fix: 'f' };
const failedRecord = { review_execution: 'rx-1', kind: 'original', outcome: 'FAIL', candidate_id: 'sha256:c1', reviewer_identity: 'claude-opus:review-1', second_opinion_route: 'codex', fix_findings: ['F1'] };
const repairRecord = { review_execution: 'rx-1', kind: 'repair', old_candidate: 'sha256:c1', new_candidate: 'sha256:c2', write_set: ['skills/ship-ticket/scripts/gate.mjs'] };
const confirmInput = (over = {}) => ({
  state: { ...reviewState(), frozen_candidate: 'sha256:c2', review_chain: [failedRecord, repairRecord] },
  review_execution: 'rx-1', kind: 'confirmation',
  primary: { reviewer_identity: 'claude-opus:review-1', candidate_id: 'sha256:c2', checked_findings: ['F1'], outcome: 'PASS', evidence: 'F1 fixed at gate.mjs:12' },
  ...over,
});

test('ASTF-208: confirmation binds reviewed evidence for the repaired candidate', () => {
  const artifacts = { 'replay-check': 'tmp/replay.log' };
  const graded_artifacts = { 'replay-check': 'sha256:' + 'a'.repeat(64) };
  assert.equal(gateReview(confirmInput({ artifacts })).code, 'incomplete_contract');
  const confirmed = gateReview(confirmInput({ artifacts, graded_artifacts }));
  assert.equal(confirmed.record.outcome, 'PASS');
  assert.deepEqual(confirmed.record.graded_artifacts, graded_artifacts);
});

test('ASTF-208: missing parity can enter repair, but only a positive parity grade confirms it', () => {
  const artifacts = { parity: 'missing.md' };
  const failure = gateReview(reviewInput({ artifacts, graded_artifacts: {},
    primary: primary({ outcome: 'FAIL', parity_outcome: 'FAIL', findings: [{ ...FINDING, path: artifacts.parity }] }),
    reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'supply missing comparison' }] },
  }));
  assert.equal(failure.record?.outcome, 'FAIL', JSON.stringify(failure));
  assert.ok(failure.repair);
  for (const parity_outcome of [undefined, 'FAIL', 'NOT_TRIGGERED', 'PASS']) {
    const r = gateReview(confirmInput({ artifacts, graded_artifacts: { parity: 'sha256:' + 'a'.repeat(64) },
      primary: { ...confirmInput().primary, parity_outcome } }));
    assert.equal(r.code, parity_outcome === 'PASS' ? 'review_accepted' : 'incomplete_contract');
  }
});

test('a complete, bound review is accepted and recorded with its route and graded artifact digests', () => {
  const r = gateReview(reviewInput());
  assert.equal(r.ok, true);
  assert.equal(r.code, 'review_accepted');
  assert.deepEqual(
    { ...r.record },
    { ...r.record, review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: 'sha256:c1', reviewer_identity: 'claude-opus:review-1', second_opinion_route: 'codex', graded_artifacts: { parity: 'sha256:p1' } },
  );
  assert.equal(r.repair, undefined);
});

test('every missing field of the primary output contract is its own refusal', () => {
  for (const field of CONTRACT_FIELDS) {
    const p = primary();
    delete p[field];
    const r = gateReview(reviewInput({ primary: p }));
    assert.equal(r.ok, false, field);
    assert.equal(r.code, 'incomplete_contract', field);
    assert.ok(r.reasons.some((x) => x.includes(field)), `reasons name ${field}`);
  }
});

test('R8 nested contract rows and outcome enums are validated; empty coverage, criteria or rules are refused', () => {
  const bad = [
    { coverage_partitions: [] }, { acceptance_criteria: [] }, { rule_rows: [] }, { reviewed_paths: [] },
    { security_outcome: 'BANANA' }, { parity_outcome: 'pass' }, { attack_review_outcome: undefined },
    { coverage_partitions: [{ identity: 'x', owned: [], outcome: 'PASS' }] },
    { coverage_partitions: [{ identity: 'x', owned: ['a/'], outcome: 'OK' }] },
    { acceptance_criteria: [{ criterion: '6', outcome: 'PASS' }] },
    { acceptance_criteria: [{ criterion: '', outcome: 'PASS', evidence: 'e' }] },
    { rule_rows: [{ subject_id: 'BE-SEC-1', outcome: 'MAYBE', evidence: 'e' }] },
    { rule_rows: ['BE-SEC-1'] },
    { reasoned_exclusions: [{ path: 'a' }] },
  ];
  for (const over of bad) {
    const r = gateReview(reviewInput({ primary: primary(over) }));
    assert.equal(r.code, 'incomplete_contract', JSON.stringify(over));
  }
  assert.equal(gateReview(reviewInput({ primary: primary({ rule_rows: [{ subject_id: 'X', outcome: 'NOT_APPLICABLE', evidence: 'no X here' }],
    reasoned_exclusions: ['vendor/', { path: 'dist/', reason: 'generated' }] }) })).ok, true);
});

test('R7 the primary and the second opinion must be different reviewers', () => {
  const r = gateReview(reviewInput({ second_opinion: second({ reviewer_identity: 'claude-opus:review-1' }) }));
  assert.equal(r.code, 'reviewers_not_distinct');
  assert.equal(gateReview(reviewInput({ primary: primary({ reviewer_identity: 'claude-sonnet:gate:review' }) })).code, 'reviewer_is_builder',
    'an identity that extends a builder identity is that builder');
});

test('ASTF-128: a different spelling of the same served model is never a second reviewer (alias, case, dated snapshot)', () => {
  const pair = (a, b) => gateReview(reviewInput({ primary: primary({ reviewer_identity: a }), second_opinion: second({ reviewer_identity: b }) }));
  for (const [a, b] of [['claude:opus-5-5', 'anthropic:opus-5-5'], ['claude:opus-5-5', 'claude:opus-5-5-20261101'],
    ['claude:opus-5-5-20261101', 'anthropic:opus-5-5'], ['Claude:Opus-5-5', 'claude:opus-5-5:second'], ['codex:gpt-5', 'openai:gpt-5-20261101'], ['codex:gpt-5', 'openai:gpt-5-2026-11-01'], ['claude:opus-5-5', 'anthropic :opus-5-5'], ['claude:opus-5-5', ' claude: opus-5-5 ']]) {
    assert.equal(pair(a, b).code, 'reviewers_not_distinct', `${a} vs ${b}`);
  }
  // genuinely distinct models (same provider or not) pass; a different model is never folded into another
  assert.equal(pair('claude:opus-5-5', 'codex:gpt-5').ok, true);
  assert.equal(pair('claude:opus-5-5', 'claude:sonnet-5-5').ok, true);
  assert.equal(pair('claude:opus-5-5', 'claude:opus-5-6').ok, true, 'a different version is a different model');
});

test('ASTF-128: a builder is recognised under any spelling of its identity (alias, dated snapshot, unresolved default)', () => {
  const asBuilder = (identity, reviewer) => gateReview(reviewInput({ state: { ...reviewState(), builders: [{ node: 'n1', identity }] },
    primary: primary({ reviewer_identity: reviewer }) }));
  assert.equal(asBuilder('claude:opus-5-5', 'anthropic:opus-5-5').code, 'reviewer_is_builder');
  assert.equal(asBuilder('anthropic:opus-5-5-20261101', 'claude:opus-5-5').code, 'reviewer_is_builder');
  assert.equal(asBuilder('anthropic:provider-default', 'claude:opus-5-5').code, 'reviewer_is_builder', 'an unresolved default covers the provider under its alias too');
  assert.equal(asBuilder('claude:opus-5-5', 'codex:gpt-5').ok, true);
  const conf = gateReview(confirmInput({ state: { ...reviewState(), builders: [{ node: 'n1', identity: 'claude:sonnet-5-5' }], frozen_candidate: 'sha256:c2', review_chain: [failedRecord, repairRecord] },
    primary: { reviewer_identity: 'anthropic:sonnet-5-5-20261101', candidate_id: 'sha256:c2', checked_findings: ['F1'], outcome: 'PASS', evidence: 'F1 fixed' } }));
  assert.equal(conf.code, 'reviewer_is_builder', 'the confirmation applies the same canonical comparison');
});

// ASTF-137 (BRD 12.8, 12.11): a finding's identity is a recorded judgment (repeats / distinct), never inferred from wording, class or paths
const GATE = 'skills/ship-ticket/scripts/gate.mjs', SUP = 'skills/ship-ticket/scripts/supervisor.mjs';
/** An original FAIL: findings [{ id, path, ...row }] each with a fix row (row: { repeats?, distinct?, approach?, same_approach? }; a repeat is the SAME approach unless it says otherwise). */
const fixInput = (findings, { chain = [], rx = 'rx-9', policy } = {}) => ({ input: reviewInput({ state: { ...reviewState(), review_chain: chain }, review_execution: rx,
  primary: primary({ outcome: 'FAIL', findings: findings.map((f) => ({ id: f.id, severity: 'major', path: f.path })) }),
  reconciliation: { dispositions: findings.map((f) => ({ finding_id: f.id, source: 'primary', disposition: 'fix', approach: 'fix it', evidence: 'because', ...(f.row?.repeats !== undefined && f.row.same_approach === undefined ? { same_approach: true } : {}), ...(f.row ?? {}) })) } }), policy });
/** The accepted record of a FAIL original `rx` after the earlier records `chain`. */
const failed = (chain, rx, ...findings) => { const { input } = fixInput(findings, { chain, rx }); const r = gateReview(input); assert.equal(r.ok, true, JSON.stringify(r)); return { ...r.record, review_execution: rx }; };

test('ASTF-137: a fix finding whose paths intersect an earlier fix finding owes the judgment: repeats it, or is distinct', () => {
  const first = failed([], 'rx-1', { id: 'F1', path: GATE });
  const run = (row, id = 'F2') => { const { input, policy } = fixInput([{ id, path: GATE, row }], { chain: [first] }); return gateReview(input, policy); };
  const silent = run({});
  assert.equal(silent.code, 'incomplete_contract');
  assert.match(silent.reasons.join(' '), /say repeats: .* or distinct: true/);
  assert.equal(run({ distinct: true }).ok, true, 'a distinct defect in the same file shares no count');
  const same = run({ repeats: 'rx-1:F1' });
  assert.equal(same.ok, true);
  assert.equal(same.record.findings[0].identity, 'rx-1:F1', 'the identity of the earlier finding is recorded');
  assert.equal(run({ repeats: 'rx-1:nope' }).code, 'incomplete_contract', 'repeats names an earlier fix finding');
  // other paths owe nothing
  const { input: other } = fixInput([{ id: 'F3', path: SUP }], { chain: [first] });
  assert.equal(gateReview(other).ok, true);
});

test('ASTF-137: A then unrelated B needs no RCA; A, A reworded (repeats), A needs it on the third occurrence; the approach is recorded, bounded', () => {
  const A1 = failed([], 'rx-1', { id: 'F1', path: GATE, row: { approach: 'x'.repeat(500) } });
  assert.equal(A1.findings[0].approach.length, 200);
  const A2 = failed([A1], 'rx-2', { id: 'Reworded', path: GATE, row: { repeats: 'rx-1:F1' } });
  const B = failed([A1], 'rx-3', { id: 'F9', path: SUP });
  const keys = (...recs) => findingRecurrence(recs).keys.map((k) => [k.key, k.occurrences]);
  assert.deepEqual(keys(A1, B), [['rx-1:F1', 1], ['rx-3:F9', 1]], 'two failed rounds on different findings: no shared count');
  assert.deepEqual(findingRecurrence([A1, B]).needs_rca, []);
  assert.deepEqual(keys(A1, A2), [['rx-1:F1', 2]], 'a reworded finding that repeats keeps the identity and the count');
  const A3 = failed([A1, A2], 'rx-4', { id: 'Again', path: GATE, row: { repeats: 'rx-1:F1' } });
  const rec = findingRecurrence([A1, A2, A3]);
  assert.deepEqual(rec.needs_rca.map((k) => [k.key, k.since_rca]), [['rx-1:F1', 3]]);
  assert.deepEqual(rec.needs_rca[0].approaches.length, 3, 'the recorded approaches are history for the RCA, one per occurrence');
  // a distinct defect in the same file keeps its own count
  const D = failed([A1, A2], 'rx-5', { id: 'Other', path: GATE, row: { distinct: true } });
  assert.deepEqual(keys(A1, A2, D), [['rx-1:F1', 2], ['rx-5:Other', 1]]);
  // an RCA generation answers the failed records it named; a later record is a new occurrence
  const gens = [{ rca_answered: ['rx-1:F1@rx-1:original', 'rx-1:F1@rx-2:original', 'rx-1:F1@rx-4:original'] }];
  assert.deepEqual(findingRecurrence([A1, A2, A3], gens).needs_rca, []);
  assert.equal(findingRecurrence([A1, A2, A3, failed([A1, A2, A3], 'rx-6', { id: 'N', path: GATE, row: { repeats: 'rx-1:F1' } })], gens).keys[0].since_rca, 1);
});

test('ASTF-137: a finding\'s third occurrence opens no repair (the record has no write set and names the RCA); the second still repairs', () => {
  const A1 = failed([], 'rx-1', { id: 'F1', path: GATE });
  const A2 = failed([A1], 'rx-2', { id: 'F1b', path: GATE, row: { repeats: 'rx-1:F1' } });
  const next = (chain) => { const { input } = fixInput([{ id: 'F1c', path: GATE, row: { repeats: 'rx-1:F1' } }], { chain }); return gateReview(input, { rcaFirst: { records: chain, generations: [] } }); };
  assert.ok(next([A1]).repair, 'the second occurrence repairs normally');
  const third = next([A1, A2]);
  assert.equal(third.repair, undefined, 'the third opens no ordinary repair');
  assert.deepEqual([third.record.write_set, third.rca_required, third.record.rca_required], [[], ['rx-1:F1'], ['rx-1:F1']], 'no write set (nothing may repair it ordinarily); the record names the RCA');
});

test('ASTF-137: a FAIL confirmation counts the fixes that did not hold, by identity; a regression that is none of them counts apart', () => {
  const two = failed([], 'rx-1', { id: 'F1', path: GATE }, { id: 'F2', path: SUP });
  const state = { ...reviewState(), frozen_candidate: 'sha256:c2', review_chain: [two, { ...repairRecord, write_set: [GATE, SUP] }] };
  const conf = (over) => gateReview(confirmInput({ state, primary: { reviewer_identity: 'claude-opus:review-1', candidate_id: 'sha256:c2', checked_findings: ['F1', 'F2', 'R9'], outcome: 'FAIL', evidence: 'x', ...over } }));
  assert.equal(conf({}).record.finding_keys, undefined, 'naming nothing: every fix failed, which the record already says');
  assert.deepEqual(conf({ failed_findings: ['F2'] }).record.finding_keys, ['rx-1:F2']);
  assert.deepEqual(conf({ failed_findings: ['R9'] }).record.finding_keys, ['unattributed']);
  const ab = findingRecurrence([two, { ...conf({ failed_findings: ['F2'] }).record }]);
  assert.deepEqual(ab.keys.map((k) => [k.key, k.occurrences]).sort(), [['rx-1:F1', 1], ['rx-1:F2', 2]]);
});

test('ASTF-137: an RCA answers the (finding, record) pairs it names: another finding reported in the same review records keeps its count and stays due', () => {
  const A1 = failed([], 'rx-1', { id: 'F1', path: GATE }, { id: 'F2', path: SUP });
  const A2 = failed([A1], 'rx-2', { id: 'a', path: GATE, row: { repeats: 'rx-1:F1' } }, { id: 'b', path: SUP, row: { repeats: 'rx-1:F2' } });
  const A3 = failed([A1, A2], 'rx-3', { id: 'c', path: GATE, row: { repeats: 'rx-1:F1' } }, { id: 'd', path: SUP, row: { repeats: 'rx-1:F2' } });
  assert.deepEqual(findingRecurrence([A1, A2, A3]).needs_rca.map((k) => k.key).sort(), ['rx-1:F1', 'rx-1:F2']);
  const answersF1 = [{ rca_answered: ['rx-1:F1@rx-1:original', 'rx-1:F1@rx-2:original', 'rx-1:F1@rx-3:original'] }];
  assert.deepEqual(findingRecurrence([A1, A2, A3], answersF1).needs_rca.map((k) => k.key), ['rx-1:F2'], 'answering F1 does not answer F2');
  assert.deepEqual(unansweredFailedRecords({ review_chain: [{ ...A1, generation: 0 }, { ...A2, generation: 1 }] }, { generation: 1 }), ['rx-2:original'], 'the count is per generation (the chain keeps every generation\'s failures)');
  assert.deepEqual(unansweredFailedRecords({ review_chain: [A1, A2, A3], succession: { generations: answersF1 } }).sort(), ['rx-1:original', 'rx-2:original', 'rx-3:original'], 'a record still holding an unanswered finding stays in the per-generation count');
});

test('ASTF-137: the judgment is complete and robust: a reason is recorded; a directory or ./path intersects; a repeat may name an earlier repeat by its own id; the approach is required', () => {
  const first = failed([], 'rx-1', { id: 'F1', path: 'src/a/b.mjs' });
  const second = failed([first], 'rx-2', { id: 'F1b', path: 'src/a/b.mjs', row: { repeats: 'rx-1:F1' } });
  const next = (path, row) => { const { input } = fixInput([{ id: 'N', path, row }], { chain: [first, second] }); return gateReview(input); };
  assert.equal(next('./src/a/b.mjs', {}).code, 'incomplete_contract', 'another spelling of the same path intersects');
  assert.equal(next('src/a', {}).code, 'incomplete_contract', 'a directory of an earlier finding\'s file intersects');
  assert.equal(next('src/a', { distinct: true, evidence: '' }).code, 'incomplete_contract', 'a judgment records its reason');
  const viaAlias = next('src/a/b.mjs', { repeats: 'rx-2:F1b', evidence: 'the same defect again' });
  assert.equal(viaAlias.ok, true, 'an earlier repeat is named by its own id');
  assert.equal(viaAlias.record.findings[0].identity, 'rx-1:F1', 'and keeps the ROOT identity: naming the latest occurrence never starts a new count');
  const third = { ...viaAlias.record, review_execution: 'rx-3' };
  assert.deepEqual(findingRecurrence([first, second, third]).needs_rca.map((k) => [k.key, k.since_rca]), [['rx-1:F1', 3]], 'the third occurrence is due');
  // an RCA of findings whose repair approach was never recorded has nothing to differ from: refused by gate rca, not by the review gate
  const dirNo = mkdtempSync(join(tmpdir(), 'rca-'));
  try {
    const bare = { ...failed([], 'rx-1', { id: 'F1', path: 'src/a.mjs', row: { approach: '' } }) };
    bare.findings = bare.findings.map(({ approach, ...f }) => f);
    const chain = [bare, { ...bare, review_execution: 'rx-2', findings: bare.findings.map((f) => ({ ...f, identity: 'rx-1:F1' })) }, { ...bare, review_execution: 'rx-3', findings: bare.findings.map((f) => ({ ...f, identity: 'rx-1:F1' })) }];
    const out = rcaGate({ S: { review_chain: chain, repairs: [], nodes: { n: { writes: ['src/a.mjs'] } }, outbox: [], events: [], seq: 0 }, P: { runDir: dirNo } },
      { cause: 'c', evidence: ['rx-1:F1 failed'], remedy: 'a remedy', verification: 'a check', paths: ['src/a.mjs'] }, 'c1');
    assert.equal(out.code, 'rca_not_substantive');
    assert.match(out.reasons.join(' '), /no repair approach is recorded/);
  } finally { rmSync(dirNo, { recursive: true, force: true }); }
});

test('ASTF-137: gate rca answers every owed finding: each is cited by the evidence; the scope is literal containment (never a parent directory, a glob counts as nothing)', () => {
  const A1 = failed([], 'rx-1', { id: 'F1', path: 'src/a.mjs' }, { id: 'F2', path: 'src/b.mjs' });
  const A2 = failed([A1], 'rx-2', { id: 'a', path: 'src/a.mjs', row: { repeats: 'rx-1:F1' } }, { id: 'b', path: 'src/b.mjs', row: { repeats: 'rx-1:F2' } });
  const A3 = failed([A1, A2], 'rx-3', { id: 'c', path: 'src/a.mjs', row: { repeats: 'rx-1:F1' } }, { id: 'd', path: 'src/b.mjs', row: { repeats: 'rx-1:F2' } });
  const dir = mkdtempSync(join(tmpdir(), 'rca-'));
  try {
    const mk = () => ({ S: { review_chain: [A1, A2, A3], repairs: [], nodes: { n: { writes: ['src/a.mjs', 'src/b.mjs', 'lib/*.mjs'] } }, outbox: [], events: [], seq: 0 }, P: { runDir: dir } });
    const rca = (over = {}) => ({ cause: 'both read a stale cache', evidence: ['rx-1:F1 and rx-1:F2 failed three times'], remedy: 'invalidate the cache at the producer', verification: 'the specs pass after invalidation', paths: ['src/a.mjs', 'src/b.mjs'], ...over });
    assert.equal(rcaGate(mk(), rca({ evidence: ['rx-1:F1 failed three times'] }), 'c1').code, 'rca_not_substantive', 'one finding\'s diagnosis never answers another');
    assert.match(rcaGate(mk(), rca({ evidence: ['rx-1:F1 failed three times'] }), 'c1').reasons.join(' '), /rx-1:F2/);
    assert.equal(rcaGate(mk(), rca({ evidence: ['rx-3:original: stale cache for both'] }), 'c1').code, 'rca_not_substantive', 'a record id is shared by every finding that failed in it: it cites none of them');
    assert.equal(rcaGate(mk(), rca({ evidence: ['rx-1:F10 and rx-1:F2 failed'] }), 'c1').code, 'rca_not_substantive', 'rx-1:F10 is not rx-1:F1');
    assert.equal(rcaGate(mk(), rca({ evidence: ['rx-1:F1@codex and rx-1:F2 failed'] }), 'c1').code, 'rca_not_substantive', 'a second-opinion finding key (rx-1:F1@codex) is another finding');
    assert.equal(rcaGate(mk(), rca({ paths: ['src'] }), 'c1').code, 'rca_out_of_scope', 'a parent directory of an approved write is not inside it');
    assert.equal(rcaGate(mk(), rca({ paths: ['lib/x.mjs'] }), 'c1').code, 'rca_out_of_scope', 'a glob in the writes admits nothing the carrier would not');
    assert.equal(rcaGate(mk(), rca({ finding_keys: ['rx-1:F1'] }), 'c1').code, 'bad_input', 'no partial RCA');
    const ok = rcaGate(mk(), rca(), 'c1');
    assert.equal(ok.ok, true, JSON.stringify(ok));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ASTF-137: rcaCandidates: a finding at its third occurrence is due; one whose confirmation just failed a second time is stalled (RCA path instead of a RETRY)', () => {
  const A1 = failed([], 'rx-1', { id: 'F1', path: GATE });
  const conf = { review_execution: 'rx-1', kind: 'confirmation', outcome: 'FAIL' };
  const c = rcaCandidates({ review_chain: [A1, conf] });
  assert.deepEqual([c.due.length, c.stalled.map((k) => k.key)], [0, ['rx-1:F1']]);
  const A2 = failed([A1], 'rx-2', { id: 'F1b', path: GATE, row: { repeats: 'rx-1:F1' } });
  const d = rcaCandidates({ review_chain: [A1, conf, A2] });
  assert.deepEqual([d.due.map((k) => k.key), d.stalled.length], [['rx-1:F1'], 0]);
  assert.deepEqual(rcaCandidates({ review_chain: [A1] }), { due: [], stalled: [], keys: rcaCandidates({ review_chain: [A1] }).keys });
});

test('ASTF-137: a record that predates finding_keys counts the fixes it confirmed; a FAIL naming nothing to fix still counts', () => {
  const legacy = [{ review_execution: 'rx-1', kind: 'original', outcome: 'FAIL', findings: [{ id: 'F1', paths: [GATE], disposition: 'fix', approach: 'fix it' }] }, { review_execution: 'rx-1', kind: 'confirmation', outcome: 'FAIL' }];
  assert.deepEqual(findingRecurrence(legacy).keys.map((k) => [k.key, k.occurrences]), [['rx-1:F1', 2]]);
  assert.deepEqual(findingRecurrence([{ review_execution: 'rx-1', kind: 'original', outcome: 'FAIL', findings: [] }]).keys.map((k) => [k.key, k.occurrences]), [['unattributed', 1]]);
});

test('counts or a route name alone are never accepted as a review', () => {
  const r = gateReview({ state: reviewState(), review_execution: 'rx-1', kind: 'original', route: 'opus', rounds: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'incomplete_contract');
});

test('a reviewer that is any builder identity is refused', () => {
  const r = gateReview(reviewInput({ primary: primary({ reviewer_identity: 'claude-opus:red-gate' }) }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'reviewer_is_builder');
});

test('a review of a stale candidate is refused (primary or second opinion)', () => {
  assert.equal(gateReview(reviewInput({ primary: primary({ candidate_id: 'sha256:old' }) })).code, 'stale_candidate');
  assert.equal(gateReview(reviewInput({ second_opinion: second({ candidate_id: 'sha256:old' }) })).code, 'stale_candidate');
});

test('the second opinion must be a usable artifact, not a name', () => {
  assert.equal(gateReview(reviewInput({ second_opinion: undefined })).code, 'missing_second_opinion');
  for (const bad of ['codex', { route: 'codex' }, second({ outcome: 'FAIL', findings: [] })]) {
    const r = gateReview(reviewInput({ second_opinion: bad }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'second_opinion_unusable', JSON.stringify(bad));
  }
});

test('reconciliation is required and must dispose of every finding from both reviewers', () => {
  assert.equal(gateReview(reviewInput({ reconciliation: undefined })).code, 'missing_reconciliation');
  const r = gateReview(reviewInput({
    primary: primary({ outcome: 'FAIL', findings: [FINDING] }),
    second_opinion: second({ outcome: 'FAIL', findings: [{ ...FINDING, id: 'S1' }] }),
    reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' }] },
  }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'missing_reconciliation');
});

test('PASS with a failed triggered sub-outcome or overflow is inconsistent', () => {
  assert.equal(gateReview(reviewInput({ primary: primary({ security_outcome: 'FAIL' }) })).code, 'outcome_inconsistent');
  assert.equal(gateReview(reviewInput({ primary: primary({ parity_outcome: 'FAIL' }) })).code, 'outcome_inconsistent');
  assert.equal(gateReview(reviewInput({ primary: primary({ overflow: true }) })).code, 'outcome_inconsistent');
});

test('[R6] gate refuses a primary PASS with a second-opinion finding disposed fix (PASS with findings to fix), with or without recordVerdicts', () => {
  const input = () => reviewInput({
    second_opinion: second({ findings: [{ ...FINDING, id: 'S1' }], outcome: 'FAIL' }),
    reconciliation: { dispositions: [{ finding_id: 'S1', source: 'codex', disposition: 'fix', approach: 'fix it' }], summary: 'S1 must be fixed' },
  });
  for (const policy of [undefined, {}, { recordVerdicts: false }, { recordVerdicts: true }]) {
    const r = gateReview(input(), policy);
    assert.deepEqual(r, { ok: false, code: 'outcome_inconsistent', reasons: ['PASS with findings to fix'] }, `policy ${JSON.stringify(policy)}: refused, nothing recorded`);
  }
  // The same finding disposed fix under a primary FAIL is accepted (the refusal is about the PASS, not the finding).
  const fail = input();
  fail.primary = primary({ outcome: 'FAIL' });
  assert.equal(gateReview(fail, { recordVerdicts: true }).code, 'review_accepted');
});

test('an accepted FAIL opens exactly one finding-bound repair', () => {
  const r = gateReview(reviewInput({
    primary: primary({ outcome: 'FAIL', findings: [FINDING, { ...FINDING, id: 'F2', path: 'docs/x.md' }] }),
    reconciliation: { dispositions: [
      { finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' },
      { finding_id: 'F2', source: 'primary', disposition: 'reject — factually wrong', evidence: 'harness.mjs:12 shows the premise is false' },
    ] },
    repair_ownership: ['skills/ship-ticket/scripts/harness.mjs'],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.record.outcome, 'FAIL');
  assert.deepEqual(r.record.fix_findings, ['F1']);
  assert.deepEqual(r.repair, { review_execution: 'rx-1', write_set: ['skills/ship-ticket/scripts/gate.mjs', 'skills/ship-ticket/scripts/harness.mjs'] });
});

test('chain: a confirmation for the same review_execution after its repair is accepted', () => {
  const r = gateReview(confirmInput());
  assert.equal(r.ok, true);
  assert.equal(r.record.kind, 'confirmation');
  assert.equal(r.record.outcome, 'PASS');
  assert.equal(r.record.candidate_id, 'sha256:c2');
});

test('chain: confirmation without an original FAIL and repair, or under another execution id, is refused', () => {
  const noChain = confirmInput();
  noChain.state.review_chain = [];
  assert.equal(gateReview(noChain).code, 'chain_broken');
  const noRepair = confirmInput();
  noRepair.state.review_chain = [failedRecord];
  assert.equal(gateReview(noRepair).code, 'chain_broken');
  assert.equal(gateReview(confirmInput({ review_execution: 'rx-2' })).code, 'chain_broken');
});

test('chain: confirmation must check every fixed finding on the repaired candidate, by a non-builder', () => {
  assert.equal(gateReview(confirmInput({ primary: { ...confirmInput().primary, checked_findings: [] } })).code, 'incomplete_contract');
  assert.equal(gateReview(confirmInput({ primary: { ...confirmInput().primary, candidate_id: 'sha256:c1' } })).code, 'stale_candidate');
  const repairBuilder = confirmInput({ primary: { ...confirmInput().primary, reviewer_identity: 'claude-sonnet:repair-1' } });
  repairBuilder.state.builders.push({ node: 'repair-1', identity: 'claude-sonnet:repair-1' });
  assert.equal(gateReview(repairBuilder).code, 'reviewer_is_builder');
});

test('chain (ASTF-215): a confirmed repair is never confirmed again; a later repair of the same execution gets its own confirmation, bound to ITS candidate', () => {
  const input = confirmInput();
  input.state.review_chain.push({ review_execution: 'rx-1', kind: 'confirmation', outcome: 'FAIL', candidate_id: 'sha256:c2', reviewer_identity: 'claude-opus:review-1' });
  const again = gateReview(input);
  assert.equal(again.code, 'chain_broken');
  assert.match(again.reasons.join(' '), /latest repair already has its confirmation/);
  input.state.review_chain.push({ ...repairRecord, old_candidate: 'sha256:c2', new_candidate: 'sha256:c3' });
  input.state.frozen_candidate = 'sha256:c3';
  assert.equal(gateReview(input).code, 'stale_candidate', 'the confirmation must name the latest repair\'s candidate');
  const next = gateReview({ ...input, primary: { ...input.primary, candidate_id: 'sha256:c3' } });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.record.outcome, 'PASS');
});

// ---------------------------------------------------------------------------
// requiredEvidence (P1-5)

const EVIDENCE_TABLE = {
  concurrency: ['interleaving-spec'],
  auth: ['authorization-spec', 'negative-spec'],
  security: ['authorization-spec', 'negative-spec'],
  tenancy: ['cross-tenant-spec'],
  payments: ['failure-path-spec', 'idempotency-spec'],
  migration: ['replay-check', 'rollback-compat-check'],
  schema: ['replay-check', 'rollback-compat-check'],
  ui: ['parity-measurements'],
};
const LABELS = Object.keys(EVIDENCE_TABLE);

test('requiredEvidence maps each risk label to the plan table', () => {
  for (const label of LABELS) assert.deepEqual(requiredEvidence([label]), EVIDENCE_TABLE[label], label);
  assert.deepEqual(requiredEvidence([]), []);
});

test('requiredEvidence is additive: adding a label never removes a required kind', () => {
  for (const a of LABELS) {
    for (const b of LABELS) {
      const both = new Set(requiredEvidence([a, b]));
      for (const kind of [...requiredEvidence([a]), ...requiredEvidence([b])]) assert.ok(both.has(kind), `${a}+${b} keeps ${kind}`);
    }
  }
  assert.deepEqual(requiredEvidence(['ui', 'auth', 'ui']), ['authorization-spec', 'negative-spec', 'parity-measurements']);
});

test('requiredEvidence rejects labels outside the table instead of ignoring them', () => {
  assert.throws(() => requiredEvidence(['none']), /unknown risk label/);
  assert.throws(() => requiredEvidence(['ui', 'low-risk']), /unknown risk label/);
});

// ---------------------------------------------------------------------------
// gateShipReady

const PINNED = ['.specs/plans/AIS-1.md', 'session-log.md'];
const shipState = (over = {}) => ({
  ticket: 'AIS-1',
  pinned_exclusions: [...PINNED],
  review_chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: 'sha256:c1', reviewer_identity: 'claude-opus:review-1', second_opinion_route: 'codex', graded_artifacts: { parity: 'sha256:p1' } }],
  local_proof: { candidate_id: 'sha256:c1', commands: [{ cmd: 'node --test', result: 'pass' }, { cmd: 'node scripts/cli.mjs validate', result: 'pass' }] },
  risk_labels: ['ui'],
  risk_evidence: [{ kind: 'parity-measurements', path: '.specs/design-parity/AIS-1.json' }],
  ...over,
});
const current = (over = {}) => ({ candidate_id: 'sha256:c1', exclusions: [...PINNED], artifact_digests: { parity: 'sha256:p1' }, ...over });
const refusedFor = (r, reason) => {
  assert.equal(r.ok, false);
  assert.ok(r.reasons.includes(reason), `expected ${reason} in ${JSON.stringify(r.reasons)}`);
  assert.equal(r.event, undefined, 'no SHIP_READY is synthesized on refusal');
};

test('SHIP_READY is emitted only when every binding holds', () => {
  const r = gateShipReady({ state: shipState(), current: current() });
  assert.equal(r.ok, true);
  assert.equal(r.code, 'ship_ready');
  assert.deepEqual(r.event, { type: 'SHIP_READY', candidate_id: 'sha256:c1' });
});

test('ASTF-139 ship-ready obligations: two reviews owe a second review and a debate record; one review owes neither', () => {
  const st = (so) => shipState({ review_chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: 'sha256:c1', ...(so ? { second_opinion_route: 'codex' } : {}) }] });
  const ok = (state, ob) => gateShipReady({ state, current: current({ obligations: ob }) });
  assert.equal(ok(st(false), { reviewers: 1, debate: false, debate_attested: false }).ok, true, 'light: one review, no debate');
  refusedFor(ok(st(false), { reviewers: 2, debate: false, debate_attested: true }), 'second_review_missing');
  refusedFor(ok(st(true), { reviewers: 2, debate: true, debate_attested: false }), 'planning_debate_missing');
  assert.equal(ok(st(true), { reviewers: 2, debate: true, debate_attested: true }).ok, true);
});

test('ship-ready refuses a candidate that differs from the reviewed one', () => {
  refusedFor(gateShipReady({ state: shipState(), current: current({ candidate_id: 'sha256:c9' }) }), 'candidate_mismatch');
});

test('ship-ready refuses an altered exclusion list (extra, directory, or merely equivalent spelling)', () => {
  for (const exclusions of [[...PINNED, 'README.md'], ['.specs', 'session-log.md'], ['.specs/plans/AIS-1.md', './session-log.md'], ['.specs/plans/AIS-1.md']]) {
    refusedFor(gateShipReady({ state: shipState(), current: current({ exclusions }) }), 'exclusions_altered');
  }
  const badPin = shipState({ pinned_exclusions: ['.specs/', 'session-log.md'] });
  refusedFor(gateShipReady({ state: badPin, current: current({ exclusions: ['.specs/', 'session-log.md'] }) }), 'exclusions_altered');
  assert.equal(gateShipReady({ state: shipState(), current: current({ exclusions: [...PINNED].reverse() }) }).ok, true, 'order does not matter');
});

test('ship-ready refuses a parity artifact whose digest differs from the one the reviewer graded', () => {
  refusedFor(gateShipReady({ state: shipState(), current: current({ artifact_digests: { parity: 'sha256:p2' } }) }), 'artifact_changed');
  refusedFor(gateShipReady({ state: shipState(), current: current({ artifact_digests: {} }) }), 'artifact_changed');
});

test('ship-ready refuses missing risk evidence for each label', () => {
  for (const label of LABELS) {
    const state = shipState({ risk_labels: [label], risk_evidence: [] });
    const r = gateShipReady({ state, current: current() });
    refusedFor(r, 'missing_risk_evidence');
    assert.deepEqual([...r.missing].sort(), EVIDENCE_TABLE[label], label);
  }
});

test('risk evidence needs a spec path, and spec kinds need accepted RED', () => {
  const noPath = shipState({ risk_labels: ['tenancy'], risk_evidence: [{ kind: 'cross-tenant-spec', red_accepted: true }] });
  refusedFor(gateShipReady({ state: noPath, current: current() }), 'missing_risk_evidence');
  const noRed = shipState({ risk_labels: ['concurrency'], risk_evidence: [{ kind: 'interleaving-spec', path: 'test/order.test.mjs' }] });
  refusedFor(gateShipReady({ state: noRed, current: current() }), 'missing_risk_evidence');
  const full = shipState({
    risk_labels: ['concurrency', 'migration'],
    risk_evidence: [
      { kind: 'interleaving-spec', path: 'test/order.test.mjs', red_accepted: true },
      { kind: 'replay-check', path: 'test/replay.test.mjs' },
      { kind: 'rollback-compat-check', path: 'test/rollback.test.mjs' },
    ],
  });
  assert.equal(gateShipReady({ state: full, current: current() }).ok, true);
});

test('ship-ready refuses missing, failing or differently bound local proof, with or without risk labels', () => {
  for (const local_proof of [
    undefined,
    { candidate_id: 'sha256:c1', commands: [] },
    { candidate_id: 'sha256:c0', commands: [{ cmd: 'node --test', result: 'pass' }] },
    { candidate_id: 'sha256:c1', commands: [{ cmd: 'node --test', result: 'fail' }] },
  ]) {
    refusedFor(gateShipReady({ state: shipState({ local_proof }), current: current() }), 'missing_local_proof');
    refusedFor(gateShipReady({ state: shipState({ local_proof, risk_labels: [], risk_evidence: [] }), current: current() }), 'missing_local_proof');
  }
});

test('ship-ready needs an accepted review chain ending in PASS on the current candidate', () => {
  const failed = shipState({ review_chain: [{ ...shipState().review_chain[0], outcome: 'FAIL', fix_findings: ['F1'] }] });
  refusedFor(gateShipReady({ state: failed, current: current() }), 'review_not_accepted');
  refusedFor(gateShipReady({ state: shipState({ review_chain: [] }), current: current() }), 'review_not_accepted');
  const confirmed = shipState({
    review_chain: [
      { ...shipState().review_chain[0], outcome: 'FAIL', fix_findings: ['F1'] },
      { review_execution: 'rx-1', kind: 'repair', old_candidate: 'sha256:c1', new_candidate: 'sha256:c2', write_set: ['a.mjs'] },
      { review_execution: 'rx-1', kind: 'confirmation', outcome: 'PASS', candidate_id: 'sha256:c2', reviewer_identity: 'claude-opus:review-1' },
    ],
    local_proof: { candidate_id: 'sha256:c2', commands: [{ cmd: 'node --test', result: 'pass' }] },
  });
  assert.equal(gateShipReady({ state: confirmed, current: current({ candidate_id: 'sha256:c2' }) }).ok, true);
});

test('R10 ship-ready refuses unfinished nodes, live attempts, open repairs and unresolved judgments', () => {
  const cases = [
    [{ nodes: { a: { state: 'done' }, b: { state: 'failed' } } }, 'nodes_unfinished'],
    [{ nodes: { a: { state: 'pending' } } }, 'nodes_unfinished'],
    [{ attempts: [{ attempt_id: 'x', kind: 'node', status: 'launched' }] }, 'attempts_live'],
    [{ attempts: [{ attempt_id: 'y', kind: 'gate-red', status: 'running' }] }, 'attempts_live'],
    [{ repairs: [{ id: 'repair-rx-1', state: 'pending' }] }, 'repairs_open'],
    [{ judgments: [{ code: 'crash_with_writes', node: 'a', reason: 'r' }] }, 'judgments_unresolved'],
  ];
  for (const [over, reason] of cases) refusedFor(gateShipReady({ state: shipState(over), current: current() }), reason);
  assert.equal(gateShipReady({ state: shipState({ nodes: { a: { state: 'done' }, b: { state: 'cancelled' } },
    attempts: [{ attempt_id: 'z', kind: 'node', status: 'exited' }], repairs: [{ id: 'r', state: 'done' }], judgments: [] }), current: current() }).ok, true);
});

// ---------------------------------------------------------------------------
// Integration seams (PROVE repair batch 1): canonical review-chain records and ticket-level risk labels

test('seam: an accepted review record carries findings [{id, severity, paths}] and the repair write_set', () => {
  const r = gateReview(reviewInput({
    primary: primary({ outcome: 'FAIL', findings: [FINDING, { ...FINDING, id: 'F2', severity: 'minor', path: 'docs/x.md' }] }),
    second_opinion: second({ outcome: 'FAIL', findings: [{ id: 'S1', severity: 'high', path: 'skills/ship-ticket/scripts/harness.mjs' }] }),
    reconciliation: { dispositions: [
      { finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' },
      { finding_id: 'F2', source: 'primary', disposition: 'reject — factually wrong', evidence: 'harness.mjs:12 shows the premise is false' },
      { finding_id: 'S1', source: 'codex', disposition: 'fix', approach: 'fix it' },
    ] },
    repair_ownership: ['skills/ship-ticket/scripts/harness.mjs'],
  }));
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.deepEqual(r.record.findings.map(({ id, severity, paths }) => ({ id, severity, paths })), [
    { id: 'F1', severity: 'major', paths: ['skills/ship-ticket/scripts/gate.mjs'] },
    { id: 'F2', severity: 'minor', paths: ['docs/x.md'] },
    { id: 'S1', severity: 'high', paths: ['skills/ship-ticket/scripts/harness.mjs'] },
  ]);
  assert.deepEqual(r.record.write_set, r.repair.write_set, 'the record persists the accepted repair write_set');
  assert.deepEqual(r.record.write_set, ['skills/ship-ticket/scripts/gate.mjs', 'skills/ship-ticket/scripts/harness.mjs']);

  const pass = gateReview(reviewInput());
  assert.deepEqual(pass.record.findings, []);
  assert.deepEqual(pass.record.write_set, [], 'a PASS opens no repair: empty write_set, never absent');
});

test('seam: a finding with paths[] is accepted; a primary finding without severity is an incomplete contract', () => {
  const multi = gateReview(reviewInput({
    primary: primary({ outcome: 'FAIL', findings: [{ id: 'F1', severity: 'major', paths: ['a.mjs', 'b.mjs'] }] }),
    reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' }] },
  }));
  assert.equal(multi.ok, true, JSON.stringify(multi.reasons));
  assert.deepEqual(multi.record.findings[0].paths, ['a.mjs', 'b.mjs']);
  assert.deepEqual(multi.record.write_set, ['a.mjs', 'b.mjs']);
  const { severity, ...noSeverity } = FINDING;
  const r = gateReview(reviewInput({ primary: primary({ outcome: 'FAIL', findings: [noSeverity] }),
    reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' }] } }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'incomplete_contract');
});

test('seam: ship-ready unions ticket-level config.riskLabels with node risk; ui needs the parity-probe evidence', () => {
  const ui = gateShipReady({ state: shipState({ risk_labels: [], config: { riskLabels: ['ui'] }, risk_evidence: [] }), current: current() });
  refusedFor(ui, 'missing_risk_evidence');
  assert.deepEqual(ui.missing, ['parity-measurements']);
  const both = gateShipReady({ state: shipState({ risk_labels: [], config: { riskLabels: ['ui'] }, nodes: { a: { risk: ['tenancy'] } },
    risk_evidence: [{ kind: 'parity-measurements', path: '.specs/design-parity/AIS-1.json' }] }), current: current() });
  refusedFor(both, 'missing_risk_evidence');
  assert.deepEqual(both.missing, ['cross-tenant-spec'], 'node risk still counts beside the ticket labels');
});

// ---------------------------------------------------------------------------
// S-01b2 P4r: the additive `title` and `suite_path` of the jest-like adapters (vitest-json, jest-json)

test('P4r delta: jest-like results carry the leaf title and the ancestor titles, and every other field is unchanged', () => {
  for (const [format, fixture] of [['vitest-json', VITEST], ['jest-json', JEST]]) {
    const p = parseRunnerOutput(format, fixture);
    const hit = byName(p, 'gate > refuses stale candidate');
    assert.equal(hit.title, 'refuses stale candidate', `${format}: the leaf title`);
    assert.deepEqual(hit.suite_path, ['gate'], `${format}: the ancestors`);
    assert.deepEqual(Object.keys(hit).sort(), ['detail', 'failure_kind', 'file', 'name', 'status', 'suite_path', 'title'], `${format}: exactly two added keys`);
    // the pre-P4r fields keep their VALUES, pinned literally (round 8, D8: comparing the parser with itself could not see a change)
    assert.deepEqual({ name: hit.name, status: hit.status, failure_kind: hit.failure_kind }, { name: 'gate > refuses stale candidate', status: 'fail', failure_kind: 'assertion' }, `${format}: the failed assertion`);
    assert.match(hit.detail, format === 'vitest-json' ? /^AssertionError: expected true to be false/ : /^Error: expect\(received\)\.toBe/, `${format}: its failure message`);
    const thrown = byName(p, 'gate > throws'), passed = byName(p, 'gate > passes');
    assert.deepEqual([thrown.status, thrown.failure_kind], ['fail', 'runtime'], `${format}: a runtime failure`); assert.match(thrown.detail, /TypeError: Cannot read properties/, format);
    assert.deepEqual([passed.status, passed.failure_kind, passed.detail], ['pass', null, null], `${format}: a pass carries no failure`);
    // a suite that failed to load has no test title: its result keeps the pre-P4r shape
    const load = p.results.find((r) => r.failure_kind === 'load');
    assert.deepEqual(Object.keys(load).sort(), ['detail', 'failure_kind', 'file', 'name', 'status']);
  }
});

test('P4r delta: RED and proof outcomes are identical with and without the added fields', () => {
  const p = parseRunnerOutput('vitest-json', VITEST);
  const stripped = { supported: true, results: p.results.map(({ title: _t, suite_path: _s, ...rest }) => rest) };
  for (const spec of [{ file: 'src/gate.test.ts', name: 'gate > refuses stale candidate' }, { file: 'src/gate.test.ts', name: 'gate > passes' }, { file: 'src/load.test.ts', name: 'loads' }, { file: 'src/gate.test.ts', name: 'nope' }]) {
    const old = findSpec(spec, stripped.results), now = findSpec(spec, p.results);
    const old_ = (x) => x && { name: x.name, file: x.file, status: x.status, failure_kind: x.failure_kind, detail: x.detail };
    assert.deepEqual({ hit: old_(now.hit), load: old_(now.load) }, { hit: old_(old.hit), load: old_(old.load) }, spec.name);
    assert.equal(specStatus(spec, p), specStatus(spec, stripped), spec.name);
  }
  // pinned literally too, so a change to the shared fields shows here (D8)
  for (const [spec, want] of [[{ file: 'src/gate.test.ts', name: 'gate > refuses stale candidate' }, ['fail', 'assertion']], [{ file: 'src/gate.test.ts', name: 'gate > passes' }, ['pass', null]]]) {
    const now = findSpec(spec, p.results);
    assert.deepEqual([now.hit?.status, now.hit?.failure_kind], want, spec.name);
  }
});

// STAB-410 F-1: the Angular `@angular/build:unit-test` builder (`nx test <project> --reporters=json --outputFile=<tmp>`)
// writes jest-shaped JSON that the `sh -c` wrapper in execution-harness.md prints alone. The raw run output of TICKET-C
// was not retained; this fixture is RECONSTRUCTED to the documented parseJestLike shape from the spec path and test name
// recorded in the accepted `gate red` evidence (stab410-evidence/gate-red.out). Only the class name was neutralised for
// this public repository (the original product class name is not reproduced); the structure is unchanged.
const NG_SPEC = 'apps/storefront/src/app/core/data/store-orders.service.spec.ts';
const NG_NAME = 'OrdersService.track — bounded timeout (TICKET-C) > a stalled lookup resolves null after 30s and cancels the request';
const NG_JSON = JSON.stringify({
  numTotalTests: 1, numFailedTests: 1, numPassedTests: 0,
  testResults: [{
    name: `/workspace/${NG_SPEC}`, status: 'failed',
    assertionResults: [{
      ancestorTitles: ['OrdersService.track — bounded timeout (TICKET-C)'],
      title: 'a stalled lookup resolves null after 30s and cancels the request',
      status: 'failed',
      failureMessages: ['AssertionError: expected undefined to be null'],
      failureDetails: [{ matcherResult: { pass: false } }],
    }],
  }],
});

test('STAB-410 F-1: Angular unit-test-builder JSON parses via vitest-json and satisfies RED for the real spec path', () => {
  const p = parseRunnerOutput('vitest-json', NG_JSON);
  assert.equal(p.supported, true);
  assert.equal(p.results.length, 1);
  assert.equal(p.results[0].name, NG_NAME);
  assert.equal(p.results[0].status, 'fail');
  assert.equal(p.results[0].failure_kind, 'assertion');
  const { hit } = findSpec({ file: NG_SPEC, name: NG_NAME }, p.results);
  assert.equal(hit?.status, 'fail', 'the workspace-relative spec path matches the absolute path the runner printed');
  assert.equal(specStatus({ file: NG_SPEC, name: NG_NAME }, p), 'fail');
  // the same text with Nx banner lines in front is not valid JSON: the reason the wrapper prints only the report file
  assert.equal(parseRunnerOutput('vitest-json', `> nx run storefront:test\n${NG_JSON}`).supported, false);
});

// ---------------------------------------------------------------------------
// ASTF-127 (B04): meaningful dispositions (BRD 12.5, 9.7)

const dispInput = (disposition, extra = {}, findingOver = {}) => reviewInput({
  primary: primary({ outcome: 'FAIL', findings: [{ ...FINDING, ...findingOver }] }),
  reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition, ...(disposition === 'fix' ? { approach: 'fix it' } : {}), ...extra }] },
});

test('P1 gate probe: a gibberish disposition with no evidence is refused', () => {
  const r = gateReview(dispInput('whatever'));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'invalid_disposition');
});

test('P1 gate probe: a reject without evidence (absent or blank) is refused', () => {
  for (const extra of [{}, { evidence: '' }, { evidence: '   ' }]) {
    assert.equal(gateReview(dispInput('reject — factually wrong', extra)).code, 'invalid_disposition');
  }
});

test('a justified contrary finding passes: canonical vocabulary with evidence is accepted and recorded', () => {
  const r = gateReview(dispInput('reject — factually wrong', { evidence: 'gate.mjs:12 shows the premise is false' }));
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(r.record.findings[0].disposition, 'reject — factually wrong');
  const na = gateReview(dispInput('not applicable', { evidence: 'BE-SEC-1: no input crosses this boundary' }, { severity: 'minor' }));
  assert.equal(na.ok, true);
  const oos = gateReview(dispInput('reject — out of scope', { evidence: 'follow-up ASTF-9 opened; within ship threshold' }, { severity: 'minor' }));
  assert.equal(oos.ok, true);
});

test('a non-canonical action is refused even with evidence (defer, duplicate, human waiver)', () => {
  for (const d of ['defer', 'duplicate of F1', 'reject', 'human waiver', 'FIX']) {
    assert.equal(gateReview(dispInput(d, { evidence: 'x:1' })).code, 'invalid_disposition', d);
  }
});

test('a blocker or major cannot be shipped around as out of scope; a second-opinion blocker is judged the same way', () => {
  const r = gateReview(dispInput('reject — out of scope', { evidence: 'follow-up ASTF-9' }));
  assert.equal(r.code, 'invalid_disposition');
  const so = gateReview(reviewInput({
    second_opinion: second({ outcome: 'FAIL', findings: [{ id: 'S1', severity: 'blocker', path: 'a.mjs' }] }),
    reconciliation: { dispositions: [{ finding_id: 'S1', source: 'codex', disposition: 'reject — out of scope', evidence: 'later' }] },
  }));
  assert.equal(so.code, 'invalid_disposition');
});

test('a primary PASS cannot hide a second-opinion finding disposed fix', () => {
  const r = gateReview(reviewInput({
    second_opinion: second({ outcome: 'FAIL', findings: [{ id: 'S1', severity: 'major', path: 'a.mjs' }] }),
    reconciliation: { dispositions: [{ finding_id: 'S1', source: 'codex', disposition: 'fix', approach: 'fix it' }] },
  }));
  assert.equal(r.code, 'outcome_inconsistent');
});

test('ship-ready refuses an accepted chain that carries an unresolved blocker/major', () => {
  const chain = (disposition) => [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: 'sha256:c1', reviewer_identity: 'claude-opus:review-1',
    second_opinion_route: 'codex', graded_artifacts: { parity: 'sha256:p1' }, findings: [{ id: 'S1', source: 'codex', severity: 'major', paths: [], disposition }] }];
  refusedFor(gateShipReady({ state: shipState({ review_chain: chain('reject — out of scope') }), current: current() }), 'unresolved_blocker');
  refusedFor(gateShipReady({ state: shipState({ review_chain: chain('whatever') }), current: current() }), 'unresolved_blocker');
  assert.equal(gateShipReady({ state: shipState({ review_chain: chain('reject — factually wrong') }), current: current() }).ok, true);
});

test('severity is normalized and an unknown one counts as blocking; duplicate disposition rows are refused', () => {
  const oos = { evidence: 'follow-up ASTF-9' };
  assert.equal(gateReview(dispInput('reject — out of scope', oos, { severity: ' Major ' })).code, 'invalid_disposition');
  const noSev = gateReview(reviewInput({
    second_opinion: second({ outcome: 'FAIL', findings: [{ id: 'S1', path: 'a.mjs' }] }),
    reconciliation: { dispositions: [{ finding_id: 'S1', source: 'codex', disposition: 'reject — out of scope', ...oos }] },
  }));
  assert.equal(noSev.code, 'invalid_disposition');
  const dup = gateReview(dispInput('fix'));
  assert.equal(dup.ok, true);
  const twice = reviewInput({ primary: primary({ outcome: 'FAIL', findings: [FINDING] }),
    reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' }, { finding_id: 'F1', source: 'primary', disposition: 'reject — factually wrong', evidence: 'x:1' }] } });
  assert.equal(gateReview(twice).code, 'invalid_disposition');
});

test('Codex P0/P1 severities block, and invisible characters are not evidence', () => {
  for (const severity of ['P0', 'p1', 'unheard-of']) {
    assert.equal(gateReview(dispInput('reject — out of scope', { evidence: 'follow-up ASTF-9' }, { severity })).code, 'invalid_disposition', severity);
  }
  assert.equal(gateReview(dispInput('reject — out of scope', { evidence: 'follow-up ASTF-9' }, { severity: 'P3' })).ok, true);
  for (const evidence of ['\u034f', '\ufe0f', '\u200b', '...']) assert.equal(gateReview(dispInput('reject — factually wrong', { evidence }, { severity: 'minor' })).code, 'invalid_disposition');
});

test('ASTF-137 (BRD 12.8): the RCA is owed at the third occurrence of a finding repaired the SAME way; a recorded different approach earns its own rounds, a reworded one never resets', () => {
  const run = (...rows) => { let chain = []; rows.forEach(([rx, row], i) => { chain = [...chain, failed(chain, rx, { id: 'F1', path: GATE, row })]; }); return findingRecurrence(chain, []).keys[0]; };
  const keyed = (rx) => ({ rx });
  // A, then A again (same approach), then A: the third occurrence of one approach
  assert.equal(run(['rx-1', { distinct: true }], ['rx-2', { repeats: 'rx-1:F1' }], ['rx-3', { repeats: 'rx-1:F1' }]).run, 3);
  // A, then a recorded DIFFERENT approach B, then B again: the third occurrence of the finding, but only the second of its approach
  const changed = run(['rx-1', { distinct: true }], ['rx-2', { repeats: 'rx-1:F1', same_approach: false }], ['rx-3', { repeats: 'rx-1:F1' }]);
  assert.deepEqual([changed.since_rca, changed.run], [3, 2], 'the finding failed three times, the approach twice: no RCA yet');
  assert.equal(findingRecurrence([failed([], 'rx-1', { id: 'F1', path: GATE, row: { distinct: true } })], []).needs_rca.length, 0);
  // a reworded repair that the reconciler judges the SAME approach keeps the run (cosmetic rewording never resets it)
  assert.equal(run(['rx-1', { distinct: true, approach: 'patch the formatter' }], ['rx-2', { repeats: 'rx-1:F1', approach: 'apply a patch in the formatter', same_approach: true }], ['rx-3', { repeats: 'rx-1:F1', approach: 'formatter patch', same_approach: true }]).run, 3);
  // the judgment is required: a repeat that does not say whether its approach changed is refused
  const { input } = fixInput([{ id: 'F1', path: GATE, row: { repeats: 'rx-1:F1', same_approach: undefined } }], { chain: [failed([], 'rx-1', { id: 'F1', path: GATE })], rx: 'rx-2' });
  input.reconciliation.dispositions[0].same_approach = undefined;
  const r = gateReview(input);
  assert.equal(r.code, 'incomplete_contract');
  assert.match(r.reasons.join(' '), /same_approach/);
});

test('ASTF-137: a finding that moves between a unit review and the final review is counted in the order it happened, not chain by chain', () => {
  const u1 = { ...failed([], 'urx-1', { id: 'F1', path: GATE, row: { distinct: true, approach: 'A' } }), seq: 1 };
  const u2 = { ...failed([u1], 'urx-2', { id: 'F1b', path: GATE, row: { repeats: 'urx-1:F1', same_approach: false, approach: 'B' } }), seq: 3 };
  const f1 = { ...failed([u1, u2], 'rx-1', { id: 'F1c', path: GATE, row: { repeats: 'urx-1:F1', same_approach: true } }), seq: 4 };
  const f2 = { review_execution: 'rx-1', kind: 'confirmation', outcome: 'FAIL', seq: 5 };
  const S = { review_chain: [f1, f2], unit_reviews: { u: { chain: [u1, u2] } } };
  const k = findingRecurrence(reviewRecordsOf(S), []).keys.find((x) => x.key === 'urx-1:F1');
  assert.equal(k.run, 3, 'A, then B, then B again twice: the third occurrence of the approach B (the final chain is not read first)');
  assert.deepEqual(findingRecurrence(reviewRecordsOf(S), []).needs_rca.map((x) => x.key), ['urx-1:F1']);
});

test('ASTF-137: a failed remedy a recorded deviation REPLACED is no longer open (it never blocks a new RCA, a generation or a RETRY forever)', () => {
  const S = (state) => ({ repairs: [{ id: 'rca-1', kind: 'rca', state, rca: {} }] });
  assert.equal(openRemedy(S('failed'))?.id, 'rca-1');
  assert.equal(openRemedy(S('replaced')), null);
});

// ------------------------------------------------------------------------------------------------- ASTF-140: canonical comparison, deterministic agreement, rejection revalidation

test('ASTF-140: canonicalJson compares CONTENT: object-key order is irrelevant at every depth, array order and values are not', () => {
  assert.equal(canonicalJson({ a: 1, b: { c: [1, 2], d: null } }), canonicalJson({ b: { d: null, c: [1, 2] }, a: 1 }));
  assert.ok(sameContent({ x: { y: 1, z: 2 } }, { x: { z: 2, y: 1 } }));
  assert.ok(!sameContent({ a: [1, 2] }, { a: [2, 1] }), 'array order is content');
  assert.ok(!sameContent({ a: 1 }, { a: '1' }), 'a changed value is not the same content');
  assert.ok(!sameContent({ a: 1 }, { a: 1, b: 2 }), 'an added key is changed content');
});

const F = (id, path, over = {}) => ({ id, severity: 'major', path, fix: 'add the guard', ...over });
const bothFail = (pf, sf) => [primary({ outcome: 'FAIL', findings: pf }), second({ outcome: 'FAIL', findings: sf, route: 'codex:gpt' })];

test('ASTF-140: no findings at all assemble to nothing to reconcile (no model is owed)', () => {
  assert.deepEqual(assembleDispositions(primary(), second()), { dispositions: [], disputed: [] });
});

test('ASTF-140: the SAME finding raised by both reviewers (content for content, id aside) is AGREED and fixed with the reviewers\' own fix as its approach; anything else is DISPUTED', () => {
  const [p, s] = bothFail([F('F1', 'src/a.mjs'), F('F2', 'src/only-primary.mjs')], [F('S1', 'src/a.mjs')]);
  const r = assembleDispositions(p, s);
  assert.deepEqual(r.dispositions.map((d) => [d.finding_id, d.source, d.disposition, d.approach]), [['F1', 'primary', 'fix', 'add the guard'], ['S1', 'codex:gpt', 'fix', 'add the guard']]);
  assert.deepEqual(r.disputed.map((d) => [d.source, d.finding.id]), [['primary', 'F2']]);
  assert.ok(r.dispositions.every((d) => /agreed/.test(d.evidence)), 'the agreement is recorded in the row');
});

test('ASTF-140: sharing a FILE is not agreement: another claim in the same file, or a directory over it, is disputed (identity is never a path heuristic)', () => {
  const [p, s] = bothFail([F('F1', 'src/a.mjs', { evidence: 'injection' })], [F('S1', 'src/a.mjs', { evidence: 'stale comment' })]);
  assert.deepEqual(assembleDispositions(p, s).disputed.map((d) => d.finding.id), ['F1', 'S1']);
  const [p2, s2] = bothFail([F('F1', 'src/')], [F('S1', 'src/a.mjs')]);
  assert.equal(assembleDispositions(p2, s2).disputed.length, 2, 'a directory does not agree with the files under it');
});

test('ASTF-140: agreement is the same whatever the key order of the artifacts', () => {
  const [p, s] = bothFail([F('F1', 'src/a.mjs')], [F('S1', 'src/a.mjs')]);
  const rev = (o) => (Array.isArray(o) ? o.map(rev) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).reverse().map(([k, v]) => [k, rev(v)])) : o);
  assert.deepEqual(assembleDispositions(rev(p), rev(s)), assembleDispositions(p, s));
});

test('ASTF-140: a PASS reviewer, a pathless or fix-less finding, and an earlier fix finding on the place are never agreed', () => {
  assert.deepEqual(assembleDispositions(primary({ outcome: 'FAIL', findings: [F('F1', 'src/a.mjs')] }), second()).disputed.map((d) => d.finding.id), ['F1'], 'the other reviewer passed: a disagreement');
  const [p2, s2] = bothFail([{ id: 'F1', severity: 'major', fix: 'x' }], [{ id: 'S1', severity: 'major', fix: 'x' }]);
  assert.equal(assembleDispositions(p2, s2).disputed.length, 2, 'no path: nothing to bind a deterministic fix to');
  const [p4, s4] = bothFail([F('F1', 'src/a.mjs', { fix: '  ' })], [F('S1', 'src/a.mjs', { fix: '  ' })]);
  assert.equal(assembleDispositions(p4, s4).disputed.length, 2, 'no stated fix: no approach to record, so the exchange gives one');
  const earlier = [{ identity: 'rx-0:F9', own: 'rx-0:F9', paths: ['src/a.mjs'] }];
  const [p3, s3] = bothFail([F('F1', 'src/a.mjs')], [F('S1', 'src/a.mjs')]);
  assert.equal(assembleDispositions(p3, s3, earlier).disputed.length, 2, 'the repeats-or-distinct judgment is the reconciler\'s');
  const [p5, s5] = bothFail([F('F1', 'src/moved.mjs')], [F('S1', 'src/moved.mjs')]);
  assert.equal(assembleDispositions(p5, s5, earlier).disputed.length, 2, 'the code may have moved: whether it repeats the earlier finding is judged, not compared by path');
});

test('ASTF-140: a single reviewer\'s findings are all its own (disputed: the existing disposition leg), never agreed with itself', () => {
  const r = assembleDispositions(primary({ outcome: 'FAIL', findings: [F('F1', 'src/a.mjs')] }), null);
  assert.deepEqual([r.dispositions.length, r.disputed.length], [0, 1]);
});

test('ASTF-140: an agreed assembly is accepted by the gate, and the approach reaches the record the RCA reads', () => {
  const [p, s] = bothFail([F('F1', 'skills/ship-ticket/scripts/gate.mjs')], [F('S1', 'skills/ship-ticket/scripts/gate.mjs')]);
  const asm = assembleDispositions(p, s);
  const r = gateReview(reviewInput({ primary: p, second_opinion: s, reconciliation: { dispositions: asm.dispositions } }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.record.fix_findings, ['F1', 'S1']);
  assert.ok(r.record.findings.every((f) => f.approach === 'add the guard'));
  assert.ok(r.repair, 'agreed findings open the repair');
});

test('ASTF-140: the record of a rejection is unchanged (no free text enters the review chain)', () => {
  const p = primary({ outcome: 'FAIL', findings: [F('F1', 'skills/ship-ticket/scripts/gate.mjs'), F('F2', 'skills/ship-ticket/scripts/other.mjs')] });
  const r = gateReview(reviewInput({ primary: p, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'guard' },
    { finding_id: 'F2', source: 'primary', disposition: 'reject — factually wrong', evidence: 'other.mjs:3 has the guard' }] } }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(Object.keys(r.record.findings.find((f) => f.id === 'F2')).sort(), ['disposition', 'id', 'paths', 'severity', 'source']);
});

// ASTF-127 residual (BRD 11.5, 12.7): a rejection is re-assessed after the repair
const rejectedChain = (paths) => [{ ...failedRecord, write_set: ['skills/ship-ticket/scripts/gate.mjs'],
  findings: [{ id: 'F1', source: 'primary', paths: ['skills/ship-ticket/scripts/gate.mjs'], disposition: 'fix' }, { id: 'F2', source: 'primary', paths, disposition: 'reject — factually wrong'}] }, repairRecord];
const confirmWith = (chain, p = {}) => confirmInput({ state: { ...reviewState(), frozen_candidate: 'sha256:c2', review_chain: chain }, primary: { ...confirmInput().primary, ...p } });

test('ASTF-140: every finding the repaired review rejected must be revalidated, whatever file it named (it can rest on code the repair never wrote)', () => {
  for (const paths of [['skills/ship-ticket/scripts/gate.mjs'], ['docs/other.md'], []]) {
    const r = gateReview(confirmWith(rejectedChain(paths)));
    assert.equal(r.code, 'incomplete_contract', JSON.stringify(paths) + JSON.stringify(r));
    assert.match(r.reasons.join(' '), /rejected finding primary:F2/);
  }
  assert.equal(gateReview(confirmWith([{ ...failedRecord, findings: [{ id: 'F1', source: 'primary', paths: ['a'], disposition: 'fix' }] }, repairRecord])).ok, true, 'no rejection, nothing owed');
});

test('ASTF-140: a revalidation needs one row with a verdict and evidence; a holding rejection confirms; a rejection that no longer holds FAILS the confirmation and is counted as its own finding', () => {
  const chain = rejectedChain(['docs/other.md']);
  const row = (over) => ({ finding_id: 'F2', source: 'primary', holds: true, evidence: 'helper.mjs:40 still has the guard', ...over });
  const rows = (...o) => ({ revalidated_rejections: o.map((x) => row(x)) });
  assert.equal(gateReview(confirmWith(chain, rows({ evidence: '' }))).code, 'incomplete_contract', 'no evidence');
  assert.equal(gateReview(confirmWith(chain, rows({ holds: 'yes' }))).code, 'incomplete_contract', 'no boolean verdict');
  assert.equal(gateReview(confirmWith(chain, rows({}, { holds: false }))).code, 'incomplete_contract', 'conflicting rows for one rejection never pass');
  const ok = gateReview(confirmWith(chain, rows({})));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.record.outcome, 'PASS');
  assert.deepEqual(ok.record.revalidated_rejections, [{ key: 'primary:F2', holds: true }]);
  const reopened = gateReview(confirmWith(chain, rows({ holds: false, evidence: 'the repair removed the guard in helper.mjs' })));
  assert.equal(reopened.ok, true);
  assert.equal(reopened.record.outcome, 'FAIL', 'a reopened rejection is a finding that stands');
  assert.deepEqual(reopened.record.reopened_rejections, [{ key: 'primary:F2', identity: 'rx-1:F2', paths: ['docs/other.md'], evidence: 'the repair removed the guard in helper.mjs' }]);
  assert.deepEqual(reopened.record.finding_keys, ['rx-1:F2'], 'it counts against its own identity (ASTF-136/137), not a shared unattributed key');
});

test('ASTF-140: a reopened rejection is a finding a later review can say it repeats (its RCA count continues); a new regression in the same confirmation still counts', () => {
  const chain = rejectedChain(['docs/other.md']);
  const row = { finding_id: 'F2', source: 'primary', holds: false, evidence: 'the guard is gone' };
  const re = gateReview(confirmWith(chain, { revalidated_rejections: [row] }));
  assert.deepEqual(earlierFixFindings([...chain, re.record]).filter((e) => e.identity === 'rx-1:F2').map((e) => e.paths), [['docs/other.md']]);
  const stray = gateReview(confirmWith(chain, { outcome: 'FAIL', failed_findings: ['NEW-REGRESSION'], revalidated_rejections: [row] }));
  assert.ok(stray.record.finding_keys.includes('rx-1:F2') && stray.record.finding_keys.includes('unattributed'), JSON.stringify(stray.record.finding_keys));
});

test('ASTF-140: naming the reopened rejection among the failed findings is not a second, unattributed failure', () => {
  const chain = rejectedChain(['docs/other.md']);
  const r = gateReview(confirmWith(chain, { outcome: 'FAIL', failed_findings: ['F2'], revalidated_rejections: [{ finding_id: 'F2', source: 'primary', holds: false, evidence: 'the guard is gone' }] }));
  assert.deepEqual(r.record.finding_keys, ['rx-1:F2']);
});

test('ASTF-140: an agreed pair is ONE identity for recurrence; a nameless primary FAIL that only reopened a rejection does not fail the fixes that held', () => {
  const [p, s] = bothFail([F('F1', 'skills/ship-ticket/scripts/gate.mjs')], [F('S1', 'skills/ship-ticket/scripts/gate.mjs')]);
  const r = gateReview(reviewInput({ primary: p, second_opinion: s, reconciliation: { dispositions: assembleDispositions(p, s).dispositions } }));
  assert.deepEqual(findingRecurrence([r.record], []).keys.map((k) => k.key), [`${r.record.review_execution}:F1`]);
  const re = gateReview(confirmWith(rejectedChain(['docs/other.md']), { outcome: 'FAIL', failed_findings: [], revalidated_rejections: [{ finding_id: 'F2', source: 'primary', holds: false, evidence: 'the guard is gone' }] }));
  assert.deepEqual(re.record.finding_keys, ['rx-1:F2']);
  const unnamed = gateReview(confirmWith(rejectedChain(['docs/other.md']), { outcome: 'FAIL', revalidated_rejections: [{ finding_id: 'F2', source: 'primary', holds: false, evidence: 'the guard is gone' }] }));
  assert.deepEqual(unnamed.record.finding_keys, ['rx-1:F1', 'rx-1:F2'], 'no list never hides a failed fix');
  // a repeat judged on one copy only still gives the pair one identity
  const one = gateReview(reviewInput({ primary: p, second_opinion: s, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'a' },
    { finding_id: 'S1', source: s.route, disposition: 'fix', approach: 'a', repeats: 'rx-0:F9', same_approach: true, evidence: 'the same defect' }] } }),
    { rcaFirst: { records: [{ review_execution: 'rx-0', kind: 'original', outcome: 'FAIL', findings: [{ id: 'F9', source: 'primary', paths: ['docs/old.md'], disposition: 'fix' }] }], generations: [] } });
  assert.equal(one.ok, true, JSON.stringify(one));
  assert.deepEqual(one.record.findings.map((f) => [f.identity, f.same_approach]), [['rx-0:F9', true], ['rx-0:F9', true]]);
});
