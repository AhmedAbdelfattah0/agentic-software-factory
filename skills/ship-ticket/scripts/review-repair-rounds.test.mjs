/**
 * ASTF-215 (BRD 12.7-12.10, 17.4): the final review's repair loop runs through the real engine (`run-engine.mjs` CLI with the fake
 * provider). No round counter applies. A failed targeted confirmation opens the next finding-bound repair while no finding has failed
 * one approach three times. The third occurrence opens no repair and requires the RCA, the existing route to a changed approach.
 * What stays fixed in every round:
 *   - the confirming reviewer built nothing (the builder of the later repair included);
 *   - each confirmation names the candidate its own repair produced;
 *   - the write set stays the original record's;
 *   - only a final PASS is accepted.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { POSIX, fixture, failReview, confirmReview } from './engine-test-fixture.mjs';
import { rcaCandidates } from './gate.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SKIP = POSIX ? false : 'POSIX process groups (known limit N7)';
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const ACCEPTED = fileURLToPath(new URL('./engine-accepted.mjs', import.meta.url));
/** The REVIEW phase of the engine's own read-only view (what the supervisor's next step follows). */
const reviewPhase = (fx) => { const r = spawnSync(process.execPath, [ACCEPTED, 'view', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1'], { encoding: 'utf8', env: fx.env, timeout: 60000 });
  return JSON.parse(r.stdout).phases.find(x => x.phase === 'REVIEW'); };
/** A failed confirmation; it carries the brief of the repair it may open (repair_prompt_file, as an original FAIL does: the supervisor writes it). */
const failConfirm = (fx, rx, c, evidence = 'F1 still reproduces: the value is still stale') => { const x = confirmReview(rx, c); x.primary = { ...x.primary, outcome: 'FAIL', evidence }; x.repair_prompt_file = fx.prompt('repair-rx-1-2'); return x; };

function start(t) {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed once' } }, 'repair-rx-1-2': { write: { 'src/a.txt': 'fixed at the cause' } } } });
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))), 'the original FAIL');
  ok(fx.cli('drive'), 'the first repair');
  return fx;
}

test('ASTF-215: a confirmation FAIL opens a second repair inside the same review execution; its own confirmation PASSes', { skip: SKIP }, (t) => {
  const fx = start(t);
  const noBrief = failConfirm(fx, 'rx-1', fx.candidate());
  delete noBrief.repair_prompt_file;
  assert.equal(fx.gate('review', noBrief).out?.code, 'repair_prompt_missing', 'a FAIL that opens a repair carries its brief, as an original does');
  assert.equal(fx.readState().review_chain.at(-1).kind, 'repair', 'nothing recorded');
  const first = fx.gate('review', failConfirm(fx, 'rx-1', fx.candidate()));
  ok(first, 'the first confirmation FAILs');
  const S1 = fx.readState();
  assert.equal(S1.review_chain.at(-1).repair_opened, true);
  const next = S1.repairs.find(r => r.id === 'repair-rx-1-2');
  assert.ok(next, JSON.stringify(S1.repairs.map(r => r.id)));
  assert.deepEqual([next.state, next.writes], ['pending', ['src/a.txt']], 'the next repair opens over the original write set, never wider');
  assert.equal(rcaCandidates(S1).due.length + rcaCandidates(S1).stalled.length, 0, 'a finding failed twice is no RCA yet (BRD 12.8)');
  assert.equal(reviewPhase(fx).code, 'repair_owed', 'the next step is the repair (drive), not an owner RETRY');
  ok(fx.cli('drive'), 'the second repair');
  assert.deepEqual(fx.runs().filter(n => n.startsWith('fix') || n.startsWith('repair-')), ['fix', 'repair-rx-1-2']);
  const S2 = fx.readState();
  assert.equal(S2.review_chain.filter(r => r.kind === 'repair').length, 2);
  // independence holds every round: the builder of the second repair cannot confirm it
  const builder = S2.builders.find(b => b.node === 'repair-rx-1-2');
  assert.ok(builder, JSON.stringify(S2.builders));
  const own = confirmReview('rx-1', fx.candidate());
  own.primary = { ...own.primary, reviewer_identity: builder.identity };
  assert.equal(fx.gate('review', own).out?.code, 'reviewer_is_builder');
  // the confirmation names the candidate the second repair produced, not the first one's
  const stale = confirmReview('rx-1', S1.review_chain.findLast(r => r.kind === 'repair').new_candidate);
  assert.equal(fx.gate('review', stale).out?.code, 'stale_candidate');
  ok(fx.gate('review', confirmReview('rx-1', fx.candidate())), 'the second confirmation PASSes');
  const S3 = fx.readState();
  assert.deepEqual([S3.review_chain.at(-1).kind, S3.review_chain.at(-1).outcome], ['confirmation', 'PASS']);
  assert.equal(fx.gate('review', confirmReview('rx-1', fx.candidate())).out?.code, 'chain_broken', 'a confirmed repair is never confirmed again');
});

test('ASTF-215: two consecutive confirmation FAILs of one finding stop the repairs and name it: the RCA comes first (third occurrence)', { skip: SKIP }, (t) => {
  const fx = start(t);
  ok(fx.gate('review', failConfirm(fx, 'rx-1', fx.candidate())), 'second occurrence');
  ok(fx.cli('drive'), 'the second repair');
  const r = fx.gate('review', failConfirm(fx, 'rx-1', fx.candidate(), 'F1 still reproduces after the second repair'));
  ok(r, 'third occurrence');
  assert.deepEqual(r.out.rca_required, ['rx-1:F1'], r.stdout);
  const S = fx.readState();
  assert.deepEqual(S.review_chain.at(-1).rca_required, ['rx-1:F1']);
  assert.equal(S.review_chain.at(-1).repair_opened, undefined);
  assert.deepEqual(S.repairs.filter(x => x.kind === 'review').map(x => [x.id, x.state]), [['repair-rx-1', 'done'], ['repair-rx-1-2', 'done']], 'no third repair opens');
  assert.deepEqual(rcaCandidates(S).due.map(k => k.key), ['rx-1:F1'], 'the existing RCA route names the finding');
  assert.equal(reviewPhase(fx).code, 'rca_required', 'the next step names the RCA, not a repair or a RETRY');
  fx.cli('drive');
  assert.equal(fx.runs().filter(n => n.startsWith('repair-') || n === 'fix').length, 2, 'drive runs no further repair');
});

