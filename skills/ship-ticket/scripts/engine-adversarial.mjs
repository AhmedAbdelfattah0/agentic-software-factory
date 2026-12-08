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
 * both the committed file and the recorded source, and both must pass.
 *
 * LIMITS: without a formatted, non-evidence testCommands runner no probe can run and a FAIL row rests on its finding; a PASS
 * row is the reviewer's judgment. The probe runs in the repository with the proof environment, like any committed test.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { gateRed, specResults } from './gate.mjs';
import { note, estimateMs } from './engine-dag.mjs';
import { retireRunner, leaderStart } from './engine-quiesce.mjs';
import { runnerDeps } from './engine-units.mjs';
import { proofEnv } from './engine-prove.mjs';
import { obligations as classObligations } from './engine-classification.mjs';
import { exactRel } from './engine-security-decl.mjs';

const EFFECTIVENESS = 'test-effectiveness';
const OUTCOMES = ['PASS', 'FAIL', 'NOT_APPLICABLE'];
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const filled = (v) => typeof v === 'string' && v.trim().length > 0;
const no = (code, reasons) => ({ ok: false, code, judgment_point: false, reasons });
const SHAPE = '[{ subject, outcome: "PASS" | "FAIL" | "NOT_APPLICABLE", evidence, probe?: { file, name, source } }]';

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
  if (!Array.isArray(rows) || rows.some((r) => !isObj(r) || !OUTCOMES.includes(r.outcome) || !filled(r.evidence))) return missing('a row is absent or malformed');
  const got = rows.map((r) => r.subject);
  const absent = want.filter((s) => !got.includes(s)), odd = got.filter((s, i) => !want.includes(s) || got.indexOf(s) !== i);
  if (absent.length || odd.length) return missing(`missing ${absent.join(', ') || 'none'}, unknown or repeated ${odd.join(', ') || 'none'}`);
  const scenarios = rows.filter((r) => r.subject !== EFFECTIVENESS);
  if (rows.some((r) => r.subject === EFFECTIVENESS && r.outcome === 'NOT_APPLICABLE') || scenarios.every((r) => r.outcome === 'NOT_APPLICABLE'))
    return missing('test-effectiveness is always applicable, and at least one scenario was examined');
  const failed = rows.filter((r) => r.outcome === 'FAIL');
  const fixes = (input.reconciliation?.dispositions ?? []).filter((d) => d?.disposition === 'fix');
  if (failed.length && !(input.primary?.outcome === 'FAIL' && fixes.length))
    return no('adversarial_rows_unbacked', [`adversarial row(s) ${failed.map((r) => r.subject).join(', ')} FAIL: the primary must FAIL with a finding to fix`]);
  if (!probeRunner(S.config)) return null;
  for (const r of failed) {
    if (r.probe === undefined && r.subject === EFFECTIVENESS) continue; // a weak test is shown by reading it
    const p = r.probe;
    if (!isObj(p) || !exactRel(p.file) || p.file.startsWith('.git/') || p.file.startsWith('.specs/') || !filled(p.name) || !filled(p.source))
      return missing(`the FAIL row ${r.subject} needs probe { file, name, source }: a new test file that fails on this candidate`);
    if (existsSync(join(root, p.file))) return missing(`probe file ${p.file} already exists: a probe is a new test file`);
  }
  return null;
}

/** Remove or restore a probe file an interrupted gate left (recorded before it is written). */
export async function restoreProbe(E) {
  const o = E.S?.adversarial_overlay;
  if (!o) return;
  const path = join(E.ctx.repoRoot, o.file);
  if (o.original === null) rmSync(path, { force: true });
  else writeFileSync(path, Buffer.from(o.original, 'base64'));
  if (o.created) rmSync(join(E.ctx.repoRoot, o.created), { recursive: true, force: true });
  delete E.S.adversarial_overlay;
  await E.commit();
}

/** Run `fn` with the probe source at its path; what was there is put back. */
async function withProbe(E, probe, fn) {
  const root = E.ctx.repoRoot, path = join(root, probe.file);
  let created = null;
  for (let d = dirname(probe.file); d !== '.' && !existsSync(join(root, d)); d = dirname(d)) created = d;
  E.S.adversarial_overlay = { file: probe.file, original: existsSync(path) ? readFileSync(path).toString('base64') : null, created };
  await E.commit();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, probe.source);
    return await fn();
  } finally { await restoreProbe(E); }
}

/** The runner restricted to one file: its other file arguments are dropped, so a pass is that file's (gate.mjs soleFile). */
function commandFor(E, runner, file) {
  const isFile = (a) => { try { return !a.startsWith('-') && statSync(join(E.ctx.repoRoot, a)).isFile(); } catch { return false; } };
  return { cmd: runner.cmd, args: [...(runner.args ?? []).filter((a) => !isFile(a)), file] };
}

