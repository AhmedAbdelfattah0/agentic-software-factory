/**
 * S-23-min lite: `engine-accepted.mjs view|next` (accepted-view + happy-path next). Read-only.
 *
 * Contract under test:
 * - `view` reports, for the CURRENT candidate, which phases have ACCEPTED, each with the durable record
 *   that proves it (`evidence`: file, line, JSON pointer, value), or `unknown` with the reason when the
 *   record is not durable (INIT/BUILD/RED/PROVE are settled only by a `drive` output passed with --last,
 *   used in-invocation only), or `not_accepted`.
 * - `next` prints ONE step {phase, action: run|dispatch|stop, command, role, reason, evidence} on the
 *   happy path INIT -> BUILD -> RED -> PROVE -> (REASSESS) -> REVIEW -> SHIP_READY -> owner_publish, and
 *   STOPs on owner-class state, an unknown phase, anything off the happy path, and a repeated refusal key
 *   (candidate, gate, code, subject) with no progress record in between. A stop clears only when the gate
 *   itself later accepts.
 * - Neither command writes: the state file, the engine log and the plan are byte-identical around EVERY
 *   call (asserted inside `call`, for every output path including stops and errors).
 * Every test drives the REAL engine CLI on the shared fixture (engine-test-fixture.mjs), except the block
 * marked "pure core", which feeds crafted states to the exported pure functions for classes a policy-1
 * fixture cannot reach (policy 2 reassess, untrusted authority, live attempts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, passReview, failReview, confirmReview, primaryReview, secondOpinion } from './engine-test-fixture.mjs';
import { acceptedView, nextStep, readRun, PHASES } from './engine-accepted.mjs';
import { status } from './run-engine.mjs';
import * as SP from './security-plan.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment';
const CLI = fileURLToPath(new URL('./engine-accepted.mjs', import.meta.url));
const SPEC = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\n`
  + `test('fails on assertion', () => { assert.equal(existsSync('src/p.txt'), true); });\n`;
const RED_SPECS = [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }];
const TAP_RUNNER = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'spec/red.test.mjs'], format: 'tap' };

const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const digest = (f) => (existsSync(f) ? createHash('sha256').update(readFileSync(f)).digest('hex') : null);
const engineFiles = (fx) => [fx.stateFile(), fx.engineLog(), fx.planFile, fx.lockFile()];

/** Run `engine-accepted.mjs <cmd>` and assert it wrote none of the engine's files (every call, every path). */
function call(fx, cmd, { last, runId = 'run-1', extra = [] } = {}) {
  const before = engineFiles(fx).map(digest);
  const args = [CLI, cmd, '--repo', fx.repo, '--ticket', 'T-1', '--run-id', runId, ...(last ? ['--last', last] : []), ...extra];
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', env: fx.env, timeout: 60000 });
  assert.deepEqual(engineFiles(fx).map(digest), before, `${cmd} changed an engine file: ${r.stdout}${r.stderr}`);
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { status: r.status, out, stdout: r.stdout, stderr: r.stderr };
}
const next = (fx, o) => call(fx, 'next', o);
const view = (fx, o) => call(fx, 'view', o);
let saved = 0;
/** Run the engine's drive and keep its stdout as the --last file. */
function drive(fx) {
  const r = fx.cli('drive');
  const file = join(fx.root, `drive-${++saved}.json`);
  writeFileSync(file, r.stdout);
  return { r, file };
}
const phaseOf = (v, p) => v.phases.find(x => x.phase === p);
const step = (n) => ({ phase: n.out?.phase, action: n.out?.action, cmd: n.out?.command?.cmd ?? null, role: n.out?.role ?? null });
/** ASTF-126: `next` names the pre-review prove before a review; run it. */
function proveNamed(fx, opts) {
  assert.deepEqual(step(next(fx, opts)), { phase: 'REVIEW', action: 'run', cmd: 'gate prove', role: null });
  ok(fx.gate('prove', {}));
}
/** A STOP: exit 2, action stop, the code, and no command. */
function stopped(n, code, phase) {
  assert.equal(n.status, 2, n.stdout + n.stderr);
  assert.equal(n.out?.action, 'stop', n.stdout);
  assert.equal(n.out?.code, code, n.stdout);
  if (phase) assert.equal(n.out?.phase, phase, n.stdout);
  assert.equal(n.out?.command, null);
}
/** Every state evidence item names a line of the state file that holds exactly that key and value. */
function evidenceHolds(fx, items) {
  const lines = readFileSync(fx.stateFile(), 'utf8').split('\n');
  const state = items.filter(e => e.source === 'state');
  assert.ok(state.length > 0, 'at least one state record is cited');
  for (const e of state) {
    assert.ok(Number.isInteger(e.line), JSON.stringify(e));
    const key = e.pointer.split('/').at(-1);
    assert.ok(lines[e.line - 1].includes(`${JSON.stringify(key)}: ${JSON.stringify(e.value)}`), `${e.at} is not ${key}=${JSON.stringify(e.value)}: ${lines[e.line - 1]}`);
    assert.equal(e.at, `${fx.stateFile()}:${e.line}`);
  }
}

/** RED node r (spec fails until p exists), production node p, PROVE node q; optional audit record and proof flag. */
function happy(t, { audit = false, config = {} } = {}) {
  const fx = fixture(t, { commit: true, config: { testCommands: { unit: TAP_RUNNER }, ...(audit ? { auditRecord: true } : {}), ...config },
    nodes: [{ id: 'r', writes: ['src/r.txt'], redSpecs: RED_SPECS }, { id: 'p', deps: ['r'], writes: ['src/p.txt'] },
      { id: 'q', deps: ['p'], phase: 'PROVE', writes: ['src/q.txt'] }],
    behaviour: { r: { write: { 'src/r.txt': 'r1' } }, p: { write: { 'src/p.txt': 'p1' } }, q: { write: { 'src/q.txt': 'q1' } } } });
  mkdirSync(join(fx.repo, 'spec'), { recursive: true });
  writeFileSync(join(fx.repo, 'spec', 'red.test.mjs'), SPEC);
  return fx;
}

/** One node a; its proof command fails while the file named by PROOF_FLAG (<root>/proof-fails, outside the candidate) exists. */
function flagged(t, opts) {
  const fx = fixture(t, { commit: true, ...(opts?.behaviour ? { behaviour: opts.behaviour } : {}), config: { ...(opts?.audit ? { auditRecord: true } : {}),
    testCommands: { proof: { cmd: process.execPath, args: ['-e', 'process.exit(require("node:fs").existsSync(process.env.PROOF_FLAG ?? "") ? 1 : 0)'] } } } });
  fx.flag = join(fx.root, 'proof-fails');
  fx.env.PROOF_FLAG = fx.flag;
  return fx;
}

// ------------------------------------------------------------------ T1 happy path to owner_publish (audit record off and on)

for (const audit of [false, true]) {
  test(`T1 next names every happy-path step from INIT to owner_publish (auditRecord ${audit})`, { skip: WIN_SKIP }, async (t) => {
    const fx = happy(t, { audit });
    let n = next(fx);
    ok(n, 'no state yet');
    assert.deepEqual(step(n), { phase: 'INIT', action: 'run', cmd: 'init', role: null });
    ok(fx.cli('init', { dag: fx.dagFile }));

    stopped(next(fx), 'acceptance_unknown', 'INIT');
    assert.equal(next(fx).out.facts.settle_with.cmd, 'drive', 'the stop names the engine command whose output settles INIT');

    const d1 = drive(fx);
    ok(d1.r);
    n = next(fx, { last: d1.file });
    ok(n);
    assert.deepEqual(step(n), { phase: 'RED', action: 'run', cmd: 'gate red', role: null });
    assert.deepEqual(n.out.command.input, { node: 'r', command: 'unit' });
    ok(fx.gate('red', n.out.command.input));

    n = next(fx, { last: d1.file });
    ok(n);
    assert.deepEqual(step(n), { phase: 'BUILD', action: 'run', cmd: 'drive', role: 'builder' });
    const d2 = drive(fx);
    ok(d2.r);
    assert.equal(d2.r.out.outcome, 'done');

    proveNamed(fx, { last: d2.file });
    n = next(fx, { last: d2.file });
    ok(n);
    assert.deepEqual(step(n), { phase: 'REVIEW', action: 'dispatch', cmd: 'gate review', role: 'reviewer' });
    const cand = fx.candidate();
    assert.equal(n.out.facts.candidate_id, cand);
    assert.ok(n.out.facts.excluded_reviewers.length > 0, 'the builder identities a reviewer must not be');
    ok(fx.gate('review', passReview('rx-1', cand)));

    n = next(fx, { last: d2.file });
    ok(n);
    assert.deepEqual(step(n), { phase: 'SHIP_READY', action: 'run', cmd: 'gate ship-ready', role: null });
    ok(fx.gate('ship-ready', n.out.command.input));

    n = next(fx, { last: d2.file });
    stopped(n, 'owner_publish', 'owner_publish');
    assert.equal(n.out.stop_class, 'owner');

    const v = view(fx, { last: d2.file });
    ok(v);
    assert.deepEqual(v.out.phases.map(p => [p.phase, p.state]), [['INIT', 'accepted'], ['BUILD', 'accepted'], ['RED', 'accepted'],
      ['PROVE', 'accepted'], ['REASSESS', 'not_applicable'], ['REVIEW', 'accepted'], ['SHIP_READY', 'accepted']]);
    assert.equal(v.out.candidate.id, cand);
    for (const p of ['RED', 'REVIEW', 'SHIP_READY']) evidenceHolds(fx, phaseOf(v.out, p).evidence);
    assert.ok(phaseOf(v.out, 'BUILD').evidence.some(e => e.source === 'last' && e.file === d2.file), 'BUILD cites the drive output it was settled by');
  });
}

// ------------------------------------------------------------------ unknown => stop; a stale --last is never acceptance

test('T2 INIT, BUILD, RED and PROVE are unknown from state alone, and a --last that no longer matches the state settles nothing', { skip: WIN_SKIP }, async (t) => {
  const fx = happy(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d1 = drive(fx);
  ok(fx.gate('red', { node: 'r', command: 'unit' }));
  const d2 = drive(fx);
  assert.equal(d2.r.out.outcome, 'done');

  const v = view(fx);
  ok(v);
  assert.deepEqual(['INIT', 'BUILD', 'RED', 'PROVE'].map(p => phaseOf(v.out, p).state), ['unknown', 'unknown', 'unknown', 'unknown']);
  for (const p of ['INIT', 'BUILD', 'RED', 'PROVE']) assert.ok(phaseOf(v.out, p).reason.length > 0);
  stopped(next(fx), 'acceptance_unknown', 'INIT');

  // d1 was printed while p and q were pending: the state has moved on, so it is stale and settles nothing
  const stale = view(fx, { last: d1.file });
  assert.equal(stale.out.last.usable, false);
  assert.match(stale.out.last.reason, /node/);
  assert.equal(phaseOf(stale.out, 'INIT').state, 'unknown');
  stopped(next(fx, { last: d1.file }), 'acceptance_unknown', 'INIT');

  // an unreadable or non-drive --last is reported, never trusted
  const missing = view(fx, { last: join(fx.root, 'nope.json') });
  ok(missing);
  assert.equal(missing.out.last.usable, false);
  const statusOut = join(fx.root, 'status.json');
  writeFileSync(statusOut, fx.cli('status').stdout);
  assert.equal(view(fx, { last: statusOut }).out.last.usable, false, 'a status (or resume) output is not a drive output');
  stopped(next(fx, { last: statusOut }), 'acceptance_unknown', 'INIT');
});

test('T2 when the last BUILD node owes RED and only a PROVE node waits on it, the unknown BUILD stop is settled by gate red, not by a drive that cannot finish', { skip: WIN_SKIP }, async (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { unit: TAP_RUNNER } },
    nodes: [{ id: 'r', writes: ['src/r.txt'], redSpecs: RED_SPECS }, { id: 'q', deps: ['r'], phase: 'PROVE', writes: ['src/p.txt'] }],
    behaviour: { r: { write: { 'src/r.txt': 'r1' } }, q: { write: { 'src/p.txt': 'q1' } } } });
  mkdirSync(join(fx.repo, 'spec'), { recursive: true });
  writeFileSync(join(fx.repo, 'spec', 'red.test.mjs'), SPEC);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d1 = drive(fx);
  assert.equal(d1.r.out.outcome, 'waiting');
  assert.deepEqual(d1.r.out.red_pending, ['r']);
  const n = next(fx, { last: d1.file });
  stopped(n, 'acceptance_unknown', 'BUILD');
  assert.equal(n.out.facts.settle_with.cmd, 'gate red');
  assert.deepEqual(n.out.facts.settle_with.input, { node: 'r', command: 'unit' });
  ok(fx.gate('red', n.out.facts.settle_with.input));
  const after = next(fx, { last: d1.file });
  stopped(after, 'acceptance_unknown', 'BUILD');
  assert.equal(after.out.facts.settle_with.cmd, 'drive', 'RED is no longer owed: a drive can now finish');
  const d2 = drive(fx);
  assert.equal(d2.r.out.outcome, 'done');
  proveNamed(fx, { last: d2.file });
  assert.deepEqual(step(next(fx, { last: d2.file })), { phase: 'REVIEW', action: 'dispatch', cmd: 'gate review', role: 'reviewer' });
});

// ------------------------------------------------------------------ ok:true is not acceptance

