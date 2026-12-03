/**
 * S5 (P5a, STAB stabilization): the pre-review `gate prove` and its early checks, active only with the digest-bound opt-in
 * `config.earlyChecks { version: 1 }` (engine-dag.mjs earlyChecksOn). A run without it never reaches this module's decisions.
 *
 * Old path replaced (CONSOLIDATED §6.1 P5 row / §14.1 S5): `runProof` was reachable only from ship-ready, after REVIEW
 * (engine-gates.mjs shipReadyGate), and repository checks ran only at commit time, so 342's secret surfaced after SHIP_READY and a
 * hung entry was bounded only by the run-wide timeout. `gate prove` runs, BEFORE REVIEW and in this order:
 *   1. the repository's declared working-tree early checks: the T0 declaration `.ship-ticket/t0.json` read from the trusted base
 *      (fast-checks.mjs prepare: the same declaration, scan set and argv as a builder's T0, no second format), each check under
 *      the engine's durable runner protocol with its declared `timeout_ms`. The record (S.early_checks) holds names, enums and
 *      numbers only, and each check's `.out` file is deleted after its group is proven gone: a secrets scanner echoes the secret;
 *   2. the bounded proof: the same runProof, each entry with its own deadline (`timeoutMs`, default config.timeoutMs), in the
 *      declaration order (never reordered: D8). A timed-out entry is named; the next prove re-runs only the entries whose earlier
 *      result is not a reusable pass, plus their declared `after` setups and the teardowns of their resources. B59 (ASTF-183): a
 *      failed or timed-out entry is re-run on unchanged code only after a transient_infrastructure diagnosis (proofHoldRefusal).
 * A proof row is reusable only while its inputs hold: the candidate id, the base commit, the environment identity and the entry's
 * command identity (proofInputs). Anything unknown or changed runs fresh. Gate-row input KEYS and any reuse across a rebase are
 * NOT here (S6); a changed base is simply "not equal".
 *
 * The early checks are WORKING-TREE checks (scope 'working-tree', replaces_final false). History and commit-range checks (a
 * `gitleaks git base..HEAD`) see nothing before the single SHIP commit, so the repository's final committed/range run is kept: no
 * record here satisfies it, and SHIP_READY of such a run says `final_gates: 'required'`.
 *
 * UNQUALIFIED environment identity: platform, arch, the engine's Node version and the inherited environment minus invocation
 * identifiers (proofEnv), plus each command's resolved executable (path, physical path, size, mtime, whole-file sha256). Not
 * covered: scripts or configs a command reads through its arguments, services, container images, network state, Windows PATHEXT.
 */
import { statSync, accessSync, openSync, readSync, closeSync, realpathSync, constants as FS } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { delimiter, isAbsolute, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepare, checkInvocation } from './fast-checks.mjs';
import { note, sha, estimateMs, securityOn, entryAncestors, earlyChecksOn, judgment, PROOF_CLASSIFICATIONS } from './engine-dag.mjs';
import { baseCandidate, baseCommit, onBase } from './engine-base-read.mjs';
import { LIVE, retire, retireRunner, leaderStart } from './engine-quiesce.mjs';
import { armAttempt } from './lib/deadline.mjs';
import * as io from './engine-io.mjs';
import { runnerDeps, truncation } from './engine-units.mjs';
// No import of engine-gates.mjs (no cycle): it passes runProof and its control-pair predicate in as `hooks`.

const gateNo = (code, reasons, extra = {}) => ({ ok: false, code, judgment_point: false, reasons, ...extra });
const proven = (S, candidate) => S.local_proof?.candidate_id === candidate && S.local_proof.commands.length > 0
  && S.local_proof.commands.every(c => c.result === 'pass');
/** T0's own timeout domain (fast-checks.mjs validateDeclaration: 100 ms .. 30 min), kept as declared: never lengthened. */
const t0Timeout = (ms) => Math.min(1800000, Math.max(100, ms));
/** The runner environment of an early check: every inherited GIT_* variable removed, as standalone T0 runs it (fast-checks.mjs cleanEnv). */
const earlyEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')));

const J = JSON.stringify;

/**
 * B02 (ASTF-125): variables that only IDENTIFY one invocation, shell, terminal or agent session (never configuration). They are
 * removed from the environment the proof AND the early checks run with, and so from its digest (the digest covers exactly what
 * the commands inherit), so a prove and a review from different calls, directories or sessions still bind one proof. Every
 * other variable, provider and tool configuration included (CLAUDE_CODE_USE_BEDROCK, CODEX_HOME, API keys), is passed and bound.
 * An identifier this list misses only costs a re-run (default path) or a fresh `gate prove` (config.earlyChecks): fail closed.
 */
const VOLATILE_ENV = new Set(['PWD', 'OLDPWD', '_', 'SHLVL', 'WINDOWID', 'TMUX_PANE', 'SECURITYSESSIONID', 'CLAUDECODE', 'CLAUDE_EFFORT',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_MESSAGING_TOKEN', 'AI_SKILLS_HOST_CLAIM_OP']); // the last: host-admit's per-invocation claim op id
const VOLATILE_ID = /(?:SESSION_ID|SESSIONID|CALL_ID|PANEL_ID|SURFACE_ID|TAB_ID|LIFECYCLE_ID|THREAD_ID|_PID)$/;
/** The environment a proof command (and an early check) runs with: `env` without the invocation identifiers. */
export const proofEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !VOLATILE_ENV.has(k.toUpperCase()) && !VOLATILE_ID.test(k.toUpperCase())));
/** Digest of what a proof inherits: platform, architecture, Node version and proofEnv (sorted). */
export const environmentDigest = (E) => sha(J({ platform: E.ctx.platform ?? process.platform, arch: process.arch, node: process.version,
  env: Object.entries(proofEnv(E.ctx.env ?? process.env)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) }));

