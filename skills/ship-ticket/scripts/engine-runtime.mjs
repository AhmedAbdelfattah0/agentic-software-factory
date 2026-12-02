/**
 * Runtime pinning (ASTF-131, BRD 23.4-23.6, INV-26). Node built-ins only; a leaf module (lib/run-placement.mjs aside).
 *
 * `init` copies the skill directory this engine runs from (every file except *.test.mjs and *.test-helper.mjs) into a
 * content-addressed store in the repository's git COMMON dir, `<git-common-dir>/ai-skills/ship-ticket/runtime/<hex>/`, and
 * records the digest in the run's state (`S.runtime = { digest: 'sha256:<hex>' }`). Every later command of that run is
 * served by the pinned copy: the installed `run-engine.mjs` reads the run's state, verifies the copy's bytes against the
 * digest and imports the copy's `main` in-process (same pid, process group and lock identity). An explicit `update` of the
 * installed skill therefore never changes the code an active run executes; new runs start on the updated version.
 *
 * Fail-safe rules:
 * - A run without `S.runtime` (started before this change) runs on the installed engine, as before; it is never back-filled.
 * - A pinned copy that is missing or whose bytes no longer match its digest is rebuilt from the installed skill when the
 *   installed skill has exactly that digest; otherwise every command except `archive` is refused (`runtime_unavailable`),
 *   naming the run's skill_commit, and `archive` still runs on the installed engine so the run can be copied out.
 * - Anything that keeps the state from being read (no repository, no state, an ambiguous placement, unparsable JSON) falls
 *   through to the installed engine, whose own checks report it exactly as before.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { enginePaths } from './lib/run-placement.mjs';

const coded = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
const HEX = /^[0-9a-f]{64}$/;
const DIGEST = /^sha256:([0-9a-f]{64})$/;
const SKIPPED_NAMES = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db', 'desktop.ini']);
const isTestFile = (name) => /\.test\.mjs$|\.test-helper\.mjs$/.test(name);
/** Commands that never read an existing run's state: they are always served by the installed engine. */
const UNPINNED = new Set(['init', 'preflight']);

/** The skill directory of the engine module at `moduleUrl` (scripts/..). */
export const skillDirOf = (moduleUrl) => resolve(dirname(fileURLToPath(moduleUrl)), '..');

/** The runtime store of the repository at `repoRoot`. */
export function runtimeRoot(repoRoot) {
  const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: repoRoot, encoding: 'utf8', timeout: 15000 });
  if (r.status !== 0) throw coded('not_a_repo', `${repoRoot} is not a git work tree`);
  return join(resolve(repoRoot, r.stdout.trim()), 'ai-skills', 'ship-ticket', 'runtime');
}

/** The pinned layout mirrors the skills directory, so the engine's relative loads resolve inside the copy. */
const SKILL_NAME = 'ship-ticket';
/** Cross-skill files the engine loads (security-plan.mjs: ../../vapt/controls.{mjs,json}); pinned when installed beside it. */
const SIBLING_FILES = Object.freeze(['vapt/controls.mjs', 'vapt/controls.json']);

/**
 * The files under `start`, sorted by their POSIX path relative to `root`: `[{ rel, abs, exec }]`, test files excluded.
 * Refuses a symbolic link anywhere in the tree (`runtime_symlink`): a pinned copy must hold bytes, never a pointer back into a
 * mutable checkout.
 */
function treeFiles(root, start) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (SKIPPED_NAMES.has(name)) continue;
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw coded('runtime_symlink', `${abs} is a symbolic link`);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile() && !isTestFile(name)) out.push({ rel: relative(root, abs).split(sep).join('/'), abs, exec: (st.mode & 0o111) !== 0 });
    }
  };
  walk(start);
  return out;
}
const byRel = (files) => files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

/**
 * What `init` pins from the installed skill at `skillDir`, in the pinned layout: the skill as `ship-ticket/...` (the whole
 * directory when SKILL.md sits in it, else only its scripts/ subtree, never whatever directory happens to contain a bare
 * copy) plus each SIBLING_FILES entry present beside it.
 */
function sourceFiles(skillDir) {
  const own = existsSync(join(skillDir, 'SKILL.md')) ? treeFiles(skillDir, skillDir) : treeFiles(skillDir, join(skillDir, 'scripts'));
  const files = own.map(f => ({ ...f, rel: `${SKILL_NAME}/${f.rel}` }));
  for (const rel of SIBLING_FILES) {
    const abs = join(dirname(skillDir), ...rel.split('/'));
    let st = null;
    try { st = lstatSync(abs); } catch { /* not installed */ }
    if (st?.isFile()) files.push({ rel, abs, exec: false });
  }
  return byRel(files);
}

/** sha256 over `<path>\0<sha256 of bytes>\n` per file, sorted by path. Hex. */
function digestOf(files) {
  const h = createHash('sha256');
  for (const f of files) h.update(`${f.rel}\0${createHash('sha256').update(readFileSync(f.abs)).digest('hex')}\n`);
  return h.digest('hex');
}
/** The digest `init` records for the installed skill at `skillDir`. */
export const sourceDigest = (skillDir) => digestOf(sourceFiles(skillDir));
/** The digest of a pinned copy: every file in it. */
export const pinnedDigest = (dir) => digestOf(byRel(treeFiles(dir, dir)));

/** Whether `dir` holds exactly the tree of `hex` (a real directory, no link, every byte matching). Never throws. */
function verified(dir, hex) {
  try { return lstatSync(dir).isDirectory() && pinnedDigest(dir) === hex; } catch { return false; }
}