test('T3 an ok:true review_terminal is not REVIEW acceptance: next stops for the owner', { skip: WIN_SKIP }, async (t) => {
  const fx = flagged(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = drive(fx);
  const c = fx.candidate();
  const terminal = fx.gate('review', { review_execution: 'rx-1', kind: 'original',
    primary: primaryReview(c, { outcome: 'FAIL', overflow: true, findings: [{ id: 'F1', severity: 'major', path: 'src/a.txt' }],
      acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/a.txt' }] }),
    second_opinion: secondOpinion(c), reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' }] } });
  assert.equal(terminal.out?.ok, true, terminal.stdout);
  assert.equal(terminal.out?.code, 'review_terminal');
  const v = view(fx, { last: d.file });
  assert.equal(phaseOf(v.out, 'REVIEW').state, 'not_accepted');
  assert.equal(phaseOf(v.out, 'REVIEW').code, 'review_terminal');
  evidenceHolds(fx, phaseOf(v.out, 'REVIEW').evidence);
  const n = next(fx, { last: d.file });
  stopped(n, 'review_terminal', 'REVIEW');
  assert.equal(n.out.stop_class, 'owner');
});

test('T3 an accepted FAIL original is not acceptance; the repair and its confirmation are off the happy path until a PASS confirmation', { skip: WIN_SKIP }, async (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } },
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d1 = drive(fx);
  const c1 = fx.candidate();
  const fail = fx.gate('review', failReview('rx-1', c1, 'src/a.txt', fx.prompt('fix')));
  assert.equal(fail.out?.ok, true);
  assert.equal(fail.out?.code, 'review_accepted', 'the gate accepted the FAIL record');
  const owed = view(fx, { last: d1.file }).out;
  assert.equal(phaseOf(owed, 'REVIEW').state, 'not_accepted');
  assert.equal(phaseOf(owed, 'REVIEW').code, 'repair_owed');
  evidenceHolds(fx, phaseOf(owed, 'REVIEW').evidence);
  // the enqueued repair changed the state after d1: d1 settles nothing, so the first phase in order is unknown
  assert.equal(owed.last.usable, false);
  stopped(next(fx, { last: d1.file }), 'acceptance_unknown', 'INIT');

  const d2 = drive(fx); // dispatches the finding-bound repair
  ok(d2.r);
  assert.equal(phaseOf(view(fx, { last: d2.file }).out, 'REVIEW').code, 'prove_owed');
  proveNamed(fx, { last: d2.file }); // the repaired candidate is proved before its confirmation
  assert.equal(phaseOf(view(fx, { last: d2.file }).out, 'REVIEW').code, 'confirmation_owed');
  // PR-5 (S7a): a recorded repair owes its targeted confirmation, which next now names (dispatch), no longer a stop
  const conf = next(fx, { last: d2.file });
  assert.equal(conf.status, 0, conf.stdout + conf.stderr);
  assert.equal(conf.out?.action, 'dispatch', conf.stdout);
  assert.equal(conf.out?.phase, 'REVIEW');
  assert.equal(conf.out?.command?.cmd, 'gate review');
  assert.deepEqual(conf.out?.command?.input, { kind: 'confirmation', review_execution: 'rx-1' });

  const c2 = fx.candidate();
  ok(fx.gate('review', confirmReview('rx-1', c2)));
  const v = view(fx, { last: d2.file });
  assert.equal(phaseOf(v.out, 'REVIEW').state, 'accepted');
  assert.equal(v.out.candidate.id, c2);
  evidenceHolds(fx, phaseOf(v.out, 'REVIEW').evidence);
  assert.deepEqual(step(next(fx, { last: d2.file })), { phase: 'SHIP_READY', action: 'run', cmd: 'gate ship-ready', role: null });
});

// ------------------------------------------------------------------ SHIP_READY ordering trap

test('T4 SHIP_READY reads the LATEST ship-ready GATE note: a later refusal un-accepts it although S.ship_ready still names the candidate', { skip: WIN_SKIP }, async (t) => {
  const fx = flagged(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = drive(fx);
  const c = fx.candidate();
  ok(fx.gate('review', passReview('rx-1', c)));
  ok(fx.gate('ship-ready', {}));
  ok(fx.gate('ship-ready', {}), 'a repeated success writes no second SHIP_READY note');
  let v = view(fx, { last: d.file });
  assert.equal(phaseOf(v.out, 'SHIP_READY').state, 'accepted');
  evidenceHolds(fx, phaseOf(v.out, 'SHIP_READY').evidence);
  const shipNotes = fx.readState().events.filter(e => e.type === 'SHIP_READY');
  assert.equal(shipNotes.length, 1);
  const latestGate = fx.readState().events.filter(e => e.type === 'GATE' && e.gate === 'ship-ready').at(-1);
  assert.ok(phaseOf(v.out, 'SHIP_READY').evidence.some(e => e.pointer.endsWith('/ok') && e.seq === latestGate.seq), 'cites the latest GATE note, not the SHIP_READY note');

  const altered = fx.gate('ship-ready', { exclusions: ['.specs/plans/T-1.md'] });
  assert.equal(altered.out?.code, 'exclusions_altered');
  assert.equal(fx.readState().ship_ready.candidate_id, c, 'the trap: the state record still names the candidate');
  v = view(fx, { last: d.file });
  assert.equal(phaseOf(v.out, 'SHIP_READY').state, 'not_accepted');
  assert.equal(phaseOf(v.out, 'SHIP_READY').code, 'exclusions_altered');
  const n = next(fx, { last: d.file });
  stopped(n, 'gate_refused', 'SHIP_READY');
  assert.deepEqual(n.out.facts.key, { candidate_id: c, gate: 'ship-ready', code: 'exclusions_altered', subject: 'run' });
});

// ------------------------------------------------------------------ refusals: first refusal stops, repeat is no_progress, only the gate's acceptance clears

test('T5 next never re-names a gate that refused; the same key twice with no progress is no_progress; unrelated notes never clear it; only the gate\'s own acceptance does', { skip: WIN_SKIP }, async (t) => {
  const fx = flagged(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = drive(fx);
  const c = fx.candidate();
  ok(fx.gate('review', passReview('rx-1', c)));
  writeFileSync(fx.flag, '');
  assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base moves'], { cwd: fx.repo }).status, 0);
  assert.equal(fx.candidate(), c);
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'proof_failed'); // ASTF-126: ship-ready proves the moved base itself
  let n = next(fx, { last: d.file });
  stopped(n, 'gate_refused', 'SHIP_READY');
  assert.equal(n.out.stop_class, 'refused');
  assert.deepEqual(n.out.facts.key, { candidate_id: c, gate: 'ship-ready', code: 'proof_failed', subject: 'run' });
  assert.match(n.out.facts.at[0], /engine\.jsonl:\d+$/, 'the key\'s candidate comes from the engine log row');
  // B59 (ASTF-183): the failed proof is held on the unchanged candidate: the next refusals carry proof_failure_unresolved
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'proof_failure_unresolved');
  stopped(next(fx, { last: d.file }), 'gate_refused', 'SHIP_READY');
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'proof_failure_unresolved');
  assert.ok(fx.readState().events.some(e => e.type === 'PROOF_FAILED'), 'the failure note is not progress');
  n = next(fx, { last: d.file });
  stopped(n, 'no_progress', 'SHIP_READY');
  assert.deepEqual(n.out.facts.key, { candidate_id: c, gate: 'ship-ready', code: 'proof_failure_unresolved', subject: 'run' });

  ok(fx.cli('resume')); // unrelated records: a RESUME note and another gate's refusal
  assert.equal(fx.gate('review', passReview('rx-2', c)).out?.ok, false);
  stopped(next(fx, { last: d.file }), 'no_progress', 'SHIP_READY');
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'proof_failure_unresolved');
  stopped(next(fx, { last: d.file }), 'no_progress', 'SHIP_READY');

  rmSync(fx.flag);
  const failure = fx.readState().proof_failures[0].id;
  ok(fx.gate('ship-ready', { proof_diagnosis: { failure, classification: 'transient_infrastructure', diagnosis: 'the flag file was a leftover of another run', remediation: 'removed it' } }));
  stopped(next(fx, { last: d.file }), 'owner_publish', 'owner_publish');
});

test('T5 a refusal on another candidate is another key (gate_refused, not no_progress); the same candidate again is no_progress', { skip: WIN_SKIP }, async (t) => {
  const fx = flagged(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = drive(fx);
  const noSecond = (rx, c) => ({ ...passReview(rx, c), second_opinion: null });
  const c1 = fx.candidate();
  assert.equal(fx.gate('review', noSecond('rx-1', c1)).out?.code, 'missing_second_opinion');
  writeFileSync(join(fx.repo, 'src', 'extra.txt'), 'x'); // owned by no node: no drift, a new candidate
  const c2 = fx.candidate();
  assert.notEqual(c2, c1);
  assert.equal(fx.gate('review', noSecond('rx-1', c2)).out?.code, 'missing_second_opinion');
  let n = next(fx, { last: d.file });
  stopped(n, 'gate_refused', 'REVIEW');
  assert.equal(n.out.facts.key.candidate_id, c2);
  assert.equal(fx.gate('review', noSecond('rx-2', c2)).out?.code, 'missing_second_opinion');
  n = next(fx, { last: d.file });
  stopped(n, 'no_progress', 'REVIEW');
  assert.equal(n.out.facts.key.subject, '*');
});

test('T5 a caller-chosen review_execution is never the subject, with the audit record on too: another execution on the same candidate is still the same key', { skip: WIN_SKIP }, async (t) => {
  const fx = flagged(t, { audit: true });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = drive(fx);
  const noSecond = (rx, c) => ({ ...passReview(rx, c), second_opinion: null });
  const c = fx.candidate();
  assert.equal(fx.gate('review', noSecond('rx-1', c)).out?.code, 'missing_second_opinion');
  assert.equal(fx.gate('review', noSecond('rx-2', c)).out?.code, 'missing_second_opinion');
  assert.ok(fx.readState().events.some(e => e.type === 'GATE' && e.review_execution === 'rx-2'), 'the audit record carries the execution');
  const n = next(fx, { last: d.file });
  stopped(n, 'no_progress', 'REVIEW');
  assert.deepEqual(n.out.facts.key, { candidate_id: c, gate: 'review', code: 'missing_second_opinion', subject: '*' });
});

// ------------------------------------------------------------------ freshness: a stale --last never advances (Round 1 E1/E1b/E2/E3)

test('T9 after the drive, a moved plan narrative or DAG is an owner stop and a drifted node file is unknown (settle with drive): next never dispatches a reviewer or names ship-ready then', { skip: WIN_SKIP }, async (t) => {
  const fx = happy(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  drive(fx);
  ok(fx.gate('red', { node: 'r', command: 'unit' }));
  const d = drive(fx);
  assert.equal(d.r.out.outcome, 'done');
  proveNamed(fx, { last: d.file });
  assert.equal(step(next(fx, { last: d.file })).action, 'dispatch', 'control: fresh, the reviewer dispatch is named');
  const edit = (file, from, to) => { const before = readFileSync(file); writeFileSync(file, before.toString('utf8').replace(from, to)); return () => writeFileSync(file, before); };
  for (const [name, apply, code] of [['E1 plan narrative edited after approval', () => edit(fx.planFile, 'Approved narrative.', 'Edited after approval.'), 'approval_mismatch'],
    ['E2 DAG bytes edited', () => edit(fx.dagFile, '"width": 2', '"width": 1'), 'dag_mismatch']]) {
    const undo = apply();
    const n = next(fx, { last: d.file });
    stopped(n, code, 'INIT');
    assert.equal(n.out.stop_class, 'owner', name);
    assert.equal(view(fx, { last: d.file }).out.last.usable, false, name);
    undo();
  }
  const undoDrift = edit(join(fx.repo, 'src', 'p.txt'), 'p1', 'hand edit'); // E3
  const drifted = next(fx, { last: d.file });
  stopped(drifted, 'acceptance_unknown', 'INIT');
  assert.match(drifted.out.reason, /changed since: node input\/output fingerprints drifted: p/);
  assert.equal(drifted.out.facts.settle_with.cmd, 'drive', 'node drift is settled by a drive (it re-runs the stale closure)');
  undoDrift();
  assert.equal(step(next(fx, { last: d.file })).action, 'dispatch', 'restored: fresh again');

  ok(fx.gate('review', passReview('rx-1', fx.candidate())));
  assert.equal(step(next(fx, { last: d.file })).cmd, 'gate ship-ready');
  const undo = edit(fx.planFile, 'Approved narrative.', 'Edited after review.'); // E1b
  stopped(next(fx, { last: d.file }), 'approval_mismatch', 'INIT');
  undo();
});

test('T9 --last hardening: oversize, malformed and inconsistent drive outputs are reported unusable (exit 0, never a crash)', { skip: WIN_SKIP }, async (t) => {
  const fx = flagged(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = drive(fx);
  const real = JSON.parse(readFileSync(d.file, 'utf8'));
  const write = (name, value) => { const f = join(fx.root, name); writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value)); return f; };
  const bad = {
    huge: write('huge.json', JSON.stringify({ ...real, pad: 'x'.repeat(300 * 1024) })),
    judgmentsString: write('j.json', { ...real, judgments: 'none' }),
    judgmentEntry: write('je.json', { ...real, judgments: [42] }),
    repairsObject: write('r.json', { ...real, repairs: {} }),
    nodeNoState: write('n.json', { ...real, nodes: { a: {} } }),
    nodesNull: write('nn.json', { ...real, nodes: null }),
    judgmentEntryConsistent: write('jc.json', { ...real, outcome: 'judgment', judgments: [42] }),
    outcomeOdd: write('o.json', { ...real, outcome: 'finished' }),
    judgmentNoJudgments: write('jn.json', { ...real, outcome: 'judgment', judgments: [] }),
    statusKeys: write('s.json', { ...real, base: {} }),
    otherRun: write('or.json', { ...real, run_id: 'run-2' }),
    notJson: write('x.json', '{'),
  };
  for (const [name, file] of Object.entries(bad)) {
    const v = view(fx, { last: file });
    assert.equal(v.status, 0, `${name}: ${v.stderr}`);
    assert.equal(v.out.last.usable, false, name);
    stopped(next(fx, { last: file }), 'acceptance_unknown', 'INIT');
  }
  assert.equal(view(fx, { last: d.file }).out.last.usable, true, 'control: the real drive output is usable');
});

// ------------------------------------------------------------------ hard stops on the real engine

test('T6 hard stops: run mismatch, a candidate moved after review (RETRY authority), and the binding judgment of a FRESH drive output after a plan or DAG edit (an owner stop, never a drive loop)', { skip: WIN_SKIP }, async (t) => {
  const fx = flagged(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const n0 = next(fx, { runId: 'run-2' });
  stopped(n0, 'run_mismatch');
  assert.equal(n0.out.stop_class, 'owner');

  const d = drive(fx);
  const c = fx.candidate();
  ok(fx.gate('review', passReview('rx-1', c)));
  writeFileSync(join(fx.repo, 'src', 'extra.txt'), 'moved');
  const moved = next(fx, { last: d.file });
  stopped(moved, 'candidate_moved', 'REVIEW');
  assert.equal(moved.out.stop_class, 'owner');
  rmSync(join(fx.repo, 'src', 'extra.txt'));

  for (const [file, from, to, code] of [[fx.planFile, 'Approved narrative.', 'Edited after approval.', 'approval_mismatch'], [fx.dagFile, '"width": 2', '"width": 1', 'dag_mismatch']]) {
    const before = readFileSync(file);
    writeFileSync(file, before.toString('utf8').replace(from, to));
    const unbound = drive(fx); // drive without --dag reads the bound DAG file
    assert.equal(unbound.r.out?.outcome, 'judgment');
    assert.ok(unbound.r.out.judgments.some(j => j.code === code), unbound.r.stdout);
    assert.equal(view(fx, { last: unbound.file }).out.last.usable, true, 'a refusal carrying a binding judgment is never read as stale');
    const n = next(fx, { last: unbound.file });
    stopped(n, code, 'INIT');
    assert.equal(n.out.stop_class, 'owner');
    writeFileSync(file, before);
  }
  // ASTF-133: an edit of the approved objective (the narrative) or the DAG bytes still stops above; a technical deviation takes the
  // recorded route instead: engine state only, the plan and DAG bytes untouched, and no binding stop follows it
  const planBytes = readFileSync(fx.planFile), dagBytes = readFileSync(fx.dagFile);
  const file = join(fx.root, 'deviation.json');
  writeFileSync(file, JSON.stringify({ id: 'dev-1', objective: fx.readState().plan_digest, authorized_by: 'factory', node: 'a', paths: ['src/helper.txt'],
    reason: 'a helper the approved objective needs' }));
  ok(fx.cli('deviate', { input: file }));
  assert.deepEqual([readFileSync(fx.planFile), readFileSync(fx.dagFile)], [planBytes, dagBytes]);
  const after = drive(fx);
  assert.ok(!after.r.out.judgments.some(j => ['approval_mismatch', 'dag_mismatch'].includes(j.code)), after.r.stdout);
  const n = next(fx, { last: after.file });
  assert.ok(!['approval_mismatch', 'dag_mismatch'].includes(n.out?.code), n.stdout);
});

test('T6 a state committed between the two state reads (around status) is refused as state_moved, never mixed', { skip: WIN_SKIP }, async (t) => {
  const fx = flagged(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { status } = await fx.engine(); // ASTF-131: the run is pinned by its CLI init
  const control = await readRun({ repoRoot: fx.repo, ticket: 'T-1', runId: 'run-1' });
  assert.equal(control.error, undefined, 'control: an undisturbed read');
  const racing = async (ctx) => { const out = await status(ctx); fx.editState((S) => { S.seq += 1; }); return out; };
  const v = await readRun({ repoRoot: fx.repo, ticket: 'T-1', runId: 'run-1', statusFn: racing });
  assert.equal(v.error?.code, 'state_moved');
  assert.equal(nextStep(v).action, 'stop');
});

test('T6 an open engine judgment (a failed node) STOPs with its code', { skip: WIN_SKIP }, async (t) => {
  const fx = flagged(t, { behaviour: { a: { exit: 1 } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = drive(fx);
  const n = next(fx, { last: d.file });
  stopped(n, 'node_failed');
  assert.equal(n.out.stop_class, 'judgment');
  assert.ok(n.out.facts.judgments.some(j => j.code === 'node_failed' && j.node === 'a'));
});

test('T6 an accepted FAIL original with no finding to fix opens no repair: an owner stop, not repair_owed', { skip: WIN_SKIP }, async (t) => {
  const fx = flagged(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = drive(fx);
  const c = fx.candidate();
  const { repair_prompt_file: _drop, ...deferred } = failReview('rx-1', c, 'src/a.txt', '/x');
  const r = fx.gate('review', { ...deferred, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'reject — factually wrong', evidence: 'src/a.txt:1 shows the premise is false' }] } });
  assert.equal(r.out?.code, 'review_accepted', r.stdout);
  assert.deepEqual(fx.readState().repairs, [], 'no repair opened');
  const n = next(fx, { last: d.file });
  stopped(n, 'review_fail_no_repair', 'REVIEW');
  assert.equal(n.out.stop_class, 'owner');
});

test('T6 a cancelled RED-bearing node owes no RED: next goes on to review instead of naming drive forever', { skip: WIN_SKIP }, async (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { unit: TAP_RUNNER } },
    nodes: [{ id: 'r', writes: ['src/r.txt'], redSpecs: RED_SPECS }, { id: 'a', writes: ['src/a.txt'] }] });
  mkdirSync(join(fx.repo, 'spec'), { recursive: true });
  writeFileSync(join(fx.repo, 'spec', 'red.test.mjs'), SPEC);
  ok(fx.cli('init', { dag: fx.dagFile }));
  // ASTF-133: a classed run refuses this cancellation (mark_obligation_owed, run-engine-deviation.test.mjs E7); the reader's handling of
  // a cancelled RED node is pinned on a legacy run (authority_model 1), where the mark is still accepted
  const refusedMark = fx.cli('mark', { node: 'r', transition: 'pending->cancelled', reason: 'descoped by the owner' });
  assert.match(refusedMark.stderr, /mark_obligation_owed/);
  fx.editState((S) => { delete S.authority_model; });
  ok(fx.cli('mark', { node: 'r', transition: 'pending->cancelled', reason: 'descoped by the owner' }));
  mkdirSync(join(fx.repo, 'src'), { recursive: true });
  writeFileSync(join(fx.repo, 'src', 'p.txt'), 'x'); // the cancelled spec passes, so the pre-review prove can
  const d = drive(fx);
  assert.equal(d.r.out.outcome, 'done');
  assert.equal(phaseOf(view(fx, { last: d.file }).out, 'RED').state, 'not_applicable');
  proveNamed(fx, { last: d.file });
  assert.deepEqual(step(next(fx, { last: d.file })), { phase: 'REVIEW', action: 'dispatch', cmd: 'gate review', role: 'reviewer' });
});

test('T7 usage errors exit 1 and write nothing; view always exits 0', async (t) => {
  const fx = flagged(t);
  const bad = call(fx, 'next', { extra: ['--bogus', 'x'] });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /engine-accepted: /);
  assert.equal(call(fx, 'frobnicate').status, 1);
  ok(view(fx), 'view with no state');
  assert.equal(view(fx).out.phases.find(p => p.phase === 'INIT').state, 'not_accepted');
});

// ------------------------------------------------------------------ policy 2 on the real engine (fixture shape of run-engine-security.test.mjs secFx)

const CATALOG = SP.loadCatalog();
const BOOLS = Object.entries(CATALOG.catalog.fact_vocabulary).filter(([, d]) => d.type === 'bool').map(([k]) => k);
const SEC_SPEC = 'spec/sec.test.mjs';
const ADD_SPEC = { file: 'spec2/added.test.mjs', name: 'added:VAPT-API-01' };
const ADD_SPEC_TEXT = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n`
  + `test(${JSON.stringify(ADD_SPEC.name)}, () => { assert.ok(fs.existsSync('src/impl.txt'), 'not implemented'); });\n`;
const ADDENDUM = { run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'add-1', authorized_by: 'owner', reason: 'more controls',
  pairs: [{ boundary: 'added', control: 'VAPT-API-01', node: 'extra', specs: [ADD_SPEC] }] };
/** A policy-2 run: node api writes one spec per pair (fails until src/impl.txt exists), node impl writes it; node extra owns spec2/ (addenda). */
function secFx(t, { addSpec = false } = {}) {
  const sel = SP.selectControls(CATALOG, { security_policy: 2,
    surfaces: [{ boundary_id: 'orders-api', kind: 'server-input', path: 'src/orders.ts', principals: ['service'] }],
    facts: Object.fromEntries(BOOLS.map(k => [k, false])), evidence: Object.fromEntries(BOOLS.map(k => [k, 'src/orders.ts:handler'])) });
  assert.equal(sel.ok, true);
  const ids = sel.pairs.map(p => p.pair_id);
  const cov = sel.pairs.map(p => ({ boundary: p.boundary_id, control: p.control_id, node: 'api', specs: [{ file: SEC_SPEC, name: p.pair_id }] }));
  const spec = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n`
    + `for (const id of ${JSON.stringify(ids)}) test(id, () => { assert.ok(fs.existsSync('src/impl.txt'), 'not implemented'); });\n`;
  const fx = fixture(t, { commit: true, narrativeExtra: SP.renderSection3a(sel) + '\n\n',
    config: { width: 1, testCommands: { unit: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', SEC_SPEC, ...(addSpec ? [ADD_SPEC.file] : [])], format: 'tap' } },
      securityPolicy: 2, catalogDigest: CATALOG.digest, controlCoverage: cov },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: cov.flatMap(c => c.specs) }, { id: 'impl', deps: ['api'], writes: ['src'] }, { id: 'extra', writes: ['spec2'] }],
    behaviour: { api: { write: { [SEC_SPEC]: spec } }, impl: { write: { 'src/impl.txt': 'done' } }, extra: { write: { [ADD_SPEC.file]: addSpec ? ADD_SPEC_TEXT : '// added\n' } } } });
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'base').status, 0);
  fx.review = (rx) => { const c = fx.candidate(); return passReview(rx, c, { primary: primaryReview(c, { rule_rows: [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' },
    ...cov.map(p => ({ subject_id: `${p.boundary}:${p.control}`, outcome: 'PASS', evidence: SEC_SPEC }))] }) }); };
  return fx;
}

