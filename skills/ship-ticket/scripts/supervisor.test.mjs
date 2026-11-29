/**
 * PR-5 / S7a acceptance (CONSOLIDATED §8 P3; §14.4 #4, #8, #9, #10, #13). Fake providers only (supervisor.test-helper.mjs):
 * the engine commands and agent CLIs are fake, but they run as real processes under the real durable launcher, the journal
 * is the real one on lib/durable-io, and crashes are real SIGKILLs of a real tick process. No launchd, network or Docker.
 * NOT covered here (real-host work, H3/H4): launchd's own non-overlap, detached-child survival under launchd, credentials.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync, realpathSync, mkdirSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tick, sweep, installPlan, engineArgv, failedRounds, plistXml, DRIVE_BOUND_MS, TICK_BOUND_MS, ENGINE_COMMANDS } from './supervisor.mjs';
import { decideOutcome } from './merge-ops.mjs';
import { withJournal, journalPaths, opId, assertNoAuthority, readJournal } from './supervisor-journal.mjs';
import { AUTHORITY_EVENTS } from './run-state.mjs';
import { makeWorld, worldDeps, opts, effects, journal, readState, writeState, setClock, WAVE_ID, CODEX_ROUTE, FABLE_ROUTE } from './supervisor.test-helper.mjs';
import * as SUP from './supervisor.mjs';
import * as SUP_ATT from './engine-attempts.mjs';
import { prepareAgentTask } from './carrier.mjs';
import { startLauncher as realStartLauncher } from './engine-io.mjs';
import { waitFor } from './test-wait.test-helper.mjs';
import { fixture, primaryReview, secondOpinion, withOrigin, passReview } from './engine-test-fixture.mjs';
import { acquireLock } from './lib/durable-io.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, 'supervisor.test-helper.mjs');
const POSIX = process.platform !== 'win32';
const SKIP = POSIX ? false : 'process groups and the durable launcher are POSIX here';

function world(t, tickets, o) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-')));
  t.after(() => { killWorld(dir); rmSync(dir, { recursive: true, force: true }); });
  return makeWorld(dir, tickets, o).dir;
}
/** Kill every fake process the world started (hung fakes must not outlive the test). */
function killWorld(dir) {
  try { for (const e of effects(dir)) if (e.pid) try { process.kill(e.pid, 'SIGKILL'); } catch { /* gone */ } } catch { /* no log */ }
  try { for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* no journal */ }
  const until = Date.now() + 5000; // the killed launchers' groups must be gone before their directory is removed
  for (const o of Object.values((() => { try { return journal(dir)?.ops ?? {}; } catch { return {}; } })())) while (o.pgid && alive(o.pgid) && Date.now() < until) spawnSync('sleep', ['0.05']);
}
const count = (dir, pred) => effects(dir).filter(pred).length;
const ticks = async (dir, n, over = {}) => { let r; for (let i = 0; i < n; i++) r = await tick(opts(dir), worldDeps(dir, over)); return r; };
/** Tick until nothing is live and nothing new happens (each tick waits for the detached work it started to finish). */
async function settleAll(dir, over = {}, max = 40) {
  let last = '';
  for (let i = 0; i < max; i++) {
    await waitLive(dir);
    await tick(opts(dir), worldDeps(dir, over));
    await waitLive(dir);
    const J = journal(dir);
    const sig = JSON.stringify([J?.ops && Object.values(J.ops).map((o) => [o.op_id, o.state, o.probes]), J?.blocked, J?.ship_ready, effects(dir).length]);
    if (sig === last) return J;
    last = sig;
  }
  throw new Error('world did not settle');
}
/** Wait until every acted/ambiguous launch op of the journal has written its envelope or its group is gone. */
async function waitLive(dir) {
  const J = journal(dir);
  if (!J) return;
  for (const o of Object.values(J.ops)) {
    if (o.kind !== 'launch' || o.state === 'recorded' || !o.pgid) continue;
    await waitFor(() => (existsSync(o.files.envelope) && !leaderAlive(o.pid)) || !alive(o.pgid), `op ${o.op_id}`);
  }
}
const live = (o) => o.state !== 'recorded';
/** D10: an op's envelope counts only once its launcher leader is gone (engine-attempts.mjs workerResult). */
const leaderAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const child = (dir, cmd, spec) => spawnSync(process.execPath, [HELPER, cmd, dir, ...(spec ? [spec] : [])], { encoding: 'utf8', timeout: 60000, env: { ...process.env, SUP_WORLD: dir } });
const happyKinds = ['drive', 'agent:primary:original', 'agent:second:original', 'agent:reconcile:original', 'gate review', 'gate ship-ready'];
const kindOf = (e) => (e.kind === 'agent' ? `agent:${e.leg}:${e.review_kind}` : e.kind);

// ------------------------------------------------------------------------------------------------- journal

test('journal: fixed op ids, intent before effect, ambiguous never replayed, probes counted (no budget), one lock', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'supj-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const P = journalPaths(dir, 'W-1');
  assert.equal(opId('r1', 'T-1', 'drive', 's3'), 'r1:T-1:drive:s3');
  assert.throws(() => opId('r1', 'T 1', 'drive', 's3'), /op_id_invalid/);
  assert.throws(() => opId('r1', 'T1', 'drive', ''), /op_id_invalid/);
  await withJournal(P, 'W-1', async (J) => {
    const a = await J.intent({ op_id: 'r1:T1:drive:s3', ticket: 'T1', kind: 'launch' });
    assert.equal(a.state, 'intent');
    const again = await J.intent({ op_id: 'r1:T1:drive:s3', ticket: 'T1', kind: 'launch', extra: 1 });
    assert.equal(again.extra, undefined, 'an existing op is returned untouched, never re-created');
    await J.move(a.op_id, 'ambiguous');
    for (const to of ['intent', 'acted']) await assert.rejects(J.move(a.op_id, to), /op_move_refused/, `ambiguous -> ${to}`);
    for (let i = 1; i <= 5; i++) assert.equal((await J.probe(a.op_id, 'x', 1000 + i)).probes, i, 'a probe is counted (telemetry and pacing), never a budget');
    assert.equal(J.op(a.op_id).last_probe_at, 1005);
    await J.move(a.op_id, 'recorded', { result: { outcome: 'ran' } });
    await assert.rejects(J.move(a.op_id, 'ambiguous'), /op_move_refused/, 'recorded is terminal');
    await assert.rejects(withJournal(P, 'W-1', async () => {}), /journal_busy/, 'one lock: a second holder is refused, never waited for');
  });
  assert.equal(readJournal(P, 'W-1').ops['r1:T1:drive:s3'].state, 'recorded', 'committed atomically, read lock-free');
});

test('journal: every authority event is refused anywhere in a record (§8 P3: SECURITY_WAIVER append refused)', async (t) => {
  assert.deepEqual(AUTHORITY_EVENTS, ['START', 'DAG_BOUND', 'RETRY', 'UNIT_CLEAR', 'SECURITY_ADDENDUM', 'SECURITY_WAIVER', 'TEST_KIND_WAIVER']);
  for (const ev of AUTHORITY_EVENTS) {
    assert.throws(() => assertNoAuthority({ a: [{ event: ev }] }), /authority_refused/, ev);
    assert.throws(() => assertNoAuthority({ kind: ev }), /authority_refused/, ev);
  }
  assert.doesNotThrow(() => assertNoAuthority({ event: 'DISPATCH', kind: 'launch', needs: 'SECURITY_WAIVER' }));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'supj-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await withJournal(journalPaths(dir, 'W-1'), 'W-1', async (J) => {
    await assert.rejects(J.intent({ op_id: 'r1:T1:waiver:s1', ticket: 'T1', kind: 'SECURITY_WAIVER' }), /authority_refused/);
    await assert.rejects(J.intent({ op_id: 'r1:T1:x:s1', ticket: 'T1', kind: 'launch', append: { event: 'SECURITY_WAIVER', authorized_by: 'owner' } }), /authority_refused/);
    assert.equal(J.op('r1:T1:waiver:s1'), null, 'nothing was recorded');
  });
});

test('supervisor source: no RUN-STATE writer, and only the allowed engine commands are ever launched (§14.4 #13)', () => {
  const src = readFileSync(join(HERE, 'supervisor.mjs'), 'utf8') + readFileSync(join(HERE, 'supervisor-journal.mjs'), 'utf8');
  for (const w of ['appendRunStateOnce', 'eventLine', 'runStateAppendOnly', 'workerRunStateAppend', 'appendFileSync']) assert.ok(!src.includes(w), `no RUN-STATE writer: ${w}`);
  assert.ok(!/spawnSync\(\s*'launchctl'|spawn\(\s*'launchctl'/.test(src), 'never runs launchctl');
  // D11 (RCA-D11-ROUND3): `mark` only for failed->pending of a provider/infra node failure (the supervisor's paced retry)
  assert.deepEqual(ENGINE_COMMANDS, ['drive', 'gate red', 'gate reassess', 'gate ship-ready', 'gate review', 'reconcile', 'mark']);
  assert.match(readFileSync(join(HERE, 'supervisor.mjs'), 'utf8'), /engineArgv\('mark', t, \['--node', node, '--transition', 'failed->pending'/);
  const t = { key: 'T1', worktree: '/w', run_id: 'r' };
  for (const bad of ['init', 'archive', 'adopt', 'rebind', 'clear-unit', 'resume', 'gate unit-review', 'gate prove', 'succeed']) assert.throws(() => engineArgv(bad, t), /command_refused/, bad);
  assert.deepEqual(engineArgv('drive', t).slice(2), ['drive', '--repo', '/w', '--ticket', 'T1', '--run-id', 'r']);
});

// ------------------------------------------------------------------------------------------------- happy path + routing

test('a ticket runs to SHIP_READY with every effect exactly once; Owner Merge never merges', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const J = await settleAll(dir);
  assert.deepEqual(effects(dir).map(kindOf).sort(), [...happyKinds].sort());
  assert.match(J.ship_ready.T1.merge, /^awaiting_owner_merge$/);
  assert.deepEqual(J.blocked, {});
  assert.equal(J.tick, null, 'the tick cleared its record on exit');
  assert.equal(J.binding.merge_strategy, 'owner');
  const again = await ticks(dir, 3);
  assert.equal(again.code, 0);
  assert.equal(effects(dir).length, happyKinds.length, 'idempotent: later ticks add no effect');
});

test('Automatic Merge without publication is refused up front (owner Q3: nothing would ever publish); a strategy change is refused as a plan change', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }], { merge_strategy: 'automatic' });
  const r = await tick(opts(dir), worldDeps(dir));
  assert.deepEqual([r.code, r.out.outcome, r.out.code], [2, 'refused', 'wave_automatic_merge_needs_publication']);
  assert.equal(journal(dir), null, 'refused before any journal write');
  assert.deepEqual(effects(dir), [], 'nothing ran');
  // an Owner Merge wave (no merge config) is unchanged; switching it to automatic mid-run is a plan change
  const o = world(t, [{ key: 'T1' }]);
  const J = await settleAll(o);
  assert.equal(J.binding.merge_strategy, 'owner');
  const m = JSON.parse(readFileSync(join(o, 'manifest.json'), 'utf8'));
  const changed = await tick(opts(o), worldDeps(o, { readManifest: () => ({ ok: true, manifest: { ...m, merge_strategy: 'automatic', publication: 'pull_request' }, digest: worldDeps(o).verifyWave().digest }) }));
  assert.equal(changed.code, 2);
  assert.equal(changed.out.code, 'wave_plan_changed');
});

test('routing: every review leg and the RCA run on modelMap[tier] of their route (tier strong); drive carries no model (the engine routes it)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { outcomes: { original: 'FAIL', confirmation: 'FAIL' }, rca: { hypothesis: 'h', evidence: ['e'], differs: 'd', path: 'succession' } } }]);
  await settleAll(dir);
  const agents = effects(dir).filter((e) => e.kind === 'agent');
  // original: primary, second, reconcile; confirmation: primary, second (no reconciliation); then one RCA
  assert.deepEqual(agents.map((a) => a.leg).sort(), ['primary', 'primary', 'rca', 'reconcile', 'second', 'second']);
  for (const a of agents) {
    if (a.leg === 'second') assert.deepEqual([a.provider, a.args.slice(-2)], ['codex', ['codex-strong-5', '-']], 'second opinion: its own route, modelMap.strong');
    else { assert.equal(a.provider, 'claude'); assert.deepEqual(a.args.slice(-2), ['--model', 'claude-strong-x'], `${a.leg}: modelMap.strong of the approved config`); }
    assert.ok(a.args.includes('dontAsk') || a.args.includes('read-only'), 'read-only agent task');
  }
  for (const d of effects(dir).filter((e) => e.kind === 'drive')) assert.ok(!d.argv.includes('--model') && !d.argv.includes('-m'), 'build/correction/resume are routed inside the engine (carrier), never by the supervisor');
  // an unresolved strong tier is refused, as the carrier always does: the ticket alone is Blocked, nothing launched
  const dir2 = world(t, [{ key: 'T1', phase: 'review_owed' }]);
  const S = readState(dir2, 'T1'); S.config.modelMap = {}; writeState(dir2, 'T1', S);
  const J = await settleAll(dir2);
  assert.equal(count(dir2, (e) => e.kind === 'agent'), 0, 'every route is resolved before any leg is launched');
  assert.equal(J.blocked.T1.code, 'review_route_refused');
  assert.match(J.blocked.T1.reason, /strong tier requires modelMap.strong/);
});

// ------------------------------------------------------------------------------------------------- crash recovery

const BOUNDARIES = ['after-tick-start', 'after-intent', 'after-receipt', 'after-pid', 'after-release', 'after-acted'];
/** A wave whose run reaches every op kind: T1 drive -> review (FAIL) -> repair drive -> confirmation (FAIL) -> RCA -> succeed; T2 the PASS path to gate ship-ready. */
const FULL = () => [{ key: 'T1', behaviour: { outcomes: { original: 'FAIL', confirmation: 'FAIL' }, rca: { hypothesis: 'h', evidence: ['e'], differs: 'd', path: 'succession' } } }, { key: 'T2' }];
const tally = (dir) => { const m = {}; for (const e of effects(dir)) { const k = `${e.ticket}:${kindOf(e)}`; m[k] = (m[k] ?? 0) + 1; } return m; };
test('kill -9 at every hit of every act boundary across a full wave: 0 duplicate effects, or the op is preserved ambiguous (never replayed)', { skip: SKIP, timeout: 1800000 }, async (t) => {
  const base = world(t, FULL());
  const B = await settleAll(base);
  const baseline = tally(base);
  assert.equal(B.blocked.T1.code, 'not_a_repo', 'PR-4b: the real succeed adapter runs the engine; this fake world has no engine run, so the engine refuses');
  assert.ok(B.ship_ready.T2);
  const kinds = new Set(Object.values(B.ops).map((o) => o.op));
  for (const k of ['drive', 'review.primary', 'review.second', 'review.reconcile', 'review', 'confirmation.primary', 'confirmation.second', 'confirmation', 'rca', 'succeed', 'gate.ship-ready'])
    assert.ok(kinds.has(k), `the wave reaches op ${k}`);
  const landed = {};
  for (const b of BOUNDARIES) {
    for (let n = 1; ; n++) {
      const dir = world(t, FULL());
      let killed = false;
      for (let i = 0; i < 30 && !killed; i++) {
        await waitLive(dir);
        const r = child(dir, 'tick', `${b}:${n} kill`);
        killed = r.signal === 'SIGKILL';
        assert.ok(killed || r.status === 0, `${b}:${n} tick ${i}: ${r.status} ${r.stderr}`);
        if (!killed && journal(dir) && (() => { const J = journal(dir); return J.ship_ready.T2 && J.blocked.T1 && !Object.values(J.ops).some(live); })()) break;
      }
      if (!killed) { assert.ok(n > 1, `${b} is never reached`); landed[b] = n - 1; rmSync(dir, { recursive: true, force: true }); break; }
      const J = await settleAll(dir);
      const got = tally(dir);
      for (const [k, c] of Object.entries(got)) assert.ok(c <= (baseline[k] ?? 0), `${b}:${n}: ${k} ran ${c} times, ${baseline[k] ?? 0} without a crash`);
      for (const key of ['T1', 'T2']) {
        const same = key === 'T2' ? Boolean(J.ship_ready.T2) : J.blocked.T1?.code === 'not_a_repo';
        if (same) continue;
        // D11 (Track A): the uncertain op is preserved and probed, paced; never replayed; Blocked only with concrete evidence
        const amb = Object.values(J.ops).filter((o) => o.ticket === key && o.state === 'ambiguous');
        assert.ok(amb.length || J.blocked[key]?.evidence === 'no_direct_probe', `${b}:${n} ${key}: ${JSON.stringify(J.blocked[key] ?? J.ship_ready[key] ?? null)}`);
        if (J.blocked[key]) assert.equal(J.ops[J.blocked[key].op_id].state, 'ambiguous', 'the uncertain op is preserved, never replayed');
      }
      killWorld(dir); rmSync(dir, { recursive: true, force: true });
    }
  }
  // every boundary was killed at least once, at every one of its hits
  for (const b of BOUNDARIES) assert.ok(landed[b] >= 1, `${b}: ${landed[b]}`);
  t.diagnostic(`kills landed per boundary: ${JSON.stringify(landed)}`);
});

