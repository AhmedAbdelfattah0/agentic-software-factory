/**
 * D9 (owner decision 2026-11-28, SCRUM-257 pilot defect D9): token budgets are PASSIVE TELEMETRY.
 * `config.budget` `{ticket_tokens?, phase_tokens?}` are estimates. The engine records the estimate, the actual
 * usage and the difference; token use never gates dispatch, admission, routing, retry, recovery, escalation or
 * completion, at 100% or 1,000% over the estimate, and no warning-shaped signal is emitted.
 *
 * (a) behaviour: a node, a phase and a repair whose usage is far over its estimate still dispatch and the run
 *     progresses (RED on de45b7b: `budget_stop`, exit 2, nothing dispatched);
 * (b) guard: no blocking or warning token-budget path exists in the engine sources or the policy docs, asserted on
 *     the positive shape of what remains (the telemetry keys, the only readers, the judgment table's codes);
 * (c) telemetry: estimate, actual and delta are still recorded and reported.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, readdirSync, existsSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, codes, failReview, passReview } from './engine-test-fixture.mjs';
import { evaluateBudget } from './usage.mjs';
import { deriveTicketState } from './wave.mjs';
import { sourceState, sourceRefusal, computedJudgments } from './engine-adopt.mjs';
import { tick } from './supervisor.mjs';
import { makeWorld, worldDeps, opts, journal, effects } from './supervisor.test-helper.mjs';
/** D10: an op's envelope counts only once its launcher exited and was reaped (a zombie child still answers kill(pid, 0)). */
const leaderAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
import { waitFor } from './test-wait.test-helper.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment';
const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL = join(HERE, '..');
const REPO = join(SKILL, '..', '..');
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const usageRow = (id, tokens, over = {}) => JSON.stringify({ provider: 'claude', run_id: 'run-1', role: 'orchestrator', source: 'session',
  source_execution_id: id, input_tokens: tokens, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, ...over });
const importUsage = (fx, ...rows) => { mkdirSync(dirname(fx.usageFile()), { recursive: true }); writeFileSync(fx.usageFile(), rows.join('\n') + '\n'); };
/** Every judgment a reader could take as a token alert. */
const tokenSignals = (out) => codes(out).filter(c => /budget|token/i.test(c));
/** The engine's recorded event types: dispatches happened, and none is a token-budget event of any kind. */
function eventsOk(fx) {
  const types = fx.readState().events.map(e => e.type);
  assert.ok(types.includes('DISPATCH'), JSON.stringify(types));
  assert.deepEqual(types.filter(t => /budget|token/i.test(t)), []);
}

// ------------------------------------------------------------------ (a) behaviour

