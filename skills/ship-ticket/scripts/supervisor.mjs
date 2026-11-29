#!/usr/bin/env node
/**
 * The ship-ticket supervisor (PR-5 / S7a; CONSOLIDATED §7 P3, §7.1, §8 P3; TRACK-B row S7a). The SMALLEST reliable driver
 * of an approved wave: it reuses the wave model (wave.mjs), the accepted view and its next step (engine-accepted.mjs), the
 * carrier's routing (carrier.mjs prepareAgentTask: the same tier -> modelMap code as every writer), the engine's durable
 * launcher (engine-io.mjs startLauncher: own process group, release handshake, atomic completion envelope), the engine's
 * process identity (engine-quiesce.mjs), the persisted deadline record (lib/deadline.mjs) and its durable I/O
 * (supervisor-journal.mjs on lib/durable-io.mjs). It adds no scheduler and no new store beyond the one wave journal. The merge
 * (PR-6b) is merge-ops.mjs: never under Owner Merge; under Automatic Merge only inside the explicit AC1 scope with every
 * §7.2 condition re-read at act time, as a launch op of this same protocol (a detached child, never under the journal lock).
 *
 * CLI (exit 0 done, 2 refused, 1 usage):
 *   supervisor.mjs tick   --wave <manifest> [--state-dir <dir>]   one-shot, under the journal lock (a held lock is a no-op)
 *   supervisor.mjs sweep  --wave <manifest> [--state-dir <dir>]   recovery and duration telemetry, never under the journal lock
 *   supervisor.mjs install|uninstall --wave <manifest> [--state-dir <dir>] [--write true]
 *     prints the two LaunchAgent plists (tick, sweep) and their paths; only `--write true` writes (or removes) them, and only
 *     under ~/Library/LaunchAgents. It never runs launchctl: bootstrapping is an owner action (H3).
 *
 * TICK (one-shot; launchd StartInterval, no KeepAlive): take the journal lock (busy -> exit, no overlap), record its own
 * identity and duration record (D10: telemetry, never a bound), bind the wave (manifest digest + merge strategy, fixed at the first tick; a later change is refused as
 * a plan change), settle every unsettled op (envelopes, probes), then for each READY ticket in admission order
 * (evaluateReadiness/admissionOrder over the engine-derived states, with journal-Blocked tickets overlaid as failed so their
 * dependents hold and independent tickets continue): readRun + nextStep and at most one effect:
 *   run drive | gate red | gate reassess | gate ship-ready -> a launch op through the host-admission adapter (admittedCommand)
 *   dispatch review original                -> three read-only launch ops (primary, second opinion, reconcile), then ONE
 *                                              collect op that records the assembled input with `gate review` once
 *                                              (second opinion: the approved manifest routes, see SECOND OPINION below)
 *   dispatch review confirmation            -> primary + second-opinion legs, then the collect op (no reconciliation)
 *   stop owner_publish                      -> PR-6a: when the manifest authorizes `publication: pull_request`, first the
 *                                              publication ops of publish-ops.mjs (adopt the SHIP commit, push it, open the
 *                                              PR), each a journal op with its own classifier; then (PR-6b) merge-ops.mjs
 *                                              mergeStep per the persisted strategy (Owner Merge: validate and record
 *                                              awaiting_owner_merge; Automatic Merge: scope, the recorded publication, merge op)
 *   stop after two failed review rounds     -> an RCA op (routed agent task) -> a different evidence-backed path ->
 *                                              `succeed` (PR-4b: run-engine succeed --plan, then the record with the RCA;
 *                                              a refusal -> ticket Blocked), else ticket Blocked
 *   any stop needing an authority event     -> refused (requestAuthority), the ticket alone is Blocked
 *   every other engine stop                 -> PARKED (recomputed every tick from the engine; never journal-Blocked)
 * Journal-Blocked (permanent for this wave) is reserved for the supervisor's own dead ends: an exhausted ambiguous op, a
 * failed or refused review leg, a refused authority need, an exhausted recovery. There is no unblock command (owner: a new
 * wave journal).
 * Never drives or repairs a ticket while any op of it is live (a review in flight included). A third review of the same
 * loop is never dispatched: two FAILs in the engine's review_chain route to recovery.
 *
 * LAUNCH OP (supervisor-journal.mjs protocol): intent (op id fixed from persisted state) -> receipt file -> launcher spawned
 * (detached, its own group) -> pid, pgid, leader_start and the persisted deadline committed WHILE STILL AT intent -> release
 * byte -> acted. So an op at intent without a pid was never released (re-acted under the same id); with a pid it is
 * ambiguous (never replayed; the envelope or the group identity settles it, else bounded re-probe -> Blocked).
 *
 * SWEEP (a separate launchd job): `run-engine reconcile --deadlines true` per durable run (a bounded bookkeeping subprocess:
 * the engine's recovery pass), then a lock-free read of the journal's own ops and the running tick, whose persisted duration
 * record is observed with the clock resolveSweepClock allows (D10, owner 2026-11-28: execution duration is passive
 * telemetry; the sweep never signals or ends an op or a tick because of elapsed time, however far past its estimate; a slow
 * op and a hung one cannot be told apart and both keep running: accepted limitation). In production resolveSweepClock gives
 * no clock (MEASUREMENT_QUALIFIED false) and the sweep reports each op `unmeasured`; tests inject a testClock().
 *
 * SECOND OPINION (PR-5b, S7 Option A): its routes are the owner's CONFIGURATION, never this file's: the ordered
 * `review_routes` entries of role `second_opinion` in the approved wave manifest (wave.mjs; digest-bound, persisted in the
 * wave binding, so a changed list is `wave_plan_changed`). A provider id is resolved only through the carrier's adapter lookup
 * (supportsAgentProvider; an unknown id or no second_opinion route refuses the wave). ONE attempt per route, in order; the
 * next route only after the previous one ACTUALLY failed (non-zero exit, refusal, launch failure, provider unavailable, usage
 * limit, no artifact). Owner D10: duration is passive telemetry, so a second-opinion leg has NO deadline: a slow leg keeps
 * its ticket waiting (ticket-local, never skipped, never accepted); a route's budget_ms is informational only. None usable
 * -> that ticket alone is Blocked
 * `second_opinion_unavailable`. Provenance: the requested route is stamped at intent; what the carrier adapter built (provider,
 * model, argv) and, when the provider reports it, the model it served must match it, else `second_opinion_provenance_mismatch`
 * (a refusal, never a pass and never a fallback). The artifact's route and reviewer_identity are stamped `<provider>:<model>`
 * from the launch; the collect op records `second_opinion: <provider:model>` and `same_provider` (vs the primary's provider).
 *
 * PR-2 SEAM: real host admission is `host-admit.mjs run -- <cmd>` (merged with PR-2: claim, derived weight, stdout passed
 * through, a hold exits ADMISSION_HELD_EXIT 75; a permanent refusal exits 2 and reads as nothing_ran). Every heavy command goes
 * through `admittedCommand` only, so it is re-pointed in one place; exit ADMISSION_HELD_EXIT is read as "held, nothing ran".
 * A hold is never a Block (PR-5b): the next attempt is paced (HOLD_RETRY_*), so the journal grows by at most one op per
 * HOLD_RETRY_MAX_MS per held op; after HOLD_LONG_MS the tick output flags `long_hold` for the owner, the retries continue.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync, unlinkSync, mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { isEntrypoint } from './harness.mjs';
import { parseManifest, verifyWave, readTicket, evaluateReadiness, admissionOrder, mergeStrategyOf, reviewRoutesOf, publicationOf } from './wave.mjs';
import { readRun, nextStep } from './engine-accepted.mjs';
import { prepareAgentTask, childEnv, verifySubscription, spawnSpec, supportsAgentProvider } from './carrier.mjs';
import { reportedModelNames, withoutObsoleteTokenJudgments } from './usage.mjs';
import { startLauncher, RELEASE, groupAlive, commonGitDir, boundary, errnoOf, deterministicErrno } from './engine-io.mjs';
import { finalMessage } from './worker-report.mjs';
import { groupIdentity, leaderStart, processInfo } from './engine-quiesce.mjs';
import { armRecord, observe, resolveSweepClock } from './lib/deadline.mjs';
import { enginePaths } from './lib/run-placement.mjs';
import { AUTHORITY_EVENTS } from './run-state.mjs';
import { journalPaths, withJournal, readJournal, opId, repoId, coded, pacedOut } from './supervisor-journal.mjs';
import { GATE_FIELDS } from './engine-dag.mjs';
import { ADMISSION_HELD_EXIT } from './host-admit.mjs';
import { publishStep, settlePublish, publishIntent, publishCommand, publishLaunchFailed } from './publish-ops.mjs';
import { opResult, TRANSIENT_REASON } from './engine-attempts.mjs';
// ---- PR-6b merge (begin) ----
import { mergeStep, settleMerge, isMergeOp, nodeStateOf, MERGE_OP } from './merge-ops.mjs';
// ---- PR-6b merge (end) ----

const HERE = dirname(fileURLToPath(import.meta.url));
export const SUPERVISOR_SCHEMA = 'ship-ticket-supervisor-v1';
export const RUN_ENGINE = join(HERE, 'run-engine.mjs');
export const HOST_ADMIT = join(HERE, 'host-admit.mjs');
/**
 * D10: recorded duration ESTIMATES (persisted in each op's and the tick's `deadline` record, field names unchanged), never a
 * limit: no timer, sweep or settle ends anything when one is exceeded.
 */
export const TICK_BOUND_MS = 15 * 60 * 1000;
export const DRIVE_BOUND_MS = 4 * 60 * 60 * 1000;
export const GATE_BOUND_MS = 2 * 60 * 60 * 1000;
export const AGENT_BOUND_MS = 45 * 60 * 1000;
const PROVENANCE_MISMATCH = 'second_opinion_provenance_mismatch';
export const RECONCILE_BOUND_MS = 120 * 1000;
/** PR-2 seam: the exit status by which `host-admit run` reports "held, the command did not run" (host-admit.mjs owns it). */
export { ADMISSION_HELD_EXIT };
/**
 * Outcomes that mean NOTHING RAN (the command never took effect in the engine): re-tried under a derived generation
 * `<gen>.r<k>`. `held`: admission held it; `nothing_ran`: the engine recorded nothing (its run lock was held, a
 * usage/bad_input refusal, an eventless gate refusal, a wrapper or fork failure, a kill). D11 (owner decision 2026-11-28):
 * no count ends the retries and nothing parks or Blocks from a count. WAITS (re-tried without limit, resumed
 * automatically, never diagnosed or Blocked): a host hold (paced, PR-5b), a held run lock (LOCK_CODES), and every cause the
 * engine did NOT code (a signal or status exit, a missing envelope, a launch or fork failure: paced like a hold, the first
 * retry at once; the supervisor mirror of the engine's TRANSIENT_REASON). Only a CODED engine refusal (`{code}` on stdout:
 * deterministic) that repeats IDENTICALLY (the same code on the last two attempts at the same engine seq) is diagnosed: the
 * existing recovery (`recover`: a routed RCA op, re-launched while it does not run, then the different, evidence-backed path
 * it names through succession), and only an RCA with no different path, or a refused succession, Blocks the ticket, with
 * the refusal code, the RCA record and the failure as evidence (owner clarification 2026-11-29; RCA-D11-ROUND2).
 */
