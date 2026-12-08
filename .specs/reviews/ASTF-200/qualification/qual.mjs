// ASTF-156 qualification driver: node qual.mjs <runDir> dry|real
import { writeFileSync, readFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const Q = dirname(fileURLToPath(import.meta.url)), S = join(Q, 'src/skills/ship-ticket/scripts');
const [W, mode] = process.argv.slice(2);
mkdirSync(join(W, 'tmp'), { recursive: true });
process.env.TMPDIR = join(W, 'tmp');
const { fixture, withOrigin, passReview } = await import(join(S, 'engine-test-fixture.mjs'));
const STRONG = 'claude-opus-5-5', BUILD = 'claude-sonnet-5-5', SECOND = 'claude-opus-4-8';
const TAP = { cmd: process.execPath, args: ['--test', '--test-reporter=tap', 'spec/smoke.test.mjs'], format: 'tap' };
const fx = fixture({ after() {} }, { commit: true, // nothing is removed: the run directory is the evidence
  config: { base: 'main', testCommands: { unit: TAP }, modelMap: { strong: STRONG, inherit: BUILD }, timeoutMs: 900000 },
  nodes: [{ id: 'a', writes: ['src/total.mjs'] }],
  narrativeExtra: 'Objective: `total(items)` in src/total.mjs returns the order total: the sum over every item of price times quantity (0 for no items).\n\n' });
const put = (f, s) => { mkdirSync(dirname(join(fx.repo, f)), { recursive: true }); writeFileSync(join(fx.repo, f), s); };
const imp = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from '../src/total.mjs';\n";
put('spec/smoke.test.mjs', imp + "test('totals a single item', () => { assert.equal(total([{ price: 5, quantity: 1 }]), 5); });\n");
put('test/total.test.mjs', imp + "test('multiplies price by quantity', () => { assert.equal(total([{ price: 5, quantity: 3 }, { price: 2, quantity: 2 }]), 19); });\ntest('is zero for no items', () => { assert.equal(total([]), 0); });\n");
put('.github/workflows/ci.yml', 'name: ci\non: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: node --test spec/smoke.test.mjs test/total.test.mjs\n');
const o = withOrigin(fx, { github: 'acme/widget' }); o.feature('HEAD', 'feat/T-1-widget');
spawnSync('git', ['--git-dir', o.origin, 'config', 'core.logAllRefUpdates', 'always']);
for (const [k, v] of [['user.name', 'qual'], ['user.email', 'qual@example.com'], ['commit.gpgsign', 'false']]) o.git('config', k, v);
// shims
writeFileSync(join(W, 'qual.json'), JSON.stringify({ mode, bare: o.origin, repo: fx.repo, root: fx.root, maxCalls: 12 }));
const bin = join(fx.root, 'bin');
const sh = (name, script) => { writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${join(Q, script)}" "${W}" "$@"\n`); chmodSync(join(bin, name), 0o755); };
sh('claude', 'claude-shim.mjs'); sh('gh', 'gh-shim.mjs');
// ---- up to SHIP_READY of the (defective) first candidate: real engine commands, SCRIPTED builder and review (fixture setup)
const ok = (r, what) => assert.equal(r.status, 0, `${what}: ${r.stdout}${r.stderr}`);
const nextOf = (last) => JSON.parse(spawnSync(process.execPath, [join(S, 'engine-accepted.mjs'), 'next', '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', '--last', last], { encoding: 'utf8', env: fx.env }).stdout);
let k = 0; const drive = () => { const r = fx.cli('drive', {}, { timeout: 120000 }); const f = join(fx.root, `drive-${++k}.json`); writeFileSync(f, r.stdout); return f; };
ok(fx.cli('init', { dag: fx.dagFile }), 'init');
drive();
ok(fx.gate('review', passReview('rx-1', fx.candidate())), 'review');
let d = drive(); let n = nextOf(d); ok(fx.gate('ship-ready', n.command.input), 'ship-ready');
const manifest = { schema: 'ship-ticket-wave-v1', wave_id: 'W-Q', endpoint: 'SHIP_READY', merge_strategy: 'owner', heavy_slots: 1, review_routes: [{ role: 'second_opinion', provider: 'claude', model: SECOND }], publication: 'pull_request',
  tickets: [{ key: 'T-1', plan: '.specs/plans/T-1.md', run_id: 'run-1', worktree: fx.repo, branch: 'feat/T-1-widget', deps: [], dep_mode: 'merged', resources: [] }] };
const mf = join(W, 'W-Q.wave.json'); writeFileSync(mf, JSON.stringify(manifest, null, 1));
const stateDir = join(W, 'journal'), jfile = join(stateDir, 'W-Q', 'journal.json');
const D = 'sha256:' + '3'.repeat(64);
const env = { ...fx.env };
const deps = { verifyWave: () => ({ ok: true, digest: D }), readManifest: () => ({ ok: true, manifest, digest: D, problems: [] }),
  admitted: (argv) => ({ file: argv[0], args: argv.slice(1), shell: false }), env, reportHome: W, reportGh: () => ({ status: 1, stdout: '' }) };
const J = () => (existsSync(jfile) ? JSON.parse(readFileSync(jfile, 'utf8')) : null);
const killMine = () => { for (const x of Object.values(J()?.ops ?? {})) if (x.pgid && x.state !== 'recorded') try { process.kill(-x.pgid, 'SIGKILL'); } catch { /* gone */ } };
const dog = setTimeout(() => { writeFileSync(join(W, 'result.json'), JSON.stringify({ watchdog: true })); killMine(); console.log('WATCHDOG'); process.exit(9); }, 25 * 60 * 1000);
process.env.PATH = env.PATH; // in-process git/gh reads of the tick use the same shims
const sup = await fx.runModule('supervisor.mjs');
let res;
try { res = await sup.main(['run', '--wave', mf, '--state-dir', stateDir], deps); }
finally { clearTimeout(dog); killMine(); }
writeFileSync(join(W, 'result.json'), JSON.stringify(res, null, 1));
const j = J();
console.log(JSON.stringify(res, null, 1));
console.log('repo', fx.repo, '\nbare', o.origin);
console.log('blocked', JSON.stringify(j.blocked), '\nship_ready', JSON.stringify(j.ship_ready?.['T-1'] && { merge: j.ship_ready['T-1'].merge, shipped: j.ship_ready['T-1'].shipped, pr: j.ship_ready['T-1'].publication?.pr, pushed: j.ship_ready['T-1'].publication?.pushed?.oid }));
for (const x of Object.values(j.ops)) console.log(x.op, x.state, x.result?.outcome ?? '', x.result?.code ?? '');
console.log(o.git('log', '--oneline', '-5'));
