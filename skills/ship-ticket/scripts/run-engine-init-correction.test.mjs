/**
 * ASTF-197 (BRD 6.2, 7.1-7.3): init corrects an approved §3a surface that no node writes, as a recorded ASTF-133 deviation bound to
 * the approved objective. The plan, START, the DAG bytes and their digests are untouched; what a deviation may never name still
 * refuses. Driven through the real engine and the real supervisor tick.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture, passReview, primaryReview, runStateEvents, BEGIN } from './engine-test-fixture.mjs';
import { CODEX_ROUTE } from './supervisor.test-helper.mjs';
import { groupAlive } from './engine-io.mjs';
import * as SP from './security-plan.mjs';

const SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown (known limit N7)';
const J = JSON.stringify;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const initFails = (r, re) => { assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, re); };
const CATALOG = SP.loadCatalog();
const BOOLS = Object.entries(CATALOG.catalog.fact_vocabulary).filter(([, d]) => d.type === 'bool').map(([k]) => k);
const SPEC = 'spec/sec.test.mjs';
const OUTSIDE = 'lib/orders.ts'; // nodes write spec/ and src/ only
const specText = (ids) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n`
  + `for (const id of ${J(ids)}) test(id, () => { assert.ok(fs.existsSync('src/impl.txt'), 'not implemented'); });\n`;
const digestOf = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function secFx(t, { surfacePath = OUTSIDE, config = {}, impl = {}, narrative, modelMap = {}, catalog = CATALOG } = {}) {
  const sel = SP.selectControls(catalog, { security_policy: 2,
    surfaces: [{ boundary_id: 'orders-api', kind: 'server-input', path: surfacePath, principals: ['service'] }],
    facts: Object.fromEntries(BOOLS.map((k) => [k, false])), evidence: Object.fromEntries(BOOLS.map((k) => [k, 'src/orders.ts:handler'])) });
  assert.equal(sel.ok, true, J(sel));
  const cov = sel.pairs.map((p) => ({ boundary: p.boundary_id, control: p.control_id, node: 'api', specs: [{ file: SPEC, name: p.pair_id }] }));
  const ids = cov.map((c) => `${c.boundary}:${c.control}`);
  const fx = fixture(t, { commit: true, narrativeExtra: (narrative ? narrative(sel) : SP.renderSection3a(sel)) + '\n\n',
    config: { width: 1, modelMap, testCommands: { unit: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', SPEC], format: 'tap' } },
      securityPolicy: 2, catalogDigest: catalog.digest, controlCoverage: cov, ...config },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: cov.flatMap((c) => c.specs) }, { id: 'impl', deps: ['api'], writes: ['src'], ...impl }],
    behaviour: { api: { write: { [SPEC]: specText(ids) } }, impl: { write: { 'src/impl.txt': 'done', ...(surfacePath === OUTSIDE ? { [OUTSIDE]: 'export const orders = 1;\n' } : {}) } } } });
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'base').status, 0);
  return Object.assign(fx, { ids, g });
}
const initOf = (fx) => fx.cli('init', { dag: fx.dagFile });
const narrativeOf = (fx) => readFileSync(fx.planFile, 'utf8').split(BEGIN)[0];

test('ASTF-197: init adds an approved surface no node writes to the implementation node as a recorded deviation; approval and DAG are untouched', { skip: SKIP }, (t) => {
  const fx = secFx(t);
  const before = { dag: digestOf(fx.dagFile), narrative: narrativeOf(fx), start: runStateEvents(fx.planFile).find((e) => e.event === 'START') };
  ok(initOf(fx), 'init');
  const S = fx.readState();
  assert.equal(S.deviations.length, 1);
  const [d] = S.deviations;
  assert.deepEqual([d.actor, d.authorized_by, d.node, d.paths, d.objective], ['factory', 'factory:init', 'impl', [OUTSIDE], S.plan_digest]);
  assert.deepEqual(S.nodes.impl.writes, ['src', OUTSIDE]);
  assert.deepEqual(S.nodes.api.writes, ['spec'], 'the RED node never gets implementation code');
  assert.equal(digestOf(fx.dagFile), before.dag);
  assert.equal(S.dag_digest, `sha256:${before.dag}`);
  assert.equal(narrativeOf(fx), before.narrative);
  assert.deepEqual(runStateEvents(fx.planFile).find((e) => e.event === 'START'), before.start);
  ok(fx.cli('resume'), 'the original approval still binds');
});

test('ASTF-197: the corrected run builds, keeps the surface\'s security obligations, and one review covers the correction', { skip: SKIP }, (t) => {
  const fx = secFx(t);
  ok(initOf(fx));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api' }), 'RED');
  ok(fx.cli('drive'));
  assert.match(readFileSync(join(fx.root, 'prompts.log'), 'utf8'), /Also owned: recorded technical deviations[\s\S]*`lib\/orders\.ts`/, 'the builder is told it owns the path');
  ok(fx.gate('reassess', {}), 'no REAPPROVAL: the corrected path is inside the Design Contract');
  const cand = fx.candidate();
  const rows = [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }, ...fx.ids.map((id) => ({ subject_id: id, outcome: 'PASS', evidence: SPEC }))];
  const review = (extra) => ({ ...passReview('rx-1', cand, { primary: primaryReview(cand, { rule_rows: rows }) }), ...extra });
  const without = fx.gate('review', review({}));
  assert.equal(without.status, 2, without.stdout);
  assert.match(without.stdout, /deviation/);
  const id = fx.readState().deviations[0].id;
  ok(fx.gate('review', review({ deviation_rows: [{ id, outcome: 'PASS', evidence: `${OUTSIDE}:1` }] })), 'review');
  ok(fx.gate('ship-ready', {}), 'ship-ready needs no further review of the correction');
});

test('ASTF-197: a surface path a deviation may never name still refuses, and nothing is written', { skip: SKIP }, (t) => {
  for (const [name, over, code] of [
    ['plan artifacts', { surfacePath: '.specs/plans/other.ts' }, /deviation_path_protected/],
    ['a git directory', { surfacePath: 'lib/.git/hooks.ts' }, /deviation_path_protected/],
    ['a pinned exclusion', { surfacePath: 'session-log.md' }, /deviation_path_protected/],
    ['another owner\'s path', { impl: { othersOwned: ['lib'] } }, /deviation_path_protected/],
    ['a directory', { surfacePath: 'docs' }, /deviation_invalid/],
    ['another owner\'s path in another case', { surfacePath: 'lib/Orders.ts', impl: { othersOwned: ['lib/orders.ts'] } }, /deviation_path_protected/],
  ]) {
    const fx = secFx(t, over);
    initFails(initOf(fx), /run-engine: security_pairs_mismatch:/);
    initFails(initOf(fx), code);
    assert.notEqual(fx.cli('status').status, 0, `${name}: no state`);
  }
});

test('ASTF-197: a changed approval is never a correction (edited narrative, rebound DAG, forged records)', { skip: SKIP }, (t) => {
  const edited = secFx(t);
  writeFileSync(edited.planFile, 'Also add refunds.\n' + readFileSync(edited.planFile, 'utf8'));
  initFails(initOf(edited), /approval_mismatch/);

  const rebound = secFx(t);
  writeFileSync(rebound.dagFile, readFileSync(rebound.dagFile, 'utf8').replace('"src"', '"src",\n        "billing"'));
  initFails(initOf(rebound), /dag_unbound/);

  const forged = secFx(t);
  const plan = readFileSync(forged.planFile, 'utf8');
  writeFileSync(forged.planFile, plan.replace(BEGIN, `${BEGIN}\n- ${J({ run_id: 'run-1', event: 'DEVIATION_RECORDED', node: 'impl', paths: ['billing/pay.ts'], authorized_by: 'owner' })}`));
  const r = initOf(forged);
  if (r.status === 0) assert.deepEqual(forged.readState().nodes.impl.writes, ['src', OUTSIDE], 'a plan line grants nothing');
  else assert.match(r.stderr, /run_state_malformed/);
});

test('ASTF-197: preflight still refuses the same plan before approval', { skip: SKIP }, async (t) => {
  const fx = secFx(t);
  const engine = await fx.engine();
  await assert.rejects(engine.preflight({ repoRoot: fx.repo, ticket: 'T-1', dagFile: fx.dagFile }), (e) => e.code === 'security_pairs_mismatch');
});

/** One approved ticket with no engine state, supervised by real ticks. */
function supervised(fx) {
  const dagRel = '.specs/plans/T-1.dag.json';
  writeFileSync(join(fx.repo, dagRel), readFileSync(fx.dagFile));
  appendFileSync(join(fx.repo, '.git', 'info', 'exclude'), '\n.specs/\n');
  fx.g('add', '-A', '-f'); fx.g('commit', '-q', '-m', 'dag');
  const branch = fx.g('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
  const manifest = { schema: 'ship-ticket-wave-v2', wave_id: 'W-I', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [CODEX_ROUTE],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch, deps: [], dep_mode: 'merged', resources: [], dag: dagRel }] };
  const D = 'sha256:' + '3'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: () => ({ file: process.execPath, args: ['-e', ''], shell: false }) };
  const o = { manifestPath: join(fx.root, 'W-I.wave.json'), stateDir: join(fx.root, 'journal') };
  const journal = () => JSON.parse(readFileSync(join(o.stateDir, 'W-I', 'journal.json'), 'utf8'));
  const settle = async () => {
    // the launcher must have EXITED, not only written its envelope: the supervisor takes no result from a live launcher (ASTF-206)
    for (const x of Object.values(journal().ops)) while (x.state !== 'recorded' && x.pgid && groupAlive(x.pgid, process.platform)) await new Promise((r) => setTimeout(r, 50));
  };
  const tick = async (n) => { for (let i = 0; i < n; i++) { await (await fx.runModule('supervisor.mjs')).tick(o, deps); await settle(); } };
  return { journal, tick };
}
const MODELS = { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' };

test('ASTF-197: the supervisor initializes the corrected plan and builds it with no owner step', { skip: SKIP, timeout: 300000 }, async (t) => {
  const fx = secFx(t, { modelMap: MODELS });
  const { journal, tick } = supervised(fx);
  for (let i = 0; i < 12 && !(existsSync(fx.stateFile()) && fx.readState().nodes.impl.state === 'done'); i++) await tick(1);
  const ops = Object.values(journal().ops);
  assert.equal(ops.filter((x) => x.op === 'init').length, 1, J(ops.map((x) => [x.op, x.result?.outcome, x.result?.cause])));
  const S = fx.readState();
  assert.deepEqual([S.deviations?.[0]?.authorized_by, S.deviations?.[0]?.paths], ['factory:init', [OUTSIDE]]);
  assert.equal(S.nodes.impl.state, 'done', J([S.nodes.impl, ops.map((x) => [x.op, x.result?.outcome, x.result?.cause])]));
  assert.deepEqual(journal().blocked, {});
});

test('ASTF-197: a refusal no correction may answer parks the ticket once, never retried on the same approval', { skip: SKIP, timeout: 300000 }, async (t) => {
  const fx = secFx(t, { modelMap: MODELS, impl: { othersOwned: ['lib'] } });
  const { journal, tick } = supervised(fx);
  await tick(4);
  const inits = Object.values(journal().ops).filter((x) => x.op === 'init');
  assert.deepEqual(inits.map((x) => [x.result?.outcome, x.result?.cause]), [['nothing_ran', 'security_pairs_mismatch']]);
});

test('ASTF-197: the check-source rule init applies is refused by preflight too', { skip: SKIP }, async (t) => {
  const fx = secFx(t, { surfacePath: 'src/orders.ts', config: { securityChecks: {}, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } } });
  const engine = await fx.engine();
  await assert.rejects(engine.preflight({ repoRoot: fx.repo, ticket: 'T-1', dagFile: fx.dagFile }), (e) => e.code === 'dag_invalid');
});

