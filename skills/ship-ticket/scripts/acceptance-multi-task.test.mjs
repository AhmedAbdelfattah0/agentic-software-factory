/**
 * ASTF-176 (BRD 6.4, 8.4, 8.5, 8.6, 24.4, 24.6): multi-task, sharing and recovery integration acceptance.
 *
 * Verification only. The supervisor, its journal, the durable launcher, the run engine (`run-engine.mjs`), its workers'
 * process groups, the gates and Git are REAL. The providers are stand-ins (the fixture's fake `claude` builder CLI and a
 * reviewer script that answers each review leg), and nothing reaches a network. Each ticket is its own temporary
 * repository with its own approved plan and its own bound DAG, initialized by the supervisor itself (ASTF-144).
 * All tickets share one provider PATH (the supervisor has one env), so their DAG node ids are disjoint and every
 * builder's behaviour lives in the first ticket's behaviour.json.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, primaryReview, secondOpinion } from './engine-test-fixture.mjs';
import { CODEX_ROUTE } from './supervisor.test-helper.mjs';
import { waitFor, WORKER_FAILURE_BOUND_MS } from './test-wait.test-helper.mjs';
import { enginePaths } from './lib/run-placement.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const POSIX = process.platform !== 'win32';
const SKIP = POSIX ? false : 'process groups and the durable launcher are POSIX here';
const J_ = JSON.stringify;
const leaderAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const git = (cwd, ...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const CFG = { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } },
  timeoutMs: WORKER_FAILURE_BOUND_MS };

/**
 * One approved, not yet initialized ticket `key` in its own repository: a trusted START over the plan at
 * `.specs/plans/<key>.md`, a DAG bound by that plan's digest and named by the manifest (`dag`), committed as a clean
 * checkout. `tamper` appends a byte to the named DAG (its digest is no longer the one the plan binds).
 */
function ticketRepo(t, key, { nodes, tamper = false, config = {} }) {
  const fx = fixture(t, { commit: true, nodes, behaviour: {}, config: { ...CFG, ...config, candidateExclusions: [`.specs/plans/${key}.md`, 'session-log.md'] } });
  const plan = `.specs/plans/${key}.md`, dag = `.specs/plans/${key}.dag.json`;
  if (key !== 'T-1') { writeFileSync(join(fx.repo, plan), readFileSync(fx.planFile)); unlinkSync(fx.planFile); } // the same approved bytes: the START digest still holds
  writeFileSync(join(fx.repo, dag), readFileSync(fx.dagFile) + (tamper ? '\n' : ''));
  git(fx.repo, 'add', '-A');
  git(fx.repo, 'commit', '-q', '-m', `${key} base`);
  const branch = git(fx.repo, 'rev-parse', '--abbrev-ref', 'HEAD');
  return { key, fx, repo: fx.repo, entry: { key, plan, run_id: 'run-1', worktree: fx.repo, branch, deps: [], dep_mode: 'merged', resources: [], dag } };
}

/** The reviewer stand-in: it answers each leg for the ticket, review execution and candidate its prompt names, and logs that triple. */
const AGENT = (log, primary, second, hangDir) => `const fs = require('node:fs'); let p = ''; process.stdin.on('data', (c) => { p += c; }); process.stdin.on('end', () => {
  const leg = /leg (\\w+)/.exec(p)?.[1] || 'rca', kind = /# ship-ticket (\\w+) review/.exec(p)?.[1] || 'rca';
  const m = /ticket (\\S+?), run \\S+?, review_execution (\\S+?), candidate ([0-9a-f]{64})/.exec(p) || [];
  const [, key, rx, cand] = m;
  fs.appendFileSync(${J_(log)}, JSON.stringify({ key: key ?? null, leg, kind, rx: rx ?? null, cand: cand ?? null, provider: process.argv[2], pid: process.pid }) + '\\n');
  const hang = ${J_(hangDir)} + '/hang-' + key + '-' + leg; // a test makes this leg hang: it publishes its pid and never answers
  if (fs.existsSync(hang)) { fs.writeFileSync(hang + '.pid', String(process.pid)); setTimeout(() => {}, 9e5); return; }
  const P = JSON.parse(${J_(primary)}.replaceAll('@C@', cand)), S = JSON.parse(${J_(second)}.replaceAll('@C@', cand));
  const out = leg === 'primary' ? P : leg === 'second' ? S : leg === 'reconcile'
    ? { kind, review_execution: rx, primary: { ...P, reviewer_identity: 'claude:claude-strong-x' }, second_opinion: { ...S, route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' }, reconciliation: { dispositions: [] } }
    : { hypothesis: 'h', evidence: [], differs: '', path: 'blocked' };
  const text = JSON.stringify(out);
  process.stdout.write(process.argv[2] === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }) + '\\n'
    : JSON.stringify({ type: 'result', is_error: false, result: text })); });`;

/**
 * A real-engine wave of the given tickets (`specs`: [{ key, nodes, tamper? }]), one heavy slot per ticket unless `slots`.
 * Teardown (registered first, so it runs after every fixture's removal is queued) kills every op group the journal names.
 */
