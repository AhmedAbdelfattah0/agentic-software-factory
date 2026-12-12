import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, status, main } from './supervisor.mjs';
import { reportOf, renderOutcome, factsOf, eventsOf } from './status-report.mjs';
import { planObjective } from './publish-ops.mjs';
import { makeWorld, worldDeps, opts, journal, journalFile } from './supervisor.test-helper.mjs';
import { groupAlive } from './engine-io.mjs';

const SKIP = process.platform === 'win32' ? 'process groups and the durable launcher are POSIX here' : false;

function world(t, tickets) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sr-')));
  t.after(() => {
    for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid && groupAlive(o.pgid) !== false) { try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  });
  makeWorld(dir, tickets);
  return dir;
}
/** `run` on a controlled clock: every pause is one virtual minute (and a short real one, so the fake processes end). */
function drive(dir, said, over = {}) {
  let now = 0, sleeps = 0;
  const sleep = async () => { if (++sleeps > 600) throw new Error('RUN_NEVER_ENDED'); now += 60_000; await new Promise((r) => setTimeout(r, 50)); };
  return run(opts(dir), { ...worldDeps(dir, { now: () => now }), sleep, runPaceMs: 0, reportIntervalMs: 120_000, report: (x) => said.push(x), ...over });
}

test('ASTF-169 (V-08): two tasks on a controlled clock: periodic status, each outcome once, a sprint summary; on demand from the journal; a resume repeats nothing', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }, { key: 'T2' }]);
  const said = [];
  const r = await drive(dir, said);
  assert.equal(r.out.outcome, 'settled', JSON.stringify(r.out));
  const periodic = said.filter((x) => x.startsWith('Batch W-S status:'));
  assert.ok(periodic.length >= 1, said.join('\n---\n'));
  assert.match(periodic[0], /- T1: [\s\S]*- T2: /);
  const finals = said.filter((x) => x.startsWith('NOT DONE - BUILT AND REVIEWED, NOT PUBLISHED'));
  assert.equal(finals.length, 2, said.join('\n---\n'));
  assert.match(finals[0], /Time: \d+ min \| Reported build cost \(reviews not included\): unknown/);
  assert.equal(said.filter((x) => x.startsWith('Batch W-S summary: 0 of 2 done and shipped.')).length, 1);
  assert.deepEqual(Object.keys(r.out.final_outcomes), ['T1', 'T2']);
  assert.deepEqual([r.out.new_outcomes, r.out.summary_new], [['T1', 'T2'], true]);
  const again = [];
  const resumed = await drive(dir, again);
  assert.deepEqual([Object.keys(resumed.out.final_outcomes), resumed.out.new_outcomes, resumed.out.summary_new], [['T1', 'T2'], [], false], 'a resumed run returns them but marks none as new');
  assert.deepEqual(again, [], 'resume: nothing recorded changed, so nothing is announced again');
  assert.match(status(opts(dir), worldDeps(dir)).out.text, /Batch W-S status:\n- T1: owner \| merge awaiting the owner, deployment not started/);
  const text = await main(['status', '--wave', join(dir, 'manifest.json'), '--state-dir', join(dir, 'journal'), '--format', 'text'], worldDeps(dir));
  assert.match(text.out, /^Batch W-S status:/);
});

test('ASTF-169: a blocked task says NOT DONE with the blocker code; recorded reason text (a canary secret) is never rendered', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const CANARY = 'ghp_CANARYsecretCANARYsecretCANARY000';
  const said = [];
  await drive(dir, said);
  const J = journal(dir);
  J.blocked.T1 = { code: 'review_terminal', reason: CANARY };
  delete J.handed_off?.T1;
  writeFileSync(journalFile(dir), JSON.stringify(J));
  await drive(dir, said);
  const blocked = said.filter((x) => x.startsWith('NOT DONE - BLOCKED'));
  assert.equal(blocked.length, 1, said.join('\n---\n'));
  assert.match(blocked[0], /resolve the blocker review_terminal/);
  assert.ok(!said.join('\n').includes(CANARY) && !status(opts(dir), worldDeps(dir)).out.text.includes(CANARY));
});

