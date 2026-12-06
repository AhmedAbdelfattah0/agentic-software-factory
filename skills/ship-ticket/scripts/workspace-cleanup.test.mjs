// ASTF-160 (B37, BRD 15.7/15.8): delivery-time cleanup against real repositories: a main checkout, a local bare remote and a
// linked work tree whose branch was pushed by refspec (as the publish step does), so no upstream is configured.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, symlinkSync, readlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { legacyPaths } from './lib/run-placement.mjs';
import { archiveViaEngine } from './supervisor.mjs';
import { tmpDir } from './lib/test-tmp.test-helper.mjs';
import { cleanupWorkspace, deleteBranchAt, preserveIgnored } from './workspace-cleanup.mjs';

const G = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

function world(t) {
  const root = tmpDir('wscl-', t);
  const remote = join(root, 'remote.git'), main = join(root, 'main'), wt = join(root, 'wt-T1');
  G(root, 'init', '-q', '--bare', remote);
  mkdirSync(main); G(main, 'init', '-q', '-b', 'main'); writeFileSync(join(main, 'a.txt'), 'a'); writeFileSync(join(main, '.gitignore'), '.env.local\nreport/\nnode_modules/\n'); G(main, 'add', '-A'); G(main, 'commit', '-q', '-m', 'base');
  G(main, 'remote', 'add', 'origin', remote); G(main, 'push', '-q', 'origin', 'main');
  G(main, 'worktree', 'add', '-q', '-b', 'feat/T1', wt);
  writeFileSync(join(wt, 'b.txt'), 'b'); G(wt, 'add', '-A'); G(wt, 'commit', '-q', '-m', 'work');
  const oid = G(wt, 'rev-parse', 'HEAD');
  G(wt, 'push', '-q', 'origin', `${oid}:refs/heads/feat/T1`); // by refspec: no upstream, like publish-ops
  const common = join(main, '.git');
  const calls = [];
  const input = (over = {}) => ({ common, worktree: wt, branch: 'feat/T1', remote: 'origin', oid, archive: async () => { calls.push('archive'); return join(root, 'archived'); }, ...over });
  return { root, remote, main, wt, oid, common, calls, input,
    branches: () => G(main, 'branch', '--format=%(refname:short)').split('\n'),
    remoteHas: () => G(main, 'ls-remote', 'origin', 'refs/heads/feat/T1').startsWith(oid) };
}

test('a delivered, clean, pushed work tree and its branch are removed; the remote branch stays; archive ran once', async (t) => {
  const w = world(t);
  const r = await cleanupWorkspace(w.input());
  assert.equal(r.outcome, 'cleaned', JSON.stringify(r));
  assert.deepEqual(r.steps, ['archived', 'worktree_removed', 'branch_deleted']);
  assert.equal(existsSync(w.wt), false);
  assert.ok(!w.branches().includes('feat/T1'));
  assert.ok(w.remoteHas(), 'the remote branch (the open PR head) is untouched');
  assert.deepEqual(w.calls, ['archive']);
});

test('a second cleanup is a no-op and does not archive again', async (t) => {
  const w = world(t);
  await cleanupWorkspace(w.input());
  const again = await cleanupWorkspace(w.input());
  assert.deepEqual([again.outcome, again.noop, again.steps], ['cleaned', true, []]);
  assert.deepEqual(w.calls, ['archive']);
});

test('dirty (modified or untracked) work is preserved and the ticket is deferred', async (t) => {
  for (const make of [(w) => writeFileSync(join(w.wt, 'b.txt'), 'edited'), (w) => writeFileSync(join(w.wt, 'new.txt'), 'u')]) {
    const w = world(t); make(w);
    const r = await cleanupWorkspace(w.input());
    assert.deepEqual([r.outcome, r.reason], ['deferred', 'dirty']);
    assert.ok(existsSync(w.wt) && w.branches().includes('feat/T1'));
    assert.deepEqual(w.calls, []);
    writeFileSync(join(w.wt, 'b.txt'), 'b'); rmSync(join(w.wt, 'new.txt'), { force: true }); // prerequisite satisfied: the same call now completes
    assert.equal((await cleanupWorkspace(w.input())).outcome, 'cleaned');
  }
});

