// ASTF-159 (BRD 8.4, 15.1-15.4): a task's workspace is created or adopted by code on its prerequisite revision, native Git only,
// with the caller's checkout, ignored files, existing branches and unrelated workspaces untouched. Real repositories throughout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { prepareWorkspace } from './workspace.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'workspace.mjs');
const sh = (cwd, ...a) => { const r = spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };

/** A caller checkout on main with a bare remote, a dirty tracked file, an untracked file and an ignored file of the user's. */
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ws-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, 'remote.git'), caller = join(dir, 'caller');
  sh(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  sh(dir, 'init', '-q', '-b', 'main', caller);
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) sh(caller, 'config', k, v);
  writeFileSync(join(caller, '.gitignore'), 'secret.env\n');
  writeFileSync(join(caller, 'shared.txt'), 'base\n');
  sh(caller, 'add', '-A'); sh(caller, 'commit', '-q', '-m', 'base');
  sh(caller, 'remote', 'add', 'origin', bare); sh(caller, 'push', '-q', 'origin', 'main'); sh(caller, 'fetch', '-q', 'origin');
  writeFileSync(join(caller, 'shared.txt'), 'the user is editing this\n'); // the caller's uncommitted work, on a path both tasks will own
  writeFileSync(join(caller, 'secret.env'), 'KEY=1\n');
  writeFileSync(join(caller, 'notes.txt'), 'untracked\n');
  return { dir, bare, caller, base: sh(caller, 'rev-parse', 'HEAD') };
}
const userWork = (w) => ({ shared: readFileSync(join(w.caller, 'shared.txt'), 'utf8'), secret: readFileSync(join(w.caller, 'secret.env'), 'utf8'), notes: readFileSync(join(w.caller, 'notes.txt'), 'utf8'),
  head: sh(w.caller, 'rev-parse', 'HEAD'), branch: sh(w.caller, 'branch', '--show-current'), status: sh(w.caller, 'status', '--porcelain', '--ignored') });

test('two tasks with overlapping source paths each get their own workspace on the base; the caller\'s dirty checkout, ignored and untracked files are untouched', (t) => {
  const w = world(t), before = userWork(w);
  const a = prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'A'), branch: 'feat/A', base: 'origin/main' });
  const b = prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'B'), branch: 'feat/B', base: 'origin/main' });
  for (const [r, k] of [[a, 'A'], [b, 'B']]) {
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.action, 'created');
    const wt = join(w.dir, 'wt', k);
    assert.equal(sh(wt, 'rev-parse', 'HEAD'), w.base, `${k} starts on the base revision`);
    assert.equal(sh(wt, 'branch', '--show-current'), `feat/${k}`);
    assert.equal(readFileSync(join(wt, 'shared.txt'), 'utf8'), 'base\n', `${k} sees the committed base, not the user's edit`);
    assert.equal(sh(wt, 'status', '--porcelain'), '', `${k} is clean`);
  }
  writeFileSync(join(w.dir, 'wt', 'A', 'shared.txt'), 'A work\n'); // overlapping writes stay in their own workspace
  assert.equal(readFileSync(join(w.dir, 'wt', 'B', 'shared.txt'), 'utf8'), 'base\n');
  assert.deepEqual(userWork(w), before, 'the caller checkout (HEAD, branch, dirty, untracked and ignored files) is exactly as it was');
});

test('an existing branch is used where it is and never moved; one with its own work and a missing prerequisite is refused unchanged', (t) => {
  const w = world(t);
  sh(w.caller, 'branch', 'feat/E', w.base);
  const tip = sh(w.caller, 'rev-parse', 'feat/E');
  const r = prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'E'), branch: 'feat/E', base: 'origin/main' });
  assert.equal(r.ok, true); assert.equal(sh(w.caller, 'rev-parse', 'feat/E'), tip, 'the branch did not move');
  // a branch with commits of its own, asked to hold a commit it does not have
  sh(w.caller, 'checkout', '-q', '-b', 'own', w.base); writeFileSync(join(w.caller, 'own.txt'), 'x'); sh(w.caller, 'add', 'own.txt'); sh(w.caller, 'commit', '-q', '-m', 'own');
  const ownTip = sh(w.caller, 'rev-parse', 'own'); sh(w.caller, 'checkout', '-q', 'main');
  sh(w.caller, 'checkout', '-q', '-b', 'dep', w.base); writeFileSync(join(w.caller, 'dep.txt'), 'x'); sh(w.caller, 'add', 'dep.txt'); sh(w.caller, 'commit', '-q', '-m', 'dep');
  const dep = sh(w.caller, 'rev-parse', 'dep'); sh(w.caller, 'checkout', '-q', 'main');
  const bad = prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'own'), branch: 'own', base: 'dep', require: [dep] });
  assert.equal(bad.ok, false); assert.equal(bad.code, 'branch_missing_prerequisite');
  assert.equal(existsSync(join(w.dir, 'wt', 'own')), false); assert.equal(sh(w.caller, 'rev-parse', 'own'), ownTip);
});

