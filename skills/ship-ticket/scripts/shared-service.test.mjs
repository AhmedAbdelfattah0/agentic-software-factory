/**
 * ASTF-179 (BRD 8.4, 8.5, 8.6, 15.8; V-04): compatible tickets share one service instance, keep their data apart, wait for an
 * exclusive migration, and removing the service never takes it from a ticket still using it. Everything here is the existing
 * claim store (R readers share, W excludes), the owner/run Docker labels and the exact-label removal; the only new code is
 * cleanupSharedService, which takes the exclusive claim on the service before it removes it.
 *
 * Convention: one shared service `<key>` is a container labelled owner + run `svc-<key>`; a ticket using it holds R on
 * `docker:<key>`; its test data lives under its own namespace `db:<key>/<ticket>` (W, so a ticket never shares its own
 * namespace with a second runner); a migration holds W on `db:<key>` and each ticket's data work holds R on it.
 * Docker is an injected fake keyed on the exact labels; the store is a temp directory.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claim, releaseClaim, cleanupSharedService } from './host-claims.mjs';
import { cleanupOwned } from './docker-lifecycle.mjs';
import { run as hostAdmit, ADMISSION_HELD_EXIT } from './host-admit.mjs';
import { schedule } from './harness.mjs';
import { admittedCommand, leasePass, leaseNames } from './supervisor.mjs';

const SKIP = process.platform === 'win32' ? 'host claims are POSIX-only (known limit D4)' : false;
const HELPER = fileURLToPath(new URL('./host-claims.test-helper.mjs', import.meta.url));
const OWNER = 'proj', KEY = 'pg16';
const SVC = { id: 'aaaaaaaaaaaa', owner: OWNER, run: `svc-${KEY}` };
const OWN_A = { id: 'bbbbbbbbbbbb', owner: OWNER, run: 'run-a' }; // ticket A's own container

const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'shared-service-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
/** A fake docker answering ps/inspect/rm for a list of labelled containers; `calls` records every verb. */
function fakeDocker(containers) {
  const calls = [];
  const spawnFn = (_bin, args) => {
    calls.push(args);
    if (args[0] === 'ps') {
      const want = {};
      for (let i = 0; i < args.length; i++) if (args[i] === '--filter') { const m = /^label=ai-skills\.ship-ticket\.(owner|run)=(.+)$/.exec(args[i + 1]); if (m) want[m[1]] = m[2]; }
      return { status: 0, stdout: containers.filter(c => c.owner === want.owner && c.run === want.run).map(c => c.id).join('\n') };
    }
    if (args[0] === 'inspect') { const c = containers.find(x => x.id === args.at(-1)); return { status: 0, stdout: JSON.stringify({ 'ai-skills.ship-ticket.owner': c.owner, 'ai-skills.ship-ticket.run': c.run }) }; }
    if (args[0] === 'rm') { const i = containers.findIndex(x => x.id === args.at(-1)); if (i >= 0) containers.splice(i, 1); return { status: 0, stdout: args.at(-1) }; }
    return { status: 1, stdout: '' };
  };
  return { spawn: spawnFn, calls, removed: () => calls.filter(c => c[0] === 'rm').map(c => c.at(-1)) };
}
const use = (dir, opId, resources, extra = {}) => claim({ dir, opId, cls: 'light', resources, ...extra });
const R = (resource) => ({ resource, mode: 'R' }), W = (resource) => ({ resource, mode: 'W' });

test('two tickets share one service instance with isolated data; a second runner in one ticket namespace is held', { skip: SKIP }, async (t) => {
  const dir = tmp(t);
  const a = await use(dir, 'tkt-a', [R(`docker:${KEY}`), W(`db:${KEY}/tkt-a`)]);
  const b = await use(dir, 'tkt-b', [R(`docker:${KEY}`), W(`db:${KEY}/tkt-b`)]);
  assert.equal(a.admit, true, `${a.reasons}`);
  assert.equal(b.admit, true, `compatible tickets share the service: ${b.reasons}`);
  const again = await use(dir, 'tkt-a-second-runner', [W(`db:${KEY}/tkt-a`)]);
  assert.deepEqual([again.admit, again.reasons, again.conflicts], [false, ['held_resource'], ['tkt-a']], 'one ticket never shares its own data namespace with a second runner');
});

