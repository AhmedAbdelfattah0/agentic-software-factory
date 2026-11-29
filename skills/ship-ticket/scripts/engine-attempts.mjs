/**
 * Attempts of the durable run engine (run-engine.mjs): the launch handshake through the carrier's
 * launcher, whole-group quiescence before an attempt is recorded, reconciliation of attempts left
 * by a crashed engine or gate (workers, RED runners and proof runners alike), the RED dispatch
 * barrier, durable resource locks, builder identities and finding-bound REPAIR
 * with its repair record. `E` is the command context built by run-engine.mjs `open()`.
 */
import { mkdirSync, writeFileSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { schedule, admit } from './harness.mjs';
import { prepareDispatch, childEnv, spawnSpec, workerRunStateAppend } from './carrier.mjs';
import { extractUsage, evaluateBudget, addUsageRecords } from './usage.mjs';
import * as io from './engine-io.mjs';
import { retire, retireOrLeave, LIVE, leaderStart, processInfo, differentStart } from './engine-quiesce.mjs';
import { armAttempt } from './lib/deadline.mjs';
import { judgment, note, closure, scope, under, overlap, providerOk, estimateMs } from './engine-dag.mjs';
import { depDone, stateMemo } from './engine-units.mjs';
import { unitChain, unitRepairCurrent, recordUnitRepair } from './engine-unit-review.mjs';
import { baseCandidate, baseCommit } from './engine-base-read.mjs';
import { recordRepaired, candidateReader, canonPath } from './engine-succession.mjs';

const MAX_PROVE_BATCHES = 2, MAX_REVIEW_REPAIRS = 1;
const UNSETTLED = ['intent', 'launched'];
/** The schema of the completion envelope the engine's own launcher writes (launcher.mjs). */
const ENVELOPE_SCHEMA = 'ship-ticket-engine-envelope-v1';
const RUNNER_KINDS = ['gate-red', 'proof', 'unit-check', 'evidence'];
const itemOf = (S, a) => (a.kind === 'repair' ? S.repairs.find(r => r.id === a.node) : S.nodes[a.node]);
const pushJudgment = (S, code, node, reason) => { if (!S.judgments.some(j => j.code === code && j.node === node)) S.judgments.push(judgment(code, node, reason)); };
const transientOnce = (list, code, node, reason) => { if (!list.some(j => j.code === code && j.node === node)) list.push(judgment(code, node, reason)); };

// ---- usage telemetry ---------------------------------------------------------------------------

/** Whether `r` passes usage.mjs record validation (provider, run_id, counters, source fields). */
function validUsage(r) {
  try { addUsageRecords([], [r]); return true; } catch { return false; }
}

/**
 * Engine usage plus the imported file (`<ticket>.usage.jsonl`: usage.mjs import-session/import-codex
 * --out), deduplicated by source_execution_id (the engine's aggregate wins). An import line that is
 * malformed or not a valid usage record counts as unknown usage (telemetry `usage_unknown`) rather than
 * silently under-counted or crashing the command.
 */
export function usageRecords(E) {
  const { S, P } = E;
  const text = io.readIfExists(P.usage) ?? '';
  const imported = text.split(/\r?\n/).filter(l => l.trim()).map((line, i) => {
    let r = null;
    try { r = JSON.parse(line); } catch { /* malformed: counted as unknown below */ }
    if (r && typeof r === 'object' && typeof r.run_id === 'string' && r.run_id !== S.run_id) return r; // another run: filtered below
    return validUsage(r) ? r
      : { provider: S.config.provider, run_id: S.run_id, source: 'import-invalid', source_execution_id: `invalid:${i + 1}` };
  }).filter(r => r.run_id === S.run_id);
  return addUsageRecords(S.usage, imported).records;
}

/**
 * Passive token telemetry (estimate, actual, delta) for `phase` (or the ticket only); null when the DAG sets no estimate.
 * D9: read by `status` for reporting only; no dispatch, admission, retry or recovery decision reads it.
 */
export function budgetVerdict(E, phase) {
  const budget = E.S.config.budget;
  if (!budget) return null;
  // Fail-soft (D9): an estimate the engine cannot read is no estimate, and an unreadable usage file is unknown usage;
  // telemetry never fails a command.
  const estimate = (v) => (Number.isSafeInteger(v) && v > 0 ? v : undefined);
  const est = typeof budget === 'object' ? { ticket_tokens: estimate(budget.ticket_tokens), phase_tokens: estimate(budget.phase_tokens) } : {};
  let records;
  try { records = usageRecords(E); } catch {
    records = [...E.S.usage, { provider: E.S.config.provider, run_id: E.S.run_id, source: 'import-unreadable', source_execution_id: 'unreadable:usage' }];
  }
  try { return evaluateBudget(records, est, phase ? { phase } : {}); } catch {
    return { schema: 'ship-ticket-budget-v2', metric: 'processed_tokens', used: null, ticket: { estimate: est.ticket_tokens ?? null, used: null, delta: null },
      phase: null, usage_unknown: true, in_flight_tokens: null, phase_unknown: { records: 0, tokens: 0 } };
  }
}

// ---- RED barrier ------------------------------------------------------------------------------

/** What changed since RED evidence `ev` was accepted ({ changed, moved }), or null when it still binds. */
export function redChanges(E, ev, readers) {
  const { S, ctx } = E;
  E.baseCommit ??= baseCommit(ctx.repoRoot, S);
  // PR-4b: a succession RED binds its inputs in candidate-id's representation (base_tree.overlay), never by raw work-tree bytes
  // (a CRLF checkout of an LF blob is unchanged); frozen evidence has no base_tree and keeps the raw spec-digest compare
  const recorded = new Set((ev.base_tree?.overlay ?? []).map(x => x.from));
  const changed = Object.entries(ev.spec_digests ?? {}).filter(([f]) => !ev.base_tree || !recorded.has(canonPath(f) ?? f))
    .filter(([f, digest]) => io.repoFileDigest(ctx.repoRoot, f) !== digest).map(([f]) => f);
  // PR-4b: on a succession run the overlaid test inputs RED executed in the base tree (base_tree.overlay: helpers, designed
  // baseline harnesses) bind it too; frozen evidence carries no base_tree, so every other run reads spec digests only, as before
  // read through the ONE reader that recorded them (engine-succession.mjs candidateReader): an absence holds only while Git
  // lists nothing at the path; a symlink there, or anything outside the Git-defined candidate, differs from the record
  if (ev.base_tree?.overlay?.length) {
    const key = ev.base_tree.commit, R = readers?.get(key) ?? candidateReader(ctx.repoRoot, key, S.pinned_exclusions ?? []);
    readers?.set(key, R); // `readers` (optional): one candidate listing shared by one freshness pass
    for (const x of ev.base_tree.overlay) if (!changed.includes(x.from) && R.digestOf(x.from) !== x.digest) changed.push(x.from);
  }
  const moved = ev.base_commit !== undefined && ev.base_commit !== E.baseCommit;
  return changed.length || moved ? { changed, moved } : null;
}

/** What invalidated RED of `d` (the text every red_invalidated reason starts with). */
export const invalidCause = (d, inv) => (inv.base_moved ? `config.base moved since RED of ${d}`
  : `spec file(s) changed since RED of ${d}: ${inv.changed.join(', ')}`);

/**
 * Drop the RED evidence of `d` (RED_INVALIDATED, which also resets gateRed's dispatched-before-RED
 * ordering) into `S.gates.red_invalid[d]` with the old evidence, so the next drive re-runs RED
 * (engine-gates.mjs refreshRed) and restored bytes can restore it. Never silent.
 */
export function invalidateRed(E, d, { changed, moved }) {
  const { S } = E;
  const ev = S.gates.red[d];
  delete S.gates.red[d];
  note(S, 'RED_INVALIDATED', { node: d, changed, base_moved: moved });
  (S.gates.red_invalid ??= {})[d] = { changed, base_moved: moved, seq: S.seq, command: ev.command, evidence: ev, rerun: null };
}

/**
 * Whether the accepted RED evidence of RED-bearing node `d` is still valid: every spec file digest
 * and the resolved config.base commit are unchanged. A drive re-runs invalid RED before it
 * dispatches (refreshRed); a change seen mid-dispatch is invalidated here and re-run next drive.
 * A dependent's own writes never invalidate it.
 */
function redValid(E, d, transient) {
  const ev = E.S.gates.red[d];
  if (!ev) return false;
  const what = redChanges(E, ev);
  if (!what) return true;
  invalidateRed(E, d, what);
  transientOnce(transient, 'red_invalidated', d, `${invalidCause(d, E.S.gates.red_invalid[d])}; the next drive re-runs RED`);
  return false;
}

/** RED barrier for a node: every dependency that declares redSpecs has valid accepted RED. */
const redReady = (E, n, transient) => n.deps.every(d => !E.S.nodes[d].redSpecs.length || redValid(E, d, transient));

/** RED barrier for a repair: it inherits the prerequisites of every node whose writes it overlaps. */
function repairRedReady(E, r, transient) {
  const affected = Object.values(E.S.nodes).filter(n => n.writes.some(w => r.writes.some(p => overlap(w, p))));
  const missing = [...new Set(affected.flatMap(n => n.deps))].filter(d => E.S.nodes[d].redSpecs.length && !E.S.gates.red[d]);
  if (missing.length) { transientOnce(transient, 'red_required', r.id, `repair waits for accepted RED of ${missing.join(', ')}`); return false; }
  return affected.every(n => redReady(E, n, transient));
}

/** Done RED-bearing nodes without accepted RED (the orchestrator's next `gate red`). */
export const redPending = (S) => Object.entries(S.nodes).filter(([id, n]) => n.redSpecs.length && n.state === 'done' && !S.gates.red[id]).map(([id]) => id);

// ---- attempts ---------------------------------------------------------------------------------

/** Net change since the attempt's pre-snapshot, minus concurrently owned paths; null when unknowable. */
function changes(E, a) {
  const now = io.snapshot(E.ctx.repoRoot);
  if (!now || !a.pre_snapshot) return null;
  const changed = io.diffSnapshots(a.pre_snapshot, now).filter(p => !under(p, a.excluded));
  if (!changed.includes(E.P.planRel) || !workerRunStateAppend(planBefore(a), io.readIfExists(E.P.plan))) return changed;
  note(E.S, 'PLAN_APPENDED', { attempt_id: a.attempt_id, node: a.node }); // a verified RUN-STATE append, kept auditable
  return changed.filter(p => p !== E.P.planRel);
}

const planBefore = (a) => (a.plan_before_file ? io.readIfExists(a.plan_before_file) : null);

/**
 * D11: THE one way a failed attempt returns its item to `pending`: the attempt left no change at all (diffed against its OWN
 * pre-attempt snapshot by the caller), so the failure is the launcher's, the provider's or the host's, never the work's. No
 * count decides it (`retries` is telemetry). The item is not dispatched again in this engine command (E.requeued), so a
 * persistent cause costs one attempt per drive (an attempt of an earlier command, settled by reconcile, does not hold it back); the
 * caller (the supervisor's paced wait, or the orchestrator) decides when the
 * next drive runs. The INFRA_RETRY event is what the supervisor reads as "this drive only retried infrastructure".
 */
function requeue(E, a, item, cause) {
  item.retries = (item.retries ?? 0) + 1;
  item.state = 'pending';
  item.reason = `requeued after ${cause} (the attempt changed nothing)`;
  if (E.live?.has(a.attempt_id)) E.requeued?.add(item.id); // launched by THIS command: not again in it (a reconciled one may run)
  note(E.S, 'INFRA_RETRY', { node: a.node, attempt_id: a.attempt_id, cause });
}

/**
 * D11: the ownership of attempt `a` cannot be computed now (git could not snapshot the work tree). Nothing is decided and no new
 * baseline is taken: the item is held `failed` under `ownership_unavailable`, and the attempt is marked so that recheckOwnership
 * later classifies it from its ORIGINAL pre-attempt snapshot (an out-of-ownership write is never absorbed).
 */
function ownershipUnknown(E, a, item, reason) {
  a.ownership_unknown = true;
  item.state = 'failed'; item.reason = reason;
  pushJudgment(E.S, 'ownership_unavailable', a.node, reason);
}

/** Record a retired (quiescent) attempt from its envelope: done, requeued (it changed nothing), a violation or a failure. */
function record(E, a, item, env) {
  const { S } = E;
  a.envelope = env;
  const out = io.readIfExists(env.stdout_file);
  if (!S.usage.some(u => u.source_execution_id === a.attempt_id)) S.usage.push({ provider: a.provider, run_id: S.run_id, node_id: a.node, phase: a.phase, role: a.role, attempt_id: a.attempt_id,
    source: 'engine', source_execution_id: a.attempt_id, ...(out === null ? {} : extractUsage(a.provider, out) ?? {}) });
  const changed = changes(E, a);
  if (changed === null) return ownershipUnknown(E, a, item, 'ownership check unavailable: git could not snapshot the work tree');
  // D11: every exit, success or not, is checked against the write set first, so a failed attempt is never requeued over a write it
  // made outside it (the next attempt's snapshot would otherwise absorb that write)
  const outside = changed.filter(p => !under(p, a.allowed));
  if (outside.length) {
    item.state = 'failed'; item.reason = 'wrote outside its write set: ' + outside.join(', ');
    pushJudgment(S, a.kind === 'repair' ? 'repair_outside_findings' : 'ownership_violation', a.node, item.reason);
    return;
  }
  if (env.exit_code === 0 && !env.spawn_error && providerOk(a.provider, out)) {
    item.state = 'done'; item.reason = null;
    if (a.kind === 'node') item.fps = io.fingerprints(E.ctx.repoRoot, [...item.reads, ...item.writes]);
    else completeRepair(E, item, a, changed.length ? changed : item.writes);
    return;
  }
  if (!changed.length) { a.status = 'retried'; return requeue(E, a, item, env.spawn_error ?? (out === null ? 'no_output' : 'provider_error')); }
  item.state = 'failed';
  item.reason = out === null ? 'worker left no output file' : env.spawn_error ? `spawn error ${env.spawn_error}` : `provider error (exit ${env.exit_code})`;
}

/** A released attempt that ran and left no envelope (a crash): changed nothing -> requeued; wrote -> crash_with_writes. */
function recordCrash(E, a, item) {
  const { S } = E;
  // its usage is recorded as unknown, never zero (passive telemetry: it gates nothing)
  if (!S.usage.some(u => u.source_execution_id === a.attempt_id)) S.usage.push({ provider: a.provider, run_id: S.run_id, node_id: a.node, phase: a.phase, role: a.role, attempt_id: a.attempt_id,
    source: 'engine', source_execution_id: a.attempt_id });
  const changed = changes(E, a);
  if (changed === null) { a.status = 'crashed'; return ownershipUnknown(E, a, item, 'worker died without an envelope; ownership check unavailable'); }
  if (changed.length) {
    a.status = 'crashed'; item.state = 'failed'; item.reason = 'worker died without an envelope after writing';
    pushJudgment(S, 'crash_with_writes', a.node, `changed: ${changed.join(', ')}`);
    return;
  }
  a.status = 'abandoned';
  requeue(E, a, item, 'no_envelope');
}

/**
 * D11: decide again what git could not compute when it was asked (drive, resume, mark and the sweep's reconcile call this), from
 * the attempt's OWN records, never from a fresh baseline:
 * - `ownership_unavailable`: the attempt is re-classified from ITS pre-attempt snapshot (record()/recordCrash()), so an
 *   out-of-ownership write it made is still `ownership_violation`;
 * - `candidate_unavailable`: the done review repair's record is written now (recordRepairCandidate).
 * A judgment stays while git still cannot answer. Returns the cleared judgments [{ code, node }].
 */
export function recheckUnknown(E) {
  const { S } = E, cleared = [];
  const clear = (code, node) => { S.judgments = S.judgments.filter(j => !(j.code === code && j.node === node)); cleared.push({ code, node }); };
  for (const a of S.attempts.filter(x => (x.ownership_unknown || x.candidate_unknown) && !LIVE.includes(x.status))) {
    const item = itemOf(S, a);
    if (!item) continue;
    if (a.ownership_unknown) {
      if (changes(E, a) === null) continue;
      delete a.ownership_unknown;
      clear('ownership_unavailable', a.node);
      if (a.envelope) record(E, a, item, a.envelope); else recordCrash(E, a, item);
    } else if (baseCandidate(E.ctx.repoRoot, S, S.pinned_exclusions).candidate_id) {
      clear('candidate_unavailable', a.node);
      recordRepairCandidate(E, item, a);
    }
  }
  return cleared;
}

/**
 * After an authorized REPAIR: re-bind the affected closure's fingerprints, append the repair record
 * { kind:'repair', review_execution, old_candidate, new_candidate, write_set, attempt_id } and
 * re-freeze on the new candidate, which the targeted confirmation must review.
 */
function completeRepair(E, repair, a, paths) {
  const { S, ctx } = E;
  const hit = Object.entries(S.nodes).filter(([, n]) => [...n.reads, ...n.writes].some(p => paths.some(q => overlap(p, q)))).map(([id]) => id);
  const ids = closure(S, hit);
  for (const id of ids) if (S.nodes[id].fps) S.nodes[id].fps = io.fingerprints(ctx.repoRoot, Object.keys(S.nodes[id].fps));
  if (repair.kind === 'unit-review') return recordUnitRepair(E, repair, a); // pre-freeze: no freeze, no final confirmation
  if (repair.kind !== 'review') return;
  S.confirmation = { review_execution: repair.review_execution, closure: ids };
  recordRepairCandidate(E, repair, a);
}

/**
 * The repair record and re-freeze of a done review repair. D11: when git cannot compute the repaired candidate now, nothing is
 * recorded and `candidate_unavailable` holds the run; recheckUnknown records it once the candidate is computable again.
 */
function recordRepairCandidate(E, repair, a) {
  const { S, ctx } = E;
  const c = baseCandidate(ctx.repoRoot, S, S.pinned_exclusions);
  if (!c.candidate_id) { a.candidate_unknown = true; pushJudgment(S, 'candidate_unavailable', repair.id, `repaired candidate not computable: ${c.reason}`); return; }
  delete a.candidate_unknown;
  S.review_chain.push({ review_execution: repair.review_execution, kind: 'repair', old_candidate: repair.old_candidate ?? null,
    new_candidate: c.candidate_id, write_set: [...repair.writes], attempt_id: a.attempt_id });
  note(S, 'REPAIR_RECORDED', { review_execution: repair.review_execution, new_candidate: c.candidate_id });
  S.freeze = { candidate: c.candidate_id, seq: S.seq, ...(S.freeze?.base ? { base: S.freeze.base } : {}) }; // S-28a: the base of record is kept
  S.frozen_candidate = c.candidate_id;
  recordRepaired(E, c.candidate_id, c.paths ?? []); // PR-4b: a succession run records the repaired candidate's manifest (no-op otherwise)
}

const unquiet = (S, a, item) => {
  if (item) { item.state = 'failed'; item.reason = 'process-group quiescence not proven (unknowable, or alive after SIGKILL)'; }
  pushJudgment(S, 'quiescence_unknown', a.node, `cannot prove process group ${a.pgid ?? a.pid} has exited; nothing recorded`);
};

/** Upper bound on a launcher envelope (a few hundred bytes in practice): a larger or non-regular file is not one. */
const ENVELOPE_CAP = 64 * 1024;
/**
 * Filesystem timestamp granularity tolerated by the freshness check (FAT 2 s, HFS+ 1 s; APFS and ext4 are finer). Safe:
 * the attempt id binding already excludes another attempt's envelope; freshness only adds a replay bound. A wall-clock step
 * backwards larger than this still fails closed (NO RESULT, the strict path): a known limit.
 */
const MTIME_SLACK_MS = 2000;

/**
 * D10 (RCA-D10-ROUND2): THE one way `settle` obtains a worker's result from disk. Returns `{ raw, env }`: `raw` whether any
 * file sits at the attempt's envelope path, `env` the validated result or null (NO RESULT). Valid means: a regular file of at
 * most ENVELOPE_CAP bytes (lstat: never a symlink) holding the launcher's envelope for THIS attempt (`schema`, `attempt_id`
 * equal to the attempt's, `stdout_file` bound to the attempt's `out_file`), not older than the attempt's launch record
 * (`ended_at` and the file's mtime at or after `started_at`), AND the launcher itself is done: this engine process awaited
 * its exit (`owned`), the boot ended, or its leader pid is gone or proven reused (another start time). While the launcher
 * leader is alive, an on-disk envelope is not a completion signal.
 */
export function workerResult(a, { owned = false, bootEnded = false } = {}) {
  let st;
  try { st = lstatSync(a.envelope_file); } catch { return { raw: false, env: null }; }
  const none = { raw: true, env: null };
  if (!st.isFile() || st.size > ENVELOPE_CAP) return none;
  let env;
  try { env = JSON.parse(readFileSync(a.envelope_file, 'utf8')); } catch { return none; }
  if (!env || typeof env !== 'object' || env.schema !== ENVELOPE_SCHEMA || env.attempt_id !== a.attempt_id || env.stdout_file !== a.out_file) return none;
  const since = Date.parse(a.started_at ?? ''), ended = Date.parse(env.ended_at ?? '');
  if (!Number.isFinite(since) || !Number.isFinite(ended) || ended + MTIME_SLACK_MS < since || st.mtimeMs + MTIME_SLACK_MS < since) return none;
  if (!owned && !bootEnded && a.pid) {
    const now = processInfo(a.pid);
    if (now.alive && !differentStart(now, a.leader_start ?? null)) return none; // the launcher is still running
  }
  return { raw: true, env };
}

/**
 * D10 (RCA-D10-ROUND2, round 3): the supervisor's and the publish ops' launch op `o` (supervisor-journal.mjs) read through
 * the SAME owner: its attempt id, its envelope and `.out` paths, its launcher pid and start time, and its receipt (written
 * just before the spawn) as the start of the attempt. No receipt: no result. An op's attempt id (`<op>.a<n>`) does not
 * change across its re-acts, so it does not exclude a previous run of the same op: what does is act() deleting the
 * envelope, `.out` and receipt before it writes the new receipt, and an op being re-acted only after its earlier leader
 * is proven gone. (A same-user process restoring an old envelope after that cleanup could be accepted within the 2 s
 * timestamp tolerance: a documented limit.)
 */
export function opResult(o) {
  let started = null;
  try { started = new Date(statSync(o.files.receipt).mtimeMs).toISOString(); } catch { /* no receipt: NO RESULT below */ }
  return workerResult({ attempt_id: o.attempt_id, envelope_file: o.files.envelope, out_file: o.files.out, started_at: started,
    pid: o.pid, leader_start: o.leader_start ?? null });
}

/**
 * D10: whether the VALIDATED worker result `env` (workerResult) is a successful completion: record()'s success predicate
 * (exit 0, no spawn error, a provider result) AND its ownership check (a snapshot is available and every change is inside
 * its write set or a verified RUN-STATE append). Read-only (no event).
 */
export function completedValid(E, a, env) {
  if (!env || env.exit_code !== 0 || env.spawn_error || !providerOk(a.provider, io.readIfExists(env.stdout_file))) return false;
  const now = io.snapshot(E.ctx.repoRoot);
  if (!now || !a.pre_snapshot) return false;
  const changed = io.diffSnapshots(a.pre_snapshot, now).filter(p => !under(p, a.excluded));
  return changed.every(p => under(p, a.allowed) || (p === E.P.planRel && workerRunStateAppend(planBefore(a), io.readIfExists(E.P.plan))));
}

/**
 * Settle an attempt with no in-process owner, or one whose launcher just exited. Envelope present
 * or group gone: retire() kills and awaits any surviving group member first (whole-group
 * quiescence); only then is it recorded. A live group without an envelope -> 'live' (never a
 * duplicate writer, however long it runs: elapsed time never settles an attempt, D10); unknown
 * quiescence -> judgment, locks kept, EXCEPT a completed valid result (D10: retireOrLeave records
 * `leftover_process`, releases its locks and the result is recorded); quiescent with no relevant
 * writes (or never released) -> re-queued (D11: requeue, never a count).
 */
export async function settle(E, a, { wait = 0, owned = false, bootEnded = false } = {}) {
  const { S } = E;
  const item = itemOf(S, a);
  // S1: `owned` is the launcher's own process (runAttempt); every other settle is recovery and, in a durable run, signals
  // only a verified group (engine-quiesce.mjs retire). `bootEnded`: proven gone by boot identity (the sweep).
  const how = { owned, bootEnded };
  if (!item) { if (!(await retire(S, a, E.alive, 'orphaned', how))) unquiet(S, a, null); return; }
  // D10 (RCA-D10-ROUND2): every consumer below takes the worker's result ONLY from workerResult().
  let { raw, env } = workerResult(a, how);
  if (!raw && a.status === 'intent') { // never released: no pid was recorded
    if (await retire(S, a, E.alive, 'abandoned', how)) item.state = 'pending'; else unquiet(S, a, item);
    return;
  }
  if (!env) {
    let alive = E.alive(a.pgid);
    for (const until = Date.now() + wait; alive === true && Date.now() < until && !env; alive = E.alive(a.pgid)) { await io.delay(50); ({ raw, env } = workerResult(a, how)); }
    if (!env) ({ raw, env } = workerResult(a, how));
    if (!env && alive === true) return 'live'; // a live group, or a launcher still running beside an on-disk envelope: never signalled
    if (!env && raw) { a.status = 'unknown'; return unquiet(S, a, item); } // an envelope that is not this launcher's valid result: strict, locks kept
  }
  if (!(await retireOrLeave(S, a, E.alive, 'exited', how, () => completedValid(E, a, env)))) return unquiet(S, a, item);
  if (env) return record(E, a, item, env);
  return recordCrash(E, a, item);
}

/** A RED or proof runner left by a crashed gate: live -> blocks; unknown -> judgment; gone -> retired 'abandoned', locks released. */
async function settleRunner(E, a) {
  const alive = a.status === 'intent' ? false : E.alive(a.pgid);
  if (alive === true) return 'live';
  if (alive === null || !(await retire(E.S, a, E.alive, 'abandoned'))) {
    pushJudgment(E.S, 'quiescence_unknown', a.node, `cannot prove ${a.kind} runner group ${a.pgid ?? a.pid} has exited`);
    return 'live';
  }
}

/**
 * Remove and return ({ code, node }[]) the SPENT judgments of `S`: a quiescence_unknown whose every
 * attempt has since been retired (its group proven gone), so the hazard it reported is over. A
 * worker's node stays failed (only mark retries it); a runner's gate can simply run again.
 * D11: also an older engine's persisted `parent_ceiling` / `unit_invalidation_storm` (count judgments this engine never raises).
 */
export function clearSpent(S) {
  const spent = (j) => {
    if (j.code === 'parent_ceiling' || j.code === 'unit_invalidation_storm') return true;
    const mine = S.attempts.filter(a => a.node === j.node);
    // D10: an attempt that left with a leftover_process note (completed, valid) is not a live hazard either
    return j.code === 'quiescence_unknown' && mine.length > 0 && mine.every(a => !LIVE.includes(a.status) && (a.quiesced === true || a.leftover_process !== undefined));
  };
  const cleared = S.judgments.filter(spent).map(j => ({ code: j.code, node: j.node }));
  S.judgments = S.judgments.filter(j => !spent(j));
  return cleared;
}

/** Settle every unfinished attempt left by an earlier engine or gate process (workers and runners). */
export async function reconcile(E, wait) {
  let live = false;
  for (const a of E.S.attempts) {
    if (E.live.has(a.attempt_id)) continue;
    const runner = RUNNER_KINDS.includes(a.kind);
    // A worker left 'unknown' (its item failed with quiescence_unknown) whose item is still that failure is settled again through
    // the one owner once its group can be proven gone (D11: its own envelope, or the crash path, decides; an attempt that changed
    // nothing is requeued). Once the orchestrator re-decided the item (a mark), or while the envelope is still not its valid
    // result, it is only retired (survivors killed), as before. Until then it is live: keeps its locks and blocks dispatch, so a
    // node marked failed->pending never runs beside it.
    if (!runner && a.status === 'unknown') {
      if (itemOf(E.S, a)?.state === 'failed' && (await settle(E, a, { wait })) === 'live') { live = true; continue; }
      if (a.status === 'unknown' && !(await retire(E.S, a, E.alive, 'abandoned'))) live = true;
      continue;
    }
    if (!(runner ? ['intent', 'running', 'unknown'] : UNSETTLED).includes(a.status)) continue;
    if ((runner ? await settleRunner(E, a) : await settle(E, a, { wait })) === 'live') live = true;
  }
  return live;
}

/**
 * One attempt through the launch handshake; resolves once it is settled and committed. Returns
 * true once the launch intent was committed (an actual dispatch): `job.onLaunch` runs in that same
 * commit, so round counters move only with a real dispatch.
 */
async function runAttempt(E, job) {
  const { ctx, S, P } = E;
  const { item } = job, cfg = S.config, platform = ctx.platform ?? process.platform;
  const estimate = estimateMs(cfg.timeoutMs); // D10: the recorded duration estimate, never a limit
  item.state = 'running';
  let plan;
  try {
    plan = prepareDispatch({ phase: job.phase, provider: cfg.provider, nodeId: item.id, workdir: ctx.repoRoot, repoRoot: ctx.repoRoot,
      ownership: { writes: job.writes, othersOwned: job.othersOwned }, ...(estimate ? { timeoutMs: estimate } : {}), billing: cfg.billing, allowApiBilling: ctx.allowApiBilling === true,
      promptFile: job.promptFile, permissionMode: cfg.permissionMode, modelMap: cfg.modelMap, risk: job.risk ?? item.risk ?? [],
      complexity: job.complexity ?? item.complexity ?? 'medium', modelTier: item.modelTier, reviewExecution: job.reviewExecution, role: item.role });
  } catch (e) { item.state = 'failed'; item.reason = 'dispatch refused: ' + e.message; await E.commit(); return false; }
  const env = childEnv(cfg.provider, plan.billing, ctx.env ?? process.env);
  const spec = spawnSpec(plan.executable, plan.args, platform, env);
  mkdirSync(P.attempts, { recursive: true });
  const id = 'att-' + randomUUID();
  const pre = io.snapshot(ctx.repoRoot);
  const planBefore = io.readIfExists(P.plan);
  const planBeforeFile = join(P.attempts, id + '.plan-before');
  if (planBefore !== null) writeFileSync(planBeforeFile, planBefore, { mode: 0o600 });
  const a = { attempt_id: id, kind: job.kind, node: item.id, phase: job.phase, provider: cfg.provider, model: plan.model, role: plan.role,
    status: 'intent', resources: [...(job.resources ?? [])], pre_snapshot: pre, pre_snapshot_digest: io.sha(JSON.stringify(pre)),
    plan_before_file: planBefore === null ? null : planBeforeFile, allowed: job.allowed, excluded: [...job.othersOwned],
    envelope_file: join(P.attempts, id + '.envelope.json'), out_file: join(P.attempts, id + '.out'), started_at: new Date().toISOString() };
  for (const b of E.live.values()) { b.excluded.push(...job.writes); a.excluded.push(...b.writes); }
  E.live.set(id, Object.assign(a, { writes: job.writes }));
  S.attempts.push(a);
  for (const r of a.resources) S.locks[r] = id;
  const identity = `${cfg.provider}:${plan.model}`;
  if (!S.builders.some(b => b.identity === identity && b.node === item.id)) S.builders.push({ provider: cfg.provider, model: plan.model, node: item.id, identity });
  item.attempts = (item.attempts ?? 0) + 1;
  job.onLaunch?.();
  note(S, 'DISPATCH', { node: item.id, attempt_id: id });
  try {
    await E.commit();
    await io.boundary(ctx.hooks, 'after-intent', { attempt_id: id, node: item.id });
    const child = io.startLauncher({ spawnFn: ctx.spawn, spec, cwd: ctx.repoRoot, env, platform,
      files: { promptFile: plan.promptFile, outFile: a.out_file, envelopeFile: a.envelope_file, attemptId: id } });
    const exited = new Promise(r => { child.on('exit', r); child.on('error', r); });
    child.stdin.on('error', () => {});
    await io.boundary(ctx.hooks, 'after-spawn', { attempt_id: id });
    if (!child.pid) { await exited; await settleSpawnFailure(E, a, item); return true; }
    a.pid = child.pid; a.pgid = platform === 'win32' ? null : child.pid; a.leader_start = leaderStart(a.pgid); a.status = 'launched';
    armAttempt(S, a, estimate, ctx.deadlineClock); // S1: persisted with the pid, before the release byte (D10: telemetry record)
    await E.commit();
    await io.boundary(ctx.hooks, 'after-pid', { attempt_id: id, pid: a.pid, pgid: a.pgid });
    await new Promise(r => child.stdin.end(io.RELEASE, r));
    await io.boundary(ctx.hooks, 'after-release', { attempt_id: id });
    // D10: no timer. The attempt runs until it ends by itself, however far past its estimate; elapsed time never kills it.
    await exited;
    await settle(E, a, { wait: 2000, owned: true });
    await E.commit();
    return true;
  } finally { E.live.delete(id); }
}

/** The launcher itself failed to start (no pid recorded, nothing ran): retired and requeued (D11: never failed by a count). */
async function settleSpawnFailure(E, a, item) {
  if (!(await retire(E.S, a, E.alive, 'spawn_failed', { owned: true }))) { unquiet(E.S, a, item); await E.commit(); return; }
  requeue(E, a, item, 'launcher_spawn_failed');
  await E.commit();
}

/** Whether `n` may start beside the running nodes: durable locks, scheduler conflicts/width/memory, then live admission. */
function fits(E, n, running) {
  if (n.resources.some(r => E.S.locks[r] !== undefined)) return false;
  const members = [...[...running].map(id => E.S.nodes[id]), n];
  const plain = members.map(m => ({ id: m.id, reads: m.reads, writes: m.writes, resources: m.resources, risk: m.risk,
    complexity: m.complexity, estimatedMemoryMb: m.estimatedMemoryMb }));
  const s = schedule({ phase: n.phase, nodes: plain, maxConcurrency: E.S.config.width, memoryBudgetMb: E.S.config.memoryBudgetMb ?? null });
  if (s.waves[0].nodes.length !== members.length) return false;
  if (members.length === 1) return true;
  const verdict = admit({ phase: n.phase, members: members.length, estimatedMemoryMb: members.reduce((t, m) => t + m.estimatedMemoryMb, 0) },
    E.ctx.admissionProbe ?? {});
  if (!verdict.admitted && !E.refused.has(n.id)) { E.refused.add(n.id); note(E.S, 'ADMISSION_REFUSED', { node: n.id, reasons: verdict.reasons }); }
  return verdict.admitted;
}

/**
 * Continuous dispatch of ready nodes (deps done, a dependency of another unit verified, valid RED
 * for RED-bearing deps) until nothing more can start. While `hold()` (unit checks
 * are ready) no new node starts; once nothing runs, `onIdle` (the unit checks) runs, and when it
 * reports progress dispatch continues, so checks are never starved by continuous dispatch. Every launched
 * attempt is awaited (allSettled) before this returns or rethrows, so the caller's lock is never
 * released while a sibling can still commit.
 */
export async function dispatchNodes(E, transient, { onIdle, hold } = {}) {
  const { S } = E;
  const limit = scope(S, E.ctx.until);
  const running = new Map();
  let failure = null;
  try {
    for (;;) {
      if (!failure && !S.judgments.length && !hold?.()) {
        const states = stateMemo(E);
        const ready = Object.values(S.nodes).filter(n => ['pending', 'stale'].includes(n.state) && !running.has(n.id) && !E.requeued?.has(n.id)
          && (!limit || limit.has(n.id)) && n.deps.every(d => depDone(E, n, d, states)) && redReady(E, n, transient));
        for (const n of ready) {
          if (!fits(E, n, running.keys())) continue;
          running.set(n.id, runAttempt(E, { kind: 'node', item: n, phase: n.phase, writes: n.writes, othersOwned: n.othersOwned,
            allowed: n.writes, promptFile: n.promptFile, resources: n.resources })
            .catch(e => { failure ??= e; }).finally(() => running.delete(n.id)));
        }
      }
      if (!running.size) { if (!failure && onIdle && await onIdle()) continue; break; }
      await Promise.race(running.values());
    }
  } finally { await Promise.allSettled(running.values()); }
  if (failure) throw failure;
}

/** The round counters of a review repair: the final review's, or (lazily created) the unit reviews'. */
const repairRounds = (S, r) => (r.kind === 'review' ? S.rounds.review_repairs : (S.rounds.unit_review_repairs ??= {}));

/**
 * REPAIR authorization from engine state alone: the gate review chain and the round counters. A
 * 'unit-review' repair goes through the same path with its unit's review chain (engine-unit-review.mjs).
 */
function authorize(S, r, batchOpen) {
  if (r.kind === 'review' || r.kind === 'unit-review') {
    const rx = r.review_execution;
    // Canonical gate.mjs gateReview record only: { kind:'original', outcome, findings: [{ id, severity, paths }], write_set }.
    const fail = (r.kind === 'review' ? S.review_chain ?? [] : unitChain(S, r)).find(e => e.review_execution === rx && e.outcome === 'FAIL'
      && Array.isArray(e.write_set) && Array.isArray(e.findings) && e.findings.every(f => Array.isArray(f?.paths)));
    if (!fail) return { code: 'repair_unauthorized', reason: `no canonical FAIL review record ${rx} in engine state` };
    // A repair already holding its round (re-queued by an automatic infra retry) re-dispatches within it.
    if ((repairRounds(S, r)[rx] ?? 0) >= MAX_REVIEW_REPAIRS && !r.round_held) return { code: 'round_limit', reason: `review ${rx} already had its repair` };
    if (!r.writes?.length || !r.writes.every(p => under(p, fail.write_set))) return { code: 'repair_unauthorized', reason: 'repair writes exceed the finding paths' };
    return { allowed: r.writes, phase: 'REPAIR' };
  }
  if (r.kind === 'prove') {
    if (S.rounds.prove_repair_batches >= MAX_PROVE_BATCHES && !batchOpen) return { code: 'round_limit', reason: 'two PROVE repair batches already used' };
    return { allowed: r.writes, phase: 'PROVE' };
  }
  return { code: 'repair_unauthorized', reason: `unknown repair kind ${r.kind}` };
}

/**
 * A review repair starts from the frozen candidate: any drift since the freeze (even outside every
 * node's fingerprints and the finding-bound write set) is post_freeze_drift, never absorbed into
 * the repaired candidate the confirmation reviews.
 */
function startsFromFreeze(E, r, transient) {
  const c = baseCandidate(E.ctx.repoRoot, E.S, E.S.pinned_exclusions);
  const frozen = E.S.freeze?.candidate;
  if (c.candidate_id && c.candidate_id === frozen && (r.old_candidate ?? frozen) === frozen) return true;
  transientOnce(transient, 'post_freeze_drift', r.id, `work tree is ${c.candidate_id ?? c.reason}, frozen is ${frozen ?? '(none)'}: `
    + 'unexpected drift since the freeze; the repair waits (revert the drift or decide)');
  return false;
}

/** Authorized repairs, each through the RED barrier; counters move only on a real dispatch. */
export async function runRepairs(E, transient) {
  const { S } = E;
  let batchOpen = false;
  for (const r of S.repairs) {
    if (r.state !== 'pending' || S.judgments.length || E.requeued?.has(r.id)) continue;
    const auth = authorize(S, r, batchOpen);
    if (auth.code) { transient.push(judgment(auth.code, r.id, auth.reason)); continue; }
    if (!repairRedReady(E, r, transient)) continue;
    if (r.kind === 'review' && !startsFromFreeze(E, r, transient)) continue;
    if (r.kind === 'unit-review' && !unitRepairCurrent(E, r)) continue;
    const onLaunch = () => {
      if (r.kind === 'review' || r.kind === 'unit-review') {
        const rounds = repairRounds(S, r);
        if (!r.round_held) rounds[r.review_execution] = (rounds[r.review_execution] ?? 0) + 1;
        r.round_held = true;
      } else if (!batchOpen) { S.rounds.prove_repair_batches += 1; batchOpen = true; }
    };
    // Routed like the nodes it repairs: their risk labels, and high complexity if any is high (never weaker than the default).
    const affected = Object.values(S.nodes).filter(n => n.writes.some(w => r.writes.some(p => overlap(w, p))));
    const risk = [...new Set(affected.flatMap(n => n.risk ?? []))].sort();
    const complexity = affected.some(n => n.complexity === 'high') ? 'high' : undefined;
    await runAttempt(E, { kind: 'repair', item: r, phase: auth.phase, writes: r.writes, othersOwned: [], allowed: auth.allowed,
      promptFile: r.promptFile, reviewExecution: r.review_execution, onLaunch, risk, complexity });
  }
}
