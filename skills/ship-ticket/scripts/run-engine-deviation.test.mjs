/**
 * ASTF-133 stage 2 (BRD 7.1-7.4, 12.7, 13.12, 17, 18.7): recorded technical deviations inside the approved objective.
 *
 * ============================ CONTRACT ============================
 * `run-engine.mjs deviate --repo --ticket --run-id --input <json>` (an orchestrator or supervisor command, like mark and
 * rebind: it writes canonical engine state under the lock; no RUN-STATE line is written or read for it). Input:
 *   { id, objective (= the bound S.plan_digest), authorized_by ("factory" | "owner", optionally ":<detail>"), reason,
 *     node (the node whose purpose the deviation serves), paths? (exact canonical paths added to that node's write set),
 *     brief? (absolute path of the corrective-work or replacement brief), replaces? (the node itself, or failed/pending
 *     repair ids whose technical approach is replaced) }
 * It prints { gate: 'deviation', ok, code, judgment_point, reasons, deviation?, status? }: exit 0 recorded
 * (`deviation_recorded`) or the same record again (`deviation_exists`); exit 2 refused. START, the plan narrative, the DAG
 * bytes and every hash stay as approved; the original failure or evidence of a replaced item is retained in the record.
 * - a reactive deviation of a node that failed for want of its paths returns it to pending (its judgment retained);
 * - brief without node replacement: one corrective work item dispatched through the repair/attempt machinery;
 * - replaces [node]: the node re-runs with the brief, keeping every obligation (RED, unit, security) it owes;
 * - replaces [repair]: the repair's obligation is carried by the deviation's work item;
 * - refused: forged/untrusted actor, objective mismatch, a protected path (pinned exclusion, plan root, othersOwned),
 *   a live attempt or leftover process group, the same id with other content, a legacy run (authority_model 1);
 * - a deviation path is inside the Design Contract: reassess routes its lexical signals to added scrutiny, never REAPPROVAL;
 * - gate review (original) needs `deviation_rows` [{ id, outcome, evidence }] for every recorded deviation; ship-ready and a
 *   confirmation refuse a deviation no accepted original reviewed (`deviation_unreviewed`): the deviation itself authorizes
 *   one fresh original review of the combined candidate (`rx-dev-<id>`, named by next; no RETRY line);
 * - a RETRY never cancels an owed repair (`repair_owed`), and `mark pending->cancelled` never drops a node's owed RED or
 *   unit obligation (`mark_obligation_owed`), in a classed run.
 * ===================================================================
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture, passReview, failReview, confirmReview, primaryReview, runStateEvents, waitUntil, delay, narrativeDigest, BEGIN, END } from './engine-test-fixture.mjs';
import { examRows, qualityRows } from './engine-test-fixture.mjs';
import { contractFor, checkScope } from './check-pr-scope.mjs';
import { publishBody } from './publish-ops.mjs';
import * as SP from './security-plan.mjs';
import { readTicket, grantable, mayLaunch } from './wave.mjs';
import { makeWorld, worldDeps, opts, journal, journalFile } from './supervisor.test-helper.mjs';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment (known limit N7)';
const J = JSON.stringify;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const refused = (r, code) => { assert.equal(r.status, 2, `want ${code}: ${r.stdout}${r.stderr}`); assert.equal(r.out?.code, code, r.stdout + r.stderr); return r; };
const codes = (o) => (o?.judgments ?? []).map(j => j.code);
let seqNo = 0;

/** `run-engine deviate` with `input` (objective defaults to the bound plan digest, actor to factory). */
function deviate(fx, input) {
  const S = fx.readState();
  const doc = { objective: S.plan_digest, authorized_by: 'factory', reason: 'needed to reach the approved objective', ...input };
  const file = join(fx.root, `deviation-${++seqNo}.json`);
  writeFileSync(file, J(doc));
  return fx.cli('deviate', { input: file });
}
const rows = (...ids) => ids.map(id => ({ id, outcome: 'PASS', evidence: `the purpose of ${id} serves the approved objective` }));
const review = (fx, rx, deviations = [], over = {}) => ({ ...passReview(rx, fx.candidate(), over), ...(deviations.length ? { deviation_rows: rows(...deviations) } : {}) });
const factoryRetry = (rx, predecessor) => ({ run_id: 'run-1', event: 'RETRY', review_execution: rx, predecessor, authorized_by: 'factory:recovery' });
const prompt = (fx, id) => fx.prompt(id);
const PROOF = { proof: { cmd: process.execPath, args: ['-e', ''] } };

// ------------------------------------------------------------------ fixtures

const SPEC = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\n`
  + `test('fails on assertion', () => { assert.equal(existsSync('src/p.txt'), true); });\n`;
const RED_SPECS = [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }];
const TAP_RUNNER = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'spec/red.test.mjs'], format: 'tap' };

/** One plain node a; its worker writes `extra` too (a file the plan did not list). */
function extraFile(t, behaviour) {
  return fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: behaviour ?? { a: { write: { 'src/a.txt': 'a1', 'src/extra.txt': 'needed helper' } } } });
}

/** RED node r (spec fails until src/p.txt exists) and production node p. */
function redRun(t, behaviour = {}) {
  const fx = fixture(t, { commit: true, config: { testCommands: { unit: TAP_RUNNER } },
    nodes: [{ id: 'r', writes: ['src/r.txt'], redSpecs: RED_SPECS }, { id: 'p', deps: ['r'], writes: ['src/p.txt'] }],
    behaviour: { r: { write: { 'src/r.txt': 'r1' } }, p: { write: { 'src/p.txt': 'p-wrong' } }, ...behaviour } });
  mkdirSync(join(fx.repo, 'spec'), { recursive: true });
  writeFileSync(join(fx.repo, 'spec', 'red.test.mjs'), SPEC);
  return fx;
}

// ------------------------------------------------------------------ E1 an additional file discovered during BUILD

test('E1 reactive: a builder that needs a file outside its write set is a recorded deviation, not a failed review or REAPPROVAL; the node proceeds and ships', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d0 = fx.cli('drive');
  // the baseline stop: the extra file is an ownership violation (an owner-routed judgment before ASTF-133)
  assert.equal(d0.status, 2, d0.stdout);
  assert.ok(codes(d0.out).includes('ownership_violation'), d0.stdout);
  const planBefore = readFileSync(fx.planFile, 'utf8'), dagBefore = readFileSync(fx.dagFile, 'utf8');
  const r = deviate(fx, { id: 'dev-extra', node: 'a', paths: ['src/extra.txt'] });
  ok(r, 'deviate');
  assert.equal(r.out.code, 'deviation_recorded');
  const S = fx.readState();
  assert.equal(S.nodes.a.state, 'pending', 'the node continues');
  assert.deepEqual(S.nodes.a.writes, ['src/a.txt', 'src/extra.txt']);
  assert.equal(S.judgments.length, 0, J(S.judgments));
  const rec = S.deviations[0];
  assert.deepEqual([rec.id, rec.objective, rec.actor, rec.node, rec.paths], ['dev-extra', S.plan_digest, 'factory', 'a', ['src/extra.txt']]);
  assert.ok(rec.retained.some(x => x.node === 'a' && x.state === 'failed' && /wrote outside its write set/.test(x.reason)), 'the original failure is retained');
  assert.ok(rec.retained.some(x => x.judgment?.code === 'ownership_violation'), 'and its judgment');
  assert.equal(typeof rec.candidate_id, 'string');
  assert.equal(readFileSync(fx.planFile, 'utf8'), planBefore, 'the approved plan and RUN-STATE are untouched');
  assert.equal(readFileSync(fx.dagFile, 'utf8'), dagBefore, 'the DAG bytes are untouched');
  assert.equal(S.dag_digest, fx.dagDigest);
  const d1 = fx.cli('drive');
  ok(d1, 'drive after the deviation');
  assert.equal(d1.out.outcome, 'done');
  // review: the deviation row is mandatory, then the combined candidate ships
  refused(fx.gate('review', review(fx, 'rx-1')), 'deviation_review_missing');
  ok(fx.gate('review', review(fx, 'rx-1', ['dev-extra'])));
  ok(fx.gate('ship-ready', {}));
  const st = fx.cli('status').out;
  assert.deepEqual(st.deviations.map(d => [d.id, d.paths]), [['dev-extra', ['src/extra.txt']]]);
  assert.deepEqual(st.deviation_paths, ['src/extra.txt']);
});

test('E1 proactive: a deviation recorded before the node runs widens its write set; no failure at all', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-pre', node: 'a', paths: ['src/extra.txt'] }));
  const d = fx.cli('drive');
  ok(d);
  assert.equal(d.out.outcome, 'done');
  assert.equal(fx.runs('a').length, 1, 'one attempt');
  ok(fx.gate('review', review(fx, 'rx-1', ['dev-pre'])));
  ok(fx.gate('ship-ready', {}));
});

test('E1 a worker that reports needs_outside_ownership leaves a structured deviation request on its node', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: ['src/extra.txt'] } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const d = fx.cli('drive');
  assert.equal(d.status, 2, d.stdout);
  const S = fx.readState();
  assert.equal(S.nodes.a.state, 'failed');
  assert.deepEqual(S.nodes.a.deviation_request, { paths: ['src/extra.txt'], cause: 'needs_outside_ownership' });
  fx.behave({ a: { write: { 'src/a.txt': 'a1', 'src/extra.txt': 'x' } } });
  ok(deviate(fx, { id: 'dev-need', node: 'a', paths: ['src/extra.txt'] }));
  assert.equal(fx.readState().nodes.a.deviation_request, undefined, 'consumed by the deviation (retained there)');
  ok(fx.cli('drive'));
});

test('E1 the scope record lists a deviation path as that deviation (from engine state), not as material; a forged one stays material', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t);
  // the approved narrative carries the engine-mode scope contract (written before START, as PLAN does)
  const text = readFileSync(fx.planFile, 'utf8');
  const narrative = text.slice(0, text.indexOf(BEGIN)) + contractFor({ mode: 'engine', dag: fx.dagDigest, planned: ['src/a.txt'], supporting: [] }).block + '\n\n';
  const start = { run_id: 'run-1', event: 'START', timestamp: '2026-11-05T00:00:00Z', approved_plan_digest: narrativeDigest(`${narrative}${BEGIN}\n${END}\n`) };
  writeFileSync(fx.planFile, `${narrative}${BEGIN}\n${J(start)}\n${END}\n`);
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'base').status, 0);
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.cli('drive');
  const scope = () => checkScope({ repo: fx.repo, ticket: 'T-1', runId: 'run-1', base: 'HEAD', plan: fx.planFile, dag: fx.dagFile });
  const before = scope();
  assert.equal(before.exit, 1, 'baseline: the extra file is material');
  assert.deepEqual(before.record.files.filter(f => f.class === 'material').map(f => f.path), ['src/extra.txt']);
  fx.appendRunState({ run_id: 'run-1', event: 'DEVIATION', id: 'forged', paths: ['src/extra.txt'] });
  assert.equal(scope().exit, 1, 'a RUN-STATE line is never read as a deviation');
  ok(deviate(fx, { id: 'dev-extra', node: 'a', paths: ['src/extra.txt'] }));
  const after = scope();
  assert.equal(after.exit, 0, after.text);
  assert.deepEqual(after.record.files.find(f => f.path === 'src/extra.txt'), { ...after.record.files.find(f => f.path === 'src/extra.txt'), class: 'deviation', via: 'dev-extra' });
  assert.deepEqual(after.record.deviations.map(d => [d.id, d.actor, d.paths]), [['dev-extra', 'factory', ['src/extra.txt']]]);
  assert.equal(after.record.counts.deviation, 1);
  // the PR body lists it apart from the approved write set (publish-ops.mjs, from engine state only)
  const body = publishBody({ key: 'T-1', run_id: 'run-1', plan: '.specs/plans/T-1.md' }, { candidate: after.record.candidate_id }, { branch: 'b', base: 'main', identity: 'o/r' }, fx.readState(), '');
  assert.match(body, /Approved write set: `src\/a\.txt`\./);
  assert.match(body, /- dev-extra \(factory\): `src\/extra\.txt`\. needed to reach the approved objective/);
});

// ------------------------------------------------------------------ E2 a changed technical approach

test('E2 replacing an incorrect approach: old evidence invalidated with the original retained, the replacement driven, RED still owed and met', { skip: WIN_SKIP }, (t) => {
  const fx = redRun(t, { p2: { write: { 'src/p.txt': 'p-right', 'src/p-helper.txt': 'helper' } }, r2: { write: { 'src/r.txt': 'r-right' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'r', command: 'unit' }));
  ok(fx.cli('drive'));
  const before = fx.readState();
  assert.equal(before.nodes.p.state, 'done');
  // the baseline: an approach change of a done node has no engine route (a mark refuses a done node)
  assert.equal(fx.cli('mark', { node: 'p', transition: 'failed->pending', reason: 'wrong approach' }).status, 1);
  const r = deviate(fx, { id: 'dev-approach', node: 'p', paths: ['src/p-helper.txt'], replaces: ['p'], brief: prompt(fx, 'p2'),
    reason: 'p wrote a placeholder; the objective needs the real implementation and a helper' });
  ok(r);
  const S = fx.readState();
  assert.equal(S.nodes.p.state, 'pending');
  assert.equal(S.nodes.p.fps, null, 'its evidence no longer counts');
  const kept = S.deviations[0].retained.find(x => x.node === 'p');
  assert.deepEqual([kept.state, kept.fps, kept.promptFile], ['done', before.nodes.p.fps, before.nodes.p.promptFile], 'the original evidence is retained');
  assert.ok(S.gates.red.r, 'RED of r still binds');
  // the replaced approach cannot drop an obligation: cancelling the RED node is refused
  ok(fx.cli('drive'));
  assert.equal(fx.runs('p2').length, 1, 'the replacement brief ran');
  assert.equal(readFileSync(join(fx.repo, 'src', 'p.txt'), 'utf8'), 'p-right');
  // replacing the RED-bearing node itself keeps its RED obligation: it cannot be cancelled, and its RED still binds the spec
  const redBefore = fx.readState().gates.red.r;
  ok(deviate(fx, { id: 'dev-red-node', node: 'r', replaces: ['r'], brief: prompt(fx, 'r2'), reason: 'r used a placeholder; the objective needs the real one' }));
  const cancel = fx.cli('mark', { node: 'r', transition: 'pending->cancelled', reason: 'drop it' });
  assert.equal(cancel.status, 1);
  assert.match(cancel.stderr, /mark_obligation_owed/);
  ok(fx.cli('drive'));
  assert.equal(fx.runs('r2').length, 1);
  assert.deepEqual(fx.readState().gates.red.r, redBefore, 'the RED evidence of the unchanged spec still binds');
  assert.deepEqual(fx.cli('status').out.red_pending, [], 'no RED is owed and none was dropped');
  ok(fx.gate('review', review(fx, 'rx-1', ['dev-approach', 'dev-red-node'])));
  ok(fx.gate('ship-ready', {}), 'RED, local proof and review of the combined candidate');
});

// ------------------------------------------------------------------ E3 corrective work omitted from the plan

test('E3 corrective work omitted from the plan runs through the existing dispatch, inside the contract, and is reviewed', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } }, fix3: { write: { 'src/migrate-helper.txt': 'corrective' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const r = deviate(fx, { id: 'dev-fix', node: 'a', paths: ['src/migrate-helper.txt'], brief: prompt(fx, 'fix3'), reason: 'a necessary helper the plan omitted' });
  ok(r);
  const item = fx.readState().repairs.find(x => x.kind === 'deviation');
  assert.deepEqual([item.id, item.state, item.writes, item.deviation], ['deviation-dev-fix', 'pending', ['src/migrate-helper.txt'], 'dev-fix']);
  const d = fx.cli('drive');
  ok(d);
  assert.equal(d.out.outcome, 'done');
  assert.equal(fx.runs('fix3').length, 1);
  assert.equal(fx.readState().repairs[0].state, 'done');
  refused(fx.gate('review', review(fx, 'rx-1')), 'deviation_review_missing');
  const failRow = { ...review(fx, 'rx-1'), deviation_rows: [{ id: 'dev-fix', outcome: 'FAIL', evidence: 'the helper adds a feature the objective does not need' }] };
  const out = refused(fx.gate('review', failRow), 'deviation_outside_objective');
  assert.equal(out.out.judgment_point, true, 'a purpose outside the objective is the owner\'s call');
  // D: the failed purpose judgment is a recorded FAILed original of this candidate, with the primary's rows kept
  const rec = fx.readState().review_chain.at(-1);
  assert.deepEqual([rec.kind, rec.outcome, rec.review_execution, rec.deviation_rows.map(r => [r.id, r.outcome])], ['original', 'FAIL', 'rx-1', [['dev-fix', 'FAIL']]]);
  refused(fx.gate('review', review(fx, 'rx-2', ['dev-fix'])), 'retry_unauthorized'); // never resubmitted as PASS on unchanged work
  fx.appendRunState(factoryRetry('rx-2', 'rx-1'));
  refused(fx.gate('review', review(fx, 'rx-2', ['dev-fix'])), 'deviation_outside_objective'); // N6: no factory RETRY past the owner's judgment
  refused(fx.gate('ship-ready', {}), 'deviation_outside_objective'); // the failed purpose judgment stands (N1 second guard)
});

test('E3 corrective work that never ran (or failed) is owed: ship-ready refuses it even after a passing review', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(deviate(fx, { id: 'dev-owed', node: 'a', paths: ['src/owed.txt'], brief: prompt(fx, 'owed') }));
  fx.editState((S) => { Object.assign(S.repairs[0], { state: 'failed', reason: 'provider error' }); });
  assert.ok(fx.cli('status').out.judgments.some(j => j.code === 'deviation_work_failed'), 'reported with its own code');
  ok(fx.gate('review', review(fx, 'rx-1', ['dev-owed'])));
  refused(fx.gate('ship-ready', {}), 'deviation_work_owed');
});

// ------------------------------------------------------------------ E4 ownership conflict with another active ticket

test('E4 a deviation path owned by another running ticket parks only this ticket (held_reservation); the other continues; it proceeds after the release', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(deviate(fx, { id: 'dev-shared', node: 'a', paths: ['lib/shared.txt'] }));
  const read = readTicket({ worktree: fx.repo, key: 'T-1', run_id: 'run-1', plan: '.specs/plans/T-1.md' });
  assert.deepEqual(read.deviation_paths, ['lib/shared.txt'], 'the engine status carries the deviation paths to the supervisor');
  const owns = { 'T-1': ['src/a.txt', ...read.deviation_paths], 'T-2': ['lib'] };
  const ownsOf = (k) => owns[k];
  const entries = [{ id: 'T-2', running: true }];
  assert.equal(grantable({ id: 'T-1', entries, slots: 2, ownsOf }), 'held_reservation', 'only T-1 is held');
  assert.equal(mayLaunch({ id: 'T-2', entries, slots: 2, ownsOf, isRunning: () => true }), null, 'T-2 continues');
  assert.equal(grantable({ id: 'T-1', entries: [], slots: 2, ownsOf }), null, 'after T-2 releases, T-1 proceeds');
  // the same through the supervisor's own owns read
  const st = fx.cli('status').out;
  assert.deepEqual(st.deviation_paths, ['lib/shared.txt']);
});

test('E4 through a supervisor tick: a ticket whose deviation paths overlap a running ticket is held (held_reservation); the running one continues; after it ends the held one launches', { skip: WIN_SKIP }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-dev-own-')));
  makeWorld(dir, [{ key: 'X', owns: ['src/x'], behaviour: { drive: 'hang' } }, { key: 'Y' }], { slots: 2 });
  t.after(() => {
    for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  });
  // Y's engine reports a deviation path inside X's reservation (wave.mjs readTicket carries status.deviation_paths)
  writeFileSync(join(dir, 'ticket-state-Y.json'), J({ state: 'pending', reason: 'resumable', deviation_paths: ['src/x/extra.txt'] }));
  const r = await (await import('./supervisor.mjs')).tick(opts(dir), worldDeps(dir));
  assert.equal(r.out.held?.Y, 'held_reservation', J(r.out));
  const x = Object.values(journal(dir).ops).find(o => o.ticket === 'X' && o.pid);
  assert.ok(x, 'X runs');
  assert.ok(!Object.values(journal(dir).ops).some(o => o.ticket === 'Y'), 'Y launched nothing');
  writeFileSync(join(dir, 'ticket-state-X.json'), J({ state: 'failed', reason: 'node_failed' })); // X's work ends (as SLOT.owns models it)
  process.kill(-x.pgid, 'SIGKILL');
  assert.ok(await waitUntil(() => { try { process.kill(-x.pgid, 0); return false; } catch { return true; } }, 10000), 'X gone');
  let r2;
  for (let i = 0; i < 20 && !r2?.out?.tickets?.Y?.launched; i++) { if (i) await delay(250); r2 = await (await import('./supervisor.mjs')).tick(opts(dir), worldDeps(dir)); } // the killed op settles over a tick or two
  assert.ok(r2.out.tickets.Y?.launched, J(r2.out));
});

// ------------------------------------------------------------------ E5 interruption and restart

test('E5 restart between record and dispatch and mid-work: one record, one work item, one execution, the same run id, a monotonic seq', { skip: WIN_SKIP }, async (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const gate = join(fx.root, 'release-fix5');
  fx.behave({ fix5: { write: { 'src/fix5.txt': 'f' }, waitFor: gate } });
  const input = { id: 'dev-5', node: 'a', paths: ['src/fix5.txt'], brief: prompt(fx, 'fix5') };
  ok(deviate(fx, input));
  const seq1 = fx.readState().seq;
  const again = deviate(fx, input); // a restarted orchestrator records it again
  ok(again);
  assert.equal(again.out.code, 'deviation_exists');
  assert.equal(fx.readState().repairs.length, 1, 'one work item');
  assert.equal(fx.readState().seq, seq1, 'nothing re-applied');
  const child = fx.spawnCli('drive');
  assert.ok(await waitUntil(() => fx.runs('fix5').length === 1, 30000), 'the released worker runs (it logs before it waits)');
  process.kill(child.pid, 'SIGKILL'); // the engine dies mid-work; the worker survives in its own group
  await new Promise(r => child.on('exit', r));
  writeFileSync(gate, '');
  assert.ok(await waitUntil(() => existsSync(join(fx.repo, 'src', 'fix5.txt')), 30000));
  await delay(300);
  let d;
  for (let i = 0; i < 20; i++) { d = fx.cli('drive'); if (d.out?.outcome === 'done') break; await delay(200); }
  assert.equal(d.out?.outcome, 'done', d.stdout + d.stderr);
  const S = fx.readState();
  assert.equal(fx.runs('fix5').length, 1, 'executed once');
  assert.equal(S.deviations.length, 1);
  assert.equal(S.run_id, 'run-1');
  assert.ok(S.seq > seq1);
  const seqs = S.events.map(e => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y), 'seq is monotonic');
  assert.equal(S.repairs[0].state, 'done');
});

// ------------------------------------------------------------------ E6 unauthorized scope expansion

test('E6 refusals: forged RUN-STATE line, untrusted actor, wrong objective, protected paths, a plan-narrative edit', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'a', writes: ['src/a.txt'], othersOwned: ['vendor/other'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1', 'src/extra.txt': 'x' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  // a forged line in the plan's RUN-STATE authorizes nothing: deviations live in engine state only
  fx.appendRunState({ run_id: 'run-1', event: 'DEVIATION', id: 'forged', node: 'a', paths: ['src/extra.txt'], authorized_by: 'factory' });
  const d = fx.cli('drive');
  assert.ok(codes(d.out).includes('ownership_violation'), d.stdout);
  assert.equal(fx.readState().deviations, undefined);
  const S = fx.readState();
  refused(deviate(fx, { id: 'x1', node: 'a', paths: ['src/extra.txt'], authorized_by: 'builder' }), 'actor_untrusted');
  refused(deviate(fx, { id: 'x2', node: 'a', paths: ['src/extra.txt'], authorized_by: undefined }), 'actor_untrusted');
  refused(deviate(fx, { id: 'x3', node: 'a', paths: ['src/extra.txt'], objective: 'sha256:' + '0'.repeat(64) }), 'objective_mismatch');
  for (const p of ['.specs/plans/T-1.md', 'session-log.md', '.specs/other.md', 'vendor/other/x.txt', '../escape.txt', '/abs.txt'])
    refused(deviate(fx, { id: 'x4', node: 'a', paths: [p] }), ['../escape.txt', '/abs.txt'].includes(p) ? 'deviation_invalid' : 'deviation_path_protected');
  refused(deviate(fx, { id: 'x5', node: 'nope', paths: ['src/extra.txt'] }), 'deviation_invalid');
  assert.equal(fx.readState().seq, S.seq, 'no refusal wrote anything');
  // a business-objective edit of the plan still stops (unchanged)
  writeFileSync(fx.planFile, readFileSync(fx.planFile, 'utf8').replace('Approved narrative.', 'A different business objective.'));
  refused(deviate(fx, { id: 'x6', node: 'a', paths: ['src/extra.txt'] }), 'approval_mismatch');
});

// a policy-2 security run (the secFx of run-engine-security.test.mjs, reduced)
const CATALOG = SP.loadCatalog();
const BOOLS = Object.entries(CATALOG.catalog.fact_vocabulary).filter(([, v]) => v.type === 'bool').map(([k]) => k);
const SEC_SPEC = 'spec/sec.test.mjs';
function secRun(t, behaviour) {
  const sel = SP.selectControls(CATALOG, { security_policy: 2,
    surfaces: [{ boundary_id: 'orders-api', kind: 'server-input', path: 'src/orders.ts', principals: ['service'] }],
    facts: Object.fromEntries(BOOLS.map(k => [k, false])), evidence: Object.fromEntries(BOOLS.map(k => [k, 'src/orders.ts:handler'])) });
  assert.equal(sel.ok, true, J(sel));
  const ids = sel.pairs.map(p => p.pair_id);
  const cov = sel.pairs.map(p => ({ boundary: p.boundary_id, control: p.control_id, node: 'api', specs: [{ file: SEC_SPEC, name: p.pair_id }] }));
  const spec = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n`
    + `for (const id of ${J(ids)}) test(id, () => { assert.ok(fs.existsSync('src/impl.txt'), 'not implemented'); });\n`;
  const fx = fixture(t, { commit: true, narrativeExtra: SP.renderSection3a(sel) + '\n\n',
    config: { width: 1, testCommands: { unit: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', SEC_SPEC], format: 'tap' } },
      securityPolicy: 2, catalogDigest: CATALOG.digest, controlCoverage: cov },
    nodes: [{ id: 'api', writes: ['spec'], redSpecs: cov.flatMap(c => c.specs) }, { id: 'impl', deps: ['api'], writes: ['src'] }],
    behaviour: { api: { write: { [SEC_SPEC]: spec } }, ...behaviour } });
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'base').status, 0);
  return Object.assign(fx, { ids: cov.map(c => `${c.boundary}:${c.control}`) });
}

