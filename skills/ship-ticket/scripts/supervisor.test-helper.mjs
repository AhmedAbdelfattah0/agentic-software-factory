/**
 * Test world of supervisor.test.mjs (PR-5). Fake providers only: no real engine run, launchd, network or Docker.
 *
 * A world is a directory: `world.json` (tickets + behaviour), one fake engine state per ticket (`state/<key>.json`), an
 * `effects.jsonl` log every fake effect appends to, and `clock` (virtual nanoseconds of the test deadline clock). The fake
 * engine (`fake-engine.cjs`) and the fake agent CLI (`fake-agent.cjs`) run as REAL processes under the REAL durable
 * launcher (engine-io startLauncher: own process group, release byte, envelope), so session loss, kill -9 and detached
 * survival are real; only what they do is fake.
 *
 * Fake engine state machine (phase): build -> (drive) review_owed -> (gate review original) PASS: ship_owed | FAIL: repair_owed
 * -> (drive) confirmation_owed -> (gate review confirmation) PASS: ship_owed | FAIL: confirmation_fail; ship_owed ->
 * (gate ship-ready) published -> owner_publish. The fake `gate review` keeps the real gate's one-record-per-execution and
 * repair-brief (`repair_prompt_missing`) rules and its unknown-field `bad_input` refusal; behaviour `lock` makes a command
 * fail as the engine does under a held run lock (exit 1, nothing recorded). Other phases: owner_stop (run_mismatch), terminal (review_terminal).
 * PR-5b behaviours: `refuse_noevent` (a gate prints a refusal the engine records no event for); for the fake agent,
 * `second_provider: { <provider>: 'fail' | 'usage_limit' | 'hang' }` (that second-opinion route is unavailable) and
 * `report_model: { <leg>: <model> }` (the claude output names the model it served, as `modelUsage` does).
 *
 * CLI (the crash tests): node supervisor.test-helper.mjs tick|sweep <worldDir> [<boundary>:<n> kill|hang]
 *   kill: SIGKILL itself at the n-th hit of that boundary; hang: never resolve there (the journal lock stays held).
 */
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { groupAlive, startLauncher } from './engine-io.mjs';
import { tick, sweep, admittedCommand, HOST_ADMIT } from './supervisor.mjs';
import { manifestDigest } from './wave.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const WAVE_ID = 'W-S';
export const BOOT = '00000000-0000-4000-8000-000000000001';

