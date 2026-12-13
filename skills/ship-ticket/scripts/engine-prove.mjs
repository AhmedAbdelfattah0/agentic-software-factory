/**
 * S5 (P5a, STAB stabilization): the pre-review `gate prove` and its early checks, active with
 * `config.earlyChecks { version: 1 }` (engine-dag.mjs earlyChecksOn), which `init` sets on every new run (ASTF-126). A run
 * started without it never reaches this module's decisions.
 *
 * Old path replaced (CONSOLIDATED §6.1 P5 row / §14.1 S5): `runProof` was reachable only from ship-ready, after REVIEW
 * (engine-gates.mjs shipReadyGate), and repository checks ran only at commit time, so 342's secret surfaced after SHIP_READY and a
 * hung entry was bounded only by the run-wide timeout. `gate prove` runs, BEFORE REVIEW and in this order:
 *   1. the repository's declared working-tree early checks: the T0 declaration `.ship-ticket/t0.json` read from the trusted base
 *      (fast-checks.mjs prepare: the same declaration, scan set and argv as a builder's T0, no second format), each check under
 *      the engine's durable runner protocol with its declared `timeout_ms`. The record (S.early_checks) holds names, enums,
 *      numbers and each check's command name and executable identity digest (ASTF-191) only, and each check's `.out` file is deleted after its group is proven gone: a secrets scanner echoes the secret;
 *   2. the bounded proof: the same runProof, each entry with its own deadline (`timeoutMs`, default config.timeoutMs), in the
 *      declaration order (never reordered: D8). A timed-out entry is named; the next prove re-runs only the entries whose earlier
 *      result is not a reusable pass, plus their declared `after` setups and the teardowns of their resources. B59 (ASTF-183): a
 *      failed or timed-out entry is re-run on unchanged code only after a transient_infrastructure diagnosis (proofHoldRefusal).
 * A proof row is reusable only while its inputs hold: the candidate id, the base commit, the environment identity and the entry's
 * command identity (proofInputs). Anything unknown or changed runs fresh. Gate-row input KEYS and any reuse across a rebase are
 * NOT here (S6); a changed base is simply "not equal".
 *
 * The early checks are WORKING-TREE checks (scope 'working-tree', replaces_final false). History and commit-range checks (a
 * `gitleaks git base..HEAD`) miss uncommitted work, so the repository's final committed/range run is kept: no
 * record here satisfies it, and SHIP_READY of such a run says `final_gates: 'required'`.
 *
 * UNQUALIFIED environment identity: platform, arch, the engine's Node version and the inherited environment minus invocation
 * identifiers (proofEnv), plus each command's resolved executable (path, physical path, whole-file sha256, and a `#!` script's
 * interpreter; ASTF-191). Not covered: scripts or configs a command reads through its arguments, services, container images,
 * network state, Windows PATHEXT.
 */