test('D9 (a) ticket: usage at 1,100% of the ticket estimate still dispatches the node and the drive completes', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { config: { budget: { ticket_tokens: 100 } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  importUsage(fx, usageRow('s:1', 1100));
  const r = fx.cli('drive');
  ok(r, 'a 10x overrun is not a stop');
  assert.equal(fx.runs('a').length, 1, 'the node was dispatched');
  assert.equal(fx.readState().nodes.a.state, 'done');
  assert.deepEqual(tokenSignals(r.out), []);
  assert.deepEqual(r.out.judgments, []);
  eventsOk(fx);
});

test('D9 (a) phase: a BUILD phase far over its phase estimate dispatches every node (the SCRUM-257 shape)', { skip: WIN_SKIP }, (t) => {
  // Each fake worker reports 6 tokens; the phase estimate is 1, so b starts with BUILD at 600% and ends at 1,200%.
  const fx = fixture(t, { config: { budget: { ticket_tokens: 1, phase_tokens: 1 } },
    nodes: [{ id: 'a', writes: ['src/a.txt'] }, { id: 'b', deps: ['a'], writes: ['src/b.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, b: { write: { 'src/b.txt': 'b1' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  importUsage(fx, usageRow('s:1', 1000, { phase: 'BUILD' }));
  const r = fx.cli('drive');
  ok(r);
  assert.deepEqual([fx.runs('a').length, fx.runs('b').length], [1, 1], 'both BUILD nodes ran');
  assert.deepEqual(Object.values(fx.readState().nodes).map(n => n.state), ['done', 'done']);
  assert.deepEqual(tokenSignals(r.out), []);
  eventsOk(fx);
});

test('D9 (a) repair: a review repair dispatches with REVIEW usage 200% over the ticket estimate; its round is counted', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { budget: { ticket_tokens: 100, phase_tokens: 1 } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  importUsage(fx, usageRow('reviewer:1', 300, { role: 'reviewer', phase: 'REVIEW' }), usageRow('repair:1', 500, { role: 'orchestrator', phase: 'REPAIR' }));
  const r = fx.cli('drive');
  ok(r);
  assert.equal(fx.runs('fix').length, 1, 'the finding-bound repair was dispatched');
  assert.equal(r.out.rounds.review_repairs['rx-1'], 1, 'the bounded repair round (a non-token safeguard) still counts');
  assert.deepEqual(tokenSignals(r.out), []);
  eventsOk(fx);
});

// ------------------------------------------------------------------ (a) obsolete token judgments: one boundary (round 2)

const OBSOLETE = ['budget_stop', 'budget_spent', 'budget_unknown'];
const LOOKALIKE = ['budget_stopped', 'BUDGET_STOP', 'budget', 'stop_budget'];
const REAL = { code: 'ownership_violation', node: 'a', reason: 'r', at: 'x' };
const J = (code) => ({ code, node: null, reason: 'BUILD phase budget reached (746274/600000)', at: '2026-11-28T14:00:00Z' });
const statusOf = (fx) => { const r = fx.cli('status'); ok(r); return r.out; };
const nextOf = (fx, last) => { const r = spawnSync(process.execPath, [join(HERE, 'engine-accepted.mjs'), 'next', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1',
  ...(last ? ['--last', last] : [])], { encoding: 'utf8', env: fx.env }); return JSON.parse(r.stdout); };
const pick = (n) => ({ action: n.action, code: n.code ?? null, cmd: n.command?.cmd ?? null, phase: n.phase ?? null });
/** An archived state for the adoption entry point (the shape engine-adopt.test.mjs archives). */
const archivedState = (judgments) => ({ schema: 'ship-ticket-engine-state-v1', ticket: 'T-1', run_id: 'run-1', plan_digest: 'sha256:plan', config: {},
  nodes: { a: { id: 'a', deps: [], reads: [], writes: ['src/a.txt'], state: 'done', attempts: 1, retries: 0, fps: {} } },
  attempts: [{ attempt_id: 'w1', status: 'exited', quiesced: true }], authority: { through: 1, trusted: [], untrusted: [] }, gates: { red: {} }, events: [], judgments, usage: [] });
const freshState = () => ({ schema: 'ship-ticket-engine-state-v1', ticket: 'T-1', run_id: 'run-2', plan_digest: 'sha256:plan', config: {}, seq: 0,
  nodes: { a: { id: 'a', deps: [], reads: [], writes: ['src/a.txt'], state: 'pending', attempts: 0, retries: 0, fps: null } },
  attempts: [], gates: { red: {} }, events: [], judgments: [], freeze: null, review_chain: [], repairs: [], usage: [] });
const adoptRefusal = (judgments) => sourceRefusal(sourceState({ state: archivedState(judgments) }, { planText: '', isAlive: () => false, final: { ok: true, authority_present: true } }), freshState());

/**
 * Every reader entry point of a judgment list, fed one list. Returns what each observed. `progress(row)` asserts the
 * run progresses as without the list; `stops(row, code)` asserts the non-token judgment `code` still stops it.
 */
const ENTRY_POINTS = {
  // status, and wave state (deriveTicketState reads ONE status), and `next` (no --last), against the same run without the list
  status_wave_next: (t, list) => {
    const fx = fixture(t, { commit: true, config: { budget: { ticket_tokens: 100 } } });
    ok(fx.cli('init', { dag: fx.dagFile }));
    const control = { status: statusOf(fx), next: pick(nextOf(fx)) };
    fx.editState(S => { S.judgments = list; });
    const status = statusOf(fx);
    return { control, status, wave: deriveTicketState({ status, runId: 'run-1' }), controlWave: deriveTicketState({ status: control.status, runId: 'run-1' }), next: pick(nextOf(fx)) };
  },
  // drive (dispatch) and the retained drive output an older engine printed (`next --last`)
  drive_and_retained_output: (t, list) => {
    const fx = fixture(t, { commit: true, config: { budget: { ticket_tokens: 100 } } });
    ok(fx.cli('init', { dag: fx.dagFile }));
    const old = { ...statusOf(fx), judgments: list.map(({ code, node, reason }) => ({ code, node, reason })), outcome: 'judgment' };
    delete old.budget;
    const last = join(fx.root, 'old-drive.json'); writeFileSync(last, JSON.stringify(old));
    const viaLast = pick(nextOf(fx, last));
    fx.editState(S => { S.judgments = list; });
    const d = fx.cli('drive');
    return { viaLast, drive: { status: d.status, codes: codes(d.out), ran: fx.runs('a').length } };
  },
  // gate ship-ready over a reviewed candidate
  ship_ready: (t, list) => {
    const fx = fixture(t, { commit: true, config: { testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } } });
    ok(fx.cli('init', { dag: fx.dagFile }));
    ok(fx.cli('drive'));
    ok(fx.gate('review', passReview('rx-1', fx.candidate())));
    fx.editState(S => { S.judgments = list; });
    const g = fx.gate('ship-ready', {});
    return { status: g.status, code: g.out?.code ?? null, reasons: g.out?.reasons ?? [] };
  },
  // adoption of an archive carrying the list (the archive's bytes are not rewritten: only its derived list is read)
  adoption: (_t, list) => { const S = archivedState(list); const before = JSON.stringify(S); const r = adoptRefusal(list);
    return { refusal: r?.code ?? null, reason: r?.reason ?? '', computed: computedJudgments(S).map(j => j.code), unchanged: JSON.stringify(S) === before }; },
};

test('D9 round 2: each obsolete token code, through EVERY reader entry point, changes nothing; mixed lists stop on the real judgment; look-alikes are untouched', { skip: WIN_SKIP }, (t) => {
  for (const code of OBSOLETE) {
    const list = [J(code)];
    const a = ENTRY_POINTS.status_wave_next(t, list);
    assert.deepEqual(codes(a.status), [], code);
    assert.deepEqual(a.wave, a.controlWave, code);
    assert.notEqual(a.wave.state, 'waiting_owner', code);
    assert.deepEqual(a.next, a.control.next, code);
    const b = ENTRY_POINTS.drive_and_retained_output(t, list);
    assert.deepEqual(b.viaLast, { action: 'run', code: null, cmd: 'drive', phase: 'BUILD' }, code);
    assert.deepEqual(b.drive, { status: 0, codes: [], ran: 1 }, code);
    const c = ENTRY_POINTS.ship_ready(t, list);
    assert.deepEqual([c.status, c.code], [0, 'ship_ready'], `${code} ${JSON.stringify(c)}`);
    const d = ENTRY_POINTS.adoption(t, list);
    assert.deepEqual([d.refusal, d.computed, d.unchanged], [null, [], true], code);
    // mixed: the token code is neutralised, the real judgment still stops at every entry point and is the one reported
    const mixed = [J(code), REAL];
    const ma = ENTRY_POINTS.status_wave_next(t, mixed);
    assert.deepEqual(codes(ma.status), ['ownership_violation'], code);
    assert.deepEqual(ma.wave, { state: 'pending', reason: 'ownership_violation' }, code); // ASTF-216: a Factory-class judgment is stepped (the engine's next still stops on it)
    assert.deepEqual([ma.next.action, ma.next.code], ['stop', 'ownership_violation'], code);
    const mb = ENTRY_POINTS.drive_and_retained_output(t, mixed);
    assert.equal(mb.viaLast.action, 'stop', code);
    assert.deepEqual(mb.drive, { status: 2, codes: ['ownership_violation'], ran: 0 }, code);
    const mc = ENTRY_POINTS.ship_ready(t, mixed);
    assert.ok(mc.status === 2 && mc.reasons.includes('judgments_unresolved'), `${code} ${JSON.stringify(mc)}`);
    const md = ENTRY_POINTS.adoption(t, mixed);
    assert.deepEqual([md.refusal, md.computed], ['adopt_source_judged', ['ownership_violation']], code);
    assert.doesNotMatch(md.reason, /budget/, code);
  }
  for (const code of LOOKALIKE) {
    const a = ENTRY_POINTS.status_wave_next(t, [J(code)]);
    assert.deepEqual(codes(a.status), [code], `look-alike ${code} is a real (unknown) judgment and is kept`);
    assert.deepEqual(ENTRY_POINTS.adoption(t, [J(code)]).computed, [code]);
  }
});

test('D9 round 2: a supervisor tick over an older engine\'s drive that ended only in a token judgment (seq unmoved) takes a new generation and the ticket progresses; a mixed one stays parked', { skip: WIN_SKIP }, async (t) => {
  const settle = async (dir) => {
    for (let i = 0; i < 40; i++) {
      await tick(opts(dir), worldDeps(dir));
      for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.kind === 'launch' && o.state !== 'recorded' && o.pgid) await waitFor(() => existsSync(o.files.envelope) && !leaderAlive(o.pid), `op ${o.op_id}`);
      if (journal(dir)?.ship_ready?.T1) return journal(dir);
    }
    return journal(dir);
  };
  const mk = (judgments) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), 'd9-sup-'))); t.after(() => rmSync(dir, { recursive: true, force: true }));
    return makeWorld(dir, [{ key: 'T1', behaviour: { drive: { judgments_once: judgments } } }]).dir; };
  for (const code of OBSOLETE) {
    const dir = mk([{ code, node: null }]);
    const Jn = await settle(dir);
    assert.ok(Jn.ship_ready?.T1, `${code}: the ticket progressed to SHIP_READY ${JSON.stringify(Object.keys(Jn.ops))}`);
    assert.ok(Object.keys(Jn.ops).some(id => /drive.*s1\.r1/.test(id)), `${code}: a new generation of the drive ran ${JSON.stringify(Object.keys(Jn.ops))}`);
  }
  const dir = mk([{ code: 'budget_stop', node: null }, { code: 'ownership_violation', node: 'a' }]);
  for (let i = 0; i < 4; i++) { await tick(opts(dir), worldDeps(dir)); for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.kind === 'launch' && o.state !== 'recorded' && o.pgid) await waitFor(() => existsSync(o.files.envelope) && !leaderAlive(o.pid), o.op_id); }
  assert.equal(effects(dir).filter(e => e.kind === 'drive').length, 1, 'mixed: the real judgment keeps the ticket parked (no blind re-run)');
  assert.equal(journal(dir).ship_ready?.T1, undefined);
});

