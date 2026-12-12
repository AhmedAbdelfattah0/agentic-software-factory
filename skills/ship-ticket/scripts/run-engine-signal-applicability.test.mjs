/**
 * ASTF-199 (BRD 4.2, 4.4, 7.1, 7.4, 14.2-14.4, 14.9, 21.5): a path or line signal asks for an investigation; it is not by itself a
 * security surface. A synthetic API monorepo: a body-parser update with two ordinary tests under apps/api/. The approved plan holds
 * the one real boundary (the server that uses the parser) and its controls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { POSIX, fixture, passReview, primaryReview, runStateEvents, waitUntil } from './engine-test-fixture.mjs';
import * as SP from './security-plan.mjs';
import { parseWorkerReport } from './worker-report.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment (known limit N7)';
const J = JSON.stringify;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const refused = (r, code) => { assert.equal(r.status, 2, `want ${code}: ${r.stdout}${r.stderr}`); assert.equal(r.out?.code, code, r.stdout + r.stderr); return r; };

const CATALOG = SP.loadCatalog();
const BOOLS = Object.entries(CATALOG.catalog.fact_vocabulary).filter(([, v]) => v.type === 'bool').map(([k]) => k);
const SEC_SPEC = 'spec/sec.test.mjs';
const SERVER = 'apps/api/src/server.js';
const TESTS = ['apps/api/test/parser.test.js', 'apps/api/test/limits.test.js'];
// the manifest sits under apps/api/ too, so its path also raises new-route
const CLAIMED = [...TESTS, 'apps/api/package.json'];
const SIGNALS = CLAIMED.map(p => `new-route@${p}`).sort();
const SERVER_CODE = "import { parse } from '../../../packages/body-parser/index.js';\nexport function handler(body) { return parse(body); }\n";
// the stand-in dependency: the base version has no body limit (the advisory), the update adds it
const DEP = 'packages/body-parser/index.js';
const parser = (limit) => `export function parse(body) {\n${limit ? '  if (body.length > 64) return 413;\n' : ''}  try { JSON.parse(body); return 200; } catch { return 400; }\n}\n`;
const TEST_CODE = "import { handler } from '../src/server.js';\nexport const parses = () => handler;\n";
const claim = (path) => ({ signal_id: `new-route@${path}`, reason: 'a test: nothing imports or registers it; the server file is the only parsing entry', no_boundary: `${SERVER}:handler` });
const CLAIMS = CLAIMED.map(claim);
// SCRUM-156: the builder cited registration and deployment checks in a reason longer than 512 characters.
// A1 requires the independent reviewer to judge the digest of that entire claim.
CLAIMS[0].reason += ' Checked import sites and production registration for the test launcher.'.repeat(10);
const depClaim = { signal_id: 'new-dependency@apps/api/package.json', reason: 'body-parser patch release; the parsing boundary is the approved surface' };
const tap = (file) => ({ cmd: process.execPath, args: ['--test', '--test-reporter=tap', file], format: 'tap' });
// each control drives the real parsing boundary (oversized and malformed bodies) on the updated dependency
const specFor = (ids) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport { handler } from '../${SERVER}';\n`
  + `for (const id of ${J(ids)}) test(id, () => {\n  assert.deepEqual([handler('x'.repeat(65)), handler('{'), handler('{}')], [413, 400, 200]);\n`
  + `  assert.match(fs.readFileSync('apps/api/package.json', 'utf8'), /1\\.20\\.3/);\n});\n`;
const pkg = (v) => J({ name: 'api', dependencies: { 'body-parser': v } }) + '\n';
const build = (classifications, extra = {}) => ({ write: { 'apps/api/package.json': pkg('1.20.3'), [DEP]: parser(true), [TESTS[0]]: TEST_CODE, [TESTS[1]]: TEST_CODE, ...extra },
  ...(classifications ? { report: { security: { classifications } } } : {}) });

function apiRun(t, behaviour, { config = {} } = {}) {
  const sel = SP.selectControls(CATALOG, { security_policy: 2, surfaces: [{ boundary_id: 'api-body', kind: 'server-input', path: SERVER, principals: ['service'] }],
    facts: Object.fromEntries(BOOLS.map(k => [k, false])), evidence: Object.fromEntries(BOOLS.map(k => [k, `${SERVER}:handler`])) });
  assert.equal(sel.ok, true, J(sel));
  const cov = sel.pairs.map(p => ({ boundary: p.boundary_id, control: p.control_id, node: 'spec', specs: [{ file: SEC_SPEC, name: p.pair_id }] }));
  const ids = sel.pairs.map(p => p.pair_id);
  const fx = fixture(t, { commit: true, narrativeExtra: SP.renderSection3a(sel) + '\n\n',
    config: { width: 1, testCommands: { unit: tap(SEC_SPEC) }, securityPolicy: 2, catalogDigest: CATALOG.digest, controlCoverage: cov,
      modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' }, ...config },
    nodes: [{ id: 'spec', writes: ['spec'], redSpecs: cov.flatMap(c => c.specs) }, { id: 'impl', deps: ['spec'], writes: ['apps', 'packages'] }],
    behaviour: { spec: { write: { [SEC_SPEC]: specFor(ids) } },
      ...behaviour } });
  for (const [p, text] of [[SERVER, SERVER_CODE], [DEP, parser(false)], ['apps/api/package.json', pkg('1.20.0')]]) {
    spawnSync('mkdir', ['-p', join(fx.repo, p, '..')]);
    writeFileSync(join(fx.repo, p), text);
  }
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'base').status, 0);
  return Object.assign(fx, { ids });
}
function toBuilt(fx) {
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'spec', command: 'unit' }));
  ok(fx.cli('drive'));
}
const rows = (ids) => [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'apps/api/package.json' }, ...ids.map(id => ({ subject_id: id, outcome: 'PASS', evidence: SEC_SPEC }))];
const subjectOf = (S, id) => { const c = S.security?.reassessed?.declared?.claims?.find(x => x.signal_id === id);
  return `classification:${id}${c ? `#${createHash('sha256').update(J([c.signal_id, c.reason, c.no_boundary])).digest('hex').slice(0, 12)}` : ''}`; };
const secRows = (fx, ids, outcome = 'PASS') => [...ids.map(id => ({ subject: subjectOf(fx.readState(), id), outcome, evidence: 'read the file and searched for imports and registration' })),
  { subject: 'omissions', outcome: 'PASS', evidence: 'examined every changed path for an undeclared boundary' }];
const review = (fx, over) => { const c = fx.candidate(); return { ...passReview('rx-1', c, { primary: primaryReview(c, { rule_rows: rows(fx.ids) }) }), ...over }; };

test('A1 a dependency update with ordinary tests under apps/api/ reaches SHIP_READY on its approved controls only: no invented surface, no extra spec, no owner', { skip: WIN_SKIP }, (t) => {
  const fx = apiRun(t, { impl: build([...CLAIMS, depClaim]) });
  toBuilt(fx);
  const re = fx.gate('reassess', {});
  ok(re);
  assert.equal(re.out.outcome, 'UNCHANGED');
  assert.equal(fx.readState().security.reassessed.declared.claims.find(c => c.signal_id === CLAIMS[0].signal_id)?.reason, CLAIMS[0].reason, 'reassessment preserves the entire rationale');
  const used = [depClaim.signal_id, ...SIGNALS];
  // the claims are not conclusive: the review must judge each one, as claimed (a verdict naming another claim is refused)
  refused(fx.gate('review', review(fx, { security_rows: secRows(fx, [depClaim.signal_id]).concat(SIGNALS.map(id => ({ subject: `classification:${id}#000000000000`, outcome: 'PASS', evidence: 'x' }))) })), 'security_rows_missing');
  refused(fx.gate('review', review(fx, { security_rows: secRows(fx, [depClaim.signal_id]) })), 'security_rows_missing');
  ok(fx.gate('review', review(fx, { security_rows: secRows(fx, used) })));
  ok(fx.gate('ship-ready', {}));
  const S = fx.readState();
  const { signal_id, reason, no_boundary } = CLAIMS[0];
  const digest = createHash('sha256').update(J([signal_id, reason, no_boundary])).digest('hex').slice(0, 12);
  assert.ok(S.review_chain.at(-1).security_rows.some(row => row.subject === `classification:${signal_id}#${digest}`), 'accepted verdict binds the original full claim');
  assert.deepEqual(S.local_proof.spec_results.filter(r => r.status === 'pass').map(r => r.name).sort(), [...fx.ids].sort(), 'exactly the approved parsing-boundary controls');
  assert.deepEqual(S.security.reassessed.declared.surfaces, []);
  writeFileSync(join(fx.repo, DEP), parser(false));
  assert.notEqual(spawnSync(process.execPath, ['--test', SEC_SPEC], { cwd: fx.repo, env: { ...process.env, NODE_TEST_CONTEXT: undefined } }).status, 0, 'the controls fail on the vulnerable dependency');
  assert.equal(S.review_chain.at(-1).security_rows.filter(r => /^classification:new-route@.*#[0-9a-f]{12}$/.test(r.subject)).length, SIGNALS.length, 'the verdicts name the claims judged');
  assert.ok(!runStateEvents(fx.planFile).some(e => e.event === 'SECURITY_ADDENDUM'));
});

test('A2 [S203] a reason alone, a missing citation or a docs citation never closes a surface signal', { skip: WIN_SKIP }, (t) => {
  for (const bad of [{ no_boundary: undefined }, { no_boundary: 'apps/api/src/gone.js' }, { no_boundary: `${SERVER}:notThere` }, { no_boundary: 'README.md' }]) {
    const claims = CLAIMS.map(c => JSON.parse(J({ ...c, ...bad })));
    const fx = apiRun(t, { impl: build([...claims, depClaim]) });
    toBuilt(fx);
    const r = refused(fx.gate('reassess', {}), 'reassess_unclassified');
    assert.deepEqual([...r.out.unclassified].sort(), SIGNALS, J(bad));
  }
  const wrap = (c) => parseWorkerReport('```ship-ticket-report\n' + J({ tests: [], red_seen: [], blockers: [], needs_outside_ownership: [], security: { classifications: [c] } }) + '\n```');
  assert.match(wrap({ signal_id: 'new-route@a.js', no_boundary: 'a.js', facts: {} }).failure, /^security_invalid/, 'a claim needs a reason');
});

test('A3 [S204] a claim the reviewer rejects reopens the signal and the file then needs a surface', { skip: WIN_SKIP }, (t) => {
  const fx = apiRun(t, { impl: build([...CLAIMS, depClaim]), fix: { write: { [TESTS[1]]: `${TEST_CODE}// looked again\n` }, report: { security: { classifications: CLAIMS } } } });
  toBuilt(fx);
  ok(fx.gate('reassess', {}));
  const c = fx.candidate();
  const fail = { ...review(fx, { security_rows: secRows(fx, [depClaim.signal_id, SIGNALS[0], SIGNALS[2]]).concat(secRows(fx, [SIGNALS[1]], 'FAIL')[0]) }), repair_prompt_file: fx.prompt('fix') };
  refused(fx.gate('review', fail), 'security_rows_unbacked');
  fail.primary = primaryReview(c, { outcome: 'FAIL', rule_rows: rows(fx.ids), findings: [{ id: 'F1', severity: 'major', path: 'apps/api/test/limits.test.js' }],
    acceptance_criteria: [{ criterion: 'AC1', outcome: 'FAIL', evidence: 'the helper is registered by the server' }] });
  fail.reconciliation = { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', evidence: 'a real boundary', distinct: true }] };
  ok(fx.gate('review', fail));
  refused(fx.gate('ship-ready', {}), 'security_unjudged');
  ok(fx.cli('drive'));
  const again = refused(fx.gate('reassess', {}), 'reassess_unclassified');
  assert.deepEqual(again.out.unclassified, [SIGNALS[1]], 'declaring the same claim again does not close it');
  // new evidence is a new claim: it closes the signal and is judged anew
  const file = join(fx.root, 'dev.json');
  fx.behave({ fresh: { write: { 'apps/web/note.txt': 'x' }, report: { security: { classifications: [{ ...claim(TESTS[1]), reason: 'the registration was removed; nothing imports it now' }] } } } });
  writeFileSync(file, J({ id: 'dev-fresh', node: 'impl', brief: fx.prompt('fresh'), objective: fx.readState().plan_digest, authorized_by: 'factory', reason: 'new evidence' }));
  ok(fx.cli('deviate', { input: file }));
  ok(fx.cli('drive'));
  const re = fx.gate('reassess', {});
  assert.ok(!re.out.unclassified?.includes(SIGNALS[1]), re.stdout);
});

test('A4 [S202] a claim holds only for the bytes it was made on: a later real route in that file reopens it', { skip: WIN_SKIP }, (t) => {
  const fx = apiRun(t, { impl: build([...CLAIMS, depClaim]) });
  toBuilt(fx);
  ok(fx.gate('reassess', {}));
  writeFileSync(join(fx.repo, TESTS[0]), `${TEST_CODE}export function mount(app) { app.post('/admin', (q, s) => s.end()); }\n`);
  const r = refused(fx.gate('reassess', {}), 'reassess_unclassified');
  assert.deepEqual(r.out.unclassified, [`new-route@${TESTS[0]}`]);
});

test('A5 the plan may claim a written file is no boundary; without a claim format 3 still lists it', () => {
  const files = CLAIMED;
  assert.deepEqual(SP.inventoryGaps({ files }).map(g => g.path), [...CLAIMED].sort());
  assert.deepEqual(SP.inventoryGaps({ files, notSurfaces: SIGNALS }), []);
  // a claim names one signal: another kind at the same path stays open
  assert.deepEqual(SP.inventoryGaps({ files: ['apps/api/src/auth.js'], notSurfaces: ['new-route@apps/api/src/auth.js'] })[0].kinds, ['auth-or-middleware-change']);
});

test('A6 a plan claim (config.notSurfaces) is judged like a builder\'s', { skip: WIN_SKIP }, (t) => {
  const fx = apiRun(t, { impl: build([depClaim]) }, { config: { notSurfaces: CLAIMS } });
  toBuilt(fx);
  ok(fx.gate('reassess', {}));
  assert.deepEqual([...fx.readState().security.reassessed.declared.classifications].sort(), [depClaim.signal_id, ...SIGNALS].sort());
});

test('A7 supervised: the unclaimed signals go to a builder, never to the owner', { skip: WIN_SKIP, timeout: 600000 }, async (t) => {
  const fx = apiRun(t, { impl: build([depClaim]) });
  toBuilt(fx);
  writeFileSync(join(fx.root, 'fake-agent.cjs'), "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '{}' })));\n");
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: 'W-A', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '5'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }), admitted: (a) => ({ file: a[0], args: a.slice(1), shell: false }),
    env: fx.env, verifySubscription: () => true, agentSpec: () => ({ file: process.execPath, args: [join(fx.root, 'fake-agent.cjs')], shell: false }) };
  const so = { manifestPath: join(fx.root, 'W-A.wave.json'), stateDir: join(fx.root, 'journal') };
  const Jd = () => { try { return JSON.parse(readFileSync(join(so.stateDir, 'W-A', 'journal.json'), 'utf8')); } catch { return null; } };
  const gone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  for (let i = 0; i < 4; i++) {
    await sup.tick(so, deps);
    for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => gone(o.pgid), 120000));
  }
  const S = fx.readState();
  assert.ok((S.deviations ?? []).some(d => d.id.startsWith('sec-classify-') && d.authorized_by.startsWith('factory')), J(Jd()?.blocked));
});

test('A8 [S205] a reason-only classification never inherits the evidence of a dropped claim', { skip: WIN_SKIP }, (t) => {
  const bad = CLAIMS.map(c => ({ ...c, facts: { no_such_fact: true } }));
  const fx = apiRun(t, { impl: build([...bad, depClaim]), again: { write: { 'apps/web/note.txt': 'x' }, report: { security: { classifications: CLAIMS.map(({ signal_id, reason }) => ({ signal_id, reason })) } } } });
  toBuilt(fx);
  const file = join(fx.root, 'dev.json');
  writeFileSync(file, J({ id: 'dev-again', node: 'impl', brief: fx.prompt('again'), objective: fx.readState().plan_digest, authorized_by: 'factory', reason: 'look again' }));
  ok(fx.cli('deviate', { input: file }));
  ok(fx.cli('drive'));
  const r = refused(fx.gate('reassess', {}), 'reassess_unclassified');
  assert.deepEqual([...r.out.unclassified].sort(), SIGNALS);
});

test('A9 cited code that goes away is a new correction request', { skip: WIN_SKIP }, (t) => {
  const fx = apiRun(t, { impl: build([...CLAIMS, depClaim]) });
  toBuilt(fx);
  ok(fx.gate('reassess', {}));
  writeFileSync(join(fx.repo, SERVER), 'export const other = 1;\n');
  refused(fx.gate('reassess', {}), 'reassess_unclassified');
  assert.equal(fx.readState().security.pending.stale.length, SIGNALS.length, 'a citation that verified before is a new request');
});


test('A10 a classification given to the gate itself is judged by the reviewer too', { skip: WIN_SKIP }, (t) => {
  const fx = apiRun(t, { impl: build(CLAIMS) });
  toBuilt(fx);
  ok(fx.gate('reassess', { classifications: [depClaim] }));
  refused(fx.gate('review', review(fx, { security_rows: secRows(fx, SIGNALS) })), 'security_rows_missing');
  ok(fx.gate('review', review(fx, { security_rows: secRows(fx, [depClaim.signal_id, ...SIGNALS]) })));
});
