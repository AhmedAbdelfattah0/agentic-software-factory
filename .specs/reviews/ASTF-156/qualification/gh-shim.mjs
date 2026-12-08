// The FAKE GitHub. `pr list|create|edit`: a JSON PR store; `api`: merge-ops.test-helper's fakeGh over a world derived from the local
// bare remote, whose CI for each head is the REAL `node --test` of that commit. No network.
import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdtempSync, rmSync, mkdirSync, renameSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fakeGh, greenWorld, ORIGIN } from './src/skills/ship-ticket/scripts/merge-ops.test-helper.mjs';
const [W, ...a] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(join(W, 'qual.json'), 'utf8'));
const REPO = 'acme/widget', HEADREF = 'feat/T-1-widget';
appendFileSync(join(W, 'gh-calls.jsonl'), JSON.stringify(a) + '\n');
const git = (...x) => { const r = spawnSync('git', ['--git-dir', cfg.bare, ...x], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : null; };
const sf = join(W, 'prs.json');
const st = existsSync(sf) ? JSON.parse(readFileSync(sf, 'utf8')) : { prs: [], next: 7 };
const save = () => { writeFileSync(`${sf}.${process.pid}`, JSON.stringify(st)); renameSync(`${sf}.${process.pid}`, sf); };
const head = git('rev-parse', `refs/heads/${HEADREF}`), base = git('rev-parse', 'refs/heads/main');
const flag = (k) => { const i = a.indexOf(`--${k}`); if (i >= 0) return a[i + 1]; return a.find((x) => x.startsWith(`--${k}=`))?.slice(k.length + 3); };
for (const p of st.prs) if (head) p.headRefOid = head;
if (a[0] === 'pr') {
  if (a[1] === 'list') { save(); process.stdout.write(JSON.stringify(st.prs)); }
  else if (a[1] === 'create') {
    const number = st.next++, url = `https://github.com/${REPO}/pull/${number}`;
    st.prs.push({ number, state: 'OPEN', headRefName: flag('head').split(':').at(-1), headRefOid: head, baseRefName: flag('base'), headRepository: { id: 'R1', name: 'widget' }, headRepositoryOwner: { id: 'O1', login: 'acme' }, isCrossRepository: false, url, title: flag('title'), body: readFileSync(flag('body-file'), 'utf8') });
    save(); process.stdout.write(url + '\n');
  } else if (a[1] === 'edit') { const p = st.prs.find((x) => x.number === Number(a[2])); p.body = readFileSync(flag('body-file'), 'utf8'); save(); process.stdout.write(p.url + '\n'); }
  else { process.stderr.write('fake gh: unsupported (merge is never expected)'); process.exitCode = 1; }
} else {
  // the CI of the head: really run the repository's tests on that commit
  const cf = join(W, 'ci.json');
  const ci = existsSync(cf) ? JSON.parse(readFileSync(cf, 'utf8')) : {};
  if (head && !ci[head]) {
    const d = mkdtempSync(join(W, 'tmp', 'ci-'));
    spawnSync('git', ['clone', '-q', cfg.bare, d]); spawnSync('git', ['-C', d, 'checkout', '-q', head]);
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'spec/smoke.test.mjs', 'test/total.test.mjs'], { cwd: d, encoding: 'utf8', env, timeout: 60000 });
    const log = `$ node --test spec/smoke.test.mjs test/total.test.mjs\n${(r.stdout + r.stderr).replaceAll(d, '/home/runner/work/widget/widget')}\n##[error]Process completed with exit code ${r.status}.\n`;
    rmSync(d, { recursive: true, force: true });
    ci[head] = { n: Object.keys(ci).length, conclusion: r.status === 0 ? 'success' : 'failure', log };
    writeFileSync(cf, JSON.stringify(ci, null, 1));
    writeFileSync(join(W, `ci-${ci[head].n}-${head.slice(0, 12)}.log`), log);
  }
  const c = ci[head] ?? { n: 0, conclusion: 'success', log: '' };
  const cid = 501 + c.n * 2, rid = 900 + c.n;
  const check = { id: cid, name: 'test', head_sha: head, status: 'completed', conclusion: c.conclusion, started_at: '2026-12-08T10:00:00Z', completed_at: '2026-12-08T10:01:00Z', url: `${ORIGIN}/repos/${REPO}/check-runs/${cid}`, app: { slug: 'github-actions' }, output: { annotations_count: 0 } };
  const job = { id: cid, name: 'test', run_id: rid, run_attempt: 1, head_sha: head, status: 'completed', conclusion: c.conclusion, started_at: check.started_at, completed_at: check.completed_at, runner_name: 'GitHub Actions 1', check_run_url: check.url, steps: [{ name: 'checkout', status: 'completed', conclusion: 'success', number: 1 }, { name: 'test', status: 'completed', conclusion: c.conclusion, number: 2 }] };
  const tree = [{ path: '.github/workflows/ci.yml', type: 'blob', sha: 'w1' }];
  const world = greenWorld({ repo: REPO, check_runs: [check], runs: [{ id: rid, name: 'ci', run_attempt: 1, status: 'completed', head_sha: head, conclusion: c.conclusion }], jobs: { [`${rid}-1`]: [job] }, logs: { [cid]: c.log },
    pr: { number: st.prs[0]?.number ?? 7, state: 'open', merged: false, draft: false, mergeable: true, mergeable_state: 'clean', merge_commit_sha: null, head: { sha: head, ref: HEADREF }, base: { ref: 'main', sha: base, repo: { full_name: REPO } } },
    compare_merge_base: base, branch: { name: 'main', protected: false, commit: { sha: base } }, trees: { [base]: tree, [head]: tree } });
  const wf = join(W, 'tmp', `world-${process.pid}.json`);
  writeFileSync(wf, JSON.stringify(world));
  const r = fakeGh(wf)(a);
  rmSync(wf, { force: true }); rmSync(`${wf}.calls.jsonl`, { force: true });
  process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status;
}