test('a migration is exclusive: it waits for the tickets using the database, and they wait for it', { skip: SKIP }, async (t) => {
  const dir = tmp(t);
  await use(dir, 'tkt-a', [R(`docker:${KEY}`), R(`db:${KEY}`)]);
  await use(dir, 'tkt-b', [R(`docker:${KEY}`), R(`db:${KEY}`)]);
  const mig = await use(dir, 'migrate', [W(`db:${KEY}`)]);
  assert.deepEqual([mig.admit, mig.conflicts.sort()], [false, ['tkt-a', 'tkt-b']], 'the migration waits for every reader');
  await releaseClaim({ dir, opId: 'tkt-a' }); await releaseClaim({ dir, opId: 'tkt-b' });
  const go = await use(dir, 'migrate', [W(`db:${KEY}`)]);
  assert.equal(go.admit, true, `released readers let the migration in: ${go.reasons}`);
  const late = await use(dir, 'tkt-c', [R(`docker:${KEY}`), R(`db:${KEY}`)]);
  assert.deepEqual([late.admit, late.conflicts], [false, ['migrate']], 'a ticket arriving during the migration waits, it is not run against a half-migrated schema');
  assert.equal((await use(dir, 'tkt-c-svc', [R(`docker:${KEY}`)])).admit, true, 'using only the service (not the schema) is unaffected');
});

test('V-04: releasing one ticket leaves the shared service running for the other; it goes only when the last user is done', { skip: SKIP }, async (t) => {
  const dir = tmp(t), fake = fakeDocker([{ ...SVC }, { ...OWN_A }]);
  await use(dir, 'tkt-a', [R(`docker:${KEY}`)]);
  await use(dir, 'tkt-b', [R(`docker:${KEY}`)]);
  await releaseClaim({ dir, opId: 'tkt-a' });
  const kept = await cleanupSharedService({ dir, owner: OWNER, key: KEY, dryRun: false, spawn: fake.spawn });
  assert.deepEqual([kept.kept, kept.removed, kept.held_by], [true, 0, ['tkt-b']], 'ticket B still uses it: nothing is removed, B is named');
  assert.deepEqual(fake.removed(), []);
  await releaseClaim({ dir, opId: 'tkt-b' });
  const gone = await cleanupSharedService({ dir, owner: OWNER, key: KEY, dryRun: false, spawn: fake.spawn });
  assert.deepEqual([gone.kept, gone.removed], [false, 1]);
  assert.deepEqual(fake.removed(), [SVC.id], 'only the service container, by its exact labels; ticket A\'s own container is untouched');
  assert.deepEqual(readdirSync(join(dir, 'claims')), [], 'the cleanup claim is released: no claim outlives it');
});

test('a ticket\'s own cleanup never reaches the shared service, and the plain cleanup refuses a shared service run', () => {
  const fake = fakeDocker([{ ...SVC }, { ...OWN_A }]);
  const r = cleanupOwned(OWNER, 'run-a', { dryRun: false, spawn: fake.spawn });
  assert.equal(r.removed, 1);
  assert.deepEqual(fake.removed(), [OWN_A.id], 'exact owner+run labels: the shared service is not matched');
  assert.throws(() => cleanupOwned(OWNER, `svc-${KEY}`, { dryRun: false, spawn: fake.spawn }), /shared service/);
  assert.deepEqual(fake.removed(), [OWN_A.id], 'the refusal removed nothing');
});

test('restart safety: a live user holds the service; once its process is dead the claim is reclaimed on proof and the service goes', { skip: SKIP }, async (t) => {
  const dir = tmp(t), fake = fakeDocker([{ ...SVC }]);
  const { NODE_TEST_CONTEXT: _n, ...env } = process.env;
  const out = join(dir, 'user.out.json');
  const p = spawn(process.execPath, [HELPER, JSON.stringify({ mode: 'claim-then-hang', dir, out, opId: 'tkt-user', cls: 'light', resources: [R(`docker:${KEY}`)] })], { stdio: 'ignore', env });
  t.after(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } });
  const exited = new Promise(r => p.on('exit', r));
  for (const end = Date.now() + 15000; !existsSync(out) && Date.now() < end;) await new Promise(r => setTimeout(r, 20));
  assert.ok(existsSync(out), 'the user process holds its claim');
  const live = await cleanupSharedService({ dir, owner: OWNER, key: KEY, dryRun: false, spawn: fake.spawn });
  assert.deepEqual([live.kept, live.held_by], [true, ['tkt-user']], 'a live user keeps the service');
  p.kill('SIGKILL'); await exited;
  const after = await cleanupSharedService({ dir, owner: OWNER, key: KEY, dryRun: false, spawn: fake.spawn });
  assert.deepEqual([after.kept, after.removed], [false, 1], 'the dead user\'s claim was reclaimed (claimer proven dead, never bound), then the service removed');
  assert.deepEqual(fake.removed(), [SVC.id]);
});

