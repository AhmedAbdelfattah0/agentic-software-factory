/**
 * ASTF-134 (BRD 5.5, 7.2, 7.4, 14.6, 14.8-14.10; Product Owner decision, option (a)): additive security action in a SUPERVISED run.
 *
 * ============================ CONTRACT ============================
 * - A builder (node, repair or deviation work) may add an optional `security` key to its ship-ticket-report:
 *   { surfaces?: [{ boundary_id, kind, path, principals }], classifications?: [{ signal_id, reason?, facts?, evidence? }],
 *     controls?: [{ boundary, control, specs: [{ file, name }] }] } (strict; malformed -> the report is unstructured, security_invalid).
 *   A done attempt's declaration is recorded in engine state (S.security.declarations, once per attempt) and fed into gate reassess.
 * - A declaration only ADDS: it never redefines an approved boundary, never closes a surface signal off every approved surface by a
 *   classification, and a declared classification that closes a signal must be judged by the independent reviewer (security_rows).
 * - reassess records what is owed (S.security.pending): an unclassified signal -> the supervisor records a factory deviation whose
 *   corrective work lists the signals (the builder classifies or declares a surface); ADD_CONTROLS -> a spec-writing deviation, then a
 *   deviation carrying `controls` (the addendum, fed into the same add-only securityEvents loop) and the implementation brief; the
 *   addendum's RED runs before the implementation. The same request recorded once with no progress parks the ticket
 *   (security_no_progress, ASTF-215: never a Block), never a routine owner line.
 * - The original review of a policy-2 run with declarations or detected signals carries security_rows: one per declared surface,
 *   one per declared classification it used, and an `omissions` row on the implementation itself. A FAIL row needs a fix finding;
 *   it rejects that classification, or records an omission that ship-ready refuses (security_omission_open) until a later
 *   declaration covers its paths.
 * - A REAPPROVAL basis stays the owner's; no waiver.
 * ===================================================================
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, mkdtempSync, symlinkSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture, withOrigin, passReview, primaryReview, runStateEvents, waitUntil, asLegacyRun } from './engine-test-fixture.mjs';
import { examRows, qualityRows } from './engine-test-fixture.mjs';
import * as SP from './security-plan.mjs';
import { parseWorkerReport } from './worker-report.mjs';
import { securityEvents } from './engine-authority.mjs';
import { validateEngineDag } from './engine-dag.mjs';
import { preserve, refusedInput, startStep, repoStart } from './supervisor.mjs';
import { tmpdir } from 'node:os';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment (known limit N7)';
const J = JSON.stringify;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const refused = (r, code) => { assert.equal(r.status, 2, `want ${code}: ${r.stdout}${r.stderr}`); assert.equal(r.out?.code, code, r.stdout + r.stderr); return r; };
let seqNo = 0;

const CATALOG = SP.loadCatalog();
const BOOLS = Object.entries(CATALOG.catalog.fact_vocabulary).filter(([, v]) => v.type === 'bool').map(([k]) => k);
const SEC_SPEC = 'spec/sec.test.mjs';
const ROUTE = 'src/routes/admin.ts';
const EXPORT = 'src/lib/exporter.ts'; // no detector raises a signal here: only the independent reviewer can find it
const ADMIN = { boundary_id: 'admin-api', kind: 'server-input', path: ROUTE, principals: ['service'] };
const EXPORT_SURFACE = { boundary_id: 'export-api', kind: 'server-input', path: EXPORT, principals: ['service'] };
const tap = (file) => ({ cmd: process.execPath, args: ['--test', '--test-reporter=tap', file], format: 'tap' });
const specFor = (ids, file) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n`
  + `for (const id of ${J(ids)}) test(id, () => { assert.ok(fs.existsSync(${J(file)}), 'not implemented'); });\n`;
const split = (id) => ({ boundary: id.slice(0, id.lastIndexOf(':')), control: id.slice(id.lastIndexOf(':') + 1) });
const report = (security) => ({ report: { security } });

/** A classed policy-2 run (node api: the approved pair specs; node impl: the implementation and a new admin route). */
function secRun(t, behaviour = {}, { runners = ['added'], checks, commands = {}, pinned = false, existing, mixed = false, baseFiles = {}, specFile } = {}) {
  const sel = SP.selectControls(CATALOG, { security_policy: 2,
    surfaces: [{ boundary_id: 'orders-api', kind: 'server-input', path: 'src/orders.ts', principals: ['service'] }],
    facts: Object.fromEntries(BOOLS.map(k => [k, false])), evidence: Object.fromEntries(BOOLS.map(k => [k, 'src/orders.ts:handler'])) });
  assert.equal(sel.ok, true, J(sel));
  const cov = sel.pairs.map(p => ({ boundary: p.boundary_id, control: p.control_id, node: 'api', specs: [{ file: SEC_SPEC, name: p.pair_id, ...(existing ? { existing } : {}) }] }));
  if (mixed) cov[0].specs.push({ file: SEC_SPEC, name: 'new behaviour' });
  const ids = cov.flatMap(c => c.specs.map(s => s.name));
  const extra = Object.fromEntries(runners.map(r => [r, tap(`spec/${r}.test.mjs`)]));
  const fx = fixture(t, { commit: true, narrativeExtra: SP.renderSection3a(sel) + '\n\n',
    config: { width: 1, ...(pinned ? { base: 'main', pinnedBase: { remote: 'origin' }, succession: { version: 1 }, redEnvironment: { setup: [] } } : {}), testCommands: { unit: tap(SEC_SPEC), ...extra, ...commands }, securityPolicy: 2, catalogDigest: CATALOG.digest, controlCoverage: cov, ...(checks ? { securityChecks: checks } : {}),
      modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: cov.flatMap(c => c.specs.map(({ file, name }) => ({ file, name }))) }, { id: 'impl', deps: ['api'], writes: ['src'] }],
    behaviour: { api: { write: { [SEC_SPEC]: specFor(ids, specFile ?? 'src/impl.txt') } },
      impl: { write: { 'src/impl.txt': 'done', [ROUTE]: "app.get('/admin', (req, res) => res.send('ok'));\n" } }, ...behaviour } });
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  // ASTF-126: the proof runs before review, so every declared runner's spec file exists at base (a later correction fills it in)
  mkdirSync(join(fx.repo, 'spec'), { recursive: true });
  for (const [f, c] of Object.entries(baseFiles)) { mkdirSync(join(fx.repo, dirname(f)), { recursive: true }); writeFileSync(join(fx.repo, f), c); }
  for (const r of runners) writeFileSync(join(fx.repo, 'spec', `${r}.test.mjs`), "import { test } from 'node:test';\ntest('placeholder', () => {});\n");
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'base').status, 0);
  const delta = (boundary) => ids.map(id => id.replace(/^orders-api:/, `${boundary}:`));
  return Object.assign(fx, { ids, delta });
}
function deviate(fx, input) {
  const S = fx.readState();
  const file = join(fx.root, `deviation-${++seqNo}.json`);
  writeFileSync(file, J({ objective: S.plan_digest, authorized_by: 'factory', reason: 'needed to reach the approved objective', ...input }));
  return fx.cli('deviate', { input: file });
}
const rowsFor = (ids) => [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }, ...ids.map(id => ({ subject_id: id, outcome: 'PASS', evidence: SEC_SPEC }))];
const review = (fx, rx, ids, extra = {}) => {
  const cand = fx.candidate();
  return { ...passReview(rx, cand, { primary: primaryReview(cand, { rule_rows: rowsFor(ids) }) }), ...extra };
};
const omissionsPass = { subject: 'omissions', outcome: 'PASS', evidence: 'examined every changed path of the diff for an undeclared boundary' };
function toBuilt(fx) {
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  ok(fx.cli('drive'));
}

// ------------------------------------------------------------------ the declaration channel

test('D1 the worker report accepts an optional, strictly validated `security` declaration', () => {
  const wrap = (r) => '```ship-ticket-report\n' + J({ tests: [], red_seen: [], blockers: [], needs_outside_ownership: [], ...r }) + '\n```';
  const good = parseWorkerReport(wrap({ security: { surfaces: [ADMIN], classifications: [{ signal_id: 'new-dependency@package.json', reason: 'a pinned parser' }],
    controls: [{ boundary: 'admin-api', control: 'VAPT-API-01', specs: [{ file: 'spec/added.test.mjs', name: 'admin-api:VAPT-API-01' }] }] } }));
  assert.equal(good.status, 'structured', J(good));
  const controls = Array.from({ length: 193 }, (_, i) => ({ ...good.report.security.controls[0], boundary: 'service-' + i }));
  assert.deepEqual(parseWorkerReport(wrap({ security: { controls } })).report?.security.controls, controls);
  controls.at(-1).specs = [];
  assert.match(parseWorkerReport(wrap({ security: { controls } })).failure, /^security_invalid/);
  assert.equal(parseWorkerReport(wrap({})).status, 'structured', 'the key stays optional');
  for (const bad of [{ security: [] }, { security: { waive: [] } }, { security: { surfaces: [{ ...ADMIN, path: '../x' }] } },
    { security: { surfaces: [{ ...ADMIN, extra: 1 }] } }, { security: { classifications: [{ signal_id: 'x' }] } },
    { security: { controls: [{ boundary: 'b', control: 'VAPT-API-01', specs: [] }] } }, { security: { remove: ['orders-api:VAPT-API-01'] } }]) {
    const r = parseWorkerReport(wrap(bad));
    assert.equal(r.status, 'unstructured', J(bad));
    assert.match(r.failure, /^security_invalid/, J(bad));
  }
});

test('D2 a builder\'s declared surface is recorded once and fed into reassess: ADD_CONTROLS (pending recorded), never unclassified', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done', [ROUTE]: "app.get('/admin', (req, res) => res.send('ok'));\n" }, ...report({ surfaces: [ADMIN] }) } });
  toBuilt(fx);
  const S = fx.readState();
  assert.equal(S.security.declarations.length, 1, J(S.security));
  assert.deepEqual([S.security.declarations[0].source, S.security.declarations[0].surfaces], ['impl', [ADMIN]]);
  const add = refused(fx.gate('reassess', {}), 'addendum_required');
  assert.deepEqual([...add.out.delta_pairs].sort(), fx.delta('admin-api').sort());
  assert.deepEqual(fx.readState().security.pending.kind, 'add_controls');
  ok(fx.cli('drive')); // nothing to run: the declaration is not recorded twice
  assert.equal(fx.readState().security.declarations.length, 1);
});

test('D3 a declaration only adds: no classification closes a surface signal off every approved surface, an approved boundary is never redefined, and a REAPPROVAL basis stays the owner\'s', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done', [ROUTE]: "app.get('/admin', (req, res) => res.send('ok'));\n" },
    ...report({ classifications: [{ signal_id: `new-route@${ROUTE}`, reason: 'internal only' }],
      surfaces: [{ boundary_id: 'orders-api', kind: 'server-input', path: 'src/other.ts', principals: ['service'] }] }) } });
  toBuilt(fx);
  const r = refused(fx.gate('reassess', {}), 'reassess_unclassified');
  assert.deepEqual(r.out.unclassified, [`new-route@${ROUTE}`], 'the detected signal is not suppressed and the redefinition is ignored');
  assert.equal(fx.readState().security.pending.kind, 'unclassified');
  // a declared surface outside the Design Contract is a REAPPROVAL basis: the owner's (BRD 7.2), never added by a builder
  ok(deviate(fx, { id: 'dev-out', node: 'impl', brief: fx.prompt('outside') }));
  fx.behave({ outside: { ...report({ surfaces: [ADMIN, { boundary_id: 'lib-api', kind: 'server-input', path: 'lib/api.ts', principals: ['service'] }] }) } });
  ok(fx.cli('drive'));
  refused(fx.gate('reassess', {}), 'security_reapproval');
});

test('D4 a declared classification that closes a detected signal is judged by the reviewer: a missing row is refused, a FAIL row rejects it and the signal reopens', { skip: WIN_SKIP }, (t) => {
  const SIG = 'new-dependency@package.json';
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done', 'package.json': J({ name: 'x', dependencies: { leftpad: '1.0.0' } }) },
    ...report({ classifications: [{ signal_id: SIG, reason: 'a pinned parser, no new boundary' }] }) }, fix: { write: { 'src/impl.txt': 'done, fixed' } } }, { runners: [] });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-pkg', node: 'impl', paths: ['package.json'] }));
  ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}), 'the declared classification closes the non-surface signal');
  const devRows = { deviation_rows: [{ id: 'dev-pkg', outcome: 'PASS', evidence: 'the dependency serves the objective' }] };
  refused(fx.gate('review', review(fx, 'rx-1', fx.ids, devRows)), 'security_rows_missing');
  refused(fx.gate('review', review(fx, 'rx-1', fx.ids, { ...devRows, security_rows: [omissionsPass] })), 'security_rows_missing');
  // the reviewer judges that classification wrong: a FAIL row needs a fix finding (else refused), then rejects it
  const failRow = { subject: `classification:${SIG}`, outcome: 'FAIL', evidence: 'leftpad parses untrusted input from the admin route' };
  refused(fx.gate('review', review(fx, 'rx-1', fx.ids, { ...devRows, security_rows: [omissionsPass, failRow] })), 'security_rows_unbacked');
  const cand = fx.candidate();
  const fail = { ...review(fx, 'rx-1', fx.ids, { ...devRows, security_rows: [omissionsPass, failRow] }), repair_prompt_file: fx.prompt('fix') };
  fail.primary = primaryReview(cand, { outcome: 'FAIL', rule_rows: rowsFor(fx.ids), findings: [{ id: 'F1', severity: 'major', path: 'src/impl.txt' }],
    acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'src/impl.txt' }] });
  fail.reconciliation = { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', evidence: 'misclassified dependency', distinct: true }] };
  ok(fx.gate('review', fail));
  assert.equal(fx.readState().security.rejected.length, 1);
  ok(fx.cli('drive'));
  const again = refused(fx.gate('reassess', {}), 'reassess_unclassified');
  assert.deepEqual(again.out.unclassified, [SIG], 'the rejected classification no longer closes the signal');
});

test('D5 an omission the reviewer finds keeps ship-ready refused until a later declaration covers it', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done', [ROUTE]: "app.get('/admin', (req, res) => res.send('ok'));\n" }, ...report({ surfaces: [ADMIN] }) } });
  toBuilt(fx);
  refused(fx.gate('reassess', {}), 'addendum_required');
  // controls through the deviate channel: recorded in engine state, applied by the same add-only loop, conflicts refused
  const delta = fx.delta('admin-api');
  const controls = delta.map(id => ({ ...split(id), node: 'api', specs: [{ file: 'spec/added.test.mjs', name: id }] }));
  refused(deviate(fx, { id: 'sec-bad', node: 'impl', controls: [{ ...split(fx.ids[0]), node: 'api', specs: [{ file: 'spec/weak.test.mjs', name: 'x' }] }], brief: fx.prompt('x') }), 'addendum_conflict');
  refused(deviate(fx, { id: 'sec-forged', node: 'impl', controls, brief: fx.prompt('x'), authorized_by: 'builder' }), 'actor_untrusted');
  refused(deviate(fx, { id: 'sec-obj', node: 'impl', controls, brief: fx.prompt('x'), objective: 'sha256:' + '0'.repeat(64) }), 'objective_mismatch');
  fx.behave({ spec: { write: { 'spec/added.test.mjs': specFor(delta, 'src/admin-check.txt') } }, check: { write: { 'src/admin-check.txt': 'checked' } } });
  ok(deviate(fx, { id: 'sec-spec', node: 'api', brief: fx.prompt('spec') }));
  ok(fx.cli('drive'));
  refused(fx.gate('reassess', {}), 'addendum_required'); // the spec work changed the tree: the controls are owed on the new candidate (F7)
  ok(deviate(fx, { id: 'sec-add', node: 'impl', controls, brief: fx.prompt('check') }));
  assert.deepEqual(securityEvents(fx.readState()).addenda.map(a => a.addendum_id), ['sec-add']);
  ok(fx.gate('red', { node: 'api', command: 'added', addendum: 'sec-add' }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const devRows = { deviation_rows: ['sec-spec', 'sec-add'].map(id => ({ id, outcome: 'PASS', evidence: 'adds the admin route controls' })) };
  const rows = [{ subject: 'surface:admin-api', outcome: 'PASS', evidence: `${ROUTE} is the admin route` },
    { subject: 'omissions', outcome: 'FAIL', evidence: `${EXPORT} is an undeclared export endpoint`, paths: [EXPORT] }];
  const cand = fx.candidate();
  const fail = { ...review(fx, 'rx-1', [...fx.ids, ...delta], { ...devRows, security_rows: rows }), repair_prompt_file: fx.prompt('declare') };
  fail.primary = primaryReview(cand, { outcome: 'FAIL', rule_rows: rowsFor([...fx.ids, ...delta]), findings: [{ id: 'F-omit', severity: 'major', path: 'src/impl.txt' }],
    acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: EXPORT }] });
  fail.reconciliation = { dispositions: [{ finding_id: 'F-omit', source: 'primary', disposition: 'fix', evidence: 'undeclared boundary', distinct: true }] };
  ok(fx.gate('review', fail));
  assert.deepEqual(fx.readState().security.omissions.map(o => o.paths), [[EXPORT]]);
  refused(fx.gate('ship-ready', {}), 'security_omission_open');
});