const RETRYABLE = new Set(['held', 'nothing_ran']);
/** PR-5b hold pacing: the wait after the k-th consecutive hold is min(MAX, BASE * 2^(k-1)); LONG flags a long hold (no Block). */
export const HOLD_RETRY_BASE_MS = 60 * 1000;
export const HOLD_RETRY_MAX_MS = 30 * 60 * 1000;
export const HOLD_LONG_MS = 24 * 60 * 60 * 1000;
/** PR-5b: tick and sweep start at decorrelated offsets (launchd starts both at load), so lock collisions do not repeat in lockstep. */
export const START_JITTER_MS = Object.freeze({ tick: Object.freeze({ base: 0, spread: 15000 }), sweep: Object.freeze({ base: 20000, spread: 20000 }) });
/** How long a settle waits for a launcher's group to vanish after its envelope before counting a probe. */
const QUIESCE_WAIT_MS = 3000;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
/** D10: outcomes of a finished op that carry a valid result (an agent that exited 0, an engine command that recorded its own). */
const VALID_OUTCOMES = new Set(['ran', 'collected', 'refused']);
const LOCK_CODES = new Set(['lock_held', 'lock_timeout']);
/** Coded engine refusals that are a WAIT, not a deterministic refusal: the host-claim check (a claim not visible yet). */
const WAIT_CODES = new Set(['host_claim_required', 'ownership_unavailable']);
/**
 * The kind of a wait: `held` (host admission), `lock` (another holder of the run lock), `transient` (a nothing-ran cause the
 * engine did not code: it never ran its logic, so a repeat is no evidence), or null (a coded engine refusal, or no wait).
 */
const waitKind = (r) => (r?.outcome === 'held' ? 'held' : r?.outcome !== 'nothing_ran' ? null : LOCK_CODES.has(r.cause) ? 'lock' : r.coded === true && !WAIT_CODES.has(r.cause) ? null : 'transient');
const isWait = (r) => waitKind(r) !== null;
const STATUS_SCHEMA = 'ship-ticket-engine-status-v1';
/** Two unsuccessful review rounds on a candidate line end the review/repair loop (§7.1 rule 2). */
export const MAX_FAILED_ROUNDS = 2;
/**
 * The ONLY engine commands the supervisor launches. None of them writes RUN-STATE. `mark` only as `failed->pending` of a node
 * whose failure reason is a provider or infrastructure condition (TRANSIENT_REASON; D11 RCA-D11-ROUND3), paced like a wait.
 */
export const ENGINE_COMMANDS = Object.freeze(['drive', 'gate red', 'gate reassess', 'gate ship-ready', 'gate review', 'reconcile', 'mark']);
/** The engine commands nextStep may name that the supervisor launches as ops (gate review is the collect op). */
const LAUNCHED = Object.freeze(['drive', 'gate red', 'gate reassess', 'gate ship-ready']);
export const DEFAULT_STATE_DIR = () => join(homedir(), '.ai-skills-state', 'supervisor');
const OUTPUT_CAP = 1024 * 1024;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------------------------------------------- seams (re-pointable)

/** PR-2 adapter: the command that runs `argv` under host admission. The ONE place heavy commands are admitted. */
export const admittedCommand = (argv) => ({ file: process.execPath, args: [HOST_ADMIT, 'run', '--', ...argv], shell: false });

/** The argv of an allowed engine command for ticket `t` (anything else is refused). */
export function engineArgv(sub, t, extra = []) {
  if (!ENGINE_COMMANDS.includes(sub)) throw coded('command_refused', `the supervisor launches only ${ENGINE_COMMANDS.join(', ')}; not ${sub}`);
  return [process.execPath, RUN_ENGINE, ...sub.split(' '), '--repo', t.worktree, '--ticket', t.key, '--run-id', t.run_id, ...extra];
}

/**
 * The supervisor never writes an authority event. Every path that would need one (an owner RETRY of a terminal review, a
 * security waiver an RCA proposes, ...) ends here: refused, the ticket alone is Blocked. Independent tickets continue.
 */
export async function requestAuthority(J, key, event, why) {
  await J.block(key, 'authority_required', `${why}: ${event} is an owner authority event; the supervisor never writes one`, { needs: event, authority_refused: true });
  return { refused: true, needs: event };
}

/** The bound of each `run-engine succeed` call (it reads git and the remote, runs nothing heavy: never a launch op). */
export const SUCCEED_BOUND_MS = 120 * 1000;
/**
 * PR-4b seam: the recovery path's successor generation, through the engine's own CLI (`run-engine succeed`; the engine is the
 * one lifecycle owner of the transition). `--plan true` names the transition the work tree asks for (kind, changed paths);
 * the record then carries the RCA { differs, evidence } (§7.1: what the different path changes, and the evidence). Any refusal
 * (nothing changed, out of scope, an engine without succession, a run without config.succession) throws its engine code, so
 * recover() Blocks the ticket alone. -> { generation, kind } on success.
 */
export async function succeedViaEngine(t, rca, { run = spawnSync, timeout = SUCCEED_BOUND_MS } = {}) {
  const argv = [RUN_ENGINE, 'succeed', '--repo', t.worktree, '--ticket', t.key, '--run-id', t.run_id];
  // RCA-D11-ROUND6: a failure is TRANSIENT by default (`transient: true`: nothing took effect, retried); only the engine's own
  // coded refusal is evidence (`refusal`), and only a timeout/kill DURING the effectful record call may have taken effect
  // (`ambiguous`: never replayed). The --plan call is read-only: any failure of it is transient.
  const call = (extra, effectful) => {
    // the read-only --plan call has NO elapsed-time kill (owner D10/D11); the effectful record call keeps its protocol bound
    const r = run(process.execPath, [...argv, ...extra], { encoding: 'utf8', ...(effectful ? { timeout, killSignal: 'SIGKILL' } : {}), maxBuffer: 16 * 1024 * 1024 });
    let out = null;
    try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
    if (r.status === 0 && out?.ok === true) return out;
    const started = r.pid !== undefined && r.pid !== 0 && !(r.error && r.error.code !== 'ETIMEDOUT');
    const kind = typeof out?.code === 'string' ? 'refusal' : effectful && started && (r.error?.code === 'ETIMEDOUT' || r.signal) ? 'ambiguous' : 'transient';
    throw Object.assign(coded(out?.code ?? (r.error?.code === 'ETIMEDOUT' ? 'succession_timeout' : 'succession_failed'), out?.reasons?.join('; ') ?? (String(r.stderr ?? '').trim() || `run-engine succeed exited ${r.status}${r.error ? ` (${r.error.code ?? r.error.message})` : ''}`)), { [kind]: true });
  };
  const plan = call(['--plan', 'true'], false).transition;
  const record = { kind: plan.kind, reason: `RCA: ${String(rca.hypothesis ?? '').trim() || rca.differs}`, ...(plan.kind === 'base' ? {} : { paths: plan.paths }),
    rca: { differs: rca.differs, evidence: rca.evidence } };
  const dir = mkdtempSync(join(tmpdir(), 'ship-ticket-succeed-'));
  try {
    const file = join(dir, 'record.json');
    writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
    const out = call(['--input', file], true);
    return { generation: out.generation.g, kind: out.generation.kind };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const defaultDeps = () => ({
  verifyWave, readTicket,
  readManifest: (file) => parseManifest(readFileSync(file, 'utf8')),
  readState: (t) => { try { const P = enginePaths(t.worktree, t.key); return P && existsSync(P.state) ? JSON.parse(readFileSync(P.state, 'utf8')) : null; } catch { return null; } },
  runDir: (t) => { const P = enginePaths(t.worktree, t.key, { prefer: 'durable' }); return P.placement === 'durable' ? join(P.dir, 'supervisor') : join(P.dir, `${t.key}.supervisor`); },
  repoOf: (t) => repoId(realpathSync(commonGitDir(t.worktree))),
  next: async (t, lastFile) => nextStep(await readRun({ repoRoot: t.worktree, ticket: t.key, runId: t.run_id, lastFile })),
  admitted: admittedCommand,
  agentSpec: (plan, env) => spawnSpec(plan.executable, plan.args, process.platform, env),
  verifySubscription,
  startLauncher,
  isAlive: (pgid) => groupAlive(pgid),
  opResult, // D10: the one owner of a launch op's result (engine-attempts.mjs); a seam only for the TOCTOU test
  armClock: undefined, // the real clock (arming only); tests pass a testClock()
  sweepClock: undefined, // resolveSweepClock: no clock while MEASUREMENT_QUALIFIED is false
  reconcile: (t) => runEngine(engineArgv('reconcile', t, ['--deadlines', 'true']), RECONCILE_BOUND_MS),
  succeed: (t, rca) => succeedViaEngine(t, rca),
  prepareAgent: prepareAgentTask, // the carrier's routing of every agent task (a seam only so a test can drift it)
  now: () => Date.now(), // hold pacing only (never an op id, never a deadline)
  publishCommand, // PR-6a: the detached publication child (git/gh are light ops: not admitted)
  hooks: undefined,
  env: process.env,
  // ---- PR-6b merge (begin): the engine state file the merge child re-hashes (the tick read owner_publish from these bytes) ----
  stateFile: (t) => enginePaths(t.worktree, t.key)?.state ?? null,
  // ---- PR-6b merge (end) ----
});

/** Injected deps over the defaults; an injected `undefined` keeps the default. */
const withDefaults = (d) => { const out = defaultDeps(); for (const [k, v] of Object.entries(d ?? {})) if (v !== undefined) out[k] = v; return out; };

/**
 * The sweep's bounded `reconcile --deadlines` only (never under the journal lock; every other engine command is a launch op).
 * Its timeout is an infrastructure bound on the sweep's own bookkeeping command (it runs and waits on no development work;
 * a killed reconcile loses nothing and the next sweep repeats it), not an execution ceiling (D10).
 */
function runEngine(argv, timeout) {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { status: r.status, signal: r.signal ?? null, json, timed_out: r.error?.code === 'ETIMEDOUT' };
}

// ---------------------------------------------------------------------------------------------------- wave + readiness

/**
 * Verify and read the wave. A wave whose manifest is intact but some TICKETS fail their binding (an unreadable or moved plan,
 * e.g. a finished ticket's worktree removed) is `partial`: those tickets are listed in `unbound` and parked, the others
 * continue. The caller accepts a partial wave only after a fully verified first tick bound the same digest.
 */
function loadWave(manifestPath, deps, { routes: checkRoutes = true } = {}) {
  const v = deps.verifyWave(manifestPath);
  const partial = !v.ok && v.code === 'wave_unapproved' && typeof v.digest === 'string' && !(v.unlisted ?? []).length && isObj(v.tickets);
  if (!v.ok && !partial) return { ok: false, code: v.code ?? 'wave_unverified', problems: v.problems ?? [] };
  const p = deps.readManifest(manifestPath);
  if (!p.ok) return { ok: false, code: p.problems[0]?.code ?? 'wave_manifest_unreadable', problems: p.problems };
  if (p.digest !== v.digest) return { ok: false, code: 'wave_manifest_moved', problems: [] };
  const unbound = partial ? Object.fromEntries(Object.entries(v.tickets).filter(([, x]) => !x?.ok).map(([k, x]) => [k, x?.reason ?? 'unbound'])) : {};
  // the sweep skips the route check: deadline enforcement of live ops never stops on a route configuration problem
  const routes = checkRoutes ? reviewRoutesCheck(p.manifest) : { ok: true, all: [], second: [] };
  if (!routes.ok) return { ok: false, code: routes.code, problems: [{ code: routes.code, detail: routes.detail }] };
  // owner Q3 (PR-6b): Automatic Merge merges only what PR-6a published, so without `publication: pull_request` nothing could
  // ever merge: a configuration error refused up front (the sweep skips it, like the route check), never a wait
  if (checkRoutes && mergeStrategyOf(p.manifest) === 'automatic' && publicationOf(p.manifest) !== 'pull_request')
    return { ok: false, code: 'wave_automatic_merge_needs_publication', problems: [{ code: 'wave_automatic_merge_needs_publication', detail: 'merge_strategy automatic needs publication: pull_request (the merge acts only on the PR the supervisor published)' }] };
  return { ok: true, partial, unbound, manifest: p.manifest, digest: p.digest, merge_strategy: mergeStrategyOf(p.manifest), review_routes: routes.all, second_routes: routes.second,
    publication: publicationOf(p.manifest) };
}

/**
 * PR-5b: a supervised wave's review routes (the manifest object itself is checked: wave.mjs validates the shape when it parses
 * the file). Every provider id must have a verified carrier adapter; a `second_opinion` route is required. Other roles are
 * optional and not routed by this release.
 */
function reviewRoutesCheck(m) {
  const all = Array.isArray(m?.review_routes) ? m.review_routes : [];
  const unknown = all.find((r) => !isObj(r) || !supportsAgentProvider(r.provider));
  if (unknown) return { ok: false, code: 'review_route_provider_unknown', detail: `review route provider ${JSON.stringify(unknown?.provider)} has no verified carrier adapter` };
  const second = reviewRoutesOf(m, 'second_opinion');
  if (!second.length) return { ok: false, code: 'second_opinion_route_missing', detail: 'the approved wave manifest names no second_opinion review route: the mandatory second opinion has no route' };
  return { ok: true, all, second: second.map((r) => ({ provider: r.provider, model: r.model })) };
}

const live = (o) => o.state !== 'recorded';
const opsOf = (J, key) => Object.values(J.doc.ops).filter((o) => o.ticket === key);
const seqOf = (S) => (Number.isSafeInteger(S?.seq) ? S.seq : S?.events?.at(-1)?.seq ?? 0);
/** Failed review rounds of the engine's review chain (original or confirmation FAIL records; counted, never reset). */
export const failedRounds = (S) => (S?.review_chain ?? []).filter((r) => ['original', 'confirmation'].includes(r.kind) && r.outcome === 'FAIL').length;
const inChain = (S, c) => (S?.review_chain ?? []).some((r) => r.review_execution === c.rx && r.kind === c.kind);

// ---------------------------------------------------------------------------------------------------- launch ops

function readJsonFile(file) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } }
/** A drive output whose judgments are all obsolete token codes (D9 usage.mjs withoutObsoleteTokenJudgments). */
const tokenOnly = (file) => { const d = readJsonFile(file); return isObj(d) && d.outcome === 'judgment' && Array.isArray(d.judgments) && d.judgments.length > 0 && withoutObsoleteTokenJudgments(d.judgments).length === 0; };
function readText(file) { try { const b = readFileSync(file); return b.length > OUTPUT_CAP ? null : b.toString('utf8'); } catch { return null; } }

