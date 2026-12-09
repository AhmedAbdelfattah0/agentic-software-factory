/**
 * ASTF-125 (B02, reconciliation C05 / Claude F-05, U-06a, probe P2): ship-ready's proof reuse is bound to the effective base.
 *
 * The candidate id is a DELTA digest (the work tree against config.base), so a commit on the base that leaves the delta alone
 * keeps it. Outside config.earlyChecks the recorded proof named only that id, and `proven` reused it: a base that broke the
 * proof still shipped. Every proof now records the inputs it ran with (proofInputs: base commit, environment, command
 * identities) and ship-ready unbinds a proof whose inputs no longer hold (PROOF_INPUTS_CHANGED), so it runs again.
 *
 *   B1  probe P2 / C5, policy 1 and 2: SHIP_READY; an unchanged tuple reuses the proof (one run); a base commit that makes the
 *       proof command exit 1 keeps the candidate id, and the next ship-ready re-runs the proof and refuses.
 *   B2  a base move that keeps the proof green re-runs it once and binds the new base (the review of the delta still holds).
 *   B3  stale and missing evidence: a proof recorded without inputs (before this binding) or bound to another base is never
 *       reused; a proof bound to another candidate is not reused either.
 *   B4  a proof command that moves the base while it runs binds nothing (proof_inputs_changed), and records no SHIP_READY.
 *   B5  sameBinding (pure): base, merge base, environment and command identity each break it; missing or null-base records
 *       never bind; an unresolved executable compares by its declaration (a fresh proof binds), but sameInputs refuses it.
 *   B6  a named-branch base: the ticket is rebased (fast-forwarded) onto a base tip that did not move and already broke the
 *       proof; the delta and the tip are unchanged, the merge base moved: the proof runs again and refuses.
 *   B7  the environment the runner inherits: a variable outside PATH that makes the command fail re-runs the proof.
 *   B8  an executable the engine cannot fingerprint (execute-only) is never reused: a fresh run still binds; one found first on
 *       PATH stays unresolved even when a readable executable of the same name follows it.
 *   B9  invocation identifiers (PWD, _, SHLVL, *_SESSION_ID, *_CALL_ID, CLAUDECODE, ...) are neither bound nor passed: the proof
 *       is reused across calls, directories and sessions, and the command never sees them; configuration such as
 *       CLAUDE_CODE_USE_BEDROCK is passed and bound (proofEnv, pure, too).
 *   B10 config.earlyChecks: a base commit that adds a failing early-check declaration (delta unchanged) makes ship-ready require
 *       a fresh prove, which then fails; the old early-check result is never reused on the new merge base.
 *   B11 ASTF-124 kept: with config.earlyChecks, a stale prove and an owed leaf RED are reported together (red_missing not hidden).
 *   B12 the lookup walks PATH as the OS does (missing/.. is not traversable) and the proof runs the file it fingerprinted.
 *   B13 a testCommands entry named `constructor` whose executable is unresolved runs its declared command (no prototype lookup).
 *   B14 an executable over 8 MiB is fingerprinted by content: rewritten with the same size and mtime, it is run again.
 *   B15 gate prove (config.earlyChecks): one unresolved entry does not disable the drift check; a base moved by a later entry
 *       binds nothing.
 *   B16 config.earlyChecks: a proof entry that became unfingerprintable after REVIEW still binds a fresh ship-ready run.
 *   B17 resolveExecutable (pure): no PATH leaves a bare name unresolved (exec searches nothing); a symlink is fingerprinted by
 *       its physical target (link/.. included), so retargeting it to byte-identical content elsewhere changes the identity; a
 *       symlink loop on PATH leaves the command unresolved (execvp stops there), never a later entry.
 *   B18 (ASTF-191) a `#!` script's interpreter is part of its identity: one replaced behind a PATH symlink re-runs the proof, an
 *       unchanged one reuses it; (pure) rewritten in place it changes the identity, a byte-identical reinstall does not, and one
 *       that does not resolve leaves the script unresolved.
 *   B19 (ASTF-191) config.earlyChecks: an early check's tool rewritten after prove is never reused at ship-ready, which proves
 *       again itself (as for a moved merge base); a byte-identical reinstall reuses it; a check recorded without an identity
 *       (before ASTF-191) is proved once more.
 *   B20 (ASTF-191) a proof entry that rewrites an early check's tool while ship-ready runs the proof binds nothing.
 *   B21 (ASTF-191) an early check whose tool cannot be fingerprinted binds its REVIEW and is proved again at each ship-ready.
 *   B22 (ASTF-191) the same rewrite while gate prove runs binds nothing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, copyFileSync, chmodSync, mkdirSync, statSync, utimesSync, openSync, writeSync, closeSync, symlinkSync, unlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { POSIX, fixture, passReview, asLegacyRun } from './engine-test-fixture.mjs';
import * as prove from './engine-prove.mjs';
import * as SP from './security-plan.mjs';

const WIN_SKIP = POSIX ? false : 'POSIX process groups: Windows quiescence is unknown, so attempts end in a judgment';
/** Execute-only (0o111) files are what make an executable unfingerprintable here; root reads them anyway (e.g. a root container). */
const NOREAD_SKIP = WIN_SKIP || (process.getuid?.() === 0 ? 'root reads an execute-only file, so it cannot be made unfingerprintable' : false);
/** The proof command: fails once the base carries poison.txt (a base commit that breaks the build). */
const PROOF = { cmd: process.execPath, args: ['-e', "process.exit(require('fs').existsSync('poison.txt') ? 1 : 0)"] };

