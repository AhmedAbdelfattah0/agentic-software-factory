/**
 * ASTF-152 (BRD 9.8, 21.1, 21.7; owner decision ASTF-183): while a supervisor manages a ticket's run, the Engine's state-changing
 * commands belong to it. The supervisor writes ONE marker beside the run's state (`<ticket>.supervised.json`: its wave and
 * journal) before it first acts on the ticket, and sets AI_SKILLS_SUPERVISOR=<wave id> on every engine command it runs (a launch
 * op, a succession call, the archive). run-engine.mjs refuses a state-changing command of a marked run that does not carry its
 * wave's id, with the typed refusal `supervised_run` naming the holder, so a hand-run `gate prove`, `gate ship-ready`, `drive`,
 * `mark`, `rebind`, `archive` or `adopt` is never interleaved with the supervisor's publication or merge. Read-only commands
 * (`status`, `runtime`, `preflight`) and `reconcile` (the Engine's own deadline recovery pass, run by the supervisor's sweep) stay
 * available. The variable is stripped from every model's environment (provider-env.mjs childEnv), so a worker or reviewer the
 * supervisor launched never inherits the authority. One journal manages a run: a second journal over the same run parks.
 *
 * THREAT MODEL, stated so no reviewer asks for more: this stops interleaving by mistake (a model or an operator running a gate by
 * hand against a managed ticket); it is not an anti-forgery control (whoever sets the variable by hand acts deliberately, and an
 * attacker with the same account can edit the marker). The marker is released when the wave journal no longer manages the ticket:
 * the journal is gone (the owner abandoned the wave, a new wave journal starts), or the ticket is Blocked or recorded SHIPPED. A
 * corrupt marker is refused by name (remove that one file), never silently ignored.
 */
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { durablePaths, legacyPaths } from './lib/run-placement.mjs';
import { SUPERVISOR_ENV } from './provider-env.mjs';

export { SUPERVISOR_ENV };
/** The engine commands that change a run's state (everything else reads, or is the supervisor's own bounded recovery pass). */
export const STATE_CHANGING = Object.freeze(['init', 'drive', 'resume', 'gate', 'mark', 'rebind', 'archive', 'adopt', 'handover', 'succeed', 'deviate', 'challenge']);
/** `dir` is the run's directory (enginePaths(...).dir). */
export const markerPath = (dir, ticket) => join(dir, `${ticket}.supervised.json`);

/** Whether the marker's wave journal still manages `ticket`: the journal exists, is that wave's, and the ticket is neither Blocked nor has a recorded delivery (any `ship_ready` record: SHIPPED, or the owner's hand-off, whatever its reason). */
function manages(m, ticket) {
  let J = null;
  try { J = JSON.parse(readFileSync(m.journal, 'utf8')); } catch { J = null; }
  return Boolean(J) && J.wave_id === m.wave_id && !J.blocked?.[ticket] && !J.ship_ready?.[ticket] && !J.handed_off?.[ticket]; // ASTF-135: a recorded hand-off ends it too
}

/**
 * Supervisor side: record that wave `waveId` (its `journal` file) manages `ticket`'s run `runId`. Idempotent. ONE journal manages a
 * run: another journal's live marker for the same run is returned as `{ conflict: { wave_id, journal } }` and nothing is written.
 */
export function writeMarker(dir, { ticket, runId, waveId, journal }, retry = true) {
  const file = markerPath(dir, ticket), want = JSON.stringify({ wave_id: waveId, ticket, run_id: runId, journal });
  let cur = null;
  try { cur = JSON.parse(readFileSync(file, 'utf8')); } catch { /* absent or unreadable: written below */ }
  if (cur && JSON.stringify({ wave_id: cur.wave_id, ticket: cur.ticket, run_id: cur.run_id, journal: cur.journal }) === want) return null;
  if (cur && cur.run_id === runId && cur.journal !== journal && typeof cur.journal === 'string' && manages(cur, ticket)) return { conflict: { wave_id: cur.wave_id, journal: cur.journal } };
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, want, { mode: 0o600 });
  try {
    if (cur || existsSync(file)) renameSync(tmp, file); // ours, stale, another run's or unreadable: replaced
    else {
      try { linkSync(tmp, file); } finally { unlinkSync(tmp); } // a first claim is exclusive: a concurrent first claim by another journal loses here
    }
  } catch (e) {
    if (e.code !== 'EEXIST' || !retry) throw e;
    return writeMarker(dir, { ticket, runId, waveId, journal }, false); // re-read what the winner wrote, once
  }
  return null;
}

/** Supervisor side: the supervisor is done with `ticket` without a journal record (an Engine SHIP_READY hand-over of a wave without publication): its marker, if this journal's, goes. */
export function releaseMarker(dir, ticket, journal) {
  const file = markerPath(dir, ticket);
  try { if (JSON.parse(readFileSync(file, 'utf8'))?.journal === journal) unlinkSync(file); } catch { /* absent, unreadable or another journal's: left alone */ }
}

/**
 * Engine side: null when the command may run, else { code: 'supervised_run', reason, holder }. `env` is the caller's environment.
 * `cmd` is the engine command ('gate' for every gate kind).
 */
export function supervisedRefusal({ repoRoot, ticket, runId, cmd, env = process.env }) {
  if (!STATE_CHANGING.includes(cmd)) return null;
  // the run's directory in either placement (a run not yet initialized, and a legacy one, included): the marker is where its supervisor wrote it
  let dirs;
  try { dirs = [...new Set([durablePaths(repoRoot, ticket).dir, legacyPaths(repoRoot, ticket).dir])]; } catch { return null; } // both placements, whichever holds the state: an unreadable repository is the command's own refusal
  const file = dirs.map((d) => markerPath(d, ticket)).find((f) => existsSync(f));
  if (!file) return null;
  let m;
  try { m = JSON.parse(readFileSync(file, 'utf8')); } catch { m = null; }
  if (!m || typeof m.wave_id !== 'string' || typeof m.journal !== 'string' || typeof m.run_id !== 'string')
    return { code: 'supervised_run', reason: `the supervision marker ${file} is unreadable: remove that one file if no supervisor manages ${ticket}`, holder: null };
  if (m.run_id !== runId) return null; // another run's marker
  if (!manages(m, ticket)) return null; // the wave journal is gone (abandoned), another wave's, or the supervisor is done with this ticket
  if (env[SUPERVISOR_ENV] === m.wave_id) return null;
  return { code: 'supervised_run', holder: { wave_id: m.wave_id, journal: m.journal },
    reason: `run ${runId} of ${ticket} is supervised by wave ${m.wave_id}: \`${cmd}\` is the supervisor's (the Engine controls every transition); run \`supervisor.mjs run --wave <manifest>\` to continue it` };
}
