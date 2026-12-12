// Node's complementary name filters keep long failure scenarios in the replay
// job even when their file changes. The changed job covers the remainder.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, globSync } from 'node:fs';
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
  '^ASTF-208:',
  '^A1 a dependency update with ordinary tests',
].join('|');
const tests = names => names.split(',').map(name => 'skills/ship-ticket/scripts/' + name + '.test.mjs');
const core = ['scripts/verification.test.mjs', ...tests('brief-start-check,gate-security,ci-recovery,candidate-id,engine-authority-test-kinds,engine-identity,engine-security-outcomes,engine-dag,engine-supervised,lib/durable-io,lib/git-env,lib/mutation-harness,lib/shape,engine-crash-ownership,run-engine-authority-class')];
const guards = ['scripts/cli.test.mjs', 'skills/ship-ticket/scripts/run-engine-repair.test.mjs', 'skills/ship-ticket/scripts/engine-accepted.test.mjs'];
const guardPattern = 'R17 every tracked|CI runs Node|Node floor|names a Node below|^T8 pure core|^D9 pure core';
const replay = tests('model-routing,brief-debate,supervisor-auto-resume,supervisor-node-recovery,run-engine-repair,run-engine-prove,gate,workspace,acceptance-multi-task,acceptance-single-task,run-engine-security-supervised,host-claims,run-engine-security,run-engine-signal-applicability');
const [mode, ...args] = process.argv.slice(2);
const partition = args.includes('--partition') || process.env.PARTITION_PR_TESTS === 'true';
const flags = args.filter(a => a.startsWith('--') && a !== '--partition');
const expand = patterns => patterns.flatMap(pattern => {
  const matches = globSync(pattern);
  if (!matches.length) throw new Error('Missing test selection ' + pattern);
  return matches.map(f => f.replaceAll('\\', '/'));
});
const changed = new Set();
if (mode === '--list-changed' || mode === '--changed' || partition) {
  const paths = execFileSync('git', [
    'diff', '--no-renames', '--diff-filter=AMT', '--name-only', '-z',
    (process.env.VERIFY_BASE || 'origin/main') + '...HEAD', '--',
    'skills/**/*.mjs', ':(glob)scripts/*.mjs',
  ], { encoding: 'utf8', env: strictGitEnv() });
  for (const path of paths.split('\0').filter(Boolean)) {
    const file = path.endsWith('.test.mjs') ? path : path.replace(/\.mjs$/, '.test.mjs');
    if (existsSync(file)) changed.add(file);
  }
}
if (mode === '--list-changed') {
  if (changed.size) console.log('changed=true');
  process.exit(0);
}
let files;
if (mode === '--changed') {
  files = [...changed];
  if (partition) flags.push('--test-skip-pattern=' + failurePattern);
} else if (mode === '--failures') {
  files = [...new Set([...expand(replay), ...changed])];
  flags.push('--test-concurrency=2', '--test-name-pattern=' + failurePattern);
} else if (mode === '--core' || mode === '--guards') {
  files = expand(mode === '--core' ? core : guards).filter(f => !changed.has(f));
  if (mode === '--guards') flags.push('--test-name-pattern=' + guardPattern);
} else if (mode === '--native') {
  files = expand(args.filter(a => !a.startsWith('--')));
  // Ubuntu already runs the core and changed files. Exclude a focused
  // title only in its own file, never because another suite uses the same words.
  if (partition) {
    const covered = new Set([...core, ...changed]);
    files = files.filter(f => !covered.has(f));
    for (const [selected, pattern] of [
      [guards.filter(f => replay.includes(f)), guardPattern + '|' + failurePattern],
      [replay, failurePattern], [guards, guardPattern],
    ]) {
      const subset = files.filter(f => selected.includes(f));
      if (!subset.length) continue;
      files = files.filter(f => !selected.includes(f));
      const skip = '--test-skip-pattern=';
      const exclusions = [pattern, ...flags.filter(a => a.startsWith(skip)).map(a => a.slice(skip.length))];
      run(subset, [...flags.filter(a => !a.startsWith(skip)), skip + exclusions.join('|')]);
    }
  }
} else throw new Error('Unknown verification selection ' + mode);
run(files, flags);

function run(files, flags) {
  // A bare --test would discover the entire tree.
  if (!files.length) return;
  const result = spawnSync(process.execPath, ['--test', ...flags, ...files], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
