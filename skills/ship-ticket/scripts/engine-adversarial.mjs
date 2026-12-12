/**
 * ASTF-166 (BRD 9.4, 10.1-10.7, 13.7): the post-BUILD adversarial examination of a run initialised with `S.adversarial = 1`.
 *
 * The examiner is the independent primary reviewer of the ORIGINAL review, so the record is bound to the frozen candidate:
 * one `adversarial_rows` row per subject { subject, outcome: PASS | FAIL | NOT_APPLICABLE, evidence, probe? }. The subjects
 * follow the classification (examSubjects). `test-effectiveness` reports weak tests and is never not applicable.
 *
 * A FAIL scenario row is evidence only when the engine saw it (BRD 10.4): its `probe` { file, name, source }, a new test file,
 * is run on the frozen candidate by the existing RED runner and must fail by assertion. A probe that passes is refused. The
 * first failure is kept in the append-only review record. The repair commits the test; the confirmation and ship-ready run
 * both the committed file and the recorded source, and both must pass. That obligation outlives the review that raised it: a
 * later original drops a probe only by naming its file in a row's `withdraws`, with that row's evidence.
 *
 * LIMITS: without a formatted, non-evidence testCommands runner no probe can run and a FAIL row rests on its finding; a PASS
 * row, and a withdrawal, are the reviewer's judgment. A probe runs in the repository with an allow-listed environment and a
 * temporary HOME; there is no filesystem or network sandbox (the same residual as every test command). A probe that changes the tree does
 * not count.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, statSync, lstatSync, rmdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { baseCandidate } from './engine-base-read.mjs';
import { gateRed, specResults, omits } from './gate.mjs';
import { note, estimateMs } from './engine-dag.mjs';
import { retireRunner, leaderStart } from './engine-quiesce.mjs';
import { runnerDeps } from './engine-units.mjs';
import { proofEnv } from './engine-prove.mjs';
import { obligations as classObligations } from './engine-classification.mjs';
import { exactRel } from './engine-security-decl.mjs';

const EFFECTIVENESS = 'test-effectiveness';
const OUTCOMES = ['PASS', 'FAIL', 'NOT_APPLICABLE'];
export const ALL_SUBJECTS = Object.freeze(['behaviour', 'inputs-boundaries', 'repeat-concurrency', 'partial-failure', 'authority-integrity', EFFECTIVENESS]);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const filled = (v) => typeof v === 'string' && v.trim().length > 0;
const no = (code, reasons) => ({ ok: false, code, judgment_point: false, reasons });
const SHAPE = '[{ subject, outcome: "PASS" | "FAIL" | "NOT_APPLICABLE", evidence, probe?: { file, name, source }, withdraws?: [file] }]';
/** The gateRed verdicts that say the probe itself shows nothing; any other refusal is the runner's, not the probe's. */
const NOT_SHOWN = new Set(['spec_not_failing', 'spec_missing', 'non_assertion_failure', 'spec_rewritten', 'spec_skipped']);
const KEPT = /^(PATH|LANG|LC_[A-Z_]+|TZ|TERM|CI|NODE_ENV|TMPDIR|TEMP|TMP|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i;

/** A probe is reviewer-written code: it gets only the variables a test runner needs and a throwaway HOME. */
const probeEnv = (env, home) => ({ ...Object.fromEntries(Object.entries(proofEnv(env)).filter(([k]) => KEPT.test(k))), HOME: home, USERPROFILE: home });
async function sealed(E, fn) {
  const home = mkdtempSync(join(tmpdir(), 'ship-probe-home-'));
  try { return await fn(probeEnv(E.ctx.env ?? process.env, home)); } finally { rmSync(home, { recursive: true, force: true }); }
}

/**
 * A file path inside the repository, outside git metadata and plan records, with no link or non-directory anywhere on it. Test
 * code runs between a check and the next write, so this is asked at every write and restore, not once.
 */
function inRepo(root, file) {
  if (!exactRel(file) || file.split('/').some((x) => x.toLowerCase() === '.git') || file.toLowerCase().startsWith('.specs/')) return false;
  const at = entry(join(root, file));
  return realDirs(root, dirname(file)) && (!at || at.isFile());
}
/** Every existing component of `dir` is a directory itself, never a link. */
const realDirs = (root, dir) => dir === '.' || dir.split('/').every((_, i, parts) => entry(join(root, ...parts.slice(0, i + 1)))?.isDirectory() !== false);
const entry = (p) => { try { return lstatSync(p); } catch { return null; } };
const treeMoved = (E, candidate) => baseCandidate(E.ctx.repoRoot, E.S, E.S.pinned_exclusions).candidate_id !== candidate;

export const adversarialOn = (S) => S?.adversarial === 1;

/** The subjects an original review examines (BRD 10.2), proportional to the classification (BRD 4.4). */
export const examSubjects = (S) => (!adversarialOn(S) ? null : classObligations(S.classification ?? null, S).light
  ? ['behaviour', EFFECTIVENESS]
  : ['inputs-boundaries', 'repeat-concurrency', 'partial-failure', 'authority-integrity', EFFECTIVENESS]);

/** The runner a probe runs under: the first formatted testCommands entry that prints its own report. */
export function probeRunner(config) {
  const hit = Object.entries(config?.testCommands ?? {}).find(([, e]) => e.format && !e.evidence);
  return hit ? { name: hit[0], ...hit[1] } : null;
}

/** Shape, coverage and backing of an original review's rows (null when acceptable). */
export function examRefusal(S, root, input, rows) {
  const want = input?.kind === 'original' ? examSubjects(S) : null;
  if (!want) return null;
  const missing = (why) => no('adversarial_rows_missing', [`the original review must carry adversarial_rows ${SHAPE}, one per subject ${want.join(', ')}: ${why}`]);
  const malformed = (r) => !isObj(r) || !OUTCOMES.includes(r.outcome) || !filled(r.evidence) || (r.withdraws !== undefined && !(Array.isArray(r.withdraws) && r.withdraws.every(filled)));
  if (!Array.isArray(rows)) return missing('no rows');
  if (rows.some(malformed)) return { ...missing('a row is malformed'), subjects: rows.filter(malformed).map((r) => r?.subject).filter(filled) };
  const got = rows.map((r) => r.subject);
  const absent = want.filter((s) => !got.includes(s)), odd = got.filter((s, i) => !ALL_SUBJECTS.includes(s) || got.indexOf(s) !== i);
  if (absent.length || odd.length) return missing(`missing ${absent.join(', ') || 'none'}, unknown or repeated ${odd.join(', ') || 'none'}`);
  const scenarios = rows.filter((r) => r.subject !== EFFECTIVENESS && want.includes(r.subject)); // an extra row never stands in for an owed one
  if (rows.some((r) => r.subject === EFFECTIVENESS && r.outcome === 'NOT_APPLICABLE') || scenarios.every((r) => r.outcome === 'NOT_APPLICABLE'))
    return missing('test-effectiveness is always applicable, and at least one scenario was examined');
  const partial = rows.filter((r) => r.outcome === 'PASS' && omits(r)); // ASTF-164
  if (partial.length) return { ...no('adversarial_rows_unbacked', [`adversarial row(s) ${partial.map((r) => r.subject).join(', ')} PASS with a non-empty omitted[]: what was left out is not verified`]), subjects: partial.map((r) => r.subject) };
  const failed = rows.filter((r) => r.outcome === 'FAIL');
  const fixes = (input.reconciliation?.dispositions ?? []).filter((d) => d?.disposition === 'fix');
  if (failed.length && !(input.primary?.outcome === 'FAIL' && fixes.length))
    return { ...no('adversarial_rows_unbacked', [`adversarial row(s) ${failed.map((r) => r.subject).join(', ')} FAIL: the primary must FAIL with a finding to fix`]), subjects: failed.map((r) => r.subject) };
  // ASTF-164 (BRD 14.8, 19.7): a defect no probe shows names the finding whose confirmed fix verifies it
  const unlinked = failed.filter((r) => (!probeRunner(S.config) || (r.probe === undefined && r.subject === EFFECTIVENESS)) && !fixes.some((d) => d.finding_id === r.finding // the disposition of that source's own finding, as the review gate reads it
      && ((d.source === 'primary' ? input.primary : input.second_opinion)?.findings ?? []).some((x) => x?.id === r.finding)));
  if (unlinked.length) return { ...no('adversarial_rows_unbacked', [`adversarial row(s) ${unlinked.map((r) => r.subject).join(', ')} FAIL without a probe: name the finding to fix in "finding"`]), subjects: unlinked.map((r) => r.subject) };
  if (!probeRunner(S.config)) return null;
  // ASTF-164: a still-owed probe is never replaced at its path (the owed check would be lost): withdraw it, or keep it as recorded
  const withdrawn = new Set(rows.flatMap((r) => r.withdraws ?? []));
  const replaced = failed.filter((r) => owedProbes(S).some((o) => o.probe.file === r.probe?.file && !withdrawn.has(r.probe.file)
    && (o.probe.name !== r.probe.name || o.probe.source !== r.probe.source)));
  const paths = failed.map((r) => r.probe?.file).filter(Boolean);
  replaced.push(...failed.filter((r) => paths.indexOf(r.probe?.file) !== paths.lastIndexOf(r.probe?.file))); // two probes of one review are never one file
  if (replaced.length) return { ...no('adversarial_rows_unbacked', [`adversarial row(s) ${replaced.map((r) => r.subject).join(', ')} reuse the path of a probe still owed: use another file, or withdraw it with evidence`]), subjects: replaced.map((r) => r.subject) };
  for (const r of failed) {
    if (r.probe === undefined && r.subject === EFFECTIVENESS) continue; // a weak test is shown by reading it
    const p = r.probe;
    if (!isObj(p) || !filled(p.name) || !filled(p.source) || !inRepo(root, p.file))
      return { ...missing(`the FAIL row ${r.subject} needs probe { file, name, source }: a new test file in the repository that fails on this candidate`), subjects: [r.subject] };
    if (entry(join(root, p.file))) return { ...missing(`probe file ${p.file} already exists: a probe is a new test file`), subjects: [r.subject] };
  }
  return null;
}

/**
 * Remove a probe file (recorded before it is written). `own`: this gate created it and is still running, so it goes whatever
 * the test did to it. After an interruption, only the exact bytes written are removed.
 */
export async function restoreProbe(E, own = false) {
  const o = E.S?.adversarial_overlay;
  if (!o) return;
  const root = E.ctx.repoRoot, path = join(root, o.file), parent = dirname(o.file), at = entry(path);
  const kept = at?.isDirectory() || (!own && at?.isFile() && o.wrote !== undefined && readFileSync(path, 'utf8') !== o.wrote);
  if (realDirs(root, parent) && !kept) {
    rmSync(path, { force: true }); // a link put there since is removed itself
    // only the directories the probe made, and only while empty: nothing is ever deleted recursively
    for (let d = parent; o.created && d.startsWith(o.created); d = dirname(d)) try { rmdirSync(join(root, d)); } catch { break; }
  } else note(E.S, 'ADVERSARIAL_RESTORE_SKIPPED', { file: o.file }); // the changed tree is left to be seen
  delete E.S.adversarial_overlay;
  await E.commit();
}

/**
 * Run `fn` with the probe source in a NEW file, removed afterwards: an existing file is never written or restored. A path that
 * is not safe or not free gives `blocked`.
 */
async function withProbe(E, probe, blocked, fn) {
  const root = E.ctx.repoRoot, path = join(root, probe.file);
  if (!inRepo(root, probe.file) || entry(path)) return blocked;
  let created = null;
  for (let d = dirname(probe.file); d !== '.' && !existsSync(join(root, d)); d = dirname(d)) created = d;
  E.S.adversarial_overlay = { file: probe.file, created, wrote: probe.source };
  await E.commit();
  let ours = false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    try { writeFileSync(path, probe.source, { flag: 'wx' }); } catch (e) {
      if (e.code === 'EEXIST') { delete E.S.adversarial_overlay; await E.commit(); } // someone else's file: nothing to clean up, now or later
      else rmSync(path, { force: true }); // a partial write is ours to remove, here and now
      throw e;
    }
    ours = true;
    return await fn();
  } finally { await restoreProbe(E, ours); }
}

