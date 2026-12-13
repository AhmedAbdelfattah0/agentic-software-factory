#!/usr/bin/env node
/**
 * Durable run engine for ship-ticket (AIS-HARNESS-2, plan P0-1). Node built-ins only.
 *
 * Owns the per-ticket state ledger `ship-ticket-engine-state-v1` (git-path
 * ai-skills/ship-ticket/<ticket>.state.json, never committed) and drives the bound
 * `ship-ticket-engine-dag-v1`: approval binding (re-verified before every mutation), one lock,
 * atomic commits with an event outbox whose sinks never block, the launch handshake and
 * whole-group quiescence (engine-attempts.mjs), content-fingerprint staleness, the REVIEW freeze,
 * finding-bound REPAIR authorized from engine state, and the gate CLI (engine-gates.mjs). REVIEW
 * is never dispatched. The API contract is the comment blocks at the top of run-engine.test.mjs
 * and run-engine-repair.test.mjs.
 *
 * CLI: run-engine.mjs init|status|drive|resume|mark|rebind|archive --repo <dir> --ticket <key> --run-id <id>
 *      run-engine.mjs reconcile --deadlines true ... (S1: the recovery sweep of a durable run; D10: never stops work by elapsed time; reconcileDeadlines)
 *        [--dag <file>] [--until <node>] [--node <id> --transition <t> --reason <text>] [--unit <unit>]
 *      run-engine.mjs archive ... [--retire true]; run-engine.mjs adopt ... --from <archive dir> (S-13a, engine-adopt.mjs)
 *      run-engine.mjs gate red|review|ship-ready|unit-review|reassess|prove --repo <dir> --ticket <key> --run-id <id> --input <json-file> [--unit <unit>]
 *        prints { gate, ok, code, judgment_point, reasons, candidate_id, ... }; exit 0 accepted,
 *        2 refused or judgment point (incl. lock_held), 1 usage error (incl. an invalid input file).
 *      run-engine.mjs challenge --repo <dir> --ticket <key> --run-id <id> --input <challenge.json> (ASTF-140, engine-challenge.mjs)
 *      run-engine.mjs deviate --repo <dir> --ticket <key> --run-id <id> --input <deviation.json> (ASTF-133, engine-deviation.mjs)
 *      run-engine.mjs preflight --repo <dir> --ticket <key> --dag <file> [--plan <file>]
 *        plan-time dry run of init's plan and DAG checks (no START, state or write); exit 0 with the
 *        obligation matrix, 1 with `run-engine: <code>: ...` (F12a).
 */
import { restoreProbe } from './engine-adversarial.mjs';
import { faultOf } from './factory-defect.mjs'; // ASTF-171
import { readFileSync, existsSync, mkdirSync, copyFileSync, writeFileSync, readdirSync, renameSync, rmSync, realpathSync, cpSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isEntrypoint, VALID_MODELS } from './harness.mjs';
import { truncatedOutputs } from './run-summary.mjs';
import { eventLine, RETIRED_AUTHORITY_EVENTS } from './run-state.mjs';
import * as io from './engine-io.mjs';
import { overlap, planNarrativeDigest, validateEngineDag, closure, coded, judgment, note, normDigest, sha, runStateEvents, gateInput, dagBinding,
  BEGIN, END, legacyApproval, securityOn, pairKey, auditOn, evidenceEntries, flatEntry, baseRef, pinnedBaseOn, dagReadWriteConflicts } from './engine-dag.mjs';
import { withoutObsoleteTokenJudgments } from './usage.mjs';
import { reconcile, dispatchNodes, runRepairs, budgetVerdict, redPending, clearSpent, subscribed } from './engine-attempts.mjs';
import { GATES, gateNo, refreshRed, redInvalidJudgments, securityPlan, catalogOptions, securityJudgments, designContract, testKindsModules, testKindsOn, testKindsStatus } from './engine-gates.mjs';
import { observeAuthority, trustedEvents, malformedRunState, classedAuthority } from './engine-authority.mjs';
import { unretired, LIVE } from './engine-quiesce.mjs';
import { hasUnits, unitDrift, unitWork, runUnitChecks, bindingHeld, unitStates, unitJudgments, unitProjection, restoreCheckFailed, ceiling } from './engine-units.mjs';
import { unitReviewOn, unitReviewJudgments, withReviews, pendingReviews, reconcileReviews } from './engine-unit-review.mjs';
import { ENGINE_POLICY_VERSION, POLICY_SEMANTICS, TEST_KINDS_POLICY_VERSION, recordedVersion, runPolicy, skillCommit, pinnedVersion, durableVersion } from './engine-policy.mjs';
import { pinBaseRecord, baseStatus, baseCandidate, onBase, wellFormedBase } from './engine-base-read.mjs';
import { archiveRoot, readArchive, windowRefusal, sourceRefusal, adoptable, applyAdoption, retireRefusal, retireLive, retireObserve as observeForRetire, archiveFinality, sourceState, legacyQuiescence, groupGoneProbe } from './engine-adopt.mjs';
import { redChanges, invalidateRed } from './engine-attempts.mjs';
import { planArtifactPath, repoIdentityOn, earlyChecksOn, hostClaimRequiredOn, widthAdvisory } from './engine-dag.mjs';
import { repoIdentityVersion, earlyChecksVersion, stageVersion, hostClaimVersion, successionVersion } from './engine-policy.mjs';
import { successionOn, isObj, REDENV_ADVICE, redEnvironmentMissing, recoveryDefaultsLegacy, namedBase, durableHatchLegacy } from './engine-dag.mjs';
import { routeCandidates } from './carrier.mjs';
import { defaultRecovery, suppliedPin, sameFileAt, hasFileAt } from './engine-base-read.mjs';
import { succeed as succeedGeneration, headOid, transitionPhase } from './engine-succession.mjs'; // PR-4b
import { stageOn, parseStagePolicy, feasibility, initialStage, stageStateRefusal, stageBindingRefusal } from './stage-obligations.mjs';
import { heavyCommand, checkHostClaim } from './engine-host-claim.mjs'; // PR-2: the CLI entry check only (main), never the library
import { supervisedRefusal, SUPERVISOR_ENV } from './engine-supervised.mjs'; // ASTF-152: the CLI entry check only (main): a supervised run's state-changing commands are the supervisor's
import { identityStateHolds, bindIdentity } from './engine-identity.mjs';
import { canonicalIdentity } from './gate.mjs';
import { debateEvidence } from './brief.mjs';
import { recordChallenge } from './engine-challenge.mjs';
import { bindClassification, recompute, obligations as classObligations } from './engine-classification.mjs'; // ASTF-138/139
import { enginePaths, durablePaths, legacyStatesAnywhere } from './lib/run-placement.mjs';
import { reconsiderClassification, pendingSeparation, workSeq } from './engine-security-decl.mjs';
import { resolvePinned, pinRuntime, pinnedEngine, skillDirOf, checkRuntime, commitOf, registerOwn, ownDigest, storedCatalog } from './engine-runtime.mjs'; // ASTF-131
// ASTF-131: the digest of the code this process runs, taken as the module is evaluated: an update of the files after this
// point can never pass the runtime guard or be pinned for a run this code initializes.
registerOwn(import.meta.url);
import { LOG_SUBDIR, samePath } from './lib/run-log-paths.mjs';
import { engineEvents } from './measure/derive.mjs';
import { recordMetrics } from './run-log.mjs';
import { observe, resolveSweepClock } from './lib/deadline.mjs';
import { groupIdentity, retire } from './engine-quiesce.mjs';
import { settle } from './engine-attempts.mjs';
import { recordDeviation, deviationGateRefusal, summary as deviationSummary, deviationPaths, deviationWorkFailed, deviationRequests, inFlightShared } from './engine-deviation.mjs'; // ASTF-133
import { classedAuthority as classedRun } from './engine-authority.mjs';

export { writeStateAtomic } from './engine-io.mjs';
/** The ticket's engine lock (S1: in the run's placement: an existing run's, else the default of a new run, durable). */
export const acquireLock = (ctx, options) => io.acquireLock(ctx?.lockFile ? ctx : { ...ctx, lockFile: enginePaths(ctx.repoRoot, ctx.ticket, { prefer: 'durable' }).lock }, options);
export { planNarrativeDigest, validateEngineDag } from './engine-dag.mjs';

const STATE_SCHEMA = 'ship-ticket-engine-state-v1';

/** The top level of the work tree at `repoRoot` (realpath when it exists), recorded on a durable run as `worktree`. */
function worktreeTop(repoRoot) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: repoRoot, encoding: 'utf8', timeout: 15000, env: scrubbedGitEnv() });
  const top = r.status === 0 ? r.stdout.trim() : resolve(repoRoot);
  try { return realpathSync(top); } catch { return resolve(top); }
}
const STATUS_SCHEMA = 'ship-ticket-engine-status-v1';
const CTX_KEYS = new Set(['repoRoot', 'ticket', 'runId', 'dagFile', 'env', 'verifySubscription', 'handleSignals', 'spawn',
  'pid', 'host', 'processInfo', 'groupAlive', 'platform', 'fs', 'hooks', 'allowApiBilling', 'until', 'policy', 'catalogFile', 'now']);