test('T10 policy 2: next walks RED, drive, gate reassess, review and ship-ready to owner_publish', { skip: WIN_SKIP }, async (t) => {
  const fx = secFx(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d1 = drive(fx);
  let n = next(fx, { last: d1.file });
  assert.deepEqual(step(n), { phase: 'RED', action: 'run', cmd: 'gate red', role: null });
  ok(fx.gate('red', n.out.command.input));
  const d2 = drive(fx);
  assert.equal(d2.r.out.outcome, 'done', d2.r.stdout);
  n = next(fx, { last: d2.file });
  assert.deepEqual(step(n), { phase: 'REASSESS', action: 'run', cmd: 'gate reassess', role: null });
  ok(fx.gate('reassess', n.out.command.input));
  const v = view(fx, { last: d2.file }).out;
  assert.equal(phaseOf(v, 'REASSESS').state, 'accepted');
  evidenceHolds(fx, phaseOf(v, 'REASSESS').evidence);
  proveNamed(fx, { last: d2.file });
  n = next(fx, { last: d2.file });
  assert.deepEqual(step(n), { phase: 'REVIEW', action: 'dispatch', cmd: 'gate review', role: 'reviewer' });
  ok(fx.gate('review', fx.review('rx-1')));
  n = next(fx, { last: d2.file });
  assert.deepEqual(step(n), { phase: 'SHIP_READY', action: 'run', cmd: 'gate ship-ready', role: null });
  ok(fx.gate('ship-ready', {}));
  stopped(next(fx, { last: d2.file }), 'owner_publish', 'owner_publish');
});

test('T10 policy 2: a reassessment of another candidate, or one taken before a trusted addendum, is owed again: next names gate reassess', { skip: WIN_SKIP }, async (t) => {
  const fx = secFx(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  drive(fx);
  ok(fx.gate('red', { node: 'api' }));
  const d = drive(fx);
  ok(fx.gate('reassess', {}));
  proveNamed(fx, { last: d.file });
  assert.equal(step(next(fx, { last: d.file })).cmd, 'gate review');

  writeFileSync(join(fx.repo, 'docs', 'note.txt'), 'moved'); // owned by no node: a new candidate, no drift
  let v = view(fx, { last: d.file }).out;
  assert.equal(phaseOf(v, 'REASSESS').code, 'reassess_owed');
  assert.match(phaseOf(v, 'REASSESS').reason, /candidate_id/);
  assert.equal(step(next(fx, { last: d.file })).cmd, 'gate reassess');
  rmSync(join(fx.repo, 'docs', 'note.txt'));

  const id = 'orders-api:VAPT-API-01';
  fx.appendRunState({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'add-1', authorized_by: 'owner', reason: 'more controls',
    pairs: [{ boundary: 'added', control: id.split(':')[1], node: 'extra', specs: [{ file: 'spec2/added.test.mjs', name: 'added:VAPT-API-01' }] }] });
  ok(fx.cli('resume')); // an engine command observes (trusts) the line
  v = view(fx).out;
  assert.equal(phaseOf(v, 'REASSESS').code, 'reassess_owed', JSON.stringify(phaseOf(v, 'REASSESS')));
  assert.match(phaseOf(v, 'REASSESS').reason, /addendum_set/);
  const d2 = drive(fx);
  const n = next(fx, { last: d2.file });
  assert.ok(n.out.command?.cmd === 'gate red' || n.out.code === 'red_runner_ambiguous' || n.out.action === 'stop', n.stdout);
  assert.notEqual(n.out.action, 'dispatch', 'never a reviewer dispatch on a stale reassessment');
});

// ASTF-150 (BRD 9.8, 10.7, 14.8, 14.10): the RED evidence a trusted addendum owes is read from the engine's recorded slot, on the real engine.
/** Policy-2 run with a trusted addendum whose spec must fail before node impl builds: api RED taken, addendum trusted, nothing else yet. */
function addendumRun(t) {
  const fx = secFx(t, { addSpec: true });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d0 = drive(fx); // api and extra are built; impl waits on api's RED
  ok(fx.gate('red', { node: 'api' }));
  fx.appendRunState(ADDENDUM);
  ok(fx.cli('resume')); // the engine observes (trusts) the addendum line
  return { fx, d0 };
}

test('ASTF-150 an addendum RED slot: absent -> next names gate red for it before any drive; recorded and binding -> continuation; stale -> renewed', { skip: WIN_SKIP }, async (t) => {
  const { fx, d0 } = addendumRun(t);

  // absent: the gate never recorded this addendum's RED; it must be taken before drive builds what its spec fails against
  let n = next(fx, { last: d0.file });
  assert.deepEqual(step(n), { phase: 'RED', action: 'run', cmd: 'gate red', role: null });
  assert.deepEqual(n.out.command.input, { node: 'extra', command: 'unit', addendum: 'add-1' });
  assert.equal(phaseOf(view(fx, { last: d0.file }).out, 'RED').code, 'red_addendum_owed');

  // recorded and binding: continuation (the map's presence alone was never the evidence)
  ok(fx.gate('red', n.out.command.input));
  const d1 = drive(fx);
  assert.equal(d1.r.out.outcome, 'done', d1.r.stdout);
  const v = view(fx, { last: d1.file }).out;
  assert.equal(phaseOf(v, 'RED').state, 'accepted', JSON.stringify(phaseOf(v, 'RED')));
  assert.ok(phaseOf(v, 'RED').evidence.some(e => e.pointer.includes('red_addendum')), 'the slot is cited');
  assert.equal(step(next(fx, { last: d1.file })).cmd, 'gate reassess');

  // stale: a pinned spec's recorded bytes no longer match -> renewal by the same gate, a targeted fresh proof
  fx.editState((S) => { S.gates.red_addendum['add-1/extra'].spec_digests[ADD_SPEC.file] = 'sha256:moved'; });
  assert.equal(phaseOf(view(fx, { last: d1.file }).out, 'RED').code, 'red_addendum_stale');
  n = next(fx, { last: d1.file });
  assert.deepEqual(step(n), { phase: 'RED', action: 'run', cmd: 'gate red', role: null });
  assert.equal(n.out.command.input.addendum, 'add-1');
});

// Codex review of ASTF-150: while ordinary RED is also owed, can a drive build the implementation past an outstanding addendum RED?
test('ASTF-150 the ordinary RED barrier holds the implementation while node RED and addendum RED are both outstanding', { skip: WIN_SKIP }, async (t) => {
  const fx = secFx(t, { addSpec: true });
  ok(fx.cli('init', { dag: fx.dagFile }));
  drive(fx); // api and extra are built; impl waits on api's RED
  fx.appendRunState(ADDENDUM); ok(fx.cli('resume'));
  const d = drive(fx); // node RED of api still owed, addendum RED owed: a drive here must not build impl
  assert.equal(fx.readState().nodes.impl.state, 'pending', 'impl is held by the RED barrier of api');
  assert.equal(existsSync(join(fx.repo, 'src', 'impl.txt')), false, 'the implementation did not land');
  let n = next(fx, { last: d.file });
  assert.equal(n.out.command?.cmd, 'gate red', 'node RED is named first');
  assert.equal(n.out.command.input.addendum, undefined);
  ok(fx.gate('red', n.out.command.input));
  n = next(fx, { last: d.file });
  assert.deepEqual(n.out.command.input, { node: 'extra', command: 'unit', addendum: 'add-1' }, 'then the addendum RED, before any drive');
  ok(fx.gate('red', n.out.command.input)); // the spec still fails: impl has not been built
});

test('ASTF-150 a slot that does not name every spec the addendum pins is stale, and a slot of no trusted addendum is never evidence', { skip: WIN_SKIP }, async (t) => {
  const { fx, d0 } = addendumRun(t);
  ok(fx.gate('red', { node: 'extra', command: 'unit', addendum: 'add-1' }));
  const d = drive(fx);
  fx.editState((S) => { S.gates.red_addendum['add-1/extra'].specs = []; });
  assert.equal(phaseOf(view(fx, { last: d.file }).out, 'RED').code, 'red_addendum_stale');
  fx.editState((S) => { delete S.gates.red_addendum['add-1/extra']; S.gates.red_addendum['add-9/extra'] = { specs: [ADD_SPEC], spec_digests: {} }; });
  assert.equal(phaseOf(view(fx, { last: d.file }).out, 'RED').code, 'red_addendum_owed', 'a slot of an untrusted addendum changes nothing: add-1 is still owed');
  void d0;
});

// ------------------------------------------------------------------ pure core: classes a policy-1 fixture cannot reach

const X = 'c'.repeat(64);
/** A crafted run whose every phase up to REVIEW is settled; `over` edits it. */
function crafted(over = () => {}) {
  const S = { schema: 'ship-ticket-engine-state-v1', ticket: 'T-1', run_id: 'run-1', plan_digest: 'sha256:p', config: {}, seq: 0,
    nodes: { a: { phase: 'BUILD', state: 'done', redSpecs: [] } }, attempts: [], events: [], judgments: [], outbox: [], repairs: [],
    review_chain: [], freeze: null, gates: { red: {} }, builders: [{ identity: 'claude:m', node: 'a' }] };
  const statusOut = { schema: 'ship-ticket-engine-status-v1', judgments: [], authority_untrusted: [], budget: null, red_pending: [] };
  const last = { schema: 'ship-ticket-engine-status-v1', ticket: 'T-1', run_id: 'run-1', nodes: { a: { state: 'done' } }, repairs: [], judgments: [], outcome: 'done' };
  const input = { ticket: 'T-1', runId: 'run-1', S, raw: null, statusOut, candidate: { candidate_id: X }, logText: '', last: { file: '/l.json', value: last },
    freshness: { plan: true, dag: true, drifted: [] }, sec: null, files: { state: '/s.json', log: '/l.jsonl' } };
  over(input);
  return input;
}
const pureNext = (over) => nextStep(acceptedView(crafted(over)));
const refusal = (seq, gate, code, cand = X) => (i) => { i.S.events.push({ seq, type: 'GATE', gate, ok: false, code }); i.S.outbox.push({ event: 'GATE', event_id: `gate-run-1-${seq}`, candidate_id: cand }); };

test('T8 pure core: the crafted baseline names the review dispatch (control for every stop below)', () => {
  const n = pureNext();
  assert.equal(n.action, 'dispatch');
  assert.equal(n.phase, 'REVIEW');
  assert.deepEqual(PHASES, ['INIT', 'BUILD', 'RED', 'PROVE', 'REASSESS', 'REVIEW', 'SHIP_READY']);
});

test('T8 pure core (PR-5): repair_owed names drive (the engine runs the finding-bound repair); confirmation_owed names the confirmation dispatch', () => {
  const FAIL = { review_execution: 'rx-1', kind: 'original', outcome: 'FAIL', candidate_id: X, fix_findings: [{ id: 'f1' }] };
  const owed = pureNext((i) => { i.S.review_chain = [FAIL]; i.S.freeze = { candidate: X }; });
  assert.equal(owed.action, 'run', JSON.stringify(owed));
  assert.equal(owed.phase, 'REVIEW');
  assert.equal(owed.command.cmd, 'drive');
  assert.equal(owed.role, 'repair');
  assert.equal(owed.facts.owed, 'repair_owed');
  const conf = pureNext((i) => { i.S.review_chain = [FAIL, { review_execution: 'rx-1', kind: 'repair', candidate_id: X }]; i.S.freeze = { candidate: X }; });
  assert.equal(conf.action, 'dispatch', JSON.stringify(conf));
  assert.equal(conf.phase, 'REVIEW');
  assert.equal(conf.command.cmd, 'gate review');
  assert.deepEqual(conf.command.input, { kind: 'confirmation', review_execution: 'rx-1' });
  assert.equal(conf.role, 'reviewer');
  assert.equal(conf.facts.owed, 'confirmation_owed');
  assert.equal(conf.facts.candidate_id, X);
  // a refused review gate since its last acceptance still stops: next never re-names a refusing gate
  const refused = pureNext((i) => { i.S.review_chain = [FAIL, { review_execution: 'rx-1', kind: 'repair', candidate_id: X }]; i.S.freeze = { candidate: X }; refusal(1, 'review', 'stale_candidate')(i); });
  assert.equal(refused.action, 'stop');
  assert.equal(refused.code, 'gate_refused');
  // the terminal stops are unchanged: a failed confirmation, a terminal FAIL and a FAIL with nothing to fix stay owner stops
  const cfail = pureNext((i) => { i.S.review_chain = [FAIL, { review_execution: 'rx-1', kind: 'repair' }, { review_execution: 'rx-1', kind: 'confirmation', outcome: 'FAIL', candidate_id: X }]; i.S.freeze = { candidate: X }; });
  assert.equal(cfail.code, 'confirmation_fail');
  assert.equal(cfail.stop_class, 'owner');
  assert.equal(pureNext((i) => { i.S.review_chain = [{ ...FAIL, overflow: true }]; }).code, 'review_terminal');
  assert.equal(pureNext((i) => { i.S.review_chain = [{ ...FAIL, fix_findings: [] }]; }).code, 'review_fail_no_repair');
});

test('T8 pure core: REASSESS is accepted only on the whole tuple (candidate, plan, catalog, addenda); an unreadable catalog is an owner stop', () => {
  const on = (sec) => (i) => { i.S.config.securityPolicy = 2; i.sec = sec; };
  const SEC = { catalog_digest: 'sha256:c', addendum_set: [] };
  const rec = (over) => (i) => { i.S.security = { reassessed: { candidate_id: X, plan_digest: 'sha256:p', catalog_digest: 'sha256:c', addendum_set: [], ...over } }; };
  const both = (...fs) => (i) => fs.forEach(f => f(i));
  assert.equal(pureNext(on(SEC)).command.cmd, 'gate reassess', 'absent');
  assert.equal(pureNext(both(on(SEC), rec({}))).action, 'dispatch', 'whole tuple matches');
  for (const [k, val] of [['candidate_id', 'd'.repeat(64)], ['plan_digest', 'sha256:q'], ['catalog_digest', 'sha256:old'], ['addendum_set', ['add-1']]]) {
    const n = pureNext(both(on(SEC), rec({ [k]: val })));
    assert.equal(n.command?.cmd, 'gate reassess', k);
  }
  const unread = pureNext(on({ error: 'catalog catalog_missing' }));
  assert.equal(unread.code, 'catalog_unavailable');
  assert.equal(unread.stop_class, 'owner');
  const refused = pureNext(both(on(SEC), refusal(1, 'reassess', 'reassess_unclassified')));
  assert.equal(refused.code, 'gate_refused');
  assert.equal(refused.phase, 'REASSESS');
});

test('D9 pure core: token usage over its estimate (10x, either status shape) or unknown is never a blocker; the review dispatch proceeds', () => {
  const shapes = [
    // the status shape an engine before D9 wrote (state/flags), and the D9 passive telemetry (estimate/actual/delta)
    { ticket: { state: 'stop_dispatch', used: 1100, limit: 100 }, phase: null, flags: ['budget_unenforceable'] },
    { ticket: { estimate: 100, used: 1100, delta: 1000 }, phase: null, usage_unknown: true },
  ];
  for (const budget of shapes) {
    const n = pureNext((i) => { i.statusOut.budget = budget; });
    assert.equal(n.action, 'dispatch', JSON.stringify(n));
    assert.equal(n.phase, 'REVIEW');
    assert.deepEqual(acceptedView(crafted((i) => { i.statusOut.budget = budget; })).blockers, []);
  }
});

test('D9: a retained drive output\'s obsolete token judgments (budget_stop, budget_spent, budget_unknown) are neutralised at ingestion; every other judgment still stops', () => {
  const TOKEN = [{ code: 'budget_stop', node: null, reason: 'BUILD phase budget reached (746274/600000)' }, { code: 'budget_spent', node: null }, { code: 'budget_unknown', node: null }];
  // a retained pre-D9 drive output that ended in budget_stop only: the next step continues (here the review dispatch)
  const retained = pureNext((i) => { i.last.value.outcome = 'judgment'; i.last.value.judgments = [TOKEN[0]]; });
  assert.equal(retained.action, 'dispatch', JSON.stringify(retained));
  assert.equal(retained.phase, 'REVIEW');
  // (state-level lists are neutralised at the engine's state load, so status never reports one: token-budget-passive.test.mjs)
  assert.deepEqual(acceptedView(crafted((i) => { i.last.value.outcome = 'judgment'; i.last.value.judgments = TOKEN; })).blockers, []);
  // mixed lists: only the non-token judgment stops, and it is the one reported
  const mixedLast = acceptedView(crafted((i) => { i.last.value.outcome = 'judgment'; i.last.value.judgments = [TOKEN[0], { code: 'ownership_violation', node: 'a' }]; }));
  assert.deepEqual(mixedLast.blockers.map(b => [b.code, b.facts.judgments]), [['drive_judgment', [{ code: 'ownership_violation', node: 'a' }]]]);
});

test('T8 pure core: owner-class and unreadable states all STOP', () => {
  const cases = [
    ['authority_untrusted', 'owner', (i) => { i.statusOut.authority_untrusted = [{ event: 'RETRY' }]; }],
    ['security_reapproval', 'judgment', (i) => { i.statusOut.judgments = [{ code: 'security_reapproval', node: null, reason: 'r' }]; }],
    ['attempts_live', 'unknown', (i) => { i.S.attempts = [{ attempt_id: 'x', status: 'running' }]; }],
    ['unit_review_owed', 'off_happy_path', (i) => { i.statusOut.unit_reviews_pending = ['u1']; }],
    ['candidate_unavailable', 'unknown', (i) => { i.candidate = { candidate_id: null, reason: 'git failed' }; }],
    ['drive_judgment', 'judgment', (i) => { i.last.value.outcome = 'judgment'; i.last.value.judgments = [{ code: 'round_limit', node: null }]; }],
    ['state_unreadable', 'unknown', (i) => { i.statusError = { code: 'legacy_state', message: 'm' }; }],
  ];
  for (const [code, cls, over] of cases) {
    const n = pureNext(over);
    assert.equal(n.action, 'stop', code);
    assert.equal(n.code, code === 'state_unreadable' ? 'legacy_state' : code, JSON.stringify(n));
    assert.equal(n.stop_class, cls, code);
    assert.equal(n.command, null, code);
  }
});

test('T8 pure core: blockers are ordered owner > judgment > unknown > off_happy_path', () => {
  const all = (i) => { i.runId = 'run-2'; i.S.attempts = [{ attempt_id: 'x', status: 'running' }]; i.statusOut.unit_reviews_pending = ['u1'];
    i.statusOut.judgments = [{ code: 'node_failed', node: 'a', reason: 'r' }]; };
  assert.equal(pureNext(all).code, 'run_mismatch');
  assert.equal(pureNext((i) => { all(i); i.runId = 'run-1'; i.last.value.run_id = 'run-1'; }).code, 'node_failed');
  assert.equal(pureNext((i) => { all(i); i.runId = 'run-1'; i.statusOut.judgments = []; }).code, 'attempts_live');
});

test('T8 pure core: a drive output of another run or ticket, drifted nodes or unread freshness settle nothing; a moved plan or DAG is an owner stop', () => {
  for (const over of [(i) => { i.last.value.run_id = 'run-2'; }, (i) => { i.last.value.ticket = 'T-2'; },
    (i) => { i.freshness = { plan: true, dag: true, drifted: ['a'] }; }, (i) => { i.freshness = undefined; }]) {
    const n = pureNext(over);
    assert.equal(n.code, 'acceptance_unknown', String(over));
    assert.equal(n.phase, 'INIT');
  }
  for (const [code, freshness] of [['approval_mismatch', { plan: false, dag: true, drifted: [] }], ['dag_mismatch', { plan: true, dag: false, drifted: [] }]]) {
    for (const last of [true, false]) {
      const n = pureNext((i) => { i.freshness = freshness; if (!last) i.last = null; });
      assert.equal(n.code, code, `${code} with${last ? '' : 'out'} --last`);
      assert.equal(n.stop_class, 'owner');
    }
  }
  const stale = pureNext((i) => { i.freshness = { plan: false, dag: false, drifted: ['a'] }; i.last.value.outcome = 'judgment'; i.last.value.judgments = [{ code: 'dag_mismatch', node: null }]; });
  assert.equal(stale.code, 'dag_mismatch', 'a binding judgment is taken even when freshness also fails');
});

test('T8 pure core: an addendum RED slot is valid, stale (moved or unread freshness) or absent; a refused RED gate is still a stop', () => {
  const AD = { addendum_id: 'add-1', pairs: [{ node: 'x', specs: [{ file: 's', name: 'n' }] }] };
  const slot = { specs: [{ file: 's', name: 'n' }], base_commit: 'b' };
  const on = (ev, fresh) => (i) => { i.S.config.securityPolicy = 2; i.S.security = { reassessed: { candidate_id: X, plan_digest: 'sha256:p', catalog_digest: 'sha256:c', addendum_set: ['add-1'] } };
    i.sec = { catalog_digest: 'sha256:c', addendum_set: ['add-1'], addenda: [AD] }; i.S.gates.red_addendum = ev ? { 'add-1/x': ev } : {}; i.addendum_red = fresh ?? {}; i.S.nodes.x = { phase: 'BUILD', state: 'done', redSpecs: [] }; i.last.value.nodes.x = { state: 'done' }; };
  const red = (over) => phaseOf(acceptedView(crafted(over)), 'RED');
  assert.equal(red(on(slot, { 'add-1/x': null })).state, 'accepted', 'valid');
  assert.equal(pureNext(on(slot, { 'add-1/x': null })).action, 'dispatch', 'valid: continuation to the review');
  for (const [name, o] of [['moved', on(slot, { 'add-1/x': { changed: ['s'], moved: false } })], ['freshness unread', on(slot, {})], ['specs missing', on({ ...slot, specs: [] }, { 'add-1/x': null })]])
    assert.equal(red(o).code, 'red_addendum_stale', name);
  assert.equal(red(on(null)).code, 'red_addendum_owed', 'absent');
  const one = (i) => { on(null)(i); i.S.config.testCommands = { unit: { cmd: 'x', format: 'tap' } }; };
  const n = pureNext(one);
  assert.deepEqual([n.command.cmd, n.command.input], ['gate red', { node: 'x', command: 'unit', addendum: 'add-1' }], 'absent: the targeted fresh proof');
  assert.equal(pureNext((i) => { one(i); i.S.config.testCommands.u2 = { cmd: 'y', format: 'tap' }; }).code, 'red_runner_ambiguous', 'no runner is guessed');
  const owed = (i) => { i.S.nodes.a.redSpecs = [{ file: 's', name: 'n' }]; i.statusOut.red_pending = ['a']; i.S.config.testCommands = { unit: { cmd: 'x', format: 'tap' } }; };
  assert.equal(pureNext(owed).command.cmd, 'gate red', 'control: RED owed is named');
  const r = pureNext((i) => { owed(i); refusal(1, 'red', 'spec_not_failing')(i); });
  assert.equal(r.code, 'gate_refused');
  assert.equal(r.phase, 'RED');
  const ar = pureNext((i) => { one(i); refusal(1, 'red', 'spec_not_failing')(i); });
  assert.equal(ar.code, 'gate_refused', 'a refused addendum RED is a stop, never re-named');
  // ASTF-150 review: the runner is the one that names the addendum's pinned specs (ASTF-149's rule), not "the only runner"
  const two = (i) => { one(i); i.S.config.testCommands = { other: { cmd: 'y', args: ['o.test.mjs'], format: 'tap' }, unit: { cmd: 'x', args: ['s'], format: 'tap' } }; };
  assert.equal(pureNext(two).command.input.command, 'unit', 'the runner naming the spec file');
  // a slot the gate committed but never finished (no base_commit) does not bind, even with unmoved spec bytes
  assert.equal(red(on({ specs: slot.specs }, { 'add-1/x': null })).code, 'red_addendum_stale', 'incomplete slot');
  // an unverified binding (no usable --last) still names the addendum RED, never a drive that would build past it
  const unsettled = pureNext((i) => { one(i); i.last = null; });
  assert.deepEqual([unsettled.action, unsettled.command?.cmd, unsettled.command?.input?.addendum], ['run', 'gate red', 'add-1']);
  // an unreadable catalog does not hide the trusted addenda's slots
  assert.equal(red((i) => { on(null)(i); i.sec = { error: 'catalog unavailable', addenda: [AD] }; }).code, 'red_addendum_owed');
});

test('F5 RED resumes when candidate computation recovers without crediting a failed or unbound check', () => {
  const interrupted = i => {
    i.S.nodes.a.redSpecs = [{ file: 's', name: 'n' }];
    i.statusOut.red_pending = ['a'];
    i.S.config.testCommands = { unit: { cmd: 'x', format: 'tap' } };
    refusal(1, 'red', 'candidate_unavailable', null)(i);
  };
  assert.equal(pureNext(i => { interrupted(i); i.candidate = null; }).code, 'candidate_unavailable');
  const repeated = pureNext(i => { interrupted(i); refusal(2, 'red', 'candidate_unavailable', null)(i); });
  assert.deepEqual([repeated.action, repeated.code], ['stop', 'no_progress']);
  const recovered = pureNext(interrupted);
  assert.deepEqual([recovered.action, recovered.command?.cmd, recovered.command?.input], ['run', 'gate red', { node: 'a', command: 'unit' }]);
  assert.equal(pureNext(i => { interrupted(i); i.S.outbox = []; }).code, 'identity_unavailable');
  assert.equal(pureNext(i => { interrupted(i); refusal(2, 'red', 'spec_not_failing')(i); }).code, 'gate_refused');
  assert.equal(pureNext(i => { interrupted(i); refusal(2, 'red', 'spec_not_failing', null)(i); }).code, 'identity_unavailable');
});

test('T8 pure core: the refusal key\'s identity: an unjoinable or null candidate STOPs as identity_unavailable; a known one as gate_refused', () => {
  const n = pureNext((i) => { i.S.events = [{ seq: 1, type: 'GATE', gate: 'review', ok: false, code: 'missing_second_opinion' }]; });
  assert.equal(n.code, 'identity_unavailable');
  const known = pureNext(refusal(1, 'review', 'missing_second_opinion'));
  assert.equal(known.code, 'gate_refused');
  assert.deepEqual(known.facts.key, { candidate_id: X, gate: 'review', code: 'missing_second_opinion', subject: '*' });
  const nul = pureNext((i) => { i.S.events = [{ seq: 1, type: 'GATE', gate: 'review', ok: false, code: 'c' }]; i.logText = JSON.stringify({ event: 'GATE', event_id: 'gate-run-1-1', candidate_id: null }) + '\n'; });
  assert.equal(nul.code, 'identity_unavailable');
});

test('T8 pure core: SHIP_READY needs every leg on the current candidate: the latest note, S.ship_ready and S.local_proof', () => {
  const shipped = (i) => {
    i.S.review_chain = [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: X }];
    i.S.freeze = { candidate: X, seq: 1 };
    i.S.events = [{ seq: 2, type: 'SHIP_READY', candidate_id: X }, { seq: 3, type: 'GATE', gate: 'ship-ready', ok: true, code: 'ship_ready' }];
    i.S.ship_ready = { candidate_id: X, seq: 2 };
    i.S.local_proof = { candidate_id: X, commands: [{ name: 'unit', result: 'pass' }], seq: 1 }; // B59: a proof that ran and passed
  };
  assert.equal(pureNext(shipped).code, 'owner_publish', 'control: every leg names X');
  const other = 'e'.repeat(64);
  for (const [leg, over] of [['ship_ready', (i) => { i.S.ship_ready.candidate_id = other; }], ['local_proof', (i) => { i.S.local_proof.candidate_id = other; }]]) {
    const n = pureNext((i) => { shipped(i); over(i); });
    assert.equal(n.command?.cmd, 'gate ship-ready', leg);
  }
  const refused = pureNext((i) => { shipped(i); refusal(4, 'ship-ready', 'exclusions_altered')(i); });
  assert.equal(refused.code, 'gate_refused', 'latest note refused');
});

test('T8 pure core: two consecutive refusals are no_progress only with the same key and no progress record between', () => {
  const two = (between, code2 = 'missing_second_opinion', cand2 = X) => (i) => {
    refusal(1, 'review', 'missing_second_opinion')(i); i.S.events.push(...between); refusal(3, 'review', code2, cand2)(i);
  };
  assert.equal(pureNext(two([{ seq: 2, type: 'DISPATCH', node: 'a' }])).code, 'gate_refused', 'a DISPATCH is progress');
  assert.equal(pureNext(two([{ seq: 2, type: 'GATE', gate: 'red', ok: true, code: 'red_accepted' }])).code, 'gate_refused', 'any gate acceptance is progress');
  assert.equal(pureNext(two([], 'reviewer_is_builder')).code, 'gate_refused', 'another code is another key');
  assert.equal(pureNext(two([], 'missing_second_opinion', 'd'.repeat(64))).code, 'gate_refused', 'another candidate is another key');
  assert.equal(pureNext(two([{ seq: 2, type: 'RESUME', outcome: 'reconciled' }])).code, 'no_progress');
  assert.equal(pureNext(two([{ seq: 2, type: 'GATE', gate: 'red', ok: false, code: 'spec_missing' }])).code, 'no_progress');
  assert.equal(pureNext(two([{ seq: 2, type: 'LOCAL_PROOF', passed: false }])).code, 'no_progress');
  // only the gate's own acceptance code clears: a later ok:true review_terminal note of the same gate does not
  assert.equal(pureNext((i) => { two([])(i); i.S.events.push({ seq: 4, type: 'GATE', gate: 'review', ok: true, code: 'review_terminal' }); }).code, 'no_progress');
  assert.equal(pureNext((i) => { two([])(i); i.S.events.push({ seq: 4, type: 'GATE', gate: 'review', ok: true, code: 'review_accepted' }); }).action, 'dispatch', 'the gate\'s own acceptance clears');
});

test('T8 pure core: a binding judgment in a fresh drive output is an owner stop at INIT', () => {
  const n = pureNext((i) => { i.last.value.outcome = 'judgment'; i.last.value.judgments = [{ code: 'approval_mismatch', node: null }]; });
  assert.equal(n.code, 'approval_mismatch');
  assert.equal(n.phase, 'INIT');
  assert.equal(n.stop_class, 'owner');
});

test('B59 (ASTF-183) pure core: SHIP_READY is accepted only while the local proof of X passed (a later failed gate prove rebinds a failing proof to X)', () => {
  const shipped = (commands) => (i) => {
    i.S.review_chain = [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: X }];
    i.S.freeze = { candidate: X };
    i.S.ship_ready = { candidate_id: X, seq: 3 };
    i.S.local_proof = { candidate_id: X, commands };
    i.S.events.push({ seq: 3, type: 'GATE', gate: 'ship-ready', ok: true, code: 'ship_ready' });
  };
  const ship = (over) => acceptedView(crafted(over)).phases.find(p => p.phase === 'SHIP_READY');
  assert.equal(ship(shipped([{ name: 'unit', result: 'pass' }])).state, 'accepted', 'control: a passing proof of X');
  const failed = ship(shipped([{ name: 'unit', result: 'fail' }]));
  assert.equal(failed.state, 'not_accepted');
  assert.equal(failed.code, 'ship_ready_stale');
  assert.equal(ship(shipped([])).state, 'not_accepted', 'a proof that ran nothing proves nothing');
  // a prove generation of X completed after SHIP_READY without passing (early check, entry or control), its command rows passing
  const gen = (completed_seq, ok) => (i) => { shipped([{ name: 'unit', result: 'pass' }])(i); i.S.prove_generation = { id: 'prove-1', state: 'completed', candidate_id: X, ok, completed_seq }; };
  assert.equal(ship(gen(5, false)).state, 'not_accepted', 'a later failed prove generation');
  assert.equal(ship(gen(5, true)).state, 'accepted', 'control: a later passing generation');
  assert.equal(ship(gen(1, false)).state, 'accepted', 'a failed generation BEFORE the SHIP_READY that a later ship-ready proof superseded');
  // round 3: a same-candidate re-acceptance keeps S.ship_ready.seq; the LATEST accepted decision orders
  const reaccepted = (i) => { gen(5, false)(i); i.S.events.push({ seq: 7, type: 'GATE', gate: 'ship-ready', ok: true, code: 'ship_ready' }); };
  assert.equal(ship(reaccepted).state, 'accepted', 'a diagnosed ship-ready re-run that passed after the failed generation ships');
  // round 3: an unresolved failure of X on the proof's merge base (an interrupted later run left no verdict) blocks it
  const open = (rerun) => (i) => { shipped([{ name: 'unit', result: 'pass' }])(i); i.S.local_proof.inputs = { merge_base: 'm1' };
    i.S.proof_failures = [{ id: 'proof-failure-1-x', candidate_id: X, merge_base: 'm1', failed: [{ name: 'control b:VAPT-API-01', class: 'verification' }], ...(rerun ? { rerun: { seq: 9 } } : {}) }]; };
  assert.equal(ship(open(false)).state, 'not_accepted', 'an unresolved failure of X');
  assert.equal(ship(open(true)).state, 'accepted', 'control: a failure resolved by a diagnosed re-run');
});

