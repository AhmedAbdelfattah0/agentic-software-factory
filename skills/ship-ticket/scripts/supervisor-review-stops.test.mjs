/**
 * ASTF-216 (E2, BRD 7.1, 7.2, 12.7, 17.4): a review stop on a supervised run is Factory-judged corrective work through the existing
 * technical deviation (`deviate`, actor class factory, bound to the approved objective and the candidate), never an owner RETRY:
 * - review_terminal / review_fail_no_repair / confirmation_fail / candidate_moved: the supervisor records one corrective deviation; its
 *   work changes the candidate and the deviation itself authorizes the next original review (rx-dev-<id>); no RETRY line is written;
 * - unit_review_terminal: the done work of the deviation `fixId('unit:<u>:<rx>')` releases the terminal unit once (as a carried-out
 *   RCA remedy does), never re-reviewing evidence that already FAILed;
 * - deviation_outside_objective stays the owner's (requestAuthority);
 * - a worker that crashed after writing outside its write set leaves a deviation request (as an ownership violation does).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, passReview, primaryReview, secondOpinion, failReview, confirmReview, runStateEvents, waitUntil } from './engine-test-fixture.mjs';
import { examRows, qualityRows } from './engine-test-fixture.mjs';
import { fixId } from './engine-unit-review.mjs';
import { SUPERVISOR_ENV } from './engine-supervised.mjs';
import { deriveTicketState } from './wave.mjs';
import * as SP from './security-plan.mjs';

const SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment (known limit N7)';
const J = JSON.stringify;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const PROOF = { proof: { cmd: process.execPath, args: ['-e', ''] } };
let seqNo = 0;
function deviate(fx, input) {
  const file = join(fx.root, `deviation-${++seqNo}.json`);
  writeFileSync(file, J({ objective: fx.readState().plan_digest, authorized_by: 'factory:supervisor', reason: 'corrective work inside the approved objective', ...input }));
  return fx.cli('deviate', { input: file });
}
/** An overflow FAIL original (terminal: no repair opens). */
const overflowFail = (rx, cand) => ({ ...passReview(rx, cand), primary: primaryReview(cand, { outcome: 'FAIL', overflow: true, findings: [{ id: 'F1', severity: 'major', path: 'src/a.txt' }],
  acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/a.txt' }] }),
reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', evidence: 'r', distinct: true }] } });
const ACCEPTED = fileURLToPath(new URL('./engine-accepted.mjs', import.meta.url));
/** drive, then the engine's own `next` over that drive output. */
function nextOf(fx) {
  const f = join(fx.root, `drive-out-${++seqNo}.json`);
  writeFileSync(f, fx.cli('drive').stdout);
  return JSON.parse(spawnSync(process.execPath, [ACCEPTED, 'next', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--last', f], { encoding: 'utf8', env: fx.env }).stdout);
}

test('E2 engine: a terminal final review continues by a factory corrective deviation: its work changes the candidate and next names the fresh original it authorizes (no RETRY); unchanged work is never re-reviewed', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'a2' } }, noop: {} } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const r = fx.gate('review', overflowFail('rx-1', fx.candidate()));
  assert.equal(r.out?.code, 'review_terminal', r.stdout);
  assert.equal(nextOf(fx).code, 'review_terminal');
  const id = fixId('review_terminal:rx-1:1');
  ok(deviate(fx, { id, node: 'a', brief: fx.prompt('fix') }));
  ok(fx.cli('drive'));
  assert.equal(fx.runs('fix').length, 1, 'the corrective work ran once');
  ok(fx.gate('prove', {}));
  const n = nextOf(fx);
  assert.deepEqual([n.action, n.command?.input, n.facts?.deviation_review], ['dispatch', { kind: 'original', review_execution: `rx-dev-${id}` }, true], J(n));
  assert.ok(!runStateEvents(fx.planFile).some((e) => e.event === 'RETRY'));
  // the same route with work that changed nothing: the FAILed candidate is never re-reviewed (a named stop, not an owner RETRY request)
  const fy = fixture(t, { commit: true, config: { testCommands: PROOF }, behaviour: { a: { write: { 'src/a.txt': 'a1' } }, noop: {} } });
  ok(fy.cli('init', { dag: fy.dagFile }));
  ok(fy.cli('drive'));
  fy.gate('review', overflowFail('rx-1', fy.candidate()));
  ok(deviate(fy, { id, node: 'a', brief: fy.prompt('noop') }));
  ok(fy.cli('drive'));
  ok(fy.gate('prove', {}));
  assert.equal(nextOf(fy).code, 'retry_unauthorized');
});

const PASS = { cmd: process.execPath, args: ['-e', ''] };
function unitBound(fx, u) {
  const s = fx.readState(), ev = fx.cli('status').out.units[u].evidence;
  return { unit: u, approved_plan_digest: s.plan_digest, dag_digest: s.dag_digest, base_commit: ev.base_commit, id: ev.id };
}

test('E2 engine: a terminal unit review is released once by the done work of its factory deviation (no RETRY); before that work is done a new unit review stays refused', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { unitReview: true, acceptanceIds: ['AC1'], testCommands: { ok: PASS } },
    nodes: [{ id: 'a', writes: ['src/a.txt'], checks: ['ok'], unit: 'api', acceptance: ['AC1'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } }, fix2: { write: { 'src/a.txt': 'fixed again' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  const review = (rx, over = {}) => { const { id, ...b } = unitBound(fx, 'api'); const { second_opinion: _s, ...r } = passReview(rx, id); return { ...b, ...r, ...over }; };
  const { id: ev1, ...b1 } = unitBound(fx, 'api');
  const { second_opinion: _s, ...f } = failReview('urx-1', ev1, 'src/a.txt', fx.prompt('fix'));
  ok(fx.gate('unit-review', { ...b1, ...f }));
  ok(fx.cli('drive'));
  const { id: ev2, ...b2 } = unitBound(fx, 'api');
  const c = confirmReview('urx-1', ev2); c.primary.outcome = 'FAIL'; c.primary.failed_findings = ['unrelated'];
  assert.equal(fx.gate('unit-review', { ...b2, ...c }).out.code, 'unit_review_terminal');
  assert.equal(fx.gate('unit-review', review('urx-2')).out.code, 'retry_unauthorized', 'terminal');
  ok(deviate(fx, { id: fixId('unit:api:urx-1'), node: 'a', brief: fx.prompt('fix2') }));
  assert.equal(fx.gate('unit-review', review('urx-2')).out.code, 'retry_unauthorized', 'the work has not run yet');
  fx.cli('drive');
  assert.equal(fx.runs('fix2').length, 1);
  const st = fx.cli('status').out;
  assert.equal(st.units.api.evidence.state, 'verified', J(st.units.api));
  const r = fx.gate('unit-review', review('urx-2'));
  ok(r, 'the done corrective work released the unit');
  assert.equal(r.out.code, 'unit_review_accepted');
  assert.equal(fx.cli('status').out.units.api.review.state, 'pass');
  assert.ok(!runStateEvents(fx.planFile).some((e) => e.event === 'RETRY'));
});

test('E2 engine: a worker killed after writing outside its write set leaves a deviation request (the supervisor records the deviation, not an owner stop)', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, behaviour: { a: { write: { 'src/a.txt': 'part', 'src/other.txt': 'stray' }, killGroup: true } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.cli('drive');
  const s = fx.cli('status').out;
  assert.ok(s.judgments.some((j) => j.code === 'crash_with_writes' && /outside/.test(j.reason)), J(s.judgments));
  assert.deepEqual(s.deviation_requests, [{ node: 'a', paths: ['src/other.txt'], cause: 'crash_with_writes' }]);
});

// ---- supervised, real engine ----------------------------------------------------------------------------------------
const FAKE_REVIEWER = String.raw`'use strict';
const provider = process.argv[2];
let prompt = '';
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  const leg = /leg (\w+)/.exec(prompt)?.[1];
  const cand = /candidate ([0-9a-f]{64})/.exec(prompt)?.[1];
  const devs = JSON.parse(/one row each\): (\[[^\n]*\])/.exec(prompt)?.[1] ?? '[]');
  let out;
  if (leg === 'primary') out = { reviewer_identity: 'x', candidate_id: cand, reviewed_paths: ['src/a.txt'], reasoned_exclusions: [],
    coverage_partitions: [{ identity: 'x', owned: ['src/'], outcome: 'PASS' }], acceptance_criteria: [{ criterion: 'AC1', outcome: 'PASS', evidence: 'test' }],
    rule_rows: [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }, ...${J(qualityRows())}], adversarial_rows: ${J(examRows())}, parity_outcome: 'NOT_TRIGGERED', attack_review_outcome: 'NOT_TRIGGERED',
    security_outcome: 'PASS', findings: [], overflow: false, outcome: 'PASS',
    ...(devs.length ? { deviation_rows: devs.map((id) => ({ id, outcome: 'PASS', evidence: 'the purpose judged against the approved objective' })) } : {}) };
  else out = { route: provider, reviewer_identity: 'y', candidate_id: cand, findings: [], overflow: false, outcome: 'PASS' };
  process.stdout.write(provider === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(out) } }) + '\n'
    : JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(out) }));
});
`;

test('E2 supervised: an overflow FAIL (review_terminal) gets a factory corrective deviation from the supervisor, its work, the fresh original it authorizes and SHIP_READY: no RETRY line, no Block', { skip: SKIP, timeout: 300000 }, async (t) => {
  // the supervisor's brief names no NODE=, so the fake builder applies behaviour `unknown` to the corrective work
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF, modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } },
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, unknown: { write: { 'src/a.txt': 'a2 corrected' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  assert.equal(fx.gate('review', overflowFail('rx-1', fx.candidate())).out?.code, 'review_terminal');
  writeFileSync(join(fx.root, 'fake-reviewer.cjs'), FAKE_REVIEWER);
  const WAVE = 'W-E2';
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: WAVE, endpoint: 'SHIP_READY', heavy_slots: 1,
    review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '5'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [join(fx.root, 'fake-reviewer.cjs'), plan.provider], shell: false }) };
  const so = { manifestPath: join(fx.root, 'W-E2.wave.json'), stateDir: join(fx.root, 'journal') };
  const Jd = () => { try { return JSON.parse(readFileSync(join(so.stateDir, WAVE, 'journal.json'), 'utf8')); } catch { return null; } };
  const groupGone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  const outs = [];
  const shipped = () => runStateEvents(fx.planFile).some((e) => e.event === 'SHIP_READY');
  for (let i = 0; i < 40 && !shipped(); i++) {
    outs.push((await sup.tick(so, deps)).out);
    for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => groupGone(o.pgid), 60000), `op ${o.op_id} ended`);
  }
  assert.ok(shipped(), `${J(outs.slice(-3))} ${J(Jd()?.blocked)} ${J(fx.readState().deviations)}`);
  const S = fx.readState(), id = fixId('review_terminal:rx-1:1');
  assert.deepEqual(S.deviations.map((d) => [d.id, d.authorized_by, d.objective === S.plan_digest]), [[id, 'factory:supervisor', true]]);
  const originals = S.review_chain.filter((r) => r.kind === 'original');
  assert.deepEqual(originals.map((r) => [r.review_execution, r.outcome]), [['rx-1', 'FAIL'], [`rx-dev-${id}`, 'PASS']]);
  assert.notEqual(originals[1].candidate_id, originals[0].candidate_id, 'the fresh original is of the corrected candidate');
  assert.ok(!runStateEvents(fx.planFile).some((e) => e.event === 'RETRY'), 'no authority line was written');
  assert.deepEqual(Jd().blocked, {});
});