/** A free name beside `file` for the recorded source: same directory (relative imports) and same suffix (the runner's rules). */
const beside = (file) => `${dirname(file) === '.' ? '' : `${dirname(file)}/`}ship-probe-${randomUUID().slice(0, 8)}-${basename(file)}`;

/** The runner restricted to one file: its other file arguments are dropped, so a pass is that file's (gate.mjs soleFile). */
export function commandFor(E, runner, file) {
  const isFile = (a) => { try { return !a.startsWith('-') && statSync(join(E.ctx.repoRoot, a)).isFile(); } catch { return false; } };
  // Vitest's explicit project configuration is an option value, not a test selection.
  const args = (runner.args ?? []).filter((a, i, all) => !isFile(a)
    || (runner.format === 'vitest-json' && ['--config', '-c'].includes(all[i - 1])));
  return { cmd: runner.cmd, args: [...args, file] };
}

/** The status of the named test of `file` as the tree stands: pass | fail | missing | skip... | unrun. */
async function runSpec(E, runner, spec, env) {
  const command = commandFor(E, runner, spec.file), deps = runnerDeps(E, env);
  const a = { attempt_id: deps.newAttemptId(), kind: 'proof', node: 'adversarial', status: 'intent', resources: [] };
  E.S.attempts.push(a);
  await E.commit();
  let result;
  try {
    const launch = await deps.spawnRunner({ attempt_id: a.attempt_id, command, resources: [], env });
    Object.assign(a, { pid: launch.pid, pgid: launch.pgid, leader_start: leaderStart(launch.pgid), status: 'running' });
    await E.commit();
    launch.release();
    result = await launch.done;
  } catch (e) { result = { exitCode: null, timedOut: false, error: e.message, quiescent: true }; }
  if (!(await retireRunner(E.S, a, E.alive, result, () => E.verifyBinding()))) { a.status = 'unknown'; await E.commit(); return 'unrun'; }
  a.envelope = { exitCode: result.exitCode, timedOut: result.timedOut };
  await E.commit();
  return specResults([spec], [{ cmd: command.cmd, format: runner.format, stdout: result.stdout ?? '', truncated: result.truncated === true || result.timedOut === true, args: command.args }])[0].status;
}