// ------------------------------------------------------------------ review repair (rev134): what a declaration may NOT do

const failWith = (fx, rx, ids, extra, fid, path, promptName) => {
  const cand = fx.candidate();
  const fail = { ...review(fx, rx, ids, extra), repair_prompt_file: fx.prompt(promptName) };
  fail.primary = primaryReview(cand, { outcome: 'FAIL', rule_rows: rowsFor(ids), findings: [{ id: fid, severity: 'major', path }],
    acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: path }] });
  fail.reconciliation = { dispositions: [{ finding_id: fid, source: 'primary', disposition: 'fix', evidence: 'x', distinct: true }] };
  return fail;
};
const confirmWith = (fx, rx, fid, rows = [omissionsPass]) => ({ review_execution: rx, kind: 'confirmation', security_rows: rows,
  primary: { reviewer_identity: 'opus:review', candidate_id: fx.candidate(), checked_findings: [fid], outcome: 'PASS', evidence: 'fixed' } });

test('R1 (F1) an omission is not closed by a declared surface that reuses an APPROVED boundary id: it adds no control, so ship-ready stays refused', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done', [EXPORT]: 'export function exportOrders(db) { return db.all(); }\n' } },
    declare: { write: { 'src/impl.txt': 'done, declared' }, ...report({ surfaces: [{ boundary_id: 'orders-api', kind: 'server-input', path: EXPORT, principals: ['service'] }] }) } }, { runners: [] });
  toBuilt(fx);
  ok(fx.gate('reassess', {}));
  const rows = [{ subject: 'omissions', outcome: 'FAIL', evidence: `${EXPORT} is an undeclared export endpoint`, paths: [EXPORT] }];
  ok(fx.gate('review', failWith(fx, 'rx-1', fx.ids, { security_rows: rows }, 'F-omit', 'src/impl.txt', 'declare')));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}), 'the redefinition is ignored: nothing to add');
  // the reviewer's PASS of the open omission is not enough: no later declared surface at its path has a control
  ok(fx.gate('review', confirmWith(fx, 'rx-1', 'F-omit', [omissionsPass, { subject: 'omission:om-1', outcome: 'PASS', evidence: 'looks declared' }])));
  refused(fx.gate('ship-ready', {}), 'security_omission_open');
  assert.ok(!securityEvents(fx.readState()).pairs.some(p => p.boundary === 'orders-api' && p.specs.some(s => s.file !== SEC_SPEC)), 'no control was added');
});

test('R2 (F2) a rejected signal stays rejected however its classification is reworded', { skip: WIN_SKIP }, (t) => {
  const SIG = 'new-dependency@package.json';
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done', 'package.json': J({ name: 'x', dependencies: { leftpad: '1.0.0' } }) },
    ...report({ classifications: [{ signal_id: SIG, reason: 'a pinned parser, no new boundary' }] }) },
    fix: { write: { 'src/impl.txt': 'done, fixed' }, ...report({ classifications: [{ signal_id: SIG, reason: 'a pinned parser; it never sees untrusted input' }] }) } }, { runners: [] });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-pkg', node: 'impl', paths: ['package.json'] }));
  ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const devRows = { deviation_rows: [{ id: 'dev-pkg', outcome: 'PASS', evidence: 'x' }] };
  const failRow = { subject: `classification:${SIG}`, outcome: 'FAIL', evidence: 'parses untrusted input' };
  ok(fx.gate('review', failWith(fx, 'rx-1', fx.ids, { ...devRows, security_rows: [omissionsPass, failRow] }, 'F1', 'src/impl.txt', 'fix')));
  ok(fx.cli('drive'));
  const again = refused(fx.gate('reassess', {}), 'reassess_unclassified');
  assert.deepEqual(again.out.unclassified, [SIG], 'the reworded classification of a rejected signal closes nothing');
});

test('R3 (F3) a reassessment that owes work after an earlier clean one leaves ship-ready refused', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done' } } }, { runners: [] });
  toBuilt(fx);
  ok(fx.gate('reassess', {}));
  ok(fx.gate('review', review(fx, 'rx-1', fx.ids, { security_rows: [omissionsPass] })));
  refused(fx.gate('reassess', { surfaces: [ADMIN] }), 'addendum_required');
  refused(fx.gate('ship-ready', {}), 'reassess_stale');
});

test('R4 (F4) with no detector hit and no declaration, an original review still owes the reviewer\'s own omissions row', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done' } } }, { runners: [] });
  toBuilt(fx);
  ok(fx.gate('reassess', {}));
  refused(fx.gate('review', J(review(fx, 'rx-1', fx.ids))), 'security_rows_missing');
  ok(fx.gate('review', review(fx, 'rx-1', fx.ids, { security_rows: [omissionsPass] })));
});

test('R5 (F4) a confirmation judges the repair\'s code for omitted boundaries: its FAIL row records an omission ship-ready refuses, and the supervisor\'s next request declares it', { skip: WIN_SKIP }, async (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done' } }, fix: { write: { [EXPORT]: 'export function exportOrders(db) { return db.all(); }\n' } } }, { runners: [] });
  toBuilt(fx);
  ok(fx.gate('reassess', {}));
  ok(fx.gate('review', failWith(fx, 'rx-1', fx.ids, { security_rows: [omissionsPass] }, 'F1', EXPORT, 'fix')));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  refused(fx.gate('review', J({ ...confirmWith(fx, 'rx-1', 'F1'), security_rows: undefined })), 'security_rows_missing');
  ok(fx.gate('review', confirmWith(fx, 'rx-1', 'F1', [{ subject: 'omissions', outcome: 'FAIL', evidence: 'the repair added an export endpoint', paths: [EXPORT] }])));
  refused(fx.gate('ship-ready', {}), 'security_omission_open');
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const req = securityRequest(fx.readState());
  assert.ok(req?.id?.startsWith('sec-declare-') && req.brief_text.includes(EXPORT), J(req));
});

test('R6 (F6) controls on boundaries owned by different nodes are requested one owner at a time, each with that owner\'s pairs only', async () => {
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const pair = (b) => `${b}:VAPT-API-01`;
  const S = { authority_model: 2, config: { securityPolicy: 2, controlCoverage: [{ boundary: 'orders-api', control: 'VAPT-API-01', node: 'spec', specs: [{ file: 'spec/a.test.mjs', name: 'x' }] }] },
    nodes: { spec: { writes: ['spec'] }, web: { writes: ['web'] }, srv: { writes: ['srv'] } }, repairs: [], deviations: [],
    security: { pending: { kind: 'add_controls', delta_pairs: [pair('b-web'), pair('a-srv')], boundary_paths: { 'b-web': 'web/x.ts', 'a-srv': 'srv/y.ts' }, candidate_id: 'c1', seq: 5 },
      declarations: [{ id: 'd1', node: 'spec', seq: 4, surfaces: [], classifications: [], controls: ['b-web', 'a-srv'].map(b => ({ boundary: b, control: 'VAPT-API-01', specs: [{ file: `spec/${b}.test.mjs`, name: pair(b) }] })) }] } };
  const req = securityRequest(S);
  assert.equal(req.node, 'srv', J(req));
  assert.deepEqual(req.controls.map(c => c.boundary), ['a-srv'], 'only that owner\'s pairs');
});

test('R7 (F7) controls are bound to the candidate the reassessment owed them on: after the tree changed, deviate refuses them until reassess runs again', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done', [ROUTE]: "app.get('/admin', (req, res) => res.send('ok'));\n" }, ...report({ surfaces: [ADMIN] }) } });
  toBuilt(fx);
  refused(fx.gate('reassess', {}), 'addendum_required');
  const delta = fx.delta('admin-api');
  const controls = delta.map(id => ({ ...split(id), node: 'api', specs: [{ file: 'spec/added.test.mjs', name: id }] }));
  fx.behave({ spec: { write: { 'spec/added.test.mjs': specFor(delta, 'src/admin-check.txt') } }, check: { write: { 'src/admin-check.txt': 'checked' } } });
  ok(deviate(fx, { id: 'sec-spec', node: 'api', brief: fx.prompt('spec') }));
  ok(fx.cli('drive'));
  const stale = deviate(fx, { id: 'sec-add', node: 'impl', controls, brief: fx.prompt('check') });
  assert.equal(stale.status, 2, stale.stdout + stale.stderr);
  assert.equal(stale.out?.code, 'addendum_not_owed', stale.stdout);
  refused(fx.gate('reassess', {}), 'addendum_required');
  ok(deviate(fx, { id: 'sec-add', node: 'impl', controls, brief: fx.prompt('check') }));
});

test('R8 (F8) a declaration reassess cannot read is dropped alone and recorded; the readable ones still add their controls', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done', [ROUTE]: "app.get('/admin', (req, res) => res.send('ok'));\n" },
    ...report({ surfaces: [ADMIN, { boundary_id: 'export-api', kind: 'not-a-boundary-kind', path: EXPORT, principals: ['service'] }] }) } });
  toBuilt(fx);
  const add = refused(fx.gate('reassess', {}), 'addendum_required');
  assert.deepEqual([...add.out.delta_pairs].sort(), fx.delta('admin-api').sort(), 'the readable declaration is used');
  const S = fx.readState();
  assert.deepEqual(S.security.dropped.map(d => d.id), ['export-api'], 'only the unreadable one is dropped, and recorded');
});


// ------------------------------------------------------------------ second review repair: every review judges the current subjects

/** D5's route to an effective admin-api control set, reassessed clean; -> the added pair ids. */
function toAdminControls(fx) {
  toBuilt(fx);
  refused(fx.gate('reassess', {}), 'addendum_required');
  const delta = fx.delta('admin-api');
  const controls = delta.map(id => ({ ...split(id), node: 'api', specs: [{ file: 'spec/added.test.mjs', name: id }] }));
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), spec: { write: { 'spec/added.test.mjs': specFor(delta, 'src/admin-check.txt') } }, check: { write: { 'src/admin-check.txt': 'checked' } } });
  ok(deviate(fx, { id: 'sec-spec', node: 'api', brief: fx.prompt('spec') }));
  ok(fx.cli('drive'));
  refused(fx.gate('reassess', {}), 'addendum_required');
  ok(deviate(fx, { id: 'sec-add', node: 'impl', controls, brief: fx.prompt('check') }));
  ok(fx.gate('red', { node: 'api', command: 'added', addendum: 'sec-add' }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  return delta;
}
const SIG = 'new-dependency@package.json';
const pkg = (dep) => J({ name: 'x', dependencies: { [dep]: '1.0.0' } });
const pkgRun = (t, impl, fix) => {
  const fx = secRun(t, { impl, fix }, { runners: [] });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-pkg', node: 'impl', paths: ['package.json'] }));
  ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api', command: 'unit' })); ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  return fx;
};
const pkgDev = { deviation_rows: [{ id: 'dev-pkg', outcome: 'PASS', evidence: 'the dependency serves the objective' }] };
const pass = (subject) => ({ subject, outcome: 'PASS', evidence: `examined the current candidate for ${subject}` });

test('V1 (Codex a) a second boundary in a file that already has a declared surface: the confirmation must judge the open omission, and the earlier surface never closes it', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done', [ROUTE]: "app.get('/admin', (req, res) => res.send('ok'));\napp.post('/admin/export', (req, res) => res.send('all'));\n" }, ...report({ surfaces: [ADMIN] }) },
    declare: { write: { 'src/impl.txt': 'done, looked again' } } });
  const delta = toAdminControls(fx);
  const devRows = { deviation_rows: ['sec-spec', 'sec-add'].map(id => ({ id, outcome: 'PASS', evidence: 'adds the admin route controls' })) };
  const rows = [pass('surface:admin-api'), { subject: 'omissions', outcome: 'FAIL', evidence: 'the export route in the same file is a second boundary', paths: [ROUTE] }];
  ok(fx.gate('review', failWith(fx, 'rx-1', [...fx.ids, ...delta], { ...devRows, security_rows: rows }, 'F-omit', 'src/impl.txt', 'declare')));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  refused(fx.gate('review', confirmWith(fx, 'rx-1', 'F-omit', [pass('surface:admin-api'), omissionsPass])), 'security_rows_missing');
  const om = fx.readState().security.omissions[0].id;
  ok(fx.gate('review', confirmWith(fx, 'rx-1', 'F-omit', [pass('surface:admin-api'), omissionsPass, pass(`omission:${om}`)])));
  refused(fx.gate('ship-ready', {}), 'security_omission_open');
});

test('V2 (Codex b) a classification PASSed by the original, then a repair changes the dependency: the confirmation must judge it again on the current candidate', { skip: WIN_SKIP }, (t) => {
  const fx = pkgRun(t, { write: { 'src/impl.txt': 'done', 'package.json': pkg('leftpad') }, ...report({ classifications: [{ signal_id: SIG, reason: 'a pinned parser, no new boundary' }] }) },
    { write: { 'package.json': pkg('shell-exec') } });
  ok(fx.gate('review', failWith(fx, 'rx-1', fx.ids, { ...pkgDev, security_rows: [pass(`classification:${SIG}`), omissionsPass] }, 'F1', 'package.json', 'fix')));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  refused(fx.gate('review', confirmWith(fx, 'rx-1', 'F1', [omissionsPass])), 'security_rows_missing');
  ok(fx.gate('review', confirmWith(fx, 'rx-1', 'F1', [omissionsPass, pass(`classification:${SIG}`)])));
  ok(fx.gate('ship-ready', {}));
});

test('V3 (Codex c) a repair introduces the signal an earlier declaration classified: the confirmation judges it (never a park at ship-ready)', { skip: WIN_SKIP }, (t) => {
  const fx = pkgRun(t, { write: { 'src/impl.txt': 'done' }, ...report({ classifications: [{ signal_id: SIG, reason: 'a pinned parser, no new boundary' }] }) },
    { write: { 'package.json': pkg('leftpad') } });
  ok(fx.gate('review', failWith(fx, 'rx-1', fx.ids, { ...pkgDev, security_rows: [omissionsPass] }, 'F1', 'package.json', 'fix')));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  refused(fx.gate('review', confirmWith(fx, 'rx-1', 'F1', [omissionsPass])), 'security_rows_missing');
  ok(fx.gate('review', confirmWith(fx, 'rx-1', 'F1', [omissionsPass, pass(`classification:${SIG}`)])));
  ok(fx.gate('ship-ready', {}));
});

test('V4 a node-less declaration (review repair or RCA remedy) never shadows a later spec declaration with a node', async () => {
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const pair = 'admin-api:VAPT-API-01';
  const S = { authority_model: 2, config: { securityPolicy: 2, controlCoverage: [{ node: 'api' }] }, nodes: { api: { writes: ['spec'] }, impl: { writes: ['src'] } },
    repairs: [{ id: 'w1', state: 'done' }], deviations: [{ id: 'sec-spec-x', seq: 11, work: 'w1', node: 'api' }],
    security: { pending: { kind: 'add_controls', delta_pairs: [pair], boundary_paths: { 'admin-api': 'src/routes/admin.ts' }, candidate_id: 'c1', seq: 13 },
      declarations: [{ id: 'decl-rep', kind: 'repair', node: null, seq: 5, surfaces: [], classifications: [], controls: [{ boundary: 'admin-api', control: 'VAPT-API-01', specs: [{ file: 'spec/r.test.mjs', name: pair }] }] },
        { id: 'decl-spec', kind: 'repair', node: 'api', seq: 12, surfaces: [], classifications: [], controls: [{ boundary: 'admin-api', control: 'VAPT-API-01', specs: [{ file: 'spec/added.test.mjs', name: pair }] }] }] } };
  const req = securityRequest(S);
  assert.match(req?.id ?? '', /^sec-add-/, J(req));
  assert.deepEqual(req.controls, [{ boundary: 'admin-api', control: 'VAPT-API-01', node: 'api', specs: [{ file: 'spec/added.test.mjs', name: pair }] }]);
});

// ------------------------------------------------------------------ supervised end to end

