#!/usr/bin/env node
/**
 * ASTF-158 (BRD 15.7, 16.2, 16.4-16.7): the deployment an Automatic merge owes, executed and verified AFTER SHIPPED. It holds no slot, adds
 * no scheduler or lifecycle: every effect is a launch op of the supervisor's one protocol (intent -> launcher -> settle, never replayed
 * when ambiguous), every read is merge-ops' registered provider read, and the state lives in the ship-ready record and the journal.
 *
 * Per merged ticket and obligation environment, each tick (one trigger identity is repository + environment + base branch):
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
import { existsSync, readFileSync, writeFileSync, rmSync, openSync, closeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isEntrypoint } from './harness.mjs';
import { groupIdentity } from './engine-quiesce.mjs';
import { opResult } from './engine-attempts.mjs';
import { commonGitDir, groupAlive } from './engine-io.mjs';
import { opId } from './supervisor-journal.mjs';
import { publicationOf, verifyDeployments, deploymentOwed, compareContains, readCommitTree, readCoupling, readCouplingInputs, deployCoupling, requiredEnvironments, readEnvironmentHistory, readDispatchedRuns, readRun, dispatchWorkflow, ghRunner } from './merge-ops.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEPLOY_OPS_SCRIPT = join(HERE, 'deploy-ops.mjs');
export const DEPLOY_OP = 'deploy.run';
export const DEPLOY_INPUT = 'ship-ticket-deploy-input-v1';
export const DEPLOY_RESULT = 'ship-ticket-deploy-result-v1';
const MERGE_SHA = /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/;
const ABSENT_MAX = { intent: 3, dispatched: 10 }; // reads without the dispatched run before the owner is asked (an unsent or unseen dispatch is never repeated)
const ACTIVE = new Set(['launching', 'dispatched', 'running']);
const TRANSIENT_RUN = new Set(['cancelled', 'startup_failure']); // a run that ended before it could deploy; a timed-out run or a killed command may have deployed part: never repeated
const RETRY_MAX = 2; // sends of a trigger per merge and environment when the first one never started deploying (one re-send; 17.4: a repeat without new evidence is the owner's)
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
  if (input.mode === 'workflow') {
    writeFileSync(markerOf(inputFile), String(Date.now()), { mode: 0o600 });
    return out({ acted: true, ...dispatchWorkflow(io.gh ?? ghRunner(process.env), input.repo, input.workflow, input.base) });
  }
  const env = scrubbedGitEnv({ GIT_TERMINAL_PROMPT: '0' });
  const ref = `refs/ship-deploy/${input.trigger}`; // a private ref: a concurrent fetch can never replace what this run resolves
  if (git(input.common, ['fetch', '--quiet', input.remote, `+refs/heads/${input.base}:${ref}`], env).status !== 0) return out({ acted: false, outcome: 'not_sent', reason: `fetch ${input.remote} ${input.base} failed` });
  const tip = git(input.common, ['rev-parse', ref], env).stdout.trim();
  try {
    // the base tip must contain every merge this run covers, checked locally BEFORE anything runs
    for (const sha of input.contains ?? []) if (git(input.common, ['merge-base', '--is-ancestor', sha, tip], env).status !== 0) return out({ acted: false, outcome: 'not_sent', reason: `the base tip does not contain ${sha}` });
    rmSync(input.checkout, { recursive: true, force: true }); // a killed earlier attempt's leftover at this (per-send, unique) path
    if (git(input.common, ['worktree', 'add', '--detach', input.checkout, tip], env).status !== 0) return out({ acted: false, outcome: 'not_sent', reason: 'could not check out the base tip' });
    writeFileSync(markerOf(inputFile), String(Date.now()), { mode: 0o600 });
    // the command's own output goes to a private log, never to the result file the launcher keeps (it would corrupt the result and could hold secrets)
    const fd = openSync(`${inputFile}.log`, 'a', 0o600);
    let r;
    try { r = spawnSync(input.command[0], input.command.slice(1), { cwd: input.checkout, env: process.env, stdio: ['ignore', fd, fd], shell: false }); } finally { closeSync(fd); }
    return out({ acted: true, outcome: 'ran', exit_code: r.status, signal: r.signal ?? null, revision: tip, spawn_error: r.error?.code ?? null });
  } finally {
    git(input.common, ['worktree', 'remove', '--force', input.checkout], env);
    rmSync(input.checkout, { recursive: true, force: true });
    git(input.common, ['update-ref', '-d', ref], env);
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
/** The owner-declared trigger of an environment (and, when the entry names one, of that repository). */
const declared = (ctx, env, repo) => { // the entry naming this repository wins over a repository-less one
  const all = (ctx.manifest?.deployment ?? []).filter((d) => d.environment === env);
  return all.find((d) => d.repo !== undefined && d.repo.toLowerCase() === String(repo).toLowerCase()) ?? all.find((d) => d.repo === undefined) ?? null;
};
const sameUnit = (x, repo, env, base) => x.repo === repo && x.env === env && x.base === base;
const BLOCKING = new Set([...ACTIVE, 'ambiguous']); // an ambiguous trigger may have deployed: nothing else is sent for its unit until the owner resolves it

