/**
 * D11 (owner decision, 2026-11-29): counters are telemetry, never enforcement. Behavioural cases through the REAL engine
 * (`run-engine.mjs` CLI on a temp repository with the fake provider) and the REAL supervisor tick (its fake engine and
 * agent world), each written against the former limit:
 *   C1  a node failed and marked more often than the former one-retry cap is never terminal by a count; `retries` counts it;
 *   C2  unit re-checks past the allowance and a third invalidation run and are recorded; no parent_ceiling, no storm;
 *   C3  cycle integrity (the one check that replaced an incidental ceiling refusal): a unit confirmation whose cycle hold was
 *       released (stale, then restored) is refused `unit_review_open`, and a fresh original review is accepted;
 *   C4  ASTF-215: no per-execution round limit: a failed confirmation of a finding failed twice opens the next repair in the same
 *       execution (the RCA comes at its third occurrence, review-repair-rounds.test.mjs); a confirmed repair is not confirmed again;
 *   C5  supervisor: a persistent nothing-ran outcome is re-launched past the former limit of 4, one launch per tick, counted
 *       and reported, never Blocked;
 *   C5b supervisor: two failed review rounds on one finding run no RCA and no third review (ASTF-136: the RCA is the third
 *       occurrence), beside a ticket whose nothing-ran count grows (a positive anchor);
 *   C6  supervisor: a launch op whose group never quiesces is re-probed past MAX_PROBES, counted, never Blocked, and nothing
 *       is replayed or launched beside it for that ticket;
 *   C6b supervisor: an ambiguous launch (killed after its pid record) re-probed past MAX_PROBES while its identity is
 *       `unknown`, then proven gone, is Blocked `ambiguous_unresolved` (the Block is decided by the actual Block, not the count);
 *   C7  the removed enforcement stays removed (source guard on the production modules).
 * The publication and merge "never replayed after more than MAX_PROBES probes" cases live in publish-ops.test.mjs
 * ("delayed visibility") and merge-ops.test.mjs ("the merge child dies after its marker"), which own those worlds.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture, passReview, failReview, confirmReview } from './engine-test-fixture.mjs';
import { tick, failedRounds } from './supervisor.mjs';
import { findingRecurrence } from './gate.mjs';
import { MAX_PROBES } from './supervisor-journal.mjs';
import { makeWorld, worldDeps, opts, effects, journal, readState, unswept } from './supervisor.test-helper.mjs';
import { waitFor } from './test-wait.test-helper.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKIP = POSIX ? false : 'POSIX process groups (known limit N7)';
const J = JSON.stringify;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const PASS = { cmd: process.execPath, args: ['-e', ''] };
const FAIL = { cmd: process.execPath, args: ['-e', 'process.exit(1)'] };
const node = (id, extra = {}) => ({ id, writes: [`src/${id}.txt`], checks: ['ok'], ...extra });
const checkRuns = (fx, u) => fx.readState().attempts.filter(a => a.kind === 'unit-check' && a.node === u);

// ------------------------------------------------------------------ engine

test('C1: a node failed and marked three times (former cap: one mark) is never terminal by a count; retries is telemetry', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { write: { 'src/a.txt': 'a1' }, exit: 1 } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  assert.equal(fx.cli('drive').out.nodes.a.state, 'failed');
  for (let k = 1; k <= 3; k++) {
    const m = fx.cli('mark', { node: 'a', transition: 'failed->pending', reason: `retry ${k}` });
    ok(m, `mark ${k}`);
    assert.deepEqual([m.out.nodes.a.state, m.out.nodes.a.retries], ['pending', k], 'counted, never refused');
    const d = fx.cli('drive');
    assert.equal(d.out.nodes.a.state, 'failed', 'its own failing result stops it, not a count');
  }
  assert.equal(fx.runs('a').length, 4, 'one run per drive');
  fx.behave({ a: { write: { 'src/a.txt': 'a2' } } });
  ok(fx.cli('mark', { node: 'a', transition: 'failed->pending', reason: 'fixed' }));
  const done = fx.cli('drive');
  ok(done);
  assert.deepEqual([done.out.nodes.a.state, done.out.nodes.a.retries], ['done', 4], 'the fix lands; the counter stays as telemetry');
});

test('C2: with an allowance of 1, re-checks and a third invalidation still run and are recorded; no parent_ceiling, no storm', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { unitRecheckCeiling: 1, testCommands: { ok: PASS } },
    nodes: [node('n', { unit: 'u', reads: ['docs/in.txt'] })], behaviour: { n: { write: { 'src/n.txt': 'n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  for (const v of ['v2', 'v3', 'v4']) { writeFileSync(join(fx.repo, 'docs', 'in.txt'), v); ok(fx.cli('drive'), v); }
  const s = fx.cli('status').out;
  assert.deepEqual(s.judgments, [], J(s.judgments));
  assert.equal(s.units.u.state, 'verified');
  assert.equal(s.units.u.invalidations, 3, 'counted past the former storm threshold of 2');
  assert.deepEqual(s.unit_ceiling, { limit: 1, used: 3 }, 'recorded past the limit');
  assert.equal(checkRuns(fx, 'u').length, 4);
});

/** The binding a unit review names (digests from engine state, evidence from status), without a second opinion. */
function unitInput(fx, u, review) {
  const S = fx.readState(), ev = fx.cli('status').out.units[u].evidence;
  const { second_opinion: _s, ...r } = review(ev.id);
  return { unit: u, approved_plan_digest: S.plan_digest, dag_digest: S.dag_digest, base_commit: ev.base_commit, ...r };
}

