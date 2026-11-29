/**
 * D11 (owner standing decision 2026-11-28, "no artificial execution limits"): a terminal state is entered only with concrete
 * evidence of a work failure, an ownership/assurance violation or a genuinely unrecoverable condition. A failure whose cause is
 * the launcher, the provider, the host, a lock or git (the attempt changed nothing, or what it changed cannot be computed yet)
 * leaves the work pending and is retried, paced, with no count. Counters remain as telemetry only.
 *
 * Every case injects the cause at the REAL stage (a real engine run with the fixture's fake provider CLI, a real launcher spawn
 * seam, a real broken git index) and asserts the outcome through the same read the supervisor uses (engine-accepted nextStep),
 * so a terminal state cannot simply move somewhere the test does not look. Each transient case is paired with the genuine work
 * failure next to it, which must still gate.
 *
 * The supervisor, publication and merge halves of this rule are pinned in supervisor.test.mjs, publish-ops.test.mjs and
 * merge-ops.test.mjs (D11B cases); the two-failed-review-rounds rule (RCA, then a changed approach, never a third repair round)
 * is pinned there as well.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { cpSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { init, drive, mark, reconcileDeadlines, status } from './run-engine.mjs';
import { readRun, nextStep } from './engine-accepted.mjs';
import { POSIX, fixture, codes } from './engine-test-fixture.mjs';

const SKIP = POSIX ? false : 'POSIX process groups: on Windows every attempt ends in quiescence_unknown';
const DRIVES = 5; // more than any former cap (engine MAX_RETRIES 1, mark retry_cap 1)

const next = async (fx) => nextStep(await readRun({ repoRoot: fx.repo, ticket: 'T-1', runId: 'run-1' }));
/** The engine command the supervisor launches for next step `n` (stepTicket: a `run`, or an acceptance_unknown settle_with), else null. */
const launches = (n) => (n.action === 'run' ? n.command.cmd : n.code === 'acceptance_unknown' ? n.facts?.settle_with?.cmd ?? null : null);
const events = (fx, type) => fx.readState().events.filter(e => e.type === type);

/** A spawn seam whose launcher never starts (no pid; the 'error' the real spawn emits for ENOENT/EAGAIN). */
const deadSpawn = () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.pid = undefined;
  setImmediate(() => child.emit('error', Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' })));
  return child;
};

// a requeued item re-dispatched inside the same drive would spin there: the timeout turns that busy loop into a failure
test('D11B-E1 a provider error that changed nothing is requeued on every drive, one attempt per drive, never failed by a count', { skip: SKIP, timeout: 120000 }, async (t) => {
  const fx = fixture(t, { commit: true, behaviour: { a: { exit: 1 } } });
  await init(fx.ctx());
  for (let i = 1; i <= DRIVES; i++) {
    const r = await drive(fx.ctx());
    assert.equal(r.nodes.a.state, 'pending', `drive ${i}: ${JSON.stringify(r.nodes.a)} ${JSON.stringify(r.judgments)}`);
    assert.deepEqual(codes(r), [], `drive ${i} raised no judgment`);
    assert.equal(fx.runs('a').length, i, 'exactly one attempt per drive: no hot retry inside a drive');
    assert.equal(r.nodes.a.retries, i, 'retries is passive telemetry');
  }
  assert.equal(events(fx, 'INFRA_RETRY').length, DRIVES);
  const n = await next(fx);
  assert.equal(launches(n), 'drive', `the supervisor's next step is another drive, not a stop it parks: ${JSON.stringify(n)}`);
});

test('D11B-E2 a genuine work failure still gates: a provider error AFTER writing is failed (node_failed), and next stops', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { commit: true, behaviour: { a: { write: { 'src/a.txt': 'partial' }, exit: 1 } } });
  await init(fx.ctx());
  const r = await drive(fx.ctx());
  assert.equal(r.nodes.a.state, 'failed');
  assert.ok(codes(r).includes('node_failed'), JSON.stringify(r.judgments));
  assert.equal(fx.runs('a').length, 1, 'a failure that wrote is never retried automatically');
  const n = await next(fx);
  assert.equal(launches(n), null, `a work failure is a stop: ${JSON.stringify(n)}`);
});

test('D11B-E3 a failing attempt that wrote OUTSIDE its write set is ownership_violation, never requeued over that write', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { commit: true, behaviour: { a: { write: { 'src/outside.txt': 'x' }, exit: 1 } } });
  await init(fx.ctx());
  const r = await drive(fx.ctx());
  assert.equal(r.nodes.a.state, 'failed');
  assert.ok(r.judgments.some(j => j.code === 'ownership_violation' && /src\/outside\.txt/.test(j.reason)), JSON.stringify(r.judgments));
});

test('D11B-E4 a launcher that never starts is requeued on every drive, never failed by a count', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { commit: true });
  await init(fx.ctx());
  for (let i = 1; i <= DRIVES; i++) {
    const r = await drive(fx.ctx({ spawn: deadSpawn }));
    assert.equal(r.nodes.a.state, 'pending', `drive ${i}: ${JSON.stringify(r)}`);
    assert.deepEqual(codes(r), []);
  }
  assert.equal(events(fx, 'INFRA_RETRY').filter(e => e.cause === 'launcher_spawn_failed').length, DRIVES);
  assert.equal(fx.runs('a').length, 0, 'nothing ran');
  const done = await drive(fx.ctx());
  assert.equal(done.nodes.a.state, 'done', 'the cause clears and the same node completes');
});