/** Send (or re-send, never twice) one trigger generation: the op identity is recorded BEFORE the launch, so a crash at any point resumes the same op. */
async function sendTrigger(J, ctx, t, tr, n) {
  const decl = declared(ctx, tr.env, tr.repo);
  const gen = `${tr.id}.s${n}`;
  if (n > 1 && tr.kind === 'workflow') { // a re-send (nothing started the last time): the runs known before THIS dispatch
    const l = readDispatchedRuns(ctx.deps.gh(ctx.deps.env, t.key), tr.repo, decl.workflow, tr.base);
    if (!l.ok) return;
    tr.known = l.runs.map((x) => x.id);
  }
  tr.sends = n; tr.reaped = false; tr.state = 'launching'; tr.key = t.key; tr.op_id = opId(ctx.repo(t), t.key, DEPLOY_OP, gen);
  await J.commit(); // intent: this trigger, this generation, this op id
  const rec = J.doc.ship_ready[t.key];
  const checkout = join(ctx.deps.runDir(t), `deploy-checkout-${tr.id.replace(/[^A-Za-z0-9]/g, '_')}-${n}`);
  tr.checkout = checkout; tr.common = commonGitDir(t.worktree); tr.trigger_ref = tr.trigger_ref ?? randomUUID(); // random, created once and kept in the record: unique by construction, never derived from journal fields
  const input = { schema: DEPLOY_INPUT, mode: tr.kind, repo: tr.repo, base: tr.base, trigger: tr.trigger_ref,
    ...(tr.kind === 'workflow' ? { workflow: decl.workflow } : { command: decl.command, common: tr.common, remote: rec.publication?.pushed?.remote ?? 'origin', checkout, contains: Object.values(tr.covers) }) };
  await ctx.launch(J, ctx, t, { op: DEPLOY_OP, gen, argv: [process.execPath, DEPLOY_OPS_SCRIPT, 'run'], direct: true, input });
}

/** Create the one trigger of (repository, environment, base) covering every merged ticket that owes it; intent and the known runs are recorded BEFORE the send. */
async function startTrigger(J, ctx, gh, t, { pub, env, decl }) {
  const triggers = triggersOf(J);
  const kind = decl.workflow !== undefined ? 'workflow' : 'command';
  let known = [];
  if (kind === 'workflow') { // the runs that exist before the dispatch: the run it starts is the one that is NOT among them (no clock involved)
    const l = readDispatchedRuns(gh, pub.repo, decl.workflow, pub.base);
    if (!l.ok) return null;
    known = l.runs.map((x) => x.id);
  }
  const covers = {};
  for (const [k, r] of Object.entries(J.doc.ship_ready)) {
    if (!deploymentOwed(r) || !Array.isArray(r.deploy_obligations) || !r.deploy_obligations.includes(env) || !MERGE_SHA.test(r.merge_commit_sha ?? '')) continue;
    const p = publicationOf(r.publication);
    if (p.repo !== pub.repo || p.base !== pub.base || r.deployment?.environments?.[env]?.state === 'verified') continue;
    covers[k] = r.merge_commit_sha;
  }
  const id = `${env.replace(/[^A-Za-z0-9._-]/g, '_')}.t${Object.keys(triggers).length + 1}`;
  const tr = triggers[id] = { id, repo: pub.repo, env, base: pub.base, kind, covers, known, state: 'launching', absent: 0 };
  await sendTrigger(J, ctx, t, tr, 1);
  return tr;
}

