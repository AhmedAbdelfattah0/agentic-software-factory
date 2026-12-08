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
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, openSync, closeSync, fstatSync, readSync, constants as FS } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { enginePaths } from './lib/run-placement.mjs';

const coded = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
const HEX = /^[0-9a-f]{64}$/;
const DIGEST = /^sha256:([0-9a-f]{64})$/;
/** The provenance file inside a pinned copy: published with it in the same rename, never part of its digest. */
const PROVENANCE = '.ship-ticket-runtime.json';
const SKIPPED_NAMES = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db', 'desktop.ini', PROVENANCE]);
// test files, and test artifacts that a test writes beside the scripts for a moment (wave.test.mjs mutants): never a runtime
const isTestFile = (name) => /\.test\.mjs$|\.test-helper\.mjs$|\.mutant-[^/\\]*\.mjs$/.test(name);
/** Commands that never read an existing run's state: they are always served by the installed engine. */
const UNPINNED = new Set(['preflight']);

/** The skill directory of the engine module at `moduleUrl` (scripts/..). */
export const skillDirOf = (moduleUrl) => resolve(dirname(fileURLToPath(moduleUrl)), '..');

/** The runtime store of the repository at `repoRoot`. */
export function runtimeRoot(repoRoot) {
  // ASTF-189: the store is the repository's at `repoRoot`; an ambient GIT_* (GIT_DIR, GIT_COMMON_DIR ...) must not point it elsewhere
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: repoRoot, env, encoding: 'utf8', timeout: 15000 });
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
      let st;
      // a test artifact can vanish between the listing and the stat (wave.test.mjs mutants): only that is tolerated
      try { st = lstatSync(abs); } catch (e) { if (e?.code === 'ENOENT' && isTestFile(name)) continue; throw e; }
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

/**
 * Copies `source`'s tree, with its provenance file, into a fresh directory in `root` and publishes it as `<root>/<hex>` in one
 * rename, only into an ABSENT path: a present copy is never moved or repaired (another run's process may be executing from
 * it). When another process published first, its copy is verified instead. Any failure is `runtime_unavailable`.
 */