test('ASTF-169: a report that cannot be written never changes the run; the result still carries the outcome and a replay does not announce it again', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  let tried = 0;
  const r = await drive(dir, [], { report: () => { tried += 1; throw new Error('closed stream'); } });
  assert.ok(tried > 0);
  assert.deepEqual([r.out.outcome, r.out.tickets], ['settled', { T1: 'owner' }]);
  assert.match(r.out.final_outcomes.T1, /^NOT DONE - BUILT AND REVIEWED/);
  const again = [];
  assert.equal((await drive(dir, again)).out.final_outcomes.T1.split('\n')[0], 'NOT DONE - BUILT AND REVIEWED, NOT PUBLISHED: T1');
  assert.deepEqual(again, []);
});

test('ASTF-169: known verification, security and cost are rendered; error text and unrendered recorded detail never are; events name what is recorded', () => {
  const facts = factsOf({ run_id: 'r1', ship_ready: { candidate_id: 'c' }, local_proof: { commands: [{ name: 'test', result: 'pass' }] }, config: {},
    usage: [{ provider: 'claude', run_id: 'r1', reported_cost_usd: 1.5, cost_basis: 'list', input_tokens: 10 }] });
  assert.deepEqual([facts.gated, facts.verification, facts.cost], [true, ['test pass'], ['$1.50 (list basis)']]);
  assert.deepEqual(facts.security, ['no separate security check is configured for this run']);
  const CANARY = 'ghp_CANARYsecretCANARYsecret';
  const manifest = { wave_id: 'w', tickets: [{ key: 'A' }] };
  const doc = { ship_ready: { A: { merge: 'merged', shipped: true, deploy_obligations: ['p'], deployment: { state: 'pending', environments: { p: { reason: CANARY } } }, cleanup: { outcome: 'deferred', reason: `cleanup_error:${CANARY}` } } },
    waits: { A: { report: { cause: 'delivery', detail: CANARY } } }, report: { A: facts },
    ops: { d: { ticket: 'A', op: 'ci.diagnose', head: 'abc' } }, unblocked: { A: [{ op_id: 'x', code: 'review_leg_failed' }] }, ci_recovery: { A: { head: 'abc', code: 'ci_pending' } } };
  const [item] = reportOf(manifest, doc, { now: 0, deliveries: { A: { wait: 'deployment' } }, ended: { A: 'delivering:deployment' } });
  const text = renderOutcome(item);
  assert.ok(!text.includes(CANARY), text);
  assert.match(text, /Cleanup: pending \(cleanup_error\)/);
  assert.deepEqual(eventsOf(manifest, doc).map((e) => e.text), ['A: CI failed on the published head; the Factory is diagnosing it.', 'A: retried after review_leg_failed.', 'A: merged.']);
});

test('ASTF-169: an on-demand report never claims the Factory is continuing; an unread requirement, an owner merge and the result summary are worded honestly', () => {
  const manifest = { wave_id: 'w', tickets: [{ key: 'A' }] };
  const of = (rec, delivery, ended) => reportOf(manifest, { ship_ready: { A: rec }, report: { A: { gated: true, objective: 'Add the export button.' } } }, { now: 0, deliveries: { A: delivery }, ended: ended ? { A: ended } : {}, wave: '/w/m.json' })[0];
  const parked = renderOutcome(of(null, null, 'parked:proof_command_unavailable'));
  assert.match(parked, /mandatory verification.*proof_command_unavailable/);
  assert.match(parked, /scheduled tick can retry after the executable is restored/);
  assert.doesNotMatch(parked, /then run again/);
  const merged = { merge: 'merged', shipped: true, deploy_obligations: ['p'] };
  for (const [rec, delivery, action] of [
    [merged, { wait: 'deployment' }, /run --wave \/w\/m\.json/],
    [{ ...merged, deploy_obligations: [], tracker: 'closed' }, { wait: 'cleanup' }, /run --wave \/w\/m\.json/],
    [{ ...merged, deploy_obligations: [], tracker: 'due' }, { end: 'tracker_due' }, /tracker-done --wave \/w\/m\.json --ticket A/],
  ]) {
    const x = of(rec, delivery);
    assert.match(x.continuing, /^unknown/);
    assert.match(x.action, action);
  }
  const unread = renderOutcome(of({ ...merged, deploy_obligations: 'unknown' }, { wait: 'obligations' }, 'delivering:obligations'));
  assert.match(unread, /^NOT DONE - DEPLOYMENT REQUIREMENT UNKNOWN/);
  assert.match(unread, /Deployment: unknown/);
  assert.doesNotMatch(unread, /a verified deployment|DEPLOYMENT PENDING/);
  const owner = renderOutcome(of({ ...merged, observed: 'owner_merge' }, null));
  assert.match(owner, /if not already done, verify the deployment and close the tracker item; if you already did, nothing/);
  assert.match(owner, /What was done \(approved objective\): Add the export button\./);
  assert.match(renderOutcome(reportOf(manifest, {}, { now: 0 })[0]), /Intended change \(approved objective, not confirmed complete\): unknown/);
  assert.equal(planObjective('# T\n\n## 1. What & why\n\nAdd the **export**\nbutton.\n\n## 2. Next\n'), 'Add the export button.');
});