test('E6 a lexical-signal deviation (a new dependency) is not an owner stop: reassess adds scrutiny inside the contract, the REAPPROVAL latch it caused is cleared with its basis retained, and the combined candidate is still reviewed', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api' }));
  ok(fx.cli('drive'));
  writeFileSync(join(fx.repo, 'package.json'), J({ name: 'x', dependencies: { leftpad: '1.0.0' } })); // the orchestrator adds a dependency
  // baseline: a path outside every node's writes is out-of-plan-path, a sticky REAPPROVAL (an owner stop)
  const base = refused(fx.gate('reassess', {}), 'security_reapproval');
  assert.deepEqual(base.out.reapproval_basis, [{ kind: 'out-of-plan-path', path: 'package.json' }]);
  const r = deviate(fx, { id: 'dev-dep', node: 'impl', paths: ['package.json'], reason: 'the implementation needs a parsing dependency' });
  ok(r);
  const rec = fx.readState().deviations[0];
  assert.deepEqual(rec.retained.find(x => x.reapproval)?.reapproval.basis, [{ kind: 'out-of-plan-path', path: 'package.json' }], 'the latch is retained in the record');
  assert.equal(fx.readState().security.reapproval, undefined);
  const scrutiny = refused(fx.gate('reassess', {}), 'reassess_unclassified');
  assert.ok(scrutiny.out.unclassified.includes('new-dependency@package.json'), scrutiny.stdout);
  assert.equal(fx.readState().security?.reapproval, undefined, 'never REAPPROVAL by category');
  ok(fx.gate('reassess', { classifications: [{ signal_id: 'new-dependency@package.json', reason: 'a pinned parsing library; no new boundary' }] }));
  const cand = fx.candidate();
  const rule = [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }, ...fx.ids.map(id => ({ subject_id: id, outcome: 'PASS', evidence: SEC_SPEC }))];
  refused(fx.gate('review', passReview('rx-1', cand, { primary: primaryReview(cand, { rule_rows: rule }) })), 'deviation_review_missing');
  // ASTF-134: a reassessment that saw a signal owes the reviewer's own omissions row
  ok(fx.gate('review', { ...passReview('rx-1', cand, { primary: primaryReview(cand, { rule_rows: rule }) }), deviation_rows: rows('dev-dep'),
    security_rows: [{ subject: 'omissions', outcome: 'PASS', evidence: 'examined the diff: the dependency adds no boundary' }] }));
});

// ------------------------------------------------------------------ E7 RETRY and cancellation never drop an obligation

test('E7 a RETRY while a repair is owed is refused and cancels nothing; a failed repair recovers by a deviation that carries its obligation', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { exit: 1 }, fix2: { write: { 'src/a.txt': 'fixed' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  assert.equal(fx.readState().repairs[0].state, 'pending');
  fx.appendRunState(factoryRetry('rx-2', 'rx-1'));
  refused(fx.gate('review', passReview('rx-2', fx.candidate())), 'repair_owed');
  assert.equal(fx.readState().repairs[0].state, 'pending', 'the owed repair is not cancelled');
  for (let i = 0; i < 3 && fx.readState().repairs[0].state !== 'failed'; i++) fx.cli('drive'); // the repair fails (provider error, after its one infra retry)
  assert.equal(fx.readState().repairs[0].state, 'failed');
  refused(fx.gate('review', passReview('rx-2', fx.candidate())), 'repair_owed');
  assert.equal(fx.readState().repairs[0].state, 'failed');
  // the forward path: a deviation replaces the failed repair's approach; its work item carries the finding
  ok(deviate(fx, { id: 'dev-repair', node: 'a', replaces: ['repair-rx-1'], brief: prompt(fx, 'fix2'), reason: 'the repair approach failed; a different fix' }));
  const S = fx.readState();
  assert.deepEqual([S.repairs[0].state, S.repairs[1].kind, S.repairs[1].writes], ['replaced', 'deviation', ['src/a.txt']]);
  assert.ok(S.deviations[0].retained.some(x => x.repair === 'repair-rx-1' && x.state === 'failed'), 'the failed repair is retained');
  ok(fx.cli('drive'));
  assert.equal(fx.readState().repairs[1].state, 'done');
  ok(fx.gate('review', review(fx, 'rx-2', ['dev-repair'])));
  ok(fx.gate('ship-ready', {}));
});

test('E7 mark pending->cancelled of a node that owes RED is refused; a node owing nothing is still cancellable', { skip: WIN_SKIP }, (t) => {
  const fx = redRun(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const r = fx.cli('mark', { node: 'r', transition: 'pending->cancelled', reason: 'skip it' });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /mark_obligation_owed/);
  assert.equal(fx.readState().nodes.r.state, 'pending');
  ok(fx.cli('mark', { node: 'p', transition: 'pending->cancelled', reason: 'not needed' }));
});

// ------------------------------------------------------------------ E8 a deviation after the review freeze

test('E8 a deviation after the review freeze invalidates review and proof; the deviation authorizes one fresh original review of the combined candidate (no RETRY line)', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } }, late: { write: { 'src/late.txt': 'late fix' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  refused(deviate(fx, { id: 'dev-late-replace', node: 'a', replaces: ['a'], brief: prompt(fx, 'late') }), 'deviation_replace_after_freeze');
  ok(deviate(fx, { id: 'dev-late', node: 'a', paths: ['src/late.txt'], brief: prompt(fx, 'late'), reason: 'a defect found after review' }));
  refused(fx.gate('ship-ready', {}), 'deviation_work_owed');
  ok(fx.cli('drive'));
  assert.equal(fx.runs('late').length, 1);
  refused(fx.gate('ship-ready', {}), 'deviation_unreviewed');
  // the deviation authorizes ONE fresh original of the combined candidate, named for it (no RETRY line); a further original needs a RETRY
  refused(fx.gate('review', review(fx, 'rx-2', ['dev-late'])), 'retry_unauthorized');
  ok(fx.gate('review', review(fx, 'rx-dev-dev-late', ['dev-late'])));
  assert.ok(!runStateEvents(fx.planFile).some(e => e.event === 'RETRY'));
  refused(fx.gate('review', review(fx, 'rx-3', ['dev-late'])), 'retry_unauthorized');
  ok(fx.gate('ship-ready', {}));
  assert.ok(runStateEvents(fx.planFile).some(e => e.event === 'SHIP_READY'));
});

// ------------------------------------------------------------------ E9 idempotency and live attempts

test('E9 the same id twice is idempotent; the same id with other content is refused; a deviation while an attempt is live is refused', { skip: WIN_SKIP }, async (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-9', node: 'a', paths: ['src/x.txt'] }));
  const seq = fx.readState().seq;
  const again = deviate(fx, { id: 'dev-9', node: 'a', paths: ['src/x.txt'] });
  ok(again);
  assert.equal(again.out.code, 'deviation_exists');
  assert.equal(fx.readState().seq, seq);
  refused(deviate(fx, { id: 'dev-9', node: 'a', paths: ['src/y.txt'] }), 'deviation_conflict');
  const gate = join(fx.root, 'release-a');
  fx.behave({ a: { write: { 'src/a.txt': 'a1' }, waitFor: gate } });
  const child = fx.spawnCli('drive');
  assert.ok(await waitUntil(() => { try { return fx.readState().attempts.some(a => a.status === 'launched'); } catch { return false; } }, 30000));
  const live = deviate(fx, { id: 'dev-live', node: 'a', paths: ['src/z.txt'] });
  assert.ok(live.status === 2 && ['deviation_attempts_live', 'lock_held'].includes(live.out?.code), live.stdout + live.stderr);
  writeFileSync(gate, '');
  await new Promise(r => child.on('exit', r));
  // with the lock free and the attempt still recorded live (an engine that died), the live attempt itself refuses
  fx.editState((S) => { S.attempts.push({ attempt_id: 'att-ghost', kind: 'node', node: 'a', status: 'launched', pid: 1, pgid: 1, quiesced: false }); });
  refused(deviate(fx, { id: 'dev-live', node: 'a', paths: ['src/z.txt'] }), 'deviation_attempts_live');
});

// ------------------------------------------------------------------ E10 legacy runs