function materialize(source, root, hex, provenance) {
  const final = join(root, hex);
  const tmp = join(root, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(root, { recursive: true });
    sweepStaging(root);
    for (const f of sourceFiles(source)) {
      const to = join(tmp, ...f.rel.split('/'));
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, readFileSync(f.abs), { mode: f.exec ? 0o755 : 0o644 });
    }
    // The copy must be what was hashed: an installed file edited between hashing and copying fails here, not later.
    if (pinnedDigest(tmp) !== hex) throw coded('runtime_source_changed', `the skill at ${source} changed while it was being pinned; nothing was recorded`);
    writeFileSync(join(tmp, PROVENANCE), JSON.stringify(provenance, null, 2) + '\n');
    if (!existsSync(final) && !isLink(final)) {
      try { renameSync(tmp, final); } catch { /* another process published first: verified below */ }
    }
    if (verified(final, hex) && provenanceOf(final, hex)) return final;
    throw coded('runtime_unavailable', damaged(final, hex));
  } catch (e) {
    if (e?.code === 'runtime_unavailable') throw e;
    throw coded('runtime_unavailable', `the pinned runtime sha256:${hex} could not be written at ${final}: ${e.message}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The refusal text for a present copy that fails verification: it is never repaired in place. */
const damaged = (dir, hex) => `the pinned runtime at ${dir} does not match sha256:${hex} (altered, or its provenance is missing); it is never `
  + 'repaired in place, because a run may be executing from it. When no run of this version is active, delete that directory and re-run the '
  + 'command: it is rebuilt from an installed skill of that version';

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };

/** The provenance recorded inside the pinned copy `dir` of `hex`, or null when missing or not about this copy. */
function provenanceOf(dir, hex) {
  try {
    const p = JSON.parse(readFileSync(join(dir, PROVENANCE), 'utf8'));
    return p?.digest === `sha256:${hex}` && typeof p.skill_commit === 'string' && /^(?:[0-9a-f]{40}([0-9a-f]{24})?|unknown)$/.test(p.skill_commit) ? p : null;
  } catch { return null; }
}

/** Staging directories of materializers that are gone (killed mid-copy): removed; a live owner's is left alone. */
function sweepStaging(root) {
  for (const name of readdirSync(root)) {
    const m = /^\.tmp-(\d+)-[0-9a-f]+$/.exec(name);
    if (!m || Number(m[1]) === process.pid) continue;
    if (!pidAlive(Number(m[1]))) rmSync(join(root, name), { recursive: true, force: true });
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
 * The skill_commit recorded for the pinned copy `skillDir` (`<store>/<hex>/ship-ticket`) in its provenance file, or null when
 * `skillDir` is not a pinned copy or the file is missing or malformed. Inside a copy git cannot name the commit, so `init`
 * (run from the copy) and the row writers read it from here.
 */
export function pinnedCommit(skillDir) {
  const hex = dirname(skillDir).split(/[\\/]/).pop();
  if (!HEX.test(hex ?? '') || skillDir.split(/[\\/]/).pop() !== SKILL_NAME) return null;
  return provenanceOf(dirname(skillDir), hex)?.skill_commit ?? null;
}

/** The Factory version of the code at `scriptsDir`: its pinned copy's recorded commit, else the checkout's HEAD (engine-policy). */
export const commitOf = (scriptsDir, skillCommit) => pinnedCommit(resolve(scriptsDir, '..')) ?? skillCommit(scriptsDir);

/**
 * `init`: pin the skill this engine runs from for a new run in `repoRoot`. Returns the state field `{ digest }`. The pinned
 * copy is shared by every run of the repository on the same version (content-addressed) and is never modified.
 */
export function pinRuntime(repoRoot, skillDir, skillCommit, expected = null) {
  const hex = sourceDigest(skillDir);
  // The code that initializes the run must be the code it pins: an update between this process loading its modules and
  // pinning would otherwise record B for a run A initialized.
  if (expected !== null && hex !== expected) throw coded('runtime_source_changed', `the installed skill at ${skillDir} changed after this engine loaded it; nothing was recorded, run init again`);
  const root = runtimeRoot(repoRoot);
  const dir = join(root, hex);
  if (!(verified(dir, hex) && provenanceOf(dir, hex))) materialize(skillDir, root, hex, { schema: 'ship-ticket-runtime-v1', digest: `sha256:${hex}`, skill_commit: skillCommit,
    source_clean: sourceClean(skillDir), pinned_at: new Date().toISOString() });
  return { digest: `sha256:${hex}`, dir };
}

const catalogOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const catalogPathOf = (repoRoot, ticket, digest) => join(dirname(runtimeRoot(repoRoot)), 'catalogs', ticket, `${digest.slice(7)}.json`);
const isTicket = (t) => typeof t === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(t);
const isDigest = (d) => typeof d === 'string' && /^sha256:[0-9a-f]{64}$/.test(d);
const holds = (file, digest) => { try { return lstatSync(file).isFile() && catalogOf(readFileSync(file)) === digest; } catch { return false; } };

/** The bytes of the control catalog `digest` retained for `ticket` (never another ticket's), or null (ASTF-197). */
export function storedCatalog(repoRoot, ticket, digest) {
  if (!isDigest(digest) || !isTicket(ticket)) return null;
  let file;
  try { file = catalogPathOf(repoRoot, ticket, digest); } catch { return null; }
  return holds(file, digest) ? file : null;
}

/**
 * ASTF-197 (BRD 6.2, 7.1, 7.4): a plan is approved against one control catalog, so an installed update before `init` must neither
 * change what the run proves nor ask for a new approval. At `init`, the installed engine keeps the approved bytes, found by their
 * digest alone in a pinned runtime of this repository or in the git history of the installed library. Nothing else can be chosen,
 * and `init` still binds the digest to the approved narrative. Bytes that exist nowhere: init refuses as before.
 */
export function retainCatalog(repoRoot, ticket, skillDir, dagFile) {
  let want;
  try { want = JSON.parse(readRegular(dagFile, { follow: true }))?.config?.catalogDigest; } catch { return; }
  if (!isDigest(want) || !isTicket(ticket) || storedCatalog(repoRoot, ticket, want)) return;
  const vapt = join(dirname(skillDir), 'vapt');
  if (holds(join(vapt, 'controls.json'), want)) return;
  const root = runtimeRoot(repoRoot);
  let bytes = null, names = [];
  try { names = readdirSync(root).filter((n) => HEX.test(n)).sort(); } catch { /* no run pinned yet */ }
  const pinned = names.map((n) => join(root, n, 'vapt', 'controls.json')).find((f) => holds(f, want));
  if (pinned) bytes = readFileSync(pinned);
  else {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    const git = (...args) => spawnSync('git', args, { cwd: vapt, env, timeout: 15000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const log = git('log', '--format=%H', '--', 'controls.json');
    for (const commit of log.status === 0 ? log.stdout.toString().split('\n').filter(Boolean) : []) {
      const blob = git('cat-file', 'blob', `${commit}:./controls.json`);
      if (blob.status === 0 && catalogOf(blob.stdout) === want) { bytes = blob.stdout; break; }
    }
  }
  if (!bytes) return;
  const file = catalogPathOf(repoRoot, ticket, want);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.${process.pid}`, bytes);
  renameSync(`${file}.${process.pid}`, file);
}

