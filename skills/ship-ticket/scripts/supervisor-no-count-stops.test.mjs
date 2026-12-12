// ASTF-215 (BRD 21.6; owner: counters are telemetry, D10, D11): no journal Block is permanent. An operator `run` (its first tick,
// `newRun`) re-evaluates every Block a later state can clear (REEVALUATED_BLOCKS); a genuine dead end (scope, evidence integrity) stays.
// A stop that used to be a count is a park the tick names, recomputed every tick, never a journal record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tick, run, challengeStalled, REEVALUATED_BLOCKS } from './supervisor.mjs';
import { journalPaths, withJournal } from './supervisor-journal.mjs';
import { makeWorld, worldDeps, opts, journal, journalFile, readState, writeState, WAVE_ID } from './supervisor.test-helper.mjs';
import { waitFor } from './test-wait.test-helper.mjs';

const SKIP = process.platform === 'win32' ? 'process groups and the durable launcher are POSIX here' : false;
function world(t, tickets) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-nc-')));
  t.after(() => { // the fake reviewers this world launched never outlive the test
    for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return makeWorld(dir, tickets).dir;
}
/** A world whose ticket is owed a review and whose strong tier is unresolved: it parks, nothing launches. */
async function parkedWorld(t) {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed' }]);
  const S = readState(dir, 'T1'); const config = S.config; S.config = { ...config, modelMap: {} }; writeState(dir, 'T1', S);
  const r = await tick(opts(dir), worldDeps(dir));
  return { dir, r, restore: () => writeState(dir, 'T1', { ...readState(dir, 'T1'), config }) };
}
const plant = (dir, key, block) => { const J = journal(dir); if (block) J.blocked[key] = block; else delete J.blocked[key]; writeFileSync(journalFile(dir), JSON.stringify(J)); };
// the journaled dispatch (an agent launch op), never the detached reviewer's own effect: that one may not have started yet
const agents = (dir) => Object.values(journal(dir)?.ops ?? {}).filter((o) => o.spec_kind === 'agent').length;

test('ASTF-215: no route is a park the tick names, recomputed every tick, never a journal Block; nothing is launched', { skip: SKIP }, async (t) => {
  const { dir, r } = await parkedWorld(t);
  assert.equal(r.out.tickets.T1?.parked, 'review_route_refused', JSON.stringify(r.out.tickets));
  for (let i = 0; i < 3; i++) assert.equal((await tick(opts(dir), worldDeps(dir))).out.tickets.T1?.parked, 'review_route_refused');
  assert.deepEqual(journal(dir).blocked, {});
  assert.equal(agents(dir), 0);
});

test('ASTF-215 (S03): a Block of an older journal whose cause no longer holds stays for a plain tick and is re-evaluated by the next operator run', { skip: SKIP }, async (t) => {
  const { dir, restore } = await parkedWorld(t);
  plant(dir, 'T1', { code: 'review_route_refused', reason: 'primary: no strong tier' });
  restore(); // the cause is gone: the strong tier is configured now
  await tick(opts(dir), worldDeps(dir));
  assert.equal(journal(dir).blocked.T1?.code, 'review_route_refused', 'a plain tick never clears a Block');
  assert.equal(agents(dir), 0);
  const r = await tick(opts(dir), worldDeps(dir, { newRun: true }));
  const J = journal(dir);
  assert.equal(J.blocked.T1, undefined, JSON.stringify(r.out.tickets));
  assert.ok(J.unblocked.T1.some((e) => e.code === 'review_route_refused' && e.reevaluated === true), 'the cleared Block is kept as evidence');
  assert.ok(agents(dir) > 0, 'the ticket was decided again: its review legs launched');
});

test('ASTF-215 (S03): a re-evaluated cause that still holds is decided again at once, as the park it now is; a genuine dead end is kept', { skip: SKIP }, async (t) => {
  const { dir } = await parkedWorld(t);
  plant(dir, 'T1', { code: 'review_route_refused', reason: 'primary: no strong tier' });
  const r = await tick(opts(dir), worldDeps(dir, { newRun: true }));
  assert.equal(r.out.tickets.T1?.parked, 'review_route_refused', 'still no route: parked again, with its reason');
  assert.equal(journal(dir).blocked.T1, undefined);
  assert.equal(REEVALUATED_BLOCKS.has('second_opinion_provenance_mismatch'), false);
  plant(dir, 'T1', { code: 'second_opinion_provenance_mismatch', reason: 'the served model is not the requested one' });
  await tick(opts(dir), worldDeps(dir, { newRun: true }));
  assert.equal(journal(dir).blocked.T1?.code, 'second_opinion_provenance_mismatch', 'evidence integrity (E4/E5): kept until the owner acts');
  plant(dir, 'T1', null); plant(dir, 'T1', { code: 'ambiguous_unresolved', reason: 'op x: no envelope; group gone', op_id: 'x' });
  await tick(opts(dir), worldDeps(dir, { newRun: true }));
  assert.equal(journal(dir).blocked.T1?.code, 'ambiguous_unresolved', 'an op whose effect is unknown is never replayed: kept');
  assert.equal(agents(dir), 0);
});

const round = (...fs) => ({ findings: fs.map(([id, status = 'new', severity = 'major']) => ({ id, status, severity })) });
test('ASTF-215 (S11): the planning-challenge progress rule compares the STANDING findings with every earlier round', () => {
  const A = round(['A']), B = round(['B']), C = round(['C']);
  assert.equal(challengeStalled([A, A]), false, 'one round without progress');
  assert.equal(challengeStalled([A, A, A]), true, 'A,A,A parks at round 3');
  assert.equal(challengeStalled([A, B, A]), false);
  assert.equal(challengeStalled([A, B, A, B]), true, 'oscillation: A,B,A,B parks at round 4');
  assert.equal(challengeStalled([A, B, C]), false, 'A,B,C never parks');
  assert.equal(challengeStalled([round(['F1'], ['F2']), round(['F1', 'conceded'], ['F2', 'maintained']), round(['F1', 'conceded'], ['F2', 'conceded'])]), false, 'conceding is progress');
  assert.equal(challengeStalled([round(['A'], ['B'], ['C']), round(['A'], ['B']), round(['A'], ['C'])]), true, 'recombined ids are no progress');
  assert.equal(challengeStalled([A, round(['A'], ['M', 'new', 'minor']), round(['A'], ['N', 'new', 'minor'])]), true, 'a new minor finding is not standing');
});

test('ASTF-215: the operator entry of `run` survives a busy first tick: the first tick that holds the journal re-evaluates the Blocks', { skip: SKIP }, async (t) => {
  const { dir } = await parkedWorld(t);
  plant(dir, 'T1', { code: 'review_route_refused', reason: 'an older journal' });
  let release, busy = 0;
  const gate = new Promise((r) => { release = r; });
  const deps = worldDeps(dir, { runPaceMs: 0, sleep: async () => { busy += 1; await gate; }, warn: () => {}, report: () => {} });
  let p;
  await withJournal(journalPaths(opts(dir).stateDir, WAVE_ID), WAVE_ID, async () => { p = run(opts(dir), deps); await waitFor(() => busy >= 1, 'the first tick of run found the journal busy'); });
  release();
  const res = await p;
  assert.equal(res.out.outcome, 'stalled', JSON.stringify(res.out));
  assert.equal(journal(dir).blocked.T1, undefined, 'the Block was re-evaluated after the busy tick');
  assert.ok(journal(dir).unblocked.T1.some((e) => e.reevaluated), 'kept as evidence');
  assert.equal(res.out.reasons.T1?.parked, 'review_route_refused', 'decided again: the park it now is');
  assert.equal(agents(dir), 0);
});

test('ASTF-215: the operator entry re-evaluates Blocks BEFORE the settle pass: an ambiguous succession call reaching its probes in that tick is never the Block cleared', { skip: SKIP }, async (t) => {
  const { dir } = await parkedWorld(t);
  const J = journal(dir), id = 'r1:T1:succeed:g1';
  J.ops[id] = { op_id: id, ticket: 'T1', kind: 'call', op: 'succeed', gen: 'g1', state: 'ambiguous', probes: 2, why: 'interrupted between the call and its record' };
  J.blocked.T1 = { code: 'review_route_refused', reason: 'an older journal' };
  writeFileSync(journalFile(dir), JSON.stringify(J));
  await tick(opts(dir), worldDeps(dir, { newRun: true }));
  const after = journal(dir);
  assert.equal(after.blocked.T1?.code, 'ambiguous_unresolved', JSON.stringify(after.blocked));
  assert.equal(after.ops[id].state, 'ambiguous', 'never replayed');
});

test('ASTF-215 (ASTF-147 derived generation): a primary review leg that ended for good parks; the operator entry retries it under a new generation, the old op kept as evidence and never reselected', { skip: SKIP }, async (t) => {
  const { dir, restore } = await parkedWorld(t);
  restore();
  const id = 'rtest:T1:review.primary:rx-1';
  const J = journal(dir);
  J.ops[id] = { op_id: id, ticket: 'T1', kind: 'launch', spec_kind: 'agent', op: 'review.primary', gen: 'rx-1', state: 'recorded', route: { provider: 'claude', modelMap: { strong: 'claude-strong-x' } },
    result: { outcome: 'refused', code: 'adapter_refused', reason: 'the carrier refused this route', at: 1 } };
  writeFileSync(journalFile(dir), JSON.stringify(J));
  let r;
  for (let i = 0; i < 20 && r?.out?.tickets?.T1?.parked !== 'review_leg_failed'; i++) { r = await tick(opts(dir), worldDeps(dir)); await new Promise((ok) => setTimeout(ok, 200)); }
  assert.equal(r.out.tickets.T1?.parked, 'review_leg_failed', JSON.stringify(r.out.tickets));
  assert.equal(journal(dir).ops[`${id}.r1`], undefined, 'never retried without the operator');
  const held = await tick(opts(dir), worldDeps(dir, { newRun: true, readTicket: () => ({ state: 'corrupt', reason: 'worktree_dirty' }) }));
  assert.equal(held.out.decisions.T1, 'corrupt');
  assert.equal(journal(dir).ops[`${id}.r1`], undefined, 'the operator tick held the journal but could not step this ticket');
  await tick(opts(dir), worldDeps(dir));
  const after = journal(dir);
  assert.equal(after.rearm_allow.T1, undefined, 'the first eligible step spent the operator allowance');
  assert.ok(after.ops[`${id}.r1`], `a fresh primary leg: ${Object.keys(after.ops).join(', ')}`);
  assert.equal(after.ops[id].result.outcome, 'refused', 'the failed op stays as evidence');
  assert.equal(after.blocked.T1, undefined);
  const later = await tick(opts(dir), worldDeps(dir));
  assert.notEqual(later.out.tickets.T1?.parked, 'review_leg_failed', `the later generation passes over the old op: ${JSON.stringify(later.out.tickets)}`);
});
