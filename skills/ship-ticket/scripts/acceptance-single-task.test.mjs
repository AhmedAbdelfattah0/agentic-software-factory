/**
 * ASTF-175 (BRD 24.2-24.10, 9.3): single-task integration acceptance through the REAL supervised path. The supervisor tick, its
 * journal, the durable launcher, the REAL engine (init, drive, gate red, review, prove, ship-ready), the REAL publication children
 * (commit, push, PR) and the REAL merge-ops validation child all run; the remote is a real local bare repository behind a
 * github.com URL (url.<bare>.insteadOf). Only the providers are fakes: the fixture's fake `claude` (the worker writes the bytes the
 * test gives it), a scripted reviewer per leg (the model's only work: its verdict), and a `gh` on PATH that keeps a PR store and
 * answers the GitHub API from merge-ops.test-helper.mjs's fake GitHub with the LIVE head, base tip and merge base read from the bare
 * remote. Nothing is a permanent success: a missing artifact, a red or unreadable CI, or a wrong candidate is answered as such.
 *
 * Coverage that exists elsewhere is not repeated: supervisor.test.mjs (ASTF-152 V-01 to SHIP_READY, ASTF-168 recovery),
 * publish-ops.test.mjs (ASTF-155 publication of a hand-driven run), merge-ops.test.mjs (fake-launcher CI and closure records).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixture, primaryReview, secondOpinion, withOrigin } from './engine-test-fixture.mjs';
import { CODEX_ROUTE } from './supervisor.test-helper.mjs';
import { waitFor } from './test-wait.test-helper.mjs';
import { durablePaths } from './lib/run-placement.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const POSIX = process.platform !== 'win32';
const SKIP = POSIX ? false : 'process groups, the durable launcher and the shell shims are POSIX here';
const REAL_GIT = (POSIX ? spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout?.trim() : '') || '/usr/bin/git';
const BRANCH = 'feature/T-1';
const REPO_SLUG = 'acme/widget';
const PASS_CMD = { cmd: process.execPath, args: ['-e', ''] };
const RED_TAP = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'spec/red.test.mjs'], format: 'tap' };
const RED_SPEC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '../src/impl.mjs';\ntest('fails on assertion', () => { assert.equal(value(), 2); });\n";
const IMPL_V1 = 'export const value = () => 1;\n', IMPL_V2 = 'export const value = () => 2;\n';
/** RED then GREEN: r writes the RED spec (it fails on the base's impl v1), impl (after r) makes it pass. */
const RED_NODES = [{ id: 'r', writes: ['spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'impl', deps: ['r'], writes: ['src/impl.mjs'] }];
const RED_DONE = { 'spec/red.test.mjs': RED_SPEC, 'src/impl.mjs': IMPL_V2 };
const MODELS = { strong: 'claude-strong-x', inherit: 'claude-build-5', economy: 'claude-econ-5' };
const leaderAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/**
 * The provider `gh` (first on PATH). `pr list|create|edit`: a PR store (gh.json), PR heads read from the bare remote as GitHub does after
 * a push. `pr merge`: refused and logged (the Owner Merge path must never call it). `api`: merge-ops.test-helper.mjs's fakeGh over a world
 * built per call from greenWorld with the LIVE head (refs/heads/<branch>), base tip (refs/heads/main) and their merge base, the recorded PR
 * number and this repository slug. ci.json: { branch, mode: 'green' | 'red', garbage: n, fail: n } — `garbage` answers the next n check-runs reads
 * with bytes that are not JSON (exit 0: a status command whose output is malformed) while the remote jobs are already terminal; `fail`
 * makes the next n check-runs calls themselves fail (exit 1, no output, `failErr` on stderr: e.g. `HTTP 401`, a rate limit); `outage`
 * fails EVERY api call (a lost connection, `failErr` on stderr) until n check-runs calls have failed; `prFail` fails the next n PR reads;
 * `seq` scripts each check-runs read (garbage | e<HTTP code> | ok; `served` records them, `:hdr` = the changed approach's explicit headers);
 * `plainOnly` limits `garbage` to the read without those headers; `auth: 'fail'` fails `gh auth status`; `rateLimit` ('down' | 'exhausted') the rate_limit read.
 * Every invocation is appended to gh-calls.jsonl on entry.
 */
const GH = (root, bare, git, helperUrl) => `#!${process.execPath}
'use strict';
const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const R = ${JSON.stringify(root)}, BARE = ${JSON.stringify(bare)}, GIT = ${JSON.stringify(git)};
const a = process.argv.slice(2);
fs.appendFileSync(path.join(R, 'gh-calls.jsonl'), JSON.stringify(a) + '\\n');
const flag = (k) => { const i = a.indexOf('--' + k); if (i >= 0) return a[i + 1]; const e = a.find((x) => x.startsWith('--' + k + '=')); return e ? e.slice(k.length + 3) : undefined; };
const sf = path.join(R, 'gh.json');
const st = fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, 'utf8')) : { prs: [], next: 100 };
const save = () => fs.writeFileSync(sf, JSON.stringify(st));
const ref = (b) => (spawnSync(GIT, ['--git-dir', BARE, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + b], { encoding: 'utf8' }).stdout || '').trim();
if (a[0] === 'pr' && a[1] === 'list') { for (const p of st.prs) if (p.state === 'OPEN') p.headRefOid = ref(p.headRefName) || p.headRefOid; save(); process.stdout.write(JSON.stringify(st.prs)); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const [owner, name] = flag('repo').split('/').slice(-2), n = st.next++;
  st.prs.push({ number: n, state: 'OPEN', headRefName: flag('head'), headRefOid: ref(flag('head')), baseRefName: flag('base'), headRepository: { name }, headRepositoryOwner: { login: owner },
    isCrossRepository: false, url: 'https://github.com/' + owner + '/' + name + '/pull/' + n, title: flag('title'), body: fs.readFileSync(flag('body-file'), 'utf8') });
  save(); process.stdout.write('https://github.com/' + owner + '/' + name + '/pull/' + n + '\\n'); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'edit') { const p = st.prs.find((x) => x.number === Number(a[2])); if (!p) process.exit(1); p.body = fs.readFileSync(flag('body-file'), 'utf8'); save(); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'merge') { process.stderr.write('fake gh: a merge is never expected here'); process.exit(1); }
if (a[0] !== 'api' && a[0] !== 'auth') { process.stderr.write('fake gh: not served'); process.exit(2); }
const cf = path.join(R, 'ci.json'), ci = JSON.parse(fs.readFileSync(cf, 'utf8'));
const p = a[a.length - 1];
if (a[0] === 'api' && ci.outage > 0) { // the connection is lost: every api call fails; a check-runs call counts it down
  if (/\\/check-runs(\\?|$)/.test(p)) { ci.outage -= 1; ci.failed = (ci.failed || 0) + 1; fs.writeFileSync(cf, JSON.stringify(ci)); }
  process.stderr.write((ci.failErr || 'fake gh: connection reset by peer') + '\\n'); process.exit(1);
}
if (/\\/pulls\\/\\d+$/.test(p) && ci.prFail > 0) { // the PR read fails (\`failErr\` on stderr)
  ci.prFail -= 1; ci.prFailed = (ci.prFailed || 0) + 1; fs.writeFileSync(cf, JSON.stringify(ci));
  process.stderr.write((ci.failErr || 'fake gh: connection reset by peer') + '\\n'); process.exit(1);
}
if (/\\/check-runs(\\?|$)/.test(p) && (ci.seq || []).length) { // a scripted answer per check-runs read: garbage | e<HTTP code> | ok
  const o = ci.seq.shift(); ci.served = [...(ci.served || []), o + (a.includes('-H') ? ':hdr' : '')]; fs.writeFileSync(cf, JSON.stringify(ci));
  if (o === 'garbage') { process.stdout.write('{"total_count": 1, "check_runs": [{"id": 501, "status": "compl'); process.exit(0); }
  if (o !== 'ok') { process.stderr.write('gh: scripted (HTTP ' + o.slice(1) + ')\\n'); process.exit(1); }
}
if (/\\/check-runs(\\?|$)/.test(p) && ci.fail > 0) { // the gh call itself fails: a non-zero exit, nothing on stdout
  ci.fail -= 1; ci.failed = (ci.failed || 0) + 1; fs.writeFileSync(cf, JSON.stringify(ci));
  process.stderr.write((ci.failErr || 'fake gh: connection reset by peer') + '\\n'); process.exit(1);
}
if (/\\/check-runs(\\?|$)/.test(p) && ci.garbage > 0 && (!ci.plainOnly || !a.includes('-H'))) { // the status read answers bytes that are not JSON
  ci.garbage -= 1; ci.garbled = (ci.garbled || 0) + 1; fs.writeFileSync(cf, JSON.stringify(ci));
  process.stdout.write('{"total_count": 1, "check_runs": [{"id": 501, "status": "compl'); process.exit(0);
}
import(${JSON.stringify(helperUrl)}).then(({ greenWorld, fakeGh, HEAD, BASE, MB, REPO }) => {
  const head = ref(ci.branch), base = ref('main');
  const mb = (spawnSync(GIT, ['--git-dir', BARE, 'merge-base', base, head], { encoding: 'utf8' }).stdout || '').trim();
  const red = ci.mode === 'red' ? { status: { state: 'failure', statuses: [] }, runs: [{ id: 900, run_attempt: 1, status: 'completed', conclusion: 'failure' }] } : {};
  let W = greenWorld(red);
  if (ci.mode === 'red') { W.check_runs[0].conclusion = 'failure'; W.jobs['900-1'][0].conclusion = 'failure'; W.jobs['900-1'][0].steps[0].conclusion = 'failure'; }
  W = JSON.parse(JSON.stringify(W).split(HEAD).join(head).split(BASE).join(base).split(MB).join(mb).split(REPO).join(${JSON.stringify(REPO_SLUG)}));
  const pr = st.prs.find((x) => x.headRefName === ci.branch);
  W.pr.number = pr ? pr.number : 0; W.pr.head.ref = ci.branch;
  W.gh_auth = ci.auth; W.rate_limit = ci.rateLimit; // ASTF-175: the diagnosis reads (gh auth status, rate_limit)
  const live = path.join(R, 'ci-live.json'); fs.writeFileSync(live, JSON.stringify(W));
  const r = fakeGh(live)(a); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status ?? 1;
});
`;

/**
 * A one-ticket wave (T-1, plus an optional independent peer T-2) on the REAL engine, supervised by the real tick. T-1's work tree is the
 * fixture repository on BRANCH, its origin a bare repository; `github: true` makes origin github.com/acme/widget (publication target).
 * The reviewer stub answers each leg with the artifact the test placed for `<ticket>-<leg>-<kind>` (the model's only work); with none it
 * answers an unusable reply (never a silent PASS).
 */
function acceptanceWave(t, { nodes = RED_NODES, behaviour = { r: { write: { 'spec/red.test.mjs': RED_SPEC } }, impl: { write: { 'src/impl.mjs': IMPL_V2 } } },
  base = { 'src/impl.mjs': IMPL_V1 }, testCommands = { proof: PASS_CMD, unit: RED_TAP }, publication = 'pull_request', github = true, ci = { mode: 'green', garbage: 0 }, peer = false, now, config = {} } = {}) {
  const fx = fixture(t, { commit: true, nodes, behaviour: { ...behaviour, b: { write: { 'src/b.txt': 'b1\n' } } },
    config: { modelMap: MODELS, width: 1, base: 'main', pinnedBase: { remote: 'origin' }, succession: { version: 1 }, redEnvironment: { setup: [] }, testCommands, ...config } });
  for (const [p, c] of Object.entries(base)) { mkdirSync(join(fx.repo, dirname(p)), { recursive: true }); writeFileSync(join(fx.repo, p), c); }
  const o = withOrigin(fx, github ? { github: REPO_SLUG } : {});
  o.feature('HEAD', BRANCH);
  spawnSync(REAL_GIT, ['--git-dir', o.origin, 'config', 'core.logAllRefUpdates', 'always']); // every remote ref update is in its reflog
  o.git('config', 'user.name', 't'); o.git('config', 'user.email', 't@example.com');
  writeFileSync(join(fx.root, 'bin', 'gh'), GH(fx.root, o.origin, REAL_GIT, pathToFileURL(join(HERE, 'merge-ops.test-helper.mjs')).href), { mode: 0o755 });
  writeFileSync(join(fx.root, 'ci.json'), JSON.stringify({ branch: BRANCH, ...ci }));
  const init = fx.cli('init', { dag: fx.dagFile });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const tickets = [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch: BRANCH, deps: [], dep_mode: 'merged', resources: [] }];
  let other = null;
  if (peer) { // an independent ticket in its own repository, initialized by the supervisor from its committed DAG
    other = fixture(t, { commit: true, nodes: [{ id: 'b', writes: ['src/b.txt'] }], behaviour: {},
      config: { modelMap: MODELS, width: 1, base: 'main', candidateExclusions: ['.specs/plans/T-2.md', 'session-log.md'], testCommands: { proof: PASS_CMD } } });
    const sh = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: other.repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    writeFileSync(join(other.repo, '.specs', 'plans', 'T-2.md'), readFileSync(other.planFile));
    writeFileSync(join(other.repo, '.specs', 'plans', 'T-2.dag.json'), readFileSync(other.dagFile));
    sh('add', '-A'); sh('commit', '-q', '-m', 'T-2 base');
    sh('checkout', '-q', '-b', 'feature/T-2'); // its own ticket branch (publication pushes only a branch carrying the ticket key); its base is main
    other.branch = sh('rev-parse', '--abbrev-ref', 'HEAD');
    other.ticket = ({ key: 'T-2', plan: '.specs/plans/T-2.md', run_id: 'run-1', worktree: other.repo, branch: other.branch, deps: [], dep_mode: 'merged', resources: [], dag: '.specs/plans/T-2.dag.json' });
  }
  if (other && peer !== 'late') tickets.push(other.ticket);
  const manifest = { schema: 'ship-ticket-wave-v1', wave_id: 'W-A', endpoint: 'SHIP_READY', heavy_slots: 2, review_routes: [CODEX_ROUTE], ...(publication ? { publication } : {}), tickets };
  const D = 'sha256:' + '5'.repeat(64);
  const arts = join(fx.root, 'arts');
  mkdirSync(arts, { recursive: true });
  const agent = join(fx.root, 'agent.cjs');
  writeFileSync(agent, `const fs = require('node:fs'); let p = ''; process.stdin.on('data', (c) => { p += c; }); process.stdin.on('end', () => {
    const leg = /leg (\\w+)/.exec(p)?.[1] || 'other', kind = /# ship-ticket (\\w+) review/.exec(p)?.[1] || 'other', tk = /ticket (\\S+?),/.exec(p)?.[1] || /analysis: (\\S+)/.exec(p)?.[1] || 'unknown';
    fs.appendFileSync(${JSON.stringify(join(arts, 'calls.log'))}, tk + ' ' + leg + ' ' + kind + '\\n');
    // the verdict the test placed for this exact candidate (a unit review: only that), else for the ticket's leg
    const cand = /candidate (\\S+?)\\./.exec(p)?.[1], unit = p.includes('This is the review of UNIT');
    const f = [${JSON.stringify(arts)} + '/' + tk + '-' + cand + '-' + leg + '-' + kind + '.json', ...(unit ? [] : [${JSON.stringify(arts)} + '/' + tk + '-' + leg + '-' + kind + '.json'])].find((x) => fs.existsSync(x)) || '/nonexistent';
    const out = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : JSON.stringify({ unusable: 'no artifact was placed for ' + tk + ' ' + leg + ' ' + kind });
    process.stdout.write(process.argv[2] === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: out } }) + '\\n'
      : JSON.stringify({ type: 'result', is_error: false, result: out })); });`);
  const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
    admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [agent, plan.provider], shell: false }), ...(now ? { now } : {}) };
  const opts = { manifestPath: join(fx.root, 'W-A.wave.json'), stateDir: join(fx.root, 'journal') };
  const jfile = join(opts.stateDir, 'W-A', 'journal.json');
  const J = () => JSON.parse(readFileSync(jfile, 'utf8'));
  const launched = () => { try { return Object.values(J().ops).filter((x) => x.pgid); } catch { return []; } };
  // teardown (registered after the fixtures' removal hooks, so it runs first): no launched group outlives the test
  t.after(() => { for (const x of launched()) try { process.kill(-x.pgid, 'SIGKILL'); } catch { /* gone */ } });
  const quiet = async () => { for (const x of launched()) if (x.kind === 'launch' && x.state !== 'recorded') await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id); };
  const S = () => JSON.parse(readFileSync(fx.stateFile(), 'utf8'));
  /** The peer T-2's engine state (null until its init ran). */
  const S2 = () => { const f = durablePaths(other.repo, 'T-2').state; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null; };
  const ops = (key) => Object.values(J().ops).filter((x) => !key || x.ticket === key);
  const art = (key, name, v) => writeFileSync(join(arts, `${key}-${name}.json`), JSON.stringify(v));
  const artC = (key, cand, name, v) => writeFileSync(join(arts, `${key}-${cand}-${name}.json`), JSON.stringify(v));
  let last = null;
  /** Tick (the run's pinned supervisor copy) and wait until no launched op runs; stops when `until(J, out)` holds; bounded by `max` ticks. */
  const run = async (until, max = 40) => {
    for (let i = 0; i < max; i++) {
      const r = await (await fx.runModule('supervisor.mjs')).tick(opts, deps);
      last = r.out;
      await quiet();
      if (until(J(), r.out)) return r.out;
    }
    const gates = existsSync(fx.stateFile()) ? S().events.filter((e) => e.type === 'GATE').slice(-8).map((e) => [e.gate, e.ok, e.code]) : 'no engine state';
    throw new Error(`not reached: ${JSON.stringify({ last, blocked: J().blocked, ship_ready: J().ship_ready, gates, ops: ops().map((x) => [x.op_id, x.state, x.result?.outcome ?? null, x.result?.cause ?? null]) })}`);
  };
  /** Ticks in child processes (the pinned supervisor) until one SIGKILLs itself at the first hit of boundary `kill`. -> killed? */
  const driver = join(fx.root, 'kill-tick.mjs'), killed = join(fx.root, 'killed');
  writeFileSync(driver, `import { readFileSync, writeFileSync } from 'node:fs';
const c = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const sup = await import(c.url);
const hit = (b) => { if (b === c.kill) { writeFileSync(c.killed, b); process.kill(process.pid, 'SIGKILL'); } };
const deps = { verifyWave: () => ({ ok: true, digest: c.D }), readManifest: () => ({ ok: true, manifest: c.manifest, digest: c.D, problems: [] }),
  admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: c.env, verifySubscription: () => true,
  agentSpec: (plan) => ({ file: process.execPath, args: [c.agent, plan.provider], shell: false }), hooks: { boundary: async (b) => hit(b) } };
const r = await sup.tick(c.opts, deps);
process.stdout.write(JSON.stringify(r.out));
`);
  const killTick = async (kill, max = 12) => {
    const cfg = join(fx.root, 'kill-tick.json');
    rmSync(killed, { force: true });
    writeFileSync(cfg, JSON.stringify({ url: fx.moduleUrl('supervisor.mjs'), kill, killed, D, manifest, env: fx.env, agent, opts }));
    for (let i = 0; i < max && !existsSync(killed); i++) {
      const r = spawnSync(process.execPath, [driver, cfg], { encoding: 'utf8', env: fx.env, timeout: 120000 });
      assert.ok(r.status === 0 || r.signal === 'SIGKILL', `kill tick: ${r.status} ${r.signal} ${r.stderr}`);
      await quiet();
    }
    return existsSync(killed);
  };
  /** The engine candidate the work tree would have with `files` written (restored after): the reviewed candidate, predicted. */
  const predicted = (files, f = fx, exclude = '.specs/plans/T-1.md') => {
    const saved = Object.fromEntries(Object.keys(files).map((p) => [p, existsSync(join(f.repo, p)) ? readFileSync(join(f.repo, p)) : null]));
    for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(f.repo, p)), { recursive: true }); writeFileSync(join(f.repo, p), c); }
    const r = spawnSync(process.execPath, [join(HERE, 'candidate-id.mjs'), '--repo', f.repo, '--base', 'HEAD', '--exclude', exclude, '--exclude', 'session-log.md'], { encoding: 'utf8' });
    for (const [p, b] of Object.entries(saved)) if (b === null) rmSync(join(f.repo, p)); else writeFileSync(join(f.repo, p), b);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).candidate_id;
  };
  /** Script the three legs of the original review `rx` of `key` to PASS candidate `cand` (stamped as the launch stamps them). */
  const passingReview = (key, rx, cand, rows) => {
    const primary = { ...primaryReview(cand, { outcome: 'PASS' }), ...(rows ? { deviation_rows: rows } : {}) };
    art(key, 'primary-original', primary);
    art(key, 'second-original', secondOpinion(cand));
    art(key, 'reconcile-original', { kind: 'original', review_execution: rx, primary: { ...primary, reviewer_identity: 'claude:claude-strong-x' },
      second_opinion: { ...secondOpinion(cand), route: 'codex:codex-strong-5', reviewer_identity: 'codex:codex-strong-5' }, reconciliation: { dispositions: [] } });
    return cand;
  };
  const ghCalls = () => (existsSync(join(fx.root, 'gh-calls.jsonl')) ? readFileSync(join(fx.root, 'gh-calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const prs = () => (existsSync(join(fx.root, 'gh.json')) ? JSON.parse(readFileSync(join(fx.root, 'gh.json'), 'utf8')).prs : []);
  const ciState = () => JSON.parse(readFileSync(join(fx.root, 'ci.json'), 'utf8'));
  const setCi = (patch) => writeFileSync(join(fx.root, 'ci.json'), JSON.stringify({ ...ciState(), ...patch }));
  const remoteRef = (ref) => spawnSync(REAL_GIT, ['--git-dir', o.origin, 'rev-parse', '--verify', '--quiet', ref], { encoding: 'utf8' }).stdout.trim() || null;
  const reflog = (ref) => spawnSync(REAL_GIT, ['--git-dir', o.origin, 'reflog', 'show', '--format=%H', ref], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
  const remoteShow = (spec) => spawnSync(REAL_GIT, ['--git-dir', o.origin, 'show', spec], { encoding: 'utf8' });
  const up = join(fx.root, 'upstream');
  const ug = (...a) => { const r = spawnSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@example.com', ...a], { cwd: up, encoding: 'utf8' }); assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  /** Another developer merges `files` into origin/main. -> the new tip. */
  const land = (files) => {
    ug('pull', '-q', 'origin', 'main');
    for (const [p, c] of Object.entries(files)) { mkdirSync(join(up, dirname(p)), { recursive: true }); writeFileSync(join(up, p), c); ug('add', p); }
    ug('commit', '-q', '-m', 'another change lands on main'); ug('push', '-q', 'origin', 'HEAD:refs/heads/main');
    return ug('rev-parse', 'HEAD');
  };
  /** A late peer joins the wave now (the manifest the supervisor reads is this object): it starts while T-1 is mid-flight. */
  const addPeer = () => { if (!manifest.tickets.some((x) => x.key === 'T-2')) manifest.tickets.push(other.ticket); };
  return { fx, o, other, addPeer, deps, opts, manifest, J, S, S2, ops, art, artC, land, run, killTick, predicted, passingReview, ghCalls, prs, ciState, setCi, remoteRef, reflog, remoteShow, arts };
}

const PUBLISH = new Set(['commit', 'push', 'pr']);
const pubOps = (w, key = 'T-1') => w.ops(key).filter((x) => x.spec_kind === 'publish' && PUBLISH.has(x.op));
const validations = (w, key = 'T-1') => w.ops(key).filter((x) => x.op === 'merge.validate');
const call = (c) => `${c[0]} ${c[1]}`;
const merges = (w) => w.ghCalls().filter((c) => call(c) === 'pr merge').length;

// ------------------------------------------------------------------------------------------------- T1: the whole single-task journey

test('ASTF-175 BRD 24.4 Single Task + Manual Delivery + Publication (9.3, 24.6, 24.7): approved plan -> worker bytes -> RED/GREEN -> primary and second-opinion review -> one push, one PR -> CI read green for the exact head -> SHIPPED awaiting the owner (never merged); a kill -9 mid-publication and a restart keep the same op ids and add no effect', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = acceptanceWave(t);
  const base = w.o.sha('HEAD');
  const cand = w.passingReview('T-1', 'rx-1', w.predicted(RED_DONE));
  // BUILD -> RED -> GREEN -> REVIEW -> PROVE -> SHIP_READY -> the SHIP commit, all issued by the supervisor; stop once the commit is recorded
  await w.run((J) => pubOps(w).some((x) => x.op === 'commit' && x.state === 'recorded'), 60);
  const S0 = w.S();
  assert.ok(S0.gates.red.r, 'RED was proven on node r (its spec failed before the implementation)');
  assert.deepEqual([S0.nodes.r.state, S0.nodes.impl.state], ['done', 'done'], 'both BUILD nodes done');
  assert.deepEqual(S0.review_chain.map((r) => [r.review_execution, r.kind, r.outcome, r.candidate_id, r.second_opinion_route, r.second_opinion_outcome]),
    [['rx-1', 'original', 'PASS', cand, 'codex:codex-strong-5', 'PASS']], 'one original review: primary PASS and an independent second-opinion PASS, on the exact candidate');
  assert.deepEqual([S0.local_proof.candidate_id, S0.ship_ready.candidate_id], [cand, cand], 'proof and SHIP_READY on the reviewed candidate');
  assert.ok(S0.local_proof.commands.every((c) => c.result === 'pass' && c.exit_code === 0), 'GREEN: every proof command passed');
  // kill -9 the next tick right after it releases a launched op (the push or the PR child), then restart from the journal
  const before = new Map(w.ops().map((x) => [x.op_id, `${x.op}:${x.gen}`]));
  assert.equal(await w.killTick('after-release'), true, 'a tick was SIGKILLed after releasing an op');
  const atKill = new Map(w.ops().map((x) => [x.op_id, `${x.op}:${x.gen}`]));
  const inFlight = w.ops().filter((x) => !before.has(x.op_id) || x.state !== 'recorded').filter((x) => x.state !== 'recorded');
  assert.ok(inFlight.some((x) => x.spec_kind === 'publish' || x.op === 'merge.validate'), `the kill left a publication or CI op in flight: ${JSON.stringify(w.ops().map((x) => [x.op, x.state]))}`);
  await w.run((J) => Boolean(J.ship_ready['T-1']), 60);
  const J = w.J();
  // the same op ids survive the crash, with the same identity; no op was replayed under a new id
  for (const [id, sig] of atKill) assert.equal(J.ops[id] && `${J.ops[id].op}:${J.ops[id].gen}`, sig, `op ${id} survives the restart unchanged`);
  for (const [id] of before) assert.ok(J.ops[id], `op ${id} recorded before the kill is kept`);
  assert.deepEqual(pubOps(w).map((x) => x.op).sort(), ['commit', 'pr', 'push'], 'exactly one commit, one push and one PR op (no replay under a new id)');
  assert.ok(pubOps(w).every((x) => x.state === 'recorded' && x.result?.outcome === 'published'), JSON.stringify(pubOps(w).map((x) => [x.op, x.state, x.result])));
  // the external effects, counted exactly
  const head = w.o.sha('HEAD');
  assert.equal(w.remoteRef(`refs/heads/${BRANCH}`), head, 'the remote branch is the SHIP commit');
  assert.deepEqual(w.reflog(`refs/heads/${BRANCH}`), [head], 'the remote ref was updated exactly once (one push landed)');
  assert.equal(w.o.git('rev-list', '--count', `${base}..${head}`), '1', 'one SHIP commit above the base');
  assert.equal(w.remoteShow(`${head}:spec/red.test.mjs`).stdout, RED_SPEC, 'the pushed commit carries the RED spec bytes');
  assert.equal(w.remoteShow(`${head}:src/impl.mjs`).stdout, IMPL_V2, 'the pushed commit carries the GREEN implementation bytes');
  const changed = w.o.git('diff', '--name-only', base, head).split('\n').filter(Boolean).sort();
  assert.deepEqual(changed.filter((p) => !p.startsWith('.specs/') && p !== 'session-log.md'), ['spec/red.test.mjs', 'src/impl.mjs'], `the delivered change is the approved writes only: ${changed}`);
  assert.deepEqual(w.prs().map((p) => [p.number, p.headRefName, p.headRefOid, p.baseRefName, p.state]), [[100, BRANCH, head, 'main', 'OPEN']], 'exactly one PR, on the pushed head');
  const calls = w.ghCalls().map(call);
  assert.equal(calls.filter((c) => c === 'pr create').length, 1, 'one PR create attempt');
  assert.equal(merges(w), 0, 'the Factory never merges under Owner Merge');
  assert.ok(w.ghCalls().filter((c) => c[0] === 'api').some((c) => c.at(-1).includes(`/commits/${head}/check-runs`)), 'CI was read for the exact pushed head');
  // the closure: the Owner Merge hand-off, SHIPPED on green CI of the exact head
  const rec = J.ship_ready['T-1'];
  assert.deepEqual([rec.merge, rec.shipped, rec.validation], ['awaiting_owner_merge', true, { failures: [] }], JSON.stringify(rec));
  assert.deepEqual([rec.publication.pushed.oid, rec.publication.pr.number], [head, 100]);
  assert.equal(validations(w).length, 1, 'one CI validation of the head');
  assert.deepEqual(J.blocked, {});
  // a later tick (a restart of the entry) adds no op and no effect
  const n = Object.keys(J.ops).length;
  await w.run(() => true, 1);
  assert.deepEqual([Object.keys(w.J().ops).length, w.reflog(`refs/heads/${BRANCH}`).length, w.prs().length, w.ghCalls().filter((c) => call(c) === 'pr create').length], [n, 1, 1, 1], 'nothing repeats');
});

test('ASTF-175 BRD 24.4 Manual Delivery negative control (24.6 verification failures): CI red for the exact pushed head never reaches SHIPPED and never merges', { skip: SKIP, timeout: 900000 }, async (t) => {
  let clock = 1_000_000_000;
  const w = acceptanceWave(t, { ci: { mode: 'red', garbage: 0 }, now: () => (clock += 10 * 60_000) }); // pacing is virtual: never a real wait
  w.passingReview('T-1', 'rx-1', w.predicted(RED_DONE));
  await w.run((J) => validations(w).some((x) => x.state === 'recorded'), 60);
  // keep ticking: the red head is routed to CI recovery (its diagnosis), never SHIPPED; stop once recovery has recorded a diagnosis attempt
  await w.run((J) => Boolean(J.blocked['T-1']) || Boolean(J.ship_ready['T-1']) || w.ops('T-1').some((x) => x.op === 'ci.diagnose' && x.state === 'recorded'), 30);
  assert.ok(w.ops('T-1').some((x) => x.op === 'ci.diagnose') || Boolean(w.J().blocked['T-1']), 'the red head is routed to CI recovery');
  for (let i = 0; i < 5; i++) await w.run(() => true, 1); // and stays undelivered while recovery continues
  const J = w.J(), rec = J.ship_ready['T-1'];
  assert.notEqual(rec?.shipped, true, `red CI is never SHIPPED: ${JSON.stringify(rec)}`);
  const v = validations(w).find((x) => x.state === 'recorded');
  assert.ok(v.result.failures.some((f) => f.code === 'ci_failed' && f.kind === 'hard'), `the red is read as a hard CI failure: ${JSON.stringify(v.result.failures)}`);
  assert.equal(merges(w), 0, 'no merge');
  assert.equal(w.prs().length, 1, 'one PR (the red head stays published, never re-created)');
  assert.equal(w.reflog(`refs/heads/${BRANCH}`).length, 1, 'one push');
});

test('ASTF-175 BRD 24.4 Independent Review negative control (24.7): a review of a DIFFERENT candidate never authorizes publication: zero push, zero PR, no SHIP_READY', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = acceptanceWave(t);
  const wrong = w.predicted({ ...RED_DONE, 'src/impl.mjs': 'export const value = () => 3;\n' });
  assert.notEqual(wrong, w.predicted(RED_DONE));
  w.passingReview('T-1', 'rx-1', wrong);
  const out = await w.run((J, o) => Boolean(J.blocked['T-1']) || Boolean(o.tickets?.['T-1']?.parked) && w.ops('T-1').some((x) => x.op === 'review.primary' && x.state === 'recorded'), 40);
  const S = w.S();
  const refusal = { parked: out.tickets?.['T-1'] ?? null, blocked: w.J().blocked['T-1'] ?? null, gates: S.events.filter((e) => e.type === 'GATE' && e.ok === false).map((e) => e.code) };
  assert.ok(refusal.gates.includes('stale_candidate') && refusal.parked?.parked === 'gate_refused', `refused for the candidate mismatch itself (stale_candidate), not for a malformed artifact: ${JSON.stringify(refusal)}`);
  assert.equal(S.ship_ready, undefined, 'no SHIP_READY');
  assert.ok(!S.review_chain.some((r) => r.outcome === 'PASS'), `no review PASS was accepted: ${JSON.stringify(S.review_chain)}`);
  assert.equal(pubOps(w).length, 0, 'no publication op');
  assert.equal(w.remoteRef(`refs/heads/${BRANCH}`), null, 'nothing pushed');
  assert.deepEqual([w.prs().length, w.ghCalls().filter((c) => call(c) === 'pr create').length], [0, 0], 'no PR');
});

// ------------------------------------------------------------------------------------------------- T2: ASTF-168 host-entry case (unreadable CI status)

/** A world whose CI status read answers malformed bytes `n` times while the remote jobs are already terminal green; a peer runs meanwhile. */
async function unreadableCi(t, n) {
  let clock = 1_000_000_000;
  const w = acceptanceWave(t, { ci: { mode: 'green', garbage: n }, peer: 'late', now: () => (clock += 10 * 60_000) }); // pacing is virtual: never a real wait
  w.passingReview('T-1', 'rx-1', w.predicted(RED_DONE));
  await w.run((J) => validations(w).some((x) => x.state === 'recorded'), 60);
  w.addPeer(); // the independent ticket starts only now, after the first unreadable CI read
  return w;
}

test('ASTF-175 BRD 24.6 External integration failure (ASTF-168 host entry): a CI status read whose output is not JSON is named unreadable (not pending), never authorizes delivery or a merge, and an independent task keeps running', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = await unreadableCi(t, 1000);
  for (let i = 0; i < 6; i++) await w.run(() => true, 1);
  const v = validations(w).filter((x) => x.state === 'recorded');
  assert.ok(v.length >= 1);
  for (const x of v) {
    const codes = x.result.failures.map((f) => f.code);
    assert.ok(codes.includes('ci_unreadable'), `the unreadable read is named as such: ${codes}`);
    assert.ok(!codes.includes('ci_runs_in_progress'), `never read as CI in progress: ${codes}`);
  }
  assert.notEqual(w.J().ship_ready['T-1']?.shipped, true, 'never SHIPPED on unreadable evidence');
  assert.equal(merges(w), 0);
  assert.ok(w.ciState().garbled >= 1, 'the status command really answered malformed output');
  assert.equal(w.S2()?.nodes?.b?.state, 'done', 'the independent ticket, started after the unreadable read, was built meanwhile');
  assert.equal(readFileSync(join(w.other.repo, 'src', 'b.txt'), 'utf8'), 'b1\n');
});

test('ASTF-175 BRD 24.6 + 24.4 Manual Delivery (ASTF-168 host entry, REQUIRED continuation): after N unreadable CI status reads, valid green evidence for the exact head continues the normal path to SHIPPED with no owner step, and the unreadable reads stay bounded', { skip: SKIP, timeout: 900000 }, async (t) => {
  const N = 2; // ASTF-175: two unparsable answers, then the ladder's changed approach reads valid evidence
  const w = await unreadableCi(t, N);
  // the status command answers malformed output N times, then valid JSON (the remote jobs were terminal green all along)
  let out = null;
  for (let i = 0; i < 30 && !(w.J().ship_ready['T-1']?.shipped === true); i++) out = await w.run(() => true, 1);
  const rec = w.J().ship_ready['T-1'];
  const reads = validations(w).map((x) => [x.gen, x.result?.outcome ?? x.state, (x.result?.failures ?? []).map((f) => f.code)]);
  assert.ok(w.ciState().garbled >= 1, 'the malformed output was really served');
  assert.ok(validations(w).length <= N + 2, `the unreadable reads are bounded: ${JSON.stringify(reads)}`);
  assert.deepEqual([rec?.merge, rec?.shipped], ['awaiting_owner_merge', true], `valid evidence continues the normal path to SHIPPED with no owner step; got record ${JSON.stringify(rec)}, CI reads ${JSON.stringify(reads)}, garbled ${w.ciState().garbled}, last tick ${JSON.stringify(out?.tickets?.['T-1'])}`);
  assert.equal(merges(w), 0);
});

/** The recorded CI validations of the PUBLISHED head (gen h<head>.v*); the head is the one the wave pushed. */
const headValidations = (w, head) => validations(w).filter((x) => x.gen.startsWith(`h${head}.v`) && x.state === 'recorded');
const pushedHead = (w) => w.remoteRef(`refs/heads/${BRANCH}`);
const approaches = (w) => headValidations(w, pushedHead(w)).map((x) => x.result?.read_approach);
/** ASTF-175: T-1 on a CI world `ci` (virtual clock: pacing never waits for real), its first validation recorded, then independent T-2 added. */
async function diagWave(t, ci) {
  let clock = 1_000_000_000;
  const w = acceptanceWave(t, { ci: { mode: 'green', garbage: 0, ...ci }, peer: 'late', now: () => (clock += 10 * 60_000) });
  w.passingReview('T-1', 'rx-1', w.predicted(RED_DONE));
  await w.run((J) => validations(w).some((x) => x.state === 'recorded'), 60);
  w.addPeer();
  return w;
}
/**
 * Tick while `cond()` holds (bounded): T-1 is never recorded or Blocked meanwhile (a failed read is never a terminal hand-off); returns the
 * tick results of T-1 (its wait causes).
 */
async function waitWhile(w, cond, max = 40) {
  const seen = [];
  for (let i = 0; i < max && cond(); i++) {
    const out = await w.run(() => true, 1);
    if (out?.tickets?.['T-1']) seen.push(out.tickets['T-1']);
    assert.deepEqual([w.J().ship_ready['T-1'], w.J().blocked['T-1']], [undefined, undefined], `never a terminal hand-off or Block: ${JSON.stringify({ rec: w.J().ship_ready['T-1'], last: seen.at(-1) })}`);
  }
  return seen;
}
/** Tick until T-1 is recorded; asserts no Block. */
async function settle(w, max = 40) {
  for (let i = 0; i < max && !w.J().ship_ready['T-1'] && !w.J().blocked['T-1']; i++) await w.run(() => true, 1);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  return w.J().ship_ready['T-1'];
}
const built = (w) => w.S2()?.nodes?.b?.state === 'done';
async function peerBuilt(w) { for (let i = 0; i < 20 && !built(w); i++) await w.run(() => true, 1); assert.ok(built(w), 'the independent ticket was built'); }
const shipped = (rec) => assert.deepEqual([rec?.merge, rec?.shipped], ['awaiting_owner_merge', true], `continued to SHIPPED with no owner step: ${JSON.stringify(rec)}`);
const named = (seen) => seen.some((x) => x.cause === 'external_prerequisite' && typeof x.action === 'string');

test('ASTF-175 BRD 24.6 (PO 2026-12-09) credentials: a CI read refused with HTTP 401 is diagnosed `credentials`: a NAMED wait (external_prerequisite, the owner action), re-read on a slow back-off, never a terminal hand-off; once credentials are restored the run resumes to SHIPPED with no owner step', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = await diagWave(t, { fail: 1000, failErr: 'gh: Bad credentials (HTTP 401)' });
  const seen = await waitWhile(w, () => w.ciState().failed < 4);
  const rec0 = w.J().ci_recovery['T-1'];
  assert.deepEqual([rec0.class, rec0.external_prerequisite?.class], ['credentials', 'credentials'], JSON.stringify(rec0));
  assert.match(rec0.external_prerequisite.action, /authenticate gh/);
  assert.ok(named(seen), `the wait the owner sees is named: ${JSON.stringify(seen.at(-1))}`);
  w.setCi({ fail: 0 }); // the owner restores the credentials: nothing else
  shipped(await settle(w));
  assert.equal(merges(w), 0);
  await peerBuilt(w);
});