const SUP_WAVE = 'W-S';
test('W1 a confirmation that FAILs a declared surface cannot PASS', { skip: WIN_SKIP }, async () => {
  const { securityRowsRefusal } = await import('./engine-security-decl.mjs');
  const S = { authority_model: 2, config: { securityPolicy: 2 }, security: { reassessed: { declared: { surfaces: ['admin-api'], classifications: [] } } } };
  const rows = [{ subject: 'surface:admin-api', outcome: 'FAIL', evidence: 'wrong kind' }, omissionsPass];
  const at = (outcome) => securityRowsRefusal(S, { kind: 'confirmation', primary: { outcome } }, rows);
  assert.equal(at('PASS')?.code, 'security_rows_unbacked');
  assert.equal(at('FAIL'), null);
});

test('W2 and W3 an omission closes whatever the row order, and never through a repeat of a boundary declared before it', async () => {
  const { applySecurityRows, coveredOmission } = await import('./engine-security-decl.mjs');
  const surface = { boundary_id: 'orders-api', kind: 'server-input', path: 'a.ts', principals: ['user'] };
  const fresh = (earlier) => ({ authority_model: 2, config: { securityPolicy: 2, controlCoverage: [{ boundary: 'orders-api', control: 'VAPT-API-01', node: 'impl', specs: [{ file: 'a.test.js', name: 'x' }] }] }, nodes: {}, seq: 9,
    security: { reassessed: { declared: { surfaces: ['orders-api'], classifications: ['s1'] } }, omissions: [{ id: 'om-1', paths: ['a.ts'], seq: 5 }],
      declarations: [...(earlier ? [{ seq: 1, surfaces: [surface], classifications: [], controls: [] }] : []), { seq: 7, surfaces: [surface], classifications: [], controls: [] }] } });
  assert.equal(coveredOmission(fresh(true), fresh(true).security.omissions[0]), false);
  const S = fresh(false);
  applySecurityRows(S, { kind: 'confirmation', review_execution: 'rx' }, [{ subject: 'classification:s1', outcome: 'FAIL', evidence: 'e' }, { subject: 'omission:om-1', outcome: 'PASS', evidence: 'e' }], {});
  assert.ok(S.security.omissions[0].closed, JSON.stringify(S.security));
  assert.equal(S.security.reassessed, undefined);
});

test('W4 a reopened omission keeps its starting point, and only the declaration reassess uses can cover one', async () => {
  const { applySecurityRows, coveredOmission } = await import('./engine-security-decl.mjs');
  const at = (path, boundary_id = 'orders-api') => ({ boundary_id, kind: 'server-input', path, principals: ['user'] });
  const run = (...surfaces) => ({ authority_model: 2, config: { securityPolicy: 2, controlCoverage: [{ boundary: 'orders-api', control: 'VAPT-API-01', node: 'impl', specs: [{ file: 'a.test.js', name: 'x' }] }] }, nodes: {}, seq: 9,
    security: { reassessed: { declared: { surfaces: ['orders-api'], classifications: [] } }, omissions: [{ id: 'om-1', paths: ['a.ts'], seq: 5 }], declarations: [{ seq: 7, surfaces, classifications: [], controls: [] }] } });
  const S = run(at('a.ts'));
  applySecurityRows(S, { kind: 'confirmation', review_execution: 'rx' }, [{ subject: 'omission:om-1', outcome: 'FAIL', evidence: 'the control is deficient' }], {});
  assert.equal(coveredOmission(S, S.security.omissions[1]), true, JSON.stringify(S.security.omissions));
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const partial = run(at('a.ts'));
  partial.security.reassessed.seq = 8;
  partial.security.omissions[0].paths.push('b.ts');
  partial.security.omissions[0].review_execution = 'rx';
  partial.nodes.impl = { writes: ['b.ts'] };
  partial.review_chain = [{ review_execution: 'rx', security_rows: [{ subject: 'omissions', evidence: 'separate trigger' }] }];
  const request = securityRequest(partial);
  assert.match(request.brief_text, /separate trigger/);
  assert.match(request.brief_text, /b\.ts/);
  assert.doesNotMatch(request.brief_text, /a\.ts/);
  assert.equal(coveredOmission(partial, partial.security.omissions[0]), false);
  const R = run(at('b.ts'), at('a.ts'));
  assert.equal(coveredOmission(R, R.security.omissions[0]), false);
});

const FAKE_REVIEWER = String.raw`'use strict';
const fs = require('fs'), path = require('path');
const [provider, stateFile, root, model] = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  const leg = /leg (\w+)/.exec(prompt)?.[1];
  const kind = /# ship-ticket (\w+) review/.exec(prompt)?.[1];
  const rx = /review_execution (\S+?), candidate/.exec(prompt)?.[1];
  const cand = /candidate ([0-9a-f]{64})/.exec(prompt)?.[1];
  const devs = JSON.parse(/one row each\): (\[[^\n]*\])/.exec(prompt)?.[1] ?? '[]');
  const subjects = JSON.parse(/security_rows subjects: (\[[^\n]*\])/.exec(prompt)?.[1] ?? '[]');
  const S = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const added = (S.authority?.trusted || []).map(line => JSON.parse(line)).filter(e => e.event === 'SECURITY_ADDENDUM' && e.run_id === S.run_id);
  const pairs = [...S.config.controlCoverage, ...added.flatMap(e => e.pairs), ...(S.deviations || []).flatMap((d) => d.controls || [])].map((p) => p.boundary + ':' + p.control);
  const omitFlag = path.join(root, 'omit-once');
  const omit = kind === 'original' && leg === 'primary' && fs.existsSync(omitFlag);
  if (omit) fs.rmSync(omitFlag);
  const failFlag = path.join(root, 'fail-once'), confFlag = path.join(root, 'omit-confirm-once');
  const failNow = !omit && kind === 'original' && leg === 'primary' && fs.existsSync(failFlag);
  if (failNow) fs.rmSync(failFlag);
  const omitConf = kind === 'confirmation' && leg === 'primary' && fs.existsSync(confFlag);
  if (omitConf) fs.rmSync(confFlag);
  const carriedFail = kind === 'original' && leg === 'primary' && prompt.includes('is carried into this review') && prompt.includes('"subject":"check:sast","outcome":"FAIL"');
  const bad = omit || failNow || carriedFail;
  // ASTF-165: a primary that leaves its security rows out (once, or every time)
  const dropFlag = path.join(root, 'drop-rows-once'), dropAlways = fs.existsSync(path.join(root, 'drop-rows-always')) || fs.existsSync(path.join(root, 'drop-rows-' + model));
  const dropRows = leg === 'primary' && (dropAlways || fs.existsSync(dropFlag));
  if (dropRows && !dropAlways) fs.rmSync(dropFlag);
  if (dropRows) subjects.length = 0;
  if (leg === 'primary' && prompt.includes('refused the previous review')) fs.writeFileSync(path.join(root, 'told-refused'), '');
  // ASTF-165: a primary that fails a check but passes the review (once): refused, and the FAIL must survive the retry
  const unbackedFlag = path.join(root, 'unbacked-once');
  const unbacked = leg === 'primary' && fs.existsSync(unbackedFlag);
  if (unbacked) fs.rmSync(unbackedFlag);
  let out;
  if (kind === 'confirmation') {
    const ids = JSON.parse(prompt.split('exact ids in checked_findings: ')[1].split('\n')[0]).map(f => f.id);
    out = { reviewer_identity: leg, candidate_id: cand, checked_findings: ids, outcome: 'PASS', evidence: 'fixed', ...(leg === 'second' ? { route: provider } : {}),
      ...(leg === 'primary' && subjects.length ? { security_rows: subjects.map((s) => (s === 'omissions' && omitConf
        ? { subject: s, outcome: 'FAIL', evidence: 'the repair added an undeclared export endpoint', paths: ['src/lib/exporter.ts'] }
        : { subject: s, outcome: 'PASS', evidence: 'examined the current candidate for ' + s })) } : {}) };
  } else if (leg === 'primary') out = { reviewer_identity: 'x', candidate_id: cand, reviewed_paths: ['src/impl.txt'], reasoned_exclusions: [],
    coverage_partitions: [{ identity: 'x', owned: ['src/'], outcome: bad ? 'FAIL' : 'PASS' }], acceptance_criteria: [{ criterion: 'AC1', outcome: bad ? 'FAIL' : 'PASS', evidence: 'test' }],
    rule_rows: [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }, ...${JSON.stringify(qualityRows())}, ...pairs.map((id) => ({ subject_id: id, outcome: 'PASS', evidence: 'spec' }))],
    adversarial_rows: ${JSON.stringify(examRows())}, parity_outcome: 'NOT_TRIGGERED', attack_review_outcome: 'NOT_TRIGGERED', security_outcome: bad ? 'FAIL' : 'PASS',
    findings: carriedFail ? [{ id: 'F-sast', severity: 'major', path: 'src/impl.txt' }] : omit ? [{ id: 'F-omit', severity: 'major', path: 'src/lib/exporter.ts' }] : failNow ? [{ id: 'F-x', severity: 'major', path: 'src/lib/exporter.ts' }] : [], overflow: false, outcome: bad ? 'FAIL' : 'PASS',
    ...(devs.length ? { deviation_rows: devs.map((id) => ({ id, outcome: 'PASS', evidence: 'serves the approved objective' })) } : {}),
    ...(subjects.length ? { security_rows: subjects.map((s) => (s === 'omissions' && omit
      ? { subject: s, outcome: 'FAIL', evidence: 'src/lib/exporter.ts is an undeclared export endpoint', paths: ['src/lib/exporter.ts'] }
      : { subject: s, outcome: unbacked && s === 'check:sast' ? 'FAIL' : 'PASS', evidence: 'examined the diff itself for ' + s })) } : {}) };
  else if (leg === 'second') out = { route: provider, reviewer_identity: 'y', candidate_id: cand, findings: [], overflow: false, outcome: 'PASS' };
  else if (leg === 'reconcile') { // ASTF-140: the exchange decides only the disputed findings
    const disputed = JSON.parse(/Disputed findings: (\[[^\n]*\])/.exec(prompt)[1]);
    out = { kind, review_execution: rx, reconciliation: { dispositions: disputed.map((f) => ({ finding_id: f.id, source: f.source, disposition: 'fix', approach: 'declare and control it', distinct: true, evidence: 'undeclared boundary' })) } };
  }
  if (leg === 'second' && fs.existsSync(path.join(root, 'empty-' + model))) out = {};
  if (leg === 'second' && fs.existsSync(path.join(root, 'malformed-' + model))) out.findings = {};
  if (leg === 'second' && fs.existsSync(path.join(root, 'malformed-fail-' + model))) { out.findings = {}; out.outcome = 'FAIL'; }
  if (leg === 'primary' && fs.existsSync(path.join(root, 'vary-gaps-' + model))) {
    if (prompt.includes('refused the previous review')) delete out.rule_rows;
    else delete out.security_rows;
  }
  // D3: a primary that knows only the fields its brief names (the review procedure is not readable from the target work tree)
  if (kind === 'original' && leg === 'primary' && fs.existsSync(path.join(root, 'schema-from-prompt')))
    for (const k of ${JSON.stringify(['candidate_id', 'reviewed_paths', 'reasoned_exclusions', 'coverage_partitions', 'acceptance_criteria', 'rule_rows', 'parity_outcome', 'attack_review_outcome', 'security_outcome', 'findings', 'overflow', 'outcome'])}) if (!prompt.includes('"' + k + '"')) delete out[k];
  // D3: a primary that copies the gate's envelope it was shown: { "primary": artifact, ...its rows }
  if (kind === 'original' && leg === 'primary' && fs.existsSync(path.join(root, 'nest-always'))) {
    const { security_rows, adversarial_rows, deviation_rows, reviewer_identity, ...inner } = out;
    out = { primary: inner, ...(security_rows ? { security_rows } : {}), ...(adversarial_rows ? { adversarial_rows } : {}), ...(deviation_rows ? { deviation_rows } : {}) };
  }
  if (leg === 'primary' && fs.existsSync(path.join(root, 'prompts'))) fs.appendFileSync(path.join(root, 'prompts'), prompt + '\n=====\n');
  process.stdout.write(provider === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(out) } }) + '\n'
    : JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(out) }));
});
`;

async function supervise(t, fx, primaries = [], seconds = []) {
  writeFileSync(join(fx.root, 'fake-reviewer.cjs'), FAKE_REVIEWER);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: SUP_WAVE, endpoint: 'SHIP_READY', heavy_slots: 1,
    review_routes: [...primaries, { role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }, ...seconds],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '6'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, get newRun() { return fx.newRun === true; }, now: () => Date.now() + (fx.clockOffset ?? 0), verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [join(fx.root, 'fake-reviewer.cjs'), plan.provider, fx.stateFile(), fx.root, plan.model], shell: false }) };
  const so = { manifestPath: join(fx.root, `${SUP_WAVE}.wave.json`), stateDir: join(fx.root, 'journal') };
  const jfile = join(so.stateDir, SUP_WAVE, 'journal.json');
  const Jd = () => { try { return JSON.parse(readFileSync(jfile, 'utf8')); } catch { return null; } };
  const gone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  const outs = [];
  const tick = async () => {
    outs.push((await sup.tick(so, deps)).out);
    for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => gone(o.pgid), 120000), `op ${o.op_id} ended`);
  };
  const until = async (done, max = 80) => { for (let i = 0; i < max && !done() && !Object.keys(Jd()?.blocked ?? {}).length; i++) await tick(); return done(); };
  const trail = () => J({ last: outs.slice(-4), blocked: Jd()?.blocked, ops: Object.values(Jd()?.ops ?? {}).map(o => [o.op, o.gen, o.state, o.result?.outcome, o.result?.code]).slice(-25) });
  const parked = () => outs.at(-1)?.tickets?.['T-1']?.parked ?? null; // ASTF-215: a no-progress stop is a park the tick names
  return { tick, until, Jd, trail, parked };
}
const shipped = (fx) => runStateEvents(fx.planFile).some(e => e.event === 'SHIP_READY');

test('ASTF-216: a late security addendum requires a fresh supervised independent review without owner RETRY', { skip: WIN_SKIP }, async (t) => {
  const fx = secRun(t, {}, { pinned: true });
  withOrigin(fx).feature();
  const pair = 'payments:VAPT-ABUSE-04', file = 'spec/added.test.mjs';
  fx.behave({ api: { write: { [SEC_SPEC]: specFor(fx.ids, 'src/impl.txt'), [file]: specFor([pair], 'src/impl.txt') } },
    impl: { write: { 'src/impl.txt': 'done' } } });
  toBuilt(fx);
  ok(fx.gate('reassess', {}));
  ok(fx.gate('review', review(fx, 'rx-1', fx.ids)));
  fx.appendRunState({ event: 'SECURITY_ADDENDUM', run_id: 'run-1', addendum_id: 'late', authorized_by: 'factory:security-remediation',
    reason: 'additional abuse control for payments', pairs: [{ ...split(pair), node: 'api', specs: [{ file, name: pair }] }] });
  refused(fx.gate('ship-ready', {}), 'reassess_stale');
  ok(fx.gate('red', { node: 'api', command: 'added', addendum: 'late' }));
  ok(fx.gate('reassess', {}));
  refused(fx.gate('ship-ready', {}), 'security_review_stale');
  assert.equal(shipped(fx), false);
  const { until, trail, Jd } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), trail());
  const S = fx.readState();
  assert.equal(Object.values(Jd().ops).filter(o => o.op === 'review.primary').length, 1, 'the added control is proven before dispatching the fresh review');
  assert.deepEqual(S.review_chain.filter(r => r.kind === 'original').map(r => r.security_coverage.addendum_set), [[], ['late']]);
  assert.ok(S.local_proof.spec_results.some(r => r.name === pair && r.status === 'pass'));
  assert.ok(!runStateEvents(fx.planFile).some(e => e.event === 'RETRY'));
});

