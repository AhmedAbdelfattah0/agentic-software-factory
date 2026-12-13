/**
 * AIS-HARNESS-4 Wave B: the engine half of security policy 2, driven through the REAL engine
 * (`node run-engine.mjs` on a temp git repo with a fake provider CLI), or the exported commands when a
 * test needs the ctx.catalogFile seam. Assertions are on codes (C12). Tests tagged [S#] are the ones
 * engine-security-mutation.test.mjs expects to fail when guard S# is patched out.
 *
 * ============================ CONTRACT ADDITIONS (Wave B) ============================
 * init: no config.securityPolicy -> only a trusted START approved before SECURITY_POLICY_CUTOFF
 *   (security_policy_required). Policy 2 -> the installed catalog loads and equals config.catalogDigest
 *   (catalog_unavailable), every control is in it (dag_invalid), the narrative carries the
 *   security-pairs line of exactly the DAG's pairs and a verified §3a block with them (security_pairs_mismatch).
 *   ASTF-197: a block surface no node writes is added to a write set as a factory:init deviation (preflight still refuses it).
 * verifyBinding: a legacy config under a non-legacy trusted START -> judgment security_policy_required;
 *   a recorded REAPPROVAL -> judgment security_reapproval (drive and every gate stop).
 * gate reassess { classifications } (policy 2 only, else bad_input): security-plan.mjs reassess over the
 *   candidate's changed files and the Design Contract (DAG writes). UNCHANGED records the freshness tuple
 *   (candidate_id, plan_digest, catalog_digest, addendum_set) and SECURITY_REASSESSED; an unclassified
 *   signal -> reassess_unclassified; uncovered ADD_CONTROLS -> addendum_required; REAPPROVAL -> security_reapproval.
 * gate review (policy 2): the recorded reassessment must be of the current tuple (reassess_stale); an
 *   original needs exactly one rule_row per effective pair (incomplete_contract), never NOT_APPLICABLE for an
 *   effective pair (security_row_escape), never NOT_TRIGGERED with effective pairs (security_outcome_escape);
 *   the accepted original records security_coverage { catalog_digest, addendum_set }.
 * gate ship-ready (policy 2): reassess_stale, then security_review_stale when the authorizing original's
 *   coverage is not the current one, then the legacy verdict, then control_unproven per effective pair whose
 *   RED (node or addendum slot) is missing or no longer binds or whose spec is not 'pass' in this proof.
 * Events: SECURITY_ADDENDUM is authority (trusted only when observed quiescent). ASTF-133 (BRD 7.4): a retired waiver
 *   line (run-state.mjs RETIRED_AUTHORITY_EVENTS) is ignored: the verdict is the one without it.
 * Legacy runs: no new key, event or output (C3).
 * ======================================================================================
 */
import { checkMissingRefusal, checkUnprovenRefusal } from './engine-security-decl.mjs';
import { sameBinding, sameInputs } from './engine-prove.mjs';
import { correctionState } from './engine-challenge.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, copyFileSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { POSIX, fixture, passReview, failReview, confirmReview, primaryReview, runStateEvents, runLogEvents, codes, BEGIN, END, narrativeDigest, asLegacyRun } from './engine-test-fixture.mjs';
import * as DAG from './engine-dag.mjs';
import * as BRIEF from './brief.mjs';
// The one cutoff constant (never a copy of its value here: it is finalized at merge).
const SECURITY_POLICY_CUTOFF = DAG.SECURITY_POLICY_CUTOFF;
const ENGINE_SECURITY_CODES = DAG.ENGINE_SECURITY_CODES ?? [];
import { init, gate as gateCmd } from './run-engine.mjs';
import { securityRefusal, reassessRefusal, coverageRefusal, securityRowsRefusal, disputedRefusal } from './engine-gates.mjs';
import * as AUTH from './engine-authority.mjs';
import { gateShipReady } from './gate.mjs';
import * as SP from './security-plan.mjs';
import { RETIRED_AUTHORITY_EVENTS } from './run-state.mjs';
import { requiredArtifacts } from './stage-obligations.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment (known limit N7)';
const J = JSON.stringify;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const refused = (r, code) => { assert.equal(r.status, 2, `want ${code}: ${r.stdout}${r.stderr}`); assert.equal(r.out?.code, code, r.stdout); return r; };
const initFails = (r, code) => { assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, new RegExp(`run-engine: ${code}:`)); };
const CUT = Date.parse(SECURITY_POLICY_CUTOFF);
const iso = (ms) => new Date(ms).toISOString();

// ------------------------------------------------------------------ policy-2 fixture

