/**
 * ASTF-135 (BRD 6.6, 9.9, 15.4, 15.5, 18.7): the Git step of routine base-drift recovery. Node built-ins and git only. The
 * supervisor runs it (supervisor.mjs baseSyncStep); the engine owns the run's transition (`run-engine succeed`: --prepare
 * before the work tree moves, then a { kind: base } generation). Nothing here is a lifecycle of its own: three functions the
 * supervisor calls in order, each safe to call again after a kill at any point (the inputs are journaled by the caller).
 *
 *   planSync   read-only except for git OBJECTS: snapshots the work tree as tree T (a temporary index, `add -A`: tracked and
 *              untracked-not-ignored files, as the candidate identity sees them), merges it onto the new base with
 *              `git merge-tree --write-tree --merge-base=<old base> <new base> T` -> tree R, and refuses (nothing written) a
 *              rewound base, an uncommitted change outside the approved writes that the incoming change touches, a conflict
 *              outside the approved writes, and a path the move would ADD over an existing untracked or ignored file
 *              (`git read-tree -m -u` overwrites an ignored file silently: checked here explicitly). With `head: true` it also
 *              builds the new branch head N: the new base itself when HEAD is its ancestor (nothing committed), else a merge
 *              commit `commit-tree <new base>^{tree} -p HEAD -p <new base>` (an already pushed branch stays a fast-forward;
 *              the task delta stays uncommitted and is committed by publication as before).
 *   applySync  moves the work tree from what it holds now (W) to R with git's own two-tree `read-tree -m -u`, then moves the
 *              branch by compare-and-swap (`update-ref <branch> N <old head>`) and sets the index to N (the task delta stays
 *              uncommitted). Resumable: W is merged with R over T first (`merge-tree --merge-base=T R W`), so a half-applied
 *              tree, an already moved branch or a reset index all complete; anything W holds that collides with the move
 *              (neither T's nor R's version) refuses. A forced update is never made.
 *   pin/unpin  keep T, R and N reachable under run-private refs while the step is in flight (a gc never takes them).
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const GIT_TIMEOUT_MS = 120 * 1000;
/** The environment of every git call: no inherited GIT_* (no redirected index, dir or object store), no prompt, no replace refs. */
const env = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', ...extra });
const runner = (cwd) => (args, { extra, input, timeout = GIT_TIMEOUT_MS } = {}) => spawnSync('git', ['--no-replace-objects', '-C', cwd, ...args],
  { encoding: 'utf8', timeout, maxBuffer: 256 * 1024 * 1024, env: env(extra), ...(input !== undefined ? { input } : {}) });
/** The bound of a remote read under the journal lock (ls-remote, fetch), like the supervisor's other remote reads. */
const REMOTE_TIMEOUT_MS = 60 * 1000;
const no = (code, reason, extra = {}) => ({ ok: false, code, reason, ...extra });
const first = (r) => String(r.stderr ?? r.error?.message ?? '').trim().split('\n')[0].slice(0, 200);
const zlist = (s) => String(s ?? '').split('\0').filter(Boolean);
const covered = (p, writes) => writes.some((w) => p === w || p.startsWith(w + '/') || w.startsWith(p + '/'));

/**
 * The remote base tip now (`ls-remote`, the exact ref line), fetched into the object store when it is not there yet.
 * -> { ok: true, tip } | { ok: false, code: 'base_tip_unreadable', reason }
 */
export function baseTip(worktree, remote, ref) {
  const g = runner(worktree);
  if (!SAFE.test(String(remote)) || !SAFE.test(String(ref))) return no('base_tip_unreadable', `${JSON.stringify(remote)}/${JSON.stringify(ref)} is not a remote and branch`);
  const url = remoteUrlOf(g, remote);
  if (!url) return no('base_tip_unreadable', `remote ${remote} has no single configured URL`);
  const ls = g(['ls-remote', '--', url, `refs/heads/${ref}`], { timeout: REMOTE_TIMEOUT_MS });
  const tip = ls.status === 0 ? ls.stdout.split('\n').map((l) => l.split(/\s+/)).find(([, name]) => name === `refs/heads/${ref}`)?.[0] ?? null : null;
  if (!tip || !OID.test(tip)) return no('base_tip_unreadable', `ls-remote ${remote} refs/heads/${ref} gave no commit (exit ${ls.status ?? ls.error?.code})`);
  const f = fetchObjects(worktree, remote, ref, tip);
  return f ? no('base_tip_unreadable', f) : { ok: true, tip };
}