test('C3: a unit confirmation whose cycle hold was released (stale, then restored) is refused unit_review_open; a fresh original is accepted', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { unitReview: true, acceptanceIds: ['AC1'], testCommands: { ok: PASS } },
    nodes: [node('a', { unit: 'api', reads: ['docs/in.txt'], acceptance: ['AC1'] })],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  ok(fx.gate('unit-review', unitInput(fx, 'api', (id) => failReview('urx-1', id, 'src/a.txt', fx.prompt('fix')))));
  ok(fx.cli('drive'), 'the repair runs and the unit is re-checked');
  const held = () => (fx.readState().unit_ceiling?.holds ?? []).filter(h => h.review_execution === 'urx-1').flatMap(h => h.slots);
  assert.deepEqual(held(), ['confirmation']);
  const open = fx.gate('unit-review', unitInput(fx, 'api', (id) => passReview('urx-0', id)));
  assert.equal(open.out?.code, 'unit_review_open', 'while the hold is held the cycle is open: no fresh original');
  const original = readFileSync(join(fx.repo, 'docs', 'in.txt'), 'utf8');
  writeFileSync(join(fx.repo, 'docs', 'in.txt'), 'contract v2');
  assert.equal(fx.cli('status').out.units.api.review.state, 'stale');
  assert.equal(fx.gate('ship-ready', {}).status, 2, 'a refused gate reconciles (and records nothing else)');
  assert.deepEqual(held(), [], 'the stale cycle released its hold');
  writeFileSync(join(fx.repo, 'docs', 'in.txt'), original);
  assert.equal(fx.cli('status').out.units.api.review.awaiting, 'confirmation', 'restored bytes: awaiting its confirmation again');
  const used = fx.readState().unit_ceiling.used;
  const conf = fx.gate('unit-review', unitInput(fx, 'api', (id) => confirmReview('urx-1', id)));
  assert.equal(conf.status, 2, conf.stdout);
  assert.equal(conf.out.code, 'unit_review_open', conf.stdout);
  assert.match(conf.out.reasons.join(' '), /repair cycle ended/);
  assert.equal(fx.readState().unit_ceiling.used, used, 'nothing recorded');
  const fresh = fx.gate('unit-review', unitInput(fx, 'api', (id) => passReview('urx-2', id)));
  ok(fresh, 'the ended cycle is no dead end');
  assert.equal(fresh.out.code, 'unit_review_accepted');
  assert.equal(fx.cli('status').out.units.api.review.state, 'pass');
});

