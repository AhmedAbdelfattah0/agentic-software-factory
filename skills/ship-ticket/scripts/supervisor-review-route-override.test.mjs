/** ASTF-208: `handover --review-routes` routes the review legs not yet assigned; the bound manifest and recorded legs stand. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, realpathSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { tick, main, firstUntried } from './supervisor.mjs';
import { fixture } from './engine-test-fixture.mjs';
import { makeWorld, worldDeps, opts, effects, journal, journalFile, readState, writeState, CODEX_ROUTE } from './supervisor.test-helper.mjs';

const SKIP = process.platform !== 'win32' ? false : 'process groups and the durable launcher are POSIX here';
const route = (role, id) => ({ role, provider: id.split(':')[0], model: id.split(':')[1] });
const CLAUDE_A = 'claude:claude-a', CLAUDE_B = 'claude:claude-b', CODEX = 'codex:codex-strong-5';

function world(t, tickets, o) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sup-route-')));
  t.after(() => {
    for (const e of effects(dir)) if (e.pid) try { process.kill(e.pid, 'SIGKILL'); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  });
  makeWorld(dir, tickets, o);
  // the handover asks each ticket worktree for its engine state, so each is a repository (with no run state in it)
  for (const x of tickets) execFileSync('git', ['init', '-q', join(dir, 'wt', x.key)]);
  return dir;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Tick until a tick adds nothing: each waits for the processes it started. */
async function settle(dir, over = {}) {
  let last = '', r;
  for (let i = 0; i < 40; i++) {
    r = await tick(opts(dir), worldDeps(dir, over));
    for (let n = 0; n < 600 && Object.values(journal(dir)?.ops ?? {}).some((o) => o.state !== 'recorded' && o.pid && alive(o.pid)); n++) await new Promise((ok) => setTimeout(ok, 50));
    const sig = JSON.stringify([Object.values(journal(dir)?.ops ?? {}).map((o) => [o.op_id, o.state]), effects(dir).length]);
    if (sig === last) return r;
    last = sig;
  }
  throw new Error('did not settle');
}
/** The wave stopped, then handed over with `routes` through the real command. */
async function handover(dir, routes) {
  const J = journal(dir);
  writeFileSync(journalFile(dir), JSON.stringify({ ...J, wave_stop: { at: 1 } }));
  const file = join(dir, 'review-routes.json');
  writeFileSync(file, JSON.stringify(routes));
  const r = await main(['handover', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir, '--from', `sha256:${'0'.repeat(64)}`, '--reason', 'owner routing', '--review-routes', file]);
  const after = journal(dir);
  delete after.wave_stop;
  writeFileSync(journalFile(dir), JSON.stringify(after));
  return r;
}
const phase = (dir, p, more = {}) => writeState(dir, 'T1', { ...readState(dir, 'T1'), phase: p, ...more });
const legs = (dir, leg) => effects(dir).filter((e) => e.kind === 'agent' && e.leg === leg).map((e) => `${e.provider}:${e.args[e.args.indexOf('--model') + 1]}`);
const seconds = (dir) => Object.values(journal(dir).ops).filter((o) => o.op.startsWith('review.second')).map((o) => [o.op, `${o.route.provider}:${o.route.modelMap.strong}`]);
/** A bound journal with no review leg yet. */
async function bound(t, behaviour = {}) {
  const dir = world(t, [{ key: 'T1', phase: 'owner_stop', behaviour }], { routes: [CODEX_ROUTE] });
  await settle(dir);
  assert.equal(legs(dir, 'second').length, 0);
  return dir;
}

