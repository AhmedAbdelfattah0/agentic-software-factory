import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './lib/test-tmp.test-helper.mjs';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { captureSources, factsFile, getFacts, putFacts } from './project-facts.mjs';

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
/** Discovery as the orchestrator does it: capture the cited paths, then store. */
const store = (dir, facts) => putFacts(dir, facts.map((f) => ({ ...f, sources: captureSources(dir, f.sources).sources })));
const ids = (r) => Object.keys(r.facts).sort();
const stale = (r) => r.stale.map((s) => `${s.id}:${s.changed.map((c) => `${c.path} ${c.why}`).join(';')}`).sort();

test('ASTF-162: discovery is stored outside the work tree and reused from any work tree of the repository', async (t) => {
  const { base, main } = repo(t);
  assert.deepEqual(getFacts(main).facts, {}, 'the first task has nothing to reuse');
  const head = git(main, 'rev-parse', 'HEAD');
  await store(main, FACTS);
  assert.ok(existsSync(factsFile(main)));
  assert.equal(relative(join(main, '.git'), factsFile(main)).replaceAll('\\', '/'), 'ai-skills/ship-ticket/project-facts.json');
  assert.deepEqual([git(main, 'status', '--porcelain', '--untracked-files=all'), git(main, 'rev-parse', 'HEAD')], ['', head], 'nothing written into the target');
  const second = join(base, 'second');
  git(main, 'worktree', 'add', '-q', '-b', 'feat/next', second);
  const r = getFacts(second);
  assert.deepEqual([ids(r), r.stale], [['branching', 'ci', 'commands', 'deployment'], []]);
  assert.deepEqual(r.facts.commands.value, { test: 'npm test' });
  assert.equal(git(second, 'status', '--porcelain', '--untracked-files=all'), '');
  write(second, 'package.json', readFileSync(join(second, 'package.json'), 'utf8').replace(/\r?\n/g, '\r\n'));
  assert.deepEqual(getFacts(second).stale, [], 'a CRLF checkout of the same content is the same source');
});

test('ASTF-162: a changed, removed, appeared or newly added source makes only the facts citing it stale', async (t) => {
  const { main } = repo(t);
  await store(main, FACTS);
  write(main, 'package.json', '{"scripts":{"test":"vitest"}}\n');
  assert.deepEqual(stale(getFacts(main)), ['commands:package.json changed']);
  assert.deepEqual(ids(getFacts(main)), ['branching', 'ci', 'deployment']);
  await store(main, [{ ...FACTS[0], value: { test: 'npx vitest' } }]);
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
  await store(main, [{ id: 'layout', value: 'one package', sources: ['.'] }]);
  write(main, '.specs/plans/T-1.md', '# plan\n');
  write(main, 'scratch/x', 'x');
  assert.deepEqual(getFacts(main).stale, []);
  write(main, 'Makefile', 'test:\n');
  assert.deepEqual(stale(getFacts(main)), ['layout:. changed']);
  for (const p of ['../outside', '/etc/hosts', '.git/config']) {
    assert.throws(() => captureSources(main, [p]), /inside the repository/);
    await assert.rejects(putFacts(main, [{ id: 'x', value: 'v', sources: { [p]: 'absent' } }]), /inside the repository/);
  }
  await assert.rejects(putFacts(main, [{ id: 'x', value: 'v', sources: {} }]), /cites no source/);
  await assert.rejects(putFacts(main, [{ id: 'x', value: 'v', sources: ['package.json'] }]), /capture/);
  for (const id of ['../x', 'a b', '', '-x']) await assert.rejects(putFacts(main, [{ id, value: 'v', sources: { 'package.json': 'absent' } }]), /safe id/);
  writeFileSync(factsFile(main), '{ broken');
  assert.deepEqual([getFacts(main).facts, getFacts(main).stale], [{}, []]);
});

test('ASTF-162: the orchestrator\'s CLI stores and reads facts, and never runs a stored value', (t) => {
  const { base, main } = repo(t);
  const input = join(base, 'facts.json'), marker = join(base, 'ran');
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
  const captured = cli('capture', '--repo', main, '--path', 'package.json', '--path', 'ci');
  assert.equal(captured.status, 0, captured.stderr);
  assert.ok(!existsSync(factsFile(main)), 'capture writes nothing');
  const { sources } = JSON.parse(captured.stdout);
  assert.deepEqual(Object.keys(sources), ['package.json', 'ci']);
  writeFileSync(input, JSON.stringify([{ id: 'commands', value: `touch ${marker}`, sources }]));
  assert.equal(cli('put', '--repo', main, '--file', input).status, 0);
  const got = cli('get', '--repo', main);
  assert.equal(got.status, 0, got.stderr);
  assert.equal(JSON.parse(got.stdout).facts.commands.value, `touch ${marker}`);
  assert.ok(!existsSync(marker));
  assert.equal(cli('run', '--repo', main).status, 1);
  assert.ok(!readFileSync(input, 'utf8').includes('"schema"'), 'the input file is not rewritten');
});

test('ASTF-162: a fact whose source changed between discovery and `put` is not stored', async (t) => {
  const { main } = repo(t);
  const read = FACTS.slice(0, 2).map((f) => ({ ...f, sources: captureSources(main, f.sources).sources }));
  write(main, 'package.json', '{"scripts":{"test":"vitest"}}\n'); // changed after the value was read
  const r = await putFacts(main, read);
  assert.deepEqual([r.stored, r.changed], [['branching'], [{ id: 'commands', changed: [{ path: 'package.json', why: 'changed' }] }]]);
  assert.deepEqual(ids(getFacts(main)), ['branching']);
});

test('ASTF-162: a source that is or goes through a symbolic link is refused, and a source that becomes one is stale', async (t) => {
  const { base, main } = repo(t);
  await store(main, [FACTS[1]]);
  write(base, 'outside/file', 'x');
  try {
    symlinkSync(join(base, 'outside'), join(main, 'linked'), 'dir');
    rmSync(join(main, 'AGENTS.md'));
    symlinkSync(join(base, 'outside', 'file'), join(main, 'AGENTS.md'));
  } catch (e) { if (e.code === 'EPERM') return t.skip('this host cannot create symbolic links'); throw e; }
  for (const p of ['AGENTS.md', 'linked', 'linked/file']) assert.throws(() => captureSources(main, [p]), /symbolic link/, p);
  assert.deepEqual(getFacts(main).stale.map((s) => s.id), ['branching']);
});
