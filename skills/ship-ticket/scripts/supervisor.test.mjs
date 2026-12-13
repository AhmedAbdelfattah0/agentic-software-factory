/**
 * PR-5 / S7a acceptance (CONSOLIDATED §8 P3; §14.4 #4, #8, #9, #10, #13). Fake providers only (supervisor.test-helper.mjs):
 * the engine commands and agent CLIs are fake, but they run as real processes under the real durable launcher, the journal
 * is the real one on lib/durable-io, and crashes are real SIGKILLs of a real tick process. No launchd, network or Docker.
 * NOT covered here (real-host work, H3/H4): launchd's own non-overlap, detached-child survival under launchd, credentials.
 */
import { commonLogDir } from './lib/run-log-paths.mjs';
import { readEvents } from './measure/events.mjs';
import { prepareWorkspace } from './workspace.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync, realpathSync, mkdirSync, symlinkSync , chmodSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openChallengeFindings } from './engine-challenge.mjs';
import { findingRecurrence } from './gate.mjs';
import { tick, sweep, installPlan, engineArgv, failedRounds, plistXml, DRIVE_BOUND_MS, TICK_BOUND_MS, ENGINE_COMMANDS, operatorView, syncBase as realSyncBase, opFiles } from './supervisor.mjs';
import { stackedDeps as realStackedDeps } from './wave.mjs';
import { withJournal, journalPaths, opId, assertNoAuthority, readJournal, MAX_PROBES } from './supervisor-journal.mjs';
import { AUTHORITY_EVENTS, HONOURED_AUTHORITY_EVENTS, RETIRED_AUTHORITY_EVENTS } from './run-state.mjs';
/** A retired waiver (ASTF-133): honoured by nothing, still refused everywhere the supervisor could write it. */
const WAIVER = RETIRED_AUTHORITY_EVENTS[1];
import { makeWorld, worldDeps, opts, effects, journal, journalFile, readState, writeState, setClock, recordOwnerMerge, WAVE_ID, CODEX_ROUTE, FABLE_ROUTE, unswept } from './supervisor.test-helper.mjs';
import * as SUP from './supervisor.mjs';
import * as SUP_ATT from './engine-attempts.mjs';
import { prepareAgentTask } from './carrier.mjs';
import { startLauncher as realStartLauncher } from './engine-io.mjs';
import { zombieOnly } from './engine-quiesce.mjs';
import { waitFor } from './test-wait.test-helper.mjs';
import * as SP from './security-plan.mjs';
import { fixture, BEGIN, END, narrativeDigest, primaryReview, secondOpinion, withOrigin, passReview, failReview, confirmReview } from './engine-test-fixture.mjs';
import { acquireLock } from './lib/durable-io.mjs';
import { importMutant } from './lib/mutation.test-helper.mjs';
import { mutationTest } from './lib/mutation.test-helper.mjs';
import { exhaustiveTest } from './lib/exhaustive.test-helper.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, 'supervisor.test-helper.mjs');
const POSIX = process.platform !== 'win32';
const SKIP = POSIX ? false : 'process groups and the durable launcher are POSIX here';

function world(t, tickets, o) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-')));
  t.after(async () => { await killWorld(dir); rmSync(dir, { recursive: true, force: true }); });
  return makeWorld(dir, tickets, o).dir;
}
/** Kill every fake process the world started (hung fakes must not outlive the test). */
async function killWorld(dir) {
  try { for (const e of effects(dir)) if (e.pid) try { process.kill(e.pid, 'SIGKILL'); } catch { /* gone */ } } catch { /* no log */ }
  try { for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* no journal */ }
  // the killed launchers' groups must be gone before their directory is removed. A killed leader stays a zombie until
  // this process's event loop reaps it, so the wait must yield (a synchronous sleep loop always ran out its 5 s).
  const ops = (() => { try { return Object.values(journal(dir)?.ops ?? {}); } catch { return []; } })();
  const until = Date.now() + 5000; // one bound for the whole world
  await waitFor(() => !ops.some((o) => o.pgid && alive(o.pgid)), 'killed groups gone', { ms: until - Date.now() }).catch(() => {});
}
const count = (dir, pred) => effects(dir).filter(pred).length;
const ticks = async (dir, n, over = {}) => { let r; for (let i = 0; i < n; i++) r = await tick(opts(dir), worldDeps(dir, over)); return r; };
/** Tick until nothing is live and nothing new happens (each tick waits for the detached work it started to finish). */
async function settleAll(dir, over = {}, max = 40, tickFn = tick) { // ASTF-131: tickFn is a pinned run's own supervisor tick
  let last = '';
  for (let i = 0; i < max; i++) {
    await waitLive(dir);
    const r = await tickFn(opts(dir), worldDeps(dir, over));
    await waitLive(dir);
    const J = journal(dir);
    const sig = JSON.stringify([J?.ops && Object.values(J.ops).map((o) => [o.op_id, o.state, o.probes]), J?.blocked, J?.ship_ready, effects(dir).length]);
    // ASTF-215: what each ticket is parked on in the last tick (a park is the tick's result, never a journal record); not serialized
    if (sig === last) return Object.defineProperty(J, 'parked', { value: Object.fromEntries(Object.entries(r?.out?.tickets ?? {}).filter(([, v]) => typeof v?.parked === 'string').map(([k, v]) => [k, { code: v.parked, reason: v.reason ?? null }])) });
    last = sig;
  }
  throw new Error('world did not settle');
}
/** D11: `n` ticks (each after the work the last one started finished), for a world that never settles because nothing stops it by count. */
async function tickN(dir, n, over = {}) {
  let r;
  for (let i = 0; i < n; i++) { await waitLive(dir); r = await tick(opts(dir), worldDeps(dir, over)); }
  await waitLive(dir);
  return { J: journal(dir), out: r?.out };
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
/** No member of the group runs: gone, or only zombies awaiting their parent's wait() (kill(-pgid, 0) succeeds for those, though no work is left). */
const dead = (pgid) => !alive(pgid) || zombieOnly(pgid);
const child = (dir, cmd, spec) => spawnSync(process.execPath, [HELPER, cmd, dir, ...(spec ? [spec] : [])], { encoding: 'utf8', timeout: 60000, env: { ...process.env, SUP_WORLD: dir } });
const happyKinds = ['drive', 'agent:primary:original', 'agent:second:original', 'gate review', 'gate ship-ready']; // two agreeing reviews: no reconcile model (ASTF-140)
const kindOf = (e) => (e.kind === 'agent' ? `agent:${e.leg}:${e.review_kind}` : e.kind);

// ------------------------------------------------------------------------------------------------- journal

test('journal: fixed op ids, intent before effect, ambiguous never replayed, bounded probes, one lock', async (t) => {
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
    for (let i = 1; i < MAX_PROBES; i++) assert.equal(await J.probe(a.op_id, 'x'), false);
    assert.equal(await J.probe(a.op_id, 'x'), true, 'MAX_PROBES counted (only an unresolvable op Blocks on it)');
    await J.move(a.op_id, 'recorded', { result: { outcome: 'ran' } });
    await assert.rejects(J.move(a.op_id, 'ambiguous'), /op_move_refused/, 'recorded is terminal');
    await assert.rejects(withJournal(P, 'W-1', async () => {}), /journal_busy/, 'one lock: a second holder is refused, never waited for');
  });
  assert.equal(readJournal(P, 'W-1').ops['r1:T1:drive:s3'].state, 'recorded', 'committed atomically, read lock-free');
});

test('journal: every authority event, a retired one included, is refused anywhere in a record (§8 P3: a waiver append refused)', async (t) => {
  assert.deepEqual(AUTHORITY_EVENTS, [...HONOURED_AUTHORITY_EVENTS, ...RETIRED_AUTHORITY_EVENTS]);
  assert.deepEqual(HONOURED_AUTHORITY_EVENTS, ['START', 'DAG_BOUND', 'RETRY', 'SECURITY_ADDENDUM']);
  for (const ev of AUTHORITY_EVENTS) {
    assert.throws(() => assertNoAuthority({ a: [{ event: ev }] }), /authority_refused/, ev);
    assert.throws(() => assertNoAuthority({ kind: ev }), /authority_refused/, ev);
  }
  assert.doesNotThrow(() => assertNoAuthority({ event: 'DISPATCH', kind: 'launch', needs: WAIVER }));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'supj-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await withJournal(journalPaths(dir, 'W-1'), 'W-1', async (J) => {
    await assert.rejects(J.intent({ op_id: 'r1:T1:waiver:s1', ticket: 'T1', kind: WAIVER }), /authority_refused/);
    await assert.rejects(J.intent({ op_id: 'r1:T1:x:s1', ticket: 'T1', kind: 'launch', append: { event: WAIVER, authorized_by: 'owner' } }), /authority_refused/);
    assert.equal(J.op('r1:T1:waiver:s1'), null, 'nothing was recorded');
  });
});

test('supervisor source: no RUN-STATE writer, and only the allowed engine commands are ever launched (§14.4 #13)', () => {
  const src = readFileSync(join(HERE, 'supervisor.mjs'), 'utf8') + readFileSync(join(HERE, 'supervisor-journal.mjs'), 'utf8');
  for (const w of ['appendRunStateOnce', 'eventLine', 'runStateAppendOnly', 'workerRunStateAppend', 'appendFileSync']) assert.ok(!src.includes(w), `no RUN-STATE writer: ${w}`);
  // ASTF-218 (owner decision 3 supersedes H3 for one action): launchctl is run in ONE place, the default of resumeJobs (the wave's own jobs)
  assert.equal((src.match(/spawnSync\(\s*'launchctl'|spawn\(\s*'launchctl'/g) ?? []).length, 1, 'launchctl is run in one place');
  assert.match(src, /const realLaunchctl = \(args\) => spawnSync\('launchctl', args/, 'and only as the default launchctl of resumeJobs');
  assert.equal((src.match(/realLaunchctl/g) ?? []).length, 2, 'used only as that default');
  // ASTF-133 (BRD 9.8, 21.5): gate prove is launched on an earlyChecks run (its pre-review step); a deliberate change of this pin
  assert.deepEqual(ENGINE_COMMANDS, ['init', 'drive', 'gate red', 'gate reassess', 'gate prove', 'gate ship-ready', 'gate review', 'gate unit-review', 'reconcile']);
  const t = { key: 'T1', worktree: '/w', run_id: 'r' };
  for (const bad of ['mark', 'archive', 'adopt', 'rebind', 'resume', 'succeed']) assert.throws(() => engineArgv(bad, t), /command_refused/, bad);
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
  // T1 reviews twice (the same finding fails twice: no RCA yet); T3 starts at its finding's third occurrence: the one RCA
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { dispute: true } }, { key: 'T3', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: RCA_REPLY } }]);
  await settleAll(dir);
  const agents = effects(dir).filter((e) => e.kind === 'agent');
  // T1's original review: primary, second, reconcile; T3's one RCA
  assert.deepEqual(agents.map((a) => a.leg).sort(), ['primary', 'rca', 'reconcile', 'second']);
  for (const a of agents) {
    if (a.leg === 'second') assert.deepEqual([a.provider, a.args.slice(-2)], ['codex', ['codex-strong-5', '-']], 'second opinion: its own route, modelMap.strong');
    else { assert.equal(a.provider, 'claude'); assert.deepEqual(a.args.slice(-2), ['--model', 'claude-strong-x'], `${a.leg}: modelMap.strong of the approved config`); }
    assert.ok(a.args.includes('dontAsk') || a.args.includes('read-only'), 'read-only agent task');
  }
  for (const d of effects(dir).filter((e) => e.kind === 'drive')) assert.ok(!d.argv.includes('--model') && !d.argv.includes('-m'), 'build/correction/resume are routed inside the engine (carrier), never by the supervisor');
  // an unresolved strong tier is refused, as the carrier always does: the ticket alone parks (ASTF-215), nothing launched
  const dir2 = world(t, [{ key: 'T1', phase: 'review_owed' }]);
  const S = readState(dir2, 'T1'); S.config.modelMap = {}; writeState(dir2, 'T1', S);
  const J = await settleAll(dir2);
  assert.equal(count(dir2, (e) => e.kind === 'agent'), 0, 'every route is resolved before any leg is launched');
  assert.deepEqual([J.parked.T1?.code, J.blocked.T1], ['review_route_refused', undefined]);
  assert.match(J.parked.T1.reason, /strong tier requires modelMap.strong/);
});

// ------------------------------------------------------------------------------------------------- crash recovery

const BOUNDARIES = ['after-tick-start', 'after-intent', 'after-receipt', 'after-pid', 'after-release', 'after-acted'];
/** A wave whose run reaches every op kind: T1 drive -> review (FAIL) -> repair drive -> confirmation (FAIL) -> RCA -> gate rca; T2 the PASS path to gate ship-ready. */
// T1 has a disputed finding (the targeted exchange runs, ASTF-140); T2's reviewers agree (no reconcile model)
const FULL = () => [{ key: 'T1', behaviour: { dispute: true, outcomes: { original: 'FAIL', confirmation: 'FAIL' }, rca: RCA_REPLY } }, { key: 'T2' }];
const tally = (dir) => { const m = {}; for (const e of effects(dir)) { const k = `${e.ticket}:${kindOf(e)}`; m[k] = (m[k] ?? 0) + 1; } return m; };
/** Kill the supervisor at hit 1..maxHit of every act boundary of a full wave (every hit when maxHit is Infinity); `also` adds {boundary: [hit, op]}. */
async function actBoundarySweep(t, maxHit, also = {}) {
  const base = world(t, FULL());
  const B = await settleAll(base);
  const baseline = tally(base);
  assert.ok(['rca_failed', 'not_a_repo'].includes(B.blocked.T1.code), 'the real gate rca adapter runs the engine; this fake world has no engine run, so the engine refuses: ' + B.blocked.T1.code);
  assert.ok(B.ship_ready.T2);
  const kinds = new Set(Object.values(B.ops).map((o) => o.op));
  for (const k of ['drive', 'review.primary', 'review.second', 'review.reconcile', 'review', 'confirmation.primary', 'confirmation.second', 'confirmation', 'rca', 'rcarec', 'gate.ship-ready'])
    assert.ok(kinds.has(k), `the wave reaches op ${k}`);
  const landed = {}, ambiguous = [];
  for (const b of BOUNDARIES) {
    const [extra, op] = also[b] ?? [];
    for (let n = 1; ; n++) {
      if (n > maxHit && n !== extra) { if (!(extra > n)) { landed[b] ??= maxHit; break; } continue; }
      const dir = world(t, FULL());
      let killed = false;
      for (let i = 0; i < 30 && !killed; i++) {
        await waitLive(dir);
        const r = child(dir, 'tick', `${b}:${n} kill`);
        killed = r.signal === 'SIGKILL';
        assert.ok(killed || r.status === 0, `${b}:${n} tick ${i}: ${r.status} ${r.stderr}`);
        if (!killed && journal(dir) && (() => { const J = journal(dir); return J.ship_ready.T2 && J.blocked.T1 && !Object.values(J.ops).some(live); })()) break;
      }
      assert.ok(killed || n !== extra, `${b}:${n} (${op}) is never reached`);
      if (!killed) { assert.ok(n > (extra ?? 1), `${b} missed a required hit`); landed[b] = n - 1; rmSync(dir, { recursive: true, force: true }); break; }
      if (n === extra) assert.ok(Object.values(journal(dir).ops).some((o) => o.op === op && live(o)), `${b}:${n} must kill while ${op} is live`);
      const J = await settleAll(dir);
      const got = tally(dir);
      for (const [k, c] of Object.entries(got)) assert.ok(c <= (baseline[k] ?? 0), `${b}:${n}: ${k} ran ${c} times, ${baseline[k] ?? 0} without a crash`);
      for (const key of ['T1', 'T2']) {
        const same = key === 'T2' ? Boolean(J.ship_ready.T2) : ['rca_failed', 'not_a_repo'].includes(J.blocked[key]?.code);
        if (same) continue;
        assert.equal(J.blocked[key]?.code, 'ambiguous_unresolved', `${b}:${n} ${key}: ${JSON.stringify(J.blocked[key] ?? J.ship_ready[key])}`);
        const op = J.ops[J.blocked[key].op_id];
        assert.equal(op.state, 'ambiguous', 'the uncertain op is preserved, never replayed');
        // where an effect can be uncertain at all: a launch between its pid and release records, or a direct call (rcarec,
        // succeed) interrupted after its intent. A launch killed before its pid record never ran: re-released, never ambiguous.
        // After the release the launcher's envelope settles it.
        assert.ok(b === 'after-pid' || (b === 'after-intent' && op.kind === 'call'), `${b}:${n} ${key}: ${op.op_id} (${op.kind}) may not end ambiguous at this boundary`);
        ambiguous.push(`${b}:${n}:${key}:${op.op}`);
      }
      if (n === extra) landed[`${b}:${op}`] = n;
      await killWorld(dir); rmSync(dir, { recursive: true, force: true });
    }
  }
  // every boundary was killed at least once, at every one of its hits
  for (const b of BOUNDARIES) assert.ok(landed[b] >= 1, `${b}: ${landed[b]}`);
  t.diagnostic(`kills landed per boundary: ${JSON.stringify(landed)}; ambiguous ends: ${JSON.stringify(ambiguous)}`);
}
const reviewHits = { 'after-release': [3, 'review.primary'], 'after-acted': [3, 'review.primary'] };
// Representative (every OS): the first two hits of every act boundary (both drives), plus a running and an acted review.
test('kill -9 at the first two hits of every act boundary and a live review across a full wave: 0 duplicate effects, or the op is preserved ambiguous (never replayed)', { skip: SKIP || (process.env.CI_FULL_SWEEPS === '1' && 'included in exhaustive supervisor sweep'), timeout: 1800000 }, (t) => actBoundarySweep(t, 2, reviewHits));
// Exhaustive (Linux, when the supervisor code changes): every hit of every act boundary.
exhaustiveTest('exhaustive: kill -9 at every hit of every act boundary across a full wave: 0 duplicate effects, or the op is preserved ambiguous (never replayed)', { skip: SKIP, timeout: 1800000 }, (t) => actBoundarySweep(t, Infinity, reviewHits));

test('ASTF-156 (BRD 11.7): unpinned run: a merge base that moved while the reviewers were out gets fresh legs before the review is collected, never a freeze on a base nobody reviewed', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { slow: { primary: 500, second: 500 } } }]);
  const wt = join(dir, 'wt', 'T1');
  const git = (...a) => { const r = spawnSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'A'); git('checkout', '-q', '-b', 'feat');
  const S = readState(dir, 'T1');
  writeState(dir, 'T1', { ...S, config: { ...S.config, base: 'main' } });
  assert.equal(child(dir, 'tick').status, 0); // the legs are launched on merge base A
  git('commit', '-q', '--allow-empty', '-m', 'B'); git('branch', '-f', 'main', 'HEAD'); // rebased onto another base before collection
  const J = await settleAll(dir);
  assert.equal(count(dir, (e) => e.kind === 'agent' && e.leg === 'primary'), 2);
  assert.equal(count(dir, (e) => e.kind === 'agent' && e.leg === 'second'), 2);
  assert.equal(count(dir, (e) => e.kind === 'gate review'), 1);
  // the collection TELLS the gate the merge base its reviewers saw: a move after this point is not what the freeze records
  const collect = Object.values(J.ops).find((o) => o.op === 'review' && o.files?.input);
  assert.equal(JSON.parse(readFileSync(collect.files.input, 'utf8')).reviewed_merge_base, git('merge-base', 'HEAD', 'main'));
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
  // only these hooked sessions count release hits: with no reconcile model (two agreeing reviews, ASTF-140) the collect's release is hit 1.
  let killed = false;
  for (let i = 0; i < 10 && !killed; i++) { await waitLive(dir); killed = child(dir, 'tick', 'after-release:1 kill').signal === 'SIGKILL'; }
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

test('ASTF-146 (BRD 7.5, 21.6): a ticket the manifest marks owner_required is launched by the tick only after a recorded owner release; a foreign or revoked decision does not release it; independent tickets are never held', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'G', owner_required: true }, { key: 'H' }, { key: 'K', owner_required: true }, { key: 'D', deps: ['G'] }]);
  const record = (ticket, decision) => SUP.recordOwnerDecision({ ...opts(dir), ticket, decision }, worldDeps(dir));
  const J0 = await settleAll(dir);
  assert.ok(J0.ship_ready.H, 'the independent ticket ships while the gated ones wait');
  assert.equal(count(dir, (e) => e.ticket === 'G' || e.ticket === 'K' || e.ticket === 'D'), 0, 'nothing of a gated ticket (or its dependent) is launched without the decision');
  assert.equal((await record('H', 'release')).out.code, 'owner_decision_not_gated', 'routine work is never owner-gated');
  // a foreign decision (another plan\'s digest) and a decision about another ticket release nothing
  await withJournal(journalPaths(opts(dir).stateDir, WAVE_ID), WAVE_ID, async (J) => { J.doc.owner_release = { G: { digest: 'sha256:' + '1'.repeat(64), decision: 'release' }, H: { digest: 'x', decision: 'release' } }; await J.commit(); });
  await settleAll(dir);
  assert.equal(count(dir, (e) => e.ticket === 'G'), 0, 'a foreign decision does not release it');
  // the matching decision releases G only; K stays gated and D waits for G to be merged
  assert.equal((await record('G', 'release')).code, 0);
  assert.equal((await record('G', 'release')).code, 0, 'idempotent');
  const J1 = await settleAll(dir);
  assert.ok(J1.ship_ready.G, `G is launched once released: ${JSON.stringify(J1.ship_ready)}`);
  assert.equal(count(dir, (e) => e.ticket === 'K'), 0, 'releasing G does not release K');
  assert.equal(count(dir, (e) => e.ticket === 'D'), 0, 'a dependent still waits for its dependency to merge');
  // a revoked decision releases nothing
  await record('K', 'release'); await record('K', 'revoke');
  await settleAll(dir);
  assert.equal(count(dir, (e) => e.ticket === 'K'), 0, 'a revoked decision does not release it');
  // the same shared reading serves `wave status`: both agree on the journal
  const { releasedTickets } = await import('./wave.mjs');
  const m = JSON.parse(readFileSync(opts(dir).manifestPath, 'utf8'));
  assert.deepEqual([...releasedTickets(journal(dir), m, worldDeps(dir).verifyWave().digest)], ['G']);
});

test('owner stop on X while Y and Z continue; a Blocked ticket holds only its dependents (§14.4 #8)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'X', phase: 'owner_stop' }, { key: 'Y' }, { key: 'Z' }, { key: 'B', phase: 'judgment' }, { key: 'D', deps: ['B'] }, { key: 'E', deps: ['Y'] }]);
  const J0 = await settleAll(dir);
  assert.ok(J0.ship_ready.Y && J0.ship_ready.Z, JSON.stringify(J0.ship_ready));
  assert.equal(J0.ship_ready.Y.merge, 'awaiting_owner_merge');
  assert.equal(count(dir, (e) => e.ticket === 'E'), 0, 'a SHIPPED dependency awaiting the owner\'s merge never satisfies a code dependency');
  recordOwnerMerge(dir, 'Y');
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.E, `E starts once Y is merged: ${JSON.stringify(J.ship_ready)}`);
  assert.equal(J.blocked.X, undefined, 'an owner stop parks X (recomputed every tick), it is not a failure');
  assert.equal(count(dir, (e) => e.ticket === 'X'), 0);
  assert.equal(J.blocked.B, undefined, 'an engine judgment is parked (the engine owns it), not journal-Blocked');
  assert.equal(count(dir, (e) => e.ticket === 'D'), 0, 'the dependent of a parked ticket never starts');
  // a journal-Blocked ticket (the supervisor's own dead end) also holds only its dependents
  const dir2 = world(t, [{ key: 'A', phase: 'review_owed', behaviour: { tamper: true, outcomes: { original: 'FAIL' } } }, { key: 'C', deps: ['A'] }, { key: 'F' }]);
  const J2 = await settleAll(dir2);
  assert.equal(J2.blocked.A.code, 'review_input_invalid');
  assert.equal(count(dir2, (e) => e.ticket === 'C'), 0);
  assert.ok(J2.ship_ready.F);
});

test('ASTF-142: one approved batch: B (wave W2) waits only for C (wave W1) and its stacked base, never for slow A; restarts are idempotent', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', wave: 'W1', behaviour: { drive: 'hang' } }, { key: 'C', wave: 'W1' }, { key: 'B', wave: 'W2', deps: ['C'] }]);
  writeFileSync(join(dir, 'unstacked-B'), '');
  // every ticket is initialized (resumable), B's `init` run EARLY, before it was stacked: the gate still holds B until its first dispatch
  const over = { publishIdentity: () => ({ ok: true, identity: 'acme/widget' }), readTicket: (t) => ({ state: 'pending', reason: t.key === 'B' ? 'not_started' : 'resumable' }) };
  const until = async (pred, what) => { // tick until pred(journal) (A's drive never ends, so settleAll's wait-for-quiet cannot be used)
    for (let i = 0; i < 80; i++) { await tick(opts(dir), worldDeps(dir, over)); if (pred(journal(dir))) return journal(dir); await new Promise((r) => setTimeout(r, 100)); }
    assert.fail(`never reached: ${what}`);
  };
  await until((J) => J.ship_ready.C, 'C ship_ready');
  const unmerged = await tick(opts(dir), worldDeps(dir, over));
  assert.equal(unmerged.out.decisions.B, 'blocked_dep', 'C is SHIPPED, awaiting the owner\'s merge: no code dependency holds yet');
  assert.equal(unmerged.out.stack_needed, undefined, 'nothing to stack on before the merge');
  recordOwnerMerge(dir, 'C');
  writeFileSync(join(dir, 'nosync-B'), ''); // the supervisor cannot bring B onto C's merge result (its branch diverged)
  const held = await tick(opts(dir), worldDeps(dir, over));
  assert.equal(held.out.decisions.B, 'blocked_dep', 'B is held only by C\'s merge result missing from its base');
  assert.deepEqual(held.out.stack_needed, { B: ['C'] }, 'the tick names the sync B still needs');
  assert.equal(held.out.tickets.B.parked, 'base_sync_failed', 'the refusal is named on B alone');
  assert.equal(count(dir, (e) => e.ticket === 'B'), 0, 'B never starts on a base without C\'s merge result');
  rmSync(join(dir, 'nosync-B'));
  // ASTF-153: nobody rebases B by hand: the supervisor brings it onto the merge result and launches it, once, in the same tick it can
  await until((x) => Object.values(x.ops).some((o) => o.ticket === 'B' && o.pid), 'B dispatched');
  assert.equal(count(dir, (e) => e.kind === 'sync_base' && e.ticket === 'B'), 1, 'the supervisor synchronized B once');

  // a STARTED dependent is never re-gated: its base check failing again (here: reported unstacked) does not freeze B's run mid-flight
  writeFileSync(join(dir, 'unstacked-B'), '');
  const moved = await tick(opts(dir), worldDeps(dir, over));
  assert.equal(moved.out.stack_needed, undefined);
  assert.notEqual(moved.out.decisions.B, 'blocked_dep', 'B keeps running on the base it started from');
  rmSync(join(dir, 'unstacked-B'), { force: true });
  const J = await until((x) => x.ship_ready.B, 'B ship_ready');
  assert.equal(J.ship_ready.A, undefined, 'B finished while slow A (wave W1) is still running');
  assert.equal(count(dir, (e) => e.ticket === 'A' && e.kind === 'drive'), 1, 'A was launched once and is still live: never re-run');
  const before = effects(dir).length;
  await ticks(dir, 2, over); // restarted ticks: nothing re-runs
  assert.equal(effects(dir).length, before, 'a restarted tick re-runs nothing');
});