test('ASTF-175 BRD 24.6 availability recovery (connectivity): while EVERY gh api call fails (rate_limit unreachable) T-1 waits, diagnosed unreachable, with no count bound and no hand-off, and the independent T-2 is built WHILE that wait is active; when the connection returns T-1 resumes to SHIPPED by itself', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = await diagWave(t, { outage: 1000, failErr: 'dial tcp: lookup api.github.com: no such host' });
  await waitWhile(w, () => !built(w) || w.ciState().failed < 6);
  assert.ok(built(w) && w.J().ship_ready['T-1'] === undefined, 'T-2 was built while T-1 still waited');
  const rec0 = w.J().ci_recovery['T-1'];
  assert.deepEqual([rec0.code, rec0.class, rec0.external_prerequisite], ['github_unreadable', 'unreachable', null], JSON.stringify(rec0));
  assert.ok(rec0.checks >= 5, `the read count is telemetry only: ${rec0.checks}`);
  w.setCi({ outage: 0 });
  shipped(await settle(w));
  assert.equal(merges(w), 0);
});

test('ASTF-175 BRD 24.6 availability recovery: an exhausted rate limit waits as rate_limited while T-2 is built, then resumes to SHIPPED by itself', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = await diagWave(t, { fail: 1000, failErr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)', rateLimit: 'exhausted' });
  await waitWhile(w, () => !built(w) || w.ciState().failed < 3);
  assert.ok(built(w) && w.J().ship_ready['T-1'] === undefined, 'T-2 was built while T-1 still waited');
  assert.equal(w.J().ci_recovery['T-1'].class, 'rate_limited', JSON.stringify(w.J().ci_recovery['T-1']));
  w.setCi({ fail: 0, rateLimit: null });
  shipped(await settle(w));
  assert.equal(merges(w), 0);
});