test('C4 (ASTF-215): no per-execution round limit: a failed confirmation opens the next repair; a confirmed repair is not confirmed again', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } }, 'repair-rx-1-2': { write: { 'src/a.txt': 'fixed again' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  ok(fx.cli('drive'), 'the one repair');
  const failed = { ...confirmReview('rx-1', fx.candidate()), repair_prompt_file: fx.prompt('repair-rx-1-2') }; // ASTF-215: the next repair's brief, as for an original
  failed.primary.outcome = 'FAIL';
  fx.gate('review', failed);
  assert.equal(fx.readState().review_chain.filter(r => r.outcome === 'FAIL').length, 2, 'two failed rounds recorded');
  assert.equal(failedRounds(fx.readState()), 2, 'two failed rounds are telemetry');
  assert.deepEqual(findingRecurrence(fx.readState().review_chain).needs_rca, [], 'one finding that failed twice is not yet an RCA (BRD 12.8)');
  fx.cli('drive');
  fx.cli('drive');
  assert.deepEqual([fx.runs('fix').length, fx.runs('repair-rx-1-2').length], [1, 1], 'the next repair runs inside the execution, once');
  ok(fx.gate('review', confirmReview('rx-1', fx.candidate())), 'its own confirmation');
  const again = fx.gate('review', confirmReview('rx-1', fx.candidate()));
  assert.equal(again.out?.code, 'chain_broken', again.stdout);
});

// ------------------------------------------------------------------ supervisor

function world(t, tickets) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'd11-sup-')));
  t.after(() => {
    try { for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* none */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return makeWorld(dir, tickets).dir;
}
const leaderAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function waitLive(dir) {
  for (const o of Object.values(journal(dir)?.ops ?? {})) {
    if (o.kind !== 'launch' || o.state === 'recorded' || !o.pgid) continue;
    await waitFor(() => (existsSync(o.files.envelope) && !leaderAlive(o.pid)) || !groupAlive(o.pgid), `op ${o.op_id}`);
  }
}
/** `n` ticks, recording how many NEW ops each tick created per ticket (the pacing evidence). */
async function ticks(dir, n, over = {}) {
  const perTick = [];
  let out;
  for (let i = 0; i < n; i++) {
    await waitLive(dir);
    const before = new Set(Object.keys(journal(dir)?.ops ?? {}));
    out = (await tick(opts(dir), worldDeps(dir, over))).out;
    perTick.push(Object.values(journal(dir).ops).filter(o => !before.has(o.op_id)));
  }
  await waitLive(dir);
  return { J: journal(dir), out, perTick };
}

test('C5: a persistent nothing-ran is re-launched past the former limit, one per tick, counted, never Blocked', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T2', behaviour: { drive: 'lock' } }]);
  const { J: jr, out, perTick } = await ticks(dir, 8);
  const drives = Object.values(jr.ops).filter(o => o.ticket === 'T2' && o.op === 'drive');
  assert.ok(drives.length > 4, `re-launched past the former limit of 4: ${drives.length}`);
  assert.ok(perTick.every(ops => ops.filter(o => o.ticket === 'T2' && o.op === 'drive').length <= 1), 'at most one launch per tick (G4)');
  assert.equal(new Set(drives.map(o => o.gen)).size, drives.length, 'every re-launch is a new generation, never a replay');
  assert.equal(jr.blocked.T2, undefined, 'a count never Blocks');
  assert.ok(out.tickets.T2.nothing_ran?.count >= 4, `the count is reported: ${J(out.tickets.T2)}`);
});

test('C5b: two failed review rounds on one finding take the RCA path (no third review), beside a growing nothing-ran count (positive anchor)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const rca = { hypothesis: 'the fixture seeds stale data', evidence: ['log line 12'], differs: 'reseed the fixture', path: 'succession' };
  const dir = world(t, [{ key: 'T1', behaviour: { outcomes: { original: 'FAIL', confirmation: 'FAIL' }, rca } }, { key: 'T2', behaviour: { drive: 'lock' } }]);
  const { J: jr } = await ticks(dir, 14); // asserts only T1, whose path does not depend on T2: the same on ba182b3
  const kinds = effects(dir).filter(e => e.ticket === 'T1' && e.kind === 'agent');
  assert.equal(failedRounds(readState(dir, 'T1')), 2);
  assert.equal(kinds.filter(e => e.leg === 'primary').length, 2, 'original + confirmation: no third review');
  // ASTF-137: twice failed (the confirmation), the engine would wait for a RETRY: the supervisor takes the RCA path instead (this world has no engine run, so recording the RCA is refused: the ticket alone is Blocked with that reason)
  assert.equal(kinds.filter(e => e.leg === 'rca').length, 1, 'one RCA for the stalled finding');
  assert.ok(['rca_failed', 'not_a_repo'].includes(jr.blocked.T1?.code), J(jr.blocked.T1)); // the engine call is refused (no engine run in this world)
});