test('route override: recorded by handover, the manifest untouched; new legs follow its order; [] restores the manifest', { skip: SKIP }, async (t) => {
  const dir = await bound(t);
  const manifest = readFileSync(opts(dir).manifestPath, 'utf8');
  const routes = [route('primary', CLAUDE_B), route('second_opinion', CLAUDE_A), route('second_opinion', CODEX)];
  const r = await handover(dir, routes);
  assert.equal(r.code, 0, JSON.stringify(r.out));
  assert.deepEqual(journal(dir).review_override.routes, routes);
  assert.equal(readFileSync(opts(dir).manifestPath, 'utf8'), manifest);
  phase(dir, 'build');
  await settle(dir);
  const drive = effects(dir).find((e) => e.kind === 'drive');
  assert.equal(drive.argv[drive.argv.indexOf('--review-routes') + 1], `${CLAUDE_A},${CODEX}`, 'the first dispatch is planned over the override');
  assert.deepEqual([legs(dir, 'primary'), legs(dir, 'second')], [[CLAUDE_B], [CLAUDE_A]], 'no Codex beside an eligible alternate');
  assert.ok(journal(dir).ship_ready.T1, JSON.stringify(journal(dir).blocked));
  assert.equal((await handover(dir, [])).code, 0);
  assert.equal(journal(dir).review_override, undefined);
  assert.equal(journal(dir).review_route_changes.length, 2);
});

test('route override: a failed leg keeps its op and route; new routes take new slots, also across a second override', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { second_provider: { codex: 'fail', claude: 'fail' } } }], { routes: [CODEX_ROUTE] });
  let now = 1e12; const over = { now: () => now };
  await settle(dir, over);
  assert.deepEqual(seconds(dir), [['review.second', CODEX]]);
  await handover(dir, [route('second_opinion', CLAUDE_A), route('second_opinion', CODEX)]);
  await settle(dir, over);
  assert.deepEqual(seconds(dir), [['review.second', CODEX], ['review.second-2', CLAUDE_A]]);
  await handover(dir, [route('second_opinion', CLAUDE_B), route('second_opinion', CLAUDE_A), route('second_opinion', CODEX)]);
  await settle(dir, over);
  assert.deepEqual(seconds(dir), [['review.second', CODEX], ['review.second-2', CLAUDE_A], ['review.second-3', CLAUDE_B]]);
});

test('route override: after [] a recorded leg keeps its op and route, the manifest route takes a new slot, dropped routes are not asked again', { skip: SKIP }, async (t) => {
  const dir = await bound(t, { second_provider: { codex: 'fail', claude: 'fail' } });
  let now = 1e12; const over = { now: () => now };
  await handover(dir, [route('second_opinion', CLAUDE_A)]);
  phase(dir, 'review_owed');
  await settle(dir, over);
  assert.deepEqual(seconds(dir), [['review.second', CLAUDE_A]]);
  await handover(dir, []);
  await settle(dir, over);
  now += 3_600_000;
  await settle(dir, over);
  assert.deepEqual(seconds(dir)[1], ['review.second-2', CODEX]);
  assert.equal(legs(dir, 'second').filter((x) => x === CLAUDE_A).length, 1, 'the dropped route is not retried');
});

test('route override: a wave that never ran takes its routes before the first run', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes: [CODEX_ROUTE] });
  const file = join(dir, 'review-routes.json');
  writeFileSync(file, JSON.stringify([route('primary', CLAUDE_B), route('second_opinion', CLAUDE_A)]));
  const args = ['handover', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir, '--from', `sha256:${'0'.repeat(64)}`, '--reason', 'owner routing'];
  assert.equal((await main(args)).out.code, 'handover_refused', 'without routes there is nothing to hand over');
  const r = await main([...args, '--review-routes', file]);
  assert.equal(r.code, 0, JSON.stringify(r.out));
  await settle(dir);
  assert.deepEqual([legs(dir, 'primary'), legs(dir, 'second')], [[CLAUDE_B], [CLAUDE_A]]);
  assert.ok(journal(dir).ship_ready.T1, JSON.stringify(journal(dir).blocked));
});