// ---- supervisor routing (scripted engine `next`) --------------------------------------------------------------------
test('E2 routing: each Factory review stop records one factory deviation (id and brief from the stopped record, no Block); a unit stop names the unit release id; deviation_outside_objective stays the owner\'s', { skip: SKIP }, async (t) => {
  const { mkdtempSync: mk, realpathSync: rp, rmSync: rm, readFileSync: rf } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { makeWorld, worldDeps, opts, journal, readState, writeState } = await import('./supervisor.test-helper.mjs');
  const { tick } = await import('./supervisor.mjs');
  const fail = { review_execution: 'rx-1', kind: 'original', outcome: 'FAIL', fix_findings: [], findings: [] };
  const cases = [['review_terminal', [{ ...fail, overflow: true }]], ['review_fail_no_repair', [fail]],
    // (a failed confirmation of a repaired finding is a second occurrence: the existing RCA recovery takes it first, so the stop is
    // seeded on a run whose chain the RCA path does not claim: the routing is the same branch)
    ['confirmation_fail', [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: 'c' }]],
    ['candidate_moved', [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: 'c-old' }]], ['unit_review_terminal', []], ['deviation_outside_objective', [fail]],
    ['retry_unauthorized', [fail]]]; // no progress: the open deviation's work left the FAILed candidate unchanged
  for (const [code, chain] of cases) {
    const dir = rp(mk(join(tmpdir(), 'sup-e2-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    makeWorld(dir, [{ key: 'T1' }]);
    const S = readState(dir, 'T1');
    const unit = code === 'unit_review_terminal';
    writeState(dir, 'T1', { ...S, review_chain: chain, nodes: { a: { writes: ['src/a.txt'], ...(unit ? { unit: 'api' } : {}) }, b: { writes: ['src/b.txt'], ...(unit ? { unit: 'api' } : {}) } }, repairs: [],
      ...(code === 'retry_unauthorized' ? { deviations: [{ id: 'fix-prev', paths: [] }] } : {}),
      ...(unit ? { unit_reviews: { api: { chain: [{ review_execution: 'urx-1', kind: 'original', outcome: 'FAIL', findings: [{ id: 'F1', paths: ['src/b.txt'] }] }] } } } : {}) });
    const devs = []; let last;
    const next = async () => ({ action: 'stop', phase: 'REVIEW', command: null, code, stop_class: 'owner', reason: code, facts: unit ? { judgments: [{ code, node: 'api' }] } : {} });
    for (let i = 0; i < 2; i++) last = await tick(opts(dir), worldDeps(dir, { next, deviate: async (_t, input) => { devs.push({ ...input, text: rf(input.brief, 'utf8') }); } }));
    const J = journal(dir);
    if (code === 'deviation_outside_objective') {
      assert.deepEqual([devs.length, J.blocked.T1?.code, J.blocked.T1?.needs], [0, 'authority_required', 'RETRY'], code);
      continue;
    }
    assert.equal(J.blocked.T1, undefined, `${code}: no owner RETRY, no Block`);
    assert.ok(devs.length >= 1, `${code}: ${JSON.stringify(last?.out?.tickets)}`);
    assert.ok(devs.every((d) => d.id === devs[0].id && d.text === devs[0].text), `${code}: the same id and brief every tick (never a deviation_conflict)`);
    assert.deepEqual([devs[0].authorized_by, devs[0].objective], ['factory:supervisor', S.plan_digest], code);
    assert.equal(devs[0].id, code === 'retry_unauthorized' ? fixId('again:fix-prev') : unit ? fixId('unit:api:urx-1') : fixId(`${code}:${chain.findLast((r) => r.kind !== 'repair').review_execution}:${chain.length}`), code);
    if (code === 'retry_unauthorized') assert.match(devs[0].text, /different approach/);
    if (unit) assert.equal(devs[0].node, 'b', 'the unit node whose writes hold the finding');
  }
});

// ---- outside-write-scope work: one deviation request each, through the same supervisor deviateStep ------------------
test('E2 engine: a repair that wrote outside its write set is a deviation request carrying its obligation (replaces, brief); the deviation\'s work runs and authorizes the fresh original', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed', 'src/extra.txt': 'helper' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const brief = fx.prompt('fix');
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', brief)));
  fx.cli('drive');
  const s = fx.cli('status').out;
  assert.ok(s.judgments.some((j) => j.code === 'repair_outside_findings'), J(s.judgments));
  assert.deepEqual(s.deviation_requests, [{ node: 'a', paths: ['src/extra.txt'], cause: 'repair_outside_findings', replaces: 'repair-rx-1', brief }]);
  assert.equal(deriveTicketState({ status: s, runId: 'run-1' }).state, 'pending', 'stepped: the supervisor records it');
  const q = s.deviation_requests[0];
  ok(deviate(fx, { id: 'dev-r', node: q.node, paths: q.paths, replaces: [q.replaces], brief: q.brief }));
  const S = fx.readState();
  assert.deepEqual([S.repairs[0].state, S.repairs[1].kind, S.judgments.some((j) => j.code === 'repair_outside_findings')], ['replaced', 'deviation', false]);
  ok(fx.cli('drive'));
  assert.equal(fx.readState().repairs[1].state, 'done');
  ok(fx.gate('prove', {}));
  assert.deepEqual(nextOf(fx).command?.input, { kind: 'original', review_execution: 'rx-dev-dev-r' });
});