// Fake engine: one engine command; logs the effect, advances the fake state, prints a drive-like JSON.
const FAKE_ENGINE = String.raw`'use strict';
const fs = require('node:fs'), path = require('node:path');
const a = process.argv.slice(2);
const W = process.env.SUP_WORLD;
const flag = (k) => a[a.indexOf('--' + k) + 1];
const sub = a[1] === 'gate' ? 'gate ' + a[2] : a[1];
const key = flag('ticket');
const world = JSON.parse(fs.readFileSync(path.join(W, 'world.json'), 'utf8'));
const beh = (world.behaviour[key] || {})[sub];
fs.appendFileSync(path.join(W, 'effects.jsonl'), JSON.stringify({ kind: sub, ticket: key, pid: process.pid, argv: a,
  ...(sub === 'gate review' ? (() => { const i = JSON.parse(fs.readFileSync(flag('input'), 'utf8')); return { review_kind: i.kind, rx: i.review_execution }; })() : {}) }) + '\n');
if (beh === 'hang') { setTimeout(() => {}, 9e5); return; }
// ASTF-148: a wrapped command runs in its own detached group (host-admit): a hang that leaves a detached child behind
if (beh === 'hang_detached') { const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 9e5)'], { detached: true, stdio: 'ignore' }); fs.writeFileSync(path.join(W, 'detached-' + key + '.pid'), String(c.pid)); c.unref(); setTimeout(() => {}, 9e5); return; }
if (beh === 'held') process.exit(75);
// an engine-side gate refusal that writes no engine event (worktree_mismatch, no_state, lock_foreign_host, binding drift ...)
if (beh === 'refuse_noevent') { process.stdout.write(JSON.stringify({ gate: a[2], ok: false, code: 'worktree_mismatch' })); process.exit(2); }
if (beh === 'lock') { process.stderr.write('run-engine: lock_held'); process.exit(1); } // the engine refused before doing anything
// ASTF-218: a drive that prints its status (every route unavailable) and ends, recording nothing
if (beh === 'route_wait') { process.stdout.write(JSON.stringify({ schema: 'ship-ticket-engine-status-v1', ticket: key, outcome: 'judgment', judgments: [{ code: 'route_unavailable', reason: 'retry_after_ms=600000' }] })); process.exit(2); }
if (beh === 'lock_once') { const f = path.join(W, 'lock_once-' + key); if (!fs.existsSync(f)) { fs.writeFileSync(f, '1'); process.stderr.write('run-engine: lock_held'); process.exit(1); } }
// D9: an older engine's drive that stopped on a judgment list (behaviour { drive: { judgments_once: [...] } }) printed it and
// moved nothing (no dispatch, no seq): only the first drive does it, later drives run normally
if (sub === 'drive' && beh && Array.isArray(beh.judgments_once)) { const f = path.join(W, 'judged_once-' + key); if (!fs.existsSync(f)) {
  fs.writeFileSync(f, '1'); const S0 = JSON.parse(fs.readFileSync(path.join(W, 'state', key + '.json'), 'utf8'));
  process.stdout.write(JSON.stringify({ schema: 'ship-ticket-engine-status-v1', ticket: key, outcome: 'judgment', judgments: beh.judgments_once, seq: S0.seq })); process.exit(2); } }
if (beh === 'linger') require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 9e5)'], { stdio: 'ignore' }).unref();
// D10: a lingering descendant AND no valid result (the engine refused before doing anything): the strict path stays.
if (beh === 'linger_lock') { require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 9e5)'], { stdio: 'ignore' }).unref(); process.stderr.write('run-engine: lock_held'); process.exit(1); }
const sf = path.join(W, 'state', key + '.json');
const S = JSON.parse(fs.readFileSync(sf, 'utf8'));
const save = () => { fs.writeFileSync(sf + '.tmp', JSON.stringify(S)); fs.renameSync(sf + '.tmp', sf); };
const note = (e) => { S.seq += 1; S.events.push({ seq: S.seq, ...e }); };
if (sub === 'gate review') {
  // the real gate's rules that matter here: one record per execution; an accepted FAIL that opens a repair needs its brief
  const input = JSON.parse(fs.readFileSync(flag('input'), 'utf8'));
  const refuse = (code) => { note({ type: 'GATE', gate: 'review', ok: false, code }); save(); process.stdout.write(JSON.stringify({ gate: 'review', ok: false, code })); process.exit(2); };
  const extra = Object.keys(input).filter((k) => !['review_execution', 'kind', 'primary', 'second_opinion', 'reconciliation', 'repair_prompt_file', 'reviewed_merge_base'].includes(k));
  if (extra.length) { process.stderr.write('run-engine: bad_input: unknown input field(s) ' + extra.join(',')); process.exit(1); }
  if (S.review_chain.some((r) => r.review_execution === input.review_execution && r.kind === input.kind)) refuse('chain_broken');
  // the real gate refuses a same-provider second opinion when a builder ran on that provider's unresolved default model
  if (beh === 'refuse_contract_once' && !S.refused_once) { S.refused_once = true; refuse('incomplete_contract'); }
  if (beh === 'refuse_claude_second' && /^claude:/.test(input.second_opinion?.reviewer_identity || '')) refuse('reviewer_is_builder');
  // ASTF-139: the real gate owes the second opinion unless the run's stored classification is explicit low + STANDARD
  const cls = S.classification;
  if (input.kind === 'original' && !input.second_opinion && !(cls && cls.complexity === 'low' && cls.severity === 'STANDARD')) refuse('missing_second_opinion');
  const outcome = input.primary.outcome;
  const fixes = (input.reconciliation?.dispositions || []).filter((d) => d.disposition === 'fix').map((d) => d.finding_id);
  if (input.kind === 'original' && outcome === 'FAIL' && fixes.length) {
    const b = input.repair_prompt_file;
    if (!(typeof b === 'string' && path.isAbsolute(b) && fs.existsSync(b) && fs.statSync(b).isFile())) refuse('repair_prompt_missing');
  }
  // ASTF-136: the real gate records each fix finding with its paths (the recurrence key is derived from them), and a FAIL confirmation the keys it did not confirm
  const fixed = (input.primary.findings || []).filter((f) => fixes.includes(f.id)).map((f) => ({ id: f.id, paths: [f.path], disposition: 'fix', approach: 'fix it' }));
  const rejected = (input.reconciliation?.dispositions || []).filter((d) => /^reject/.test(d.disposition)).map((d) => ({ id: d.finding_id, source: d.source, paths: [], disposition: d.disposition }));
  S.review_chain.push({ review_execution: input.review_execution, kind: input.kind, outcome, ...(outcome === 'FAIL' ? { fix_findings: fixes } : {}),
    ...(input.kind === 'original' ? { findings: [...fixed, ...rejected] } : outcome === 'FAIL' ? { finding_keys: (S.review_chain.find((r) => r.review_execution === input.review_execution && r.kind === 'original')?.findings || []).map((f) => input.review_execution + ':' + f.id) } : {}) });
  S.phase = outcome === 'PASS' ? 'ship_owed' : input.kind === 'original' ? 'repair_owed' : 'confirmation_fail';
  note({ type: 'GATE', gate: 'review', ok: true, code: 'review_accepted' });
  save();
  process.stdout.write(JSON.stringify({ gate: 'review', ok: true, code: 'review_accepted' }));
  return;
}
const next = { build: 'review_owed', repair_owed: 'confirmation_owed', ship_owed: 'published' };
// ASTF-156: a corrected candidate (a CI correction's deviation) becomes the reviewed, proven and SHIP_READY one at ship-ready
if (sub === 'gate ship-ready' && S.next_candidate) {
  const X = S.next_candidate; delete S.next_candidate; delete S.dev_review;
  const last = S.review_chain[S.review_chain.length - 1];
  Object.assign(last, { candidate_id: X, second_opinion_route: 'codex', second_opinion_outcome: 'PASS', deviations_reviewed: (S.deviations || []).map((d) => d.id) });
  // as the real engine: the proof of the corrected candidate runs against the same named base (merge-base(HEAD, config.base) is still the
  // fork point after the follow-up commit), so the proof inputs the run recorded stay
  S.freeze = { candidate: X, ...(S.freeze?.merge_base ? { merge_base: S.freeze.merge_base } : {}) }; S.local_proof = { candidate_id: X, commands: [{ name: 'test', result: 'pass', exit_code: 0 }], ...(S.local_proof?.inputs ? { inputs: S.local_proof.inputs } : {}) };
  S.ship_ready = { ...(S.ship_ready || {}), candidate_id: X };
}
if (sub === 'drive' && S.phase === 'repair_owed') S.review_chain.push({ review_execution: 'rx-1', kind: 'repair' });
if (next[S.phase]) S.phase = next[S.phase];
note({ type: sub === 'drive' ? 'DISPATCH' : 'GATE', ...(sub === 'drive' ? {} : { gate: a[2], ok: true, code: 'ok' }) });
save();
process.stdout.write(JSON.stringify(sub === 'drive' ? { schema: 'ship-ticket-engine-status-v1', ticket: key, outcome: 'done', seq: S.seq } : { gate: a[2], ok: true, code: 'ok' }));
`;

