/**
 * STAB-410 F-9: dagReadWriteConflicts(nodes), the pure plan-time check that refuses a DAG where a node reads a path a
 * TRANSITIVE dependent writes (the dependent's write would make the finished reader stale: drift() re-runs it before the
 * freeze, or raises post_freeze_drift after). Overlap is equality or a whole-segment prefix either way, case-folded like the
 * harness collision rule; a glob counts by its literal prefix (the whole segments before the first glob character), so an
 * unanchored glob overlaps everything (fail closed). It is called ONLY from run-engine preflight (dag_read_write_dependency),
 * never from validateEngineDag or init (run-engine.test.mjs and security-obligations.test.mjs pin that).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { dagReadWriteConflicts } from './engine-dag.mjs';

const N = (id, o = {}) => ({ id, deps: [], reads: [], writes: [], ...o });
const pairs = (nodes) => dagReadWriteConflicts(nodes).map((c) => `${c.reader}<-${c.writer}:${c.read}|${c.write}`);

test('TICKET-C shape: `tests` reads the file its dependent `fix` writes: one conflict naming the pair and both paths', () => {
  const nodes = [N('tests', { reads: ['apps/store/src/cart.ts'], writes: ['apps/store/src/cart.spec.ts'] }), N('fix', { deps: ['tests'], writes: ['apps/store/src/cart.ts'] })];
  assert.deepEqual(dagReadWriteConflicts(nodes), [{ reader: 'tests', writer: 'fix', read: 'apps/store/src/cart.ts', write: 'apps/store/src/cart.ts' }]);
});

test('transitive dependents count; independent nodes, predecessors and the node itself do not', () => {
  assert.deepEqual(pairs([N('a', { reads: ['x.ts'] }), N('b', { deps: ['a'] }), N('c', { deps: ['b'], writes: ['x.ts'] })]), ['a<-c:x.ts|x.ts'], 'through b');
  assert.deepEqual(pairs([N('a', { reads: ['x.ts'] }), N('b', { writes: ['x.ts'] })]), [], 'independent: no dependency, no conflict');
  assert.deepEqual(pairs([N('a', { writes: ['x.ts'] }), N('b', { deps: ['a'], reads: ['x.ts'] })]), [], 'read after write by a predecessor');
  assert.deepEqual(pairs([N('a', { reads: ['x.ts'], writes: ['x.ts'] })]), [], 'a node reading its own write');
  assert.deepEqual(pairs([N('a', { reads: ['x.ts'] }), N('b', { deps: ['a'], writes: ['y.ts'] }), N('c', { deps: ['a', 'b'], writes: ['x.ts'] })]), ['a<-c:x.ts|x.ts'], 'diamond: reported once');
});

test('directory prefixes overlap by whole segments in both directions, case-folded; a string prefix is not a segment prefix', () => {
  const one = (read, write) => pairs([N('a', { reads: [read] }), N('b', { deps: ['a'], writes: [write] })]).length;
  assert.equal(one('src', 'src/a.ts'), 1, 'reads a directory a dependent writes into');
  assert.equal(one('src/a.ts', 'src'), 1, 'a dependent owns the directory holding the read');
  assert.equal(one('src/a.ts', 'src/a.ts'), 1);
  assert.equal(one('Src/A.ts', 'src/a.ts'), 1, 'case-folded (case-insensitive file systems)');
  assert.equal(one('src/a', 'src/ab.ts'), 0, 'src/a is not a segment prefix of src/ab.ts');
  assert.equal(one('src/ab.ts', 'src/a'), 0);
  assert.equal(one('lib/x.ts', 'src/x.ts'), 0);
});

test('a glob counts by its literal prefix (whole segments before the first glob character); an unanchored glob overlaps everything', () => {
  const one = (read, write) => pairs([N('a', { reads: [read] }), N('b', { deps: ['a'], writes: [write] })]).length;
  assert.equal(one('src/**/*.ts', 'src/x/y.ts'), 1);
  assert.equal(one('src/*.ts', 'lib/x.ts'), 0, 'a different literal prefix');
  assert.equal(one('src/fo*.ts', 'src/bar.ts'), 1, 'the prefix is cut at the whole segment (src), fail closed');
  assert.equal(one('src/a?.ts', 'src/zz.ts'), 1);
  assert.equal(one('src/[ab].ts', 'src/c.ts'), 1);
  assert.equal(one('src/{a,b}.ts', 'src/c.ts'), 1);
  assert.equal(one('*.ts', 'docs/readme.md'), 1, 'no literal prefix: overlaps everything');
  assert.equal(one('**', 'x'), 1);
  assert.equal(one('docs/readme.md', '*.ts'), 1, 'an unanchored glob on the WRITE side overlaps everything too');
  assert.equal(one('x', '**'), 1);
  assert.equal(one('app/[id]/page.tsx', 'app/other.ts'), 1, 'documented over-refusal: a literal bracket segment reads as a glob (prefix app), fail closed');
  assert.equal(one('src/gen/a.ts', 'src/gen/*'), 1, 'a glob on the write side too');
  assert.equal(one('lib/a.ts', 'src/gen/*'), 0);
});