test('E10 (regression pin) a legacy run (authority_model 1) has no deviation route, and its RETRY and mark behave exactly as before', { skip: WIN_SKIP }, (t) => {
  const fx = redRun(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.editState((S) => { delete S.authority_model; });
  refused(deviate(fx, { id: 'dev-legacy', node: 'r', paths: ['src/x.txt'] }), 'deviation_unsupported');
  ok(fx.cli('mark', { node: 'p', transition: 'pending->cancelled', reason: 'legacy' }));
  ok(fx.cli('mark', { node: 'r', transition: 'pending->cancelled', reason: 'legacy: a cancelled node owes no RED' }));
});

test('E10 (regression pin) a legacy run: an owner RETRY still supersedes the pending repair', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'f' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.editState((S) => { delete S.authority_model; });
  ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-2', predecessor: 'rx-1', authorized_by: 'owner' });
  ok(fx.gate('review', passReview('rx-2', fx.candidate())));
  assert.deepEqual([fx.readState().repairs[0].state, fx.readState().repairs[0].reason], ['cancelled', 'superseded by retry']);
});

// ------------------------------------------------------------------ the supervisor issues the deviation (factory class)

test('supervisor: a builder that reports needs_outside_ownership gets a factory deviation from the supervisor, with no failed review and no owner stop', { skip: WIN_SKIP }, async (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: ['src/extra.txt'] } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  assert.equal(fx.cli('drive').status, 2);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-dev-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeWorld(dir, [{ key: 'T-1', phase: 'judgment' }]);
  const M = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  Object.assign(M.tickets[0], { worktree: fx.repo, run_id: 'run-1' });
  writeFileSync(join(dir, 'manifest.json'), J(M));
  const realState = () => JSON.parse(readFileSync(fx.stateFile(), 'utf8'));
  const supervisor = await fx.runModule('supervisor.mjs');
  const r = await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => realState() }));
  assert.equal(r.code ?? 0, 0, J(r.out));
  const Jn = journal(dir);
  assert.equal(Jn.blocked['T-1'], undefined, J(Jn.blocked));
  const op = Object.values(Jn.ops).find(o => o.op === 'deviate');
  assert.deepEqual([op?.state, op?.result?.outcome], ['recorded', 'recorded'], J(Jn.ops));
  const S = realState();
  assert.deepEqual([S.deviations[0].actor, S.deviations[0].authorized_by, S.deviations[0].paths], ['factory', 'factory:supervisor', ['src/extra.txt']]);
  assert.equal(S.nodes.a.state, 'pending');
  assert.equal(S.review_chain.length, 0, 'no review was failed to get here');
  // a second tick does not record it again
  await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => realState() }));
  assert.equal(realState().deviations.length, 1);
  // interrupted after its intent, before the engine call took effect: the op never wedges the ticket; the call is made again
  const Jdoc = JSON.parse(readFileSync(journalFile(dir), 'utf8'));
  Object.assign(Jdoc.ops[op.op_id], { state: 'intent' }); delete Jdoc.ops[op.op_id].result;
  writeFileSync(journalFile(dir), J(Jdoc));
  const saved = readFileSync(fx.stateFile());
  fx.editState((S) => { const d = S.deviations.pop(); S.nodes.a.state = 'failed'; S.nodes.a.writes = ['src/a.txt']; S.nodes.a.deviation_request = d.retained[0].deviation_request; });
  await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => realState() }));
  assert.deepEqual([journal(dir).ops[op.op_id].state, journal(dir).ops[op.op_id].result?.outcome], ['recorded', 'recorded']);
  assert.equal(realState().deviations.length, 1, 'recorded once');
  // interrupted after the call took effect: the engine no longer requests it, so the stale op is superseded, never re-made
  writeFileSync(fx.stateFile(), saved);
  const J2 = JSON.parse(readFileSync(journalFile(dir), 'utf8'));
  Object.assign(J2.ops[op.op_id], { state: 'intent' }); delete J2.ops[op.op_id].result;
  writeFileSync(journalFile(dir), J(J2));
  await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => realState() }));
  assert.deepEqual([journal(dir).ops[op.op_id].state, journal(dir).ops[op.op_id].result?.outcome], ['recorded', 'superseded']);
  assert.equal(realState().deviations.length, 1);
});

// ------------------------------------------------------------------ ASTF-152 supervision and the supervised flow end to end

const SUP_WAVE = 'W-D';
/** Mark `fx`'s run as managed by wave W-D (engine-supervised.mjs writeMarker), the journal managing the ticket. */
async function superviseRun(fx) {
  const { writeMarker } = await import('./engine-supervised.mjs');
  const journalPath = join(fx.root, 'wave-journal.json');
  writeFileSync(journalPath, J({ wave_id: SUP_WAVE, blocked: {}, ship_ready: {} }));
  writeMarker(fx.placement().dir, { ticket: 'T-1', runId: 'run-1', waveId: SUP_WAVE, journal: journalPath });
}

test('ASTF-152: a model-invoked deviate on a supervised run is refused (supervised_run, nothing written); the supervisor-issued one (its wave in SUPERVISOR_ENV) is recorded', { skip: WIN_SKIP }, async (t) => {
  const fx = extraFile(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.cli('drive');
  await superviseRun(fx);
  const seq = fx.readState().seq;
  const byHand = deviate(fx, { id: 'dev-hand', node: 'a', paths: ['src/extra.txt'] });
  refused(byHand, 'supervised_run');
  assert.deepEqual([fx.readState().seq, fx.readState().deviations], [seq, undefined], 'nothing written');
  const { deviateViaEngine } = await import('./supervisor.mjs');
  const S = fx.readState();
  const out = deviateViaEngine({ worktree: fx.repo, key: 'T-1', run_id: 'run-1' }, { id: 'dev-sup', objective: S.plan_digest, authorized_by: 'factory:supervisor',
    node: 'a', paths: ['src/extra.txt'], reason: 'the builder needs it for the approved objective' }, { wave: SUP_WAVE });
  assert.equal(out.code, 'deviation_recorded');
  assert.equal(fx.readState().deviations[0].id, 'dev-sup');
});

/**
 * A fake reviewer CLI (agentSpec): the prompt names the leg, the candidate and the recorded deviations; it answers the full review.md
 * artifacts (primary with one deviation row per recorded deviation), the second opinion and the reconciliation, as a provider prints them.
 */
const FAKE_REVIEWER = String.raw`'use strict';
const provider = process.argv[2];
let prompt = '';
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  const leg = /leg (\w+)/.exec(prompt)?.[1];
  const kind = /# ship-ticket (\w+) review/.exec(prompt)?.[1];
  const rx = /review_execution (\S+?), candidate/.exec(prompt)?.[1];
  const cand = /candidate ([0-9a-f]{64})/.exec(prompt)?.[1];
  const devs = JSON.parse(/one row each\): (\[[^\n]*\])/.exec(prompt)?.[1] ?? '[]');
  let out;
  const flag = (f) => require('fs').existsSync(require('path').join(__dirname, f));
  if (leg === 'primary') out = { reviewer_identity: 'x', candidate_id: cand, reviewed_paths: ['src/a.txt'], reasoned_exclusions: [],
    coverage_partitions: [{ identity: 'x', owned: ['src/'], outcome: 'PASS' }], acceptance_criteria: [{ criterion: 'AC1', outcome: 'PASS', evidence: 'test' }],
    rule_rows: [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }, ...${JSON.stringify(qualityRows())}], adversarial_rows: ${JSON.stringify(examRows())}, parity_outcome: 'NOT_TRIGGERED', attack_review_outcome: 'NOT_TRIGGERED',
    security_outcome: 'PASS', findings: flag('fail-primary') ? [{ id: 'F1', severity: 'major', path: 'src/a.txt' }] : [], overflow: false, outcome: flag('fail-primary') ? 'FAIL' : 'PASS',
    ...(devs.length ? { deviation_rows: flag('object-rows') ? { bad: true } : devs.map((id) => ({ id, outcome: flag('fail-rows') ? 'FAIL' : 'PASS', evidence: 'the purpose judged against the approved objective' })) } : {}) };
  else if (leg === 'second') out = { route: provider, reviewer_identity: 'y', candidate_id: cand, findings: [], overflow: false, outcome: 'PASS' };
  else if (leg === 'reconcile') { // ASTF-140: the targeted exchange names the disputed findings and decides exactly those
    const disputed = JSON.parse(/Disputed findings: (.*)/.exec(prompt)[1]);
    out = { reconciliation: { dispositions: disputed.map((f) => ({ finding_id: f.id, source: f.source, disposition: 'fix' })) } };
  }
  process.stdout.write(provider === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(out) } }) + '\n'
    : JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(out) }));
});
`;

test('supervised end to end: a builder\'s deviation, the review with its deviation row, then a post-review deviation whose fresh original review the deviation authorizes (no RETRY line), to SHIP_READY', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF, modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } },
    nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1', 'src/extra.txt': 'needed helper' } }, late: { write: { 'src/late.txt': 'late fix' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  assert.ok(codes(fx.cli('drive').out).includes('ownership_violation'), 'the builder stops for want of src/extra.txt');
  writeFileSync(join(fx.root, 'fake-reviewer.cjs'), FAKE_REVIEWER);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: SUP_WAVE, endpoint: 'SHIP_READY', heavy_slots: 1,
    review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '4'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [join(fx.root, 'fake-reviewer.cjs'), plan.provider], shell: false }) };
  const so = { manifestPath: join(fx.root, 'W-D.wave.json'), stateDir: join(fx.root, 'journal') };
  const jfile = join(so.stateDir, SUP_WAVE, 'journal.json');
  const Jd = () => { try { return JSON.parse(readFileSync(jfile, 'utf8')); } catch { return null; } };
  const groupGone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  const settle = async () => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => groupGone(o.pgid), 60000), `op ${o.op_id} ended`); };
  const outs = [];
  const tickUntil = async (done, max = 40) => { for (let i = 0; i < max && !done(); i++) { outs.push((await sup.tick(so, deps)).out); await settle(); } return done(); };
  const S = () => fx.readState();
  const originals = () => S().review_chain.filter((r) => r.kind === 'original');
  assert.ok(await tickUntil(() => originals().length === 1), `the supervisor deviates, drives and reviews: ${J(outs.slice(0, 3))} ${J(Jd()?.blocked)} ${J(Object.values(Jd()?.ops ?? {}).map((o) => [o.op, o.state, o.result?.outcome, o.result?.code]))}`);
  assert.deepEqual([S().deviations[0].authorized_by, originals()[0].outcome, originals()[0].deviations_reviewed], ['factory:supervisor', 'PASS', [S().deviations[0].id]]);
  // a deviation after the review (recorded the way the supervisor records one: its wave in the environment)
  const { deviateViaEngine } = await import(fx.moduleUrl('supervisor.mjs'));
  deviateViaEngine({ worktree: fx.repo, key: 'T-1', run_id: 'run-1' }, { id: 'dev-late', objective: S().plan_digest, authorized_by: 'factory:supervisor', node: 'a',
    paths: ['src/late.txt'], brief: fx.prompt('late'), reason: 'a defect found after review' }, { wave: SUP_WAVE });
  const shipped = () => runStateEvents(fx.planFile).some((e) => e.event === 'SHIP_READY');
  assert.ok(await tickUntil(shipped), `the work, a fresh original and ship-ready: ${J(Jd()?.blocked)} ${J(Object.values(Jd()?.ops ?? {}).map((o) => [o.op, o.gen, o.state, o.result?.outcome, o.result?.code]))}`);
  assert.equal(originals().length, 2, 'one fresh original of the combined candidate');
  assert.deepEqual(originals()[1].deviations_reviewed, S().deviations.map((d) => d.id));
  assert.ok(!runStateEvents(fx.planFile).some((e) => e.event === 'RETRY'), 'no authority line was written: the deviation authorized the fresh original');
  assert.equal(fx.runs('late').length, 1);
  assert.deepEqual(Jd().blocked, {});
});

// ------------------------------------------------------------------ ASTF-126: the proof runner replaced under a supervised run

/**
 * A supervised run whose proof is a fingerprintable executable outside the repository (same candidate, base and environment
 * when it is replaced). `swap(script)` replaces it now; `stage(script)` has the fake reviewer replace it while it reviews.
 */
async function runnerRig(t, behaviour) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'proof-runner-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runner = join(dir, 'runner.sh');
  const put = (file, body) => writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  put(runner, 'exit 0');
  const fx = fixture(t, { commit: true, config: { testCommands: { proof: { cmd: runner, args: [] } }, modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } }, behaviour });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const next = join(fx.root, 'runner.next');
  writeFileSync(join(fx.root, 'fake-reviewer.cjs'), `try { require('fs').renameSync(${J(next)}, ${J(runner)}); } catch { /* none staged */ }\n${FAKE_REVIEWER}`);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: SUP_WAVE, endpoint: 'SHIP_READY', heavy_slots: 1,
    review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '4'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [join(fx.root, 'fake-reviewer.cjs'), plan.provider], shell: false }) };
  const so = { manifestPath: join(fx.root, 'W-D.wave.json'), stateDir: join(fx.root, 'journal') };
  const Jd = () => { try { return JSON.parse(readFileSync(join(so.stateDir, SUP_WAVE, 'journal.json'), 'utf8')); } catch { return null; } };
  const groupGone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  const outs = [];
  const tickUntil = async (done, max = 40) => {
    for (let i = 0; i < max && !done(); i++) {
      outs.push((await sup.tick(so, deps)).out);
      for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => groupGone(o.pgid), 60000), `op ${o.op_id} ended`);
    }
    return done();
  };
  const why = () => `${J(outs.slice(-2))} ${J(Jd()?.blocked)} ${J(Object.values(Jd()?.ops ?? {}).map((o) => [o.op, o.gen, o.state, o.result?.outcome, o.result?.code]))}`;
  return { fx, Jd, tickUntil, why, swap: (body) => put(runner, body), stage: (body) => put(next, body),
    gates: (gate) => (fx.readState().events ?? []).filter((e) => e.type === 'GATE' && e.gate === gate),
    originals: () => fx.readState().review_chain.filter((r) => r.kind === 'original'),
    shipped: () => runStateEvents(fx.planFile).some((e) => e.event === 'SHIP_READY') };
}

test('ASTF-126 supervised: the proof runner replaced while the review runs: the review is refused prove_required, re-proved, collected afresh, to SHIP_READY', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const r = await runnerRig(t);
  r.stage('# replaced\nexit 0');
  assert.ok(await r.tickUntil(r.shipped), r.why());
  assert.deepEqual(r.gates('review').map((e) => [e.ok, e.ok ? null : e.code]), [[false, 'prove_required'], [true, null]], r.why());
  assert.equal(r.gates('prove').filter((e) => e.ok).length, 2, 're-proved once');
  assert.equal(r.originals().length, 1);
  assert.deepEqual(r.Jd().blocked, {});
});

test('ASTF-126 supervised: the proof runner replaced after the review: ship-ready\'s own proof fails, a correcting deviation follows, to SHIP_READY', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  // the supervisor's correction brief names no NODE: the fake builder runs it as `unknown`
  const r = await runnerRig(t, { a: { write: { 'src/a.txt': 'a1' } }, unknown: { write: { 'src/a.txt': 'fixed' } } });
  assert.ok(await r.tickUntil(() => r.originals().length === 1), r.why());
  assert.equal(r.gates('ship-ready').length, 0, 'ship-ready has not run yet');
  r.swap('grep -q fixed src/a.txt');
  assert.ok(await r.tickUntil(r.shipped), r.why());
  assert.equal(r.gates('ship-ready')[0].ok, false);
  assert.deepEqual(r.fx.readState().deviations.map((d) => [d.authorized_by, d.id.startsWith('proof-failure-')]), [['factory:supervisor', true]], r.why());
  assert.equal(r.originals().length, 2, 'the corrected candidate is reviewed afresh');
  assert.deepEqual(r.Jd().blocked, {});
});


// ------------------------------------------------------------------ review repair batch (Opus + Codex, e23ad6b)

const ACCEPTED = fileURLToPath(new URL('./engine-accepted.mjs', import.meta.url));
let lastSeq = 0;
/** drive, keep its output, and return engine-accepted `next` on it. */
function driveNext(fx) {
  const r = fx.cli('drive');
  const f = join(fx.root, `drive-out-${++lastSeq}.json`);
  writeFileSync(f, r.stdout);
  const n = spawnSync(process.execPath, [ACCEPTED, 'next', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--last', f], { encoding: 'utf8', env: fx.env });
  return { drive: r, next: JSON.parse(n.stdout) };
}
// ASTF-137's record shape: a finding is `<rx>:<id>`; a later one that repeats it carries its identity
const origFail = (rx, id, path, repeats) => ({ review_execution: rx, kind: 'original', outcome: 'FAIL', fix_findings: [id], write_set: [path],
  findings: [{ id, paths: [path], disposition: 'fix', ...(repeats ? { identity: repeats } : {}) }] });
const THIRD = [origFail('rx-f1', 'f1', 'src/a.txt'), { review_execution: 'rx-f1', kind: 'repair' }, { review_execution: 'rx-f1', kind: 'confirmation', outcome: 'FAIL' },
  origFail('rx-f2', 'F-reworded', 'src/a.txt', 'rx-f1:f1')];

test('A: a deviation-authorized fresh original never bypasses an owed RCA (rca_required)', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } }, late: { write: { 'src/late.txt': 'x' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  fx.editState((S) => { S.review_chain.push(...THIRD); }); // the finding failed review a third time: an RCA is owed
  ok(deviate(fx, { id: 'dev-rca', node: 'a', paths: ['src/late.txt'], brief: prompt(fx, 'late') }));
  ok(fx.cli('drive'));
  refused(fx.gate('review', review(fx, 'rx-dev-dev-rca', ['dev-rca'])), 'rca_required');
});

test('A: the fresh original is bound to the candidate its deviations covered: unrelated drift (candidate B) is refused', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(deviate(fx, { id: 'dev-p', node: 'a', paths: ['src/p.txt'] })); // paths-only: bound to the candidate at authorization
  writeFileSync(join(fx.repo, 'src', 'unrelated.txt'), 'drift');
  refused(fx.gate('review', review(fx, 'rx-dev-dev-p', ['dev-p'])), 'deviation_candidate_mismatch');
  const n = driveNext(fx).next;
  assert.deepEqual([n.code, n.stop_class], ['deviation_candidate_mismatch', 'off_happy_path'], J(n)); // Codex-4: a Factory stop, as the table says
});

