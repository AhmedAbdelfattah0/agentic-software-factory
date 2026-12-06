/**
 * ASTF-133 (BRD 7.4, Product Owner 2026-12-03: no waivers): the retired authority events. Pure units, no engine CLI,
 * no git, no clock (the last test reads the skills tree). Assertions are on codes, ids and events, never on message text.
 * The behavioural engine-level twins live with their gates: run-engine-units.test.mjs (unit clear),
 * run-engine-security.test.mjs and gate-security.test.mjs (security waiver), engine-test-kinds-io.test.mjs [P4r-13] and
 * engine-test-kinds.test.mjs [R5]/[R17] (test-kind waiver).
 *
 * ============================ CONTRACT ============================
 * run-state.mjs RETIRED_AUTHORITY_EVENTS lists the three retired events, the ONE place that names them. A legacy line
 *   stays parseable and is IGNORED: observeAuthority classifies none (trusted or untrusted), so nothing can honour one,
 *   and the verdict is the one without it. They stay in AUTHORITY_EVENTS, so every guard still refuses them: a worker
 *   append is never exempt (carrier ownership), the supervisor journal never records one.
 * engine-authority.mjs exports no waiver reader; run-engine.mjs has no clear command.
 * No skill file names a retired event, command or reader outside that one definition.
 * ==================================================================
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as A from './engine-authority.mjs';
import * as R from './run-state.mjs';
import { assertNoAuthority } from './supervisor-journal.mjs';
import { main } from './run-engine.mjs';

const J = JSON.stringify;
const RUN = 'run-1', DIGEST = 'sha256:' + 'a'.repeat(64);
const RETIRED = R.RETIRED_AUTHORITY_EVENTS;
const plan = (events) => `# Plan\n\n${R.BEGIN}\n${events.map(R.eventLine).join('\n')}\n${R.END}\n`;
const START = { run_id: RUN, event: 'START', timestamp: '2026-11-18T00:00:00Z', approved_plan_digest: DIGEST };
/** Each retired event exactly as an older engine honoured it: this run, owner-signed, with a reason. */
const legacy = (event) => ({ run_id: RUN, event, authorized_by: 'owner', reason: 'legacy', unit: 'u', predecessor: 'u@1', boundary: 'b', control: 'VAPT-API-01',
  candidate: 'c1', policy_version: 2, requirement: 'kind:race', plan_digest: DIGEST });
const lines = (S) => [...(S.authority?.trusted ?? []), ...(S.authority?.untrusted ?? []).map(u => u.line)].map(l => JSON.parse(l).event);

test('ASTF-133 the retired list: three events, frozen, still in AUTHORITY_EVENTS, never honoured', () => {
  assert.equal(RETIRED.length, 3);
  assert.ok(Object.isFrozen(RETIRED));
  for (const e of RETIRED) assert.ok(R.AUTHORITY_EVENTS.includes(e), e);
  assert.deepEqual(R.HONOURED_AUTHORITY_EVENTS, ['START', 'DAG_BOUND', 'RETRY', 'SECURITY_ADDENDUM']);
  assert.deepEqual(R.AUTHORITY_EVENTS, [...R.HONOURED_AUTHORITY_EVENTS, ...RETIRED]);
});

test('ASTF-133 (a): observeAuthority classifies no legacy line, quiescent or tainted; honoured lines are classified as before', () => {
  for (const event of RETIRED) {
    const quiet = { run_id: RUN, plan_digest: DIGEST, attempts: [] };
    A.observeAuthority(quiet, plan([START, legacy(event)]), () => false);
    assert.deepEqual(lines(quiet), ['START'], `${event}: quiescent`);
    const live = { run_id: RUN, plan_digest: DIGEST, attempts: [] };
    A.observeAuthority(live, plan([START]), () => true);
    live.attempts.push({ id: 'att-1', status: 'running', pgid: 4242 });
    A.observeAuthority(live, plan([START, legacy(event), { run_id: RUN, event: 'RETRY', review_execution: 'rx-1', predecessor: 'rx-0', authorized_by: 'owner' }]), () => true);
    assert.deepEqual(lines(live), ['START', 'RETRY'], `${event}: tainted (only the honoured RETRY lands in untrusted)`);
    assert.equal(live.authority.untrusted.length, 1);
  }
});

