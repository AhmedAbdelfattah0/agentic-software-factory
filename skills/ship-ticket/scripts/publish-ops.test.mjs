/**
 * PR-6a acceptance (CONSOLIDATED §8 P3 "duplicate PR refusal and journal negatives with fake providers"; §14.4 #5 interrupted
 * publication). The supervisor, its journal, the durable launcher and the publication child are REAL; the remote is a REAL local
 * bare repository reached through a github.com URL (url.<bare>.insteadOf), so `git push`/`ls-remote` are real git; `gh` is a
 * fake on PATH (fake-gh.cjs, a JSON PR store) and a `git` shim on PATH logs every push/ls-remote ATTEMPT and can SIGKILL the
 * publication child right after an effect (a lost response). Crashes are real SIGKILLs. No network.
 * Counts are of ATTEMPTS (invocations logged by the fakes), never of resulting objects, so a replay cannot hide behind an
 * idempotent provider; the fake gh enforces A9 (one OPEN PR per head->base, INFERRED from GitHub) only where a test says so.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync, chmodSync, realpathSync, statSync, readdirSync, symlinkSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tick, run as runSupervisor, verifyRemoteBase, clearPredecessorBlock } from './supervisor.mjs';
import { fixture, withOrigin, passReview } from './engine-test-fixture.mjs';
import { RETIRED_AUTHORITY_EVENTS } from './run-state.mjs';
import { MAX_PROBES } from './supervisor-journal.mjs';
import { parseLsRemote, matchPrs, publishPreconditions, publishTarget, publishTitle, statusPaths, publishBody, bodyDigest, defuseClosingKeywords, planSection, publishStep, publishProofRefusal } from './publish-ops.mjs';
/** D11: the former count limits, kept here only so the tests prove the work goes past them. */
const FORMER_NOTHING_RAN_LIMIT = 4;
import { pinBaseRecord, baseCandidate } from './engine-base-read.mjs';
import { proofInputs, sameBinding, sameInputs } from './engine-prove.mjs';
import * as SP from './security-plan.mjs';
import { planNarrativeDigest } from './engine-dag.mjs';
import { planSync, applySync } from './base-recovery.mjs';
import { durablePaths } from './lib/run-placement.mjs';
import { CODEX_ROUTE, makeWorld, worldDeps, opts, effects, journal, journalFile, readState, writeState, WAVE_ID } from './supervisor.test-helper.mjs';
import { waitFor } from './test-wait.test-helper.mjs';
import { mutationTest } from './lib/mutation.test-helper.mjs';
import { exhaustiveTest } from './lib/exhaustive.test-helper.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, 'supervisor.test-helper.mjs');
const SKIP = process.platform === 'win32' ? 'process groups, the durable launcher and the shell shims are POSIX here' : false;
const REAL_GIT = (SKIP ? '' : spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout?.trim()) || '/usr/bin/git';
const X = 'a'.repeat(64);
const IDENTITY = 'github.com/acme/widget';
const URL = 'https://github.com/acme/widget.git';
const GH_HELPER_URL = pathToFileURL(join(HERE, 'merge-ops.test-helper.mjs')).href; // the fake gh's read-only `gh api` world (ASTF-175)
const live = (o) => o.state !== 'recorded';
/** D10: an op's envelope counts only once its launcher leader is gone (engine-attempts.mjs workerResult). */
const leaderAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// The git shim is /bin/sh so that only push and ls-remote (the first non-dash argument) pay for a node process; every other
// git call, candidate identity's included, execs the real git. exec keeps the pid and the parent the node part signals.
const shWord = (s) => `'${s.replaceAll("'", `'\\''`)}'`; // one shell word, whatever the temp path holds
const GIT_SHIM = (realGit, node, log) => `#!/bin/sh
for a in "$@"; do
  case "$a" in
    -*) ;;
    push|ls-remote) exec ${shWord(node)} ${shWord(log)} "$@" ;;
    *) break ;;
  esac
done
exec ${shWord(realGit)} "$@"
`;
// Its node part: every push/ls-remote ATTEMPT is logged; `pub.kill_after` = { push: n, 'ls-remote': n } SIGKILLs the parent
// (the publication child) right after the n-th such REAL command completed: the effect happened, its response is lost.
const GIT_LOG = (realGit) => `'use strict';
const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const W = process.env.SUP_WORLD, a = process.argv.slice(2);
const sub = a.find((x) => !x.startsWith('-'));
const pub0 = W ? (JSON.parse(fs.readFileSync(path.join(W, 'world.json'), 'utf8')).pub || {}) : {};
const failFirst = W && (sub === 'push' || sub === 'ls-remote') && (pub0.fail_first || {})[sub] ? (() => { const f = path.join(W, 'fails-' + sub); const k = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1; fs.writeFileSync(f, String(k)); return k <= pub0.fail_first[sub]; })() : false;
if (W && (sub === 'push' || sub === 'ls-remote') && ((pub0.fail || {})[sub] || failFirst)) {
  fs.appendFileSync(path.join(W, 'effects.jsonl'), JSON.stringify({ kind: 'git:' + sub, argv: a, status: 128, failed: true, pid: process.pid }) + '\\n');
  process.stderr.write('fatal: unable to access (fake outage)'); process.exit(128);
}
if (W && sub === 'push' && pub0.kill_before_push) { // the act marker is written, the push never runs: killed in between
  fs.appendFileSync(path.join(W, 'effects.jsonl'), JSON.stringify({ kind: 'git:push', argv: a, killed_before: true, pid: process.pid }) + '\\n');
  fs.writeFileSync(path.join(W, 'killed'), 'git:push:before'); process.kill(process.ppid, 'SIGKILL'); process.exit(137);
}
const r = spawnSync(${JSON.stringify(realGit)}, a, { stdio: ['inherit', 'pipe', 'pipe'] });
if (W && (sub === 'push' || sub === 'ls-remote')) {
  fs.appendFileSync(path.join(W, 'effects.jsonl'), JSON.stringify({ kind: 'git:' + sub, argv: a, status: r.status, pid: process.pid }) + '\\n');
  const pub = JSON.parse(fs.readFileSync(path.join(W, 'world.json'), 'utf8')).pub || {};
  const n = (pub.kill_after || {})[sub];
  if (n) { const f = path.join(W, 'hits-git-' + sub); const k = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1; fs.writeFileSync(f, String(k));
    if (k === n) { fs.writeFileSync(path.join(W, 'killed'), 'git:' + sub + ':' + n); process.kill(process.ppid, 'SIGKILL'); } }
}
process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status ?? 1;
`;

// The fake gh: a JSON PR store (gh.json). `pr list` returns EVERY stored PR whatever --head says (the client filter is what is
// tested), minus the hidden ones; `pr create` appends one PR (head OID read from the bare remote) and prints its URL.
// pub: { a9: true (refuse a 2nd OPEN head->base), lost_create: true (SIGKILL the parent after creating), hide: k (hide a created
// PR from the next k lists), kill_after_list: n (SIGKILL the parent after the n-th list) }.
const FAKE_GH = (realGit) => `#!${process.execPath}
'use strict';
const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const W = process.env.SUP_WORLD, a = process.argv.slice(2);
const flag = (k) => { const i = a.indexOf('--' + k); if (i >= 0) return a[i + 1]; const e = a.find((x) => x.startsWith('--' + k + '=')); return e ? e.slice(k.length + 3) : undefined; };
const pub = JSON.parse(fs.readFileSync(path.join(W, 'world.json'), 'utf8')).pub || {};
const sf = path.join(W, 'gh.json');
const st = fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, 'utf8')) : { prs: [], next: 100, hidden: {} };
const save = () => { fs.writeFileSync(sf + '.tmp', JSON.stringify(st)); fs.renameSync(sf + '.tmp', sf); };
const log = (e) => fs.appendFileSync(path.join(W, 'effects.jsonl'), JSON.stringify({ ...e, pid: process.pid }) + '\\n');
const [c1, c2] = a;
log({ kind: 'gh:call', argv: a }); // ASTF-155: EVERY invocation, logged on entry (an out-of-scope call is visible)
if (c1 === 'pr' && c2 === 'merge') { log({ kind: 'gh:merge', argv: a }); process.stderr.write('fake gh: merge is never expected here'); process.exit(1); }
// ASTF-175: read-only \`gh api\` calls are answered by merge-ops.test-helper.mjs's fakeGh (as acceptance-single-task.test.mjs wires it) over a
// world built per call from greenWorld with the LIVE head of the PR the call names (its number, or a head sha in the path), the base tip
// (refs/heads/main) and their merge base, the stored PR number and this repository. Its CI is reported but EMPTY (no check run, no workflow
// run: never green), so an Owner Merge validation settles for real (the owner's hand-off, never SHIPPED); \`pub.ci_green\` keeps greenWorld's CI
if (c1 === 'api') {
  const g = (args) => (spawnSync(${JSON.stringify(realGit)}, ['--git-dir', path.join(W, 'remote.git'), ...args], { encoding: 'utf8' }).stdout || '').trim();
  const p = a[a.length - 1], prsNow = st.prs.map((x) => ({ ...x, live: g(['rev-parse', '--verify', '--quiet', 'refs/heads/' + x.headRefName]) }));
  const n = /\\/pulls\\/(\\d+)/.exec(p), shas = p.match(/[0-9a-f]{40}/g) || [];
  const pr = (n && prsNow.find((x) => x.number === Number(n[1]))) || prsNow.find((x) => x.live && shas.includes(x.live)) || prsNow[0];
  const base = g(['rev-parse', 'refs/heads/main']), head = (pr && pr.live) || base, mb = g(['merge-base', base, head]);
  import(${JSON.stringify(GH_HELPER_URL)}).then(({ greenWorld, fakeGh, HEAD, BASE, MB, REPO }) => {
    let Wd = greenWorld({ ...(pub.ci_green ? {} : { check_runs: [], runs: [], jobs: {} }), ...(pub.gh_world || {}) }); // \`gh_world\`: world overrides (ASTF-175)
    Wd = JSON.parse(JSON.stringify(Wd).split(HEAD).join(head).split(BASE).join(base).split(MB).join(mb).split(REPO).join('acme/widget'));
    Wd.pr.number = pr ? pr.number : 0; Wd.pr.head.ref = pr ? pr.headRefName : 'none';
    if (pr) { Wd.pr.state = pr.state === 'OPEN' ? 'open' : 'closed'; Wd.pr.merged = pr.state === 'MERGED'; Wd.pr.base.ref = pr.baseRefName || Wd.pr.base.ref; } // the stored PR's state and base
    const lw = path.join(W, 'gh-api-world.' + process.pid + '.json'); fs.writeFileSync(lw, JSON.stringify(Wd));
    const r = fakeGh(lw)(a); fs.rmSync(lw, { force: true }); fs.rmSync(lw + '.calls.jsonl', { force: true });
    process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status ?? 1;
  });
  return;
}
if (c1 !== 'pr') { process.stderr.write('fake gh: only pr list|create|edit'); process.exit(2); }
const moveHead = (head) => { // a cooperating process fast-forwards the remote branch to an UNREVIEWED commit U
  // an explicit identity: commit-tree in the bare remote must not depend on the host's git config or identity auto-detection
  // (CI runners have neither; without it the move silently did nothing and the test raced nothing)
  const env = { ...process.env, GIT_AUTHOR_NAME: 'u', GIT_AUTHOR_EMAIL: 'u@example.com', GIT_COMMITTER_NAME: 'u', GIT_COMMITTER_EMAIL: 'u@example.com' };
  const g = (args) => { const r = spawnSync(${JSON.stringify(realGit)}, ['--git-dir', path.join(W, 'remote.git'), ...args], { encoding: 'utf8', env });
    if (r.status !== 0) { process.stderr.write('fake gh: the head move failed: ' + r.stderr); process.exit(70); } return r.stdout.trim(); };
  const cur = g(['rev-parse', 'refs/heads/' + head]);
  const u = g(['commit-tree', cur + '^{tree}', '-p', cur, '-m', 'unreviewed']);
  g(['update-ref', 'refs/heads/' + head, u, cur]);
  fs.writeFileSync(path.join(W, 'moved'), u);
};
if (c2 === 'list') {
  log({ kind: 'gh:list', argv: a });
  if (pub.move_on_list && !fs.existsSync(path.join(W, 'moved'))) moveHead(flag('head'));
  if (pub.track_head) for (const p of st.prs) if (p.state === 'OPEN') { // as GitHub does: a push to the head branch moves the PR's head (ASTF-135)
    const ls = spawnSync(${JSON.stringify(realGit)}, ['ls-remote', path.join(W, 'remote.git'), 'refs/heads/' + p.headRefName], { encoding: 'utf8' });
    const oid = (ls.stdout.split('\\t')[0] || '').trim(); if (oid) p.headRefOid = oid; }
  const out = st.prs.filter((p) => !(st.hidden[p.number] > 0));
  for (const k of Object.keys(st.hidden)) if (st.hidden[k] > 0) st.hidden[k] -= 1;
  save();
  process.stdout.write(JSON.stringify(out));
  if (pub.kill_after_list) { const f = path.join(W, 'hits-gh-list'); const k = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1; fs.writeFileSync(f, String(k));
    if (k === pub.kill_after_list) { fs.writeFileSync(path.join(W, 'killed'), 'gh:list:' + k); process.kill(process.ppid, 'SIGKILL'); } }
  process.exit(0);
}
if (c2 === 'edit') { // ASTF-156: the body of a recorded PR is updated for a follow-up candidate
  log({ kind: 'gh:edit', argv: a });
  const p = st.prs.find((x) => x.number === Number(a[2]));
  if (!p) { process.stderr.write('no pull request found'); process.exit(1); }
  if (pub.drop_edit && (pub.drop_edit === 'always' || !fs.existsSync(path.join(W, 'dropped')))) { fs.writeFileSync(path.join(W, 'dropped'), '1'); process.exit(1); } // the edit never lands (once, or always)
  p.body = fs.readFileSync(flag('body-file'), 'utf8');
  save();
  process.stdout.write(p.url + '\\n');
  process.exit(0);
}
if (c2 === 'create') {
  log({ kind: 'gh:create', argv: a });
  if (pub.move_on_create && !fs.existsSync(path.join(W, 'moved'))) moveHead(flag('head'));
  const [owner, name] = flag('repo').split('/').slice(-2), head = flag('head'), base = flag('base');
  if (pub.a9 && st.prs.some((p) => p.state === 'OPEN' && p.headRefName === head && p.baseRefName === base && !p.isCrossRepository)) { process.stderr.write('a pull request for branch already exists'); process.exit(1); }
  const ls = spawnSync(${JSON.stringify(realGit)}, ['ls-remote', path.join(W, 'remote.git'), 'refs/heads/' + head], { encoding: 'utf8' });
  const number = st.next++;
  const url = 'https://github.com/' + owner + '/' + name + '/pull/' + number;
  st.prs.push({ number, state: 'OPEN', headRefName: head, headRefOid: (ls.stdout.split('\\t')[0] || '').trim(), baseRefName: base,
    headRepository: { id: 'R1', name }, headRepositoryOwner: { id: 'O1', login: owner }, isCrossRepository: false, url, title: flag('title'),
    body: fs.readFileSync(flag('body-file'), 'utf8') });
  if (pub.hide) st.hidden[number] = pub.hide;
  save();
  if (pub.lost_create) { fs.writeFileSync(path.join(W, 'killed'), 'gh:create'); process.kill(process.ppid, 'SIGKILL'); }
  process.stdout.write(url + '\\n');
  process.exit(0);
}
if (c2 === 'edit') { // ASTF-135: only the reused PR's body
  log({ kind: 'gh:edit', argv: a });
  const p = st.prs.find((x) => x.number === Number(a[2]));
  if (!p) { process.stderr.write('no such pull request'); process.exit(1); }
  p.body = fs.readFileSync(flag('body-file'), 'utf8');
  save();
  process.exit(0);
}
process.exit(2);
`;

function sh(cwd, ...args) {
  const r = spawnSync(REAL_GIT, args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * A wave of tickets (default T1) at owner_publish with `publication: pull_request` and real repositories: main (the merge base)
 * on ONE bare remote behind the github.com URL, each ticket its own work tree and branch feat/<key> with the SHIP commit (unless
 * `commit: false`). The reviewed candidate X is the ENGINE'S candidate id (baseCandidate) of that content. `drift: true` then
 * commits DIFFERENT content after X was taken (a concurrent amend). Returns T1's { wt, commit, X } at top level plus `tickets`.
 */
function pubWorld(t, { keys = ['T1'], publication = 'pull_request', merge_strategy, commit = true, drift = false, title = 'Widget: add a', pub = {}, prs = [], state = {}, slots, extra = {} } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pub-')));
  t.after(() => { killWorld(dir); rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }); // a killed group may still be writing
  makeWorld(dir, keys.map((key) => ({ key, phase: 'published' })), { publication: publication ?? undefined, merge_strategy, slots });
  const bare = join(dir, 'remote.git');
  sh(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  const seedDir = join(dir, 'seed');
  sh(dir, 'init', '-q', '-b', 'main', seedDir);
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) sh(seedDir, 'config', k, v);
  writeFileSync(join(seedDir, 'README.md'), 'base\n');
  sh(seedDir, 'add', '-A'); sh(seedDir, 'commit', '-q', '-m', 'base');
  sh(seedDir, 'push', '-q', bare, 'main');
  const base = sh(seedDir, 'rev-parse', 'HEAD');
  const tickets = {};
  for (const key of keys) {
    const wt = join(dir, 'wt', key);
    sh(dir, 'clone', '-q', bare, wt);
    for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], [`url.${bare}.insteadOf`, URL]]) sh(wt, 'config', k, v);
    sh(wt, 'remote', 'set-url', 'origin', URL);
    sh(wt, 'checkout', '-q', '-b', `feat/${key}`);
    mkdirSync(join(wt, 'src'), { recursive: true });
    mkdirSync(join(wt, '.specs', 'plans'), { recursive: true });
    writeFileSync(join(wt, 'src', `${key}.txt`), `the candidate of ${key}\n`);
    for (const [f, c] of Object.entries(extra)) writeFileSync(join(wt, f), c); // more reviewed content (in X)
    // an APPROVED plan: a RUN-STATE block and the run's plan_digest (ASTF-155 renders only the approved plan's text)
    const planText = `# ${title}\n\nthe plan\n\n<!-- RUN-STATE:BEGIN -->\n<!-- RUN-STATE:END -->\n`;
    writeFileSync(join(wt, '.specs', 'plans', `${key}.md`), planText);
    const mb = { remote: 'origin', identity: IDENTITY, ref: 'main', sha: base, merge_base: base };
    const exclusions = [`.specs/plans/${key}.md`, 'session-log.md'];
    const cs = { config: { pinnedBase: { remote: 'origin' }, base: 'main' }, base: mb };
    const X = baseCandidate(wt, cs, exclusions).candidate_id;
    assert.match(X, /^[0-9a-f]{64}$/, 'the engine candidate of the reviewed content');
    let head = base;
    if (commit) { sh(wt, 'add', '-A'); sh(wt, 'commit', '-q', '-m', `${key}: the SHIP commit`); head = sh(wt, 'rev-parse', 'HEAD'); }
    if (drift) { writeFileSync(join(wt, 'src', `${key}.txt`), 'UNREVIEWED content\n'); sh(wt, 'commit', '-q', '-a', '--amend', '-m', `${key}: amended`); head = sh(wt, 'rev-parse', 'HEAD'); }
    const S = readState(dir, key);
    writeState(dir, key, { ...S, seq: 9, events: [{ seq: 8, type: 'GATE', gate: 'ship-ready', ok: true, code: 'ship_ready' }],
      config: { ...S.config, pinnedBase: { remote: 'origin' }, base: 'main' }, pinned_exclusions: exclusions,
      review_chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: X, second_opinion_route: 'codex', second_opinion_outcome: 'PASS' }], // a complete PASS (the merge child now reads this state)
      freeze: { candidate: X, base: mb, seq: 6 }, local_proof: { candidate_id: X, commands: [{ name: 'unit', result: 'pass', exit_code: 0 }] }, ship_ready: { candidate_id: X, seq: 8, base: mb }, // B59: a proof that ran and passed
      base: { ...mb, pinned_at_seq: 1 }, plan_digest: planNarrativeDigest(planText), run_id: `run-${key}`, ...state });
    // B59 (ASTF-183): the push and PR children read the run state at the act from where the engine keeps it in the worktree's
    // repository; the world's state file is linked there, so the child sees exactly what the supervisor and the test write
    const at = durablePaths(wt, key).state;
    mkdirSync(dirname(at), { recursive: true });
    symlinkSync(join(dir, 'state', `${key}.json`), at);
    tickets[key] = { wt, commit: head, X };
  }
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git-log.cjs'), GIT_LOG(REAL_GIT));
  writeFileSync(join(bin, 'git'), GIT_SHIM(REAL_GIT, process.execPath, join(bin, 'git-log.cjs'))); chmodSync(join(bin, 'git'), 0o755);
  writeFileSync(join(bin, 'gh'), FAKE_GH(REAL_GIT)); chmodSync(join(bin, 'gh'), 0o755);
  const head1 = tickets[keys[0]].commit;
  writeFileSync(join(dir, 'gh.json'), JSON.stringify({ prs: prs.map((p) => ({ headRepository: { id: 'R1', name: 'widget' }, headRepositoryOwner: { id: 'O1', login: 'acme' }, isCrossRepository: false, baseRefName: 'main', url: `https://github.com/acme/widget/pull/${p.number}`, ...p, headRefOid: p.headRefOid === 'HEAD' ? head1 : p.headRefOid })), next: 100, hidden: {} }));
  const w = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8'));
  writeFileSync(join(dir, 'world.json'), JSON.stringify({ ...w, pub }));
  return { dir, bare, base, tickets, ...tickets[keys[0]] };
}

function killWorld(dir) {
  try { for (const o of Object.values(journal(dir)?.ops ?? {})) if (o.pgid) try { process.kill(-o.pgid, 'SIGKILL'); } catch { /* gone */ } } catch { /* no journal */ }
}
async function waitLive(dir) {
  const J = journal(dir);
  if (!J) return;
  // a merge-ops child (PR-6b, e.g. the Owner Merge validate) is settled only once its group is gone (settleMerge has no
  // quiescence wait), so wait for that too: otherwise one unchanged tick under load reads as "settled". D10: a publish
  // op's envelope counts only once its launcher exited and was reaped (workerResult).
  for (const o of Object.values(J.ops)) if (o.kind === 'launch' && live(o) && o.pgid) await waitFor(() => (o.spec_kind === 'publish' && existsSync(o.files.envelope) && !leaderAlive(o.pid)) || !alive(o.pgid), `op ${o.op_id}`);
}
async function settleAll(dir, over = {}, max = 40) {
  let last = '';
  for (let i = 0; i < max; i++) {
    await waitLive(dir);
    await tick(opts(dir), worldDeps(dir, over));
    await waitLive(dir);
    const J = journal(dir);
    const sig = JSON.stringify([Object.values(J?.ops ?? {}).map((o) => [o.op_id, o.state, o.probes]), J?.blocked, J?.ship_ready, effects(dir).filter((e) => e.kind !== 'gh:call').length]);
    if (sig === last) return J;
    last = sig;
  }
  throw new Error('world did not settle');
}
async function runTicks(dir, n, over = {}) {
  for (let i = 0; i < n; i++) { await waitLive(dir); await tick(opts(dir), worldDeps(dir, over)); }
  await waitLive(dir);
  return journal(dir);
}
const count = (dir, kind) => effects(dir).filter((e) => e.kind === kind).length;
const pushes = (dir) => effects(dir).filter((e) => e.kind === 'git:push');
const ghState = (dir) => JSON.parse(readFileSync(join(dir, 'gh.json'), 'utf8'));
const remoteRef = (bare, ref) => spawnSync(REAL_GIT, ['--git-dir', bare, 'rev-parse', '--verify', '--quiet', ref], { encoding: 'utf8' }).stdout.trim() || null;
const child = (dir, spec) => spawnSync(process.execPath, [HELPER, 'tick', dir, ...(spec ? [spec] : [])], { encoding: 'utf8', timeout: 60000, env: { ...process.env, SUP_WORLD: dir } });

