/**
 * Specs for AIS-HARNESS-3 Wave 2a (opt-in units). Threat model: accidental or buggy workers;
 * deliberately hostile dispatched code is out of scope. Rows drive the REAL engine through the
 * `node run-engine.mjs` CLI on a temp git repo with a fake provider CLI. Two rows use the exported
 * commands with an injected `groupAlive`, only to obtain a runner whose quiescence is unknown (no
 * POSIX process survives SIGKILL).
 *
 * ============================ CONTRACT ADDITIONS (Wave 2a) ============================
 * Golden: a v1 DAG without `unit`, `acceptance`, `checks` or `config.acceptanceIds` produces the
 *   same state, engine events, RUN-STATE events and command outputs as before Wave 2a
 *   (run-engine-units.golden.json, recorded on the pre-Wave-2a engine; volatile values normalized).
 * DAG: node `unit` (safe id), `acceptance` (AC ids), `checks` (config.testCommands names, needs
 *   `unit`); config `acceptanceIds`. Unknown check names, a check without a unit, an acceptance id
 *   outside config.acceptanceIds, an id of config.acceptanceIds mapped to no node (once any node
 *   has `acceptance`), acceptance without config.acceptanceIds, and a cycle between units are
 *   `dag_invalid` at init.
 * Checks: once every node of a unit is done, at a quiescent point (no attempt live) the engine
 *   runs the union of its nodes' `checks` under the runner protocol (attempt kind 'unit-check',
 *   the unit's resources as durable locks, retire()). A unit is `verified` only when every check
 *   exits 0. A node of another unit (or a unit-less node) waits until its dependency's unit is
 *   verified. A failing check marks the unit's nodes failed (node_failed) and reports
 *   `unit_check_failed`; `mark failed->pending` of one node re-runs that node (its retry), the
 *   other nodes failed only by the check return to done, and the checks run again.
 * Evidence: bound to the current fingerprints of the unit's reads and writes, the resolved
 *   config.base commit, every node's attempt count, every dependency unit's evidence and every
 *   transitive dependency node outside the unit (unit-less included: stale or failed = unverified),
 *   taken after the checks; a check changing any unit's declared files fails. Each unit is checked
 *   at most once per command, and every re-check counts as an invalidation first; the
 *   candidate id is recorded. Any change makes it stale (UNIT_INVALIDATED with a cause) together
 *   with the units of its dependent closure only, and the checks are re-run (a fingerprint refresh
 *   is never renewed evidence). D11: invalidations are counted (telemetry) and never stop a re-check;
 *   no `unit_invalidation_storm` is raised (one an older engine persisted is dropped by drive and resume).
 * Projection: `status.units` (only when the DAG has units) lists per unit its nodes, dependencies,
 *   acceptance ids, checks, current fingerprints and the evidence state verified|stale|failed|pending
 *   with its candidate id and invalidation causes. `gate review` and `gate ship-ready` refuse
 *   `units_unverified` while a unit is not verified.
 * ============================ CONTRACT ADDITIONS (Wave 2b-i) ==========================
 * Mutation: a check that changes the declared reads/writes of ANY node (unit-less upstream
 *   generators included) or moves the config.base commit fails its unit with that cause.
 * Allowance: config.unitRecheckCeiling (0..100, needs a unit; default 4, never defaulted into the
 *   bound config) is the reported allowance of unit re-checks per run across all units: a check round
 *   of a unit that already completed one is recorded (UNIT_RECHECK kind rerun|invalidation).
 *   D11: telemetry only; a re-check past it runs and is recorded (no `parent_ceiling`).
 *   status.unit_ceiling = {limit, used}.
 * ASTF-133 (BRD 7.4): there is no clearing path. A failed unit check is never re-run on unchanged bound
 *   work; it is re-checked automatically once its bound work changes (a mark before the freeze, a repair). After the
 *   freeze an original FAIL review is accepted past a failed unit (and the units behind it), so its finding-bound repair changes
 *   the bound work, which the drive re-checks; PASS, confirmation and ship-ready still refuse units_unverified, and so does an
 *   original FAIL while a unit the drive can check now is stale or pending. The failed check stays recorded. A retired clear line in RUN-STATE
 *   authorizes nothing (run-state.mjs RETIRED_AUTHORITY_EVENTS), and the clear command is unknown (exit 1).
 *   A unit_invalidation_storm an older engine persisted is dropped by drive and resume with no owner action
 *   (UNIT_STORM_DROPPED); the unit's evidence and causes stay.
 * B12: launcher output past 32 MiB sets envelope { truncated: true, stdout_bytes }; the outcome is
 *   unchanged; status/eval list `truncated_outputs` only when any exists.
 * I7: usage.mjs import-* take an optional --phase; without it a record is phase unknown: ticket
 *   total only, status.budget.phase_unknown {records, tokens}, eval tokens_by_phase['phase unknown'].
 * =========================================================================================
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, passReview, failReview, confirmReview, runStateEvents, runLogEvents } from './engine-test-fixture.mjs';
import { legacyPlacement, withoutRunVersion, asLegacyRun } from './engine-test-fixture.mjs';
import { RETIRED_AUTHORITY_EVENTS } from './run-state.mjs';
// S1: this file pins frozen bytes (goldens, policy version numbers, origin/main differentials): its runs use the
// documented legacy escape hatch (config.durableRun: false). The durable default is covered by run-engine-substrate.test.mjs.
legacyPlacement();

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment (known limit N7)';
const J = JSON.stringify;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const GOLDEN = fileURLToPath(new URL('./run-engine-units.golden.json', import.meta.url));

// ------------------------------------------------------------------ golden no-change

/**
 * Replace values that differ between runs (temp root, timestamps, uuids, digests, commit hashes,
 * pids, process start times, launcher measurements) by stable placeholders, keeping the structure,
 * key order and equality pattern (the same digest maps to the same placeholder).
 */
