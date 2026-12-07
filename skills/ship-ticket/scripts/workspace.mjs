#!/usr/bin/env node
/**
 * ASTF-159 (BRD 8.4, 15.1-15.4): a task's OWN workspace is created or adopted by code, with native Git only (`git worktree add`),
 * on the revision the task actually needs. Nothing here is a workspace manager: one function, one Git command that writes.
 *
 *   prepareWorkspace({ repo, worktree, branch, base, require?, fetch? })
 *     repo      any checkout of the repository (the caller's, which is never touched: no checkout, reset, stash or clean anywhere)
 *     worktree  the task's absolute workspace path     branch  the task's branch
 *     base      the ref the task starts from (a branch or remote-tracking ref, e.g. origin/main); `fetch` first fetches it (bounded)
 *     require   commits the task's base must contain (its dependencies' recorded merge commits)
 *
 *   -> { ok:true, action:'created'|'adopted', base_oid, head, dirty }   or   { ok:false, code, reason }
 *
 * (the base is fetched by default on the CLI; `--no-fetch` uses the ref as it is)
 * created   the path is absent and the branch is new: `git worktree add -b <branch> <path> <base oid>`; or the path is absent and the
 *           branch exists (not checked out anywhere else): `git worktree add <path> <branch>` — the branch is never moved.
 * adopted   the path is already a registered worktree of THIS repository, on <branch>: used as it is. Uncommitted and ignored files
 *           in it are the user's and stay untouched (`dirty` reports it).
 * A path that exists and is not such a worktree, a branch checked out elsewhere, a branch or worktree that does not hold the required
 * commits and has work of its own, and an unreachable base are refused with a named code and nothing written. An existing branch or workspace is used only where it is already on its prerequisite revision (it holds every required commit and
 * is not strictly behind the base). Recovering a drifted base or a conflict is ASTF-135's, not this file's.
 *
 * CLI: workspace.mjs prepare --repo <dir> --worktree <abs path> --branch <name> --base <ref> [--require <sha>]... [--no-fetch]
 *      exit 0 with one JSON line when ok, 2 when refused, 1 on usage.
 */
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isEntrypoint } from './harness.mjs';

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const TIMEOUT = 60000;
// the repository-selecting variables never reach Git (no GIT_DIR/GIT_INDEX_FILE override); transport settings (GIT_SSH_COMMAND, GIT_CONFIG_*) stay
const SELECTING = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|REPLACE_REF_BASE|NO_REPLACE_OBJECTS|GRAFT_FILE|SHALLOW_FILE)$/;
const env = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SELECTING.test(k))), GIT_TERMINAL_PROMPT: '0' });