/** The op's files in its ticket's run directory (deterministic from the op id). */
function opFiles(dir, id) {
  const base = join(dir, id.replace(/:/g, '__'));
  return { prompt: `${base}.prompt`, out: `${base}.out`, envelope: `${base}.envelope.json`, receipt: `${base}.receipt`, input: `${base}.input.json`, brief: `${base}.repair-brief.md`,
    spec: `${base}.publish.json`, act: `${base}.act`, created: `${base}.created`, body: `${base}.body.md` };
}

/**
 * The generation to use for op `op` at `base`: the base, or `<base>.r<k>` after k recorded nothing-ran outcomes (persisted,
 * deterministic). `last` is the last retried op; `waits` the consecutive waits of the last one's kind before `gen` (pacing).
 * `stuck` is true when the last two attempts are the same CODED engine refusal, both launched at the current engine seq
 * `seq` (an identical deterministic repeat with nothing moved): the caller then runs the existing diagnosis (`recover`).
 */
function launchGen(J, repo, key, op, base, seq = null) {
  let waits = 0, firstWait = null, last = null, before = null;
  for (let k = 0; ; k++) {
    const gen = k ? `${base}.r${k}` : base;
    const o = J.op(opId(repo, key, op, gen));
    const out = o?.result?.outcome;
    // D9: a drive whose output ended ONLY in an older engine's token judgment did nothing: take the next generation
    if (out === 'ran' && op === 'drive' && tokenOnly(o.result.out)) { waits = 0; firstWait = null; before = last; last = o; continue; }
    if (!RETRYABLE.has(out)) {
      const r = last?.result, p = before?.result;
      const stuck = Boolean(r && p && r.outcome === 'nothing_ran' && !isWait(r) && !isWait(p) && r.cause === p.cause
        && (seq === null || (last.seq_at === seq && before.seq_at === seq)));
      return { gen, last, before, waits, firstWait, stuck };
    }
    const kind = waitKind(o.result);
    // pacing per kind; `firstWait` (long_hold) is the first of the consecutive waits of ANY kind (D11 review MINOR-4)
    if (kind) { waits = kind === waitKind(last?.result) ? waits + 1 : 1; firstWait ??= o; } else { waits = 0; firstWait = null; }
    before = last;
    last = o;
  }
}

/** D11: the evidence of an identical repeat, for the existing diagnosis (`recover`): which op, which cause, at which seq. */
const repeatOf = (op, g, seq) => ({ key: `${op}.${g.gen}`, op, cause: g.last.result?.cause ?? null, seq, ops: [g.before.op_id, g.last.op_id] });

/**
 * PR-5b: after a hold the next attempt waits (paced, never a Block). Returns the wait to report, or null to launch now. The
 * clock (deps.now) paces only; an op id never depends on it.
 */
function heldWait(ctx, g) {
  const r = g.last?.result, kind = waitKind(r);
  if (kind !== 'held' && kind !== 'transient') return null; // a held run lock is re-tried at the next tick (D11 K4)
  const now = ctx.deps.now(), at = r.at;
  const k = kind === 'held' ? g.waits : g.waits - 1; // D11: a transient cause is retried once at once, then paced like a hold
  if (k <= 0 || !Number.isFinite(at)) return null;
  const wait = Math.min(HOLD_RETRY_MAX_MS, HOLD_RETRY_BASE_MS * 2 ** Math.min(k - 1, 20));
  const since = g.firstWait?.result?.at;
  if (now >= at + wait) return null;
  return { held: kind === 'held' ? 'admission' : 'transient', ...(kind === 'held' ? {} : { cause: r.cause ?? null }), attempts: g.waits,
    retry_after_ms: at + wait - now, op_id: g.last.op_id, long_hold: Number.isFinite(since) && now - since >= HOLD_LONG_MS };
}

/**
 * Release one launch op that is at intent with no pid: receipt, spawn (own group), pid + identity + deadline committed
 * BEFORE the release byte, release, acted. A failed spawn is recorded (nothing ran).
 */
async function act(J, ctx, o) {
  const { deps } = ctx;
  // RCA-D11-ROUND6: the ONE dispatch choke point launches nothing for a journal-Blocked ticket (no execution after a Block)
  if (J.doc.blocked[o.ticket]) return o;
  // a publication/merge op re-armed after a genuine launch failure is re-attempted, paced (owner D11, Track A: never a count stop)
  if (sameOpRetry(o) && o.failures && pacedOut(o.last_failure_at, o.failures - 1, deps.now())) return o; // the first re-attempt at once
  const f = o.files;
  mkdirSync(dirname(f.out), { recursive: true });
  for (const x of [f.out, f.envelope, f.receipt]) rmSync(x, { force: true }); // an earlier unreleased attempt's files: nothing ran
  let spec, env, plan;
  try {
    ({ spec, env, plan } = o.spec_kind === 'agent' ? agentLaunch(ctx, o)
      : o.spec_kind === 'publish' ? { spec: deps.publishCommand(o.mode, f.spec), env: deps.env }
        : o.spec_kind === 'direct' ? { spec: { file: o.argv[0], args: o.argv.slice(1), shell: false }, env: deps.env } // PR-6b: a merge-ops child (not admitted: not heavy)
          : { spec: deps.admitted(o.argv), env: deps.env });
  }
  catch (e) { return sameOpRetry(o) ? publishLaunchFailed(J, o, e.code ?? 'refused', e.message, { deterministic: true, at: deps.now() }) : J.move(o.op_id, 'recorded', { result: classify(ctx, o, { launch_error: { code: e.code ?? 'refused', reason: e.message } }) }); }
  if (!existsSync(f.prompt)) writeFileSync(f.prompt, '', { mode: 0o600 });
  writeFileSync(f.receipt, String(o.attempt), { flag: 'wx', mode: 0o600 });
  await boundary(deps.hooks, 'after-receipt', { op_id: o.op_id });
  const attemptId = `${o.op_id.replace(/[^A-Za-z0-9._-]/g, '_')}.a${o.attempt}`.slice(0, 120);
  const child = deps.startLauncher({ spec, cwd: o.cwd, env, platform: process.platform,
    files: { promptFile: f.prompt, outFile: f.out, envelopeFile: f.envelope, attemptId } });
  child.on('error', () => {});
  child.stdin?.on('error', () => {});
  if (!child.pid) return sameOpRetry(o) ? publishLaunchFailed(J, o, 'spawn_failed', 'the launcher did not start', { at: deps.now() }) // PR-6a R3: the SAME op, consecutive count
    : J.move(o.op_id, 'recorded', { result: classify(ctx, o, { launch_error: { code: 'spawn_failed', reason: 'the launcher did not start' } }) });
  const pgid = process.platform === 'win32' ? null : child.pid;
  await J.update(o.op_id, { pid: child.pid, pgid, leader_start: leaderStart(pgid), attempt_id: attemptId,
    // no bound (a second-opinion leg, owner D10): no deadline record, so it is never killed for elapsed time
    deadline: o.bound_ms ? armRecord(o.bound_ms, deps.armClock ?? undefined) : null, ...(o.requested ? { launched: { provider: plan.provider, model: plan.model } } : {}) }, 'after-pid');
  await new Promise((r) => child.stdin.end(RELEASE, r));
  await boundary(deps.hooks, 'after-release', { op_id: o.op_id });
  child.unref();
  return J.move(o.op_id, 'acted', { released: true }, 'after-acted');
}

/** The routed, read-only agent task of a review leg or an RCA: prepareAgentTask (tier -> modelMap), billing env, subscription check. */
function agentLaunch(ctx, o) {
  const plan = agentPlan(ctx, { route: o.route, requested: o.requested, nodeId: o.node_id, workdir: o.cwd, promptFile: o.files.prompt }); // D10: no time limit
  const env = childEnv(plan.provider, plan.billing, ctx.deps.env);
  if (plan.billing === 'subscription' && ctx.deps.verifySubscription(plan.provider, env) === false)
    throw coded('subscription_unverified', `subscription authentication not verified for ${plan.provider}`);
  return { spec: ctx.deps.agentSpec(plan, env), env, plan };
}

/**
 * The carrier's plan of an agent task. With `requested` (a second-opinion route) the plan must launch exactly that route: the
 * adapter's provider and model, and the model in the argv it built; otherwise PROVENANCE_MISMATCH (refused, nothing launched).
 */
function agentPlan(ctx, { route, requested, ...task }) {
  const plan = ctx.deps.prepareAgent({ ...route, ...task });
  if (requested && (plan.provider !== requested.provider || plan.model !== requested.model || plan.model_applied !== true || !plan.args.includes(requested.model)))
    throw coded(PROVENANCE_MISMATCH, `route ${requested.provider}:${requested.model} requested, the carrier adapter built ${plan.provider}:${plan.model}`);
  return plan;
}

/** Intent (or the existing record) for a launch op, then act on it when it is at intent with no pid. */
async function launch(J, ctx, t, { op, gen, argv, bound, prompt, route, requested, nodeId, input, collect, record, publish, direct }) {
  const id = opId(ctx.repo(t), t.key, op, gen);
  let o = J.op(id);
  if (o && o.state !== 'intent') return { op_id: id, state: o.state, existing: true };
  if (!o) {
    const files = opFiles(ctx.deps.runDir(t), id);
    mkdirSync(dirname(files.prompt), { recursive: true });
    if (prompt !== undefined) writeFileSync(files.prompt, prompt, { mode: 0o600 });
    if (input !== undefined) writeFileSync(files.input, JSON.stringify(input), { mode: 0o600 });
    o = await J.intent({ op_id: id, ticket: t.key, kind: 'launch', op, gen, cwd: t.worktree, bound_ms: bound, files,
      seq_at: seqOf(ctx.deps.readState(t)), ...(collect ? { collect } : {}), ...(record ?? {}),
      ...(publish ? publishIntent(files, publish)
        : route ? { spec_kind: 'agent', route, node_id: nodeId, ...(requested ? { requested } : {}) } : { spec_kind: direct ? 'direct' : 'engine', argv: input !== undefined ? [...argv, '--input', files.input] : argv }) });
  }
  if (o.pid) return { op_id: id, state: o.state };
  o = await act(J, ctx, o);
  return { op_id: id, state: o.state };
}