function policy2() {
  const cat = SP.loadCatalog();
  assert.ok(cat.ok, 'catalog loads');
  const bools = Object.entries(cat.catalog.fact_vocabulary).filter(([, d]) => d.type === 'bool').map(([k]) => k);
  const sel = SP.selectControls(cat, { security_policy: 2, surfaces: [], facts: Object.fromEntries(bools.map(k => [k, false])),
    evidence: Object.fromEntries(bools.map(k => [k, 'docs/in.txt:1'])) });
  assert.ok(sel.ok, 'empty selection');
  return { startAt: '2026-11-15T00:00:00Z', narrativeExtra: SP.renderSection3a(sel) + '\n\n', config: { securityPolicy: 2, catalogDigest: cat.digest, controlCoverage: [] } };
}

const gitIn = (repo) => (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: repo, encoding: 'utf8' });

/** A driven, reviewed run whose base is the committed fixture (config.base HEAD) and whose delta is the node's write. */
function reviewedRun(t, { policy = 1, command = PROOF, base, before = () => {}, legacy = false } = {}) {
  const p = policy === 2 ? policy2() : { config: {} };
  const fx = fixture(t, { commit: true, ...p, config: { width: 1, testCommands: { unit: command }, ...(base ? { base } : {}), ...p.config } });
  const git = gitIn(fx.repo);
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  before(fx, git);
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0, 'init');
  assert.equal(fx.cli('drive').status, 0, 'drive');
  if (legacy) asLegacyRun(fx);
  if (policy === 2) assert.equal(fx.gate('reassess', {}).out?.code, 'reassessed');
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  return { fx, git };
}
const proofs = (fx) => fx.readState().attempts.filter(a => a.kind === 'proof').length;
const head = (git) => git('rev-parse', 'HEAD').stdout.trim();
/** Commit `file` on the base: the work tree's delta, and so the candidate id, is unchanged. */
function baseCommit(fx, git, file) {
  writeFileSync(join(fx.repo, file), 'base\n');
  git('add', file); git('commit', '-qm', `base adds ${file}`);
}
const lastShipGate = (S) => S.events.filter(e => e.type === 'GATE' && e.gate === 'ship-ready').at(-1);

for (const policy of [1, 2]) {
  test(`B1 policy ${policy} (P2, C5): a base commit after SHIP_READY that breaks the proof re-runs it and refuses; an unchanged tuple reuses once`, { skip: WIN_SKIP }, (t) => {
    const { fx, git } = reviewedRun(t, { policy });
    const X = fx.candidate();
    const first = fx.gate('ship-ready', {});
    assert.equal(first.out?.code, 'ship_ready', JSON.stringify(first.out));
    assert.equal(proofs(fx), 1);
    const firstBase = head(git);

    const again = fx.gate('ship-ready', {});
    assert.equal(again.out?.code, 'ship_ready', JSON.stringify(again.out));
    assert.equal(proofs(fx), 1, 'an unchanged (candidate, base, environment, commands) tuple reuses the proof');

    baseCommit(fx, git, 'poison.txt');
    assert.equal(fx.candidate(), X, 'the base moved, the delta (candidate id) did not');
    const r = fx.gate('ship-ready', {});
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(r.out?.ok, false);
    assert.equal(r.out?.code, 'proof_failed', JSON.stringify(r.out)); // ASTF-126: ship-ready proves the moved base itself
    assert.equal(proofs(fx), 2, 'the proof ran again on the moved base');
    const S = fx.readState();
    assert.equal(S.events.filter(e => e.type === 'PROVE_STARTED').length, 2, 'the re-run is its own recorded prove generation');
    assert.equal(S.local_proof.commands[0].result, 'fail', 'the re-run proof failed on the new base');
    assert.equal(S.local_proof.inputs.base_commit, head(git), 'the proof records the base it ran on');
    assert.notEqual(head(git), firstBase);
    assert.equal(lastShipGate(S).ok, false, 'the latest ship-ready decision refused (publish/merge/accepted read it)');
  });
}

test('B2 a base move that keeps the proof green re-runs it once and binds the new base; the review of the delta still holds', { skip: WIN_SKIP }, (t) => {
  const { fx, git } = reviewedRun(t);
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  const before = head(git);
  baseCommit(fx, git, 'harmless.txt');
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'ship_ready', JSON.stringify(r.out));
  assert.equal(proofs(fx), 2);
  const S = fx.readState();
  assert.notEqual(S.local_proof.inputs.base_commit, before);
  assert.equal(S.local_proof.inputs.base_commit, head(git));
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.equal(proofs(fx), 2, 'reused on the new tuple');
});

test('B3 stale, missing and wrong-candidate proof evidence is never reused', { skip: WIN_SKIP }, (t) => {
  const { fx } = reviewedRun(t);
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  // missing: a proof recorded before the binding (no inputs)
  fx.editState(s => { delete s.local_proof.inputs; });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.equal(proofs(fx), 2, 'a proof without recorded inputs runs again');
  // stale: bound to another base
  fx.editState(s => { s.local_proof.inputs.base_commit = '0'.repeat(40); });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.equal(proofs(fx), 3, 'a proof bound to another base runs again');
  // stale: another environment, another command identity
  fx.editState(s => { s.local_proof.inputs.environment_digest = 'x'; });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  fx.editState(s => { s.local_proof.inputs.commands.unit = 'x'; });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.equal(proofs(fx), 5);
  // wrong candidate (regression guard, already refused before B02): a proof naming another candidate is not this candidate's
  fx.editState(s => { s.local_proof.candidate_id = 'sha256:' + '1'.repeat(64); s.local_proof.inputs.candidate_id = s.local_proof.candidate_id; });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.equal(proofs(fx), 6);
  assert.equal(fx.readState().events.filter(e => e.type === 'PROOF_INPUTS_CHANGED').length, 4, 'every unbinding is recorded');
});