test('ASTF-149 pure core: next selects the runner that names the pending node\'s specs; unreachable or truly ambiguous stays a stop', () => {
  const R = (spec) => ({ cmd: 'x', args: ['--test', spec], format: 'tap' });
  const owed = (runners, node = 's1') => (i) => { i.S.nodes.a.redSpecs = [{ file: node, name: 'n' }]; i.statusOut.red_pending = ['a']; i.S.config.testCommands = runners; };
  const two = { suiteA: R('s1'), suiteB: R('s2') };
  const a = pureNext(owed(two, 's1'));
  assert.equal(a.command.cmd, 'gate red');
  assert.equal(a.command.input.command, 'suiteA', 'the runner naming the node\'s spec');
  assert.equal(pureNext(owed(two, 's2')).command.input.command, 'suiteB', 'the other disjoint suite for the other node');
  const none = pureNext(owed(two, 's3'));
  assert.equal(none.code, 'red_runner_ambiguous', 'no runner reaches the spec: refused before work');
  assert.equal(none.action, 'stop');
  const both = pureNext(owed({ suiteA: R('s1'), suiteB: R('s1') }, 's1'));
  assert.equal(both.code, 'red_runner_ambiguous', 'two runners that both name the spec: truly ambiguous, never an arbitrary pick');
  assert.equal(pureNext(owed({ unit: R('s9') }, 's1')).command.input.command, 'unit', 'a lone formatted runner stays the default');
  const multi = (i) => { owed({ one: R('s1'), both: { cmd: 'x', args: ['s1', 's2'], format: 'tap' } })(i); i.S.nodes.a.redSpecs = [{ file: 's1', name: 'n' }, { file: 's2', name: 'm' }]; };
  assert.equal(pureNext(multi).command.input.command, 'both', 'a node with several named specs needs the runner naming all of them');
  assert.equal(pureNext(owed({ ev: { ...R('s1'), evidence: { report: 'fd', covers: ['x'], files: false, config_paths: [] } }, plain: R('s1'), other: R('s2') }, 's1')).command.input.command, 'plain', 'an evidence runner is never a RED choice');
});