/**
 * An entry's recorded duration estimate (D10: telemetry, never a limit): its own timeoutMs with config.earlyChecks, else the
 * run-wide config.timeoutMs (normalized as before, so the command digest below and recorded rows stay byte-identical).
 */
export const entryTimeout = (S, c) => estimateMs(earlyChecksOn(S) && c.timeoutMs !== undefined ? c.timeoutMs : S.config.timeoutMs);

/**
 * One early-check runner under the durable runner protocol: the same steps as one runProof entry (engine-gates.mjs), kept here
 * so the gate module stays unchanged apart from additive hooks. `{ a, result }`, or `{ refusal }` when the group cannot be proven
 * gone (the attempt stays 'unknown' with a quiescence_unknown judgment and nothing is recorded).
 */
async function runEarlyAttempt(E, node, command, timeoutMs) {
  const a = { attempt_id: 'att-' + randomUUID(), kind: 'proof', node, status: 'intent', started_at: new Date().toISOString() };
  E.S.attempts.push(a);
  await E.commit();
  let result;
  try {
    // forensic: false -> the launcher never writes the `.out` copy (a secrets scanner echoes the secret), so no refusal,
    // crash or interruption can leave scanner output on disk; the decision reads only the in-memory frame.
    const launch = await runnerDeps(E).spawnRunner({ attempt_id: a.attempt_id, command, forensic: false, env: earlyEnv(proofEnv(E.ctx.env ?? process.env)) }); // B02: the digested environment
    Object.assign(a, { pid: launch.pid, pgid: launch.pgid, leader_start: leaderStart(launch.pgid), status: 'running' });
    armAttempt(E.S, a, timeoutMs, E.ctx.deadlineClock); // S1: durable run only (D10: `timeoutMs` is the recorded estimate)
    await E.commit();
    launch.release();
    result = await launch.done;
  } catch (e) { result = { exitCode: null, timedOut: false, error: e.message, ...(io.RUNNER_REFUSALS.has(e?.code) ? { error_code: e.code } : {}), quiescent: true }; } // retire() decides
  if (!(await retireRunner(E.S, a, E.alive, result, () => E.verifyBinding()))) {
    a.status = 'unknown';
    const reason = `cannot prove early-check runner group ${a.pgid ?? a.pid} (${node}) has exited; no early check recorded`;
    if (!E.S.judgments.some(j => j.code === 'quiescence_unknown' && j.node === node)) E.S.judgments.push(judgment('quiescence_unknown', node, reason));
    await E.commit();
    return { refusal: gateNo('quiescence_unknown', [reason], { judgment_point: true }), a, result };
  }
  a.envelope = { exitCode: result.exitCode, timedOut: result.timedOut, ...truncation(result) };
  return { a, result };
}


/** After repository commands ran: the approval binding and the tree must still hold (ship-ready's same two checks). */
function proofDrift(E, candidate) {
  const unbound = E.verifyBinding();
  if (unbound.length) return { codes: unbound.map(j => j.code), refusal: gateNo(unbound[0].code, [`local proof drifted the approval binding: ${unbound.map(j => j.reason).join('; ')}`], { judgment_point: true }) };
  const after = baseCandidate(E.ctx.repoRoot, E.S, E.S.pinned_exclusions);
  return after.candidate_id !== candidate ? { codes: ['candidate_mismatch'], refusal: gateNo('candidate_mismatch', [`local proof changed the work tree: ${candidate} -> ${after.candidate_id ?? after.reason}`]) } : null;
}
/** B02 (ASTF-125): the sha256 of a whole file, read in chunks (an executable of any size is fingerprinted by content, never by size and mtime). */
function fileDigest(p) {
  const h = createHash('sha256'), buf = Buffer.allocUnsafe(1 << 20), fd = openSync(p, 'r');
  try { for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n)); } finally { closeSync(fd); }
  return 'sha256:' + h.digest('hex');
}
const EARLY_OK = ['pass', 'not_declared'];

/**
 * The ONE executable `cmd` names, resolved the way the runner's exec would resolve it, or null (unresolved). POSIX only: a name
 * with a slash is relative to the runner's cwd (the repository); a bare name is searched on PATH in order, each component
 * (an empty one is '.') relative to the repository, and a candidate counts only when it is a regular file with the execute bit
 * for this user. Paths are joined, never normalized (B02): the OS walks `missing/..` physically, so the lookup does too. The engine then RUNS this resolved path (runProof `resolved`), so the fingerprinted file is the executed one.
 * Windows (PATHEXT, .cmd shims) is not modelled: unresolved there, never reusable.
 * LIMIT (stated): the file can still change between this fingerprint and its exec, and a script's interpreter (#!) and the files
 * it reads through its arguments are not fingerprinted.
 */
/**
 * B59 follow-up of B02 (ASTF-183): the interpreter a `#!` script runs under, fingerprinted one level deep (`#!/usr/bin/env node`
 * resolves `node` on PATH; `#!/bin/sh` is that file). An in-place interpreter upgrade (the same path, new bytes) thus changes a
 * script's identity. Null for a binary, an unreadable first line, or an interpreter that does not resolve.
 */