test('C6: a drive whose process group never quiesces is re-probed past MAX_PROBES, counted, never Blocked, and nothing is launched beside it', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'linger_lock' } }]);
  const { J } = await ticks(dir, MAX_PROBES + 5, { startLauncher: unswept });
  const ops = Object.values(J.ops).filter(o => o.ticket === 'T1');
  assert.equal(ops.length, 1, `nothing replayed or launched beside the unsettled op: ${ops.map(o => o.op_id)}`);
  assert.notEqual(ops[0].state, 'recorded');
  assert.ok(ops[0].probes > MAX_PROBES, `counted: ${ops[0].probes}`);
  assert.equal(J.blocked.T1, undefined, 'a re-probe a later tick can resolve is never Blocked by its count');
  assert.equal(effects(dir).filter(e => e.ticket === 'T1' && e.kind === 'drive').length, 1, 'the drive ran once');
});

test('C6b: an ambiguous launch counted past MAX_PROBES while its identity is unknown, then proven gone, is Blocked ambiguous_unresolved', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const HELPER = join(HERE, 'supervisor.test-helper.mjs');
  const r = spawnSync(process.execPath, [HELPER, 'tick', dir, 'after-pid:1 kill'], { encoding: 'utf8', timeout: 60000, env: { ...process.env, SUP_WORLD: dir } });
  assert.equal(r.signal, 'SIGKILL', `the tick died between the pid record and the release: ${r.status} ${r.stderr}`);
  for (let i = 0; i < MAX_PROBES + 1; i++) await tick(opts(dir), worldDeps(dir, { isAlive: () => null })); // identity unknown
  let op = Object.values(journal(dir).ops).find(o => o.ticket === 'T1' && o.op === 'drive');
  assert.equal(op.state, 'ambiguous');
  assert.ok(op.probes > MAX_PROBES, `counted while unknown: ${op.probes}`);
  assert.equal(journal(dir).blocked.T1, undefined, 'while it may still resolve, never Blocked');
  if (op.pgid) await waitFor(() => !groupAlive(op.pgid), 'the unreleased launcher exited');
  for (let i = 0; i < 4; i++) await tick(opts(dir), worldDeps(dir)); // now proven gone: no probe can resolve it
  const J1 = journal(dir);
  op = J1.ops[op.op_id];
  assert.equal(J1.blocked.T1?.code, 'ambiguous_unresolved', `G6: the owner's hand-off with the evidence: ${J(J1.blocked.T1 ?? null)}`);
  assert.equal(J1.blocked.T1.op_id, op.op_id);
  assert.equal(op.state, 'ambiguous', 'preserved, never replayed');
  assert.equal(effects(dir).filter(e => e.ticket === 'T1' && e.kind === 'drive').length, 0, 'the unreleased drive never ran');
});

// ------------------------------------------------------------------ source guard

test('C7: the removed enforcement stays removed from the production modules', () => {
  const src = (f) => readFileSync(join(HERE, f), 'utf8');
  assert.doesNotMatch(src('run-engine.mjs'), /retry_cap|MAX_RETRIES/, 'mark has no retry cap');
  assert.doesNotMatch(src('engine-units.mjs'), /MAX_UNIT_INVALIDATIONS|pushJudgment\(S, 'parent_ceiling'|pushJudgment\(S, 'unit_invalidation_storm'/, 'no count judgment in units');
  assert.doesNotMatch(src('engine-unit-review.mjs'), /REPAIR_RESERVE|affordReview|ceilingRefused|no\('parent_ceiling'/, 'no allowance refusal in unit reviews');
  assert.doesNotMatch(src('supervisor.mjs'), /RETRY_LIMITS|retries_exhausted/, 'no nothing-ran count Block');
  assert.doesNotMatch(src('publish-ops.mjs'), /PUBLISH_RETRY_LIMITS|retries_exhausted|MAX_PROBES/, 'no publication count Block');
  assert.doesNotMatch(src('merge-ops.mjs'), /MAX_PROBES/, 'no merge probe-count Block');
  assert.doesNotMatch(src('brief.mjs'), /rounds\.length > 64/, 'no debate round cap');
  // kept by design: the in-command infra retry bound and the unresolvable-op probe Block
  assert.match(src('engine-attempts.mjs'), /MAX_RETRIES = 1;/);
  assert.match(src('supervisor.mjs'), /no direct probe for a succession call/);
});