test('ASTF-175 BRD 24.6 approach ladder: an answer that stays unparsable is read normally, again, then ONCE through the changed approach (same paginated read, explicit headers), then a NAMED wait with the evidence (endpoint, raw answer, signature); when the answer becomes readable the run resumes to SHIPPED with no owner step', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = await diagWave(t, { garbage: 1000 });
  const seen = await waitWhile(w, () => w.ciState().garbled < 5);
  assert.deepEqual(approaches(w).slice(0, 4), ['normal', 'normal', 'alternate', 'normal'], 'the changed approach was tried exactly once before the named wait');
  assert.ok(!approaches(w).slice(3).includes('alternate'), `no second changed approach: ${approaches(w)}`);
  const ep = w.J().ci_recovery['T-1'].external_prerequisite;
  assert.equal(ep?.class, 'read_specific', JSON.stringify(w.J().ci_recovery['T-1']));
  assert.match(ep.action, /stays unreadable although gh is authenticated/);
  assert.ok(ep.evidence.some((e) => /check-runs/.test(e.endpoint) && /"status": "compl/.test(e.response) && /not_json/.test(e.reason)), JSON.stringify(ep.evidence));
  assert.ok(named(seen), 'the wait is named');
  w.setCi({ garbage: 0 });
  shipped(await settle(w));
  assert.equal(merges(w), 0);
  await peerBuilt(w);
});

test('ASTF-175 BRD 24.6 approach ladder: an answer unparsable only without the explicit API headers clears with the changed approach and the ticket continues to SHIPPED with no owner step', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = await diagWave(t, { garbage: 1000, plainOnly: true });
  shipped(await settle(w));
  assert.deepEqual(approaches(w), ['normal', 'normal', 'alternate']);
  assert.equal(merges(w), 0);
  await peerBuilt(w);
});