function interpreterOf(p, env, cwd, platform) {
  let line;
  try {
    const fd = openSync(p, 'r'), buf = Buffer.alloc(256);
    try { line = buf.subarray(0, readSync(fd, buf, 0, 256, 0)).toString('utf8'); } finally { closeSync(fd); }
  } catch { return null; }
  if (!line.startsWith('#!')) return null;
  const [interp, ...rest] = line.slice(2).split('\n')[0].trim().split(/\s+/);
  if (!/(^|\/)env$/.test(interp ?? '')) return interp ? resolveExecutable(interp, env, cwd, platform, false) : null;
  // `env [-S] cmd`: the command on PATH. An assignment or another option can change the lookup (PATH=..., -P, -i): not modelled,
  // so the script is left unresolved (never reused) rather than bound to an interpreter env would not run
  const args = rest.filter(Boolean), cmdAt = args.findIndex(x => !x.startsWith('-'));
  if (cmdAt < 0 || args.slice(0, cmdAt).some(x => x !== '-S') || args[cmdAt].includes('=')) return false;
  return resolveExecutable(args[cmdAt], env, cwd, platform, false);
}

export function resolveExecutable(cmd, env, cwd, platform = process.platform, followInterpreter = true) {
  if (platform === 'win32' || typeof cmd !== 'string' || !cmd) return null;
  const at = (p) => (isAbsolute(p) ? p : cwd + sep + p);
  if (!cmd.includes('/') && typeof env.PATH !== 'string') return null; // no PATH: exec does not search the repository; unresolved, never reused
  const candidates = cmd.includes('/') ? [at(cmd)] : env.PATH.split(delimiter).map(d => at(d || '.') + sep + cmd);
  for (const p of candidates) {
    let st;
    try {
      st = statSync(p);
      if (!st.isFile()) continue;
      accessSync(p, FS.X_OK);
    } catch (e) { // not this one, as execvp skips a missing, non-directory or inaccessible entry; any other lookup error (ELOOP, ...)
      if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(e?.code)) continue; // stops execvp, so the command is left unresolved (never reused)
      return null;
    }
    // B02: this is the file exec runs (the first executable on PATH); one that cannot be fingerprinted stays unresolved, never a later one
    let id;
    try { id = { path: p, real: realpathSync.native(p), size: st.size, mtime_ms: st.mtimeMs, sha256: fileDigest(p) }; } catch { return null; } // real: a retargeted symlink
    const interpreter = followInterpreter ? interpreterOf(p, env, cwd, platform) : null;
    if (interpreter === false) return null; // an interpreter lookup this resolver does not model: unresolved, never reused
    return interpreter ? { ...id, interpreter } : id;
  }
  return null;
}

/** The run's base commit, or null when it cannot be resolved (then nothing is ever reused). */
function baseOf(E) {
  try { return baseCommit(E.ctx.repoRoot, E.S) ?? null; } catch { return null; }
}

/**
 * The inputs a proof of `candidate` ran with: { candidate_id, base_commit, environment_digest, commands: { name: digest } }.
 * A command digest covers its cmd, args, deadline, evidence block and resolved executable identity.
 */
export function proofInputs(E, candidate) {
  const env = E.ctx.env ?? process.env, S = E.S;
  const commands = {}, resolved = {}, unresolved = [];
  for (const [name, c] of Object.entries(S.config.testCommands ?? {})) {
    const exe = resolveExecutable(c.cmd, env, E.ctx.repoRoot, E.ctx.platform ?? process.platform);
    if (exe) resolved[name] = exe.path; else unresolved.push(name);
    commands[name] = sha(J({ cmd: c.cmd, args: c.args ?? [], timeout_ms: entryTimeout(S, c), evidence: c.evidence ?? null, exe }));
  }
  // B02: the merge base too: the candidate id is measured from merge-base(HEAD, base), so a rebase onto an unmoved base tip moves it
  return { candidate_id: candidate, base_commit: baseOf(E), merge_base: mergeBase(E), environment_digest: environmentDigest(E), commands, resolved, unresolved };
}

const sameRunContext = (a, b) => Boolean(a && b) && typeof a.base_commit === 'string' && typeof a.merge_base === 'string' && a.candidate_id === b.candidate_id
  && a.base_commit === b.base_commit && a.merge_base === b.merge_base && a.environment_digest === b.environment_digest;
/** Whether two proof input records are equal (every global input and every command identity). */
export const sameInputs = (a, b) => sameRunContext(a, b) && J(Object.entries(a.commands ?? {})) === J(Object.entries(b.commands ?? {}))
  && Array.isArray(a.unresolved) && Array.isArray(b.unresolved) && !a.unresolved.length && !b.unresolved.length; // unresolved identity: never equal

/**
 * B02 (ASTF-125): whether nothing a proof ran with moved WHILE it ran (outside config.earlyChecks, after the proof): the run
 * context (candidate, base commit, merge base, environment) and every command identity. Unlike sameInputs it does not refuse an
 * unresolved executable (its digest carries no fingerprint), so a proof that ran fresh can bind (Windows); REUSE of a recorded
 * proof still needs sameInputs (unbindStaleProof), so an unfingerprinted executable is never reused. A null base never binds.
 */
export const sameBinding = (a, b) => sameRunContext(a, b) && J(Object.entries(a.commands ?? {})) === J(Object.entries(b.commands ?? {}));

/**
 * Unbind the candidate-bound proof whose recorded inputs no longer hold under `same` (or that recorded none: a proof from before
 * the binding is never reused), so ship-ready runs it again. Recorded PROOF_INPUTS_CHANGED; the commands are kept.
 */
export function unbindStaleProof(E, candidate, same = sameInputs) {
  const S = E.S, lp = S.local_proof;
  if (lp?.candidate_id === candidate && !same(lp.inputs, proofInputs(E, candidate))) {
    S.local_proof = { ...lp, candidate_id: null, dropped: ['proof_inputs_changed'] };
    note(S, 'PROOF_INPUTS_CHANGED', { candidate_id: candidate });
  }
}