test('every conflicting pair is reported, in node order, with no duplicates', () => {
  const nodes = [N('a', { reads: ['p/1', 'p/2'] }), N('b', { reads: ['q'] }), N('c', { deps: ['a', 'b'], writes: ['p', 'q/r'] })];
  assert.deepEqual(pairs(nodes), ['a<-c:p/1|p', 'a<-c:p/2|p', 'b<-c:q|q/r']);
  assert.deepEqual(pairs([N('a'), N('b', { deps: ['a'] })]), [], 'absent reads and writes');
});

// Phase 0 G2: widthAdvisory is advisory only and plan-time. ASTF-129: no host heavy-slot ceiling.
import { widthAdvisory } from './engine-dag.mjs';
const W = (id, o = {}) => ({ id, deps: [], reads: [], writes: [`${id}.ts`], resources: [], risk: [], complexity: 'low', estimatedMemoryMb: 256, ...o });

test('widthAdvisory: width 1 over two independent nodes is reported, with no host ceiling field', () => {
  const a = widthAdvisory({ width: 1 }, [W('a'), W('b')]);
  assert.equal(a.code, 'width_serializes_independent_nodes');
  assert.equal(a.independent_first_wave, 2);
  assert.equal(a.width, 1);
  assert.equal('host_max_heavy_slots' in a, false);
});

test('widthAdvisory: silent when nothing is lost (chain, enough width, overlapping writes, one node)', () => {
  assert.equal(widthAdvisory({ width: 1 }, [W('a'), W('b', { deps: ['a'] })]), null, 'a chain cannot overlap');
  assert.equal(widthAdvisory({ width: 2 }, [W('a'), W('b')]), null, 'width already covers the first wave');
  assert.equal(widthAdvisory({ width: 1 }, [W('a', { writes: ['x.ts'] }), W('b', { writes: ['x.ts'] })]), null, 'colliding writes serialize by design');
  assert.equal(widthAdvisory({ width: 1 }, [W('a')]), null, 'one node');
});

test('widthAdvisory: sized by the DAG alone (ASTF-129: no heavy-slot cap), and an unschedulable DAG is not its business', () => {
  const many = ['a', 'b', 'c', 'd'].map((i) => W(i));
  assert.equal(widthAdvisory({ width: 1 }, many).independent_first_wave, 4, 'all four independent nodes, no host ceiling');
  assert.match(widthAdvisory({ width: 2 }, many).note, /raise it to 4/);
  assert.equal(widthAdvisory({ width: 4 }, many), null, 'width covers the first wave: nothing to add');
  assert.equal(widthAdvisory({ width: 1 }, [W('a', { deps: ['nope'] }), W('b')]), null, 'invalid DAG: the real validation reports it');
});

test('ASTF-129: a legacy config.memoryBudgetMb keeps its old shape check but is ignored', async () => {
  const { validateEngineDag } = await import('./engine-dag.mjs');
  const base = { schema: 'ship-ticket-engine-dag-v1', config: { provider: 'claude' }, nodes: [{ id: 'a', promptFile: 'p.txt', estimatedMemoryMb: 999999 }] };
  for (const v of [1, 'auto']) assert.doesNotThrow(() => validateEngineDag({ ...base, config: { ...base.config, memoryBudgetMb: v } }), String(v));
  for (const v of ['x', -5, 0, 1.5]) assert.throws(() => validateEngineDag({ ...base, config: { ...base.config, memoryBudgetMb: v } }), { code: 'dag_invalid' }, String(v));
});

// ---------------------------------------------------------------------------------------------- ASTF-135: factoryDefaults (pure)

const BASE_CFG = { provider: 'claude', base: 'main', testCommands: { proof: { cmd: 'node', args: ['-e', ''] } } };
const NODE = { id: 'a', promptFile: 'p', writes: ['src/a.txt'] };
const ON = { placement: 'durable', remote: 'origin', local: null };

test('ASTF-135 factoryDefaults: an eligible run gets pinnedBase { remote } and succession { version: 1 }, nothing else; the input is never mutated', async () => {
  const { factoryDefaults, validateEngineDag } = await import('./engine-dag.mjs');
  const cfg = structuredClone(BASE_CFG);
  const r = factoryDefaults(cfg, [NODE], ON);
  assert.deepEqual(r, { config: { ...BASE_CFG, pinnedBase: { remote: 'origin' }, succession: { version: 1 } }, applied: ['pinnedBase', 'succession'], skipped: null });
  assert.deepEqual(cfg, BASE_CFG, 'the approved config object is not changed');
  assert.ok(validateEngineDag({ schema: 'ship-ticket-engine-dag-v1', config: r.config, nodes: [NODE] }), 'the effective config validates');
});

