/**
 * Persisted attempt deadlines and the D5 consumed-execution measurement (S1, P1). Node built-ins only, no local imports.
 *
 * STATUS: the measurement mechanism below is UNQUALIFIED. Its design and the G0 falsification fixtures (§8 P1-M a-f) are in
 * lib/deadline-g0.test-helper.mjs and the S1 report; not every fixture can run on a host in-session (a real wall-clock
 * step, host sleep and reboot cannot), so G0 has NOT passed and `MEASUREMENT_QUALIFIED` is false. While it is false the
 * engine by default never derives a signal from a measurement: the real clock is bound for ARMING only (the persisted
 * origin), never for enforcement; the lock-free sweep (`run-engine.mjs reconcile --deadlines`) classifies identity, reports,
 * and writes nothing, and the launcher's in-process timers stay the only enforcer. `resolveSweepClock` is the gate: the real
 * clock when MEASUREMENT_QUALIFIED or under the explicit operator opt-in ENFORCEMENT_ENV=1 (PR-1b: still UNQUALIFIED), else
 * only a clock created by `testClock()` (in-process tests; the CLI never passes one); any other injected clock is refused
 * (`deadline_clock_refused`).
 *
 * Mechanism (as designed, for falsification):
 * - Clock: `process.hrtime.bigint()`, libuv `uv_hrtime`. On darwin with libuv 1.51 (Node 22) it was MEASURED on the S1 host
 *   to equal `mach_continuous_time` (it counts host sleep) and NOT `mach_absolute_time`; on Linux it is CLOCK_MONOTONIC
 *   (suspend excluded). It is system-wide and boot-relative, so a reading taken by one process is comparable with one taken
 *   by another on the same boot (a G0 assertion, not a Node guarantee). It never reads the wall clock, so a wall-clock
 *   step can neither reduce nor invent a charge.
 * - Scope: a reading is only meaningful within one boot. The boot identity is `kern.bootsessionuuid` (darwin) or
 *   `/proc/sys/kernel/random/boot_id` (Linux): a random id made at boot, not derived from the wall clock (`kern.boottime`
 *   is, and moves when the clock is stepped, so it is not used).
 * - Charge: no ticks. `charged_ms = max(charged_ms, (now_ns - start_ns) / 1e6)` at every observation on the start boot.
 *   Execution consumed while no enforcer runs is therefore charged in full at the next observation (never dropped, never
 *   capped: `min(now - last_tick, TICK_CAP)` is rejected); the max() keeps a recorded charge from ever decreasing.
 * - Sleep: on darwin the clock counts host sleep, so sleep is CHARGED as execution. Justification (conservative): a
 *   deadline bounds how long a slot can stay held; charging sleep can only end an attempt earlier (timed_out, the
 *   existing failure route, re-run), never let one run past its bound. On Linux sleep is not charged (the worker is
 *   suspended with the host, so no execution is invented either way).
 * - Reboot: a different boot id proves every process of the start boot gone (settled by identity, no signal). The
 *   interval from the last observation to the reboot cannot be measured: it is recorded EXPLICITLY in `unmeasured`
 *   ({ reason: 'boot_changed', after_ms }), never as zero; `charged_ms` keeps the last measured value as a lower bound.
 * - Unknown boot id (neither source readable): nothing is measured; the observation is recorded as unmeasured.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, openSync, writeSync, fsyncSync, closeSync, linkSync, unlinkSync, lstatSync, fstatSync, readSync, constants as FS } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

/**
 * PR-1b round 5: the ONE safe bounded reader for files a candidate can plant (decision, sweep file, envelope, worker output):
 * lstat must show a REGULAR file (else null: absent/untrusted), it is opened O_RDONLY|O_NOFOLLOW|O_NONBLOCK, fstat must still
 * show the same regular inode, and at most `maxBytes` are read (a larger file is untrusted: null). A FIFO, a symlink (e.g. to
 * /dev/zero) or a device can therefore never block or exhaust the reader. For a regular file within the bound the bytes are
 * exactly those readFileSync returns.
 */