test('ASTF-134 (F9) a reassess refusal answered by a recorded deviation or declaration is filtered only on a classed policy-2 run', () => {
  const at = (classed) => acceptedView(crafted((i) => {
    if (classed) { i.S.authority_model = 2; i.S.config.securityPolicy = 2; }
    refusal(1, 'reassess', 'addendum_required')(i);
    i.S.events.push({ seq: 2, type: 'SECURITY_DECLARED' });
  })).gates.reassess;
  assert.notEqual(at(false), null, 'an unclassed run keeps its latch (it can record neither)');
  assert.equal(at(true), null);
});

test('ASTF-208 accepted RED rerun requires another drive, refused or unrelated judgments remain blocked', () => {
  const input = crafted(i => {
    i.S.events.push({ type: 'RED_RERUN', node: 'a', ok: true, attempt_id: 'fresh' });
    i.S.gates.red.a = { attempt_id: 'fresh' };
    i.last.value.outcome = 'judgment';
    i.last.value.judgments = [{ code: 'red_invalidated', node: 'a' }];
  });
  const next = () => nextStep(acceptedView(input));
  assert.equal(next().facts?.settle_with?.cmd, 'drive', JSON.stringify(next()));
  input.S.events[0].ok = false;
  assert.equal(next().code, 'drive_judgment');
  input.S.events[0].ok = true;
  input.S.gates.red.a.attempt_id = 'different';
  assert.equal(next().code, 'drive_judgment');
  input.S.gates.red.a.attempt_id = 'fresh';
  input.last.value.judgments.push({ code: 'ownership_violation', node: 'a' });
  assert.equal(next().code, 'drive_judgment');
});

