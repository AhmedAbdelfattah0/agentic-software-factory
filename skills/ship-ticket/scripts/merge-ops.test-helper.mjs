/**
 * Fake GitHub of merge-ops.test.mjs (PR-6b). Fake providers only: no network. ONE implementation serves both the in-process
 * runner (`fakeGh(worldFile)`, injected as io.gh) and the `gh` executable put first on PATH for the real detached children
 * (`installFakeGh(dir)`), so the two can never disagree. The world is a JSON file (mutated by a merge) and every call is
 * appended to `<world>.calls.jsonl`.
 *
 * World: { repo, pr, compare_merge_base, repo_settings, check_runs, runs, jobs: { '<run>-<attempt>': [...] }, annotations,
 *          merged_sha (the merge commit a merge produces; default MERGED), environments, rules, deployments: [{ id, sha, environment }] (newest first), deployment_statuses: { <id>: [{ state }] } (newest first),
 *          compare_status: { '<a>...<b>': 'ahead' | 'identical' | 'behind' | 'diverged' }, trees: { <sha>: [{ path, type, sha }] }, blobs: { <sha>: text },
 *          fail: { <path prefix>: true (HTTP 500) | 403 | 404 | 429 | '403-rate' (a secondary rate limit) (the real `gh api` stderr) | 'timeout' },
 *          raw: { <path prefix>: body } (that body verbatim, as a 200),
 *          kill_at_branch_read: n (SIGKILLs the merge child at its n-th `branches/` read, executable only; records killed_at_branch_read and,
 *          with claims_dir: <dir>, the claims held at that moment as claims_at_kill),
 *          branch_seq: [sha, ...] (the tip of the 1st, 2nd, ... `branches/` read), shared_base: <file> (one base tip shared by
 *          several worlds: read on every call, advanced by an applied merge),
 *          rerun_world: a partial world applied by `POST actions/runs/<id>/rerun` (ASTF-156; `rerun: 'refuse'` answers 403, `'kill'` kills the child after the effect), logs: { <job id>: text },
 *          merge: 'apply' | 'lost' (applies, exit 1, then the next pulls read fails once) | 'queue' (exit 0, nothing merged) |
 *                 'refuse_moved' (exit 1, nothing merged; the PR head has moved) | 'kill_parent' (SIGKILLs the merge child) }
 */
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, chmodSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ORIGIN = 'https://api.github.com';
export const REPO = 'example-owner/example-repo';
export const HEAD = 'a'.repeat(40), BASE = 'b'.repeat(40), MB = 'c'.repeat(40), MERGED = 'd'.repeat(40), X = 'cafe'.repeat(16); // a real candidate id shape (64 hex): the merge child's act-time check validates it (B59)

const ok = (v) => ({ status: 0, stdout: JSON.stringify(v), stderr: '' });
const fail = (code = 1, stderr = 'HTTP 500') => ({ status: code, stdout: '', stderr });

/** A ruleset rule that makes GitHub refuse a merge whose head is not up to date with the base (strict required checks). Branch
 *  Protection is OPTIONAL (owner 2026-11-29): the green world carries it only so its required check name and its provider refusal
 *  (`base_moves_at_merge`) are exercised; worlds without it merge too. */