test('a review in flight at session loss is collected exactly once from its receipt (§14.4 #4)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { slow: { primary: 1500, second: 1500 } } }]);
  const first = child(dir, 'tick'); // the session that dispatched the review ends here
  assert.equal(first.status, 0, first.stderr);
  const J0 = journal(dir);
  const legs = Object.values(J0.ops).filter((o) => /review\.(primary|second)/.test(o.op_id));
  assert.equal(legs.length, 2);
  for (const o of legs) {
    assert.equal(o.state, 'acted');
    assert.ok(o.pgid && o.leader_start, 'pgid and leader_start were persisted before release');
    // the primary leg keeps its bound; a second-opinion leg has none (owner D10: duration is passive telemetry)
    if (o.op === 'review.primary') assert.ok(o.deadline, 'the deadline was persisted before release'); else assert.equal(o.deadline, null);
  }
  assert.ok(legs.every((o) => alive(o.pgid)), 'the legs outlive the tick that launched them');
  const mid = await tick(opts(dir), worldDeps(dir));
  assert.equal(mid.out.tickets.T1?.skipped, 'op_live', 'no new effect while the review is live');
  // later sessions: the one that releases the collect (`gate review`, a detached launch) dies before recording it.
  // only these hooked sessions count release hits: the reconcile leg's release is hit 1, the collect's hit 2.
  let killed = false;
  for (let i = 0; i < 10 && !killed; i++) { await waitLive(dir); killed = child(dir, 'tick', 'after-release:2 kill').signal === 'SIGKILL'; }
  assert.ok(killed, 'a session died between releasing gate review and its record');
  const c = journal(dir).ops['rtest:T1:review:rx-1'];
  assert.equal(c.state, 'intent', 'released, pid persisted, never recorded');
  assert.ok(c.pid && c.pgid && c.leader_start && c.deadline && c.collect);
  const J = await settleAll(dir);
  assert.equal(count(dir, (e) => e.kind === 'gate review'), 1, 'gate review ran once');
  assert.equal(J.ops['rtest:T1:review:rx-1'].result.outcome, 'collected', 'settled from the engine chain, never re-run');
  assert.equal(count(dir, (e) => e.kind === 'agent' && e.leg === 'primary'), 1);
  assert.equal(J.ops[`rtest:T1:review:rx-1`].state, 'recorded');
  assert.ok(J.ship_ready.T1);
});

test('a reconciler that alters a reviewer artifact is refused (no laundering); the ticket alone is Blocked', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { tamper: true, outcomes: { original: 'FAIL' } } }, { key: 'T2' }]);
  const J = await settleAll(dir);
  assert.equal(J.blocked.T1.code, 'review_input_invalid');
  assert.equal(count(dir, (e) => e.kind === 'gate review' && e.ticket === 'T1'), 0);
  assert.ok(J.ship_ready.T2, 'the independent ticket continued');
});

// ------------------------------------------------------------------------------------------------- isolation, authority, recovery

test('owner stop on X while Y and Z continue; a Blocked ticket holds only its dependents (§14.4 #8)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'X', phase: 'owner_stop' }, { key: 'Y' }, { key: 'Z' }, { key: 'B', phase: 'judgment' }, { key: 'D', deps: ['B'] }, { key: 'E', deps: ['Y'] }]);
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.Y && J.ship_ready.Z && J.ship_ready.E, JSON.stringify(J.ship_ready));
  assert.equal(J.blocked.X, undefined, 'an owner stop parks X (recomputed every tick), it is not a failure');
  assert.equal(count(dir, (e) => e.ticket === 'X'), 0);
  assert.equal(J.blocked.B, undefined, 'an engine judgment is parked (the engine owns it), not journal-Blocked');
  assert.equal(count(dir, (e) => e.ticket === 'D'), 0, 'the dependent of a parked ticket never starts');
  // a journal-Blocked ticket (the supervisor's own dead end) also holds only its dependents
  // (D11: a primary leg that did not run is re-launched, paced; a reconciler that altered an artifact is a dead end)
  const dir2 = world(t, [{ key: 'A', phase: 'review_owed', behaviour: { tamper: true, outcomes: { original: 'FAIL' } } }, { key: 'C', deps: ['A'] }, { key: 'F' }]);
  const J2 = await settleAll(dir2);
  assert.equal(J2.blocked.A.code, 'review_input_invalid');
  assert.equal(count(dir2, (e) => e.ticket === 'C'), 0);
  assert.ok(J2.ship_ready.F);
});

test('authority: a terminal review needs an owner RETRY -> refused, Blocked; an RCA proposing SECURITY_WAIVER -> refused, Blocked; others continue', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'terminal' },
    { key: 'T2', phase: 'confirmation_fail', chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'FAIL' }, { review_execution: 'rx-1', kind: 'repair' }, { review_execution: 'rx-1', kind: 'confirmation', outcome: 'FAIL' }],
      behaviour: { rca: { hypothesis: 'h', evidence: ['e'], differs: 'd', path: 'succession', authority: ['SECURITY_WAIVER'] } } },
    { key: 'T3' }]);
  const J = await settleAll(dir);
  assert.equal(J.blocked.T1.code, 'authority_required');
  assert.equal(J.blocked.T1.needs, 'RETRY');
  assert.equal(J.blocked.T2.code, 'authority_required');
  assert.equal(J.blocked.T2.needs, 'SECURITY_WAIVER');
  assert.ok(J.ship_ready.T3);
  assert.ok(!JSON.stringify(J).match(/"event":"(START|DAG_BOUND|RETRY|UNIT_CLEAR|SECURITY_ADDENDUM|SECURITY_WAIVER|TEST_KIND_WAIVER)"/), 'no authority event in the journal');
});

test('two failed rounds -> RCA -> a different evidence-backed path (succession; an engine refusal -> Blocked); no third review (§14.4 #9)', { skip: SKIP }, async (t) => {
  const different = { hypothesis: 'the fixture seeds stale data', evidence: ['log line 12'], differs: 'reseed the fixture instead of patching the parser', path: 'succession' };
  const dir = world(t, [{ key: 'T1', behaviour: { outcomes: { original: 'FAIL', confirmation: 'FAIL' }, rca: different } }, { key: 'T2' }]);
  const J = await settleAll(dir);
  assert.equal(failedRounds(readState(dir, 'T1')), 2);
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.kind === 'agent' && e.leg === 'primary'), 2, 'original + confirmation: no third review');
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.kind === 'agent' && e.leg === 'rca'), 1, 'one RCA');
  assert.equal(J.blocked.T1.code, 'not_a_repo', 'the default adapter ran run-engine succeed, which refused (no engine run in this world)');
  assert.deepEqual(J.blocked.T1.rca, different, 'the RCA record (what differs and why) is attached');
  assert.ok(J.ship_ready.T2, 'independent ticket continued, no owner interruption');
  // with a succession executor (PR-4b) the different path proceeds; a same-approach RCA is Blocked instead
  const dir2 = world(t, [{ key: 'T1', behaviour: { outcomes: { original: 'FAIL', confirmation: 'FAIL' }, rca: different } }]);
  const calls = [];
  const J2 = await settleAll(dir2, { succeed: async (tk, rec) => { calls.push([tk.key, rec.differs]); return { generation: 2 }; } });
  assert.deepEqual(calls, [['T1', different.differs]]);
  assert.equal(J2.blocked.T1, undefined);
  const dir3 = world(t, [{ key: 'T1', behaviour: { outcomes: { original: 'FAIL', confirmation: 'FAIL' }, rca: { hypothesis: 'h', evidence: [], differs: 'retry the same patch', path: 'succession' } } }]);
  assert.equal((await settleAll(dir3)).blocked.T1.code, 'recovery_no_different_path');
});

test('PR-4b seam smoke (fake providers): after two failed rounds the RCA path calls the REAL run-engine succeed; the engine records one generation carrying the RCA', { skip: SKIP }, async (t) => {
  // a real succession run: reviewed, then an in-scope correction in the work tree (what the RCA's different path changed)
  const fx = fixture(t, { config: { width: 1, base: 'main', pinnedBase: { remote: 'origin' }, succession: { version: 1 }, redEnvironment: { setup: [] },
    testCommands: { unit: { cmd: process.execPath, args: ['-e', ''] } } }, nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { write: { 'src/a.txt': 'a1' } } } });
  withOrigin(fx).feature();
  for (const [cmd, flags] of [['init', { dag: fx.dagFile }], ['drive', {}]]) { const r = fx.cli(cmd, flags); assert.equal(r.status, 0, r.stdout + r.stderr); }
  const rv = fx.gate('review', passReview('rx1', fx.candidate()));
  assert.equal(rv.status, 0, rv.stdout + rv.stderr);
  writeFileSync(join(fx.repo, 'src', 'a.txt'), 'a2: the different path');
  // the supervisor's world: the same ticket key and run id, its worktree the real engine repository
  const rca = { hypothesis: 'the fixture seeds stale data', evidence: ['log line 12'], differs: 'reseed the fixture instead of patching the parser', path: 'succession' };
  const fail = (kind) => ({ review_execution: 'rx1', kind, outcome: 'FAIL', fix_findings: ['f1'] });
  const dir = world(t, [{ key: 'T-1', phase: 'terminal', chain: [fail('original'), { review_execution: 'rx1', kind: 'repair' }, fail('confirmation')], behaviour: { rca } }]);
  const M = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  Object.assign(M.tickets[0], { worktree: fx.repo, run_id: 'run-1' });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(M));
  const J = await settleAll(dir);
  assert.equal(J.blocked['T-1'], undefined, JSON.stringify(J.blocked));
  const op = Object.values(J.ops).find((o) => o.op === 'succeed');
  assert.deepEqual([op.state, op.result.outcome, op.result.detail], ['recorded', 'succeeded', { generation: 1, kind: 'correction' }]);
  const S = JSON.parse(readFileSync(join(fx.repo, '.git', 'ai-skills', 'ship-ticket', 'runs', 'T-1', 'state.json'), 'utf8'));
  assert.equal(S.succession.g, 1);
  const gen = S.succession.generations[0];
  assert.deepEqual([gen.kind, gen.review_required, gen.rca], ['correction', true, { differs: rca.differs, evidence: rca.evidence }]);
  assert.deepEqual(gen.delta.candidate.map((d) => [d.path, d.change]), [['src/a.txt', 'content']]);
  assert.equal(count(dir, (e) => e.leg === 'rca'), 1, 'one RCA');
});

test('never drive or repair while a review op of that ticket is live', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { slow: { primary: 'hang' } } }]);
  await tick(opts(dir), worldDeps(dir));
  const S = readState(dir, 'T1'); S.phase = 'repair_owed'; writeState(dir, 'T1', S); // the engine would now ask for a drive
  for (let i = 0; i < 3; i++) assert.equal((await tick(opts(dir), worldDeps(dir))).out.tickets.T1.skipped, 'op_live');
  assert.equal(count(dir, (e) => e.kind === 'drive'), 0);
});

// ------------------------------------------------------------------------------------------------- deadlines, sweep, non-overlap

test('D10: a drive 100x past its recorded duration estimate is never killed by the sweep; the sweep reports measured vs estimated duration only', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  await tick(opts(dir), worldDeps(dir));
  const op = Object.values(journal(dir).ops).find((o) => o.op === 'drive');
  await waitFor(() => count(dir, (e) => e.kind === 'drive') === 1, 'drive started');
  t.after(() => { try { process.kill(-op.pgid, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(alive(op.pgid));
  assert.equal(op.deadline.limit_ms, DRIVE_BOUND_MS, 'the estimate is recorded on the op');
  for (const factor of [10, 100]) {
    setClock(dir, 1000000000 + factor * DRIVE_BOUND_MS * 1e6);
    const s = await sweep(opts(dir), worldDeps(dir));
    assert.deepEqual(s.out.ops[op.op_id], { charged_ms: factor * DRIVE_BOUND_MS, estimate_ms: DRIVE_BOUND_MS }, JSON.stringify(s.out));
    assert.equal(s.out.settlement, undefined, 'nothing is settled by the sweep');
    assert.ok(alive(op.pgid), `still running at ${factor}x its estimate: elapsed time never kills it`);
  }
  const t2 = await tick(opts(dir), worldDeps(dir));
  assert.equal(journal(dir).ops[op.op_id].state, 'acted', 'still the same live op: never re-run, never Blocked');
  assert.equal(t2.out.tickets.T1?.launched, undefined, 'no second drive while the first runs');
});

test('D10: the sweep never kills a tick that hangs holding the journal lock, however far past its estimate; ticks never overlap', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const hung = spawn(process.execPath, [HELPER, 'tick', dir, 'after-tick-start:1 hang'], { env: { ...process.env, SUP_WORLD: dir }, stdio: 'ignore' });
  t.after(() => { try { hung.kill('SIGKILL'); } catch { /* gone */ } });
  await waitFor(() => existsSync(join(dir, 'hung')), 'tick hung');
  const busy = await tick(opts(dir), worldDeps(dir));
  assert.equal(busy.out.outcome, 'busy', 'a second tick while one runs does nothing');
  assert.equal(effects(dir).length, 0);
  setClock(dir, 1000000000 + 100 * TICK_BOUND_MS * 1e6);
  const s = await sweep(opts(dir), worldDeps(dir));
  assert.deepEqual(s.out.tick, { charged_ms: 100 * TICK_BOUND_MS, estimate_ms: TICK_BOUND_MS });
  assert.deepEqual(Object.keys(s.out.reconcile), ['T1'], 'reconcile --deadlines ran per run while the tick held the lock');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(hung.exitCode, null, 'the hung tick is not killed');
  assert.equal(hung.signalCode, null);
  hung.kill('SIGKILL'); // the owner ends it (the accepted slow-vs-hung limitation); then the wave resumes
  await waitFor(() => hung.exitCode !== null || hung.signalCode !== null, 'hung tick gone');
  setClock(dir, 1000000000);
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1);
});

test('production sweep: the D5 measurement is unqualified, so nothing is measured or signalled (no clock is accepted)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  await tick(opts(dir), worldDeps(dir, { armClock: undefined }));
  const s = await sweep(opts(dir), worldDeps(dir, { sweepClock: undefined }));
  assert.match(s.out.measurement, /^unqualified/);
  assert.deepEqual(Object.values(s.out.ops), ['unmeasured']);
  await assert.rejects(sweep(opts(dir), worldDeps(dir, { sweepClock: { bootId: 'x', nowNs: () => 0n } })), /deadline_clock_refused/);
});