test('ASTF-175 BRD 24.6 approach ladder: a signature NEVER SEEN before is progress and restarts the ladder (parse failure twice, then a 404 of this read twice, then the changed approach answers): SHIPPED, no named wait', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = await diagWave(t, { seq: ['garbage', 'garbage', 'e404', 'e404', 'ok'] });
  shipped(await settle(w));
  assert.deepEqual(w.ciState().served, ['garbage', 'garbage', 'e404:hdr', 'e404', 'ok:hdr'], 'each answer was served to the expected approach');
  assert.deepEqual(approaches(w), ['normal', 'normal', 'alternate', 'normal', 'alternate'], 'the ladder restarted on the new signature');
  assert.equal(merges(w), 0);
  await peerBuilt(w);
});

test('ASTF-175 BRD 24.6 approach ladder: ALTERNATING known signatures are no progress: the changed approach IS attempted and the ladder reaches the named wait; it resumes when the answer reads', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = await diagWave(t, { seq: ['garbage', 'e404', 'garbage', 'e404', 'garbage', 'e404'] });
  const seen = await waitWhile(w, () => (w.ciState().seq || []).length > 0);
  assert.deepEqual(approaches(w).slice(0, 4), ['normal', 'normal', 'normal', 'alternate'], `S1, S2 are new; the repeat of S1 advances to the changed approach: ${approaches(w)}`);
  assert.equal(w.J().ci_recovery['T-1'].external_prerequisite?.class, 'read_specific', 'alternation did not reset the ladder');
  assert.ok(named(seen));
  shipped(await settle(w)); // the scripted failures are spent: the read works
  assert.equal(merges(w), 0);
  await peerBuilt(w);
});

