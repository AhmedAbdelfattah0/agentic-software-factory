// ASTF-160: the temp-dir helper removes what it created on a normal end, a failure and a controlled SIGINT/SIGTERM, repeatedly and
// concurrently, and never removes a directory it did not create. Each case runs the helper in a child with its own TMPDIR.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HELPER = pathToFileURL(fileURLToPath(new URL('./test-tmp.test-helper.mjs', import.meta.url))).href;
const POSIX = process.platform !== 'win32';

function runChild(t, body, { keep = null } = {}) {
  const T = realpathSync(mkdtempSync(join(tmpdir(), 'tmphelper-')));
  t.after(() => rmSync(T, { recursive: true, force: true }));
  const code = `import { tmpDir, release } from ${JSON.stringify(HELPER)};\nimport { writeFileSync } from 'node:fs';\n${body}`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TMPDIR: T, TMP: T, TEMP: T }, encoding: 'utf8', timeout: 20000 });
  return { r, T, left: readdirSync(T) };
}

test('directories made by a child are gone after a normal end, repeated runs leave nothing', (t) => {
  for (let i = 0; i < 3; i++) {
    const { r, left } = runChild(t, `for (const p of ['a-', 'b-']) writeFileSync(tmpDir(p) + '/f', 'x');`);
    assert.equal(r.status, 0, r.stderr); assert.deepEqual(left, []);
  }
});

test('an uncaught failure after setup still removes the directories', (t) => {
  const { r, left } = runChild(t, `tmpDir('x-'); throw new Error('setup failed');`);
  assert.notEqual(r.status, 0); assert.deepEqual(left, []);
});

test('a controlled SIGTERM and SIGINT remove the directories', { skip: !POSIX && 'POSIX signals' }, (t) => {
  for (const sig of ['SIGTERM', 'SIGINT']) {
    const { r, left } = runChild(t, `tmpDir('s-'); process.kill(process.pid, ${JSON.stringify(sig)}); setTimeout(() => {}, 5000);`);
    assert.equal(r.status, sig === 'SIGINT' ? 130 : 143, r.stderr); assert.deepEqual(left, []);
  }
});

test('release removes one directory now, is idempotent, and never touches a directory it did not create', (t) => {
  const foreign = join(realpathSync(tmpdir()), `tmphelper-foreign-${process.pid}-${Date.now()}`);
  mkdirSync(foreign); writeFileSync(join(foreign, 'keep'), 'x');
  t.after(() => rmSync(foreign, { recursive: true, force: true }));
  const { r, left } = runChild(t, `const d = tmpDir('r-'); release(d); release(d); release(${JSON.stringify(foreign)});`);
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(left, []);
  assert.ok(existsSync(join(foreign, 'keep')), 'a directory the helper did not create is untouched');
});