test('ASTF-197: a supplied RED environment installs what the BASE locks, not what the work tree holds', { skip: SKIP }, async (t) => {
  const fx = secFx(t);
  const { lockfileSetup } = await fx.engine();
  assert.deepEqual(lockfileSetup(fx.repo, 'main'), []);
  writeFileSync(join(fx.repo, 'package-lock.json'), '{}'); fx.g('add', 'package-lock.json'); fx.g('commit', '-q', '-m', 'lock');
  writeFileSync(join(fx.repo, 'pnpm-lock.yaml'), 'x'); // the ticket is migrating
  assert.deepEqual(lockfileSetup(fx.repo, 'main'), [{ cmd: 'npm', args: ['ci'] }]);
});

// ------------------------------------------------------------------ the installed catalog changed after approval

/** The approved catalog: the installed one's content in other bytes, so another digest. */
function approved(fx0) {
  const file = join(fx0, 'approved-controls.json');
  writeFileSync(file, J(CATALOG.catalog) + '\n');
  const loaded = SP.loadCatalog({ catalogPath: file });
  assert.equal(loaded.ok, true);
  assert.notEqual(loaded.digest, CATALOG.digest);
  return { loaded, file };
}
const approvedFx = (t, over = {}) => {
  const tmp = secFx(t); // only its temp root, for the catalog file
  const a = approved(tmp.root);
  return Object.assign(secFx(t, { surfacePath: 'src/orders.ts', catalog: a.loaded, ...over }), { approved: a });
};