test('ASTF-153: a batch on the one driver: the dependent is brought onto the owner-merged dependency by the supervisor itself and launched ONCE from that merged base; a parked peer stops only itself; a restart reuses everything', { skip: SKIP, timeout: 300000 }, async (t) => {
  const dir = world(t, [{ key: 'P', wave: 'W1' }, { key: 'B', wave: 'W2', deps: ['P'] }, { key: 'R', wave: 'W3' }, { key: 'Q', wave: 'W1', phase: 'owner_stop' }]);
  // B's work tree is a REAL clone on its branch, created before the dependency P was merged into the remote base
  const sh = (cwd, ...a) => { const r = spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  const ident = (cwd) => { for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) sh(cwd, 'config', k, v); };
  const bare = join(dir, 'remote.git'), seed = join(dir, 'seed'), bwt = join(dir, 'wt', 'B');
  sh(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  sh(dir, 'init', '-q', '-b', 'main', seed); ident(seed);
  writeFileSync(join(seed, 'README.md'), 'base\n'); sh(seed, 'add', '-A'); sh(seed, 'commit', '-q', '-m', 'base'); sh(seed, 'push', '-q', bare, 'main');
  const baseSha = sh(seed, 'rev-parse', 'HEAD');
  rmSync(bwt, { recursive: true, force: true });
  // ASTF-159: B's workspace is created by code from the caller's checkout (which keeps untracked and ignored work of the user's), on the base
  sh(seed, 'remote', 'add', 'origin', bare); sh(seed, 'fetch', '-q', 'origin');
  writeFileSync(join(seed, '.gitignore'), 'secret.env\n'); sh(seed, 'add', '-A'); sh(seed, 'commit', '-q', '-m', 'ignore'); sh(seed, 'push', '-q', 'origin', 'main');
  writeFileSync(join(seed, 'secret.env'), 'KEY=1\n'); writeFileSync(join(seed, 'notes.txt'), 'the user\'s\n');
  const baseSha2 = sh(seed, 'rev-parse', 'HEAD');
  const made = prepareWorkspace({ repo: seed, worktree: bwt, branch: 'feat/B', base: 'origin/main' });
  assert.equal(made.ok, true, JSON.stringify(made)); assert.equal(made.action, 'created');
  assert.equal(sh(bwt, 'rev-parse', 'HEAD'), baseSha2);
  const other = join(dir, 'other'); sh(dir, 'clone', '-q', bare, other); ident(other); // the owner's merge is made elsewhere, never in the caller's checkout
  const over = { stackedDeps: realStackedDeps, syncBase: realSyncBase, publishIdentity: () => ({ ok: true, identity: 'acme/widget' }), readTicket: (t) => ({ state: 'pending', reason: t.key === 'B' ? 'not_started' : 'resumable' }) };
  const until = async (pred, what) => {
    for (let i = 0; i < 80; i++) { await tick(opts(dir), worldDeps(dir, over)); if (pred(journal(dir))) return journal(dir); await new Promise((r) => setTimeout(r, 100)); }
    assert.fail(`never reached: ${what}`);
  };
  await until((J) => J.ship_ready.P, 'P ship_ready');
  const first = await tick(opts(dir), worldDeps(dir, over));
  assert.equal(first.out.decisions.B, 'blocked_dep', 'P is SHIPPED, not merged: nothing starts B');
  assert.equal(count(dir, (e) => e.ticket === 'B'), 0);
  // the owner merges P: its commit lands on the remote base and the journal records the merge result
  writeFileSync(join(other, 'p.txt'), 'dependency P\n'); sh(other, 'add', '-A'); sh(other, 'commit', '-q', '-m', 'P (merged)'); sh(other, 'push', '-q', 'origin', 'main');
  const merge = sh(other, 'rev-parse', 'HEAD');
  recordOwnerMerge(dir, 'P', merge);
  const Jm = journal(dir);
  Jm.ship_ready.P.publication = { pushed: { remote: 'origin' }, pr: { repo: 'acme/widget', base: 'main', number: 1 } };
  writeFileSync(journalFile(dir), JSON.stringify(Jm));
  assert.equal(sh(bwt, 'rev-parse', 'HEAD'), baseSha2, 'B starts on the old base');
  const J = await until((x) => Object.values(x.ops).some((o) => o.ticket === 'B' && o.pid), 'B dispatched');
  assert.equal(sh(bwt, 'rev-parse', 'HEAD'), merge, 'the supervisor fast-forwarded B onto the merge result: no one rebased it by hand');
  assert.equal(readFileSync(join(seed, 'secret.env'), 'utf8'), 'KEY=1\n', 'the caller\'s ignored file is untouched');
  assert.equal(readFileSync(join(seed, 'notes.txt'), 'utf8'), 'the user\'s\n', 'the caller\'s untracked file is untouched');
  const launches = (k) => Object.values(journal(dir).ops).filter((o) => o.ticket === k && o.op === 'drive').length;
  assert.equal(launches('B'), 1, 'B launched exactly once');
  // independent work continued while Q is parked at an owner stop; the parked ticket holds only itself
  assert.ok(Object.values(J.ops).some((o) => o.ticket === 'R'), 'the independent ticket R of another wave ran');
  assert.equal(count(dir, (e) => e.ticket === 'Q' && e.kind === 'drive'), 0, 'the parked ticket launched nothing');
  // a restart (new ticks, fresh process state) repeats nothing: no second drive of B, the branch stays on the merge result
  await ticks(dir, 3, over);
  assert.equal(launches('B'), 1, 'still exactly one launch of B');
  assert.equal(sh(bwt, 'rev-parse', 'HEAD'), merge);
  // the operator view is derived from the same journal
  const view = operatorView(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')), journal(dir));
  assert.equal(view.tickets.P.state, 'merged');
  assert.notEqual(view.tickets.B.state, 'pending');
  assert.equal(view.tickets.Q.state, 'pending');
});

test('ASTF-153: a dependent whose Engine run was initialized on the old base is never moved by the supervisor: held, named base_sync_failed in the tick and in the operator view, never launched', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'C', phase: 'published' }, { key: 'B', deps: ['C'] }]);
  await tick(opts(dir), worldDeps(dir)); // C: ship-ready record
  recordOwnerMerge(dir, 'C');
  writeFileSync(join(dir, 'unstacked-B'), '');
  const over = { readTicket: (x) => ({ state: 'pending', reason: x.key === 'B' ? 'initialized' : 'resumable' }) };
  const r = await tick(opts(dir), worldDeps(dir, over));
  assert.equal(r.out.decisions.B, 'blocked_dep');
  assert.equal(r.out.tickets.B.parked, 'base_sync_failed');
  assert.match(r.out.tickets.B.reason, /initialized on the old base/);
  assert.equal(count(dir, (e) => e.kind === 'sync_base'), 0, 'no synchronization was attempted');
  assert.equal(count(dir, (e) => e.ticket === 'B'), 0);
  const view = operatorView(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')), journal(dir));
  assert.equal(view.tickets.B.state, 'waiting:base_sync_failed', 'the operator view names it from the journal alone');
});

test('ASTF-142: a first dispatch interrupted before its release is re-released only after the stacked-base gate admits it', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'C', phase: 'published' }, { key: 'B', deps: ['C'] }]);
  await tick(opts(dir), worldDeps(dir)); // C: ship-ready record
  recordOwnerMerge(dir, 'C'); // the owner merged it
  let killed = false;
  for (let i = 0; i < 5 && !killed; i++) killed = child(dir, 'tick', 'after-receipt:1 kill').signal === 'SIGKILL';
  assert.ok(killed, 'a session died after writing B\'s first receipt, before the launcher started');
  const pending = Object.values(journal(dir).ops).find((o) => o.ticket === 'B' && o.op === 'drive');
  assert.equal(pending.state, 'intent'); assert.equal(pending.pid ?? null, null);
  writeFileSync(join(dir, 'unstacked-B'), ''); // meanwhile B's base no longer carries C's merge result
  writeFileSync(join(dir, 'nosync-B'), ''); // and the supervisor cannot bring it onto it (ASTF-153: it would otherwise synchronize it)
  const held = await tick(opts(dir), worldDeps(dir));
  assert.deepEqual(held.out.stack_needed, { B: ['C'] });
  assert.equal(journal(dir).ops[pending.op_id].pid ?? null, null, 'the interrupted first dispatch is not re-released past the gate');
  assert.equal(count(dir, (e) => e.ticket === 'B'), 0);
  rmSync(join(dir, 'unstacked-B')); rmSync(join(dir, 'nosync-B'));
  const go = await tick(opts(dir), worldDeps(dir));
  assert.ok(go.out.tickets.B?.released, JSON.stringify(go.out.tickets.B));
  await waitLive(dir);
  assert.equal(count(dir, (e) => e.ticket === 'B' && e.kind === 'drive'), 1, 'released once, under the same op id');
});

// ASTF-137 (BRD 12.8, 12.11): review-chain records as the real gate writes them, to seed a ticket's failure history.
// A finding is `<rx>:<id>`; one that `repeats` an earlier finding carries its identity (the reconciler's judgment).
const KEY_A = 'rx-1:f1', KEY_B = 'rx-1:f2';
const origFail = (rx, id, path, repeats) => ({ review_execution: rx, kind: 'original', outcome: 'FAIL', fix_findings: [id], write_set: [path],
  findings: [{ id, paths: [path], disposition: 'fix', ...(repeats ? { identity: repeats } : {}) }] });
const confFail = (rx, ...keys) => ({ review_execution: rx, kind: 'confirmation', outcome: 'FAIL', ...(keys.length ? { finding_keys: keys } : {}) });
const repair = (rx) => ({ review_execution: rx, kind: 'repair' });
/** The same finding failing three times, the last reworded (another id) but declared a repeat: A, A-reworded (repeats), confirmation FAIL. */
const THIRD_A = [origFail('rx-1', 'f1', 'src/a.txt'), repair('rx-1'), confFail('rx-1'), origFail('rx-2', 'F-reworded', 'src/a.txt', 'rx-1:f1')];
const RCA_REPLY = { cause: 'the fixture seeds stale data', evidence: ['rx-1:original failed f1 in src/a.txt'], remedy: 'reseed the fixture instead of patching the parser', verification: 'the spec passes after reseeding', paths: ['src/a.txt'], path: 'succession' };

test('authority: a terminal review is Factory corrective work (ASTF-216: a recorded deviation, no owner RETRY); an RCA proposing a (retired) waiver -> refused, Blocked; others continue', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'terminal', chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'FAIL', overflow: true, fix_findings: [] }] },
    { key: 'T2', phase: 'confirmation_fail', chain: THIRD_A,
      behaviour: { rca: { hypothesis: 'h', evidence: ['e'], differs: 'd', path: 'succession', authority: [WAIVER] } } },
    { key: 'T3' }]);
  const devs = [];
  const J = await settleAll(dir, { deviate: async (tk, input) => { devs.push([tk.key, input]); } });
  assert.equal(J.blocked.T1, undefined, 'no owner RETRY is asked');
  assert.ok(devs.length >= 1 && devs.every(([k, d]) => k === 'T1' && d.id === devs[0][1].id), 'one deviation id, of T1 only (the stub records nothing: the real call is idempotent by id)');
  assert.equal(devs[0][1].authorized_by, 'factory:supervisor');
  assert.match(devs[0][1].id, /^fix-[0-9a-f]{16}$/);
  assert.equal(J.blocked.T2.code, 'authority_required');
  assert.equal(J.blocked.T2.needs, WAIVER);
  assert.ok(J.ship_ready.T3);
  assert.ok(!JSON.stringify(J).match(new RegExp(`"event":"(${AUTHORITY_EVENTS.join('|')})"`)), 'no authority event in the journal');
});

test('a finding failing review a third time -> RCA -> the engine records it (gate rca) -> a refusal Blocks only that ticket; no further review (§14.4 #9, ASTF-137)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: RCA_REPLY } }, { key: 'T2' }]);
  const J = await settleAll(dir);
  assert.equal(failedRounds(readState(dir, 'T1')), 3, 'the failed-round total is telemetry; the stop is the finding\'s third occurrence');
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.kind === 'agent' && e.leg === 'primary'), 0, 'no further review of the recurring finding');
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.kind === 'agent' && e.leg === 'rca'), 1, 'one RCA');
  assert.ok(['rca_failed', 'not_a_repo'].includes(J.blocked.T1.code), 'the default adapter ran run-engine gate rca, which refused (no engine run in this world): ' + J.blocked.T1.code);
  assert.equal(J.blocked.T1.rca.remedy, RCA_REPLY.remedy, 'the RCA record (what changes and why) is attached');
  assert.ok(J.ship_ready.T2, 'independent ticket continued, no owner interruption');
  // with an engine that records it, the supervisor hands over the RCA exactly as the agent wrote it (the engine judges its substance)
  const dir2 = world(t, [{ key: 'T1', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: RCA_REPLY } }]);
  const calls = [];
  const J2 = await settleAll(dir2, { rca: async (tk, rec) => { calls.push([tk.key, rec.remedy, rec.paths]); return { repair: 'rca-x', digest: 'sha256:x' }; } });
  assert.deepEqual(calls, [['T1', RCA_REPLY.remedy, RCA_REPLY.paths]]);
  assert.equal(J2.blocked.T1, undefined);
  assert.equal(count(dir2, (e) => e.kind === 'agent' && e.leg === 'rca'), 1, 'recorded once: a later tick does not repeat the RCA');
  const dir3 = world(t, [{ key: 'T1', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: { cause: 'h', evidence: [], remedy: 'retry the same patch', path: 'succession' } } }]);
  const J3 = await settleAll(dir3);
  assert.deepEqual([J3.parked.T1?.code, J3.blocked.T1], ['recovery_no_different_path', undefined], 'a park naming it, never a Block');
  assert.ok(Object.values((await settleAll(dir3, { newRun: true }, 1).catch(() => journal(dir3))).ops).filter((o) => o.op === 'rca').length >= 2, 'the next operator run asks a fresh RCA agent');
});

test('ASTF-137, ASTF-215: an RCA the engine refuses for its substance is given back to the next RCA agent with the engine\'s reasons; the same refusal twice in a row parks the ticket alone (never a Block)', { skip: SKIP }, async (t) => {
  const refuse = (code) => Object.assign(new Error(`${code}: the remedy restates the earlier approach`), { code });
  const dir = world(t, [{ key: 'T1', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: RCA_REPLY } }]);
  let calls = 0;
  const J = await settleAll(dir, { rca: async () => { calls += 1; if (calls === 1) throw refuse('rca_not_substantive'); return { repair: 'rca-x' }; } });
  assert.equal(calls, 2, 'the second agent\'s RCA is recorded after the first was refused');
  assert.equal(count(dir, (e) => e.kind === 'agent' && e.leg === 'rca'), 2, 'two RCA agents, no more');
  assert.equal(J.blocked.T1, undefined);
  const dir2 = world(t, [{ key: 'T1', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: RCA_REPLY } }]);
  const J2 = await settleAll(dir2, { rca: async () => { throw refuse('rca_not_substantive'); } });
  assert.deepEqual([J2.parked.T1?.code, J2.blocked.T1], ['rca_not_substantive', undefined], 'the same refusal twice in a row parks that ticket only');
  assert.equal(count(dir2, (e) => e.kind === 'agent' && e.leg === 'rca'), 2);
  // a refusal for another reason is progress: a third agent is asked
  const dir4 = world(t, [{ key: 'T1', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: RCA_REPLY } }]);
  let n4 = 0;
  const J4 = await settleAll(dir4, { rca: async () => { n4 += 1; if (n4 === 1) throw refuse('rca_not_substantive'); if (n4 === 2) throw refuse('rca_out_of_scope'); return { repair: 'rca-x' }; } });
  assert.deepEqual([n4, count(dir4, (e) => e.kind === 'agent' && e.leg === 'rca'), J4.blocked.T1], [3, 3, undefined], 'no attempt count: a different refusal gets the next agent');
  // oscillation is not progress: A, B, A parks on the third, naming A
  const dir5 = world(t, [{ key: 'T1', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: RCA_REPLY } }]);
  const seq5 = ['rca_not_substantive', 'rca_out_of_scope', 'rca_not_substantive'];
  let n5 = 0;
  const J5 = await settleAll(dir5, { rca: async () => { throw refuse(seq5[Math.min(n5++, 2)]); } });
  assert.deepEqual([J5.parked.T1?.code, J5.blocked.T1, count(dir5, (e) => e.kind === 'agent' && e.leg === 'rca')], ['rca_not_substantive', undefined, 3]);
});

test('ASTF-137: a gate rca call that TIMED OUT is an unknown outcome, never recorded as a refusal (settle() reads the engine state)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: RCA_REPLY } }]);
  await tick(opts(dir), worldDeps(dir)); // launches the RCA agent
  await waitLive(dir);
  await tick(opts(dir), worldDeps(dir, { rca: async () => { throw Object.assign(new Error('rca_timeout: the call outlived its bound'), { code: 'rca_timeout' }); } }));
  const rec = Object.values(journal(dir).ops).find((o) => o.op === 'rcarec');
  assert.ok(rec, 'the call was intended');
  assert.notEqual(rec.result?.outcome, 'refused', 'a timeout is no refusal');
  assert.equal(journal(dir).blocked.T1, undefined, 'and no Block');
  assert.deepEqual([rec.state, rec.result ?? null], ['intent', null], 'the unknown outcome is left unsettled, with no result');
  // the next tick settles it from the engine state: nothing committed there, so it is preserved ambiguous and never re-called
  let calls = 0;
  await tick(opts(dir), worldDeps(dir, { rca: async () => { calls += 1; } }));
  const after = journal(dir).ops[rec.op_id];
  assert.deepEqual([after.state, after.why, after.result ?? null, calls], ['ambiguous', 'interrupted between the call and its record', null, 0], JSON.stringify(after));
});

test('ASTF-137: a gate rca / succeed call the supervisor was interrupted in, which the engine DID commit, is recorded from the engine\'s own state (never re-run, never a Block)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: RCA_REPLY } }]);
  // the engine committed the RCA repair, the supervisor died before it recorded the call
  const S = readState(dir, 'T1');
  S.repairs = [{ id: 'rca-abc12345', kind: 'rca', state: 'pending', writes: ['src/a.txt'], rca: { finding_keys: ['rx-1:f1'], answered: [], record_ids: [], ref: 'rx-2-dead' } }];
  writeState(dir, 'T1', S);
  await withJournal(journalPaths(join(dir, 'journal'), WAVE_ID), WAVE_ID, async (J) => { await J.intent({ op_id: 'rtest:T1:rcarec:rx-2-dead', ticket: 'T1', kind: 'call', op: 'rcarec', gen: 'rx-2-dead' }); });
  await tick(opts(dir), worldDeps(dir));
  await waitLive(dir); // the drive that tick launched writes the fake engine's state: let it finish before the state is set up again
  const op = journal(dir).ops['rtest:T1:rcarec:rx-2-dead'];
  assert.deepEqual([op.state, op.result.outcome, op.result.reconciled], ['recorded', 'recorded', true]);
  assert.equal(journal(dir).blocked.T1, undefined);
  // and a `succeed` whose generation the engine committed
  const S2 = readState(dir, 'T1');
  S2.repairs = [{ id: 'rca-abc12345', kind: 'rca', state: 'done', writes: ['src/a.txt'], rca: { finding_keys: ['rx-1:f1'], answered: [] } }];
  S2.succession = { g: 1, generations: [{ g: 1, rca_repair: 'rca-abc12345', rca_answered: [], review_required: true, renewed: {} }] };
  writeState(dir, 'T1', S2);
  await withJournal(journalPaths(join(dir, 'journal'), WAVE_ID), WAVE_ID, async (J) => { await J.intent({ op_id: 'rtest:T1:succeed:rca-abc12345', ticket: 'T1', kind: 'call', op: 'succeed', gen: 'rca-abc12345' }); });
  await tick(opts(dir), worldDeps(dir));
  const sop = journal(dir).ops['rtest:T1:succeed:rca-abc12345'];
  assert.deepEqual([sop.state, sop.result.outcome, sop.result.reconciled], ['recorded', 'succeeded', true]);
});

test('ASTF-137: A then unrelated B needs no RCA; A, A-reworded, A needs one, the third occurrence arriving after a restart', { skip: SKIP }, async (t) => {
  const pass = (rx) => ({ review_execution: rx, kind: 'confirmation', outcome: 'PASS' });
  const dir = world(t, [
    { key: 'T1', phase: 'repair_owed', chain: [origFail('rx-1', 'f1', 'src/a.txt'), repair('rx-1'), pass('rx-1'), origFail('rx-2', 'f2', 'src/b.txt')] }, // A fixed, then an unrelated B: nothing due, nothing stalled
    { key: 'T2', phase: 'confirmation_fail', chain: [origFail('rx-1', 'f1', 'src/a.txt'), repair('rx-1'), confFail('rx-1')], behaviour: { rca: RCA_REPLY } }]); // A twice: stalled, the RCA path (no RETRY)
  const rcas = (k) => count(dir, (e) => e.ticket === k && e.kind === 'agent' && e.leg === 'rca');
  await settleAll(dir, { rca: async () => ({ repair: 'rca-x' }) });
  assert.deepEqual([rcas('T1'), rcas('T2')], [0, 1], 'B is repaired normally (no RCA); the twice-failed A takes the RCA path instead of waiting for a RETRY');
  // a restart (a new settle over the engine state on disk): nothing recounted, nothing re-run
  await settleAll(dir, { rca: async () => ({ repair: 'rca-x' }) });
  assert.deepEqual([rcas('T1'), rcas('T2')], [0, 1], 'history survives the restart');
});

// ASTF-137 (BRD 12.9, 12.10, 12.12, 17.2; U-32): a real failed chain -> RCA -> remedy -> generation -> the generation's review, observed through the supervisor
async function e2eRecovery(t, { third }) {
  const w = realWave(t, { width: 1, base: 'main', pinnedBase: { remote: 'origin' }, succession: { version: 1 }, redEnvironment: { setup: [] }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] }, unit: { cmd: process.execPath, args: ['-e', ''] } } },
    { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } }, 'repair-rx-1-2': { write: { 'src/a.txt': 'fixed again' } }, remedy: { write: { 'src/a.txt': 'the different approach' } } }, [{ id: 'a', writes: ['src/a.txt'] }], { origin: true });
  const { fx } = w;
  const ok = (r, m) => assert.equal(r.status, 0, `${m ?? ''} ${r.stdout}${r.stderr}`);
  ok(fx.cli('drive'), 'build');
  // the real chain: A fails its original review and its confirmation, which opens the second repair (ASTF-215); then either that repair's
  // confirmation fails too (the third occurrence) or, when `third`, an owner RETRY's fresh original fails it a third time
  const failed = failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'));
  failed.reconciliation.dispositions[0].approach = 'patch the formatter';
  ok(fx.gate('review', failed), 'original 1');
  ok(fx.cli('drive'), 'repair');
  const conf = { ...confirmReview('rx-1', fx.candidate()), repair_prompt_file: fx.prompt('repair-rx-1-2') }; conf.primary.outcome = 'FAIL';
  ok(fx.gate('review', conf), 'confirmation FAIL');
  ok(fx.cli('drive'), 'the second repair (a RETRY never cancels an owed repair)');
  if (!third) {
    const conf2 = confirmReview('rx-1', fx.candidate()); conf2.primary.outcome = 'FAIL';
    const r = fx.gate('review', conf2);
    ok(r, 'the second confirmation FAILs (the third occurrence)');
    assert.deepEqual(r.out.rca_required, ['rx-1:F1'], 'the third occurrence opens no repair');
  }
  if (third) {
    fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'owner' });
    const again = fx.gate('review', failReview('rx-2', fx.candidate(), 'src/a.txt', fx.prompt('fix'), { repeats: 'rx-1:F1' }));
    ok(again, 'original 2 (the third occurrence)');
    assert.deepEqual(again.out.rca_required, ['rx-1:F1'], 'the third occurrence opens no repair');
  }
  w.art('rca-rca', { cause: 'the fixture seeds stale data and the fix patched the formatter', evidence: ['rx-1:F1 failed review twice: the patch to the formatter did not hold'], remedy: 'reseed the fixture where the value is produced',
    verification: 'the spec passes after the reseed', paths: ['src/a.txt'], path: 'succession' });
  // the supervisor runs the RCA agent and records it with the engine (gate rca)
  await w.run((J) => Object.values(J.ops).some((o) => o.op === 'rcarec' && o.state === 'recorded'));
  const repair = w.S().repairs.find((r) => r.kind === 'rca');
  assert.ok(repair, 'the engine holds the remedy repair: ' + JSON.stringify(w.S().repairs.map((r) => [r.id, r.kind, r.state])));
  writeFileSync(repair.promptFile, 'NODE=remedy\n'); // the fixture's fake writer picks its behaviour from this line of the brief
  // drive carries the remedy out, then the supervisor records the generation; the generation owes ONE review, dispatched by the engine's `next`
  await w.run((J) => Object.values(J.ops).some((o) => o.op === 'succeed' && o.state === 'recorded'));
  assert.equal(w.S().succession.g, 1, 'one generation');
  assert.equal(w.S().succession.generations[0].rca.digest, repair.rca.digest, 'the generation binds the engine-recorded RCA by digest');
  const cand = fx.candidate();
  const stamped = { ...primaryReview(cand, { outcome: 'PASS', rca_verdict: { remedy_carried_out: true, approach_changed: true, evidence: 'src/a.txt now holds the reseeded value; the formatter patch is gone' } }), reviewer_identity: 'claude:claude-strong-x' };
  const second = { ...secondOpinion(cand), route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' };
  w.art('primary-original', primaryReview(cand, { outcome: 'PASS', rca_verdict: { remedy_carried_out: true, approach_changed: true, evidence: 'src/a.txt now holds the reseeded value; the formatter patch is gone' } }));
  w.art('second-original', secondOpinion(cand));
  w.art('reconcile-original', { kind: 'original', review_execution: 'rx-g1', primary: stamped, second_opinion: second, reconciliation: { dispositions: [] } });
  const isGen = (J) => Object.values(J.ops).filter((o) => /:review\.primary:rx-g1$/.test(o.op_id));
  await w.run((J) => isGen(J).length > 0, 12);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.equal(isGen(w.J()).length, 1, 'exactly one generation review leg');
  assert.ok(readFileSync(isGen(w.J())[0].files.prompt, 'utf8').includes('reseed the fixture where the value is produced'), 'the generation review is told what the recorded RCA promised');
  // the review completes: the gate accepts it as the generation's (no RETRY) and marks the renewal
  await w.run(() => w.S().succession.generations[0].renewed.review === 'rx-g1', 20);
  assert.equal(w.S().review_chain.filter((r) => r.kind === 'retry').length, third ? 1 : 0, 'no RETRY was written for the generation (the one in the third-occurrence chain is the owner\'s, before the RCA)');
  assert.deepEqual(w.S().review_chain.filter((r) => r.review_execution === 'rx-g1').map((r) => [r.kind, r.outcome, r.generation]), [['original', 'PASS', 1]], 'the generation review is accepted');
  // a restart (fresh ticks over the same journal and engine state) adds nothing and re-reads no historical failure
  for (let i = 0; i < 3; i++) await (await fx.runModule('supervisor.mjs')).tick(w.o, w.deps);
  await w.run(() => true, 1); // let whatever those ticks launched finish before the assertions and the teardown (no process writes into the run directory while it is removed)
  assert.equal(isGen(w.J()).length, 1, 'progress is observable after a restart and nothing is re-run');
  assert.equal(Object.values(w.J().ops).filter((o) => o.op === 'rca').length, 1, 'one RCA');
  assert.equal(Object.values(w.J().ops).filter((o) => /^review$/.test(o.op) && o.result?.outcome === 'collected').length, 1, 'the generation review was collected exactly once');
  assert.equal(w.S().review_chain.filter((r) => r.outcome === 'FAIL').length, 3, 'the failure history is kept');
}
test('ASTF-137 e2e (real engine): a second repair\'s confirmation that failed (the third occurrence, ASTF-215) -> RCA recorded by the engine -> remedy driven -> generation -> exactly one generation review, accepted, no RETRY, across a restart', { skip: SKIP, timeout: 900000 }, (t) => e2eRecovery(t, { third: false }));
test('ASTF-137 e2e (real engine): the THIRD occurrence (no repair opened) -> RCA -> remedy -> generation -> exactly one generation review, accepted, no RETRY, across a restart', { skip: SKIP, timeout: 900000 }, (t) => e2eRecovery(t, { third: true }));

// ASTF-137 (BRD 9.1, 12.9): the unit reviews are dispatched, collected and gated by the supervisor like the final review (no second review lifecycle)
function unitWave(t, behaviour = {}, extra = {}, node = {}) {
  const pass = { cmd: process.execPath, args: ['-e', ''] };
  const w = realWave(t, { width: 1, base: 'main', pinnedBase: { remote: 'origin' }, succession: { version: 1 }, redEnvironment: { setup: [] }, unitReview: true, acceptanceIds: ['AC1'], testCommands: { proof: pass, unit: pass }, ...extra },
    { a: { write: { 'src/a.txt': 'a1' } }, ...behaviour }, [{ id: 'a', writes: ['src/a.txt'], unit: 'u1', checks: ['unit'], acceptance: ['AC1'], ...node }], { origin: true });
  const evidence = () => { const u = w.fx.cli('status').out.units?.u1; return u?.state === 'verified' ? u.evidence.id : null; }; // the unit's CURRENT verified evidence (null while stale)
  const chain = () => w.S().unit_reviews.u1.chain;
  const stamp = (a) => ({ ...a, reviewer_identity: 'claude:claude-strong-x' });
  return { ...w, evidence, chain, stamp };
}
const unitPrimary = (id, over = {}) => primaryReview(id, over);
test('ASTF-137 e2e (real engine): a unit review is dispatched by the supervisor, accepted by gate unit-review, and the final review then names the unit evidence it consumed, across a restart', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t);
  await w.run(() => Boolean(w.evidence()), 12); // drive builds the unit and runs its checks
  w.art('primary-original', unitPrimary(w.evidence()));
  await w.run(() => w.chain().some((r) => r.kind === 'original'), 12);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(w.chain().map((r) => [r.kind, r.outcome, r.unit]), [['original', 'PASS', 'u1']], 'the unit review is recorded by gate unit-review');
  assert.equal(Object.values(w.J().ops).filter((o) => /:ureview\.u1\.primary:/.test(o.op_id)).length, 1, 'exactly one unit review leg');
  assert.equal(w.S().review_chain.length, 0, 'the final review has not run yet');
  // the final review: its input names the unit's current evidence (units_consumed), which the supervisor takes from the engine
  const cand = w.fx.candidate();
  const stamped = { ...primaryReview(cand), reviewer_identity: 'claude:claude-strong-x' };
  const second = { ...secondOpinion(cand), route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' };
  w.art('primary-original', primaryReview(cand)); w.art('second-original', secondOpinion(cand));
  w.art('reconcile-original', { kind: 'original', review_execution: 'rx-1', primary: stamped, second_opinion: second, reconciliation: { dispositions: [] } });
  await w.run(() => w.S().review_chain.some((r) => r.kind === 'original'), 20);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(w.S().review_chain.map((r) => [r.kind, r.outcome]), [['original', 'PASS']]);
  assert.deepEqual(w.S().review_chain[0].units_consumed, [{ unit: 'u1', evidence_id: w.evidence() }], 'the final review consumed the unit evidence');
  for (let i = 0; i < 3; i++) await (await w.fx.runModule('supervisor.mjs')).tick(w.o, w.deps);
  await w.run(() => true, 1);
  assert.equal(w.chain().length, 1, 'a restart re-runs no unit review');
  assert.equal(Object.values(w.J().ops).filter((o) => /:ureview\.u1\.primary:/.test(o.op_id)).length, 1);
});