export const STRICT_RULE = Object.freeze({ type: 'required_status_checks', ruleset_id: 1, parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'test' }] } });
/** A green world: one successful Actions check on the head, no environments, the strict rule, one workflow without an environment. */
export function greenWorld(over = {}) {
  const job = { id: 501, name: 'test', run_id: 900, run_attempt: 1, head_sha: HEAD, status: 'completed', conclusion: 'success', started_at: '2026-11-28T10:00:00Z',
    completed_at: '2026-11-28T10:01:00Z', runner_name: 'GitHub Actions 1', check_run_url: `${ORIGIN}/repos/${REPO}/check-runs/501`, steps: [{ name: 'run', status: 'completed', conclusion: 'success', number: 1 }] };
  const check = { id: 501, name: 'test', head_sha: HEAD, status: 'completed', conclusion: 'success', started_at: job.started_at, completed_at: job.completed_at,
    url: `${ORIGIN}/repos/${REPO}/check-runs/501`, app: { slug: 'github-actions' }, output: { annotations_count: 0 } };
  return {
    repo: REPO,
    pr: { number: 7, state: 'open', merged: false, draft: false, mergeable: true, mergeable_state: 'clean', merge_commit_sha: null, head: { sha: HEAD, ref: 'feat/T1' }, base: { ref: 'main', sha: BASE, repo: { full_name: REPO } } },
    compare_merge_base: MB, repo_settings: { allow_merge_commit: true, allow_squash_merge: true },
    check_runs: [check], runs: [{ id: 900, run_attempt: 1, status: 'completed' }], branch: { name: 'main', protected: false, commit: { sha: BASE } }, status: { state: 'success', statuses: [] }, jobs: { '900-1': [job] }, annotations: {},
    environments: [], rules: [{ type: 'pull_request' }, STRICT_RULE],
    // the project has deployed `production` before (an older, superseded revision): the environment is one it really deploys to
    deployments: [{ id: 1, sha: '9'.repeat(40), environment: 'production', ref: 'main' }], deployment_statuses: { 1: [{ state: 'inactive' }] },
    trees: { [BASE]: [{ path: '.github/workflows/ci.yml', type: 'blob', sha: 'w1' }], [HEAD]: [{ path: '.github/workflows/ci.yml', type: 'blob', sha: 'w1' }] },
    blobs: { w1: 'name: ci\non:\n  pull_request:\n  push:\n    branches: [main]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n' },
    fail: {}, merge: 'apply', ...over };
}

/** The green engine state of candidate X (pinned base, exact-head review with a second-opinion PASS, proof, ship-ready). */
export const greenState = (over = {}) => ({ seq: 9, events: [], phase: 'published', durable: true, pinned_exclusions: ['.specs'], risk_labels: [],
  review_chain: [{ review_execution: 'rx-1', kind: 'original', outcome: 'PASS', candidate_id: X, second_opinion_route: 'codex', second_opinion_outcome: 'PASS' }],
  freeze: { candidate: X }, local_proof: { candidate_id: X, commands: [{ name: 'test', result: 'pass', exit_code: 0 }] },
  ship_ready: { candidate_id: X, base: { remote: 'origin', identity: 'i', ref: 'main', sha: BASE, merge_base: MB } },
  config: { provider: 'claude', modelMap: { strong: 'claude-strong-x' } }, ...over });