test('ASTF-175 BRD 24.6 (PO 2026-12-09: a failed PR read is not the owner\'s): a PR read failing with HTTP 503 waits (provider_unavailable) and resumes; a 401 on the PR read is a named credentials wait that resumes once restored', { skip: SKIP, timeout: 900000 }, async (t) => {
  await t.test('HTTP 503: a wait, then SHIPPED', async (t) => {
    const w = await diagWave(t, { prFail: 3, failErr: 'gh: HTTP 503: Service Unavailable (https://api.github.com/)' });
    await waitWhile(w, () => w.ciState().prFailed < 3);
    const rec0 = w.J().ci_recovery['T-1'];
    assert.deepEqual([rec0.class, /pr_unreadable \[exit 1: HTTP 503\]/.test(rec0.reason)], ['provider_unavailable', true], JSON.stringify(rec0));
    shipped(await settle(w));
    assert.equal(merges(w), 0);
    await peerBuilt(w);
  });
  await t.test('HTTP 401: a named wait, then restored', async (t) => {
    const w = await diagWave(t, { prFail: 1000, failErr: 'gh: Bad credentials (HTTP 401)' });
    const seen = await waitWhile(w, () => w.ciState().prFailed < 3);
    assert.equal(w.J().ci_recovery['T-1'].external_prerequisite?.class, 'credentials', JSON.stringify(w.J().ci_recovery['T-1']));
    assert.ok(named(seen));
    w.setCi({ prFail: 0 });
    shipped(await settle(w));
    assert.equal(merges(w), 0);
    await peerBuilt(w);
  });
});