// ------------------------------------------------------------------ (c) telemetry is fail-soft (round 1)

test('D9 (c) a malformed estimate or an unreadable usage file never fails status or drive: the telemetry reads null / usage_unknown', { skip: WIN_SKIP }, (t) => {
  for (const bad of [0, 'none', 1.5, -3]) {
    const fx = fixture(t, { config: { budget: { ticket_tokens: bad, phase_tokens: bad } } });
    ok(fx.cli('init', { dag: fx.dagFile }), String(bad));
    const s = fx.cli('status');
    ok(s, String(bad));
    assert.deepEqual(s.out.budget.ticket, { estimate: null, used: 0, delta: null }, String(bad));
    ok(fx.cli('drive'), String(bad));
    assert.equal(fx.runs('a').length, 1);
  }
  const fx = fixture(t, { config: { budget: { ticket_tokens: 100 } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  mkdirSync(join(fx.usageFile(), 'x'), { recursive: true }); // the usage path is a directory: unreadable
  const s = fx.cli('status');
  ok(s);
  assert.equal(s.out.budget.usage_unknown, true);
  assert.equal(s.out.budget.ticket.estimate, 100);
  ok(fx.cli('drive'));
  assert.equal(fx.runs('a').length, 1);
});

// ------------------------------------------------------------------ (c) telemetry

test('D9 (c) telemetry: status reports estimate, actual and delta; engine usage keeps role and source; unknown usage is recorded, not read as 0', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { config: { budget: { ticket_tokens: 2 } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const s = fx.cli('status').out;
  assert.deepEqual(s.budget, { ticket: { estimate: 2, used: 6, delta: 4 }, phase: null, usage_unknown: false });
  const rec = fx.readState().usage[0];
  assert.deepEqual([rec.role, rec.source, rec.phase, rec.input_tokens + rec.output_tokens], ['builder', 'engine', 'BUILD', 6]);
  importUsage(fx, JSON.stringify({ provider: 'codex', run_id: 'run-1', role: 'reviewer', source: 'codex', source_execution_id: 'relay-1',
    input_tokens: null, output_tokens: null, usage_status: 'unknown' }));
  const u = fx.cli('status');
  ok(u);
  assert.equal(u.out.budget.usage_unknown, true);
  assert.equal(u.out.budget.ticket.used, 6, 'unknown usage adds nothing it cannot know');
  assert.deepEqual(tokenSignals(u.out), []);
});

test('D9 (c) evaluateBudget is a measurement: estimate/used/delta at 1,000% over, and no state, threshold or verdict key', () => {
  const recs = [{ provider: 'claude', run_id: 'r', source: 'carrier', source_execution_id: 'b1', phase: 'BUILD', input_tokens: 6600, output_tokens: 0 },
    { provider: 'claude', run_id: 'r', source: 'carrier', source_execution_id: 'n1', input_tokens: 400, output_tokens: 0, in_flight: true }];
  const v = evaluateBudget(recs, { ticket_tokens: 700, phase_tokens: 600 }, { phase: 'BUILD' });
  assert.deepEqual(v, { schema: 'ship-ticket-budget-v2', metric: 'processed_tokens', used: 7000,
    ticket: { estimate: 700, used: 7000, delta: 6300 }, phase: { name: 'BUILD', estimate: 600, used: 6600, delta: 6000, usage_unknown: false },
    usage_unknown: false, in_flight_tokens: 400, phase_unknown: { records: 1, tokens: 400 } });
  assert.deepEqual(evaluateBudget(recs, {}).ticket, { estimate: null, used: 7000, delta: null }, 'no estimate: actual only');
});

// ------------------------------------------------------------------ (b) guard

const SOURCES = ['', 'lib', 'measure'].flatMap(d => readdirSync(join(HERE, d)).filter(f => f.endsWith('.mjs') && !/\.test(-helper)?\.mjs$|\.capture\./.test(f))
  .map(f => join(d, f)));
const src = (f) => readFileSync(join(HERE, f), 'utf8');

test('D9 (b) guard: token telemetry has exactly its passive readers, and no engine source carries a stop or warning token path', () => {
  assert.ok(SOURCES.includes('engine-attempts.mjs') && SOURCES.includes('wave.mjs') && SOURCES.includes('supervisor.mjs'), 'the scan sees the engine, wave and supervisor');
  // Positive: the only modules that read the telemetry are its definition, its engine accessor and the status view.
  const readers = SOURCES.filter(f => /\b(?:evaluateBudget|budgetVerdict)\b/.test(src(f))).sort();
  assert.deepEqual(readers, ['engine-attempts.mjs', 'run-engine.mjs', 'usage.mjs']);
  assert.match(src('run-engine.mjs'), /const budget = budgetVerdict\(E\);[\s\S]{0,1500}budget: budget && \{ ticket: budget\.ticket, phase: budget\.phase, usage_unknown: budget\.usage_unknown/,
    'the status view is the one consumer');
  // Inside the engine module, budgetVerdict is defined once and called by nothing (dispatch and repairs do not read it).
  assert.deepEqual(src('engine-attempts.mjs').match(/\bbudgetVerdict\b/g), ['budgetVerdict']);
  const attempts = src('engine-attempts.mjs');
  const dispatch = attempts.slice(attempts.indexOf('export async function dispatchNodes'), attempts.indexOf('/** The round counters'));
  assert.match(dispatch, /if \(!fits\(E, n, running\.keys\(\)\)\) continue;/, 'width and ownership conflicts (fits) still gate dispatch');
  assert.doesNotMatch(dispatch, /budget|usage|token/i);
  const repairs = attempts.slice(attempts.indexOf('export async function runRepairs'));
  assert.match(repairs, /const auth = authorize\(S, r\);/, 'bounded repair authorization still gates repairs');
  assert.doesNotMatch(repairs.slice(0, repairs.indexOf('const onLaunch')), /budget|usage|token/i);
  const accepted = src('engine-accepted.mjs');
  assert.match(accepted, /D9: statusOut\.budget \(token estimate\/actual\/delta\) is passive telemetry and never a blocker/);
  assert.doesNotMatch(accepted, /statusOut\.budget\b(?!\s*\(token)/, 'the accepted view never reads the token telemetry');
  // The retired codes survive in exactly one place: the legacy-normalisation list, whose only readers drop or ignore them.
  const LEGACY = "export const OBSOLETE_TOKEN_JUDGMENTS = Object.freeze(['budget_stop', 'budget_spent', 'budget_unknown']);";
  assert.ok(src('usage.mjs').includes(LEGACY));
  // ONE function, applied where judgment lists enter: state load, retained drive outputs (accepted view, supervisor), archives.
  assert.deepEqual(SOURCES.filter(f => /\bwithoutObsoleteTokenJudgments\b/.test(src(f))).sort(), ['engine-accepted.mjs', 'engine-adopt.mjs', 'run-engine.mjs', 'supervisor.mjs', 'usage.mjs']);
  assert.match(src('run-engine.mjs'), /E\.S = JSON\.parse\(readFileSync\(P\.state, 'utf8'\)\);\s+\/\/ D9[^\n]*\n\s+if \(E\.S && typeof E\.S === 'object'\) E\.S\.judgments = withoutObsoleteTokenJudgments\(E\.S\.judgments\);/, 'the state-load boundary');
  assert.doesNotMatch(attempts, /Obsolete|obsolete/, 'no per-consumer patch in the engine attempts (round-1 clearSpent/drive patches removed)');
  for (const f of SOURCES) {
    assert.doesNotMatch(src(f).replace(LEGACY, ''), /budget_stop|stop_dispatch|dispatch_allowed|budget_spent|budget_unknown|budget_unenforceable|budgetOk/, f);
  }
});

/** The judgment-code table of execution-harness.md: [codes, goes-to] per row. */
function judgmentTable(text) {
  const at = text.indexOf('| Judgment code | Goes to | Why |');
  assert.ok(at >= 0, 'the judgment table exists');
  return text.slice(at).split('\n').slice(2).filter(l => l.startsWith('|')).map(l => l.split('|').map(c => c.trim()))
    .map(c => [[...c[1].matchAll(/`([a-z_]+)`/g)].map(m => m[1]), c[2]]);
}

test('D9 (b) guard: policy docs say tokens never gate anything, and no judgment row or judgment list names a token code', () => {
  const harness = readFileSync(join(SKILL, 'references', 'execution-harness.md'), 'utf8');
  const rows = judgmentTable(harness);
  const all = rows.flatMap(([c]) => c);
  for (const c of ['confirmation_fail', 'run_mismatch', 'ownership_violation', 'quiescence_unknown']) assert.ok(all.includes(c), c); // (round_limit retired by ASTF-215)
  assert.deepEqual(all.filter(c => /budget|token/.test(c)), []);
  assert.ok(harness.indexOf('**Judgment points**') >= 0 && harness.indexOf('**Token telemetry.**') > harness.indexOf('**Judgment points**'));
  const list = harness.slice(harness.indexOf('**Judgment points**'), harness.indexOf('**Token telemetry.**'));
  assert.match(list, /`repair_unauthorized`/);
  assert.doesNotMatch(list, /`round_limit`/, 'ASTF-215: round_limit is no longer a judgment');
  assert.doesNotMatch(list, /budget/);
  const NEVER = /Token usage never gates anything/;
  const OLD = /budget_stop|stop_dispatch|budget_unenforceable|config\.budget[^.\n]{0,80}mandatory|budget is spent|spent[- ]budget|budget headroom|`config\.budget` headroom|token (?:budget )?ceiling|ticket budget only/i;
  const docs = { harness, skill: readFileSync(join(SKILL, 'SKILL.md'), 'utf8'), plan: readFileSync(join(SKILL, 'references', 'plan.md'), 'utf8'),
    adaptive: readFileSync(join(REPO, 'docs', 'adaptive-execution.md'), 'utf8'), limits: readFileSync(join(REPO, 'docs', 'engine-guarantees-and-limits.md'), 'utf8') };
  for (const [name, text] of Object.entries(docs)) {
    assert.match(text, NEVER, name);
    assert.doesNotMatch(text, OLD, name);
  }
  // Every other doc that carried a token stop, owner class or mandatory ceiling: it is gone, and the non-token limits stay.
  const others = [join(SKILL, 'references', 'review.md'), join(SKILL, 'references', 'prove.md'), join(SKILL, 'references', 'sprint.md'),
    join(REPO, 'docs', 'lifecycle.md'), join(REPO, 'AGENTS.md'), join(REPO, 'README.md'), join(REPO, 'docs', 'sprint-and-extended-run.md'),
    join(SKILL, 'references', 'harness-internals.md'), join(SKILL, 'references', 'observability.md')];
  for (const f of others) assert.doesNotMatch(readFileSync(f, 'utf8'), OLD, f);
  assert.match(readFileSync(join(SKILL, 'references', 'review.md'), 'utf8'), /Each new original review is counted as one second-reviewer run \(telemetry, never a limit\)/);
  assert.match(readFileSync(join(SKILL, 'references', 'prove.md'), 'utf8'), /the round total is reported, and neither it nor\s+token usage ever stops it/);
  assert.match(readFileSync(join(SKILL, 'references', 'sprint.md'), 'utf8'), /A change of the approved business objective requires owner approval\. Record necessary technical deviations and continue/);
  // Routing and concurrency: no rule lets token cost decide width, routing or redundancy.
  assert.match(docs.skill, /\*\*Models and concurrency\.\*\* Token usage never gates anything: concurrency is\s+governed by the agreed width, ownership and dependencies, never by token cost/);
  assert.doesNotMatch(docs.skill, /Token budget comes first|capped by cost|request to save tokens|dominate cost|Keep review cheap|costs less than a\s+cheap one/);
});
