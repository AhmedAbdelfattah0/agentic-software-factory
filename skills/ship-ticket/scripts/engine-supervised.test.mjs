/**
 * ASTF-152 (BRD 9.8, 21.1, 21.7; owner decision ASTF-183): while a supervisor manages a ticket's run, a state-changing engine
 * command not issued under its authority is refused with a typed `supervised_run` naming the holder; read-only commands stay
 * available; the supervisor's own commands (the wave id in the environment) run; an abandoned or finished wave releases the run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { supervisedRefusal, writeMarker, releaseMarker, markerPath, SUPERVISOR_ENV, STATE_CHANGING } from './engine-supervised.mjs';
import { legacyPaths } from './lib/run-placement.mjs';
import { childEnv } from './provider-env.mjs';
import { POSIX, fixture } from './engine-test-fixture.mjs';

const ENGINE = fileURLToPath(new URL('./run-engine.mjs', import.meta.url));
const WAVE = 'W-1';

test('pure: the refusal names the holder and releases with the wave (journal gone, ticket Blocked or SHIPPED); read-only commands and the supervisor itself pass', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  mkdirSync(join(repo, '.git', 'ai-skills', 'ship-ticket', 'runs', 'T-1'), { recursive: true });
  const P = { dir: join(repo, '.git', 'ai-skills', 'ship-ticket', 'runs', 'T-1'), state: join(repo, '.git', 'ai-skills', 'ship-ticket', 'runs', 'T-1', 'state.json'), placement: 'durable' };
  writeFileSync(P.state, '{}');
  const journal = join(dir, 'journal.json');
  const base = { repoRoot: repo, ticket: 'T-1', runId: 'run-1', env: {} };
  assert.equal(supervisedRefusal({ ...base, cmd: 'drive' }), null, 'no marker: nothing manages the run');
  writeFileSync(journal, JSON.stringify({ wave_id: WAVE, blocked: {}, ship_ready: {} }));
  writeMarker(P.dir, { ticket: 'T-1', runId: 'run-1', waveId: WAVE, journal });
  assert.ok(existsSync(markerPath(P.dir, 'T-1')));
  for (const cmd of STATE_CHANGING) {
    const r = supervisedRefusal({ ...base, cmd });
    assert.equal(r?.code, 'supervised_run', cmd);
    assert.deepEqual(r.holder, { wave_id: WAVE, journal }, `${cmd} names the authority holder`);
  }
  for (const cmd of ['status', 'runtime', 'preflight', 'reconcile']) assert.equal(supervisedRefusal({ ...base, cmd }), null, `${cmd} is read-only`);
  assert.equal(supervisedRefusal({ ...base, cmd: 'gate', env: { [SUPERVISOR_ENV]: WAVE } }), null, 'the supervisor\'s own command runs');
  assert.equal(supervisedRefusal({ ...base, cmd: 'gate', env: { [SUPERVISOR_ENV]: 'another-wave' } })?.code, 'supervised_run', 'another wave\'s id is not this run\'s authority');
  assert.equal(supervisedRefusal({ ...base, runId: 'run-2', cmd: 'gate' }), null, 'a later run of the ticket is not this marker\'s');
  writeFileSync(journal, JSON.stringify({ wave_id: WAVE, blocked: { 'T-1': { code: 'x' } }, ship_ready: {} }));
  assert.equal(supervisedRefusal({ ...base, cmd: 'gate' }), null, 'a Blocked ticket is released to the owner');
  writeFileSync(journal, JSON.stringify({ wave_id: WAVE, blocked: {}, ship_ready: { 'T-1': { shipped: true } } }));
  assert.equal(supervisedRefusal({ ...base, cmd: 'gate' }), null, 'a SHIPPED ticket is released');
  writeFileSync(journal, JSON.stringify({ wave_id: WAVE, blocked: {}, ship_ready: { 'T-1': { merge: 'needs-owner-authority' } } }));
  assert.equal(supervisedRefusal({ ...base, cmd: 'gate' }), null, 'any recorded delivery (here an automatic merge the owner must authorize) ends the supervisor\'s management, as it ends `run`');
  writeFileSync(journal, JSON.stringify({ wave_id: 'other', blocked: {}, ship_ready: {} }));
  assert.equal(supervisedRefusal({ ...base, cmd: 'gate' }), null, 'a journal of another wave does not manage this run');
  rmSync(journal);
  assert.equal(supervisedRefusal({ ...base, cmd: 'gate' }), null, 'an abandoned wave (journal removed) releases the run');
  writeFileSync(markerPath(P.dir, 'T-1'), '{broken');
  assert.match(supervisedRefusal({ ...base, cmd: 'gate' })?.reason ?? '', /unreadable: remove that one file/, 'a corrupt marker is refused by name, never ignored');
});

test('real engine: a hand-run gate, drive or mark of a supervised run is refused (typed, naming the holder), nothing changes; status and the supervisor\'s own command run', { skip: POSIX ? false : 'POSIX process groups' }, (t) => {
  const fx = fixture(t, { commit: true });
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  const journal = join(fx.root, 'journal.json');
  writeFileSync(journal, JSON.stringify({ wave_id: WAVE, blocked: {}, ship_ready: {} }));
  writeMarker(fx.placement().dir, { ticket: 'T-1', runId: 'run-1', waveId: WAVE, journal });
  const before = JSON.stringify(fx.readState());
  const gate = fx.gate('ship-ready', {});
  assert.equal(gate.status, 2, gate.stdout);
  assert.deepEqual([gate.out.ok, gate.out.code, gate.out.holder?.wave_id], [false, 'supervised_run', WAVE]);
  const prove = fx.gate('prove', {});
  assert.equal(prove.out?.code, 'supervised_run', 'a concurrent `gate prove` is refused too');
  // ASTF-128 residual: a hand-written `gate review` carries no launch record, so it could claim any reviewer model; on a supervised run
  // only the supervisor's collect op (whose input is stamped from the launch) can record a review at all
  const review = fx.gate('review', { review_execution: 'rx-1', kind: 'original', outcome: 'PASS', reviewer_identity: 'someone-else', findings: [] });
  assert.equal(review.out?.code, 'supervised_run', 'a hand-written review of a supervised run is refused before any of its content is read');
  const drive = fx.cli('drive');
  assert.notEqual(drive.status, 0);
  assert.match(drive.stderr, /supervised_run/);
  const mark = fx.cli('mark', { node: 'a', transition: 'done', reason: 'by hand' });
  assert.match(mark.stderr, /supervised_run/);
  assert.equal(JSON.stringify(fx.readState()), before, 'a refused command changed nothing');
  assert.equal(fx.cli('status').status, 0, 'read-only commands stay available');
  const own = spawnSync(process.execPath, [ENGINE, 'drive', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1'], { encoding: 'utf8', env: { ...fx.env, [SUPERVISOR_ENV]: WAVE } });
  assert.doesNotMatch(own.stderr + own.stdout, /supervised_run/, 'the supervisor\'s own command (its wave id in the environment) runs');
  assert.equal(own.status, 0, own.stdout + own.stderr);
});

test('no model inherits the supervisor\'s authority: the variable is stripped from every provider environment', () => {
  for (const billing of ['subscription', 'api']) for (const provider of ['claude', 'codex']) {
    const env = childEnv(provider, billing, { PATH: '/bin', [SUPERVISOR_ENV]: WAVE });
    assert.equal(env[SUPERVISOR_ENV], undefined, `${provider}/${billing}`);
    assert.equal(env.PATH, '/bin');
  }
});

test('one journal manages a run (a second journal conflicts), and a marker is found before the run has any state', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-mark-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  const run = join(repo, '.git', 'ai-skills', 'ship-ticket', 'runs', 'T-9');
  const j1 = join(dir, 'j1.json'), j2 = join(dir, 'j2.json');
  writeFileSync(j1, JSON.stringify({ wave_id: WAVE, blocked: {}, ship_ready: {} }));
  assert.equal(writeMarker(run, { ticket: 'T-9', runId: 'run-9', waveId: WAVE, journal: j1 }), null);
  assert.equal(writeMarker(run, { ticket: 'T-9', runId: 'run-9', waveId: WAVE, journal: j1 }), null, 'idempotent');
  assert.deepEqual(writeMarker(run, { ticket: 'T-9', runId: 'run-9', waveId: WAVE, journal: j2 }), { conflict: { wave_id: WAVE, journal: j1 } }, 'a second journal over the same run');
  assert.equal(writeMarker(run, { ticket: 'T-9', runId: 'run-10', waveId: WAVE, journal: j2 }), null, 'another run of the ticket is another marker');
  // no engine state exists yet (a hand `init` before the first tick finished): the durable placement's marker still refuses it
  const run2 = join(repo, '.git', 'ai-skills', 'ship-ticket', 'runs', 'T-8');
  writeMarker(run2, { ticket: 'T-8', runId: 'run-8', waveId: WAVE, journal: j1 });
  assert.equal(supervisedRefusal({ repoRoot: repo, ticket: 'T-8', runId: 'run-8', cmd: 'init', env: {} })?.code, 'supervised_run');
  // a legacy-placed run: the marker beside its state is found even when the durable placement holds nothing
  writeMarker(legacyPaths(repo, 'T-7').dir, { ticket: 'T-7', runId: 'run-7', waveId: WAVE, journal: j1 });
  assert.equal(supervisedRefusal({ repoRoot: repo, ticket: 'T-7', runId: 'run-7', cmd: 'gate', env: {} })?.code, 'supervised_run');
});

test('a corrupt marker is replaced by its own supervisor in one step (no recursion); releaseMarker removes only the marker of its own journal', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-mark2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = join(dir, 'runs', 'T-5');
  mkdirSync(run, { recursive: true });
  for (const bad of ['{broken', 'null', '[]']) {
    writeFileSync(markerPath(run, 'T-5'), bad);
    assert.equal(writeMarker(run, { ticket: 'T-5', runId: 'run-5', waveId: WAVE, journal: '/j/a.json' }), null, bad);
    assert.equal(JSON.parse(readFileSync(markerPath(run, 'T-5'), 'utf8')).journal, '/j/a.json');
  }
  releaseMarker(run, 'T-5', '/j/other.json');
  assert.ok(existsSync(markerPath(run, 'T-5')), 'another journal\'s marker is left alone');
  releaseMarker(run, 'T-5', '/j/a.json');
  assert.equal(existsSync(markerPath(run, 'T-5')), false);
  assert.deepEqual(readdirSync(run), [], 'no temporary file is left behind');
});
