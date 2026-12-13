/**
 * PR-6b acceptance (CONSOLIDATED §7.2, §8 P3 merge-strategy negatives, G5 no-reuse negative, G6; AC1-AC4). Fake providers
 * only: the fake `gh` of merge-ops.test-helper.mjs (in process, and as the `gh` executable first on PATH for the REAL detached
 * merge children under the REAL durable launcher), a real temporary git worktree, the real wave journal. No network.
 * NOT covered here: real GitHub, a real consumer repository, a real deployment coupling.
 */
import { gateReview } from './gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, realpathSync, existsSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { coverage, publicationOf, engineFailures, prFailures, ciFailures, migrationFailures, workflowCoupling, deployCoupling, readCoupling, mergeArgv, reconcileMerge,
  runMerge, runProbe, ghRunner, verifyDeployments, deploymentOwed, nodeStateOf, INPUT_SCHEMA, RISK_LABEL_CLASSES, workflowEvents, manualOnly, requiredEnvironments, mergeStep } from './merge-ops.mjs';
import { tick, sweep, run, main as supervisorMain, deliveryOf, ENVIRONMENT_RETRIES } from './supervisor.mjs';
import { withJournal, journalPaths, opId } from './supervisor-journal.mjs';
import { makeWorld, worldDeps, opts, journal, journalFile, writeState, setClock, WAVE_ID } from './supervisor.test-helper.mjs';
import { waitFor } from './test-wait.test-helper.mjs';
import { groupAlive } from './engine-io.mjs';
import { fakeGh, installFakeGh, greenWorld, greenState, mergeCalls, calls, REPO, HEAD, BASE, MB, MERGED, X, ORIGIN } from './merge-ops.test-helper.mjs';
import { mutationTest } from './lib/mutation.test-helper.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const POSIX = process.platform !== 'win32';
const SKIP = POSIX ? false : 'process groups and the durable launcher are POSIX here';
const tmp = (t, p) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const codes = (fs) => fs.map((f) => f.code);
const STD = { profile: 'STANDARD', sensitive: [] };

// ------------------------------------------------------------------------------------------------- AC1: the one delivery choice (ASTF-154)

test('AC1 (ASTF-154): only the recorded `automatic` choice covers a ticket; classes are derived for migration order only; node states', () => {
  for (const [label, cls] of Object.entries(RISK_LABEL_CLASSES)) // an engine risk label still raises its class (for the migration order)...
    assert.deepEqual(coverage({ merge_strategy: 'automatic' }, { merge_class: STD }, { risk_labels: [label] }), { ok: true, reasons: [], classes: [cls] }, label); // ...but never a park
  assert.deepEqual(coverage({ merge_strategy: 'automatic' }, { merge_class: STD }, { risk_labels: ['ui'] }).classes, [], 'a label with no class mapping raises none');
  assert.deepEqual(coverage({ merge_strategy: 'owner', merge_scope: { tickets: 'all' } }, { merge_class: STD }, {}).reasons, ['strategy_not_automatic'], 'no scope key can turn Manual into Automatic');
  assert.equal(nodeStateOf({ merge: 'needs-owner-authority' }), 'waiting_owner');
  assert.equal(nodeStateOf({ merge: 'merged' }), 'merged');
  assert.equal(nodeStateOf({ merge: 'awaiting_owner_merge' }), 'ship_ready');
  assert.equal(nodeStateOf({ merge: 'awaiting_owner_merge', shipped: true }), 'ship_ready');
  assert.equal(nodeStateOf({ merge: 'awaiting_owner_merge', shipped: false }), 'waiting_owner', 'ASTF-143: a hand-off without SHIPPED is never counted as done');
});

test('R1 #1: the sensitive classes come from the engine\'s REAL label fields (config.riskLabels + every node\'s risk), not a made-up top-level field', async () => {
  const { earlierMigrations } = await import('./merge-ops.mjs');
  const S = { config: { riskLabels: ['payments'] }, nodes: { n1: { risk: [] }, n2: { risk: ['migration', 'tenancy'] } } }; // the engine state shape (run-engine.mjs)
  assert.deepEqual(coverage({ merge_strategy: 'automatic' }, { merge_class: STD }, S).classes, ['migrations', 'payments', 'rls']);
  // migration order: an earlier ticket that is a migration only through its engine labels is ordered ahead too (Opus MINOR 6)
  const manifest = { tickets: [{ key: 'T0' }, { key: 'T1', merge_class: STD }, { key: 'T2', merge_class: { profile: 'STANDARD', sensitive: ['migrations'] } }] };
  const states = { T0: { nodes: { a: { risk: ['schema'] } } }, T1: {}, T2: {} };
  assert.deepEqual(earlierMigrations(manifest, 'T2', (k) => states[k]), ['T0']);
});

test('R1 #2: AC4 fails closed on YAML the line scan cannot read: flow mappings, inline reusable calls, anchors/aliases, multi-doc, deploy/workflow_call keys', () => {
  const unk = (text) => workflowCoupling(text).unknown;
  assert.ok(unk('jobs:\n  deploy: {runs-on: ubuntu-latest, environment: production, steps: [{run: x}]}\n').length, 'flow mapping (the environment inside it)');
  assert.ok(unk('jobs:\n  d: { uses: org/repo/.github/workflows/deploy.yml@v1, secrets: inherit }\n').length, 'inline reusable-workflow call');
  assert.ok(unk('defaults: &d\n  runs-on: x\njobs:\n  a:\n    <<: *d\n    steps:\n      - run: x\n').length, 'anchors and aliases');
  assert.ok(unk('on: push\njobs: {}\n---\njobs:\n  a:\n    environment: prod\n').length, 'multi-document');
  assert.ok(unk('on: push\njobs:\n  deploy:\n    runs-on: x\n    steps:\n      - run: ./ship.sh\n').length, 'a deploy job without an environment (secrets-based deploy)');
  assert.ok(unk('on:\n  workflow_call:\njobs:\n  a:\n    runs-on: x\n').length, 'a reusable workflow');
  assert.ok(unk('jobs:\n  a:\n    runs-on: x\n    steps: [ { "environment": "prod" } ]\n').length, 'an environment key not at a line start');
  assert.ok(unk('jobs:\n  a:\n    ? environment\n    : production\n').length, 'a complex (?) key');
  assert.ok(unk('jobs:\n  a:\n    "environ\\x6dent": production\n').length, 'an escaped double-quoted key');
  assert.ok(unk('jobs:\n  a:\n    "us\\x65s": org/r/.github/workflows/d.yml@v1\n').length, 'an escaped uses key');
  assert.ok(unk('jobs:\n  a:\n    environment: !!str prod\n').length, 'a YAML tag');
  assert.ok(unk('%YAML 1.2\n---\njobs: x\n').length, 'a YAML directive');
  const plain = workflowCoupling('name: ci\non:\n  pull_request:\n  push:\n    branches: [main]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: echo "${{ github.sha }}"\n');
  assert.deepEqual(plain, { environments: [], unknown: [] }, 'a plain CI workflow stays readable (flow sequences of scalars, expressions)');
  assert.equal(deployCoupling({ environments: [], workflowTexts: { 'x:.github/workflows/d.yml': 'jobs:\n  deploy: {environment: production}\n' }, rules: [] }).determined, false);
  assert.match(readFileSync(join(HERE, 'merge-ops.mjs'), 'utf8'), /secrets[^\n]*without a GitHub environment[^\n]*invisible|invisible[^\n]*secrets[^\n]*without a GitHub environment/, 'the UNQUALIFIED header names the secrets-only deploy blind spot');
});

test('R1 #3/#7/#4/#8: live base tip, recorded base on an external merge, GitHub mergeable_state and commit statuses, startup_failure red, probe read errors', async (t) => {
  const run = async (over) => { const c = child(t, over); const r = await c.run(); return { r, c, codes: codes(r.failures) }; };
  // #3 the LIVE base branch tip moved (the PR record's base.sha lags): base_moved, prevented
  let x = await run({ world: { branch: { name: 'main', protected: false, commit: { sha: 'f'.repeat(40) } } } });
  assert.deepEqual([x.r.outcome, x.codes.includes('base_moved')], ['prevented', true], JSON.stringify(x.r.failures));
  // #3 an external merge of the same head onto ANOTHER base is not this ticket's merge
  x = await run({ world: { pr: { ...greenWorld().pr, merged: true, state: 'closed', merge_commit_sha: MERGED, base: { ref: 'release', sha: BASE, repo: { full_name: REPO } } } } });
  assert.deepEqual([x.r.outcome, x.codes], ['prevented', ['pr_merged_other_base']]);
  // #7 mergeable_state, before the marker
  for (const [state, outcome, code] of [['blocked', 'held', 'mergeable_state:blocked'], ['unknown', 'held', 'mergeable_state:unknown'], ['behind', 'prevented', 'base_moved']]) {
    x = await run({ world: { pr: { ...greenWorld().pr, mergeable_state: state } } });
    assert.deepEqual([x.r.outcome, x.codes.includes(code), mergeCalls(x.c.worldFile).length, existsSync(`${x.c.inputFile}.acting`)], [outcome, true, 0, false], `${state}: ${JSON.stringify(x.codes)}`);
  }
  x = await run({ world: { pr: { ...greenWorld().pr, mergeable_state: 'unstable' }, status: { state: 'failure', statuses: [{ context: 'legacy/ci', state: 'failure' }, { context: 'ok', state: 'success' }] } } });
  assert.deepEqual([x.r.outcome, x.r.failures.find((f) => f.code === 'ci_failed')?.detail], ['prevented', 'legacy/ci'], 'a red commit status (status API) is a red CI gate');
  x = await run({ world: { pr: { ...greenWorld().pr, mergeable_state: 'unstable' }, status: { state: 'pending', statuses: [{ context: 'legacy/ci', state: 'pending' }] } } });
  assert.deepEqual([x.r.outcome, x.codes.includes('ci_status_pending')], ['held', true]);
  x = await run({ world: { pr: { ...greenWorld().pr, mergeable_state: 'has_hooks' } } });
  assert.equal(x.r.outcome, 'merged', 'has_hooks proceeds');
  // #4 a COMPLETED startup_failure whose job inputs are unknown (runner_name null): the snapshot is incomplete, the check is still red
  const sf = greenWorld(); sf.check_runs[0].conclusion = 'startup_failure'; Object.assign(sf.jobs['900-1'][0], { conclusion: 'startup_failure', runner_name: null, steps: [] });
  x = await run({ world: sf });
  assert.deepEqual([x.r.outcome, x.r.failures.find((f) => f.code === 'ci_failed')?.detail], ['prevented', 'test'], JSON.stringify(x.r.failures));
  // #8 a probe whose PR read fails (rate limit / outage) is UNREADABLE, not one of the indeterminate probes
  const p = await runProbe({ repo: REPO, number: 7, head_sha: HEAD }, { gh: fakeGh(((f) => { writeFileSync(f, JSON.stringify(greenWorld({ fail: { [`repos/${REPO}/pulls`]: true } }))); return f; })(join(tmp(t, 'mo-p-'), 'gh.json'))) });
  assert.equal(p.outcome, 'unreadable');
});

test('PR-6a seam: the merge target is PR-6a\'s publication record; its head is the pushed OID, which must be the adopted commit', () => {
  const rec = (over = {}) => ({ candidate: X, commit: HEAD, pushed: { remote: 'origin', ref: 'refs/heads/feat/T1', oid: HEAD }, pr: { repo: REPO, number: 7, url: null, base: 'main' }, ...over });
  assert.deepEqual(publicationOf(null), { ok: false, reason: 'pr_not_recorded' }, 'nothing published yet (or no publication authorized)');
  assert.deepEqual(publicationOf(rec()), { ok: true, repo: REPO, number: 7, head_sha: HEAD, base: 'main' });
  assert.equal(publicationOf(rec({ commit: 'f'.repeat(40) })).reason, 'push_not_recorded_for_head', 'the pushed OID is not the adopted (content-bound) commit');
  assert.equal(publicationOf(rec({ pr: { ...rec().pr, number: 0 } })).reason, 'pr_record_malformed');
  assert.equal(publicationOf(rec({ pr: { ...rec().pr, repo: 'no-slug' } })).reason, 'pr_record_malformed');
  assert.equal(publicationOf(rec({ pushed: { oid: 'xyz' } })).reason, 'pr_record_malformed');
});

// ------------------------------------------------------------------------------------------------- conditions (pure)

test('engine conditions: exact-head review + second-opinion PASS, final gates on the head, range bound, current-stage obligations', () => {
  assert.deepEqual(engineFailures(greenState(), X), []);
  const f = (over, x = X) => codes(engineFailures(greenState(over), x));
  assert.deepEqual(f({ review_chain: [{ kind: 'original', outcome: 'FAIL', candidate_id: X }] }), ['review_not_passed']);
  assert.deepEqual(f({ freeze: { candidate: 'old' } }), ['review_not_exact_head']);
  assert.deepEqual(f({}, 'moved'), ['review_not_exact_head', 'local_gates_not_on_final_head', 'ship_ready_not_on_final_head']);
  // a primary PASS whose second opinion FAILed or was never recorded is not an independent second-opinion PASS (AC3)
  assert.deepEqual(f({ review_chain: [{ kind: 'original', outcome: 'PASS', candidate_id: X, second_opinion_route: 'codex', second_opinion_outcome: 'FAIL' }] }), ['second_opinion_pass_unproven']);
  assert.deepEqual(f({ review_chain: [{ kind: 'original', outcome: 'PASS', candidate_id: X, second_opinion_route: 'codex' }] }), ['second_opinion_pass_unproven']);
  assert.deepEqual(f({ review_chain: [{ kind: 'confirmation', outcome: 'PASS', candidate_id: X }] }), ['second_opinion_pass_unproven'], 'a confirmation without a second opinion');
  // ASTF-139: an explicit low + STANDARD run with nothing sensitive merges on its one review; a risk label or ELEVATED owes the second
  const light = { review_chain: [{ kind: 'original', outcome: 'PASS', candidate_id: X }], classification: { complexity: 'low', severity: 'STANDARD' } };
  assert.deepEqual(f(light), [], 'light: one independent review is enough');
  assert.deepEqual(f({ ...light, risk_labels: ['auth'] }), ['second_opinion_pass_unproven'], 'a risk label owes the full treatment');
  assert.deepEqual(f({ ...light, classification: { complexity: 'low', severity: 'ELEVATED' } }), ['second_opinion_pass_unproven']);
  assert.deepEqual(f({ ...light, classification: { complexity: 'medium', severity: 'STANDARD' } }), ['second_opinion_pass_unproven']);
  assert.deepEqual(f({ local_proof: { candidate_id: X, commands: [{ name: 'db', result: 'fail', exit_code: 1 }] } }), ['local_gates_not_green'], 'gate red');
  assert.deepEqual(f({ local_proof: { candidate_id: X, commands: [] } }), ['local_gates_not_green']);
  assert.deepEqual(f({ ship_ready: { candidate_id: X } }), ['range_unbound']);
  const stage = (deferred_stage) => ({ stage: { stages: ['merge'], merge_stage: 'merge', obligations: [{ row: 'R1', deferred_stage, status: 'open' }] } });
  assert.deepEqual(f(stage('staging')), [], 'a future-stage obligation may stay open');
  assert.deepEqual(f(stage('merge')), ['current_stage_obligation_open']);
});

test('G5 no-reuse negative: the same candidate content on a moved base or range never merges (gates bound to the final range)', () => {
  const input = { number: 7, repo: REPO, head_sha: HEAD };
  const pr = greenWorld().pr;
  assert.deepEqual(prFailures(pr, { merge_base_commit: { sha: MB } }, input, greenState()), []);
  assert.deepEqual(codes(prFailures(pr, { merge_base_commit: { sha: 'f'.repeat(40) } }, input, greenState())), ['range_moved'], 'rebased: same content, another merge-base');
  assert.deepEqual(codes(prFailures({ ...pr, base: { ...pr.base, sha: 'f'.repeat(40) } }, { merge_base_commit: { sha: MB } }, input, greenState())), ['base_moved']);
  assert.deepEqual(codes(prFailures({ ...pr, head: { sha: 'f'.repeat(40) } }, { merge_base_commit: { sha: MB } }, input, greenState())), ['head_moved']);
  assert.deepEqual(codes(prFailures({ ...pr, draft: true }, { merge_base_commit: { sha: MB } }, input, greenState())), ['pr_draft']);
  // D11: GitHub still computing mergeability is a WAIT before the act (never a merge attempt that ends ambiguous); conflicts are hard
  for (const mergeable of [null, undefined]) assert.deepEqual(prFailures({ ...pr, mergeable }, { merge_base_commit: { sha: MB } }, input, greenState()).map((f) => [f.code, f.kind]), [['mergeability_unknown', 'pending']]);
  assert.deepEqual(codes(prFailures({ ...pr, mergeable: false }, { merge_base_commit: { sha: MB } }, input, greenState())), ['pr_not_mergeable']);
  assert.deepEqual(codes(prFailures({ ...pr, state: 'closed' }, { merge_base_commit: { sha: MB } }, input, greenState())), ['pr_not_open']);
  assert.deepEqual(codes(prFailures({ ...pr, base: { ...pr.base, ref: 'release' } }, { merge_base_commit: { sha: MB } }, input, greenState())), ['base_ref_mismatch']);
  assert.deepEqual(codes(prFailures(pr, null, input, greenState())), ['merge_base_unreadable']);
});

test('CI: green only for a valid snapshot of the exact head with no_failure_observed; billing is never green (AC2 inactive)', () => {
  const snap = { state: 'snapshot_valid', head_sha: HEAD, reasons: [] };
  assert.deepEqual(ciFailures(snap, { classification: 'no_failure_observed' }, HEAD), []);
  assert.deepEqual(ciFailures(snap, { classification: 'billing_blocked' }, HEAD).map((f) => [f.code, f.kind]), [['ci_billing_blocked', 'pending']]);
  assert.deepEqual(ciFailures(snap, { classification: 'failed_code' }, HEAD).map((f) => [f.code, f.kind]), [['ci_failed', 'hard']]);
  assert.deepEqual(codes(ciFailures(snap, { classification: 'unavailable' }, HEAD)), ['ci_not_green']);
  assert.deepEqual(codes(ciFailures({ ...snap, head_sha: BASE }, { classification: 'no_failure_observed' }, HEAD)), ['ci_not_green'], 'another head');
  assert.deepEqual(codes(ciFailures({ ...snap, state: 'incomplete' }, { classification: 'no_failure_observed' }, HEAD)), ['ci_not_green']);
  // a check that does not exist yet is not in the snapshot: in-progress runs and absent required checks hold
  assert.deepEqual(codes(ciFailures(snap, { classification: 'no_failure_observed' }, HEAD, { incomplete: ['901'] })), ['ci_runs_in_progress']);
  assert.deepEqual(codes(ciFailures(snap, { classification: 'no_failure_observed' }, HEAD, { names: ['test'], required: ['test', 'lint'] })), ['required_check_missing']);
  assert.deepEqual(ciFailures(snap, { classification: 'no_failure_observed' }, HEAD, { names: ['test', 'lint'], required: ['lint'] }), []);
});

test('migration merge order: a migrations ticket waits for its deps and every earlier migrations ticket', () => {
  const inp = (merged, classes = ['migrations']) => ({ classes, merged, ticket: { deps: ['T0'] }, earlier_migrations: ['T1'] });
  assert.deepEqual(migrationFailures(inp([], [])), []);
  assert.deepEqual(codes(migrationFailures(inp(['T0']))), ['migration_order_pending']);
  assert.deepEqual(migrationFailures(inp(['T0', 'T1'])), []);
});

// ------------------------------------------------------------------------------------------------- AC4 deploy coupling

const DEPLOY_YML = `name: deploy
on:
  workflow_run:
    workflows: [ci]
    types: [completed]
    branches: [main]
  workflow_dispatch:
jobs:
  staging:
    runs-on: ubuntu-latest
    environment: staging   # deploys on every green ci of main
    steps:
      - run: |
          environment: not-a-key
  production:
    environment:
      name: production
      url: https://example.invalid
`;
test('AC4: environments and every environment a workflow names are coupled (consumer-shaped workflow_run deploy); unknowns leave it undetermined', () => {
  const w = workflowCoupling(DEPLOY_YML);
  assert.deepEqual(w.environments, ['not-a-key', 'production', 'staging'], 'over-approximates (a block-scalar line raises too), never under');
  assert.deepEqual(workflowCoupling('jobs:\n  a:\n    environment: ${{ inputs.env }}\n').unknown, ['environment_unresolved@3']);
  // a workflow_dispatch input NAMED environment (a block mapping with no name: before the indentation returns) never throws
  const dispatch = workflowCoupling('on:\n  workflow_dispatch:\n    inputs:\n      environment:\n        type: choice\n        options: [a, b]\njobs:\n  x:\n    runs-on: u\n');
  assert.deepEqual([dispatch.environments, dispatch.unknown], [[], ['environment_unresolved@4']], 'unresolved, hence undetermined: fail safe');
  assert.deepEqual(workflowCoupling('jobs:\n  a:\n    environment: { name: prod, url: x }\n').environments, ['prod']);
  assert.deepEqual(workflowCoupling('jobs:\n  a:\n    uses: org/infra/.github/workflows/deploy.yml@v1\n').unknown, ['remote_reusable_workflow:org/infra/.github/workflows/deploy.yml@v1']);
  assert.deepEqual(workflowCoupling('jobs:\n  a:\n    uses: ./.github/workflows/local.yml\n  b:\n    steps:\n      - uses: actions/checkout@v4\n').unknown, []);
  const d = (over) => deployCoupling({ environments: [], workflowTexts: {}, rules: [], ...over });
  assert.deepEqual(d({}), { determined: true, obligations: [], unknown: [] });
  assert.deepEqual(d({ workflowTexts: { 'deploy.yml': DEPLOY_YML } }).obligations, ['not-a-key', 'production', 'staging']);
  assert.deepEqual(d({ environments: ['github-pages'] }).obligations, ['github-pages'], 'an environment with no workflow (a Git-integration CD) is coupled');
  assert.deepEqual(d({ rules: [{ type: 'workflows' }] }).unknown, ['org_required_workflows']);
});

// ------------------------------------------------------------------------------------------------- the merge command + reconcile

test('the merge command: explicit PR, repo, method and exact head; no queue/auto, admin or force flag exists in the sources', () => {
  assert.deepEqual(mergeArgv({ number: 7, repo: REPO, method: 'merge', head: HEAD }), ['pr', 'merge', '7', '--repo', REPO, '--merge', '--match-head-commit', HEAD]);
  assert.deepEqual(mergeArgv({ number: 7, repo: REPO, method: 'squash', head: HEAD }).at(5), '--squash');
  for (const bad of [{ method: 'rebase' }, { head: 'abc' }, { number: 0 }, { repo: 'x' }]) assert.throws(() => mergeArgv({ number: 7, repo: REPO, method: 'merge', head: HEAD, ...bad }));
  const src = ['merge-ops.mjs', 'supervisor.mjs'].map((f) => readFileSync(join(HERE, f), 'utf8')).join('\n');
  for (const flag of ['--' + 'auto', '--' + 'admin', '--' + 'force', '-' + 'f ']) assert.ok(!src.includes(flag), `never produced: ${flag}`);
  assert.equal((src.match(/'pr', 'merge'/g) ?? []).length, 1, 'one merge command site');
});

test('reconcileMerge (gh-aw, adapted): confirms only merged + evaluated head + a valid merge sha; anything else is indeterminate', async () => {
  const warn = [];
  const logger = { warning: (m) => warn.push(m) };
  const client = (data, err) => ({ rest: { pulls: { get: async () => { if (err) throw err; return { data }; } } } });
  assert.equal(await reconcileMerge(client({ merged: true, head: { sha: HEAD }, merge_commit_sha: MERGED }), 'o', 'r', 7, HEAD, logger), MERGED);
  assert.equal(await reconcileMerge(client({ merged: true, head: { sha: BASE }, merge_commit_sha: MERGED }), 'o', 'r', 7, HEAD, logger), null);
  assert.equal(await reconcileMerge(client({ merged: true, head: { sha: HEAD }, merge_commit_sha: 'xyz' }), 'o', 'r', 7, HEAD, logger), null);
  assert.equal(await reconcileMerge(client({ merged: false, head: { sha: HEAD } }), 'o', 'r', 7, HEAD, logger), null);
  assert.equal(await reconcileMerge(client(null, new Error('500')), 'o', 'r', 7, HEAD, logger), null);
  assert.equal(warn.length, 4);
  assert.match(readFileSync(join(HERE, 'merge-ops.mjs'), 'utf8'), /github\/gh-aw d524e73976c150b58866318a480c51c70c927b9e[\s\S]*MIT License, Copyright GitHub, Inc\./);
});

// ------------------------------------------------------------------------------------------------- the child (in process)

/** A green child world: engine state file, fake git, fake gh world file. `over` = { world, state, input, git }. */
function child(t, over = {}) {
  const dir = tmp(t, 'mo-');
  const worldFile = join(dir, 'gh.json');
  writeFileSync(worldFile, JSON.stringify(greenWorld(over.world)));
  const state = join(dir, 'state.json');
  const S = Buffer.from(JSON.stringify(greenState(over.state)));
  writeFileSync(state, S);
  const input = { schema: INPUT_SCHEMA, mode: 'automatic', ticket: { key: 'T1', worktree: '/wt', run_id: 'r', deps: [] }, classes: [], repo: REPO, number: 7, head_sha: HEAD,
    state_file: state, state_sha256: createHash('sha256').update(S).digest('hex'), candidate_id: X, merged: [], earlier_migrations: [], claim: join(dir, 'claims', 'c.claim'), ...over.input };
  const git = over.git ?? ((cwd, args) => (args[0] === 'rev-parse' ? { status: 0, stdout: `${HEAD}\n` } : { status: 0, stdout: '' }));
  const inputFile = join(dir, 'in.json');
  const candidate = over.candidate ?? (() => ({ candidate_id: X }));
  return { dir, worldFile, run: () => runMerge(input, inputFile, { gh: fakeGh(worldFile), git, candidate }), inputFile, input };
}

test('CI (owner Q2): a COMPLETED red required check is prevented, naming the check; pending/in-progress CI waits; a re-run in progress waits, then green merges', async (t) => {
  // pure: a finished red check is hard whatever the advisory classification; a run still in progress always waits first
  const snap = { state: 'snapshot_valid', head_sha: HEAD };
  for (const c of ['failed_code', 'ci_mixed_execution', 'unavailable'])
    assert.deepEqual(ciFailures(snap, { classification: c }, HEAD, { failed: ['ext-ci', 'test'] }).map((f) => [f.code, f.kind, f.detail]), [['ci_failed', 'hard', 'ext-ci, test']], c);
  assert.deepEqual(ciFailures(snap, { classification: 'failed_code' }, HEAD, { failed: ['test'], incomplete: ['901'] }).map((f) => [f.code, f.kind]), [['ci_runs_in_progress', 'pending']], 'a re-run in progress waits');
  assert.deepEqual(ciFailures(snap, { classification: 'billing_blocked' }, HEAD, { failed: ['test'] }).map((f) => [f.code, f.kind]), [['ci_billing_blocked', 'pending']], 'billing (job not started) stays the AC2 wait');
  assert.deepEqual(ciFailures(snap, { classification: 'unavailable' }, HEAD, { failed: [] }).map((f) => [f.code, f.kind]), [['ci_not_green', 'pending']], 'skipped/neutral/cancelled, nothing red: a wait');
  // the child: an external CI check finished red (the advisory classifier says `unavailable`) -> prevented, named, no merge
  const ext = (status) => (w) => { w.check_runs.push({ ...w.check_runs[0], id: 777, url: w.check_runs[0].url.replace('/501', '/777'), name: 'ext-ci', app: { slug: 'other-ci' }, conclusion: 'failure', output: { annotations_count: 0 } });
    if (status) w.runs.push({ id: 901, run_attempt: 1, status }); return w; };
  const red = child(t, { world: ext(null)(greenWorld()) });
  const r = await red.run();
  assert.deepEqual([r.acted, r.outcome], [false, 'prevented'], JSON.stringify(r.failures));
  assert.ok(r.failures.some((f) => f.code === 'ci_failed' && f.kind === 'hard' && /ext-ci/.test(f.detail)), JSON.stringify(r.failures));
  assert.deepEqual(mergeCalls(red.worldFile), []);
  // the same red check while another run of the head is still in progress (a re-run): a wait, not prevented
  const rerun = child(t, { world: ext('in_progress')(greenWorld()) });
  const rr = await rerun.run();
  assert.deepEqual([rr.acted, rr.outcome], [false, 'held'], JSON.stringify(rr.failures));
  // the re-run superseded the red attempt with a green one (a later check run of the same name): merged on that later run
  const green = child(t, { world: ((w) => { ext(null)(w); w.check_runs.push({ ...w.check_runs.at(-1), id: 778, url: w.check_runs[0].url.replace('/501', '/778'), conclusion: 'success' }); return w; })(greenWorld()) });
  const rg = await green.run();
  assert.ok(!rg.failures.some((f) => f.code === 'ci_failed'), 'the latest run of the check is green: not red');
});

test('owner 2026-11-29: Branch Protection is OPTIONAL: absent, non-strict or refused (HTTP 403/404) protection never prevents a merge; a transient failure waits; what was read is recorded; an enforced rule is respected', async (t) => {
  const run = async (over) => { const c = child(t, over); return { r: await c.run(), c }; };
  const RULES = `repos/${REPO}/rules/branches/`;
  // no protection at all (no rules, the branch not protected): every other gate green -> merged once, the read recorded
  const none = await run({ world: { rules: [] } });
  assert.deepEqual([none.r.acted, none.r.outcome, mergeCalls(none.c.worldFile).length], [true, 'merged', 1], JSON.stringify(none.r.failures));
  assert.deepEqual(none.r.protection, { branch: 'not protected', rules: 'read', required: [], merge_queue: false });
  // a malformed rule entry is ignored, and the note says so
  const odd = await run({ world: { rules: [null, { type: 'required_status_checks', parameters: { required_status_checks: 'x' } }, { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 5 }, { context: 'lint' }] } }] } });
  // MALFORMED is not missing (Codex round 2): a 200 whose structure is not as documented is a provider anomaly -> a wait
  assert.deepEqual([odd.r.outcome, codes(odd.r.failures), odd.r.protection.rules, mergeCalls(odd.c.worldFile).length], ['held', ['rules_unreadable'], 'unreadable (rules malformed: 3 entries (type "required_status_checks"))', 0]);
  // a rule of an UNRELATED type, whatever its parameters, is normal: ignored
  const unrelated = await run({ world: { rules: [{ type: 'pull_request', parameters: 'anything' }, { type: 'deletion' }] } });
  assert.deepEqual([unrelated.r.outcome, unrelated.r.protection.rules], ['merged', 'read'], JSON.stringify(unrelated.r.failures));
  // a DEFINITE refusal of the rules endpoint (HTTP 403 on a plan without rulesets, or 404) with a readable branch: proceeds
  for (const code of ['403-upgrade', 404]) { // the two OBSERVED "not available" answers (consumer repository)
    const x = await run({ world: { fail: { [RULES]: code } } });
    assert.deepEqual([x.r.outcome, mergeCalls(x.c.worldFile).length], ['merged', 1], `${code}: ${JSON.stringify(x.r.failures)}`);
    assert.match(x.r.protection.rules, new RegExp(`^not available \\(exit 1: HTTP ${String(code).slice(0, 3)}\\): no rules, no merge queue, org required workflows not checked$`));
    assert.deepEqual([x.r.protection.required, x.r.protection.merge_queue], [[], false]);
  }
  // any OTHER rules failure (rate limit 429, 5xx, timeout, a malformed body) is a WAIT: an undetected merge queue would enqueue
  for (const [label, world] of [['429', { fail: { [RULES]: 429 } }], ['403 secondary rate limit', { fail: { [RULES]: '403-rate' } }], ['403 Resource not accessible by integration (a permission failure)', { fail: { [RULES]: 403 } }], ['403 abuse detection', { fail: { [RULES]: '403-abuse' } }], ['403 SAML', { fail: { [RULES]: '403-saml' } }], ['500', { fail: { [RULES]: true } }], ['timeout', { fail: { [RULES]: 'timeout' } }], ['malformed', { rules: { wrong: 'type' } }]]) {
    const x = await run({ world });
    assert.deepEqual([x.r.acted, x.r.outcome, codes(x.r.failures), mergeCalls(x.c.worldFile).length], [false, 'held', ['rules_unreadable'], 0], `${label}: ${JSON.stringify(x.r.failures)}`);
    assert.match(x.r.protection.rules, /^unreadable \(/, label);
  }
  // a protected branch whose protection detail is not returned as documented: malformed -> a wait, recorded
  const bare = await run({ world: { rules: [], branch: { name: 'main', protected: true, commit: { sha: BASE } } } });
  assert.deepEqual([bare.r.outcome, codes(bare.r.failures), bare.r.protection.branch], ['held', ['rules_unreadable'], 'protected (required_status_checks malformed)'], JSON.stringify(bare.r.failures));
  // ACCEPTED RESIDUAL (owner): no up-to-date rule and an EXTERNAL writer advances the base after the last read: the merge lands
  // on the moved base. The Factory does not recreate Branch Protection; this pins the accepted behaviour, not a guarantee.
  const loose = await run({ world: { rules: [{ type: 'pull_request' }], merge: 'base_moves_at_merge' } });
  assert.deepEqual([loose.r.acted, loose.r.outcome, mergeCalls(loose.c.worldFile).length], [true, 'merged', 1], JSON.stringify(loose.r));
  // Branch Protection PRESENT (up to date required): GitHub's refusal is the additional guard -> a benign provider_refused
  const strict = await run({ world: { merge: 'base_moves_at_merge' } });
  assert.deepEqual([strict.r.acted, strict.r.outcome, mergeCalls(strict.c.worldFile).length], [true, 'provider_refused', 1], JSON.stringify(strict.r));
  // the BRANCH endpoint itself unreadable: Factory-side base freshness cannot be checked -> a wait, never a merge
  const nob = await run({ world: { fail: { [`repos/${REPO}/branches/`]: true } } });
  assert.deepEqual([nob.r.acted, nob.r.outcome, codes(nob.r.failures).includes('base_tip_unreadable')], [false, 'held', true], JSON.stringify(nob.r.failures));
  assert.deepEqual(mergeCalls(nob.c.worldFile), []);
  // the required check NAMES are used when readable (ruleset + classic summary), and recorded
  const named = await run({ input: { mode: 'validate' }, world: { branch: { name: 'main', protected: true, commit: { sha: BASE }, protection: { required_status_checks: { enforcement_level: 'non_admins', contexts: ['e2e'], checks: [] } } } } });
  assert.deepEqual([named.r.outcome, named.r.protection.required, codes(named.r.failures)], ['validated', ['e2e', 'test'], ['required_check_missing']], JSON.stringify(named.r));
  // a required merge queue still prevents (a queued merge is not a confirmed merge)
  const queue = await run({ world: { rules: [{ type: 'merge_queue' }] } });
  assert.deepEqual([queue.r.outcome, codes(queue.r.failures), queue.r.protection.merge_queue, mergeCalls(queue.c.worldFile).length], ['prevented', ['merge_queue_unsupported'], true, 0]);
});

