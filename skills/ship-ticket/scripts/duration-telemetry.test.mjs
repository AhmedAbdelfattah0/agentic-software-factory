/**
 * D10 (owner, 2026-11-28): execution duration is PASSIVE telemetry. No planning, building, testing, reviewing or repair
 * operation is ever ended because of elapsed time; the estimate and the actual duration are recorded through the existing
 * records only (the attempt's `deadline.limit_ms` estimate, `started_at`, the envelope's `ended_at`, the sweep's
 * `charged_ms`); genuine infrastructure and protocol timeouts stay. Behaviour (a), recorded telemetry (b), validation (c)
 * and a source and doc guard (d) so an elapsed-time kill of development work cannot be reintroduced. The 10x/100x
 * injected-clock cases live beside the sweep they exercise (run-engine-substrate.test.mjs N1, supervisor.test.mjs D10);
 * the leftover_process cases beside the settle paths (run-engine-review3.test.mjs B, run-engine-review4.test.mjs Q,
 * supervisor.test.mjs D10).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, passReview } from './engine-test-fixture.mjs';
import { prepareDispatch, prepareAgentTask } from './carrier.mjs';
import { validateEngineDag } from './engine-dag.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const WIN_SKIP = POSIX ? false : 'POSIX process groups (known Windows limit N7)';
const ok = (r) => assert.equal(r.status, 0, r.stdout + r.stderr);
const ESTIMATE_MS = 1000;

// ---------------------------------------------------------------- (a) behaviour + (b) telemetry

test('D10 (a, b) a worker 2.5x past its duration estimate is not terminated: it completes, its valid result is accepted once; estimate and actual are recorded', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { config: { timeoutMs: ESTIMATE_MS }, behaviour: { a: { write: { 'src/a.txt': 'a1' }, delayMs: 2500 } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const r = fx.cli('drive');
  ok(r);
  assert.equal(r.out.nodes.a.state, 'done', r.stdout);
  assert.deepEqual(r.out.judgments, []);
  const S = fx.readState();
  const mine = S.attempts.filter(a => a.node === 'a');
  assert.equal(mine.length, 1, 'accepted once, never repeated');
  assert.equal(fx.runs('a').length, 1);
  const [a] = mine;
  assert.equal(a.status, 'exited');
  assert.equal(a.quiesced, true);
  if (S.durable) assert.equal(a.deadline.limit_ms, ESTIMATE_MS, 'the estimate is recorded on the attempt');
  const actual = Date.parse(a.envelope.ended_at) - Date.parse(a.started_at);
  assert.ok(actual >= 2500, `the actual duration (started_at..ended_at) is recorded: ${actual} ms`);
  assert.ok(!S.events.some(e => /timeout|deadline_exceeded|overrun/i.test(e.type)), 'no warning or interruption event');
});

test('D10 (a) a proof runner 2.5x past its duration estimate is not terminated: it completes and its pass binds the local proof', { skip: WIN_SKIP }, (t) => {
  const slow = { cmd: process.execPath, args: ['-e', 'setTimeout(() => process.exit(0), 2500)'] };
  const fx = fixture(t, { commit: true, config: { timeoutMs: ESTIMATE_MS, testCommands: { slow } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', passReview('rx-1', fx.candidate())));
  const r = fx.gate('ship-ready', {});
  ok(r);
  const S = fx.readState();
  const proof = S.attempts.filter(a => a.kind === 'proof');
  assert.deepEqual(proof.map(a => a.status), ['exited'], 'one runner, completed, never repeated');
  assert.equal(proof[0].envelope.timedOut, false);
  assert.ok(S.local_proof.commands.every(c => c.result === 'pass'), JSON.stringify(S.local_proof.commands));
});

test('D10 (a) a worker that exits 0 but wrote outside its write set is NOT a valid result: with an unprovable group it stays unknown, quiescence_unknown, lock kept', { skip: WIN_SKIP }, async (t) => {
  const fx = fixture(t, { nodes: [{ id: 'a', writes: ['src/a.txt'], resources: ['db:test'] }], behaviour: { a: { write: { 'src/a.txt': 'a1', 'src/outside.txt': 'x' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { drive } = await import('./run-engine.mjs');
  const r = await drive(fx.ctx({ groupAlive: () => null }));
  assert.equal(r.outcome, 'judgment', JSON.stringify(r));
  const s = fx.readState(), a = s.attempts[0];
  assert.deepEqual([a.status, a.leftover_process], ['unknown', undefined]);
  assert.equal(s.locks['db:test'], a.attempt_id, 'the lock stays held: no second writer may run beside the unproven group');
  assert.ok(s.judgments.some(j => j.code === 'quiescence_unknown'), JSON.stringify(s.judgments));
});

test('D10 compat: a state written before D10 with timed_out attempts, late_envelope and deadline.timed_out still loads, verifies and drives', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { nodes: [{ id: 'a', writes: ['src/a.txt'] }, { id: 'b', writes: ['src/b.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, b: { write: { 'src/b.txt': 'b1' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive', { until: 'a' }));
  fx.editState((S) => {
    S.attempts.push({ attempt_id: 'att-old-timeout', kind: 'node', node: 'a', status: 'timed_out', quiesced: true, pid: 999998, pgid: 999998,
      late_envelope: { file: '/gone', exit_code: 0 },
      ...(S.durable ? { deadline: { schema: 'ship-ticket-deadline-v0', limit_ms: 1000, clock: 'uv_hrtime+boot_id', boot_id: 'old', start_ns: '1', observed_ns: '1', charged_ms: 1001,
        unmeasured: [], measurement: 'unqualified', over_while_alive: { charged_ms: 1001 }, timed_out: { charged_ms: 1001, signalled: true } } } : {}) });
  });
  ok(fx.cli('status'));
  const r = fx.cli('drive');
  ok(r);
  assert.equal(r.out.nodes.b.state, 'done', r.stdout);
  assert.equal(fx.readState().attempts.find(a => a.attempt_id === 'att-old-timeout').status, 'timed_out', 'the recorded field is kept as telemetry');
});

// ---------------------------------------------------------------- (c) validation: timeoutMs is an optional estimate

test('D10 (c) timeoutMs is optional: the carrier and the DAG accept a task, a dispatch and a config without it', (t) => {
  const root = fixture(t, {}).root;
  const work = join(root, 'w'); mkdirSync(work, { recursive: true });
  const prompt = join(root, 'p.txt'); writeFileSync(prompt, 'x');
  const modelMap = { strong: 'claude-opus-x', inherit: 'claude-sonnet-x', cheap: 'claude-haiku-x' };
  const task = prepareAgentTask({ provider: 'claude', nodeId: 'review-primary', workdir: work, promptFile: prompt, modelMap });
  assert.equal(task.timeoutMs, null, 'no estimate: recorded as null');
  const plan = prepareDispatch({ phase: 'BUILD', provider: 'claude', nodeId: 'a', workdir: work, ownership: { writes: ['src'] }, promptFile: prompt, modelMap });
  assert.equal(plan.timeoutMs, null);
  assert.equal(prepareDispatch({ phase: 'BUILD', provider: 'claude', nodeId: 'a', workdir: work, ownership: { writes: ['src'] }, promptFile: prompt, modelMap, timeoutMs: 7200000 }).timeoutMs,
    7200000, 'an estimate above the former 1 h ceiling is accepted as given');
  assert.throws(() => prepareDispatch({ phase: 'BUILD', provider: 'claude', nodeId: 'a', workdir: work, ownership: { writes: ['src'] }, promptFile: prompt, modelMap, timeoutMs: -1 }), /positive integer/);
  validateEngineDag({ schema: 'ship-ticket-engine-dag-v1', config: { provider: 'claude' }, nodes: [{ id: 'a', promptFile: '/p' }] });
});

// ---------------------------------------------------------------- (d) source guard

const SOURCES = readdirSync(HERE).filter(f => f.endsWith('.mjs') && !/\.test\.mjs$|test-helper/.test(f)).map(f => f)
  .concat(readdirSync(join(HERE, 'lib')).filter(f => f.endsWith('.mjs') && !/\.test\.mjs$|test-helper/.test(f)).map(f => `lib/${f}`));
const src = (f) => readFileSync(join(HERE, f), 'utf8');
/** The body of `name` in `text` (from its declaration to the next top-level declaration). */
function body(text, decl) {
  const i = text.indexOf(decl);
  assert.ok(i >= 0, `declaration ${decl} found`);
  const rest = text.slice(i + decl.length);
  const end = rest.search(/\n(?:export )?(?:async )?(?:function|const|let|class) |\n\/\*\*/);
  return rest.slice(0, end < 0 ? undefined : end);
}