test('unpushed work is preserved: a newer local commit, and a branch the remote does not hold', async (t) => {
  const w = world(t);
  writeFileSync(join(w.wt, 'c.txt'), 'c'); G(w.wt, 'add', '-A'); G(w.wt, 'commit', '-q', '-m', 'unpushed');
  assert.equal((await cleanupWorkspace(w.input())).reason, 'head_not_recorded_commit');
  assert.ok(existsSync(w.wt));
  const v = world(t);
  G(v.main, 'push', '-q', 'origin', ':refs/heads/feat/T1'); // remote lost the branch
  assert.equal((await cleanupWorkspace(v.input())).reason, 'not_pushed');
  assert.ok(existsSync(v.wt) && v.branches().includes('feat/T1'));
});

test('an active ticket is untouched', async (t) => {
  const w = world(t);
  assert.equal((await cleanupWorkspace(w.input({ active: true }))).reason, 'ticket_active');
  assert.ok(existsSync(w.wt) && w.branches().includes('feat/T1') && w.calls.length === 0);
});

test('the main work tree is never removed', async (t) => {
  const w = world(t);
  assert.equal((await cleanupWorkspace(w.input({ worktree: w.main, branch: 'main' }))).reason, 'is_main_worktree');
  assert.ok(existsSync(w.main));
});

test('interrupted cleanup resumes: work tree already removed, branch and registration left over', async (t) => {
  const w = world(t);
  G(w.main, 'worktree', 'remove', w.wt); // the interrupted run got this far
  const r = await cleanupWorkspace(w.input({ archived: join(w.root, 'archived') }));
  assert.equal(r.outcome, 'cleaned');
  assert.deepEqual(r.steps, ['branch_deleted']);
  assert.ok(!w.branches().includes('feat/T1'));
  assert.deepEqual(w.calls, [], 'a recorded archive is not repeated');
});

test('a work tree directory deleted by hand leaves a stale registration that is pruned, then the branch is removed', async (t) => {
  const w = world(t);
  rmSync(w.wt, { recursive: true, force: true });
  const r = await cleanupWorkspace(w.input());
  assert.deepEqual([r.outcome, r.steps], ['cleaned', ['worktree_pruned', 'branch_deleted']]);
});

test('a failed archive keeps everything and defers', async (t) => {
  const w = world(t);
  const r = await cleanupWorkspace(w.input({ archive: async () => { throw Object.assign(new Error('x'), { code: 'run_mismatch' }); } }));
  assert.equal(r.reason, 'archive_failed:run_mismatch');
  assert.ok(existsSync(w.wt) && w.branches().includes('feat/T1'));
});

test('cleanup leaves no files of its own behind in the repository', async (t) => {
  const w = world(t);
  await cleanupWorkspace(w.input());
  assert.deepEqual(readdirSync(w.root).sort(), ['main', 'remote.git']);
});

// ---- end to end: the REAL `run-engine archive` before the real removal (the loss ASTF-160 closes: a removed work tree took its
// private run directory, with the run's state, engine log and usage ledger, along) ----
test('the run records archived by run-engine survive the removal of the work tree that held them', async (t) => {
  const w = world(t);
  const P = legacyPaths(w.wt, 'T1'); // the work tree's own git dir: git worktree remove deletes it
  mkdirSync(dirname(P.state), { recursive: true });
  writeFileSync(P.state, JSON.stringify({ run_id: 'run-1', seq: 0 })); writeFileSync(P.log, '{"seq":0}\n');
  const r = await cleanupWorkspace(w.input({ archive: async () => archiveViaEngine({ worktree: w.wt, key: 'T1', run_id: 'run-1' }) }));
  assert.equal(r.outcome, 'cleaned', JSON.stringify(r));
  assert.equal(existsSync(w.wt), false);
  assert.match(r.archived, /archive[\\/]T1[\\/]run-1-1$/);
  assert.equal(readFileSync(join(r.archived, 'state.json'), 'utf8'), JSON.stringify({ run_id: 'run-1', seq: 0 }), 'the state outlives the work tree');
  assert.equal(readFileSync(join(r.archived, 'engine.jsonl'), 'utf8'), '{"seq":0}\n');
  assert.ok(existsSync(join(r.archived, 'manifest.json')));
});

test('the host deleted the head branch after the merge: a recorded merge lets cleanup finish; without it the work stays', async (t) => {
  const w = world(t);
  G(w.main, 'push', '-q', 'origin', ':refs/heads/feat/T1');
  assert.equal((await cleanupWorkspace(w.input())).reason, 'not_pushed');
  assert.ok(existsSync(w.wt));
  const r = await cleanupWorkspace(w.input({ merged: true }));
  assert.equal(r.outcome, 'cleaned', JSON.stringify(r));
  assert.ok(!existsSync(w.wt) && !w.branches().includes('feat/T1'));
});