/** The status of the named test of `file` as the tree stands: pass | fail | missing | skip... | unrun. */
async function runSpec(E, runner, spec) {
  const command = commandFor(E, runner, spec.file), deps = runnerDeps(E);
  const a = { attempt_id: deps.newAttemptId(), kind: 'proof', node: 'adversarial', status: 'intent', resources: [] };
  E.S.attempts.push(a);
  await E.commit();
  let result;
  try {
    const launch = await deps.spawnRunner({ attempt_id: a.attempt_id, command, resources: [], env: proofEnv(E.ctx.env ?? process.env) });
    Object.assign(a, { pid: launch.pid, pgid: launch.pgid, leader_start: leaderStart(launch.pgid), status: 'running' });
    await E.commit();
    launch.release();
    result = await launch.done;
  } catch (e) { result = { exitCode: null, timedOut: false, error: e.message, quiescent: true }; }
  if (!(await retireRunner(E.S, a, E.alive, result, () => E.verifyBinding()))) { a.status = 'unknown'; await E.commit(); return 'unrun'; }
  a.envelope = { exitCode: result.exitCode, timedOut: result.timedOut };
  await E.commit();
  return specResults([spec], [{ format: runner.format, stdout: result.stdout ?? '', truncated: result.truncated === true || result.timedOut === true, args: command.args }])[0].status;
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
    const v = await withProbe(E, r.probe, async () => {
      const got = await gateRed({ state: E.S, node: 'adversarial', command: commandFor(E, runner, spec.file), format: runner.format, specs: [spec],
        baselineCandidate: candidate, timeoutMs: estimateMs(E.S.config.timeoutMs), resources: [], slot: { map: 'red_adversarial', key: `${input.review_execution}/${r.subject}` } }, runnerDeps(E));
      E.S = got.state;
      return got;
    });
    if (!v.ok && !['red_not_failing', 'spec_missing', 'spec_not_failing', 'spec_skipped'].includes(v.code) && v.judgment_point) return v; // the runner failed, not the probe
    if (!v.ok) return { ...no('adversarial_probe_unsupported', [`the probe of ${r.subject} does not show the defect on this candidate (${v.code}): ${v.reasons.join('; ')}`]), subject: r.subject };
    r.first_failure = { candidate_id: candidate, attempt_id: v.evidence.attempt_id, spec_digest: v.evidence.spec_digests[spec.file] };
  }
  return null;
}

/** The accepted examination: the latest original of the chain. */
const examined = (S) => S.review_chain.filter((r) => r.kind === 'original').at(-1);
const owedProbes = (S) => (examined(S)?.adversarial_rows ?? []).filter((r) => r.outcome === 'FAIL' && r.probe && r.first_failure);

/** Every probe of the examination on the current tree: the committed file and the recorded source both pass. -> failures. */
async function openProbes(E) {
  const runner = probeRunner(E.S.config), open = [];
  for (const r of owedProbes(E.S)) {
    const spec = { file: r.probe.file, name: r.probe.name };
    const committed = existsSync(join(E.ctx.repoRoot, spec.file)) ? await runSpec(E, runner, spec) : 'missing';
    const recorded = committed === 'pass' ? await withProbe(E, r.probe, () => runSpec(E, runner, spec)) : 'unrun';
    if (committed !== 'pass' || recorded !== 'pass') open.push(`${r.subject}: ${spec.file} "${spec.name}" is ${committed !== 'pass' ? `${committed} as committed` : `${recorded} as first recorded`}`);
  }
  return open;
}

/** A confirmation cannot pass while a probed defect is still shown: the engine's run overrides the reviewer's verdict. */
export async function confirmProbes(E, input) {
  if (input?.kind !== 'confirmation' || !adversarialOn(E.S) || input.primary?.outcome !== 'PASS') return input;
  const open = await openProbes(E);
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
  const open = await openProbes(E);
  if (open.length) return no('adversarial_unfixed', open);
  E.S.adversarial_verified = { candidate_id: candidate, review_execution: examined(E.S).review_execution, probes: owedProbes(E.S).map((r) => r.probe.file) };
  return null;
}

/** What SHIP_READY reports: each subject's result and the committed abuse tests. */
export const examSummary = (S) => (adversarialOn(S) ? (examined(S)?.adversarial_rows ?? []).map((r) => ({ subject: r.subject, outcome: r.outcome, evidence: r.evidence,
  ...(r.probe ? { test: { file: r.probe.file, name: r.probe.name }, first_failure: r.first_failure } : {}) })) : []);
