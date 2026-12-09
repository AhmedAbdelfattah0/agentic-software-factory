/**
 * ASTF-173 (BRD 6.2, 7.1, 7.2, 15.6, 18.5-18.7, 23.4): an approved run that was executed WITHOUT the supervisor (initialized and driven
 * by hand, no wave line in its plan) is taken over IN PLACE through the normal entry (`supervisor.mjs run|tick --wave <manifest>`, the
 * REAL wave check): the same run id, state, evidence and approval, nothing migrated, no owner re-approval. Hand commits are user work:
 * never reverted, rewritten or force-pushed; they stay ancestors of what is published, and the one open PR of the branch is reused.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { spawnSync, spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixture, withOrigin, primaryReview, secondOpinion, BEGIN, END, narrativeDigest } from './engine-test-fixture.mjs';
import { prepareWorkspace } from './workspace.mjs';
import { resolvePinned, isSelf } from './engine-runtime.mjs';
import { enginePaths } from './lib/run-placement.mjs';
import { listRuns } from './engine-list.mjs';
import { waitFor } from './test-wait.test-helper.mjs';
import { verifyWave, adoptionProblem, checkPlanBinding } from './wave.mjs';
import { RECOVERY_DEFAULTS_CUTOFF } from './lib/red-environment.mjs';
import { EVIDENCE_MARK, keptBody, evidenceOf, authorOf, factoryEvidence, publishBody } from './publish-ops.mjs';
import { mutationTest, importMutant, runMutantAsync, classify } from './lib/mutation.test-helper.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GH_HELPER_URL = pathToFileURL(join(HERE, 'merge-ops.test-helper.mjs')).href; // the fake gh's read-only `gh api` world (ASTF-175)
const POSIX = process.platform !== 'win32';
const SKIP = POSIX ? false : 'process groups and the durable launcher are POSIX here';
const BRANCH = 'feature/T-1';
const PASS_CMD = { cmd: process.execPath, args: ['-e', ''] };
const BUILDER = 'claude-build-5';
const PRIMARY = { role: 'primary', provider: 'claude', model: 'claude-review-7' };
const SECOND = { role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' };
const AUTHOR_BODY = 'Draft by the author: context the reviewers asked for.\n\n- keep this line\n';
const leaderAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** The fake `gh` (as supervisor-base-drift.test.mjs): `pr list` reads each OPEN PR's head from the bare origin; create and edit store. */
const FAKE_GH = (store, bare, git) => `#!${process.execPath}
const fs = require('node:fs'), { spawnSync } = require('node:child_process');
const a = process.argv.slice(2), flag = (k) => { const i = a.indexOf('--' + k); if (i >= 0) return a[i + 1]; const e = a.find((x) => x.startsWith('--' + k + '=')); return e ? e.slice(k.length + 3) : undefined; };
const st = fs.existsSync(${JSON.stringify(store)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(store)}, 'utf8')) : { prs: [], next: 100, calls: [] };
st.calls.push(a.slice(0, 2).join(' '));
const save = () => fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(st));
// as gh: a --repo that is not [HOST/]OWNER/REPO is an error (a doubled host is not a repository)
if (flag('repo') !== undefined && !/^(github\\.com\\/)?[^/\\s]+\\/[^/\\s]+$/.test(flag('repo'))) { save(); process.stderr.write('fake gh: malformed --repo ' + flag('repo')); process.exit(1); }
// an edit interrupted before it took effect, once (the test arms it)
if (a[0] === 'pr' && a[1] === 'edit' && fs.existsSync(${JSON.stringify(store)} + '.fail-edit')) { fs.rmSync(${JSON.stringify(store)} + '.fail-edit'); save(); process.stderr.write('fake gh: interrupted'); process.exit(1); }
const head = (b) => (spawnSync(${JSON.stringify(git)}, ['--git-dir', ${JSON.stringify(bare)}, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + b], { encoding: 'utf8' }).stdout || '').trim();
if (a[0] === 'pr' && a[1] === 'list') { for (const p of st.prs) if (p.state === 'OPEN') p.headRefOid = head(p.headRefName) || p.headRefOid; save(); process.stdout.write(JSON.stringify(st.prs)); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  const [owner, name] = flag('repo').split('/').slice(-2), n = st.next++;
  st.prs.push({ number: n, state: 'OPEN', isDraft: false, headRefName: flag('head'), headRefOid: head(flag('head')), baseRefName: flag('base'), headRepository: { name }, headRepositoryOwner: { login: owner },
    isCrossRepository: false, url: 'https://github.com/' + owner + '/' + name + '/pull/' + n, body: fs.readFileSync(flag('body-file'), 'utf8') });
  save(); process.stdout.write('https://github.com/' + owner + '/' + name + '/pull/' + n + '\\n'); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'edit') { const p = st.prs.find((x) => x.number === Number(a[2])); p.body = fs.readFileSync(flag('body-file'), 'utf8'); save(); process.exit(0); }
// ASTF-175: read-only \`gh api\` calls are answered by merge-ops.test-helper.mjs's fakeGh (as publish-ops.test.mjs wires it) over a world built per
// call from greenWorld with the live head of the PR the call names, the base tip and their merge base. Its CI is EMPTY (never green), so the Owner
// Merge validation settles for real as the owner's hand-off (never SHIPPED): a failed read would instead be the parked re-read wait.
if (a[0] === 'api') {
  const p = a[a.length - 1], prsNow = st.prs.map((x) => ({ ...x, live: head(x.headRefName) }));
  const n = /\\/pulls\\/(\\d+)/.exec(p), shas = p.match(/[0-9a-f]{40}/g) || [];
  const pr = (n && prsNow.find((x) => x.number === Number(n[1]))) || prsNow.find((x) => x.live && shas.includes(x.live)) || prsNow[0];
  const base = head('main'), hd = (pr && pr.live) || base, mb = (spawnSync(${JSON.stringify(git)}, ['--git-dir', ${JSON.stringify(bare)}, 'merge-base', base, hd], { encoding: 'utf8' }).stdout || '').trim();
  import(${JSON.stringify(GH_HELPER_URL)}).then(({ greenWorld, fakeGh, HEAD, BASE, MB, REPO }) => {
    let Wd = greenWorld({ check_runs: [], runs: [], jobs: {} });
    Wd = JSON.parse(JSON.stringify(Wd).split(HEAD).join(hd).split(BASE).join(base).split(MB).join(mb).split(REPO).join('acme/widget'));
    Wd.pr.number = pr ? pr.number : 0; Wd.pr.head.ref = pr ? pr.headRefName : 'none';
    if (pr) { Wd.pr.state = pr.state === 'OPEN' ? 'open' : 'closed'; Wd.pr.merged = pr.state === 'MERGED'; Wd.pr.base.ref = pr.baseRefName || Wd.pr.base.ref; }
    const lw = ${JSON.stringify(store)} + '.gh-api-world.' + process.pid + '.json'; fs.writeFileSync(lw, JSON.stringify(Wd));
    const r = fakeGh(lw)(a); fs.rmSync(lw, { force: true }); fs.rmSync(lw + '.calls.jsonl', { force: true });
    process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status ?? 1;
  });
} else {
save(); process.stderr.write('fake gh: not served'); process.exit(1);
}
`;

/**
 * THE composite shape of a run executed without the supervisor (neutral names): policy with a pinned base, succession and a RED environment;
 * every modelMap tier one builder model; both nodes done by hand-driven `drive`, no review; the work committed by hand plus a later hand
 * commit that changed a done node's file, pushed, with one open DRAFT PR; the base moved; optionally the branch's merge base newer than the
 * pin (`newerBase`), the worktree removed and re-created at its recorded path (`removed`), a `launched` attempt left by an earlier boot.
 */