test('a merged record does not excuse a remote branch that holds a DIFFERENT commit', async (t) => {
  const w = world(t);
  G(w.main, 'push', '-q', '-f', 'origin', 'main:refs/heads/feat/T1');
  assert.equal((await cleanupWorkspace(w.input({ merged: true }))).reason, 'not_pushed');
  assert.ok(existsSync(w.wt));
});

test('only this ticket\'s stale registration is removed, not another missing work tree', async (t) => {
  const w = world(t);
  const other = join(w.root, 'wt-T2');
  G(w.main, 'worktree', 'add', '-q', '-b', 'feat/T2', other);
  rmSync(other, { recursive: true, force: true }); rmSync(w.wt, { recursive: true, force: true });
  assert.equal((await cleanupWorkspace(w.input())).outcome, 'cleaned');
  assert.match(G(w.main, 'worktree', 'list', '--porcelain'), /wt-T2/, 'the other ticket registration is untouched');
});

test('a caller GIT_DIR cannot redirect the checks to another repository', async (t) => {
  const w = world(t), decoy = world(t);
  const saved = process.env.GIT_DIR; process.env.GIT_DIR = decoy.common;
  t.after(() => { if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved; });
  assert.equal((await cleanupWorkspace(w.input())).outcome, 'cleaned');
  assert.ok(existsSync(decoy.wt), 'the decoy repository is untouched');
});

test('a locked work tree is refused by git (no --force) and everything stays; a recorded archive is not repeated', async (t) => {
  const w = world(t);
  G(w.main, 'worktree', 'lock', w.wt);
  const r = await cleanupWorkspace(w.input({ archived: join(w.root, 'archived') }));
  assert.match(r.reason, /^worktree_remove_refused/);
  assert.ok(existsSync(w.wt) && w.branches().includes('feat/T1'));
  assert.deepEqual(w.calls, [], 'archived is recorded: archive() is not called again');
});

test('a local branch that is not the recorded commit is not deleted', async (t) => {
  const w = world(t);
  G(w.main, 'worktree', 'remove', w.wt);
  G(w.main, 'branch', '-f', 'feat/T1', 'main'); // moved off the pushed commit
  const r = await cleanupWorkspace(w.input());
  assert.equal(r.reason, 'branch_moved');
  assert.ok(w.branches().includes('feat/T1'));
});

test('a checkout switched to another commit while the archive ran is not removed (re-checked right before removal)', async (t) => {
  const w = world(t);
  const r = await cleanupWorkspace(w.input({ archive: async () => { G(w.wt, 'checkout', '-q', '--detach', 'main'); return join(w.root, 'archived'); } }));
  assert.equal(r.reason, 'head_not_recorded_commit');
  assert.ok(existsSync(w.wt), 'the checkout the user moved to survives');
});

test('an edit hidden from status by assume-unchanged or skip-worktree is treated as dirty', async (t) => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    const w = world(t);
    G(w.wt, 'update-index', flag, 'b.txt'); writeFileSync(join(w.wt, 'b.txt'), 'hidden edit');
    assert.equal(G(w.wt, 'status', '--porcelain'), '', 'status alone cannot see it');
    assert.equal((await cleanupWorkspace(w.input())).reason, 'hidden_index_flags');
    assert.ok(existsSync(w.wt));
  }
});

test('a branch still checked out in another work tree is kept, even though its commit is pushed', async (t) => {
  const w = world(t);
  const other = join(w.root, 'wt-other');
  G(w.main, 'worktree', 'add', '-q', '-f', other, 'feat/T1'); // git allows a second checkout of the branch with --force
  const r = await cleanupWorkspace(w.input());
  assert.equal(r.reason, 'branch_checked_out', JSON.stringify(r));
  assert.ok(w.branches().includes('feat/T1') && existsSync(other));
});

// ---- git-ignored files (BRD 15.8: user modifications) ----
const kept = (w, rel) => join(w.common, 'ai-skills', 'ship-ticket', 'preserved', 'feat_T1', rel);

