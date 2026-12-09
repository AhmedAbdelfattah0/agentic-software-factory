import test from 'node:test';
import assert from 'node:assert/strict';
import { observeWait, causeOf } from './wait-report.mjs';

const see = (waits, now, over = {}) => observeWait(waits, 'T1', { results: 'r1', live: [], cause: null, now, quietMs: 30, ...over });

test('ASTF-198: retries and new operations are not progress: the wait is reported once the results stood still for the window, with the last cause said', () => {
  const w = {};
  assert.equal(see(w, 0, { cause: { code: 'provider_failed', detail: 'primary' } }), null);
  assert.equal(see(w, 20, { live: [{ op_id: 'leg.r1', pgid: 7 }] }), null, 'a retry running');
  const r = see(w, 30, { live: [{ op_id: 'leg.r2', pgid: 8 }] });
  assert.deepEqual([r.cause, r.detail, r.since], ['provider_failed', 'primary', 0]);
  assert.ok(r.recovery && r.next_action);
});

test('ASTF-198: a live process alone is not progress: a quiet operation is named; a changed result restarts the window; an unreadable one concludes nothing', () => {
  const w = {}, live = [{ op_id: 'drive', pgid: 7 }];
  see(w, 0, { live });
  assert.equal(see(w, 40, { results: null, live }), null);
  assert.deepEqual([see(w, 41, { live }).cause, w.T1.report.running], ['quiet_operation', [{ op: 'drive', pgid: 7 }]]);
  assert.equal(see(w, 42, { results: 'r2', live }), null, 'progress');
  assert.equal(w.T1.report, undefined);
  assert.equal(see({}, 99), null, 'nothing waited for and nothing running');
});

test('ASTF-198: the causes a tick states: unconcluded CI keeps its own name, a slot or dependency hold is not a wait of this ticket', () => {
  assert.equal(causeOf({ waiting: 'ci_runs_in_progress', cause: 'ci_running' }).code, 'ci_running');
  assert.equal(causeOf({ parked: 'ci_pending', cause: 'ci_running' }).code, 'ci_running');
  // ASTF-175: a failed provider read is named for itself (its guidance never says "re-run the checks"); a diagnosed external red stays ci_external
  assert.equal(causeOf({ parked: 'ci_external', cause: 'github_unreadable', reason: 'x' }).code, 'github_unreadable');
  assert.equal(causeOf({ parked: 'ci_external', cause: 'ci_external' }).code, 'ci_external');
  const w = {};
  see(w, 0, { cause: causeOf({ parked: 'ci_external', cause: 'github_unreadable', reason: 'the gh call failed (HTTP 502)' }) });
  const r = see(w, 30);
  assert.deepEqual([r.cause, r.detail], ['github_unreadable', 'the gh call failed (HTTP 502)']);
  assert.ok(!/re-run the checks/.test(r.next_action), r.next_action);
  // ASTF-175: a diagnosed external prerequisite is a named wait, never a terminal hand-off
  const x = {};
  see(x, 0, { cause: causeOf({ parked: 'ci_external', cause: 'external_prerequisite', reason: 'credentials: authenticate gh' }) });
  const e = see(x, 30);
  assert.deepEqual([e.cause, e.detail], ['external_prerequisite', 'credentials: authenticate gh']);
  assert.match(e.recovery, /resumes by itself/);
  assert.equal(causeOf({ waiting: 'base_conflict_deviation', code: 'lock_held' }).code, 'base_sync');
  assert.equal(causeOf({ held: 'admission' }).code, 'admission');
  assert.equal(causeOf({ held: 'held_slot' }), null);
});