export function readRegular(p, maxBytes) {
  let st;
  try { st = lstatSync(p); } catch { return null; }
  if (!st.isFile() || st.size > maxBytes) return null;
  let fd;
  try { fd = openSync(p, FS.O_RDONLY | (FS.O_NOFOLLOW || 0) | (FS.O_NONBLOCK || 0)); } catch { return null; }
  try {
    const f = fstatSync(fd);
    if (!f.isFile() || f.ino !== st.ino || f.dev !== st.dev || f.size > maxBytes) return null;
    const buf = Buffer.alloc(f.size);
    let off = 0;
    while (off < f.size) { const n = readSync(fd, buf, off, f.size - off, off); if (n === 0) break; off += n; }
    return buf.subarray(0, off);
  } catch { return null; } finally { closeSync(fd); }
}
/** Size bounds for readRegular. */
export const MAX_ENVELOPE_BYTES = 1 << 20, MAX_SWEEP_BYTES = 64 << 20, MAX_DECISION_BYTES = 64, MAX_OUTPUT_BYTES = 64 << 20;
/** A JSON file through readRegular, or null (absent, untrusted, oversized or not JSON). */
export const readJsonRegular = (p, maxBytes = MAX_ENVELOPE_BYTES) => { const b = readRegular(p, maxBytes); if (b === null) return null; try { return JSON.parse(b.toString('utf8')); } catch { return null; } };

export const DEADLINE_SCHEMA = 'ship-ticket-deadline-v0';
export const CLOCK_ID = 'uv_hrtime+boot_id';
/** G0 (§8 P1-M) has not passed: see the header. Never flip this without six passing fixtures on the real host. */
export const MEASUREMENT_QUALIFIED = false;

/** The boot identity of this host (a random per-boot id), or null when it cannot be read. */
export function bootId(platform = process.platform) {
  try {
    if (platform === 'darwin') {
      const r = spawnSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 5000 });
      const id = r.status === 0 ? r.stdout.trim() : '';
      return /^[0-9A-Fa-f-]{36}$/.test(id) ? id : null;
    }
    if (platform === 'linux') {
      const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return /^[0-9a-f-]{36}$/.test(id) ? id : null;
    }
  } catch { /* unreadable */ }
  return null;
}

let memoBoot;
/** The real clock: `{ nowNs(): bigint, bootId: string|null }`. */
export function realClock() {
  memoBoot ??= { id: bootId() };
  return { nowNs: () => process.hrtime.bigint(), bootId: memoBoot.id };
}

/**
 * PR-1b: the ONE explicit operator opt-in to the still UNQUALIFIED enforcement: this environment variable set to exactly '1'
 * in the process that sweeps (it binds the real clock for that sweep) and/or the process that drives (its attempts are armed
 * with `enforcement: 'unqualified_opt_in'`, so their settlement applies the deadline-precedence rule). Nothing sets it by
 * default; MEASUREMENT_QUALIFIED stays false. Enabling it is an operator decision to run an UNQUALIFIED mechanism (G0 c, d and
 * the reboot half of e have not passed on a physical host).
 */
export const ENFORCEMENT_ENV = 'SHIP_TICKET_UNQUALIFIED_DEADLINE_ENFORCEMENT';
export const OPT_IN = 'unqualified_opt_in';
export const enforcementOptIn = (env = process.env) => env?.[ENFORCEMENT_ENV] === '1';

const TEST_CLOCK = Symbol('ship-ticket unqualified test clock');
/** A clock for in-process tests of the persisted-deadline logic: `{ bootId, nowNs }` tagged as a test clock. */
export const testClock = (clock) => Object.assign(clock, { [TEST_CLOCK]: true });
/** Whether `clock` was made by testClock(). */
export const isTestClock = (clock) => clock?.[TEST_CLOCK] === true;
/**
 * S1 (L5): the clock the deadline sweep may enforce with. MEASUREMENT_QUALIFIED -> the real clock (an injected one only when
 * it is a testClock); otherwise a testClock, the real clock under the explicit opt-in (`env` ENFORCEMENT_ENV=1, PR-1b), or
 * null (nothing measured, nothing signalled). Throws `deadline_clock_refused` for any other injected clock, so no caller can
 * enable unqualified enforcement by passing one.
 */