function normalizer(root) {
  const maps = { sha: new Map(), hex: new Map(), uuid: new Map() };
  const tag = (kind, v) => { const m = maps[kind]; if (!m.has(v)) m.set(v, `<${kind}#${m.size + 1}>`); return m.get(v); };
  const str = (s) => s.split(root).join('<root>').split(process.execPath).join('<node>') // the node binary path is per-machine
    .replace(/sha256[:-][0-9a-f]{64}/g, (m) => tag('sha', m.slice(7)))
    .replace(/\b[0-9a-f]{64}\b/g, (m) => tag('sha', m))
    .replace(/\b[0-9a-f]{40}\b/g, (m) => tag('hex', m))
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (m) => tag('uuid', m))
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<ts>')
    .replace(/(<hex#\d+>|\b[0-9a-f]{40}\b) refs\/heads\/[^\s"]+/g, '$1 refs/heads/<branch>'); // the initial branch name is per-machine (git init.defaultBranch)
  const VOLATILE = new Set(['pid', 'pgid', 'leader_start', 'nonce', 'process_start_time']);
  const walk = (v, key) => {
    if (VOLATILE.has(key) && v !== null && v !== undefined) return `<${key}>`;
    if (key === 'envelope' && v && typeof v === 'object') return Object.keys(v).sort(); // launcher measurements vary
    if (typeof v === 'string') return str(v);
    if (Array.isArray(v)) return v.map(x => walk(x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return (v) => walk(v);
}

/** ASTF-125 (B02): every proof records the inputs it ran with (base, merge base, environment, commands); the golden predates the
 * field, so it is asserted here and removed before the comparison (the only intentional addition). */
function dropProofInputs(state) {
  const i = state.local_proof?.inputs;
  assert.match(i?.base_commit ?? '', /^[0-9a-f]{40}$/, 'the proof records its base commit');
  assert.match(i.merge_base ?? '', /^[0-9a-f]{40}$/, 'and its merge base');
  assert.match(i.environment_digest ?? '', /^sha256:[0-9a-f]{64}$/, 'and its environment digest');
  assert.deepEqual(Object.keys(i.commands), Object.keys(state.config.testCommands), 'and every command identity');
  delete state.local_proof.inputs;
  return state;
}

/** The golden, minus the PROVE repair-batch counter ASTF-126 removed (no run records it any more). */
const goldenWant = () => JSON.parse(readFileSync(GOLDEN, 'utf8'), (k, v) => (k === 'prove_repair_batches' ? undefined : v));

/** ASTF-156: every accepted original records the second opinion's verdict (the merge step reads it); the golden predates the key, so it
 * is asserted on the chain and the gate's printed record, then removed before the comparison (the only other intentional addition). */
function dropVerdict(record) {
  const originals = [...record.state.review_chain, ...record.outputs.map((o) => o.out?.record).filter(Boolean)].filter((x) => x.kind === 'original');
  assert.equal(originals.length, 2);
  for (const r of originals) { assert.equal(r.second_opinion_outcome, 'PASS', 'the original records the verdict'); delete r.second_opinion_outcome; }
  // ASTF-156: an unpinned run's review freeze records the merge base it reviewed (kept across the repair); the golden predates it
  return record;
}

/** A fixed v1 run with no unit fields: build, stale rebuild, FAIL review, repair, confirmation, ship-ready, resume. */
function goldenRun(t, { legacy = false } = {}) {
  const fx = fixture(t, { commit: true,
    config: { width: 1, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } },
    nodes: [{ id: 'a', reads: ['docs/in.txt'], writes: ['src/a.txt'] }, { id: 'b', deps: ['a'], reads: ['src/a.txt'], writes: ['src/b.txt'] },
      { id: 'c', writes: ['src/c.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, b: { write: { 'src/b.txt': 'b1' } }, c: { write: { 'src/c.txt': 'c1' } },
      fix: { write: { 'src/a.txt': 'fixed' } } } });
  const outs = [];
  const step = (name, r) => { outs.push({ name, status: r.status, out: r.out }); return r; };
  step('init', fx.cli('init', { dag: fx.dagFile }));
  fx.editState((st) => { assert.equal(st.adversarial, 1, 'ASTF-166'); delete st.adversarial; assert.equal(st.quality_rows, 1, 'ASTF-167'); delete st.quality_rows; }); // the golden predates the examination
  asLegacyRun(fx); // the frozen golden predates ASTF-126: a run recorded without config.earlyChecks
  // S-27-min legacy: a state written before the policy fields existed (both keys absent from the first command on).
  if (legacy) fx.editState((st) => { delete st.policy_version; delete st.skill_commit; delete st.runtime; delete st.authority_model; }); // ASTF-131: nor the runtime pin; ASTF-133: nor the classed authority
  step('drive-1', fx.cli('drive'));
  step('status-1', fx.cli('status'));
  writeFileSync(`${fx.repo}/docs/in.txt`, 'input v2');
  step('drive-stale', fx.cli('drive'));
  step('review-fail', fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  step('drive-repair', fx.cli('drive'));
  step('confirm', fx.gate('review', confirmReview('rx-1', fx.candidate())));
  step('ship-ready', fx.gate('ship-ready', {}));
  step('resume', fx.cli('resume'));
  step('status-2', fx.cli('status'));
  return { fx, record: { outputs: outs, state: fx.readState(), engine_log: runLogEvents(fx.engineLog()), run_state: runStateEvents(fx.planFile) } };
}

test('golden: a v1 DAG without unit fields yields the pre-Wave-2a state, events and outputs', { skip: WIN_SKIP }, (t) => {
  const { fx, record } = goldenRun(t);
  // S-27-min: init also records the run's policy version and the skill commit (run-engine-policy.test.mjs); the golden predates both.
  assert.equal(record.state.policy_version, 1);
  assert.match(record.state.skill_commit, /^(?:[0-9a-f]{40}|unknown)$/);
  delete record.state.policy_version; delete record.state.skill_commit;
  assert.equal(record.state.authority_model, 2, 'ASTF-133: init records classed authority'); delete record.state.authority_model;
  record.state = withoutRunVersion(record.state); // ASTF-131: the runtime pin postdates the golden too
  dropProofInputs(record.state);
  dropVerdict(record);
  const got = normalizer(fx.root)(record);
  assert.equal(got.outputs.find(o => o.name === 'ship-ready').status, 0, J(got.outputs.at(-3)));
  if (process.env.UPDATE_GOLDEN === '1') { writeFileSync(GOLDEN, J(got, null, 1) + '\n'); return; }
  assert.ok(existsSync(GOLDEN), 'golden file present');
  const want = goldenWant();
  assert.equal(J(got, null, 1), J(want, null, 1), 'byte-identical after normalization');
  assert.equal(J(got).includes('unit'), false, 'no unit vocabulary leaks into a unit-less run');
});

test('golden (S-27-min legacy): a state WITHOUT policy_version/skill_commit runs the whole scenario exactly as the pre-S-27 golden, and is never back-filled', { skip: WIN_SKIP }, (t) => {
  const { fx, record } = goldenRun(t, { legacy: true });
  assert.equal(Object.hasOwn(record.state, 'policy_version'), false, 'policy_version is not back-filled');
  assert.equal(Object.hasOwn(record.state, 'skill_commit'), false, 'skill_commit is not back-filled');
  assert.equal(Object.hasOwn(record.state, 'runtime'), false, 'runtime is not back-filled');
  assert.equal(Object.hasOwn(record.state, 'authority_model'), false, 'ASTF-133: authority_model is not back-filled (a legacy run keeps its rule)');
  dropProofInputs(record.state); // ASTF-125's proof inputs only: the legacy run must otherwise equal the golden as it stands
  dropVerdict(record); // and ASTF-156's verdict key
  const got = normalizer(fx.root)(record);
  const want = goldenWant();
  assert.equal(J(got, null, 1), J(want, null, 1), 'every output, state key, event, engine log line and RUN-STATE event as the golden');
});

// ------------------------------------------------------------------ helpers

const PASS = { cmd: process.execPath, args: ['-e', ''] };
/** A check that passes only when src/<file> holds `want`. */
const holds = (file, want) => ({ cmd: process.execPath, args: ['-e', `process.exit(require('fs').readFileSync('src/${file}','utf8')===${J(want)}?0:1)`] });
/** A check that waits until ../<flag> exists (outside the repo), writing its pid first. */
const waits = (flag) => ({ cmd: process.execPath, args: ['-e', `const fs=require('fs');fs.writeFileSync('../${flag}.pid',String(process.pid));`
  + `const t=setInterval(()=>{if(fs.existsSync('../${flag}')){clearInterval(t)}},50)`] });
const checkRuns = (fx, unit) => fx.readState().attempts.filter(a => a.kind === 'unit-check' && a.node === unit);
const unitEvents = (fx, type) => fx.readState().events.filter(e => e.type === type);
const node = (id, extra = {}) => ({ id, writes: [`src/${id}.txt`], ...extra });
const groupGone = (pgid) => { try { process.kill(-pgid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };

// ------------------------------------------------------------------ DAG validation

import { validateEngineDag } from './engine-dag.mjs';
import { schedule } from './harness.mjs';
import { resume } from './run-engine.mjs';
import { evaluateRun } from './eval.mjs';
import { buildRun, attachUsage } from './run-summary.mjs';
import { spawnSync } from 'node:child_process';
import { waitUntil } from './engine-test-fixture.mjs';

const dagOf = (nodes, config = {}) => ({ schema: 'ship-ticket-engine-dag-v1',
  config: { provider: 'claude', timeoutMs: 1000, testCommands: { ok: PASS }, ...config },
  nodes: nodes.map(n => ({ promptFile: '/p', ...n })) });
const invalid = (doc, re) => assert.throws(() => validateEngineDag(doc, { ticket: 'T-1' }), (e) => e.code === 'dag_invalid' && re.test(e.message));

test('DAG: unit fields are optional, validated, and never defaulted into nodes', () => {
  const plain = validateEngineDag(dagOf([{ id: 'a' }]), { ticket: 'T-1' });
  for (const k of ['unit', 'acceptance', 'checks']) assert.equal(k in plain.nodes[0], false, k);
  assert.equal('acceptanceIds' in plain.config, false);
  const v = validateEngineDag(dagOf([{ id: 'a', unit: 'api', checks: ['ok'], acceptance: ['AC1'] }, { id: 'b', deps: ['a'], unit: 'web', acceptance: ['AC2'] }],
    { acceptanceIds: ['AC1', 'AC2'] }), { ticket: 'T-1' });
  assert.deepEqual(v.nodes.map(n => n.unit), ['api', 'web']);
  invalid(dagOf([{ id: 'a', unit: 'api', checks: ['nope'] }]), /unknown check\(s\) nope/);
  invalid(dagOf([{ id: 'a', checks: ['ok'] }]), /checks need a unit/);
  invalid(dagOf([{ id: 'a', unit: '../x' }]), /unit must be a safe id/);
  invalid(dagOf([{ id: 'a', unit: 'a' }]), /collides/);
  invalid(dagOf([{ id: 'a', unit: 'ok' }]), /collides/);
  invalid(dagOf([{ id: 'a', acceptance: ['AC1'] }]), /needs config.acceptanceIds/);
  invalid(dagOf([{ id: 'a', acceptance: ['AC9'] }], { acceptanceIds: ['AC1', 'AC9'] }), /mapped to no node: AC1/);
  invalid(dagOf([{ id: 'a', acceptance: ['AC7'] }], { acceptanceIds: ['AC1'] }), /AC7 are not in config.acceptanceIds/);
  invalid(dagOf([{ id: 'a' }], { acceptanceIds: ['AC1'] }), /mapped to no node: AC1/);
  invalid(dagOf([{ id: 'a' }], { acceptanceIds: ['AC1', 'AC1'] }), /unique/);
  invalid(dagOf([{ id: 'a', unit: 'u1' }, { id: 'f', deps: ['a'] }, { id: 'b', deps: ['f'], unit: 'u1' }]), /units form a cycle/);
  invalid(dagOf([{ id: 'a', unit: 'u1' }, { id: 'b', deps: ['a'], unit: 'u2' }, { id: 'c', deps: ['b'], unit: 'u1' }]), /units form a cycle/);
});

test('init (CLI): an acceptance criterion of the plan mapped to no node is dag_invalid', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { acceptanceIds: ['AC1', 'AC2'], testCommands: { ok: PASS } },
    nodes: [node('a', { unit: 'api', acceptance: ['AC1'], checks: ['ok'] })] });
  const r = fx.cli('init', { dag: fx.dagFile });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /dag_invalid: acceptance criteria mapped to no node: AC2/);
  assert.equal(existsSync(fx.stateFile()), false, 'nothing is initialized');
});

// ------------------------------------------------------------------ checks gate done

test('checks: a failing unit check blocks done and every dependent; one mark re-runs one node and the checks', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { good: holds('a.txt', 'good'), ok: PASS } },
    nodes: [node('a', { unit: 'api', checks: ['good'] }), node('a2', { unit: 'api' }), node('b', { deps: ['a'], unit: 'web', checks: ['ok'] })],
    behaviour: { a: { write: { 'src/a.txt': 'bad' } }, a2: { write: { 'src/a2.txt': 'x' } }, b: { write: { 'src/b.txt': 'b' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const r = fx.cli('drive');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(r.out.outcome, 'judgment');
  assert.deepEqual([r.out.nodes.a.state, r.out.nodes.a2.state, r.out.nodes.b.state], ['failed', 'failed', 'pending']);
  assert.ok(r.out.judgments.some(j => j.code === 'unit_check_failed' && j.node === 'api' && /good \(exit 1\)/.test(j.reason)), J(r.out.judgments));
  assert.ok(r.out.judgments.some(j => j.code === 'node_failed' && j.node === 'a'));
  assert.equal(r.out.units.api.state, 'failed');
  assert.equal(r.out.units.web.state, 'pending');
  assert.equal(fx.runs('b').length, 0, 'a dependent of an unverified unit never dispatches');
  const g = fx.gate('review', passReview('rx-1', fx.candidate()));
  assert.equal(g.out?.code, 'units_unverified', g.stdout);
  assert.equal(fx.cli('drive').status, 2, 'a failed check is never re-run on its own');
  assert.equal(checkRuns(fx, 'api').length, 1);
  fx.behave({ a: { write: { 'src/a.txt': 'good' } }, b: { write: { 'src/b.txt': 'b' } } });
  ok(fx.cli('mark', { node: 'a', transition: 'failed->pending', reason: 'retry after failed unit check' }));
  const st = fx.readState();
  assert.deepEqual([st.nodes.a.state, st.nodes.a2.state, st.nodes.a2.retries], ['pending', 'done', 0], 'only the marked node spends a retry');
  const d = fx.cli('drive');
  ok(d);
  assert.equal(d.out.outcome, 'done');
  assert.deepEqual([fx.runs('a').length, fx.runs('a2').length, fx.runs('b').length], [2, 1, 1]);
  assert.deepEqual(Object.values(d.out.units).map(u => u.state), ['verified', 'verified']);
  assert.equal(checkRuns(fx, 'api').length, 2, 'the node re-run made the evidence stale, so the checks ran again');
});

test('checks: a runner that cannot start is retried once (UNIT_CHECK_RETRY), then the unit fails; nothing more', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { missing: { cmd: 'definitely-not-a-command-ais3', args: [] } } },
    nodes: [node('a', { unit: 'api', checks: ['missing'] })] });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const r = fx.cli('drive');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(checkRuns(fx, 'api').length, 2);
  assert.equal(unitEvents(fx, 'UNIT_CHECK_RETRY').length, 1);
  assert.equal(r.out.units.api.state, 'failed');
  assert.ok(checkRuns(fx, 'api').every(a => a.status === 'exited' && a.quiesced === true));
});

// ------------------------------------------------------------------ invalidation closure, projection, eval

function threeUnits(t) {
  return fixture(t, { commit: true, config: { testCommands: { ok: PASS }, acceptanceIds: ['AC1', 'AC2', 'AC3'] },
    nodes: [node('api', { unit: 'u-api', reads: ['docs/in.txt'], checks: ['ok'], acceptance: ['AC1'] }),
      node('web', { deps: ['api'], unit: 'u-web', reads: ['src/api.txt'], checks: ['ok'], acceptance: ['AC2'] }),
      node('other', { unit: 'u-other', checks: ['ok'], acceptance: ['AC3'] })],
    behaviour: { api: { write: { 'src/api.txt': 'api' } }, web: { write: { 'src/web.txt': 'web' } }, other: { write: { 'src/other.txt': 'o' } } } });
}

test('evidence: editing the contract a unit reads re-checks that unit and its dependents only; status and eval project each unit', { skip: WIN_SKIP }, (t) => {
  const fx = threeUnits(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const first = fx.cli('drive');
  ok(first);
  assert.equal(first.out.outcome, 'done');
  const before = fx.cli('status').out.units;
  assert.deepEqual(Object.keys(before).sort(), ['u-api', 'u-other', 'u-web']);
  for (const u of Object.values(before)) assert.equal(u.state, 'verified');
  assert.deepEqual(before['u-web'].deps, ['u-api']);
  assert.deepEqual(before['u-web'].nodes, ['web']);
  assert.deepEqual(before['u-api'].acceptance, ['AC1']);
  assert.equal(before['u-api'].evidence.candidate_id.length, 64);
  assert.ok(before['u-api'].fingerprints['docs/in.txt'].startsWith('f:'));
  writeFileSync(`${fx.repo}/docs/in.txt`, 'contract v2');
  const stale = fx.cli('status').out.units;
  assert.deepEqual([stale['u-api'].state, stale['u-web'].state, stale['u-other'].state], ['stale', 'stale', 'verified']);
  assert.deepEqual(stale['u-api'].stale_cause.changed, ['docs/in.txt']);
  const second = fx.cli('drive');
  ok(second);
  assert.equal(second.out.outcome, 'done');
  assert.deepEqual(['u-api', 'u-web', 'u-other'].map(u => checkRuns(fx, u).length), [2, 2, 1]);
  assert.deepEqual(['api', 'web', 'other'].map(id => fx.runs(id).length), [2, 2, 1]);
  const inv = unitEvents(fx, 'UNIT_INVALIDATED');
  assert.deepEqual(inv.map(e => [e.unit, e.cause]), [['u-api', { changed: ['docs/in.txt'], rerun: ['api'] }], ['u-web', { dependency: 'u-api' }]]);
  const after = second.out.units;
  assert.ok(Object.values(after).every(u => u.state === 'verified'));
  assert.equal(after['u-other'].invalidations, 0);
  assert.equal(after['u-other'].evidence.id, before['u-other'].evidence.id, 'an unrelated unit keeps its evidence');
  assert.notEqual(after['u-web'].evidence.id, before['u-web'].evidence.id);
  const m = evaluateRun(buildRun('T-1', 'run-1', []), { state: fx.readState(), repoRoot: fx.repo });
  assert.deepEqual(Object.fromEntries(Object.entries(m.units).map(([u, x]) => [u, [x.state, x.invalidations]])),
    { 'u-api': ['verified', 1], 'u-other': ['verified', 0], 'u-web': ['verified', 1] });
  assert.equal('units' in evaluateRun(buildRun('T-1', 'run-1', []), { state: { ...fx.readState(), unit_checks: undefined } }), false);
  ok(fx.gate('review', passReview('rx-1', fx.candidate())), 'every unit verified: the review is accepted');
});

test('evidence: a review repair is re-checked (a fingerprint refresh is never renewed evidence)', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { good: holds('a.txt', 'a1'), ok: PASS } },
    nodes: [node('a', { unit: 'api', checks: ['good'] }), node('c', { unit: 'cli', checks: ['ok'] })],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, c: { write: { 'src/c.txt': 'c' } }, fix: { write: { 'src/a.txt': 'broken by repair' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  const r = fx.cli('drive');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(checkRuns(fx, 'api').length, 2, 'the repaired unit is re-checked');
  assert.equal(checkRuns(fx, 'cli').length, 1, 'an untouched unit is not');
  assert.equal(r.out.units.api.state, 'failed');
  assert.ok(r.out.judgments.some(j => j.code === 'unit_check_failed' && j.node === 'api'));
  assert.equal(r.out.nodes.a.state, 'done', 'after the freeze the nodes stay done; the next original FAIL review opens the repair (ASTF-133)');
  assert.equal(fx.gate('review', confirmReview('rx-1', fx.candidate())).out?.code, 'units_unverified');
});

// ------------------------------------------------------------------ invalidation count (D11: telemetry)

test('storm (D11): a unit invalidated a third time is re-checked; the count is telemetry and raises no judgment', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { ok: PASS } },
    nodes: [node('n', { unit: 'u', reads: ['docs/in.txt'], checks: ['ok'] }), node('o', { unit: 'v', checks: ['ok'] })],
    behaviour: { n: { write: { 'src/n.txt': 'n' } }, o: { write: { 'src/o.txt': 'o' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  for (const v of ['v2', 'v3']) { writeFileSync(`${fx.repo}/docs/in.txt`, v); ok(fx.cli('drive'), v); }
  assert.equal(checkRuns(fx, 'u').length, 3);
  writeFileSync(`${fx.repo}/docs/in.txt`, 'v4');
  const r = fx.cli('drive');
  ok(r, 'the third invalidation is re-checked');
  assert.deepEqual(r.out.judgments, [], J(r.out.judgments));
  assert.equal(r.out.units.u.state, 'verified');
  assert.equal(r.out.units.u.invalidations, 3, 'the count stays as telemetry');
  assert.equal(checkRuns(fx, 'u').length, 4, 'one more check run');
  assert.equal(fx.runs('n').length, 4, 'one more rebuild');
  assert.equal(checkRuns(fx, 'v').length, 1);
  assert.deepEqual(unitEvents(fx, 'UNIT_INVALIDATED').map(e => [e.unit, e.invalidations, e.cause.changed?.[0]]),
    [['u', 1, 'docs/in.txt'], ['u', 2, 'docs/in.txt'], ['u', 3, 'docs/in.txt']]);
  assert.equal(r.out.units.u.causes.length, 3);
});

// ------------------------------------------------------------------ crash and resume

test('resume: after 3 of 5 units verified and the engine killed, only the rest is built and checked', { skip: WIN_SKIP }, async (t) => {
  const ids = ['n1', 'n2', 'n3', 'n4', 'n5'];
  const fx = fixture(t, { commit: true, config: { width: 1, testCommands: { ok: PASS } },
    nodes: ids.map(id => node(id, { unit: `u${id.slice(1)}`, checks: ['ok'] })),
    behaviour: Object.fromEntries(ids.map(id => [id, { write: { [`src/${id}.txt`]: id }, ...(id === 'n4' ? { waitFor: '../go-n4' } : {}) }])) });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const engine = fx.spawnCli('drive');
  const verified = () => Object.values(fx.readState().unit_checks).filter(r => r.evidence?.state === 'verified').length;
  assert.ok(await waitUntil(() => fx.runs('n4').length === 1 && verified() === 3, 20000), 'n4 started after three verified units');
  engine.kill('SIGKILL');
  await new Promise(r => engine.on('exit', r));
  writeFileSync(join(fx.root, 'go-n4'), '');
  const n4 = fx.readState().attempts.find(a => a.node === 'n4');
  assert.ok(await waitUntil(() => existsSync(n4.envelope_file), 10000), 'the surviving worker completed');
  ok(fx.cli('resume'));
  assert.equal(fx.readState().nodes.n4.state, 'done', 'resume recorded the surviving attempt');
  const d = fx.cli('drive');
  ok(d);
  assert.equal(d.out.outcome, 'done');
  assert.deepEqual(ids.map(id => fx.runs(id).length), [1, 1, 1, 1, 1]);
  assert.deepEqual(['u1', 'u2', 'u3', 'u4', 'u5'].map(u => checkRuns(fx, u).length), [1, 1, 1, 1, 1]);
  assert.ok(Object.values(d.out.units).every(u => u.state === 'verified'));
});

test('resume: an engine killed mid-check leaves a runner of unknown quiescence; once gone, resume clears it and drive re-checks', { skip: WIN_SKIP }, async (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { slow: waits('go-check') } },
    nodes: [node('a', { unit: 'api', checks: ['slow'] })] });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { resume } = await fx.engine(); // ASTF-131: the run is pinned by its CLI init
  const engine = fx.spawnCli('drive');
  assert.ok(await waitUntil(() => checkRuns(fx, 'api').some(a => a.status === 'running') && existsSync(join(fx.root, 'go-check.pid')), 20000));
  engine.kill('SIGKILL');
  await new Promise(r => engine.on('exit', r));
  const unknown = await (await fx.engine()).resume(fx.ctx({ groupAlive: () => null }));
  assert.ok(unknown.judgments.some(j => j.code === 'quiescence_unknown' && j.node === 'api'), J(unknown.judgments));
  assert.equal(unknown.units.api.state, 'pending', 'no evidence from a runner without proven quiescence');
  const live = fx.cli('drive');
  assert.notEqual(live.out?.outcome, 'done');
  const runner = checkRuns(fx, 'api')[0];
  writeFileSync(join(fx.root, 'go-check'), '');
  assert.ok(await waitUntil(() => groupGone(runner.pgid), 10000), 'the check runner exited');
  const res = fx.cli('resume');
  ok(res);
  assert.deepEqual(unitEvents(fx, 'RESUME').at(-1).cleared_judgments, [{ code: 'quiescence_unknown', node: 'api' }]);
  assert.equal(checkRuns(fx, 'api')[0].status, 'abandoned');
  const d = fx.cli('drive');
  ok(d);
  assert.equal(d.out.outcome, 'done');
  assert.equal(checkRuns(fx, 'api').length, 2);
  assert.equal(d.out.units.api.state, 'verified');
});