export function prepareWorkspace({ repo, worktree, branch, base, require = [], fetch = false }) {
  const no = (code, reason) => ({ ok: false, code, reason });
  const git = (args, cwd = repo) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: TIMEOUT, env: env() });
  const out = (r) => (r.status === 0 ? r.stdout.trim() : null);
  if (typeof worktree !== 'string' || !isAbsolute(worktree) || worktree.split(/[\\/]/).includes('..')) return no('bad_input', 'the workspace path must be absolute with no .. segment');
  if (typeof branch !== 'string' || !branch || git(['check-ref-format', '--branch', branch]).status !== 0 || branch.startsWith('-')) return no('bad_input', 'the branch name is not a valid branch');
  if (typeof base !== 'string' || !base || base.startsWith('-')) return no('bad_input', 'the base is not a ref');
  if (!require.every((r) => OID.test(r))) return no('bad_input', 'a required commit is not a full object id');
  if (git(['rev-parse', '--git-dir']).status !== 0) return no('not_a_repo', `${repo} is not a Git repository`);
  // a `remote/branch` base is read from its remote-tracking ref; the fetch writes only that ref (`--refmap=` ignores the configured mapping)
  const m = /^([^/]+)\/(.+)$/.exec(base);
  const tracking = m && out(git(['remote', 'get-url', m[1]])) ? `refs/remotes/${base}` : null;
  if (fetch) {
    if (tracking) {
      const f = git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--refmap=', m[1], `+refs/heads/${m[2]}:${tracking}`]);
      if (f.status !== 0) return no('base_unfetchable', `fetching ${base} failed (exit ${f.status ?? f.error?.code}): the base is not known to be current`);
    }
  }
  const baseOid = out(git(['rev-parse', '--verify', '--quiet', `${tracking ?? base}^{commit}`]));
  if (!baseOid) return no('base_unreachable', `the base ${base} names no commit`);
  const has = (tip, sha) => git(['merge-base', '--is-ancestor', sha, tip]).status === 0;
  const missing = (tip) => require.filter((r) => git(['cat-file', '-e', `${r}^{commit}`]).status !== 0 || !has(tip, r));
  // an existing branch or workspace is used only where it already is on its prerequisite revision: it holds every required commit and is not
  // strictly behind the base (a branch with work of its own that drifted is base recovery, ASTF-135's); it is never moved here
  const prerequisites = (tip, what, working = false) => {
    if (missing(baseOid).length) return no('base_missing_prerequisite', `the base ${base} does not contain ${missing(baseOid).join(', ')}: the dependency is not merged there yet`);
    if (missing(tip).length) return no(`${what}_missing_prerequisite`, `the ${what} does not contain ${missing(tip).join(', ')} (its work is kept as it is; bringing it onto the base is a deliberate step, or base recovery, ASTF-135): nothing was changed`);
    if (!working && tip !== baseOid && has(baseOid, tip)) return no(`${what}_behind_base`, `the ${what} has no work of its own and is behind ${base}: it is left as it is (fast-forward it deliberately, or use a new branch)`);
    return null;
  };
  const listed = git(['worktree', 'list', '--porcelain']).stdout.split('\n\n').map((b) => ({ path: /^worktree (.+)$/m.exec(b)?.[1], branch: /^branch (.+)$/m.exec(b)?.[1] })).filter((w) => w.path);
  // a path that no longer exists is compared by its real parent directory, as Git lists it (macOS /var is /private/var).
  // realpathSync.native expands Windows 8.3 short names (RUNNER~1), which Git reports in their long form
  const real = (p) => { try { return realpathSync.native(p); } catch { try { return join(realpathSync.native(dirname(resolve(p))), basename(p)); } catch { return resolve(p); } } };
  const branchRef = `refs/heads/${branch}`;
  const tipOf = out(git(['rev-parse', '--verify', '--quiet', `${branchRef}^{commit}`]));

  if (existsSync(worktree)) {
    const entry = listed.find((w) => real(w.path) === real(worktree));
    if (!entry) return no('path_not_a_worktree', `${worktree} exists and is not a worktree of this repository: it is left as it is`);
    if (entry.branch !== branchRef) return no('worktree_wrong_branch', `${worktree} is on ${entry.branch ?? 'a detached HEAD'}, not ${branch}: it is left as it is`);
    const head = out(git(['rev-parse', 'HEAD'], worktree));
    const st = git(['status', '--porcelain'], worktree);
    if (!head || st.status !== 0) return no('worktree_unreadable', `${worktree} cannot be read (HEAD or status): it is left as it is`);
    const dirty = st.stdout.trim() !== '';
    const bad = prerequisites(head, 'worktree', dirty); // uncommitted work is work: an in-progress workspace is resumed
    if (bad) return bad;
    return { ok: true, action: 'adopted', base_oid: baseOid, head, dirty };
  }
  if (listed.some((w) => real(w.path) === real(worktree))) return no('worktree_registration_stale', `${worktree} is registered but missing: restore or prune it deliberately`);
  const holder = listed.find((w) => w.branch === branchRef);
  if (holder) return no('branch_in_use', `${branch} is checked out in ${holder.path}: one branch has one workspace`);
  if (tipOf) {
    const bad = prerequisites(tipOf, 'branch');
    if (bad) return bad;
    const r = git(['worktree', 'add', '--quiet', worktree, branch]);
    if (r.status !== 0) return no('worktree_add_failed', String(r.stderr).trim().slice(0, 300));
    return { ok: true, action: 'created', base_oid: baseOid, head: tipOf, dirty: false };
  }
  const bad = prerequisites(baseOid, 'branch');
  if (bad) return bad;
  const r = git(['worktree', 'add', '--quiet', '-b', branch, worktree, baseOid]);
  if (r.status !== 0) return no('worktree_add_failed', String(r.stderr).trim().slice(0, 300));
  return { ok: true, action: 'created', base_oid: baseOid, head: baseOid, dirty: false };
}

if (isEntrypoint(import.meta.url)) {
  const a = process.argv.slice(2);
  const o = { require: [], fetch: true };
  for (let i = 1; i < a.length; i++) {
    if (a[i] === '--no-fetch') o.fetch = false;
    else if (a[i] === '--fetch') o.fetch = true;
    else if (a[i] === '--require') o.require.push(a[++i]);
    else if (['--repo', '--worktree', '--branch', '--base'].includes(a[i])) o[a[i].slice(2)] = a[++i];
    else { console.error(`workspace: unknown argument ${a[i]}`); process.exit(1); }
  }
  if (a[0] !== 'prepare' || !o.repo || !o.worktree || !o.branch || !o.base) { console.error('usage: workspace.mjs prepare --repo <dir> --worktree <abs path> --branch <name> --base <ref> [--require <sha>]... [--no-fetch]'); process.exit(1); }
  const r = prepareWorkspace(o);
  process.stdout.write(`${JSON.stringify(r)}\n`);
  process.exit(r.ok ? 0 : 2);
}