const CATALOG = SP.loadCatalog();
assert.equal(CATALOG.ok, true, 'the installed catalog loads');
const BOOLS = Object.entries(CATALOG.catalog.fact_vocabulary).filter(([, d]) => d.type === 'bool').map(([k]) => k);
/** A selection over the REAL catalog: one server-input surface (12 pairs) or none (an evidenced empty assessment). */
function selection({ surfaces = true, surfacePath = 'src/orders.ts' } = {}) {
  const r = SP.selectControls(CATALOG, { security_policy: 2,
    surfaces: surfaces ? [{ boundary_id: 'orders-api', kind: 'server-input', path: surfacePath, principals: ['service'] }] : [],
    facts: Object.fromEntries(BOOLS.map(k => [k, false])), evidence: Object.fromEntries(BOOLS.map(k => [k, 'src/orders.ts:handler'])) });
  assert.equal(r.ok, true, J(r));
  return r;
}
const SPEC_FILE = 'spec/sec.test.mjs';
/** One test per pair: fails until src/impl.txt exists; the pair named in src/skip.txt is skipped. */
const specText = (ids) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n`
  + `const skip = fs.existsSync('src/skip.txt') ? fs.readFileSync('src/skip.txt', 'utf8').trim() : '';\n`
  + `for (const id of ${J(ids)}) test(id, { skip: id === skip }, () => { assert.ok(fs.existsSync('src/impl.txt'), 'not implemented'); });\n`;
const UNIT = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', SPEC_FILE], format: 'tap' };

/**
 * A policy-2 run: node `api` writes the pair specs (its named redSpecs), node `impl` (after api's RED)
 * writes src/impl.txt. `coverage(pairs)` and `narrative(sel)` let a row bend the DAG or the plan.
 */
function secFx(t, { surfaces = true, surfacePath, coverage = (c) => c, narrative, catalogDigest = CATALOG.digest, startAt, implWrites = {}, extraNodes = [],
  testCommands = { unit: UNIT }, extraEvents = () => [], behaviour = {}, riskLabels } = {}) {
  const sel = selection({ surfaces, surfacePath });
  const ids = sel.pairs.map(p => p.pair_id);
  const cov = coverage(sel.pairs.map(p => ({ boundary: p.boundary_id, control: p.control_id, node: 'api', specs: [{ file: SPEC_FILE, name: p.pair_id }] })));
  const fx = fixture(t, { commit: true, startAt, extraEvents,
    narrativeExtra: (narrative ? narrative(sel) : SP.renderSection3a(sel)) + '\n\n',
    config: { width: 1, testCommands, securityPolicy: 2, catalogDigest, controlCoverage: cov, ...(riskLabels ? { riskLabels } : {}) },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: cov.flatMap(c => c.specs) }, { id: 'impl', deps: ['api'], writes: ['src'] }, ...extraNodes],
    behaviour: { api: { write: { [SPEC_FILE]: specText(ids) } }, impl: { write: { 'src/impl.txt': 'done', ...implWrites } }, ...behaviour } });
  // The base holds everything the fixture wrote, so the candidate is exactly what the nodes change.
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'base').status, 0);
  return Object.assign(fx, { sel, ids: cov.map(c => `${c.boundary}:${c.control}`), cov });
}
const rows = (ids, over = {}) => ids.map(id => ({ subject_id: id, outcome: 'PASS', evidence: SPEC_FILE, ...(over[id] ?? {}) }));
const secReview = (fx, rx, { ids = fx.ids, over = {}, primary = {} } = {}) => {
  const cand = fx.candidate();
  return passReview(rx, cand, { primary: primaryReview(cand, { rule_rows: [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }, ...rows(ids, over)], ...primary }) });
};
/** init, build api, RED, build impl, reassess: ready for review. */
function built(fx) {
  ok(fx.cli('init', { dag: fx.dagFile }), 'init');
  ok(fx.cli('drive'), 'drive api');
  ok(fx.gate('red', { node: 'api' }), 'RED');
  ok(fx.cli('drive'), 'drive impl');
  ok(fx.gate('reassess', {}), 'reassess');
  return fx;
}
const proofRuns = (fx) => fx.readState().attempts.filter(a => a.kind === 'proof').length;
/** ASTF-126: the pairs `gate prove` names as unproven (the predicate ship-ready reports as `missing`). */
const unprovenIn = (r) => r.out.reasons.flatMap(x => /^control (.+) is not proven by this proof/.exec(x)?.[1] ?? []).sort();
/** An unproven candidate is neither reviewed nor shipped. */
const heldBeforeReview = (fx, rx = 'rx-1') => {
  refused(fx.gate('review', secReview(fx, rx), { prove: false }), 'prove_required');
  assert.notEqual(fx.gate('ship-ready', {}).status, 0);
  assert.ok(!runStateEvents(fx.planFile).some(e => e.event === 'SHIP_READY'));
};
/** A retired waiver line exactly as an older engine honoured it (trusted, owner-signed, this candidate); it now changes nothing. */
const LEGACY_WAIVER = RETIRED_AUTHORITY_EVENTS[1];
const waiver = (fx, id, over = {}) => { const [b, c] = [id.slice(0, id.lastIndexOf(':')), id.slice(id.lastIndexOf(':') + 1)];
  return { run_id: 'run-1', event: LEGACY_WAIVER, boundary: b, control: c, candidate: fx.candidate(), policy_version: 2, authorized_by: 'owner', reason: 'accepted risk', ...over }; };

// ------------------------------------------------------------------ C3 legacy parity

test('[S12] C3 a legacy (grandfathered) run carries no security key, event or output', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { width: 1, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } },
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } } });
  const outs = [];
  const step = (r) => { outs.push(r.out); return r; };
  ok(step(fx.cli('init', { dag: fx.dagFile })));
  ok(step(fx.cli('drive')));
  ok(step(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix')))));
  ok(step(fx.cli('drive')));
  ok(step(fx.gate('review', confirmReview('rx-1', fx.candidate()))));
  ok(step(fx.gate('ship-ready', {})));
  ok(step(fx.cli('status')));
  const S = fx.readState();
  const text = J({ outs, S, log: runLogEvents(fx.engineLog()), rs: runStateEvents(fx.planFile) });
  assert.doesNotMatch(text, /securit|SECURITY_|control|catalog|reassess|addendum|waiver|spec_results|red_addendum/i);
  assert.equal(S.local_proof.spec_results, undefined);
  assert.equal(fx.gate('reassess', {}).status, 1, 'gate reassess is a usage error without policy 2');
  assert.equal(fx.gate('red', { node: 'a', addendum: 'add-1' }).status, 1, 'an addendum RED is a usage error without policy 2');
});

// ------------------------------------------------------------------ grandfathering

test('[S2] grandfathering: a legacy DAG is refused at init once START is at/after the cutoff, admitted just before it', { skip: WIN_SKIP }, (t) => {
  const at = fixture(t, { startAt: iso(CUT) });
  initFails(at.cli('init', { dag: at.dagFile }), 'security_policy_required');
  const late = fixture(t, { startAt: iso(CUT + 86400000) });
  initFails(late.cli('init', { dag: late.dagFile }), 'security_policy_required');
  const early = fixture(t, { startAt: iso(CUT - 1000) });
  ok(early.cli('init', { dag: early.dagFile }));
  const none = fixture(t, { startAt: undefined });
  ok(none.cli('init', { dag: none.dagFile }), 'the default fixture START (2026-11-05) stays grandfathered');
});

test('[S2] grandfathering: a legacy state that later sees a trusted post-cutoff START gets a judgment; a policy-2 DAG is admitted after the cutoff', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const start = runStateEvents(fx.planFile).find(e => e.event === 'START');
  fx.appendRunState({ ...start, timestamp: iso(CUT + 1000) });
  const r = fx.cli('drive');
  assert.equal(r.status, 2);
  assert.ok(codes(r.out).includes('security_policy_required'), r.stdout);
  const p2 = secFx(t, { startAt: iso(CUT + 86400000) });
  ok(p2.cli('init', { dag: p2.dagFile }), 'policy 2 needs no grandfathering');
});

// ------------------------------------------------------------------ C9 narrative vs DAG

test('[S13] C9 init binds the narrative pairs line and §3a block to the DAG both ways; an exact match (also []) is admitted', { skip: WIN_SKIP }, (t) => {
  const initOf = (fx) => fx.cli('init', { dag: fx.dagFile });
  ok(initOf(secFx(t)), 'exact match');
  ok(initOf(secFx(t, { surfaces: false })), 'an evidenced empty assessment []');
  initFails(initOf(secFx(t, { coverage: (c) => c.slice(1) })), 'security_pairs_mismatch'); // DAG a subset of the plan
  initFails(initOf(secFx(t, { surfaces: false, coverage: () => [{ boundary: 'orders-api', control: 'VAPT-API-01', node: 'api', specs: [{ file: SPEC_FILE, name: 'x' }] }] })),
    'security_pairs_mismatch'); // DAG a superset of the plan
  initFails(initOf(secFx(t, { narrative: () => '' })), 'security_pairs_mismatch'); // no line, no block
  initFails(initOf(secFx(t, { narrative: (sel) => SP.renderSection3a(sel).replace(/<!-- security-plan: .* -->/, '') })), 'security_pairs_mismatch'); // line, no block
  initFails(initOf(secFx(t, { narrative: (sel) => SP.pairsLine({ catalogDigest: 'sha256:' + '0'.repeat(64), pairs: sel.pairs }) })), 'security_pairs_mismatch');
  initFails(initOf(secFx(t, { catalogDigest: 'sha256:' + '0'.repeat(64) })), 'catalog_unavailable'); // DAG digest is not the installed catalog
  initFails(initOf(secFx(t, { coverage: (c) => c.map((p, i) => (i ? p : { ...p, control: 'VAPT-API-99' })) })), 'dag_invalid'); // control not in the catalog
});

test('[S39] preflight refuses an approved §3a surface outside every node\'s writes (security_pairs_mismatch, naming the path); init, after approval, records it as a deviation (ASTF-197)', { skip: WIN_SKIP }, async (t) => {
  const outside = secFx(t, { surfacePath: 'lib/orders.ts' }); // nodes write spec/ and src/ only
  await assert.rejects((await outside.engine()).preflight({ repoRoot: outside.repo, ticket: 'T-1', dagFile: outside.dagFile }),
    (e) => e.code === 'security_pairs_mismatch' && /lib\/orders\.ts/.test(e.message));
  ok(outside.cli('init', { dag: outside.dagFile }), 'the approved surface joins a write set');
  assert.deepEqual(outside.readState().deviations.map((d) => d.paths), [['lib/orders.ts']]);
  const inside = secFx(t, { surfacePath: 'src/orders.ts' });
  ok(inside.cli('init', { dag: inside.dagFile }), 'the twin: the surface is under node impl\'s writes');
  assert.equal(inside.readState().deviations, undefined);
});

test('[S40] init refuses an approved §3a block that reassess refuses (fail closed: security_pairs_mismatch with the reassess code); its valid twin binds', { skip: WIN_SKIP }, (t) => {
  // The selection digest covers facts and controls, not surfaces: another surface kind keeps the block parseable
  // and its pairs line valid, but its pairs no longer follow from its facts and surfaces (plan_block_invalid).
  const bent = (sel) => SP.renderSection3a(sel).replace('"kind":"server-input"', '"kind":"request-handler"');
  const bad = secFx(t, { narrative: bent });
  assert.notEqual(SP.parsePlanSecurityBlock(readFileSync(bad.planFile, 'utf8')), null, 'the bent block still parses');
  const r = bad.cli('init', { dag: bad.dagFile });
  initFails(r, 'security_pairs_mismatch');
  assert.match(r.stderr, /plan_block_invalid/, 'the message carries the reassess code');
  const good = secFx(t);
  ok(good.cli('init', { dag: good.dagFile }), 'the twin: the rendered block');
});

test('[S13] init: a missing catalog is catalog_unavailable (in-process seam); the installed catalog digest is computed from the file', { skip: WIN_SKIP }, async (t) => {
  const fx = secFx(t);
  await assert.rejects((await fx.engine()).init(fx.ctx({ catalogFile: join(fx.root, 'no-catalog.json') })), (e) => e.code === 'catalog_unavailable');
  const bytes = readFileSync(new URL('../../vapt/controls.json', import.meta.url));
  assert.equal(CATALOG.digest, SP.catalogDigest(bytes));
  await (await fx.engine()).init(fx.ctx());
});

// ------------------------------------------------------------------ happy path, C8, C10, C11

test('[S6] [S7] policy 2 end to end: RED, reassess, review rows, first ship-ready runs the proof and ships', { skip: WIN_SKIP }, (t) => {
  const fx = built(secFx(t));
  ok(fx.gate('review', secReview(fx, 'rx-1')));
  const rec = fx.readState().review_chain.at(-1);
  assert.deepEqual(rec.security_coverage, { catalog_digest: CATALOG.digest, addendum_set: [] });
  const r = fx.gate('ship-ready', {});
  ok(r, 'the first call runs the proof and every pair spec passes');
  const S = fx.readState();
  assert.equal(S.local_proof.spec_results.length, fx.ids.length);
  assert.ok(S.local_proof.spec_results.every(x => x.status === 'pass'));
  assert.ok(runStateEvents(fx.planFile).some(e => e.event === 'SECURITY_REASSESSED'));
  assert.ok(runStateEvents(fx.planFile).some(e => e.event === 'SHIP_READY'));
});

test('[S7] [S6] C8/C10 a skipped pair spec: prove refuses naming only that pair; REVIEW and ship-ready are held without a proof loop', { skip: WIN_SKIP }, (t) => {
  const fx0 = secFx(t);
  const skipped = fx0.ids[3];
  const fx = built(secFx(t, { implWrites: { 'src/skip.txt': skipped } }));
  const first = refused(fx.gate('prove', {}), 'control_unproven');
  assert.deepEqual(unprovenIn(first), [skipped]);
  assert.equal(proofRuns(fx), 1, 'the proof ran on the first call');
  assert.equal(fx.readState().local_proof.spec_results.find(x => x.name === skipped).status, 'skip');
  heldBeforeReview(fx);
  assert.equal(proofRuns(fx), 1, 'neither gate re-runs the proof');
  refused(fx.gate('prove', {}), 'proof_failure_unresolved');
  assert.equal(proofRuns(fx), 1, 'nor does a second prove of the unchanged candidate (no proof loop)');
});

test('[S11] C11 a pair spec whose bytes changed since RED never proves the pair', { skip: WIN_SKIP }, async (t) => {
  const fx = built(secFx(t));
  ok(fx.gate('review', secReview(fx, 'rx-1')));
  fx.editState((S) => { S.gates.red.api.spec_digests[SPEC_FILE] = 'sha256:' + 'f'.repeat(64); }); // RED was taken on other bytes
  const r = refused(fx.gate('ship-ready', {}), 'control_unproven');
  assert.equal(r.out.missing.length, fx.ids.length);
});

test('C11 (CLI) rewriting the spec file after RED is refused', { skip: WIN_SKIP }, (t) => {
  // a real rewrite of the pair spec that no freeze or candidate check pre-empts: an authorized repair, confirmed twice, so
  // only the RED binding (C11) is left to refuse the rewritten bytes
  const ids = secFx(t).ids;
  const fx = built(secFx(t, { behaviour: { fix: { write: { [SPEC_FILE]: specText(ids).replace("'not implemented'", "'placeholder'") } } } }));
  const review = secReview(fx, 'rx-1', { primary: { outcome: 'FAIL', findings: [{ id: 'F1', severity: 'major', path: SPEC_FILE }] } });
  ok(fx.gate('review', { ...review, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' }] },
    repair_prompt_file: fx.prompt('fix') }), 'FAIL accepted');
  ok(fx.cli('drive'), 'the repair rewrites the spec');
  ok(fx.gate('reassess', {}), 'reassess the repaired candidate');
  const r = refused(fx.gate('prove', {}), 'control_unproven');
  assert.equal(unprovenIn(r).length, fx.ids.length, r.stdout);
  refused(fx.gate('review', confirmReview('rx-1', fx.candidate()), { prove: false }), 'prove_required');
  assert.notEqual(fx.gate('ship-ready', {}).status, 0);
});

test('C11 (CLI) the spec file rewritten straight after the review is refused by the freeze: post_freeze_drift', { skip: WIN_SKIP }, (t) => {
  const fx = built(secFx(t));
  ok(fx.gate('review', secReview(fx, 'rx-1')));
  writeFileSync(join(fx.repo, SPEC_FILE), specText(fx.ids).replace("'not implemented'", "'placeholder'"));
  refused(fx.gate('ship-ready', {}), 'post_freeze_drift');
});

test('[S19] a pair spec suppressed at import (process.exit(0)) behind a same-named passing decoy never proves its pair: control_unproven', { skip: WIN_SKIP }, (t) => {
  const ids = selection().pairs.map(p => p.pair_id);
  const DECOY = 'spec/decoy.test.mjs';
  // The spec imports src/hook.mjs when it exists; the implementation makes that module exit 0 at load, so no spec test runs.
  const spec = `try { await import('../src/hook.mjs'); } catch {}\n${specText(ids)}`;
  const decoy = `import test from 'node:test';\nfor (const id of ${J(ids)}) test(id, () => {});\n`;
  const both = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', SPEC_FILE, DECOY], format: 'tap' };
  const fx = built(secFx(t, { testCommands: { unit: both }, implWrites: { 'src/hook.mjs': 'process.exit(0);\n' },
    behaviour: { api: { write: { [SPEC_FILE]: spec, [DECOY]: decoy } } } }));
  assert.deepEqual(Object.keys(fx.readState().gates.red), ['api'], 'RED was accepted on the spec\'s located assertion failures');
  const r = refused(fx.gate('prove', {}), 'control_unproven');
  assert.deepEqual(unprovenIn(r), [...fx.ids].sort());
  const S = fx.readState();
  assert.ok(S.local_proof.commands.every(c => c.result === 'pass'), 'the proof command itself exits 0');
  assert.ok(S.local_proof.spec_results.every(x => x.status === 'missing'), J(S.local_proof.spec_results));
  heldBeforeReview(fx);
});

test('[S21] a formatted proof whose output was truncated proves no pair spec (unparsed): control_unproven', { skip: WIN_SKIP }, (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pad-reporter-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reporter = join(dir, 'pad.mjs');
  // node's TAP, then 32 MiB + 4 KiB of comment past the launcher's cap: every pair spec's `ok` line is in the kept prefix.
  writeFileSync(reporter, `import { tap } from 'node:test/reporters';\nexport default async function* pad(source) { for await (const l of tap(source)) yield l; `
    + `yield '# ' + 'p'.repeat(${32 * 1024 * 1024 + 4096}) + '\\n'; }\n`);
  const loud = { cmd: process.execPath, args: ['--test', `--test-reporter=${reporter}`, SPEC_FILE], format: 'tap' };
  const fx = secFx(t, { testCommands: { unit: UNIT, loud } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api', command: 'unit' })); ok(fx.cli('drive')); ok(fx.gate('reassess', {}));
  const r = refused(fx.gate('prove', {}), 'control_unproven');
  assert.equal(unprovenIn(r).length, fx.ids.length);
  heldBeforeReview(fx);
  const S = fx.readState();
  assert.ok(S.attempts.some(a => a.kind === 'proof' && a.node === 'loud' && a.envelope?.truncated === true), 'the loud proof was truncated');
  assert.ok(S.local_proof.commands.every(c => c.result === 'pass'), 'every proof command exits 0');
  assert.ok(S.local_proof.spec_results.every(x => x.status === 'unparsed'), J(S.local_proof.spec_results));
});

test('[S28] proof binding and reuse each require the base, merge base and scanned ticket HEAD independently', () => {
  // The end-to-end fixtures below use HEAD as config.base, so moving it changes multiple inputs together.
  const proof = { candidate_id: 'candidate', base_commit: 'base', merge_base: 'fork', head: 'ticket',
    environment_digest: 'env', commands: { scan: 'digest' }, unresolved: [] };
  for (const accepts of [sameBinding, sameInputs]) {
    assert.equal(accepts(proof, { ...proof }), true);
    for (const field of ['base_commit', 'merge_base', 'head']) {
      assert.equal(accepts(proof, { ...proof, [field]: 'moved' }), false, accepts.name + ' must bind ' + field);
    }
  }
});

test('[S28] a proof command that moves config.base (an empty commit, candidate unchanged) binds nothing: proof_inputs_changed (ASTF-125)', { skip: WIN_SKIP }, (t) => {
  // The proof's last command commits nothing on HEAD (config.base): the work tree, so the candidate, is unchanged.
  const move = { cmd: process.execPath, args: ['-e', "require('child_process').execFileSync('git',"
    + "['-c','user.name=t','-c','user.email=t@example.com','commit','-q','--allow-empty','-m','moved'])"] };
  const fx = built(secFx(t, { testCommands: { unit: UNIT, move } }));
  const head = () => spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).stdout.trim();
  const [before, cand] = [head(), fx.candidate()];
  assert.equal(fx.readState().gates.red.api.base_commit, before, 'RED was accepted against the current base');
  refused(fx.gate('prove', {}), 'proof_inputs_changed');
  assert.notEqual(head(), before, 'the proof moved the base');
  assert.equal(fx.candidate(), cand, 'the candidate is unchanged');
  const S = fx.readState();
  assert.equal(S.local_proof.candidate_id, null, 'a proof whose base moved while it ran is bound to nothing (before ASTF-125: bound, then control_unproven)');
  assert.deepEqual(S.local_proof.dropped, ['proof_inputs_changed']);
  assert.equal(S.ship_ready, undefined);
  heldBeforeReview(fx);
});

for (const legacy of [false, true]) test(`[S28] ASTF-125${legacy ? ' legacy run' : ''}: a base commit AFTER SHIP_READY (candidate unchanged) re-runs the proof; its old spec_results prove no pair`, { skip: WIN_SKIP }, (t) => {
  const fx = built(secFx(t, { testCommands: { unit: UNIT } }));
  if (legacy) asLegacyRun(fx);
  ok(fx.gate('review', secReview(fx, 'rx-1')));
  ok(fx.gate('ship-ready', {}));
  const S0 = fx.readState();
  assert.ok(fx.ids.length > 0 && S0.local_proof.spec_results.length > 0, 'a nonempty control selection, proven by the proof');
  const runs = proofRuns(fx);
  ok(fx.gate('ship-ready', {}));
  assert.equal(proofRuns(fx), runs, 'an unchanged tuple reuses the proof');
  const cand = fx.candidate();
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base moves'], { cwd: fx.repo });
  assert.equal(fx.candidate(), cand, 'the candidate is unchanged');
  const r = refused(fx.gate('ship-ready', {}), 'control_unproven');
  assert.ok(proofRuns(fx) > runs, 'the proof ran again: the recorded spec_results were not reused');
  assert.deepEqual(legacy ? [...r.out.missing].sort() : unprovenIn(r), fx.ids.map(id => (legacy ? `${id}-spec` : id)).sort(), 'RED is bound to the old base: every pair unproven');
  if (legacy) assert.equal(fx.readState().events.filter(e => e.type === 'PROOF_INPUTS_CHANGED').length, 1);
  else assert.equal(fx.readState().prove_generation.ok, false, 'the refreshed prove generation failed');
});

test('[S38] a proof command that rewrites the catalog the engine loads at gate prove leaves REVIEW and ship-ready refused (reassess_stale, then security_reapproval)', { skip: WIN_SKIP }, async (t) => {
  // The engine loads a byte-identical copy of the installed catalog (the ctx.catalogFile seam); the proof's last
  // command appends a newline to it: still a valid catalog, another digest, outside the repo (candidate unchanged).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'catalog-proof-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const copy = join(dir, 'controls.json');
  copyFileSync(new URL('../../vapt/controls.json', import.meta.url), copy);
  const rewrite = { cmd: process.execPath, args: ['-e', `require('fs').appendFileSync(${J(copy)}, '\\n')`] };
  const fx = built(secFx(t, { testCommands: { unit: UNIT, rewrite } }));
  const cand = fx.candidate();
  const on = async (gate, input) => (await fx.engine()).gate({ ...fx.ctx({ catalogFile: copy }), gate, input });
  await on('prove', {}); // ASTF-126: the proof runs here
  assert.notEqual(SP.catalogDigest(readFileSync(copy)), CATALOG.digest, 'the proof rewrote the catalog');
  assert.equal(proofRuns(fx), 2, 'the proof ran (both commands)');
  assert.equal(fx.candidate(), cand, 'the candidate is unchanged');
  assert.equal((await on('review', secReview(fx, 'rx-1'))).code, 'reassess_stale');
  assert.equal((await on('ship-ready', {})).ok, false);
  assert.equal((await on('reassess', {})).code, 'security_reapproval', 'another catalog is the owner\'s decision');
  assert.equal((await on('review', secReview(fx, 'rx-1'))).ok, false);
  assert.equal((await on('ship-ready', {})).ok, false);
  assert.equal(fx.readState().ship_ready, undefined, 'no ship_ready on a catalog the reassessment never saw');
  assert.equal(fx.readState().review_chain.length, 0);
  assert.ok(!runStateEvents(fx.planFile).some(e => e.event === 'SHIP_READY'));
});

test('[S38] legacy run: a ship-ready proof command that rewrites the catalog the engine loads is not shipped on the stale reassessment: reassess_stale, no ship_ready', { skip: WIN_SKIP }, async (t) => {
  // The engine loads a byte-identical copy of the installed catalog (the ctx.catalogFile seam); the proof's last
  // command appends a newline to it: still a valid catalog, another digest, outside the repo (candidate unchanged).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'catalog-proof-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const copy = join(dir, 'controls.json');
  copyFileSync(new URL('../../vapt/controls.json', import.meta.url), copy);
  const rewrite = { cmd: process.execPath, args: ['-e', `require('fs').appendFileSync(${J(copy)}, '\\n')`] };
  const fx = built(secFx(t, { testCommands: { unit: UNIT, rewrite } }));
  asLegacyRun(fx);
  ok(fx.gate('review', secReview(fx, 'rx-1')));
  const cand = fx.candidate();
  const r = await (await fx.engine()).gate({ ...fx.ctx({ catalogFile: copy }), gate: 'ship-ready', input: {} });
  assert.notEqual(SP.catalogDigest(readFileSync(copy)), CATALOG.digest, 'the proof rewrote the catalog');
  assert.equal(proofRuns(fx), 2, 'the proof ran (both commands)');
  assert.equal(fx.candidate(), cand, 'the candidate is unchanged');
  assert.equal(r.code, 'reassess_stale', J(r));
  const S = fx.readState();
  assert.equal(S.ship_ready, undefined, 'no ship_ready on a catalog the reassessment never saw');
  assert.equal(S.local_proof.candidate_id, null, 'the proof is bound to no candidate');
  assert.deepEqual(S.local_proof.dropped, ['reassess_stale']);
  assert.ok(!runStateEvents(fx.planFile).some(e => e.event === 'SHIP_READY'));
});

/**
 * The three surface-introducing signal kinds (security-plan.mjs SURFACE_SIGNALS), each with a changed file
 * (under node impl's writes) that raises it, the control class an approved surface at its path must carry,
 * and the input surface kind that selects that whole class (so it closes the signal: ADD_CONTROLS).
 */
const SURFACE_KINDS = [
  { signal: 'new-route', path: 'src/routes/admin.ts', content: "app.get('/admin', (req, res) => res.send('ok'));\n", closer: 'server-input',
    controls: ['VAPT-API-01', 'VAPT-API-02', 'VAPT-API-03'] },
  { signal: 'auth-or-middleware-change', path: 'src/auth/guard.ts', content: 'export const guard = (user) => Boolean(user);\n', closer: 'auth-lifecycle',
    controls: ['VAPT-API-02', 'VAPT-API-03', 'VAPT-CFG-04', 'VAPT-ABUSE-08'] },
  { signal: 'migration-or-rls-change', path: 'src/migrations/001_orders.sql', content: 'alter table orders enable row level security;\n', closer: 'business-invariant',
    controls: ['VAPT-API-01', 'VAPT-ABUSE-07'] },
];

for (const K of SURFACE_KINDS) {
  test(`[S20] [S25] [S26] reassess (${K.signal}): never dismissed by a reason alone; \`surfaces\` makes it ADD_CONTROLS (addendum_required); a trusted covering addendum makes it fresh`, { skip: WIN_SKIP }, (t) => {
    const fx = secFx(t, { implWrites: { [K.path]: K.content },
      extraNodes: [{ id: 'extra', writes: ['spec2'] }], behaviour: { extra: { write: { 'spec2/added.test.mjs': '// added specs\n' } } } });
    ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api' })); ok(fx.cli('drive'));
    const sig = `${K.signal}@${K.path}`;
    assert.deepEqual(refused(fx.gate('reassess', {}), 'reassess_unclassified').out.unclassified, [sig]);
    assert.deepEqual(refused(fx.gate('reassess', { classifications: [{ signal_id: sig, reason: 'internal only' }] }), 'reassess_unclassified').out.unclassified, [sig],
      `a reason alone does not dismiss a ${K.signal} off every approved surface`);
    const NEW = { boundary_id: 'added', kind: K.closer, path: K.path, principals: ['service'] };
    const add = refused(fx.gate('reassess', { surfaces: [NEW] }), 'addendum_required');
    assert.equal(add.out.judgment_point, true);
    assert.equal(add.out.outcome, 'ADD_CONTROLS');
    for (const c of K.controls) assert.ok(add.out.delta_pairs.includes(`added:${c}`), c);
    assert.deepEqual(add.out.addendum.pairs, add.out.delta_pairs, 'the suggested addendum');
    assert.equal(fx.readState().security?.reassessed, undefined, 'ADD_CONTROLS records no fresh reassessment');
    // The owner appends the covering addendum (one spec per pair under node extra's writes).
    fx.appendRunState({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'add-surface', authorized_by: 'owner', reason: `reassess ADD_CONTROLS for the ${K.signal}`,
      pairs: add.out.delta_pairs.map(id => ({ boundary: id.slice(0, id.lastIndexOf(':')), control: id.slice(id.lastIndexOf(':') + 1), node: 'extra',
        specs: [{ file: 'spec2/added.test.mjs', name: id }] })) });
    const fresh = fx.gate('reassess', { surfaces: [NEW] });
    ok(fresh, 'covered by a trusted addendum');
    assert.equal(fresh.out.outcome, 'UNCHANGED');
    assert.deepEqual(fx.readState().security.reassessed.addendum_set, ['add-surface']);
    refused(fx.gate('reassess', {}), 'reassess_unclassified'); // surfaces are not stored: omitted, the signal reopens (fail closed)
    // An approved boundary id redefined by an input surface is refused; the identical definition is the same surface.
    const approved = fx.sel.surfaces[0];
    assert.equal(fx.gate('reassess', { surfaces: [NEW, { ...approved }] }).out.code, 'reassessed');
    const redefined = fx.gate('reassess', { surfaces: [NEW, { ...approved, path: 'src/other.ts' }] });
    assert.equal(redefined.status, 2, redefined.stdout);
    assert.equal(redefined.out.code, 'bad_input');
    // An input surface outside the Design Contract is REAPPROVAL.
    refused(fx.gate('reassess', { surfaces: [NEW, { ...NEW, boundary_id: 'lib-added', path: 'lib/added.ts' }] }), 'security_reapproval');
  });

  test(`[S27] reassess (${K.signal}): a cited fact (no-op or raised) never dismisses it off every approved surface; the same input with \`surfaces\` is addendum_required`, { skip: WIN_SKIP }, (t) => {
    const fx = secFx(t, { implWrites: { [K.path]: K.content } });
    ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api' })); ok(fx.cli('drive'));
    const sig = `${K.signal}@${K.path}`;
    const cited = (value) => ({ classifications: [{ signal_id: sig, facts: { [BOOLS[0]]: value }, evidence: { [BOOLS[0]]: `${K.path}:1` } }] });
    for (const value of [false, true]) {
      assert.deepEqual(refused(fx.gate('reassess', cited(value)), 'reassess_unclassified').out.unclassified, [sig], `fact ${value}`);
      assert.equal(fx.readState().security?.reassessed, undefined, `fact ${value}: no reassessment is recorded`);
    }
    // Twin, one field (`surfaces`): the surface at the signal's path closes it and its pairs need an addendum.
    const add = refused(fx.gate('reassess', { ...cited(false), surfaces: [{ boundary_id: 'added', kind: K.closer, path: K.path, principals: ['service'] }] }), 'addendum_required');
    assert.equal(add.out.outcome, 'ADD_CONTROLS');
    for (const c of K.controls) assert.ok(add.out.delta_pairs.includes(`added:${c}`), c);
  });
}

