// ASTF-138 corrective + ASTF-139 (BRD 4.1, 4.2, 4.3, 4.4, 5.7, 12.1-12.3): the classification is bound for EVERY run (no test-kinds
// policy), a reclassification is persisted and changes what the gates require and how the next dispatch is routed, and the review
// count follows it: an explicit low + STANDARD task needs one independent review and no planning debate; everything else keeps two
// reviews on different models and a recorded planning debate. Behavioural: the real engine over the fixture's fake provider.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fixture, BEGIN, END, narrativeDigest, passReview, failReview, confirmReview, primaryReview, secondOpinion, runStateEvents } from './engine-test-fixture.mjs';

const POSIX_ONLY = { skip: process.platform === 'win32' && 'windows: the fixture runs a POSIX shim' };
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' });
const DECL = JSON.stringify({ version: 1, classes: [{ name: 'auth', floor: 'ELEVATED', globs: ['src/auth/**'] }] });
const line = (base, final = 'STANDARD') => `risk-floor: floor=STANDARD; classes=none; claimed=${final}; ai=${final}; final=${final}; paths=1; matched=0; base=${base.slice(0, 12)}; head=worktree; declaration=none`;
const ok = (r, msg) => assert.equal(r.status, 0, `${msg ?? ''} ${r.stdout}${r.stderr}`);
const refused = (r, code) => { assert.equal(r.status, 2, r.stdout + r.stderr); assert.equal(r.out.code, code, r.stdout); };