test('B: next issues the deviation\'s fresh original itself (named execution, after drive), and the stale owner RETRY text is gone', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } }, late: { write: { 'src/late.txt': 'x' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(deviate(fx, { id: 'dev-n', node: 'a', paths: ['src/late.txt'], brief: prompt(fx, 'late') }));
  assert.equal(driveNext(fx).next.command?.cmd, 'gate prove'); // ASTF-126: the changed candidate is proved first
  ok(fx.gate('prove', {}));
  const { next } = driveNext(fx);
  assert.deepEqual([next.action, next.command?.cmd, next.command?.input, next.facts?.deviation_review], ['dispatch', 'gate review', { kind: 'original', review_execution: 'rx-dev-dev-n' }, true], J(next));
  assert.ok(!/owner RETRY/.test(J(next)));
});

test('B: on a policy-2 run next owes gate reassess before the deviation\'s fresh original', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done' } }, late: { write: { 'src/late.txt': 'x' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api' }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const cand = fx.candidate();
  const rule = [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }, ...fx.ids.map(id => ({ subject_id: id, outcome: 'PASS', evidence: SEC_SPEC }))];
  ok(fx.gate('review', passReview('rx-1', cand, { primary: primaryReview(cand, { rule_rows: rule }) })));
  ok(deviate(fx, { id: 'dev-s', node: 'impl', paths: ['src/late.txt'], brief: prompt(fx, 'late') }));
  const first = driveNext(fx).next;
  assert.equal(first.command?.cmd, 'gate reassess', J(first));
  ok(fx.gate('reassess', {}));
  assert.equal(driveNext(fx).next.command?.cmd, 'gate prove');
  ok(fx.gate('prove', {}));
  const second = driveNext(fx).next;
  assert.deepEqual([second.command?.cmd, second.command?.input?.review_execution], ['gate review', 'rx-dev-dev-s'], J(second));
  const c2 = fx.candidate();
  ok(fx.gate('review', { ...passReview('rx-dev-dev-s', c2, { primary: primaryReview(c2, { rule_rows: rule }) }), deviation_rows: rows('dev-s') }));
});

test('C: a paths-only deviation after SHIP_READY stops delivery (next, publication preconditions) until reviewed; the SHIP_READY record is kept', { skip: WIN_SKIP }, async (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(fx.gate('ship-ready', {}));
  const { publishPreconditions } = await import('./publish-ops.mjs');
  assert.equal(publishPreconditions(fx.readState(), { code: 'owner_publish' }).ok, true, 'control: publishable');
  const shipBefore = J(fx.readState().ship_ready);
  ok(deviate(fx, { id: 'dev-after', node: 'a', paths: ['src/after.txt'] }));
  const pre = publishPreconditions(fx.readState(), { code: 'owner_publish' });
  assert.equal(pre.ok, false);
  assert.match(pre.reason, /dev-after/);
  refused(fx.gate('ship-ready', {}), 'deviation_unreviewed');
  const n = driveNext(fx).next;
  assert.deepEqual([n.action, n.command?.input], ['dispatch', { kind: 'original', review_execution: 'rx-dev-dev-after' }], J(n));
  assert.equal(J(fx.readState().ship_ready), shipBefore, 'the historical SHIP_READY record is unchanged');
  ok(fx.gate('review', review(fx, 'rx-dev-dev-after', ['dev-after'])));
  const after = driveNext(fx).next;
  assert.equal(after.command?.cmd, 'gate ship-ready', `Codex-3: the deviation_unreviewed ship-ready refusal no longer latches: ${J(after)}`);
});

test('E: a deviation never replaces a node and a repair at once; a replaced review repair\'s successor keeps its finding ids', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { exit: 1 }, fix2: { write: { 'src/a.txt': 'fixed' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  fx.editState((S) => { S.freeze = null; }); // so a node replacement is admissible: the mixed form itself is refused
  const mix = refused(deviate(fx, { id: 'dev-mix', node: 'a', replaces: ['a', 'repair-rx-1'], brief: prompt(fx, 'fix2') }), 'deviation_invalid');
  assert.match(mix.out.reasons.join(' '), /never both/);
  ok(deviate(fx, { id: 'dev-node', node: 'a', replaces: ['a'], brief: prompt(fx, 'fix2') }), 'control: the node alone is replaceable');
});

test('E: a replaced review repair\'s successor work item carries the review execution and its finding ids', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { exit: 1 }, fix2: { write: { 'src/a.txt': 'fixed' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  ok(deviate(fx, { id: 'dev-succ', node: 'a', replaces: ['repair-rx-1'], brief: prompt(fx, 'fix2') }));
  const w = fx.readState().repairs.find(r => r.kind === 'deviation');
  assert.deepEqual(w.carries, [{ repair: 'repair-rx-1', review_execution: 'rx-1', findings: ['F1'] }]);
});

test('F: the supervisor reserves the requested paths before recording: a conflict parks only the requesting ticket', { skip: WIN_SKIP }, async (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: ['src/extra.txt'] } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.cli('drive');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-dev-res-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeWorld(dir, [{ key: 'T-1' }, { key: 'X', owns: ['src/extra.txt'] }], { slots: 2 });
  const M = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  Object.assign(M.tickets[0], { worktree: fx.repo, run_id: 'run-1' });
  writeFileSync(join(dir, 'manifest.json'), J(M));
  const realState = () => JSON.parse(readFileSync(fx.stateFile(), 'utf8'));
  const supervisor = await fx.runModule('supervisor.mjs');
  // X runs (an entry holding src/extra.txt): T-1's request for that path parks T-1 only, before anything is recorded
  writeFileSync(join(dir, 'ticket-state-X.json'), J({ state: 'running', reason: 'work_live' }));
  const deps = (over = {}) => worldDeps(dir, { readState: (tk) => (tk.key === 'T-1' ? realState() : JSON.parse(readFileSync(join(dir, 'state', 'X.json'), 'utf8'))),
    readTicket: (tk) => (tk.key === 'T-1' ? { state: 'pending', reason: 'deviation_requested' } : JSON.parse(readFileSync(join(dir, 'ticket-state-X.json'), 'utf8'))), next: async () => ({ action: 'stop', code: 'node_failed', facts: {} }), ...over });
  const r = await supervisor.tick(opts(dir), deps());
  assert.equal(r.out.tickets['T-1']?.parked, 'held_reservation', J(r.out));
  assert.equal(realState().deviations, undefined, 'nothing recorded while another ticket holds the path');
  assert.equal(journal(dir).blocked['T-1'], undefined);
});

test('F: a held engine lock is transient (never a Block); the call is made again and recorded once', { skip: WIN_SKIP }, async (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: ['src/extra.txt'] } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.cli('drive');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-dev-lock-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeWorld(dir, [{ key: 'T-1', phase: 'judgment' }]);
  const M = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  Object.assign(M.tickets[0], { worktree: fx.repo, run_id: 'run-1' });
  writeFileSync(join(dir, 'manifest.json'), J(M));
  const realState = () => JSON.parse(readFileSync(fx.stateFile(), 'utf8'));
  const supervisor = await fx.runModule('supervisor.mjs');
  let calls = 0;
  const flaky = async (tk, input, o) => { if (++calls === 1) throw Object.assign(new Error('lock_held: busy'), { code: 'lock_held' }); return supervisor.deviateViaEngine(tk, input, o); };
  await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => realState(), deviate: flaky, now: () => Date.now() + 365 * 86400000 }));
  assert.equal(journal(dir).blocked['T-1'], undefined, 'a held lock is never a Block');
  assert.equal(realState().deviations, undefined);
  await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => realState(), deviate: flaky, now: () => Date.now() + 2 * 365 * 86400000 })); // past the ASTF-147 pacing
  assert.equal(realState().deviations?.length, 1, J(journal(dir).ops));
  assert.equal(journal(dir).blocked['T-1'], undefined);
});

test('F: a path the node already owns is never a deviation request; a repeated identical request ends in a Block, not no_progress forever', { skip: WIN_SKIP }, async (t) => {
  const own = extraFile(t, { a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: ['src/a.txt'] } } });
  ok(own.cli('init', { dag: own.dagFile }));
  own.cli('drive');
  assert.equal(own.readState().nodes.a.deviation_request, undefined, 'N7: a FIRST report of an owned path is no request (the routine re-run stays)');
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: ['src/extra.txt'] } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.cli('drive');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-dev-rep-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeWorld(dir, [{ key: 'T-1', phase: 'judgment' }]);
  const M = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  Object.assign(M.tickets[0], { worktree: fx.repo, run_id: 'run-1' });
  writeFileSync(join(dir, 'manifest.json'), J(M));
  const realState = () => JSON.parse(readFileSync(fx.stateFile(), 'utf8'));
  const supervisor = await fx.runModule('supervisor.mjs');
  await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => realState() }));
  assert.equal(realState().deviations.length, 1);
  // the same request again (the recorded deviation did not resolve it): this ticket parks naming it (ASTF-215: never a Block)
  fx.editState((S) => { S.nodes.a.state = 'failed'; S.nodes.a.deviation_request = { paths: ['src/extra.txt'], cause: 'needs_outside_ownership' }; });
  const again = await supervisor.tick(opts(dir), worldDeps(dir, { readState: () => realState() }));
  assert.equal(again.out.tickets['T-1']?.parked, 'deviation_no_progress', J(again.out.tickets));
  assert.equal(journal(dir).blocked['T-1'], undefined);
  assert.equal(realState().deviations.length, 1, 'no second deviation');
});

test('G: the brief digest is part of the record: other bytes under the same id conflict, and changed bytes are never dispatched', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } }, g: { write: { 'src/g.txt': 'g' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const brief = prompt(fx, 'g');
  ok(deviate(fx, { id: 'dev-g', node: 'a', paths: ['src/g.txt'], brief }));
  writeFileSync(brief, 'NODE=g\nedited after the record\n');
  refused(deviate(fx, { id: 'dev-g', node: 'a', paths: ['src/g.txt'], brief }), 'deviation_conflict');
  fx.cli('drive');
  const w = fx.readState().repairs.find(r => r.kind === 'deviation');
  assert.equal(w.state, 'failed');
  assert.match(w.reason, /brief changed/);
  assert.equal(fx.runs('g').length, 0, 'never dispatched');
});

test('H: deviation work is dispatched and spends no counter', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } }, h: { write: { 'src/h.txt': 'h' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(deviate(fx, { id: 'dev-h', node: 'a', paths: ['src/h.txt'], brief: prompt(fx, 'h') }));
  ok(fx.cli('drive'));
  assert.equal(fx.runs('h').length, 1, 'the deviation work was dispatched');
  assert.equal(fx.readState().repairs.find(r => r.kind === 'deviation').state, 'done');
  assert.equal(fx.readState().rounds.prove_repair_batches, undefined);
});

test('I: a deviation path is a file: an existing directory, or a parent of another node\'s writes, is refused', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }, { id: 'b', writes: ['lib/b/x.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, b: { write: { 'lib/b/x.txt': 'b' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const dir = refused(deviate(fx, { id: 'dev-dir', node: 'a', paths: ['src'] }), 'deviation_invalid');
  assert.match(dir.out.reasons.join(' '), /src is a directory/);
  const parent = refused(deviate(fx, { id: 'dev-parent', node: 'a', paths: ['lib/b'] }), 'deviation_invalid');
  assert.match(parent.out.reasons.join(' '), /another node's write paths/);
  ok(deviate(fx, { id: 'dev-file', node: 'a', paths: ['src/new-file.txt'] }), 'control: a file path is accepted');
  // N5: a path that equals or contains another deviation's paths is refused; a new file under an owned root stays allowed
  ok(deviate(fx, { id: 'dev-n1', node: 'a', paths: ['src/new/x.txt'] }));
  const contains = refused(deviate(fx, { id: 'dev-n2', node: 'a', paths: ['src/new'] }), 'deviation_invalid');
  assert.match(contains.out.reasons.join(' '), /dev-n1|write paths/);
  assert.match(refused(deviate(fx, { id: 'dev-n3', node: 'a', paths: ['src/new/x.txt'] }), 'deviation_invalid').out.reasons.join(' '), /dev-n1/);
  ok(deviate(fx, { id: 'dev-n4', node: 'a', paths: ['src/new/y.txt'] }), 'control: another new file under the same root');
});


// ------------------------------------------------------------------ delta review batch (Opus N1-N5, Codex 2-7)

test('N1: a FAIL primary with a fixable finding and a FAIL deviation row never ships: no repair is enqueued, the original is a FAILed review', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-x', node: 'a', paths: ['src/x.txt'] }));
  ok(fx.cli('drive'));
  const input = { ...failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix')), deviation_rows: [{ id: 'dev-x', outcome: 'FAIL', evidence: 'an unrelated feature' }] };
  refused(fx.gate('review', input), 'deviation_outside_objective');
  const S = fx.readState();
  assert.deepEqual(S.repairs.filter(r => r.kind === 'review'), [], 'no finding-bound repair was enqueued');
  assert.deepEqual([S.review_chain.at(-1).outcome, S.review_chain.at(-1).deviation_failed], ['FAIL', ['dev-x']]);
  fx.cli('drive');
  assert.equal(fx.runs('fix').length, 0, 'nothing repairs past the failed purpose judgment');
  refused(fx.gate('review', { review_execution: 'rx-1', kind: 'confirmation', primary: { reviewer_identity: 'opus:review', candidate_id: fx.candidate(), checked_findings: ['F1'], outcome: 'PASS', evidence: 'x' } }), 'deviation_outside_objective');
  refused(fx.gate('ship-ready', {}), 'deviation_outside_objective');
});

test('N3 + Codex 3: a review repair completing after a paths-only deviation rebinds it; the refused confirmation does not latch the fresh original next names', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  ok(deviate(fx, { id: 'dev-p', node: 'a', paths: ['src/p.txt'] }));
  ok(fx.cli('drive')); // the review repair completes after the deviation
  const conf = { review_execution: 'rx-1', kind: 'confirmation', primary: { reviewer_identity: 'opus:review', candidate_id: fx.candidate(), checked_findings: ['F1'], outcome: 'PASS', evidence: 'F1 fixed' } };
  refused(fx.gate('review', conf), 'deviation_unreviewed');
  const n = driveNext(fx).next;
  assert.deepEqual([n.action, n.command?.input], ['dispatch', { kind: 'original', review_execution: 'rx-dev-dev-p' }], J(n));
  ok(fx.gate('review', review(fx, 'rx-dev-dev-p', ['dev-p'])), 'bound to the repaired candidate, not deviation_candidate_mismatch');
  ok(fx.gate('ship-ready', {}));
});

test('Codex 2: on an earlyChecks run next owes gate prove of the changed candidate before the deviation\'s fresh original', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF, earlyChecks: { version: 1 } }, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, late: { write: { 'src/late.txt': 'x' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('prove', {}));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(deviate(fx, { id: 'dev-e', node: 'a', paths: ['src/late.txt'], brief: prompt(fx, 'late') }));
  const first = driveNext(fx).next;
  assert.equal(first.command?.cmd, 'gate prove', J(first));
  ok(fx.gate('prove', {}));
  const second = driveNext(fx).next;
  assert.deepEqual([second.command?.cmd, second.command?.input?.review_execution], ['gate review', 'rx-dev-dev-e'], J(second));
});

test('Codex 4: a real repeated worker report (the same paths, now owned) parks the ticket (deviation_no_progress, never a Block)', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF, modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } }, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: ['src/extra.txt'] } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  assert.equal(fx.cli('drive').status, 2);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: SUP_WAVE, endpoint: 'SHIP_READY', heavy_slots: 1,
    review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '5'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true };
  const so = { manifestPath: join(fx.root, 'W-D.wave.json'), stateDir: join(fx.root, 'journal') };
  const Jd = () => { try { return JSON.parse(readFileSync(join(so.stateDir, SUP_WAVE, 'journal.json'), 'utf8')); } catch { return null; } };
  const groupGone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  let last = null;
  for (let i = 0; i < 12 && !Jd()?.blocked?.['T-1'] && last?.out?.tickets?.['T-1']?.parked !== 'deviation_no_progress'; i++) {
    last = await sup.tick(so, deps);
    for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => groupGone(o.pgid), 60000));
  }
  assert.equal(last?.out?.tickets?.['T-1']?.parked, 'deviation_no_progress', J({ blocked: Jd()?.blocked, out: last?.out?.tickets }));
  assert.equal(Jd()?.blocked?.['T-1'], undefined);
  assert.equal(fx.runs('a').length, 2, 'the worker ran again after the deviation and asked again');
  assert.equal(fx.readState().deviations.length, 1);
});