/** The ONE configured URL of `remote` (never an option, never one of several), or null: what the pin reads (remote-identity.mjs remoteUrl). */
function remoteUrlOf(g, remote) {
  const r = g(['config', '--get-all', `remote.${remote}.url`]);
  const urls = r.status === 0 ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  return urls.length === 1 && !urls[0].startsWith('-') ? urls[0] : null;
}

/**
 * ASTF-135: bring commit `oid` of `remote`'s branch `ref` into the object store when it is not there yet, OBJECTS ONLY: fetched from the
 * remote's one configured URL with an empty refmap and no FETCH_HEAD, so no configured fetch refspec (one mapping onto a local branch
 * included) ever updates a ref. The one base fetch of the base move, the pre-init read and a dependent's merge commit.
 * -> null | the reason it could not be fetched.
 */
export function fetchObjects(worktree, remote, ref, oid) {
  const g = runner(worktree);
  const has = () => g(['cat-file', '-e', `${oid}^{commit}`]).status === 0;
  if (has()) return null;
  if (!SAFE.test(String(remote)) || !SAFE.test(String(ref))) return `${JSON.stringify(remote)}/${JSON.stringify(ref)} is not a remote and branch`;
  const url = remoteUrlOf(g, remote);
  if (!url) return `remote ${remote} has no single configured URL`;
  const f = g(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', '--', url, `refs/heads/${ref}`], { timeout: REMOTE_TIMEOUT_MS });
  return f.status === 0 && has() ? null : `${oid} could not be fetched from ${remote} ${ref} (${first(f)})`;
}

/** The work tree as a tree object (a temporary index: HEAD, then `add -A`), never touching the real index. -> oid | null */
export function snapshot(worktree) {
  const dir = mkdtempSync(join(tmpdir(), 'ship-ticket-base-sync-'));
  try {
    const g = runner(worktree), extra = { GIT_INDEX_FILE: join(dir, 'index') };
    if (g(['read-tree', 'HEAD'], { extra }).status !== 0 || g(['add', '-A'], { extra }).status !== 0) return null;
    const w = g(['write-tree'], { extra });
    return w.status === 0 && OID.test(w.stdout.trim()) ? w.stdout.trim() : null;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** `git diff-tree` names between two tree-ish (no renames), as [{ status, path }]. */
function treeDiff(g, a, b) {
  const r = g(['diff-tree', '-r', '-z', '--no-renames', '--name-status', a, b]);
  if (r.status !== 0) return null;
  const t = zlist(r.stdout), out = [];
  for (let i = 0; i + 1 < t.length; i += 2) out.push({ status: t[i][0], path: t[i + 1] });
  return out;
}

/** A three-way tree merge -> { tree, conflicts } | null (git failed). */
function mergeTrees(g, base, ours, theirs) {
  const m = g(['merge-tree', '--write-tree', '-z', `--merge-base=${base}`, ours, theirs]);
  if (m.status !== 0 && m.status !== 1) return null;
  const t = m.stdout.split('\0'), tree = t[0]?.trim();
  if (!OID.test(tree ?? '')) return null;
  // Git's own conflict metadata: the index stages of each conflicted path (`<mode> <oid> <stage>\t<path>`), then the informational
  // messages (`<n>`, n paths, `<type>`, `<message>`), whose types name the conflict (CONFLICT (contents), (binary), (modify/delete), ...)
  const stages = new Map(), types = new Map();
  let i = 1;
  for (; i < t.length && t[i] !== ''; i++) { const x = /^\d{6} [0-9a-f]+ ([123])\t([\s\S]+)$/.exec(t[i]); if (x) (stages.get(x[2]) ?? stages.set(x[2], new Set()).get(x[2])).add(Number(x[1])); }
  for (i++; i < t.length && /^\d+$/.test(t[i]);) {
    const n = Number(t[i]), paths = t.slice(i + 1, i + 1 + n), type = t[i + 1 + n];
    for (const p of paths) (types.get(p) ?? types.set(p, new Set()).get(p)).add(type);
    i += n + 3;
  }
  return { tree, conflicts: [...stages.keys()].sort(), stages, types };
}

/**
 * Whether Git reported `p` as a plain TEXT content conflict: both sides' stages (ours, theirs; the base's too unless both added it) and no conflict type but
 * `CONFLICT (contents)` (a binary file is also `CONFLICT (binary)`; modify/delete, rename and type conflicts have their own types and
 * lack a stage). Only such a conflict is routine corrective work: git wrote it with markers and kept both sides.
 */
const textConflict = (m, p) => [2, 3].every((s) => m.stages.get(p)?.has(s)) && [...(m.types.get(p) ?? [])].filter((x) => /^CONFLICT/.test(x)).every((x) => x === 'CONFLICT (contents)') // add/add (no stage 1) is text too
  && (m.types.get(p)?.has('CONFLICT (contents)') ?? false);

/** The conflict marker width Git uses for `path` in `tree` (its `conflict-marker-size` attribute, else 7). */
function markerWidth(g, tree, path) {
  const r = g(['check-attr', `--source=${tree}`, 'conflict-marker-size', '--', path]);
  const v = Number(/: conflict-marker-size: (\d+)\s*$/.exec(r.stdout ?? '')?.[1]);
  return Number.isSafeInteger(v) && v > 0 ? v : 7;
}

/** A failed `git merge-tree`: named `base_sync_git_unsupported` when this git has no `--merge-base` (it needs git 2.40 or later). */
function mergeTreeFailed(g) {
  const h = g(['merge-tree', '-h']);
  return /--merge-base/.test(`${h.stdout}${h.stderr}`) ? no('base_sync_failed', 'git merge-tree failed')
    : no('base_sync_git_unsupported', 'this git has no `merge-tree --merge-base` (git 2.40 or later is needed to follow a moved base): nothing was moved');
}

/**
 * Paths `b` adds over `a` that already exist on disk (untracked or ignored files the move would overwrite). A path the same move
 * deletes under another case (a case-only rename on a case-insensitive file system) is the file being renamed, not someone's file.
 */
function wouldOverwrite(worktree, entries) {
  const gone = entries.filter((e) => e.status === 'D').map((e) => e.path);
  const entry = (p) => { try { const st = lstatSync(join(worktree, p)); return `${st.dev}:${st.ino}`; } catch { return null; } };
  return entries.filter((e) => e.status === 'A').map((e) => e.path).filter((p) => {
    let here;
    try { const st = lstatSync(join(worktree, p)); here = `${st.dev}:${st.ino}`; } catch (e) { return e.code !== 'ENOENT'; } // ENOTDIR: an untracked file where a directory goes
    // exempt only when the other spelling the move deletes IS this same directory entry (a case-insensitive file system), never a second file
    return !gone.some((d) => d !== p && d.toLowerCase() === p.toLowerCase() && entry(d) === here);
  });
}

/**
 * Staged content the move would lose: a path whose index entry differs from HEAD AND from the work tree (`git add`, then an edit),
 * or an unmerged entry. The move resets the index, so such staging is refused, never overwritten. -> [paths]
 */
function stagedOnly(g, worktree) {
  const cached = g(['diff', '--cached', '--name-status', '-z', '--no-renames']), wt = g(['diff', '--name-only', '-z', '--no-renames']), u = g(['ls-files', '-u', '-z']);
  if (cached.status !== 0 || wt.status !== 0 || u.status !== 0) return ['(the index could not be read)'];
  const dirty = new Set(zlist(wt.stdout)), c = zlist(cached.stdout), out = [];
  for (let i = 0; i + 1 < c.length; i += 2) {
    const [st, p] = [c[i], c[i + 1]];
    // a staged deletion whose file is back on disk (`git rm --cached`) is staging the index reset would silently undo
    if (dirty.has(p) || (st === 'D' && existsSync(join(worktree, p)))) out.push(p);
  }
  return [...new Set([...out, ...zlist(u.stdout).map((l) => l.slice(l.indexOf('\t') + 1))])].sort();
}

/** Git conflict marker lines (`<<<<<<<` / `>>>>>>>`, seven or more: the `conflict-marker-size` attribute widens them) in `text`. */
export const markerLines = (text, width = 7) => String(text ?? '').match(new RegExp(`^(<{${width}}(?!<)( .*)?|>{${width}}(?!>)( .*)?|\\|{${width}}(?!\\|)( .*)?|={${width}})$`, 'gm')) ?? []; // every marker kind git writes at that width (diff3's ||||||| included)

/** The identity of a commit the step makes: the repository's own, else a neutral one (never a person's). */
function identity(g) {
  const v = (k) => { const r = g(['config', '--get', k]); return r.status === 0 ? r.stdout.trim() : ''; };
  const name = v('user.name') || 'ship-ticket', email = v('user.email') || 'ship-ticket@invalid';
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

/**
 * Plan the move of `branch` (checked out in `worktree`) from `oldBase` onto `newBase`. `writes`: the approved write paths (node
 * writes, deviation paths, RED specs). -> { ok: true, head, T, R, N?, conflicts, incoming } | a refusal { ok: false, code, reason }
 * (nothing written but objects).
 */
export function planSync(worktree, { branch, oldBase, newBase, writes, head: makeHead = false }) {
  const g = runner(worktree);
  if (![oldBase, newBase].every((x) => OID.test(x ?? ''))) return no('base_sync_failed', 'the old and new base must be commit ids');
  const on = g(['symbolic-ref', '-q', 'HEAD']);
  if (on.status !== 0 || on.stdout.trim() !== `refs/heads/${branch}`) return no('base_sync_not_on_branch', `the work tree is not on ${branch}: nothing is moved`);
  const h = g(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']), head = h.stdout.trim();
  if (h.status !== 0 || !OID.test(head)) return no('base_sync_failed', 'HEAD is not a commit');
  // a base that was rewound or force-pushed below what the run was built on is not routine drift: the owner's
  if (g(['merge-base', '--is-ancestor', oldBase, newBase]).status !== 0) return no('base_rewound', `the remote base ${newBase} does not descend from the run's base ${oldBase} (a force-push or rewind): not routine drift, the owner decides`);
  if (g(['merge-base', '--is-ancestor', oldBase, head]).status !== 0) return no('base_sync_failed', `HEAD ${head} does not descend from the run's base ${oldBase}`);
  const staged = stagedOnly(g, worktree);
  if (staged.length) return no('base_sync_staged_change', `staged content that differs from both HEAD and the work tree (${staged.join(', ')}): the move resets the index and would lose it; nothing was moved`, { paths: staged });
  const T = snapshot(worktree);
  if (!T) return no('base_sync_failed', 'the work tree could not be read as a tree');
  const incoming = treeDiff(g, oldBase, newBase), mine = treeDiff(g, oldBase, T);
  if (!incoming || !mine) return no('base_sync_failed', 'the base or task delta could not be listed');
  const inc = incoming.map((e) => e.path);
  // the task's changes (committed or not) outside the approved writes are someone else's work: never merged over
  // ASTF-173: a path the task's tree already holds exactly as the new base does (an earlier base change a branch was brought onto, say)
  // is nobody's work to protect: the move leaves it as it is
  const entry = (tree, p) => { const r = g(['ls-tree', '-z', tree, '--', p]); return r.status === 0 ? r.stdout : null; };
  const protectedHit = mine.map((e) => e.path).filter((p) => !covered(p, writes) && inc.some((q) => q === p || q.startsWith(p + '/') || p.startsWith(q + '/'))
    && !(entry(T, p) !== null && entry(T, p) === entry(newBase, p)));
  if (protectedHit.length) return no('base_drift_protected_change', `uncommitted change(s) outside the approved writes that the incoming base change also touches: ${protectedHit.join(', ')}: nothing was moved; the owner decides`, { paths: protectedHit });
  const m = mergeTrees(g, oldBase, newBase, T);
  if (!m) return mergeTreeFailed(g);
  const outside = m.conflicts.filter((p) => !covered(p, writes));
  if (outside.length) return no('base_conflict_outside_scope', `the incoming base change conflicts outside the approved writes: ${outside.join(', ')}: not recoverable by the task's writers`, { paths: outside });
  // only a CONTENT conflict that git wrote with its markers is routine corrective work; a binary, modify/delete, rename or type conflict
  // leaves no marker (git keeps one side silently), so it is the owner's, refused before anything moves
  const unsupported = m.conflicts.filter((p) => !textConflict(m, p));
  if (unsupported.length) return no('base_conflict_unsupported', `the incoming base change conflicts with the task in ${unsupported.join(', ')} in a way git does not merge as text (${unsupported.map((p) => [...(m.types.get(p) ?? [])].filter((x) => /^CONFLICT/.test(x)).join('+') || 'stages ' + [...(m.stages.get(p) ?? [])].join('')).join('; ')}): not routine, nothing was moved; the owner decides`, { paths: unsupported });
  const widths = Object.fromEntries(m.conflicts.map((p) => [p, markerWidth(g, m.tree, p)]));
  const moves = treeDiff(g, T, m.tree);
  if (!moves) return no('base_sync_failed', 'the move could not be listed');
  const over = wouldOverwrite(worktree, moves);
  if (over.length) return no('base_sync_would_overwrite', `the incoming base change adds ${over.join(', ')}, which exist untracked or ignored in the work tree: never overwritten`, { paths: over });
  const out = { ok: true, head, T, R: m.tree, conflicts: m.conflicts, widths, incoming: inc };
  if (!makeHead) return out;
  if (g(['merge-base', '--is-ancestor', head, newBase]).status === 0) return { ...out, N: newBase };
  // committed work on the branch (a SHIP commit, maybe pushed): a merge commit with the new base's tree keeps the branch a fast-forward
  const c = g(['commit-tree', `${newBase}^{tree}`, '-p', head, '-p', newBase, '-m', `ship-ticket: follow the base to ${newBase}`], { extra: identity(g) });
  if (c.status !== 0 || !OID.test(c.stdout.trim())) return no('base_sync_failed', `the merge commit could not be made: ${first(c)}`);
  return { ...out, N: c.stdout.trim() };
}

/**
 * Apply a planned move { branch, head, T, R, N }: the work tree to R (merged over T with whatever it holds now), the branch to N by
 * compare-and-swap, the index to N. Idempotent and resumable. -> { ok: true, tree } | a refusal.
 */
export function applySync(worktree, { branch, head, T, R, N }, { onStep } = {}) {
  const g = runner(worktree);
  if (![head, T, R, N].every((x) => OID.test(x ?? ''))) return no('base_sync_failed', 'the planned move is incomplete');
  const on = g(['symbolic-ref', '-q', 'HEAD']);
  if (on.status !== 0 || on.stdout.trim() !== `refs/heads/${branch}`) return no('base_sync_not_on_branch', `the work tree is not on ${branch}: nothing more is moved`);
  // the branch and the staging are checked BEFORE anything moves (a resume re-checks them): never a half move
  const cur = g(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]).stdout.trim();
  if (cur !== N && cur !== head) return no('base_sync_branch_moved', `${branch} is at ${cur || '(none)'}, neither the planned ${head} nor ${N}: never forced, nothing moved`);
  const staged = stagedOnly(g, worktree);
  if (staged.length) return no('base_sync_staged_change', `staged content that differs from both HEAD and the work tree (${staged.join(', ')}): the move resets the index and would lose it; nothing more is moved`, { paths: staged });
  const W = snapshot(worktree);
  if (!W) return no('base_sync_failed', 'the work tree could not be read as a tree');
  let target = R;
  if (W !== R && W !== T) {
    // a resumed or concurrent state: keep what changed since the plan (the run's own record files), finish what the move left
    const m = mergeTrees(g, T, R, W);
    if (!m) return mergeTreeFailed(g);
    if (m.conflicts.length) return no('base_sync_interrupted_conflict', `the work tree changed where the base move writes (${m.conflicts.join(', ')}): neither the planned nor the moved content; nothing more is moved`, { paths: m.conflicts });
    target = m.tree;
  }
  if (W !== target) {
    const moves = treeDiff(g, W, target);
    if (!moves) return no('base_sync_failed', 'the move could not be listed');
    const over = wouldOverwrite(worktree, moves);
    if (over.length) return no('base_sync_would_overwrite', `the move adds ${over.join(', ')}, which exist untracked or ignored in the work tree: never overwritten`, { paths: over });
    // the index is W (the work tree as it is), so git's two-tree switch sees no local change; then the work tree moves to the target
    if (g(['read-tree', W]).status !== 0) return no('base_sync_failed', 'the index could not be set');
    g(['update-index', '-q', '--refresh']);
    const rt = g(['read-tree', '-m', '-u', W, target]);
    if (rt.status !== 0) return no('base_sync_failed', `git read-tree -m -u: ${first(rt)}`);
  }
  onStep?.('tree'); // crash tests: the work tree moved, the branch not yet
  if (cur !== N) { // compare-and-swap: a branch moved since the check above refuses here, the tree already at the target
    const u = g(['update-ref', '-m', 'ship-ticket base sync', `refs/heads/${branch}`, N, head]);
    if (u.status !== 0) return no('base_sync_branch_moved', `${branch} could not be moved from ${head} to ${N}: ${first(u)}`);
  }
  onStep?.('branch'); // crash tests: the branch moved, the index not yet
  if (g(['read-tree', N]).status !== 0) return no('base_sync_failed', 'the index could not be set to the new head');
  g(['update-index', '-q', '--refresh']);
  return { ok: true, tree: target };
}

/** The run-private ref namespace of one move (ticket, run and the move's id digested: always a valid ref name). */
export const syncRefs = (ticket, runId, id) => `refs/ship-ticket/base-sync/${createHash('sha256').update(`${ticket}\0${runId}\0${id}`).digest('hex').slice(0, 16)}`;
/** Keep the move's objects reachable while it is in flight. -> true when every ref names its object. */
export function pin(worktree, prefix, objects) {
  const g = runner(worktree);
  return Object.entries(objects).every(([k, oid]) => !OID.test(oid ?? '') || g(['update-ref', `${prefix}/${k}`, oid]).status === 0);
}
/** Drop the move's refs once it is recorded (never throws). */
export function unpin(worktree, prefix, keys = ['t', 'r', 'n']) {
  const g = runner(worktree);
  for (const k of keys) g(['update-ref', '-d', `${prefix}/${k}`]);
}

/** Whether commit `a` is an ancestor of commit `b` (false when either is unknown). */
export const isAncestor = (worktree, a, b) => OID.test(a ?? '') && OID.test(b ?? '') && runner(worktree)(['merge-base', '--is-ancestor', a, b]).status === 0;

/** The content of `path` at `tree` -> its blob id, or null when the tree has none. */
export function blobAt(worktree, tree, path) {
  const r = runner(worktree)(['rev-parse', '--verify', '--quiet', `${tree}:${path}`]);
  return r.status === 0 ? r.stdout.trim() : null;
}
/** The text of blob `oid`, or '' when it cannot be read. */
export function blobContent(worktree, oid) { const r = runner(worktree)(['cat-file', 'blob', oid]); return r.status === 0 ? r.stdout : ''; }
/** The blob id the work tree file `path` would have (no filters), or null when absent. */
export function fileBlob(worktree, path) {
  if (!existsSync(resolve(worktree, path))) return null;
  const r = runner(worktree)(['hash-object', '--', path]);
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * ASTF-135: whether the local `<base>` branch carries commits `merge` (the moved base) lacks and does not hold `merge` either (local-only
 * or diverged commits): the engine refuses such a local base (engine-base-read.mjs localBaseMoved), so a base move is refused before
 * anything is written. A local base merely BEHIND `merge`, or absent, is fine and is never written to: the user's checkout is not the
 * Factory's to move. Reads only. -> null | the reason.
 */
export function localBaseDiverged(worktree, base, merge) {
  const g = runner(worktree);
  const local = g(['rev-parse', '--verify', '--quiet', `refs/heads/${base}^{commit}`]);
  if (local.status !== 0) return null;
  const tip = local.stdout.trim();
  if (g(['merge-base', '--is-ancestor', tip, merge]).status === 0 || g(['merge-base', '--is-ancestor', merge, tip]).status === 0) return null;
  return `the local ${base} (${tip}) has diverged from ${merge}: it carries local-only commits, the owner decides`;
}

/**
 * Bring a local `<base>` branch that lags behind `merge` forward to it (fast-forward only), as `git pull --ff-only` would: an
 * UNPINNED run measures from the local base branch (supervisor.mjs syncBase, a not-yet-initialized dependent; a pinned one only
 * reads localBaseDiverged). One checked out in another work tree is advanced there only when it is clean, on that branch, with no
 * merge/rebase/cherry-pick/bisect in progress, never overwriting an ignored file. A local base that already holds `merge`, or that
 * does not exist, needs nothing. -> null | the reason it was left alone.
 */
export function advanceLocalBase(worktree, base, merge) {
  const g = runner(worktree);
  const local = g(['rev-parse', '--verify', '--quiet', `refs/heads/${base}^{commit}`]);
  if (local.status !== 0 || g(['merge-base', '--is-ancestor', merge, local.stdout.trim()]).status === 0) return null;
  const old = local.stdout.trim();
  if (g(['merge-base', '--is-ancestor', old, merge]).status !== 0) return `the local ${base} (${old}) has diverged from ${merge}: it carries local-only commits, the owner decides`;
  const holder = g(['worktree', 'list', '--porcelain']).stdout.split('\n\n').map((b2) => ({ path: /^worktree (.+)$/m.exec(b2)?.[1], branch: /^branch (.+)$/m.exec(b2)?.[1] }))
    .find((w) => w.branch === `refs/heads/${base}`);
  if (!holder) return g(['update-ref', '-m', 'ship-ticket base sync', `refs/heads/${base}`, merge, old]).status === 0 ? null : `the local ${base} could not be advanced to ${merge}`;
  const h = runner(holder.path);
  const busy = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'BISECT_LOG', 'sequencer', 'rebase-merge', 'rebase-apply'].find((n) => {
    const p = h(['rev-parse', '--git-path', n]); return p.status !== 0 || existsSync(resolve(holder.path, p.stdout.trim())); // an unreadable state counts as busy: fail closed
  });
  if (busy) return `the local ${base} is checked out in ${holder.path} with a ${busy} operation in progress: finish it, then ${base} can follow ${merge}`;
  const st = h(['status', '--porcelain', '--untracked-files=no']);
  if (st.status !== 0) return `the status of ${holder.path} could not be read: nothing was written to it`;
  if (st.stdout.trim() !== '') return `the local ${base} is checked out in ${holder.path} with uncommitted changes and is behind ${merge}: update it there (git -C ${holder.path} merge --ff-only ${merge})`;
  const onBase = h(['symbolic-ref', '-q', 'HEAD']); // the checkout may have been switched since the listing: the write names its branch again
  if (onBase.status !== 0 || onBase.stdout.trim() !== `refs/heads/${base}`) return `the checkout ${holder.path} is no longer on ${base}: nothing was written to it`;
  const ffh = h(['merge', '--ff-only', '--no-overwrite-ignore', '--no-autostash', '--quiet', merge]);
  return ffh.status === 0 ? null : `the local ${base} checked out in ${holder.path} could not be fast-forwarded to ${merge}: ${first(ffh)}`;
}