test('provider-read REGISTRY: every endpoint merge-ops reads is registered and read through readValidated; documented fields, types and enums are enforced; extra keys allowed; a malformed body is a wait, never a throw', async (t) => {
  const { PROVIDER_READS } = await import('./merge-ops.mjs');
  const src = readFileSync(join(HERE, 'merge-ops.mjs'), 'utf8');
  // the ONE read path: `gh api` only in ghJson, ghJson only inside the registry readers, every reader call names a registered schema
  assert.equal((src.match(/\bgh\(\['api'/g) ?? []).length, 4, 'gh api is called in four places: the registered JSON reads (ghJson), the one deployment write (dispatchWorkflow, ASTF-158), and (ASTF-156) the failed-job log tail (plain text, never a decision input) and the one re-request of a never-started run (runRerun)');
  assert.deepEqual((src.match(/(?<!function )\bghJson\(gh, /g) ?? []).length, 2, 'ghJson is called only by ghList and readValidated');
  assert.deepEqual((src.match(/(?<!function )\bghList\(gh, /g) ?? []).length, 1, 'ghList is called only by readValidated');
  const used = [...src.matchAll(/readValidated\(\w+, '([a-z_]+)'/g)].map((m) => m[1]);
  assert.ok(used.length >= 14, `readValidated call sites: ${used.length}`);
  for (const n of used) assert.ok(Object.hasOwn(PROVIDER_READS, n), `unregistered provider read: ${n}`);
  for (const [n, e] of Object.entries(PROVIDER_READS)) assert.ok(used.includes(n) || (e.within && used.includes(e.within)), `registered but never read: ${n}`);
  // REGISTRY-LEVEL assertions (Opus round 4 MINOR-3: a duplicate caller check must not mask a dropped schema requirement)
  const item = (n, x) => PROVIDER_READS[n].item(x), body = (n, x) => PROVIDER_READS[n].body(x);
  assert.deepEqual([item('environments', { name: 'prod' }), item('environments', {}), item('environments', { name: '' }), item('environments', { name: 5 })], [true, false, false, false]);
  assert.deepEqual([item('rules', { type: 'pull_request' }), item('rules', { type: 'license_compliance_scanning' }), item('rules', { type: 'oops' }), item('rules', { type: '' })], [true, true, false, false]);
  const run0 = { id: 1, status: 'completed', head_sha: HEAD, conclusion: 'success' };
  assert.deepEqual([item('workflow_runs', run0), item('workflow_runs', { ...run0, name: null }), item('workflow_runs', { ...run0, conclusion: null }), item('workflow_runs', { ...run0, status: 'queued', conclusion: null })], [true, true, false, true]);
  const pr0 = greenWorld().pr; const { draft, ...noDraft } = pr0;
  assert.deepEqual([body('pull', pr0), body('pull', noDraft), body('pull', { ...pr0, draft: 'no' })], [true, true, false]);
  assert.deepEqual([body('repo', { allow_merge_commit: null, allow_squash_merge: null })], [false], 'null allow_* (no push access) waits');
  // the rule types are the complete documented list (25, OpenAPI repository-rule-detailed), sorted, unique
  const { RULE_TYPES } = await import('./merge-ops.mjs');
  assert.deepEqual([RULE_TYPES.length, new Set(RULE_TYPES).size, [...RULE_TYPES].sort().join()], [25, 25, RULE_TYPES.join()]);
  const run = async (over) => { const c = child(t, over); return { r: await c.run(), c }; };
  const CR = `repos/${REPO}/commits/${HEAD}/check-runs`, RUNS = `repos/${REPO}/actions/runs?`, JOBS = `repos/${REPO}/actions/runs/900/attempts/1/jobs`;
  const TREE = `repos/${REPO}/git/trees/`, BLOB = `repos/${REPO}/git/blobs/`, RULES = `repos/${REPO}/rules/branches/`;
  const g = greenWorld(), check = g.check_runs[0], job = g.jobs['900-1'][0];
  const wf = g.blobs.w1, b64 = Buffer.from(wf).toString('base64');
  const cases = [
    ['check-runs page without its list', { raw: { [CR]: [{ total_count: 1, check_runs: [check] }, { total_count: 1 }] } }, 'ci_unreadable'],
    ['jobs page without its list', { raw: { [JOBS]: [{ total_count: 1, jobs: [job] }, { total_count: 1 }] } }, 'ci_unreadable'],
    ['a null check-runs page', { raw: { [CR]: [null] } }, 'ci_unreadable'],
    ['a null jobs page', { raw: { [JOBS]: [null] } }, 'ci_unreadable'],
    ['a null workflow-run entry', { raw: { [RUNS]: [{ total_count: 1, workflow_runs: [null] }] } }, 'ci_unreadable'],
    ['a check run without head_sha', { raw: { [CR]: [{ total_count: 1, check_runs: [{ ...check, head_sha: undefined }] }] } }, 'ci_unreadable'],
    ['a tree entry of an unknown type', { raw: { [TREE]: { truncated: false, tree: [{ path: '.github/workflows/ci.yml', type: 'oops', sha: 'w1' }] } } }, 'deploy_coupling_unreadable'],
    ['tree size 100 vs an empty blob of size 0', { raw: { [TREE]: { truncated: false, tree: [{ path: '.github/workflows/ci.yml', type: 'blob', sha: 'w1', size: 100 }] }, [BLOB]: { encoding: 'base64', content: '', size: 0 } } }, 'deploy_coupling_unreadable'],
    ['a null tree size', { raw: { [TREE]: { truncated: false, tree: [{ path: '.github/workflows/ci.yml', type: 'blob', sha: 'w1', size: null }] } } }, 'deploy_coupling_unreadable'],
    ['a blob without its size', { raw: { [BLOB]: { encoding: 'base64', content: b64 } } }, 'deploy_coupling_unreadable'],
    ['a rule with an empty type', { raw: { [RULES]: [[{ type: '' }]] } }, 'rules_unreadable'],
    ['a status of an unknown state', { pr: { ...g.pr, mergeable_state: 'unstable' }, raw: { [`repos/${REPO}/commits/${HEAD}/status`]: { state: 'failure', statuses: [{ context: 'x', state: 'weird' }] } } }, 'ci_status_unreadable'],
    ['repository settings mistyped', { repo_settings: { allow_merge_commit: 'yes', allow_squash_merge: true } }, 'repo_settings_unreadable'],
  ];
  for (const [label, world, code] of cases) {
    let x;
    await assert.doesNotReject(async () => { x = await run({ world }); }, label);
    assert.deepEqual([x.r.acted, x.r.outcome, codes(x.r.failures).includes(code), mergeCalls(x.c.worldFile).length], [false, 'held', true, 0], `${label}: ${JSON.stringify(x.r.failures)}`);
  }
  // Codex final check: each registry entry is tight enough
  const RUN = { id: 900, run_attempt: 1, status: 'completed', head_sha: HEAD };
  const ENVS = `repos/${REPO}/environments`;
  const tight = [
    ['a completed run with a null conclusion', { raw: { [RUNS]: [{ total_count: 1, workflow_runs: [{ ...RUN, conclusion: null }] }] } }, 'ci_unreadable'],
    ['a completed run with an unknown conclusion', { raw: { [RUNS]: [{ total_count: 1, workflow_runs: [{ ...RUN, conclusion: 'oops' }] }] } }, 'ci_unreadable'],
    ['a rule of an unknown type', { raw: { [RULES]: [[{ type: 'oops' }]] } }, 'rules_unreadable'],
    ['environments pages without total_count', { raw: { [ENVS]: [{ environments: [] }] } }, 'deploy_coupling_unreadable'],
    ['workflow-run pages without total_count', { raw: { [RUNS]: [{ workflow_runs: [{ ...RUN, conclusion: 'success' }] }] } }, 'ci_unreadable'],
  ];
  for (const [label, world, code] of tight) {
    const x = await run({ world });
    assert.deepEqual([x.r.outcome, codes(x.r.failures).includes(code), mergeCalls(x.c.worldFile).length], ['held', true, 0], `${label}: ${JSON.stringify(x.r.failures)}`);
  }
  const unknownRule = await run({ world: { raw: { [RULES]: [[{ type: 'oops' }]] } } });
  assert.match(unknownRule.r.protection.rules, /oops/, 'the unknown rule type is named in the wait note');
  // an in-progress run's null conclusion is documented and fine (it waits as in progress, not as unreadable)
  const prog = await run({ world: { raw: { [RUNS]: [{ total_count: 1, workflow_runs: [{ ...RUN, status: 'in_progress', conclusion: null }] }] } } });
  assert.deepEqual([prog.r.outcome, codes(prog.r.failures)], ['held', ['ci_runs_in_progress']], JSON.stringify(prog.r.failures));
  // EXTRA undocumented keys are allowed; a complete, well-formed read with matching sizes proceeds
  const extra = await run({ world: { raw: { [TREE]: { truncated: false, sha: 'x', url: 'u', tree: [{ path: '.github/workflows/ci.yml', type: 'blob', sha: 'w1', size: Buffer.byteLength(wf), mode: '100644' }] },
    [BLOB]: { encoding: 'base64', content: b64, size: Buffer.byteLength(wf), node_id: 'n' } } } });
  assert.equal(extra.r.outcome, 'merged', JSON.stringify(extra.r.failures));
});

test('deploy coupling stays fail-closed beside the best-effort rules read: environments, trees and blobs unreadable wait; a readable org required workflow rule parks', async (t) => {
  const run = async (over) => { const c = child(t, over); return { r: await c.run(), c }; };
  const RULES = `repos/${REPO}/rules/branches/`;
  for (const [label, fail] of [['environments', { [RULES]: '403-upgrade', [`repos/${REPO}/environments`]: true }], ['tree', { [`repos/${REPO}/git/trees/`]: true }], ['blob', { [`repos/${REPO}/git/blobs/`]: true }]]) {
    const x = await run({ world: { fail } });
    assert.deepEqual([x.r.outcome, codes(x.r.failures), mergeCalls(x.c.worldFile).length], ['held', ['deploy_coupling_unreadable'], 0], label);
  }
  // MALFORMED provider bodies of every coupling read wait (never "no environments", never a throw); a well-formed empty list proceeds
  const ENV = `repos/${REPO}/environments`, TREE = `repos/${REPO}/git/trees/`, BLOB = `repos/${REPO}/git/blobs/`;
  const bodies = [[ENV, [{}]], [ENV, {}], [ENV, [null]], [ENV, [{ environments: 'x' }]], [ENV, [{ environments: [{}] }]], [ENV, [{ environments: [{ name: 5 }] }]], [ENV, [{ total_count: 1 }]], [ENV, [{ total_count: 1, environments: [{ name: '' }] }]], [ENV, null], [ENV, [[]]],
    [TREE, {}], [TREE, null], [TREE, [{ truncated: false, tree: [] }]], [TREE, { truncated: false, tree: [null] }], [TREE, { truncated: false, tree: [{ type: 'blob' }] }], [TREE, { truncated: false, tree: [{ path: '.github/workflows/ci.yml', sha: 'w1' }] }], [TREE, { truncated: false, tree: [{ type: 'blob', path: 5 }] }], [TREE, { truncated: false, tree: [{ type: 'blob', path: '.github/workflows/ci.yml' }] }],
    [BLOB, {}], [BLOB, null], [BLOB, { encoding: 'base64', content: 5 }], [BLOB, [1]]];
  for (const [prefix, body] of bodies) {
    const x = await run({ world: { raw: { [prefix]: body } } });
    assert.deepEqual([x.r.outcome, codes(x.r.failures), mergeCalls(x.c.worldFile).length], ['held', ['deploy_coupling_unreadable'], 0], `${prefix} ${JSON.stringify(body)}: ${JSON.stringify(x.r.failures)}`);
  }
  const empty = await run({ world: { raw: { [ENV]: [{ total_count: 0, environments: [] }] } } });
  assert.equal(empty.r.outcome, 'merged', JSON.stringify(empty.r.failures));
  // COMPLETENESS and STRICT decoding, checked once in the shared read helpers (RCA-AMB-COUPLING-READS)
  const b64 = (t) => Buffer.from(t).toString('base64');
  const WF = greenWorld().blobs.w1;
  const wrapped = b64(WF).replace(/(.{60})/g, '$1\n'); // GitHub wraps blob content at 60 characters
  const incomplete = [
    [ENV, []], [ENV, [{ total_count: 1, environments: [] }]], [ENV, [{ total_count: 2, environments: [{ name: 'a' }] }, { total_count: 3, environments: [{ name: 'b' }] }]],
    [BLOB, { encoding: 'base64', content: '!!!' }], [BLOB, { encoding: 'base64', content: b64(WF).slice(0, -3) }], [BLOB, { encoding: 'base64', content: b64('abc'), size: 5 }],
    [BLOB, { encoding: 'base64', content: '', size: 10 }],
  ];
  for (const [prefix, body] of incomplete) {
    const x = await run({ world: { raw: { [prefix]: body } } });
    assert.deepEqual([x.r.outcome, codes(x.r.failures), mergeCalls(x.c.worldFile).length], ['held', ['deploy_coupling_unreadable'], 0], `${prefix} ${JSON.stringify(body)}: ${JSON.stringify(x.r.failures)}`);
  }
  // a short page BEFORE the last one is a missing page; the same helper serves the rules and the workflow-runs reads
  const many = Array.from({ length: 99 }, (_, i) => ({ type: 'pull_request', i }));
  const short = await run({ world: { raw: { [`repos/${REPO}/rules/branches/`]: [many, [{ type: 'deletion' }]] } } });
  assert.deepEqual([short.r.outcome, codes(short.r.failures)], ['held', ['rules_unreadable']], JSON.stringify(short.r.failures));
  const runs = await run({ world: { raw: { [`repos/${REPO}/actions/runs?`]: [{ total_count: 2, workflow_runs: [{ id: 900, run_attempt: 1, status: 'completed' }] }] } } });
  assert.deepEqual([runs.r.outcome, codes(runs.r.failures).includes('ci_unreadable'), mergeCalls(runs.c.worldFile).length], ['held', true, 0], JSON.stringify(runs.r.failures));
  // a well-formed complete read: wrapped base64 with a matching size still proceeds
  const real = await run({ world: { raw: { [BLOB]: { encoding: 'base64', content: wrapped, size: Buffer.byteLength(WF) } } } });
  assert.equal(real.r.outcome, 'merged', JSON.stringify(real.r.failures));
  const wf = await run({ world: { rules: [{ type: 'workflows' }] } });
  assert.equal(wf.r.outcome, 'needs_owner_authority');
  assert.deepEqual(wf.r.failures.find((f) => f.code === 'deploy_coupling_undetermined')?.detail?.unknown, ['org_required_workflows']);
  assert.equal(mergeCalls(wf.c.worldFile).length, 0);
});

test('each live base-tip check is load-bearing on its own: the first compare and the final re-read before the marker', async (t) => {
  const MOVED = 'e'.repeat(40);
  // the tip has moved at the first read and reads back as recorded at the final re-read: only the FIRST compare catches it
  const first = child(t, { world: { branch_seq: [MOVED, BASE] } });
  const r1 = await first.run();
  assert.deepEqual([r1.outcome, codes(r1.failures), mergeCalls(first.worldFile).length], ['prevented', ['base_moved'], 0], JSON.stringify(r1.failures));
  // the tip is the recorded one at the first read and moves before the final re-read: only the FINAL re-read catches it
  const last = child(t, { world: { branch_seq: [BASE, MOVED] } });
  const r2 = await last.run();
  assert.deepEqual([r2.outcome, codes(r2.failures), mergeCalls(last.worldFile).length, existsSync(`${last.inputFile}.acting`)], ['prevented', ['base_moved'], 0, false], JSON.stringify(r2.failures));
  assert.equal(existsSync(last.input.claim), false, 'the claim taken for the final re-read is removed in-run: nothing was sent');
});

test('malformed protection fields are a WAIT (rules_unreadable), never a merge without the required names and never a park; the note says what was malformed', async (t) => {
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const setPath = (obj, path, v) => { const ks = path.split('.'); let o = obj; for (const k of ks.slice(0, -1)) o = o[k]; if (v === undefined) delete o[ks.at(-1)]; else o[ks.at(-1)] = v; return obj; };
  const ruleset = () => greenWorld();
  const classic = () => greenWorld({ rules: [], branch: { name: 'main', protected: true, commit: { sha: BASE }, protection: { required_status_checks: { enforcement_level: 'non_admins', contexts: ['test'], checks: [{ context: 'test' }] } } } });
  const strictIdx = (w) => w.rules.findIndex((r) => r.type === 'required_status_checks');
  const RULES = /^unreadable \(rules malformed: 1 entries/, CLASSIC = /^protected \(required_status_checks malformed\)$/;
  const fields = [
    ['rule type', ruleset, (w) => `rules.${strictIdx(w)}.type`, 'rules', RULES],
    ['rule parameters', ruleset, (w) => `rules.${strictIdx(w)}.parameters`, 'rules', RULES],
    ['required_status_checks', ruleset, (w) => `rules.${strictIdx(w)}.parameters.required_status_checks`, 'rules', RULES],
    ['required check context', ruleset, (w) => `rules.${strictIdx(w)}.parameters.required_status_checks.0.context`, 'rules', RULES],
    ['protected', classic, () => 'branch.protected', 'branch', /^unreadable \(malformed\)$/, 'base_tip_unreadable'], // the branch body itself is malformed
    ['protection.required_status_checks', classic, () => 'branch.protection.required_status_checks', 'branch', CLASSIC],
    ['summary contexts', classic, () => 'branch.protection.required_status_checks.contexts', 'branch', CLASSIC],
    ['summary checks', classic, () => 'branch.protection.required_status_checks.checks', 'branch', CLASSIC],
  ];
  for (const [label, base, pathOf, field, note, code = 'rules_unreadable'] of fields) for (const [how, v] of [['absent', undefined], ['null', null], ['wrong type', { wrong: 'type' }]]) {
    const w = clone(base()); setPath(w, pathOf(w), v);
    const c = child(t, { world: w });
    const r = await c.run();
    assert.deepEqual([r.outcome, codes(r.failures), mergeCalls(c.worldFile).length], ['held', [code], 0], `${label} ${how}: ${JSON.stringify(r.failures)}`);
    assert.match(r.protection[field], note, `${label} ${how}: ${JSON.stringify(r.protection)}`);
  }
  // the rules LIST itself malformed is no definite refusal: a wait, never a merge
  for (const v of [null, { wrong: 'type' }, 'x']) { // (an absent key would fall back to greenWorld's default rules)
    const w = greenWorld(); setPath(w, 'rules', v);
    const c = child(t, { world: w });
    assert.deepEqual([(await c.run()).outcome, mergeCalls(c.worldFile).length], ['held', 0], `rules list ${JSON.stringify(v)}`);
  }
  // the fields still READ for a gate keep their type/value checks: an absent or wrongly typed base tip is never "tip matches"
  for (const [how, v] of [['absent', undefined], ['null', null], ['wrong type', { sha: BASE }], ['short sha', BASE.slice(0, 39)], ['upper case', BASE.toUpperCase()]]) {
    const w = greenWorld(); setPath(w, 'branch.commit.sha', v);
    const c = child(t, { world: w });
    const r = await c.run();
    assert.deepEqual([r.outcome, codes(r.failures).includes('base_tip_unreadable'), mergeCalls(c.worldFile).length], ['held', true, 0], `tip ${how}: ${JSON.stringify(r.failures)}`);
  }
  // a merge_queue rule among malformed rules: the list is unreadable -> a wait, never a merge
  const q = child(t, { world: greenWorld({ rules: [{ type: 'merge_queue' }, null, { type: 5 }] }) });
  assert.deepEqual([(await q.run()).outcome, mergeCalls(q.worldFile).length], ['held', 0]);
  // mergeable_state absent or of the wrong type is a wait before the marker, never a merge
  for (const v of [undefined, null, 5]) {
    const w = greenWorld(); setPath(w, 'pr.mergeable_state', v);
    const c = child(t, { world: w });
    assert.deepEqual([(await c.run()).outcome, mergeCalls(c.worldFile).length], ['held', 0], `mergeable_state ${JSON.stringify(v)}`);
  }
});

test('after the marker only a DEFINITE allow-listed refusal is benign', async (t) => {
  const run = async (world) => { const c = child(t, { world }); return { r: await c.run(), c }; };
  // a timeout (status null) or an unlisted error is NOT a refusal: it stays unconfirmed (ambiguous -> probes)
  for (const merge of ['timeout', 'refuse_unlisted']) {
    const x = await run({ merge });
    assert.deepEqual([x.r.acted, x.r.outcome, existsSync(`${x.c.inputFile}.acting`), mergeCalls(x.c.worldFile).length], [true, 'unconfirmed', true, 1], `${merge}: ambiguous, the marker kept, one merge call`);
  }
  const listed = await run({ merge: 'refuse_static' });
  assert.deepEqual([listed.r.outcome, listed.r.refusal, mergeCalls(listed.c.worldFile).length], ['provider_refused', 'GraphQL: Pull Request is not mergeable (mergePullRequest)', 1], 'an allow-listed GitHub refusal, its message kept');
  // a listed refusal text after the merge actually applied on the same head: the read decides -> merged, never benign
  const applied = await run({ merge: 'apply_then_refuse' });
  assert.deepEqual([applied.r.acted, applied.r.outcome, applied.r.merge_commit_sha, mergeCalls(applied.c.worldFile).length], [true, 'merged', MERGED, 1]);
  // a listed refusal text with the PR closed unmerged, or the head moved: never benign
  const closed = await run({ merge: 'close_then_refuse' });
  assert.deepEqual([closed.r.outcome, codes(closed.r.failures)], ['head_moved', ['head_moved']]);
  const moved = await run({ merge: 'refuse_moved' });
  assert.deepEqual([moved.r.outcome, codes(moved.r.failures)], ['head_moved', ['head_moved']]);
  // pure: only an integer non-zero exit, no timeout, no signal, no spawn error, with an allow-listed message is definite
  const { definiteRefusal } = await import('./merge-ops.mjs');
  const R = { status: 1, stderr: 'Base branch was modified', timedOut: false, signal: null, error: null };
  assert.equal(definiteRefusal(R), true);
  for (const [why, over] of [['status null', { status: null }], ['status 0', { status: 0 }], ['timeout', { timedOut: true }], ['signal', { signal: 'SIGKILL' }],
    ['spawn error', { error: 'ENOENT' }], ['unknown stderr', { stderr: 'HTTP 502: Bad Gateway' }], ['empty stderr', { stderr: '' }]])
    assert.equal(definiteRefusal({ ...R, ...over }), false, why);
});

test('round 2: the latest run per workflow decides (an older red run superseded by a green one does not prevent)', async (t) => {
  const red = { id: 800, name: 'ci', workflow_id: 5, event: 'pull_request', run_attempt: 1, head_sha: HEAD, status: 'completed', conclusion: 'failure' };
  const green = { ...red, id: 900, conclusion: 'success' };
  const r = await child(t, { world: { runs: [red, green] } }).run();
  assert.equal(r.outcome, 'merged', JSON.stringify(r.failures));
  const r2 = await child(t, { world: { runs: [{ ...green, id: 800 }, { ...red, id: 900 }] } }).run();
  assert.equal(r2.outcome, 'prevented', 'a newer red is never hidden by an older green');
});

test('MAJOR-2: a completed head workflow RUN with a red conclusion and no check runs is red: alone prevented, beside a green workflow never merged', async (t) => {
  const run = (over) => child(t, { world: over }).run();
  const sfRun = { id: 950, name: 'ci', run_attempt: 1, head_sha: HEAD, status: 'completed', conclusion: 'startup_failure' };
  const alone = await run({ check_runs: [], runs: [sfRun], jobs: {} });
  assert.deepEqual([alone.outcome, alone.failures.find((f) => f.code === 'ci_failed')?.detail], ['prevented', 'workflow:ci'], JSON.stringify(alone.failures));
  const beside = await run({ runs: [{ id: 900, run_attempt: 1, status: 'completed', conclusion: 'success', head_sha: HEAD, name: 'ok' }, sfRun] });
  assert.equal(beside.outcome, 'prevented', JSON.stringify(beside.failures));
  const otherHead = await run({ runs: [{ id: 900, run_attempt: 1, status: 'completed' }, { ...sfRun, head_sha: BASE }] });
  assert.equal(otherHead.outcome, 'merged', 'a red run of another head is not this head');
});

test('child: every condition holds -> exactly one merge command with the exact argv, confirmed by reconcile', async (t) => {
  const c = child(t);
  const r = await c.run();
  assert.deepEqual([r.acted, r.outcome, r.merge_commit_sha, r.method], [true, 'merged', MERGED, 'merge'], JSON.stringify(r.failures));
  assert.deepEqual(mergeCalls(c.worldFile), [['pr', 'merge', '7', '--repo', REPO, '--merge', '--match-head-commit', HEAD]]);
  assert.ok(existsSync(`${c.inputFile}.acting`), 'the durable marker precedes the merge command');
  assert.ok(calls(c.worldFile).every((a) => a[0] === 'api' ? true : a[1] === 'merge'), 'every other call is a read-only api read');
});

test('child: each mandatory condition failed in turn -> not merged, the condition named, no merge command', async (t) => {
  const BILLING = "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";
  const billing = (w) => { w.check_runs[0].conclusion = 'failure'; w.check_runs[0].output.annotations_count = 1; w.check_runs[0].completed_at = w.check_runs[0].started_at;
    Object.assign(w.jobs['900-1'][0], { conclusion: 'failure', steps: [], runner_name: '', completed_at: w.jobs['900-1'][0].started_at }); w.annotations['501'] = [{ message: BILLING }]; return w; };
  const cases = [
    ['security/review: last review FAIL', { state: { review_chain: [{ kind: 'original', outcome: 'FAIL', candidate_id: X }] } }, 'review_not_passed', 'prevented'],
    ['stale review after a base move', { world: { pr: { ...greenWorld().pr, base: { ref: 'main', sha: 'f'.repeat(40), repo: { full_name: REPO } } } } }, 'base_moved', 'prevented'],
    ['gate red', { state: { local_proof: { candidate_id: X, commands: [{ name: 'db', result: 'fail', exit_code: 1 }] } } }, 'local_gates_not_green', 'prevented'],
    ['CI red', { world: (() => { const w = greenWorld(); w.check_runs[0].conclusion = 'failure'; w.jobs['900-1'][0].conclusion = 'failure'; w.jobs['900-1'][0].steps[0].conclusion = 'failure'; return w; })() }, 'ci_failed', 'prevented'],
    ['CI neither green nor a qualified equivalent (billing)', { world: billing(greenWorld()) }, 'ci_billing_blocked', 'held'],
    ['stale evidence (engine state moved)', { input: { state_sha256: '0'.repeat(64) } }, 'engine_state_moved', 'held'],
    ['B59: the state moved AND carries a hard engine failure (a gate in flight): still only a hold', { input: { state_sha256: '0'.repeat(64) }, state: { local_proof: { candidate_id: null, commands: [{ name: 'db', result: 'pass', exit_code: 0 }] } } }, 'engine_state_moved', 'held'],
    ['B59: an open proof failure of X read right before the act', { state: { proof_failures: [{ id: 'proof-failure-1-x', candidate_id: X, merge_base: null, failed: [{ name: 'db', class: 'verification' }] }] } }, 'proof_not_holding', 'held'],
    ['open current-stage obligation', { state: { stage: { stages: ['merge'], merge_stage: 'merge', obligations: [{ row: 'R1', deferred_stage: 'merge', status: 'open' }] } } }, 'current_stage_obligation_open', 'prevented'],
    ['deploy coupling undetermined (org required workflows)', { world: { rules: [{ type: 'workflows' }] } }, 'deploy_coupling_undetermined', 'needs_owner_authority'],
    ['deploy coupling unreadable (fail closed)', { world: { fail: { [`repos/${REPO}/environments`]: true } } }, 'deploy_coupling_unreadable', 'held'],
    ['worktree head is not the PR head', { git: (cwd, args) => ({ status: 0, stdout: args[0] === 'rev-parse' ? 'f'.repeat(40) : '' }) }, 'worktree_head_mismatch', 'prevented'],
    ['worktree dirty outside the exclusions', { git: (cwd, args) => ({ status: 0, stdout: args[0] === 'rev-parse' ? HEAD : ' M src/a.js\0?? .specs/x.md\0' }) }, 'worktree_not_clean', 'prevented'],
    ['second opinion not a PASS', { state: { review_chain: [{ kind: 'original', outcome: 'PASS', candidate_id: X, second_opinion_route: 'codex', second_opinion_outcome: 'FAIL' }] } }, 'second_opinion_pass_unproven', 'prevented'],
    ['migration order', { input: { classes: ['migrations'], ticket: { key: 'T1', worktree: '/wt', run_id: 'r', deps: ['T0'] } } }, 'migration_order_pending', 'held'],
    ['no allowed merge method', { world: { repo_settings: { allow_merge_commit: false, allow_squash_merge: false, allow_rebase_merge: true } } }, 'merge_method_unavailable', 'prevented'],
    ['head commit is not the reviewed candidate (HEAD matches, tree clean)', { candidate: () => ({ candidate_id: 'another' }) }, 'candidate_not_head', 'prevented'],
    ['one green check while another run of the head is still in progress', { world: { runs: [{ id: 900, run_attempt: 1, status: 'completed' }, { id: 901, run_attempt: 1, status: 'in_progress' }] } }, 'ci_runs_in_progress', 'held'],
    ['a required check (ruleset) is absent', { world: { rules: [{ type: 'required_status_checks', ruleset_id: 1, parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'lint' }] } }] } }, 'required_check_missing', 'held'],
    ['a required check (classic protection) is absent', { world: { rules: [], branch: { name: 'main', protected: true, commit: { sha: BASE }, protection: { required_status_checks: { enforcement_level: 'non_admins', contexts: ['e2e'], checks: [] } } } } }, 'required_check_missing', 'held'],
    ['a merge queue is required', { world: { rules: [{ type: 'merge_queue' }] } }, 'merge_queue_unsupported', 'prevented'],
  ];
  for (const [label, over, code, outcome] of cases) {
    const c = child(t, over);
    const r = await c.run();
    assert.equal(r.acted, false, label);
    assert.ok(codes(r.failures).includes(code), `${label}: ${JSON.stringify(codes(r.failures))}`);
    assert.equal(r.outcome, outcome, label);
    assert.deepEqual(mergeCalls(c.worldFile), [], `${label}: no merge command`);
    assert.ok(!existsSync(`${c.inputFile}.acting`), `${label}: no marker`);
  }
});

test('child: lost response -> reconcile confirms (no second merge); queue/ack without a merge and an unconfirmed result are never success', async (t) => {
  const lost = child(t, { world: { merge: 'lost' } }); // the merge applied, the CLI failed and the next read failed once
  const r1 = await lost.run();
  assert.deepEqual([r1.acted, r1.outcome], [true, 'unconfirmed'], 'the CLI error and a failed read never prove not-applied');
  assert.equal(mergeCalls(lost.worldFile).length, 1);
  const p = await runProbe({ repo: REPO, number: 7, head_sha: HEAD }, { gh: fakeGh(lost.worldFile) });
  assert.deepEqual([p.outcome, p.merge_commit_sha], ['merged', MERGED], 'a later read-only probe confirms it');
  assert.equal(mergeCalls(lost.worldFile).length, 1, 'never a second merge');
  const q = child(t, { world: { merge: 'queue' } });
  const r2 = await q.run();
  assert.deepEqual([r2.acted, r2.outcome], [true, 'unconfirmed'], 'exit 0 before a real merge is not success');
  assert.equal((await runProbe({ repo: REPO, number: 7, head_sha: HEAD }, { gh: fakeGh(q.worldFile) })).outcome, 'indeterminate');
  const moved = child(t, { world: { merge: 'refuse_moved' } }); // the head moved between evaluation and act: --match-head-commit refuses
  const r3 = await moved.run();
  assert.deepEqual([r3.acted, r3.outcome, codes(r3.failures)], [true, 'head_moved', ['head_moved']], 'prevented, not an error loop');
  const done = child(t, { world: { pr: { ...greenWorld().pr, merged: true, state: 'closed', merge_commit_sha: MERGED } } });
  const r4 = await done.run();
  assert.deepEqual([r4.acted, r4.outcome], [false, 'merged_externally'], 'an already merged PR is recorded, never merged again');
  assert.deepEqual(mergeCalls(done.worldFile), []);
  const v = child(t, { input: { mode: 'validate' } });
  const r5 = await v.run();
  assert.deepEqual([r5.acted, r5.outcome, r5.failures], [false, 'validated', []], 'Owner Merge validates, never merges');
  assert.deepEqual(mergeCalls(v.worldFile), []);
});

// ------------------------------------------------------------------------------------------------- the supervisor (real children)

/** A wave of tickets at owner_publish with real worktrees (git), seeded PR-6a publication records and a fake gh on PATH. */
async function wave(t, tickets, { strategy = 'automatic', world = {}, publication = 'pull_request', deployment, authorizedEnvironment, linked = false } = {}) {
  let dir;
  // registered BEFORE the directory's removal (hooks run in order): a failing test must never leave a detached op group (a trigger runner,
  // a gated deployment command) running; they own files in `dir`, and removing it under them is the ENOTEMPTY teardown failure
  t.after(() => {
    if (!dir) return; // the setup failed before the directory existed
    const live = Object.values(journal(dir)?.ops ?? {}).filter((o) => o.pgid && o.state !== 'recorded');
    for (const o of live) { try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } } // every group, even when one is already gone
    const end = Date.now() + 5000; // and wait until they are gone: nothing may still own files when the directory is removed
    while (live.some((o) => groupAlive(o.pgid) !== false) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  });
  dir = tmp(t, 'mo-sup-');
  makeWorld(dir, tickets.map((x) => ({ key: x.key, deps: x.deps })), { merge_strategy: strategy, publication: publication ?? undefined, deployment });
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  if (authorizedEnvironment !== undefined) manifest.authorized_environment = authorizedEnvironment;
  for (const [i, x] of tickets.entries()) if (x.merge_class !== null) manifest.tickets[i].merge_class = x.merge_class ?? STD;
  for (const [i, x] of tickets.entries()) if (x.tracker_sync !== undefined) manifest.tickets[i].tracker_sync = x.tracker_sync;
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  const bin = installFakeGh(dir);
  const heads = {}, cands = {};
  for (const [i, x] of tickets.entries()) {
    const wt = manifest.tickets[i].worktree;
    const g = (...a) => { const r = spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    if (linked) { // a real linked work tree of a separate main checkout: the shape the Factory's own cleanup is for
      const main = `${wt}-main`, m = (...a) => { const r = spawnSync('git', ['-C', main, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
      mkdirSync(main); m('init', '-q', '-b', 'main'); writeFileSync(join(main, 'a.txt'), x.key); m('add', 'a.txt'); m('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'c');
      const remote = `${wt}-remote.git`; // the branch is gone from the remote (the merge deleted it): cleanup then relies on the recorded merge
      spawnSync('git', ['init', '-q', '--bare', remote]); m('remote', 'add', 'origin', remote);
      rmSync(wt, { recursive: true, force: true }); m('worktree', 'add', '-q', '-b', manifest.tickets[i].branch, wt);
      t.after(() => { rmSync(main, { recursive: true, force: true }); rmSync(remote, { recursive: true, force: true }); });
    } else { g('init', '-q', '-b', 'main'); writeFileSync(join(wt, 'a.txt'), x.key); g('add', 'a.txt'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'c'); }
    heads[x.key] = g('rev-parse', 'HEAD');
    // the engine's own candidate id of the clean head commit (base HEAD: an empty change set) is the reviewed candidate
    const cand = JSON.parse(spawnSync(process.execPath, [join(HERE, 'candidate-id.mjs'), '--repo', wt, '--base', 'HEAD', '--exclude', '.specs'], { encoding: 'utf8' }).stdout).candidate_id;
    // a repository-identity-bound run (PR-6a publishTarget): the pinned base names the remote, the github.com identity, the ref
    writeState(dir, x.key, JSON.parse(JSON.stringify(greenState({ base: { remote: 'origin', identity: `github.com/${REPO}`, ref: 'main', merge_base: MB }, run_id: `run-${x.key}`, ...x.state })).replaceAll(`"${X}"`, JSON.stringify(cand))));
    cands[x.key] = cand;
    const w = greenWorld({ ...world, ...x.world });
    const set = (o) => JSON.parse(JSON.stringify(o).replaceAll(HEAD, heads[x.key]));
    writeFileSync(join(dir, `gh-${x.key}.json`), JSON.stringify(set(w)));
  }
  // PR-6a's recorded publication ops (publish-ops.mjs: commit, push, pr of the reviewed candidate, outcome published), so the
  // real publishStep -> mergeStep path runs; a ticket without them is still publishing (its commit child parks) and never armed
  if (publication) await withJournal(journalPaths(join(dir, 'journal'), WAVE_ID), WAVE_ID, async (J) => {
    for (const x of tickets) if (x.published !== false) {
      const rec = (op, result) => { const id = opId('rtest', x.key, op, `c${cands[x.key]}`); J.doc.ops[id] = { op_id: id, ticket: x.key, op, gen: `c${cands[x.key]}`, kind: 'launch', spec_kind: 'publish', state: 'recorded', result: { outcome: 'published', ...result } }; };
      rec('commit', { how: 'adopted', commit: heads[x.key] });
      rec('push', { how: 'done', oid: heads[x.key] });
      rec('pr', { how: 'done', number: 7, url: null });
    }
    await J.commit();
  });
  return { dir, heads };
}
/** One fake-gh world per ticket: the child reads FAKE_GH from its env, so each ticket's env points at its own world. */
const deps = (dir, over = {}) => worldDeps(dir, { readManifest: () => ({ ok: true, manifest: JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')), digest: worldDeps(dir).verifyWave().digest, problems: [] }),
  stateFile: (t) => join(dir, 'state', `${t.key}.json`),
  // ASTF-152: the fake worktrees have no remote: the repository the work tree names is the one the run is pinned to (read from the world's state)
  publishIdentity: (wt) => ({ ok: true, identity: JSON.parse(readFileSync(join(dir, 'state', `${basename(wt)}.json`), 'utf8')).base?.identity ?? `github.com/${REPO}` }), // an unpinned run: the work tree's origin
  env: { ...process.env, SUP_WORLD: dir, PATH: `${join(dir, 'bin')}:${process.env.PATH}` }, ...over });

test('supervisor, Automatic Merge: only the all-green ticket merges; each other ticket is prevented or parked alone; no publication -> not armed', { skip: SKIP }, async (t) => {
  const { dir } = await wave(t, [
    { key: 'T1', world: { environments: ['production'] } },              // unrestricted -> merged
    { key: 'T2', world: { rules: [{ type: 'workflows' }] } },            // deploy coupling undetermined -> needs-owner-authority
    { key: 'T3', world: { rules: [{ type: 'workflows' }] } },            // the same, independently
    { key: 'T4', state: { local_proof: { candidate_id: X, commands: [{ name: 'db', result: 'fail', exit_code: 1 }] } } }, // proof red -> never SHIP_READY (B59)
    { key: 'T5', published: false },                                     // PR-6a has not recorded push + PR -> never armed
  ], { deployment: [{ repo: 'other/repo', environment: 'staging', workflow: 'deploy.yml' }] });
  const J = await runWith(dir);
  assert.equal(J.ship_ready.T1?.merge, 'merged', JSON.stringify(J.ship_ready));
  assert.equal(J.ship_ready.T1.merge_commit_sha, MERGED);
  assert.equal(J.ship_ready.T2.merge, 'needs-owner-authority');
  assert.deepEqual(J.ship_ready.T2.reasons, ['deploy_coupling_undetermined']);
  assert.equal(J.ship_ready.T3.merge, 'needs-owner-authority');
  // B59 (ASTF-183): a failing local proof is never published (publish-ops) nor accepted as SHIP_READY, so T4 never reaches merge; merge-ops' own
  // local_gates_not_green stays covered by the pure merge preconditions tests
  assert.equal(J.ship_ready.T4, undefined, 'a failing proof is never ship-ready-recorded');
  assert.ok(!Object.values(J.ops).some((o) => o.ticket === 'T4' && o.op.startsWith('merge')), 'no merge op on a failing proof');
  assert.equal(J.ship_ready.T5, undefined, 'a held ticket is not ship-ready-recorded: it is stepped again every tick');
  assert.ok(!Object.values(J.ops).some((o) => o.ticket === 'T5' && o.op.startsWith('merge')), 'no merge op without the publication');
  assert.equal(J.binding.merge_strategy, 'automatic', 'the run is never switched to Owner Merge');
  assert.deepEqual(perTicketMerges(dir), { T1: 1 }, 'exactly one merge command, for T1 only');
  // B59: this fake `next` says owner_publish for T4 although its proof failed (the real `next` never does on the same state): the
  // proof refusal is read as a gate in flight between the two reads and PARKED, re-checked every tick, never journal-Blocked
  assert.deepEqual(J.blocked, {}, 'nothing is journal-Blocked');

  await runWith(dir, 3);
  assert.deepEqual(perTicketMerges(dir), { T1: 1 }, 'idempotent: later ticks never merge again');
});

test('initial Automatic Merge respects the environment bound to the wave', { skip: SKIP }, async t => {
  const { dir } = await wave(t, [
    { key: 'T1', world: { environments: ['production'] } },
    { key: 'T2', world: { environments: ['staging'] } },
  ], { authorizedEnvironment: 'staging' });
  const J = await runWith(dir);
  assert.deepEqual(perTicketMerges(dir), { T2: 1 });
  assert.equal(J.ship_ready.T1?.merge, 'needs-owner-authority');
  assert.deepEqual(J.ship_ready.T1.reasons, ['deploy_coupling_undetermined']);
  assert.equal(J.ship_ready.T2?.merge, 'merged');
  const manifest = deps(dir).readManifest().manifest;
  delete manifest.authorized_environment;
  writeFileSync(opts(dir).manifestPath, JSON.stringify(manifest));
  const resumed = await tick(opts(dir), deps(dir));
  assert.equal(resumed.out.code, 'wave_plan_changed');
  assert.deepEqual(perTicketMerges(dir), { T2: 1 });
});

test('explicit mid-run Automatic Merge stays ticket-bound and keeps proof, publication and CI gates', { skip: SKIP }, async t => {
  const { dir } = await wave(t, [{ key: 'T1', world: { environments: ['staging'] } }, { key: 'T2' }, { key: 'T3' },
    { key: 'T4', state: { local_proof: { candidate_id: X, commands: [{ name: 'db', result: 'fail', exit_code: 1 }] } } },
    { key: 'T5', world: { rules: [{ type: 'workflows' }] } },
    { key: 'T6', world: { environments: ['production'] } }], { strategy: 'owner' });
  const m = deps(dir).readManifest();
  const choose = (ticket, decision = 'automatic-merge') => supervisorMain(['owner-decision', '--wave', opts(dir).manifestPath,
    '--state-dir', opts(dir).stateDir, '--ticket', ticket, '--decision', decision, ...(decision === 'automatic-merge' ? ['--environment', 'staging'] : [])], deps(dir));
  assert.equal((await choose('T1')).out.code, 'owner_delivery_unavailable', 'legacy wave');
  m.manifest.schema = 'ship-ticket-wave-v2';
  writeFileSync(opts(dir).manifestPath, JSON.stringify(m.manifest));
  assert.equal((await choose('T1')).out.code, 'owner_decision_unbound');
  await withJournal(journalPaths(opts(dir).stateDir, WAVE_ID), WAVE_ID, async J => {
    J.doc.binding = { manifest_digest: deps(dir).readManifest().digest, merge_strategy: 'owner', publication: 'pull_request', review_routes: m.manifest.review_routes };
    await J.commit();
  });
  for (const k of ['T1', 'T1', 'T3', 'T4', 'T5', 'T6']) { const r = await choose(k); assert.equal(r.code, 0, JSON.stringify(r.out)); }
  assert.equal((await choose('T3', 'owner-merge')).code, 0);
  const J = await runWith(dir);
  assert.equal(J.binding.merge_strategy, 'owner');
  assert.equal(J.ship_ready.T1?.merge, 'merged');
  for (const k of ['T2', 'T3']) assert.equal(J.ship_ready[k]?.merge, 'awaiting_owner_merge');
  assert.equal(J.ship_ready.T4, undefined);
  assert.equal(J.ship_ready.T5?.merge, 'needs-owner-authority');
  assert.equal(J.ship_ready.T6?.merge, 'needs-owner-authority');
  assert.match(JSON.stringify(J.ship_ready.T6), /deploy_coupling_undetermined/);
  assert.deepEqual(perTicketMerges(dir), { T1: 1 });
  assert.equal((await choose('T1', 'owner-merge')).out.code, 'delivery_already_started');
});

test('supervisor, Owner Merge: the PR is validated and recorded awaiting_owner_merge; the Factory never merges', { skip: SKIP }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }], { strategy: 'owner' });
  const J = await runWith(dir);
  assert.equal(J.ship_ready.T1.merge, 'awaiting_owner_merge');
  assert.deepEqual(J.ship_ready.T1.validation, { failures: [] }, 'validated green');
  assert.equal(J.ship_ready.T1.publication.pr.number, 7, 'the ship-ready record keeps PR-6a\'s publication');
  assert.deepEqual(perTicketMerges(dir), {});
  const b = await wave(t, [{ key: 'T2', published: false }], { strategy: 'owner', publication: null }); // no publication authorized
  const Jb = await runWith(b.dir, 2);
  assert.equal(Jb.ship_ready.T2.merge, 'awaiting_owner_merge');
  assert.equal(Jb.ship_ready.T2.validation, undefined, 'a wave without publication keeps the pre-PR-6b record exactly');
  assert.equal(Jb.ship_ready.T2.publication, undefined);
});

test('supervisor: lost response after the merge -> ambiguous -> a read-only probe reconciles it; never a second merge', { skip: SKIP }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1', world: { merge: 'lost' } }]);
  const J = await runWith(dir);
  const m = Object.values(J.ops).find((o) => o.op === 'merge');
  assert.equal(m.state, 'recorded');
  assert.deepEqual([m.result.outcome, m.result.via], ['merged', 'reconcile']);
  assert.equal(J.ship_ready.T1.merge, 'merged');
  assert.equal(Object.values(J.ops).filter((o) => o.op === 'merge.probe').length, 1);
  assert.deepEqual(perTicketMerges(dir), { T1: 1 });
  assert.deepEqual(J.ship_ready.T1.deploy_obligations, [], 'ASTF-154: the child\'s determined reading survives reconciliation (never turned into unknown)');
  const s = await wave(t, [{ key: 'T1', world: { merge: 'lost', environments: ['staging'] } }]);
  assert.deepEqual((await runWith(s.dir)).ship_ready.T1.deploy_obligations, ['staging']);
});

/** A wave whose tickets marked `shared` read ONE base tip (an applied merge advances it, as on GitHub). */
async function sharedWave(t, tickets) {
  const w = await wave(t, tickets.map((x) => (x.shared ? { ...x, world: { ...x.world, shared_base: '@SHARED' } } : x)));
  for (const x of tickets) if (x.shared) { const f = join(w.dir, `gh-${x.key}.json`); writeFileSync(f, readFileSync(f, 'utf8').replaceAll('"@SHARED"', JSON.stringify(join(w.dir, 'base-tip')))); }
  return w;
}
const claimsLeft = (dir) => { try { return readdirSync(join(journalPaths(join(dir, 'journal'), WAVE_ID).dir, 'merge-claims')); } catch { return []; } };
const opOf = (J, key) => Object.values(J.ops).find((o) => o.op === 'merge' && o.ticket === key);

test('act claim: two (and three) same-base tickets green in the SAME tick: exactly one merge, every other one prevented base_moved; no claim residue, no Block (POSIX; skipped on Windows)', { skip: SKIP, timeout: 900000 }, async (t) => {
  // one end-to-end run each for two and three tickets (the interleavings are decided deterministically by the claim tests below)
  {
    const { dir } = await sharedWave(t, [{ key: 'T1', shared: true }, { key: 'T2', shared: true }]);
    const J = await runWith(dir, 8);
    const outcomes = ['T1', 'T2'].map((k) => J.ship_ready[k]?.merge).sort();
    assert.deepEqual(outcomes, ['merged', 'prevented'], JSON.stringify(J.ship_ready));
    const loser = ['T1', 'T2'].find((k) => J.ship_ready[k].merge === 'prevented');
    assert.ok(J.ship_ready[loser].failures.some((f) => f.code === 'base_moved'), JSON.stringify(J.ship_ready[loser]));
    assert.equal(Object.values(perTicketMerges(dir)).reduce((a, b) => a + b, 0), 1, 'one merge call');
    assert.deepEqual([J.blocked, claimsLeft(dir)], [{}, []]);
  }
  const { dir } = await sharedWave(t, [{ key: 'T1', shared: true }, { key: 'T2', shared: true }, { key: 'T3', shared: true }]);
  const J = await runWith(dir, 10);
  assert.deepEqual(['T1', 'T2', 'T3'].map((k) => J.ship_ready[k]?.merge).sort(), ['merged', 'prevented', 'prevented'], JSON.stringify(J.ship_ready));
  assert.equal(Object.values(perTicketMerges(dir)).reduce((a, b) => a + b, 0), 1);
  assert.deepEqual(claimsLeft(dir), []);
});

test('ASTF-135 round 2: a prevention that a confirmed base move explains (base_moved with the old head not mergeable) is recovered on a succession run, never terminal; any other hard failure stays terminal', async () => {
  const H = 'a'.repeat(40), t = { key: 'T1', run_id: 'run-T1' };
  const published = { candidate: 'c'.repeat(64), commit: H, pushed: { remote: 'origin', ref: 'refs/heads/feat/T1', oid: H }, pr: { repo: 'o/r', number: 7, url: null, base: 'main' } };
  const step = async (failures, succession) => {
    const id = `r:T1:merge:h${H}.a1`;
    const J = { doc: { ops: { [id]: { op_id: id, ticket: 'T1', op: 'merge', gen: `h${H}.a1`, state: 'recorded', result: { acted: false, outcome: 'prevented', failures } } }, ship_ready: {}, blocked: {} }, commit: async () => {} };
    const ctx = { strategy: 'automatic', manifest: { merge_strategy: 'automatic', tickets: [t] }, repo: () => 'r' };
    const r = await mergeStep(J, ctx, t, { seq: 3, config: succession ? { succession: { version: 1 } } : {} }, published);
    return { r, rec: J.doc.ship_ready.T1 };
  };
  const h = (code) => ({ code, kind: 'hard', detail: null });
  const both = [h('base_moved'), h('pr_not_mergeable'), { code: 'deploy_coupling_unreadable', kind: 'pending', detail: null }];
  assert.deepEqual([(await step(both, true)).r.parked, (await step(both, true)).rec], ['base_moved', undefined], 'recovered: no terminal record');
  assert.equal((await step(both, false)).rec?.merge, 'prevented', 'without succession: the owner\'s, as before');
  // ASTF-156: a red head on a moved base follows the base first, in either delivery mode; its new head's CI decides
  const red = [h('base_moved'), h('ci_failed')];
  assert.deepEqual([(await step(red, true)).r.parked, (await step(red, true)).rec], ['base_moved', undefined]);
  const manual = async (failures) => {
    const id = `r:T1:merge.validate:h${H}.v`;
    const J = { doc: { ops: { [id]: { op_id: id, ticket: 'T1', op: 'merge.validate', gen: `h${H}.v`, state: 'recorded', result: { outcome: 'validated', failures } } }, ship_ready: {}, blocked: {} }, commit: async () => {} };
    const r = await mergeStep(J, { strategy: 'manual', manifest: { merge_strategy: 'manual', tickets: [t] }, repo: () => 'r' }, t, { seq: 3, config: { succession: { version: 1 } } }, published);
    return [r.parked, J.doc.ship_ready.T1];
  };
  assert.deepEqual(await manual([...red, h('mergeable_state:behind')]), ['base_moved', undefined]);
  assert.equal((await step([h('base_moved'), h('head_moved')], true)).rec?.merge, 'prevented', 'a failure the move does not explain stays terminal');
  assert.equal((await step([h('pr_not_mergeable')], true)).rec?.merge, 'prevented', 'not mergeable without a confirmed base move stays terminal');
});

test('ASTF-135: on a SUCCESSION run the sibling prevented only by base_moved is not terminal: no ship-ready record, the ticket stays stepped (parked base_moved) tick after tick, journal intact (POSIX; skipped on Windows)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await sharedWave(t, [{ key: 'T1', shared: true }, { key: 'T2', shared: true }]);
  const unread = { baseTip: () => ({ ok: false, code: 'base_tip_unreadable', reason: 'test: the remote is not read here' }) }; // the drift check cannot see the move: mergeStep alone decides
  const prevented = (J, k) => Object.values(J.ops).some((o) => o.op === 'merge' && o.ticket === k && o.result?.outcome === 'prevented' && o.result.failures.filter((f) => f.kind !== 'pending').every((f) => f.code === 'base_moved'));
  let J = null, r = null, seen = 0, flipped = false;
  for (let i = 0; i < 16 && seen < 2; i++) {
    for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid && o.state !== 'recorded') await waitFor(() => groupAlive(o.pgid) === false, `op ${o.op_id} group gone`);
    // the runs are succession runs from the moment their merge children have run (before the tick that settles them)
    if (!flipped && Object.values(journal(dir)?.ops ?? {}).some((o) => o.op === 'merge')) {
      for (const k of ['T1', 'T2']) { const f = join(dir, 'state', `${k}.json`), s = JSON.parse(readFileSync(f, 'utf8')); writeState(dir, k, { ...s, config: { ...s.config, succession: { version: 1 } } }); }
      flipped = true;
    }
    r = await tick(opts(dir), deps(dir, { env: { ...deps(dir).env, FAKE_GH_DIR: dir }, ...unread }));
    J = journal(dir);
    if (['T1', 'T2'].some((k) => prevented(J, k))) seen++; // two ticks after the prevention was recorded
  }
  const loser = ['T1', 'T2'].find((k) => prevented(J, k));
  assert.ok(loser, JSON.stringify([J.ship_ready, Object.values(J.ops).filter((o) => o.op === 'merge').map((o) => [o.ticket, o.state, o.result])]));
  assert.equal(J.ship_ready[loser], undefined, `no terminal record for the loser: ${JSON.stringify(J.ship_ready[loser])}`);
  assert.equal(r.out.tickets[loser]?.parked, 'base_moved', `still stepped after it: ${JSON.stringify(r.out.tickets[loser])}`);
  assert.deepEqual([J.blocked, perTicketMerges(dir)[loser] ?? 0], [{}, 0]);
});

test('act claim: a merely WAITING sibling (mergeable_state blocked, or CI in progress) holds NOBODY: the green ones merge; it later sends onto the moved base -> prevented base_moved (POSIX; skipped on Windows)', { skip: SKIP, timeout: 300000 }, async (t) => {
  for (const wait of [{ pr: { ...greenWorld().pr, mergeable_state: 'blocked' } }, { runs: [{ id: 900, run_attempt: 1, status: 'completed' }, { id: 901, run_attempt: 1, status: 'in_progress' }] }]) {
    const { dir } = await sharedWave(t, [{ key: 'T1', shared: true, world: wait }, { key: 'T2', shared: true }, { key: 'T3' }]);
    const J = await runWith(dir, 8);
    assert.deepEqual([J.ship_ready.T2?.merge, J.ship_ready.T3?.merge], ['merged', 'merged'], JSON.stringify(J.ship_ready));
    // T1 never sent: it is still waiting, or its next run already saw the base T2 moved (prevented base_moved, revalidation)
    assert.ok(J.ship_ready.T1 === undefined || J.ship_ready.T1.failures.some((x) => x.code === 'base_moved'), JSON.stringify(J.ship_ready.T1));
    // the human clears T1's condition: it now acts and sees the base T2 moved -> prevented base_moved (revalidation), never a merge
    const f = join(dir, 'gh-T1.json'), W = JSON.parse(readFileSync(f, 'utf8'));
    W.pr.mergeable_state = 'clean'; W.runs = [{ id: 900, run_attempt: 1, status: 'completed' }]; writeFileSync(f, JSON.stringify(W));
    const J2 = await runWith(dir, 6);
    assert.equal(J2.ship_ready.T1?.merge, 'prevented', JSON.stringify(J2.ship_ready.T1));
    assert.ok(J2.ship_ready.T1.failures.some((x) => x.code === 'base_moved'));
    assert.deepEqual([perTicketMerges(dir), J2.blocked, claimsLeft(dir)], [{ T2: 1, T3: 1 }, {}, []]);
  }
});

test('supervisor: the merge child dies after its marker -> ambiguous, read-only probes counted past MAX_PROBES (D11: no count Block); never replayed; its claim holds a same-base sibling as a journal-visible WAIT; other base or repo unaffected (POSIX; skipped on Windows)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const rel = { remote: 'origin', identity: `github.com/${REPO}`, ref: 'release', sha: BASE, merge_base: MB };
  const OTHER = 'other-owner/other-repo';
  const oth = { remote: 'origin', identity: `github.com/${OTHER}`, ref: 'main', sha: BASE, merge_base: MB };
  const { dir } = await wave(t, [
    { key: 'T1', world: { merge: 'kill_parent' } },
    { key: 'T2', world: { runs: [{ id: 900, run_attempt: 1, status: 'completed' }, { id: 901, run_attempt: 1, status: 'in_progress' }] } }, // same repo + base: CI first, then held
    { key: 'T3', state: { base: rel, ship_ready: { ...greenState().ship_ready, base: rel } }, world: { pr: { ...greenWorld().pr, base: { ref: 'release', sha: BASE, repo: { full_name: REPO } } } } }, // other base
    { key: 'T4', state: { base: oth, ship_ready: { ...greenState().ship_ready, base: oth } }, world: { repo: OTHER, pr: { ...greenWorld().pr, base: { ref: 'main', sha: BASE, repo: { full_name: OTHER } } } } }, // other repo, same base name
  ]);
  { const f4 = join(dir, 'gh-T4.json'); writeFileSync(f4, readFileSync(f4, 'utf8').replaceAll(REPO, OTHER)); } // its CI evidence names its own repository
  await runWith(dir, 12); // T1 sends (claim, marker) and dies; T2 is still on its own CI
  const f2 = join(dir, 'gh-T2.json'), W2 = JSON.parse(readFileSync(f2, 'utf8')); W2.runs = [{ id: 900, run_attempt: 1, status: 'completed' }]; writeFileSync(f2, JSON.stringify(W2));
  const J = await runWith(dir, 6);
  const m = opOf(J, 'T1');
  assert.equal(m.state, 'ambiguous');
  assert.equal(J.blocked.T1, undefined, 'a probe count never Blocks');
  const probes = Object.values(J.ops).filter((o) => o.op === 'merge.probe' && o.probe_of === m.op_id);
  assert.ok(probes.length > 3 && new Set(probes.map((o) => o.gen)).size === probes.length, `one new read-only probe op per settle, past the former 3: ${probes.length}`);
  // T1's merge may have landed: its claim is kept, so T2 never merges past it; T2 waits (never Blocked), visible in the journal
  // (the last tick may have re-run the SAME op: intent between runs, acted while its child re-checks)
  assert.deepEqual([J.ship_ready.T2, J.blocked.T2, ['intent', 'acted'].includes(opOf(J, 'T2')?.state), opOf(J, 'T2')?.wait?.cause], [undefined, undefined, true, 'sibling_merge_unsettled'], JSON.stringify(opOf(J, 'T2')));
  assert.match(opOf(J, 'T2').wait.reason, /T1/);
  assert.equal(claimsLeft(dir).length, 1, 'the ambiguous holder keeps its claim');
  assert.deepEqual([J.ship_ready.T3?.merge, J.ship_ready.T4?.merge], ['merged', 'merged'], JSON.stringify([opOf(J, 'T4')?.wait ?? null, J.blocked.T4 ?? null]));
  assert.deepEqual(perTicketMerges(dir), { T1: 1, T3: 1, T4: 1 }, 'the ambiguous merge was attempted once and never replayed; no same-base sibling merge');
});

test('act claim: an unparseable (empty/partial) claim is held by an unknown live holder and survives settle; a stray temp file is no claim (POSIX supervisor launcher; skipped on Windows)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { claimOf } = await import('./merge-ops.mjs');
  for (const content of ['', '{"input":"/w']) { // what a non-atomic create shows between create and write
    const { dir } = await wave(t, [{ key: 'T1' }]);
    const c = claimOf(journalPaths(join(dir, 'journal'), WAVE_ID).dir, REPO, 'main');
    mkdirSync(dirname(c), { recursive: true }); writeFileSync(c, content);
    const J = await runWith(dir, 6);
    assert.deepEqual([existsSync(c), J.ship_ready.T1, opOf(J, 'T1')?.wait?.cause, perTicketMerges(dir), J.blocked], [true, undefined, 'sibling_merge_unsettled', {}, {}], JSON.stringify(content));
  }
  // a temp file left by a crash after its write and before the link: nothing was published, the ticket merges
  const { dir } = await wave(t, [{ key: 'T1' }]);
  const c = claimOf(journalPaths(join(dir, 'journal'), WAVE_ID).dir, REPO, 'main');
  mkdirSync(dirname(c), { recursive: true }); writeFileSync(`${c}.99999.deadbeef.tmp`, JSON.stringify({ input: '/gone', head: HEAD, ticket: 'T9' }));
  const J = await runWith(dir, 6);
  assert.deepEqual([J.ship_ready.T1?.merge, existsSync(c)], ['merged', false]);
});

test('act claim release, by holder state: only a holder that sent nothing or is settled loses its claim; an unreadable claim and a temp file are never touched', async (t) => {
  const { releaseClaims } = await import('./merge-ops.mjs');
  const d = tmp(t, 'mo-release-'), path = join(d, 'merge-claims', 'x.claim');
  mkdirSync(dirname(path), { recursive: true });
  const holder = (over) => ({ o1: { op: 'merge', files: { input: '/in/T1' }, ...over } });
  const kept = (content, ops) => { writeFileSync(path, content); releaseClaims({ paths: { dir: d }, doc: { ops } }); return existsSync(path); };
  const claim = JSON.stringify({ input: '/in/T1', head: HEAD, ticket: 'T1' });
  for (const [why, ops, want] of [
    ['no holder op in the journal', {}, false],
    ['another op\'s input only', holder({ state: 'acted', files: { input: '/in/T9' } }), false],
    ['settled (recorded)', holder({ state: 'recorded' }), false],
    ['re-armed after a wait', holder({ state: 'intent', wait: { cause: 'x' } }), false],
    ['re-armed after named failures', holder({ state: 'intent', failures: [] }), false],
    ['a fresh intent about to launch', holder({ state: 'intent' }), true],
    ['a relaunched intent with a live pid', holder({ state: 'intent', pid: 4242, wait: { cause: 'x' } }), true],
    ['running (acted)', holder({ state: 'acted', pid: 4242 }), true],
    ['ambiguous (a possibly-sent merge)', holder({ state: 'ambiguous' }), true],
  ]) assert.equal(kept(claim, ops), want, why);
  for (const content of ['', '{"input":"/w', '{}', 'null']) assert.equal(kept(content, holder({ state: 'recorded' })), true, `unreadable claim ${JSON.stringify(content)}`);
  rmSync(path);
  writeFileSync(`${path}.99999.deadbeef.tmp`, claim);
  releaseClaims({ paths: { dir: d }, doc: { ops: {} } });
  assert.deepEqual(readdirSync(join(d, 'merge-claims')), ['x.claim.99999.deadbeef.tmp']);
});

test('act claim interleaving: a sibling that claims while the holder runs, or is ambiguous, waits across every settle and wins only after the holder is settled', async (t) => {
  const { takeClaim, releaseClaims } = await import('./merge-ops.mjs');
  const d = tmp(t, 'mo-interleave-'), path = join(d, 'merge-claims', 'x.claim');
  const take = (k) => takeClaim({ claim: path, head_sha: 'h', ticket: { key: k } }, `/in/${k}`);
  const settle = (state) => releaseClaims({ paths: { dir: d }, doc: { ops: { o1: { op: 'merge', files: { input: '/in/T1' }, state } } } });
  assert.equal(take('T1').ok, true);
  for (const state of ['acted', 'ambiguous']) {
    settle(state);
    const r = take('T2');
    assert.equal(r.ok, false, state);
    assert.match(r.reason, /of T1 onto/);
    assert.equal(take('T1').ok, true, `${state}: the holder keeps its own claim`);
  }
  settle('recorded');
  assert.equal(take('T2').ok, true);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).ticket, 'T2');
});