// ------------------------------------------------------------------ doc/code field parity

const SHIP_MD = new URL('../references/ship.md', import.meta.url);
/** Envelope keys every delivered event carries; the table row is named by the event. */
const ENVELOPE = ['event', 'event_id'];
/** The backticked field names of an event's row in ship.md's event table (read at test time). */
const documented = (event) => {
  const row = readFileSync(SHIP_MD, 'utf8').split('\n').find(l => l.startsWith(`| **${event}** |`));
  assert.ok(row, `ship.md has a ${event} row`);
  return [...new Set([...row.split('|')[2].matchAll(/`([a-z_]+)`/g)].map(m => m[1]))].filter(k => !ENVELOPE.includes(k)).sort();
};
/** The fields of `event` the code requires: each one whose removal makes `honoured` false (the full event must be honoured). */
const required = (event, honoured) => {
  assert.equal(honoured(event), true, `the probe event is honoured: ${J(event)}`);
  return Object.keys(event).filter(k => !ENVELOPE.includes(k)).filter(k => { const { [k]: _gone, ...rest } = event; return !honoured(rest); }).sort();
};

test('C13 doc/code parity: ship.md documents exactly the fields the code requires (SECURITY_ADDENDUM) or emits (SECURITY_REASSESSED)', { skip: WIN_SKIP }, (t) => {
  const pair = { boundary: 'b', control: 'VAPT-API-01', node: 'api', specs: [{ file: 'spec/x.test.mjs', name: 'n' }] };
  const stateWith = (e, coverage = []) => ({ run_id: 'run-1', config: { securityPolicy: 2, controlCoverage: coverage }, nodes: { api: { id: 'api', writes: ['spec'] } },
    authority: { through: 0, trusted: [J(e)], untrusted: [] } });
  const addendum = { run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'a1', authorized_by: 'owner', reason: 'r', pairs: [pair] };
  const addHonoured = (e) => AUTH.securityEvents(stateWith(e)).pairs.length === 1;
  assert.deepEqual(documented('SECURITY_ADDENDUM'), required(addendum, addHonoured), 'SECURITY_ADDENDUM');
  assert.equal(readFileSync(SHIP_MD, 'utf8').split('\n').some(l => l.startsWith(`| **${LEGACY_WAIVER}** |`)), false, 'ASTF-133: the retired waiver is no documented event');
  const fx = secFx(t, { surfaces: false });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('reassess', {}));
  const emitted = runStateEvents(fx.planFile).find(e => e.event === 'SECURITY_REASSESSED');
  assert.ok(emitted, 'the engine delivered a SECURITY_REASSESSED event');
  assert.deepEqual(documented('SECURITY_REASSESSED'), Object.keys(emitted).filter(k => !ENVELOPE.includes(k)).sort(), 'SECURITY_REASSESSED');
});