// ------------------------------------------------------------------------------------------------- T4: ASTF-168 recovery with an independent task

test('ASTF-175 BRD 24.6 Interrupted execution + 24.4 Parallel Execution (ASTF-168): a drive and its worker SIGKILLed mid-build are recovered and the killed ticket COMPLETES its build to SHIP_READY, while an independent ticket continues to SHIP_READY meanwhile; no owner step', { skip: SKIP, timeout: 900000 }, async (t) => {
  const w = acceptanceWave(t, { nodes: [{ id: 'a', writes: ['src/a.txt'] }], behaviour: { a: { hang: true } }, base: {}, testCommands: { proof: PASS_CMD }, publication: null, github: false, peer: true });
  const runs = (id) => w.fx.runs(id).length;
  // the killed ticket's reviewed candidate, and the peer's, are scripted up front (each ticket its own artifacts)
  const cand1 = w.passingReview('T-1', 'rx-1', w.predicted({ 'src/a.txt': 'a1\n' }));
  const cand2 = w.passingReview('T-2', 'rx-1', w.predicted({ 'src/b.txt': 'b1\n' }, w.other, '.specs/plans/T-2.md'));
  await (await w.fx.runModule('supervisor.mjs')).tick(w.opts, w.deps); // T-1's drive (its worker hangs); T-2's init
  await waitFor(() => { try { return w.S().attempts.some((x) => x.pgid && x.status === 'launched'); } catch { return false; } }, 'the worker launched', { ms: 60000 });
  const drive = w.ops('T-1').find((x) => x.op === 'drive'), worker = w.S().attempts.find((x) => x.status === 'launched');
  for (const g of [drive.pgid, worker.pgid]) try { process.kill(-g, 'SIGKILL'); } catch { /* gone */ }
  await waitFor(() => !alive(worker.pgid) && !alive(drive.pgid), 'both groups gone', { ms: 30000 });
  assert.equal(runs('a'), 1, 'the killed worker ran once');
  assert.equal(existsSync(join(w.fx.repo, 'src', 'a.txt')), false, 'the killed worker wrote nothing');
  assert.notEqual(w.S().nodes.a.state, 'done', 'the build is not done at the kill');
  w.fx.behave({ a: { write: { 'src/a.txt': 'a1\n' } }, b: { write: { 'src/b.txt': 'b1\n' } } });
  await w.run(() => Boolean(w.S().ship_ready) && Boolean(w.S2()?.ship_ready), 60);
  const S1 = w.S(), S2 = w.S2();
  assert.equal(S1.nodes.a.state, 'done', 'the killed ticket completed its build');
  assert.equal(readFileSync(join(w.fx.repo, 'src', 'a.txt'), 'utf8'), 'a1\n', 'with the worker\'s bytes');
  assert.equal(runs('a'), 2, 'the lost node ran exactly once more (one recovery, no duplicate)');
  assert.ok(!S1.attempts.some((x) => x.status === 'launched'), 'no attempt left live');
  assert.deepEqual([S1.ship_ready.candidate_id, S2.ship_ready.candidate_id], [cand1, cand2], 'both reach SHIP_READY on their reviewed candidates');
  assert.equal(readFileSync(join(w.other.repo, 'src', 'b.txt'), 'utf8'), 'b1\n');
  assert.equal(runs('b'), 1, 'the independent ticket built once');
  assert.deepEqual(w.J().blocked, {}, 'no owner step: nothing Blocked');
});