test('ignored files are preserved at their own path in the primary work tree; generated directories are dropped; the primary stays clean', async (t) => {
  const w = world(t);
  writeFileSync(join(w.wt, '.env.local'), 'SECRET=1');
  mkdirSync(join(w.wt, 'report', 'sub'), { recursive: true }); writeFileSync(join(w.wt, 'report', 'sub', 'r.html'), 'evidence');
  mkdirSync(join(w.wt, 'node_modules', 'x'), { recursive: true }); writeFileSync(join(w.wt, 'node_modules', 'x', 'i.js'), 'cache');
  const r = await cleanupWorkspace(w.input());
  assert.equal(r.outcome, 'cleaned', JSON.stringify(r));
  assert.equal(readFileSync(join(w.main, '.env.local'), 'utf8'), 'SECRET=1');
  assert.equal(readFileSync(join(w.main, 'report', 'sub', 'r.html'), 'utf8'), 'evidence');
  assert.equal(existsSync(join(w.main, 'node_modules')), false, 'generated output is not carried over');
  assert.equal(G(w.main, 'status', '--porcelain'), '', 'preserved files stay ignored in the primary: never committable');
  assert.ok(r.steps.some((x) => x.startsWith('preserved_ignored:2+0')), JSON.stringify(r.steps));
});

test('an identical file already in the primary is a duplicate; a different one is never overwritten and both versions survive', async (t) => {
  const w = world(t);
  writeFileSync(join(w.wt, '.env.local'), 'mine'); writeFileSync(join(w.main, '.env.local'), 'mine');
  mkdirSync(join(w.wt, 'report')); writeFileSync(join(w.wt, 'report', 'a.txt'), 'ticket version');
  mkdirSync(join(w.main, 'report')); writeFileSync(join(w.main, 'report', 'a.txt'), 'user version');
  const r = await cleanupWorkspace(w.input());
  assert.equal(r.outcome, 'cleaned', JSON.stringify(r));
  assert.equal(readFileSync(join(w.main, 'report', 'a.txt'), 'utf8'), 'user version', 'the user file is untouched');
  assert.equal(readFileSync(kept(w, 'report/a.txt'), 'utf8'), 'ticket version');
  assert.equal(existsSync(kept(w, '.env.local')), false, 'an identical duplicate is dropped');
  assert.equal(readFileSync(join(w.main, '.env.local'), 'utf8'), 'mine');
});

test('an earlier aside copy is never overwritten: a different version gets the next numbered name', async (t) => {
  const w = world(t);
  writeFileSync(join(w.main, '.env.local'), 'user'); writeFileSync(join(w.wt, '.env.local'), 'one');
  mkdirSync(dirname(kept(w, '.env.local')), { recursive: true }); writeFileSync(kept(w, '.env.local'), 'older aside');
  await cleanupWorkspace(w.input());
  assert.equal(readFileSync(kept(w, '.env.local'), 'utf8'), 'older aside');
  assert.equal(readFileSync(kept(w, '.env.local') + '.1', 'utf8'), 'one');
});

test('a file that is not ignored in the primary is kept beside the repository, never placed where it could be committed', async (t) => {
  const w = world(t);
  writeFileSync(join(w.root, 'wt-excludes'), 'ticket-only.txt\n');
  G(w.main, 'config', 'extensions.worktreeConfig', 'true');
  G(w.wt, 'config', '--worktree', 'core.excludesFile', join(w.root, 'wt-excludes')); // ignored for the ticket work tree only
  writeFileSync(join(w.wt, 'ticket-only.txt'), 'x');
  const r = await cleanupWorkspace(w.input());
  assert.equal(r.outcome, 'cleaned', JSON.stringify(r));
  assert.equal(existsSync(join(w.main, 'ticket-only.txt')), false);
  assert.equal(readFileSync(kept(w, 'ticket-only.txt'), 'utf8'), 'x');
});

test('a preservation failure keeps the work tree and the branch', async (t) => {
  const w = world(t);
  writeFileSync(join(w.wt, '.env.local'), 'x'); writeFileSync(join(w.main, '.env.local'), 'different');
  mkdirSync(join(w.common, 'ai-skills', 'ship-ticket'), { recursive: true });
  writeFileSync(join(w.common, 'ai-skills', 'ship-ticket', 'preserved'), 'a file where the directory must be');
  const r = await cleanupWorkspace(w.input());
  assert.match(r.reason, /^preserve_failed/);
  assert.ok(existsSync(w.wt) && w.branches().includes('feat/T1'));
});