test('ASTF-208 only a deviation that cleared security reapproval permits fresh reassessment', () => {
  const i = crafted(refusal(1, 'reassess', 'security_reapproval'));
  i.S.authority_model = 2;
  i.S.config.securityPolicy = 2;
  i.sec = { catalog_digest: 'sha256:c', addendum_set: [] };
  const next = () => nextStep(acceptedView(i));
  const reapproval = { seq: 0, candidate_id: X, basis: [{ kind: 'out-of-plan-path', path: 'src/test.ts' }] };
  i.S.security = { reapproval };
  i.S.events.push({ seq: 2, type: 'DEVIATION_RECORDED' });
  i.S.deviations = [{ seq: 2, candidate_id: X, retained: [] }];
  assert.equal(next().code, 'gate_refused');
  delete i.S.security.reapproval;
  assert.equal(next().code, 'gate_refused');
  i.S.deviations[0].retained.push({ reapproval });
  assert.equal(next().command?.cmd, 'gate reassess');
  i.candidate.candidate_id = 'b'.repeat(64);
  assert.equal(next().command?.cmd, 'gate reassess');
});

test('ASTF-208 a rerun that found no base comparison drives on: the BUILD stop is never a red_invalidated judgment', () => {
  const input = crafted(i => {
    i.S.adversarial = 1;
    i.S.events.push({ seq: 1, type: 'RED_UNCOMPARED', node: 'a', slot: 'a' });
    delete i.S.gates.red?.a;
    i.last.value.outcome = 'judgment';
    i.statusOut.judgments = [];
    i.last.value.judgments = [{ code: 'red_invalidated', node: 'a' }];
  });
  assert.notEqual(nextStep(acceptedView(input)).code, 'drive_judgment');
  input.S.events.push({ seq: 2, type: 'RED_ADVERSE', node: 'a', slot: 'a' });
  assert.equal(nextStep(acceptedView(input)).code, 'drive_judgment');
});

test('ASTF-208 restored RED prerequisite uses the bound gate and cannot replay a fresh refusal', async () => {
  const { refusedRedAfterHandover } = await import('./supervisor.mjs');
  const input = crafted(i => {
    i.S.events.push({ seq: 1, type: 'RED_RERUN', ok: false, node: 'a', attempt_id: 'old' });
    i.S.gates.red_invalid = { a: { rerun: { ok: false, attempt_id: 'old' }, command: 'db', evidence: { command: 'db' } } };
    i.last.value.outcome = 'judgment';
    i.statusOut.judgments = i.last.value.judgments = [{ code: 'red_invalidated', node: 'a' }];
  });
  const S = input.S;
  const step = () => refusedRedAfterHandover(S, nextStep(acceptedView(input)));
  assert.equal(step(), null);
  S.events.push({ seq: 2, type: 'RUNTIME_HANDOVER' });
  assert.deepEqual(step(), { node: 'a', command: 'db' });
  S.gates.red_invalid.a.rerun.code = 'red_helper_dependency';
  S.repairs = [{ id: 'work', state: 'pending', deviation: 'sec-restore-x' }];
  S.deviations = [{ id: 'sec-restore-x', node: 'other', work: 'work' }];
  assert.deepEqual(step(), { node: 'a', command: 'db' });
  S.deviations[0].node = 'a';
  assert.deepEqual(step(), { drive: true });
  S.gates.red_invalid.a.rerun.code = 'unsupported_output';
  assert.deepEqual(step(), { drive: true });
  S.repairs[0].state = 'done';
  assert.deepEqual(step(), { node: 'a', command: 'db' });
  S.events.push({ seq: 3, type: 'GATE', gate: 'red', ok: false });
  assert.equal(step(), null);
  S.events.push({ seq: 4, type: 'RED_ACCEPTED', node: 'a', attempt_id: 'new' });
  S.gates.red.a = { attempt_id: 'new' };
  delete S.gates.red_invalid.a;
  input.statusOut.judgments = [];
  assert.equal(nextStep(acceptedView(input)).facts?.settle_with?.cmd, 'drive');
});

