// Pass ordinary Node test flags through. In PR CI, the changed job runs edited
// files in full, so the two focused jobs can leave those files out.
import { execFileSync, spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { strictGitEnv } from '../skills/ship-ticket/scripts/lib/git-env.mjs';

const args = process.argv.slice(2);
const changedOnly = args[0] === '--changed';
const flags = args.filter(a => a.startsWith('--') && a !== '--changed');
let files = args.filter(a => !a.startsWith('--'));
if (changedOnly || process.env.PARTITION_PR_TESTS === 'true') {
  const changed = new Set(execFileSync('git', [
    'diff', '--no-renames', '--diff-filter=AMT', '--name-only', '-z',
    (process.env.VERIFY_BASE || 'origin/main') + '...HEAD', '--',
    'skills/**/*.test.mjs', ':(glob)scripts/*.test.mjs',
  ], { encoding: 'utf8', env: strictGitEnv() }).split('\0').filter(Boolean));
  if (changedOnly) files = [...changed];
  else files = files.flatMap(pattern => {
    const matches = globSync(pattern);
    if (!matches.length) throw new Error('Missing test selection ' + pattern);
    return matches.filter(f => !changed.has(f.replaceAll('\\', '/')));
  });
}
// A bare --test would discover the entire tree.
if (files.length) {
  const result = spawnSync(process.execPath, ['--test', ...flags, ...files], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