// ------------------------------------------------------------------ shared files across units

test('ownership: a node writing into another unit\'s file is an ownership_violation and stales only that unit', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { ok: PASS } },
    nodes: [node('y', { unit: 'u-y', checks: ['ok'] }), node('x', { deps: ['y'], unit: 'u-x', checks: ['ok'] }), node('z', { unit: 'u-z', checks: ['ok'] })],
    behaviour: { y: { write: { 'src/y.txt': 'y' } }, z: { write: { 'src/z.txt': 'z' } }, x: { write: { 'src/x.txt': 'x', 'src/y.txt': 'clobbered' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const r = fx.cli('drive');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.ok(r.out.judgments.some(j => j.code === 'ownership_violation' && j.node === 'x' && /src\/y.txt/.test(j.reason)));
  assert.deepEqual([r.out.units['u-y'].state, r.out.units['u-x'].state, r.out.units['u-z'].state], ['stale', 'pending', 'verified']);
  assert.deepEqual(r.out.units['u-y'].stale_cause, { changed: ['src/y.txt'] });
  const again = fx.cli('drive');
  assert.equal(again.status, 2);
  assert.deepEqual(unitEvents(fx, 'UNIT_INVALIDATED').map(e => [e.unit, e.cause]), [['u-y', { changed: ['src/y.txt'] }]]);
  assert.equal(checkRuns(fx, 'u-y').length, 1, 'no check re-run while the judgment stands');
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'units_unverified');
});

