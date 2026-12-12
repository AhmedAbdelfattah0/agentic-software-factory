/** ASTF-141 (BRD 4.3, 17.6-17.8): writer routing through the real engine, and delegated planning routes through the real brief CLI. */
import { routeFailures } from './engine-attempts.mjs';
import { planRoute } from './brief.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './engine-test-fixture.mjs';
import { chooseRoute, routeCandidates } from './carrier.mjs';

const SKIP = process.platform === 'win32' ? 'the fake provider is a shell shim' : false;
const ok = (r) => assert.equal(r.status, 0, r.stdout + r.stderr);
const launches = (fx) => readFileSync(join(fx.root, 'launches.log'), 'utf8').trim().split('\n');
const down = (fx, ...models) => writeFileSync(join(fx.root, 'down.json'), JSON.stringify(models));
const world = (t, modelMap, nodes) => fixture(t, { commit: true, config: { modelMap }, ...(nodes ? { nodes } : {}) });
const init = (fx) => ok(fx.cli('init', { dag: fx.dagFile }));

test('routes are configuration: ordered alternates per tier, cooling after a failure and preferred again after it', () => {
  const cfg = { provider: 'claude', modelMap: { strong: ['a', { provider: 'codex', model: 'b' }] } };
  const c = routeCandidates('strong', cfg);
  assert.deepEqual(c.map((r) => `${r.provider}:${r.model}`), ['claude:a', 'codex:b']);
  const failed = (id) => (id === 'claude:a' ? { n: 1, at: 0 } : { n: 0 });
  assert.equal(chooseRoute(c, failed, 59_999).route.model, 'b');
  assert.equal(chooseRoute(c, failed, 60_000).route.model, 'a');
  assert.deepEqual(chooseRoute(c, () => ({ n: 2, at: 0 }), 20_000), { route: null, retry_after_ms: 100_000 });
  assert.throws(() => routeCandidates('strong', { provider: 'claude', modelMap: { strong: [{ provider: 'gemini', model: 'x' }] } }), /verified adapter/);
});

test('parallel builders cannot clear a 429 with a launch or an overlapping response', () => {
  const routes = routeCandidates('inherit', { provider: 'claude', modelMap: { inherit: ['preferred', 'alternate'] } });
  const [preferred, alternate] = routes;
  const failure = { ...preferred, status: 'unavailable', unavailable_at: 2000 };
  const success = { ...preferred, status: 'exited', started_at: new Date(1500).toISOString(), envelope: { exit_code: 0 } };
  for (const peer of [{ ...preferred, status: 'launched' }, success, { ...preferred, status: 'crashed' }]) {
    assert.equal(chooseRoute(routes, routeFailures({ attempts: [failure, peer] }), 2100).route, alternate);
  }
  const attempts = [failure, { ...failure, unavailable_at: 1700 }];
  assert.equal(chooseRoute(routes, routeFailures({ attempts }), 121900).route, alternate, 'latest refusal by time, not launch order');
  attempts.push({ ...success, started_at: new Date(122100).toISOString() });
  assert.deepEqual(routeFailures({ attempts })('claude:preferred'), { n: 0, at: null });
});

test('an unavailable preferred builder uses the configured alternate in the same drive, spending no retry', { skip: SKIP }, (t) => {
  const fx = world(t, { inherit: ['m-one', 'm-two'], strong: 'm-strong' });
  init(fx); down(fx, 'm-one');
  ok(fx.cli('drive'));
  assert.deepEqual(launches(fx), ['a m-one', 'a m-two']);
  const S = fx.readState();
  assert.deepEqual([S.nodes.a.state, S.nodes.a.retries ?? 0], ['done', 0]);
  assert.deepEqual(S.builders.map((b) => b.identity), ['claude:m-two'], 'a call refused before any write built nothing');
});

