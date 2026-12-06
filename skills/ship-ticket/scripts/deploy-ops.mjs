#!/usr/bin/env node
/**
 * ASTF-158 (BRD 15.7, 16.2, 16.4-16.7): the deployment an Automatic merge owes, executed and verified AFTER SHIPPED. It holds no slot, adds
 * no scheduler or lifecycle: every effect is a launch op of the supervisor's one protocol (intent -> launcher -> settle, never replayed
 * when ambiguous), every read is merge-ops' registered provider read, and the state lives in the ship-ready record and the journal.
 *
 * Per merged ticket and obligation environment, each tick:
 *   adopt    a deployment GitHub already holds for the exact merge revision, or a later revision that contains it (the project's own
 *            automatic or release-unit deployment): merge-ops verifyDeployments. Nothing is triggered for it.
 *   trigger  ONLY when the approved manifest declares the project-native trigger for that environment (`deployment`: its own workflow
 *            file, dispatched on the base branch, or one argv command run at the base tip). That declaration is the owner's authorization
 *            and the statement that an explicit trigger is required; an environment without one is never triggered.
 *   verify   by the exact revision: the deployment record, or the run / command that ran at a revision GitHub reports as containing the
 *            merge commit. Exit status alone never verifies; the revision does.
 * One trigger per repository and environment at a time (the release unit: it covers every merged ticket that owes that environment when
 * it starts, and a later merge waits for it); a ticket it covers adopts it by containment. A trigger recorded without a result (a crash
 * after the intent) is never sent again: its run is adopted (workflow) or the owner is asked (an interrupted command, an unconfirmed
 * dispatch whose run never appears). A refused dispatch (permission, no such workflow) is the owner's authorization problem, surfaced as
 * `needs_owner`, never retried blindly.
 *
 *   deploy-ops.mjs run --input <file>   (the detached trigger child; prints one JSON result)
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isEntrypoint } from './harness.mjs';
import { groupIdentity } from './engine-quiesce.mjs';
import { opResult } from './engine-attempts.mjs';
import { commonGitDir } from './engine-io.mjs';
import { publicationOf, verifyDeployments, deploymentOwed, compareContains, readCommitTree, readCoupling, readDispatchedRuns, readRun, dispatchWorkflow, ghRunner } from './merge-ops.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEPLOY_OPS_SCRIPT = join(HERE, 'deploy-ops.mjs');
export const DEPLOY_OP = 'deploy.run';
export const DEPLOY_INPUT = 'ship-ticket-deploy-input-v1';
export const DEPLOY_RESULT = 'ship-ticket-deploy-result-v1';
const MERGE_SHA = /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/;
const ABSENT_MAX = { intent: 3, dispatched: 10 }; // reads without the dispatched run before the owner is asked (an unsent or unseen dispatch is never repeated)
const ACTIVE = new Set(['launching', 'dispatched', 'running']);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const nowIso = () => new Date().toISOString();

export const isDeployOp = (o) => o?.kind === 'launch' && o.op === DEPLOY_OP;
export const markerOf = (inputFile) => `${inputFile}.acting`;

// ------------------------------------------------------------------------------------------------- the child

const out = (o) => ({ schema: DEPLOY_RESULT, ...o });
const git = (cwd, args, env) => spawnSync('git', args, { cwd, encoding: 'utf8', env, timeout: 10 * 60 * 1000, killSignal: 'SIGKILL' });

/**
 * The detached child. A workflow trigger is one dispatch on the base branch. A command trigger runs the project's own argv in a detached
 * checkout of the base tip (the ticket work tree holds the PR head, never the merge), removed afterwards; no timeout (a deployment is
 * never killed for elapsed time) and no shell. The marker is written before the effect: without it nothing ran.
 */