/** Remove what a finished or killed command runner left behind (its detached checkout and private ref), once its process group is gone. */
function reap(J, tr) {
  const o = tr.op_id ? J.op(tr.op_id) : null;
  if (tr.kind !== 'command' || tr.reaped || !tr.checkout || !tr.trigger_ref || (o && o.state !== 'recorded' && o.state !== 'ambiguous') || (o?.pgid && groupAlive(o.pgid))) return;
  try {
    // only this run's own checkout and ref: never a repository-wide prune (a stale registration of an already removed directory is harmless: git expires it)
    spawnSync('git', ['-C', tr.common, 'worktree', 'remove', '--force', tr.checkout], { timeout: 60000, env: scrubbedGitEnv() });
    rmSync(tr.checkout, { recursive: true, force: true });
    const ref = spawnSync('git', ['-C', tr.common, 'update-ref', '-d', `refs/ship-deploy/${tr.trigger_ref}`], { timeout: 60000, env: scrubbedGitEnv() });
    if (!existsSync(tr.checkout) && ref.status === 0) tr.reaped = true; // otherwise retried next tick
  } catch { /* retried next tick */ }
}

/** Advance a trigger one step (at most once per tick) from its op's result and, for a workflow, GitHub's own record of the run. */
async function advance(J, ctx, gh, tr) {
  if ((ctx.advanced ??= new Set()).has(tr.id)) return;
  ctx.advanced.add(tr.id);
  const t = ctx.ticket(tr.key), op = tr.op_id ? J.op(tr.op_id) : null;
  if (tr.state === 'launching') {
    if (!op) { if (t && !J.doc.blocked[tr.key]) await sendTrigger(J, ctx, t, tr, tr.sends ?? 1); return; } // a crash before the op existed: nothing was sent, send the SAME generation
    if (op.state !== 'recorded' && op.state !== 'ambiguous') return; // running, or an unreleased intent the settle pass resumes
    const r = op.result ?? {};
    if (op.state === 'ambiguous') { tr.state = tr.kind === 'workflow' ? 'dispatched' : 'ambiguous'; if (tr.kind === 'workflow') tr.unconfirmed = true; else tr.reason = 'the command was interrupted'; }
    else if (tr.kind === 'workflow' && r.outcome === 'dispatched') tr.state = 'dispatched';
    else if (tr.kind === 'workflow' && r.outcome === 'unconfirmed') { tr.state = 'dispatched'; tr.unconfirmed = true; }
    else if (r.outcome === 'not_sent') { if ((tr.sends ?? 1) >= 5 || !t) { tr.state = 'refused'; tr.reason = r.reason ?? 'not sent'; } else { await sendTrigger(J, ctx, t, tr, (tr.sends ?? 1) + 1); return; } }
    else if (r.outcome === 'refused') { tr.state = 'refused'; tr.reason = r.reason ?? 'refused'; }
    else if (r.outcome === 'ran') { tr.state = r.exit_code === 0 ? 'succeeded' : 'failed'; tr.revision = r.revision; tr.reason = r.exit_code === 0 ? undefined : `exit ${r.exit_code ?? r.signal ?? r.spawn_error}`; if (tr.state === 'failed' && r.spawn_error && !r.signal) tr.transient = true; }
    else { tr.state = 'ambiguous'; tr.reason = r.outcome ?? 'no outcome'; }
    await J.commit();
  }
  if (tr.state === 'dispatched') { // adopt the run the dispatch started (no run id is returned): the one run that was not there before it
    const l = readDispatchedRuns(gh, tr.repo, declared(ctx, tr.env, tr.repo)?.workflow, tr.base);
    tr.unread = !l.ok;
    const fresh = l.ok ? l.runs.filter((x) => !tr.known.includes(x.id)) : [];
    if (fresh.length === 1) { tr.state = 'running'; tr.run_id = fresh[0].id; }
    else if (fresh.length > 1) { tr.state = 'ambiguous'; tr.reason = 'several new runs of the workflow appeared: ours cannot be told apart'; }
    else if (l.ok && ++tr.absent >= (tr.unconfirmed ? ABSENT_MAX.intent : ABSENT_MAX.dispatched)) { tr.state = 'ambiguous'; tr.reason = 'the dispatched run never appeared'; }
    await J.commit();
  }
  if (tr.state === 'running') {
    const r = readRun(gh, tr.repo, tr.run_id);
    tr.unread = !r.ok;
    if (r.ok && r.run.status === 'completed') { tr.state = r.run.conclusion === 'success' ? 'succeeded' : 'failed'; tr.revision = r.run.head_sha; if (tr.state === 'failed') { tr.reason = `run ${r.run.conclusion}`; if (TRANSIENT_RUN.has(r.run.conclusion)) tr.transient = true; } await J.commit(); }
    else if (!r.ok) { tr.read_fail = (tr.read_fail ?? 0) + 1; if (tr.read_fail >= 10) { tr.state = 'ambiguous'; tr.reason = 'the run could not be read'; } await J.commit(); }
  }
  reap(J, tr);
}