/**
 * Run each FAIL row's probe on the frozen candidate (existing RED gate: the named test must fail by assertion). The evidence
 * goes on the row, which the review record keeps. -> a refusal, or null.
 */
export async function probeDefects(E, input, rows, candidate) {
  const runner = input?.kind === 'original' && adversarialOn(E.S) ? probeRunner(E.S.config) : null;
  if (!runner) return null;
  for (const r of rows.filter((x) => x.outcome === 'FAIL' && x.probe)) {
    const spec = { file: r.probe.file, name: r.probe.name };
    const v = await sealed(E, (env) => withProbe(E, r.probe, { ok: false, code: 'spec_missing', reasons: ['a link is on the probe path'] }, async () => {
      const got = await gateRed({ state: E.S, node: 'adversarial', command: commandFor(E, runner, spec.file), format: runner.format, specs: [spec],
        baselineCandidate: candidate, timeoutMs: estimateMs(E.S.config.timeoutMs), resources: [], slot: { map: 'red_adversarial', key: `${input.review_execution}/${r.subject}` } }, runnerDeps(E, env));
      E.S = got.state;
      return got;
    }));
    const unsupported = (why) => ({ ...no('adversarial_probe_unsupported', [`the probe of ${r.subject} ${why}`]), subjects: [r.subject] });
    if (!v.ok) {
      if (!NOT_SHOWN.has(v.code)) { const { state: _state, ...out } = v; return out; } // the runner's refusal, not the probe's
      return unsupported(`does not show the defect on this candidate (${v.code}): ${v.reasons.join('; ')}`);
    }
    if (treeMoved(E, candidate)) {
      delete E.S.gates.red_adversarial[`${input.review_execution}/${r.subject}`];
      return unsupported('changed the work tree: a probe only reads it');
    }
    r.first_failure = { candidate_id: candidate, attempt_id: v.evidence.attempt_id, spec_digest: v.evidence.spec_digests[spec.file] };
  }
  return null;
}