test('S1 supervised end to end: a security signal after BUILD -> correction -> declared surface -> specs -> factory addendum -> RED -> implementation -> proof -> review -> SHIP_READY, restart-safe', { skip: WIN_SKIP, timeout: 1800000 }, async (t) => {
  const fx = secRun(t);
  const delta = fx.delta('admin-api');
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')),
    'sec-classify-impl': report({ surfaces: [ADMIN] }),
    'sec-spec-admin-api': { write: { 'spec/added.test.mjs': specFor(delta, 'src/admin-check.txt') },
      ...report({ controls: delta.map(id => ({ ...split(id), specs: [{ file: 'spec/added.test.mjs', name: id }] })) }) },
    'sec-implement-admin-api': { write: { 'src/admin-check.txt': 'checked' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, tick, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), `the supervised run ships: ${trail()}`);
  const S = fx.readState();
  const ev = securityEvents(S);
  assert.deepEqual(ev.addenda.map(a => a.pairs.map(p => `${p.boundary}:${p.control}`).sort()), [delta.sort()], 'the factory addendum added exactly the new pairs');
  assert.ok(S.gates.red_addendum[`${ev.addenda[0].addendum_id}/api`], 'the added pairs have their own RED');
  for (const id of [...fx.ids, ...delta]) assert.ok(S.local_proof.spec_results.some(r => r.name === id && r.status === 'pass'), `proved ${id}`);
  assert.ok(S.deviations.every(d => d.authorized_by === 'factory:supervisor'));
  assert.ok(!runStateEvents(fx.planFile).some(e => ['RETRY', 'SECURITY_ADDENDUM'].includes(e.event)), 'no authority line was written');
  assert.deepEqual(Jd().blocked, {});
  const before = J([S.deviations.map(d => d.id), S.security.declarations.map(d => d.id), S.review_chain.length]);
  await tick(); await tick();
  const after = fx.readState();
  assert.equal(J([after.deviations.map(d => d.id), after.security.declarations.map(d => d.id), after.review_chain.length]), before, 'a rerun tick records nothing twice');
});

test('S2 supervised: the builder under-declares, the independent reviewer finds the omission in the implementation, and the control is added, implemented and proven before SHIP_READY', { skip: WIN_SKIP, timeout: 1800000 }, async (t) => {
  const fx = secRun(t, {}, { runners: ['added', 'added2'] });
  const admin = fx.delta('admin-api'), exp = fx.delta('export-api');
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')),
    impl: { write: { 'src/impl.txt': 'done', [ROUTE]: "app.get('/admin', (req, res) => res.send('ok'));\n", [EXPORT]: 'export function exportOrders(db) { return db.all(); }\n' },
      ...report({ surfaces: [ADMIN] }) },
    'sec-spec-admin-api': { write: { 'spec/added.test.mjs': specFor(admin, 'src/admin-check.txt') },
      ...report({ controls: admin.map(id => ({ ...split(id), specs: [{ file: 'spec/added.test.mjs', name: id }] })) }) },
    'sec-implement-admin-api': { write: { 'src/admin-check.txt': 'checked' } },
    'repair-rx-1': { write: { [EXPORT]: 'export function exportOrders(db) { return db.all(); } // a declared boundary\n' }, ...report({ surfaces: [EXPORT_SURFACE] }) },
    'sec-spec-export-api': { write: { 'spec/added2.test.mjs': specFor(exp, 'src/export-check.txt') },
      ...report({ controls: exp.map(id => ({ ...split(id), specs: [{ file: 'spec/added2.test.mjs', name: id }] })) }) },
    'sec-implement-export-api': { write: { 'src/export-check.txt': 'checked' } } });
  writeFileSync(join(fx.root, 'omit-once'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), `the supervised run ships: ${trail()}`);
  assert.ok(!existsSync(join(fx.root, 'omit-once')), 'the reviewer reported the omission');
  const S = fx.readState();
  const first = S.review_chain.find(r => r.kind === 'original');
  assert.equal(first.outcome, 'FAIL');
  assert.ok(first.security_rows.some(r => r.subject === 'omissions' && r.outcome === 'FAIL'));
  const effective = securityEvents(S).pairs.map(p => `${p.boundary}:${p.control}`);
  for (const id of exp) assert.ok(effective.includes(id), `the omitted boundary's control ${id} is effective`);
  for (const id of [...admin, ...exp]) assert.ok(S.local_proof.spec_results.some(r => r.name === id && r.status === 'pass'), `proved ${id}`);
  assert.ok(!runStateEvents(fx.planFile).some(e => ['RETRY', 'SECURITY_ADDENDUM'].includes(e.event)), 'no authority line was written');
  assert.deepEqual(Jd().blocked, {});
  rmSync(join(fx.root, 'fake-reviewer.cjs'), { force: true });
});

test('S3 supervised: a correction that changes nothing parks the ticket with evidence (security_no_progress, never a Block), never a routine owner line', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = secRun(t);
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), 'sec-classify-impl': {} });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail, parked } = await supervise(t, fx);
  assert.ok(await until(() => parked() === 'security_no_progress', 40), `parked: ${trail()}`);
  assert.deepEqual(Jd().blocked, {}, trail());
  assert.equal(fx.readState().deviations.filter(d => d.id.startsWith('sec-')).length, 1, 'the correction was recorded once');
});

test('S4 supervised: a repair adds an undeclared boundary, its confirmation finds it, and the Factory declares it, adds, implements and proves its controls before SHIP_READY', { skip: WIN_SKIP, timeout: 1800000 }, async (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done' } } }, { runners: ['added2'] });
  const exp = fx.delta('export-api');
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')),
    'repair-rx-1': { write: { [EXPORT]: 'export function exportOrders(db) { return db.all(); }\n' } },
    'sec-declare-impl': report({ surfaces: [EXPORT_SURFACE] }),
    'sec-spec-export-api': { write: { 'spec/added2.test.mjs': specFor(exp, 'src/export-check.txt') },
      ...report({ controls: exp.map(id => ({ ...split(id), specs: [{ file: 'spec/added2.test.mjs', name: id }] })) }) },
    'sec-implement-export-api': { write: { 'src/export-check.txt': 'checked' } } });
  writeFileSync(join(fx.root, 'fail-once'), '');
  writeFileSync(join(fx.root, 'omit-confirm-once'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), `the supervised run ships: ${trail()}`);
  assert.ok(!existsSync(join(fx.root, 'omit-confirm-once')), 'the confirmation reported the omission');
  const S = fx.readState();
  const conf = S.review_chain.find(r => r.kind === 'confirmation');
  assert.ok(conf.security_rows.some(r => r.subject === 'omissions' && r.outcome === 'FAIL'), J(conf));
  assert.ok(S.deviations.some(d => d.id.startsWith('sec-declare-')), 'the omission was routed to a declaration');
  const effective = securityEvents(S).pairs.map(p => `${p.boundary}:${p.control}`);
  for (const id of exp) assert.ok(effective.includes(id) && S.local_proof.spec_results.some(r => r.name === id && r.status === 'pass'), `${id} effective and proved`);
  assert.ok(!runStateEvents(fx.planFile).some(e => ['RETRY', 'SECURITY_ADDENDUM'].includes(e.event)), 'no authority line was written');
  assert.deepEqual(Jd().blocked, {});
});

// ------------------------------------------------------------------ ASTF-165: mandatory checks without a project CI audit job

const CHECK_SPEC = 'spec/checks.test.mjs';
const checkIds = ['check:sca', 'check:sast'];
const declaredChecks = checkIds.map(id => ({ category: id.slice('check:'.length), specs: [{ file: CHECK_SPEC, name: id }] }));
const ONLY_SECRETS = { secrets: { command: 'unit' } }; // the plan names no composition or static analysis: the repo has no audit job
const quiet = { impl: { write: { 'src/impl.txt': 'done' } } };

test('S5 supervised end to end (ASTF-199): a dependency update with a test under api/ is claimed no boundary, judged, and ships on the approved controls only', { skip: WIN_SKIP, timeout: 1800000 }, async (t) => {
  const files = ['src/api/package.json', 'src/api/test/parser.test.js'];
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done', 'src/orders.ts': 'export const handler = 1;\n', [files[0]]: pkg('body-parser'), [files[1]]: 'export const parses = true;\n' } } }, { runners: [] });
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')),
    'sec-classify-impl': report({ classifications: [{ signal_id: `new-dependency@${files[0]}`, reason: 'a patch release; the parsing boundary is the approved surface' },
      ...files.map(p => ({ signal_id: `new-route@${p}`, reason: 'nothing imports or registers it', no_boundary: 'src/orders.ts:handler' }))] }) });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), `the supervised run ships: ${trail()}`);
  const S = fx.readState();
  assert.deepEqual(securityEvents(S).pairs.map(p => `${p.boundary}:${p.control}`).sort(), [...fx.ids].sort(), 'no control was added for a file that is no boundary');
  assert.deepEqual(securityEvents(S).addenda, []);
  const rows = S.review_chain.find(r => r.kind === 'original').security_rows;
  assert.equal(rows.filter(r => /^classification:new-route@.*#[0-9a-f]{12}$/.test(r.subject) && r.outcome === 'PASS').length, files.length, 'the reviewer judged each claim');
  assert.ok(S.deviations.every(d => d.authorized_by === 'factory:supervisor'));
  assert.deepEqual(Jd().blocked, {});
});

test('C1 supervised: a repository with no audit job gets composition and static analysis from its own tooling, without an owner line, and SHIP_READY records each result', { skip: WIN_SKIP, timeout: 1800000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: ['checks'], checks: ONLY_SECRETS });
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')),
    'sec-check-api': { write: { [CHECK_SPEC]: specFor(checkIds, 'src/impl.txt') }, ...report({ checks: declaredChecks }) } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), `the supervised run ships: ${trail()}`);
  const ready = runStateEvents(fx.planFile).find(e => e.event === 'SHIP_READY');
  assert.deepEqual(ready.security_checks.map(c => [c.category, c.status]), [['sca', 'verified'], ['secrets', 'verified'], ['sast', 'verified']], J(ready));
  const first = fx.readState().review_chain.find(r => r.kind === 'original');
  for (const c of ['sca', 'secrets', 'sast']) assert.ok(first.security_rows.some(r => r.subject === `check:${c}` && r.outcome === 'PASS'), `the reviewer judged ${c}`);
  assert.ok(!runStateEvents(fx.planFile).some(e => ['RETRY', 'SECURITY_ADDENDUM'].includes(e.event)), 'no authority line was written');
  assert.deepEqual(Jd().blocked, {});
});

test('C2 supervised: a missing check nothing adds never ships; the ticket parks with the evidence (never a Block)', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: [], checks: ONLY_SECRETS });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail, parked } = await supervise(t, fx);
  assert.ok(await until(() => parked() === 'security_no_progress', 40), `parked: ${trail()}`);
  assert.deepEqual(Jd().blocked, {}, trail());
  assert.ok(!shipped(fx));
});

for (const legacy of [false, true]) test(`C3${legacy ? ' legacy run' : ''} a skipped check is not a verified one: the proof runs and refuses it by name`, { skip: WIN_SKIP }, (t) => {
  const skipped = specFor(['check:sca'], 'src/impl.txt') + "test('check:sast', { skip: 'tool unavailable' }, () => {});\n";
  const fx = secRun(t, quiet, { runners: ['checks'], checks: ONLY_SECRETS });
  toBuilt(fx);
  if (legacy) asLegacyRun(fx);
  const r = refused(fx.gate('reassess', {}), 'security_check_missing');
  assert.deepEqual(r.out.categories, ['sca', 'sast']);
  ok(deviate(fx, { id: 'dev-checks', node: 'api', brief: fx.prompt('checks-work') }));
  fx.behave({ 'checks-work': { write: { [CHECK_SPEC]: skipped }, ...report({ checks: declaredChecks }) } });
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const S = fx.readState();
  if (!legacy) { // ASTF-126: the proof runs at gate prove, and REVIEW is held
    const proved = refused(fx.gate('prove', {}), 'security_check_unproven');
    assert.deepEqual(proved.out.security_checks.map(c => [c.category, c.status]), [['sca', 'verified'], ['secrets', 'verified'], ['sast', 'skipped']]);
    const rows = fx.readState().deviations.map(d => ({ id: d.id, outcome: 'PASS', evidence: 'adds the verification only' }));
    refused(fx.gate('review', review(fx, 'rx-1', fx.ids, { deviation_rows: rows }), { prove: false }), 'prove_required');
    assert.notEqual(fx.gate('ship-ready', {}).status, 0);
    assert.ok(!shipped(fx));
    return;
  }
  ok(fx.gate('review', review(fx, 'rx-1', fx.ids, { deviation_rows: S.deviations.map(d => ({ id: d.id, outcome: 'PASS', evidence: 'adds the verification only' })) })));
  const ship = refused(fx.gate('ship-ready', {}), 'security_check_unproven');
  assert.deepEqual(ship.out.security_checks.map(c => [c.category, c.status]), [['sca', 'verified'], ['secrets', 'verified'], ['sast', 'skipped']]);
  assert.ok(!shipped(fx));
});

test('C4 a check the reviewer rejects (a stub, an untrue not-applicable) never answers again: it is owed a new verification', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { ...quiet, fix: { write: { 'src/impl.txt': 'done, fixed' } } }, { runners: [], checks: { ...ONLY_SECRETS, sca: { notApplicable: 'no dependency' }, sast: { command: 'unit' } } });
  toBuilt(fx);
  ok(fx.gate('reassess', {}));
  ok(fx.gate('review', failWith(fx, 'rx-1', fx.ids, { security_rows: [{ subject: 'check:sast', outcome: 'FAIL', evidence: 'the command runs the control specs, no static analysis' }, omissionsPass] }, 'F1', 'src/impl.txt', 'fix')));
  ok(fx.cli('drive'));
  assert.deepEqual(refused(fx.gate('reassess', {}), 'security_check_missing').out.categories, ['sast']);
});

test('C5 the plan cannot waive secret scanning, name an unknown command, or point at a project CI job', () => {
  const base = { securityPolicy: 2, catalogDigest: CATALOG.digest, controlCoverage: [], testCommands: { unit: tap(SEC_SPEC) } };
  const dag = (securityChecks) => ({ schema: 'ship-ticket-engine-dag-v1', config: { provider: 'claude', modelMap: {}, billing: 'subscription', permissionMode: 'acceptEdits', width: 1, memoryBudgetMb: 4096, timeoutMs: 3600000, budget: null, candidateExclusions: ['.specs/plans/T-1.md', 'session-log.md'], ...base, securityChecks },
    nodes: [{ id: 'api', deps: [], reads: [], writes: ['src'], othersOwned: [], resources: [], risk: [], complexity: 'low', modelTier: 'inherit', estimatedMemoryMb: 64, promptFile: 'p', phase: 'BUILD', role: 'builder', evidence: [], redSpecs: [] }] });
  const check = (d) => validateEngineDag(d, { ticket: 'T-1' });
  assert.doesNotThrow(() => check(dag({ secrets: { command: 'unit' } })));
  for (const bad of [{ secrets: { notApplicable: 'docs only' } }, { sca: { command: 'audit' } }, { sast: { ciJob: 'codeql' } }, { dast: { command: 'unit' } }])
    assert.throws(() => check(dag(bad)), /securityChecks/, J(bad));
});

test('C6 supervised: a review the gate refuses is collected again by fresh reviewers told why; it never parks the ticket', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: [] });
  writeFileSync(join(fx.root, 'drop-rows-once'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), `the supervised run ships: ${trail()}`);
  assert.ok(existsSync(join(fx.root, 'told-refused')), 'the second reviewer was told of the refusal');
  assert.deepEqual(Jd().blocked, {});
});

test('C7 supervised: reviews refused again and again are paced, never a permanent Block; the same refusal twice parks naming it, the operator\'s entry asks once more, and the run ships once one is complete', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: [] });
  writeFileSync(join(fx.root, 'drop-rows-always'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, tick, Jd, trail, parked } = await supervise(t, fx);
  const refusedOps = () => Object.values(Jd()?.ops ?? {}).filter(o => o.op === 'review' && o.result?.code === 'security_rows_missing').length;
  assert.ok(await until(() => refusedOps() >= 2, 40), `two refusals: ${trail()}`);
  await tick();
  // D3: the fresh reviewers were told the reasons and the gate refused for exactly the same ones: a park naming them, no third leg
  assert.equal(parked(), 'review_refused_unchanged', trail());
  assert.match(J(trail()), /review_refused_unchanged[^]*the gate refused the reviewers' artifact[^]*security_rows_missing/, 'the park names the refusal');
  fx.clockOffset = 24 * 3600 * 1000; // no pacing ends this park: only a changed refusal or the operator's entry
  for (let i = 0; i < 3; i++) await tick();
  assert.equal(refusedOps(), 2, `parked, never relaunched by time alone: ${trail()}`);
  assert.equal(parked(), 'review_refused_unchanged');
  assert.deepEqual(Jd().blocked, {});
  assert.ok(!shipped(fx));
  fx.newRun = true; await tick(); fx.newRun = false; // the operator's entry: one more ask
  assert.ok(await until(() => refusedOps() >= 3, 40), `a third review on the operator's entry: ${trail()}`);
  assert.deepEqual(Jd().blocked, {});
  rmSync(join(fx.root, 'drop-rows-always'));
  fx.newRun = true; await tick(); fx.newRun = false;
  fx.clockOffset = 72 * 3600 * 1000;
  assert.ok(await until(() => shipped(fx)), `ships once a review is complete: ${trail()}`);
});