// ------------------------------------------------------------------ review rows

test('[S14] review: a missing pair row, a NOT_APPLICABLE row of an effective pair and NOT_TRIGGERED are refused; ASTF-133 (a): a legacy owner waiver line changes nothing', { skip: WIN_SKIP }, (t) => {
  const fx = built(secFx(t));
  const id = fx.ids[0];
  refused(fx.gate('review', secReview(fx, 'rx-1', { ids: fx.ids.slice(1) })), 'incomplete_contract');
  refused(fx.gate('review', secReview(fx, 'rx-1', { ids: [...fx.ids, id] })), 'incomplete_contract');
  refused(fx.gate('review', secReview(fx, 'rx-1', { over: { [id]: { outcome: 'NOT_APPLICABLE' } } })), 'security_row_escape');
  refused(fx.gate('review', secReview(fx, 'rx-1', { primary: { security_outcome: 'NOT_TRIGGERED' } })), 'security_outcome_escape');
  fx.appendRunState(waiver(fx, id)); // quiescent, owner-signed, this candidate: what an older engine honoured
  const na = refused(fx.gate('review', secReview(fx, 'rx-1', { over: { [id]: { outcome: 'NOT_APPLICABLE' } } })), 'security_row_escape');
  assert.notEqual(na.out.judgment_point, true, 'the same refusal as without the line');
  refused(fx.gate('review', secReview(fx, 'rx-1', { primary: { security_outcome: 'NOT_TRIGGERED' } })), 'security_outcome_escape');
  const S = fx.readState();
  assert.equal([...S.authority.trusted, ...S.authority.untrusted.map(u => u.line)].some(l => JSON.parse(l).event === LEGACY_WAIVER), false, 'the legacy line is not even classified');
  ok(fx.gate('review', secReview(fx, 'rx-1')), 'the pair is proven like any other');
});

test('[S15] review and ship-ready need a reassessment of the current tuple (reassess_stale); an empty assessment still reassesses', { skip: WIN_SKIP }, (t) => {
  const fx = secFx(t, { surfaces: false });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  refused(fx.gate('review', secReview(fx, 'rx-1')), 'reassess_stale');
  ok(fx.gate('reassess', {}));
  ok(fx.gate('review', secReview(fx, 'rx-1')));
  ok(fx.gate('ship-ready', {}));
});

test('[S18] a repair touching a pair spec file needs the second-opinion confirmation', { skip: WIN_SKIP }, (t) => {
  const fx0 = secFx(t);
  const fx = built(secFx(t, { behaviour: { fix: { write: { [SPEC_FILE]: specText(fx0.ids) + '// reviewed\n' } } } }));
  // ASTF-126: legacy run. In a new run the rewritten spec's pairs are unprovable before the confirmation (C11 above)
  asLegacyRun(fx);
  const cand = fx.candidate();
  const review = secReview(fx, 'rx-1', { primary: { outcome: 'FAIL', findings: [{ id: 'F1', severity: 'major', path: SPEC_FILE }] } });
  ok(fx.gate('review', { ...review, reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'fix', approach: 'fix it' }] },
    repair_prompt_file: fx.prompt('fix') }), `FAIL accepted on ${cand}`);
  ok(fx.cli('drive'), 'the repair runs');
  ok(fx.gate('reassess', {}), 'reassess the repaired candidate');
  const repaired = fx.candidate();
  refused(fx.gate('review', confirmReview('rx-1', repaired)), 'missing_second_opinion');
  ok(fx.gate('review', { ...confirmReview('rx-1', repaired), second_opinion: { route: 'codex', reviewer_identity: 'codex:gpt', candidate_id: repaired,
    checked_findings: ['F1'], outcome: 'PASS', evidence: 'F1 fixed' } }), 'with the second-opinion confirmation');
});

// ------------------------------------------------------------------ C6 freshness tuple

test('[S15] C6 each freshness part alone makes the reassessment stale; all unchanged is fresh', { skip: WIN_SKIP }, async (t) => {
  const fx = built(secFx(t));
  ok(fx.gate('review', secReview(fx, 'rx-1')));
  const base = fx.readState();
  const ship = async (extra = {}) => (await (await fx.engine()).gate({ ...fx.ctx(extra), gate: 'ship-ready', input: {} }));
  const restore = () => writeFileSync(fx.stateFile(), J(base));
  for (const part of ['candidate_id', 'plan_digest', 'catalog_digest']) {
    fx.editState((S) => { S.security.reassessed[part] = 'other'; });
    assert.equal((await ship()).code, 'reassess_stale', part);
    restore();
  }
  fx.editState((S) => { S.security.reassessed.addendum_set = ['add-0']; });
  assert.equal((await ship()).code, 'reassess_stale', 'addendum_set');
  restore();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'catalog-copy-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const moved = join(dir, 'controls.json');
  copyFileSync(new URL('../../vapt/controls.json', import.meta.url), moved);
  writeFileSync(moved, readFileSync(moved, 'utf8') + '\n');
  assert.equal((await ship({ catalogFile: moved })).code, 'reassess_stale', 'the installed catalog moved');
  writeFileSync(join(fx.repo, 'docs', 'in.txt'), 'changed'); // in the candidate, outside every node's fingerprints
  refused(fx.gate('ship-ready', {}), 'reassess_stale');
  writeFileSync(join(fx.repo, 'docs', 'in.txt'), 'input v1');
  ok(fx.gate('ship-ready', {}), 'all four parts unchanged');
});

// ------------------------------------------------------------------ reassess outcomes