test('ASTF-197: a catalog changed after approval runs on the approved one, found by its digest in a pinned runtime', { skip: SKIP }, async (t) => {
  const fx = approvedFx(t);
  const earlier = join(fx.repo, '.git', 'ai-skills', 'ship-ticket', 'runtime', 'a'.repeat(64), 'vapt');
  mkdirSync(earlier, { recursive: true });
  cpSync(fx.approved.file, join(earlier, 'controls.json'));
  await assert.rejects((await fx.engine()).preflight({ repoRoot: fx.repo, ticket: 'T-1', dagFile: fx.dagFile }), (e) => e.code === 'catalog_unavailable', 'preflight reads the installed catalog');
  ok(initOf(fx), 'init');
  const { storedCatalog } = await import('./engine-runtime.mjs');
  assert.ok(storedCatalog(fx.repo, 'T-1', fx.approved.loaded.digest));
  assert.equal(storedCatalog(fx.repo, 'T-2', fx.approved.loaded.digest), null, 'another ticket never reads it');
  await assert.rejects((await fx.engine()).preflight({ repoRoot: fx.repo, ticket: 'T-1', dagFile: fx.dagFile }), (e) => e.code === 'catalog_unavailable', 'even after it was retained');
  const S = fx.readState();
  assert.equal(S.config.catalogDigest, fx.approved.loaded.digest);
  assert.deepEqual(S.deviations.map((d) => [d.id, d.authorized_by]), [['init-approved-catalog', 'factory:init']]);
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api' }), 'RED');
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}), 'later gates read the approved catalog: no REAPPROVAL');
  assert.equal(fx.readState().security.reapproval, undefined);
  const n = await (await fx.runModule('engine-accepted.mjs')).readRun({ repoRoot: fx.repo, ticket: 'T-1', runId: 'run-1' });
  assert.doesNotMatch(J(n), /catalog_unavailable|catalog_digest_changed/, "the accepted-state reader reads the approved catalog too");
  assert.equal(n.phases.find((p) => p.phase === "REASSESS").state, "accepted", J(n.phases));
});

test('ASTF-197: the approved catalog is also found in the installed library\'s git history; one that exists nowhere stays a refusal', { skip: SKIP }, (t) => {
  const fx = approvedFx(t);
  initFails(initOf(fx), /catalog_unavailable/);
  const lib = join(fx.root, 'library');
  const skills = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  for (const s of ['ship-ticket', 'vapt']) cpSync(join(skills, s), join(lib, s), { recursive: true });
  const g = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: lib }).status, 0, a.join(' '));
  g('init', '-q'); cpSync(fx.approved.file, join(lib, 'vapt', 'controls.json')); g('add', '-A'); g('commit', '-q', '-m', 'approved');
  cpSync(join(skills, 'vapt', 'controls.json'), join(lib, 'vapt', 'controls.json')); g('commit', '-q', '-am', 'updated');
  ok(spawnSync(process.execPath, [join(lib, 'ship-ticket', 'scripts', 'run-engine.mjs'), 'init', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--dag', fx.dagFile], { env: fx.env, encoding: 'utf8' }), 'init');
  assert.equal(fx.readState().deviations[0].id, 'init-approved-catalog');
});
