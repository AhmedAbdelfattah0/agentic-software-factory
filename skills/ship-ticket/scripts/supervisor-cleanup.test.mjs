// ASTF-160: the supervisor's cleanup pass decides WHEN a delivered ticket is cleaned and records the outcome on its ship_ready
// record; workspace-cleanup.test.mjs covers WHAT is removed against real repositories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './lib/test-tmp.test-helper.mjs';
import { cleanupPass, prMergedViaGh } from './supervisor.mjs';

const OID = 'a'.repeat(40);
const ticket = (key, deps = []) => ({ key, worktree: `/nonexistent/${key}`, branch: `feat/${key}`, run_id: 'run-1', deps });
// the shape mergeStep writes: { at_seq, ...rec, publication: published } with published as publishStep returns it (publish-ops.mjs)
const rec = (over = {}) => ({ at_seq: 3, merge: 'awaiting_owner_merge', shipped: true, validation: { failures: [] },
  publication: { candidate: 'c', commit: OID, pushed: { remote: 'origin', ref: 'refs/heads/feat/T1', oid: OID }, pr: { repo: 'o/r', number: 7, url: null, base: 'main' } }, ...over });
function setup(ship, tickets, cleanup) {
  const calls = [];
  const J = { doc: { ship_ready: ship, blocked: {}, ops: {} }, commits: 0, async commit() { this.commits++; } };
  const deps = { cleanup: async (i) => { calls.push(i); return cleanup(i); }, archiveRun: async () => null };
  return { J, deps, calls, manifest: { tickets }, out: {} };
}
const run = (s) => cleanupPass(s.J, s.manifest, s.deps, s.out);

test('a SHIPPED manual ticket is cleaned once and recorded; a cleaned ticket is not visited again', async () => {
  const s = setup({ T1: rec() }, [ticket('T1')], () => ({ outcome: 'cleaned', archived: '/a' }));
  await run(s); await run(s);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.J.doc.ship_ready.T1.cleanup, { outcome: 'cleaned', archived: '/a' });
  assert.equal(s.calls[0].oid, OID); assert.equal(s.calls[0].remote, 'origin'); assert.equal(s.calls[0].branch, 'feat/T1'); // read from rec.publication
});

test('the git dir is recorded before any removal, so an interrupted cleanup can resume after the work tree is gone', async () => {
  const repo = tmpDir('supcl-'); spawnSync('git', ['init', '-q'], { cwd: repo });
  const s = setup({ T1: rec() }, [{ ...ticket('T1'), worktree: repo }], () => { throw new Error('crash mid-cleanup'); });
  await run(s);
  assert.ok(s.J.doc.ship_ready.T1.cleanup.common, 'common recorded');
  const common = s.J.doc.ship_ready.T1.cleanup.common;
  s.manifest.tickets[0].worktree = '/gone'; s.deps.cleanup = async (i) => { s.calls.push(i); return { outcome: 'cleaned' }; };
  await run(s);
  assert.equal(s.calls.at(-1).common, common);
  assert.equal(s.J.doc.ship_ready.T1.cleanup.outcome, 'cleaned');
});

test('not SHIPPED (CI not passed, awaiting the owner, blocked) is never cleaned', async () => {
  const s = setup({ T1: rec({ shipped: false }), T2: rec(), T3: rec() }, [ticket('T1'), ticket('T2'), ticket('T3')], () => ({ outcome: 'cleaned' }));
  s.J.doc.blocked.T2 = { code: 'x' };
  await run(s);
  assert.deepEqual(s.calls.map((c) => c.branch), ['feat/T3']);
});

test('a deferred cleanup is retried on the next tick and completes when its prerequisite holds', async () => {
  let dirty = true;
  const s = setup({ T1: rec() }, [ticket('T1')], () => (dirty ? { outcome: 'deferred', reason: 'dirty' } : { outcome: 'cleaned' }));
  await run(s);
  assert.deepEqual(s.J.doc.ship_ready.T1.cleanup, { outcome: 'deferred', reason: 'dirty' });
  assert.equal(s.out.cleanup.T1, 'dirty');
  dirty = false; await run(s);
  assert.equal(s.J.doc.ship_ready.T1.cleanup.outcome, 'cleaned');
  assert.equal(s.calls.length, 2);
});

test('a ticket with a live op is reported to the cleanup as active; a merged record is passed as proof', async () => {
  const s = setup({ T1: rec(), T2: rec({ merge: 'merged', deploy_obligations: [] }) }, [ticket('T1'), ticket('T2')], () => ({ outcome: 'deferred', reason: 'x' }));
  s.J.doc.ops = { o1: { ticket: 'T1', state: 'intent' } };
  await run(s);
  assert.deepEqual([s.calls[0].active, s.calls[0].merged, s.calls[1].active, s.calls[1].merged], [true, false, false, true]);
});