// ------------------------------------------------------------------------------------------------- T3: ASTF-203 with opt-in UNITS

test('ASTF-175 BRD 24.4 Single Task + 24.6 Verification failures (ASTF-203, opt-in units): after SHIP_READY the base moves and breaks the repository\'s own check; the Factory corrects it as a further generation, the unit follows the base move with fresh evidence, proof and review are fresh on the corrected candidate, the earlier review never authorizes delivery, an independent ticket keeps running; no owner step', { skip: SKIP, timeout: 900000 }, async (t) => {
  // once main carries docs/rule.txt, the task's file must name the rule (the repository's own check, run as the unit check and the proof)
  const CHECK = { cmd: process.execPath, args: ['-e', "const fs=require('fs');if(fs.existsSync('docs/rule.txt')&&!fs.readFileSync('src/a.txt','utf8').includes('rule')){console.log('not ok 1 - rule');process.exit(1)}"] };
  let clock = 1_000_000_000;
  const w = acceptanceWave(t, { nodes: [{ id: 'a', writes: ['src/a.txt'], unit: 'u1', checks: ['unit'], acceptance: ['AC1'] }], behaviour: { a: { write: { 'src/a.txt': 'a1\n' } } }, base: {},
    testCommands: { proof: CHECK, unit: CHECK }, config: { unitReview: true, acceptanceIds: ['AC1'] }, github: false, peer: 'late', now: () => (clock += 10 * 60_000) });
  const evidence = () => { const u = w.fx.cli('status').out?.units?.u1; return u?.state === 'verified' ? u.evidence.id : null; };
  const unitReviewed = new Set();
  const placeUnit = () => { const e = evidence(); if (e && !unitReviewed.has(e)) { unitReviewed.add(e); w.artC('T-1', e, 'primary-original', primaryReview(e)); } };
  const first = w.passingReview('T-1', 'rx-1', w.predicted({ 'src/a.txt': 'a1\n' }));
  w.passingReview('T-2', 'rx-1', w.predicted({ 'src/b.txt': 'b1\n' }, w.other, '.specs/plans/T-2.md'));
  let lastOut = null;
  const step = async (until, max) => { for (let i = 0; i < max; i++) { placeUnit(); lastOut = await w.run(() => true, 1); placeUnit(); if (until()) return true; } return false; };
  const why = () => { const S = w.S(); const st = w.fx.cli('status').out; return JSON.stringify({ out: { tickets: lastOut?.tickets, decisions: lastOut?.decisions, held: lastOut?.held, reasons: lastOut?.reasons }, status: { units: st?.units, judgments: st?.judgments, phase: st?.phase, next: st?.next, nodes: st?.nodes }, nodes: Object.fromEntries(Object.entries(S.nodes).map(([k, v]) => [k, v.state])), repairs: S.repairs, blocked: w.J().blocked, units: S.units, gens: S.succession?.generations?.map((g) => [g.kind, g.renewed]), devs: S.deviations, ship_ready: Boolean(S.ship_ready), gates: S.events.filter((e) => e.type === 'GATE').slice(-6).map((e) => [e.gate, e.ok, e.code]), ops: w.ops('T-1').slice(-8).map((x) => [x.op_id, x.state, x.result?.outcome ?? null, x.result?.cause ?? x.wait?.cause ?? null]) }); };
  assert.ok(await step(() => Boolean(w.S().ship_ready), 40), `SHIP_READY on the pinned base: ${JSON.stringify({ blocked: w.J().blocked, units: w.S().units, chain: w.S().review_chain })}`);
  const ev1 = [...unitReviewed][0];
  assert.equal(w.S().ship_ready.candidate_id, first);
  const tip = w.land({ 'docs/rule.txt': 'every a.txt names the rule\n' });
  w.addPeer(); // the independent ticket starts only now, after the base moved
  await step(() => (w.S().deviations ?? []).length > 0 || Boolean(w.J().blocked['T-1']) || lastOut?.decisions?.['T-1'] === 'failed', 40);
  assert.notEqual(lastOut?.decisions?.['T-1'], 'failed', `the unit check the base move broke must be corrected by the Factory (BRD 7.1, 17.3), never stop the run for the owner: ${why()}`);
  assert.ok((w.S().deviations ?? []).length > 0, `the Factory records a correction: ${why()}`);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  const dev = w.S().deviations[0].id;
  assert.match(dev, /^unit-check-/, 'the unit correction (not the proof correction) recorded it');
  w.fx.behave({ unknown: { write: { 'src/a.txt': 'a1 rule\n' } }, a: { write: { 'src/a.txt': 'a1 rule\n' } }, b: { write: { 'src/b.txt': 'b1\n' } } }); // the supervisor's correction brief carries no NODE= line
  const cand = w.predicted({ 'src/a.txt': 'a1 rule\n' });
  w.passingReview('T-1', 'rx-g2', cand, [{ id: dev, outcome: 'PASS', evidence: 'src/a.txt satisfies the rule' }]);
  const done = await step(() => Boolean(w.S().ship_ready) || Boolean(w.J().blocked['T-1']), 60);
  const S = w.S();
  assert.ok(done, `not reached: ${JSON.stringify({ blocked: w.J().blocked, units: S.units, gens: S.succession?.generations?.map((g) => [g.kind, g.renewed]), chain: S.review_chain.map((r) => [r.review_execution, r.outcome, r.candidate_id]) })}`);
  assert.equal(w.J().blocked['T-1'], undefined, JSON.stringify(w.J().blocked));
  assert.deepEqual(S.succession.generations.map((g) => g.kind), ['base', 'correction'], 'the base generation, then the correction generation');
  assert.deepEqual(S.review_chain.map((r) => [r.candidate_id, r.outcome]), [[first, 'PASS'], [cand, 'PASS']], 'the earlier review is history; the corrected candidate has its own');
  assert.deepEqual([S.ship_ready.candidate_id, S.local_proof.candidate_id, S.local_proof.base_commit], [cand, cand, tip], 'proof and SHIP_READY are fresh, on the corrected candidate and the moved base');
  const ev2 = evidence();
  assert.ok(ev2 && ev2 !== ev1, `the unit followed the base move with fresh verified evidence (${ev1} -> ${ev2})`);
  assert.ok(unitReviewed.has(ev2) && S.unit_reviews?.u1?.chain?.some((r) => r.outcome === 'PASS'), `the unit was reviewed on its fresh evidence: ${JSON.stringify(S.unit_reviews?.u1?.chain)}`);
  assert.equal(readFileSync(join(w.fx.repo, 'src', 'a.txt'), 'utf8'), 'a1 rule\n', 'the corrected bytes');
  assert.equal(w.S2()?.nodes?.b?.state, 'done', 'the independent ticket was built meanwhile');
  assert.equal(readFileSync(w.fx.planFile, 'utf8').match(/"event":"RETRY"/g), null, 'no RETRY (no owner step)');
});