test('every route unavailable: the node waits without spinning or failing, and resumes on the preferred route once its wait ends', { skip: SKIP }, (t) => {
  const fx = world(t, { inherit: ['m-one', 'm-two'], strong: 'm-strong' });
  init(fx); down(fx, 'm-one', 'm-two');
  const first = fx.cli('drive');
  assert.deepEqual(first.out.judgments.map((j) => j.code), ['route_unavailable'], first.stdout);
  assert.equal(fx.readState().nodes.a.state, 'pending');
  fx.cli('drive');
  assert.deepEqual(launches(fx), ['a m-one', 'a m-two'], 'no launch while every route cools');
  down(fx);
  fx.editState((S) => { for (const a of S.attempts) a.unavailable_at -= 60 * 60 * 1000; });
  ok(fx.cli('drive'));
  assert.deepEqual(launches(fx), ['a m-one', 'a m-two', 'a m-one']);
  assert.equal(fx.readState().nodes.a.state, 'done');
});

test('a stalled builder escalates to a strong route that keeps the candidate reviewable, and never to the only reviewer', { skip: SKIP }, (t) => {
  for (const [strong, want, unavailable] of [[['m-s1', 'm-s2'], 'm-s1', false], ['m-only', 'm-build', true]]) {
    const fx = world(t, { inherit: 'm-build', strong });
    init(fx);
    fx.editState((S) => { S.nodes.a.stalls = 1; });
    ok(fx.cli('drive'));
    assert.deepEqual(launches(fx), [`a ${want}`]);
    assert.equal(fx.readState().events.some((e) => e.type === 'ESCALATION_UNAVAILABLE'), unavailable);
    assert.equal(fx.readState().attempts[0].escalated === true, !unavailable, 'ASTF-169: an escalation is recorded on its attempt');
  }
});

test('a cross-provider alternate launches that provider and is recorded under it', { skip: SKIP }, (t) => {
  const fx = world(t, { inherit: ['m-one', { provider: 'codex', model: 'x-one' }], strong: 'm-strong' });
  const codex = join(fx.root, 'bin', 'codex');
  writeFileSync(codex, `#!/bin/sh\nif [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\ncat >/dev/null\necho "$@" >> "${join(fx.root, 'codex.log')}"\nmkdir -p src && printf a1 > src/a.txt\necho '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'\n`);
  chmodSync(codex, 0o755);
  init(fx); down(fx, 'm-one');
  ok(fx.cli('drive'));
  assert.match(readFileSync(join(fx.root, 'codex.log'), 'utf8'), /exec --json --ephemeral -s workspace-write .*-m x-one -/);
  assert.deepEqual(fx.readState().builders.map((b) => b.identity), ['codex:x-one']);
});

test('a failed attempt whose OWN output mentions 429 is not an outage: it takes the ordinary retry (routed up), then fails', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { modelMap: { inherit: 'm-build', strong: ['m-s1', 'm-s2'] } }, behaviour: { a: { exit: 1 } } });
  init(fx);
  fx.cli('drive');
  assert.deepEqual(launches(fx), ['a m-build', 'a m-s1'], 'the unsuccessful worker is escalated');
  assert.equal(fx.readState().nodes.a.state, 'failed');
  assert.ok(!fx.readState().attempts.some((a) => a.status === 'unavailable'));
});

/** A pending deviation work item (the repair the Factory dispatches to correct a failed pre-review proof), with its owning record. */
const correction = (S, id, promptFile) => {
  (S.deviations ??= []).push({ id: `dev-${id}`, work: id });
  S.repairs.push({ id, kind: 'deviation', deviation: `dev-${id}`, state: 'pending', writes: ['src/a.txt'], promptFile, reads: [], resources: [], risk: [] });
};

test('a correction repair whose writer was unavailable stays owed: it resumes later and spends no repair round', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { modelMap: { inherit: ['m-build', 'm-alt'], strong: ['m-s1', 'm-s2'] } }, behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } } });
  init(fx); ok(fx.cli('drive'));
  const promptFile = fx.prompt('fix');
  fx.editState((S) => correction(S, 'repair-p', promptFile));
  down(fx, 'm-s1', 'm-s2', 'm-build', 'm-alt');
  fx.cli('drive');
  assert.equal(fx.readState().repairs[0].state, 'pending');
  down(fx);
  fx.editState((S) => { for (const a of S.attempts) if (a.unavailable_at) a.unavailable_at -= 60 * 60 * 1000; });
  const r = fx.cli('drive');
  assert.ok(!r.out.judgments.some((j) => j.code === 'round_limit'), r.stdout);
  assert.deepEqual([fx.readState().repairs[0].state, fx.readState().rounds], ['done', { review_repairs: {} }]);
  assert.equal(launches(fx).at(-1), 'fix m-build', 'it returns to its preferred route');
});