async function adoptedRun(t, { newerBase = false, removed = true, launchedAttempt = false, startAt, pr = 'draft', unpushed = false, config = {}, moved = true, handEdit = true, partial = false } = {}) {
  const nodes = [{ id: 'a', writes: ['src/a.txt'] }, { id: 'b', deps: ['a'], writes: ['src/b.txt'] }];
  const behaviour = { a: { write: { 'src/a.txt': 'a1\n' } }, b: { write: { 'src/b.txt': 'b1\n' } } };
  const fx = fixture(t, { commit: true, nodes, behaviour, ...(startAt ? { startAt } : {}), config: { modelMap: { strong: BUILDER, inherit: BUILDER, economy: BUILDER }, width: 1, base: 'main',
    pinnedBase: { remote: 'origin' }, succession: { version: 1 }, redEnvironment: { setup: [] }, testCommands: { proof: PASS_CMD, unit: PASS_CMD }, ...config } });
  const dagRel = '.specs/plans/T-1.dag.json';
  writeFileSync(join(fx.repo, dagRel), readFileSync(fx.dagFile)); // the approved DAG bytes, committed with the base
  const o = withOrigin(fx, { github: 'acme/widget' });
  o.git('config', 'user.name', 't'); o.git('config', 'user.email', 't@example.com');
  const git = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(fx.root, 'bin', 'gh'), FAKE_GH(join(fx.root, 'gh.json'), o.origin, git), { mode: 0o755 });
  const wt = join(fx.root, 'wt', 'T-1');
  const made = prepareWorkspace({ repo: fx.repo, worktree: wt, branch: BRANCH, base: 'origin/main', fetch: true });
  assert.equal(made.ok, true, JSON.stringify(made));
  const cli = (cmd, flags = {}) => {
    const r = spawnSync(process.execPath, [join(HERE, 'run-engine.mjs'), ...cmd.split(' '), '--repo', wt, '--ticket', 'T-1', '--run-id', 'run-1',
      ...Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v])], { encoding: 'utf8', env: fx.env, timeout: 120000 });
    return { status: r.status, out: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })(), stdout: r.stdout, stderr: r.stderr };
  };
  const wg = (...a) => { const r = spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  const up = join(fx.root, 'upstream');
  const ug = (...a) => { const r = spawnSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@example.com', ...a], { cwd: up, encoding: 'utf8' }); assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  const land = (files, msg = 'another change lands on main') => {
    ug('pull', '-q', 'origin', 'main');
    for (const [p, c] of Object.entries(files)) { mkdirSync(join(up, dirname(p)), { recursive: true }); writeFileSync(join(up, p), c); ug('add', p); }
    ug('commit', '-q', '-m', msg); ug('push', '-q', 'origin', 'HEAD:refs/heads/main');
    return ug('rev-parse', 'HEAD');
  };
  // ---- the unsupervised history: init and drive by hand
  const init = cli('init', { dag: join(wt, dagRel) });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const pin = JSON.parse(readFileSync(stateFile(wt), 'utf8')).base.merge_base;
  const drive = cli('drive');
  assert.equal(drive.status, 0, drive.stdout + drive.stderr);
  const S0 = JSON.parse(readFileSync(stateFile(wt), 'utf8'));
  assert.deepEqual([S0.nodes.a.state, S0.nodes.b.state], ['done', 'done'], JSON.stringify(S0.judgments));
  assert.equal((S0.review_chain ?? []).length, 0, 'no review ran');
  if (newerBase) { land({ 'docs/early.md': 'landed before the hand commits\n' }); wg('fetch', '-q', 'origin'); wg('merge', '-q', '--ff-only', 'origin/main'); }
  // ---- the hand commits (user work): the built files, then a later edit of a done node's file
  wg('add', 'src/a.txt', ...(partial ? [] : ['src/b.txt'])); wg('-c', 'user.name=h', '-c', 'user.email=h@example.com', 'commit', '-q', '-m', 'work by hand'); // partial: b's output stays uncommitted
  if (handEdit) {
    writeFileSync(join(wt, 'src/a.txt'), 'a1 (edited by hand)\n');
    wg('add', 'src/a.txt'); wg('-c', 'user.name=h', '-c', 'user.email=h@example.com', 'commit', '-q', '-m', 'hand edit of a');
  }
  wg('push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
  const handHead = wg('rev-parse', 'HEAD');
  if (unpushed) { writeFileSync(join(wt, 'src/b.txt'), 'b1 (not pushed)\n'); wg('add', 'src/b.txt'); wg('-c', 'user.name=h', '-c', 'user.email=h@example.com', 'commit', '-q', '-m', 'local only'); }
  if (pr) writeFileSync(join(fx.root, 'gh.json'), JSON.stringify({ next: 100, calls: [], prs: [{ number: 41, state: 'OPEN', isDraft: pr === 'draft', headRefName: BRANCH, headRefOid: handHead, baseRefName: 'main',
    headRepository: { name: 'widget' }, headRepositoryOwner: { login: 'acme' }, isCrossRepository: false, url: 'https://github.com/acme/widget/pull/41', body: AUTHOR_BODY }] }));
  const tip = moved ? land({ 'docs/late.md': 'landed after the work\n' }) : null;
  const launched = launchedAttempt ? await rebootDuringDrive(fx, wt, cli) : null;
  if (removed) { wg('worktree', 'remove', '--force', wt); assert.equal(existsSync(wt), false); }
  return { fx, o, wt, wg, cli, land, pin, tip, handHead, dagRel, launched };
}

/**
 * The engine's own `launched` attempt left by an earlier boot: the owner drives the run by hand once more (its hand-edited node is stale,
 * so its builder is launched), and the machine goes down while that builder runs: every process of it ends, the attempt record stays as
 * the engine wrote it, and its boot is over (the recorded boot id is another than this boot's).
 */
async function rebootDuringDrive(fx, wt, cli) {
  const behaviour = JSON.parse(readFileSync(join(fx.root, 'behaviour.json'), 'utf8'));
  fx.behave({ ...behaviour, a: { hang: true } });
  const d = spawn(process.execPath, [join(HERE, 'run-engine.mjs'), 'drive', '--repo', wt, '--ticket', 'T-1', '--run-id', 'run-1'], { env: fx.env, detached: true, stdio: 'ignore' });
  const exited = new Promise((r) => d.once('exit', r));
  const f = stateFile(wt), live = () => JSON.parse(readFileSync(f, 'utf8')).attempts.find((a) => a.node === 'a' && ['launched', 'running'].includes(a.status) && a.pgid);
  await waitFor(() => Boolean(live()), 'the builder of a launched');
  const a = live();
  for (const g of [a.pgid, d.pid]) try { process.kill(-g, 'SIGKILL'); } catch { /* gone */ }
  await exited;
  await waitFor(() => !alive(a.pgid), 'the builder group is gone');
  const S = JSON.parse(readFileSync(f, 'utf8'));
  const rec = S.attempts.find((x) => x.attempt_id === a.attempt_id);
  assert.ok(['launched', 'running'].includes(rec.status), rec.status);
  rec.deadline.boot_id = '00000000-0000-4000-8000-0000000000e1'; // the boot it ran in has ended
  writeFileSync(f, JSON.stringify(S));
  fx.behave(behaviour);
  void cli;
  return a.attempt_id;
}
function stateFile(dir) { return enginePaths(dir, 'T-1').state; } // the run's placement as it exists (durable: shared by every worktree)

/** The orchestrator's manifest for taking the run over (it writes the file; the plan is not touched). */
function writeManifest(h, { publication = 'pull_request', routes = [PRIMARY, SECOND], extra = {}, ticket = {} } = {}) {
  const dir = join(h.fx.root, 'waves');
  mkdirSync(dir, { recursive: true });
  const manifest = { schema: 'ship-ticket-wave-v2', wave_id: 'T-1-run-1', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: routes, publication, ...extra,
    tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: h.wt, branch: BRANCH, deps: [], dep_mode: 'merged', resources: [], dag: h.dagRel, ...ticket }] };
  const file = join(dir, 'T-1-run-1.wave.json');
  writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  return file;
}