/**
 * THE classifier of a finished launch (the one place). An agent task: ran or failed by its exit. An engine command: decided
 * from the ENGINE'S OWN RECORD, never from the exit code alone:
 *   collect (gate review)  `collected` when the review chain holds this execution; `refused` only when the engine logged a
 *                          review GATE refusal after the launch; otherwise `nothing_ran`.
 *   drive                  `held` on the admission exit; `ran` when the engine printed its status or its event seq moved;
 *   gate red|reassess|ship-ready  `held` on the admission exit; `ran` only when the engine RECORDED the decision (a GATE event
 *                          of that gate after the launch: run-engine gate() notes every decision it makes; a refusal it returns
 *                          without an event, e.g. worktree_mismatch, no_state, lock_*, binding drift, took no effect);
 *   otherwise `nothing_ran` (its run lock was held, a usage/bad_input refusal, a wrapper failure, a kill).
 * A launch that never started (`env.launch_error`: the spec threw, the fork failed) is `nothing_ran` for an engine command and
 * a coded `refused` for an agent task (a review leg's route was refused: its caller decides, e.g. the next second-opinion route).
 */
function classify(ctx, o, env) {
  // an agent's launcher that did not start (a fork or resource failure) did not run: `failed`, re-launched paced; a coded
  // refusal from the launch plan (route, subscription, provenance) stays `refused` (an authorization condition)
  if (env.launch_error && o.spec_kind === 'agent' && env.launch_error.code === 'spawn_failed') return { outcome: 'failed', cause: 'spawn_failed', reason: env.launch_error.reason, at: ctx.deps.now() };
  if (env.launch_error) return o.spec_kind === 'agent' ? { outcome: 'refused', code: env.launch_error.code, reason: env.launch_error.reason }
    : { outcome: 'nothing_ran', cause: env.launch_error.code, reason: env.launch_error.reason, at: ctx.deps.now() };
  if (o.spec_kind === 'agent') return { outcome: env.exit_code === 0 ? 'ran' : 'failed', exit_code: env.exit_code, ...(env.spawn_error ? { spawn_error: String(env.spawn_error) } : {}), out: o.files.out, at: ctx.deps.now() };
  const t = ctx.ticket(o.ticket);
  const S = t ? ctx.deps.readState(t) : null;
  const out = readJsonFile(o.files.out);
  const coded = isObj(out) && typeof out.code === 'string';
  const cause = coded ? out.code : `exit ${env.exit_code ?? env.signal ?? 'unknown'}`;
  // `coded`: the engine named a deterministic refusal (the only no-progress evidence); `at` paces the retry of a transient wait
  const none = { outcome: 'nothing_ran', cause, ...(coded ? { coded: true } : {}), at: ctx.deps.now() };
  if (o.collect && inChain(S, o.collect)) return { outcome: 'collected' };
  if (env.exit_code === ADMISSION_HELD_EXIT) return { outcome: 'held', at: ctx.deps.now() }; // collect included (PR-5b)
  if (o.collect) {
    const refusal = (S?.events ?? []).find((e) => e.type === 'GATE' && e.gate === 'review' && e.ok === false && e.seq > (o.seq_at ?? 0)
      && (e.review_execution === undefined || e.review_execution === o.collect.rx));
    if (refusal) return { outcome: 'refused', code: refusal.code ?? null, seq: refusal.seq };
    return none;
  }
  const moved = seqOf(S) !== (o.seq_at ?? seqOf(S));
  const gate = o.op.startsWith('gate.') ? o.op.slice('gate.'.length) : null;
  const ran = gate === null ? moved || (isObj(out) && out.schema === STATUS_SCHEMA && typeof out.outcome === 'string')
    : Array.isArray(S?.events) ? S.events.some((e) => e.type === 'GATE' && e.gate === gate && e.seq > (o.seq_at ?? 0)) : moved;
  if (ran) return { outcome: 'ran', exit_code: env.exit_code, out: o.files.out, at: ctx.deps.now() };
  return none;
}

/** Settle one unsettled op (every tick, before any new effect). */
async function settle(J, ctx, o) {
  const { deps } = ctx;
  if (o.spec_kind === 'publish') return settlePublish(J, ctx, o, SUP); // PR-6a: its own classifier (act marker + direct-object probe)
  if (isMergeOp(o)) return settleMerge(J, ctx, o); // PR-6b: merge, probe and validate ops (never replayed; see merge-ops.mjs)
  if (o.kind === 'call') { // an interrupted succession call: it may have taken effect, so it is never repeated
    if (o.state === 'intent') o = await J.move(o.op_id, 'ambiguous', { why: 'interrupted between the call and its record' });
    // concrete evidence that the owner is needed: an interrupted succession call has NO direct probe (its effect cannot be
    // observed from here), so it is never replayed and the ticket alone is Blocked with that evidence (no probe count)
    if (!J.doc.blocked[o.ticket]) await J.block(o.ticket, 'ambiguous_unresolved', `op ${o.op_id}: an interrupted succession call has no direct probe; it may have taken effect and is never repeated`, { op_id: o.op_id, evidence: 'no_direct_probe' });
    return J.op(o.op_id);
  }
  if (o.state === 'intent' && !o.pid) {
    const t = ctx.ticket(o.ticket);
    // never released: re-act under the same id, unless the engine state moved past the generation it was decided at
    if (t && !o.collect && (o.op === 'drive' || o.op === 'mark' || o.op.startsWith('gate.')) && genSeq(o.gen) !== seqOf(deps.readState(t)))
      return J.move(o.op_id, 'recorded', { result: { outcome: 'superseded', reason: 'never released; the engine state moved since' } });
    return t ? act(J, ctx, o) : o;
  }
  if (o.state === 'intent') o = await J.move(o.op_id, 'ambiguous', { why: 'crashed between the pid record and the release record' });
  // D10 (RCA-D10-ROUND2): the op's result comes ONLY from the one owner: this attempt's launcher envelope, once the launcher
  // is done; a planted or foreign envelope, or one beside a running launcher, is no result (the op stays in progress).
  let { env } = deps.opResult(o);
  // D10 (round 4, TOCTOU): a valid envelope seen while the leader was alive is no result; when the identity probe then
  // finds the leader gone, read the one owner AGAIN (as the engine's own settle does) before classifying a lost op.
  const id = env ? null : groupIdentity({ pgid: o.pgid, leader_start: o.leader_start }, deps.isAlive);
  if (id === 'gone') ({ env } = deps.opResult(o));
  // owner D11 (Track A correction): an inconclusive read-only probe is repeated, paced, for as long as evidence is obtainable;
  // a probe count never Blocks, and the effect is never replayed (only proven quiescence settles the op). A probe that could
  // not RUN (the group probe itself is unknowable: ps unavailable) is not recorded.
  const bounded = async (code, note) => {
    if (o.pgid && deps.isAlive(o.pgid) === null) return o;
    if (pacedOut(o.last_probe_at, o.probes ?? 0, deps.now())) return o;
    await J.probe(o.op_id, `${code}: ${note}`, deps.now());
    return J.op(o.op_id);
  };
  if (env) {
    // recorded only once whole-group quiescence is proven: a descendant still in the group keeps it unsettled (bounded)
    // the launcher exits right after its envelope: give the group a short bounded moment before counting a probe
    for (const until = performance.now() + QUIESCE_WAIT_MS; o.pgid && deps.isAlive(o.pgid) !== false && performance.now() < until;) await delay(50);
    const result = classify(ctx, o, env);
    if (o.pgid && deps.isAlive(o.pgid) !== false) {
      // D10: a completed op with a valid result is never stalled on cleanup: recorded with a leftover_process note
      // (telemetry, not a Block or a warning); nothing is signalled. Without a valid result the bounded probes stay.
      if (!VALID_OUTCOMES.has(result.outcome)) return bounded('group_not_quiescent', 'envelope written but its process group is still alive');
      return J.move(o.op_id, 'recorded', { result: { ...result, leftover_process: { pgid: o.pgid } } });
    }
    return J.move(o.op_id, 'recorded', { result });
  }
  if (id === 'verified') return o; // still running, however long (D10: elapsed time never ends it)
  if (o.state === 'acted' && id === 'gone') {
    // the launcher died without its envelope: the engine's own record decides whether anything took effect
    const result = classify(ctx, o, { exit_code: null, signal: 'no_envelope' });
    if (result.outcome === 'nothing_ran' && !o.collect && o.spec_kind === 'engine') return J.move(o.op_id, 'recorded', { result: { ...result, ...(o.timed_out ? { timed_out: o.timed_out } : {}) } });
    if (o.collect) return J.move(o.op_id, 'recorded', { result });
    return J.move(o.op_id, 'recorded', { result: { outcome: o.timed_out ? 'timed_out' : 'lost', ...(o.timed_out ? { charged_ms: o.timed_out.charged_ms } : {}), at: ctx.deps.now() } });
  }
  if (o.state === 'acted') return bounded('identity_unknown', `group identity ${id}: neither verified running nor proven gone`);
  return bounded('ambiguous_unresolved', `no envelope; group ${id}`);
}

// ---------------------------------------------------------------------------------------------------- reviews

const LEGS = ['primary', 'second', 'reconcile'];

function reviewPrompt(t, leg, kind, rx, facts, artifacts = null) {
  // UNQUALIFIED: the reviewer brief text. The gate (gate review) validates every field of what comes back.
  return [`# ship-ticket ${kind} review, leg ${leg}`, `ticket ${t.key}, run ${t.run_id}, review_execution ${rx}, candidate ${facts.candidate_id}.`,
    `Excluded reviewer identities (builders): ${JSON.stringify(facts.excluded_reviewers ?? [])}.`,
    leg === 'reconcile'
      ? `Reconcile the two artifacts below. Reply with ONLY the JSON input of run-engine.mjs gate review (kind ${kind}, review_execution ${rx}), whose primary and second_opinion are these artifacts unchanged.\n${JSON.stringify(artifacts)}`
      : `Review per references/review.md. Reply with ONLY the JSON ${leg === 'primary' ? 'primary' : 'second_opinion'} artifact of gate review for candidate ${facts.candidate_id}.`,
    ''].join('\n\n');
}