function multiWave(t, specs, { slots } = {}) {
  let o = null;
  const opsNow = () => { try { return Object.values(JSON.parse(readFileSync(join(o.stateDir, 'W-A', 'journal.json'), 'utf8')).ops); } catch { return []; } };
  t.after(async () => { // no op group outlives the test, and none is writing when the repositories are removed
    if (!o) return;
    const live = opsNow().filter((x) => x.pgid);
    for (const x of live) try { process.kill(-x.pgid, 'SIGKILL'); } catch { /* gone */ }
    for (const w of tickets) for (const a of attemptsOf(w)) if (a.pgid) try { process.kill(-a.pgid, 'SIGKILL'); } catch { /* gone */ }
    const end = Date.now() + 10000;
    while ([...live.map((x) => x.pgid)].some(alive) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  });
  const tickets = specs.map((s) => ticketRepo(t, s.key, s));
  const first = tickets[0].fx;
  const manifest = { schema: 'ship-ticket-wave-v2', wave_id: 'W-A', endpoint: 'SHIP_READY', heavy_slots: slots ?? tickets.length, review_routes: [CODEX_ROUTE],
    tickets: tickets.map((w, i) => ({ ...w.entry, wave: `W${i + 1}` })) };
  const D = 'sha256:' + '5'.repeat(64);
  const arts = join(first.root, 'arts');
  mkdirSync(arts, { recursive: true });
  const agent = join(first.root, 'agent.cjs'), log = join(arts, 'launches.jsonl');
  writeFileSync(agent, AGENT(log, J_(primaryReview('@C@')), J_(secondOpinion('@C@')), arts));
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: first.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [agent, plan.provider], shell: false }) };
  o = { manifestPath: join(first.root, 'W-A.wave.json'), stateDir: join(first.root, 'journal') };
  const J = () => JSON.parse(readFileSync(join(o.stateDir, 'W-A', 'journal.json'), 'utf8'));
  const waitOps = async (which = () => true) => { for (const x of opsNow()) if (x.pgid && which(x)) await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id); };
  const decisions = {}, outs = [];
  const tick = async () => {
    const r = await (await first.runModule('supervisor.mjs')).tick(o, deps);
    outs.push(r.out);
    for (const [k, v] of Object.entries(r.out?.decisions ?? {})) (decisions[k] ??= []).push(v);
    return r;
  };
  /** Tick, wait for every launched op, until `until()`; throws with the evidence when it is never reached. */
  const go = async (until, max = 60) => {
    for (let i = 0; i < max; i++) { await tick(); await waitOps(); if (until()) return; }
    throw new Error(`not reached: ${J_({ decisions, last: outs.at(-1)?.tickets, blocked: J().blocked, ops: Object.values(J().ops).map((x) => [x.op_id, x.state, x.result?.outcome ?? null]) })}`);
  };
  const reviews = () => { try { return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { arts, opsNow, tickets, first, manifest, deps, o, J, tick, go, waitOps, decisions, outs, reviews, byKey: Object.fromEntries(tickets.map((w) => [w.key, w])) };
}
function stateOf(w) { const P = enginePaths(w.repo, w.key); return P && existsSync(P.state) ? JSON.parse(readFileSync(P.state, 'utf8')) : null; }
function attemptsOf(w) { try { return stateOf(w)?.attempts ?? []; } catch { return []; } }
/** The engine's candidate of `w`'s work tree, computed here independently of every run record (its own plan excluded). */
function candidateOf(w) {
  const r = spawnSync(process.execPath, [join(HERE, 'candidate-id.mjs'), '--repo', w.repo, '--base', 'HEAD', '--exclude', `.specs/plans/${w.key}.md`, '--exclude', 'session-log.md'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).candidate_id;
}
const recorded = (J, key, op) => Object.values(J.ops).filter((x) => x.ticket === key && x.op === op && x.state === 'recorded' && ['ran', 'collected'].includes(x.result?.outcome));

// ------------------------------------------------------------------------------------------------- T2: a sprint on the real engine

test('ASTF-176 BRD 24.4 Sprint Execution + Parallel Execution: two approved tasks run concurrently on the real engine to SHIP_READY with their own evidence; a task with an unbound DAG parks alone', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = multiWave(t, [
    { key: 'T-1', nodes: [{ id: 'a', writes: ['src/a.txt'] }] },
    { key: 'T-2', nodes: [{ id: 'x', writes: ['src/x.txt'] }] },
    { key: 'T-3', nodes: [{ id: 'q', writes: ['src/q.txt'] }], tamper: true }, // negative control: its DAG is not the one its plan binds
  ]);
  const { fx: f1 } = w.byKey['T-1'];
  const meet = (n) => join(f1.root, `meet-${n}`);
  // a rendezvous: each builder finishes only once the OTHER ticket's builder has started, so both can finish only if they overlap
  // The projects own their disposable databases. Use the original file barrier
  // on Node builds without SQLite. CI's Node 22 ships the native module.
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  const database = key => join(w.byKey[key].fx.root, 'project.sqlite');
  const worker = (id, key, peer) => {
    const write = { ['src/' + id + '.txt']: id + '1' };
    if (!sqlite) return { write: { ...write, [meet(id)]: '1' }, waitFor: meet(peer) };
    return { write, migration: { file: database(key), ready: meet(id), peer: meet(peer) } };
  };
  f1.behave({ a: worker('a', 'T-1', 'x'), x: worker('x', 'T-2', 'a'), q: { write: { 'src/q.txt': 'q1' } } });
  await w.go(() => ['T-1', 'T-2'].every((k) => (w.decisions[k] ?? []).includes('ship_ready')));
  const J = w.J();
  assert.deepEqual(J.blocked, {}, 'nothing is Blocked');
  // the negative control: refused by init (no state written), parked alone, never relaunched
  assert.equal(stateOf(w.byKey['T-3']), null, 'T-3: nothing was initialized');
  assert.deepEqual(Object.values(J.ops).filter((x) => x.ticket === 'T-3').map((x) => [x.op, x.result?.outcome]), [['init', 'nothing_ran']]);
  assert.equal(w.outs.at(-1).tickets['T-3']?.parked, 'init_refused', J_(w.outs.at(-1).tickets));
  assert.deepEqual(f1.runs('q'), [], 'T-3 built nothing');
  // accurate per-task outcomes: exactly one init, one review, one ship-ready decision per shipped ticket
  for (const k of ['T-1', 'T-2']) assert.deepEqual(['init', 'review', 'gate.ship-ready'].map((op) => recorded(J, k, op).length), [1, 1, 1], `${k}: ${J_(Object.values(J.ops).filter((x) => x.ticket === k).map((x) => [x.op, x.result?.outcome]))}`);
  for (const k of ['T-1', 'T-2']) assert.equal(stateOf(w.byKey[k]).events.filter((e) => e.type === 'GATE' && e.gate === 'ship-ready' && e.ok !== false).length, 1, `${k}: one accepted ship-ready decision`);
  assert.deepEqual([f1.runs('a').length, f1.runs('x').length], [1, 1], 'each builder ran once');
  // ACTUAL overlap, from the engine's own attempt records (not test sampling): both builders' attempts were live at the same time
  const att = (k, node) => attemptsOf(w.byKey[k]).find((a) => a.kind === 'node' && a.node === node);
  const [A, X] = [att('T-1', 'a'), att('T-2', 'x')];
  assert.ok(A && X && A.envelope?.ended_at && X.envelope?.ended_at, J_({ A, X }));
  const [a0, a1, x0, x1] = [A.started_at, A.envelope.ended_at, X.started_at, X.envelope.ended_at].map(Date.parse);
  assert.ok(a0 < x1 && x0 < a1, `the two builders' recorded lifetimes overlap: a ${A.started_at}..${A.envelope.ended_at}, x ${X.started_at}..${X.envelope.ended_at}`);
  t.diagnostic(`measured overlap of the two tickets' builders: ${Math.min(a1, x1) - Math.max(a0, x0)} ms (a ${a1 - a0} ms, x ${x1 - x0} ms)`);
  // the rendezvous makes overlap a precondition of success: a builder that never saw the other's start would have timed out (non-zero exit)
  assert.deepEqual([A.envelope.exit_code, X.envelope.exit_code], [0, 0], 'each builder finished only after the other had started');
  if (sqlite) {
    for (const [key, id] of [['T-1', 'a'], ['T-2', 'x']]) {
      const db = new sqlite.DatabaseSync(database(key), { readOnly: true });
      try { assert.deepEqual(db.prepare('SELECT id FROM ledger').all().map(row => row.id), [id]); }
      finally { db.close(); }
    }
    t.diagnostic('overlapping migrations committed in separate disposable SQLite files');
  } else t.diagnostic('SQLite unavailable, verified worker overlap only');
  // evidence isolation: each ticket's proof, review and SHIP_READY name ITS OWN candidate, computed here from its own work tree
  const c1 = candidateOf(w.byKey['T-1']), c2 = candidateOf(w.byKey['T-2']);
  assert.notEqual(c1, c2);
  for (const [k, c, own, other] of [['T-1', c1, 'src/a.txt', 'src/x.txt'], ['T-2', c2, 'src/x.txt', 'src/a.txt']]) {
    const S = stateOf(w.byKey[k]);
    assert.equal(S.ship_ready?.candidate_id, c, `${k}: SHIP_READY of its own candidate`);
    assert.equal(S.local_proof?.candidate_id, c, `${k}: its proof is of its own candidate`);
    assert.deepEqual(S.review_chain.map((r) => [r.kind, r.outcome, r.candidate_id]), [['original', 'PASS', c]], `${k}: one review, of its own candidate`);
    assert.ok(existsSync(join(w.byKey[k].repo, own)) && !existsSync(join(w.byKey[k].repo, other)), `${k}: only its own work is in its tree`);
    const legs = w.reviews().filter((r) => r.key === k);
    assert.ok(legs.filter((r) => r.leg === 'primary').length === 1 && legs.filter((r) => r.leg === 'second').length === 1 && legs.every((r) => r.cand === c), `${k}: every review leg was given its own candidate: ${J_(legs)}`);
  }
  assert.deepEqual([...new Set(w.reviews().map((r) => r.key))].sort(), ['T-1', 'T-2'], 'no review leg ran for the parked ticket');
});

// ------------------------------------------------------------------------------------------------- T1: ASTF-196 through the supervisor

const ALL_DONE = { a: 'done', b: 'done', c: 'done', d: 'done' };
const nodeStates = (S) => Object.fromEntries(Object.entries(S?.nodes ?? {}).map(([k, n]) => [k, n.state]));
const liveDrives = (w, key) => w.opsNow().filter((x) => x.ticket === key && x.op === 'drive' && x.state !== 'recorded' && x.pgid && alive(x.pgid));

for (const [name, shared, bWrites] of [['an exact declared write', 'src/shared.txt', 'src/shared.txt'], ['a file inside a declared directory write', 'src/gen/x.txt', 'src/gen']]) {
  test(`ASTF-176 BRD 24.6 + 8.4 (ASTF-196) supervised write-ownership recovery, ${name}: the SUPERVISOR records the deviation and launches the drive; the deviating node waits for the owner; the drive SIGKILLed while it waits is relaunched by a later tick with one writer at a time, nothing finished re-run, no Block; an independent ticket ships meanwhile`, { skip: SKIP, timeout: 900000 }, async (t) => {
    const w = multiWave(t, [
      { key: 'T-1', nodes: [{ id: 'a', writes: ['src/a.txt'] }, { id: 'b', deps: ['c'], writes: [bWrites] }, { id: 'c', writes: ['src/c.txt'] }, { id: 'd', deps: ['c'], writes: ['src/d.txt'] }] },
      { key: 'T-2', nodes: [{ id: 'x', writes: ['src/x.txt'] }] },
    ]);
    const T1 = w.byKey['T-1'], fx = T1.fx;
    const S = () => stateOf(T1);
    const x = { write: { 'src/x.txt': 'x1' } };
    fx.behave({ a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: [shared] } }, b: { write: { [shared]: 'from-b' } }, c: { write: { 'src/c.txt': 'c1' } }, d: { write: { 'src/d.txt': 'd1' } }, x });
    // setup (engine CLI, before the supervisor owns the run): a's builder stops for a path b owns while b has not run yet
    assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
    assert.equal(fx.cli('drive', { until: 'a' }).status, 2);
    assert.deepEqual([S().nodes.a.state, S().nodes.b.state, S().nodes.a.deviation_request?.paths], ['failed', 'pending', [shared]], 'precondition: a asks for b\'s path; b has not run');
    const planBefore = readFileSync(join(T1.repo, '.specs/plans/T-1.md'), 'utf8').split('RUN-STATE')[0], dagBefore = readFileSync(join(T1.repo, T1.entry.dag), 'utf8');
    const next = { a: { write: { 'src/a.txt': 'a1', [shared]: 'from-b+a' } }, c: { write: { 'src/c.txt': 'c1' } }, d: { write: { 'src/d.txt': 'd1' } }, x };
    fx.behave({ ...next, b: { hang: true } });
    // from here on only supervisor ticks act. Phase 1: the deviation is recorded and the drive launched; a waits for b (which hangs)
    const bLive = () => attemptsOf(T1).filter((a) => a.kind === 'node' && a.node === 'b' && a.status === 'launched' && a.pgid && alive(a.pgid));
    let maxDrives = 0, maxB = 0;
    const sample = () => { maxDrives = Math.max(maxDrives, liveDrives(w, 'T-1').length); maxB = Math.max(maxB, bLive().length); };
    let shippedWhileWaiting = false;
    for (let i = 0; i < 40; i++) {
      await w.tick(); sample();
      await w.waitOps((o) => o.ticket !== 'T-1' || o.op !== 'drive'); sample();
      if (bLive().length === 1 && S().nodes.d.state === 'done' && (w.decisions['T-2'] ?? []).includes('ship_ready')) { shippedWhileWaiting = true; break; }
    }
    assert.ok(shippedWhileWaiting, `T-2 shipped while T-1's deviating node waited: ${J_({ dec: w.decisions, states: nodeStates(S()), last: w.outs.at(-1)?.tickets })}`);
    assert.equal(S().nodes.a.state, 'pending', 'a waits for b (scheduled, never Blocked)');
    assert.deepEqual(['a', 'b', 'c', 'd'].map((n) => fx.runs(n).length), [1, 1, 1, 1]);
    const dev = Object.values(w.J().ops).filter((o) => o.ticket === 'T-1' && o.op === 'deviate');
    assert.deepEqual(dev.map((o) => [o.state, o.result?.outcome]), [['recorded', 'recorded']], 'the supervisor recorded exactly one factory deviation');
    assert.deepEqual(S().deviations.map((d) => [d.node, d.authorized_by, d.paths]), [['a', 'factory:supervisor', [shared]]]);
    // the session dies: the drive and b's worker are SIGKILLed while a waits
    const [drive] = liveDrives(w, 'T-1'), [b] = bLive();
    assert.ok(drive && b, 'a live drive and a live b worker');
    for (const g of [drive.pgid, b.pgid]) try { process.kill(-g, 'SIGKILL'); } catch { /* gone */ }
    await waitFor(() => !alive(drive.pgid) && !alive(b.pgid), 'both groups gone', { ms: 30000 });
    fx.behave({ ...next, b: { write: { [shared]: 'from-b' } } });
    // Phase 2: later ticks alone recover the lost attempt, relaunch the drive, run b then a
    await w.go(() => { sample(); return J_(nodeStates(S())) === J_(ALL_DONE); }, 40);
    assert.deepEqual(w.J().blocked, {}, 'no Block');
    assert.deepEqual(nodeStates(S()), ALL_DONE);
    assert.deepEqual(['a', 'b', 'c', 'd', 'x'].map((n) => fx.runs(n).length), [2, 2, 1, 1, 1], `no finished work re-run, the killed b once more, a once more: ${fx.runs()}`);
    const order = fx.runs();
    assert.ok(order.lastIndexOf('a') > order.lastIndexOf('b'), `a writes only after the relaunched b: ${order}`);
    assert.equal(readFileSync(join(T1.repo, shared), 'utf8'), 'from-b+a');
    assert.deepEqual([maxDrives, maxB], [1, 1], 'never two drives of the ticket, never two writers of b at once (sampled each tick)');
    const bAtt = attemptsOf(T1).filter((a) => a.kind === 'node' && a.node === 'b');
    assert.equal(bAtt.length, 2, J_(bAtt.map((a) => [a.status, a.started_at])));
    assert.ok(Date.parse(bAtt[1].started_at) > Date.parse(bAtt[0].started_at) && bAtt[0].status !== 'launched', `the second b writer started after the first was settled: ${J_(bAtt.map((a) => [a.status, a.started_at, a.envelope?.ended_at]))}`);
    // one writer of the shared path at a time, from the engine's own attempt records: a's last writer started only after b's last writer ended
    const aLast = attemptsOf(T1).filter((a) => a.kind === 'node' && a.node === 'a').at(-1);
    assert.ok(bAtt[1].envelope?.ended_at && Date.parse(aLast.started_at) >= Date.parse(bAtt[1].envelope.ended_at), `a ${aLast.started_at} starts after b ended ${bAtt[1].envelope?.ended_at}`);
    assert.ok(w.J().ops && Object.values(w.J().ops).filter((o) => o.ticket === 'T-1' && o.op === 'drive').length >= 2, 'a later tick relaunched the drive');
    assert.equal(S().deviations.length, 1, 'no second deviation');
    assert.equal(readFileSync(join(T1.repo, T1.entry.dag), 'utf8'), dagBefore, 'the approved DAG is unchanged');
    assert.equal(readFileSync(join(T1.repo, '.specs/plans/T-1.md'), 'utf8').split('RUN-STATE')[0], planBefore, 'the approved plan narrative is unchanged');
  });
}