CTX_KEYS.add('deadlineClock'); // S1: the in-process test clock of the sweep's duration record (never set by the CLI)
CTX_KEYS.add('reviewRoutes'); // ASTF-141: `drive --review-routes`: the approved second-opinion routes, so no builder dispatch leaves the review unroutable
CTX_KEYS.add('modelMap'); // ASTF-208: `init --model-map`: an owner's route handover recorded before the run existed
CTX_KEYS.add('authorize'); // PR-2: the CLI's synchronous host-claim authorization of the locked snapshot (hostClaimAuthorizer)
const RUNNER_KINDS = ['gate-red', 'proof', 'unit-check', 'evidence'];
const MARKS = { 'failed->pending': ['failed', 'pending'], 'pending->cancelled': ['pending', 'cancelled'] };
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The run's files (S1: lib/run-placement.mjs, the one placement resolver). An existing state decides its placement
 * (legacy `--git-path` or the durable common-dir run directory); with none, `prefer` (init's choice from the DAG) or legacy.
 */
function locate(ctx, prefer = 'legacy') {
  if (!SAFE_ID.test(ctx?.ticket ?? '') || !SAFE_ID.test(ctx?.runId ?? '') || typeof ctx.repoRoot !== 'string')
    throw coded('bad_context', 'repoRoot, safe ticket and runId required');
  const F = enginePaths(ctx.repoRoot, ctx.ticket, { prefer });
  return { placement: F.placement, runDir: F.dir, lock: F.lock, state: F.state, log: F.log, usage: F.usage, attempts: F.attempts,
    planRel: `.specs/plans/${ctx.ticket}.md`, plan: join(ctx.repoRoot, '.specs', 'plans', ctx.ticket + '.md') };
}

/**
 * S1 (M1): init's placement. Every NEW run is durable (policy versions 13-24, engine-policy.mjs DURABLE_VERSION_OF) unless its
 * DAG sets the escape hatch `config.durableRun: false`, the environment sets SHIP_TICKET_PLACEMENT=legacy, or the engine (an injected ctx.policy of a test simulating
 * an engine without S1) has no durable versions. ASTF-181: init refuses a legacy placement for a START approved at or after DURABLE_HATCH_CUTOFF. An unreadable DAG is durable too: init refuses it before writing anything.
 */
function initPlacement(ctx) {
  const semantics = (ctx.policy ?? { semantics: POLICY_SEMANTICS }).semantics;
  if (!Object.values(semantics).some(f => f?.durableRun === true)) return 'legacy';
  // the operational escape hatch (frozen-byte tests, an install that must keep per-worktree state): never bound by a DAG digest,
  // so a run's DAG is the same bytes on an engine with and without S1 (the origin/main differentials rely on it)
  if ((ctx.env ?? process.env).SHIP_TICKET_PLACEMENT === 'legacy') return 'legacy';
  try { return JSON.parse(readFileSync(ctx.dagFile, 'utf8'))?.config?.durableRun === false ? 'legacy' : 'durable'; } catch { return 'durable'; }
}

/** S1 (Codex 2): whether `S` is a durable run owned by another worktree than the caller's. */
function foreignWorktree(S, repoRoot) {
  return S?.durable !== undefined && !samePath(S.durable.worktree, worktreeTop(repoRoot));
}

/**
 * Plan narrative digest, required to equal the START event's approved_plan_digest for this run
 * (either digest spelling). With engine state, only a trusted START counts (engine-authority.mjs).
 * A malformed RUN-STATE block is refused first ('run_state_malformed').
 */
function approvedPlan(ctx, P, S = null) {
  const text = io.readIfExists(P.plan);
  if (text === null || text.indexOf(BEGIN) < 0) throw coded('approval_mismatch', `${P.plan} is missing or has no RUN-STATE block`);
  const malformed = malformedRunState(text);
  if (malformed.length) throw coded('run_state_malformed', malformed[0].reason);
  const digest = planNarrativeDigest(text);
  const events = runStateEvents(text);
  const start = (S ? trustedEvents(S, 'START') : events.filter(e => e.event === 'START')).filter(e => e.run_id === ctx.runId).at(-1);
  if (!start || normDigest(start.approved_plan_digest) !== digest) throw coded('approval_mismatch', `plan narrative does not match START of ${ctx.runId}`);
  return { text, digest, events, start };
}

/**
 * W3-record audit timestamps (config.auditRecord only; never read by a decision). Stamps every event
 * of `S` that has no `at`, and every terminal attempt (any status outside LIVE: exited, abandoned,
 * timed_out, crashed, orphaned, spawn_failed, retried; all carry quiesced:true past the persistence
 * guard) that has no `ended_at`, with `at`. No clock and no I/O: the caller passes the instant. Never
 * throws on any state shape. `memo` ({ ev, end }: Maps, one per command, never persisted) keeps the
 * first instant given to each item, so a snapshot that lost the stamp (gateRed commits clones of
 * its own private copy, gate.mjs) gets the same value again; an item loaded with its stamp keeps it.
 */
export function stampAudit(S, at, memo) {
  const keep = (m, k) => { if (!m.has(k)) m.set(k, at); return m.get(k); };
  for (const e of Array.isArray(S?.events) ? S.events : []) {
    if (e && typeof e === 'object' && e.at === undefined) e.at = keep(memo.ev, `${e.seq}\u0000${e.type}`);
  }
  for (const a of Array.isArray(S?.attempts) ? S.attempts : []) {
    if (a && typeof a === 'object' && !LIVE.includes(a.status) && a.quiesced === true && a.ended_at === undefined) a.ended_at = keep(memo.end, a.attempt_id);
  }
}

/** The instant commit() stamps with: the in-process test clock `ctx.now` (never set by the CLI), else the wall clock. */
function auditNow(ctx) {
  if (ctx.now === undefined) return new Date().toISOString();
  const at = typeof ctx.now === 'function' ? ctx.now() : undefined;
  if (typeof at !== 'string') throw coded('bad_context', 'ctx.now must be a function returning an ISO timestamp string');
  return at;
}

/** Context for one command: paths, state, serialized commits and live in-process attempts. */
function open(ctx, prefer) {
  const P = locate(ctx, prefer);
  const E = { ctx, P, S: null, policy: null, live: new Map(), lock: Promise.resolve(), verifyBinding: () => verifyBinding(E),
    stamps: { ev: new Map(), end: new Map() },
    alive: (pgid) => (ctx.groupAlive ?? ((g) => io.groupAlive(g, ctx.platform ?? process.platform)))(pgid),
    load(handover) {
      if (!existsSync(P.state)) throw coded('no_state', `no engine state for ${ctx.ticket}; run init`);
      E.S = JSON.parse(readFileSync(P.state, 'utf8'));
      // D9: the one entry point of a stored judgment list; an older engine's token judgment never reaches a reader
      if (E.S && typeof E.S === 'object') E.S.judgments = withoutObsoleteTokenJudgments(E.S.judgments);
      // ASTF-133 (D11): a unit_invalidation_storm an older engine persisted is no judgment for any reader; drive and resume record its drop (unitDrift)
      if (Array.isArray(E.S?.judgments)) {
        E.legacyStorms = E.S.judgments.filter(j => j?.code === 'unit_invalidation_storm');
        E.S.judgments = E.S.judgments.filter(j => j?.code !== 'unit_invalidation_storm');
      }
      // ASTF-131: a pinned run is executed only by its pinned code, before anything else reads the state (runtime_mismatch)
      if (handover) {
        const previous = E.S.runtime?.digest;
        if (!previous || (previous !== handover.from && previous !== handover.to)
            || !resolvePinned(ctx.repoRoot, ctx.ticket, import.meta.url, { rebuild: false }))
          throw coded('runtime_mismatch', 'the stopped run does not have the expected verified pin');
        // Only the content-addressed destination may validate and atomically commit this transition.
        checkRuntime({ runtime: { digest: handover.to } }, import.meta.url);
      } else checkRuntime(E.S, import.meta.url);
      // S-27-min: before any default or check, the run's policy version must be one this engine supports (fail closed).
      E.policy = runPolicy(E.S, ctx.policy);
      // S-01b2 P5r: the version 2 flag, S.test_kinds and config.testKinds come together or not at all (rev 5 section 6 row 8)
      if (new Set([testKindsOn(E), E.S.test_kinds !== undefined, E.S.config?.testKinds !== undefined]).size !== 1)
        throw coded('test_kinds_state_missing', `policy_version ${E.S.policy_version}, test_kinds state and config.testKinds disagree: a partial activation is never resumed`);
      // V0 single-entry invariant (R1), re-checked on every load: P4r refuses two RECORDS, not two DECLARED entries
      if (E.S.test_kinds && evidenceEntries(E.S.config).map(([n]) => n).join() !== E.S.test_kinds.entry)
        throw coded('multi_entry_unsupported_v0', `the run's evidence entries (${evidenceEntries(E.S.config).map(([n]) => n).join(', ') || 'none'}) are not exactly its bound entry ${E.S.test_kinds.entry}`);
      // S-12: the pinned-base flag of the run's version, S.base and config.pinnedBase come together or not at all (no partial pin is resumed)
      // (S-12 Round 1: presence is the KEY, so a null/false/0 S.base counts; a pin must be well-formed, never read as no pin)
      if (new Set([E.policy.semantics.pinnedBase === true, Object.hasOwn(E.S, 'base'), pinnedBaseOn(E.S)]).size !== 1)
        throw coded('base_state_missing', `policy_version ${E.S.policy_version}, the pinned base state and config.pinnedBase disagree: a partial pin is never resumed`);
      if (Object.hasOwn(E.S, 'base') && !wellFormedBase(E.S.base))
        throw coded('base_state_missing', 'S.base is not a well-formed pin { remote, identity, ref, sha, merge_base, pinned_at_seq }: a partial pin is never resumed');
      // S-28a: the repository-identity flag of the run's version and config.repoIdentity come together; under it S.base names a
      // repository (not the converse: a v5-8 run on a GitHub origin records one too) and a freeze / SHIP_READY carries its exact base
      const repoIdentity = E.policy.semantics.repoIdentity === true;
      if (repoIdentity !== repoIdentityOn(E.S) || (repoIdentity && !identityStateHolds(E.S)))
        throw coded('identity_state_missing', `policy_version ${E.S.policy_version}: the repository identity state (config.repoIdentity, S.base.identity, the freeze and SHIP_READY base records) is partial or malformed: it is never resumed`);
      // S1: the durableRun flag of the run's version, S.durable and the placement come together or not at all
      if (new Set([E.policy.semantics.durableRun === true, Object.hasOwn(E.S, 'durable'), P.placement === 'durable']).size !== 1
        || (Object.hasOwn(E.S, 'durable') && !(E.S.durable && typeof E.S.durable.worktree === 'string' && E.S.durable.version === 1)))
        throw coded('durable_state_missing', `policy_version ${E.S.policy_version}, S.durable and the ${P.placement} placement of ${P.state} disagree: a partial durable run is never resumed`);
      // S5: the earlyChecks flag of the run's version and config.earlyChecks come together or not at all
      if ((E.policy.semantics.earlyChecks === true) !== earlyChecksOn(E.S))
        throw coded('early_checks_state_missing', `policy_version ${E.S.policy_version} and config.earlyChecks disagree: a partial early-checks run is never resumed`);
      // PR-3: the stageObligations flag of the run's version, config.stagePolicy and S.stage come together or not at all, and the
      // stage record is, on EVERY load, exactly the one its RETAINED approved line derives (never the caller's plan)
      if (new Set([E.policy.semantics.stageObligations === true, stageOn(E.S.config), E.S.stage !== undefined]).size !== 1)
        throw coded('stage_state_missing', `policy_version ${E.S.policy_version}, config.stagePolicy and the stage obligation state disagree: a partial stage record is never resumed`);
      if (E.S.stage !== undefined) {
        const why = stageStateRefusal(E.S);
        if (why) throw coded('stage_state_invalid', `the stage obligation record does not match its retained approved stage policy: ${why}; it is never resumed`);
      }
      // PR-2: the hostClaimRequired flag of the run's version and config.hostClaimRequired come together or not at all
      if ((E.policy.semantics.hostClaimRequired === true) !== hostClaimRequiredOn(E.S))
        throw coded('host_claims_state_missing', `policy_version ${E.S.policy_version} and config.hostClaimRequired disagree: a partial host-claim run is never resumed`);
      // PR-4b: the succession flag of the run's version, config.succession and S.succession come together or not at all
      if (new Set([E.policy.semantics.succession === true, successionOn(E.S), isObj(E.S.succession) && Number.isInteger(E.S.succession.g) && Array.isArray(E.S.succession.generations)]).size !== 1
        || (Object.hasOwn(E.S, 'succession') && !successionOn(E.S)))
        throw coded('succession_state_missing', `policy_version ${E.S.policy_version}, config.succession and the succession state disagree: a partial succession run is never resumed`);
      for (const [k, v] of Object.entries({ builders: [], telemetry_degraded: [], locks: {}, repairs: [], outbox: [] })) E.S[k] ??= v;
      E.S.rounds ??= { review_repairs: {} };
      // commit() never persists an unretired attempt, so one on disk predates the `quiesced` field.
      const legacy = unretired(E.S);
      // ASTF-173 (BRD 18, 23.4): never deleted; it is retired whole (every byte kept in the archive) and its work adopted by a new run
      if (legacy.length) throw coded('legacy_state', `${P.state} predates quiescence tracking (attempts ${legacy.map(a => a.attempt_id).join(', ')} `
        + 'are terminal without `quiesced`), so this engine cannot resume it; nothing was changed. Retire it with `archive --retire true` '
        + '(it moves the state into the archive, never deletes it, once each listed attempt\'s process group is proven gone), then start '
        + 'a new run of the same approved plan and `adopt --from <the archive>` right after its init');
      return E.S;
    },
    /** Classify new RUN-STATE authority lines (the one writer of state.authority). */
    observe() {
      // ASTF-133: in a classed run, a finished attempt whose leftover process group is still the same live group (leader start time
      // verified; a reused id or an unknown probe is not) may still write: checked BEFORE the plan is read, so no line it wrote
      // between the read and the check is trusted
      const leftoverLive = classedAuthority(E.S) && (E.S.attempts ?? []).some(a => a.leftover_process && groupIdentity(a, E.alive) === 'verified');
      observeAuthority(E.S, io.readIfExists(P.plan), E.alive, { leftoverLive });
    },
    async commit() {
      // Persistence guard: no attempt leaves the live set except through engine-quiesce.mjs retire().
      const bad = unretired(E.S);
      if (bad.length) throw coded('unquiesced_exit', `attempt(s) ${bad.map(a => `${a.attempt_id}:${a.status}`).join(', ')} left the live set without proven quiescence`);
      // W3-record: snapshot-preparation time, not decision time. Stamped in place here, before the clone,
      // the queue and the atomic write, so a commit queued behind this one carries the same values. A
      // write that fails before its rename persists nothing: the command ends, and the next command's first
      // commit stamps those items (or the ones that replace them) with its own instant. A failure after the
      // rename (the directory fsync) leaves this stamped snapshot installed, and its stamps are kept.
      if (auditOn(E.S)) stampAudit(E.S, auditNow(ctx), E.stamps);
      const data = structuredClone(E.S), prev = E.lock;
      let done; E.lock = new Promise(r => { done = r; });
      await prev;
      try { await io.writeStateAtomic(P.state, data, { hooks: ctx.hooks, fs: ctx.fs, platform: ctx.platform }); } finally { done(); }
    } };
  return E;
}

/**
 * Run `fn` under the ticket lock, releasing it on every exit path. The state is loaded (unless
 * `load` is false: init) and RUN-STATE authority observed before `fn`, and observed and committed
 * again after it, so an owner line appended between commands is trusted at the next command and a
 * line appended while this command's attempts ran is not.
 */
async function locked(ctx, fn, { load = true, waitMs, prefer, foreign = false, handover } = {}) {
  const E = open(ctx, prefer);
  // S1: a durable run's lock lives in its common-dir run directory; a legacy run keeps its per-worktree lock (unchanged).
  const lockCtx = E.P.placement === 'durable' ? { ...ctx, lockFile: E.P.lock } : ctx;
  const lock = await (waitMs === undefined ? io.acquireLock(lockCtx) : io.acquireLock(lockCtx, { waitMs }));
  const onSignal = () => { lock.release().finally(() => process.exit(130)); };
  const signals = ctx.handleSignals === false ? [] : ['SIGINT', 'SIGTERM'];
  for (const s of signals) process.on(s, onSignal);
  let out;
  try {
    if (load) {
      E.load(handover);
      // PR-2 (review round 1, Codex MAJOR-1): the CLI's host-claim authorization (main: hostClaimAuthorizer) is checked against
      // THIS locked snapshot, synchronously, before ownership, observation or any write: a refused command leaves the state
      // byte-identical. Unflagged runs and in-process callers without it are unchanged (null).
      const denied = ctx.authorize?.(E.S, E.P.state);
      if (denied) throw coded(denied.code, denied.reason);
      // S1 (Codex 2): ownership is checked right after the load, before any observation or write: a refused command leaves
      // the shared state byte-identical. A command allowed from elsewhere (`foreign`: the deadline sweep) never observes
      // authority from the caller's plan, which is not the run's.
      E.foreign = foreignWorktree(E.S, ctx.repoRoot);
      if (E.foreign && !foreign) throw coded('worktree_mismatch', `engine state of ${E.S.ticket} belongs to the worktree ${E.S.durable.worktree}, not ${ctx.repoRoot}`);
      if (!E.foreign) await restoreProbe(E); // ASTF-166: no command reads a probe an interrupted gate left
      if (!E.foreign) E.observe();
    }
    out = await fn(E);
    if (E.S && !handover?.check) { if (!E.foreign) E.observe(); await E.commit(); }
  } finally { for (const s of signals) process.off(s, onSignal); await lock.release(); }
  if (E.S && !handover?.check) await measure(E); // ASTF-170: telemetry never runs under the ticket lock
  return out;
}

/**
 * ASTF-170 (BRD 20.5): after the command's state is committed and its lock released, record the measurement events it implies in the ticket's run log.
 * Derived from committed facts, so an interrupted command's events are recorded by the next one. It writes no engine state, and
 * no failure of it reaches the command.
 */
async function measure(E) {
  try {
    const rows = (io.readIfExists(E.P.log) ?? '').split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    await recordMetrics(join(io.commonGitDir(E.ctx.repoRoot), LOG_SUBDIR), E.S.ticket, E.S.run_id, engineEvents(E.S, rows, Date.now()));
  } catch { /* metrics never change execution */ }
}

/**
 * Re-verify, before any mutation, that this is the state's run and that the plan narrative and the
 * DAG bytes still match the approval binding. Returns judgments (empty when bound).
 */
function verifyBinding(E) {
  const { S, ctx } = E;
  if (S.run_id !== ctx.runId) return [judgment('run_mismatch', null, `engine state belongs to run ${S.run_id}, not ${ctx.runId}`)];
  const out = [];
  try {
    const approved = approvedPlan(ctx, E.P, S);
    if (approved.digest !== S.plan_digest) out.push(judgment('approval_mismatch', null, 'plan narrative differs from the one bound at init'));
    // Grandfathering is by the trusted START's approval time, never by a missing field (AIS-HARNESS-4 Wave B).
    else if (!securityOn(S) && !legacyApproval(approved.start)) out.push(judgment('security_policy_required', null,
      'the trusted START is not approved before the security policy cutoff, and the bound DAG has no config.securityPolicy 2'));
    // PR-3: a separate check (it never shadows the chain above): the retained stage line is the approved narrative's
    if (S.stage && approved.digest === S.plan_digest) {
      const t = approved.text, b = t.indexOf(BEGIN), e = t.indexOf(END);
      const why = stageBindingRefusal(S, b >= 0 && e > b ? t.slice(0, b) + t.slice(e) : t);
      if (why) out.push(judgment('stage_policy_mismatch', null, why));
    }
  } catch (e) {
    if (e.code === 'run_state_malformed') out.push(judgment(e.code, null, e.message));
    else if (e.code === 'approval_mismatch') out.push(judgment('approval_mismatch', null, 'plan narrative no longer matches the approved START'));
    else throw e;
  }
  const raw = io.readIfExists(ctx.dagFile ?? S.dag_file);
  // ASTF-173: a DAG file that is gone is named as gone (with what restores it), never as changed bytes
  if (raw === null) out.push(judgment('dag_mismatch', null, `the DAG file ${ctx.dagFile ?? S.dag_file} is gone: pass a file with the bound digest ${S.dag_digest} with --dag`));
  else if (sha(raw) !== S.dag_digest) out.push(judgment('dag_mismatch', null, 'DAG bytes differ from the bound digest'));
  if (securityOn(S) && S.security?.reapproval) out.push(judgment('security_reapproval', null,
    `reassessment of ${S.security.reapproval.candidate_id} needs REAPPROVAL (a new START and plan digest; WAIT_FOR_USER)`));
  return out;
}

/**
 * B59 (ASTF-183): a proof_diagnosis the call did not apply (the gate refused before a proof could run, or it named no open failure)
 * is always refused proof_diagnosis_invalid, the gate's own code and reasons kept (red_missing included).
 */
function unapplied(input, v, applied) {
  if (input?.proof_diagnosis === undefined || v.ok || v.code === 'proof_diagnosis_invalid' || applied) return v;
  return { ...v, code: 'proof_diagnosis_invalid', judgment_point: true,
    reasons: [v.code, ...(v.reasons ?? []).filter(r => r !== v.code), 'proof_diagnosis not applied: the gate refused before any proof could run'] };
}

// Replacement work carries the prior repair's edits across successive deviations.
// Walk earlier records only, including the original pre-repair snapshot.
function replacedRepairs(S, work) {
  const ids = new Set();
  for (let i = S.repairs.indexOf(work); i >= 0; i--) {
    const r = S.repairs[i];
    if (r === work || ids.has(r.id)) for (const c of r.carries ?? []) ids.add(c.repair);
  }
  return [...ids];
}

// A failed repair can have edited individual files under a directory fingerprint.
// Verify the old directory hash with only those exact files substituted. No prefix
// grant, no sibling changes, and only on the candidate recorded for replacement.
function replacementFingerprint({ S, ctx }, path, expected) {
  if (!S.freeze || !(expected.startsWith('d:') || expected.startsWith('f:'))) return false;
  return S.repairs.some(r => r.kind === 'deviation' && r.state === 'pending' && r.old_candidate
    && replacedRepairs(S, r).some(repair => {
      const a = S.attempts.findLast(x => x.kind === 'repair' && x.node === repair);
      if (!a?.pre_snapshot || io.sha(JSON.stringify(a.pre_snapshot)) !== a.pre_snapshot_digest) return false;
      const prior = new Map(r.writes.filter(p => (p === path || p.startsWith(path + '/')) && a.pre_snapshot[p]?.startsWith('f:')
        && io.fingerprint(ctx.repoRoot, p).startsWith('f:'))
        .map(p => [p, a.pre_snapshot[p]]));
      return prior.size && io.fingerprint(ctx.repoRoot, path, prior) === expected
        && baseCandidate(ctx.repoRoot, S, S.pinned_exclusions).candidate_id === r.old_candidate;
    }));
}

/** Done nodes whose read/write fingerprints changed: stale with their closure, or post_freeze_drift judgments. */
function drift(E, { mutate = true } = {}) {
  const { S, ctx } = E;
  const inFlight = inFlightShared(S); // ASTF-196
  const drifted = Object.entries(S.nodes).filter(([, n]) => n.state === 'done' && n.fps
    && Object.entries(io.fingerprints(ctx.repoRoot, Object.keys(n.fps))).some(([p, f]) => n.fps[p] !== f && !inFlight.some(q => overlap(p, q)) && !replacementFingerprint(E, p, n.fps[p]))).map(([id]) => id);
  if (S.freeze) return drifted.map(id => judgment('post_freeze_drift', id, 'input or output changed after the REVIEW freeze'));
  if (mutate) for (const id of closure(S, drifted)) if (S.nodes[id].state === 'done') S.nodes[id].state = 'stale';
  return [];
}

/** Compact STATUS: the only thing the orchestrator reads. */
function view(E, transient = []) {
  const S = E.S;
  const failed = Object.entries(S.nodes).filter(([, n]) => n.state === 'failed')
    .map(([id, n]) => judgment('node_failed', id, n.reason ?? 'terminal failure; an explicit mark failed->pending is required'));
  // A failed final-review (or PROVE) repair is terminal for its execution: in a classed run a deviation replaces it (carrying its
  // obligation; the supervisor records it, ASTF-216 E2), in an older run a RETRY of the review continues (it cancels the repair).
  // A failed unit repair is unit_review_terminal already.
  const failedRepairs = S.repairs.filter(r => r.state === 'failed' && r.kind !== 'unit-review' && r.kind !== 'rca') // (a failed RCA remedy is recovered by a new RCA: ASTF-137)
    .map(r => (r.kind === 'deviation' ? deviationWorkFailed(r) : judgment('repair_failed', r.id, `${r.reason ?? 'terminal failure'}; `
      + (classedRun(S) ? `continuing needs a deviation that replaces ${r.id} (a RETRY never cancels an owed repair)` : `continuing needs a RUN-STATE RETRY linked to review ${r.review_execution}`))));
  const budget = budgetVerdict(E);
  const live = recompute(E); // read-only: the obligations a reviewer launched now would face, including a raise not yet persisted
  const cache = {}, units = hasUnits(S) ? unitStates(S, E.ctx.repoRoot, cache) : null;
  return { schema: STATUS_SCHEMA, ticket: S.ticket, run_id: S.run_id,
    nodes: Object.fromEntries(Object.entries(S.nodes).map(([id, n]) => [id, { state: n.state, attempts: n.attempts, retries: n.retries }])),
    repairs: S.repairs.map(r => ({ id: r.id, state: r.state })),
    judgments: [...S.judgments, ...transient.filter(j => !(j.code === 'security_reapproval' && S.security?.reapproval)), ...failed, ...failedRepairs,
      ...redInvalidJudgments(S), ...(units ? unitJudgments(S, units) : []), ...(unitReviewOn(S) ? unitReviewJudgments(S, units) : []), ...securityJudgments(S)],
    // ASTF-139 launch preflight (BRD 4.4, 12.2): what the recorded classification obliges, and the builder identities a reviewer must not share.
    ...(S.classification ? { review_obligations: { ...classObligations(live.cls, S), classification: { complexity: live.cls.complexity, severity: live.cls.severity }, complexity_signals: live.signals,
      builder_identities: [...new Set((S.builders ?? []).map(b => canonicalIdentity(b.identity)).filter(Boolean))] } } : {}),
    rounds: structuredClone(S.rounds), confirmation: S.confirmation ?? null, red_pending: redPending(S),
    budget: budget && { ticket: budget.ticket, phase: budget.phase, usage_unknown: budget.usage_unknown,
      ...(budget.phase_unknown.records ? { phase_unknown: budget.phase_unknown } : {}) },
    // ASTF-133: a retired line an older engine classified authorizes nothing, so it awaits no owner re-append
    authority_untrusted: (S.authority?.untrusted ?? []).map(u => JSON.parse(u.line)).filter(e => !RETIRED_AUTHORITY_EVENTS.includes(e?.event)),
    telemetry_degraded: structuredClone(S.telemetry_degraded),
    ...(units ? { units: withReviews(S, unitProjection(S, E.ctx.repoRoot, cache), units), unit_ceiling: ceiling(S) } : {}),
    ...(unitReviewOn(S) ? { unit_reviews_pending: pendingReviews(S, units) } : {}),
    ...(truncatedOutputs(S).length ? { truncated_outputs: truncatedOutputs(S) } : {}),
    // D10 diagnosis (existing attempt fields only, shown only when present): what still runs, and completed attempts whose
    // process group was not proven gone. A slow attempt and a hung one cannot be told apart; this is for the human.
    ...(liveAttempts(S).length ? { live_attempts: liveAttempts(S) } : {}),
    ...(leftovers(S).length ? { leftover_processes: leftovers(S) } : {}) };
}
const liveAttempts = (S) => (S.attempts ?? []).filter(a => a && ['launched', 'running', 'unknown'].includes(a.status))
  .map(a => ({ attempt_id: a.attempt_id, kind: a.kind, node: a.node, status: a.status, pid: a.pid ?? null, pgid: a.pgid ?? null,
    leader_start: a.leader_start ?? null, started_at: a.started_at ?? null }));
const leftovers = (S) => (S.attempts ?? []).filter(a => a?.leftover_process)
  .map(a => ({ attempt_id: a.attempt_id, kind: a.kind, node: a.node, ...a.leftover_process }));

/** Record a sink failure as telemetry degradation (never a command failure). */
function degrade(S, sink, ev, e) {
  S.telemetry_degraded.push({ sink, event_id: ev.event_id, error: e.code ?? e.message, at: new Date().toISOString() });
  S.telemetry_degraded = S.telemetry_degraded.slice(-50);
}

/**
 * Deliver outbox events to the engine log and RUN-STATE (idempotent by event_id). A sink failure
 * is recorded as telemetry degradation and the event stays in the outbox for the next replay; it
 * never fails the command. A throw at a hook boundary (a simulated crash) still propagates.
 */
async function deliver(E) {
  if (!E.S.outbox.length) return;
  const kept = [];
  for (const ev of E.S.outbox) {
    let failed = false;
    await io.boundary(E.ctx.hooks, 'run-log-append', { event_id: ev.event_id });
    // W3-record: a switch-on GATE row carries untrusted text; eventLine escapes the line breaks JSON.stringify leaves raw.
    try { io.appendLogOnce(E.P.log, ev, auditOn(E.S) && ev.event === 'GATE' ? eventLine : undefined); } catch (e) { degrade(E.S, 'engine-log', ev, e); failed = true; }
    await io.boundary(E.ctx.hooks, 'run-state-append', { event_id: ev.event_id });
    // gate decisions stay in the engine log; SHIP_READY and MARK reach the plan's RUN-STATE
    if (ev.event !== 'GATE') try { io.appendRunStateOnce(E.P.plan, ev); } catch (e) { degrade(E.S, 'run-state', ev, e); failed = true; }
    if (failed) kept.push(ev);
    else E.S.telemetry_degraded = E.S.telemetry_degraded.filter(d => d.event_id !== ev.event_id);
  }
  E.S.outbox = kept;
  await E.commit();
}

/**
 * Security policy at init (AIS-HARNESS-4 Wave B). Without config.securityPolicy only a run whose START
 * was approved before SECURITY_POLICY_CUTOFF is admitted (security_policy_required). With policy 2:
 * the installed catalog loads and is the one the plan was approved against (catalog_unavailable),
 * every control id is in it (dag_invalid), and the approved narrative carries both the
 * `security-pairs` line of exactly the DAG's pairs and a verified §3a machine block with the same
 * pairs and catalog digest (security_pairs_mismatch), every surface path of which lies inside the Design
 * Contract (designContract of the DAG nodes, matched by reassess itself: else the first gate reassess ends in
 * a permanent REAPPROVAL; security_pairs_mismatch naming the path).
 */
async function bindSecurity(ctx, config, nodes, start, text, narrative, { correct = false } = {}) {
  if (config.securityPolicy === undefined) {
    if (!legacyApproval(start)) throw coded('security_policy_required', 'a run approved after the security policy cutoff needs config.securityPolicy 2 with catalogDigest and controlCoverage');
    return;
  }
  const sp = await securityPlan();
  const cat = sp.loadCatalog(catalogOptions(ctx, start ? config : undefined)); // preflight (no START): the installed catalog only
  if (!cat.ok) throw coded('catalog_unavailable', `${cat.code}: ${(cat.reasons ?? []).join('; ')}`);
  if (cat.digest !== config.catalogDigest) throw coded('catalog_unavailable', `config.catalogDigest ${config.catalogDigest} is not the installed catalog ${cat.digest}; re-select and re-approve`);
  const known = new Set(cat.catalog.controls.map(c => c.id));
  const unknown = config.controlCoverage.map(p => p.control).filter(c => !known.has(c));
  if (unknown.length) throw coded('dag_invalid', `config.controlCoverage names control(s) not in the catalog: ${[...new Set(unknown)].join(', ')}`);
  const ids = config.controlCoverage.map(pairKey).sort();
  const line = sp.pairsLine({ catalogDigest: config.catalogDigest, pairs: ids });
  if (!narrative.includes(line)) throw coded('security_pairs_mismatch', 'the approved narrative has no security-pairs line for exactly the DAG\'s controlCoverage and catalogDigest');
  const block = sp.parsePlanSecurityBlock(text);
  if (!block || block.catalog_digest !== config.catalogDigest || JSON.stringify(block.pairs) !== JSON.stringify(ids))
    throw coded('security_pairs_mismatch', 'the approved §3a security-plan block is missing, invalid or names other pairs than config.controlCoverage');
  // The reassess gate's own contract check over the approved surfaces alone (no changed file, no input surface).
  const res = sp.reassess({ plan: text, catalog: cat, inventory: [], changed: { contract_paths: designContract(nodes), files: [] } });
  // Fail closed: an approved block reassess cannot reassess would bind here and refuse at the first gate.
  if (!res.ok) throw coded('security_pairs_mismatch', `the approved §3a security-plan block cannot be reassessed (${res.code}): ${(res.reasons ?? []).join('; ')}`);
  const outside = res.reapproval_basis.filter(b => b.kind === 'out-of-plan-path').map(b => b.path);
  // ASTF-197: init only. Each such path is a surface the approved narrative names, so it joins a node's write set as a recorded
  // deviation; every check above and below then runs again on those write sets.
  if (outside.length && correct) {
    const corrections = surfaceCorrections(outside, block, config, nodes);
    const widened = nodes.map(n => ({ ...n, writes: [...n.writes, ...(corrections.find(c => c.node === n.id)?.paths ?? [])] }));
    await bindSecurity(ctx, config, widened, start, text, narrative);
    return corrections;
  }
  if (outside.length) throw coded('security_pairs_mismatch', `the approved §3a surface path(s) ${outside.join(', ')} lie outside every node's writes (the Design Contract); re-plan and re-approve`);
  if (block.policy === 3) await bindObligations(sp, cat, block, nodes, ctx.repoRoot, config);
  return [];
}

/**
 * ASTF-197: which node writes each approved §3a surface path that no node writes: an implementation node (BUILD with no redSpecs,
 * so a spec-writing node never gets the code it must see fail, whenever the DAG has such a node) that covers the surface's boundary or follows the node that does, the one
 * writing closest to the path, else the first in DAG order. recordDeviation judges the path itself (protected, directory, owned).
 */
function surfaceCorrections(paths, block, config, nodes) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const follows = (n, ids, seen) => { if (!seen.has(n.id)) seen.set(n.id, ids.has(n.id) || (n.deps ?? []).some(d => follows(byId.get(d), ids, seen))); return seen.get(n.id); };
  const near = (n, path) => Math.max(0, ...n.writes.map(w => { const a = w.split('/'), b = path.split('/'); let i = 0; while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++; return i; }));
  const out = [];
  for (const path of paths) {
    const boundaries = block.surfaces.filter(s => s.path.replace(/^(\.\/)+/, '') === path).map(s => s.boundary_id);
    const covering = new Set((config.controlCoverage ?? []).filter(p => boundaries.includes(p.boundary)).map(p => p.node));
    const builds = nodes.filter(n => !n.redSpecs?.length && (n.phase ?? 'BUILD') === 'BUILD'), seen = new Map();
    const linked = builds.filter(n => follows(n, covering, seen));
    const coding = nodes.filter(n => (n.phase ?? 'BUILD') === 'BUILD');
    const pool = linked.length ? linked : builds.length ? builds : coding.length ? coding : nodes;
    const node = pool.reduce((best, n) => (near(n, path) > near(best, path) ? n : best)).id;
    const c = out.find(x => x.node === node) ?? out[out.push({ node, paths: [], boundaries: [] }) - 1];
    c.paths.push(path);
    c.boundaries.push(...boundaries.filter(b => !c.boundaries.includes(b)));
  }
  return out;
}

