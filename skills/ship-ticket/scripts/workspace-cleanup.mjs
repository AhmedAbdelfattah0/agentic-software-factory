/**
 * ASTF-160 (B37, BRD 15.7, 15.8, 8.6): remove ONE delivered ticket's local work tree and local branch, and nothing else.
 *
 * Called by the supervisor tick for a ticket whose delivery record says SHIPPED (manual: required PR CI passed; automatic: merged
 * with no deployment obligation). Plain git, no state of its own: every step looks at what exists NOW, so a second call is a
 * no-op and a call after an interruption completes only what is left (BRD 15.8: interrupted cleanup resumes safely).
 *
 * Preserved, never removed: a work tree with uncommitted or untracked files, a HEAD that is not the recorded pushed commit, a
 * branch whose recorded commit the remote does not hold, an active ticket, the
 * remote branch and the open pull request (nothing here touches the remote). `git worktree remove` runs WITHOUT --force.
 *
 * input:  { common, worktree, branch, remote, oid, archive?, archived?, active?, merged? }
 *   common    absolute git common dir (recorded before the first removal, so a resume works after the work tree is gone)
 *   archive   async () => path: copies the run's durable records out of the work tree (run-engine archive). Called once;
 *             `archived` carries the path of an earlier call.
 * output: { outcome: 'cleaned' | 'deferred', reason?, noop?, archived?, steps }
 */
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const GIT_MS = 60 * 1000;
// the caller's GIT_* variables must not redirect these reads to another repository, and nothing may prompt
const env = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE|CEILING_DIRECTORIES)$/.test(k))), GIT_TERMINAL_PROMPT: '0' });
const git = (common, args, cwd) => {
  const r = spawnSync('git', ['--git-dir', common, ...args], { cwd: cwd ?? undefined, encoding: 'utf8', timeout: GIT_MS, env: env() });
  return { status: r.status, out: String(r.stdout ?? '').trim(), err: String(r.stderr ?? '').trim() };
};
const inTree = (worktree, args) => {
  const r = spawnSync('git', args, { cwd: worktree, encoding: 'utf8', timeout: GIT_MS, env: env() });
  return { status: r.status, out: String(r.stdout ?? '').trim(), err: String(r.stderr ?? '').trim() };
};
const canon = (p) => { try { return realpathSync.native(p); } catch { return resolve(p); } };

/** Work trees registered with the repository: [{ path, branch }] (the main one first). */
function listWorktrees(common) {
  const r = git(common, ['worktree', 'list', '--porcelain']);
  if (r.status !== 0) return null;
  const rows = []; let cur = null;
  for (const line of r.out.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: canon(line.slice(9)), branch: null }; rows.push(cur); }
    else if (cur && line.startsWith('branch refs/heads/')) cur.branch = line.slice('branch refs/heads/'.length);
  }
  return rows;
}

export async function cleanupWorkspace(input) {
  const { common, worktree, branch, remote, oid, active = false, merged = false } = input;
  const steps = []; let archived = input.archived ?? null;
  const defer = (reason) => ({ outcome: 'deferred', reason, ...(archived ? { archived } : {}), steps });
  if (!common || !existsSync(common)) return defer('common_git_dir_missing');
  if (typeof branch !== 'string' || !branch || typeof oid !== 'string' || !/^[0-9a-f]{40}$/.test(oid) || typeof worktree !== 'string' || !worktree) return defer('record_incomplete');
  if (active) return defer('ticket_active');

  const trees = listWorktrees(common);
  if (trees === null) return defer('worktrees_unreadable');
  const main = trees[0]?.path;
  const wt = canon(worktree);
  const registered = trees.find((x) => x.path === wt) ?? null;
  const onDisk = existsSync(worktree);
  if (wt === main) return defer('is_main_worktree');

  const localTip = git(common, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  const haveBranch = localTip.status === 0;

  // the work tree is still the ticket's, on its branch at the recorded commit, with nothing uncommitted or hidden from status
  const inspect = () => {
    const head = inTree(worktree, ['rev-parse', 'HEAD']);
    if (head.status !== 0 || head.out !== oid) return 'head_not_recorded_commit';
    const on = inTree(worktree, ['symbolic-ref', '-q', 'HEAD']);
    if (on.out !== `refs/heads/${branch}`) return 'not_on_ticket_branch';
    const st = inTree(worktree, ['status', '--porcelain', '--untracked-files=all']);
    if (st.status !== 0) return 'status_unreadable';
    if (st.out) return 'dirty';
    const flags = inTree(worktree, ['ls-files', '-v']); // assume-unchanged (h) and skip-worktree (S) hide edits from status
    if (flags.status !== 0) return 'status_unreadable';
    if (flags.out.split('\n').some((l) => /^[hS] /.test(l))) return 'hidden_index_flags';
    return null;
  };
  if (registered && onDisk) { const why = inspect(); if (why) return defer(why); }
  // the work must exist on the remote before anything local goes (unpushed work is never removed)
  // (a recorded merge of this commit is the proof once the host deleted the head branch after merging it)
  if (registered || haveBranch) {
    const ls = git(common, ['ls-remote', remote, `refs/heads/${branch}`]);
    if (ls.status !== 0) return defer('remote_unreadable');
    const theirs = ls.out.split(/\s+/)[0];
    if (!(merged && theirs === '') && theirs !== oid) return defer('not_pushed');
    if (haveBranch && localTip.out !== oid) return defer('branch_moved');
  }
  if (registered && onDisk) {
    if (!archived && typeof input.archive === 'function') {
      try { archived = await input.archive(); steps.push('archived'); } catch (e) { return defer(`archive_failed:${e?.code ?? e?.message ?? 'error'}`); }
    }
    const why = inspect(); // the remote lookup and the archive took time: look again immediately before removing
    if (why) return defer(why);
    const rm = git(common, ['worktree', 'remove', worktree]); // never --force: a locked, dirty or modified tree is refused
    if (rm.status !== 0) return defer(`worktree_remove_refused:${rm.err.split('\n')[0]}`);
    steps.push('worktree_removed');
  } else if (registered && !onDisk) {
    const rm = git(common, ['worktree', 'remove', worktree]); // its directory is already gone: only this registration is left (not a repository-wide prune)
    if (rm.status !== 0) return defer(`worktree_remove_refused:${rm.err.split('\n')[0]}`);
    steps.push('worktree_pruned');
  }
  if (haveBranch) {
    const tip = git(common, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]); // nothing new on the branch since the checks above
    if (tip.out !== oid) return defer('branch_moved');
    let del = git(common, ['branch', '-d', branch]);
    // `git branch -d` only trusts a configured upstream or a merge into HEAD; the engine pushes by refspec, so neither exists.
    // The remote tip was just verified equal to this branch's tip (or a recorded merge holds it): the same guarantee -d gives.
    // The delete is then a compare-and-delete on that exact commit, so a commit added meanwhile is never lost; git still
    // refuses it for a branch checked out in a remaining work tree (checked here, as update-ref does not).
    if (del.status !== 0) {
      const again = listWorktrees(common);
      if (again === null || again.some((x) => x.branch === branch)) return defer('branch_checked_out');
      del = git(common, ['update-ref', '-d', `refs/heads/${branch}`, oid]);
    }
    if (del.status !== 0) return defer(`branch_delete_refused:${del.err.split('\n')[0]}`);
    steps.push('branch_deleted');
  }
  return { outcome: 'cleaned', ...(steps.length ? {} : { noop: true }), ...(archived ? { archived } : {}), steps };
}
