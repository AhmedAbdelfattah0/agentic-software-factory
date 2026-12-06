// ASTF-160: temp directories a test process creates are removed when that process ends. Only directories THIS module
// created are tracked and removed (no pattern, PID or age matching). Covers module-level fixtures that have no `t`:
// normal end and failed assertions (the 'exit' event), and controlled SIGINT/SIGTERM (a handler that exits, which runs
// 'exit'). SIGKILL cannot run any hook; a directory left that way is the host's temp-dir recovery, not synchronous teardown.
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const owned = new Set();
let armed = false;

function sweep() {
  for (const d of owned) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* reported by the residue checks, never masks the test result */ } }
  owned.clear();
}

function arm() {
  if (armed) return;
  armed = true;
  process.on('exit', sweep);
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    if (process.listenerCount(sig) === 0) process.on(sig, () => process.exit(code));
  }
}

/** mkdtemp under the OS temp dir (realpath'd), removed when the process ends or by `release` / `t.after`. */
export function tmpDir(prefix, t) {
  arm();
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  owned.add(dir);
  t?.after?.(() => release(dir));
  return dir;
}

/** Remove one directory this module created now (idempotent). A directory it did not create is never touched. */
export function release(dir) {
  if (!owned.has(dir)) return;
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); owned.delete(dir); } catch { /* still owned: the exit sweep retries */ }
}

/** Directories still owned and not yet removed: the residue check for this module's own tests. */
export const ownedNow = () => [...owned];