/**
 * ASTF-197 (BRD 6.2, 7.1-7.3): record init's technical corrections as ASTF-133 deviations bound to the approved objective, in the
 * commit that creates the state. The plan, START, the DAG bytes and their digests are untouched. A path a deviation may never name
 * refuses the whole init, nothing written.
 */
function recordCorrections(E, corrections, objective) {
  for (const c of corrections) {
    const out = recordDeviation(E, { ...c, objective, authorized_by: 'factory:init' }, { binding: [], candidate: null, statement: true });
    if (!out.ok) throw coded(c.paths.length ? 'security_pairs_mismatch' : out.code, `the init correction ${c.id}${c.paths.length ? ` (${c.paths.join(', ')}, outside every node's writes)` : ''} cannot be recorded (${out.code}): ${out.reasons.join('; ')}`);
  }
}
/** The deviation of one surfaceCorrections entry. */
const surfaceDeviation = ({ node, paths, boundaries }) => ({ id: `init-${node}`.slice(0, 51) + '-' + sha(paths.join('\n')).slice(-12), node, paths,
  reason: `${paths.join(', ')}: approved §3a surface(s) of ${boundaries.join(', ')} that no node of the approved DAG writes; added to node ${node} at init so the approved plan can run` });

const LOCKFILES = [['package-lock.json', 'npm', ['ci']], ['npm-shrinkwrap.json', 'npm', ['ci']], ['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile']], ['yarn.lock', 'yarn', ['install', '--frozen-lockfile']]];
/** ASTF-197: the setup steps of a fresh checkout of the base (what RED prepares), from the lockfile committed there. */
export function lockfileSetup(repoRoot, base) {
  const found = LOCKFILES.find(([file]) => hasFileAt(repoRoot, file, base));
  return found ? [{ cmd: found[1], args: found[2] }] : [];
}

/** ASTF-165: every mandatory check has a source, or a formatted runner an added verification can use (preflight and init). */
function requireCheckSources(config) {
  if (config.securityPolicy === 2 && !['sca', 'secrets', 'sast'].every(c => config.securityChecks?.[c])
    && !Object.values(config.testCommands ?? {}).some(e => e.format))
    throw coded('dag_invalid', 'config.securityChecks leaves a mandatory check open and no formatted config.testCommands runner could report an added verification: name all of sca, secrets and sast, or add a formatted runner');
}

/** File-shaped DAG writes (a basename with an extension): the plan-time paths the surface inventory checks, path-only (L4: lines, extensionless and directory writes are checked at reassess, within its limits). */
const writtenFiles = (nodes) => [...new Set(nodes.flatMap(n => n.writes ?? []).filter(w => /.\.[A-Za-z0-9]+$/.test(w.split('/').pop())))].sort();

/**
 * Block format 3 (F12a) at init and preflight: the full surface x control obligation matrix must be complete
 * (security-plan.mjs obligationMatrix: every cell exactly one disposition, every dropped pair a cited, catalog-gated
 * fact; its refusal code is thrown as is), and every file-shaped DAG write whose path alone raises a surface-introducing
 * signal (test-named or not: no filename exemption) must be a listed surface (surface_inventory_incomplete). Line-based
 * signals and extensionless or directory writes are checked at reassess, within its limits (known limitation L4). Format 2 blocks are
 * not checked here (unchanged).
 */
async function bindObligations(sp, cat, block, nodes, root, config) {
  const m = sp.obligationMatrix(cat, block);
  if (!m.ok) throw coded(m.code, `the approved §3a obligation matrix does not verify: ${(m.reasons ?? []).join('; ')}`);
  const gaps = sp.inventoryGaps({ files: writtenFiles(nodes), surfacePaths: block.surfaces.map(s => s.path), notSurfaces: (config.notSurfaces ?? []).map(c => c.signal_id) });
  if (gaps.length) throw coded('surface_inventory_incomplete', `DAG-written path(s) raise a surface signal but no §3a surface lists them, and config.notSurfaces does not claim with evidence that they are no boundary: ${gaps.map(g => `${g.path} (${g.kinds.join(', ')})`).join('; ')}`);
  // B3: plan time checks the repository tree; a cited file one of the nodes will write is deferred to gate review.
  const cited = sp.verifyCitations(block, { root, pending: [...new Set(nodes.flatMap(n => n.writes ?? []))] });
  if (!cited.ok) throw coded(cited.code, `a §3a surface-fact citation does not verify: ${(cited.reasons ?? []).join('; ')}`);
}

/**
 * PR-3 (P6): the stage policy and plan feasibility of a config.stagePolicy run, run by BOTH preflight and init (so an
 * unpreflighted infeasible plan is refused at init). Null for every other run (frozen semantics). The policy is the
 * approved narrative's stage-policy-v1 line only.
 */
async function bindStage(ctx, config, nodes, narrative, text) {
  if (!stageOn(config)) return null;
  const policy = parseStagePolicy(narrative, { ticket: ctx.ticket });
  const sp = config.securityPolicy === 2 ? await securityPlan() : null;
  const f = feasibility({ policy, config, nodes, ticket: ctx.ticket, repoRoot: ctx.repoRoot, sp, block: sp ? sp.parsePlanSecurityBlock(text) : null, env: ctx.env });
  return { policy, ...f };
}

/**
 * F12a plan-time preflight: the checks `init` runs on the plan and DAG (validateEngineDag, bindSecurity, and for a
 * format-3 block the obligation matrix and inventory completeness), callable BEFORE approval: no lock, no state, no
 * START and no write. It also refuses a node that reads what a transitive dependent writes (dag_read_write_dependency,
 * STAB-410 F-9), a check init never runs. A DAG without config.securityPolicy is refused (security_policy_required: no START approves it).
 * ASTF-135: a RED-capable DAG whose run follows its base (config.succession declared, or supplied by init) and declares no
 * config.redEnvironment is refused (red_environment_required; init applies the same rule only to a START after RECOVERY_DEFAULTS_CUTOFF,
 * so an approved plan is never re-approved for it); otherwise base_drift_recovery reports what init will supply, from the same local
 * checks (a base branch the remote lacks is found only by init's pin read, which records it as a skip).
 * ctx: { repoRoot, ticket, dagFile, planFile?, catalogFile? }. Returns the obligation matrix, or throws a coded refusal.
 */
export async function preflight(ctx) {
  if (!SAFE_ID.test(ctx?.ticket ?? '') || typeof ctx.repoRoot !== 'string') throw coded('bad_context', 'repoRoot and a safe ticket required');
  const planFile = ctx.planFile ?? join(ctx.repoRoot, '.specs', 'plans', ctx.ticket + '.md');
  let text, doc;
  try { text = readFileSync(planFile, 'utf8'); } catch { throw coded('plan_invalid', `plan ${planFile} unreadable`); }
  try { doc = JSON.parse(readFileSync(ctx.dagFile, 'utf8')); } catch { throw coded('dag_invalid', 'dagFile unreadable or not JSON'); }
  const dag = validateEngineDag(doc, { ticket: ctx.ticket });
  // STAB-410 F-9 (plan time only, never init): a node must not read what a transitive dependent writes.
  const rw = dagReadWriteConflicts(dag.nodes);
  if (rw.length) throw coded('dag_read_write_dependency', `node ${rw[0].reader} reads ${rw[0].read}, which its dependent node ${rw[0].writer} writes (${rw[0].write}): the write would make the finished reader stale; reorder the nodes or move the read${rw.length > 1 ? ` (${rw.length} such pairs: ${rw.map((c) => `${c.reader}<-${c.writer}`).join(', ')})` : ''}`);
  const b = text.indexOf(BEGIN), e = text.indexOf(END);
  const narrative = b >= 0 && e > b ? text.slice(0, b) + text.slice(e) : text;
  await bindSecurity(ctx, dag.config, dag.nodes, null, text, narrative);
  const sp = await securityPlan();
  const block = sp.parsePlanSecurityBlock(text);
  const m = sp.obligationMatrix(sp.loadCatalog(catalogOptions(ctx)), block);
  if (!m.ok) throw coded(m.code, `the §3a obligation matrix does not verify: ${(m.reasons ?? []).join('; ')}`);
  const stage = await bindStage(ctx, dag.config, dag.nodes, narrative, text);
  requireCheckSources(dag.config); // after the stage rules, as init orders them
  const wa = widthAdvisory(dag.config, dag.nodes); // Phase 0 G2: advisory only, never a refusal
  // ASTF-135 (BRD 6.6, 15.4): a NEW plan whose run follows its base (succession declared, or supplied by init) and can run RED declares
  // how a checkout of its base is prepared for RED (the one predicate, lib/red-environment.mjs); init applies it only to a START after
  // RECOVERY_DEFAULTS_CUTOFF (an already-approved plan is never re-approved for it)
  const placement = initPlacement(ctx);
  if (redEnvironmentMissing(doc.config, doc.nodes, { placement })) throw coded('red_environment_required', REDENV_ADVICE);
  const recovery = defaultRecovery(ctx.repoRoot, doc, placement); // ASTF-135: what init will supply (the same decision init makes)
  return { ok: true, code: 'preflight_ok', writes: 'none', ...(wa ? { width_advisory: wa } : {}),
    base_drift_recovery: recovery.skipped ? { available: false, skipped: recovery.skipped } : { available: true, supplied: recovery.applied }, block_format: block.policy, effective_pairs: block.pairs.length,
    dropped_pairs: (block.na_pairs ?? []).length, counts: m.counts, matrix_digest: m.matrix_digest, matrix: m.matrix,
    ...(stage ? { stage: { policy_digest: stage.policy.policy_digest, merge_stage: stage.policy.merge_stage, stages: stage.policy.stages,
      obligations: stage.policy.deferred.map(d => d.row),
      deferrals: stage.policy.deferred.map(d => ({ row: d.row, deferred_stage: d.stage, trigger: d.trigger ?? null, tracker_ref: d.tracker_ref ?? null })),
      artifacts: stage.policy.artifacts, signal_prescan: stage.signal_prescan } } : {}) };
}

/** This engine's digest, registered when it loaded; a tree that was unreadable then refuses the pin (never pins unchecked). */
const ownDigestStrict = () => { try { return ownDigest(import.meta.url); } catch (e) { throw coded('runtime_source_changed', `this engine's files could not be read when it loaded (${e.message}); nothing was recorded, run init again`); } };

/**
 * S-27-min: the policy version a new run is pinned to (this engine's, or the injected ctx.policy of a
 * test simulating another engine) and the commit of the skill checkout this module runs from.
 */
function newRunPolicy(ctx, active = false, obligations = false, pinned = false, identity = false, durable = false, early = false, twins = {}) {
  // Merge of PR-2 and PR-3: the two later twin flags are NAMED options, never positional booleans, so they cannot be swapped.
  if (twins === null || typeof twins !== 'object' || Object.keys(twins).some(k => !['stage', 'hostClaims', 'succession'].includes(k)))
    throw coded('bad_context', 'newRunPolicy: the stage, host-claim and succession twins are named options { stage, hostClaims, succession }');
  const { stage = false, hostClaims = false, succession = false } = twins;
  const engine = ctx.policy ?? { current: ENGINE_POLICY_VERSION, semantics: POLICY_SEMANTICS };
  // F12a: a format-3 security block pins version 3 (4 with test kinds); an engine whose semantics lack it refuses here.
  const version = obligations ? recordedVersion({ testKinds: active, obligations }) : active ? TEST_KINDS_POLICY_VERSION : engine.current;
  // S-12: a pinned base adds its flag to the version of the other flags (engine-policy.mjs PINNED_BASE_VERSION_OF)
  const pinnedOrNot = pinned ? pinnedVersion(version) : version;
  // S-28a: repoIdentity adds its flag to the pinned version (engine-policy.mjs REPO_IDENTITY_VERSION_OF)
  const flagged = identity ? repoIdentityVersion(pinnedOrNot) : pinnedOrNot;
  // S1 (M1): a durable run records the durable row of its other flags (13-24); an engine without one cannot start it
  const recorded = durable ? durableVersion(flagged, engine.semantics) : flagged;
  if (recorded === null) throw coded('policy_version_unsupported', `no durable-run policy version for policy_version ${flagged}`);
  // PR-3: config.stagePolicy records the stage twin (engine-policy.mjs STAGE_OBLIGATIONS_OFFSET), BEFORE the early-checks twin
  const staged = stage ? stageVersion(recorded, engine.semantics) : recorded;
  if (staged === null) throw coded('policy_version_unsupported', `no stage-obligation policy version for policy_version ${recorded}`);
  // S5: config.earlyChecks records the early-checks twin (engine-policy.mjs EARLY_CHECKS_OFFSET); an engine without one cannot start it
  const final = early ? earlyChecksVersion(staged, engine.semantics) : staged;
  if (final === null) throw coded('policy_version_unsupported', `no early-checks policy version for policy_version ${staged}`);
  // PR-2: config.hostClaimRequired records the host-claim twin (engine-policy.mjs HOST_CLAIM_OFFSET), AFTER stage and early checks
  const claimed = hostClaims ? hostClaimVersion(final, engine.semantics) : final;
  if (claimed === null) throw coded('policy_version_unsupported', `no host-claim policy version for policy_version ${final}`);
  // PR-4b: config.succession records the succession twin (engine-policy.mjs SUCCESSION_OFFSET), LAST (the outermost offset)
  const succeeded = succession ? successionVersion(claimed, engine.semantics) : claimed;
  if (succeeded === null) throw coded('policy_version_unsupported', `no succession policy version for policy_version ${claimed} (config.succession needs a pinned, durable run without repoIdentity)`);
  // ASTF-131: a pinned copy names its commit in its provenance file (git cannot, inside the copy); a checkout by its HEAD
  const commit = commitOf(dirname(fileURLToPath(import.meta.url)), skillCommit);
  // ASTF-131: every later command of this run is served by this exact copy of the skill (engine-runtime.mjs)
  return { policy_version: runPolicy({ policy_version: succeeded }, engine).version, skill_commit: commit,
    // ASTF-131: only an init through the CLI (main) pins; an in-process library init is unpinned, as every run before
    ...(ctx.pinRuntime === true ? { runtime: { digest: pinRuntime(ctx.repoRoot, skillDirOf(import.meta.url), commit, ownDigestStrict()).digest } } : {}) };
}

/**
 * S-01b2 P5r activation (design rev 5 section 5, rev 6 INIT rows): null for an inactive run (no plan carrier, no committed
 * declaration, no config.testKinds: nothing is bound and policy_version stays as before), else the bound S.test_kinds.
 * Refusals: test_kinds_policy_required, plan_tags_missing, test_kinds_needs_security_policy, requiredFor's first code,
 * declaration_invalid/base_invalid, test_kinds_runner_missing, multi_entry_unsupported_v0 (V0: kind evidence from exactly
 * ONE runner entry) and runner_unsupported (P4r readEntry: an unsupported runner is reported, never bypassed; commands
 * without `evidence` are untouched and still run in the proof). Without config.testKinds an unresolvable base is "no declaration".
 */
async function bindTestKinds(ctx, config, text, pinned = null) {
  const tk = await import('./test-kinds.mjs'); // the opt-in probe only: an inactive run never loads the evidence modules
  let declaration = null, baseSha = null;
  // S-12: a pinned run reads the declaration at its pinned merge base, through the base-read module
  try { ({ declaration, baseSha } = pinned ? onBase(pinned, () => tk.readDeclaration(ctx.repoRoot, baseRef(pinned))) : tk.readDeclaration(ctx.repoRoot, config.base ?? 'HEAD')); }
  catch (e) { if (config.testKinds !== undefined || !['base_invalid', 'repo_unavailable'].includes(e.code)) throw coded(e.code ?? 'declaration_invalid', e.message); }
  const opted = tk.optIn({ planText: text, declaration });
  if (config.testKinds === undefined) { if (opted) throw coded('test_kinds_policy_required', 'the plan or the base declaration opts in to test kinds, but the DAG has no config.testKinds'); return null; }
  if (!opted) throw coded('plan_tags_missing', 'config.testKinds needs a plan test-triggers line or a committed .ship-ticket/test-triggers.json');
  if (config.securityPolicy !== 2) throw coded('test_kinds_needs_security_policy', 'config.testKinds needs config.securityPolicy 2');
  const M = await testKindsModules(), req = M.tk.requiredFor({ planText: text, declaration, baseSha });
  if (req.status !== 'required') throw coded(req.errors[0] ?? 'test_kinds_error', `test kinds requirement refused: ${req.errors.join(', ')}`);
  const entries = evidenceEntries(config);
  if (!entries.length) throw coded('test_kinds_runner_missing', 'config.testKinds needs one config.testCommands entry with evidence');
  if (entries.length > 1) throw coded('multi_entry_unsupported_v0', `kind evidence comes from exactly one runner entry in V0, not ${entries.map(([n]) => n).join(', ')}`);
  try { M.io.readEntry(flatEntry(...entries[0])); } catch (e) { throw coded(M.io.codeOf(e, 'test_kinds_error'), `config.testCommands.${entries[0][0]} is not a supported evidence runner (V0: ${M.io.RUNNER.cmd} ${M.io.RUNNER.args.join(' ')} [{files}])`); }
  const line = text.slice(0, text.indexOf(BEGIN)).split(/\r?\n/).map(l => l.trimStart()).find(l => /^(?:risk_floor:[ \t]*)?risk-floor:/.test(l));
  const rec = M.rf.parseRecordedLine(line); // requiredFor already validated exactly one strict line
  return { base_sha: baseSha, policy: 1, entry: entries[0][0], bound: { tags: req.tags, items: req.items, kinds: req.provenance, protected: [] }, declaration,
    floor: { line, claimed: rec.claimed, ai: rec.ai }, tests: { globs: declaration?.tests?.globs ?? [] }, records: {}, refused: null, freeze_evidence: null };
}

/** Create the state ledger after verifying the approved narrative, the DAG binding and the pinned exclusions. */
export async function init(ctx) {
  const placement = initPlacement(ctx);
  // S1 (Codex 3): every init of a ticket, in either placement and from any worktree, reserves its placement under ONE
  // common lock (the durable run directory's lock, which a durable init also runs under), so a legacy and a durable init
  // can never both publish. A legacy init takes it in addition to its own per-worktree lock.
  const reserve = placement === 'legacy' ? await io.acquireLock({ ...ctx, lockFile: durablePaths(ctx.repoRoot, ctx.ticket).lock }) : null;
  try { return await initLocked(ctx, placement); } finally { await reserve?.release(); }
}

/** The placement conflict of a new run of `ticket` (a state in the other placement, in ANY worktree), or null. */
function placementConflict(ctx, placement) {
  if (placement === 'legacy') { const D = durablePaths(ctx.repoRoot, ctx.ticket); return existsSync(D.state) ? D.state : null; }
  return legacyStatesAnywhere(ctx.repoRoot, ctx.ticket)[0] ?? null;
}

async function initLocked(ctx, placement) {
  return locked(ctx, async (E) => {
    if (existsSync(E.P.state)) throw coded('state_exists', `${E.P.state} already exists`);
    const conflict = () => {
      const other = placementConflict(ctx, E.P.placement);
      if (other) throw coded('state_exists', `engine state of ${ctx.ticket} already exists at ${other} (another placement or worktree); finish or archive that run (run-engine.mjs archive --retire true from its worktree) before starting a new one`);
    };
    conflict();
    const { text, digest, events, start } = approvedPlan(ctx, E.P);
    let raw;
    try { raw = readFileSync(ctx.dagFile); } catch { throw coded('dag_invalid', 'dagFile unreadable'); }
    let doc;
    try { doc = JSON.parse(raw); } catch { throw coded('dag_invalid', 'DAG is not JSON'); }
    validateEngineDag(doc, { ticket: ctx.ticket }); // the approved DAG as written
    // ASTF-181: the durable placement is the default; its off twin is no longer issued for a plan approved after the cutoff
    if (E.P.placement === 'legacy' && !durableHatchLegacy(start)) // the selected placement decides, so a DAG read twice cannot slip past
      throw coded('durable_hatch_retired', 'the per-worktree placement (config.durableRun false, SHIP_TICKET_PLACEMENT=legacy) is not issued for a new run: remove it and init the run in the durable placement (an existing legacy run keeps loading)');
    // ASTF-135 (D2) / ASTF-197: preflight refuses a RED-capable plan that follows its base with no declared RED environment. Once such a
    // plan is approved, init supplies the environment in the effective config (the lockfile's frozen install, else none), so base
    // following, RCA, RED and every other check stay. A setup that does not suffice makes RED refuse, never pass. Recorded below.
    let unprepared = redEnvironmentMissing(doc.config, doc.nodes, { placement: E.P.placement }) && !recoveryDefaultsLegacy(start)
      ? { setup: [] } : null; // its steps are read from the pinned base below
    if (unprepared) doc = { ...doc, config: { ...doc.config, redEnvironment: unprepared } };
    // ASTF-135: routine base-drift recovery by default. The effective config (the approved one plus what factoryDefaults supplies) is
    // what every later step and S.config read, so the policy version and the state agree; the DAG bytes, the plan and START are untouched.
    let defaults = defaultRecovery(ctx.repoRoot, doc, E.P.placement);
    // D1: a SUPPLIED pin's refusal is a recorded skip (the run starts as approved, without recovery), never a stop, except an
    // unreadable remote, which is thrown and retried (suppliedPin). A declared pin is read below, as it always was.
    const supply = () => {
      if (!defaults.applied.includes('pinnedBase')) return null;
      const tried = suppliedPin(ctx.repoRoot, defaults.config);
      if (tried.skip) defaults = { config: doc.config, applied: [], skipped: tried.skip };
      return tried.pin ?? null;
    };
    // F2: a plan approved before recovery was the default is ADMITTED exactly as it was before (the DAG as written, its own base: every
    // refusal it had, and no new one); what init supplies is applied only after admission. A later approval is admitted on the
    // effective config and the pinned base it will run on.
    const asWritten = recoveryDefaultsLegacy(start);
    let supplied = asWritten ? null : supply();
    let dag = validateEngineDag({ ...doc, config: asWritten ? doc.config : defaults.config }, { ticket: ctx.ticket }); // the admitted config
    const dagDigest = sha(raw);
    const narrative = text.slice(0, text.indexOf(BEGIN)) + text.slice(text.indexOf(END));
    const corrections = (await bindSecurity(ctx, dag.config, dag.nodes, start, text, narrative, { correct: true }) ?? []).map(surfaceDeviation);
    const anchor = (dag.nodes.find(n => n.redSpecs?.length) ?? dag.nodes[0]).id;
    const kept = dag.config.securityPolicy === 2 ? storedCatalog(ctx.repoRoot, ctx.ticket, dag.config.catalogDigest) : null;
    if (kept && (await securityPlan()).loadCatalog(catalogOptions(ctx)).digest !== dag.config.catalogDigest) corrections.push({ id: 'init-approved-catalog', node: anchor, paths: [],
      reason: `the installed control catalog changed after approval: this run reads the approved catalog ${dag.config.catalogDigest}, so its security obligations are exactly the approved ones` });
    const stage = await bindStage(ctx, dag.config, dag.nodes, narrative, text);
    const obligations = dag.config.securityPolicy === 2 && (await securityPlan()).parsePlanSecurityBlock(text)?.policy === 3;
    // S-28a: trust on first use from ONE snapshot of the remote's URLs (engine-identity.mjs bindIdentity): remote_ambiguous, or
    // identity_unbound when it names no repository on github.com (nothing written); the pin is then read by that snapshot only
    const idBound = repoIdentityOn(dag) ? bindIdentity(ctx.repoRoot, dag.config.pinnedBase.remote) : null;
    if (idBound && !idBound.ok) throw coded(idBound.code, idBound.reasons.join('; '));
    let pin = supplied ?? (pinnedBaseOn(dag) ? pinBaseRecord(ctx.repoRoot, dag.config, idBound?.record) : null); // before the declaration read: it reads at the base
    const testKinds = await bindTestKinds(ctx, dag.config, text, pin ? { base: pin.base, config: dag.config } : null);
    // F2: an earlier approval, admitted as written: only now is what init supplies applied (a supplied pin read now, its skip recorded)
    if (asWritten && defaults.applied.length) {
      supplied = supply();
      // the one base-reading admission (the test-kinds declaration) must read the same at the pin as it did at admission: else the run
      // would go on under a requirement it was never admitted with (or without one it was refused for), so it stays unpinned
      const { DECLARATION_PATH } = supplied ? await import('./test-kinds.mjs') : {};
      const admittedAt = namedBase(dag.config) ?? 'HEAD'; // where bindTestKinds read it above (unpinned)
      if (supplied && !sameFileAt(ctx.repoRoot, DECLARATION_PATH, admittedAt, supplied.base.merge_base)) {
        defaults = { config: doc.config, applied: [], skipped: { code: 'declaration_differs_at_pin', reason: `${DECLARATION_PATH} at the pinned base ${supplied.base.merge_base} is not the one at ${admittedAt}, which admitted this approval` } };
        supplied = null;
      }
      if (defaults.skipped === null) { dag = validateEngineDag({ ...doc, config: defaults.config }, { ticket: ctx.ticket }); pin = supplied ?? pin; }
    }
    if (unprepared) { // the commit RED prepares: the pinned merge base, else the named base when the pin was skipped
      unprepared = { setup: lockfileSetup(ctx.repoRoot, pin?.base.merge_base ?? namedBase(dag.config) ?? 'HEAD') };
      dag = { ...dag, config: { ...dag.config, redEnvironment: unprepared } };
      corrections.push({ id: 'init-red-environment', node: anchor, paths: [],
        reason: `the approved DAG declares no config.redEnvironment: init prepares RED's base checkout with ${unprepared.setup.length ? unprepared.setup.map(s => [s.cmd, ...s.args].join(' ')).join('; ') : 'no setup step (no lockfile)'}` });
    }
    // ASTF-139 (BRD 5.7): the planning debate a plan owes is verified HERE, whatever the entry point: the same start-check debate verification
    const debate = debateEvidence(text, start, { repo: ctx.repoRoot });
    if (debate.errors.length) throw coded(debate.errors[0].code, debate.errors.map((e) => e.message).join('; '));
    const classification = bindClassification(text.slice(0, text.indexOf(BEGIN)), debate.attested); // every run, not only test-kinds runs
    // the debate a plan owes also follows what the validated DAG already shows (risk labels, a high node, bound control pairs): a plan that
    // records low but is sensitive, or has no readable record, cannot start implementation without verified evidence (BRD 5.7)
    const facts = { config: dag.config, nodes: Object.fromEntries(dag.nodes.map((n) => [n.id, n])) };
    if (classObligations(classification, facts).debate && !debate.attested) throw coded('planning_debate_missing', 'this plan owes a planning debate (BRD 5.7: no explicit low + STANDARD classification, or a sensitive DAG) and has no verified evidence');
    const binding = dagBinding(text, events, ctx.runId, dagDigest); // the one binding check (the supervisor's pre-init read uses it too)
    if (!binding) throw coded('dag_unbound', 'the DAG digest is neither in the approved plan nor in exactly one DAG_BOUND of this run');
    // ASTF-165: a check the plan names no source for is added as a spec during the run, which only a formatted runner can report. A
    // project whose runner has no supported format names a command for each check instead (with no command at all nothing ships).
    requireCheckSources(dag.config);
    E.S = { schema: STATE_SCHEMA, ticket: ctx.ticket, run_id: ctx.runId, plan_digest: digest, dag_digest: dagDigest, binding,
      ...(classification ? { classification } : {}),
      authority_model: 2, // ASTF-133: authorized_by is a classed declaration (engine-authority.mjs authorizes)
      adversarial: 1, // ASTF-166: the original review examines the built behaviour; ship-ready requires the record
      quality_rows: 1, // ASTF-167: the original review carries the UNIVERSAL, AI-FM, TEST and DOC rows (engine-quality.mjs)
      ...(dag.config.securityPolicy === 2 ? { security_checks: 1, security_applicability: 1 } : {}), // ASTF-165: mandatory checks need a verified source
      // ASTF-126 (BRD 9.5, 11.1): every NEW run proves natively before its first review. The default is applied here, never written
      // into the approved DAG (its bytes and digest are unchanged); a run recorded without it keeps its own semantics on resume.
      dag_file: resolve(ctx.dagFile), created_at: new Date().toISOString(), seq: 0, config: { ...dag.config, earlyChecks: { version: 1 } },
      pinned_exclusions: [...dag.config.candidateExclusions], risk_labels: [...new Set([...dag.config.riskLabels, ...dag.nodes.flatMap(n => n.risk)])],
      nodes: Object.fromEntries(dag.nodes.map(n => [n.id, { ...n, state: 'pending', attempts: 0, retries: 0, fps: null }])),
      attempts: [], events: [], judgments: [], outbox: [], usage: [], freeze: null, review_chain: [], repairs: [], builders: [],
      rounds: { review_repairs: {} }, confirmation: null, gates: { red: {} }, locks: {}, telemetry_degraded: [],
      ...(dag.nodes.some(n => n.unit !== undefined) ? { unit_checks: Object.fromEntries([...new Set(dag.nodes.map(n => n.unit).filter(u => u !== undefined))]
        .map(u => [u, { evidence: null, stale: false, invalidations: 0, causes: [] }])) } : {}),
      ...(dag.config.unitReview === true ? { unit_reviews: Object.fromEntries([...new Set(dag.nodes.map(n => n.unit).filter(u => u !== undefined))]
        .map(u => [u, { chain: [] }])) } : {}),
      ...newRunPolicy(ctx, testKinds !== null, obligations, pin !== null, repoIdentityOn(dag), E.P.placement === 'durable', true,
        { stage: stage !== null, hostClaims: hostClaimRequiredOn(dag), succession: successionOn(dag) }), ...(testKinds ? { test_kinds: testKinds } : {}),
      ...(E.P.placement === 'durable' ? { durable: { version: 1, worktree: worktreeTop(ctx.repoRoot) } } : {}), ...(stage ? { stage: initialStage(stage.policy) } : {}),
      ...(successionOn(dag) ? { succession: { g: 0, generations: [], head: headOid(ctx.repoRoot) } } : {}) }; // PR-4b
    // ASTF-135: what init supplied (or why it supplied nothing): the record a parked drift names. A legacy (per-worktree) run, the
    // frozen-byte escape hatch, records nothing: it stays byte for byte the run it was before
    if (E.P.placement === 'durable') note(E.S, 'FACTORY_DEFAULTS', defaults.skipped ? { applied: [], skipped: defaults.skipped } : { applied: defaults.applied, skipped: null });
    if (pin) {
      note(E.S, 'BASE_PINNED', { ...pin.base });
      E.S.base = { ...pin.base, pinned_at_seq: E.S.seq };
      if (repoIdentityOn(dag)) note(E.S, 'IDENTITY_BOUND', { remote: pin.base.remote, identity: pin.base.identity });
      if (pin.local !== undefined && pin.local !== pin.base.merge_base)
        note(E.S, 'BASE_LOCAL_DIVERGED', { advisory: true, ref: dag.config.base, expected: pin.base.merge_base, observed: pin.local });
    }
    // ASTF-208: an owner's route handover recorded before this run existed; the approved DAG's bytes and digest are unchanged
    const rerouted = ctx.modelMap === undefined ? null : reroute(E.S.config, ctx.modelMap);
    if (rerouted) { E.S.config.modelMap = rerouted.model_map; note(E.S, 'MODEL_ROUTES', { reason: 'owner route handover before init', ...rerouted }); }
    recordCorrections(E, corrections, digest);
    E.observe(); // no attempt exists yet: every authority line present at init is trusted
    conflict(); // S1 (Codex 3): revalidated under the reservation lock right before publication
    await E.commit();
    return { state_file: E.P.state, run_id: ctx.runId, plan_digest: digest, dag_digest: dagDigest, binding };
  }, { load: false, prefer: placement });
}

/**
 * PR-4b (S3-min, P4): record a successor generation in-run (engine-succession.mjs; config.succession runs only). `input` is
 * the record { kind: base|correction|mode, reason, paths?, rca? }. `mode` 'plan' returns the transition the work tree asks for
 * (nothing written); 'prepare' records the transition and retains the current HEAD before a rebase. A refusal is a
 * gate-shaped result (exit 2) and installs no generation. `ctx.beforeSuccessionCommit` (in-process tests only, never the
 * CLI) runs on the built successor just before its commit.
 */
export async function succeed(ctx) {
  const { input, mode, beforeSuccessionCommit, ...rest } = ctx;
  try {
    return await locked(rest, async (E) => {
      const out = await succeedGeneration(E, input ?? null, { mode: mode ?? 'commit', beforeCommit: beforeSuccessionCommit });
      if (out.ok && out.code === 'generation_recorded') await deliver(E);
      return { gate: 'succession', ...out, ...(out.ok && out.code === 'generation_recorded' ? { status: view(E) } : {}) };
    });
  } catch (e) {
    if (!GATE_REFUSALS.has(e.code) && !['base_delta_unavailable', 'not_a_repo'].includes(e.code)) throw e;
    return { gate: 'succession', ...gateNo(e.code, [e.message], { judgment_point: e.code !== 'lock_held' }) };
  }
}

/** Read-only STATUS (freeze drift is reported, nothing is written). */
export async function status(ctx) {
  const E = open(ctx);
  E.load();
  reconcileReviews(E); // in memory only: status writes nothing
  const out = view(E, drift(E, { mutate: false }));
  if (testKindsOn(E)) out.test_kinds = await testKindsStatus(E);
  if (E.S.base) out.base = baseStatus(E); // S-12: advisory only (never a judgment), and only for a pinned run
  if (E.S.stage) out.stage = { merge_stage: E.S.stage.merge_stage, obligations: E.S.stage.obligations }; // PR-3: open obligations survive every resume
  if (E.S.succession) out.succession = { g: E.S.succession.g, phase: transitionPhase(E.S), ...(E.S.succession.transition ? { transition: E.S.succession.transition } : {}) }; // PR-4b
  if (E.S.deviations?.length) { out.deviations = E.S.deviations.map(deviationSummary); out.deviation_paths = deviationPaths(E.S); } // ASTF-133
  if (deviationRequests(E.S).length) out.deviation_requests = deviationRequests(E.S); // ASTF-133: what a factory deviation would add
  return out;
}



/** Reconcile attempts, the outbox, spent judgments and staleness after a crash or restart (refused when the binding drifted). */
export async function resume(ctx) {
  return locked(ctx, async (E) => {
    const unbound = verifyBinding(E);
    if (unbound.length) return view(E, unbound);
    await deliver(E);
    const live = await reconcile(E, 1000);
    const cleared = clearSpent(E.S);
    const transient = drift(E);
    unitDrift(E);
    reconcileReviews(E);
    note(E.S, 'RESUME', { outcome: transient.length || E.S.judgments.length ? 'judgment' : live ? 'waiting' : 'reconciled',
      ...(cleared.length ? { cleared_judgments: cleared } : {}) });
    await E.commit();
    return view(E, transient);
  });
}

/** Re-verify the binding, reconcile, then dispatch ready nodes and authorized repairs until done or a judgment point. */
export async function drive(ctx) {
  return locked(ctx, async (E) => {
    const transient = verifyBinding(E);
    if (transient.length) return { ...view(E, transient), outcome: 'judgment' };
    await deliver(E);
    const live = await reconcile(E, 0);
    transient.push(...drift(E));
    unitDrift(E);
    reconcileReviews(E); // idempotent: also recovers a crash between a unit re-check and its binding
    const work = Object.values(E.S.nodes).some(n => ['pending', 'stale'].includes(n.state)) || E.S.repairs.some(r => r.state === 'pending') || unitWork(E);
    if (!live && !transient.length && !E.S.judgments.length && (work || (successionOn(E.S) && E.S.repairs.some(r => r.state === 'done')))) await refreshRed(E, transient); // may replace E.S
    const S = E.S;
    if (!live && !transient.length && !S.judgments.length && work) {
      // ASTF-141: one proven provider among the run's configured ones is enough to start; each writer route is then checked on its own
      const providers = [...new Set([S.config.provider, ...Object.values(S.config.modelMap ?? {}).flat().map(e => e?.provider).filter(Boolean)])];
      if (!providers.some(p => subscribed(E, p))) transient.push(judgment('billing_unverified', null, 'subscription login not proven; refusing to risk API billing'));
      else {
        try { await dispatchNodes(E, transient, hasUnits(E.S) ? { onIdle: () => runUnitChecks(E, transient), hold: () => unitWork(E) } : {}); } finally { await E.commit(); }
        if (!bindingHeld(transient)) await runRepairs(E, transient); // a unit check drifted the binding: dispatch nothing more
        if (hasUnits(E.S)) { unitDrift(E); await runUnitChecks(E, transient); } // a repair's fingerprint refresh is never renewed evidence
        reconcileReviews(E); // a repaired unit verified again: the evidence its targeted confirmation reviews
        for (const j of drift(E, { mutate: false })) transient.push(j);
      }
    }
    await E.commit();
    const out = view(E, transient);
    const finished = Object.values(S.nodes).every(n => ['done', 'cancelled'].includes(n.state))
      && S.repairs.every(r => !['pending', 'running'].includes(r.state)) && (!out.units || Object.values(out.units).every(u => u.state === 'verified'));
    return { ...out, outcome: out.judgments.length ? 'judgment' : finished && !live ? 'done' : 'waiting' };
  });
}

/**
 * Restricted manual transition: only failed->pending and pending->cancelled, with a reason. D11: no
 * count refuses a failed->pending; `n.retries` counts the marks and infra retries (telemetry). failed->pending
 * clears the node's judgments and every spent one (engine-attempts.mjs clearSpent) and records them as
 * `cleared_judgments` [{ code, node }] on the MARK event (the reason is the recorded authorization). `resume` clears spent judgments the same way.
 */
export async function mark(ctx) {
  const extra = Object.keys(ctx ?? {}).filter(k => !CTX_KEYS.has(k) && !['node', 'transition', 'reason'].includes(k));
  if (extra.length || !Object.hasOwn(MARKS, ctx.transition ?? '') || typeof ctx.reason !== 'string' || !ctx.reason.trim())
    throw coded('mark_refused', `only failed->pending and pending->cancelled with a reason and no other fields${extra.length ? ` (got ${extra})` : ''}`);
  return locked(ctx, async (E) => {
    const S = E.S;
    const unbound = verifyBinding(E);
    if (unbound.length) throw coded(unbound[0].code, unbound.map(j => j.reason).join('; '));
    const n = S.nodes[ctx.node];
    const [from, to] = MARKS[ctx.transition];
    if (!n || n.state !== from) throw coded('mark_refused', `node ${ctx.node} is not ${from}`);
    // ASTF-216 (E5): the SUPERVISOR's re-arm (its wave id in the env) never passes an untrusted authority line observed under this lock:
    // that line is the owner's stop. The owner's own mark is unchanged (a forged line authorizes nothing; the owner may re-run the node)
    const untrusted = (S.authority?.untrusted ?? []).map(u => JSON.parse(u.line)).filter(e => !RETIRED_AUTHORITY_EVENTS.includes(e?.event));
    if (ctx.transition === 'failed->pending' && untrusted.length && process.env[SUPERVISOR_ENV])
      throw coded('authority_untrusted', `${untrusted.length} RUN-STATE authority line(s) appeared while dispatched work could run and are not trusted: the owner re-appends them before node ${ctx.node} is re-armed`);
    // ASTF-133 (BRD 7.4): cancelling never drops an owed obligation in a classed run (a deviation replaces the approach instead)
    if (to === 'cancelled' && classedRun(S) && ((n.redSpecs ?? []).length || n.unit !== undefined || (securityOn(S) && (S.config.controlCoverage ?? []).some(p => p.node === ctx.node))))
      throw coded('mark_obligation_owed', `node ${ctx.node} owes RED, unit or security evidence: a cancellation would drop it; record a deviation that replaces its approach instead`);
    let cleared = [];
    if (ctx.transition === 'failed->pending') {
      n.retries = (n.retries ?? 0) + 1;
      cleared = S.judgments.filter(j => j.node === ctx.node).map(j => ({ code: j.code, node: j.node }));
      S.judgments = S.judgments.filter(j => j.node !== ctx.node);
      cleared.push(...clearSpent(S));
      restoreCheckFailed(S, ctx.node);
    }
    n.state = to;
    const ev = { run_id: S.run_id, event: 'MARK', event_id: 'mark-' + randomUUID(), node: ctx.node, transition: ctx.transition,
      reason: ctx.reason, ...(cleared.length ? { cleared_judgments: cleared } : {}), timestamp: new Date().toISOString() };
    note(S, 'MARK', { node: ctx.node, event_id: ev.event_id, ...(cleared.length ? { cleared_judgments: cleared } : {}) });
    S.outbox.push(ev);
    await E.commit();
    await deliver(E);
    return view(E);
  });
}

/**
 * Owner acceptance of hand edits made to done nodes' files between the last drive and the review
 * freeze (TICKET-A). Re-binds the drifted done nodes' fingerprints to the work tree, and only when
 * that tree is exactly the frozen candidate: the review then saw these bytes, so the fingerprints
 * were the only stale part. It never moves the freeze, and drift(), startsFromFreeze and the
 * ship-ready conjunction are untouched. The reason is the recorded authorization (like `mark`);
 * the REBIND event carries each node's path deltas. Not offered with units (their evidence bindings
 * are not re-bound). A changed RED spec still needs `gate red`. Refusals throw (CLI exit 1).
 *
 * ASTF-173 (BRD 15.2, 18.6, 23.4) `head`: a run TAKEN OVER by the supervisor before its review keeps the hand edits its author COMMITTED
 * to done nodes' files: when every drifted path is exactly its committed bytes at `head` (HEAD, the inherited published head; nothing
 * uncommitted, nothing unexplained), those bytes are the nodes' current output: fingerprints re-bound, a REBIND event with the head,
 * no builder re-run over them. No verification is spent: the review (none ran yet), the proof and RED (a changed spec still needs
 * `gate red`) all run on the candidate that holds them. Anything else is refused, changing nothing.
 */
export async function rebind(ctx) {
  const extra = Object.keys(ctx ?? {}).filter(k => !CTX_KEYS.has(k) && k !== 'reason' && k !== 'head');
  if (extra.length || typeof ctx.reason !== 'string' || !ctx.reason.trim())
    throw coded('rebind_refused', `rebind takes --reason (non-empty) and no other fields${extra.length ? ` (got ${extra})` : ''}`);
  return locked(ctx, async (E) => {
    const S = E.S;
    const unbound = verifyBinding(E);
    if (unbound.length) throw coded(unbound[0].code, unbound.map(j => j.reason).join('; '));
    const takeover = ctx.head !== undefined;
    // a reviewed run keeps nothing by take-over: with no drift that is a no-op, and drift after the review stays the engine's
    // post_freeze_drift path (never re-bound here)
    if (takeover && (S.freeze || S.review_chain.length)) return { ...view(E), takeover: { kept: [], restored: [], reviewed: true } };
    // the same predicate as the take-over binding (wave.mjs adoptionProblem): the run's trusted START, approved before the cutoff
    if (takeover && !recoveryDefaultsLegacy(approvedPlan(ctx, E.P, S).start)) throw coded('rebind_takeover_ineligible', 'only a run approved before the recovery-defaults cutoff is taken over: its plan carries a wave line, and its hand edits are not kept by rebind --head');
    if (!takeover && !S.freeze) throw coded('rebind_no_freeze', 'no review freeze: before it a drifted node is re-run (stale), not rebound');
    if (!takeover && hasUnits(S)) throw coded('rebind_units', 'rebind does not cover runs with units (their evidence bindings are not re-bound)');
    const live = S.attempts.filter(a => LIVE.includes(a.status)).map(a => a.attempt_id);
    if (live.length) throw coded('rebind_attempts_live', `attempts still live: ${live.join(', ')}`);
    const c = baseCandidate(ctx.repoRoot, S, S.pinned_exclusions);
    if (!takeover && (!c.candidate_id || c.candidate_id !== S.freeze.candidate))
      throw coded('rebind_not_frozen_tree', `work tree is ${c.candidate_id ?? c.reason}, frozen is ${S.freeze.candidate}: revert the edit or record an owner RETRY for a new review`);
    const git = (args) => spawnSync('git', ['-C', ctx.repoRoot, ...args], { encoding: 'utf8', timeout: 60000, env: scrubbedGitEnv() });
    if (takeover) {
      const head = git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).stdout.trim();
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(String(ctx.head)) || head !== ctx.head) throw coded('rebind_takeover_head', `HEAD is ${head || 'unreadable'}, not the inherited head ${ctx.head}`);
    }
    const nodes = [];
    // take-over: a built node a hand drive already made stale (or whose re-run an earlier boot abandoned, writing nothing) is the same
    // built node; it is restored to done once its files are the committed bytes. Nothing else (a failed or never-built node) is.
    const lastOf = (id) => S.attempts.filter(a => a.node === id && a.kind === 'node').at(-1);
    const builtBefore = (id, n) => n.state === 'stale' || (n.state === 'pending' && lastOf(id)?.status === 'abandoned');
    for (const [id, n] of Object.entries(S.nodes)) {
      // a node no rule restores (failed, or pending after another outcome) whose recorded files hold other bytes now: a builder would
      // run over them, so the take-over stops naming it (never silently overwritten)
      if (takeover && n.fps && n.state !== 'done' && !builtBefore(id, n)
        && Object.entries(io.fingerprints(ctx.repoRoot, Object.keys(n.fps))).some(([q, f]) => n.fps[q] !== f))
        throw coded('rebind_takeover_unrestorable', `node ${id} is ${n.state} and its files hold bytes its builder did not write: a re-run would overwrite them; finish ${id} by hand (or revert its files), then run again`);
      if (!n.fps || !(n.state === 'done' || (takeover && builtBefore(id, n)))) continue;
      const now = io.fingerprints(ctx.repoRoot, Object.keys(n.fps));
      const paths = Object.keys(n.fps).filter(q => n.fps[q] !== now[q]).map(q => ({ path: q, from: n.fps[q] ?? null, to: now[q] ?? null }));
      if (paths.length || n.state !== 'done') nodes.push({ node: id, paths, fps: now });
    }
    if (!nodes.length && takeover) return { ...view(E), takeover: { kept: [], restored: [] } }; // nothing to keep: no event, never a refusal
    if (!nodes.length) throw coded('rebind_nothing_drifted', 'no done node has drifted input or output');
    if (hasUnits(S)) throw coded('rebind_units', 'rebind does not cover runs with units (their evidence bindings are not re-bound)');
    if (takeover) {
      const drifted = [...new Set(nodes.flatMap(n => n.paths.map(p => p.path)))];
      const st = git(['status', '--porcelain', '--untracked-files=all', '--', ...drifted]);
      if (st.status !== 0 || st.stdout.trim()) throw coded('rebind_takeover_uncommitted', `drifted done-node paths differ from the inherited head ${ctx.head} (uncommitted or unexplained bytes are never accepted): ${st.stdout.trim().split('\n').slice(0, 5).join('; ') || 'git status failed'}; commit and push them, or remove them`);
    }
    // The frozen candidate vouches only for the bytes it covers: a drifted path outside it (excluded, e.g. session-log.md) was never reviewed.
    const covered = new Set(c.paths ?? []);
    const outside = takeover ? [] : [...new Set(nodes.flatMap(n => n.paths.map(p => p.path)))].filter(p => !covered.has(p));
    if (outside.length) throw coded('rebind_uncovered', `drifted paths the frozen candidate does not cover (excluded or unchanged from the base) are never rebound: ${outside.join(', ')}; revert them`);
    const restored = nodes.filter(n => S.nodes[n.node].state !== 'done').map(n => n.node);
    const kept = nodes.filter(n => n.paths.length).map(n => n.node);
    for (const n of nodes) { S.nodes[n.node].fps = n.fps; if (takeover) S.nodes[n.node].state = 'done'; }
    if (takeover) {
      // RED of a node whose spec or RED inputs drifted is invalidated whatever its dependents (the ordinary owed path re-proves it)
      for (const [d, ev] of Object.entries(S.gates?.red ?? {})) {
        let what;
        try { what = redChanges(E, ev); } catch { what = { changed: Object.keys(ev?.spec_digests ?? {}), moved: false }; }
        if (what?.changed.length) invalidateRed(E, d, what);
      }
      // kept bytes have no recorded builder: they owe two independent reviews (the raise-only classification; no record is already two)
      if (kept.length && S.classification && S.classification.complexity === 'low') {
        const from = { complexity: S.classification.complexity, severity: S.classification.severity };
        S.classification = { ...S.classification, complexity: 'medium' };
        note(S, 'CLASSIFICATION_RAISED', { point: 'takeover-hand-edits', from, to: { complexity: 'medium', severity: from.severity }, signals: kept });
      }
    }
    const ev = { run_id: S.run_id, event: 'REBIND', event_id: 'rebind-' + randomUUID(), candidate_id: c.candidate_id ?? null, reason: ctx.reason, ...(takeover ? { takeover_head: ctx.head, ...(restored.length ? { restored } : {}) } : {}),
      nodes: nodes.map(({ node, paths }) => ({ node, paths })), timestamp: new Date().toISOString() };
    note(S, 'REBIND', { event_id: ev.event_id, nodes: nodes.map(n => n.node) });
    S.outbox.push(ev);
    await E.commit();
    await deliver(E);
    return takeover ? { ...view(E), takeover: { kept, restored } } : view(E);
  });
}

