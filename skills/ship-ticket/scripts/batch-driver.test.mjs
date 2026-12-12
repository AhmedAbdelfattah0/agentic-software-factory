// ASTF-153: the batch entry is the one driver. Pure and real-repository checks that need no engine world: the base
// synchronization of a dependent (syncBase), the operator view derived from the journal alone (operatorView / status), and the
// retirement pins (no queue file, no multi-ticket stack, no hand-rolled SHIP commit in the prose).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { syncBase, operatorView, status } from './supervisor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const sh = (cwd, ...a) => { const r = spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const ident = (cwd) => { for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) sh(cwd, 'config', k, v); };

/** A bare remote with `main`, a dependency's merge commit M on it, and a dependent clone on feat/B created BEFORE M. */
function repos(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bd-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, 'remote.git'), seed = join(dir, 'seed'), wt = join(dir, 'wt-B');
  sh(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  sh(dir, 'init', '-q', '-b', 'main', seed); ident(seed);
  writeFileSync(join(seed, 'README.md'), 'base\n'); sh(seed, 'add', '-A'); sh(seed, 'commit', '-q', '-m', 'base'); sh(seed, 'push', '-q', bare, 'main');
  const base = sh(seed, 'rev-parse', 'HEAD');
  sh(dir, 'clone', '-q', bare, wt); ident(wt); sh(wt, 'checkout', '-q', '-b', 'feat/B');
  writeFileSync(join(seed, 'a.txt'), 'the dependency A\n'); sh(seed, 'add', '-A'); sh(seed, 'commit', '-q', '-m', 'A (merged)'); sh(seed, 'push', '-q', bare, 'main');
  return { dir, wt, base, merge: sh(seed, 'rev-parse', 'HEAD'), tk: { key: 'B', worktree: wt, branch: 'feat/B' } };
}
const from = (r) => ({ merge: r.merge, remote: 'origin', base: 'main' });

test('ASTF-153 syncBase: a not-started dependent is fast-forwarded onto the dependency\'s merge commit (fetched on demand), once; a repeat is a no-op', (t) => {
  const r = repos(t);
  assert.notEqual(spawnSync('git', ['-C', r.wt, 'cat-file', '-e', `${r.merge}^{commit}`]).status, 0);
  assert.deepEqual(syncBase(r.tk, from(r)), { ok: true });
  assert.equal(sh(r.wt, 'rev-parse', 'HEAD'), r.merge, 'the branch is the merge commit: a fast-forward, nothing rewritten');
  assert.equal(sh(r.wt, 'symbolic-ref', 'HEAD'), 'refs/heads/feat/B');
  assert.deepEqual(syncBase(r.tk, from(r)), { ok: true }, 'idempotent');
  assert.equal(sh(r.wt, 'rev-parse', 'HEAD'), r.merge);
});

test('ASTF-153 syncBase refusals change nothing: an own commit, the wrong branch, a missing or invalid merge, an unreadable remote', (t) => {
  const r = repos(t);
  const refused = (res, why) => { assert.equal(res.ok, false, why); assert.equal(res.code, 'base_sync_failed', why); assert.ok(res.reason, why); };
  refused(syncBase(r.tk, { ...from(r), merge: undefined }), 'no recorded merge');
  refused(syncBase(r.tk, { ...from(r), merge: 'nothex' }), 'invalid merge');
  refused(syncBase(r.tk, { ...from(r), remote: '--upload-pack=x' }), 'a remote that is an option');
  refused(syncBase(r.tk, { ...from(r), base: 'main; rm' }), 'a base that is not a branch name');
  refused(syncBase({ ...r.tk, branch: 'feat/other' }, from(r)), 'the work tree is on another branch');
  refused(syncBase(r.tk, { ...from(r), remote: 'nowhere' }), 'a remote that does not exist');
  const before = sh(r.wt, 'rev-parse', 'HEAD');
  assert.equal(before, r.base);
  writeFileSync(join(r.wt, 'own.txt'), 'own work\n'); sh(r.wt, 'add', '-A'); sh(r.wt, 'commit', '-q', '-m', 'own commit');
  const own = sh(r.wt, 'rev-parse', 'HEAD');
  refused(syncBase(r.tk, from(r)), 'a diverged branch is never rewritten');
  assert.equal(sh(r.wt, 'rev-parse', 'HEAD'), own, 'nothing moved');
});

