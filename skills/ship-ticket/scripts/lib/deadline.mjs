/**
 * Persisted attempt duration records and the D5 consumed-execution measurement (S1, P1). Node built-ins only, no local imports.
 *
 * D10 (owner, 2026-11-28): execution duration is PASSIVE TELEMETRY. The record keeps its S1 name and fields (`deadline`,
 * `limit_ms`, `charged_ms`; persisted state is never renamed), but `limit_ms` is the recorded ESTIMATE and `charged_ms`
 * the measured duration: nothing in the engine or the supervisor signals, fails or settles an attempt because a record
 * shows its estimate exceeded. The boot identity stays a recovery proof (another boot id: every process of the start boot
 * is gone).
 *
 * The sweep (`run-engine.mjs reconcile --deadlines`) observes each live record with the real clock (or an injected
 * one, tests only), so `charged_ms` is the measured duration so far and a changed boot id settles the attempt by identity.
 * Nothing decides on the measurement; a host whose boot id cannot be read records the observation as unmeasured.
 *
 * Mechanism:
 * - Clock: `process.hrtime.bigint()`, libuv `uv_hrtime`. On darwin with libuv 1.51 (Node 22) it was MEASURED on the S1 host
 *   to equal `mach_continuous_time` (it counts host sleep) and NOT `mach_absolute_time`; on Linux it is CLOCK_MONOTONIC
 *   (suspend excluded). It is system-wide and boot-relative, so a reading taken by one process is comparable with one taken
 *   by another on the same boot (not a Node guarantee). It never reads the wall clock, so a wall-clock
 *   step can neither reduce nor invent a charge.
 * - Scope: a reading is only meaningful within one boot. The boot identity is `kern.bootsessionuuid` (darwin) or
 *   `/proc/sys/kernel/random/boot_id` (Linux): a random id made at boot, not derived from the wall clock (`kern.boottime`
 *   is, and moves when the clock is stepped, so it is not used).
 * - Charge: no ticks. `charged_ms = max(charged_ms, (now_ns - start_ns) / 1e6)` at every observation on the start boot.
 *   Execution consumed while no enforcer runs is therefore charged in full at the next observation (never dropped, never
 *   capped: `min(now - last_tick, TICK_CAP)` is rejected); the max() keeps a recorded charge from ever decreasing.
 * - Sleep: on darwin the clock counts host sleep, so sleep is CHARGED as execution (conservative: the recorded duration is
 *   then an upper bound; D10: it decides nothing). On Linux sleep is not charged (the worker is suspended with the host).
 * - Reboot: a different boot id proves every process of the start boot gone (settled by identity, no signal). The
 *   interval from the last observation to the reboot cannot be measured: it is recorded EXPLICITLY in `unmeasured`
 *   ({ reason: 'boot_changed', after_ms }), never as zero; `charged_ms` keeps the last measured value as a lower bound.
 * - Unknown boot id (neither source readable): nothing is measured; the observation is recorded as unmeasured.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const DEADLINE_SCHEMA = 'ship-ticket-deadline-v0';
export const CLOCK_ID = 'uv_hrtime+boot_id';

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

/** The clock the deadline sweep observes with: the injected one (in-process tests), else the real clock. */
export const resolveSweepClock = (injected) => injected ?? realClock();

/** The persisted duration record of a just-launched attempt (its group is the attempt's pgid): estimate and clock origin. */
export function armRecord(limitMs, clock = realClock()) {
  const start = clock.nowNs();
  return { schema: DEADLINE_SCHEMA, limit_ms: limitMs, clock: CLOCK_ID, boot_id: clock.bootId, start_ns: String(start),
    observed_ns: String(start), charged_ms: 0, unmeasured: [], measurement: 'measured' };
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
 * Charge `rec` at `clock` (mutates and returns it): { charged_ms, expired, boot_ended, measured }. D10: `expired` (the
 * measured duration reached the estimate) is telemetry; no caller acts on it. `measured` false means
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