/** The fake `gh`: (args) -> { status, stdout, stderr }. Reads and mutates the world file; logs every call. */
export function fakeGh(worldFile) {
  return (args) => {
    const W = JSON.parse(readFileSync(worldFile, 'utf8'));
    appendFileSync(`${worldFile}.calls.jsonl`, JSON.stringify(args) + '\n');
    const save = () => writeFileSync(worldFile, JSON.stringify(W));
    if (W.shared_base && existsSync(W.shared_base)) { const tip = readFileSync(W.shared_base, 'utf8').trim(); W.branch.commit.sha = tip; W.pr.base.sha = tip; }
    if (args[0] === 'pr' && args[1] === 'merge') {
      const head = args[args.indexOf('--match-head-commit') + 1];
      if (W.merge === 'kill_parent') { if (process.env.FAKE_GH_EXEC === '1') process.kill(process.ppid, 'SIGKILL'); return fail(); } // only as the executable
      if (W.merge === 'queue') return ok({});
      if (W.merge === 'timeout') return { status: null, stdout: '', stderr: '', timedOut: true, signal: 'SIGKILL' }; // no effect seen yet
      if (W.merge === 'refuse_unlisted') return fail(1, 'HTTP 502: Bad Gateway');
      if (W.merge === 'refuse_static') return fail(1, 'GraphQL: Pull Request is not mergeable (mergePullRequest)');
      // the base advances between the child's last read and the merge call; a strict base makes the provider refuse (no effect)
      if (W.merge === 'base_moves_at_merge') {
        W.branch.commit.sha = 'e'.repeat(40); W.pr.base.sha = 'e'.repeat(40);
        const strict = (W.rules ?? []).some((r) => r?.type === 'required_status_checks' && r.parameters?.strict_required_status_checks_policy === true);
        save();
        if (strict) return fail(1, 'Head branch is not up to date with the base branch');
      }
      // a listed refusal text while the merge DID apply on the same head (refusal text is never trusted over a read)
      if (W.merge === 'apply_then_refuse') { W.pr.merged = true; W.pr.state = 'closed'; W.pr.merge_commit_sha = W.merged_sha ?? MERGED; save(); return fail(1, 'Base branch was modified'); }
      // a listed refusal text while the PR was closed unmerged: not benign (moved)
      if (W.merge === 'close_then_refuse') { W.pr.state = 'closed'; save(); return fail(1, 'Base branch was modified'); }
      if (W.merge === 'refuse_moved' || head !== W.pr.head.sha) { W.pr.head.sha = 'e'.repeat(40); save(); return fail(1, 'Head branch was modified'); }
      W.pr.merged = true; W.pr.state = 'closed'; W.pr.merge_commit_sha = W.merged_sha ?? MERGED;
      if (W.shared_base) writeFileSync(W.shared_base, 'e'.repeat(40)); // the merge advanced the shared base branch
      if (W.merge === 'lost') { W.lose_next_pull = true; save(); return fail(1, 'timeout'); }
      save();
      return { status: 0, stdout: '', stderr: '' };
    }
    // ASTF-175: the diagnosis reads (merge-ops diagnoseGh): `gh_auth: 'fail' | 'timeout'`; `rate_limit: 'down' | 'timeout' | 'exhausted' | <HTTP code>`
    if (args[0] === 'auth' && args[1] === 'status') return W.gh_auth === 'fail' ? fail(1, 'You are not logged into any GitHub hosts. To log in, run: gh auth login')
      : W.gh_auth === 'timeout' ? { status: null, stdout: '', stderr: '', timedOut: true, signal: 'SIGKILL' } : { status: 0, stdout: '', stderr: 'github.com: Logged in' };
    if (args[0] !== 'api') return fail(2, 'fake gh: unsupported');
    const path = args.at(-1), pages = args.includes('--slurp');
    if (path === 'rate_limit') {
      if (W.rate_limit === 'timeout') return { status: null, stdout: '', stderr: '', timedOut: true, signal: 'SIGKILL' };
      if (W.rate_limit === 'down') return fail(1, 'dial tcp: lookup api.github.com: no such host');
      if (Number.isInteger(W.rate_limit)) return fail(1, `gh: ${W.rate_limit === 429 ? 'API rate limit exceeded' : 'error'} (HTTP ${W.rate_limit})`);
      const core = { limit: 5000, remaining: W.rate_limit === 'exhausted' ? 0 : 4999, reset: 1 };
      return ok({ resources: { core }, rate: core });
    }
    { const raw = Object.entries(W.raw ?? {}).find(([p]) => path.startsWith(p)); if (raw) return ok(raw[1]); } // a verbatim (possibly malformed) 200 body
    const f = Object.entries(W.fail ?? {}).find(([p]) => path.startsWith(p))?.[1];
    if (f === 'timeout') return { status: null, stdout: '', stderr: '', timedOut: true, signal: 'SIGKILL' };
    if (f === 403) return fail(1, 'gh: Resource not accessible by integration (HTTP 403)'); // see also 403-upgrade/-abuse/-saml/-rate
    if (f === 404) return fail(1, 'gh: Not Found (HTTP 404)');
    if (f === 429) return fail(1, 'gh: API rate limit exceeded for installation (HTTP 429)');
    if (f === '403-rate') return fail(1, 'gh: You have exceeded a secondary rate limit (HTTP 403)');
    if (f === '403-upgrade') return fail(1, 'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)');
    if (f === '403-abuse') return fail(1, 'gh: You have triggered an abuse detection mechanism. (HTTP 403)');
    if (f === '403-saml') return fail(1, 'gh: Resource protected by organization SAML enforcement. (HTTP 403)');
    if (f) return fail();
    const R = `repos/${W.repo}`;
    let m;
    const page = (list, key) => (pages ? [{ total_count: list.length, [key]: list }] : { total_count: list.length, [key]: list });
    if (path === `${R}/pulls/${W.pr.number}`) {
      if (W.lose_next_pull) { W.lose_next_pull = false; save(); return fail(); }
      return ok(W.pr);
    }
    // ASTF-158: the project's GitHub deployments (newest first), each one's statuses (newest first) and `compare` between revisions
    if (path.startsWith(`${R}/deployments?`)) { const e = /[?&]environment=([^&]+)/.exec(path)?.[1], rf = /[?&]ref=([^&]+)/.exec(path)?.[1]; return ok((W.deployments ?? []).filter((d) => (!e || d.environment === decodeURIComponent(e)) && (!rf || d.ref === undefined || d.ref === decodeURIComponent(rf)))); }
    m = /\/deployments\/(\d+)\/statuses/.exec(path);
    if (m) return ok(W.deployment_statuses?.[m[1]] ?? []);
    if (path.startsWith(`${R}/compare/`)) return ok({ merge_base_commit: { sha: W.compare_merge_base }, status: W.compare_status?.[path.slice(`${R}/compare/`.length)] ?? 'diverged' });
    // ASTF-158: a workflow_dispatch (POST) starts a run of the world's `dispatch_runs`; the runs are listed, one read by id, a commit's tree is fixed
    if (args.includes('-X') && args[args.indexOf('-X') + 1] === 'POST') {
      // ASTF-156: a re-request of a red run; `rerun_world` (a partial world) is what GitHub shows once the run ran again
      const rr = /\/actions\/runs\/(\d+)\/rerun$/.exec(path)?.[1];
      if (rr) {
        W.reruns = [...(W.reruns ?? []), Number(rr)];
        if (W.rerun === 'refuse') { save(); return fail(1, 'gh: This workflow run cannot be rerun (HTTP 403)'); }
        if (W.rerun_world) { Object.assign(W, W.rerun_world); delete W.rerun_world; }
        save();
        if (W.rerun === 'kill' && process.env.FAKE_GH_EXEC === '1') process.kill(process.ppid, 'SIGKILL'); // the effect landed, the child died: no result
        return { status: 0, stdout: '', stderr: '' };
      }
      const wf = /\/actions\/workflows\/([^/]+)\/dispatches$/.exec(path)?.[1];
      if (!wf) return fail(2, 'fake gh: unsupported POST');
      const mode = W.dispatch ?? 'ok', ref = args[args.indexOf('-f') + 1]?.replace(/^ref=/, '');
      if (mode === 'reject') return fail(1, 'gh: Workflow does not have workflow_dispatch trigger (HTTP 422)');
      if (mode === 'rate') return fail(1, 'gh: API rate limit exceeded (HTTP 429)');
      if (mode === 'down') return fail(1, 'gh: Bad Gateway (HTTP 502)');
      W.dispatches = [...(W.dispatches ?? []), { workflow: decodeURIComponent(wf), ref }];
      const concl = W.dispatch_conclusions?.length ? W.dispatch_conclusions.shift() : (W.dispatch_conclusion ?? 'success'); // a queue lets a first run end cancelled and the next succeed
      if (mode !== 'ghost') W.dispatch_runs = [{ id: 900 + W.dispatches.length, head_sha: W.dispatch_head ?? MERGED, head_branch: ref, created_at: new Date().toISOString(), status: W.dispatch_status ?? 'completed', conclusion: concl }, ...(W.dispatch_runs ?? [])];
      if (mode !== 'ghost' && W.dispatch_deployment) { // a workflow whose job uses a GitHub environment leaves a deployment record behind
        const id = 700 + W.dispatches.length;
        W.deployments = [{ id, sha: W.dispatch_head ?? MERGED, environment: W.dispatch_deployment.environment, ref }, ...(W.deployments ?? [])];
        W.deployment_statuses = { ...(W.deployment_statuses ?? {}), [id]: [{ state: W.dispatch_deployment.state ?? 'success' }] };
      }
      save();
      return mode === 'applied_lost' ? fail(1, 'gh: Bad Gateway (HTTP 502)') : { status: 0, stdout: '', stderr: '' };
    }
    if (/\/actions\/workflows\/[^/]+\/runs\?/.test(path)) return ok({ workflow_runs: W.dispatch_runs ?? [] });
    m = /\/actions\/jobs\/(\d+)\/logs$/.exec(path); // ASTF-156: a failed job's log (plain text)
    if (m) return W.logs?.[m[1]] !== undefined ? { status: 0, stdout: W.logs[m[1]], stderr: '' } : fail(1, 'gh: Not Found (HTTP 404)');
    m = /\/actions\/runs\/(\d+)$/.exec(path);
    if (m && (W.dispatch_runs ?? []).some((r) => r.id === Number(m[1]))) return ok(W.dispatch_runs.find((r) => r.id === Number(m[1])));
    if (m && (W.runs ?? []).some((r) => r.id === Number(m[1]))) return ok({ head_sha: W.pr.head.sha, ...W.runs.find((r) => r.id === Number(m[1])) }); // ASTF-156: one run of the head, read before its re-request
    if (/\/commits\/[0-9a-f]+$/.test(path)) return ok({ commit: { tree: { sha: W.commit_tree ?? BASE } } });
    if (path.startsWith(`${R}/commits/`) && path.includes('/check-runs')) return ok(page(W.check_runs, 'check_runs'));
    if (path.startsWith(`${R}/commits/`) && /\/status(\?|$)/.test(path)) return ok(W.status);
    // a fixture run names its head and conclusion like GitHub's (documented fields; an explicit value wins)
    if (path.startsWith(`${R}/actions/runs?`)) return ok(page(W.runs.map((r) => ({ head_sha: W.pr.head.sha, conclusion: r.status === 'completed' ? 'success' : null, ...r })), 'workflow_runs'));
    m = /\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(path);
    if (m) return ok(page(W.jobs[`${m[1]}-${m[2]}`] ?? [], 'jobs'));
    m = /\/check-runs\/(\d+)\/annotations/.exec(path);
    if (m) return ok(pages ? [W.annotations[m[1]] ?? []] : W.annotations[m[1]] ?? []);
    if (path.startsWith(`${R}/environments`)) return ok(page(W.environments.map((name) => ({ name })), 'environments'));
    if (path.startsWith(`${R}/rules/branches/`)) return ok(pages ? [W.rules] : W.rules);
    if (path.startsWith(`${R}/branches/`)) {
      W.branch_reads = (W.branch_reads ?? 0) + 1; save();
      // a crash of the merge child at its n-th branch read (the 2nd is the re-read under the act claim, before the marker)
      if (W.kill_at_branch_read === W.branch_reads && process.env.FAKE_GH_EXEC === '1') {
        W.killed_at_branch_read = W.branch_reads;
        if (W.claims_dir) W.claims_at_kill = existsSync(W.claims_dir) ? readdirSync(W.claims_dir).filter((n) => n.endsWith('.claim')).map((n) => JSON.parse(readFileSync(join(W.claims_dir, n), 'utf8'))) : [];
        save(); process.kill(process.ppid, 'SIGKILL');
      }
      if (Array.isArray(W.branch_seq) && W.branch_seq.length) { W.branch.commit.sha = W.branch_seq.shift(); save(); }
      return ok(W.branch);
    }
    m = /\/git\/trees\/([0-9a-z]+)/.exec(path);
    if (m) return W.trees[m[1]] ? ok({ truncated: false, tree: W.trees[m[1]] }) : fail(1, 'HTTP 404');
    m = /\/git\/blobs\/([0-9a-z]+)/.exec(path);
    if (m) return W.blobs[m[1]] !== undefined ? ok({ encoding: 'base64', content: Buffer.from(W.blobs[m[1]]).toString('base64'), size: Buffer.byteLength(W.blobs[m[1]]) }) : fail(1, 'HTTP 404');
    if (path === R) return ok(W.repo_settings);
    return fail(1, `fake gh: no route ${path}`);
  };
}

/** Put a `gh` executable (this fake) first on a PATH: returns the bin dir. The world file is env FAKE_GH, or with FAKE_GH_DIR
 *  `<FAKE_GH_DIR>/gh-<basename of the cwd>.json` (a merge child runs in its ticket's worktree). */
export function installFakeGh(dir) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(join(HERE, 'merge-ops.test-helper.mjs')).href)}).then(({ fakeGh }) => {\n`
    + String.raw`  const p = require('node:path'); process.env.FAKE_GH_EXEC = '1';
  const w = process.env.FAKE_GH_DIR ? p.join(process.env.FAKE_GH_DIR, 'gh-' + p.basename(process.cwd()) + '.json') : process.env.FAKE_GH;
  const r = fakeGh(w)(process.argv.slice(2)); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status;
});
`);
  chmodSync(join(bin, 'gh'), 0o755);
  return bin;
}
export const calls = (worldFile) => { try { return readFileSync(`${worldFile}.calls.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
export const mergeCalls = (worldFile) => calls(worldFile).filter((a) => a[0] === 'pr' && a[1] === 'merge');
