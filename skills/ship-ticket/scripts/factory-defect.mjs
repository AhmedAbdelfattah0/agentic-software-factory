/**
 * ASTF-171 (BRD 22.1-22.3, 22.7, 22.9): tell a Factory fault from a target-project failure and an environmental one.
 *   factory      a programming error or a broken journal invariant raised by the Factory's own code
 *   environment  an operating-system or timeout failure: retried, never reported
 *   anything else (a coded gate, test, review or worker outcome, an uncoded input error) is NOT a Factory fault
 * The diagnostic is built from an allowlist: error class, Factory code, Factory source locations, Factory version and runtime.
 * Never the message (it can quote project files, secrets or paths), never a ticket, wave, run, branch or project path.
 * Nothing here changes Factory source (22.3): a confirmed defect is only recorded (supervisor journal `defects`).
 */
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitOf } from './engine-runtime.mjs';
import { skillCommit } from './engine-policy.mjs';

const SCRIPTS = dirname(fileURLToPath(import.meta.url)).replace(/\\/g, '/') + '/';
const PROGRAMMING = new Set(['TypeError', 'ReferenceError', 'RangeError', 'AssertionError']);
const INVARIANTS = new Set(['op_move_refused', 'op_unknown']);
const FRAME = /^[\w-]+(?:[./][\w-]+)*\.mjs:\d+$/;

export const environmental = (e) => typeof e?.syscall === 'string' || /^E[A-Z0-9]+$/.test(e?.code ?? '') || /_timeout$/.test(e?.code ?? '');

/** Factory source locations of the stack, relative to the scripts directory, innermost first. */
function framesOf(stack) {
  const out = [];
  let first = true;
  for (const line of String(stack ?? '').split('\n')) {
    const m = /^\s+at (?:.*\()?(.+?):(\d+):\d+\)?$/.exec(line);
    if (!m || m[1].startsWith('node:')) continue;
    let file = m[1];
    try { if (file.startsWith('file:')) file = fileURLToPath(file); } catch { /* kept as written: it will not match */ }
    file = file.replace(/\\/g, '/');
    const frame = file.startsWith(SCRIPTS) ? `${file.slice(SCRIPTS.length)}:${m[2]}` : null;
    if (first && !(frame && FRAME.test(frame))) return []; // raised outside the Factory's code: not its fault
    first = false;
    if (frame && FRAME.test(frame)) out.push(frame);
  }
  return out.slice(0, 5);
}

let version;
const factoryVersion = () => { if (version === undefined) { try { version = commitOf(SCRIPTS, skillCommit) ?? 'unknown'; } catch { version = 'unknown'; } } return version; };

/** The sanitized diagnostic of a fault, or null when `e` is not a Factory fault. */
export function faultOf(e) {
  if (environmental(e)) return null;
  const invariant = INVARIANTS.has(e?.code);
  if (!invariant && !PROGRAMMING.has(e?.name)) return null;
  const frames = framesOf(e.stack);
  if (!frames.length) return null;
  return diagnostic({ error: invariant ? 'Invariant' : e.name, code: invariant ? e.code : null, frames, factory_version: factoryVersion(), node: process.versions.node, platform: process.platform });
}

/** Rebuild a diagnostic field by field (also for one read back from an engine child's output); null when it is not one. */
export function diagnostic(d) {
  const frames = Array.isArray(d?.frames) ? d.frames.filter((f) => typeof f === 'string' && FRAME.test(f)).slice(0, 5) : [];
  if (!frames.length || !(PROGRAMMING.has(d.error) || d.error === 'Invariant')) return null;
  const code = INVARIANTS.has(d.code) ? d.code : null;
  const word = (v) => (typeof v === 'string' && /^[\w.-]{1,64}$/.test(v) ? v : 'unknown');
  // the identity names the defect, not the occurrence: line numbers and the version move between releases of the same defect
  const id = 'fd-' + createHash('sha256').update(JSON.stringify([d.error, code, frames.map((f) => f.split(':')[0])])).digest('hex').slice(0, 16);
  return { id, error: d.error, code, frames, factory_version: word(d.factory_version), node: word(d.node), platform: word(d.platform) };
}