/** The supervisor of the run's pinned copy, ticked with the REAL wave check; reviews answered by a fake agent from `arts`. */
function supervise(t, h, manifestPath, stub = null) {
  const arts = join(h.fx.root, 'arts');
  mkdirSync(arts, { recursive: true });
  const agent = join(h.fx.root, 'agent.cjs');
  writeFileSync(agent, `const fs = require('node:fs'); let p = ''; process.stdin.on('data', (c) => { p += c; }); process.stdin.on('end', () => {
    const leg = /leg (\\w+)/.exec(p)?.[1] || 'rca', kind = /# ship-ticket (\\w+) review/.exec(p)?.[1] || 'rca';
    const f = ${JSON.stringify(arts)} + '/' + leg + '-' + kind + '.json';
    const out = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : JSON.stringify({ hypothesis: 'h', evidence: [], differs: '', path: 'blocked' });
    process.stdout.write(process.argv[2] === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: out } }) + '\\n'
      : JSON.stringify({ type: 'result', is_error: false, result: out })); });`);
  const deps = { admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: h.fx.env, verifySubscription: () => true,
    agentSpec: (plan) => ({ file: process.execPath, args: [agent, plan.provider], shell: false }), ...(stub ? stub : {}) };
  const opts = { manifestPath, stateDir: join(h.fx.root, 'journal') };
  const jfile = join(opts.stateDir, 'T-1-run-1', 'journal.json');
  const J = () => JSON.parse(readFileSync(jfile, 'utf8'));
  t.after(() => { try { for (const x of Object.values(J().ops)) if (x.pgid) try { process.kill(-x.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* no journal */ } });
  const S = () => JSON.parse(readFileSync(stateFile(existsSync(h.wt) ? h.wt : h.fx.repo), 'utf8'));
  const art = (name, v) => writeFileSync(join(arts, `${name}.json`), JSON.stringify(v));
  const mod = async () => {
    const self = new URL('./supervisor.mjs', import.meta.url).href;
    const found = existsSync(h.wt) ? resolvePinned(h.wt, 'T-1', self, { warn: () => {} }) : null;
    return import(found && !isSelf(found.dir, self) ? pathToFileURL(join(found.dir, 'scripts', 'supervisor.mjs')).href : self);
  };
  const tick = async () => {
    const r = await (await mod()).tick(opts, deps);
    if (existsSync(jfile)) for (const x of Object.values(J().ops)) if (x.kind === 'launch' && x.state !== 'recorded' && x.pgid) await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id);
    return r;
  };
  /** The real entry (`supervisor.mjs run`): its pause waits, bounded, for the launched groups to exit (never a fixed sleep). */
  const runEntry = async () => (await mod()).run(opts, { ...deps, runPaceMs: 0, sleep: async () => {
    if (existsSync(jfile)) for (const x of Object.values(J().ops)) if (x.kind === 'launch' && x.state !== 'recorded' && x.pgid) await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id);
  } });
  const run = async (until, max = 40) => {
    let last = null;
    for (let i = 0; i < max; i++) { const r = await tick(); last = r.out; if (until(r.out)) return r.out; }
    assert.fail(`not reached (an assertion: the state the test waits for never came): ${JSON.stringify({ last, blocked: existsSync(jfile) ? J().blocked : null, ops: existsSync(jfile) ? Object.values(J().ops).map((x) => [x.op_id, x.state, x.result?.outcome ?? null, x.result?.code ?? null]) : null })}`);
  };
  /** The candidate the work tree WILL have (the files written as given), measured from the run's merge base. */
  const candidateOf = (base = S().base.merge_base) => {
    const r = spawnSync(process.execPath, [join(HERE, 'candidate-id.mjs'), '--repo', h.wt, '--base', base, '--exclude', '.specs/plans/T-1.md', '--exclude', 'session-log.md'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).candidate_id;
  };
  const passing = (kind, rx, cand) => {
    const primary = primaryReview(cand, { outcome: 'PASS', reviewer_identity: `claude:${PRIMARY.model}` });
    art(`primary-${kind}`, primary);
    art(`second-${kind}`, secondOpinion(cand, { route: `codex:${SECOND.model}`, reviewer_identity: `codex:${SECOND.model}` }));
    art(`reconcile-${kind}`, { kind, review_execution: rx, primary, second_opinion: { ...secondOpinion(cand), route: `codex:${SECOND.model}`, reviewer_identity: `codex:${SECOND.model}` }, reconciliation: { dispositions: [] } });
  };
  const journal = () => (existsSync(jfile) ? J() : null);
  return { deps, opts, J, journal, S, tick, run, runEntry, art, passing, candidateOf, gh: () => JSON.parse(readFileSync(join(h.fx.root, 'gh.json'), 'utf8')) };
}


/** The candidate the work tree has once `files` are written (measured from the run's merge base; the base's own files are not in it). */
function predicted(h, s, files) {
  const saved = Object.fromEntries(Object.keys(files).map((p) => [p, existsSync(join(h.wt, p)) ? readFileSync(join(h.wt, p)) : null]));
  for (const [p, c] of Object.entries(files)) writeFileSync(join(h.wt, p), c);
  const cand = s.candidateOf(h.tip ?? undefined); // measured from the base the run will be on when it is reviewed
  for (const [p, b] of Object.entries(saved)) if (b === null) rmSync(join(h.wt, p)); else writeFileSync(join(h.wt, p), b);
  return cand;
}
const originSha = (h, ref) => spawnSync('git', ['--git-dir', h.o.origin, 'rev-parse', '--verify', '--quiet', ref], { encoding: 'utf8' }).stdout.trim();
const ancestor = (h, a, b) => spawnSync('git', ['--git-dir', h.o.origin, 'merge-base', '--is-ancestor', a, b]).status === 0;
const attemptsOf = (S) => Object.fromEntries(Object.entries(S.nodes).map(([k, n]) => [k, n.attempts]));
/** A take-over ready to tick: the history, the worktree re-created at its recorded path (the existing workspace helper), the manifest. */
async function takeOver(t, opts = {}, manifest = {}) {
  const h = await adoptedRun(t, opts);
  if (!existsSync(h.wt)) { const ws = prepareWorkspace({ repo: h.fx.repo, worktree: h.wt, branch: BRANCH, base: 'origin/main', fetch: true }); assert.equal(ws.ok, true, JSON.stringify(ws)); }
  else h.wg('fetch', '-q', 'origin'); // the moved base's objects are local, as a fresh workspace's are
  const manifestPath = writeManifest(h, manifest);
  const s = supervise(t, h, manifestPath);
  return { h, s, manifestPath, attempts0: attemptsOf(JSON.parse(readFileSync(stateFile(h.wt), 'utf8'))) };
}

test('ASTF-173 the composite shape: a hand-driven approved run is taken over in place through `supervisor run`; hand commits stay ancestors, the one open PR is reused with its author\'s text, nothing is forced', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { h, s, manifestPath, attempts0 } = await takeOver(t);
  const planBefore = readFileSync(join(h.wt, '.specs/plans/T-1.md'));
  const v = verifyWave(manifestPath);
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.tickets['T-1'].adopted, true, 'bound as a take-over (no wave line in the plan)');
  const cand = predicted(h, s, {});
  s.passing('original', 'rx-1', cand);
  const out = (await s.runEntry()).out;
  assert.equal(out.outcome, 'settled', JSON.stringify(out));
  assert.equal(out.tickets['T-1'], 'owner', 'published, the merge is the owner\'s (Owner Merge)');
  const J = s.J(), S = s.S();
  // the same run, state and approval: nothing migrated, no re-approval
  assert.equal(S.run_id, 'run-1');
  assert.deepEqual(readFileSync(join(h.wt, '.specs/plans/T-1.md')).subarray(0, planBefore.indexOf('<!-- RUN-STATE:BEGIN -->')), planBefore.subarray(0, planBefore.indexOf('<!-- RUN-STATE:BEGIN -->')), 'the approved narrative is untouched (no wave line added)');
  assert.equal(readFileSync(join(h.wt, '.specs/plans/T-1.md'), 'utf8').match(/"event":"(START|RETRY)"/g).length, 1, 'one START, no RETRY');
  assert.deepEqual(J.binding.adopted, ['T-1']);
  assert.deepEqual(J.blocked, {});
  // BRD 15.2: the committed hand edit of a done node is kept as its output (the engine's rebind, take-over mode, recorded), so no
  // builder ran again and nothing is re-run; the review, the proof and SHIP_READY below are all of the hand-edited bytes
  assert.deepEqual([J.adopted['T-1'].kept, J.adopted['T-1'].rerun], [['a'], []]);
  assert.deepEqual(attemptsOf(S), attempts0, 'no builder ran again');
  const rebound = readFileSync(join(h.wt, '.specs/plans/T-1.md'), 'utf8').split('\n').filter((l) => l.includes('"event":"REBIND"')).map((l) => JSON.parse(l));
  assert.deepEqual(rebound.map((e) => [e.takeover_head, e.nodes.map((n) => n.node)]), [[h.handHead, ['a']]], 'one recorded REBIND of the inherited head');
  // evidence renewed on the moved base: one review (no refused attempt), proof and SHIP_READY of the reviewed candidate
  assert.deepEqual(S.review_chain.map((r) => [r.review_execution, r.outcome]), [['rx-1', 'PASS']]);
  assert.equal(Object.values(J.ops).some((o) => /review.*\.f\d/.test(o.op_id)), false, 'no review was refused');
  assert.equal(S.base.merge_base, h.tip);
  assert.deepEqual([S.ship_ready.candidate_id, S.local_proof.candidate_id], [cand, cand]);
  // ASTF-166 (BRD 10): this run owes the post-BUILD adversarial examination (S.adversarial 1): the taken-over run's ONE original review
  // performed it on the built candidate, the record is in the review chain and SHIP_READY carries it (never skipped by the take-over)
  assert.equal(S.adversarial, 1);
  const examinedRows = new Map(S.review_chain[0].adversarial_rows.map((r) => [r.subject, r.outcome]));
  for (const subject of ['inputs-boundaries', 'repeat-concurrency', 'partial-failure', 'authority-integrity', 'test-effectiveness']) assert.equal(examinedRows.get(subject), 'PASS', `owed subject ${subject} examined`);
  assert.ok(S.adversarial_verified?.candidate_id === cand, 'ship-ready verified the examination for this candidate');
  // publication (BRD 15.6): the branch and its one open PR reused, fast-forward only, hand commits ancestors of what is published
  const rec = J.ship_ready['T-1'].publication;
  assert.equal(rec.candidate, cand);
  assert.equal(originSha(h, `refs/heads/${BRANCH}`), rec.commit, 'the published head is the SHIP commit');
  assert.ok(ancestor(h, h.handHead, rec.commit), 'the hand commits are ancestors of what is published (fast-forward, never rewritten)');
  assert.equal(J.adopted['T-1'].head, h.handHead);
  const gh = s.gh();
  assert.equal(gh.calls.includes('pr create'), false, 'no second PR');
  assert.deepEqual(gh.prs.map((p) => [p.number, p.state, p.isDraft, p.headRefOid]), [[41, 'OPEN', true, rec.commit]]);
  assert.equal(rec.pr.number, 41);
  assert.ok(gh.prs[0].body.startsWith(AUTHOR_BODY.trimEnd()), 'the author\'s text is kept, first');
  assert.ok(gh.prs[0].body.includes(`${EVIDENCE_MARK}\nTicket T-1`), 'the evidence follows the mark');
  // the hand-edited bytes are what is published (no builder rewrote them)
  assert.equal(spawnSync('git', ['--git-dir', h.o.origin, 'show', `${rec.commit}:src/a.txt`], { encoding: 'utf8' }).stdout, 'a1 (edited by hand)\n');
});