test('Codex 5: the verified brief bytes are what the launch reads (a private copy), never the mutable path', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } }, g5: { write: { 'src/g5.txt': 'g' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  const brief = prompt(fx, 'g5');
  ok(deviate(fx, { id: 'dev-g5', node: 'a', paths: ['src/g5.txt'], brief }));
  ok(fx.cli('drive'));
  const a = fx.readState().attempts.find(x => x.node === 'deviation-dev-g5');
  assert.ok(a.brief_copy && a.brief_copy !== brief, J(a));
  assert.equal(readFileSync(a.brief_copy, 'utf8'), readFileSync(brief, 'utf8'));
});

test('Codex 6: a replaced unit-review repair\'s successor keeps the finding ids from the unit\'s chain', async () => {
  const { carriedFindings } = await import('./engine-deviation.mjs');
  const S = { review_chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'FAIL', fix_findings: ['F1'] }],
    unit_reviews: { u1: { chain: [{ review_execution: 'urx-1', kind: 'original', outcome: 'FAIL', fix_findings: ['UF1'] }] } } };
  assert.deepEqual(carriedFindings(S, { kind: 'unit-review', unit: 'u1', review_execution: 'urx-1' }), ['UF1']);
  assert.deepEqual(carriedFindings(S, { kind: 'review', review_execution: 'rx-1' }), ['F1']);
  assert.deepEqual(carriedFindings(S, { kind: 'deviation', carries: [{ findings: ['UF1'] }, { findings: ['F1'] }] }), ['UF1', 'F1']);
});

test('Codex 7: on a legacy run the candidate_moved guidance offers no deviation route', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.editState((S) => { delete S.authority_model; });
  ok(fx.cli('drive'));
  ok(fx.gate('review', passReview('rx-1', fx.candidate())));
  writeFileSync(join(fx.repo, 'src', 'moved.txt'), 'moved');
  const n = driveNext(fx).next;
  assert.equal(n.code, 'candidate_moved', J(n));
  assert.ok(!/deviation/.test(n.reason), n.reason);
});


// ------------------------------------------------------------------ delta review 2 (RCA of the failed-row handling; N6-N9; Codex 2-5)

/** A run with one recorded paths-only deviation `dev-x` and node a driven, ready for its first original. */
function withDeviation(t, behaviour = {}) {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } }, ...behaviour } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-x', node: 'a', paths: ['src/x.txt'] }));
  ok(fx.cli('drive'));
  return fx;
}
const failRow = (id = 'dev-x') => ({ deviation_rows: [{ id, outcome: 'FAIL', evidence: 'an unrelated feature' }] });
const recordedFail = (fx, rx) => {
  const S = fx.readState(), r = S.review_chain.findLast(x => x.kind === 'original' && x.review_execution === rx);
  assert.ok(r, `original ${rx} is recorded`);
  assert.deepEqual([r.outcome, r.deviation_failed], ['FAIL', ['dev-x']]);
  assert.deepEqual(S.repairs.filter(x => x.kind === 'review'), [], 'no repair');
};

test('RCA row-loss 1: a FAIL row with a fixable finding and a MISSING repair brief is still recorded as a FAILed original', { skip: WIN_SKIP }, (t) => {
  const fx = withDeviation(t);
  const { repair_prompt_file: _b, ...noBrief } = failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'));
  refused(fx.gate('review', { ...noBrief, ...failRow() }), 'deviation_outside_objective');
  recordedFail(fx, 'rx-1');
  refused(fx.gate('review', review(fx, 'rx-1b', ['dev-x'])), 'retry_unauthorized'); // never a later PASS on the same candidate
});

test('RCA row-loss 2: a FAIL row on a PASS primary, a first original', { skip: WIN_SKIP }, (t) => {
  const fx = withDeviation(t);
  refused(fx.gate('review', { ...passReview('rx-1', fx.candidate()), ...failRow() }), 'deviation_outside_objective');
  recordedFail(fx, 'rx-1');
});

test('RCA row-loss 3: a FAIL row on a later original (the deviation\'s fresh original)', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } }, late: { write: { 'src/late.txt': 'x' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(deviate(fx, { id: 'dev-x', node: 'a', paths: ['src/late.txt'], brief: prompt(fx, 'late') }));
  ok(fx.cli('drive'));
  refused(fx.gate('review', { ...passReview('rx-dev-dev-x', fx.candidate()), ...failRow() }), 'deviation_outside_objective');
  recordedFail(fx, 'rx-dev-dev-x');
  refused(fx.gate('ship-ready', {}), 'deviation_outside_objective');
});

test('N6: a standing outside-objective judgment is cleared only by an owner RETRY on changed bytes; no factory route opens the next original', { skip: WIN_SKIP }, (t) => {
  const fx = withDeviation(t, { late: { write: { 'src/late.txt': 'x' } }, own: { write: { 'src/a.txt': 'owner-approved change' } } });
  refused(fx.gate('review', { ...passReview('rx-1', fx.candidate()), ...failRow() }), 'deviation_outside_objective');
  // route 1: a factory deviation recorded after the FAIL row gets no rx-dev dispatch and no authorization (paths only: the bytes stay)
  ok(deviate(fx, { id: 'dev-y', node: 'a', paths: ['src/late.txt'] }));
  const n = driveNext(fx).next;
  assert.deepEqual([n.action, n.code, n.stop_class], ['stop', 'deviation_outside_objective', 'owner'], J(n));
  refused(fx.gate('review', review(fx, 'rx-dev-dev-y', ['dev-x', 'dev-y'])), 'deviation_outside_objective');
  // route 2: a factory RETRY is refused while it stands
  fx.appendRunState(factoryRetry('rx-2', 'rx-1'));
  refused(fx.gate('review', review(fx, 'rx-2', ['dev-x', 'dev-y'])), 'deviation_outside_objective');
  // an owner RETRY on the same bytes passes review but does not clear it; on changed bytes it does
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-3', predecessor: 'rx-1', authorized_by: 'owner' });
  ok(fx.gate('review', review(fx, 'rx-3', ['dev-x', 'dev-y'])));
  refused(fx.gate('ship-ready', {}), 'deviation_outside_objective');
  writeFileSync(join(fx.repo, 'src', 'a.txt'), 'owner-approved change');
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-4', predecessor: 'rx-3', authorized_by: 'owner' });
  ok(fx.gate('review', review(fx, 'rx-4', ['dev-x', 'dev-y'])));
  assert.ok(fx.readState().events.some(e => e.type === 'REBIND' && e.nodes.includes('a')), 'ASTF-126: the accepted retry review rebinds the reviewed hand edit');
  ok(fx.gate('ship-ready', {}));
});

test('Codex-5: a deviation path is exact at runtime and in the scope record: a nonexistent path never becomes a subtree', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1', 'src/newdir/x.txt': 'sub' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-d', node: 'a', paths: ['src/newdir'] }));
  const d = fx.cli('drive');
  assert.ok(codes(d.out).includes('ownership_violation'), d.stdout);
  assert.match(fx.readState().nodes.a.reason, /src\/newdir\/x\.txt/);
});

test('N9: a refused dispatch leaves no private brief copy behind', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } }, n9: { write: { 'src/n9.txt': 'x' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(deviate(fx, { id: 'dev-n9', node: 'a', paths: ['src/n9.txt'], brief: prompt(fx, 'n9') }));
  fx.editState((S) => { S.config.billing = 'api'; }); // the carrier refuses API billing: prepareDispatch throws
  fx.cli('drive');
  const w = fx.readState().repairs.find(r => r.kind === 'deviation');
  assert.match(w.reason ?? '', /dispatch refused/);
  const left = existsSync(fx.attemptsDir()) ? readdirSync(fx.attemptsDir()).filter(f => f.endsWith('.brief')) : [];
  assert.deepEqual(left, []);
});

const SCANNER = `import { readFileSync } from 'node:fs';\nconst a = process.argv.slice(2);\nconst text = a.map(f => { try { return readFileSync(f, 'utf8'); } catch { return ''; } }).join('\\n');\n`
  + `const hit = /SECRET-[A-Za-z0-9]+/.exec(text);\nif (hit) process.stdout.write('found ' + hit[0] + '\\n');\nprocess.exit(hit ? 1 : 0);\n`;
function earlyRun(t, behaviour) {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF, earlyChecks: { version: 1 }, modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } },
    nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour });
  mkdirSync(join(fx.repo, '.ship-ticket'), { recursive: true });
  mkdirSync(join(fx.repo, 'tools'), { recursive: true });
  writeFileSync(join(fx.repo, 'tools', 'scan.mjs'), SCANNER);
  writeFileSync(join(fx.repo, '.ship-ticket', 't0.json'), J({ checks: [{ name: 'secrets', kind: 'secrets', cmd: [process.execPath, 'tools/scan.mjs', '{files}'], files: true, timeout_ms: 30000 }] }));
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' });
  g('add', '-A'); assert.equal(g('commit', '-q', '-m', 'declare early checks').status, 0);
  return fx;
}

test('Codex-2/N8: next counts only a PASSING prove (a completed failing generation is not proved)', { skip: WIN_SKIP }, (t) => {
  const fx = earlyRun(t, { a: { write: { 'src/a.txt': 'a1' } }, late: { write: { 'src/late.txt': 'SECRET-abc' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('prove', {}));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(deviate(fx, { id: 'dev-e', node: 'a', paths: ['src/late.txt'], brief: prompt(fx, 'late') }));
  assert.equal(driveNext(fx).next.command?.cmd, 'gate prove');
  assert.equal(fx.gate('prove', {}).status, 2, 'the declared secrets check fails');
  const n = driveNext(fx).next;
  assert.notEqual(n.command?.cmd, 'gate review', `a failed prove never lets the review dispatch: ${J(n)}`);
});

// ASTF-126: the default supervised path (no config.earlyChecks in the approved DAG)
const CHECK = { proof: { cmd: process.execPath, args: ['-e', 'process.exit(require("node:fs").readFileSync("src/a.txt", "utf8").includes("BROKEN") ? 1 : 0)'] } };

async function defaultRun(t, behaviour, { nodes = [{ id: 'a', writes: ['src/a.txt'] }], testCommands = CHECK, strong = 'claude-strong-x', early = null } = {}) {
  const fx = fixture(t, { commit: true, config: { testCommands, modelMap: { strong, inherit: 'claude-inherit-x' } },
    nodes, behaviour });
  writeFileSync(join(fx.root, 'fake-reviewer.cjs'), FAKE_REVIEWER);
  if (early) { // a T0 declaration committed at the merge base, before init
    mkdirSync(join(fx.repo, '.ship-ticket'), { recursive: true });
    writeFileSync(join(fx.repo, '.ship-ticket', 't0.json'), J({ checks: early }));
    for (const a of [['add', '.ship-ticket'], ['commit', '-q', '-m', 'declare early checks']]) assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: fx.repo }).status, 0);
  }
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: SUP_WAVE, endpoint: 'SHIP_READY', heavy_slots: 1,
    review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '6'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [join(fx.root, 'fake-reviewer.cjs'), plan.provider], shell: false }) };
  const so = { manifestPath: join(fx.root, 'W-D.wave.json'), stateDir: join(fx.root, 'journal') };
  const Jd = () => { try { return JSON.parse(readFileSync(join(so.stateDir, SUP_WAVE, 'journal.json'), 'utf8')); } catch { return null; } };
  const groupGone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  const sup = await fx.runModule('supervisor.mjs');
  let lastOut = null;
  const drive = async (until) => {
    let last;
    for (let i = 0; i < 40 && !until(Jd(), last); i++) {
      last = lastOut = await sup.tick(so, deps);
      for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => groupGone(o.pgid), 60000));
    }
    return last;
  };
  // ASTF-215: a correction without progress PARKS (the tick's result names it); a journal Block is something else
  const parked = () => lastOut?.out?.tickets?.['T-1']?.parked ?? null;
  const stop = () => Jd()?.blocked?.['T-1']?.code ?? parked();
  return { fx, Jd, drive, parked, stop, ops: () => Object.values(Jd()?.ops ?? {}) };
}
const gates = (S, gate) => S.events.filter(e => e.type === 'GATE' && e.gate === gate);

test('ASTF-126: a new supervised run catches a failing check before any reviewer, corrects it, proves it again, reviews once and ships on that proof', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const w = await defaultRun(t, { a: { write: { 'src/a.txt': 'BROKEN' } }, unknown: { write: { 'src/a.txt': 'fixed' } } });
  await w.drive(() => w.fx.readState().ship_ready);
  const S = w.fx.readState();
  assert.ok(S.ship_ready, J({ events: S.events.slice(-8), journal: w.Jd().blocked }));
  assert.deepEqual(gates(S, 'prove').map(e => e.ok), [false, true]);
  assert.equal(S.review_chain.filter(r => r.kind !== 'retry').length, 1, 'exactly one review');
  assert.ok(gates(S, 'prove')[1].seq < gates(S, 'review')[0].seq, 'proved before reviewed');
  assert.equal(S.attempts.filter(a => a.kind === 'proof').length, 2, 'ship-ready reuses the fresh proof');
  assert.ok(!w.ops().some(o => /rebind/.test(o.op)) && !S.events.some(e => e.type === 'REBIND'), 'no manual rebind');
});

test('ASTF-126: a correction that changes nothing parks the ticket with the failure; no reviewer is ever dispatched', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const w = await defaultRun(t, { a: { write: { 'src/a.txt': 'BROKEN' } } });
  await w.drive((journal) => w.stop());
  assert.equal(w.parked(), 'proof_correction_no_effect', J(w.Jd()));
  assert.ok(!w.ops().some(o => o.kind === 'agent' || o.op === 'gate.review'), J(w.ops().map(o => o.op)));
});

test('ASTF-126: corrections that change bytes without fixing never starve the node that holds the defect', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const testCommands = { proof: { cmd: process.execPath, args: ['-e', 'process.exit(require("node:fs").readFileSync("src/b.txt", "utf8").includes("BROKEN") ? 1 : 0)'] } };
  const built = { a: { write: { 'src/a.txt': 'a1' } }, b: { write: { 'src/b.txt': 'BROKEN' } } };
  const w = await defaultRun(t, built, { testCommands, nodes: [{ id: 'a', writes: ['src/a.txt'] }, { id: 'b', writes: ['src/b.txt'] }] });
  let n = 0;
  await w.drive((journal) => {
    // the next correction's worker follows the node it was recorded for: a's changes bytes only, b's fixes the defect
    const last = w.fx.readState().deviations?.at(-1);
    if (last) w.fx.behave({ ...built, unknown: { write: last.id.endsWith('-b') ? { 'src/b.txt': 'fixed' } : { 'src/a.txt': `a-again-${++n}` } } });
    return w.fx.readState().review_chain?.length || w.stop();
  });
  const S = w.fx.readState();
  assert.deepEqual(S.deviations.map((d) => d.id.slice(-2)), ['-a', '-b'], J(S.deviations.map((d) => d.id)));
  assert.notEqual(S.deviations[0].id.slice(0, -2), S.deviations[1].id.slice(0, -2), 'a\'s correction changed bytes: a new failure');
  assert.ok(S.review_chain?.length, J({ events: S.events.slice(-8), journal: w.Jd().blocked }));
});

test('ASTF-126: corrections that keep changing bytes while the same check fails escalate, ask for a root cause, then park', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const built = { a: { write: { 'src/a.txt': 'BROKEN' } } };
  // two strong models: escalation never takes the only model left to review the work
  const testCommands = { proof: { cmd: process.execPath, args: ['-e', 'if (require("node:fs").readFileSync("src/a.txt", "utf8").includes("BROKEN")) { console.log("src/a.txt is broken"); process.exit(1); }'] } };
  const w = await defaultRun(t, built, { strong: ['claude-strong-x', 'claude-strong-y'], testCommands });
  const behave = () => w.fx.behave({ ...built, unknown: { write: { 'src/a.txt': `BROKEN again ${w.fx.readState().deviations?.length ?? 0}` } } });
  await w.drive((journal) => { behave(); return w.stop(); });
  assert.equal(w.parked(), 'proof_correction_no_progress', J(w.Jd().blocked));
  const launches = () => readFileSync(join(w.fx.root, 'launches.log'), 'utf8').trim().split('\n');
  const corrections = launches().filter((l) => l.startsWith('unknown '));
  assert.deepEqual(corrections, ['unknown claude-inherit-x', 'unknown claude-strong-x', 'unknown claude-strong-x']);
  const S = w.fx.readState();
  assert.equal(S.deviations.length, 3);
  assert.equal(S.proof_failures.length, 4);
  const briefs = S.deviations.map((d) => readFileSync(d.brief, 'utf8'));
  assert.deepEqual(briefs.map((b) => /state the root cause first and change the approach/.test(b)), [false, false, true]);
  const before = [launches().length, w.ops().length];
  let ticks = 0;
  await w.drive(() => { behave(); return ticks++ >= 3; });
  assert.deepEqual([launches().length, w.ops().length], before, 'nothing more is dispatched');
  assert.ok(!w.ops().some(o => o.kind === 'agent' || o.op === 'gate.review'), J(w.ops().map(o => o.op)));
});