test('act claim exclusivity across PROCESSES (runs on every platform: no process groups): exactly one of 12 concurrent claimants wins, every loser reads the winner, no temp left; the publish is a link', { timeout: 300000 }, async (t) => {
  // the publish is a hard link of a complete, fsynced temp file: the claim name never opens for writing (the empty-file window
  // between create and write cannot be timed in a test, so the shape is pinned; the empty/partial cases above pin the reader)
  const { takeClaim } = await import('./merge-ops.mjs');
  const src = takeClaim.toString();
  assert.ok(/linkSync\(tmp, input\.claim\)/.test(src) && !/openSync\(input\.claim/.test(src) && !/writeFileSync\(input\.claim/.test(src), 'takeClaim publishes only by linkSync');
  // N concurrent claimant PROCESSES on one claim path: exactly one wins; every loser reads the winner's complete claim
  for (let round = 0; round < 5; round++) {
    const d = tmp(t, 'mo-claim-'), path = join(d, 'merge-claims', 'x.claim');
    const script = `import(${JSON.stringify(pathToFileURL(join(HERE, 'merge-ops.mjs')).href)}).then(({ takeClaim }) => { const r = takeClaim({ claim: ${JSON.stringify(path)}, head_sha: 'h', ticket: { key: 'K' + process.argv[1] } }, '/in/' + process.argv[1]); process.stdout.write(JSON.stringify(r)); });`;
    const kids = Array.from({ length: 12 }, (_, i) => new Promise((res) => { const p = spawn(process.execPath, ['--input-type=module', '-e', script, String(i)]); let o = ''; p.stdout.on('data', (b) => { o += b; }); p.on('close', () => res(JSON.parse(o))); }));
    const rs = await Promise.all(kids);
    assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs));
    const winner = JSON.parse(readFileSync(path, 'utf8')).ticket;
    for (const r of rs.filter((x) => !x.ok)) assert.match(r.reason, new RegExp(`of ${winner} onto`), JSON.stringify(r));
    assert.deepEqual(readdirSync(join(d, 'merge-claims')), ['x.claim'], 'no temp file left behind');
  }
});