/**
 * ASTF-133: record a technical deviation inside the approved objective (engine-deviation.mjs; contract in
 * run-engine-deviation.test.mjs). An orchestrator or supervisor command like mark and rebind: canonical engine state under
 * the lock, never a RUN-STATE line. Gate-shaped result: exit 0 recorded (or the same record again), 2 refused.
 */
export async function deviate(ctx) {
  const { input, ...rest } = ctx;
  try {
    return await locked(rest, async (E) => {
      const binding = verifyBinding(E);
      const c = baseCandidate(rest.repoRoot, E.S, E.S.pinned_exclusions);
      const out = recordDeviation(E, input, { binding, candidate: c.candidate_id ?? null, fingerprints: (paths) => io.fingerprints(rest.repoRoot, paths) });
      if (out.ok && out.code === 'deviation_recorded') await E.commit();
      return { gate: 'deviation', ...out, ...(out.ok ? { status: view(E) } : {}) };
    });
  } catch (e) {
    if (!GATE_REFUSALS.has(e.code)) throw e;
    return { gate: 'deviation', ...gateNo(e.code, [e.message], { judgment_point: e.code !== 'lock_held' }) };
  }
}

/** ASTF-140: record one round of a post-START planning challenge (engine-challenge.mjs), under the ticket lock like `deviate`. */
export async function challenge(ctx) {
  const { input, ...rest } = ctx;
  try {
    return await locked(rest, async (E) => {
      const binding = verifyBinding(E);
      const c = baseCandidate(rest.repoRoot, E.S, E.S.pinned_exclusions);
      const out = recordChallenge(E, input, { binding, candidate: c.candidate_id ?? null });
      if (out.ok && out.code === 'challenge_recorded') await E.commit();
      return { gate: 'challenge', ...out };
    });
  } catch (e) {
    if (!GATE_REFUSALS.has(e.code)) throw e;
    return { gate: 'challenge', ...gateNo(e.code, [e.message], { judgment_point: e.code !== 'lock_held' }) };
  }
}