test('ASTF-126: an early check that keeps failing the same way parks as no progress although every test command passes', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const built = { a: { write: { 'src/a.txt': 'a1' } } };
  const early = [{ name: 'lint', kind: 'lint', cmd: [process.execPath, '-e', 'console.log("src/a.txt: lint error"); process.exit(1)'], files: false, timeout_ms: 30000 }];
  const w = await defaultRun(t, built, { early, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } }, strong: ['claude-strong-x', 'claude-strong-y'] });
  // the drive is capped: without the stop the corrections would go on for ever
  await w.drive((journal) => {
    const n = w.fx.readState().deviations?.length ?? 0;
    w.fx.behave({ ...built, unknown: { write: { 'src/a.txt': `harmless ${n}` } } });
    return w.stop() || n > 5;
  });
  const S = w.fx.readState();
  assert.equal(w.parked(), 'proof_correction_no_progress', J({ blocked: w.Jd().blocked, failures: S.proof_failures?.map((r) => r.failed), events: S.events.slice(-8) }));
  assert.ok(S.events.some((e) => e.type === 'LOCAL_PROOF' && e.passed), 'every test command passed');
  assert.equal(S.deviations.length, 3);
  assert.ok(!w.ops().some(o => o.kind === 'agent' || o.op === 'gate.review'), J(w.ops().map(o => o.op)));
});

test('ASTF-126: corrections whose failing check set keeps changing continue past that point', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const check = (mark) => ({ cmd: process.execPath, args: ['-e', `process.exit(require("node:fs").readFileSync("src/a.txt", "utf8").includes("${mark}") ? 1 : 0)`] });
  const built = { a: { write: { 'src/a.txt': 'X' } } };
  const w = await defaultRun(t, built, { testCommands: { proof: check('X'), lint: check('Y'), types: check('Z') } });
  const rounds = ['XY', 'Y', 'XZ', 'Z', 'fixed'];
  await w.drive((journal) => {
    const n = w.fx.readState().deviations?.length ?? 0;
    // the behaviour of the NEXT correction: set before its dispatch, after its record
    if (n) w.fx.behave({ ...built, unknown: { write: { 'src/a.txt': rounds[n - 1] } } });
    return w.fx.readState().review_chain?.length || w.stop();
  });
  const S = w.fx.readState();
  assert.equal(S.deviations.length, 5, J({ deviations: S.deviations.map((d) => d.reason), journal: w.Jd().blocked }));
  assert.ok(S.review_chain?.length, J({ events: S.events.slice(-8), journal: w.Jd().blocked }));
});

test('ASTF-126: one check whose report keeps improving is never stopped as no progress', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  // four failing items, then three, two, one: the same command name and exit code every round
  const testCommands = { proof: { cmd: process.execPath, args: ['-e', 'const s = require("node:fs").readFileSync("src/a.txt", "utf8"); if (s === "fixed") process.exit(0); console.log(s); process.exit(1)'] } };
  const built = { a: { write: { 'src/a.txt': '4 tests failed' } } };
  const w = await defaultRun(t, built, { testCommands });
  const rounds = ['3 tests failed', '2 tests failed', '1 tests failed', 'other failure', 'fixed'];
  await w.drive((journal) => {
    const n = w.fx.readState().deviations?.length ?? 0;
    if (n) w.fx.behave({ ...built, unknown: { write: { 'src/a.txt': rounds[n - 1] } } });
    return w.fx.readState().review_chain?.length || w.stop();
  });
  assert.ok(w.fx.readState().review_chain?.length, J(w.Jd().blocked));
  assert.equal(w.fx.readState().deviations.length, 5);
});

test('ASTF-126: incidental differences are not progress; real failure differences are', async () => {
  const { failureSignature } = await import('./engine-prove.mjs');
  const sig = (s) => failureSignature(s, '/repo');
  const same = {
    time: ['error at 2026-01-02T03:04:05.123Z', 'error at 2027-11-12T13:14:15.999Z'],
    duration: ['✕ adds (3 ms) failed', '✕ adds (41 ms) failed'],
    order: ['error one\nerror two', 'error two\nerror one'],
    id: ['error run 3fa9c1d2 of 1700000000123', 'error run 99bc01aa of 1700000999999'],
    uuid: ['error 123e4567-e89b-12d3-a456-426614174000', 'error 00000000-1111-2222-3333-444444444444'],
    temp: ['error in /var/folders/ab/T/x-1/f', 'error in /var/folders/cd/T/y-2/f'],
    position: ['Error at /repo/a.js:3:5', 'Error at /repo/a.js:41:9'],
    tsc: ['a.ts(12,5): error TS2322', 'a.ts(40,9): error TS2322'],
    eslint: ['  12:5  error  no-unused', '  14:7  error  no-unused'],
    ordinal: ['not ok 3 - adds', 'not ok 5 - adds'],
    passed: ['Tests: 1 failed, 3 passed, 4 total', 'Tests: 1 failed, 4 passed, 5 total'],
    port: ['error: connect ECONNREFUSED 127.0.0.1:49152', 'error: connect ECONNREFUSED 127.0.0.1:51877'],
    makefile: ['Makefile:12: error', 'Makefile:40: error'],
    extra: ['error: boom', 'error: boom\nstarting server\ncache warmed'],
  };
  for (const [name, [a, b]] of Object.entries(same)) assert.equal(sig(a), sig(b), name);
  const changed = {
    'jest test': ['FAIL a\n  ● math › adds', 'FAIL a\n  ● math › subtracts'],
    'jest received': ['FAIL a\n Received: 1', 'FAIL a\n Received: 3'],
    'go got': ['--- FAIL: TestX\n x_test.go:12: got 1, want 2', '--- FAIL: TestX\n x_test.go:12: got 3, want 2'],
    'tap actual': ['not ok 1 - a\n  actual: 1', 'not ok 1 - a\n  actual: 3'],
    'json value': ['error {"status":200}', 'error {"status":500}'],
    'large number': ['expected 1000000 rows: error', 'expected 2000000 rows: error'],
  };
  for (const [name, [a, b]] of Object.entries(changed)) assert.notEqual(sig(a), sig(b), name);
  assert.equal(sig(' \n'), null, 'a silent check');
});

/** Drive a one-node run whose n-th correction writes `next(n)`, to review or a park (at most `cap` corrections). */
async function corrections(t, script, next, { cap = 8 } = {}) {
  const built = { a: { write: { 'src/a.txt': next(0) } } };
  const w = await defaultRun(t, built, { testCommands: { proof: { cmd: process.execPath, args: ['-e', `const s = require("node:fs").readFileSync("src/a.txt", "utf8"); ${script}`] } } });
  // the behaviour of correction n is set when n-1 are recorded, before its dispatch or after its record
  const step = (journal) => {
    const n = w.fx.readState().deviations?.length ?? 0;
    w.fx.behave({ ...built, unknown: { write: { 'src/a.txt': next(Math.max(n, 1)) } } });
    return w.fx.readState().review_chain?.length || w.stop() || n > cap;
  };
  for (let i = 0; i < 3 && !w.fx.readState().review_chain?.length && !w.stop(); i++) await w.drive(step);
  return { ...w, S: w.fx.readState(), code: w.parked() ?? undefined, blocked: w.Jd().blocked?.['T-1'] };
}

test('ASTF-126 supervised: output that differs only incidentally parks as no progress', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const r = await corrections(t, 'const x = Math.random(); console.log("log " + x); const l = ["not ok " + (1 + (x * 9 | 0)) + " - adds (" + (x * 99 | 0) + " ms)", "Error at " + process.cwd() + "/src/a.txt:" + (x * 99 | 0) + " " + new Date().toISOString()]; console.log((x > 0.5 ? l.reverse() : l).join("\\n")); process.exit(1)', (n) => `v${n}`);
  assert.deepEqual([r.code, r.S.deviations.length], ['proof_correction_no_progress', 3]);
});

test('ASTF-126 supervised: a failure that changes only on stderr is progress', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const names = ['adds', 'subtracts', 'divides', 'rounds', 'parses'];
  const r = await corrections(t, 'if (s === "fixed") process.exit(0); console.error("FAIL a.test.js\\n  ● math › " + s); process.exit(1)', (n) => names[n] ?? 'fixed');
  assert.deepEqual([r.code, r.S.deviations.length, !!r.S.review_chain?.length], [undefined, 5, true]);
});

test('ASTF-126 supervised: a silent failing check reaches the blocker', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const r = await corrections(t, 'process.exit(1)', (n) => `v${n}`);
  assert.deepEqual([r.code, r.S.deviations.length], ['proof_correction_no_progress', 3]);
});

test('ASTF-126 supervised: A, A, A, A+B: a first added failure is not progress but gets its own root-cause correction before the park', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const reports = ['A', 'A', 'A', 'A+B'];
  const r = await corrections(t, 'for (const x of s.split("#")[0].split("+")) console.log("error " + x); process.exit(1)', (n) => `${reports[n] ?? 'A+B'}#${n}`);
  assert.deepEqual([r.code, r.S.deviations.length, r.S.proof_failures.length], ['proof_correction_no_progress', 4, 5]);
});

test('ASTF-126 supervised: stderr text reaches no file and no Block reason', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const token = 'sk-planted-' + 'f00dfeedbeef';
  const r = await corrections(t, `console.error("Error: auth failed for " + Buffer.from("${Buffer.from(token).toString('hex')}", "hex")); process.exit(1)`, (n) => `v${n}`);
  assert.equal(r.code, 'proof_correction_no_progress');
  const { failureSignature } = await import('./engine-prove.mjs');
  assert.equal(r.S.proof_failures[0].failed[0].output, failureSignature(`Error: auth failed for ${token}`, r.fx.repo), 'the engine did read it');
  const files = readdirSync(r.fx.root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath ?? e.path, e.name));
  for (const want of ['journal.json', '.envelope.json', 'T-1.md', '.brief.md']) assert.ok(files.some((f) => f.endsWith(want)), `scan covers ${want}`);
  assert.deepEqual(files.filter((f) => readFileSync(f).includes(token)), []);
  assert.ok(files.some((f) => readFileSync(f).includes(r.S.proof_failures[0].failed[0].output)), 'the scan covers the state');
  assert.ok(!J(r.Jd()).includes(token));
});

test('ASTF-126: a report that only gains lines, none of them failure-looking, is not progress', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const testCommands = { proof: { cmd: process.execPath, args: ['-e', 'const s = require("node:fs").readFileSync("src/a.txt", "utf8"); if (s === "fixed") process.exit(0); console.log(s); process.exit(1)'] } };
  const built = { a: { write: { 'src/a.txt': 'widget is wrong' } } };
  const w = await defaultRun(t, built, { testCommands });
  await w.drive((journal) => {
    const n = w.fx.readState().deviations?.length ?? 0;
    w.fx.behave({ ...built, unknown: { write: { 'src/a.txt': ['widget is wrong', ...Array.from({ length: n + 1 }, (_, i) => `note ${'x'.repeat(i + 1)}`)].join('\n') } } });
    return w.fx.readState().review_chain?.length || w.stop();
  });
  assert.equal(w.parked(), 'proof_correction_no_progress', J(w.Jd().blocked));
  assert.equal(w.fx.readState().deviations.length, 3);
});

test('ASTF-126: a failure count beside the failures is not identity; alone it is; short hex results differ, millisecond stamps do not', async () => {
  const { failureSignature } = await import('./engine-prove.mjs');
  const sig = (s) => failureSignature(s, '/repo').split(' ');
  for (const [one, two] of [['not ok 1 - a\n# fail 1', 'not ok 1 - a\nnot ok 2 - b\n# fail 2'], ['x a failed\nTests: 1 failed, 3 passed, 4 total', 'x a failed\nx b failed\nTests: 2 failed, 2 passed, 4 total'], ['Error: a\n1 failing', 'Error: a\nError: b\n2 failing'], ['✖ a failed\nℹ fail 1', '✖ a failed\n✖ b failed\nℹ fail 2'], ['FAILED t.py::a\n===== 1 failed in 0.12s =====', 'FAILED t.py::a\nFAILED t.py::b\n===== 2 failed in 0.20s ====='], ['test a ... FAILED\ntest result: FAILED. 3 passed; 1 failed; 0 ignored; finished in 0.00s', 'test a ... FAILED\ntest b ... FAILED\ntest result: FAILED. 2 passed; 2 failed; 0 ignored; finished in 0.00s'], ['Failed asserting a\nTests: 4, Assertions: 4, Failures: 1.', 'Failed asserting a\nFailed asserting b\nTests: 4, Assertions: 4, Failures: 2.'], ['[ERROR] a\n[ERROR] Tests run: 4, Failures: 1, Errors: 0, Skipped: 0', '[ERROR] a\n[ERROR] b\n[ERROR] Tests run: 4, Failures: 2, Errors: 0, Skipped: 0'], ['A > a FAILED\n4 tests completed, 1 failed', 'A > a FAILED\nA > b FAILED\n4 tests completed, 2 failed'], ['Failed a\nFailed!  - Failed: 1, Passed: 3, Total: 4, Duration: 50 ms - A.dll (net8.0)', 'Failed a\nFailed b\nFailed!  - Failed: 2, Passed: 2, Total: 4, Duration: 50 ms - A.dll (net8.0)'], ['a.ts(1,1): error TS1: x\nFound 1 error in a.ts:1', 'a.ts(1,1): error TS1: x\nb.ts(1,1): error TS1: y\nFound 2 errors in 2 files.']]) {
    assert.ok(sig(one).every((l) => sig(two).includes(l)), `${one}: A is contained in A+B`);
  }
  assert.notDeepEqual(sig('4 tests failed'), sig('3 tests failed'));
  assert.notDeepEqual(sig('FAIL expected 0x12, received 0x13'), sig('FAIL expected 0x12, received 0x14'));
  assert.notDeepEqual(sig('FAIL a\nError 404 from /x'), sig('FAIL a\nError 500 from /x'), 'a status code is a result, not a total');
  assert.notDeepEqual(sig('not ok 1 - keeps a\nnot ok 2 - failed 404 requests'), sig('not ok 1 - keeps a\nnot ok 2 - failed 500 requests'), 'a test name is not a total');
  assert.notDeepEqual(sig('FAIL CRC32 received 0xcafebabe'), sig('FAIL CRC32 received 0xfeedface'));
  assert.deepEqual(sig('ERROR 00:00:00,101 refused'), sig('ERROR 00:00:00,102 refused'));
});

test('ASTF-126 supervised: two different checks failing in turn get a root-cause correction before the park', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const check = (mark) => ({ cmd: process.execPath, args: ['-e', `process.exit(require("node:fs").readFileSync("src/a.txt", "utf8").startsWith("${mark}") ? 1 : 0)`] });
  const built = { a: { write: { 'src/a.txt': 'X0' } } };
  const w = await defaultRun(t, built, { testCommands: { proof: check('X'), lint: check('Y') } });
  await w.drive((journal) => {
    const n = w.fx.readState().deviations?.length ?? 0;
    w.fx.behave({ ...built, unknown: { write: { 'src/a.txt': `${n % 2 ? 'X' : 'Y'}${n + 1}` } } });
    return w.fx.readState().review_chain?.length || w.stop();
  });
  assert.equal(w.parked(), 'proof_correction_no_progress', J(w.Jd().blocked));
  assert.match(readFileSync(w.fx.readState().deviations.at(-1).brief, 'utf8'), /state the root cause first/);
});

test('ASTF-126: a proof that fails in ship-ready\'s own re-proof is corrected by a technical deviation, not parked', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const testCommands = { proof: { cmd: process.execPath, args: ['-e', 'const fs = require("node:fs"); process.exit(fs.existsSync("../strict") && !fs.readFileSync("src/a.txt", "utf8").includes("fixed") ? 1 : 0)'] } };
  const w = await defaultRun(t, { a: { write: { 'src/a.txt': 'a1' } }, unknown: { write: { 'src/a.txt': 'fixed' } } }, { testCommands });
  await w.drive(() => w.fx.readState().review_chain?.length);
  assert.equal(w.fx.readState().ship_ready ?? null, null, 'reviewed, not yet shipped');
  // the base moves (same candidate), so ship-ready runs the proof again, and now it fails
  writeFileSync(join(w.fx.root, 'strict'), '');
  assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base moves'], { cwd: w.fx.repo }).status, 0);
  await w.drive((journal) => w.fx.readState().ship_ready || w.stop());
  const S = w.fx.readState();
  assert.equal(gates(S, 'ship-ready')[0]?.code, 'proof_failed', J(gates(S, 'ship-ready')));
  assert.match(S.deviations?.[0]?.id ?? '', /^proof-failure-.*-a$/, J({ events: S.events.slice(-8), journal: w.Jd().blocked }));
  assert.ok(S.ship_ready, J({ events: S.events.slice(-8), journal: w.Jd().blocked }));
});

