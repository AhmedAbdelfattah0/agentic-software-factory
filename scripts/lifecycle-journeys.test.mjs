import { challenge, routes } from './replay/challenge.mjs';
// Disposable replay only. Do not import plans, commands or destinations from a project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { recordings } from './replay/recordings.mjs';
import { fixture, POSIX } from '../skills/ship-ticket/scripts/engine-test-fixture.mjs';
import { strictGitEnv } from '../skills/ship-ticket/scripts/lib/git-env.mjs';
import { prepareWorkspace } from '../skills/ship-ticket/scripts/workspace.mjs';
import { singleManifest, verifyWave } from '../skills/ship-ticket/scripts/wave.mjs';
import { preflight } from '../skills/ship-ticket/scripts/run-engine.mjs';
import { check } from '../skills/ship-ticket/scripts/risk-floor.mjs';
import * as B from '../skills/ship-ticket/scripts/brief.mjs';
import * as security from '../skills/ship-ticket/scripts/security-plan.mjs';
import { WORKER_FAILURE_BOUND_MS } from '../skills/ship-ticket/scripts/test-wait.test-helper.mjs';

const read = (p) => readFileSync(p, 'utf8');

const hash = (s) => createHash('sha256').update(s).digest('hex');
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: process.env,
  }).trim();
const branch = 'feature/T-1';
const file = (key) => 'src/' + key + '.txt';
const catalog = security.loadCatalog();
const facts = Object.entries(catalog.catalog.fact_vocabulary)
  .filter(([, d]) => d.type === 'bool')
  .map(([k]) => k);
const selection = security.selectControls(catalog, {
  security_policy: 2,
  surfaces: [],
  facts: Object.fromEntries(facts.map((k) => [k, false])),
  evidence: Object.fromEntries(facts.map((k) => [k, 'docs/in.txt:1'])),
});

