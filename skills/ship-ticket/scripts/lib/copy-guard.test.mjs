// ASTF-160: archive() copies run outputs with fs.cpSync and adds no path check of its own. That is safe only while Node
// itself refuses a destination equal to, inside, or symlink-aliased into the source BEFORE writing anything (the legacy
// shell runbook that recursed was removed in 675b60c). This pins that reliance: if a Node version stops refusing, this fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync, readdirSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpDir } from './test-tmp.test-helper.mjs';

const POSIX = process.platform !== 'win32';
const snapshot = (dir) => readdirSync(dir, { recursive: true }).sort();

test('cpSync refuses a copy into its source, a child, a deep descendant and a symlinked alias, writing nothing; an outside destination copies', (t) => {
  const root = tmpDir('copyguard-', t), src = join(root, 'src');
  mkdirSync(join(src, 'deep'), { recursive: true });
  writeFileSync(join(src, 'f.txt'), 'x');
  const dests = [src, join(src, 'child'), join(src, 'deep', 'x', 'y')];
  if (POSIX) { symlinkSync(src, join(root, 'alias')); dests.push(join(root, 'alias', 'n')); }
  const before = snapshot(root);
  for (const d of dests) assert.throws(() => cpSync(src, d, { recursive: true }), (e) => e.code === 'ERR_FS_CP_EINVAL', d);
  assert.deepEqual(snapshot(root), before, 'nothing was written by a refused copy');
  cpSync(src, join(root, 'sibling'), { recursive: true });
  assert.deepEqual(snapshot(join(root, 'sibling')), snapshot(src));
});