test('ASTF-133 (a): a legacy line already in a stored state authorizes nothing and never crashes a reader', () => {
  const S = { run_id: RUN, plan_digest: DIGEST, config: { securityPolicy: 2, controlCoverage: [{ boundary: 'b', control: 'VAPT-API-01', node: 'api', specs: [{ file: 'spec/x.test.mjs', name: 'n' }] }] },
    nodes: { api: { id: 'api', writes: ['spec'] } }, authority: { through: 0, trusted: RETIRED.map(e => J(legacy(e))), untrusted: RETIRED.map(e => ({ line: J(legacy(e)), seq: 1 })) } };
  const none = A.securityEvents({ ...S, authority: { through: 0, trusted: [], untrusted: [] } });
  assert.deepEqual(A.securityEvents(S), none, 'no security field derives from a legacy line');
  assert.deepEqual(Object.keys(A).filter(k => /waiver/i.test(k)), [], 'no waiver reader or budget is exported');
  for (const e of RETIRED) assert.deepEqual(A.trustedEvents(S, e).length, 1, `${e} stays parseable (it is still in the stored list)`);
});

test('ASTF-133: every guard still refuses a retired line (worker append, supervisor journal); a NOTE twin passes', () => {
  const before = plan([START]);
  const add = (line) => before.replace(R.END, line + '\n' + R.END);
  assert.equal(R.workerRunStateAppend(before, add(J({ event: 'NOTE' }))), true, 'the twin: a NOTE is exempt');
  for (const e of RETIRED) {
    assert.equal(R.workerRunStateAppend(before, add(J(legacy(e)))), false, `${e}: a worker append is never exempt`);
    assert.throws(() => assertNoAuthority({ event: e }), (x) => x.code === 'authority_refused', e);
  }
  assert.doesNotThrow(() => assertNoAuthority({ event: 'NOTE' }));
});

test('ASTF-133 (b): the clear command is unknown', async () => {
  const cmd = 'clear' + '-unit';
  await assert.rejects(main([cmd, '--repo', '/nonexistent', '--ticket', 'T-1', '--run-id', 'run-1', '--unit', 'u']), new RegExp(`unknown command ${cmd}`));
});

test('ASTF-133 (e): no skill file names a retired event, command or reader outside its one definition in run-state.mjs', () => {
  const SKILLS = fileURLToPath(new URL('../../', import.meta.url));
  // assembled from fragments so this file names none of them (the pattern would otherwise match itself)
  const RE = new RegExp([['clear', '-unit'], ['clear', 'Unit'], ['UNIT_', 'CLEAR'], ['unit_', 'clear_'], ['SECURITY_', 'WAIVER'], ['TEST_KIND_', 'WAIVER'],
    ['waiver', 'State'], ['testKind', 'Waivers']].map(p => p.join('')).join('|'));
  const DEFINITION = `export const RETIRED_AUTHORITY_EVENTS = Object.freeze([${RETIRED.map(e => `'${e}'`).join(', ')}]);`;
  const hits = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '.git') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      if (!/\.(m?js|md|json|sh|ya?ml|txt)$/.test(name)) continue;
      readFileSync(p, 'utf8').split(/\r?\n/).forEach((l, i) => {
        if (!l.match(RE)) return;
        if (relative(SKILLS, p).split('\\').join('/') === 'ship-ticket/scripts/run-state.mjs' && l === DEFINITION) return;
        hits.push(`${relative(SKILLS, p)}:${i + 1}: ${l.trim().slice(0, 120)}`);
      });
    }
  };
  walk(SKILLS);
  assert.deepEqual(hits, []);
  assert.ok(readFileSync(join(SKILLS, 'ship-ticket/scripts/run-state.mjs'), 'utf8').split(/\r?\n/).includes(DEFINITION), 'the one definition exists');
});