test('B4 a proof command that moves the base while it runs binds nothing and records no SHIP_READY', { skip: WIN_SKIP }, (t) => {
  const mover = { cmd: 'git', args: ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'proof moves the base'] };
  const fx = fixture(t, { commit: true, config: { width: 1, testCommands: { unit: mover } } });
  const git = gitIn(fx.repo);
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0, 'init');
  assert.equal(fx.cli('drive').status, 0, 'drive');
  const X = fx.candidate();
  const r = fx.gate('prove', {}); // ASTF-126: the first run of the proof is the pre-review prove
  assert.equal(r.out?.ok, false, JSON.stringify(r.out));
  assert.equal(r.out?.code, 'proof_inputs_changed');
  assert.equal(fx.candidate(), X);
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false);
  const S = fx.readState();
  assert.equal(S.local_proof.candidate_id, null);
  assert.deepEqual(S.local_proof.dropped, ['proof_inputs_changed']);
  assert.equal(S.ship_ready ?? null, null);
});

test('B5 sameBinding: base, environment and command identity each break it; missing or null-base records never bind', () => {
  const rec = { candidate_id: 'c', base_commit: 'b'.repeat(40), merge_base: 'm'.repeat(40), environment_digest: 'e', commands: { unit: 'u' }, resolved: {}, unresolved: ['unit'] };
  assert.equal(prove.sameBinding(rec, { ...rec }), true, 'an unresolved executable compares by its declaration');
  assert.equal(prove.sameInputs(rec, { ...rec }), false, 'S5 per-entry reuse keeps refusing an unresolved executable');
  assert.equal(prove.sameBinding(rec, { ...rec, base_commit: 'a'.repeat(40) }), false);
  assert.equal(prove.sameBinding(rec, { ...rec, merge_base: 'a'.repeat(40) }), false);
  assert.equal(prove.sameBinding({ ...rec, merge_base: null }, { ...rec, merge_base: null }), false);
  assert.equal(prove.sameBinding(rec, { ...rec, environment_digest: 'f' }), false);
  assert.equal(prove.sameBinding(rec, { ...rec, commands: { unit: 'v' } }), false);
  assert.equal(prove.sameBinding(rec, { ...rec, commands: { unit: 'u', lint: 'l' } }), false);
  assert.equal(prove.sameBinding(rec, { ...rec, candidate_id: 'd' }), false);
  assert.equal(prove.sameBinding(undefined, rec), false);
  assert.equal(prove.sameBinding({ ...rec, base_commit: null }, { ...rec, base_commit: null }), false);
});

test('B6 a named-branch base: a rebase onto an unmoved base tip that breaks the proof moves the merge base: re-run and refused', { skip: WIN_SKIP }, (t) => {
  const { fx, git } = reviewedRun(t, { base: 'main', before: (fx, git) => {
    git('branch', '-M', 'main'); git('checkout', '-qb', 'feat');
    git('checkout', '-q', 'main'); baseCommit(fx, git, 'poison.txt'); git('checkout', '-q', 'feat'); // main is ahead: it already breaks the proof
  } });
  const tip = git('rev-parse', 'main').stdout.trim();
  const X = fx.candidate();
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready', 'the ticket tree (without the base tip) proves green');
  assert.equal(proofs(fx), 1);
  const ff = git('merge', '-q', '--ff-only', 'main');
  assert.equal(ff.status, 0, ff.stderr);
  assert.equal(git('rev-parse', 'main').stdout.trim(), tip, 'the base tip did not move');
  assert.equal(fx.candidate(), X, 'the delta did not change');
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.ok, false, JSON.stringify(r.out));
  assert.equal(r.out?.code, 'proof_failed', JSON.stringify(r.out));
  assert.equal(proofs(fx), 2, 'the proof ran again on the new merge base');
  assert.equal(fx.readState().local_proof.inputs.merge_base, tip);
});

for (const policy of [1, 2]) {
  test(`B1 legacy run, policy ${policy} (P2, C5): a base commit after SHIP_READY that breaks the proof re-runs it and refuses; an unchanged tuple reuses once`, { skip: WIN_SKIP }, (t) => {
    const { fx, git } = reviewedRun(t, { policy, legacy: true });
    const X = fx.candidate();
    const first = fx.gate('ship-ready', {});
    assert.equal(first.out?.code, 'ship_ready', JSON.stringify(first.out));
    assert.equal(proofs(fx), 1);
    const firstBase = head(git);

    const again = fx.gate('ship-ready', {});
    assert.equal(again.out?.code, 'ship_ready', JSON.stringify(again.out));
    assert.equal(proofs(fx), 1, 'an unchanged (candidate, base, environment, commands) tuple reuses the proof');

    baseCommit(fx, git, 'poison.txt');
    assert.equal(fx.candidate(), X, 'the base moved, the delta (candidate id) did not');
    const r = fx.gate('ship-ready', {});
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(r.out?.ok, false);
    assert.ok(r.out?.reasons?.includes('missing_local_proof'), JSON.stringify(r.out));
    assert.equal(proofs(fx), 2, 'the proof ran again on the moved base');
    const S = fx.readState();
    assert.equal(S.events.filter(e => e.type === 'PROOF_INPUTS_CHANGED').length, 1);
    assert.equal(S.local_proof.commands[0].result, 'fail', 'the re-run proof failed on the new base');
    assert.equal(S.local_proof.inputs.base_commit, head(git), 'the proof records the base it ran on');
    assert.notEqual(head(git), firstBase);
    assert.equal(lastShipGate(S).ok, false, 'the latest ship-ready decision refused (publish/merge/accepted read it)');
  });
}