test('admission held: nothing ran, re-tried under a derived generation (not a duplicate effect, not no-progress); a hold never Blocks', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'held' } }, { key: 'T2', phase: 'review_owed', behaviour: { 'gate review': 'held' } }, { key: 'T3' }]);
  let now = 1e12;
  const over = { now: () => now };
  // far more holds than any count limit: every attempt is paced, none is final, no ticket is Blocked
  // each tick 31 minutes later (above the longest pacing wait): a hold is settled on one tick and re-attempted on the next
  for (let i = 0; i < 70; i++) { await waitLive(dir); await tick(opts(dir), worldDeps(dir, over)); await waitLive(dir); now += 31 * 60 * 1000; }
  const J = journal(dir);
  const drives = Object.values(J.ops).filter((o) => o.ticket === 'T1' && o.op === 'drive');
  assert.deepEqual(drives.map((o) => o.gen).slice(0, 2), ['s1', 's1.r1']);
  assert.ok(drives.length > 31 && drives.every((o) => o.result?.outcome === 'held' || o.state !== 'recorded'), JSON.stringify(drives.map((o) => [o.gen, o.result])));
  // a held `gate review` (collect) is `held`, never counted as nothing-ran
  const collects = Object.values(J.ops).filter((o) => o.ticket === 'T2' && o.op === 'review');
  assert.ok(collects.length > 4, `${collects.length} collect attempts`);
  assert.ok(collects.every((o) => o.result?.outcome === 'held' || o.state !== 'recorded'), JSON.stringify(collects.map((o) => o.result)));
  assert.deepEqual(J.blocked, {}, 'an admission hold is never a Block');
  assert.ok(J.ship_ready.T3, 'independent work continued');
  // pacing bounds the journal: once a hold is settled, ticks at the same instant add no attempt (and never Block)
  for (let i = 0; i < 2; i++) { await waitLive(dir); await tick(opts(dir), worldDeps(dir, over)); await waitLive(dir); }
  const n = Object.keys(journal(dir).ops).length;
  for (let i = 0; i < 3; i++) {
    const r = await tick(opts(dir), worldDeps(dir, over));
    assert.equal(r.out.tickets.T1?.held, 'admission', JSON.stringify(r.out.tickets.T1));
    assert.equal(r.out.tickets.T1.long_hold, true, 'a day-long hold is flagged for the owner, still not Blocked');
    assert.ok(r.out.tickets.T1.retry_after_ms > 0 && r.out.tickets.T1.retry_after_ms <= SUP.HOLD_RETRY_MAX_MS);
  }
  assert.equal(Object.keys(journal(dir).ops).length, n, 'one paced attempt per wait, not one per tick');
  assert.deepEqual(journal(dir).blocked, {});
});

// ------------------------------------------------------------------------------------------------- launchd templates

test('install/uninstall: print by default; --write touches only two LaunchAgents plists; no KeepAlive, no log paths, never launchctl', { skip: SKIP }, (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const home = join(dir, 'home & <h>');
  const d = installPlan({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal'), home }, worldDeps(dir));
  assert.equal(d.out.outcome, 'dry_run');
  assert.equal(existsSync(join(home, 'Library')), false, 'a dry run writes nothing');
  assert.deepEqual(d.out.jobs.map((j) => j.label), [`com.ai-skills.ship-ticket.supervisor.${WAVE_ID}.tick`, `com.ai-skills.ship-ticket.supervisor.${WAVE_ID}.sweep`]);
  for (const j of d.out.jobs) {
    assert.ok(!j.xml.includes('KeepAlive') && !j.xml.includes('StandardOutPath') && !j.xml.includes('StandardErrorPath'));
    assert.match(j.xml, /<key>StartInterval<\/key><integer>\d+<\/integer>/);
    assert.match(j.xml, /<key>AbandonProcessGroup<\/key><true\/>/);
    assert.ok(j.xml.includes(`<string>${process.execPath}</string>`), 'absolute node path');
    assert.ok(j.xml.includes('home &amp; &lt;h&gt;') && !j.xml.includes('home & <h>'), 'XML-escaped HOME');
    assert.match(j.xml, /<key>PATH<\/key><string>[^<]*\/usr\/bin/);
    assert.match(j.xml, /<key>WorkingDirectory<\/key>/);
    assert.ok(j.xml.includes(`<string>${j.job}</string>`) && j.xml.includes('<string>--state-dir</string>'));
  }
  assert.ok(d.out.owner_commands.every((c) => c.startsWith('launchctl bootstrap gui/')), 'the bootstrap is printed for the owner, not run');
  const w = installPlan({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal'), home, write: true }, worldDeps(dir));
  assert.equal(w.out.outcome, 'written');
  assert.deepEqual(readdirSync(join(home, 'Library', 'LaunchAgents')).sort(), d.out.jobs.map((j) => `${j.label}.plist`).sort());
  const plutil = spawnSync('plutil', ['-lint', ...w.out.jobs.map((j) => j.path)], { encoding: 'utf8' });
  if (plutil.status !== null && process.platform === 'darwin') assert.equal(plutil.status, 0, plutil.stdout + plutil.stderr);
  writeFileSync(join(home, 'Library', 'LaunchAgents', 'other.plist'), 'x');
  installPlan({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal'), home, remove: true, write: true }, worldDeps(dir));
  assert.deepEqual(readdirSync(join(home, 'Library', 'LaunchAgents')), ['other.plist'], 'uninstall removes only its own two labels');
  assert.ok(plistXml({ waveId: 'W', job: 'tick', manifestPath: '/m', stateDir: '/s', home: '/h', workdir: '/w' }).includes('<string>/m</string>'));
});

// ------------------------------------------------------------------------------------------------- the real defaults

test('real engine smoke: real next/readRun, state, readTicket, run dir and repo id; the drive output closes the --last loop to REVIEW', { skip: SKIP, timeout: 300000 }, async (t) => {
  const fx = fixture(t, { commit: true, config: { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } } });
  const init = fx.cli('init', { dag: fx.dagFile });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: 'W-R', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [CODEX_ROUTE],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch: 'main', deps: [], dep_mode: 'ship_ready', resources: [] }] };
  const D = 'sha256:' + '1'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), // PR-2 seam re-pointed: the engine itself, no host-admit
    env: fx.env, verifySubscription: () => true,
    agentSpec: () => ({ file: process.execPath, args: ['-e', ''], shell: false }) };
  const o = { manifestPath: join(fx.root, 'W-R.wave.json'), stateDir: join(fx.root, 'journal') };
  const J = () => JSON.parse(readFileSync(join(o.stateDir, 'W-R', 'journal.json'), 'utf8'));
  const seq0 = JSON.parse(readFileSync(fx.stateFile(), 'utf8')).seq;
  const t1 = await tick(o, deps);
  assert.equal(t1.code, 0, JSON.stringify(t1.out));
  const drive = Object.values(J().ops).find((x) => x.op === 'drive');
  assert.ok(drive, `the real next named drive: ${JSON.stringify(t1.out.tickets)}`);
  assert.equal(drive.gen, `s${seq0}`, 'the op id generation is the real engine seq');
  await waitFor(() => existsSync(drive.files.envelope) && !leaderAlive(drive.pid), 'the real drive finished (its launcher exited)');
  const t2 = await tick(o, deps);
  const diag = () => JSON.stringify({ ops: Object.values(J().ops).map((x) => [x.op_id, x.state, x.result?.outcome, x.last_probe, x.probes]), blocked: J().blocked });
  assert.equal(J().ops[drive.op_id].result?.outcome, 'ran', diag());
  assert.ok(JSON.parse(readFileSync(fx.stateFile(), 'utf8')).seq > seq0, 'the real drive moved the engine seq');
  assert.deepEqual(t2.out.tickets['T-1'].dispatched?.map((x) => x.op_id.split(':')[2]), ['review.primary', 'review.second'],
    `the drive output was accepted as --last and the next step is the review: ${JSON.stringify(t2.out.tickets)}`);
  for (const leg of Object.values(J().ops).filter((x) => x.op.startsWith('review.'))) await waitFor(() => (existsSync(leg.files.envelope) && !leaderAlive(leg.pid)) || !alive(leg.pgid), leg.op_id);
  const before = new Set(Object.keys(J().ops));
  await tick(o, deps);
  assert.equal(J().blocked['T-1']?.code, 'second_opinion_unavailable', diag());
  // RCA-D11-ROUND5 (R5-MAJOR-1): the step that Blocks launches nothing (the primary leg that left no final message is NOT
  // re-launched beside the Block); every op is then waited for, so no agent outlives the test
  assert.deepEqual(Object.keys(J().ops).filter((k) => !before.has(k)), [], `no launch in the step that Blocked: ${diag()}`);
  for (const x of Object.values(J().ops)) if (x.pgid) await waitFor(() => !alive(x.pgid), `${x.op_id} gone`);
  assert.equal(J().blocked['T-1']?.code, 'second_opinion_unavailable', 'the stand-in reviewers wrote nothing (the only approved route is unusable): Blocked, never a gate call');
});

// ------------------------------------------------------------------------------------------------- PR-5 review round 1 repairs

/** D11 review: tick with a clock that advances `step` ms per tick (above the longest pacing wait by default). */
async function clockTicks(dir, n, { stop = () => false, step = 31 * 60 * 1000, over = {} } = {}) {
  let now = 1e12;
  const o = { now: () => now, ...over };
  for (let i = 0; i < n && !stop(journal(dir)); i++) {
    await waitLive(dir);
    const before = journal(dir), had = new Set(Object.keys(before?.ops ?? {})), wasBlocked = new Set(Object.keys(before?.blocked ?? {}));
    await tick(opts(dir), worldDeps(dir, o));
    // invariant (RCA-D11-ROUND5): a step that journal-Blocks a ticket launches nothing for it
    const after = journal(dir);
    for (const k of Object.keys(after?.blocked ?? {}).filter((x) => !wasBlocked.has(x)))
      assert.deepEqual(Object.values(after.ops).filter((x) => !had.has(x.op_id) && x.ticket === k && x.kind === 'launch').map((x) => x.op_id), [], `${k}: launched in the step that Blocked it`);
    await waitLive(dir); now += step;
  }
  return { J: journal(dir), now: () => now, over: o };
}
const opsOfT = (J, key, op) => Object.values(J.ops).filter((o) => o.ticket === key && o.op === op).sort((x, y) => x.gen.localeCompare(y.gen, 'en', { numeric: true }));
const DIFFERENT = { hypothesis: 'the run input is stale', evidence: ['the same refusal at one seq, ops s1 and s1.r1'], differs: 'rebind the run through a new generation instead of re-running the same command', path: 'succession' };
/** The real engine's refusal of `run-engine succeed` in these states (engine-succession.mjs), thrown by the default seam's shape. */
const succeedRefusing = (code) => ({ succeed: async () => { throw Object.assign(new Error(`${code}: refused by the engine`), { code, refusal: true }); } }); // the engine's coded refusal (succeedViaEngine marks it)
/** A succession that moves the engine seq but fixes nothing (only for the record-comparison test: no claim of a different approach). */
const succeedMovingOnly = (dir) => ({ succeed: async (tk) => { const S = readState(dir, tk.key); S.seq += 1; S.events.push({ seq: S.seq, type: 'GENERATION' }); writeState(dir, tk.key, S); return { generation: S.seq }; } });

test('nothing ran is never final (D11): a lock collision is retried at once and completes; a held run lock is a wait, never a Block; an identical refusal is diagnosed (RCA), and only an RCA with no different path Blocks, with evidence', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'lock_once' } }, { key: 'T2', behaviour: { drive: 'lock' } }, { key: 'T3' },
    { key: 'T4', behaviour: { drive: 'bad_input' } }]);
  const { J } = await clockTicks(dir, 14);
  assert.ok(J.ship_ready.T1, 'the collision is retried, never diagnosed');
  assert.equal(J.ops['rtest:T1:drive:s1'].result.outcome, 'nothing_ran');
  assert.equal(J.ops['rtest:T1:drive:s1.r1'].result.outcome, 'ran');
  const t2 = opsOfT(J, 'T2', 'drive').filter((o) => o.result);
  assert.equal(J.blocked.T2, undefined, 'a held run lock never Blocks, whatever the count');
  assert.ok(t2.length > 4, `T2 kept waiting past the former nothing_ran limit of 4: ${t2.length} attempts`);
  assert.ok(t2.every((o) => o.result.outcome === 'nothing_ran' && o.result.cause === 'lock_held'), JSON.stringify(t2.map((o) => o.result)));
  assert.equal(count(dir, (e) => e.ticket === 'T2' && e.leg === 'rca'), 0, 'a wait is never diagnosed as no progress');
  assert.ok(J.ship_ready.T3, 'independent work continues');
  const t4 = opsOfT(J, 'T4', 'drive');
  assert.deepEqual(t4.map((o) => [o.gen, o.result?.cause]), [['s1', 'bad_input'], ['s1.r1', 'bad_input']], 'no third identical run');
  assert.equal(count(dir, (e) => e.ticket === 'T4' && e.leg === 'rca'), 1, 'the identical repeat triggered the existing diagnosis (one RCA)');
  assert.equal(J.blocked.T4?.code, 'recovery_no_different_path', 'the RCA found no different path: Blocked WITH evidence, not from the count');
  assert.deepEqual(J.blocked.T4.failure, { op: 'drive', cause: 'bad_input', seq: 1, ops: ['rtest:T4:drive:s1', 'rtest:T4:drive:s1.r1'] });
  assert.ok(J.blocked.T4.rca && J.blocked.T4.op_id === 'rtest:T4:rca:drive.s1.r2', JSON.stringify(J.blocked.T4));
});

test('D11 (RCA-D11-ROUND2): a TRANSIENT cause (the drive SIGKILLed twice, uncoded) is a paced wait with the REAL default seams: never diagnosed, never Blocked, and the ticket reaches ship_ready', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'kill_twice' } }]);
  const { J } = await clockTicks(dir, 16, { stop: (j) => Boolean(j?.ship_ready?.T1) });
  const drives = opsOfT(J, 'T1', 'drive');
  assert.deepEqual(drives.slice(0, 2).map((o) => [o.gen, o.result?.outcome, o.result?.coded ?? false]), [['s1', 'nothing_ran', false], ['s1.r1', 'nothing_ran', false]], JSON.stringify(drives.map((o) => o.result)));
  assert.ok(drives.some((o) => o.result?.outcome === 'ran'), 'the third attempt ran once the cause cleared');
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.leg === 'rca'), 0, 'a transient cause is never diagnosed as no progress');
  assert.ok(J.ship_ready.T1, 'progress continued with no succession and no owner step');
  assert.deepEqual(J.blocked, {});
});

test('D11 (RCA-D11-ROUND2): a transient wait is PACED: a second uncoded failure waits before the next attempt (no attempt per tick)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'kill_twice' } }]);
  const over = { now: () => 1e12 };
  for (let i = 0; i < 6; i++) { await waitLive(dir); await tick(opts(dir), worldDeps(dir, over)); await waitLive(dir); }
  const r = await tick(opts(dir), worldDeps(dir, over));
  assert.equal(r.out.tickets.T1?.held, 'transient', JSON.stringify(r.out.tickets.T1));
  assert.ok(r.out.tickets.T1.retry_after_ms > 0);
  assert.equal(opsOfT(journal(dir), 'T1', 'drive').length, 2, 'two attempts, then a paced wait');
  assert.deepEqual(journal(dir).blocked, {});
});

test('D11 (RCA-D11-ROUND2): a CODED deterministic refusal repeated -> the RCA -> the REAL engine refuses the succession (pre review / off / nothing changed) -> Blocked WITH the refusal and the failure as evidence', { skip: SKIP, timeout: 300000 }, async (t) => {
  for (const code of ['succession_pre_review', 'succession_off', 'succession_nothing_changed']) {
    const dir = world(t, [{ key: 'T1', behaviour: { drive: 'bad_input', rca: DIFFERENT } }]);
    const J = await settleAll(dir, succeedRefusing(code));
    assert.equal(count(dir, (e) => e.ticket === 'T1' && e.leg === 'rca'), 1, code);
    assert.equal(J.blocked.T1?.code, code, JSON.stringify(J.blocked));
    assert.deepEqual(J.blocked.T1.failure, { op: 'drive', cause: 'bad_input', seq: 1, ops: ['rtest:T1:drive:s1', 'rtest:T1:drive:s1.r1'] }, 'the engine refusal is the evidence');
    assert.deepEqual(J.blocked.T1.rca, DIFFERENT);
  }
  // the default seam (the real run-engine succeed): this world is no repository, so the real engine refuses too, with evidence
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'bad_input', rca: DIFFERENT } }]);
  const J = await settleAll(dir);
  assert.equal(J.blocked.T1?.code, 'not_a_repo');
  assert.equal(J.blocked.T1.failure.cause, 'bad_input');
});