test('ASTF-200 (BRD 17.4, real engine): a primary reviewer that keeps answering with no artifact is told why, asked three times, then the ticket parks (ASTF-215: never a Block)', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t);
  let now = Date.now(); w.deps.now = () => (now += 60_000);
  await w.run(() => Boolean(w.evidence()), 12);
  w.art('primary-original', 'I reviewed it and it looks fine.');
  const r = await w.run((J, r) => Boolean(J.blocked['T-1']) || r?.out?.tickets?.['T-1']?.parked === 'review_leg_unreadable', 30);
  assert.deepEqual([r.out.tickets['T-1']?.parked, w.J().blocked['T-1']], ['review_leg_unreadable', undefined], JSON.stringify(w.J().blocked));
  const legs = Object.values(w.J().ops).filter((o) => /:ureview\.u1\.primary:/.test(o.op_id));
  assert.equal(legs.length, 3);
  assert.deepEqual(legs.map((o) => /previous reply could not be read/.test(readFileSync(o.files.prompt, 'utf8'))), [false, true, true]);
});

test('ASTF-200 (BRD 17.4, real engine): a second reviewer that keeps answering with no artifact is asked three times, then the ticket parks with no review accepted (ASTF-215: never a Block)', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t);
  let now = Date.now(); w.deps.now = () => (now += 60_000);
  await w.run(() => Boolean(w.evidence()), 12);
  w.art('primary-original', unitPrimary(w.evidence()));
  await w.run(() => w.chain().some((r) => r.kind === 'original'), 12);
  w.art('primary-original', primaryReview(w.fx.candidate())); w.art('second-original', 'Looks good to me.');
  const r = await w.run((J, r) => Boolean(J.blocked['T-1']) || r?.out?.tickets?.['T-1']?.parked === 'second_opinion_unavailable', 40);
  assert.deepEqual([r.out.tickets['T-1']?.parked, w.J().blocked['T-1']], ['second_opinion_unavailable', undefined], JSON.stringify(w.J().blocked));
  assert.equal(w.launches().filter((l) => l.startsWith('second ')).length, 3);
  assert.equal(w.S().review_chain.length, 0, 'nothing was accepted without the second review');
});

test('ASTF-200 (real engine): an error envelope printed with exit 0 is a provider failure: paced past three attempts and never Blocked', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t);
  let now = Date.now(); w.deps.now = () => (now += 60 * 60_000);
  await w.run(() => Boolean(w.evidence()), 12);
  w.art('primary-original', { provider_error: 'usage limit reached' });
  const primaries = () => w.launches().filter((l) => l.startsWith('primary ')).length;
  await w.run(() => primaries() >= 5, 30);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
});

test('ASTF-200 (BRD 17.4, real engine): a reconciler that keeps answering with no artifact is asked three times, then the ticket parks (ASTF-215: never a Block)', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t);
  let now = Date.now(); w.deps.now = () => (now += 60_000);
  await w.run(() => Boolean(w.evidence()), 12);
  w.art('primary-original', stampedFail(w.evidence()).primary);
  w.art('reconcile-original', 'I agree with the finding.');
  const r = await w.run((J, r) => Boolean(J.blocked['T-1']) || r?.out?.tickets?.['T-1']?.parked === 'review_leg_unreadable', 30);
  assert.deepEqual([r.out.tickets['T-1']?.parked, w.J().blocked['T-1']], ['review_leg_unreadable', undefined], JSON.stringify(w.J().blocked));
  assert.equal(w.launches().filter((l) => l.startsWith('reconcile ')).length, 3);
});

const stampedFail = (id) => { const primary = primaryReview(id, { outcome: 'FAIL', findings: [{ id: 'F1', severity: 'major', path: 'src/a.txt' }], acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/a.txt' }] });
  return { primary, stamped: { ...primary, reviewer_identity: 'claude:claude-strong-x' } }; };
test('ASTF-137 e2e (real engine): a unit FAIL -> its finding-bound repair (drive) -> the targeted unit confirmation, all dispatched by the supervisor', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t, { 'repair-urx-u1-1': { write: { 'src/a.txt': 'fixed' } } });
  await w.run(() => Boolean(w.evidence()), 12);
  const ev = w.evidence();
  const fail = stampedFail(ev);
  w.art('primary-original', fail.primary);
  w.art('reconcile-original', { kind: 'original', review_execution: 'urx-u1-1', primary: fail.stamped, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', evidence: 'the reconciler\'s reason', distinct: true, approach: 'patch the writer' }] } });
  await w.run(() => w.chain().some((r) => r.kind === 'repair'), 24);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(w.chain().map((r) => [r.kind, r.outcome ?? null]), [['original', 'FAIL'], ['repair', null]], 'FAIL recorded by gate unit-review, then the unit repair carried out by drive');
  const repaired = w.evidence();
  assert.notEqual(repaired, ev, 'the unit was re-checked on the repaired work');
  w.art('primary-confirmation', { reviewer_identity: 'claude:claude-strong-x', candidate_id: repaired, checked_findings: ['F1'], outcome: 'PASS', evidence: 'F1 fixed' });
  await w.run(() => w.chain().some((r) => r.kind === 'confirmation'), 20);
  assert.deepEqual(w.chain().map((r) => [r.kind, r.outcome ?? null]), [['original', 'FAIL'], ['repair', null], ['confirmation', 'PASS']]);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.equal(Object.values(w.J().ops).filter((o) => /:uconfirmation\.u1\.primary:/.test(o.op_id)).length, 1, 'one confirmation leg');
  await w.run(() => true, 1);
});

test('ASTF-140 on ASTF-137 (real engine): a finding rejected by a UNIT review is re-assessed by the unit confirmation, which is told what the rejection rested on', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t, { 'repair-urx-u1-1': { write: { 'src/a.txt': 'fixed' } } });
  await w.run(() => Boolean(w.evidence()), 12);
  const primary = primaryReview(w.evidence(), { outcome: 'FAIL', findings: [{ id: 'F1', severity: 'major', path: 'src/a.txt' }, { id: 'F2', severity: 'minor', path: 'src/a.txt' }], acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/a.txt' }] });
  w.art('primary-original', primary);
  w.art('reconcile-original', { kind: 'original', review_execution: 'urx-u1-1', primary: w.stamp(primary), reconciliation: { dispositions: [
    { finding_id: 'F1', source: 'primary', disposition: 'fix', distinct: true, evidence: 'no earlier finding here', approach: 'patch the writer' },
    { finding_id: 'F2', source: 'primary', disposition: 'reject \u2014 factually wrong', evidence: 'the seed on line 1 already covers it' }] } });
  await w.run(() => w.chain().some((r) => r.kind === 'repair'), 24);
  w.art('primary-confirmation', { reviewer_identity: 'claude:claude-strong-x', candidate_id: w.evidence(), checked_findings: ['F1'], outcome: 'PASS', evidence: 'F1 fixed',
    revalidated_rejections: [{ finding_id: 'F2', source: 'primary', holds: true, evidence: 'the seed is unchanged' }] });
  await w.run(() => w.chain().some((r) => r.kind === 'confirmation'), 20);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(w.chain().map((r) => [r.kind, r.outcome ?? null]), [['original', 'FAIL'], ['repair', null], ['confirmation', 'PASS']]);
  assert.deepEqual(w.chain().at(-1).revalidated_rejections, [{ key: 'primary:F2', holds: true }]);
  const leg = Object.values(w.J().ops).find((o) => /:uconfirmation\.u1\.primary:/.test(o.op_id));
  assert.match(readFileSync(leg.files.prompt, 'utf8'), /"rested_on":"the seed on line 1 already covers it"/);
  assert.match(readFileSync(leg.files.prompt, 'utf8'), /"claim":\{"id":"F2","severity":"minor","path":"src\/a\.txt"\}/, 'what the rejected finding claimed');
  await w.run(() => true, 1);
});

// the unit's RCA -> remedy -> release, through the supervisor (a unit-only run: no review has frozen the work, so no generation is recorded)
async function unitRca(t) {
  const w = unitWave(t, { 'repair-urx-u1-1-2': { write: { 'src/a.txt': 'another fix' } }, 'repair-urx-u1-1': { write: { 'src/a.txt': 'fixed' } }, remedy: { write: { 'src/a.txt': 'the different approach' } }, halfway: { write: { 'src/a.txt': 'half of the remedy' }, exit: 1 } }); // halfway: writes, then the provider fails
  await w.run(() => Boolean(w.evidence()), 12);
  const ev = w.evidence(), fail = stampedFail(ev);
  w.art('primary-original', fail.primary);
  w.art('reconcile-original', { kind: 'original', review_execution: 'urx-u1-1', primary: fail.stamped, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', evidence: 'the reconciler\'s reason', distinct: true, approach: 'patch the writer' }] } });
  w.art('rca-rca', { cause: 'the writer patched the symptom: the fixture seeds stale data', evidence: ['urx-u1-1:F1 failed its unit review and its confirmation: the patch to the writer did not hold'],
    remedy: 'reseed the fixture where the value is produced instead of patching the writer', verification: 'the unit check passes after the reseed', paths: ['src/a.txt'], path: 'succession' });
  await w.run(() => w.chain().some((r) => r.kind === 'repair'), 24);
  w.art('primary-confirmation', { reviewer_identity: 'claude:claude-strong-x', candidate_id: w.evidence(), checked_findings: ['F1'], outcome: 'FAIL', evidence: 'F1 is still there' });
  await w.run(() => w.chain().filter((r) => r.kind === 'repair').length === 2, 24);
  assert.equal(w.S().repairs.some(r => r.kind === 'rca'), false, 'a second repair precedes RCA');
  const repaired = w.evidence();
  w.art('primary-confirmation', { reviewer_identity: 'claude:claude-strong-x', candidate_id: repaired, checked_findings: ['F1'], outcome: 'FAIL', evidence: 'F1 persists after two repairs' });
  await w.run((J) => Object.values(J.ops).some((o) => o.op === 'rcarec' && o.state === 'recorded'), 30);
  const remedy = w.S().repairs.find((r) => r.kind === 'rca');
  assert.ok(remedy, 'the engine holds the remedy repair: ' + JSON.stringify(w.S().repairs.map((r) => [r.id, r.kind, r.state])));
  return { w, ev, repaired, remedy };
}
test('ASTF-137 e2e (real engine): a unit whose confirmation failed -> RCA -> remedy -> the unit is released ONCE with no RETRY (no generation: nothing is frozen), the release review is told the RCA', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { w, repaired, remedy } = await unitRca(t);
  writeFileSync(remedy.promptFile, 'NODE=remedy\n');
  await w.run(() => w.S().repairs.find((r) => r.kind === 'rca')?.state === 'done' && Boolean(w.evidence()) && w.evidence() !== repaired, 30);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  w.art('primary-original', unitPrimary(w.evidence(), { rca_verdict: { remedy_carried_out: true, approach_changed: true, evidence: 'src/a.txt now holds the reseeded value; the formatter patch is gone' } }));
  await w.run(() => w.chain().some((r) => r.kind === 'original' && r.outcome === 'PASS'), 24);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(w.chain().map((r) => [r.kind, r.outcome ?? null]), [['original', 'FAIL'], ['repair', null], ['confirmation', 'FAIL'], ['repair', null], ['confirmation', 'FAIL'], ['retry', null], ['original', 'PASS']]);
  const retry = w.chain().find((r) => r.kind === 'retry');
  assert.deepEqual([retry.authorized_by, retry.rca_repair], ['factory:rca-remedy', remedy.id], 'released by the carried-out remedy, not by a RETRY');
  assert.equal(Object.values(w.J().ops).filter((o) => o.op === 'succeed').length, 0, 'no generation was recorded: nothing was frozen');
  const rel = Object.values(w.J().ops).find((o) => /:ureview\.u1\.primary:urx-u1-2\.e-/.test(o.op_id)); // the op generation binds the evidence the reviewer was shown
  assert.ok(readFileSync(rel.files.prompt, 'utf8').includes('reseed the fixture where the value is produced'), 'the release review is told what the RCA promised');
  assert.equal(Object.values(w.J().ops).filter((o) => o.op === 'rca').length, 1, 'one RCA');
  // the ticket is NOT parked by the unit's earlier terminal judgment: the final review follows and consumes the released unit's evidence
  const cand = w.fx.candidate();
  w.art('primary-original', primaryReview(cand)); w.art('second-original', secondOpinion(cand));
  w.art('reconcile-original', { kind: 'original', review_execution: 'rx-1', primary: w.stamp(primaryReview(cand)), second_opinion: { ...secondOpinion(cand), route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' }, reconciliation: { dispositions: [] } });
  await w.run(() => w.S().review_chain.some((r) => r.kind === 'original'), 24);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(w.S().review_chain.map((r) => [r.kind, r.outcome]), [['original', 'PASS']], 'the final review ran after the release');
  assert.deepEqual(w.S().review_chain[0].units_consumed, [{ unit: 'u1', evidence_id: w.evidence() }]);
  for (let i = 0; i < 3; i++) await (await w.fx.runModule('supervisor.mjs')).tick(w.o, w.deps);
  await w.run(() => true, 1);
  assert.equal(w.chain().filter((r) => r.kind === 'original').length, 2, 'a restart reviews nothing again');
});

test('ASTF-137 e2e (real engine): a remedy that FAILED after editing is recovered by a new RCA (the failure diagnosed on the strong tier, the partial work kept) and the unit is then released, with no owner decision', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { w, repaired, remedy } = await unitRca(t);
  writeFileSync(remedy.promptFile, 'NODE=halfway\n');
  // the second RCA agent will answer with a different remedy, once the first has failed
  w.art('rca-rca', { cause: 'the first remedy reseeded the wrong table and stopped halfway: the producer also needs its default fixed', evidence: ['urx-u1-1:F1 failed twice and the reseed remedy failed halfway after editing src/a.txt'],
    remedy: 'move the default into the producer and delete the consumer-side patching entirely', verification: 'the unit check passes with the default produced once', paths: ['src/a.txt'], path: 'succession' });
  await w.run(() => w.S().repairs.find((r) => r.id === remedy.id)?.state === 'failed', 30);
  const failed = w.S().repairs.find((r) => r.id === remedy.id);
  assert.deepEqual([failed.state, failed.edited, failed.changed], ['failed', true, ['src/a.txt']], 'the engine records that it failed after editing, and what it changed');
  assert.equal(readFileSync(join(w.fx.repo, 'src/a.txt'), 'utf8'), 'half of the remedy', 'the partial work is in the tree');
  await w.run(() => w.S().repairs.some((r) => r.kind === 'rca' && r.id !== remedy.id && r.state === 'pending'), 30);
  assert.equal(w.J().blocked['T-1'], undefined, 'no owner decision: ' + JSON.stringify(w.J().blocked));
  const second = w.S().repairs.find((r) => r.kind === 'rca' && r.id !== remedy.id);
  assert.equal(w.S().repairs.find((r) => r.id === remedy.id).state, 'cancelled', 'the failed remedy is superseded and kept as history');
  assert.equal(second.complexity, undefined, 'the remedy builder is not routed to the review tier (it could not review the result)');
  const rcas = Object.values(w.J().ops).filter((o) => o.op === 'rca');
  assert.equal(rcas.length, 2, 'a second RCA agent');
  assert.equal(rcas[1].requested?.model, 'claude-strong-x', 'the diagnosis of a repeat is escalated to the strong tier');
  const told = readFileSync(rcas[1].files.prompt, 'utf8');
  assert.ok(told.includes('FAILED') && told.includes('src/a.txt') && told.includes('keep what is valid'), 'the second RCA is told the failure and what the partial work changed');
  writeFileSync(second.promptFile, 'NODE=remedy\n');
  await w.run(() => w.S().repairs.find((r) => r.id === second.id)?.state === 'done' && Boolean(w.evidence()) && w.evidence() !== repaired, 30);
  w.art('primary-original', unitPrimary(w.evidence(), { rca_verdict: { remedy_carried_out: true, approach_changed: true, evidence: 'src/a.txt now holds the reseeded value; the formatter patch is gone' } }));
  await w.run(() => w.chain().some((r) => r.kind === 'original' && r.outcome === 'PASS'), 24);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(w.chain().map((r) => [r.kind, r.outcome ?? null]), [['original', 'FAIL'], ['repair', null], ['confirmation', 'FAIL'], ['repair', null], ['confirmation', 'FAIL'], ['retry', null], ['original', 'PASS']]);
  assert.equal(w.chain().find((r) => r.kind === 'retry').rca_repair, second.id, 'released by the second remedy');
  assert.equal(readFileSync(join(w.fx.repo, 'src/a.txt'), 'utf8'), 'the different approach');
  await w.run(() => true, 1);
});

test('ASTF-141 e2e (real engine): an unavailable diagnosis route falls back to the configured alternate, and the RCA is recorded once', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t, { 'repair-urx-u1-1-2': { write: { 'src/a.txt': 'another fix' } }, 'repair-urx-u1-1': { write: { 'src/a.txt': 'fixed' } } }, { modelMap: { strong: ['claude-strong-x', 'claude-strong-y'], inherit: 'claude-build-5' } });
  await w.run(() => Boolean(w.evidence()), 12);
  const fail = stampedFail(w.evidence());
  w.art('primary-original', fail.primary);
  w.art('reconcile-original', { kind: 'original', review_execution: 'urx-u1-1', primary: fail.stamped, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', evidence: 'the reconciler\'s reason', distinct: true, approach: 'patch the writer' }] } });
  w.art('rca-rca', { cause: 'the writer patched the symptom: the fixture seeds stale data', evidence: ['urx-u1-1:F1 failed its unit review and its confirmation: the patch to the writer did not hold'],
    remedy: 'reseed the fixture where the value is produced instead of patching the writer', verification: 'the unit check passes after the reseed', paths: ['src/a.txt'], path: 'succession' });
  await w.run(() => w.chain().some((r) => r.kind === 'repair'), 24);
  w.art('primary-confirmation', { reviewer_identity: 'claude:claude-strong-x', candidate_id: w.evidence(), checked_findings: ['F1'], outcome: 'FAIL', evidence: 'F1 is still there' });
  await w.run(() => w.chain().filter((r) => r.kind === 'repair').length === 2, 24);
  assert.equal(w.S().repairs.some(r => r.kind === 'rca'), false, 'a second repair precedes RCA');
  const repaired = w.evidence();
  w.art('primary-confirmation', { reviewer_identity: 'claude:claude-strong-x', candidate_id: repaired, checked_findings: ['F1'], outcome: 'FAIL', evidence: 'F1 persists after two repairs' });
  await w.run(() => w.chain().some((r) => r.kind === 'confirmation' && r.round === 2), 24);
  w.down('claude-strong-x');
  await w.run((J) => Object.values(J.ops).some((o) => o.op === 'rcarec' && o.state === 'recorded'), 30);
  assert.deepEqual(w.launches().filter((l) => l.startsWith('rca')), ['rca rca claude:claude-strong-x', 'rca rca claude:claude-strong-y']);
  assert.equal(w.S().repairs.filter((r) => r.kind === 'rca').length, 1, 'one remedy');
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  await w.run(() => true, 1);
});

test('ASTF-141 e2e (real engine): every writer route down -> the ticket waits (not stalled, not Blocked) and the run builds once the route is back', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t);
  let now = Date.now(); w.deps.now = () => now;
  writeFileSync(join(w.fx.root, 'down.json'), JSON.stringify(['claude-build-5']));
  const r = await w.run((J, x) => x.out.tickets['T-1']?.parked === 'route_unavailable', 12);
  assert.ok(r.out.tickets['T-1'].retry_after_ms > 0);
  assert.equal(w.J().blocked['T-1'], undefined);
  // the `run` entry keeps waiting on it: a cooling route is never reported as a stall
  let sleeps = 0; const sleep = async () => { if (++sleeps > 8) throw new Error('STILL_WAITING'); };
  const SUPERVISOR = await w.fx.runModule('supervisor.mjs');
  await assert.rejects(SUPERVISOR.run(w.o, { ...w.deps, sleep, runPaceMs: 0 }), /STILL_WAITING/);
  writeFileSync(join(w.fx.root, 'down.json'), '[]');
  now += 2 * 60 * 60 * 1000;
  w.fx.editState((S) => { for (const a of S.attempts) a.unavailable_at -= 60 * 60 * 1000; });
  await w.run(() => Boolean(w.evidence()), 12);
  assert.equal(readFileSync(join(w.fx.root, 'launches.log'), 'utf8').trim().split('\n').length, 2, 'one launch while down, one after');
  await w.run(() => true, 1);
});

test('ASTF-141 e2e (real engine): the builder of a risky unit takes the strong route that still leaves a cross-provider review pair', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t, {}, { riskLabels: ['shared-contract'], modelMap: { strong: ['claude-strong-x', { provider: 'codex', model: 'codex-b' }], inherit: 'claude-build-5' } }, { complexity: 'high' });
  const codex = join(w.fx.root, 'bin', 'codex');
  writeFileSync(codex, `#!/bin/sh\nif [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\ncat >/dev/null\nmkdir -p src && printf a1 > src/a.txt\necho '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'\n`);
  chmodSync(codex, 0o755);
  await w.run(() => Boolean(w.evidence()), 12);
  assert.deepEqual(w.S().builders.map((b) => b.identity), ['codex:codex-b'], 'building on claude-strong-x would have left no cross-provider pair');
});

test('ASTF-137 e2e (real engine): a RISKY unit is reviewed by the primary AND a second opinion on another provider (both dispatched by the supervisor, reconciled, gated by gate unit-review)', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t, {}, { riskLabels: ['shared-contract'] }); // a ticket-level label: the unit is risky without routing its builder to the review tier
  await w.run(() => Boolean(w.evidence()), 12);
  const id = w.evidence();
  const second = { ...secondOpinion(id), route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' };
  w.art('primary-original', unitPrimary(id)); w.art('second-original', secondOpinion(id));
  w.art('reconcile-original', { kind: 'original', review_execution: 'urx-u1-1', primary: w.stamp(unitPrimary(id)), second_opinion: second, reconciliation: { dispositions: [] } });
  await w.run(() => w.chain().some((r) => r.kind === 'original'), 24);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  const rec = w.chain()[0];
  assert.deepEqual([rec.kind, rec.outcome, rec.risky, rec.second_opinion_identity], ['original', 'PASS', true, 'codex:codex-strong-5'], 'the risky unit needed, and has, its second opinion');
  assert.equal(Object.values(w.J().ops).filter((o) => /:ureview\.u1\.second:/.test(o.op_id)).length, 1, 'one second-opinion leg');
  await w.run(() => true, 1);
});

test('ASTF-141: a node-risky unit built on the review tier with no second strong route is reported exhausted BEFORE any reviewer runs, naming the route', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t, {}, {}, { risk: ['shared-contract'] });
  const r = await w.run((J, r) => Boolean(J.blocked['T-1']) || r?.out?.tickets?.['T-1']?.parked === 'reviewer_is_builder', 12);
  assert.deepEqual([r.out.tickets['T-1']?.parked, w.J().blocked['T-1']], ['reviewer_is_builder', undefined]);
  assert.match(r.out.tickets['T-1'].reason, /claude:claude-strong-x: built this run/);
  assert.equal(Object.values(w.J().ops).filter((o) => /ureview/.test(o.op_id)).length, 0, 'no reviewer agent was launched');
});

test('ASTF-141 e2e (real engine): a HIGH-RISK node is built on one strong route and its unit AND final review run on the other, with a distinct second opinion', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t, {}, { modelMap: { strong: ['claude-strong-x', 'claude-strong-y'], inherit: 'claude-build-5' } }, { risk: ['shared-contract'] });
  await w.run(() => Boolean(w.evidence()), 12);
  assert.deepEqual(w.S().builders.map((b) => b.identity), ['claude:claude-strong-x'], 'the risky builder keeps the strong tier');
  const second = (id) => ({ ...secondOpinion(id), route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' });
  const id = w.evidence();
  w.art('primary-original', unitPrimary(id)); w.art('second-original', secondOpinion(id));
  await w.run(() => w.chain().some((r) => r.kind === 'original'), 24);
  const cand = w.fx.candidate();
  w.art('primary-original', primaryReview(cand)); w.art('second-original', secondOpinion(cand));
  await w.run(() => w.S().review_chain.some((r) => r.kind === 'original'), 24);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(w.chain().map((r) => [r.outcome, r.reviewer_identity, r.second_opinion_identity]), [['PASS', 'claude:claude-strong-y', 'codex:codex-strong-5']]);
  assert.deepEqual(w.S().review_chain.map((r) => [r.outcome, r.reviewer_identity]), [['PASS', 'claude:claude-strong-y']]);
  assert.deepEqual(w.launches().sort(), ['primary original claude:claude-strong-y', 'primary original claude:claude-strong-y', 'second original codex:codex-strong-5', 'second original codex:codex-strong-5'], 'no builder reviewed, and nothing launched twice');
  await w.run(() => true, 1);
});

test('ASTF-141 e2e (real engine): an unavailable preferred reviewer falls back to the configured alternate; with every route down the review waits (no Block) and resumes on the preferred one, with no duplicate effect', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = unitWave(t, {}, { modelMap: { strong: ['claude-strong-x', 'claude-strong-y'], inherit: 'claude-build-5' } });
  let now = Date.now(); w.deps.now = () => now;
  await w.run(() => Boolean(w.evidence()), 12);
  const id = w.evidence();
  w.down('claude-strong-x', 'claude-strong-y');
  w.art('primary-original', unitPrimary(id));
  await w.run((J, r) => r.out.tickets['T-1']?.parked === 'provider_failed', 12);
  assert.deepEqual(w.launches(), ['primary original claude:claude-strong-x', 'primary original claude:claude-strong-y'], 'preferred, then the alternate, then wait');
  await w.run(() => true, 1);
  assert.equal(w.launches().length, 2, 'no launch while every route cools');
  assert.equal(w.J().blocked['T-1'], undefined);
  w.down(); now += 3 * 60 * 1000; // the provider is back
  await w.run(() => w.chain().some((r) => r.kind === 'original'), 12);
  assert.deepEqual(w.launches().slice(2), ['primary original claude:claude-strong-x'], 'the preferred route is used again');
  assert.deepEqual(w.chain().map((r) => [r.kind, r.outcome]), [['original', 'PASS']]);
  await w.run(() => true, 1);
});

test('ASTF-137: a long ticket and unit name never exceed a file name limit (the journal keeps the full op id)', () => {
  const id = `r${'x'.repeat(100)}:T-${'k'.repeat(98)}:ureview.${'u'.repeat(64)}.primary:urx-${'u'.repeat(64)}-1@${'e'.repeat(40)}`;
  const f = opFiles('/d', id);
  for (const [k, v] of Object.entries(f)) assert.ok(Buffer.byteLength(v.split('/').pop()) <= 200, `${k} ${v.length}`);
  // and the journal's own id bound holds for a 64-character unit: the evidence binding is hashed into the generation
  const u = 'u'.repeat(64);
  assert.doesNotThrow(() => opId('r0123456789ab', 'T-1', `uconfirmation.${u}.primary`, `urx-${u}-12.e-0123456789.r3`));
  assert.notEqual(opFiles('/d', id + 'x').out, f.out, 'distinct ids keep distinct files');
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

// ------------------------------------------------------------------------------------------------- ASTF-148: progress, not time

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const driveOps = (dir, key) => Object.values(journal(dir).ops).filter((o) => o.ticket === key && o.op === 'drive');
const driveCount = (dir, key) => count(dir, (e) => e.kind === 'drive' && e.ticket === key);
const killAll = (dir) => { for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } };
/** Tick `n` times, `step` ms apart on the injected clock (an observation gap over half the window restarts it). */
async function silentTicks(dir, clock, over, n, step) { for (let i = 0; i < n; i++) { clock.now += step; await tick(opts(dir), worldDeps(dir, over)); } }
test('ASTF-215 (D10): a hung drive whose every signal stays silent far past the old quiet window is never signalled or relaunched, never Blocked; an independent ticket ships meanwhile', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', behaviour: { drive: 'hang' } }, { key: 'B' }], { slots: 2 });
  t.after(() => killAll(dir));
  const clock = { now: 5_000_000 };
  const over = { now: () => clock.now, stallQuietMs: 60_000, groupCpu: () => '1:0.01', fingerprint: () => 'fp' };
  for (let i = 0; i < 20 && !journal(dir)?.ship_ready?.B; i++) { await tick(opts(dir), worldDeps(dir, over)); await sleepMs(150); }
  assert.ok(journal(dir).ship_ready.B, 'the independent ticket shipped while A hangs');
  await waitFor(() => driveCount(dir, 'A') === 1, 'A drive started');
  const [a1] = driveOps(dir, 'A');
  await silentTicks(dir, clock, over, 12, 25_000); // five times the old window, every signal flat
  assert.ok(alive(a1.pgid), 'a silent drive is never signalled');
  assert.equal(journal(dir).ops[a1.op_id].state, 'acted', 'still the same live op');
  assert.equal(driveCount(dir, 'A'), 1, 'never relaunched beside it');
  assert.equal(journal(dir).blocked.A, undefined, 'never a Block');
  assert.ok(!a1.argv.includes('--after-stall'), 'no stall declaration exists any more');
});

