/**
 * ASTF-134 (BRD 5.5, 7.2, 7.4, 14.6, 14.8-14.10): additive security action inside the approved objective is the Factory's.
 *
 * ============================ CONTRACT ============================
 * - ADD_CONTROLS after BUILD proceeds with a FACTORY addendum (no owner line): the new pairs owe their own RED and proof on
 *   the new candidate, the approved pairs' RED and proof still bind, and the run reaches SHIP_READY.
 * - An addendum only adds: re-pointing an effective pair's specs, restating an effective pair, a pair outside the contract,
 *   an untrusted line (appended while dispatched work was live) and a retired waiver line add nothing and never ship.
 * - (e) an in-scope security finding found in review is remediated by the existing repair and targeted confirmation; after a
 *   failed confirmation a FACTORY RETRY on changed work opens the next original (no owner); a waiver request is refused.
 * ===================================================================
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture, passReview, failReview, confirmReview, primaryReview, runStateEvents, waitUntil } from './engine-test-fixture.mjs';
import * as SP from './security-plan.mjs';
import { RETIRED_AUTHORITY_EVENTS } from './run-state.mjs';
import { securityEvents } from './engine-authority.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment (known limit N7)';
const J = JSON.stringify;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const refused = (r, code) => { assert.equal(r.status, 2, `want ${code}: ${r.stdout}${r.stderr}`); assert.equal(r.out?.code, code, r.stdout + r.stderr); return r; };
let seqNo = 0;

const CATALOG = SP.loadCatalog();
const BOOLS = Object.entries(CATALOG.catalog.fact_vocabulary).filter(([, v]) => v.type === 'bool').map(([k]) => k);
const SEC_SPEC = 'spec/sec.test.mjs';
const ADDED_SPEC = 'spec/added.test.mjs';
const ROUTE = 'src/routes/admin.ts';
const NEW = { boundary_id: 'admin-api', kind: 'server-input', path: ROUTE, principals: ['service'] };
/** One test per pair id; each fails until `file` exists. */
const specFor = (ids, file) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n`
  + `for (const id of ${J(ids)}) test(id, () => { assert.ok(fs.existsSync(${J(file)}), 'not implemented'); });\n`;
const tap = (file) => ({ cmd: process.execPath, args: ['--test', '--test-reporter=tap', file], format: 'tap' });
const splitPair = (id) => ({ boundary: id.slice(0, id.lastIndexOf(':')), control: id.slice(id.lastIndexOf(':') + 1) });

/**
 * A classed policy-2 run: node api writes the approved pair specs, node impl (after api's RED) the implementation and a new
 * admin route (a new-route signal inside the Design Contract). Runner `unit` reads the approved specs, `added` the added ones.
 */
function addRun(t, behaviour = {}, { added = true } = {}) {
  const sel = SP.selectControls(CATALOG, { security_policy: 2,
    surfaces: [{ boundary_id: 'orders-api', kind: 'server-input', path: 'src/orders.ts', principals: ['service'] }],
    facts: Object.fromEntries(BOOLS.map(k => [k, false])), evidence: Object.fromEntries(BOOLS.map(k => [k, 'src/orders.ts:handler'])) });
  assert.equal(sel.ok, true, J(sel));
  const cov = sel.pairs.map(p => ({ boundary: p.boundary_id, control: p.control_id, node: 'api', specs: [{ file: SEC_SPEC, name: p.pair_id }] }));
  const fx = fixture(t, { commit: true, narrativeExtra: SP.renderSection3a(sel) + '\n\n',
    config: { width: 1, testCommands: { unit: tap(SEC_SPEC), ...(added ? { added: tap(ADDED_SPEC) } : {}) },
      securityPolicy: 2, catalogDigest: CATALOG.digest, controlCoverage: cov },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: cov.flatMap(c => c.specs) }, { id: 'impl', deps: ['api'], writes: ['src'] }],
    behaviour: { api: { write: { [SEC_SPEC]: specFor(sel.pairs.map(p => p.pair_id), 'src/impl.txt') } },
      impl: { write: { 'src/impl.txt': 'done', [ROUTE]: "app.get('/admin', (req, res) => res.send('ok'));\n" } }, ...behaviour } });
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'base').status, 0);
  return Object.assign(fx, { ids: cov.map(c => `${c.boundary}:${c.control}`) });
}

function deviate(fx, input) {
  const S = fx.readState();
  const file = join(fx.root, `deviation-${++seqNo}.json`);
  writeFileSync(file, J({ objective: S.plan_digest, authorized_by: 'factory', reason: 'needed to reach the approved objective', ...input }));
  return fx.cli('deviate', { input: file });
}
const devRows = (...ids) => ids.map(id => ({ id, outcome: 'PASS', evidence: `the purpose of ${id} serves the approved objective` }));
const pairRows = (ids) => [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }, ...ids.map(id => ({ subject_id: id, outcome: 'PASS', evidence: SEC_SPEC }))];
const secPass = (fx, rx, ids, deviations = []) => {
  const cand = fx.candidate();
  return { ...passReview(rx, cand, { primary: primaryReview(cand, { rule_rows: pairRows(ids) }) }), ...(deviations.length ? { deviation_rows: devRows(...deviations) } : {}) };
};
const addendum = (id, delta, over = {}) => ({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: id, authorized_by: 'factory:security-remediation',
  reason: 'reassess ADD_CONTROLS for the admin route', pairs: delta.map(p => ({ ...splitPair(p), node: 'api', specs: [{ file: ADDED_SPEC, name: p }] })), ...over });

/** BUILD done, then reassess on the new route: -> the suggested delta pairs (ADD_CONTROLS, addendum_required). */
function buildToAddControls(fx) {
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  ok(fx.cli('drive'));
  refused(fx.gate('reassess', {}), 'reassess_unclassified');
  const add = refused(fx.gate('reassess', { surfaces: [NEW] }), 'addendum_required');
  assert.equal(add.out.outcome, 'ADD_CONTROLS');
  return add.out.delta_pairs;
}

// ------------------------------------------------------------------ (c) ADD_CONTROLS after BUILD, unsupervised

test('(c) ADD_CONTROLS after BUILD proceeds on a FACTORY addendum: new RED, implementation, proof, review and SHIP_READY; the approved pairs still bind', { skip: WIN_SKIP }, (t) => {
  const fx = addRun(t);
  const delta = buildToAddControls(fx);
  fx.behave({ addspec: { write: { [ADDED_SPEC]: specFor(delta, 'src/admin-check.txt') } }, check: { write: { 'src/admin-check.txt': 'checked' } } });
  const redApi = fx.readState().gates.red.api;
  // the Factory writes the new pairs' spec (corrective work inside api's write set), names it in a factory addendum, proves it RED
  ok(deviate(fx, { id: 'dev-spec', node: 'api', brief: fx.prompt('addspec'), reason: 'the new admin route needs its controls\' specs' }));
  ok(fx.cli('drive'));
  fx.appendRunState(addendum('add-admin', delta));
  ok(fx.gate('red', { node: 'api', command: 'added', addendum: 'add-admin' }), 'the addendum\'s own RED');
  // then implements the control
  ok(deviate(fx, { id: 'dev-check', node: 'impl', brief: fx.prompt('check'), reason: 'implement the admin route\'s controls' }));
  ok(fx.cli('drive'));
  const fresh = fx.gate('reassess', { surfaces: [NEW] });
  ok(fresh, 'covered by the factory addendum');
  assert.equal(fresh.out.outcome, 'UNCHANGED');
  // ASTF-134: a run whose reassessment saw a security signal carries the reviewer's own omissions row
  ok(fx.gate('review', { ...secPass(fx, 'rx-1', [...fx.ids, ...delta], ['dev-spec', 'dev-check']),
    security_rows: [{ subject: 'omissions', outcome: 'PASS', evidence: 'examined the diff: the admin route is the only new boundary' }] }));
  ok(fx.gate('ship-ready', {}));
  const S = fx.readState();
  assert.deepEqual(S.gates.red.api, redApi, 'the approved pairs\' RED still binds (BRD 14.10)');
  assert.ok(S.gates.red_addendum['add-admin/api'], 'the added pairs have their own RED');
  for (const id of [...fx.ids, ...delta]) assert.ok(S.local_proof.spec_results.some(r => r.name === id && r.status === 'pass'), `proved ${id}`);
  assert.ok(runStateEvents(fx.planFile).some(e => e.event === 'SHIP_READY'));
  assert.ok(!runStateEvents(fx.planFile).some(e => e.event === 'SECURITY_ADDENDUM' && /^owner/.test(e.authorized_by)), 'no owner addendum');
});

// ------------------------------------------------------------------ refusals: never remove, re-point, downgrade or waive

test('(c) an addendum never removes, re-points or downgrades an effective control; a waiver line changes nothing', { skip: WIN_SKIP }, (t) => {
  const fx = addRun(t);
  const delta = buildToAddControls(fx);
  const effective = fx.ids[0];
  // re-pointing an effective pair's spec (a weaker spec set) is a conflict, and the addendum adds nothing
  fx.appendRunState(addendum('repoint', [effective]));
  refused(fx.gate('reassess', { surfaces: [NEW] }), 'addendum_conflict');
  refused(fx.gate('ship-ready', {}), 'addendum_conflict');
  assert.ok(fx.cli('status').out.judgments.some(j => j.code === 'addendum_conflict'));
  // a retired waiver line for an approved pair authorizes nothing (BRD 7.4)
  fx.appendRunState({ run_id: 'run-1', event: RETIRED_AUTHORITY_EVENTS[1], boundary: splitPair(effective).boundary, control: splitPair(effective).control,
    candidate: fx.candidate(), policy_version: 2, authorized_by: 'factory', reason: 'accepted risk' });
  assert.equal(fx.readState().config.controlCoverage.length, fx.ids.length);
  void delta;
});

test('(c) a factory addendum appended while dispatched work is live is untrusted: it adds nothing', { skip: WIN_SKIP }, (t) => {
  const fx = addRun(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  const sel = { boundary: 'admin-api', control: 'VAPT-API-01', node: 'api', specs: [{ file: ADDED_SPEC, name: 'admin-api:VAPT-API-01' }] };
  fx.behave({ impl: { write: { 'src/impl.txt': 'done' }, appendEvent: { ...addendum('live-add', []), pairs: [sel] } } });
  fx.cli('drive'); // a worker that appends an authority line is an ownership violation as well (C5)
  const st = fx.cli('status').out;
  assert.ok(st.judgments.some(j => j.code === 'addendum_required'), J(st.judgments));
  assert.equal(st.security?.addendum_set?.includes('live-add') ?? false, false);
});

test('(c) removal, downgrade, a forged actor class and another run\'s addendum add or remove nothing; every approved pair is still owed its proof', { skip: WIN_SKIP }, (t) => {
  const fx = addRun(t, { impl: { write: { 'src/impl.txt': 'done' } }, api: { write: { [SEC_SPEC]: '// placeholder\n' } } }, { added: false });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const approved = fx.readState().config.controlCoverage.map(p => `${p.boundary}:${p.control}`);
  const effective = () => fx.cli('status').out;
  const [first, second] = approved;
  // removal: a document asking to drop an approved pair (no pairs to add) is malformed: a conflict, nothing removed
  fx.appendRunState({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'rm-1', authorized_by: 'factory', reason: 'drop it', pairs: [], remove: [first] });
  // downgrade: restating an approved pair with a weaker (other) spec set is a conflict
  fx.appendRunState({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'dg-1', authorized_by: 'factory', reason: 'weaker spec',
    pairs: [{ ...splitPair(second), node: 'api', specs: [{ file: 'spec/weak.test.mjs', name: 'always passes' }] }] });
  // a forged actor class and another run's line add nothing
  fx.appendRunState(addendum('forged-1', ['admin-api:VAPT-API-01'], { authorized_by: 'builder' }));
  fx.appendRunState(addendum('other-run', ['admin-api:VAPT-API-01'], { run_id: 'run-2' }));
  const sr = refused(fx.gate('ship-ready', {}), 'addendum_conflict'); // a locked command observes the lines first
  assert.match(sr.out.reasons.join(' | '), /rm-1/);
  const st = effective();
  const codes = st.judgments.map(j => j.code);
  assert.ok(codes.includes('addendum_conflict'), J(st.judgments));
  const conflicts = securityEvents(fx.readState()).conflicts.map(c => c.addendum_id);
  assert.deepEqual(conflicts.sort(), ['dg-1', 'rm-1']);
  // the effective set is exactly the approved one: nothing removed, nothing weaker, nothing forged added
  const ev = securityEvents(fx.readState());
  assert.deepEqual(ev.pairs.map(p => `${p.boundary}:${p.control}`), approved, 'the effective set is exactly the approved one');
  assert.deepEqual(ev.pairs.find(p => `${p.boundary}:${p.control}` === second).specs, [{ file: SEC_SPEC, name: second }], 'never a weaker spec');
  assert.deepEqual(ev.addenda, []);
  assert.ok((ev.unclassed ?? []).some(u => u.addendum_id === 'forged-1'), 'a forged actor class is reported, never applied');
});

// ------------------------------------------------------------------ (e) security finding remediation

test('(e) an in-scope security finding in review: repair and targeted confirmation, then SHIP_READY (no owner)', { skip: WIN_SKIP }, (t) => {
  const fx = addRun(t, { impl: { write: { 'src/impl.txt': 'done' } }, fix: { write: { 'src/impl.txt': 'done, authz checked' } } }, { added: false });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const cand = fx.candidate();
  const fail = failReview('rx-1', cand, 'src/impl.txt', fx.prompt('fix'));
  fail.primary = primaryReview(cand, { outcome: 'FAIL', rule_rows: pairRows(fx.ids), findings: [{ id: 'F1', severity: 'major', path: 'src/impl.txt', category: 'security' }],
    acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/impl.txt' }] });
  ok(fx.gate('review', fail));
  ok(fx.cli('drive'), 'the finding-bound repair');
  ok(fx.gate('reassess', {}));
  ok(fx.gate('review', confirmReview('rx-1', fx.candidate())));
  ok(fx.gate('ship-ready', {}));
});

test('(e) after a FAILed confirmation of a security finding, a FACTORY RETRY on changed work opens the next original (repair_owed does not block it); a waiver disposition is refused', { skip: WIN_SKIP }, (t) => {
  const fx = addRun(t, { impl: { write: { 'src/impl.txt': 'done' } }, fix: { write: { 'src/impl.txt': 'done, partly checked' } } }, { added: false });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const cand = fx.candidate();
  const fail = failReview('rx-1', cand, 'src/impl.txt', fx.prompt('fix'));
  fail.primary = primaryReview(cand, { outcome: 'FAIL', rule_rows: pairRows(fx.ids), findings: [{ id: 'F1', severity: 'major', path: 'src/impl.txt' }],
    acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/impl.txt' }] });
  // a waiver of the security finding is never accepted (BRD 7.4)
  const waived = structuredClone(fail);
  waived.reconciliation.dispositions[0].disposition = 'human waiver';
  refused(fx.gate('review', waived), 'invalid_disposition');
  ok(fx.gate('review', fail));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const conf = { review_execution: 'rx-1', kind: 'confirmation', primary: { reviewer_identity: 'opus:review', candidate_id: fx.candidate(), checked_findings: ['F1'], outcome: 'FAIL', evidence: 'F1 still open' }, repair_prompt_file: fx.prompt('repair-rx-1-2') }; // ASTF-215: the brief of the repair it opens
  const c = fx.gate('review', conf);
  assert.ok([0, 2].includes(c.status), c.stdout);
  assert.equal(fx.readState().review_chain.at(-1).outcome, 'FAIL');
  // the Factory changes the work through a recorded corrective work item, then records a factory RETRY for the next original
  fx.behave({ fix2: { write: { 'src/impl.txt': 'done, authz checked' } } });
  ok(deviate(fx, { id: 'dev-fix2', node: 'impl', brief: fx.prompt('fix2'), reason: 'complete the security finding F1 remediation' }));
  ok(fx.cli('drive'));
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'factory:security-remediation' });
  ok(fx.gate('reassess', {}));
  ok(fx.gate('review', secPass(fx, 'rx-2', fx.ids, ['dev-fix2'])), 'the factory RETRY opens the next original');
  ok(fx.gate('ship-ready', {}));
});

// ------------------------------------------------------------------ a new control's spec outside the approved writes: deviate first

test('(c) the added control\'s spec outside every approved write set: a deviation adds the path, then the factory addendum is effective (never REAPPROVAL)', { skip: WIN_SKIP }, (t) => {
  const OUT = 'tests/admin.test.mjs';
  const fx = addRun(t, {}, { added: false });
  const delta = buildToAddControls(fx);
  const outside = addendum('add-out', delta, { pairs: delta.map(p => ({ ...splitPair(p), node: 'api', specs: [{ file: OUT, name: p }] })) });
  fx.appendRunState(outside);
  refused(fx.gate('reassess', { surfaces: [NEW] }), 'addendum_outside_contract');
  ok(deviate(fx, { id: 'dev-out', node: 'api', paths: [OUT], reason: 'the admin route\'s control specs' }));
  const fresh = fx.gate('reassess', { surfaces: [NEW] });
  ok(fresh, 'the deviation-added path is inside the Design Contract and the addendum covers the new pairs');
  assert.equal(fresh.out.outcome, 'UNCHANGED');
  assert.deepEqual(fx.readState().security.reassessed.addendum_set, ['add-out']);
  assert.equal(fx.readState().security?.reapproval, undefined, 'never REAPPROVAL');
});

// ------------------------------------------------------------------ the stale owner-only wording is gone

test('the skill no longer routes an additive addendum or an in-scope security finding to the owner', () => {
  const files = ['../SKILL.md', '../references/security-risk.md', '../references/review.md', '../references/execution-harness.md', './engine-gates.mjs', './security-plan.mjs'];
  const stale = [/owner `SECURITY_ADDENDUM`/, /need an owner addendum/, /the owner reopens it with a SECURITY_ADDENDUM/, /the owner appends it \(the same addendum_id/,
    /until ASTF-134/, /ASTF-134\/ASTF-135/, /Owner when it carries a security finding/, /any FAIL carrying a security finding/, /WAIT_FOR_USER: re-approve the plan/];
  for (const f of files) {
    const text = readFileSync(new URL(f, import.meta.url), 'utf8');
    for (const re of stale) assert.doesNotMatch(text, re, `${f}: ${re}`);
  }
});

// ------------------------------------------------------------------ supervised (ASTF-152: the supervisor is the mandatory route)

const SUP_WAVE = 'W-S';
/** A supervisor over `fx` (real engine, real `next`); `tick()` runs one tick and waits for every op it launched to end. */
async function supervise(t, fx) {
  writeFileSync(join(fx.root, 'fake-agent.cjs'), "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '{}' })));\n");
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: SUP_WAVE, endpoint: 'SHIP_READY', heavy_slots: 1,
    review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '5'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: () => ({ file: process.execPath, args: [join(fx.root, 'fake-agent.cjs')], shell: false }) };
  const so = { manifestPath: join(fx.root, `${SUP_WAVE}.wave.json`), stateDir: join(fx.root, 'journal') };
  const jfile = join(so.stateDir, SUP_WAVE, 'journal.json');
  const Jd = () => { try { return JSON.parse(readFileSync(jfile, 'utf8')); } catch { return null; } };
  const gone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  const tick = async () => {
    const out = (await sup.tick(so, deps)).out;
    for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => gone(o.pgid), 120000), `op ${o.op_id} ended`);
    return out;
  };
  return { tick, Jd };
}

test('(c) supervised: a security signal after BUILD has a Factory route (it is never parked at reassess_unclassified with no writer)', { skip: WIN_SKIP, timeout: 600000 }, async (t) => {
  const fx = addRun(t, {}, { added: false });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  ok(fx.cli('drive'));
  const { tick, Jd } = await supervise(t, fx);
  const outs = [];
  for (let i = 0; i < 4; i++) outs.push(await tick());
  const reassessOps = Object.values(Jd()?.ops ?? {}).filter(o => o.op === 'gate.reassess');
  assert.ok(reassessOps.length >= 1, `the supervisor ran gate reassess: ${J(outs)}`);
  const last = outs.at(-1)?.tickets?.['T-1'];
  assert.ok(!(last?.parked === 'gate_refused' || last?.parked === 'no_progress' || last?.parked === 'no_effect_unchanged'),
    `a supervised security signal must not dead-end at reassess: ${J(last)} ${J(reassessOps.map(o => o.result))}`);
});

test('(e) supervised: a FAILed confirmation of an in-scope security finding continues autonomously (never an owner authority Block)', { skip: WIN_SKIP, timeout: 600000 }, async (t) => {
  const fx = addRun(t, { impl: { write: { 'src/impl.txt': 'done' } }, fix: { write: { 'src/impl.txt': 'done, partly checked' } } }, { added: false });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const cand = fx.candidate();
  const fail = failReview('rx-1', cand, 'src/impl.txt', fx.prompt('fix'));
  fail.primary = primaryReview(cand, { outcome: 'FAIL', rule_rows: pairRows(fx.ids), findings: [{ id: 'F1', severity: 'major', path: 'src/impl.txt' }],
    acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/impl.txt' }] });
  ok(fx.gate('review', fail));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  fx.gate('review', { review_execution: 'rx-1', kind: 'confirmation', primary: { reviewer_identity: 'opus:review', candidate_id: fx.candidate(), checked_findings: ['F1'], outcome: 'FAIL', evidence: 'F1 still open' }, repair_prompt_file: fx.prompt('repair-rx-1-2') });
  assert.equal(fx.readState().review_chain.at(-1).outcome, 'FAIL');
  const { tick, Jd } = await supervise(t, fx);
  const out = await tick();
  const blocked = Jd()?.blocked?.['T-1'];
  assert.ok(!(blocked && blocked.code === 'authority_required'), `confirmation_fail of a security finding must not need an owner RETRY: ${J(blocked)} ${J(out?.tickets?.['T-1'])}`);
  // the positive signal (ASTF-215): the failed confirmation (the finding's second occurrence) opened the next finding-bound repair, and the
  // supervisor drives it (no RCA yet, no RETRY line); the third occurrence would take ASTF-137's RCA route (review-repair-rounds.test.mjs)
  assert.equal(fx.readState().review_chain.find(r => r.kind === 'confirmation')?.repair_opened, true, J(fx.readState().review_chain));
  assert.ok(fx.readState().repairs.some(r => r.id === 'repair-rx-1-2'), J(fx.readState().repairs.map(r => [r.id, r.state])));
  assert.ok(out?.tickets?.['T-1']?.launched?.op_id?.includes(':drive:'), J(out?.tickets?.['T-1']));
  assert.ok(!runStateEvents(fx.planFile).some(e => e.event === 'RETRY'), 'no RETRY line was needed');
});
