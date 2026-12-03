/**
 * ASTF-133 (B10; Claude backlog B-08): every authority line records a trusted actor class. `authorized_by` is a declaration
 * from a closed vocabulary (`owner` | `factory`, optional `:<detail>`); in a run initialized since ASTF-133 (authority_model 2)
 * a label outside it authorizes nothing. A factory RETRY is accepted for a routine new original review (probe P4: a drift RETRY
 * recorded `factory:bounded-retry`) under the review gate's unchanged rules, and refused after a recorded security failure of
 * the execution (engine-authority retryReserved). A security waiver, a test-kind waiver, a security addendum, a unit's RETRY
 * and a UNIT_CLEAR are reserved for the owner. Scope expansion is refused because no Factory event changes the plan, the DAG
 * or a write set. Fails on 690fb03: any non-empty label authorizes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { POSIX, fixture, passReview, primaryReview, secondOpinion } from './engine-test-fixture.mjs';
import { actorClass, authorizes, retryEvent, retryReserved, securityEvents, waiverState, observeAuthority } from './engine-authority.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment';
const codes = (r) => (r.out?.judgments ?? []).map(j => j.code);
const retryLine = (rx, predecessor, by) => ({ run_id: 'run-1', event: 'RETRY', review_execution: rx, predecessor, authorized_by: by });

test('B-08 probe P4: a factory-classed drift RETRY is accepted and recorded with its class; an unclassed label authorizes nothing', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
  rmSync(join(fx.repo, 'docs'), { recursive: true }); // the fixture's base commit is empty: drop its untracked input so the candidate is node a's work only
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.readState().authority_model, 2);
  assert.equal(fx.cli('drive').out.outcome, 'done');
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).status, 0);
  writeFileSync(join(fx.repo, 'src', 'a.txt'), 'hand edit after the freeze'); // post-freeze drift on node a's own output
  assert.ok(codes(fx.cli('drive')).includes('post_freeze_drift'));
  const c = fx.candidate();
  fx.appendRunState(retryLine('rx-2', 'rx-1', 'bench-owner'));
  assert.equal(fx.gate('review', passReview('rx-2', c)).out?.code, 'retry_unauthorized', 'a label outside the vocabulary authorizes nothing');
  fx.appendRunState(retryLine('rx-3', 'rx-1', 'factory:bounded-retry'));
  const accepted = fx.gate('review', passReview('rx-3', c));
  assert.equal(accepted.out?.code, 'review_accepted', accepted.stdout);
  assert.deepEqual(fx.readState().review_chain.find(r => r.kind === 'retry'), { review_execution: 'rx-3', kind: 'retry', predecessor: 'rx-1',
    authorized_by: 'factory:bounded-retry' }, 'the chain records the actor class');
});

test('B-08: after a recorded security failure a factory RETRY is refused and the owner\'s is accepted', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').out.outcome, 'done');
  const c = fx.candidate();
  const secFail = { review_execution: 'rx-1', kind: 'original', primary: primaryReview(c, { outcome: 'FAIL', security_outcome: 'FAIL',
    findings: [{ id: 'S1', severity: 'major', path: 'src/a.txt' }] }), second_opinion: secondOpinion(c),
    reconciliation: { dispositions: [{ finding_id: 'S1', source: 'primary', disposition: 'defer' }] } };
  assert.equal(fx.gate('review', secFail).out?.code, 'review_accepted');
  assert.equal(fx.readState().review_chain.at(-1).security_failed, true);
  writeFileSync(join(fx.repo, 'src', 'late.txt'), 'changed work');
  const c2 = fx.candidate();
  fx.appendRunState(retryLine('rx-2', 'rx-1', 'factory:bounded-retry'));
  assert.equal(fx.gate('review', passReview('rx-2', c2)).out?.code, 'retry_unauthorized');
  fx.appendRunState(retryLine('rx-2', 'rx-1', 'owner')); // the owner rescues the same execution id: the owner line wins
  assert.equal(fx.gate('review', passReview('rx-2', c2)).out?.code, 'review_accepted');
  assert.equal(retryReserved(fx.readState()), false, 'a new original starts a new execution');
});

test('B-08: an older state keeps its rule; a classed run reserves waivers, addenda and unit authority for the owner', () => {
  const legacy = { run_id: 'run-1' }, classed = { run_id: 'run-1', authority_model: 2 };
  assert.equal(authorizes(legacy, 'bench-owner'), true);
  assert.equal(authorizes(legacy, ''), false);
  assert.equal(authorizes(classed, 'bench-owner'), false);
  assert.equal(authorizes(classed, 'factory:bounded-retry'), true);
  assert.equal(authorizes(classed, 'factory', { reserved: true }), false);
  assert.equal(authorizes(classed, 'owner:ahmed', { reserved: true }), true);
  for (const bad of ['owner ', 'Owner', 'owner:', 'factory::x', 'factoryx', null, 1]) assert.equal(actorClass(bad), null, String(bad));
  const line = (e) => JSON.stringify(e);
  for (const [S, by, ok] of [[legacy, 'bench-owner', true], [classed, 'bench-owner', false], [classed, 'factory:bounded-retry', true], [classed, 'owner', true]]) {
    const st = { ...S, authority: { through: 0, trusted: [line(retryLine('rx-2', 'rx-1', by))], untrusted: [] } };
    assert.equal(Boolean(retryEvent(st, 'rx-2', 'rx-1').retry), ok, `${by} (${S.authority_model ?? 'legacy'})`);
    assert.equal(Boolean(retryEvent(st, 'rx-2', 'rx-1', { reserved: true }).retry), ok && (by === 'owner' || !S.authority_model), `unit RETRY ${by}`);
  }
  const covered = { ...classed, config: { controlCoverage: [{ boundary: 'b1', control: 'VAPT-API-01', node: 'a', specs: [] }] }, nodes: {} };
  const addendum = (by) => line({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'ad-1', authorized_by: by, reason: 'r',
    pairs: [{ boundary: 'b2', control: 'VAPT-API-02', node: 'a', specs: [] }] });
  const waiver = (by) => line({ run_id: 'run-1', event: 'SECURITY_WAIVER', policy_version: 2, candidate: 'c1', boundary: 'b1', control: 'VAPT-API-01', authorized_by: by, reason: 'r' });
  for (const [by, effective] of [['factory:security', false], ['owner', true]]) {
    const st = { ...covered, authority: { through: 0, trusted: [addendum(by), waiver(by)], untrusted: [] } };
    const sec = securityEvents(st);
    assert.ok(!/authorized by/.test(JSON.stringify(sec.conflicts)), 'an actor class is never a permanent conflict');
    assert.equal(sec.unclassed.length, effective ? 0 : 1, `addendum by ${by} is ${effective ? 'effective' : 'unclassed (adds nothing)'}`);
    const w = waiverState(st, sec, 'c1');
    assert.deepEqual(w.waived, effective ? ['b1:VAPT-API-01'] : [], `waiver by ${by}`);
    assert.deepEqual(w.unclassed, effective ? [] : ['b1:VAPT-API-01'], `a factory waiver is reported as unclassed (${by})`);
  }
});

test('B-08: while a finished attempt\'s leftover group is proven the same live group, nothing new is trusted (classed runs)', () => {
  const plan = (lines) => `# P\n<!-- RUN-STATE:BEGIN -->\n${lines.map(l => JSON.stringify(l) + '\n').join('')}<!-- RUN-STATE:END -->\n`;
  const fresh = () => ({ run_id: 'run-1', seq: 1, authority_model: 2, attempts: [{ attempt_id: 'x', status: 'exited', pgid: 4242, leftover_process: { pgid: 4242 } }] });
  const S = fresh();
  observeAuthority(S, plan([]), () => false, { leftoverLive: true });
  observeAuthority(S, plan([retryLine('rx-2', 'rx-1', 'owner')]), () => false, { leftoverLive: true });
  assert.deepEqual([S.authority.trusted.length, S.authority.untrusted.length], [0, 1], 'a live leftover group holds authority back');
  const T = fresh();
  observeAuthority(T, plan([]), () => false);
  observeAuthority(T, plan([retryLine('rx-2', 'rx-1', 'owner')]), () => false);
  assert.equal(T.authority.trusted.length, 1, 'gone (or not verified): the earlier rule');
});

test('B-08: a factory RETRY after an overflow FAIL, or one that would freeze a path outside every node\'s writes, is refused', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').out.outcome, 'done');
  const c = fx.candidate();
  const overflow = { review_execution: 'rx-1', kind: 'original', primary: primaryReview(c, { outcome: 'FAIL', overflow: true,
    findings: [{ id: 'F1', severity: 'major', path: 'src/a.txt' }] }), second_opinion: secondOpinion(c),
    reconciliation: { dispositions: [{ finding_id: 'F1', source: 'primary', disposition: 'defer' }] } };
  assert.equal(fx.gate('review', overflow).out?.code, 'review_terminal');
  writeFileSync(join(fx.repo, 'src', 'a.txt'), 'reworked');
  fx.appendRunState(retryLine('rx-2', 'rx-1', 'factory:bounded-retry'));
  assert.equal(fx.gate('review', passReview('rx-2', fx.candidate())).out?.code, 'retry_unauthorized', 'an overflow FAIL is the owner\'s');
  fx.appendRunState(retryLine('rx-3', 'rx-1', 'owner'));
  assert.equal(fx.gate('review', passReview('rx-3', fx.candidate())).out?.code, 'review_accepted');
  // a later moved candidate with a path outside every node's writes: a factory RETRY is refused, scope expansion is the owner's
  writeFileSync(join(fx.repo, 'src', 'extra.txt'), 'out of scope');
  fx.appendRunState(retryLine('rx-4', 'rx-3', 'factory:bounded-retry'));
  const out = fx.gate('review', passReview('rx-4', fx.candidate()));
  assert.equal(out.out?.code, 'retry_unauthorized', out.stdout);
  assert.match(out.stdout, /src\/extra\.txt/);
});

test('B-08 confirmation: a malformed non-owner addendum is never a lasting conflict; legacy RETRY attribution keeps the first match', () => {
  const classed = { run_id: 'run-1', authority_model: 2, config: { controlCoverage: [] }, nodes: {} };
  const bad = JSON.stringify({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: 'ad-1', authorized_by: 'factory', reason: 'r', pairs: [] });
  const sec = securityEvents({ ...classed, authority: { through: 0, trusted: [bad], untrusted: [] } });
  assert.deepEqual(sec.conflicts, [], 'a non-owner line is checked for its class first');
  assert.equal(sec.unclassed.length, 1);
  const lines = ['ahmed', 'owner'].map(by => JSON.stringify(retryLine('rx-2', 'rx-1', by)));
  assert.equal(retryEvent({ run_id: 'run-1', authority: { through: 0, trusted: lines, untrusted: [] } }, 'rx-2', 'rx-1').retry.authorized_by, 'ahmed',
    'a legacy run records the first match, as before');
  assert.equal(retryEvent({ run_id: 'run-1', authority_model: 2, authority: { through: 0, trusted: [JSON.stringify(retryLine('rx-2', 'rx-1', 'factory')), lines[1]], untrusted: [] } },
    'rx-2', 'rx-1').retry.authorized_by, 'owner', 'a classed run prefers the owner line');
});

test('B-08: the factory-RETRY scope check matches a glob write one way (never its ancestor)', async () => {
  const { globMatch } = await import('./engine-gates.mjs');
  assert.equal(globMatch('src/**/*.ts', 'src/sub/file.ts'), true);
  assert.equal(globMatch('src/**/*.ts', 'src/file.ts'), true);
  assert.equal(globMatch('src/**/*.ts', 'src'), false, 'a glob never covers its ancestor');
  assert.equal(globMatch('src/*.ts', 'src/sub/file.ts'), false);
  assert.equal(globMatch('src/gen/**', 'src/gen/a/b.txt'), true);
});

