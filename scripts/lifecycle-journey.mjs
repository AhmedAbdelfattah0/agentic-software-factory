import { GH } from '../skills/ship-ticket/scripts/acceptance-gh.test-helper.mjs';
import { primaryReview, secondOpinion } from '../skills/ship-ticket/scripts/engine-test-fixture.mjs';
import { challenge, routes } from './replay/challenge.mjs';
// Disposable replay only. Do not import plans, commands or destinations from a project.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { recordings } from './replay/recordings.mjs';
import { fixture } from '../skills/ship-ticket/scripts/engine-test-fixture.mjs';
import { strictGitEnv } from '../skills/ship-ticket/scripts/lib/git-env.mjs';
import { prepareWorkspace } from '../skills/ship-ticket/scripts/workspace.mjs';
import { singleManifest, verifyWave } from '../skills/ship-ticket/scripts/wave.mjs';
import { preflight } from '../skills/ship-ticket/scripts/run-engine.mjs';
import { check } from '../skills/ship-ticket/scripts/risk-floor.mjs';
import * as B from '../skills/ship-ticket/scripts/brief.mjs';
import * as security from '../skills/ship-ticket/scripts/security-plan.mjs';
import { groupGone, waitFor, WORKER_FAILURE_BOUND_MS } from '../skills/ship-ticket/scripts/test-wait.test-helper.mjs';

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