// ------------------------------------------------------------------------------------------------- T3: killed gate runner / review leg

test('ASTF-176 BRD 24.6 Process failures: a gate prove and its proof runner SIGKILLed mid-run are settled by later ticks and the ticket reaches SHIP_READY with no owner step, while an independent ticket ships', { skip: SKIP, timeout: 900000 }, async (t) => {
  // T-1's proof hangs while `.git/hang-proof` exists (inside the git directory: never part of the candidate)
  const proof = { cmd: process.execPath, args: ['-e', "if (require('fs').existsSync('.git/hang-proof')) setTimeout(() => {}, 9e5)"] };
  const w = multiWave(t, [{ key: 'T-1', nodes: [{ id: 'a', writes: ['src/a.txt'] }], config: { testCommands: { proof } } }, { key: 'T-2', nodes: [{ id: 'x', writes: ['src/x.txt'] }] }]);
  const T1 = w.byKey['T-1'];
  T1.fx.behave({ a: { write: { 'src/a.txt': 'a1' } }, x: { write: { 'src/x.txt': 'x1' } } });
  writeFileSync(join(T1.repo, '.git', 'hang-proof'), '1');
  const runner = () => attemptsOf(T1).find((a) => a.kind !== 'node' && a.status === 'running' && a.pgid && alive(a.pgid));
  const gate = () => w.opsNow().find((o) => o.ticket === 'T-1' && o.op === 'gate.prove' && o.state !== 'recorded' && o.pgid && alive(o.pgid));
  let seen = false;
  for (let i = 0; i < 30 && !seen; i++) { await w.tick(); await w.waitOps((o) => o.ticket !== 'T-1' || o.op !== 'gate.prove'); seen = !!(runner() && gate()); }
  assert.ok(seen, `T-1's proof runner and its gate are live: ${J_(attemptsOf(T1).map((a) => [a.kind, a.status]))}`);
  const [r, g] = [runner(), gate()];
  for (const p of [g.pgid, r.pgid]) try { process.kill(-p, 'SIGKILL'); } catch { /* gone */ }
  await waitFor(() => !alive(g.pgid) && !alive(r.pgid), 'gate and runner gone', { ms: 30000 });
  unlinkSync(join(T1.repo, '.git', 'hang-proof'));
  await w.go(() => ['T-1', 'T-2'].every((k) => (w.decisions[k] ?? []).includes('ship_ready')));
  assert.deepEqual(w.J().blocked, {}, 'never Blocked: no owner step');
  const killed = attemptsOf(T1).find((a) => a.attempt_id === r.attempt_id);
  assert.notEqual(killed.status, 'running', `the killed runner's attempt was settled: ${killed.status}`);
  const S = stateOf(T1), c = candidateOf(T1);
  assert.deepEqual([S.ship_ready?.candidate_id, S.local_proof?.candidate_id], [c, c], 'SHIP_READY on a proof that ran to completion for the same candidate');
  assert.equal(S.events.filter((e) => e.type === 'GATE' && e.gate === 'ship-ready' && e.ok !== false).length, 1);
  assert.ok(!readFileSync(join(T1.repo, '.specs/plans/T-1.md'), 'utf8').includes('"RETRY"'), 'no owner RETRY was needed');
  assert.ok(Object.values(w.J().ops).filter((o) => o.ticket === 'T-1' && o.op === 'gate.prove').length >= 2, 'a later tick ran the proof again');
  // negative control: the peer's proof was never killed and ran exactly once
  assert.equal(Object.values(w.J().ops).filter((o) => o.ticket === 'T-2' && o.op === 'gate.prove').length, 1);
});