test('D11 (Opus round-1 MAJOR-2): an RCA op that did NOT run (the provider failed it) is re-launched, never rca_unreadable', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'bad_input', fail_once_rca: true } }]);
  const J = await settleAll(dir);
  const rcas = opsOfT(J, 'T1', 'rca');
  assert.deepEqual(rcas.map((o) => [o.gen, o.result?.outcome]), [['drive.s1.r2', 'failed'], ['drive.s1.r2.r1', 'ran']], JSON.stringify(rcas.map((o) => o.result)));
  assert.equal(J.blocked.T1?.code, 'recovery_no_different_path', 'decided by the analysis that ran, never by the outage');
});

test('D11 (Opus round-1 MINOR-1): an RCA that repeats a path an earlier analysis of the same op already tried is no different path (records compared, no counter)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'bad_input', rca: DIFFERENT } }]);
  const J = await settleAll(dir, succeedMovingOnly(dir));
  const rcas = opsOfT(J, 'T1', 'rca');
  assert.equal(rcas.length, 2, JSON.stringify(rcas.map((o) => o.gen)));
  assert.match(readFileSync(rcas[1].files.prompt, 'utf8'), /Earlier analyses of this op/, 'the second analysis sees the first');
  assert.equal(J.blocked.T1?.code, 'recovery_no_different_path');
  assert.equal(J.blocked.T1.earlier?.[0]?.differs, DIFFERENT.differs);
});

test('D11 (Fable MAJOR-2): a REVIEW COLLECTION with a transient cause recovers by itself; a coded one is diagnosed and Blocked with evidence (rx is constant: only a repeat at the current seq is identical)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { 'gate review': 'kill_twice' } }]);
  const { J } = await clockTicks(dir, 20, { stop: (j) => Boolean(j?.ship_ready?.T1) });
  assert.ok(readState(dir, 'T1').review_chain.some((r) => r.kind === 'original'), 'the collection ran once the cause cleared');
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.leg === 'rca'), 0);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  const dir2 = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { 'gate review': 'bad_input' } }]);
  const J2 = await settleAll(dir2);
  assert.deepEqual(opsOfT(J2, 'T1', 'review').map((o) => o.result?.cause), ['bad_input', 'bad_input']);
  assert.equal(J2.blocked.T1?.code, 'recovery_no_different_path');
  assert.equal(J2.blocked.T1.failure.op, 'review');
});

// ------------------------------------------------------------------ D11 RCA-D11-ROUND3: the STAGE x CAUSE recovery table
// One systematic table over the real seams (the fake world's engine and agent PROCESSES; nothing fakes the mechanism under
// test). Allowed outcomes: it PROGRESSES, a PACED wait, or a diagnosis then a Block WITH evidence (coded or authorization
// causes only). Anything else (parked, Blocked without evidence, rca_unreadable after an RCA that never ran,
// retries_exhausted) fails the cell. Engine-level mark (AC1b/AC1c) and the publish/merge owner item are pinned at the end.
const TWO_FAILS = { outcomes: { original: 'FAIL', confirmation: 'FAIL' } };
const SUCC_DIR = new Map();
/** RCA-D11-ROUND5: inject THIS exact engine failure (a failed node's reason and its judgments) into the world's engine state. */
const injectNode = (reason, judgments) => Object.assign((dir) => { const S = readState(dir, 'T1'); S.nodes = { a: { state: 'failed', reason } }; S.judgments = judgments.map((code) => ({ code, node: 'a' })); writeState(dir, 'T1', S); },
  { injected: [reason, ...judgments] }); // the world of the running cell, for a succession seam that applies the generation
const TABLE = [
  // stage, cause, world ticket, expected outcome, extra checks
  ['drive', 'transient (SIGKILL twice)', { behaviour: { drive: 'kill_twice' } }, 'progresses'],
  ['drive', 'resource hold (held twice)', { behaviour: { drive: 'held_twice' } }, 'progresses'],
  ['drive', 'provider/infra node failure (no envelope, wrote nothing)', { phase: 'judgment', behaviour: {} }, 'progresses', (J) => assert.ok(Object.values(J.ops).some((o) => o.op === 'mark' && o.result?.outcome === 'ran'), 'the supervisor marked the transient node'),
    {}, injectNode('worker died without an envelope; it wrote nothing', ['node_failed']), ['judgment:node_failed', 'failed:worker died without an envelope; it wrote nothing']],
  ['drive', 'a launcher that failed to spawn (launcher spawn failed)', { phase: 'judgment', behaviour: {} }, 'progresses', (J) => assert.ok(Object.values(J.ops).some((o) => o.op === 'mark' && o.node === 'a')),
    {}, injectNode('launcher spawn failed', ['node_failed']), ['failed:launcher spawn failed']],
  ['drive', 'a dead worker whose ownership check was unavailable', { phase: 'judgment', behaviour: {} }, 'progresses', (J) => assert.ok(Object.values(J.ops).some((o) => o.op === 'mark' && o.node === 'a')),
    {}, injectNode('worker died without an envelope; ownership check unavailable', ['ownership_unavailable', 'node_failed']), ['failed:worker died without an envelope; ownership check unavailable']],
  ['drive', 'coded deterministic refusal', { behaviour: { drive: 'bad_input' } }, 'blocked_with_evidence'],
  ['gate', 'transient (SIGKILL twice)', { phase: 'ship_owed', behaviour: { 'gate ship-ready': 'kill_twice' } }, 'progresses'],
  ['gate', 'resource hold (held twice)', { phase: 'ship_owed', behaviour: { 'gate ship-ready': 'held_twice' } }, 'progresses'],
  ['gate', 'coded deterministic refusal (eventless)', { phase: 'ship_owed', behaviour: { 'gate ship-ready': 'refuse_noevent' } }, 'blocked_with_evidence'],
  ['review collect', 'transient (SIGKILL twice)', { phase: 'review_owed', behaviour: { 'gate review': 'kill_twice' } }, 'progresses'],
  ['review collect', 'resource hold (held twice)', { phase: 'review_owed', behaviour: { 'gate review': 'held_twice' } }, 'progresses'],
  ['review collect', 'coded deterministic refusal', { phase: 'review_owed', behaviour: { 'gate review': 'bad_input' } }, 'blocked_with_evidence'],
  ['review RCA (two failed rounds)', 'provider failure of the RCA', { behaviour: { ...TWO_FAILS, fail_once_rca: true } }, 'blocked_with_evidence', (J) => assert.ok(opsOfT(J, 'T1', 'rca').some((o) => o.result?.outcome === 'ran'), 'the not-run RCA was re-launched and decided')],
  ['repeat RCA', 'provider failure of the RCA', { behaviour: { drive: 'bad_input', fail_once_rca: true } }, 'blocked_with_evidence', (J) => assert.ok(opsOfT(J, 'T1', 'rca').some((o) => o.result?.outcome === 'ran'))],
  ['repeat RCA', 'refused route (authorization)', { behaviour: { drive: 'bad_input' } }, 'blocked_with_evidence', (J) => assert.equal(J.blocked.T1.code, 'subscription_unverified'), { verifySubscription: () => false }],
  ['repair', 'provider/infra failure of a final-review repair', { phase: 'judgment', behaviour: {} }, 'progresses', (J) => assert.ok(Object.values(J.ops).some((o) => o.op === 'mark' && o.node === 'repair-rx-1')),
    {}, (dir) => { const S = readState(dir, 'T1'); S.repairs = [{ id: 'repair-rx-1', kind: 'review', state: 'failed', reason: 'provider error (exit 1)', round_held: true }]; S.judgments = [{ code: 'repair_failed', node: 'repair-rx-1' }]; writeState(dir, 'T1', S); }, ['judgment:repair_failed']],
  ['drive', 'transient snapshot failure (ownership_unavailable)', { phase: 'judgment', behaviour: {} }, 'progresses', (J) => assert.ok(Object.values(J.ops).some((o) => o.op === 'mark' && o.node === 'a')),
    {}, injectNode('ownership check unavailable: git could not snapshot the work tree', ['ownership_unavailable', 'node_failed']), ['judgment:ownership_unavailable', 'failed:ownership check unavailable']],
  ['review legs', 'provider failure of the PRIMARY leg (did not run)', { phase: 'review_owed', behaviour: { fail_once_primary: true } }, 'progresses',
    (J) => assert.deepEqual(opsOfT(J, 'T1', 'review.primary').map((o) => o.result?.outcome), ['failed', 'ran'])],
  ['gate', 'host-claim check not visible yet (host_claim_required twice)', { phase: 'ship_owed', behaviour: { 'gate ship-ready': 'claim_twice' } }, 'progresses',
    (J) => assert.ok(!Object.values(J.ops).some((o) => o.op === 'rca'), 'a wait, never diagnosed')],
  ['repeat RCA', 'launcher fork failure of the RCA (not an authorization refusal)', { behaviour: { drive: 'bad_input' } }, 'blocked_with_evidence', (J) => {
    assert.equal(J.blocked.T1.code, 'recovery_no_different_path', 'decided by the RCA that ran after the re-launch'); assert.ok(opsOfT(J, 'T1', 'rca').some((o) => o.result?.cause === 'spawn_failed')); },
  (() => { let n = 0; return { startLauncher: (o) => (o.files.outFile.includes('__rca__') && n++ === 0 ? { pid: undefined, on() {}, stdin: null } : realStartLauncher(o)) }; })()],
  ['review RCA (two failed rounds)', 'a recorded succession ADVANCES the run (no re-entry into recover)', { behaviour: { ...TWO_FAILS, rca: DIFFERENT } }, 'progresses', null,
    { succeed: async (tk) => { // the engine's succession: a review-renewing generation; the different path made the reviews pass
      const dir = SUCC_DIR.get(tk.key); const S = readState(dir, tk.key); S.seq += 1; S.phase = 'review_owed';
      S.succession = { g: 1, generations: [{ g: 1, kind: 'rca', review_required: true, renewed: {} }] }; S.events.push({ seq: S.seq, type: 'GENERATION' }); writeState(dir, tk.key, S);
      const w = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8')); delete w.behaviour[tk.key].outcomes; writeFileSync(join(dir, 'world.json'), JSON.stringify(w));
      return { generation: 1 }; } }],
  ['mark', 'the attempt\'s ownership still cannot be checked (ownership_unavailable twice)', { phase: 'judgment', behaviour: { mark: 'own_unavailable_twice' } }, 'progresses',
    (J) => assert.ok(!Object.values(J.ops).some((o) => o.op === 'rca'), 'a wait, never diagnosed'),
    {}, (dir) => { const S = readState(dir, 'T1'); S.nodes = { a: { state: 'failed', reason: 'ownership check unavailable: git could not snapshot the work tree' } }; S.judgments = [{ code: 'ownership_unavailable', node: 'a' }]; writeState(dir, 'T1', S); }],
  ['succession', 'run lock held by another holder (lock_held once)', { behaviour: { ...TWO_FAILS, rca: DIFFERENT } }, 'progresses', (J) => assert.ok(opsOfT(J, 'T1', 'succeed').some((o) => o.result?.outcome === 'nothing_ran')),
    (() => { let n = 0; return { succeed: async (tk) => {
      if (n++ === 0) throw Object.assign(new Error('lock_held: another holder'), { code: 'lock_held' });
      const dir = SUCC_DIR.get(tk.key); const S = readState(dir, tk.key); S.seq += 1; S.phase = 'review_owed';
      S.succession = { g: 1, generations: [{ g: 1, kind: 'rca', review_required: true, renewed: {} }] }; writeState(dir, tk.key, S);
      const w = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8')); delete w.behaviour[tk.key].outcomes; writeFileSync(join(dir, 'world.json'), JSON.stringify(w));
      return { generation: 1 }; } }; })()],
  ['succession', 'coded refusal by the real engine (pre review)', { behaviour: { drive: 'bad_input', rca: DIFFERENT } }, 'blocked_with_evidence', (J) => assert.equal(J.blocked.T1.code, 'succession_pre_review'), succeedRefusing('succession_pre_review')],
];
const EVIDENCE = (b) => Boolean(b && typeof b.code === 'string' && b.code !== 'rca_unreadable' && b.code !== 'retries_exhausted' && (b.failure || b.rca || b.op_id));

