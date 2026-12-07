import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const script = join(dirname(fileURLToPath(import.meta.url)), 'candidate-id.mjs');

function repo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'candidate-id-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'a');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  return dir;
}

const run = (dir, ...extra) => {
  const r = spawnSync(process.execPath, [script, '--repo', dir, '--base', 'HEAD', ...extra], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const names = (out) => out.paths.map((p) => p.path).sort();

test('--exclude <dir> excludes everything under the directory; exact files still work', (t) => {
  const dir = repo(t);
  mkdirSync(join(dir, '.specs', 'plans'), { recursive: true });
  writeFileSync(join(dir, '.specs', 'plans', 'T-1.md'), 'plan');
  writeFileSync(join(dir, '.specs-other.txt'), 'sibling with a shared prefix');
  writeFileSync(join(dir, 'src.txt'), 'code');

  const all = run(dir);
  assert.deepEqual(names(all), ['.specs-other.txt', '.specs/plans/T-1.md', 'src.txt']);

  const dirExcluded = run(dir, '--exclude', '.specs');
  assert.deepEqual(names(dirExcluded), ['.specs-other.txt', 'src.txt']);
  assert.deepEqual(names(run(dir, '--exclude', '.specs/plans/')), ['.specs-other.txt', 'src.txt']);
  assert.deepEqual(names(run(dir, '--exclude', 'src.txt')), ['.specs-other.txt', '.specs/plans/T-1.md']);

  assert.notEqual(all.candidate_id, dirExcluded.candidate_id);
  writeFileSync(join(dir, '.specs', 'plans', 'T-1.md'), 'plan edited');
  assert.equal(run(dir, '--exclude', '.specs').candidate_id, dirExcluded.candidate_id, 'excluded edits do not change the id');
});

test('an exclude that normalizes to empty is rejected, not treated as exclude-everything', (t) => {
  const dir = repo(t);
  writeFileSync(join(dir, 'src.txt'), 'code');
  for (const bad of ['', '.', './']) {
    const r = spawnSync(process.execPath, [script, '--repo', dir, '--base', 'HEAD', '--exclude', bad], { encoding: 'utf8' });
    assert.notEqual(r.status, 0, `exclude ${JSON.stringify(bad)} must fail`);
    assert.match(r.stderr, /exclude.*(empty|whole|everything)/i);
  }
});

test('tracked edits and deletions under an excluded dir are ignored with --exclude', (t) => {
  const dir = repo(t);
  const git = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
  mkdirSync(join(dir, '.specs', 'plans'), { recursive: true });
  writeFileSync(join(dir, '.specs', 'plans', 'one.md'), 'one');
  writeFileSync(join(dir, '.specs', 'plans', 'two.md'), 'two');
  git('add', '-A');
  git('commit', '-q', '-m', 'specs');
  const clean = run(dir, '--exclude', '.specs');
  writeFileSync(join(dir, '.specs', 'plans', 'one.md'), 'one edited');
  rmSync(join(dir, '.specs', 'plans', 'two.md'));
  assert.deepEqual(names(run(dir)), ['.specs/plans/one.md', '.specs/plans/two.md']);
  const excluded = run(dir, '--exclude', '.specs');
  assert.deepEqual(names(excluded), []);
  assert.equal(excluded.candidate_id, clean.candidate_id);
});

test('--entries is additive and read-only: the candidate_id and paths are identical with and without it; each entry is what the hash covered', { skip: process.platform === 'win32' ? 'platform_unsupported: the fixture creates a symlink (needs privileges on win32)' : false }, (t) => {
  const dir = repo(t);
  writeFileSync(join(dir, 'src.txt'), 'code');
  writeFileSync(join(dir, 'a.txt'), 'a2');
  mkdirSync(join(dir, 'ex')); writeFileSync(join(dir, 'ex', 'x.txt'), 'excluded');
  symlinkSync('src.txt', join(dir, 'link'));
  writeFileSync(join(dir, 'gone.txt'), 'g');
  spawnSync('git', ['-C', dir, 'add', 'gone.txt'], { encoding: 'utf8' });
  spawnSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'g'], { encoding: 'utf8' });
  unlinkSync(join(dir, 'gone.txt'));
  const plain = run(dir, '--exclude', 'ex'), withEntries = run(dir, '--exclude', 'ex', '--entries');
  assert.equal(withEntries.candidate_id, plain.candidate_id);
  assert.deepEqual(withEntries.paths, plain.paths);
  assert.equal(plain.entries, undefined, 'without the flag the output is unchanged');
  assert.ok(withEntries.entries.every((e) => !e.path.includes('\\')), 'entry paths use git\'s / spelling');
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  assert.deepEqual(withEntries.entries, [
    { path: 'a.txt', kind: 'file', mode: '100644', size: 2, sha256: sha('a2') },
    { path: 'gone.txt', kind: 'deleted', mode: '0', size: 9, sha256: sha('tombstone') },
    { path: 'link', kind: 'symlink', mode: '120000', size: 7, sha256: sha('src.txt') },
    { path: 'src.txt', kind: 'file', mode: '100644', size: 4, sha256: sha('code') },
  ]);
});