test('ASTF-208 different gaps after feedback still escalate to an eligible unused primary', { skip: WIN_SKIP }, async t => {
  const fx = secRun(t, quiet, { runners: [] });
  writeFileSync(join(fx.root, 'vary-gaps-claude-strong-x'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx, [
    { role: 'primary', provider: 'claude', model: 'claude-inherit-x' },
    { role: 'primary', provider: 'codex', model: 'codex-strong-5' },
    { role: 'primary', provider: 'claude', model: 'claude-review-7' },
  ]);
  const ops = () => Object.values(Jd()?.ops ?? {});
  assert.ok(await until(() => shipped(fx) || ops().filter(o => o.op === 'review.primary').length > 3, 35), trail());
  assert.deepEqual(ops().filter(o => o.op === 'review.primary').map(o => o.launched.model), ['claude-strong-x', 'claude-strong-x', 'claude-review-7']);
  assert.ok(shipped(fx), trail());
});

test('C7b supervised: repeated artifact refusal switches to an eligible independent primary before parking', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: [] });
  writeFileSync(join(fx.root, 'drop-rows-claude-strong-x'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx, [
    { role: 'primary', provider: 'claude', model: 'claude-strong-x-2026-03-05' }, // same reviewer
    { role: 'primary', provider: 'claude', model: 'claude-inherit-x' }, // builder
    { role: 'primary', provider: 'codex', model: 'codex-strong-5' }, // only second opinion
    { role: 'primary', provider: 'claude', model: 'claude-review-7' },
  ]);
  const ops = () => Object.values(Jd()?.ops ?? {});
  assert.ok(await until(() => shipped(fx), 30), trail());
  assert.equal(ops().filter(o => o.op === 'review' && o.result?.code === 'security_rows_missing').length, 2);
  assert.deepEqual(ops().filter(o => o.op === 'review.primary').map(o => o.launched.model), ['claude-strong-x', 'claude-strong-x', 'claude-review-7']);
  assert.deepEqual(Jd().blocked, {});
});

for (const shape of ['empty', 'malformed', 'malformed-fail']) test(`C7c supervised: ${shape} second opinion is refused by the gate and replaced by an eligible distinct route`, { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: [] });
  writeFileSync(join(fx.root, shape + '-codex-strong-5'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx, [], [
    { role: 'second_opinion', provider: 'codex', model: 'codex-strong-5-20260305' }, // same reviewer
    { role: 'second_opinion', provider: 'claude', model: 'claude-strong-x' }, // primary
    { role: 'second_opinion', provider: 'claude', model: 'claude-inherit-x' }, // builder
    { role: 'second_opinion', provider: 'codex', model: 'codex-review-7' },
  ]);
  assert.ok(await until(() => shipped(fx), 30), trail());
  const ops = Object.values(Jd().ops);
  assert.equal(ops.filter(o => o.op === 'review' && o.result?.code === 'second_opinion_unusable').length, 1);
  assert.deepEqual(ops.filter(o => o.op.startsWith('review.second')).map(o => o.launched.model), ['codex-strong-5', 'codex-review-7']);
  assert.deepEqual(Jd().blocked, {});
});

test('C17 supervised (D3): a reviewer that knows only what its brief names returns a complete artifact the real gate accepts, with no refusal', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: [] });
  writeFileSync(join(fx.root, 'schema-from-prompt'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx), 40), `the supervised run ships: ${trail()}`);
  assert.deepEqual(Object.values(Jd().ops).filter(o => o.op === 'review' && o.result?.code === 'incomplete_contract').map(o => o.op_id), [], 'no contract refusal');
  assert.deepEqual(Jd().blocked, {});
});

test('C18 supervised (D3): a primary that replies in the gate\'s envelope ({ "primary": artifact, ...rows }) is lifted to its flat artifact and accepted, never refused in a loop', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: [] });
  writeFileSync(join(fx.root, 'nest-always'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx), 40), `the supervised run ships: ${trail()}`);
  assert.deepEqual(Object.values(Jd().ops).filter(o => o.op === 'review' && o.result?.outcome !== 'collected' && o.state === 'recorded').map(o => [o.op_id, o.result?.code]), [], 'no refused collection');
  const rec = fx.readState().review_chain.find(r => r.kind === 'original');
  assert.equal(rec.outcome, 'PASS', J(rec));
});

test('C8 supervised: a FAIL row of a refused review is carried into the fresh one and repaired, never reviewed away', { skip: WIN_SKIP, timeout: 1800000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: ['checks'] });
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')),
    'repair-rx-1': { write: { 'src/impl.txt': 'done, repaired' } },
    'sec-check-api': { write: { [CHECK_SPEC]: specFor(['check:sast'], 'src/impl.txt') }, ...report({ checks: declaredChecks.filter(c => c.category === 'sast') }) } });
  writeFileSync(join(fx.root, 'unbacked-once'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), `the supervised run ships: ${trail()}`);
  const first = fx.readState().review_chain.find(r => r.kind === 'original');
  assert.equal(first.outcome, 'FAIL', J(first));
  assert.ok(first.security_rows.some(r => r.subject === 'check:sast' && r.outcome === 'FAIL'), J(first));
  assert.ok(fx.readState().security.declarations.some(d => d.checks), 'the rejected check was replaced');
  assert.deepEqual(Jd().blocked, {});
});

test('C10 supervised: a finding of a refused review survives a fresh review that does not report it', { skip: WIN_SKIP, timeout: 1800000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: [] });
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), 'repair-rx-1': { write: { 'src/lib/exporter.ts': 'export const repaired = true;\n' } } });
  writeFileSync(join(fx.root, 'fail-once'), '');
  writeFileSync(join(fx.root, 'drop-rows-once'), '');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), `the supervised run ships: ${trail()}`);
  const first = fx.readState().review_chain.find(r => r.kind === 'original');
  assert.equal(first.outcome, 'FAIL', J(first));
  assert.ok(first.fix_findings.includes('F-x'), J(first));
  assert.ok(existsSync(join(fx.root, 'told-refused')), 'the first review was refused and a fresh one collected');
  assert.deepEqual(Jd().blocked, {});
});

test('C9 supervised: a verification that is skipped at ship-ready is repaired by the Factory, never parked', { skip: WIN_SKIP, timeout: 1800000 }, async (t) => {
  const fx = secRun(t, quiet, { runners: ['checks'], checks: ONLY_SECRETS });
  const skipped = specFor(['check:sca'], 'src/impl.txt') + "test('check:sast', { skip: 'tool unavailable' }, () => {});\n";
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')),
    'sec-check-api': { write: { [CHECK_SPEC]: skipped }, ...report({ checks: declaredChecks }) } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  // the first correction leaves sast skipped; once ship-ready refused it, the repair writes a running one
  assert.ok(await until(() => fx.readState().security?.pending?.unproven !== undefined), `ship-ready recorded what is owed: ${trail()}`);
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')),
    'sec-check-api': { write: { [CHECK_SPEC]: specFor(checkIds, 'src/impl.txt') }, ...report({ checks: declaredChecks }) } });
  assert.ok(await until(() => shipped(fx)), `the supervised run ships: ${trail()}`);
  assert.deepEqual(Jd().blocked, {});
});