/** A committed fixture whose approved plan carries the recorded classification (the way the plan skill writes it). */
function classed(t, { cx = 'low', final = 'STANDARD', decl = false, attested = false, post = false, policy = false, nodes, behaviour, config, record = true } = {}) {
  const fx = fixture(t, { commit: true, nodes: nodes ?? [{ id: 'a', writes: ['src/a.txt'] }], config: { modelMap: { strong: 'opus', economy: 'haiku', inherit: 'sonnet' }, testCommands: { proof: { cmd: process.execPath, args: ['-e', ''] } }, ...config },
    behaviour: behaviour ?? { a: { write: { 'src/a.txt': 'a1' } }, fix: { write: { 'src/a.txt': 'fixed' } } }, narrativeExtra: 'FLOOR_LINE\nCX_LINE\n' });
  if (decl) { mkdirSync(join(fx.repo, '.ship-ticket'), { recursive: true }); writeFileSync(join(fx.repo, '.ship-ticket/risk-paths.json'), DECL); }
  git(fx.repo, 'add', '-A'); git(fx.repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(fx.repo, 'rev-parse', 'HEAD').stdout.trim();
  const text = readFileSync(fx.planFile, 'utf8');
  const narrative = text.slice(0, text.indexOf(BEGIN)).replace('FLOOR_LINE', (policy ? 'debate_policy: 2\n' : '') + (record ? line(base, final) : '')).replace('CX_LINE', record && cx ? `classification: complexity=${cx}` : '');
  const start = { run_id: 'run-1', event: 'START', timestamp: '2026-11-05T00:00:00Z', ...(post ? { approved_at: '2026-12-05T00:00:00Z' } : {}), approved_plan_digest: narrativeDigest(`${narrative}${BEGIN}\n${END}\n`),
    ...(attested ? { debate_attestation_sha256: `sha256:${'a'.repeat(64)}` } : {}) };
  writeFileSync(fx.planFile, `${narrative}${BEGIN}\n${JSON.stringify(start)}\n${END}\n`);
  return fx;
}
const built = (fx) => { ok(fx.cli('init', { dag: fx.dagFile }), 'init'); ok(fx.cli('drive'), 'drive'); return fx; };
const oneReview = (fx, rx = 'rx-1') => passReview(rx, fx.candidate(), { second_opinion: undefined });

test('init binds the classification for a run with NO test-kinds policy (BRD 4.1: every task is classified)', POSIX_ONLY, (t) => {
  const fx = classed(t);
  ok(fx.cli('init', { dag: fx.dagFile }));
  const S = fx.readState();
  assert.equal(S.test_kinds, undefined, 'no test-kinds policy is bound');
  assert.deepEqual([S.classification.complexity, S.classification.severity], ['low', 'STANDARD']);
});

test('a low-risk STANDARD task: ONE independent review, no planning debate, no second opinion, reaches SHIP_READY (ASTF-139 AC1)', POSIX_ONLY, (t) => {
  const fx = built(classed(t));
  const r = fx.gate('review', oneReview(fx));
  ok(r, 'one review is enough');
  assert.equal(r.out.record.second_opinion_route, null);
  assert.equal(fx.readState().review_chain.filter(x => x.kind === 'original').length, 1);
  ok(fx.gate('ship-ready', {}), 'SHIP_READY without a debate record or a second review');
});

test('anything not explicitly low + STANDARD keeps the full treatment: no recorded classification, medium, and ELEVATED all refuse a single review', POSIX_ONLY, (t) => {
  for (const o of [{ record: false }, { cx: null }, { cx: 'medium' }, { final: 'ELEVATED' }, { cx: 'high' }]) {
    const fx = built(classed(t, { attested: true, ...o }));
    refused(fx.gate('review', oneReview(fx)), 'missing_second_opinion');
    ok(fx.gate('review', passReview('rx-1', fx.candidate())), `two reviews pass: ${JSON.stringify(o)}`);
  }
});

test('two reviews must be on different models; a reviewer that built the work never reviews it, under either policy', POSIX_ONLY, (t) => {
  for (const o of [{}, { cx: 'high', attested: true }]) {
    const fx = built(classed(t, o));
    const same = passReview('rx-1', fx.candidate(), { second_opinion: secondOpinion(fx.candidate(), { reviewer_identity: 'opus:review' }) });
    refused(fx.gate('review', same), 'reviewers_not_distinct');
    const b = fx.readState().builders[0];
    refused(fx.gate('review', passReview('rx-2', fx.candidate(), { primary: primaryReview(fx.candidate(), { reviewer_identity: b.identity }) })), 'reviewer_is_builder');
  }
});

test('a plan that owes a planning debate cannot start without VALID debate evidence, whatever the entry point; a placeholder or forged record is refused at init', POSIX_ONLY, (t) => {
  const initCode = (o) => { const fx = classed(t, { post: true, ...o }); const r = fx.cli('init', { dag: fx.dagFile }); assert.equal(r.status, 1, JSON.stringify(o) + r.stdout + r.stderr); return r.stderr; };
  assert.match(initCode({ cx: 'high' }), /debate_policy_missing/, 'high complexity, no debate_policy');
  assert.match(initCode({ final: 'ELEVATED' }), /debate_policy_missing/, 'ELEVATED, no debate_policy');
  assert.match(initCode({ cx: 'medium' }), /debate_policy_missing/, 'medium (full treatment), no debate_policy');
  assert.match(initCode({ record: false }), /debate_policy_missing/, 'no valid record: full treatment');
  assert.match(initCode({ cx: 'high', policy: true }), /debate_attestation_(missing|invalid)/, 'debate_policy: 2 with no attestation');
  assert.match(initCode({ cx: 'high', policy: true, attested: true }), /debate_(attestation|evidence)_\w+/, 'a placeholder attestation hash is refused: the marker alone is no evidence');
  assert.match(initCode({ policy: true, attested: true }), /debate_(attestation|evidence)_\w+/, 'even a light plan that claims a debate must show valid evidence');
});

test('reclassification (BRD 4.2): a plan that claims low but touches a sensitive path is raised, persisted, and its single review is refused', POSIX_ONLY, (t) => {
  const fx = built(classed(t, { decl: true, nodes: [{ id: 'a', writes: ['src/auth/guard.txt'] }], behaviour: { a: { write: { 'src/auth/guard.txt': 'g' } } } }));
  refused(fx.gate('review', oneReview(fx)), 'missing_second_opinion');
  const S = fx.readState();
  assert.equal(S.classification.severity, 'ELEVATED', 'the raise is persisted');
  assert.equal(S.classification.complexity, 'low', 'severity and complexity are independent: a tiny sensitive edit stays low complexity');
  const events = (S.events ?? []).filter(e => e.type === 'CLASSIFICATION_RAISED');
  assert.equal(events.length, 1);
  refused(fx.gate('review', oneReview(fx)), 'missing_second_opinion');
  assert.equal(fx.readState().events.filter(e => e.type === 'CLASSIFICATION_RAISED').length, 1, 'a raise is recorded once');
  ok(fx.gate('review', passReview('rx-1', fx.candidate())));
});

test('a review accepted as light is not enough once the task is reclassified up: ship-ready refuses the missing second review', POSIX_ONLY, (t) => {
  const fx = built(classed(t, { decl: true, attested: true, nodes: [{ id: 'a', writes: ['src/a.txt'] }] }));
  ok(fx.gate('review', oneReview(fx)));
  mkdirSync(join(fx.repo, 'src/auth'), { recursive: true }); writeFileSync(join(fx.repo, 'src/auth/late.txt'), 'late');
  const s = fx.gate('ship-ready', {});
  assert.equal(s.status, 2);
  assert.ok(s.out.reasons.includes('second_review_missing') || s.out.reasons.includes('candidate_mismatch'), s.stdout);
  assert.equal(fx.readState().classification.severity, 'ELEVATED');
});

test('the persisted raise changes the next dispatch: the repair of a reclassified task routes to the strong tier, an unraised one does not (BRD 4.3)', POSIX_ONLY, (t) => {
  const repairModel = (o) => {
    const fx = built(classed(t, o));
    ok(fx.gate('review', failReview('rx-1', fx.candidate(), o.decl ? 'src/auth/guard.txt' : 'src/a.txt', fx.prompt('fix'))));
    ok(fx.cli('drive'));
    return fx.readState().builders.find(x => x.node === 'repair-rx-1')?.model;
  };
  const sensitive = { decl: true, attested: true, nodes: [{ id: 'a', writes: ['src/auth/guard.txt'] }], behaviour: { a: { write: { 'src/auth/guard.txt': 'g' } }, fix: { write: { 'src/auth/guard.txt': 'fixed' } } } };
  assert.equal(repairModel(sensitive), 'opus', 'raised to ELEVATED: the repair is an assurance role');
  assert.notEqual(repairModel({}), 'opus', 'a low STANDARD task is not routed strong');
});

test('severity routes by role: an ELEVATED task does not put every operation on the strongest model', POSIX_ONLY, (t) => {
  const fx = built(classed(t, { final: 'ELEVATED', attested: true, config: { modelMap: { strong: 'opus', economy: 'haiku', inherit: 'sonnet' } } }));
  const b = fx.readState().builders.find(x => x.node === 'a');
  assert.notEqual(b.model, 'opus', 'implementation of a low-complexity ELEVATED task is not strong');
  assert.notEqual(b.model, 'haiku', 'but a sensitive task is never economy');
});

test('status names the review obligations before any reviewer is launched: reviewer count, debate, and the builder identities to avoid (ASTF-139 preflight)', POSIX_ONLY, (t) => {
  const light = built(classed(t));
  const o = light.cli('status').out.review_obligations;
  assert.deepEqual([o.light, o.reviewers, o.debate], [true, 1, false]);
  assert.ok(o.builder_identities.length >= 1 && o.builder_identities.every((x) => typeof x === 'string'), JSON.stringify(o));
  const full = built(classed(t, { cx: 'high', attested: true }));
  const f = full.cli('status').out.review_obligations;
  assert.deepEqual([f.light, f.reviewers, f.debate], [false, 2, true]);
});

test('a plan that records low + STANDARD cannot lighten work the engine already treats as sensitive: a risk label or a high-complexity node owes the full treatment', POSIX_ONLY, (t) => {
  for (const nodes of [[{ id: 'a', writes: ['src/a.txt'], risk: ['auth'] }], [{ id: 'a', writes: ['src/a.txt'], complexity: 'high' }]]) {
    const fx = built(classed(t, { attested: true, nodes }));
    const o = fx.cli('status').out.review_obligations;
    assert.deepEqual([o.light, o.reviewers], [false, 2], JSON.stringify(nodes));
    refused(fx.gate('review', oneReview(fx)), 'missing_second_opinion');
  }
});

test('status shows the obligations a reviewer launched NOW would face, including a raise not yet persisted, and the breadth signal', POSIX_ONLY, (t) => {
  const fx = built(classed(t, { decl: true, nodes: [{ id: 'a', writes: ['src/a.txt'] }] }));
  assert.equal(fx.cli('status').out.review_obligations.reviewers, 1);
  mkdirSync(join(fx.repo, 'src/auth'), { recursive: true }); writeFileSync(join(fx.repo, 'src/auth/late.txt'), 'late');
  const o = fx.cli('status').out.review_obligations;
  assert.deepEqual([o.classification.severity, o.reviewers], ['ELEVATED', 2], 'the raise is visible before any review is submitted');
  assert.equal(fx.readState().classification.severity, 'STANDARD', 'status itself persists nothing');
  assert.ok(Array.isArray(o.complexity_signals));
});

test('a contradictory recorded severity (final below the claim) binds as ELEVATED: the full treatment applies', POSIX_ONLY, (t) => {
  const fx = classed(t, { attested: true });
  const text = readFileSync(fx.planFile, 'utf8');
  // rewrite the record so claimed=ELEVATED but final=STANDARD, keeping the START digest consistent
  const narrative = text.slice(0, text.indexOf(BEGIN)).replace('claimed=STANDARD', 'claimed=ELEVATED');
  const start = { run_id: 'run-1', event: 'START', timestamp: '2026-11-05T00:00:00Z', approved_plan_digest: narrativeDigest(`${narrative}${BEGIN}\n${END}\n`), debate_attestation_sha256: `sha256:${'a'.repeat(64)}` };
  writeFileSync(fx.planFile, `${narrative}${BEGIN}\n${JSON.stringify(start)}\n${END}\n`);
  ok(fx.cli('init', { dag: fx.dagFile })); ok(fx.cli('drive'));
  assert.equal(fx.readState().classification.severity, 'ELEVATED');
  refused(fx.gate('review', oneReview(fx)), 'missing_second_opinion');
});

test('the real gate accepts the one-reviewer shape the supervisor sends for a light task with findings: disposition, repair, confirmation, SHIP_READY', POSIX_ONLY, (t) => {
  const fx = built(classed(t));
  ok(fx.gate('review', { ...failReview('rx-1', fx.candidate(), 'src/a.txt', fx.prompt('fix')), second_opinion: undefined }), 'original FAIL, one reviewer');
  ok(fx.cli('drive'), 'repair');
  ok(fx.gate('review', confirmReview('rx-1', fx.candidate())), 'confirmation by the same single reviewer');
  ok(fx.gate('ship-ready', {}), 'SHIP_READY');
});