/** Copies `source`'s tree into a fresh directory in `root` and moves it to `<root>/<hex>`; returns that path. */
function materialize(source, root, hex, provenance) {
  mkdirSync(root, { recursive: true });
  const final = join(root, hex);
  const tmp = join(root, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    for (const f of sourceFiles(source)) {
      const to = join(tmp, ...f.rel.split('/'));
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, readFileSync(f.abs), { mode: f.exec ? 0o755 : 0o644 });
    }
    // The copy must be what was hashed: an installed file edited between hashing and copying fails here, not later.
    if (pinnedDigest(tmp) !== hex) throw coded('runtime_source_changed', `the skill at ${source} changed while it was being pinned; nothing was recorded`);
    if (existsSync(final) || isLink(final)) {
      if (verified(final, hex)) return final; // another process pinned the same version first
      renameSync(final, join(root, `.corrupt-${hex.slice(0, 12)}-${randomBytes(6).toString('hex')}`));
    }
    renameSync(tmp, final);
    writeFileSync(join(root, `${hex}.json`), JSON.stringify(provenance, null, 2) + '\n');
    return final;
  } catch (e) {
    if (e?.code === 'ENOTEMPTY' || e?.code === 'EEXIST' || e?.code === 'EPERM') { if (verified(final, hex)) return final; }
    throw e;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function isLink(p) { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } }

/** Whether the skill source has no uncommitted change git can see (null outside a git checkout or when git fails). */
function sourceClean(skillDir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const r = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal', '--', '.'], { cwd: skillDir, env, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout.trim() === '' : null;
}

/**
 * `init`: pin the skill this engine runs from for a new run in `repoRoot`. Returns the state field `{ digest }`. The pinned
 * copy is shared by every run of the repository on the same version (content-addressed) and is never modified.
 */
export function pinRuntime(repoRoot, skillDir, skillCommit) {
  const hex = sourceDigest(skillDir);
  const root = runtimeRoot(repoRoot);
  const dir = join(root, hex);
  if (!verified(dir, hex)) materialize(skillDir, root, hex, { schema: 'ship-ticket-runtime-v1', digest: `sha256:${hex}`, skill_commit: skillCommit,
    source_clean: sourceClean(skillDir), pinned_at: new Date().toISOString() });
  return { digest: `sha256:${hex}` };
}

/** `--repo` and `--ticket` of a run-engine argv (flag/value pairs after the command and, for `gate`, its kind). */
function argvContext(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'gate') rest.shift();
  const flags = {};
  for (let i = 0; i + 1 < rest.length; i += 2) if (rest[i]?.startsWith('--') && !Object.hasOwn(flags, rest[i])) flags[rest[i]] = rest[i + 1];
  return { cmd, repo: flags['--repo'], ticket: flags['--ticket'] };
}

/**
 * The CLI entry's choice of engine for `argv`: `null` to run the installed engine (this module's caller), else the file URL
 * of the pinned copy's run-engine.mjs to import and run in-process. `selfUrl` is the caller's import.meta.url. Throws
 * `runtime_unavailable` only for a pinned run whose copy is gone or altered and cannot be rebuilt from the installed skill.
 */
export function pinnedEngine(argv, selfUrl, { warn = (m) => process.stderr.write(m) } = {}) {
  const { cmd, repo, ticket } = argvContext(argv);
  if (!cmd || UNPINNED.has(cmd) || typeof repo !== 'string' || typeof ticket !== 'string') return null;
  let S, root;
  try {
    const repoRoot = resolve(repo);
    const P = enginePaths(repoRoot, ticket);
    if (!P) return null;
    S = JSON.parse(readFileSync(P.state, 'utf8'));
    if (!S || typeof S !== 'object' || !Object.hasOwn(S, 'runtime')) return null; // a run from before pinning: installed engine
    root = runtimeRoot(repoRoot);
  } catch { return null; } // the installed engine reports it exactly as it always has
  const hex = DIGEST.exec(S.runtime?.digest ?? '')?.[1];
  const commit = typeof S.skill_commit === 'string' ? S.skill_commit : 'unknown';
  if (!hex || !HEX.test(hex)) throw coded('runtime_unavailable', `the run records a malformed runtime ${JSON.stringify(S.runtime)}; nothing was run (archive it to copy it out)`);
  const dir = join(root, hex);
  const self = skillDirOf(selfUrl);
  const entry = (d) => pathToFileURL(join(d, SKILL_NAME, 'scripts', 'run-engine.mjs')).href;
  const real = (p) => { try { return realpathSync.native(p); } catch { return resolve(p); } };
  if (real(self) === real(join(dir, SKILL_NAME))) return null; // already the pinned copy
  if (verified(dir, hex)) return entry(dir);
  // Missing or altered: rebuild it when the installed skill is byte-identical to the pinned version.
  let installed = null;
  try { installed = sourceDigest(self); } catch { /* unreadable installed tree: not a rebuild source */ }
  if (installed === hex) {
    materialize(self, root, hex, { schema: 'ship-ticket-runtime-v1', digest: `sha256:${hex}`, skill_commit: commit, source_clean: sourceClean(self),
      pinned_at: new Date().toISOString(), rebuilt: true });
    warn(`run-engine: the pinned runtime sha256:${hex.slice(0, 12)} was missing or altered; rebuilt from the identical installed skill\n`);
    return entry(dir);
  }
  if (cmd === 'archive') {
    warn(`run-engine: the pinned runtime sha256:${hex.slice(0, 12)} of this run is missing or altered; archiving with the installed engine\n`);
    return null;
  }
  throw coded('runtime_unavailable', `this run is pinned to skill_commit ${commit} (runtime sha256:${hex}), whose copy at ${dir} is missing or `
    + `altered, and the installed skill is a different version; nothing was run. Check out that commit in the installed checkout `
    + `(git -C <checkout> checkout ${commit}) and re-run the command to rebuild the copy, or archive the run`);
}