test('C11 what a refused review found is only added to the fresh one: id clashes, second opinion, flags, and malformed items', (t) => {
  const old = { primary: { outcome: 'FAIL', overflow: true, failed_findings: ['F9'], findings: [{ id: 'F1', path: 'src/a.ts', title: 'missing authorization' }],
    rule_rows: [{ subject_id: 'r1', outcome: 'FAIL', evidence: '' }], revalidated_rejections: [{ finding_id: 'F2', source: 'primary', holds: false, evidence: 'x' }] },
  second_opinion: { outcome: 'FAIL', findings: [{ id: 'P1', severity: 'major', paths: ['src/a.ts'] }] },
  security_rows: [{ subject: 'omissions', outcome: 'FAIL', evidence: 'an export', paths: ['/abs'] }] };
  const fresh = { primary: { outcome: 'PASS', overflow: false, findings: [{ id: 'F1', path: 'src/a.ts', severity: 'critical', title: 'sql injection' }],
    rule_rows: [{ subject_id: 'r1', outcome: 'PASS', evidence: 'src/a.ts:1' }] },
  second_opinion: { outcome: 'PASS', findings: [{ id: 'P1', severity: 'major', paths: ['src/b.ts'] }] },
  security_rows: [{ subject: 'omissions', outcome: 'PASS', evidence: 'looked', paths: ['src/x.ts'] }] };
  const got = preserve(fresh, old);
  assert.deepEqual(got.primary.findings.map(f => [f.id, f.severity, f.title]), [['F1', 'critical', 'sql injection'], ['F1~prior', 'major', 'missing authorization']]);
  assert.deepEqual(got.second_opinion.findings.map(f => [f.id, f.paths]), [['P1', ['src/b.ts']], ['P1~prior', ['src/a.ts']]]);
  assert.deepEqual([got.primary.outcome, got.second_opinion.outcome, got.primary.overflow, got.primary.failed_findings], ['FAIL', 'FAIL', true, ['F9']]);
  assert.deepEqual(got.primary.rule_rows, [{ subject_id: 'r1', outcome: 'FAIL', evidence: 'src/a.ts:1' }]);
  for (const k of ['parity_outcome', 'attack_review_outcome', 'security_outcome'])
    assert.equal(preserve({ primary: { [k]: 'PASS' } }, { primary: { [k]: 'FAIL' } }).primary[k], 'FAIL', k);
  const conf = (extra) => ({ primary: { outcome: 'FAIL', checked_findings: ['F1', 'F2'], ...extra } });
  const failed = (fresh, was) => [...preserve(conf(fresh), conf(was)).primary.failed_findings].sort();
  assert.deepEqual(failed({ failed_findings: ['F1'] }, {}), ['F1', 'F2'], 'a refused all-failed verdict is not narrowed');
  assert.deepEqual(failed({}, { failed_findings: ['F1'] }), ['F1', 'F2'], 'a fresh all-failed verdict is not narrowed');
  assert.deepEqual(failed({}, { failed_findings: ['NEW'] }), ['F1', 'F2', 'NEW'], 'a reported regression is not dropped');
  const reopened = { revalidated_rejections: [{ finding_id: 'R1', source: 'primary', holds: false }] };
  assert.deepEqual(failed({ failed_findings: [], ...reopened }, { failed_findings: ['F1'], ...reopened }), ['F1'], 'a fix that held is not counted as failed');
  assert.equal(preserve({ primary: { outcome: 'PASS' } }, { primary: { overflow: true } }).primary.outcome, 'FAIL');
  for (const bad of ['./src/a.ts', 'src/*.ts', 'src//a.ts', 'src\\a.ts', 'C:/x'])
    assert.deepEqual(preserve({ security_rows: [{ subject: 'omissions', outcome: 'FAIL', evidence: 'e', paths: ['src/a.ts'] }] }, { security_rows: [{ subject: 'omissions', outcome: 'FAIL', evidence: 'e', paths: [bad] }] }).security_rows[0].paths, ['src/a.ts'], `a path the gate refuses is not carried: ${bad}`);
  assert.deepEqual(preserve({ security_rows: [{ subject: 'omissions', outcome: 'FAIL', evidence: 'two', paths: ['src/a.ts', 'src/b.ts'] }] }, { security_rows: [{ subject: 'omissions', outcome: 'FAIL', evidence: 'one', paths: ['src/a.ts'] }] }).security_rows[0].paths, ['src/a.ts', 'src/b.ts']);
  assert.equal(got.primary.revalidated_rejections[0].holds, false);
  assert.deepEqual(got.security_rows, [{ subject: 'omissions', outcome: 'FAIL', evidence: 'an export | looked', paths: ['src/x.ts'] }]);
  assert.deepEqual(preserve(got, old), got, 'carrying the same refusal again adds nothing');
  const dir = join(tmpdir(), `astf165-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = (v) => { const f = join(dir, 'input.json'); writeFileSync(f, v); return { files: { input: f } }; };
  assert.equal(refusedInput(input('{')), null);
  assert.equal(refusedInput(input(J({ primary: { findings: ['a defect'] } }))), null);
  assert.ok(refusedInput(input(J({ primary: { outcome: 'PASS', findings: [] } }))));
});

test('C12 a policy-2 run that leaves a check open and declares no runner is refused at init', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, quiet, { runners: [], checks: {} });
  const bare = fixture(t, { commit: true, narrativeExtra: SP.renderSection3a(SP.selectControls(CATALOG, { security_policy: 2, surfaces: [], facts: Object.fromEntries(BOOLS.map(k => [k, false])), evidence: Object.fromEntries(BOOLS.map(k => [k, 'src/orders.ts:handler'])) })) + '\n\n',
    config: { securityPolicy: 2, catalogDigest: CATALOG.digest, controlCoverage: [], securityChecks: {} } });
  const r = bare.cli('init', { dag: bare.dagFile });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /leaves a mandatory check open/);
  ok(fx.cli('init', { dag: fx.dagFile }));
});

const ALL_UNIT = { sca: { command: 'unit' }, secrets: { command: 'unit' }, sast: { command: 'unit' } };
const broken = { impl: { write: { 'src/other.txt': 'half done' } } }; // the controls' implementation is missing: their specs fail in the proof

test('C13 supervised: a control the proof does not prove is repaired by the Factory, never parked', { skip: WIN_SKIP, timeout: 1800000 }, async (t) => {
  const fx = secRun(t, broken, { runners: [], checks: ALL_UNIT });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { tick, Jd, trail } = await supervise(t, fx);
  // ASTF-126's correction asks one node's write set at a time (its brief names no NODE): only the implementation's owner can fix it
  const built = JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8'));
  for (let i = 0; i < 80 && !shipped(fx) && !Object.keys(Jd()?.blocked ?? {}).length; i++) {
    let last; try { last = fx.readState().deviations?.at(-1); } catch { last = undefined; }
    if (last) fx.behave({ ...built, unknown: last.id.endsWith('-impl') ? { write: { 'src/impl.txt': 'done' } } : {} });
    await tick();
  }
  assert.ok(shipped(fx), `the supervised run ships: ${trail()}`);
  assert.deepEqual(Jd().blocked, {});
  assert.deepEqual(fx.readState().deviations.map(d => d.id.replace(/^proof-failure-\d+-[0-9a-f]{8}-/, '')), ['api', 'impl'], 'one correction per node, no owner line');
  // ASTF-164: the failed controls are Fixed and Verified, linked to this candidate's passing evidence; the rest keeps its own outcome
  const ready = runStateEvents(fx.planFile).find(e => e.event === 'SHIP_READY');
  const of = (subject) => ready.security_outcomes.find(r => r.subject === subject);
  const control = of(`control ${fx.ids[0]}`);
  assert.deepEqual([control.outcome, control.candidate_id, control.failed_on.candidate_id !== ready.candidate_id], ['FIXED_AND_VERIFIED', ready.candidate_id, true], J(control));
  assert.match(control.evidence, /spec\/sec\.test\.mjs/);
  assert.ok(ready.security_outcomes.every(r => ['PASSED', 'FIXED_AND_VERIFIED', 'NOT_APPLICABLE'].includes(r.outcome)), J(ready.security_outcomes));
  assert.equal(of('examination test-effectiveness').outcome, 'PASSED', J(ready.security_outcomes));
});

test('C16 a mandatory verification that is missing is Not Verified and does not ship', { skip: WIN_SKIP }, (t) => {
  const skipped = specFor(['check:sca'], 'src/impl.txt') + "test('check:sast', { skip: 'tool unavailable' }, () => {});\n";
  const fx = secRun(t, quiet, { runners: ['checks'], checks: ONLY_SECRETS });
  fx.behave({ ...JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8')), 'dev-checks': { write: { [CHECK_SPEC]: skipped }, ...report({ checks: declaredChecks }) } });
  toBuilt(fx);
  ok(deviate(fx, { id: 'dev-checks', node: 'api', brief: fx.prompt('dev-checks') }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const r = refused(fx.gate('prove', {}), 'security_check_unproven');
  const sast = r.out.security_outcomes.find(x => x.subject === 'check sast');
  assert.equal(sast.outcome, 'NOT_VERIFIED', J(r.out.security_outcomes));
  assert.ok(!shipped(fx));
});

test('C15 supervised: a control correction that changes nothing parks the ticket with the evidence (ASTF-215: never a Block), never ships and never loops', { skip: WIN_SKIP, timeout: 1800000 }, async (t) => {
  const fx = secRun(t, broken, { runners: [], checks: ALL_UNIT });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail, parked } = await supervise(t, fx);
  assert.ok(await until(() => /^proof_correction_no_/.test(parked() ?? ''), 80), `parked: ${trail()}`);
  assert.deepEqual(Jd().blocked, {}, trail());
  assert.ok(!shipped(fx));
});

// ASTF-205: a mandatory scanner that cannot start never passes, and never parks the run on a bare gate refusal
const scanned = { secrets: { command: 'scan' }, sca: { notApplicable: 'no dependency' }, sast: { command: 'unit' } };
const scanRun = (t, cmd, behaviour = {}) => secRun(t, { ...quiet, ...behaviour }, { runners: [], checks: scanned, commands: { scan: { cmd, args: [] } } });
const proveRuns = (S) => (S.events ?? []).filter((e) => e.type === 'GATE' && e.gate === 'prove').length;

// a host tool is absent until the test installs it into the PATH directory the run already searches
function hostTool(t, name, cmd = name) {
  const fx = scanRun(t, cmd);
  const bin = join(fx.root, 'bin');
  mkdirSync(bin, { recursive: true });
  fx.env.PATH = `${bin}:${fx.env.PATH ?? process.env.PATH}`;
  return Object.assign(fx, { install: (body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }) });
}
const parkedOnTool = (outs) => outs.includes('proof_command_unavailable');

test('U1 supervised: a scanner missing from the host is named as the external prerequisite after bounded runs, and a normal tick after installing it ships', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = hostTool(t, 'astf205-scanner');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, tick, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => parkedOnTool(trail()), 30), `the missing tool is named: ${trail()}`);
  assert.match(trail(), /astf205-scanner/);
  const ran = proveRuns(fx.readState());
  assert.equal(ran, 3, 'bounded');
  await tick(); await tick();
  assert.equal(proveRuns(fx.readState()), ran, 'not run again on its own');
  assert.ok(!shipped(fx));
  assert.deepEqual(Jd().blocked, {});
  fx.install('exit 0');
  await tick(); // no owner intervention
  assert.ok(await until(() => shipped(fx)), `ships once the tool is there: ${trail()}`);
});

test('U4 supervised: a scanner installed afterwards that reports a finding is corrected, never left on the repeated refusal', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = hostTool(t, 'astf205-finder');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, tick, trail } = await supervise(t, fx);
  assert.ok(await until(() => parkedOnTool(trail()), 30), trail());
  fx.install('echo "not ok - a finding"; exit 1');
  fx.newRun = true; await tick(); fx.newRun = false;
  assert.ok(await until(() => (fx.readState().deviations ?? []).some((d) => d.id.startsWith('proof-failure-')), 10), `corrected: ${trail()}`);
  assert.ok(!shipped(fx));
});

test('U5 supervised: a missing tool at an ignored worktree-relative path is prepared by the Factory, proved again on a fresh run for the same candidate, and ships', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const bin = 'node_modules/.bin/astf205'; // the correction prepares the environment; the path stays ignored, so the candidate bytes do not change
  const tool = '#!/bin/sh\necho ran > node_modules/astf205-ran\nexit 0\n';
  const fx = scanRun(t, `./${bin}`, { unknown: { write: { [bin]: tool }, executable: [bin] } });
  writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'node_modules/\n', { flag: 'a' });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), `ships: ${trail()}`);
  const S = fx.readState();
  const d = S.deviations.find((x) => x.id.startsWith('proof-failure-'));
  assert.ok(d, J(S.deviations));
  assert.ok(S.review_chain.find((r) => r.kind === 'original').deviation_rows.some((r) => r.id === d.id), 'the reviewer judged the correction');
  assert.ok(existsSync(join(fx.repo, 'node_modules', 'astf205-ran')), 'the prepared tool really ran in the proof');
  assert.ok(proveRuns(S) >= 2, 'a fresh gate run followed the repair');
  assert.equal(new Set(S.proof_failures.map((r) => r.candidate_id)).size, 1, 'the same candidate, bytes unchanged');
  assert.deepEqual(Jd().blocked, {});
});

test('U8 supervised: an ignored tool the repair could not prepare still cannot start on the fresh run: parked with the blocker named, never Blocked, held', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = scanRun(t, './node_modules/.bin/astf205');
  writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'node_modules/\n', { flag: 'a' });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, tick, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => parkedOnTool(trail()), 30), trail());
  assert.match(trail(), /astf205/);
  assert.deepEqual(Jd().blocked, {});
  // history carried over from an adopted run has its own sequence numbers, on this candidate or another
  const record = fx.readState().proof_failures.at(-1);
  fx.editState((S) => S.proof_failures.unshift({ ...record, id: 'proof-failure-0-same', seq: 99999 }, { ...record, id: 'proof-failure-0-other', candidate_id: 'adopted', seq: 99998 }));
  const ran = proveRuns(fx.readState());
  await tick();
  assert.equal(JSON.parse(trail()).last.at(-1).tickets['T-1'].parked, 'proof_command_unavailable', trail());
  await tick();
  assert.equal(proveRuns(fx.readState()), ran, 'still held, never relaunched');
  assert.ok(!shipped(fx));
});

test('U7 supervised: a missing tool at an absolute path or one that escapes the worktree is a host prerequisite: the bounded runs, then parked and held, never corrected', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  for (const cmd of ['/nonexistent-astf211/scan', '../astf211-outside/scan']) {
    const fx = scanRun(t, cmd);
    ok(fx.cli('init', { dag: fx.dagFile }));
    const { until, tick, Jd, trail } = await supervise(t, fx);
    assert.ok(await until(() => parkedOnTool(trail()), 30), `${cmd}: ${trail()}`);
    assert.deepEqual([fx.readState().deviations ?? [], Jd().blocked], [[], {}], cmd);
    const ran = proveRuns(fx.readState());
    assert.equal(ran, 3, `${cmd}: the bounded runs`);
    await tick(); await tick();
    assert.equal(proveRuns(fx.readState()), ran, `${cmd}: still held, never relaunched`);
    assert.ok(!shipped(fx));
  }
});

test('U2 supervised: a scanner script the repository lacks is corrected by the Factory, proved, and judged by the independent reviewer before SHIP_READY', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = scanRun(t, './spec/tools/scan', { unknown: { write: { 'spec/tools/scan': '#!/bin/sh\nexit 0\n' }, executable: ['spec/tools/scan'] } }); // a proof correction's brief names no NODE
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, trail } = await supervise(t, fx);
  assert.ok(await until(() => shipped(fx)), `the supervised run ships: ${trail()}`);
  const S = fx.readState();
  const d = S.deviations.find((x) => x.id.startsWith('proof-failure-'));
  assert.ok(d, J(S.deviations));
  assert.ok(S.review_chain.find((r) => r.kind === 'original').deviation_rows.some((r) => r.id === d.id), 'the reviewer judged the correction');
});

test('U3 supervised: a repository scanner nothing makes runnable never ships; it is parked with the blocker named after the repair and a fresh run, never Blocked', { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const fx = scanRun(t, './spec/tools/scan');
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, Jd, trail } = await supervise(t, fx);
  assert.ok(await until(() => parkedOnTool(trail()), 40), `parked: ${trail()}`);
  assert.match(trail(), /spec\/tools\/scan/);
  assert.deepEqual(Jd().blocked, {});
  assert.ok(!shipped(fx));
});

test('U6 the retries of a command that cannot start are the reruns the supervisor launched, whatever the engine history holds', async () => {
  const key = { gate: 'prove', code: 'proof_failed', candidate_id: 'c1' };
  const broke = { name: 'scan', class: 'infrastructure', error: 'command failed to start (ENOENT)' };
  const J = { doc: {}, commit: async () => {} };
  // earlier real failures, mixed records and adopted sequence numbers on the same candidate
  const S = { config: {}, events: [{ type: 'GATE', gate: 'prove', ok: false }, { type: 'GATE', gate: 'prove', ok: false }],
    proof_failures: [{ candidate_id: 'c1', seq: 99999, failed: [{ name: 'unit', class: 'verification' }, broke] }, { candidate_id: 'c1', seq: 1, failed: [broke] }] };
  const step = (newRun = false, launched = true) => startStep(J, { deps: { newRun } }, { key: 'T-1' }, S, key, async () => (launched ? { launched: {} } : { parked: 'lock_held' }));
  assert.deepEqual(await step(false, false), { parked: 'lock_held' }, 'a rerun that did not launch is not counted');
  assert.ok((await step()).launched);
  assert.ok((await step()).launched);
  assert.equal((await step()).parked, 'proof_command_unavailable', 'three runs in all');
  assert.ok((await step(true)).launched, 'an operator run tries once more');
  assert.equal((await step()).parked, 'proof_command_unavailable');
});

test('U9 a missing worktree-relative tool is worktree-owned when the worktree is reached through a symlink; an escaping or bare path is not', { skip: WIN_SKIP }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'astf211-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'real', 'wt'), { recursive: true });
  symlinkSync(join(root, 'real'), join(root, 'link'));
  const wt = { worktree: join(root, 'link', 'wt') };
  const x = { name: 'scan', class: 'infrastructure', error: 'command failed to start (ENOENT)' };
  const owned = (cmd) => repoStart(wt, { config: { testCommands: { scan: { cmd } } } }, x);
  assert.equal(owned('./node_modules/.bin/astf211'), true, 'missing target under a symlinked worktree path');
  assert.equal(owned('../outside/scan'), false);
  assert.equal(owned(join(root, 'real', 'wt', 'x/y')), false, 'absolute');
  assert.equal(owned('astf211-scan'), false, 'bare PATH tool');
});

test('ASTF-208 supervised: a runtime correction reopens only the failed proof work and still requires actual proof', { skip: WIN_SKIP, timeout: 900000 }, async t => {
  const runner = 'node_modules/project-runner.cjs';
  const scan = { cmd: process.execPath, args: ['-e', `require('./${runner}')`] };
  const fx = secRun(t, quiet, { runners: [], checks: scanned, commands: { scan } });
  writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'node_modules/\n', { flag: 'a' });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, parked, trail } = await supervise(t, fx);
  assert.ok(await until(() => fx.readState().proof_failures?.length), trail());
  fx.editState(S => { S.events.push({ type: 'RUNTIME_HANDOVER', seq: ++S.seq, reason: 'inspect native runner diagnostics' }); });
  assert.ok(await until(() => fx.readState().deviations?.length), trail());
  assert.match(readFileSync(fx.readState().deviations.at(-1).brief, 'utf8'), /data only[\s\S]+inspect native runner diagnostics/);
  // A handover before the worker actually runs is not evidence of a change after failure.
  fx.editState(S => { S.events.push({ type: 'RUNTIME_HANDOVER', seq: ++S.seq, reason: 'prior correction' }); });
  fx.behave({ unknown: { report: { blockers: ['runner unavailable'] } } });
  assert.ok(await until(() => parked() === 'deviation_work_failed', 10), trail());
  const before = fx.readState(), failure = before.proof_failures.at(-1);
  assert.equal(before.repairs.at(-1).state, 'failed');
  assert.equal(before.deviations.length, 1);
  fx.editState(S => { S.events.push({ type: 'RUNTIME_HANDOVER', seq: ++S.seq, reason: 'restored runner access' }); });
  assert.ok(await until(() => fx.readState().deviations.length === 2, 5), trail());
  const pending = fx.readState(), next = pending.deviations.at(-1);
  assert.deepEqual(next.replaces, [before.repairs.at(-1).id]);
  assert.deepEqual(pending.repairs.at(-1).writes, before.repairs.at(-1).writes);
  assert.match(readFileSync(next.brief, 'utf8'), /runner unavailable.*restored runner access/);
  for (const d of pending.deviations) {
    const prompt = readFileSync(d.brief, 'utf8');
    assert.equal(parseWorkerReport(prompt).status, 'structured');
    assert.equal(prompt.match(/```ship-ticket-report/g).length, 1);
  }
  assert.deepEqual(pending.proof_failures, before.proof_failures);
  assert.deepEqual(pending.nodes, before.nodes);
  const tests = [{ cmd: 'check runner', result: 'pass', proof_diagnosis: { failure: failure.id, classification: 'transient_infrastructure',
    diagnosis: 'missing runner', remediation: 'installed runner and verified availability' } }];
  fx.behave({ unknown: { write: { [runner]: "require('fs').writeFileSync('node_modules/scan-ran', 'ok')" }, report: { tests } } });
  assert.ok(await until(() => shipped(fx)), trail());
  assert.ok(existsSync(join(fx.repo, 'node_modules/scan-ran')));
  assert.equal(fx.readState().local_proof.candidate_id, failure.candidate_id);
});

// ASTF-210/211: the project command starts, but its dependency is unavailable inside the process.
for (const restored of [true, false]) test(`U11 supervised: project runner installed into ignored paths, restoration evidence ${restored ? 'permits one re-proof' : 'missing holds the failure'}`, { skip: WIN_SKIP, timeout: 900000 }, async (t) => {
  const runner = 'node_modules/project-runner.cjs';
  const scan = { cmd: process.execPath, args: ['-e', `require('./${runner}')`] };
  const fx = secRun(t, quiet, { runners: [], checks: scanned, commands: { scan } });
  writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'node_modules/\n', { flag: 'a' });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const { until, parked, trail } = await supervise(t, fx);
  assert.ok(await until(() => fx.readState().deviations?.length), trail());
  const failure = fx.readState().proof_failures.at(-1);
  assert.deepEqual(failure.failed.map(x => [x.name, x.class]), [['scan', 'verification']]);
  const proof_diagnosis = { failure: failure.id, classification: 'transient_infrastructure',
    diagnosis: 'The project runner dependency was absent', remediation: 'Restored dependencies with the locked install. The runner resolves now.' };
  const tests = [{ cmd: 'node -p "require.resolve(\'./node_modules/project-runner.cjs\')"', result: restored ? 'pass' : 'fail', proof_diagnosis }];
  fx.behave({ unknown: { write: { [runner]: "require('fs').writeFileSync('node_modules/scan-ran', 'ok')" }, report: { tests } } });
  assert.ok(await until(() => shipped(fx) || parked() === 'proof_correction_no_effect'), trail());
  const S = fx.readState();
  assert.equal(S.proof_failures.length, 1);
  assert.equal(S.proof_failures[0].id, failure.id);
  assert.equal(shipped(fx), restored, trail());
  assert.equal(existsSync(join(fx.repo, 'node_modules/scan-ran')), restored);
  assert.equal(S.proof_failures[0].diagnoses?.length ?? 0, Number(restored));
  if (restored) {
    assert.equal(S.proof_failures[0].rerun.classification, 'transient_infrastructure');
    assert.equal(S.local_proof.candidate_id, failure.candidate_id);
    assert.match(readFileSync(S.deviations[0].brief, 'utf8'), /proof_diagnosis/);
  }
});

test('ASTF-210: a security correction may return just its validated declaration, never verification credit', async () => {
  const { securityRequest, recordDeclaration } = await import('./engine-security-decl.mjs');
  const signal_id = 'migration-or-rls-change@tests/run.sh';
  const S = { authority_model: 2, config: { securityPolicy: 2 }, events: [], nodes: { db: { writes: ['tests/run.sh'] } },
    security: { pending: { kind: 'unclassified', signals: [signal_id], paths: ['tests/run.sh'] } } };
  const req = securityRequest(S);
  const item = { id: 'deviation-' + req.id, writes: S.nodes.db.writes };
  S.deviations = [{ id: req.id, work: item.id, node: req.node }];
  const declaration = { classifications: [{ signal_id, reason: 'Test runner only. No production registration.', no_boundary: 'tests/run.sh' }] };
  const submit = (report, work = item) => {
    const text = ['```ship-ticket-report', J(report), '```'].join('\n');
    assert.equal(parseWorkerReport(text).status, 'unstructured', 'never a full worker report');
    recordDeclaration(S, { kind: 'repair', provider: 'codex', attempt_id: 'r1' }, work,
      J({ type: 'item.completed', item: { type: 'agent_message', text } }));
  };
  submit({ security: declaration }, { id: 'ordinary-repair' });
  submit({ security: { waive: [] } });
  submit({ security: declaration, blockers: ['unfinished'] });
  const narrative = { security: declaration, tests: [{ cmd: 'inspect imports', result: 'PASS: no registrations' }], red_seen: [], blockers: [], needs_outside_ownership: [] };
  submit({ ...narrative, blockers: ['unfinished'] });
  submit({ ...narrative, needs_outside_ownership: ['other.ts'] });
  submit({ security: { classifications: [{ signal_id }] } });
  assert.equal(S.security.declarations, undefined);
  Object.assign(S.deviations[0], { brief: 'classify.md', brief_digest: 'original' });
  const replacement = { id: 'deviation-dev-r', writes: item.writes };
  S.deviations.push({ id: 'dev-r', work: replacement.id, node: req.node, replaces: [item.id], brief: 'classify.md', brief_digest: 'different' });
  submit({ security: declaration }, replacement);
  assert.equal(S.security.declarations, undefined);
  S.deviations[1].brief_digest = 'original';
  submit({ security: declaration }, replacement);
  assert.deepEqual(S.security.declarations?.[0].classifications, declaration.classifications);
  assert.deepEqual(S.events.map(e => e.type), ['SECURITY_DECLARED']);
  S.security.declarations = [];
  submit(narrative);
  assert.deepEqual(S.security.declarations[0].classifications, declaration.classifications);
  S.security.declarations = [];
  submit({ security: declaration });
  assert.deepEqual(S.security.declarations[0].classifications, declaration.classifications);
  assert.equal(parseWorkerReport(req.brief_text).status, 'structured', 'the example gives all worker report fields');
});