// ------------------------------------------------------------------------------------------------- the observation of one merged ticket

/** Re-read the obligations a crash lost (`unknown` on an Automatic merge) from the repository at the merge commit. */
async function recoverObligations(J, gh, key, rec, pub) {
  if ((rec.recover_tries ?? 0) >= 3) return false; // bounded: the reads run under the wave lock; the owner is asked after three tries
  rec.recover_tries = (rec.recover_tries ?? 0) + 1;
  await J.commit();
  const tree = readCommitTree(gh, pub.repo, rec.merge_commit_sha);
  if (!tree) return false;
  const c = readCoupling(gh, pub.repo, [], [tree]);
  // weaker evidence than the pre-merge read (merge tree only, no rules): recovered environments count, an EMPTY result is never trusted as "none"
  if (c.unreadable || !c.determined || c.obligations.length === 0) return false;
  rec.deploy_obligations = c.obligations; rec.obligations_recovered = true;
  await J.commit();
  return true;
}

/**
 * BRD 16.2, 16.4: the environments this merge OWES are those the approved plan declares and those the project's own delivery strategy reaches,
 * not every repository environment (merge-ops requiredEnvironments). The candidates are the merge's record plus what the merge tree couples; only
 * an environment positively shown not to be owed is dropped (manual-dispatch-only workflows, or no workflow and no deployment record of any kind),
 * recorded with its reason. An undeterminable coupling or an unreadable read narrows nothing (retried next tick): unknown is never "not required".
 */