test('ASTF-126: the first review refused for a stale proof is answered by gate prove; the same refusal again latches', { skip: WIN_SKIP }, (t) => {
  const fx = earlyRun(t, { a: { write: { 'src/a.txt': 'a1' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('prove', {}));
  const path = fx.env.PATH;
  const stale = (dir) => {
    fx.env.PATH = join(fx.root, dir) + ':' + path;
    refused(fx.gate('review', review(fx, 'rx-1'), { prove: false }), 'prove_required');
    return driveNext(fx).next;
  };
  const first = stale('other-bin');
  assert.equal(first.command?.cmd, 'gate prove', J(first));
  ok(fx.gate('prove', {}));
  const proved = driveNext(fx).next;
  assert.equal(proved.command?.cmd, 'gate review', J(proved));
  const again = stale('third-bin');
  assert.deepEqual([again.action, again.facts?.key?.code], ['stop', 'prove_required'], J(again));
});

test('D1: a prove refusal is scoped to the proof it rejected: after a later passing prove on changed work, a deviation\'s next names gate prove again', { skip: WIN_SKIP }, (t) => {
  const fx = earlyRun(t, { a: { write: { 'src/a.txt': 'SECRET-abc' } }, late: { write: { 'src/late.txt': 'x' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  assert.equal(fx.gate('prove', {}).status, 2, 'the declared secrets check fails');
  fx.behave({ a: { write: { 'src/a.txt': 'clean' } }, late: { write: { 'src/late.txt': 'x' } } });
  writeFileSync(join(fx.repo, 'src', 'a.txt'), 'changed'); // the work changes: node a drifts and re-runs clean
  ok(fx.cli('drive'));
  ok(fx.gate('prove', {}));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(deviate(fx, { id: 'dev-d1', node: 'a', paths: ['src/late.txt'], brief: prompt(fx, 'late') }));
  const n = driveNext(fx).next;
  assert.equal(n.command?.cmd, 'gate prove', `the old refusal of another proof does not latch: ${J(n)}`);
});

test('D4: on an earlyChecks run next schedules gate prove before a generation\'s fresh review (generation precedence kept)', { skip: WIN_SKIP }, async (t) => {
  const fx = earlyRun(t, { a: { write: { 'src/a.txt': 'a1' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('prove', {}));
  ok(fx.gate('review', review(fx, 'rx-1')));
  const last = join(fx.root, 'drive-d4.json');
  writeFileSync(last, fx.cli('drive').stdout);
  const st = fx.cli('status').out;
  writeFileSync(join(fx.repo, 'src', 'b-new.txt'), 'the generation\'s change'); // the candidate the prove has not seen
  fx.editState((S) => { S.succession = { g: 1, generations: [{ g: 1, kind: 'correction', review_required: true, renewed: {} }] }; });
  const { readRun, nextStep } = await fx.runModule('engine-accepted.mjs');
  const n = nextStep(await readRun({ repoRoot: fx.repo, ticket: 'T-1', runId: 'run-1', lastFile: last, statusFn: async () => st }));
  assert.equal(n.command?.cmd, 'gate prove', J(n));
});

test('Codex-4: a resolved deviation refusal never masks a newer refusal of the same gate', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { write: { 'src/a.txt': 'a1' } } },
    config: { testCommands: { proof: { cmd: process.execPath, args: ['-e', 'process.exit(require("node:fs").existsSync(process.env.PROOF_FLAG ?? "") ? 1 : 0)'] } } } });
  fx.env.PROOF_FLAG = join(fx.root, 'proof-fails');
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(deviate(fx, { id: 'dev-m', node: 'a', paths: ['src/m.txt'] }));
  refused(fx.gate('ship-ready', {}), 'deviation_unreviewed');
  refused(fx.gate('ship-ready', {}), 'deviation_unreviewed'); // a no-progress pair of the now-resolved cause
  ok(fx.gate('review', review(fx, 'rx-dev-dev-m', ['dev-m'])));
  writeFileSync(fx.env.PROOF_FLAG, '');
  // ASTF-126: ship-ready reuses the pre-review proof until its inputs move (a base commit that keeps the candidate)
  assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base moves'], { cwd: fx.repo }).status, 0);
  const newer = fx.gate('ship-ready', {});
  assert.equal(newer.status, 2);
  const n = driveNext(fx).next;
  assert.deepEqual([n.action, n.facts?.key?.code], ['stop', newer.out.code], `the newer refusal is the one named: ${J(n)}`);
});

test('D2 (ASTF-196): a deviation naming another node\'s declared write is accepted as an exact file; that node keeps its directory', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }, { id: 'b', writes: ['src/gen'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, b: { write: { 'src/gen/x.txt': 'b' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-gen', node: 'a', paths: ['src/gen'] }));
  refused(deviate(fx, { id: 'dev-case', node: 'a', paths: ['SRC/Gen'] }), 'deviation_invalid');
  ok(fx.cli('drive'), 'b still owns what lies under its directory');
});

test('D3: "already owned" uses the runtime predicate and the paths a deviation actually added', { skip: WIN_SKIP }, (t) => {
  // an exact deviation path never owns a descendant: a report for one is a request
  const sub = extraFile(t, { a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: ['src/newdir/x.txt'] } } });
  ok(sub.cli('init', { dag: sub.dagFile }));
  ok(deviate(sub, { id: 'dev-nd', node: 'a', paths: ['src/newdir'] }));
  sub.cli('drive');
  assert.deepEqual(sub.readState().nodes.a.deviation_request, { paths: ['src/newdir/x.txt'], cause: 'needs_outside_ownership' });
  // a deviation that only listed an approved path added nothing: a first report of that path is no repeat
  const own = extraFile(t, { a: { write: { 'src/a.txt': 'a1' } }, w: { write: { 'src/a.txt': 'w' } } });
  ok(own.cli('init', { dag: own.dagFile }));
  ok(deviate(own, { id: 'dev-own', node: 'a', paths: ['src/a.txt'], brief: prompt(own, 'w') }));
  own.behave({ a: { write: { 'src/a.txt': 'a1' }, report: { needs_outside_ownership: ['src/a.txt'] } }, w: { write: { 'src/a.txt': 'w' } } });
  own.cli('drive');
  assert.equal(own.readState().nodes.a.deviation_request, undefined);
});

test('Codex-2: on a supervised run a FAIL row hands the ticket to the owner (authority Block releases the marker); the owner\'s RETRY on changed work then opens the original; no reviewer is re-run for the refused execution', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF, modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } },
    nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { write: { 'src/a.txt': 'a1', 'src/extra.txt': 'helper' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  assert.equal(fx.cli('drive').status, 2);
  writeFileSync(join(fx.root, 'fake-reviewer.cjs'), FAKE_REVIEWER);
  writeFileSync(join(fx.root, 'fail-rows'), ''); // the primary judges the deviation outside the objective
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: SUP_WAVE, endpoint: 'SHIP_READY', heavy_slots: 1,
    review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '7'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [join(fx.root, 'fake-reviewer.cjs'), plan.provider], shell: false }) };
  const so = { manifestPath: join(fx.root, 'W-D.wave.json'), stateDir: join(fx.root, 'journal') };
  const Jd = () => { try { return JSON.parse(readFileSync(join(so.stateDir, SUP_WAVE, 'journal.json'), 'utf8')); } catch { return null; } };
  const groupGone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  for (let i = 0; i < 20 && !Jd()?.blocked?.['T-1']; i++) { await sup.tick(so, deps); for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => groupGone(o.pgid), 60000)); }
  const b = Jd()?.blocked?.['T-1'];
  assert.deepEqual([b?.code, b?.needs], ['authority_required', 'RETRY'], J(Jd()?.blocked));
  const S = fx.readState(), failed = S.review_chain.findLast(r => r.kind === 'original');
  assert.deepEqual(failed.deviation_failed, [S.deviations[0].id]);
  // the refused execution's reviewers are never re-run (the cached artifacts are the only submission)
  assert.equal(Object.values(Jd().ops).filter(o => o.op === 'review.primary').length, 1);
  // the owner: changed work, a RETRY, the review (the Block released the supervision marker)
  writeFileSync(join(fx.repo, 'src', 'extra.txt'), 'the owner-approved helper');
  fx.appendRunState({ run_id: 'run-1', event: 'RETRY', review_execution: 'rx-owner', predecessor: failed.review_execution, authorized_by: 'owner' });
  ok(fx.gate('review', review(fx, 'rx-owner', [S.deviations[0].id])));
});


// ------------------------------------------------------------------ delta review 4 (one-reviewer rows, malformed rows, the refusal boundary)

/** A real supervised run of `fx` (fake reviewer CLIs), ticking until `done`. */
async function supervised(t, fx, done, max = 24) {
  writeFileSync(join(fx.root, 'fake-reviewer.cjs'), FAKE_REVIEWER);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: SUP_WAVE, endpoint: 'SHIP_READY', heavy_slots: 1,
    review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '8'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [join(fx.root, 'fake-reviewer.cjs'), plan.provider], shell: false }) };
  const so = { manifestPath: join(fx.root, 'W-D.wave.json'), stateDir: join(fx.root, 'journal') };
  const Jd = () => { try { return JSON.parse(readFileSync(join(so.stateDir, SUP_WAVE, 'journal.json'), 'utf8')); } catch { return null; } };
  const gone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  const outs = [];
  for (let i = 0; i < max && !done(Jd()); i++) { outs.push((await sup.tick(so, deps)).out); for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => gone(o.pgid), 60000)); }
  return { J: Jd(), outs };
}
/** A run with one recorded paths-only deviation, driven, ready for a supervised first original; `light`: recorded low + STANDARD (one reviewer). */
function readyForReview(t, { light = false } = {}) {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF, modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } },
    nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { write: { 'src/a.txt': 'a1' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-r', node: 'a', paths: ['src/r.txt'] }));
  ok(fx.cli('drive'));
  if (light) {
    const base = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).stdout.trim().slice(0, 12);
    const line = `risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${base}; head=planned; declaration=none`;
    fx.editState((S) => { S.classification = { complexity: 'low', severity: 'STANDARD', base, line, debate_attested: true }; });
  }
  return fx;
}
const chainOriginal = (fx) => fx.readState().review_chain.findLast((r) => r.kind === 'original');

test('delta 4 (1): a supervised ONE-reviewer original on a run with a deviation reaches the gate with the primary\'s rows and passes', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const fx = readyForReview(t, { light: true });
  const { J: Jn, outs } = await supervised(t, fx, () => Boolean(chainOriginal(fx)));
  const rec = chainOriginal(fx);
  assert.ok(rec, `an original was recorded: ${J(outs.slice(-2))} ${J(Jn?.blocked)}`);
  assert.equal(Object.values(Jn.ops).filter((o) => o.op === 'review.second').length, 0, 'one reviewer');
  assert.deepEqual([rec.outcome, rec.deviation_rows.map((r) => r.id)], ['PASS', ['dev-r']]);
});

test('delta 4 (2): object-valued deviation_rows on a FAIL primary reach the gate (deviation_review_missing), never a supervisor_error Block', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const fx = readyForReview(t);
  writeFileSync(join(fx.root, 'fail-primary'), ''); writeFileSync(join(fx.root, 'object-rows'), '');
  const collected = (Jx) => Object.values(Jx?.ops ?? {}).some((o) => o.op === 'review' && o.state === 'recorded') || Boolean(Jx?.blocked?.['T-1']);
  const { J: Jn } = await supervised(t, fx, collected);
  assert.equal(Jn.blocked['T-1'], undefined, J(Jn.blocked));
  const op = Object.values(Jn.ops).find((o) => o.op === 'review');
  assert.deepEqual([op?.result?.outcome, op?.result?.code], ['refused', 'deviation_review_missing'], J(op?.result));
  assert.equal(chainOriginal(fx), undefined);
  const { J: retry, outs: trail } = await supervised(t, fx, j => Object.values(j.ops).some(o => o.op === 'review.primary' && o.gen === `${op.gen}.f1`));
  assert.ok(Object.values(retry.ops).some(o => o.op === 'review.primary' && o.gen === `${op.gen}.f1`), J([Object.keys(retry.ops),retry.blocked,trail.at(-1)?.reasons,trail.at(-1)?.tickets]));
  assert.equal(chainOriginal(fx), undefined, 'the refused artifact did not receive gate credit');
});