/** The latest original of the chain: the examination of record. */
const examined = (S) => S.review_chain.filter((r) => r.kind === 'original').at(-1);
/** Every probed defect of any original, unless a later original withdrew its test with evidence. */
export function owedProbes(S) {
  const owed = new Map();
  for (const o of S.review_chain.filter((r) => r.kind === 'original')) {
    for (const f of (o.adversarial_rows ?? []).flatMap((r) => r.withdraws ?? [])) owed.delete(f);
    for (const r of o.adversarial_rows ?? []) if (r.outcome === 'FAIL' && r.probe && r.first_failure) owed.set(r.probe.file, r);
  }
  return [...owed.values()];
}

/** Every owed probe on the current tree: the committed file and the recorded source both pass. -> failures. */
async function openProbes(E, candidate) {
  const runner = probeRunner(E.S.config), open = [];
  for (const r of owedProbes(E.S)) {
    const spec = { file: r.probe.file, name: r.probe.name };
    const [committed, recorded] = await sealed(E, async (env) => {
      const c = inRepo(E.ctx.repoRoot, spec.file) && entry(join(E.ctx.repoRoot, spec.file)) ? // a directory replaced by a link since is never followed
        await runSpec(E, runner, spec, env) : 'missing';
      const again = { ...r.probe, file: beside(spec.file) };
      return [c, c === 'pass' ? await withProbe(E, again, 'unrun', () => runSpec(E, runner, { file: again.file, name: spec.name }, env)) : 'unrun'];
    });
    if (committed !== 'pass' || recorded !== 'pass') open.push(`${r.subject}: ${spec.file} "${spec.name}" is ${committed !== 'pass' ? `${committed} as committed` : `${recorded} as first recorded`}`);
  }
  if (!open.length && owedProbes(E.S).length && treeMoved(E, candidate)) open.push('running the probes changed the work tree');
  return open;
}