export function resolveSweepClock(injected, env = process.env) {
  if (injected !== undefined && injected !== null && injected[TEST_CLOCK] !== true)
    throw Object.assign(new Error('deadline_clock_refused: the D5 measurement is unqualified; only a testClock() may be injected'), { code: 'deadline_clock_refused' });
  if (injected) return injected;
  return MEASUREMENT_QUALIFIED || enforcementOptIn(env) ? realClock() : null;
}

/**
 * The persisted deadline of a just-launched attempt (its group is the attempt's pgid): limit and clock origin. PR-1b: armed
 * under the opt-in (`env`), it also carries `enforcement: 'unqualified_opt_in'` (absent otherwise: default bytes unchanged).
 */
export function armRecord(limitMs, clock = realClock(), env = process.env) {
  const start = clock.nowNs();
  return { schema: DEADLINE_SCHEMA, limit_ms: limitMs, clock: CLOCK_ID, boot_id: clock.bootId, start_ns: String(start),
    observed_ns: String(start), charged_ms: 0, unmeasured: [], measurement: MEASUREMENT_QUALIFIED ? 'qualified' : 'unqualified',
    ...(!MEASUREMENT_QUALIFIED && enforcementOptIn(env) ? { enforcement: OPT_IN } : {}) };
}

/**
 * Arm attempt `a` of state `S` right after its pid is recorded (before the release byte is sent), in a durable run only
 * (S.durable; a legacy run records nothing, byte for byte). `clock` is the in-process test clock, else the real one.
 */
export function armAttempt(S, a, limitMs, clock = null) {
  if (!S?.durable || !a?.pid) return;
  a.deadline = armRecord(limitMs, clock ?? realClock());
}

/**
 * Charge `rec` at `clock` (mutates and returns it): { charged_ms, expired, boot_ended, measured }. `measured` false means
 * this observation measured nothing (unknown or changed boot); an unmeasured interval is appended once per cause.
 */
export function observe(rec, clock) {
  const note = (reason, extra = {}) => { if (!rec.unmeasured.some(u => u.reason === reason)) rec.unmeasured.push({ reason, ...extra }); };
  if (!rec.boot_id || !clock.bootId) { note('boot_unknown'); return { charged_ms: rec.charged_ms, expired: rec.charged_ms >= rec.limit_ms, boot_ended: false, measured: false }; }
  if (clock.bootId !== rec.boot_id) {
    note('boot_changed', { after_ms: rec.charged_ms, to_boot: clock.bootId });
    return { charged_ms: rec.charged_ms, expired: rec.charged_ms >= rec.limit_ms, boot_ended: true, measured: false };
  }
  const now = clock.nowNs(), start = BigInt(rec.start_ns);
  const elapsed = Number((now > start ? now - start : 0n) / 1000000n);
  rec.charged_ms = Math.max(rec.charged_ms, elapsed);
  if (now > BigInt(rec.observed_ns)) rec.observed_ns = String(now);
  return { charged_ms: rec.charged_ms, expired: rec.charged_ms >= rec.limit_ms, boot_ended: false, measured: true };
}

// ---- PR-1b: the sweep's own file, and the deadline precedence a locked settlement derives from persisted facts -----------

/**
 * The sweep's own append-only file in the run's attempts directory (archived and retired with it). The lock-free sweep writes
 * ONLY here, never the driver's state: one JSON line per observation (`observe`: the charge it measured) and, BEFORE any
 * signal, one `signal` receipt: "this attempt's deadline expired while its group was positively verified alive" (attempt id,
 * pgid, leader_start, deadline origin, charge). Each line is a single append + fsync, so concurrent sweeps never lose each
 * other's lines; a reader skips a torn or foreign line.
 */
export const SWEEP_FILE = 'deadline-sweep.jsonl';
export const SWEEP_SCHEMA = 'ship-ticket-deadline-sweep-v0';