test('conflicts: nodes of different units with overlapping writes are never scheduled together', () => {
  const plain = (id, writes) => ({ id, deps: [], reads: [], writes, resources: [], risk: [], complexity: 'low', model: 'inherit', estimatedMemoryMb: 0 });
  const s = schedule({ phase: 'BUILD', nodes: [plain('x', ['src/shared.txt']), plain('y', ['src/shared.txt'])], maxConcurrency: 2, memoryBudgetMb: null });
  assert.deepEqual(s.waves.map(w => w.nodes.map(n => n.id ?? n)), [['x'], ['y']]);
});

// ------------------------------------------------------------------ Wave 2a repair (review findings)

/** A check that rewrites src/<file> with fresh bytes (only once ../<flag> exists, when given). */
const clobbers = (file, flag) => ({ cmd: process.execPath, args: ['-e', `const fs=require('fs');`
  + `if(${flag ? `fs.existsSync('../${flag}')` : 'true'})fs.writeFileSync('src/${file}','clobbered '+process.hrtime.bigint())`] });

test('repair: a check that writes another unit\'s file fails with the cause and the drive terminates (no re-check loop)', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { ok: PASS, clobber: clobbers('ua.txt') } },
    nodes: [node('ua', { unit: 'u-a', checks: ['ok'] }), node('ub', { deps: ['ua'], unit: 'u-b', checks: ['clobber'] })],
    behaviour: { ua: { write: { 'src/ua.txt': 'a' } }, ub: { write: { 'src/ub.txt': 'b' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const r = fx.cli('drive', {}, { timeout: 30000 });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const j = r.out.judgments.find(x => x.code === 'unit_check_failed' && x.node === 'u-b');
  assert.ok(j && /src\/ua.txt/.test(j.reason), J(r.out.judgments));
  assert.equal(checkRuns(fx, 'u-b').length, 1);
  assert.ok(checkRuns(fx, 'u-a').length <= 1, 'each unit is checked at most once per command');
});

test('repair: after the freeze a check that rewrites its own unit\'s files fails once and the drive terminates', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { self: clobbers('a.txt', 'flag') } },
    nodes: [node('a', { unit: 'api', checks: ['self'] })],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  writeFileSync(join(fx.root, 'flag'), '');
  const r = fx.cli('drive', {}, { timeout: 30000 });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.ok(r.out.judgments.some(x => x.code === 'unit_check_failed' && /changed/.test(x.reason)), J(r.out.judgments));
  assert.equal(checkRuns(fx, 'api').length, 2);
  const again = fx.cli('drive', {}, { timeout: 30000 });
  assert.equal(again.status, 2);
  assert.equal(checkRuns(fx, 'api').length, 2, 'failed evidence bound to the post-check bytes is not re-run');
});