/**
 * Every setTimeout call site in the ship-ticket sources, with why it is not an execution ceiling. A new site, or a changed
 * count, fails until it is classified here (D10 inventory, IMPL-D10-REPORT.md §1).
 */
const TIMER_SITES = {
  'brief.mjs': [1, 'debate-probe outer bound of an owner-run relay qualification probe (diagnostic, not development work)'],
  'carrier.mjs': [1, 'delay() inside terminateTree, waiting for a group the caller already decided to reap (post-exit or cancellation)'],
  'engine-io.mjs': [1, 'frameCloseMs: how long the result pipe may stay open AFTER the launcher exited (evidence integrity)'],
  'engine-quiesce.mjs': [1, 'delay() inside killGroup, which only retire()/quiesce() of an ended attempt calls'],
  'engine-test-fixture.mjs': [4, 'test fixture'],
  'harness.mjs': [1, 'sleep() between host admission probes'],
  'host-admit.mjs': [1, 'post-exit wait for the admitted group to vanish before the claim release; never a kill'],
  'launcher.mjs': [5, 'post-exit drain, resource sampler, signal re-raise: all after or beside the provider, never a kill of it'],
  'supervisor.mjs': [1, 'delay() of the post-envelope QUIESCE_WAIT_MS'],
  'lib/durable-io.mjs': [1, 'delay() between lock and fsync retries'],
};