/**
 * Copy the run's durable records out of the work tree's own git dir, which `git worktree remove`
 * deletes (TICKET-A lost its state, engine log and usage ledger that way). Destination:
 * <git common dir>/ai-skills/ship-ticket/archive/<ticket>/<run-id>-<n>/ with state.json,
 * engine.jsonl, usage.jsonl (when present) and manifest.json { ticket, run_id, archived_at,
 * files: name -> sha256 }. Takes the lock but neither observes nor commits (engine state and RUN-STATE
 * observation are untouched, so the copy is the state as left behind); refuses another run's id
 * (`run_mismatch`); never overwrites an earlier archive.
 * `retire: true` (S-13a, OD-1) then moves the live state, engine log and usage into <archive>/retired/ so a new run can `init`:
 * refused while an attempt is live or unretired (`retire_live_attempts`) or when the live bytes differ from the copy
 * (`retire_mismatch`); files are renamed, never deleted, the state last (engine-adopt.mjs retireLive).
 */
export async function archive(ctx) {
  const extra = Object.keys(ctx ?? {}).filter(k => !CTX_KEYS.has(k) && k !== 'retire');
  if (extra.length || ![undefined, true].includes(ctx.retire)) throw coded('archive_refused', `archive takes only retire: true (got ${extra.length ? extra : `retire ${ctx.retire}`})`);
  return locked(ctx, async (E) => {
    if (!existsSync(E.P.state)) throw coded('no_state', `no engine state for ${ctx.ticket}; run init`);
    let runId, raw;
    try { raw = JSON.parse(readFileSync(E.P.state, 'utf8')); runId = raw.run_id; } catch { throw coded('state_unreadable', `${E.P.state} is not valid JSON`); }
    if (runId !== ctx.runId) throw coded('run_mismatch', `engine state belongs to run ${runId}, not ${ctx.runId}`);
    // ASTF-131: a plain archive copies bytes and stays open to any engine; retirement rewrites the run: its pinned copy only
    if (ctx.retire) checkRuntime(raw, import.meta.url);
    // S1 (Codex 2, m9): a durable run is archived from any worktree (its own may be gone); --retire from another worktree
    // only once the owning worktree no longer exists, and then without observing the caller's plan (not the run's).
    const foreign = foreignWorktree(raw, ctx.repoRoot);
    if (foreign && ctx.retire && existsSync(raw.durable.worktree))
      throw coded('worktree_mismatch', `engine state of ${ctx.ticket} belongs to the worktree ${raw.durable.worktree}, not ${ctx.repoRoot}; retire it from there`);
    // ASTF-173: from another worktree nothing is observed, so a state whose RUN-STATE observation is not complete (attempts beyond
    // `authority.through`) would be archived unobserved: every later line, a new run's START included, would read as one an attempt
    // could have written, and the work could never be adopted. Refused before anything is copied or written, naming what works.
    if (foreign && ctx.retire && !(isObj(raw.authority) && raw.authority.through === (raw.attempts ?? []).length))
      throw coded('retire_unobserved', `the RUN-STATE observation of ${ctx.ticket} run ${runId} is not complete and its worktree ${raw.durable.worktree} is gone, `
        + 'so retiring it from here would leave its work unadoptable; nothing was changed. Add the worktree again at that path on the run\'s branch '
        + `(git worktree prune; git worktree add ${raw.durable.worktree} <branch>) and retire from there, before any new START is appended`);
    // ASTF-173: an attempt an engine before quiescence tracking left (legacy_state) is retired once its process group is proven gone
    // ASTF-173: a legacy proof is made by the strict probe (only a definite ESRCH is gone; a test injects ctx.groupAlive)
    const legacy = ctx.retire ? legacyQuiescence(raw, ctx.groupAlive ?? groupGoneProbe) : null;
    const busy = ctx.retire ? retireRefusal(raw, legacy) : null;
    if (busy) throw coded('retire_live_attempts', busy);
    const base = join(io.commonGitDir(ctx.repoRoot), 'ai-skills', 'ship-ticket', 'archive', ctx.ticket);
    /** One archive of the live files as they are now: staged, then published (a failed copy never leaves a numbered directory). */
    const copyOut = () => {
      mkdirSync(base, { recursive: true });
      let n = readdirSync(base).filter(d => d.startsWith(ctx.runId + '-') && /^\d+$/.test(d.slice(ctx.runId.length + 1))).length + 1, dir;
      while (existsSync(dir = join(base, `${ctx.runId}-${n}`))) n++;
      // the ticket lock excludes a concurrent archive
      const stage = join(base, `.staging-${ctx.runId}-${n}-${randomUUID()}`);
      mkdirSync(stage);
      const files = {};
      try {
        for (const [name, src] of [['state.json', E.P.state], ['engine.jsonl', E.P.log], ['usage.jsonl', E.P.usage]]) {
          if (!existsSync(src)) continue;
          copyFileSync(src, join(stage, name));
          files[name] = sha(readFileSync(join(stage, name)));
        }
        writeFileSync(join(stage, 'manifest.json'), JSON.stringify({ ticket: ctx.ticket, run_id: ctx.runId, archived_at: new Date().toISOString(), files }, null, 2) + '\n');
        // S1: a durable run also preserves the outputs its records reference (attempts/: worker .out, envelopes, plan
        // snapshots), with their own sha256 list (outputs.json); manifest.json and its file set are unchanged.
        if (E.P.placement === 'durable' && existsSync(E.P.attempts)) {
          cpSync(E.P.attempts, join(stage, 'outputs', 'attempts'), { recursive: true, verbatimSymlinks: true });
          const listed = Object.fromEntries(readdirSync(join(stage, 'outputs', 'attempts')).sort()
            .map(f => [f, sha(readFileSync(join(stage, 'outputs', 'attempts', f)))]));
          writeFileSync(join(stage, 'outputs.json'), JSON.stringify({ ticket: ctx.ticket, run_id: ctx.runId, attempts: listed }, null, 2) + '\n');
        }
        renameSync(stage, dir);
      } catch (e) { rmSync(stage, { recursive: true, force: true }); throw e; }
      return { dir, files };
    };
    // ASTF-173 (C5): retire first copies the files out UNTOUCHED (a plain archive of the original bytes, kept whatever happens next)
    const original = ctx.retire ? copyOut().dir : null;
    // retire finishes the RUN-STATE observation first and persists it, so the archived (final) state has classified every line
    // from another worktree (its own gone) nothing is observed: the caller's plan is not the run's
    const retireObserve = foreign ? (S) => S.authority !== undefined && S.authority !== null : observeForRetire;
    const authorityPresent = ctx.retire ? retireObserve(raw, io.readIfExists(E.P.plan), E.alive, legacy.proven) : null;
    if (ctx.retire) await io.writeStateAtomic(E.P.state, raw, { hooks: ctx.hooks, fs: ctx.fs, platform: ctx.platform });
    const { dir, files } = copyOut();
    if (!ctx.retire) return { archive: dir, files };
    // S1: the run directory's attempts/ is renamed (never deleted) into the archive BEFORE the engine files (m8), so a new
    // run starts clean and a crash never strands a retired run's outputs beside a new run.
    const retired = await retireLive({ dir, files, sources: { 'state.json': E.P.state, 'engine.jsonl': E.P.log, 'usage.jsonl': E.P.usage }, hooks: ctx.hooks,
      record: { run_id: runId, final_seq: raw.seq, authority_present: authorityPresent, ...(legacy.proven.length ? { legacy_quiesced: legacy.proven } : {}) },
      moveFirst: E.P.placement === 'durable' && existsSync(E.P.attempts) ? [[E.P.attempts, 'attempts']] : [] });
    return { archive: dir, files, retired, original };
  }, { load: false });
}

