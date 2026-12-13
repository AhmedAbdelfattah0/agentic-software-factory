/**
 * PR-4b (STAB S3-min, P4): in-run base and candidate succession, opt-in (`config.succession: { version: 1 }`; it needs
 * config.pinnedBase and the durable placement, and records the succession policy twin, engine-policy.mjs SUCCESSION_OFFSET).
 * Node built-ins only. Behind the flag; supervised DAGs declare it (ASTF-135: the supervisor's routine base move, supervisor.mjs
 * baseSyncStep, records its { kind: base } generations through `run-engine succeed`; exercised by supervisor-base-drift.test.mjs).
 *
 * Old path replaced, for opted-in runs only (every other run is unchanged, byte for byte):
 * - "archive the run and start a new one" when the base moves (engine-base-read.mjs pinnedBaseRefusal, engine-identity.mjs
 *   verifyFrozenBase, both through movedRoute): a SUCCESSOR GENERATION recorded in-run by `run-engine.mjs succeed`;
 * - the HEAD fallback of baseRef (engine-dag.mjs): a succession run is always pinned (the DAG refuses it otherwise);
 * - RED re-proved on a hand-reverted tree: RED runs in a verified raw-blob export of the APPROVED BASE plus the approved test-input
 *   overlay, after the DAG-declared environment setup (D-RED, below);
 * - post-freeze drift routed to an owner RETRY: an in-scope correction (F) or a mode-only change is a recorded generation.
 *
 * C2 SAFE DEFAULT (a), owner-approved: EVERY generation that follows a review invalidates the review evidence and authorizes
 * ONE fresh full original review (primary plus independent second opinion, the review gate's normal contract) naming the
 * generation, with no RETRY written or synthesized. There is no assessment, no review retention and no classification of
 * free text (the lexical classifier work is permanently stopped). RED and the local proof are renewed on the new approved base.
 * The fresh review counts toward a finding's recurrence (ASTF-136): once one finding has failed review a third time since its last RCA,
 * any review-opening generation needs an RCA record { differs, evidence, finding_keys? } naming the different path (BRD 12.8-12.10).
 * The review chain is never reset; an RCA answers only the findings it names.
 *
 * ONE lifecycle owner for the transition (succeed): the predecessor stays authoritative until the successor's ONE atomic state
 * commit. Before it, the transition is recorded `prepared` in the state (old head, run-private retained ref) and the
 * predecessor commits are retained with an expected-old `git update-ref` (create-only), so a later destructive rebase or ref
 * move never makes them unreachable. A crash leaves exactly one of: nothing (old authoritative), a prepared transition (still
 * old authoritative; the next succeed resumes it, idempotently) or the committed generation (the transition record is removed
 * in that same commit). `succeed --prepare true` records the transition and retains the current HEAD BEFORE a rebase.
 *
 * Preserved across a generation: completed node outputs and their (re-recorded) fingerprints, attempts, the review chain, RCA
 * history, rounds, stage obligations (S.stage), operation ids and the event log. Unit evidence is rebound through its own
 * binding (base commit, fingerprints): units the generation invalidates get one generation-authorized re-check and unit
 * re-review that spend no run-wide ceiling and count no invalidation storm (engine-units.mjs, engine-unit-review.mjs).
 */