test('[S16] reassess: an unclassified signal refuses; its classification admits; an out-of-contract path is REAPPROVAL and stops drive', { skip: WIN_SKIP }, (t) => {
  const fx = secFx(t, { implWrites: { 'src/mailer.ts': 'export const go = (m) => transporter.sendMail(m);\n' } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api' })); ok(fx.cli('drive'));
  const r = refused(fx.gate('reassess', {}), 'reassess_unclassified');
  assert.deepEqual(r.out.unclassified, ['mail-or-notification-send@src/mailer.ts']);
  ok(fx.gate('reassess', { classifications: [{ signal_id: 'mail-or-notification-send@src/mailer.ts', reason: 'test double, never sends' }] }));
  writeFileSync(join(fx.repo, 'docs', 'outside.md'), 'not in the Design Contract');
  const re = refused(fx.gate('reassess', {}), 'security_reapproval');
  assert.equal(re.out.judgment_point, true);
  const d = fx.cli('drive');
  assert.equal(d.status, 2);
  assert.ok(codes(d.out).includes('security_reapproval'), d.stdout);
  refused(fx.gate('review', secReview(fx, 'rx-1')), 'security_reapproval');
});

// ------------------------------------------------------------------ D5/D14: a ui run's own design-parity artifact is inside the Design Contract

const PARITY = '.specs/design-parity/T-1.md';
/** A built run (candidate carries `path`) up to the first reassess attempt; the file is written into the worktree after the impl node. */
const parityRun = (t, path, riskLabels) => {
  const fx = secFx(t, { riskLabels });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api' })); ok(fx.cli('drive'));
  mkdirSync(dirname(join(fx.repo, path)), { recursive: true });
  writeFileSync(join(fx.repo, path), 'parity artifact');
  return fx;
};

test('[D5] a ui run: its own design-parity artifact never raises out-of-plan-path; reassess is fresh and review is not refused for security', { skip: WIN_SKIP }, (t) => {
  const fx = parityRun(t, PARITY, ['ui']);
  const r = fx.gate('reassess', {});
  ok(r, 'reassess');
  assert.equal(r.out.code, 'reassessed', J(r.out));
  assert.equal(fx.readState().security.reapproval, undefined, 'no REAPPROVAL latched');
  const d = fx.cli('drive');
  assert.ok(!codes(d.out).includes('security_reapproval'), d.stdout);
  const rv = fx.gate('review', secReview(fx, 'rx-1'));
  ok(rv, 'review');
  assert.equal(rv.out.code, 'review_accepted', J(rv.out));
  assert.equal(fx.readState().security.reapproval, undefined, 'no REAPPROVAL after review');
  // ship-ready of a ui run additionally needs parity-measurements risk evidence (a separate fixture): not asserted here
});

test('[D5] the same artifact in a run WITHOUT the ui label still raises out-of-plan-path and latches REAPPROVAL', { skip: WIN_SKIP }, (t) => {
  const fx = parityRun(t, PARITY, undefined);
  const re = refused(fx.gate('reassess', {}), 'security_reapproval');
  assert.match(J(re.out), /out-of-plan-path/);
  assert.ok(fx.readState().security.reapproval, 'REAPPROVAL latched');
});

// One lookalike through the engine (ticket-id wiring); the other path spellings are a direct SP.reassess table in security-plan.test.mjs.
test('[D5] a ui run: another ticket parity file (.specs/design-parity/OTHER-1.md) is still out-of-plan-path (REAPPROVAL)', { skip: WIN_SKIP }, (t) => {
  const fx = parityRun(t, '.specs/design-parity/OTHER-1.md', ['ui']);
  const re = refused(fx.gate('reassess', {}), 'security_reapproval');
  assert.match(J(re.out), /out-of-plan-path/);
  assert.ok(fx.readState().security.reapproval, 'REAPPROVAL latched');
});

test('[D5] a ui run: a file below the artifact path as a directory is still out-of-plan-path (REAPPROVAL)', { skip: WIN_SKIP }, (t) => {
  const fx = parityRun(t, `${PARITY}/inner.md`, ['ui']);
  const re = refused(fx.gate('reassess', {}), 'security_reapproval');
  assert.match(J(re.out), /out-of-plan-path/);
  assert.ok(fx.readState().security.reapproval, 'REAPPROVAL latched');
});

test('[D5] requiredArtifacts: ui => its exact artifact, otherwise none; accepts an array or a Set', () => {
  assert.deepEqual(requiredArtifacts(['ui'], 'T-1'), [PARITY]);
  assert.deepEqual(requiredArtifacts(new Set(['api', 'ui']), 'T-1'), [PARITY]);
  assert.deepEqual(requiredArtifacts(['api'], 'T-1'), []);
  assert.deepEqual(requiredArtifacts([], 'T-1'), []);
  assert.deepEqual(requiredArtifacts(undefined, 'T-1'), []);
});

// ------------------------------------------------------------------ addenda

const ADD_SPEC = { file: 'spec2/add.test.mjs', name: 'payments:VAPT-ABUSE-04' };
const addSpecText = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n`
  + `test(${J(ADD_SPEC.name)}, () => { assert.ok(fs.existsSync('src/impl.txt'), 'not implemented'); });\n`;
const ADDENDUM = { run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'add-1', authorized_by: 'owner', reason: 'reassess ADD_CONTROLS',
  pairs: [{ boundary: 'payments', control: 'VAPT-ABUSE-04', node: 'extra', specs: [ADD_SPEC] }] };
const addFx = (t) => secFx(t, { extraNodes: [{ id: 'extra', writes: ['spec2'] }], behaviour: { extra: { write: { [ADD_SPEC.file]: addSpecText } } },
  testCommands: { unit: UNIT, unit2: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', ADD_SPEC.file], format: 'tap' } } });

test('[S8] [S5] a trusted addendum adds a pair that needs its own addendum RED, a row and a passing spec', { skip: WIN_SKIP }, (t) => {
  const fx = addFx(t);
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  fx.appendRunState(ADDENDUM);
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const r = refused(fx.gate('prove', {}), 'control_unproven');
  assert.deepEqual(unprovenIn(r), ['payments:VAPT-ABUSE-04'], 'no addendum RED yet');
  assert.ok(fx.readState().local_proof.spec_results.some(x => x.name === ADD_SPEC.name && x.status === 'pass'));
  heldBeforeReview(fx);
});

test('[S8] [S5] legacy run: a trusted addendum adds a pair that needs its own addendum RED, a row and a passing spec', { skip: WIN_SKIP }, (t) => {
  const fx = addFx(t);
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  fx.appendRunState(ADDENDUM);
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  asLegacyRun(fx); // the review row rule and ship-ready's own missing list
  refused(fx.gate('review', secReview(fx, 'rx-1')), 'incomplete_contract'); // no row for the addendum pair
  ok(fx.gate('review', secReview(fx, 'rx-1', { ids: [...fx.ids, 'payments:VAPT-ABUSE-04'] })));
  const r = refused(fx.gate('ship-ready', {}), 'control_unproven');
  assert.deepEqual(r.out.missing, ['payments:VAPT-ABUSE-04-spec'], 'no addendum RED yet');
  assert.ok(fx.readState().local_proof.spec_results.some(x => x.name === ADD_SPEC.name && x.status === 'pass'));
});

test('[G11] an addendum spec for a new capability that cannot load before it exists: no credit, and the pair is owed by the candidate pass', { skip: WIN_SKIP }, (t) => {
  const source = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { added } from '../src/added.mjs';\n`
    + `test(${J(ADD_SPEC.name)}, () => { assert.equal(added, 2); });\n`;
  const fx = secFx(t, { extraNodes: [{ id: 'extra', writes: ['spec2'] }], implWrites: { 'src/added.mjs': 'export const added = 2;\n' },
    behaviour: { extra: { write: { [ADD_SPEC.file]: source } } },
    testCommands: { unit: UNIT, unit2: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', ADD_SPEC.file], format: 'tap' } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  fx.appendRunState(ADDENDUM);
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  const r = fx.gate('red', { node: 'extra', command: 'unit2', addendum: 'add-1' });
  ok(r);
  assert.deepEqual([r.out.code, r.out.comparison], ['red_not_comparable', 'non_assertion_failure'], r.stdout);
  assert.equal(fx.readState().gates.red_addendum?.['add-1/extra'], undefined, 'nothing is credited');
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  ok(fx.gate('prove', {}));
});

test('[S5] the addendum RED is taken against its own spec before the implementation and lands in its own slot', { skip: WIN_SKIP }, (t) => {
  const fx = addFx(t);
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  fx.appendRunState(ADDENDUM);
  ok(fx.gate('red', { node: 'api', command: 'unit' }));
  refused(fx.gate('red', { node: 'extra', command: 'unit2', addendum: 'add-0' }), 'spec_unpinned');
  ok(fx.gate('red', { node: 'extra', command: 'unit2', addendum: 'add-1' }));
  assert.deepEqual(fx.readState().gates.red_addendum['add-1/extra'].specs, [ADD_SPEC]);
  assert.equal(fx.readState().gates.red.extra, undefined);
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  ok(fx.gate('prove', {}));
  refused(fx.gate('review', secReview(fx, 'rx-1')), 'incomplete_contract'); // no row for the addendum pair
  ok(fx.gate('review', secReview(fx, 'rx-1', { ids: [...fx.ids, 'payments:VAPT-ABUSE-04'] })));
  ok(fx.gate('ship-ready', {}));
});

test('[S17] an addendum appended after the review makes the review stale for ship-ready (security_review_stale)', { skip: WIN_SKIP }, (t) => {
  const fx = addFx(t);
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api', command: 'unit' })); ok(fx.cli('drive')); ok(fx.gate('reassess', {}));
  ok(fx.gate('review', secReview(fx, 'rx-1')));
  fx.appendRunState(ADDENDUM);
  refused(fx.gate('ship-ready', {}), 'reassess_stale');
  ok(fx.gate('reassess', {}));
  refused(fx.gate('ship-ready', {}), 'security_review_stale');
});

test('[S9] an addendum outside the contract or in conflict is a judgment', { skip: WIN_SKIP }, (t) => {
  const fx = addFx(t);
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  fx.appendRunState({ ...ADDENDUM, pairs: [{ ...ADDENDUM.pairs[0], node: 'api' }] }); // spec2/ is not under api's writes
  assert.equal(refused(fx.gate('reassess', {}), 'addendum_outside_contract').out.judgment_point, true);
  assert.ok(codes(fx.cli('status').out).includes('addendum_outside_contract'));
  const fx2 = addFx(t);
  ok(fx2.cli('init', { dag: fx2.dagFile })); ok(fx2.cli('drive'));
  fx2.appendRunState({ ...ADDENDUM, pairs: [{ boundary: fx2.cov[0].boundary, control: fx2.cov[0].control, node: 'extra', specs: [ADD_SPEC] }] });
  refused(fx2.gate('reassess', {}), 'addendum_conflict'); // a pair already effective
  assert.ok(codes(fx2.cli('status').out).includes('addendum_conflict'));
  const fx3 = addFx(t);
  ok(fx3.cli('init', { dag: fx3.dagFile })); ok(fx3.cli('drive'));
  fx3.appendRunState(ADDENDUM);
  ok(fx3.gate('red', { node: 'api', command: 'unit' })); ok(fx3.cli('drive'));
  ok(fx3.gate('reassess', {}), 'a valid addendum: no judgment');
  fx3.appendRunState({ ...ADDENDUM, reason: 'other bytes, same addendum_id' });
  refused(fx3.gate('reassess', {}), 'addendum_conflict');
});

// ------------------------------------------------------------------ C5 authority per event

const CANDIDATE_CLI = fileURLToPath(new URL('./candidate-id.mjs', import.meta.url));
/**
 * A proof command that appends `ev` to RUN-STATE once, while its proof attempt is live; '__CAND__'
 * in `ev` becomes the work tree's candidate id (so a waiver names the candidate it would waive).
 */
const appendingProof = (ev) => ({ cmd: process.execPath, args: ['-e', `const fs=require('fs');if(!fs.existsSync('../appended')){fs.writeFileSync('../appended','');`
  + `const c=JSON.parse(require('child_process').execFileSync(process.execPath,[${J(CANDIDATE_CLI)},'--repo','.','--base','HEAD','--exclude','.specs/plans/T-1.md','--exclude','session-log.md'],{encoding:'utf8'})).candidate_id;`
  + `const P='.specs/plans/T-1.md';fs.writeFileSync(P,fs.readFileSync(P,'utf8').replace('<!-- RUN-STATE:END -->',${J(J(ev))}.replace('__CAND__',c)+'\\n<!-- RUN-STATE:END -->'));}`] });
const extraNode = { extraNodes: [{ id: 'extra', writes: ['spec2'] }], behaviour: { extra: { write: { [ADD_SPEC.file]: addSpecText } } } };

for (const kind of ['SECURITY_ADDENDUM']) { // ASTF-133: the retired waiver has no untrusted path (it is never classified)
  const code = 'addendum_required';
  test(`[S10] C5 ${kind} appended while a proof runs is untrusted: ${code} (judgment); a distinct owner re-append is honoured`, { skip: WIN_SKIP }, (t) => {
    const ev = ADDENDUM;
    const fx = built(secFx(t, { ...extraNode, testCommands: { unit: UNIT, proof: appendingProof(ev) } }));
    fx.gate('prove', {}); // the proof appends the event while its attempt is live
    assert.ok(fx.readState().authority.untrusted.some(u => JSON.parse(u.line).event === kind), J(fx.readState().authority));
    const r = refused(fx.gate('review', secReview(fx, 'rx-1'), { prove: false }), code);
    assert.equal(r.out.judgment_point, true);
    assert.notEqual(fx.gate('ship-ready', {}).status, 0);
    const planted = runStateEvents(fx.planFile).find(e => e.event === kind);
    fx.appendRunState({ ...planted, reason: `${planted.reason} (re-appended once nothing was live)` });
    const after = fx.gate('review', secReview(fx, 'rx-1'), { prove: false });
    assert.notEqual(after.out.code, code, after.stdout);
    assert.equal(after.out.code, 'prove_required', after.stdout);
    assert.match(after.stdout, /control payments:VAPT-ABUSE-04 is not proven/, 'the now-trusted addendum added its pair, which the earlier proof never proved');
    refused(fx.gate('ship-ready', {}), 'reassess_stale'); // and moved the addendum set
  });

  test(`[S10] C5 ${kind} first seen in a rewritten RUN-STATE block is untrusted: ${code}`, { skip: WIN_SKIP }, (t) => {
    const fx = built(secFx(t, { ...extraNode, extraEvents: () => [{ event: 'NOTE', note: 'x' }] }));
    const ev = ADDENDUM;
    const text = readFileSync(fx.planFile, 'utf8');
    writeFileSync(fx.planFile, text.replace('"note":"x"', '"note":"y"').replace('<!-- RUN-STATE:END -->', J(ev) + '\n<!-- RUN-STATE:END -->'));
    const r = refused(fx.gate('review', secReview(fx, 'rx-1')), code);
    assert.equal(r.out.judgment_point, true);
  });
}

test('ASTF-133 (a): a legacy waiver line planted while a proof runs changes nothing: ship-ready decides as without it', { skip: WIN_SKIP }, (t) => {
  const ev = { run_id: 'run-1', event: LEGACY_WAIVER, boundary: 'orders-api', control: 'VAPT-API-01', candidate: '__CAND__', policy_version: 2, authorized_by: 'owner', reason: 'accepted risk' };
  const fx = built(secFx(t, { ...extraNode, testCommands: { unit: UNIT, proof: appendingProof(ev) } }));
  ok(fx.gate('review', secReview(fx, 'rx-1')));
  fx.gate('ship-ready', {}); // the proof appends the legacy line while its attempt is live
  assert.ok(runStateEvents(fx.planFile).some(e => e.event === LEGACY_WAIVER), 'the line is in RUN-STATE');
  const r = fx.gate('ship-ready', {});
  assert.notEqual(r.out?.code, 'waiver_unauthorized', r.stdout);
  ok(r, 'no refusal for an ignored line');
});

test('ASTF-133 (a): a legacy waiver for an unproven pair, planted while the proof runs, leaves exactly control_unproven with the same missing', { skip: WIN_SKIP }, (t) => {
  const skipped = secFx(t).ids[3], [boundary, control] = [skipped.slice(0, skipped.lastIndexOf(':')), skipped.slice(skipped.lastIndexOf(':') + 1)];
  const ev = { run_id: 'run-1', event: LEGACY_WAIVER, boundary, control, candidate: '__CAND__', policy_version: 2, authorized_by: 'owner', reason: 'accepted risk' };
  const fx = built(secFx(t, { ...extraNode, implWrites: { 'src/skip.txt': skipped }, testCommands: { unit: UNIT, proof: appendingProof(ev) } }));
  const planted = () => runStateEvents(fx.planFile).some(e => e.event === LEGACY_WAIVER);
  assert.equal(planted(), false, 'not there before the proof');
  const first = refused(fx.gate('prove', {}), 'control_unproven'); // the proof appends the line while its attempt is live
  assert.equal(planted(), true, 'appended by the live proof');
  assert.deepEqual(unprovenIn(first), [skipped], first.stdout);
  const failure = fx.readState().proof_failures.at(-1).id; // and with the line already in RUN-STATE, a diagnosed re-run
  const again = refused(fx.gate('prove', { proof_diagnosis: { failure, classification: 'transient_infrastructure', diagnosis: 'a re-run to read the line', remediation: 'none' } }), 'control_unproven');
  assert.deepEqual(unprovenIn(again), unprovenIn(first), again.stdout);
  heldBeforeReview(fx);
});

test('[S10] C5 a worker that appends a SECURITY_ADDENDUM or a retired waiver line is an ownership violation and never honoured', { skip: WIN_SKIP }, (t) => {
  for (const kind of [LEGACY_WAIVER, 'SECURITY_ADDENDUM']) {
    const ev = kind === LEGACY_WAIVER ? { run_id: 'run-1', event: kind, boundary: 'orders-api', control: 'VAPT-API-01', candidate: 'x', policy_version: 2,
      authorized_by: 'owner', reason: 'r' } : ADDENDUM;
    const fx = secFx(t, { ...extraNode, behaviour: { ...extraNode.behaviour, impl: { write: { 'src/impl.txt': 'done' }, appendEvent: ev } } });
    ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api' }));
    const d = fx.cli('drive');
    assert.equal(d.status, 2, d.stdout);
    assert.ok(codes(d.out).some(c => /ownership|node_failed/.test(c)), d.stdout);
    assert.ok(runStateEvents(fx.planFile).some(e => e.event === kind));
    assert.ok(!fx.readState().authority.trusted.some(l => JSON.parse(l).event === kind), `${kind} never trusted`);
  }
});

// ------------------------------------------------------------------ C1 meta (executed)

/** A policy-2 decision context built from pure state (what securityContext derives), for the pure refusal rows. */
const PSPEC = { file: 'spec/sec.test.mjs', name: 'p' }, PSPEC2 = { file: 'spec/sec.test.mjs', name: 'q' };
const P1 = { boundary: 'GET /a/:id', control: 'VAPT-API-01', node: 'api', specs: [PSPEC] };
const pureS = ({ trusted = [], untrusted = [], reassessed, chain = [] } = {}) => ({ run_id: 'run-1', plan_digest: 'sha256:p',
  config: { securityPolicy: 2, controlCoverage: [P1] }, nodes: { api: { id: 'api', writes: ['spec'] }, web: { id: 'web', writes: ['web'] } },
  authority: { through: 0, trusted: trusted.map(e => J(e)), untrusted: untrusted.map(e => ({ line: J(e), seq: 1 })) },
  security: reassessed ? { reassessed } : undefined, review_chain: chain });
const pureSec = (S, { catalogOk = true, candidate = 'c1' } = {}) => {
  const events = AUTH.securityEvents(S);
  return { catalog: catalogOk ? { ok: true, digest: 'sha256:cat' } : { ok: false, code: 'catalog_missing', reasons: [] }, events,
    tuple: { candidate_id: candidate, plan_digest: S.plan_digest, catalog_digest: 'sha256:cat', addendum_set: events.addenda.map(a => a.addendum_id).sort() } };
};
const PADD = (over = {}) => ({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'add-1', authorized_by: 'owner', reason: 'r',
  pairs: [{ boundary: 'POST /b', control: 'VAPT-API-02', node: 'api', specs: [PSPEC2] }], ...over });
const PWAIVE = { run_id: 'run-1', event: LEGACY_WAIVER, boundary: 'GET /a/:id', control: 'VAPT-API-01', candidate: 'c1', policy_version: 2, authorized_by: 'owner', reason: 'r' };
const TUPLE = { candidate_id: 'c1', plan_digest: 'sha256:p', catalog_digest: 'sha256:cat', addendum_set: [] };
const codeOf = (r) => r?.code ?? (r?.ok === true ? 'ok' : null);
const rowsPrimary = (over = {}) => ({ rule_rows: [{ subject_id: 'GET /a/:id:VAPT-API-01', outcome: 'PASS', evidence: 'e' }], security_outcome: 'PASS', ...over });
const PASSREC = (cov) => [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', ...(cov ? { security_coverage: cov } : {}) }];

test('[S10] ASTF-133 (a) pure: a legacy waiver line, trusted and owner-signed or untrusted, changes no security decision', () => {
  const na = rowsPrimary({ rule_rows: [{ subject_id: 'GET /a/:id:VAPT-API-01', outcome: 'NOT_APPLICABLE', evidence: 'e' }] });
  for (const S of [pureS({ trusted: [PWAIVE] }), pureS({ untrusted: [PWAIVE] })]) {
    assert.equal(securityRefusal(pureSec(S)), securityRefusal(pureSec(pureS())), 'no waiver_unauthorized, no other refusal');
    assert.equal(codeOf(securityRowsRefusal(na, pureSec(S))), 'security_row_escape');
    assert.equal(codeOf(securityRowsRefusal(rowsPrimary({ security_outcome: 'NOT_TRIGGERED' }), pureSec(S))), 'security_outcome_escape');
    assert.deepEqual(Object.keys(AUTH.securityEvents(S)).sort(), Object.keys(AUTH.securityEvents(pureS())).sort(), 'no waiver field derived');
  }
});

/** code -> [refusing case, accepting twin]: each a function returning a gate-like verdict (or null when nothing refuses). */
const C1_ROWS = {
  control_unproven: [() => gateShipReady({ state: shipS(), current: shipC(false) }), () => gateShipReady({ state: shipS(), current: shipC(true) })],
  catalog_unavailable: [() => securityRefusal(pureSec(pureS(), { catalogOk: false })), () => securityRefusal(pureSec(pureS()))],
  addendum_conflict: [() => securityRefusal(pureSec(pureS({ trusted: [PADD({ pairs: [{ ...PADD().pairs[0], boundary: 'GET /a/:id', control: 'VAPT-API-01' }] })] }))),
    () => securityRefusal(pureSec(pureS({ trusted: [PADD()] })))],
  addendum_outside_contract: [() => securityRefusal(pureSec(pureS({ trusted: [PADD({ pairs: [{ ...PADD().pairs[0], node: 'web' }] })] }))),
    () => securityRefusal(pureSec(pureS({ trusted: [PADD()] })))],
  addendum_required: [() => securityRefusal(pureSec(pureS({ untrusted: [PADD()] }))), () => securityRefusal(pureSec(pureS({ trusted: [PADD()] })))],
  reassess_stale: [() => reassessRefusal(pureS({ reassessed: { ...TUPLE, candidate_id: 'c0' } }), pureSec(pureS())),
    () => reassessRefusal(pureS({ reassessed: TUPLE }), pureSec(pureS()))],
  security_review_stale: [() => coverageRefusal(pureS({ chain: PASSREC({ catalog_digest: 'sha256:old', addendum_set: [] }) }), pureSec(pureS())),
    () => coverageRefusal(pureS({ chain: PASSREC({ catalog_digest: 'sha256:cat', addendum_set: [] }) }), pureSec(pureS()))],
  security_row_escape: [() => securityRowsRefusal(rowsPrimary({ rule_rows: [{ subject_id: 'GET /a/:id:VAPT-API-01', outcome: 'NOT_APPLICABLE', evidence: 'e' }] }), pureSec(pureS())),
    () => securityRowsRefusal(rowsPrimary({ rule_rows: [{ subject_id: 'GET /a/:id:VAPT-API-01', outcome: 'PASS', evidence: 'e' }] }), pureSec(pureS()))],
  security_outcome_escape: [() => securityRowsRefusal(rowsPrimary({ security_outcome: 'NOT_TRIGGERED' }), pureSec(pureS())),
    () => securityRowsRefusal(rowsPrimary({ security_outcome: 'PASS' }), pureSec(pureS()))],
  // F12a: a disputed dropped pair; the twin differs by one trusted SECURITY_ADDENDUM that makes it effective again.
  security_na_disputed: [() => disputedRefusal({ ...pureS(), security: { disputed_na: ['POST /b:VAPT-API-02'] } }, pureSec(pureS())),
    () => disputedRefusal({ ...pureS({ trusted: [PADD()] }), security: { disputed_na: ['POST /b:VAPT-API-02'] } }, pureSec(pureS({ trusted: [PADD()] })))],
};
// ASTF-165: one field: the secrets source (missing) / its command's result (unproven)
const checkS = (securityChecks) => ({ authority_model: 2, security_checks: 1, config: { securityPolicy: 2, securityChecks } });
const ALL_CHECKS = { sca: { notApplicable: 'n' }, secrets: { command: 'scan' }, sast: { notApplicable: 'n' } };
Object.assign(C1_ROWS, {
  security_check_missing: [() => checkMissingRefusal(checkS({ sca: ALL_CHECKS.sca, sast: ALL_CHECKS.sast }), []), () => checkMissingRefusal(checkS(ALL_CHECKS), [])],
  security_check_unproven: [() => checkUnprovenRefusal(checkS(ALL_CHECKS), { commands: [{ name: 'scan', result: 'fail' }] }), () => checkUnprovenRefusal(checkS(ALL_CHECKS), { commands: [{ name: 'scan', result: 'pass' }] })],
});
const shipS = () => ({ ticket: 'AIS-1', pinned_exclusions: ['.specs/plans/AIS-1.md', 'session-log.md'], review_chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: 'c1' }],
  local_proof: { candidate_id: 'c1', commands: [{ cmd: 'node', result: 'pass' }] } });
const shipC = (proven) => ({ candidate_id: 'c1', exclusions: ['.specs/plans/AIS-1.md', 'session-log.md'], artifact_digests: {}, control_pairs: [{ boundary: 'GET /a/:id', control: 'VAPT-API-01', proven }] });
/** Codes reachable only through the engine CLI: [code, async (t) => [refusing result code, accepting twin result code]]. */
const C1_CLI = {
  security_policy_required: (t) => { // one field: the START timestamp
    const late = fixture(t, { startAt: iso(CUT) }), early = fixture(t, { startAt: iso(CUT - 1000) });
    const a = late.cli('init', { dag: late.dagFile }), b = early.cli('init', { dag: early.dagFile });
    return [/run-engine: (\w+):/.exec(a.stderr)?.[1], b.status === 0 ? 'ok' : b.stderr];
  },
  security_pairs_mismatch: (t) => { // one field: the narrative pairs line
    const bad = secFx(t, { surfaces: false, narrative: (sel) => SP.renderSection3a(sel).replace(/security-pairs sha256:[0-9a-f]{64}/, 'security-pairs sha256:' + '0'.repeat(64)) });
    const good = secFx(t, { surfaces: false });
    const a = bad.cli('init', { dag: bad.dagFile }), b = good.cli('init', { dag: good.dagFile });
    return [/run-engine: (\w+):/.exec(a.stderr)?.[1], b.status === 0 ? 'ok' : b.stderr];
  },
  reassess_unclassified: (t) => { // one shared fixture, one field: classifications
    const fx = secFx(t, { implWrites: { 'src/mailer.ts': 'export const go = (m) => transporter.sendMail(m);\n' } });
    ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api' })); ok(fx.cli('drive'));
    const cls = { classifications: [{ signal_id: 'mail-or-notification-send@src/mailer.ts', reason: 'test double' }] };
    const a = fx.gate('reassess', {}), b = fx.gate('reassess', cls);
    return [a.out?.code, b.out?.code === 'reassessed' ? 'ok' : b.stdout];
  },
  security_reapproval: (t) => { // the same fixture, one field: a changed path outside the Design Contract
    const fx = secFx(t);
    ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.gate('red', { node: 'api' })); ok(fx.cli('drive'));
    const b = fx.gate('reassess', {});
    writeFileSync(join(fx.repo, 'docs', 'outside.md'), 'x');
    const a = fx.gate('reassess', {});
    return [a.out?.code, b.out?.code === 'reassessed' ? 'ok' : b.stdout];
  },
};

test('C1 meta: every ENGINE_SECURITY_CODES code executes a refusing case and an accepting twin differing in one field', { skip: WIN_SKIP }, async (t) => {
  assert.deepEqual([...Object.keys(C1_ROWS), ...Object.keys(C1_CLI)].sort(), [...ENGINE_SECURITY_CODES].sort(), 'the table is keyed by exactly the codes');
  for (const [code, [refuse, accept]] of Object.entries(C1_ROWS)) {
    assert.equal(codeOf(refuse()), code, `${code}: the refusing case`);
    const twin = accept();
    assert.ok(twin === null || twin.ok === true || codeOf(twin) !== code, `${code}: the accepting twin is not refused with it (${J(twin)})`);
  }
  for (const [code, run] of Object.entries(C1_CLI)) {
    const [refusedCode, accepted] = await run(t);
    assert.equal(refusedCode, code, `${code}: the refusing case (CLI)`);
    assert.equal(accepted, 'ok', `${code}: the accepting twin (CLI)`);
  }
});

// ------------------------------------------------------------------ ASTF-139: light tasks under policy 2

/** A policy-2 run whose approved plan records the classification (the way the plan skill writes it), approved after the debate cutoff. */
function lightFx(t, { startAt = '2026-12-05T00:00:00Z', cx = 'low', final = 'STANDARD', surfaces = false, policyLine = '', decl = false, implWrites, afterEnd = false, attest, ...more } = {}) {
  const fx = secFx(t, { ...more, surfaces, implWrites, startAt, narrative: (sel) => `${SP.renderSection3a(sel)}\nFLOOR_LINE\nCX_LINE` });
  if (decl) { mkdirSync(join(fx.repo, '.ship-ticket'), { recursive: true }); writeFileSync(join(fx.repo, '.ship-ticket/risk-paths.json'), J({ version: 1, classes: [{ name: 'ledger', floor: 'ELEVATED', globs: ['src/ledger/**'] }] }));
    spawnSync('git', ['add', '-A'], { cwd: fx.repo }); spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'decl'], { cwd: fx.repo }); }
  const base = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).stdout.trim().slice(0, 12);
  const floor = `${policyLine}risk-floor: floor=STANDARD; classes=none; claimed=${final}; ai=${final}; final=${final}; paths=1; matched=0; base=${base}; head=planned; declaration=none`;
  const text = readFileSync(fx.planFile, 'utf8');
  const rec = `${floor}\nclassification: complexity=${cx}\n`;
  const narrative = text.slice(0, text.indexOf(BEGIN)).replace('FLOOR_LINE', afterEnd ? '' : floor).replace('CX_LINE', afterEnd ? '' : `classification: complexity=${cx}`);
  const tail = afterEnd ? rec : ''; // the record lines AFTER the run-state block: not part of the approved narrative head
  const start = { run_id: 'run-1', event: 'START', timestamp: startAt, approved_plan_digest: narrativeDigest(`${narrative}${BEGIN}\n${END}\n${tail}`), ...(attest ? { debate_attestation_sha256: attest } : {}) };
  writeFileSync(fx.planFile, `${narrative}${BEGIN}\n${J(start)}\n${END}\n${tail}`);
  return fx;
}
test('ASTF-139: a plan that owes a planning debate cannot start without VALID debate evidence, whatever the entry point; a placeholder or forged record is refused at init', { skip: WIN_SKIP }, (t) => {
  const initErr = (o) => { const fx = lightFx(t, o); const r = fx.cli('init', { dag: fx.dagFile }); assert.equal(r.status, 1, JSON.stringify(o) + r.stdout + r.stderr); return r.stderr; };
  const PH = `sha256:${'a'.repeat(64)}`, MARK = 'debate_policy: 2\n';
  assert.match(initErr({ cx: 'high' }), /debate_policy_missing/, 'high complexity, no debate_policy');
  assert.match(initErr({ final: 'ELEVATED' }), /debate_policy_missing/, 'ELEVATED, no debate_policy');
  assert.match(initErr({ cx: 'medium' }), /debate_policy_missing/, 'medium (full treatment), no debate_policy');
  assert.match(initErr({ cx: 'high', policyLine: MARK }), /debate_attestation_(missing|invalid)/, 'debate_policy: 2 with no attestation');
  assert.match(initErr({ cx: 'high', policyLine: MARK, attest: PH }), /debate_(attestation|evidence)_\w+/, 'a placeholder attestation hash is refused: the marker alone is no evidence');
  assert.match(initErr({ policyLine: MARK, attest: PH }), /debate_(attestation|evidence)_\w+/, 'even a light plan that claims a debate must show valid evidence');
});