test('ASTF-135 factoryDefaults: declared values win (a declared remote, a declared RED environment); a declared succession is used as approved', async () => {
  const { factoryDefaults } = await import('./engine-dag.mjs');
  const declared = { ...BASE_CFG, pinnedBase: { remote: 'upstream' }, redEnvironment: { setup: [{ cmd: 'npm', args: ['ci'] }] } };
  const r = factoryDefaults(declared, [{ ...NODE, redSpecs: [{ file: 's.mjs', name: 'n' }] }], { placement: 'durable', remote: 'upstream', local: null });
  assert.deepEqual([r.applied, r.config.pinnedBase, r.config.redEnvironment, r.config.succession], [['succession'], { remote: 'upstream' }, declared.redEnvironment, { version: 1 }]);
  assert.equal(factoryDefaults({ ...BASE_CFG, pinnedBase: { remote: 'origin' }, succession: { version: 1 } }, [NODE], ON).skipped.code, 'declared');
});

test('ASTF-135 factoryDefaults: every skip reason leaves the config exactly as approved; only a run where RED can never run needs no declared RED environment', async () => {
  const { factoryDefaults } = await import('./engine-dag.mjs');
  const red = [{ ...NODE, redSpecs: [{ file: 's.mjs', name: 'n' }] }];
  const policy2Runner = { ...BASE_CFG, securityPolicy: 2, testCommands: { unit: { cmd: 'node', args: ['--test'], format: 'tap' } } };
  const cases = [
    ['legacy_placement', BASE_CFG, [NODE], { ...ON, placement: 'legacy' }],
    ['repo_identity', { ...BASE_CFG, pinnedBase: { remote: 'origin' }, repoIdentity: true }, [NODE], ON],
    ['base_unnamed', { ...BASE_CFG, base: undefined }, [NODE], ON],
    ['base_unnamed', { ...BASE_CFG, base: 'HEAD' }, [NODE], ON],
    ['red_environment_undeclared', BASE_CFG, red, ON], // a node pins RED specs
    ['red_environment_undeclared', policy2Runner, [NODE], ON], // policy 2: an addendum may add RED pairs run on the DAG's RED runner
    ['remote_unresolved', BASE_CFG, [NODE], { ...ON, local: { code: 'remote_unresolved', reason: 'no configured URL' } }], // the pin's own local checks refused
    ['base_not_a_branch', { ...BASE_CFG, base: 'HEAD~1' }, [NODE], ON], // a base the pinned validation never admits: never a dag_invalid at init
  ];
  for (const [code, config, nodes, at] of cases) {
    const r = factoryDefaults(config, nodes, at);
    assert.equal(r.skipped?.code, code, JSON.stringify(config));
    assert.ok(r.config === config && r.applied.length === 0 && typeof r.skipped.reason === 'string' && r.skipped.reason.length > 0, code);
  }
  const eligible = (config, nodes = [NODE]) => factoryDefaults(config, nodes, ON).skipped;
  // RED can never run: policy 2 with no formatted runner, or only an evidence runner (redGate refuses one), and no redSpecs
  assert.equal(eligible({ ...BASE_CFG, securityPolicy: 2 }), null);
  assert.equal(eligible({ ...BASE_CFG, securityPolicy: 2, testCommands: { k: { cmd: 'node', args: [], format: 'tap', evidence: { report: 'fd', covers: ['x'], files: false, config_paths: [] } } } }), null);
  // a declared RED environment makes a RED-bearing run eligible
  assert.equal(eligible({ ...BASE_CFG, redEnvironment: { setup: [] } }, red), null);
});

test('ASTF-212: config.width is a positive integer or absent; init adds no default width', async () => {
  const { validateEngineDag } = await import('./engine-dag.mjs');
  const dag = (config) => ({ schema: 'ship-ticket-engine-dag-v1', config: { provider: 'claude', ...config }, nodes: [{ id: 'a', promptFile: 'p.txt' }] });
  assert.equal('width' in validateEngineDag(dag({})).config, false, 'no declared width stays undeclared (every ready node runs)');
  for (const w of [1, 32, 33, 500]) assert.equal(validateEngineDag(dag({ width: w })).config.width, w, String(w));
  for (const w of [0, -1, 1.5, '2']) assert.throws(() => validateEngineDag(dag({ width: w })), { code: 'dag_invalid' }, String(w));
});

test('ASTF-212: widthAdvisory is silent when no width is declared', () => {
  assert.equal(widthAdvisory({}, [W('a'), W('b'), W('c')]), null);
  assert.equal(widthAdvisory(undefined, [W('a'), W('b')]), null);
  assert.equal(widthAdvisory({ width: 40 }, [W('a'), W('b')]), null);
});