test('a build-named directory inside a user directory is kept; generated top-level output (.venv, target) is dropped', async (t) => {
  const w = world(t);
  G(w.main, 'config', 'core.excludesFile', join(w.root, 'ex')); writeFileSync(join(w.root, 'ex'), '.private/\n.venv/\ntarget/\n');
  mkdirSync(join(w.wt, '.private', 'build'), { recursive: true }); writeFileSync(join(w.wt, '.private', 'build', 'plan.md'), 'plan');
  mkdirSync(join(w.wt, '.venv', 'bin'), { recursive: true }); writeFileSync(join(w.wt, '.venv', 'bin', 'python'), 'x');
  mkdirSync(join(w.wt, 'target')); writeFileSync(join(w.wt, 'target', 'o.bin'), 'x');
  const r = await cleanupWorkspace(w.input());
  assert.equal(r.outcome, 'cleaned', JSON.stringify(r));
  assert.equal(readFileSync(join(w.main, '.private', 'build', 'plan.md'), 'utf8'), 'plan');
  assert.equal(existsSync(join(w.main, '.venv')) || existsSync(join(w.main, 'target')), false);
});

test('a place in the primary that cannot take the file (a file where a directory must be) sends it aside instead of deferring forever', async (t) => {
  const w = world(t);
  G(w.main, 'config', 'core.excludesFile', join(w.root, 'ex')); writeFileSync(join(w.root, 'ex'), 'foo\n');
  writeFileSync(join(w.main, 'foo'), 'a file named foo in the primary');
  mkdirSync(join(w.wt, 'foo')); writeFileSync(join(w.wt, 'foo', 'bar'), 'ticket');
  const r = await cleanupWorkspace(w.input());
  assert.equal(r.outcome, 'cleaned', JSON.stringify(r));
  assert.equal(readFileSync(join(w.main, 'foo'), 'utf8'), 'a file named foo in the primary');
  assert.equal(readFileSync(kept(w, 'foo/bar'), 'utf8'), 'ticket');
});

test('a symlink is preserved as a symlink and never followed out of the destination', { skip: process.platform === 'win32' && 'symlinks' }, async (t) => {
  const w = world(t), outside = join(w.root, 'outside');
  mkdirSync(outside);
  symlinkSync('a.txt', join(w.wt, '.env.local')); // an ignored symlink to a tracked file
  symlinkSync(outside, join(w.main, 'report-dir')); // a symlinked parent in the primary
  mkdirSync(join(w.wt, 'report-dir')); writeFileSync(join(w.wt, 'report-dir', 'x'), 'x');
  G(w.main, 'config', 'core.excludesFile', join(w.root, 'ex')); writeFileSync(join(w.root, 'ex'), 'report-dir/\n');
  const r = await cleanupWorkspace(w.input());
  assert.equal(r.outcome, 'cleaned', JSON.stringify(r));
  assert.equal(readlinkSync(join(w.main, '.env.local')), 'a.txt');
  assert.deepEqual(readdirSync(outside), [], 'nothing was written through the symlinked parent');
  assert.equal(readFileSync(kept(w, 'report-dir/x'), 'utf8'), 'x');
});

test('an earlier preserved symlink is never written through when a later file lands below it', { skip: process.platform === 'win32' && 'symlinks' }, async (t) => {
  const w = world(t), outside = join(w.root, 'outside');
  mkdirSync(outside); mkdirSync(dirname(kept(w, 'report/x')), { recursive: true }); rmSync(dirname(kept(w, 'report/x')), { recursive: true });
  symlinkSync(outside, kept(w, 'report')); // what an earlier cleanup of this branch left: `report` was a symlink
  writeFileSync(join(w.main, 'report'), 'a file named report in the primary'); // so the primary cannot take report/x either
  mkdirSync(join(w.wt, 'report')); writeFileSync(join(w.wt, 'report', 'x'), 'x');
  const r = await cleanupWorkspace(w.input());
  assert.equal(r.outcome, 'cleaned', JSON.stringify(r));
  assert.deepEqual(readdirSync(outside), [], 'nothing was written through the symlink');
});