// Exercise the actual retain -> START -> init path with one verified read-only
// response, or an otherwise valid, fully hash-bound skip carrying no challenge.
function withDebate(t, fx, { retain = true, skip = false } = {}) {
  const id = 'debate-T-1-20261205T0000Z';
  const plan = readFileSync(fx.planFile, 'utf8');
  const outcome = skip ? 'SKIPPED' : 'CONVERGED';
  const disp = BRIEF.serializeDispositions({ v: 1, debate_id: id, outcome, carrier_degraded: false, degradation_ack: null,
    exception: skip ? { kind: 'SKIPPED', reason: 'owner requested a skip', scope: 'this ticket', ack: BRIEF.SKIP_ACK } : null, dispositions: [] });
  const narrative = `${plan.slice(0, plan.indexOf(BEGIN))}\n## 7. Cross-model planning debate\n\n${disp}\n\n`;
  const D = BRIEF.planDigest(`${narrative}${BEGIN}\n${END}\n`);
  const from = mkdtempSync(join(tmpdir(), 'dbg-bundle-')); t.after(() => rmSync(from, { recursive: true, force: true }));
  const workdir = realpathSync(fx.repo);
  const rounds = [];
  const final = skip ? null : { request_id: 'challenge-1', plan_version: 'v1', plan_digest: D, verdict: 'AGREE' };
  if (final) {
    const files = {}, sha256 = {};
    const put = (key, name, text) => {
      writeFileSync(join(from, name), text);
      files[key] = name;
      sha256[key] = 'sha256:' + createHash('sha256').update(text).digest('hex');
    };
    put('brief', 'brief.txt', `request_id: challenge-1\nplan_version: v1\nplan_digest: ${D}\n\nChallenge the plan.\n`);
    put('result', 'result.json', J({ schema: 1, workdir, sandbox: 'read-only', threadId: 'thread-1', status: 'completed', exitCode: 0,
      finalMessage: JSON.stringify({ v: 1, ...final, findings: [] }) }));
    put('events', 'events.jsonl', '{"type":"thread.started"}\n');
    rounds.push({ n: 1, ...final, status: 'completed', session_id: 'thread-1', read_only: true, exit_code: 0, out_dir: from,
      started_at: '2026-12-04T23:55:00Z', ended_at: '2026-12-04T23:56:00Z', files, sha256 });
  }
  const att = { v: 1, debate_id: id, ticket: 'T-1', policy: 2, outcome, plan_version: 'v1', plan_digest: D, workdir, workdir_kind: 'repo',
    host: { agent: 'claude', identity: 'claude:opus-5-5' }, carrier: { agent: 'codex', kind: 'codex_relay', identity: 'codex:gpt-5.5', degraded: false },
    metrics: { rounds: rounds.length, calls: rounds.length, minutes: rounds.length, started_at: rounds[0]?.started_at ?? null, ended_at: rounds[0]?.ended_at ?? null },
    contract_recheck: 'not_applicable', findings: [], rounds, final, limit: null, incomplete_review: false };
  const line = BRIEF.serializeAttestation(att);
  const hash = 'sha256:' + createHash('sha256').update(line).digest('hex');
  const start = { run_id: 'run-1', event: 'START', timestamp: '2026-12-05T00:00:00Z', approved_plan_digest: D, debate_attestation_sha256: hash };
  const text = `${narrative}${BEGIN}\n${J(start)}\n${line}\n${END}\n`;
  writeFileSync(fx.planFile, text);
  if (retain) {
    const common = resolve(fx.repo, spawnSync('git', ['-C', fx.repo, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).stdout.trim());
    const r = BRIEF.retainBundle(text, { from, to: BRIEF.debateLocator(common, 'T-1', id), root: common, repo: fx.repo });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
  }
  return fx;
}

test('ASTF-139: an acknowledged SKIPPED record never supplies the mandatory challenge at init', { skip: WIN_SKIP }, (t) => {
  for (const options of [{ cx: 'high' }, { final: 'ELEVATED' }, { surfaces: true }, {}]) {
    const fx = withDebate(t, lightFx(t, { ...options, policyLine: 'debate_policy: 2\n' }), { skip: true });
    const r = fx.cli('init', { dag: fx.dagFile });
    if (Object.keys(options).length) {
      assert.equal(r.status, 1, JSON.stringify(options) + r.stdout + r.stderr);
      assert.match(r.stderr, /debate_evidence_missing|planning_debate_missing/);
    } else {
      ok(r, 'low STANDARD needs no challenge');
      assert.equal(fx.readState().classification.debate_attested, false);
    }
  }
});

test('ASTF-140 (ASTF-139 residual): a plan that owes a debate and carries VALID, retained debate evidence starts through the real engine init and is credited with it; the same plan without the retained bundle is refused', { skip: WIN_SKIP }, (t) => {
  const fx = withDebate(t, lightFx(t, { cx: 'high', policyLine: 'debate_policy: 2\n' }));
  ok(fx.cli('init', { dag: fx.dagFile }), 'init with verified debate evidence');
  const S = fx.readState();
  assert.equal(S.classification.complexity, 'high');
  assert.equal(S.classification.debate_attested, true, 'the verified evidence is what credits the debate (never the policy marker)');
  const sr = fx.cli('gate ship-ready', {});
  assert.ok(!/planning_debate_missing/.test(sr.stdout + sr.stderr), 'ship-ready no longer owes the debate: ' + sr.stdout);
  const bare = withDebate(t, lightFx(t, { cx: 'high', policyLine: 'debate_policy: 2\n' }), { retain: false });
  const r = bare.cli('init', { dag: bare.dagFile });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /debate_evidence_\w+/, 'no retained bundle: refused, not trusted');
});