/**
 * B59 (ASTF-183): a failing proof is never re-executed on unchanged code until it passes.
 *
 * Every proof run with a non-pass command appends a failure record to S.proof_failures (append-only: never overwritten by a re-run,
 * an unbind or a drift drop), keyed to the code it ran on (candidate and merge base; the base tip beside it) with the environment and command
 * identities beside it. A failed command is classified from its envelope:
 *   - 'infrastructure': the runner never started it (spawn failure: an error, no typed refusal code, no exit code, no timeout).
 *     Nothing was verified, so the next gate re-runs it automatically (the unit checks' UNIT_CHECK_RETRY predicate);
 *   - 'verification': it ran and did not pass (non-zero exit, a timeout, a signal, a typed runner refusal).
 * While a record with a verification failure on the CURRENT code (sameCode) is unresolved, `gate ship-ready` and `gate prove`
 * refuse to run the proof (proof_failure_unresolved, a judgment point). It resolves in one of two ways:
 *   - remediation that changes the code (a fixed defect or a fixed flaky test: a new candidate, or a new merge base after a
 *     rebase): the record no longer matches. A base tip that advanced without HEAD moving, an environment or an executable change
 *     alone does NOT release it (none is the code under test);
 *   - a diagnosis input `proof_diagnosis: { failure, classification, diagnosis, remediation }` naming that record. Only
 *     'transient_infrastructure' permits a re-run of the unchanged code, and it is consumed by exactly that one run once the
 *     proof actually ran (its failure needs a new diagnosis); 'flaky_test' and 'implementation_defect' are recorded and FINAL for
 *     that record: the re-run is refused, and no later diagnosis relabels it, since their remediation changes the code. A diagnosis naming no unresolved record of the current code is refused (no pre-authorization).
 * No count or duration bounds any of this. LIMIT: the engine records the diagnosis; it cannot verify that it is true.
 */
/** A failed command row the runner never started (spawn failure): infrastructure, not a verification result. */
export const infraFailure = (c) => typeof c.error === 'string' && c.error.length > 0 && !c.error_code && c.exit_code == null && c.timed_out !== true;
// The code under test: the delta (candidate id) and the commit it is measured from (merge base). NOT the base tip: a branch base can
// advance (a fetch) while HEAD, the merge base and the candidate stay the same, and that tests nothing new.
/** A raw runner result that ran and did not pass (a non-zero exit, a signal, a timeout, a typed refusal): not a spawn failure. */
export const observedFailure = (r) => Boolean(r) && !(r.exitCode === 0 && !r.timedOut) && !(typeof r.error === 'string' && !r.error_code);
const sameCode = (r, inputs) => r.candidate_id === inputs.candidate_id && (r.merge_base === inputs.merge_base || (r.legacy === true && r.merge_base == null)); // a legacy record without a merge base holds the candidate on any (fails closed)
const unresolved = (r) => r.failed.some(f => f.class === 'verification') && !r.rerun;

/** The failure row of a proof command that did not pass (`attempt_id`: its runner attempt). */
export const failureRow = (c, attempt_id) => ({ name: c.name, exit_code: c.exit_code ?? null, ...(c.timed_out ? { timed_out: true } : {}), ...(c.error ? { error: c.error } : {}),
  ...(c.error_code ? { error_code: c.error_code } : {}), ...(attempt_id ? { attempt_id } : {}), class: infraFailure(c) ? 'infrastructure' : 'verification' });

/**
 * Add failure `rows` of one proof run to its record `rec` (created on the first failure; `inputs` are the inputs before the run).
 * The caller commits it with the state change that made it (runProof: with the attempt envelope). Returns the record.
 */
export function recordProofFailure(E, rec, rows, inputs, phase) {
  if (!rows.length) return rec;
  const S = E.S;
  if (!rec) {
    S.proof_failures ??= [];
    rec = { id: `proof-failure-${S.proof_failures.length + 1}-${randomUUID().slice(0, 8)}`, phase, seq: S.seq, candidate_id: inputs.candidate_id, // unique across runs
      base_commit: inputs.base_commit, merge_base: inputs.merge_base, environment_digest: inputs.environment_digest, commands: inputs.commands, failed: [] };
    S.proof_failures.push(rec);
  }
  rec.failed.push(...rows);
  note(S, 'PROOF_FAILED', { failure: rec.id, candidate_id: rec.candidate_id, phase, rows: rows.map(r => `${r.name}:${r.class}`) });
  return rec;
}

/**
 * A run recorded before B59 has no S.proof_failures: its failing local proof of `candidate`, or its completed prove generation
 * of it that did not pass (an early check or a control), is taken in as the record it would have left (legacy), so an upgraded
 * engine does not re-run it freely. Called before anything can unbind the proof. A passing state stays without the array.
 */
/**
 * The rows a pre-B59 failed generation adds beside its command rows: its own early checks' failures when they are on record,
 * else (no early-check record of it, and no command failed) one generic verification row.
 */
function legacyGenerationRows(S, g, commandRows) {
  if (S.early_checks?.generation === g.id) return earlyRows(S.early_checks.checks ?? []);
  return commandRows.some(r => r.class === 'verification') ? [] : [{ name: `prove generation ${g.id}`, exit_code: null, class: 'verification' }];
}