for (const [label, opts, expect] of [
  ['the base did not move and part of the work is still uncommitted: the SHIP commit sits on the inherited head', { moved: false, removed: false, partial: true }, 'commit'],
  ['the base did not move and the hand commits hold all the work, a hand edit included: the inherited head is published as it is', { moved: false }, 'as-is'],
  ['the base did not move and the hand commits hold all the work: the inherited head is published as it is', { moved: false, handEdit: false }, 'as-is'],
  ['the branch\'s merge base is newer than the pin (the hand commits sit on a later base): the move keeps the identical base change', { newerBase: true }, 'commit'],
]) test(`ASTF-173 ${label}`, { skip: SKIP, timeout: 900000 }, async (t) => {
  const { h, s, attempts0 } = await takeOver(t, opts);
  const cand = predicted(h, s, {});
  s.passing('original', 'rx-1', cand);
  await s.run(() => Boolean(s.journal()?.ship_ready?.['T-1']) || Object.keys(s.journal()?.blocked ?? {}).length > 0);
  const J = s.J(), S = s.S(), rec = J.ship_ready['T-1']?.publication;
  assert.deepEqual(J.blocked, {});
  assert.equal(rec.candidate, cand);
  assert.equal(Object.values(J.ops).some((o) => /review.*\.f\d/.test(o.op_id)), false, 'no review was refused');
  assert.ok(ancestor(h, h.handHead, rec.commit));
  assert.equal(originSha(h, `refs/heads/${BRANCH}`), rec.commit);
  assert.deepEqual(s.gh().prs.map((p) => p.number), [41]);
  assert.deepEqual(J.adopted['T-1'].rerun, [], 'nothing re-run');
  assert.deepEqual(attemptsOf(S), attempts0, 'no builder ran again');
  assert.equal(spawnSync('git', ['--git-dir', h.o.origin, 'show', `${rec.commit}:src/a.txt`], { encoding: 'utf8' }).stdout, opts.handEdit === false ? 'a1\n' : 'a1 (edited by hand)\n');
  if (expect === 'as-is') {
    assert.equal(rec.commit, h.handHead, 'nothing left to commit: the inherited, reviewed head is the published commit');
    assert.deepEqual(J.adopted['T-1'].kept, opts.handEdit === false ? undefined : ['a']);
  } else {
    const parent = spawnSync('git', ['--git-dir', h.o.origin, 'rev-parse', `${rec.commit}^`], { encoding: 'utf8' }).stdout.trim();
    if (!opts.newerBase) assert.equal(parent, h.handHead, 'the SHIP commit\'s parent is the inherited, published head');
    else assert.equal(spawnSync('git', ['--git-dir', h.o.origin, 'rev-parse', `${parent}^1`], { encoding: 'utf8' }).stdout.trim(), h.handHead, 'the generation merge commit sits on the inherited head');
  }
});

test('ASTF-173 an attempt an earlier boot left `launched` is settled by the engine\'s own sweep before the take-over, the hand edit is kept, and the run completes', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { h, s } = await takeOver(t, { launchedAttempt: true });
  s.passing('original', 'rx-1', predicted(h, s, {}));
  const out = (await s.runEntry()).out;
  assert.equal(out.outcome, 'settled', JSON.stringify(out));
  assert.equal(out.tickets['T-1'], 'owner');
  const S = s.S(), a = S.attempts.find((x) => x.attempt_id === h.launched);
  assert.equal(a.status, 'abandoned', 'the earlier boot\'s attempt is settled by boot identity (it wrote nothing)');
  assert.deepEqual([S.nodes.a.state, S.nodes.b.state], ['done', 'done']);
  assert.equal(S.attempts.filter((x) => x.node === 'a').length, 2, 'the abandoned re-run is not launched again: the committed hand bytes are a\'s output');
  assert.deepEqual(s.J().adopted['T-1'].kept, ['a']);
  assert.equal(readFileSync(join(h.wt, 'src/a.txt'), 'utf8'), 'a1 (edited by hand)\n');
  assert.deepEqual(s.J().blocked, {});
});

test('ASTF-173 the take-over binding: every condition is needed, each alone refuses it; a plan approved after the cutoff, or with any wave line, never uses it', { skip: SKIP, timeout: 900000 }, async (t) => {
  const h = await adoptedRun(t, { removed: false, moved: false });
  // `run-engine list` names such a run without a resume command, with the take-over hint (read-only)
  const listed = listRuns({ repoRoot: h.wt }).runs.find((r) => r.ticket === 'T-1');
  assert.deepEqual([listed?.resume, /take it over in place/.test(listed?.take_over ?? '')], [null, true], JSON.stringify(listed));
  const verify = (manifest = {}) => verifyWave(writeManifest(h, manifest));
  const base = verify();
  assert.equal(base.ok, true, JSON.stringify(base));
  const why = (r) => r.tickets['T-1'].not_adoptable ?? r.tickets['T-1'].reason;
  assert.equal(why(verify({ extra: { merge_strategy: 'automatic' } })), 'adopt_merge_strategy');
  assert.equal(why(verify({ ticket: { run_id: 'run-9' } })), 'start_check_failed:start_missing', 'a START for that run id is needed first');
  assert.equal(why(verify({ ticket: { branch: 'feature/T-1-other' } })), 'adopt_worktree_branch');
  // a dependency or a deployment is a new delivery decision: never part of a take-over (the manifest needs its own approval)
  const two = verifyWave((() => { const f = writeManifest(h, { ticket: { deps: ['T-0'] } }); const m = JSON.parse(readFileSync(f, 'utf8'));
    m.tickets.unshift({ key: 'T-0', plan: '.specs/plans/T-0.md', run_id: 'run-0', worktree: join(h.fx.root, 'gone-T-0'), branch: 'feature/T-0', deps: [], dep_mode: 'merged', resources: [] });
    writeFileSync(f, JSON.stringify(m, null, 2) + '\n'); return f; })());
  assert.equal(two.tickets['T-1'].not_adoptable, 'adopt_dependencies');
  // the engine state must be this run's: another run id's state (archived and restarted) is not taken over
  const sf = stateFile(h.wt), raw = readFileSync(sf);
  writeFileSync(sf, JSON.stringify({ ...JSON.parse(raw), run_id: 'run-0' }));
  assert.equal(why(verify()), 'adopt_state_run_mismatch');
  writeFileSync(sf, raw);
  // a present wave line is a binding of its own, and a mismatching one is never adoptable
  const plan = join(h.wt, '.specs/plans/T-1.md'), text = readFileSync(plan, 'utf8');
  writeFileSync(plan, text.replace('Approved narrative.', `Approved narrative.\n\nwave: T-1-run-1 sha256:${'0'.repeat(64)}`));
  const lined = verify();
  assert.deepEqual([lined.ok, lined.tickets['T-1'].reason, lined.tickets['T-1'].adopted], [false, 'wave_digest_mismatch', undefined]);
  writeFileSync(plan, text);
  assert.equal(verify().ok, true, 'the original bytes bind again');
});

