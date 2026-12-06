// An exhaustive recovery sweep (every hit of every crash boundary, an exhaustive state search) runs as its own test, selected by
// the "exhaustive: " title prefix in `npm run verify:exhaustive` (ASTF-194), and is skipped in `npm run verify:behaviour`. A
// small representative test of the same behaviour stays in verify:behaviour (it runs wherever the sweep ran before: Linux and
// macOS; Windows skips these POSIX-only suites as it always did), so what is OS-specific (SIGKILL, process groups, journal and
// fs semantics) is still checked on macOS; the exhaustive form is checked on Linux when the
// code it protects changes. The prefix check at load keeps a gated test from being selected by neither run.
import nodeTest from 'node:test';

export const EXHAUSTIVE_RUN = process.env.VERIFY_EXHAUSTIVE === '1';
export const EXHAUSTIVE_PREFIX = 'exhaustive: ';

export function exhaustiveTest(title, opts, fn) {
  if (typeof opts === 'function') { fn = opts; opts = {}; }
  if (!title.startsWith(EXHAUSTIVE_PREFIX)) throw new Error(`exhaustiveTest title must start with "${EXHAUSTIVE_PREFIX}" so verify:exhaustive selects it: ${title}`);
  return nodeTest(title, { ...opts, skip: opts.skip || (EXHAUSTIVE_RUN ? false : 'exhaustive sweep: runs in npm run verify:exhaustive') }, fn);
}