// ------------------------------------------------------------------------------------------------- pure parts

test('pure: ls-remote is read for the EXACT ref; PR adoption needs repo, head, base, OPEN and the number or the pushed OID', () => {
  const oid = 'b'.repeat(40), other = 'c'.repeat(40);
  assert.deepEqual(parseLsRemote(`${oid}\trefs/heads/feat/T1\n`, 'refs/heads/feat/T1'), { state: 'present', oid });
  assert.deepEqual(parseLsRemote('', 'refs/heads/feat/T1'), { state: 'absent' });
  assert.deepEqual(parseLsRemote(`${other}\trefs/heads/x/refs/heads/feat/T1\n`, 'refs/heads/feat/T1'), { state: 'absent' }, 'a tail match of another ref is not the ref');
  assert.deepEqual(parseLsRemote('garbage\n', 'refs/heads/feat/T1'), { state: 'invalid' });
  const T = { owner: 'acme', repo: 'widget', head: 'feat/T1', base: 'main', oid };
  const pr = (o) => ({ number: 1, state: 'OPEN', headRefName: 'feat/T1', headRefOid: oid, baseRefName: 'main', headRepository: { name: 'widget' }, headRepositoryOwner: { login: 'acme' }, isCrossRepository: false, ...o });
  assert.deepEqual(matchPrs([pr()], T), { kind: 'one', pr: { number: 1, url: null } });
  assert.equal(matchPrs([pr({ headRepositoryOwner: { login: 'ACME' } })], T).kind, 'one', 'GitHub names are case-insensitive');
  for (const [o, why] of [[{ headRefName: 'feat/OTHER' }, 'another head'], [{ baseRefName: 'release' }, 'another base'], [{ state: 'CLOSED' }, 'a stale closed PR'],
    [{ state: 'MERGED' }, 'merged'], [{ isCrossRepository: true }, 'a fork'], [{ headRepositoryOwner: { login: 'evil' } }, 'another owner'], [{ headRepository: { name: 'w2' } }, 'another repo']])
    assert.equal(matchPrs([pr(o)], T).kind, 'none', why);
  assert.equal(matchPrs([pr({ headRefOid: other })], T).kind, 'conflict', 'an OPEN same head/base PR on another OID is never adopted');
  assert.equal(matchPrs([pr({ headRefOid: other, number: 5 })], { ...T, number: 5 }).kind, 'conflict', 'a recorded number alone never adopts another head OID');
  assert.equal(matchPrs([pr({ number: 5 })], { ...T, number: 5 }).kind, 'one', 'number AND head OID adopt');
  assert.equal(matchPrs([pr({ number: 6 })], { ...T, number: 5 }).kind, 'conflict', 'the head OID under another number than the recorded one is not this PR');
  assert.deepEqual(matchPrs([pr(), pr({ number: 2 })], T), { kind: 'many', prs: [1, 2] });
  assert.deepEqual(statusPaths(' M a.txt\0?? b c.txt\0R  new.txt\0old.txt\0'), ['a.txt', 'b c.txt', 'new.txt', 'old.txt']);
  assert.equal(publishTitle('# T1 add $(rm -rf /)\u0007\n', 'T1'), 'T1 add $(rm -rf /)');
  assert.equal(publishTitle('no heading', 'T1'), 'T1');
});

test('pure: no publication before exact-candidate review PASS and SHIP_READY on the same candidate (publish_preconditions_unmet)', () => {
  const ok = { ship_ready: { candidate_id: X, seq: 8 }, freeze: { candidate: X }, local_proof: { candidate_id: X, commands: [{ name: 'unit', result: 'pass' }] }, review_chain: [{ kind: 'original', outcome: 'PASS', candidate_id: X }] };
  const n = { action: 'stop', code: 'owner_publish' };
  assert.equal(publishPreconditions(ok, n).ok, true);
  assert.equal(publishPreconditions({ ...ok, events: [{ type: 'GATE', gate: 'ship-ready', ok: true, seq: 12 }], prove_generation: { id: 'g', state: 'completed', candidate_id: X, ok: false, completed_seq: 9 } }, n).ok, true,
    'B59: a later accepted ship-ready decision (seq 12) supersedes a failed generation (9) though S.ship_ready.seq stays 8');
  const Y = 'd'.repeat(64);
  for (const [S, nn, why] of [[ok, { action: 'stop', code: 'ship_ready_stale' }, 'next is not owner_publish'],
    [{ ...ok, review_chain: [{ kind: 'original', outcome: 'FAIL', candidate_id: X }] }, n, 'latest review FAIL'],
    [{ ...ok, review_chain: [...ok.review_chain, { kind: 'repair' }] }, n, 'a repair after the PASS'],
    [{ ...ok, review_chain: [{ kind: 'original', outcome: 'PASS', candidate_id: Y }] }, n, 'PASS of another candidate'],
    [{ ...ok, freeze: { candidate: Y } }, n, 'freeze of another candidate'], [{ ...ok, local_proof: { candidate_id: Y } }, n, 'local proof of another'],
    [{ ...ok, ship_ready: undefined }, n, 'no SHIP_READY'], [{ ...ok, local_proof: { candidate_id: X, commands: [{ name: 'unit', result: 'fail' }] } }, n, 'B59: a later proof of X failed'],
    [{ ...ok, local_proof: { candidate_id: X, commands: [] } }, n, 'B59: a proof that ran nothing'],
    [{ ...ok, prove_generation: { id: 'g', state: 'completed', candidate_id: X, ok: false, completed_seq: 9 } }, n, 'B59: a prove generation of X failed after SHIP_READY'],
    [{ ...ok, proof_failures: [{ id: 'f', candidate_id: X, merge_base: null, failed: [{ name: 'unit', class: 'verification' }] }] }, n, 'B59: an unresolved failure of X'], [{ ...ok, events: [{ type: 'GATE', gate: 'ship-ready', ok: false }] }, n, 'the last ship-ready refused']])
    assert.equal(publishPreconditions(S, nn).ok, false, why);
  // ASTF-133 (BRD 7.4): a decision an older engine may have accepted under a (retired) waiver or unit clear is never published; an untrusted line changes nothing
  const waiverOf = (c) => JSON.stringify({ run_id: 'run-T1', event: RETIRED_AUTHORITY_EVENTS[1], boundary: 'b', control: 'c', candidate: c, policy_version: 2, authorized_by: 'owner', reason: 'r' });
  assert.match(publishPreconditions({ ...ok, authority: { trusted: [waiverOf(X)], untrusted: [] } }, n).reason ?? '', /retired waiver/);
  // the candidate field differs by retired event (a test-kind waiver names an evidence id, a unit clear none): any trusted retired line refuses
  assert.match(publishPreconditions({ ...ok, authority: { trusted: [waiverOf(Y)], untrusted: [] } }, n).reason ?? '', /retired waiver/);
  assert.match(publishPreconditions({ ...ok, authority: { trusted: [JSON.stringify({ run_id: 'run-T1', event: RETIRED_AUTHORITY_EVENTS[0], unit: 'u1' })], untrusted: [] } }, n).reason ?? '', /retired waiver/);
  assert.equal(publishPreconditions({ ...ok, authority: { trusted: [], untrusted: [{ line: waiverOf(X) }] } }, n).ok, true);
});

test('B59 (ASTF-183) pure: the push and PR children re-check the proof of the candidate in the state read at the act', () => {
  const S = { events: [{ type: 'GATE', gate: 'ship-ready', ok: true, seq: 8 }], ship_ready: { candidate_id: X, seq: 8 }, local_proof: { candidate_id: X, commands: [{ name: 'unit', result: 'pass' }] },
    freeze: { candidate: X }, review_chain: [{ kind: 'original', outcome: 'PASS', candidate_id: X }] };
  assert.equal(publishProofRefusal(S, { op: 'push', candidate: X }), null, 'control: the proof holds');
  const later = { ...S, prove_generation: { id: 'g', state: 'completed', candidate_id: X, ok: false, completed_seq: 9 } };
  for (const op of ['push', 'pr']) assert.equal(publishProofRefusal(later, { op, candidate: X })?.code, 'publish_proof_not_holding', `${op}: a later failed prove of X`);
  assert.equal(publishProofRefusal(later, { op: 'commit', candidate: X }), null, 'the commit adoption pushes nothing');
  assert.equal(publishProofRefusal(null, { op: 'push', candidate: X }), null, 'no state (not a repository): the earlier checks decide');
  assert.equal(publishProofRefusal(S, { op: 'pr' })?.code, 'bad_spec', 'a PR spec that names no candidate never creates a PR');
  const full = { ...S, freeze: { candidate: X }, review_chain: [{ kind: 'original', outcome: 'PASS', candidate_id: X }] };
  assert.equal(publishProofRefusal(full, { op: 'push', candidate: X }), null, 'control: every precondition holds');
  assert.equal(publishProofRefusal({ ...full, review_chain: [...full.review_chain, { kind: 'original', outcome: 'FAIL', candidate_id: X }] }, { op: 'pr', candidate: X })?.code,
    'publish_proof_not_holding', 'a review that turned FAIL between the reads stops the act too');
  assert.equal(publishProofRefusal({ ...S, local_proof: { ...S.local_proof, candidate_id: null } }, { op: 'push', candidate: X })?.code, 'publish_proof_not_holding',
    'a proof unbound by a later gate prove (its old passing rows kept) does not publish');
});

test('source: publication never forces, never merges, never runs a shell; no tags or submodules ride the push; gh is host-pinned', () => {
  const src = readFileSync(join(HERE, 'publish-ops.mjs'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*(\*|\/\*|\/\/)/.test(l)).join('\n');
  for (const bad of ["'--force'", "'-f'", 'force-with-lease', "'--force-with-lease", "'merge'", 'shell: true', 'execSync', "'deploy'", 'appendFileSync'])
    assert.ok(!code.includes(bad), `publish-ops has no ${bad}`);
  assert.ok(!/`\+\$\{/.test(code) && !/'\+refs/.test(code), 'no + (forced) refspec');
  assert.ok(/`\$\{s\.oid\}:refs\/heads\/\$\{s\.branch\}`/.test(code), 'the push refspec is the exact OID to the exact ref');
  assert.ok(code.includes('`--title=${s.title}`') && code.includes("'--body-file'"), 'the title is one argv element; the body a file');
  assert.ok(code.includes("'--no-follow-tags', '--recurse-submodules=no'"), 'tags and submodules never ride the push');
  assert.equal((code.match(/'--repo', `github\.com\/\$\{s\.owner\}\/\$\{s\.repo\}`/g) ?? []).length, 3, 'gh list, create and (ASTF-156) the follow-up body edit name the host: GH_HOST cannot redirect');
  const sup = readFileSync(join(HERE, 'supervisor.mjs'), 'utf8');
  assert.ok(!/localHead|authGit|spawnSync\(\s*'git'/.test(sup.slice(sup.indexOf('async function stepTicket'), sup.indexOf('// ---------------------------------------------------------------------------------------------------- tick'))), 'no git under the journal lock in stepTicket');
});

// ------------------------------------------------------------------------------------------------- happy path

test('Owner Merge + publication: adopt the SHIP commit, push it once (non-force), open ONE PR; never merged; later ticks add nothing', { skip: SKIP }, async (t) => {
  const w = pubWorld(t);
  const J = await settleAll(w.dir);
  assert.deepEqual(J.blocked, {});
  const P = J.ship_ready.T1;
  assert.equal(P.merge, 'awaiting_owner_merge');
  // ASTF-175: the validation really read the PR (no read failure) and holds the owner's hand-off for the one real cause: no CI reported
  const fcodes = (P.validation?.failures ?? []).map((f) => f.code);
  assert.ok(P.shipped === false && !fcodes.some((c) => /_unreadable$/.test(c)) && fcodes.some((c) => ['ci_not_green', 'required_check_missing'].includes(c)), `the PR was read; the missing CI is the cause: ${JSON.stringify(P.validation)}`);
  assert.equal(P.publication.commit, w.commit);
  assert.deepEqual(P.publication.pushed, { remote: 'origin', ref: 'refs/heads/feat/T1', oid: w.commit });
  assert.equal(P.publication.pr.number, 100);
  assert.equal(P.publication.candidate, w.X);
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), w.commit, 'the remote branch is the exact commit');
  const [push] = pushes(w.dir);
  assert.equal(pushes(w.dir).length, 1);
  // ASTF-155: the push targets the URL whose identity was checked (one config read), never the remote NAME
  assert.deepEqual(push.argv.slice(-4), ['--no-follow-tags', '--recurse-submodules=no', URL, `${w.commit}:refs/heads/feat/T1`]);
  assert.ok(push.argv.includes(`${w.commit}:refs/heads/feat/T1`) && !push.argv.some((a) => /^(-f|--force.*|\+.*)$/.test(a)), `non-force exact refspec: ${push.argv}`);
  const creates = effects(w.dir).filter((e) => e.kind === 'gh:create');
  assert.equal(creates.length, 1);
  assert.ok(creates[0].argv.includes('--title=T1: Widget: add a'), creates[0].argv.join(' '));
  assert.deepEqual(ghState(w.dir).prs.map((p) => [p.number, p.headRefName, p.baseRefName, p.headRefOid]), [[100, 'feat/T1', 'main', w.commit]]);
  // ASTF-157: a recorded Owner Merge hand-off is observed by one read-only `gh api` GET of the PR per tick; nothing else is called
  const writes = () => effects(w.dir).filter((e) => !(e.kind === 'gh:call' && e.argv?.[0] === 'api' && e.argv.length === 2));
  const n = writes().length;
  await settleAll(w.dir);
  assert.equal(writes().length, n, 'idempotent: later ticks add no effect and no probe (the read-only observation of the owner merge aside)');
  assert.ok(!effects(w.dir).some((e) => (e.argv ?? []).includes('merge')), 'nothing merges');
  // the journal carries the exact-head binding of every op
  // the DEFAULT strategy is Owner Merge (approved M1/M2: "prepares and validates"): one read-only validate child, never a merge
  assert.deepEqual(Object.values(J.ops).filter((o) => o.op.startsWith('merge')).map((o) => o.op), ['merge.validate']);
  assert.ok(P.validation !== undefined, 'the PR was validated (its result is recorded)');
  const ops = Object.values(J.ops).filter((o) => o.spec_kind === 'publish');
  assert.deepEqual(ops.map((o) => o.op).sort(), ['commit', 'pr', 'push']);
  assert.ok(ops.every((o) => o.op_id.endsWith(`:c${w.X}`)), 'every op id is fixed by the candidate');
  // the FULL target identity is in the journal intent record itself (not only in a sidecar file)
  const byOp = Object.fromEntries(ops.map((o) => [o.op, o]));
  assert.deepEqual([byOp.commit.result.commit, byOp.commit.result.parent, byOp.commit.result.candidate, byOp.commit.publish_spec.candidate], [w.commit, w.base, w.X, w.X]);
  const ps = byOp.push.publish_spec, rs = byOp.pr.publish_spec;
  assert.deepEqual([ps.remote, ps.identity, ps.branch, ps.oid, ps.candidate, ps.ship_ready_seq], ['origin', IDENTITY, 'feat/T1', w.commit, w.X, 8]);
  assert.deepEqual(byOp.push.publish_spec.exclusions, ['.specs/plans/T1.md', 'session-log.md'], 'exactly S.pinned_exclusions: no manifest plan path or session log is added');
  assert.deepEqual([rs.owner, rs.repo, rs.branch, rs.base, rs.oid, rs.title, rs.identity], ['acme', 'widget', 'feat/T1', 'main', w.commit, 'T1: Widget: add a', IDENTITY]);
});

test('ASTF-135: after a routine base move of a PUBLISHED branch, the next generation publishes on the merge commit: a fast-forward push, the ONE PR reused (its body renewed), keyed by the generation', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { track_head: true } });
  let J = await settleAll(w.dir);
  assert.equal(J.ship_ready.T1.publication.pr.number, 100, 'generation 0 published');
  // the base moves on the remote; the supervisor's Git step follows it (base-recovery.mjs): the pushed SHIP commit is kept, the new
  // branch head is a merge commit with the new base's tree, the task delta stays uncommitted on top
  const seed = join(w.dir, 'seed');
  sh(seed, 'pull', '-q', w.bare, 'main');
  writeFileSync(join(seed, 'NEWS.md'), 'another change\n');
  sh(seed, 'add', '-A'); sh(seed, 'commit', '-q', '-m', 'another change'); sh(seed, 'push', '-q', w.bare, 'main');
  const tip = sh(seed, 'rev-parse', 'HEAD');
  sh(w.wt, 'fetch', '-q', 'origin', 'main');
  const p = planSync(w.wt, { branch: 'feat/T1', oldBase: w.base, newBase: tip, writes: ['src'], head: true });
  assert.equal(p.ok, true, JSON.stringify(p));
  const a = applySync(w.wt, { ...p, branch: 'feat/T1' });
  assert.equal(a.ok, true, JSON.stringify(a));
  const N = sh(w.wt, 'rev-parse', 'HEAD');
  assert.deepEqual([sh(w.wt, 'rev-parse', `${N}^1`), sh(w.wt, 'rev-parse', `${N}^2`), sh(w.wt, 'rev-parse', `${N}^{tree}`)], [w.commit, tip, sh(w.wt, 'rev-parse', `${tip}^{tree}`)], 'a merge commit of the pushed head and the new base, with the base tree');
  // the engine's base generation (what `succeed` records), the fresh review and SHIP_READY of the SAME candidate on the new base
  const mb = { remote: 'origin', identity: IDENTITY, ref: 'main', sha: tip, merge_base: tip };
  const X = baseCandidate(w.wt, { config: { pinnedBase: { remote: 'origin' }, base: 'main' }, base: mb }, ['.specs/plans/T1.md', 'session-log.md']).candidate_id;
  assert.equal(X, w.X, 'an unrelated base move keeps the candidate id: only the generation tells the publications apart');
  const S = readState(w.dir, 'T1');
  writeState(w.dir, 'T1', { ...S, seq: 20, events: [...S.events, { seq: 19, type: 'GATE', gate: 'ship-ready', ok: true, code: 'ship_ready' }], base: { ...mb, pinned_at_seq: 12 },
    succession: { g: 1, generations: [{ g: 1, kind: 'base', review_required: true, git: { new_head: N } }] },
    review_chain: [...S.review_chain, { review_execution: 'rx-g1', kind: 'original', outcome: 'PASS', candidate_id: X, generation: 1, second_opinion_route: 'codex', second_opinion_outcome: 'PASS' }],
    freeze: { candidate: X, base: mb, seq: 15 }, local_proof: { candidate_id: X, commands: [{ name: 'unit', result: 'pass', exit_code: 0 }] }, ship_ready: { candidate_id: X, seq: 19, base: mb } });
  const doc = JSON.parse(readFileSync(journalFile(w.dir), 'utf8'));
  delete doc.ship_ready.T1; // the generation-0 hand-off no longer holds (the re-validation before publication superseded it)
  writeFileSync(journalFile(w.dir), JSON.stringify(doc));
  J = await settleAll(w.dir);
  assert.deepEqual(J.blocked, {});
  const gen1 = Object.values(J.ops).filter((o) => o.spec_kind === 'publish' && o.op_id.endsWith(`:c${X}.g1`));
  assert.deepEqual(gen1.map((o) => [o.op, o.result?.outcome]).sort(), [['commit', 'published'], ['pr', 'published'], ['push', 'published']], 'the generation publishes under its own op ids');
  const S2 = gen1.find((o) => o.op === 'commit').result.commit;
  assert.deepEqual([sh(w.wt, 'rev-parse', `${S2}^`), sh(w.wt, 'rev-list', '--count', '--parents', '-n', '1', S2).split(' ').length], [N, 1], 'the SHIP commit sits on the merge commit');
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), S2, 'pushed');
  assert.equal(spawnSync(REAL_GIT, ['-C', w.wt, 'merge-base', '--is-ancestor', w.commit, S2]).status, 0, 'a fast-forward of what was pushed');
  assert.ok(pushes(w.dir).every((e) => !e.argv.some((a) => /^(-f|--force.*|\+.*)$/.test(a))), 'never forced');
  assert.deepEqual([count(w.dir, 'gh:create'), count(w.dir, 'gh:edit')], [1, 1], 'the ONE PR is reused, its body renewed');
  const pr = ghState(w.dir).prs;
  assert.deepEqual(pr.map((x) => [x.number, x.headRefOid]), [[100, S2]]);
  assert.match(pr[0].body, /rx-g1/, 'the body names the generation\'s review');
  assert.equal(J.ship_ready.T1.publication.pr.number, 100);
  assert.equal(J.ship_ready.T1.publication.commit, S2);
  // ASTF-156: a CI correction AFTER the base move: its commit sits on the commit generation 1 pushed, not on the move's merge commit
  const J1 = journal(w.dir); delete J1.ship_ready.T1; writeFileSync(journalFile(w.dir), JSON.stringify(J1));
  writeFileSync(join(w.wt, 'src', 'T1.txt'), 'corrected after the base move\n');
  const X3 = baseCandidate(w.wt, { config: { pinnedBase: { remote: 'origin' }, base: 'main' }, base: mb }, ['.specs/plans/T1.md', 'session-log.md']).candidate_id;
  const S1 = readState(w.dir, 'T1');
  writeState(w.dir, 'T1', { ...S1, seq: 30, events: [...S1.events, { seq: 30, type: 'GATE', gate: 'ship-ready', ok: true, code: 'ship_ready' }],
    review_chain: [...S1.review_chain, { review_execution: 'rx-ci', kind: 'original', outcome: 'PASS', candidate_id: X3, generation: 1, second_opinion_route: 'codex', second_opinion_outcome: 'PASS' }],
    freeze: { candidate: X3, base: mb, seq: 25 }, local_proof: { candidate_id: X3, commands: [{ name: 'unit', result: 'pass', exit_code: 0 }] }, ship_ready: { candidate_id: X3, seq: 30, base: mb } });
  const J3 = await settleAll(w.dir);
  assert.deepEqual(J3.blocked, {});
  const S3 = sh(w.wt, 'rev-parse', 'HEAD');
  assert.deepEqual(sh(w.wt, 'rev-list', '--parents', '-n', '1', S3).split(' ').slice(1), [S2]);
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), S3);
  assert.deepEqual(ghState(w.dir).prs.map((x) => [x.number, x.headRefOid]), [[100, S3]]);
  assert.equal(count(w.dir, 'gh:create'), 1);
});

for (const succession of [true, false]) test(`ASTF-135 review #4 / round 2 #2: ${succession ? 'a succession' : 'a default-config'} run's push child reads the base again right before the push: a moved base is a no-effect WAIT (no marker, nothing pushed), never a stale publication`, { skip: SKIP }, async (t) => {
  const w = pubWorld(t);
  const S0 = readState(w.dir, 'T1');
  if (succession) writeState(w.dir, 'T1', { ...S0, config: { ...S0.config, succession: { version: 1 } } });
  const seed = join(w.dir, 'seed');
  writeFileSync(join(seed, 'NEWS.md'), 'moved\n');
  sh(seed, 'add', '-A'); sh(seed, 'commit', '-q', '-m', 'the base moves'); sh(seed, 'push', '-q', w.bare, 'main');
  const unread = { baseTip: () => ({ ok: false, code: 'base_tip_unreadable', reason: 'test: only the child reads the base here' }) };
  const J = await runTicks(w.dir, 6, unread);
  const push = Object.values(J.ops).find((o) => o.op === 'push');
  assert.ok(push, JSON.stringify(Object.values(J.ops).map((o) => [o.op, o.state])));
  assert.equal(push.wait?.cause, 'base_moved', JSON.stringify(push));
  assert.equal(existsSync(push.files.act), false, 'no act marker: provably nothing written');
  assert.deepEqual([pushes(w.dir).filter((e) => !e.argv.includes('ls-remote')).length, remoteRef(w.bare, 'refs/heads/feat/T1'), J.blocked], [0, null, {}]);
});

test('ASTF-135: a SHIP commit parent with content of its own is never accepted (only the merge base, or a descendant with exactly its tree)', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  writeFileSync(join(w.wt, 'EXTRA.md'), 'unreviewed\n');
  sh(w.wt, 'add', 'EXTRA.md'); sh(w.wt, 'commit', '-q', '-m', 'content of its own');
  const own = sh(w.wt, 'rev-parse', 'HEAD');
  const S = readState(w.dir, 'T1');
  writeState(w.dir, 'T1', { ...S, succession: { g: 1, generations: [{ g: 1, kind: 'base', git: { new_head: own } }] } });
  const J = await settleAll(w.dir);
  assert.equal(J.blocked.T1?.code, 'publish_parent_unrecognized', JSON.stringify(J.blocked));
  assert.deepEqual([pushes(w.dir).length, count(w.dir, 'gh:create')], [0, 0]);
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), own, 'nothing committed');
});