/**
 * S1 (P1), D10: the sweep, `reconcile --deadlines true` (the flag name is kept for its callers): a recovery pass by a process
 * that is NOT the launcher of the attempts it checks. Invoked in-session or by the supervisor's sweep job. It runs under the
 * run's lock: while a driving process holds that lock (even a hung one) the sweep waits for the lock. Durable runs only
 * (`deadlines_unsupported` otherwise: a legacy attempt has no persisted record). It may run from another worktree than the
 * run's (its own may be gone); it then never observes that caller's plan and never records ownership or fingerprints
 * against the caller's tree.
 *
 * D10 (owner, 2026-11-28): execution duration is passive telemetry. The sweep NEVER signals, fails or marks an attempt
 * because of elapsed time, however far past its recorded estimate (`deadline.limit_ms`) it is: a slow attempt and a hung
 * one cannot be told apart, and both keep running (accepted limitation). What it still does:
 * - telemetry: the persisted record is observed with the real clock (resolveSweepClock; tests inject one), so
 *   `deadline.charged_ms` is the measured duration so far.
 * - recovery: another boot id proves the attempt's group gone by boot identity (no probe, no signal); it is settled
 *   through settle(..., { bootEnded }) in the owning worktree (an envelope from before the reboot is recorded normally),
 *   and the unmeasured interval is recorded.
 * Returns { ticket, run_id, measurement, swept: [{ attempt_id, kind, identity, action, charged_ms?, status }] }.
 */