test('delta 4 (declined boundary pinned): a refused review records nothing; the same artifacts resubmitted give the same refusal, and once the prerequisite holds they record the FAIL, never a PASS', { skip: WIN_SKIP }, (t) => {
  const fx = secRun(t, { impl: { write: { 'src/impl.txt': 'done' } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(deviate(fx, { id: 'dev-x', node: 'impl', paths: ['src/x.txt'] }));
  ok(fx.cli('drive'));
  ok(fx.gate('red', { node: 'api' }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const cand = fx.candidate();
  const cached = { ...passReview('rx-1', cand), deviation_rows: [{ id: 'dev-x', outcome: 'FAIL', evidence: 'unrelated feature' }] }; // the pair rows are missing
  const first = fx.gate('review', cached);
  assert.equal(first.status, 2);
  assert.notEqual(first.out.code, 'deviation_outside_objective', 'a later prerequisite refused it');
  assert.equal(fx.readState().review_chain.length, 0, 'a refused review records nothing');
  assert.equal(fx.gate('review', cached).out.code, first.out.code, 'the same artifacts: the same refusal');
  const rule = [{ subject_id: 'no-catch-all', outcome: 'PASS', evidence: 'src/a.txt:1' }, ...fx.ids.map(id => ({ subject_id: id, outcome: 'PASS', evidence: SEC_SPEC }))];
  refused(fx.gate('review', { ...cached, primary: primaryReview(cand, { rule_rows: rule }) }), 'deviation_outside_objective');
  assert.deepEqual(chainOriginal(fx).deviation_failed, ['dev-x']);
});

// ------------------------------------------------------------------ ASTF-156: a CI correction after SHIP_READY (the supervisor's recovery route)

/** One node a, reviewed and SHIP_READY; `fix` is the corrective work's behaviour. */
function shippedRun(t, fix) {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: fix } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(fx.gate('ship-ready', {}));
  return fx;
}
const ciDeviation = (fx, id = 'ci-0123456789ab') => deviate(fx, { id, authorized_by: 'factory:supervisor', node: 'a', brief: prompt(fx, 'fix'), reason: 'CI correction of the published head: implementation defect' });

test('ASTF-156: a factory CI correction recorded after SHIP_READY (brief-only, id keyed by the head) is driven, owes the deviation\'s fresh original (no RETRY) and reaches SHIP_READY on a NEW candidate that publication accepts; the same id again changes nothing', { skip: WIN_SKIP }, async (t) => {
  const fx = shippedRun(t, { 'src/a.txt': 'a2 corrected' });
  const { publishPreconditions } = await import('./publish-ops.mjs');
  const X1 = fx.readState().ship_ready.candidate_id;
  const r = ciDeviation(fx);
  ok(r);
  assert.equal(r.out.code, 'deviation_recorded');
  assert.equal(ciDeviation(fx).out.code, 'deviation_exists', 'idempotent across interruption: the same id and content');
  assert.equal(publishPreconditions(fx.readState(), { code: 'owner_publish' }).ok, false, 'delivery stops until the correction is reviewed');
  assert.equal(driveNext(fx).next.command?.cmd, 'gate prove', 'ASTF-126: the corrected candidate is proved before its review');
  ok(fx.gate('prove', {}));
  const { next } = driveNext(fx);
  assert.deepEqual([next.action, next.command?.input], ['dispatch', { kind: 'original', review_execution: 'rx-dev-ci-0123456789ab' }], J(next));
  assert.equal(readFileSync(join(fx.repo, 'src', 'a.txt'), 'utf8'), 'a2 corrected', 'the corrective work ran');
  ok(fx.gate('review', review(fx, 'rx-dev-ci-0123456789ab', ['ci-0123456789ab'])));
  const sr = fx.gate('ship-ready', {});
  ok(sr);
  const S = fx.readState();
  assert.notEqual(S.ship_ready.candidate_id, X1);
  assert.deepEqual(publishPreconditions(S, { code: 'owner_publish' }), { ok: true, candidate: S.ship_ready.candidate_id, ship_ready_seq: S.ship_ready.seq });
  assert.equal(runStateEvents(fx.planFile).filter((e) => e.event === 'SHIP_READY').length, 2, 'the historical SHIP_READY line stays; the new one is appended');
  assert.ok(!runStateEvents(fx.planFile).some((e) => e.event === 'RETRY'));
});

test('ASTF-156: a CI correction worker that writes a CI definition outside its write set is refused by the engine (repair_outside_findings), never reviewed or shipped', { skip: WIN_SKIP }, (t) => {
  const fx = shippedRun(t, { 'src/a.txt': 'a2', '.github/workflows/ci.yml': 'on: push\n' });
  ok(ciDeviation(fx));
  fx.cli('drive');
  const S = fx.readState();
  assert.equal(S.repairs.find((r) => r.id === 'deviation-ci-0123456789ab')?.state, 'failed');
  assert.ok(S.judgments.some((j) => j.code === 'repair_outside_findings'), J(S.judgments));
  const sr = fx.gate('ship-ready', {});
  assert.equal(sr.out?.ok, false, 'never ship-ready'); // the stray write is also drift of the frozen candidate (post_freeze_drift)
  assert.notEqual(fx.readState().ship_ready.candidate_id, fx.candidate());
});

const LEAF_SPEC = 'src/leaf.test.mjs';
const UNTIL_IMPL = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\ntest('leaf', () => { assert.ok(existsSync('src/impl.txt')); });\n`;
const WEAKENED = `import test from 'node:test';\ntest('leaf', () => {});\n`;

test('ASTF-156: RED stays honest on a default run: a CI correction that rewrites the RED spec of a node with a done dependent is re-judged at ship-ready (RED invalidated, red_missing), never shipped on the old evidence', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { width: 1, testCommands: { unit: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', LEAF_SPEC], format: 'tap' } } },
    nodes: [{ id: 'api', writes: [LEAF_SPEC], redSpecs: [{ file: LEAF_SPEC, name: 'leaf' }] }, { id: 'impl', deps: ['api'], writes: ['src/impl.txt'] }],
    behaviour: { api: { write: { [LEAF_SPEC]: UNTIL_IMPL } }, impl: { write: { 'src/impl.txt': 'done' } }, weak: { write: { [LEAF_SPEC]: WEAKENED } } } });
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: fx.repo, encoding: 'utf8' });
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted');
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(fx.gate('ship-ready', {}));
  ok(deviate(fx, { id: 'ci-weak', authorized_by: 'factory:supervisor', node: 'api', brief: prompt(fx, 'weak') }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-dev-ci-weak', ['ci-weak'])));
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.ok, false, J(r.out));
  assert.ok(r.out.reasons.includes('red_missing'), J(r.out));
  const S = fx.readState();
  assert.deepEqual([S.gates.red.api, S.gates.red_invalid?.api?.changed], [undefined, [LEAF_SPEC]], 'the old evidence no longer counts (kept in red_invalid)');
  assert.equal(S.ship_ready.candidate_id !== fx.candidate(), true, 'no SHIP_READY of the weakened candidate');
});

test('ASTF-156 supervised (real engine): after SHIP_READY of a publishing wave, the CI correction the supervisor records is carried by its own ticks: drive, the deviation\'s fresh original (no RETRY line) and a second SHIP_READY of the corrected candidate', { skip: WIN_SKIP, timeout: 300000 }, async (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF, modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } }, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'a2 corrected' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(fx.gate('ship-ready', {}));
  const X1 = fx.readState().ship_ready.candidate_id;
  writeFileSync(join(fx.root, 'fake-reviewer.cjs'), FAKE_REVIEWER);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: SUP_WAVE, endpoint: 'SHIP_READY', heavy_slots: 1, publication: 'pull_request',
    review_routes: [{ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' }],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch: 'feat/T-1', deps: [], dep_mode: 'merged', resources: [] }] };
  const D = 'sha256:' + '5'.repeat(64);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [join(fx.root, 'fake-reviewer.cjs'), plan.provider], shell: false }) };
  const so = { manifestPath: join(fx.root, 'W-D.wave.json'), stateDir: join(fx.root, 'journal') };
  const jfile = join(so.stateDir, SUP_WAVE, 'journal.json');
  const Jd = () => { try { return JSON.parse(readFileSync(jfile, 'utf8')); } catch { return null; } };
  const groupGone = (g) => { try { process.kill(-g, 0); return false; } catch (e) { return e.code !== 'EPERM'; } };
  t.after(() => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const sup = await fx.runModule('supervisor.mjs');
  // the correction the supervisor records for a red head (ci-recovery.mjs: its wave in the environment, a brief, keyed by the head)
  const { deviateViaEngine } = await import(fx.moduleUrl('supervisor.mjs'));
  deviateViaEngine({ worktree: fx.repo, key: 'T-1', run_id: 'run-1' }, { id: 'ci-0123456789ab', objective: fx.readState().plan_digest, authorized_by: 'factory:supervisor', node: 'a',
    brief: fx.prompt('fix'), reason: 'CI correction of the published head: implementation defect' }, { wave: SUP_WAVE });
  const settle = async () => { for (const o of Object.values(Jd()?.ops ?? {})) if (o.pgid) assert.ok(await waitUntil(() => groupGone(o.pgid), 60000), `op ${o.op_id} ended`); };
  const twice = () => runStateEvents(fx.planFile).filter((e) => e.event === 'SHIP_READY').length === 2;
  const outs = [];
  for (let i = 0; i < 40 && !twice(); i++) { outs.push((await sup.tick(so, deps)).out); await settle(); }
  assert.ok(twice(), `the ticks carry the correction to a second SHIP_READY: ${J(outs.slice(-3))} ${J(Jd()?.blocked)} ${J(Object.values(Jd()?.ops ?? {}).map((o) => [o.op, o.state, o.result?.outcome]))}`);
  const S = fx.readState();
  assert.notEqual(S.ship_ready.candidate_id, X1);
  assert.deepEqual(S.review_chain.filter((r) => r.kind === 'original').map((r) => r.review_execution), ['rx-1', 'rx-dev-ci-0123456789ab']);
  assert.ok(!runStateEvents(fx.planFile).some((e) => e.event === 'RETRY'));
  assert.deepEqual(Jd().blocked, {});
});

test('ASTF-156: a CI correction names exact paths: its work may write only them (another file of the same node is refused), and a later correction may name a file an earlier one already named', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/a.txt', 'src/b.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'a1', 'src/b.txt': 'b1' } }, fix: { write: { 'src/a.txt': 'a2' } }, fix2: { write: { 'src/a.txt': 'a3' } }, wide: { write: { 'src/a.txt': 'a4', 'src/b.txt': 'b4' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(fx.gate('ship-ready', {}));
  ok(deviate(fx, { id: 'ci-111111111111', authorized_by: 'factory:supervisor', node: 'a', paths: ['src/a.txt'], brief: prompt(fx, 'fix') }));
  assert.deepEqual(fx.readState().repairs.find((r) => r.id === 'deviation-ci-111111111111').writes, ['src/a.txt'], 'the work is scoped to the exact paths');
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-dev-ci-111111111111', ['ci-111111111111'])));
  ok(fx.gate('ship-ready', {}));
  // the next correction of the same failure names the same file: no claim over another deviation (the node already writes it)
  const again = deviate(fx, { id: 'ci-222222222222', authorized_by: 'factory:supervisor', node: 'a', paths: ['src/a.txt'], brief: prompt(fx, 'fix2') });
  ok(again, 'a second correction of the same file is recorded');
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-dev-ci-222222222222', ['ci-111111111111', 'ci-222222222222'])));
  ok(fx.gate('ship-ready', {}));
  // a correction whose work writes a file of its node it did not name is refused (never the node's whole set)
  ok(deviate(fx, { id: 'ci-333333333333', authorized_by: 'factory:supervisor', node: 'a', paths: ['src/a.txt'], brief: prompt(fx, 'wide') }));
  fx.cli('drive');
  const S = fx.readState();
  assert.equal(S.repairs.find((r) => r.id === 'deviation-ci-333333333333').state, 'failed');
  assert.ok(S.judgments.some((j) => j.code === 'repair_outside_findings' && /src\/b\.txt/.test(j.reason)), J(S.judgments));
});

test('ASTF-156: ship-ready re-judges only the RED specs a correction ACTUALLY changed: a correction that may write the spec but changes only the implementation never re-opens a spec a reviewed repair strengthened earlier', { skip: WIN_SKIP }, (t) => {
  const F2 = UNTIL_IMPL + `test('leaf2', () => { assert.ok(existsSync('src/impl.txt')); });\n`;
  const fx = fixture(t, { commit: true, config: { width: 1, testCommands: { unit: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', LEAF_SPEC], format: 'tap' } } },
    nodes: [{ id: 'api', writes: [LEAF_SPEC, 'src/api.txt'], redSpecs: [{ file: LEAF_SPEC, name: 'leaf' }] }, { id: 'impl', deps: ['api'], writes: ['src/impl.txt'] }],
    behaviour: { api: { write: { [LEAF_SPEC]: UNTIL_IMPL } }, impl: { write: { 'src/impl.txt': 'done' } }, strengthen: { write: { [LEAF_SPEC]: F2 } }, tweak: { write: { 'src/api.txt': 'tweaked' } } } });
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: fx.repo, encoding: 'utf8' });
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  assert.equal(fx.gate('red', { node: 'api', command: 'unit' }).out?.code, 'red_accepted');
  ok(fx.cli('drive'));
  assert.equal(fx.gate('review', failReview('rx-1', fx.candidate(), LEAF_SPEC, fx.prompt('strengthen'))).out?.ok, true, 'a reviewed repair strengthens the spec');
  ok(fx.cli('drive'));
  ok(fx.gate('review', confirmReview('rx-1', fx.candidate())));
  ok(fx.gate('ship-ready', {}));
  ok(deviate(fx, { id: 'ci-tweak', authorized_by: 'factory:supervisor', node: 'api', brief: prompt(fx, 'tweak') })); // may write the spec, changes src/api.txt only
  ok(fx.cli('drive'));
  assert.deepEqual(fx.readState().repairs.find((r) => r.id === 'deviation-ci-tweak').changed, ['src/api.txt'], 'what the work actually changed is recorded');
  ok(fx.gate('review', review(fx, 'rx-dev-ci-tweak', ['ci-tweak'])));
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'ship_ready', J(r.out));
});

test('ASTF-156: a correction that carries an RCA owes the EXISTING rca_verdict on its fresh original (carried out, approach changed; false is never a PASS); an RCA needs corrective work', { skip: WIN_SKIP }, (t) => {
  const fx = shippedRun(t, { 'src/a.txt': 'a2 corrected' });
  const rca = { cause: 'two corrections patched the symptom', remedy: 'compute the value from the input', verification: 'the test check passes' };
  refused(deviate(fx, { id: 'ci-rca-paths', authorized_by: 'factory:supervisor', node: 'a', paths: ['src/new.txt'], rca }), 'deviation_invalid');
  ok(deviate(fx, { id: 'ci-rca', authorized_by: 'factory:supervisor', node: 'a', paths: ['src/a.txt'], brief: prompt(fx, 'fix'), rca }));
  assert.deepEqual(fx.readState().deviations.at(-1).rca, rca);
  ok(fx.cli('drive'));
  const cand = fx.candidate();
  const withVerdict = (v) => ({ ...passReview('rx-dev-ci-rca', cand, { primary: primaryReview(cand, v ? { rca_verdict: v } : {}) }), deviation_rows: rows('ci-rca') });
  refused(fx.gate('review', withVerdict(null)), 'rca_verdict_missing');
  refused(fx.gate('review', withVerdict({ remedy_carried_out: true, approach_changed: false, evidence: 'the same constant again' })), 'rca_verdict_negative');
  ok(fx.gate('review', withVerdict({ remedy_carried_out: true, approach_changed: true, evidence: 'computed from the input now' })));
  ok(fx.gate('ship-ready', {}));
});

test('ASTF-156: corrective work naming only paths its node already writes adds nothing, so a failed node is NOT reset and its judgments stay', { skip: WIN_SKIP }, (t) => {
  const fx = extraFile(t); // node a fails for writing src/extra.txt outside its write set
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.cli('drive');
  const before = fx.readState();
  assert.equal(before.nodes.a.state, 'failed');
  const judgments = J(before.judgments);
  ok(deviate(fx, { id: 'ci-owned', authorized_by: 'factory:supervisor', node: 'a', paths: ['src/a.txt'], brief: prompt(fx, 'a') }));
  const S = fx.readState();
  assert.deepEqual([S.nodes.a.state, J(S.judgments)], ['failed', judgments], 'no reset, no judgment cleared');
  assert.deepEqual(S.deviations.at(-1).added, []);
});

test('ASTF-156: whether a deviation widens a failed node is the engine\'s OWNERSHIP rule, not literal membership: a file under a directory the node writes adds nothing (no reset); a path outside the node\'s ownership is new scope (reset)', { skip: WIN_SKIP }, (t) => {
  // node a writes the directory src/lib and fails for writing src/extra.txt outside it
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/lib'] }],
    behaviour: { a: { write: { 'src/lib/a.txt': 'a1', 'src/extra.txt': 'needed helper' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  fx.cli('drive');
  assert.equal(fx.readState().nodes.a.state, 'failed');
  const judgments = J(fx.readState().judgments);
  ok(deviate(fx, { id: 'ci-covered', authorized_by: 'factory:supervisor', node: 'a', paths: ['src/lib/b.txt'], brief: prompt(fx, 'a') }));
  let S = fx.readState();
  assert.deepEqual([S.nodes.a.state, J(S.judgments), S.deviations.at(-1).added, S.nodes.a.writes], ['failed', judgments, [], ['src/lib']], 'a file the node\'s directory already owns: no reset, no write-set growth');
  // a path the node does not own widens the scope
  ok(deviate(fx, { id: 'gen-exact', authorized_by: 'factory:supervisor', node: 'a', paths: ['src/gen'] }));
  S = fx.readState();
  assert.deepEqual([S.nodes.a.state, S.deviations.at(-1).added], ['pending', ['src/gen']], 'new scope: the failed node is reset');
});

test('ASTF-156: a correction\'s named paths are EXACT for its corrective work even when the node\'s directory already covers them: replacing the named file with a directory and writing under it is refused', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { testCommands: PROOF }, nodes: [{ id: 'a', writes: ['src/lib'] }],
    behaviour: { a: { write: { 'src/lib/a.txt': 'a1' } }, swap: { remove: ['src/lib/a.txt'], write: { 'src/lib/a.txt/x.txt': 'under the named file' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', review(fx, 'rx-1')));
  ok(fx.gate('ship-ready', {}));
  ok(deviate(fx, { id: 'ci-dirswap', authorized_by: 'factory:supervisor', node: 'a', paths: ['src/lib/a.txt'], brief: prompt(fx, 'swap') }));
  assert.deepEqual(fx.readState().deviations.at(-1).added, [], 'covered by the node\'s directory: it widens nothing');
  fx.cli('drive');
  const S = fx.readState();
  assert.equal(S.repairs.find((r) => r.id === 'deviation-ci-dirswap')?.state, 'failed', J(S.repairs));
  assert.ok(S.judgments.some((j) => j.code === 'repair_outside_findings' && /src\/lib\/a\.txt\/x\.txt/.test(j.reason)), J(S.judgments));
});

test('ASTF-208: a different blocker after a granted deviation is not a repeated path request', { skip: WIN_SKIP }, t => {
  const fx = extraFile(t, { a: { report: { needs_outside_ownership: ['src/extra.txt'] } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  assert.equal(fx.cli('drive').status, 2);
  ok(deviate(fx, { id: 'dev-need', node: 'a', paths: ['src/extra.txt'] }));
  fx.behave({ a: { write: { 'src/extra.txt': 'x' }, report: { blockers: ['host check pending'], needs_outside_ownership: [] } } });
  assert.equal(fx.cli('drive').status, 2);
  const a = fx.readState().nodes.a;
  assert.equal(a.state, 'failed');
  assert.match(a.reason, /host check pending/);
  assert.equal(a.deviation_request, undefined);
});

test('ASTF-208 protected citations must be restored exactly before a replacement repair without new ownership', { skip: WIN_SKIP }, async t => {
  const { restoredRepair } = await import('./supervisor.mjs');
  const { deviationRequest } = await import('./engine-deviation.mjs');
  const parity = '.specs/parity.md';
  const fx = fixture(t, { commit: true, nodes: [{ id: 'a', writes: ['src'] }],
    behaviour: { a: { write: { 'src/a.txt': 'first' } }, fix: { write: { 'src/a.txt': 'fixed', [parity]: 'unauthorized' } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  assert.equal(fx.cli('drive').status, 2);
  const S = fx.readState(), ask = deviationRequest(S);
  assert.equal(restoredRepair(S, fx.repo, ask), false);
  rmSync(join(fx.repo, parity));
  writeFileSync(join(fx.repo, 'unrelated'), 'drift');
  assert.equal(restoredRepair(S, fx.repo, ask), false);
  rmSync(join(fx.repo, 'unrelated'));
  assert.equal(restoredRepair(S, fx.repo, ask), true);
  const { J: journal } = await supervised(t, fx, () => fx.readState().repairs.length > 1);
  const after = fx.readState();
  assert.deepEqual(journal.blocked, {});
  assert.equal(after.repairs[0].state, 'replaced');
  assert.deepEqual(after.repairs[1].writes, ['src/a.txt']);
  assert.equal(after.repairs[1].state, 'pending');
  assert.equal(after.deviations.at(-1).retained.some(r => r.judgment?.code === 'repair_outside_findings'), true);
  assert.equal(after.review_chain.at(-1).outcome, 'FAIL');
  // The reviewed node fingerprints the directory, the replacement owns only a.txt.
  const status = () => fx.cli('status').out.judgments.map(j => j.code);
  writeFileSync(join(fx.repo, 'src/sibling.txt'), 'unrelated');
  assert.ok(status().includes('post_freeze_drift'));
  rmSync(join(fx.repo, 'src/sibling.txt'));
  assert.deepEqual(status(), []);
  // A mixed directory and individual file pin must both match the exact
  // pre-attempt bytes. An unrelated fingerprint cannot be inherited.
  const prior = after.attempts.find(a => a.kind === 'repair').pre_snapshot['src/a.txt'];
  fx.editState(s => { s.nodes.a.fps['src/a.txt'] = 'f:644:other'; });
  assert.ok(status().includes('post_freeze_drift'));
  fx.editState(s => { s.nodes.a.fps['src/a.txt'] = prior; });
  assert.deepEqual(status(), []);
  // A second replacement still carries the first repair's edits.
  fx.editState(s => {
    const previous = s.repairs.at(-1);
    previous.state = 'replaced';
    s.repairs.push({ ...previous, id: 'next', state: 'pending', carries: [{ repair: previous.id }] });
  });
  assert.deepEqual(status(), []);
  writeFileSync(join(fx.repo, 'src/a.txt'), 'later drift');
  assert.ok(status().includes('post_freeze_drift'));
});

for (const extra of [[], ['src/extra.txt']]) test('ASTF-208 repair requesting a protected evidence update keeps the worker scope and independent review ' + extra.length, { skip: WIN_SKIP }, async t => {
  const fx = fixture(t, { commit: true, nodes: [{ id: 'a', writes: ['src/a.txt'] }],
    behaviour: { a: { write: { 'src/a.txt': 'first' } }, fix: { report: { needs_outside_ownership: ['.specs/design-parity/T-1.md', ...extra] } } } });
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('review', failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix'))));
  assert.equal(fx.cli('drive').status, 2);
  const { J: journal } = await supervised(t, fx, j => j?.blocked?.['T-1'] || fx.readState().repairs.length > 1);
  assert.deepEqual(journal.blocked, {});
  const S = fx.readState();
  assert.equal(S.repairs[0].state, 'replaced');
  assert.deepEqual([...S.repairs[1].writes].sort(), ['src/a.txt', ...extra]);
  assert.equal(S.repairs[1].state, 'pending');
  assert.match(readFileSync(S.repairs[1].promptFile, 'utf8'), /independent review/);
  assert.equal(S.review_chain.at(-1).outcome, 'FAIL');
});