import { uncomparedNodes } from './gate.mjs';
import { statSync, accessSync, openSync, readSync, closeSync, realpathSync, constants as FS } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { delimiter, isAbsolute, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { prepare, checkInvocation } from './fast-checks.mjs';
import { note, sha, estimateMs, securityOn, entryAncestors, earlyChecksOn, judgment, PROOF_CLASSIFICATIONS, openFailure } from './engine-dag.mjs';
import { baseCandidate, baseCommit, onBase } from './engine-base-read.mjs';
import { headOid } from './engine-succession.mjs';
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
async function runEarlyAttempt(E, node, command, timeoutMs, sink = null) {
  const a = { attempt_id: 'att-' + randomUUID(), kind: 'proof', node, status: 'intent', started_at: new Date().toISOString() };
  E.S.attempts.push(a);
  await E.commit();
  let result;
  try {
    // forensic: false -> the launcher never writes the `.out` copy (a secrets scanner echoes the secret), so no refusal,
    // crash or interruption can leave scanner output on disk; the decision reads only the in-memory frame.
    const launch = await runnerDeps(E).spawnRunner({ attempt_id: a.attempt_id, command, forensic: false, diagnostics: true, env: earlyEnv(proofEnv(E.ctx.env ?? process.env)) }); // B02: the digested environment
    Object.assign(a, { pid: launch.pid, pgid: launch.pgid, leader_start: leaderStart(launch.pgid), status: 'running' });
    armAttempt(E.S, a, timeoutMs, E.ctx.deadlineClock); // S1: durable run only (D10: `timeoutMs` is the recorded estimate)
    await E.commit();
    launch.release();
    result = await launch.done;
  } catch (e) { result = { exitCode: null, timedOut: false, error: e.message, ...(io.RUNNER_REFUSALS.has(e?.code) ? { error_code: e.code } : {}), quiescent: true }; } // retire() decides
  if (sink) await recordResult(E, sink, `early-check ${node.replace(/^early-check:/, '')}`, a, result); // B59: the one write site, before retire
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
 * ASTF-191: the identity is CONTENT (path, physical path, whole-file sha256), never size or mtime, so a reinstall with identical
 * bytes (`npm ci`) keeps it; a `#!` script also carries its interpreter's identity (interpreterOf), one level deep.
 * LIMIT (stated): the file can still change between this fingerprint and its exec, and the files a command reads through its
 * arguments (and an interpreter's own interpreter) are not fingerprinted.
 */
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
    try { id = { path: p, real: realpathSync.native(p), sha256: fileDigest(p) }; } catch { return null; } // real: a retargeted symlink
    if (!followInterpreter) return id;
    const interpreter = interpreterOf(p, env, cwd, platform);
    if (interpreter === null) return null; // a `#!` this resolver cannot resolve or does not model: unresolved, never reused
    return interpreter === NO_SHEBANG ? id : { ...id, interpreter };
  }
  return null;
}

const NO_SHEBANG = Symbol('no #!');
/** The longest `#!` line read (Linux's BINPRM_BUF_SIZE); a longer one is not modelled. */
const SHEBANG_MAX = 256;
/**
 * ASTF-191 (B02 follow-up): the identity of the interpreter the `#!` file `p` runs under, one level deep: NO_SHEBANG for a file
 * without `#!` (a binary), an identity, or null (unresolved). `#!/bin/sh` is that file (a name without a slash is relative to
 * the runner's cwd, as the kernel reads it); `#!/usr/bin/env name` and `#!/usr/bin/env -S name ...` resolve `name` on PATH, as
 * env does. Anything that can change env's lookup or the name (an assignment, any other option, a quote, a backslash, `$`) is
 * not modelled: null, so the script is never reused rather than bound to an interpreter env might not run.
 */
function interpreterOf(p, env, cwd, platform) {
  let head;
  try {
    const fd = openSync(p, 'r'), buf = Buffer.alloc(SHEBANG_MAX);
    try { head = buf.subarray(0, readSync(fd, buf, 0, SHEBANG_MAX, 0)).toString('latin1'); } finally { closeSync(fd); }
  } catch { return null; }
  if (!head.startsWith('#!')) return NO_SHEBANG;
  const nl = head.indexOf('\n');
  if (nl < 0 && head.length === SHEBANG_MAX) return null; // the line goes on past what the kernel reads: not modelled
  const [interp, ...args] = head.slice(2, nl < 0 ? undefined : nl).replace(/^[ \t]+|[ \t]+$/g, '').split(/[ \t]+/); // \r kept: exec keeps it
  if (!interp) return null;
  if (!/(^|\/)env$/.test(interp)) return resolveExecutable(interp.includes('/') ? interp : './' + interp, env, cwd, platform, false);
  const at = args.findIndex(x => !x.startsWith('-'));
  if (at < 0 || args.slice(0, at).some(x => x !== '-S') || /["'\\$=]/.test(args[at])) return null;
  // both files exec runs: env itself and the name it finds
  const launcher = resolveExecutable(interp, env, cwd, platform, false), target = resolveExecutable(args[at], env, cwd, platform, false);
  return launcher && target ? { ...target, env: launcher } : null;
}

/** The run's base commit, or null when it cannot be resolved (then nothing is ever reused). */
function baseOf(E) {
  try { return baseCommit(E.ctx.repoRoot, E.S) ?? null; } catch { return null; }
}

export const proofCommandDigest = (S, c, exe) => sha(J({ cmd: c.cmd, args: c.args ?? [], timeout_ms: entryTimeout(S, c), evidence: c.evidence ?? null, exe }));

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
    commands[name] = proofCommandDigest(S, c, exe);
  }
  // B02: the merge base too: the candidate id is measured from merge-base(HEAD, base), so a rebase onto an unmoved base tip moves it
  // ASTF-217: bind the committed range available to the mandatory secrets check. Publication can still
  // split the reviewed tree into commits without a rescan when they expose no additional blobs.
  return { candidate_id: candidate, base_commit: baseOf(E), merge_base: mergeBase(E), environment_digest: environmentDigest(E),
    ...(S.security_checks === 1 ? { head: headOid(E.ctx.repoRoot) } : {}), commands, resolved, unresolved };
}

const sameRunContext = (a, b) => Boolean(a && b) && typeof a.base_commit === 'string' && typeof a.merge_base === 'string' && a.candidate_id === b.candidate_id
  && a.head === b.head && a.head !== null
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

/**
 * Add failure `rows` of one proof run to its record `rec` (created on the first failure; `inputs` are the inputs before the run).
 * The caller commits it with the state change that made it (runProof: with the attempt envelope). Returns the record.
 */
export function recordProofFailure(E, rec, rows, inputs, phase) {
  if (!rows.length) return rec;
  const S = E.S;
  if (!rec) {
    // a new failure of this code supersedes the older unresolved ones (the run that produced it is what the code now answers to)
    for (const r of S.proof_failures ?? []) if (openFailure({ proof_failures: [r] }, inputs.candidate_id, inputs.merge_base) === r) r.superseded_by = 'pending';
    S.proof_failures ??= [];
    rec = { id: `proof-failure-${S.proof_failures.length + 1}-${randomUUID().slice(0, 8)}`, phase, seq: S.seq, candidate_id: inputs.candidate_id, // unique across runs
      base_commit: inputs.base_commit, merge_base: inputs.merge_base, environment_digest: inputs.environment_digest, commands: inputs.commands, failed: [] };
    for (const r of S.proof_failures) if (r.superseded_by === 'pending') r.superseded_by = rec.id;
    S.proof_failures.push(rec);
  }
  rec.failed.push(...rows);
  note(S, 'PROOF_FAILED', { failure: rec.id, candidate_id: rec.candidate_id, phase, rows: rows.map(r => `${r.name}:${r.class}`) });
  return rec;
}

// What differs between two runs of the same failure: times, durations, addresses, generated ids, temp paths, source positions.
const INCIDENTAL = [[/\x1b\[[0-9;]*[A-Za-z]/g, ''], [/\d{4}-\d\d-\d\d[T ][\d:.,]+(Z|[+-]\d\d:?\d\d)?/g, '#time'], [/\b\d\d:\d\d:\d\d([.,]\d+)?\b/g, '#time'],
  [/duration_ms:?\s*[\d.]+|\b\d+(\.\d+)?\s?(ms|µs|ns|s|sec|secs|seconds|m|min)\b/g, '#dur'], [/0x[0-9a-f]{12,}|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{13,}\b|\b(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,}\b|\b1\d{9}(\d{3})?\b/gi, '#id'],
  [/(\/private)?\/(tmp|var\/folders)\/\S+|\b[A-Z]:\\\S*\\Temp\\\S+/g, '#tmp'], [/(\.[a-z]\w{0,4}|<\w+>|\w*file|localhost|\d+\.\d+\.\d+\.\d+|\[::1?\]):\d+(:\d+)?\b/gi, '$1:#'], [/:\d+:\d+\b|\bline \d+/gi, ':#'],
  [/(\.[a-z]\w{0,4})\(\d+,\d+\)/gi, '$1(#)'], [/^\s*\d+:\d+(?=\s)/, '#:#'], [/^(\s*(?:not )?ok) \d+/, '$1'], [/\b\d+ (passed|passing|skipped|total)\b/g, '# $1'], [/\b(pid|port|seed)([ =:]+)\d+/gi, '$1$2#']];
// a totals line of any runner carries a failure COUNT ("1 failed", "2 errors", "Failures: 1", "# fail 2"). It moves whenever a failure is
// added, so beside the individual failure lines it identifies nothing. A line that reports ONE test (TAP, a marker, a path) is never a
// total, whatever its name says ("not ok 1 - failed 404 requests").
const TOTALS = /\b\d+\s+(tests?\s+)?(fail(ed|ing|ures?|s)?|errors?)\b|\b(failures|errors|failed)\s*[:=]\s*\d+\b|^(#|ℹ) fail \d+/i;
const ONE_TEST = /^(not ok\b|[✗✖✕×●]|--- FAIL|FAIL(ED)? \S)|::/;
const totalsLine = (l) => TOTALS.test(l) && !ONE_TEST.test(l);
const FAILURE_LINE = /fail|error|not ok|[✗✖✕×●]|\breceived\b[^:]{0,20}:|\bactual:|\bgot\b.*\bwant\b|assert|expected|exception|panic|traceback/i;
/**
 * ASTF-126 (BRD 12.11, 17.4): the identity of WHAT a failing check reported: its failure lines (every line when none looks like one),
 * incidental differences removed, order and repetition ignored, as one short digest per line (at most 500). Only digests are kept: no
 * output text reaches state, logs or reports.
 */
export function failureSignature(text, repoRoot) {
  const lines = (repoRoot ? String(text).split(repoRoot).join('.') : String(text)).split(/\r?\n/).map((l) => INCIDENTAL.reduce((x, [re, to]) => x.replace(re, to), l).replace(/\s+/g, ' ').trim()).filter(Boolean);
  const found = lines.filter((l) => FAILURE_LINE.test(l)), detail = found.filter((l) => !totalsLine(l));
  const failures = detail.length ? detail : found; // a runner that prints only a count is judged on the count
  return lines.length ? [...new Set((failures.length ? failures : lines).map((l) => sha(l).slice(-16)))].sort().slice(0, 500).join(' ') : null;
}
/**
 * B59: THE write site of an attempt's failure. Called with the raw result before the runner is retired (so no later refusal,
 * judgment or crash can come first), it adds the row to the run's record (`sink.rec`, opened on the first failure) and commits.
 * A pass writes nothing. 'infrastructure': nothing was verified (a spawn error, or a typed refusal before the launcher started).
 */
export async function recordResult(E, sink, name, a, result) {
  if (!result || (result.exitCode === 0 && !result.timedOut)) return;
  const never = (typeof result.error === 'string' && !result.error_code) || (result.error_code && a.pid === undefined) || typeof result.spawn_error === 'string';
  // ASTF-126: what the check reported, repository path ignored: the evidence of whether a correction changed anything
  const output = failureSignature(`${result.stdout ?? ''}\n${result.diagnostics ?? ''}`, E.ctx?.repoRoot);
  sink.rec = recordProofFailure(E, sink.rec, [{ name, ...(output ? { output } : {}), exit_code: result.exitCode ?? null, ...(result.timedOut ? { timed_out: true } : {}),
    ...(result.error ? { error: result.error } : {}), ...(result.error_code ? { error_code: result.error_code } : {}), ...(result.spawn_error ? { spawn_error: result.spawn_error } : {}), attempt_id: a.attempt_id,
    class: never ? 'infrastructure' : 'verification' }], sink.inputs, sink.phase);
  await E.commit();
}

/** The unresolved failure record that holds the proof of the current code (`inputs`), or null. */
export const proofFailureHold = (S, inputs) => openFailure(S, inputs.candidate_id, inputs.merge_base);

/**
 * Before a proof runs on `inputs`: null to run (no hold, or a transient-infrastructure diagnosis that this run consumes), or a
 * refusal. `input.proof_diagnosis` is validated and recorded on the record it names (the record is kept whatever the outcome).
 */
export function proofHoldRefusal(E, inputs, input = {}) {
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
  // the stored proof of this code is what the diagnosed run replaces: unbound in the same commit, so a crash before the caller binds
  // the new result leaves no proof (the next call runs one) rather than the old result with the diagnosis already spent
  const lp = E.S.local_proof;
  if (lp?.candidate_id === hold.candidate_id) E.S.local_proof = { ...lp, candidate_id: null, dropped: ['diagnosed_rerun'] };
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
  const reusable = (n) => !securityOn(S) && !uncomparedNodes(S).length && !inputs.unresolved.includes(n) && prior?.candidate_id === inputs.candidate_id && sameRunContext(prior.inputs, inputs)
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
export function mergeBase(E) {
  const b = baseOf(E);
  if (!b) return null;
  const r = onBase(E.S, () => spawnSync('git', ['merge-base', 'HEAD', b], { cwd: E.ctx.repoRoot, encoding: 'utf8', timeout: 60000, env: scrubbedGitEnv() }));
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Run the repository's declared early checks on the working tree (T0 declaration from the merge base) and record S.early_checks.
 * Returns { record } or { refusal } (a runner whose group cannot be proven gone).
 */
async function runEarlyChecks(E, candidate, generation, sink) {
  const S = E.S, base = mergeBase(E);
  const prep = base ? onBase(S, () => prepare(E.ctx.repoRoot, base)) : { stop: { code: 'base_invalid' } };
  let rec;
  if (prep.stop) rec = { declared: true, result: 'fail', code: prep.stop.code, checks: [] };
  else if (!prep.decl) rec = { declared: false, result: 'not_declared', code: 'not_declared', checks: [] };
  else {
    const checks = [];
    for (const c of prep.decl.checks) {
      const inv = checkInvocation(prep.repoReal, c, prep);
      const row = { name: c.name, kind: c.kind, files: inv.files, timeout_ms: t0Timeout(c.timeout_ms) };
      if (inv.skip) { checks.push({ ...row, result: inv.skip === 'skipped' ? 'skipped' : 'fail', ...(inv.skip === 'skipped' ? {} : { code: inv.skip }) }); continue; }
      // ASTF-191: the check's executable identity as it runs (null: unresolved), compared again by REVIEW and ship-ready (earlyExe)
      Object.assign(row, { cmd: inv.cmd, exe: earlyExeDigest(E, inv.cmd) });
      const ran = await runEarlyAttempt(E, `early-check:${c.name}`, { cmd: inv.cmd, args: inv.args }, row.timeout_ms, sink); // B59: failures kept there
      const done = { ...row, result: ran.result?.exitCode === 0 && !ran.result?.timedOut ? 'pass' : 'fail', exit_code: ran.result?.exitCode ?? null,
        timed_out: ran.result?.timedOut === true, attempt_id: ran.a.attempt_id };
      if (ran.refusal) return ran;
      checks.push(done);
    }
    const failed = checks.some(x => x.result === 'fail');
    rec = { declared: true, result: failed ? 'fail' : 'pass', code: failed ? 't0_failed' : 'ok', checks };
  }
  S.early_checks = { candidate_id: candidate, base_commit: base, environment_digest: environmentDigest(E), scope: 'working-tree', replaces_final: false, ...rec, generation, seq: S.seq };
  E.earlyFresh = generation; // ASTF-191: these early checks ran in this engine call (in memory only: a later call never sees it)
  note(S, 'EARLY_CHECKS', { candidate_id: candidate, result: rec.result, code: rec.code });
  // B59 (ASTF-183): an early check that ran and failed is a verification failure of this code (held like a failed proof entry); one
  // that could not run (no exit: a skip code, an unprepared base) is infrastructure
  await E.commit();
  return { record: S.early_checks };
}

/** ASTF-191: the digest of an early check's executable identity as the runner would resolve it now, or null (unresolved). */
function earlyExeDigest(E, cmd) {
  const id = resolveExecutable(cmd, proofEnv(E.ctx.env ?? process.env), E.ctx.repoRoot, E.ctx.platform ?? process.platform);
  return id ? sha(J(id)) : null;
}

/**
 * ASTF-191: the early checks of record `ec` that ran (attempt_id) whose executable no longer matches, by name:
 *   changed     its identity differs from the recorded one, either side is unresolved while the other is not, or the check ran
 *               without a recorded identity (before ASTF-191): REVIEW refuses prove_required; ship-ready proves again itself;
 *   unresolved  unresolved when it ran and now. Never equal: it is not reused. REVIEW binds it, as it binds an unresolved proof
 *               entry (the prove just ran it), and ship-ready proves again itself (proveMoved) unless these early checks ran in
 *               this same engine call (E.earlyFresh), as a fresh proof run binds.
 */
export function earlyExe(E, ec) {
  const changed = [], unresolved = [];
  for (const c of ec?.checks ?? []) {
    if (!c.attempt_id) continue; // never launched (skipped, a skip code): nothing ran to reuse
    const now = typeof c.cmd === 'string' ? earlyExeDigest(E, c.cmd) : null;
    if (!(typeof c.exe === 'string' || c.exe === null) || typeof c.cmd !== 'string') changed.push(c.name);
    else if (c.exe === null && now === null) unresolved.push(c.name);
    else if (c.exe !== now) changed.push(c.name);
  }
  return { changed, unresolved, fresh: ec?.generation !== undefined && E.earlyFresh === ec.generation };
}
const exeReason = (names) => `the executable of early check(s) ${names.join(', ')} changed since they ran, cannot be fingerprinted, or ran without a recorded identity: run gate prove again`;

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
  const gen = { id: 'prove-' + randomUUID(), state: 'running', candidate_id: candidate, started_seq: S.seq ?? 0 };
  S.prove_generation = gen;
  if (S.early_checks) S.early_checks = { ...S.early_checks, candidate_id: null, superseded_by: gen.id };
  if (S.local_proof) S.local_proof = { ...S.local_proof, candidate_id: null, superseded_by: gen.id };
  note(S, 'PROVE_STARTED', { generation: gen.id, candidate_id: candidate });
  await E.commit();
  const fail = async (refusal) => { E.proofRerun = undefined; gen.state = 'failed'; gen.code = refusal.code; await E.commit(); return refusal; };
  // B59: one failure record per generation (early checks, entries, controls), each row committed where its result first exists
  const sink = { inputs: before, phase: 'prove', rec: null };
  const early = await runEarlyChecks(E, candidate, gen.id, sink);
  if (early.refusal) return fail(early.refusal);
  const run = rerunSet(S, before, prior);
  const ran = await hooks.runProof(E, { only: run, resolved: before.resolved, failures: sink });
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
    return fail(gateNo('proof_inputs_changed', ['the proof inputs (base, scanned HEAD, environment or a command identity) changed while prove ran']));
  }
  const toolMoved = earlyExe(E, early.record).changed; // ASTF-191: an entry that rewrote an early check's tool binds nothing
  if (toolMoved.length) {
    drop(['proof_inputs_changed']);
    return fail(gateNo('proof_inputs_changed', [`the executable of early check(s) ${toolMoved.join(', ')} changed while prove ran`]));
  }
  S.local_proof = { candidate_id: candidate, commands, seq: S.seq, phase: 'prove', generation: gen.id, ...(ran.spec_results ? { spec_results: ran.spec_results } : {}), ...proofExtras(commands, before, reused) };
  const passed = commands.length > 0 && commands.every(c => c.result === 'pass');
  note(S, 'LOCAL_PROOF', { candidate_id: candidate, passed, phase: 'prove', ran: [...run].sort(), reused: [...reused].sort() });
  const ec = early.record, reasons = [];
  if (!EARLY_OK.includes(ec.result)) reasons.push(...earlyReasons(ec));
  for (const c of commands.filter(x => x.result !== 'pass')) reasons.push(`proof entry ${c.name} failed (exit ${c.exit_code})`); // D10 (ASTF-215, G03): no entry is ended by elapsed time
  if (!commands.length) reasons.push('the DAG declares no testCommands entry: nothing proves the candidate');
  // Security policy 2: the same predicate ship-ready applies (control_unproven): every effective pair spec must be
  // 'pass' in this proof with its RED still binding; a skipped, missing or truncated spec result is not a pass.
  const unproven = await hooks.unprovenControls(E, candidate);
  for (const p of unproven) reasons.push(`control ${p} is not proven by this proof (its spec is not 'pass', or its RED no longer binds)`);
  Object.assign(gen, { state: 'completed', ok: reasons.length === 0, completed_seq: S.seq });
  const summary = { generation: gen.id, early_checks: { result: ec.result, code: ec.code, scope: ec.scope, checks: ec.checks.map(c => ({ name: c.name, result: c.result })) },
    proof: { ran: [...run].sort(), reused: [...reused].sort(), commands: commands.map(c => ({ name: c.name, result: c.result, ...(c.timed_out ? { timed_out: true } : {}) })) } };
  if (!reasons.length) return { ok: true, code: 'proved', judgment_point: false, reasons: [], ...summary };
  const code = !EARLY_OK.includes(ec.result) ? 'early_check_failed' : passed && unproven.length ? 'control_unproven' : 'proof_failed';
  return { ...gateNo(code, reasons), ...summary };
}

/** The current prove generation, when it COMPLETED successfully on `candidate` and both of its records are its own; else null. */
function completedGeneration(S, candidate) {
  const g = S.prove_generation;
  return g?.state === 'completed' && g.ok === true && g.candidate_id === candidate && S.early_checks?.generation === g.id
    && S.early_checks.candidate_id === candidate && S.local_proof?.generation === g.id ? g : null;
}

/**
 * The pre-review prove predicate shared with engine-accepted `next` (Codex-2, N8): a completed, successful generation of `candidate`
 * whose early checks passed and whose proof names it. proveRefusal checks this, then the inputs (environment) still hold.
 */
export const earlyChecksPassed = (S, candidate) => Boolean(completedGeneration(S, candidate)) && EARLY_OK.includes(S.early_checks?.result) && proven(S, candidate);

/** Review (original or confirmation): refused unless a prove of this candidate passed and its inputs still hold. Null when it did. */
export async function proveRefusal(E, candidate, hooks) {
  const S = E.S, ec = S.early_checks, why = [], g = S.prove_generation;
  if (!completedGeneration(S, candidate)) why.push(g?.state === 'running' ? `prove generation ${g.id} never completed (interrupted): run gate prove again`
    : g?.state === 'failed' ? `prove generation ${g.id} was refused (${g.code}): run gate prove again` : `no successfully completed prove generation of candidate ${candidate} (run gate prove)`);
  else if (!EARLY_OK.includes(ec.result)) why.push(...earlyReasons(ec));
  else { const moved = earlyExe(E, ec).changed; if (moved.length) why.push(exeReason(moved)); } // ASTF-191 (an unresolved one binds; ship-ready re-proves it)
  if (why.length) return gateNo('prove_required', [`config.earlyChecks: REVIEW needs a passing pre-review prove of this candidate: ${why.join('; ')}`]);
  if (!proven(S, candidate)) why.push(`no passing proof of candidate ${candidate} (run gate prove)`);
  else if (!sameBinding(S.local_proof.inputs, proofInputs(E, candidate))) // an unfingerprinted executable (Windows, execute-only) binds its review and is re-run at ship-ready
    why.push('the proof inputs (base, scanned HEAD, environment or a command identity) changed since prove: run gate prove again');
  else for (const p of await hooks.unprovenControls(E, candidate)) why.push(`control ${p} is not proven by the prove of this candidate`);
  return why.length ? gateNo('prove_required', [`config.earlyChecks: REVIEW needs a passing pre-review prove of this candidate: ${why.join('; ')}`]) : null;
}

/**
 * ASTF-126: whether a passing prove of THIS candidate stands but its merge base or environment moved (another session, a rebase that
 * kept the delta): ship-ready then proves again itself, as it re-runs a moved proof, instead of refusing for good.
 */
export function proveMoved(E, candidate) {
  const S = E.S, ec = S.early_checks;
  if (!earlyChecksPassed(S, candidate)) return false;
  if (ec.base_commit !== mergeBase(E) || ec.environment_digest !== environmentDigest(E)) return true;
  // ASTF-191: an early check whose tool changed since it ran, ran without a recorded identity, or cannot be fingerprinted is never
  // reused: proved again here, once (as a moved merge base is; a ship-ready prove_required latches the supervisor's `next`)
  const x = earlyExe(E, ec);
  return !x.fresh && (x.changed.length > 0 || x.unresolved.length > 0);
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
  // ASTF-191: an early check's tool rewritten since it ran (or one that ran without a recorded identity) needs a fresh prove; so
  // does an unresolved one, unless it ran in this engine call. Reached when proveMoved did not prove it again (an owed RED)
  const x = earlyExe(E, ec), moved = [...x.changed, ...(x.fresh ? [] : x.unresolved)];
  if (moved.length) return gateNo('prove_required', [`config.earlyChecks: ${exeReason(moved)}`]);
  unbindStaleProof(E, candidate);
  return null;
}
