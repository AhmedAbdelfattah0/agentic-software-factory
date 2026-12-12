/**
 * ASTF-213: `supervisor.mjs run` on a wave whose runs are pinned (ASTF-131) is handed to the pinned copy as one command,
 * exactly as tick and sweep are. Before, `run` added its own `newRun` flag, the tick took it for an injected dependency and
 * refused `handover_with_overrides`, so "run it again after an interruption" never worked from the installed copy.
 * A library caller that injects real dependencies is still refused (E4: the pinned copy runs without them).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { run } from './supervisor.mjs';
import { fixture } from './engine-test-fixture.mjs';
import { waitFor } from './test-wait.test-helper.mjs';

const SKIP = process.platform === 'win32' ? 'the pinned copy and the durable launcher are POSIX here' : false;
const CODEX_ROUTE = { id: 'codex-primary', provider: 'codex', model: 'gpt-5', role: 'primary' };

/** A pinned run (a CLI `init` pins it) named by a wave manifest on disk, with no injected dependency anywhere. */
function pinnedWave(t) {
  const cfg = { modelMap: { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } } };
  const fx = fixture(t, { commit: true, config: cfg });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'T-1 base']]) assert.equal(spawnSync('git', args, { cwd: fx.repo }).status, 0);
  const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).stdout.trim();
  const manifest = { schema: 'ship-ticket-wave-v2', wave_id: 'W-H', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [CODEX_ROUTE],
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch, deps: [], dep_mode: 'merged', resources: [] }] };
  const manifestPath = join(fx.root, 'W-H.wave.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return { fx, o: { manifestPath, stateDir: join(fx.root, 'journal') } };
}
const journalOps = (o) => { const f = join(o.stateDir, 'W-H', 'journal.json'); return existsSync(f) ? Object.keys(JSON.parse(readFileSync(f, 'utf8')).ops ?? {}) : []; };

test('ASTF-213: `run` on a pinned wave is handed to the pinned copy as the whole command, never refused as an override', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { fx, o } = pinnedWave(t);
  const pinnedUrl = fx.moduleUrl('supervisor.mjs');
  assert.notEqual(pinnedUrl, new URL('./supervisor.mjs', import.meta.url).href, 'precondition: the init pinned a copy other than this checkout');
  const r = await run(o); // no injected dependency: what the CLI passes
  assert.notEqual(r.out.code, 'handover_with_overrides', JSON.stringify(r.out));
  assert.notEqual(r.out.code, 'handover_failed', JSON.stringify(r.out));
  assert.equal(r.out.outcome, 'refused', JSON.stringify(r.out)); // the child's own JSON: this wave is not approved, which only the pinned copy can say
  const direct = await (await import(pinnedUrl)).run(o); // the same command run from the pinned copy itself
  assert.deepEqual(r, direct, 'the handed-over result is the pinned copy\'s own result, exit code included');
});

test('ASTF-213: `run` twice on a pinned wave gives the same result and adds no operation', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { o } = pinnedWave(t);
  const first = await run(o), opsAfterFirst = journalOps(o);
  const second = await run(o);
  assert.notEqual(second.out.code, 'handover_with_overrides', JSON.stringify(second.out));
  assert.deepEqual(second, first);
  assert.deepEqual(journalOps(o), opsAfterFirst, 'the second run duplicated nothing');
});

test('ASTF-213: a library call to `run` with a real injected dependency on a pinned wave is still refused (E4 runtime pinning)', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { o } = pinnedWave(t);
  const r = await run(o, { verifyWave: () => ({ ok: true, digest: 'sha256:' + '1'.repeat(64) }) });
  assert.equal(r.code, 2);
  assert.equal(r.out.outcome, 'refused');
  assert.equal(r.out.code, 'handover_with_overrides');
  assert.deepEqual(journalOps(o), [], 'nothing was written');
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('ASTF-213: stopping the installed CLI`s `run` (a signal to its PID only) stops the pinned copy it handed over to; it is never orphaned', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { fx, o } = pinnedWave(t);
  // stand-in for a long-lived pinned run: a preload that makes ONLY the pinned supervisor.mjs process stay alive and record its pid
  const pidFile = join(fx.root, 'pinned.pid'), preload = join(fx.root, 'preload.mjs');
  writeFileSync(preload, `import { writeFileSync } from 'node:fs';
if (/runtime.*supervisor\\.mjs$/.test(process.argv[1] ?? '')) { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000); process.stdout.on('error', () => {}); } // a broken pipe must not be what ends it\n`);
  const driver = `const { run } = await import(${JSON.stringify(new URL('./supervisor.mjs', import.meta.url).href)});
    const r = await run(${JSON.stringify(o)}); process.stdout.write(JSON.stringify(r)); process.exit(0);`;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', driver],
    { env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` }, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((res) => parent.once('close', (c, sg) => res([c, sg])));
  let child = null; // set once seen: the cleanup must not depend on the fixture directory still existing
  t.after(() => { try { parent.kill('SIGKILL'); } catch { /* gone */ } if (child) try { process.kill(child, 'SIGKILL'); } catch { /* gone */ } });
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 'the pinned child started', { ms: 30000 });
  child = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(alive(child) && child !== parent.pid, 'precondition: a separate, running pinned child');
  let printed = '';
  parent.stdout.on('data', (c) => { printed += c; });
  process.kill(parent.pid, 'SIGTERM'); // the parent ONLY
  await waitFor(() => !alive(child), 'the pinned child is gone', { ms: 30000 });
  await exited;
  assert.equal(alive(child), false);
  // the stop it forwarded is reported as such, never as a failed handover to an older copy
  const r = JSON.parse(printed);
  assert.deepEqual([r.out.outcome, r.out.signal, r.out.code], ['interrupted', 'SIGTERM', undefined], printed);
  assert.doesNotMatch(printed, /older than this command|handover_failed/);
});