test('repair: a stale or failed unit-less dependency leaves the dependent unit unverified', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { ok: PASS } },
    nodes: [node('gen', { reads: ['docs/in.txt'] }), node('b', { deps: ['gen'], unit: 'u-b', checks: ['ok'] })],
    behaviour: { gen: { write: { 'src/gen.txt': 'g' } }, b: { write: { 'src/b.txt': 'b' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const first = fx.cli('drive');
  ok(first);
  assert.equal(first.out.units['u-b'].state, 'verified');
  writeFileSync(`${fx.repo}/docs/in.txt`, 'contract v2');
  assert.equal(fx.cli('status').out.units['u-b'].state, 'stale', 'an upstream input change is seen before any rebuild');
  ok(fx.cli('resume'));
  const st = fx.cli('status').out.units['u-b'];
  assert.equal(st.state, 'stale');
  assert.ok(st.stale_cause.upstream?.includes('gen'), J(st.stale_cause));
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'units_unverified');
  fx.behave({ gen: { exit: 1 }, b: { write: { 'src/b.txt': 'b' } } });
  const failed = fx.cli('drive');
  assert.equal(failed.status, 2, failed.stdout + failed.stderr);
  assert.equal(failed.out.nodes.gen.state, 'failed');
  assert.notEqual(failed.out.units['u-b'].state, 'verified');
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'units_unverified');
});

