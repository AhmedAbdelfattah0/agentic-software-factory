/**
 * ASTF-168 (BRD 18.3): `run-engine.mjs list`: the unfinished runs of a repository, for a session that reopens it. Strictly
 * READ-ONLY: no lock, no directory, no engine open, no pinned-runtime handoff, nothing started. Derived only from what is already
 * recorded (each run's engine state, its supervision marker and that wave's journal). Only ids, codes and paths are printed:
 * never a reason text, a finding or a command's output. Resuming is the user's explicit instruction (SKILL.md "Resume").
 */
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { durablePaths, legacyPaths, exists } from './lib/run-placement.mjs';
import { markerPath } from './engine-supervised.mjs';
import { deliveryOf } from './supervisor.mjs';

export const LIST_SCHEMA = 'ship-ticket-run-list-v1';
const SUPERVISOR = join(dirname(fileURLToPath(import.meta.url)), 'supervisor.mjs');
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const word = (v) => (typeof v === 'string' && SAFE.test(v) ? v : null);
const quote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

/** The parsed JSON of `file`; null when absent; `false` when present and unreadable. */
function read(file) {
  try { if (!exists(file)) return null; const v = JSON.parse(readFileSync(file, 'utf8')); return v && typeof v === 'object' ? v : false; } catch { return false; }
}
const entries = (dir) => { try { return readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };

/** Every (ticket, state file, marker file) the repository records, in both placements and every work tree. */
function recorded(repoRoot) {
  const out = [];
  const runs = dirname(durablePaths(repoRoot, 'x').dir);
  for (const ticket of entries(runs).filter((n) => SAFE.test(n))) out.push({ ticket, state: join(runs, ticket, 'state.json'), marker: markerPath(join(runs, ticket), ticket) });
  const git = spawnSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: repoRoot, encoding: 'utf8', timeout: 15000 });
  const trees = git.status === 0 ? git.stdout.split('\0').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)) : [repoRoot];
  for (const tree of trees) {
    let dir;
    try { dir = legacyPaths(tree, 'x').dir; } catch { continue; } // a removed work tree has no private files left
    const tickets = new Set(entries(dir).map((n) => /^(.*)\.(state|supervised)\.json$/.exec(n)?.[1]).filter((n) => n && SAFE.test(n)));
    for (const ticket of tickets) out.push({ ticket, state: join(dir, `${ticket}.state.json`), marker: markerPath(dir, ticket) });
  }
  return out;
}

/** Where the engine's own state stands, in plain words. */
function engineStage(S) {
  const nodes = Object.values(S.nodes ?? {});
  const built = nodes.filter((n) => n?.state === 'done').length;
  if (S.ship_ready) return 'built, verified and reviewed';
  if ((S.review_chain ?? []).length) return 'in review';
  return nodes.length ? `building (${built} of ${nodes.length} steps done)` : 'started';
}

/** One run -> its row, or null when nothing is left of it. */
function row({ ticket, state, marker }) {
  const S = read(state), m = read(marker);
  if (S === null && m === null) return null;
  const runId = word(S?.run_id) ?? word(m?.run_id);
  const J = m && typeof m.journal === 'string' ? read(m.journal) : null;
  const wave = word(m?.wave_id);
  const base = { ticket, run_id: runId, ...(wave ? { wave_id: wave } : {}) };
  if (S === false || m === false || J === false) return { ...base, status: 'unreadable', summary: `${ticket}: its recorded state cannot be read (${[S === false && state, m === false && marker, J === false && m.journal].filter(Boolean).join(', ')}); nothing was changed` };
  const mine = J && J.wave_id === m.wave_id ? J : null;
  const rec = mine?.ship_ready?.[ticket], blocked = mine?.blocked?.[ticket];
  // the same rule `supervisor.mjs run` ends a ticket by
  if (rec && (deliveryOf(rec) ? deliveryOf(rec).end === 'shipped' : rec.shipped === true)) return null;
  if (!rec && !m && S?.ship_ready) return null; // handed over at SHIP_READY: the supervisor released it, delivery was not authorized
  const live = Object.values(mine?.ops ?? {}).find((o) => o.ticket === ticket && o.state !== 'recorded' && o.pid);
  const [status, text] = blocked ? ['blocked', `blocked (${word(blocked.code) ?? 'unknown cause'})`]
    : rec ? ['delivery_open', deliveryOf(rec)?.end === 'tracker_due' ? 'merged; its tracker item is still to be closed' : rec.merge === 'merged' ? 'merged; delivery is not finished' : 'published; waiting for the merge or its validation']
      : !S ? ['not_started', 'approved, the engine has not started it']
        : [live ? 'interrupted_or_running' : 'unfinished', `${engineStage(S)}${live ? `; an operation (${word(live.op) ?? 'unknown'}) was started and its result is not collected yet` : ''}`];
  const manifest = typeof mine?.manifest_path === 'string' ? mine.manifest_path : null;
  return { ...base, status, summary: `${ticket}: ${text}`, resume: manifest ? `node ${quote(SUPERVISOR)} run --wave ${quote(manifest)}` : null };
}

/** `run-engine.mjs list --repo <dir>`. */
export function listRuns({ repoRoot }) {
  const runs = recorded(repoRoot).map(row).filter(Boolean).sort((a, b) => a.ticket.localeCompare(b.ticket));
  return { schema: LIST_SCHEMA, runs, message: runs.length
    ? `${runs.length} unfinished run(s). Nothing is running because of this listing; resume only when the user says so.`
    : 'No unfinished run is recorded for this repository.' };
}
