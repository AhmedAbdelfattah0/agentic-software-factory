import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, status, main } from './supervisor.mjs';
import { reportOf, renderOutcome, factsOf } from './status-report.mjs';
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
  const again = [];
  await drive(dir, again);
  assert.deepEqual(again, [], 'resume: nothing recorded changed, so nothing is announced again');
  assert.match(status(opts(dir), worldDeps(dir)).out.text, /Batch W-S status:\n- T1: owner \| merge awaiting the owner, deployment not started/);
  const text = await main(['status', '--wave', join(dir, 'manifest.json'), '--state-dir', join(dir, 'journal'), '--format', 'text'], worldDeps(dir));
  assert.match(text.out, /^Batch W-S status:/);
});

test('ASTF-169: a blocked task says NOT DONE with the blocker code; recorded reason text (a canary secret) is never rendered; a report that cannot be written changes nothing', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const CANARY = 'ghp_CANARYsecretCANARYsecretCANARY000';
  const said = [];
  await drive(dir, said);
  const J = journal(dir);
  J.blocked.T1 = { code: 'review_terminal', reason: CANARY };
  delete J.handed_off?.T1;
  writeFileSync(journalFile(dir), JSON.stringify(J));
  const r = await drive(dir, said);
  const blocked = said.filter((x) => x.startsWith('NOT DONE - BLOCKED'));
  assert.equal(blocked.length, 1, said.join('\n---\n'));
  assert.match(blocked[0], /resolve the blocker review_terminal/);
  assert.ok(!said.join('\n').includes(CANARY) && !status(opts(dir), worldDeps(dir)).out.text.includes(CANARY));
  const failing = await drive(dir, [], { report: () => { throw new Error('closed stream'); } });
  assert.deepEqual([failing.code, failing.out.outcome, failing.out.tickets], [r.code, r.out.outcome, r.out.tickets]);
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