test('reachability: a ticket the ENGINE reports ship_ready (SHIP_READY in RUN-STATE) is still published; without publication it is not stepped', { skip: SKIP }, async (t) => {
  const engineShipReady = { readTicket: () => ({ state: 'ship_ready', reason: 'ship_ready' }) };
  const w = pubWorld(t);
  const J = await settleAll(w.dir, engineShipReady);
  assert.equal(J.ship_ready.T1.publication.pr.number, 100);
  assert.equal(pushes(w.dir).length, 1);
  const b = pubWorld(t, { publication: null });
  const Jb = await settleAll(b.dir, engineShipReady);
  assert.equal(Jb.ship_ready.T1, undefined, 'PR-5 behaviour unchanged: an engine-ship_ready ticket is not stepped');
  assert.equal(effects(b.dir).length, 0);
});

test('the REAL pinned-base record (pinBaseRecord: remote NAME, lower-cased github identity) is a publication target', { skip: SKIP }, (t) => {
  const w = pubWorld(t);
  sh(w.wt, 'fetch', '-q', 'origin');
  sh(w.wt, 'branch', '--set-upstream-to=origin/main');
  const pin = pinBaseRecord(w.wt, { pinnedBase: { remote: 'origin' }, base: 'main' });
  assert.deepEqual([pin.base.remote, pin.base.identity, pin.base.ref, pin.base.merge_base], ['origin', IDENTITY, 'main', w.base]);
  const T = publishTarget({ base: { ...pin.base, pinned_at_seq: 1 }, ship_ready: { candidate_id: X, seq: 8, base: pin.base } }, { branch: 'feat/T1' });
  assert.deepEqual([T.ok, T.remote, T.identity, T.owner, T.repo, T.base, T.merge_base], [true, 'origin', IDENTITY, 'acme', 'widget', 'main', w.base]);
});

test('Automatic Merge + publication: published, then the PR-6b merge step is armed by the one recorded choice (ASTF-154: no scope); publication absent: the PR-5 handoff, zero git/gh effects', { skip: SKIP }, async (t) => {
  const a = pubWorld(t, { merge_strategy: 'automatic' });
  const Ja = await settleAll(a.dir);
  const pubOps = Object.values(Ja.ops).filter((o) => o.ticket === 'T1' && o.spec_kind === 'publish');
  assert.ok(pubOps.some((o) => o.op === 'pr' && o.result?.outcome === 'published'), JSON.stringify(pubOps.map((o) => [o.op, o.result?.outcome])));
  assert.ok(Object.values(Ja.ops).some((o) => o.ticket === 'T1' && o.op === 'merge'), 'the explicit Automatic choice alone arms the merge step: no per-class scope');
  assert.notEqual(Ja.ship_ready.T1?.merge, 'needs-owner-authority', 'no scope park');
  // this fake gh answers only `pr list|create`: every merge-condition read fails, so the child holds and never reaches the act
  const mops = Object.values(Ja.ops).filter((o) => o.ticket === 'T1' && o.op === 'merge');
  assert.ok(mops.length > 0 && mops.every((o) => o.wait?.kind === 'held' && typeof o.wait.cause === 'string' && o.wait.cause), JSON.stringify(mops.map((o) => o.wait)));
  assert.deepEqual(effects(a.dir).filter((e) => e.kind === 'gh:merge'), [], 'the fake logs every `gh pr merge` on entry: none was attempted');
  assert.notEqual(Ja.ship_ready.T1?.merge, 'merged');
  const b = pubWorld(t, { publication: null });
  const Jb = await settleAll(b.dir);
  assert.equal(Jb.ship_ready.T1.merge, 'awaiting_owner_merge');
  assert.equal(Jb.ship_ready.T1.publication, undefined);
  assert.ok(!Object.hasOwn(Jb.binding, 'publication'), 'without the key the binding is exactly the PR-5b binding');
  assert.equal(effects(b.dir).filter((e) => /^(git|gh):/.test(e.kind)).length, 0, 'no publication effect at all');
  assert.equal(remoteRef(b.bare, 'refs/heads/feat/T1'), null);
  // a publication change mid-wave is a plan change (refused)
  const manifest = JSON.parse(readFileSync(join(b.dir, 'manifest.json'), 'utf8'));
  const r = await tick(opts(b.dir), worldDeps(b.dir, { readManifest: () => ({ ok: true, manifest: { ...manifest, publication: 'pull_request' }, digest: worldDeps(b.dir).verifyWave().digest }) }));
  assert.equal(r.code, 2);
  assert.equal(r.out.code, 'wave_plan_changed');
});

// ------------------------------------------------------------------------------------------------- refusals

test('ASTF-153: no commit yet: the Engine CREATES the one SHIP commit from the reviewed work tree (one parent, plan title, plan and session log ride in it) and publishes it once', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  writeFileSync(join(w.wt, 'session-log.md'), 'the one entry\n'); // an excluded path (not in X) rides in the commit, as ship.md lists
  const J = await settleAll(w.dir);
  assert.deepEqual(J.blocked, {});
  const head = sh(w.wt, 'rev-parse', 'HEAD');
  assert.notEqual(head, w.base, 'the Engine made the commit');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD^'), w.base, 'one commit on the recorded merge base');
  assert.equal(sh(w.wt, 'log', '-1', '--format=%s'), 'T1: Widget: add a', 'the title is the approved plan\'s');
  assert.equal(sh(w.wt, 'status', '--porcelain'), '', 'nothing is left uncommitted');
  assert.match(sh(w.wt, 'show', '--name-only', '--format=', 'HEAD'), /session-log\.md[\s\S]*|\.specs\/plans\/T1\.md/, 'the excluded paths ride in the commit');
  assert.ok(sh(w.wt, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').includes('session-log.md'));
  assert.equal(J.ship_ready.T1.publication.commit, head);
  assert.equal(J.ship_ready.T1.publication.candidate, w.X);
  assert.deepEqual([pushes(w.dir).length, count(w.dir, 'gh:create')], [1, 1]);
  const n = Object.keys(J.ops).length;
  const J2 = await settleAll(w.dir);
  assert.equal(Object.keys(J2.ops).length, n, 'a later tick creates nothing');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), head);
});

test('ASTF-153: a work tree that is NOT the reviewed candidate is never committed: parked awaiting_commit, HEAD untouched, no_progress; fixed -> committed and published', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  writeFileSync(join(w.wt, 'src', 'stray.txt'), 'unreviewed\n');
  const J = await runTicks(w.dir, 6);
  assert.deepEqual(J.blocked, {});
  assert.equal(J.ship_ready.T1, undefined);
  const ops = Object.values(J.ops);
  assert.equal(ops.length, 1, 'a wait keeps its generation: one op, re-run in place');
  const [c] = ops;
  assert.equal(c.op, 'commit');
  assert.equal(c.wait.cause, 'awaiting_commit');
  assert.ok(c.wait.count >= 2 && c.wait.since && c.wait.last_at, 'passive telemetry in the one record');
  const r = await tick(opts(w.dir), worldDeps(w.dir));
  assert.equal(r.out.tickets.T1.parked, 'no_progress', 'the existing no_progress park, not a Block');
  assert.equal(r.out.tickets.T1.waits.count, c.wait.count, 'no new check while nothing changed');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), w.base, 'HEAD untouched: unreviewed content is never committed');
  assert.equal(pushes(w.dir).length, 0);
  rmSync(join(w.wt, 'src', 'stray.txt'));
  const J2 = await settleAll(w.dir);
  assert.equal(J2.ship_ready.T1.publication.commit, sh(w.wt, 'rev-parse', 'HEAD'), 'the work tree became X: the Engine committed it');
  assert.equal(pushes(w.dir).length, 1);
});

const hookFile = (w, name) => { const f = join(w.wt, '.git', 'hooks', name); mkdirSync(dirname(f), { recursive: true }); return f; };
const stagedDigest = (wt) => createHash('sha256').update(spawnSync('git', ['-C', wt, 'ls-files', '-s', '-v', '-z'], { encoding: 'utf8' }).stdout).digest('hex');
const putHook = (w, name, body) => writeFileSync(hookFile(w, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
const waitCause = (dir) => Object.values(journal(dir).ops).find((o) => o.op === 'commit')?.wait?.cause;

test('ASTF-159: the repository\'s commit hooks run for the Engine\'s commit (pre-commit on the staged tree, commit-msg on the message, post-commit after) and the commit is still the reviewed candidate', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  putHook(w, 'pre-commit', 'git diff --cached --name-only > "$(git rev-parse --git-dir)/pre-commit-saw"');
  putHook(w, 'prepare-commit-msg', 'printf "\\nPrepared-by: hook\\n" >> "$1"');
  putHook(w, 'commit-msg', 'printf "\\nChecked-by: hook\\n" >> "$1"');
  putHook(w, 'post-commit', 'git rev-parse HEAD > "$(git rev-parse --git-dir)/post-commit-saw"');
  const J = await settleAll(w.dir);
  assert.deepEqual(J.blocked, {});
  const head = sh(w.wt, 'rev-parse', 'HEAD');
  assert.equal(J.ship_ready.T1.publication.commit, head);
  assert.equal(J.ship_ready.T1.publication.candidate, w.X);
  assert.match(readFileSync(join(w.wt, '.git', 'pre-commit-saw'), 'utf8'), /src\/T1\.txt/, 'pre-commit ran against the staged tree');
  assert.match(sh(w.wt, 'log', '-1', '--format=%B'), /Prepared-by: hook[\s\S]*Checked-by: hook/, 'the message hooks\' edits are the message, in order');
  assert.equal(readFileSync(join(w.wt, '.git', 'post-commit-saw'), 'utf8').trim(), head, 'post-commit ran after the ref moved');
  assert.equal(sh(w.wt, 'rev-list', '--count', `${w.base}..HEAD`), '1');
  assert.equal(sh(w.wt, 'status', '--porcelain'), '');
});

test('ASTF-159: a failing mandatory hook stops the commit (parked, named, nothing committed or pushed); once it passes the Engine commits and publishes', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  putHook(w, 'pre-commit', 'echo "lint: no" >&2\nexit 1');
  const J = await runTicks(w.dir, 4);
  assert.deepEqual(J.blocked, {});
  assert.equal(waitCause(w.dir), 'commit_hook_failed');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), w.base, 'nothing was committed');
  assert.equal(pushes(w.dir).length, 0);
  assert.match(JSON.stringify(journal(w.dir).ops), /lint: no/, 'the hook\'s own output is named');
  rmSync(hookFile(w, 'pre-commit'));
  const later = new Date(Date.now() + 5000); utimesSync(join(w.wt, 'src', 'T1.txt'), later, later); // the park holds until the work tree moves (a re-save of the same bytes)
  const J2 = await settleAll(w.dir);
  assert.equal(J2.ship_ready.T1.publication.commit, sh(w.wt, 'rev-parse', 'HEAD'));
  assert.equal(pushes(w.dir).length, 1);
});

test('ASTF-159: a hook that changes what would be committed (the index or the work tree) never gets the commit: the written tree must be the reviewed candidate', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  // the index only: the work tree still IS the candidate, so only the tree check can see it
  putHook(w, 'pre-commit', 'o=$(echo hacked | git hash-object -w --stdin)\ngit update-index --add --cacheinfo 100644,$o,src/T1.txt');
  await runTicks(w.dir, 4);
  assert.equal(waitCause(w.dir), 'commit_tree_mismatch');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), w.base);
  assert.equal(pushes(w.dir).length, 0);
  // the work tree: a formatter rewriting a file in place
  const f = pubWorld(t, { commit: false });
  putHook(f, 'pre-commit', 'echo hacked > src/T1.txt\ngit add -A');
  await runTicks(f.dir, 4);
  assert.equal(waitCause(f.dir), 'awaiting_commit');
  assert.equal(sh(f.wt, 'rev-parse', 'HEAD'), f.base);
  assert.equal(pushes(f.dir).length, 0);
});

test('ASTF-159: with core.autocrlf=true (the Git for Windows default) LF-written files are committed and published', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  sh(w.wt, 'config', 'core.autocrlf', 'true');
  const J = await settleAll(w.dir);
  assert.deepEqual(J.blocked, {});
  assert.equal(J.ship_ready.T1.publication.candidate, w.X);
  assert.equal(J.ship_ready.T1.publication.commit, sh(w.wt, 'rev-parse', 'HEAD'));
  assert.equal(pushes(w.dir).length, 1);
});

test('ASTF-159: a Git clean filter that stores other bytes than the work tree held is never committed (the tree is measured as a checkout of it would write it); one that round-trips is', { skip: SKIP || process.platform === 'win32' }, async (t) => {
  const lossy = pubWorld(t, { commit: false });
  writeFileSync(join(lossy.wt, '.git', 'info', 'attributes'), '*.txt filter=up\n');
  sh(lossy.wt, 'config', 'filter.up.clean', 'tr a-z A-Z');
  await runTicks(lossy.dir, 4);
  assert.equal(waitCause(lossy.dir), 'commit_tree_mismatch', 'an uppercasing clean filter would commit text nobody reviewed');
  assert.equal(sh(lossy.wt, 'rev-parse', 'HEAD'), lossy.base);
  assert.equal(pushes(lossy.dir).length, 0);
  const sound = pubWorld(t, { commit: false, extra: { '.gitattributes': '*.txt filter=b64\n' } });
  sh(sound.wt, 'config', 'filter.b64.clean', 'base64'); sh(sound.wt, 'config', 'filter.b64.smudge', 'base64 -d'); sh(sound.wt, 'config', 'filter.b64.required', 'true');
  const J = await settleAll(sound.dir);
  assert.deepEqual(J.blocked, {});
  assert.equal(J.ship_ready.T1.publication.candidate, sound.X, 'the committed tree checks out to exactly the reviewed bytes');
  assert.notEqual(sh(sound.wt, 'cat-file', '-p', 'HEAD:src/T1.txt'), 'the candidate of T1', 'the stored blob is the filtered form');
  assert.equal(pushes(sound.dir).length, 1);
});

test('ASTF-159: a commit that already exists on the branch is not adopted when its STORED tree is not the reviewed candidate (a clean filter keeps `git status` clean)', { skip: SKIP || process.platform === 'win32' }, async (t) => {
  const w = pubWorld(t, { commit: false });
  writeFileSync(join(w.wt, '.git', 'info', 'attributes'), '*.txt filter=up\n');
  sh(w.wt, 'config', 'filter.up.clean', 'tr a-z A-Z');
  sh(w.wt, 'add', '-A'); sh(w.wt, 'commit', '-q', '-m', 'T1: made by someone else'); // stores the uppercased text
  assert.equal(sh(w.wt, 'status', '--porcelain'), '', 'git sees nothing wrong');
  await runTicks(w.dir, 4);
  assert.equal(pushes(w.dir).length, 0, 'nothing is pushed');
  assert.match(JSON.stringify(journal(w.dir)), /publish_candidate_mismatch/);
});

test('ASTF-159: a .gitattributes change that alters how an UNCHANGED file checks out is never committed (the candidate covers changed paths only)', { skip: SKIP || process.platform === 'win32' }, async (t) => {
  const w = pubWorld(t, { commit: false, extra: { '.gitattributes': '*.md filter=up\n' } });
  sh(w.wt, 'config', 'filter.up.clean', 'cat'); sh(w.wt, 'config', 'filter.up.smudge', 'tr a-z A-Z'); // README.md is unchanged but would check out in capitals
  await runTicks(w.dir, 4);
  assert.equal(waitCause(w.dir), 'commit_tree_mismatch');
  assert.match(JSON.stringify(journal(w.dir).ops), /README\.md/, 'the path is named');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), w.base);
  assert.equal(pushes(w.dir).length, 0);
  // the same change with no effect on any unchanged file is committed
  const ok = pubWorld(t, { commit: false, extra: { '.gitattributes': '*.nothing text\n' } });
  const J = await settleAll(ok.dir);
  assert.equal(J.ship_ready.T1.publication.candidate, ok.X);
});

test('ASTF-159: the real index is written only by Git, under its own index lock: a lock held by another process stops the commit; staging by another writer while the commit is built is never overwritten', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  const lock = join(w.wt, '.git', 'index.lock');
  writeFileSync(lock, '');
  await runTicks(w.dir, 3);
  assert.equal(waitCause(w.dir), 'awaiting_commit');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), w.base, 'nothing moved while another process held the index');
  assert.equal(existsSync(lock), true, 'the other process\'s lock is not ours to remove');
  rmSync(lock);
  const later = new Date(Date.now() + 5000); utimesSync(join(w.wt, 'src', 'T1.txt'), later, later); // the park holds until the work tree moves
  const J = await settleAll(w.dir);
  assert.ok(J.ship_ready.T1.publication, 'once the lock is gone the Engine commits');
  // another writer stages something (straight into the real index) while the commit is being built
  const c = pubWorld(t, { commit: false });
  putHook(c, 'pre-commit', 'unset GIT_INDEX_FILE\no=$(echo z | git hash-object -w --stdin)\ngit update-index --add --cacheinfo 100644,$o,zz-$$.txt');
  await runTicks(c.dir, 4); // every attempt meets a writer that stages again
  const op = Object.values(journal(c.dir).ops).find((o) => o.op === 'commit');
  assert.equal(op.wait?.cause, 'awaiting_commit');
  assert.match(op.wait.reason, /uncommitted candidate paths: zz-/, 'the other writer\'s entry is named');
  assert.equal(pushes(c.dir).length, 0, 'nothing is published');
  assert.match(sh(c.wt, 'ls-files', '--stage'), /zz-\d+\.txt/, 'the other writer\'s staged entry is still in the real index');
  rmSync(hookFile(c, 'pre-commit'));
  sh(c.wt, 'reset', '-q');
  const later2 = new Date(Date.now() + 10000); utimesSync(join(c.wt, 'src', 'T1.txt'), later2, later2);
  assert.ok((await settleAll(c.dir)).ship_ready.T1.publication, 'once unstaged, the commit already made is adopted and published');
  assert.equal(existsSync(join(c.wt, '.git', 'ship-index-pending')), false, 'a followed index leaves no pending record');
});


test('ASTF-153: a crash after the branch moved but before the index followed is healed: the lagging index is reset (work tree == HEAD), the commit adopted and published once', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  // the Engine's commit child died after its ref update: HEAD is the one commit, the real index still holds the merge base
  sh(w.wt, 'add', '-A');
  const newTree = sh(w.wt, 'write-tree');
  const oid = sh(w.wt, 'commit-tree', newTree, '-p', w.base, '-m', 'T1: Widget: add a');
  sh(w.wt, 'reset', '-q'); // back to an index at the merge base, work tree untouched
  writeFileSync(join(w.wt, '.git', 'ship-index-pending'), `${oid} ${stagedDigest(w.wt)}\n`); // the Engine recorded the pending index update
  sh(w.wt, 'update-ref', 'refs/heads/feat/T1', oid, w.base);
  assert.notEqual(sh(w.wt, 'status', '--porcelain'), '', 'the index lags HEAD');
  const J = await settleAll(w.dir);
  assert.deepEqual(J.blocked, {});
  assert.ok(J.ship_ready.T1, JSON.stringify(Object.values(J.ops).map((o) => [o.op, o.state, o.wait, o.result])).slice(0, 900));
  assert.equal(J.ship_ready.T1.publication.commit, oid, 'the existing commit was adopted, none made');
  assert.equal(sh(w.wt, 'status', '--porcelain'), '');
  assert.deepEqual([pushes(w.dir).length, count(w.dir, 'gh:create')], [1, 1]);
});

test('ASTF-159: a crash after the branch moved with part of the work already staged is healed by the same native index update', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  sh(w.wt, 'add', '-A');
  const oid = sh(w.wt, 'commit-tree', sh(w.wt, 'write-tree'), '-p', w.base, '-m', 'T1: Widget: add a');
  sh(w.wt, 'reset', '-q'); sh(w.wt, 'add', 'src/T1.txt');
  writeFileSync(join(w.wt, '.git', 'ship-index-pending'), `${oid} ${stagedDigest(w.wt)}\n`); // the Engine recorded the pending index update
  sh(w.wt, 'update-ref', 'refs/heads/feat/T1', oid, w.base);
  const J = await settleAll(w.dir);
  assert.equal(J.ship_ready.T1.publication.commit, oid);
  assert.equal(sh(w.wt, 'status', '--porcelain'), '');
});

test('ASTF-159: with no index update pending, a staged revert is left as the user staged it', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  sh(w.wt, 'add', '-A'); sh(w.wt, 'commit', '-q', '-m', 'T1: Widget: add a');
  sh(w.wt, 'rm', '-q', '--cached', 'src/T1.txt');
  const staged = sh(w.wt, 'ls-files', '--stage');
  await runTicks(w.dir, 3);
  assert.equal(sh(w.wt, 'ls-files', '--stage'), staged);
  assert.equal(pushes(w.dir).length, 0);
});