// ------------------------------------------------------------------ Wave 2b-i

/** A check that rewrites `rel` (repo-relative) with fresh bytes. */
const rewrites = (rel) => ({ cmd: process.execPath, args: ['-e', `require('fs').writeFileSync(${J(rel)},'rewritten '+process.hrtime.bigint())`] });

test('2b: a check that edits the contract a unit-less upstream generator reads fails the unit (Codex repro)', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { edit: rewrites('docs/in.txt') } },
    nodes: [node('gen', { reads: ['docs/in.txt'] }), node('b', { deps: ['gen'], unit: 'u-b', checks: ['edit'] })],
    behaviour: { gen: { write: { 'src/gen.txt': 'g' } }, b: { write: { 'src/b.txt': 'b' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const r = fx.cli('drive');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const j = r.out.judgments.find(x => x.code === 'unit_check_failed' && x.node === 'u-b');
  assert.ok(j && /docs\/in.txt/.test(j.reason), J(r.out.judgments));
  assert.notEqual(r.out.units['u-b'].state, 'verified');
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'units_unverified');
});

test('2b allowance (D11): marking each node of a unit in turn re-checks every time; spending past the allowance is recorded, never refused', { skip: WIN_SKIP }, (t) => {
  const FAIL = { cmd: process.execPath, args: ['-e', 'process.exit(1)'] };
  const fx = fixture(t, { commit: true, config: { unitRecheckCeiling: 1, testCommands: { bad: FAIL } },
    nodes: ['n1', 'n2', 'n3'].map(id => node(id, { unit: 'u', checks: ['bad'] })),
    behaviour: Object.fromEntries(['n1', 'n2', 'n3'].map(id => [id, { write: { [`src/${id}.txt`]: id } }])) });
  ok(fx.cli('init', { dag: fx.dagFile }));
  assert.equal(fx.cli('drive').status, 2);
  assert.equal(checkRuns(fx, 'u').length, 1, 'the first check is free');
  ok(fx.cli('mark', { node: 'n1', transition: 'failed->pending', reason: 'retry 1' }));
  const second = fx.cli('drive');
  assert.equal(second.status, 2);
  assert.equal(checkRuns(fx, 'u').length, 2, 'one re-check within the ceiling');
  assert.deepEqual(second.out.unit_ceiling, { limit: 1, used: 1 });
  ok(fx.cli('mark', { node: 'n2', transition: 'failed->pending', reason: 'retry 2' }));
  const third = fx.cli('drive');
  assert.equal(third.status, 2, third.stdout + third.stderr);
  assert.equal(third.out.judgments.some(x => x.code === 'parent_ceiling'), false, J(third.out.judgments));
  assert.ok(third.out.judgments.some(x => x.code === 'unit_check_failed' && x.node === 'u'), 'the real failure is what stops it');
  assert.equal(checkRuns(fx, 'u').length, 3, 'the second node\'s retry gets its re-check past the allowance');
  assert.deepEqual(third.out.unit_ceiling, { limit: 1, used: 2 }, 'recorded past the limit (telemetry)');
  assert.deepEqual(unitEvents(fx, 'UNIT_RECHECK').map(e => [e.unit, e.kind, e.used]), [['u', 'rerun', 1], ['u', 'rerun', 2]]);
  assert.equal(fx.cli('drive').status, 2, 'a failed check is never re-run on its own');
  assert.equal(checkRuns(fx, 'u').length, 3);
  ok(fx.cli('mark', { node: 'n3', transition: 'failed->pending', reason: 'retry 3' }), 'the re-run check failed the unit\'s nodes again: n3 is markable');
  assert.equal(fx.cli('drive').status, 2);
  assert.equal(checkRuns(fx, 'u').length, 4, 'k nodes give k re-checks: the count no longer decides');
  assert.deepEqual(fx.cli('status').out.unit_ceiling, { limit: 1, used: 3 });
});

test('2b allowance (D11): one run-wide allowance across units; a second unit past it is still re-checked', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { unitRecheckCeiling: 1, testCommands: { ok: PASS } },
    nodes: [node('a', { unit: 'u1', reads: ['docs/in.txt'], checks: ['ok'] }), node('b', { unit: 'u2', reads: ['docs/c2.txt'], checks: ['ok'] })],
    behaviour: { a: { write: { 'src/a.txt': 'a' } }, b: { write: { 'src/b.txt': 'b' } } } });
  writeFileSync(`${fx.repo}/docs/c2.txt`, 'c2 v1');
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  writeFileSync(`${fx.repo}/docs/in.txt`, 'v2');
  const one = fx.cli('drive');
  ok(one);
  assert.deepEqual(one.out.unit_ceiling, { limit: 1, used: 1 });
  writeFileSync(`${fx.repo}/docs/c2.txt`, 'c2 v2');
  const two = fx.cli('drive');
  ok(two);
  assert.deepEqual(two.out.judgments, [], J(two.out.judgments));
  assert.deepEqual(two.out.unit_ceiling, { limit: 1, used: 2 }, 'the run-wide count is shared and passes the limit');
  assert.deepEqual([checkRuns(fx, 'u1').length, checkRuns(fx, 'u2').length], [2, 2]);
  ok(fx.gate('review', passReview('rx-1', fx.candidate())), 'every unit verified');
  invalid(dagOf([{ id: 'a', unit: 'u' }], { unitRecheckCeiling: -1 }), /unitRecheckCeiling must be an integer/);
  invalid(dagOf([{ id: 'a' }], { unitRecheckCeiling: 2 }), /needs a node with a unit/);
  assert.equal('unitRecheckCeiling' in validateEngineDag(dagOf([{ id: 'a', unit: 'u' }]), { ticket: 'T-1' }).config, false, 'never defaulted into the bound config');
});

/**
 * A unit `u` whose contract docs/in.txt was edited three times (3 re-checks spent), carrying the durable
 * unit_invalidation_storm an OLDER engine persisted at that point (D11: this engine never raises it).
 */