test('ASTF-208 refused addendum RED routes only the pinned probes and retains the implementation obligation', async t => {
  const { refusedControlSpecs } = await import('./supervisor.mjs');
  const { rebindControlRepair, runRepairs } = await import('./engine-attempts.mjs');
  const { mkdtempSync } = await import('node:fs');
  const dir = mkdtempSync(join((await import('node:os')).tmpdir(), 'red-correction-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = { input: join(dir, 'input'), out: join(dir, 'out') };
  const key = { candidate_id: 'before', code: 'spec_not_failing', gate: 'red' };
  const input = { node: 'api', addendum: 'add', command: 'test' };
  writeFileSync(files.input, JSON.stringify(input));
  writeFileSync(files.out, JSON.stringify({ ...key, ok: false, reasons: ['pair: pass'] }));
  const work = { id: 'work', state: 'pending', kind: 'deviation', old_candidate: 'before' };
  const S = { repairs: [work], judgments: [], gates: {}, deviations: [{ id: 'add', seq: 12, work: 'work',
    controls: [{ node: 'api', specs: [{ name: 'pair', file: 'api.test' }] }] }] };
  assert.equal(refusedControlSpecs(S, { ...key, candidate_id: 'elsewhere' }, { files }), null);
  const req = refusedControlSpecs(S, key, { files });
  assert.deepEqual(req.input, input);
  work.state = 'done';
  work.writes = ['existing'];
  S.deviations[0].node = 'api';
  S.deviations[0].bound = { candidate: 'before' };
  assert.equal(refusedControlSpecs(S, key, { files }), null);
  S.gates.red_addendum = { 'add/api': { baseline_passes: [{ name: 'pair', path: 'existing' }] } };
  assert.equal(refusedControlSpecs(S, key, { files }).changed, true);
  work.writes = [];
  assert.equal(refusedControlSpecs(S, key, { files }), null);
  work.state = 'pending';
  delete S.gates.red_addendum;
  const fix = { id: req.id, node: 'api', candidate_id: 'before', bound: { candidate: 'after' } };
  S.deviations.push(fix);
  await runRepairs({ S }, []);
  rebindControlRepair(S, fix, ['api.test', 'impl']);
  assert.equal(work.old_candidate, 'before');
  rebindControlRepair(S, fix, ['api.test']);
  assert.equal(work.old_candidate, 'after');
  assert.equal(work.state, 'pending');
  assert.deepEqual(S.gates, {});
  assert.equal(refusedControlSpecs(S, key, { files }).correction, fix);
  const resumed = { ...fix, id: fix.id + '-resume-22' };
  S.deviations.push(resumed);
  assert.equal(refusedControlSpecs(S, key, { files }).correction, resumed);
  Object.assign(resumed, { work: 'resumed', seq: 24 });
  const extension = { id: 'dev-api-x', node: 'api', seq: 26, actor: 'factory', work: 'extension', replaces: ['resumed'] };
  S.deviations.push(extension);
  assert.equal(refusedControlSpecs(S, key, { files }).correction, extension);
  S.deviations.push({ ...extension, seq: 28, work: 'other', replaces: ['sibling'] });
  assert.equal(refusedControlSpecs(S, key, { files }).correction, extension);
  key.code = 'non_assertion_failure';
  writeFileSync(files.out, JSON.stringify({ ...key, ok: false, reasons: ['other: runtime failure'] }));
  assert.equal(refusedControlSpecs(S, key, { files }), null);
  writeFileSync(files.out, JSON.stringify({ ...key, ok: false, reasons: ['pair: runtime failure'] }));
  assert.deepEqual(refusedControlSpecs(S, key, { files }).input, input);
});

test('ASTF-208 a retained load refusal is re-run after a handover, and its unfinished diagnosis is withdrawn, not dispatched', async () => {
  const { uncomparableRerun } = await import('./supervisor.mjs');
  const { withdrawDiagnosis } = await import('./engine-gates.mjs');
  for (const state of ['pending', 'failed']) {
    const S = { adversarial: 1, events: [{ type: 'RUNTIME_HANDOVER', seq: 30 }], repairs: [{ id: 'impl', state: 'pending' },
      { id: 'work', state: 'replaced' }, { id: 'resumed', state }, { id: 'sep', state }],
    deviations: [{ id: 'add', seq: 12, node: 'api', work: 'impl', controls: [{ node: 'api' }] },
      { id: 'sec-red-12-abc', node: 'api', actor: 'factory', work: 'work' },
      { id: 'other', node: 'api', actor: 'factory', work: 'resumed', replaces: ['work'] },
      { id: 'sec-red-12-sep-abc', node: 'api', actor: 'factory', work: 'sep' }] };
    assert.equal(uncomparableRerun(S, { code: 'non_assertion_failure' }, { seq_at: 20, files: { input: 'i' } }), true);
    withdrawDiagnosis(S, 'add', 'api');
    assert.deepEqual(S.repairs.map(r => r.state), ['pending', 'replaced', 'replaced', state], 'implementation and separation stay');
  }
});

test('ASTF-208 a control tested by its own spec file is separated, re-declared and progresses to a fresh RED', async t => {
  const { refusedSelfSubject, refusedControlSpecs } = await import('./supervisor.mjs');
  const { securityEvents } = await import('./engine-authority.mjs');
  const { declaredInputs, selfSubjectSurfaces } = await import('./engine-security-decl.mjs');
  const { rebindControlRepair } = await import('./engine-attempts.mjs');
  const { mkdtempSync } = await import('node:fs');
  const dir = mkdtempSync(join((await import('node:os')).tmpdir(), 'red-self-subject-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = { input: join(dir, 'input'), out: join(dir, 'out') };
  const probe = 'tests/runner.test.mjs', harness = 'tests/run.sh';
  const key = { candidate_id: 'cand', code: 'red_overlay_implementation', gate: 'red' };
  writeFileSync(files.input, JSON.stringify({ node: 'red', addendum: 'add', command: 'test' }));
  const refuse = (path) => writeFileSync(files.out, JSON.stringify({ ...key, ok: false, reasons: [`${path} is overlaid (${path}) but a dependent of red writes it: the overlay may not carry candidate implementation`] }));
  refuse(probe);
  const surface = (id, path, principals = ['service', 'staff']) => ({ boundary_id: id, kind: 'external-input-operation', path, principals });
  const control = (b, c) => ({ boundary: b, control: c, node: 'red', specs: [{ file: probe, name: `${b}:${c}` }] });
  const S = { run_id: 'run', authority_model: 2, security_applicability: 1, security_checks: 1, policy_version: 2,
    nodes: { red: { id: 'red', deps: [], writes: ['tests'] }, impl: { id: 'impl', deps: ['red'], writes: ['src'] } },
    config: { controlCoverage: [] }, authority: { trusted: [] }, events: [], gates: {}, judgments: [],
    repairs: [{ id: 'work', state: 'pending', kind: 'deviation', old_candidate: 'cand' }],
    deviations: [{ id: 'add', seq: 11, work: 'work', actor: 'factory', authorized_by: 'factory:supervisor', reason: 'add controls', node: 'red',
      controls: [control('exec', 'VAPT-API-01'), control('creds', 'VAPT-API-02')] }],
    security: { declarations: [{ id: 'decl', seq: 14, surfaces: [surface('exec', probe), surface('creds', probe, ['anonymous'])], classifications: [] }] } };
  const pinned = JSON.stringify(securityEvents(S).pairs);
  // the parked state now has a correction: both mislocated subjects, the pending implementation obligation retained
  const req = refusedSelfSubject(S, key, { files });
  assert.deepEqual(req.subjects.map(s => s.boundary_id), ['exec', 'creds']);
  assert.equal(req.correction, null);
  assert.match(req.id, /^sec-red-11-sep-/);
  assert.equal(refusedSelfSubject(S, { gate: key.gate, code: key.code }, { files }).id, req.id, 'journal GATE omits the candidate, recorded result and pending repair agree');
  assert.equal(refusedSelfSubject(S, { ...key, candidate_id: 'stale' }, { files }), null);
  S.repairs[0].old_candidate = 'other';
  assert.equal(refusedSelfSubject(S, key, { files }), null);
  S.repairs[0].old_candidate = 'cand';
  assert.equal(refusedControlSpecs(S, key, { files }), null, 'not a baseline pass: no credit is routed');
  // a refusal that names another file, or an implementation already done, is not this correction
  refuse('src/other.mjs'); assert.equal(refusedSelfSubject(S, key, { files }), null); refuse(probe);
  // dispatch: record the correction, drive its work, re-run the refused RED once, and park if the same refusal recurs afterwards
  const { selfSubjectStep } = await import('./supervisor.mjs');
  const op = { seq_at: 12, files };
  assert.equal(selfSubjectStep(S, req, op), 'deviate');
  // the correction is recorded, and its worker re-declares only the mislocated subjects at a path that is no pinned spec file
  S.deviations.push({ id: req.id, seq: 20, node: 'red', candidate_id: 'cand', bound: { candidate: 'edited' }, actor: 'factory' });
  assert.equal(refusedSelfSubject(S, key, { files }).correction.id, req.id, 'a recurrence finds the recorded correction instead of minting another');
  S.repairs.push({ id: 'sep-work', state: 'pending' }); S.deviations.at(-1).work = 'sep-work';
  const again1 = refusedSelfSubject(S, key, { files });
  assert.equal(selfSubjectStep(S, again1, op), 'drive');
  S.repairs.at(-1).state = 'done';
  assert.equal(selfSubjectStep(S, again1, op), 'gate red');
  assert.equal(selfSubjectStep(S, again1, { ...op, seq_at: 30 }), 'park', 'the same refusal after the re-run is not another correction');
  S.repairs.at(-1).state = 'failed';
  assert.equal(selfSubjectStep(S, again1, op), 'park');
  // an unchanged self-overlay (a repeated declaration at the spec file, or another boundary identity or principals) changes nothing
  S.security.declarations.push({ id: 'again', seq: 21, surfaces: [surface('exec', probe), surface('creds', harness, ['staff'])], classifications: [] });
  assert.deepEqual(declaredInputs(S).surfaces.map(s => s.path), [probe, probe]);
  // the true re-declaration supersedes each; the earlier declarations stay on record
  S.security.declarations.push({ id: 'fix', seq: 22, surfaces: [surface('exec', harness), surface('creds', harness, ['anonymous'])], classifications: [] });
  assert.deepEqual(declaredInputs(S).surfaces.map(s => [s.boundary_id, s.path]), [['exec', harness], ['creds', harness]]);
  assert.deepEqual(selfSubjectSurfaces(S), []);
  assert.equal(S.security.declarations.length, 3);
  assert.equal(JSON.stringify(securityEvents(S).pairs), pinned, 'every pinned pair and spec name is unchanged');
  // the pending implementation advances from the corrected candidate only when the edits stayed in the RED node's own files
  const fix = S.deviations.find(d => d.id === req.id);
  rebindControlRepair(S, fix, [harness, 'src/impl.mjs']);
  assert.equal(S.repairs[0].old_candidate, 'cand');
  rebindControlRepair(S, fix, [probe, harness]);
  assert.equal(S.repairs[0].old_candidate, 'edited');
  // and the surface is no longer a self-subject, so the same refusal no longer applies: the next drive runs a fresh RED
  assert.equal(refusedSelfSubject(S, key, { files }), null);
});

// Shared state for the self-subject continuation tests: the correction is recorded and its work `work` has the given state.
async function selfSubjectFixture(t, state) {
  const { refusedSelfSubject } = await import('./supervisor.mjs');
  const { mkdtempSync } = await import('node:fs');
  const dir = mkdtempSync(join((await import('node:os')).tmpdir(), 'red-self-continue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = { input: join(dir, 'input'), out: join(dir, 'out') };
  const probe = 'tests/runner.test.mjs', harness = 'tests/run.sh';
  const key = { candidate_id: 'cand', code: 'red_overlay_implementation', gate: 'red' };
  writeFileSync(files.input, JSON.stringify({ node: 'red', addendum: 'add', command: 'test' }));
  const refuse = (path) => writeFileSync(files.out, JSON.stringify({ ...key, ok: false, reasons: [`${path} is overlaid (${path}) but a dependent of red writes it: the overlay may not carry candidate implementation`] }));
  refuse(probe);
  const surface = (path) => ({ boundary_id: 'exec', kind: 'external-input-operation', path, principals: ['service'] });
  const S = { run_id: 'run', authority_model: 2, security_applicability: 1, security_checks: 1, policy_version: 2,
    nodes: { red: { id: 'red', deps: [], writes: ['tests'] }, impl: { id: 'impl', deps: ['red'], writes: ['src'] } },
    config: { controlCoverage: [] }, authority: { trusted: [] }, events: [], gates: {}, judgments: [],
    repairs: [{ id: 'work', state: 'pending', kind: 'deviation', old_candidate: 'cand' }, { id: 'sep-work', state }],
    deviations: [{ id: 'add', seq: 11, work: 'work', actor: 'factory', authorized_by: 'factory:supervisor', reason: 'add controls', node: 'red',
      controls: [{ boundary: 'exec', control: 'VAPT-API-01', node: 'red', specs: [{ file: probe, name: 'exec:VAPT-API-01' }] }] }],
    security: { declarations: [{ id: 'decl', seq: 14, surfaces: [surface(probe)], classifications: [] }] } };
  const id = refusedSelfSubject(S, key, { files }).id;
  S.deviations.push({ id, seq: 20, node: 'red', candidate_id: 'cand', bound: { candidate: 'edited' }, actor: 'factory', work: 'sep-work' });
  return { S, key, files, probe, harness, id, refuse, surface, op: { seq_at: 12, files } };
}

test('ASTF-208 a successful self-subject correction rebinds the implementation and allows one retry of the original RED', async t => {
  const { refusedSelfSubject, selfSubjectStep } = await import('./supervisor.mjs');
  const { selfSubjectSurfaces } = await import('./engine-security-decl.mjs');
  const { rebindControlRepair } = await import('./engine-attempts.mjs');
  const { S, key, files, probe, harness, id, refuse, surface, op } = await selfSubjectFixture(t, 'done');
  // the correction's edits stayed in the RED node's own files: the pending implementation advances and the surface is fixed
  rebindControlRepair(S, S.deviations.at(-1), [probe, harness]);
  S.security.declarations.push({ id: 'fix', seq: 22, surfaces: [surface(harness)], classifications: [] });
  assert.equal(S.repairs[0].old_candidate, 'edited');
  assert.deepEqual(selfSubjectSurfaces(S), []);
  // the parked refusal of the original gate still finds its recorded correction, and runs that gate (and only it) once
  const again = refusedSelfSubject(S, key, { files });
  assert.equal(again?.correction?.id, id, 'the done correction is found although the candidate was rebound and the surface fixed');
  assert.equal(S.deviations.filter(d => d.id.startsWith('sec-red-')).length, 1, 'no second correction is minted');
  assert.equal(selfSubjectStep(S, again, op), 'gate red');
  assert.equal(selfSubjectStep(S, again, { ...op, seq_at: 30 }), 'park', 'the same refusal after that re-run is not retried again');
  // the implementation obligation and the pinned pair are untouched
  assert.equal(S.repairs[0].state, 'pending');
  assert.deepEqual(S.deviations[0].controls[0].specs, [{ file: probe, name: 'exec:VAPT-API-01' }]);
  // a different candidate or a refusal of a file the correction never named is not this retry
  assert.equal(refusedSelfSubject(S, { ...key, candidate_id: 'stale' }, { files }), null);
  refuse('src/other.mjs');
  assert.equal(refusedSelfSubject(S, key, { files }), null);
});

test('ASTF-208 a Factory replacement of the self-subject correction is driven or retried, never foreign work', async t => {
  const { refusedSelfSubject, selfSubjectStep } = await import('./supervisor.mjs');
  const { S, key, files, id, op } = await selfSubjectFixture(t, 'failed');
  const ext = { id: 'dev-red-x', node: 'red', seq: 26, actor: 'factory', work: 'ext-work', replaces: ['sep-work'] };
  S.repairs.push({ id: 'ext-work', state: 'pending' });
  // foreign deviations never replace it: a sibling's work, another node, a non-Factory actor, or a replacement of several works
  S.deviations.push({ ...ext, id: 'sib', work: 'sib-work', replaces: ['sibling'] });
  S.deviations.push({ ...ext, id: 'node', node: 'impl', work: 'node-work' });
  S.deviations.push({ ...ext, id: 'human', actor: 'owner', work: 'human-work' });
  S.deviations.push({ ...ext, id: 'multi', work: 'multi-work', replaces: ['sep-work', 'sibling'] });
  for (const w of ['sib-work', 'node-work', 'human-work', 'multi-work']) S.repairs.push({ id: w, state: 'pending' });
  assert.equal(refusedSelfSubject(S, key, { files }).correction.id, id);
  assert.equal(selfSubjectStep(S, refusedSelfSubject(S, key, { files }), op), 'park', 'the failed original work is not driven and nothing foreign replaced it');
  // the authorized replacement is the correction: pending work is driven
  S.deviations.push(ext);
  const pending = refusedSelfSubject(S, key, { files });
  assert.equal(pending.correction, ext);
  assert.equal(S.deviations.filter(d => d.id.startsWith('sec-red-') && d !== ext).length, 1, 'no second correction is minted');
  assert.equal(selfSubjectStep(S, pending, op), 'drive');
  // once done, the same original gate is retried once
  S.repairs.find(r => r.id === 'ext-work').state = 'done';
  assert.equal(selfSubjectStep(S, pending, op), 'gate red');
  assert.equal(selfSubjectStep(S, pending, { ...op, seq_at: 30 }), 'park');
  // a later replacement of the replacement is followed the same way
  S.deviations.push({ ...ext, id: 'dev-red-y', seq: 32, work: 'ext2-work', replaces: ['ext-work'] });
  S.repairs.push({ id: 'ext2-work', state: 'pending' });
  assert.equal(refusedSelfSubject(S, key, { files }).correction.id, 'dev-red-y');
  assert.equal(selfSubjectStep(S, refusedSelfSubject(S, key, { files }), op), 'drive');
});

test('ASTF-208 stopped control correction inherits only authorized edits from the failed attempt', async t => {
  const { failedControlEdits } = await import('./supervisor.mjs');
  const { snapshot, sha } = await import('./engine-io.mjs');
  const { mkdtempSync } = await import('node:fs');
  const dir = mkdtempSync(join((await import('node:os')).tmpdir(), 'control-edits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  (await import('node:child_process')).execFileSync('git', ['init', '-q'], { cwd: dir });
  const pre = snapshot(dir);
  const work = { id: 'fix', writes: ['test.js'] };
  const a = { node: work.id, quiesced: true, status: 'exited', pre_snapshot: pre, pre_snapshot_digest: sha(JSON.stringify(pre)), allowed: work.writes };
  const js = [{ code: 'post_freeze_drift' }, { code: 'deviation_work_failed', node: work.id }];
  const allowed = (rows = js) => failedControlEdits({ attempts: [a] }, work, rows, dir);
  writeFileSync(join(dir, 'test.js'), 'test');
  assert.equal(allowed(), true);
  assert.equal(allowed([...js, { code: 'ownership_violation' }]), false);
  assert.equal(allowed([js[0]]), false);
  writeFileSync(join(dir, 'unrelated.js'), 'other');
  assert.equal(allowed(), false);
});

test('ASTF-208 a completed replacement binds its exact test and shared fixture delta only', async t => {
  const { retainedControlInputs } = await import('./engine-attempts.mjs');
  const { snapshot, sha } = await import('./engine-io.mjs');
  const dir = (await import('node:fs')).mkdtempSync(join((await import('node:os')).tmpdir(), 'shared-inputs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  (await import('node:child_process')).execFileSync('git', ['init', '-q'], { cwd: dir });
  const pre = snapshot(dir);
  const work = { id: 'controls', old_candidate: 'original', writes: ['fixture'] };
  const first = { id: 'sec-red-12-fix', node: 'red', actor: 'factory', work: 'spec', seq: 13, candidate_id: 'original' };
  const S = { deviations: [{ seq: 12, work: work.id, controls: [{ node: 'red', specs: [{ file: 'test' }] }] }, first,
    { ...first, id: first.id + '-resume-15', seq: 16, replaces: ['spec'], work: 'resume', candidate_id: 'partial', bound: { candidate: 'fixed' } }],
    repairs: [work, { id: 'resume', state: 'done' }], attempts: [{ node: 'spec', allowed: ['fixture', 'test'], quiesced: true, pre_snapshot: pre, pre_snapshot_digest: sha(JSON.stringify(pre)) }] };
  const valid = (candidate = 'fixed') => retainedControlInputs(S, work, candidate, dir);
  writeFileSync(join(dir, 'test'), 'test');
  writeFileSync(join(dir, 'fixture'), 'fixture');
  assert.equal(valid(), true);
  assert.equal(valid('other'), false);
  work.writes = [];
  assert.equal(valid(), false);
  work.writes = ['fixture', 'other'];
  writeFileSync(join(dir, 'other'), 'extra');
  assert.equal(valid(), false);
  work.writes = ['fixture'];
  S.deviations[2].id = 'dev-red-ownership-extension';
  S.attempts.push({ node: 'resume', quiesced: true, allowed: ['other'] });
  assert.equal(valid(), false);
  S.nodes = { red: { writes: ['other'] } };
  assert.equal(valid(), false, 'ordinary corrections still require verified shared inputs');
  first.id = 'sec-red-12-sep-abcd';
  assert.equal(valid(), true, 'authorized separation can add its own harness outside the spec overlay');
  S.nodes.red.writes = ['elsewhere'];
  assert.equal(valid(), false);
  first.id = 'sec-red-12-fix';
  S.gates = { red: { red: { base_tree: { verified: true, overlay: [{ from: 'other' }] } } } };
  assert.equal(valid(), true);
  S.deviations[2].replaces = ['unrelated'];
  assert.equal(valid(), false);
});

test('ASTF-208 a failed authorized replacement of a proof correction is the work resumed after handover', async () => {
  const { failedProofWork } = await import('./supervisor.mjs');
  const f = { id: 'proof-failure-3-aaaaaaaa', candidate_id: 'c1' };
  const S = {
    repairs: [
      { id: 'deviation-first', kind: 'deviation', deviation: `${f.id}-red`, state: 'replaced', deviation_request: { paths: ['x.spec.ts'] } },
      { id: 'deviation-dev-red-1', kind: 'deviation', deviation: 'dev-red-1', state: 'failed', unsuccessful: true },
    ],
    deviations: [
      { id: `${f.id}-red`, actor: 'factory', work: 'deviation-first', candidate_id: 'c1', replaces: [] },
      { id: 'dev-red-1', actor: 'factory', work: 'deviation-dev-red-1', candidate_id: 'c2', replaces: ['deviation-first'] },
    ],
  };
  assert.equal(failedProofWork(S, f)?.id, 'deviation-dev-red-1', 'the replacement on a newer candidate is followed to its correction');
  assert.equal(failedProofWork(S, { ...f, candidate_id: 'other' }), undefined, 'a correction of another failure is not resumed');
  S.deviations[1].actor = 'engine';
  assert.equal(failedProofWork(S, f), undefined, 'only a Factory replacement is followed');
  S.deviations[1].actor = 'factory';
  S.repairs[1].deviation_request = { paths: ['y'] };
  assert.equal(failedProofWork(S, f), undefined, 'a work that needs more paths is a deviation request, not a resume');
  S.repairs.push({ id: 'own', kind: 'deviation', deviation: `${f.id}-api`, state: 'failed' });
  S.deviations.push({ id: `${f.id}-api`, actor: 'factory', work: 'own', candidate_id: 'c1', replaces: [] });
  assert.equal(failedProofWork(S, f)?.id, 'own', 'the correction itself is still found');
  S.repairs.at(-1).state = 'done';
  delete S.repairs[1].deviation_request;
  assert.equal(failedProofWork(S, f)?.id, 'deviation-dev-red-1', 'another completed correction cannot hide failed work');
});

test('ASTF-208 repair invalid RED inputs without permission to write the shared implementation', async () => {
  const { redCorrectionWrites } = await import('./engine-attempts.mjs');
  const { refusedRedAfterHandover } = await import('./supervisor.mjs');
  const r = { id: 'fix', kind: 'deviation', state: 'pending', deviation: 'sec-red-11-sep-a', writes: ['spec', 'harness', 'shared', 'unrelated'] };
  const d = { id: r.deviation, work: r.id, actor: 'factory', node: 'red' };
  const S = { repairs: [r], deviations: [d], nodes: {
    red: { redSpecs: ['case'], writes: ['spec', 'harness', 'shared'] }, impl: { writes: ['shared'] } },
    gates: { red_invalid: { red: { rerun: { ok: false }, command: 'db', evidence: { command: 'db' } } } },
    events: [{ type: 'RED_RERUN', node: 'red', seq: 4 }] };
  const n = { code: 'red_invalidated', facts: { judgments: [{ node: 'red', code: 'red_invalidated' }] } };
  assert.deepEqual(redCorrectionWrites(S, r), ['spec', 'harness']);
  assert.deepEqual(refusedRedAfterHandover(S, n), { drive: true });
  n.facts.judgments.push({ code: 'red_required', node: 'other' });
  assert.equal(refusedRedAfterHandover(S, n), null);
  n.facts.judgments.pop();
  r.state = 'done';
  r.changed = ['spec'];
  d.bound = { seq: 5 };
  assert.deepEqual(refusedRedAfterHandover(S, n), { node: 'red', command: 'db' });
  S.events.push({ type: 'RED_REFUSED', node: 'other', seq: 6 });
  assert.deepEqual(refusedRedAfterHandover(S, n), { node: 'red', command: 'db' });
  S.events.push({ type: 'RED_REFUSED', node: 'red', seq: 7 });
  assert.equal(refusedRedAfterHandover(S, n), null, 'an explicit refusal consumes this repair too');
  S.events.pop();
  S.events.push({ type: 'RED_RERUN', node: 'red', seq: 8 });
  assert.equal(refusedRedAfterHandover(S, n), null);
  d.actor = 'owner';
  assert.equal(redCorrectionWrites(S, r), null);
});

// A completed correction changed its pinned spec and an ordinary harness module the pending implementation also writes.
async function movedComparisonFixture(t, extra = []) {
  const { snapshot, sha } = await import('./engine-io.mjs');
  const { mkdtempSync } = await import('node:fs');
  const dir = mkdtempSync(join((await import('node:os')).tmpdir(), 'red-rebind-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  (await import('node:child_process')).execFileSync('git', ['init', '-q'], { cwd: dir });
  const pre = snapshot(dir);
  for (const path of ['api.test', 'harness', ...extra]) writeFileSync(join(dir, path), path);
  const journal = mkdtempSync(join((await import('node:os')).tmpdir(), 'red-journal-'));
  t.after(() => rmSync(journal, { recursive: true, force: true }));
  const files = { input: join(journal, 'input'), out: join(journal, 'out') };
  const brief = join(journal, 'brief');
  const input = { node: 'api', addendum: 'add', command: 'test' };
  const key = { gate: 'red', code: 'non_assertion_failure', candidate_id: 'after' };
  writeFileSync(brief, 'diagnose');
  writeFileSync(files.input, JSON.stringify(input));
  writeFileSync(files.out, JSON.stringify({ ...key, ok: false, reasons: ['pair: runtime failure'] }));
  const work = { id: 'implementation', kind: 'deviation', state: 'pending', old_candidate: 'before', writes: ['harness'] };
  const fix = { id: `sec-red-12-${sha('before').slice(-12)}`, seq: 14, node: 'api', actor: 'factory', work: 'spec-fix', candidate_id: 'before', bound: { candidate: 'after' } };
  const S = { run_id: 'run', authority_model: 2, plan_digest: 'sha256:' + 'a'.repeat(64), seq: 20, judgments: [], events: [], gates: {},
    nodes: { api: { id: 'api', state: 'done', writes: ['api.test'], deps: [] } },
    deviations: [{ id: 'add', seq: 12, node: 'api', work: work.id, controls: [{ node: 'api', specs: [{ name: 'pair', file: 'api.test' }] }] }, fix],
    repairs: [work, { id: 'spec-fix', kind: 'deviation', state: 'done', writes: ['api.test', 'harness'] }],
    attempts: [{ node: 'spec-fix', allowed: ['api.test', 'harness'], quiesced: true, pre_snapshot: pre, pre_snapshot_digest: sha(JSON.stringify(pre)) }] };
  return { dir, files, brief, input, key, work, fix, S };
}

test('ASTF-208 a failed RED comparison after a completed harness correction dispatches its diagnosis on the verified candidate', async t => {
  const { refusedControlSpecs } = await import('./supervisor.mjs');
  const { rebindControlRepair, retainedControlInputs } = await import('./engine-attempts.mjs');
  const { recordDeviation } = await import('./engine-deviation.mjs');
  const { snapshot, sha } = await import('./engine-io.mjs');
  const { dir, files, brief, input, key, work, fix, S } = await movedComparisonFixture(t);
  rebindControlRepair(S, fix, ['api.test', 'harness']);
  assert.equal(work.old_candidate, 'before', 'the completed correction leaves the earlier stamp: the harness is no pinned spec');

  // a statically imported harness absent at base is a load failure (gate.mjs): diagnosed for the pinned spec only, never credit
  const refusal = reason => writeFileSync(files.out, JSON.stringify({ ...key, ok: false, reasons: [reason] }));
  for (const other of ['other.test: failed to load (pair)', 'api.test: failed to load (other)']) {
    refusal(other);
    assert.equal(refusedControlSpecs(S, key, { files }, dir), null, other);
  }
  refusal('api.test: failed to load (pair)');
  assert.deepEqual(refusedControlSpecs(S, key, { files }, dir)?.input, input);
  refusal('pair: runtime failure');
  assert.equal(refusedControlSpecs(S, { ...key, candidate_id: 'elsewhere' }, { files }, dir), null);
  const task = refusedControlSpecs(S, key, { files }, dir);
  assert.deepEqual(task?.input, input, 'the failed comparison is eligible for diagnosis');
  assert.equal(task.correction, undefined);
  assert.equal(work.old_candidate, 'before', 'the predicate writes nothing');

  const before = structuredClone({ gates: S.gates, judgments: S.judgments, deviations: S.deviations });
  S.freeze = { candidate: 'before' };
  const out = recordDeviation({ S, ctx: { repoRoot: dir } },
    { id: task.id, objective: S.plan_digest, authorized_by: 'factory:supervisor', node: 'api', brief, reason: 'diagnose' }, { binding: [], candidate: 'after' });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(work.old_candidate, 'after');
  assert.equal(work.state, 'pending');
  const next = S.repairs.at(-1), second = S.deviations.at(-1);
  assert.equal(next.old_candidate, 'after');
  assert.deepEqual([S.gates, S.judgments, S.deviations.slice(0, 2)], [before.gates, before.judgments, before.deviations]);

  // the diagnosis completes on the pinned spec: the pending implementation still follows the verified chain
  const pre = snapshot(dir);
  S.attempts.push({ node: next.id, allowed: ['api.test'], quiesced: true, pre_snapshot: pre, pre_snapshot_digest: sha(JSON.stringify(pre)) });
  writeFileSync(join(dir, 'api.test'), 'corrected spec');
  next.state = 'done';
  second.bound = { candidate: 'final' };
  rebindControlRepair(S, second, ['api.test']);
  assert.equal(work.old_candidate === 'final' || retainedControlInputs(S, work, 'final', dir), true);
});

test('ASTF-208 a diagnosis never adopts unverified edits into the pending implementation', async t => {
  const { refusedControlSpecs } = await import('./supervisor.mjs');
  const { recordDeviation } = await import('./engine-deviation.mjs');
  const { dir, files, brief, key, work, S } = await movedComparisonFixture(t, ['foreign']);
  assert.equal(refusedControlSpecs(S, key, { files }, dir), null);
  S.freeze = { candidate: 'before' };
  const out = recordDeviation({ S, ctx: { repoRoot: dir } },
    { id: 'sec-red-12-other', objective: S.plan_digest, authorized_by: 'factory:supervisor', node: 'api', brief, reason: 'diagnose' }, { binding: [], candidate: 'after' });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(work.old_candidate, 'before');
});