test('act claim publication, behaviourally: between the temp write and the link the claim name does not exist, a settle there removes nothing, and a sibling that claims in that window wins; the late publisher waits, naming it', async (t) => {
  const fs = (await import('node:fs')).default; // the mutable builtin object; syncBuiltinESMExports updates the ESM bindings
  const { syncBuiltinESMExports } = await import('node:module');
  const { takeClaim, releaseClaims } = await import('./merge-ops.mjs');
  const d = tmp(t, 'mo-claimseam-'), path = join(d, 'merge-claims', 'x.claim');
  const orig = fs.linkSync;
  const seen = [];
  fs.linkSync = (from, to) => {
    if (to === path && !seen.length) {
      seen.push({ name_exists: existsSync(path), temp: JSON.parse(readFileSync(from, 'utf8')).ticket }); // the temp is complete, the name absent
      // a settle in the window: nothing to release, nothing observable
      releaseClaims({ paths: { dir: d }, doc: { ops: {} } });
      seen.push({ after_settle: existsSync(path) });
      seen.push({ sibling: takeClaim({ claim: path, head_sha: 'h2', ticket: { key: 'T2' } }, '/in/T2') }); // the sibling claims now
    }
    return orig(from, to);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.linkSync = orig; syncBuiltinESMExports(); });
  const r = takeClaim({ claim: path, head_sha: 'h1', ticket: { key: 'T1' } }, '/in/T1');
  assert.deepEqual(seen, [{ name_exists: false, temp: 'T1' }, { after_settle: false }, { sibling: { ok: true } }]);
  assert.equal(r.ok, false, 'the late publisher loses: its link meets EEXIST');
  assert.match(r.reason, /of T2 onto/);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).ticket, 'T2', 'the published claim is complete and is the winner\'s');
  assert.deepEqual(readdirSync(join(d, 'merge-claims')), ['x.claim'], 'both temp files removed');
  // a filesystem refusing hard links fails CLOSED (a wait), never a non-atomic publish
  fs.linkSync = () => { const e = new Error('no links'); e.code = 'EPERM'; throw e; }; syncBuiltinESMExports();
  const p2 = join(d, 'merge-claims', 'y.claim');
  const r2 = takeClaim({ claim: p2, head_sha: 'h', ticket: { key: 'T3' } }, '/in/T3');
  assert.deepEqual([r2.ok, r2.code, /EPERM/.test(r2.reason), existsSync(p2)], [false, 'claim_publish_unsupported', true, false]);
});

test('act claim: the holder crashes between its claim and its marker -> nothing was sent, the claim is released at the next settle, one merge in total (POSIX; skipped on Windows)', { skip: SKIP, timeout: 300000 }, async (t) => {
  // T2 cannot read its PR until the kill landed, so it never takes the claim first: T1's 2nd branch read is the one under its claim
  const { dir } = await sharedWave(t, [{ key: 'T1', shared: true, world: { kill_at_branch_read: 2 } }, { key: 'T2', shared: true, world: { fail: { [`repos/${REPO}/pulls/`]: true } } }]);
  const worldOf = (k) => JSON.parse(readFileSync(join(dir, `gh-${k}.json`), 'utf8'));
  const editWorld = (k, over) => writeFileSync(join(dir, `gh-${k}.json`), JSON.stringify({ ...worldOf(k), ...over }));
  editWorld('T1', { claims_dir: join(journalPaths(join(dir, 'journal'), WAVE_ID).dir, 'merge-claims') });
  const idle = async () => { for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid && o.state !== 'recorded') await waitFor(() => groupAlive(o.pgid) === false, `op ${o.op_id} group gone`); };
  for (let i = 0; i < 10 && !worldOf('T1').killed_at_branch_read; i++) { await runWith(dir, 1); await idle(); }
  const killed = worldOf('T1');
  assert.equal(killed.killed_at_branch_read, 2, 'the kill landed: T1\'s merge child was SIGKILLed at its re-read under the claim');
  assert.deepEqual(killed.claims_at_kill.map((c) => c.ticket), ['T1'], 'T1 held the act claim when it was killed');
  assert.deepEqual(perTicketMerges(dir), {}, 'nothing was sent before the kill');
  editWorld('T2', { fail: {} });
  const J = await runWith(dir, 10);
  assert.ok(!existsSync(`${opOf(J, 'T1').files.input}.acting`) || J.ship_ready.T1, 'T1 crashed before its marker');
  assert.deepEqual(Object.values(perTicketMerges(dir)).reduce((a, b) => a + b, 0), 1, JSON.stringify(perTicketMerges(dir)));
  assert.ok(['T1', 'T2'].some((k) => J.ship_ready[k]?.merge === 'merged'), JSON.stringify(J.ship_ready));
  assert.deepEqual([J.blocked, claimsLeft(dir)], [{}, []]);
  // a claim whose holder op is not in the journal (a crash before its intent, another run) is released by the next settle too
  const b = await wave(t, [{ key: 'T1' }]);
  const { claimOf } = await import('./merge-ops.mjs');
  const c = claimOf(journalPaths(join(b.dir, 'journal'), WAVE_ID).dir, REPO, 'main');
  mkdirSync(dirname(c), { recursive: true }); writeFileSync(c, JSON.stringify({ input: '/gone/in.json', head: HEAD, ticket: 'T9' }));
  const Jb = await runWith(b.dir, 8);
  assert.deepEqual([Jb.ship_ready.T1?.merge, claimsLeft(b.dir), Jb.blocked], ['merged', [], {}], JSON.stringify(opOf(Jb, 'T1')));
});

// ------------------------------------------------------------------------------------------------- D11: a wait keeps its op

/**
 * An in-process launcher (deps.startLauncher) for long wait runs: it "runs" the merge child by writing the result `decide(input)`
 * chooses (null = a child that left no result) and its envelope, with no process. Everything else (supervisor, journal,
 * publishStep -> mergeStep, settleMerge) is the real code. The same seam as publish-ops.test.mjs fakeLauncher.
 */
function fakeMergeLauncher(decide) {
  return ({ spec, files }) => {
    const ee = new EventEmitter();
    ee.pid = 999992; // no such process
    ee.unref = () => {};
    ee.stdin = { on: () => {}, end: (_b, cb) => {
      const input = JSON.parse(readFileSync(spec.args[spec.args.indexOf('--input') + 1], 'utf8'));
      const r = decide(input);
      writeFileSync(files.outFile, r ? JSON.stringify({ schema: 'ship-ticket-merge-result-v1', ...r }) + '\n' : '');
      // the real launcher's envelope shape (D10: the one owner, workerResult, accepts only this attempt's envelope)
      writeFileSync(files.envelopeFile, JSON.stringify({ schema: 'ship-ticket-engine-envelope-v1', attempt_id: files.attemptId, exit_code: r ? 0 : null,
        signal: r ? null : 'SIGKILL', spawn_error: null, stdout_file: files.outFile, ended_at: new Date().toISOString() }));
      cb();
    } };
    return ee;
  };
}
const HELD = { acted: false, outcome: 'held', failures: [{ code: 'ci_runs_in_progress', kind: 'pending', detail: 'ci' }] };
const fakeDeps = (decide) => ({ startLauncher: fakeMergeLauncher(decide), isAlive: () => false });
const mergeOpsOf = (dir) => Object.values(journal(dir)?.ops ?? {}).filter((o) => o.op === 'merge');
const fileCount = (d) => readdirSync(d).length;

test('D11: 50 consecutive CI-pending holds keep ONE merge op: constant run-dir files and journal size (hold 20 vs 50); never prevented; fresh input per run', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }]);
  const seen = [];
  const over = fakeDeps((input) => { seen.push(input.state_sha256); return HELD; });
  const count = () => mergeOpsOf(dir)[0]?.wait?.count ?? 0;
  for (let i = 0; i < 400 && count() < 20; i++) await tick(opts(dir), deps(dir, over));
  assert.equal(count(), 20, `20 holds recorded on the one op (${mergeOpsOf(dir).length} merge ops)`);
  const size20 = statSync(journalFile(dir)).size, files20 = fileCount(join(dir, 'runs', 'T1'));
  // the engine state moves (same view): the next run's input carries the fresh digest, never the stale one of the intent
  const S = JSON.parse(readFileSync(join(dir, 'state', 'T1.json'), 'utf8'));
  writeFileSync(join(dir, 'state', 'T1.json'), JSON.stringify(S, null, 1));
  for (let i = 0; i < 400 && count() < 50; i++) await tick(opts(dir), deps(dir, over));
  assert.equal(mergeOpsOf(dir).length, 1, 'one merge op for all 50 holds');
  assert.equal(count(), 50);
  assert.equal(journal(dir).ship_ready.T1, undefined, 'a hold is never a prevented (or any terminal) record');
  assert.deepEqual(journal(dir).blocked, {});
  assert.equal(fileCount(join(dir, 'runs', 'T1')), files20, 'no run-dir file per hold');
  const grew = statSync(journalFile(dir)).size - size20;
  assert.ok(grew <= 2, `the journal grew ${grew} bytes from hold 20 to hold 50 (only the count digits may grow)`);
  const sha = createHash('sha256').update(readFileSync(join(dir, 'state', 'T1.json'))).digest('hex');
  assert.equal(seen.at(-1), sha, 'the re-run input is rewritten with the current engine-state digest');
  // CI goes green: the SAME op acts and merges
  const done = fakeDeps(() => ({ acted: true, outcome: 'merged', merge_commit_sha: MERGED, failures: [] }));
  for (let i = 0; i < 4 && !journal(dir).ship_ready.T1; i++) await tick(opts(dir), deps(dir, done));
  assert.equal(journal(dir).ship_ready.T1?.merge, 'merged');
  assert.equal(mergeOpsOf(dir).length, 1);
});

test('D11 unit: the merge wait has no count or duration branch: 1,000,000 holds since 400 days ago still re-run the SAME op; never prevented', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }]);
  const over = fakeDeps(() => HELD);
  for (let i = 0; i < 10 && !mergeOpsOf(dir)[0]?.wait; i++) await tick(opts(dir), deps(dir, over));
  const J = journal(dir), o = J.ops[mergeOpsOf(dir)[0].op_id];
  assert.ok(o.wait, 'the hold is recorded on the op as a wait');
  const since = new Date(Date.now() - 400 * 86400000).toISOString();
  Object.assign(o.wait, { count: 1000000, since });
  writeFileSync(journalFile(dir), JSON.stringify(J));
  const r = await tick(opts(dir), deps(dir, over));
  assert.deepEqual(r.out.blocked, {});
  assert.equal(r.out.tickets.T1.merging?.op_id, o.op_id, 'the next tick re-runs the same op');
  assert.deepEqual([r.out.tickets.T1.waits.count, r.out.tickets.T1.waits.since], [1000001, since], 'the injected run settled as one more hold: passive telemetry');
  await tick(opts(dir), deps(dir, over));
  const after = journal(dir).ops[o.op_id];
  assert.deepEqual([after.wait.count, after.wait.since, mergeOpsOf(dir).length], [1000002, since, 1]);
  assert.equal(journal(dir).ship_ready.T1, undefined);
  assert.ok(!/PENDING_LIMIT/.test(readFileSync(join(HERE, 'merge-ops.mjs'), 'utf8')), 'no pending-attempt limit exists');
});

test('D11: launch failures are counted CONSECUTIVELY in the one record and never Block: scattered ones between holds reset, 8 in a row re-arm the same op', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }]);
  let n = 0;
  const pattern = (input) => { n += 1; return n % 4 === 0 ? null : HELD; }; // every 4th run leaves no result (and no marker)
  for (let i = 0; i < 60; i++) await tick(opts(dir), deps(dir, fakeDeps(pattern)));
  assert.equal(mergeOpsOf(dir).length, 1);
  assert.deepEqual(journal(dir).blocked, {}, 'scattered launch failures never accumulate');
  for (let i = 0; i < 8; i++) await tick(opts(dir), deps(dir, fakeDeps(() => null)));
  const J = journal(dir), m = mergeOpsOf(dir);
  assert.deepEqual(J.blocked, {}, 'a count never Blocks (the former limit was 4 in a row)');
  assert.equal(m.length, 1, 'the same op, re-armed each time');
  assert.ok(['intent', 'acted'].includes(m[0].state), m[0].state); // re-armed, then re-run by the next tick
  assert.ok(m[0].failures > 4, `counted as telemetry: ${m[0].failures}`);
});

test('D11: a child error before the act marker (e.g. an unparsable provider page) is a WAIT, never counted toward the launch-failure Block', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }]);
  const ERR = { acted: false, outcome: 'held', failures: [{ code: 'merge_child_error', kind: 'pending', detail: 'Unexpected token' }] };
  for (let i = 0; i < 12; i++) await tick(opts(dir), deps(dir, fakeDeps(() => ERR)));
  const m = mergeOpsOf(dir);
  assert.deepEqual(journal(dir).blocked, {});
  assert.deepEqual([m.length, m[0].wait?.cause, m[0].failures ?? 0], [1, 'merge_child_error', 0]);
});

test('R1 #5: a merge child has NO elapsed-time deadline: a slow, still-running capture is never killed by the sweep and never counted', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }]);
  const slow = spawn('sleep', ['120'], { detached: true, stdio: 'ignore' }); // a real live group: the "child" is still capturing CI
  t.after(() => { try { process.kill(-slow.pid, 'SIGKILL'); } catch { /* gone */ } });
  const launcher = () => { const ee = new EventEmitter(); ee.pid = slow.pid; ee.unref = () => {}; ee.stdin = { on: () => {}, end: (_b, cb) => cb() }; return ee; };
  const over = { startLauncher: launcher };
  await tick(opts(dir), deps(dir, over));
  const op = () => mergeOpsOf(dir)[0];
  assert.ok(op()?.pid, 'the merge child was launched');
  assert.deepEqual([op().deadline ?? null, op().bound_ms ?? null], [null, null], 'no deadline record, no bound');
  setClock(dir, 1000000000 + 10 * 3600 * 1e9); // ten hours later (injected clock; nothing sleeps)
  await sweep(opts(dir), deps(dir, over));
  assert.equal(groupAlive(slow.pid), true, 'the sweep never signals it');
  for (let i = 0; i < 3; i++) await tick(opts(dir), deps(dir, over));
  assert.deepEqual([op().state, op().failures ?? 0, mergeOpsOf(dir).length, journal(dir).blocked], ['acted', 0, 1, {}], 'still running: neither counted nor replaced');
  assert.ok(!/MERGE_BOUND_MS/.test(readFileSync(join(HERE, 'merge-ops.mjs'), 'utf8')));
});

test('R1 #8: a probe that could not read GitHub (rate limit, outage) is re-armed as a wait; it never counts as a probe', async (t) => {
  const dir = tmp(t, 'mo-probe-');
  const paths = journalPaths(dir, WAVE_ID);
  const files = (n) => ({ out: join(dir, `${n}.out`), envelope: join(dir, `${n}.env`), input: join(dir, `${n}.in`) });
  const { settleMerge } = await import('./merge-ops.mjs');
  const acted = [];
  const ctx = { deps: { isAlive: () => false, readState: () => greenState() }, ticket: (k) => ({ key: k, worktree: '/w', run_id: 'r' }),
    act: async (J, c, o) => { acted.push(o.op_id); return o; }, launch: async () => { throw new Error('no new probe op while one waits'); } };
  await withJournal(paths, WAVE_ID, async (J) => {
    const pid = opId('r', 'T1', 'merge.probe', `h${HEAD}.a1.p1`);
    J.doc.ops[pid] = { op_id: pid, ticket: 'T1', kind: 'launch', op: 'merge.probe', gen: `h${HEAD}.a1.p1`, probe_of: 'parent', files: files('p1'), pid: 999999, pgid: 999999, leader_start: 'x', state: 'acted' };
    writeFileSync(files('p1').envelope, '{}');
    writeFileSync(files('p1').out, JSON.stringify({ schema: 'ship-ticket-merge-result-v1', outcome: 'unreadable', reason: 'exit 1' }));
    const r = await settleMerge(J, ctx, J.op(pid));
    assert.deepEqual([r.state, r.pid, r.wait?.cause], ['intent', undefined, 'unreadable'], 'the SAME probe op waits');
    await settleMerge(J, ctx, J.op(pid));
    assert.deepEqual(acted, [pid], 'the waiting probe is re-run (same op), not recorded as an indeterminate probe');
  });
});

test('D11: a migration-order hold (journal-local cause) parks no_progress when nothing changed; another ticket merging wakes it', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }]);
  let runs = 0;
  const MIG = { acted: false, outcome: 'held', failures: [{ code: 'migration_order_pending', kind: 'pending', detail: 'T0' }] };
  const over = fakeDeps(() => { runs += 1; return MIG; });
  for (let i = 0; i < 8; i++) await tick(opts(dir), deps(dir, over));
  assert.ok(runs <= 3, `the same journal-local cause twice with nothing changed parks (${runs} runs)`);
  const r = await tick(opts(dir), deps(dir, over));
  assert.equal(r.out.tickets.T1.parked, 'no_progress');
  // ASTF-143: a ticket waiting on another ticket's merge (its merge op re-armed at intent) is no running work: its task slot is
  // released, so the ticket it waits for can take it (one slot never deadlocks on a merge order)
  assert.deepEqual((journal(dir).slots ?? []).map((e) => e.id), [], `the waiting ticket released its slot: ${JSON.stringify(journal(dir).slots)}`);
  const J = journal(dir); J.ship_ready.T0 = { merge: 'merged' }; writeFileSync(journalFile(dir), JSON.stringify(J));
  const before = runs;
  await tick(opts(dir), deps(dir, over));
  assert.equal(runs, before + 1, 'a merge recorded in the journal ends the park');
});

test('ASTF-154 review: a migration hold on an UNREADABLE earlier ticket is re-derived each tick: when that state reads as no migration, the park clears', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T0', published: false }, { key: 'T1' }]);
  let runs = 0, hidden = true;
  const MIG = { acted: false, outcome: 'held', failures: [{ code: 'migration_order_pending', kind: 'pending', detail: 'T0' }] };
  const base = deps(dir);
  const over = { ...fakeDeps((input) => { if (input.ticket.key === 'T1') runs += 1; return MIG; }), readState: (tk) => (tk.key === 'T0' && hidden ? null : base.readState(tk)) };
  for (let i = 0; i < 8; i++) await tick(opts(dir), deps(dir, over));
  assert.ok(runs >= 1 && runs <= 3, `parked after the repeat (${runs} runs)`);
  assert.equal((await tick(opts(dir), deps(dir, over))).out.tickets.T1.parked, 'no_progress');
  hidden = false; // T0's state is readable again and carries no migration label
  const before = runs;
  await tick(opts(dir), deps(dir, over));
  assert.equal(runs, before + 1, 'the re-derived earlier-migration set changed the wait key: the park ends');
});

test('ASTF-154 review: an earlier ticket unreadable for the held children but readable by settle never parks the later migration', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T0', published: false }, { key: 'T1' }]);
  let runs = 0;
  const listed = [];
  const MIG = { acted: false, outcome: 'held', failures: [{ code: 'migration_order_pending', kind: 'pending', detail: 'T0' }] };
  const base = deps(dir);
  // T0 reads as unreadable ONLY while a child input is built, for the first two runs; settle and the park decision read it as
  // no migration. The recorded keys must come from the inputs (T0 listed), so the fresh key (none) differs and T1 re-runs.
  const over = { ...fakeDeps((input) => { if (input.ticket.key === 'T1') { runs += 1; listed.push(input.earlier_migrations); } return MIG; }),
    readState: (tk) => (tk.key === 'T0' && runs < 2 && /childInput/.test(new Error().stack) ? null : base.readState(tk)) };
  for (let i = 0; i < 10; i++) await tick(opts(dir), deps(dir, over));
  // the hiding really fired (it finds the input build by its function name: a rename must fail here, never pass vacuously)
  assert.deepEqual(listed.slice(0, 3), [['T0'], ['T0'], []], 'T0 was unreadable for the first two child inputs only');
  assert.ok(runs >= 3, `the third run happens: a park keyed on a settle-time read would hold T1 at 2 runs forever (${runs} runs)`);
});

test('supervisor: a mid-run change of the delivery choice is refused as a plan change', { skip: SKIP }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1', published: false }]);
  await runWith(dir, 1);
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const r = await tick(opts(dir), deps(dir, { readManifest: () => ({ ok: true, manifest: { ...m, merge_strategy: 'owner' }, digest: 'sha256:' + '9'.repeat(64), problems: [] }),
    verifyWave: () => ({ ok: true, digest: 'sha256:' + '9'.repeat(64) }) }));
  assert.equal(r.code, 2);
  assert.equal(r.out.code, 'wave_plan_changed');
});

// The per-ticket gh world: a merge child runs in its ticket's worktree, so the fake gh (FAKE_GH_DIR) picks gh-<worktree name>.json.
function perTicketMerges(dir) {
  const out = {};
  for (const k of ['T1', 'T2', 'T3', 'T4', 'T5']) { const n = mergeCalls(join(dir, `gh-${k}.json`)).length; if (n) out[k] = n; }
  return out;
}
async function runWith(dir, n = 12) {
  for (let i = 0; i < n; i++) {
    const J = journal(dir);
    for (const o of Object.values(J?.ops ?? {})) if (o.pgid && o.state !== 'recorded') await waitFor(() => groupAlive(o.pgid) === false, `op ${o.op_id} group gone`);
    await tick(opts(dir), deps(dir, { env: { ...deps(dir).env, FAKE_GH_DIR: dir } }));
  }
  const J = journal(dir);
  for (const o of Object.values(J?.ops ?? {})) if (o.pgid && o.state !== 'recorded') await waitFor(() => groupAlive(o.pgid) === false, `op ${o.op_id} group gone`);
  return journal(dir);
}

// ------------------------------------------------------------------------------------------------- settle: every crash window

test('settleMerge: the marker decides; nothing-ran is retryable, a possibly-invoked merge is ambiguous, probes are bounded, then a ticket Block', async (t) => {
  const dir = tmp(t, 'mo-settle-');
  const paths = journalPaths(dir, WAVE_ID);
  const files = (n) => ({ out: join(dir, `${n}.out`), envelope: join(dir, `${n}.env`), input: join(dir, `${n}.in`) });
  const launched = [];
  const ctx = { deps: { isAlive: () => false, readState: () => greenState() }, ticket: (k) => ({ key: k, worktree: '/w', run_id: 'r' }),
    act: async () => { throw new Error('a released op is never re-acted'); },
    launch: async (J, c, tk, a) => { launched.push(a); const id = opId('r', tk.key, a.op, a.gen); await J.intent({ op_id: id, ticket: tk.key, kind: 'launch', op: a.op, gen: a.gen, files: files(a.gen), ...a.record }); return { op_id: id }; } };
  const { settleMerge } = await import('./merge-ops.mjs');
  const res = (n, v) => writeFileSync(files(n).out, JSON.stringify({ schema: 'ship-ticket-merge-result-v1', ...v }));
  const seed = (J, n, over) => { const id = opId('r', n.toUpperCase(), 'merge', `h${HEAD}.a1`); J.doc.ops[id] = { op_id: id, ticket: n.toUpperCase(), kind: 'launch', op: 'merge', gen: `h${HEAD}.a1`, files: files(n), pid: 999999, pgid: 999999, leader_start: 'x', state: 'acted', probes: 0, ...over }; return id; };
  writeFileSync(files('t5').input, JSON.stringify({ repo: REPO, number: 7, head_sha: HEAD }));
  await withJournal(paths, WAVE_ID, async (J) => {
    // 1. killed between the pid record and the release byte: unreleased, no marker, no result -> nothing ran: a launch failure
    //    of the SAME op (D11: re-armed at intent with no pid, the consecutive failure count in its one record)
    const a = seed(J, 't1', { state: 'intent' });
    const ra = await settleMerge(J, ctx, J.op(a));
    assert.deepEqual([ra.state, ra.pid, ra.failures, ra.result], ['intent', undefined, 1, undefined]);
    assert.equal(await settleMerge(J, ctx, J.op(a)), J.op(a), 'a re-armed op is left for mergeStep (never re-acted inside settle)');
    // 1b. a hold (did not act, no marker) re-arms the SAME op with its wait record; the failure count resets
    const h = seed(J, 't7'); res('t7', { acted: false, outcome: 'held', failures: [{ code: 'ci_not_green', kind: 'pending', detail: 'x' }] });
    const rh = await settleMerge(J, ctx, J.op(h));
    assert.deepEqual([rh.state, rh.pid, rh.failures, rh.wait.kind, rh.wait.cause, rh.wait.count], ['intent', undefined, 0, 'held', 'ci_not_green', 1]);
    // 2. a child result that did not act, and no marker -> recorded as it says
    const b = seed(J, 't2'); res('t2', { acted: false, outcome: 'prevented', failures: [{ code: 'ci_failed', kind: 'hard' }] });
    assert.equal((await settleMerge(J, ctx, J.op(b))).result.outcome, 'prevented');
    // 3. "did not act" but the marker exists -> never trusted: ambiguous, one probe child launched
    const c = seed(J, 't3'); res('t3', { acted: false, outcome: 'prevented', failures: [] }); writeFileSync(`${files('t3').input}.acting`, 'x');
    assert.equal((await settleMerge(J, ctx, J.op(c))).state, 'ambiguous');
    assert.deepEqual(launched.map((l) => [l.op, l.record.probe_of]), [['merge.probe', c]]);
    // 4. the marker and no result (the child died inside the merge command) -> ambiguous; read-only probes past MAX_PROBES are
    //    counted, never a Block (D11); the merge is never replayed; a Blocked ticket is never probed again (G3)
    const e = seed(J, 't5'); writeFileSync(`${files('t5').input}.acting`, 'x');
    for (let i = 1; i <= 5; i++) {
      await settleMerge(J, ctx, J.op(e));
      const p = Object.values(J.doc.ops).find((o) => o.probe_of === e && o.state !== 'recorded');
      assert.ok(p, `probe ${i} launched`);
      Object.assign(p, { state: 'recorded', result: { outcome: 'indeterminate' } });
    }
    assert.equal(J.op(e).state, 'ambiguous', 'never moved back, never replayed');
    assert.equal(J.doc.blocked.T5, undefined, 'a probe count is telemetry');
    assert.equal(launched.filter((l) => l.op === 'merge' && l.gen === J.op(e).gen).length, 0, 'the merge itself is never launched again');
    J.doc.blocked.T5 = { code: 'owner_hold', reason: 'another cause' };
    const probesBefore = Object.values(J.doc.ops).filter((o) => o.probe_of === e).length;
    await settleMerge(J, ctx, J.op(e));
    assert.equal(Object.values(J.doc.ops).filter((o) => o.probe_of === e).length, probesBefore, 'a Blocked ticket is never probed');
    assert.equal(probesBefore, 5);
    // 5. a probe that confirms the merge records it (reconcile), with no second merge
    const g = seed(J, 't6'); writeFileSync(`${files('t6').input}.acting`, 'x'); writeFileSync(files('t6').input, JSON.stringify({ repo: REPO, number: 7, head_sha: HEAD }));
    await settleMerge(J, ctx, J.op(g));
    Object.assign(Object.values(J.doc.ops).find((o) => o.probe_of === g), { state: 'recorded', result: { outcome: 'merged', merge_commit_sha: MERGED } });
    await settleMerge(J, ctx, J.op(g));
    assert.deepEqual([J.op(g).state, J.op(g).result.outcome, J.op(g).result.via], ['recorded', 'merged', 'reconcile']);
    // 5b. a probe verdict already recorded is read and recorded even when the ticket was Blocked meanwhile (only a NEW probe is withheld)
    const gb = seed(J, 't9'); writeFileSync(`${files('t9').input}.acting`, 'x'); writeFileSync(files('t9').input, JSON.stringify({ repo: REPO, number: 7, head_sha: HEAD }));
    await settleMerge(J, ctx, J.op(gb));
    J.doc.blocked[J.op(gb).ticket] = { code: 'owner_hold', reason: 'another cause' };
    Object.assign(Object.values(J.doc.ops).find((o) => o.probe_of === gb), { state: 'recorded', result: { outcome: 'merged', merge_commit_sha: MERGED } });
    await settleMerge(J, ctx, J.op(gb));
    assert.deepEqual([J.op(gb).state, J.op(gb).result.outcome], ['recorded', 'merged'], 'the evidence of a merge is never dropped for a Blocked ticket');
    // 6. RCA base round 2: the provider refused the merge (confirmed open, unmerged, same head): benign, the SAME op waits;
    //    the marker is removed (nothing merged), no probe is launched, nothing is Blocked
    const before = launched.length;
    const k = seed(J, 't8'); writeFileSync(`${files('t8').input}.acting`, 'x'); res('t8', { acted: true, outcome: 'provider_refused', failures: [], refusal: 'Head branch is not up to date' });
    const rk = await settleMerge(J, ctx, J.op(k));
    assert.match(rk.wait.reason, /Head branch is not up to date/, 'the provider message is in the wait record for the owner');
    assert.deepEqual([rk.state, rk.pid, rk.wait?.cause, existsSync(`${files('t8').input}.acting`), launched.length, J.doc.blocked.T8], ['intent', undefined, 'provider_refused', false, before, undefined]);
  });
});

// ------------------------------------------------------------------------------------------------- ASTF-154 (B31): one delivery choice

test('ASTF-154: one Automatic/Manual choice; no per-class scope; Automatic is never inferred', () => {
  const auto = { merge_strategy: 'automatic' };
  assert.deepEqual(coverage(auto, {}, {}), { ok: true, reasons: [], classes: [] }, 'explicit Automatic alone covers the ticket: no scope, no declared class');
  const payments = coverage(auto, { merge_class: { profile: 'ELEVATED', sensitive: ['payments', 'migrations'] } }, { config: { riskLabels: ['tenancy'] } });
  assert.equal(payments.ok, true, 'a sensitive class is governed by native policy, never a per-class re-approval');
  assert.deepEqual(payments.classes, ['migrations', 'payments', 'rls'], 'classes are still derived (migration order reads them)');
  assert.deepEqual(coverage({ merge_strategy: 'owner' }, {}, {}).reasons, ['strategy_not_automatic']);
  assert.deepEqual(coverage({}, {}, {}).reasons, ['strategy_not_automatic'], 'absent = Manual: Automatic is never inferred');
  assert.deepEqual(coverage(null, {}, {}).reasons, ['strategy_not_automatic']);
  // native deployment policy derives the obligations; it no longer needs an allow-list of environments
  const d = deployCoupling({ environments: ['production'], workflowTexts: { 'w.yml': 'jobs:\n  ship:\n    environment: staging\n' }, rules: [] });
  assert.deepEqual([d.determined, d.obligations, d.unknown], [true, ['production', 'staging'], []]);
  const u = deployCoupling({ environments: [], workflowTexts: {}, rules: [{ type: 'workflows' }] });
  assert.deepEqual([u.determined, u.unknown], [false, ['org_required_workflows']], 'an undeterminable coupling is never assumed to have no obligation');
});

test('ASTF-154 child: Automatic merges a deploy-coupled PR and records its deployment obligations; undeterminable coupling parks; Manual never merges', async (t) => {
  const coupled = child(t, { world: { environments: ['staging'] } });
  const r = await coupled.run();
  assert.equal(r.outcome, 'merged', JSON.stringify(r.failures));
  assert.deepEqual(r.deploy_obligations, ['staging'], 'the merge result names the deployment native policy will run');
  assert.equal(mergeCalls(coupled.worldFile).length, 1);
  for (const a of mergeCalls(coupled.worldFile)) for (const f of ['--admin', '--auto', '--force']) assert.ok(!a.includes(f), `${f} is never sent`);
  const unknown = child(t, { world: { rules: [{ type: 'workflows' }] } });
  const ru = await unknown.run();
  assert.deepEqual([ru.outcome, codes(ru.failures)], ['needs_owner_authority', ['deploy_coupling_undetermined']]);
  assert.equal(mergeCalls(unknown.worldFile).length, 0);
  const manual = child(t, { world: { environments: ['staging'] }, input: { mode: 'validate' } });
  const rm = await manual.run();
  assert.deepEqual([rm.acted, rm.outcome, rm.failures, rm.deploy_obligations], [false, 'validated', [], ['staging']]);
  assert.deepEqual(mergeCalls(manual.worldFile), [], 'Manual never merges');
});