test('F4 new boundary specs follow the implementation dependency and spec it reads even with database coverage first', async () => {
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const S = { authority_model: 2, config: { securityPolicy: 2, controlCoverage: ['db', 'ui'].map(node => ({
    boundary: node, control: 'VAPT-API-01', node, specs: [{ file: node + '.spec.ts', name: 'x' }]
  })) }, nodes: { db: { writes: ['db.spec.ts'] }, ui: { writes: ['ui.spec.ts'] },
    checkout: { writes: ['checkout.ts'], deps: ['db', 'ui'], reads: ['ui.spec.ts'] } }, repairs: [], deviations: [],
    security: { pending: { kind: 'add_controls', delta_pairs: ['checkout:VAPT-API-01'], boundary_paths: { checkout: 'checkout.ts' }, candidate_id: 'c1', seq: 5 } } };
  assert.equal(securityRequest(S).node, 'ui');
});

test('F5 namespaced security reports retain classifications and controls without redefining approved surfaces', async () => {
  const { declaredInputs, recordDeclaration, securityRequest } = await import('./engine-security-decl.mjs');
  const boundary = 'api:maintenance-gate', control = 'VAPT-API-01';
  const surface = { ...ADMIN, boundary_id: boundary };
  const pair = boundary + ':' + control;
  const classification = { signal_id: 'payment-or-stock-or-wallet-call@docs/platform.md', reason: 'Documentation only.' };
  const security = { surfaces: [surface], classifications: [classification],
    controls: [{ boundary, control, specs: [{ file: 'spec/new.test.mjs', name: pair }] }] };
  const wrap = security => ['```ship-ticket-report', J({ tests: [], blockers: [], needs_outside_ownership: [], red_seen: [], security }), '```'].join('\n');
  const S = { authority_model: 2, config: { securityPolicy: 2 }, nodes: { spec: { writes: ['spec'] }, impl: { writes: [ROUTE] } },
    events: [], deviations: [], repairs: [] };
  recordDeclaration(S, { kind: 'node', node: 'spec', provider: 'claude', attempt_id: 'a' }, { id: 'spec', writes: ['spec'] }, J({ result: wrap(security) }));
  assert.deepEqual(declaredInputs(S, { approved: [surface] }), { surfaces: [], classifications: [classification] });
  S.security.pending = { kind: 'add_controls', seq: 3, delta_pairs: [pair], boundary_paths: { [boundary]: ROUTE }, candidate_id: 'c' };
  assert.deepEqual(securityRequest(S).controls, [{ ...security.controls[0], node: 'spec' }]);
  for (const boundary_id of ['../bad', 'bad\nname', ['array']])
    assert.equal(parseWorkerReport(wrap({ surfaces: [{ ...surface, boundary_id }] })).status, 'unstructured');
});

test('ASTF-208: a corrected parser reconsiders only the bound classification, leaving reassessment and review owed', async t => {
  const { securityRequest, reconsiderClassification, declaredInputs } = await import('./engine-security-decl.mjs');
  const attempts = mkdtempSync(join(tmpdir(), 'classification-'));
  t.after(() => rmSync(attempts, { recursive: true, force: true }));
  const signal_id = 'payment-or-stock-or-wallet-call@docs/platform.md';
  const pending = { kind: 'unclassified', signals: [signal_id], paths: ['docs/platform.md'], seq: 19, candidate_id: 'c' };
  const S = { authority_model: 2, config: { securityPolicy: 2 }, nodes: { db: { writes: pending.paths } },
    security: { pending }, seq: 20, judgments: [{ code: 'prior' }], review_chain: [], repairs: [], deviations: [] };
  const { id, node } = securityRequest(S);
  const work = 'deviation-' + id;
  S.deviations.push({ id, node, seq: 18, work, candidate_id: 'c' });
  S.repairs.push({ id: work, deviation: id, state: 'done', writes: pending.paths });
  const attempt_id = 'att-test', out_file = join(attempts, attempt_id + '.out'), envelope_file = join(attempts, attempt_id + '.envelope.json');
  const envelope = { schema: 'ship-ticket-engine-envelope-v1', attempt_id, stdout_file: out_file, exit_code: 0,
    signal: null, spawn_error: null, ended_at: new Date(Date.now() + 10000).toISOString() };
  const a = { attempt_id, out_file, envelope_file, envelope, status: 'exited', quiesced: true, kind: 'repair',
    node: work, provider: 'codex', started_at: new Date(Date.now() - 10000).toISOString() };
  S.attempts = [a];
  S.events = [{ seq: 19, type: 'DISPATCH', node: work, attempt_id }, { seq: 20, type: 'GATE', gate: 'reassess', ok: false, code: 'reassess_unclassified' }];
  const original = structuredClone(S);
  const run = (state = S) => reconsiderClassification({ S: state, P: { attempts } });
  const refused = () => { assert.equal(run(), false); assert.deepEqual(S, original); };
  const classification = { signal_id, reason: 'Documentation only.' };
  const output = c => J({ type: 'item.completed', item: { type: 'agent_message',
    text: ['```ship-ticket-report', J({ security: { classifications: [c] } }), '```'].join('\n') } });
  writeFileSync(envelope_file, J(envelope));
  refused();
  writeFileSync(out_file, output({ ...classification, signal_id: 'other' }));
  refused();
  writeFileSync(out_file, output(classification));
  const late = new Date(Date.parse(envelope.ended_at) + 10000);
  utimesSync(out_file, late, late);
  refused();
  rmSync(out_file);
  if (POSIX) {
    const elsewhere = join(attempts, 'unbound.out');
    writeFileSync(elsewhere, output(classification));
    symlinkSync(elsewhere, out_file);
    refused();
    rmSync(out_file);
  }
  writeFileSync(out_file, output(classification));
  writeFileSync(envelope_file, J({ ...envelope, exit_code: 1 }));
  refused();
  writeFileSync(envelope_file, J(envelope));
  for (const change of [
    s => s.attempts[0].quiesced = false, s => s.events[0].attempt_id = 'other',
    s => s.repairs[0].state = 'failed', s => s.deviations[0].candidate_id = 'old',
    s => s.security.declarations = [{ id: 'decl-' + attempt_id }], s => s.security.pending.kind = 'checks',
    s => s.attempts[0].out_file = envelope_file
  ]) {
    const copy = structuredClone(S);
    change(copy);
    const before = structuredClone(copy);
    assert.equal(run(copy), false);
    assert.deepEqual(copy, before);
  }
  assert.equal(run(), true);
  assert.deepEqual(declaredInputs(S).classifications, [classification]);
  assert.deepEqual(S.events.slice(0, -1), original.events);
  assert.deepEqual(S.events.at(-1), { seq: 21, type: 'SECURITY_DECLARED', id: 'decl-' + attempt_id, source: work });
  assert.deepEqual(S.judgments, original.judgments);
  assert.deepEqual(S.review_chain, []);
  assert.equal(S.security.pending, undefined);
  assert.equal(S.security.reassessed, undefined);
  assert.equal(securityRequest(S), null);
  const spec = structuredClone(original);
  delete spec.security.pending;
  spec.events.pop();
  spec.seq = 19;
  spec.deviations[0].bound = { candidate: 'new', seq: 19 };
  spec.repairs[0].deviation = spec.deviations[0].id = 'sec-spec-demo';
  const controls = [{ boundary: 'api:demo', control: 'VAPT-WEB-01', specs: [{ file: 'tests/demo.ts', name: 'example' }] }];
  const report = { tests: [], red_seen: [{ count: 1 }], blockers: ['incomplete'], needs_outside_ownership: [], security: { controls } };
  const emit = () => writeFileSync(out_file, J({ type: 'item.completed', item: { type: 'agent_message',
    text: ['```ship-ticket-report', J(report), '```'].join('\n') } }));
  emit();
  assert.equal(run(spec), false);
  report.blockers = [];
  emit();
  // ASTF-208: route-only changes (a change, then a restore) correct no code, so the response stays current.
  const rerouted = structuredClone(spec);
  rerouted.events.push({ seq: 20, type: 'MODEL_ROUTES' }, { seq: 21, type: 'MODEL_ROUTES' });
  rerouted.seq = 21;
  const moved = structuredClone(rerouted);
  moved.events.push({ seq: 22, type: 'GATE' }, { seq: 23, type: 'MODEL_ROUTES' });
  moved.seq = 23;
  assert.equal(run(moved), false, 'any other later event still makes it stale');
  assert.equal(run(rerouted), true);
  assert.deepEqual(rerouted.security.declarations.at(-1).controls, controls);
  assert.equal(run(spec), true);
  assert.deepEqual(spec.security.declarations.at(-1).controls, controls);
  const later = structuredClone(original);
  later.security.pending = { kind: 'add_controls', seq: 24, candidate_id: 'new', delta_pairs: ['api:demo:VAPT-WEB-01'] };
  const prior = later.deviations[0];
  prior.id = later.repairs[0].deviation = securityRequest(later).id;
  prior.bound = { candidate: 'new', seq: 22 };
  later.deviations.push({ id: 'sec-classify-db-later', seq: 21, candidate_id: 'other' });
  later.attempts.push({ node: 'later' });
  report.verification_limits = ['Docker unavailable'];
  emit();
  assert.equal(run(later), false);
  later.deviations[1].candidate_id = 'new';
  report.blockers = ['unfinished'];
  emit();
  assert.equal(run(later), false);
  report.blockers = [];
  emit();
  assert.equal(run(later), true);
  assert.deepEqual(later.security.declarations.at(-1).controls, controls);
  assert.equal(later.security.reassessed, undefined);
  delete report.verification_limits;
  const omitted = structuredClone(original);
  omitted.security = { omissions: [{ paths: ['src/a'], seq: 10 }], reassessed: { candidate_id: 'c', seq: 20 } };
  omitted.deviations = [];
  const declare = securityRequest(omitted);
  omitted.deviations.push({ id: declare.id, node: declare.node, work, seq: 18, bound: { candidate: 'c', seq: 19 } });
  omitted.repairs[0].deviation = declare.id;
  report.red_seen = [];
  const surfaces = [{ path: 'src/a', boundary_id: 'screen', kind: 'rendering-sink', principals: ['staff'] }];
  report.security = { surfaces, status: 'declared', controls_status: 'pending' };
  emit();
  omitted.security.reassessed.candidate_id = 'other';
  assert.equal(run(omitted), false);
  omitted.security.reassessed.candidate_id = 'c';
  assert.equal(run(omitted), true);
  assert.deepEqual(omitted.security.declarations[0].surfaces, surfaces);
  assert.equal(omitted.security.reassessed, undefined);
  assert.equal(omitted.security.omissions[0].closed, undefined);
  assert.equal(spec.gates, undefined);
  assert.equal(run(spec), false);
  assert.equal(run(), false);
});

test('ASTF-208: a completed self-subject separation recovers only its missed surface declaration, never proof', async t => {
  const { reconsiderClassification, declaredInputs, selfSubjectSurfaces } = await import('./engine-security-decl.mjs');
  const { sha } = await import('./engine-io.mjs');
  const attempts = mkdtempSync(join(tmpdir(), 'self-subject-surface-'));
  t.after(() => rmSync(attempts, { recursive: true, force: true }));
  const probe = 'tests/runner.test.mjs', harness = 'tests/run.sh';
  const surface = { boundary_id: 'exec', kind: 'external-input-operation', path: probe, principals: ['service'] };
  const id = `sec-red-11-sep-${sha('before').slice(-12)}`, work = 'deviation-' + id;
  const attempt_id = 'att-sep', out_file = join(attempts, attempt_id + '.out'), envelope_file = join(attempts, attempt_id + '.envelope.json');
  const envelope = { schema: 'ship-ticket-engine-envelope-v1', attempt_id, stdout_file: out_file, exit_code: 0,
    signal: null, spawn_error: null, ended_at: new Date(Date.now() + 10000).toISOString() };
  const S = { run_id: 'run', authority_model: 2, security_applicability: 1, security_checks: 1, policy_version: 2,
    config: { securityPolicy: 2, controlCoverage: [] }, authority: { trusted: [] }, judgments: [], review_chain: [], gates: {},
    nodes: { red: { id: 'red', deps: [], writes: ['tests'] }, impl: { id: 'impl', deps: ['red'], writes: ['src'] } },
    deviations: [
      { id: 'add', seq: 11, work: 'implementation', actor: 'factory', authorized_by: 'factory:supervisor', reason: 'add controls', node: 'red',
        controls: [{ boundary: 'exec', control: 'VAPT-API-01', node: 'red', specs: [{ file: probe, name: 'exec:VAPT-API-01' }] }] },
      { id, seq: 18, node: 'red', actor: 'factory', work, candidate_id: 'before', bound: { candidate: 'c', seq: 19 } }],
    repairs: [{ id: 'implementation', state: 'pending', kind: 'deviation', old_candidate: 'c' },
      { id: work, deviation: id, state: 'done', kind: 'deviation', writes: ['tests'], changed: [probe, harness] }],
    security: { declarations: [{ id: 'decl', seq: 14, surfaces: [surface], classifications: [] }] }, seq: 21,
    attempts: [{ attempt_id, out_file, envelope_file, envelope, status: 'exited', quiesced: true, kind: 'repair', node: work,
      provider: 'codex', started_at: new Date(Date.now() - 10000).toISOString(), allowed: ['tests'] },
    { attempt_id: 'att-red', kind: 'gate-red', node: 'red', status: 'exited', quiesced: true }],
    events: [{ seq: 19, type: 'DISPATCH', node: work, attempt_id },
      { seq: 21, type: 'GATE', gate: 'red', ok: false, code: 'red_overlay_implementation' }] };
  const fenced = (lang, v) => ['```' + lang, J(v), '```'].join('\n');
  const report = { tests: [], blockers: [], needs_outside_ownership: [], red_seen: [] };
  const fixed = { ...surface, path: harness };
  // the shape a real worker answered with: the declaration beside, not inside, the four-key report
  const emit = (surfaces, extra = {}) => writeFileSync(out_file, J({ type: 'item.completed', item: { type: 'agent_message',
    text: ['`security.surfaces`:', fenced('json', surfaces), '', fenced('ship-ticket-report', { ...report, ...extra })].join('\n') } }));
  const run = state => reconsiderClassification({ S: state, P: { attempts } });
  const refused = (label, change = () => {}) => {
    const copy = structuredClone(S);
    change(copy);
    const before = structuredClone(copy);
    assert.equal(run(copy), false, label);
    assert.deepEqual(copy, before, label);
  };
  writeFileSync(envelope_file, J(envelope));
  assert.deepEqual(selfSubjectSurfaces(S), [surface]);

  for (const [label, surfaces, extra] of [
    ['another boundary', [{ ...fixed, boundary_id: 'other' }]],
    ['another kind', [{ ...fixed, kind: 'rendering-sink' }]],
    ['other principals', [{ ...fixed, principals: ['staff'] }]],
    ['still the pinned spec', [surface]],
    ['implementation path', [{ ...fixed, path: 'src/run.sh' }]],
    ['an extra boundary', [fixed, { ...fixed, boundary_id: 'extra' }]],
    ['classification authority', [fixed], { security: { classifications: [{ signal_id: 'x@tests/run.sh', reason: 'none' }] } }],
    ['control authority', [fixed], { security: { controls: [{ boundary: 'exec', control: 'VAPT-API-02', specs: [{ file: probe, name: 'x' }] }] } }],
    ['unfinished work', [fixed], { blockers: ['incomplete'] }],
    ['unauthorized path request', [fixed], { needs_outside_ownership: ['src/run.sh'] }],
  ]) {
    emit(surfaces, extra);
    refused(label);
  }

  emit([fixed]);
  for (const [label, change] of [
    ['not a separation', s => { s.deviations[1].id = s.repairs[1].deviation = 'sec-red-11-other'; }],
    ['another addendum', s => { s.deviations[1].id = s.repairs[1].deviation = id.replace('-11-', '-12-'); }],
    ['not the Factory', s => { s.deviations[1].actor = 'engine'; }],
    ['unbound dispatch', s => { s.deviations[1].bound.seq = 20; }],
    ['another attempt', s => { s.events[0].attempt_id = 'att-other'; }],
    ['failed repair', s => { s.repairs[1].state = 'failed'; }],
    ['not quiesced', s => { s.attempts[0].quiesced = false; }],
    ['later worker attempt', s => { s.attempts.push({ attempt_id: 'att-next', kind: 'node', node: 'impl', status: 'exited', quiesced: true }); }],
  ]) refused(label, change);
  for (const change of [{ exit_code: 1 }, { attempt_id: 'att-other' }, { stdout_file: envelope_file }]) {
    writeFileSync(envelope_file, J({ ...envelope, ...change }));
    refused('mismatched envelope ' + J(change));
  }
  writeFileSync(envelope_file, J(envelope));

  const extended = structuredClone(S);
  const replacement = extended.deviations[1];
  extended.deviations.splice(1, 0, { id, actor: 'factory', node: 'red', work: 'initial', seq: 16 });
  replacement.id = extended.repairs[1].deviation = 'dev-red-extended';
  replacement.replaces = ['initial'];
  assert.equal(run(extended), true);
  assert.deepEqual(declaredInputs(extended), { surfaces: [fixed], classifications: [] });
  assert.deepEqual(extended.gates, S.gates);

  const original = structuredClone(S);
  assert.equal(run(S), true);
  assert.deepEqual(selfSubjectSurfaces(S), []);
  assert.deepEqual(declaredInputs(S), { surfaces: [fixed], classifications: [] });
  assert.deepEqual(S.security.declarations[0], original.security.declarations[0]);
  const added = S.security.declarations.at(-1);
  assert.deepEqual([added.surfaces, added.classifications, added.controls, added.checks], [[fixed], [], [], undefined]);
  assert.deepEqual(S.events, [...original.events, { seq: 22, type: 'SECURITY_DECLARED', id: 'decl-' + attempt_id, source: work }]);
  for (const k of ['judgments', 'review_chain', 'gates', 'repairs', 'deviations']) assert.deepEqual(S[k], original[k], k);
  assert.equal(S.security.reassessed, undefined);
});