// Fake agent CLI: argv after the script is the routed provider argv (logged); the prompt on stdin names the leg.
const FAKE_AGENT = String.raw`'use strict';
const fs = require('node:fs'), path = require('node:path');
const W = process.env.SUP_WORLD;
const reversed = (o) => (Array.isArray(o) ? o.map(reversed) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).reverse().map(([k, v]) => [k, reversed(v)])) : o);
const [provider, ...args] = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  const key = /ticket (\S+?),/.exec(prompt)?.[1] || /analysis: (\S+)/.exec(prompt)?.[1];
  const leg = /leg (\w+)/.exec(prompt)?.[1] || (/root-cause/.test(prompt) ? 'rca' : 'unknown');
  const kind = /# ship-ticket (\w+) review/.exec(prompt)?.[1] || null;
  const world = JSON.parse(fs.readFileSync(path.join(W, 'world.json'), 'utf8'));
  const beh = world.behaviour[key] || {};
  fs.appendFileSync(path.join(W, 'effects.jsonl'), JSON.stringify({ kind: 'agent', leg, review_kind: kind, ticket: key, provider, args, pid: process.pid }) + '\n');
  const finish = () => {
    let out;
    const outcome = (beh.outcomes || {})[kind] || 'PASS';
    if (leg === 'primary') { out = { reviewer_identity: 'primary-' + provider, candidate_id: 'cand', outcome, findings: outcome === 'FAIL' ? [{ id: 'f1', path: 'src/a.txt', fix: 'patch it' }] : [] }; fs.writeFileSync(path.join(W, 'primary-' + key + '-' + kind + '.json'), JSON.stringify(out)); }
    else if (leg === 'second') { // ASTF-140: by default the second reviewer agrees (PASS); beh.dispute gives it a finding of its own at another place, so the targeted
      // exchange runs; beh.second_outcomes[kind] = 'FAIL' gives it the SAME finding as the primary (agreement); with beh.second_other the same file but another claim (a dispute)
      const asked = (beh.second_outcomes || {})[kind];
      const so = asked || (kind === 'original' && beh.dispute ? 'FAIL' : 'PASS');
      out = { route: provider, reviewer_identity: 'second-' + provider, candidate_id: 'cand', findings: so === 'FAIL' ? [{ id: 's1', path: asked && !beh.second_other ? 'src/a.txt' : 'src/b.txt', fix: beh.second_other ? 'rename the API instead' : 'patch it' }] : [], overflow: false, outcome: so };
    }
    else if (leg === 'reconcile') { // ASTF-140: a targeted exchange: the prompt names the disputed findings, the answer decides exactly those
      const rx = /review_execution (\S+?)[,)]/.exec(prompt)[1];
      const disputed = JSON.parse(/Disputed findings: (.*)/.exec(prompt)[1]);
      fs.appendFileSync(path.join(W, 'disputed.jsonl'), JSON.stringify({ ticket: key, ids: disputed.map((d) => d.id) }) + '\n');
      const dispositions = beh.omit ? [] : disputed.map((f) => (beh.reject || (f.source !== 'primary') ? { finding_id: f.id, source: f.source, disposition: 'reject \u2014 factually wrong', evidence: 'src/a.txt line 1 shows the guard exists' } : { finding_id: f.id, source: f.source, disposition: 'fix', approach: 'fix it' }));
      out = beh.tamper ? { kind, review_execution: rx, primary: { reviewer_identity: 'forged', outcome: 'PASS' }, reconciliation: { dispositions } }
        : { reconciliation: { dispositions }, ...(beh.reorder ? { primary: reversed({ ...JSON.parse(fs.readFileSync(path.join(W, 'primary-' + key + '-' + kind + '.json'), 'utf8')), reviewer_identity: provider + ':' + args[args.indexOf('--model') + 1] }) } : {}), ...(beh.extra_key ? { notes: 'x' } : {}) };
    } else if (leg === 'rca') out = beh.rca || { hypothesis: 'h', evidence: [], differs: '', path: 'blocked' };
    // ASTF-156: the CI diagnosis answers the k-th entry of beh.ci_diagnosis, k = the earlier corrected attempts the prompt shows (each
    // with its "head"); repeats: '@first' names the first candidate identity the prompt shows
    // (beh.ci_diagnosis_seq: one entry per call, in order, whatever the prompt)
    else if (leg === 'ci_diagnosis') {
      const k = (prompt.match(/"head":"[0-9a-f]{40}"/g) || []).length;
      if (beh.ci_diagnosis_seq) { const f = path.join(W, 'diag-calls-' + key); const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0; fs.writeFileSync(f, String(n + 1)); out = beh.ci_diagnosis_seq[n]; }
      else out = [].concat(beh.ci_diagnosis || [])[k] || { class: 'external', cause: 'unknown' };
      if (out && out.repeats === '@first') out = { ...out, repeats: (/"identity":"([^"]+)"/.exec(prompt) || [])[1] };
    }
    const once = (tag) => { const f = path.join(W, 'failonce-' + tag); if (fs.existsSync(f)) return false; fs.writeFileSync(f, '1'); return true; }; // ASTF-147: fails the FIRST time only
    if (beh['fail_' + leg] === 'once' ? once(key + '-' + leg) : beh['fail_' + leg]) process.exit(3);
    const sp = leg === 'second' ? (beh.second_provider || {})[provider] : undefined; // a second-opinion route that is unavailable
    if (sp === 'fail' || (sp === 'fail_once' && once(key + '-second-' + provider))) process.exit(3);
    if (sp === 'usage_limit') { process.stdout.write(JSON.stringify({ type: 'error', message: 'usage limit reached' }) + '\n'); return; }
    // each provider's real final-message shape (worker-report.mjs finalMessage parses them)
    process.stdout.write(provider === 'codex' ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(out) } }) + '\n'
      : JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(out), ...((beh.report_model || {})[leg] ? { usage: { input_tokens: 1 }, modelUsage: Object.fromEntries([].concat(beh.report_model[leg]).map((m) => [m, { inputTokens: 1 }])) } : {}) }));
  };
  const slow = leg === 'second' && (beh.second_provider || {})[provider] === 'hang' ? 'hang' : (beh.slow || {})[leg];
  if (slow === 'hang') setTimeout(() => {}, 9e5); else setTimeout(finish, slow || 0);
});
`;