test('ASTF-169: a failed local proof and a model escalation recorded by the engine are events', () => {
  const facts = factsOf({ proof_failures: [{ id: 'proof-failure-1', failed: [{ name: 'test', class: 'verification' }] }],
    attempts: [{ attempt_id: 'att-1', node: 'api', model: 'strong-x', escalated: true }, { attempt_id: 'att-2', node: 'ui', model: 'm' }] });
  assert.deepEqual(eventsOf({ tickets: [{ key: 'A' }] }, { report: { A: facts } }).map((e) => e.text),
    ['A: local verification failed (test).', 'A: step api was escalated to a stronger model (strong-x).']);
});

test('ASTF-169: only a Factory merge with its delivery ended is DONE; an owner merge, a pending cleanup, a red hand-off and unknown facts stay honest', () => {
  const manifest = { wave_id: 'w', tickets: [{ key: 'A' }] };
  const of = (rec, delivery) => reportOf(manifest, { ship_ready: { A: rec } }, { now: 0, deliveries: { A: delivery } })[0];
  const merged = { merge: 'merged', shipped: true, deploy_obligations: [], tracker: 'closed', cleanup: { outcome: 'cleaned' } };
  assert.equal(of(merged, { end: 'shipped' }).headline, 'DONE & SHIPPED');
  const owner = of({ ...merged, observed: 'owner_merge', deploy_obligations: 'unknown', tracker: undefined }, null);
  assert.equal(owner.headline, 'NOT DONE - MERGED, CLOSURE NOT CONFIRMED');
  assert.match(renderOutcome(owner), /Deployment: unknown[\s\S]*Time: unknown/);
  assert.equal(of({ ...merged, deploy_obligations: ['p'], deployment: { state: 'needs_owner' } }, { end: 'owner' }).headline, 'READY - AWAITING OWNER DEPLOYMENT');
  assert.equal(of({ ...merged, cleanup: { outcome: 'deferred', reason: 'dirty' } }, { wait: 'cleanup' }).headline, 'NOT DONE - DELIVERED, CLEANUP PENDING');
  assert.equal(of({ merge: 'awaiting_owner_merge', shipped: false, validation: { failures: [{ code: 'ci_failed' }] } }).headline, 'NOT DONE - HANDED TO THE OWNER');
  assert.deepEqual(factsOf({}), {});
});

test('ASTF-161: a source with no item is never reported as waiting for, or asking for, a tracker closure', () => {
  const manifest = { wave_id: 'w', tickets: [{ key: 'md-a', tracker_sync: false }] };
  const of = (rec) => renderOutcome(reportOf(manifest, { ship_ready: { 'md-a': rec } }, { now: 0 })[0]);
  const owner = { merge: 'merged', shipped: true, observed: 'owner_merge', deploy_obligations: [], cleanup: { outcome: 'cleaned' } };
  assert.match(of(owner), /^MERGED BY OWNER - NOTHING LEFT[\s\S]*Remaining: nothing\.[\s\S]*Your action: none\./);
  assert.match(of({ ...owner, deploy_obligations: ['p'] }), /^NOT DONE - MERGED, DEPLOYMENT NOT CONFIRMED[\s\S]*Remaining: deployment verification\./);
  assert.match(of({ ...owner, cleanup: undefined }), /^NOT DONE - MERGED, CLEANUP PENDING[\s\S]*Remaining: local cleanup\./);
  assert.match(of({ merge: 'awaiting_owner_merge', shipped: true }), /Remaining: your merge, any deployment\./);
  assert.match(of({ merge: 'awaiting_owner_merge', shipped: false }), /Remaining: publication, merge, any deployment\./);
  for (const rec of [owner, { ...owner, deploy_obligations: ['p'] }, { merge: 'awaiting_owner_merge', shipped: true }]) {
    assert.match(of(rec), /Tracker: not applicable/);
    assert.doesNotMatch(of(rec), /tracker closure|close the tracker item/);
  }
});
