/**
 * W-1 wave model (PLAN-WAVE-FR4-approval-package A2/A4/A6 + addenda 2026-11-23d/e): manifest validator, binding, per-ticket state,
 * the generic readiness/admission core (WA-13/14/15/17), the read-only CLI, and mutants killed by exact-outcome assertions.
 * Every scenario below is an `(m) => void` over the module under test, so the SAME assertions run against the real module and
 * against each source mutant (a mutant must die with an AssertionError, never with a load error or any other throw).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, copyFileSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as real from './wave.mjs';
import { planDigest } from './brief.mjs';
import { importMutant } from './lib/mutation.test-helper.mjs';
import { mutationTest } from './lib/mutation.test-helper.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, 'wave.mjs');
const B = '<!-- RUN-STATE:BEGIN -->', E = '<!-- RUN-STATE:END -->';

// ---- fixtures ----------------------------------------------------------------------------------------------------------
const tk = (key, over = {}) => ({ key, plan: `.specs/plans/${key}.md`, run_id: `run-${key}`, worktree: `/work/${key}`, branch: `feat/${key}`, deps: [], dep_mode: 'merged', resources: [], ...over });
const manifest = (tickets = [tk('T1'), tk('T2'), tk('T3', { deps: ['T1'] })], over = {}) => ({ schema: 'ship-ticket-wave-v2', wave_id: 'W-A', endpoint: 'SHIP_READY', heavy_slots: 1, tickets, ...over });
const codesOf = (m, mod = real) => mod.validateManifest(m).problems.map((p) => p.code);
const plan = (narrative, events = []) => `${narrative}${[B, ...events.map((e) => JSON.stringify(e)), E, ''].join('\n')}`;
const planFor = (t, line, over = {}) => {
  const narrative = `# ${t.key}\n\nDo it.\n${line === null ? '' : line + '\n'}\n`;
  const start = { run_id: t.run_id, event: 'START', approved_plan_digest: planDigest(plan(narrative)), approved_at: '2026-11-01T10:00:00Z', approved_by: 'Ahmed', ...over };
  return plan(narrative, [start]);
};
const node = (id, over = {}) => ({ id, deps: [], state: 'pending', owner_required: false, class: 'heavy', priority: 0, owns: [], ...over });
const states = (m, nodes) => Object.fromEntries(Object.entries(m.evaluateReadiness(nodes).decisions).map(([k, v]) => [k, v.state]));

// ---- scenarios (shared by the real module and every mutant) ---------------------------------------------------------------
const S = {
  manifest_valid_and_digest_stable(m) {
    const text = JSON.stringify(manifest(), null, 2) + '\n';
    const p = m.parseManifest(text);
    assert.equal(p.ok, true);
    assert.deepEqual(p.problems, []);
    assert.match(p.digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(m.manifestDigest(text), p.digest);
    assert.notEqual(m.manifestDigest(text + ' '), p.digest);
    assert.equal(m.parseManifest(text.replace(/\n/g, '\r\n')).problems[0].code, 'wave_manifest_crlf');
    assert.equal(m.parseManifest('{nope').problems[0].code, 'wave_manifest_unreadable');
  },
  dag_cycle_refused(m) {
    assert.deepEqual(codesOf(manifest([tk('T1', { deps: ['T3'] }), tk('T2'), tk('T3', { deps: ['T1'] })]), m), ['wave_cycle']);
    assert.deepEqual(codesOf(manifest([tk('T1', { deps: ['T1'] })]), m), ['wave_cycle']);
    assert.deepEqual(codesOf(manifest([tk('A', { deps: ['C'] }), tk('B', { deps: ['A'] }), tk('C', { deps: ['B'] })]), m), ['wave_cycle']);
    assert.deepEqual(codesOf(manifest([tk('T1'), tk('T2', { deps: ['T1'] }), tk('T3', { deps: ['T1', 'T2'] })]), m), []);
  },
  dep_outside_wave_and_duplicates(m) {
    assert.deepEqual(codesOf(manifest([tk('T1', { deps: ['T9'] })]), m), ['wave_dep_unknown']);
    assert.deepEqual(codesOf(manifest([tk('T1'), tk('T1', { worktree: '/work/x', branch: 'feat/x' })]), m), ['wave_ticket_duplicate']);
    assert.deepEqual(codesOf(manifest([tk('T1'), tk('T2', { deps: ['T1', 'T1'] })]), m), ['wave_dep_duplicate']);
  },
  // ASTF-143 (PO 2026-12-03): a code dependency needs the merge; the former ship_ready mode is refused, never run
  dep_mode_merged_only(m) {
    assert.deepEqual([...m.DEP_MODES], ['merged']);
    const r = m.validateManifest(manifest([tk('T1'), tk('T2', { deps: ['T1'], dep_mode: 'ship_ready' })]));
    assert.deepEqual(r.problems.map((p) => [p.code, p.ticket]), [['wave_dep_mode_retired', 'T2']]);
    assert.match(r.problems[0].detail, /MERGED/);
    assert.ok(m.MANIFEST_CODES.includes('wave_dep_mode_retired'));
    assert.deepEqual(codesOf(manifest([tk('T1', { dep_mode: 'deployed' })]), m), ['wave_schema_invalid'], 'deployment is no dependency mode');
    assert.deepEqual(codesOf(manifest([tk('T1'), tk('T2', { deps: ['T1'] })]), m), []);
  },
  shared_branch_or_worktree_is_a_stack(m) {
    assert.deepEqual(codesOf(manifest([tk('T1'), tk('T2', { branch: 'feat/T1' })]), m), ['wave_stack_unsupported']);
    assert.deepEqual(codesOf(manifest([tk('T1'), tk('T2', { worktree: '/work/T1' })]), m), ['wave_stack_unsupported']);
  },
  release_mode_enum(m) {
    assert.deepEqual(codesOf(manifest(undefined, {}), m), []);
    assert.deepEqual(codesOf(manifest(undefined, { release_mode: 'manual' }), m), []);
    for (const bad of ['automated', 'auto_merge', 'create_pr', 'deploy', '', 'Manual']) assert.deepEqual(codesOf(manifest(undefined, { release_mode: bad }), m), ['release_mode_unsupported'], bad);
    assert.deepEqual(codesOf(manifest(undefined, { release_mode: 5 }), m), ['wave_schema_invalid']);
    assert.deepEqual(codesOf(manifest(undefined, { release_mode: null }), m), ['wave_schema_invalid']);
  },
  merge_strategy_and_width_reason(m) {
    // PR-5 (S7a): both optional, so every existing manifest (and its approved digest) stays valid; absent strategy = owner
    assert.deepEqual(codesOf(manifest(undefined, { merge_strategy: 'owner' }), m), []);
    assert.deepEqual(codesOf(manifest(undefined, { merge_strategy: 'automatic' }), m), []);
    for (const bad of ['auto', 'Owner', '', 'manual', 'merge']) assert.deepEqual(codesOf(manifest(undefined, { merge_strategy: bad }), m), ['wave_merge_strategy_invalid'], bad);
    assert.deepEqual(codesOf(manifest(undefined, { merge_strategy: 1 }), m), ['wave_schema_invalid']);
    assert.deepEqual(codesOf(manifest(undefined, { heavy_slots: 2, width_reason: 'two independent heavy suites; host measured quiet' }), m), []);
    for (const bad of ['', 'a\nb', 'a\rb', 'x'.repeat(501)]) assert.deepEqual(codesOf(manifest(undefined, { width_reason: bad }), m), ['wave_width_reason_invalid'], JSON.stringify(bad));
    assert.deepEqual(codesOf(manifest(undefined, { width_reason: 3 }), m), ['wave_schema_invalid']);
    assert.equal(m.mergeStrategyOf(manifest()), 'owner');
    assert.equal(m.mergeStrategyOf(manifest(undefined, { merge_strategy: 'automatic' })), 'automatic');
  },
  merge_class_and_retired_scope(m) {
    // ASTF-154 (B31): `merge_strategy` is the one delivery choice; the per-class `merge_scope` matrix is retired, and the closed
    // schema refuses it under either choice, so no manifest can carry a per-class re-approval
    const scope = { tickets: 'all', migrations: false, payments: false, rls: false, deployment_prerequisites: false, deploy_environments: [] };
    assert.deepEqual(codesOf(manifest(undefined, { merge_strategy: 'automatic' }), m), [], 'explicit Automatic alone is a complete choice');
    for (const merge_strategy of ['automatic', 'owner', undefined])
      assert.deepEqual(codesOf(manifest(undefined, { ...(merge_strategy ? { merge_strategy } : {}), merge_scope: scope }), m), ['wave_schema_invalid'], String(merge_strategy));
    assert.ok(!m.MANIFEST_CODES.includes('wave_merge_scope_invalid'), 'no scope validation remains');
    // a v1 manifest was approved under the per-class scope (automatic without a scope covered nothing): its bytes never gain
    // merge authority; Automatic needs a re-approved v2 manifest. v1 Manual keeps its bytes, digest and meaning.
    const v1 = (over) => manifest(undefined, { schema: 'ship-ticket-wave-v1', ...over });
    assert.deepEqual(codesOf(v1({ merge_strategy: 'automatic' }), m), ['wave_delivery_reapproval']);
    assert.deepEqual(codesOf(v1({ merge_strategy: 'owner' }), m), []);
    assert.deepEqual(codesOf(v1({}), m), []);
    assert.deepEqual(codesOf(manifest(undefined, { schema: 'ship-ticket-wave-v3' }), m), ['wave_schema_invalid']);
    // `merge_class` stays an optional description (the migration merge order reads it); it never gates a merge
    const cls = (merge_class) => codesOf(manifest([tk('T1', { merge_class })], { merge_strategy: 'automatic' }), m);
    assert.deepEqual(cls({ profile: 'STANDARD', sensitive: [] }), []);
    assert.deepEqual(cls({ profile: 'ELEVATED', sensitive: ['migrations', 'rls'] }), []);
    for (const bad of [{ profile: 'HIGH', sensitive: [] }, { profile: 'STANDARD', sensitive: ['db'] }, { profile: 'STANDARD', sensitive: ['rls', 'rls'] }])
      assert.deepEqual(cls(bad), ['wave_merge_class_invalid'], JSON.stringify(bad));
    assert.deepEqual(cls({ profile: 'STANDARD' }), ['wave_schema_invalid']);
  },
  review_routes_shape(m) {
    // PR-5b (S7 Option A): optional ordered review routes, generic { role, provider, model, budget_ms? }; absent keeps every
    // existing manifest (and its digest) valid. Which providers exist is the carrier's lookup (supervisor), not this module's.
    const r = (over = {}) => ({ role: 'second_opinion', provider: 'codex', model: 'gpt-x', ...over });
    assert.deepEqual(codesOf(manifest(undefined, { review_routes: [r(), r({ provider: 'claude', model: 'claude-x', budget_ms: 600000 }), r({ role: 'primary' })] }), m), []);
    assert.deepEqual(codesOf(manifest(undefined, { review_routes: [] }), m), []);
    for (const bad of [{ role: '' }, { role: 'a b' }, { provider: 'Codex!' }, { provider: '' }, { model: '' }, { model: '-m' }, { model: 'x y' }, { budget_ms: 999 }, { budget_ms: 3600001 }])
      assert.deepEqual(codesOf(manifest(undefined, { review_routes: [r(bad)] }), m), ['wave_review_routes_invalid'], JSON.stringify(bad));
    assert.deepEqual(codesOf(manifest(undefined, { review_routes: [r(), r()] }), m), ['wave_review_routes_invalid'], 'a duplicate route is a configuration error');
    assert.deepEqual(codesOf(manifest(undefined, { review_routes: [{ ...r(), label: 'fable' }] }), m), ['wave_schema_invalid'], 'closed keys');
    assert.deepEqual(codesOf(manifest(undefined, { review_routes: [{ role: 'second_opinion', provider: 'codex' }] }), m), ['wave_schema_invalid']);
    assert.deepEqual(codesOf(manifest(undefined, { review_routes: {} }), m), ['wave_schema_invalid']);
    assert.deepEqual(m.reviewRoutesOf(manifest(undefined, { review_routes: [r(), r({ role: 'primary' }), r({ provider: 'claude', model: 'f' })] }), 'second_opinion').map((x) => x.provider), ['codex', 'claude'], 'order kept, other roles ignored');
    assert.deepEqual(m.reviewRoutesOf(manifest(), 'second_opinion'), []);
  },
  publication_authorization(m) {
    // PR-6a: optional (absent = none: the PR-5 owner_publish handoff and every approved digest are unchanged)
    assert.deepEqual(codesOf(manifest(undefined, { publication: 'none' }), m), []);
    assert.deepEqual(codesOf(manifest(undefined, { publication: 'pull_request' }), m), []);
    for (const bad of ['merge', 'push', 'pr', '', 'Pull_Request', 'deploy']) assert.deepEqual(codesOf(manifest(undefined, { publication: bad }), m), ['wave_publication_invalid'], bad);
    assert.deepEqual(codesOf(manifest(undefined, { publication: true }), m), ['wave_schema_invalid']);
    assert.equal(m.publicationOf(manifest()), 'none');
    assert.equal(m.publicationOf(manifest(undefined, { publication: 'pull_request' })), 'pull_request');
  },
  unsafe_paths_and_closed_schema(m) {
    const bad = (over, code = 'wave_path_unsafe') => assert.deepEqual(codesOf(manifest([tk('T1', over)]), m), [code], JSON.stringify(over));
    for (const plan of ['../x.md', '/etc/x.md', '.specs/../x.md', '.specs\\x.md', 'a\0.md', '.specs/plans/x.txt', '-x.md', 'a//b.md', '']) bad({ plan });
    for (const worktree of ['work/T1', '/work/../etc', '/work/T1/', '/work//T1', '/work/./T1', 'a\0']) bad({ worktree });
    for (const worktree of ['C:\\work\\..\\x', 'C:\\work\\T1\\', 'C:work', '\\\\srv\\x', 'C:\\work\\.\\T1']) bad({ worktree });
    // Windows-style roots are valid on every OS (no path.normalize: it would rewrite '/' on win32)
    assert.deepEqual(codesOf(manifest([tk('T1', { worktree: 'C:\\work\\T1' }), tk('T2', { worktree: 'D:/work/T2' })]), m), []);
    for (const owns of [['../x'], ['/abs'], ['a/../b'], ['-x']]) bad({ owns });
    for (const branch of ['--upload-pack=x', 'a..b', 'a b', 'x.lock', '/x', 'a//b']) bad({ branch }, 'wave_branch_invalid');
    bad({ resources: ['db'] }, 'wave_resource_invalid');
    bad({ resources: ['evil:x'] }, 'wave_resource_invalid');
    assert.deepEqual(codesOf(manifest([tk('T1', { resources: ['db:main', 'port:3000'], owns: ['src/a.mjs'] })]), m), []);
    assert.deepEqual(codesOf(manifest([tk('T1', { resources: ['docker:pg16:R', 'db:pg16/t1'] })]), m), [], 'ASTF-179: a trailing :R is a shared read');
    bad({ resources: ['docker:pg16:X'] }, 'wave_resource_invalid');
    assert.deepEqual(codesOf({ ...manifest(), extra: 1 }, m), ['wave_schema_invalid']);
    assert.deepEqual(codesOf(manifest([{ ...tk('T1'), surprise: true }]), m), ['wave_schema_invalid']);
    assert.deepEqual(codesOf(manifest(undefined, { heavy_slots: 3 }), m), [], 'ASTF-129: no host-derived 2-slot ceiling');
    assert.deepEqual(codesOf(manifest(undefined, { heavy_slots: 32 }), m), []);
    assert.deepEqual(codesOf(manifest(undefined, { heavy_slots: 33 }), m), [], 'ASTF-212: no fixed ceiling, only a positive integer');
    assert.deepEqual(codesOf(manifest(undefined, { heavy_slots: 0 }), m), ['wave_schema_invalid']);
    assert.deepEqual(codesOf(manifest([tk('T1', { priority: -1 })]), m), ['wave_schema_invalid']);
    assert.deepEqual(codesOf(manifest(undefined, { endpoint: 'MERGED' }), m), ['wave_schema_invalid']);
  },
  binding_digest_mismatch_after_ticket_added(m) {
    const m3 = manifest(), d3 = m.manifestDigest(JSON.stringify(m3, null, 2) + '\n');
    const plans = Object.fromEntries(m3.tickets.map((t) => [t.key, planFor(t, `wave: W-A ${d3}`)]));
    const ok = m.checkBinding(m3, d3, plans);
    assert.equal(ok.ok, true);
    assert.equal(ok.code, null);
    // add a ticket: the digest changes, so EVERY existing plan stops matching and nothing is approved
    const m4 = manifest([...m3.tickets, tk('T4')]), d4 = m.manifestDigest(JSON.stringify(m4, null, 2) + '\n');
    assert.notEqual(d4, d3);
    const after = m.checkBinding(m4, d4, { ...plans, T4: planFor(tk('T4'), `wave: W-A ${d4}`) });
    assert.equal(after.ok, false);
    assert.equal(after.code, 'wave_unapproved');
    assert.deepEqual(Object.fromEntries(Object.entries(after.tickets).map(([k, v]) => [k, v.reason])), { T1: 'wave_digest_mismatch', T2: 'wave_digest_mismatch', T3: 'wave_digest_mismatch', T4: null });
    // remove a ticket: same
    const m2 = manifest(m3.tickets.slice(0, 2)), d2 = m.manifestDigest(JSON.stringify(m2, null, 2) + '\n');
    assert.deepEqual(Object.values(m.checkBinding(m2, d2, plans).tickets).map((v) => v.reason), ['wave_digest_mismatch', 'wave_digest_mismatch']);
  },
  binding_line_rules(m) {
    const m3 = manifest(), d = m.manifestDigest(JSON.stringify(m3, null, 2) + '\n'), t = m3.tickets[0];
    const reason = (text) => m.checkPlanBinding(text, { waveId: 'W-A', digest: d, runId: t.run_id }).reason;
    assert.equal(reason(planFor(t, `wave: W-A ${d}`)), null);
    assert.equal(reason(planFor(t, null)), 'wave_line_missing');
    assert.equal(reason(planFor(t, `wave: W-A ${d}\nwave: W-A ${d}`)), 'wave_line_duplicate');
    assert.equal(reason(planFor(t, `wave: W-B ${d}`)), 'wave_id_mismatch');
    assert.equal(reason(planFor(t, `wave: W-A sha256:${'0'.repeat(64)}`)), 'wave_digest_mismatch');
    assert.equal(reason(planFor(t, 'wave: W-A sha256:abc')), 'wave_line_malformed');
    // a line only inside the RUN-STATE block is not narrative: it binds nothing
    const hidden = plan(`# T1\n\n`, [{ note: `wave: W-A ${d}` }]).replace(E, `wave: W-A ${d}\n${E}`);
    assert.equal(reason(hidden), 'wave_line_missing');
    // a plan edited after START: the existing approval digest no longer matches
    const edited = planFor(t, `wave: W-A ${d}`).replace('Do it.', 'Do something else.');
    assert.match(reason(edited), /^start_check_failed:.*start_digest_stale/);
    assert.match(reason(planFor(t, `wave: W-A ${d}`, { approved_plan_digest: undefined })), /^start_check_failed:/);
    assert.equal(reason(`no run state at all\nwave: W-A ${d}\n`), 'plan_invalid');
  },
  unlisted_plan_claiming_the_wave_is_refused(m) {
    const m3 = manifest(), d = m.manifestDigest(JSON.stringify(m3, null, 2) + '\n');
    const plans = Object.fromEntries(m3.tickets.map((t) => [t.key, planFor(t, `wave: W-A ${d}`)]));
    const rogue = planFor(tk('T9'), `wave: W-A ${d}`), other = planFor(tk('T8'), 'no wave here');
    const r = m.checkBinding(m3, d, plans, { unlisted: { '/p/T9.md': rogue, '/p/T8.md': other } });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'wave_unapproved');
    assert.deepEqual(r.unlisted, ['/p/T9.md']);
    assert.equal(m.checkBinding(m3, d, { ...plans, T2: null }).tickets.T2.reason, 'plan_unreadable');
  },
  ticket_state_from_status(m) {
    const st = (over = {}) => ({ schema: 'ship-ticket-engine-status-v1', ticket: 'T1', run_id: 'r1', nodes: { a: { state: 'pending' } }, repairs: [], judgments: [], authority_untrusted: [], ...over });
    const d = (o) => m.deriveTicketState({ runId: 'r1', ...o });
    assert.deepEqual(d({ statusError: 'no_state' }), { state: 'pending', reason: 'not_started' });
    assert.deepEqual(d({ statusError: 'no_state', workspace: ['worktree_dirty'] }), { state: 'corrupt', reason: 'worktree_dirty' });
    assert.deepEqual(d({ statusError: 'engine_status_failed' }), { state: 'corrupt', reason: 'status_engine_status_failed' });
    assert.deepEqual(d({ status: null }), { state: 'corrupt', reason: 'status_unreadable' });
    assert.deepEqual(d({ status: st({ schema: 'x' }) }), { state: 'corrupt', reason: 'status_schema_unknown' });
    assert.deepEqual(d({ status: st({ run_id: 'other' }) }), { state: 'corrupt', reason: 'status_run_id_mismatch' });
    assert.deepEqual(d({ status: st({ judgments: 'x' }) }), { state: 'corrupt', reason: 'status_shape_invalid' });
    // ASTF-210/216: a run stopped only by failed nodes or other Factory-class judgments is resumable (the supervisor steps it); one with an owner-class judgment beside them is not
    assert.deepEqual(d({ status: st({ judgments: [{ code: 'node_failed' }] }) }), { state: 'pending', reason: 'node_failed' });
    for (const owner of ['dag_mismatch', 'objective_mismatch', 'stale_candidate', 'security_na_disputed'])
      assert.deepEqual(d({ status: st({ judgments: [{ code: owner, node: 'a' }, { code: 'node_failed', node: 'a' }] }) }), { state: 'failed', reason: 'node_failed' }, owner);
    for (const factory of ['ownership_violation', 'ownership_unavailable', 'quiescence_unknown', 'repair_outside_findings', 'crash_with_writes'])
      assert.deepEqual(d({ status: st({ judgments: [{ code: factory, node: 'a' }, { code: 'node_failed', node: 'a' }] }) }), { state: 'pending', reason: factory }, factory);
    // E5: an owner stop the status names beside the failure is never stepped past
    assert.deepEqual(d({ status: st({ judgments: [{ code: 'node_failed', node: 'a' }], authority_untrusted: [{}] }) }), { state: 'failed', reason: 'node_failed' });
    assert.deepEqual(d({ status: st({ judgments: [{ code: 'node_failed', node: 'a' }], next_action: { owner: 'human', code: 'approve' } }) }), { state: 'failed', reason: 'node_failed' });
    assert.deepEqual(d({ status: st({ judgments: [{ code: 'repair_failed' }, { code: 'x' }] }) }), { state: 'pending', reason: 'repair_failed' });
    assert.deepEqual(d({ status: st({ judgments: [{ code: 'repair_failed' }, { code: 'run_mismatch' }] }) }), { state: 'failed', reason: 'repair_failed' });
    assert.deepEqual(d({ status: st({ judgments: [{ code: 'retry_unauthorized' }] }) }), { state: 'waiting_owner', reason: 'retry_unauthorized' });
    // ASTF-216 (E5): an owner stop beats the resumable shortcuts (a deviation request, a failed unit check)
    const asks = { deviation_requests: [{ node: 'a', paths: ['src/x.txt'] }] }, human = { next_action: { owner: 'human', code: 'approve' } };
    const ov = [{ code: 'ownership_violation', node: 'a' }, { code: 'node_failed', node: 'a' }];
    assert.deepEqual(d({ status: st({ ...asks, judgments: ov }) }), { state: 'pending', reason: 'deviation_requested' });
    assert.deepEqual(d({ status: st({ ...asks, ...human, judgments: ov }) }), { state: 'failed', reason: 'node_failed' });
    const units = { units: { u1: { state: 'failed', nodes: ['a'] } } }, uf = [{ code: 'unit_check_failed', node: 'u1' }, { code: 'node_failed', node: 'a' }];
    assert.deepEqual(d({ status: st({ ...units, judgments: uf }) }), { state: 'pending', reason: 'unit_check_failed' });
    assert.deepEqual(d({ status: st({ ...units, ...human, judgments: uf }) }), { state: 'failed', reason: 'node_failed' });
    assert.deepEqual(d({ status: st({ authority_untrusted: [{}] }) }), { state: 'waiting_owner', reason: 'authority_untrusted' });
    assert.deepEqual(d({ status: st({ next_action: { owner: 'human', code: 'approve' } }) }), { state: 'waiting_owner', reason: 'approve' });
    assert.deepEqual(d({ status: st(), shipReady: 'verified' }), { state: 'ship_ready', reason: 'ship_ready' });
    assert.deepEqual(d({ status: st(), shipReady: 'unverified' }), { state: 'corrupt', reason: 'ship_ready_unverified' });
    assert.deepEqual(d({ status: st({ judgments: [{ code: 'drift' }] }), shipReady: 'verified' }), { state: 'pending', reason: 'drift' }, 'a standing Factory judgment is stepped, never ship_ready');
    assert.deepEqual(d({ status: st({ judgments: [{ code: 'drift' }, { code: 'approval_mismatch' }] }), shipReady: 'verified' }), { state: 'waiting_owner', reason: 'approval_mismatch' });
    assert.deepEqual(d({ status: st({ nodes: { a: { state: 'running' } } }) }), { state: 'running', reason: 'work_live' });
    assert.deepEqual(d({ status: st({ repairs: [{ id: 'r', state: 'running' }] }) }), { state: 'running', reason: 'work_live' });
    // ASTF-189: an `init`ed run nothing acted on is `initialized`; any node attempt, any started node or any repair makes it resumable
    assert.deepEqual(d({ status: st() }), { state: 'pending', reason: 'initialized' });
    assert.deepEqual(d({ status: st({ nodes: {} }) }), { state: 'pending', reason: 'initialized' });
    assert.deepEqual(d({ status: st({ nodes: { a: { state: 'pending', attempts: 1 } } }) }), { state: 'pending', reason: 'resumable' });
    assert.deepEqual(d({ status: st({ nodes: { a: { state: 'pending', attempts: 0 }, b: { state: 'done', attempts: 1 } } }) }), { state: 'pending', reason: 'resumable' });
    assert.deepEqual(d({ status: st({ repairs: [{ id: 'r', state: 'done' }] }) }), { state: 'pending', reason: 'resumable' });
    assert.deepEqual(d({ status: st({ nodes: { a: { state: 'pending', attempts: 0 }, b: { state: 'cancelled', attempts: 0 } } }) }), { state: 'pending', reason: 'initialized' }, 'an owner-cancelled node that never ran is no work');
    assert.deepEqual(d({ status: st(), gateRan: true }), { state: 'pending', reason: 'resumable' }, 'a first gate (RED) is engine work');
    assert.deepEqual(d({ status: st(), gateRan: null }), { state: 'corrupt', reason: 'state_events_unreadable' }, 'an unreadable event record is never taken for either answer');
    // ASTF-143: live work beside another state is reported; a running record whose attempt groups are all gone is work_lost
    assert.deepEqual(d({ status: st({ nodes: { a: { state: 'failed', attempts: 1 }, b: { state: 'running', attempts: 1 } }, judgments: [{ code: 'dag_mismatch', node: 'a' }, { code: 'node_failed', node: 'a' }] }) }),
      { state: 'failed', reason: 'node_failed', work_live: true }, 'a failed run whose sibling still runs reports that live work');
    assert.deepEqual(d({ status: st({ nodes: { a: { state: 'failed', attempts: 1 }, b: { state: 'running', attempts: 1 } }, judgments: [{ code: 'node_failed', node: 'a' }] }) }),
      { state: 'pending', reason: 'node_failed', work_live: true }, 'ASTF-210: so does a resumable one');
    const runningNode = st({ nodes: { a: { state: 'running', attempts: 1 } } });
    assert.deepEqual(d({ status: runningNode, workAlive: false }), { state: 'waiting_owner', reason: 'work_lost' });
    assert.deepEqual(d({ status: runningNode, workAlive: null }), { state: 'running', reason: 'work_live' }, 'unknown liveness is live');
    assert.deepEqual(d({ status: st({ nodes: { a: { state: 'running', attempts: 1 } }, judgments: [{ code: 'dag_mismatch' }, { code: 'node_failed' }] }), workAlive: false }), { state: 'failed', reason: 'node_failed' });
    assert.deepEqual(d({ status: st({ nodes: { a: { state: 'running', attempts: 1 } }, judgments: [{ code: 'node_failed' }] }), workAlive: false }), { state: 'pending', reason: 'node_failed' });
  },
  // ASTF-142/189: whether a ticket was dispatched (journal ops), and the stacked-base gate by entry point
  dispatch_and_gate(m) {
    for (const f of ['dispatchedOps', 'baseGated']) assert.equal(typeof m[f], 'function', `wave.mjs exports ${f}`);
    const op = (o) => ({ op_id: 'x', state: 'recorded', ...o });
    assert.equal(m.dispatchedOps([]), false);
    assert.equal(m.dispatchedOps([op({ pid: 7, result: { outcome: 'ran' } })]), true);
    assert.equal(m.dispatchedOps([op({ pid: 7, result: { outcome: 'nothing_ran' } })]), false, 'a hold or an early refusal dispatched nothing');
    assert.equal(m.dispatchedOps([op({ result: { outcome: 'superseded' } })]), false, 'an intent never released has no pid');
    assert.equal(m.dispatchedOps([op({ state: 'acted', pid: 7 })]), true, 'a launched op still running');
    assert.equal(m.dispatchedOps([op({ pid: 7, result: { outcome: 'held' } })]), false, 'a host-claim hold (exit 75) ran nothing');
    // the stacked-base gate (ASTF-142) by entry point: the supervisor passes its journal's answer; `wave status` passes none
    const P = (reason) => ({ state: 'pending', reason });
    assert.equal(m.baseGated(P('not_started')), true);
    assert.equal(m.baseGated(P('initialized')), true, 'wave status: an init nobody acted on is still gated (ASTF-189)');
    assert.equal(m.baseGated(P('resumable')), false, 'wave status: engine work exists, never re-gated');
    assert.equal(m.baseGated(P('initialized'), { dispatched: false }), true);
    assert.equal(m.baseGated(P('resumable'), { dispatched: false }), true, 'supervisor: an early init with no dispatch is gated');
    assert.equal(m.baseGated(P('initialized'), { dispatched: true }), false, 'supervisor: a journal-dispatched ticket (a first gate) is never re-gated');
    assert.equal(m.baseGated(P('resumable'), { dispatched: true }), false);
    assert.equal(m.baseGated(P('not_started'), { dispatched: true }), true, 'not_started for a dispatched ticket is a failed read: gated this tick (safe)');
    // a gate counts as work only when it RAN for this run
    assert.equal(m.gateRanOf({ run_id: 'r1', events: [{ type: 'GATE', ok: true }] }, 'r1'), true);
    assert.equal(m.gateRanOf({ run_id: 'r1', events: [{ type: 'GATE', ok: false, code: 'runner_unknown' }] }, 'r1'), false, 'a refused gate is no work');
    assert.equal(m.gateRanOf({ run_id: 'r2', events: [{ type: 'GATE', ok: true }] }, 'r1'), null, 'another run\'s state is no answer');
    assert.equal(m.gateRanOf({ run_id: 'r1' }, 'r1'), null);
    assert.equal(m.baseGated({ state: 'running', reason: 'work_live' }, { dispatched: false }), false);
  },  // ASTF-143: the one reservation state (reconcileSlots), its grant rule and its launch rule
  reservations(m) {
    for (const f of ['reconcileSlots', 'grantable', 'mayLaunch', 'ownsOverlap']) assert.equal(typeof m[f], 'function', `wave.mjs exports ${f}`);
    const op = (o) => ({ op_id: 'x', state: 'recorded', ...o });
    const ran = [op({ pid: 7, result: { outcome: 'ran' } })], liveOp = [op({ state: 'acted', pid: 8, pgid: 8 })], intent = [op({ state: 'intent' })];
    const R = (entries, nodes, ops = {}, { ready = nodes.map((n) => n.id), slots = 2, alive = () => true, publishing = false } = {}) =>
      m.reconcileSlots({ entries, nodes, opsOf: (id) => ops[id] ?? [], ready: new Set(ready), slots, groupAlive: alive, publishing });
    const E = (id, running = false) => ({ id, running });
    const N = (id, state = 'pending', evidence = 'idle') => ({ id, state, evidence });
    assert.deepEqual(R([E('A')], [N('A')], { A: ran }), [E('A')], 'started, between ops: kept');
    for (const s of ['ship_ready', 'merged', 'waiting_owner', 'failed', 'prepared']) assert.deepEqual(R([E('A')], [N('A', s)], { A: ran }), [], `${s} with positive idle evidence: released`);
    assert.deepEqual(R([E('A', true)], [N('A', 'corrupt', 'unknown')], { A: ran }), [E('A', true)], 'an unreadable ticket keeps its entry AND its last running value');
    assert.deepEqual(R([E('A', true)], [N('A', 'waiting_owner', 'unknown')], { A: ran }), [E('A', true)], 'an overlay (unbound, Blocked) never erases an unknown read');
    assert.deepEqual(R([], [N('A', 'corrupt', 'unknown')], { A: ran }), [], 'unknown without an entry takes none');
    assert.deepEqual(R([E('A')], [N('A', 'corrupt', 'unknown')], { A: ran }), [E('A')], 'an idle holder read as unknown keeps its entry');
    assert.deepEqual(R([], [N('A', 'running', 'runs')]), [E('A', true)], 'running work without an entry is adopted');
    assert.deepEqual(R([], [N('A', 'failed', 'idle')], { A: liveOp }), [E('A', true)], 'a launched task op still running is adopted whatever the state reads');
    assert.deepEqual(R([], [N('A', 'failed', 'idle')], { A: liveOp }, { alive: () => false }), [], 'an op whose group is gone runs nothing');
    assert.deepEqual(R([E('A')], [N('A')], { A: intent }), [E('A')], 'an admitted first intent keeps its entry across a restart');
    assert.deepEqual(R([E('A')], [N('A')], { A: intent }, { ready: [] }), [], 'a gated, never-dispatched ticket gives its entry up');
    assert.deepEqual(R([E('A')], [N('A')], { A: [op({ pid: 9, result: { outcome: 'held' } })] }), [], 'a first launch held by the claim store keeps no entry');
    assert.deepEqual(R([E('A')], [N('A')], { A: ran }, { ready: [] }), [], 'started, then a dependency failed: released');
    // SHIPPED, not SHIP_READY, releases the slot (PO 2026-12-03): publication, CI verification and the merge run inside it
    assert.deepEqual(R([E('A')], [N('A', 'ship_ready')], { A: ran }, { publishing: true }), [E('A')], 'SHIP_READY in a publishing wave keeps the slot');
    assert.deepEqual(R([E('A')], [{ ...N('A', 'ship_ready'), shipped: true }], { A: ran }, { publishing: true }), [], 'SHIPPED (the journal record) releases it');
    assert.deepEqual(R([E('A')], [{ ...N('A', 'merged'), shipped: true }], { A: ran }, { publishing: true }), [], 'merged and recorded: released');
    assert.deepEqual(R([E('A')], [N('A', 'ship_ready')], { A: ran }), [], 'without publication nothing follows SHIP_READY: the owner hands over');
    assert.deepEqual(R([E('A')], [N('A', 'ship_ready')], { A: [op({ state: 'acted', pid: 8, pgid: 8, spec_kind: 'publish' })] }, { publishing: true }), [E('A', true)], 'a publication op in flight is task work');
    // adoption above the agreed number: idle entries go, newest first; running entries drain by themselves
    assert.deepEqual(R([E('A'), E('B')], [N('A'), N('B'), N('C', 'running', 'runs')], { A: ran, B: ran }), [E('A'), E('C', true)], 'the newest idle entry gives way');
    assert.deepEqual(R([E('A', true), E('B', true)], [N('A', 'running', 'runs'), N('B', 'running', 'runs'), N('C', 'running', 'runs')], {}, { slots: 2 }).length, 3, 'running work is never undone');
    // an unreadable idle holder is never trimmed (its work may run: its ownership protection stays)
    assert.deepEqual(R([E('B'), E('A')], [N('A', 'corrupt', 'unknown'), N('B'), N('C', 'running', 'runs')], { A: ran, B: ran }), [E('A'), E('C', true)], 'the newest entry is unreadable: the older readable idle holder gives way instead');
    // grant and launch
    const owns = { A: ['src'], B: ['src/b'], C: ['c'] }, ownsOf = (k) => owns[k] ?? [];
    assert.equal(m.grantable({ id: 'C', entries: [E('A')], slots: 1, ownsOf }), 'held_slot');
    assert.equal(m.grantable({ id: 'B', entries: [E('A')], slots: 2, ownsOf }), 'held_reservation', 'an entry (idle too) holds its paths against a NEW grant');
    assert.equal(m.grantable({ id: 'C', entries: [E('A')], slots: 2, ownsOf }), null);
    assert.equal(m.grantable({ id: 'A', entries: [E('A')], slots: 1, ownsOf }), null, 'a holder needs no grant');
    const run = (ids) => (k) => ids.includes(k);
    assert.equal(m.mayLaunch({ id: 'C', entries: [E('A')], slots: 2, ownsOf, isRunning: run([]) }), 'held_slot', 'no entry, no launch');
    assert.equal(m.mayLaunch({ id: 'A', entries: [E('A'), E('B')], slots: 1, ownsOf, isRunning: run([]) }), null, 'idle holders never block a launch (no circular wait)');
    assert.equal(m.mayLaunch({ id: 'A', entries: [E('A'), E('C')], slots: 1, ownsOf, isRunning: run(['C']) }), 'held_slot', 'a running entry fills the agreed number');
    assert.equal(m.mayLaunch({ id: 'A', entries: [E('A'), E('B')], slots: 2, ownsOf, isRunning: run(['B']) }), 'held_reservation', 'a running entry owns its paths');
    assert.equal(m.mayLaunch({ id: 'A', entries: [E('A'), E('C')], slots: 2, ownsOf, isRunning: run(['C']) }), null);
    // owns: equal or containing, by segment, case- and normalization-folded
    assert.equal(m.ownsOverlap('src', 'src/a.txt'), true); assert.equal(m.ownsOverlap('src/a', 'src/a'), true);
    assert.equal(m.ownsOverlap('src/a', 'src/ab'), false); assert.equal(m.ownsOverlap('src/a', 'lib/a'), false);
    assert.equal(m.ownsOverlap('skills', 'SKILLS/ship-ticket'), true); assert.equal(m.ownsOverlap('src/Σ', 'src/ς/file'), true);
    assert.equal(m.ownsOverlap('src/café', 'src/café/x'), true);
    // planAdmissions: `occupied` holds slots and owns without changing what a dependency satisfies; `exclude` skips stepped ids
    assert.deepEqual(m.planAdmissions([node('R', { state: 'running', owns: ['src'] }), node('B', { owns: ['src/file'] })], { capacity: { heavy: 2 } }).held, [{ id: 'B', reason: 'held_reservation' }]);
    const occ = [node('A', { state: 'merged', owns: ['src/a'] }), node('B', { deps: ['A'], stacked: ['A'] }), node('C', { owns: ['src/a/c'] })];
    const r2 = m.planAdmissions(occ, { capacity: { heavy: 2 }, occupied: ['A'] });
    assert.deepEqual([r2.admit, r2.held], [['B'], [{ id: 'C', reason: 'held_reservation' }]]);
    assert.deepEqual(m.planAdmissions([node('A'), node('B')], { capacity: { heavy: 1 }, exclude: ['A'] }).admit, ['B']);
  },

  // WA-13: blocked parent -> independent ticket ready, dependant blocked
  work_conserving_three_ticket_dag(m) {
    const dag = (a) => [node('A', { state: a }), node('B'), node('C', { deps: ['A'] })];
    assert.deepEqual(states(m, dag('waiting_owner')), { A: 'waiting_owner', B: 'ready', C: 'blocked_dep' });
    assert.deepEqual(m.evaluateReadiness(dag('waiting_owner')).ready, ['B']);
    assert.deepEqual(states(m, dag('failed')), { A: 'failed', B: 'ready', C: 'blocked_dep' });
    assert.deepEqual(states(m, dag('corrupt')), { A: 'corrupt', B: 'ready', C: 'blocked_dep' });
    assert.deepEqual(states(m, dag('running')), { A: 'running', B: 'ready', C: 'blocked_dep' });
    assert.deepEqual(states(m, dag('pending')), { A: 'ready', B: 'ready', C: 'blocked_dep' });
    assert.deepEqual(m.evaluateReadiness(dag('pending')).decisions.C.blockers, [{ id: 'A', state: 'pending' }]);
    // ASTF-143 (PO 2026-12-03): SHIP_READY never satisfies a code dependency; a MERGED one does once its merge result is in the
    // dependent's base (ASTF-142)
    assert.deepEqual(states(m, dag('ship_ready')), { A: 'ship_ready', B: 'ready', C: 'blocked_dep' });
    assert.deepEqual(m.evaluateReadiness(dag('ship_ready')).decisions.C, { state: 'blocked_dep', reason: 'dep_not_satisfied', blockers: [{ id: 'A', state: 'ship_ready' }] });
    assert.deepEqual(m.evaluateReadiness(dag('merged')).decisions.C, { state: 'blocked_dep', reason: 'dep_not_stacked', blockers: [{ id: 'A', state: 'merged', reason: 'dep_not_stacked' }] });
    const stacked = (a) => [node('A', { state: a }), node('B'), node('C', { deps: ['A'], stacked: ['A'] })];
    assert.deepEqual(states(m, stacked('merged')), { A: 'merged', B: 'ready', C: 'ready' });
    assert.deepEqual(states(m, stacked('ship_ready')), { A: 'ship_ready', B: 'ready', C: 'blocked_dep' }, 'stacked on an unmerged head is no merge');
  },
  // WA-14: nothing cached across calls
  readiness_recomputed_on_every_call(m) {
    const before = [node('A'), node('C', { deps: ['A'] })];
    assert.deepEqual(m.evaluateReadiness(before).ready, ['A']);
    const after = [node('A', { state: 'merged' }), node('C', { deps: ['A'], stacked: ['A'] })];
    assert.deepEqual(m.evaluateReadiness(after).ready, ['C']);
    assert.deepEqual(m.evaluateReadiness(before).ready, ['A']);
    assert.deepEqual(before[0].state, 'pending', 'the input is never mutated');
  },
  // WA-17: truthful readiness
  ready_only_when_every_dep_is_merged(m) {
    // only MERGED satisfies a code dependency: SHIP_READY (an unmerged SHIPPED reads the same) never does, stacked or not
    for (const st of ['prepared', 'pending', 'running', 'failed', 'waiting_owner', 'corrupt', 'ship_ready']) {
      assert.equal(states(m, [node('A', { state: st }), node('C', { deps: ['A'] })]).C, 'blocked_dep', st);
      assert.equal(states(m, [node('A', { state: st }), node('C', { deps: ['A'], stacked: ['A'] })]).C, 'blocked_dep', `${st}, stacked`);
    }
    assert.equal(states(m, [node('A', { state: 'prepared' })]).A, 'prepared', 'prepared is a distinct state');
    assert.deepEqual(m.evaluateReadiness([node('A', { state: 'prepared' })]).ready, []);
    assert.equal(states(m, [node('A', { state: 'merged' }), node('B', { state: 'prepared' }), node('C', { deps: ['A', 'B'], stacked: ['A', 'B'] })]).C, 'blocked_dep');
    assert.equal(states(m, [node('A', { state: 'merged' }), node('B', { state: 'ship_ready' }), node('C', { deps: ['A', 'B'], stacked: ['A', 'B'] })]).C, 'blocked_dep');
    assert.equal(states(m, [node('A', { state: 'merged' }), node('C', { deps: ['A'], stacked: ['A'] })]).C, 'ready');
    assert.equal(states(m, [node('A', { state: 'merged' }), node('C', { deps: ['A'], dep_mode: 'ship_ready', stacked: ['A'] })]).C, 'ready', 'a node\'s dep_mode never widens what satisfies it');
    assert.equal(states(m, [node('A', { state: 'ship_ready' }), node('C', { deps: ['A'], dep_mode: 'ship_ready', stacked: ['A'] })]).C, 'blocked_dep', 'a retired mode in a raw node is ignored');
    // ASTF-142: a merged dependency is no base either until the dependent's branch carries it (a stale pre-merge base waits)
    assert.equal(m.evaluateReadiness([node('A', { state: 'merged' }), node('C', { deps: ['A'] })]).decisions.C.reason, 'dep_not_stacked');
    assert.equal(m.evaluateReadiness([node('C', { deps: ['ghost'] })]).decisions.C.reason, 'dep_unknown');
    assert.equal(m.evaluateReadiness([node('C', { deps: ['ghost'] })]).decisions.C.state, 'blocked_dep');
  },
  owner_required_never_auto_ready(m) {
    const gated = [node('A', { owner_required: true }), node('B')];
    assert.deepEqual(states(m, gated), { A: 'waiting_owner', B: 'ready' });
    assert.equal(m.evaluateReadiness(gated).decisions.A.reason, 'owner_required');
    assert.deepEqual(m.evaluateReadiness(gated).ready, ['B']);
    assert.equal(states(m, [node('A', { owner_required: true, owner_approved: true })]).A, 'ready');
    assert.deepEqual(m.planAdmissions(gated, { capacity: { heavy: 2 } }).admit, ['B']);
  },
  cycle_in_the_pure_core_never_becomes_ready(m) {
    assert.deepEqual(states(m, [node('A', { deps: ['B'] }), node('B', { deps: ['A'] }), node('C')]), { A: 'blocked_dep', B: 'blocked_dep', C: 'ready' });
    assert.deepEqual(m.findCycle([{ id: 'A', deps: ['B'] }, { id: 'B', deps: ['A'] }]), ['A', 'B', 'A']);
    assert.equal(m.findCycle([{ id: 'A', deps: ['B'] }, { id: 'B', deps: [] }]), null);
  },
  // ASTF-142/143: a dependent starts only once its dependency is MERGED and the recorded merge result is in its base, on its
  // declared branch, by history; a started one is not re-gated
  stacked_base_is_checked(m) {
    const r = batchRepo();
    try {
      const C = r.ticket('C'), B = r.ticket('B', { deps: ['C'] });
      r.commit(C, 'c.txt');
      const cHead = git(C.worktree, 'rev-parse', 'HEAD').trim();
      git(r.main, 'merge', '-q', '--no-ff', '--no-edit', C.branch); // the merge of C into the base (recorded as merge_commit_sha)
      const mergeSha = git(r.main, 'rev-parse', 'HEAD').trim();
      const mf = manifest([C, B]);
      const st = { C: { state: 'merged', head: cHead, merge: mergeSha }, B: { state: 'pending', reason: 'not_started' } };
      const dec = (x = st, mm = mf) => m.evaluateReadiness(m.waveNodes(mm, x)).decisions.B;
      assert.equal(dec().reason, 'dep_not_stacked', 'B is still on the pre-merge base');
      assert.equal(dec({ ...st, B: { state: 'pending', reason: 'resumable' } }).state, 'ready', 'a started ticket is never re-gated');
      assert.equal(dec({ ...st, B: { state: 'pending', reason: 'initialized' } }).reason, 'dep_not_stacked', 'ASTF-189: wave status gates an init nobody acted on');
      git(B.worktree, 'merge', '-q', '--ff-only', 'main');
      assert.equal(dec().state, 'ready');
      // history, not content: C's change cherry-picked onto the old base is not the merge result; rebasing onto it satisfies it
      git(B.worktree, 'reset', '-q', '--hard', 'main~1'); r.commit(B, 'b-own.txt');
      git(B.worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'cherry-pick', cHead);
      assert.equal(dec().reason, 'dep_not_stacked');
      // stacked on C's head (its PR head) but not on the merge result: still waits
      git(B.worktree, 'merge', '-q', '--no-edit', C.branch);
      assert.equal(dec().reason, 'dep_not_stacked', 'the dependency\'s head is no merge result');
      git(B.worktree, 'merge', '-q', '--no-edit', 'main');
      assert.equal(dec().state, 'ready');
      // the dependent's worktree must be on its declared branch
      git(B.worktree, 'checkout', '-q', '-b', 'elsewhere');
      assert.equal(dec().reason, 'dep_not_stacked', 'a worktree off its declared branch proves nothing');
      git(B.worktree, 'checkout', '-q', B.branch);
      // only the recorded merge result counts, never the dependency's head
      assert.equal(dec({ ...st, C: { state: 'merged', head: cHead } }).reason, 'dep_not_stacked');
      // SHIP_READY, or SHIPPED awaiting the owner's merge (the journal record reads ship_ready), never satisfies it, stacked or not
      assert.deepEqual(dec({ ...st, C: { state: 'ship_ready', head: cHead } }), { state: 'blocked_dep', reason: 'dep_not_satisfied', blockers: [{ id: 'C', state: 'ship_ready' }] });
    } finally { rmSync(r.root, { recursive: true, force: true }); }
  },
  readiness_input_is_checked(m) {
    for (const bad of [[node('A'), node('A')], [node('A', { state: 'weird' })], [node('A', { deps: 'B' })], [node('A', { stacked: 'B' })], [{ deps: [], state: 'pending' }], [node('A', { priority: 1.5 })], 'x']) {
      assert.throws(() => m.evaluateReadiness(bad), (e) => e.code === 'readiness_input_invalid');
    }
  },
  // WA-15 priority
  priority_orders_admission(m) {
    const nodes = [node('lo', { priority: 1 }), node('hi', { priority: 9 }), node('mid', { priority: 5 }), node('mid2', { priority: 5 })];
    assert.deepEqual(m.planAdmissions(nodes, { capacity: { heavy: 9 } }).admit, ['hi', 'mid', 'mid2', 'lo']);
    const one = m.planAdmissions(nodes, { capacity: { heavy: 1 } });
    assert.deepEqual(one.admit, ['hi']);
    assert.deepEqual(one.held.map((h) => [h.id, h.reason]), [['mid', 'held_slot'], ['mid2', 'held_slot'], ['lo', 'held_slot']]);
  },
  // WA-15 bounded starvation (STARVATION_BOUND rounds, then the passed-over node goes first)
  starvation_is_bounded(m) {
    assert.equal(m.STARVATION_BOUND, 4, 'the bound is a pinned constant');
    let skips = {}, admittedAt = -1;
    for (let round = 0; round < 12 && admittedAt < 0; round++) {
      const nodes = [node('low', { priority: 0 }), node(`hi${round}`, { priority: 10 })];
      const r = m.planAdmissions(nodes, { capacity: { heavy: 1 }, skips });
      skips = r.skips;
      if (r.admit.includes('low')) { admittedAt = round; assert.deepEqual(r.admit, ['low']); }
      else assert.deepEqual(r.admit, [`hi${round}`]);
    }
    assert.equal(admittedAt, m.STARVATION_BOUND, 'low waits exactly STARVATION_BOUND rounds, then runs first');
    assert.equal(skips.low, undefined, 'an admitted node carries no skips');
  },
  admission_holds_and_resumes(m) {
    const nodes = [node('A'), node('B', { priority: 3 })];
    // ASTF-129: a legacy host-pressure hold in `capacity` holds nothing; the agreed slots and priority decide.
    const legacy = m.planAdmissions(nodes, { capacity: { heavy: 2, hold: 'pressure' }, skips: { A: 2 } });
    assert.deepEqual([legacy.admit, legacy.held], [['B', 'A'], []]);
    assert.deepEqual(m.planAdmissions(nodes, { capacity: { heavy: 2 }, skips: {} }).admit, ['B', 'A']);
  },
  heavy_slots_and_reservations(m) {
    const running = node('R', { state: 'running', owns: ['src/a'] });
    assert.deepEqual(m.planAdmissions([running, node('A')], { capacity: { heavy: 1 } }).held, [{ id: 'A', reason: 'held_slot' }]);
    assert.deepEqual(m.planAdmissions([running, node('A')], { capacity: { heavy: 2 } }).admit, ['A']);
    assert.deepEqual(m.planAdmissions([running, node('L', { class: 'light' })], { capacity: { heavy: 1 } }).admit, ['L'], 'a light node needs no heavy slot');
    const clash = m.planAdmissions([running, node('A', { owns: ['src/a'] })], { capacity: { heavy: 2 } });
    assert.deepEqual(clash.held, [{ id: 'A', reason: 'held_reservation' }]);
    const pair = m.planAdmissions([node('A', { owns: ['x'], priority: 2 }), node('B', { owns: ['x'] })], { capacity: { heavy: 2 } });
    assert.deepEqual([pair.admit, pair.held], [['A'], [{ id: 'B', reason: 'held_reservation' }]]);
  },
  verdict_is_truthful(m) {
    const d = (...s) => Object.fromEntries(s.map((x, i) => [`T${i}`, { state: x }]));
    assert.equal(m.waveVerdict(d('ship_ready', 'merged')), 'COMPLETE');
    assert.equal(m.waveVerdict(d('ship_ready', 'failed')), 'INCOMPLETE');
    assert.equal(m.waveVerdict(d('ship_ready', 'prepared')), 'INCOMPLETE');
    assert.equal(m.waveVerdict(d('ship_ready', 'blocked_dep')), 'INCOMPLETE');
    assert.equal(m.waveVerdict({}), 'INCOMPLETE');
  },
  // ASTF-189: a listed worktree is its repository's top level; untracked files count as dirt whatever status.showUntrackedFiles says
  worktree_root_and_untracked(m) {
    const r = batchRepo();
    try {
      const A = r.ticket('A');
      assert.deepEqual(m.worktreeProblems(A), []);
      mkdirSync(join(A.worktree, 'sub'));
      assert.deepEqual(m.worktreeProblems({ ...A, worktree: join(A.worktree, 'sub') }), ['worktree_not_toplevel'], 'a directory inside a checkout is not that ticket\'s worktree');
      const stateFile = join(r.main, '.git', 'ai-skills', 'ship-ticket', 'runs', 'A', 'state.json'); // A's run exists in the enclosing repository
      mkdirSync(dirname(stateFile), { recursive: true }); writeFileSync(stateFile, '{}');
      const sub = m.readTicket({ ...A, worktree: join(A.worktree, 'sub') });
      assert.deepEqual([sub.state, sub.reason], ['corrupt', 'worktree_not_toplevel'], 'readTicket refuses it before reading any run state');
      // inside a git dir `--show-toplevel` fails while placement still resolves: never taken for a top level (fail closed)
      const inGit = m.readTicket({ ...A, worktree: dirname(stateFile) });
      assert.deepEqual([inGit.state, inGit.reason], ['corrupt', 'worktree_not_a_repo']);
      // a git probe that fails is never taken for a top level: a ticket whose worktree git cannot place is refused (fail closed)
      const plain = mkdtempSync(join(tmpdir(), 'wave-astf189-plain-'));
      try { assert.deepEqual(m.worktreeProblems({ ...A, worktree: plain }), ['worktree_not_a_repo']); } finally { rmSync(plain, { recursive: true, force: true }); }
      git(A.worktree, 'config', 'status.showUntrackedFiles', 'no');
      // a worktree whose name ends in a space is still its own top level (only git's newline is stripped). Windows drops a trailing
      // space from a directory name, so the case exists (and is checked) only where the filesystem keeps it
      if (process.platform !== 'win32') {
        const sp = r.ticket('SP', { worktree: join(r.root, 'SP ') });
        assert.deepEqual(m.worktreeProblems(sp), []);
      }
      writeFileSync(join(A.worktree, 'stray.txt'), 'x\n');
      assert.deepEqual(m.worktreeProblems(A), ['worktree_dirty'], 'an untracked file is dirt even when git hides it by configuration');
    } finally { rmSync(r.root, { recursive: true, force: true }); }
  },
  // ASTF-189: a manifest kept in a checkout's plans directory: a merged ticket's bound plan landing beside it is that ticket's copy
  manifest_beside_merged_plans(m) {
    // tickets in different plan directories: a file at A's plan path inside B's worktree that is no copy of A's plan is scanned
    const w2 = waveRepo([{ key: 'A' }, { key: 'B', plan: 'docs/B.md' }]);
    try {
      const [, b] = w2.tickets;
      assert.equal(m.verifyWave(w2.manifestPath).ok, true);
      mkdirSync(join(b.worktree, '.specs/plans'), { recursive: true });
      writeFileSync(join(b.worktree, '.specs/plans/A.md'), readFileSync(join(b.worktree, b.plan), 'utf8')); // B's own plan at A's path
      assert.equal(m.verifyWave(w2.manifestPath).code, 'wave_unapproved', 'a wrong-run file at a listed ticket\'s plan path is a claim');
      rmSync(join(b.worktree, '.specs/plans/A.md'));
      mkdirSync(join(b.worktree, '.specs/plans/A.md')); // a path at A's plan path that cannot be read as a file: refused, never skipped
      assert.equal(m.verifyWave(w2.manifestPath).code, 'wave_unapproved', 'an unreadable file at a listed plan path fails closed');
      rmSync(join(b.worktree, '.specs/plans/A.md'), { recursive: true });
    } finally { rmSync(w2.root, { recursive: true, force: true }); }
    // A and B share one plan path in their own worktrees; C carries B's bound copy there: checked against A first, it is still B's
    const w3 = waveRepo([{ key: 'A', plan: 'plans/task.md' }, { key: 'B', plan: 'plans/task.md' }, { key: 'C' }]);
    try {
      const [, b3, c3] = w3.tickets;
      mkdirSync(join(c3.worktree, 'plans'), { recursive: true });
      writeFileSync(join(c3.worktree, 'plans/task.md'), readFileSync(join(b3.worktree, b3.plan), 'utf8'));
      const v3 = m.verifyWave(w3.manifestPath);
      assert.deepEqual([v3.ok, v3.unlisted], [true, []], 'a copy one listed ticket accepts is no claim, whichever ticket was checked first');
    } finally { rmSync(w3.root, { recursive: true, force: true }); }
    const w = waveRepo([{ key: 'T1' }, { key: 'T2', deps: ['T1'] }]);
    try {
      const [t1] = w.tickets, dir = dirname(w.manifestPath);
      assert.equal(m.verifyWave(w.manifestPath).ok, true);
      writeFileSync(join(dir, 'T1.md'), readFileSync(join(t1.worktree, t1.plan), 'utf8')); // T1 merged into the checkout holding the manifest
      const v = m.verifyWave(w.manifestPath);
      assert.deepEqual([v.ok, v.unlisted], [true, []], 'T1\'s own bound plan beside the manifest is no unlisted claim');
      writeFileSync(join(dir, 'T2.md'), readFileSync(join(t1.worktree, t1.plan), 'utf8')); // T1's plan under T2's name binds for T1's run, not T2's
      assert.equal(m.verifyWave(w.manifestPath).code, 'wave_unapproved', 'a copy is classified by its own ticket\'s run, never by its name');
      rmSync(join(dir, 'T2.md'));
      // a plan file there that cannot be read cannot be shown not to claim the wave: refused, never skipped (fail closed)
      mkdirSync(join(dir, 'T9.md')); // listed by name, unreadable as a file (EISDIR): on every platform and as root
      assert.equal(m.verifyWave(w.manifestPath).code, 'wave_unapproved', 'an unreadable plan beside the manifest');
      rmSync(join(dir, 'T9.md'), { recursive: true });
      if (process.platform !== 'win32' && process.getuid?.() !== 0) { // a plans directory that cannot be listed fails closed too
        chmodSync(dir, 0o300);
        try { assert.equal(m.verifyWave(w.manifestPath).code, 'wave_manifest_unreadable'); } catch (e) { if (!(e instanceof assert.AssertionError)) throw e; const v = m.verifyWave(w.manifestPath); assert.notEqual(v.ok, true, 'an unlistable plans directory never verifies'); }
        finally { chmodSync(dir, 0o755); }
      }
      writeFileSync(join(dir, 'T1.md'), planFor(tk('OTHER'), `wave: W-A ${w.digest}`));
      assert.equal(m.verifyWave(w.manifestPath).code, 'wave_unapproved', 'another run claiming the wave beside the manifest is still refused');
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  },
};

for (const [name, fn] of Object.entries(S)) test(`wave: ${name}`, () => fn(real));

// ---- CLI and read-only guarantees (real git worktrees) -----------------------------------------------------------------
const git = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout; };
function waveRepo(specs) { // specs: [{key, deps?}] -> { root, manifestPath, tickets, digest }
  const root = mkdtempSync(join(tmpdir(), 'wave-w1-'));
  const tickets = specs.map((s) => tk(s.key, { worktree: join(root, s.key), deps: s.deps ?? [], ...(s.plan ? { plan: s.plan } : {}), ...(s.owner_required ? { owner_required: true } : {}) }));
  const m = manifest(tickets);
  const text = JSON.stringify(m, null, 2) + '\n';
  const digest = real.manifestDigest(text);
  mkdirSync(join(root, 'plans'), { recursive: true });
  const manifestPath = join(root, 'plans', 'W-A.wave.json');
  writeFileSync(manifestPath, text);
  for (const t of tickets) {
    mkdirSync(join(t.worktree, dirname(t.plan)), { recursive: true });
    git(t.worktree, 'init', '-q', '-b', t.branch);
    writeFileSync(join(t.worktree, t.plan), planFor(t, `wave: W-A ${digest}`));
    git(t.worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
    git(t.worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  }
  return { root, manifestPath, tickets, digest, text };
}
const cli = (...args) => { const r = spawnSync(process.execPath, [SRC, ...args], { encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr, json: r.stdout ? JSON.parse(r.stdout) : null }; };
const snapshot = (root) => { const out = {}; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.name === '.git') continue; const p = join(d, e.name); if (e.isDirectory()) walk(p); else out[p] = readFileSync(p, 'utf8'); } }; walk(root); return out; };

test('wave CLI: verify and status on a 3-ticket wave, then tamper (cli, read-only)', () => {
  const w = waveRepo([{ key: 'T1' }, { key: 'T2' }, { key: 'T3', deps: ['T1'] }]);
  try {
    const before = snapshot(w.root);
    const v = cli('verify', '--wave', w.manifestPath);
    assert.equal(v.code, 0, v.err);
    assert.equal(v.json.ok, true);
    assert.equal(v.json.digest, w.digest);
    assert.equal(v.json.release_mode, 'manual');
    const s = cli('status', '--wave', w.manifestPath);
    assert.equal(s.code, 0, s.err);
    assert.deepEqual(Object.fromEntries(Object.entries(s.json.decisions).map(([k, x]) => [k, x.state])), { T1: 'ready', T2: 'ready', T3: 'blocked_dep' });
    assert.deepEqual(s.json.ready, ['T1', 'T2']);
    assert.equal(s.json.verdict, 'INCOMPLETE');
    assert.equal(s.json.release, 'manual, pending owner');
    assert.deepEqual(snapshot(w.root), before, 'state, plans and the manifest are byte-identical after verify and status');
    // tamper the manifest: add a ticket -> every plan mismatches, status launches/derives nothing
    const m4 = JSON.parse(w.text); m4.tickets.push(tk('T4', { worktree: join(w.root, 'T4') }));
    writeFileSync(w.manifestPath, JSON.stringify(m4, null, 2) + '\n');
    const bad = cli('verify', '--wave', w.manifestPath);
    assert.equal(bad.code, 2);
    assert.equal(bad.json.code, 'wave_unapproved');
    assert.deepEqual(Object.values(bad.json.tickets).map((x) => x.reason).slice(0, 3), ['wave_digest_mismatch', 'wave_digest_mismatch', 'wave_digest_mismatch']);
    const st = cli('status', '--wave', w.manifestPath);
    assert.equal(st.code, 2);
    assert.deepEqual(st.json.ready, []);
    assert.deepEqual(st.json.states, {});
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test('ASTF-146 (BRD 7.5, 21.6): an owner_required ticket is released in `wave status` only by a recorded release of this wave and ticket; a foreign or revoked decision releases nothing', async () => {
  const w = waveRepo([{ key: 'G', owner_required: true }, { key: 'H' }]);
  const home = process.env.HOME;
  const profile = process.env.USERPROFILE;
  process.env.HOME = process.env.USERPROFILE = join(w.root, 'home'); // the supervisor's default state directory, which `wave status` reads too, never the developer's own
  const stateDir = join(process.env.HOME, '.ai-skills-state', 'supervisor');
  const SUP = await import('./supervisor.mjs');
  const at = () => cli('status', '--wave', w.manifestPath).json.decisions; // no --state-dir: status and the supervisor share the default
  const gate = () => [at().G.state, at().G.reason];
  try {
    assert.deepEqual(gate(), ['waiting_owner', 'owner_required']);
    assert.equal(at().H.state, 'ready', 'an ungated ticket is never held by the gate');
    assert.equal((await SUP.recordOwnerDecision({ manifestPath: w.manifestPath, stateDir, ticket: 'H', decision: 'release' })).out.code, 'owner_decision_not_gated', 'routine technical work needs no decision');
    assert.equal((await SUP.recordOwnerDecision({ manifestPath: w.manifestPath, stateDir, ticket: 'X', decision: 'release' })).out.code, 'owner_decision_unknown_ticket');
    assert.equal((await SUP.recordOwnerDecision({ manifestPath: w.manifestPath, stateDir, ticket: 'G', decision: 'maybe' })).out.code, 'owner_decision_invalid');
    assert.deepEqual(gate(), ['waiting_owner', 'owner_required'], 'a refused decision releases nothing');
    assert.equal((await SUP.recordOwnerDecision({ manifestPath: w.manifestPath, stateDir, ticket: 'G', decision: 'release' })).code, 0);
    assert.equal((await SUP.recordOwnerDecision({ manifestPath: w.manifestPath, stateDir, ticket: 'G', decision: 'release' })).code, 0, 'idempotent');
    assert.deepEqual(gate(), ['ready', 'eligible']);
    assert.equal(cli('status', '--wave', w.manifestPath, '--state-dir', join(w.root, 'elsewhere')).json.decisions.G.state, 'waiting_owner', 'another journal directory releases nothing');
    assert.equal(real.waveNodes(JSON.parse(w.text), { G: { state: 'pending', reason: 'resumable' }, H: { state: 'pending', reason: 'not_started' } }).find((n) => n.id === 'G').owner_approved, true, 'a ticket already started is never re-gated (a revoke does not strand it)');
    const init = { G: { state: 'pending', reason: 'initialized' }, H: { state: 'pending', reason: 'not_started' } };
    assert.equal(real.waveNodes(JSON.parse(w.text), init).find((n) => n.id === 'G').owner_approved, false, 'an initialized run nobody acted on is still gated');
    const ran = { ops: { a: { ticket: 'G', pid: 7, result: { outcome: 'ran' } } }, binding: { manifest_digest: w.digest } };
    assert.equal(real.journalDispatch(ran, w.digest)('G'), true);
    assert.equal(real.journalDispatch(ran, 'sha256:' + '9'.repeat(64))('G'), null, 'a journal bound to another manifest proves nothing about this one');
    assert.equal(real.journalDispatch({ ops: ran.ops }, w.digest)('G'), null, 'an unbound journal proves nothing');
    assert.equal(real.waveNodes(JSON.parse(w.text), init, { dispatched: (k) => k === 'G' }).find((n) => n.id === 'G').owner_approved, true, 'the supervisor journal\'s dispatch evidence ends the gate, as in the tick');
    const file = join(stateDir, 'W-A', 'journal.json'), doc = JSON.parse(readFileSync(file, 'utf8'));
    for (const foreign of [{ G: { ...doc.owner_release.G, digest: 'sha256:' + '0'.repeat(64) } }, { H: doc.owner_release.G }, { G: { ...doc.owner_release.G, decision: 'grant' } }]) {
      writeFileSync(file, JSON.stringify({ ...doc, owner_release: foreign }));
      assert.deepEqual(gate(), ['waiting_owner', 'owner_required'], JSON.stringify(foreign));
    }
    writeFileSync(file, JSON.stringify(doc));
    assert.equal(gate()[0], 'ready');
    assert.equal((await SUP.recordOwnerDecision({ manifestPath: w.manifestPath, stateDir, ticket: 'G', decision: 'revoke' })).code, 0);
    assert.deepEqual(gate(), ['waiting_owner', 'owner_required'], 'a revoked decision releases nothing');
    // ticket-local: an unrelated ticket whose plan binding fails does not stop the owner's decision about G
    writeFileSync(join(w.tickets[1].worktree, w.tickets[1].plan), '# changed\n');
    git(w.tickets[1].worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'unbind');
    assert.equal((await SUP.recordOwnerDecision({ manifestPath: w.manifestPath, stateDir, ticket: 'G', decision: 'release' })).code, 0);
    assert.equal((await SUP.recordOwnerDecision({ manifestPath: w.manifestPath, stateDir, ticket: 'H', decision: 'release' })).out.code, 'owner_decision_unbound', 'and H itself is still refused');
  } finally { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; if (profile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = profile; rmSync(w.root, { recursive: true, force: true }); }
});

test('wave CLI: worktree precondition (wrong branch / dirty), unlisted claiming plan, bad manifests (cli)', () => {
  const w = waveRepo([{ key: 'T1' }, { key: 'T2' }]);
  try {
    git(w.tickets[0].worktree, 'checkout', '-q', '-b', 'other');
    writeFileSync(join(w.tickets[1].worktree, 'stray.txt'), 'x');
    const s = cli('status', '--wave', w.manifestPath);
    assert.deepEqual(s.json.states, { T1: { state: 'corrupt', reason: 'worktree_wrong_branch' }, T2: { state: 'corrupt', reason: 'worktree_dirty' } });
    assert.deepEqual(s.json.ready, []);
    rmSync(join(w.tickets[1].worktree, 'stray.txt'));
    git(w.tickets[0].worktree, 'checkout', '-q', w.tickets[0].branch);
    rmSync(w.tickets[0].worktree, { recursive: true });
    const gone = cli('status', '--wave', w.manifestPath);
    assert.equal(gone.code, 2);
    assert.equal(gone.json.tickets.T1.reason, 'plan_unreadable');
    // an unlisted plan next to the manifest claiming the wave
    writeFileSync(join(w.root, 'plans', 'ROGUE.md'), `# rogue\nwave: W-A ${w.digest}\n`);
    const v = cli('verify', '--wave', w.manifestPath);
    assert.equal(v.json.code, 'wave_unapproved');
    assert.deepEqual(v.json.unlisted, [join(w.root, 'plans', 'ROGUE.md')]);
    // manifests refused with exact codes
    const bad = (m, name = 'W-A.wave.json') => { const p = join(w.root, 'plans', name); writeFileSync(p, typeof m === 'string' ? m : JSON.stringify(m, null, 2) + '\n'); return cli('verify', '--wave', p); };
    assert.equal(bad(manifest(undefined, { release_mode: 'automated' })).json.code, 'release_mode_unsupported');
    assert.equal(bad('{"a":1}\r\n').json.code, 'wave_manifest_crlf');
    assert.equal(bad(manifest(undefined, { wave_id: 'W-B' })).json.code, 'wave_id_invalid');
    assert.equal(cli('verify', '--wave', join(w.root, 'nope.wave.json')).json.code, 'wave_manifest_unreadable');
    assert.equal(cli('verify').code, 1);
    assert.equal(cli('launch', '--wave', w.manifestPath).code, 1);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test('wave: read-only vocabulary and import graph (B11)', () => {
  const src = readFileSync(SRC, 'utf8');
  const specs = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((x) => x[1]);
  // S1: lib/run-placement.mjs is the read-only placement resolver of engine state (a leaf: node built-ins only, no writes)
  // ASTF-135: lib/red-environment.mjs is the pure RED-environment predicate (no import at all), shared with the engine's preflight and init
  // ASTF-192: lib/git-env.mjs is the one scrubbed environment of every git child (pure: no fs, no spawn)
  assert.deepEqual(specs.sort(), ['./brief.mjs', './engine-runtime.mjs', './harness.mjs', './lib/git-env.mjs', './lib/red-environment.mjs', './lib/run-placement.mjs', './lib/shape.mjs', './run-state.mjs', './ship-ready-check.mjs', 'node:child_process', 'node:crypto', 'node:fs', 'node:os', 'node:path', 'node:url'].sort());
  // ASTF-131: engine-runtime.mjs is the pinned-version resolver; wave calls it with rebuild: false, so it reads only
  assert.ok(!specs.some((s) => s !== './engine-runtime.mjs' && /gate|carrier|engine-|run-engine|durable-io/.test(s)), 'no gate/carrier/engine internals are imported');
  assert.ok(/rebuild: false/.test(src), 'the resolver is read-only here');
  const code = src.split('\n').filter((l) => !/^\s*(\*|\/\*|\/\/)/.test(l)).join('\n');
  for (const word of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'renameSync', 'unlinkSync', 'acquireLock', "'commit'", "'push'", "'add'", "'checkout'", 'worktree add', "'pr'", 'detached']) assert.ok(!code.includes(word), `read-only: ${word} must not appear`);
  // ASTF-131: the two extra process.execPath calls run the wave command and readTicket from a pinned run's copy (read-only)
  assert.deepEqual([...code.matchAll(/spawnSync\(([^)]*)/g)].map((x) => x[1].split(',')[0].trim()), ["'git'", 'process.execPath', 'process.execPath', 'process.execPath']);
  assert.ok(/'--no-optional-locks'/.test(code), 'git is read without taking the index lock');
});

// ---- mutants: each source mutation must die by an AssertionError on a named scenario ---------------------------------------
const MUTANTS = [
  ['launch-ignoring-deps', "if (!held || !n.stacked.has(d)) blockers.push(", 'if (false) blockers.push(', ['work_conserving_three_ticket_dag', 'ready_only_when_every_dep_is_merged']],
  ['prepared-satisfies', "const held = dep && dep.state === 'merged';", "const held = dep && (dep.state === 'merged' || dep.state === 'prepared');", ['ready_only_when_every_dep_is_merged']],
  ['ship-ready-satisfies', "const held = dep && dep.state === 'merged';", "const held = dep && (dep.state === 'merged' || dep.state === 'ship_ready');", ['ready_only_when_every_dep_is_merged', 'work_conserving_three_ticket_dag', 'stacked_base_is_checked']],
  ['retired-mode-accepted', "    if (RETIRED_DEP_MODES.includes(t.dep_mode)) add(", "    if (false) add(", ['dep_mode_merged_only']],
  ['unstacked-dep-accepted', "if (!held || !n.stacked.has(d))", "if (!held)", ['work_conserving_three_ticket_dag', 'ready_only_when_every_dep_is_merged']],
  ['ancestry-unchecked', "const ancestor = (sha) => OID.test(sha ?? '') && git(t.worktree, ['merge-base', '--is-ancestor', sha, mine]).status === 0;", "const ancestor = (sha) => OID.test(sha ?? '');", ['stacked_base_is_checked']],
  ['merged-reads-head', "ancestor(states[d].merge)) out.push(d);", "ancestor(states[d].merge ?? states[d].head)) out.push(d);", ['stacked_base_is_checked']],
  ['worktree-branch-unchecked', "if (on.status !== 0 || on.stdout.trim() !== mine) return out;", '', ['stacked_base_is_checked']],
  ['started-ticket-regated', "stacked: baseGated(states[t.key]) ? stacked", "stacked: (states[t.key]?.state === 'pending') ? stacked", ['stacked_base_is_checked']],
  ['status-initialized-ungated', "return state.reason === 'initialized'; // ASTF-189", "return false; // ASTF-189", ['stacked_base_is_checked', 'dispatch_and_gate']],
  ['initialized-is-resumable', "if (gateRan !== true && Object.values(status.nodes).every(", "if (false && Object.values(status.nodes).every(", ['ticket_state_from_status']],
  ['gate-is-no-work', "if (gateRan !== true && Object.values", "if (Object.values", ['ticket_state_from_status']],
  ['cancelled-node-is-work', "(n?.state === 'pending' || n?.state === 'cancelled')", "(n?.state === 'pending')", ['ticket_state_from_status']],
  ['held-counts-as-run', "const NOT_RUN = new Set(['nothing_ran', 'held']);", "const NOT_RUN = new Set(['nothing_ran']);", ['dispatch_and_gate']],
  ['copy-rejected-by-first-check', "Object.fromEntries(Object.entries(unlistedAt).filter(([p]) => !listed.has(p)))", "{ ...unlistedAt }", ['manifest_beside_merged_plans']],
  ['root-name-trimmed', "canon(top.stdout.replace(/\\r?\\n$/, ''))", "canon(top.stdout.trim())", ['worktree_root_and_untracked']],
  ['not-started-skips-gate-when-dispatched', "if (state.reason === 'not_started') return true;", "if (state.reason === 'not_started') return dispatched !== true;", ['dispatch_and_gate']],
  ['journal-dispatch-ignored', "return dispatched !== true && (state.reason === 'initialized' || state.reason === 'resumable');", "return state.reason === 'initialized' || state.reason === 'resumable';", ['dispatch_and_gate']],
  ['refused-gate-counts', "S.events.some((e) => e?.type === 'GATE' && e.ok === true);", "S.events.some((e) => e?.type === 'GATE');", ['dispatch_and_gate']],
  ['foreign-run-gate-counts', "if (S?.run_id !== runId || !Array.isArray(S?.events)) return null;", "if (!Array.isArray(S?.events)) return null;", ['dispatch_and_gate']],
  ['unreadable-copy-skipped', "if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') unreadable.push(p); return null;", "return null;", ['manifest_beside_merged_plans']],
  ['wrong-run-copy-unscanned', "    else if (text !== null) unlistedAt[copy] = text;", '', ['manifest_beside_merged_plans']],
  ['unknown-gate-is-initialized', "return gateRan === null ? { state: 'corrupt', reason: 'state_events_unreadable' } : { state: 'pending', reason: 'initialized' };", "return { state: 'pending', reason: 'initialized' };", ['ticket_state_from_status']],
  ['toplevel-unchecked-with-state', "  if (top) return { ...deriveTicketState({ statusError: 'no_state', workspace: [top] }), plan_text: readText(plan) };", '', ['worktree_root_and_untracked']],
  ['dispatch-counts-nothing-ran', "return ops.some((o) => o.pid && !NOT_RUN.has(o.result?.outcome));", 'return ops.some((o) => o.pid);', ['dispatch_and_gate']],
  ['dispatch-without-pid', "return ops.some((o) => o.pid && !NOT_RUN.has(o.result?.outcome));", "return ops.some((o) => !NOT_RUN.has(o.result?.outcome));", ['dispatch_and_gate']],
  ['worktree-root-unchecked', "  const top = topLevelProblem(t.worktree);\n  if (top) return [top];", '', ['worktree_root_and_untracked']],
  ['toplevel-probe-fails-open', "if (top.status !== 0) return 'worktree_not_a_repo';", 'if (top.status !== 0) return null;', ['worktree_root_and_untracked']],
  ['untracked-hidden-by-config', "const st = git(t.worktree, ['status', '--porcelain', '--untracked-files=all']);", "const st = git(t.worktree, ['status', '--porcelain']);", ['worktree_root_and_untracked']],
  ['manifest-dir-copies-unlisted', "    const copy = join(manifestDir, basename(o.plan));\n    if (listed.has(copy)) continue;", "    const copy = join(manifestDir, basename(o.plan));\n    if (true) continue;", ['manifest_beside_merged_plans']],
  ['unreadable-plan-skipped', "      if (text === null) unreadable.push(join(dir, n)); else unlisted[join(dir, n)] = text;", "      if (text !== null) unlisted[join(dir, n)] = text;", ['manifest_beside_merged_plans']],
  ['manifest-dir-copies-by-name', "    if (sameTicketPlan(text, o)) listed.add(copy);\n  }\n\n  // a file another", "    if (text !== null) listed.add(copy);\n  }\n\n  // a file another", ['manifest_beside_merged_plans']],
  ['not-stacked-reason-hidden', ": blockers.every((b) => b.reason === 'dep_not_stacked') ? 'dep_not_stacked'", ": false ? 'dep_not_stacked'", ['stacked_base_is_checked', 'work_conserving_three_ticket_dag']],
  ['stale-ready-set', 'const nodes = normaliseNodes(rawNodes), by = new Map(nodes.map((n) => [n.id, n]));\n  const decisions = {}, ready = [];', 'const nodes = (globalThis.__w1 ??= normaliseNodes(rawNodes)), by = new Map(nodes.map((n) => [n.id, n]));\n  const decisions = {}, ready = [];', ['readiness_recomputed_on_every_call']],
  ['priority-ignored', 'return nb.priority - na.priority || na.order - nb.order;', 'return na.order - nb.order;', ['priority_orders_admission', 'admission_holds_and_resumes']],
  ['unbounded-starvation', 'export const STARVATION_BOUND = 4;', 'export const STARVATION_BOUND = 1e9;', ['starvation_is_bounded']],
  ['owner-gate-ignored', 'else if (n.owner_required && !n.owner_approved)', 'else if (false)', ['owner_required_never_auto_ready']],
  ['release-mode-automated-accepted', "export const RELEASE_MODES = Object.freeze(['manual']);", "export const RELEASE_MODES = Object.freeze(['manual', 'automated']);", ['release_mode_enum']],
  ['release-mode-never-checked', 'if (m.release_mode !== undefined && !RELEASE_MODES.includes(m.release_mode))', 'if (false)', ['release_mode_enum']],
  ['merge-strategy-unchecked', "if (m.merge_strategy !== undefined && !MERGE_STRATEGIES.includes(m.merge_strategy))", 'if (false)', ['merge_strategy_and_width_reason']],
  ['merge-class-classes-unchecked', '|| !t.merge_class.sensitive.every((c) => SENSITIVE_CLASSES.includes(c))', '', ['merge_class_and_retired_scope']],
  ['publication-unchecked', "if (m.publication !== undefined && !PUBLICATIONS.includes(m.publication))", 'if (false)', ['publication_authorization']],
  ['width-reason-unchecked', "if (m.width_reason !== undefined && !safeReason(m.width_reason))", 'if (false)', ['merge_strategy_and_width_reason']],
  ['review-routes-unchecked', 'for (const p of routeProblems(m.review_routes)) add(', 'for (const p of [] ?? routeProblems(m.review_routes)) add(', ['review_routes_shape']],
  ['dag-cycle-unchecked','if (cycle) add(', 'if (false) add(', ['dag_cycle_refused']],
  ['dep-subset-unchecked', "else if (!keys.has(d)) add('wave_dep_unknown'", "else if (false) add('wave_dep_unknown'", ['dep_outside_wave_and_duplicates']],
  ['stack-unchecked', "if (prior !== undefined) add('wave_stack_unsupported'", "if (false) add('wave_stack_unsupported'", ['shared_branch_or_worktree_is_a_stack']],
  ['unsafe-paths-accepted', "const hasDots = (p) => p.split('/').some((s) => s === '' || s === '.' || s === '..');", 'const hasDots = () => false;', ['unsafe_paths_and_closed_schema']],
  ['binding-digest-unchecked', "if (lines[0].digest !== digest) return { ok: false, reason: 'wave_digest_mismatch' };", '', ['binding_digest_mismatch_after_ticket_added', 'binding_line_rules']],
  ['start-not-verified', "if (!sc.ok) return { ok: false, reason: 'start_check_failed:' + sc.errors.map((x) => x.code).join(',') };", '', ['binding_line_rules']],
  ['unlisted-plan-ignored', 'const ok = Object.values(tickets).every((x) => x.ok) && claimed.length === 0;', 'const ok = Object.values(tickets).every((x) => x.ok);', ['unlisted_plan_claiming_the_wave_is_refused']],
  ['complete-with-failed-ticket', "states.every((s) => s === 'ship_ready' || s === 'merged')", "states.some((s) => s === 'ship_ready' || s === 'merged')", ['verdict_is_truthful']],
  ['unverified-ship-ready-trusted', "if (shipReady === 'unverified') return withLive({ state: 'corrupt', reason: 'ship_ready_unverified' });", '', ['ticket_state_from_status']],
  ['failure-hidden', "if (failed) return withLive({ state: 'failed', reason: failed });", '', ['ticket_state_from_status']],
  ['owner-code-stepped', "const ownerStop = codes.some((c) => ownerJudgment(c) && !(c === 'security_reapproval' && latchAsked)) ||", "const ownerStop = false ||", ['ticket_state_from_status']], // ASTF-216 (E5; E2 carves out a path-only reapproval latch)
  ['owner-stop-after-deviation-shortcut', "if (!ownerStop && asked.size &&", "if (asked.size &&", ['ticket_state_from_status']], // ASTF-216 (E5)
  ['owner-stop-after-unit-shortcut', "if (!ownerStop && status.judgments.some((j) => j?.code === 'node_failed')", "if (status.judgments.some((j) => j?.code === 'node_failed')", ['ticket_state_from_status']], // ASTF-216 (E5)
  ['security-refusal-factory', "(code.startsWith('security_') && !FACTORY_SECURITY.has(code))", 'false', ['ticket_state_from_status']], // ASTF-216 (E5)
  ['idle-entry-blocks-launch', "const others = entries.filter((e) => e.id !== id && isRunning(e.id));", "const others = entries.filter((e) => e.id !== id);", ['reservations']],
  ['launch-ignores-capacity', "if (others.length + 1 > slots) return 'held_slot';", '', ['reservations']],
  ['launch-ignores-owns', "return others.some((e) => ownsOf(id).some((a) => ownsOf(e.id).some((b) => ownsOverlap(a, b)))) ? 'held_reservation' : null;", 'return null;', ['reservations']],
  ['launch-without-entry', "if (!entries.some((e) => e.id === id)) return 'held_slot';\n  const others", "  const others", ['reservations']],
  ['grant-ignores-capacity', "if (entries.length >= slots) return 'held_slot';", '', ['reservations']],
  ['grant-ignores-idle-owns', "return entries.some((e) => ownsOf(id).some((a) => ownsOf(e.id).some((b) => ownsOverlap(a, b)))) ? 'held_reservation' : null;\n}", "return null;\n}", ['reservations']],
  ['unknown-drops-entry', "(running || unknown || executing);", "(running || executing);", ['reservations']],
  ['unknown-forgets-running', ": unknown ? (prior.get(id)?.running === true) : false;", ": false;", ['reservations']],
  ['no-adoption', "for (const n of nodes) if (!prior.has(n.id) && facts(n.id).running) out.push({ id: n.id, running: true });", '', ['reservations']],
  ['no-overflow-trim', "for (let i = out.length - 1; out.length > slots && i >= 0; i--) if (!out[i].running && !out[i].unknown) out.splice(i, 1);", '', ['reservations']],
  ['trim-unknown', "if (!out[i].running && !out[i].unknown) out.splice(i, 1);", "if (!out[i].running) out.splice(i, 1);", ['reservations']],
  ['trim-running', "if (!out[i].running && !out[i].unknown) out.splice(i, 1);", "if (!out[i].unknown) out.splice(i, 1);", ['reservations']],
  ['released-at-ship-ready', "const executing = !n.shipped && ((n.state === 'ship_ready' && publishing) ||", "const executing = !n.shipped && ((false) ||", ['reservations']],
  ['shipped-ignored', "const executing = !n.shipped && (", "const executing = (", ['reservations']],
  ['stranded-entry', "(n.state === 'pending' && (inFlight || (ready.has(e.id) && dispatchedOps(ops))))", "(n.state === 'pending' && (inFlight || dispatchedOps(ops)))", ['reservations']],
  ['gated-intent-kept', "const inFlight = ops.some((o) => o.state !== 'recorded' && (o.pid || ready.has(id)));", "const inFlight = ops.some((o) => o.state !== 'recorded');", ['reservations']],
  ['dead-group-runs', "!o.silent && groupAlive(o));\n    const unknown", "!o.silent);\n    const unknown", ['reservations']],
  ['owns-by-equality', "return x.slice(0, n).every((s, i) => s === y[i]);", 'return x.length === y.length && x.every((s, i) => s === y[i]);', ['reservations']],
  ['owns-case-sensitive', ".toUpperCase().toLowerCase().split('/')", ".split('/')", ['reservations']],
  ['owns-unnormalized', "String(p).normalize('NFD').toUpperCase()", "String(p).toUpperCase()", ['reservations']],
  ['occupied-ignored', "const busy = nodes.filter((n) => n.state === 'running' || occupied.includes(n.id));", "const busy = nodes.filter((n) => n.state === 'running');", ['reservations']],
  ['stepped-ticket-readmitted', 'const ready = evaluateReadiness(rawNodes).ready.filter((id) => !out.has(id));', 'const ready = evaluateReadiness(rawNodes).ready;', ['reservations']],
  ['stale-work-is-live', "const live = recorded && workAlive !== false;", 'const live = recorded;', ['ticket_state_from_status']],
  ['live-sibling-hidden', "const withLive = (r) => (live ? { ...r, work_live: true } : r);", 'const withLive = (r) => r;', ['ticket_state_from_status']],
  ['heavy-slots-ignored', "if (n.class === 'heavy' && heavyBusy >= slots)", 'if (false)', ['heavy_slots_and_reservations', 'priority_orders_admission']],
  ['reservation-ignored', 'if (n.owns.some((o) => owned.some((p) => ownsOverlap(o, p))))', 'if (false)', ['heavy_slots_and_reservations', 'reservations']],
];

// a mutant whose only killer cannot run on this platform is not applicable here (root-name-trimmed: no trailing-space names on Windows)
const NOT_HERE = new Set(process.platform === 'win32' ? ['root-name-trimmed'] : []);
for (const [name, from, to, killers] of MUTANTS.filter(([n]) => !NOT_HERE.has(n))) {
  mutationTest(`wave mutant ${name} is killed by an assertion`, async () => {
    const { mod, cleanup } = await importMutant(SRC, from, to, name); // a private temp dir, never scripts/ (ASTF-186)
    try {
      const killed = [];
      for (const k of killers) {
        delete globalThis.__w1;
        try { S[k](mod); } catch (e) { assert.equal(e?.name, 'AssertionError', `${name}: ${k} died by a non-assertion ${e?.stack ?? e}`); killed.push(k); }
      }
      delete globalThis.__w1;
      assert.ok(killed.length > 0, `mutant ${name} survived: no scenario of ${killers.join(', ')} failed`);
    } finally { cleanup(); }
  });
}

test('wave: readTicket reads the engine status through the CLI only (fake engine; ship-ready needs the engine GATE line)', () => {
  const w = waveRepo([{ key: 'T1' }]);
  try {
    const t = w.tickets[0];
    const dir = join(t.worktree, '.git', 'ai-skills', 'ship-ticket');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'T1.state.json'), '{}');
    const status = { schema: 'ship-ticket-engine-status-v1', ticket: 'T1', run_id: t.run_id, nodes: { a: { state: 'done' } }, repairs: [], judgments: [], authority_untrusted: [] };
    const fake = join(w.root, 'fake-engine.mjs');
    writeFileSync(fake, `process.stdout.write(${JSON.stringify(JSON.stringify(status))}); // argv: ${'$'}{process.argv.slice(2).join(' ')}\n`);
    const planPath = join(t.worktree, t.plan);
    const cand = 'cand-1';
    writeFileSync(planPath, readFileSync(planPath, 'utf8').replace(E, `${JSON.stringify({ event: 'SHIP_READY', run_id: t.run_id, candidate_id: cand })}\n${E}`));
    assert.deepEqual(pick(real.readTicket(t, { engineCli: fake })), { state: 'corrupt', reason: 'ship_ready_unverified' }, 'a RUN-STATE SHIP_READY without an engine GATE line is never trusted');
    writeFileSync(join(dir, 'T1.engine.jsonl'), JSON.stringify({ event: 'GATE', gate: 'ship-ready', ok: true, run_id: t.run_id, candidate_id: cand }) + '\n');
    assert.deepEqual(pick(real.readTicket(t, { engineCli: fake })), { state: 'ship_ready', reason: 'ship_ready' });
    writeFileSync(join(w.root, 'bad.mjs'), 'process.exit(3)');
    assert.deepEqual(pick(real.readTicket(t, { engineCli: join(w.root, 'bad.mjs') })), { state: 'corrupt', reason: 'status_engine_status_failed' });
    writeFileSync(join(w.root, 'junk.mjs'), 'process.stdout.write("not json")');
    assert.deepEqual(pick(real.readTicket(t, { engineCli: join(w.root, 'junk.mjs') })), { state: 'corrupt', reason: 'status_unreadable' });
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});
const pick = ({ state, reason }) => ({ state, reason });

test('PR-2 (wave.mjs:401): a wave ticket node is never ticket-wide heavy; heavy is per operation (host-admit run)', async () => {
  const w = await import('./wave.mjs');
  assert.equal(typeof w.waveNodes, 'function');
  const m = { tickets: [{ key: 'T1', deps: [], dep_mode: 'merged' }, { key: 'T2', deps: ['T1'], dep_mode: 'merged', priority: 2, owns: ['x'] }] };
  const nodes = w.waveNodes(m, { T1: { state: 'pending' }, T2: { state: 'pending' } });
  assert.deepEqual(nodes.map(n => n.class), ['light', 'light']);
  assert.deepEqual(nodes.map(n => [n.id, n.priority, n.owns]), [['T1', 0, []], ['T2', 2, ['x']]]);
});

// ---- ASTF-142: one approved batch graph; waves are presentation labels, never execution barriers ------------------------------
const decisionStates = (r) => Object.fromEntries(Object.entries(r.decisions).map(([k, v]) => [k, v.state]));
function batchRepo() { // one repository, one worktree per ticket (shared objects), branches off main
  const root = mkdtempSync(join(tmpdir(), 'wave-astf142-'));
  const main = join(root, 'main');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 't'); git(main, 'config', 'user.email', 't@t'); // shared by every worktree: merges/reverts need no ambient identity
  writeFileSync(join(main, 'base.txt'), 'base\n');
  git(main, 'add', '-A');
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
  const ticket = (key, over = {}) => { const t = tk(key, { worktree: join(root, key), ...over }); git(main, 'worktree', 'add', '-q', '-b', t.branch, t.worktree, 'main'); return t; };
  const commit = (t, file) => { writeFileSync(join(t.worktree, file), `${t.key}\n`); git(t.worktree, 'add', '-A'); git(t.worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', t.key); };
  return { root, main, ticket, commit };
}

test('ASTF-142: two planning waves, A slow, B (wave 2) depends on C (wave 1): only the real prerequisite delays B', () => {
  const r = batchRepo();
  try {
    const A = r.ticket('A', { wave: 'W1' }), C = r.ticket('C', { wave: 'W1' }), B = r.ticket('B', { wave: 'W2', deps: ['C'] });
    const m = manifest([A, C, B], { wave_id: 'BATCH-1' });
    assert.deepEqual(real.validateManifest(m), { ok: true, problems: [] }, 'one batch manifest carries both planning waves as labels');
    assert.deepEqual({ ...real.waveLabels(m) }, { W1: ['A', 'C'], W2: ['B'] });
    const run = (st) => real.evaluateReadiness(real.waveNodes(m, st));
    // C still running: B waits for C (a real prerequisite), never for A or for wave 1 as a whole
    const NS = { state: 'pending', reason: 'not_started' };
    assert.deepEqual(decisionStates(run({ A: { state: 'running' }, C: { state: 'running' }, B: NS })), { A: 'running', C: 'running', B: 'blocked_dep' });
    // C SHIP_READY and committed, B even stacked on C's head: no merge, so no dependency holds (PO 2026-12-03)
    r.commit(C, 'c.txt');
    git(B.worktree, 'merge', '-q', '--ff-only', C.branch);
    const cHead = git(C.worktree, 'rev-parse', 'HEAD').trim();
    assert.deepEqual(run({ A: { state: 'running' }, C: { state: 'ship_ready', head: cHead }, B: NS }).decisions.B,
      { state: 'blocked_dep', reason: 'dep_not_satisfied', blockers: [{ id: 'C', state: 'ship_ready' }] });
    // C merged into the base; B not yet rebased onto the merge result: not stacked, and told why
    git(B.worktree, 'reset', '-q', '--hard', 'main');
    git(r.main, 'merge', '-q', '--no-ff', '--no-edit', C.branch);
    const st = { A: { state: 'running' }, C: { state: 'merged', head: cHead, merge: git(r.main, 'rev-parse', 'HEAD').trim() }, B: NS };
    assert.deepEqual(run(st).decisions.B, { state: 'blocked_dep', reason: 'dep_not_stacked', blockers: [{ id: 'C', state: 'merged', reason: 'dep_not_stacked' }] });
    // B rebased onto the merged base: B starts while A (wave 1, slow) is still running
    git(B.worktree, 'merge', '-q', '--ff-only', 'main');
    assert.deepEqual(decisionStates(run(st)), { A: 'running', C: 'merged', B: 'ready' });
    assert.deepEqual(run(st).ready, ['B']);
    // C's worktree removed after the merge: the merge result is read from B's own history; B stays ready
    git(r.main, 'worktree', 'remove', '--force', C.worktree);
    assert.equal(run(st).decisions.B.state, 'ready', 'a removed dependency worktree does not stall a rebased dependent');
    // ...and a STARTED B (its base pinned at init) is never re-gated, even when its base check would now fail
    git(B.worktree, 'reset', '-q', '--hard', 'main~1');
    assert.equal(run(st).decisions.B.reason, 'dep_not_stacked');
    assert.equal(run({ ...st, B: { state: 'pending', reason: 'resumable' } }).decisions.B.state, 'ready');
    // merged with no recorded merge result proves nothing
    assert.equal(run({ ...st, C: { state: 'merged' } }).decisions.B.reason, 'dep_not_stacked');
  } finally { rmSync(r.root, { recursive: true, force: true }); }
});

test('ASTF-142: two manifests of one batch: a cross-manifest edge is diagnosed; the one batch manifest validates edges across waves', () => {
  const A = tk('A', { wave: 'W1' }), C = tk('C', { wave: 'W1' }), B = tk('B', { wave: 'W2', deps: ['C'] });
  // split per planning wave, the second manifest names a dependency it does not hold: refused with the batch diagnosis
  const second = real.validateManifest(manifest([B], { wave_id: 'W2' }));
  assert.equal(second.ok, false);
  assert.deepEqual(second.problems.map((p) => [p.code, p.ticket]), [['wave_dep_unknown', 'B']]);
  assert.match(second.problems[0].detail, /not a ticket of this approved batch/);
  assert.equal(real.validateManifest(manifest([A, C], { wave_id: 'W1' })).ok, true);
  // the same tickets as one batch: valid; a missing dependency and a cycle across the wave labels are diagnosed
  assert.equal(real.validateManifest(manifest([A, C, B], { wave_id: 'BATCH-1' })).ok, true);
  assert.deepEqual(codesOf(manifest([A, C, { ...B, deps: ['C', 'GHOST'] }])), ['wave_dep_unknown']);
  const cyc = real.validateManifest(manifest([A, { ...C, deps: ['B'] }, B]));
  assert.deepEqual(cyc.problems.map((p) => p.code), ['wave_cycle']);
  assert.match(cyc.problems[0].detail, /C -> B -> C|B -> C -> B/);
  // a label is a safe id, nothing more
  assert.deepEqual(codesOf(manifest([{ ...A, wave: '../W1' }])), ['wave_label_invalid']);
  assert.deepEqual(codesOf(manifest([{ ...A, wave: 7 }])), ['wave_schema_invalid']);
  // labels never change readiness: relabelling every ticket gives the same decisions
  const st = { A: { state: 'running' }, C: { state: 'merged' }, B: { state: 'pending' } };
  const none = () => [];
  const labelled = real.evaluateReadiness(real.waveNodes(manifest([A, C, B]), st, { stacked: none }));
  const flat = real.evaluateReadiness(real.waveNodes(manifest([A, C, B].map(({ wave: _w, ...t }) => t)), st, { stacked: none }));
  assert.deepEqual(labelled, flat);
  assert.deepEqual(labelled.ready, ['B']);
  // any safe id is a label, prototype names included
  assert.equal(JSON.stringify(real.waveLabels(manifest([{ ...A, wave: 'constructor' }, { ...C, wave: '__proto__' }]))), '{"constructor":["A"],"__proto__":["C"]}');
});


test('ASTF-142: an ownership conflict across wave labels holds only the conflicting ticket; repeated rounds are idempotent', () => {
  // built from one labelled batch manifest: A (W1) runs and owns src/x; B (W2) owns src/x too; D (W2) is independent
  const m = manifest([tk('A', { wave: 'W1', owns: ['src/x'] }), tk('B', { wave: 'W2', owns: ['src/x'] }), tk('D', { wave: 'W2', owns: ['src/y'] })]);
  assert.equal(real.validateManifest(m).ok, true);
  const nodes = (st) => real.waveNodes(m, st, { stacked: () => [] });
  const NS = { state: 'pending', reason: 'not_started' };
  const r1 = real.planAdmissions(nodes({ A: { state: 'running' }, B: NS, D: NS }), { capacity: { heavy: 2 } });
  assert.deepEqual(r1.admit, ['D'], 'the unaffected ticket progresses');
  assert.deepEqual(r1.held, [{ id: 'B', reason: 'held_reservation' }]);
  const r2 = real.planAdmissions(nodes({ A: { state: 'running' }, B: NS, D: NS }), { capacity: { heavy: 2 }, skips: r1.skips }); // a restarted round
  assert.deepEqual([r2.admit, r2.held], [r1.admit, r1.held]);
  assert.deepEqual(real.planAdmissions(nodes({ A: { state: 'ship_ready' }, B: NS, D: { state: 'running' } }), { capacity: { heavy: 2 } }).admit, ['B'], 'released once the owner of src/x is done');
});

test('ASTF-142: a dependent stacked on its dependency carries that plan file: verify still binds the batch (no unlisted claim)', () => {
  const w = waveRepo([{ key: 'T1' }, { key: 'T2', deps: ['T1'] }]);
  try {
    const [t1, t2] = w.tickets;
    writeFileSync(join(t2.worktree, t1.plan), readFileSync(join(t1.worktree, t1.plan), 'utf8')); // the inherited, committed copy
    git(t2.worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
    git(t2.worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'stack T1');
    const v = cli('verify', '--wave', w.manifestPath);
    assert.equal(v.code, 0, v.out + v.err);
    assert.deepEqual(v.json.unlisted, []);
    // a rebase also brings in a non-dependency's plan: a copy is classified by ITS ticket's own binding, wherever it sits
    writeFileSync(join(t1.worktree, t2.plan), readFileSync(join(t2.worktree, t2.plan), 'utf8'));
    assert.equal(cli('verify', '--wave', w.manifestPath).code, 0, 'T1 carrying T2\'s bound plan is a copy, not a claim');
    rmSync(join(t1.worktree, t2.plan));
    // another run claiming the wave at T1's path is no copy of T1's plan: refused
    const other = tk('OTHER', { worktree: t2.worktree });
    writeFileSync(join(t2.worktree, t1.plan), planFor(other, `wave: W-A ${w.digest}`));
    assert.equal(cli('verify', '--wave', w.manifestPath).json.code, 'wave_unapproved');
    writeFileSync(join(t2.worktree, t1.plan), readFileSync(join(t1.worktree, t1.plan), 'utf8'));
    // a plan at a path NO ticket lists still claims the wave and is refused
    writeFileSync(join(t2.worktree, '.specs/plans/T9.md'), readFileSync(join(t1.worktree, t1.plan), 'utf8'));
    assert.equal(cli('verify', '--wave', w.manifestPath).json.code, 'wave_unapproved');
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test('ASTF-142: the stacking check reads the dependent\'s declared branch, the journal\'s recorded merge result, and ignores ambient GIT_* variables', () => {
  const r = batchRepo();
  const saved = process.env.GIT_DIR;
  try {
    const C = r.ticket('C'), B = r.ticket('B', { deps: ['C'] });
    r.commit(C, 'c.txt');
    git(r.main, 'merge', '-q', '--no-ff', '--no-edit', C.branch);
    const merge1 = git(r.main, 'rev-parse', 'HEAD').trim();
    const m = manifest([C, B]);
    const NS = { state: 'pending', reason: 'not_started' };
    const dec = (st) => real.evaluateReadiness(real.waveNodes(m, st)).decisions.B;
    const merged = (sha) => ({ C: { state: 'merged', merge: sha }, B: NS });
    // B's worktree switched to another branch that holds the merge: B's declared branch still lacks it
    git(B.worktree, 'checkout', '-q', '-b', 'other', 'main');
    assert.equal(dec(merged(merge1)).reason, 'dep_not_stacked');
    git(B.worktree, 'checkout', '-q', B.branch);
    git(B.worktree, 'merge', '-q', '--ff-only', 'main');
    assert.equal(dec(merged(merge1)).state, 'ready');
    // the recorded merge result decides: the base moving on does not matter, a recorded merge B lacks does
    r.commit({ ...C, worktree: r.main, key: 'X' }, 'x.txt');
    assert.equal(dec(merged(merge1)).state, 'ready');
    assert.equal(dec(merged(git(r.main, 'rev-parse', 'HEAD').trim())).reason, 'dep_not_stacked');
    // an ambient GIT_DIR pointing elsewhere is not followed
    process.env.GIT_DIR = join(r.root, 'nowhere');
    assert.equal(dec(merged(merge1)).state, 'ready');
  } finally { if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved; rmSync(r.root, { recursive: true, force: true }); }
});


test('ASTF-142: squash merges and later base commits: every configuration has an action that makes the dependent ready', () => {
  const r = batchRepo();
  try {
    const commitAll = (wt, m) => { git(wt, 'add', '-A'); git(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', m); };
    const log = (wt, line) => { const p = join(wt, 'session-log.md'); let t = ''; try { t = readFileSync(p, 'utf8'); } catch { /* new */ } writeFileSync(p, t + line + '\n'); };
    log(r.main, '# log'); commitAll(r.main, 'log');
    const C = r.ticket('C'), B = r.ticket('B', { deps: ['C'] }), S = r.ticket('S', { deps: ['C'] });
    log(C.worktree, 'C shipped'); r.commit(C, 'c.txt');
    const cHead = git(C.worktree, 'rev-parse', 'HEAD').trim();
    git(r.main, 'merge', '-q', '--squash', C.branch); commitAll(r.main, 'squash C');
    const squash = git(r.main, 'rev-parse', 'HEAD').trim();
    log(r.main, 'X shipped'); commitAll(r.main, 'X'); // a later commit touching the dependency's file
    const NS = { state: 'pending', reason: 'not_started' };
    const dec = (m, st, k) => real.evaluateReadiness(real.waveNodes(m, st)).decisions[k];
    // merged by the supervisor (merge_commit_sha recorded): B rebased onto the current base is ready; on the pre-merge base it waits
    const merged = { state: 'merged', head: cHead, merge: squash };
    git(B.worktree, 'reset', '-q', '--hard', 'main');
    assert.equal(dec(manifest([C, B]), { C: merged, B: NS }, 'B').state, 'ready', 'later base commits do not matter');
    git(B.worktree, 'reset', '-q', '--hard', 'main~2');
    assert.equal(dec(manifest([C, B]), { C: merged, B: NS }, 'B').reason, 'dep_not_stacked', 'a stale pre-merge base waits');
    // stacked on C's PR head but not rebased onto the merged base: still waits (the merge result is the evidence)
    git(B.worktree, 'merge', '-q', '--no-edit', C.branch);
    assert.equal(dec(manifest([C, B]), { C: merged, B: NS }, 'B').reason, 'dep_not_stacked');
    // squash-merged by the owner outside the supervisor while the journal still records C SHIPPED, awaiting the owner's merge
    // (reads ship_ready): S waits even on the new base, since only a RECORDED merge satisfies a code dependency (the supervisor
    // observing an owner's merge is ASTF-157); once recorded, S on the current base is ready
    git(S.worktree, 'reset', '-q', '--hard', 'main');
    assert.equal(dec(manifest([C, S]), { C: { state: 'ship_ready', head: cHead }, S: NS }, 'S').reason, 'dep_not_satisfied');
    assert.equal(dec(manifest([C, S]), { C: merged, S: NS }, 'S').state, 'ready');
  } finally { rmSync(r.root, { recursive: true, force: true }); }
});