/** Append record `rec` (one line, fsynced) to the sweep file of the attempts directory `dir`; false when refused. */
export function appendSweep(dir, rec) {
  // no mkdir: a released attempt's directory exists; recreating one retired meanwhile would strand a file in it (m8)
  // round 5: never follows a symlink, never blocks on a FIFO, and refuses anything but a regular file (returns false)
  let fd;
  try { fd = openSync(join(dir, SWEEP_FILE), FS.O_WRONLY | FS.O_APPEND | FS.O_CREAT | (FS.O_NOFOLLOW || 0) | (FS.O_NONBLOCK || 0), 0o600); } catch { return false; }
  try {
    if (!fstatSync(fd).isFile()) return false;
    writeSync(fd, JSON.stringify({ schema: SWEEP_SCHEMA, ...rec }) + '\n'); fsyncSync(fd);
    return true;
  } finally { closeSync(fd); }
}

/** Every well-formed sweep record of attempt `a` (same attempt id, pgid and deadline origin) in `dir`. */
export function sweepRecords(dir, a) {
  const bytes = readRegular(join(dir, SWEEP_FILE), MAX_SWEEP_BYTES);
  if (bytes === null) return [];
  const text = bytes.toString('utf8');
  const out = [];
  for (const line of text.split('\n')) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r?.schema !== SWEEP_SCHEMA || r.attempt_id !== a?.attempt_id || r.pgid !== a?.pgid) continue;
    if (a.deadline && r.start_ns !== a.deadline.start_ns) continue;
    if (a.leader_start !== undefined && r.leader_start !== undefined && r.leader_start !== a.leader_start) continue;
    out.push(r);
  }
  return out;
}

/** The signal receipt of attempt `a` (the first), or null: the persisted evidence that it overran while verified alive. */
export const signalReceipt = (dir, a) => sweepRecords(dir, a).find(r => r.type === 'signal') ?? null;

/** The largest charge any sweep recorded for `a` (0 when none): a later observation never reports less. */
export const recordedCharge = (dir, a) => sweepRecords(dir, a).reduce((m, r) => Math.max(m, Number.isFinite(r.charged_ms) ? r.charged_ms : 0), 0);

/**
 * The position of envelope `env` on the deadline `rec` (ms of consumed execution at the moment the launcher wrote it), from the
 * launcher's monotonic stamp `mono_ns` (same uv_hrtime clock as the origin, same boot: a launcher never outlives its boot);
 * null when the envelope carries no stamp. Never the wall clock (`ended_at`, mtimes): a clock step cannot move it.
 */
export function envelopePosition(env, rec) {
  const d = stampDelta(env, rec);
  return d === null ? null : Number(d / 1000000n); // reporting only (ms, floored); decisions use stampLate (exact ns)
}

/** Round 5: the stamp's offset from the attempt's origin in ns (BigInt), or null (no or invalid stamp, or before the origin). */
export function stampDelta(env, rec) {
  if (typeof env?.mono_ns !== 'string' || !/^\d+$/.test(env.mono_ns) || typeof rec?.start_ns !== 'string') return null;
  const d = BigInt(env.mono_ns) - BigInt(rec.start_ns);
  return d < 0n ? null : d; // m12: a stamp before the attempt's own origin is invalid (treated as unstamped)
}

/** Round 5: on time iff stamp_ns <= start_ns + limit_ms * 1e6, compared in NANOSECONDS (never floored ms). null: no valid stamp. */
export function stampLate(env, rec) {
  const d = stampDelta(env, rec);
  return d === null ? null : d > BigInt(rec.limit_ms) * 1000000n;
}

/** Round 5: whether monotonic reading `nowNs` (BigInt or decimal string) is STRICTLY past the deadline of `rec`, in ns. */
export const pastDeadlineNs = (rec, nowNs) => BigInt(nowNs) - BigInt(rec.start_ns) > BigInt(rec.limit_ms) * 1000000n;