/** `--repo` and `--ticket` of a run-engine argv (flag/value pairs after the command and, for `gate`, its kind). */
function argvContext(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'gate') rest.shift();
  const flags = {};
  for (let i = 0; i + 1 < rest.length; i += 2) if (rest[i]?.startsWith('--') && !Object.hasOwn(flags, rest[i])) flags[rest[i]] = rest[i + 1];
  return { cmd, repo: flags['--repo'], ticket: flags['--ticket'], dag: flags['--dag'] };
}

const real = (p) => { try { return realpathSync.native(p); } catch { return resolve(p); } };
const ownDigests = new Map();
/**
 * Records the digest of the skill the module at `moduleUrl` runs from, as it is on disk when that module is evaluated (call
 * it at module top level, right after Node has read the files): a later update of the files can then never pass for the
 * code this process already runs. An unreadable tree records its error, rethrown by ownDigest.
 */
export function registerOwn(moduleUrl) {
  if (ownDigests.has(moduleUrl)) return;
  try { ownDigests.set(moduleUrl, { hex: sourceDigest(skillDirOf(moduleUrl)) }); } catch (e) { ownDigests.set(moduleUrl, { error: e }); }
}
/** The digest registered for `moduleUrl` (computed now when the module never registered). */
export function ownDigest(moduleUrl) {
  registerOwn(moduleUrl);
  const r = ownDigests.get(moduleUrl);
  if (r.error) throw r.error;
  return r.hex;
}

/** Whether `skillDir` is a pinned copy of `hex` in a runtime store (`.../ai-skills/ship-ticket/runtime/<hex>/ship-ticket`). */
export function isStoreCopy(skillDir, hex) {
  const parts = real(skillDir).split(/[\\/]/);
  const at = (k) => parts[parts.length - 1 - k];
  return at(0) === SKILL_NAME && at(1) === hex && at(2) === 'runtime' && at(3) === 'ship-ticket' && at(4) === 'ai-skills';
}

/**
 * The guard in every state load of a run-scoped component: a run that records `runtime` is executed only by its pinned copy,
 * that is, by code loaded from the immutable store directory of that digest whose bytes had that digest when it loaded. The
 * installed skill never executes a pinned run, even at identical bytes: a long-lived process can hold modules of two versions
 * (one imported before an update, another after it), and only code loaded from a content-addressed directory cannot mix.
 * Refused with `runtime_mismatch` before anything else reads or writes the run. A state without the key passes.
 */