test('ASTF-189: engine-state placement and the pinned runtime store are resolved from the ticket directory alone; an ambient GIT_DIR never redirects them', async () => {
  const { durablePaths, legacyPaths } = await import('./lib/run-placement.mjs');
  const { runtimeRoot } = await import('./engine-runtime.mjs');
  const { commonGitDir } = await import('./engine-io.mjs');
  const r = batchRepo(), other = mkdtempSync(join(tmpdir(), 'wave-astf189-other-'));
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_COMMON_DIR: process.env.GIT_COMMON_DIR };
  try {
    const A = r.ticket('A');
    git(other, 'init', '-q');
    const before = [durablePaths(A.worktree, 'A').dir, legacyPaths(A.worktree, 'A').dir, runtimeRoot(A.worktree), commonGitDir(A.worktree)];
    process.env.GIT_DIR = join(other, '.git'); process.env.GIT_COMMON_DIR = join(other, '.git');
    assert.deepEqual([durablePaths(A.worktree, 'A').dir, legacyPaths(A.worktree, 'A').dir, runtimeRoot(A.worktree), commonGitDir(A.worktree)], before, 'engine state, the pinned runtime store and the archive/succession common dir');
    assert.ok(!before.some((d) => d.includes(other)), JSON.stringify(before));
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(r.root, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true });
  }
});

