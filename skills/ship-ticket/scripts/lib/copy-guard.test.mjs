// ASTF-160: a copy or archive into itself or one of its descendants is refused before any write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readdirSync, realpathSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertDestOutsideSource } from './run-log-paths.mjs';

const POSIX = process.platform !== 'win32';
function scratch(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'copyguard-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, 'src');
  mkdirSync(join(src, 'deep', 'er'), { recursive: true });
  writeFileSync(join(src, 'f.txt'), 'x');
  return { root, src };
}
const refused = (src, dest) => assert.throws(() => assertDestOutsideSource(src, dest), (e) => e.code === 'copy_into_source');
const snapshot = (dir) => readdirSync(dir, { recursive: true }).sort();

test('destination equal to the source is refused, nothing is written', (t) => {
  const { src } = scratch(t); const before = snapshot(src);
  refused(src, src); refused(src, src + '/');
  assert.deepEqual(snapshot(src), before);
});
test('a direct child and a deep, not yet existing descendant are refused, nothing is created', (t) => {
  const { src } = scratch(t); const before = snapshot(src);
  refused(src, join(src, 'archive')); refused(src, join(src, 'deep', 'er', 'a', 'b', 'c'));
  assert.deepEqual(snapshot(src), before);
});
test('a symlinked alias of the source, and an alias of a descendant, is refused', { skip: !POSIX && 'needs symlinks' }, (t) => {
  const { root, src } = scratch(t);
  symlinkSync(src, join(root, 'alias'));
  symlinkSync(join(src, 'deep'), join(root, 'alias-deep'));
  refused(src, join(root, 'alias')); refused(src, join(root, 'alias', 'new'));
  refused(src, join(root, 'alias-deep', 'er', 'x'));
});
test('a sibling, an outside directory and a same-prefix sibling are accepted and then copy normally', (t) => {
  const { root, src } = scratch(t);
  mkdirSync(join(root, 'src-archive'));
  for (const dest of [join(root, 'sibling'), join(root, 'src-archive', 'x'), join(root, 'src2')]) {
    assert.doesNotThrow(() => assertDestOutsideSource(src, dest));
  }
  cpSync(src, join(root, 'sibling'), { recursive: true });
  assert.deepEqual(snapshot(join(root, 'sibling')), snapshot(src));
});