test('ASTF-148: a drive that makes progress (CPU time, or an owned path) is never cancelled, however long; an unidentifiable group is never signalled whatever its silence', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', behaviour: { drive: 'hang' } }]);
  t.after(() => killAll(dir));
  const clock = { now: 5_000_000 };
  let cpu = 0, fp = 0;
  const over = (x) => ({ now: () => clock.now, stallQuietMs: 60_000, fingerprint: () => `fp${fp}`, ...x });
  await tick(opts(dir), worldDeps(dir, over({ groupCpu: () => '1:0.01' })));
  await waitFor(() => driveCount(dir, 'A') === 1, 'drive started');
  const [a1] = driveOps(dir, 'A');
  await silentTicks(dir, clock, over({ groupCpu: () => `1:0.${String(++cpu).padStart(2, '0')}` }), 6, 25_000); // CPU moves, for 2.5x the window
  const moving = [];
  for (let i = 0; i < 6; i++) { clock.now += 25_000; fp++; await tick(opts(dir), worldDeps(dir, over({ groupCpu: () => '1:0.99' }))); moving.push(alive(a1.pgid)); } // an owned path moves
  await silentTicks(dir, clock, over({ groupCpu: () => null }), 6, 25_000); // an unreadable signal
  assert.ok(alive(a1.pgid), 'progress or an unreadable signal is never a stall');
  assert.equal(journal(dir).ops[a1.op_id].state, 'acted');
  const J = journal(dir); J.ops[a1.op_id].leader_start = 'not the recorded leader'; writeFileSync(journalFile(dir), JSON.stringify(J)); // no longer attributable
  await silentTicks(dir, clock, over({ groupCpu: () => '1:0.99' }), 6, 25_000);
  assert.ok(alive(a1.pgid), 'a group whose identity cannot be verified is never signalled');
});

test('ASTF-148: the REAL CPU signal of a live durable launch is flat while its work is silent (the launcher\'s own sampler is not progress), so a hung drive is detectable', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', behaviour: { drive: 'hang' } }]);
  t.after(() => killAll(dir));
  await tick(opts(dir), worldDeps(dir));
  await waitFor(() => driveCount(dir, 'A') === 1, 'drive started');
  const [a1] = driveOps(dir, 'A');
  const { groupCpu } = await import('./engine-quiesce.mjs');
  // freshly started node processes burn real CPU for a while (much longer on a loaded runner): that IS progress. Wait until the tree is quiet
  // (two equal readings in a row), then require it to stay flat across several launcher sampler periods
  let prev;
  await waitFor(() => { const r = groupCpu(a1.pgid); const flat = r !== null && r === prev; prev = r; return flat; }, 'the started group went CPU-quiet', { every: 1100 });
  const readings = new Set();
  for (let i = 0; i < 4; i++) { readings.add(groupCpu(a1.pgid)); await sleepMs(1100); } // several launcher sampler periods
  assert.equal(readings.size, 1, `flat while silent: ${[...readings].join(' | ')}`);
  assert.notEqual([...readings][0], null);
});

test('ASTF-215 (D10): a silent wrapped drive and the detached group it started both keep running; a silent review leg too, never failed or Blocked', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', behaviour: { drive: 'hang_detached' } }, { key: 'T1', phase: 'review_owed', behaviour: { slow: { primary: 'hang' } } }], { slots: 2 });
  const detachedPid = () => { try { return Number(readFileSync(join(dir, 'detached-A.pid'), 'utf8')); } catch { return null; } };
  t.after(() => { killAll(dir); try { process.kill(detachedPid(), 'SIGKILL'); } catch { /* gone */ } });
  const clock = { now: 5_000_000 };
  const over = { now: () => clock.now, stallQuietMs: 60_000, groupCpu: () => '1:0.01', fingerprint: () => 'fp' };
  await tick(opts(dir), worldDeps(dir, over));
  await waitFor(() => existsSync(join(dir, 'detached-A.pid')), 'detached child started');
  await waitFor(() => count(dir, (e) => e.kind === 'agent' && e.leg === 'primary') >= 1, 'primary leg started');
  const [a1] = driveOps(dir, 'A');
  const o1 = Object.values(journal(dir).ops).find((o) => o.spec_kind === 'agent' && /primary/.test(o.op_id));
  await silentTicks(dir, clock, over, 12, 25_000);
  assert.ok(alive(a1.pgid) && alive(detachedPid()), 'the drive and its detached group are never signalled');
  assert.ok(alive(o1.pgid), 'the review leg is never signalled');
  assert.equal(journal(dir).ops[o1.op_id].state, 'acted', 'never recorded failed for silence');
  assert.equal(journal(dir).blocked.T1, undefined);
});

test('ASTF-148: a ticket whose worktree is gone while its ops are unsettled parks alone (version_unknown); its op is left untouched and independent tickets continue', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', behaviour: { drive: 'hang' } }, { key: 'B' }], { slots: 2 });
  await tick(opts(dir), worldDeps(dir));
  await waitFor(() => driveCount(dir, 'A') === 1, 'A drive started');
  const [a1] = driveOps(dir, 'A');
  t.after(() => { try { process.kill(-a1.pgid, 'SIGKILL'); } catch { /* gone */ } });
  rmSync(join(dir, 'wt', 'A'), { recursive: true, force: true });
  let out;
  for (let i = 0; i < 20 && !journal(dir)?.ship_ready?.B; i++) { out = (await tick(opts(dir), worldDeps(dir))).out; await sleepMs(150); }
  assert.equal(out.outcome, 'ticked', 'the tick is not refused as a whole');
  assert.deepEqual(out.version_unknown, ['A']);
  assert.equal(out.tickets.A.parked, 'version_unknown');
  assert.ok(journal(dir).ship_ready.B, 'the independent ticket shipped');
  assert.ok(alive(a1.pgid), 'the unattributable ticket\'s live op is left exactly as it was');
  assert.equal(journal(dir).ops[a1.op_id].state, 'acted');
  assert.equal(journal(dir).blocked.A, undefined);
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

test('production sweep: with no injected clock the real clock measures each live op and nothing is signalled', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'hang' } }]);
  await tick(opts(dir), worldDeps(dir, { armClock: undefined }));
  const s = await sweep(opts(dir), worldDeps(dir, { sweepClock: undefined }));
  assert.equal(s.out.measurement, 'measured');
  const seen = Object.values(s.out.ops);
  assert.equal(seen.length, 1);
  assert.equal(typeof seen[0].charged_ms, 'number');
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

// ASTF-185: the ticket's declared exclusive resources are claimed by its heavy engine commands (real host-admit, real claim store)
const driveOf = (dir, key) => Object.values(journal(dir).ops).filter((o) => o.ticket === key && o.op === 'drive');
const envelopeOf = (o) => (existsSync(o.files.envelope) ? JSON.parse(readFileSync(o.files.envelope, 'utf8')) : null);
/** The op ended as the settle pass counts it: its envelope is written and its launcher leader is gone (D10). */
const ended = (dir, o) => { const x = journal(dir).ops[o.op_id]; return Boolean(envelopeOf(x) && x.pid && !leaderAlive(x.pid)); };
const seedHolder = async (dir, resource) => { // a live foreign writer of `resource` (this test process: never reclaimable while it runs)
  const { claim } = await import('./host-claims.mjs');
  const c = await claim({ dir: join(dir, 'host-resources'), opId: 'foreign-writer', cls: 'heavy', resources: [{ resource, mode: 'W' }] });
  assert.equal(c.admit, true, JSON.stringify(c));
};

test('ASTF-185: a second ticket writing the same declared resource waits (exit 75, held_resource, nothing ran) while a ticket on another resource proceeds', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', resources: ['db:integration'], behaviour: { drive: 'hang' } }, { key: 'B', resources: ['db:integration'], behaviour: { drive: 'hang' } },
    { key: 'C', resources: ['db:other'] }]);
  await tick(opts(dir), worldDeps(dir));
  // A and B race for db:integration: exactly one wins (and hangs holding it), the other is held before its command starts
  const [a, b] = [driveOf(dir, 'A')[0], driveOf(dir, 'B')[0]];
  const loser = await waitFor(() => [a, b].find((o) => ended(dir, o)), 'the held drive ended');
  const winner = loser === a ? b : a;
  await waitFor(() => ended(dir, driveOf(dir, 'C')[0]), 'C drive ended');
  await waitFor(() => effects(dir).some((e) => e.kind === 'drive' && e.ticket === winner.ticket), 'the winner runs');
  assert.equal(envelopeOf(loser).exit_code, 75, 'host-admit held it: ADMISSION_HELD_EXIT');
  await tick(opts(dir), worldDeps(dir));
  const J = journal(dir);
  assert.deepEqual([J.ops[loser.op_id].result.outcome, J.ops[loser.op_id].result.cause], ['held', 'held_resource'], JSON.stringify(J.ops[loser.op_id].result));
  assert.equal(effects(dir).filter((e) => e.kind === 'drive' && e.ticket === loser.ticket).length, 0, 'nothing of the held ticket ran');
  assert.equal(J.ops[winner.op_id].result, undefined, 'the writer still runs, holding the resource');
  assert.equal(J.ops[driveOf(dir, 'C')[0].op_id].result.outcome, 'ran', 'a ticket on a different resource proceeds');
  assert.deepEqual(J.blocked, {}, 'a resource hold is never a Block');
});

test('ASTF-185: only heavy engine commands claim the declared resources: a light review collect is never held behind another writer', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'R', phase: 'review_owed', resources: ['db:integration'] }]);
  await seedHolder(dir, 'db:integration');
  const J = await settleAll(dir);
  const ops = Object.values(J.ops).filter((o) => o.ticket === 'R');
  assert.equal(ops.find((o) => o.op === 'review')?.result?.outcome, 'collected', 'the light `gate review` collect ran while the resource is held');
  const ship = ops.filter((o) => o.op === 'gate.ship-ready');
  assert.ok(ship.length && ship.every((o) => o.result?.outcome === 'held' && o.result.cause === 'held_resource'), JSON.stringify(ship.map((o) => o.result)));
  assert.equal(effects(dir).filter((e) => e.kind === 'gate ship-ready').length, 0, 'the heavy gate waits for the resource');
});

test('ASTF-185: after a restart the relaunched heavy command still claims the ticket\'s declared resources', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'X', resources: ['db:integration'] }]);
  await seedHolder(dir, 'db:integration');
  const r = child(dir, 'tick', 'after-receipt:1 kill'); // the session dies after the receipt, before anything was launched
  assert.equal(r.signal, 'SIGKILL', r.stderr);
  const [o] = driveOf(dir, 'X');
  assert.deepEqual([o.state, o.pid ?? null], ['intent', null], 'nothing was launched before the restart');
  await tick(opts(dir), worldDeps(dir)); // the restarted supervisor launches the op through the manifest's resources
  await waitFor(() => ended(dir, driveOf(dir, 'X')[0]), 'the relaunched drive ended');
  await tick(opts(dir), worldDeps(dir));
  assert.deepEqual([journal(dir).ops[o.op_id].result.outcome, journal(dir).ops[o.op_id].result.cause], ['held', 'held_resource']);
  assert.equal(effects(dir).filter((e) => e.kind === 'drive').length, 0, 'nothing ran while the foreign writer holds the resource');
});

test('ASTF-185: a legacy hold with no recorded cause is rechecked once at once through the claim store; a fresh resource hold keeps its normal pacing', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'L', resources: ['db:integration'] }]);
  await seedHolder(dir, 'db:integration');
  let now = 1e12;
  const over = { now: () => now };
  const step = async () => { await tick(opts(dir), worldDeps(dir, over)); await waitLive(dir); };
  await step(); await step(); // s1 launched, held by the claim store, recorded
  const [s1] = driveOf(dir, 'L');
  assert.deepEqual([s1.result.outcome, s1.result.cause], ['held', 'held_resource']);
  // a pre-upgrade journal: the same hold recorded without its cause (as every exit 75 was before ASTF-185)
  const J0 = journal(dir); delete J0.ops[s1.op_id].result.cause; writeFileSync(journalFile(dir), JSON.stringify(J0));
  const r = await tick(opts(dir), worldDeps(dir, over)); await waitLive(dir); // at the same instant: no backoff
  assert.ok(r.out.tickets.L?.launched, `the legacy hold is rechecked now: ${JSON.stringify(r.out.tickets.L)}`);
  await tick(opts(dir), worldDeps(dir, over)); await waitLive(dir);
  const drives = driveOf(dir, 'L');
  assert.deepEqual(drives.map((o) => [o.gen, o.result?.outcome, o.result?.cause]), [['s1', 'held', undefined], ['s1.r1', 'held', 'held_resource']], 'the recheck records its cause');
  // the recheck's fresh hold is paced from its first attempt (the legacy hold is not counted), and only once: no further launch
  for (let i = 0; i < 2; i++) {
    const p = await tick(opts(dir), worldDeps(dir, over));
    assert.deepEqual([p.out.tickets.L?.held, p.out.tickets.L?.attempts, p.out.tickets.L?.retry_after_ms], ['admission', 1, SUP.HOLD_RETRY_BASE_MS], JSON.stringify(p.out.tickets.L));
  }
  assert.equal(driveOf(dir, 'L').length, 2, 'rechecked once, then paced');
  now += SUP.HOLD_RETRY_BASE_MS;
  assert.ok((await tick(opts(dir), worldDeps(dir, over))).out.tickets.L?.launched, 'the paced retry launches when its wait is over');
  await waitLive(dir);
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
  const dryU = installPlan({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal'), home, remove: true }, worldDeps(dir));
  assert.match(dryU.out.note, /^nothing was removed/, 'a dry uninstall says so');
  const u = installPlan({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal'), home, remove: true, write: true }, worldDeps(dir));
  assert.match(u.out.note, /^the two plists were removed[^]*launchctl was not run/, 'the note says what uninstall did (never "nothing was written")');
  assert.deepEqual(readdirSync(join(home, 'Library', 'LaunchAgents')), ['other.plist'], 'uninstall removes only its own two labels');
  assert.ok(plistXml({ waveId: 'W', job: 'tick', manifestPath: '/m', stateDir: '/s', home: '/h', workdir: '/w' }).includes('<string>/m</string>'));
});

// ------------------------------------------------------------------------------------------------- ASTF-143: agreed task slots

/** Tasks really in flight, from the journal (written before any release, so never racing a detached child's log): tickets with a
 * launched op that are not done (ship-ready record) or Blocked, and not reported failed unless a process group of theirs still lives. */
const inFlight = (dir) => {
  const J = journal(dir) ?? { ops: {}, ship_ready: {}, blocked: {} };
  const failed = (k) => existsSync(join(dir, `ticket-state-${k}.json`));
  const ops = Object.values(J.ops).filter((o) => o.pid);
  return [...new Set(ops.map((o) => o.ticket))].filter((k) => !J.ship_ready[k] && !J.blocked[k]
    && (!failed(k) || ops.some((o) => o.ticket === k && o.pgid && alive(o.pgid)))).sort();
};
const setTicketState = (dir, key, st) => writeFileSync(join(dir, `ticket-state-${key}.json`), JSON.stringify(st));
const idleExcept = (dir, keep = []) => waitFor(() => Object.values(journal(dir).ops).every((o) => keep.includes(o.ticket) || !o.pgid || !alive(o.pgid)), 'idle');

// Each scenario takes the supervisor's tick, so the same assertions run against source mutants of its slot loop (below).
const SLOT = {
  async refill(t, tk) {
    const dir = world(t, [{ key: 'A', wave: 'W1', behaviour: { drive: 'hang' } }, { key: 'B', wave: 'W1' }, { key: 'C', wave: 'W2' }, { key: 'D', wave: 'W2' }], { slots: 2 });
    const first = await tk(opts(dir), worldDeps(dir));
    assert.deepEqual(inFlight(dir), ['A', 'B'], 'two slots: exactly two tasks start');
    assert.deepEqual(first.out.held, { C: 'held_slot', D: 'held_slot' });
    assert.deepEqual([first.out.slots.agreed, first.out.slots.held_by], [2, ['A', 'B']]);
    // `running`: the entries whose work runs now (B's quick drive may already have ended; hanging A certainly runs)
    assert.ok(first.out.slots.running.includes('A') && first.out.slots.running.every((k) => first.out.slots.held_by.includes(k)), JSON.stringify(first.out.slots));
    let peak = 0, freed = false;
    for (let i = 0; i < 60 && !journal(dir).ship_ready.C; i++) {
      await idleExcept(dir, ['A']);
      const r = await tk(opts(dir), worldDeps(dir));
      peak = Math.max(peak, inFlight(dir).length, r.out.slots.held_by.length);
      if (!freed && journal(dir).ship_ready.B) {
        freed = true;
        assert.ok(r.out.tickets.C?.launched, `the tick that records B ship-ready refills its slot with C: ${JSON.stringify(r.out.tickets)}`);
        assert.equal(Object.values(journal(dir).ops).filter((o) => o.ticket === 'D').length, 0, 'one freed slot, one successor');
      }
    }
    assert.ok(freed && journal(dir).ship_ready.C, 'B and then C finished while slow A kept its slot');
    assert.equal(peak, 2, 'never more tasks in flight than the agreed slots');
    assert.equal(Object.values(journal(dir).ops).filter((o) => o.ticket === 'A' && o.op === 'drive').length, 1, 'A was never re-run or displaced');
  },
  async owns(t, tk) {
    // X and Y own src/x and src/x/y.txt (a conflict by containment); P is at an owner stop (parked, launches nothing); Z is independent
    const dir = world(t, [{ key: 'P', phase: 'owner_stop' }, { key: 'X', owns: ['src/x'], behaviour: { drive: 'hang' } }, { key: 'Y', owns: ['src/x/y.txt'] }, { key: 'Z', behaviour: { drive: 'hang' } }], { slots: 2 });
    const r = await tk(opts(dir), worldDeps(dir));
    assert.deepEqual(inFlight(dir), ['X', 'Z'], 'P parked without launching, so its place went to Z in the same tick');
    assert.equal(r.out.held?.Y, 'held_reservation', JSON.stringify(r.out));
    const before = Object.keys(journal(dir).ops).length;
    for (let i = 0; i < 2; i++) await tk(opts(dir), worldDeps(dir)); // repeated ticks: nothing new starts, nothing re-runs
    assert.equal(Object.keys(journal(dir).ops).length, before);
    // X's engine reports a failure while its drive still runs: its place and src/x stay taken until that work is gone
    setTicketState(dir, 'X', { state: 'failed', reason: 'node_failed' });
    const r2 = await tk(opts(dir), worldDeps(dir));
    assert.equal(r2.out.held?.Y, 'held_reservation', `running work of a failed ticket keeps its ownership: ${JSON.stringify(r2.out)}`);
    const x = Object.values(journal(dir).ops).find((o) => o.ticket === 'X');
    process.kill(-x.pgid, 'SIGKILL');
    await waitFor(() => !alive(x.pgid), 'X gone');
    const r3 = await tk(opts(dir), worldDeps(dir));
    assert.ok(r3.out.tickets.Y?.launched, JSON.stringify(r3.out.tickets));
    assert.deepEqual(inFlight(dir), ['Y', 'Z']);
  },
  async held(t, tk) {
    // A's first drive is held by the host claim store (exit 75, nothing ran) on every attempt: its backoff never takes B's slot
    const dir = world(t, [{ key: 'A', behaviour: { drive: 'held' } }, { key: 'B', behaviour: { drive: 'hang' } }], { slots: 1 });
    await tk(opts(dir), worldDeps(dir));
    assert.deepEqual(inFlight(dir), ['A'], 'one slot: A alone starts');
    await idleExcept(dir);
    let r;
    for (let i = 0; i < 3 && !Object.values(journal(dir).ops).some((o) => o.ticket === 'B'); i++) { r = await tk(opts(dir), worldDeps(dir)); await idleExcept(dir, ['B']); }
    assert.ok(Object.values(journal(dir).ops).some((o) => o.ticket === 'B' && o.pid), `B started while A waits out its hold: ${JSON.stringify(r?.out)}`);
    assert.deepEqual(journal(dir).slots.map((e) => e.id), ['B']);
  },
  async publish(t, tk) {
    // A's engine reports SHIP_READY but names a settle drive; B's drive holds the only slot: the publication pass never launches it
    const dir = world(t, [{ key: 'A', phase: 'accept_unknown' }, { key: 'B', behaviour: { drive: 'hang' } }], { slots: 1, publication: 'pull_request' });
    setTicketState(dir, 'A', { state: 'ship_ready', reason: 'ship_ready' });
    const r = await tk(opts(dir), worldDeps(dir));
    assert.ok(r.out.tickets.B?.launched, JSON.stringify(r.out.tickets));
    assert.deepEqual(r.out.tickets.A, { held: 'held_slot' }, 'task work of a done ticket waits for a slot like any other');
    assert.equal(Object.values(journal(dir).ops).filter((o) => o.ticket === 'A').length, 0);
    const b = Object.values(journal(dir).ops).find((o) => o.ticket === 'B');
    process.kill(-b.pgid, 'SIGKILL'); await waitFor(() => !alive(b.pgid), 'B gone');
    setTicketState(dir, 'B', { state: 'failed', reason: 'node_failed' });
    const r2 = await tk(opts(dir), worldDeps(dir));
    assert.ok(r2.out.tickets.A?.launched, `the freed slot takes A's settle drive: ${JSON.stringify(r2.out.tickets)}`);
  },
  async adopted(t, tk) {
  const dir = world(t, [{ key: 'A', owns: ['src'] }, { key: 'B', owns: ['src/b'] }, { key: 'C' }], { slots: 3 });
  setTicketState(dir, 'B', { state: 'waiting_owner', reason: 'owner_stop' });
  setTicketState(dir, 'C', { state: 'waiting_owner', reason: 'owner_stop' });
  await tk(opts(dir), worldDeps(dir));
  assert.deepEqual(inFlight(dir), ['A']); await idleExcept(dir);
  // B's run was started outside the supervisor and the engine reports it running; A (reserved, between ops) must not continue on src
  setTicketState(dir, 'B', { state: 'running', reason: 'work_live' });
  const r = await tk(opts(dir), worldDeps(dir));
  assert.deepEqual(r.out.tickets.A, { held: 'held_reservation' }, JSON.stringify(r.out));
  assert.equal(Object.values(journal(dir).ops).filter((o) => o.ticket === 'A').length, 1, 'A launched nothing new');
  // C's engine reports no running node but a live proof attempt (attempts_live): it occupies a slot like any running work
  setTicketState(dir, 'B', { state: 'waiting_owner', reason: 'owner_stop' });
  setTicketState(dir, 'C', { state: 'pending', reason: 'resumable', attempts_live: true });
  const r2 = await tk(opts(dir), worldDeps(dir));
  assert.ok(r2.out.slots.held_by.includes('C'), JSON.stringify(r2.out.slots));
},
  async overcap(t, tk) {
    // one slot, A reserved between ops, B started outside the supervisor and running on disjoint paths: A waits (B drains first)
    const dir = world(t, [{ key: 'A', owns: ['a'] }, { key: 'B', owns: ['b'] }], { slots: 1 });
    setTicketState(dir, 'B', { state: 'waiting_owner', reason: 'owner_stop' });
    await tk(opts(dir), worldDeps(dir)); await idleExcept(dir);
    setTicketState(dir, 'B', { state: 'running', reason: 'work_live' });
    const opsA = Object.values(journal(dir).ops).filter((o) => o.ticket === 'A').length;
    const r = await tk(opts(dir), worldDeps(dir));
    // the adopted run takes the only slot (running work cannot be undone); A's idle entry above the agreed number is trimmed, and A
    // waits for a free slot like any ready ticket
    assert.deepEqual([r.out.held?.A, r.out.tickets.A, r.out.slots.held_by], ['held_slot', undefined, ['B']], `a reserved ticket never continues past the agreed number: ${JSON.stringify(r.out)}`);
    assert.equal(Object.values(journal(dir).ops).filter((o) => o.ticket === 'A').length, opsA, 'A launched nothing beside the adopted run');
    // two idle reserved holders with overlapping paths never wait on each other: the first in order continues
    const dir2 = world(t, [{ key: 'X', owns: ['src'], behaviour: { slow: { primary: 'hang' } } }, { key: 'Y', owns: ['src/y'] }], { slots: 2 });
    setTicketState(dir2, 'Y', { state: 'waiting_owner', reason: 'owner_stop' });
    await tk(opts(dir2), worldDeps(dir2)); await idleExcept(dir2); // X admitted and dispatched
    setTicketState(dir2, 'X', { state: 'waiting_owner', reason: 'owner_stop' });
    rmSync(join(dir2, 'ticket-state-Y.json'));
    await tk(opts(dir2), worldDeps(dir2)); await idleExcept(dir2); // X paused (released); Y admitted and dispatched
    setTicketState(dir2, 'X', { state: 'running', reason: 'work_live' }); // X resumed outside the supervisor: reserved while it runs
    await tk(opts(dir2), worldDeps(dir2)); await idleExcept(dir2);
    assert.deepEqual(journal(dir2).slots.map((e) => e.id).sort(), ['X', 'Y']);
    rmSync(join(dir2, 'ticket-state-X.json')); // X idle again: both reserved, both between ops, paths overlapping
    const before = Object.keys(journal(dir2).ops).length, opsOf2 = (k) => Object.values(journal(dir2).ops).filter((o) => o.ticket === k).length;
    const beforeY = opsOf2('Y');
    const r2 = await tk(opts(dir2), worldDeps(dir2));
    assert.ok(Object.keys(journal(dir2).ops).length > before && r2.out.tickets.X?.dispatched, `idle overlapping holders never deadlock: the first in order continues: ${JSON.stringify(r2.out.tickets)}`);
    // X's review legs launched in this very tick run on src: Y (src/y) waits for them, never launching beside them
    assert.deepEqual([r2.out.tickets.Y, opsOf2('Y')], [{ held: 'held_reservation' }, beforeY], `and they never launch together: ${JSON.stringify(r2.out.tickets)}`);
  },
  async shipReady(t, tk) {
    // no publication: the engine's SHIP_READY hands the ticket to the owner and releases its slot; an independent ticket of another
    // wave label takes it in the same tick
    const dir = world(t, [{ key: 'A', wave: 'W1' }, { key: 'B', wave: 'W2', behaviour: { drive: 'hang' } }], { slots: 1 });
    const r1 = await tk(opts(dir), worldDeps(dir));
    assert.deepEqual([inFlight(dir), r1.out.held], [['A'], { B: 'held_slot' }]);
    await idleExcept(dir);
    setTicketState(dir, 'A', { state: 'ship_ready', reason: 'ship_ready' });
    const r2 = await tk(opts(dir), worldDeps(dir));
    assert.ok(r2.out.tickets.B?.launched, `A's SHIP_READY freed the only slot for B in the same tick: ${JSON.stringify(r2.out)}`);
    assert.deepEqual(r2.out.slots.held_by, ['B']);
  },
  async blocked(t, tk) {
    // a holder Blocked in this tick frees its slot in the same tick (its Block is read before the next admission round)
    const dir = world(t, [{ key: 'A', wave: 'W1' }, { key: 'B', wave: 'W2', behaviour: { drive: 'hang' } }], { slots: 1 });
    await tk(opts(dir), worldDeps(dir));
    assert.deepEqual(inFlight(dir), ['A']);
    await idleExcept(dir);
    // its review stop's corrective deviation is refused (a protected path): Blocked (ASTF-216: no owner RETRY is asked any more)
    writeState(dir, 'A', { ...readState(dir, 'A'), phase: 'terminal', review_chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'FAIL', overflow: true }] });
    const r = await tk(opts(dir), worldDeps(dir, { deviate: async () => { throw Object.assign(new Error('protected'), { code: 'deviation_path_protected' }); } }));
    assert.equal(journal(dir).blocked.A?.code, 'deviation_path_protected');
    assert.ok(r.out.tickets.B?.launched, `A's Block freed the only slot for B in the same tick: ${JSON.stringify(r.out)}`);
    assert.deepEqual(r.out.slots.held_by, ['B']);
  },
  async publishGate(t, tk) {
    // a publishing wave: A's engine reports SHIP_READY (owner_publish) while B holds the only slot; the publication pass never
    // publishes A beside it, whether B's work runs or B sits idle in its slot behind an unreadable status
    const dir = world(t, [{ key: 'A', phase: 'published' }, { key: 'B' }], { slots: 1, publication: 'pull_request' });
    setTicketState(dir, 'A', { state: 'ship_ready', reason: 'ship_ready' });
    // B's quick drive ends within this tick (a seam: its group reads gone), so B's entry closes the tick idle (`running` false)
    const r1 = await tk(opts(dir), worldDeps(dir, { isAlive: () => false }));
    assert.ok(r1.out.tickets.B?.launched, JSON.stringify(r1.out));
    assert.deepEqual([r1.out.tickets.A, journal(dir).blocked.A], [{ held: 'held_slot' }, undefined], `A waits for the slot: ${JSON.stringify(r1.out)}`);
    assert.deepEqual(journal(dir).slots, [{ id: 'B', running: false }]);
    await idleExcept(dir);
    setTicketState(dir, 'B', { state: 'corrupt', reason: 'status_engine_status_failed' }); // B idle in its slot, its read unknown
    const r2 = await tk(opts(dir), worldDeps(dir));
    assert.deepEqual([r2.out.tickets.A, r2.out.slots.held_by, journal(dir).blocked.A], [{ held: 'held_slot' }, ['B'], undefined], `an idle holder's slot is never granted twice: ${JSON.stringify(r2.out)}`);
  },
  async parks(t, tk) {
    // one slot; two ready tickets ahead in order park at an owner stop without launching; Z behind them starts in the same tick
    const dir = world(t, [{ key: 'P1', phase: 'owner_stop' }, { key: 'P2', phase: 'owner_stop' }, { key: 'Z', behaviour: { drive: 'hang' } }], { slots: 1 });
    const r = await tk(opts(dir), worldDeps(dir));
    assert.ok(r.out.tickets.Z?.launched, `each park frees its place at once, round after round: ${JSON.stringify(r.out)}`);
  },
  async pause(t, tk) {
    // a dispatched A at an owner stop (an engine stop that is no judgment): its slot goes to B, and A waits behind B on its return
    const dir = world(t, [{ key: 'A' }, { key: 'B', behaviour: { drive: 'hang' } }], { slots: 1 });
    await tk(opts(dir), worldDeps(dir));
    assert.deepEqual(inFlight(dir), ['A'], 'one slot: A alone starts');
    await idleExcept(dir);
    const S = readState(dir, 'A'); writeState(dir, 'A', { ...S, phase: 'owner_stop' });
    const r1 = await tk(opts(dir), worldDeps(dir));
    assert.equal(r1.out.tickets.A?.parked, 'run_mismatch');
    assert.ok(r1.out.tickets.B?.launched, `the owner stop on A freed the only slot for B in the same tick: ${JSON.stringify(r1.out)}`);
    writeState(dir, 'A', { ...readState(dir, 'A'), phase: S.phase }); // the owner resolved A's stop
    const r2 = await tk(opts(dir), worldDeps(dir));
    assert.equal(r2.out.held?.A, 'held_slot', 'A returns only when a slot is free: B holds the only one');
    assert.deepEqual(r2.out.slots.held_by, ['B']);
    assert.deepEqual(Object.values(journal(dir).ops).filter((o) => o.pgid && alive(o.pgid)).map((o) => o.ticket), ['B'], 'one task running with one slot');
    // a status read that failed once (corrupt) while A's work still runs never hands A's place to another ticket
    const dir2 = world(t, [{ key: 'A', behaviour: { drive: 'hang' } }, { key: 'C' }], { slots: 1 });
    await tk(opts(dir2), worldDeps(dir2));
    setTicketState(dir2, 'A', { state: 'corrupt', reason: 'status_engine_status_failed' });
    const r3 = await tk(opts(dir2), worldDeps(dir2));
    assert.equal(r3.out.held?.C, 'held_slot', JSON.stringify(r3.out));
    assert.equal(Object.values(journal(dir2).ops).filter((o) => o.ticket === 'C').length, 0, 'A\'s running drive still occupies the slot');
  },
};