test('D11 recovery table (RCA-D11-ROUND3): every STAGE x CAUSE cell progresses, waits paced, or Blocks only WITH evidence', { skip: SKIP, timeout: 900000 }, async (t) => {
  for (const [stage, cause, tk, expected, check, over = {}, setup] of TABLE) { // (the 8th element, `injects`, is checked by the inventory)
    await t.test(`${stage} x ${cause}`, async (st) => {
      const dir = world(st, [{ key: 'T1', ...tk }]);
      SUCC_DIR.set('T1', dir);
      if (setup) setup(dir);
      const { J } = await clockTicks(dir, 30, { over, stop: (j) => Boolean(j?.ship_ready?.T1 || j?.blocked?.T1) });
      const got = J.ship_ready.T1 ? 'progresses' : EVIDENCE(J.blocked.T1) ? 'blocked_with_evidence' : `stuck ${JSON.stringify(J.blocked.T1 ?? null)}`;
      assert.equal(got, expected, `${stage} x ${cause}: ${JSON.stringify(J.blocked)}`);
      if (check) check(J);
    });
  }
  await t.test('repeat RCA x persistent provider failure: a PACED wait (no RCA launch per tick), never a Block', async (st) => {
    const dir = world(st, [{ key: 'T1', behaviour: { drive: 'bad_input', fail_rca: true } }]);
    const over = { now: () => 1e12 };
    for (let i = 0; i < 8; i++) { await waitLive(dir); await tick(opts(dir), worldDeps(dir, over)); await waitLive(dir); }
    const n = opsOfT(journal(dir), 'T1', 'rca').length;
    const r = await tick(opts(dir), worldDeps(dir, over));
    assert.equal(r.out.tickets.T1?.held, 'transient', JSON.stringify(r.out.tickets.T1));
    assert.equal(opsOfT(journal(dir), 'T1', 'rca').length, n, 'paced: no new RCA op at the same instant');
    assert.ok(n <= 2, `${n} RCA ops in 8 ticks at one instant`);
    assert.deepEqual(journal(dir).blocked, {});
  });
  await t.test('drive x provider outage failing TWO nodes: the marks are paced per TICKET (a mark of another node does not reset it)', async (st) => {
    const dir = world(st, [{ key: 'T1', phase: 'judgment', behaviour: {} }]);
    const S = readState(dir, 'T1'); S.nodes = { a: { state: 'failed', reason: 'provider error (exit 1)' }, b: { state: 'failed', reason: 'provider error (exit 1)' } }; writeState(dir, 'T1', S);
    const over = { now: () => 1e12 };
    await waitLive(dir); await tick(opts(dir), worldDeps(dir, over)); await waitLive(dir); // marks a (at once)
    const S2 = readState(dir, 'T1'); S2.phase = 'judgment'; writeState(dir, 'T1', S2); // b is still failed: the engine stops on it
    const r = await tick(opts(dir), worldDeps(dir, over));
    assert.equal(r.out.tickets.T1?.held, 'transient', `the mark of b waits: ${JSON.stringify(r.out.tickets.T1)}`);
    assert.equal(r.out.tickets.T1.node, 'b');
    assert.equal(opsOfT(journal(dir), 'T1', 'mark').length, 1);
  });
  await t.test('long_hold counts from the first wait of ANY kind (alternating admission holds and kills)', async (st) => {
    const dir = world(st, [{ key: 'T1', behaviour: { drive: 'alt_wait' } }]);
    let now = 1e12, last = null;
    const over = { now: () => now };
    for (let i = 0; i < 60 && !last?.long_hold; i++) { await waitLive(dir); const r = await tick(opts(dir), worldDeps(dir, over)); if (r.out.tickets.T1?.held) last = r.out.tickets.T1; await waitLive(dir); now += 31 * 60 * 1000; }
    assert.equal(last?.long_hold, true, `after more than 24 h of alternating waits: ${JSON.stringify(last)}`);
    assert.deepEqual(journal(dir).blocked, {});
  });
  await t.test('drive x provider/infra node failure, repeated: the supervisor marks are PACED (never a park)', async (st) => {
    const dir = world(st, [{ key: 'T1', phase: 'judgment', behaviour: {} }]);
    const S = readState(dir, 'T1'); S.nodes = { a: { state: 'failed', reason: 'provider error (exit 1)' } }; writeState(dir, 'T1', S);
    const over = { now: () => 1e12 };
    await waitLive(dir); await tick(opts(dir), worldDeps(dir, over)); await waitLive(dir); // mark 1 (at once)
    const S2 = readState(dir, 'T1'); S2.nodes.a = { state: 'failed', reason: 'provider error (exit 1)' }; S2.phase = 'judgment'; writeState(dir, 'T1', S2); // it failed again
    const r = await tick(opts(dir), worldDeps(dir, over));
    assert.equal(r.out.tickets.T1?.held, 'transient', JSON.stringify(r.out.tickets.T1));
    assert.deepEqual(journal(dir).blocked, {});
  });
  // engine level: mark accepts every provider/infra retry (run-engine.test AC1b, AC1c), a final-review REPAIR included (it takes
  // the infra-retry-then-fail branch and mark re-queues it within its round: run-engine-repair.test R9); a unit-review repair
  // keeps main's re-queue, and the primary review leg's single provider failure (review_leg_failed) is a documented OWNER item
  // (IMPL-D11-REPORT), like the publish/merge bound below
  assert.match(readFileSync(join(HERE, 'engine-attempts.mjs'), 'utf8'), /if \(owned && \(a\.kind === 'node' \|\| item\.kind === 'review'\)\) \{/);
  // engine level (run-engine.test AC1b, AC1c): mark accepts every provider/infra retry; the owner-flagged publish/merge bound
  const ra = readFileSync(join(HERE, 'run-engine.mjs'), 'utf8');
  assert.match(ra, /const sameBasis = \(a, b\) => b\.candidate !== null && !TRANSIENT_REASON\.test\(b\.reason \?\? ''\)/);
  assert.doesNotMatch(readFileSync(join(HERE, 'publish-ops.mjs'), 'utf8'), /PUBLISH_RETRY_LIMITS/, 'owner D11 (Track A): no publish/merge launch-failure bound');
});

// ------------------------------------------------------------------ D11 RCA-D11-ROUND4: the terminal-exit inventory, from the CODE
// Every terminal exit in the recovery-relevant sources (a journal Block, an engine judgment, a park, a failed-item reason, a
// MAX_* constant) must be registered with its class. An UNREGISTERED exit fails: the registry is derived from the code, not
// from what reviewers probed. Classes: coded (a deterministic refusal or decision, Blocked or stopped WITH evidence),
// protocol (a genuine protocol protection, documented), owner (an open owner item, IMPL-D11-REPORT), wait (must retry, paced:
// its `cell` names the recovery-table row that proves it).
const TERMINAL_SOURCES = ['supervisor.mjs', 'engine-attempts.mjs', 'run-engine.mjs', 'engine-units.mjs', 'engine-unit-review.mjs', 'engine-accepted.mjs', 'publish-ops.mjs', 'merge-ops.mjs', 'host-admit.mjs'];
const TERMINAL_PATTERNS = [
  ['block', /\bJ\.block\(\s*[^,]+,\s*(?:[^,]*\?\?\s*)?'([a-z_]+)'/g],
  ['block', /\bblockIn\(\s*J,\s*[^,]+,\s*(?:[^,]*\?\?\s*)?'([a-z_]+)'/g],
  ['block', /\bbounded\(\s*'([a-z_]+)'/g],
  ['judgment', /\bpushJudgment\(\s*[^,]+,\s*'([a-z_]+)'/g],
  ['judgment', /\bjudgment\(\s*'([a-z_]+)'/g],
  ['park', /\bparked:\s*'([a-z_]+)'/g],
  ['failed', /\.state = 'failed'; (?:item\.)?reason = '([^':]+)/g],
  ['max', /\b(MAX_[A-Z_]+)\b/g],
  // PR-6b merge-ops (#166 included): a pending failure HOLDS the merge (a wait), a hard one PREVENTS it, an authority one parks
  ['merge-held', /\bpending\(\s*(?:[^,'()]*\?\?\s*)?'([a-z_]+)'/g],
  ['merge-prevented', /\bhard\('([a-z_]+)'/g],
  ['merge-authority', /\bauthority\('([a-z_]+)'/g],
  ['merge-claim', /code: '(claim_publish_unsupported)'/g],
  // RCA-D11-ROUND5 (R5-MAJOR-2 d): expression-built judgments, the generic park, engine-accepted's stops, transient judgments
  ['judgment-expr', /\b(?:pushJudgment\(\s*[^,]+,|judgment\()\s*([a-zA-Z_][\w.]*)\s*,/g],
  ['park-expr', /\bparked:\s*([a-zA-Z_][\w.]*)\s*(?:\?\?|,|\})/g],
  ['accepted', /\bblock\(\s*'([a-z_]+)'/g],
  ['transient', /\btransientOnce\([^,]+,\s*'([a-z_]+)'/g],
];
/** PR-6b merge waits are re-evaluated every tick with no count (D11 B2); their cell is the merge-ops source contract, not the table. */
const MERGE_WAIT = 'merge-ops: held, re-evaluated every tick, no pending-attempt limit';
const MERGE_HELD = ['base_tip_unreadable', 'candidate_unreadable', 'ci_billing_blocked', 'ci_not_green', 'ci_runs_in_progress', 'ci_status_pending', 'ci_status_unreadable',
  'ci_unreadable', 'deploy_coupling_unreadable', 'engine_state_moved', 'engine_state_unreadable', 'merge_base_unreadable', 'merge_child_error', 'merge_input_invalid',
  'mergeability_unknown', 'migration_order_pending', 'pr_unreadable', 'range_unbound', 'repo_settings_unreadable', 'required_check_missing', 'rules_unreadable',
  'worktree_unreadable', 'sibling_merge_unsettled', 'unknown' /* `mergeable_state:<state ?? 'unknown'>`: GitHub still computing mergeability */];
const MERGE_PREVENTED = ['base_moved', 'base_ref_mismatch', 'candidate_not_head', 'candidate_unknown', 'ci_failed', 'current_stage_obligation_open', 'head_moved',
  'local_gates_not_green', 'local_gates_not_on_final_head', 'merge_method_unavailable', 'merge_queue_unsupported', 'pr_already_merged', 'pr_draft', 'pr_identity_mismatch',
  'pr_merged_other_base', 'pr_merged_other_head', 'pr_not_mergeable', 'pr_not_open', 'range_moved', 'range_unbound', 'review_not_exact_head', 'review_not_passed',
  'second_opinion_pass_unproven', 'ship_ready_not_on_final_head', 'stage_record_unreadable', 'worktree_head_mismatch', 'worktree_not_clean'];
const REGISTRY = {
  'block:ambiguous_unresolved': ['coded', 'only with concrete evidence the owner is needed: an interrupted succession call has no direct probe; a merge op whose ticket left the wave (owner D11, Track A: never a probe count)'],
  'block:identity_unknown': ['protocol', 'now a PACED read-only probe note (never a Block): a live-but-unverified group is probed again, never replayed'],
  'block:group_not_quiescent': ['protocol', 'now a PACED read-only probe note (never a Block): an envelope beside a live group with no valid result'],
  'block:authority_required': ['protocol', 'RUN-STATE authority (RETRY, START) is the owner\'s; the supervisor never writes it'],
  'block:publish_preconditions_unmet': ['coded', 'PR-6a: the publication preconditions, with the reason'],
  'block:publish_target_unbound': ['coded', 'PR-6a: no bound publication target'],
  'block:publish_refused': ['coded', 'PR-6a: a publication child refused, with its code'],
  'block:publish_launch_refused': ['coded', 'publish/merge: the launch spec itself could not be built (a deterministic refusal, with its code); genuine launch failures are re-attempted, paced, never counted to a stop'],
  'block:rca_route_refused': ['coded', 'an RCA route refusal (authorization) carries its code'],
  'block:rca_unreadable': ['coded', 'an RCA that RAN and answered unparsably (a not-run RCA is re-launched)'],
  'block:recovery_no_different_path': ['coded', 'the RCA record (and the repeat failure) is the evidence'],
  'block:review_input_invalid': ['owner', 'the review-leg protocol (a reconciler answer the gate cannot take): IMPL-D11-REPORT owner item'],
  'block:review_leg_failed': ['coded', 'a REFUSED launch of the primary leg, with its code (a primary leg that did not run is re-launched, paced)'],
  'block:review_leg_unreadable': ['coded', 'a primary leg that RAN and answered with no JSON artifact (its verdict is unreadable)'],
  'block:reviewer_independence_unmapped_builder': ['coded', 'reviewer independence cannot be established (configuration)'],
  'block:second_opinion_not_distinct': ['coded', 'reviewer independence (configuration)'],
  'block:second_opinion_route_missing': ['coded', 'no approved second-opinion route (configuration)'],
  'block:second_opinion_unavailable': ['owner', 'every approved route tried once (PR-5b); a paced re-launch of the legs is an owner item'],
  'block:succession_failed': ['coded', 'the engine refused the succession, with its code and the failure'],
  'judgment:approval_mismatch': ['coded', 'the approved plan moved (owner)'], 'judgment:dag_mismatch': ['coded', 'the DAG moved (owner)'],
  'judgment:run_mismatch': ['coded', 'another run (owner)'], 'judgment:billing_unverified': ['coded', 'an unproven billing route'],
  'judgment:security_policy_required': ['coded', 'a security policy decision (owner)'], 'judgment:security_reapproval': ['coded', 'security re-approval (owner)'],
  'judgment:stage_policy_mismatch': ['coded', 'the bound stage policy moved'], 'judgment:post_freeze_drift': ['coded', 'drift after the freeze (owner)'],
  'judgment:candidate_unavailable': ['coded', 'the candidate cannot be computed (Factory fixes the tree)'],
  'judgment:crash_with_writes': ['protocol', 'a worker killed AFTER writing: its partial writes need a decision, never a blind retry'],
  'judgment:quiescence_unknown': ['protocol', 'a process group that cannot be proven gone keeps its locks'],
  'judgment:node_failed': ['wait', 'a provider/infra reason is marked by the supervisor, paced; a deterministic reason is the engine\'s stop'],
  'judgment:ownership_unavailable': ['wait', 'a transient snapshot failure is marked after the ownership re-check (mark clears the node\'s judgments)'],
  'judgment:repair_failed': ['wait', 'a final-review repair failed for a provider/infra reason is re-queued by mark within its round'],
  'judgment:unit_check_failed': ['coded', 'a unit check failed (deterministic evidence)'],
  'judgment:unit_review_terminal': ['protocol', 'the two-round rule at unit level (one repair per unit review execution)'],
  'park:commit_not_recorded': ['protocol', 'PR-6a: recomputed every tick until the record exists'], 'park:push_not_recorded': ['protocol', 'PR-6a, the same'],
  'park:pr_not_recorded': ['protocol', 'PR-6a, the same'], 'park:publication_not_recorded': ['protocol', 'PR-6b, the same'],
  'park:gate_refused': ['coded', 'a review gate refusal with its code'], 'park:init_not_supervised': ['protocol', 'init binds the owner START'],
  'park:no_progress': ['protocol', 'an engine command already recorded at this seq is never blindly re-run; recomputed every tick until the state moves'],
  'failed:ownership check unavailable': ['wait', 'TRANSIENT_REASON'],
  'failed:wrote outside its write set': ['coded', 'an ownership violation (owner)'],
  'failed:process-group quiescence not proven (unknowable, or alive after SIGKILL)': ['protocol', 'quiescence_unknown'],
  'failed:worker died without an envelope; ownership check unavailable': ['wait', 'TRANSIENT_REASON'],
  'failed:worker died without an envelope after writing': ['protocol', 'crash_with_writes'],
  'failed:worker died without an envelope; it wrote nothing': ['wait', 'TRANSIENT_REASON'],
  'failed:dispatch refused': ['coded', 'a refused dispatch (an engine finding: no_progress on an identical mark)'],
  'failed:launcher spawn failed': ['wait', 'TRANSIENT_REASON'],
  'failed:the host rebooted during the attempt (settled from another worktree; ownership not checked)': ['protocol', 'ownership not checked: its writes need a decision'],
  'max:MAX_FAILED_ROUNDS': ['protocol', 'the two-failed-review-rounds rule (mandatory RCA)'], 'max:MAX_REVIEW_REPAIRS': ['protocol', 'one repair per review execution'],
  'max:MAX_PROVE_BATCHES': ['protocol', 'dead path (inventory E2)'], 'max:MAX_LAST_BYTES': ['protocol', 'engine-accepted: the byte bound of a retained drive output it parses (input bound, class d)'], 
  'max:MAX_RETRIES': ['protocol', 'the one automatic infra retry inside a drive; what follows is a transient failed reason (each a wait entry with its own row)'],
  ...Object.fromEntries(MERGE_HELD.map((c) => [`merge-held:${c}`, ['held', 'a provider read, CI or sibling claim not settled yet: the merge is HELD (merge-ops decideOutcome)']])),
  ...Object.fromEntries(MERGE_PREVENTED.map((c) => [`merge-prevented:${c}`, ['coded', 'a real merge condition (failed CI, a moved head or base, a refusal): prevented with its failures as evidence']])),
  'merge-authority:deploy_coupling_not_covered': ['protocol', 'a deployment coupling the approved scope does not cover needs the owner\'s authority'],
  'merge-claim:claim_publish_unsupported': ['held', 'the merge claim cannot be published here (hard links, permissions): held, nothing sent'],
  // expression-built exits (RCA-D11-ROUND5: registered explicitly, with their reason)
  'judgment-expr:auth.code': ['protocol', 'engine-attempts authorize(): round_limit / repair_unauthorized (the two-round rule and repair authority), transient'],
  'judgment-expr:code': ['protocol', 'the pushJudgment / transientOnce helper definitions (their literal codes are registered at each call)'],
  'judgment-expr:e.code': ['coded', 'run-engine: a malformed RUN-STATE (run_state_malformed), with its message'],
  'park-expr:n.code': ['protocol', 'every other engine stop is PARKED, recomputed from the engine every tick (its codes are the engine\'s judgments, each registered)'],
  'accepted:attempts_live': ['protocol', 'nextStep: an attempt is live (recomputed every tick; the supervisor waits)'],
  'accepted:authority_untrusted': ['protocol', 'nextStep: an authority line seen while something could run (the owner re-appends it)'],
  'accepted:candidate_unavailable': ['coded', 'nextStep: the candidate cannot be computed'],
  'accepted:drive_judgment': ['protocol', 'nextStep: the last drive ended in judgments (each registered; transient ones are marked)'],
  'accepted:run_mismatch': ['coded', 'nextStep: another run'],
  'accepted:unit_review_owed': ['protocol', 'nextStep: a unit review is owed (the orchestrator relays it)'],
  'transient:post_freeze_drift': ['coded', 'drift after the freeze: the repair waits for the owner'],
  'transient:red_invalidated': ['protocol', 'RED evidence invalidated: gate red renews it'],
  'transient:red_required': ['protocol', 'a RED barrier: gate red first'],
};

test('D11 terminal-exit inventory (RCA-D11-ROUND4): every terminal exit in the code is registered; every wait cell is in the recovery table', () => {
  const found = new Set();
  for (const f of TERMINAL_SOURCES) { const src = readFileSync(join(HERE, f), 'utf8'); for (const [k, re] of TERMINAL_PATTERNS) for (const m of src.matchAll(re)) found.add(`${k}:${m[1].trim()}`); }
  assert.ok(found.size > 40, `the scan found ${found.size} exits`);
  const unregistered = [...found].filter((k) => !REGISTRY[k]);
  assert.deepEqual(unregistered, [], 'an unregistered terminal exit: classify it (coded / protocol / owner / wait with its table cell)');
  for (const [k, [cls, why]] of Object.entries(REGISTRY)) {
    assert.ok(['coded', 'protocol', 'owner', 'wait', 'held'].includes(cls) && why, k);
    // RCA-D11-ROUND5 (R5-MAJOR-2): a `wait` entry needs a recovery-table row that INJECTS its own code (the row's setup writes
    // that exact reason or judgment into the engine state) and asserts a non-terminal outcome; a label is not enough
    if (cls !== 'wait') continue;
    const rows = TABLE.filter((row) => (row[7] ?? []).includes(k));
    assert.ok(rows.length, `${k}: no recovery-table row injects it`);
    const literal = k.slice(k.indexOf(':') + 1);
    for (const row of rows) {
      assert.equal(row[3], 'progresses', `${k}: its row asserts progress`);
      const injected = [...(row[6]?.injected ?? []), String(row[6])].join('\n');
      assert.ok(injected.includes(literal), `${k}: the row "${row[0]} x ${row[1]}" injects a different failure`);
    }
  }
  // every injected key is classified `wait` (reclassifying it as coded/protocol fails here)
  for (const row of TABLE) for (const k of row[7] ?? []) assert.equal(REGISTRY[k]?.[0], 'wait', `${row[0]} x ${row[1]} injects ${k}, which must be classified wait`);
  // merge-ops: every held code really holds (the decision function, not a label)
  for (const c of [...MERGE_HELD, 'claim_publish_unsupported']) assert.equal(decideOutcome([{ code: c, kind: 'pending' }]), 'held', c);
  for (const c of MERGE_PREVENTED) assert.equal(decideOutcome([{ code: c, kind: 'hard' }]), 'prevented', c);
  assert.deepEqual(Object.keys(REGISTRY).filter((k) => !found.has(k)), [], 'a registry entry the code no longer has: remove it');
  // the merge waits' contract: a held merge has no pending-attempt limit (D11 B2) and is decided again every tick
  const mo = readFileSync(join(HERE, 'merge-ops.mjs'), 'utf8');
  // RCA-D11-ROUND5: ONE owner of "did a probe run" (supervisor-journal probeRan); no file counts raw probe records
  const po = readFileSync(join(HERE, 'publish-ops.mjs'), 'utf8');
  for (const [name, src] of [['merge-ops', mo], ['publish-ops', po]]) assert.match(src, /import \{[^}]*\bprobeRan\b[^}]*\} from '\.\/supervisor-journal\.mjs'/, name);
  assert.doesNotMatch(mo, /probes\.length >= MAX_PROBES/, 'merge-ops counts only probes that ran');
  assert.match(mo, /const ran = probes\.filter\(probeRan\)/);
  // RCA-D11-ROUND6: a caught exception never Blocks (both boundaries), and every mark retry passes the ONE ownership gate
  const sup = readFileSync(join(HERE, 'supervisor.mjs'), 'utf8'), re = readFileSync(join(HERE, 'run-engine.mjs'), 'utf8');
  assert.doesNotMatch(sup, /catch \(e\) \{[^\n]*J\.block\(/, 'no one-line catch produces a journal Block');
  assert.match(sup, /catch \(e\) \{ out\.settled\.push\(\{ op_id: o\.op_id, state: o\.state, \.\.\.\(await boundaryFailure\(J, o\.ticket, e/, 'the settle boundary classifies by cause');
  assert.match(sup, /catch \(e\) \{ out\.tickets\[key\] = await boundaryFailure\(J, key, e\); \}/, 'the tick boundary classifies by cause');
  assert.match(sup, /if \(errnoOf\(e\) && !deterministicErrno\(e\)\) return \{ transient:/, 'a route error is transient only for a transient errno');
  assert.equal((re.match(/ownershipRetryGate\(E, ctx\.node, (?:rep|n)\.reason\)/g) ?? []).length, 2, 'the node and the repair retry both pass the one ownership gate');
  assert.match(po, /!probeRan\(p\)/);
  assert.doesNotMatch(mo, /\bPENDING_LIMIT\b/);
  assert.match(mo, /failures\.length \? 'held' : null/);
});

test('D11 mutant pins (Fable round-2 MINOR-1): two DIFFERENT coded refusals are no identical repeat; the same code at a MOVED seq is none either (collect); a launch error twice is a wait', { skip: SKIP, timeout: 300000 }, async (t) => {
  await t.test('stuck needs the SAME cause', async (st) => {
    const dir = world(st, [{ key: 'T1', behaviour: { drive: 'two_codes' } }]);
    const J = await settleAll(dir);
    assert.deepEqual(opsOfT(J, 'T1', 'drive').slice(0, 2).map((o) => o.result?.cause), ['bad_input', 'stale_input']);
    assert.equal(count(dir, (e) => e.ticket === 'T1' && e.leg === 'rca'), 0);
    assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  });
  await t.test('a collect repeat counts only at the CURRENT seq (rx is constant)', async (st) => {
    const dir = world(st, [{ key: 'T1', phase: 'review_owed', behaviour: { 'gate review': 'coded_moving_twice' } }]);
    const J = await settleAll(dir);
    assert.deepEqual(opsOfT(J, 'T1', 'review').slice(0, 2).map((o) => o.result?.cause), ['bad_input', 'bad_input']);
    assert.equal(count(dir, (e) => e.ticket === 'T1' && e.leg === 'rca'), 0, 'each refusal moved the engine state: not an identical repeat');
    assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  });
  await t.test('a launch (fork) error twice is uncoded: a wait, never diagnosed', async (st) => {
    const dir = world(st, [{ key: 'T1' }]);
    let forks = 0;
    const over = { startLauncher: (o) => (o.files.outFile.includes('T1__drive') && forks++ < 2 ? { pid: undefined, on() {}, stdin: null } : realStartLauncher(o)) };
    const { J } = await clockTicks(dir, 16, { over, stop: (j) => Boolean(j?.ship_ready?.T1 || j?.blocked?.T1) });
    assert.deepEqual(opsOfT(J, 'T1', 'drive').slice(0, 2).map((o) => [o.result?.cause, o.result?.coded ?? false]), [['spawn_failed', false], ['spawn_failed', false]]);
    assert.equal(count(dir, (e) => e.ticket === 'T1' && e.leg === 'rca'), 0);
    assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  });
});

test('D11 (Fable round-2 MINOR-2): an RCA that exits 0 with a provider error (a usage-limit reply, no final message) is NOT run: re-launched, never rca_unreadable', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'bad_input', usage_limit_once_rca: true } }]);
  const J = await settleAll(dir);
  const rcas = opsOfT(J, 'T1', 'rca');
  assert.ok(rcas.length >= 2, JSON.stringify(rcas.map((o) => o.result)));
  assert.equal(J.blocked.T1?.code, 'recovery_no_different_path', JSON.stringify(J.blocked));
});

test('RCA-D11-ROUND6: a TRANSIENT failure of the read-only `succeed --plan` (EAGAIN: nothing started) is a wait, never succession_failed; a coded engine refusal Blocks with evidence', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'bad_input', rca: DIFFERENT } }]);
  let calls = 0;
  const run = (exe, args) => { calls += 1;
    if (calls === 1) return { pid: 0, status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }) };
    return args.includes('--plan') ? { pid: 7, status: 0, stdout: JSON.stringify({ ok: true, transition: { kind: 'base' } }) } : { pid: 8, status: 0, stdout: JSON.stringify({ ok: true, generation: { g: 1, kind: 'base' } }) }; };
  const J = await settleAll(dir, { succeed: (tk, rca) => SUP.succeedViaEngine(tk, rca, { run }) });
  const succeeds = opsOfT(J, 'T1', 'succeed');
  assert.deepEqual(succeeds.map((o) => o.result?.outcome), ['nothing_ran', 'succeeded'], JSON.stringify(succeeds.map((o) => o.result)));
  // the read-only --plan killed (SIGTERM) or exiting uncoded is transient too, and it carries no elapsed-time kill
  let seen = null;
  const killed = (exe, args, o) => { seen = o; return { pid: 7, status: null, signal: 'SIGTERM', stdout: '' }; };
  await assert.rejects(SUP.succeedViaEngine({ worktree: '/w', key: 'T1', run_id: 'r' }, DIFFERENT, { run: killed }), (e) => e.transient === true && !e.refusal && !e.ambiguous);
  assert.equal(seen.timeout, undefined, 'no elapsed-time kill on the read-only --plan call');
  assert.equal(J.blocked.T1, undefined, 'a spawn failure of a read-only call is never a Block');
  const dir2 = world(t, [{ key: 'T1', behaviour: { drive: 'bad_input', rca: DIFFERENT } }]);
  const refuse = () => ({ pid: 9, status: 2, stdout: JSON.stringify({ ok: false, code: 'succession_pre_review', reasons: ['no review yet'] }) });
  const J2 = await settleAll(dir2, { succeed: (tk, rca) => SUP.succeedViaEngine(tk, rca, { run: refuse }) });
  assert.equal(J2.blocked.T1?.code, 'succession_pre_review', 'the engine\'s coded refusal is the evidence');
});

test('RCA-D11-ROUND6: an exception at the tick boundary (a state read EIO) is TRANSIENT: no Block, the next tick re-reads and the ticket progresses; a Blocked ticket launches nothing (its unreleased intent stays)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  let failed = 0;
  const base = worldDeps(dir);
  const over = { next: async (tk, last) => { if (failed++ === 0) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }); return base.next(tk, last); } };
  const r1 = await tick(opts(dir), worldDeps(dir, over));
  assert.equal(r1.out.tickets.T1?.transient, 'EIO', JSON.stringify(r1.out.tickets.T1));
  assert.deepEqual(journal(dir).blocked, {}, 'a caught exception never Blocks');
  const J = await settleAll(dir, over);
  assert.ok(J.ship_ready.T1, 'the next healthy tick re-read the ticket and it progressed');
  // the dispatch choke point: an unreleased intent of a journal-Blocked ticket is never launched
  const dir2 = world(t, [{ key: 'T1' }]);
  await tick(opts(dir2), worldDeps(dir2, { startLauncher: () => ({ pid: undefined, on() {}, stdin: null }) })); // the drive intent is recorded, its launch fails
  const P = journalPaths(join(dir2, 'journal'), WAVE_ID);
  await withJournal(P, WAVE_ID, async (Jw) => {
    const d = Object.values(Jw.doc.ops).find((o) => o.op === 'drive');
    Object.assign(d, { state: 'intent', pid: undefined, result: undefined }); // an unreleased intent
    await Jw.block('T1', 'recovery_no_different_path', 'blocked with evidence', { evidence: 'test' });
  });
  const before = effects(dir2).filter((e) => e.kind === 'drive').length;
  await tick(opts(dir2), worldDeps(dir2));
  await waitLive(dir2);
  assert.equal(effects(dir2).filter((e) => e.kind === 'drive').length, before, 'nothing launched for the Blocked ticket');
});

test('D11: the two-failed-REVIEW-rounds rule is unchanged: two FAILs -> the review RCA (keyed by the review execution), never a third review', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { outcomes: { original: 'FAIL', confirmation: 'FAIL' } } }]);
  const J = await settleAll(dir);
  assert.equal(failedRounds(readState(dir, 'T1')), 2);
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.leg === 'primary'), 2, 'no third review');
  assert.ok(J.ops['rtest:T1:rca:rx-1'], 'the review RCA op is the review-keyed one');
  assert.equal(J.blocked.T1?.code, 'recovery_no_different_path');
  assert.equal(J.blocked.T1.failure, undefined, 'a review-round RCA carries the review findings, not a repeat');
});