for (const kind of ['fifo', 'symlink']) {
  test(`ASTF-145: a ${kind} as a listed ticket's plan never blocks verify; only that ticket is unbound, the manifest still verifies (BRD 7.5, 17.9)`, { skip: process.platform === 'win32', timeout: 120000 }, () => {
    const w = waveRepo([{ key: 'A' }, { key: 'B' }]);
    try {
      const [a] = w.tickets, planA = join(a.worktree, a.plan), text = readFileSync(planA, 'utf8');
      rmSync(planA);
      if (kind === 'fifo') assert.equal(spawnSync('mkfifo', [planA]).status, 0);
      else { writeFileSync(join(w.root, 'elsewhere.md'), text); symlinkSync(join(w.root, 'elsewhere.md'), planA); }
      const src = `import('${pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'wave.mjs'))}').then((m) => process.stdout.write(JSON.stringify(m.verifyWave(${JSON.stringify(w.manifestPath)}))))`;
      const r = spawnSync(process.execPath, ['-e', src], { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' });
      assert.notEqual(r.error?.code, 'ETIMEDOUT', 'verify returned: a FIFO plan did not block it');
      const v = JSON.parse(r.stdout);
      assert.deepEqual([v.code, v.unlisted, v.tickets.A.reason, v.tickets.B.ok], ['wave_unapproved', [], 'plan_unreadable', true]);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });
}

test('ASTF-145: a FIFO among the unlisted plan files fails closed without blocking', { skip: process.platform === 'win32', timeout: 120000 }, () => {
  const w = waveRepo([{ key: 'A' }]);
  try {
    const dir = dirname(join(w.tickets[0].worktree, w.tickets[0].plan));
    assert.equal(spawnSync('mkfifo', [join(dir, 'X.md')]).status, 0);
    const src = `import('${pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'wave.mjs'))}').then((m) => process.stdout.write(JSON.stringify(m.verifyWave(${JSON.stringify(w.manifestPath)}))))`;
    const r = spawnSync(process.execPath, ['-e', src], { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' });
    assert.notEqual(r.error?.code, 'ETIMEDOUT');
    const v = JSON.parse(r.stdout);
    assert.deepEqual([v.ok, v.code, v.problems[0]?.code], [false, 'wave_unapproved', 'plan_unreadable']);
    assert.equal(v.unlisted.length, 1, 'an unreadable file that may claim the wave stops the whole wave: manifest authority, not ticket eligibility');
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test('ASTF-145: a manifest reached through a symlink still verifies (the owner\'s own file)', { skip: process.platform === 'win32' }, () => {
  const w = waveRepo([{ key: 'A' }]);
  try {
    const link = join(w.root, 'alias'); mkdirSync(link);
    symlinkSync(w.manifestPath, join(link, basename(w.manifestPath)));
    assert.equal(real.verifyWave(join(link, basename(w.manifestPath))).ok, true);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test('ASTF-152: a single task is a batch of one: singleManifest is a valid one-ticket manifest bound by the same plan line as any wave', () => {
  const r = real.singleManifest({ ticket: 'T-1', runId: 'run-1', worktree: '/w/t1', branch: 'feat/T-1-a', dag: '.specs/plans/T-1.dag.json', routes: [{ provider: 'codex', model: 'codex-strong-5' }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  const parsed = real.parseManifest(r.text);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.problems));
  assert.deepEqual([parsed.manifest.tickets.length, parsed.manifest.heavy_slots, parsed.manifest.publication, parsed.manifest.wave_id], [1, 1, 'pull_request', 'T-1-run-1']);
  assert.equal(r.file, 'T-1-run-1.wave.json');
  assert.equal(r.wave_line, `wave: T-1-run-1 ${parsed.digest}`);
  assert.deepEqual(real.waveLines(`# plan\n${r.wave_line}\n`).lines, [{ wave_id: 'T-1-run-1', digest: parsed.digest }], 'the plan line is the one the binding check reads');
  assert.equal(real.singleManifest({ ticket: 'T-1', runId: 'run-1', worktree: 'relative/path', branch: 'feat/T-1-a', routes: [] }).ok, false, 'the same validation as any manifest');
});

test('initial Automatic Merge binds an explicit environment in single and batch manifests', () => {
  const repo = mkdtempSync(join(tmpdir(), 'wave-environment-'));
  try {
    writeFileSync(join(repo, 'dag.json'), JSON.stringify({ config: { base: 'origin/main' }, nodes: [] }));
    const one = (...flags) => spawnSync(process.execPath, [join(HERE, 'wave.mjs'), 'one', '--ticket', 'T-1',
      '--run-id', 'run-1', '--repo', repo, '--branch', 'feat/a', '--dag', 'dag.json', ...flags], { encoding: 'utf8', timeout: 60000 });
    const scoped = one('--merge', 'automatic', '--environment', 'staging');
    assert.equal(scoped.status, 0, scoped.stdout + scoped.stderr);
    const parsed = JSON.parse(scoped.stdout);
    assert.equal(JSON.parse(parsed.text).authorized_environment, 'staging');
    assert.equal(parsed.wave_line, `wave: ${parsed.wave_id} ${real.manifestDigest(parsed.text)}`);
    const unrestricted = one('--merge', 'automatic');
    assert.equal(unrestricted.status, 0, unrestricted.stdout + unrestricted.stderr);
    assert.equal(JSON.parse(JSON.parse(unrestricted.stdout).text).authorized_environment, undefined);
    assert.notEqual(JSON.parse(unrestricted.stdout).digest, parsed.digest);
    const manual = one();
    assert.equal(manual.status, 0, manual.stdout + manual.stderr);
    assert.equal(real.mergeStrategyOf(JSON.parse(JSON.parse(manual.stdout).text)), 'owner');
    assert.equal(one('--environment', 'staging').status, 2, 'default Manual cannot carry automatic merge scope');

    const batch = manifest(undefined, { merge_strategy: 'automatic', publication: 'pull_request', authorized_environment: 'staging' });
    const trigger = environment => real.parseManifest(JSON.stringify({ ...batch, deployment: [{ environment, workflow: 'deploy.yml' }] }));
    assert.equal(trigger('staging').ok, true);
    assert.equal(trigger('production').ok, false, 'a trigger may not widen the supplied merge environment');
    const result = real.parseManifest(JSON.stringify(batch));
    assert.equal(result.ok, true, JSON.stringify(result.problems));
    assert.equal(result.manifest.authorized_environment, 'staging');
    for (const env of ['', ' staging', 'staging\nproduction', null]) {
      assert.equal(real.parseManifest(JSON.stringify({ ...batch, authorized_environment: env })).ok, false);
    }
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('ASTF-185: the one-ticket manifest declares what the plan\'s DAG nodes declare exclusive, so two single-ticket runs exclude each other', () => {
  const repo = mkdtempSync(join(tmpdir(), 'wave-one-'));
  try {
    writeFileSync(join(repo, 'dag.json'), JSON.stringify({ config: {}, nodes: [{ id: 'a', resources: ['db:integration', 'port:3000'] }, { id: 'b', resources: ['db:integration'] }, { id: 'c', resources: ['cache:@acme/ui'] }] }));
    const r = spawnSync(process.execPath, [join(HERE, 'wave.mjs'), 'one', '--ticket', 'T-1', '--run-id', 'run-1', '--repo', repo, '--branch', 'feat/T-1-a', '--dag', 'dag.json', '--publication', 'none'], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(JSON.parse(r.stdout).text).tickets[0].resources, ['cache:_acme/ui', 'db:integration', 'port:3000']);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ASTF-139 (BRD 4.4, 5.7): the supervised path verifies every ticket's START through the existing brief.mjs start-check, so the planning
// debate evidence is checked once, at wave verification, and a placeholder cannot stand in for it; only an explicit low + STANDARD plan skips it.
test('wave binding: a post-cutoff plan needs verified debate evidence unless it records explicit low + STANDARD', () => {
  const t = tk('T1'), d = `sha256:${'a'.repeat(64)}`;
  const rec = (sev, cx) => `risk-floor: floor=STANDARD; classes=none; claimed=${sev}; ai=${sev}; final=${sev}; paths=1; matched=0; base=${'a'.repeat(12)}; head=planned; declaration=none\n${cx ? `classification: complexity=${cx}\n` : ''}`;
  const reason = (head, over = {}) => real.checkPlanBinding(planFor(t, `wave: W-A ${d}\n${head}`, { approved_at: '2026-12-01T10:00:00Z', ...over }), { waveId: 'W-A', digest: d, runId: t.run_id }).reason;
  assert.equal(reason(rec('STANDARD', 'low')), null, 'explicit low + STANDARD: no planning debate');
  for (const head of ['', rec('STANDARD', 'medium'), rec('STANDARD', null), rec('ELEVATED', 'low')]) assert.match(reason(head), /^start_check_failed:.*debate_policy_missing/, head);
  assert.match(reason(`debate_policy: 2\n${rec('ELEVATED', 'high')}`, { debate_attestation_sha256: `sha256:${'b'.repeat(64)}` }), /^start_check_failed:.*debate_/, 'a placeholder attestation hash is refused, not trusted');
});

test('ASTF-147: a FIFO at the manifest path never blocks runtime selection, verify or status (BRD 17.9); the engine names its refusal code on stdout', { skip: process.platform === 'win32', timeout: 120000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-fifo-'));
  try {
    const fifo = join(dir, 'W-F.wave.json');
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
    const here = dirname(fileURLToPath(import.meta.url));
    const src = `const w = await import('${pathToFileURL(join(here, 'wave.mjs'))}'); const e = await import('${pathToFileURL(join(here, 'engine-runtime.mjs'))}');
      process.stdout.write(JSON.stringify({ choice: e.waveRuntimeChoice(${JSON.stringify(fifo)}, import.meta.url, { rebuild: false }), verify: w.verifyWave(${JSON.stringify(fifo)}).code }));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' });
    assert.notEqual(r.error?.code, 'ETIMEDOUT', 'a FIFO manifest hung the read');
    assert.deepEqual(JSON.parse(r.stdout), { choice: null, verify: 'wave_manifest_unreadable' });
    // the engine's own refusal is coded on stdout (the one stream the supervisor's launcher keeps), stderr unchanged
    const e = spawnSync(process.execPath, [join(here, 'run-engine.mjs'), 'status', '--repo', dir, '--ticket', 'T-1', '--run-id', 'r'], { encoding: 'utf8', timeout: 60000 });
    assert.equal(e.status, 1);
    assert.match(e.stderr, /^run-engine: /);
    assert.deepEqual([JSON.parse(e.stdout).error, JSON.parse(e.stdout).code], [true, 'not_a_repo'], 'the code the supervisor classifies a no-effect refusal by');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ASTF-161: tracker_sync false is digest-bound, only for a source with no item, and absent by default', () => {
  const base = { runId: 'run-1', worktree: '/w/t1', branch: 'feat/a', routes: [] };
  const plain = real.singleManifest({ ...base, ticket: 'md-export' });
  assert.ok(plain.ok && !plain.text.includes('tracker_sync') && plain.tracker_note === undefined, 'a default manifest keeps its bytes');
  const off = real.singleManifest({ ...base, ticket: 'md-export', trackerSync: false });
  assert.ok(off.ok, JSON.stringify(off.problems));
  assert.equal(JSON.parse(off.text).tickets[0].tracker_sync, false);
  assert.notEqual(off.digest, plain.digest, 'the approval binds the choice');
  assert.match(off.tracker_note, /^No tracker item is closed for md-export/);
  assert.ok(real.singleManifest({ ...base, ticket: 'req-0a1b2c3d4e', trackerSync: false }).ok);
  for (const ticket of ['ABC-12', '1234', 'gh-7']) {
    const r = real.singleManifest({ ...base, ticket, trackerSync: false });
    assert.deepEqual([r.ok, r.problems?.map((p) => p.code)], [false, ['wave_tracker_sync_invalid']], `${ticket} has an item that must be closed`);
  }
});

test('ASTF-161: `wave.mjs one --tracker-sync false` prints the key and the plan note, and refuses a bad value or a ticket that has an item', () => {
  const repo = mkdtempSync(join(tmpdir(), 'wave-one-'));
  try {
    const one = (ticket, value) => spawnSync(process.execPath, [join(HERE, 'wave.mjs'), 'one', '--ticket', ticket, '--run-id', 'run-1', '--repo', repo, '--branch', 'feat/a', '--publication', 'none', '--tracker-sync', value], { encoding: 'utf8', timeout: 60000 });
    const ok = one('md-export', 'false');
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(JSON.parse(JSON.parse(ok.stdout).text).tickets[0].tracker_sync, false);
    assert.match(JSON.parse(ok.stdout).tracker_note, /^No tracker item is closed for md-export/);
    assert.equal(one('md-export', 'no').status, 1);
    const refused = one('ABC-12', 'false');
    assert.equal(refused.status, 2, refused.stdout);
    assert.deepEqual(JSON.parse(refused.stdout).problems.map((p) => p.code), ['wave_tracker_sync_invalid']);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
