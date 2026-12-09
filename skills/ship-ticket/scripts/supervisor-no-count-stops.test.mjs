// ASTF-215 (BRD 21.6; owner: counters are telemetry, D10, D11): no journal Block is permanent. An operator `run` (its first tick,
// `newRun`) re-evaluates every Block a later state can clear (REEVALUATED_BLOCKS); a genuine dead end (scope, evidence integrity) stays.
// A stop that used to be a count is a park the tick names, recomputed every tick, never a journal record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tick, REEVALUATED_BLOCKS } from './supervisor.mjs';
import { makeWorld, worldDeps, opts, effects, journal, journalFile, readState, writeState } from './supervisor.test-helper.mjs';

const SKIP = process.platform === 'win32' ? 'process groups and the durable launcher are POSIX here' : false;
function world(t, tickets) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-nc-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
const agents = (dir) => effects(dir).filter((e) => e.kind === 'agent').length;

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