/** The take-over conditions, each alone (pure; `w` is wave.mjs or a mutant of it). */
function checkAdoptionProblem(w) {
  const ticket = { key: 'T-1', run_id: 'run-1', branch: BRANCH, deps: [] };
  const manifest = { tickets: [ticket] };
  const start = { event: 'START', run_id: 'run-1', approved_at: '2026-11-05T00:00:00Z' };
  const facts = { state_run_id: 'run-1', head_branch: BRANCH };
  const at = (over) => w.adoptionProblem({ manifest, ticket, start, facts, ...over });
  assert.equal(at({}), null);
  assert.equal(at({ start: { ...start, approved_at: RECOVERY_DEFAULTS_CUTOFF } }), 'adopt_start_after_cutoff', 'not strictly before the cutoff');
  assert.equal(at({ start: { ...start, approved_at: undefined, timestamp: undefined } }), 'adopt_start_after_cutoff', 'no approval time fails closed');
  assert.equal(at({ facts: { ...facts, state_run_id: null } }), 'adopt_state_missing');
  assert.equal(at({ facts: { ...facts, state_run_id: 'run-0' } }), 'adopt_state_run_mismatch');
  assert.equal(at({ facts: { ...facts, head_branch: 'main' } }), 'adopt_worktree_branch');
  assert.equal(at({ ticket: { ...ticket, deps: ['T-0'] } }), 'adopt_dependencies');
  assert.equal(at({ manifest: { ...manifest, merge_strategy: 'automatic' } }), 'adopt_merge_strategy');
  assert.equal(at({ manifest: { ...manifest, deployment: [{ environment: 'prod', workflow: 'deploy.yml' }] } }), 'adopt_deployment');
  assert.equal(at({ manifest: { ...manifest, release_mode: 'automatic' } }), 'adopt_release_mode');
  // a plan with no wave line binds only when the caller gives take-over facts (checkBinding does so for a LISTED ticket only, never a copy)
  assert.deepEqual(w.checkPlanBinding('# Plan\n', { waveId: 'W', digest: 'sha256:' + '0'.repeat(64), runId: 'run-1' }), { ok: false, reason: 'wave_line_missing' });
}
test('ASTF-173 adoptionProblem (pure): each condition alone refuses a take-over; a START at or after the recovery-defaults cutoff never qualifies', () => checkAdoptionProblem({ adoptionProblem, checkPlanBinding }));

/** The kept-author PR body (pure; `p` is publish-ops.mjs or a mutant of it): the author's text first and kept, the evidence below the mark, replaced on a re-run. */
function checkKeptBody(p) {
  const once = p.keptBody(AUTHOR_BODY, 'EVIDENCE 1\n');
  assert.ok(once.startsWith(AUTHOR_BODY.trimEnd()));
  assert.equal(p.evidenceOf(once), 'EVIDENCE 1\n');
  const twice = p.keptBody(once, 'EVIDENCE 2\n');
  assert.equal(p.authorOf(twice), AUTHOR_BODY.trimEnd(), 'a re-run keeps the author\'s text and only that');
  assert.equal(p.evidenceOf(twice), 'EVIDENCE 2\n', 'the earlier evidence is replaced, never appended');
  assert.equal(p.evidenceOf(AUTHOR_BODY), null, 'an author body carries no evidence');
}
test('ASTF-173 keptBody (pure): the author\'s text is kept first; the evidence below the mark is replaced on a re-run', () => checkKeptBody({ keptBody, evidenceOf, authorOf }));

test('ASTF-173 what cannot be taken over as it is refuses the FIRST tick with a specific action and binds nothing; once fixed, the same journal binds', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { h, s, manifestPath } = await takeOver(t, { unpushed: true, moved: false });
  const refused = async (code) => {
    const r = await s.tick();
    assert.deepEqual([r.out.outcome, r.out.code], ['refused', code], JSON.stringify(r.out));
    assert.ok(!s.journal()?.binding, 'nothing bound');
    return r.out.reason;
  };
  assert.match(await refused('adopt_unpushed_commits'), /never publishes them silently; push them yourself/);
  spawnSync('git', ['-C', h.wt, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`]); // the owner pushes them; the PR now reads that head
  const st = s.gh(); st.prs[0].headRefOid = originSha(h, `refs/heads/${BRANCH}`); writeFileSync(join(h.fx.root, 'gh.json'), JSON.stringify(st));
  writeManifest(h, { routes: [SECOND] }); // every tier is the builder's model and no primary route: no independent primary
  assert.match(await refused('adopt_review_route_missing'), /add a review_routes entry \{ role: primary/);
  writeManifest(h, { routes: [PRIMARY] });
  assert.match(await refused('adopt_review_route_missing'), /no second_opinion route/);
  writeManifest(h);
  const ok = await s.tick();
  assert.notEqual(ok.out.outcome, 'refused', JSON.stringify(ok.out));
  assert.deepEqual([s.J().binding.adopted, s.J().adopted['T-1'].pr], [['T-1'], 41]);
  void manifestPath;
});

test('ASTF-173 a remote someone else moved, a branch with no open PR under publication pull_request, a builder on an unmapped tier: each refuses the first tick by name', { skip: SKIP, timeout: 900000 }, async (t) => {
  {
    const { h, s } = await takeOver(t, { moved: false });
    const other = join(h.fx.root, 'other');
    spawnSync('git', ['clone', '-q', '--branch', BRANCH, h.o.origin, other]);
    writeFileSync(join(other, 'src/b.txt'), 'b by someone else\n');
    for (const a of [['add', '-A'], ['-c', 'user.name=o', '-c', 'user.email=o@example.com', 'commit', '-q', '-m', 'other'], ['push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`]]) assert.equal(spawnSync('git', ['-C', other, ...a]).status, 0);
    const r = await s.tick();
    assert.deepEqual([r.out.outcome, r.out.code], ['refused', 'adopt_remote_diverged'], JSON.stringify(r.out));
  }
  {
    // an UNCOMMITTED edit of a done node's file is never accepted as its output (nor rebuilt over): the first tick refuses, nothing bound
    const { h, s } = await takeOver(t, { moved: false, removed: false });
    writeFileSync(join(h.wt, 'src/b.txt'), 'b1 (not committed)\n');
    const r = await s.tick();
    assert.deepEqual([r.out.outcome, r.out.code], ['refused', 'rebind_takeover_uncommitted'], JSON.stringify(r.out));
    assert.match(r.out.reason, /commit and push them, or remove them/);
    assert.equal(readFileSync(join(h.wt, 'src/b.txt'), 'utf8'), 'b1 (not committed)\n');
    assert.ok(!s.journal()?.binding);
  }
  {
    const { s } = await takeOver(t, { moved: false, pr: null });
    const r = await s.tick();
    assert.deepEqual([r.out.outcome, r.out.code], ['refused', 'adopt_pr_missing'], JSON.stringify(r.out));
    assert.match(r.out.reason, /set publication none/);
  }
  {
    const { s } = await takeOver(t, { moved: false, config: { modelMap: { strong: BUILDER } } }); // the nodes' `inherit` tier is not mapped
    const r = await s.tick();
    assert.deepEqual([r.out.outcome, r.out.code], ['refused', 'adopt_routes_unmapped'], JSON.stringify(r.out));
  }
});

test('ASTF-173 the inherited PR closed after the take-over: no second PR is opened; the ticket stops naming the action', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { h, s } = await takeOver(t, { moved: false });
  s.passing('original', 'rx-1', predicted(h, s, {}));
  await s.run(() => Object.values(s.journal()?.ops ?? {}).some((o) => o.op === 'push')); // the PR step has not started yet
  const st = s.gh(); st.prs[0].state = 'CLOSED'; writeFileSync(join(h.fx.root, 'gh.json'), JSON.stringify(st));
  await s.run(() => Boolean(s.journal()?.blocked?.['T-1']));
  assert.equal(s.J().blocked['T-1'].code, 'pr_prior_not_open', JSON.stringify(s.J().blocked)); // ASTF-156's successor rule: never a second PR
  assert.equal(s.gh().calls.includes('pr create'), false, 'no second PR');
});

const KEEP_HAND = /keep what their edits intend and everything the failure does not require changing.*never revert, regenerate or rewrite those files/;

test('ASTF-173 a check that fails on the kept hand bytes gets targeted corrections that must keep them; corrections that change nothing park by name (never a Block); nothing is rebuilt or published', { skip: SKIP, timeout: 900000 }, async (t) => {
  const failsOnHand = { cmd: process.execPath, args: ['-e', "process.exit(require('fs').readFileSync('src/a.txt', 'utf8').includes('edited by hand') ? 1 : 0)"] };
  const { h, s, attempts0 } = await takeOver(t, { moved: false, config: { testCommands: { proof: failsOnHand, unit: PASS_CMD } } });
  s.passing('original', 'rx-1', predicted(h, s, {}));
  const out = await s.run((o) => Boolean(s.journal()?.blocked['T-1']) || o?.tickets?.['T-1']?.parked === 'proof_correction_no_effect');
  assert.equal(out.tickets['T-1'].parked, 'proof_correction_no_effect', JSON.stringify({ blocked: s.J().blocked, out: out.tickets }));
  assert.equal(s.J().blocked['T-1'], undefined);
  const S = s.S();
  assert.ok(S.deviations.length >= 1, 'a correction was tried');
  for (const d of S.deviations) assert.match(readFileSync(d.brief, 'utf8'), KEEP_HAND);
  assert.equal(S.ship_ready, undefined, 'never SHIP_READY on a failing check');
  assert.deepEqual(S.proof_failures.at(-1).failed.map((f) => f.name), ['proof'], 'the engine records which check failed, on the kept bytes');
  assert.equal(Object.values(s.J().ops).some((o) => ['commit', 'push', 'pr'].includes(o.op)), false, 'nothing published');
  assert.equal(readFileSync(join(h.wt, 'src/a.txt'), 'utf8'), 'a1 (edited by hand)\n', 'the hand bytes stay');
  assert.deepEqual(attemptsOf(S), attempts0, 'no builder ran again');
});