export function checkRuntime(S, moduleUrl) {
  if (!S || typeof S !== 'object' || !Object.hasOwn(S, 'runtime')) return;
  const hex = DIGEST.exec(typeof S.runtime?.digest === 'string' ? S.runtime.digest : '')?.[1];
  if (!hex) throw coded('runtime_unavailable', `the run records a malformed runtime ${JSON.stringify(S.runtime)}; nothing was run (archive it to copy it out)`);
  const where = skillDirOf(moduleUrl);
  if (!isStoreCopy(where, hex)) throw coded('runtime_mismatch', `this run is pinned to runtime sha256:${hex} (skill_commit ${S.skill_commit ?? 'unknown'}) `
    + `and runs only from its pinned copy, not from ${where}; nothing was run. Run the command through the installed CLI, which `
    + `runs the pinned copy, or from the scripts_dir that \`run-engine.mjs runtime\` prints`);
  let mine;
  try { mine = ownDigest(moduleUrl); } catch (e) { throw coded('runtime_unavailable', `the pinned copy's files cannot be read (${e.message}); nothing was run`); }
  if (mine !== hex) throw coded('runtime_mismatch', `the pinned copy at ${where} no longer has the digest sha256:${hex} the run records (it is sha256:${mine}); nothing was run`);
}

/**
 * THE guarded read of a run's engine state for a run-scoped component (the allowlist in run-engine-runtime.test.mjs names
 * every module that may resolve engine state otherwise). Three outcomes: `{ S: null, P: null }` when the run has no state
 * (no placement yet), `{ S, P }` for a state this code may act on, or a throw: `state_placement_ambiguous`,
 * `state_unreadable` (unparsable JSON), `runtime_mismatch` / `runtime_unavailable` (a pinned run and this is not its copy).
 * An absent state is never confused with an unreadable one.
 */
export function readRunState(repoRoot, ticket, moduleUrl) {
  const P = enginePaths(repoRoot, ticket); // throws state_placement_ambiguous, not_a_repo, bad_context
  if (!P) return { S: null, P: null };
  let S;
  try { S = JSON.parse(readFileSync(P.state, 'utf8')); } catch (e) { throw coded('state_unreadable', `the engine state ${P.state} cannot be read (${e.message}); nothing was done`); }
  checkRuntime(S, moduleUrl);
  return { S, P };
}

/**
 * ASTF-145/147: THE safe read of a plan, manifest or log (BRD 17.9). Opened O_NONBLOCK, and without following a link at the file itself
 * unless `follow` (the manifest alone may be reached through an alias), so a FIFO or a device cannot hang the caller; only a regular file
 * within the size cap is read. Anything else throws (a symlink: ELOOP).
 */
const READ_CAP = 16 * 1024 * 1024;
export function readRegular(p, { follow = false } = {}) {
  const fd = openSync(p, FS.O_RDONLY | (follow ? 0 : FS.O_NOFOLLOW) | FS.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw Object.assign(new Error(`not a regular file: ${p}`), { code: 'ENOTREG' });
    const buf = Buffer.alloc(READ_CAP + 1), n = readSync(fd, buf, 0, READ_CAP + 1, 0);
    if (n > READ_CAP) throw Object.assign(new Error(`file over the read cap: ${p}`), { code: 'ENOTREG' });
    return buf.toString('utf8', 0, n);
  } finally { closeSync(fd); }
}

/**
 * The Factory version a wave command (supervisor tick/sweep, wave verify/status) runs on, chosen from the manifest's raw ticket
 * locators only, BEFORE the caller's own code reads, validates or acts on the wave. null: run here (no pinned run, the
 * caller is their copy, or the manifest is not readable raw: the caller's own validation then reports it). `{ dir }`: the
 * pinned copy to hand the command to. Throws `wave_runtime_mixed` (runs pinned to several versions: a wave runs on one),
 * `state_unreadable` / `state_placement_ambiguous`, or `runtime_unavailable`.
 */
