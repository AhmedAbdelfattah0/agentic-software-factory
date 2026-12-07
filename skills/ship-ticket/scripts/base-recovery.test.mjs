// ASTF-135: the Git step of a routine base move (base-recovery.mjs), on real temporary repositories. The supervised behaviour is in
// supervisor-base-drift.test.mjs; these pin Git-level edge cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planSync, applySync } from './base-recovery.mjs';

function repo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'base-recovery-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const g = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main');
  return { dir, g, w: (p, c) => writeFileSync(join(dir, p), c) };
}
const caseInsensitive = (dir) => { writeFileSync(join(dir, 'ci-probe'), ''); const r = existsSync(join(dir, 'CI-PROBE')); rmSync(join(dir, 'ci-probe')); return r; };

test('ASTF-135 review #8: an incoming case-only rename is not an untracked file in the way (case-insensitive file systems)', (t) => {
  const { dir, g, w } = repo(t);
  w('readme.md', 'base\n'); w('src.txt', 'x\n'); g('add', '-A'); g('commit', '-q', '-m', 'base');
  const old = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'up');
  g('mv', 'readme.md', 'README.md'); g('commit', '-q', '-m', 'rename');
  const tip = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'feature/T-1', old);
  w('src.txt', 'task\n');
  const p = planSync(dir, { branch: 'feature/T-1', oldBase: old, newBase: tip, writes: ['src.txt'], head: true });
  assert.equal(p.ok, true, JSON.stringify(p));
  const a = applySync(dir, { ...p, branch: 'feature/T-1' });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(readFileSync(join(dir, 'src.txt'), 'utf8'), 'task\n');
  assert.equal(g('ls-files', 'README.md'), 'README.md');
  if (caseInsensitive(dir)) t.diagnostic('ran on a case-insensitive file system (the case it guards)');
});

test('ASTF-135 round 2 #3: on a CASE-SENSITIVE file system an incoming readme.md -> README.md never overwrites a second, ignored README.md', (t) => {
  const { dir, g, w } = repo(t);
  if (caseInsensitive(dir)) { t.skip('needs a case-sensitive file system (Linux): two spellings are one entry here'); return; }
  w('readme.md', 'base\n'); w('src.txt', 'x\n'); w('.gitignore', 'README.md\n'); g('add', '-A'); g('commit', '-q', '-m', 'base');
  const old = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'up'); g('mv', 'readme.md', 'README.md'); g('add', '-f', 'README.md'); g('commit', '-q', '-m', 'rename');
  const tip = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'feature/T-1', old);
  w('README.md', 'my ignored notes\n'); w('src.txt', 'task\n');
  const p = planSync(dir, { branch: 'feature/T-1', oldBase: old, newBase: tip, writes: ['src.txt'], head: true });
  assert.equal(p.code, 'base_sync_would_overwrite', JSON.stringify(p));
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'my ignored notes\n');
});

test('ASTF-135 round 2 #5: a staged deletion whose file is back on disk (git rm --cached) is refused, never silently cleared', (t) => {
  const { dir, g, w } = repo(t);
  w('a.txt', '1\n'); w('keep.txt', 'k\n'); g('add', '-A'); g('commit', '-q', '-m', 'base');
  const old = g('rev-parse', 'HEAD');
  w('b.txt', 'incoming\n'); g('add', '-A'); g('commit', '-q', '-m', 'incoming');
  const tip = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'feature/T-1', old);
  g('rm', '-q', '--cached', 'keep.txt');
  const p = planSync(dir, { branch: 'feature/T-1', oldBase: old, newBase: tip, writes: ['a.txt'], head: true });
  assert.deepEqual([p.code, p.paths], ['base_sync_staged_change', ['keep.txt']], JSON.stringify(p));
  assert.equal(g('ls-files', 'keep.txt'), '', 'the staged deletion is still staged');
});

test('ASTF-135 review #9: a branch moved under a planned move refuses before the work tree is touched', (t) => {
  const { dir, g, w } = repo(t);
  w('a.txt', '1\n'); g('add', '-A'); g('commit', '-q', '-m', 'base');
  const old = g('rev-parse', 'HEAD');
  w('b.txt', 'incoming\n'); g('add', '-A'); g('commit', '-q', '-m', 'incoming');
  const tip = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'feature/T-1', old);
  w('a.txt', 'task\n');
  const p = planSync(dir, { branch: 'feature/T-1', oldBase: old, newBase: tip, writes: ['a.txt'], head: true });
  assert.equal(p.ok, true, JSON.stringify(p));
  g('commit', '-q', '--allow-empty', '-m', 'someone else');
  const a = applySync(dir, { ...p, branch: 'feature/T-1' });
  assert.equal(a.code, 'base_sync_branch_moved');
  assert.equal(existsSync(join(dir, 'b.txt')), false, 'the work tree did not move');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'task\n');
});