// ------------------------------------------------------------------------------------------------- T3b: ASTF-203 unit corrections that do not progress

/**
 * The ASTF-203 opt-in units world of the test above, driven to the FIRST unit correction: SHIP_READY on the pinned base, then main gains
 * docs/rule.txt (the unit check now fails on 'a1\n'), the independent peer T-2 joins, and ticks run until the supervisor records the first
 * `unit-check-*` deviation. -> { w, step, unitDevs, ownerSteps, last }.
 */
async function unitCorrectionWorld(t) {
  const CHECK = { cmd: process.execPath, args: ['-e', "const fs=require('fs');if(fs.existsSync('docs/rule.txt')&&!fs.readFileSync('src/a.txt','utf8').includes('rule')){console.log('not ok 1 - rule');process.exit(1)}"] };
  let clock = 1_000_000_000;
  const w = acceptanceWave(t, { nodes: [{ id: 'a', writes: ['src/a.txt'], unit: 'u1', checks: ['unit'], acceptance: ['AC1'] }], behaviour: { a: { write: { 'src/a.txt': 'a1\n' } } }, base: {},
    testCommands: { proof: CHECK, unit: CHECK }, config: { unitReview: true, acceptanceIds: ['AC1'] }, github: false, peer: 'late', now: () => (clock += 10 * 60_000) });
  const evidence = () => { const u = w.fx.cli('status').out?.units?.u1; return u?.state === 'verified' ? u.evidence.id : null; };
  const unitReviewed = new Set();
  const placeUnit = () => { const e = evidence(); if (e && !unitReviewed.has(e)) { unitReviewed.add(e); w.artC('T-1', e, 'primary-original', primaryReview(e)); } };
  w.passingReview('T-1', 'rx-1', w.predicted({ 'src/a.txt': 'a1\n' }));
  w.passingReview('T-2', 'rx-1', w.predicted({ 'src/b.txt': 'b1\n' }, w.other, '.specs/plans/T-2.md'));
  let lastOut = null;
  const step = async (until, max, each = () => {}) => { for (let i = 0; i < max; i++) { placeUnit(); each(); lastOut = await w.run(() => true, 1); placeUnit(); each(); if (until()) return true; } return false; };
  const unitDevs = () => (w.S().deviations ?? []).filter((d) => d.id.startsWith('unit-check-'));
  const ownerSteps = () => [...(readFileSync(w.fx.planFile, 'utf8').match(/"event":"(RETRY|MARK)"/g) ?? []), ...w.S().events.filter((e) => e.type === 'MARK').map((e) => e.type)];
  assert.ok(await step(() => Boolean(w.S().ship_ready), 40), `SHIP_READY on the pinned base: ${JSON.stringify({ blocked: w.J().blocked, units: w.S().units })}`);
  w.land({ 'docs/rule.txt': 'every a.txt names the rule\n' });
  w.addPeer();
  await step(() => unitDevs().length > 0 || Boolean(w.J().blocked['T-1']) || lastOut?.decisions?.['T-1'] === 'failed', 40);
  // the first, ordinary correction is the Factory's own and never an owner step
  assert.equal(unitDevs().length, 1, `the first unit correction is recorded: ${JSON.stringify({ devs: w.S().deviations, out: lastOut?.tickets })}`);
  assert.equal(w.J().blocked['T-1'], undefined, `the first ordinary correction is not Blocked: ${JSON.stringify(w.J().blocked)}`);
  assert.equal(unitDevs()[0].reason, 'unit u1 check failed: unit');
  return { w, step, unitDevs, ownerSteps, last: () => lastOut };
}

test('ASTF-175 BRD 24.6 Verification failures (ASTF-203, opt-in units, no effect): a unit correction whose work leaves the same bytes changes nothing the unit check can re-run: one correction only, no loop, and the ticket stops at the engine\'s own named unit_check_failed while the independent peer ships', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { w, step, unitDevs, ownerSteps, last } = await unitCorrectionWorld(t);
  const dev = unitDevs()[0].id;
  w.fx.behave({ unknown: { write: { 'src/a.txt': 'a1\n' } }, a: { write: { 'src/a.txt': 'a1\n' } }, b: { write: { 'src/b.txt': 'b1\n' } } }); // the correction rewrites the same bytes
  const open = () => (w.S().repairs ?? []).some((r) => r.kind === 'deviation' && r.deviation === dev && ['pending', 'running'].includes(r.state));
  await step(() => !open() && last()?.decisions?.['T-1'] === 'waiting_owner', 60);
  assert.equal(open(), false, 'the correction\'s work was carried out (no longer pending or running)');
  assert.equal(last()?.decisions?.['T-1'], 'waiting_owner', `the ticket stops at the engine's named stop: ${JSON.stringify(last()?.tickets)}`);
  assert.ok((w.fx.cli('status').out?.judgments ?? []).some((j) => j.code === 'unit_check_failed'), 'the engine names unit_check_failed');
  assert.equal(w.J().blocked['T-1'], undefined, 'not a journal Block: the engine\'s own judgment is the stop');
  await step(() => false, 15); // more ticks: no loop, no second correction of the same evidence
  assert.equal(unitDevs().length, 1, 'no second correction of the same evidence');
  assert.equal(readFileSync(join(w.fx.repo, 'src', 'a.txt'), 'utf8'), 'a1\n', 'the bytes are unchanged');
  assert.ok(await step(() => Boolean(w.S2()?.ship_ready), 40), `the independent peer reaches SHIP_READY: ${JSON.stringify({ blocked: w.J().blocked, out: last()?.tickets })}`);
  assert.deepEqual(ownerSteps(), [], 'no owner step by the Factory (no MARK, no RETRY)');
  assert.equal(w.S().ship_ready, undefined, 'T-1 is not SHIP_READY on failing checks');
});

test('ASTF-175 BRD 24.6 + 12.8-12.12 Verification failures (ASTF-203, opt-in units, no progress): corrections that keep changing bytes but leave the SAME unit check failing are Blocked unit_correction_no_progress after 2 + (nodes of the unit) corrections, never before; no owner step, and the independent peer reaches SHIP_READY', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { w, step, unitDevs, ownerSteps, last } = await unitCorrectionWorld(t);
  // each correction writes NEW bytes that still do not name the rule: every round has fresh evidence and the same failing check
  let seen = 0;
  const atDev = [];
  const each = () => {
    const n = unitDevs().length;
    if (n === seen) return;
    seen = n;
    atDev.push([n, w.J().blocked['T-1']?.code ?? null]);
    const bytes = `a1 round ${n}\n`;
    w.fx.behave({ unknown: { write: { 'src/a.txt': bytes } }, a: { write: { 'src/a.txt': bytes } }, b: { write: { 'src/b.txt': 'b1\n' } } });
  };
  each();
  await step(() => Boolean(w.J().blocked['T-1']), 80, each);
  const b = w.J().blocked['T-1'], devs = unitDevs();
  assert.equal(b?.code, 'unit_correction_no_progress', `Blocked for no progress: ${JSON.stringify({ blocked: w.J().blocked, devs, atDev, out: last()?.tickets })}`);
  assert.equal(devs.length, 2 + 1, `the block comes after 2 + 1 (one node) corrections, never before: ${JSON.stringify(devs.map((d) => [d.id, d.reason]))}`);
  assert.ok(devs.every((d) => d.reason === 'unit u1 check failed: unit'), JSON.stringify(devs.map((d) => d.reason)));
  assert.equal(new Set(devs.map((d) => d.id)).size, devs.length, 'each correction is of fresh evidence');
  assert.deepEqual(atDev.map(([, code]) => code), devs.map(() => null), `no correction was recorded on a Blocked ticket: ${JSON.stringify(atDev)}`);
  assert.match(readFileSync(join(w.fx.repo, 'src', 'a.txt'), 'utf8'), /^a1 round \d+\n$/, 'the corrections did change the bytes');
  assert.ok(await step(() => Boolean(w.S2()?.ship_ready), 40), `the independent peer reaches SHIP_READY: ${JSON.stringify({ blocked: w.J().blocked, out: last()?.tickets })}`);
  assert.deepEqual(ownerSteps(), [], 'no owner step (no MARK, no RETRY)');
  assert.equal(w.S().ship_ready, undefined, 'T-1 is not SHIP_READY on failing checks');
});