test('a task whose dependency is merged starts on a base that holds the merge result; a base that lacks it is refused', (t) => {
  const w = world(t);
  const other = join(w.dir, 'other'); sh(w.dir, 'clone', '-q', w.bare, other);
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) sh(other, 'config', k, v);
  writeFileSync(join(other, 'dep.txt'), 'dependency\n'); sh(other, 'add', '-A'); sh(other, 'commit', '-q', '-m', 'dependency merged'); sh(other, 'push', '-q', 'origin', 'main');
  const merge = sh(other, 'rev-parse', 'HEAD');
  const stale = prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'D'), branch: 'feat/D', base: 'origin/main', require: [merge] });
  assert.equal(stale.code, 'base_missing_prerequisite', 'the caller has not fetched the merge yet: a stale base is never used');
  const ok = prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'D'), branch: 'feat/D', base: 'origin/main', require: [merge], fetch: true });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(sh(join(w.dir, 'wt', 'D'), 'rev-parse', 'HEAD'), merge);
  assert.equal(readFileSync(join(w.dir, 'wt', 'D', 'dep.txt'), 'utf8'), 'dependency\n');
});

test('an existing workspace of the task is adopted as it is: dirty, untracked and ignored files stay; a restart repeats nothing', (t) => {
  const w = world(t);
  const wt = join(w.dir, 'wt', 'A');
  assert.equal(prepareWorkspace({ repo: w.caller, worktree: wt, branch: 'feat/A', base: 'origin/main' }).action, 'created');
  writeFileSync(join(wt, 'shared.txt'), 'task edit\n'); writeFileSync(join(wt, 'secret.env'), 'KEY=2\n'); writeFileSync(join(wt, 'new.txt'), 'n\n');
  const head = sh(wt, 'rev-parse', 'HEAD');
  const again = prepareWorkspace({ repo: w.caller, worktree: wt, branch: 'feat/A', base: 'origin/main' });
  assert.equal(again.ok, true, `${JSON.stringify(again)}\n${sh(w.caller, 'worktree', 'list', '--porcelain')}`); assert.equal(again.action, 'adopted'); assert.equal(again.dirty, true);
  assert.equal(sh(wt, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(wt, 'shared.txt'), 'utf8'), 'task edit\n');
  assert.equal(readFileSync(join(wt, 'secret.env'), 'utf8'), 'KEY=2\n');
  assert.equal(readFileSync(join(wt, 'new.txt'), 'utf8'), 'n\n');
  assert.equal(sh(w.caller, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 2, 'no second worktree was added');
});

test('a path or branch that belongs to something else is refused with nothing written', (t) => {
  const w = world(t), before = userWork(w);
  // an unrelated directory at the path
  const dirPath = join(w.dir, 'wt', 'X'); mkdirSync(dirPath, { recursive: true }); writeFileSync(join(dirPath, 'keep.txt'), 'mine\n');
  const x = prepareWorkspace({ repo: w.caller, worktree: dirPath, branch: 'feat/X', base: 'origin/main' });
  assert.equal(x.code, 'path_not_a_worktree'); assert.equal(readFileSync(join(dirPath, 'keep.txt'), 'utf8'), 'mine\n');
  assert.equal(spawnSync('git', ['-C', w.caller, 'rev-parse', '--verify', '--quiet', 'refs/heads/feat/X']).status, 1, 'no branch was created');
  // a worktree of the repository on another branch
  const other = join(w.dir, 'wt', 'Y'); prepareWorkspace({ repo: w.caller, worktree: other, branch: 'feat/Y', base: 'origin/main' });
  assert.equal(prepareWorkspace({ repo: w.caller, worktree: other, branch: 'feat/Z', base: 'origin/main' }).code, 'worktree_wrong_branch');
  // a branch another workspace holds
  assert.equal(prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'Y2'), branch: 'feat/Y', base: 'origin/main' }).code, 'branch_in_use');
  // the caller's own checkout is never a candidate for another task's branch
  assert.equal(prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'M'), branch: 'main', base: 'origin/main' }).code, 'branch_in_use');
  // malformed input and an unknown base
  assert.equal(prepareWorkspace({ repo: w.caller, worktree: 'relative/path', branch: 'feat/R', base: 'origin/main' }).code, 'bad_input');
  assert.equal(prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'R'), branch: '-bad', base: 'origin/main' }).code, 'bad_input');
  assert.equal(prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'R'), branch: 'feat/R', base: 'origin/nope' }).code, 'base_unreachable');
  const after = userWork(w); assert.deepEqual(after, before);
});