test('ASTF-173 a check on the kept hand bytes that needs one more line is corrected in place: the hand line is published with it, on top of the inherited head', { skip: SKIP, timeout: 900000 }, async (t) => {
  const needsLine = { cmd: process.execPath, args: ['-e', "process.exit(require('fs').readFileSync('src/a.txt', 'utf8').includes('needed line') ? 0 : 1)"] };
  const { h, s, attempts0 } = await takeOver(t, { moved: false, config: { testCommands: { proof: needsLine, unit: PASS_CMD } } });
  const fixed = 'a1 (edited by hand)\nneeded line\n';
  const behaviour = JSON.parse(readFileSync(join(h.fx.root, 'behaviour.json'), 'utf8'));
  h.fx.behave({ ...behaviour, unknown: { write: { 'src/a.txt': fixed } } }); // the correction brief names no NODE=
  const cand = predicted(h, s, { 'src/a.txt': fixed });
  await s.run(() => Boolean(s.S().deviations?.length));
  const [d] = s.S().deviations;
  assert.match(readFileSync(d.brief, 'utf8'), KEEP_HAND);
  s.passing('original', 'rx-1', cand);
  const primary = primaryReview(cand, { outcome: 'PASS', reviewer_identity: `claude:${PRIMARY.model}` });
  s.art('primary-original', { ...primary, deviation_rows: [{ id: d.id, outcome: 'PASS', evidence: 'one line appended; the hand line is intact' }] });
  const out = (await s.runEntry()).out;
  assert.equal(out.tickets['T-1'], 'owner', JSON.stringify({ out, blocked: s.J().blocked }));
  const S = s.S();
  assert.equal(S.deviations.length, 1, 'one correction was enough');
  assert.deepEqual(S.review_chain.map((r) => r.outcome), ['PASS']);
  const reviews = Object.values(s.J().ops).filter((o) => /\.(primary|second)/.test(o.op_id) && o.files?.prompt);
  assert.ok(reviews.length >= 2, 'both reviewers ran');
  for (const o of reviews) assert.ok(readFileSync(o.files.prompt, 'utf8').includes(`git diff ${h.handHead}`), 'each reviewer is told where the hand edits are');
  assert.ok(S.ship_ready, 'SHIP_READY');
  assert.deepEqual(attemptsOf(S), attempts0, 'no builder ran again');
  const published = originSha(h, `refs/heads/${BRANCH}`);
  assert.notEqual(published, h.handHead);
  assert.ok(ancestor(h, h.handHead, published), 'the inherited head stays an ancestor');
  assert.equal(spawnSync('git', ['--git-dir', h.o.origin, 'show', `${published}:src/a.txt`], { encoding: 'utf8' }).stdout, fixed);
});

// ---- review round 1 (ASTF-173) ----

test('ASTF-173 after the take-over the branch carries only the inherited head and the Factory\'s recorded commits: a later hand commit parks it by name before any move or publication', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { h, s } = await takeOver(t, { removed: false });
  const first = await s.tick();
  assert.notEqual(first.out.outcome, 'refused', JSON.stringify(first.out));
  writeFileSync(join(h.wt, 'src/b.txt'), 'b1 (committed later by hand)\n');
  h.wg('add', 'src/b.txt'); h.wg('-c', 'user.name=h', '-c', 'user.email=h@example.com', 'commit', '-q', '-m', 'later, not pushed');
  const later = h.wg('rev-parse', 'HEAD');
  const out = await s.run((o) => o.tickets?.['T-1']?.parked === 'adopt_branch_moved', 8);
  assert.match(out.tickets['T-1'].reason, /never moved or published silently/);
  assert.equal(Object.values(s.J().ops).some((o) => ['basesync', 'commit', 'push', 'pr'].includes(o.op)), false, 'no base move, nothing published');
  assert.equal(h.wg('rev-parse', 'HEAD'), later, 'the hand commit is untouched');
});

test('ASTF-173 a ticket bound without its first-tick record parks adopt_not_reconciled; two open PRs refuse adopt_pr_ambiguous', { skip: SKIP, timeout: 900000 }, async (t) => {
  {
    const { s } = await takeOver(t, { moved: false });
    assert.notEqual((await s.tick()).out.outcome, 'refused');
    const f = join(s.opts.stateDir, 'T-1-run-1', 'journal.json'), doc = JSON.parse(readFileSync(f, 'utf8'));
    delete doc.adopted; writeFileSync(f, JSON.stringify(doc));
    const r = await s.tick();
    assert.equal(r.out.tickets['T-1'].parked, 'adopt_not_reconciled', JSON.stringify(r.out));
  }
  {
    const { h, s } = await takeOver(t, { moved: false });
    const st = s.gh(); st.prs.push({ ...st.prs[0], number: 42, url: 'https://github.com/acme/widget/pull/42' }); writeFileSync(join(h.fx.root, 'gh.json'), JSON.stringify(st));
    const r = await s.tick();
    assert.deepEqual([r.out.outcome, r.out.code], ['refused', 'adopt_pr_ambiguous'], JSON.stringify(r.out));
    assert.match(r.out.reason, /#41, #42/);
  }
});

test('ASTF-173 an interrupted edit of the inherited PR (its body still the one read before the edit) is proven not applied and runs again; the author\'s text is kept', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { h, s } = await takeOver(t, { moved: false });
  writeFileSync(join(h.fx.root, 'gh.json.fail-edit'), '1');
  s.passing('original', 'rx-1', predicted(h, s, {}));
  await s.run(() => Boolean(s.journal()?.ship_ready?.['T-1']) || Object.keys(s.journal()?.blocked ?? {}).length > 0);
  const J = s.J();
  assert.deepEqual(J.blocked, {}, 'never a permanent pr_body_mismatch');
  assert.ok(Object.values(J.ops).some((o) => o.op === 'pr' && o.result?.outcome === 'nothing_ran' && o.result.via), 'the interrupted edit is proven not applied by its probe');
  assert.equal(J.ship_ready['T-1'].publication.pr.number, 41);
  const body = s.gh().prs[0].body;
  assert.ok(body.startsWith(AUTHOR_BODY.trimEnd()) && body.includes(EVIDENCE_MARK));
  assert.equal(s.gh().calls.includes('pr create'), false);
});

test('ASTF-173 a run pinned to another Factory version is refused adopt_runtime_pinned by name (INV-26), before any hand-over', { skip: SKIP, timeout: 900000 }, async (t) => {
  const { h, s, manifestPath } = await takeOver(t, { moved: false });
  const f = stateFile(h.wt), S = JSON.parse(readFileSync(f, 'utf8'));
  writeFileSync(f, JSON.stringify({ ...S, runtime: { digest: 'sha256:' + 'e'.repeat(64) } }));
  const v = verifyWave(manifestPath);
  assert.equal(v.code, 'adopt_runtime_pinned', JSON.stringify(v));
  assert.match(v.problems[0].detail, /INV-26.*archive it/);
  const r = await (await import('./supervisor.mjs')).tick(s.opts, {});
  assert.deepEqual([r.out.outcome, r.out.code], ['refused', 'adopt_runtime_pinned'], JSON.stringify(r.out));
});

