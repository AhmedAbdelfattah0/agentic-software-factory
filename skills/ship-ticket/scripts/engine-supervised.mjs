/**
 * ASTF-152 (BRD 9.8, 21.1, 21.7; owner decision ASTF-183): while a supervisor manages a ticket's run, the Engine's state-changing
 * commands belong to it. The supervisor writes ONE marker beside the run's state (`<ticket>.supervised.json`: its wave and
 * journal) before it first acts on the ticket, and sets AI_SKILLS_SUPERVISOR=<wave id> on every engine command it runs (a launch
 * op, a succession call, the archive). run-engine.mjs refuses a state-changing command of a marked run that does not carry its
 * wave's id, with the typed refusal `supervised_run` naming the holder, so a hand-run `gate prove`, `gate ship-ready`, `drive`,
 * `mark`, `rebind`, `archive` or `adopt` is never interleaved with the supervisor's publication or merge. Read-only commands
 * (`status`, `runtime`, `preflight`, `reconcile`) and the supervisor's own commands are unaffected.
 *
 * THREAT MODEL, stated so no reviewer asks for more: this stops interleaving by mistake (a model or an operator running a gate by
 * hand against a managed ticket); it is not an anti-forgery control (whoever sets the variable by hand acts deliberately, and an
 * attacker with the same account can edit the marker). The marker is released when the wave journal no longer manages the ticket:
 * the journal is gone (the owner abandoned the wave, a new wave journal starts), or the ticket is Blocked or recorded SHIPPED. A
 * corrupt marker is refused by name (remove that one file), never silently ignored.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { enginePaths } from './lib/run-placement.mjs';

export const SUPERVISOR_ENV = 'AI_SKILLS_SUPERVISOR';
/** The engine commands that change a run's state (everything else reads, or is the supervisor's own bounded recovery pass). */
export const STATE_CHANGING = Object.freeze(['init', 'drive', 'resume', 'gate', 'mark', 'clear-unit', 'rebind', 'archive', 'adopt', 'succeed']);
/** `dir` is the run's directory (enginePaths(...).dir). */
export const markerPath = (dir, ticket) => join(dir, `${ticket}.supervised.json`);

/** Supervisor side: record that wave `waveId` (its `journal` file) manages `ticket`'s run `runId`. Idempotent. */
export function writeMarker(dir, { ticket, runId, waveId, journal }) {
  const file = markerPath(dir, ticket), want = JSON.stringify({ wave_id: waveId, ticket, run_id: runId, journal });
  try { if (readFileSync(file, 'utf8') === want) return; } catch { /* absent or different: written below */ }
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, want, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Engine side: null when the command may run, else { code: 'supervised_run', reason, holder }. `env` is the caller's environment.
 * `cmd` is the engine command ('gate' for every gate kind).
 */
export function supervisedRefusal({ repoRoot, ticket, runId, cmd, env = process.env }) {
  if (!STATE_CHANGING.includes(cmd)) return null;
  let P;
  try { P = enginePaths(repoRoot, ticket); } catch { return null; } // an unreadable placement is the command's own refusal
  if (!P) return null;
  const file = markerPath(P.dir, ticket);
  if (!existsSync(file)) return null;
  let m;
  try { m = JSON.parse(readFileSync(file, 'utf8')); } catch { m = null; }
  if (!m || typeof m.wave_id !== 'string' || typeof m.journal !== 'string' || typeof m.run_id !== 'string')
    return { code: 'supervised_run', reason: `the supervision marker ${file} is unreadable: remove that one file if no supervisor manages ${ticket}`, holder: null };
  if (m.run_id !== runId) return null; // another run's marker
  let J = null;
  try { J = JSON.parse(readFileSync(m.journal, 'utf8')); } catch { J = null; }
  if (!J || J.wave_id !== m.wave_id) return null; // the wave journal is gone: the wave is abandoned, nothing manages the run
  if (J.blocked?.[ticket] || typeof J.ship_ready?.[ticket]?.shipped === 'boolean') return null; // the supervisor is done with this ticket
  if (env[SUPERVISOR_ENV] === m.wave_id) return null;
  return { code: 'supervised_run', holder: { wave_id: m.wave_id, journal: m.journal },
    reason: `run ${runId} of ${ticket} is supervised by wave ${m.wave_id}: \`${cmd}\` is the supervisor's (the Engine controls every transition); run \`supervisor.mjs run --wave <manifest>\` to continue it` };
}
