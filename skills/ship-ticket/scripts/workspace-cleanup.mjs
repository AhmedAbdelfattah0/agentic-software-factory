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
import { existsSync, realpathSync, lstatSync, readdirSync, readlinkSync, symlinkSync, mkdirSync, copyFileSync, readFileSync, constants as fsConstants } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve, join, dirname } from 'node:path';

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

/**
 * Delete `branch` only while it still is exactly `oid`: `git branch -d` first (git's own merged check), else a compare-and-delete
 * (`update-ref -d <ref> <oid>`, which refuses when the branch moved) unless a remaining work tree has it checked out.
 * -> { ok: true } | { ok: false, reason }. Exported so the refusal can be tested without a race.
 */
export function deleteBranchAt(common, branch, oid) {
  let del = git(common, ['branch', '-d', branch]);
  if (del.status !== 0) {
    const trees = listWorktrees(common);
    if (trees === null || trees.some((x) => x.branch === branch)) return { ok: false, reason: 'branch_checked_out' };
    del = git(common, ['update-ref', '-d', `refs/heads/${branch}`, oid]);
  }
  return del.status === 0 ? { ok: true } : { ok: false, reason: `branch_delete_refused:${del.err.split('\n')[0]}` };
}

/** Generated, re-creatable directories: never worth keeping, and not walked. */
const DISPOSABLE = new Set(['node_modules', '.cache', 'dist', 'build', 'coverage', '__pycache__', '.next', '.turbo', '.parcel-cache']);
const disposable = (rel) => rel.split('/').some((seg) => DISPOSABLE.has(seg));
const digest = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');

function* filesUnder(root, rel) {
  let st; try { st = lstatSync(join(root, rel)); } catch { return; }
  if (!st.isDirectory()) { yield rel; return; }
  for (const e of readdirSync(join(root, rel))) { const r = `${rel}/${e}`; if (!disposable(r)) yield* filesUnder(root, r); }
}

/** Put one preserved file at `dst` without overwriting: absent -> copied and verified (true); identical -> true; different -> false. */
function placeNew(src, dst, st) {
  let have; try { have = lstatSync(dst); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; have = null; }
  if (have === null) {
    mkdirSync(dirname(dst), { recursive: true });
    if (st.isSymbolicLink()) symlinkSync(readlinkSync(src), dst);
    else { copyFileSync(src, dst, fsConstants.COPYFILE_EXCL); if (digest(src) !== digest(dst)) throw new Error(`the copy of ${src} does not match`); }
    return true;
  }
  return st.isSymbolicLink() ? have.isSymbolicLink() && readlinkSync(src) === readlinkSync(dst) : have.isFile() && digest(src) === digest(dst);
}

/**
 * BRD 15.8 (user modifications): before the work tree goes, keep its git-ignored files that are not generated build output.
 * Each lands at its own relative path in the primary work tree when absent there and ignored there (so it can never be
 * committed); an identical file is a duplicate and dropped; a file that differs, or whose place is not ignored there, is kept
 * under <git dir>/ai-skills/ship-ticket/preserved/<branch>/ (never overwriting, numbered when needed). Every copy is verified
 * byte for byte. Throws on any failure, so the caller keeps the work tree.
 */
export function preserveIgnored({ worktree, primary, common, branch }) {
  const ls = spawnSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { cwd: worktree, encoding: 'utf8', timeout: GIT_MS, env: env(), maxBuffer: 256 * 1024 * 1024 });
  if (ls.status !== 0) throw new Error('the ignored files could not be listed');
  const kept = join(common, 'ai-skills', 'ship-ticket', 'preserved', branch.replace(/[^A-Za-z0-9._-]+/g, '_'));
  const out = { copied: 0, kept_aside: 0 };
  for (const entry of ls.stdout.split('\0').filter(Boolean)) {
    const top = entry.replace(/\/$/, '');
    for (const rel of filesUnder(worktree, top)) {
      const src = join(worktree, rel), st = lstatSync(src);
      if (!st.isFile() && !st.isSymbolicLink()) continue;
      const ignoredThere = Boolean(primary) && inTree(primary, ['check-ignore', '-q', '--', rel]).status === 0;
      if (ignoredThere && placeNew(src, join(primary, rel), st)) { out.copied++; continue; }
      for (let n = 0; ; n++) { // both versions survive: a numbered copy under the git dir
        if (placeNew(src, join(kept, rel) + (n ? `.${n}` : ''), st)) { out.kept_aside++; break; }
        if (n > 1000) throw new Error(`no free place to keep ${rel}`);
      }
    }
  }
  return out;
}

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
    // a merged PR whose head branch the host deleted: the recorded merge, or the host's own record of this exact head, is the proof
    const gone = theirs === '' && (merged || (typeof input.mergeEvidence === 'function' && await input.mergeEvidence()));
    if (!gone && theirs !== oid) return defer('not_pushed');
    if (haveBranch && localTip.out !== oid) return defer('branch_moved');
  }
  if (registered && onDisk) {
    if (!archived && typeof input.archive === 'function') {
      try { archived = await input.archive(); steps.push('archived'); } catch (e) { return defer(`archive_failed:${e?.code ?? e?.message ?? 'error'}`); }
    }
    const why = inspect(); // the remote lookup and the archive took time: look again immediately before removing
    if (why) return defer(why);
    try { const kept = preserveIgnored({ worktree, primary: main, common, branch }); if (kept.copied || kept.kept_aside) steps.push(`preserved_ignored:${kept.copied}+${kept.kept_aside}`); }
    catch (e) { return defer(`preserve_failed:${e?.message ?? e}`); }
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
    const del = deleteBranchAt(common, branch, oid);
    if (!del.ok) return defer(del.reason);
    steps.push('branch_deleted');
  }
  return { outcome: 'cleaned', ...(steps.length ? {} : { noop: true }), ...(archived ? { archived } : {}), steps };
}