export function waveRuntimeChoice(manifestPath, selfUrl, { rebuild = true } = {}) {
  let tickets;
  try { tickets = JSON.parse(readRegular(manifestPath, { follow: true }))?.tickets; } catch { return null; } // a FIFO at the manifest path never blocks (ASTF-147)
  if (!Array.isArray(tickets)) return null;
  const pinned = new Map();
  for (const t of tickets) {
    if (typeof t?.worktree !== 'string' || typeof t?.key !== 'string' || !existsSync(t.worktree)) continue;
    let P;
    try { P = enginePaths(t.worktree, t.key); } catch (e) { if (e.code === 'not_a_repo') continue; throw Object.assign(new Error(`${t.key}: ${e.message}`), { code: e.code }); }
    if (!P) continue;
    let S;
    try { S = JSON.parse(readFileSync(P.state, 'utf8')); } catch (e) { throw coded('state_unreadable', `${t.key}: the engine state ${P.state} cannot be read (${e.message})`); }
    if (S && Object.hasOwn(S, 'runtime')) pinned.set(JSON.stringify(S.runtime), t);
  }
  if (pinned.size === 0) return null;
  if (pinned.size > 1) throw coded('wave_runtime_mixed', `the runs of this wave are pinned to ${pinned.size} Factory versions; a wave runs on one. `
    + 'Finish or archive the runs of the other version(s), or move them to another wave');
  const [t] = pinned.values();
  const found = resolvePinned(t.worktree, t.key, selfUrl, { warn: () => {}, rebuild });
  return !found || isSelf(found.dir, selfUrl) ? null : found;
}

/** How to get a run's pinned copy back, for an operator: a commit to check out when one is known, else archive the run. */
const recovery = (commit) => (/^[0-9a-f]{40}/.test(commit)
  ? `Check out that commit in the installed checkout (git -C <checkout> checkout ${commit}) and re-run the command to rebuild the copy, or archive the run`
  : 'The installed skill is a copy with no recorded commit, so archive the run (archive stays open) and start a new one');

/**
 * The verified pinned copy of `ticket`'s run in `repo`: `{ dir }` (`<store>/<hex>/ship-ticket`), or null when the run has no
 * pin (no repository, no state, an unreadable state, a state from before pinning: the caller's own code reports or runs
 * it, as before). Once the state is seen to carry `runtime`, every failure throws `runtime_unavailable`: a pinned run never
 * falls through to other code. A missing or altered copy is rebuilt from `selfUrl`'s skill when it has exactly that digest.
 */
export function resolvePinned(repo, ticket, selfUrl, { warn = (m) => process.stderr.write(m), rebuild = true } = {}) {
  let S, repoRoot, raw;
  try {
    repoRoot = resolve(repo);
    const P = enginePaths(repoRoot, ticket);
    if (!P) return null;
    try { raw = readFileSync(P.state, 'utf8'); } catch (e) {
      if (e?.code === 'ENOENT') return null;
      // it exists and may be pinned, but cannot be read (permissions): its version cannot be shown, so nothing runs
      throw coded('state_unreadable', `the engine state ${P.state} cannot be read (${e.message}); nothing was run`);
    }
    S = JSON.parse(raw);
  } catch (e) { if (e?.code === 'state_unreadable') throw e; return null; }
  if (!S || typeof S !== 'object' || !Object.hasOwn(S, 'runtime')) return null; // a run from before pinning: installed engine
  const hex = DIGEST.exec(typeof S.runtime?.digest === 'string' ? S.runtime.digest : '')?.[1];
  const commit = typeof S.skill_commit === 'string' ? S.skill_commit : 'unknown';
  if (!hex) throw coded('runtime_unavailable', `the run records a malformed runtime ${JSON.stringify(S.runtime)}; nothing was run (archive it to copy it out)`);
  let root;
  try { root = runtimeRoot(repoRoot); } catch (e) { throw coded('runtime_unavailable', `the runtime store of ${repoRoot} cannot be located (${e.message}); nothing was run`); }
  const dir = join(root, hex);
  const pinned = () => ({ dir: join(dir, SKILL_NAME) });
  // A copy is usable with its provenance; one without (deleted, corrupt) is repaired like an altered copy, never served as is.
  if (verified(dir, hex) && provenanceOf(dir, hex)) return pinned();
  if (existsSync(dir) || isLink(dir)) throw coded('runtime_unavailable', `${damaged(dir, hex)}; nothing was run`);
  // Missing: rebuild it when the caller's skill is byte-identical to the pinned version.
  const self = skillDirOf(selfUrl);
  let installed = null;
  try { installed = sourceDigest(self); } catch { /* unreadable installed tree: not a rebuild source */ }
  if (installed === hex && rebuild) {
    materialize(self, root, hex, { schema: 'ship-ticket-runtime-v1', digest: `sha256:${hex}`, skill_commit: commit, source_clean: sourceClean(self),
      pinned_at: new Date().toISOString(), rebuilt: true });
    warn(`run-engine: the pinned runtime sha256:${hex.slice(0, 12)} was missing; rebuilt from the identical installed skill\n`);
    return pinned();
  }
  throw coded('runtime_unavailable', `this run is pinned to skill_commit ${commit} (runtime sha256:${hex}), whose copy at ${dir} is missing or `
    + `altered, and the installed skill is a different version; nothing was run. ${recovery(commit)}`);
}