test('D11B-E5 mark failed->pending has no retry cap: each mark is an orchestrator decision with a reason', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { commit: true, behaviour: { a: { write: { 'src/a.txt': 'partial' }, exit: 1 } } });
  await init(fx.ctx());
  for (let i = 1; i <= 3; i++) {
    rmSync(join(fx.repo, 'src', 'a.txt'), { force: true }); // each attempt writes again, so each one fails as work
    assert.equal((await drive(fx.ctx())).nodes.a.state, 'failed');
    const m = await mark(fx.ctx({ node: 'a', transition: 'failed->pending', reason: `diagnosis ${i}: a different brief` }));
    assert.equal(m.nodes.a.state, 'pending', `mark ${i} accepted`);
  }
  assert.equal(events(fx, 'MARK').length, 3);
});

/**
 * The ownership snapshot is unavailable after the attempt (the worker breaks the git index), so nothing can be decided. Once git
 * works again the attempt is decided from ITS OWN pre-attempt snapshot: a write outside its write set is still found.
 */
async function brokenSnapshot(t, write) {
  const fx = fixture(t, { commit: true, behaviour: { a: { write, breakGit: true } } });
  await init(fx.ctx());
  const index = join(fx.repo, '.git', 'index'), saved = index + '.d11b-saved';
  cpSync(index, saved);
  const restore = () => { rmSync(index, { recursive: true, force: true }); cpSync(saved, index); };
  t.after(() => { if (existsSync(saved)) restore(); });
  const r = await drive(fx.ctx());
  assert.ok(codes(r).includes('ownership_unavailable'), JSON.stringify(r.judgments));
  // never requeued on a fresh baseline while the original attempt cannot be classified
  await assert.rejects(async () => mark(fx.ctx({ node: 'a', transition: 'failed->pending', reason: 'retry' })), { code: 'ownership_unavailable' });
  return { fx, restore };
}

test('D11B-E6 ownership_unavailable keeps the ORIGINAL attempt\'s evidence: after git recovers, its outside write is ownership_violation', { skip: SKIP }, async (t) => {
  const { fx, restore } = await brokenSnapshot(t, { 'src/a.txt': 'a1', 'src/outside.txt': 'x' });
  restore();
  const r = await drive(fx.ctx());
  assert.equal(codes(r).includes('ownership_unavailable'), false, JSON.stringify(r.judgments));
  assert.ok(r.judgments.some(j => j.code === 'ownership_violation' && /src\/outside\.txt/.test(j.reason)), JSON.stringify(r.judgments));
  assert.equal(fx.runs('a').length, 1, 'never re-run on top of the unclassified write');
});

test('D11B-E7 ownership_unavailable with clean writes resolves by itself once git recovers, through the sweep the supervisor runs', { skip: SKIP }, async (t) => {
  const { fx, restore } = await brokenSnapshot(t, { 'src/a.txt': 'a1' });
  restore();
  await reconcileDeadlines(fx.ctx()); // the supervisor's sweep: run every minute whatever the next step is
  const s = await status(fx.ctx());
  assert.deepEqual(codes(s), [], JSON.stringify(s.judgments));
  assert.equal(s.nodes.a.state, 'done', 'the attempt\'s own result is recorded');
  assert.equal(fx.runs('a').length, 1);
  assert.notEqual(launches(await next(fx)), null, 'the supervisor continues the run');
});

test('D11B-E9 quiescence_unknown on a worker is not terminal: once its group is proven gone, the sweep settles it from its own envelope', { skip: SKIP }, async (t) => {
  const fx = fixture(t, { commit: true, behaviour: { a: { exit: 1 } } });
  await init(fx.ctx());
  const r = await drive(fx.ctx({ groupAlive: () => null }));
  assert.ok(codes(r).includes('quiescence_unknown'), JSON.stringify(r.judgments));
  assert.equal(r.nodes.a.state, 'failed');
  await reconcileDeadlines(fx.ctx()); // the supervisor's sweep, with the real group probe
  const s = await status(fx.ctx());
  assert.deepEqual(codes(s), [], JSON.stringify(s.judgments));
  assert.equal(s.nodes.a.state, 'pending', 'its own envelope (a provider error, nothing written) requeues it');
  assert.equal(launches(await next(fx)), 'drive');
});

test('D11B-E10 the sweep records nothing while the approval binding has drifted (like drive, resume and mark)', { skip: SKIP }, async (t) => {
  const { fx, restore } = await brokenSnapshot(t, { 'src/a.txt': 'a1' });
  restore();
  const dag = readFileSync(fx.dagFile, 'utf8');
  writeFileSync(fx.dagFile, dag + ' ');
  await reconcileDeadlines(fx.ctx());
  assert.ok(fx.readState().judgments.some(j => j.code === 'ownership_unavailable'), 'nothing decided under a drifted DAG');
  writeFileSync(fx.dagFile, dag);
  await reconcileDeadlines(fx.ctx());
  assert.equal(fx.readState().judgments.some(j => j.code === 'ownership_unavailable'), false);
});

test('D11B-E8 source guard: no retry ceiling on engine attempts or mark, and no unit allowance refusal remains', () => {
  const src = (f) => readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
  assert.doesNotMatch(src('engine-attempts.mjs'), /MAX_RETRIES/);
  assert.doesNotMatch(src('run-engine.mjs'), /MAX_RETRIES|retry_cap/);
  assert.doesNotMatch(src('engine-units.mjs'), /MAX_UNIT_INVALIDATIONS|pushJudgment\(S, 'parent_ceiling'|pushJudgment\(S, 'unit_invalidation_storm'/);
  assert.doesNotMatch(src('engine-unit-review.mjs'), /REPAIR_RESERVE|no\('parent_ceiling'/);
});