test('ASTF-143: two waves, two slots: peak two tasks; a later-wave independent ticket starts in the tick that frees a slot while slow A runs', { skip: SKIP }, (t) => SLOT.refill(t, tick));
test('ASTF-143: an ownership conflict (by containment) holds only the conflicting ticket; a step that starts nothing frees its place in the same tick; a failed ticket\'s running work keeps its place', { skip: SKIP }, (t) => SLOT.owns(t, tick));
test('ASTF-143: a first launch the host claim store holds (or that ran nothing) never keeps a slot through its backoff', { skip: SKIP }, (t) => SLOT.held(t, tick));
test('ASTF-143: the publication pass launches a done ticket\'s task work (a settle drive) only within the agreed slots', { skip: SKIP }, (t) => SLOT.publish(t, tick));
test('ASTF-143: without publication the engine\'s SHIP_READY releases the slot; an independent ticket of another wave label takes it in the same tick', { skip: SKIP }, (t) => SLOT.shipReady(t, tick));
test('ASTF-143: a slot holder Blocked in a tick frees its slot for the next ready ticket in that tick', { skip: SKIP }, (t) => SLOT.blocked(t, tick));
test('ASTF-143: the publication pass grants a SHIP_READY ticket only a free slot: never beside a running or an idle holder', { skip: SKIP }, (t) => SLOT.publishGate(t, tick));
test('ASTF-143: tickets that park without launching hand their place on, round after round, in one tick', { skip: SKIP }, (t) => SLOT.parks(t, tick));
test('ASTF-143: a ticket that paused (owner stop, a failed status read) gives up its slot and returns only within the agreed number; an owner stop never stalls the batch', { skip: SKIP }, (t) => SLOT.pause(t, tick));

test('ASTF-143: a crash after the successor\'s first intent: restarted ticks (fresh processes) start exactly one successor, once', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', behaviour: { drive: 'hang' } }, { key: 'C' }, { key: 'D' }, { key: 'E' }], { slots: 2 });
  await tick(opts(dir), worldDeps(dir));
  assert.deepEqual(inFlight(dir), ['A', 'C']);
  await idleExcept(dir, ['A']);
  setTicketState(dir, 'C', { state: 'failed', reason: 'node_failed' }); // C's engine reports a terminal failure: its slot is free
  let killed = false;
  for (let i = 0; i < 5 && !killed; i++) killed = child(dir, 'tick', 'after-intent:1 kill').signal === 'SIGKILL';
  assert.ok(killed, 'the tick died right after recording the successor\'s first intent');
  const intent = Object.values(journal(dir).ops).find((o) => o.ticket === 'D');
  assert.deepEqual([intent?.state, intent?.pid ?? null], ['intent', null], JSON.stringify(journal(dir).ops));
  for (let i = 0; i < 3; i++) { assert.equal(child(dir, 'tick').status, 0); await idleExcept(dir, ['A']); }
  const J = journal(dir);
  assert.equal(Object.values(J.ops).filter((o) => o.ticket === 'D' && o.op === 'drive' && o.pid).length, 1, 'the recorded successor started, once');
  assert.equal(count(dir, (e) => e.ticket === 'D' && e.kind === 'drive'), 1);
  assert.equal(Object.values(J.ops).filter((o) => o.ticket === 'E').length, 0, 'exactly one successor: E still waits for a slot');
  assert.deepEqual(J.slots.map((e) => e.id).sort(), ['A', 'D'], 'the reservations after restart: one per slot');
});

test('ASTF-143: a publication-pass settle drive interrupted at its intent is admitted on restart like any task, never beside the slot holder', { skip: SKIP }, async (t) => {
  // A's engine reports SHIP_READY in a publishing wave and names a settle drive; the tick dies right after recording its intent
  const crashed = () => {
    const dir = world(t, [{ key: 'A', phase: 'accept_unknown', owns: ['src/x'] }, { key: 'B', owns: ['src/x'], behaviour: { drive: 'hang' } }], { slots: 1, publication: 'pull_request' });
    setTicketState(dir, 'A', { state: 'ship_ready', reason: 'ship_ready' });
    setTicketState(dir, 'B', { state: 'waiting_owner', reason: 'owner_stop' });
    let killed = false;
    for (let i = 0; i < 5 && !killed; i++) killed = child(dir, 'tick', 'after-intent:1 kill').signal === 'SIGKILL';
    assert.ok(killed, 'the tick died right after recording A\'s settle-drive intent');
    const a = Object.values(journal(dir).ops).find((o) => o.ticket === 'A');
    assert.deepEqual([a?.op, a?.state, a?.pid ?? null], ['drive', 'intent', null]);
    assert.deepEqual(journal(dir).slots.map((e) => e.id), ['A'], 'the grant was committed with the intent');
    return { dir, a };
  };
  // 1. B becomes ready: A was granted the only slot before the crash and keeps it (SHIP_READY holds it while the wave publishes);
  // A's deferred drive is released by A's own step after admission, and B waits for the slot
  const one = crashed();
  rmSync(join(one.dir, 'ticket-state-B.json'));
  const r = await tick(opts(one.dir), worldDeps(one.dir));
  assert.ok(r.out.tickets.A?.released, JSON.stringify(r.out));
  assert.equal(r.out.held?.B, 'held_reservation', JSON.stringify(r.out)); // A's entry owns src/x
  assert.equal(Object.values(journal(one.dir).ops).filter((o) => o.ticket === 'B').length, 0, 'B never launches beside the slot holder');
  // 2. B's run was resumed outside the supervisor and runs on src/x: adopted, it holds the slot, and A's deferred drive waits for it
  const two = crashed();
  setTicketState(two.dir, 'B', { state: 'running', reason: 'work_live' });
  const r2 = await tick(opts(two.dir), worldDeps(two.dir));
  assert.ok(['held_slot', 'held_reservation'].includes(r2.out.tickets.A?.held), `A's deferred drive waits for B (slot and src/x): ${JSON.stringify(r2.out.tickets.A)}`);
  assert.equal(journal(two.dir).ops[two.a.op_id].pid ?? null, null);
});

test('ASTF-143: a ticket parked by a failing plan binding keeps its slot and owns while the engine reports its worker running', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', owns: ['src/x'] }, { key: 'B', owns: ['src/x/b'] }], { slots: 1 });
  await tick(opts(dir), worldDeps(dir));
  assert.deepEqual(inFlight(dir), ['A']);
  await idleExcept(dir);
  setTicketState(dir, 'A', { state: 'running', reason: 'work_live' }); // a detached engine worker of A is still running
  const base = worldDeps(dir);
  const partial = { verifyWave: () => ({ ok: false, code: 'wave_unapproved', digest: base.verifyWave().digest, unlisted: [], tickets: { A: { ok: false, reason: 'plan_edited' }, B: { ok: true } } }) };
  const r = await tick(opts(dir), worldDeps(dir, partial));
  assert.equal(r.out.unbound?.A, 'plan_edited');
  assert.ok(r.out.held?.B, `A's running worker still holds the slot and src/x: ${JSON.stringify(r.out)}`);
  assert.equal(Object.values(journal(dir).ops).filter((o) => o.ticket === 'B').length, 0);
});

test('ASTF-143: a changed slot count after binding is a plan change (wave_plan_changed)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A' }]);
  await tick(opts(dir), worldDeps(dir));
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...m, heavy_slots: 7 })); // a different approved plan, same wave id
  const r = await tick(opts(dir), worldDeps(dir));
  assert.deepEqual([r.code, r.out.code], [2, 'wave_plan_changed']);
});

test('ASTF-143: any task intent an interrupted tick left unreleased (a review leg) is released only by its ticket\'s admitted step, never by the settle pass', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', phase: 'review_owed' }], { slots: 1 });
  let killed = false;
  for (let i = 0; i < 5 && !killed; i++) killed = child(dir, 'tick', 'after-intent:1 kill').signal === 'SIGKILL';
  assert.ok(killed, 'the tick died right after recording A\'s first review-leg intent');
  const leg = Object.values(journal(dir).ops).find((o) => o.ticket === 'A');
  assert.match(leg?.op ?? '', /^review\./); assert.equal(leg.pid ?? null, null);
  setTicketState(dir, 'A', { state: 'waiting_owner', reason: 'owner_stop' }); // meanwhile A stopped being admissible
  await tick(opts(dir), worldDeps(dir));
  assert.equal(journal(dir).ops[leg.op_id].pid ?? null, null, 'the settle pass never releases it before readiness and admission');
  rmSync(join(dir, 'ticket-state-A.json'));
  const r = await tick(opts(dir), worldDeps(dir));
  assert.ok(r.out.tickets.A?.released, JSON.stringify(r.out.tickets));
  assert.ok(journal(dir).ops[leg.op_id].pid, 'released by A\'s admitted step');
});

test('ASTF-143: a reserved ticket never continues past the agreed number (an adopted run drains first); idle overlapping holders never deadlock', { skip: SKIP }, (t) => SLOT.overcap(t, tick));
test('ASTF-143: a reserved ticket continues only while no other occupant owns its paths (an adopted run); work the engine reports beyond the nodes occupies', { skip: SKIP }, (t) => SLOT.adopted(t, tick));

test('ASTF-143 repro (round-6 #1): a paused ticket resumed outside the supervisor and the slot holder never wait on each other for capacity', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', owns: ['a'] }, { key: 'B', owns: ['b'] }], { slots: 1 });
  setTicketState(dir, 'B', { state: 'waiting_owner', reason: 'owner_stop' });
  await tick(opts(dir), worldDeps(dir)); await idleExcept(dir);           // A admitted and dispatched
  setTicketState(dir, 'A', { state: 'waiting_owner', reason: 'owner_stop' });
  rmSync(join(dir, 'ticket-state-B.json'));
  await tick(opts(dir), worldDeps(dir)); await idleExcept(dir);           // A paused (released); B admitted and dispatched
  setTicketState(dir, 'A', { state: 'running', reason: 'work_live' });   // A resumed outside the supervisor
  await tick(opts(dir), worldDeps(dir)); await idleExcept(dir);
  rmSync(join(dir, 'ticket-state-A.json'));                               // A's external work ended: both idle between ops
  const before = Object.keys(journal(dir).ops).length;
  for (let i = 0; i < 3; i++) { await tick(opts(dir), worldDeps(dir)); await idleExcept(dir); }
  assert.ok(Object.keys(journal(dir).ops).length > before, `the batch makes progress: ${JSON.stringify(journal(dir).slots)}`);
});

test('ASTF-143 repro (round-6 #2): a failed status read of an adopted running ticket keeps its ownership protection', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', owns: ['src'] }, { key: 'B', owns: ['src/b'] }], { slots: 2 });
  setTicketState(dir, 'B', { state: 'waiting_owner', reason: 'owner_stop' });
  await tick(opts(dir), worldDeps(dir)); await idleExcept(dir);           // A admitted and dispatched; now idle between ops
  setTicketState(dir, 'B', { state: 'running', reason: 'work_live' });   // B started outside the supervisor, running on src/b
  const r1 = await tick(opts(dir), worldDeps(dir)); await idleExcept(dir);
  assert.ok(r1.out.tickets.A?.held, `A waits while B runs on src/b: ${JSON.stringify(r1.out.tickets)}`);
  setTicketState(dir, 'B', { state: 'corrupt', reason: 'status_engine_status_failed' }); // B's next status read fails; its worker continues
  const before = Object.values(journal(dir).ops).filter((o) => o.ticket === 'A').length;
  const r2 = await tick(opts(dir), worldDeps(dir));
  assert.equal(Object.values(journal(dir).ops).filter((o) => o.ticket === 'A').length, before, `A never launches over B's paths on an unknown read: ${JSON.stringify(r2.out.tickets)}`);
});

// Source mutants of the supervisor's slot loop: each must die on an assertion of the scenarios above.
async function loadMutant(t, srcPath, from, to, name) {
  const { mod, cleanup } = await importMutant(srcPath, from, to, name);
  t.after(cleanup);
  return mod;
}
const SUP_MUTANTS = [
  ['capacity-ignored', "planAdmissions(view, { capacity: { heavy: slots },", "planAdmissions(view, { capacity: { heavy: 99 },", 'refill'],
  ['same-tick-outcomes-ignored', "const stateNow = (x) => (J.doc.blocked[x.id] ? 'failed' : J.doc.ship_ready[x.id] ? nodeStateOf(J.doc.ship_ready[x.id]) : x.state);", 'const stateNow = (x) => x.state;', 'blocked'],
  // reconcile() runs before the continuation loop: stale entries never let a holder launch beside an adopted run
  ['continuation-before-reconcile', "      reconcile();\n      // 1. tickets holding an entry continue", "      J.doc.slots = Array.isArray(J.doc.slots) ? J.doc.slots : [];\n      // 1. tickets holding an entry continue", 'overcap'],
  ['continuation-without-entry', "for (const key of admissionOrder(nodes, ready)) if (J.doc.slots.some((e) => e.id === key)) await step(key);", "for (const key of admissionOrder(nodes, ready)) await step(key);", 'refill'],
  ['launch-gate-grants-any', "        if (grant) return { held: grant };\n", '', 'publishGate'],
  ['launch-gate-ignores-running', "        return held ? { held } : null;", '        return null;', 'adopted'],
  ['publication-pass-ungated', "        const held = launchGate(key);\n        if (held) { out.tickets[key] = held; continue; }\n", '', 'publishGate'],
  ['park-keeps-slot', "        if (out.tickets[key]?.parked && !opsOf(J, key).some((o) => live(o) && o.pid && groupAlive(o)) && nodeStates[key].evidence === 'idle') release(key);", '', 'pause'],
  ['one-admission-round', "        if (!plan.admit.length) break;\n        for (const key of plan.admit) { reserve(key); await step(key); }\n      } };", "        for (const key of plan.admit) { reserve(key); await step(key); }\n        break;\n      } };", 'parks'],
  ['is-running-ignores-live-ops', "|| opsOf(J, k).some((o) => taskOp(o) && o.state !== 'recorded' && o.pid && groupAlive(o));", ';', 'overcap'],
  ['live-groups-ignored', "const groupAlive = (o) => !o.pgid || deps.isAlive(o.pgid) !== false;", 'const groupAlive = () => false;', 'owns'],
  // the shipped and publishing flags: hard-wiring publishing on keeps a non-publishing SHIP_READY ticket's slot (the other
  // direction and the shipped flag die in publish-ops.test.mjs, whose world publishes for real)
  ['publishing-always', "publishing: ctx.publication === 'pull_request' });", 'publishing: true });', 'shipReady'],
];
for (const [name, from, to, scenario] of SUP_MUTANTS) {
  mutationTest(`supervisor slot mutant ${name} is killed by an assertion`, { skip: SKIP, timeout: 300000 }, async (t) => {
    const mutant = await loadMutant(t, join(HERE, 'supervisor.mjs'), from, to, name); // a private temp dir, never scripts/ (ASTF-186)
    await assert.rejects(SLOT[scenario](t, mutant.tick), (e) => e instanceof assert.AssertionError, `mutant ${name} survived ${scenario}`);
  });
}

test('ASTF-143 real engine: one agreed slot: T-1 holds it through its real drive and review; T-2 waits, and is admitted in the tick that T-1 parks on its failed second opinion', { skip: SKIP, timeout: 300000 }, async (t) => {
  const cfg = { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } };
  const fx = fixture(t, { commit: true, config: cfg }), fx2 = fixture(t, { commit: true, config: cfg });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  // T-2: a committed, clean checkout with no engine run yet (not started)
  for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'T-2 base']]) assert.equal(spawnSync('git', args, { cwd: fx2.repo }).status, 0);
  const branchOf = (repo) => spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  const tk = (key, repo) => ({ key, plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: repo, branch: branchOf(repo), deps: [], dep_mode: 'merged', resources: [] });
  const manifest = { schema: 'ship-ticket-wave-v2', wave_id: 'W-R', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [CODEX_ROUTE],
    tickets: [{ ...tk('T-1', fx.repo), wave: 'W1' }, { ...tk('T-2', fx2.repo), wave: 'W2' }] };
  const D = 'sha256:' + '2'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: () => ({ file: process.execPath, args: ['-e', ''], shell: false }) };
  const o = { manifestPath: join(fx.root, 'W-R.wave.json'), stateDir: join(fx.root, 'journal') };
  const J = () => JSON.parse(readFileSync(join(o.stateDir, 'W-R', 'journal.json'), 'utf8'));
  const sup = await fx.runModule('supervisor.mjs');
  const wave = await import('./wave.mjs'); // readTicket hands a pinned run to its own copy (ASTF-131)
  const reason = (k) => { const { state, reason: why } = wave.readTicket(manifest.tickets[k]); return `${state}/${why}`; };
  assert.equal(reason(0), 'pending/initialized', 'ASTF-189: the real engine after `init` alone: nothing acted on the run');
  assert.equal(reason(1), 'pending/not_started');
  const waitOps = async () => { for (const x of Object.values(J().ops)) if (x.pgid) await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id); };
  const t1 = await sup.tick(o, deps);
  assert.ok(t1.out.tickets['T-1']?.launched, JSON.stringify(t1.out));
  assert.deepEqual([t1.out.held, t1.out.slots.agreed, t1.out.slots.held_by], [{ 'T-2': 'held_slot' }, 1, ['T-1']]);
  assert.ok(t1.out.slots.running.every((k) => k === 'T-1'), JSON.stringify(t1.out.slots)); // the real drive may already have ended
  await waitOps();
  const t1b = await sup.tick(o, deps); // the real drive ran; T-1 proves before its review (ASTF-126) and keeps its slot
  assert.equal(J().ops[Object.values(J().ops).find((x) => x.op === 'drive').op_id].result.outcome, 'ran');
  assert.match(t1b.out.tickets['T-1']?.launched?.op_id ?? '', /:gate\.prove:/, JSON.stringify(t1b.out.tickets));
  assert.equal(t1b.out.held?.['T-2'], 'held_slot', 'one slot: T-2 waits while T-1 proves');
  await waitOps();
  const t2 = await sup.tick(o, deps); // the proof passed; T-1 (pending, between ops) keeps its slot for its review legs
  assert.equal(reason(0), 'pending/resumable', 'after a real drive the run is resumable');
  assert.ok(t2.out.tickets['T-1']?.dispatched, JSON.stringify(t2.out.tickets));
  assert.equal(t2.out.held?.['T-2'], 'held_slot', 'one slot: T-2 waits while T-1 is in flight');
  await waitOps();
  const t3 = await sup.tick(o, deps); // the stand-in reviewers wrote nothing: T-1's second-opinion round failed, so it parks (paced, ASTF-147: no Block) and releases its slot in this tick
  assert.equal(J().blocked['T-1'], undefined);
  assert.equal(t3.out.tickets['T-1']?.parked, 'provider_failed');
  assert.deepEqual(t3.out.tickets['T-2'], { parked: 'init_dag_not_named' }, 'T-2 was admitted at once; the real engine names init and the manifest names no DAG for it (ASTF-144)');
  assert.deepEqual(t3.out.slots.held_by, [], 'T-2 launched nothing, so it holds no slot');
  assert.equal(Object.values(J().ops).filter((x) => x.ticket === 'T-2').length, 0);
});

// ------------------------------------------------------------------------------------------------- PR-5 review round 1 repairs

test('nothing ran is never final: a lock_held drive is re-tried (derived generation) and completes; a persistent one is re-tried past the former limit, counted, never Blocked (D11)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'lock_once' } }, { key: 'T2', behaviour: { drive: 'lock' } }, { key: 'T3' }]);
  const { J, out } = await tickN(dir, 9);
  assert.ok(J.ship_ready.T1, 'the collision is retried, not parked no_progress');
  assert.equal(J.ops['rtest:T1:drive:s1'].result.outcome, 'nothing_ran');
  assert.equal(J.ops['rtest:T1:drive:s1.r1'].result.outcome, 'ran');
  assert.equal(J.blocked.T2, undefined, 'a count never Blocks (the former limit was 4)');
  const t2 = Object.values(J.ops).filter((o) => o.ticket === 'T2' && o.op === 'drive');
  assert.ok(t2.length > 4 && t2.filter((o) => o.state === 'recorded').every((o) => o.result.outcome === 'nothing_ran'), JSON.stringify(t2.map((o) => [o.gen, o.result])));
  assert.equal(new Set(t2.map((o) => o.gen)).size, t2.length, 'one op per generation: never a replay');
  assert.ok(out.tickets.T2.nothing_ran?.count >= 4 && typeof out.tickets.T2.nothing_ran.last_cause === 'string', `the count is reported: ${JSON.stringify(out.tickets.T2)}`);
  assert.ok(J.ship_ready.T3);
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

test('ASTF-145: a ticket whose plan binding fails is parked alone, on the first tick and later; its independent peer proceeds (BRD 7.5, 17.9)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }, { key: 'T2' }]);
  const base = worldDeps(dir);
  const partial = { verifyWave: () => ({ ok: false, code: 'wave_unapproved', digest: base.verifyWave().digest, unlisted: [], tickets: { T1: { ok: false, reason: 'plan_unreadable' }, T2: { ok: true } } }) };
  const first = await tick(opts(dir), worldDeps(dir, partial)); // the very first tick, T1 unbound
  assert.equal(first.out.outcome, 'ticked', 'a ticket-level binding failure does not refuse the wave');
  assert.equal(first.out.unbound?.T1, 'plan_unreadable');
  const J = await settleAll(dir, partial);
  assert.ok(J.ship_ready.T2, 'the bound ticket continued');
  assert.equal(J.ship_ready.T1, undefined);
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.kind !== 'drive'), 0, 'the unbound ticket took no new step');
});

test('ASTF-145: a first tick with no ticket bound (a changed manifest binds none) starts nothing and records no binding', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }, { key: 'T2' }]);
  const base = worldDeps(dir);
  const none = { verifyWave: () => ({ ok: false, code: 'wave_unapproved', digest: base.verifyWave().digest, unlisted: [], tickets: { T1: { ok: false, reason: 'wave_digest_mismatch' }, T2: { ok: false, reason: 'wave_digest_mismatch' } } }) };
  const first = await tick(opts(dir), worldDeps(dir, none));
  assert.deepEqual([first.code, first.out.code], [2, 'wave_unapproved']);
  assert.equal(Object.keys(journal(dir).ops).length, 0, 'nothing started');
  assert.equal(journal(dir).binding ?? null, null, 'nothing bound');
  const unlisted = { verifyWave: () => ({ ok: false, code: 'wave_unapproved', digest: base.verifyWave().digest, unlisted: ['/p/X.md'], tickets: { T1: { ok: true }, T2: { ok: true } } }) };
  assert.equal((await tick(opts(dir), worldDeps(dir, unlisted))).out.code, 'wave_unapproved', 'an unlisted claim still stops all dispatch');
  assert.equal(Object.keys(journal(dir).ops).length, 0);
});