test('ASTF-208 rejected docs citation needs fresh code evidence and a valid claim supersedes plain classification', async () => {
  const { securityRequest, surfaceClaims, declaredInputs } = await import('./engine-security-decl.mjs');
  const signal_id = 'migration-or-rls-change@docs/product.md';
  const pending = { kind: 'unclassified', signals: [signal_id], paths: ['docs/product.md'], seq: 19, candidate_id: 'c' };
  const S = { authority_model: 2, security_applicability: 1, config: { securityPolicy: 2 }, nodes: { a: { writes: pending.paths } },
    security: { pending, declarations: [] }, repairs: [], deviations: [] };
  const add = c => S.security.declarations.push({ id: 'd' + S.security.declarations.length, surfaces: [], classifications: [{ signal_id, reason: 'registration checked', ...c }] });
  const selected = () => declaredInputs(S, surfaceClaims(S, { read: () => 'bytes', cited: p => p === 'src/a.ts' })).classifications[0];
  add({});
  const first = securityRequest(S);
  add({ no_boundary: 'docs/product.md' });
  assert.equal(selected().no_boundary, undefined);
  const correction = securityRequest(S);
  assert.notEqual(correction.id, first.id);
  assert.match(correction.brief_text, /docs-only/);
  add({ no_boundary: 'docs/product.md' });
  selected();
  assert.equal(securityRequest(S).id, correction.id);
  add({ no_boundary: 'src/a.ts' });
  assert.equal(selected().no_boundary, 'src/a.ts');
});

test('ASTF-208 security classification returns matching vocabulary errors without looping over invented keys', async () => {
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const id = 'env-or-secret-reference@tests/a.ts';
  const pending = { kind: 'unclassified', signals: [id], paths: ['tests/a.ts'], seq: 8, candidate_id: 'c' };
  const S = { authority_model: 2, security_applicability: 1, config: { securityPolicy: 2 }, nodes: { a: { writes: pending.paths } },
    security: { pending, dropped: [] }, repairs: [], deviations: [] };
  const first = securityRequest(S);
  const err = { type: 'classification', id, code: 'fact_out_of_vocabulary', reasons: ['unknown fact environment_use'] };
  S.security.dropped.push({ ...err, id: 'other', reasons: ['unrelated'] });
  assert.equal(securityRequest(S).id, first.id);
  S.security.dropped.push(err);
  const corrected = securityRequest(S);
  assert.notEqual(corrected.id, first.id);
  assert.match(corrected.brief_text, /unknown fact environment_use/);
  assert.doesNotMatch(corrected.brief_text, /unrelated/);
  S.security.dropped.push({ ...err, reasons: ['unknown fact another_key'] });
  assert.equal(securityRequest(S).id, corrected.id);
});

test('ASTF-208 plain rejection feedback directs the worker to cited evidence, never rewording', async () => {
  const { securityRequest, declaredInputs } = await import('./engine-security-decl.mjs');
  const signal_id = 'payment-or-stock-or-wallet-call@docs/a.md';
  const pending = { kind: 'unclassified', signals: [signal_id], paths: ['docs/a.md'], seq: 8, candidate_id: 'c' };
  const S = { authority_model: 2, security_applicability: 1, config: { securityPolicy: 2 }, nodes: { a: { writes: pending.paths } },
    security: { pending, rejected: [signal_id], declarations: [{ id: 'd', surfaces: [], classifications: [{ signal_id, reason: 'prose' }] }] },
    review_chain: [{ security_rows: [{ subject: 'classification:' + signal_id, outcome: 'FAIL', evidence: 'registration not verified' }] }],
    repairs: [], deviations: [] };
  assert.deepEqual(declaredInputs(S).classifications, []);
  const req = securityRequest(S);
  assert.match(req.brief_text, /registration not verified/);
  assert.match(req.brief_text, /plain classification remains rejected/);
  S.security.declarations[0].classifications[0].reason = 'changed prose';
  assert.equal(securityRequest(S).id, req.id);
  assert.deepEqual(declaredInputs(S).classifications, []);
});

test('ASTF-208 an interrupted security spec correction distinguishes baseline RED from candidate tests', async () => {
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const S = { authority_model: 2, config: { securityPolicy: 2 }, nodes: { ui: { writes: ['src/a'] } },
    security: { pending: { kind: 'add_controls', delta_pairs: ['storefront:review-modal-product-name:VAPT-WEB-01'], boundary_paths: { ui: 'src/a' }, seq: 3 } },
    repairs: [], deviations: [], events: [] };
  const req = securityRequest(S);
  assert.match(req.brief_text, /pinned base/);
  S.deviations.push({ id: req.id, node: 'ui', work: 'prior', seq: 4 });
  S.repairs.push({ id: 'prior', state: 'failed', unsuccessful: true });
  S.events.push({ type: 'DISPATCH', seq: 5, node: 'prior' });
  assert.equal(securityRequest(S), null);
  S.events.push({ type: 'RUNTIME_HANDOVER', seq: 6 });
  const replacement = securityRequest(S);
  assert.deepEqual(replacement.replaces, ['prior']);
  assert.notEqual(replacement.id, req.id);
  assert.ok(replacement.id.length <= 64);
  assert.equal(replacement.node, req.node);
  assert.equal(replacement.controls, undefined);
});

test('ASTF-208 classification receives only a later host diagnosis without changing ownership or credit', async () => {
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const pending = { kind: 'unclassified', signals: ['migration-or-rls-change@a.test.js'], paths: ['a.test.js'], seq: 10 };
  const S = { authority_model: 2, config: { securityPolicy: 2 }, nodes: { spec: { writes: pending.paths } },
    security: { pending, declarations: [] }, events: [{ seq: 9, type: 'RUNTIME_HANDOVER', reason: 'obsolete' }] };
  const first = securityRequest(S);
  S.events.push({ seq: 11, type: 'RUNTIME_HANDOVER', reason: 'unconditional failures' });
  const req = securityRequest(S);
  assert.equal(req.id, first.id);
  assert.equal(req.node, 'spec');
  assert.doesNotMatch(req.brief_text, /obsolete/);
  assert.match(req.brief_text, /unconditional failures/);
  assert.match(req.brief_text, /genuine behavioral probes/);
  assert.deepEqual(S.security, { pending, declarations: [] });
});

test('ASTF-208 failed security check authoring resumes after handover without crediting host-only execution', async () => {
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const S = { authority_model: 2, config: { securityPolicy: 2, testCommands: { test: { format: 'tap' } } }, nodes: { spec: {} },
    security: { pending: { kind: 'checks', categories: ['sca', 'sast'], seq: 3 } }, repairs: [], deviations: [], events: [] };
  const req = securityRequest(S);
  S.deviations.push({ id: req.id, node: 'spec', work: 'prior', seq: 4 });
  S.repairs.push({ id: 'prior', state: 'failed', unsuccessful: true, reason: 'Docker denied' });
  S.events.push({ type: 'DISPATCH', seq: 5, node: 'prior' });
  assert.equal(securityRequest(S), null);
  S.events.push({ type: 'RUNTIME_HANDOVER', seq: 6, reason: 'host available' });
  const next = securityRequest(S);
  assert.deepEqual(next.replaces, ['prior']);
  assert.match(next.brief_text, /Docker denied.*host available/);
  assert.notEqual(next.id, req.id);
  assert.deepEqual(S.security.pending.categories, ['sca', 'sast']);
  S.repairs[0].deviation_request = { paths: ['outside'] };
  assert.equal(securityRequest(S), null);
});

test('ASTF-208 route misplaced controls through indirect implementation dependencies and restore prior RED first', async () => {
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const S = { authority_model: 2, config: { securityPolicy: 2, controlCoverage: [{ node: 'ui' }, { node: 'api' }] },
    nodes: { ui: { deps: [], writes: ['ui.test'] }, api: { deps: [], writes: ['api.test'] }, mid: { deps: ['api'] }, edge: { deps: ['mid'], writes: ['gateway'] } },
    security: { pending: { kind: 'add_controls', delta_pairs: ['edge:a:VAPT-WEB-01'], boundary_paths: { 'edge:a': 'gateway' }, seq: 8 },
      declarations: [{ id: 'd', node: 'ui', seq: 5, surfaces: [{ boundary_id: 'edge:a', path: 'gateway' }],
        controls: [{ boundary: 'edge:a', control: 'VAPT-WEB-01', specs: [{ file: 'ui.test', name: 'x' }] }] }] },
    repairs: [], deviations: [], events: [] };
  const original = securityRequest(S);
  assert.equal(original.node, 'api');
  S.deviations.push({ id: original.id, node: 'ui', seq: 4 });
  S.gates = { red_invalid: { ui: { seq: 6, changed: ['ui.test'], evidence: { seq: 2, spec_digests: { 'ui.test': 'expected' } }, rerun: { code: 'red_helper_dependency' } } } };
  const restore = securityRequest(S);
  assert.equal(restore.node, 'ui');
  assert.match(restore.brief_text, /expected/);
  S.gates.red_invalid.ui.rerun.code = 'unsupported_output';
  S.events.push({ type: 'RUNTIME_HANDOVER', seq: 9, reason: 'Type error' });
  const compile = securityRequest(S);
  assert.match(compile.brief_text, /Type error/);
  assert.match(compile.brief_text, /Preserve all tests/);
  S.gates.red_invalid.ui.base_moved = true;
  assert.notEqual(securityRequest(S)?.id, compile.id);
  delete S.gates.red_invalid.ui;
  const next = securityRequest(S);
  assert.notEqual(next.id, original.id);
  assert.equal(next.node, 'api');
  assert.equal(next.controls, undefined);
  S.security.declarations.push({ node: 'api', controls: [{ boundary: 'edge:a', control: 'VAPT-WEB-01', specs: [{ file: 'api.test', name: 'x' }] }] });
  assert.equal(securityRequest(S).controls[0].node, 'api');
});

test('ASTF-208 failed classification can resume with worker role clarified, independent review still owed', async () => {
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const S = { authority_model: 2, config: { securityPolicy: 2 }, nodes: { spec: { writes: ['a'] } },
    security: { pending: { kind: 'unclassified', signals: ['new-route@a'], paths: ['a'], seq: 1 } }, events: [], deviations: [], repairs: [] };
  const req = securityRequest(S);
  S.deviations.push({ id: req.id, node: 'spec', work: 'prior', seq: 2 });
  S.repairs.push({ id: 'prior', state: 'failed', unsuccessful: true, reason: 'review needed' });
  S.events.push({ type: 'DISPATCH', seq: 3, node: 'prior' });
  assert.equal(securityRequest(S), null);
  S.events.push({ type: 'RUNTIME_HANDOVER', seq: 4, reason: 'clarified roles' });
  const next = securityRequest(S);
  assert.deepEqual(next.replaces, ['prior']);
  assert.match(next.brief_text, /Factory obtains independent review/);
  assert.match(next.brief_text, /review needed/);
  assert.equal(S.security.pending.kind, 'unclassified');
});

test('ASTF-208 resumed spec author receives prior failure without assuming implementation duties', async () => {
  const { securityRequest } = await import('./engine-security-decl.mjs');
  const S = { authority_model: 2, config: { securityPolicy: 2, controlCoverage: [{ node: 'api' }] },
    nodes: { api: { writes: ['spec'] }, impl: { writes: ['src'] } }, repairs: [], deviations: [],
    security: { pending: { kind: 'add_controls', delta_pairs: ['admin:VAPT-API-01'], boundary_paths: { admin: 'src/admin.ts' }, seq: 2 } } };
  S.deviations.push({ id: securityRequest(S).id, node: 'api', work: 'failed-specs', seq: 3 });
  S.repairs.push({ id: 'failed-specs', state: 'failed', unsuccessful: true, reason: 'candidate assertion' });
  S.events = [{ type: 'DISPATCH', node: 'failed-specs', seq: 4 }, { type: 'RUNTIME_HANDOVER', seq: 5, reason: 'preserve assertions' }];
  const req = securityRequest(S);
  assert.deepEqual(req.replaces, ['failed-specs']);
  assert.match(req.brief_text, /candidate assertion.*preserve assertions/);
  assert.match(req.brief_text, /Record failing assertions/);
  assert.match(req.brief_text, /Do NOT implement/);
});

// ------------------------------------------------------------------ I1: an explicitly marked existing invariant check

const existingRun = (t, existing, mixed = false) => {
  const fx = secRun(t, {}, { pinned: true, existing, mixed, baseFiles: { 'src/orders.ts': 'export const orders = 1;\n' }, specFile: 'src/orders.ts' });
  withOrigin(fx).feature();
  return fx;
};

test('I1 a spec the approved plan marks `existing` is accepted at RED as a passing check of unchanged base behaviour', { skip: WIN_SKIP }, (t) => {
  const fx = existingRun(t, true);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  const red = fx.readState().gates.red.api;
  assert.deepEqual(red.baseline_passes.map(x => [x.subject_id, x.path]).sort(), fx.ids.map(id => [id, 'src/orders.ts']).sort());
});

test('I1 the accepted passing check goes stale when its subject changes after RED', { skip: WIN_SKIP }, (t) => {
  const fx = existingRun(t, true);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  writeFileSync(join(fx.repo, 'src/orders.ts'), 'export const orders = 2;\n');
  fx.cli('drive');
  const S = fx.readState();
  assert.ok(S.gates.red_invalid?.api, 'RED evidence of the changed subject is dropped: ' + J(Object.keys(S.gates)));
});

test('I1 with no `existing` mark a spec that passes on the base stays refused: failing-first is the default, never inferred from an unchanged path', { skip: WIN_SKIP }, (t) => {
  const fx = existingRun(t, undefined);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  refused(fx.gate('red', { node: 'api', command: 'unit' }), 'spec_not_failing');
});

test('I1 a marked subject that already differs from the base is no unchanged behaviour: the passing check is refused', { skip: WIN_SKIP }, (t) => {
  const fx = existingRun(t, true);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  writeFileSync(join(fx.repo, 'src/orders.ts'), 'export const orders = 2;\n');
  refused(fx.gate('red', { node: 'api', command: 'unit' }), 'spec_not_failing');
});

test('I1 a malformed mark is refused at init', { skip: WIN_SKIP }, (t) => {
  const fx = existingRun(t, 'unrelated-file');
  const r = fx.cli('init', { dag: fx.dagFile });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr + r.stdout, /specs must be a non-empty/);
});

test('I1 an existing check cannot excuse a passing new spec in the same pair', { skip: WIN_SKIP }, t => {
  const fx = existingRun(t, true, true);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const r = fx.gate('red', { node: 'api', command: 'unit' });
  refused(r, 'spec_not_failing');
  assert.match(r.stdout, /new behaviour/);
});