// ---- the engine's `rebind --head` (take-over mode), through its CLI ----
const FAILING_SPEC = (n) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails on assertion', () => { assert.equal(1, ${n}); });\n`;
const TAP_RUNNER = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'spec/red.test.mjs'], format: 'tap' };
/** A hand-driven run with its work committed by hand (`files` committed over it, as hand edits): -> { fx, git, rebind }. */
function engineRun(t, { red = false, classified = false } = {}) {
  const nodes = red ? [{ id: 'r', writes: ['src/r.txt', 'spec/red.test.mjs'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'p', deps: ['r'], writes: ['src/p.txt'] }]
    : [{ id: 'a', writes: ['src/a.txt'] }];
  const behaviour = red ? { r: { write: { 'src/r.txt': 'r1\n' } }, p: { write: { 'src/p.txt': 'p1\n' } } } : { a: { write: { 'src/a.txt': 'a1\n' } } };
  const fx = fixture(t, { commit: true, nodes, behaviour, config: red ? { testCommands: { unit: TAP_RUNNER } } : {} });
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=h', '-c', 'user.email=h@example.com', ...a], { cwd: fx.repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  if (red) { mkdirSync(join(fx.repo, 'spec'), { recursive: true }); writeFileSync(join(fx.repo, 'spec', 'red.test.mjs'), FAILING_SPEC(2)); }
  if (classified) { // a light (low + STANDARD) plan: its START binds the classification lines
    const at = git('rev-parse', 'HEAD').slice(0, 12), text = readFileSync(fx.planFile, 'utf8');
    const narrative = `${text.slice(0, text.indexOf(BEGIN))}risk-floor: floor=STANDARD; classes=none; claimed=STANDARD; ai=STANDARD; final=STANDARD; paths=1; matched=0; base=${at}; head=planned; declaration=none\nclassification: complexity=low\n\n`;
    writeFileSync(fx.planFile, `${narrative}${BEGIN}\n${JSON.stringify({ run_id: 'run-1', event: 'START', timestamp: '2026-11-05T00:00:00Z', approved_plan_digest: narrativeDigest(`${narrative}${BEGIN}\n${END}\n`) })}\n${END}\n`);
  }
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  const ok = (r) => assert.equal(r.status, 0, r.stdout + r.stderr);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  if (red) { ok(fx.gate('red', { node: 'r', command: 'unit' })); ok(fx.cli('drive')); }
  git('add', '-A'); git('commit', '-q', '-m', 'work by hand');
  const hand = (files) => { for (const [p, c] of Object.entries(files)) writeFileSync(join(fx.repo, p), c); git('add', '-A'); git('commit', '-q', '-m', 'hand edit'); return git('rev-parse', 'HEAD'); };
  const rebind = (head) => fx.cli('rebind', { reason: 'take-over', head });
  return { fx, git, hand, rebind, ok };
}
const codeOf = (r) => /\b(rebind_[a-z_]+)\b/.exec(r.stdout + r.stderr)?.[1] ?? null;

test('ASTF-173 rebind --head: a changed RED spec of a node with a done dependent is invalidated (owed again), never left as old evidence', { skip: SKIP, timeout: 600000 }, (t) => {
  const { fx, hand, rebind, ok } = engineRun(t, { red: true });
  const S0 = fx.readState();
  assert.ok(S0.gates.red.r && S0.nodes.p.state === 'done', 'RED accepted, and r has a done dependent');
  const head = hand({ 'spec/red.test.mjs': FAILING_SPEC(3) }); // the hand edit changes the RED spec
  const r = rebind(head);
  ok(r);
  const S = fx.readState();
  assert.equal(S.gates.red.r, undefined, 'the old RED evidence is not kept for the changed spec');
  assert.ok(S.gates.red_invalid?.r, 'recorded invalid: the ordinary owed path re-proves it');
  assert.deepEqual(r.out.takeover.kept, ['r']);
});

test('ASTF-173 rebind --head refuses another head; with nothing drifted, or on a reviewed run, it keeps nothing and never refuses', { skip: SKIP, timeout: 600000 }, (t) => {
  const { fx, git, hand, rebind, ok } = engineRun(t);
  const none = rebind(git('rev-parse', 'HEAD'));
  ok(none);
  assert.deepEqual([none.out.takeover.kept, none.out.takeover.restored], [[], []], 'nothing drifted: nothing kept, no refusal');
  const head = hand({ 'src/a.txt': 'a1 (edited by hand)\n' });
  assert.equal(codeOf(rebind('0'.repeat(40))), 'rebind_takeover_head');
  const raw = readFileSync(fx.stateFile(), 'utf8');
  // a reviewed run keeps nothing by take-over: drift after the review stays the engine's post_freeze_drift path (no rebind, no refusal)
  fx.editState((x) => { x.review_chain = [{ review_execution: 'rx-0', kind: 'original', outcome: 'FAIL' }]; });
  const reviewed = rebind(head);
  ok(reviewed);
  assert.deepEqual([reviewed.out.takeover.kept, reviewed.out.takeover.reviewed], [[], true]);
  assert.equal(JSON.parse(readFileSync(fx.stateFile(), 'utf8')).nodes.a.fps['src/a.txt'], JSON.parse(raw).nodes.a.fps['src/a.txt'], 'nothing re-bound');
  writeFileSync(fx.stateFile(), raw);
  ok(rebind(head));
});

test('ASTF-173 rebind --head: kept hand bytes of a light (low + STANDARD) run raise it to two independent reviews (raise-only, recorded)', { skip: SKIP, timeout: 600000 }, (t) => {
  const { fx, hand, rebind, ok } = engineRun(t, { classified: true });
  assert.equal(fx.readState().classification.complexity, 'low');
  ok(rebind(hand({ 'src/a.txt': 'a1 (edited by hand)\n' })));
  const S = fx.readState();
  assert.equal(S.classification.complexity, 'medium');
  assert.ok(S.events.some((e) => e.type === 'CLASSIFICATION_RAISED' && e.point === 'takeover-hand-edits'));
});

test('ASTF-173 rebind --head on an already reviewed run with nothing drifted is a no-op, so its take-over is not refused', { skip: SKIP, timeout: 600000 }, (t) => {
  const { fx, git, rebind, ok } = engineRun(t);
  fx.editState((x) => { x.review_chain = [{ review_execution: 'rx-0', kind: 'original', outcome: 'PASS' }]; });
  const r = rebind(git('rev-parse', 'HEAD'));
  ok(r);
  assert.deepEqual(r.out.takeover.kept, []);
});

test('ASTF-173 factoryEvidence: the Factory\'s own evidence below the mark (a later take-over of the same PR) is recognised and replaced; anything else is not', () => {
  const body = publishBody({ key: 'T-1', run_id: 'run-1', plan: '.specs/plans/T-1.md' }, { candidate: 'c'.repeat(64), ship_ready_seq: 3 }, { branch: BRANCH, base: 'main', identity: 'github.com/acme/widget' }, {}, '');
  const kept = keptBody(AUTHOR_BODY, body);
  assert.equal(factoryEvidence(evidenceOf(kept), 'T-1'), true);
  assert.equal(factoryEvidence(evidenceOf(kept), 'T-2'), false, 'another ticket\'s evidence is not this one\'s');
  assert.equal(factoryEvidence('someone wrote this below the mark\n---\nOpened by the ship-ticket Factory.', 'T-1'), false);
  assert.equal(factoryEvidence(evidenceOf(keptBody(kept, 'NEW EVIDENCE\n')), 'T-1'), false);
  assert.equal(factoryEvidence(`${evidenceOf(kept)}\nA note the user appended.\n`, 'T-1'), false, 'text after the footer is the user\'s: never replaced');
  assert.equal(authorOf(keptBody(kept, body)), AUTHOR_BODY.trimEnd(), 'replacing it keeps the author\'s text');
});

// ---- test effectiveness: each guard of the take-over, planted as a mutant, is killed by an assertion ----
const PURE_MUTANTS = [
  ['publish-ops.mjs', 'factory evidence of any ticket', "evidence.startsWith(`Ticket ${key} (reference only: this PR closes no ticket), run `)", "evidence.startsWith('Ticket ')", (p) => { const b = p.publishBody({ key: 'T-2', run_id: 'r', plan: 'p' }, { candidate: 'c'.repeat(64) }, { branch: BRANCH, base: 'main', identity: 'github.com/a/b' }, {}, ''); assert.equal(p.factoryEvidence(b, 'T-1'), false); }],
  ['wave.mjs', 'cutoff dropped', "  if (!recoveryDefaultsLegacy(start)) return 'adopt_start_after_cutoff';\n", '', checkAdoptionProblem],
  ['wave.mjs', 'state run id not compared', "facts?.state_run_id !== ticket.run_id", 'false', checkAdoptionProblem],
  ['wave.mjs', 'branch not compared', "facts?.head_branch !== ticket.branch", 'false', checkAdoptionProblem],
  ['wave.mjs', 'dependencies allowed', "if (ticket.deps.length) return 'adopt_dependencies';", '', checkAdoptionProblem],
  ['wave.mjs', 'automatic merge allowed', "if (mergeStrategyOf(manifest) !== DEFAULT_MERGE_STRATEGY) return 'adopt_merge_strategy';", '', checkAdoptionProblem],
  ['wave.mjs', 'deployment allowed', "if ((manifest.deployment ?? []).length) return 'adopt_deployment';", '', checkAdoptionProblem],
  ['wave.mjs', 'no facts binds', "return adopt ? adoptBinding(planText, { runId, now, repo, adopt }) : { ok: false, reason: 'wave_line_missing' };", "return adoptBinding(planText, { runId, now, repo, adopt: adopt ?? { manifest: { tickets: [] }, ticket: { run_id: runId, deps: [] }, facts: { state_run_id: runId } } });", checkAdoptionProblem],
  ['publish-ops.mjs', 'author text dropped', "export const keptBody = (current, evidence) => `${authorOf(current) ? `${authorOf(current)}\\n\\n` : ''}${EVIDENCE_MARK}\\n${evidence}`;", "export const keptBody = (current, evidence) => `${EVIDENCE_MARK}\\n${evidence}`;", checkKeptBody],
];
for (const [file, name, from, to, check] of PURE_MUTANTS) {
  mutationTest(`ASTF-173 take-over mutant ${file} ${name} is killed by an assertion`, async () => {
    const { mod, cleanup } = await importMutant(join(HERE, file), from, to, name);
    try { assert.throws(() => check(mod), assert.AssertionError, `mutant ${name} survived`); } finally { cleanup(); }
  });
}
// the supervised guards: the mutated tree is copied whole (the run pins that copy at init), and only the killing test runs
const SKILLS = join(HERE, '..', '..'), REL = join('ship-ticket', 'scripts', 'supervisor-adopt.test.mjs');
const RUN_MUTANTS = [
  ['supervisor.mjs', 'gh repo doubled', "'--repo', `github.com/${g.owner}/${g.repo}`,", "'--repo', `github.com/${idr.identity}`,", 'the composite shape'],
  ['run-engine.mjs', 'changed RED kept', '        if (what?.changed.length) invalidateRed(E, d, what);\n      }\n      // kept bytes', '      }\n      // kept bytes', 'changed RED spec'],
  ['run-engine.mjs', 'reviewed run refused', "    if (takeover && (S.freeze || S.review_chain.length)) return { ...view(E), takeover: { kept: [], restored: [], reviewed: true } };", "    if (takeover && (S.freeze || S.review_chain.length)) throw coded('rebind_takeover_reviewed', 'x');", 'on an already reviewed run'],
  ['run-engine.mjs', 'reviewed run rebound', "    if (takeover && (S.freeze || S.review_chain.length)) return { ...view(E), takeover: { kept: [], restored: [], reviewed: true } };", '', 'refuses another head'],
  ['run-engine.mjs', 'another head rebound', "head !== ctx.head) throw coded('rebind_takeover_head'", "false) throw coded('rebind_takeover_head'", 'refuses another head'],
  ['run-engine.mjs', 'nothing drifted refused', '    if (!nodes.length && takeover) return { ...view(E), takeover: { kept: [], restored: [] } };', '', 'refuses another head'],
  ['run-engine.mjs', 'kept bytes not raised', "      if (kept.length && S.classification && S.classification.complexity === 'low') {", '      if (false) {', 'raise it to two'],
  ['supervisor.mjs', 'later hand commit followed', '  if (!now || ok.has(now)) return null;', '  return null;', 'a later hand commit'],
  ['supervisor.mjs', 'unreconciled ticket stepped', "        if (ctx.adopted.has(key) && !J.doc.adopted?.[key]) {", '        if (false) {', 'adopt_not_reconciled'],
  ['supervisor.mjs', 'two open PRs taken', '  if (mine.length !== 1) return no(', '  if (mine.length < 1) return no(', 'adopt_pr_ambiguous'],
  ['publish-ops.mjs', 'inherited PR body taken as recorded only', "  const priorHolds = s.keep_author ? evidenceOf(p.body ?? '') === null || ev(p.body) === s.prior_body_sha256 || factoryEvidence(evidenceOf(p.body ?? ''), s.ticket) : live === s.prior_body_sha256;", '  const priorHolds = live === s.prior_body_sha256;', 'the composite shape'],
  ['publish-ops.mjs', 'kept-author body verified whole', "  const ev = (b) => (s.keep_author ? bodyDigest(evidenceOf(b ?? '') ?? '') : bodyDigest(b ?? ''));", "  const ev = (b) => bodyDigest(b ?? '');", 'the composite shape'],
  ['wave.mjs', 'older pinned version handed over', '  const older = takeoverRuntimeProblem(manifestPath);\n  if (older) return older;\n', '', 'pinned to another'],
  ['supervisor.mjs', 'committed hand edits not kept', '  const r = ctx.deps.rebindTakeover(t, head);\n', '  const r = { ok: true, kept: [], restored: [], rerun: [] };\n', 'the composite shape'],
  ['run-engine.mjs', 'uncommitted bytes accepted', "      if (st.status !== 0 || st.stdout.trim()) throw coded('rebind_takeover_uncommitted'", "      if (false) throw coded('rebind_takeover_uncommitted'", 'a remote someone else moved'],
  ['run-engine.mjs', 'a stale built node not restored', "    const builtBefore = (id, n) => n.state === 'stale' || (n.state === 'pending' && lastOf(id)?.status === 'abandoned');", '    const builtBefore = () => false;', 'an attempt an earlier boot left'],
  ['supervisor.mjs', 'an earlier boot\'s attempt not settled first', "  if ((S.attempts ?? []).some((a) => LIVE.includes(a.status))) ctx.deps.reconcile(t); // an earlier boot's attempt: the engine's own sweep\n", '', 'an attempt an earlier boot left'],
  ['supervisor.mjs', 'unpushed commits published', "      return no('adopt_unpushed_commits',", "      if (false) return no('adopt_unpushed_commits',", 'what cannot be taken over'],
  ['supervisor.mjs', 'no independent primary needed', "  if (!primaries.length) return { code: 'adopt_review_route_missing'", "  if (false) return { code: 'adopt_review_route_missing'", 'what cannot be taken over'],
  ['supervisor.mjs', 'manifest primary routes ignored', "  strong = distinctRoutes([...strong, ...reviewRoutesOf(ctx.manifest, 'primary')])", "  strong = distinctRoutes([...strong])", 'part of the work is still uncommitted'],
  ['publish-ops.mjs', 'a second PR opened', '      ...(Number.isSafeInteger(prevPr?.number) ? {', '      ...(false ? {', 'the inherited PR closed'],
  ['publish-ops.mjs', 'inherited head refused as a parent', '  if (s.parent === s.adopted_head || s.parent === s.prior_oid) return null;', '  if (s.parent === s.prior_oid) return null;', 'part of the work is still uncommitted'],
  ['publish-ops.mjs', 'inherited head never published as it is', "const asIs = typeof s.adopted_head === 'string' && h.head === s.adopted_head && !h.delta.length;", 'const asIs = false;', 'hold all the work'],
  ['base-recovery.mjs', 'identical base change protected', '    && !(entry(T, p) !== null && entry(T, p) === entry(newBase, p)));', ');', 'merge base is newer than the pin'],
];
for (const [file, name, from, to, pattern] of RUN_MUTANTS) {
  mutationTest(`ASTF-173 take-over mutant ${file} ${name} is killed by an assertion`, { skip: SKIP, timeout: 900000 }, async () => {
    const src = readFileSync(join(HERE, file), 'utf8');
    assert.equal(src.split(from).length - 1, 1, `mutation site for ${name} must match exactly once`);
    const { VERIFY_MUTATION: _v, NODE_TEST_CONTEXT: _c, ...env } = process.env;
    const r = await runMutantAsync({ root: SKILLS, testRel: REL, overrides: { [join('ship-ticket', 'scripts', file)]: src.replace(from, () => to) }, env, args: ['--test-name-pattern', pattern], timeout: 600000 });
    const v = classify(r);
    assert.equal(v.verdict, 'killed', `mutant ${name}: ${JSON.stringify(v)}`);
  });
}

test('ASTF-173 not recoverable as it is: a run without succession on a moved base, and a DAG whose bytes are gone, stop by name; nothing is published', { skip: SKIP, timeout: 900000 }, async (t) => {
  {
    // a legacy-placement run (init supplies no succession to it) whose base moved: reviewed, then never published stale
    const { h, s } = await takeOver(t, { removed: false, config: { succession: undefined, redEnvironment: undefined, durableRun: false } });
    s.passing('original', 'rx-1', predicted(h, s, {}));
    const out = await s.run((o) => o.tickets?.['T-1']?.parked === 'base_drift_needs_succession');
    assert.match(out.tickets['T-1'].reason, /rebase, then an owner RETRY, or a succession run/);
    assert.equal(Object.values(s.J().ops).some((o) => ['commit', 'push', 'pr'].includes(o.op)), false, 'nothing published');
    assert.deepEqual(s.gh().calls.filter((c) => c !== 'pr list'), []);
  }
  {
    const { h, s } = await takeOver(t, { moved: false });
    rmSync(join(h.wt, h.dagRel)); // the DAG the manifest names: its bytes are gone (never invented)
    const r = await s.tick(); // keeping the hand edit is an engine command, which verifies the binding first: refused before anything is bound
    assert.deepEqual([r.out.outcome, r.out.code], ['refused', 'dag_mismatch'], JSON.stringify(r.out));
    assert.match(r.out.reason, /pass a file with the bound digest/);
    assert.ok(!s.journal()?.binding, 'nothing bound, nothing ran without its DAG');
  }
});
