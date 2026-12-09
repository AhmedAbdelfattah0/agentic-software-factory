#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { resolve, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scrubbedGitEnv } from './lib/git-env.mjs';

/** Print a candidate-id error and exit non-zero. */
function fail(message) {
  console.error(`candidate-id: ${message}`);
  process.exit(1);
}

/** Run git in `repo`; return stdout (Buffer when encoding is null) or fail with git's stderr. */
function git(repo, args, encoding = 'utf8') {
  const result = spawnSync('git', ['-C', repo, ...args], {
    env: scrubbedGitEnv(), // ASTF-192 (an underHardenedGit caller's replace-object and graft switches stay)
    encoding: encoding === null ? undefined : encoding,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const stderr = encoding === null
      ? result.stderr.toString('utf8')
      : result.stderr;
    fail(stderr.trim() || `git ${args.join(' ')} failed`);
  }
  return result.stdout;
}

/**
 * The work-tree bytes of `repoPath` when they ARE the stored blob and no filter, ident or working-tree-encoding attribute applies;
 * null otherwise. Line-ending conversion (core.autocrlf, the Git for Windows default) leaves an LF file stored as it is, while a
 * checkout would write CRLF: the stored bytes are still the reviewed ones.
 */
function storedAsIs(root, repoPath, oid) {
  let raw;
  try {
    if (!lstatSync(resolve(root, repoPath)).isFile()) return null;
    raw = readFileSync(resolve(root, repoPath));
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
  if (!raw.equals(git(root, ['cat-file', 'blob', oid], null))) return null;
  const attrs = git(root, ['check-attr', '-z', 'filter', 'ident', 'working-tree-encoding', '--', repoPath]).split('\0');
  const inactive = (name, value) => (value === 'unspecified' || value === 'unset')
    // check-attr prints a filter literally NAMED `unset` or `unspecified` like the state: a configured one is active
    && (name !== 'filter' || ['smudge', 'process'].every((key) => spawnSync('git', ['-C', root, 'config', '--get', `filter.${value}.${key}`], { env: scrubbedGitEnv() }).status === 1));
  return attrs.every((value, i) => i % 3 !== 2 || inactive(attrs[i - 1], value)) ? raw : null;
}

/** Parse --repo, --base and repeatable --exclude; --base is required. */
function parseArgs(argv) {
  let repo = process.cwd();
  let base;
  const excludes = new Set();
  let listEntries = false;
  let tree = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--repo') repo = argv[++index];
    else if (arg === '--base') base = argv[++index];
    else if (arg === '--exclude') excludes.add(argv[++index]);
    else if (arg === '--tree') tree = argv[++index]; // ASTF-159: measure a TREE object (what a checkout of it yields) instead of the work tree
    else if (arg === '--entries') listEntries = true; // additive, read-only: also list the entries the hash covers
    else fail(`unknown or incomplete argument: ${arg}`);
  }

  if (!base) fail('usage: candidate-id.mjs --repo <path> --base <ref> [--exclude <repo-relative-path>] [--entries] [--tree <oid>]');
  if ([repo, base, ...excludes].some((value) => value === undefined)) fail('an option is missing its value');
  return { repo: resolve(repo), base, excludes, listEntries, tree };
}

/** Split a NUL-delimited git output Buffer into non-empty Buffers. */
function splitNul(buffer) {
  const values = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue;
    if (index > start) values.push(buffer.subarray(start, index));
    start = index + 1;
  }
  if (start < buffer.length) values.push(buffer.subarray(start));
  return values;
}

/** Normalize `input` to a POSIX repo-relative path; "" means the repo root, ".." forms are returned unchanged. */
function toRepoPath(root, input) {
  const absolute = resolve(root, input);
  const rel = relative(root, absolute);
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..') return rel;
  return rel.split(sep).join('/');
}

const { repo, base, excludes: rawExcludes, listEntries, tree } = parseArgs(process.argv.slice(2));
const root = git(repo, ['rev-parse', '--show-toplevel']).trim();
const mergeBase = git(root, ['merge-base', 'HEAD', base]).trim();
const excludes = new Set([...rawExcludes].map((item) => {
  const repoPath = toRepoPath(root, item);
  // An empty exclude (`""`, `.`, `./`) names the repo root: it would exclude the whole candidate and hash nothing.
  if (!repoPath) fail(`--exclude ${JSON.stringify(item)} resolves to the repository root and would exclude the whole candidate`);
  return repoPath;
}));

/**
 * An exclude names an exact file or a directory (everything under it).
 * Empty excludes are rejected above, so this never matches the whole candidate.
 */