test('supervisor ASTF-154: explicit Automatic (no scope, no class) merges once and records obligations; resume keeps the choice; Manual never merges; dirty work is retained', { skip: SKIP }, async (t) => {
  const { dir } = await wave(t, [
    { key: 'T1', merge_class: null },                                               // undeclared: covered by the one choice
    { key: 'T2', state: { config: { riskLabels: ['payments'] } } },                 // a sensitive class: native policy governs
    { key: 'T3', merge_class: null, world: { environments: ['production'] } },      // deploy-coupled: merged, obligation recorded
    { key: 'T4', merge_class: null },                                               // dirty user work in the worktree
  ]);
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.merge_scope, undefined);
  const dirty = join(manifest.tickets[3].worktree, 'user-work.txt');
  writeFileSync(dirty, 'unsaved owner edit');
  const J = await runWith(dir);
  assert.deepEqual([J.ship_ready.T1?.merge, J.ship_ready.T2?.merge, J.ship_ready.T3?.merge], ['merged', 'merged', 'merged'], JSON.stringify(J.ship_ready));
  assert.deepEqual(J.ship_ready.T1.deploy_obligations, []);
  assert.deepEqual(J.ship_ready.T3.deploy_obligations, ['production'], 'the tracker rule (ship.md) reads this: a required deployment keeps the item open');
  assert.equal(J.ship_ready.T4.merge, 'prevented');
  assert.ok(J.ship_ready.T4.failures.some((f) => f.code === 'worktree_not_clean'));
  assert.equal(readFileSync(dirty, 'utf8'), 'unsaved owner edit', 'dirty user work is never discarded');
  assert.equal(J.binding.merge_strategy, 'automatic');
  assert.deepEqual(perTicketMerges(dir), { T1: 1, T2: 1, T3: 1 });
  const again = await runWith(dir, 3); // a resumed supervisor reads the recorded choice: no new question, no second merge
  assert.equal(again.binding.merge_strategy, 'automatic');
  assert.deepEqual(perTicketMerges(dir), { T1: 1, T2: 1, T3: 1 });
  const m = await wave(t, [{ key: 'T1', merge_class: null, world: { environments: ['production'] } }], { strategy: 'owner' });
  const Jm = await runWith(m.dir);
  assert.equal(Jm.ship_ready.T1.merge, 'awaiting_owner_merge');
  assert.deepEqual(perTicketMerges(m.dir), {}, 'Manual never merges (and so never triggers a merge-coupled deployment)');
});

test('ASTF-154 repairs: a legacy v1 child input is refused; a quoted reusable-workflow key is unknown; an unreadable earlier state is a potential migration', async (t) => {
  const legacy = child(t, { input: { schema: 'ship-ticket-merge-input-v1', scope: { tickets: 'all', deploy_environments: [] } } });
  const r = await legacy.run();
  assert.deepEqual([r.acted, r.outcome, codes(r.failures)], [false, 'held', ['merge_input_invalid']]);
  assert.deepEqual(mergeCalls(legacy.worldFile), [], 'an input built under the retired scope never merges');
  for (const q of ['"uses"', "'uses'"]) {
    const w = workflowCoupling(`on: push\njobs:\n  d:\n    ${q}: org/infra/.github/workflows/deploy.yml@v1\n`);
    assert.deepEqual(w.unknown, ['remote_reusable_workflow:org/infra/.github/workflows/deploy.yml@v1'], q);
  }
  const { earlierMigrations } = await import('./merge-ops.mjs');
  const manifest = { tickets: [{ key: 'T0' }, { key: 'T1' }, { key: 'T2' }] };
  assert.deepEqual(earlierMigrations(manifest, 'T2', (k) => (k === 'T0' ? null : {})), ['T0'], 'the production reader returns null on a failed read');
  assert.deepEqual(earlierMigrations(manifest, 'T2', () => ({})), []);
});

test('supervisor ASTF-154: a v1 manifest whose Automatic choice predates the change is refused (re-approval), never merged; Manual handoff keeps the obligations', { skip: SKIP }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1', merge_class: null }]);
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...m, schema: 'ship-ticket-wave-v1' }));
  const { parseManifest } = await import('./wave.mjs');
  const r = await tick(opts(dir), deps(dir, { readManifest: () => parseManifest(readFileSync(join(dir, 'manifest.json'), 'utf8')), verifyWave: () => ({ ok: true, digest: parseManifest(readFileSync(join(dir, 'manifest.json'), 'utf8')).digest }) }));
  assert.deepEqual([r.code, r.out.code], [2, 'wave_delivery_reapproval']);
  assert.deepEqual(perTicketMerges(dir), {});
  const o = await wave(t, [{ key: 'T1', merge_class: null, world: { environments: ['production'] } }], { strategy: 'owner' });
  const J = await runWith(o.dir);
  assert.deepEqual([J.ship_ready.T1.merge, J.ship_ready.T1.deploy_obligations], ['awaiting_owner_merge', ['production']]);
  assert.deepEqual(perTicketMerges(o.dir), {});
  // merged outside the Factory: no coupling was read, so the obligation is `unknown` (ship.md counts it as required), never []
  const x = await wave(t, [{ key: 'T1', merge_class: null, world: { pr: { ...greenWorld().pr, merged: true, state: 'closed', merge_commit_sha: MERGED } } }]);
  const Jx = await runWith(x.dir);
  assert.deepEqual([Jx.ship_ready.T1.merge, Jx.ship_ready.T1.deploy_obligations], ['merged', 'unknown']);
  assert.deepEqual(perTicketMerges(x.dir), {});
});

async function shippedOnGreenCi(t, tick) {
  const validateRuns = (dir) => Object.values(journal(dir)?.ops ?? {}).filter((o) => o.op === 'merge.validate').length;
  const runUntil = async (dir, over, pred) => { for (let i = 0; i < 40 && !pred(); i++) { await tick(opts(dir), deps(dir, over)); } };
  const { dir } = await wave(t, [{ key: 'T1' }], { strategy: 'owner' });
  let n = 0, clock = 1_000_000;
  const over = fakeDeps((input) => (input.mode === 'validate' ? (++n <= 2 ? { outcome: 'validated', failures: [{ code: 'ci_runs_in_progress', kind: 'pending', detail: 'build' }] } : { outcome: 'validated', failures: [] }) : HELD));
  over.now = () => (clock += 60_000); // ASTF-198: the re-read of an unconcluded CI is paced
  await runUntil(dir, over, () => validateRuns(dir) >= 2);
  assert.equal(journal(dir).ship_ready.T1, undefined, 'CI still running: nothing recorded, the ticket keeps its task slot');
  for (let i = 0; i < 3; i++) { await tick(opts(dir), deps(dir, over)); if (journal(dir).ship_ready.T1) break; assert.deepEqual(journal(dir).slots.map((e) => e.id), ['T1'], 'a paced CI wait never gives up the slot'); }
  await runUntil(dir, over, () => journal(dir).ship_ready.T1);
  assert.deepEqual([journal(dir).ship_ready.T1.merge, journal(dir).ship_ready.T1.shipped, validateRuns(dir) >= 3], ['awaiting_owner_merge', true, true], 'green: SHIPPED, handed over to the owner');
  await tick(opts(dir), deps(dir, over));
  assert.deepEqual((journal(dir).slots ?? []).map((e) => e.id), [], 'SHIPPED releases the task slot');
  const b = await wave(t, [{ key: 'T2' }], { strategy: 'owner' });
  const red = fakeDeps((input) => (input.mode === 'validate' ? { outcome: 'validated', failures: [{ code: 'ci_not_green', kind: 'pending', detail: 'failure' }] } : HELD));
  await runUntil(b.dir, red, () => journal(b.dir).ship_ready.T2);
  assert.deepEqual([journal(b.dir).ship_ready.T2.merge, journal(b.dir).ship_ready.T2.shipped], ['awaiting_owner_merge', false], 'red CI: the owner\'s hand-off, never SHIPPED');
  // ASTF-175: a failed rules read is no longer the owner's hand-off: it is re-read (parked, paced) and resumes to SHIPPED once it reads
  const u = await wave(t, [{ key: 'T4' }], { strategy: 'owner' });
  let fixed = false;
  const down = fakeDeps((input) => (input.mode === 'validate' ? { outcome: 'validated', failures: fixed ? [] : [{ code: 'rules_unreadable', kind: 'pending', detail: 'exit 1' }] } : HELD));
  down.now = () => (clock += 60 * 60_000);
  await runUntil(u.dir, down, () => validateRuns(u.dir) >= 3);
  assert.deepEqual([journal(u.dir).ship_ready.T4, journal(u.dir).ci_recovery?.T4?.code], [undefined, 'provider_read_failed'], 'a failed read: re-read, never handed over');
  fixed = true;
  await runUntil(u.dir, down, () => journal(u.dir).ship_ready.T4);
  assert.deepEqual([journal(u.dir).ship_ready.T4?.merge, journal(u.dir).ship_ready.T4?.shipped], ['awaiting_owner_merge', true], 'resumed by itself');
  // ASTF-175: the wait's reason is STABLE (head and codes; the raw answers stay in the validation records), so a read failing with varying
  // text is one persistent wait; an interrupted validation (nothing_ran) waits the same way; a CORRECTED head's failed non-CI read waits too
  const varying = await wave(t, [{ key: 'T6' }], { strategy: 'owner' });
  let k = 0;
  const flip = fakeDeps((input) => (input.mode === 'validate' ? { outcome: 'validated', failures: [{ code: 'rules_unreadable', kind: 'pending', detail: ++k % 2 ? 'exit 1: HTTP 401' : 'timeout' }] } : HELD));
  flip.now = () => (clock += 60 * 60_000);
  const reasons = new Set();
  for (let i = 0; i < 12 && validateRuns(varying.dir) < 4; i++) { await tick(opts(varying.dir), deps(varying.dir, flip)); if (journal(varying.dir).ci_recovery?.T6) reasons.add(journal(varying.dir).ci_recovery.T6.reason); }
  assert.ok(validateRuns(varying.dir) >= 4 && reasons.size === 1, `one stable reason across varying raw details: ${[...reasons]}`);
  const vrec = Object.values(journal(varying.dir).ops).filter((o) => o.op === 'merge.validate' && o.state === 'recorded').map((o) => o.result.failures[0].detail);
  assert.ok(vrec.includes('timeout') && vrec.includes('exit 1: HTTP 401'), `the raw answers are in the validation records: ${vrec}`);
  const lost = await wave(t, [{ key: 'T7' }], { strategy: 'owner' });
  let runsSeen = 0;
  const dying = fakeDeps((input) => (input.mode === 'validate' ? (++runsSeen <= 2 ? null : { outcome: 'validated', failures: [] }) : HELD)); // null: the child died, no result
  dying.now = () => (clock += 60 * 60_000);
  await runUntil(lost.dir, dying, () => journal(lost.dir).ship_ready.T7);
  assert.deepEqual([journal(lost.dir).ship_ready.T7?.shipped, journal(lost.dir).ci_recovery?.T7?.code], [true, 'provider_read_failed'], 'a validation that did not run is read again, never handed over');
  const cor = await wave(t, [{ key: 'T8' }], { strategy: 'owner' });
  let corFixed = false;
  const corDeps = fakeDeps((input) => (input.mode === 'validate' ? { outcome: 'validated', failures: corFixed ? [] : [{ code: 'rules_unreadable', kind: 'pending', detail: 'exit 1' }] } : HELD));
  corDeps.now = () => (clock += 60 * 60_000);
  await tick(opts(cor.dir), deps(cor.dir, corDeps));
  const Jc = journal(cor.dir); // the head is a CORRECTED one (a recorded CI correction of this ticket)
  Jc.ops['rtest:T8:ci.deviate:x'] = { op_id: 'rtest:T8:ci.deviate:x', ticket: 'T8', op: 'ci.deviate', gen: 'x', kind: 'agent', state: 'recorded', result: { outcome: 'recorded' } };
  writeFileSync(journalFile(cor.dir), JSON.stringify(Jc));
  await runUntil(cor.dir, corDeps, () => validateRuns(cor.dir) >= 3);
  assert.deepEqual([journal(cor.dir).ship_ready.T8, journal(cor.dir).ci_recovery?.T8?.code], [undefined, 'provider_read_failed'], 'a corrected head\'s failed rules read waits');
  corFixed = true;
  await runUntil(cor.dir, corDeps, () => journal(cor.dir).ship_ready.T8);
  assert.equal(journal(cor.dir).ship_ready.T8?.shipped, true, 'and resumes by itself');
  // negative controls: a hard red beside a failed read goes to CI recovery; an authority failure beside one is never hidden behind the wait
  const hr = await wave(t, [{ key: 'T9' }], { strategy: 'owner' });
  const redDeps = fakeDeps((input) => (input.mode === 'validate' ? { outcome: 'validated', failures: [{ code: 'ci_failed', kind: 'hard', detail: 'test' }, { code: 'rules_unreadable', kind: 'pending', detail: 'exit 1' }] } : HELD));
  redDeps.now = () => (clock += 60 * 60_000);
  const diagnoses = () => Object.values(journal(hr.dir).ops).filter((o) => o.ticket === 'T9' && o.op === 'ci.diagnose');
  await runUntil(hr.dir, redDeps, () => diagnoses().length > 0);
  // the diagnosis op's intent is the proof (this fake launcher serves merge children only, so the agent launch itself is not exercised here)
  assert.deepEqual([diagnoses().length, journal(hr.dir).ci_recovery?.T9?.code ?? null, journal(hr.dir).ship_ready.T9],
    [1, null, undefined], 'a red head beside a failed read reaches CI recovery\'s diagnosis of the red, never the read wait');
  assert.equal(diagnoses()[0].evidence_op, Object.values(journal(hr.dir).ops).filter((o) => o.ticket === 'T9' && o.op === 'merge.validate').at(-1).op_id, 'diagnosing the red validation');
  const auth = await wave(t, [{ key: 'T10' }], { strategy: 'owner' });
  const authDeps = fakeDeps((input) => (input.mode === 'validate' ? { outcome: 'validated', failures: [{ code: 'deploy_coupling_undetermined', kind: 'authority', detail: 'x' }, { code: 'rules_unreadable', kind: 'pending', detail: 'exit 1' }] } : HELD));
  await runUntil(auth.dir, authDeps, () => journal(auth.dir).ship_ready.T10);
  const ar = journal(auth.dir).ship_ready.T10;
  assert.ok(ar?.shipped === false && ar.validation.failures.some((f) => f.code === 'deploy_coupling_undetermined'), `the authority failure is the owner's, not hidden: ${JSON.stringify(ar)}`);
  for (const [code, shipped] of [['mergeable_state:unstable', false], ['mergeable_state:blocked', true]]) {
    const w = await wave(t, [{ key: 'T3' }], { strategy: 'owner' });
    const one = fakeDeps((input) => (input.mode === 'validate' ? { outcome: 'validated', failures: [{ code, kind: 'pending', detail: 'x' }] } : HELD));
    await runUntil(w.dir, one, () => journal(w.dir).ship_ready.T3);
    assert.equal(journal(w.dir).ship_ready.T3.shipped, shipped, `${code}: ${shipped ? 'an owner merge precondition only' : 'unproven assurance is never SHIPPED'}`);
  }
}

test('ASTF-143: Owner Merge records SHIPPED only after required CI concludes green; CI in progress re-validates; red CI is recorded but never SHIPPED', { skip: SKIP, timeout: 300000 }, (t) => shippedOnGreenCi(t, tick));
mutationTest('ASTF-143: supervisor mutant shipped-flag-ignored is killed by an assertion', { skip: SKIP, timeout: 300000 }, async (t) => {
  const from = 'shipped: Boolean(J.doc.ship_ready[x.id])';
  const src = readFileSync(join(HERE, 'supervisor.mjs'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(src.split(from).length - 1, 1, 'mutation site matches exactly once');
  const file = join(HERE, `supervisor.mutant-shipped-flag-ignored.${process.pid}.mjs`);
  writeFileSync(file, src.replace(from, 'shipped: false'));
  t.after(() => rmSync(file, { force: true }));
  const mutant = await import(pathToFileURL(file).href);
  await assert.rejects(shippedOnGreenCi(t, mutant.tick), (e) => e instanceof assert.AssertionError, 'the mutant survived');
});

// ------------------------------------------------------------------------------------------------- ASTF-157: observe the owner's merge

/** The owner-merge observation reads GitHub in process: each ticket reads its own fake-gh world. */
const observeDeps = (dir) => ({ observeMerge: (input, env, key) => runProbe(input, { gh: ghRunner({ ...env, FAKE_GH: join(dir, `gh-${key}.json`), FAKE_GH_DIR: undefined }) }) });
const tickOut = async (dir, over = {}) => (await tick(opts(dir), deps(dir, { ...observeDeps(dir), ...over }))).out;
const ticks = async (dir, n, over = {}) => { for (let i = 0; i < n; i++) await tickOut(dir, over); return journal(dir); };
const setWorld = (dir, key, patch) => { const f = join(dir, `gh-${key}.json`); writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), ...patch })); };
const mergedPr = (dir, key, over = {}) => { const w = JSON.parse(readFileSync(join(dir, `gh-${key}.json`), 'utf8')); return { ...w.pr, merged: true, state: 'closed', merge_commit_sha: MERGED, ...over }; };

test('ASTF-157: Owner Merge: the owner merges A while B waits for merged A: A is recorded merged with its merge commit, B becomes ready once, and the Factory never merges', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir, heads } = await wave(t, [{ key: 'A' }, { key: 'B', deps: ['A'], published: false }], { strategy: 'owner' });
  let J = await runWith(dir, 6);
  assert.equal(J.ship_ready.A.merge, 'awaiting_owner_merge');
  const before = await tickOut(dir);
  assert.notEqual(before.decisions.B, 'ready', 'B waits while A is unmerged');
  assert.equal(journal(dir).ship_ready.A.merge, 'awaiting_owner_merge', 'an unmerged PR stays awaiting');
  setWorld(dir, 'A', { pr: mergedPr(dir, 'A') }); // the owner merges A on GitHub (the recorded head and base): the supervisor only observes it
  const after = await tickOut(dir);
  J = journal(dir);
  assert.deepEqual([J.ship_ready.A.merge, J.ship_ready.A.merge_commit_sha], ['merged', MERGED], JSON.stringify(J.ship_ready.A));
  assert.equal(J.ship_ready.A.publication.pushed.oid, heads.A, 'the publication record is kept');
  assert.equal((await tickOut(dir)).decisions.B, 'ready', `B starts on the recorded merge: ${JSON.stringify(after.decisions)}`);
  assert.deepEqual(perTicketMerges(dir), {}, 'Manual never merges');
  assert.equal(Object.values(J.ops).filter((o) => o.ticket === 'A' && o.op.startsWith('merge.probe')).length, 0, 'no operation, slot or file is created by the observation');
});

test('ASTF-157: an unmerged PR, a merge onto another base or another head is never recorded merged', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'A' }], { strategy: 'owner' });
  await runWith(dir, 6);
  const w = JSON.parse(readFileSync(join(dir, 'gh-A.json'), 'utf8'));
  const m = mergedPr(dir, 'A');
  for (const [label, pr] of [['not merged', w.pr], ['other base', { ...m, base: { ...m.base, ref: 'release' } }], ['other head', { ...m, head: { ...m.head, sha: 'e'.repeat(40) } }]]) {
    setWorld(dir, 'A', { pr });
    const J = await ticks(dir, 2);
    assert.equal(J.ship_ready.A.merge, 'awaiting_owner_merge', label);
    assert.equal(J.ship_ready.A.merge_commit_sha, undefined, label);
  }
});

test('ASTF-157: the owner merge is observed after the work tree is gone (cleaned after SHIPPED); a red-CI hand-off merged by the owner is merged, never SHIPPED', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'A' }], { strategy: 'owner' });
  await runWith(dir, 6);
  const wt = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).tickets[0].worktree;
  rmSync(wt, { recursive: true, force: true });
  setWorld(dir, 'A', { pr: mergedPr(dir, 'A') });
  const J = await ticks(dir, 1, { cleanup: async () => ({ outcome: 'cleaned' }) });
  assert.deepEqual([J.ship_ready.A.merge, J.ship_ready.A.merge_commit_sha, J.ship_ready.A.shipped], ['merged', MERGED, true], JSON.stringify(J.ship_ready.A));
  const r = await wave(t, [{ key: 'R' }], { strategy: 'owner' });
  const red = fakeDeps((input) => (input.mode === 'validate' ? { outcome: 'validated', failures: [{ code: 'ci_not_green', kind: 'pending', detail: 'failure' }] } : HELD));
  for (let i = 0; i < 40 && !journal(r.dir)?.ship_ready?.R; i++) await tick(opts(r.dir), deps(r.dir, { ...red, ...observeDeps(r.dir) }));
  assert.equal(journal(r.dir).ship_ready.R.shipped, false);
  setWorld(r.dir, 'R', { pr: mergedPr(r.dir, 'R') });
  const Jr = await ticks(r.dir, 1);
  assert.deepEqual([Jr.ship_ready.R.merge, Jr.ship_ready.R.shipped], ['merged', false], 'a merge never turns an unproven hand-off into SHIPPED');
});

test('ASTF-157: merge evidence (head, merge commit, base) must come from one PR read', async () => {
  const { reconcileMerge } = await import('./merge-ops.mjs');
  const pr = (base) => ({ merged: true, head: { sha: HEAD }, merge_commit_sha: MERGED, base: { ref: base } });
  const reads = [pr('release'), pr('main')];
  const client = { rest: { pulls: { get: async () => ({ data: reads.shift() }) } } };
  assert.equal(await reconcileMerge(client, 'o', 'r', 7, HEAD, undefined, 'main'), null, 'the first read names another base: never merged, whatever a later read says');
});

test('ASTF-157: a validation held because the engine state moved is run again, not recorded as final', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }], { strategy: 'owner' });
  let n = 0;
  const over = fakeDeps((input) => (input.mode === 'validate' ? (++n === 1 ? { acted: false, outcome: 'held', failures: [{ code: 'engine_state_moved', kind: 'pending', detail: 'a gate ran' }] } : { outcome: 'validated', failures: [] }) : HELD));
  for (let i = 0; i < 12 && !journal(dir)?.ship_ready?.T1; i++) await tick(opts(dir), deps(dir, over));
  const rec = journal(dir).ship_ready.T1;
  assert.deepEqual([rec.merge, rec.validation], ['awaiting_owner_merge', { failures: [] }], 'the later validation is the record');
  assert.equal(Object.values(journal(dir).ops).filter((o) => o.op === 'merge.validate').length, 2);
});

// ------------------------------------------------------------------------------------------------- ASTF-158: execute and verify native deployments

const REL = '1'.repeat(40), OLD = '2'.repeat(40), OTHER = '3'.repeat(40);
/** A world file with the project's own deployments (newest first), their statuses and the revisions' relation to the merge commit. */
const deployWorld = (t, over = {}) => {
  const f = join(tmp(t, 'mo-dep-'), 'gh.json');
  writeFileSync(f, JSON.stringify(greenWorld(over)));
  return f;
};
const verify = (f, obligations = ['production']) => verifyDeployments({ gh: fakeGh(f), repo: REPO, sha: MERGED, obligations });
const writes = (f) => calls(f).filter((a) => a[0] !== 'api' || a.some((x) => /^(-X|--method|-f|-F|--field|--input)$/.test(x))); // anything but a read-only `gh api <path>`

test('ASTF-158 fixtures: per-PR, batched release, no deployment yet and a failed deployment are four distinct outcomes, each on the exact revision', (t) => {
  // per-PR: the deployment of the merge commit itself succeeded
  let f = deployWorld(t, { deployments: [{ id: 1, sha: MERGED, environment: 'production' }], deployment_statuses: { 1: [{ state: 'success' }, { state: 'in_progress' }] } });
  let r = verify(f);
  assert.deepEqual([r.state, r.revision, r.environments.production.deployment_id, r.environments.production.sha], ['verified', MERGED, 1, MERGED]);
  // batched release: a LATER revision that contains the merge commit (compare: ahead) succeeded; an older release does not count
  f = deployWorld(t, { deployments: [{ id: 3, sha: REL, environment: 'production' }, { id: 2, sha: OLD, environment: 'production' }],
    deployment_statuses: { 3: [{ state: 'success' }], 2: [{ state: 'success' }] }, compare_status: { [`${MERGED}...${REL}`]: 'ahead', [`${MERGED}...${OLD}`]: 'behind' } });
  r = verify(f);
  assert.deepEqual([r.state, r.environments.production.sha], ['verified', REL], 'the release that contains the merge');
  // no deployment of the revision (the release has not happened, or the project deploys only on demand): pending, never verified, never failed
  f = deployWorld(t, { deployments: [{ id: 2, sha: OLD, environment: 'production' }], deployment_statuses: { 2: [{ state: 'success' }] }, compare_status: { [`${MERGED}...${OLD}`]: 'behind' } });
  r = verify(f);
  assert.deepEqual([r.state, r.environments.production.reason], ['pending', 'other_revision_live'], 'an older release is live: the merge is not what runs yet');
  assert.equal(verify(deployWorld(t)).state, 'pending', 'no deployment at all');
  // merged change with a failed deployment (failure and error alike): failed, never verified
  for (const st of ['failure', 'error']) {
    f = deployWorld(t, { deployments: [{ id: 1, sha: MERGED, environment: 'production' }], deployment_statuses: { 1: [{ state: st }] } });
    r = verify(f);
    assert.deepEqual([r.state, r.environments.production.reason], ['failed', st]);
  }
  assert.equal(writes(f).length, 0, 'the observation only reads');
});

test('ASTF-158: the exact revision and every environment are verified; a different revision, an in-progress or an unreadable deployment is never verified', (t) => {
  const base = { deployments: [{ id: 1, sha: MERGED, environment: 'production' }], deployment_statuses: { 1: [{ state: 'success' }] } };
  // every obligation environment must run the revision: staging succeeded, production has nothing
  assert.deepEqual([verify(deployWorld(t, { ...base, deployments: [{ id: 1, sha: MERGED, environment: 'staging' }] }), ['production', 'staging']).state], ['pending']);
  assert.equal(verify(deployWorld(t, base), ['production', 'staging']).state, 'pending', 'one environment verified, the other not yet');
  // an unrelated revision (diverged) never counts, even when it succeeded
  assert.equal(verify(deployWorld(t, { deployments: [{ id: 5, sha: OTHER, environment: 'production' }], deployment_statuses: { 5: [{ state: 'success' }] } })).state, 'pending');
  // in progress / queued / no status yet: pending
  for (const statuses of [[{ state: 'in_progress' }], [{ state: 'queued' }], []])
    assert.equal(verify(deployWorld(t, { ...base, deployment_statuses: { 1: statuses } })).state, 'pending');
  // a superseded (inactive) deployment is not evidence; the newer release that contains the merge decides
  const f = deployWorld(t, { deployments: [{ id: 4, sha: REL, environment: 'production' }, { id: 1, sha: MERGED, environment: 'production' }],
    deployment_statuses: { 4: [{ state: 'failure' }], 1: [{ state: 'inactive' }] }, compare_status: { [`${MERGED}...${REL}`]: 'ahead' } });
  assert.equal(verify(f).state, 'failed', 'a later release containing the merge failed: not verified by the older one');
  // unreadable: a failed list, status or compare read is `unreadable` / pending, never a verdict
  assert.ok(verify(deployWorld(t, { ...base, fail: { [`repos/${REPO}/deployments?`]: true } })).unreadable);
  assert.equal(verify(deployWorld(t, { ...base, fail: { [`repos/${REPO}/deployments/1/statuses`]: true } })).state, 'pending');
  assert.equal(verify(deployWorld(t, { deployments: [{ id: 3, sha: REL, environment: 'production' }], deployment_statuses: { 3: [{ state: 'success' }] }, fail: { [`repos/${REPO}/compare/`]: true } })).state, 'pending');
});

test('ASTF-158: a status or task for another environment never satisfies an obligation; a rollback and a later release; reads stay bounded and per environment', (t) => {
  const ok = [{ state: 'success' }];
  // a success whose status targets another environment, or a non-deploy task, never verifies this environment
  assert.equal(verify(deployWorld(t, { deployments: [{ id: 1, sha: MERGED, environment: 'production' }], deployment_statuses: { 1: [{ state: 'success', environment: 'staging' }] } })).state, 'pending');
  assert.equal(verify(deployWorld(t, { deployments: [{ id: 1, sha: MERGED, environment: 'production', task: 'migrate' }], deployment_statuses: { 1: ok } })).state, 'pending');
  assert.equal(verify(deployWorld(t, { deployments: [{ id: 1, sha: MERGED, environment: 'production', task: 'deploy' }], deployment_statuses: { 1: [{ state: 'success', environment: 'production' }] } })).state, 'verified');
  // a rollback: the newest successful deployment does not contain the merge, the merge's own deployment is inactive: pending, never verified
  assert.equal(verify(deployWorld(t, { deployments: [{ id: 6, sha: OLD, environment: 'production' }, { id: 1, sha: MERGED, environment: 'production' }],
    deployment_statuses: { 6: ok, 1: [{ state: 'inactive' }] }, compare_status: { [`${MERGED}...${OLD}`]: 'behind' } })).state, 'pending');
  // failed, then a later release that contains the merge succeeds: verified
  assert.equal(verify(deployWorld(t, { deployments: [{ id: 7, sha: REL, environment: 'production' }, { id: 1, sha: MERGED, environment: 'production' }],
    deployment_statuses: { 7: ok, 1: [{ state: 'failure' }] }, compare_status: { [`${MERGED}...${REL}`]: 'ahead' } })).state, 'verified');
  // the compare bound: more than ten distinct unrelated revisions are never read past the bound (pending, not a verdict)
  const many = Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, sha: (i + 16).toString(16).repeat(20), environment: 'production' }));
  const f = deployWorld(t, { deployments: many, deployment_statuses: {} });
  assert.equal(verify(f).state, 'pending');
  assert.ok(calls(f).filter((a) => /\/compare\//.test(a.join(' '))).length <= 10, 'at most ten compare reads');
  // each environment is read on its own
  const g = deployWorld(t, {});
  verify(g, ['production', 'staging']);
  assert.equal(calls(g).filter((a) => /deployments\?environment=/.test(a.join(' '))).length, 2);
});

test('ASTF-158: what is owed after a merge: nothing for no obligation or an owner merge; a verified deployment otherwise', () => {
  const m = { merge: 'merged', shipped: true };
  assert.equal(deploymentOwed({ ...m, deploy_obligations: [] }), false, 'the coupling read found none (a no-deploy project)');
  assert.equal(deploymentOwed({ ...m, deploy_obligations: ['production'] }), true);
  assert.equal(deploymentOwed({ ...m, deploy_obligations: 'unknown' }), true, 'an unread coupling is never assumed none');
  assert.equal(deploymentOwed({ ...m, deploy_obligations: ['production'], deployment: { state: 'failed' } }), true);
  assert.equal(deploymentOwed({ ...m, deploy_obligations: ['production'], deployment: { state: 'verified', environments: { production: { state: 'verified' } } } }), false);
  assert.equal(deploymentOwed({ ...m, deploy_obligations: 'unknown', observed: 'owner_merge' }), false, 'Manual: the owner merges and deploys');
  assert.equal(deploymentOwed({ merge: 'awaiting_owner_merge', shipped: true }), false);
});

const deployOver = (dir) => ({ ...observeDeps(dir), gh: (env, key) => ghRunner({ ...env, FAKE_GH: join(dir, `gh-${key}.json`), FAKE_GH_DIR: undefined }) });
const deployTick = (dir, over = {}) => deps(dir, { ...deployOver(dir), env: { ...deps(dir).env, FAKE_GH_DIR: dir }, ...over }); // the detached trigger child reads its ticket's world from FAKE_GH_DIR
const quiet = async (dir) => { for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid && o.state !== 'recorded') await waitFor(() => groupAlive(o.pgid) === false, `op ${o.op_id} group gone`); };
const deployTicks = async (dir, n, over = {}, wait = true) => { let out; for (let i = 0; i < n; i++) { if (wait) await quiet(dir); out = (await tick(opts(dir), deployTick(dir, over))).out; } return out; };

test('ASTF-158 (V-07): an Automatic merge with a required deployment is SHIPPED and holds no slot; it is not closed or cleaned until the deployment is verified on the exact revision; failed stays failed; a restart adopts the same deployment and deploys nothing', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1', world: { environments: ['production'] } }]);
  await runWith(dir, 6);
  let J = journal(dir);
  assert.deepEqual([J.ship_ready.T1.merge, J.ship_ready.T1.shipped, J.ship_ready.T1.deploy_obligations], ['merged', true, ['production']], JSON.stringify(J.ship_ready.T1));
  let out = await deployTicks(dir, 2);
  J = journal(dir);
  assert.equal(J.ship_ready.T1.deployment.state, 'pending', 'merged is not deployed (BRD 16.5)');
  assert.deepEqual(out.deployment, { T1: { deployment: 'pending' } });
  assert.equal(J.ship_ready.T1.cleanup?.reason, 'deployment_pending', 'the local work waits for a verified deployment');
  assert.ok(!out.slots.held_by.includes('T1'), `deployment monitoring holds no execution slot: ${JSON.stringify(out.slots)}`);
  assert.equal(Object.values(J.ops).filter((o) => o.ticket === 'T1' && /deploy/.test(o.op)).length, 0, 'no operation: nothing for a slot to count');
  // the deployment of the merge commit starts and then fails: failed, never closed, kept for recovery
  setWorld(dir, 'T1', { deployments: [{ id: 11, sha: MERGED, environment: 'production' }], deployment_statuses: { 11: [{ state: 'failure' }] } });
  await deployTicks(dir, 2);
  J = journal(dir);
  assert.deepEqual([J.ship_ready.T1.deployment.state, J.ship_ready.T1.cleanup?.reason], ['failed', 'deployment_failed']);
  assert.equal(deploymentOwed(J.ship_ready.T1), true);
  // a repaired deployment of the same revision (a new run) verifies it; the restart (a fresh tick) adopts it and creates nothing
  setWorld(dir, 'T1', { deployments: [{ id: 12, sha: MERGED, environment: 'production' }, { id: 11, sha: MERGED, environment: 'production' }], deployment_statuses: { 12: [{ state: 'success' }], 11: [{ state: 'inactive' }] } });
  await deployTicks(dir, 1);
  const first = journal(dir).ship_ready.T1.deployment;
  assert.deepEqual([first.state, first.environments.production.deployment_id], ['verified', 12]);
  await deployTicks(dir, 3);
  J = journal(dir);
  assert.deepEqual(J.ship_ready.T1.deployment, first, 'adopted: the same deployment after every later tick');
  assert.doesNotMatch(J.ship_ready.T1.cleanup?.reason ?? '', /^deployment_/, 'cleanup is no longer held for a deployment once it is verified');
  assert.equal(deploymentOwed(J.ship_ready.T1), false);
  const w = calls(join(dir, 'gh-T1.json')).filter((a) => a[0] !== 'api' && !(a[0] === 'pr' && a[1] === 'view')); // the one merge, then reads only
  assert.deepEqual(w.map((a) => a.slice(0, 2).join(' ')), ['pr merge'], `the Factory merged once and created no deployment: ${JSON.stringify(w)}`);
});

