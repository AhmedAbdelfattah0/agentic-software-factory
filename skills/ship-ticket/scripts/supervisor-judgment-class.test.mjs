/**
 * ASTF-216 (BRD 7.3, 7.4, 17.3, 18.4, 21.5, 21.6): which judgment codes park a supervised ticket for the owner. Only the codes the
 * judgment-code table (execution-harness.md) sends to the Owner, the binding check's codes and an unlisted security refusal derive
 * `waiting_owner`; every other code derives `pending` and the ticket is stepped. The supervisor re-arms a failed node whose only
 * judgment beside its failure is a crash inside its write set; it never re-arms past an owner-class judgment or an untrusted
 * authority line, nor a judgment whose clearing would hide a stray write or a possibly live attempt.
 * The real-engine recovery of a killed worker is in supervisor-node-recovery.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeWorld, worldDeps, opts as worldOpts, readState, writeState } from './supervisor.test-helper.mjs';
import { tick } from './supervisor.mjs';
import { deriveTicketState, OWNER_JUDGMENTS, ownerJudgment } from './wave.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const st = (judgments, over = {}) => ({ schema: 'ship-ticket-engine-status-v1', ticket: 'T1', run_id: 'r1', nodes: { a: { state: 'failed', attempts: 1 } }, repairs: [], judgments, authority_untrusted: [], ...over });
const d = (judgments, over) => deriveTicketState({ runId: 'r1', status: st(judgments, over) });

// the Owner rows of the table, the binding check's codes, and the one Owner security row named by code
const OWNER = ['deviation_outside_objective', 'objective_mismatch', 'actor_untrusted', 'deviation_path_protected', 'deviation_unsupported', 'stale_candidate',
  'repair_unauthorized', 'run_mismatch', 'approval_mismatch', 'dag_mismatch', 'authority_untrusted', 'run_state_malformed', 'security_policy_required',
  'security_reapproval', 'stage_policy_mismatch', 'security_no_progress', 'host_claims_state_missing'];
// Factory rows of the table (and an unlisted code: a Factory defect, stepped)
const FACTORY = ['crash_with_writes', 'quiescence_unknown', 'ownership_unavailable', 'candidate_unavailable', 'repair_failed', 'red_required', 'red_invalidated',
  'dispatched_before_red', 'ownership_violation', 'repair_outside_findings', 'repair_owed', 'mark_obligation_owed', 'deviation_work_failed', 'prove_owed',
  'rca_required', 'confirmation_fail', 'review_fail_no_repair', 'candidate_moved', 'round_limit', 'post_freeze_drift', 'review_terminal', 'unit_check_failed',
  'parent_ceiling', 'addendum_required', 'addendum_outside_contract', 'reassess_unclassified', 'security_rows_missing', 'security_rows_unbacked',
  'security_omission_open', 'security_unjudged', 'addendum_not_owed', 'surface_inventory_incomplete', 'security_check_missing', 'security_check_unproven',
  'a_code_no_table_lists'];

test('ASTF-216: every owner-class code parks the ticket for the owner, alone or beside Factory judgments; the binding check\'s codes are owner-class', () => {
  for (const c of OWNER) {
    assert.equal(ownerJudgment(c), true, c);
    assert.deepEqual(d([{ code: c, node: 'a' }]), { state: 'waiting_owner', reason: c }, c);
    assert.deepEqual(d([{ code: 'crash_with_writes', node: 'a' }, { code: c }]), { state: 'waiting_owner', reason: c }, `${c} beside a Factory code`);
  }
  assert.equal(ownerJudgment('security_na_disputed'), true, 'a security refusal the table does not give the Factory is the owner\'s');
  // the engine's own binding set (engine-accepted.mjs BINDING) is wholly owner-class
  const src = readFileSync(join(HERE, 'engine-accepted.mjs'), 'utf8');
  const binding = /const BINDING = new Set\(\[([^\]]*)\]\)/.exec(src)?.[1].match(/'([a-z_]+)'/g).map((x) => x.slice(1, -1));
  assert.ok(binding?.length >= 6, 'the BINDING set was read');
  for (const c of binding) assert.ok(OWNER_JUDGMENTS.has(c), c);
});

test('ASTF-216: every Factory-class code is stepped (pending); an untrusted authority line or a human next action beside one still parks it', () => {
  for (const c of FACTORY) {
    assert.equal(ownerJudgment(c), false, c);
    assert.deepEqual(d([{ code: c, node: 'a' }, { code: 'node_failed', node: 'a' }]), { state: 'pending', reason: c }, c);
  }
  // the crash case as the engine reports it: its judgment and the failed node
  assert.deepEqual(d([{ code: 'crash_with_writes', node: 'a', reason: 'changed: src/a.txt' }, { code: 'node_failed', node: 'a' }]), { state: 'pending', reason: 'crash_with_writes' });
  // E5
  assert.equal(d([{ code: 'crash_with_writes', node: 'a' }], { authority_untrusted: [{ event: 'RETRY' }] }).state, 'waiting_owner');
  assert.equal(d([{ code: 'crash_with_writes', node: 'a' }], { next_action: { owner: 'human', code: 'approve' } }).state, 'waiting_owner');
});

// ---------------------------------------------------------------------------------------------- the re-arm decision (fake world)

function fakeWorld(t, tickets) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup216-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeWorld(dir, tickets.map((x) => ({ key: x.key, phase: 'judgment' })));
  for (const x of tickets) writeState(dir, x.key, { ...readState(dir, x.key), nodes: { a: { state: 'failed', reason: x.reason, retries: 0 } }, judgments: x.judgments ?? [], repairs: [], deviations: [], ...(x.untrusted ? { authority: { untrusted: [{ line: '{}' }] } } : {}) });
  return dir;
}

test('ASTF-216: a node failed by a crash inside its write set is re-armed; a crash outside it, an owner-class judgment of the run or an untrusted authority line is never re-armed past', async (t) => {
  const crash = (reason) => ({ code: 'crash_with_writes', node: 'a', reason });
  const died = 'worker died without an envelope after writing';
  const dir = fakeWorld(t, [
    { key: 'IN', reason: died, judgments: [crash('changed: src/a.txt')] },
    { key: 'OUT', reason: died, judgments: [crash('changed outside its write set: src/other.txt')] },
    { key: 'OWN', reason: died, judgments: [crash('changed: src/a.txt'), { code: 'security_reapproval', reason: 'needs REAPPROVAL' }] },
    { key: 'UNT', reason: died, judgments: [crash('changed: src/a.txt')], untrusted: true },
    { key: 'UNA', reason: 'worker died without an envelope; ownership check unavailable', judgments: [{ code: 'ownership_unavailable', node: 'a' }] },
  ]);
  const calls = [];
  const mark = async (tk, input) => {
    calls.push([tk.key, input.node]);
    const S = readState(dir, tk.key);
    S.nodes.a = { ...S.nodes.a, state: 'pending', retries: 1 }; S.judgments = S.judgments.filter((j) => j.node !== input.node); S.phase = 'build';
    writeState(dir, tk.key, S);
    return {};
  };
  const r = await tick(worldOpts(dir), worldDeps(dir, { mark }));
  assert.deepEqual(calls, [['IN', 'a']], `only the crash inside its write set is re-armed: ${JSON.stringify(r.out.tickets)}`);
  assert.deepEqual(r.out.tickets.IN, { rearmed: ['a'] });
  for (const k of ['OUT', 'OWN', 'UNT', 'UNA']) assert.equal(r.out.tickets[k]?.rearmed, undefined, `${k}: ${JSON.stringify(r.out.tickets[k])}`);
});

test('ASTF-216: a crash that repeats its failure is under the same progress rule: parked after two consecutive rounds without progress', async (t) => {
  const died = 'worker died without an envelope after writing';
  const dir = fakeWorld(t, [{ key: 'T1', reason: died, judgments: [{ code: 'crash_with_writes', node: 'a', reason: 'changed: src/a.txt' }] }]);
  let calls = 0;
  const mark = async (tk) => { // the MARK, then the retry crashes the same way (the drive folded into the fake)
    calls += 1;
    const S = readState(dir, tk.key);
    S.nodes.a = { state: 'failed', retries: S.nodes.a.retries + 1, reason: died };
    writeState(dir, tk.key, S);
    return {};
  };
  const outs = [];
  for (let i = 0; i < 4; i++) outs.push((await tick(worldOpts(dir), worldDeps(dir, { mark }))).out.tickets.T1);
  assert.equal(calls, 2, JSON.stringify(outs));
  assert.equal(outs[2].parked, 'node_failed_no_progress');
  assert.match(outs[2].reason, /worker died without an envelope after writing/);
});