export async function runDeploy(input, inputFile, io = {}) {
  if (input?.schema !== DEPLOY_INPUT || !['workflow', 'command'].includes(input.mode)) return out({ acted: false, outcome: 'invalid_input' });
  writeFileSync(markerOf(inputFile), String(Date.now()), { mode: 0o600 });
  if (input.mode === 'workflow') return out({ acted: true, ...dispatchWorkflow(io.gh ?? ghRunner(process.env), input.repo, input.workflow, input.base) });
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const fetch = git(input.common, ['fetch', '--quiet', input.remote, input.base], env);
  if (fetch.status !== 0) return out({ acted: false, outcome: 'not_sent', reason: `fetch ${input.remote} ${input.base} failed` });
  const tip = git(input.common, ['rev-parse', 'FETCH_HEAD'], env).stdout.trim();
  const tmp = mkdtempSync(join(tmpdir(), 'ship-deploy-'));
  try {
    const add = git(input.common, ['worktree', 'add', '--detach', tmp, tip], env);
    if (add.status !== 0) return out({ acted: false, outcome: 'not_sent', reason: 'could not check out the base tip' });
    const r = spawnSync(input.command[0], input.command.slice(1), { cwd: tmp, env: process.env, stdio: ['ignore', 'inherit', 'inherit'], shell: false });
    return out({ acted: true, outcome: 'ran', exit_code: r.status, signal: r.signal ?? null, revision: tip, spawn_error: r.error?.code ?? null });
  } finally {
    git(input.common, ['worktree', 'remove', '--force', tmp], env);
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------------------------------------- settle (the supervisor's one pass over an unsettled op)

/** Settle a trigger op. Never replays: a command or dispatch that may have started and left no result is `ambiguous`. */
export async function settleDeploy(J, ctx, o) {
  const { deps } = ctx;
  if (o.state === 'ambiguous') return o;
  if (o.state === 'intent' && !o.pid) return ctx.act(J, ctx, o); // never released: nothing ran, act now
  const id = groupIdentity({ pgid: o.pgid, leader_start: o.leader_start }, deps.isAlive);
  if (id === 'verified') return o; // still running: a deployment is never killed for elapsed time
  const { env } = (deps.opResult ?? opResult)(o);
  if (!env && id !== 'gone') { await J.probe(o.op_id, `group identity ${id}, no envelope`); return J.op(o.op_id); }
  const res = readJson(o.files.out);
  if (res?.schema === DEPLOY_RESULT) return J.move(o.op_id, 'recorded', { result: res });
  if (existsSync(markerOf(o.files.input))) return J.move(o.op_id, 'ambiguous', { why: 'deployment trigger started, outcome unconfirmed', result_why: 'unconfirmed' });
  return J.move(o.op_id, 'recorded', { result: out({ acted: false, outcome: 'not_sent', reason: 'no result' }) });
}

// ------------------------------------------------------------------------------------------------- the trigger record

const triggersOf = (J) => (J.doc.deploy_triggers ??= {});
const declared = (ctx, env) => ctx.manifest?.deployment?.find((d) => d.environment === env) ?? null;

/** Launch the trigger's op (a new generation per send). */
async function sendTrigger(J, ctx, t, tr, rec, n) {
  const decl = declared(ctx, tr.env);
  const input = { schema: DEPLOY_INPUT, mode: tr.kind, repo: tr.repo, base: tr.base, ...(tr.kind === 'workflow' ? { workflow: decl.workflow } : { command: decl.command, common: commonGitDir(t.worktree), remote: rec.publication?.pushed?.remote ?? 'origin' }) };
  const gen = `${tr.id}.s${n}`;
  const r = await ctx.launch(J, ctx, t, { op: DEPLOY_OP, gen, argv: [process.execPath, DEPLOY_OPS_SCRIPT, 'run'], direct: true, input });
  tr.op_id = r.op_id; tr.sends = n; tr.state = 'launching';
  await J.commit();
}

/** Create the one trigger of (repo, environment) covering every merged ticket that owes it, intent recorded BEFORE the send. */
async function startTrigger(J, ctx, t, { pub, env, decl }) {
  const triggers = triggersOf(J);
  const covers = {};
  for (const [k, r] of Object.entries(J.doc.ship_ready)) {
    if (!deploymentOwed(r) || !Array.isArray(r.deploy_obligations) || !r.deploy_obligations.includes(env) || !MERGE_SHA.test(r.merge_commit_sha ?? '')) continue;
    if (publicationOf(r.publication).repo !== pub.repo || r.deployment?.environments?.[env]?.state === 'verified') continue;
    if (Object.values(triggers).some((x) => x.repo === pub.repo && x.env === env && x.covers[k] === r.merge_commit_sha)) continue;
    covers[k] = r.merge_commit_sha;
  }
  const id = `${env.replace(/[^A-Za-z0-9._-]/g, '_')}.t${Object.keys(triggers).length + 1}`;
  const tr = triggers[id] = { id, repo: pub.repo, env, base: pub.base, kind: decl.workflow !== undefined ? 'workflow' : 'command', covers, at: nowIso(), state: 'launching', absent: 0 };
  await J.commit(); // the intent is durable before any send
  await sendTrigger(J, ctx, t, tr, J.doc.ship_ready[t.key], 1);
  return tr;
}

/** Advance a trigger one step from its op's result and, for a workflow, GitHub's own record of the run. */
async function advance(J, ctx, gh, tr, t, rec) {
  const op = J.op(tr.op_id);
  if (tr.state === 'launching') {
    if (!op || op.state !== 'recorded' && op.state !== 'ambiguous') return; // still running or unsettled
    const r = op.result ?? {};
    if (op.state === 'ambiguous') tr.state = tr.kind === 'workflow' ? 'dispatched' : 'ambiguous'; // an unseen dispatch is discovered by its run; an interrupted command is the owner's
    else if (tr.kind === 'workflow' && r.outcome === 'dispatched') tr.state = 'dispatched';
    else if (tr.kind === 'workflow' && r.outcome === 'unconfirmed') { tr.state = 'dispatched'; tr.unconfirmed = r.reason ?? true; }
    else if (r.outcome === 'not_sent') { if ((tr.sends ?? 1) >= 5) { tr.state = 'refused'; tr.reason = r.reason ?? 'not sent'; } else { await sendTrigger(J, ctx, t, tr, rec, (tr.sends ?? 1) + 1); return; } }
    else if (r.outcome === 'refused') { tr.state = 'refused'; tr.reason = r.reason ?? 'refused'; }
    else if (r.outcome === 'ran') { tr.state = r.exit_code === 0 ? 'succeeded' : 'failed'; tr.revision = r.revision; tr.reason = r.exit_code === 0 ? undefined : `exit ${r.exit_code ?? r.signal ?? r.spawn_error}`; }
    else { tr.state = 'ambiguous'; tr.reason = r.outcome ?? 'no outcome'; }
    await J.commit();
  }
  if (tr.state === 'dispatched') { // adopt the run the dispatch started (no run id is returned): the oldest one of this workflow created since the intent
    const wf = declared(ctx, tr.env)?.workflow;
    const l = readDispatchedRuns(gh, tr.repo, wf, tr.base);
    const run = l.ok ? l.runs.filter((x) => x.created_at >= tr.at).sort((a, b) => a.created_at.localeCompare(b.created_at))[0] : null;
    if (run) { tr.state = 'running'; tr.run_id = run.id; } else if (l.ok && ++tr.absent >= (tr.unconfirmed ? ABSENT_MAX.intent : ABSENT_MAX.dispatched)) { tr.state = 'ambiguous'; tr.reason = 'the dispatched run never appeared'; }
    await J.commit();
  }
  if (tr.state === 'running') {
    const r = readRun(gh, tr.repo, tr.run_id);
    if (r.ok && r.run.status === 'completed') { tr.state = r.run.conclusion === 'success' ? 'succeeded' : 'failed'; tr.revision = r.run.head_sha; if (tr.state === 'failed') tr.reason = `run ${r.run.conclusion}`; await J.commit(); }
  }
}

// ------------------------------------------------------------------------------------------------- the observation of one merged ticket

/** Re-read the obligations a crash lost (`unknown` on an Automatic merge) from the repository at the merge commit. */
async function recoverObligations(J, gh, key, rec, pub) {
  const tree = readCommitTree(gh, pub.repo, rec.merge_commit_sha);
  if (!tree) return false;
  const c = readCoupling(gh, pub.repo, [], [tree]);
  if (c.unreadable || !c.determined) return false;
  rec.deploy_obligations = c.obligations; rec.obligations_recovered = true;
  await J.commit();
  return true;
}

/**
 * ASTF-158: observe, and where authorized execute, the deployments one merged ticket owes. Records `deployment` on its ship-ready record:
 * { state: verified | failed | pending | needs_owner, revision, environments: { <env>: { state, reason?, deployment_id?, sha?, via?, trigger? } } }.
 */
export async function observeDeployment(J, ctx, t) {
  const key = t.key;
  let rec = J.doc.ship_ready[key];
  if (!deploymentOwed(rec) || !MERGE_SHA.test(rec.merge_commit_sha ?? '')) return { skipped: 'nothing_to_observe' };
  const pub = publicationOf(rec.publication);
  if (!pub.ok) return { skipped: pub.reason };
  const gh = ctx.deps.gh(ctx.deps.env, key);
  if (!Array.isArray(rec.deploy_obligations)) {
    if (rec.observed === 'owner_merge' || !(await recoverObligations(J, gh, key, rec, pub))) return { skipped: 'obligations_unknown' };
    rec = J.doc.ship_ready[key];
  }
  const sha = rec.merge_commit_sha, obligations = rec.deploy_obligations;
  const v = verifyDeployments({ gh, repo: pub.repo, sha, obligations });
  if (v.unreadable) return { observed: 'unreadable' };
  const triggers = triggersOf(J);
  for (const env of obligations) {
    const e = v.environments[env];
    if (e.state === 'verified') continue;
    const decl = declared(ctx, env);
    if (!decl) continue; // adopt only
    let tr = Object.values(triggers).find((x) => x.repo === pub.repo && x.env === env && x.covers[key] === sha);
    if (!tr) {
      if (e.reason === 'unreadable' || Object.values(triggers).some((x) => x.repo === pub.repo && x.env === env && ACTIVE.has(x.state))) { e.trigger = 'waiting'; continue; } // one at a time; a read gap never sends
      if (e.state === 'pending' && ['awaiting_deployment', 'other_revision_live'].includes(e.reason)) tr = await startTrigger(J, ctx, t, { pub, env, decl });
      else continue;
    } else await advance(J, ctx, gh, tr, t, rec);
    e.trigger = tr.id;
    if (tr.state === 'succeeded') {
      const c = compareContains(gh, pub.repo, sha, tr.revision);
      Object.assign(e, c === true ? { state: 'verified', via: tr.kind, sha: tr.revision } : { state: 'pending', reason: c === false ? 'trigger_revision_not_containing' : 'unreadable' });
    } else if (tr.state === 'failed') Object.assign(e, { state: 'failed', reason: tr.reason ?? 'trigger failed' });
    else if (tr.state === 'refused' || tr.state === 'ambiguous') Object.assign(e, { state: 'needs_owner', reason: tr.reason ?? tr.state });
    else Object.assign(e, { state: 'pending', reason: 'trigger_in_progress' });
  }
  const all = Object.values(v.environments);
  const state = all.every((e) => e.state === 'verified') ? 'verified' : all.some((e) => e.state === 'needs_owner') ? 'needs_owner' : all.some((e) => e.state === 'failed') ? 'failed' : 'pending';
  const next = { state, revision: sha, environments: v.environments };
  if (JSON.stringify(next) !== JSON.stringify(rec.deployment ?? null)) { rec.deployment = next; await J.commit(); }
  return { deployment: state };
}

/**
 * The delivery the tracker follows (ship.md "Complete the tracker item"): an Automatic merge whose coupling read found NO deployment
 * obligation is recorded `not_required` (distinct from pending and unknown); a verified deployment or `not_required` makes the delivery
 * complete and the tracker closure `due`. The Factory has no tracker client: the orchestrator closes the item and acknowledges it with
 * `supervisor.mjs tracker-done`, which makes the closure exactly-once across restarts.
 */
export async function settleDelivery(J, key) {
  const rec = J.doc.ship_ready[key];
  if (rec?.merge !== 'merged' || rec.observed === 'owner_merge' || rec.shipped !== true) return null;
  if (Array.isArray(rec.deploy_obligations) && rec.deploy_obligations.length === 0 && rec.deployment?.state !== 'not_required') rec.deployment = { state: 'not_required' };
  const complete = !deploymentOwed(rec);
  if (complete && !rec.tracker) rec.tracker = 'due';
  await J.commit();
  return { delivery: complete ? (rec.deployment?.state === 'not_required' ? 'complete_no_deployment' : 'complete_verified') : 'deployment_open', tracker: rec.tracker ?? null };
}

// ------------------------------------------------------------------------------------------------- CLI

export async function main(argv) {
  const [cmd, flag, file, ...rest] = argv;
  if (cmd !== 'run' || flag !== '--input' || !file || rest.length) { process.stderr.write('usage: deploy-ops.mjs run --input <file>\n'); return 2; }
  const res = await runDeploy(readJson(file), file);
  process.stdout.write(JSON.stringify(res) + '\n');
  return 0;
}
if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => {
    const acted = typeof process.argv[4] === 'string' && existsSync(markerOf(process.argv[4]));
    process.stdout.write(JSON.stringify(out({ acted, outcome: acted ? 'unconfirmed' : 'not_sent', reason: String(e?.message) })) + '\n');
    process.exitCode = 1;
  });
}
