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
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { POSIX, fixture, passReview, primaryReview, secondOpinion } from './engine-test-fixture.mjs';
import { actorClass, authorizes, retryEvent, retryReserved, securityEvents, waiverState, observeAuthority } from './engine-authority.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment';
const codes = (r) => (r.out?.judgments ?? []).map(j => j.code);
const retryLine = (rx, predecessor, by) => ({ run_id: 'run-1', event: 'RETRY', review_execution: rx, predecessor, authorized_by: by });

test('B-08 probe P4: a factory-classed drift RETRY is accepted and recorded with its class; an unclassed label authorizes nothing', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true });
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
  fx.appendRunState(retryLine('rx-3', 'rx-1', 'owner'));
  assert.equal(fx.gate('review', passReview('rx-3', c2)).out?.code, 'review_accepted');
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
    assert.equal(/reserved for the owner/.test(JSON.stringify(sec.conflicts)), !effective, `addendum by ${by}`);
    const w = waiverState(st, sec, 'c1');
    assert.deepEqual(w.waived, effective ? ['b1:VAPT-API-01'] : [], `waiver by ${by}`);
    assert.deepEqual(w.unauthorized, effective ? [] : ['b1:VAPT-API-01'], `a factory waiver is reported unauthorized (${by})`);
  }
});

test('B-08: an authority line that appears while a terminal attempt\'s leftover process group is proven alive is not trusted', () => {
  const S = { run_id: 'run-1', seq: 1, attempts: [{ attempt_id: 'x', status: 'exited', pgid: 4242, leftover_process: { pgid: 4242 } }] };
  const plan = (lines) => `# P\n<!-- RUN-STATE:BEGIN -->\n${lines.map(l => JSON.stringify(l) + '\n').join('')}<!-- RUN-STATE:END -->\n`;
  observeAuthority(S, plan([]), () => true); // the group is alive: nothing may be trusted after it
  observeAuthority(S, plan([retryLine('rx-2', 'rx-1', 'owner')]), () => true);
  assert.equal(S.authority.trusted.length, 0);
  assert.equal(S.authority.untrusted.length, 1);
  const T = { run_id: 'run-1', seq: 1, attempts: [{ attempt_id: 'x', status: 'exited', pgid: 4242, leftover_process: { pgid: 4242 } }] };
  observeAuthority(T, plan([]), () => false); // proven gone
  observeAuthority(T, plan([retryLine('rx-2', 'rx-1', 'owner')]), () => false);
  assert.equal(T.authority.trusted.length, 1);
  const W = { run_id: 'run-1', seq: 1, attempts: [{ attempt_id: 'x', status: 'exited', pgid: 4242, leftover_process: { pgid: 4242 } }] };
  observeAuthority(W, plan([]), () => null); // unknown (Windows: no group probe): the earlier rule
  observeAuthority(W, plan([retryLine('rx-2', 'rx-1', 'owner')]), () => null);
  assert.equal(W.authority.trusted.length, 1);
});