test('B-08: an addendum with an invalid id never blocks a classed run, and its diagnostic never interpolates the raw value', () => {
  const S = { run_id: 'run-1', authority_model: 2, config: { controlCoverage: [] }, nodes: {} };
  const weird = JSON.stringify({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: { toString: 'x' }, authorized_by: 'factory', reason: 'r', pairs: [] });
  const untrustedWeird = JSON.stringify({ run_id: 'run-1', event: 'SECURITY_ADDENDUM', addendum_id: '../bad', authorized_by: 'owner', reason: 'r', pairs: [] });
  const sec = securityEvents({ ...S, authority: { through: 0, trusted: [weird], untrusted: [{ line: untrustedWeird, seq: 1 }] } });
  assert.equal(sec.unclassed[0].addendum_id, null);
  assert.match(sec.unclassed[0].reason, /invalid addendum_id/);
  assert.deepEqual(sec.forged.addenda, [], 'an untrusted line with an invalid id awaits nothing');
});

test('B-08 probe P4 on a run with RED specs: the spec file is in scope (the succession set), so the factory drift RETRY is accepted', { skip: WIN_SKIP }, async (t) => {
  const { mkdirSync } = await import('node:fs');
  const SPEC = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\n`
    + `test('fails on assertion', () => { assert.equal(existsSync('src/p.txt'), true); });\n`;
  const fx = fixture(t, { commit: true, config: { testCommands: { unit: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'spec/red.test.mjs'], format: 'tap' } } },
    nodes: [{ id: 'r', writes: ['src/r.txt'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'p', deps: ['r'], writes: ['src/p.txt'] }],
    behaviour: { r: { write: { 'src/r.txt': 'r1' } }, p: { write: { 'src/p.txt': 'p1' } } } });
  rmSync(join(fx.repo, 'docs'), { recursive: true });
  mkdirSync(join(fx.repo, 'spec'), { recursive: true });
  writeFileSync(join(fx.repo, 'spec', 'red.test.mjs'), SPEC);
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  fx.cli('drive');
  assert.equal(fx.gate('red', { node: 'r', command: 'unit' }).status, 0);
  assert.equal(fx.cli('drive').out.outcome, 'done');
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).status, 0);
  writeFileSync(join(fx.repo, 'src', 'p.txt'), 'hand edit after the freeze');
  fx.appendRunState(retryLine('rx-2', 'rx-1', 'factory:bounded-retry'));
  const r = fx.gate('review', passReview('rx-2', fx.candidate()));
  assert.equal(r.out?.code, 'review_accepted', r.stdout);
});