test('ASTF-198: a process a finished operation left in its own group is ended by that operation\'s launcher, which owns it; the result stands', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'linger' } }, { key: 'T2' }]);
  const J = await settleAll(dir);
  const d = J.ops['rtest:T1:drive:s1'];
  t.after(() => { try { process.kill(-d.pgid, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(existsSync(d.files.envelope));
  assert.equal(d.state, 'recorded');
  assert.equal(d.result.outcome, 'ran');
  assert.equal(d.result.swept_processes, 1);
  assert.equal(d.result.leftover_process, undefined);
  assert.throws(() => process.kill(-d.pgid, 0), { code: 'ESRCH' }, 'nothing of the group is left');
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

test('an envelope WITHOUT a valid result is not terminal while its group has a live member: unsettled, re-probed and counted past MAX_PROBES, never Blocked or replayed (D11)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'linger_lock' } }, { key: 'T2' }]);
  const { J } = await tickN(dir, 10, { startLauncher: unswept });
  const d = J.ops['rtest:T1:drive:s1'];
  t.after(() => { try { process.kill(-d.pgid, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(existsSync(d.files.envelope));
  assert.notEqual(d.state, 'recorded');
  assert.equal(J.blocked.T1, undefined, 'a probe count never Blocks a re-probe a later tick can resolve');
  assert.ok(d.probes > MAX_PROBES, `counted as telemetry: ${d.probes}`);
  assert.match(d.last_probe, /process group is still alive/);
  assert.deepEqual(Object.values(J.ops).filter((o) => o.ticket === 'T1').map((o) => o.op_id), ['rtest:T1:drive:s1'], 'nothing else launched for T1 while its op is unsettled (never replayed)');
  assert.equal(count(dir, (e) => e.kind === 'drive' && e.ticket === 'T1'), 1, 'the drive ran once');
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
function realWave(t, config = {}, behaviour = undefined, nodes = undefined, { origin = false, routes = [CODEX_ROUTE], light = false } = {}) {
  const fx = fixture(t, { commit: true, config: { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } }, ...config },
    ...(behaviour ? { behaviour } : {}), ...(nodes ? { nodes } : {}) });
  if (light) {
    mkdirSync(join(fx.repo, '.ship-ticket'), { recursive: true });
    writeFileSync(join(fx.repo, '.ship-ticket/risk-paths.json'), JSON.stringify({ version: 1, classes: [{ name: 'ledger', floor: 'ELEVATED', globs: ['src/ledger/**', 'session-log.md'] }] }));
    gitIn(fx.repo, 'add', '-A'); gitIn(fx.repo, 'commit', '-q', '-m', 'base');
    const base = gitIn(fx.repo, 'rev-parse', 'HEAD').stdout.trim().slice(0, 12);
    const line = `risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${base}; head=planned; declaration=none`;
    const cat = SP.loadCatalog();
    const facts = Object.keys(cat.catalog.fact_vocabulary).filter(k => cat.catalog.fact_vocabulary[k].type === 'bool');
    const selection = SP.selectControls(cat, { security_policy: 2, surfaces: [], facts: Object.fromEntries(facts.map(k => [k, false])), evidence: Object.fromEntries(facts.map(k => [k, 'src/a.txt'])) });
    const head = readFileSync(fx.planFile, 'utf8').split(BEGIN)[0] + (config.securityPolicy === 2 ? SP.renderSection3a(selection) : '') + '\n' + line + '\nclassification: complexity=low\n';
    const start = { run_id: 'run-1', event: 'START', timestamp: config.securityPolicy === 2 ? '2026-12-05T00:00:00Z' : '2026-11-05T00:00:00Z', approved_plan_digest: narrativeDigest(`${head}${BEGIN}\n${END}\n`) };
    writeFileSync(fx.planFile, `${head}${BEGIN}\n${JSON.stringify(start)}\n${END}\n`);
  }
  if (origin) withOrigin(fx).feature();
  const init = fx.cli('init', { dag: fx.dagFile });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: 'W-R', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: routes,
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch: 'main', deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '1'.repeat(64);
  const arts = join(fx.root, 'arts');
  spawnSync('mkdir', ['-p', arts]);
  const agent = join(fx.root, 'agent.cjs');
  writeFileSync(agent, `const fs = require('node:fs'); let p = ''; process.stdin.on('data', (c) => { p += c; }); process.stdin.on('end', () => {
    const leg = /leg (\\w+)/.exec(p)?.[1] || 'rca', kind = /# ship-ticket (\\w+) review/.exec(p)?.[1] || 'rca';
    const f = ${JSON.stringify(arts)} + '/' + leg + '-' + kind + '.json';
    const out = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : JSON.stringify({ hypothesis: 'h', evidence: [], differs: '', path: 'blocked' });
    const model = process.argv[3];
    fs.appendFileSync(${JSON.stringify(arts)} + '/launches.log', leg + ' ' + kind + ' ' + process.argv[2] + ':' + model + '\\n');
    let down = []; try { down = JSON.parse(fs.readFileSync(${JSON.stringify(arts)} + '/down.json', 'utf8')); } catch {}
    if (down.includes(model)) { process.stdout.write(JSON.stringify({ type: 'error', message: 'usage limit reached' }) + '\\n'); process.exit(3); }
    // each provider's final-message shape (the second opinion runs on the manifest's codex route)
    process.stdout.write(process.argv[2] === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: out } }) + '\\n'
      : JSON.stringify({ type: 'result', is_error: out.includes('provider_error'), result: out })); });`);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [agent, plan.provider, plan.model], shell: false }) };
  const o = { manifestPath: join(fx.root, 'W-R.wave.json'), stateDir: join(fx.root, 'journal') };
  const J = () => JSON.parse(readFileSync(join(o.stateDir, 'W-R', 'journal.json'), 'utf8'));
  const S = () => JSON.parse(readFileSync(fx.stateFile(), 'utf8'));
  const art = (name, v) => writeFileSync(join(arts, `${name}.json`), JSON.stringify(v));
  /** Tick, then wait until no launched op is running; `until(J)` ends it. */
  const run = async (until, max = 30) => {
    let lastOut = null;
    for (let i = 0; i < max; i++) {
      const r = await (await fx.runModule('supervisor.mjs')).tick(o, deps); // ASTF-131: the run's pinned copy
      lastOut = r.out.tickets;
      for (const x of Object.values(J().ops)) if (x.kind === 'launch' && x.state !== 'recorded' && x.pgid) await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id); // the launcher exited (reaped): its envelope counts
      if (until(J(), r)) return r;
    }
    throw new Error(`not reached: ${JSON.stringify({ gates: S().events.filter((e) => e.type === 'GATE'), chain: S().review_chain, blocked: J().blocked, last: lastOut, ops: Object.values(J().ops).map((x) => [x.op_id, x.state, x.result, x.last_probe]) })}`);
  };
  const launches = () => { try { return readFileSync(join(arts, 'launches.log'), 'utf8').trim().split('\n'); } catch { return []; } };
  const down = (...models) => art('down', models);
  return { fx, deps, o, J, S, art, run, launches, down, manifest };
}
const lockOf = (fx) => acquireLock({ lockFile: fx.lockFile(), runId: 'run-1', repoRoot: fx.repo, ticket: 'T-1' });

test('ASTF-133 supervised: a legacy unit_invalidation_storm and a retired authority line an older engine persisted park nothing; the supervisor drives and the drive drops the storm', { skip: SKIP, timeout: 300000 }, async (t) => {
  const ok = { cmd: process.execPath, args: ['-e', ''] };
  const w = realWave(t, { testCommands: { proof: ok, ok } }, { a: { write: { 'src/a.txt': 'a1' } } }, [{ id: 'a', writes: ['src/a.txt'], unit: 'u', checks: ['ok'] }]);
  const d = w.fx.cli('drive');
  assert.equal(d.status, 0, d.stdout + d.stderr);
  // what an older engine (a run started before runtime pinning, served by this engine) may have persisted
  const retired = { run_id: 'run-1', event: RETIRED_AUTHORITY_EVENTS[0], unit: 'u', predecessor: d.out.units.u.evidence.id, authorized_by: 'owner', reason: 'r' };
  w.fx.editState((st) => {
    st.judgments.push({ code: 'unit_invalidation_storm', node: 'u', reason: 'persisted by an older engine' });
    st.authority.untrusted.push({ line: JSON.stringify(retired), seq: st.seq });
  });
  const first = await (await w.fx.runModule('supervisor.mjs')).tick(w.o, w.deps);
  assert.ok(first.out.tickets?.["T-1"]?.launched, `not parked: ${JSON.stringify(first.out)}`);
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive' && x.state === 'recorded'));
  assert.equal(w.S().judgments.some((j) => j.code === 'unit_invalidation_storm'), false, 'the supervised drive dropped the storm');
  assert.deepEqual(w.S().events.filter((e) => e.type === 'UNIT_STORM_DROPPED').map((e) => e.unit), ['u']);
  assert.deepEqual(w.fx.cli('status').out.authority_untrusted, [], 'a retired line awaits no owner re-append');
  assert.equal(w.J().blocked['T-1'], undefined);
});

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

test('real gate: FAIL -> supervisor repair brief -> repair_owed -> repair -> confirmation FAIL (no RCA at the second occurrence) -> the second repair and ITS confirmation (ASTF-215); a collect under a held run lock is re-collected once', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = realWave(t, {}, { a: { write: { 'src/a.txt': 'a1' } }, 'repair-rx-1': { write: { 'src/a.txt': 'fixed' } }, 'repair-rx-1-2': { write: { 'src/a.txt': 'fixed at the cause' } } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive')); // returns once the drive has finished, before its settle
  const c1 = w.fx.candidate();
  const p1 = primaryReview(c1, { outcome: 'FAIL', findings: [{ id: 'F1', severity: 'major', path: 'src/a.txt' }], acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/a.txt' }] });
  const s1 = secondOpinion(c1);
  w.art('primary-original', p1);
  w.art('second-original', s1);
  // the supervisor stamps the second opinion's route and identity from what it launched: the reconciler echoes the stamped artifact
  const s1Stamped = { ...s1, route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' };
  const p1Stamped = { ...p1, reviewer_identity: 'claude:claude-strong-x' }; // ASTF-128: the primary's identity is stamped from its launch too
  w.art('reconcile-original', { kind: 'original', review_execution: 'rx-1', primary: p1Stamped, second_opinion: s1Stamped, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' }] } });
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
  // ASTF-215: the one finding failed twice: no RCA yet (BRD 12.8); the failed confirmation opened the second repair, which drive runs
  await w.run(() => w.S().review_chain.filter((r) => r.kind === 'repair').length === 2);
  assert.deepEqual(w.S().review_chain.map((r) => [r.kind, r.outcome ?? null]), [['original', 'FAIL'], ['repair', null], ['confirmation', 'FAIL'], ['repair', null]]);
  const rec = findingRecurrence(w.S().review_chain);
  assert.deepEqual(rec.keys.map((k) => [k.key, k.occurrences]), [['rx-1:F1', 2]], 'the one finding failed twice');
  assert.ok(Object.values(w.J().ops).every((x) => x.op !== 'confirmation.second'), 'ASTF-208: the real gate accepted the confirmation with no optional second opinion');
  assert.deepEqual(rec.needs_rca, []);
  assert.equal(Object.values(w.J().ops).filter((x) => x.op === 'rca').length, 0, 'no RCA and no RETRY request at the second occurrence');
  assert.equal(readFileSync(join(w.fx.repo, 'src', 'a.txt'), 'utf8'), 'fixed at the cause', 'the second repair ran from the supervisor brief');
  const brief2 = readFileSync(w.S().repairs.find((r) => r.id === 'repair-rx-1-2').promptFile, 'utf8');
  assert.deepEqual(brief2.split('\n').filter((l) => l.startsWith('NODE=')), ['NODE=repair-rx-1-2'], 'one NODE line: the repair it names');
  assert.ok(brief2.split('\n').some((l) => l.includes('"evidence":"F1 still reproduces"') && l.includes('"source":"confirmation"')), 'what the confirming reviewer found, one JSON line');
  // the second repair's own confirmation: dispatched and collected under its own op ids, by independent reviewers, on the candidate it produced
  const c3 = w.fx.candidate();
  w.art('primary-confirmation', { reviewer_identity: 'opus:review', candidate_id: c3, checked_findings: ['F1'], outcome: 'PASS', evidence: 'F1 fixed at its cause' });
  w.art('second-confirmation', { route: 'codex', reviewer_identity: 'codex:gpt', candidate_id: c3, checked_findings: ['F1'], outcome: 'PASS', evidence: 'x' });
  await w.run(() => w.S().review_chain.at(-1)?.kind === 'confirmation' && w.S().review_chain.length === 5);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(w.S().review_chain.at(-1).outcome, 'PASS', JSON.stringify(w.S().review_chain.at(-1)));
  assert.ok(Object.values(w.J().ops).some((x) => /:confirmation\.primary:rx-1\.repair2$/.test(x.op_id)), 'the second confirmation has its own op: ' + Object.keys(w.J().ops).filter((k) => k.includes('confirmation')).join(', '));
  assert.equal(Object.values(w.J().ops).filter((x) => x.op === 'review.primary' || x.op === 'confirmation.primary').length, 3, 'one review and two targeted confirmations, never a new full review');
});

test('real gate (ASTF-215): a confirmation every reviewer PASSes but the gate turns into a FAIL (a reopened rejection) still reaches the next repair: every final confirmation carries its brief', { skip: SKIP, timeout: 600000 }, async (t) => {
  const w = realWave(t, {}, { a: { write: { 'src/a.txt': 'a1' } }, 'repair-rx-1': { write: { 'src/a.txt': 'fixed' } }, 'repair-rx-1-2': { write: { 'src/a.txt': 'fixed, R1 too' } } });
  await w.run((J) => Object.values(J.ops).some((x) => x.op === 'drive'));
  const c1 = w.fx.candidate();
  const p1 = primaryReview(c1, { outcome: 'FAIL', findings: [{ id: 'F1', severity: 'major', path: 'src/a.txt' }, { id: 'R1', severity: 'minor', path: 'src/a.txt' }], acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/a.txt' }] });
  const s1 = secondOpinion(c1);
  w.art('primary-original', p1);
  w.art('second-original', s1);
  w.art('reconcile-original', { kind: 'original', review_execution: 'rx-1', primary: { ...p1, reviewer_identity: 'claude:claude-strong-x' }, second_opinion: { ...s1, route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' },
    reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' }, { finding_id: 'R1', source: 'primary', disposition: 'reject — factually wrong', evidence: 'the guard exists' }] } });
  await w.run(() => w.S().review_chain.some((r) => r.kind === 'repair'));
  const c2 = w.fx.candidate();
  // both confirming reviewers PASS; the primary says the rejection of R1 no longer holds, so the gate records a FAIL (reopened rejection)
  w.art('primary-confirmation', { reviewer_identity: 'opus:review', candidate_id: c2, checked_findings: ['F1'], outcome: 'PASS', evidence: 'F1 fixed',
    revalidated_rejections: [{ finding_id: 'R1', source: 'primary', holds: false, evidence: 'the repair removed the guard: R1 is real now' }] });
  w.art('second-confirmation', { route: 'codex', reviewer_identity: 'codex:gpt', candidate_id: c2, checked_findings: ['F1'], outcome: 'PASS', evidence: 'x' });
  await w.run(() => w.S().review_chain.filter((r) => r.kind === 'repair').length === 2 || Boolean(w.J().blocked['T-1']));
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  const conf = w.S().review_chain.find((r) => r.kind === 'confirmation');
  assert.deepEqual([conf.outcome, conf.repair_opened, conf.reopened_rejections.map((o) => o.key)], ['FAIL', true, ['primary:R1']]);
  assert.equal(w.S().events.filter((e) => e.type === 'GATE' && e.gate === 'review' && e.code === 'repair_prompt_missing').length, 0, 'never refused for a missing brief');
  assert.equal(readFileSync(join(w.fx.repo, 'src', 'a.txt'), 'utf8'), 'fixed, R1 too', 'the next repair ran from the supervisor brief');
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

test('ASTF-147 (BRD 17.3, 17.8): both second-opinion routes unavailable -> never a Block; paced with no equivalent relaunch; the restored reviewer resumes automatically (unblock record); independent tickets continue', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { second_provider: { codex: 'fail', claude: 'fail' } } }, { key: 'T2' }, { key: 'T3', deps: ['T1'] }], { routes: [CODEX_ROUTE, FABLE_ROUTE] });
  let now = 1e12; const over = { now: () => now };
  const J = await settleAll(dir, over);
  assert.equal(J.blocked.T1, undefined, 'a provider failure is no permanent Block');
  assert.deepEqual(Object.values(J.ops).filter((o) => o.ticket === 'T1' && o.op.startsWith('review.second')).map((o) => [o.op_id, o.result?.outcome]),
    [['rtest:T1:review.second:rx-1', 'failed'], ['rtest:T1:review.second-2:rx-1', 'failed']], 'one attempt per route in the round');
  assert.equal(count(dir, (e) => e.kind === 'gate review' && e.ticket === 'T1'), 0);
  assert.ok(J.ship_ready.T2, 'the independent ticket continued');
  assert.equal(count(dir, (e) => e.ticket === 'T3'), 0, 'only the dependent holds');
  const n = effects(dir).length;
  const r = await ticks(dir, 3, over);
  assert.equal(effects(dir).length, n, 'paced: an unchanged failure is not relaunched');
  assert.equal(r.out.tickets.T1.parked, 'provider_failed');
  const wj = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8')); wj.behaviour.T1.second_provider = {}; writeFileSync(join(dir, 'world.json'), JSON.stringify(wj)); // the reviewer is restored
  now += 2 * 60 * 1000;
  const J2 = await settleAll(dir, over);
  assert.ok(J2.ship_ready.T1, 'the restored reviewer resumed the ticket with no owner action');
  assert.equal(J2.blocked.T1, undefined);
  assert.ok((J2.unblocked?.T1 ?? []).some((e) => e.code === 'second_opinion_unavailable' && e.rounds_failed === 1), JSON.stringify(J2.unblocked));
  assert.equal(Object.values(J2.ops).filter((o) => o.ticket === 'T1' && o.op === 'review.second' && o.result?.outcome === 'failed').length, 1, 'the failed evidence stays');
});

test('ASTF-147 U-30 (BRD 17.3): a review leg that fails once then succeeds -> SHIP_READY, no permanent journal Block, an unblock record exists; a persistent failure is paced', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { fail_primary: 'once' } }, { key: 'T2', phase: 'review_owed', behaviour: { fail_primary: true } }, { key: 'T3' }]);
  let now = 1e12; const over = { now: () => now };
  const first = await settleAll(dir, over);
  assert.deepEqual([first.blocked.T1, first.blocked.T2], [undefined, undefined], 'no leg failure is a Block');
  assert.ok(first.ship_ready.T3, 'the independent peer advanced');
  assert.equal(first.ship_ready.T1, undefined, 'T1 waits out its first pacing interval');
  const primaries = (k) => effects(dir).filter((e) => e.kind === 'agent' && e.leg === 'primary' && e.ticket === k).length;
  const n2 = primaries('T2');
  await ticks(dir, 3, over);
  assert.equal(primaries('T2'), n2, 'a persistent failure is not relaunched inside its wait');
  now += 61 * 1000;
  const J = await settleAll(dir, over);
  assert.ok(J.ship_ready.T1, 'the retry ran: T1 reached SHIP_READY');
  assert.equal(J.blocked.T1, undefined);
  assert.ok((J.unblocked?.T1 ?? []).some((e) => e.code === 'review_leg_failed'), JSON.stringify(J.unblocked));
  assert.equal(J.ops['rtest:T1:review.primary:rx-1'].result.outcome, 'failed', 'the original failure evidence is preserved');
  assert.equal(J.ops['rtest:T1:review.primary:rx-1.r1'].result.outcome, 'ran');
  assert.ok(primaries('T2') > n2 && primaries('T2') <= n2 + 1, 'T2 got one paced probe, not a loop');
  assert.equal(J.blocked.T2, undefined);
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

test('ASTF-128: the primary reviewer identity is stamped from its launch, never its own text; a served-model mismatch refuses before the gate; initial prompts carry no peer findings', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { dispute: true } }]);
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  const prim = J.ops['rtest:T1:review.primary:rx-1'];
  assert.deepEqual(prim.launched, prim.requested, 'the primary launch is stamped like the second opinion');
  const input = JSON.parse(readFileSync(J.ops['rtest:T1:review:rx-1'].files.input, 'utf8'));
  assert.equal(input.primary.reviewer_identity, `${prim.launched.provider}:${prim.launched.model}`, 'identity from the launch, not the self-reported primary-claude');
  // blind initial reviews: neither initial prompt names a peer finding or artifact; only the reconcile prompt carries them
  for (const leg of ['review.primary', 'review.second']) {
    const prompt = readFileSync(J.ops[`rtest:T1:${leg}:rx-1`].files.prompt, 'utf8');
    assert.doesNotMatch(prompt, /primary-claude|second-codex|"outcome":"|"findings":\[/, `${leg} prompt is blind to the peer review`); // D3: the brief names the fields ("outcome": "PASS" | ...), never a peer's values
  }
  assert.match(readFileSync(J.ops['rtest:T1:review.reconcile:rx-1'].files.prompt, 'utf8'), /"outcome"/, 'only the reconcile leg sees both artifacts');
  // the provider reports it served another model than the primary's requested one: refused before any gate review
  const bad = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { report_model: { primary: 'claude-other-model' } } }]);
  const JB = await settleAll(bad);
  assert.equal(JB.blocked.T1?.code, 'second_opinion_provenance_mismatch', JSON.stringify(JB.blocked));
  assert.match(JB.blocked.T1.reason, /claude-other-model/);
  assert.equal(count(bad, (e) => e.kind === 'gate review'), 0);
  const ok = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { report_model: { primary: prim.launched.model } } }]);
  assert.ok((await settleAll(ok)).ship_ready.T1, 'the exact served model passes');
});

test('wave validation: an unknown provider is refused before any effect; a missing second_opinion route blocks only a task that owes two reviews (ASTF-139)', { skip: SKIP }, async (t) => {
  const cases = [
    [[{ role: 'second_opinion', provider: 'nosuch', model: 'm-1' }], 'review_route_provider_unknown'],
    [[{ role: 'second_opinion', provider: 'gemini', model: 'm-1' }], 'review_route_provider_unknown'], // a carrier provider without a verified adapter
  ];
  for (const [routes, code] of cases) {
    const dir = world(t, [{ key: 'T1' }], { routes });
    const r = await tick(opts(dir), worldDeps(dir));
    assert.equal(r.code, 2, JSON.stringify(routes));
    assert.equal(r.out.code, code, JSON.stringify(r.out));
    assert.equal(effects(dir).length, 0);
    assert.equal((await sweep(opts(dir), worldDeps(dir))).code, 0, 'the sweep never stops enforcing on a route problem');
  }
  // no second_opinion route: a task owed two reviews parks before any reviewer launches (ASTF-215); an explicit low + STANDARD task ships on one
  for (const routes of [[{ role: 'primary', provider: 'claude', model: 'claude-primary-5' }], null]) {
    const full = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes });
    const J = await settleAll(full);
    assert.deepEqual([J.parked.T1?.code, J.blocked.T1], ['second_opinion_route_missing', undefined], JSON.stringify(J.blocked));
    assert.equal(agentLegs(full).length, 0, 'no reviewer launched');
    const l = classedWorld(t, { routes: routes ?? [{ role: 'primary', provider: 'claude', model: 'claude-primary-5' }] });
    assert.ok((await settleAll(l.dir)).ship_ready.T1, 'light ships with no second_opinion route');
    assert.deepEqual(agentLegs(l.dir), ['primary:original']);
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

test('ASTF-147 U-26 (BRD 17.4): a persistent eventless refusal (worktree_mismatch) is not relaunched while the input fingerprint is unchanged, and recovers at once when it changes; never Blocked', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'ship_owed', behaviour: { 'gate ship-ready': 'refuse_noevent' } }, { key: 'T2' }]);
  writeFileSync(join(dir, 'fp'), 'a');
  const over = { fingerprint: () => readFileSync(join(dir, 'fp'), 'utf8') };
  const { J, out } = await tickN(dir, 7, over);
  const gates = (J) => Object.values(J.ops).filter((o) => o.ticket === 'T1' && o.op === 'gate.ship-ready');
  assert.equal(gates(J).length, 1, 'one equivalent launch, never one per tick');
  assert.deepEqual([gates(J)[0].result.outcome, gates(J)[0].result.cause], ['nothing_ran', 'worktree_mismatch']);
  assert.equal(J.blocked.T1, undefined, 'never a Block');
  assert.deepEqual([out.tickets.T1.parked, out.tickets.T1.cause], ['no_effect_unchanged', 'worktree_mismatch']);
  assert.ok(J.ship_ready.T2, 'the independent peer advanced');
  const wj = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8')); delete wj.behaviour.T1['gate ship-ready']; writeFileSync(join(dir, 'world.json'), JSON.stringify(wj)); // the mismatch is repaired...
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.kind === 'gate ship-ready'), 1, '...but nothing relaunches until an input changed');
  writeFileSync(join(dir, 'fp'), 'b'); // ...and the worktree input changed
  const J2 = await settleAll(dir, over);
  assert.ok(J2.ship_ready.T1, 'recovered immediately once the fingerprint changed');
});

test('ASTF-147 U-26: the real input fingerprint (HEAD, tracked content, untracked names) parks an unchanged permanent refusal and re-arms on each real change', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'ship_owed', behaviour: { 'gate ship-ready': 'refuse_noevent' } }, { key: 'T2' }]);
  const wt = join(dir, 'wt', 'T1'), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: wt }).status, 0, a.join(' '));
  git('init', '-q'); writeFileSync(join(wt, 'f.txt'), '1'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  const gates = () => Object.values(journal(dir).ops).filter((o) => o.ticket === 'T1' && o.op === 'gate.ship-ready').length;
  await tickN(dir, 4);
  assert.equal(gates(), 1, 'parked on the unchanged real fingerprint');
  writeFileSync(join(wt, 'f.txt'), '2'); // a content edit of a tracked file
  await tickN(dir, 2); await waitLive(dir);
  assert.equal(gates(), 2, 'a tracked-content change re-arms at once');
  writeFileSync(join(wt, 'f.txt'), '3'); await tickN(dir, 2); await waitLive(dir);
  assert.equal(gates(), 3, 'a second edit of the already-modified file is seen too');
  writeFileSync(join(wt, 'new.txt'), 'x'); await tickN(dir, 2); await waitLive(dir);
  assert.equal(gates(), 4, 'a new untracked file re-arms');
  await tickN(dir, 3);
  assert.equal(gates(), 4, 'and an unchanged one parks again');
});

test('ASTF-147 (BRD 17.9, 21.5): a slot holder whose worktree vanishes (its ops settled) releases its slot, so an independent peer advances', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'A', owns: ['src/x'] }, { key: 'B', owns: ['src/x/b'] }], { slots: 1 });
  await tick(opts(dir), worldDeps(dir));
  await idleExcept(dir);
  setTicketState(dir, 'A', { state: 'running', reason: 'work_live' }); // A's engine worker still runs: it keeps the slot while its op settles
  const held = await tick(opts(dir), worldDeps(dir));
  assert.ok(held.out.held?.B, `A holds the only slot: ${JSON.stringify(held.out)}`);
  await idleExcept(dir);
  rmSync(join(dir, 'wt', 'A'), { recursive: true, force: true });
  setTicketState(dir, 'A', { state: 'corrupt', reason: 'no_state' }); // the production reader's answer for a missing worktree
  const r = await tick(opts(dir), worldDeps(dir));
  assert.ok(r.out.tickets?.B?.launched, `the peer advanced past the vanished holder: ${JSON.stringify(r)}`);
  assert.equal(journal(dir).blocked.A, undefined);
});

test('ASTF-147 U-30: a reconciler that fails once is retried, reaches SHIP_READY, and the recovery is recorded', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { dispute: true, fail_reconcile: 'once' } }]);
  let now = 1e12; const over = { now: () => now };
  const first = await settleAll(dir, over);
  assert.equal(first.blocked.T1, undefined);
  assert.equal(first.ship_ready.T1, undefined);
  now += 61 * 1000;
  const J = await settleAll(dir, over);
  assert.ok(J.ship_ready.T1);
  assert.ok((J.unblocked?.T1 ?? []).some((e) => e.code === 'review_leg_failed'), JSON.stringify(J.unblocked));
});

test('ASTF-147 U-30: the only eligible second-opinion route fails once while the fallback is ineligible: retried, never Blocked', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { second_provider: { codex: 'fail_once' } } }], { routes: [CODEX_ROUTE, FABLE_ROUTE] });
  writeState(dir, 'T1', { ...readState(dir, 'T1'), builders: ['claude:provider-default'], config: { provider: 'codex', modelMap: { strong: 'codex-primary-x' } } }); // the fallback provider (claude) is ineligible
  let now = 1e12; const over = { now: () => now };
  const first = await settleAll(dir, over);
  assert.equal(first.blocked.T1, undefined, 'one provider failure is no Block even though the fallback cannot run');
  now += 61 * 1000;
  assert.ok((await settleAll(dir, over)).ship_ready.T1, 'the retry succeeded');
});

test('ASTF-147 (BRD 17.9, 18.5): a ticket whose worktree is missing idles with no launch while its independent peer advances; the restored worktree continues at once', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }, { key: 'T2' }]);
  rmSync(join(dir, 'wt', 'T1'), { recursive: true, force: true });
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T2, 'the peer advanced');
  assert.equal(Object.values(J.ops).filter((o) => o.ticket === 'T1').length, 0, 'no launch for the missing worktree');
  assert.equal(J.blocked.T1, undefined);
  assert.equal((await ticks(dir, 2)).out.tickets.T1.parked, 'worktree_missing');
  mkdirSync(join(dir, 'wt', 'T1'), { recursive: true }); // restored
  assert.ok((await settleAll(dir)).ship_ready.T1, 'continued at once, with no owner action');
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

test('ASTF-141: a usable second opinion never pins the review to an unavailable primary; another independent pair finishes it', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { fail_primary: 'once' } }], { routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-b' }, FABLE_ROUTE] });
  const S = readState(dir, 'T1'); S.config.modelMap.strong = ['claude-strong-x', { provider: 'codex', model: 'codex-b' }]; writeState(dir, 'T1', S);
  const now = 1e12;
  assert.ok((await settleAll(dir, { now: () => now })).ship_ready.T1, 'finished while the preferred primary still cools');
  const legs = effects(dir).filter((e) => e.kind === 'agent' && e.leg !== 'reconcile').map((e) => `${e.leg} ${e.provider}`);
  assert.deepEqual(legs.sort(), ['primary claude', 'primary codex', 'second claude', 'second codex']);
});

test('an unmapped builder tier (provider-default) of a reviewer provider parks the ticket before any review leg, naming the fix (ASTF-215: never a Block)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed' }, { key: 'T2', phase: 'review_owed' }, { key: 'T3' }], { routes: [CODEX_ROUTE, FABLE_ROUTE] });
  for (const [k, b] of [['T1', 'claude:provider-default'], ['T2', 'codex:provider-default']]) { const S = readState(dir, k); S.builders = [b]; writeState(dir, k, S); }
  const J = await settleAll(dir);
  assert.deepEqual([J.parked.T1?.code, J.blocked.T1], ['reviewer_independence_unmapped_builder', undefined]);
  assert.match(J.parked.T1.reason, /modelMap/);
  assert.equal(count(dir, (e) => e.ticket === 'T1' && e.kind === 'agent'), 0, 'T1: no review leg ran');
  // ASTF-141: an eligible configured alternate takes the ineligible first route's place
  assert.ok(J.ship_ready.T2, 'T2 is reviewed by the eligible alternate');
  assert.equal(count(dir, (e) => e.ticket === 'T2' && e.kind === 'agent' && e.provider === 'codex'), 0);
  assert.ok(J.ship_ready.T3);
  const only = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes: [CODEX_ROUTE] });
  const So = readState(only, 'T1'); So.builders = ['codex:provider-default']; writeState(only, 'T1', So);
  assert.equal((await settleAll(only)).parked.T1?.code, 'reviewer_independence_unmapped_builder', 'no eligible second route at all');
  assert.equal(count(only, (e) => e.kind === 'agent'), 0);
  // only the reviewers ACTUALLY launched count: an unused Codex fallback never Blocks a ticket whose reviewers are independent
  const dir2 = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes: [FABLE_ROUTE, CODEX_ROUTE] });
  const S2 = readState(dir2, 'T1'); S2.builders = ['codex:provider-default']; writeState(dir2, 'T1', S2);
  assert.ok((await settleAll(dir2)).ship_ready.T1, 'review proceeds');
  assert.equal(count(dir2, (e) => e.kind === 'agent' && e.provider === 'codex'), 0);
  // the same roster when the first route fails and the Codex fallback is ineligible: ASTF-147 retries the one eligible route (paced), never a Block;
  // the ineligible fallback never launches, and the restored route finishes the review
  const dir3 = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { second_provider: { claude: 'fail' } } }], { routes: [FABLE_ROUTE, CODEX_ROUTE] });
  const S3 = readState(dir3, 'T1'); S3.builders = ['codex:provider-default']; writeState(dir3, 'T1', S3);
  let now = 1e12; const over = { now: () => now };
  const J3 = await settleAll(dir3, over);
  assert.equal(J3.blocked.T1, undefined, 'the one eligible route failing is paced, not a Block');
  assert.equal(count(dir3, (e) => e.kind === 'agent' && e.provider === 'codex'), 0, 'the ineligible fallback never launched');
  const wj = JSON.parse(readFileSync(join(dir3, 'world.json'), 'utf8')); wj.behaviour.T1.second_provider = {}; writeFileSync(join(dir3, 'world.json'), JSON.stringify(wj));
  now += 61 * 1000;
  assert.ok((await settleAll(dir3, over)).ship_ready.T1, 'the restored route resumed the ticket');
  assert.equal(count(dir3, (e) => e.kind === 'agent' && e.provider === 'codex'), 0);
});

test('a fallback second opinion the gate refuses for independence parks second_opinion_unavailable naming the gate code and reasons (ASTF-215: never a Block, never fresh legs a new review could not change)', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { second_provider: { codex: 'fail' }, 'gate review': 'refuse_claude_second' } }, { key: 'T2' }], { routes: [CODEX_ROUTE, FABLE_ROUTE] });
  const J = await settleAll(dir);
  assert.deepEqual([J.parked.T1?.code, J.blocked.T1], ['second_opinion_unavailable', undefined], JSON.stringify(J.blocked.T1));
  assert.match(J.parked.T1.reason, /reviewer_is_builder/);
  assert.equal(Object.values(J.ops).filter((o) => o.ticket === 'T1' && o.op === 'review' && o.result?.outcome === 'refused').length, 1, 'no fresh submission');
  assert.ok(J.ship_ready.T2);
});

