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
 * Journal-Blocked (permanent for this wave) is reserved for concrete evidence (D11): a coded refusal (an engine refusal that is
 * not a lock, a refused review route, provenance or independence, a reviewer or RCA output that ran and is unreadable), a
 * refused authority need, the approved second-opinion routes all unusable, an RCA naming no different path, a refused
 * succession. A cause that is the launcher's, the provider's, the host's, a lock's or the file system's is never a Block and
 * never counted: the op is re-attempted, paced (`paced`: supervisor-journal.mjs backoffMs over the ticket's trailing waits).
 * There is no unblock command (owner: a new wave journal).
 * Never drives or repairs a ticket while any op of it is live (a review in flight included). A third review of the same
 * loop is never dispatched: two FAILs in the engine's review_chain route to recovery.
 *
 * LAUNCH OP (supervisor-journal.mjs protocol): intent (op id fixed from persisted state) -> receipt file -> launcher spawned
 * (detached, its own group) -> pid, pgid, leader_start and the persisted deadline committed WHILE STILL AT intent -> release
 * byte -> acted. So an op at intent without a pid was never released (re-acted under the same id); with a pid it is
 * ambiguous (never replayed; the envelope or the group identity settles it, re-probed read-only and paced, never Blocked by a
 * count: D11).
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
 * A hold is never a Block (PR-5b), nor is any other wait (D11): the next attempt is paced (backoffMs), so the journal grows by
 * at most one op per RETRY_MAX_MS per waiting ticket; after HOLD_LONG_MS the tick output flags `long_hold` for the owner, the
 * re-attempts continue.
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
import { startLauncher, RELEASE, groupAlive, commonGitDir, boundary } from './engine-io.mjs';
import { finalMessage } from './worker-report.mjs';
import { groupIdentity, leaderStart, processInfo } from './engine-quiesce.mjs';
import { armRecord, observe, resolveSweepClock } from './lib/deadline.mjs';
import { enginePaths } from './lib/run-placement.mjs';
import { AUTHORITY_EVENTS } from './run-state.mjs';
import { journalPaths, withJournal, readJournal, opId, repoId, coded, backoffMs, retryDue, RETRY_BASE_MS, RETRY_MAX_MS } from './supervisor-journal.mjs';
import { GATE_FIELDS } from './engine-dag.mjs';
import { ADMISSION_HELD_EXIT } from './host-admit.mjs';
import { publishStep, settlePublish, publishIntent, publishCommand, publishLaunchFailed } from './publish-ops.mjs';
import { opResult } from './engine-attempts.mjs';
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
 * D11: a recorded result with `wait: true` (classify, the one place) means the op made no progress for a reason that is not
 * the work's: admission held it, nothing ran (an uncoded exit, a lock, a launcher that never started, a kill), a provider
 * failure of an agent, a lost launcher, or a drive that only re-queued infrastructure failures. It is re-attempted under the
 * next generation `<gen>.r<k>`, paced by `paced`, with no count limit. An older journal's held/nothing_ran without the field
 * reads the same.
 */
const isWait = (r) => r?.wait === true || (r?.wait === undefined && ['held', 'nothing_ran', 'lost', 'timed_out'].includes(r?.outcome));
/** The pace of every re-attempt (supervisor-journal.mjs backoffMs; the names are kept for their readers). */
export const HOLD_RETRY_BASE_MS = RETRY_BASE_MS;
export const HOLD_RETRY_MAX_MS = RETRY_MAX_MS;
export const HOLD_LONG_MS = 24 * 60 * 60 * 1000;
/** PR-5b: tick and sweep start at decorrelated offsets (launchd starts both at load), so lock collisions do not repeat in lockstep. */
export const START_JITTER_MS = Object.freeze({ tick: Object.freeze({ base: 0, spread: 15000 }), sweep: Object.freeze({ base: 20000, spread: 20000 }) });
/** How long a settle waits for a launcher's group to vanish after its envelope before counting a probe. */
const QUIESCE_WAIT_MS = 3000;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
/** D10: outcomes of a finished op that carry a valid result (an agent that exited 0, an engine command that recorded its own). */
const VALID_OUTCOMES = new Set(['ran', 'collected', 'refused']);
const STATUS_SCHEMA = 'ship-ticket-engine-status-v1';
/** Two unsuccessful review rounds on a candidate line end the review/repair loop (§7.1 rule 2). */
export const MAX_FAILED_ROUNDS = 2;
/** The ONLY engine commands the supervisor launches. None of them writes RUN-STATE. */
export const ENGINE_COMMANDS = Object.freeze(['drive', 'gate red', 'gate reassess', 'gate ship-ready', 'gate review', 'reconcile']);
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
 * recover() Blocks the ticket alone; a call that ran nothing (the run lock, no coded answer) throws with `wait` (D11: re-attempted,
 * paced). -> { generation, kind } on success.
 */
export async function succeedViaEngine(t, rca, { run = spawnSync, timeout = SUCCEED_BOUND_MS } = {}) {
  const argv = [RUN_ENGINE, 'succeed', '--repo', t.worktree, '--ticket', t.key, '--run-id', t.run_id];
  const call = (extra) => {
    const r = run(process.execPath, [...argv, ...extra], { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 });
    let out = null;
    try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
    if (r.status === 0 && out?.ok === true) return out;
    // D11: `wait` when nothing took effect for a reason that is not the record's: no coded answer, or the engine's run lock
    throw Object.assign(coded(out?.code ?? (r.error?.code === 'ETIMEDOUT' ? 'succession_timeout' : 'succession_failed'), out?.reasons?.join('; ') ?? (String(r.stderr ?? '').trim() || `run-engine succeed exited ${r.status}`)),
      { wait: typeof out?.code !== 'string' || /^lock_/.test(out.code) });
  };
  const plan = call(['--plan', 'true']).transition;
  const record = { kind: plan.kind, reason: rcaReason(rca), ...(plan.kind === 'base' ? {} : { paths: plan.paths }),
    rca: { differs: rca.differs, evidence: rca.evidence } };
  const dir = mkdtempSync(join(tmpdir(), 'ship-ticket-succeed-'));
  try {
    const file = join(dir, 'record.json');
    writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
    const out = call(['--input', file]);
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
/**
 * Failed review rounds of the engine's review chain on the CURRENT candidate line (original or confirmation FAIL records): on a
 * succession run, the FAILs since the last generation that carries an RCA (PR-4b stamps each accepted review with its
 * generation). The two-round rule is per line: after two FAILs the RCA must name a different, evidence-backed path; the
 * succession it records opens a new line, and two FAILs on that line require a new RCA. A generation without an RCA (a moved
 * base, a mode change) resets nothing, and without succession nothing resets it (never a third repair round of one line).
 */
export const failedRounds = (S) => {
  const line = (S?.succession?.generations ?? []).filter((g) => isObj(g?.rca)).at(-1)?.g ?? 0; // the line the last RCA opened
  return (S?.review_chain ?? []).filter((r) => ['original', 'confirmation'].includes(r.kind) && r.outcome === 'FAIL' && (r.generation ?? 0) >= line).length;
};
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
 * The generation to use for op `op` at `base`: the base, or `<base>.r<k>` after k recorded waits (persisted, deterministic).
 * `last` is the last waiting op. D11: no count is kept; the pace is `paced`'s.
 */
function launchGen(J, repo, key, op, base) {
  let last = null;
  for (let k = 0; ; k++) {
    const gen = k ? `${base}.r${k}` : base;
    const o = J.op(opId(repo, key, op, gen));
    // D9: a drive whose output ended ONLY in an older engine's token judgment did nothing: take the next generation
    if (o?.result?.outcome === 'ran' && op === 'drive' && tokenOnly(o.result.out)) { last = o; continue; }
    if (o?.state !== 'recorded' || !isWait(o.result)) return { gen, last };
    last = o;
  }
}

/**
 * D11: the ONE pace of a ticket's automatic re-attempts (engine ops, review legs, the RCA, the succession call). Its trailing
 * recorded waits (every kind together, by recorded time, so several nodes or legs failing in one outage share one pace) set
 * the wait before the next effect: backoffMs(k) after the last one. Null when the next effect may run now.
 */
function paced(ctx, ops) {
  const rec = ops.filter((o) => o.state === 'recorded' && Number.isFinite(o.result?.at)).sort((a, b) => a.result.at - b.result.at);
  let k = 0;
  while (k < rec.length && isWait(rec[rec.length - 1 - k].result)) k++;
  if (!k) return null;
  const last = rec.at(-1), now = ctx.deps.now();
  if (retryDue(last.result.at, k, now)) return null;
  return { held: last.result.outcome === 'held' ? 'admission' : 'transient', attempts: k, retry_after_ms: last.result.at + backoffMs(k) - now,
    op_id: last.op_id, cause: last.result.cause ?? last.result.code ?? last.result.outcome, long_hold: now - rec[rec.length - k].result.at >= HOLD_LONG_MS };
}

/**
 * Release one launch op that is at intent with no pid: receipt, spawn (own group), pid + identity + deadline committed
 * BEFORE the release byte, release, acted. A failed spawn is recorded (nothing ran).
 */
async function act(J, ctx, o) {
  const { deps } = ctx;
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
  catch (e) { return sameOpRetry(o) ? publishLaunchFailed(J, o, e.code ?? 'refused', e.message, deps.now()) : J.move(o.op_id, 'recorded', { result: classify(ctx, o, { launch_error: { code: e.code ?? 'refused', reason: e.message } }) }); }
  if (!existsSync(f.prompt)) writeFileSync(f.prompt, '', { mode: 0o600 });
  writeFileSync(f.receipt, String(o.attempt), { flag: 'wx', mode: 0o600 });
  await boundary(deps.hooks, 'after-receipt', { op_id: o.op_id });
  const attemptId = `${o.op_id.replace(/[^A-Za-z0-9._-]/g, '_')}.a${o.attempt}`.slice(0, 120);
  const child = deps.startLauncher({ spec, cwd: o.cwd, env, platform: process.platform,
    files: { promptFile: f.prompt, outFile: f.out, envelopeFile: f.envelope, attemptId } });
  child.on('error', () => {});
  child.stdin?.on('error', () => {});
  if (!child.pid) return sameOpRetry(o) ? publishLaunchFailed(J, o, 'spawn_failed', 'the launcher did not start', deps.now()) // PR-6a R3: the SAME op, consecutive count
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
    // D11: a NEW engine, review or RCA effect waits for the ticket's pace (publication and merge ops pace their own re-runs).
    // The callers decide every Block before they launch, so a pace never delays a Block.
    const wait = publish || direct ? null : paced(ctx, opsOf(J, t.key));
    if (wait) return { op_id: id, state: 'paced', ...wait };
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
 * THE classifier of a finished launch (the one place). Every result carries `at` (deps.now: pacing only) and, for an outcome
 * that made no progress for a reason that is not the work's, `wait: true` (D11; see isWait).
 * An agent task: `ran` when it exited 0 and its provider reported no error; otherwise `failed` (a provider failure: a wait).
 * An engine command: decided from the ENGINE'S OWN RECORD, never from the exit code alone:
 *   collect (gate review)  `collected` when the review chain holds this execution; `refused` only when the engine logged a
 *                          review GATE refusal after the launch; otherwise `nothing_ran` (a wait).
 *   drive                  `held` on the admission exit; `ran` when the engine printed its status or its event seq moved (a
 *                          wait when it ended `waiting` with the seq unmoved or after re-queueing infrastructure failures:
 *                          INFRA_RETRY);
 *   gate red|reassess|ship-ready  `held` on the admission exit; `ran` only when the engine RECORDED the decision (a GATE event
 *                          of that gate after the launch);
 *   otherwise nothing took effect: a coded engine refusal that is not a lock (`{ code }` on stdout: worktree_mismatch, a
 *   missing or partial state, ...) is `refused` (deterministic evidence); anything else (its run lock was held, an uncoded or
 *   signal exit, a wrapper failure, a kill) is `nothing_ran`, a wait.
 * A launch that never started (`env.launch_error`): a launcher that did not spawn is `nothing_ran` (a wait) for every kind; a
 * refused launch (the spec threw) is `nothing_ran` for an engine command and a coded `refused` for an agent task (its route
 * was refused: the caller decides, e.g. the next second-opinion route).
 */
function classify(ctx, o, env) {
  const at = ctx.deps.now();
  if (env.launch_error) return o.spec_kind === 'agent' && env.launch_error.code !== 'spawn_failed'
    ? { outcome: 'refused', code: env.launch_error.code, reason: env.launch_error.reason, at }
    : { outcome: 'nothing_ran', cause: env.launch_error.code, reason: env.launch_error.reason, wait: true, at };
  if (o.spec_kind === 'agent') {
    const text = readText(o.files.out);
    const ok = env.exit_code === 0 && text !== null && finalMessage(o.route.provider, text).is_error !== true;
    return { outcome: ok ? 'ran' : 'failed', exit_code: env.exit_code, ...(env.spawn_error ? { spawn_error: String(env.spawn_error) } : {}), out: o.files.out, at,
      ...(ok ? {} : { wait: true }) };
  }
  const t = ctx.ticket(o.ticket);
  const S = t ? ctx.deps.readState(t) : null;
  const out = readJsonFile(o.files.out);
  const coded = isObj(out) && typeof out.code === 'string' ? out.code : null;
  const cause = coded ?? `exit ${env.exit_code ?? env.signal ?? 'unknown'}`;
  if (o.collect && inChain(S, o.collect)) return { outcome: 'collected', at };
  if (env.exit_code === ADMISSION_HELD_EXIT) return { outcome: 'held', wait: true, at }; // collect included (PR-5b)
  if (o.collect) {
    const refusal = (S?.events ?? []).find((e) => e.type === 'GATE' && e.gate === 'review' && e.ok === false && e.seq > (o.seq_at ?? 0)
      && (e.review_execution === undefined || e.review_execution === o.collect.rx));
    if (refusal) return { outcome: 'refused', code: refusal.code ?? null, seq: refusal.seq, at };
    return { outcome: 'nothing_ran', cause, wait: true, at };
  }
  const after = (S?.events ?? []).filter((e) => e.seq > (o.seq_at ?? 0));
  const moved = seqOf(S) !== (o.seq_at ?? seqOf(S));
  const gate = o.op.startsWith('gate.') ? o.op.slice('gate.'.length) : null;
  const ran = gate === null ? moved || (isObj(out) && out.schema === STATUS_SCHEMA && typeof out.outcome === 'string')
    : Array.isArray(S?.events) ? after.some((e) => e.type === 'GATE' && e.gate === gate) : moved;
  if (ran) return { outcome: 'ran', exit_code: env.exit_code, out: o.files.out, at,
    ...(gate === null && isObj(out) && out.outcome === 'waiting' && (!moved || after.some((e) => e.type === 'INFRA_RETRY' || e.type === 'UNIT_CHECK_RETRY')) ? { wait: true } : {}) };
  if (coded && !/^lock_/.test(coded)) return { outcome: 'refused', code: coded, reason: out.reasons?.[0] ?? null, at };
  return { outcome: 'nothing_ran', cause, wait: true, at };
}

/** Settle one unsettled op (every tick, before any new effect). */
async function settle(J, ctx, o) {
  const { deps } = ctx;
  if (o.spec_kind === 'publish') return settlePublish(J, ctx, o, SUP); // PR-6a: its own classifier (act marker + direct-object probe)
  if (isMergeOp(o)) return settleMerge(J, ctx, o); // PR-6b: merge, probe and validate ops (never replayed; see merge-ops.mjs)
  // D11: a re-probe of an ambiguous op is read-only, so it continues, paced, while evidence can still settle the op; the effect
  // is never replayed. No probe count Blocks the ticket.
  const reprobe = async (note) => {
    const now = deps.now();
    if (!retryDue(o.last_probe_at, o.probes ?? 0, now)) return o;
    await J.probe(o.op_id, note, now);
    return J.op(o.op_id);
  };
  if (o.kind === 'call') { // an interrupted succession call: it may have taken effect, so it is never repeated
    if (o.state === 'intent') o = await J.move(o.op_id, 'ambiguous', { why: 'interrupted between the call and its record' });
    // the direct probe: the engine's own generation record of THIS call (its reason, written by succeedViaEngine)
    const t = ctx.ticket(o.ticket);
    const gen = (t ? deps.readState(t)?.succession?.generations ?? [] : []).find((g) => g?.reason === o.record_reason);
    if (gen) return J.move(o.op_id, 'recorded', { result: { outcome: 'succeeded', via: 'probe', detail: { generation: gen.g, kind: gen.kind } } });
    return reprobe('no succession generation records this call yet');
  }
  if (o.state === 'intent' && !o.pid && J.doc.blocked[o.ticket]) // nothing runs after a Block; the never-released op ran nothing
    return J.move(o.op_id, 'recorded', { result: { outcome: 'superseded', reason: 'never released; the ticket is Blocked' } });
  if (o.state === 'intent' && !o.pid) {
    const t = ctx.ticket(o.ticket);
    // never released: re-act under the same id, unless the engine state moved past the generation it was decided at
    if (t && !o.collect && (o.op === 'drive' || o.op.startsWith('gate.')) && genSeq(o.gen) !== seqOf(deps.readState(t)))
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
  const bounded = (_code, note) => reprobe(note); // D11: paced, never a count Block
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
    if (o.spec_kind === 'agent') return J.move(o.op_id, 'recorded', { result: { outcome: 'lost', wait: true, at: deps.now() } }); // a provider process that died: a wait
    if (o.collect) return J.move(o.op_id, 'recorded', { result });
    return J.move(o.op_id, 'recorded', { result: { outcome: o.timed_out ? 'timed_out' : 'lost', ...(o.timed_out ? { charged_ms: o.timed_out.charged_ms } : {}), wait: true, at: deps.now() } });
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
 * The latest op of `op` for review execution `rx` across its re-attempt generations (`rx`, `rx.r1`, ...) and the generation the
 * next re-attempt takes. D11: a leg whose recorded result is a wait (a provider failure, a lost launcher, a launcher that never
 * started) is re-launched under `next`, paced by `paced`; nothing counts the generations.
 */
function latestOf(J, repo, key, op, rx) {
  let o = null;
  for (let k = 0; ; k++) {
    const gen = k ? `${rx}.r${k}` : rx;
    const x = J.op(opId(repo, key, op, gen));
    if (!x) return { o, next: gen };
    o = x;
  }
}
/** Whether a review leg, the RCA or the succession call needs a (re-)launch now: none yet, or its last run was a wait. */
const relaunch = (L) => !L.o || (L.o.state === 'recorded' && isWait(L.o.result));

/**
 * Review dispatch and collection for one review execution: legs in order, then ONE collect op (gate review once). The second
 * opinion takes the approved manifest routes in order, one attempt each (PR-5b, S7 Option A; see the header). Every Block
 * condition is decided before any launch (D11: a launch never happens in the step that Blocks the ticket). `generation`: the
 * succession generation that authorizes this original review (passed to the gate, PR-4b).
 */
async function review(J, ctx, t, S, { kind, rx, facts, generation }) {
  const repo = ctx.repo(t), prefix = kind === 'original' ? 'review' : 'confirmation';
  const primaryRoute = { provider: S?.config?.provider, modelMap: S?.config?.modelMap ?? {}, billing: S?.config?.billing };
  const soRoutes = ctx.secondRoutes ?? [];
  const soName = (i) => (i === 0 ? 'second' : `second-${i + 1}`);
  const soRoute = (r) => ({ provider: r.provider, modelMap: { strong: r.model }, billing: S?.config?.billing });
  const requestedOf = (r) => ({ provider: r.provider, model: r.model });
  const leg = (name) => J.op(opId(repo, t.key, `${prefix}.${name}`, rx));
  // every leg's route is resolved (tier -> modelMap, the carrier's own refusals, second-opinion provenance) before any leg is launched
  const checks = [['primary', primaryRoute, null], ...(kind === 'original' ? [['reconcile', primaryRoute, null]] : []),
    ...soRoutes.map((r, i) => [soName(i), soRoute(r), requestedOf(r)])];
  let primaryPlan = null;
  for (const [name, route, requested] of checks) {
    let plan;
    try { plan = agentPlan(ctx, { route, requested, nodeId: `${prefix}-${name}`, workdir: t.worktree, promptFile: fileURLToPath(import.meta.url) }); }
    catch (e) { return { blocked: await J.block(t.key, e.code === PROVENANCE_MISMATCH ? PROVENANCE_MISMATCH : 'review_route_refused', `${name}: ${e.message}`) }; }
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
  const P = latestOf(J, repo, t.key, `${prefix}.primary`, rx);
  if (!P.o && defaultBuilt(primaryPlan.provider)) return { blocked: await J.block(t.key, 'reviewer_independence_unmapped_builder', unmappedWhy('the primary reviewer', primaryPlan.provider)) };
  if (!leg(soName(0)) && defaultBuilt(soRoutes[0].provider)) return { blocked: await J.block(t.key, 'reviewer_independence_unmapped_builder', unmappedWhy(`second-opinion route ${soRoutes[0].provider}:${soRoutes[0].model}`, soRoutes[0].provider)) };
  // a primary leg whose launch was REFUSED (a coded route refusal, not a wait) is evidence: decided before any launch
  if (P.o?.state === 'recorded' && !isWait(P.o.result) && P.o.result?.outcome !== 'ran')
    return { blocked: await J.block(t.key, 'review_leg_failed', `${P.o.op_id} ended ${P.o.result?.outcome}${P.o.result?.code ? ` (${P.o.result.code})` : ''}`, { op_id: P.o.op_id }) };
  // the second opinion: ONE attempt per approved route, in order; the next only once the previous is recorded unusable
  let so = null, soStart = null;
  const attempts = [];
  for (let i = 0; i < soRoutes.length && so === null; i++) {
    const o = leg(soName(i));
    if (!o) {
      if (defaultBuilt(soRoutes[i].provider)) { // an ineligible fallback: the approved routes are spent
        attempts.push({ op_id: null, outcome: 'ineligible', why: `reviewer_independence_unmapped_builder: ${unmappedWhy(`route ${soRoutes[i].provider}:${soRoutes[i].model}`, soRoutes[i].provider)}` });
        continue;
      }
      soStart = i;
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
  const started = [];
  if (relaunch(P)) started.push(await launch(J, ctx, t, { op: `${prefix}.primary`, gen: P.o ? P.next : rx, bound: AGENT_BOUND_MS, route: primaryRoute, nodeId: `${prefix}-primary`,
    prompt: reviewPrompt(t, 'primary', kind, rx, facts) }));
  if (soStart !== null) started.push(await launch(J, ctx, t, { op: `${prefix}.${soName(soStart)}`, gen: rx, bound: null, route: soRoute(soRoutes[soStart]), requested: requestedOf(soRoutes[soStart]),
    nodeId: `${prefix}-${soName(soStart)}`, prompt: reviewPrompt(t, 'second', kind, rx, facts) }));
  if (started.length) return started.every((x) => x.state === 'paced') ? started[0] : { dispatched: started };
  const p = P.o;
  if (live(p) || so === 'live') return { waiting: 'review legs live' };
  const artifacts = { primary: agentJson(p), second_opinion: so.artifact };
  // the primary RAN and its provider reported no error, so non-JSON is the reviewer's own output: evidence
  if (!isObj(artifacts.primary)) return { blocked: await J.block(t.key, 'review_leg_unreadable', 'a review leg left no JSON artifact', { op_id: p.op_id }) };
  // provenance of the collected second opinion, recorded on the collect op (never a cross-provider claim for one provider)
  const provenance = { second_opinion: so.artifact.route, same_provider: so.op.launched.provider === primaryPlan.provider, second_opinion_op: so.op.op_id };
  if (kind === 'confirmation') return collect(J, ctx, t, { prefix, kind, rx, input: { kind, review_execution: rx, ...artifacts }, provenance }); // gate.mjs confirm(): no reconciliation
  const R = latestOf(J, repo, t.key, `${prefix}.reconcile`, rx);
  if (R.o?.state === 'recorded' && !isWait(R.o.result) && R.o.result?.outcome !== 'ran')
    return { blocked: await J.block(t.key, 'review_leg_failed', `${R.o.op_id} ended ${R.o.result?.outcome}${R.o.result?.code ? ` (${R.o.result.code})` : ''}`, { op_id: R.o.op_id }) };
  if (relaunch(R)) return { dispatched: [await launch(J, ctx, t, { op: `${prefix}.reconcile`, gen: R.o ? R.next : rx, bound: AGENT_BOUND_MS, route: primaryRoute, nodeId: `${prefix}-reconcile`,
    prompt: reviewPrompt(t, 'reconcile', kind, rx, facts, artifacts) })] };
  const r = R.o;
  if (live(r)) return { waiting: 'reconcile leg live' };
  const input = agentJson(r);
  // the reconciler may add the reconciliation, never replace what the reviewers wrote
  if (!isObj(input) || input.kind !== kind || input.review_execution !== rx
    || JSON.stringify(input.primary) !== JSON.stringify(artifacts.primary) || JSON.stringify(input.second_opinion) !== JSON.stringify(artifacts.second_opinion))
    return { blocked: await J.block(t.key, 'review_input_invalid', 'the reconciled gate input is missing, of another execution, or altered a reviewer artifact', { op_id: r.op_id }) };
  // only the review gate's own input fields reach it (an unknown key is the gate's bad_input usage error)
  const fields = Object.fromEntries(Object.entries(input).filter(([k]) => GATE_FIELDS.review.includes(k) && k !== 'repair_prompt_file'));
  return collect(J, ctx, t, { prefix, kind, rx, input: { ...fields, ...(generation !== undefined ? { generation } : {}) }, provenance });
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
 * usage refusal, wrapper failure, kill) is re-tried under `<rx>.r<k>`, paced, with no count (D11).
 */
async function collect(J, ctx, t, { prefix, kind, rx, input, provenance }) {
  const repo = ctx.repo(t);
  if (inChain(ctx.deps.readState(t), { rx, kind })) return { collected: 'in_chain' };
  const g = launchGen(J, repo, t.key, prefix, rx);
  const prior = J.op(opId(repo, t.key, prefix, g.gen));
  if (prior?.state === 'recorded') {
    if (prior.result?.outcome === 'collected') return { collected: prior.op_id };
    // a FALLBACK second opinion the real gate refused: the approved routes are spent, so the ticket alone is Blocked (never parked forever)
    if (prior.second_opinion_op && !prior.second_opinion_op.endsWith(`:${prefix}.second:${rx}`))
      return { blocked: await J.block(t.key, 'second_opinion_unavailable', `the gate refused the fallback second opinion ${prior.second_opinion_op}: ${prior.result?.code ?? 'refused'}`, { op_id: prior.op_id, gate_code: prior.result?.code ?? null }) };
    return { parked: 'gate_refused', op_id: prior.op_id, code: prior.result?.code ?? null };
  }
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
  const l = await launch(J, ctx, t, { op: prefix, gen: g.gen, argv: engineArgv('gate review', t), bound: GATE_BOUND_MS, input: full, collect: { rx, kind }, record: provenance });
  return l.state === 'paced' ? l : { collecting: l };
}

// ---------------------------------------------------------------------------------------------------- recovery (§7.1)

/** The succession record's reason for RCA record `rca` (succeedViaEngine writes it; the probe of an interrupted call reads it). */
const rcaReason = (rca) => `RCA: ${String(rca.hypothesis ?? '').trim() || rca.differs}`;

/**
 * After two failed rounds: the RCA op (routed agent task); its record decides succession (PR-4b) or ticket-local Blocked.
 * D11: an RCA or succession call that did not run (a provider failure, a lost launcher, the engine's run lock) is re-attempted
 * under its next generation, paced; Blocked only on evidence: an RCA that ran and is unreadable, an RCA naming no different
 * evidence-backed path, an authority need, a refused succession (its engine code and the RCA attached).
 */
async function recover(J, ctx, t, S) {
  const repo = ctx.repo(t);
  const rx = (S?.review_chain ?? []).filter((r) => r.kind === 'original').at(-1)?.review_execution ?? 'rx';
  const R = latestOf(J, repo, t.key, 'rca', rx);
  if (R.o?.state === 'recorded' && !isWait(R.o.result) && R.o.result?.outcome !== 'ran')
    return { blocked: await J.block(t.key, 'rca_unavailable', `RCA ${R.o.op_id} was refused: ${R.o.result?.code ?? R.o.result?.outcome}`, { op_id: R.o.op_id }) };
  if (relaunch(R)) {
    const findings = (S?.review_chain ?? []).filter((r) => r.outcome === 'FAIL').map((r) => ({ kind: r.kind, review_execution: r.review_execution, fix_findings: r.fix_findings ?? [], candidate_id: r.candidate_id ?? null }));
    const prompt = [`# ship-ticket root-cause analysis: ${t.key} ${t.run_id}`, `Two review rounds failed on ${rx}. Findings: ${JSON.stringify(findings)}.`,
      'Reply with ONLY JSON { "hypothesis": string, "evidence": [string], "differs": string (what the new path changes vs the failed approach and why the evidence supports it), "path": "succession" | "blocked" }.', ''].join('\n\n');
    const l = await launch(J, ctx, t, { op: 'rca', gen: R.o ? R.next : rx, bound: AGENT_BOUND_MS, nodeId: 'rca', prompt,
      route: { provider: S?.config?.provider, modelMap: S?.config?.modelMap ?? {}, billing: S?.config?.billing } });
    return l.state === 'paced' ? l : { rca: l };
  }
  const o = R.o, id = o.op_id;
  if (live(o)) return { waiting: 'rca live' };
  const rca = agentJson(o);
  if (!isObj(rca)) return { blocked: await J.block(t.key, 'rca_unreadable', `RCA ${id} ran and left no readable record`, { op_id: id }) };
  const wants = [rca.event, ...(Array.isArray(rca.authority) ? rca.authority : [])].filter((e) => AUTHORITY_EVENTS.includes(e));
  if (wants.length) return { blocked: await requestAuthority(J, t.key, wants[0], `RCA ${id} proposes an authority event`) };
  const record = { hypothesis: String(rca.hypothesis ?? ''), evidence: Array.isArray(rca.evidence) ? rca.evidence.map(String) : [], differs: String(rca.differs ?? ''), path: rca.path };
  if (record.path !== 'succession' || !record.differs.trim() || !record.evidence.length)
    return { blocked: await J.block(t.key, 'recovery_no_different_path', 'the RCA names no different, evidence-backed path', { op_id: id, rca: record }) };
  const C = latestOf(J, repo, t.key, 'succeed', rx);
  if (C.o?.state === 'recorded' && !isWait(C.o.result)) return { succeeded: C.o.result };
  if (C.o && C.o.state !== 'recorded') return { waiting: 'succession unsettled' }; // settle() probes an interrupted call (read-only, paced)
  const sid = opId(repo, t.key, 'succeed', C.o ? C.next : rx);
  const wait = paced(ctx, opsOf(J, t.key));
  if (wait) return { waiting: 'succession', ...wait };
  await J.intent({ op_id: sid, ticket: t.key, kind: 'call', op: 'succeed', gen: C.o ? C.next : rx, rca_op: id, record_reason: rcaReason(record) });
  try {
    const result = await ctx.deps.succeed(t, record);
    await J.move(sid, 'recorded', { result: { outcome: 'succeeded', ...(isObj(result) ? { detail: result } : {}), at: ctx.deps.now() } });
    return { succeeded: J.op(sid).result };
  } catch (e) {
    // the engine took its run lock before anything (nothing ran), or the call never produced a coded answer: a wait
    if (e.wait) {
      await J.move(sid, 'recorded', { result: { outcome: 'nothing_ran', cause: e.code ?? 'succession_failed', reason: e.message, wait: true, at: ctx.deps.now() } });
      return { waiting: 'succession', cause: e.code ?? 'succession_failed' };
    }
    await J.move(sid, 'recorded', { result: { outcome: 'refused', code: e.code ?? 'succession_failed', at: ctx.deps.now() } });
    return { blocked: await J.block(t.key, e.code ?? 'succession_failed', e.message, { op_id: id, rca: record }) };
  }
}

// ---------------------------------------------------------------------------------------------------- one ticket

async function stepTicket(J, ctx, t) {
  const { deps } = ctx;
  const ops = opsOf(J, t.key);
  // PR-6a: a publication op that is WAITING (re-armed at intent, no pid) is not live work: its decision is publishStep's
  const busy = (o) => live(o) && !(sameOpRetry(o) && o.state === 'intent' && !o.pid && (o.wait || o.failures)); // PR-6b: a waiting merge op too
  if (ops.some(busy)) return { skipped: 'op_live', ops: ops.filter(busy).map((o) => o.op_id) };
  const S = deps.readState(t);
  const rounds = failedRounds(S);
  if (rounds >= MAX_FAILED_ROUNDS) return recover(J, ctx, t, S); // §7.1: the loop ends; never a third review, never a stale drive
  const lastDrive = ops.filter((o) => o.op === 'drive' && o.result?.out && existsSync(o.result.out)).sort((a, b) => genSeq(b.gen) - genSeq(a.gen))[0];
  const n = await deps.next(t, lastDrive?.result.out);
  const engineRun = async (cmd, input) => {
    const op = cmd === 'drive' ? 'drive' : `gate.${cmd.split(' ')[1]}`;
    if (!LAUNCHED.includes(cmd)) return { parked: `${cmd}_not_supervised` };
    const base = `s${seqOf(S)}`;
    const g = launchGen(J, ctx.repo(t), t.key, op, base);
    const gen = g.gen;
    const prior = J.op(opId(ctx.repo(t), t.key, op, gen));
    // D11: a coded engine refusal that is not a lock is deterministic evidence: the ticket alone is Blocked with it
    if (prior?.state === 'recorded' && prior.result?.outcome === 'refused')
      return { blocked: await J.block(t.key, 'engine_refused', `${prior.op_id}: ${cmd} refused ${prior.result.code}${prior.result.reason ? `: ${prior.result.reason}` : ''}`, { op_id: prior.op_id, engine_code: prior.result.code }) };
    // already ran at this engine state: no blind re-run. Parked (recomputed every tick) until the engine state moves.
    if (prior?.state === 'recorded') return { parked: 'no_progress', op_id: prior.op_id, outcome: prior.result?.outcome ?? null };
    const l = await launch(J, ctx, t, { op, gen, argv: engineArgv(cmd, t), bound: cmd === 'drive' ? DRIVE_BOUND_MS : GATE_BOUND_MS, input });
    return l.state === 'paced' ? l : { launched: l };
  };
  if (n.action === 'run') {
    if (n.command.cmd === 'init') return { parked: 'init_not_supervised' }; // init binds the owner START and the DAG file: the owner starts the run
    return engineRun(n.command.cmd, n.command.input);
  }
  if (n.action === 'dispatch') {
    const kind = n.command.input?.kind ?? 'original';
    const rx = n.command.input?.review_execution ?? 'rx-1';
    const generation = n.command.input?.generation; // PR-4b: a succession generation authorizes ONE fresh original (no RETRY)
    if (kind === 'original' && (S?.review_chain ?? []).length && generation === undefined) return requestAuthority(J, t.key, 'RETRY', 'a new original review after one already ran');
    return review(J, ctx, t, S, { kind, rx, facts: n.facts ?? {}, generation });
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
  // Every other stop is the engine's own state (owner, judgment, unknown, refused, no_progress): PARKED, not journal-Blocked.
  // It is recomputed from the engine every tick (nothing to unblock by hand); the ticket holds its dependents, others continue.
  return { parked: n.code ?? 'stopped', stop_class: n.stop_class ?? null };
}
const genSeq = (g) => Number(/^s(\d+)/.exec(String(g))?.[1] ?? -1);
/**
 * Ops whose proven-no-effect retries re-run the SAME op (PR-6a rearm; owner D11): a publication op (not its probes) and the
 * merge op (PR-6b; not its probes or the read-only validate). Their consecutive launch failures pace the next run (publishLaunchFailed,
 * launchPaced; D11: never a Block).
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
        try { const s = await settle(J, ctx, o); out.settled.push({ op_id: o.op_id, state: s?.state ?? null }); }
        // D11: a file-system or system-call failure (EIO, ENOSPC, EMFILE, ...) is a condition of the host, not of the op: it is
        // reported and the op is settled again next tick; any other throw is a protocol error and Blocks with its code
        catch (e) { if (e.syscall) out.settled.push({ op_id: o.op_id, error: e.code ?? e.message }); else await J.block(o.ticket, e.code ?? 'settle_failed', e.message, { op_id: o.op_id }); }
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
        try { out.tickets[key] = await stepTicket(J, ctx, byKey.get(key)); }
        catch (e) { out.tickets[key] = e.syscall ? { waiting: 'host_io', error: e.code ?? e.message } : { blocked: await J.block(key, e.code ?? 'supervisor_error', e.message) }; }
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
