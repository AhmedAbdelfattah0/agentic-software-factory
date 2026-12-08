import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './lib/test-tmp.test-helper.mjs';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { factsFile, getFacts, putFacts } from './project-facts.mjs';

const CLI = fileURLToPath(new URL('./project-facts.mjs', import.meta.url));

function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8', env: scrubbedGitEnv() });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
const write = (dir, path, text) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); };

function repo(t) {
  const base = tmpDir('pf-', t), main = join(base, 'main');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  write(main, 'package.json', '{"scripts":{"test":"node --test"}}\n');
  write(main, 'AGENTS.md', '# conventions\n');
  write(main, 'ci/build.yml', 'on: push\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'c');
  return { base, main };
}

const FACTS = [
  { id: 'commands', value: { test: 'npm test' }, sources: ['package.json'] },
  { id: 'branching', value: 'feature branches off main', sources: ['AGENTS.md'] },
  { id: 'ci', value: 'ci/build.yml runs on push', sources: ['ci', 'ci/build.yml'] },
  { id: 'deployment', value: 'none found', sources: ['deploy.yml'] },
];
const ids = (r) => Object.keys(r.facts).sort();
const stale = (r) => r.stale.map((s) => `${s.id}:${s.changed.map((c) => `${c.path} ${c.why}`).join(';')}`).sort();

test('ASTF-162: discovery is stored outside the work tree and reused from any work tree of the repository', async (t) => {
  const { base, main } = repo(t);
  assert.deepEqual(getFacts(main).facts, {}, 'the first task has nothing to reuse');
  const head = git(main, 'rev-parse', 'HEAD');
  await putFacts(main, FACTS);
  assert.ok(existsSync(factsFile(main)));
  assert.equal(relative(join(main, '.git'), factsFile(main)).replaceAll('\\', '/'), 'ai-skills/ship-ticket/project-facts.json');
  assert.deepEqual([git(main, 'status', '--porcelain', '--untracked-files=all'), git(main, 'rev-parse', 'HEAD')], ['', head], 'nothing written into the target');
  const second = join(base, 'second');
  git(main, 'worktree', 'add', '-q', '-b', 'feat/next', second);
  const r = getFacts(second);
  assert.deepEqual([ids(r), r.stale], [['branching', 'ci', 'commands', 'deployment'], []]);
  assert.deepEqual(r.facts.commands.value, { test: 'npm test' });
  assert.equal(git(second, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('ASTF-162: a changed, removed, appeared or newly added source makes only the facts citing it stale', async (t) => {
  const { main } = repo(t);
  await putFacts(main, FACTS);
  write(main, 'package.json', '{"scripts":{"test":"vitest"}}\n');
  assert.deepEqual(stale(getFacts(main)), ['commands:package.json changed']);
  assert.deepEqual(ids(getFacts(main)), ['branching', 'ci', 'deployment']);
  await putFacts(main, [{ ...FACTS[0], value: { test: 'npx vitest' } }]);
  assert.deepEqual(getFacts(main).stale, [], 'refreshing the stale fact keeps the others');

  write(main, 'ci/release.yml', 'on: tag\n'); // a new CI file, not yet committed
  assert.deepEqual(stale(getFacts(main)), ['ci:ci changed']);
  rmSync(join(main, 'ci/release.yml'));
  rmSync(join(main, 'AGENTS.md'));
  write(main, 'deploy.yml', 'target: prod\n');
  assert.deepEqual(stale(getFacts(main)), ['branching:AGENTS.md missing', 'deployment:deploy.yml appeared']);
});

test('ASTF-162: the root listing ignores the Factory\'s own artifacts and ignored files; unsafe or uncited facts are refused; a damaged cache is empty', async (t) => {
  const { main } = repo(t);
  write(main, '.gitignore', 'scratch/\n');
  await putFacts(main, [{ id: 'layout', value: 'one package', sources: ['.'] }]);
  write(main, '.specs/plans/T-1.md', '# plan\n');
  write(main, 'scratch/x', 'x');
  assert.deepEqual(getFacts(main).stale, []);
  write(main, 'Makefile', 'test:\n');
  assert.deepEqual(stale(getFacts(main)), ['layout:. changed']);
  for (const sources of [[], ['../outside'], ['/etc/hosts'], ['.git/config']]) await assert.rejects(putFacts(main, [{ id: 'x', value: 'v', sources }]), /source/);
  writeFileSync(factsFile(main), '{ broken');
  assert.deepEqual([getFacts(main).facts, getFacts(main).stale], [{}, []]);
});

test('ASTF-162: the orchestrator\'s CLI stores and reads facts, and never runs a stored value', (t) => {
  const { base, main } = repo(t);
  const input = join(base, 'facts.json'), marker = join(base, 'ran');
  writeFileSync(input, JSON.stringify([{ id: 'commands', value: `touch ${marker}`, sources: ['package.json'] }]));
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
  assert.equal(cli('put', '--repo', main, '--file', input).status, 0);
  const got = cli('get', '--repo', main);
  assert.equal(got.status, 0, got.stderr);
  assert.equal(JSON.parse(got.stdout).facts.commands.value, `touch ${marker}`);
  assert.ok(!existsSync(marker));
  assert.equal(cli('run', '--repo', main).status, 1);
  assert.ok(!readFileSync(input, 'utf8').includes('"schema"'), 'the input file is not rewritten');
});