test('fail closed: an unreadable claim record keeps the service; an unsafe key is refused before anything runs', { skip: SKIP }, async (t) => {
  const dir = tmp(t), fake = fakeDocker([{ ...SVC }]);
  mkdirSync(join(dir, 'claims'), { recursive: true });
  writeFileSync(join(dir, 'claims', 'mystery.json'), '{not json');
  const r = await cleanupSharedService({ dir, owner: OWNER, key: KEY, dryRun: false, spawn: fake.spawn });
  assert.deepEqual([r.kept, r.removed, r.held_by], [true, 0, ['mystery']], 'a holder that cannot be read is charged, never assumed gone');
  assert.deepEqual(fake.removed(), []);
  await assert.rejects(cleanupSharedService({ dir, owner: OWNER, key: '../x', dryRun: false, spawn: fake.spawn }), /host_claim_invalid/);
  await assert.rejects(cleanupSharedService({ dir, owner: OWNER, key: 'k'.repeat(81), dryRun: false, spawn: fake.spawn }), /host_claim_invalid/, 'a key whose start lock would pass the 100-character opaque name is refused');
});

test('host-admit service-cleanup: dry run lists, a held service exits 75 with the users named, a free one is removed with --apply', { skip: SKIP }, async (t) => {
  const dir = tmp(t), fake = fakeDocker([{ ...SVC }]);
  await use(dir, 'tkt-a', [R(`docker:${KEY}`)]);
  const held = await hostAdmit(['service-cleanup', OWNER, KEY, '--apply'], { dir, docker: fake.spawn });
  assert.equal(held.code, ADMISSION_HELD_EXIT);
  assert.deepEqual(held.line.held_by, ['tkt-a']);
  await releaseClaim({ dir, opId: 'tkt-a' });
  const dry = await hostAdmit(['service-cleanup', OWNER, KEY], { dir, docker: fake.spawn });
  assert.deepEqual([dry.code, dry.line.dry_run, dry.line.containers, dry.line.removed], [0, true, [SVC.id], 0]);
  const done = await hostAdmit(['service-cleanup', OWNER, KEY, '--apply'], { dir, docker: fake.spawn });
  assert.deepEqual([done.code, done.line.removed], [0, 1]);
});

test('the launch path claims a declared `:R` resource shared and every other one exclusive; the scheduler lets readers run together', () => {
  const args = admittedCommand(['node', 'x'], [`docker:${KEY}:R`, 'db:mig']).args;
  assert.deepEqual(args.filter((a, i) => args[i - 1] === '--resource'), [`docker:${KEY}:R`, 'db:mig:W']);
  const node = (id, resources) => ({ id, resources });
  const waves = (nodes) => schedule({ phase: 'PROVE', nodes, maxConcurrency: 4 }).waves.map(w => w.nodes.map(n => n.id));
  assert.deepEqual(waves([node('a', [`docker:${KEY}:R`]), node('b', [`docker:${KEY}:R`])]), [['a', 'b']], 'two readers of one service run together');
  assert.deepEqual(waves([node('a', [`docker:${KEY}:R`]), node('b', [`docker:${KEY}`])]), [['a'], ['b']], 'a reader and the writer that starts or migrates it do not');
});

test('through the real launch command: two tickets run against one service together, a migration waits, an unrelated ticket is unaffected', { skip: SKIP }, async (t) => {
  const dir = tmp(t), gate = join(dir, 'go');
  const sleeper = `const f=require('fs');const t=Date.now();const w=()=>f.existsSync(${JSON.stringify(gate)})||Date.now()-t>20000?0:setTimeout(w,10);w()`;
  const launch = (resources) => hostAdmit(['run', '--class', 'light', ...resources.flatMap(r => ['--resource', r]), '--', process.execPath, '-e', sleeper], { dir, log: () => {}, stdio: ['pipe', 'ignore', 'ignore'] });
  const a = launch([`docker:${KEY}:R`]), b = launch([`docker:${KEY}:R`, `db:${KEY}/b:W`]);
  for (const end = Date.now() + 15000; (existsSync(join(dir, 'claims')) ? readdirSync(join(dir, 'claims')).length : 0) < 2 && Date.now() < end;) await new Promise(r => setTimeout(r, 20));
  const mig = await hostAdmit(['run', '--class', 'light', '--resource', `docker:${KEY}:W`, '--', process.execPath, '-e', ''], { dir, log: () => {}, stdio: ['pipe', 'ignore', 'ignore'] });
  assert.equal(mig.code, ADMISSION_HELD_EXIT, 'the starter/migrator (W) is held while two readers run');
  assert.deepEqual(mig.line.conflicts.length, 2);
  const other = await hostAdmit(['run', '--class', 'light', '--resource', 'docker:other:W', '--', process.execPath, '-e', ''], { dir, log: () => {}, stdio: ['pipe', 'ignore', 'ignore'] });
  assert.equal(other.code, 0, 'a ticket on another service is unaffected');
  writeFileSync(gate, '');
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual([ra.code, rb.code], [0, 0], 'both readers were admitted and ran');
});