test('admission held (D11): more holds than the former limit of 30 never Block the ticket', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'held' } }]);
  let now = 1e12;
  const over = { now: () => now }; // each tick 31 minutes later, above the longest PR-5b pacing wait: one attempt per tick
  for (let i = 0; i < 64; i++) { await waitLive(dir); await tick(opts(dir), worldDeps(dir, over)); await waitLive(dir); now += 31 * 60 * 1000; } // a hold settles on one tick, re-attempts on the next
  const J = journal(dir);
  const held = Object.values(J.ops).filter((o) => o.op === 'drive' && o.result?.outcome === 'held');
  assert.ok(held.length > 30, `${held.length} holds recorded`);
  assert.equal(J.blocked.T1, undefined, 'host pressure is a wait, never a Block');
});

test('the reconciled input is restricted to the review gate fields; an actionable FAIL carries the supervisor-owned repair brief', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { extra_key: true, outcomes: { original: 'FAIL' } } }]);
  const J = await settleAll(dir);
  const S = readState(dir, 'T1');
  assert.deepEqual(S.review_chain.map((r) => [r.kind, r.outcome]).slice(0, 1), [['original', 'FAIL']], 'no bad_input, no repair_prompt_missing');
  const input = JSON.parse(readFileSync(J.ops['rtest:T1:review:rx-1'].files.input, 'utf8'));
  assert.equal(input.notes, undefined, 'an unknown key never reaches the gate');
  assert.match(readFileSync(input.repair_prompt_file, 'utf8'), /^NODE=repair-rx-1\n[\s\S]*primary f1/);
});

test('a ticket whose plan binding fails later is parked alone; a wave never STARTS partially bound', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }, { key: 'T2' }]);
  const base = worldDeps(dir);
  const partial = { verifyWave: () => ({ ok: false, code: 'wave_unapproved', digest: base.verifyWave().digest, unlisted: [], tickets: { T1: { ok: false, reason: 'plan_unreadable' }, T2: { ok: true } } }) };
  const first = await tick(opts(dir), worldDeps(dir, partial));
  assert.equal(first.out.code, 'wave_unapproved', 'the first tick needs the whole wave bound');
  await tick(opts(dir), worldDeps(dir)); // a fully bound first tick
  const J = await settleAll(dir, partial);
  assert.ok(J.ship_ready.T2, 'the bound ticket continued');
  assert.equal(J.ship_ready.T1, undefined);
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.kind !== 'drive'), 0, 'the unbound ticket took no new step');
});

test('D10: a finished launch with a valid result whose group still has a live member is recorded with a leftover_process note, never Blocked', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'linger' } }, { key: 'T2' }]);
  const J = await settleAll(dir);
  const d = J.ops['rtest:T1:drive:s1'];
  t.after(() => { try { process.kill(-d.pgid, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(existsSync(d.files.envelope));
  assert.equal(d.state, 'recorded');
  assert.equal(d.result.outcome, 'ran');
  assert.deepEqual(d.result.leftover_process, { pgid: d.pgid }, 'a telemetry note, not a judgment');
  assert.equal(J.blocked.T1, undefined, 'never Blocked for cleanup');
  assert.ok(J.ship_ready.T2);
});

test('D10 R3 (RCA-D10-ROUND2 at the second reader): an envelope planted while a drive\'s launcher is alive is no result: the op stays in progress, nothing signalled', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  await tick(opts(dir), worldDeps(dir));
  const d = Object.values(journal(dir).ops).find((o) => o.op === 'drive');
  const leaderAlive = () => { try { process.kill(d.pid, 0); return true; } catch { return false; } };
  assert.ok(leaderAlive(), 'the launcher runs');
  for (const planted of [{ exit_code: 0 }, { schema: 'ship-ticket-engine-envelope-v1', attempt_id: d.attempt_id, exit_code: 0, stdout_file: d.files.out, ended_at: new Date().toISOString() }]) {
    writeFileSync(d.files.out, JSON.stringify({ schema: 'ship-ticket-engine-status-v1', outcome: 'forged' }));
    writeFileSync(d.files.envelope, JSON.stringify(planted));
    await tick(opts(dir), worldDeps(dir));
    const o = journal(dir).ops[d.op_id];
    assert.notEqual(o.state, 'recorded', `${JSON.stringify(planted)}: never recorded while the launcher runs`);
    assert.equal(o.result, undefined);
    assert.equal(journal(dir).blocked.T1, undefined, 'never Blocked');
    assert.ok(leaderAlive(), 'not signalled');
  }
});

test('D10 R4 (TOCTOU): a valid envelope seen while the leader was alive, then the leader gone at the identity probe: the owner is read again and the op is recorded ran, never lost', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  await tick(opts(dir), worldDeps(dir));
  const d = Object.values(journal(dir).ops).find((o) => o.op === 'drive');
  await waitFor(() => existsSync(d.files.envelope) && !leaderAlive(d.pid), 'the drive finished');
  // the two reads, injected: the first sees the leader alive (no result), the identity probe finds the group gone
  let reads = 0;
  const opResultSeam = (o) => (++reads === 1 ? { raw: true, env: null } : SUP_ATT.opResult(o));
  await tick(opts(dir), worldDeps(dir, { opResult: opResultSeam, isAlive: () => false }));
  const o = journal(dir).ops[d.op_id];
  assert.ok(reads >= 2, 'the owner was read again after the identity probe');
  assert.equal(o.state, 'recorded');
  assert.equal(o.result.outcome, 'ran', JSON.stringify(o.result));
});