async function narrowObligations(J, gh, ctx, rec, pub) {
  if (rec.obligations_narrowed || !Array.isArray(rec.deploy_obligations) || !rec.deploy_obligations.length) return;
  const tree = readCommitTree(gh, pub.repo, rec.merge_commit_sha);
  if (!tree) return;
  const inp = readCouplingInputs(gh, pub.repo, [tree]);
  if (inp.unreadable) return;
  if (!deployCoupling({ environments: inp.environments, workflowTexts: inp.workflowTexts, rules: [] }).determined) { rec.obligations_narrowed = 'undetermined'; await J.commit(); return; }
  let unread = false;
  const declaredEnvs = (ctx.manifest?.deployment ?? []).filter((d) => d.repo === undefined || d.repo.toLowerCase() === pub.repo.toLowerCase()).map((d) => d.environment);
  // the candidates are what the merge recorded plus everything the merge tree itself couples (an environment the merge introduced)
  const candidates = [...new Set([...rec.deploy_obligations, ...deployCoupling({ environments: inp.environments, workflowTexts: inp.workflowTexts, rules: [] }).obligations])].sort();
  const r = requiredEnvironments({ candidates, workflowTexts: inp.workflowTexts, declared: declaredEnvs,
    history: (env) => { const h = readEnvironmentHistory(gh, pub.repo, env); if (h === null) unread = true; return h; } });
  if (unread) return;
  rec.deploy_candidates = candidates;
  rec.deploy_obligations = r.required;
  rec.deploy_named = r.named; // the environments a project workflow names: where it does, the project's own deployment records are the verification
  if (Object.keys(r.dropped).length) rec.deploy_dropped = r.dropped;
  rec.obligations_narrowed = true;
  await J.commit();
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
  await narrowObligations(J, gh, ctx, rec, pub);
  const sha = rec.merge_commit_sha, obligations = rec.deploy_obligations;
  if (!obligations.length) return { skipped: 'no_obligation' };
  const v = verifyDeployments({ gh, repo: pub.repo, sha, obligations });
  if (v.unreadable) return { observed: 'unreadable' };
  const triggers = triggersOf(J);
  for (const x of Object.values(triggers)) reap(J, x); // a cleanup that failed is retried every tick until it succeeds
  for (const env of obligations) {
    const e = v.environments[env];
    if (e.state === 'verified') continue;
    const decl = declared(ctx, env, pub.repo);
    if (!decl) continue; // adopt only
    const unit = Object.values(triggers).filter((x) => sameUnit(x, pub.repo, env, pub.base));
    let tr = unit.findLast((x) => x.covers[key] === sha), unreadable = false; // the latest trigger that covers this merge
    if (!tr || tr.state === 'failed') { // a trigger that already ran at a revision containing this merge covers it (a later merge of the same release unit): no second deployment
      for (const x of unit.filter((y) => y.state === 'succeeded')) {
        const c = compareContains(gh, pub.repo, sha, x.revision);
        if (c === true) { x.covers[key] = sha; tr = x; reap(J, x); await J.commit(); break; } // a later release that succeeded also recovers a failed one
        if (c === null) { unreadable = true; break; } // whether a release already holds this merge is unknown: never send another
      }
      if (unreadable) { Object.assign(e, { state: 'pending', reason: 'unreadable' }); continue; }
    }
    if (!tr) {
      const blocker = unit.find((x) => BLOCKING.has(x.state));
      if (blocker) { Object.assign(e, blocker.state === 'ambiguous' ? { state: 'needs_owner', reason: 'an earlier trigger of this environment is unresolved' } : { state: 'pending', reason: 'trigger_waiting' }); e.trigger = blocker.id; continue; }
      if (e.reason === 'unreadable' || !(e.state === 'pending' && ['awaiting_deployment', 'other_revision_live'].includes(e.reason))) continue; // a read gap or a deployment in flight never sends
      tr = await startTrigger(J, ctx, gh, t, { pub, env, decl });
      if (!tr) continue;
    } else await advance(J, ctx, gh, tr);
    if (tr.state === 'failed' && tr.transient && e.state === 'pending' && e.reason === 'awaiting_deployment' && unit.filter((x) => x.covers[key] === sha && x.state === 'failed' && x.transient).length < RETRY_MAX) {
      // 17.3: a run that ended before it could deploy (cancelled, failed to start) or a command that never started, with NO deployment record of this revision
      // (so nothing was deployed: the evidence), is re-sent once, in this same tick; a failure of the deployment itself is never repeated without new evidence
      const blocker = unit.find((x) => BLOCKING.has(x.state));
      if (blocker) { Object.assign(e, blocker.state === 'ambiguous' ? { state: 'needs_owner', reason: 'an earlier trigger of this environment is unresolved' } : { reason: 'trigger_waiting' }, { trigger: blocker.id }); continue; }
      const now = verifyDeployments({ gh, repo: pub.repo, sha, obligations: [env] }); // read again AFTER the run's end: a record may have appeared meanwhile
      if (!now.unreadable && (now.environments[env].reason !== 'awaiting_deployment' || now.environments[env].of_revision)) {
        // the record decides; a superseded (inactive) record of the revision means it was deployed or tried: never re-sent
        if (now.environments[env].of_revision && now.environments[env].reason === 'awaiting_deployment') Object.assign(e, { state: 'failed', reason: tr.reason ?? 'trigger failed', trigger: tr.id });
        else Object.assign(e, now.environments[env], { trigger: tr.id });
        continue;
      }
      const again = now.unreadable ? null : await startTrigger(J, ctx, gh, t, { pub, env, decl });
      if (!again) { Object.assign(e, { reason: 'retry_waiting', trigger: tr.id }); continue; } // still owed a re-send: not the owner's yet
      tr = again;
    }
    e.trigger = tr.id;
    if (tr.state === 'succeeded') {
      if (e.records || rec.obligations_narrowed !== true || (rec.deploy_named ?? []).includes(env)) { // BRD 16.5: where the project keeps (or, by its workflow, will create) deployment records, THEY verify; a run that exited 0 never overrides a failed, in-progress or other-revision record, nor one that has not appeared yet
        if (e.reason === 'awaiting_deployment') e.reason = 'awaiting_deployment_record';
      } else { // the project keeps no record of this environment: the revision the trigger ran at is the only evidence there is
        const c = compareContains(gh, pub.repo, sha, tr.revision);
        Object.assign(e, c === true ? { state: 'verified', via: tr.kind, sha: tr.revision } : { state: 'pending', reason: c === false ? 'trigger_revision_not_containing' : 'unreadable' });
      }
    } else if (tr.state === 'failed') Object.assign(e, { state: 'failed', reason: tr.reason ?? 'trigger failed' });
    else if (tr.state === 'refused' || tr.state === 'ambiguous') Object.assign(e, { state: 'needs_owner', reason: tr.reason ?? tr.state });
    else Object.assign(e, { state: 'pending', reason: tr.unread ? 'unreadable' : 'trigger_in_progress' }); // a run that cannot be read is not shown as in flight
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
 * `supervisor.mjs tracker-done`, a durable idempotent acknowledgement (the item's own status is read first, so a repeat never transitions it twice).
 */
/** Retry the cleanup of every finished trigger (a failed one is retried each tick, whether or not a ticket still owes a deployment). */
export function reapAll(J) { for (const x of Object.values(J.doc.deploy_triggers ?? {})) reap(J, x); }

export async function settleDelivery(J, ctx, key) {
  const rec = J.doc.ship_ready[key];
  if (rec?.merge !== 'merged' || rec.observed === 'owner_merge' || rec.shipped !== true) return null;
  const before = JSON.stringify([rec.deploy_obligations, rec.deployment, rec.tracker]);
  const pub = publicationOf(rec.publication);
  // an environment the owner declared a trigger for IS a deployment obligation, whatever the coupling read found
  if (Array.isArray(rec.deploy_obligations) && pub.ok) {
    const add = (ctx.manifest?.deployment ?? []).filter((d) => (d.repo === undefined || d.repo.toLowerCase() === pub.repo.toLowerCase()) && !rec.deploy_obligations.includes(d.environment)).map((d) => d.environment);
    if (add.length) rec.deploy_obligations = [...rec.deploy_obligations, ...add].sort();
  }
  if (Array.isArray(rec.deploy_obligations) && rec.deploy_obligations.length === 0 && rec.deployment?.state !== 'not_required') rec.deployment = { state: 'not_required' };
  const complete = !deploymentOwed(rec);
  const unpaid = rec.obligations_open?.length > 0; // ASTF-151: a deferred stage obligation is open: the tracker is never announced due
  // ASTF-161: a source with no item (approved manifest `tracker_sync: false`) owes no closure
  const closure = ctx.manifest?.tickets?.find((t) => t.key === key)?.tracker_sync === false ? 'not_applicable' : 'due';
  if (complete && !unpaid && !rec.tracker) rec.tracker = closure;
  else if (!complete && (rec.tracker === 'due' || rec.tracker === 'not_applicable')) delete rec.tracker; // an obligation arrived after the closure was announced: it is not due until the delivery is complete again
  if (JSON.stringify([rec.deploy_obligations, rec.deployment, rec.tracker]) !== before) await J.commit();
  return { delivery: complete && unpaid ? 'obligation_open' : complete ? (rec.deployment?.state === 'not_required' ? 'complete_no_deployment' : 'complete_verified') : 'deployment_open', tracker: rec.tracker ?? null };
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