test('ASTF-159: a pending record left behind never writes over staging done since', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  sh(w.wt, 'add', '-A');
  const oid = sh(w.wt, 'commit-tree', sh(w.wt, 'write-tree'), '-p', w.base, '-m', 'T1: Widget: add a');
  sh(w.wt, 'reset', '-q');
  writeFileSync(join(w.wt, '.git', 'ship-index-pending'), `${oid} ${stagedDigest(w.wt)}\n`);
  sh(w.wt, 'update-ref', 'refs/heads/feat/T1', oid, w.base);
  sh(w.wt, 'read-tree', 'HEAD'); sh(w.wt, 'rm', '-q', '--cached', 'src/T1.txt'); // followed, then the user staged a removal
  const staged = sh(w.wt, 'ls-files', '--stage');
  await runTicks(w.dir, 3);
  assert.equal(sh(w.wt, 'ls-files', '--stage'), staged);
  assert.equal(pushes(w.dir).length, 0);
});

test('ASTF-159: staged content that differs from the reviewed work tree is never overwritten: nothing is committed', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  const file = join(w.wt, 'src', 'T1.txt'), reviewed = readFileSync(file);
  writeFileSync(file, 'an older staged version\n'); sh(w.wt, 'add', 'src/T1.txt'); writeFileSync(file, reviewed);
  const staged = sh(w.wt, 'ls-files', '--stage');
  await runTicks(w.dir, 3);
  assert.equal(waitCause(w.dir), 'awaiting_commit');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), w.base);
  assert.equal(sh(w.wt, 'ls-files', '--stage'), staged);
});

test('ASTF-159: a rule the commit does not carry (ignored .gitattributes, info/attributes) cannot convert what is stored', { skip: SKIP || process.platform === 'win32' }, async (t) => {
  const w = pubWorld(t, { commit: false });
  writeFileSync(join(w.wt, '.git', 'info', 'exclude'), '.gitattributes\n');
  writeFileSync(join(w.wt, '.gitattributes'), '*.txt filter=b64\n');
  sh(w.wt, 'config', 'filter.b64.clean', 'base64'); sh(w.wt, 'config', 'filter.b64.smudge', 'base64 --decode');
  await runTicks(w.dir, 3);
  assert.equal(waitCause(w.dir), 'commit_tree_mismatch');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), w.base);
  const i = pubWorld(t, { commit: false });
  writeFileSync(join(i.wt, '.git', 'info', 'attributes'), '*.txt filter=b64\n');
  sh(i.wt, 'config', 'filter.b64.clean', 'base64'); sh(i.wt, 'config', 'filter.b64.smudge', 'base64 --decode');
  await runTicks(i.dir, 3);
  assert.equal(waitCause(i.dir), 'commit_tree_mismatch');
  assert.equal(sh(i.wt, 'rev-parse', 'HEAD'), i.base);
  // a local override that switches a COMMITTED conversion off hides it just the same
  const o = pubWorld(t, { commit: false, extra: { '.gitattributes': '*.txt filter=up\n' } });
  writeFileSync(join(o.wt, '.git', 'info', 'attributes'), '*.txt -filter\n');
  sh(o.wt, 'config', 'filter.up.clean', 'cat'); sh(o.wt, 'config', 'filter.up.smudge', 'tr a-z A-Z');
  await runTicks(o.dir, 3);
  assert.equal(waitCause(o.dir), 'commit_tree_mismatch');
  assert.equal(sh(o.wt, 'rev-parse', 'HEAD'), o.base);
  // so does switching off a committed line-ending rule: a fresh checkout would have other bytes
  const e = pubWorld(t, { commit: false, extra: { '.gitattributes': '*.txt text eol=crlf\n' } });
  writeFileSync(join(e.wt, '.git', 'info', 'attributes'), '*.txt -text\n');
  await runTicks(e.dir, 3);
  assert.equal(waitCause(e.dir), 'commit_tree_mismatch');
  assert.equal(sh(e.wt, 'rev-parse', 'HEAD'), e.base);
  // and a local filter rule over a Git config that would convert a fresh checkout
  const f = pubWorld(t, { commit: false });
  writeFileSync(join(f.wt, '.git', 'info', 'attributes'), '*.txt -text filter=pass\n');
  const was = process.env.GIT_CONFIG_GLOBAL, global = join(f.dir, 'gitconfig'); // the user's own config: a fresh clone inherits it
  writeFileSync(global, '[core]\n\tautocrlf = true\n');
  process.env.GIT_CONFIG_GLOBAL = global;
  try { await runTicks(f.dir, 3); } finally { if (was === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = was; }
  assert.equal(sh(f.wt, 'rev-parse', 'HEAD'), f.base);
  // a local rule that differs but changes no byte either way (a binary mark under committed `text=auto`) publishes
  const n = pubWorld(t, { commit: false, extra: { '.gitattributes': '*.txt text=auto\n' } });
  writeFileSync(join(n.wt, '.git', 'info', 'attributes'), '*.txt binary\n');
  assert.ok((await settleAll(n.dir)).ship_ready.T1.publication);
  // the same for a file the committed rules do convert, when the local difference changes nothing
  const c = pubWorld(t, { commit: false, extra: { '.gitattributes': '*.bat text eol=crlf\n', 'src/w.bat': 'x\r\n' } });
  writeFileSync(join(c.wt, '.git', 'info', 'attributes'), '*.bat -ident\n');
  assert.ok((await settleAll(c.dir)).ship_ready.T1.publication);
});

test('ASTF-159: a message hook that stages something never gets the commit; an existing commit whose .gitattributes changes unchanged files is not adopted', { skip: SKIP || process.platform === 'win32' }, async (t) => {
  const w = pubWorld(t, { commit: false });
  putHook(w, 'commit-msg', 'o=$(echo z | git hash-object -w --stdin)\ngit update-index --add --cacheinfo 100644,$o,zz.txt');
  await runTicks(w.dir, 3);
  assert.equal(waitCause(w.dir), 'commit_tree_mismatch');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), w.base);
  const a = pubWorld(t, { commit: false, extra: { '.gitattributes': '*.md filter=up\n' } });
  sh(a.wt, 'config', 'filter.up.clean', 'cat'); sh(a.wt, 'config', 'filter.up.smudge', 'tr a-z A-Z');
  sh(a.wt, 'add', '-A'); sh(a.wt, 'commit', '-q', '-m', 'T1: made by someone else');
  await runTicks(a.dir, 4);
  assert.equal(waitCause(a.dir), 'commit_tree_mismatch');
  assert.equal(pushes(a.dir).length, 0);
});

test('ASTF-153: a ticket branch that is no longer at the merge base is never written over: nothing is committed or pushed', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  const other = sh(w.wt, 'commit-tree', `${w.base}^{tree}`, '-p', w.base, '-m', 'someone else');
  sh(w.wt, 'update-ref', 'refs/heads/feat/T1', other); // the ticket branch is no longer at the merge base
  const J = await runTicks(w.dir, 3);
  assert.equal(sh(w.wt, 'rev-parse', 'refs/heads/feat/T1'), other, 'nothing was written over the moved branch');
  assert.equal(J.ship_ready.T1, undefined);
  assert.equal(pushes(w.dir).length, 0);
});

test('ASTF-217: a branch advancing beyond the scanned plan cannot receive an automatic commit', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  sh(w.wt, 'add', '.specs/plans/T1.md'); sh(w.wt, 'commit', '-qm', 'T1: approved plan');
  recordRangeProof(w);
  const other = sh(w.wt, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'external change');
  sh(w.wt, 'update-ref', 'refs/heads/feat/T1', other);
  await runTicks(w.dir, 3);
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), other);
  assert.equal(waitCause(w.dir), 'commit_unrecognized');
  assert.equal(pushes(w.dir).length, 0);
});

test('m3: a no_progress park on a DIRTY tree ends when the stray file is removed (the wake key covers the cause)', { skip: SKIP }, async (t) => {
  const w = pubWorld(t);
  writeFileSync(join(w.wt, 'src', 'stray.txt'), 'stray\n');
  await runTicks(w.dir, 6);
  const r = await tick(opts(w.dir), worldDeps(w.dir));
  assert.equal(r.out.tickets.T1.parked, 'no_progress');
  assert.equal(r.out.tickets.T1.cause, 'awaiting_commit');
  rmSync(join(w.wt, 'src', 'stray.txt'));
  const J = await settleAll(w.dir);
  assert.ok(J.ship_ready.T1.publication, 'the cause disappeared: resumed and published');
});

/**
 * An in-process launcher (deps.startLauncher) for long wait runs: it "runs" the publication child by writing the result the
 * test chooses (`decide(spec)` -> a result object, or null for a child that left no result) and its envelope, with no
 * process. Every other part of the supervisor, journal and settlement is the real one.
 */
function fakeLauncher(decide) {
  return ({ spec, files }) => {
    const ee = new EventEmitter();
    ee.pid = 999991; // no such process: never signalled (killWorld's -pgid fails harmlessly)
    ee.unref = () => {};
    ee.stdin = { on: () => {}, end: (_b, cb) => {
      const s = JSON.parse(readFileSync(spec.args[spec.args.indexOf('--spec') + 1], 'utf8'));
      const r = decide(s);
      writeFileSync(files.outFile, r ? JSON.stringify({ schema: 'ship-ticket-publish-v1', mode: 'run', ...r }) + '\n' : '');
      // the real launcher's envelope shape (D10: the one owner, workerResult, accepts only this attempt's envelope)
      writeFileSync(files.envelopeFile, JSON.stringify({ schema: 'ship-ticket-engine-envelope-v1', attempt_id: files.attemptId, exit_code: r ? 0 : null,
        signal: r ? null : 'SIGKILL', spawn_error: null, stdout_file: files.outFile, ended_at: new Date().toISOString() }));
      cb();
    } };
    return ee;
  };
}
const fakeDeps = (decide) => ({ startLauncher: fakeLauncher(decide), isAlive: () => false });
const commitOk = (w) => ({ outcome: 'adopted', facts: { commit: w.commit, tree: 't', parent: w.base, candidate: w.X } });
const fileCount = (d) => readdirSync(d).length;

test('M1: consecutive waits keep ONE record: the run-dir file count and the journal size do not grow (wait 20 vs wait 50)', { skip: SKIP, timeout: 120000 }, async (t) => {
  const w = pubWorld(t);
  const over = fakeDeps((s) => (s.op === 'commit' ? commitOk(w) : { outcome: 'waiting', code: 'remote_unavailable', reason: 'outage' }));
  const pushOp = () => Object.values(journal(w.dir)?.ops ?? {}).filter((o) => o.op === 'push');
  while ((pushOp()[0]?.wait?.count ?? 0) < 20) await tick(opts(w.dir), worldDeps(w.dir, over));
  const size20 = statSync(journalFile(w.dir)).size, files20 = fileCount(join(w.dir, 'runs', 'T1'));
  while (pushOp()[0].wait.count < 50) await tick(opts(w.dir), worldDeps(w.dir, over));
  const push = pushOp();
  assert.equal(push.length, 1, 'one push op for all 50 waits');
  assert.deepEqual(journal(w.dir).blocked, {});
  assert.equal(fileCount(join(w.dir, 'runs', 'T1')), files20, 'no run-dir file per wait');
  const grew = statSync(journalFile(w.dir)).size - size20;
  assert.ok(grew <= 2, `the journal grew ${grew} bytes from wait 20 to wait 50 (only the wait-count digits may grow)`);
});

test('D11 unit: the wait path has no count or duration branch: a record of 1,000,000 waits since 400 days ago still waits, never Blocked', { skip: SKIP, timeout: 120000 }, async (t) => {
  const w = pubWorld(t);
  const over = fakeDeps((s) => (s.op === 'commit' ? commitOk(w) : { outcome: 'waiting', code: 'remote_unavailable', reason: 'outage' }));
  const pushOp = () => Object.values(journal(w.dir)?.ops ?? {}).find((o) => o.op === 'push');
  while (!pushOp()?.wait) await tick(opts(w.dir), worldDeps(w.dir, over));
  await waitLive(w.dir);
  const J = journal(w.dir), o = J.ops[pushOp().op_id];
  const since = new Date(Date.now() - 400 * 86400000).toISOString();
  Object.assign(o.wait, { count: 1000000, since });
  writeFileSync(journalFile(w.dir), JSON.stringify(J));
  const r = await tick(opts(w.dir), worldDeps(w.dir, over));
  assert.deepEqual(r.out.blocked, {}, 'neither the count nor the duration Blocks');
  assert.ok(r.out.tickets.T1.publishing, 'the next tick re-runs the wait');
  assert.equal(r.out.tickets.T1.waits.count, 1000001, 'the injected run settled as one more wait');
  assert.equal(r.out.tickets.T1.waits.since, since);
  await tick(opts(w.dir), worldDeps(w.dir, over));
  const after = pushOp();
  assert.equal(after.wait.count, 1000002, 'the same op, one more wait');
  assert.equal(after.wait.since, since, 'since is kept');
  assert.deepEqual(journal(w.dir).blocked, {});
});

test('m2: launch failures count only CONSECUTIVELY in the ONE record: 45 waits with 4 scattered no-result children never Block; 12 in a row are counted and re-run, never Blocked (D11)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = pubWorld(t);
  const scattered = new Set([5, 15, 25, 35]); // D11: the former Block needed 4; the count now resets between them and never Blocks
  let pushRuns = 0;
  const over = fakeDeps((s) => {
    if (s.op === 'commit') return commitOk(w);
    pushRuns += 1;
    return scattered.has(pushRuns) ? null : { outcome: 'waiting', code: 'remote_unavailable', reason: 'outage' };
  });
  for (let i = 0; i < 45; i++) await tick(opts(w.dir), worldDeps(w.dir, over));
  assert.ok(pushRuns > 35, `all four scattered failures fired: ${pushRuns} push launches`);
  const J = journal(w.dir);
  assert.deepEqual(J.blocked, {}, 'scattered failures between waits are not consecutive');
  assert.equal(Object.values(J.ops).filter((o) => o.op === 'push').length, 1, 'every retry re-ran the same op');
  const v = pubWorld(t);
  const all = fakeDeps((s) => (s.op === 'commit' ? commitOk(v) : null));
  for (let i = 0; i < 12; i++) await tick(opts(v.dir), worldDeps(v.dir, all));
  const Jv = journal(v.dir);
  assert.deepEqual(Jv.blocked, {}, 'D11: consecutive genuine launch failures are counted, never a Block');
  const pv = Object.values(Jv.ops).filter((o) => o.op === 'push');
  assert.equal(pv.length, 1, 'one op, its failure count in the record');
  assert.ok(pv[0].failures > FORMER_NOTHING_RAN_LIMIT, `re-run past the former limit: ${pv[0].failures}`);
  assert.ok(['intent', 'acted'].includes(pv[0].state), `the SAME op, re-armed and re-run each tick: ${pv[0].state}`);
  assert.equal(effects(v.dir).filter((e) => e.kind === 'git:push').length, 0, 'nothing pushed by a child that left no result');
});

test('M1b: alternating wait / no-result launch 30 times keeps ONE record: constant run-dir files and journal size, never Blocked', { skip: SKIP, timeout: 120000 }, async (t) => {
  const w = pubWorld(t);
  let k = 0;
  const over = fakeDeps((s) => (s.op === 'commit' ? commitOk(w) : (++k % 2 ? { outcome: 'waiting', code: 'remote_unavailable', reason: 'outage' } : null)));
  const pushOp = () => Object.values(journal(w.dir)?.ops ?? {}).filter((o) => o.op === 'push');
  while (k < 12) await tick(opts(w.dir), worldDeps(w.dir, over));
  const size0 = statSync(journalFile(w.dir)).size, files0 = fileCount(join(w.dir, 'runs', 'T1'));
  while (k < 72) await tick(opts(w.dir), worldDeps(w.dir, over));
  assert.equal(pushOp().length, 1, 'waits and proven-no-effect launch failures re-run the same op');
  assert.deepEqual(journal(w.dir).blocked, {});
  assert.equal(fileCount(join(w.dir, 'runs', 'T1')), files0);
  const grew = statSync(journalFile(w.dir)).size - size0;
  assert.ok(grew <= 2, `the journal grew ${grew} bytes over 30 wait/failure cycles`);
});

test('publication before exact-candidate review PASS + SHIP_READY is refused: never published, zero push or PR', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { state: { review_chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: 'e'.repeat(64) }] } });
  const J = await settleAll(w.dir);
  // B59 (ASTF-183): this world's fake `next` says owner_publish whatever the state holds (the real `next` never does on this state);
  // the step reads that disagreement as a gate in flight and PARKS (re-checked each tick) instead of journal-Blocking
  assert.equal(J.blocked.T1, undefined, 'parked, not Blocked');
  assert.notEqual(J.ship_ready.T1?.publication, 'published');
  assert.equal(effects(w.dir).filter((e) => /^(git|gh):/.test(e.kind)).length, 0);
  assert.equal(Object.keys(J.ops).length, 0);
  const u = pubWorld(t, { state: { base: undefined } });
  // ASTF-152: a run with no pinned base identity is no longer refused; its target is resolved ONCE from the work tree and bound in the wave journal
  const Ju = await settleAll(u.dir);
  assert.equal(Ju.blocked.T1, undefined, 'an identity-less run with a named base is bound, not Blocked');
  assert.deepEqual(Ju.publish_targets?.T1, { remote: 'origin', identity: IDENTITY, base: 'main', verified: true }, 'bound once from the work tree');
});

test('a diverged remote branch is Blocked push_requires_force: no push attempt at all, the remote ref untouched', { skip: SKIP }, async (t) => {
  const w = pubWorld(t);
  // someone else's commit already on the remote ticket branch
  const other = join(w.dir, 'other');
  sh(w.dir, 'clone', '-q', w.bare, other);
  for (const [k, v] of [['user.name', 'o'], ['user.email', 'o@example.com']]) sh(other, 'config', k, v);
  sh(other, 'checkout', '-q', '-b', 'feat/T1'); writeFileSync(join(other, 'x.txt'), 'x'); sh(other, 'add', '-A'); sh(other, 'commit', '-q', '-m', 'x'); sh(other, 'push', '-q', 'origin', 'feat/T1');
  const theirs = remoteRef(w.bare, 'refs/heads/feat/T1');
  const J = await settleAll(w.dir);
  assert.equal(J.blocked.T1.code, 'push_requires_force');
  assert.match(J.blocked.T1.reason, /non-force push cannot publish it/);
  assert.equal(pushes(w.dir).length, 0, 'never attempted, so never forced');
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), theirs);
  assert.equal(count(w.dir, 'gh:create'), 0);
});

test('PR adoption: unrelated heads, a stale CLOSED PR of the same OID, another base and a fork are never adopted; ONE create', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { prs: [
    { number: 7, state: 'OPEN', headRefName: 'feat/OTHER', headRefOid: 'HEAD' },
    { number: 8, state: 'CLOSED', headRefName: 'feat/T1', headRefOid: 'HEAD' },
    { number: 9, state: 'OPEN', headRefName: 'feat/T1', baseRefName: 'release', headRefOid: 'HEAD' },
    { number: 10, state: 'OPEN', headRefName: 'feat/T1', headRefOid: 'HEAD', isCrossRepository: true, headRepositoryOwner: { login: 'fork' } }] });
  const J = await settleAll(w.dir);
  assert.equal(J.ship_ready.T1.publication.pr.number, 100, 'the new PR, none of the listed ones');
  assert.equal(count(w.dir, 'gh:create'), 1);
});

test('several matching OPEN PRs are refused (pr_multiple_matches); an OPEN same head/base PR on another OID is pr_conflict_open; 0 creates', { skip: SKIP }, async (t) => {
  const m = pubWorld(t, { prs: [{ number: 7, state: 'OPEN', headRefName: 'feat/T1', headRefOid: 'HEAD' }, { number: 8, state: 'OPEN', headRefName: 'feat/T1', headRefOid: 'HEAD' }] });
  const Jm = await settleAll(m.dir);
  assert.equal(Jm.blocked.T1.code, 'pr_multiple_matches');
  assert.equal(count(m.dir, 'gh:create'), 0);
  const c = pubWorld(t, { prs: [{ number: 7, state: 'OPEN', headRefName: 'feat/T1', headRefOid: 'f'.repeat(40) }] });
  const Jc = await settleAll(c.dir);
  assert.equal(Jc.blocked.T1.code, 'pr_conflict_open');
  assert.equal(count(c.dir, 'gh:create'), 0);
  // ASTF-155: one matching OPEN PR on the exact head is adopted only when its body is the recorded evidence body; another
  // body (here none: a PR this publication did not create) is refused, never adopted, edited or duplicated
  const one = pubWorld(t, { prs: [{ number: 7, state: 'OPEN', headRefName: 'feat/T1', headRefOid: 'HEAD' }] });
  const Jo = await settleAll(one.dir);
  assert.equal(Jo.blocked.T1.code, 'pr_body_mismatch');
  assert.equal(Jo.ship_ready.T1, undefined);
  assert.equal(count(one.dir, 'gh:create'), 0);
});

// ------------------------------------------------------------------------------------------------- lost responses

test('a lost response after PR create never creates a second PR: the op is ambiguous, a read-only probe adopts it (A9 off)', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { lost_create: true } });
  const J = await settleAll(w.dir);
  assert.equal(count(w.dir, 'gh:create'), 1, 'one create attempt');
  assert.equal(J.ship_ready.T1.publication.pr.number, 100);
  const pr = Object.values(J.ops).find((o) => o.op === 'pr');
  assert.equal(pr.result.how, 'probe', 'adopted by the direct-object probe, not re-created');
  assert.ok(Object.values(J.ops).some((o) => o.op === 'pr.probe' && o.probe_of === pr.op_id));
  // the same with the provider enforcing A9 (one OPEN PR per head->base): still one attempt, adopted
  const a9 = pubWorld(t, { pub: { lost_create: true, a9: true } });
  assert.equal((await settleAll(a9.dir)).ship_ready.T1.publication.pr.number, 100);
  assert.equal(count(a9.dir, 'gh:create'), 1);
});

test('delayed visibility after a lost create: the list miss is NOT proof; read-only re-probes past MAX_PROBES are counted, the op stays ambiguous and is never replayed (D11: no count Block)', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { lost_create: true, hide: 99 } });
  const J = await runTicks(w.dir, 24);
  assert.equal(count(w.dir, 'gh:create'), 1, 'never a second create');
  assert.deepEqual(J.blocked, {}, 'a probe count never Blocks');
  const pr = Object.values(J.ops).find((o) => o.op === 'pr');
  assert.equal(pr.state, 'ambiguous');
  assert.ok(pr.probes > MAX_PROBES, `counted past the former cap: ${pr.probes}`);
  const probes = Object.values(J.ops).filter((o) => o.op === 'pr.probe');
  assert.ok(probes.length > MAX_PROBES && new Set(probes.map((o) => o.gen)).size === probes.length, 'one new read-only probe op per tick, never a re-run');
  assert.equal(J.ship_ready.T1, undefined);
  // G3: a Blocked ticket's ambiguous op is never probed (the reprobe guard), and the probing resumes only when unblocked here
  const jf = journalFile(w.dir), probesNow = () => Object.values(journal(w.dir).ops).filter((o) => o.op === 'pr.probe').length;
  writeFileSync(jf, JSON.stringify({ ...journal(w.dir), blocked: { T1: { code: 'owner_hold', reason: 'another cause' } } }));
  const before = probesNow();
  await runTicks(w.dir, 4);
  assert.equal(probesNow(), before, 'no probe child is launched for a Blocked ticket');
  writeFileSync(jf, JSON.stringify({ ...journal(w.dir), blocked: {} }));
  // once the PR becomes visible the next probe adopts it: still one create
  writeFileSync(join(w.dir, 'gh.json'), JSON.stringify({ ...ghState(w.dir), hidden: {} }));
  const after = await settleAll(w.dir);
  assert.equal(after.ship_ready.T1?.publication.pr.number, 100, JSON.stringify(after.blocked));
  assert.equal(count(w.dir, 'gh:create'), 1, 'adopted, never re-created');
});