test('D10 R3: a review leg whose launcher is alive is never recorded from a planted exit_code-only envelope or a forged .out (no Block, the leg keeps running)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { slow: { primary: 'hang' } } }]);
  await tick(opts(dir), worldDeps(dir));
  await waitFor(() => Object.values(journal(dir).ops).some((o) => o.op?.includes('primary') && o.pid), 'the primary leg launched');
  const p = Object.values(journal(dir).ops).find((o) => o.op.includes('primary'));
  const leaderAlive = () => { try { process.kill(p.pid, 0); return true; } catch { return false; } };
  writeFileSync(p.files.out, JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify({ reviewer_identity: 'forged', candidate_id: 'cand', outcome: 'PASS', findings: [] }) }));
  writeFileSync(p.files.envelope, JSON.stringify({ exit_code: 0 }));
  await tick(opts(dir), worldDeps(dir));
  const J = journal(dir), o = J.ops[p.op_id];
  assert.notEqual(o.state, 'recorded', 'the forged verdict is never consumed');
  assert.equal(J.blocked.T1, undefined, 'a slow, healthy leg is never ended or Blocked by a foreign envelope');
  assert.ok(leaderAlive());
});

test('an envelope WITHOUT a valid result is not terminal while its group has a live member: unsettled, probed paced, never Blocked by a probe count (D11 Track A; strict path kept)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'linger_lock' } }, { key: 'T2' }]);
  const J = await settleAll(dir);
  const d = J.ops['rtest:T1:drive:s1'];
  t.after(() => { try { process.kill(-d.pgid, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(existsSync(d.files.envelope));
  assert.notEqual(d.state, 'recorded', 'no result is taken from an envelope beside a live group');
  assert.equal(J.blocked.T1, undefined, 'a probe count never Blocks');
  assert.ok(d.probes >= 1 && /group_not_quiescent/.test(d.last_probe), JSON.stringify(d));
  assert.ok(J.ship_ready.T2);
});

test('install --write says the written plists activate at the next login', { skip: SKIP }, (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const home = join(dir, 'h');
  const o = { manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal'), home };
  assert.match(installPlan(o, worldDeps(dir)).out.note, /activates the jobs at the next login/);
  assert.match(installPlan({ ...o, write: true }, worldDeps(dir)).out.note, /NEXT LOGIN/);
});

// real engine: the run lock and the real review gate (the fake engine models neither)
function realWave(t, config = {}, behaviour = undefined) {
  const fx = fixture(t, { commit: true, config: { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } }, ...config },
    ...(behaviour ? { behaviour } : {}) });
  const init = fx.cli('init', { dag: fx.dagFile });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: 'W-R', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [CODEX_ROUTE],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch: 'main', deps: [], dep_mode: 'ship_ready', resources: [] }] };
  const D = 'sha256:' + '1'.repeat(64);
  const arts = join(fx.root, 'arts');
  spawnSync('mkdir', ['-p', arts]);
  const agent = join(fx.root, 'agent.cjs');
  writeFileSync(agent, `const fs = require('node:fs'); let p = ''; process.stdin.on('data', (c) => { p += c; }); process.stdin.on('end', () => {
    const leg = /leg (\\w+)/.exec(p)?.[1] || 'rca', kind = /# ship-ticket (\\w+) review/.exec(p)?.[1] || 'rca';
    const f = ${JSON.stringify(arts)} + '/' + leg + '-' + kind + '.json';
    const out = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : JSON.stringify({ hypothesis: 'h', evidence: [], differs: '', path: 'blocked' });
    // each provider's final-message shape (the second opinion runs on the manifest's codex route)
    process.stdout.write(process.argv[2] === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: out } }) + '\\n'
      : JSON.stringify({ type: 'result', is_error: false, result: out })); });`);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [agent, plan.provider], shell: false }) };
  const o = { manifestPath: join(fx.root, 'W-R.wave.json'), stateDir: join(fx.root, 'journal') };
  const J = () => JSON.parse(readFileSync(join(o.stateDir, 'W-R', 'journal.json'), 'utf8'));
  const S = () => JSON.parse(readFileSync(fx.stateFile(), 'utf8'));
  const art = (name, v) => writeFileSync(join(arts, `${name}.json`), JSON.stringify(v));
  /** Tick, then wait until no launched op is running; `until(J)` ends it. */
  const run = async (until, max = 30) => {
    let lastOut = null;
    for (let i = 0; i < max; i++) {
      const r = await tick(o, deps);
      lastOut = r.out.tickets;
      for (const x of Object.values(J().ops)) if (x.kind === 'launch' && x.state !== 'recorded' && x.pgid) await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id); // the launcher exited (reaped): its envelope counts
      if (until(J(), r)) return r;
    }
    throw new Error(`not reached: ${JSON.stringify({ gates: S().events.filter((e) => e.type === 'GATE'), chain: S().review_chain, blocked: J().blocked, last: lastOut, ops: Object.values(J().ops).map((x) => [x.op_id, x.state, x.result, x.last_probe]) })}`);
  };
  return { fx, deps, o, J, S, art, run };
}
const lockOf = (fx) => acquireLock({ lockFile: fx.lockFile(), runId: 'run-1', repoRoot: fx.repo, ticket: 'T-1' });

test('real run lock held (as the sweep reconcile holds it): the drive records nothing_ran, is re-tried after release, and the loop reaches the review', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = realWave(t);
  const held = await lockOf(w.fx);
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive' && x.state === 'recorded'));
  const first = Object.values(w.J().ops).find((x) => x.op === 'drive');
  assert.equal(first.result.outcome, 'nothing_ran', JSON.stringify(first.result));
  await held.release();
  const r = await w.run((J) => Object.values(J.ops).some((x) => x.op === 'review.primary'));
  assert.ok(Object.values(w.J().ops).some((x) => x.op === 'drive' && x.result?.outcome === 'ran'), 'the retried drive ran');
  assert.equal(w.J().blocked['T-1'], undefined);
  void r;
});

test('real gate: FAIL -> supervisor repair brief -> repair_owed -> repair -> confirmation FAIL -> RCA; a collect under a held run lock is re-collected once', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = realWave(t, {}, { a: { write: { 'src/a.txt': 'a1' } }, 'repair-rx-1': { write: { 'src/a.txt': 'fixed' } } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive')); // returns once the drive has finished, before its settle
  const c1 = w.fx.candidate();
  const p1 = primaryReview(c1, { outcome: 'FAIL', findings: [{ id: 'F1', severity: 'major', path: 'src/a.txt' }], acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/a.txt' }] });
  const s1 = secondOpinion(c1);
  w.art('primary-original', p1);
  w.art('second-original', s1);
  // the supervisor stamps the second opinion's route and identity from what it launched: the reconciler echoes the stamped artifact
  const s1Stamped = { ...s1, route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' };
  w.art('reconcile-original', { kind: 'original', review_execution: 'rx-1', primary: p1, second_opinion: s1Stamped, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix' }] } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'review.reconcile'));
  const held = await lockOf(w.fx); // the collect launches while the run lock is held
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'review' && x.state === 'recorded'));
  const firstCollect = Object.values(w.J().ops).find((x) => x.op === 'review');
  assert.equal(firstCollect.result.outcome, 'nothing_ran', `a lock_held gate review is not a refusal: ${JSON.stringify(firstCollect.result)}`);
  assert.equal(w.S().review_chain.length, 0);
  await held.release();
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'review' && x.result?.outcome === 'collected'));
  assert.deepEqual(w.S().review_chain.filter((r) => r.kind === 'original').map((r) => [r.review_execution, r.outcome]), [['rx-1', 'FAIL']], 'collected exactly once, accepted by the REAL gate (repair brief present)');
  assert.equal(w.S().events.filter((e) => e.type === 'GATE' && e.gate === 'review' && e.ok === false).length, 0, 'never refused (no repair_prompt_missing)');
  // the collect run returned after the next tick's repair drive finished (each tick waits for what it launched)
  if (!w.S().review_chain.some((r) => r.kind === 'repair')) await w.run(() => w.S().review_chain.some((r) => r.kind === 'repair'));
  assert.ok(Object.values(w.J().ops).every((x) => !x.op.startsWith('confirmation')), 'no confirmation leg yet');
  assert.equal(readFileSync(join(w.fx.repo, 'src', 'a.txt'), 'utf8'), 'fixed', 'the repair writer ran from the supervisor brief');
  const c2 = w.fx.candidate();
  w.art('primary-confirmation', { reviewer_identity: 'opus:review', candidate_id: c2, checked_findings: ['F1'], outcome: 'FAIL', evidence: 'F1 still reproduces' });
  w.art('second-confirmation', { route: 'codex', reviewer_identity: 'codex:gpt', candidate_id: c2, checked_findings: ['F1'], outcome: 'FAIL', evidence: 'x' });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'rca'));
  assert.deepEqual(w.S().review_chain.map((r) => [r.kind, r.outcome ?? null]), [['original', 'FAIL'], ['repair', null], ['confirmation', 'FAIL']]);
  assert.equal(Object.values(w.J().ops).filter((x) => x.op === 'review.primary' || x.op === 'confirmation.primary').length, 2, 'no third review');
});

// ------------------------------------------------------------------------------------------------- PR-5b: second-opinion routes (S7 Option A)

const routesOf = (dir) => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).review_routes;
const secondLegs = (dir, key = 'T1') => effects(dir).filter((e) => e.kind === 'agent' && e.leg === 'second' && e.ticket === key);

test('second opinion: the first manifest route runs (Codex), stamped from the launch, recorded cross-provider; it has no time bound (D10)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed' }]);
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  const so = J.ops['rtest:T1:review.second:rx-1'];
  assert.equal(so.bound_ms, null, 'duration is passive telemetry: no kill bound');
  assert.equal(so.deadline, null);
  assert.deepEqual(so.requested, { provider: 'codex', model: 'codex-strong-5' });
  assert.deepEqual(so.launched, { provider: 'codex', model: 'codex-strong-5' }, 'what the carrier adapter actually built');
  const c = J.ops['rtest:T1:review:rx-1'];
  assert.equal(c.second_opinion, 'codex:codex-strong-5');
  assert.equal(c.same_provider, false);
  const input = JSON.parse(readFileSync(c.files.input, 'utf8'));
  assert.equal(input.second_opinion.reviewer_identity, 'codex:codex-strong-5', 'identity stamped from the launch, not self-reported');
  assert.equal(input.second_opinion.route, 'codex:codex-strong-5');
  assert.equal(secondLegs(dir).length, 1);
  // a budget_ms in the route is informational only: still no bound
  const dir2 = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes: [{ ...CODEX_ROUTE, budget_ms: 120000 }] });
  assert.equal((await settleAll(dir2)).ops['rtest:T1:review.second:rx-1'].bound_ms, null);
});

test('second opinion: Codex unavailable (nonexistent binary; a usage-limit reply) -> exactly ONE attempt on the next route (Fable), recorded same-provider', { skip: SKIP }, async (t) => {
  const routes = [CODEX_ROUTE, FABLE_ROUTE];
  const dir = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes });
  const base = worldDeps(dir);
  const noCodex = { agentSpec: (plan, env) => (plan.provider === 'codex' ? { file: join(dir, 'no-such-codex-binary'), args: plan.args, shell: false } : base.agentSpec(plan, env)) };
  const J = await settleAll(dir, noCodex);
  const codex = J.ops['rtest:T1:review.second:rx-1'];
  assert.equal(codex.result.outcome, 'failed');
  assert.match(String(codex.result.spawn_error), /ENOENT/, 'the launcher reports the missing provider binary (a spawn error, launcher exit 127)');
  const fable = J.ops['rtest:T1:review.second-2:rx-1'];
  assert.equal(fable.result.outcome, 'ran');
  assert.deepEqual(fable.launched, { provider: 'claude', model: 'claude-fable-5' });
  assert.deepEqual(secondLegs(dir).map((e) => [e.provider, e.args.slice(-2)]), [['claude', ['--model', 'claude-fable-5']]], 'one fallback attempt');
  const c = J.ops['rtest:T1:review:rx-1'];
  assert.equal(c.second_opinion, 'claude:claude-fable-5');
  assert.equal(c.same_provider, true, 'recorded as a same-provider independent review, never as cross-provider agreement');
  assert.ok(J.ship_ready.T1);
  // a usage-limit reply (no agent message) is unusable too: one fallback attempt
  const dir2 = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { second_provider: { codex: 'usage_limit' } } }], { routes });
  const J2 = await settleAll(dir2);
  assert.deepEqual(secondLegs(dir2).map((e) => e.provider), ['codex', 'claude']);
  assert.equal(J2.ops['rtest:T1:review:rx-1'].same_provider, true);
  assert.ok(J2.ship_ready.T1);
  // a provider whose subscription authentication is not verified (quota/auth) is refused before launch: one fallback attempt
  const dir4 = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes });
  const J4 = await settleAll(dir4, { verifySubscription: (p) => p !== 'codex' });
  assert.equal(J4.ops['rtest:T1:review.second:rx-1'].result.code, 'subscription_unverified');
  assert.deepEqual(secondLegs(dir4).map((e) => e.provider), ['claude']);
  assert.ok(J4.ship_ready.T1);
  // the confirmation round takes the same route order
  const dir3 = world(t, [{ key: 'T1', phase: 'confirmation_owed', behaviour: { second_provider: { codex: 'fail' } } }], { routes });
  const J3 = await settleAll(dir3);
  assert.deepEqual(secondLegs(dir3).map((e) => [e.review_kind, e.provider]), [['confirmation', 'codex'], ['confirmation', 'claude']]);
  assert.equal(J3.ops['rtest:T1:confirmation:rx-1'].same_provider, true);
});

test('second opinion: both routes unusable -> ONLY that ticket is Blocked second_opinion_unavailable (no gate call, no loop); independent tickets continue', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { second_provider: { codex: 'fail', claude: 'fail' } } }, { key: 'T2' }, { key: 'T3', deps: ['T1'] }], { routes: [CODEX_ROUTE, FABLE_ROUTE] });
  const J = await settleAll(dir);
  assert.equal(J.blocked.T1.code, 'second_opinion_unavailable');
  assert.deepEqual(J.blocked.T1.attempts.map((a) => [a.op_id, a.outcome]), [['rtest:T1:review.second:rx-1', 'failed'], ['rtest:T1:review.second-2:rx-1', 'failed']]);
  assert.equal(secondLegs(dir).length, 2, 'one attempt per route');
  assert.equal(count(dir, (e) => e.kind === 'gate review' && e.ticket === 'T1'), 0);
  assert.ok(J.ship_ready.T2, 'the independent ticket continued');
  assert.equal(count(dir, (e) => e.ticket === 'T3'), 0, 'only the dependent holds');
  const n = effects(dir).length;
  await ticks(dir, 3);
  assert.equal(effects(dir).length, n, 'no loop: nothing more is attempted');
});