// `group`: the leg's whole process group (its durable launcher too) is SIGKILLed: the op ends `lost` (no envelope). FAILS on main: confirmed
// defect, supervisor.mjs:1391 legRetryable retries only failed/refused/unreadable legs, so a lost primary Blocks the ticket at :1892
// (review_leg_failed), an owner step for a process failure (BRD 17.3, 18.4, 24.6). `agent`: only the reviewer process dies (a provider crash).
for (const [what, kill] of [['its whole process group, launcher included (FAILS on main: confirmed defect, a lost leg Blocks the ticket)', 'group'], ['only the reviewer process (a provider crash)', 'agent']]) test(`ASTF-176 BRD 24.6 Process failures: a review leg SIGKILLed mid-review (${what}) is retried by later ticks and the ticket reaches SHIP_READY with one accepted review and no owner step, while an independent ticket ships`, { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = multiWave(t, [{ key: 'T-1', nodes: [{ id: 'a', writes: ['src/a.txt'] }] }, { key: 'T-2', nodes: [{ id: 'x', writes: ['src/x.txt'] }] }]);
  const T1 = w.byKey['T-1'];
  T1.fx.behave({ a: { write: { 'src/a.txt': 'a1' } }, x: { write: { 'src/x.txt': 'x1' } } });
  const flag = join(w.arts, 'hang-T-1-primary');
  writeFileSync(flag, '1');
  let shift = 0;
  w.deps.now = () => Date.now() + shift; // the retry of a failed leg is paced on deps.now (ASTF-147): the test moves that clock, not the wall
  const pgidOf = (pid) => Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
  const leg = () => { const g = pgidOf(Number(readFileSync(`${flag}.pid`, 'utf8'))); return w.opsNow().find((o) => o.ticket === 'T-1' && o.state !== 'recorded' && o.pgid === g); };
  let hung = null;
  for (let i = 0; i < 30 && !hung; i++) { await w.tick(); await w.waitOps((o) => o.ticket !== 'T-1'); if (existsSync(`${flag}.pid`)) hung = await waitFor(leg, 'the hung primary leg op'); }
  assert.ok(hung, 'T-1\'s primary review leg is live and hanging');
  const pid = Number(readFileSync(`${flag}.pid`, 'utf8'));
  if (kill === 'group') try { process.kill(-hung.pgid, 'SIGKILL'); } catch { /* gone */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  await waitFor(() => (kill === 'group' ? !alive(hung.pgid) : !leaderAlive(pid)), 'the killed process is gone', { ms: 30000 });
  unlinkSync(flag);
  await w.go(() => { shift += 15 * 60 * 1000; return !!w.J().blocked['T-1'] || ['T-1', 'T-2'].every((k) => (w.decisions[k] ?? []).includes('ship_ready')); });
  assert.deepEqual(w.J().blocked, {}, 'never Blocked: a process failure of a review leg is recovered with no owner step (BRD 18.4)');
  const S = stateOf(T1), c = candidateOf(T1);
  assert.deepEqual(S.review_chain.map((r) => [r.kind, r.outcome, r.candidate_id]), [['original', 'PASS', c]], 'one accepted review, of the candidate');
  assert.equal(S.ship_ready?.candidate_id, c);
  const primaries = w.reviews().filter((r) => r.key === 'T-1' && r.leg === 'primary');
  assert.equal(primaries.length, 2, `the killed primary leg was launched once more, no more: ${J_(primaries)}`);
  assert.ok(!readFileSync(join(T1.repo, '.specs/plans/T-1.md'), 'utf8').includes('"RETRY"'), 'no owner RETRY');
  // negative control: the untouched peer's primary ran exactly once
  assert.equal(w.reviews().filter((r) => r.key === 'T-2' && r.leg === 'primary').length, 1);
});

test('ASTF-176 BRD 24.6 + 18.4 Process failures (paced retry of a lost leg): a review leg whose whole process group is SIGKILLed ends `lost` stamped with `at`; its retry, killed the same way, is NOT relaunched in the tick that settles it nor while the clock stands still, only after the back-off elapses; the ticket is never Blocked and reaches SHIP_READY while an independent ticket ships', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = multiWave(t, [{ key: 'T-1', nodes: [{ id: 'a', writes: ['src/a.txt'] }] }, { key: 'T-2', nodes: [{ id: 'x', writes: ['src/x.txt'] }] }]);
  const T1 = w.byKey['T-1'];
  T1.fx.behave({ a: { write: { 'src/a.txt': 'a1' } }, x: { write: { 'src/x.txt': 'x1' } } });
  const flag = join(w.arts, 'hang-T-1-primary');
  writeFileSync(flag, '1');
  let shift = 0;
  w.deps.now = () => Date.now() + shift; // the retry is paced on deps.now: the test moves that clock, not the wall
  const pgidOf = (pid) => Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
  const leg = () => { const g = pgidOf(Number(readFileSync(`${flag}.pid`, 'utf8'))); return w.opsNow().find((o) => o.ticket === 'T-1' && o.state !== 'recorded' && o.pgid === g); };
  const primaries = () => w.opsNow().filter((o) => o.ticket === 'T-1' && o.op.endsWith('.primary'));
  /** Tick until T-1's primary leg is live and hanging, then SIGKILL its whole process group (the launcher too). -> the killed op. */
  const hangAndKill = async () => {
    rmSync(`${flag}.pid`, { force: true });
    let hung = null;
    for (let i = 0; i < 30 && !hung; i++) { await w.tick(); await w.waitOps((o) => o.ticket !== 'T-1'); if (existsSync(`${flag}.pid`)) hung = await waitFor(leg, 'the hung primary leg op'); }
    assert.ok(hung, 'T-1\'s primary review leg is live and hanging');
    try { process.kill(-hung.pgid, 'SIGKILL'); } catch { /* gone */ }
    await waitFor(() => !alive(hung.pgid), 'the killed group is gone', { ms: 30000 });
    return hung;
  };
  /** Tick (clock unchanged) until the killed op is recorded; in the very tick that records it no new primary op may appear. -> the record. */
  const settleLost = async (killed) => {
    for (let i = 0; i < 10; i++) {
      const before = primaries().length;
      await w.tick(); await w.waitOps((o) => o.ticket !== 'T-1');
      const o = w.J().ops[killed.op_id];
      if (o.state === 'recorded') { assert.equal(primaries().length, before, `no relaunch in the tick that settles the loss: ${J_(primaries().map((x) => [x.op_id, x.state]))}`); return o; }
    }
    assert.fail(`the killed leg ${killed.op_id} was never settled`);
  };
  // first loss: stamped with `at`
  const k1 = await hangAndKill();
  const lost1 = await settleLost(k1);
  assert.equal(lost1.result?.outcome, 'lost', J_(lost1.result));
  assert.ok(Number.isFinite(lost1.result.at), `the lost leg is stamped with a finite numeric at: ${J_(lost1.result)}`);
  // the retry (after the clock passes the first back-off) is killed the same way
  shift += 15 * 60 * 1000;
  const k2 = await hangAndKill();
  assert.notEqual(k2.op_id, k1.op_id, 'the retry is a new leg op');
  const lost2 = await settleLost(k2);
  assert.equal(lost2.result?.outcome, 'lost', J_(lost2.result));
  assert.ok(Number.isFinite(lost2.result.at) && lost2.result.at >= lost1.result.at, J_(lost2.result));
  // clock standing still: the next tick reports the wait and relaunches nothing
  const n = primaries().length;
  const r = await w.tick(); await w.waitOps((o) => o.ticket !== 'T-1');
  assert.equal(primaries().length, n, `not relaunched before the back-off elapses: ${J_(primaries().map((x) => [x.op_id, x.state]))}`);
  const park = r.out?.tickets?.['T-1'];
  assert.ok(park?.parked === 'provider_failed' && park.retry_after_ms > 0, `the tick reports the paced wait: ${J_(park)}`);
  assert.equal(w.J().blocked['T-1'], undefined, 'never Blocked while paced');
  // the clock advances past the back-off: relaunched, and this time it answers
  unlinkSync(flag);
  shift += 15 * 60 * 1000;
  await w.tick(); await w.waitOps((o) => o.ticket !== 'T-1');
  assert.equal(primaries().length, n + 1, `relaunched once the back-off elapsed: ${J_(primaries().map((x) => [x.op_id, x.state]))}`);
  await w.go(() => { shift += 15 * 60 * 1000; return !!w.J().blocked['T-1'] || ['T-1', 'T-2'].every((k) => (w.decisions[k] ?? []).includes('ship_ready')); });
  assert.deepEqual(w.J().blocked, {}, 'never Blocked: no owner step');
  const S = stateOf(T1), c = candidateOf(T1);
  assert.deepEqual(S.review_chain.map((x) => [x.kind, x.outcome, x.candidate_id]), [['original', 'PASS', c]], 'one accepted review, of the candidate');
  assert.equal(S.ship_ready?.candidate_id, c);
  assert.equal(w.reviews().filter((x) => x.key === 'T-1' && x.leg === 'primary').length, 3, 'two killed primary legs and one answered: three launches, no more');
  assert.ok(!readFileSync(join(T1.repo, '.specs/plans/T-1.md'), 'utf8').includes('"RETRY"'), 'no owner RETRY');
  assert.equal(w.reviews().filter((x) => x.key === 'T-2' && x.leg === 'primary').length, 1, 'the untouched peer\'s primary ran exactly once');
});