test('ASTF-158: Manual Delivery after the owner merged: not deployed or closed by the Factory, no deployment read, and cleanup is not held for a deployment', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1', world: { environments: ['production'] } }], { strategy: 'owner' });
  await runWith(dir, 6);
  setWorld(dir, 'T1', { pr: mergedPr(dir, 'T1') });
  await ticks(dir, 3, deployOver(dir));
  const J = journal(dir);
  assert.deepEqual([J.ship_ready.T1.merge, J.ship_ready.T1.observed, J.ship_ready.T1.deploy_obligations], ['merged', 'owner_merge', ['production']]);
  assert.equal(deploymentOwed(J.ship_ready.T1), false, 'the owner delivers: nothing the Factory verifies');
  assert.equal(J.ship_ready.T1.deployment, undefined, 'a merge is never reported as deployed');
  assert.ok(!calls(join(dir, 'gh-T1.json')).some((a) => /deployments/.test(a.join(' '))), 'no deployment is read for the owner\'s delivery');
  assert.doesNotMatch(J.ship_ready.T1.cleanup?.reason ?? '', /^deployment_/, 'Manual delivery never waits for a deployment (BRD 15.7)');
});

// ------------------------------------------------------------------------------------------------- ASTF-158 (part 2): execute the authorized deployment

const WF = [{ environment: 'production', workflow: 'deploy.yml' }];
const posts = (dir, key = 'T1') => calls(join(dir, `gh-${key}.json`)).filter((a) => a.includes('POST'));
// a declared trigger: by default a project that keeps no deployment record
const merged = async (t, tickets, opts = {}) => { const w = await wave(t, tickets, { ...opts, world: { environments: ['production'], ...(opts.deployment ? { deployments: [] } : {}), ...opts.world } }); await runWith(w.dir, 6); return w; };

test('ASTF-158: an authorized workflow trigger runs ONCE after the merge, its run is adopted, the exact revision verifies it, the tracker closure is due once and cleanup follows', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await merged(t, [{ key: 'T1' }], { deployment: WF });
  assert.equal(journal(dir).ship_ready.T1.merge, 'merged');
  const out = await deployTicks(dir, 1);
  await quiet(dir);
  assert.equal(posts(dir).length, 1, 'one dispatch of the declared workflow on the base branch');
  assert.ok(posts(dir)[0].some((x) => /workflows\/deploy\.yml\/dispatches$/.test(x)) && posts(dir)[0].includes('ref=main'));
  await deployTicks(dir, 4);
  const rec = journal(dir).ship_ready.T1;
  assert.deepEqual([rec.deployment.state, rec.deployment.environments.production.via, rec.deployment.revision === MERGED], ['verified', 'workflow', true], JSON.stringify(rec.deployment));
  assert.equal(posts(dir).length, 1, 'later ticks and a restart adopt the run: nothing is dispatched again');
  assert.equal(rec.tracker, 'due', 'the delivery is complete: the tracker closure is due, once');
  assert.deepEqual((await deployTicks(dir, 1)).tracker_due, ['T1']);
  assert.doesNotMatch(rec.cleanup?.reason ?? '', /^deployment_/, 'cleanup is no longer held');
  assert.equal(out.slots.held_by.includes('T1'), false, 'a deployment holds no slot');
  const done = await (await import('./supervisor.mjs')).trackerDone({ ...opts(dir), ticket: 'T1' }, deployTick(dir));
  assert.equal(done.code, 0, JSON.stringify(done.out));
  assert.equal(journal(dir).ship_ready.T1.tracker, 'closed');
  assert.equal((await deployTicks(dir, 1)).tracker_due, undefined, 'closed once: never due again');
});

test('ASTF-158: a refused, an unconfirmed-and-unseen and a failed trigger never close the item and are never sent again', { skip: SKIP, timeout: 300000 }, async (t) => {
  for (const [label, world, want, reason] of [
    ['refused (no dispatch trigger / permission)', { dispatch: 'reject' }, 'needs_owner', /422/],
    ['unconfirmed dispatch whose run never appears', { dispatch: 'ghost' }, 'needs_owner', /never appeared/],
    ['the run failed', { dispatch_conclusion: 'failure' }, 'failed', /run failure/]]) {
    const { dir } = await merged(t, [{ key: 'T1' }], { deployment: WF, world });
    await deployTicks(dir, 14);
    const rec = journal(dir).ship_ready.T1;
    assert.equal(rec.deployment.state, want, `${label}: ${JSON.stringify(rec.deployment)}`);
    assert.match(JSON.stringify(rec.deployment.environments.production.reason), reason);
    assert.equal(posts(dir).length, 1, `${label}: sent exactly once`);
    assert.equal(rec.tracker, undefined, `${label}: the tracker is never due`);
    assert.match(rec.cleanup?.reason ?? '', /^deployment_(needs_owner|failed)$/, label);
  }
});

test('ASTF-158: an unconfirmed dispatch that DID start (a lost reply) is adopted by its run: no second deployment', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await merged(t, [{ key: 'T1' }], { deployment: WF, world: { dispatch: 'applied_lost' } });
  await deployTicks(dir, 8);
  assert.equal(posts(dir).length, 1);
  assert.equal(journal(dir).ship_ready.T1.deployment.state, 'verified');
});

test('ASTF-158: one release unit: every merged ticket that owes the environment is covered by ONE dispatch; a rate-limited send is sent again, never duplicated', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await merged(t, [{ key: 'T1' }, { key: 'T2' }], { deployment: WF });
  await deployTicks(dir, 8);
  const J = journal(dir);
  assert.deepEqual([J.ship_ready.T1.deployment?.state, J.ship_ready.T2.deployment?.state], ['verified', 'verified']);
  const total = posts(dir, 'T1').length + posts(dir, 'T2').length;
  assert.equal(total, 1, `one dispatch covered both tickets: ${total}`);
  const r = await merged(t, [{ key: 'T1' }], { deployment: WF, world: { dispatch: 'rate' } });
  await deployTicks(r.dir, 3);
  setWorld(r.dir, 'T1', { dispatch: 'ok' });
  await deployTicks(r.dir, 6);
  assert.equal(journal(r.dir).ship_ready.T1.deployment.state, 'verified');
  assert.equal(JSON.parse(readFileSync(join(r.dir, 'gh-T1.json'), 'utf8')).dispatches.length, 1, 'rate-limited sends started nothing: exactly one deployment was dispatched');
  assert.ok(posts(r.dir).length >= 2, 'the rate-limited send was sent again');
});

test('ASTF-158: the deployment obligations a crash lost are recovered from the repository at the merge commit; no deployment required is its own recorded state, distinct from pending and unknown', { skip: SKIP, timeout: 300000 }, async (t) => {
  const lose = async (dir) => withJournal(journalPaths(join(dir, 'journal'), WAVE_ID), WAVE_ID, async (J) => { J.doc.ship_ready.T1.deploy_obligations = 'unknown'; await J.commit(); });
  // recovered: the environments are re-read at the merge commit and the deployment adopted
  let { dir } = await merged(t, [{ key: 'T1' }], { world: { commit_tree: BASE, deployments: [{ id: 5, sha: MERGED, environment: 'production' }], deployment_statuses: { 5: [{ state: 'success' }] } } });
  await lose(dir);
  await deployTicks(dir, 2);
  let rec = journal(dir).ship_ready.T1;
  assert.deepEqual([rec.deploy_obligations, rec.obligations_recovered, rec.deployment.state], [['production'], true, 'verified']);
  // unreadable at the merge commit: stays unknown and open (never assumed none); the tick reports it distinctly
  ({ dir } = await merged(t, [{ key: 'T1' }], { world: { fail: { [`repos/${REPO}/commits/${MERGED}`]: true } } }));
  await lose(dir);
  const open = await deployTicks(dir, 2);
  rec = journal(dir).ship_ready.T1;
  assert.deepEqual([rec.deploy_obligations, rec.deployment, open.delivery.T1.delivery, rec.tracker], ['unknown', undefined, 'deployment_open', undefined]);
  // no deployment required: its own state, closure due at once
  ({ dir } = await merged(t, [{ key: 'T1' }], { world: { environments: [] } }));
  const none = await deployTicks(dir, 2);
  rec = journal(dir).ship_ready.T1;
  assert.deepEqual([rec.deployment, none.delivery?.T1?.delivery ?? (await deployTicks(dir, 1)).delivery.T1.delivery, journal(dir).ship_ready.T1.tracker], [{ state: 'not_required' }, 'complete_no_deployment', 'due']);
});

test('ASTF-158: an authorized COMMAND runs once at the base tip in a detached checkout (removed after), is verified by the revision it ran at, and holds no slot while it runs', { skip: SKIP, timeout: 300000 }, async (t) => {
  const base = tmp(t, 'mo-cmd-');
  const remote = join(base, 'remote.git'), marker = join(base, 'ran.txt'), gate = join(base, 'go'), script = join(base, 'deploy.mjs');
  writeFileSync(script, `import { writeFileSync, appendFileSync, existsSync } from 'node:fs'; appendFileSync(${JSON.stringify(marker)}, process.cwd() + '\\n'); while (!existsSync(${JSON.stringify(gate)})) await new Promise((r) => setTimeout(r, 50));`);
  const { dir } = await wave(t, [{ key: 'T1' }], { world: { environments: ['production'], deployments: [] }, deployment: [{ environment: 'production', command: [process.execPath, script] }] });
  const wt = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).tickets[0].worktree;
  const g = (...a) => { const r = spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  spawnSync('git', ['init', '--bare', '-q', remote]);
  g('remote', 'add', 'origin', remote); g('push', '-q', 'origin', 'HEAD:refs/heads/main');
  const tip = g('rev-parse', 'HEAD');
  setWorld(dir, 'T1', { merged_sha: tip }); // the merge produced a real commit of the base the command runs at
  await runWith(dir, 6);
  const out = await deployTicks(dir, 1, {}, false);
  await waitFor(() => existsSync(marker), 'the command started');
  assert.equal(out.slots.held_by.includes('T1'), false, 'a running deployment command holds no slot');
  assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1);
  assert.equal(journal(dir).ship_ready.T1.deployment.state, 'pending');
  await deployTicks(dir, 2, {}, false);
  assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1, 'ticks while it runs never start it again');
  writeFileSync(gate, '');
  for (let i = 0; i < 40 && journal(dir).ship_ready.T1.deployment.state !== 'verified'; i++) { await new Promise((r) => setTimeout(r, 200)); await deployTicks(dir, 1, {}, false); }
  const rec = journal(dir).ship_ready.T1;
  assert.deepEqual([rec.deployment.state, rec.deployment.environments.production.via, rec.deployment.environments.production.sha], ['verified', 'command', tip]);
  assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1, 'the command ran exactly once');
  assert.ok(!existsSync(readFileSync(marker, 'utf8').trim()), 'the detached checkout is removed');
});

test('ASTF-158: Manual Delivery never triggers a deployment: a manifest that declares one is refused, and an owner-merged ticket makes no write', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { validateManifest } = await import('./wave.mjs');
  const m = JSON.parse(readFileSync(join((await wave(t, [{ key: 'T1' }], { strategy: 'owner' })).dir, 'manifest.json'), 'utf8'));
  const r = validateManifest({ ...m, deployment: WF }, {});
  assert.ok(JSON.stringify(r).includes('wave_deployment_invalid'), JSON.stringify(r).slice(0, 300));
  const auto = { ...m, schema: 'ship-ticket-wave-v2', merge_strategy: 'automatic' };
  for (const bad of [[{ environment: 'p', workflow: 'a.yml', command: ['x'] }], [{ environment: 'p' }], [{ environment: 'p', workflow: '../x.yml' }], [{ environment: 'p', command: [] }], [...WF, ...WF]])
    assert.ok(JSON.stringify(validateManifest({ ...auto, deployment: bad }, {})).includes('wave_deployment_invalid'), JSON.stringify(bad));
  assert.ok(!JSON.stringify(validateManifest({ ...auto, deployment: WF }, {})).includes('wave_deployment_invalid'), 'a declared trigger is valid under Automatic');
  const { dir } = await wave(t, [{ key: 'T1', world: { environments: ['production'] } }], { strategy: 'owner' });
  await runWith(dir, 6);
  setWorld(dir, 'T1', { pr: mergedPr(dir, 'T1') });
  await ticks(dir, 3, deployOver(dir));
  assert.equal(posts(dir).length, 0, 'no dispatch, no command');
  assert.equal(journal(dir).ship_ready.T1.tracker, undefined, 'the owner closes what the owner delivered');
});