import { lstatSync, readFileSync, readlinkSync, mkdirSync, rmSync, writeFileSync, existsSync, realpathSync, mkdtempSync, symlinkSync, readdirSync, rmdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { reconcileRedRunners, unansweredFailedRecords, uncompared } from './gate.mjs';
import { remedyForGeneration } from './engine-rca.mjs';
import { exactFor } from './engine-deviation.mjs';
import { tmpdir, devNull } from 'node:os';
import { join, posix } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { coded, note, overlap, isObj, successionOn, estimateMs, judgment } from './engine-dag.mjs';
import { requiredArtifacts } from './stage-obligations.mjs'; // D-13: a ui run's own design-parity artifact (exact path) is a legitimate correction path
import { underHardenedGit, hardenedGitEnv, pinBaseRecord, baseCandidate } from './engine-base-read.mjs';
import { authGit } from './engine-base.mjs';
import { invalidateRed, redChanges } from './engine-attempts.mjs';
import { unitStates, hasUnits } from './engine-units.mjs';
import { retire, retireRunner, leaderStart } from './engine-quiesce.mjs';
import { armAttempt } from './lib/deadline.mjs';
import * as io from './engine-io.mjs';

export { successionOn };
export const SUCCESSION_VERSION = 1;
/** The runner-output parser version a run reads RED with (gate.mjs PARSER_VERSIONS): 2 on a succession run, else the frozen 1. */
export const parserOf = (S) => (successionOn(S) ? 2 : 1);

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const digest = (data) => 'sha256:' + createHash('sha256').update(data).digest('hex');
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const no = (code, reasons, extra = {}) => ({ ok: false, code, judgment_point: true, reasons, ...extra });
const git = (root, args, { maxBuffer } = {}) => underHardenedGit(() => authGit(root, args, { maxBuffer, env: hardenedGitEnv() }));

// ---------------------------------------------------------------------------
// Delta manifests

/**
 * The complete base delta `from`..`to` (commits), read hardened: every changed path with its status, modes and blobs (renames
 * off, so a rename is a delete plus an add), sorted by path, plus the digest of the full patch. Throws base_delta_unavailable.
 */
export function baseDelta(root, from, to) {
  if (!SHA.test(from) || !SHA.test(to)) throw coded('base_delta_unavailable', `base delta needs two commits, got ${from} .. ${to}`);
  const raw = git(root, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', from, to], { maxBuffer: 64 * 1024 * 1024 });
  if (raw.status !== 0) throw coded('base_delta_unavailable', `git diff --raw ${from} ${to}: ${raw.stderr.trim()}`);
  const tok = raw.stdout.split('\0');
  const entries = [];
  for (let i = 0; i + 1 < tok.length; i += 2) {
    const m = tok[i].match(/^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/);
    if (!m) { if (tok[i] === '') break; throw coded('base_delta_unavailable', `unparseable raw diff header ${JSON.stringify(tok[i])}`); }
    entries.push({ path: tok[i + 1], status: m[5], old_mode: m[1], new_mode: m[2], old_blob: m[3], new_blob: m[4] });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const patch = git(root, ['diff', '--no-renames', '--no-ext-diff', '--no-color', '--full-index', from, to], { maxBuffer: 256 * 1024 * 1024 });
  if (patch.status !== 0) throw coded('base_delta_unavailable', `git diff ${from} ${to}: ${patch.stderr.trim()}`);
  return { entries, patch_digest: digest(patch.stdout) };
}

/** Per-path identity of a candidate (the candidate-id.mjs fields: kind, mode, content digest) for `paths` under `root`. */
export function candidateManifest(root, paths) {
  const files = {};
  for (const p of [...new Set(paths)].sort()) {
    const abs = join(root, p);
    let entry = { kind: 'deleted', mode: '0', digest: digest('tombstone') };
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) entry = { kind: 'symlink', mode: '120000', digest: digest(readlinkSync(abs)) };
      else if (st.isFile()) entry = { kind: 'file', mode: (st.mode & 0o111) === 0 ? '100644' : '100755', digest: digest(readFileSync(abs)) };
      else entry = { kind: 'other', mode: '0', digest: digest('other') };
    } catch { /* deleted */ }
    files[p] = entry;
  }
  return files;
}

/** The candidate delta between two manifests: [{ path, change: content|mode|added|removed|kind, old, new }], sorted. */
export function candidateDelta(from, to) {
  const out = [];
  for (const p of [...new Set([...Object.keys(from ?? {}), ...Object.keys(to ?? {})])].sort()) {
    const a = from?.[p] ?? null, b = to?.[p] ?? null;
    if (a && b && a.kind === b.kind && a.mode === b.mode && a.digest === b.digest) continue;
    const gone = (x) => !x || x.kind === 'deleted'; // a manifest names a deleted path as kind 'deleted'
    const change = gone(a) ? 'added' : gone(b) ? 'removed' : a.kind !== b.kind ? 'kind' : a.digest !== b.digest ? 'content' : 'mode';
    out.push({ path: p, change, old: a, new: b });
  }
  return out;
}

/** The last accepted review that authorizes ship (original or confirmation PASS), or null. */
const authorizingReview = (S) => {
  const last = (S.review_chain ?? []).at(-1);
  return last && ['original', 'confirmation'].includes(last.kind) && last.outcome === 'PASS' ? last : null;
};

/** THIS generation's final-review FAIL originals and confirmations not yet answered by an RCA: telemetry only (unit records carry no generation); the stop is per finding (findingRecurrence) and the chain keeps every generation's records. */
export const unsuccessfulRounds = (S) => unansweredFailedRecords(S, { generation: S.succession?.g ?? 0, finalOnly: true }).length;

// ---------------------------------------------------------------------------
// D-RED: RED on the approved base, in a declared environment, plus the approved test-input overlay

const IMPORT_RE = /(?:\bimport\s*(?:[^'"`;]*?\bfrom\s*)?|\bexport\s+[^'"`;]*?\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"\n]+)['"]/g;
const SCANNED = /\.(?:[cm]?[jt]sx?)$/;
const EXTENSIONS = ['', '.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts', '/index.mjs', '/index.js', '/index.ts'];
const transitiveDependents = (S, id) => {
  const out = new Set(), stack = [id];
  while (stack.length) { const x = stack.pop(); for (const [k, n] of Object.entries(S.nodes)) if ((n.deps ?? []).includes(x) && !out.has(k)) { out.add(k); stack.push(k); } }
  return [...out];
};
/**
 * ASTF-208: the writes of `node`'s dependents that may carry candidate implementation. A deviation grant of one of the RED's
 * pinned `specs` to a dependent is permission to edit that test, not authorship of implementation (BRD 7.2); a write the
 * approved DAG declares, and every other granted file, stays implementation.
 */
export function redImplementation(S, node, specs) {
  const pinned = new Set(specs.map(s => canonPath(s.file)));
  return transitiveDependents(S, node).flatMap(d => {
    const granted = exactFor(S, d);
    return (S.nodes[d].writes ?? []).filter(w => !(granted.has(w) && pinned.has(canonPath(w)))).map(w => canonPath(w) ?? w);
  });
}
const inBase = (root, commit, p) =>git(root, ['cat-file', '-e', `${commit}:${p}`]).status === 0;

/**
 * The overlay for RED of `node` on base `commit` (the changed-helper falsification, kept from S3): the node's spec files plus
 * every file they import (transitively, relative JS/TS imports) that the candidate changed and the RED node itself writes (its
 * own test inputs). -> { ok: true, overlay: [{ path, from }] } | refusal: red_overlay_implementation (an overlaid input is also a
 * dependent's write: candidate implementation), red_helper_dependency (an imported candidate-changed file outside the RED
 * node's and its dependents' writes), red_baseline_missing (an imported file the implementation adds that does not exist on
 * the base and has no designed baseline harness: Blocked). Files the candidate changed inside the dependents' writes are the
 * implementation under test: the base version is used. Package imports are resolved by the declared environment only.
 */
/** The one canonical spelling of a repository-relative path (NFC; no `./`, `//` or trailing `/`), or null (absolute, escaping, NUL, empty). */
export function canonPath(p, { dir = false } = {}) {
  if (typeof p !== 'string' || p.includes('\0')) return null;
  const c = posix.normalize(p.normalize('NFC')).replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (dir && (c === '.' || c === '')) return '.';
  return !c || c === '.' || posix.isAbsolute(c) || c === '..' || c.startsWith('../') ? null : c;
}

const CANDIDATE_CLI = fileURLToPath(new URL('./candidate-id.mjs', import.meta.url));
const sha256hex = (b) => createHash('sha256').update(b).digest('hex');

/**
 * THE one reader of candidate bytes for RED (the only way an overlay input is read, recorded or digested). Membership is
 * candidate-id's OWN decision, never re-implemented here: its additive `--entries` listing (candidate-id.mjs) names every
 * entry the candidate identity hashes, with kind, size and sha256 (deletions, ignored files and the pinned exclusions are
 * decided by candidate-id's code). `read(rel)` takes the canonical spelling: a listed file is read after an lstat walk of
 * every component (no symlink, final or intermediate: red_input_symlink) and VERIFIED against the listed size and sha256
 * (a change between listing and read refuses: red_input_changed); kind symlink -> red_input_symlink; kind deleted -> absent;
 * not listed -> the base version when the base has it (unchanged), else unlisted (red_input_not_in_candidate).
 * -> { path, bytes } | { path, absent } | { path, base } | { path, unlisted } | { path, code }. `digestOf(rel)` gives the
 * comparable record: 'sha256:<listed>', 'missing' (deleted), 'base' (unchanged), or `refused:<code>`.
 */
export function candidateReader(root, commit, exclusions = []) {
  const r = underHardenedGit(() => spawnSync(process.execPath, [CANDIDATE_CLI, '--repo', root, '--base', commit, ...[...new Set(exclusions)].flatMap(e => ['--exclude', e]), '--entries'],
    { encoding: 'utf8', timeout: 120000, maxBuffer: 256 * 1024 * 1024 }));
  let list;
  try { list = r.status === 0 ? JSON.parse(r.stdout).entries : null; } catch { list = null; }
  if (!Array.isArray(list)) throw coded('candidate_unavailable', `candidate-id --entries: ${String(r.stderr || r.error?.message || 'no listing').trim()}`);
  const listed = new Map(list.map(e => [canonPath(e.path) ?? e.path, e]));
  // what SHIP can commit: a listed file that is NOT in the index AND is ignored (git rm --cached + ignore, left on disk) is
  // hashed by candidate-id but `git add` refuses it, so no commit holds it. One index and one check-ignore query per reader,
  // run in EXACTLY candidate-id's git environment (the hardened process env it inherits, user and system config included, no
  // extra -c option), so the ignore rules the two read can never disagree (a user-global core.excludesFile included).
  const idx = git(root, ['ls-files', '-z'], { maxBuffer: 256 * 1024 * 1024 });
  if (idx.status !== 0) throw coded('candidate_unavailable', `git ls-files: ${idx.stderr.trim()}`);
  const index = new Set(idx.stdout.split('\0').filter(Boolean).map(p => p.normalize('NFC')));
  const outside = list.filter(e => e.kind === 'file' && !index.has(canonPath(e.path) ?? e.path)).map(e => e.path);
  const ign = outside.length ? underHardenedGit(() => spawnSync('git', ['-C', root, 'check-ignore', '-z', '--stdin'], { input: outside.join('\0') + '\0', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: hardenedGitEnv() })) : null;
  if (ign && ign.status !== 0 && ign.status !== 1) throw coded('candidate_unavailable', `git check-ignore: ${String(ign.stderr).trim()}`);
  const ignored = new Set((ign?.status === 0 ? ign.stdout.split('\0').filter(Boolean) : []).map(p => canonPath(p) ?? p));
  const read = (rel) => {
    const c = canonPath(rel);
    if (c === null) return { path: String(rel), code: 'red_input_path_invalid' };
    const e = listed.get(c);
    if (!e) return inBase(root, commit, c) ? { path: c, base: true } : { path: c, unlisted: true };
    if (e.kind === 'deleted') return { path: c, absent: true };
    if (e.kind === 'symlink') return { path: c, code: 'red_input_symlink' };
    if (e.kind !== 'file') return { path: c, code: 'red_input_not_regular' };
    if (ignored.has(c)) return { path: c, uncommittable: true };
    let at = root;
    for (const seg of c.split('/')) {
      at = join(at, seg);
      let st;
      try { st = lstatSync(at); } catch { return { path: c, code: 'red_input_changed' }; }
      if (st.isSymbolicLink()) return { path: c, code: 'red_input_symlink' };
    }
    let bytes;
    try { bytes = readFileSync(at); } catch { return { path: c, code: 'red_input_changed' }; }
    if (bytes.length !== e.size || sha256hex(bytes) !== e.sha256) return { path: c, code: 'red_input_changed' };
    return { path: c, bytes };
  };
  // through read() (the same component walk and verification): 'sha256:<listed>' (what candidate-id hashes), 'missing'
  // (deleted, or nothing the candidate holds), 'base' (unlisted: unchanged against the base), or `refused:<code>`
  const digestOf = (rel) => { const r = read(rel); return r.bytes ? `sha256:${listed.get(r.path).sha256}` : r.base ? 'base' : r.absent || r.unlisted ? 'missing' : r.uncommittable ? 'refused:uncommittable' : `refused:${r.code}`; };
  const inCandidate = (c) => listed.has(c) && listed.get(c).kind !== 'deleted';
  /** The base blob of an unchanged path (Git-defined: the base is the approved tree), raw bytes, or null. */
  const baseBytes = (c) => { const b = spawnSync('git', ['--no-replace-objects', ...ISOLATED, 'cat-file', 'blob', `${commit}:${c}`], { cwd: root, env: exportEnv(), maxBuffer: 256 * 1024 * 1024 }); return b.status === 0 ? b.stdout : null; };
  /** Something is on disk at `c` (lstat) that the candidate identity does not contain (ignored, excluded): never read, only named. */
  const stray = (c) => { if (listed.has(c) || inBase(root, commit, c)) return false; try { lstatSync(join(root, c)); return true; } catch { return false; } };
  return { read, digestOf, inCandidate, stray, baseBytes };
}

export function redOverlay(root, S, node, specs, commit, changedPaths, subjects = []) {
  // ONE canonical spelling per path (canonPath), fixed where the path ENTERS the overlay (declared specs, redBaseline,
  // import-resolved targets, the candidate change set); ONE reader (candidateReader) of every input's bytes. Every later step
  // (membership, implementation overlap, symlink check, copy, absence record, messages) reads only those.
  let invalid = null;
  const canon = (p) => { const c = canonPath(p); if (c === null) invalid ??= String(p); return c; };
  const R = candidateReader(root, commit, S.pinned_exclusions ?? []);
  const n = S.nodes[node], changed = new Set(changedPaths.map(canon).filter(Boolean));
  const own = (n.writes ?? []).map(w => canonPath(w) ?? w), impl = redImplementation(S, node, specs);
  for (const path of subjects) impl.push(canonPath(path) ?? path);
  const harness = new Map((n.redBaseline ?? []).map(b => [canon(b.path), canon(b.harness)]));
  const overlay = new Map(), queue = [];
  const add = (path, from) => { if (path === null || from === null || overlay.has(path)) return; overlay.set(path, from); queue.push(from); };
  for (const s of specs) add(canon(s.file), canon(s.file));
  if (invalid !== null) return no('red_input_path_invalid', [`${JSON.stringify(invalid)} is not a repository-relative path (absolute, escaping or NUL): refused`]);
  while (queue.length) {
    const file = queue.shift();
    if (!SCANNED.test(file)) continue;
    const got = R.read(file);
    const bytes = got.bytes ?? (got.base ? R.baseBytes(got.path) : null);
    if (!bytes) continue; // refused, absent or unlisted: decided below for every overlay entry
    const text = bytes.toString('utf8');
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1];
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue; // packages: the declared environment only (never the checkout's)
      // the import target may be a directory (the repository root included): resolved to a file inside it below
      const target = canonPath(posix.join(posix.dirname([...overlay.entries()].find(([, f]) => f === file)?.[0] ?? file), spec), { dir: true });
      if (target === null) return no('red_helper_dependency', [`${file} imports ${spec}, outside the repository`]);
      const resolved = EXTENSIONS.map(x => canonPath(target + x)).filter(p => p !== null);
      const hitBase = resolved.find(p => inBase(root, commit, p));
      const hitCand = resolved.find(p => changed.has(p) || R.inCandidate(p));
      const isImpl = (p) => impl.some(w => overlap(p, w)), isOwn = (p) => own.some(w => overlap(p, w));
      if (!hitBase) { // the base has no such file: a file the candidate adds (or will add), or a broken import (load fails on its own)
        const h = resolved.find(p => harness.has(p));
        if (h) { add(h, harness.get(h)); continue; }
        const implPath = resolved.find(isImpl);
        if (implPath) return no('red_baseline_missing', [`${file} imports ${hitCand ?? target}, a file the implementation adds that does not exist on the base ${commit}: `
          + 'a new client file needs a designed baseline harness (node redBaseline [{ path, harness }]) in the approved plan; RED is Blocked']);
        const off = !hitCand && resolved.find(p => R.stray(p));
        if (off) return no('red_input_not_in_candidate', [`${off} exists only in the work tree (ignored or not part of the candidate): `
          + 'a RED input must be tracked or untracked-not-ignored (it is absent from a fresh clone); add it to the candidate']);
        if (!hitCand || overlay.has(hitCand)) continue;
        if (isOwn(hitCand)) { add(hitCand, hitCand); continue; }
        return no('red_helper_dependency', [`${file} imports ${hitCand}, a file the candidate adds outside the RED node's and its dependents' writes: `
          + 'RED on the approved base cannot load a helper it never approved; declare it in the RED node or Block']);
      }
      if (overlay.has(hitBase) || !changed.has(hitBase) || isImpl(hitBase)) continue; // base version: approved, or the implementation under test
      if (isOwn(hitBase)) { add(hitBase, hitBase); continue; }
      return no('red_helper_dependency', [`${file} imports ${hitBase}, which the candidate changed outside the RED node's and its dependents' writes: `
        + 'RED on the approved base would run against a helper it never approved; declare it in the RED node or Block']);
    }
  }
  // every candidate-changed file inside the RED node's OWN writes (a test input whatever its kind: an imported helper, a fixture
  // read with readFileSync, a data file) runs in its candidate version, so RED binds it (redChanges reads the overlay digests)
  for (const p of changed) if (!overlay.has(p) && own.some(w => overlap(p, w)) && !impl.some(w => overlap(p, w))) overlay.set(p, p);
  for (const [path, from] of overlay) if (impl.some(w => overlap(path, w)) && !harness.has(path))
    return no('red_overlay_implementation', [`${path} is overlaid (${from}) but a dependent of ${node} writes it: the overlay may not carry candidate implementation`]);
  // every input through the ONE reader: bytes, or (in the base, deleted by the candidate) an absence, or a refusal
  const entries = [], absent = [];
  for (const [path, from] of overlay) {
    const r = R.read(from);
    if (r.code === 'red_input_symlink') return no('red_input_symlink', [`${r.path} is (or lies below) a symbolic link: a RED input is copied by its own bytes, never through a link (unsupported, fail closed)`]);
    if (r.code === 'red_input_changed') return no('red_input_changed', [`${r.path} changed between the candidate listing and the read (size or sha256 differ): refused`]);
    if (r.code) return no(r.code, [`${r.path} is not a regular repository file: refused`]);
    if (r.absent) { absent.push(r.path); continue; } // deleted by the candidate: deleted in the export too (applied, and bound)
    if (r.code === undefined && r.base) { // unchanged against the base: the export already holds those bytes
      if (path === from) { entries.push({ path, from, bytes: null, digest: 'base' }); continue; } // recorded (freshness: still unlisted), not copied
      const bytes = R.baseBytes(r.path);
      if (!bytes) return no('red_input_changed', [`${r.path}: the base blob cannot be read`]);
      entries.push({ path, from, bytes, digest: 'base' });
      continue;
    }
    if (r.uncommittable) return no('red_input_not_in_candidate', [`${r.path} is ignored and untracked: the SHIP commit cannot contain it (git add refuses an ignored path); track it or drop the input`]);
    if (r.unlisted) return no('red_input_not_in_candidate', [`${r.path} exists only in the work tree (ignored, excluded or not part of the candidate): `
      + 'a RED input must be part of the candidate identity (tracked or untracked-not-ignored, not pinned-excluded); add it to the candidate']);
    entries.push({ path, from, bytes: r.bytes, digest: R.digestOf(r.path) });
  }
  return { ok: true, overlay: entries.sort((a, b) => (a.path < b.path ? -1 : 1)), absent: [...new Set(absent)].sort() };
}

/**
 * The base tree of one RED lives in a fresh `mkdtemp` directory (mode 0700, unpredictable name) in the OS temp dir, NEVER under
 * the repository or its git common dir: a checkout under <repo>/.git resolves bare imports from <repo>/node_modules (Node walks
 * every ancestor), so the candidate's dependencies would leak into RED on the base (S3 defect 4, Codex D-c). The placement fails
 * closed when the temp dir is inside the repository or common dir, or has an ancestor node_modules. The path is recorded in
 * S.succession.red_trees before anything is written there, removed on every exit path, and a crash leftover is removed at the
 * next gate red of the run (after the runner reconcile proved no setup group still uses it).
 */
function newRedTreeDir(E) {
  const tmp = realpathSync(tmpdir());
  const inside = (p, q) => p === q || p.startsWith(q + '/');
  const repo = realpathSync(E.ctx.repoRoot), common = realpathSync(io.commonGitDir(E.ctx.repoRoot));
  if (inside(tmp, repo) || inside(tmp, common)) return no('red_base_unsafe', [`the OS temp dir ${tmp} is inside the repository: a base tree there resolves the candidate's node_modules`]);
  for (let a = tmp; ; a = posix.dirname(a)) {
    if (existsSync(join(a, 'node_modules'))) return no('red_base_unsafe', [`${join(a, 'node_modules')} is an ancestor of the OS temp dir: bare imports of RED would resolve there`]);
    if (a === posix.dirname(a)) break;
  }
  return { ok: true, dir: join(tmp, `ship-ticket-red-base-${randomUUID()}`) }; // unpredictable; created only after it is recorded
}

/** Remove a base tree directory. Never throws (a failure is recorded as a leftover the next entry removes). */
export function removeRedTree(dir) {
  try { rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; }
}
/** Forget a removed base tree in the state (called by the RED gate on the state it commits). */
export function forgetRedTree(S, dir) {
  if (!S.succession?.red_trees) return;
  S.succession.red_trees = S.succession.red_trees.filter(p => p !== dir || existsSync(p));
}

/**
 * The git environment of the base export: hardened (no GIT_* variable, no replace refs, no grafts) and with no global or system
 * configuration. Repository config still exists, so the export never runs a filter: blobs are read raw (`cat-file --batch`).
 */
const exportEnv = () => ({ ...hardenedGitEnv(process.env), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' });
const ISOLATED = ['-c', `core.hooksPath=${devNull}`, '-c', `core.attributesFile=${devNull}`, '-c', 'core.fsmonitor=false'];

/**
 * Write the tree of `commit` into `dir` from raw blobs (no checkout, so no smudge filter, attribute, hook or config of the
 * candidate repository transforms a byte), then verify every written file against its blob id (`hash-object --no-filters`).
 * Gitlinks become empty directories. Throws red_base_unavailable / red_base_unverified.
 */
export function exportBaseTree(root, commit, dir) {
  const env = exportEnv(), run = (args, opts = {}) => authGit(root, [...ISOLATED, ...args], { maxBuffer: 1024 * 1024 * 1024, ...opts, env });
  const ls = run(['ls-tree', '-r', '-z', '--full-tree', commit]);
  if (ls.status !== 0) throw coded('red_base_unavailable', `git ls-tree ${commit}: ${ls.stderr.trim()}`);
  const entries = ls.stdout.split('\0').filter(Boolean).map(l => { const m = l.match(/^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/); if (!m) throw coded('red_base_unavailable', `unparseable ls-tree entry ${JSON.stringify(l)}`); return { mode: m[1], type: m[2], oid: m[3], path: m[4] }; });
  // fail closed where a checkout of a hostile tree would not be faithful on a case-insensitive file system: a path that names
  // .git in any case, two paths (or a path and a parent directory) equal under case folding, or an entry below a symlink
  const fold = (p) => p.normalize('NFC').toLowerCase(), seen = new Map(), links = new Set(entries.filter(e => e.mode === '120000').map(e => fold(e.path)));
  for (const e of entries) {
    const segs = e.path.split('/');
    if (posix.isAbsolute(e.path) || segs.some(x => x === '..' || x === '.' || x === '' || fold(x) === '.git')) throw coded('red_base_unsupported', `refused tree path ${JSON.stringify(e.path)}`);
    for (let i = 1; i <= segs.length; i++) {
      const p = segs.slice(0, i).join('/'), f = fold(p);
      if (i < segs.length && links.has(f)) throw coded('red_base_unsupported', `${JSON.stringify(e.path)} lies below the symlink ${JSON.stringify(p)}`);
      const was = seen.get(f);
      if (was !== undefined && was !== p) throw coded('red_base_unsupported', `${JSON.stringify(was)} and ${JSON.stringify(p)} collide under case folding`);
      seen.set(f, p);
    }
  }
  const blobs = entries.filter(e => e.type === 'blob');
  const cat = spawnSync('git', ['--no-replace-objects', ...ISOLATED, 'cat-file', '--batch'], { cwd: root, env, input: blobs.map(e => e.oid).join('\n') + '\n', maxBuffer: 1024 * 1024 * 1024 });
  if (cat.status !== 0) throw coded('red_base_unavailable', `git cat-file --batch: ${String(cat.stderr).trim()}`);
  let at = 0;
  const out = cat.stdout, files = [];
  for (const e of blobs) {
    const nl = out.indexOf(10, at), head = out.subarray(at, nl).toString('utf8').split(' ');
    if (head[0] !== e.oid || head[1] !== 'blob') throw coded('red_base_unavailable', `cat-file returned ${head.join(' ')} for ${e.oid}`);
    const size = Number(head[2]), bytes = out.subarray(nl + 1, nl + 1 + size);
    at = nl + 1 + size + 1;
    const abs = join(dir, e.path);
    mkdirSync(posix.dirname(abs), { recursive: true });
    for (let a = posix.dirname(abs); a !== dir; a = posix.dirname(a)) if (!lstatSync(a).isDirectory()) throw coded('red_base_unsupported', `${a} is not a directory of the export`);
    if (e.mode === '120000') symlinkSync(bytes.toString('utf8'), abs);
    else { writeFileSync(abs, bytes, { mode: e.mode === '100755' ? 0o755 : 0o644 }); files.push(e); }
  }
  for (const e of entries.filter(x => x.type === 'commit')) mkdirSync(join(dir, e.path), { recursive: true });
  // verification: every regular file hashes (no filters) to its base blob id; every symlink names its blob's target
  if (files.length) {
    const h = spawnSync('git', ['--no-replace-objects', ...ISOLATED, 'hash-object', '--no-filters', '--stdin-paths'], { cwd: root, env, input: files.map(e => join(dir, e.path)).join('\n') + '\n', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const got = h.status === 0 ? h.stdout.trim().split('\n') : [];
    const bad = files.filter((e, i) => got[i] !== e.oid).map(e => e.path);
    if (h.status !== 0 || bad.length) throw coded('red_base_unverified', `the exported base tree does not match the base blobs: ${h.status !== 0 ? String(h.stderr).trim() : bad.slice(0, 5).join(', ')}`);
  }
  const badMode = files.filter(e => ((lstatSync(join(dir, e.path)).mode & 0o111) !== 0) !== (e.mode === '100755')).map(e => e.path);
  if (badMode.length) throw coded('red_base_unverified', `the exported mode does not match the base: ${badMode.slice(0, 5).join(', ')}`);
  for (const e of entries.filter(x => x.mode === '120000')) {
    const cat1 = authGit(root, [...ISOLATED, 'cat-file', 'blob', e.oid], { env });
    if (cat1.status !== 0 || readlinkSync(join(dir, e.path)) !== cat1.stdout) throw coded('red_base_unverified', `symlink ${e.path} does not match its base blob`);
  }
  return entries.length;
}

/**
 * The environment of RED setup steps and the RED command in the base tree: the hardened git environment (no GIT_* variable
 * pointing at the candidate repository: engine-base-read.mjs hardenedGitEnv) without the module-resolution and package-manager
 * variables that would point Node or npm back at the candidate (NODE_PATH, NODE_OPTIONS, npm_config_*, INIT_CWD, PWD, OLDPWD).
 */
const CANDIDATE_DIRECTED = /^(NODE_PATH|NODE_OPTIONS|NODE_REPL_EXTERNAL_MODULE|INIT_CWD|PWD|OLDPWD|npm_config_.*|npm_package_.*|npm_lifecycle_.*)$/i;
/**
 * `PATH` keeps only entries outside the repository and its git common dir that do not end in `node_modules/.bin` (a candidate
 * bin dir on PATH, under npm run / npx / direnv, would otherwise resolve a bare setup or RED command to the candidate's binary);
 * HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME and TMPDIR are pinned inside the recorded export root (`pin`), so no user or candidate
 * rc file (.npmrc, .gitconfig) is read. `pin` = { repo, common, home, tmp }.
 */
export function redRunEnv(env, pin) {
  const out = Object.fromEntries(Object.entries(hardenedGitEnv(env)).filter(([k]) => !CANDIDATE_DIRECTED.test(k)));
  if (!pin) return out;
  const under = (p, q) => p === q || p.startsWith(q + '/');
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  for (const k of Object.keys(out).filter(k => k.toUpperCase() === 'PATH')) out[k] = String(out[k]).split(':').filter(e => {
    if (!e || !posix.isAbsolute(e)) return false; // a relative entry resolves against the cwd
    const r = real(e);
    return !under(r, pin.repo) && !under(r, pin.common) && !/(^|\/)node_modules\/\.bin\/?$/.test(r) && !/(^|\/)node_modules\/\.bin\/?$/.test(e);
  }).join(':');
  return { ...out, HOME: pin.home, XDG_CONFIG_HOME: join(pin.home, '.config'), XDG_CACHE_HOME: join(pin.home, '.cache'), TMPDIR: pin.tmp };
}

/** The declared environment's identity (what RED evidence binds): the digest of config.redEnvironment. */
export const environmentDigest = (S) => digest(JSON.stringify(S.config.redEnvironment ?? null));

/**
 * Prepare RED of `node` on the approved base `commit`, the ONE owner of the base tree's lifecycle: the overlay, the declared
 * environment, then the runner protocol's pre-launch reconcile FIRST (gate.mjs reconcileRedRunners: a live setup or RED group of
 * the node, or a live holder of its resources, refuses before anything is deleted or launched), the removal of recorded
 * leftovers, a fresh verified export of the base, the overlay bytes, then each declared setup step under the runner protocol
 * (attempt kind gate-red with `setup`, the node's resources locked, a persisted deadline, retire() before it counts; it runs
 * inside `gate red`, a heavy engine command claimed at the process boundary, engine-host-claim.mjs HEAVY_GATES). `depsFor(dir)`
 * gives the runner deps rooted at the tree (scrubbed environment). -> { ok: true, tree } | a refusal (the tree is already
 * removed). Never falls back to the work tree.
 */
export async function prepareRedTree(E, node, specs, commit, depsFor, subjects = []) {
  const root = E.ctx.repoRoot, S = E.S;
  const c = baseCandidate(root, S, S.pinned_exclusions);
  if (!c.candidate_id) return no('candidate_unavailable', [c.reason]);
  const o = redOverlay(root, S, node.id, specs, commit, c.paths ?? [], subjects);
  // G11: only a file the base simply does not have yet is "no comparison"; a missing prerequisite (no environment) is not
  if (!o.ok) return o.code === 'red_baseline_missing' ? { ...o, uncompared: true } : o;
  const env = S.config.redEnvironment;
  if (env === undefined) return no('red_baseline_missing', ['no declared RED environment (config.redEnvironment { setup }): RED on the approved base cannot be prepared, '
    + 'and the checkout\'s dependencies are never linked (an unchanged lockfile is no permission); RED is Blocked until the approved DAG declares it']);
  const busy = await reconcileRedRunners(S, { node: node.id, resources: node.resources, isGroupAlive: E.alive, platform: E.ctx.platform ?? process.platform });
  if (busy) { await E.commit(); const { state: _s, ...refusal } = busy; return refusal; }
  S.succession.red_trees = (S.succession.red_trees ?? []).filter(p => !removeRedTree(p)); // leftovers of an interrupted gate red
  const made = newRedTreeDir(E);
  if (!made.ok) { await E.commit(); return made; }
  const top = made.dir, dir = join(top, 'tree');
  S.succession.red_trees.push(top); // recorded BEFORE it exists: a kill never leaves an unrecorded export
  await E.commit();
  const fail = async (r) => { if (removeRedTree(top)) forgetRedTree(E.S, top); await E.commit(); return r; };
  const pin = { repo: realpathSync(root), common: realpathSync(io.commonGitDir(root)), home: join(top, 'home'), tmp: join(top, 'tmp') };
  try {
    mkdirSync(top, { mode: 0o700 });
    for (const d of [dir, pin.home, pin.tmp]) mkdirSync(d, { mode: 0o700 });
    exportBaseTree(root, commit, dir);
    const placed = [];
    for (const { path, from, bytes, digest: d } of o.overlay) { // the bytes candidateReader read: the only source of overlay bytes
      if (bytes === null) { placed.push({ path, from, digest: d }); continue; } // base-backed and unchanged: the export holds it
      mkdirSync(join(dir, posix.dirname(path)), { recursive: true });
      writeFileSync(join(dir, path), bytes);
      placed.push({ path, from, digest: d });
    }
    for (const path of o.absent ?? []) { // the candidate deleted this test input: RED runs without it; 'missing' binds the absence
      rmSync(join(dir, path), { recursive: true, force: true });
      placed.push({ path, from: path, absent: true, digest: 'missing' });
      // RED exports follow git: a directory exists only while it holds a tracked file. A directory the deletions leave EMPTY is
      // removed, walking up to the first non-empty one (never above the export root)
      for (let d = posix.dirname(path); d !== '.'; d = posix.dirname(d)) {
        try { if (readdirSync(join(dir, d)).length) break; rmdirSync(join(dir, d)); } catch { break; }
      }
    }
    placed.sort((a, b) => (a.path < b.path ? -1 : 1));
    const steps = [];
    for (const [i, s] of env.setup.entries()) {
      const r = await setupStep(E, node, s, i, depsFor(dir, pin));
      if (r.refusal) return fail(r.refusal);
      steps.push(r.step);
    }
    return { ok: true, tree: { dir, top, pin, commit, verified: true, overlay: placed, environment: { digest: environmentDigest(S), steps } } };
  } catch (e) { return fail(no(/^[a-z][a-z_]*$/.test(e.code ?? '') ? e.code : 'red_base_unavailable', [e.message])); } // an errno (EEXIST, ...) is never an engine code
}

async function setupStep(E, node, s, i, deps) {
  const S = E.S, timeoutMs = estimateMs(S.config.timeoutMs); // D10: the recorded estimate, never a limit
  const a = { attempt_id: 'att-' + randomUUID(), kind: 'gate-red', node: node.id, setup: i, status: 'intent', resources: [...node.resources], started_at: new Date().toISOString() };
  const held = node.resources.filter(r => S.locks[r] !== undefined);
  if (held.length) return { refusal: no('resource_locked', held.map(r => `${r} is held by ${S.locks[r]}`)) }; // never overwrite a holder
  S.attempts.push(a);
  for (const r of node.resources) S.locks[r] = a.attempt_id;
  await E.commit();
  let result;
  try {
    const launch = await deps.spawnRunner({ attempt_id: a.attempt_id, command: { cmd: s.cmd, args: s.args ?? [] } }); // D10: no time limit
    Object.assign(a, { pid: launch.pid, pgid: launch.pgid, leader_start: leaderStart(launch.pgid), status: 'running' });
    armAttempt(S, a, timeoutMs, E.ctx.deadlineClock);
    await E.commit();
    launch.release();
    result = await launch.done;
  } catch (e) { result = { exitCode: null, timedOut: false, error: e.message, quiescent: true }; }
  if (!(await retireRunner(S, a, E.alive, result, () => E.verifyBinding()))) { // D10: a passing step is never stalled on cleanup
    a.status = 'unknown';
    const reason = `cannot prove RED setup group ${a.pgid ?? a.pid} (${node.id} step ${i}) has exited; no RED recorded`;
    if (!S.judgments.some(j => j.code === 'quiescence_unknown' && j.node === node.id)) S.judgments.push(judgment('quiescence_unknown', node.id, reason));
    await E.commit();
    return { refusal: no('quiescence_unknown', [reason]) };
  }
  a.envelope = { exitCode: result.exitCode, timedOut: result.timedOut === true };
  await E.commit();
  const step = { step: i, cmd: s.cmd, args: [...(s.args ?? [])], attempt_id: a.attempt_id, exit_code: result.exitCode };
  if (result.exitCode !== 0 || result.timedOut) return { refusal: no('red_environment_failed', [`RED environment setup step ${i} (${s.cmd}) `
    + `${result.timedOut ? 'timed out' : `exited ${result.exitCode}`}${result.error ? `: ${result.error}` : ''}: RED on the approved base is not established`]) };
  return { step };
}

// ---------------------------------------------------------------------------
// Git preservation (expected-old update-ref) and the transition record

/** The HEAD commit of the checkout now (hardened), or null. */
export const headOid = (root) => { const r = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']); return r.status === 0 && SHA.test(r.stdout.trim()) ? r.stdout.trim() : null; };
/**
 * The predecessor head to retain when no `succeed --prepare` ran before the rebase: ORIG_HEAD when git left it naming the
 * rewritten tip (it descends from the head recorded at the last freeze, repair or generation and is no longer reachable from
 * HEAD: a rebase or reset moved past it), else the recorded head. -> { oid, source }.
 */
export function predecessorHead(root, recorded) {
  const orig = git(root, ['rev-parse', '--verify', '--quiet', 'ORIG_HEAD^{commit}']);
  const o = orig.status === 0 ? orig.stdout.trim() : null;
  if (o && SHA.test(o) && recorded && o !== recorded && git(root, ['merge-base', '--is-ancestor', recorded, o]).status === 0
    && git(root, ['merge-base', '--is-ancestor', o, 'HEAD']).status !== 0) return { oid: o, source: 'orig_head' };
  return { oid: recorded ?? null, source: recorded ? 'recorded' : 'none' };
}
/** The run-private ref that retains the predecessor of generation `g` (ticket and run digested: always a valid ref name). */
export const retainedRef = (S, g) => `refs/ship-ticket/succession/${digest(`${S.ticket}\0${S.run_id}`).slice(7, 23)}/pre-g${g}`;

/**
 * Retain `T.old_head` under `T.retained_ref` with an expected-old (create-only) update-ref. Idempotent: an existing ref that
 * already names the old head is the earlier attempt's. -> { preserved: true } | { preserved: false, reason } (nothing to retain:
 * no recorded head, or its objects are gone) | a refusal (retained_ref_conflict: the ref names another commit).
 */
function retain(root, T) {
  if (!T.old_head) return { preserved: false, reason: 'no predecessor head was recorded' };
  if (git(root, ['cat-file', '-e', `${T.old_head}^{commit}`]).status !== 0) return { preserved: false, reason: `the predecessor head ${T.old_head} is no longer in the object store` };
  const r = git(root, ['-c', `core.hooksPath=${devNull}`, '-c', 'core.fsync=reference', '-c', 'core.fsyncMethod=fsync', 'update-ref', '-m', `ship-ticket succession: retain the predecessor of generation ${T.g}`, T.retained_ref, T.old_head, '']);
  if (r.status === 0) return { preserved: true };
  const now = git(root, ['rev-parse', '--verify', '--quiet', T.retained_ref]);
  if (now.status === 0 && now.stdout.trim() === T.old_head) return { preserved: true };
  const lock = `${realpathSync(io.commonGitDir(root))}/${T.retained_ref}.lock`;
  if (existsSync(lock)) return no('retained_ref_locked', [`${lock} exists (an interrupted git update-ref): once no git process runs, remove it and run succeed again`]);
  return no('retained_ref_conflict', [`${T.retained_ref} exists and names ${now.stdout.trim() || '(unreadable)'}, not the predecessor ${T.old_head}: nothing is overwritten`]);
}

/** Where the transition stands: 'committed' (no pending transition), or 'prepared' (old authoritative; succeed resumes it). */
export const transitionPhase = (S) => (S.succession?.transition ? S.succession.transition.phase : 'committed');

// ---------------------------------------------------------------------------
// The successor generation

const KINDS = ['base', 'correction', 'mode'];
const INPUT_KEYS = { base: ['kind', 'reason'], correction: ['kind', 'reason', 'paths', 'candidate'], mode: ['kind', 'reason', 'paths', 'candidate'] }; // ASTF-137: the RCA is not an input: the generation reads the engine's recorded RCA remedy (engine-rca.mjs)

/** The live base the run would pin now (re-read from the remote, hardened) or a refusal. */
function nextPin(E) {
  try { return { ok: true, pin: pinBaseRecord(E.ctx.repoRoot, E.S.config).base }; }
  catch (e) { return no(e.code ?? 'base_unverified', [e.message]); }
}

/**
 * The transition the work tree asks for now, without writing: a moved merge base (kind base), else the change against the
 * recorded candidate manifest (correction, or mode when every change is a mode change). -> { ok, g, kind, ... } | refusal.
 */
function plan(E, kind) {
  const S = E.S, root = E.ctx.repoRoot, g = (S.succession?.g ?? 0) + 1, old_base = S.base.merge_base;
  const M = S.succession?.manifest ?? null;
  const p = nextPin(E);
  if (!p.ok) return p;
  if (p.pin.merge_base !== old_base) {
    if (kind && kind !== 'base') return no('succession_record_mismatch', [`the merge base moved (${old_base} -> ${p.pin.merge_base}): record kind base`]);
    const c = baseCandidate(root, { ...S, base: { ...S.base, merge_base: p.pin.merge_base } }, S.pinned_exclusions);
    if (!c.candidate_id) return no('candidate_unavailable', [c.reason]);
    const d = baseDelta(root, old_base, p.pin.merge_base);
    // the candidate's own change in the same window (a rebase conflict resolution, a chmod): recorded and scope-checked, never absorbed
    const now = M ? candidateManifest(root, [...new Set([...(c.paths ?? []), ...Object.keys(M.files)])]) : null;
    return { ok: true, g, kind: 'base', pin: p.pin, old_base, new_base: p.pin.merge_base, old_candidate: M?.candidate_id ?? authorizingReview(S)?.candidate_id ?? null,
      new_candidate: c.candidate_id, paths: c.paths ?? [], entries: d.entries, patch_digest: d.patch_digest, candidate_delta: M ? candidateDelta(M.files, now) : [], ...(now ? { manifest: now } : {}) };
  }
  if (kind === 'base') return no('succession_nothing_changed', [`merge-base(HEAD, ${S.base.remote}/${S.base.ref}) is still the pinned ${old_base}: `
    + 'rebase the ticket branch onto the new base first (an advanced remote alone never changes the run; run succeed --prepare true before the rebase to retain the pre-rebase head)']);
  if (!M) return no('succession_pre_review', ['a correction or mode generation follows a review freeze; before it, changed work is re-run (stale), as before']);
  const c = baseCandidate(root, S, S.pinned_exclusions);
  if (!c.candidate_id) return no('candidate_unavailable', [c.reason]);
  const now = candidateManifest(root, [...new Set([...(c.paths ?? []), ...Object.keys(M.files)])]);
  const delta = candidateDelta(M.files, now);
  if (!delta.length) return no('succession_nothing_changed', [`the work tree is the recorded candidate ${M.candidate_id}`]);
  const modeOnly = delta.every(d => d.change === 'mode');
  return { ok: true, g, kind: kind ?? (modeOnly ? 'mode' : 'correction'), modeOnly, old_base, new_base: old_base, old_candidate: M.candidate_id, new_candidate: c.candidate_id,
    paths: c.paths ?? [], entries: [], patch_digest: null, candidate_delta: delta, manifest: now };
}

/**
 * THE predicate of RED invalidation by a generation `t` on the successor `N` (X = its command context), used by `succeed` for
 * the invalidation and by the fingerprint re-record: a base generation invalidates every RED; any generation invalidates RED
 * whose recorded inputs changed (engine-attempts.mjs redChanges: spec bytes, overlaid inputs, base) or that lacks its base
 * binding (a kill between gateRed's commit and the post-assign), and RED of every node whose OWN writes (its test inputs, not
 * a dependent's implementation writes) overlap the candidate delta: a base-resident helper or fixture it reads in its base
 * version is a test input too. -> the invalidation cause, or null.
 */
function redInvalid(X, N, d, t) {
  const ev = N.gates.red?.[d];
  if (!ev) return null;
  if (t.kind === 'base') return { changed: [], moved: true };
  if (!ev.base_commit) return { changed: [], moved: true };
  const impl = transitiveDependents(N, d).flatMap(k => N.nodes[k].writes ?? []).map(w => canonPath(w) ?? w);
  const own = (N.nodes[d].writes ?? []).map(w => canonPath(w) ?? w); // unfiltered: the implementation exclusion is per changed path (below), as in redOverlay
  const touched = t.candidate_delta.map(x => x.path).filter(p => own.some(w => overlap(p, w)) && !impl.some(i => overlap(p, i)));
  const what = redChanges(X, ev);
  if (!what && !touched.length) return null;
  return { changed: [...new Set([...(what?.changed ?? []), ...touched])], moved: what?.moved ?? false };
}

/** Input validation that needs no state. */
function inputRefusal(input) {
  if (!isObj(input) || !KINDS.includes(input.kind)) return no('succession_record_missing', ['succeed needs a record { kind: base|correction|mode, reason, ... }: no record, no generation']);
  const extra = Object.keys(input).filter(k => !INPUT_KEYS[input.kind].includes(k));
  if (extra.length) return no('bad_input', [`unknown succession field(s) for kind ${input.kind}: ${extra.join(', ')}`]);
  if (!nonEmpty(input.reason)) return no('succession_record_missing', ['the record needs a non-empty reason']);
  if (input.kind !== 'base' && !(Array.isArray(input.paths) && input.paths.length && input.paths.every(nonEmpty)))
    return no('succession_record_missing', [`a ${input.kind} record declares the paths it changes (paths: [..])`]);
  return null;
}

/** Guards every succeed (plan, prepare and commit) shares. */
function entryRefusal(E) {
  const S = E.S;
  if (!successionOn(S)) return no('succession_off', ['this run does not set config.succession: a moved base or a post-freeze change follows the frozen route']);
  const unbound = E.verifyBinding();
  if (unbound.length) return no(unbound[0].code, unbound.map(j => j.reason));
  const live = S.attempts.filter(a => ['intent', 'launched', 'running', 'unknown'].includes(a.status)).map(a => a.attempt_id);
  if (live.length) return no('succession_busy', [`attempts still live: ${live.join(', ')}`]);
  const open = S.repairs.filter(r => ['pending', 'running'].includes(r.state)).map(r => r.id);
  if (open.length) return no('succession_busy', [`repairs still open: ${open.join(', ')}: finish the repair route first`]);
  return null;
}

/** Record the transition as prepared (old head, retained ref) and retain the old head. -> { T, kept } | refusal. */
async function prepare(E, head) {
  const S = E.S, root = E.ctx.repoRoot;
  let T = S.succession.transition;
  if (!T) {
    const g = S.succession.g + 1;
    T = { g, phase: 'prepared', old_head: head.oid, old_head_source: head.source, retained_ref: retainedRef(S, g), prepared_at_seq: S.seq };
    S.succession.transition = T;
    note(S, 'GENERATION_PREPARED', { g, old_head: T.old_head, retained_ref: T.retained_ref });
    await E.commit();
  }
  await io.boundary(E.ctx.hooks, 'succession-prepared', { g: T.g });
  const kept = retain(root, T);
  if (kept.ok === false) return kept;
  await io.boundary(E.ctx.hooks, 'succession-retained', { g: T.g });
  return { T, kept };
}

/**
 * Units whose evidence the successor `N` no longer binds (its base commit or fingerprints moved): each gets one
 * generation-authorized re-check and unit re-review (no ceiling spend, no storm count). Returns their names.
 */
function rebindUnits(E, N, g) {
  if (!hasUnits(N)) return [];
  const after = unitStates(N, E.ctx.repoRoot, {});
  const out = [];
  for (const [u, s] of Object.entries(after)) {
    const rec = N.unit_checks[u];
    if (s.state !== 'stale' || !rec.evidence) continue;
    // bound to the evidence this generation invalidates, consumed once for it; no storm credit for a unit already stale
    rec.generation = { g, evidence: rec.evidence.id, recheck: true, rereview: true, storm: !rec.stale };
    out.push(u);
  }
  return out;
}

/**
 * `run-engine.mjs succeed` (under the run lock), the ONE lifecycle owner of a transition.
 * - `mode: 'plan'`: the transition the work tree asks for now (kind, changed paths); nothing is written.
 * - `mode: 'prepare'`: record the transition and retain the CURRENT HEAD (call it before a rebase); no generation.
 * - otherwise: validate the record, prepare (or resume) the transition, build the successor on a clone and install it with ONE
 *   commit that also removes the transition record. `beforeCommit` (in-process tests only) runs on the clone just before it.
 */
export async function succeed(E, input, { mode = 'commit', beforeCommit } = {}) {
  const S = E.S;
  const bad = entryRefusal(E);
  if (bad) return bad;
  S.succession ??= { g: 0, generations: [], head: null };
  if (mode === 'prepare') {
    const p = await prepare(E, { oid: headOid(E.ctx.repoRoot), source: 'prepare' });
    if (p.ok === false) return p;
    return { ok: true, code: 'transition_prepared', judgment_point: false, transition: p.T, preserved: p.kept.preserved, ...(p.kept.reason ? { reason: p.kept.reason } : {}) };
  }
  if (mode === 'plan') {
    const t = plan(E, null);
    if (!t.ok) return t;
    return { ok: true, code: 'succession_plan', judgment_point: false, transition: { g: t.g, kind: t.kind, base_moved: t.kind === 'base', old_base: t.old_base, new_base: t.new_base,
      old_candidate: t.old_candidate, new_candidate: t.new_candidate, paths: t.candidate_delta.map(d => d.path), changes: t.candidate_delta.map(d => ({ path: d.path, change: d.change })),
      base_delta: t.entries.map(e => ({ path: e.path, status: e.status })), review_required: S.review_chain.some(r => r.kind === 'original'), phase: transitionPhase(S) } };
  }
  const refused = inputRefusal(input);
  if (refused) return refused;
  // ASTF-137 (BRD 12.8-12.10): a finding at its third occurrence needs its RCA, recorded (gate rca) and its remedy carried out, before ANY generation;
  // the generation copies that recorded RCA (digest-bound) and answers exactly the (finding, record) pairs it named
  const remedy = remedyForGeneration(S);
  if (remedy?.refusal) return no(remedy.refusal.code, remedy.refusal.reasons);
  const t = plan(E, input.kind);
  if (!t.ok) return t;
  // ASTF-203: a record that names the candidate it records (optional) is checked here, under the run lock: an edit since the caller planned is never recorded
  if (input.candidate !== undefined && input.candidate !== t.new_candidate) return no('succession_candidate_moved', [`the record is of ${input.candidate}; the work tree is ${t.new_candidate}`]);
  // (F) and mode: the declared paths are exactly the changed paths. Every kind (a base move included): the candidate's own
  // changes stay inside the approved scope (some node's writes)
  const changed = t.candidate_delta.map(d => d.path);
  if (t.kind !== 'base') {
    const declared = [...new Set(input.paths)].sort();
    if (declared.join('\0') !== changed.join('\0')) return no('succession_record_mismatch', [`the record declares ${declared.join(', ')}; the candidate changed ${changed.join(', ')}`]);
    if (input.kind === 'mode' && !t.modeOnly) return no('succession_record_mismatch', ['a mode record covers mode-only changes; content changed: use kind correction']);
    if (input.kind === 'correction' && t.modeOnly) return no('succession_record_mismatch', ['a mode-only change is recorded as kind mode']);
  }
  {
    const writes = Object.values(S.nodes).flatMap(n => [...(n.writes ?? []), ...(n.redSpecs ?? []).map(s => (isObj(s) ? s.file : s)).filter(nonEmpty)]);
    const exact = requiredArtifacts(S.risk_labels, S.ticket); // D-13: a ui run's own design-parity artifact, matched by EXACT path (never overlap/prefix); no node may write under .specs
    const outside = changed.filter(p => !exact.includes(p) && !writes.some(w => overlap(p, w)));
    if (outside.length) return no('succession_out_of_scope', [`changed path(s) outside every node's approved writes: ${outside.join(', ')}: out-of-scope drift is the owner's (unchanged route)`]);
  }
  // C2 (a): any original on the chain (a PASS, a FAIL, a repair or a pending confirmation included) means review evidence to renew
  const review_required = S.review_chain.some(r => r.kind === 'original');
  const rounds = unsuccessfulRounds(S); // telemetry only (rounds_before): a count of failed rounds never stops anything (BRD 12.8)
  if (remedy?.repair && remedy.repair.rca.result_candidate !== t.new_candidate) return no('rca_remedy_drift', [`the work tree is ${t.new_candidate}; the remedy ${remedy.repair.id} produced ${remedy.repair.rca.result_candidate}: the generation records exactly what the remedy did (revert the change made since)`]);

  // Prepared (or resumed) before anything is installed: the predecessor stays authoritative through every point below
  const prepared = await prepare(E, predecessorHead(E.ctx.repoRoot, S.succession.head ?? null));
  if (prepared.ok === false) return prepared;
  const { T, kept } = prepared;
  if (T.g !== t.g) return no('transition_corrupt', [`the prepared transition names generation ${T.g}; the next generation is ${t.g}`]);

  // Build the successor on a clone; E.S (and the state on disk) is untouched until the one commit below
  const X = { ...E, S: structuredClone(E.S) }, N = X.S;
  const redNodes = Object.keys(N.gates.red ?? {}).filter(d => N.gates.red[d]);
  // ONE predicate (engine-attempts.mjs redChanges, the one a drive uses): spec bytes, the overlaid test inputs RED executed, and
  // the base; evaluated against the successor (its base)
  X.baseCommit = t.new_base;
  const why = Object.fromEntries(redNodes.map(d => [d, redInvalid(X, N, d, t)]).filter(([, w]) => w));
  const invalidRed = Object.keys(why);
  for (const d of invalidRed) invalidateRed(X, d, why[d]);
  const addenda = t.kind === 'base' ? Object.keys(N.gates.red_addendum ?? {}) : [];
  for (const k of addenda) delete N.gates.red_addendum[k];
  const new_head = headOid(E.ctx.repoRoot);
  const gen = { g: t.g, kind: t.kind, reason: input.reason, at_seq: null,
    old: { candidate: t.old_candidate, base: t.old_base }, new: { candidate: t.new_candidate, base: t.new_base },
    delta: { base: t.entries, base_patch_digest: t.patch_digest, candidate: t.candidate_delta },
    invalidated: { red: invalidRed, red_addendum: addenda, local_proof: N.local_proof ? N.local_proof.seq ?? true : null, ship_ready: N.ship_ready ?? null,
      freeze: review_required ? N.freeze ?? null : null, units: [] },
    renewal_required: { red: invalidRed, red_addendum: addenda, local_proof: true, review: review_required, units: [] },
    renewed: { red: {}, red_addendum: {}, local_proof: null, review: null },
    review_required, rounds_before: rounds, ...(remedy?.repair ? { rca: { ...remedy.repair.rca, repair: remedy.repair.id }, rca_repair: remedy.repair.id, rca_answered: [...(remedy.repair.rca.answered ?? [])].sort() } : {}),
    git: { old_head: T.old_head, old_head_source: T.old_head_source, new_head, retained_ref: kept.preserved ? T.retained_ref : null, preserved: kept.preserved, ...(kept.reason ? { reason: kept.reason } : {}) } };
  N.local_proof = null;
  delete N.ship_ready;
  if (t.kind === 'base') N.base = { ...N.base, sha: t.pin.sha, merge_base: t.new_base, pinned_at_seq: (N.seq ?? 0) + 1 };
  if (review_required) N.freeze = null;
  if (t.kind !== 'base') for (const r of N.repairs) if (r.state === 'failed') { r.state = 'cancelled'; r.reason = `superseded by generation ${t.g}`; }
  // only what this generation authorizes is re-recorded (the recorded candidate delta and the base delta): any other change of
  // a done node's inputs or outputs stays post_freeze_drift, as on a run without succession
  const authorized = [...t.candidate_delta.map(d => d.path), ...t.entries.map(e => e.path)];
  for (const n of Object.values(N.nodes)) if (n.state === 'done' && n.fps) {
    // consistent with redInvalid: a delta in a RED node's own writes invalidated its RED above, so re-recording it absorbs nothing
    const keys = Object.keys(n.fps).filter(k => authorized.some(p => overlap(p, k)));
    if (keys.length) n.fps = { ...n.fps, ...io.fingerprints(E.ctx.repoRoot, keys) };
  }
  const units = rebindUnits(E, N, t.g);
  gen.invalidated.units = units;
  gen.renewal_required.units = units;
  N.succession.manifest = { candidate_id: t.new_candidate, files: t.manifest ?? candidateManifest(E.ctx.repoRoot, t.paths) };
  N.succession.head = new_head;
  delete N.succession.transition;
  note(N, 'GENERATION', { g: t.g, kind: t.kind, review_required });
  gen.at_seq = N.seq;
  N.succession.g = t.g;
  N.succession.generations.push(gen);
  N.outbox.push({ run_id: N.run_id, event: 'GENERATION', event_id: `generation-${N.run_id}-${t.g}`, g: t.g, kind: t.kind, old: gen.old, new: gen.new,
    review_required, timestamp: new Date().toISOString() });
  if (beforeCommit) await beforeCommit(N);
  await io.boundary(E.ctx.hooks, 'succession-commit', { g: t.g });
  E.S = N;
  await E.commit();
  return { ok: true, code: 'generation_recorded', judgment_point: false, generation: gen };
}

/** The current generation record, or null before the first. */
export const currentGeneration = (S) => (S.succession?.generations ?? []).at(-1) ?? null;

/**
 * Review authorization by the current generation (C2 (a)): a fresh ORIGINAL review that names `generation: g` is authorized
 * without a RETRY exactly once per generation that requires a review. -> null (no generation claim), { ok: true, g } or a
 * refusal. Never writes an authority event.
 */
export function generationReview(S, input, candidate) {
  if (input.generation === undefined) return null;
  if (!(Number.isInteger(input.generation) && input.generation > 0)) return no('bad_input', ['generation names a succession generation (a positive integer)']);
  const gen = currentGeneration(S);
  if (!gen || input.generation !== gen.g) return no('generation_mismatch', [`the review names generation ${input.generation}; the current generation is ${gen?.g ?? 'none'}`]);
  if (input.kind !== 'original') return no('generation_mismatch', ['a generation authorizes one fresh original review']);
  if (!gen.review_required) return no('generation_mismatch', [`generation ${gen.g} opened no review (there was none to renew)`]);
  if (candidate !== gen.new.candidate) return no('stale_candidate', [`the work tree is ${candidate}, generation ${gen.g} recorded ${gen.new.candidate}: `
    + 'a change made after succeed is recorded by succeed again (its scope check applies) before the generation review']);
  if (gen.renewed.review) return no('retry_unauthorized', [`generation ${gen.g} already authorized review ${gen.renewed.review}: a further original needs a RETRY`]);
  return { ok: true, g: gen.g };
}

/**
 * Ship-ready on a succession run: SHIP_READY only for a (candidate, base) whose RED, base-bound proof and review are recorded
 * for that base. RED of every live RED-bearing node must be recorded on the current base (red_renewal_pending); after a
 * review-opening generation the authorizing PASS must belong to the review line that generation opened: its fresh original,
 * then that line's repair and confirmation (review_generation_stale). -> null | refusal.
 */
export function successionShipRefusal(E) {
  const S = E.S;
  if (!successionOn(S)) return null;
  const base = S.base.merge_base, readers = new Map(); // one candidate listing per freshness pass
  const stale = Object.entries(S.nodes).filter(([, n]) => (n.redSpecs ?? []).length && n.state !== 'cancelled')
    .filter(([d]) => !uncompared(S, d)).filter(([d]) => !S.gates.red?.[d] || S.gates.red[d].base_commit !== base || (S.gates.red[d].base_tree && redChanges(E, S.gates.red[d], readers))).map(([d]) => d); // the recorded overlay revalidated through the one reader
  if (stale.length) return no('red_renewal_pending', [`RED of ${stale.join(', ')} is not recorded on the current base ${base} (gate red renews it on the approved base)`]);
  const gen = (S.succession?.generations ?? []).findLast(x => x.review_required);
  if (!gen) return null;
  const last = authorizingReview(S);
  const opened = S.review_chain.some(r => r.kind === 'original' && r.generation === gen.g);
  if (!(last && opened && (last.generation ?? 0) >= gen.g)) return no('review_generation_stale', [`the authorizing review ${last?.review_execution ?? '(none)'} predates `
    + `generation ${gen.g} (${gen.kind}): a fresh original review naming generation ${gen.g} is needed (primary and second opinion)`]);
  return null;
}

/** The recorded candidate manifest and head at a review freeze or repair (every freeze, any outcome). */
function recordCandidate(E, candidate, paths) {
  E.S.succession ??= { g: 0, generations: [], head: null };
  E.S.succession.manifest = { candidate_id: candidate, files: candidateManifest(E.ctx.repoRoot, paths) };
  E.S.succession.head = headOid(E.ctx.repoRoot);
}

/** Stamp an accepted review record with the current generation and record the reviewed candidate (called by the review gate). */
export function recordReviewed(E, record, candidate, paths) {
  if (!successionOn(E.S)) return;
  recordCandidate(E, candidate, paths);
  record.generation = E.S.succession.g;
}

/** After a review repair on a succession run: the repaired candidate is the recorded one (engine-attempts completeRepair). */
export function recordRepaired(E, candidate, paths) {
  if (successionOn(E.S)) recordCandidate(E, candidate, paths);
}

/** Record a renewed piece of evidence in the current generation (RED by node, proof, review). */
export function recordRenewal(S, what, key, id) {
  const gen = successionOn(S) ? currentGeneration(S) : null;
  if (!gen) return;
  if (what === 'local_proof' || what === 'review') gen.renewed[what] = id;
  else gen.renewed[what][key] = id;
}