test('uninstall works for a manifest with no or invalid routes', { skip: SKIP }, (t) => {
  const dir = world(t, [{ key: 'T1' }], { routes: [{ role: 'second_opinion', provider: 'nosuch', model: 'm-1' }] }); // ASTF-139: no route at all is valid; an unknown provider is not
  const o = { manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal'), home: join(dir, 'h') };
  assert.equal(installPlan(o, worldDeps(dir)).code, 2, 'install still refuses');
  const r = installPlan({ ...o, remove: true, write: true }, worldDeps(dir));
  assert.equal(r.code, 0);
  assert.equal(r.out.outcome, 'removed');
});

// ------------------------------------------------------------------------------------------------- ASTF-144: approved INIT to supervised dispatch

/** A real engine run that is approved (trusted START, bound DAG) but not initialized, supervised by a one-ticket manifest. */
function initWorld(t, { dagTamper = false } = {}) {
  const cfg = { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } };
  const fx = fixture(t, { commit: true, config: cfg });
  const dagRel = '.specs/plans/T-1.dag.json';
  writeFileSync(join(fx.repo, dagRel), readFileSync(fx.dagFile) + (dagTamper ? '\n' : '')); // the manifest names a DAG inside the worktree; a tampered one no longer matches the plan's digest
  for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'T-1 base']]) assert.equal(spawnSync('git', args, { cwd: fx.repo }).status, 0); // a clean checkout, as a wave worktree is
  const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).stdout.trim();
  const manifest = { schema: 'ship-ticket-wave-v2', wave_id: 'W-I', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [CODEX_ROUTE],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch, deps: [], dep_mode: 'merged', resources: [], dag: dagRel }] };
  const D = 'sha256:' + '3'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: () => ({ file: process.execPath, args: ['-e', ''], shell: false }) };
  const o = { manifestPath: join(fx.root, 'W-I.wave.json'), stateDir: join(fx.root, 'journal') };
  const J = () => JSON.parse(readFileSync(join(o.stateDir, 'W-I', 'journal.json'), 'utf8'));
  const waitOps = async () => { for (const x of Object.values(J().ops)) if (x.pgid) await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id); };
  return { fx, deps, o, J, waitOps, manifest };
}
/** A real SIGKILL of a real tick process at the named act boundary (the in-process hook cannot: a throw is caught and Blocks the ticket). */
function killedTick(fx, o, manifest, boundary) {
  const src = `const sup = await import(${JSON.stringify(fx.moduleUrl('supervisor.mjs'))}); const m = ${JSON.stringify(manifest)};
    const deps = { verifyWave: () => ({ ok: true, digest: 'sha256:' + '3'.repeat(64) }), readManifest: () => ({ ok: true, manifest: m, digest: 'sha256:' + '3'.repeat(64), problems: [] }),
      admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: process.env, verifySubscription: () => true,
      agentSpec: () => ({ file: process.execPath, args: ['-e', ''], shell: false }),
      hooks: { boundary: async (b) => { if (b === ${JSON.stringify(boundary)}) process.kill(process.pid, 'SIGKILL'); } } };
    await sup.tick(${JSON.stringify(o)}, deps);`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', src], { env: fx.env, encoding: 'utf8' });
}
const initOps = (J) => Object.values(J().ops).filter((x) => x.op === 'init');
const hasState = (fx) => spawnSync(process.execPath, [join(HERE, 'run-engine.mjs'), 'status', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1'], { encoding: 'utf8', env: fx.env }).status === 0;

test('ASTF-144: an approved run with no engine state is initialized by the tick, once, and proceeds to BUILD with no owner step (BRD 9.2, 9.8, 21.4)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { fx, deps, o, J, waitOps } = initWorld(t);
  let sup = await fx.runModule('supervisor.mjs');
  assert.equal(hasState(fx), false, 'precondition: no engine state');
  const [a, b] = await Promise.all([sup.tick(o, deps), sup.tick(o, deps)]); // a duplicate tick
  assert.ok([a, b].some((r) => r.out?.tickets?.['T-1']?.launched), JSON.stringify([a.out, b.out]));
  await waitOps();
  assert.equal(hasState(fx), true, 'the run is initialized');
  sup = await fx.runModule('supervisor.mjs'); // ASTF-131: init pinned the run; its pinned copy supervises it from here
  await sup.tick(o, deps); // settles the init op, then proceeds to BUILD (a real drive), not another init
  await waitOps();
  await sup.tick(o, deps);
  await waitOps(); // that tick launches the drive: teardown must not remove the repository while its runner still writes into it
  assert.equal(initOps(J).filter((x) => x.result?.outcome === 'ran').length, 1, 'exactly one init ran');
  assert.ok(Object.values(J().ops).some((x) => x.op === 'drive'), 'the initialized run proceeds to its BUILD drive');
  assert.equal(initOps(J).filter((x) => x.result?.outcome === 'ran').length, 1, 'still one init');
  assert.deepEqual(J().blocked, {});
  await waitOps(); // that tick launched the reviews; teardown must not race their writes
});

test('ASTF-144: a crash at the init boundary and a restart still yield exactly one initialized run', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { fx, deps, o, J, waitOps, manifest } = initWorld(t);
  let sup = await fx.runModule('supervisor.mjs');
  assert.equal(killedTick(fx, o, manifest, 'after-receipt').signal, 'SIGKILL'); // the tick process dies before the init child is released
  assert.equal(hasState(fx), false, 'the crash was before init ran');
  assert.ok(initOps(J).length >= 1 && initOps(J).every((x) => x.state !== 'recorded'), 'an unsettled init intent survives the crash');
  assert.equal(killedTick(fx, o, manifest, 'after-pid').signal, 'SIGKILL'); // dies after recording the launcher's pid, before releasing it
  assert.equal(killedTick(fx, o, manifest, 'after-release').signal, 'SIGKILL'); // the restarted tick dies right after releasing it
  await waitOps();
  sup = await fx.runModule('supervisor.mjs'); // pinned by the init that ran
  for (let i = 0; i < 4; i++) { await sup.tick(o, deps); await waitOps(); }
  assert.equal(hasState(fx), true);
  const ran = initOps(J).filter((x) => x.result?.outcome === 'ran');
  assert.equal(ran.length, 1, JSON.stringify(initOps(J).map((x) => [x.op_id, x.state, x.result?.outcome])));
  assert.ok(Object.values(J().ops).some((x) => x.op === 'drive'), 'and it proceeds to BUILD');
});

test('ASTF-168 (V-08, BRD 18.3): a reopened session lists the unfinished run in plain words and changes nothing; the explicit resume it names continues it without repeating a stage', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { fx, deps, o, J, waitOps, manifest } = initWorld(t);
  const list = () => { const r = spawnSync(process.execPath, [join(HERE, 'run-engine.mjs'), 'list', '--repo', fx.repo], { encoding: 'utf8', env: fx.env }); assert.equal(r.status, 0, r.stderr); return { text: r.stdout, ...JSON.parse(r.stdout) }; };
  assert.deepEqual(list().runs, []);
  assert.equal(killedTick(fx, o, manifest, 'after-release').signal, 'SIGKILL'); // the session ends with its operation uncollected
  await waitOps();
  const CANARY = 'ghp_CANARYsecret0123456789';
  const j = JSON.parse(readFileSync(journalPaths(o.stateDir, J().wave_id).file, 'utf8'));
  writeFileSync(journalPaths(o.stateDir, j.wave_id).file, JSON.stringify({ ...j, blocked: { 'T-1': { code: 'x', reason: CANARY } } }));
  const snapshot = () => [fx.repo, o.stateDir].flatMap((root) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => join(e.parentPath ?? e.path, e.name)).sort().map((f) => `${f} ${readFileSync(f).toString('base64')}`));
  const before = snapshot();
  const seen = list();
  assert.deepEqual(snapshot(), before, 'listing writes, locks and starts nothing');
  assert.equal(seen.runs.length, 1, seen.text);
  const [row] = seen.runs;
  assert.deepEqual([row.ticket, row.run_id, row.wave_id], ['T-1', 'run-1', j.wave_id], seen.text);
  assert.match(row.summary, /^T-1: /);
  assert.ok(row.resume.endsWith(` run --wave '${o.manifestPath}' --state-dir '${o.stateDir}'`), row.resume);
  assert.doesNotMatch(seen.text, /CANARY/);
  assert.match(row.summary, /blocked \(x\)/, 'the Blocked ticket\'s own record was read: its code is shown, its text is not');
  writeFileSync(journalPaths(o.stateDir, j.wave_id).file, JSON.stringify(j));
  for (let i = 0; i < 2; i++) { await (await fx.runModule('supervisor.mjs')).tick(o, deps); await waitOps(); } // the explicit resume
  assert.equal(initOps(J).filter((x) => x.result?.outcome === 'ran').length, 1, 'the finished init is not repeated');
});

test('ASTF-168 (BRD 17.3, 18.4): a runner attempt a dead gate left `running` is settled by the supervisor itself, never parked for the owner', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { fx, deps, o, J, waitOps } = initWorld(t);
  const step = async () => { const r = await (await fx.runModule('supervisor.mjs')).tick(o, deps); await waitOps(); return r; };
  await step();
  for (let i = 0; i < 8 && !Object.values(J().ops).some((x) => x.op === 'drive' && x.state === 'recorded'); i++) await step();
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fx.editState((S) => S.attempts.push({ attempt_id: 'att-dead', kind: 'proof', node: 'x', status: 'running', resources: [], pid: dead, pgid: dead }));
  const seen = [];
  for (let i = 0; i < 6 && fx.readState().attempts.find((x) => x.attempt_id === 'att-dead').status === 'running'; i++) { const r = await step(); seen.push([r.out.decisions, r.out.tickets]); }
  assert.equal(fx.readState().attempts.find((x) => x.attempt_id === 'att-dead').status, 'abandoned', JSON.stringify(seen.slice(-2)));
  assert.deepEqual(J().blocked, {});
});

test('ASTF-168 (BRD 17.3, 18.4): a drive and its worker killed mid-build are recovered by the next ticks, with no owner step', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { fx, deps, o, J, waitOps } = initWorld(t);
  const tick1 = async () => (await (await fx.runModule('supervisor.mjs')).tick(o, deps));
  fx.behave({ a: { hang: true } });
  await tick1(); await waitOps(); // init
  await tick1(); // the drive, whose worker hangs
  await waitFor(() => { try { return fx.readState().attempts.some((x) => x.pgid && x.status === 'launched'); } catch { return false; } }, 'the worker launched', { ms: 60000 });
  const drive = Object.values(J().ops).find((x) => x.op === 'drive'), worker = fx.readState().attempts.find((x) => x.status === 'launched');
  for (const g of [drive.pgid, worker.pgid]) try { process.kill(-g, 'SIGKILL'); } catch { /* gone */ }
  await waitFor(() => !alive(worker.pgid) && !alive(drive.pgid), 'both groups gone', { ms: 30000 });
  fx.behave({ a: { write: { 'src/a.txt': 'a1' } } });
  const seen = [];
  for (let i = 0; i < 8 && fx.readState().attempts.some((x) => x.status === 'launched'); i++) { const r = await tick1(); seen.push([r.out.decisions, r.out.tickets]); await waitOps(); }
  const S = fx.readState();
  assert.ok(!S.attempts.some((x) => x.status === 'launched'), `the lost attempt was settled: ${JSON.stringify(seen.slice(-3))}`);
  assert.deepEqual(J().blocked, {});
});

test('ASTF-144: a DAG whose digest the approved plan does not bind is refused by init, writes no state, and parks only that ticket', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { fx, deps, o, J, waitOps } = initWorld(t, { dagTamper: true });
  const sup = await fx.runModule('supervisor.mjs');
  for (let i = 0; i < 3; i++) { await sup.tick(o, deps); await waitOps(); }
  assert.equal(hasState(fx), false, 'nothing was initialized');
  assert.ok(initOps(J).length >= 1, 'init was attempted by the supervisor, and refused by the engine');
  assert.equal(initOps(J).filter((x) => x.result?.outcome === 'ran').length, 0);
  assert.deepEqual(J().blocked, {}, 'refused, never a journal Block: only this ticket waits');
  assert.equal(initOps(J).length, 1, 'ASTF-147: a refusal that cannot succeed unchanged is never relaunched');
  assert.equal(initOps(J)[0].result.outcome, 'nothing_ran');
  assert.ok(typeof initOps(J)[0].result.cause === 'string' && !/^exit /.test(initOps(J)[0].result.cause), `the engine's own refusal code is kept: ${initOps(J)[0].result.cause}`);
  const again = await sup.tick(o, deps);
  assert.equal(again.out.tickets['T-1'].parked, 'init_refused', 'only this ticket is parked, with its cause visible');
  assert.equal(initOps(J).length, 1);
});

// ------------------------------------------------------------------------------------------------- ASTF-144 follow-up: non-regular plan/DAG inputs