export async function reconcileDeadlines(ctx) {
  const clock = resolveSweepClock(ctx.deadlineClock);
  return locked(ctx, async (E) => {
    if (E.P.placement !== 'durable') throw coded('deadlines_unsupported', `${ctx.ticket} is not a durable run: its attempts carry no persisted deadline`);
    if (E.S.run_id !== ctx.runId) throw coded('run_mismatch', `engine state belongs to run ${E.S.run_id}, not ${ctx.runId}`);
    const swept = [];
    const runner = (a) => RUNNER_KINDS.includes(a.kind);
    for (const a of E.S.attempts) {
      if (!LIVE.includes(a.status) || a.pid === undefined || a.pid === null) continue;
      const m = a.deadline ? observe(a.deadline, clock) : { charged_ms: null, measured: false }; // telemetry only: charged_ms is recorded, nothing is decided from it
      const row = { attempt_id: a.attempt_id, kind: a.kind, charged_ms: m.charged_ms, measured: m.measured };
      if (m.boot_ended) { // boot identity proves the group gone: its saved pgid is never probed (after a reboot it may be anyone's)
        if (runner(a) || E.foreign) {
          await retire(E.S, a, E.alive, runner(a) ? 'abandoned' : 'crashed', { bootEnded: true });
          const item = a.kind === 'repair' ? E.S.repairs.find(r => r.id === a.node) : E.S.nodes[a.node];
          if (!runner(a) && item) { item.state = 'failed'; item.reason = 'the host rebooted during the attempt (settled from another worktree; ownership not checked)'; }
        } else await settle(E, a, { bootEnded: true });
        swept.push({ ...row, identity: 'gone_by_boot', action: 'settled', status: a.status });
        continue;
      }
      const identity = groupIdentity(a, E.alive);
      // ASTF-168: a group proven gone is settled here as a resume would settle it (nothing is signalled or dispatched)
      if (identity === 'gone' && !E.foreign) {
        // settled without probing again (`bootEnded`: proven gone), so a process group id reused meanwhile is never signalled
        if (runner(a)) await retire(E.S, a, E.alive, 'abandoned', { bootEnded: true });
        else await settle(E, a, { bootEnded: true });
        swept.push({ ...row, identity, action: 'settled', status: a.status });
        continue;
      }
      swept.push({ ...row, identity, action: 'none', status: a.status });
    }
    const measurement = swept.every((r) => r.measured !== false) ? 'measured' : 'partial'; // an unreadable boot id measures nothing: never reported as measured
    if (swept.length) note(E.S, 'DEADLINE_SWEEP', { measurement, swept: swept.map(r => ({ attempt_id: r.attempt_id, action: r.action, status: r.status })) });
    return { ticket: ctx.ticket, run_id: ctx.runId, measurement, swept };
  }, { foreign: true });
}

/** How long a second `adopt` waits for the ticket lock before lock_timeout (it then finds the window spent). */
const ADOPT_LOCK_WAIT_MS = 30000;

/**
 * S-13a: adopt the still-valid done nodes and RED evidence of the archived run at `from` into this new run (engine-adopt.mjs).
 * Attended and owner-invoked; no authority of its own (the new run's trusted START is the approval). A whole refusal throws
 * (exit 1) and writes nothing; otherwise the one commit of `locked` persists every adopted node, the carried RED and one
 * ADOPTED engine note. A RED that cannot be carried is the judgment adopt_red_unverified/adopt_red_missing (exit 2).
 */
export async function adopt(ctx) {
  const extra = Object.keys(ctx ?? {}).filter(k => !CTX_KEYS.has(k) && k !== 'from');
  if (extra.length || typeof ctx.from !== 'string' || !ctx.from) throw coded('adopt_refused', `adopt takes --from <archive dir> and no other fields${extra.length ? ` (got ${extra})` : ''}`);
  return locked(ctx, async (E) => {
    const unbound = verifyBinding(E);
    if (unbound.length) throw coded(unbound[0].code, unbound.map(j => j.reason).join('; '));
    const closed = windowRefusal(E.S);
    if (closed) throw coded('adoption_window_closed', `${closed}: adoption happens once, right after init`);
    const src = readArchive(ctx.from, { root: archiveRoot(ctx.repoRoot, ctx.ticket), ticket: ctx.ticket, runId: ctx.runId });
    const ss = sourceState(src, { planText: io.readIfExists(E.P.plan), isAlive: E.alive, final: archiveFinality(src), probe: ctx.groupAlive ?? groupGoneProbe }); // ASTF-173: a legacy proof is probed again
    const no = sourceRefusal(ss, E.S, ctx.policy);
    if (no) throw coded(no.code, no.reason);
    const v = adoptable({ newS: E.S, oldS: ss.state, fingerprints: (paths) => io.fingerprints(ctx.repoRoot, paths), redChanges: (ev) => redChanges(E, ev) });
    applyAdoption(E.S, src, v, ss.roster);
    const out = view(E);
    return { ...out, adoption: { from: src.dir, from_run: src.state.run_id, adopted: v.adopted, rejected: v.rejected, red_carried: Object.keys(v.red).sort() },
      outcome: v.judgments.length ? 'judgment' : 'adopted' };
  }, { waitMs: ADOPT_LOCK_WAIT_MS });
}

const GATE_REFUSALS = new Set(['worktree_mismatch', 'durable_state_missing', 'state_placement_ambiguous', 'lock_held', 'lock_foreign_host', 'lock_malformed', 'no_state', 'policy_version_unsupported', 'test_kinds_state_missing', 'multi_entry_unsupported_v0', 'base_state_missing', 'identity_state_missing', 'early_checks_state_missing', 'stage_state_missing', 'stage_state_invalid', 'host_claims_state_missing', 'host_claim_required', 'succession_state_missing', 'runtime_mismatch', 'runtime_unavailable', 'state_unreadable']);

/** W3-record GATE line bounds: reasons keeps its first AUDIT_REASONS_MAX strings, each cut to AUDIT_TEXT_MAX characters. */
export const AUDIT_REASONS_MAX = 20;
export const AUDIT_TEXT_MAX = 500;
const isRecordObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const boundedText = (v) => typeof v === 'string' && v.length <= AUDIT_TEXT_MAX;
/** Cut to AUDIT_TEXT_MAX code units without leaving a lone high surrogate at the cut. */
const cutText = (s) => { const t = s.slice(0, AUDIT_TEXT_MAX); return /[\uD800-\uDBFF]$/.test(t) ? t.slice(0, -1) : t; };

/**
 * The W3-record fields of one GATE line (config.auditRecord only), built fresh from the decision `v`
 * and the submitted `input`, neither of which is mutated. Untrusted diagnostic text, never authority:
 * nothing reads it back. `reasons`: the decision's string reasons, at most 20, each cut to 500
 * characters (present when there is one). review and unit-review also carry the submitted
 * `review_execution` and the `primary`/`second_opinion` outcomes as `primary_outcome` and
 * `second_opinion_outcome`, and unit-review its `unit`: each only when it is a string of at most 500
 * characters, else omitted (an identifier is never cut, so a cut one cannot pass for another). Total
 * over any JSON input.
 */
export function gateAuditFields(kind, input, v) {
  const out = {};
  const reasons = (Array.isArray(v?.reasons) ? v.reasons : []).filter(r => typeof r === 'string').slice(0, AUDIT_REASONS_MAX).map(cutText);
  if (reasons.length) out.reasons = reasons;
  if ((kind !== 'review' && kind !== 'unit-review') || !isRecordObj(input)) return out;
  if (kind === 'unit-review' && boundedText(input.unit)) out.unit = input.unit;
  if (boundedText(input.review_execution)) out.review_execution = input.review_execution;
  const p = isRecordObj(input.primary) ? input.primary.outcome : undefined, so = isRecordObj(input.second_opinion) ? input.second_opinion.outcome : undefined;
  if (boundedText(p)) out.primary_outcome = p;
  if (boundedText(so)) out.second_opinion_outcome = so;
  return out;
}

/** Record one gate decision: lock, re-verify the binding, compute the candidate, decide, commit state + GATE event, deliver. */
export async function gate(ctx) {
  // PR-4b: `generation` (gate review) exists only on a config.succession run. Every other run refuses it with the frozen
  // message, byte for byte: gateInput of the unchanged GATE_FIELDS throws it (the field is unknown there).
  // ASTF-133: `deviation_rows` (gate review) exists only on a run with recorded deviations; every other run refuses it with the
  // frozen unknown-field message (the same strip-then-validate as `generation`)
  const rowsGiven = ctx.gate === 'review' && isObj(ctx.input) && Object.hasOwn(ctx.input, 'deviation_rows');
  // ASTF-134: `security_rows` (gate review) exists only on a classed policy-2 run; elsewhere the same frozen unknown-field refusal
  const secRowsGiven = ctx.gate === 'review' && isObj(ctx.input) && Object.hasOwn(ctx.input, 'security_rows');
  const examGiven = ctx.gate === 'review' && isObj(ctx.input) && Object.hasOwn(ctx.input, 'adversarial_rows'); // ASTF-166
  const raw = (rowsGiven || secRowsGiven || examGiven) ? (({ deviation_rows: _r, security_rows: _s, adversarial_rows: _a, ...r }) => r)(ctx.input) : ctx.input;
  const generation = ctx.gate === 'review' && isObj(raw) && Object.hasOwn(raw, 'generation');
  const input = generation ? (() => { const { generation: g, ...rest } = raw; try { return { ...gateInput(ctx.gate, rest), generation: g }; } catch { return gateInput(ctx.gate, raw); } })()
    : gateInput(ctx.gate, raw);
  try {
    return await locked(ctx, async (E) => {
      if (generation && !successionOn(E.S)) gateInput(ctx.gate, ctx.input); // throws the frozen unknown-field bad_input
      if (rowsGiven && !E.S.deviations?.length) gateInput(ctx.gate, ctx.input); // ASTF-133: the same frozen bad_input
      if (secRowsGiven && !(securityOn(E.S) && classedAuthority(E.S))) gateInput(ctx.gate, ctx.input); // ASTF-134
      const unbound = verifyBinding(E);
      if (unbound.length) return { gate: ctx.gate, candidate_id: null, ...unapplied(input, gateNo(unbound[0].code, unbound.map(j => j.reason), { judgment_point: true }), false) };
      if (ctx.gate === 'review' && input.units_consumed !== undefined && !unitReviewOn(E.S)) throw coded('bad_input', 'gate review: units_consumed needs a DAG with config.unitReview');
      if ((ctx.gate === 'reassess' || input.addendum !== undefined) && !securityOn(E.S)) throw coded('bad_input', `gate ${ctx.gate}: needs a DAG with config.securityPolicy 2`);
      if (ctx.gate === 'prove' && !earlyChecksOn(E.S)) throw coded('bad_input', 'gate prove: needs a run with config.earlyChecks { version: 1 } (S5; every new run has it)');
      await deliver(E);
      reconcileReviews(E);
      const c = baseCandidate(ctx.repoRoot, E.S, E.S.pinned_exclusions);
      if (ctx.gate === 'reassess') E.candidatePaths = c.paths ?? [];
      // SHIP conjunction (Wave 3.5, seeded seed 20): a done node whose declared input or output drifted is not done.
      const drifted = ctx.gate === 'ship-ready' ? drift(E, { mutate: false }) : [];
      const evBefore = E.S.events?.length ?? 0;
      E.nodeDrift = () => drift(E, { mutate: false }); // ASTF-126: ship-ready reads it again after any proof it ran itself
      E.securityRows = secRowsGiven ? ctx.input.security_rows : undefined; // ASTF-134: judged inside the review gate
      E.deviationRows = rowsGiven ? ctx.input.deviation_rows : undefined; // ASTF-133: judged inside the review gate (engine-gates.mjs reviewGate)
      E.adversarialRows = examGiven ? ctx.input.adversarial_rows : undefined; // ASTF-166: likewise
      const devNo = deviationGateRefusal(E.S, ctx.gate, input, rowsGiven ? ctx.input.deviation_rows : undefined); // ASTF-133
      const decided = drifted.length ? gateNo(drifted[0].code, drifted.map(j => `${j.node}: ${j.reason}`), { judgment_point: true })
        : devNo ?? (c.candidate_id ? await GATES[ctx.gate](E, input, c.candidate_id)
        : gateNo('candidate_unavailable', [c.reason], { judgment_point: true }));
      const v = unapplied(input, decided, (E.S.events ?? []).slice(evBefore).some(e => e.type === 'PROOF_DIAGNOSED'));
      const S = E.S;
      // W3-record: appended after the existing keys only with config.auditRecord (the binding-drift return above records nothing).
      const audit = auditOn(S) ? () => gateAuditFields(ctx.gate, input, v) : () => ({});
      note(S, 'GATE', { gate: ctx.gate, ok: v.ok, code: v.code, ...audit() });
      S.outbox.push({ run_id: S.run_id, event: 'GATE', event_id: `gate-${S.run_id}-${S.seq}`, gate: ctx.gate, ok: v.ok, code: v.code,
        candidate_id: c.candidate_id ?? null, timestamp: new Date().toISOString(), ...audit() });
      await E.commit();
      await deliver(E);
      return { gate: ctx.gate, candidate_id: c.candidate_id ?? null, ...v };
    });
  } catch (e) {
    if (!GATE_REFUSALS.has(e.code)) throw e;
    return { gate: ctx.gate, ...gateNo(e.code, [e.message], { judgment_point: e.code !== 'lock_held' && e.code !== 'host_claim_required' }) };
  }
}

/**
 * PR-2 (S2-min): the CLI-entry host-claim authorization, a synchronous check of the LOCKED snapshot (locked() calls it right
 * after the load; review round 1: a pre-lock read could miss a state an `init` published in between). Only a heavy command
 * (drive, gate red|prove|ship-ready, gate review of a test-kinds run) of a run whose recorded policy carries
 * hostClaimRequired is checked (engine-host-claim.mjs checkHostClaim: a read, never an await); any other run returns null
 * before the claim store is touched. The exported library entry points are checked only when a caller passes it.
 */