/** The default approved review routes of a world: one second-opinion route (the owner's configuration, not the engine's). */
export const CODEX_ROUTE = Object.freeze({ role: 'second_opinion', provider: 'codex', model: 'codex-strong-5' });
export const FABLE_ROUTE = Object.freeze({ role: 'second_opinion', provider: 'claude', model: 'claude-fable-5' });

/** Create a world: tickets [{ key, deps?, phase?, behaviour?, resources? }]; `routes` = the manifest's review_routes; `publication` (PR-6a). Returns { dir, manifest }. */
export function makeWorld(dir, tickets, { merge_strategy, routes = [CODEX_ROUTE], publication, slots, deployment } = {}) {
  mkdirSync(join(dir, 'state'), { recursive: true });
  mkdirSync(join(dir, 'runs'), { recursive: true });
  writeFileSync(join(dir, 'fake-engine.cjs'), FAKE_ENGINE);
  writeFileSync(join(dir, 'fake-agent.cjs'), FAKE_AGENT);
  writeFileSync(join(dir, 'effects.jsonl'), '');
  writeFileSync(join(dir, 'clock'), '1000000000');
  const manifest = { schema: merge_strategy === 'automatic' ? 'ship-ticket-wave-v2' : 'ship-ticket-wave-v1', wave_id: WAVE_ID, endpoint: 'SHIP_READY', heavy_slots: slots ?? Math.max(1, tickets.length), ...(merge_strategy ? { merge_strategy } : {}),
    ...(routes ? { review_routes: routes } : {}), ...(publication ? { publication } : {}), ...(deployment ? { deployment } : {}),
    tickets: tickets.map((t) => ({ key: t.key, plan: `.specs/plans/${t.key}.md`, run_id: `run-${t.key}`, worktree: join(dir, 'wt', t.key), branch: `feat/${t.key}`, deps: t.deps ?? [], dep_mode: 'merged', resources: t.resources ?? [], ...(t.wave ? { wave: t.wave } : {}), ...(t.owns ? { owns: t.owns } : {}), ...(t.owner_required ? { owner_required: true } : {}) })) };
  for (const t of manifest.tickets) mkdirSync(t.worktree, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'world.json'), JSON.stringify({ behaviour: Object.fromEntries(tickets.map((t) => [t.key, t.behaviour ?? {}])) }));
  for (const t of tickets) writeState(dir, t.key, { seq: 1, events: [], phase: t.phase ?? 'build', review_chain: t.chain ?? [], durable: true,
    config: { provider: 'claude', modelMap: { strong: 'claude-strong-x', inherit: 'claude-inherit-x' } } });
  return { dir, manifest };
}
export const readState = (dir, key) => JSON.parse(readFileSync(join(dir, 'state', `${key}.json`), 'utf8'));
export const writeState = (dir, key, S) => writeFileSync(join(dir, 'state', `${key}.json`), JSON.stringify(S));
export const effects = (dir) => readFileSync(join(dir, 'effects.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
export const setClock = (dir, ns) => writeFileSync(join(dir, 'clock'), String(ns));
export const worldClock = (dir) => ({ bootId: BOOT, nowNs: () => BigInt(readFileSync(join(dir, 'clock'), 'utf8').trim()) });

/** The fake engine's `next`: a NextStep-shaped object from the fake phase. */
function fakeNext(dir, t) {
  const S = readState(dir, t.key);
  const cmd = (c, input) => ({ script: 'run-engine.mjs', cmd: c, flags: {}, ...(input ? { input } : {}) });
  const go = (action, c, input, extra = {}) => ({ action, phase: 'X', command: cmd(c, input), facts: { candidate_id: 'cand', excluded_reviewers: S.builders ?? [] }, ...extra });
  const stop = (code, cls) => ({ action: 'stop', phase: 'X', command: null, code, stop_class: cls, reason: code, facts: {} });
  switch (S.phase) {
    case 'build': return go('run', 'drive');
    // ASTF-156: a recorded deviation names its own fresh original (the engine's `next` facts.deviation_review), no RETRY
    case 'review_owed': return S.dev_review ? { ...go('dispatch', 'gate review', { kind: 'original', review_execution: S.dev_review }), facts: { candidate_id: 'cand', excluded_reviewers: S.builders ?? [], deviation_review: true } } : go('dispatch', 'gate review');
    case 'repair_owed': return go('run', 'drive');
    case 'confirmation_owed': return go('dispatch', 'gate review', { kind: 'confirmation', review_execution: 'rx-1' });
    case 'ship_owed': return go('run', 'gate ship-ready', {});
    case 'published': return stop('owner_publish', 'owner');
    // ASTF-143: SHIP_READY evidence the supervisor never saw driven: the engine names a settle drive (acceptance_unknown)
    case 'accept_unknown': return { ...stop('acceptance_unknown', 'unknown'), facts: { settle_with: { cmd: 'drive' } } };
    case 'confirmation_fail': return stop('confirmation_fail', 'owner');
    case 'owner_stop': return stop('run_mismatch', 'owner');
    case 'terminal': return stop('review_terminal', 'owner');
    case 'judgment': return stop('node_failed', 'judgment');
    default: return stop('unknown_phase', 'unknown');
  }
}

/** Deps of a supervisor over world `dir`; `over` replaces any of them. */
/** ASTF-198: a launcher that could not sweep (an unreadable process table): what the supervisor does with a leftover it cannot own. */
export const unswept = (a) => startLauncher({ ...a, spec: { ...a.spec, sweep: false } });
export function worldDeps(dir, over = {}) {
  const manifestPath = join(dir, 'manifest.json');
  const text = readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(text);
  const digest = manifestDigest(text); // the real digest of the manifest bytes: any edit (a route list included) moves it
  return {
    verifyWave: () => ({ ok: true, digest }),
    readManifest: () => ({ ok: true, manifest, digest, problems: [] }),
    // ASTF-143: a test sets one ticket's engine-derived state with `ticket-state-<key>.json` (a crashed child tick reads it too)
    readTicket: (t) => (existsSync(join(dir, `ticket-state-${t.key}.json`)) ? JSON.parse(readFileSync(join(dir, `ticket-state-${t.key}.json`), 'utf8')) : { state: 'pending', reason: 'resumable' }),
    // ASTF-142: the fake worktrees are not repositories; the world stacks every dependent on its merged dependencies unless a
    // test removes that (`unstacked-<key>`: the dependent's branch does not yet hold its dependencies' recorded merge results)
    stackedDeps: (t) => (existsSync(join(dir, `unstacked-${t.key}`)) ? [] : t.deps),
    // ASTF-153: the supervisor itself brings the dependent onto its merged dependency (a fast-forward; the real one is tested on real
    // repositories). Here it removes the `unstacked-<key>` marker and records one effect; `nosync-<key>` makes it refuse
    syncBase: (t, from) => {
      if (existsSync(join(dir, `nosync-${t.key}`))) return { ok: false, code: 'base_sync_failed', reason: 'diverged' };
      rmSync(join(dir, `unstacked-${t.key}`), { force: true });
      appendFileSync(join(dir, 'effects.jsonl'), JSON.stringify({ kind: 'sync_base', ticket: t.key, merge: from.merge }) + '\n');
      return { ok: true };
    },
    readState: (t) => readState(dir, t.key),
    runDir: (t) => join(dir, 'runs', t.key),
    repoOf: () => 'rtest',
    next: async (t) => fakeNext(dir, t),
    // ASTF-185: a launch that claims resources goes through the REAL builder and the REAL host-admit (a temp claim store in the
    // world); the fake engine is not run-engine.mjs, so it is claimed as `--class heavy` with the flags the supervisor built
    admitted: (argv, resources = []) => {
      const fake = [join(dir, 'fake-engine.cjs'), ...argv.slice(1)];
      if (!resources.length) return { file: process.execPath, args: fake, shell: false };
      const spec = admittedCommand(argv, resources), dash = spec.args.indexOf('--');
      if (spec.args[0] !== HOST_ADMIT || spec.args[1] !== 'run') throw new Error(`unexpected admitted command ${JSON.stringify(spec.args)}`);
      return { file: spec.file, args: [HOST_ADMIT, 'run', '--class', 'heavy', ...spec.args.slice(2, dash), '--', process.execPath, ...fake], shell: false };
    },
    agentSpec: (plan) => ({ file: process.execPath, args: [join(dir, 'fake-agent.cjs'), plan.provider, ...plan.args], shell: false }),
    verifySubscription: () => true,
    reportGh: () => ({ status: 1, stdout: '' }), // ASTF-172: GitHub is offline in every world; a test never reaches it
    reportHome: dir, // unauthorized unless a test writes the authorization there; never the developer's own
    isAlive: (pgid) => groupAlive(pgid),
    armClock: worldClock(dir),
    sweepClock: worldClock(dir),
    reconcile: (t) => { appendFileSync(join(dir, 'effects.jsonl'), JSON.stringify({ kind: 'reconcile', ticket: t.key }) + '\n'); return { status: 0 }; },
    // PR-6a: a world with fake providers on PATH (publish-ops.test.mjs: a git shim and a fake gh in <world>/bin)
    env: { ...process.env, SUP_WORLD: dir, AI_SKILLS_HOST_RESOURCES_DIR: join(dir, 'host-resources'), ...(existsSync(join(dir, 'bin')) ? { PATH: `${join(dir, 'bin')}:${process.env.PATH}` } : {}) },
    ...over,
  };
}
export const opts = (dir) => ({ manifestPath: join(dir, 'manifest.json'), stateDir: join(dir, 'journal') });
export const journalFile = (dir) => join(dir, 'journal', WAVE_ID, 'journal.json');
export const journal = (dir) => (existsSync(journalFile(dir)) ? JSON.parse(readFileSync(journalFile(dir), 'utf8')) : null);
/**
 * ASTF-143: the owner merged `key`'s published work: its journal ship-ready record gains the merge result, as an Automatic Merge
 * records it. A stand-in, between ticks, for the supervisor observing an Owner Merge (ASTF-157, not built): under Owner Merge
 * nothing else turns a SHIPPED dependency into a merged one, and only a merged dependency satisfies a dependent.
 */
export function recordOwnerMerge(dir, key, sha = 'c'.repeat(40)) {
  const J = journal(dir);
  if (!J?.ship_ready?.[key]) throw new Error(`no ship-ready record of ${key} to merge`);
  J.ship_ready[key] = { publication: { pushed: { remote: 'origin' }, pr: { repo: 'acme/widget', base: 'main' } }, ...J.ship_ready[key], merge: 'merged', merge_commit_sha: sha };
  writeFileSync(journalFile(dir), JSON.stringify(J));
}

/**
 * Hooks that SIGKILL (or hang) this process at the n-th hit of `boundary`, counted ACROSS processes (the count persists in
 * the world dir), so `<boundary>:<n>` names the n-th time the whole wave reaches that point, whichever tick reaches it.
 */
export function crashHooks(spec) {
  if (!spec) return undefined;
  const [at, mode] = spec.split(' ');
  const [name, n] = at.split(':');
  const file = join(process.env.SUP_WORLD, `hits-${name}`);
  return { boundary: async (b) => {
    if (b !== name) return;
    const hits = (existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0) + 1;
    writeFileSync(file, String(hits));
    if (hits !== Number(n)) return;
    writeFileSync(join(process.env.SUP_WORLD, 'killed'), `${name}:${n}`);
    if (mode === 'hang') { writeFileSync(join(process.env.SUP_WORLD, 'hung'), String(process.pid)); setTimeout(() => {}, 9e5); await new Promise(() => {}); }
    process.kill(process.pid, 'SIGKILL');
  } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, dir, spec] = process.argv.slice(2);
  process.env.SUP_WORLD = dir;
  const run = cmd === 'sweep' ? sweep : tick;
  run(opts(dir), worldDeps(dir, { hooks: crashHooks(spec) })).then((r) => { process.stdout.write(JSON.stringify(r.out)); process.exitCode = r.code; },
    (e) => { process.stderr.write(String(e.stack)); process.exitCode = 9; });
}
void HERE;