/** The envelope file of attempt `a` in the attempts directory `dir` (a worker records it; a sealed runner's is by id). */
export const envelopeFileOf = (a, dir) => a.envelope_file ?? join(dir, `${a.attempt_id}.envelope.json`);
const readEnvelope = (file) => readJsonRegular(file, MAX_ENVELOPE_BYTES);
/**
 * Round 4: the publish grace. The sweep stands down (no claim, no signal) for an attempt whose result is being published
 * (`resultFiles` .tmp/.result) only while its measured charge is below limit + PUBLISH_GRACE_MS; then it claims and kills
 * regardless. The grace bounds a REGULAR .tmp/.result only: a candidate able to plant one can delay the sweep's kill by at
 * most this grace (the owner's own timers kill independently while the driver lives). Trade-off: a stamped on-time result
 * whose publication has not completed within limit + grace is killed and ends timed_out (fail-safe; re-run). KNOWN RESIDUALS
 * (owner D1 same-user trust boundary, not closed): a planted unparseable regular file at the envelope name, or a planted
 * `accepted` decision file, keeps the group from being killed by the sweep.
 */
export const PUBLISH_GRACE_MS = 5000;

/** lstat-only regular-file test: ENOENT or ANY non-regular entry (FIFO, symlink, directory, device) is false; never opened. */
const regularFile = (p) => { try { return lstatSync(p).isFile(); } catch { return false; } };

/**
 * Round 4: which result files of attempt `a` exist as REGULAR files (lstat only; nothing is ever opened, so a planted FIFO or
 * a symlink to a device can neither block nor be trusted): `envelope` (the published result), `publishing` (the worker's
 * envelope temp file, opened BEFORE its stamp is taken, or the sealed runner's `.result` marker, created BEFORE its stamp).
 * Ordering: any result stamped on time has one of these present before the sweep's past-limit check, so a file that appears
 * after a claim belongs to a late stamp; no post-claim check is needed or made.
 */
export function resultFiles(a, dir) {
  const f = envelopeFileOf(a, dir);
  // round 5: the publishing markers are checked BEFORE the envelope (a rename between the two checks is then still seen)
  const publishing = regularFile(f + '.tmp') || regularFile(f + '.result');
  return { publishing, envelope: regularFile(f) };
}

// ---- PR-1b round 2: ONE atomic arbitration per attempt ---------------------------------------------------------------

/**
 * The per-attempt DECISION file `attempts/<id>.decision`: created EXCLUSIVELY, once, with `expired` (the sweep, before it
 * signals) or `accepted` (a settler, before it records a result that is not provably on time). Whoever creates it first
 * decides; it is never rewritten. Published like the N4 recovery marker: a complete fsynced temp file hard-linked into
 * place (link fails EEXIST when it exists), with an exclusive create (`wx`) fallback where the filesystem has no hard links.
 * No lock, no wait, no re-read window: an envelope published after an `expired` claim is late by construction, and a
 * result accepted first stops the sweep from ever signalling.
 */
export const decisionFile = (dir, id) => join(dir, `${id}.decision`);
const DECISIONS = new Set(['expired', 'accepted']);
const LINKLESS = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'ENOSYS', 'EMLINK']);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * The decision of attempt `id` in `dir`: 'expired', 'accepted', null (no file) or 'indeterminate': the file exists but holds
 * no valid decision after a bounded re-read (~100 ms; a `wx`-fallback writer that crashed mid-create, or a delayed writer).
 * INDETERMINATE is never acceptance and never a timeout: each side refuses to act on it (fail closed, a named judgment).
 */
export function readDecision(dir, id) {
  for (let i = 0; i < 50; i++) {
    let v;
    try { lstatSync(decisionFile(dir, id)); } catch (e) { if (e.code === 'ENOENT') return null; }
    // round 5: an entry exists; only a regular file within the bound is read (a FIFO/symlink/device is INDETERMINATE)
    v = readRegular(decisionFile(dir, id), MAX_DECISION_BYTES)?.toString('utf8').trim() ?? '';
    if (DECISIONS.has(v)) return v;
    pause(2);
  }
  return 'indeterminate';
}