const isExcluded = (repoPath) => [...excludes].some((e) => repoPath === e || repoPath.startsWith(e.replace(/\/$/, '') + '/'));

const tracked = splitNul(git(root, tree
  ? ['diff-tree', '-r', '--name-only', '-z', '--no-renames', mergeBase, tree, '--']
  : ['diff', '--name-only', '-z', '--no-renames', mergeBase, '--'], null));
const untracked = tree ? [] : splitNul(git(root, [
  'ls-files', '--others', '--exclude-standard', '-z', '--',
], null));

const pathMap = new Map();
for (const pathBuffer of [...tracked, ...untracked]) {
  const repoPath = pathBuffer.toString('utf8');
  if (!isExcluded(repoPath)) pathMap.set(repoPath, pathBuffer);
}

const entries = [...pathMap.entries()]
  .sort((left, right) => Buffer.compare(left[1], right[1]));
const fileModeHonoured = spawnSync('git', ['-C', root, 'config', '--bool', 'core.fileMode'], { encoding: 'utf8', env: scrubbedGitEnv() }).stdout.trim() !== 'false';
const hash = createHash('sha256');
hash.update('ship-ticket-candidate-v1\0');

const paths = [];
const covered = []; // --entries only: what the hash below covered, entry by entry (the hash computation is unchanged)
for (const [repoPath, pathBuffer] of entries) {
  const absolute = resolve(root, repoPath);
  let kind = 'deleted';
  let mode = '0';
  let content = Buffer.from('tombstone');

  if (tree) {
    // ASTF-159: the content a checkout of the tree would write (smudge filters applied), so a clean filter that stores other
    // bytes than the work tree held is seen: the id equals the work tree's only when the stored object round-trips to it, or is
    // those bytes with nothing but line-ending conversion configured (storedAsIs)
    const line = git(root, ['ls-tree', '-z', tree, '--', repoPath], null);
    if (line.length) {
      const [meta] = line.toString('utf8').split('\t', 1);
      const [m, type, oid] = meta.split(' ');
      if (type === 'commit') { kind = 'submodule'; mode = '160000'; content = Buffer.from(oid); }
      else if (m === '120000') { kind = 'symlink'; mode = '120000'; content = git(root, ['cat-file', 'blob', oid], null); }
      else { kind = 'file'; mode = m === '100755' ? '100755' : '100644'; content = storedAsIs(root, repoPath, oid) ?? git(root, ['cat-file', '--filters', `--path=${repoPath}`, oid], null); }
    }
  } else try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      kind = 'symlink';
      mode = '120000';
      content = Buffer.from(readlinkSync(absolute));
    } else if (stat.isFile()) {
      kind = 'file';
      mode = (stat.mode & 0o111) === 0 ? '100644' : '100755';
      // core.fileMode=false (Windows, some mounts): Git ignores the file system's exec bit and keeps the recorded mode, so the id uses
      // the mode Git will record: the index's (`update-index --chmod` sets it there), else the merge base's, else 100644
      if (!fileModeHonoured) {
        const staged = git(root, ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', repoPath], null).toString('utf8').split(' ', 1)[0];
        const known = staged || git(root, ['ls-tree', '-z', mergeBase, '--', repoPath], null).toString('utf8').split(' ', 1)[0];
        mode = known === '100755' || known === '100644' ? known : '100644';
      }
      content = readFileSync(absolute);
    } else if (stat.isDirectory()) {
      const submoduleStatus = git(absolute, ['status', '--porcelain']);
      if (submoduleStatus.trim()) fail(`dirty submodule cannot be identified safely: ${repoPath}`);
      kind = 'submodule';
      mode = '160000';
      content = Buffer.from(git(absolute, ['rev-parse', 'HEAD']).trim());
    } else {
      fail(`unsupported filesystem entry: ${repoPath}`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  hash.update(pathBuffer);
  hash.update('\0');
  hash.update(kind);
  hash.update('\0');
  hash.update(mode);
  hash.update('\0');
  hash.update(String(content.length));
  hash.update('\0');
  hash.update(content);
  hash.update('\0');
  paths.push({ path: repoPath, kind, mode });
  if (listEntries) covered.push({ path: repoPath, kind, mode, size: content.length, sha256: createHash('sha256').update(content).digest('hex') });
}

console.log(JSON.stringify({
  version: 'ship-ticket-candidate-v1',
  merge_base: mergeBase,
  candidate_id: hash.digest('hex'),
  paths,
  ...(listEntries ? { entries: covered } : {}),
}, null, 2));