test('second opinion provenance: a launched model that differs from the requested route is refused (never a pass, never a fallback)', { skip: SKIP }, async (t) => {
  // (a) the carrier adapter built another model than the approved route names
  const dir = world(t, [{ key: 'T1', phase: 'review_owed' }, { key: 'T2' }], { routes: [CODEX_ROUTE, FABLE_ROUTE] });
  const drift = { prepareAgent: (cfg) => { const p = prepareAgentTask(cfg); return cfg.provider === 'codex' && cfg.workdir.endsWith('/T1') ? { ...p, model: 'codex-other', args: [...p.args.slice(0, -2), 'codex-other', '-'] } : p; } };
  const J = await settleAll(dir, drift);
  assert.equal(J.blocked.T1.code, 'second_opinion_provenance_mismatch', JSON.stringify(J.blocked.T1));
  assert.equal(secondLegs(dir).length, 0, 'nothing was launched on the drifted route');
  assert.equal(J.ops['rtest:T1:review.second-2:rx-1'], undefined, 'a mismatch is a refusal, not a reason to try the next route');
  assert.equal(count(dir, (e) => e.kind === 'gate review' && e.ticket === 'T1'), 0);
  assert.ok(J.ship_ready.T2);
  // (b) the provider reports it served another model than the one requested
  const dir2 = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { report_model: { second: 'claude-other-model' } } }], { routes: [FABLE_ROUTE] });
  const J2 = await settleAll(dir2);
  assert.equal(J2.blocked.T1.code, 'second_opinion_provenance_mismatch', JSON.stringify(J2.blocked.T1));
  assert.match(J2.blocked.T1.reason, /claude-other-model/);
  assert.equal(count(dir2, (e) => e.kind === 'gate review'), 0);
  // the reported model matching the request passes
  const dir3 = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { report_model: { second: 'claude-fable-5' } } }], { routes: [FABLE_ROUTE] });
  assert.ok((await settleAll(dir3)).ship_ready.T1);
});

test('wave validation: an unknown provider or a missing second_opinion route is refused before any effect', { skip: SKIP }, async (t) => {
  const cases = [
    [[{ role: 'second_opinion', provider: 'nosuch', model: 'm-1' }], 'review_route_provider_unknown'],
    [[{ role: 'second_opinion', provider: 'gemini', model: 'm-1' }], 'review_route_provider_unknown'], // a carrier provider without a verified adapter
    [[{ role: 'primary', provider: 'claude', model: 'claude-primary-5' }], 'second_opinion_route_missing'],
    [null, 'second_opinion_route_missing'],
  ];
  for (const [routes, code] of cases) {
    const dir = world(t, [{ key: 'T1' }], { routes });
    const r = await tick(opts(dir), worldDeps(dir));
    assert.equal(r.code, 2, JSON.stringify(routes));
    assert.equal(r.out.code, code, JSON.stringify(r.out));
    assert.equal(effects(dir).length, 0);
    assert.equal((await sweep(opts(dir), worldDeps(dir))).code, 0, 'the sweep never stops enforcing on a route problem');
  }
  // other roles are optional and ignored (no effect on routing)
  const dir = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes: [{ role: 'primary', provider: 'codex', model: 'codex-primary-5' }, CODEX_ROUTE] });
  assert.ok((await settleAll(dir)).ship_ready.T1);
});

test('a changed route list after approval is a plan change (wave_plan_changed), by the digest and by the persisted binding', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }], { routes: [CODEX_ROUTE] });
  assert.equal((await tick(opts(dir), worldDeps(dir))).code, 0);
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...m, review_routes: [CODEX_ROUTE, FABLE_ROUTE] }));
  const r = await tick(opts(dir), worldDeps(dir));
  assert.equal(r.code, 2);
  assert.equal(r.out.code, 'wave_plan_changed');
  // the same digest with another route list (the binding is persisted with the wave): refused too
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
  const D = worldDeps(dir).verifyWave().digest;
  const r2 = await tick(opts(dir), worldDeps(dir, { readManifest: () => ({ ok: true, manifest: { ...m, review_routes: [FABLE_ROUTE] }, digest: D, problems: [] }) }));
  assert.equal(r2.out.code, 'wave_plan_changed');
  assert.deepEqual(routesOf(dir), [CODEX_ROUTE]);
});

test('the unreleased legacy same-provider route is gone: no reference to it anywhere in the skill', () => {
  const needles = ['review' + '_second', 'secondOpinion' + 'Route', 'second_opinion_route' + '_unresolved'];
  const root = join(HERE, '..');
  const hits = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) {
    const f = join(d, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(f); } else if (/\.(mjs|cjs|js|md|json)$/.test(e.name)) { const s = readFileSync(f, 'utf8'); for (const n of needles) if (s.includes(n)) hits.push(`${f}: ${n}`); }
  } };
  walk(root);
  assert.deepEqual(hits, []);
  assert.ok(readFileSync(join(HERE, 'supervisor.mjs'), 'utf8').includes('reviewRoutesOf'), 'the walk saw the supervisor source');
});

test('D10: a slow second-opinion leg is never killed for time and never triggers a fallback; its ticket alone waits', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { second_provider: { codex: 'hang' } } }], { routes: [CODEX_ROUTE, FABLE_ROUTE] });
  await tick(opts(dir), worldDeps(dir));
  const codex = journal(dir).ops['rtest:T1:review.second:rx-1'];
  await waitFor(() => secondLegs(dir).length === 1, 'codex leg started');
  setClock(dir, 1000000000 + 48 * 3600 * 1e9); // two days later on the test clock
  const s = await sweep(opts(dir), worldDeps(dir));
  assert.equal(s.out.ops[codex.op_id], undefined, 'no deadline: the sweep never measures or signals it');
  assert.ok(alive(codex.pgid), 'the slow leg is still running');
  for (let i = 0; i < 3; i++) await tick(opts(dir), worldDeps(dir));
  const J = journal(dir);
  assert.equal(J.ops['rtest:T1:review.second-2:rx-1'], undefined, 'no fallback because a leg is slow');
  assert.equal(J.blocked.T1, undefined);
  assert.equal(J.ship_ready.T1, undefined, 'never accepted while waiting');
  assert.equal(count(dir, (e) => e.kind === 'gate review'), 0);
});

test('a launch that never started (fork failure, throwing admission seam) is nothing_ran: retried, never a final no_progress', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }, { key: 'T2' }]);
  const base = worldDeps(dir);
  let forks = 0, seams = 0;
  const over = {
    startLauncher: (o) => (o.files.outFile.includes('T1__drive') && forks++ === 0 ? { pid: undefined, on() {}, stdin: null } : realStartLauncher(o)),
    admitted: (argv) => { if (argv.includes('T2') && argv.includes('drive') && seams++ === 0) throw Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' }); return base.admitted(argv); },
  };
  const J = await settleAll(dir, over);
  assert.equal(J.ops['rtest:T1:drive:s1'].result.outcome, 'nothing_ran');
  assert.equal(J.ops['rtest:T1:drive:s1'].result.cause, 'spawn_failed');
  assert.equal(J.ops['rtest:T2:drive:s1'].result.outcome, 'nothing_ran');
  assert.equal(J.ops['rtest:T2:drive:s1'].result.cause, 'EAGAIN');
  assert.ok(J.ship_ready.T1 && J.ship_ready.T2, JSON.stringify(J.blocked));
});

test('an engine gate refusal that writes no engine event (worktree_mismatch, no_state, binding drift) is a CODED nothing_ran: retried once, then the identical repeat is diagnosed (RCA) and, the real succession refusing, Blocked WITH the refusal as evidence: never a park, never a count Block', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'ship_owed', behaviour: { 'gate ship-ready': 'refuse_noevent', rca: DIFFERENT } }, { key: 'T2' }]);
  const J = await settleAll(dir, succeedRefusing('succession_pre_review'));
  const gates = opsOfT(J, 'T1', 'gate.ship-ready');
  assert.deepEqual(gates.map((o) => [o.gen, o.result.outcome, o.result.cause, o.result.coded]), [['s1', 'nothing_ran', 'worktree_mismatch', true], ['s1.r1', 'nothing_ran', 'worktree_mismatch', true]]);
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.leg === 'rca'), 1, 'the repeat was diagnosed');
  assert.equal(J.blocked.T1?.code, 'succession_pre_review');
  assert.equal(J.blocked.T1.failure.cause, 'worktree_mismatch', 'the engine refusal is recorded as the evidence');
  assert.ok(J.ship_ready.T2, 'independent work continued');
});

test('tick and sweep start at decorrelated offsets (jitter), so their lock collisions do not repeat in lockstep', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'owner_stop' }]);
  const waits = { tick: [], sweep: [] };
  for (const job of ['tick', 'sweep']) for (const rnd of [0, 0.999]) {
    const r = await SUP.main([job, '--wave', join(dir, 'manifest.json'), '--state-dir', join(dir, 'journal')], { ...worldDeps(dir), random: () => rnd, sleep: async (ms) => { waits[job].push(ms); } });
    assert.equal(r.code, 0);
  }
  const { tick: T, sweep: W } = SUP.START_JITTER_MS;
  assert.deepEqual(waits.tick.map((x) => x >= T.base && x < T.base + T.spread), [true, true]);
  assert.deepEqual(waits.sweep.map((x) => x >= W.base && x < W.base + W.spread), [true, true]);
  assert.notEqual(waits.tick[0], waits.tick[1], 'the offset is random, not fixed');
  assert.ok(T.base + T.spread <= W.base && W.base + W.spread <= SUP.INTERVALS.sweep * 1000, 'the sweep starts between ticks, never at a tick start');
});

test('D10: the sweep never kills an admitted engine command past its estimate; an owner stop of its launcher group still reaches it THROUGH the real host-admit (signals forwarded)', { skip: SKIP, timeout: 200000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  const store = join(dir, 'host-store');
  const viaHostAdmit = { admitted: (argv) => ({ file: process.execPath, args: [SUP.HOST_ADMIT, 'run', '--class', 'light', '--', process.execPath, join(dir, 'fake-engine.cjs'), ...argv.slice(1)], shell: false }),
    env: { ...worldDeps(dir).env, AI_SKILLS_HOST_RESOURCES_DIR: store } };
  await tick(opts(dir), worldDeps(dir, viaHostAdmit));
  await waitFor(() => count(dir, (e) => e.kind === 'drive') === 1, 'the engine command started under host-admit');
  const enginePid = effects(dir).find((e) => e.kind === 'drive').pid;
  const op = Object.values(journal(dir).ops).find((o) => o.op === 'drive');
  assert.notEqual(enginePid, op.pid, 'the engine command is not the launcher the journal knows');
  setClock(dir, 1000000000 + (SUP.DRIVE_BOUND_MS + 1) * 1e6);
  const s = await sweep(opts(dir), worldDeps(dir, viaHostAdmit));
  assert.deepEqual(s.out.ops[op.op_id], { charged_ms: SUP.DRIVE_BOUND_MS + 1, estimate_ms: SUP.DRIVE_BOUND_MS }, 'telemetry only');
  const gone = (pid) => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };
  assert.equal(gone(enginePid), false, 'past its estimate the engine command keeps running');
  process.kill(-op.pgid, 'SIGTERM'); // the owner ends it (the accepted slow-vs-hung limitation)
  await waitFor(() => gone(enginePid), 'the engine command host-admit started is gone', { ms: 15000 });
});

// ------------------------------------------------------------------------------------------------- PR-5b review round 1 repairs

test('provenance is explicit equality: a dated variant or any other reported model is refused; only the exact id passes', { skip: SKIP }, async (t) => {
  for (const served of ['claude-fable-5-20261101', 'claude-fable-5-other', ['claude-sonnet-4-6', 'claude-fable-5'], ['claude-fable-5', 'claude-opus-4-6']]) {
    const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { report_model: { second: served } } }], { routes: [FABLE_ROUTE, CODEX_ROUTE] });
    const J = await settleAll(dir);
    assert.equal(J.blocked.T1?.code, 'second_opinion_provenance_mismatch', JSON.stringify(served));
    assert.equal(J.ops['rtest:T1:review.second-2:rx-1'], undefined, 'never a fallback');
    assert.equal(count(dir, (e) => e.kind === 'gate review'), 0);
  }
  const ok = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { report_model: { second: ['claude-fable-5'] } } }], { routes: [FABLE_ROUTE] });
  assert.ok((await settleAll(ok)).ship_ready.T1, 'the exact requested id passes');
  const codex = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes: [CODEX_ROUTE] }); // codex reports no model: adapter-level only
  assert.ok((await settleAll(codex)).ship_ready.T1);
});

test('route model ids: real provider ids are accepted at validation (no shape guess); an alias is caught at run time by served-model equality', { skip: SKIP }, async (t) => {
  for (const model of ['o3', 'codex-mini-latest', 'gpt-5']) {
    const dir = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes: [{ role: 'second_opinion', provider: 'codex', model }] });
    assert.ok((await settleAll(dir)).ship_ready.T1, model);
  }
  // an alias that is a syntactically valid id passes validation; the provider reports the full id it resolved to -> mismatch
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { report_model: { second: 'claude-fable-5' } } }], { routes: [{ role: 'second_opinion', provider: 'claude', model: 'fable' }] });
  const J = await settleAll(dir);
  assert.equal(J.blocked.T1?.code, 'second_opinion_provenance_mismatch');
  assert.equal(count(dir, (e) => e.kind === 'gate review'), 0);
});

test('provenance: a reported model name the telemetry sanitizer would drop is a mismatch, not silently ignored', { skip: SKIP }, async (t) => {
  for (const served of [['claude-fable-5', ''], ['claude-fable-5', 'bad name'], ['claude-fable-5', 'x'.repeat(200)]]) {
    const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { report_model: { second: served } } }], { routes: [FABLE_ROUTE] });
    assert.equal((await settleAll(dir)).blocked.T1?.code, 'second_opinion_provenance_mismatch', JSON.stringify(served));
  }
});

test('an unmapped builder tier (provider-default) of a reviewer provider Blocks the ticket before any review leg, naming the fix', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed' }, { key: 'T2', phase: 'review_owed' }, { key: 'T3' }], { routes: [CODEX_ROUTE, FABLE_ROUTE] });
  for (const [k, b] of [['T1', 'claude:provider-default'], ['T2', 'codex:provider-default']]) { const S = readState(dir, k); S.builders = [b]; writeState(dir, k, S); }
  const J = await settleAll(dir);
  for (const k of ['T1', 'T2']) {
    assert.equal(J.blocked[k]?.code, 'reviewer_independence_unmapped_builder', k);
    assert.match(J.blocked[k].reason, /modelMap/);
    assert.equal(count(dir, (e) => e.ticket === k && e.kind === 'agent'), 0, `${k}: no review leg ran`);
  }
  assert.ok(J.ship_ready.T3);
  // only the reviewers ACTUALLY launched count: an unused Codex fallback never Blocks a ticket whose reviewers are independent
  const dir2 = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes: [FABLE_ROUTE, CODEX_ROUTE] });
  const S2 = readState(dir2, 'T1'); S2.builders = ['codex:provider-default']; writeState(dir2, 'T1', S2);
  assert.ok((await settleAll(dir2)).ship_ready.T1, 'review proceeds');
  assert.equal(count(dir2, (e) => e.kind === 'agent' && e.provider === 'codex'), 0);
  // the same roster when the Codex fallback is about to launch: the routes are spent -> second_opinion_unavailable naming it
  const dir3 = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { second_provider: { claude: 'fail' } } }], { routes: [FABLE_ROUTE, CODEX_ROUTE] });
  const S3 = readState(dir3, 'T1'); S3.builders = ['codex:provider-default']; writeState(dir3, 'T1', S3);
  const J3 = await settleAll(dir3);
  assert.equal(J3.blocked.T1?.code, 'second_opinion_unavailable');
  assert.match(J3.blocked.T1.reason, /reviewer_independence_unmapped_builder/);
  assert.equal(count(dir3, (e) => e.kind === 'agent' && e.provider === 'codex'), 0, 'the ineligible fallback never launched');
});

test('a fallback second opinion the gate refuses Blocks the ticket second_opinion_unavailable (never a permanent gate_refused park)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { second_provider: { codex: 'fail' }, 'gate review': 'refuse_claude_second' } }, { key: 'T2' }], { routes: [CODEX_ROUTE, FABLE_ROUTE] });
  const J = await settleAll(dir);
  assert.equal(J.blocked.T1?.code, 'second_opinion_unavailable', JSON.stringify(J.blocked.T1));
  assert.match(J.blocked.T1.reason, /reviewer_is_builder/);
  assert.ok(J.ship_ready.T2);
});

test('uninstall works for a manifest with no or invalid routes', { skip: SKIP }, (t) => {
  const dir = world(t, [{ key: 'T1' }], { routes: null });
  const o = { manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal'), home: join(dir, 'h') };
  assert.equal(installPlan(o, worldDeps(dir)).code, 2, 'install still refuses');
  const r = installPlan({ ...o, remove: true, write: true }, worldDeps(dir));
  assert.equal(r.code, 0);
  assert.equal(r.out.outcome, 'removed');
});