test('ASTF-158: a deployment command interrupted mid-run (its runner killed) is never run again: the owner is asked, nothing is closed or cleaned', { skip: SKIP, timeout: 300000 }, async (t) => {
  const base = tmp(t, 'mo-int-');
  const remote = join(base, 'remote.git'), marker = join(base, 'ran.txt'), script = join(base, 'deploy.mjs');
  writeFileSync(script, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(marker)}, process.cwd() + '\\n'); process.kill(process.ppid, 'SIGKILL');`); // the runner dies while the command runs
  const { dir } = await wave(t, [{ key: 'T1' }], { world: { environments: ['production'], deployments: [] }, deployment: [{ environment: 'production', command: [process.execPath, script] }] });
  const wt = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).tickets[0].worktree;
  const g = (...a) => { const r = spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  spawnSync('git', ['init', '--bare', '-q', remote]);
  g('remote', 'add', 'origin', remote); g('push', '-q', 'origin', 'HEAD:refs/heads/main');
  setWorld(dir, 'T1', { merged_sha: g('rev-parse', 'HEAD') });
  await runWith(dir, 6);
  await deployTicks(dir, 8);
  const rec = journal(dir).ship_ready.T1;
  assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1, 'ran once; never again');
  assert.deepEqual([rec.deployment.state, rec.cleanup?.reason, rec.tracker], ['needs_owner', 'deployment_needs_owner', undefined], JSON.stringify(rec.deployment));
  for (const cwd of readFileSync(marker, 'utf8').trim().split('\n')) rmSync(cwd, { recursive: true, force: true }); // the killed runner could not remove its detached checkout
  spawnSync('git', ['-C', wt, 'worktree', 'prune']);
});

// ------------------------------------------------------------------------------------------------- ASTF-158 (part 3): the review's repairs

test('ASTF-158: a crash around the trigger send resumes the SAME generation: before the op existed it sends once, with the op recorded it is never sent again', { skip: SKIP, timeout: 300000 }, async (t) => {
  // window 1: the trigger intent is durable but the launch never happened (no op): the first tick after the restart sends it, once
  let { dir } = await merged(t, [{ key: 'T1' }], { deployment: WF });
  await withJournal(journalPaths(join(dir, 'journal'), WAVE_ID), WAVE_ID, async (J) => {
    J.doc.deploy_triggers = { 'production.t1': { id: 'production.t1', repo: REPO, env: 'production', base: 'main', kind: 'workflow', covers: { T1: MERGED }, known: [], state: 'launching', absent: 0, sends: 1, key: 'T1', op_id: 'rtest:T1:deploy.run:production.t1.s1' } };
    await J.commit();
  });
  await deployTicks(dir, 8);
  assert.equal(posts(dir).length, 1, 'sent exactly once after the crash');
  assert.equal(journal(dir).ship_ready.T1.deployment.state, 'verified');
  // window 2: the op exists (intent) and was released by the settle pass: still one send, and a further restart adds nothing
  ({ dir } = await merged(t, [{ key: 'T1' }], { deployment: WF }));
  await deployTicks(dir, 1);
  const J1 = journal(dir);
  assert.equal(J1.deploy_triggers['production.t1'].op_id, 'rtest:T1:deploy.run:production.t1.s1', 'the op identity is recorded with the intent');
  await deployTicks(dir, 6);
  assert.equal(posts(dir).length, 1);
});

test('ASTF-158: a deployment command that prints a lot to stdout still yields a clean result (its output goes to a private log), and a pre-existing foreign run is not adopted', { skip: SKIP, timeout: 300000 }, async (t) => {
  const base = tmp(t, 'mo-out-');
  const remote = join(base, 'remote.git'), script = join(base, 'deploy.mjs');
  writeFileSync(script, "process.stdout.write('x'.repeat(200000) + '\\n{not json}\\n'); console.error('progress');");
  const { dir } = await wave(t, [{ key: 'T1' }], { world: { environments: ['production'], deployments: [] }, deployment: [{ environment: 'production', command: [process.execPath, script] }] });
  const wt = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).tickets[0].worktree;
  const g = (...a) => { const r = spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  spawnSync('git', ['init', '--bare', '-q', remote]);
  g('remote', 'add', 'origin', remote); g('push', '-q', 'origin', 'HEAD:refs/heads/main');
  const tip = g('rev-parse', 'HEAD');
  setWorld(dir, 'T1', { merged_sha: tip }); // the merge produced a real commit of the base the command runs at
  await runWith(dir, 6);
  await deployTicks(dir, 4);
  const rec = journal(dir).ship_ready.T1;
  assert.deepEqual([rec.deployment.state, rec.deployment.environments.production.via], ['verified', 'command'], JSON.stringify(rec.deployment));
  assert.ok(Object.values(journal(dir).ops).filter((o) => o.op === 'deploy.run').every((o) => readFileSync(o.files.out, 'utf8').length < 2000), 'the result file holds only the result');
  // the foreign run: a failed run that existed before the dispatch is never taken for ours
  const w = await merged(t, [{ key: 'T1' }], { deployment: WF, world: { dispatch_runs: [{ id: 777, head_sha: OTHER, head_branch: 'main', created_at: '2020-01-01T00:00:00Z', status: 'completed', conclusion: 'failure' }] } });
  await deployTicks(w.dir, 6);
  const r2 = journal(w.dir).ship_ready.T1.deployment;
  assert.deepEqual([r2.state, r2.environments.production.sha], ['verified', MERGED], 'our run, not the foreign one');
});

test('ASTF-158: a merge that lands while a release is running is covered by it (no second deployment); an unresolved trigger stops every later send of its unit', { skip: SKIP, timeout: 300000 }, async (t) => {
  // T2 merges only after T1, while T1's run is still in progress; when it succeeds at a tip containing both, T2 adopts it
  const a = await merged(t, [{ key: 'T1' }, { key: 'T2', deps: ['T1'] }], { deployment: WF, world: { dispatch_status: 'in_progress', dispatch_conclusion: null } });
  await deployTicks(a.dir, 5);
  assert.equal(journal(a.dir).ship_ready.T2?.merge, 'merged', 'T2 merged while the release runs');
  assert.equal(JSON.parse(readFileSync(join(a.dir, 'gh-T1.json'), 'utf8')).dispatches.length, 1, 'T2 did not start a second deployment while T1\'s ran');
  for (const k of ['T1', 'T2']) setWorld(a.dir, k, { dispatch_runs: JSON.parse(readFileSync(join(a.dir, 'gh-T1.json'), 'utf8')).dispatch_runs.map((r) => ({ ...r, status: 'completed', conclusion: 'success' })) });
  await deployTicks(a.dir, 6);
  const J = journal(a.dir);
  assert.deepEqual([J.ship_ready.T1.deployment.state, J.ship_ready.T2.deployment.state], ['verified', 'verified']);
  assert.equal(JSON.parse(readFileSync(join(a.dir, 'gh-T1.json'), 'utf8')).dispatches.length, 1, 'one deployment for the whole release unit');
  // an unresolved (ambiguous) trigger blocks the unit: the later ticket is the owner's, and nothing more is sent
  const b = await merged(t, [{ key: 'T1' }, { key: 'T2', deps: ['T1'] }], { deployment: WF, world: { dispatch: 'ghost' } });
  await deployTicks(b.dir, 16);
  const K = journal(b.dir);
  assert.deepEqual([K.ship_ready.T1.deployment.state, K.ship_ready.T2?.deployment?.state], ['needs_owner', 'needs_owner']);
  assert.equal(JSON.parse(readFileSync(join(b.dir, 'gh-T1.json'), 'utf8')).dispatches.length, 1, 'never sent again');
});

test('ASTF-158: a declared trigger makes its environment an obligation (never "not required"); an entry for another repository triggers nothing; a workflow cannot serve two environments', { skip: SKIP, timeout: 300000 }, async (t) => {
  const a = await merged(t, [{ key: 'T1' }], { deployment: WF, world: { environments: [] } });
  await deployTicks(a.dir, 6);
  const rec = journal(a.dir).ship_ready.T1;
  assert.deepEqual([rec.deploy_obligations, rec.deployment.state], [['production'], 'verified'], 'the declared environment was added to the obligations the coupling read found');
  const b = await merged(t, [{ key: 'T1' }], { deployment: [{ environment: 'production', workflow: 'deploy.yml', repo: 'someone/else' }], world: { deployments: greenWorld().deployments } }); // the project has deployed it before: required, and nothing here may trigger it
  await deployTicks(b.dir, 4);
  assert.equal(posts(b.dir).length, 0, 'an entry for another repository is never run here');
  assert.equal(journal(b.dir).ship_ready.T1.deployment.state, 'pending');
  const { validateManifest } = await import('./wave.mjs');
  const m = { ...JSON.parse(readFileSync(join(b.dir, 'manifest.json'), 'utf8')) };
  const bad = (d) => JSON.stringify(validateManifest({ ...m, deployment: d })).includes('wave_deployment_invalid');
  assert.ok(bad([{ environment: 'a', workflow: 'd.yml' }, { environment: 'b', workflow: 'd.yml' }]));
  assert.ok(bad([{ environment: 'a', workflow: 'd.yml', repo: 'not a slug' }]));
  assert.ok(bad([{ environment: 'a\nb', workflow: 'd.yml' }]));
  assert.ok(!bad([{ environment: 'a', workflow: 'd.yml', repo: 'o/r' }, { environment: 'a', workflow: 'e.yml', repo: 'o/other' }]));
});

test('ASTF-158: a verified deployment that does not cover EVERY obligation keeps the delivery open; an unreadable release comparison never sends a second deployment; a repo-specific entry wins and two repos may share a workflow file', { skip: SKIP, timeout: 300000 }, async (t) => {
  const m = { merge: 'merged', shipped: true };
  assert.equal(deploymentOwed({ ...m, deploy_obligations: ['staging', 'production'], deployment: { state: 'verified', environments: { staging: { state: 'verified' } } } }), true, 'an obligation added after the verification');
  assert.equal(deploymentOwed({ ...m, deploy_obligations: ['staging'], deployment: { state: 'verified', environments: { staging: { state: 'verified' } } } }), false);
  // T1's release succeeded at a tip; T2 merges later and the comparison against that tip is unreadable: it waits, never sends again
  const a = await merged(t, [{ key: 'T1' }, { key: 'T2', deps: ['T1'] }], { deployment: WF, world: { dispatch_head: OTHER } });
  setWorld(a.dir, 'T1', { compare_status: { [`${MERGED}...${OTHER}`]: 'ahead' } });
  await deployTicks(a.dir, 3);
  for (const k of ['T1', 'T2']) setWorld(a.dir, k, { fail: { [`repos/${REPO}/compare/`]: true } });
  await deployTicks(a.dir, 6);
  assert.equal(['T1', 'T2'].reduce((n, k) => n + (JSON.parse(readFileSync(join(a.dir, `gh-${k}.json`), 'utf8')).dispatches?.length ?? 0), 0), 1, 'no second deployment (by either ticket) while the comparison cannot be read');
  const { validateManifest } = await import('./wave.mjs');
  const man = JSON.parse(readFileSync(join(a.dir, 'manifest.json'), 'utf8'));
  const bad = (d) => JSON.stringify(validateManifest({ ...man, deployment: d })).includes('wave_deployment_invalid');
  assert.ok(!bad([{ environment: 'a', workflow: 'd.yml', repo: 'o/one' }, { environment: 'a', workflow: 'd.yml', repo: 'o/two' }]), 'the same workflow file in two repositories');
  assert.ok(bad([{ environment: 'a', workflow: 'd.yml', repo: 'o/one' }, { environment: 'b', workflow: 'd.yml', repo: 'o/one' }]), 'one repository, one workflow, two environments');
  assert.ok(bad([{ environment: 'a', workflow: 'd.yml' }, { environment: 'b', workflow: 'd.yml', repo: 'o/one' }]), 'a repository-less entry applies to every repository');
  assert.ok(!bad([{ environment: 'a', workflow: 'd.yml' }, { environment: 'a', workflow: 'd.yml', repo: 'o/one' }]), 'the same environment and workflow, specific and general');
});

// ------------------------------------------------------------------------------------------------- ASTF-158 (part 4): the normal entry follows the delivery; required environments; records over exit status; recovery

const NOSLEEP = (dir) => { let n = 0; return { sleep: async () => { if (++n > 400) throw new Error('RUN_NEVER_ENDED'); return quiet(dir); }, runPaceMs: 0 }; }; // the run's pacing seam: let the detached trigger child finish, no wall-clock wait
const CLI = (dir) => ['--wave', join(dir, 'manifest.json'), '--state-dir', join(dir, 'journal')];
const DEPLOY_WORLD = { environments: ['production'], dispatch_deployment: { environment: 'production' } }; // the workflow's job uses a GitHub environment: a record is left behind

test('ASTF-158 (end to end): ONE `run` carries an approved Automatic task from the merge through the authorized deployment, record-verified, to a due tracker closure, then cleanup; no slot, no scheduler, one dispatch', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }], { deployment: WF, world: DEPLOY_WORLD, linked: true });
  const first = await supervisorMain(['run', ...CLI(dir)], deployTick(dir, NOSLEEP(dir)));
  let J = journal(dir);
  assert.deepEqual([first.code, first.out.outcome, first.out.tracker_due], [3, 'tracker_due', ['T1']], JSON.stringify(first.out));
  assert.deepEqual([J.ship_ready.T1.merge, J.ship_ready.T1.deployment.state], ['merged', 'verified'], JSON.stringify(J.ship_ready.T1));
  assert.equal(J.ship_ready.T1.deployment.environments.production.deployment_id !== undefined, true, 'verified by the project\'s own deployment record, not by the run\'s exit');
  assert.equal(posts(dir).length, 1, 'one dispatch of the declared workflow');
  assert.equal(J.ship_ready.T1.tracker, 'due');
  assert.equal(J.slots.some((e) => e.id === 'T1'), false, 'monitoring held no execution slot');
  assert.equal(Object.values(J.ops).some((o) => /install|launchd|schedul/i.test(o.op ?? '')), false, 'no scheduler, no second lifecycle');
  // the orchestrator (the tracker integration) closes the item and acknowledges it; the same entry then finishes
  assert.equal((await supervisorMain(['tracker-done', ...CLI(dir), '--ticket', 'T1'], deployTick(dir))).code, 0);
  const second = await supervisorMain(['run', ...CLI(dir)], deployTick(dir, NOSLEEP(dir)));
  J = journal(dir);
  assert.deepEqual([second.code, second.out.outcome, second.out.tickets], [0, 'settled', { T1: 'shipped' }], JSON.stringify(second.out));
  assert.deepEqual([J.ship_ready.T1.tracker, J.ship_ready.T1.cleanup?.outcome], ['closed', 'cleaned'], JSON.stringify(J.ship_ready.T1.cleanup));
  assert.equal(posts(dir).length, 1, 'finishing and re-running deploys nothing again');
});

test('ASTF-158 (end to end): with the orchestrator\'s tracker integration given, one `run` call completes everything, and a deployment still in flight is waited for, not reported as a stall', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }], { deployment: WF, linked: true, world: { ...DEPLOY_WORLD, dispatch_deployment: { environment: 'production', state: 'in_progress' } } });
  const closed = [];
  let sleeps = 0;
  const r = await run({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal') }, deployTick(dir, {
    runPaceMs: 0, closeTracker: async (k) => { closed.push(k); return true; },
    sleep: async () => { await quiet(dir); if (++sleeps === 12) setWorld(dir, 'T1', { deployment_statuses: { 701: [{ state: 'success' }] } }); }, // 12 > RUN_STALLED_TICKS unchanged reads
  }));
  assert.deepEqual([r.code, r.out.outcome, r.out.tickets], [0, 'settled', { T1: 'shipped' }], JSON.stringify(r.out));
  assert.deepEqual(closed, ['T1']);
  assert.ok(sleeps >= 12, 'the run waited for the in-flight deployment');
  assert.deepEqual([journal(dir).ship_ready.T1.tracker, journal(dir).ship_ready.T1.cleanup?.outcome, posts(dir).length], ['closed', 'cleaned', 1]);
});

test('ASTF-161: a ticket whose source has no item (tracker_sync false) is delivered and ends settled: no closure is asked for, and tracker-done cannot record one', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'md-export', tracker_sync: false }], { linked: true });
  const r = await run({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal') }, deployTick(dir, { ...NOSLEEP(dir), closeTracker: async () => assert.fail('there is no item to close') }));
  assert.deepEqual([r.code, r.out.outcome, r.out.tickets], [0, 'settled', { 'md-export': 'shipped' }], JSON.stringify(r.out));
  assert.equal(journal(dir).ship_ready['md-export'].tracker, 'not_applicable');
  const text = r.out.final_outcomes['md-export'];
  assert.match(text, /^DONE & SHIPPED/);
  assert.match(text, /Tracker: not applicable/);
  assert.doesNotMatch(text, /delivered and closed/);
  const done = await (await import('./supervisor.mjs')).trackerDone({ ...opts(dir), ticket: 'md-export' }, deployTick(dir));
  assert.deepEqual([done.code, journal(dir).ship_ready['md-export'].tracker], [2, 'not_applicable'], JSON.stringify(done.out));
});

test('ASTF-158 (end to end): a green workflow exit never substitutes for the project\'s deployment record: a failed record stays failed, never closed or cleaned, and the run ends for the owner', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }], { deployment: WF, world: { ...DEPLOY_WORLD, dispatch_deployment: { environment: 'production', state: 'failure' } } });
  const r = await run({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal') }, deployTick(dir, { ...NOSLEEP(dir), closeTracker: async () => assert.fail('never closed') }));
  const rec = journal(dir).ship_ready.T1;
  assert.deepEqual([r.code, r.out.tickets, rec.deployment.state, rec.tracker, rec.cleanup?.reason], [2, { T1: 'owner' }, 'failed', undefined, 'deployment_failed'], JSON.stringify([r.out, rec.deployment]));
  assert.equal(posts(dir).length, 1, 'the workflow exited 0 and was not run again');
});

test('ASTF-158 (end to end): a project that keeps no deployment record is verified by the revision the trigger ran at; an ambiguous dispatch ends the run for the owner and is never repeated', { skip: SKIP, timeout: 300000 }, async (t) => {
  const a = await wave(t, [{ key: 'T1' }], { deployment: WF, linked: true, world: { environments: ['production'], deployments: [] } });
  const ok = await run({ manifestPath: join(a.dir, 'manifest.json'), stateDir: join(a.dir, 'journal') }, deployTick(a.dir, { ...NOSLEEP(a.dir), closeTracker: async () => true }));
  assert.deepEqual([ok.code, journal(a.dir).ship_ready.T1.deployment.environments.production.via], [0, 'workflow']);
  const b = await wave(t, [{ key: 'T1' }], { deployment: WF, world: { environments: ['production'], deployments: [], dispatch: 'ghost' } });
  const amb = await run({ manifestPath: join(b.dir, 'manifest.json'), stateDir: join(b.dir, 'journal') }, deployTick(b.dir, NOSLEEP(b.dir)));
  assert.deepEqual([amb.code, amb.out.tickets, journal(b.dir).ship_ready.T1.deployment.state, posts(b.dir).length], [2, { T1: 'owner' }, 'needs_owner', 1]);
});

test('ASTF-158 (end to end): an adopted deployment that never appears is reported as a stall after a bounded number of reads; nothing is closed, cleaned or triggered', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }], { world: { environments: ['production'], deployments: [{ id: 1, sha: OLD, environment: 'production', ref: 'main' }], deployment_statuses: { 1: [{ state: 'inactive' }] } } });
  const r = await run({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal') }, deployTick(dir, { ...NOSLEEP(dir), closeTracker: async () => assert.fail('never closed') }));
  const rec = journal(dir).ship_ready.T1;
  assert.deepEqual([r.code, r.out.outcome, r.out.tickets.T1, rec.tracker, rec.deployment.state], [2, 'stalled', 'delivering:deployment', undefined, 'pending'], JSON.stringify(r.out));
  assert.equal(posts(dir).length, 0, 'no trigger was authorized: nothing was dispatched');
});

test('ASTF-158: the environments a merge owes come from the approved plan and the project\'s delivery strategy, not from every repository environment', { skip: SKIP, timeout: 300000 }, async (t) => {
  const TREE = 'f'.repeat(40);
  const trees = (extra) => ({ [BASE]: [{ path: '.github/workflows/ci.yml', type: 'blob', sha: 'w1' }], [HEAD]: [{ path: '.github/workflows/ci.yml', type: 'blob', sha: 'w1' }],
    [TREE]: [{ path: '.github/workflows/ci.yml', type: 'blob', sha: 'w1' }, ...extra] });
  const blobs = { w1: 'on:\n  push:\n    branches: [main]\njobs:\n  t:\n    runs-on: x\n',
    ws: 'on:\n  push:\n    branches: [main]\njobs:\n  ship:\n    runs-on: x\n    environment: staging\n',
    wm: 'on:\n  workflow_dispatch:\njobs:\n  deploy:\n    runs-on: x\n    environment: legacy\n' };
  const world = { environments: ['production', 'legacy', 'preview'], commit_tree: TREE, blobs,
    trees: trees([{ path: '.github/workflows/manual.yml', type: 'blob', sha: 'wm' }, { path: '.github/workflows/stage.yml', type: 'blob', sha: 'ws' }]),
    deployments: [{ id: 1, sha: OLD, environment: 'production', ref: 'abc123' }] }; // an integration deploys production by commit SHA: a ref filter would have missed it
  const { dir } = await merged(t, [{ key: 'T1' }], { world });
  assert.deepEqual(journal(dir).ship_ready.T1.deploy_obligations, ['legacy', 'preview', 'production'], 'the merge recorded the candidates it could see');
  await deployTicks(dir, 2);
  const rec = journal(dir).ship_ready.T1;
  assert.deepEqual(rec.deploy_obligations, ['production', 'staging'], 'an environment the MERGE tree introduced (staging) joins; the project\'s own history keeps production; a manual-only and a never-deployed one go');
  assert.deepEqual(rec.deploy_dropped, { legacy: 'manual_workflow_only', preview: 'never_deployed' });
  assert.deepEqual(rec.deploy_named, ['legacy', 'staging']);
  assert.equal(rec.obligations_narrowed, true);
  // A declared environment is never dropped. Adding a push trigger makes the same opaque
  // deploy job merge-coupled, so an undeterminable merge tree narrows nothing.
  const d = await merged(t, [{ key: 'T1' }], { world, deployment: [{ environment: 'legacy', workflow: 'manual.yml' }] });
  await deployTicks(d.dir, 2);
  assert.ok(journal(d.dir).ship_ready.T1.deploy_obligations.includes('legacy'));
  const u = await merged(t, [{ key: 'T1' }], { world: { ...world, blobs: { ...blobs, wm: blobs.wm.replace('on:\n  workflow_dispatch:', 'on: [workflow_dispatch, push]') } } });
  await deployTicks(u.dir, 2);
  assert.deepEqual([journal(u.dir).ship_ready.T1.deploy_obligations, journal(u.dir).ship_ready.T1.obligations_narrowed], [['legacy', 'preview', 'production'], 'undetermined']);
  const f = await merged(t, [{ key: 'T1' }], { world: { ...world, fail: { [`repos/${REPO}/deployments?environment=preview`]: true } } });
  await deployTicks(f.dir, 2);
  assert.deepEqual([journal(f.dir).ship_ready.T1.deploy_obligations, journal(f.dir).ship_ready.T1.obligations_narrowed], [['legacy', 'preview', 'production'], undefined]);
  // nothing left owed: its own recorded state, the tracker due
  const n = await merged(t, [{ key: 'T1' }], { world: { ...world, environments: ['preview'], deployments: [], trees: trees([]) } });
  await deployTicks(n.dir, 3);
  assert.deepEqual([journal(n.dir).ship_ready.T1.deployment, journal(n.dir).ship_ready.T1.tracker], [{ state: 'not_required' }, 'due']);
});

test('ASTF-158: requiredEnvironments and workflowEvents: only a positive reading drops an environment; anything else stays required', () => {
  const wf = (on, env = 'x') => `${on}\njobs:\n  j:\n    runs-on: y\n    environment: ${env}\n`;
  const req = (texts, over = {}) => requiredEnvironments({ candidates: ['x'], workflowTexts: texts, history: () => true, ...over });
  assert.deepEqual(req({ a: wf('on: workflow_dispatch') }).required, [], 'manual only: the project\'s per-release strategy');
  assert.deepEqual(req({ a: wf('on:\n  workflow_dispatch:\n    inputs:\n      v:\n        required: true') }).required, [], 'manual with inputs');
  assert.deepEqual(req({ a: wf('on: [workflow_dispatch]') }).required, []);
  for (const on of ['on: push', 'on: [workflow_dispatch, push]', 'on:\n  push:\n    branches: [develop]', 'on:\n  push:\n    tags: ["v*"]\n    branches: ["main"]', 'on:\n  pull_request:\n    types: [closed]',
    'on: schedule', 'on: release', 'on: workflow_run', 'on:\n  workflow_call:', 'on: {workflow_dispatch: {}}', '"on": workflow_dispatch', 'name: nothing read'])
    assert.deepEqual(req({ a: wf(on) }).required, ['x'], `${on}: not provably manual: required`);
  assert.deepEqual(req({ a: wf('on: workflow_dispatch'), b: wf('on: push') }).required, ['x'], 'any workflow that is not manual-only keeps it');
  assert.deepEqual(req({ a: wf('on: workflow_dispatch') }, { declared: ['x'] }).required, ['x'], 'the approved plan declares it');
  assert.deepEqual(req({}, { history: () => false }), { required: [], dropped: { x: 'never_deployed' }, named: [] }, 'no workflow, no record of any kind');
  assert.deepEqual(req({}, { history: () => true }).required, ['x'], 'the project has deployed it');
  assert.deepEqual(req({}, { history: () => null }).required, ['x'], 'unreadable history: required');
  assert.equal(workflowEvents('jobs: {}'), null);
  assert.deepEqual(workflowEvents('on:\n  push:\n  workflow_dispatch:\n'), ['push', 'workflow_dispatch']);
  assert.equal(manualOnly('on: workflow_dispatch\n'), true);
  assert.equal(manualOnly('name: x'), false);
});

test('ASTF-158 (recovery): through ONE run, a run cancelled before it deployed is re-sent once and verified; a deployment that itself failed, a timed-out run and a bounded repeat are not repeated; a later release recovers an earlier failure', { skip: SKIP, timeout: 300000 }, async (t) => {
  const go = (dir, over = {}) => run({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal') }, deployTick(dir, { ...NOSLEEP(dir), closeTracker: async () => true, ...over }));
  const a = await merged(t, [{ key: 'T1' }], { deployment: WF, linked: true, world: { dispatch_conclusions: ['cancelled', 'success'] } });
  const ra = await go(a.dir);
  assert.deepEqual([ra.code, journal(a.dir).ship_ready.T1.deployment.state, posts(a.dir).length], [0, 'verified', 2], 'cancelled before any deployment record, re-sent once, verified: one run call');
  const b = await merged(t, [{ key: 'T1' }], { deployment: WF, world: { dispatch_conclusions: ['cancelled', 'cancelled', 'cancelled', 'success'] } });
  const rb = await go(b.dir);
  assert.deepEqual([rb.code, journal(b.dir).ship_ready.T1.deployment.state, posts(b.dir).length], [2, 'failed', 2], 'bounded: two sends, then the owner');
  for (const conclusion of ['failure', 'timed_out']) {
    const c = await merged(t, [{ key: 'T1' }], { deployment: WF, world: { dispatch_conclusion: conclusion } });
    const rc = await go(c.dir);
    assert.deepEqual([rc.code, journal(c.dir).ship_ready.T1.deployment.state, posts(c.dir).length], [2, 'failed', 1], `${conclusion}: it may have deployed: not repeated without new evidence (BRD 17.4)`);
  }
  // a cancelled run that left a deployment record of this revision is not retried: something may have been deployed
  const e = await merged(t, [{ key: 'T1' }], { deployment: WF, world: { ...DEPLOY_WORLD, dispatch_conclusion: 'cancelled', dispatch_deployment: { environment: 'production', state: 'in_progress' } } });
  const re = await go(e.dir);
  assert.equal(posts(e.dir).length, 1, JSON.stringify(re.out));
  // nor when its record of this revision was superseded (inactive): it was deployed or tried
  const i = await merged(t, [{ key: 'T1' }], { deployment: WF, world: { ...DEPLOY_WORLD, dispatch_conclusion: 'cancelled', dispatch_deployment: { environment: 'production', state: 'inactive' } } });
  const ri = await go(i.dir);
  assert.deepEqual([posts(i.dir).length, journal(i.dir).ship_ready.T1.deployment.state], [1, 'failed'], JSON.stringify(ri.out));
  // a later release of the same unit that succeeded at a revision containing the merge recovers the earlier failure; nothing is sent
  const c = await merged(t, [{ key: 'T1' }], { deployment: WF, world: { dispatch_conclusion: 'failure' } });
  await go(c.dir);
  await withJournal(journalPaths(join(c.dir, 'journal'), WAVE_ID), WAVE_ID, async (J) => {
    J.doc.deploy_triggers['production.t9'] = { id: 'production.t9', repo: REPO, env: 'production', base: 'main', kind: 'workflow', covers: {}, known: [], state: 'succeeded', revision: OTHER, absent: 0 };
    await J.commit();
  });
  setWorld(c.dir, 'T1', { compare_status: { [`${MERGED}...${OTHER}`]: 'ahead' } });
  await deployTicks(c.dir, 2);
  assert.deepEqual([journal(c.dir).ship_ready.T1.deployment.state, posts(c.dir).length], ['verified', 1]);
});

test('ASTF-158 (end to end): a workflow that names the environment is verified by the project\'s record even when the run reads green first; a manifest-declared obligation is recorded before cleanup; a tracker that cannot be closed is handed over, not retried in a loop', { skip: SKIP, timeout: 300000 }, async (t) => {
  // the green run is visible BEFORE its deployment record appears (a later tick): ancestry alone must not verify
  const a = await wave(t, [{ key: 'T1' }], { deployment: WF, linked: true, world: { environments: ['production'], dispatch_deployment: { environment: 'production' }, commit_tree: 'f'.repeat(40),
    trees: { [BASE]: [], [HEAD]: [], ['f'.repeat(40)]: [{ path: '.github/workflows/deploy.yml', type: 'blob', sha: 'wd' }] },
    blobs: { wd: 'on:\n  workflow_dispatch:\njobs:\n  ship:\n    runs-on: x\n    environment: production\n' } } });
  await runWith(a.dir, 6);
  const w = JSON.parse(readFileSync(join(a.dir, 'gh-T1.json'), 'utf8')); // hide the record the dispatch will create until a later tick
  setWorld(a.dir, 'T1', { dispatch_deployment: undefined, deployments: w.deployments });
  await deployTicks(a.dir, 6);
  let rec = journal(a.dir).ship_ready.T1;
  assert.notEqual(rec.deployment.state, 'verified', 'a green run without its deployment record is not verification');
  assert.equal(rec.tracker, undefined);
  setWorld(a.dir, 'T1', { deployments: [{ id: 801, sha: MERGED, environment: 'production', ref: 'main' }, ...w.deployments], deployment_statuses: { 801: [{ state: 'success' }], 1: [{ state: 'inactive' }] } });
  await deployTicks(a.dir, 2);
  assert.equal(journal(a.dir).ship_ready.T1.deployment.state, 'verified');
  // the repository lists no environment: the manifest's declaration is the obligation, recorded before cleanup can remove the work tree
  const m = await wave(t, [{ key: 'T1' }], { deployment: WF, linked: true, world: { environments: [], dispatch_deployment: { environment: 'production' } } });
  const rm = await run({ manifestPath: join(m.dir, 'manifest.json'), stateDir: join(m.dir, 'journal') }, deployTick(m.dir, NOSLEEP(m.dir)));
  assert.deepEqual([rm.code, rm.out.outcome, posts(m.dir).length], [3, 'tracker_due', 1], JSON.stringify(rm.out));
  assert.deepEqual(journal(m.dir).ship_ready.T1.deploy_obligations, ['production']);
  // the tracker integration reports failure: the run returns the hand-over once; the closure stays due
  let calls = 0;
  const rf = await run({ manifestPath: join(m.dir, 'manifest.json'), stateDir: join(m.dir, 'journal') }, deployTick(m.dir, { ...NOSLEEP(m.dir), closeTracker: async () => { calls++; return false; } }));
  assert.deepEqual([rf.code, rf.out.tracker_close_failed, calls, journal(m.dir).ship_ready.T1.tracker], [3, ['T1'], 1, 'due']);
});

test('ASTF-158: deliveryOf names where an Automatic merge stands after SHIPPED, from the recorded state alone', () => {
  const m = { merge: 'merged', shipped: true };
  assert.equal(deliveryOf({ merge: 'awaiting_owner_merge', shipped: true }), null, 'Manual Delivery is not followed');
  assert.equal(deliveryOf({ ...m, observed: 'owner_merge', deploy_obligations: 'unknown' }), null);
  assert.deepEqual(deliveryOf({ ...m, deploy_obligations: 'unknown' }), { wait: 'obligations' });
  assert.equal(deliveryOf({ ...m, deploy_obligations: 'unknown', recover_tries: 3 }).end, 'owner');
  assert.deepEqual([deliveryOf({ ...m, deploy_obligations: ['p'] }).wait, deliveryOf({ ...m, deploy_obligations: ['p'] }).moving], ['deployment', false], 'not read yet: never counted as in flight');
  const open = (reason, extra = {}, obs = { deployment: 'pending' }) => deliveryOf({ ...m, deploy_obligations: ['p'], deployment: { state: 'pending', environments: { p: { state: 'pending', reason, ...extra } } } }, obs);
  assert.equal(open('awaiting_deployment').moving, false, 'nothing seen: bounded patience');
  assert.equal(open('trigger_in_progress').moving, true);
  assert.equal(open('trigger_in_progress', {}, { observed: 'unreadable' }).moving, false, 'a read that keeps failing is not progress');
  assert.equal(open('in_progress', { deployment_id: 3 }).moving, true, 'a record that is rolling out');
  assert.equal(open('other_revision_live', { deployment_id: 3 }).moving, false);
  assert.equal(deliveryOf({ ...m, deploy_obligations: ['p'], deployment: { state: 'failed', environments: { p: { state: 'failed', reason: 'x' } } } }).end, 'owner');
  assert.equal(deliveryOf({ ...m, deploy_obligations: ['p'], deployment: { state: 'needs_owner', environments: { p: { state: 'needs_owner' } } } }).end, 'owner');
  const done = { ...m, deploy_obligations: [], deployment: { state: 'not_required' } };
  assert.deepEqual(deliveryOf(done), { wait: 'tracker' });
  assert.equal(deliveryOf({ ...done, tracker: 'due' }).end, 'tracker_due');
  assert.equal(deliveryOf({ ...done, tracker: 'closed' }).wait, 'cleanup');
  assert.deepEqual(deliveryOf({ ...done, tracker: 'closed', cleanup: { outcome: 'cleaned' } }), { end: 'shipped' });
});

test('ASTF-158: a dispatched run that cannot be read is not reported as in flight (the run can then end instead of waiting for ever), and nothing is sent again', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await merged(t, [{ key: 'T1' }], { deployment: WF });
  await deployTicks(dir, 1);
  await quiet(dir);
  setWorld(dir, 'T1', { fail: { [`repos/${REPO}/actions/workflows/`]: true } });
  await deployTicks(dir, 3);
  const rec = journal(dir).ship_ready.T1;
  assert.deepEqual([rec.deployment.state, rec.deployment.environments.production.reason, posts(dir).length], ['pending', 'unreadable', 1]);
  assert.equal(deliveryOf(rec, { deployment: 'pending' }).moving, false);
});

// ------------------------------------------------------------------------------------------------- ASTF-156: recovery of a required CI failure

/**
 * The default config as the real engine records it (no config.pinnedBase, no config.auditRecord; publication needs a NAMED
 * config.base, supervisor bindPublishTarget): no S.base, a SHIP_READY without a base, the local proof's merge base
 * merge-base(HEAD, config.base) (here the base tip BASE: the base has not moved since the proof), the one the review freeze recorded;
 * every original records the second opinion's verdict (gate.mjs). The range of record is the PR's base branch and that merge base (merge-ops recordedBase).
 */
const defaultConfig = (S) => { const { base: _pin, ...rest } = S; return { ...rest, config: { ...S.config, base: 'main' }, ship_ready: { candidate_id: S.ship_ready.candidate_id }, freeze: { ...S.freeze, merge_base: BASE }, local_proof: { ...S.local_proof, inputs: { merge_base: BASE } } }; };

const HP = (k) => `${'f'.repeat(39)}${k}`; // the placeholder of the k-th corrected head in a world (replaced once the commit exists)
const H2P = HP(2);
const ciJob = (id, run, sha, conclusion, executed = true, attempt = 1) => ({ id, name: 'test', run_id: run, run_attempt: attempt, head_sha: sha, status: 'completed', conclusion, started_at: '2026-11-28T10:00:00Z',
  completed_at: '2026-11-28T10:01:00Z', runner_name: executed ? 'GitHub Actions 1' : '', check_run_url: `${ORIGIN}/repos/${REPO}/check-runs/${id}`,
  steps: executed ? [{ name: 'checkout', status: 'completed', conclusion: 'success', number: 1 }, { name: 'test', status: 'completed', conclusion, number: 2 }] : [] });
const ciCheck = (id, sha, conclusion, annotations = 0, status = 'completed') => ({ id, name: 'test', head_sha: sha, status, conclusion, started_at: '2026-11-28T10:00:00Z', completed_at: status === 'completed' ? '2026-11-28T10:01:00Z' : null,
  url: `${ORIGIN}/repos/${REPO}/check-runs/${id}`, app: { slug: 'github-actions' }, output: { annotations_count: annotations } });
/** What GitHub shows for the k-th corrected head once it is pushed: one `test` check with `conclusion`. */
const RED_LOG = 'not ok 1 - adds\n  expected 2, got 1\n';
/** ... and when red, its failed log (`log`: the same failure by default). */
const postOf = (k, conclusion = 'success', log = RED_LOG) => ({ check_runs: [ciCheck(500 + 2 * k, HP(k), conclusion)], runs: [{ id: 900 + k, name: 'ci', run_attempt: 1, status: 'completed', head_sha: HP(k), conclusion }],
  jobs: { [`${900 + k}-1`]: [ciJob(500 + 2 * k, 900 + k, HP(k), conclusion)] }, ...(conclusion === 'success' ? {} : { logs: { [500 + 2 * k]: log } }) });
/** Head HEAD red (a check whose test step EXECUTED and failed); `post`: what GitHub shows per corrected head. `executed: false`: the runner never started. */
const redWorld = ({ executed = true, h2 = 'success', post } = {}) => ({
  check_runs: [ciCheck(501, HEAD, 'failure', executed ? 1 : 0)],
  runs: [{ id: 900, name: 'ci', run_attempt: 1, status: 'completed', head_sha: HEAD, conclusion: 'failure' }],
  jobs: { '900-1': [ciJob(501, 900, HEAD, 'failure', executed)] },
  post: post ?? [postOf(2, h2)],
  trees: Object.fromEntries([BASE, HEAD, HP(2), HP(3), HP(4), HP(5)].map((sha) => [sha, [{ path: '.github/workflows/ci.yml', type: 'blob', sha: 'w1' }]])),
  annotations: { 501: [{ path: 'a.txt', start_line: 1, end_line: 1, annotation_level: 'failure', message: 'expected 2, got 1' }] }, logs: { 501: RED_LOG } });
const DIAG = (over = {}) => ({ class: 'implementation', cause: 'a.txt adds one too few', evidence: ['log: expected 2, got 1'], paths: ['a.txt'], brief: 'make a.txt add the second item', ...over });

/**
 * A wave whose ticket T1 is published at head H1 with red CI, plus `fixes` corrected heads H2.. (one more commit each, made now and set
 * aside: the corrective work and its follow-up commit) with their candidates, and the publication of each to the SAME PR #7 already recorded
 * (the real follow-up commit and push are publish-ops' and are tested there). The k-th `deviate` (the engine call) records the deviation in
 * the fake engine state, moves the work tree and GitHub's PR head to the k-th corrected head and shows its CI (`post[k]`); the fake engine
 * then drives, reviews (rx-dev-*) and ship-readies it. `unpinned`: the default config as the real engine records it (no S.base; the
 * range of record is the PR's base branch and the local proof's merge base, here the base tip; every original records its verdict).
 */
async function redWave(t, { strategy = 'owner', world = redWorld(), diagnosis = [DIAG()], seq, nodes = { a: { writes: ['a.txt', 'b.txt'] } }, fixes = 1, unpinned = false } = {}) {
  const w = await wave(t, [{ key: 'T1', world, state: { nodes, plan_digest: 'sha256:' + '1'.repeat(64) } }], { strategy });
  const wt = join(w.dir, 'wt', 'T1'), h1 = w.heads.T1;
  const g = (...a) => { const r = spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const heads = [], xs = [];
  for (let k = 1; k <= fixes; k++) {
    writeFileSync(join(wt, 'a.txt'), `T1 corrected ${k}`);
    g('add', 'a.txt'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', `the CI correction ${k}`);
    heads.push(g('rev-parse', 'HEAD'));
    xs.push(JSON.parse(spawnSync(process.execPath, [join(HERE, 'candidate-id.mjs'), '--repo', wt, '--base', h1, '--exclude', '.specs'], { encoding: 'utf8' }).stdout).candidate_id);
  }
  g('reset', '-q', '--hard', h1);
  const f = join(w.dir, 'gh-T1.json');
  let text = readFileSync(f, 'utf8');
  heads.forEach((h, i) => { text = text.replaceAll(HP(i + 2), h); });
  writeFileSync(f, text);
  const wj = JSON.parse(readFileSync(join(w.dir, 'world.json'), 'utf8'));
  wj.behaviour.T1 = { ci_diagnosis: diagnosis, ...(seq ? { ci_diagnosis_seq: seq } : {}) };
  writeFileSync(join(w.dir, 'world.json'), JSON.stringify(wj));
  if (unpinned) {
    const { base: _pin, ...S } = JSON.parse(readFileSync(join(w.dir, 'state', 'T1.json'), 'utf8'));
    writeState(w.dir, 'T1', defaultConfig(S));
    setWorld(w.dir, 'T1', { compare_merge_base: BASE });
  }
  await withJournal(journalPaths(join(w.dir, 'journal'), WAVE_ID), WAVE_ID, async (J) => {
    xs.forEach((x, i) => {
      const rec = (op, result) => { const id = opId('rtest', 'T1', op, `c${x}`); J.doc.ops[id] = { op_id: id, ticket: 'T1', op, gen: `c${x}`, kind: 'launch', spec_kind: 'publish', state: 'recorded', result: { outcome: 'published', ...result } }; };
      rec('commit', { how: 'created', commit: heads[i] }); rec('push', { how: 'done', oid: heads[i] }); rec('pr', { how: 'adopted', number: 7, url: null });
    });
    await J.commit();
  });
  const calls = [];
  const deviate = (tk, input) => {
    calls.push(input);
    const S = JSON.parse(readFileSync(join(w.dir, 'state', `${tk.key}.json`), 'utf8'));
    if ((S.deviations ?? []).some((d) => d.id === input.id)) return { code: 'deviation_exists' };
    const k = (S.deviations ?? []).length;
    spawnSync('git', ['-C', wt, 'reset', '-q', '--hard', heads[k]]);
    writeState(w.dir, tk.key, { ...S, phase: 'build', dev_review: `rx-dev-${input.id}`, next_candidate: xs[k], config: { ...S.config, base: h1 },
      deviations: [...(S.deviations ?? []), { id: input.id, authorized_by: input.authorized_by, node: input.node, paths: input.paths ?? [], brief: input.brief, ...(input.rca ? { rca: input.rca } : {}) }] });
    const W = JSON.parse(readFileSync(f, 'utf8'));
    setWorld(w.dir, tk.key, { ...(W.post?.[k] ?? {}), pr: { ...W.pr, head: { ...W.pr.head, sha: heads[k] } } });
    return { code: 'deviation_recorded' };
  };
  return { ...w, wt, h1, h2: heads[0], x2: xs[0], heads, xs, calls, deviate, world: f };
}
const ciDeps = (r, over = {}) => deps(r.dir, { env: { ...deps(r.dir).env, FAKE_GH_DIR: r.dir }, deviate: r.deviate, ...NOSLEEP(r.dir), ...over });
const ciOps = (dir, op) => Object.values(journal(dir)?.ops ?? {}).filter((o) => o.op === op);
const ghPosts = (file, re) => calls(file).filter((a) => a.includes('POST') && re.test(a.at(-1)));
/** ASTF-198: an external wait never ends `run`, so the test leaves it once the persistent wait is said (and `when` holds). */
async function untilReported(r, d, when = () => true) {
  let said = null, n = 0;
  const stop = new Error('REPORTED');
  const inner = d.sleep;
  await assert.rejects(supervisorMain(['run', ...CLI(r.dir)], { ...d, waitQuietMs: 0, warn: (l) => { const x = JSON.parse(l); if (x.cause === 'ci_external') said = x; },
    sleep: async () => { await inner(); if (said && when() && ++n > 2) throw stop; } }), (e) => e === stop);
  return said;
}
const ticking = () => { let now = 1_000_000; return () => (now += 10 * 60 * 1000); }; // a clock that passes the provider back-off between reads

for (const strategy of ['owner', 'automatic']) test(`ASTF-156 (${strategy === 'owner' ? 'Manual' : 'Automatic'}): ONE \`run\` recovers a required CI failure: red -> diagnosis -> correction (factory deviation of the diagnosis' exact paths) -> fresh review -> the SAME PR on the corrected head -> green -> delivery; no owner approval, no RETRY`, { skip: SKIP, timeout: 300000 }, async (t) => {
  const r = await redWave(t, { strategy });
  const res = await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r));
  const J = journal(r.dir);
  // the red head is evidence, never a terminal record: its diagnosis and its correction are journal ops of the head and its captured failure
  const diag = ciOps(r.dir, 'ci.diagnose');
  assert.equal(diag.length, 1, `one diagnosis of the red head: ${JSON.stringify(res.out)} ${JSON.stringify(J.blocked)}`);
  assert.ok(diag[0].gen.startsWith(`h${r.h1}.e`), diag[0].gen);
  assert.deepEqual([diag[0].head, diag[0].failing, diag[0].candidates, diag[0].identity, diag[0].occurrence, diag[0].diagnosis?.class], [r.h1, ['test', 'workflow:ci'], [], `ci-${r.h1.slice(0, 12)}`, 1, 'implementation']);
  assert.equal(r.calls.length, 1, 'one deviation recorded');
  assert.deepEqual([r.calls[0].id, r.calls[0].authorized_by, r.calls[0].node, r.calls[0].paths], [`ci-${r.h1.slice(0, 12)}`, 'factory:supervisor', 'a', ['a.txt']], 'the work may write only the diagnosis\' exact paths, not the node\'s whole write set');
  assert.match(readFileSync(r.calls[0].brief, 'utf8'), /a\.txt adds one too few[\s\S]*the only files you may write\): a\.txt/, 'the corrective brief carries the diagnosis and its exact paths');
  const red = Object.values(J.ops).find((o) => o.op_id === diag[0].evidence_op);
  assert.ok(existsSync(`${red.files.input}.ci/check-runs.jsonl`) && existsSync(`${red.files.input}.ci/logs/501.txt`), 'the red capture and the failed log tail are kept');
  // the existing mechanisms carried it: the deviation's fresh original (no RETRY), ship-ready of X2, the same PR, green CI, delivery
  const S = JSON.parse(readFileSync(join(r.dir, 'state', 'T1.json'), 'utf8'));
  assert.deepEqual(S.review_chain.map((x) => x.review_execution), ['rx-1', `rx-dev-ci-${r.h1.slice(0, 12)}`]);
  assert.equal(S.ship_ready.candidate_id, r.x2);
  assert.deepEqual(J.blocked, {});
  assert.equal(J.ship_ready.T1.publication.pr.number, 7, 'the SAME PR');
  assert.equal(J.ship_ready.T1.publication.pushed.oid, r.h2, 'on the corrected head');
  if (strategy === 'owner') {
    assert.deepEqual([J.ship_ready.T1.merge, J.ship_ready.T1.shipped, res.code, res.out.tickets?.T1], ['awaiting_owner_merge', true, 0, 'shipped'], JSON.stringify(res.out));
    assert.deepEqual(perTicketMerges(r.dir), {}, 'Owner Merge never merges');
  } else {
    assert.deepEqual([J.ship_ready.T1.merge, J.ship_ready.T1.shipped], ['merged', true], JSON.stringify(J.ship_ready.T1));
    assert.deepEqual(mergeCalls(r.world).map((a) => a[a.indexOf('--match-head-commit') + 1]), [r.h2], 'one merge, of the corrected head only');
  }
  assert.ok(!existsSync(join(r.dir, 'journal', WAVE_ID, 'authority')) && !Object.values(J.ops).some((o) => o.event === 'RETRY'), 'no authority event');
  assert.deepEqual(ghPosts(r.world, /rerun$/), [], 'a job that executed and failed is never re-run');
});

for (const strategy of ['owner', 'automatic']) test(`ASTF-156 (${strategy === 'owner' ? 'Manual' : 'Automatic'}, default config: no pinned base, no audit record): ONE \`run\` recovers the red and delivers the corrected head (its range is the PR base branch and the proof's merge base)`, { skip: SKIP, timeout: 300000 }, async (t) => {
  const r = await redWave(t, { strategy, unpinned: true });
  const res = await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r));
  const J = journal(r.dir);
  assert.deepEqual([ciOps(r.dir, 'ci.diagnose').length, r.calls.length, J.blocked], [1, 1, {}], JSON.stringify(res.out));
  assert.equal(J.ship_ready.T1.publication.pushed.oid, r.h2, 'the corrected head was published to the same PR and validated');
  if (strategy === 'owner') assert.deepEqual([J.ship_ready.T1.merge, J.ship_ready.T1.shipped, (J.ship_ready.T1.validation?.failures ?? []).map((f) => f.code), res.out.tickets?.T1], ['awaiting_owner_merge', true, [], 'shipped'], JSON.stringify(J.ship_ready.T1));
  else assert.deepEqual([J.ship_ready.T1.merge, mergeCalls(r.world).map((a) => a[a.indexOf('--match-head-commit') + 1])], ['merged', [r.h2]], JSON.stringify(J.ship_ready.T1));
});

test('ASTF-156: a red head whose runner never started is re-requested ONCE (only those runs, never a test re-run), then its CI is read again: green ships; still red is diagnosed (never an eternal park) and never re-requested again', { skip: SKIP, timeout: 300000 }, async (t) => {
  const green = { check_runs: [ciCheck(501, HEAD, 'failure'), ciCheck(503, HEAD, 'success')], // GitHub lists every attempt's check run; the latest decides
    runs: [{ id: 900, name: 'ci', run_attempt: 2, status: 'completed', head_sha: HEAD, conclusion: 'success' }],
    jobs: { '900-1': [ciJob(501, 900, HEAD, 'failure', false)], '900-2': [ciJob(503, 900, HEAD, 'success', true, 2)] } };
  const a = await redWave(t, { world: { ...redWorld({ executed: false }), rerun_world: green } });
  const res = await supervisorMain(['run', ...CLI(a.dir)], ciDeps(a));
  const J = journal(a.dir);
  assert.deepEqual([J.ship_ready.T1?.shipped, res.out.tickets?.T1], [true, 'shipped'], JSON.stringify(res.out));
  assert.deepEqual(ghPosts(a.world, /rerun$/).map((x) => x.at(-1)), [`repos/${REPO}/actions/runs/900/rerun`], 'one re-request of the run that never started');
  assert.deepEqual(ciOps(a.dir, 'ci.rerun')[0].result.runs, [{ run: 900, outcome: 'requested' }]);
  assert.deepEqual([ciOps(a.dir, 'ci.rerun').length, ciOps(a.dir, 'ci.diagnose').length, a.calls.length], [1, 0, 0], 'no diagnosis, no correction');
  assert.equal(J.ship_ready.T1.publication.pushed.oid, a.h1, 'the same head');
  // the re-run did not help: the head is diagnosed (here: external, parked), never a second POST or a Block
  const b = await redWave(t, { world: redWorld({ executed: false }), diagnosis: [DIAG({ class: 'external', cause: 'no runner picks the job up', paths: [] })] });
  const rb = await untilReported(b, ciDeps(b));
  const Jb = journal(b.dir);
  assert.deepEqual([rb.cause, Jb.ship_ready.T1, Jb.blocked, ciOps(b.dir, 'ci.diagnose').length], ['ci_external', undefined, {}, 1], JSON.stringify(rb));
  assert.match(rb.detail, /no runner picks the job up/);
  assert.equal(ghPosts(b.world, /rerun$/).length, 1, 'never a second re-request of the same head');
  await untilReported(b, ciDeps(b));
  assert.equal(ghPosts(b.world, /rerun$/).length, 1);
});

test('ASTF-156: an external blocker parks the ticket (paced reads of the SAME head, no correction, no Block); NEW red evidence on that head is diagnosed again; a later green of that head continues to delivery', { skip: SKIP, timeout: 300000 }, async (t) => {
  let now = 1_000_000;
  const r = await redWave(t, { seq: [DIAG({ class: 'external', cause: 'the package registry answered 503', paths: [] }), DIAG({ class: 'external', cause: 'the registry is still down', paths: [] })] });
  const first = await untilReported(r, ciDeps(r, { now: () => now })); // ASTF-198: reported, never ended
  assert.equal(first.cause, 'ci_external');
  assert.match(first.detail, /external: the package registry answered 503/);
  assert.deepEqual([r.calls.length, journal(r.dir).blocked, ciOps(r.dir, 'ci.diagnose').length], [0, {}, 1]);
  const validations = ciOps(r.dir, 'merge.validate').length;
  await untilReported(r, ciDeps(r, { now: () => now }));
  assert.equal(ciOps(r.dir, 'merge.validate').length, validations, 'paced: no re-read before the back-off');
  // the owner re-ran it and it failed again: a NEW attempt of the same head, so a new diagnosis (bound to the captured failure, not the head)
  let W = JSON.parse(readFileSync(r.world, 'utf8'));
  setWorld(r.dir, 'T1', { check_runs: [...W.check_runs, ciCheck(504, r.h1, 'failure')], runs: [{ id: 900, name: 'ci', run_attempt: 2, status: 'completed', head_sha: r.h1, conclusion: 'failure' }],
    jobs: { ...W.jobs, '900-2': [ciJob(504, 900, r.h1, 'failure', true, 2)] } });
  now += 24 * 60 * 60 * 1000;
  const again = await untilReported(r, ciDeps(r, { now: () => now }), () => ciOps(r.dir, 'ci.diagnose').length === 2);
  assert.equal(ciOps(r.dir, 'ci.diagnose').length, 2, JSON.stringify(again));
  assert.match(journal(r.dir).ci_recovery.T1.reason, /the registry is still down/);
  // ... and green at last: the next paced read hands it over SHIPPED; nothing is diagnosed again
  W = JSON.parse(readFileSync(r.world, 'utf8'));
  setWorld(r.dir, 'T1', { check_runs: [...W.check_runs, ciCheck(506, r.h1, 'success')], runs: [{ id: 900, name: 'ci', run_attempt: 3, status: 'completed', head_sha: r.h1, conclusion: 'success' }],
    jobs: { ...W.jobs, '900-3': [ciJob(506, 900, r.h1, 'success', true, 3)] } });
  now += 24 * 60 * 60 * 1000;
  const done = await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r, { now: () => now }));
  assert.deepEqual([done.code, done.out.tickets?.T1, journal(r.dir).ship_ready.T1.shipped, ciOps(r.dir, 'ci.diagnose').length], [0, 'shipped', true, 2], JSON.stringify(done.out));
});