export async function journey(t, ids, automatic = false, checkpoint = false) {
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
  const repair = checkpoint === 'repair';
  const failedProof = checkpoint === 'proof' || checkpoint === 'reopen';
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
    startAt: checkpoint ? new Date().toISOString() : null,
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
      if (checkpoint) {
        const expected = Object.fromEntries(ids.map((id) => [file(id), hash(records[id][1])]));
        writeFileSync(
          join(source, 'project.test.mjs'),
          `
          import test from 'node:test';
          import {createHash} from 'node:crypto';
          import {appendFileSync,readFileSync} from 'node:fs';
          test('recorded outputs',()=>{
            for(const [file,expected] of Object.entries(${JSON.stringify(expected)})){
              const digest=createHash('sha256').update(readFileSync(file)).digest('hex');
              appendFileSync('../proof.log',digest+'\\n');
              if(${repair ? '!readFileSync(file).length' : 'digest!==expected'}) throw Error(file);
            }
          });`,
        );
      }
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
      if (checkpoint) {
        const url = 'https://github.com/acme/widget.git';
        git(source, 'config', 'url.' + bare + '.insteadOf', url);
        git(source, 'remote', 'set-url', 'origin', url);
        assert.equal(git(source, 'remote', 'get-url', '--push', 'origin'), bare);
      }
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
      testCommands: checkpoint
        ? {
            ...Object.fromEntries(
              checks.map((name) => [
                name,
                { cmd: process.execPath, args: ['-e', "require('fs').appendFileSync('../commands.log',process.argv[1]+'\\n')", name] },
              ]),
            ),
            proof: {
              cmd: 'env',
              args: ['DB_CONTAINER=db_slot_2', process.execPath, '--test', '--test-reporter=tap', 'project.test.mjs'],
              format: 'tap',
            },
          }
        : Object.fromEntries(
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
  if (repair || failedProof)
    fx.behave({
      css: { write: { [file('css')]: records.html[1] } },
      [repair ? 'repair-rx-1' : 'unknown']:
        checkpoint === 'reopen' ? { report: { blockers: ['artifact store unavailable'] } } : { write: { [file('css')]: records.css[1] } },
    });
  env.AI_SKILLS_HOST_RESOURCES_DIR = join(root, 'claims');
  const manifestPath = join(root, wave.file),
    stateDir = join(root, 'journal');
  const opts = { manifestPath, stateDir };
  writeFileSync(manifestPath, wave.text);

  writeFileSync(join(repo, 'docs/in.txt'), requirement);
  const original = read(planFile);
  const base = git(bare, 'rev-parse', 'main');
  if (checkpoint) return deliver(t, { fx, source, bare, opts, ids, records, base, automatic, checkpoint });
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
// The matching plan and initial authority are checkpoint inputs only. The Factory
// must still validate them and produce every worker, proof and delivery result.
async function deliver(t, { fx, source, bare, opts, ids, records, base, automatic, checkpoint }) {
  const { root, repo, env } = fx;
  const path = (name) => join(root, name);
  const helper = new URL('../skills/ship-ticket/scripts/merge-ops.test-helper.mjs', import.meta.url);
  writeFileSync(path('bin/gh'), GH(root, bare, execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), helper.href), { mode: 0o755 });
  writeFileSync(path('ci.json'), JSON.stringify({ branch, mode: 'green', automatic }));
  assert.ok(verifyWave(opts.manifestPath).ok);
  const reopen = checkpoint === 'reopen';
  const transfer = checkpoint === 'transfer' || reopen;
  const prior = reopen ? '1aab4239e2f33f2d105db11fe6c7f6ac039acdf7' : '1740ef5566cbdd3d0db48178001b318208f414e5';
  if (transfer)
    execFileSync('tar', ['-xf', '-', '-C', root], { input: execFileSync('git', ['archive', prior, 'skills'], { maxBuffer: 50e6 }) });
  const init = transfer
    ? spawnSync(
        process.execPath,
        [
          path('skills/ship-ticket/scripts/run-engine.mjs'),
          'init',
          '--repo',
          repo,
          '--ticket',
          'T-1',
          '--run-id',
          'run-1',
          '--dag',
          fx.dagFile,
        ],
        { env, encoding: 'utf8' },
      )
    : fx.cli('init', { dag: fx.dagFile });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const repair = checkpoint === 'repair';
  const defect = 'Wrong artifact in card stylesheet, restore approved overflow behavior';
  const agent = path('review.cjs');
  const primary = primaryReview('', {
    reviewed_paths: ids.map(file),
    acceptance_criteria: ids.map((id) => ({ criterion: 'verify-' + id, outcome: 'PASS', evidence: file(id) })),
  });
  writeFileSync(
    agent,
    String.raw`
    const fs=require('node:fs'),p=fs.readFileSync(0,'utf8'),provider=process.argv[2];
    const candidate=/candidate ([0-9a-f]{64})/.exec(p)?.[1];
    const digests=${JSON.stringify(ids.map(file))}.map(f=>require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex'));
    fs.appendFileSync(${JSON.stringify(path('reviews.log'))},JSON.stringify({provider,candidate,digests,p,proof:fs.readFileSync(${JSON.stringify(path('proof.log'))},'utf8').trim().split('\n').at(-1)})+'\n');
    let reply=provider==='codex'?${JSON.stringify(secondOpinion(''))}:${JSON.stringify(primary)};
    reply.candidate_id=candidate;
    const subjects=/security_rows subjects: (\[[^\n]*\])/.exec(p);
    if(subjects)reply.security_rows=JSON.parse(subjects[1]).map(subject=>({subject,outcome:'PASS',evidence:'inspected inert output and native proof'}));
    const deviations=JSON.parse(/one row each\): (\[[^\n]*\])/.exec(p)?.[1]??'[]');
    if(deviations.length)reply.deviation_rows=deviations.map(id=>({id,outcome:'PASS',evidence:'verified restored recorded digest'}));
    const wrong=digests[0]!==${JSON.stringify(hash(records.css[1]))};
    if(${repair} && wrong && provider!=='codex'){
      reply.outcome='FAIL';
      reply.acceptance_criteria[0].outcome='FAIL';
      reply.coverage_partitions[0].outcome='FAIL';
      reply.findings=[{id:'F1',severity:'major',path:'src/css.txt',fix:${JSON.stringify(defect)},evidence:digests[0]},
        {id:'F2',severity:'minor',path:'docs/in.txt',fix:'Replace the payment provider'}];
    }
    if(p.includes('checked_findings: ') && !wrong)reply={reviewer_identity:reply.reviewer_identity,candidate_id:candidate,checked_findings:['F1'],outcome:'PASS',evidence:digests[0],security_rows:reply.security_rows};
    if(p.includes('checked_findings: ') && p.includes('revalidated_rejections')){
      reply.failed_findings=[];
      reply.revalidated_rejections=[{finding_id:'F2',source:'primary',holds:true,evidence:'docs/in.txt remains limited to card overflow'}];
    }
    if(p.includes('leg reconcile')){
      const disputed=JSON.parse(/Disputed findings: (\[[^\n]*\])/.exec(p)[1]);
      reply={kind:'original',review_execution:/review_execution (\S+?), candidate/.exec(p)[1],reconciliation:{dispositions:disputed.map(f=>({
        finding_id:f.id,source:f.source,...(f.id==='F1'?{disposition:'fix',evidence:digests[0],approach:'Restore the approved artifact',distinct:true}:
          {disposition:'reject — out of scope',evidence:'docs/in.txt covers card overflow only'})}))}};
    }
    const result=JSON.stringify(reply);
    console.log(JSON.stringify(provider==='codex'?{type:'item.completed',item:{type:'agent_message',text:result}}:{type:'result',is_error:false,result}));
  `,
  );
  const closures = [];
  let sup = await fx.runModule('supervisor.mjs');
  const deps = {
    env,
    runPaceMs: 150,
    verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [agent, plan.provider], shell: false }),
    closeTracker: (key) => {
      closures.push([key, git(bare, 'rev-parse', 'main')]);
      return true;
    },
  };
  if (transfer) {
    const old = fx.readState().runtime.digest;
    if (reopen) {
      const failed = await sup.run(opts, deps);
      assert.equal(failed.code, 2, JSON.stringify(failed.out.tickets));
      assert.ok(read(path('proof.log')).includes(hash(records.html[1])), JSON.stringify(failed.out.reasons));
      assert.ok(!existsSync(path('reviews.log')) && !existsSync(path('gh.json')));
      assert.equal(hash(read(join(repo, file('css')))), hash(records.html[1]));
      fx.behave({ unknown: { write: { [file('css')]: records.css[1] } } });
    } else {
      const crash = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
      import {tick} from ${JSON.stringify(fx.moduleUrl('supervisor.mjs'))};
      console.log(await tick(${JSON.stringify(opts)}, {env:process.env,verifySubscription:()=>true,
        agentSpec:()=>{throw Error('unexpected reviewer')},hooks:{boundary:async b=>{if(b==='after-release')process.kill(process.pid,'SIGKILL')}}}));
    `,
        ],
        { env, encoding: 'utf8' },
      );
      assert.equal(crash.signal, 'SIGKILL', crash.stdout + crash.stderr);
      const quiet = async () => {
        for (const op of Object.values(JSON.parse(read(join(opts.stateDir, 'T-1-run-1/journal.json'))).ops))
          if (op.pgid) await waitFor(() => groupGone(op.pgid), op.op);
      };
      await quiet();
      await sup.sweep(opts, deps);
      await sup.tick(opts, deps);
      await quiet();
      assert.equal(hash(read(join(repo, file('css')))), hash(records.css[1]));
    }
    const move = (from) =>
      spawnSync(
        process.execPath,
        [
          'skills/ship-ticket/scripts/supervisor.mjs',
          'handover',
          '--wave',
          opts.manifestPath,
          '--state-dir',
          opts.stateDir,
          '--from',
          from,
          '--reason',
          'Correct command recognition and retain the approved inert work',
        ],
        { env, encoding: 'utf8' },
      );
    assert.equal(move(old).status, 2);
    assert.equal((await sup.recordWaveStop(opts, deps)).code, 0);
    const workers = fx.runs();
    await sup.sweep(opts, deps);
    const stopped = await sup.tick(opts, deps);
    assert.equal(stopped.out.outcome, 'owner_stopped', JSON.stringify(stopped));
    assert.equal(move('sha256:' + '0'.repeat(64)).status, 2);
    assert.equal(fx.readState().runtime.digest, old);
    const moved = move(old);
    assert.equal(moved.status, 0, moved.stdout + moved.stderr);
    assert.notEqual(fx.readState().runtime.digest, old);
    sup = await fx.runModule('supervisor.mjs');
    assert.equal((await sup.tick(opts, deps)).out.outcome, 'owner_stopped');
    assert.deepEqual(fx.runs(), workers);
    assert.ok(!existsSync(path('gh.json')));
    t.diagnostic(
      reopen
        ? 'Reopened a failed corrective worker by explicit runtime transfer.'
        : 'Interrupted supervisor, recovered output, stopped wave, refused stale transfer and changed runtime while stopped.',
    );
  }
  const result = await sup.run(opts, deps);
  if (transfer)
    assert.equal(
      read(path('launches.log'))
        .split('\n')
        .filter((x) => x === 'css worker-y').length,
      1,
    );
  t.diagnostic(JSON.stringify(result.out.tickets));
  if (result.code) {
    t.diagnostic(JSON.stringify(result.out.reasons));
    const j = JSON.parse(read(join(opts.stateDir, 'T-1-run-1/journal.json')));
    t.diagnostic(
      JSON.stringify(
        Object.values(j.ops).map((o) => [
          o.op,
          o.result?.outcome,
          o.result?.merge_commit_sha,
          o.result?.refusal ?? o.result?.failures?.[0]?.code,
        ]),
      ),
    );
    t.diagnostic('remote main ' + git(bare, 'rev-parse', 'main') + ' tracker ' + JSON.stringify(closures));
  }
  assert.equal(result.code, 0, JSON.stringify(result.out).slice(-1200));
  const { prs } = JSON.parse(read(path('gh.json')));
  assert.equal(prs.length, 1);
  const head = prs[0].headRefOid;
  assert.equal(git(bare, 'rev-parse', branch), head);
  const reviews = read(path('reviews.log')).trim().split('\n').map(JSON.parse);
  assert.ok(
    reviews.every((r) => r.candidate && r.proof === r.digests[0]),
    'review sees the last tested bytes',
  );
  assert.ok(/["']proof["']\s*,\s*["']pass["']/i.test(reviews[0].p), 'reviewer received successful project verification');
  const proof = read(path('proof.log')).trim().split('\n');
  if (checkpoint === 'proof' || reopen) {
    assert.equal(proof[0], hash(records.html[1]));
    assert.equal(proof.at(-1), hash(records.css[1]));
    assert.ok(reviews.every((r) => r.digests[0] === hash(records.css[1])));
    if (reopen) assert.ok(read(path('prompts.log')).includes('artifact store unavailable'));
  }
  if (repair) {
    assert.ok(reviews.some((r) => r.p.includes(defect) && r.p.includes('Replace the payment provider')));
    assert.ok(!read(path('prompts.log')).includes('Replace the payment provider'));
    assert.ok(read(path('prompts.log')).includes(defect));
    assert.ok(read(path('prompts.log')).includes(hash(records.html[1])));
    assert.equal(proof[0], hash(records.html[1]));
    assert.equal(proof.at(-1), hash(records.css[1]));
    assert.notEqual(reviews[0].candidate, reviews.at(-1).candidate);
    assert.equal(reviews[0].digests[0], hash(records.html[1]));
    assert.equal(reviews.at(-1).digests[0], hash(records.css[1]));
  }
  for (const id of ids) {
    const digest = hash(records[id][1]);
    assert.ok(proof.includes(digest));
    assert.equal(hash(execFileSync('git', ['show', head + ':' + file(id)], { cwd: bare })), digest);
    assert.ok(reviews.some((r) => r.digests.includes(digest)));
  }
  assert.deepEqual(new Set(read(path('commands.log')).trim().split('\n')), new Set(['sca', 'secrets', 'sast']));
  const calls = read(path('gh-calls.jsonl')).trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter((c) => c[0] === 'pr' && c[1] === 'merge').length, automatic ? 1 : 0);
  const tip = git(bare, 'rev-parse', 'main');
  if (automatic) {
    assert.equal(git(bare, 'rev-parse', 'main^2'), head);
    assert.equal(git(bare, 'rev-parse', 'main^{tree}'), git(bare, 'rev-parse', head + '^{tree}'));
  } else assert.equal(tip, base);
  assert.deepEqual(closures, automatic ? [['T-1', tip]] : []);
  assert.equal(git(source, 'status', '--porcelain'), '');
  assert.ok(!existsSync(repo), 'Factory removed the linked checkout before teardown');
  assert.equal(git(source, 'branch', '--list', branch), '');
  if (checkpoint === true && !automatic) {
    const premature = await sup.trackerDone({ ...opts, ticket: 'T-1' }, deps);
    assert.equal(premature.out.outcome, 'refused');
    // The external owner merges only after the Factory handed back a clean PR.
    writeFileSync(path('ci.json'), JSON.stringify({ branch, mode: 'green', automatic: true }));
    execFileSync(path('bin/gh'), ['pr', 'merge', String(prs[0].number), '--merge', '--match-head-commit', head], { env });
    const merged = git(bare, 'rev-parse', 'main');
    assert.notEqual(merged, base);
    const observed = await sup.run(opts, deps);
    t.diagnostic(JSON.stringify({ observed: observed.out.tickets, closures }));
    assert.equal(observed.code, 0, JSON.stringify(observed.out).slice(-600));
    assert.equal(git(bare, 'rev-parse', 'main'), merged);
    assert.deepEqual(closures, []);
    assert.equal(
      read(path('gh-calls.jsonl'))
        .trim()
        .split('\n')
        .map(JSON.parse)
        .filter((c) => c[0] === 'pr' && c[1] === 'merge').length,
      1,
    );
    assert.equal(JSON.parse(read(path('gh.json'))).prs.length, 1);
  }
}