const MAP = { strong: [{ provider: 'claude', model: 'claude-a' }], balanced: 'claude-b', economy: 'claude-b', inherit: 'claude-b' };
const handoverArgs = (dir) => ['handover', '--wave', opts(dir).manifestPath, '--state-dir', opts(dir).stateDir, '--from', `sha256:${'0'.repeat(64)}`, '--reason', 'owner routing'];
const jsonFile = (dir, name, v) => { writeFileSync(join(dir, name), JSON.stringify(v)); return join(dir, name); };
/** A never-run wave whose ticket names an approved DAG and has no run state. */
function unrun(t) {
  const dir = world(t, [{ key: 'T1', phase: 'owner_stop' }], { routes: [CODEX_ROUTE] });
  const manifest = JSON.parse(readFileSync(opts(dir).manifestPath, 'utf8'));
  manifest.tickets[0].dag = 'dag.json';
  writeFileSync(opts(dir).manifestPath, JSON.stringify(manifest));
  const wt = manifest.tickets[0].worktree, plan = join(wt, manifest.tickets[0].plan);
  mkdirSync(dirname(plan), { recursive: true });
  writeFileSync(plan, 'plan');
  writeFileSync(join(wt, 'dag.json'), JSON.stringify({ config: { provider: 'codex' } }));
  return dir;
}

test('route handover: a model map given before any run state is kept and passed to that run\'s init', { skip: SKIP }, async (t) => {
  const dir = unrun(t);
  const bad = await main([...handoverArgs(dir), '--model-map', jsonFile(dir, 'bad.json', { nonsense: 'x' })]);
  assert.equal(bad.out.code, 'handover_refused', JSON.stringify(bad.out));
  const r = await main([...handoverArgs(dir), '--model-map', jsonFile(dir, 'map.json', MAP)]);
  assert.deepEqual([r.code, r.out.model_map_pending], [0, ['T1']], JSON.stringify(r.out));
  // one tick (this `next` asks for init forever), then wait for what it launched
  await tick(opts(dir), worldDeps(dir, { next: async () => ({ action: 'run', phase: 'X', command: { script: 'run-engine.mjs', cmd: 'init', flags: {} }, facts: {} }) }));
  for (let n = 0; n < 600 && !effects(dir).some((e) => e.kind === 'init'); n++) await new Promise((ok) => setTimeout(ok, 50));
  const { argv } = effects(dir).find((e) => e.kind === 'init');
  assert.deepEqual(JSON.parse(argv[argv.indexOf('--model-map') + 1]), MAP);
});

test('route handover: init applies the handed-over model map to the run, not to the approved DAG', (t) => {
  const fx = fixture(t, { commit: true });
  const dag = readFileSync(fx.dagFile, 'utf8');
  const r = fx.cli('init', { dag: fx.dagFile, 'model-map': JSON.stringify(MAP) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const S = fx.readState();
  assert.deepEqual(S.config.modelMap, MAP);
  assert.equal(S.events.filter((e) => e.type === 'MODEL_ROUTES').length, 1);
  assert.equal(readFileSync(fx.dagFile, 'utf8'), dag);
});

test('route handover: routes set before the first run are not applied to a changed manifest', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed' }], { routes: [CODEX_ROUTE] });
  assert.equal((await main([...handoverArgs(dir), '--review-routes', jsonFile(dir, 'routes.json', [route('second_opinion', CLAUDE_A)])])).code, 0);
  writeFileSync(opts(dir).manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(opts(dir).manifestPath, 'utf8')), heavy_slots: 7 }));
  const r = await tick(opts(dir), worldDeps(dir));
  assert.equal(r.out.code, 'route_handover_stale', JSON.stringify(r.out));
  assert.deepEqual([journal(dir).binding, effects(dir).length], [null, 0]);
});

test('optional confirmation: still no second opinion after a refused attempt that had none', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'confirmation_owed', behaviour: { 'gate review': 'refuse_contract_once' } }], { routes: [CODEX_ROUTE] });
  phase(dir, 'confirmation_owed', { nodes: {} });
  let now = 1e12;
  await settle(dir, { now: () => now });
  now += 3_600_000;
  await settle(dir, { now: () => now });
  assert.equal(legs(dir, 'primary').length, 2);
  assert.equal(legs(dir, 'second').length, 0);
  assert.ok(journal(dir).ship_ready.T1, JSON.stringify(journal(dir).blocked));
});