test('B6 legacy run: a named-branch base: a rebase onto an unmoved base tip that breaks the proof moves the merge base: re-run and refused', { skip: WIN_SKIP }, (t) => {
  const { fx, git } = reviewedRun(t, { legacy: true, base: 'main', before: (fx, git) => {
    git('branch', '-M', 'main'); git('checkout', '-qb', 'feat');
    git('checkout', '-q', 'main'); baseCommit(fx, git, 'poison.txt'); git('checkout', '-q', 'feat'); // main is ahead: it already breaks the proof
  } });
  const tip = git('rev-parse', 'main').stdout.trim();
  const X = fx.candidate();
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready', 'the ticket tree (without the base tip) proves green');
  assert.equal(proofs(fx), 1);
  const ff = git('merge', '-q', '--ff-only', 'main');
  assert.equal(ff.status, 0, ff.stderr);
  assert.equal(git('rev-parse', 'main').stdout.trim(), tip, 'the base tip did not move');
  assert.equal(fx.candidate(), X, 'the delta did not change');
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.ok, false, JSON.stringify(r.out));
  assert.ok(r.out?.reasons?.includes('missing_local_proof'), JSON.stringify(r.out));
  assert.equal(proofs(fx), 2, 'the proof ran again on the new merge base');
  assert.equal(fx.readState().local_proof.inputs.merge_base, tip);
});

test('B7 an inherited environment variable outside PATH that breaks the command re-runs the proof', { skip: WIN_SKIP }, (t) => {
  const { fx } = reviewedRun(t, { command: { cmd: process.execPath, args: ['-e', "process.exit(process.env.PROOF_EXIT === '1' ? 1 : 0)"] } });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  fx.env.PROOF_EXIT = '1';
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.ok, false, JSON.stringify(r.out));
  assert.equal(proofs(fx), 2);
  assert.equal(fx.readState().local_proof.commands[0].result, 'fail');
});

for (const viaPath of [false, true]) {
  test(`B8 an executable the engine cannot fingerprint (execute-only${viaPath ? ', first on PATH before a readable one' : ''}) is never reused; a fresh run binds`, { skip: NOREAD_SKIP }, (t) => {
    const { fx } = reviewedRun(t, { command: { cmd: viaPath ? 'xtrue' : './xtrue' }, before: (fx) => {
      const first = join(fx.root, 'first'), second = join(fx.root, 'second');
      mkdirSync(first); mkdirSync(second);
      copyFileSync('/usr/bin/true', join(first, 'xtrue')); chmodSync(join(first, 'xtrue'), 0o111);
      writeFileSync(join(second, 'xtrue'), '#!/bin/sh\nexit 0\n'); chmodSync(join(second, 'xtrue'), 0o755); // readable: fingerprintable, but never run
      if (viaPath) fx.env.PATH = first + ':' + second + ':' + fx.env.PATH;
      else { copyFileSync('/usr/bin/true', join(fx.repo, 'xtrue')); chmodSync(join(fx.repo, 'xtrue'), 0o111); writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'xtrue\n'); }
    } });
    const first = fx.gate('ship-ready', {});
    assert.equal(first.out?.code, 'ship_ready', JSON.stringify(first.out));
    assert.deepEqual(fx.readState().local_proof.inputs.unresolved, ['unit'], 'the executable exec runs did not resolve (unreadable)');
    assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
    assert.equal(proofs(fx), 3, 'prove and both ship-readys: an unfingerprinted executable is run again, never reused');
  });
}