test('a sibling correction repair that waited out an outage resumes beside its sibling', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { modelMap: { inherit: 'm-build', strong: ['m-s1', 'm-s2'] } }, behaviour: { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } } });
  init(fx); ok(fx.cli('drive'));
  const promptFile = fx.prompt('fix');
  fx.editState((S) => { for (const id of ['repair-p1', 'repair-p2']) correction(S, id, promptFile); });
  down(fx, 'm-build', 'm-s1', 'm-s2');
  fx.cli('drive');
  down(fx);
  fx.editState((S) => { for (const a of S.attempts) if (a.unavailable_at) a.unavailable_at -= 60 * 60 * 1000; });
  fx.cli('drive'); fx.cli('drive');
  assert.deepEqual([fx.readState().rounds, fx.readState().repairs.map((r) => r.state)], [{ review_repairs: {} }, ['done', 'done']]);
});

test('a missing subscription login is reported as that, never as a wait for a route', { skip: SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { modelMap: { inherit: { provider: 'codex', model: 'x-one' }, strong: 'm-strong' } } });
  writeFileSync(join(fx.root, 'bin', 'codex'), '#!/bin/sh\nexit 1\n'); chmodSync(join(fx.root, 'bin', 'codex'), 0o755);
  init(fx);
  const r = fx.cli('drive');
  assert.deepEqual(r.out.judgments.map((j) => j.code), ['billing_unverified'], r.stdout);
});