const oneReviewSec = (fx, rx) => { const r = secReview(fx, rx); delete r.second_opinion; return r; };

test('ASTF-139: a real policy-2 run with an evidenced EMPTY selection and a recorded low + STANDARD classification reaches SHIP_READY with ONE reviewer, and every security obligation still applies', { skip: WIN_SKIP }, (t) => {
  const fx = lightFx(t);
  ok(fx.cli('init', { dag: fx.dagFile }), 'init: policy 2 binds, the light plan owes no debate');
  assert.equal(fx.readState().classification.complexity, 'low');
  ok(fx.cli('drive')); ok(fx.cli('drive'));
  refused(fx.gate('review', oneReviewSec(fx, 'rx-1')), 'reassess_stale'); // the security reassessment is still required before review
  ok(fx.gate('reassess', {}), 'reassess');
  ok(fx.gate('review', oneReviewSec(fx, 'rx-1')), 'one reviewer is enough');
  ok(fx.gate('ship-ready', {}), 'SHIP_READY');
});

test('ASTF-139: a low narrative with a sensitive DAG and no debate policy retains only pre-cutoff compatibility', { skip: WIN_SKIP }, (t) => {
  const cutoff = BRIEF.DEBATE_POLICY_CUTOFF;
  const legacy = lightFx(t, { surfaces: true, startAt: new Date(Date.parse(cutoff) - 1).toISOString() });
  ok(legacy.cli('init', { dag: legacy.dagFile }), 'pre-policy START');
  const current = lightFx(t, { surfaces: true, startAt: cutoff });
  const result = current.cli('init', { dag: current.dagFile });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /planning_debate_missing/);
});