/** Whether `pinnedDir` is the skill `selfUrl` runs from (compared after verification, never instead of it). */
export const isSelf = (pinnedDir, selfUrl) => real(pinnedDir) === real(skillDirOf(selfUrl));

/**
 * The CLI entry's choice of engine for `argv`: `null` to run the caller (the installed engine), else the file URL of the
 * pinned copy's run-engine.mjs, whose exported `cli(argv)` the caller runs in-process. `init` first pins the caller's skill
 * and runs initialization from that copy, so a run is initialized by exactly the code it records. `preflight` writes no
 * run and always runs here. `archive` runs from the pin when it is usable and here otherwise, so a run whose copy is lost
 * can still be copied out.
 */
export function pinnedEngine(argv, selfUrl, { warn = (m) => process.stderr.write(m), skillCommit = () => 'unknown' } = {}) {
  const { cmd, repo, ticket, dag: dagFile } = argvContext(argv);
  const entry = (d) => pathToFileURL(join(d, 'scripts', 'run-engine.mjs')).href;
  if (!cmd || UNPINNED.has(cmd) || typeof repo !== 'string' || typeof ticket !== 'string') return null;
  if (cmd === 'init') {
    let pin;
    try {
      const self = skillDirOf(selfUrl);
      if (typeof dagFile === 'string') try { retainCatalog(resolve(repo), ticket, self, resolve(dagFile)); } catch { /* init refuses catalog_unavailable */ }
      pin = pinRuntime(resolve(repo), self, pinnedCommit(self) ?? skillCommit(join(self, 'scripts')), ownDigest(selfUrl));
    } catch (e) {
      if (e?.code === 'runtime_source_changed') throw e;
      return null; // not a repository, unwritable store: this engine's own init reports it (its pin checks the same digest)
    }
    const dir = join(pin.dir, SKILL_NAME);
    return isSelf(dir, selfUrl) ? null : entry(dir);
  }
  let found;
  try { found = resolvePinned(repo, ticket, selfUrl, { warn }); } catch (e) {
    // Only a plain archive (a copy-out) runs on other code; retirement rewrites the run and needs its own version.
    if (cmd !== 'archive' || argv.includes('--retire')) throw e;
    warn(`run-engine: ${e.message.split('; nothing was run')[0]}; archiving with the installed engine\n`);
    return null;
  }
  if (!found || isSelf(found.dir, selfUrl)) return null;
  return entry(found.dir);
}