test('D10 (d) every setTimeout site in the sources is a classified infrastructure wait; none is an execution ceiling', () => {
  assert.ok(SOURCES.includes('engine-attempts.mjs') && SOURCES.includes('supervisor.mjs') && SOURCES.includes('lib/deadline.mjs'), 'the scan reads the engine, the supervisor and the duration record');
  const found = Object.fromEntries(SOURCES.map(f => [f, (src(f).match(/setTimeout\(/g) ?? []).length]).filter(([, n]) => n > 0));
  assert.deepEqual(found, Object.fromEntries(Object.entries(TIMER_SITES).map(([f, [n]]) => [f, n])));
});

test('D10 (d) the attempt, runner, carrier, sweep and supervisor paths carry no elapsed-time kill, and do carry the telemetry and settle paths', () => {
  const attempts = src('engine-attempts.mjs');
  const run = body(attempts, 'async function runAttempt(');
  assert.match(run, /await exited;\s+await settle\(E, a, \{ wait: 2000, owned: true \}\);/, 'the launcher waits for its attempt to end by itself, then settles');
  assert.match(run, /armAttempt\(S, a, estimate,/, 'the estimate is recorded');
  assert.doesNotMatch(run, /setTimeout|killGroup|taskkill|timedOut/);
  const settle = body(attempts, 'export async function settle(');
  assert.match(settle, /^E, a, \{ wait = 0, owned = false, bootEnded = false \} = \{\}\)/, 'settle takes no timeout or deadline flag');
  assert.match(settle, /retireOrLeave\(S, a, E\.alive, 'exited', how, completedValid\(E, a, env\)\)/);
  assert.doesNotMatch(settle, /timed_out|late_envelope|deadlineWins/);

  const runner = body(src('engine-io.mjs'), 'export function gateRunner(');
  assert.equal((runner.match(/setTimeout\(/g) ?? []).length, 1);
  assert.match(runner, /setTimeout\(\(\) => r\(false\), frameCloseMs\)/, 'the only timer is the post-exit pipe-close grace');
  assert.match(runner, /const timedOut = false;/);
  assert.doesNotMatch(runner, /killGroup|taskkill|killGrace/);

  const dispatch = body(src('carrier.mjs'), 'export async function dispatch(');
  assert.doesNotMatch(dispatch, /setTimeout|plan\.timeoutMs\)/);
  assert.match(dispatch, /leftover_process: treeTerminated === false, estimated_ms: plan\.timeoutMs/);

  const sweep = body(src('run-engine.mjs'), 'export async function reconcileDeadlines(');
  assert.doesNotMatch(sweep, /killGroup|timedOut|timed_out|quiescence_unknown|over_while_alive|m\.expired/);
  assert.match(sweep, /observe\(a\.deadline, clock\)/, 'the duration is still measured');
  assert.match(sweep, /settle\(E, a, \{ bootEnded: true \}\)/, 'boot-identity recovery stays');

  const sup = src('supervisor.mjs');
  const supSweep = body(sup, 'export async function sweep(');
  assert.doesNotMatch(supSweep, /killGroup|process\.kill|timed_out: \{/); // `r.timed_out` is the bounded reconcile subprocess (infrastructure)
  assert.match(supSweep, /charged_ms: seen\.charged_ms, estimate_ms: rec\.limit_ms/);
  assert.doesNotMatch(sup, /process\.exit\(70\)/, 'no in-process tick bound');

  assert.doesNotMatch(body(src('fast-checks.mjs'), 'function runOne('), /setTimeout/);
  for (const f of SOURCES) {
    assert.doesNotMatch(src(f), /clampTimeout|deadlineWins|killGraceMs/, `${f}: a removed elapsed-time mechanism is back`);
  }
  for (const f of ['engine-gates.mjs', 'engine-units.mjs', 'engine-prove.mjs']) assert.match(src(f), /retireRunner\(/, `${f}: the runner settle path`);
  assert.match(src('gate.mjs'), /retireOrLeave\(state, attempt, deps\.isGroupAlive, 'exited', \{ owned: true \}, valid\)/);
});

// ---------------------------------------------------------------- (d) doc guard

const DOCS = ['skills/ship-ticket/SKILL.md', 'skills/ship-ticket/references/execution-harness.md', 'docs/adaptive-execution.md',
  'docs/engine-guarantees-and-limits.md', 'AGENTS.md'];
const ANCHOR = 'Execution duration is passive telemetry';
const RETIRED = [/enforce its deadline and cancel/, /Set the watchdog to the remaining ceiling/, /enforceable primary-review deadlines missing/,
  /clamped to 1 s\.\.1 h for both validation and the\s+timer/, /the launcher's in-process timers\s+remain the only enforcer/,
  /killed on timeout/, /Preflight reliable deadline and\s+cancellation support/, /verified\s+deadline\/cancellation route/];

test('D10 (d) the policy docs state durations are telemetry only and carry none of the retired elapsed-time kill rules', () => {
  for (const d of DOCS) assert.ok(readFileSync(join(ROOT, d), 'utf8').includes(ANCHOR), `${d} states: ${ANCHOR}`);
  const all = ['skills/ship-ticket/SKILL.md', ...readdirSync(join(ROOT, 'skills/ship-ticket/references')).map(f => `skills/ship-ticket/references/${f}`),
    ...readdirSync(join(ROOT, 'docs')).map(f => `docs/${f}`), 'AGENTS.md'].filter(f => f.endsWith('.md'));
  assert.ok(all.length > 20, 'the scan read the skill references and docs');
  for (const f of all) {
    const text = readFileSync(join(ROOT, f), 'utf8');
    for (const re of RETIRED) assert.doesNotMatch(text, re, `${f} still carries a retired elapsed-time rule`);
  }
});