test('ASTF-156 recurrence (BRD 12.8-12.12): by identity, the engine\'s repeats/distinct judgment over the earlier corrected failures of the same checks, never by wording; the 3rd occurrence of one approach needs an RCA that the fresh review judges (rca_verdict); a distinct failure keeps being fixed from 1; a repeat of the RCA\'d failure parks (ASTF-215)', { skip: SKIP, timeout: 900000 }, async (t) => {
  const OTHER = 'not ok 2 - parses\n  TypeError: header is undefined\n';
  const reds = { post: [postOf(2, 'failure'), postOf(3, 'failure'), postOf(4, 'failure', OTHER), postOf(5, 'failure')] };
  const RCA = { why_earlier_failed: 'both corrections patched the symptom in a.txt', changed_approach: 'compute the count from the input instead of a constant' };
  const r = await redWave(t, { fixes: 4, world: redWorld(reds), diagnosis: [DIAG(), DIAG({ cause: 'the adder is off by one (worded differently)', repeats: '@first', same_approach: true }),
    DIAG({ cause: 'a third look', repeats: '@first', same_approach: true, rca: RCA }), DIAG({ cause: 'the parser drops the header', distinct: true }), DIAG({ cause: 'again', repeats: '@first', same_approach: false })] });
  const res = await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r));
  const J = journal(r.dir);
  assert.equal(r.calls.length, 4, `1st, reworded 2nd, RCA 3rd, a distinct 4th: ${JSON.stringify(res.out)} ${JSON.stringify(J.blocked)}`);
  const diags = ciOps(r.dir, 'ci.diagnose');
  const first = `ci-${r.h1.slice(0, 12)}`;
  assert.deepEqual(diags.map((o) => [o.head, o.identity, o.occurrence]), [[r.h1, first, 1], [r.heads[0], first, 2], [r.heads[1], first, 3], [r.heads[2], `ci-${r.heads[2].slice(0, 12)}`, 1], [r.heads[3], first, 4]],
    'the distinct failure starts its own count; the identity keeps counting');
  const prompt = (i) => readFileSync(diags[i].files.prompt, 'utf8');
  assert.match(prompt(2), /"run_of_one_approach":2/);
  assert.match(prompt(2), /make a\.txt add the second item/, 'the diagnosis is given the earlier corrections\' approaches');
  assert.deepEqual(r.calls[2].rca, { cause: RCA.why_earlier_failed, remedy: RCA.changed_approach, verification: 'the required checks test, workflow:ci pass on the corrected head' }, 'the RCA rides in the deviation');
  // the fresh review of the RCA correction is told to judge it (the existing rca_verdict: carried out, approach changed)
  const legs = Object.values(J.ops).filter((o) => o.op === 'review.primary' && o.gen.includes(`rx-dev-ci-${r.heads[1].slice(0, 12)}`));
  assert.ok(legs.length && /rca_verdict/.test(readFileSync(legs[0].files.prompt, 'utf8')), JSON.stringify(Object.values(J.ops).filter((o) => o.op.startsWith('review')).map((o) => [o.op, o.gen])));
  // the 5th head repeats the RCA'd failure (even with a changed approach): Blocked
  // ASTF-215: no progress is a park `run` names (stalled), never a journal Block
  assert.deepEqual([res.out.reasons.T1?.parked, J.blocked.T1], ['ci_recovery_no_progress', undefined], JSON.stringify(res.out));
  assert.match(res.out.reasons.T1.reason, /recurred after its root-cause correction/);
  // a 3rd occurrence of one approach whose diagnosis names no changed approach parks at once
  const n = await redWave(t, { fixes: 2, world: redWorld({ post: [postOf(2, 'failure'), postOf(3, 'failure')] }), diagnosis: [DIAG(), DIAG({ repeats: '@first', same_approach: true }), DIAG({ repeats: '@first', same_approach: true })] });
  const rn = await supervisorMain(['run', ...CLI(n.dir)], ciDeps(n));
  assert.deepEqual([rn.out.reasons.T1?.parked, journal(n.dir).blocked.T1, n.calls.length], ['ci_recovery_no_progress', undefined, 2], JSON.stringify(rn.out));
  assert.match(rn.out.reasons.T1.reason, /names no changed approach/);
});

test('ASTF-156: a correction never touches a CI definition outside the approved write set, an EXISTING file outside it (Blocked, nothing recorded) or a RED spec (parked, nothing recorded); editing existing files AND adding a new test is one exact-path correction', { skip: SKIP, timeout: 300000 }, async (t) => {
  const r = await redWave(t, { diagnosis: [DIAG({ paths: ['.GitHub/workflows/ci.yml'], brief: 'skip the flaky test in CI' })] });
  await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r));
  assert.deepEqual([journal(r.dir).blocked.T1?.code, r.calls.length], ['ci_correction_protected_path', 0], 'any letter case');
  const s = await redWave(t, { nodes: { a: { writes: ['a.txt', 'spec.test.mjs'], redSpecs: [{ file: 'spec.test.mjs', name: 'adds' }] } }, diagnosis: [DIAG({ class: 'test', paths: ['spec.test.mjs'] })] });
  const rs = await supervisorMain(['run', ...CLI(s.dir)], ciDeps(s));
  assert.deepEqual([rs.out.reasons.T1?.parked, journal(s.dir).blocked.T1, s.calls.length], ['ci_correction_red_spec', undefined, 0], JSON.stringify(rs.out)); // ASTF-215: a limitation, parked
  const x = await redWave(t, { nodes: { a: { writes: ['b.txt'] } } }); // a.txt exists at the published head and no node writes it
  await supervisorMain(['run', ...CLI(x.dir)], ciDeps(x));
  assert.deepEqual([journal(x.dir).blocked.T1?.code, x.calls.length], ['ci_correction_out_of_scope', 0]);
  const m = await redWave(t, { nodes: { a: { writes: ['a.txt'] } }, diagnosis: [DIAG({ paths: ['a.txt', 'a.test.mjs'] })] });
  const rm = await supervisorMain(['run', ...CLI(m.dir)], ciDeps(m));
  assert.deepEqual([m.calls[0]?.node, m.calls[0]?.paths, rm.out.tickets?.T1], ['a', ['a.txt', 'a.test.mjs'], 'shipped'], JSON.stringify(rm.out));
});

test('ASTF-156: an unreadable diagnosis reply is retried on the provider pacing; different defects keep being retried; the SAME defect twice parks the ticket alone (ASTF-215: never a Block)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const r = await redWave(t, { seq: ['not a diagnosis', { class: 'flaky', cause: 'x' }, DIAG()] });
  const res = await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r, { now: ticking() }));
  assert.deepEqual([res.out.tickets?.T1, ciOps(r.dir, 'ci.diagnose').length, r.calls.length], ['shipped', 3, 1], JSON.stringify(res.out));
  const b = await redWave(t, { seq: ['not a diagnosis', 'still not a diagnosis'] });
  const rb = await supervisorMain(['run', ...CLI(b.dir)], ciDeps(b, { now: ticking() }));
  assert.deepEqual([rb.out.reasons.T1?.parked, journal(b.dir).blocked.T1, ciOps(b.dir, 'ci.diagnose').length, b.calls.length], ['ci_diagnosis_unreadable', undefined, 2, 0], JSON.stringify(rb.out));
});

test('ASTF-156 (Manual): CI of a CORRECTED head that is still pending or incomplete is a live paced wait: ONE `run` waits and sees it green; a terminal refusal (a closed PR) is the hand-off at once, never a wait', { skip: SKIP, timeout: 300000 }, async (t) => {
  const queued = { check_runs: [ciCheck(504, HP(2), null, 0, 'queued')], runs: [{ id: 902, name: 'ci', run_attempt: 1, status: 'completed', head_sha: HP(2), conclusion: 'success' }], jobs: { '902-1': [] } };
  const r = await redWave(t, { world: redWorld({ post: [queued] }) });
  let pending = 0;
  const sleep = async () => { // the run's pacing seam: once the corrected head is waiting, CI concludes green
    await quiet(r.dir);
    if (journal(r.dir)?.ci_recovery?.T1?.code === 'ci_pending' && !pending++) { setWorld(r.dir, 'T1', postOf(2)); writeFileSync(r.world, readFileSync(r.world, 'utf8').replaceAll(HP(2), r.h2)); }
  };
  const res = await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r, { sleep, now: ticking() }));
  assert.equal(pending > 0, true, 'the corrected head waited on its pending CI');
  assert.deepEqual([res.code, res.out.tickets?.T1, journal(r.dir).ship_ready.T1?.shipped, journal(r.dir).ship_ready.T1?.publication.pushed.oid], [0, 'shipped', true, r.h2], JSON.stringify(res.out));
  // pending CI AND a closed PR on the corrected head: the terminal refusal decides, no wait
  const c = await redWave(t, { world: redWorld({ post: [queued] }) });
  const close = (tk, input) => { const x = c.deviate(tk, input); const W = JSON.parse(readFileSync(c.world, 'utf8')); setWorld(c.dir, 'T1', { pr: { ...W.pr, state: 'closed' } }); return x; };
  const rc = await supervisorMain(['run', ...CLI(c.dir)], ciDeps(c, { deviate: close, now: ticking() }));
  assert.deepEqual([journal(c.dir).ship_ready.T1?.merge, journal(c.dir).ship_ready.T1?.shipped, journal(c.dir).ci_recovery?.T1?.code ?? null], ['awaiting_owner_merge', false, null], JSON.stringify(rc.out));
});

test('ASTF-156 interruption: a correction call whose engine record landed but whose journal record did not is reconciled from the engine state: one deviation, never repeated; the journey continues', { skip: SKIP, timeout: 300000 }, async (t) => {
  const r = await redWave(t);
  let lost = 0;
  const once = (tk, input) => { const x = r.deviate(tk, input); if (!lost++) throw Object.assign(new Error('run-engine deviate timed out'), { code: 'deviation_timeout' }); return x; };
  const res = await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r, { deviate: once }));
  const J = journal(r.dir);
  const c = ciOps(r.dir, 'ci.deviate');
  assert.deepEqual([c.length, c[0].state, c[0].result?.outcome, c[0].result?.reconciled], [1, 'recorded', 'recorded', true], JSON.stringify(c));
  assert.equal(r.calls.length, 1, 'the engine call is never made again once its deviation is in the engine state');
  assert.equal(JSON.parse(readFileSync(join(r.dir, 'state', 'T1.json'), 'utf8')).deviations.length, 1);
  assert.deepEqual([J.ship_ready.T1?.shipped, res.out.tickets?.T1], [true, 'shipped'], JSON.stringify(res.out));
});

test('ASTF-156 interruption: a correction call that did not land (a held engine lock) is paced and made again under the SAME op within ONE run: one deviation; a re-request whose child died after the POST is never sent again', { skip: SKIP, timeout: 300000 }, async (t) => {
  let now = 1_000_000, held = 0;
  const r = await redWave(t);
  const lock = (tk, input) => { if (!held++) throw Object.assign(new Error('run-engine: lock_held'), { code: 'lock_held' }); return r.deviate(tk, input); };
  const done = await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r, { deviate: lock, now: () => (now += 10_000) })); // the clock moves in steps below the 60 s back-off: `run` waits it out itself, no second `run`
  const c = ciOps(r.dir, 'ci.deviate');
  assert.deepEqual([done.out.tickets?.T1, c.length, c[0].state, c[0].transient, c[0].result?.outcome, held, r.calls.length], ['shipped', 1, 'recorded', 1, 'recorded', 2, 1], JSON.stringify(done.out));
  assert.deepEqual(journal(r.dir).blocked, {}, 'a held lock is never a Block');
  // the re-request child is killed after its POST landed: recorded per run from its markers (unconfirmed, never `requested`), never replayed
  const green = { check_runs: [ciCheck(501, HEAD, 'failure'), ciCheck(503, HEAD, 'success')], runs: [{ id: 900, name: 'ci', run_attempt: 2, status: 'completed', head_sha: HEAD, conclusion: 'success' }],
    jobs: { '900-1': [ciJob(501, 900, HEAD, 'failure', false)], '900-2': [ciJob(503, 900, HEAD, 'success', true, 2)] } };
  const k = await redWave(t, { world: { ...redWorld({ executed: false }), rerun: 'kill', rerun_world: green } });
  const res = await supervisorMain(['run', ...CLI(k.dir)], ciDeps(k));
  const rr = ciOps(k.dir, 'ci.rerun');
  assert.deepEqual([rr.length, rr[0].state, rr[0].result?.outcome, rr[0].result?.runs], [1, 'recorded', 'unconfirmed', [{ run: 900, outcome: 'unconfirmed' }]], JSON.stringify(rr.map((o) => o.result)));
  assert.equal(ghPosts(k.world, /rerun$/).length, 1, 'one POST: an op whose child died is never replayed');
  assert.deepEqual([res.out.tickets?.T1, journal(k.dir).ship_ready.T1?.shipped], ['shipped', true], JSON.stringify(res.out));
});

/** ASTF-198: a `sleep` that watches `run` from outside and fails the test, instead of hanging, when `run` never returns. */
const watch = (dir, each, max = 80) => { let n = 0; return async () => { if (++n > max) throw new Error('RUN_NEVER_ENDED'); await quiet(dir); each(); }; };

test('ASTF-198 (replaces ASTF-156\'s bound): a correction call that keeps failing does not end `run`: it is reported as a persistent wait with its cause, and the SAME run ships once the lock is free', { skip: SKIP, timeout: 300000 }, async (t) => {
  const s = await redWave(t);
  let stuck = true, tries = 0;
  const never = (tk, input) => { if (stuck) { tries++; throw Object.assign(new Error('run-engine: lock_held'), { code: 'lock_held' }); } return s.deviate(tk, input); };
  const notices = [];
  const sleep = watch(s.dir, () => { if (notices.some((n) => n.cause === 'ci_correction_transient') && tries > ENVIRONMENT_RETRIES) stuck = false; });
  const res = await supervisorMain(['run', ...CLI(s.dir)], ciDeps(s, { deviate: never, sleep, now: ticking(), warn: (l) => notices.push(JSON.parse(l)) }));
  assert.deepEqual([res.out.tickets?.T1, s.calls.length, ciOps(s.dir, 'ci.deviate').length], ['shipped', 1, 1], JSON.stringify(res.out));
  const said = notices.find((n) => n.cause === 'ci_correction_transient');
  assert.match(JSON.stringify(said), /lock_held/, 'the cause is named');
  assert.ok(said.recovery && said.next_action);
});

test('ASTF-198 (replaces ASTF-156\'s bound): queued or never-reported CI of a corrected head is reported, not ended: the SAME run ships when it concludes', { skip: SKIP, timeout: 300000 }, async (t) => {
  const absent = { check_runs: [], runs: [{ id: 902, name: 'ci', run_attempt: 1, status: 'completed', head_sha: HP(2), conclusion: 'success' }], jobs: { '902-1': [] } };
  const u = await redWave(t, { world: redWorld({ post: [absent] }) });
  const notices = [];
  let freed = false;
  const sleep = watch(u.dir, () => { if (!freed && notices.some((n) => n.cause === 'ci_pending')) { freed = true; setWorld(u.dir, 'T1', postOf(2)); writeFileSync(u.world, readFileSync(u.world, 'utf8').replaceAll(HP(2), u.h2)); } });
  const res = await supervisorMain(['run', ...CLI(u.dir)], ciDeps(u, { sleep, now: ticking(), warn: (l) => notices.push(JSON.parse(l)) }));
  assert.equal(res.out.tickets?.T1, 'shipped', JSON.stringify(res.out));
  assert.equal(notices.find((n) => n.cause === 'ci_pending')?.notice, 'persistent_wait');
});

test('ASTF-156 (BRD 17.4): a corrected head whose external check is IN PROGRESS past the retry bound keeps being waited on: ONE run ships it', { skip: SKIP, timeout: 300000 }, async (t) => {
  const busy = { check_runs: [ciCheck(504, HP(2), null, 0, 'in_progress')], runs: [{ id: 902, name: 'ci', run_attempt: 1, status: 'completed', head_sha: HP(2), conclusion: 'success' }], jobs: { '902-1': [] } };
  const r = await redWave(t, { world: redWorld({ post: [busy] }) });
  let seen = 0;
  const sleep = async () => {
    await quiet(r.dir);
    const w = journal(r.dir)?.ci_recovery?.T1;
    if (w?.checks > ENVIRONMENT_RETRIES && !seen) { seen = w.checks; setWorld(r.dir, 'T1', postOf(2)); writeFileSync(r.world, readFileSync(r.world, 'utf8').replaceAll(HP(2), r.h2)); }
  };
  const res = await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r, { sleep, now: ticking() }));
  assert.deepEqual([seen > ENVIRONMENT_RETRIES, journal(r.dir).ci_recovery?.T1?.code, res.out.tickets?.T1], [true, 'ci_running', 'shipped'], JSON.stringify(res.out));
});

test('ASTF-156 (Manual): a precondition of the owner\'s merge (a required merge queue) never hides a red from recovery; a closed PR is never routed', { skip: SKIP, timeout: 300000 }, async (t) => {
  const r = await redWave(t, { world: { ...redWorld(), rules: [{ type: 'merge_queue' }] } });
  await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r));
  assert.deepEqual([ciOps(r.dir, 'ci.diagnose').length, r.calls.length, journal(r.dir).ship_ready.T1?.publication.pushed.oid], [1, 1, r.h2]);
  const c = await redWave(t);
  const W = JSON.parse(readFileSync(c.world, 'utf8'));
  setWorld(c.dir, 'T1', { pr: { ...W.pr, state: 'closed' } });
  await supervisorMain(['run', ...CLI(c.dir)], ciDeps(c));
  assert.deepEqual([ciOps(c.dir, 'ci.diagnose').length, c.calls.length, journal(c.dir).ship_ready.T1?.merge], [0, 0, 'awaiting_owner_merge'], 'a closed PR is the owner\'s hand-off, not CI\'s to correct');
});

test('ASTF-156: the gate\'s final disposition decides: a second-opinion FAIL is settled only when every one of its findings was refuted on the accepted original', () => {
  const X = 'sha256:' + 'a'.repeat(64);
  const clean = { reviewer_identity: 'claude:p', candidate_id: X, outcome: 'PASS', findings: [], overflow: false, reviewed_paths: ['a.txt'], reasoned_exclusions: [], coverage_partitions: [{ identity: 'all', owned: ['a.txt'], outcome: 'PASS' }],
    acceptance_criteria: [{ criterion: 'AC1', outcome: 'PASS', evidence: 'read' }], rule_rows: [{ subject_id: 'UNIVERSAL', outcome: 'PASS', evidence: 'read' }],
    parity_outcome: 'NOT_TRIGGERED', attack_review_outcome: 'PASS', security_outcome: 'PASS', evidence: ['read'] };
  const second = { route: 'codex', reviewer_identity: 'codex:s', candidate_id: X, outcome: 'FAIL', overflow: false, findings: [{ id: 'S1', severity: 'high', path: 'a.txt' }, { id: 'S2', severity: 'low', path: 'b.txt' }] };
  const row = (finding_id, disposition) => ({ finding_id, source: 'codex', disposition, evidence: 'a.txt:1 shows otherwise' });
  const accepted = gateReview({ kind: 'original', review_execution: 'rx1', primary: clean, second_opinion: second, state: { frozen_candidate: X, review_chain: [] },
    reconciliation: { dispositions: [row('S1', 'reject — factually wrong'), row('S2', 'not applicable')] } });
  assert.equal(accepted.code, 'review_accepted', JSON.stringify(accepted.reasons));
  const refused = (record) => engineFailures({ review_chain: [record] }, X).some((f) => f.code === 'second_opinion_pass_unproven');
  const r = accepted.record;
  assert.equal(r.second_opinion_outcome, 'FAIL', 'the original verdict is preserved');
  assert.equal(refused(r), false);
  const fix = { ...r.findings[1], disposition: 'fix' };
  for (const [why, bad] of [['one finding unresolved', { findings: [r.findings[0], fix] }], ['no finding of the second opinion', { findings: [] }],
    ['overflow', { overflow: true }], ['a confirmation', { kind: 'confirmation' }]]) assert.equal(refused({ ...r, ...bad }), true, why);
});

test('ASTF-156: a recorded second-opinion FAIL verdict is a real refusal of a red head too: the owner\'s hand-off, never routed to recovery', { skip: SKIP, timeout: 300000 }, async (t) => {
  const r = await redWave(t, { unpinned: true });
  const S = JSON.parse(readFileSync(join(r.dir, 'state', 'T1.json'), 'utf8'));
  writeState(r.dir, 'T1', { ...S, review_chain: S.review_chain.map((x) => ({ ...x, second_opinion_outcome: 'FAIL' })) });
  await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r));
  const J = journal(r.dir);
  assert.deepEqual([ciOps(r.dir, 'ci.diagnose').length, r.calls.length, J.ship_ready.T1?.merge, J.ship_ready.T1?.shipped], [0, 0, 'awaiting_owner_merge', false], JSON.stringify(J.ship_ready.T1));
  assert.ok(J.ship_ready.T1.validation.failures.some((f) => f.code === 'second_opinion_pass_unproven' && /"FAIL"/.test(f.detail)));
});

for (const strategy of ['owner', 'automatic']) test(`ASTF-156 (${strategy === 'owner' ? 'Manual' : 'Automatic'}): an original review record from before the second opinion's verdict was recorded (no second_opinion_outcome key) does not make a red head terminal: it is recovered, and the corrected head's fresh review records the verdict; that record alone still refuses the merge`, { skip: SKIP, timeout: 300000 }, async (t) => {
  const r = await redWave(t, { strategy, unpinned: true });
  const S = JSON.parse(readFileSync(join(r.dir, 'state', 'T1.json'), 'utf8'));
  writeState(r.dir, 'T1', { ...S, review_chain: S.review_chain.map(({ second_opinion_outcome: _so, ...x }) => x) });
  const { engineFailures } = await import('./merge-ops.mjs');
  assert.ok(engineFailures(JSON.parse(readFileSync(join(r.dir, 'state', 'T1.json'), 'utf8')), S.ship_ready.candidate_id, 'main').some((f) => f.code === 'second_opinion_pass_unproven'), 'the merge refusal itself stays');
  const res = await supervisorMain(['run', ...CLI(r.dir)], ciDeps(r));
  const J = journal(r.dir);
  assert.deepEqual([ciOps(r.dir, 'ci.diagnose').length, r.calls.length, J.blocked], [1, 1, {}], JSON.stringify(res.out));
  assert.equal(J.ship_ready.T1.publication.pushed.oid, r.h2, 'recovered onto the corrected head');
  if (strategy === 'owner') assert.deepEqual([J.ship_ready.T1.merge, J.ship_ready.T1.shipped], ['awaiting_owner_merge', true], JSON.stringify(J.ship_ready.T1));
  else assert.deepEqual([J.ship_ready.T1.merge, mergeCalls(r.world).map((a) => a[a.indexOf('--match-head-commit') + 1])], ['merged', [r.h2]], JSON.stringify(J.ship_ready.T1));
});

// ------------------------------------------------------------------------------------------------- ASTF-156 Part B: the default config delivers

/**
 * A default-config wave (as the real engine records it: defaultConfig) whose head is green; `patch(dir)` changes GitHub before the run.
 * -> { J, codes, merges } after the run's ticks.
 */
async function defaultDelivery(t, strategy, { state = (S) => S, patch = () => {} } = {}) {
  const w = await wave(t, [{ key: 'T1' }], { strategy, world: { compare_merge_base: BASE } });
  writeState(w.dir, 'T1', state(defaultConfig(JSON.parse(readFileSync(join(w.dir, 'state', 'T1.json'), 'utf8')))));
  patch(w.dir);
  const J = await runWith(w.dir);
  const rec = J.ship_ready.T1 ?? {};
  return { J, rec, codes: (rec.validation?.failures ?? rec.failures ?? []).map((f) => f.code).sort(), merges: mergeCalls(join(w.dir, 'gh-T1.json')) };
}
const ADVANCED = 'e'.repeat(40);
for (const strategy of ['owner', 'automatic']) test(`ASTF-156 (${strategy === 'owner' ? 'Manual' : 'Automatic'}, default config: no pinned base, no audit record): a green head is delivered (Manual SHIPPED, Automatic merged once); an advanced base, a moved merge base and a second-opinion FAIL each still refuse`, { skip: SKIP, timeout: 300000 }, async (t) => {
  const green = await defaultDelivery(t, strategy);
  if (strategy === 'owner') assert.deepEqual([green.rec.merge, green.rec.shipped, green.codes, green.merges], ['awaiting_owner_merge', true, [], []], JSON.stringify(green.rec));
  else assert.deepEqual([green.rec.merge, green.rec.shipped, green.merges.length], ['merged', true, 1], JSON.stringify(green.rec));
  const refused = (x, code, what) => {
    assert.ok(x.codes.includes(code), `${what}: ${JSON.stringify(x.rec)}`);
    assert.deepEqual([x.rec.merge, x.rec.shipped === true, x.merges], [strategy === 'owner' ? 'awaiting_owner_merge' : 'prevented', false, []], what);
  };
  // the base advanced since the proof: the live tip is not the reviewed merge base
  refused(await defaultDelivery(t, strategy, { patch: (dir) => { const W = JSON.parse(readFileSync(join(dir, 'gh-T1.json'), 'utf8'));
    setWorld(dir, 'T1', { pr: { ...W.pr, base: { ...W.pr.base, sha: ADVANCED } }, branch: { ...W.branch, commit: { sha: ADVANCED } } }); } }), 'base_moved', 'an advanced base');
  // the head's merge base is not the one the proof ran against (the branch absorbed commits the proof never saw)
  refused(await defaultDelivery(t, strategy, { patch: (dir) => setWorld(dir, 'T1', { compare_merge_base: MB }) }), 'range_moved', 'a moved merge base');
  // the recorded second-opinion verdict is FAIL
  refused(await defaultDelivery(t, strategy, { state: (S) => ({ ...S, review_chain: S.review_chain.map((r) => ({ ...r, second_opinion_outcome: 'FAIL' })) }) }), 'second_opinion_pass_unproven', 'a second-opinion FAIL');
});

test('ASTF-156 (Manual): a terminal refusal decides before a workflow run still in progress: a closed PR is the owner\'s hand-off at once, never another validation', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }], { strategy: 'owner' });
  const over = fakeDeps((input) => (input.mode === 'validate' ? { outcome: 'validated', failures: [{ code: 'ci_runs_in_progress', kind: 'pending', detail: '900' }, { code: 'pr_not_open', kind: 'hard', detail: 'closed' }] } : HELD));
  for (let i = 0; i < 6 && !journal(dir).ship_ready?.T1; i++) await tick(opts(dir), deps(dir, over));
  const J = journal(dir);
  assert.deepEqual([J.ship_ready.T1?.merge, J.ship_ready.T1?.shipped, Object.values(J.ops).filter((o) => o.op === 'merge.validate').length], ['awaiting_owner_merge', false, 1], JSON.stringify(J.ship_ready));
  assert.ok(J.ship_ready.T1.validation.failures.some((f) => f.code === 'pr_not_open'));
});

// ------------------------------------------------------------------------------------------------- ASTF-169 final outcomes

const reporting = (dir, said, over = {}) => run({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal') }, deployTick(dir, { ...NOSLEEP(dir), report: (x) => said.push(x), ...over }));
const headlines = (said, word) => said.filter((x) => x.startsWith(word));

test('ASTF-169 (end to end): an automatic delivery says DONE & SHIPPED once, only after the tracker is closed and cleanup done, across a resume; no later run repeats it', { skip: SKIP, timeout: 300000 }, async (t) => {
  const { dir } = await wave(t, [{ key: 'T1' }], { deployment: WF, world: DEPLOY_WORLD, linked: true });
  const said = [];
  const first = await reporting(dir, said);
  assert.equal(first.out.outcome, 'tracker_due');
  assert.equal(headlines(said, 'DONE').length + headlines(said, 'NOT DONE').length, 0, `a closure about to be made is not the end of the task: ${said.join('\n')}`);
  assert.match(first.out.final_outcomes.T1, /^NOT DONE - TRACKER CLOSURE PENDING/);
  assert.equal((await supervisorMain(['tracker-done', ...CLI(dir), '--ticket', 'T1'], deployTick(dir))).code, 0);
  const done = await reporting(dir, said);
  assert.equal(done.code, 0);
  assert.equal(headlines(said, 'DONE & SHIPPED').length, 1, said.join('\n'));
  const message = headlines(said, 'DONE & SHIPPED')[0];
  assert.match(message, /No action is required from you\./);
  assert.match(message, /Pull request: https:\/\/github\.com\//);
  assert.match(message, /Merge: merged \| Deployment: verified \| Tracker: closed \| Cleanup: done/);
  assert.match(message, /Review: original PASS/, 'the review was snapshotted before cleanup archived the run');
  assert.equal(done.out.final_outcomes.T1, message);
  await reporting(dir, said);
  assert.equal(headlines(said, 'DONE & SHIPPED').length, 1, 'a resumed run never announces completion again');
  assert.equal(said.filter((x) => x === 'T1: merged.').length, 1, 'the merge event is said once over three runs');
});

test('ASTF-169 (end to end): a green PR awaiting the owner, a failed deployment and a pending deployment each end with their own message, never DONE & SHIPPED', { skip: SKIP, timeout: 300000 }, async (t) => {
  const cases = [
    [{ strategy: 'owner' }, /^READY - AWAITING OWNER MERGE[\s\S]*Your action: merge https:\/\/github\.com\//],
    [{ deployment: WF, world: { ...DEPLOY_WORLD, dispatch_deployment: { environment: 'production', state: 'failure' } } }, /^NOT DONE - DEPLOYMENT FAILED[\s\S]*Deployment: FAILED/],
    [{ world: { environments: ['production'], deployments: [{ id: 1, sha: OLD, environment: 'production', ref: 'main' }], deployment_statuses: { 1: [{ state: 'inactive' }] } } }, /^NOT DONE - DEPLOYMENT PENDING[\s\S]*Factory continuing automatically: no, this run stopped/],
  ];
  for (const [setup, expected] of cases) {
    const { dir } = await wave(t, [{ key: 'T1' }], setup);
    const said = [];
    await reporting(dir, said);
    await reporting(dir, said);
    const finals = said.filter((x) => /^(DONE|NOT DONE|READY)/.test(x));
    assert.equal(finals.length, 1, `announced once over two runs: ${said.join('\n---\n')}`);
    assert.match(finals[0], expected);
  }
});

test('independent workflows with matrix jobs do not deploy on merge, ambiguous or mixed triggers still block', () => {
  const timer = 'on:\n  schedule:\n    # backup\n    - cron: "17 3 * * *"\n  workflow_dispatch:\n';
  const job = 'jobs:\n  backup:\n    strategy:\n      matrix:\n        include:\n          - environment: backup\n    environment: ${{ matrix.environment }}\n';
  const manual = 'on:\n  workflow_dispatch:\njobs:\n  staging:\n    environment: staging\n    steps:\n      - run: npm run deploy:staging\n';
  const read = on => deployCoupling({ environments: ['staging', 'backup'], workflowTexts: { backup: on + job, manual }, rules: [] });
  assert.equal(read(timer).determined, true);
  for (const on of [timer + '  push:\n', timer + 'on: push\n', 'on: workflow_run\n', 'on: workflow_call\n', 'on: schedule\n', '']) assert.equal(read(on).determined, false, on);
  const req = (extra, declared = []) => requiredEnvironments({ candidates: ['backup', 'staging'], workflowTexts: { backup: timer + job, manual, ...extra }, declared, history: () => true });
  assert.deepEqual(req({}).required, []);
  assert.deepEqual(req({}, ['staging']).required, ['staging']);
  assert.deepEqual(req({ other: 'on: push\njobs:\n  j:\n    environment: backup\n' }).required, ['backup']);
});

test('owner environment coupling distinguishes unused, unreadable and deployed environments before merge', t => {
  const file = join(tmp(t, 'env-history-'), 'world.json');
  const gh = fakeGh(file);
  const read = (runner = gh) => readCoupling(runner, REPO, [], [BASE, HEAD], 'staging');
  writeFileSync(file, JSON.stringify(greenWorld({ environments: ['staging', 'preview'] })));
  assert.equal(read().determined, true);
  assert.match(read(args => args.some(a => a.includes('/deployments?')) ? { status: 1 } : gh(args)).unreadable, /preview/);
  writeFileSync(file, JSON.stringify(greenWorld({ environments: ['production'] })));
  assert.equal(read().determined, false);
  writeFileSync(file, JSON.stringify(greenWorld({ deployments: [], blobs: { w1: 'on: push\njobs:\n  ship:\n    environment: production\n' } })));
  assert.deepEqual(read().unknown, ['outside_authorized_environment:production']);
});
