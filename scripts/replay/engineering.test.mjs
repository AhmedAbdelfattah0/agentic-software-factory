// BRD §§6–12, 14–17, 24. Replay external engineering outputs. Only Factory children write run evidence.
import { createHash } from 'node:crypto';
import { recordings } from './recordings.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, primaryReview, POSIX, runStateEvents } from '../../skills/ship-ticket/scripts/engine-test-fixture.mjs';
import { groupGone, waitFor, WORKER_FAILURE_BOUND_MS } from '../../skills/ship-ticket/scripts/test-wait.test-helper.mjs';
import { strictGitEnv } from '../../skills/ship-ticket/scripts/lib/git-env.mjs';
import { prepareWorkspace } from '../../skills/ship-ticket/scripts/workspace.mjs';
import { singleManifest, verifyWave } from '../../skills/ship-ticket/scripts/wave.mjs';
import { preflight } from '../../skills/ship-ticket/scripts/run-engine.mjs';
import { startCheckInRepo } from '../../skills/ship-ticket/scripts/brief.mjs';
import * as security from '../../skills/ship-ticket/scripts/security-plan.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args], { cwd, encoding: 'utf8', env: strictGitEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }) }).trim();
const read = file => readFileSync(file, 'utf8');
const branch = 'feature/T-1', dag = '.specs/plans/T-1.dag.json';
const catalog = security.loadCatalog();
const facts = Object.entries(catalog.catalog.fact_vocabulary).filter(([, d]) => d.type === 'bool').map(([k]) => k);
const selection = security.selectControls(catalog, { security_policy: 2, surfaces: [],
  facts: Object.fromEntries(facts.map(k => [k, false])), evidence: Object.fromEntries(facts.map(k => [k, 'docs/in.txt:1'])) });

