// ASTF-208 (SCRUM-378; BRD 7.1, 7.2, 11.5, 18.7): a technical deviation lets a dependent WRITE a pinned test of an earlier RED. That
// write grant is not authorship of implementation: RED on the approved base still overlays the test. Real engine CLI, temp repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { POSIX, fixture, withOrigin } from './engine-test-fixture.mjs';

const SKIP = POSIX ? false : 'POSIX process groups (Windows quiescence is unknown)';
const SPEC = 'spec/red.test.mjs', OTHER = 'spec/other.test.mjs';
const spec = (from) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '${from}';\ntest('fails on assertion', () => { assert.equal(value(), 2); });\n`;
const ok = (r) => assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);

function run(t, { implWrites = ['src/impl.mjs'], source = spec('../src/impl.mjs') } = {}) {
  const fx = fixture(t, {
    config: { width: 1, testCommands: { unit: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', SPEC], format: 'tap' } },
      base: 'main', pinnedBase: { remote: 'origin' }, succession: { version: 1 }, redEnvironment: { setup: [] } },
    nodes: [{ id: 'r', writes: [SPEC, OTHER], redSpecs: [{ file: SPEC, name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], writes: implWrites }],
    behaviour: { r: { write: { [SPEC]: source, [OTHER]: 'export const value = () => 2;\n' } }, impl: { write: { 'src/impl.mjs': 'export const value = () => 2;\n' } } } });
  mkdirSync(join(fx.repo, 'src'), { recursive: true });
  writeFileSync(join(fx.repo, 'src/impl.mjs'), 'export const value = () => 1;\n');
  withOrigin(fx).feature();
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  return fx;
}
function grant(fx, paths) {
  const input = join(dirname(fx.dagFile), 'deviation.json');
  writeFileSync(input, JSON.stringify({ id: 'dev-grant', objective: fx.readState().plan_digest, authorized_by: 'factory', reason: 'technical repair paths', node: 'impl', paths }));
  ok(fx.cli('deviate', { input }));
  ok(fx.cli('drive'));
}
const red = (fx) => fx.gate('red', { node: 'r', command: 'unit' });

test('a pinned spec granted to a dependent by a deviation is still a test input of RED', { skip: SKIP }, (t) => {
  const fx = run(t);
  grant(fx, [SPEC]);
  const edited = spec('../src/impl.mjs') + '// repaired by the dependent\n';
  writeFileSync(join(fx.repo, SPEC), edited);
  ok(red(fx));
  const entry = fx.readState().gates.red.r.base_tree.overlay.find(x => x.path === SPEC);
  assert.equal(entry?.digest, 'sha256:' + createHash('sha256').update(edited).digest('hex'), 'RED ran the edited test on the base');
});

test('a granted pinned spec that is also a declared subject stays refused', { skip: SKIP }, async (t) => {
  const { redOverlay } = await import('./engine-succession.mjs');
  const fx = run(t);
  grant(fx, [SPEC]);
  const S = fx.readState();
  const r = redOverlay(fx.repo, S, 'r', [{ file: SPEC, name: 'fails on assertion' }], S.base.merge_base, [SPEC], [SPEC]);
  assert.equal(r.code, 'red_overlay_implementation', JSON.stringify(r));
});

// The stalled sequence (seq358): an addendum RED's recorded refusal, then a runtime handover carrying this correction.
test('a runtime handover re-runs the refused addendum RED once with its recorded input', async (t) => {
  const { refusedGrantedInput } = await import('./supervisor.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'red-granted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = { input: join(dir, 'input'), out: join(dir, 'out') };
  const path = 'apps/api/src/middleware/maintenance.spec.ts';
  const node = 'red-api-378', addendum = 'sec-add-api-maintenance-settings-adapter-1dc4d07ec622';
  const input = { node, command: 'api378red', addendum };
  const key = { gate: 'red', code: 'red_overlay_implementation', candidate_id: 'cand' };
  writeFileSync(files.input, JSON.stringify(input));
  writeFileSync(files.out, JSON.stringify({ ...key, ok: false, reasons: [`${path} is overlaid (${path}) but a dependent of ${node} writes it: the overlay may not carry candidate implementation`] }));
  const S = { nodes: { [node]: { deps: [], writes: [path], redSpecs: [] }, 'dev-be': { deps: [node], writes: ['apps/api/src/impl.ts', path] } },
    deviations: [{ id: addendum, controls: [{ node, specs: [{ file: path, name: 'x' }] }] }, { id: 'repair', node: 'dev-be', paths: [path], added: [path] }],
    events: [{ seq: 358, type: 'GATE', gate: 'red', ok: false }] };
  const op = { seq_at: 357, files };
  assert.equal(refusedGrantedInput(S, key, op), null, 'nothing changed: no blind re-run');
  S.events.push({ seq: 359, type: 'RUNTIME_HANDOVER' });
  assert.deepEqual(refusedGrantedInput(S, key, op), input);
  assert.equal(refusedGrantedInput(S, key, { ...op, seq_at: 359 }), null, 'the re-run operation is newer than the handover');
  const declared = structuredClone(S);
  declared.deviations.pop(); // the same write, declared by the approved DAG
  assert.equal(refusedGrantedInput(declared, key, op), null);
  const unheld = structuredClone(S); // refused for another reason (a subject): no dependent holds the path
  unheld.nodes['dev-be'].writes = ['apps/api/src/impl.ts'];
  unheld.deviations.pop();
  assert.equal(refusedGrantedInput(unheld, key, op), null);
  const directory = structuredClone(S);
  directory.nodes['dev-be'].writes.push('apps/api/src/middleware');
  assert.equal(refusedGrantedInput(directory, key, op), null, 'a declared directory still holds it');
  const surface = structuredClone(S);
  Object.assign(surface, { authority_model: 2, security_applicability: 1, security_checks: 1, policy_version: 2, config: { controlCoverage: [] } });
  surface.security = { declarations: [{ id: 'decl', seq: 1, classifications: [], surfaces: [{ boundary_id: 'b', kind: 'external-input-operation', path, principals: ['service'] }] }] };
  Object.assign(surface, { authority: { trusted: [] }, events: S.events });
  Object.assign(surface.deviations[0], { seq: 2, actor: 'factory', authorized_by: 'factory:supervisor', reason: 'add controls', node });
  Object.assign(surface.deviations[0].controls[0], { boundary: 'b', control: 'VAPT-API-01' });
  assert.equal(refusedGrantedInput(surface, key, op), null, 'a declared surface is the tested code');
});

test('a dependent whose approved writes hold the pinned spec is still refused', { skip: SKIP }, (t) => {
  const r = red(run(t, { implWrites: ['src/impl.mjs', SPEC] }));
  assert.equal(r.out?.code, 'red_overlay_implementation', r.stdout);
});

test('an unpinned granted file never supplies candidate bytes to RED, whatever its name', { skip: SKIP }, (t) => {
  const fx = run(t, { source: spec('./other.test.mjs') });
  grant(fx, [OTHER]);
  const r = red(fx);
  // a file the implementation may add has no baseline. G11: recorded as no comparison, never credited: the base was not
  // compared with candidate bytes, no RED evidence is written and the spec is owed by the candidate's own proof
  assert.equal(r.out?.code, 'red_not_comparable', r.stdout);
  assert.equal(r.out?.comparison, 'red_baseline_missing', r.stdout);
  assert.equal(fx.readState().gates.red?.r, undefined);
});