test('B9 invocation identifiers are neither bound nor passed to the proof; configuration is passed and bound', { skip: WIN_SKIP }, (t) => {
  const leaks = "['PWD','OLDPWD','SHLVL','CLAUDE_CODE_SESSION_ID','CODEX_TOOL_CALL_ID','CLAUDECODE','TERM_SESSION_ID','CMUX_PANEL_ID','AI_SKILLS_HOST_CLAIM_OP'].some(k => k in process.env)";
  const { fx } = reviewedRun(t, { command: { cmd: process.execPath, args: ['-e', `process.exit(${leaks} || process.env.CLAUDE_CODE_USE_BEDROCK !== '1' ? 1 : 0)`] },
    before: (fx) => Object.assign(fx.env, { CLAUDE_CODE_USE_BEDROCK: '1', PWD: '/a', OLDPWD: '/b', SHLVL: '1', _: '/x', CLAUDE_CODE_SESSION_ID: 's1', CODEX_TOOL_CALL_ID: 'c1',
      CLAUDECODE: '1', TERM_SESSION_ID: 't1', CMUX_PANEL_ID: 'p1', AI_SKILLS_HOST_CLAIM_OP: 'op-1' }) });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready', 'the identifiers never reach the command; the configuration does');
  Object.assign(fx.env, { PWD: '/c', OLDPWD: '/d', SHLVL: '3', _: '/y', CLAUDE_CODE_SESSION_ID: 's2', CODEX_TOOL_CALL_ID: 'c2', TERM_SESSION_ID: 't2', CMUX_PANEL_ID: 'p2',
    AI_SKILLS_HOST_CLAIM_OP: 'op-2' }); // host-admit gives every invocation its own claim op id
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.equal(proofs(fx), 1, 'reused: no identifier is bound');
  fx.env.CLAUDE_CODE_USE_BEDROCK = '0';
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false, 'configuration is bound: the proof runs again and fails');
  assert.equal(proofs(fx), 2);
  const kept = prove.proofEnv({ CODEX_HOME: '/h', CLAUDE_CONFIG_DIR: '/c', ANTHROPIC_API_KEY: 'k', PATH: '/bin', PWD: '/p', CODEX_THREAD_ID: 't', CMUX_CLAUDE_PID: '1' });
  assert.deepEqual(Object.keys(kept).sort(), ['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PATH']);
});

test('B10 config.earlyChecks: a base commit declaring a failing early check (delta unchanged) is proved afresh at ship-ready, which fails', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { earlyChecks: { version: 1 }, testCommands: { unit: PROOF } },
    behaviour: { a: { write: { 'src/a.txt': 'token = SECRET-abc123\n' } } } });
  const git = gitIn(fx.repo);
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  assert.equal(fx.gate('prove', {}).out?.ok, true, 'no early check declared at the merge base: prove passes');
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  const X = fx.candidate();
  mkdirSync(join(fx.repo, '.ship-ticket')); mkdirSync(join(fx.repo, 'tools'));
  writeFileSync(join(fx.repo, 'tools', 'scan.mjs'), "import { readFileSync } from 'node:fs';\nprocess.exit(process.argv.slice(2).some(f => /SECRET-/.test(readFileSync(f, 'utf8'))) ? 1 : 0);\n");
  writeFileSync(join(fx.repo, '.ship-ticket', 't0.json'), JSON.stringify({ checks: [{ name: 'secrets', kind: 'secrets', cmd: [process.execPath, 'tools/scan.mjs', '{files}'], files: true, timeout_ms: 30000 }] }));
  git('add', '.ship-ticket', 'tools'); git('commit', '-qm', 'base declares early checks');
  assert.equal(fx.candidate(), X, 'the delta is unchanged');
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'early_check_failed', 'the newly declared check runs and finds the secret: ' + JSON.stringify(r.out));
});

test('B11 ASTF-124 kept: a stale prove (config.earlyChecks) does not hide an owed leaf RED', { skip: WIN_SKIP }, (t) => {
  const SPEC = 'src/leaf.test.mjs';
  const fx = fixture(t, { commit: true, config: { earlyChecks: { version: 1 }, testCommands: { unit: PROOF } },
    nodes: [{ id: 'r', writes: [SPEC], redSpecs: [{ file: SPEC, name: 'leaf' }] }], behaviour: { r: { write: { [SPEC]: "import test from 'node:test';\ntest('leaf', () => {});\n" } } } });
  const git = gitIn(fx.repo);
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  assert.equal(fx.gate('prove', {}).out?.ok, true);
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  git('commit', '-q', '--allow-empty', '-m', 'base moves');
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'prove_required', JSON.stringify(r.out));
  assert.ok(r.out.reasons.some(x => /without accepted RED: r/.test(x)), 'the owed RED is reported too: ' + JSON.stringify(r.out.reasons));
});

test('B12 the PATH lookup walks directories as the OS does, and the proof runs the file it fingerprinted', { skip: WIN_SKIP }, (t) => {
  let other;
  const { fx } = reviewedRun(t, { command: { cmd: 'xtool' }, before: (fx) => {
    const here = join(fx.root, 'here');
    other = join(fx.root, 'other');
    mkdirSync(other); mkdirSync(here);
    writeFileSync(join(here, 'xtool'), '#!/bin/sh\nexit 0\n'); chmodSync(join(here, 'xtool'), 0o755);
    writeFileSync(join(other, 'xtool'), '#!/bin/sh\nexit 0\n'); chmodSync(join(other, 'xtool'), 0o755);
    fx.env.PATH = join(fx.root, 'missing') + '/../here:' + other + ':' + fx.env.PATH; // the OS cannot traverse missing/..: it runs other/
  } });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.equal(fx.readState().local_proof.inputs.resolved.unit, other + '/xtool', 'the file the OS would run, not the lexically normalized here/');
  writeFileSync(join(other, 'xtool'), '#!/bin/sh\nexit 1\n');
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false, 'the fingerprinted file changed: run again, and it is the one that runs');
  assert.equal(proofs(fx), 2);
});

test('B13 an entry named constructor whose executable is unresolved runs its declared command', { skip: NOREAD_SKIP }, (t) => {
  const p = { config: {} };
  const fx = fixture(t, { commit: true, ...p, config: { width: 1, testCommands: { constructor: { cmd: './xtrue' } } } });
  const git = gitIn(fx.repo);
  copyFileSync('/usr/bin/true', join(fx.repo, 'xtrue')); chmodSync(join(fx.repo, 'xtrue'), 0o111);
  writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'xtrue\n');
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'ship_ready', JSON.stringify(r.out));
  assert.deepEqual(fx.readState().local_proof.inputs.unresolved, ['constructor']);
});