/** Pure: the legacy failure record of an ARCHIVED pre-B59 state (adoption), from its failing local proof and the merge base it recorded. */
export function legacyFailures(state) {
  const lp = state?.local_proof, g = state?.prove_generation;
  if (state?.proof_failures !== undefined || !lp?.candidate_id || !Array.isArray(lp.commands)) return [];
  const failed = lp.commands.filter(c => c?.result !== 'pass' && c?.reused !== true).map(c => failureRow(c, c.attempt_id));
  if (g?.state === 'completed' && g.ok === false && g.b59 !== true && g.candidate_id === lp.candidate_id) failed.push(...legacyGenerationRows(state, g, failed));
  if (!failed.some(r => r.class === 'verification')) return [];
  return [{ id: `proof-failure-legacy-${randomUUID().slice(0, 8)}`, phase: 'legacy', legacy: true, seq: lp.seq ?? null, candidate_id: lp.candidate_id,
    base_commit: lp.inputs?.base_commit ?? null, merge_base: lp.inputs?.merge_base ?? null, environment_digest: lp.inputs?.environment_digest ?? null,
    commands: lp.inputs?.commands ?? null, failed }];
}

export function migrateLegacyFailure(E, candidate) {
  const S = E.S, lp = S.local_proof, g = S.prove_generation;
  if (S.proof_failures !== undefined) return; // a B59 engine records every failure: no array means none was ever recorded
  const rows = lp?.candidate_id === candidate && Array.isArray(lp.commands) ? lp.commands.filter(c => c?.result !== 'pass' && c?.reused !== true).map(c => failureRow(c, c.attempt_id)) : [];
  // a generation of a B59 engine (b59) recorded its own failures, and one that failed without a row (a RED that no longer binds, an
  // unresolved executable) is not a failure of the code: only a pre-B59 generation is taken in
  if (g?.state === 'completed' && g.ok === false && g.b59 !== true && g.candidate_id === candidate) rows.push(...legacyGenerationRows(S, g, rows));
  if (!rows.some(r => r.class === 'verification')) return; // nothing observed failing: no hold is invented
  const at = lp?.inputs ?? {};
  // no recorded merge base (a proof from before B02): the current one (fails closed: it holds until the code changes or a diagnosis)
  const rec = recordProofFailure(E, null, rows, { candidate_id: candidate, base_commit: at.base_commit ?? null, merge_base: at.merge_base ?? mergeBase(E),
    environment_digest: at.environment_digest ?? null, commands: at.commands ?? null }, 'legacy');
  rec.legacy = true;
}

/** The unresolved failure record that holds the proof of the current code (`inputs`), or null. */
export const proofFailureHold = (S, inputs) => (S.proof_failures ?? []).findLast(r => sameCode(r, inputs) && unresolved(r)) ?? null;

/**
 * Before a proof runs on `inputs`: null to run (no hold, or a transient-infrastructure diagnosis that this run consumes), or a
 * refusal. `input.proof_diagnosis` is validated and recorded on the record it names (the record is kept whatever the outcome).
 */
export function proofHoldRefusal(E, inputs, input = {}) {
  migrateLegacyFailure(E, inputs.candidate_id);
  const S = E.S, hold = proofFailureHold(S, inputs), d = input?.proof_diagnosis;
  if (d !== undefined) { // its shape is checked by gateInput (engine-dag.mjs); here, whom it names
    if (!hold || d.failure !== hold.id) return gateNo('proof_diagnosis_invalid', [`proof_diagnosis names ${J(d.failure)}, but ${hold ? `the unresolved failure of this code is ${hold.id}` : 'no failure of this code is unresolved'}`], { judgment_point: true });
    (hold.diagnoses ??= []).push({ classification: d.classification, diagnosis: d.diagnosis, remediation: d.remediation, seq: S.seq });
    note(S, 'PROOF_DIAGNOSED', { failure: hold.id, classification: d.classification });
  }
  if (!hold) return null;
  const final = hold.diagnoses?.find(x => x.classification !== 'transient_infrastructure'); // flaky_test / implementation_defect: never relabelled
  const last = final ?? hold.diagnoses?.at(-1);
  if (!final && last?.classification === 'transient_infrastructure') {
    E.proofRerun = hold; // consumed by consumeRerun once the proof has run (a refusal before or during the run spends nothing)
    return null;
  }
  const failed = hold.failed.filter(f => f.class === 'verification').map(f => `${f.name} (${f.timed_out ? 'timed out' : `exit ${f.exit_code}`}${f.error_code ? `, ${f.error_code}` : ''})`);
  return gateNo(last ? 'proof_remediation_required' : 'proof_failure_unresolved', [
    `proof failure ${hold.id} on this code (candidate ${hold.candidate_id}, merge base ${hold.merge_base}) is unresolved: ${failed.join(', ')}; the failing proof is not re-run on unchanged code`,
    last ? `its diagnosis is ${last.classification}: the remediation changes the code (fix the defect or the flaky test), then the proof runs on the new candidate`
      : `diagnose it: remediate by changing the code, or record proof_diagnosis { failure: "${hold.id}", classification: ${PROOF_CLASSIFICATIONS.join('|')}, diagnosis, remediation } (only transient_infrastructure re-runs the unchanged code, once)`],
  { judgment_point: true, failure: hold.id });
}

/** After a proof ran to its result: the diagnosed hold it ran under (proofHoldRefusal) is consumed. */
export function consumeRerun(E) {
  const hold = E.proofRerun;
  if (!hold) return;
  E.proofRerun = undefined;
  hold.rerun = { seq: E.S.seq, classification: 'transient_infrastructure' };
  note(E.S, 'PROOF_RERUN_DIAGNOSED', { failure: hold.id });
}

/** The S5 fields of a proof record run with `inputs`: the inputs and one entry row per command. */
export const proofExtras = (commands, inputs, reused = new Set()) => ({ inputs, entries: Object.fromEntries(commands.map(c => [c.name,
  { result: c.result, timed_out: c.timed_out === true, command_digest: inputs.commands[c.name], ...(c.attempt_id ? { attempt_id: c.attempt_id } : {}), ...(reused.has(c.name) ? { reused: true } : {}) }])) });