test('a lost response after the push (the effect landed, the child died): ambiguous, probed, adopted; one push attempt', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { kill_after: { push: 1 } } });
  const J = await settleAll(w.dir);
  assert.equal(pushes(w.dir).length, 1);
  const push = Object.values(J.ops).find((o) => o.op === 'push');
  assert.equal(push.result.how, 'probe');
  assert.equal(J.ship_ready.T1.publication.pushed.oid, w.commit);
});

// ------------------------------------------------------------------------------------------------- crash matrix

const SUP_BOUNDARIES = ['after-tick-start', 'after-intent', 'after-commit-record', 'after-wait-record', 'after-receipt', 'after-pid', 'after-release', 'after-acted'];
const CHILD_KILLS = [{ kill_after: { 'ls-remote': 1 } }, { kill_after: { 'ls-remote': 2 } }, { kill_after: { push: 1 } }, { kill_after: { 'ls-remote': 3 } }, { kill_after_list: 1 }, { kill_after_list: 2 }, { lost_create: true }, { lost_create: true, a9: true }];
function verdict(w, J, label) {
  assert.ok(pushes(w.dir).length <= 1, `${label}: ${pushes(w.dir).length} push attempts`);
  assert.ok(count(w.dir, 'gh:create') <= 1, `${label}: ${count(w.dir, 'gh:create')} create attempts`);
  assert.ok(ghState(w.dir).prs.length <= 1, `${label}: ${ghState(w.dir).prs.length} PRs`);
  if (J.ship_ready.T1?.publication) {
    assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), w.commit, label);
    assert.equal(J.ship_ready.T1.publication.pr.number, ghState(w.dir).prs[0].number, label);
    return 'published';
  }
  // ASTF-175: a kill inside the merge validation leaves a published PR whose validation did not run (`nothing_ran`): that is the paced re-check
  // wait (`ci_recovery`, provider_read_failed), no longer the owner's hand-off. The publication itself is complete and exactly once.
  const pr = Object.values(J.ops).find((o) => o.op === 'pr');
  if (!J.blocked.T1 && J.ci_recovery?.T1?.code === 'provider_read_failed' && pr?.state === 'recorded' && pr.result?.outcome === 'published') {
    assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), w.commit, label);
    assert.equal(ghState(w.dir).prs.length, 1, label);
    return 'published';
  }
  assert.equal(J.blocked.T1?.code, 'ambiguous_unresolved', `${label}: ${JSON.stringify(J.blocked.T1 ?? J.ship_ready.T1)}`);
  assert.equal(J.ops[J.blocked.T1.op_id].state, 'ambiguous', `${label}: the uncertain op is preserved, never replayed`);
  return 'ambiguous';
}
// The representative hits, [hit, the newest journal op when that kill lands]: the first two hits of every boundary (the
// commit, and the first push) PLUS the later hits where the push and the PR create act, which the first two never reach.
const REPRESENTATIVE = {
  'after-tick-start': [[1, undefined], [2, 'commit'], [4, 'push'], [5, 'pr']], // 4, 5: the effect happened, nothing recorded it
  'after-intent': [[1, 'commit'], [2, 'push'], [3, 'pr']],
  'after-commit-record': [[1, 'commit']],
  'after-wait-record': [[1, 'push']],
  'after-receipt': [[1, 'commit'], [2, 'push']],
  'after-pid': [[1, 'commit'], [2, 'push']],
  'after-release': [[1, 'commit'], [2, 'push'], [3, 'push'], [4, 'pr']], // the effectful child is running
  'after-acted': [[1, 'commit'], [2, 'push'], [3, 'push'], [4, 'pr']],
};
const newestOp = (dir) => Object.values(journal(dir)?.ops ?? {}).at(-1)?.op;
/** Kill the supervisor at the representative hits (every hit of every boundary when `every`), and the publication child at every kill point. */
async function crashMatrix(t, every) {
  const landed = {}, ends = {};
  for (const b of SUP_BOUNDARIES) {
    for (let i = 0; every || i < REPRESENTATIVE[b].length; i++) {
      const n = every ? i + 1 : REPRESENTATIVE[b][i][0];
      // a transient outage on the first push probe: the wave passes through a wait (after-wait-record) and recovers
      const w = pubWorld(t, { pub: { fail_first: { 'ls-remote': 1 } } });
      let killed = false;
      for (let i = 0; i < 20 && !killed; i++) {
        await waitLive(w.dir);
        const r = child(w.dir, `${b}:${n} kill`);
        killed = r.signal === 'SIGKILL';
        assert.ok(killed || r.status === 0, `${b}:${n}: ${r.status} ${r.stderr}`);
        const J = journal(w.dir);
        if (!killed && J && (J.ship_ready.T1 || J.blocked.T1) && !Object.values(J.ops).some(live)) break;
      }
      // The broad sweep must also hit the exact representative operations.
      const representative = REPRESENTATIVE[b].find(([hit]) => hit === n);
      if (representative) assert.ok(killed && newestOp(w.dir) === representative[1], `${b}:${n} must kill at the ${representative[1]} operation, got ${killed ? newestOp(w.dir) : 'no kill'}`);
      if (!killed) { assert.ok(n > 1, `${b} is never reached`); break; }
      landed[b] = (landed[b] ?? 0) + 1;
      const v = verdict(w, await settleAll(w.dir), `${b}:${n}`);
      ends[v] = (ends[v] ?? 0) + 1;
    }
  }
  if (every) for (const b of SUP_BOUNDARIES)
    assert.ok(landed[b] >= REPRESENTATIVE[b].at(-1)[0], b + ' missed a representative hit');
  for (const pub of CHILD_KILLS) {
    const w = pubWorld(t, { pub });
    const J = await settleAll(w.dir);
    assert.ok(existsSync(join(w.dir, 'killed')), `the child kill ${JSON.stringify(pub)} landed`);
    const v = verdict(w, J, JSON.stringify(pub));
    ends[v] = (ends[v] ?? 0) + 1;
  }
  for (const b of SUP_BOUNDARIES) assert.ok(landed[b] >= 1, `${b}: ${landed[b]}`);
  t.diagnostic(`supervisor kills per boundary: ${JSON.stringify(landed)}; ends: ${JSON.stringify(ends)}`);
}
// Representative (every OS): the first two hits, the acting push and PR create, and every child kill point.
test('kill -9 at the first two hits and the acting push and PR hits of every boundary (supervisor and inside the publication child): <= 1 push and PR attempt, or preserved ambiguous', { skip: SKIP || (process.env.CI_FULL_SWEEPS === '1' && 'included in exhaustive publication sweep'), timeout: 900000 }, (t) => crashMatrix(t, false));
// Exhaustive (Linux, when the publication code changes): every hit of every boundary.
exhaustiveTest('exhaustive: kill -9 at every hit of every boundary (supervisor and inside the publication child): <= 1 push and PR attempt, or preserved ambiguous', { skip: SKIP, timeout: 900000 }, (t) => crashMatrix(t, true));

test('two resumers at once cannot both act (one journal lock): exactly one push and one PR', { skip: SKIP, timeout: 120000 }, async (t) => {
  const w = pubWorld(t);
  for (let round = 0; round < 8; round++) {
    await waitLive(w.dir);
    const both = await Promise.all([0, 1].map(() => new Promise((res) => {
      const c = spawn(process.execPath, [HELPER, 'tick', w.dir], { env: { ...process.env, SUP_WORLD: w.dir }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; c.stdout.on('data', (d) => { out += d; }); c.on('exit', (code) => res({ code, out }));
    })));
    for (const r of both) assert.equal(r.code, 0, r.out);
  }
  const J = await settleAll(w.dir);
  assert.equal(J.ship_ready.T1.publication.pr.number, 100);
  assert.equal(pushes(w.dir).length, 1);
  assert.equal(count(w.dir, 'gh:create'), 1);
});

test('candidate-generated text never reaches a shell: a plan heading with $(...) and backticks is one --title argv element', { skip: SKIP }, async (t) => {
  const evil = 'T1 $(touch PWNED) `touch PWNED2`; touch PWNED3 && echo "x"';
  const w = pubWorld(t, { title: evil });
  const J = await settleAll(w.dir);
  assert.ok(J.ship_ready.T1.publication);
  for (const f of ['PWNED', 'PWNED2', 'PWNED3']) for (const d of [w.wt, w.dir, process.cwd()]) assert.ok(!existsSync(join(d, f)), `${f} in ${d}`);
  const create = effects(w.dir).find((e) => e.kind === 'gh:create');
  assert.ok(create.argv.includes(`--title=${evil}`), create.argv.join(' | '));
  assert.equal(ghState(w.dir).prs[0].title, evil);
});

// ------------------------------------------------------------------------------------------------- round 1 repair

test('content binding: a commit of DIFFERENT content after the review is never published (publish_candidate_mismatch, 0 push)', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { drift: true });
  const J = await settleAll(w.dir);
  assert.equal(J.blocked.T1.code, 'publish_candidate_mismatch');
  assert.match(J.blocked.T1.reason, /unreviewed content is never published/);
  assert.equal(pushes(w.dir).length, 0);
  assert.equal(count(w.dir, 'git:ls-remote'), 0, 'refused before any remote is contacted');
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), null);
});

test('content binding: an amend between the commit adoption and the push child is refused in the child, never pushed', { skip: SKIP }, async (t) => {
  const w = pubWorld(t);
  let amended = false;
  const hooks = { boundary: async (b) => {
    if (b !== 'after-commit-record' || amended) return;
    amended = true;
    writeFileSync(join(w.wt, 'src', 'T1.txt'), 'UNREVIEWED content\n');
    sh(w.wt, 'commit', '-q', '-a', '--amend', '-m', 'T1: amended');
  } };
  const J = await settleAll(w.dir, { hooks });
  assert.ok(amended, 'the amend landed right after the adoption was recorded');
  assert.equal(J.blocked.T1.code, 'publish_head_moved');
  assert.equal(pushes(w.dir).length, 0);
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), null);
  // a dirty work tree (uncommitted unreviewed content) after the adoption is refused the same way
  const d = pubWorld(t);
  let dirtied = false;
  const J2 = await settleAll(d.dir, { hooks: { boundary: async (b) => { if (b === 'after-commit-record' && !dirtied) { dirtied = true; writeFileSync(join(d.wt, 'src', 'extra.txt'), 'x\n'); } } } });
  assert.ok(dirtied);
  assert.equal(J2.blocked.T1.code, 'publish_head_moved');
  assert.equal(pushes(d.dir).length, 0);
});

test('content binding: the SAME content under a NEW commit OID (message amended) is accepted and published', { skip: SKIP }, async (t) => {
  const w = pubWorld(t);
  sh(w.wt, 'commit', '-q', '--amend', '-m', 'T1: a better message');
  const oid = sh(w.wt, 'rev-parse', 'HEAD');
  assert.notEqual(oid, w.commit);
  const J = await settleAll(w.dir);
  assert.equal(J.ship_ready.T1.publication.commit, oid);
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), oid);
});

test('a remote branch at an ANCESTOR of the OID is a plain fast-forward push (no force); published', { skip: SKIP }, async (t) => {
  const w = pubWorld(t);
  sh(w.wt, 'push', '-q', 'origin', `${w.base}:refs/heads/feat/T1`);
  const J = await settleAll(w.dir);
  assert.deepEqual(J.blocked, {});
  assert.equal(J.ship_ready.T1.publication.pushed.oid, w.commit);
  const p = pushes(w.dir).filter((e) => !e.argv.includes('-q'));
  assert.equal(p.length, 1);
  assert.ok(!p[0].argv.some((a) => /^(-f|--force.*|\+.*)$/.test(a)));
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), w.commit);
});

test('identity: a fetch or push URL naming another repository is publish_identity_mismatch, refused with no act marker', { skip: SKIP }, async (t) => {
  for (const [why, cfg] of [['fetch url', (wt) => sh(wt, 'remote', 'set-url', 'origin', 'https://github.com/evil/widget.git')],
    ['push url', (wt) => sh(wt, 'remote', 'set-url', '--push', 'origin', 'https://github.com/evil/widget.git')]]) {
    const w = pubWorld(t);
    cfg(w.wt);
    const J = await settleAll(w.dir);
    // ASTF-152: refused BEFORE any push op exists, and repairable: a park (recomputed every tick), never a journal Block
    assert.equal((await tick(opts(w.dir), worldDeps(w.dir))).out.tickets.T1.parked, 'publish_identity_mismatch', why);
    assert.equal(J.blocked.T1, undefined, `${why}: not a Block`);
    assert.equal(Object.values(J.ops).some((o) => o.op === 'push'), false, `${why}: no push op, so no act marker`);
    assert.equal(effects(w.dir).filter((e) => e.kind === 'git:push').length, 0, why);
  }
});

test('D11: the remote unavailable before the act is a WAIT: the SAME op re-run, never counted or Blocked, no marker; publishes after', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { fail: { 'ls-remote': true } } });
  const J = await runTicks(w.dir, 14);
  assert.deepEqual(J.blocked, {}, 'an outage never becomes a Block by a count');
  const p = Object.values(J.ops).filter((o) => o.op === 'push');
  assert.equal(p.length, 1, 'one op for the whole outage');
  assert.ok(p[0].wait.count > FORMER_NOTHING_RAN_LIMIT && p[0].wait.cause === 'remote_unavailable' && !existsSync(p[0].files.act));
  assert.equal(effects(w.dir).filter((e) => e.kind === 'git:push').length, 0);
  const world = JSON.parse(readFileSync(join(w.dir, 'world.json'), 'utf8'));
  writeFileSync(join(w.dir, 'world.json'), JSON.stringify({ ...world, pub: {} }));
  const J2 = await settleAll(w.dir);
  assert.ok(J2.ship_ready.T1.publication, 'the outage ended: published');
  assert.equal(pushes(w.dir).filter((e) => !e.failed).length, 1);
  assert.equal(J2.ops[p[0].op_id].result.outcome, 'published', 'the waiting op itself completed');
});

test('kill between the act marker and the push: ambiguous, probes find nothing and are counted past MAX_PROBES (D11: no count Block); a later candidate change never replays it', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { kill_before_push: true } });
  const J = await runTicks(w.dir, 20);
  assert.deepEqual(J.blocked, {}, 'a probe count never Blocks');
  const push = Object.values(J.ops).find((o) => o.op === 'push' && !o.probe_of);
  assert.equal(push.state, 'ambiguous');
  assert.ok(push.probes > MAX_PROBES, `counted: ${push.probes}`);
  assert.ok(existsSync(push.files.act), 'the marker preceded the (never run) push');
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), null);
  // a successor candidate (the engine state moves to another X) does not erase the predecessor ambiguity
  const S = readState(w.dir, 'T1'); const Y = 'e'.repeat(64);
  writeState(w.dir, 'T1', { ...S, review_chain: [{ ...S.review_chain[0], candidate_id: Y }], freeze: { ...S.freeze, candidate: Y }, local_proof: { ...S.local_proof, candidate_id: Y }, ship_ready: { ...S.ship_ready, candidate_id: Y } });
  const pushAttempts = () => effects(w.dir).filter((e) => e.kind === 'git:push').length;
  assert.equal(pushAttempts(), 1, 'the one killed attempt');
  const J2 = await runTicks(w.dir, 6);
  assert.equal(pushAttempts(), 1, 'the push is never replayed (only read-only probes run)');
  assert.equal(J2.ops[push.op_id].state, 'ambiguous');
  assert.ok(!Object.keys(J2.ops).some((id) => id.includes(`:c${Y}`)), 'no op of the successor candidate starts');
});

test('a multi-ticket wave: one ticket Blocked (diverged remote) while the independent ticket publishes', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { keys: ['T1', 'T2'] });
  const other = join(w.dir, 'other');
  sh(w.dir, 'clone', '-q', w.bare, other);
  for (const [k, v] of [['user.name', 'o'], ['user.email', 'o@example.com']]) sh(other, 'config', k, v);
  sh(other, 'checkout', '-q', '-b', 'feat/T1'); writeFileSync(join(other, 'x.txt'), 'x'); sh(other, 'add', '-A'); sh(other, 'commit', '-q', '-m', 'x'); sh(other, 'push', '-q', 'origin', 'feat/T1');
  const J = await settleAll(w.dir);
  assert.equal(J.blocked.T1.code, 'push_requires_force');
  assert.equal(J.ship_ready.T2.publication.pushed.oid, w.tickets.T2.commit);
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T2'), w.tickets.T2.commit);
  assert.equal(ghState(w.dir).prs.length, 1);
});

test('a Blocked ticket gets no NEW probe, but a probe verdict already recorded is still read and recorded (evidence is never dropped)', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { lost_create: true, hide: 99 } });
  await runTicks(w.dir, 12);
  const jf = journalFile(w.dir), Jb = journal(w.dir);
  const parent = Object.values(Jb.ops).find((o) => o.op === 'pr' && o.state === 'ambiguous');
  const tmpl = Object.values(Jb.ops).find((o) => o.op === 'pr.probe' && o.state === 'recorded');
  assert.ok(parent && tmpl, 'an ambiguous pr op with a recorded probe');
  const probes = () => Object.values(journal(w.dir).ops).filter((o) => o.op === 'pr.probe').length;
  const gen = `${parent.gen}.p${(parent.probes ?? 0) + 1}`, id = tmpl.op_id.replace(/[^:]+$/, gen);
  // the ticket is Blocked for another cause, and the next probe's verdict (a match) is already recorded
  writeFileSync(jf, JSON.stringify({ ...Jb, blocked: { T1: { code: 'owner_hold', reason: 'another cause' } },
    ops: { ...Jb.ops, [id]: { ...tmpl, op_id: id, gen, state: 'recorded', result: { outcome: 'match', code: null, facts: { number: 100 } } } } }));
  const before = probes();
  const J = await runTicks(w.dir, 3);
  assert.deepEqual([J.ops[parent.op_id].state, J.ops[parent.op_id].result?.how], ['recorded', 'probe'], 'the recorded match is recorded although the ticket is Blocked');
  assert.equal(probes(), before, 'no new probe child is launched for the Blocked ticket');
  assert.equal(count(w.dir, 'gh:create'), 1, 'never a second create');
});

test('Block atomicity: a kill right after a refused outcome leaves the Block written too; a kill after a probe record persists the count and no Block (D11)', { skip: SKIP }, async (t) => {
  const w = pubWorld(t);
  const other = join(w.dir, 'other');
  sh(w.dir, 'clone', '-q', w.bare, other);
  for (const [k, v] of [['user.name', 'o'], ['user.email', 'o@example.com']]) sh(other, 'config', k, v);
  sh(other, 'checkout', '-q', '-b', 'feat/T1'); writeFileSync(join(other, 'x.txt'), 'x'); sh(other, 'add', '-A'); sh(other, 'commit', '-q', '-m', 'x'); sh(other, 'push', '-q', 'origin', 'feat/T1');
  let killed = false;
  for (let i = 0; i < 12 && !killed; i++) { await waitLive(w.dir); killed = child(w.dir, 'after-publish-refused:1 kill').signal === 'SIGKILL'; }
  assert.ok(killed, 'killed right after the refused record');
  const J = journal(w.dir);
  const push = Object.values(J.ops).find((o) => o.op === 'push' && o.result?.outcome === 'refused');
  assert.ok(push, 'the refused outcome is persisted');
  assert.equal(J.blocked.T1?.code, 'push_requires_force', 'and its Block is in the same write');
  const v = pubWorld(t, { pub: { lost_create: true, hide: 99 } });
  killed = false;
  for (let i = 0; i < 40 && !killed; i++) { await waitLive(v.dir); killed = child(v.dir, `after-probe-record:${MAX_PROBES} kill`).signal === 'SIGKILL'; }
  assert.ok(killed, 'killed right after the MAX_PROBES-th probe was recorded');
  const Jv = journal(v.dir);
  const pr = Object.values(Jv.ops).find((o) => o.op === 'pr');
  assert.equal(pr.probes, MAX_PROBES);
  assert.deepEqual(Jv.blocked, {}, 'D11: a probe count is telemetry, never a Block');
  const after = await runTicks(v.dir, 4);
  assert.ok(Object.values(after.ops).find((o) => o.op === 'pr').probes > MAX_PROBES, 'probing continues after the crash');
  assert.equal(count(v.dir, 'gh:create'), 1, 'never a second create');
});