export function hostClaimAuthorizer(cmd, gateKind) {
  return (S, statePath) => {
    if (!heavyCommand(cmd, gateKind, S)) return null;
    let flagged = false;
    try { flagged = runPolicy(S).semantics.hostClaimRequired === true; } catch { return null; } // the load already refused it
    return flagged ? checkHostClaim({ S, statePath, cmd, gateKind }) : null;
  };
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const gateKind = cmd === 'gate' ? rest.shift() : undefined;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined || Object.hasOwn(flags, rest[i].slice(2))) throw new Error('bad or repeated flag: ' + rest[i]);
    flags[rest[i].slice(2)] = rest[i + 1];
  }
  if (cmd === 'succeed') { // PR-4b: its own flags, so every other command's usage is unchanged
    const extra = Object.keys(flags).filter(k => !['repo', 'ticket', 'run-id', 'input', 'plan', 'prepare'].includes(k));
    const modes = ['input', 'plan', 'prepare'].filter(k => flags[k] !== undefined);
    if (extra.length || !flags.repo || !flags.ticket || !flags['run-id'] || modes.length > 1 || (flags.plan !== undefined && flags.plan !== 'true') || (flags.prepare !== undefined && flags.prepare !== 'true'))
      throw new Error('Usage: run-engine.mjs succeed --repo <dir> --ticket <key> --run-id <id> [--input <record.json> | --plan true | --prepare true]');
    let input;
    if (flags.input) try { input = JSON.parse(readFileSync(flags.input, 'utf8')); } catch (e) { throw new Error(`succeed input ${flags.input}: ${e.message}`); }
    const held = supervisedRefusal({ repoRoot: resolve(flags.repo), ticket: flags.ticket, runId: flags['run-id'], cmd });
    if (held) throw coded(held.code, held.reason);
    return succeed({ repoRoot: resolve(flags.repo), ticket: flags.ticket, runId: flags['run-id'], ...(input !== undefined ? { input } : {}),
      ...(flags.plan ? { mode: 'plan' } : flags.prepare ? { mode: 'prepare' } : {}) });
  }
  if (cmd === 'deviate') { // ASTF-133: its own flags, so every other command's usage is unchanged
    const extra = Object.keys(flags).filter(k => !['repo', 'ticket', 'run-id', 'input'].includes(k));
    if (extra.length || !flags.repo || !flags.ticket || !flags['run-id'] || !flags.input) throw new Error('Usage: run-engine.mjs deviate --repo <dir> --ticket <key> --run-id <id> --input <deviation.json>');
    let input;
    try { input = JSON.parse(readFileSync(flags.input, 'utf8')); } catch (e) { throw new Error(`deviate input ${flags.input}: ${e.message}`); }
    // ASTF-152: on a supervised run a deviation is the supervisor's (gate-shaped: exit 2, the holder named)
    const held = supervisedRefusal({ repoRoot: resolve(flags.repo), ticket: flags.ticket, runId: flags['run-id'], cmd });
    if (held) return { gate: 'deviation', ...gateNo(held.code, [held.reason], { judgment_point: false, holder: held.holder }) };
    return deviate({ repoRoot: resolve(flags.repo), ticket: flags.ticket, runId: flags['run-id'], input });
  }
  if (cmd === 'challenge') { // ASTF-140: same flags and supervised ownership as deviate
    const extra = Object.keys(flags).filter(k => !['repo', 'ticket', 'run-id', 'input'].includes(k));
    if (extra.length || !flags.repo || !flags.ticket || !flags['run-id'] || !flags.input) throw new Error('Usage: run-engine.mjs challenge --repo <dir> --ticket <key> --run-id <id> --input <challenge.json>');
    let input;
    try { input = JSON.parse(readFileSync(flags.input, 'utf8')); } catch (e) { throw new Error(`challenge input ${flags.input}: ${e.message}`); }
    const held = supervisedRefusal({ repoRoot: resolve(flags.repo), ticket: flags.ticket, runId: flags['run-id'], cmd });
    if (held) return { gate: 'challenge', ...gateNo(held.code, [held.reason], { judgment_point: false, holder: held.holder }) };
    return challenge({ repoRoot: resolve(flags.repo), ticket: flags.ticket, runId: flags['run-id'], input });
  }
  if (cmd === 'list') { // ASTF-168 (BRD 18.3): read-only, no run id
    if (!flags.repo || Object.keys(flags).length !== 1) throw new Error('Usage: run-engine.mjs list --repo <dir>');
    return (await import('./engine-list.mjs')).listRuns({ repoRoot: resolve(flags.repo) });
  }
  if (cmd === 'preflight') { // F12a: plan-time, before approval: no run id, no state, no write
    const extra = Object.keys(flags).filter(k => !['repo', 'ticket', 'dag', 'plan'].includes(k));
    if (extra.length || !flags.repo || !flags.ticket || !flags.dag) throw new Error('Usage: run-engine.mjs preflight --repo <dir> --ticket <key> --dag <file> [--plan <file>]');
    return preflight({ repoRoot: resolve(flags.repo), ticket: flags.ticket, dagFile: resolve(flags.dag), ...(flags.plan ? { planFile: resolve(flags.plan) } : {}) });
  }
  const allowed = cmd === 'handover' ? ['repo', 'ticket', 'run-id', 'from', 'reason', 'target', 'check', 'model-map'] : ['repo', 'ticket', 'run-id', 'dag', 'until', 'node', 'transition', 'reason', 'input', 'unit', 'retire', 'from', 'deadlines', 'review-routes', 'head', ...(cmd === 'init' ? ['model-map'] : [])];
  const unknown = Object.keys(flags).filter(k => !allowed.includes(k));
  if (unknown.length || !flags.repo || !flags.ticket || !flags['run-id'] || (cmd === 'gate') !== Boolean(flags.input)) throw new Error('Usage: run-engine.mjs init|status|drive|resume|mark|rebind|archive|adopt --repo <dir> --ticket <key> --run-id <id> [--dag <file>] [--until <node>] [--node <id> --transition <t> --reason <text>]\n       run-engine.mjs rebind --repo <dir> --ticket <key> --run-id <id> --reason <text>\n       run-engine.mjs archive ... [--retire true] | adopt ... --from <archive dir>\n       run-engine.mjs gate red|review|ship-ready|unit-review|reassess|prove --repo <dir> --ticket <key> --run-id <id> --input <json-file> [--unit <unit>]');
  const ctx = { repoRoot: resolve(flags.repo), ticket: flags.ticket, runId: flags['run-id'],
    ...(flags.dag ? { dagFile: resolve(flags.dag) } : {}), ...(flags.until ? { until: flags.until } : {}),
    ...(flags['review-routes'] && cmd === 'drive' ? { reviewRoutes: String(flags['review-routes']).split(',').filter(Boolean) } : {}),
    ...(flags['model-map'] !== undefined && cmd === 'init' ? { modelMap: flags['model-map'] } : {}) };
  // ASTF-152: a state-changing command of a run a supervisor manages is refused unless the supervisor issued it (typed, names the holder)
  const held = supervisedRefusal({ repoRoot: ctx.repoRoot, ticket: ctx.ticket, runId: ctx.runId, cmd });
  if (held) {
    if (cmd === 'gate') return { gate: gateKind, ...gateNo(held.code, [held.reason], { judgment_point: false, holder: held.holder }) };
    throw coded(held.code, held.reason);
  }
  // PR-2: a heavy command of a run whose policy requires a host claim is refused, on the locked snapshot, without one.
  if (cmd === 'drive' || cmd === 'gate') ctx.authorize = hostClaimAuthorizer(cmd, gateKind);
  const commands = { init: () => init({ ...ctx, pinRuntime: true }), status, drive, resume, handover: () => handoverRuntime(ctx, flags), runtime: () => runtimeInfo(ctx),
    reconcile: () => { if (flags.deadlines !== 'true') throw new Error('Usage: run-engine.mjs reconcile --deadlines true --repo <dir> --ticket <key> --run-id <id>');
      return reconcileDeadlines(ctx); },
    mark: () => mark({ ...ctx, node: flags.node, transition: flags.transition, reason: flags.reason }),
    rebind: () => rebind({ ...ctx, reason: flags.reason, ...(flags.head !== undefined ? { head: flags.head } : {}) }),
    archive: () => archive({ ...ctx, ...(flags.retire !== undefined ? { retire: flags.retire === 'true' ? true : flags.retire } : {}),
      ...(Object.keys(flags).some(k => !['repo', 'ticket', 'run-id', 'retire'].includes(k)) ? { extra: 1 } : {}) }),
    adopt: () => adopt({ ...ctx, from: flags.from, ...(Object.keys(flags).some(k => !['repo', 'ticket', 'run-id', 'from'].includes(k)) ? { extra: 1 } : {}) }),
    gate: () => { let input; try { input = JSON.parse(readFileSync(flags.input, 'utf8')); } catch (e) { throw new Error(`gate input ${flags.input}: ${e.message}`); }
      if (flags.unit !== undefined) { // gate unit-review only: --unit names (or must equal) the input's unit
        if (gateKind !== 'unit-review' || (input?.unit !== undefined && input.unit !== flags.unit)) throw new Error('--unit is for gate unit-review and must equal the input unit');
        input = { ...input, unit: flags.unit };
      }
      return gate({ ...ctx, gate: gateKind, input }); } };
  if (!Object.hasOwn(commands, cmd)) throw new Error('unknown command ' + cmd);
  return commands[cmd](ctx);
}

/**
 * ASTF-147: an engine error (exit 1) also names its code on stdout, the one stream the supervisor's launcher keeps, so a refusal that
 * cannot succeed unchanged (approval_mismatch, dag_unbound, worktree_mismatch) is told apart from a transient one (lock_held) without
 * parsing stderr. No code (an uncoded failure): stdout stays empty and the supervisor reads it as transient.
 */
// ASTF-171: a crash in the engine's own code is named as such, with a sanitized diagnostic the supervisor records
const errorOut = (e) => {
  const fault = faultOf(e);
  if (fault) return JSON.stringify({ error: true, code: 'factory_fault', fault }) + '\n';
  return typeof e?.code === 'string' && /^[a-z][a-z0-9_]*$/.test(e.code) ? JSON.stringify({ error: true, code: e.code, message: String(e.message) }) + '\n' : '';
};

/**
 * ASTF-131: THE handoff interface between engine versions, frozen: an installed engine of any later version calls the
 * `cli(argv)` of a run's pinned copy and writes what it returns, so the pinned version owns its whole CLI contract (output,
 * stderr text and exit code: 0, 2 for a judgment or a refused gate, 1 for an error). Never throws.
 */
export async function cli(argv) {
  try {
    const r = await main(argv);
    const code = r?.outcome === 'judgment' || (r?.gate && (!r.ok || r.judgment_point === true)) ? 2 : 0;
    return { stdout: JSON.stringify(r, null, 2) + '\n', stderr: '', code };
  } catch (e) { return { stdout: errorOut(e), stderr: `run-engine: ${e.message}\n`, code: 1 }; }
}

// ASTF-208: no drive, provider call, gate or owner event here. The supervisor holds the stopped
// journal. The normal lock, policy checks, authority observation and atomic snapshot remain in force.
async function handoverRuntime(ctx, { from, reason, target, check, 'model-map': routes }) {
  if (!process.env[SUPERVISOR_ENV] || !/^sha256:[0-9a-f]{64}$/.test(from ?? '') || !reason?.trim())
    throw coded('handover_refused', 'use supervisor handover for a stopped wave with the source digest and correction reason');
  const to = 'sha256:' + ownDigestStrict();
  if (target !== to) throw coded('runtime_mismatch', 'the installed correction changed during handover');
  return locked(ctx, async E => {
    const S = E.S;
    const invalid = verifyBinding(E);
    if (invalid.length) throw coded(invalid[0].code, invalid[0].reason);
    if (S.ticket !== ctx.ticket || S.attempts.some(a => LIVE.includes(a.status) || a.leftover_process && groupIdentity(a, E.alive) !== 'gone'))
      throw coded('handover_busy', 'settle outstanding work on the original runtime first');
    // ASTF-208: an owner's route correction replaces config.modelMap in the run's state; the approved DAG, plan and START stand.
    const rerouted = routes === undefined ? null : reroute(S.config, routes);
    if (rerouted) S.config.modelMap = rerouted.model_map;
    if (S.runtime.digest === to) {
      if (!rerouted) return { ticket: S.ticket, to, unchanged: true };
      note(S, 'MODEL_ROUTES', { reason, ...rerouted });
      return { ticket: S.ticket, to, ...rerouted };
    }
    const change = { from, to, reason, ...rerouted, previous_commit: S.skill_commit, skill_commit: commitOf(dirname(fileURLToPath(import.meta.url)), skillCommit) };
    const last = S.deviations?.at(-1);
    const pendingCandidate = ['unclassified', 'add_controls'].includes(S.security?.pending?.kind) ? S.security.pending.candidate_id
      : !S.security?.pending && last?.id.startsWith('sec-declare-') ? S.security?.reassessed?.candidate_id
      : pendingSeparation(S)?.bound.candidate || !S.security?.pending && last?.id.startsWith('sec-spec-') && last.bound?.seq === workSeq(S) && last.bound.candidate;
    if (pendingCandidate) {
      const c = baseCandidate(ctx.repoRoot, S, S.pinned_exclusions);
      if (!c.candidate_id) throw coded('candidate_unavailable', 'cannot verify the pending classification candidate, original pin preserved');
      if (c.candidate_id === pendingCandidate)
        change.reconsidered = reconsiderClassification(E);
    }
    // Older gates included protected citations in the repair. Narrow a pending or refused,
    // never-dispatched repair, behind any outstanding declaration for this frozen candidate.
    const repair = S.repairs?.find(r => r.kind === 'review' && !r.attempts
      && (r.state === 'pending' || (r.state === 'failed' && r.reason === 'dispatch refused: workers may not own the plan artifact roots (.specs/.spec)'))
      && r.old_candidate && r.old_candidate === S.freeze?.candidate && r.writes.some(planArtifactPath) && r.writes.some(p => !planArtifactPath(p)));
    if (repair && baseCandidate(ctx.repoRoot, S, S.pinned_exclusions).candidate_id === repair.old_candidate) {
      change.requeued = { id: repair.id, reason: repair.reason, excluded: repair.writes.filter(planArtifactPath) };
      repair.writes = repair.writes.filter(p => !planArtifactPath(p));
      repair.state = 'pending';
      repair.reason = null;
      S.repairs.push(...S.repairs.splice(S.repairs.indexOf(repair), 1));
    }
    S.runtime = { digest: to };
    S.skill_commit = change.skill_commit;
    note(S, 'RUNTIME_HANDOVER', change);
    return { ticket: S.ticket, ...change };
  }, { handover: { from, to, check: check === 'true' } });
}

/** The route change of `--model-map`, or null when the run already has these routes. Refused as dispatch would refuse the routes. */
export function reroute(config, text) {
  let map;
  try { map = JSON.parse(text); } catch { map = null; }
  if (!isObj(map)) throw coded('handover_refused', '--model-map must be a JSON object of tier routes');
  for (const [tier, v] of Object.entries(map)) {
    if (!VALID_MODELS.has(tier) || ![v].flat().length) throw coded('handover_refused', `--model-map ${tier}: tiers are ${[...VALID_MODELS].join(', ')}, each with a route`);
    try { routeCandidates(tier, { ...config, modelMap: map }); } catch (e) { throw coded('handover_refused', `--model-map ${tier}: ${e.message}`); }
  }
  return JSON.stringify(map) === JSON.stringify(config.modelMap ?? {}) ? null : { previous_model_map: config.modelMap ?? {}, model_map: map };
}

/** `runtime`: the code this run is executed by (served by its pinned copy when it has one): where to run its scripts from. */
async function runtimeInfo(ctx) {
  const P = locate(ctx);
  if (!existsSync(P.state)) throw coded('no_state', `no engine state for ${ctx.ticket}; run init`);
  const S = JSON.parse(readFileSync(P.state, 'utf8'));
  if (S.run_id !== ctx.runId) throw coded('run_mismatch', `state belongs to run ${S.run_id}, not ${ctx.runId}`);
  checkRuntime(S, import.meta.url);
  const skill = skillDirOf(import.meta.url);
  return { ticket: ctx.ticket, run_id: S.run_id, pinned: Object.hasOwn(S, 'runtime'), runtime: S.runtime ?? null, skill_commit: S.skill_commit ?? null,
    skill_dir: skill, scripts_dir: join(skill, 'scripts') };
}

if (isEntrypoint(import.meta.url, { pinned: false })) { // ASTF-131: hands over in-process (cli), below
  const argv = process.argv.slice(2);
  // ASTF-131: a pinned run (and every init) is served by its pinned copy, in this process (engine-runtime.mjs pinnedEngine).
  // A gate reports a runtime refusal as every other gate refusal (exit 2, judgment point); other commands exit 1.
  const refused = (e) => (argv[0] === 'gate' && ['runtime_unavailable', 'runtime_mismatch', 'state_unreadable', 'state_placement_ambiguous'].includes(e?.code)
    ? { stdout: JSON.stringify({ gate: argv[1], ...gateNo(e.code, [e.message], { judgment_point: true }) }, null, 2) + '\n', stderr: '', code: 2 }
    : { stdout: errorOut(e), stderr: `run-engine: ${e?.message}\n`, code: 1 });
  Promise.resolve().then(() => pinnedEngine(argv, import.meta.url, { skillCommit }))
    .then(url => (url ? import(url).then(m => m.cli(argv)) : cli(argv)), refused).catch(refused)
    .then(r => { if (r.stdout) process.stdout.write(r.stdout); if (r.stderr) process.stderr.write(r.stderr); process.exitCode = r.code; });
}