test('ASTF-159: --tree measures a written tree exactly as the work tree it came from: same id, a deletion, a mode and a symlink included; a changed mode differs', (t) => {
  const dir = repo(t);
  const g = (env, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, ...env } });
  writeFileSync(join(dir, 'b.txt'), 'b'); writeFileSync(join(dir, 'x.sh'), '#!/bin/sh\n', { mode: 0o755 }); symlinkSync('b.txt', join(dir, 'ln'));
  unlinkSync(join(dir, 'a.txt'));
  const env = { GIT_INDEX_FILE: join(dir, '.git', 'tmp-index') };
  g(env, 'read-tree', 'HEAD'); g(env, 'add', '-A');
  const tree = g(env, 'write-tree').stdout.trim();
  assert.equal(run(dir, '--tree', tree).candidate_id, run(dir).candidate_id);
  // flip whatever was recorded: a core.fileMode=false host (Windows) adds x.sh as 100644
  g(env, 'update-index', g(env, 'ls-tree', tree, 'x.sh').stdout.startsWith('100755 ') ? '--chmod=-x' : '--chmod=+x', 'x.sh');
  assert.notEqual(run(dir, '--tree', g(env, 'write-tree').stdout.trim()).candidate_id, run(dir).candidate_id, 'a mode change is seen');
});

test('ASTF-159: with core.autocrlf=true an LF work-tree file and a CRLF one both measure the same from the written tree', (t) => {
  const dir = repo(t);
  const g = (env, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, ...env } });
  g({}, 'config', 'core.autocrlf', 'true');
  writeFileSync(join(dir, 'a.txt'), 'edited\n'); writeFileSync(join(dir, 'lf.txt'), 'one\ntwo\n'); writeFileSync(join(dir, 'crlf.txt'), 'one\r\ntwo\r\n');
  const env = { GIT_INDEX_FILE: join(dir, '.git', 'tmp-index') };
  g(env, 'read-tree', 'HEAD'); g(env, 'add', '-A');
  assert.equal(run(dir, '--tree', g(env, 'write-tree').stdout.trim()).candidate_id, run(dir).candidate_id);
  // an `ident` file stored as written still checks out expanded: stored == work-tree bytes is not enough there
  writeFileSync(join(dir, '.gitattributes'), '*.id ident\n'); writeFileSync(join(dir, 'v.id'), '$Id$\n'); g(env, 'add', '-A');
  assert.notEqual(run(dir, '--tree', g(env, 'write-tree').stdout.trim()).candidate_id, run(dir).candidate_id);
});

test('ASTF-159: a filter literally NAMED unset or unspecified is still applied when --tree measures a blob equal to the work-tree bytes', (t) => {
  for (const name of ['unset', 'unspecified']) {
    const dir = repo(t);
    const g = (env, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, ...env } });
    writeFileSync(join(dir, '.gitattributes'), `*.f filter=${name}\n`); writeFileSync(join(dir, 'v.f'), 'reviewed\n');
    g({}, 'config', `filter.${name}.smudge`, 'tr a-z A-Z');
    const env = { GIT_INDEX_FILE: join(dir, '.git', 'tmp-index') };
    g(env, 'read-tree', 'HEAD'); g(env, 'add', '-A');
    assert.notEqual(run(dir, '--tree', g(env, 'write-tree').stdout.trim()).candidate_id, run(dir).candidate_id, name);
  }
});

test('ASTF-159: with core.fileMode=false the work tree and the written tree still agree on the mode Git records (the base\'s for a tracked path, 100644 for a new one)', (t) => {
  const dir = repo(t);
  const g = (env, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, ...env } });
  writeFileSync(join(dir, 'x.sh'), '#!/bin/sh\n', { mode: 0o755 }); g({}, 'add', '-A'); g({}, 'update-index', '--chmod=+x', 'x.sh'); g({}, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'exec');
  g({}, 'config', 'core.fileMode', 'false');
  writeFileSync(join(dir, 'x.sh'), '#!/bin/sh\necho edited\n', { mode: 0o644 }); // the file system shows no exec bit, Git keeps 100755
  writeFileSync(join(dir, 'new.sh'), 'n\n', { mode: 0o755 }); // a new path: Git records 100644
  const env = { GIT_INDEX_FILE: join(dir, '.git', 'tmp-index') };
  g(env, 'read-tree', 'HEAD'); g(env, 'add', '-A');
  const tree = g(env, 'write-tree').stdout.trim();
  assert.match(g(env, 'ls-tree', tree, 'x.sh').stdout, /^100755 /);
  assert.equal(run(dir, '--tree', tree).candidate_id, run(dir).candidate_id);
  // an exec bit set deliberately in the index (`update-index --chmod`) is the mode Git records
  g({}, 'add', 'new.sh'); g({}, 'update-index', '--chmod=+x', 'new.sh');
  g(env, 'update-index', '--add', '--chmod=+x', 'new.sh');
  assert.equal(run(dir, '--tree', g(env, 'write-tree').stdout.trim()).candidate_id, run(dir).candidate_id);
});