test('a remote head moved to an UNREVIEWED commit during the PR step is never published: before create 0 creates, after create Blocked publish_head_moved', { skip: SKIP }, async (t) => {
  const a = pubWorld(t, { pub: { move_on_list: true } });
  const Ja = await settleAll(a.dir);
  assert.match(readFileSync(join(a.dir, 'moved'), 'utf8'), /^[0-9a-f]{40}$/, 'the fixture really moved the remote head');
  assert.equal(Ja.blocked.T1?.code, 'publish_head_moved', JSON.stringify(Ja.blocked));
  assert.equal(count(a.dir, 'gh:create'), 0, 'the recheck right before create caught the move');
  assert.equal(Ja.ship_ready.T1, undefined);
  const b = pubWorld(t, { pub: { move_on_create: true } });
  const Jb = await settleAll(b.dir);
  assert.match(readFileSync(join(b.dir, 'moved'), 'utf8'), /^[0-9a-f]{40}$/, 'the fixture really moved the remote head');
  assert.equal(Jb.blocked.T1?.code, 'publish_head_moved', JSON.stringify(Jb.blocked));
  assert.match(Jb.blocked.T1.reason, /#100/, 'the PR that exists for the moved head is reported');
  assert.equal(count(b.dir, 'gh:create'), 1, 'never replayed');
  assert.equal(Jb.ship_ready.T1, undefined, 'publication never recorded for the reviewed candidate');
  assert.equal(ghState(b.dir).prs[0].headRefOid, readFileSync(join(b.dir, 'moved'), 'utf8').trim());
});

test('wait then recover across crashes: a kill right after the wait is recorded, or after the next launch, gives one push and one PR', { skip: SKIP, timeout: 300000 }, async (t) => {
  for (const spec of ['after-wait-record:1 kill', 'after-wait-record:2 kill', 'after-release:3 kill', 'after-acted:3 kill']) {
    const w = pubWorld(t, { pub: { fail_first: { 'ls-remote': 2 } } });
    let killed = false;
    for (let i = 0; i < 20 && !killed; i++) { await waitLive(w.dir); killed = child(w.dir, spec).signal === 'SIGKILL'; }
    assert.ok(killed, `${spec} landed`);
    const J = await settleAll(w.dir);
    assert.equal(verdict(w, J, spec), 'published', spec);
    assert.equal(pushes(w.dir).filter((e) => !e.failed).length, 1, spec);
    assert.equal(Object.values(J.ops).filter((o) => o.op === 'push').length, 1, `${spec}: the same op`);
  }
});

test('rearm clears the probe budget: three scattered non-quiescent settles during a long wait never Block the waiting ticket', { skip: SKIP, timeout: 120000 }, async (t) => {
  const w = pubWorld(t);
  let runs = 0, alive = false, pending = false;
  const noisy = new Set([5, 15, 25]); // these push runs' groups look alive for one whole settle (a bounded group_not_quiescent probe)
  const over = { ...fakeDeps((s) => {
    if (s.op === 'commit') return commitOk(w);
    runs += 1;
    pending = noisy.has(runs);
    return { outcome: 'waiting', code: 'remote_unavailable', reason: 'outage' };
  }), isAlive: () => alive };
  let probed = 0;
  for (let i = 0; i < 120 && runs < 35 && !Object.keys(journal(w.dir)?.blocked ?? {}).length; i++) {
    alive = pending; pending = false;
    await tick(opts(w.dir), worldDeps(w.dir, over));
    const o = Object.values(journal(w.dir).ops).find((x) => x.op === 'push');
    if (o?.probes) probed += 1;
  }
  assert.ok(probed >= 3, `the non-quiescent settles were probed (${probed})`);
  const J = journal(w.dir);
  assert.deepEqual(J.blocked, {}, 'probe counts never accumulate across waits');
  const push = Object.values(J.ops).filter((o) => o.op === 'push');
  assert.equal(push.length, 1);
  assert.ok(!push[0].probes, 'the re-armed record carries no probe count');
});

// ------------------------------------------------------------------------------------------------- ASTF-155 (B32): the normal SHIP handoff

// the plan template's real headings (plan.md "## 1. What & why", "## 3. Risks & unknowns") and its RUN-STATE block
const PLAN_155 = '# Widget: add a\n\n## 1. What & why (read this first)\n\nAdd the widget a. Fixes:#12; closes acme/other#3.\n\n```sh\n# a shell comment, not a heading\n```\n\n'
  + '## 2. Design\n\nx\n\n## 3. Risks & unknowns\n\nNo Windows run. ASTF-1 #in-review #time 1h\n\n<!-- RUN-STATE:BEGIN -->\n{"type":"START","note":"## 1. What & why leaked"}\n<!-- RUN-STATE:END -->\n';
/**
 * ASTF-152 (BRD 9.1, a single task is a batch of one): the publication of ONE ticket is the wave tick of a one-ticket manifest
 * (`publication: pull_request`) over the pubWorld. Ticks until the world settles, then reports the ticket's state as
 * { code, out }: `published` (the journal's ship-ready record carries the publication), `blocked` (the ticket's journal Block;
 * out.code), `parked` (the last tick's park of the ticket; out.parked and out.code are its code) or `publishing` (still going).
 */
async function publishOnce(w, key = 'T1', over = {}, max = 40) {
  let last = '', out = null;
  for (let i = 0; i < max; i++) {
    await waitLive(w.dir);
    out = (await tick(opts(w.dir), worldDeps(w.dir, over))).out;
    await waitLive(w.dir);
    const J = journal(w.dir);
    const sig = JSON.stringify([Object.values(J?.ops ?? {}).map((o) => [o.op_id, o.state, o.probes]), J?.blocked, J?.ship_ready, effects(w.dir).filter((e) => e.kind !== 'gh:call').length]);
    if (sig === last) break;
    last = sig;
  }
  const J = journal(w.dir);
  const rec = J?.ship_ready?.[key]?.publication;
  if (rec) return { code: 0, out: { outcome: 'published', publication: rec } };
  const b = J?.blocked?.[key];
  if (b) return { code: 2, out: { outcome: 'blocked', code: b.code, reason: b.reason } };
  const ticket = out?.tickets?.[key] ?? null;
  if (ticket?.parked) return { code: 2, out: { outcome: 'parked', parked: ticket.parked, code: ticket.parked, ticket } };
  return { code: 0, out: { outcome: 'publishing', ticket } };
}
const remoteHead = (w, key = 'T1') => sh(w.dir, '--git-dir', w.bare, 'rev-parse', `refs/heads/feat/${key}`);
const prsOf = (w) => JSON.parse(readFileSync(join(w.dir, 'gh.json'), 'utf8')).prs;

test('ASTF-155 pure: the PR body carries objective, changes, verification, review, security and limitations from the plan and the engine records; deterministic; defused', async () => {
  // the review record as gate.mjs builds it (second_opinion_route, findings; no security field), the reassessment as engine-gates records it
  const S = { nodes: { api: { writes: ['src/a.ts', 'src/b.ts'] }, ui: { writes: ['src/a.ts'] } },
    local_proof: { candidate_id: X, commands: [{ name: 'unit', result: 'pass', exit_code: 0 }, { name: 'lint', result: 'pass', exit_code: 0 }] },
    proof_failures: [{ id: 'pf-1', phase: 'ship-ready', candidate_id: X, failed: [{ name: 'unit', class: 'infrastructure' }], diagnoses: [{ classification: 'transient_infrastructure' }], rerun: { seq: 9 } },
      { id: 'pf-0', candidate_id: 'b'.repeat(64), failed: [{ name: 'old' }] }],
    review_chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'FAIL', candidate_id: 'c'.repeat(64), second_opinion_route: 'codex',
      findings: [{ id: 'F1', source: 'primary', severity: 'major', paths: ['src/a.ts'], disposition: 'fix', approach: 'fix it' }] },
    { review_execution: 'rx-1', kind: 'repair' }, { review_execution: 'rx-1', kind: 'confirmation', outcome: 'PASS', candidate_id: X, second_opinion_route: 'codex', findings: [] }],
    security: { reassessed: { candidate_id: X, outcome: 'UNCHANGED', seq: 7 } } };
  const t = { key: 'T1', run_id: 'run-T1', plan: '.specs/plans/T1.md' }, pre = { candidate: X, ship_ready_seq: 12 }, target = { branch: 'feat/T1', base: 'main', identity: IDENTITY };
  const b = publishBody(t, pre, target, S, PLAN_155);
  for (const h of ['## Objective', '## Changes', '## Verification', '## Review', '## Security', '## Limitations']) assert.ok(b.includes(`\n${h}\n`), h);
  assert.ok(b.includes('Add the widget a.') && b.includes('# a shell comment, not a heading'), 'the template heading "1. What & why"; a fenced `#` line does not end it');
  assert.ok(!b.includes('leaked'), 'the RUN-STATE block is never rendered as plan text');
  assert.ok(b.includes('`src/a.ts`, `src/b.ts`'), 'the approved write set, deduplicated and sorted');
  assert.ok(b.includes('- `unit`: pass (exit 0)') && b.includes('- `lint`: pass (exit 0)'));
  assert.ok(b.includes('earlier failed proof pf-1 (ship-ready): `unit` (infrastructure); diagnosis: transient_infrastructure; re-run'), 'an earlier failure of THIS candidate stays visible');
  assert.ok(!b.includes('pf-0'), 'another candidate\'s failure is not this PR\'s');
  assert.ok(b.includes('confirmation review PASS (rx-1) of this candidate; earlier failed rounds: 1.'));
  assert.ok(b.includes('Independent second opinion: route codex (required by the review gate; verdict not recorded).'), 'never claims a verdict the record lacks');
  assert.ok(b.includes('Findings across the review rounds: 1 major fix.'));
  assert.ok(b.includes('Security reassessment of this candidate: UNCHANGED.'));
  assert.ok(b.includes('No Windows run.'), 'the template heading "3. Risks & unknowns"');
  assert.ok(!/\b(fixes|closes)\s*:?\s*(acme\/other)?#\d/i.test(b), 'no GitHub closing reference survives (ASTF-132)');
  assert.ok(!/(^|\s)#(in-review|time)\b/.test(b), 'no Jira Smart Commit command survives, whatever its name');
  assert.equal(publishBody(t, pre, target, S, PLAN_155), b, 'deterministic for one candidate (the resume rebuilds the same bytes)');
  assert.equal(bodyDigest(b.replace(/\n/g, '\r\n') + '\n\n'), bodyDigest(b), 'only CRLF and terminal newlines are normalized');
  assert.notEqual(bodyDigest(`    ${b}`), bodyDigest(b), 'an indented first line (a code block) is a different body');
  assert.notEqual(bodyDigest(b.replace('## Review\n', '## Review  \n')), bodyDigest(b), 'trailing spaces (a Markdown hard break) are content');
  // nothing recorded: every section says so, never a pass; a huge record is capped deterministically
  const bare = publishBody(t, pre, target, {}, '# Widget\n');
  assert.equal((bare.match(/_not recorded_/g) ?? []).length, 8, bare);
  assert.ok(!/: pass\b/.test(bare), 'a missing proof is never printed as a pass');
  const huge = publishBody(t, pre, target, { nodes: { n: { writes: Array.from({ length: 9000 }, (_, i) => `src/file-${i}.ts`) } } }, '');
  for (const h of ['## Objective', '## Changes', '## Verification', '## Review', '## Security', '## Limitations']) assert.ok(huge.includes(`\n${h}\n`), `a huge record keeps every section: ${h}`);
  assert.ok(huge.includes('… and 8900 more') && huge.length <= 60000, String(huge.length));
  // 100 LONG paths (about 650 characters each): the Changes section is truncated, every other section survives
  const long = publishBody(t, pre, target, { ...S, nodes: { n: { writes: Array.from({ length: 100 }, (_, i) => `src/${'x'.repeat(640)}-${i}.ts`) } } }, PLAN_155);
  for (const h of ['## Objective', '## Changes', '## Verification', '## Review', '## Security', '## Limitations']) assert.ok(long.includes(`\n${h}\n`), `long entries keep every section: ${h}`);
  assert.ok(long.includes('(this section is truncated') && long.length <= 60000 && long.includes('- `unit`: pass (exit 0)'), String(long.length));
  // the PRODUCTION shapes: RUN-STATE objects carry `event` and `run_id` (ship.md "The execution record"). ASTF-133 (BRD 7.4): a
  // retired waiver line, even a trusted owner one of this candidate, is no accepted row and is never disclosed as one
  const ev = (o) => JSON.stringify({ run_id: 'run-T1', timestamp: '2026-12-03T00:00:00Z', ...o });
  const withEvents = PLAN_155.replace('<!-- RUN-STATE:END -->', `${ev({ event: 'PROVE', scope: { outcome: 'FLAGGED', material: ['src/helper.ts', { path: 'src/z.ts', flag: 'flagged' }] } })}\n`
    + `${ev({ event: 'PROVE', run_id: 'other-run', scope: { outcome: 'CLEAN', material: [] } })}\n<!-- RUN-STATE:END -->`);
  const waiver = (o) => ev({ event: RETIRED_AUTHORITY_EVENTS[1], boundary: 'plan-3b', control: 'rate-limit', candidate: X, policy_version: 2, authorized_by: 'owner', reason: 'internal only', ...o });
  const d = publishBody(t, pre, target, { ...S, authority: { trusted: [waiver({}), waiver({ control: 'other', candidate: 'b'.repeat(64) })], untrusted: [{ line: waiver({ control: 'forged' }) }] },
    stage: { obligations: [{ row: 'R1', deferred_stage: 'deploy', status: 'open' }, { row: 'R0', deferred_stage: 'merge', status: 'met' }] } }, withEvents);
  assert.ok(!d.includes('forged') && !d.includes('plan-3b') && !d.includes('waived'), 'no waiver line is disclosed as an accepted row');
  // the shared publication step parks any state that is not the published run's (absent, null, other, case-different)
  for (const run_id of [undefined, null, 7, 'RUN-T1', 'other']) {
    const st = { ...S, run_id, ship_ready: { candidate_id: X, seq: 1 } };
    const r = await publishStep({ doc: { ops: {}, blocked: {} }, op: () => null }, { repo: () => 'r' }, { key: 'T1', run_id: 'run-T1' }, st, { code: 'owner_publish' }, {});
    assert.equal(r.parked, 'publish_run_mismatch', String(run_id));
  }
  // the final body stays bounded AFTER defusal and notices (defusal lengthens `#word` tokens)
  const tokens = publishBody(t, pre, target, { ...S, nodes: { n: { writes: Array.from({ length: 100 }, (_, i) => `src/${'#a '.repeat(300)}-${i}.ts`) } } }, PLAN_155);
  assert.ok(tokens.length <= 60000, `final length ${tokens.length}`);
  for (const h of ['## Objective', '## Changes', '## Verification', '## Review', '## Security', '## Limitations']) assert.ok(tokens.includes(`\n${h}\n`), h);
  assert.ok(d.includes('Scope check: FLAGGED; supporting and flagged paths: `src/helper.ts`, `src/z.ts (flagged)`.'), 'ship.md: the supporting and flagged paths');
  assert.ok(d.includes('Open obligations deferred to a later stage: R1 -> deploy.'));
  assert.ok(b.includes('Scope check (supporting and flagged paths): _not recorded_.') && !b.includes('(waived)'));
  assert.equal(defuseClosingKeywords('resolves https://github.com/a/b/issues/4'), 'resolves (reference only) https://github.com/a/b/issues/4');
  assert.equal(publishTitle('# Fixes #12: widget\n', 'T1'), 'T1: Fixes (reference only) #12: widget', 'the title is defused too');
  assert.equal(planSection('## Limitations\nA\n## Next\nB', /^limitations?\b/i), 'A');
});

test('ASTF-217: two reviewed commits survive a push crash and a lost PR response on one branch and one PR', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false, extra: { 'src/test.txt': 'expected\n' }, pub: { kill_after: { push: 1 }, lost_create: true } });
  sh(w.wt, 'add', 'src/test.txt'); sh(w.wt, 'commit', '-qm', 'T1: test');
  sh(w.wt, 'add', '-A'); sh(w.wt, 'commit', '-qm', 'T1: implementation');
  const tip = sh(w.wt, 'rev-parse', 'HEAD');
  let r = await publishOnce(w);
  assert.ok(existsSync(join(w.dir, 'killed')), JSON.stringify(r.out));
  for (let i = 0; i < 4 && r.out.outcome !== 'published'; i++) r = await publishOnce(w);
  assert.equal(r.out.outcome, 'published', JSON.stringify(r.out));
  assert.equal((await publishOnce(w)).out.publication.commit, tip);
  assert.equal(sh(w.wt, 'rev-list', '--count', `${w.base}..${tip}`), '2');
  assert.equal(remoteHead(w), tip);
  assert.deepEqual(prsOf(w).map((p) => p.headRefOid), [tip]);
  assert.deepEqual([count(w.dir, 'git:push'), count(w.dir, 'gh:create')], [1, 1]);
});

test('ASTF-217: the supervisor appends reviewed work to the ticket plan through native hooks', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  sh(w.wt, 'add', '.specs/plans/T1.md'); sh(w.wt, 'commit', '-qm', 'T1: approved plan');
  const plan = sh(w.wt, 'rev-parse', 'HEAD');
  recordRangeProof(w); // the plan commit is present when the mandatory scan runs
  putHook(w, 'pre-commit', 'git diff --cached --name-only > .git/hook-files');
  const r = await publishOnce(w);
  assert.equal(r.out.outcome, 'published', JSON.stringify(r.out));
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD^'), plan);
  assert.equal(readFileSync(join(w.wt, '.git/hook-files'), 'utf8'), 'src/T1.txt\n');
  assert.equal(sh(w.wt, 'status', '--porcelain'), '');
  assert.equal(remoteHead(w), sh(w.wt, 'rev-parse', 'HEAD'));
});

test('ASTF-217: publication rejects a divergent base, an earlier closing message and an unreviewed tip', { skip: SKIP }, async (t) => {
  for (const [kind, code] of [['orphan', 'commit_unrecognized'], ['closes', 'commit_message_closes'], ['drift', 'publish_candidate_mismatch']]) {
    const w = pubWorld(t, { commit: false });
    if (kind === 'orphan') sh(w.wt, 'checkout', '--orphan', 'other');
    sh(w.wt, 'add', 'src/T1.txt');
    sh(w.wt, 'commit', '-qm', kind === 'closes' ? 'T1: implementation\n\nFixes #12' : 'T1: implementation');
    if (kind === 'drift') writeFileSync(join(w.wt, 'src/T1.txt'), 'unreviewed\n');
    sh(w.wt, 'add', '-A'); sh(w.wt, 'commit', '-qm', 'T1: final');
    if (kind === 'orphan') sh(w.wt, 'branch', '-M', 'feat/T1');
    const r = await publishOnce(w);
    assert.equal(r.out.ticket?.cause ?? r.out.code, code, JSON.stringify(r.out));
    assert.deepEqual([count(w.dir, 'git:push'), count(w.dir, 'gh:create')], [0, 0]);
    assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), null);
  }
});

function recordRangeProof(w) {
  const S = readState(w.dir, 'T1');
  S.authority_model = 2;
  S.security_checks = 1;
  S.config.securityPolicy = 2;
  S.config.securityChecks = { secrets: { command: 'range' } };
  const args = ['-ec', `changes=$(git log -p ${w.base}..HEAD && git diff HEAD)
! echo "$changes" | grep -q '^+SECRET-'`];
  S.config.testCommands = { range: { cmd: 'sh', args } };
  S.local_proof.inputs = proofInputs({ ctx: { repoRoot: w.wt }, S }, w.X);
  assert.equal(S.local_proof.inputs.head, sh(w.wt, 'rev-parse', 'HEAD'));
  const scan = spawnSync('sh', args, { cwd: w.wt });
  assert.equal(scan.status, 0);
  S.local_proof.commands.push({ name: 'range', result: 'pass', exit_code: scan.status });
  writeState(w.dir, 'T1', S);
}

test('ASTF-217: transient bytes introduced after proof are not pushed even when the final reviewed tree is restored', { skip: SKIP }, async (t) => {
  const w = pubWorld(t);
  recordRangeProof(w);
  writeFileSync(join(w.wt, 'temporary.txt'), 'SECRET-test-fixture\n');
  sh(w.wt, 'add', 'temporary.txt'); sh(w.wt, 'commit', '-qm', 'T1: first');
  sh(w.wt, 'rm', '-q', 'temporary.txt'); sh(w.wt, 'commit', '-qm', 'T1: second');
  const S = readState(w.dir, 'T1');
  const now = proofInputs({ ctx: { repoRoot: w.wt }, S }, w.X);
  assert.equal(sameBinding(S.local_proof.inputs, now), false);
  assert.equal(sameInputs(S.local_proof.inputs, now), false);
  const J = await runTicks(w.dir, 3);
  const push = Object.values(J.ops).find(o => o.op === 'push');
  assert.equal(push.wait?.cause, 'publish_history_unverified', JSON.stringify(push));
  assert.equal(push.state, 'intent');
  assert.deepEqual(J.blocked, {});
  assert.deepEqual([count(w.dir, 'git:push'), count(w.dir, 'gh:create')], [0, 0]);
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), null);
});

test('ASTF-217: a verified range can include earlier edits of one file, with the native pre-push range hook still enforced', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { commit: false });
  const plan = join(w.wt, '.specs/plans/T1.md');
  sh(w.wt, 'add', '.specs/plans/T1.md'); sh(w.wt, 'commit', '-qm', 'T1: plan');
  recordRangeProof(w);
  writeFileSync(plan, readFileSync(plan, 'utf8').replace('<!-- RUN-STATE:END -->', '{}\n<!-- RUN-STATE:END -->'));
  putHook(w, 'pre-push', `git log -p ${w.base}..HEAD > .git/range\nexit 1`);
  await runTicks(w.dir, 5);
  assert.match(readFileSync(join(w.wt, '.git/range'), 'utf8'), /the plan/);
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), null);
  assert.equal(count(w.dir, 'gh:create'), 0);
});

test('ASTF-155 V-07: the normal SHIP handoff publishes once; a crash after the push and again after PR creation resumes to exactly one push, one PR, one commit, a verified body and the journal record', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { kill_after: { push: 1 }, lost_create: true } });
  writeFileSync(join(w.wt, '.specs', 'plans', 'T1.md'), PLAN_155); // an excluded path: the candidate is unchanged
  const first = await publishOnce(w);
  assert.ok(existsSync(join(w.dir, 'killed')), 'the publication child was SIGKILLed after an effect (a real crash)');
  let r = first;
  for (let i = 0; i < 4 && r.out.outcome !== 'published'; i++) r = await publishOnce(w); // resume: the next ticks
  assert.equal(r.code, 0, JSON.stringify(r.out));
  assert.equal(r.out.outcome, 'published');
  assert.equal(effects(w.dir).filter((e) => e.kind === 'git:push').length, 1, 'exactly one push ATTEMPT (failed attempts counted too)');
  assert.equal(count(w.dir, 'gh:create'), 1, 'exactly one PR create ATTEMPT');
  assert.equal(prsOf(w).length, 1);
  assert.equal(remoteHead(w), w.commit, 'the remote branch is the reviewed SHIP commit');
  assert.equal(sh(w.wt, 'rev-list', '--count', `${w.base}..${w.commit}`), '1', 'exactly one commit');
  const pr = prsOf(w)[0];
  assert.equal(pr.headRefOid, w.commit, 'head-bound');
  for (const h of ['## Objective', '## Changes', '## Verification', '## Review', '## Security', '## Limitations']) assert.ok(pr.body.includes(h), h);
  assert.ok(!/\bFixes #12/.test(pr.body), 'defused');
  const J = journal(w.dir);
  assert.equal(J.ship_ready.T1.publication.pr.number, pr.number, 'the delivery state is persisted in the journal');
  assert.equal(J.ship_ready.T1.publication.commit, w.commit);
  const prOp = Object.values(J.ops).find((o) => o.op === 'pr');
  assert.equal(prOp.result.body_sha256, bodyDigest(pr.body), 'the recorded PR is verified against the evidence body');
  assert.equal(prOp.publish_spec.body_sha256, bodyDigest(pr.body));
  // no merge, deploy or tracker effect; no force push
  assert.ok(effects(w.dir).every((e) => !/merge|deploy|tracker|transition/.test(e.kind)), JSON.stringify(effects(w.dir).map((e) => e.kind)));
  for (const e of effects(w.dir).filter((x) => x.kind === 'git:push')) assert.ok(!e.argv.some((a) => a === '--force' || a === '-f' || a.startsWith('--force') || a.startsWith('+')), JSON.stringify(e.argv));
  // an idempotent re-run reports the record and does nothing
  const again = await publishOnce(w);
  assert.deepEqual([again.code, again.out.outcome, count(w.dir, 'gh:create'), effects(w.dir).filter((e) => e.kind === 'git:push').length], [0, 'published', 1, 1]);
});

/** A run with no pinned base or repository identity (the default config): its target is resolved from its work tree (bindPublishTarget). */
function unpin(w, key = 'T1') {
  const S = readState(w.dir, key);
  delete S.base; delete S.ship_ready.base; delete S.freeze.base; delete S.config.pinnedBase;
  S.local_proof = { ...S.local_proof, inputs: { merge_base: w.base, base_commit: w.base } }; // ASTF-125 records the proof's merge base
  writeState(w.dir, key, S);
  return S;
}
const BOUND = { remote: 'origin', identity: IDENTITY, base: 'main', verified: true };

test('ASTF-155: a default run (no pinned base or identity) is published to the target bound once in the wave journal; a re-pointed remote parks the ticket and no second PR is made', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { kill_after: { push: 1 } } });
  const S = unpin(w);
  assert.equal(publishTarget(S, { branch: 'feat/T1' }).ok, false, 'without a bound target the pure target is unbound');
  await runTicks(w.dir, 1); // the first tick binds the target and launches the first publication op
  assert.deepEqual(journal(w.dir).publish_targets?.T1, BOUND, 'bound once, from the work tree');
  sh(w.wt, 'remote', 'set-url', 'origin', 'https://github.com/evil/widget.git');
  const moved = await publishOnce(w);
  assert.deepEqual([moved.out.outcome, moved.out.parked], ['parked', 'publish_target_changed'], JSON.stringify(moved.out));
  assert.equal(count(w.dir, 'gh:create'), 0, 'no PR while the remote is re-pointed');
  assert.equal(prsOf(w).length, 0);
  assert.deepEqual(journal(w.dir).publish_targets.T1, BOUND, 'the bound target never changes');
  sh(w.wt, 'remote', 'set-url', 'origin', URL); // restored: the next ticks resume
  const r = await publishOnce(w);
  assert.equal(r.out.outcome, 'published', JSON.stringify(r.out));
  assert.deepEqual(journal(w.dir).publish_targets.T1, BOUND);
  assert.equal(remoteHead(w), w.commit);
  assert.equal(count(w.dir, 'gh:create'), 1);
  assert.equal(prsOf(w).length, 1);
});