/**
 * The shared CLI entry rule for every run-scoped script (harness.mjs isEntrypoint): a script invoked with `--repo <dir>
 * --ticket <key>` for a PINNED run, from anywhere but that run's pinned copy, is executed by the same script of the pinned
 * copy instead (a child with this argv, this environment and inherited stdio; its exit code is returned). null: run here
 * (no such flags, no run, a run from before pinning, or this already is the pinned copy). A pin that cannot be resolved is
 * `{ code: 1 }` with the refusal on stderr: a pinned run never runs on other code.
 */
/**
 * The run an argv names, for the shared CLI entry rule: `--repo <dir> --ticket <key>`, else an approved plan given by path
 * (`--plan` or `--run-state`, `<repo>/.specs/plans/<ticket>.md` or `.spec/plans/`: the plan names its ticket, its repository
 * is the one it is in). null when the argv names no run (a plan-time or wave-level command).
 */
export function runLocator(argvIn, { wrapped = false } = {}) {
  // only this command's own flags: after `--` come a wrapped command's (host-admit.mjs run ... -- node run-engine.mjs ...),
  // which name the run only for a wrapper that acts for it (`wrapped`: host-admit computes and records that run's claim)
  const cut = argvIn.indexOf('--');
  const argv = cut < 0 ? argvIn : wrapped ? argvIn.slice(cut + 1) : argvIn.slice(0, cut);
  const flag = (f) => { const i = argv.indexOf(f); return i >= 0 && typeof argv[i + 1] === 'string' && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
  const repo = flag('--repo'), ticket = flag('--ticket');
  if (repo !== null && ticket !== null) return { repo, ticket };
  const plan = flag('--plan') ?? flag('--run-state');
  const m = plan === null ? null : /(?:^|[\\/])\.specs?[\\/]plans[\\/]([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.md$/.exec(resolve(plan));
  if (!m) return null;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dirname(resolve(plan)), env, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
  // a plan path that names a ticket but whose repository cannot be read is not "no run": the caller refuses
  return r.status === 0 ? { repo: r.stdout.trim(), ticket: m[1] } : { unresolved: `the repository of ${plan} cannot be read` };
}

export function redirectToPinned(moduleUrl, argv = process.argv.slice(2), { stderr = (m) => process.stderr.write(m), rebuild = true, wrapped = false, readOnly = () => false } = {}) {
  const script = fileURLToPath(moduleUrl);
  const name = script.split(/[\\/]/).pop().replace(/\.mjs$/, '');
  // a run named twice could be routed by one occurrence and executed by another: refused outright
  const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
  if (own.filter((a) => a === '--repo').length > 1 || own.filter((a) => a === '--ticket').length > 1) {
    stderr(`${name}: --repo and --ticket may be given once each; nothing was run\n`);
    return { code: 2 };
  }
  if (['--plan', '--run-state'].some((f) => own.filter((a) => a === f).length > 1)) {
    stderr(`${name}: --plan and --run-state may be given once each; nothing was run\n`);
    return { code: 2 };
  }
  const run = runLocator(argv, { wrapped });
  if (run === null) return null;
  if (run.unresolved) { stderr(`${name}: ${run.unresolved}, so its run's Factory version cannot be established; nothing was run\n`); return { code: 2 }; }
  let found;
  try { found = resolvePinned(run.repo, run.ticket, moduleUrl, { rebuild }); } catch (e) {
    // the run's state cannot be located or read: a read-only diagnostic command (the script's own `readOnly`) runs and
    // reports it itself; anything else is refused like every other unresolvable pin
    if ((e?.code === 'state_unreadable' || e?.code === 'state_placement_ambiguous') && readOnly(argv)) return null;
    stderr(`${name}: ${e.message}\n`);
    return { code: 2 }; // a refusal, as every refused gate and step of this skill (never 1: for some scripts 1 means a finding)
  }
  if (!found || isSelf(found.dir, moduleUrl)) return null;
  const target = join(found.dir, relative(skillDirOf(moduleUrl), script));
  const r = spawnSync(process.execPath, [...process.execArgv, target, ...argv], { stdio: 'inherit', env: process.env });
  return { code: typeof r.status === 'number' ? r.status : 2, ...(r.signal ? { signal: r.signal } : {}) };
}