/** A confirmation cannot pass while a probed defect is still shown: the engine's run overrides the reviewer's verdict. */
export async function confirmProbes(E, input, candidate) {
  if (input?.kind !== 'confirmation' || !adversarialOn(E.S) || input.primary?.outcome !== 'PASS') return input;
  const open = await openProbes(E, candidate);
  if (!open.length) return input;
  note(E.S, 'ADVERSARIAL_UNFIXED', { review_execution: input.review_execution, open });
  return { ...input, primary: { ...input.primary, outcome: 'FAIL', failed_findings: [...(input.primary.checked_findings ?? [])], evidence: `engine: ${open.join('; ')}` } };
}

/** gate ship-ready: the examination exists, and every probed defect passes on this candidate. */
export async function examShipRefusal(E, candidate) {
  if (!adversarialOn(E.S)) return null;
  const rows = examined(E.S)?.adversarial_rows;
  if (!rows) return no('adversarial_unexamined', ['no post-BUILD adversarial examination is recorded for the accepted review']);
  if (E.S.adversarial_verified?.candidate_id === candidate && E.S.adversarial_verified.review_execution === examined(E.S).review_execution) return null;
  const open = await openProbes(E, candidate);
  if (open.length) return no('adversarial_unfixed', open);
  E.S.adversarial_verified = { candidate_id: candidate, review_execution: examined(E.S).review_execution, probes: owedProbes(E.S).map((r) => r.probe.file) };
  return null;
}

/** What SHIP_READY reports: each subject's result and the committed abuse tests. */
export const examSummary = (S) => (adversarialOn(S) ? (examined(S)?.adversarial_rows ?? []).map((r) => ({ subject: r.subject, outcome: r.outcome, evidence: r.evidence,
  ...(r.probe ? { test: { file: r.probe.file, name: r.probe.name }, first_failure: r.first_failure } : {}) })) : []);
