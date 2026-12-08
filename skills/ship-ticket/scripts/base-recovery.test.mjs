// ASTF-135: the Git step of a routine base move (base-recovery.mjs), on real temporary repositories. The supervised behaviour is in
// supervisor-base-drift.test.mjs; these pin Git-level edge cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planSync, applySync, markerLines } from './base-recovery.mjs';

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

test('ASTF-135 round 3 B: conflicts are classified from Git\'s own metadata: only a text content conflict is admitted (with the marker width git used); binary and modify/delete (even holding a literal marker line) are refused before any write', (t) => {
  const { dir, g, w } = repo(t);
  w('text.txt', 'v1\n'); w('wide.txt', 'w1\n'); w('.gitattributes', 'wide.txt conflict-marker-size=12\n'); writeFileSync(join(dir, 'bin.dat'), Buffer.from([0, 1, 2])); w('md.txt', 'm1\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  const old = g('rev-parse', 'HEAD');
  const incoming = (files, rm = []) => { g('checkout', '-q', '-B', 'up', old); for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c); for (const f of rm) g('rm', '-q', f); g('add', '-A'); g('commit', '-q', '-m', 'incoming'); return g('rev-parse', 'HEAD'); };
  const plan = (tip, task) => { g('checkout', '-q', '-B', 'feature/T-1', old); for (const [f, c] of Object.entries(task)) writeFileSync(join(dir, f), c); return planSync(dir, { branch: 'feature/T-1', oldBase: old, newBase: tip, writes: ['text.txt', 'wide.txt', 'bin.dat', 'md.txt'] }); };
  const text = plan(incoming({ 'text.txt': 'v3\n', 'wide.txt': 'w3\n' }), { 'text.txt': 'v2\n', 'wide.txt': 'w2\n' });
  assert.deepEqual([text.ok, text.conflicts, text.widths], [true, ['text.txt', 'wide.txt'], { 'text.txt': 7, 'wide.txt': 12 }], JSON.stringify(text));
  g('checkout', '-q', '--', '.'); g('clean', '-qfd');
  const bin = plan(incoming({ 'bin.dat': Buffer.from([0, 3, 3]) }), { 'bin.dat': Buffer.from([0, 2, 2]) });
  assert.deepEqual([bin.code, bin.paths], ['base_conflict_unsupported', ['bin.dat']], JSON.stringify(bin));
  g('checkout', '-q', '--', '.'); g('clean', '-qfd');
  const md = plan(incoming({}, ['md.txt']), { 'md.txt': 'm2\n>>>>>>> a literal line\n' });
  assert.deepEqual([md.code, md.paths], ['base_conflict_unsupported', ['md.txt']], JSON.stringify(md));
  assert.equal(readFileSync(join(dir, 'md.txt'), 'utf8'), 'm2\n>>>>>>> a literal line\n', 'nothing written');
});

test('ASTF-135 round 4 (e): an add/add text conflict is recoverable (git writes its markers); (d) a leftover separator or diff3 base line at the recorded width is a marker', (t) => {
  const { dir, g, w } = repo(t);
  w('x.txt', 'x\n'); g('add', '-A'); g('commit', '-q', '-m', 'base');
  const old = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'up'); w('new.txt', 'theirs\n'); g('add', '-A'); g('commit', '-q', '-m', 'incoming');
  const tip = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'feature/T-1', old); w('new.txt', 'ours\n');
  const p = planSync(dir, { branch: 'feature/T-1', oldBase: old, newBase: tip, writes: ['new.txt'] });
  assert.deepEqual([p.ok, p.conflicts], [true, ['new.txt']], JSON.stringify(p));
  for (const left of ['=======', '||||||| base', '<<<<<<< ours', '>>>>>>> theirs']) assert.deepEqual(markerLines(`kept\n${left}\n`, 7), [left], left);
  assert.deepEqual(markerLines('======== (eight: not a marker of width 7)\n|||||||| x\n', 7), []);
});