test('route override: the refused first-preference second opinion is not called a fallback', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { 'gate review': 'refuse_claude_second', second_provider: { codex: 'fail' } } }], { routes: [CODEX_ROUTE] });
  let now = 1e12; const over = { now: () => now };
  await settle(dir, over);
  await handover(dir, [route('second_opinion', CLAUDE_A)]);
  const r = await settle(dir, over);
  assert.deepEqual(seconds(dir)[1], ['review.second-2', CLAUDE_A]);
  assert.equal(r.out.tickets.T1.parked, 'gate_refused', JSON.stringify(r.out.tickets.T1));
});

test('planning challenge under an override: the first untried route from the defender, whatever the attempt count', () => {
  const pool = [route('plan_challenger', CLAUDE_B), route('plan_challenger', CLAUDE_A)];
  const op = (id) => ({ route: { provider: id.split(':')[0], modelMap: { strong: id.split(':')[1] } } }); // as journaled
  assert.equal(firstUntried(pool, 0, [op(CODEX)]).model, 'claude-b', 'an attempt made before the override skips nothing');
  assert.equal(firstUntried(pool.slice(0, 1), 0, [op(CODEX)]).model, 'claude-b');
  assert.equal(firstUntried(pool, 1, []).model, 'claude-a', 'the defender of the findings first');
  assert.equal(firstUntried(pool, 0, [op(CLAUDE_B)]).model, 'claude-a');
  assert.equal(firstUntried(pool, 0, [op(CLAUDE_A), op(CLAUDE_B)]), undefined, 'all tried: the usual pacing applies');
});

test('route handover: a ticket with no run state and no DAG does not block the model map of a bound wave, and is named', { skip: SKIP }, async (t) => {
  const dir = await bound(t);
  writeFileSync(journalFile(dir), JSON.stringify({ ...journal(dir), wave_stop: { at: 1 } }));
  const r = await main([...handoverArgs(dir), '--model-map', jsonFile(dir, 'map.json', MAP)]);
  assert.equal(r.code, 0, JSON.stringify(r.out));
  assert.deepEqual(r.out.model_map_unchecked.map((x) => x.ticket), ['T1']);
});

test('route override: a usable recorded second opinion stands; no second reviewer is asked beside it', { skip: SKIP }, async (t) => {
  const dir = world(t, [{ key: 'T1', phase: 'review_owed', behaviour: { fail_primary: 'once' } }], { routes: [CODEX_ROUTE] });
  let now = 1e12; const over = { now: () => now };
  await settle(dir, over);
  await handover(dir, [route('second_opinion', CLAUDE_A), route('second_opinion', CODEX)]);
  now += 61_000;
  await settle(dir, over);
  assert.deepEqual(legs(dir, 'second').map((x) => x.split(':')[0]), ['codex']); // the codex argv names its model differently
  assert.equal(journal(dir).ops['rtest:T1:review:rx-1'].second_opinion, CODEX);
});

test('route override: a route list the wave would refuse is refused and nothing is recorded', { skip: SKIP }, async (t) => {
  const dir = await bound(t);
  for (const bad of [{}, [route('rca', CLAUDE_A)], [route('primary', 'nobody:x')], [route('primary', CLAUDE_A), route('primary', CLAUDE_A)]]) {
    const r = await handover(dir, bad);
    assert.equal(r.out.code, 'handover_refused', JSON.stringify(r.out));
    assert.equal(journal(dir).review_override, undefined);
  }
});

test('optional confirmation launches no second opinion; a risky repair still does', { skip: SKIP }, async (t) => {
  for (const [nodes, chain, expected] of [
    [{}, [], 0],
    [{ n: { risk: ['security'], reads: [], writes: ['src/a.txt'] } }, [{ review_execution: 'rx-1', kind: 'repair', write_set: ['src/a.txt'] }], 1],
  ]) {
    const dir = world(t, [{ key: 'T1', phase: 'confirmation_owed' }], { routes: [CODEX_ROUTE] });
    phase(dir, 'confirmation_owed', { nodes, review_chain: chain });
    await settle(dir);
    assert.equal(legs(dir, 'primary').length, 1);
    assert.equal(legs(dir, 'second').length, expected);
    assert.ok(journal(dir).ship_ready.T1, JSON.stringify(journal(dir).blocked));
  }
});