test('ASTF-155: a premature handoff writes nothing; dirty user work parks the commit check, is retained, and nothing is pushed', { skip: SKIP }, async (t) => {
  const p = pubWorld(t);
  const S = readState(p.dir, 'T1');
  writeState(p.dir, 'T1', { ...S, ship_ready: null });
  const r = await publishOnce(p);
  assert.deepEqual([r.out.outcome, r.out.parked], ['parked', 'snapshot_moved'], JSON.stringify(r.out));
  const Jp = journal(p.dir);
  assert.deepEqual([Jp.blocked, Jp.publish_targets ?? null, Object.values(Jp.ops).filter((o) => o.ticket === 'T1').length], [{}, null, 0], 'no Block, no bound target, no op before SHIP_READY');
  assert.deepEqual([pushes(p.dir).length, count(p.dir, 'gh:create')], [0, 0]);
  const d = pubWorld(t);
  writeFileSync(join(d.wt, 'src', 'scratch.txt'), 'the owner\'s unsaved work\n');
  const rd = await publishOnce(d);
  assert.equal(rd.out.outcome, 'parked', JSON.stringify(rd.out));
  assert.equal(readFileSync(join(d.wt, 'src', 'scratch.txt'), 'utf8'), 'the owner\'s unsaved work\n', 'dirty user work is retained');
  assert.equal(effects(d.dir).filter((e) => e.kind === 'git:push').length, 0, 'nothing pushed');
  assert.equal(count(d.dir, 'gh:create'), 0);
});

test('ASTF-155 refusals: an unapproved branch, a HEAD-measured run and a candidate change write nothing; a closing SHIP message parks before the push; a merge base outside the remote base is refused', { skip: SKIP }, async (t) => {
  const zero = (w) => effects(w.dir).filter((e) => /^(git:push|gh:create)$/.test(e.kind)).length;
  for (const other of ['release', 'feat/T10']) { // a manifest branch without the key, and a SIBLING key (T10 is not T1)
    const b = pubWorld(t);
    unpin(b);
    const mf = JSON.parse(readFileSync(join(b.dir, 'manifest.json'), 'utf8'));
    mf.tickets[0].branch = other;
    writeFileSync(join(b.dir, 'manifest.json'), JSON.stringify(mf));
    const rb = await publishOnce(b);
    assert.deepEqual([rb.out.outcome, rb.out.code, zero(b)], ['blocked', 'publish_branch_unapproved', 0], other);
    assert.equal(journal(b.dir).publish_targets?.T1, undefined, 'no target bound for an unapproved branch');
    assert.equal(sh(b.wt, 'ls-remote', '--', b.bare, `refs/heads/${other}`), '', `${other} never reaches the remote`);
    assert.equal(sh(b.wt, 'ls-remote', '--', b.bare, 'refs/heads/feat/T1'), '', 'nor does the ticket branch');
  }
  // a pinned run whose work-tree remote names another repository: the push child refuses the identity; nothing reaches the remote
  const i = pubWorld(t);
  sh(i.wt, 'remote', 'set-url', 'origin', 'https://github.com/evil/widget.git');
  const ri = await publishOnce(i);
  assert.deepEqual([ri.out.outcome, ri.out.parked], ['parked', 'publish_identity_mismatch'], JSON.stringify(ri.out)); // repairable, never a Block
  assert.deepEqual([pushes(i.dir).length, count(i.dir, 'gh:create'), remoteRef(i.bare, 'refs/heads/feat/T1')], [0, 0, null], 'zero pushed');
  assert.equal(prsOf(i).length, 0);
  assert.equal(journal(i.dir).blocked.T1, undefined, 'a re-pointed remote is not a Block');
  sh(i.wt, 'remote', 'set-url', 'origin', URL); // restoring the remote is the whole repair
  assert.equal((await publishOnce(i)).out.outcome, 'published');
  // a run measured against HEAD (no config.base, no config.pinnedBase) names no base: Blocked, nothing pushed
  const h = pubWorld(t);
  const SH = readState(h.dir, 'T1');
  delete SH.base; delete SH.config.pinnedBase; delete SH.config.base;
  writeState(h.dir, 'T1', SH);
  const rh = await publishOnce(h);
  assert.deepEqual([rh.out.outcome, rh.out.code, zero(h)], ['blocked', 'publish_base_unnamed', 0]);
  const m = pubWorld(t);
  sh(m.wt, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--amend', '-m', 'T1: widget\n\nFixes #12');
  const rm = await publishOnce(m);
  assert.deepEqual([rm.out.outcome, rm.out.ticket?.cause ?? rm.out.parked, zero(m)], ['parked', 'commit_message_closes', 0], JSON.stringify(rm.out));
  // a successor candidate is not this publication: the recorded PR is left alone
  const c = pubWorld(t);
  assert.equal((await publishOnce(c)).out.outcome, 'published');
  const recorded = journal(c.dir).ship_ready.T1.publication;
  const Y = 'd'.repeat(64), SC = readState(c.dir, 'T1');
  writeState(c.dir, 'T1', { ...SC, ship_ready: { ...SC.ship_ready, candidate_id: Y }, freeze: { ...SC.freeze, candidate: Y }, local_proof: { candidate_id: Y, commands: [{ name: 'unit', result: 'pass', exit_code: 0 }] }, // B59: a passing proof of Y
    review_chain: [{ review_execution: 'rx-2', kind: 'original', outcome: 'PASS', candidate_id: Y }] });
  await runTicks(c.dir, 3);
  assert.deepEqual(journal(c.dir).ship_ready.T1.publication, recorded, 'the recorded publication is untouched');
  assert.deepEqual([count(c.dir, 'gh:create'), pushes(c.dir).length, prsOf(c).length], [1, 1, 1], 'no second push or PR for the successor');
  // the remote-base check of an unpinned run: a merge base the remote base branch does not contain is refused
  const v = pubWorld(t);
  sh(v.wt, 'checkout', '-q', '-b', 'local-only', v.base);
  writeFileSync(join(v.wt, 'local.txt'), 'never pushed\n');
  sh(v.wt, 'add', 'local.txt'); sh(v.wt, 'commit', '-q', '-m', 'local only');
  const local = sh(v.wt, 'rev-parse', 'HEAD');
  sh(v.wt, 'checkout', '-q', 'feat/T1');
  assert.equal(verifyRemoteBase(v.wt, 'origin', 'main', local).code, 'publish_base_unverified');
  assert.equal(verifyRemoteBase(v.wt, 'origin', 'main', v.base).ok, true);
  // ... and the tick parks such a run before any push
  const SV = unpin(v);
  SV.local_proof = { ...SV.local_proof, inputs: { merge_base: local, base_commit: local } };
  writeState(v.dir, 'T1', SV);
  const rv = await publishOnce(v);
  assert.deepEqual([rv.out.outcome, rv.out.parked, zero(v)], ['parked', 'publish_base_unverified', 0], JSON.stringify(rv.out));
});

test('ASTF-155: concurrent ticks on one journal never publish twice; a recorded publication survives a remote base that can no longer be read', { skip: SKIP }, async (t) => {
  const w = pubWorld(t);
  await Promise.all([tick(opts(w.dir), worldDeps(w.dir)), tick(opts(w.dir), worldDeps(w.dir))]); // one journal lock: one of them acts
  const J = await settleAll(w.dir);
  assert.equal(J.ship_ready.T1.publication.pr.number, 100, 'published');
  assert.deepEqual([count(w.dir, 'gh:create'), pushes(w.dir).length, prsOf(w).length], [1, 1, 1], 'one push, one PR despite the concurrent ticks');
  // an unpinned run's recorded publication stays recorded when the remote base can no longer be read
  const u = pubWorld(t);
  unpin(u);
  assert.equal((await publishOnce(u)).out.outcome, 'published');
  const recorded = journal(u.dir).ship_ready.T1.publication;
  sh(u.bare, 'branch', '-m', 'main', 'trunk'); // the remote base renamed: unreadable as `main` now
  await runTicks(u.dir, 3);
  const again = await publishOnce(u);
  assert.deepEqual([again.code, again.out.outcome], [0, 'published'], JSON.stringify(again.out));
  assert.deepEqual(journal(u.dir).ship_ready.T1.publication, recorded);
  assert.deepEqual([count(u.dir, 'gh:create'), pushes(u.dir).length, prsOf(u).length], [1, 1, 1], 'no new push or PR');
});


// ------------------------------------------------------------------------------------------------- ASTF-155 end to end on a REAL engine run

const SPEC_155 = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\ntest('fails on assertion', () => { assert.equal(existsSync('src/p.txt'), true); });\n`;
const TAP_155 = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'spec/red.test.mjs'], format: 'tap' };
function rangeFixture() {
  const cat = SP.loadCatalog();
  const keys = Object.entries(cat.catalog.fact_vocabulary).filter(([, d]) => d.type === 'bool').map(([k]) => k);
  const sel = SP.selectControls(cat, { security_policy: 2, surfaces: [], facts: Object.fromEntries(keys.map(k => [k, false])),
    evidence: Object.fromEntries(keys.map(k => [k, 'src/r.txt: static text'])) });
  assert.equal(sel.ok, true);
  const scan = { cmd: 'sh', args: ['-ec', `head=$(git rev-parse HEAD)
git log -p origin/main..$head > .git/scan
git diff $head >> .git/scan
if grep -q '^+SECRET-' .git/scan; then exit 1; fi
echo "$head" >> .git/scans`] };
  return { narrativeExtra: SP.renderSection3a(sel) + '\n\n', config: { securityPolicy: 2, catalogDigest: cat.digest, controlCoverage: [],
    testCommands: { scan, unit: TAP_155 } } };
}

test('ASTF-217: a successful mandatory scan that changes HEAD cannot bind proof to the old history', { skip: SKIP }, (t) => {
  const range = rangeFixture();
  const { scan } = range.config.testCommands;
  scan.args[1] += '\ngit -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "concurrent commit"';
  const fx = fixture(t, { commit: true, narrativeExtra: range.narrativeExtra, config: { ...range.config, testCommands: { scan }, pinnedBase: { remote: 'origin' } } });
  const o = withOrigin(fx, { github: 'acme/widget' });
  o.feature('HEAD', 'feat/T-1-widget');
  const ok = (r) => assert.equal(r.status, 0, r.stdout + r.stderr);
  ok(fx.cli('init', { dag: fx.dagFile }));
  ok(fx.cli('drive'));
  ok(fx.gate('reassess', {}));
  const before = o.sha('HEAD');
  const r = fx.gate('prove', {});
  assert.equal(readFileSync(join(fx.repo, '.git/scans'), 'utf8').trim(), before);
  assert.notEqual(o.sha('HEAD'), before);
  assert.equal(r.out?.code, 'proof_inputs_changed', r.stdout + r.stderr);
  assert.equal(fx.readState().local_proof.candidate_id, null);
});

for (const [label, config, rescan] of [['named base (unpinned)', { base: 'main' }], ['pinned base + repository identity', { pinnedBase: { remote: 'origin' }, repoIdentity: true }],
  ['ASTF-217 automatic rescan', { pinnedBase: { remote: 'origin' }, repoIdentity: true }, true]]) {
  test(`ASTF-155 end to end, ${label}: a real run to SHIP_READY, a fresh drive and publication through a tick crash and a lost PR response`, { skip: SKIP, timeout: 300000 }, async (t) => {
    const range = rescan ? rangeFixture() : {};
    const fx = fixture(t, { commit: true, narrativeExtra: range.narrativeExtra, config: { testCommands: { unit: TAP_155 }, ...config, ...range.config },
      nodes: [{ id: 'r', writes: ['src/r.txt'], redSpecs: [{ file: 'spec/red.test.mjs', name: 'fails on assertion' }] }, { id: 'p', deps: ['r'], writes: ['src/p.txt'] }],
      behaviour: { r: { write: { 'src/r.txt': 'r1' } }, p: { write: { 'src/p.txt': 'p1' } } } });
    mkdirSync(join(fx.repo, 'spec'), { recursive: true }); writeFileSync(join(fx.repo, 'spec', 'red.test.mjs'), SPEC_155);
    const o = withOrigin(fx, { github: 'acme/widget' }); o.feature('HEAD', 'feat/T-1-widget');
    const ok = (r, what) => assert.equal(r.status, 0, `${what}: ${r.stdout}${r.stderr}`);
    const nextOf = (last) => JSON.parse(spawnSync(process.execPath, [join(HERE, 'engine-accepted.mjs'), 'next', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--last', last], { encoding: 'utf8', env: fx.env }).stdout);
    let k = 0;
    const drive = () => { const r = fx.cli('drive'); const f = join(fx.root, `drive-${++k}.json`); writeFileSync(f, r.stdout); return f; };
    ok(fx.cli('init', { dag: fx.dagFile }), 'init');
    let d = drive(); let n = nextOf(d);
    if (n.command?.cmd === 'gate red') ok(fx.gate('red', n.command.input), 'red');
    d = drive();
    if (rescan) ok(fx.gate('reassess', {}), 'reassess');
    ok(fx.gate('review', passReview('rx-1', fx.candidate())), 'review');
    n = nextOf(d); ok(fx.gate('ship-ready', n.command.input), 'ship-ready');
    // A new intermediate blob outside both the original scan and the final reviewed tree needs a real rescan.
    if (rescan) {
      writeFileSync(join(fx.repo, 'src/r.txt'), 'earlier text');
      o.git('add', 'src/r.txt'); o.git('commit', '-q', '-m', 'T-1: earlier text');
      writeFileSync(join(fx.repo, 'src/r.txt'), 'r1');
    }
    o.git('add', '-A'); o.git('commit', '-q', '-m', 'T-1: widget');
    const last = drive();
    assert.equal(nextOf(last).code, 'owner_publish', 'the real accepted view reaches owner_publish after the commit');
    // the world: the fake gh (logs EVERY call on entry) and the bare origin it reads PR heads from
    const W = fx.root, bin = join(W, 'pub-bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'gh'), FAKE_GH(REAL_GIT)); chmodSync(join(bin, 'gh'), 0o755);
    spawnSync('ln', ['-s', o.origin, join(W, 'remote.git')]);
    writeFileSync(join(W, 'world.json'), JSON.stringify({ pub: { lost_create: true } }));
    writeFileSync(join(W, 'gh.json'), JSON.stringify({ prs: [], next: 100, hidden: {} }));
    writeFileSync(join(W, 'effects.jsonl'), '');
    spawnSync(REAL_GIT, ['--git-dir', o.origin, 'config', 'core.logAllRefUpdates', 'always']);
    const env = { ...fx.env, SUP_WORLD: W, PATH: `${bin}:${fx.env.PATH}` };
    // the wave: ONE ticket (a batch of one), published as a pull request, supervised by the real tick on the real engine run
    const manifest = { schema: 'ship-ticket-wave-v1', wave_id: 'W-P', endpoint: 'SHIP_READY', heavy_slots: 1, review_routes: [CODEX_ROUTE], publication: 'pull_request',
      tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch: 'feat/T-1-widget', deps: [], dep_mode: 'merged', resources: [] }] };
    const D = 'sha256:' + '3'.repeat(64);
    const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
      admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env, verifySubscription: () => true,
      agentSpec: () => ({ file: process.execPath, args: ['-e', ''], shell: false }) };
    const so = { manifestPath: join(W, 'W-P.wave.json'), stateDir: join(W, 'journal') };
    const jfile = join(so.stateDir, 'W-P', 'journal.json');
    const J = () => JSON.parse(readFileSync(jfile, 'utf8'));
    const groups = () => { try { return Object.values(J().ops ?? {}).filter((x) => x.pgid); } catch { return []; } };
    // teardown on success, failure or interruption: every publication child group the wave journal launched is killed (its pgid is
    // recorded at launch), so no detached git/gh child outlives the test (registered before the fixture's directory removal)
    t.after(() => { for (const x of groups()) try { process.kill(-x.pgid, 'SIGKILL'); } catch { /* gone */ } });
    const waitOps = async () => { for (const x of groups()) await waitFor(() => (existsSync(x.files.envelope) && !leaderAlive(x.pid)) || !alive(x.pgid), x.op_id); };
    // 1. a REAL tick process (the run is pinned to a Factory copy at init, ASTF-131: that copy supervises) ticks until it is SIGKILLed
    // as soon as the push reached the remote (its detached publication child finishes alone)
    const src = `const sup = await import(${JSON.stringify(fx.moduleUrl('supervisor.mjs'))}); const m = ${JSON.stringify(manifest)};
      const deps = { verifyWave: () => ({ ok: true, digest: ${JSON.stringify(D)} }), readManifest: () => ({ ok: true, manifest: m, digest: ${JSON.stringify(D)}, problems: [] }),
        admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env: process.env, verifySubscription: () => true,
        agentSpec: () => ({ file: process.execPath, args: ['-e', ''], shell: false }) };
      for (;;) { await sup.tick(${JSON.stringify(so)}, deps); await new Promise((r) => setTimeout(r, 100)); }`;
    const proc = spawn(process.execPath, ['--input-type=module', '-e', src], { env, stdio: 'ignore' });
    t.after(() => { try { proc.kill('SIGKILL'); } catch { /* exited */ } });
    const pushed = () => spawnSync(REAL_GIT, ['--git-dir', o.origin, 'rev-parse', '--verify', '--quiet', 'refs/heads/feat/T-1-widget'], { encoding: 'utf8' }).status === 0;
    await waitFor(pushed, 'the push reached the remote');
    const died = new Promise((r) => proc.on('exit', (code, signal) => r(signal)));
    proc.kill('SIGKILL');
    assert.equal(await died, 'SIGKILL', 'the tick process was killed (a real crash after the push)');
    // 2. resume: the pinned supervisor ticks until the publication is recorded (the PR create's response is lost once: lost_create)
    const sup = await fx.runModule('supervisor.mjs');
    let rec = null;
    for (let i = 0; i < 40 && !rec; i++) {
      await waitOps();
      await sup.tick(so, deps);
      await waitOps();
      rec = J().ship_ready?.['T-1']?.publication ?? null;
    }
    assert.ok(rec, `the publication was recorded: ${JSON.stringify(J().blocked)} ${JSON.stringify(Object.values(J().ops).map((x) => [x.op, x.state, x.result?.outcome]))}`);
    assert.deepEqual(J().blocked, {});
    if (config.pinnedBase) assert.equal(J().publish_targets?.['T-1'], undefined, 'a pinned run binds nothing: its base identity is the target');
    else assert.deepEqual(J().publish_targets?.['T-1'], { remote: 'origin', identity: 'github.com/acme/widget', base: 'main', verified: true }, 'an unpinned run: the target bound once in the wave journal');
    const head = o.sha('HEAD');
    assert.equal(spawnSync(REAL_GIT, ['--git-dir', o.origin, 'rev-parse', 'refs/heads/feat/T-1-widget'], { encoding: 'utf8' }).stdout.trim(), head, 'the remote branch is the local SHIP commit');
    assert.equal(o.git('rev-list', '--count', `origin/main..${head}`), rescan ? '2' : '1', 'no duplicate commit above the base');
    if (rescan) {
      assert.deepEqual(readFileSync(join(fx.repo, '.git/scans'), 'utf8').trim().split('\n'), [o.sha('origin/main'), head]);
      assert.match(readFileSync(join(fx.repo, '.git/scan'), 'utf8'), /earlier text/);
      assert.equal(fx.readState().local_proof.inputs.head, head);
      assert.equal(Object.values(J().ops).filter(op => op.op === 'push').length, 1);
      assert.equal(Object.values(J().ops).filter(op => op.op === 'gate.ship-ready').length, 1, 'one automatic reproof');
    }
    const reflog = spawnSync(REAL_GIT, ['--git-dir', o.origin, 'reflog', 'show', '--format=%H', 'refs/heads/feat/T-1-widget'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
    assert.equal(reflog.length, 1, 'the remote ref was updated exactly once (one push landed)');
    const prs = JSON.parse(readFileSync(join(W, 'gh.json'), 'utf8')).prs;
    assert.equal(prs.length, 1, 'exactly one PR');
    assert.equal(prs[0].headRefOid, head);
    assert.equal(rec.pr.number, prs[0].number);
    for (const h of ['## Objective', '## Changes', '## Verification', '## Review', '## Security', '## Limitations']) assert.ok(prs[0].body.includes(h), h);
    assert.ok(prs[0].body.includes('route codex'), 'the real review record\'s second-opinion route');
    assert.ok(/- `unit`: pass/.test(prs[0].body), 'the real local proof');
    // publication: only pr list / pr create; the wave's Owner Merge hand-off (mergeStep) adds READ-ONLY `gh api` GETs (validation)
    const ghCalls = effects(W).filter((e) => e.kind === 'gh:call');
    const calls = ghCalls.map((e) => `${e.argv[0]} ${e.argv[1]}`);
    const readOnlyApi = (e) => e.argv[0] === 'api' && !e.argv.some((a) => /^(-X|--method|-f|-F|--field|--raw-field|--input)/.test(a));
    assert.ok(calls.length > 0 && ghCalls.every((e) => `${e.argv[0]} ${e.argv[1]}` === 'pr list' || `${e.argv[0]} ${e.argv[1]}` === 'pr create' || readOnlyApi(e)), `only pr list, pr create and read-only api calls: ${JSON.stringify(ghCalls.map((e) => e.argv))}`);
    assert.equal(calls.filter((c) => c === 'pr create').length, 1, 'one create attempt');
  });
}

// ------------------------------------------------------------------------------------------------- ASTF-175: a failed read releases the slot

test('ASTF-175: a failed provider read (the rules read fails), alone or BESIDE a CI run still in progress, is the parked re-read wait: with ONE slot, independent T2 is built while T1 still waits; never a hand-off', { skip: SKIP, timeout: 300000 }, async (t) => {
  for (const running of [false, true]) {
    const w = pubWorld(t, { keys: ['T1', 'T2'], slots: 1, pub: { gh_world: { fail: { 'repos/acme/widget/rules/branches/': true }, ...(running ? { runs: [{ id: 900, run_attempt: 1, status: 'in_progress' }] } : {}) } } });
    let t2 = { state: 'waiting_owner', reason: 'owner_stop' };
    const over = { readTicket: (x) => (x.key === 'T1' ? { state: 'ship_ready', reason: 'ship_ready' } : t2) };
    const step = async () => { await waitLive(w.dir); const r = await tick(opts(w.dir), worldDeps(w.dir, over)); await waitLive(w.dir); return r; };
    const ops = (k) => Object.values(journal(w.dir).ops).filter((o) => o.ticket === k).length;
    await step();
    t2 = { state: 'pending', reason: 'resumable' }; // T2 (independent) is ready from now on
    let last = null;
    for (let i = 0; i < 40 && ops('T2') === 0; i++) {
      last = (await step()).out;
      assert.equal(journal(w.dir).ship_ready.T1, undefined, `a failed read is never a hand-off: ${JSON.stringify(journal(w.dir).ship_ready.T1)}`);
    }
    assert.ok(ops('T2') > 0, `T2 took the slot T1's wait released (running: ${running}): ${JSON.stringify(last)}`);
    assert.deepEqual([journal(w.dir).ship_ready.T1, journal(w.dir).ci_recovery?.T1?.code], [undefined, 'provider_read_failed'], JSON.stringify(journal(w.dir).ci_recovery));
    const v = Object.values(journal(w.dir).ops).filter((o) => o.ticket === 'T1' && o.op === 'merge.validate' && o.state === 'recorded').at(-1);
    assert.ok(['rules_unreadable', ...(running ? ['ci_runs_in_progress'] : [])].every((c) => v.result.failures.some((f) => f.code === c)), `the causes were present: ${JSON.stringify(v.result.failures)}`);
  }
});