test('B14 an executable over 8 MiB is fingerprinted by content: the same size and mtime with other bytes runs again', { skip: WIN_SKIP }, (t) => {
  let big;
  const { fx } = reviewedRun(t, { command: { cmd: 'big.sh' }, before: (fx) => {
    const bin = join(fx.root, 'bigbin');
    mkdirSync(bin);
    big = join(bin, 'big.sh');
    writeFileSync(big, '#!/bin/sh\nexit 0\n#' + 'x'.repeat(9 * 1024 * 1024) + '\n'); chmodSync(big, 0o755);
    utimesSync(big, 1700000000, 1700000000); // a whole-second mtime, so the rewrite below can restore it exactly
    fx.env.PATH = bin + ':' + fx.env.PATH;
  } });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  const st = statSync(big);
  const fd = openSync(big, 'r+'); writeSync(fd, '1', '#!/bin/sh\nexit '.length); closeSync(fd); // exit 0 -> exit 1, same size
  utimesSync(big, 1700000000, 1700000000);
  assert.deepEqual([statSync(big).size, statSync(big).mtimeMs], [st.size, st.mtimeMs], 'same size and mtime');
  assert.equal(fx.gate('ship-ready', {}).out?.ok, false, 'the content changed: run again (and it fails)');
  assert.equal(proofs(fx), 2);
});

test('B15 gate prove: an unresolved entry does not disable the drift check; a base moved by another entry binds nothing', { skip: WIN_SKIP }, (t) => {
  const mover = { cmd: 'git', args: ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'prove moves the base'] };
  const fx = fixture(t, { commit: true, config: { earlyChecks: { version: 1 }, testCommands: { opaque: { cmd: './xtrue' }, mover } } });
  const git = gitIn(fx.repo);
  copyFileSync('/usr/bin/true', join(fx.repo, 'xtrue')); chmodSync(join(fx.repo, 'xtrue'), 0o111);
  writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'xtrue\n');
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  const r = fx.gate('prove', {});
  assert.equal(r.out?.code, 'proof_inputs_changed', JSON.stringify(r.out));
  assert.equal(fx.readState().local_proof.candidate_id, null);
});

test('B16 config.earlyChecks: an entry made unfingerprintable after REVIEW still binds a fresh ship-ready run', { skip: NOREAD_SKIP }, (t) => {
  const fx = fixture(t, { commit: true, config: { earlyChecks: { version: 1 }, testCommands: { unit: { cmd: './xtrue' } } } });
  const git = gitIn(fx.repo);
  copyFileSync('/usr/bin/true', join(fx.repo, 'xtrue')); chmodSync(join(fx.repo, 'xtrue'), 0o755);
  writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'xtrue\n');
  git('add', '-A'); git('commit', '-qm', 'fixture base');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  assert.equal(fx.gate('prove', {}).out?.ok, true);
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  chmodSync(join(fx.repo, 'xtrue'), 0o111); // execute-only now: it still runs, but cannot be fingerprinted
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'ship_ready', JSON.stringify(r.out));
  assert.deepEqual(fx.readState().local_proof.inputs.unresolved, ['unit']);
});

test('B17 resolveExecutable: no PATH leaves a bare name unresolved; a symlink is bound to its physical target', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, {});
  writeFileSync(join(fx.repo, 'node'), '#!/bin/sh\nexit 0\n'); chmodSync(join(fx.repo, 'node'), 0o755);
  assert.equal(prove.resolveExecutable('node', {}, fx.repo, 'darwin'), null, 'no PATH: the repository is never searched');
  assert.equal(prove.resolveExecutable('node', { PATH: '' }, fx.repo, 'darwin')?.path, fx.repo + '/./node', 'an empty PATH component is the current directory');
  const a = join(fx.root, 'a.sh'), b = join(fx.root, 'b.sh'), link = join(fx.repo, 'tool');
  for (const f of [a, b]) { writeFileSync(f, '#!/bin/sh\nexit 0\n'); chmodSync(f, 0o755); utimesSync(f, 1700000000, 1700000000); }
  symlinkSync(a, link);
  const one = prove.resolveExecutable('./tool', {}, fx.repo, 'darwin');
  unlinkSync(link); symlinkSync(b, link);
  const two = prove.resolveExecutable('./tool', {}, fx.repo, 'darwin');
  assert.deepEqual([one.sha256, one.path, one.interpreter], [two.sha256, two.path, two.interpreter], 'byte-identical targets, same lookup path and interpreter');
  assert.notEqual(one.real, two.real, 'the physical target differs, so the command identity does');
  // link/..: the physical walk follows the symlink before `..` (realpath.native), as exec does
  mkdirSync(join(fx.root, 'd1')); mkdirSync(join(fx.root, 'd2')); mkdirSync(join(fx.root, 'd1', 'x')); mkdirSync(join(fx.root, 'd2', 'x'));
  for (const d of ['d1', 'd2']) { const f = join(fx.root, d, 'tool'); writeFileSync(f, '#!/bin/sh\nexit 0\n'); chmodSync(f, 0o755); utimesSync(f, 1700000000, 1700000000); }
  const ln = join(fx.repo, 'ln');
  symlinkSync(join(fx.root, 'd1', 'x'), ln);
  const via1 = prove.resolveExecutable('./ln/../tool', {}, fx.repo, 'darwin');
  unlinkSync(ln); symlinkSync(join(fx.root, 'd2', 'x'), ln);
  const via2 = prove.resolveExecutable('./ln/../tool', {}, fx.repo, 'darwin');
  assert.notEqual(via1.real, via2.real, 'link/.. resolves through the symlink target');
  // a symlink loop on PATH stops the lookup (execvp stops on ELOOP): unresolved, never a later entry
  const loop = join(fx.root, 'loopdir'), later = join(fx.root, 'later');
  mkdirSync(loop); mkdirSync(later);
  symlinkSync(join(loop, 'cmdx'), join(loop, 'cmdx'));
  writeFileSync(join(later, 'cmdx'), '#!/bin/sh\nexit 0\n'); chmodSync(join(later, 'cmdx'), 0o755);
  assert.equal(prove.resolveExecutable('cmdx', { PATH: loop + ':' + later }, fx.repo, 'darwin'), null);
  assert.equal(prove.resolveExecutable('cmdx', { PATH: later }, fx.repo, 'darwin')?.path, later + '/cmdx', 'control');
});