/**
 * The entries a prove must run now (a Set; runProof keeps the declaration order). Seeds: every entry without a reusable earlier
 * pass under equal inputs. Closure, to a fixed point, so no verdict is assembled from incompatible executions:
 *   - an entry's declared `after` ancestors run with it (its setup);
 *   - an entry that declares `after` on a running entry runs again (its earlier result saw the earlier execution);
 *   - when any entry of a declared resource runs, every setup, consumer and teardown of that resource runs (shared state).
 * Under security policy 2 every entry runs (spec_results are computed over every run together).
 */
function rerunSet(S, inputs, prior) {
  const cmds = S.config.testCommands ?? {}, names = Object.keys(cmds);
  const reusable = (n) => !securityOn(S) && !inputs.unresolved.includes(n) && prior?.candidate_id === inputs.candidate_id && sameRunContext(prior.inputs, inputs)
    && prior.inputs.commands?.[n] === inputs.commands[n] && prior.entries?.[n]?.result === 'pass' && prior.commands?.some(c => c.name === n && c.result === 'pass');
  const run = new Set(names.filter(n => !reusable(n)));
  for (let size = -1; size !== run.size;) {
    size = run.size;
    for (const n of [...run]) for (const a of entryAncestors(cmds, n)) run.add(a);
    for (const n of names) if ((cmds[n].after ?? []).some(a => run.has(a))) run.add(n);
    const touched = new Set([...run].map(n => cmds[n].resource).filter(r => r !== undefined));
    for (const n of names) if (cmds[n].resource !== undefined && touched.has(cmds[n].resource)) run.add(n);
  }
  return run;
}