async function journey(t, ids, automatic = false) {
  const before = process.env;
  const records = recordings(before.FACTORY_REPLAY_PINS);
  process.env = strictGitEnv({
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
  });
  t.after(() => {
    process.env = before;
  });
  const paths = ids.map(file);
  const checks = ['sca', 'secrets', 'sast'];
  const deps = { ui: ['api'], refund: ['schema'], admin: ['refund'], customer: ['refund'] };
  const title =
    ids.length === 1
      ? 'Prevent card overflow on a narrow screen'
      : ids.includes('refund')
        ? 'Keep uncertain refunds pending across API and display changes'
        : 'Compare prices and handle lookup timeouts';
  const requirement = title + '. Apply the recorded changes to ' + ids.join(', ') + '. Verify exact output hashes before release.';
  const sensitive = ids.includes('refund');
  let classification;
  let wave, source, bare;
  const step = (id) => 'Replay ' + id + ' as inert text. Verify SHA-256 ' + hash(records[id][1]) + '.';
  const planSteps = ['| ID | Step |', '| --- | --- |', ...ids.map((id) => '| ' + id + ' | ' + step(id) + ' |')].join('\n');
  const fx = fixture(t, {
    startAt: null,
    prepareRepo(root, worktree) {
      process.env.HOME = process.env.XDG_CONFIG_HOME = root;
      source = join(root, 'source');
      bare = join(root, 'remote.git');
      git(root, 'init', '-q', '-b', 'main', source);
      mkdirSync(join(source, 'src'));
      for (const id of ids) if (records[id][0] !== null) writeFileSync(join(source, file(id)), records[id][0]);
      mkdirSync(join(source, 'docs'));
      writeFileSync(join(source, 'docs/in.txt'), requirement);
      mkdirSync(join(source, '.ship-ticket'));
      writeFileSync(
        join(source, '.ship-ticket/risk-paths.json'),
        JSON.stringify({ version: 1, classes: [{ name: 'payment', floor: 'ELEVATED', globs: [file('refund')] }] }),
      );
      git(source, 'add', '-A');
      git(source, 'commit', '--allow-empty', '-qm', 'before');
      const classify = (plannedPaths, complexity) =>
        check({ repo: source, base: 'HEAD', plannedPaths, complexity, claimed: 'STANDARD', ai: 'STANDARD' });
      assert.equal(classify([], 'low').ok, false);
      assert.equal(classify(paths, 'unknown').ok, false);
      classification = classify(paths, sensitive ? 'high' : ids.length === 1 ? 'low' : 'medium');
      assert.ok(classification.ok, JSON.stringify(classification.errors));
      assert.equal(classification.final, sensitive ? 'ELEVATED' : 'STANDARD');
      git(root, 'clone', '-q', '--bare', source, bare);
      git(source, 'remote', 'add', 'origin', bare);
      git(source, 'fetch', '-q', 'origin');
      git(source, 'branch', '--set-upstream-to=origin/main', 'main');
      assert.equal(git(source, 'remote', 'get-url', '--push', 'origin'), bare);
      const prepared = prepareWorkspace({ repo: source, worktree, branch, base: 'main' });
      assert.ok(prepared.ok, JSON.stringify(prepared));
    },
    config: {
      acceptanceIds: ids.map((id) => 'verify-' + id),
      base: 'main',
      redEnvironment: { setup: [] },
      pinnedBase: { remote: 'origin' },
      securityPolicy: 2,
      catalogDigest: catalog.digest,
      controlCoverage: [],
      timeoutMs: WORKER_FAILURE_BOUND_MS,
      modelMap: { strong: 'claude-strong-x', inherit: 'worker-y', economy: ['offline', 'worker-y'] },
      securityChecks: Object.fromEntries(checks.map((command) => [command, { command }])),
      // A call before approval is a violation regardless of its result.
      testCommands: Object.fromEntries(
        [...checks, 'proof'].map((name) => [
          name,
          {
            cmd: process.execPath,
            args: ['-e', "require('fs').appendFileSync('../commands.log', process.argv[1]); process.exit(1)", name],
          },
        ]),
      ),
    },
    nodes: ids.map((id) => ({
      id,
      acceptance: ['verify-' + id],
      deps: deps[id] ?? [],
      reads: (deps[id] ?? []).map(file),
      writes: [file(id)],
      modelTier: id === ids[0] ? 'economy' : 'inherit',
    })),
    behaviour: Object.fromEntries(ids.map((id) => [id, { write: { [file(id)]: records[id][1] }, unavailableOnce: 'offline' }])),
    narrativeExtra(worktree) {
      wave = singleManifest({
        ticket: 'T-1',
        runId: 'run-1',
        worktree,
        branch,
        routes: [...routes, { provider: 'codex', model: 'codex-strong-5' }],
        mergeStrategy: automatic ? 'automatic' : 'owner',
      });
      assert.ok(wave.ok, JSON.stringify(wave.problems));
      return [
        requirement,
        planSteps,
        automatic ? 'Automatic delivery to disposable local remote only.' : 'Manual handover only.',
        wave.wave_line,
        security.renderSection3a(selection),
        classification.record_line,
        'classification: complexity=' + classification.classification.complexity,
        '',
      ].join('\n');
    },
  });
  const { repo, root, env, planFile } = fx;
  env.AI_SKILLS_HOST_RESOURCES_DIR = join(root, 'claims');
  const manifestPath = join(root, wave.file),
    stateDir = join(root, 'journal');
  const opts = { manifestPath, stateDir };
  writeFileSync(manifestPath, wave.text);

  writeFileSync(join(repo, 'docs/in.txt'), requirement);
  const original = read(planFile);
  const base = git(bare, 'rev-parse', 'main');
  const noWork = () => {
    assert.ok(!existsSync(join(root, 'commands.log')));
    assert.deepEqual(fx.runs(), []);
    assert.equal(git(bare, 'rev-parse', 'main'), base);
    assert.equal(git(bare, 'branch', '--list', branch), '');
    assert.equal(git(repo, 'diff', '--name-only', '--', 'src'), '');
    for (const id of ids) assert.ok((existsSync(join(repo, file(id))) ? read(join(repo, file(id))) : null) === records[id][0], id);
  };
  // Missing security inputs must fail before anyone is asked to approve the plan.
  writeFileSync(planFile, original.replace(security.renderSection3a(selection), ''));
  await assert.rejects(preflight(fx.ctx()), /security/i);
  noWork();
  writeFileSync(planFile, original);
  if (ids.includes('ui')) {
    const broken = JSON.parse(read(fx.dagFile));
    broken.nodes.find((n) => n.id === 'api').deps = ['ui'];
    const conflict = join(root, 'cycle.json');
    writeFileSync(conflict, JSON.stringify(broken));
    await assert.rejects(preflight(fx.ctx({ dagFile: conflict })), /cycle|cyclic/i);
    noWork();
  }
  if (ids.length > 1) {
    const incomplete = JSON.parse(read(fx.dagFile));
    delete incomplete.nodes.at(-1).acceptance;
    const missing = join(root, 'unassigned.json');
    writeFileSync(missing, JSON.stringify(incomplete));
    await assert.rejects(preflight(fx.ctx({ dagFile: missing })), /acceptance/i);
    noWork();
  }
  if (ids.length > 1) challenge(fx, requirement, manifestPath);
  const frozen = read(planFile);
  assert.ok((await preflight(fx.ctx())).ok);
  const dag = JSON.parse(read(fx.dagFile));
  for (const id of ids) {
    const brief = B.buildBrief({ dag, nodeId: id, planText: frozen, planPath: planFile });
    assert.ok(
      brief.includes('verify-' + id) && brief.includes(step(id)) && brief.includes(file(id)) && brief.includes(B.planDigest(frozen)),
      id,
    );
    for (const input of deps[id] ?? []) assert.ok(brief.includes(file(input)), input);
  }
  const start = () => B.startCheckInRepo(read(planFile), { repo, runId: 'run-1' });
  assert.equal(start().ok, false);
  const sup = await fx.runModule('supervisor.mjs');
  // Host inputs only. The runtime does not expose a plan-response consumer.
  // Never turn a transcript (even a matching affirmative answer) into authority.
  const digest = B.planDigest(frozen);
  const answers = [
    null,
    { decision: 'reject', digest },
    { decision: 'revise', digest, request: 'Require manual handover before any merge.' },
    { decision: 'approve', digest },
  ];
  for (const answer of answers) {
    if (answer?.decision === 'revise') {
      const changed = frozen.replace(requirement, requirement + ' ' + answer.request);
      assert.notEqual(B.planDigest(changed), answer.digest);
      if (ids.length > 1) assert.equal(B.debateCheck(changed, { bundleDir: join(root, 'debate'), repo }).presentable, false);
    }
    // An owner release/revocation concerns an already approved ticket. Neither
    // can serve as initial approval, even when a caller tries to use it that way.
    if (answer && answer.decision !== 'revise') {
      const release = await sup.recordOwnerDecision(
        { ...opts, ticket: 'T-1', decision: answer.decision === 'approve' ? 'release' : 'revoke' },
        { env },
      );
      assert.equal(release.out.outcome, 'refused');
    }
  }
  assert.equal(verifyWave(manifestPath).ok, false);
  // Neither unattended wakeup nor an explicit run grants initial authority.
  const closures = [];
  const denied = await sup.run(opts, {
    env,
    closeTracker: (key) => {
      closures.push(key);
      return false;
    },
  });
  assert.deepEqual(closures, []);
  await sup.sweep(opts, { env });
  noWork();
  t.diagnostic('Supervisor refusal: ' + denied.out.code);
  assert.notEqual(denied.code, 0);
  assert.equal(denied.out.outcome, 'refused');
  const init = fx.cli('init', { dag: fx.dagFile });
  assert.ok(Number.isInteger(init.status) && init.status !== 0);
  assert.match(init.stdout + init.stderr, /approval|START/i);
  noWork();
  assert.equal(read(planFile), frozen);
  assert.equal(git(source, 'status', '--porcelain'), '');
  t.diagnostic(
    'No worker, proof or publication. Native owner handoff unavailable for ' + answers.map((a) => a?.decision ?? 'absent').join(', ') + '.',
  );
}
test('presentation handover without authority', { skip: !POSIX }, (t) => journey(t, ['css']));
test('business logic and failure handling: planning challenge cannot authorize work', { skip: !POSIX }, (t) =>
  journey(t, ['logic', 'timeout']),
);
test('mixed change: elevated risk, cycle refusal and missing authority', { skip: !POSIX }, (t) =>
  journey(t, Object.keys(recordings()), true),
);