// ------------------------------------------------------------------------------------------------- T4a: cleanup with two runs' containers

const DOCKER_IMAGE = 'alpine:3.21';
const DOCKER = !POSIX ? 'Docker containers are exercised on POSIX hosts' : (() => {
  const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 15000 });
  if (info.status !== 0) return 'no reachable Docker daemon on this host (the cleanup is verified against a real one only)';
  return spawnSync('docker', ['image', 'inspect', DOCKER_IMAGE], { stdio: 'ignore', timeout: 15000 }).status === 0 ? false : `no local ${DOCKER_IMAGE} image (no network pull in a test)`;
})();

test('ASTF-176 BRD 8.6 Automatic Resource Cleanup (+ 8.4 isolation): with two runs\' labelled containers present, cleanup of one run removes exactly its own container; the peer run\'s (and a prefix-named run\'s) survive; a wrong run id or owner removes nothing', { skip: DOCKER, timeout: 120000 }, async (t) => {
  const { dockerArgs, cleanupOwned, orphanRuns } = await import('./docker-lifecycle.mjs');
  const owner = `astf176-${process.pid}-${Date.now()}`;
  const made = [];
  t.after(() => { for (const id of made) spawnSync('docker', ['rm', '-f', id], { stdio: 'ignore', timeout: 30000 }); });
  const create = (run) => {
    const r = spawnSync('docker', ['create', '--pull', 'never', ...dockerArgs('labels', owner, run), DOCKER_IMAGE, 'true'], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    const id = r.stdout.trim();
    made.push(id);
    return id;
  };
  const exists = (id) => spawnSync('docker', ['inspect', '--format', '{{.Id}}', id], { stdio: 'ignore', timeout: 15000 }).status === 0;
  const [mine, peer, prefixed] = [create('run-a'), create('run-b'), create('run-a-2')];
  assert.deepEqual(Object.keys(orphanRuns(owner).runs).sort(), ['run-a', 'run-a-2', 'run-b'], 'three runs of this owner are visible');
  // negative controls: a run id nobody used, and the right run under another owner, remove nothing
  assert.deepEqual(cleanupOwned(owner, 'run-zzz', { dryRun: false }), { dry_run: false, containers: [], removed: 0 });
  assert.equal(cleanupOwned(`${owner}-other`, 'run-a', { dryRun: false }).removed, 0);
  assert.deepEqual([mine, peer, prefixed].map(exists), [true, true, true], 'nothing was removed by a wrong label');
  // the default is a dry run: it names exactly this run's container and removes nothing
  const dry = cleanupOwned(owner, 'run-a');
  assert.deepEqual([dry.removed, dry.containers.length, mine.startsWith(dry.containers[0])], [0, 1, true]);
  assert.equal(exists(mine), true);
  const applied = cleanupOwned(owner, 'run-a', { dryRun: false });
  assert.deepEqual([applied.removed, applied.containers.length, mine.startsWith(applied.containers[0])], [1, 1, true], JSON.stringify(applied));
  assert.deepEqual([mine, peer, prefixed].map(exists), [false, true, true], 'only run-a\'s container is gone; the active peer runs keep theirs');
  assert.deepEqual(Object.keys(orphanRuns(owner).runs).sort(), ['run-a-2', 'run-b']);
});

// ------------------------------------------------------------------------------------------------- T5: Owner Merge hand-over beside a running ticket

test('ASTF-176 BRD 24.4 Manual Delivery beside Parallel Execution (fake-engine world, real supervisor and merge child): Owner Merge validates the PR and records it SHIPPED awaiting the owner, never merged, WHILE another ticket\'s drive is live; the running ticket is never published or merged', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { makeWorld, worldDeps, opts, journal, writeState, effects } = await import('./supervisor.test-helper.mjs');
  const { installFakeGh, greenWorld, greenState, mergeCalls, HEAD, REPO, X } = await import('./merge-ops.test-helper.mjs');
  const { withJournal, journalPaths, opId } = await import('./supervisor-journal.mjs');
  const { groupAlive } = await import('./engine-io.mjs');
  const { realpathSync, mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { basename } = await import('node:path');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'a176-om-')));
  t.after(() => {
    for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ }
    const end = Date.now() + 5000;
    while (Object.values(journal(dir)?.ops ?? {}).some((o) => o.pgid && groupAlive(o.pgid) !== false) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    rmSync(dir, { recursive: true, force: true });
  });
  makeWorld(dir, [{ key: 'T1' }, { key: 'T2', behaviour: { drive: 'hang' } }], { merge_strategy: 'owner', publication: 'pull_request' });
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  for (const tk of manifest.tickets) tk.merge_class = { profile: 'STANDARD', sensitive: [] };
  writeFileSync(join(dir, 'manifest.json'), J_(manifest));
  installFakeGh(dir);
  const wt = manifest.tickets[0].worktree;
  git(wt, 'init', '-q', '-b', 'main'); writeFileSync(join(wt, 'a.txt'), 'T1'); git(wt, 'add', 'a.txt'); git(wt, 'commit', '-q', '-m', 'c');
  const head = git(wt, 'rev-parse', 'HEAD');
  const cand = JSON.parse(spawnSync(process.execPath, [join(HERE, 'candidate-id.mjs'), '--repo', wt, '--base', 'HEAD', '--exclude', '.specs'], { encoding: 'utf8' }).stdout).candidate_id;
  writeState(dir, 'T1', JSON.parse(J_(greenState({ base: { remote: 'origin', identity: `github.com/${REPO}`, ref: 'main', merge_base: 'c'.repeat(40) }, run_id: 'run-T1' })).replaceAll(`"${X}"`, J_(cand))));
  writeFileSync(join(dir, 'gh-T1.json'), J_(greenWorld()).replaceAll(HEAD, head));
  // PR-6a's recorded publication of T1 (commit, push, PR of the reviewed candidate), as merge-ops.test.mjs seeds it
  await withJournal(journalPaths(join(dir, 'journal'), 'W-S'), 'W-S', async (J) => {
    const rec = (op, result) => { const id = opId('rtest', 'T1', op, `c${cand}`); J.doc.ops[id] = { op_id: id, ticket: 'T1', op, gen: `c${cand}`, kind: 'launch', spec_kind: 'publish', state: 'recorded', result: { outcome: 'published', ...result } }; };
    rec('commit', { how: 'adopted', commit: head }); rec('push', { how: 'done', oid: head }); rec('pr', { how: 'done', number: 7, url: null });
    await J.commit();
  });
  const deps = () => worldDeps(dir, { readManifest: () => ({ ok: true, manifest: JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')), digest: worldDeps(dir).verifyWave().digest, problems: [] }),
    stateFile: (tk) => join(dir, 'state', `${tk.key}.json`),
    publishIdentity: (p) => ({ ok: true, identity: JSON.parse(readFileSync(join(dir, 'state', `${basename(p)}.json`), 'utf8')).base?.identity ?? `github.com/${REPO}` }),
    env: { ...process.env, SUP_WORLD: dir, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, FAKE_GH_DIR: dir } });
  const t2Drive = () => Object.values(journal(dir)?.ops ?? {}).find((o) => o.ticket === 'T2' && o.op === 'drive');
  let handedOver = null;
  for (let i = 0; i < 20 && !handedOver; i++) {
    for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid && o.state !== 'recorded' && o.ticket !== 'T2') await waitFor(() => groupAlive(o.pgid) === false, `op ${o.op_id} group gone`);
    await (await import('./supervisor.mjs')).tick(opts(dir), deps());
    const rec = journal(dir)?.ship_ready?.T1;
    const d = t2Drive();
    if (rec?.shipped) handedOver = { rec, t2Live: !!(d?.pgid && groupAlive(d.pgid) !== false && d.state !== 'recorded'), t2Ran: effects(dir).filter((e) => e.kind === 'drive' && e.ticket === 'T2').length };
  }
  assert.ok(handedOver, `T1 was handed over: ${J_(journal(dir)?.ship_ready)}`);
  assert.deepEqual([handedOver.rec.merge, handedOver.rec.shipped, handedOver.rec.validation], ['awaiting_owner_merge', true, { failures: [] }], 'SHIPPED after a verified hand-over, awaiting the owner');
  assert.equal(handedOver.rec.publication.pr.number, 7);
  assert.deepEqual([handedOver.t2Live, handedOver.t2Ran], [true, 1], 'the other ticket was actively running (its one drive live, not idle or Blocked) at the hand-over');
  assert.equal(mergeCalls(join(dir, 'gh-T1.json')).length, 0, 'the Factory never merged');
  assert.deepEqual(journal(dir).blocked, {});
  // negative controls: the running ticket is neither recorded ship-ready nor published nor merged, and it was launched once
  assert.equal(journal(dir).ship_ready.T2, undefined);
  assert.ok(!Object.values(journal(dir).ops).some((o) => o.ticket === 'T2' && (o.spec_kind === 'publish' || o.op.startsWith('merge'))), 'nothing of T2 is published or merged');
  assert.equal(Object.values(journal(dir).ops).filter((o) => o.ticket === 'T2' && o.op === 'drive').length, 1, 'no duplicate drive of the running ticket');
});