test('ASTF-139: a sensitive policy-2 selection (bound pairs) is not light even when the plan records low: it cannot start without verified debate evidence', { skip: WIN_SKIP }, (t) => {
  const fx = lightFx(t, { surfaces: true });
  const r = fx.cli('init', { dag: fx.dagFile });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /planning_debate_missing/, 'bound pairs make the DAG sensitive: no start without verified debate evidence');
});

test('ASTF-139: a light plan with no planning debate that the changed paths raise to ELEVATED cannot ship: two reviews and planning_debate_missing', { skip: WIN_SKIP }, (t) => {
  const fx = lightFx(t, { decl: true, implWrites: { 'src/ledger/entry.txt': 'g' } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.cli('drive')); ok(fx.gate('reassess', {}));
  refused(fx.gate('review', oneReviewSec(fx, 'rx-1')), 'missing_second_opinion'); // reclassified up: the single review is refused
  assert.equal(fx.readState().classification.severity, 'ELEVATED');
  ok(fx.gate('review', secReview(fx, 'rx-1')), 'two reviews');
  const ship = fx.gate('ship-ready', {});
  assert.equal(ship.status, 2, ship.stdout);
  assert.ok(ship.out.reasons.includes('planning_debate_missing'), 'the raise owes the debate the plan never had: ' + ship.stdout);
});

test('ASTF-140: the post-START challenge is verified and recorded by the engine, and only then does ship-ready stop owing the debate; START and the plan are unchanged', { skip: WIN_SKIP }, (t) => {
  const fx = lightFx(t, { decl: true, implWrites: { 'src/ledger/entry.txt': 'g' } });
  const dir = mkdtempSync(join(tmpdir(), 'challenge-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = (input) => { const f = join(dir, 'c.json'); writeFileSync(f, J(input)); return fx.cli('challenge', { input: f }); };
  ok(fx.cli('init', { dag: fx.dagFile }));
  const digest = fx.readState().plan_digest, plan = readFileSync(fx.planFile, 'utf8').split(BEGIN)[0];
  const answer = (over = {}) => J({ v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: digest, verdict: 'AGREE', findings: [], ...over });
  const input = (over = {}) => ({ objective: digest, authorized_by: 'factory:supervisor', challenger: 'codex:codex-strong-5', response: answer(), ...over });
  refused(call(input()), 'challenge_not_owed');
  ok(fx.cli('drive')); ok(fx.cli('drive')); ok(fx.gate('reassess', {})); ok(fx.gate('review', secReview(fx, 'rx-1')), 'two reviews');
  assert.ok(fx.gate('ship-ready', {}).out.reasons.includes('planning_debate_missing'));
  refused(call(input({ objective: `sha256:${'0'.repeat(64)}` })), 'objective_mismatch');
  refused(call(input({ authorized_by: 'builder' })), 'actor_untrusted');
  refused(call(input({ challenger: fx.readState().builders[0].identity })), 'challenge_not_independent');
  refused(call(input({ response: answer({ plan_digest: `sha256:${'1'.repeat(64)}` }) })), 'debate_digest_mismatch');
  refused(call(input({ response: answer({ findings: [{ id: 'C1', status: 'maintained' }] }) })), 'debate_response_invalid');
  assert.ok(fx.gate('ship-ready', {}).out.reasons.includes('planning_debate_missing'), 'no refused call satisfies anything');
  ok(call(input()), 'recorded');
  const ship = fx.gate('ship-ready', {});
  assert.ok(!/planning_debate_missing/.test(ship.stdout), ship.stdout);
  assert.equal(readFileSync(fx.planFile, 'utf8').split(BEGIN)[0], plan);
  assert.equal(fx.readState().plan_digest, digest);
});

test('ASTF-140: requested changes persist the raise, need a recorded and carried-out correction before the next round, and cannot be dropped or relabelled by the AGREE', { skip: WIN_SKIP }, (t) => {
  const fx = lightFx(t, { decl: true, implWrites: { 'src/ledger/entry.txt': 'g' } });
  const dir = mkdtempSync(join(tmpdir(), 'challenge-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = (input) => { const f = join(dir, 'c.json'); writeFileSync(f, J(input)); return fx.cli('challenge', { input: f }); };
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive')); ok(fx.cli('drive'));
  const digest = fx.readState().plan_digest;
  const answer = (over = {}) => J({ v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: digest, verdict: 'AGREE', findings: [], ...over });
  const input = (over = {}) => ({ objective: digest, authorized_by: 'factory:supervisor', challenger: 'codex:codex-strong-5', response: answer(), ...over });
  ok(call(input({ response: answer({ verdict: 'CHANGES_REQUESTED', findings: [{ id: 'C1', status: 'new', severity: 'major' }] }) })), 'round 1 recorded');
  assert.equal(fx.readState().classification.severity, 'ELEVATED', 'the raise is persisted with the round');
  const second = (findings) => input({ response: answer({ request_id: 'post-start-2', plan_version: 'v2', findings }) });
  refused(call(second([])), 'challenge_correction_open'); // no round before the correction is recorded
  const bare = join(dir, 'bare.json'); writeFileSync(bare, J({ id: 'challenge-fix-1', objective: digest, authorized_by: 'factory:supervisor', node: 'impl', paths: ['src/extra.txt'], reason: 'paths only' }));
  { const probe = lightFx(t, { decl: true }); ok(probe.cli('init', { dag: probe.dagFile })); const d2 = probe.readState().plan_digest;
    const send = (v) => { const f = join(dir, 'p.json'); writeFileSync(f, J(v)); return f; };
    ok(probe.cli('drive'));
    const a2 = (over) => J({ v: 1, request_id: 'post-start-1', plan_version: 'v1', plan_digest: d2, verdict: 'AGREE', findings: [], ...over });
    const st = probe.readState(); writeFileSync(probe.stateFile(), J({ ...st, classification: { ...st.classification, complexity: 'medium' } }));
    ok(probe.cli('challenge', { input: send({ objective: d2, authorized_by: 'factory:x', challenger: 'codex:m', response: a2({ verdict: 'CHANGES_REQUESTED', findings: [{ id: 'C1', status: 'new', severity: 'major' }] }) }) }));
    ok(probe.cli('deviate', { input: send({ ...JSON.parse(readFileSync(bare, 'utf8')), objective: d2 }) }));
    refused(probe.cli('challenge', { input: send({ objective: d2, authorized_by: 'factory:x', challenger: 'codex:m', response: a2({ request_id: 'post-start-2', plan_version: 'v2', findings: [{ id: 'C1', status: 'confirmed' }] }) }) }), 'challenge_correction_open');
    // the useless record blocks nothing for good: work under another id corrects the round, and a failed repair of another kind does not hold it
    const note = join(dir, 'probe-fix.md'); writeFileSync(note, 'NODE=impl\n');
    ok(probe.cli('deviate', { input: send({ id: 'challenge-fix-1-r2', objective: d2, authorized_by: 'factory:x', node: 'impl', brief: note, reason: 'round 1' }) }));
    ok(probe.cli('drive'));
    const done = probe.readState(); writeFileSync(probe.stateFile(), J({ ...done, repairs: [...done.repairs, { id: 'other', kind: 'review', state: 'failed', writes: [] }] }));
    ok(probe.cli('challenge', { input: send({ objective: d2, authorized_by: 'factory:x', challenger: 'codex:m', response: a2({ request_id: 'post-start-2', plan_version: 'v2', findings: [{ id: 'C1', status: 'confirmed' }] }) }) }), 'recorded');
    const S = { repairs: [{ id: 'w', state: 'done' }, { id: 'p', state: 'replaced' }, { id: 'c', state: 'cancelled' }] }, last = { seq: 5 };
    assert.deepEqual([{ work: 'w', seq: 6 }, { work: 'w', seq: 4 }, { work: 'p', seq: 6 }, { work: 'c', seq: 6 }, { work: null, seq: 6 }].map((d) => correctionState(S, d, last)), ['done', null, 'replaced', 'cancelled', null], 'only done work recorded after the round corrects it');
    // a replaced correction whose successor was cancelled carried nothing out: the next round is refused
    const cut = probe.readState(); cut.challenges.pop(); cut.repairs = cut.repairs.map((r) => (r.kind === 'deviation' ? { ...r, state: r.id === 'deviation-challenge-fix-1-r2' ? 'replaced' : 'cancelled' } : r));
    cut.repairs.push({ id: 'successor', kind: 'deviation', state: 'cancelled', writes: [] }); writeFileSync(probe.stateFile(), J(cut));
    refused(probe.cli('challenge', { input: send({ objective: d2, authorized_by: 'factory:x', challenger: 'codex:m', response: a2({ request_id: 'post-start-2', plan_version: 'v2', findings: [{ id: 'C1', status: 'conceded' }] }) }) }), 'challenge_correction_open'); }
  const brief = join(dir, 'fix.md'); writeFileSync(brief, 'NODE=impl\n');
  const dev = join(dir, 'dev.json'); writeFileSync(dev, J({ id: 'challenge-fix-1', objective: digest, authorized_by: 'factory:supervisor', node: 'impl', brief, reason: 'challenge round 1' }));
  ok(fx.cli('deviate', { input: dev }));
  refused(call(second([])), 'challenge_correction_open'); // recorded, not yet carried out
  ok(fx.cli('drive'));
  refused(call(second([])), 'debate_open_finding');
  refused(call(second([{ id: 'C1', status: 'new', severity: 'minor' }])), 'debate_open_finding'); // never relabelled away
  ok(call(second([{ id: 'C1', status: 'conceded' }])), 'recorded');
  assert.equal(fx.readState().challenges.at(-1).verdict, 'AGREE');
});

test('ASTF-139: a trusted security addendum that adds an effective pair makes a recorded-light run sensitive: two reviewers', { skip: WIN_SKIP }, (t) => {
  const fx = lightFx(t, { extraNodes: [{ id: 'extra', writes: ['spec2'] }], behaviour: { extra: { write: { [ADD_SPEC.file]: addSpecText } } },
    testCommands: { unit: UNIT, unit2: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', ADD_SPEC.file], format: 'tap' } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  assert.equal(fx.cli('status').out.review_obligations.reviewers, 1, 'an evidenced empty selection is light');
  fx.appendRunState(ADDENDUM);
  ok(fx.cli('drive'));
  assert.equal(fx.cli('status').out.review_obligations.reviewers, 2, 'the addendum pair is effective: the run is sensitive');
});

test('ASTF-139: a recorded-light plan whose validated DAG shows a risk label or a high-complexity node cannot start without verified debate evidence; neither can one whose record lines sit outside the narrative head', { skip: WIN_SKIP }, (t) => {
  const initErr = (o) => { const fx = lightFx(t, o); const r = fx.cli('init', { dag: fx.dagFile }); assert.equal(r.status, 1, J(o) + r.stdout + r.stderr); return r.stderr; };
  assert.match(initErr({ riskLabels: ['payments'] }), /planning_debate_missing/, 'a ticket risk label');
  assert.match(initErr({ extraNodes: [{ id: 'x', writes: ['spec2'], risk: ['auth'] }] }), /planning_debate_missing/, 'a node risk label');
  assert.match(initErr({ extraNodes: [{ id: 'x', writes: ['spec2'], complexity: 'high' }] }), /planning_debate_missing/, 'a high-complexity node');
  assert.match(initErr({ afterEnd: true }), /planning_debate_missing|debate_policy_missing/, 'a record placed after RUN-STATE:END binds nothing');
});