/** Claim the decision `value` for attempt `id`: { won, decision } (decision: the one that holds, ours or the earlier one). */
export function claimDecision(dir, id, value) {
  if (!DECISIONS.has(value)) throw new Error(`claimDecision: ${value}`);
  const file = decisionFile(dir, id), tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let won = false;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
    try { linkSync(tmp, file); won = true; } catch (e) {
      if (e.code === 'EEXIST') { /* someone decided first */ } else if (LINKLESS.has(e.code)) {
        let fd2;
        try { fd2 = openSync(file, 'wx', 0o600); } catch (e2) { if (e2.code !== 'EEXIST') throw e2; }
        if (fd2 !== undefined) { try { writeSync(fd2, value); fsyncSync(fd2); } finally { closeSync(fd2); } won = true; }
      } else throw e;
    }
  } finally { try { unlinkSync(tmp); } catch { /* gone */ } }
  return { won, decision: won ? value : readDecision(dir, id) };
}

/**
 * THE deadline decision, for every decider (worker settle(), the sealed runner owner gateRunner, the sweep), from persisted
 * facts: FIRST a valid monotonic stamp of the result (authoritative: at or before the limit 'ontime', else 'late'), else the decision
 * file for an UNSTAMPED result (who claimed first decides; 'indeterminate' when unreadable), else a legacy receipt's
 * envelope_present:false. `env` overrides the envelope read (a sealed runner's frame header, or null for
 * "no result"). Returns 'ontime' | 'late' | 'timed_out' | 'indeterminate' | 'unknown' ('unknown' = the FROZEN rule: the launcher's own timer;
 * a result is recorded). A settler about to record a result that is not provably on time claims `accepted` first
 * (acceptClaimNeeded / claimDecision) and decides from what the claim returns, never from a snapshot.
 */
export function deadlineVerdict(a, dir, { env } = {}) {
  const result = env !== undefined ? env : readEnvelope(envelopeFileOf(a, dir));
  const decision = readDecision(dir, a.attempt_id);
  const receipt = signalReceipt(dir, a);
  const rec = a.deadline ?? (receipt ? { start_ns: receipt.start_ns, limit_ms: receipt.limit_ms } : null);
  // round 3: a VALID monotonic stamp is authoritative for its own result, whatever any decision file or receipt says: a
  // result can be stamped before the deadline and become visible (rename, frame + copies) just after it
  const late = result && rec ? stampLate(result, rec) : null;
  if (late !== null && (decision !== null || receipt || rec.enforcement === OPT_IN || rec.measurement === 'qualified')) return late ? 'late' : 'ontime'; // on time iff stamp_ns <= deadline_ns (inclusive, exact ns)
  if (decision === 'indeterminate') return 'indeterminate';
  // the decision file arbitrates UNSTAMPED results only
  if (decision === 'expired') return result ? 'late' : 'timed_out';
  if (decision === 'accepted') return result ? 'ontime' : receipt ? 'timed_out' : 'unknown';
  if (!rec) return 'unknown';
  if (result) return late === null && receipt?.envelope_present === false ? 'late' : 'unknown';
  return receipt ? 'timed_out' : 'unknown';
}

/**
 * Whether a settler must claim `accepted` before recording result `env` of attempt `a`: the result is not stamped on time,
 * and a sweep may be arbitrating it: the attempt was armed under the opt-in, or any sweep record or decision exists for it.
 * Read AFTER the result was seen, so a sweep that had not yet observed the attempt will find the result before it could claim
 * (it observes, then checks the envelope, then claims). Without the opt-in and without a sweep, nothing is written (frozen).
 */
export function acceptClaimNeeded(a, dir, env) {
  if (!a?.deadline || !env) return false;
  if (stampLate(env, a.deadline) === false) return false;
  // round 5: ANY entry at the sweep file (even one the readers refuse) means a sweep may be arbitrating
  let sweepEntry = false;
  try { lstatSync(join(dir, SWEEP_FILE)); sweepEntry = true; } catch { /* none */ }
  return a.deadline.enforcement === OPT_IN || sweepEntry || sweepRecords(dir, a).length > 0 || readDecision(dir, a.attempt_id) !== null;
}
