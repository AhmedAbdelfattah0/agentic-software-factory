#!/usr/bin/env node
/**
 * ASTF-162 (BRD 3.3, 3.4): what project discovery found, kept for the next task. One JSON file per repository,
 * `<git-common-dir>/ai-skills/ship-ticket/project-facts.json`: shared by every work tree, never inside one.
 *
 * Each fact records the repository-relative paths it was read from and what they held then:
 *   a file       its blob id (the work tree's bytes, unfiltered);
 *   a directory  the names directly in it (tracked or not ignored), so an added or removed file is seen;
 *   nothing      `absent`, so a path that appears is seen.
 * `get` returns only the facts whose sources still hold that; the others are `stale`, without their value.
 * The cache is DATA: nothing in it is ever executed. It names no path of its own: the caller says what each fact cites.
 * No lock: a concurrent `put` can drop another's fact, which is then discovered again.
 *
 * Usage: project-facts.mjs get --repo <dir>
 *        project-facts.mjs put --repo <dir> --file <json: [{ id, value, sources: [path, ...] }]>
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
  if (st?.isFile()) return `file:${git(root, ['hash-object', '--no-filters', '--', path]).trim()}`;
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
      if (now !== was) changed.push({ path, why: now === 'absent' ? 'missing' : was === 'absent' ? 'appeared' : 'changed' });
    }
    if (changed.length || !sources.length) stale.push({ id, changed });
    else facts[id] = { value: f.value, sources: sources.map(([p]) => p) };
  }
  return { schema: FACTS_SCHEMA, file, facts, stale };
}

/** Adds or replaces the given facts, each bound to what its sources hold now. Every other fact is kept. */
export async function putFacts(repo, entries) {
  if (!Array.isArray(entries)) throw new Error('facts must be a JSON array of { id, value, sources }');
  const root = rootOf(repo), file = factsFile(repo), facts = new Map(Object.entries(load(file)));
  for (const e of entries) {
    if (!SAFE_ID.test(e?.id ?? '') || e.value === undefined) throw new Error('each fact needs a safe id and a value');
    if (!Array.isArray(e.sources) || !e.sources.length) throw new Error(`fact ${e.id} cites no source: it could never become stale`);
    facts.set(e.id, { value: e.value, sources: Object.fromEntries(e.sources.map(citedPath).map((p) => [p, stateOf(root, p)])) });
  }
  await writeStateAtomic(file, { schema: FACTS_SCHEMA, facts: Object.fromEntries(facts) });
  return { schema: FACTS_SCHEMA, file, stored: entries.map((e) => e.id) };
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) flags[rest[i].replace(/^--/, '')] = rest[i + 1];
  const keys = Object.keys(flags).sort().join(',');
  if (cmd === 'get' && keys === 'repo' && flags.repo) return getFacts(flags.repo);
  if (cmd === 'put' && keys === 'file,repo' && flags.repo && flags.file) return putFacts(flags.repo, JSON.parse(readFileSync(flags.file, 'utf8')));
  throw new Error('usage: project-facts.mjs get --repo <dir> | put --repo <dir> --file <facts.json>');
}

if (isEntrypoint(import.meta.url, { pinned: false })) {
  try { process.stdout.write(JSON.stringify(await main(process.argv.slice(2)), null, 2) + '\n'); }
  catch (error) { process.stderr.write(`project-facts: ${error.message}\n`); process.exitCode = 1; }
}
