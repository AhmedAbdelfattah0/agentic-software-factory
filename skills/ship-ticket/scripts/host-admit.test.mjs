/**
 * host-admit.mjs: the CLI over the host claim store. ASTF-129 (B06): no host admission. `run` claims before spawn, binds,
 * mirrors the exit code and releases; it holds (exit 75, nothing spawned) only for a structural reason (a conflicting
 * resource claim, a duplicate op id, an unprovable claimer). The advisory `--class` check is removed (usage error).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './host-admit.mjs';

const POSIX_GROUPS = process.platform === 'win32' ? 'POSIX process groups' : false;
const stores = [];
process.on('exit', () => { for (const d of stores) rmSync(d, { recursive: true, force: true }); });
const tmpStore = () => { const d = mkdtempSync(join(tmpdir(), 'host-admit-')); stores.push(d); return d; };
const go = (argv, deps) => run(argv, { platform: 'darwin', dir: tmpStore(), ...deps });
const writeMark = (f, extra = '') => ['--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(f)}, 'x');${extra}`];

test('`run` claims before spawn, releases after the group is gone, and mirrors the exit code', { skip: POSIX_GROUPS }, async () => {
  const dir = tmpStore(), mark = join(dir, 'ran.txt');
  const seen = [];
  const r = await go(['run', '--class', 'light', '--op-id', 'lint-1', '--resource', `${dir}:W`, '--', process.execPath, '-e',
    `require('node:fs').writeFileSync(${JSON.stringify(mark)}, String(require('node:fs').readdirSync(${JSON.stringify(join(dir, 'claims'))}).length)); process.exit(3)`],
  { dir, log: (l) => seen.push(l) });
  assert.equal(r.code, 3, 'the command exit code is mirrored');
  assert.equal(readFileSync(mark, 'utf8'), '1', 'the claim existed while the command ran');
  assert.deepEqual(readdirSync(join(dir, 'claims')).filter(f => f.endsWith('.json')), [], 'released after the group was gone');
  assert.ok(seen.some(l => l.admit === true && l.op_id === 'lint-1'), 'one admission line');
});

/** A command that writes `mine`, then waits (bounded, 20 s) for `theirs`: exit 0 only if both were live together, else 9. */
const handshake = (mine, theirs) => ['--', process.execPath, '-e', `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(mine)}, 'x');
  const end = Date.now() + 20000; const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(theirs)})) { clearInterval(t); process.exit(0); }
  if (Date.now() > end) process.exit(9); }, 20);`];

test('two concurrent heavy `run`s without a shared resource are live at the same time (no heavy-slot cap)', { skip: POSIX_GROUPS }, async () => {
  const dir = tmpStore(), [ma, mb] = [join(dir, 'a.ran'), join(dir, 'b.ran')];
  const [x, y] = await Promise.all([[ma, mb], [mb, ma]].map(([mine, theirs], i) =>
    go(['run', '--class', 'heavy', '--weight', '2', '--op-id', `suite-${i}`, ...handshake(mine, theirs)], { dir, log: () => {} })));
  assert.deepEqual([x.code, y.code], [0, 0], 'each command saw the other running (a serialized pair exits 9)');
});

test('two concurrent `run`s writing the same resource start exactly one; the other is held (75) and spawns nothing', { skip: POSIX_GROUPS }, async () => {
  const dir = tmpStore(), marks = [join(dir, 'a.ran'), join(dir, 'b.ran')], shared = join(dir, 'shared');
  const [x, y] = await Promise.all(marks.map((m, i) =>
    go(['run', '--class', 'heavy', '--op-id', `w-${i}`, '--resource', `${shared}:W`, ...writeMark(m, 'setTimeout(() => {}, 1500)')], { dir, log: () => {} })));
  assert.equal(marks.filter(f => existsSync(f)).length, 1, `exactly one writer started (codes ${x.code}, ${y.code})`);
  assert.deepEqual([x.code, y.code].sort((a, b) => a - b), [0, 75], 'a hold exits ADMISSION_HELD_EXIT (75), never 1');
  assert.equal([x, y].find(r => r.code === 75).line.reason, 'held_resource');
});

test('`run` on Linux needs no macOS sampler; Windows is refused (no process groups), never allowed without a claim', async () => {
  const dir = tmpStore();
  const win = await run(['run', '--class', 'heavy', '--', process.execPath, '-e', '0'], { platform: 'win32', dir, log: () => {} });
  assert.deepEqual([win.code, win.line.reason], [2, 'platform_unsupported']);
  assert.equal(existsSync(join(dir, 'claims')), false, 'nothing claimed');
  if (process.platform === 'linux') {
    const lin = await run(['run', '--class', 'heavy', '--', process.execPath, '-e', '0'], { platform: 'linux', dir, log: () => {} });
    assert.equal(lin.code, 0, JSON.stringify(lin.line));
  }
});

test('bad args exit 2 with usage; the removed advisory check names `run`', async () => {
  for (const a of [[], ['--class'], ['--class', 'x'], ['--class', 'heavy'], ['--class', 'heavy', '--running', '1'], ['run'], ['run', '--class', 'heavy'],
    ['run', '--weight', '2', '--', 'x'], ['run', '--class', 'light', '--weight', '2', '--', 'x'], ['run', '--bogus', '1', '--', 'x']]) {
    const r = await go(a, {});
    assert.equal(r.code, 2, JSON.stringify(a)); assert.equal(r.line.admit, false); assert.equal(r.line.reason, 'usage');
  }
  assert.match((await go(['--class', 'heavy'], {})).line.note, /removed.*host-admit\.mjs run/);
});

test('CLI: exactly one JSON line on stdout, usage error exits 2 (real process)', () => {
  const p = spawnSync(process.execPath, [fileURLToPath(new URL('./host-admit.mjs', import.meta.url)), '--class', 'heavy'], { encoding: 'utf8' });
  assert.equal(p.status, 2);
  const lines = p.stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 1); assert.equal(JSON.parse(lines[0]).reason, 'usage'); assert.ok(p.stdout.endsWith('\n'));
});