test('a file changed after the first preservation pass is caught by the second: both versions survive', async (t) => {
  const w = world(t);
  writeFileSync(join(w.wt, '.env.local'), 'v1');
  const first = preserveIgnored({ worktree: w.wt, primary: w.main, common: w.common, branch: 'feat/T1' });
  assert.deepEqual(first, { copied: 1, kept_aside: 0 });
  writeFileSync(join(w.wt, '.env.local'), 'v2 edited meanwhile');
  const second = preserveIgnored({ worktree: w.wt, primary: w.main, common: w.common, branch: 'feat/T1' });
  assert.deepEqual(second, { copied: 0, kept_aside: 1 });
  assert.equal(readFileSync(join(w.main, '.env.local'), 'utf8'), 'v1');
  assert.equal(readFileSync(kept(w, '.env.local'), 'utf8'), 'v2 edited meanwhile');
});

test('an edit hidden by BOTH assume-unchanged and skip-worktree is treated as dirty', async (t) => {
  const w = world(t);
  G(w.wt, 'update-index', '--assume-unchanged', '--skip-worktree', 'b.txt'); writeFileSync(join(w.wt, 'b.txt'), 'hidden');
  assert.equal((await cleanupWorkspace(w.input())).reason, 'hidden_index_flags');
});

// ---- the host's record of a merged PR whose head branch was deleted ----
test('a deleted head branch is accepted when the host reports this exact head merged, and refused when it does not', async (t) => {
  const w = world(t);
  G(w.main, 'push', '-q', 'origin', ':refs/heads/feat/T1');
  assert.equal((await cleanupWorkspace(w.input({ mergeEvidence: async () => false }))).reason, 'not_pushed');
  assert.ok(existsSync(w.wt));
  assert.equal((await cleanupWorkspace(w.input({ mergeEvidence: async () => true }))).outcome, 'cleaned');
});

// ---- the compare-and-delete, without a race: the branch is simply not at the commit the caller names ----
test('deleteBranchAt refuses a branch that is not at the named commit, and deletes one that is', (t) => {
  const w = world(t);
  G(w.main, 'checkout', '-q', '-b', 'side'); writeFileSync(join(w.main, 's.txt'), 's'); G(w.main, 'add', '-A'); G(w.main, 'commit', '-q', '-m', 'unmerged');
  const tip = G(w.main, 'rev-parse', 'HEAD'); G(w.main, 'checkout', '-q', 'main');
  G(w.main, 'branch', 'feat/moved', tip);
  const r = deleteBranchAt(w.common, 'feat/moved', w.oid); // the caller verified w.oid, but the branch now holds `tip`
  assert.equal(r.ok, false);
  assert.ok(w.branches().includes('feat/moved'), 'a commit added after the check is never lost');
  assert.equal(deleteBranchAt(w.common, 'feat/moved', tip).ok, true);
  assert.ok(!w.branches().includes('feat/moved'));
});

test('deleteBranchAt refuses a branch moved to a different commit that is already merged (git branch -d alone would delete it)', (t) => {
  const w = world(t);
  writeFileSync(join(w.main, 'm.txt'), 'm'); G(w.main, 'add', '-A'); G(w.main, 'commit', '-q', '-m', 'merged elsewhere');
  const merged = G(w.main, 'rev-parse', 'HEAD'); // reachable from the checked-out main, so `branch -d` considers it merged
  G(w.main, 'branch', 'feat/moved2', merged);
  const r = deleteBranchAt(w.common, 'feat/moved2', w.oid); // caller verified w.oid; the branch now names `merged`
  assert.equal(r.ok, false);
  assert.ok(w.branches().includes('feat/moved2'), 'a branch that moved after the check is never deleted');
  assert.equal(deleteBranchAt(w.common, 'feat/moved2', merged).ok, true);
});

test('deleteBranchAt does not delete through a symbolic branch ref, and drops the branch config section it deletes', (t) => {
  const w = world(t);
  G(w.main, 'branch', 'other', w.oid);
  G(w.main, 'symbolic-ref', 'refs/heads/feat/alias', 'refs/heads/other'); // the alias resolves to w.oid, so a following delete would pass the compare
  deleteBranchAt(w.common, 'feat/alias', w.oid); // removes at most the alias itself
  assert.ok(w.branches().includes('other'), 'the branch the alias points at is never deleted');
  G(w.main, 'branch', 'feat/cfg', w.oid); G(w.main, 'config', 'branch.feat/cfg.rebase', 'true');
  assert.equal(deleteBranchAt(w.common, 'feat/cfg', w.oid).ok, true);
  assert.throws(() => G(w.main, 'config', '--get', 'branch.feat/cfg.rebase'), 'stale branch settings are gone');
});