test('the supervisor holds the ticket\'s read lease between its commands: a peer\'s service cleanup waits until the ticket is cleaned up', { skip: SKIP }, async (t) => {
  const dir = tmp(t), fake = fakeDocker([{ ...SVC }]);
  const J = { doc: { ship_ready: {}, ops: {} } };
  const manifest = { tickets: [{ key: 'T1', run_id: 'r1', resources: [`docker:${KEY}:R`, 'db:mig', `docker:solo:R`, 'docker:solo'] }] };
  assert.deepEqual(leaseNames(manifest.tickets[0]), [`docker:${KEY}`], 'a name the ticket also holds exclusive is not leased (it would block the ticket itself)');
  const deps = { lease: { acquire: (opId, resource) => claim({ dir, opId, cls: 'light', weight: 0, resources: [{ resource, mode: 'R' }] }), release: (opId) => releaseClaim({ dir, opId }) } };
  await leasePass(J, manifest, deps);
  assert.equal(existsSync(join(dir, 'claims')) ? readdirSync(join(dir, 'claims')).length : 0, 0, 'a ticket with no work under way (a waiting dependent) holds no lease');
  J.doc.ops.sync = { ticket: 'T1', argv: ['git', 'fetch'] };
  await leasePass(J, manifest, deps);
  assert.equal(existsSync(join(dir, 'claims')) ? readdirSync(join(dir, 'claims')).length : 0, 0, 'a base sync of a waiting dependent is not work under way');
  J.doc.ops.o1 = { ticket: 'T1', argv: [process.execPath, '/x/run-engine.mjs', 'drive', '--repo', '/w', '--ticket', 'T1'] };
  await leasePass(J, manifest, deps);
  await leasePass(J, manifest, deps); // a second tick does not take it twice
  assert.equal(readdirSync(join(dir, 'claims')).length, 1);
  // no command of T1 runs now (between two commands), yet a peer's teardown finds the service in use
  const held = await cleanupSharedService({ dir, owner: OWNER, key: KEY, dryRun: false, spawn: fake.spawn });
  assert.deepEqual([held.kept, held.removed], [true, 0]);
  assert.equal(held.held_by.length, 1);
  let answer = { released: false, reason: 'record_changed' };
  const flaky = { lease: { acquire: deps.lease.acquire, release: async (id) => (answer.released ? deps.lease.release(id) : answer) } };
  J.doc.handed_off = { T1: { at_seq: 1 } };
  await leasePass(J, manifest, flaky);
  assert.equal(readdirSync(join(dir, 'claims')).length, 1, 'a release the store refused leaves the claim, and it is retried');
  answer = { released: true };
  await leasePass(J, manifest, flaky);
  assert.deepEqual(readdirSync(join(dir, 'claims')), [], 'a hand-off alone releases the lease');
  J.doc.ship_ready.T1 = { shipped: false };
  await leasePass(J, manifest, deps);
  assert.deepEqual(readdirSync(join(dir, 'claims')), [], 'released once SHIP_READY is recorded, so the last ticket\'s own teardown is not held by its own lease');
  const gone = await cleanupSharedService({ dir, owner: OWNER, key: KEY, dryRun: false, spawn: fake.spawn });
  assert.deepEqual([gone.kept, gone.removed], [false, 1]);
});

test('SHIP_READY alone releases the lease', { skip: SKIP }, async (t) => {
  const dir = tmp(t);
  const J = { doc: { ship_ready: {}, ops: { o: { ticket: 'T2', argv: [process.execPath, '/x/run-engine.mjs', 'gate', 'prove', '--repo', '/w', '--ticket', 'T2'] } } } };
  const manifest = { tickets: [{ key: 'T2', run_id: 'r2', resources: [`docker:${KEY}:R`] }] };
  const deps = { lease: { acquire: (opId, resource) => claim({ dir, opId, cls: 'light', weight: 0, resources: [{ resource, mode: 'R' }] }), release: (opId) => releaseClaim({ dir, opId }) } };
  await leasePass(J, manifest, deps);
  assert.equal(readdirSync(join(dir, 'claims')).length, 1);
  J.doc.ship_ready.T2 = { shipped: false };
  await leasePass(J, manifest, deps);
  assert.deepEqual(readdirSync(join(dir, 'claims')), []);
});
