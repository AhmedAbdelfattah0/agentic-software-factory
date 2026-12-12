// Node's complementary name filters keep long failure scenarios in the replay
// job even when their file changes. The changed job covers the remainder.
import { execFileSync, spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { strictGitEnv } from '../skills/ship-ticket/scripts/lib/git-env.mjs';

const failurePattern = [
  'unavailable delegated planner',
  'a REAL non-dictated',
  'an unavailable preferred builder',
  'a recorded owner stop',
  'a tick killed right',
  'a failed node is re-armed',
  'R9 end to end via CLI',
  'a proof whose environment moved',
  'a revalidation needs one row',
  'a task whose dependency is merged',
  'two approved tasks run concurrently',
  'a review of a DIFFERENT candidate',
  'CI status unparsable',
  'C6 supervised:',
  'C16 a mandatory verification',
  'Single Task . Manual Delivery . Publication',
  'two spellings of one installation',
  'a drive and its worker SIGKILLed',
  'a cross-provider alternate',
  'an acknowledged SKIPPED record',
].join('|');
const args = process.argv.slice(2);
const failures = args.includes('--failures');
const changedOnly = args[0] === '--changed';
const flags = args.filter(a => a.startsWith('--') && a !== '--changed' && a !== '--failures');
if (failures) flags.push('--test-name-pattern=' + failurePattern);
let files = args.filter(a => !a.startsWith('--'));
if (changedOnly || process.env.PARTITION_PR_TESTS === 'true') {
  const changed = new Set(execFileSync('git', [
    'diff', '--no-renames', '--diff-filter=AMT', '--name-only', '-z',
    (process.env.VERIFY_BASE || 'origin/main') + '...HEAD', '--',
    'skills/**/*.test.mjs', ':(glob)scripts/*.test.mjs',
  ], { encoding: 'utf8', env: strictGitEnv() }).split('\0').filter(Boolean));
  if (changedOnly) {
    files = [...changed];
    if (process.env.PARTITION_PR_TESTS === 'true') flags.push('--test-skip-pattern=' + failurePattern);
  }
  else files = files.flatMap(pattern => {
    const matches = globSync(pattern);
    if (!matches.length) throw new Error('Missing test selection ' + pattern);
    return matches.map(f => f.replaceAll('\\', '/')).filter(f => failures || !changed.has(f));
  });
  // Include edited files in both complementary selections so a new matching
  // title outside the usual replay files cannot fall between jobs.
  if (failures) files = [...new Set([...files, ...changed])];
}
// A bare --test would discover the entire tree.
if (files.length) {
  const result = spawnSync(process.execPath, ['--test', ...flags, ...files], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
