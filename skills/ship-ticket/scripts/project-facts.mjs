#!/usr/bin/env node
/**
 * ASTF-162 (BRD 3.3, 3.4): what project discovery found, kept for the next task. One JSON file per repository,
 * `<git-common-dir>/ai-skills/ship-ticket/project-facts.json`: shared by every work tree, never inside one.
 *
 * Each fact records the repository-relative paths it was read from and what they held when it was read (`capture`,
 * read-only, taken before reading them; `put` does not store a fact whose paths changed since):
 *   a file       a digest of its bytes with CRLF read as LF (the same content in a work tree checked out with either);
 *   a directory  the names directly in it (tracked or not ignored), so an added or removed file is seen;
 *   nothing      `absent`, so a path that appears is seen.
 * `get` returns only the facts whose sources still hold that; the others are `stale`, without their value.
 * The cache is DATA: nothing in it is ever executed. It names no path of its own: the caller says what each fact cites.
 * No lock: a concurrent `put` can drop another's fact, which is then discovered again.
 *
 * Usage: project-facts.mjs get --repo <dir>
 *        project-facts.mjs capture --repo <dir> --path <p> [--path <p> ...]
 *        project-facts.mjs put --repo <dir> --file <json: [{ id, value, sources: <what capture returned> }]>
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { commonLogDir } from './lib/run-log-paths.mjs';
import { writeStateAtomic } from './lib/durable-io.mjs';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { isEntrypoint } from './harness.mjs';

export const FACTS_SCHEMA = 'ship-ticket-project-facts-v1';
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The Factory's own artifacts at the root: writing a plan never makes a fact stale. */
const OWN_ROOTS = new Set(['.specs', '.spec']);

function git(root, args) {
  const r = spawnSync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', env: scrubbedGitEnv(), timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || r.error) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}

/** A cited path, normalized: repository-relative, inside the work tree, never under `.git`. `.` is the root. */
function citedPath(p) {
  const n = typeof p === 'string' && p !== '' && !p.includes('\\') && !p.includes('\0') ? posix.normalize(p).replace(/\/$/, '') : null;
  if (n === null || posix.isAbsolute(n) || /^[A-Za-z]:/.test(n) || n.split('/').some((s) => s === '..' || s.toLowerCase() === '.git')) throw new Error(`source ${JSON.stringify(p)} must be a path inside the repository`);
  return n;
}

/** What `path` holds now: `absent`, `file:<blob>` or `dir:<digest of the names in it>`. A symbolic link is refused: cite its target. */
function stateOf(root, path) {
  const parts = path === '.' ? [] : path.split('/');
  let st = null;
  for (let i = 0; i < parts.length; i++) {
    try { st = lstatSync(join(root, ...parts.slice(0, i + 1))); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return 'absent'; throw e; }
    if (st.isSymbolicLink()) throw new Error(`source ${path} goes through a symbolic link: cite the target`);
  }
  // CRLF as LF, in this process: `core.autocrlf` checks the same commit out either way, and no configured filter is ever run
  if (st?.isFile()) return `file:${createHash('sha256').update(readFileSync(join(root, path)).toString('latin1').replaceAll('\r\n', '\n'), 'latin1').digest('hex')}`;
  if (st && !st.isDirectory()) throw new Error(`source ${path} is neither a file nor a directory`);
  const prefix = path === '.' ? '' : `${path}/`;
  const names = new Set();
  for (const f of git(root, ['--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', path]).split('\0')) {
    const name = f.slice(prefix.length).split('/')[0];
    if (!name || (path === '.' && OWN_ROOTS.has(name))) continue;
    try { lstatSync(join(root, prefix + name)); names.add(name); } catch { /* tracked and deleted: not there */ }
  }
  return `dir:${createHash('sha256').update([...names].sort().join('\0')).digest('hex')}`;
}

const rootOf = (repo) => git(repo, ['rev-parse', '--show-toplevel']).trim();
export const factsFile = (repo) => join(commonLogDir(repo), 'project-facts.json');

/** The stored facts; a missing, damaged or other-version cache is empty (discover again). */
function load(file) {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (doc?.schema === FACTS_SCHEMA && doc.facts && typeof doc.facts === 'object') return doc.facts;
  } catch { /* rediscovered */ }
  return {};
}