test('an existing branch or workspace is used only on its prerequisite revision: one strictly behind the base, or lacking a required commit, is refused and left as it is', (t) => {
  const w = world(t);
  const other = join(w.dir, 'other'); sh(w.dir, 'clone', '-q', w.bare, other);
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) sh(other, 'config', k, v);
  writeFileSync(join(other, 'dep.txt'), 'dependency\n'); sh(other, 'add', '-A'); sh(other, 'commit', '-q', '-m', 'merged'); sh(other, 'push', '-q', 'origin', 'main');
  const merge = sh(other, 'rev-parse', 'HEAD');
  const wt = join(w.dir, 'wt', 'A'); assert.equal(prepareWorkspace({ repo: w.caller, worktree: wt, branch: 'feat/A', base: 'origin/main' }).action, 'created'); // before the base moved here
  sh(w.caller, 'branch', 'feat/L', w.base); // an old branch with no work of its own
  const lag = prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'L'), branch: 'feat/L', base: 'origin/main', fetch: true });
  assert.equal(lag.code, 'branch_behind_base'); assert.equal(sh(w.caller, 'rev-parse', 'feat/L'), w.base, 'the branch did not move'); assert.equal(existsSync(join(w.dir, 'wt', 'L')), false);
  const req = prepareWorkspace({ repo: w.caller, worktree: join(w.dir, 'wt', 'L'), branch: 'feat/L', base: 'origin/main', require: [merge], fetch: true });
  assert.equal(req.code, 'branch_missing_prerequisite');
  // an adopted workspace is judged the same way
  const behind = prepareWorkspace({ repo: w.caller, worktree: wt, branch: 'feat/A', base: 'origin/main', fetch: true });
  assert.equal(behind.code, 'worktree_behind_base'); assert.equal(sh(wt, 'rev-parse', 'HEAD'), w.base);
});

test('a workspace with uncommitted work is resumed after the base moved; a fetch writes only the remote-tracking ref, whatever the configured mapping', (t) => {
  const w = world(t), wt = join(w.dir, 'wt', 'R');
  assert.equal(prepareWorkspace({ repo: w.caller, worktree: wt, branch: 'feat/R', base: 'origin/main' }).ok, true);
  writeFileSync(join(wt, 'wip.txt'), 'the task\'s work so far\n');
  const other = join(w.dir, 'other'); sh(w.dir, 'clone', '-q', w.bare, other);
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) sh(other, 'config', k, v);
  writeFileSync(join(other, 'dep.txt'), 'merged\n'); sh(other, 'add', '-A'); sh(other, 'commit', '-q', '-m', 'merged'); sh(other, 'push', '-q', 'origin', 'main');
  sh(w.caller, 'branch', 'mirror', w.base);
  sh(w.caller, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/main:refs/heads/mirror');
  const r = prepareWorkspace({ repo: w.caller, worktree: wt, branch: 'feat/R', base: 'origin/main', fetch: true });
  assert.deepEqual([r.ok, r.action, r.dirty], [true, 'adopted', true]);
  assert.equal(r.base_oid, sh(other, 'rev-parse', 'HEAD'), 'the base is the freshly fetched one');
  assert.equal(sh(w.caller, 'rev-parse', 'mirror'), w.base, 'no local branch moved');
});

test('a registered workspace whose directory is gone is named stale, not reported as a branch in use', (t) => {
  const w = world(t), wt = join(w.dir, 'wt', 'G');
  assert.equal(prepareWorkspace({ repo: w.caller, worktree: wt, branch: 'feat/G', base: 'origin/main' }).ok, true);
  rmSync(wt, { recursive: true, force: true });
  const gone = prepareWorkspace({ repo: w.caller, worktree: wt, branch: 'feat/G', base: 'origin/main' });
  assert.equal(gone.code, 'worktree_registration_stale', `${JSON.stringify(gone)}\n${sh(w.caller, 'worktree', 'list', '--porcelain')}`);
});

test('the CLI prints one JSON line: exit 0 when prepared, 2 when refused, 1 on usage', (t) => {
  const w = world(t);
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
  const ok = run('prepare', '--repo', w.caller, '--worktree', join(w.dir, 'wt', 'C'), '--branch', 'feat/C', '--base', 'origin/main');
  assert.equal(ok.status, 0, ok.stderr); assert.equal(JSON.parse(ok.stdout).action, 'created');
  const no = run('prepare', '--repo', w.caller, '--worktree', join(w.dir, 'wt', 'C2'), '--branch', 'feat/C', '--base', 'origin/main');
  assert.equal(no.status, 2); assert.equal(JSON.parse(no.stdout).code, 'branch_in_use');
  assert.equal(run('prepare', '--repo', w.caller).status, 1);
});