test('B18 a #! script is bound to its interpreter: replaced behind a PATH symlink it re-runs the proof; an unchanged one reuses it', { skip: WIN_SKIP }, (t) => {
  let link;
  const { fx } = reviewedRun(t, { command: { cmd: './tool.sh' }, before: (fx) => {
    const dir = join(fx.root, 'interp-bin');
    mkdirSync(dir);
    link = join(dir, 'xinterp');
    symlinkSync('/bin/sh', link); // a system shell run in place (a copied system binary is killed on darwin)
    fx.env.PATH = dir + ':' + fx.env.PATH;
    writeFileSync(join(fx.repo, 'tool.sh'), '#!/usr/bin/env xinterp\nexit 0\n'); chmodSync(join(fx.repo, 'tool.sh'), 0o755);
    writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'tool.sh\n');
  } });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.ok(fx.readState().local_proof.inputs.unresolved.length === 0, 'the env interpreter resolved on PATH');
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.equal(proofs(fx), 1, 'control: an unchanged interpreter reuses the proof');
  const other = ['/bin/bash', '/bin/zsh', '/bin/dash', '/usr/bin/dash'].find(f => { try { return statSync(f).isFile() && realpathSync(f) !== realpathSync('/bin/sh'); } catch { return false; } });
  if (!other) return t.skip('no second shell to swap in');
  unlinkSync(link); symlinkSync(other, link); // the same PATH name and script bytes, another interpreter
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.equal(proofs(fx), 2, 'the interpreter changed: the proof ran again');
});

test('B18 resolveExecutable (pure): an interpreter rewritten in place changes the identity; the same bytes with a new mtime do not; one that does not resolve leaves the script unresolved', { skip: WIN_SKIP }, (t) => {
  const fx = fixture(t, {});
  const interp = join(fx.root, 'interp'), script = join(fx.repo, 'tool.sh');
  writeFileSync(interp, 'interpreter v1\n'); chmodSync(interp, 0o755); // never executed: only fingerprinted
  writeFileSync(script, `#!${interp} -e\nexit 0\n`); chmodSync(script, 0o755);
  const one = prove.resolveExecutable('./tool.sh', {}, fx.repo, 'darwin');
  assert.equal(one?.interpreter?.path, interp);
  writeFileSync(interp, 'interpreter v1\n'); utimesSync(interp, 1700000000, 1700000000);
  assert.deepEqual(prove.resolveExecutable('./tool.sh', {}, fx.repo, 'darwin'), one, 'a byte-identical reinstall keeps the identity');
  writeFileSync(interp, 'interpreter v2\n');
  assert.notDeepEqual(prove.resolveExecutable('./tool.sh', {}, fx.repo, 'darwin'), one, 'rewritten in place: another identity');
  unlinkSync(interp);
  assert.equal(prove.resolveExecutable('./tool.sh', {}, fx.repo, 'darwin'), null, 'a missing interpreter: unresolved, never a bare script identity');
  writeFileSync(script, '#!' + '/x'.repeat(200)); // no end of line within what the kernel reads
  assert.equal(prove.resolveExecutable('./tool.sh', {}, fx.repo, 'darwin'), null);
  writeFileSync(script, 'exit 0\n');
  assert.equal(prove.resolveExecutable('./tool.sh', {}, fx.repo, 'darwin')?.interpreter, undefined, 'no #!: the file alone');
});

/** A run with config.earlyChecks whose T0 declaration names `tool` (fx.root/<name>, outside the repository) as its one early check. */
function earlyRun(t, { name = 'lint.sh', testCommands = { unit: PROOF } } = {}) {
  const fx = fixture(t, { commit: true, config: { earlyChecks: { version: 1 }, testCommands } });
  const git = gitIn(fx.repo), tool = join(fx.root, name);
  mkdirSync(join(fx.repo, '.ship-ticket'));
  writeFileSync(join(fx.repo, '.ship-ticket', 't0.json'), JSON.stringify({ checks: [{ name: 'lint', kind: 'lint', cmd: [tool], files: false, timeout_ms: 30000 }] }));
  git('add', '-A'); git('commit', '-qm', 'fixture base declares an early check');
  assert.equal(fx.cli('init', { dag: fx.dagFile }).status, 0);
  assert.equal(fx.cli('drive').status, 0);
  return { fx, tool };
}
const reinstall = (f, bytes) => { unlinkSync(f); writeFileSync(f, bytes); chmodSync(f, 0o755); utimesSync(f, 1700000000, 1700000000); };