test('ASTF-153 syncBase: a local file the merge would overwrite refuses; the work is kept', (t) => {
  const r = repos(t);
  writeFileSync(join(r.wt, 'a.txt'), 'my untracked a.txt\n'); // the dependency's merge adds a.txt
  const res = syncBase(r.tk, from(r));
  assert.equal(res.ok, false);
  assert.equal(readFileSync(join(r.wt, 'a.txt'), 'utf8'), 'my untracked a.txt\n', 'user work is preserved');
  assert.equal(sh(r.wt, 'rev-parse', 'HEAD'), r.base);
});

test('ASTF-153 syncBase advances the LOCAL base branch with the dependent (the Engine compares it), only by a fast-forward', (t) => {
  const r = repos(t);
  assert.equal(sh(r.wt, 'rev-parse', 'refs/heads/main'), r.base, 'the local base is behind');
  assert.deepEqual(syncBase(r.tk, from(r)), { ok: true });
  assert.equal(sh(r.wt, 'rev-parse', 'refs/heads/main'), r.merge, 'the local base followed the merge commit');
  assert.equal(sh(r.wt, 'merge-base', 'HEAD', 'refs/heads/main'), r.merge, 'the Engine\'s local merge-base is the merged base');
});

test('ASTF-153 syncBase: the local base checked out CLEAN in another work tree is advanced there (as git pull --ff-only would); DIRTY or mid-merge it is named and left alone, the dependent unmoved', (t) => {
  const r = repos(t);
  const main = join(r.dir, 'main-wt');
  sh(r.wt, 'worktree', 'add', '-q', main, 'main');
  writeFileSync(join(main, 'README.md'), 'dirty\n'); // the owner works there
  const dirty = syncBase(r.tk, from(r));
  assert.equal(dirty.ok, false);
  assert.match(dirty.reason, /uncommitted changes/);
  assert.equal(readFileSync(join(main, 'README.md'), 'utf8'), 'dirty\n', 'the owner\'s work is untouched');
  assert.equal(sh(r.wt, 'rev-parse', 'HEAD'), r.base, 'the dependent did not move either: a failed local-base step never leaves it dispatchable');
  sh(main, 'checkout', '-q', '--', 'README.md');
  writeFileSync(join(sh(main, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'), `${r.base}\n`); // a merge in progress there
  assert.match(syncBase(r.tk, from(r)).reason, /MERGE_HEAD operation in progress/);
  rmSync(join(sh(main, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'));
  assert.deepEqual(syncBase(r.tk, from(r)), { ok: true });
  assert.equal(sh(main, 'rev-parse', 'HEAD'), r.merge, 'the clean checkout advanced by a fast-forward');
  assert.equal(sh(r.wt, 'rev-parse', 'HEAD'), r.merge);
});

test('ASTF-153 syncBase: a local base that already holds the merge commit (the owner pulled and more landed) is not a divergence: nothing to sync, the dependent follows', (t) => {
  const r = repos(t);
  const side = join(r.dir, 'side');
  sh(r.wt, 'fetch', '-q', 'origin'); // the merge commit is local now (as after the owner's pull)
  sh(r.wt, 'worktree', 'add', '-q', '-b', 'scratch', side, r.merge); ident(side);
  writeFileSync(join(side, 'later.txt'), 'x\n'); sh(side, 'add', '-A'); sh(side, 'commit', '-q', '-m', 'later work');
  sh(r.wt, 'update-ref', 'refs/heads/main', sh(side, 'rev-parse', 'HEAD'));
  assert.deepEqual(syncBase(r.tk, from(r)), { ok: true });
  assert.equal(sh(r.wt, 'rev-parse', 'HEAD'), r.merge);
  assert.notEqual(sh(r.wt, 'rev-parse', 'refs/heads/main'), r.merge, 'the local base was not rewound');
});

test('ASTF-153 syncBase: a local-only commit on the base branch is never moved (the owner decides)', (t) => {
  const r = repos(t);
  const side = join(r.dir, 'side');
  sh(r.wt, 'worktree', 'add', '-q', '-b', 'scratch', side, 'main'); ident(side);
  writeFileSync(join(side, 'local.txt'), 'x\n'); sh(side, 'add', '-A'); sh(side, 'commit', '-q', '-m', 'local only');
  sh(r.wt, 'update-ref', 'refs/heads/main', sh(side, 'rev-parse', 'HEAD'));
  const res = syncBase(r.tk, from(r));
  assert.equal(res.ok, false);
  assert.match(res.reason, /local-only commits/);
});

test('ASTF-153 syncBase: a merge that would overwrite an IGNORED local file refuses and keeps the file', (t) => {
  const clean = repos(t);
  writeFileSync(join(clean.wt, '.git', 'info', 'exclude'), 'a.txt\n');
  writeFileSync(join(clean.wt, 'a.txt'), 'my ignored a.txt\n');
  const res = syncBase(clean.tk, from(clean));
  assert.equal(res.ok, false);
  assert.equal(readFileSync(join(clean.wt, 'a.txt'), 'utf8'), 'my ignored a.txt\n', 'the ignored file survives');
  assert.equal(sh(clean.wt, 'rev-parse', 'HEAD'), clean.base);
  assert.equal(res.ok, false);
});

const MANIFEST = { schema: 'ship-ticket-wave-v1', wave_id: 'w1', endpoint: 'SHIP_READY', heavy_slots: 2, publication: 'pull_request',
  tickets: [{ key: 'A', wave: 'W1', deps: [] }, { key: 'B', wave: 'W2', deps: ['A'] }, { key: 'C', wave: 'W1', deps: [] }, { key: 'D', deps: [] }, { key: 'E', deps: [] }, { key: 'F', deps: [] }] };

test('ASTF-153 operatorView: every state is read from the journal alone, one shape for one ticket and for N, no engine call', () => {
  const doc = {
    ops: {
      o1: { ticket: 'B', op: 'drive', state: 'acted', pid: 1 },
      o2: { ticket: 'C', op: 'push', state: 'intent', wait: { cause: 'remote_unavailable' } },
      o3: { ticket: 'D', op: 'pr', state: 'ambiguous' },
      o3p: { ticket: 'D', op: 'pr.probe', state: 'intent', probe_of: 'o3' },
    },
    blocked: { E: { code: 'publish_base_unnamed', reason: 'no base' } },
    ship_ready: { A: { shipped: true, merge: 'merged', publication: { pr: { number: 7 } } } },
    slots: [{ id: 'B' }],
  };
  const v = operatorView(MANIFEST, doc);
  assert.deepEqual(Object.fromEntries(Object.entries(v.tickets).map(([k, x]) => [k, x.state])),
    { A: 'merged', B: 'running:drive', C: 'waiting:remote_unavailable', D: 'ambiguous', E: 'blocked', F: 'pending' });
  assert.equal(v.tickets.A.pr, 7);
  assert.deepEqual(v.tickets.E.blocked, { code: 'publish_base_unnamed', reason: 'no base' });
  assert.deepEqual([v.tickets.B.wave, v.tickets.B.deps, v.slots, v.in_slots], ['W2', ['A'], 2, 1]);
  const one = operatorView({ ...MANIFEST, tickets: [MANIFEST.tickets[0]] }, { ops: {}, blocked: {}, ship_ready: {} });
  assert.deepEqual(Object.keys(one.tickets.A).sort(), Object.keys(v.tickets.A).sort(), 'a batch of one has the same row shape');
  assert.equal(one.tickets.A.state, 'pending');
  for (const s of [{ shipped: true }, { shipped: false, merge: 'awaiting_owner_merge' }]) assert.ok(['shipped', 'owner'].includes(operatorView(MANIFEST, { ship_ready: { A: s } }).tickets.A.state));
  assert.equal(operatorView(MANIFEST, { ship_ready: { A: { shipped: false } } }).tickets.A.state, 'owner');
});

test('ASTF-153 status: a read-only command over the manifest and the journal; it never creates a journal or any state', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bd-st-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, 'm.json');
  writeFileSync(manifestPath, JSON.stringify(MANIFEST));
  const deps = { readManifest: () => ({ ok: true, manifest: MANIFEST, digest: 'd', problems: [] }) };
  const r = status({ manifestPath, stateDir: join(dir, 'state') }, deps);
  assert.equal(r.code, 0);
  assert.equal(r.out.outcome, 'status');
  assert.equal(r.out.tickets.A.state, 'pending', 'no journal yet: everything pending');
  assert.deepEqual(readdirSync(dir), ['m.json'], 'nothing was written');
  const bad = status({ manifestPath, stateDir: join(dir, 'state') }, { readManifest: () => ({ ok: false, problems: [{ code: 'wave_manifest_unreadable' }] }) });
  assert.equal(bad.code, 2);
  assert.equal(bad.out.code, 'wave_manifest_unreadable');
});

// ---------------------------------------------------------------------------------------------------- retirement pins

const files = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? (n === 'vendor' || n === 'node_modules' ? [] : files(p)) : [p]; });
const prose = files(ROOT).filter((p) => p.endsWith('.md'));

test('ASTF-153 retirement: no multi-ticket stack, no queue file as an execution record and no model-run SHIP commit remain in the prose', () => {
  const text = (p) => readFileSync(p, 'utf8');
  for (const p of prose) {
    const s = text(p);
    assert.ok(!/## Multi-ticket stack/.test(s), `${p}: the multi-ticket stack section is gone`);
    assert.ok(!/waiting-sibling stack/i.test(s) && !/Batch siblings that are still waiting/.test(s), `${p}: no waiting-sibling stack`);
    assert.ok(!/ai-skills\/ship-ticket\/sprints/.test(s), `${p}: no queue file path`);
    assert.ok(!/(?<!no )\bqueue (file|header|row)\b/i.test(s), `${p}: no queue file, header or row`);
    assert.ok(!/one branch, one final commit and one PR\.? ?(The only|with these additions)/.test(s), `${p}: one task, one branch and one PR, without prescribing history`);
  }
  const ship = text(join(ROOT, 'references', 'ship.md'));
  assert.match(ship, /supervisor creates the\s+commit only for a SHIP_READY the Engine itself accepted/, 'the SHIP commit is the supervisor\'s');
  assert.match(ship, /Supported delivery boundary/);
  assert.match(text(join(ROOT, 'references', 'sprint.md')), /supervisor\.mjs status --wave/, 'the operator view is the journal\'s');
});

test('ASTF-153: the supervisor and the publication ops write no queue and no second record; the supervisor appends at most one candidate-bound SHIP commit', () => {
  const sup = readFileSync(join(HERE, 'supervisor.mjs'), 'utf8').split('\n').filter((l) => !/^\s*(\*|\/\*|\/\/)/.test(l)).join('\n');
  assert.ok(!/sprints['"/]/.test(sup) && !/queue\.md|\.queue/.test(sup), 'no queue store');
  const pub = readFileSync(join(HERE, 'publish-ops.mjs'), 'utf8').split('\n').filter((l) => !/^\s*(\*|\/\*|\/\/)/.test(l)).join('\n');
  for (const bad of ['--amend', "'--hard'", "'stash'", "'rebase'", "'checkout'", "'--no-verify'"]) assert.ok(!pub.includes(bad), `publish-ops never uses ${bad}`);
  assert.equal((pub.match(/'commit-tree'/g) ?? []).length, 1, 'exactly one commit is made, with plumbing');
  assert.ok(!/\['commit', '-/.test(pub), 'no `git commit` (no hook can run or change the content)');
  assert.match(pub, /'merge-base', '--is-ancestor', parent, head/, 'ticket history must descend from the recorded SHIP parent');
  assert.match(pub, /'commit-tree'[^\n]*'-p', h\.head,/, 'the new commit extends the checked ticket head');
  assert.match(pub, /'update-ref'[^\n]*oid, h\.head\]/, 'the branch moves only by a compare-and-swap against that same head');
  assert.ok(/const shipParent = \(s\) => s\.parent \?\? s\.merge_base;/.test(pub), 'ASTF-135: the SHIP parent is the merge base, or the checked generation head');
});
