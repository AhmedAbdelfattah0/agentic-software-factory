/**
 * ASTF-171 (BRD 22.1-22.3, 22.7, 22.9): tell a Factory fault from a target-project failure and an environmental one.
 *   factory      a programming error or a broken journal invariant raised by the Factory's own code, or a dead end or missed
 *                schedule the supervisor observes from its own records
 *   environment  an operating-system or timeout failure: retried, never reported
 *   anything else (a coded gate, test, review or worker outcome, an uncoded input error) is NOT a Factory fault
 * The diagnostic is built from an allowlist: error class, Factory code, Factory source locations, Factory version and runtime.
 * Never the message (it can quote project files, secrets or paths), never a ticket, wave, run, branch or project path.
 * Nothing here changes Factory source (22.3): a confirmed defect is recorded (supervisor journal `defects`) and reported (defect-report.mjs).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitOf } from './engine-runtime.mjs';
import { skillCommit } from './engine-policy.mjs';

const SCRIPTS = dirname(fileURLToPath(import.meta.url)).replace(/\\/g, '/') + '/';
const PROGRAMMING = new Set(['TypeError', 'ReferenceError', 'RangeError', 'AssertionError']);
const INVARIANTS = new Set(['op_move_refused', 'op_unknown', 'dead_end', 'missed_schedule']); // the last two are detected, never thrown (ASTF-172)
const FRAME = /^[\w-]+(?:[./][\w-]+)*\.mjs:\d+$/;

export const environmental = (e) => typeof e?.syscall === 'string' || /^E[A-Z0-9]+$/.test(e?.code ?? '') || /_timeout$/.test(e?.code ?? '');

/** The Factory source line a frame names, or null when it names none: a frame is only ever one of the Factory's own files. */
function sourceAt(frame) {
  if (typeof frame !== 'string' || !FRAME.test(frame)) return null;
  const [file, line] = frame.split(':');
  try { return readFileSync(join(SCRIPTS, file), 'utf8').split('\n')[Number(line) - 1]?.trim() ?? null; } catch { return null; }
}

/** The two lines before a frame: two identical failing lines of one file are still two places. */
const contextOf = (frame) => { const [file, line] = frame.split(':'); return [1, 2].map((n) => sourceAt(`${file}:${Number(line) - n}`)); };

/** Factory source locations of the stack, relative to the scripts directory, innermost first. */
function framesOf(e) {
  const out = [];
  let first = true;
  // the message heads the stack and may quote project content shaped like a frame: it is cut off before anything is read
  let stack = String(e?.stack ?? '');
  const message = String(e?.message ?? '');
  if (message && stack.includes(message)) stack = stack.slice(stack.indexOf(message) + message.length);
  for (const line of stack.split('\n')) {
    const m = /^\s+at (?:.*\()?(.+?):(\d+):\d+\)?$/.exec(line);
    if (!m || m[1].startsWith('node:')) continue;
    let file = m[1];
    try { if (file.startsWith('file:')) file = fileURLToPath(file); } catch { /* kept as written: it will not match */ }
    file = file.replace(/\\/g, '/');
    const frame = file.startsWith(SCRIPTS) ? `${file.slice(SCRIPTS.length)}:${m[2]}` : null;
    const own = sourceAt(frame) !== null;
    if (first && !own) return []; // raised outside the Factory's code: not its fault
    first = false;
    if (own) out.push(frame);
  }
  return out.slice(0, 5);
}

let version;
const factoryVersion = () => { if (version === undefined) { try { version = commitOf(SCRIPTS, skillCommit) ?? 'unknown'; } catch { version = 'unknown'; } } return version; };

/** The sanitized diagnostic of a fault, or null when `e` is not a Factory fault. */
export function faultOf(e) {
  if (environmental(e)) return null;
  const invariant = INVARIANTS.has(e?.code);
  // a coded error is a deliberate refusal, whatever its class; only Node's own ERR_ codes mark a programming error
  if (!invariant && (!PROGRAMMING.has(e?.name) || (typeof e.code === 'string' && !e.code.startsWith('ERR_')))) return null;
  const frames = framesOf(e);
  if (!frames.length) return null;
  return diagnostic({ error: invariant ? 'Invariant' : e.name, code: invariant ? e.code : null, frames, factory_version: factoryVersion(), node: process.versions.node, platform: process.platform });
}

/** The journal's op name reduced to the Factory's fixed vocabulary (an op name can carry a project's unit id). */
export const stageOf = (op) => /^(init|drive|step|settle|readiness|gate\.(red|reassess|prove|ship-ready|review|unit-review))(?![\w-])/.exec(String(op))?.[0] ?? 'engine';

/** Rebuild a diagnostic field by field (also for one read back from an engine child's output); null when it is not one. */
export function diagnostic(d) {
  const frames = Array.isArray(d?.frames) ? d.frames.filter((f) => sourceAt(f) !== null).slice(0, 5) : [];
  if (!frames.length || !(PROGRAMMING.has(d.error) || d.error === 'Invariant')) return null;
  const code = INVARIANTS.has(d.code) ? d.code : null;
  const only = (v, re) => (typeof v === 'string' && re.test(v) ? v : 'unknown');
  // the identity names the defect, not the occurrence: the failing source TEXT survives line shifts between releases and
  // still tells two faults of one file apart
  const id = 'fd-' + createHash('sha256').update(JSON.stringify([d.error, code, frames.map((f) => [f.split(':')[0], sourceAt(f)]), contextOf(frames[0])])).digest('hex').slice(0, 16);
  return { id, error: d.error, code, frames, factory_version: only(d.factory_version, /^[0-9a-f]{7,64}$/), node: only(d.node, /^\d+\.\d+\.\d+$/),
    platform: only(d.platform, /^(aix|android|darwin|freebsd|linux|openbsd|sunos|win32)$/) };
}

/**
 * ASTF-172: a recorded defect as it may be published, rebuilt field by field against fixed vocabularies; null when it is not one. A
 * frame must name a file of the Factory's own scripts, but not a line that still holds the same text: another version reports it.
 */
export function publishable(r) {
  const own = (f) => typeof f === 'string' && FRAME.test(f) && existsSync(join(SCRIPTS, f.split(':')[0]));
  const frames = Array.isArray(r?.frames) ? r.frames.filter(own).slice(0, 5) : [];
  if (!/^fd-[0-9a-f]{16}$/.test(r?.id) || !frames.length || !(PROGRAMMING.has(r.error) || r.error === 'Invariant') || !Number.isSafeInteger(r.occurrences)) return null;
  const only = (v, re) => (typeof v === 'string' && re.test(v) ? v : 'unknown');
  return { id: r.id, error: r.error, code: INVARIANTS.has(r.code) ? r.code : null, frames, occurrences: r.occurrences, stage: stageOf(r.stage),
    recovery: only(r.recovery, /^(retried|task_blocked|task_parked)$/), factory_version: only(r.factory_version, /^[0-9a-f]{7,64}$/),
    node: only(r.node, /^\d+\.\d+\.\d+$/), platform: only(r.platform, /^(aix|android|darwin|freebsd|linux|openbsd|sunos|win32)$/) };
}