/** -> { schema, file, facts: { id: { value, sources: [path] } }, stale: [{ id, changed: [{ path, why }] }] } */
export function getFacts(repo) {
  const root = rootOf(repo), file = factsFile(repo), facts = {}, stale = [];
  for (const [id, f] of Object.entries(load(file))) {
    const changed = [];
    const sources = Object.entries(f?.sources ?? {});
    for (const [path, was] of sources) {
      let now = null;
      try { now = stateOf(root, citedPath(path)); } catch { /* unreadable now: stale */ }
      if (now !== was) changed.push({ path, why: why(was, now) });
    }
    if (changed.length || !sources.length) stale.push({ id, changed });
    else facts[id] = { value: f.value, sources: sources.map(([p]) => p) };
  }
  return { schema: FACTS_SCHEMA, file, facts, stale };
}

/** What each path holds now, to be handed back to `put` with the value read from it. Reads only. */
export function captureSources(repo, paths) {
  const root = rootOf(repo);
  return { schema: FACTS_SCHEMA, sources: Object.fromEntries(paths.map(citedPath).map((p) => [p, stateOf(root, p)])) };
}

const why = (was, now) => (now === 'absent' ? 'missing' : was === 'absent' ? 'appeared' : 'changed');

/**
 * Adds or replaces the given facts, each bound to the states captured before its value was read. A fact whose sources no
 * longer hold them is not stored (`changed`: capture and read again). Every other fact is kept.
 */
export async function putFacts(repo, entries) {
  if (!Array.isArray(entries)) throw new Error('facts must be a JSON array of { id, value, sources }');
  const root = rootOf(repo), file = factsFile(repo), facts = new Map(Object.entries(load(file))), stored = [], changed = [];
  for (const e of entries) {
    if (!SAFE_ID.test(e?.id ?? '') || e.value === undefined) throw new Error('each fact needs a safe id and a value');
    const sources = e.sources && typeof e.sources === 'object' && !Array.isArray(e.sources) ? Object.entries(e.sources) : null;
    if (!sources) throw new Error(`fact ${e.id}: sources is the object \`capture\` returned, path to state`);
    if (!sources.length) throw new Error(`fact ${e.id} cites no source: it could never become stale`);
    const moved = sources.flatMap(([p, was]) => {
      const path = citedPath(p); // an unsafe path is refused outright
      let now = null;
      try { now = stateOf(root, path); } catch { /* became unreadable since the capture (a symlink): changed */ }
      return now === was ? [] : [{ path: p, why: why(was, now) }];
    });
    if (moved.length) { changed.push({ id: e.id, changed: moved }); continue; }
    facts.set(e.id, { value: e.value, sources: Object.fromEntries(sources.map(([p, was]) => [citedPath(p), was])) });
    stored.push(e.id);
  }
  if (stored.length) await writeStateAtomic(file, { schema: FACTS_SCHEMA, facts: Object.fromEntries(facts) });
  return { schema: FACTS_SCHEMA, file, stored, changed };
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) (flags[rest[i].replace(/^--/, '')] ??= []).push(rest[i + 1]);
  const keys = Object.keys(flags).sort().join(',');
  const one = (k) => flags[k]?.length === 1 && flags[k][0];
  if (cmd === 'get' && keys === 'repo' && one('repo')) return getFacts(one('repo'));
  if (cmd === 'capture' && keys === 'path,repo' && one('repo') && flags.path.every(Boolean)) return captureSources(one('repo'), flags.path);
  if (cmd === 'put' && keys === 'file,repo' && one('repo') && one('file')) return putFacts(one('repo'), JSON.parse(readFileSync(one('file'), 'utf8')));
  throw new Error('usage: project-facts.mjs get --repo <dir> | capture --repo <dir> --path <p>... | put --repo <dir> --file <facts.json>');
}

if (isEntrypoint(import.meta.url, { pinned: false })) {
  try { process.stdout.write(JSON.stringify(await main(process.argv.slice(2)), null, 2) + '\n'); }
  catch (error) { process.stderr.write(`project-facts: ${error.message}\n`); process.exitCode = 1; }
}
