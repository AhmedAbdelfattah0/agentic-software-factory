/**
 * ASTF-198 (BRD 17.4, 17.8, 17.10): a ticket that shows no meaningful progress for the quiet window is DIAGNOSED AND REPORTED,
 * never ended for it. Meaningful progress is a result: the work tree, the engine's node, review and deviation records, the set of
 * unfinished CI runs, or a publication or delivery record. A live process, a retry, a
 * new probe or a CI run still "in progress" is not progress (a launcher writes an operation's output only when it ends). Recovery stays with the existing mechanisms the report names (paced
 * retries and route fallback, dead-holder lock recovery, the sweep and settle of finished operations, the confirmed-stall cancel);
 * this adds no timer, process or signal. The record is `waits[ticket]` of the wave journal.
 */
import { createHash } from 'node:crypto';

const HOSTING = 'the checks are re-read with back-off and the ticket continues when they conclude';
const PROVIDER = 'retried with back-off over every configured route; the run continues when one answers';
/** cause -> [what the Factory is already doing, what would unblock it from outside]. */
const GUIDE = Object.freeze({
  ci_pending: [HOSTING, 'CI is queued or unreported: check runner availability, billing and the workflow triggers on the host'],
  ci_running: [HOSTING, 'CI says in progress but nothing has concluded: check the job on the host for a hang'],
  provider_failed: [PROVIDER, 'restore the provider (quota, login, outage) or configure another route'],
  route_unavailable: [PROVIDER, 'restore a configured model route or add one'],
  ci_correction_transient: ['the correction is retried with back-off', 'clear the named cause (provider, remote or engine lock)'],
  environment_fault: ['retried while the evidence changes', 'clear the named environment cause'],
  admission: ['admission is asked again with back-off', 'see what holds the resource claim'],
  base_sync: ['the base move is retried every tick; a lock whose holder died is taken over', 'check the remote and any process still holding the engine lock'],
  quiet_operation: ['it is left running: a live operation is cancelled only on a confirmed stall (no CPU, output or record moving), then retried', 'it may be legitimately slow; only if its process group does nothing but poll, stop it and the run settles it'],
  ci_external: ['the same head is re-read with back-off and diagnosed again on new evidence', 'clear the external cause on the CI host and re-run the checks'],
  // ASTF-175: a provider (gh) read failed (the checks may be fine: nothing to re-run); the detail carries the diagnosis
  github_unreadable: ['the failure was diagnosed: an unreachable or rate-limited provider is re-read with back-off until it answers; a failure of the read alone gets the normal read again and one changed approach', 'only if it persists: restore the connectivity or provider the detail names'],
  // ASTF-175: a diagnosed external prerequisite (credentials, repository access, SSO, or an answer that stays unreadable): named, never terminal
  external_prerequisite: ['the read is retried on a slow back-off; the run resumes by itself the moment it reads, with no step from you', 'do the action the detail names (it says what the diagnosis found)'],
  delivery: ['the deployment, tracker closure and cleanup are read every tick', 'check the named deployment or cleanup on its host'],
  parked: ['the step is re-evaluated every tick', 'fix the named cause'],
});

/** What a tick result says its ticket waits for, or null (it is not saying). */
export function causeOf(t) {
  if (!t || typeof t !== 'object') return null;
  if (t.held === 'admission' && !t.parked) return { code: 'admission', detail: t.cause ?? null };
  if (typeof t.parked === 'string') {
    const code = t.parked === 'ci_pending' && t.cause === 'ci_running' ? 'ci_running' : t.parked === 'ci_external' && ['github_unreadable', 'external_prerequisite'].includes(t.cause) ? t.cause : t.parked;
    return { code, detail: t.reason ?? t.leg ?? t.cause ?? null };
  }
  if (t.waiting === 'ci_runs_in_progress') return { code: t.cause ?? 'ci_pending', detail: t.reason ?? null };
  if (typeof t.waiting === 'string') return /^(base_|challenge_base)/.test(t.waiting) ? { code: 'base_sync', detail: t.code ?? t.waiting } : { code: 'parked', detail: t.waiting };
  return null;
}

export const digest = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

/**
 * Fold one tick into `waits[key]`. `results` is the digest of the ticket's results (null: unreadable, which reports nothing and
 * restarts nothing), `live` its running operations. Returns the report once the window passed, else null.
 */
export function observeWait(waits, key, { results, live, cause, now, quietMs }) {
  const prev = waits[key];
  if (results == null) return null;
  const rec = !prev || prev.results !== results ? { results, since: now, cause: cause ?? null } : { ...prev, cause: cause ?? prev.cause };
  rec.at = now;
  waits[key] = rec;
  if (now - rec.since < quietMs) return null;
  const c = rec.cause ?? (live.length ? { code: 'quiet_operation', detail: live[0].op_id } : null);
  if (!c) return null;
  const [recovery, next_action] = GUIDE[c.code] ?? GUIDE.parked;
  rec.report = { cause: c.code, detail: c.detail, since: rec.since, recovery, next_action,
    ...(live.length ? { running: live.map((o) => ({ op: o.op_id, pgid: o.pgid ?? null })) } : {}) };
  return rec.report;
}