test('a thrown cleanup keeps the recorded archive path (no second archive next tick)', async () => {
  const s = setup({ T1: rec() }, [ticket('T1')], () => { throw new Error('x'); });
  s.J.doc.ship_ready.T1.cleanup = { outcome: 'deferred', reason: 'in_progress', archived: '/a', common: '/c' };
  await run(s);
  assert.equal(s.J.doc.ship_ready.T1.cleanup.archived, '/a');
  assert.equal(s.calls[0].archived, '/a');
});

test('automatic delivery: merged without a deployment obligation is cleaned; a required or unknown deployment keeps the local work', async () => {
  const ship = { A: rec({ merge: 'merged', deploy_obligations: [] }), B: rec({ merge: 'merged', deploy_obligations: [{ x: 1 }] }), C: rec({ merge: 'merged', deploy_obligations: 'unknown' }) };
  const s = setup(ship, [ticket('A'), ticket('B'), ticket('C')], () => ({ outcome: 'cleaned' }));
  await run(s);
  assert.deepEqual(s.calls.map((c) => c.branch), ['feat/A']);
  assert.equal(ship.B.cleanup.reason, 'deployment_pending'); assert.equal(ship.C.cleanup.reason, 'deployment_pending');
});

test('a cleanup that throws is recorded as deferred and never fails the tick', async () => {
  const s = setup({ T1: rec() }, [ticket('T1')], () => { throw Object.assign(new Error('boom'), { code: 'io' }); });
  await run(s);
  assert.equal(s.J.doc.ship_ready.T1.cleanup.reason, 'cleanup_error:io');
});

test('a recorded op whose process group is still alive keeps the work tree (active); once gone it does not', async () => {
  let alive = true;
  const s = setup({ T1: rec() }, [ticket('T1')], () => ({ outcome: 'deferred', reason: 'x' }));
  s.deps.isAlive = () => alive;
  s.J.doc.ops = { o1: { ticket: 'T1', state: 'recorded', result: { leftover_process: { pgid: 4242 } } } };
  await run(s); alive = false; await run(s);
  assert.deepEqual(s.calls.map((c) => c.active), [true, false]);
});

test('the archive path is journaled by the time the cleanup returns from archiving, before any removal', async () => {
  const s = setup({ T1: rec() }, [ticket('T1')], () => ({ outcome: 'cleaned' }));
  s.deps.archiveRun = async () => '/arch/T1/run-1-1';
  let seen = null;
  s.deps.cleanup = async (i) => { await i.archive(); seen = JSON.stringify(s.J.doc.ship_ready.T1.cleanup); return { outcome: 'cleaned', archived: '/arch/T1/run-1-1' }; };
  await run(s);
  assert.match(seen, /"archived":"\/arch\/T1\/run-1-1"/);
});

test('a manual ticket gets the merged-PR evidence function; an automatic merged one does not need it', async () => {
  const s = setup({ T1: rec(), T2: rec({ merge: 'merged', deploy_obligations: [] }) }, [ticket('T1'), ticket('T2')], () => ({ outcome: 'deferred', reason: 'x' }));
  s.deps.prMerged = async (r) => r.publication.pr.number === 7;
  await run(s);
  assert.equal(await s.calls[0].mergeEvidence(), true);
  assert.equal(s.calls[1].mergeEvidence, null);
});

test('prMergedViaGh is true only for MERGED with this exact head; any doubt is false', () => {
  const R = rec();
  const ran = (stdout, status = 0) => { const seen = []; const spawn = (c, a) => { seen.push([c, ...a]); return { status, stdout }; }; return { spawn, seen }; };
  const yes = ran(JSON.stringify({ state: 'MERGED', headRefOid: OID }));
  assert.equal(prMergedViaGh(R, { spawn: yes.spawn }), true);
  assert.deepEqual(yes.seen[0].slice(0, 6), ['gh', 'pr', 'view', '7', '--repo', 'github.com/o/r']);
  for (const out of [{ state: 'OPEN', headRefOid: OID }, { state: 'MERGED', headRefOid: 'b'.repeat(40) }, { state: 'CLOSED', headRefOid: OID }])
    assert.equal(prMergedViaGh(R, { spawn: ran(JSON.stringify(out)).spawn }), false);
  assert.equal(prMergedViaGh(R, { spawn: ran('not json').spawn }), false);
  assert.equal(prMergedViaGh(R, { spawn: ran(JSON.stringify({ state: 'MERGED', headRefOid: OID }), 1).spawn }), false);
  assert.equal(prMergedViaGh({ publication: {} }, { spawn: yes.spawn }), false);
});