/** One tick in a child process with a hard timeout: a supervisor blocked on a synchronous read fails the test instead of hanging it. */
function boundedTick(fx, o, manifest, timeout = 90000) {
  const src = `const sup = await import(${JSON.stringify(fx.moduleUrl('supervisor.mjs'))}); const m = ${JSON.stringify(manifest)};
    const deps = { verifyWave: () => ({ ok: true, digest: 'sha256:' + '4'.repeat(64) }), readManifest: () => ({ ok: true, manifest: m, digest: 'sha256:' + '4'.repeat(64), problems: [] }),
      admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: process.env, verifySubscription: () => true,
      agentSpec: () => ({ file: process.execPath, args: ['-e', ''], shell: false }) };
    const r = await sup.tick(${JSON.stringify(o)}, deps); process.stdout.write(JSON.stringify(r.out));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], { env: fx.env, encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
  return { timedOut: r.error?.code === 'ETIMEDOUT', status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr };
}
const commitAll = (repo, msg) => { for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', msg]]) assert.equal(spawnSync('git', args, { cwd: repo }).status, 0); };

for (const kind of ['fifo', 'symlink']) {
  test(`ASTF-144: a ${kind} named as the DAG never blocks the supervisor or leaves the worktree; only that ticket parks, an independent peer proceeds (BRD 11.5, 17.4, 21.5, 21.7)`, { skip: SKIP || process.platform === 'win32', timeout: 300000 }, async (t) => {
    const cfg = { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } };
    const fx = fixture(t, { commit: true, config: cfg }), fx2 = fixture(t, { commit: true, config: cfg });
    assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0); // the peer T-1: initialized, so its next step is a drive
    commitAll(fx.repo, 'T-1 base');
    mkdirSync(join(fx2.repo, '.specs', 'plans'), { recursive: true });
    writeFileSync(join(fx2.repo, '.specs', 'plans', 'T-2.md'), readFileSync(join(fx2.repo, '.specs', 'plans', 'T-1.md')));
    const dagRel = '.specs/plans/T-2.dag.json';
    if (kind === 'fifo') assert.equal(spawnSync('mkfifo', [join(fx2.repo, dagRel)]).status, 0);
    else symlinkSync(fx2.dagFile, join(fx2.repo, dagRel)); // a real DAG, but outside the worktree
    commitAll(fx2.repo, 'T-2 base');
    const branchOf = (repo) => spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
    const tk = (key, repo, dag) => ({ key, plan: `.specs/plans/${key === 'T-2' ? 'T-2' : 'T-1'}.md`, run_id: 'run-1', worktree: repo, branch: branchOf(repo), deps: [], dep_mode: 'merged', resources: [], ...(dag ? { dag } : {}) });
    const manifest = { schema: 'ship-ticket-wave-v2', wave_id: 'W-F', endpoint: 'SHIP_READY', heavy_slots: 2, review_routes: [CODEX_ROUTE], tickets: [tk('T-1', fx.repo), tk('T-2', fx2.repo, dagRel)] };
    const o = { manifestPath: join(fx.root, 'W-F.wave.json'), stateDir: join(fx.root, 'journal') };
    const r = boundedTick(fx, o, manifest);
    assert.equal(r.timedOut, false, 'the tick returned: a FIFO or foreign path did not block the supervisor');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.out.tickets['T-2'].parked, 'init_input_invalid', JSON.stringify(r.out.tickets));
    assert.ok(r.out.tickets['T-1'].launched, `the independent peer advanced: ${JSON.stringify(r.out.tickets)}`);
    const ops = Object.values(JSON.parse(readFileSync(join(o.stateDir, 'W-F', 'journal.json'), 'utf8')).ops);
    assert.equal(ops.filter((x) => x.ticket === 'T-2').length, 0, 'nothing was launched for the invalid ticket');
    await waitFor(() => ops.filter((x) => x.pgid).every((x) => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid)), 'peer ops'); // teardown: no process outlives the test
  });
}

// ------------------------------------------------------------------------------------------------- ASTF-152: V-01, a single task is a batch of one

test('ASTF-152 V-01: a single task is a batch of one: the Engine takes it from approved INIT to a verified SHIP_READY with no model-issued command, one transition per stage across a real kill and a duplicate tick', { skip: SKIP, timeout: 600000 }, async (t) => {
  const { fx, deps, o, J, waitOps, manifest } = initWorld(t);
  const arts = join(fx.root, 'arts');
  mkdirSync(arts);
  const agent = join(fx.root, 'agent.cjs'); // the dispatched reviewers: each answers with the artifact the test placed for its leg (the model's only work)
  writeFileSync(agent, `const fs = require('node:fs'); let p = ''; process.stdin.on('data', (c) => { p += c; }); process.stdin.on('end', () => {
    const leg = /leg (\\w+)/.exec(p)?.[1] || 'rca', kind = /# ship-ticket (\\w+) review/.exec(p)?.[1] || 'rca';
    const f = ${JSON.stringify(arts)} + '/' + leg + '-' + kind + '.json';
    const out = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : JSON.stringify({ hypothesis: 'h', evidence: [], differs: '', path: 'blocked' });
    process.stdout.write(process.argv[2] === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: out } }) + '\\n'
      : JSON.stringify({ type: 'result', is_error: out.includes('provider_error'), result: out })); });`);
  deps.agentSpec = (plan) => ({ file: process.execPath, args: [agent, plan.provider], shell: false });
  const S = () => JSON.parse(readFileSync(fx.stateFile(), 'utf8'));
  let last = null;
  const go = async (until, max = 40) => {
    for (let i = 0; i < max; i++) {
      const sup = await fx.runModule('supervisor.mjs'); // ASTF-131: the run's pinned copy once init pinned it
      const r = await sup.tick(o, deps);
      last = r.out.tickets;
      await waitOps();
      if (until(J(), r)) return r;
    }
    throw new Error(`not reached: ${JSON.stringify({ last, blocked: J().blocked, ops: Object.values(J().ops).map((x) => [x.op_id, x.state, x.result?.outcome ?? null, x.launched ?? null]), cfg: { provider: S().config.provider, mm: S().config.modelMap }, gates: S().events.filter((e) => e.type === 'GATE').map((e) => [e.gate, e.ok, e.code]) })}`);
  };
  const ran = (op) => (J) => Object.values(J.ops).some((x) => x.op === op && x.state === 'recorded' && ['ran', 'collected'].includes(x.result?.outcome));
  // a real SIGKILL of the first tick right after it released the init child; the restart settles it and proceeds
  assert.equal(killedTick(fx, o, manifest, 'after-release').signal, 'SIGKILL');
  await waitOps();
  await go((j) => Object.values(j.ops).some((x) => x.op === 'drive')); // the drive has finished, its tick not yet settled it: no review leg has started
  // the run is now the supervisor's: a hand-run gate is refused by the Engine (naming the wave), and changes nothing
  const hand = fx.gate('ship-ready', {});
  assert.equal(hand.out?.code, 'supervised_run', hand.stdout + hand.stderr);
  // the model's only work: the reviewers' findings for the candidate the Engine built
  const c = fx.candidate();
  const p = primaryReview(c), s = secondOpinion(c);
  writeFileSync(join(arts, 'primary-original.json'), JSON.stringify(p));
  writeFileSync(join(arts, 'second-original.json'), JSON.stringify(s));
  writeFileSync(join(arts, 'reconcile-original.json'), JSON.stringify({ kind: 'original', review_execution: 'rx-1', primary: { ...p, reviewer_identity: 'claude:claude-strong-x' },
    second_opinion: { ...s, route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' }, reconciliation: { dispositions: [] } }));
  const sup = await fx.runModule('supervisor.mjs');
  await Promise.all([sup.tick(o, deps), sup.tick(o, deps)]); // a duplicate tick: one journal lock, one effect
  await waitOps();
  await go((j, r) => r.out.decisions?.['T-1'] === 'ship_ready'); // no publication authorized: the Engine's SHIP_READY is the hand-over
  assert.deepEqual(J().blocked, {});
  const ops = Object.values(J().ops);
  const recorded = (op) => ops.filter((x) => x.op === op && x.state === 'recorded' && ['ran', 'collected'].includes(x.result?.outcome));
  assert.equal(recorded('init').length, 1, 'one init');
  assert.equal(recorded('review').length, 1, 'one review collected');
  assert.equal(recorded('gate.ship-ready').length, 1, 'one ship-ready decision');
  // every gate the engine recorded was issued by a supervisor op: nothing else ever ran one
  const gates = S().events.filter((e) => e.type === 'GATE' && e.ok !== false).map((e) => e.gate);
  assert.deepEqual([gates.filter((g) => g === 'review').length, gates.filter((g) => g === 'ship-ready').length], [1, 1], `one transition per stage: ${JSON.stringify(gates)}`);
  assert.equal(S().review_chain.length, 1, 'one review in the chain');
  assert.equal(S().ship_ready?.candidate_id, c, 'SHIP_READY is accepted for exactly the reviewed candidate');
  const entry = await (await fx.runModule('supervisor.mjs')).run(o, { ...deps, runPaceMs: 50 });
  assert.deepEqual([entry.code, entry.out.outcome, entry.out.tickets['T-1']], [2, 'settled', 'ship_ready'], JSON.stringify(entry.out)); // `run` ends at the hand-over and adds no stage
  assert.equal(Object.values(J().ops).length, ops.length, 'a later `run` repeats nothing');
  // ASTF-170: the same driver run, from init, left the whole metric set with no run-log command
  const rows = measured(commonLogDir(fx.repo), 'T-1');
  for (const want of ['milestone:plan_approved', 'milestone:ship_ready', 'stage:build', 'stage:review', 'model_call:engine', 'model_call:supervisor', 'gate_call:prove', 'review_verdict:original'])
    assert.ok(seen(rows).includes(want), `${want} in ${seen(rows)}`);
});

// ------------------------------------------------------------------------------------------------- ASTF-152: `run` waits for what is waiting, and releases the run

test('ASTF-152: `run` never ends `stalled` inside an admission back-off: a held drive is a wait it keeps making ticks through', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', behaviour: { drive: 'held' } }]);
  let sleeps = 0;
  const sleep = async () => { if (++sleeps > 12) throw new Error('STILL_WAITING'); await waitLive(dir); };
  await assert.rejects(SUP.run(opts(dir), { ...worldDeps(dir, { now: () => 1e12 }), sleep, runPaceMs: 0 }), /STILL_WAITING/, 'run kept waiting (RUN_STALLED_TICKS is 3): it did not return a stall');
  assert.deepEqual(journal(dir).blocked, {}, 'an admission hold is never a Block');
});

test('ASTF-147: `run` never ends `stalled` inside a failed-provider back-off: it keeps making ticks through the wait, and the ticket is never Blocked', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { fail_primary: true } }]);
  let sleeps = 0;
  const sleep = async () => { if (++sleeps > 12) throw new Error('STILL_WAITING'); await waitLive(dir); };
  await assert.rejects(SUP.run(opts(dir), { ...worldDeps(dir, { now: () => 1e12 }), sleep, runPaceMs: 0 }), /STILL_WAITING/, 'run kept waiting (RUN_STALLED_TICKS is 3): it did not return a stall');
  assert.equal(journal(dir).blocked.T1, undefined, 'a provider failure is never a Block');
});

test('ASTF-152: a wave without publication hands the ticket over at the Engine\'s SHIP_READY: the supervisor releases the run (its marker goes), and takes it again if the state regresses', { skip: SKIP, timeout: 120000 }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const marker = join(dir, 'runs', 'T1.supervised.json');
  await tick(opts(dir), worldDeps(dir));
  assert.ok(existsSync(marker), 'the supervisor manages the ticket it steps');
  await waitLive(dir);
  setTicketState(dir, 'T1', { state: 'ship_ready', reason: 'ship_ready' });
  await tick(opts(dir), worldDeps(dir));
  assert.equal(existsSync(marker), false, 'handed over: the owner\'s archive and gates are no longer refused');
  setTicketState(dir, 'T1', { state: 'pending', reason: 'resumable' });
  await waitLive(dir);
  await tick(opts(dir), worldDeps(dir));
  assert.ok(existsSync(marker), 'a regressed state is the supervisor\'s again');
});

test('ASTF-152: a refused INIT is reported by `run` as that ticket\'s blocker (parked init_refused, with its cause), not retried silently as a hold', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { fx, deps, o, waitOps } = initWorld(t, { dagTamper: true }); // the DAG the manifest names no longer matches the approved plan: init refuses it
  void fx;
  const r = await SUP.run(o, { ...deps, runPaceMs: 20, sleep: async () => { await waitOps(); } });
  assert.equal(r.out.outcome, 'stalled', JSON.stringify(r.out));
  assert.equal(r.out.tickets['T-1'], 'parked:init_refused', JSON.stringify(r.out));
  assert.equal(r.out.reasons['T-1'].parked, 'init_refused');
});

// ------------------------------------------------------------------------------------------------- ASTF-139: proportional review in the supervised path

/** The agent launches in order. The two first-round reviewers run concurrently, so their own order is not a fact: primary is listed first. */
const agentLegs = (dir, key = 'T1') => {
  const legs = effects(dir).filter((e) => e.kind === 'agent' && e.ticket === key).map((e) => `${e.leg}:${e.review_kind}`);
  const i = legs.indexOf('second:original');
  if (i >= 0 && legs[i + 1] === 'primary:original') [legs[i], legs[i + 1]] = [legs[i + 1], legs[i]];
  return legs;
};
const gitIn = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' });
/** A world whose ticket worktree is a real repository with a recorded classification (what the engine binds at init). */
function classedWorld(t, { cx = 'low', severity = 'STANDARD', decl = false, routes, behaviour } = {}) {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', ...(behaviour ? { behaviour } : {}) }], routes ? { routes } : undefined);
  const wt = join(dir, 'wt', 'T1');
  gitIn(wt, 'init', '-q', '-b', 'main');
  if (decl) { mkdirSync(join(wt, '.ship-ticket'), { recursive: true }); writeFileSync(join(wt, '.ship-ticket/risk-paths.json'), JSON.stringify({ version: 1, classes: [{ name: 'auth', floor: 'ELEVATED', globs: ['src/auth/**'] }] })); }
  writeFileSync(join(wt, 'README.md'), 'x'); gitIn(wt, 'add', '-A'); gitIn(wt, 'commit', '-q', '-m', 'base');
  const base = gitIn(wt, 'rev-parse', 'HEAD').stdout.trim().slice(0, 12);
  const line = `risk-floor: floor=${severity}; classes=none; claimed=${severity}; ai=${severity}; final=${severity}; paths=1; matched=0; base=${base}; head=planned; declaration=none`;
  writeState(dir, 'T1', { ...readState(dir, 'T1'), classification: { complexity: cx, severity, base, line, debate_attested: true } });
  writeFileSync(join(wt, 'a.txt'), 'change');
  return { dir, wt };
}

test('ASTF-139 supervised: an explicit low + STANDARD task launches ONE reviewer (no second, no reconcile) and reaches SHIP_READY', { skip: SKIP }, async (t) => {
  const { dir } = classedWorld(t);
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  assert.deepEqual(agentLegs(dir), ['primary:original'], 'one reviewer launch, nothing else');
  assert.equal(J.ops['rtest:T1:review.second:rx-1'], undefined);
});

test('ASTF-139 supervised: anything not explicitly low + STANDARD launches both reviewers (no classification, medium, ELEVATED); a clean agreement launches no reconcile model (ASTF-140)', { skip: SKIP }, async (t) => {
  for (const o of [{ cx: 'medium' }, { severity: 'ELEVATED' }, { cx: 'high' }]) {
    const { dir } = classedWorld(t, o);
    const J = await settleAll(dir);
    assert.ok(J.ship_ready.T1, JSON.stringify(o) + JSON.stringify(J.blocked));
    assert.deepEqual(agentLegs(dir), ['primary:original', 'second:original'], JSON.stringify(o));
  }
  const dir = world(t, [{ key: 'T1', phase: 'review_owed' }]); // a run with no recorded classification: the full treatment
  assert.ok((await settleAll(dir)).ship_ready.T1);
  assert.deepEqual(agentLegs(dir), ['primary:original', 'second:original']);
});

test('ASTF-139 supervised: a change that reclassifies the task up before review launches both reviewers (the raise updates the obligations)', { skip: SKIP }, async (t) => {
  const { dir, wt } = classedWorld(t, { decl: true, });
  mkdirSync(join(wt, 'src/auth'), { recursive: true }); writeFileSync(join(wt, 'src/auth/guard.txt'), 'g'); // a declared sensitive path changed
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  assert.deepEqual(agentLegs(dir), ['primary:original', 'second:original']);
});

test('ASTF-139 supervised: a sensitivity fact the engine holds (a risk label) keeps the second reviewer even when the plan records low', { skip: SKIP }, async (t) => {
  const { dir } = classedWorld(t, { });
  writeState(dir, 'T1', { ...readState(dir, 'T1'), risk_labels: ['auth'] });
  assert.ok((await settleAll(dir)).ship_ready.T1);
  assert.deepEqual(agentLegs(dir), ['primary:original', 'second:original']);
});

test('ASTF-139 supervised: a duplicate reviewer model is refused before ANY launch when two reviews are owed, and is moot for one', { skip: SKIP }, async (t) => {
  const same = [{ role: 'second_opinion', provider: 'claude', model: 'claude-strong-x' }]; // the primary runs claude:claude-strong-x
  const full = classedWorld(t, { cx: 'medium', routes: same });
  const J = await settleAll(full.dir);
  assert.ok(J.parked.T1 && !J.blocked.T1, 'the ticket parks, not shipped');
  assert.equal(J.ship_ready.T1, undefined);
  assert.deepEqual(agentLegs(full.dir), [], 'no reviewer was launched');
  // the gate's own predicate: the same provider and model with a different suffix is the same reviewer, refused before any launch
  const suffixed = classedWorld(t, { cx: 'medium', routes: [{ role: 'second_opinion', provider: 'claude', model: 'claude-strong-x:relay' }] });
  const Js = await settleAll(suffixed.dir);
  assert.deepEqual([Js.parked.T1?.code, Js.blocked.T1], ['second_opinion_not_distinct', undefined], JSON.stringify(Js.blocked));
  assert.deepEqual(agentLegs(suffixed.dir), [], 'no reviewer was launched');
  const light = classedWorld(t, { routes: same });
  assert.ok((await settleAll(light.dir)).ship_ready.T1, 'one reviewer has no second to duplicate');
  assert.deepEqual(agentLegs(light.dir), ['primary:original']);
});

test('ASTF-139 supervised: a light task with findings goes through the existing disposition, repair and confirmation path with ONE reviewer each time (no debate, no second)', { skip: SKIP }, async (t) => {
  const { dir } = classedWorld(t, { behaviour: { outcomes: { original: 'FAIL', confirmation: 'PASS' } } });
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  assert.deepEqual(agentLegs(dir), ['primary:original', 'reconcile:original', 'primary:confirmation']);
});

// ------------------------------------------------------------------------------------------------- ASTF-148 (follow-up): INIT, recurrence, per-node attribution

test('ASTF-215 (D10): a hung INIT (no engine state exists yet) is never signalled for its silence, never Blocked; it stays the one live init op', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { fx, deps, o, J } = initWorld(t);
  const clock = { now: 5_000_000 };
  const over = { ...deps, now: () => clock.now, stallQuietMs: 60_000, groupCpu: () => '1:0.01',
    admitted: (argv) => (argv.includes('init') ? { file: process.execPath, args: ['-e', 'setTimeout(() => {}, 9e5)'], shell: false } : deps.admitted(argv)) }; // the init command hangs
  const kill = () => { try { for (const x of initOps(J)) if (x.pgid) try { process.kill(-x.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* no journal */ } };
  t.after(kill);
  const sup = await fx.runModule('supervisor.mjs');
  const first = await sup.tick(o, over);
  await waitFor(() => initOps(J).length === 1 && initOps(J)[0].pgid, `the init op was launched: ${JSON.stringify(first.out)}`);
  const i1 = initOps(J)[0];
  for (let i = 0; i < 12; i++) { clock.now += 25_000; await sup.tick(o, over); }
  assert.ok(alive(i1.pgid), 'never signalled');
  assert.equal(J().ops[i1.op_id].state, 'acted');
  assert.equal(initOps(J).length, 1, 'never a second init beside it');
  assert.deepEqual(J().blocked, {}, 'never a Block');
});

test('ASTF-171: a crashed RCA call is made again; a repeat is a recorded Factory defect, never an unresolved op', { skip: SKIP }, async (t) => {
  const crash = () => Object.assign(new Error('factory_fault: crashed'), { code: 'factory_fault', fault: { error: 'TypeError', frames: ['gate.mjs:1'] } });
  const make = () => world(t, [{ key: 'T1', phase: 'confirmation_fail', chain: THIRD_A, behaviour: { rca: RCA_REPLY } }]);
  let calls = 0;
  const J = await settleAll(make(), { rca: async () => { calls += 1; if (calls === 1) throw crash(); return { repair: 'rca-x' }; } });
  assert.equal(calls, 2);
  assert.equal(J.blocked.T1, undefined);
  const J2 = await settleAll(make(), { rca: async () => { throw crash(); } });
  assert.equal(J2.blocked.T1.code, 'factory_defect');
  assert.deepEqual(Object.values(J2.defects).map((d) => [d.confidence, d.tracking, d.occurrences]), [['confirmed', 'pending', 2]]);
});

// ------------------------------------------------------------------------------------------------- ASTF-140: deterministic agreement, targeted debate only for disputes

const disputedIds = (dir) => { try { return readFileSync(join(dir, 'disputed.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).ids); } catch { return []; } };
const cls140 = (t, behaviour) => classedWorld(t, { cx: 'medium', behaviour });

test('ASTF-140: two clean reviews launch NO reconcile model (two launches, never three) and the review is accepted', { skip: SKIP }, async (t) => {
  const { dir } = cls140(t, {});
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  // the two legs launch concurrently, so their effect order is not fixed: exactly those two launches, in either order
  assert.deepEqual(agentLegs(dir).sort(), ['primary:original', 'second:original']);
  assert.equal(J.ops['rtest:T1:review.reconcile:rx-1'], undefined, 'no reconcile op was ever created');
  assert.deepEqual(disputedIds(dir), []);
});

test('ASTF-140: a finding both reviewers raise identically is AGREED deterministically (no model), keeps both reviewers\' evidence and the reviewers\' own fix as its approach, and is repaired and confirmed', { skip: SKIP }, async (t) => {
  const { dir } = cls140(t, { outcomes: { original: 'FAIL', confirmation: 'PASS' }, second_outcomes: { original: 'FAIL' } });
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  assert.ok(!agentLegs(dir).includes('reconcile:original'), JSON.stringify(agentLegs(dir)));
  const input = JSON.parse(readFileSync(J.ops['rtest:T1:review:rx-1'].files.input, 'utf8'));
  assert.deepEqual(input.reconciliation.dispositions.map((d) => [d.finding_id, d.source, d.disposition]).sort(), [['f1', 'primary', 'fix'], ['s1', 'codex:codex-strong-5', 'fix']]);
  assert.equal(input.primary.findings[0].id, 'f1', 'the original findings are carried unchanged');
  assert.equal(input.second_opinion.findings[0].id, 's1');
  assert.ok(agentLegs(dir).includes('primary:confirmation'), 'the agreed fix went through the existing repair and confirmation');
});

test('ASTF-140: a material disagreement gets ONE targeted exchange that decides exactly the disputed findings, with evidence', { skip: SKIP }, async (t) => {
  const { dir } = cls140(t, { dispute: true }); // the second reviewer raises s1 elsewhere, the primary passes
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  assert.deepEqual(agentLegs(dir), ['primary:original', 'second:original', 'reconcile:original'], 'exactly one exchange');
  assert.deepEqual(disputedIds(dir), [['s1']]);
  const prompt = readFileSync(J.ops['rtest:T1:review.reconcile:rx-1'].files.prompt, 'utf8');
  assert.match(prompt, /Decide ONLY the disputed findings/);
  assert.doesNotMatch(prompt, /reviewed_paths":null,"reasoned_exclusions":null.*"findings"/, 'the reviews are not repeated');
  const input = JSON.parse(readFileSync(J.ops['rtest:T1:review:rx-1'].files.input, 'utf8'));
  const row = input.reconciliation.dispositions.find((d) => d.finding_id === 's1');
  assert.match(row.disposition, /^reject/);
  assert.ok(row.evidence, 'a rejection carries its evidence');
});

test('ASTF-140: an exchange that leaves a disputed finding undecided is refused (the ticket alone is Blocked); nothing reaches the gate', { skip: SKIP }, async (t) => {
  const { dir } = cls140(t, { dispute: true, omit: true });
  const J = await settleAll(dir);
  assert.equal(J.blocked.T1?.code, 'review_input_invalid', JSON.stringify(J.blocked));
  assert.equal(count(dir, (e) => e.kind === 'gate review'), 0);
});

test('ASTF-140 (ASTF-127 residual): the confirmation names every finding the repaired review rejected, with what the rejection rested on, and none when nothing was rejected', { skip: SKIP }, async (t) => {
  const chain = [{ review_execution: 'rx-1', kind: 'original', outcome: 'FAIL', fix_findings: ['f1'], write_set: ['src/a.txt'],
    findings: [{ id: 'f1', source: 'primary', paths: ['src/a.txt'], disposition: 'fix' },
      { id: 'r1', source: 'primary', paths: ['src/a.txt'], disposition: 'reject — factually wrong' },
      { id: 'r2', source: 'primary', paths: ['docs/elsewhere.md'], disposition: 'reject — out of scope' }] }, { review_execution: 'rx-1', kind: 'repair' }];
  const dir = world(t, [{ key: 'T1', phase: 'confirmation_owed', chain }]);
  const J = await settleAll(dir);
  const prompt = readFileSync(J.ops['rtest:T1:confirmation.primary:rx-1'].files.prompt, 'utf8');
  assert.match(prompt, /revalidated_rejections/);
  assert.match(prompt, /"primary:r1"/);
  assert.match(prompt, /"primary:r2"/, 'every rejection of the repaired review is re-assessed: one can rest on code the repair never wrote');
  const clean = world(t, [{ key: 'T1', phase: 'confirmation_owed', chain: [{ ...chain[0], findings: [chain[0].findings[0]] }, chain[1]] }]);
  const Jc = await settleAll(clean);
  assert.doesNotMatch(readFileSync(Jc.ops['rtest:T1:confirmation.primary:rx-1'].files.prompt, 'utf8'), /revalidated_rejections/);
});

test('ASTF-140 key-order probe: a reconciler that echoes the primary artifact with its object keys in another order is accepted (content, not serialized text); a changed value is still refused', { skip: SKIP }, async (t) => {
  const { dir } = cls140(t, { dispute: true, reorder: true });
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  assert.deepEqual(agentLegs(dir), ['primary:original', 'second:original', 'reconcile:original']);
  const forged = cls140(t, { dispute: true, tamper: true }); // tamper: the echoed primary is a different artifact
  const Jf = await settleAll(forged.dir);
  assert.equal(Jf.blocked.T1?.code, 'review_input_invalid', JSON.stringify(Jf.blocked));
});

test('ASTF-140: two findings with different claims are NOT agreement: they go to the one targeted exchange (never an automatic repair); the same-file case is the gate unit test', { skip: SKIP }, async (t) => {
  const { dir } = cls140(t, { outcomes: { original: 'FAIL', confirmation: 'PASS' }, second_outcomes: { original: 'FAIL' }, second_other: true, dispute: true });
  // second_other puts s1 elsewhere with another claim; the primary's f1 stays at src/a.txt: both disputed
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  assert.deepEqual(agentLegs(dir).slice(0, 3), ['primary:original', 'second:original', 'reconcile:original']);
  assert.deepEqual(disputedIds(dir)[0].sort(), ['f1', 's1']);
});

test('ASTF-140: a rejection decided in the exchange reaches the confirmation with what it rested on', { skip: SKIP }, async (t) => {
  const { dir } = cls140(t, { dispute: true, outcomes: { original: 'FAIL', confirmation: 'PASS' } });
  const J = await settleAll(dir);
  assert.ok(J.ship_ready.T1, JSON.stringify(J.blocked));
  const prompt = readFileSync(J.ops['rtest:T1:confirmation.primary:rx-1'].files.prompt, 'utf8');
  assert.match(prompt, /revalidated_rejections/);
  assert.match(prompt, /"rested_on":"src\/a\.txt line 1 shows the guard exists"/, 'the rejection and the evidence it rested on');
});

// ------------------------------------------------------------------------------------------------- ASTF-140: the ASTF-139 residuals, through the real engine
const raisedWave = (t) => realWave(t, { securityPolicy: 2, catalogDigest: SP.loadCatalog().digest, controlCoverage: [], modelMap: { strong: ['claude-strong-x', 'claude-strong-y'], inherit: 'claude-build-5' } },
  { a: { write: { 'src/ledger/entry.txt': 'a1' } } }, [{ id: 'a', writes: ['src/ledger/entry.txt'] }], { routes: [], light: true });

test('ASTF-216: a recorded ship refusal for missing debate recovers by challenging the raised run', { skip: SKIP }, async (t) => {
  const w = raisedWave(t);
  assert.equal(w.fx.cli('drive').status, 0);
  const reassess = w.fx.gate('reassess', {});
  assert.equal(reassess.status, 0, reassess.stdout);
  const review = w.fx.gate('review', passReview('rx-1', w.fx.candidate()));
  assert.equal(review.status, 0, review.stdout);
  assert.equal(w.fx.gate('ship-ready', {}).out.code, 'planning_debate_missing');
  assert.equal(w.S().events.filter(e => e.gate === 'ship-ready').at(-1).code, 'planning_debate_missing');
  w.art('rca-rca', { v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: w.S().plan_digest, verdict: 'AGREE', findings: [] });
  await w.run(() => w.S().events.some(e => e.gate === 'ship-ready' && e.ok), 12);
  assert.equal(w.S().challenges.at(-1).verdict, 'AGREE');
  await w.run(() => true, 1);
});

test('ASTF-208: under a route override the planning challenger follows its order and an untried alternate is asked at once', { skip: SKIP }, async (t) => {
  const w = raisedWave(t);
  mkdirSync(join(w.o.stateDir, 'W-R'), { recursive: true });
  writeFileSync(join(w.o.stateDir, 'W-R', 'journal.json'), JSON.stringify({ ...readJournal(journalPaths(w.o.stateDir, 'W-R'), 'W-R'),
    review_override: { manifest_digest: w.deps.readManifest().digest, // as `handover --review-routes` records it: an unbound override belongs to one manifest
      routes: ['claude-strong-y', 'claude-strong-x'].map((model) => ({ role: 'plan_challenger', provider: 'claude', model })) } }));
  w.down('claude-strong-y');
  assert.equal(w.fx.cli('drive').status, 0);
  assert.equal(w.fx.gate('reassess', {}).status, 0);
  assert.equal(w.fx.gate('review', passReview('rx-1', w.fx.candidate())).status, 0);
  assert.equal(w.fx.gate('ship-ready', {}).out.code, 'planning_debate_missing');
  w.art('rca-rca', { v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: w.S().plan_digest, verdict: 'AGREE', findings: [] });
  await w.run(() => w.S().challenges?.length === 1, 12);
  assert.deepEqual(w.launches().filter((l) => l.startsWith('rca ')).map((l) => l.split(':').at(-1)), ['claude-strong-y', 'claude-strong-x']);
});

test('ASTF-216: a recorded ship refusal for a missing second reviewer recovers through raise-review', { skip: SKIP }, async (t) => {
  const w = realWave(t, { modelMap: { strong: ['claude-strong-x', 'claude-strong-y'], inherit: 'claude-build-5' } }, undefined, undefined, { routes: [], light: true });
  assert.equal(w.fx.cli('drive').status, 0);
  const cand = w.fx.candidate();
  const review = w.fx.gate('review', passReview('rx-1', cand, { second_opinion: undefined }));
  assert.equal(review.status, 0, review.stdout);
  // The risk floor covers all changed paths, including the session log excluded from the candidate.
  writeFileSync(join(w.fx.repo, 'session-log.md'), 'ledger');
  assert.equal(w.fx.candidate(), cand);
  assert.equal(w.fx.gate('ship-ready', {}).out.code, 'second_review_missing');
  assert.equal(w.S().events.filter(e => e.gate === 'ship-ready').at(-1).code, 'second_review_missing');
  w.art('primary-original', { ...primaryReview(cand), deviation_rows: [{ id: 'raise-review', outcome: 'PASS', evidence: 'nothing to correct' }] });
  w.art('second-original', secondOpinion(cand));
  await w.run(() => w.S().events.some(e => e.gate === 'ship-ready' && e.ok), 24);
  assert.ok(w.S().review_chain.at(-1).second_opinion_route);
  await w.run(() => true, 1);
});

test('ASTF-216: a new challenge finding does not replace an earlier unresolved one', () => {
  const first = { id: 'C1', status: 'new', severity: 'major', note: 'original' };
  const rounds = [{ findings: [first] }, { findings: [{ id: 'C1', status: 'maintained', note: 'updated' }] },
    { findings: [{ ...first, id: 'C2' }] }];
  assert.equal(openChallengeFindings(rounds).get('C1').note, 'updated');
  rounds.push({ findings: [{ id: 'C1', status: 'confirmed' }] });
  assert.deepEqual([...openChallengeFindings(rounds).keys()], ['C2']);
});

test('ASTF-216: a minor note carries forward only if the finding becomes standing', () => {
  const rounds = [{ findings: [{ id: 'C1', status: 'new', severity: 'minor', note: 'explain the boundary' }] }];
  assert.equal(openChallengeFindings(rounds).size, 0);
  rounds.push({ findings: [{ id: 'C1', status: 'maintained' }] });
  assert.equal(openChallengeFindings(rounds).get('C1').note, 'explain the boundary');
  rounds.push({ findings: [{ id: 'C1', status: 'conceded' }] });
  assert.equal(openChallengeFindings(rounds).size, 0);
});

test('ASTF-216: a recurring major takes a changed approach and an eligible alternate challenger before parking', { skip: SKIP }, async (t) => {
  const w = raisedWave(t);
  for (const i of [1, 2, 3, 4]) {
    w.art('rca-rca', { v: 1, request_id: `post-start-${i}`, plan_version: `v${i}`, plan_digest: w.S().plan_digest, verdict: 'CHANGES_REQUESTED',
      findings: [i === 1 ? { id: 'C1', status: 'new', severity: 'major', note: 'src/ledger/entry.txt needs a guard' } : { id: 'C1', status: 'maintained' }] });
    await w.run(() => w.S().challenges?.length === i, 16);
  }
  const c = w.S().challenges;
  const alternate = Object.values(w.J().ops).filter(o => o.op === 'challenge').at(-1);
  assert.match(readFileSync(alternate.files.prompt, 'utf8'), /src\/ledger\/entry.txt needs a guard/, 'the alternate receives the finding even after terse replies');
  assert.notEqual(c[3].challenger, c[2].challenger);
  assert.equal(c[3].findings[0].status, 'maintained');
  await w.run((_, r) => JSON.stringify(r.out.tickets).includes('planning_challenge_unresolved'), 3);
  assert.equal(w.S().challenges.length, 4);
  assert.ok(!w.S().ship_ready);
});

test('ASTF-140 e2e (real engine): a run that comes to owe a planning challenge AFTER start, in a wave naming no second-opinion route, recovers by itself: challenge, recorded correction, second challenge AGREE, two-model review, no Block', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = realWave(t, { modelMap: { strong: ['claude-strong-x', 'claude-strong-y'], inherit: 'claude-build-5' } }, { a: { write: { 'src/a.txt': 'a1' } }, 'deviation-challenge-fix-1': { write: { 'src/a.txt': 'corrected' } } }, undefined, { routes: [] });
  await w.run(() => w.S().nodes.a.state === 'done', 12);
  // the risk rose after START: the recorded classification now owes a debate START never had (what reclassify records from the changed paths)
  const base = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: w.fx.repo, encoding: 'utf8' }).stdout.trim().slice(0, 12);
  const line = `risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${base}; head=planned; declaration=none`;
  writeFileSync(w.fx.stateFile(), JSON.stringify({ ...w.S(), classification: { complexity: 'medium', severity: 'STANDARD', base, line, debate_attested: false } }));
  const digest = w.S().plan_digest;
  const answer = (round, verdict, findings) => ({ v: 1, request_id: `post-start-${round}`, plan_version: `v${round}`, plan_digest: digest, verdict, findings });
  w.art('rca-rca', answer(1, 'CHANGES_REQUESTED', [{ id: 'C1', status: 'new', severity: 'major', note: 'the write is unguarded' }]));
  await w.run(() => w.S().challenges?.length === 1, 20);
  w.art('rca-rca', answer(2, 'AGREE', [{ id: 'C1', status: 'conceded' }]));
  await w.run(() => w.S().challenges?.length === 2, 30);
  assert.deepEqual(w.S().challenges.map((c) => c.verdict), ['CHANGES_REQUESTED', 'AGREE']);
  assert.deepEqual(w.S().deviations.map((d) => [d.id, d.actor]), [['challenge-fix-1', 'factory']], 'the standing finding was corrected through the recorded deviation');
  const cand = w.fx.candidate();
  w.art('primary-original', { ...primaryReview(cand), deviation_rows: [{ id: 'challenge-fix-1', outcome: 'PASS', evidence: 'src/a.txt holds the correction' }] });
  w.art('second-original', secondOpinion(cand));
  await w.run(() => w.S().review_chain.some((r) => r.kind === 'original'), 30);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  const rec = w.S().review_chain.at(-1);
  assert.equal(rec.outcome, 'PASS');
  assert.ok(rec.second_opinion_route, 'a second reviewer was routed from the configured alternates');
  assert.equal(w.S().classification.debate_attested, false, 'START evidence is untouched: the post-START record stands on its own');
  assert.equal(w.S().plan_digest, digest);
  await w.run(() => w.S().events.some((e) => e.type === 'GATE' && e.gate === 'ship-ready'), 30);
  const ship = w.S().events.filter((e) => e.type === 'GATE' && e.gate === 'ship-ready').at(-1);
  assert.equal(ship.ok, true, JSON.stringify(ship));
  assert.equal(Object.values(w.J().ops).filter((o) => o.op === 'challenge').length, 2, 'two rounds, none repeated');
  await w.run(() => true, 1);
});

test('ASTF-140 e2e (real engine): a task raised AFTER its one-reviewer review was accepted gets the challenge and one fresh two-reviewer review before ship-ready, never a stuck refusal', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = realWave(t, { modelMap: { strong: ['claude-strong-x', 'claude-strong-y'], inherit: 'claude-build-5' } }, undefined, undefined, { routes: [] });
  await w.run(() => w.S().nodes.a.state === 'done', 12);
  const base = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: w.fx.repo, encoding: 'utf8' }).stdout.trim().slice(0, 12);
  const line = `risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${base}; head=planned; declaration=none`;
  const classify = (complexity) => writeFileSync(w.fx.stateFile(), JSON.stringify({ ...w.S(), classification: { complexity, severity: 'STANDARD', base, line, debate_attested: false } }));
  classify('low');
  w.art('primary-original', primaryReview(w.fx.candidate()));
  await w.run(() => w.S().review_chain.some((r) => r.kind === 'original'), 20);
  assert.equal(w.S().review_chain.at(-1).second_opinion_route, null, 'a light task: one reviewer');
  classify('medium');
  const digest = w.S().plan_digest;
  w.art('rca-rca', { v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: digest, verdict: 'AGREE', findings: [] });
  await w.run(() => (w.S().deviations ?? []).some((d) => d.id === 'raise-review'), 30);
  await w.run(() => (w.S().repairs ?? []).every((r) => r.state === 'done'), 30);
  const cand = w.fx.candidate();
  w.art('primary-original', { ...primaryReview(cand), deviation_rows: [{ id: 'raise-review', outcome: 'PASS', evidence: 'nothing to correct' }] });
  w.art('second-original', secondOpinion(cand));
  await w.run(() => w.S().events.some((e) => e.type === 'GATE' && e.gate === 'ship-ready' && e.ok), 40);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.ok(w.S().review_chain.at(-1).second_opinion_route);
  assert.ok(!w.S().events.some((e) => e.type === 'GATE' && e.gate === 'ship-ready' && !e.ok), 'ship-ready was never refused on the way');
  await w.run(() => true, 1);
});

// ASTF-170 (BRD 20.5, 19.6): the engine and the supervisor record the metrics themselves; no run-log command is ever called here
const measured = (dir, key) => readEvents(readFileSync(join(dir, `${key}.jsonl`))).events.map((e) => e.end);
const seen = (rows) => [...new Set(rows.map((r) => `${r.name}:${r.metrics.stage ?? r.metrics.at ?? r.metrics.source ?? r.metrics.gate ?? r.metrics.round_kind}`))];

test('ASTF-170 (real engine): a driver run records the whole metric set by itself, once, without the review text; a replay adds nothing', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = realWave(t);
  const CANARY = 'sk-ant-canary-0123456789';
  const agent = join(w.fx.root, 'agent.cjs');
  writeFileSync(agent, readFileSync(agent, 'utf8').replaceAll('result: out', `result: out, usage: { input_tokens: 11, output_tokens: 7 }, note: '${CANARY}'`));
  await w.run((J) => Object.values(J.ops).some((o) => o.op === 'drive' && o.state === 'recorded'));
  const cand = w.fx.candidate();
  const primary = primaryReview(cand, { evidence: `read ${CANARY}` }), second = secondOpinion(cand);
  w.art('primary-original', primary); w.art('second-original', second);
  w.art('reconcile-original', { kind: 'original', review_execution: 'rx-1', primary: { ...primary, reviewer_identity: 'claude:claude-strong-x' },
    second_opinion: { ...second, route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' }, reconciliation: { dispositions: [] } });
  await w.run((J) => Boolean(J.handed_off?.['T-1']));
  const dir = commonLogDir(w.fx.repo), rows = measured(dir, 'T-1');
  for (const want of ['milestone:plan_approved', 'milestone:ship_ready', 'stage:build', 'stage:review', 'model_call:engine', 'model_call:supervisor',
    'gate_call:prove', 'gate_call:review', 'review_verdict:original']) assert.ok(seen(rows).includes(want), `${want} in ${seen(rows)}`);
  const built = rows.find((r) => r.name === 'model_call' && r.metrics.source === 'engine');
  assert.deepEqual([built.metrics.output_tokens, built.metrics.attempt, built.metrics.duration_known], [4, 1, true]);
  assert.ok(rows.some((r) => r.name === 'model_call' && r.metrics.source === 'supervisor' && r.metrics.input_tokens === 11), 'reviewer tokens are recorded');
  assert.equal(new Set(rows.map((r) => r.event_id)).size, rows.length);
  assert.doesNotMatch(readFileSync(join(dir, 'T-1.jsonl'), 'utf8'), /canary/);
  await (await w.fx.runModule('supervisor.mjs')).tick(w.o, w.deps);
  const again = () => { const r = w.fx.cli('reconcile', { deadlines: 'true' }); assert.equal(r.status, 0, r.stdout + r.stderr); };
  again();
  assert.equal(measured(dir, 'T-1').length, rows.length, 'a replay adds nothing');
  // a lost or interrupted write is made good by the next command, from what the engine recorded
  rmSync(join(dir, 'T-1.jsonl'));
  again();
  assert.deepEqual(measured(dir, 'T-1').filter((r) => r.name === 'gate_call').map((r) => r.event_id), rows.filter((r) => r.name === 'gate_call').map((r) => r.event_id));
});

test('ASTF-170: a run log that cannot take the metrics changes nothing about the run, and stays as it was', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = realWave(t);
  const dir = commonLogDir(w.fx.repo), log = join(dir, 'T-1.jsonl');
  mkdirSync(dir, { recursive: true });
  writeFileSync(log, 'not a log line\n');
  const drive = w.fx.cli('drive');
  assert.equal(drive.status, 0, drive.stdout + drive.stderr);
  assert.equal(readFileSync(log, 'utf8'), 'not a log line\n');
  assert.deepEqual(w.S().telemetry_degraded, []);
});

test('ASTF-170: the delivery of a merged ticket is measured from what the supervisor recorded, once', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1' }]);
  const logs = join(dir, 'metrics');
  let now = Date.parse('2026-01-01T00:00:00Z');
  let ready;
  const over = { metricsDir: () => logs, engineReady: () => ready, now: () => (now += 1000) };
  await settleAll(dir, over);
  recordOwnerMerge(dir, 'T1');
  // the Engine's latest SHIP_READY (a later generation than the first) as the delivery starts, also when first seen already merged
  ready = '2025-12-31T23:00:00.000Z';
  await tick(opts(dir), worldDeps(dir, over));
  await tick(opts(dir), worldDeps(dir, over));
  const rows = measured(logs, 'T1');
  assert.ok(seen(rows).includes('milestone:merged'), String(seen(rows)));
  const delivery = rows.filter((r) => r.name === 'stage' && r.metrics.stage === 'delivery');
  assert.equal(delivery.length, 1);
  assert.equal(delivery[0].duration_ms, journal(dir).report.T1.merged_at - Date.parse(ready));
});

test('ASTF-170 (real engine join): delivery is measured from the SHIP_READY the real engine logged, as the supervisor reads it', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = realWave(t);
  await w.run((J) => Object.values(J.ops).some((o) => o.op === 'drive' && o.state === 'recorded'));
  const cand = w.fx.candidate();
  const primary = primaryReview(cand), second = secondOpinion(cand);
  w.art('primary-original', primary); w.art('second-original', second);
  w.art('reconcile-original', { kind: 'original', review_execution: 'rx-1', primary: { ...primary, reviewer_identity: 'claude:claude-strong-x' },
    second_opinion: { ...second, route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' }, reconciliation: { dispositions: [] } });
  await w.run((J) => Boolean(J.handed_off?.['T-1']));
  // the merge itself is a stand-in (no GitHub here): the journal record an observed owner merge leaves
  const file = join(w.o.stateDir, 'W-R', 'journal.json'), J = w.J();
  J.ship_ready['T-1'] = { merge: 'merged', observed: 'owner_merge', merge_commit_sha: 'c'.repeat(40) };
  writeFileSync(file, JSON.stringify(J));
  await (await w.fx.runModule('supervisor.mjs')).tick(w.o, w.deps);
  const rows = measured(commonLogDir(w.fx.repo), 'T-1');
  const engine = rows.find((r) => r.name === 'milestone' && r.metrics.at === 'ship_ready'), delivery = rows.find((r) => r.name === 'stage' && r.metrics.stage === 'delivery');
  assert.ok(delivery, String(seen(rows)));
  assert.equal(Date.parse(delivery.timestamp) - delivery.duration_ms, Date.parse(engine.timestamp));
});