test('E2 engine: a REAPPROVAL latch whose whole basis is out-of-plan paths is a Factory deviation request (the ticket is stepped, not the owner\'s); the deviation clears it and reassess still judges the new contract', { skip: SKIP }, (t) => {
  const CATALOG = SP.loadCatalog();
  const BOOLS = Object.entries(CATALOG.catalog.fact_vocabulary).filter(([, v]) => v.type === 'bool').map(([k]) => k);
  const SEC_SPEC = 'spec/sec.test.mjs';
  const sel = SP.selectControls(CATALOG, { security_policy: 2, surfaces: [{ boundary_id: 'orders-api', kind: 'server-input', path: 'src/orders.ts', principals: ['service'] }],
    facts: Object.fromEntries(BOOLS.map((k) => [k, false])), evidence: Object.fromEntries(BOOLS.map((k) => [k, 'src/orders.ts:handler'])) });
  const ids = sel.pairs.map((p) => p.pair_id);
  const cov = sel.pairs.map((p) => ({ boundary: p.boundary_id, control: p.control_id, node: 'api', specs: [{ file: SEC_SPEC, name: p.pair_id }] }));
  const spec = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\nfor (const id of ${J(ids)}) test(id, () => { assert.ok(fs.existsSync('src/impl.txt'), 'not implemented'); });\n`;
  const fx = fixture(t, { commit: true, narrativeExtra: SP.renderSection3a(sel) + '\n\n',
    config: { width: 1, testCommands: { unit: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', SEC_SPEC], format: 'tap' } }, securityPolicy: 2, catalogDigest: CATALOG.digest, controlCoverage: cov },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: cov.flatMap((c) => c.specs) }, { id: 'impl', deps: ['api'], writes: ['src'] }],
    behaviour: { api: { write: { [SEC_SPEC]: spec } }, impl: { write: { 'src/impl.txt': 'done' } } } });
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'base').status, 0);
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api' })); ok(fx.cli('drive'));
  writeFileSync(join(fx.repo, 'package.json'), J({ name: 'x', dependencies: { leftpad: '1.0.0' } }));
  assert.equal(fx.gate('reassess', {}).out?.code, 'security_reapproval');
  const s = fx.cli('status').out;
  assert.ok(s.judgments.some((j) => j.code === 'security_reapproval'), J(s.judgments));
  const q = s.deviation_requests.find((x) => x.cause === 'out_of_plan_path');
  assert.deepEqual(q?.paths, ['package.json'], J(s.deviation_requests));
  assert.equal(deriveTicketState({ status: s, runId: 'run-1' }).state, 'pending', 'stepped by the Factory');
  assert.equal(deriveTicketState({ status: { ...s, deviation_requests: [] }, runId: 'run-1' }).state, 'waiting_owner', 'any other REAPPROVAL stays the owner\'s');
  ok(deviate(fx, { id: 'dev-oop', node: q.node, paths: q.paths }));
  assert.equal(fx.readState().security?.reapproval, undefined);
  assert.equal(fx.gate('reassess', {}).out?.code, 'reassess_unclassified', 'the security verification of the new contract still runs');
});

test('E2 routing: a repair\'s deviation request is recorded by the supervisor with replaces and the repair\'s brief', { skip: SKIP }, async (t) => {
  const { mkdtempSync: mk, realpathSync: rp, rmSync: rm } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { makeWorld, worldDeps, opts, journal, readState, writeState } = await import('./supervisor.test-helper.mjs');
  const { tick } = await import('./supervisor.mjs');
  const dir = rp(mk(join(tmpdir(), 'sup-e2r-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  makeWorld(dir, [{ key: 'T1' }]);
  writeState(dir, 'T1', { ...readState(dir, 'T1'), authority_model: 2, start: { authority_model: 2 }, nodes: { a: { state: 'done', writes: ['src/a.txt'] } },
    repairs: [{ id: 'repair-rx-1', kind: 'repair', state: 'failed', writes: ['src/a.txt'], promptFile: '/brief/fix.md', deviation_request: { paths: ['src/extra.txt'], cause: 'repair_outside_findings' } }] });
  const devs = [];
  await tick(opts(dir), worldDeps(dir, { deviate: async (_t, input) => { devs.push(input); } }));
  assert.equal(journal(dir).blocked.T1, undefined);
  assert.deepEqual(devs.map((d) => [d.node, d.paths, d.replaces, d.brief, d.authorized_by]), [['a', ['src/extra.txt'], ['repair-rx-1'], '/brief/fix.md', 'factory:supervisor']]);
});

test('E2 supervised: a unit whose corrective work left its FAILed evidence unchanged gets the next corrective deviation (a changed approach), never a park; its work releases the unit (no RETRY)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const fx = fixture(t, { commit: true, config: { unitReview: true, acceptanceIds: ['AC1'], testCommands: { ok: PASS }, modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } },
    nodes: [{ id: 'a', writes: ['src/a.txt'], checks: ['ok'], unit: 'api', acceptance: ['AC1'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } }, noop: {}, unknown: { write: { 'src/a.txt': 'changed approach' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  // an overflow FAIL: terminal at its first occurrence (a failed confirmation of a repaired finding is a second one: the RCA path's)
  const { id: ev1, ...b1 } = unitBound(fx, 'api');
  const { second_opinion: _s, ...f } = overflowFail('urx-1', ev1);
  assert.equal(fx.gate('unit-review', { ...b1, ...f }).out.code, 'unit_review_terminal');
  const base = fixId('unit:api:urx-1');
  ok(deviate(fx, { id: base, node: 'a', brief: fx.prompt('noop') })); // the first correction changes nothing
  fx.cli('drive');
  writeFileSync(join(fx.root, 'fake-reviewer.cjs'), FAKE_REVIEWER);
  const WAVE = 'W-E2U';
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: WAVE, endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '6'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [join(fx.root, 'fake-reviewer.cjs'), plan.provider], shell: false }) };
  const so = { manifestPath: join(fx.root, 'W-E2U.wave.json'), stateDir: join(fx.root, 'journal') };
  const Jd = () => { try { return JSON.parse(readFileSync(join(so.stateDir, WAVE, 'journal.json'), 'utf8')); } catch { return null; } };
  const groupGone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  const outs = [];
  // the first release review is refused (the FAILed evidence is unchanged); the supervisor records the next correction, drives it and
  // dispatches the release review on the changed evidence. (The fake reviewer's artifact is not a unit review's: the gate is then
  // answered directly with a complete one, as the engine test above does.)
  const done = () => { const S = fx.readState(); return (S.deviations ?? []).length === 2 && S.repairs.find((r) => r.deviation === S.deviations[1].id)?.state === 'done'
    && Object.values(Jd()?.ops ?? {}).filter((o) => /:ureview\.api:urx-api-2\.e-/.test(o.op_id)).length >= 2; };
  for (let i = 0; i < 30 && !done(); i++) {
    outs.push((await sup.tick(so, deps)).out);
    for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => groupGone(o.pgid), 60000), `op ${o.op_id} ended`);
  }
  assert.ok(done(), `${J(outs.slice(-3))} ${J(Jd()?.blocked)} ${J(fx.readState().deviations?.map((d) => d.id))}`);
  const ids = fx.readState().deviations.map((d) => d.id);
  assert.ok(ids[1].startsWith(`${base}-`), J(ids));
  assert.match(readFileSync(fx.readState().deviations[1].brief, 'utf8'), /different approach/);
  assert.equal(readFileSync(join(fx.repo, 'src/a.txt'), 'utf8'), 'changed approach');
  const { id, ...b } = unitBound(fx, 'api');
  const { second_opinion: _s2, ...r } = passReview('urx-api-3', id);
  fx.env[SUPERVISOR_ENV] = WAVE; // the gate answered as the supervisor's own command (the run is supervised)
  const rel = fx.gate('unit-review', { ...b, ...r });
  ok(rel, 'the second correction releases the unit');
  assert.equal(fx.cli('status').out.units.api.review.state, 'pass');
  assert.ok(!runStateEvents(fx.planFile).some((e) => e.event === 'RETRY'));
  assert.deepEqual(Jd().blocked, {});
});

test('F4 a corrective worker can request an exact path before writing it, retaining the original obligation and brief', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF },
    nodes: [{ id: 'db', writes: ['src/db.txt'] }, { id: 'a', writes: ['src/a.txt'] }],
    behaviour: {
    db: { write: { 'src/db.txt': 'db' } },
    a: { write: { 'src/a.txt': 'a1' } },
    fix: { report: { blockers: ['need helper'], needs_outside_ownership: ['src/a.txt', 'src/extra.txt'] } }
  } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const brief = fx.prompt('fix');
  ok(deviate(fx, { id: 'sec-spec-test', node: 'a', brief }));
  fx.cli('drive');
  const status = fx.cli('status').out;
  assert.deepEqual(status.deviation_requests, [{ node: 'a', paths: ['src/extra.txt'], cause: 'needs_outside_ownership', replaces: 'deviation-sec-spec-test', brief }]);
  assert.equal(deriveTicketState({ status, runId: 'run-1' }).state, 'pending');
  assert.ok(!fx.readState().nodes.a.writes.includes('src/extra.txt'));
  const q = status.deviation_requests[0];
  ok(deviate(fx, { id: 'dev-r', node: q.node, paths: q.paths, replaces: [q.replaces], brief: q.brief }));
  fx.behave({ fix: { write: { 'src/extra.txt': 'helper' } } });
  ok(fx.cli('drive'));
  const prompts = readFileSync(join(fx.root, 'prompts.log'), 'utf8').split('NODE=fix');
  assert.doesNotMatch(prompts[1], /src\/extra/);
  assert.match(prompts[2], /Current corrective write set/);
  assert.match(prompts[2], /src\/extra\.txt/);
  assert.doesNotMatch(prompts[2], /src\/db\.txt/);
  assert.doesNotMatch(readFileSync(brief, 'utf8'), /src\/extra/);
  assert.deepEqual(fx.readState().repairs.map(r => r.state), ['replaced', 'done']);
  ok(fx.gate('prove', {}));
  const next = nextOf(fx);
  assert.deepEqual([next.phase, next.action, next.role], ['REVIEW', 'dispatch', 'reviewer']);
});
