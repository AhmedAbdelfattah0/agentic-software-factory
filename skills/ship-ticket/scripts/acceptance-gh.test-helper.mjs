const REPO_SLUG = 'acme/widget';
/**
 * The provider `gh` (first on PATH). `pr list|create|edit`: a PR store (gh.json), PR heads read from the bare remote as GitHub does after
 * a push. `pr merge`: opt-in local merge only, otherwise refused and logged (the Owner Merge path must never call it). `api`: merge-ops.test-helper.mjs's fakeGh over a world
 * built per call from greenWorld with the LIVE head (refs/heads/<branch>), base tip (refs/heads/main) and their merge base, the recorded PR
 * number and this repository slug. ci.json: { branch, mode: 'green' | 'red', garbage: n, fail: n } — `garbage` answers the next n check-runs reads
 * with bytes that are not JSON (exit 0: a status command whose output is malformed) while the remote jobs are already terminal; `fail`
 * makes the next n check-runs calls themselves fail (exit 1, no output); `prFail` the next n PR reads.
 * Every invocation is appended to gh-calls.jsonl on entry.
 */
export const GH = (root, bare, git, helperUrl) => `#!${process.execPath}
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
if (a[0] === 'pr' && a[1] === 'merge') {
  const pr = st.prs.find(x => x.number === Number(a[2]));
  if (!JSON.parse(fs.readFileSync(path.join(R,'ci.json'))).automatic || !pr || pr.state !== 'OPEN' ||
      flag('match-head-commit') !== ref(pr.headRefName) || pr.headRefOid !== ref(pr.headRefName)) process.exit(1);
  const run = (...args) => spawnSync(GIT, ['--git-dir', BARE, ...args]).status;
  const base = ref(pr.baseRefName);
  if (!a.includes('--merge') || run('merge-base','--is-ancestor',base,pr.headRefOid)) process.exit(1);
  const merged = spawnSync(GIT, ['--git-dir', BARE, '-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    'commit-tree',pr.headRefOid+'^{tree}','-p',base,'-p',pr.headRefOid,'-m','Merge sandbox PR'], {encoding:'utf8'});
  if (merged.status || run('update-ref','refs/heads/'+pr.baseRefName,merged.stdout.trim(),base)) process.exit(1);
  pr.state='MERGED'; pr.mergeCommit=merged.stdout.trim(); save(); process.exit(0);
 }
if (a[0] !== 'api') { process.stderr.write('fake gh: not served'); process.exit(2); }
const cf = path.join(R, 'ci.json'), ci = JSON.parse(fs.readFileSync(cf, 'utf8'));
const p = a[a.length - 1];
if (/\\/pulls\\/\\d+$/.test(p) && ci.prFail > 0) { // the PR read fails (ASTF-175)
  ci.prFail -= 1; ci.prFailed = (ci.prFailed || 0) + 1; fs.writeFileSync(cf, JSON.stringify(ci));
  process.stderr.write('fake gh: connection reset by peer\\n'); process.exit(1);
}
if (/\\/check-runs(\\?|$)/.test(p) && ci.fail > 0) { // the gh call itself fails: a non-zero exit, nothing on stdout
  ci.fail -= 1; ci.failed = (ci.failed || 0) + 1; fs.writeFileSync(cf, JSON.stringify(ci));
  process.stderr.write('fake gh: connection reset by peer\\n'); process.exit(1);
}
if (/\\/check-runs(\\?|$)/.test(p) && ci.garbage > 0) { // the status read answers bytes that are not JSON
  ci.garbage -= 1; ci.garbled = (ci.garbled || 0) + 1; fs.writeFileSync(cf, JSON.stringify(ci));
  process.stdout.write('{"total_count": 1, "check_runs": [{"id": 501, "status": "compl'); process.exit(0);
}
import(${JSON.stringify(helperUrl)}).then(({ greenWorld, fakeGh, HEAD, BASE, MB, REPO }) => {
  const head = ref(ci.branch), base = ref('main');
  const mb = (spawnSync(GIT, ['--git-dir', BARE, 'merge-base', base, head], { encoding: 'utf8' }).stdout || '').trim();
  const red = ci.mode === 'red' ? { status: { state: 'failure', statuses: [] }, runs: [{ id: 900, run_attempt: 1, status: 'completed', conclusion: 'failure' }] } : {};
  let W = greenWorld(red);
  if (ci.automatic) W.deployments = [];
  if (ci.mode === 'red') { W.check_runs[0].conclusion = 'failure'; W.jobs['900-1'][0].conclusion = 'failure'; W.jobs['900-1'][0].steps[0].conclusion = 'failure'; }
  W = JSON.parse(JSON.stringify(W).split(HEAD).join(head).split(BASE).join(base).split(MB).join(mb).split(REPO).join(${JSON.stringify(REPO_SLUG)}));
  const pr = st.prs.find((x) => x.headRefName === ci.branch);
  W.pr.number = pr ? pr.number : 0; W.pr.head.ref = ci.branch;
  if (pr?.state==='MERGED') Object.assign(W.pr,{state:'closed',merged:true,merge_commit_sha:pr.mergeCommit});
  if (ci.mergeable) W.pr.mergeable_state = ci.mergeable; // an owner merge precondition beside the CI answer
  const live = path.join(R, 'ci-live.json'); fs.writeFileSync(live, JSON.stringify(W));
  const r = fakeGh(live)(a); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status ?? 1;
});
`;