test('BRD 24.4 / 24.6 engineering replay through supervised worktree, review and proof', { skip: !POSIX }, async t => {
  // node --test gives this file its own process. Isolate even the in-process Git helpers.
  const beforeEnv = process.env;
  process.env = strictGitEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  t.after(() => { process.env = beforeEnv; });
  const records = recordings(process.env.FACTORY_REPLAY_PINS);
  const depsOf = { refund: ['schema'], admin: ['refund'], customer: ['refund'], ui: ['api'] };
  const outage = ['css', 'html']; // ASTF-215 concurrent 429 regression
  const ids = Object.keys(records);
  const fileOf = id => 'src/' + id + '.txt';
  const paths = ids.map(fileOf);
  // The host project only hashes these text files. It does not register the recorded
  // routes or load the historical SQL. The reviewer must still examine the claims.
  const signals = { api: ['new-route'], refund: ['payment-or-stock-or-wallet-call'] };
  if (process.env.FACTORY_REPLAY_PINS) {
    for (const id of ['discount', 'fee', 'schema']) signals[id] = ['migration-or-rls-change'];
    for (const id of ['fee', 'schema', 'timeout', 'logic']) (signals[id] ??= []).push('payment-or-stock-or-wallet-call');
  }
  const response = id => ({
    ...(outage.includes(id) ? { unavailableOnce: 'offline' } : {}),
    write: { [fileOf(id)]: records[id][1] },
    report: { security: { classifications: (signals[id] ?? []).map(kind => ({
      signal_id: kind + '@' + fileOf(id), reason: 'Only project.test.mjs reads this text as bytes for hashing',
      ...(security.SURFACE_SIGNALS.includes(kind) ? { no_boundary: 'project.test.mjs' } : {}),
    })) } },
  });
  const checks = ['sca', 'secrets', 'sast'];
  const commands = Object.fromEntries(checks.map(name => [name, {
    cmd: process.execPath, args: ['scan.mjs', name],
  }]));
  let wave;
  const fx = fixture(t, {
    startAt: new Date().toISOString(),
    prepareRepo(root, worktree) {
      process.env.HOME = process.env.XDG_CONFIG_HOME = root;
      const repo = join(root, 'source');
      git(root, 'init', '-q', '-b', 'main', repo);
      mkdirSync(join(repo, 'src'));
      for (const [id, [before]] of Object.entries(records)) if (before !== null) writeFileSync(join(repo, fileOf(id)), before);
      git(repo, 'add', '-A');
      git(repo, 'commit', '--allow-empty', '-qm', 'pre-change');
      const prepared = prepareWorkspace({ repo, worktree, branch, base: 'main' });
      assert.ok(prepared.ok, JSON.stringify(prepared));
    },
    narrativeExtra(worktree) {
      wave = singleManifest({ ticket: 'T-1', runId: 'run-1', worktree, branch, dag, routes: [], publication: 'none' });
      assert.ok(wave.ok, JSON.stringify(wave.problems));
      const base = git(worktree, 'rev-parse', 'HEAD').slice(0, 12);
      return [wave.wave_line, security.renderSection3a(selection),
        'risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=' + paths.length + '; matched=0; base=' + base + '; head=planned; declaration=none',
        'classification: complexity=low', ''].join('\n');
    },
    config: { base: 'HEAD', securityPolicy: 2, catalogDigest: catalog.digest, controlCoverage: [],
      timeoutMs: WORKER_FAILURE_BOUND_MS, modelMap: { strong: 'review-x', inherit: 'worker-y', economy: ['offline', 'worker-y'] },
      securityChecks: Object.fromEntries(checks.map(command => [command, { command }])),
      testCommands: { ...commands, proof: { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'project.test.mjs'], format: 'tap' } } },
    nodes: ids.map(id => ({ id, modelTier: outage.includes(id) ? 'economy' : 'inherit', deps: depsOf[id] ?? [], reads: (depsOf[id] ?? []).map(fileOf), writes: [fileOf(id)] })),
    behaviour: Object.fromEntries(ids.map(id => [id, response(id)])),
  });
  const { root, repo, env } = fx;
  env.AI_SKILLS_HOST_RESOURCES_DIR = join(root, 'claims');
  writeFileSync(join(repo, dag), read(fx.dagFile));
  // External scanner processes are controlled stand-ins. Only the engine collects and binds their results.
  writeFileSync(join(repo, 'scan.mjs'), `
    import { appendFileSync } from 'node:fs';
    const name = process.argv[2];
    if (!['sca', 'secrets', 'sast'].includes(name)) throw Error('unexpected command');
    appendFileSync('../checks.log', name + '\\n');
    console.log(name + ' fixture: no findings');`);
  const hashes = Object.fromEntries(ids.map(id => [fileOf(id), createHash('sha256').update(records[id][1]).digest('hex')]));
  writeFileSync(join(repo, 'project.test.mjs'), `
    import test from 'node:test';
    import { readFileSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    test('recorded output', () => {
      for (const [path, hash] of Object.entries(${JSON.stringify(hashes)}))
        if (createHash('sha256').update(readFileSync(path)).digest('hex') !== hash) throw Error(path);
    });`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'host inputs');
  await preflight(fx.ctx());
  const start = startCheckInRepo(read(fx.planFile), { repo, runId: 'run-1' });
  assert.ok(start.ok, JSON.stringify(start));
  const manifestPath = join(root, wave.file), stateDir = join(root, 'journal');
  writeFileSync(manifestPath, wave.text.replace('"none"', '"pull_request"'));
  const denied = verifyWave(manifestPath);
  assert.equal(denied.code, 'wave_unapproved');
  assert.equal(denied.tickets['T-1'].reason, 'wave_digest_mismatch');
  const rejected = await (await fx.runModule('supervisor.mjs')).tick({ manifestPath, stateDir }, { env });
  assert.equal(rejected.out.code, 'wave_unapproved');
  assert.ok(!existsSync(fx.stateFile()));
  const journalPath = join(stateDir, wave.wave_id, 'journal.json');
  if (existsSync(journalPath)) assert.deepEqual(JSON.parse(read(journalPath)).ops, {});
  assert.deepEqual(fx.runs(), []);
  writeFileSync(manifestPath, wave.text);
  const valid = verifyWave(manifestPath);
  assert.ok(valid.ok, JSON.stringify(valid));
  const reviewer = join(root, 'review.cjs');
  const review = primaryReview('@candidate', { reviewed_paths: paths });
  writeFileSync(reviewer, String.raw`
    const p = require('node:fs').readFileSync(0, 'utf8');
    const [, candidate] = /candidate ([0-9a-f]{64})/.exec(p);
    const reply = ${JSON.stringify(review)};
    reply.candidate_id = candidate;
    const subjects = JSON.parse(/security_rows subjects: (\[[^\n]*\])/.exec(p)[1]);
    reply.security_rows = subjects.map(subject => ({ subject, outcome: 'PASS', evidence: 'checked inert inputs and proof command for ' + subject }));
    const result = JSON.stringify(reply);
    console.log(JSON.stringify({ type: 'result', is_error: false, result }));
  `);
  const deps = { env, verifySubscription: () => true, agentSpec: () => ({ file: process.execPath, args: [reviewer], shell: false }) };
  const journal = () => JSON.parse(read(journalPath));
  const seen = new Set();
  for (;;) {
    const sup = await fx.runModule('supervisor.mjs');
    const result = await sup.tick({ manifestPath, stateDir }, deps);
    const out = result.out;
    assert.ok(out?.tickets, JSON.stringify(result));
    for (const op of Object.values(journal().ops)) if (op.pgid) await waitFor(() => groupGone(op.pgid), op.op_id);
    const signature = JSON.stringify([out.tickets, out.decisions, Object.keys(journal().ops)]);
    assert.ok(!seen.has(signature), 'no progress after settled operations: ' + signature);
    seen.add(signature);
    assert.deepEqual(journal().blocked, {});
    if (out.decisions?.['T-1'] === 'ship_ready') break;
    assert.ok(!out.tickets['T-1']?.parked, JSON.stringify(out.tickets));
  }
  const state = fx.readState(), candidate = fx.candidate();
  assert.equal(state.local_proof.candidate_id, candidate);
  assert.equal(state.ship_ready.candidate_id, candidate);
  assert.deepEqual(state.review_chain.map(r => [r.outcome, r.candidate_id]), [['PASS', candidate]]);
  const ready = runStateEvents(fx.planFile).find(event => event.event === 'SHIP_READY');
  assert.equal(ready.candidate_id, candidate);
  const observed = read(join(root, 'checks.log')).trim().split('\n');
  for (const name of checks) {
    assert.ok(observed.includes(name), name);
    assert.ok(ready.security_checks.some(c => c.category === name && c.status === 'verified'), name);
  }
  const subjects = state.review_chain[0].security_rows.map(row => row.subject);
  for (const subject of ['omissions', 'check:sca', 'check:secrets', 'check:sast']) assert.ok(subjects.includes(subject), subject);
  assert.ok(subjects.some(subject => subject.startsWith('classification:new-route@src/api.txt')));
  assert.ok(!Object.values(journal().ops).some(o => o.op.startsWith('publish')));
  const launches = read(join(root, 'launches.log')).trim().split('\n');

  for (const id of outage) {
    const routes = launches.filter(l => l.startsWith(id + ' '));
    // A peer admitted after the first refusal may go straight to the alternate.
    assert.ok(routes.filter(l => l.endsWith(' offline')).length <= 1, 'route retried after a 429: ' + JSON.stringify(launches));
    assert.equal(state.nodes[id].retries ?? 0, 0);
  }
  const refused = state.attempts.filter(a => a.status === 'unavailable');
  assert.ok(refused.length > 0 && refused.every(a => a.model === 'offline' && outage.includes(a.node)));
  const attempts = state.attempts.filter(a => a.kind === 'node' && a.envelope?.exit_code === 0);
  for (const id of ids) {
    assert.equal(launches.filter(l => l === id + ' worker-y').length, 1);
    assert.ok(read(join(repo, fileOf(id))) === records[id][1], id);
    const original = join(root, 'source', fileOf(id));
    assert.ok((existsSync(original) ? read(original) : null) === records[id][0], id);
    for (const dep of depsOf[id] ?? []) {
      const parent = attempts.find(a => a.node === dep), child = attempts.find(a => a.node === id);
      assert.ok(Date.parse(parent.envelope.ended_at) <= Date.parse(child.started_at), dep + ' before ' + id);
    }
  }
});