/** The merge base of HEAD and the run's base (the base the candidate is measured from), or null. */
function mergeBase(E) {
  const b = baseOf(E);
  if (!b) return null;
  const r = onBase(E.S, () => spawnSync('git', ['merge-base', 'HEAD', b], { cwd: E.ctx.repoRoot, encoding: 'utf8', timeout: 60000 }));
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Run the repository's declared early checks on the working tree (T0 declaration from the merge base) and record S.early_checks.
 * Returns { record } or { refusal } (a runner whose group cannot be proven gone).
 */
async function runEarlyChecks(E, candidate, generation, inputs) {
  const S = E.S, base = mergeBase(E);
  let failure = null;
  const prep = base ? onBase(S, () => prepare(E.ctx.repoRoot, base)) : { stop: { code: 'base_invalid' } };
  let rec;
  if (prep.stop) rec = { declared: true, result: 'fail', code: prep.stop.code, checks: [] };
  else if (!prep.decl) rec = { declared: false, result: 'not_declared', code: 'not_declared', checks: [] };
  else {
    const checks = [];
    // B59: one failure record for the run, each failed check added with its envelope (before the next attempt's commit)
    const keep = (rows) => { failure = recordProofFailure(E, failure, rows, inputs, 'prove'); };
    for (const c of prep.decl.checks) {
      const inv = checkInvocation(prep.repoReal, c, prep);
      const row = { name: c.name, kind: c.kind, files: inv.files, timeout_ms: t0Timeout(c.timeout_ms) };
      if (inv.skip) { checks.push({ ...row, result: inv.skip === 'skipped' ? 'skipped' : 'fail', ...(inv.skip === 'skipped' ? {} : { code: inv.skip }) }); continue; }
      // B59 follow-up of B02: the check's executable identity, compared again by staleProofRefusal (a swapped tool is a fresh prove)
      Object.assign(row, { cmd: inv.cmd, exe: sha(J(resolveExecutable(inv.cmd, proofEnv(E.ctx.env ?? process.env), E.ctx.repoRoot, E.ctx.platform ?? process.platform))) });
      const ran = await runEarlyAttempt(E, `early-check:${c.name}`, { cmd: inv.cmd, args: inv.args }, row.timeout_ms);
      const done = { ...row, result: ran.result?.exitCode === 0 && !ran.result?.timedOut ? 'pass' : 'fail', exit_code: ran.result?.exitCode ?? null,
        timed_out: ran.result?.timedOut === true, attempt_id: ran.a.attempt_id, ...(ran.result?.error ? { error: ran.result.error } : {}),
        ...(ran.result?.error_code ? { runner_code: ran.result.error_code } : {}) };
      if (ran.refusal) { // B59: its own observed failure is kept with the judgment (earlier ones already are)
        if (observedFailure(ran.result)) keep(earlyRows([done]));
        await E.commit();
        return ran;
      }
      checks.push(done);
      if (done.result === 'fail') keep(earlyRows([done]));
    }
    const failed = checks.some(x => x.result === 'fail');
    rec = { declared: true, result: failed ? 'fail' : 'pass', code: failed ? 't0_failed' : 'ok', checks };
  }
  S.early_checks = { candidate_id: candidate, base_commit: base, environment_digest: environmentDigest(E), scope: 'working-tree', replaces_final: false, ...rec, generation, seq: S.seq };
  note(S, 'EARLY_CHECKS', { candidate_id: candidate, result: rec.result, code: rec.code });
  // B59 (ASTF-183): an early check that ran and failed is a verification failure of this code (held like a failed proof entry); one
  // that could not run (no exit: a skip code, an unprepared base) is infrastructure
  if (rec.result === 'fail' && !rec.checks.length) failure = recordProofFailure(E, failure, [{ name: 'early-checks', exit_code: null, error_code: rec.code, class: 'infrastructure' }], inputs, 'prove');
  await E.commit();
  return { record: S.early_checks, failure };
}

/** B59: the failure rows of early checks: one that ran and failed is 'verification'; one that never ran (a skip code) 'infrastructure'. */
const earlyRows = (checks) => checks.filter(c => c.result === 'fail').map(c => ({ name: `early-check ${c.name}`, exit_code: c.exit_code ?? null,
  ...(c.timed_out ? { timed_out: true } : {}), ...(c.code ? { error_code: c.code } : {}), ...(c.attempt_id ? { attempt_id: c.attempt_id } : {}),
  // never launched (a skip code) or never started (a spawn error): infrastructure; it ran (exit, signal, timeout, typed refusal): verification
  class: !c.attempt_id || (typeof c.error === 'string' && !c.runner_code && c.exit_code == null && !c.timed_out) ? 'infrastructure' : 'verification' }));

const earlyReasons = (ec) => (ec.checks.length ? ec.checks.filter(c => c.result === 'fail')
  .map(c => `early check ${c.name} (${c.kind}) failed${c.timed_out ? ` at its ${c.timeout_ms} ms deadline` : ''}${c.code ? `: ${c.code}` : ''}`)
  : [`early checks could not run: ${ec.code}`]);

/**
 * gate prove (config.earlyChecks only; run-engine.mjs refuses it otherwise): early checks, then the bounded proof, both on the
 * current candidate, before REVIEW. Records S.early_checks and S.local_proof (bound to the candidate only after the binding, the
 * tree and the inputs are re-verified, as ship-ready does). ok only when both pass.
 */
export async function proveGate(E, input, candidate, hooks) {
  const S = E.S;
  if (S.attempts.some(a => LIVE.includes(a.status))) return gateNo('prove_unquiet', ['another attempt is live: prove runs only while nothing runs beside it']);
  const before = proofInputs(E, candidate);
  // B59 (ASTF-183): a failing proof of this code is not re-run until it is remediated (the code changes) or diagnosed transient;
  // checked before a generation opens, so a refused prove leaves the previous records as they were
  const held = proofHoldRefusal(E, before, input);
  if (held) return held;
  // Prove generations (RCA-S5-ROUND2 path 1). Per-entry reuse may draw only on the proof of the LAST generation, and only when
  // that generation completed (an interrupted or refused one invalidates reuse: its re-run commands may have changed shared state).
  const last = S.prove_generation;
  const prior = last?.state === 'completed' && S.local_proof?.generation === last.id ? S.local_proof : null;
  // The marker is durable BEFORE any command is released: from here until this generation completes, no earlier early-check or
  // proof record is bound to a candidate, so a crash, a kill or a refusal at any point leaves nothing eligible for REVIEW.
  const gen = { id: 'prove-' + randomUUID(), state: 'running', candidate_id: candidate, started_seq: S.seq ?? 0, b59: true }; // b59: its failures are recorded (never legacy)
  S.prove_generation = gen;
  if (S.early_checks) S.early_checks = { ...S.early_checks, candidate_id: null, superseded_by: gen.id };
  if (S.local_proof) S.local_proof = { ...S.local_proof, candidate_id: null, superseded_by: gen.id };
  note(S, 'PROVE_STARTED', { generation: gen.id, candidate_id: candidate });
  await E.commit();
  const fail = async (refusal) => { E.proofRerun = undefined; gen.state = 'failed'; gen.code = refusal.code; await E.commit(); return refusal; };
  const early = await runEarlyChecks(E, candidate, gen.id, before);
  if (early.refusal) return fail(early.refusal);
  const run = rerunSet(S, before, prior);
  // B59: one failure record per generation (early checks, entries, controls), each row kept in the commit that observed it
  const ran = await hooks.runProof(E, { only: run, resolved: before.resolved, failures: { inputs: before, phase: 'prove', rec: early.failure } });
  if (ran.refusal) return fail(ran.refusal);
  E.baseCommit = undefined; // the commands may have moved config.base: nothing cached survives them
  const byName = new Map(ran.commands.map(c => [c.name, c]));
  const reused = new Set(Object.keys(S.config.testCommands ?? {}).filter(n => !run.has(n)));
  const commands = Object.keys(S.config.testCommands ?? {}).map(n => byName.get(n) ?? { ...prior.commands.find(c => c.name === n), reused: true });
  const drop = (codes) => { S.local_proof = { candidate_id: null, commands, seq: S.seq, phase: 'prove', generation: gen.id, dropped: codes }; };
  const drift = proofDrift(E, candidate);
  if (drift) { drop(drift.codes); return fail(drift.refusal); }
  if (!sameBinding(before, proofInputs(E, candidate))) { // B02: unconditionally (an unresolved entry is only never reused, rerunSet)
    drop(['proof_inputs_changed']);
    return fail(gateNo('proof_inputs_changed', ['the proof inputs (base, environment or a command identity) changed while prove ran']));
  }
  S.local_proof = { candidate_id: candidate, commands, seq: S.seq, phase: 'prove', generation: gen.id, ...(ran.spec_results ? { spec_results: ran.spec_results } : {}), ...proofExtras(commands, before, reused) };
  const passed = commands.length > 0 && commands.every(c => c.result === 'pass');
  note(S, 'LOCAL_PROOF', { candidate_id: candidate, passed, phase: 'prove', ran: [...run].sort(), reused: [...reused].sort() });
  const ec = early.record, reasons = [];
  if (!EARLY_OK.includes(ec.result)) reasons.push(...earlyReasons(ec));
  const timedOut = commands.filter(c => c.timed_out === true);
  for (const c of timedOut) reasons.push(`proof entry ${c.name} timed out at its ${c.timeout_ms} ms deadline: a failure like any other (B59): remediate the code, or diagnose it transient_infrastructure to re-run it with its dependency closure`);
  for (const c of commands.filter(x => x.result !== 'pass' && x.timed_out !== true)) reasons.push(`proof entry ${c.name} failed (exit ${c.exit_code})`);
  if (!commands.length) reasons.push('the DAG declares no testCommands entry: nothing proves the candidate');
  for (const n of before.unresolved) reasons.push(`proof entry ${n}: its executable did not resolve (missing, not executable, or Windows), so this proof cannot bind a REVIEW`);
  // Security policy 2: the same predicate ship-ready applies (control_unproven): every effective, unwaived pair spec must be
  // 'pass' in this proof with its RED still binding; a skipped, missing or truncated spec result is not a pass.
  const unproven = securityOn(S) ? await hooks.unprovenControls(E, candidate) : [];
  for (const p of unproven) reasons.push(`control ${p} is not proven by this proof (its spec is not 'pass', or its RED no longer binds)`);
  Object.assign(gen, { state: 'completed', ok: reasons.length === 0, completed_seq: S.seq });
  const summary = { generation: gen.id, early_checks: { result: ec.result, code: ec.code, scope: ec.scope, checks: ec.checks.map(c => ({ name: c.name, result: c.result })) },
    proof: { ran: [...run].sort(), reused: [...reused].sort(), commands: commands.map(c => ({ name: c.name, result: c.result, ...(c.timed_out ? { timed_out: true } : {}) })) } };
  if (!reasons.length) return { ok: true, code: 'proved', judgment_point: false, reasons: [], ...summary };
  const code = !EARLY_OK.includes(ec.result) ? 'early_check_failed' : timedOut.length ? 'proof_entry_timeout'
    : passed && unproven.length ? 'control_unproven' : 'proof_failed';
  return { ...gateNo(code, reasons), ...summary };
}

/** The early checks that ran whose executable identity changed since, or that ran without one (before B59): a fresh prove is due. */
function earlyExeMoved(E, ec) {
  const env = proofEnv(E.ctx.env ?? process.env), platform = E.ctx.platform ?? process.platform;
  return (ec?.checks ?? []).filter(c => c.attempt_id && (typeof c.exe !== 'string' || c.exe !== sha(J(resolveExecutable(c.cmd, env, E.ctx.repoRoot, platform))))).map(c => c.name);
}

/** The current prove generation, when it COMPLETED successfully on `candidate` and both of its records are its own; else null. */
function completedGeneration(S, candidate) {
  const g = S.prove_generation;
  return g?.state === 'completed' && g.ok === true && g.candidate_id === candidate && S.early_checks?.generation === g.id
    && S.early_checks.candidate_id === candidate && S.local_proof?.generation === g.id ? g : null;
}

/** Review (original or confirmation): refused unless a prove of this candidate passed and its inputs still hold. Null when it did. */
export async function proveRefusal(E, candidate, hooks) {
  const S = E.S, ec = S.early_checks, why = [], g = S.prove_generation;
  if (!completedGeneration(S, candidate)) why.push(g?.state === 'running' ? `prove generation ${g.id} never completed (interrupted): run gate prove again`
    : g?.state === 'failed' ? `prove generation ${g.id} was refused (${g.code}): run gate prove again` : `no successfully completed prove generation of candidate ${candidate} (run gate prove)`);
  else if (!EARLY_OK.includes(ec.result)) why.push(...earlyReasons(ec));
  else if (earlyExeMoved(E, ec).length) why.push(`the executable of early check(s) ${earlyExeMoved(E, ec).join(', ')} changed since they ran: run gate prove again`);
  if (why.length) return gateNo('prove_required', [`config.earlyChecks: REVIEW needs a passing pre-review prove of this candidate: ${why.join('; ')}`]);
  if (!proven(S, candidate)) why.push(`no passing proof of candidate ${candidate} (run gate prove)`);
  else if (!sameInputs(S.local_proof.inputs, proofInputs(E, candidate))) why.push('the proof inputs (base, environment or a command identity) changed since prove: run gate prove again');
  else if (securityOn(S)) for (const p of await hooks.unprovenControls(E, candidate)) why.push(`control ${p} is not proven by the prove of this candidate`);
  return why.length ? gateNo('prove_required', [`config.earlyChecks: REVIEW needs a passing pre-review prove of this candidate: ${why.join('; ')}`]) : null;
}

/**
 * Ship-ready (config.earlyChecks): refuses unless the early checks of this candidate passed; a candidate-bound proof whose inputs
 * no longer hold is unbound (PROOF_INPUTS_CHANGED) so ship-ready re-runs it fresh. Null to continue.
 */
export function staleProofRefusal(E, candidate) {
  const S = E.S, ec = S.early_checks, g = S.prove_generation;
  if (!(g?.state === 'completed' && g.candidate_id === candidate && ec?.generation === g.id && ec.candidate_id === candidate) || !EARLY_OK.includes(ec.result)) {
    return gateNo('prove_required', [`config.earlyChecks: ship-ready needs passing early checks of candidate ${candidate} from a completed prove generation (run gate prove)`]);
  }
  // B02 (ASTF-125): the early checks are declared at, and ran against, a merge base in an environment: a rebase (same delta) or
  // another environment needs a fresh prove, since ship-ready re-runs only testCommands
  if (ec.base_commit !== mergeBase(E) || ec.environment_digest !== environmentDigest(E)) {
    return gateNo('prove_required', ['config.earlyChecks: the early checks ran on another merge base or environment (run gate prove)']);
  }
  const moved = earlyExeMoved(E, ec);
  if (moved.length) return gateNo('prove_required', [`config.earlyChecks: the executable of early check(s) ${moved.join(', ')} changed since they ran, or was never fingerprinted (run gate prove)`]);
  unbindStaleProof(E, candidate);
  return null;
}