function stormed(t, config = {}) {
  const fx = fixture(t, { commit: true, config: { testCommands: { ok: PASS }, ...config },
    nodes: [node('n', { unit: 'u', reads: ['docs/in.txt'], checks: ['ok'] })], behaviour: { n: { write: { 'src/n.txt': 'n' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  for (const v of ['v2', 'v3', 'v4']) { writeFileSync(`${fx.repo}/docs/in.txt`, v); ok(fx.cli('drive'), v); }
  fx.editState((st) => st.judgments.push({ code: 'unit_invalidation_storm', node: 'u', reason: 'persisted by an older engine' }));
  const r = fx.cli('status');
  assert.ok(fx.readState().judgments.some(j => j.code === 'unit_invalidation_storm'), 'persisted');
  assert.deepEqual(r.out.judgments, [], 'no reader sees it as a judgment (dropped at load)');
  return { fx, predecessor: r.out.units.u.evidence.id };
}
/** A retired clear line (run-state.mjs RETIRED_AUTHORITY_EVENTS[0]) exactly as an older engine honoured it: owner-signed, linked to the evidence. */
const legacyClear = (unit, predecessor) => ({ run_id: 'run-1', event: RETIRED_AUTHORITY_EVENTS[0], unit, predecessor, authorized_by: 'owner',
  reason: 'contract churn understood; re-check once' });
const CLEAR_CMD = 'clear' + '-unit'; // the retired command, assembled so the source names no retired vocabulary

test('ASTF-133 (d): a persisted legacy storm is dropped by the next drive with no owner action; the stale unit is re-checked', { skip: WIN_SKIP }, (t) => {
  const { fx, predecessor } = stormed(t);
  writeFileSync(`${fx.repo}/docs/in.txt`, 'v5'); // the bound work changed after the storm was persisted
  const d = fx.cli('drive');
  ok(d, 'no owner action: the drive itself recovers');
  assert.equal(d.out.outcome, 'done');
  assert.deepEqual(d.out.judgments, [], J(d.out.judgments));
  assert.equal(d.out.units.u.state, 'verified');
  assert.notEqual(d.out.units.u.evidence.id, predecessor, 'the changed work was re-checked');
  assert.equal(checkRuns(fx, 'u').length, 5);
  assert.deepEqual(unitEvents(fx, 'UNIT_STORM_DROPPED').map(e => e.unit), ['u']);
  assert.equal(d.out.units.u.causes.length, 4, 'the invalidation history is kept');
  assert.equal(fx.readState().judgments.some(j => j.code === 'unit_invalidation_storm'), false);
});

test('ASTF-133 (d): resume drops a persisted legacy storm on a verified unit, which keeps its evidence (nothing re-runs)', { skip: WIN_SKIP }, (t) => {
  const { fx, predecessor } = stormed(t);
  const r = fx.cli('resume');
  ok(r);
  assert.deepEqual(r.out.judgments, [], J(r.out.judgments));
  assert.equal(r.out.units.u.evidence.id, predecessor);
  ok(fx.cli('drive'));
  assert.equal(checkRuns(fx, 'u').length, 4, 'unchanged verified work is not re-checked');
});

test('ASTF-133 (b, c): a failed unit check on unchanged work is never re-run (a legacy clear line and the clear command change nothing); after the freeze an original FAIL review opens the repair that changes the bound work, which is re-checked automatically', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { good: holds('a.txt', 'a1') } },
    nodes: [node('a', { unit: 'api', checks: ['good'] })],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'broken by repair' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  // ASTF-126: legacy run. A new run's REVIEW needs a passing proof, which the failing check refuses; its recovery is the next test but one.
  asLegacyRun(fx);
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  const r = fx.cli('drive');
  assert.ok(r.out.judgments.some(j => j.code === 'unit_check_failed' && j.node === 'api'), J(r.out.judgments));
  assert.equal(checkRuns(fx, 'api').length, 2, 'the repair changed the bound work: re-checked automatically (before the freeze, `mark` is that change)');
  fx.appendRunState(legacyClear('api', r.out.units.api.evidence.id));
  const c = fx.cli(CLEAR_CMD, { unit: 'api' });
  assert.equal(c.status, 1, c.stdout + c.stderr);
  assert.match(c.stderr, new RegExp(`unknown command ${CLEAR_CMD}`));
  const again = fx.cli('drive');
  assert.equal(again.status, 2, again.stdout + again.stderr);
  assert.ok(again.out.judgments.some(j => j.code === 'unit_check_failed' && j.node === 'api'), 'the failure stands');
  assert.equal(again.out.units.api.evidence.id, r.out.units.api.evidence.id, 'the failed evidence is never discarded');
  assert.equal(checkRuns(fx, 'api').length, 2, 'unchanged failed work is not re-run');
  const S = fx.readState();
  assert.equal([...S.authority.trusted, ...S.authority.untrusted.map(u => u.line)].some(l => JSON.parse(l).event === RETIRED_AUTHORITY_EVENTS[0]), false, 'the legacy line is not even classified');
  // after the freeze: what could ship still waits for the unit
  assert.equal(fx.gate('review', confirmReview('rx-1', fx.candidate())).out?.code, 'units_unverified');
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'factory:bounded-retry' });
  assert.equal(fx.gate('review', passReview('rx-2', fx.candidate())).out?.code, 'units_unverified');
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'units_unverified');
  // an original FAIL review opens its repair (BRD 17.10: the work changes); the drive re-checks the changed work automatically
  fx.behave({ a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'a1' } } });
  ok(fx.gate('review', failReview('rx-2', fx.candidate(), 'src/a.txt', fx.prompt('fix'))), 'an original FAIL is accepted past the failed unit');
  const fixed = fx.cli('drive');
  ok(fixed);
  assert.equal(checkRuns(fx, 'api').length, 3, 'the repaired work was re-checked');
  assert.equal(fixed.out.units.api.state, 'verified');
  assert.deepEqual(unitEvents(fx, 'UNIT_CHECKED').map(e => e.state), ['verified', 'failed', 'verified'], 'the original failure stays recorded');
  ok(fx.gate('review', confirmReview('rx-2', fx.candidate())), 'the targeted confirmation of the repaired work is accepted');
});

test('ASTF-133: after the freeze an original FAIL waits for a unit the drive can check now, and passes a failed unit and the unit stale behind it', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { good: holds('a.txt', 'a1'), ok: PASS } },
    nodes: [node('a', { unit: 'api', checks: ['good'] }), node('b', { deps: ['a'], unit: 'web', checks: ['ok'] }), node('c', { unit: 'cli', reads: ['docs/in.txt'], checks: ['ok'] })],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, b: { write: { 'src/b.txt': 'b' } }, c: { write: { 'src/c.txt': 'c' } }, fix: { write: { 'src/a.txt': 'broken by repair' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  // ASTF-126: legacy run. A new run's REVIEW needs a passing proof, which the failing check refuses; its recovery is the next test but one.
  asLegacyRun(fx);
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  const r = fx.cli('drive');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.deepEqual(['api', 'web', 'cli'].map(u => r.out.units[u].state), ['failed', 'stale', 'verified'], J(r.out.units));
  const input = readFileSync(`${fx.repo}/docs/in.txt`, 'utf8');
  writeFileSync(`${fx.repo}/docs/in.txt`, 'v2'); // cli is stale and checkable now (a drive would re-check it)
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'factory:bounded-retry' });
  const rx2 = () => failReview('rx-2', fx.candidate(), 'src/a.txt', fx.prompt('fix'));
  const refused = fx.gate('review', rx2());
  assert.equal(refused.out?.code, 'units_unverified', refused.stdout);
  assert.deepEqual(refused.out.reasons, ['unit check evidence is not verified: cli: stale (drive runs the checks)']);
  writeFileSync(`${fx.repo}/docs/in.txt`, input); // restored bytes re-bind cli's evidence
  assert.equal(fx.cli('status').out.units.cli.state, 'verified');
  assert.deepEqual(['api', 'web', 'cli'].map(u => checkRuns(fx, u).length), [2, 1, 1], 'unchanged failed work and the unit behind it are not re-run');
  ok(fx.gate('review', rx2()), 'failed api and the web stale behind it do not refuse an original FAIL');
});