test('B19 config.earlyChecks: an early check rewritten after prove is never reused at ship-ready (proved again: the new tool fails it); a byte-identical reinstall reuses it', { skip: WIN_SKIP }, (t) => {
  const { fx, tool } = earlyRun(t);
  writeFileSync(tool, '#!/bin/sh\nexit 0\n'); chmodSync(tool, 0o755);
  assert.equal(fx.gate('prove', {}).out?.ok, true);
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  const proved = fx.readState().early_checks.generation;
  reinstall(tool, '#!/bin/sh\nexit 0\n');
  const same = fx.gate('ship-ready', {});
  assert.equal(same.out?.code, 'ship_ready', JSON.stringify(same.out));
  assert.equal(fx.readState().early_checks.generation, proved, 'a byte-identical reinstall (new mtime) reuses the early checks');
  // a run proved before ASTF-191 (no recorded identity) is proved once more by ship-ready itself, then ships
  fx.editState((S) => { S.early_checks.checks = S.early_checks.checks.map(({ exe, ...c }) => c); });
  assert.equal(fx.gate('ship-ready', {}).out?.code, 'ship_ready');
  assert.notEqual(fx.readState().early_checks.generation, proved, 'proved again');
  assert.equal(typeof fx.readState().early_checks.checks[0].exe, 'string', 'and its identity recorded');
  writeFileSync(tool, '#!/bin/sh\n# another version of the tool\nexit 1\n');
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'early_check_failed', JSON.stringify(r.out)); // the old pass was not reused: the new tool ran
  assert.equal(fx.readState().events.filter(e => e.type === 'GATE' && e.gate === 'ship-ready').at(-1).ok, false);
});

test('B20 config.earlyChecks: a proof entry that rewrites an early check\'s tool while ship-ready runs it binds nothing', { skip: WIN_SKIP }, (t) => {
  const { fx, tool } = earlyRun(t, { testCommands: { unit: { cmd: './unit.sh' } } });
  writeFileSync(tool, '#!/bin/sh\nexit 0\n'); chmodSync(tool, 0o755);
  const unit = join(fx.repo, 'unit.sh');
  writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'unit.sh\n');
  writeFileSync(unit, '#!/bin/sh\nexit 0\n'); chmodSync(unit, 0o755);
  assert.equal(fx.gate('prove', {}).out?.ok, true);
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  writeFileSync(unit, `#!/bin/sh\nprintf '#!/bin/sh\\n# rewritten\\nexit 0\\n' > '${tool}'\nexit 0\n`); // ship-ready re-runs it (its identity moved)
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'proof_inputs_changed', JSON.stringify(r.out));
  assert.match(r.out.reasons.join(' '), /early check\(s\) lint changed while the proof ran/);
  assert.equal(fx.readState().local_proof.candidate_id, null);
});

test('B21 config.earlyChecks: an early check whose tool cannot be fingerprinted binds its REVIEW and is proved again at each ship-ready (never reused, never stuck)', { skip: NOREAD_SKIP }, (t) => {
  const { fx, tool } = earlyRun(t, { name: 'lint' });
  copyFileSync('/usr/bin/true', tool); chmodSync(tool, 0o111); // execute-only: it runs, but cannot be fingerprinted
  assert.equal(fx.gate('prove', {}).out?.ok, true);
  assert.equal(fx.readState().early_checks.checks[0].exe, null, 'recorded unresolved');
  assert.equal(fx.gate('review', passReview('rx-1', fx.candidate())).out?.code, 'review_accepted');
  const before = fx.readState().early_checks.generation;
  const r = fx.gate('ship-ready', {});
  assert.equal(r.out?.code, 'ship_ready', JSON.stringify(r.out));
  const after = fx.readState().early_checks.generation;
  assert.notEqual(after, before, 'ship-ready proved it again rather than reusing it');
  const again = fx.gate('ship-ready', {});
  assert.equal(again.out?.code, 'ship_ready', JSON.stringify(again.out));
  assert.notEqual(fx.readState().early_checks.generation, after, 'each ship-ready call proves it again (never reused), and ships');
});

test('B22 config.earlyChecks: a proof entry that rewrites an early check\'s tool while gate prove runs binds nothing', { skip: WIN_SKIP }, (t) => {
  const { fx, tool } = earlyRun(t, { testCommands: { unit: { cmd: './unit.sh' } } });
  writeFileSync(tool, '#!/bin/sh\nexit 0\n'); chmodSync(tool, 0o755);
  writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'unit.sh\n');
  writeFileSync(join(fx.repo, 'unit.sh'), `#!/bin/sh\nprintf '#!/bin/sh\\n# rewritten\\nexit 0\\n' > '${tool}'\nexit 0\n`); chmodSync(join(fx.repo, 'unit.sh'), 0o755);
  const r = fx.gate('prove', {});
  assert.equal(r.out?.code, 'proof_inputs_changed', JSON.stringify(r.out));
  assert.match(r.out.reasons.join(' '), /early check\(s\) lint changed while prove ran/);
  assert.equal(fx.readState().local_proof.candidate_id, null);
  assert.equal(fx.readState().prove_generation.state, 'failed', 'nothing of this generation is eligible for REVIEW');
});