// ------------------------------------------------------------------------------------------------- ASTF-143: the slot until SHIPPED

/**
 * A publishing Owner Merge wave, one agreed slot: T1 (the engine reports SHIP_READY) is granted the slot and keeps it through its
 * whole publication (commit adoption, push, PR, the read-only validate) until the supervisor records it SHIPPED (journal
 * ship-ready record, awaiting_owner_merge); only then does independent T2 (ready meanwhile) take the slot. `tk`: the tick under test.
 */
async function slotUntilShipped(t, tk) {
  const w = pubWorld(t, { keys: ['T1', 'T2'], slots: 1 });
  let t2 = { state: 'waiting_owner', reason: 'owner_stop' };
  const over = { readTicket: (x) => (x.key === 'T1' ? { state: 'ship_ready', reason: 'ship_ready' } : t2) };
  const step = async () => { await waitLive(w.dir); const r = await tk(opts(w.dir), worldDeps(w.dir, over)); await waitLive(w.dir); return r; };
  const ops = (k) => Object.values(journal(w.dir).ops).filter((o) => o.ticket === k).length;
  const r1 = await step();
  assert.deepEqual(r1.out.slots.held_by, ['T1'], `SHIP_READY in a publishing wave: T1 is granted the slot to publish: ${JSON.stringify(r1.out)}`);
  t2 = { state: 'pending', reason: 'resumable' }; // T2 (independent) is ready from now on
  let shipped = false;
  for (let i = 0; i < 40 && !shipped; i++) {
    const r = await step();
    const rec = journal(w.dir).ship_ready.T1;
    if (rec) {
      shipped = true;
      // this world's fake gh cannot show green CI, so the hand-off is recorded without SHIPPED (merge-ops.test.mjs covers SHIPPED)
      assert.deepEqual([rec.merge, rec.shipped], ['awaiting_owner_merge', false], `the Owner Merge hand-off record: ${JSON.stringify(rec.validation)}`);
      assert.ok(!(rec.validation?.failures ?? []).some((f) => /_unreadable$/.test(f.code)) && rec.validation.failures.some((f) => ['ci_not_green', 'required_check_missing'].includes(f.code)), `the PR was read; no CI is the cause: ${JSON.stringify(rec.validation)}`);
      assert.ok(ops('T2') > 0, `the slot released by the record goes to ready T2 in the same tick: ${JSON.stringify(r.out)}`);
    } else {
      assert.deepEqual([r.out.slots.held_by, r.out.held?.T2, ops('T2')], [['T1'], 'held_slot', 0], `T1 publishes inside its slot; T2 waits: ${JSON.stringify(r.out)}`);
    }
  }
  assert.ok(shipped, 'T1 reached SHIPPED');
  for (let i = 0; i < 2 && ops('T2') === 0; i++) await step(); // released at SHIPPED: T2 takes it in the same or the next tick
  assert.ok(ops('T2') > 0, 'T2 started once T1 was SHIPPED');
  assert.deepEqual(journal(w.dir).slots.map((e) => e.id), ['T2'], 'post-SHIPPED work (the owner\'s merge) holds no slot');
}
test('ASTF-143: a publishing wave keeps the slot from SHIP_READY through publication until the Owner Merge record (SHIPPED), then releases it', { skip: SKIP, timeout: 300000 }, (t) => slotUntilShipped(t, tick));

// ------------------------------------------------------------------------------------------------- ASTF-152: a single task is a batch of one

const runUnified = (w, over = {}) => runSupervisor(opts(w.dir), { ...worldDeps(w.dir), runPaceMs: 150, ...over });
/** The per-task record shape, key-independent: the ops the journal holds for the ticket, its recorded delivery and its PR body's sections. */
const taskShape = (w, key) => {
  const J = journal(w.dir), rec = J.ship_ready[key];
  const pr = ghState(w.dir).prs.find((p) => p.headRefName === `feat/${key}`);
  return { ops: Object.values(J.ops).filter((o) => o.ticket === key).map((o) => `${o.op}:${o.state}:${o.result?.outcome ?? '-'}`).sort(),
    blocked: J.blocked[key] ?? null, merge: [rec?.merge, rec?.shipped], publication: Object.keys(rec?.publication ?? {}).sort(), pr: Object.keys(rec?.publication?.pr ?? {}).sort(),
    sections: (pr?.body.match(/^## .+$/gm) ?? []), one_pr: ghState(w.dir).prs.filter((p) => p.headRefName === `feat/${key}`).length };
};

test('ASTF-152: `run` is the one entry: a batch of one reaches its hand-off with one push and one PR, a repeated run (a restart) adds no stage, and the run is marked as supervised', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = pubWorld(t);
  const r = await runUnified(w);
  assert.equal(r.out.outcome, 'settled', JSON.stringify(r.out));
  assert.ok(['shipped', 'owner'].includes(r.out.tickets.T1), JSON.stringify(r.out));
  const J1 = journal(w.dir);
  assert.ok(J1.ship_ready.T1.publication.pr, 'the publication is recorded in the wave journal');
  const before = [Object.keys(J1.ops).length, pushes(w.dir).length, count(w.dir, 'gh:create')];
  assert.deepEqual(before.slice(1), [1, 1], 'one push, one PR');
  const again = await runUnified(w); // a restart of the same entry
  assert.equal(again.out.outcome, 'settled');
  assert.deepEqual([Object.keys(journal(w.dir).ops).length, pushes(w.dir).length, count(w.dir, 'gh:create')], before, 'no stage, push or PR is repeated');
  const marker = JSON.parse(readFileSync(join(w.dir, 'runs', 'T1.supervised.json'), 'utf8'));
  assert.deepEqual([marker.wave_id, marker.ticket, marker.run_id, marker.journal], [WAVE_ID, 'T1', 'run-T1', journalFile(w.dir)], 'the engine refuses hand-run commands of this run, naming this wave');
});

test('ASTF-152: one task and the same task inside a batch of three leave identical per-task records, and each task has its own PR', { skip: SKIP, timeout: 300000 }, async (t) => {
  const one = pubWorld(t, { keys: ['T1'] });
  const three = pubWorld(t, { keys: ['T1', 'T2', 'T3'], slots: 1 }); // one slot: the fake gh's PR store is not safe for three concurrent creates
  assert.equal((await runUnified(one)).out.outcome, 'settled');
  assert.equal((await runUnified(three)).out.outcome, 'settled');
  const solo = taskShape(one, 'T1');
  assert.equal(solo.one_pr, 1);
  assert.ok(solo.sections.length >= 6 && solo.ops.length > 0, JSON.stringify(solo));
  for (const k of ['T1', 'T2', 'T3']) assert.deepEqual(taskShape(three, k), solo, `${k} in a batch of three has the records of the task alone`);
  assert.equal(ghState(three.dir).prs.length, 3, 'one PR per task');
});

test('ASTF-152/153: `run` never hangs on a work tree that is not the reviewed candidate: it ends `stalled` with the cause named, then publishes once the tree is X (the Engine makes the commit)', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = pubWorld(t, { commit: false });
  writeFileSync(join(w.wt, 'src', 'stray.txt'), 'unreviewed\n');
  const r = await runUnified(w);
  assert.equal(r.out.outcome, 'stalled', JSON.stringify(r.out));
  assert.match(r.out.tickets.T1, /^parked:/, JSON.stringify(r.out));
  assert.ok(r.out.reasons.T1, 'the actual blocker is reported');
  assert.deepEqual([pushes(w.dir).length, count(w.dir, 'gh:create')], [0, 0], 'nothing was published without the commit');
  rmSync(join(w.wt, 'src', 'stray.txt'));
  const again = await runUnified(w);
  assert.equal(again.out.outcome, 'settled', JSON.stringify(again.out));
  assert.deepEqual([pushes(w.dir).length, count(w.dir, 'gh:create')], [1, 1]);
});

test('ASTF-152: a lost PR response that no probe can see ends `run` as `stalled` naming the ambiguous op: never replayed, never reported as progress', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = pubWorld(t, { pub: { lost_create: true, hide: 100000 } });
  const r = await runUnified(w);
  assert.equal(r.out.outcome, 'stalled', JSON.stringify(r.out));
  assert.equal(r.out.tickets.T1, 'ambiguous');
  assert.ok(r.out.reasons.T1.ambiguous.some((o) => /:pr:/.test(o.op)), JSON.stringify(r.out.reasons));
  assert.equal(count(w.dir, 'gh:create'), 1, 'the create is never replayed');
});

test('ASTF-152: one journal manages a run: a second journal (another state directory) over the same run parks and acts on nothing', { skip: SKIP, timeout: 300000 }, async (t) => {
  const w = pubWorld(t);
  assert.equal((await runUnified(w)).out.outcome, 'settled');
  const before = [pushes(w.dir).length, count(w.dir, 'gh:create')];
  const other = await tick({ manifestPath: join(w.dir, 'manifest.json'), stateDir: join(w.dir, 'other-journal') }, worldDeps(w.dir));
  assert.ok(other.out.outcome === 'ticked', JSON.stringify(other.out));
  assert.deepEqual([pushes(w.dir).length, count(w.dir, 'gh:create')], before, 'the second journal publishes nothing');
  // while the first journal still manages the run (a fresh world: the first has not recorded the ticket yet)
  const v = pubWorld(t);
  await tick(opts(v.dir), worldDeps(v.dir)); // journal A takes the run and launches
  const second = await tick({ manifestPath: join(v.dir, 'manifest.json'), stateDir: join(v.dir, 'other-journal') }, worldDeps(v.dir));
  assert.equal(second.out.tickets.T1?.parked, 'run_supervised_elsewhere', JSON.stringify(second.out));
  assert.equal(Object.keys(JSON.parse(readFileSync(join(v.dir, 'other-journal', WAVE_ID, 'journal.json'), 'utf8')).ops).length, 0, 'the second journal launched nothing');
});

test('ASTF-152: a Block raised by a predecessor candidate\'s commit check is that candidate\'s: cleared for a successor once nothing was pushed, kept after a push', () => {
  const J = (ops) => ({ doc: { blocked: { T1: { code: 'publish_candidate_mismatch', op_id: 'op1' } }, ops } });
  const commit = (gen) => ({ op1: { op: 'commit', gen, ticket: 'T1' } });
  assert.equal(clearPredecessorBlock(J(commit('c' + 'a'.repeat(64))), 'T1', { ship_ready: { candidate_id: 'b'.repeat(64) } }), true, 'a different candidate: the predecessor\'s Block');
  assert.equal(clearPredecessorBlock(J(commit('c' + 'a'.repeat(64))), 'T1', { ship_ready: { candidate_id: 'a'.repeat(64) } }), false, 'the same candidate keeps its Block');
  assert.equal(clearPredecessorBlock(J({ ...commit('c' + 'a'.repeat(64)), op2: { op: 'push', ticket: 'T1' } }), 'T1', { ship_ready: { candidate_id: 'b'.repeat(64) } }), false, 'after a push the successor is the recovery route\'s');
  assert.equal(clearPredecessorBlock(J(commit('c' + 'a'.repeat(64))), 'T1', { run_id: 'run-other', ship_ready: { candidate_id: 'b'.repeat(64) } }, 'run-T1'), false, 'another run\'s accepted candidate is not this ticket\'s successor');
  assert.equal(clearPredecessorBlock(J(commit('c' + 'a'.repeat(64))), 'T1', { run_id: 'run-T1', ship_ready: { candidate_id: 'b'.repeat(64) } }, 'run-T1'), true, 'this run\'s successor candidate');
  const other = J({ op1: { op: 'review', gen: 'x', ticket: 'T1' } });
  assert.equal(clearPredecessorBlock(other, 'T1', { ship_ready: { candidate_id: 'b'.repeat(64) } }), false, 'only a commit-check Block');
});

// The retired paths: a single task is published and recorded by no code outside the supervisor's journal
test('ASTF-152: nothing publishes, merges or records SHIPPED outside the supervisor journal (static pin)', () => {
  const sources = readdirSync(HERE).filter((f) => f.endsWith('.mjs') && !/\.(test|test-helper)\.mjs$/.test(f) && !f.includes('.mutant-'));
  const hits = [];
  for (const f of sources) {
    const src = readFileSync(join(HERE, f), 'utf8');
    if (/publishTicket|claimPublication|publicationOwner|publication\.[A-Za-z$\{\}]*\.owner/.test(src)) hits.push(`${f}: a parallel single-ticket publication path`);
    if (f !== 'publish-ops.mjs' && /\['push',\s*['"]--porcelain['"]|pr',\s*'create'/.test(src)) hits.push(`${f}: runs git push / gh pr create`);
  }
  assert.deepEqual(hits, []);
});

// Source mutants of the supervisor's SHIPPED wiring: each must die on an assertion of the scenario above.
const PUB_MUTANTS = [
  ['publishing-flag-ignored', "publishing: ctx.publication === 'pull_request' });", 'publishing: false });'],
  ['no-refill-after-shipped', "      // a slot released by SHIPPED in the publication pass goes to a ticket ready at tick start in this same tick\n      await admitRounds();\n", ''],
];
for (const [name, from, to] of PUB_MUTANTS) {
  mutationTest(`supervisor slot mutant ${name} is killed by an assertion`, { skip: SKIP, timeout: 300000 }, async (t) => {
    const src = readFileSync(join(HERE, 'supervisor.mjs'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(src.split(from).length - 1, 1, `mutation site for ${name} must match exactly once`);
    const file = join(HERE, `supervisor.mutant-${name}.${process.pid}.mjs`);
    writeFileSync(file, src.replace(from, to));
    t.after(() => rmSync(file, { force: true }));
    const mutant = await import(pathToFileURL(file).href);
    await assert.rejects(slotUntilShipped(t, mutant.tick), (e) => e instanceof assert.AssertionError, `mutant ${name} survived`);
  });
}

// ------------------------------------------------------------------------------------------------- ASTF-156: the follow-up of a CI correction

const PUBLISH_OPS = join(HERE, 'publish-ops.mjs');
/** Run the publication child `op` of a follow-up candidate as the supervisor launches it (its own process, the world's git and gh). */
function followUp(w, spec, n) {
  const dir = join(w.dir, `follow-${n}`);
  mkdirSync(dir, { recursive: true });
  const body = join(dir, 'body.md');
  writeFileSync(body, spec.body);
  const file = join(dir, 'spec.json');
  const { body: _b, ...rest } = spec;
  writeFileSync(file, JSON.stringify({ op: 'pr', worktree: w.wt, ticket: 'T1', remote: 'origin', identity: IDENTITY, owner: 'acme', repo: 'widget', branch: 'feat/T1', base: 'main',
    candidate: w.X, title: 'T1: Widget: add a', body_sha256: bodyDigest(spec.body), act_file: join(dir, 'act'), created_file: join(dir, 'created'), body_file: body, ...rest }));
  const r = spawnSync(process.execPath, [PUBLISH_OPS, 'run', '--spec', file], { encoding: 'utf8', env: { ...process.env, SUP_WORLD: w.dir, PATH: `${join(w.dir, 'bin')}:${process.env.PATH}` } });
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
}
const setPub = (w, pub) => { const x = JSON.parse(readFileSync(join(w.dir, 'world.json'), 'utf8')); writeFileSync(join(w.dir, 'world.json'), JSON.stringify({ ...x, pub })); };
const editPr = (w, patch) => { const st = ghState(w.dir); Object.assign(st.prs[0], patch); writeFileSync(join(w.dir, 'gh.json'), JSON.stringify(st)); };

test('ASTF-156: the PR of a follow-up candidate is the ticket\'s recorded PR: adopted on the fast-forwarded head with its body updated to the new evidence; never a second PR; a body edited by someone else, a closed PR or a lagging head are never written over', { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { track_head: true } });
  const J = await settleAll(w.dir);
  const pr = Object.values(J.ops).find((o) => o.op === 'pr' && o.spec_kind === 'publish' && !o.probe_of);
  const first = pr.result.body_sha256;
  assert.equal(typeof first, 'string', 'the recorded evidence body of the PR');
  // the corrected candidate's follow-up commit, pushed fast-forward onto the published head (the commit and push children: ASTF-135's parent rule)
  writeFileSync(join(w.wt, 'src', 'T1.txt'), 'the corrected candidate of T1\n');
  sh(w.wt, 'commit', '-q', '-am', 'T1: CI correction');
  const c2 = sh(w.wt, 'rev-parse', 'HEAD');
  sh(w.wt, 'push', '-q', w.bare, `${c2}:refs/heads/feat/T1`);
  const B2 = 'evidence of the corrected candidate\n';
  const r = followUp(w, { oid: c2, body: B2, prior_number: 100, prior_body_sha256: first }, 1);
  assert.deepEqual([r.outcome, r.facts?.number, r.facts?.body_sha256], ['done', 100, bodyDigest(B2)], JSON.stringify(r));
  assert.deepEqual(ghState(w.dir).prs.map((p) => [p.number, p.state, p.headRefOid, p.body]), [[100, 'OPEN', c2, B2]], 'one PR, on the new head, with the new body');
  assert.deepEqual([count(w.dir, 'gh:create'), count(w.dir, 'gh:edit')], [1, 1], 'never a second PR');
  // a re-run (an interrupted record) adopts it: nothing is edited again
  assert.equal(followUp(w, { oid: c2, body: B2, prior_number: 100, prior_body_sha256: first }, 2).outcome, 'adopted');
  assert.equal(count(w.dir, 'gh:edit'), 1);
  // somebody edited the body since: ASTF-155's verified body is never overwritten
  editPr(w, { body: 'the owner\'s notes' });
  const mine = followUp(w, { oid: c2, body: 'B3\n', prior_number: 100, prior_body_sha256: bodyDigest(B2) }, 3);
  assert.deepEqual([mine.outcome, mine.code, count(w.dir, 'gh:edit')], ['refused', 'pr_body_mismatch', 1]);
  // GitHub has not moved the PR head yet: a wait, not a conflict
  setPub(w, {});
  editPr(w, { body: B2, headRefOid: w.commit });
  const lag = followUp(w, { oid: c2, body: 'B3\n', prior_number: 100, prior_body_sha256: bodyDigest(B2) }, 4);
  assert.deepEqual([lag.outcome, lag.code, existsSync(join(w.dir, 'follow-4', 'act'))], ['waiting', 'pr_head_pending', false]);
  // the recorded PR was closed: refused, and no second PR is ever opened
  editPr(w, { state: 'CLOSED', headRefOid: c2 });
  const closed = followUp(w, { oid: c2, body: 'B3\n', prior_number: 100, prior_body_sha256: bodyDigest(B2) }, 5);
  assert.deepEqual([closed.outcome, closed.code, count(w.dir, 'gh:create')], ['refused', 'pr_prior_not_open', 1]);
  // a recorded PR whose body digest was not recorded (an older record): never edited, and never a create either
  assert.deepEqual(['refused', 'pr_prior_not_open'], (({ outcome, code }) => [outcome, code])(followUp(w, { oid: c2, body: 'B3\n', prior_number: 100, prior_body_sha256: null }, 6)));
  editPr(w, { state: 'OPEN' });
  const blind = followUp(w, { oid: c2, body: 'B3\n', prior_number: 100, prior_body_sha256: null }, 7);
  assert.deepEqual([blind.outcome, blind.code, count(w.dir, 'gh:edit'), count(w.dir, 'gh:create')], ['refused', 'pr_body_mismatch', 1, 1]);
});

for (const drop of [true, 'always']) test(`ASTF-156: the supervisor republishes a corrected candidate as ONE follow-up commit on the published head, pushed fast-forward to the SAME PR; a body edit that did not land is proven so and made again once (${drop === true ? 'it then lands' : 'a host that keeps refusing it is never rewritten again'})`, { skip: SKIP }, async (t) => {
  const w = pubWorld(t, { pub: { track_head: true, drop_edit: drop } });
  await settleAll(w.dir);
  // this fake gh serves no CI reads: the hand-off record stands in for the red head routed to recovery (merge-ops.test.mjs): it is removed
  const Jd = journal(w.dir); delete Jd.ship_ready.T1; writeFileSync(journalFile(w.dir), JSON.stringify(Jd));
  writeFileSync(join(w.wt, 'src', 'T1.txt'), 'the corrected candidate of T1\n');
  const X2 = baseCandidate(w.wt, { config: { pinnedBase: { remote: 'origin' }, base: 'main' }, base: readState(w.dir, 'T1').base }, ['.specs/plans/T1.md', 'session-log.md']).candidate_id;
  const S = readState(w.dir, 'T1');
  writeState(w.dir, 'T1', { ...S, seq: S.seq + 2, events: [...S.events, { seq: S.seq + 2, type: 'GATE', gate: 'ship-ready', ok: true, code: 'ship_ready' }],
    review_chain: [...S.review_chain, { review_execution: 'rx-dev-ci-1', kind: 'original', outcome: 'PASS', candidate_id: X2, second_opinion_route: 'codex', second_opinion_outcome: 'PASS' }],
    freeze: { ...S.freeze, candidate: X2 }, local_proof: { candidate_id: X2, commands: [{ name: 'unit', result: 'pass', exit_code: 0 }] }, ship_ready: { ...S.ship_ready, candidate_id: X2, seq: S.seq + 2 } });
  // an op that stays ambiguous is probed on every tick, so that world never reads as settled: its ticks run out instead
  const J = await settleAll(w.dir).catch((e) => { if (drop !== 'always' || e.message !== 'world did not settle') throw e; return journal(w.dir); });
  const head = sh(w.wt, 'rev-parse', 'HEAD');
  assert.deepEqual(sh(w.wt, 'rev-list', '--parents', '-n', '1', head).split(' ').slice(1), [w.commit], 'one follow-up commit, parented on the published head');
  assert.equal(remoteRef(w.bare, 'refs/heads/feat/T1'), head, 'fast-forwarded');
  assert.ok(pushes(w.dir).every((p) => !p.argv.some((a) => /^(-f|--force.*|\+.*)$/.test(a))));
  assert.deepEqual(ghState(w.dir).prs.map((p) => [p.number, p.headRefOid]), [[100, head]], 'the SAME PR');
  assert.deepEqual([count(w.dir, 'gh:edit'), J.blocked], [2, {}], 'the lost edit was made again, once');
  if (drop === 'always') return assert.ok(Object.values(J.ops).some((o) => /\.r1$/.test(o.op_id) && o.state === 'ambiguous' && o.probes > 0), 'the second attempt stays ambiguous: reported, never a third write');
  assert.equal(count(w.dir, 'gh:create'), 1);
  assert.equal(J.ship_ready.T1.publication.pr.number, 100);
});