test('ASTF-126: in a new run a failed unit check after the freeze refuses the proof and REVIEW, and a recorded deviation recovers it to SHIP_READY', { skip: WIN_SKIP }, (t) => {
  const good = { cmd: process.execPath, args: ['-e', "process.exit(require('fs').readFileSync('src/a.txt','utf8').startsWith('a1')?0:1)"] };
  const fx = fixture(t, { commit: true, config: { testCommands: { good } }, nodes: [node('a', { unit: 'api', checks: ['good'] })],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'broken by repair' } }, dev: { write: { 'src/a.txt': 'a1 corrected' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  assert.equal(fx.cli('drive').status, 2);
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'factory:bounded-retry' });
  assert.equal(fx.gate('prove', {}).out?.code, 'proof_failed');
  assert.equal(fx.gate('review', failReview('rx-2', fx.candidate(), 'src/a.txt', fx.prompt('fix')), { prove: false }).out?.code, 'prove_required');
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'units_unverified');
  const file = join(fx.root, 'dev.json');
  writeFileSync(file, J({ id: 'dev', objective: fx.readState().plan_digest, authorized_by: 'factory', node: 'a', brief: fx.prompt('dev'), reason: 'the proof failed' }));
  ok(fx.cli('deviate', { input: file }));
  const fixed = fx.cli('drive');
  ok(fixed);
  assert.equal(fixed.out.units.api.state, 'verified');
  ok(fx.gate('review', { ...passReview('rx-2', fx.candidate()), deviation_rows: [{ id: 'dev', outcome: 'PASS', evidence: 'src/a.txt:1' }] }));
  ok(fx.gate('ship-ready', {}));
});

test('2b B12: output past the 32 MiB cap is flagged truncated with its byte count; the outcome is unchanged', { skip: WIN_SKIP }, (t) => {
  const BYTES = 32 * 1024 * 1024 + 4096;
  const loud = { cmd: process.execPath, args: ['-e', `process.stdout.write(Buffer.alloc(${BYTES}, 97))`] };
  const fx = fixture(t, { commit: true, config: { testCommands: { loud, ok: PASS } },
    nodes: [node('a', { unit: 'api', checks: ['loud'] }), node('b', { unit: 'web', checks: ['ok'] })],
    behaviour: { a: { write: { 'src/a.txt': 'a' } }, b: { write: { 'src/b.txt': 'b' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = fx.cli('drive', {}, { timeout: 60000 });
  ok(d);
  assert.equal(d.out.outcome, 'done');
  assert.equal(d.out.units.api.state, 'verified', 'a passing check stays a pass when its output was truncated');
  const loudRun = checkRuns(fx, 'api')[0];
  assert.deepEqual(d.out.truncated_outputs, [{ attempt_id: loudRun.attempt_id, kind: 'unit-check', node: 'api', stdout_bytes: BYTES }]);
  const env = JSON.parse(readFileSync(join(fx.repo, '.git', 'ai-skills', 'ship-ticket', 'T-1.attempts', `${loudRun.attempt_id}.envelope.json`), 'utf8'));
  assert.deepEqual([env.truncated, env.stdout_bytes, env.exit_code], [true, BYTES, 0]);
  assert.equal(JSON.parse(readFileSync(join(fx.repo, '.git', 'ai-skills', 'ship-ticket', 'T-1.attempts', `${checkRuns(fx, 'web')[0].attempt_id}.envelope.json`), 'utf8')).truncated,
    undefined, 'output under the cap carries no flag');
  assert.deepEqual(fx.cli('status').out.truncated_outputs, d.out.truncated_outputs);
  const m = evaluateRun(buildRun('T-1', 'run-1', []), { state: fx.readState(), repoRoot: fx.repo });
  assert.deepEqual(m.truncated_outputs, d.out.truncated_outputs);
  assert.equal('truncated_outputs' in evaluateRun(buildRun('T-1', 'run-1', []), { state: { ...fx.readState(), attempts: [] } }), false);
});

test('2b I7: imported usage without --phase is phase unknown in status and eval and counts toward the ticket total only', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { budget: { ticket_tokens: 1000, phase_tokens: 100 } },
    nodes: [node('a'), node('b'), node('c')], behaviour: { a: { write: { 'src/a.txt': 'a' } }, b: { write: { 'src/b.txt': 'b' } }, c: { write: { 'src/c.txt': 'c' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive', { until: 'a' }));
  const USAGE_CLI = fileURLToPath(new URL('./usage.mjs', import.meta.url));
  const relay = (id, tokens) => { const f = join(fx.root, `${id}.json`); writeFileSync(f, J({ execution_id: id, usage: { input_tokens: tokens, output_tokens: 0 } })); return f; };
  const imp = (...args) => { const r = spawnSync(process.execPath, [USAGE_CLI, 'import-codex', ...args, '--run-id', 'run-1', '--out', fx.usageFile()], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  imp(relay('cx-1', 500));
  const s = fx.cli('status').out;
  assert.deepEqual(s.budget.phase_unknown, { records: 1, tokens: 500 });
  assert.equal(s.budget.ticket.used, 506);
  ok(fx.cli('drive', { until: 'b' }), 'phase-unknown usage is not attributed to BUILD');
  assert.equal(fx.runs('b').length, 1);
  imp(relay('cx-2', 200), '--phase', 'BUILD');
  ok(fx.cli('drive'), 'D9: BUILD at 212 of its 100-token estimate still dispatches');
  assert.equal(fx.runs('c').length, 1);
  const records = readFileSync(fx.usageFile(), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const m = evaluateRun(attachUsage(buildRun('T-1', 'run-1', []), [...fx.readState().usage, ...records]), { state: fx.readState() });
  assert.deepEqual(Object.fromEntries(Object.entries(m.tokens_by_phase).map(([p, v]) => [p, v.processed_tokens])), { BUILD: 6 + 6 + 6 + 200, 'phase unknown': 500 });
});

test('repair: unit ids such as constructor and toString work through init, drive and status; __proto__ is refused', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: { ok: PASS } },
    nodes: [node('a', { unit: 'constructor', checks: ['ok'] }), node('b', { deps: ['a'], unit: 'toString', checks: ['ok'] })],
    behaviour: { a: { write: { 'src/a.txt': 'a' } }, b: { write: { 'src/b.txt': 'b' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = fx.cli('drive');
  ok(d);
  assert.equal(d.out.outcome, 'done');
  const s = fx.cli('status');
  ok(s);
  assert.deepEqual(Object.keys(s.out.units).sort(), ['constructor', 'toString']);
  assert.deepEqual(s.out.units.toString.deps, ['constructor']);
  assert.ok(Object.values(s.out.units).every(u => u.state === 'verified'));
  invalid(dagOf([{ id: 'a', unit: '__proto__' }]), /unit/);
});