/** The final message of a finished agent op as JSON, or null. */
/** An agent op that ran AND left a final message that is not a provider error (a usage-limit reply exits 0 with none). */
function agentAnswered(o) {
  if (o?.result?.outcome !== 'ran') return false;
  const text = readText(o.files.out);
  if (text === null) return false;
  const msg = finalMessage(o.route.provider, text);
  return !msg.is_error && typeof msg.text === 'string';
}
function agentJson(o) {
  const text = readText(o.files.out);
  if (text === null) return null;
  const msg = finalMessage(o.route.provider, text);
  if (msg.is_error || typeof msg.text !== 'string') return null;
  try { return JSON.parse(msg.text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { return null; }
}

/**
 * The RAW model names a finished agent op's provider reports it served (usage.mjs reportedModelNames, unsanitized), or null
 * when the output carries no such telemetry (then only the adapter-level check applies). A name the telemetry sanitizer
 * would drop (empty, whitespace, over-length) stays in the list, so it fails the every-model equality (round 2).
 */
function reportedModels(o) {
  const text = readText(o.files.out);
  if (text === null) return null;
  try { const names = reportedModelNames(o.route.provider, text); return Array.isArray(names) && names.length ? names : null; } catch { return null; }
}
/**
 * Explicit canonical equality (review round 1): a served model is the requested full id, or one listed for it in
 * SERVED_EQUIVALENTS. The table is EMPTY: no provider dated variant is accepted until it is listed here, deliberately.
 */
export const SERVED_EQUIVALENTS = Object.freeze({});
const servedAs = (served, requested) => served === requested || (SERVED_EQUIVALENTS[requested] ?? []).includes(served);


/**
 * PR-5b: one recorded second-opinion attempt. `usable` with the launch-stamped artifact; `mismatch` when what launched (or what
 * the provider reports it served) is not the requested route; otherwise unusable with the reason (the next route is tried).
 */
function secondVerdict(o) {
  const r = o.result ?? {};
  if (r.code === PROVENANCE_MISMATCH) return { mismatch: r.reason ?? r.code };
  if (r.outcome !== 'ran') return { why: r.code ?? r.outcome ?? 'unknown' };
  const L = o.launched;
  if (!isObj(L) || L.provider !== o.requested?.provider || L.model !== o.requested?.model) return { mismatch: `launched ${JSON.stringify(L ?? null)} is not the requested route ${JSON.stringify(o.requested ?? null)}` };
  const served = reportedModels(o);
  if (served && !served.every((m) => servedAs(m, L.model))) return { mismatch: `route ${L.provider}:${L.model} requested, the provider reports it served ${served.join(', ')}` };
  const art = agentJson(o);
  if (!isObj(art)) return { why: 'no JSON artifact (unavailable, usage limit or unreadable)' };
  const id = `${L.provider}:${L.model}`;
  return { usable: true, artifact: { ...art, route: id, reviewer_identity: id } };
}

/**
 * Review dispatch and collection for one review execution: legs in order, then ONE collect op (gate review once). The second
 * opinion takes the approved manifest routes in order, one attempt each (PR-5b, S7 Option A; see the header).
 */
async function review(J, ctx, t, S, { kind, rx, facts, generation }) {
  const repo = ctx.repo(t), prefix = kind === 'original' ? 'review' : 'confirmation';
  const primaryRoute = { provider: S?.config?.provider, modelMap: S?.config?.modelMap ?? {}, billing: S?.config?.billing };
  const soRoutes = ctx.secondRoutes ?? [];
  const soName = (i) => (i === 0 ? 'second' : `second-${i + 1}`);
  const soRoute = (r) => ({ provider: r.provider, modelMap: { strong: r.model }, billing: S?.config?.billing });
  const requestedOf = (r) => ({ provider: r.provider, model: r.model });
  const leg = (name) => J.op(opId(repo, t.key, `${prefix}.${name}`, rx));
  // D11 (RCA-D11-ROUND4, Opus R3-MAJOR-3): a PRIMARY leg that did NOT run (a provider failure, lost, a launcher that did not
  // start, an answer with no final message) is re-launched under the next generation with the same prompt, paced like a wait
  // (the first at once). A leg that RAN keeps its verdict (a review result); a refused launch is an authorization condition.
  let pGen = rx, pNotRun = null, pk = 0;
  for (let o0 = leg('primary'); o0?.state === 'recorded' && o0.result?.outcome !== 'refused' && !agentAnswered(o0); o0 = J.op(opId(repo, t.key, `${prefix}.primary`, pGen))) {
    pNotRun = o0; pk += 1; pGen = `${rx}.r${pk}`;
  }
  const primaryLeg = () => J.op(opId(repo, t.key, `${prefix}.primary`, pGen));
  // every leg's route is resolved (tier -> modelMap, the carrier's own refusals, second-opinion provenance) before any leg is launched
  const checks = [['primary', primaryRoute, null], ...(kind === 'original' ? [['reconcile', primaryRoute, null]] : []),
    ...soRoutes.map((r, i) => [soName(i), soRoute(r), requestedOf(r)])];
  let primaryPlan = null;
  for (const [name, route, requested] of checks) {
    let plan;
    try { plan = agentPlan(ctx, { route, requested, nodeId: `${prefix}-${name}`, workdir: t.worktree, promptFile: fileURLToPath(import.meta.url) }); }
    catch (e) {
      // RCA-D11-ROUND6 (classified by CAUSE): a route refusal (configuration, subscription, provenance) is evidence: it
      // Blocks; a TRANSIENT OS error carried by the failure (EAGAIN, EIO ...) leaves the ticket as it was for the next tick
      if (errnoOf(e) && !deterministicErrno(e)) return { transient: errnoOf(e), reason: String(e.message).slice(0, 300) };
      return { blocked: await J.block(t.key, e.code === PROVENANCE_MISMATCH ? PROVENANCE_MISMATCH : 'review_route_refused', `${name}: ${e.message}`, { evidence: e.code }) };
    }
    if (name === 'primary') primaryPlan = plan;
    else if (requested && plan.provider === primaryPlan.provider && plan.model === primaryPlan.model)
      return { blocked: await J.block(t.key, 'second_opinion_not_distinct', `${name}: route ${plan.provider}:${plan.model} is the primary reviewer's own route`) };
  }
  if (!soRoutes.length) return { blocked: await J.block(t.key, 'second_opinion_route_missing', 'no approved second_opinion route') };
  // a builder on a reviewer provider's unresolved default model makes every reviewer of that provider non-independent
  // (gate.mjs builderOf). Checked only for the reviewers ACTUALLY about to launch: the primary and the first route here,
  // a fallback route only when it is about to launch (round 2: an unused route never Blocks).
  const defaultBuilt = (pv) => (facts.excluded_reviewers ?? []).includes(`${pv}:provider-default`);
  const unmappedWhy = (who, pv) => `${who} runs on ${pv}, and a builder ran on ${pv}:provider-default: no ${pv} reviewer can be shown independent; map every builder tier in the DAG modelMap`;
  if (!leg('primary') && !pNotRun && defaultBuilt(primaryPlan.provider)) return { blocked: await J.block(t.key, 'reviewer_independence_unmapped_builder', unmappedWhy('the primary reviewer', primaryPlan.provider)) };
  if (!leg(soName(0)) && defaultBuilt(soRoutes[0].provider)) return { blocked: await J.block(t.key, 'reviewer_independence_unmapped_builder', unmappedWhy(`second-opinion route ${soRoutes[0].provider}:${soRoutes[0].model}`, soRoutes[0].provider)) };
  // RCA-D11-ROUND5 (Opus R5-MAJOR-1): EVERY Block of this step is decided before ANY leg is launched or re-launched, so a
  // ticket is never journal-Blocked beside a review agent this same step started. Decide first, launch after.
  let so = null, soLaunch = null;
  const attempts = [];
  for (let i = 0; i < soRoutes.length && so === null; i++) {
    const o = leg(soName(i));
    if (!o) {
      if (defaultBuilt(soRoutes[i].provider)) { // an ineligible fallback: the approved routes are spent
        attempts.push({ op_id: null, outcome: 'ineligible', why: `reviewer_independence_unmapped_builder: ${unmappedWhy(`route ${soRoutes[i].provider}:${soRoutes[i].model}`, soRoutes[i].provider)}` });
        continue;
      }
      soLaunch = i; // the second opinion: ONE attempt per approved route, in order; the next only once the previous is unusable
      so = 'started';
    } else if (live(o)) so = 'live';
    else {
      const v = secondVerdict(o);
      if (v.mismatch) return { blocked: await J.block(t.key, PROVENANCE_MISMATCH, `${o.op_id}: ${v.mismatch}`, { op_id: o.op_id }) };
      if (v.usable) so = { op: o, artifact: v.artifact };
      else attempts.push({ op_id: o.op_id, outcome: o.result?.outcome ?? null, why: v.why });
    }
  }
  if (so === null) return { blocked: await J.block(t.key, 'second_opinion_unavailable', `no approved second-opinion route produced a usable review (${attempts.map((a) => `${a.op_id}: ${a.why}`).join('; ')})`, { attempts }) };
  // no Block remains for this step: launch what is due
  const started = [];
  let primaryWait = null;
  if (!primaryLeg()) {
    const now = ctx.deps.now(), at = pNotRun?.result?.at, wait = Math.min(HOLD_RETRY_MAX_MS, HOLD_RETRY_BASE_MS * 2 ** Math.min(Math.max(pk - 2, 0), 20));
    if (pk > 1 && Number.isFinite(at) && now < at + wait) primaryWait = { held: 'transient', cause: 'review_leg_not_run', attempts: pk, retry_after_ms: at + wait - now, op_id: pNotRun.op_id };
    else started.push(await launch(J, ctx, t, { op: `${prefix}.primary`, gen: pGen, bound: AGENT_BOUND_MS, route: primaryRoute, nodeId: `${prefix}-primary`,
      prompt: reviewPrompt(t, 'primary', kind, rx, facts) }));
  }
  if (soLaunch !== null) started.push(await launch(J, ctx, t, { op: `${prefix}.${soName(soLaunch)}`, gen: rx, bound: null, route: soRoute(soRoutes[soLaunch]), requested: requestedOf(soRoutes[soLaunch]),
    nodeId: `${prefix}-${soName(soLaunch)}`, prompt: reviewPrompt(t, 'second', kind, rx, facts) }));
  if (primaryWait && !started.length) return primaryWait;
  if (started.length) return { dispatched: started };
  const p = primaryLeg();
  if (live(p) || so === 'live') return { waiting: 'review legs live' };
  if (p.result?.outcome !== 'ran') return { blocked: await J.block(t.key, p.result?.code ?? 'review_leg_failed', `${p.op_id} ended ${p.result?.outcome}`, { op_id: p.op_id }) };
  const artifacts = { primary: agentJson(p), second_opinion: so.artifact };
  if (!isObj(artifacts.primary)) return { blocked: await J.block(t.key, 'review_leg_unreadable', 'a review leg left no JSON artifact', { op_id: p.op_id }) };
  // provenance of the collected second opinion, recorded on the collect op (never a cross-provider claim for one provider)
  const provenance = { second_opinion: so.artifact.route, same_provider: so.op.launched.provider === primaryPlan.provider, second_opinion_op: so.op.op_id };
  if (kind === 'confirmation') return collect(J, ctx, t, { prefix, kind, rx, input: { kind, review_execution: rx, ...artifacts }, provenance }); // gate.mjs confirm(): no reconciliation
  const r = leg('reconcile');
  if (!r) return { dispatched: [await launch(J, ctx, t, { op: `${prefix}.reconcile`, gen: rx, bound: AGENT_BOUND_MS, route: primaryRoute, nodeId: `${prefix}-reconcile`,
    prompt: reviewPrompt(t, 'reconcile', kind, rx, facts, artifacts) })] };
  if (live(r)) return { waiting: 'reconcile leg live' };
  const input = r.result?.outcome === 'ran' ? agentJson(r) : null;
  // the reconciler may add the reconciliation, never replace what the reviewers wrote
  if (!isObj(input) || input.kind !== kind || input.review_execution !== rx
    || JSON.stringify(input.primary) !== JSON.stringify(artifacts.primary) || JSON.stringify(input.second_opinion) !== JSON.stringify(artifacts.second_opinion))
    return { blocked: await J.block(t.key, 'review_input_invalid', 'the reconciled gate input is missing, of another execution, or altered a reviewer artifact', { op_id: r.op_id }) };
  // only the review gate's own input fields reach it (an unknown key is the gate's bad_input usage error)
  const fields = Object.fromEntries(Object.entries(input).filter(([k]) => GATE_FIELDS.review.includes(k) && k !== 'repair_prompt_file'));
  return collect(J, ctx, t, { prefix, kind, rx, input: { ...fields, ...(generation ? { generation } : {}) }, provenance }); // PR-4b: names the generation
}

/** The fixed findings of an original FAIL input (reconciliation disposition `fix`), from both reviewers. */
function fixFindings(input) {
  const disp = Array.isArray(input.reconciliation?.dispositions) ? input.reconciliation.dispositions : [];
  const fixed = (f, primary) => disp.some((d) => isObj(d) && d.finding_id === f.id && d.disposition === 'fix' && (primary ? d.source === 'primary' : d.source !== 'primary'));
  return [...(input.primary?.findings ?? []).filter((f) => isObj(f) && fixed(f, true)).map((f) => ({ source: 'primary', ...f })),
    ...(input.second_opinion?.findings ?? []).filter((f) => isObj(f) && fixed(f, false)).map((f) => ({ source: 'second_opinion', ...f }))];
}

/**
 * The supervisor-owned, finding-bound repair brief of an actionable original FAIL (engine-gates: an accepted FAIL that opens a
 * repair needs `repair_prompt_file`). Written once in the run directory from the collected findings; deterministic bytes.
 * The NODE line names the repair (the repair writer's prompt id). UNQUALIFIED: the brief text for a real repair writer.
 */
function repairBrief(t, rx, findings) {
  return [`NODE=repair-${rx}`, `# ship-ticket repair brief: ${t.key} ${t.run_id}, review_execution ${rx}`,
    'Fix exactly these review findings, inside the paths they name; change nothing else.',
    ...findings.map((f) => `- ${f.source} ${f.id}: ${JSON.stringify(f)}`), ''].join('\n');
}

/**
 * Collect one review execution exactly once: the engine's review chain is probed first; otherwise `gate review` runs as an
 * ADMITTED, DETACHED engine launch op (pid/pgid/leader_start/deadline persisted before the release byte, never a spawnSync
 * under the journal lock) and the classifier reads the chain or a logged refusal. A nothing-ran outcome (run lock held,
 * usage refusal, wrapper failure, kill) is re-tried under `<rx>.r<k>`: a held lock or an uncoded cause waits (paced), and the
 * same CODED refusal twice in a row at the current seq is diagnosed (`recover`), never parked or Blocked by a count (D11).
 */
async function collect(J, ctx, t, { prefix, kind, rx, input, provenance }) {
  const repo = ctx.repo(t);
  if (inChain(ctx.deps.readState(t), { rx, kind })) return { collected: 'in_chain' };
  const seq = seqOf(ctx.deps.readState(t));
  const g = launchGen(J, repo, t.key, prefix, rx, seq); // rx is constant: only a repeat at the CURRENT seq is identical
  const prior = J.op(opId(repo, t.key, prefix, g.gen));
  if (prior?.state === 'recorded') {
    if (prior.result?.outcome === 'collected') return { collected: prior.op_id };
    // a FALLBACK second opinion the real gate refused: the approved routes are spent, so the ticket alone is Blocked (never parked forever)
    if (prior.second_opinion_op && !prior.second_opinion_op.endsWith(`:${prefix}.second:${rx}`))
      return { blocked: await J.block(t.key, 'second_opinion_unavailable', `the gate refused the fallback second opinion ${prior.second_opinion_op}: ${prior.result?.code ?? 'refused'}`, { op_id: prior.op_id, gate_code: prior.result?.code ?? null }) };
    return { parked: 'gate_refused', op_id: prior.op_id, code: prior.result?.code ?? null };
  }
  if (!prior && g.stuck) return recover(J, ctx, t, ctx.deps.readState(t), repeatOf(prefix, g, seq)); // D11: diagnose, never stop
  const wait = prior ? null : heldWait(ctx, g);
  if (wait) return wait;
  let full = input;
  if (kind === 'original' && input.primary?.outcome === 'FAIL') {
    const findings = fixFindings(input);
    if (findings.length) {
      const brief = opFiles(ctx.deps.runDir(t), opId(repo, t.key, prefix, rx)).brief;
      mkdirSync(dirname(brief), { recursive: true });
      if (!existsSync(brief)) writeFileSync(brief, repairBrief(t, rx, findings), { mode: 0o600 });
      full = { ...input, repair_prompt_file: brief };
    }
  }
  return { collecting: await launch(J, ctx, t, { op: prefix, gen: g.gen, argv: engineArgv('gate review', t), bound: GATE_BOUND_MS, input: full, collect: { rx, kind }, record: provenance }) };
}

// ---------------------------------------------------------------------------------------------------- recovery (§7.1)

/**
 * After two failed rounds: one RCA op (routed agent task); its record decides succession (PR-4b) or ticket-local Blocked.
 * D11: the same diagnosis handles an identical repeat (`repeat`, from repeatOf: the same nothing-ran cause twice at one engine
 * seq): its own RCA op, then the different path it names, or a Block carrying the RCA record and the failure as evidence.
 */
async function recover(J, ctx, t, S, repeat = null) {
  const rx = repeat ? repeat.key : (S?.review_chain ?? []).filter((r) => r.kind === 'original').at(-1)?.review_execution ?? 'rx';
  // An RCA op that did NOT run (a provider failure, a kill) is re-launched under the next generation of the rca op, paced like
  // a wait (RCA-D11-ROUND3), for the repeat RCA and the two-review-rounds RCA alike: still ONE verdict per review execution
  // (the same succeed.<rx> key; failedRounds untouched). A REFUSED route is an authorization condition: Blocked with it.
  const failure = repeat ? { failure: { op: repeat.op, cause: repeat.cause, seq: repeat.seq, ops: repeat.ops } } : {};
  let gen = rx, notRun = null, k = 0;
  for (let o0 = J.op(opId(ctx.repo(t), t.key, 'rca', gen)); o0?.state === 'recorded' && !agentAnswered(o0); o0 = J.op(opId(ctx.repo(t), t.key, 'rca', gen))) {
    if (o0.result?.outcome === 'refused')
      return { blocked: await J.block(t.key, o0.result.code ?? 'rca_route_refused', `RCA ${o0.op_id}: its route was refused (${o0.result.reason ?? o0.result.code})`, { op_id: o0.op_id, ...failure }) };
    notRun = o0; k += 1; gen = `${rx}.r${k}`;
  }
  if (notRun && k > 1 && !J.op(opId(ctx.repo(t), t.key, 'rca', gen))) { // the first re-launch at once, then paced like a hold
    const now = ctx.deps.now(), at = notRun.result?.at, wait = Math.min(HOLD_RETRY_MAX_MS, HOLD_RETRY_BASE_MS * 2 ** Math.min(k - 2, 20));
    if (Number.isFinite(at) && now < at + wait) return { held: 'transient', cause: 'rca_not_run', attempts: k, retry_after_ms: at + wait - now, op_id: notRun.op_id };
  }
  const id = opId(ctx.repo(t), t.key, 'rca', gen);
  const o = J.op(id);
  // the earlier analyses of the same op (other seqs): their different paths, so a repeated one is no different path
  const earlier = repeat ? opsOf(J, t.key).filter((x) => x.op === 'rca' && x.op_id !== id && x.gen.startsWith(`${repeat.op}.`) && x.result?.outcome === 'ran')
    .map((x) => agentJson(x)).filter(isObj).map((x) => ({ hypothesis: String(x.hypothesis ?? ''), differs: String(x.differs ?? ''), path: x.path })) : [];
  if (!o) {
    const findings = (S?.review_chain ?? []).filter((r) => r.outcome === 'FAIL').map((r) => ({ kind: r.kind, review_execution: r.review_execution, fix_findings: r.fix_findings ?? [], candidate_id: r.candidate_id ?? null }));
    const prompt = [`# ship-ticket root-cause analysis: ${t.key} ${t.run_id}`, repeat
      ? `${repeat.op} was refused twice by the engine with the same code ${repeat.cause} at engine seq ${repeat.seq} (ops ${repeat.ops.join(', ')}): the supervisor never repeats it unchanged. Diagnose the cause and name a different recovery path.${earlier.length ? ` Earlier analyses of this op and the paths they tried (a path repeated here is no different path): ${JSON.stringify(earlier)}.` : ''}`
      : `Two review rounds failed on ${rx}. Findings: ${JSON.stringify(findings)}.`,
      'Reply with ONLY JSON { "hypothesis": string, "evidence": [string], "differs": string (what the new path changes vs the failed approach and why the evidence supports it), "path": "succession" | "blocked" }.', ''].join('\n\n');
    return { rca: await launch(J, ctx, t, { op: 'rca', gen, bound: AGENT_BOUND_MS, nodeId: 'rca', prompt,
      route: { provider: S?.config?.provider, modelMap: S?.config?.modelMap ?? {}, billing: S?.config?.billing } }) };
  }
  if (live(o)) return { waiting: 'rca live' };
  const rca = o.result?.outcome === 'ran' ? agentJson(o) : null;
  if (!isObj(rca)) return { blocked: await J.block(t.key, 'rca_unreadable', `RCA ${id} left no readable record`, { op_id: id, ...failure }) };
  const wants = [rca.event, ...(Array.isArray(rca.authority) ? rca.authority : [])].filter((e) => AUTHORITY_EVENTS.includes(e));
  if (wants.length) return { blocked: await requestAuthority(J, t.key, wants[0], `RCA ${id} proposes an authority event`) };
  const record = { hypothesis: String(rca.hypothesis ?? ''), evidence: Array.isArray(rca.evidence) ? rca.evidence.map(String) : [], differs: String(rca.differs ?? ''), path: rca.path };
  const repeated = earlier.some((x) => x.differs.trim() === record.differs.trim());
  if (record.path !== 'succession' || !record.differs.trim() || !record.evidence.length || repeated)
    return { blocked: await J.block(t.key, 'recovery_no_different_path', repeated ? 'the RCA repeats a path an earlier analysis already tried' : 'the RCA names no different, evidence-backed path',
      { op_id: id, rca: record, ...failure, ...(repeated ? { earlier } : {}) }) };
  // D11 (RCA-D11-ROUND5): a succession call the engine refused BEFORE doing anything because its run lock was held is
  // proven no effect: recorded nothing_ran and re-tried under the next generation of the succeed op (a wait, never a Block)
  let sgen = rx;
  for (let k = 1; J.op(opId(ctx.repo(t), t.key, 'succeed', sgen))?.result?.outcome === 'nothing_ran'; k++) sgen = `${rx}.r${k}`;
  const sid = opId(ctx.repo(t), t.key, 'succeed', sgen);
  const s = J.op(sid);
  if (s?.state === 'recorded') return { succeeded: s.result };
  if (s) return { waiting: 'succession unsettled' }; // settle() resolves an interrupted call (ambiguous, bounded)
  await J.intent({ op_id: sid, ticket: t.key, kind: 'call', op: 'succeed', gen: sgen, rx, rca_op: id });
  try {
    const result = await ctx.deps.succeed(t, record);
    await J.move(sid, 'recorded', { result: { outcome: 'succeeded', ...(isObj(result) ? { detail: result } : {}) } });
    return { succeeded: J.op(sid).result };
  } catch (e) {
    if (LOCK_CODES.has(e.code) || (!e.refusal && !e.ambiguous)) { // nothing took effect: a lock wait, or transient by default
      await J.move(sid, 'recorded', { result: { outcome: 'nothing_ran', cause: e.code ?? 'succession_failed', at: ctx.deps.now() } });
      return { held: LOCK_CODES.has(e.code) ? 'run_lock' : 'transient', cause: e.code ?? null, op_id: sid };
    }
    if (e.ambiguous) { // the record call may have taken effect and has no direct probe: never replayed, Blocked with that evidence
      await J.move(sid, 'ambiguous', { why: `the succession record call ended without a result (${e.code})` });
      return { blocked: await J.block(t.key, 'ambiguous_unresolved', `op ${sid}: the succession record call may have taken effect (${e.message}); it is never repeated`, { op_id: sid, evidence: 'no_direct_probe', rca: record, ...failure }) };
    }
    await J.move(sid, 'recorded', { result: { outcome: 'refused', code: e.code ?? 'succession_failed' } });
    return { blocked: await J.block(t.key, e.code ?? 'succession_failed', e.message, { op_id: id, rca: record, ...failure }) };
  }
}

/**
 * RCA-D11-ROUND6: the ONE classifier of a failure caught at the tick or settle boundary, by the CAUSE it carries: a
 * DETERMINISTIC environment errno (ENOENT, EACCES, EPERM, ENOEXEC, ENOTDIR: engine-io DETERMINISTIC_ERRNO) Blocks that
 * ticket with the error attached (concrete evidence); everything else (a transient errno, a signal, an internal error) is
 * TRANSIENT: the ticket stays as it was, the failure is reported in the tick output, the next tick retries.
 */
async function boundaryFailure(J, ticket, e, extra = {}) {
  const errno = errnoOf(e), reason = String(e?.message ?? e).slice(0, 300);
  if (deterministicErrno(e) && ticket) return { blocked: await J.block(ticket, `env_${errno.toLowerCase()}`, reason, { ...extra, evidence: { errno, message: reason } }) };
  return { transient: errno ?? e?.code ?? 'error', reason };
}

// ---------------------------------------------------------------------------------------------------- one ticket

async function stepTicket(J, ctx, t) {
  const { deps } = ctx;
  const ops = opsOf(J, t.key);
  // PR-6a: a publication op that is WAITING (re-armed at intent, no pid) is not live work: its decision is publishStep's
  const busy = (o) => live(o) && !(sameOpRetry(o) && o.state === 'intent' && !o.pid && (o.wait || o.failures)); // PR-6b: a waiting merge op too
  if (ops.some(busy)) return { skipped: 'op_live', ops: ops.filter(busy).map((o) => o.op_id) };
  const S = deps.readState(t);
  // D11 (RCA-D11-ROUND4): a review execution whose two-rounds RCA already led to a recorded succession is recovered: the
  // FAILs up to it do not re-enter recover() (the run continues on the new generation). Every FAIL after it counts again,
  // never reset, so two new FAILs require a new RCA (the two-failed-review-rounds rule, unchanged).
  const recovered = new Set(ops.filter((o) => o.op === 'succeed' && o.result?.outcome === 'succeeded').map((o) => o.rx ?? o.gen));
  const chain = S?.review_chain ?? [], upTo = chain.findLastIndex((r) => recovered.has(r.review_execution));
  const advanced = upTo >= 0 && chain.slice(upTo + 1).some((r) => r.kind === 'original'); // the generation's fresh review exists
  const rounds = failedRounds(advanced ? { review_chain: chain.slice(upTo + 1) } : S);
  if (rounds >= MAX_FAILED_ROUNDS) {
    // the recovered execution's succession opened a review-renewing generation (PR-4b): its ONE fresh original review is the
    // continuation (engine-succession.mjs generationReview), dispatched like any review; otherwise the recovery result stands
    const gen = upTo >= 0 && !advanced ? (S?.succession?.generations ?? []).at(-1) : null;
    if (gen?.review_required && !gen.renewed?.review) {
      const n0 = await deps.next(t, null);
      return review(J, ctx, t, S, { kind: 'original', rx: `${chain[upTo].review_execution}-g${gen.g}`, facts: n0?.facts ?? {}, generation: gen.g });
    }
    return recover(J, ctx, t, S); // §7.1: the loop ends; never a third review, never a stale drive
  }
  const lastDrive = ops.filter((o) => o.op === 'drive' && o.result?.out && existsSync(o.result.out)).sort((a, b) => genSeq(b.gen) - genSeq(a.gen))[0];
  const n = await deps.next(t, lastDrive?.result.out);
  const engineRun = async (cmd, input) => {
    const op = cmd === 'drive' ? 'drive' : `gate.${cmd.split(' ')[1]}`;
    if (!LAUNCHED.includes(cmd)) return { parked: `${cmd}_not_supervised` };
    const base = `s${seqOf(S)}`;
    const g = launchGen(J, ctx.repo(t), t.key, op, base);
    const gen = g.gen;
    const prior = J.op(opId(ctx.repo(t), t.key, op, gen));
    if (!prior && g.stuck) return recover(J, ctx, t, S, repeatOf(op, g, seqOf(S))); // D11: an identical repeat is diagnosed, never a stop
    // already ran at this engine state: no blind re-run. Parked (recomputed every tick) until the engine state moves.
    if (prior?.state === 'recorded') return { parked: 'no_progress', op_id: prior.op_id, outcome: prior.result?.outcome ?? null };
    const wait = prior ? null : heldWait(ctx, g);
    if (wait) return wait;
    return { launched: await launch(J, ctx, t, { op, gen, argv: engineArgv(cmd, t), bound: cmd === 'drive' ? DRIVE_BOUND_MS : GATE_BOUND_MS, input }) };
  };
  // the supervised `mark failed->pending` of a transient node failure (above): an engine op like any other, at this seq
  async function engineRunMark(node, reason) {
    const base = `s${seqOf(S)}`;
    const g = launchGen(J, ctx.repo(t), t.key, 'mark', base);
    const prior = J.op(opId(ctx.repo(t), t.key, 'mark', g.gen));
    if (!prior && g.stuck) return recover(J, ctx, t, S, repeatOf('mark', g, seqOf(S)));
    if (prior?.state === 'recorded') return { parked: 'no_progress', op_id: prior.op_id, outcome: prior.result?.outcome ?? null };
    const wait = prior ? null : heldWait(ctx, g);
    if (wait) return wait;
    return { marking: await launch(J, ctx, t, { op: 'mark', gen: g.gen, bound: GATE_BOUND_MS, record: { node },
      argv: engineArgv('mark', t, ['--node', node, '--transition', 'failed->pending', '--reason', `supervisor: retry after a transient failure (${reason})`]) }) };
  }
  if (n.action === 'run') {
    if (n.command.cmd === 'init') return { parked: 'init_not_supervised' }; // init binds the owner START and the DAG file: the owner starts the run
    return engineRun(n.command.cmd, n.command.input);
  }
  if (n.action === 'dispatch') {
    const kind = n.command.input?.kind ?? 'original';
    const rx = n.command.input?.review_execution ?? 'rx-1';
    if (kind === 'original' && (S?.review_chain ?? []).length) return requestAuthority(J, t.key, 'RETRY', 'a new original review after one already ran');
    return review(J, ctx, t, S, { kind, rx, facts: n.facts ?? {} });
  }
  // stop
  if (n.code === 'acceptance_unknown' && n.facts?.settle_with?.cmd) return engineRun(n.facts.settle_with.cmd, n.facts.settle_with.input);
  // ---- PR-6a publication, then PR-6b merge (begin): replaces the PR-5 record "prevented: merge executor not implemented" ----
  if (n.code === 'owner_publish') {
    // nextStep is fresh this tick; publishStep reads only the journal until its ops are recorded, then hands over its record
    if (ctx.publication !== 'pull_request') return mergeStep(J, ctx, t, S, null);
    const p = await publishStep(J, ctx, t, S, n, SUP); // PR-6a: push + PR (never a merge)
    return p.published ? mergeStep(J, ctx, t, S, p.published) : p;
  }
  // ---- PR-6a / PR-6b (end) ----
  if (['review_terminal', 'review_fail_no_repair', 'confirmation_fail', 'candidate_moved'].includes(n.code)) return requestAuthority(J, t.key, 'RETRY', `review stop ${n.code}`);
  // D11 (RCA-D11-ROUND3): a node failed for a PROVIDER or INFRASTRUCTURE reason (the engine's TRANSIENT_REASON) is retried,
  // never parked: the supervisor launches the existing `mark failed->pending` (always accepted for such a reason), paced like
  // a wait across this node's consecutive marks (the first at once). A deterministic failure stays the engine's stop.
  // (RCA-D11-ROUND4: a final-review repair too, and a transient ownership_unavailable: mark clears that node's judgments)
  const TRANSIENT_STOPS = ['node_failed', 'repair_failed', 'ownership_unavailable', 'drive_judgment'];
  const transientItem = (k) => [S?.nodes?.[k], (S?.repairs ?? []).find((r) => r.id === k && r.kind === 'review')].find((x) => x?.state === 'failed' && TRANSIENT_REASON.test(x.reason ?? ''));
  if (TRANSIENT_STOPS.includes(n.code) && (S?.judgments ?? []).every((j) => ['node_failed', 'repair_failed', 'ownership_unavailable'].includes(j.code) && (!j.node || transientItem(j.node)))) {
    const failedRepair = (S?.repairs ?? []).find((r) => r.kind === 'review' && r.state === 'failed' && TRANSIENT_REASON.test(r.reason ?? ''))?.id;
    const id = Object.keys(S?.nodes ?? {}).find((k) => S.nodes[k].state === 'failed' && TRANSIENT_REASON.test(S.nodes[k].reason ?? '')) ?? failedRepair;
    const item = id ? (S.nodes?.[id] ?? (S.repairs ?? []).find((r) => r.id === id)) : null;
    if (id) {
      // paced per TICKET (Opus R3-MAJOR-1): every transient mark since the ticket's last drive that ended without a judgment
      // counts toward the same backoff, whichever node it marked (one outage failing several nodes is one wait)
      const seqOps = opsOf(J, t.key).filter((o) => (o.op === 'mark' || o.op === 'drive') && o.state === 'recorded').sort((a, b) => genSeq(a.gen) - genSeq(b.gen) || (a.op === 'drive') - (b.op === 'drive'));
      const marks = seqOps.filter((o) => o.op === 'mark' && o.result?.outcome === 'ran');
      let k = 0;
      for (let i = seqOps.length - 1; i >= 0; i--) {
        const o = seqOps[i];
        if (o.op === 'mark') { if (o.result?.outcome === 'ran') k += 1; continue; }
        const d = o.result?.out ? readJsonFile(o.result.out) : null;
        if (o.result?.outcome === 'ran' && !(isObj(d) && d.outcome === 'judgment')) break; // a drive that progressed resets the backoff
      }
      const at = marks.at(-1)?.result?.at, now = deps.now(), wait = Math.min(HOLD_RETRY_MAX_MS, HOLD_RETRY_BASE_MS * 2 ** Math.min(Math.max(k - 1, 0), 20));
      if (k > 0 && Number.isFinite(at) && now < at + wait) return { held: 'transient', cause: item.reason, node: id, attempts: k, retry_after_ms: at + wait - now };
      return engineRunMark(id, item.reason);
    }
  }
  // Every other stop is the engine's own state (owner, judgment, unknown, refused, no_progress): PARKED, not journal-Blocked.
  // It is recomputed from the engine every tick (nothing to unblock by hand); the ticket holds its dependents, others continue.
  return { parked: n.code ?? 'stopped', stop_class: n.stop_class ?? null };
}
const genSeq = (g) => Number(/^s(\d+)/.exec(String(g))?.[1] ?? -1);
/**
 * Ops whose proven-no-effect retries re-run the SAME op (PR-6a rearm; owner D11): a publication op (not its probes) and the
 * merge op (PR-6b; not its probes or the read-only validate). Their launch failures count consecutively (publishLaunchFailed).
 */
const sameOpRetry = (o) => (o.spec_kind === 'publish' && !o.probe_of) || (o.spec_kind === 'direct' && o.op === MERGE_OP);
/** The launch protocol handed to the publication ops (publish-ops.mjs), so they reuse it instead of a second one. */
const SUP = Object.freeze({ launch, opFiles });

// ---------------------------------------------------------------------------------------------------- tick

/** One tick. Returns { code, out }. */
export async function tick({ manifestPath, stateDir = DEFAULT_STATE_DIR() }, depsIn = {}) {
  const deps = withDefaults(depsIn);
  const w = loadWave(manifestPath, deps);
  if (!w.ok) return { code: 2, out: { schema: SUPERVISOR_SCHEMA, outcome: 'refused', code: w.code, problems: w.problems } };
  const paths = journalPaths(stateDir, w.manifest.wave_id);
  mkdirSync(paths.dir, { recursive: true });
  const byKey = new Map(w.manifest.tickets.map((t) => [t.key, t]));
  const repos = new Map();
  const ctx = { deps, strategy: w.merge_strategy, secondRoutes: w.second_routes, publication: w.publication, ticket: (k) => byKey.get(k) ?? null,
    manifest: w.manifest, launch, act, // manifest/launch/act: PR-6b merge-ops
    repo: (t) => { if (!repos.has(t.key)) repos.set(t.key, deps.repoOf(t)); return repos.get(t.key); } };
  try {
    return await withJournal(paths, w.manifest.wave_id, async (J) => {
      const info = processInfo(process.pid);
      J.doc.tick = { pid: process.pid, start_identity: info.startTime ?? null, deadline: armRecord(TICK_BOUND_MS, deps.armClock ?? undefined) };
      if (w.partial && J.doc.binding?.manifest_digest !== w.digest) {
        J.doc.tick = null; await J.commit();
        return { code: 2, out: { schema: SUPERVISOR_SCHEMA, outcome: 'refused', code: 'wave_unapproved', unbound: w.unbound, reason: 'a wave starts only fully bound' } };
      }
      // PR-6a: `publication` joins the binding only when authorized, so a manifest without the key binds exactly as PR-5b
      if (!J.doc.binding) J.doc.binding = { manifest_digest: w.digest, merge_strategy: w.merge_strategy, review_routes: w.review_routes, ...(w.publication !== 'none' ? { publication: w.publication } : {}) };
      else if (J.doc.binding.manifest_digest !== w.digest || J.doc.binding.merge_strategy !== w.merge_strategy
        || JSON.stringify(J.doc.binding.review_routes ?? null) !== JSON.stringify(w.review_routes) || (J.doc.binding.publication ?? 'none') !== w.publication) {
        J.doc.tick = null; await J.commit();
        return { code: 2, out: { schema: SUPERVISOR_SCHEMA, outcome: 'refused', code: 'wave_plan_changed', reason: 'the manifest (its merge strategy, review routes or publication) changed since this wave started: a plan change is the owner\'s' } };
      }
      await J.commit('after-tick-start');
      const out = { schema: SUPERVISOR_SCHEMA, outcome: 'ticked', wave_id: w.manifest.wave_id, merge_strategy: w.merge_strategy, settled: [], tickets: {} };
      for (const o of Object.values(J.doc.ops).filter(live)) {
        // RCA-D11-ROUND6: an exception at the settle boundary is TRANSIENT by default (the op stays as it was; the next tick
        // settles it again); a Block comes only from an explicit, evidence-carrying decision, never from a caught exception
        try { const s = await settle(J, ctx, o); out.settled.push({ op_id: o.op_id, state: s?.state ?? null }); }
        catch (e) { out.settled.push({ op_id: o.op_id, state: o.state, ...(await boundaryFailure(J, o.ticket, e, { op_id: o.op_id })) }); }
      }
      const nodes = w.manifest.tickets.map((t) => {
        let state;
        if (J.doc.blocked[t.key]) state = 'failed';
        else if (J.doc.ship_ready[t.key]) state = nodeStateOf(J.doc.ship_ready[t.key]); // PR-6b: merged | waiting_owner (needs-owner-authority) | ship_ready
        else if (w.unbound[t.key]) state = 'waiting_owner'; // its plan binding fails now (ticket-local): parked, others continue
        else { try { state = deps.readTicket(t).state; } catch { state = 'corrupt'; } }
        return { id: t.key, deps: t.deps, dep_mode: t.dep_mode, state, owner_required: t.owner_required === true, class: 'heavy', priority: t.priority ?? 0, owns: t.owns ?? [] };
      });
      const { decisions, ready } = evaluateReadiness(nodes);
      out.decisions = Object.fromEntries(Object.entries(decisions).map(([k, d]) => [k, d.state]));
      // PR-6a: a ticket the ENGINE already reports ship_ready (its SHIP_READY reached the plan's RUN-STATE, so readiness counts
      // it as done for its dependents) is still stepped for publication when the wave authorizes it, until the journal records
      // it ship-ready (published) or Blocked. Without publication this pass is empty: the PR-5 behaviour is unchanged.
      const publishable = ctx.publication === 'pull_request'
        ? nodes.filter((x) => x.state === 'ship_ready' && !J.doc.ship_ready[x.id] && !J.doc.blocked[x.id]).map((x) => x.id) : [];
      for (const key of [...admissionOrder(nodes, ready), ...publishable]) {
        // RCA-D11-ROUND6: the same at the tick boundary: an exception or IO/spawn error while stepping a ticket (a state read,
        // a spawn) leaves the ticket as it was and is retried at the next tick (the tick cadence paces it); never a Block
        try { out.tickets[key] = await stepTicket(J, ctx, byKey.get(key)); }
        catch (e) { out.tickets[key] = await boundaryFailure(J, key, e); }
      }
      out.blocked = J.doc.blocked;
      if (w.partial) out.unbound = w.unbound;
      J.doc.tick = null;
      await J.commit();
      return { code: 0, out };
    }, { hooks: deps.hooks });
  } catch (e) {
    if (e.code === 'journal_busy') return { code: 0, out: { schema: SUPERVISOR_SCHEMA, outcome: 'busy', reason: e.message } };
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------- sweep

/** One sweep: engine reconcile per run, then the journal's own duration records (lock-free read; D10: telemetry, never a signal). */
export async function sweep({ manifestPath, stateDir = DEFAULT_STATE_DIR() }, depsIn = {}) {
  const deps = withDefaults(depsIn);
  const w = loadWave(manifestPath, deps, { routes: false });
  if (!w.ok) return { code: 2, out: { schema: SUPERVISOR_SCHEMA, outcome: 'refused', code: w.code } };
  const paths = journalPaths(stateDir, w.manifest.wave_id);
  const doc = readJournal(paths, w.manifest.wave_id);
  const out = { schema: SUPERVISOR_SCHEMA, outcome: 'swept', reconcile: {}, ops: {}, tick: null, measurement: 'qualified' };
  for (const t of w.manifest.tickets) {
    if (!deps.readState(t)?.durable) { out.reconcile[t.key] = 'no_durable_run'; continue; }
    const r = deps.reconcile(t);
    out.reconcile[t.key] = r.timed_out ? 'timed_out' : r.status;
  }
  const clock = resolveSweepClock(deps.sweepClock);
  if (!clock) out.measurement = 'unqualified: MEASUREMENT_QUALIFIED is false (G0), nothing measured';
  // D10: duration telemetry only. Each live op (and the running tick) is reported with its measured duration against its
  // recorded estimate; nothing is signalled, killed or settled because of elapsed time.
  const seenOf = (rec) => { const seen = observe(structuredClone(rec), clock); return seen.boot_ended ? 'boot_ended' : { charged_ms: seen.charged_ms, estimate_ms: rec.limit_ms ?? null }; };
  for (const o of Object.values(doc.ops)) {
    if (!live(o) || !o.pgid || !o.deadline) continue;
    out.ops[o.op_id] = clock ? seenOf(o.deadline) : 'unmeasured';
  }
  if (doc.tick?.deadline) out.tick = clock ? seenOf(doc.tick.deadline) : 'unmeasured';
  return { code: 0, out };
}

// ---------------------------------------------------------------------------------------------------- launchd (LaunchAgents)

// launchd starts jobs with a minimal PATH (no nvm/Homebrew node): bake the absolute interpreter and a PATH that still finds
// git, gh and the provider CLIs; XML-escape every value (adapted from scripts/autoupdate.mjs jobEnv/xml, not its updater job).
const xml = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function jobEnv(home) {
  const nodeBin = process.execPath;
  const path = [dirname(nodeBin), join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    .filter((p, i, a) => a.indexOf(p) === i).join(':');
  return { nodeBin, path };
}
export const label = (waveId, job) => `com.ai-skills.ship-ticket.supervisor.${waveId}.${job}`;
export const INTERVALS = Object.freeze({ tick: 120, sweep: 60 });

/**
 * The plist of one job. No KeepAlive (one-shot jobs on StartInterval, E-6): launchd starts no second instance while one runs
 * and skips firings missed while asleep (man launchd.plist). No StandardOutPath/StandardErrorPath (launchd opens them before
 * the process starts; see scripts/autoupdate.mjs). AbandonProcessGroup true: launchd does not kill the job's process group
 * when it exits; the launched work runs in groups of its own anyway (startLauncher), so this is NOT an enforcement mechanism.
 */
export function plistXml({ waveId, job, manifestPath, stateDir, home, workdir }) {
  const { nodeBin, path } = jobEnv(home);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label(waveId, job))}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodeBin)}</string>
    <string>${xml(join(HERE, 'supervisor.mjs'))}</string>
    <string>${xml(job)}</string>
    <string>--wave</string>
    <string>${xml(manifestPath)}</string>
    <string>--state-dir</string>
    <string>${xml(stateDir)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(path)}</string><key>HOME</key><string>${xml(home)}</string></dict>
  <key>WorkingDirectory</key><string>${xml(workdir)}</string>
  <key>StartInterval</key><integer>${INTERVALS[job]}</integer>
  <key>RunAtLoad</key><true/>
  <!-- AbandonProcessGroup: launched work lives in its own process groups; this keeps launchd from killing them at job exit. It enforces nothing. -->
  <key>AbandonProcessGroup</key><true/>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
`;
}

/** install/uninstall: print by default; `write` writes or removes ONLY the two label files under <home>/Library/LaunchAgents. Never runs launchctl. */
export function installPlan({ manifestPath, stateDir, home = homedir(), remove = false, write = false }, deps = {}) {
  const w = loadWave(manifestPath, withDefaults(deps), { routes: !remove }); // uninstall never needs valid routes
  if (!w.ok) return { code: 2, out: { outcome: 'refused', code: w.code } };
  const dir = join(home, 'Library', 'LaunchAgents');
  const jobs = ['tick', 'sweep'].map((job) => ({ job, label: label(w.manifest.wave_id, job), path: join(dir, `${label(w.manifest.wave_id, job)}.plist`),
    xml: remove ? null : plistXml({ waveId: w.manifest.wave_id, job, manifestPath, stateDir, home, workdir: dirname(manifestPath) }) }));
  if (write) {
    mkdirSync(dir, { recursive: true });
    for (const j of jobs) { if (remove) { try { unlinkSync(j.path); } catch (e) { if (e.code !== 'ENOENT') throw e; } } else writeFileSync(j.path, j.xml, { mode: 0o644 }); }
  }
  const domain = 'gui/$(id -u)';
  return { code: 0, out: { outcome: write ? (remove ? 'removed' : 'written') : 'dry_run', jobs,
    owner_commands: jobs.map((j) => remove ? `launchctl bootout ${domain}/${j.label}` : `launchctl bootstrap ${domain} ${j.path}`),
    note: write && !remove
      ? 'written, not bootstrapped now: but launchd loads every plist in ~/Library/LaunchAgents at the NEXT LOGIN (RunAtLoad), so a written plan ACTIVATES then; remove it with uninstall --write true if that is not intended. LaunchAgents run only while the owner is logged in (Option A)'
      : 'nothing was written or bootstrapped: writing (--write true) activates the jobs at the next login (RunAtLoad); bootstrapping now is an owner action (H3). LaunchAgents run only while the owner is logged in (Option A)' } };
}

// ---------------------------------------------------------------------------------------------------- CLI

export async function main(argv, deps = {}) {
  const [cmd, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i]?.startsWith('--') ? rest[i].slice(2) : null;
    if (!k || rest[i + 1] === undefined || Object.hasOwn(flags, k) || !['wave', 'state-dir', 'write'].includes(k)) throw Object.assign(new Error(`bad, unknown or repeated flag: ${rest[i]}`), { usage: true });
    flags[k] = rest[i + 1];
  }
  if (!['tick', 'sweep', 'install', 'uninstall'].includes(cmd) || !flags.wave || (flags.write !== undefined && flags.write !== 'true'))
    throw Object.assign(new Error('usage: supervisor.mjs tick|sweep|install|uninstall --wave <manifest> [--state-dir <dir>] [--write true]'), { usage: true });
  const manifestPath = resolve(flags.wave);
  const stateDir = flags['state-dir'] ? resolve(flags['state-dir']) : DEFAULT_STATE_DIR();
  if (!isAbsolute(stateDir)) throw Object.assign(new Error('--state-dir must resolve to an absolute path'), { usage: true });
  if (cmd === 'tick' || cmd === 'sweep') { // decorrelated start (START_JITTER_MS): launchd fires both jobs together at load
    const J = START_JITTER_MS[cmd];
    await (deps.sleep ?? delay)(J.base + Math.floor((deps.random ?? Math.random)() * J.spread));
  }
  if (cmd === 'tick') return tick({ manifestPath, stateDir }, deps); // D10: no in-process time bound
  if (cmd === 'sweep') return sweep({ manifestPath, stateDir }, deps);
  return installPlan({ manifestPath, stateDir, remove: cmd === 'uninstall', write: flags.write === 'true', home: deps.home ?? homedir() }, deps);
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).then(({ code, out }) => { process.stdout.write(JSON.stringify(out, null, 2) + '\n'); process.exitCode = code; },
    (e) => { process.stderr.write(`supervisor: ${e.message}\n`); process.exitCode = e.usage ? 1 : 2; });
}