// ---- delegated planning: the real PLAN carrier probe over a fake relay
const RELAY = `import { writeFileSync, mkdirSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const a = process.argv.slice(2), get = (k) => a[a.indexOf(k) + 1];
const out = get('--out-dir'), model = get('--model'); mkdirSync(out, { recursive: true });
const brief = readFileSync(0, 'utf8'); appendFileSync(process.env.RELAY_LOG, model + '\\n');
const rid = (/^request_id: (\\S+)$/m.exec(brief) || [])[1] || '';
const down = (process.env.RELAY_DOWN || '').split(',').includes(model);
writeFileSync(join(out, 'result.json'), JSON.stringify(down ? { status: 'failed', exitCode: 1, error: 'usage limit reached (429)', workdir: get('--cd') }
  : { status: 'completed', exitCode: 0, workdir: get('--cd'), readOnly: true, sandbox: 'read-only', sessionId: 's1', threadId: 's1', claudeVersion: 'fake 1', codexVersion: 'fake 1',
    finalMessage: JSON.stringify({ v: 1, request_id: rid, plan_version: 'v1', plan_digest: 'sha256:' + '0'.repeat(64), verdict: 'AGREE', findings: [] }) }));
process.exit(down ? 1 : 0);
`;
const CLI = fileURLToPath(new URL('./brief.mjs', import.meta.url));
function planWorld(t, routes, host = 'claude:host-model') {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'plan-route-')));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const repo = join(d, 'repo'); mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['-c', 'user.name=p', '-c', 'user.email=p@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'x'], { cwd: repo });
  const relay = join(d, 'relay.mjs'); writeFileSync(relay, RELAY);
  for (const [name, auth] of [['codex', 'exit 0'], ['claude', `echo '{"authMethod":"claude.ai"}'`]]) {
    writeFileSync(join(d, name), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "fake 1"; exit 0; fi\n${auth}\n`); chmodSync(join(d, name), 0o755);
  }
  const manifest = join(d, 'wave.json'); writeFileSync(manifest, JSON.stringify({ review_routes: routes }));
  const log = join(d, 'relay.log'); writeFileSync(log, '');
  const run = (role, down = '', extra = []) => {
    const r = spawnSync(process.execPath, [CLI, 'plan-route', '--manifest', manifest, '--role', role, '--host', host, '--repo', repo, '--out-dir', join(d, 'out', `${role}${down.length}${extra.length}`),
      '--codex-relay', relay, '--claude-relay', relay, '--codex-cli', join(d, 'codex'), '--claude-cli', join(d, 'claude'), '--busy-timeout', '1s', ...extra], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, RELAY_LOG: log, RELAY_DOWN: down } });
    return { status: r.status, out: JSON.parse(r.stdout || 'null'), stderr: r.stderr };
  };
  return { run, launched: () => [...new Set(readFileSync(log, 'utf8').split('\n').filter(Boolean))] };
}
const route = (role, provider, model) => ({ role, provider, model });

test('an unavailable delegated planner or challenger falls back to the next configured route through the PLAN entry point', { skip: SKIP }, (t) => {
  const w = planWorld(t, [route('planner', 'claude', 'p-one'), route('planner', 'claude', 'p-two'),
    route('plan_challenger', 'claude', 'host-model'), route('plan_challenger', 'codex', 'c-one'), route('plan_challenger', 'claude', 'c-two')]);
  const planner = w.run('planner', 'p-one');
  assert.equal(planner.status, 0, JSON.stringify(planner.out) + planner.stderr);
  assert.deepEqual([planner.out.route.model, planner.out.degraded], ['p-two', false]);
  const challenger = w.run('plan_challenger', 'c-one');
  assert.equal(challenger.status, 0, JSON.stringify(challenger.out) + challenger.stderr);
  assert.deepEqual([challenger.out.route, challenger.out.degraded], [{ provider: 'claude', model: 'c-two' }, false], 'a verified model alternative needs no acknowledgement');
  assert.match(challenger.out.tried[0].why, /not an independent challenger/);
  assert.deepEqual(w.launched(), ['p-one', 'p-two', 'c-one', 'c-two'], 'the host model was never launched as its own challenger');
  const back = w.run('plan_challenger', '', ['--exclude', 'claude:c-two']);
  assert.deepEqual([back.out.route, back.out.degraded], [{ provider: 'codex', model: 'c-one' }, false], 'the preferred route once it is available again');
});

test('a Codex host automatically falls back from unavailable Claude to another Codex model', { skip: SKIP }, (t) => {
  const w = planWorld(t, [route('plan_challenger', 'claude', 'first'), route('plan_challenger', 'codex', 'host-model'),
    route('plan_challenger', 'codex', undefined), route('plan_challenger', 'codex', 'second')], 'openai:Host-Model-20261212');
  const { status, out } = w.run('plan_challenger', 'first');
  assert.equal(status, 0, JSON.stringify(out));
  assert.deepEqual(out.route, { provider: 'codex', model: 'second' });
  assert.equal(out.degraded, false);
  assert.deepEqual(w.launched(), ['first', 'second']);
});

test('exhausted planning routes are reported with each reason, never skipped', { skip: SKIP }, (t) => {
  const w = planWorld(t, [route('plan_challenger', 'codex', 'c-one')]);
  const r = w.run('plan_challenger', 'c-one');
  assert.equal(r.status, 1);
  assert.deepEqual([r.out.ok, r.out.code, r.out.tried[0].outcome], [false, 'no_eligible_route', 'unavailable']);
  assert.match(r.out.tried[0].why, /provider/);
  assert.equal(w.run('planner').out.tried[0].why, 'no configured planner route');
});

test('a route whose isolation cannot be set up is unavailable and the next one is tried (ASTF-204)', async () => {
  const pass = { codex_route: { dispatch: { result: 'pass' }, fresh_result: { result: 'pass' } } };
  const r = await planRoute({ routes: [route('planner', 'codex', 'one'), route('planner', 'claude', 'two')], role: 'planner', host: 'claude:host', repo: '.', outDir: tmpdir(), relays: { codex: 'r', claude: 'r' },
    probe: async ({ carrier }) => { if (carrier === 'codex') throw new Error('no launcher'); return pass; } });
  assert.equal(r.route.model, 'two');
  assert.match(r.tried[0].why, /setup: no launcher/);
});

test('planning routes use provider diversity independently of the orchestrator brand', async () => {
  for (const [host, diversity, provider = 'codex'] of [['other:host', 'cross_provider'], ['openai:host', 'same_provider'], ['codex:host', 'same_provider', 'openai']]) {
    const r = await planRoute({ routes: [route('plan_challenger', provider, 'challenger')], role: 'plan_challenger',
      host, repo: '.', outDir: tmpdir(), relays: { [provider]: 'r' },
      probe: async () => ({ codex_route: { dispatch: { result: 'pass' }, fresh_result: { result: 'pass' } } }) });
    assert.equal(r.diversity, diversity);
    assert.equal(r.degraded, false);
  }
});
