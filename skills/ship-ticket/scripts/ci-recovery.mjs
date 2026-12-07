/**
 * ASTF-156 (BRD 7.1-7.3, 11.7, 15.5, 16.2, 16.3, 17.3, 17.4): autonomous recovery of a required CI failure of the published head,
 * inside the supervisor's normal path (merge-ops.mjs mergeStep: Manual validation or an Automatic merge attempt). A hard `ci_failed`
 * of the published head is no longer a terminal record: it is routed here, and the red capture (`<op input>.ci`, the child's
 * `ci_evidence`) is the evidence. No new engine, scheduler, approval layer or CI framework: every step reuses an existing mechanism.
 *
 *   transient    every red item ran no step on no runner (merge-ops ciEvidence `not_started`): ONE re-request of the head's red runs
 *                (`ci.rerun`, a merge-ops child, one per head, never replayed whatever it returned), then the head's CI is read again
 *                (a new validation or merge attempt). Red again: parked (`ci_runner_unavailable`). A job that executed is never re-run.
 *   diagnosis    otherwise ONE read-only agent op per head (`ci.diagnose`, the RCA's route: the run's strong tier, no new model routing)
 *                given the failing checks, their jobs and failed steps, annotations, the failed log tails and the earlier attempts of this
 *                ticket; reply { class: implementation | test | transient | external, cause, evidence, paths, brief, repeats }. A failed
 *                provider is retried on the existing pacing; an unreadable reply Blocks the ticket alone.
 *   external     (or a diagnosed transient of a job that ran: never a blind re-run) parked `ci_external`: the SAME head is read again
 *                on the existing back-off (a later green continues, nothing is journal-Blocked); `run` reports the park, it never spins.
 *   correction   implementation | test: ONE recorded technical deviation (ASTF-133 `run-engine deviate`, authorized_by factory:supervisor,
 *                id `ci-<head 12>`: idempotent across interruption) with a corrective brief. The existing mechanisms carry it out: drive,
 *                the deviation's fresh original review (rx-dev-*), the proof and SHIP_READY of the new candidate, then publication of a
 *                follow-up commit to the SAME PR (publish-ops.mjs) and a new validation of the new head.
 * Refusals (this ticket alone is Blocked, others continue): a correction naming a CI definition path outside the approved write set
 * (`ci_correction_protected_path`), a RED spec on a run that cannot re-establish RED after the implementation (`ci_correction_red_spec`),
 * a correction spanning nodes, or new and existing files at once (`ci_correction_unsupported`), and no progress (`ci_recovery_no_progress`):
 * the same head red again after its correction, or a diagnosis that repeats an earlier attempt on the same failing checks.
 * Decisions are read from the engine state (S.deviations) and the journal, never from elapsed time; nothing is counted toward a Block.
 */
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { opId } from './supervisor-journal.mjs';
import { under, overlap } from './engine-dag.mjs';
import { neededPaths, exactPaths } from './engine-deviation.mjs';

export const RERUN_OP = 'ci.rerun';
export const DIAGNOSE_OP = 'ci.diagnose';
export const CORRECT_OP = 'ci.deviate';
export const CI_CLASSES = Object.freeze(['implementation', 'test', 'transient', 'external']);
/** CI definition and required-check configuration: never added by a correction beyond the approved write set. */
const CI_DEFINITION = [/^\.github\//, /^\.gitlab-ci\.ya?ml$/, /^\.gitlab\//, /^\.circleci\//, /^azure-pipelines\.ya?ml$/, /^\.azure-pipelines\//,
  /^Jenkinsfile$/, /^\.buildkite\//, /^bitbucket-pipelines\.ya?ml$/, /^\.travis\.ya?ml$/];
export const isCiDefinition = (p) => CI_DEFINITION.some((re) => re.test(p));
export const deviationIdOf = (head) => `ci-${head.slice(0, 12)}`;
const DEVIATE_TRANSIENT = new Set(['lock_held', 'lock_timeout', 'deviation_timeout']);
const PROMPT_LOG_BYTES = 6000, PROMPT_ANNOTATIONS = 30;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');
const norm = (s) => str(s).toLowerCase().replace(/\s+/g, ' ').trim();

/** The failing check names of a red evidence op: the child's evidence, else the ci_failed failure's detail. */
export function failedOf(ev) {
  const e = ev?.result?.ci_evidence;
  if (Array.isArray(e?.failed) && e.failed.length) return [...e.failed].map(String).sort();
  const f = (ev?.result?.failures ?? []).find((x) => x?.code === 'ci_failed');
  return String(f?.detail ?? '').split(',').map((x) => x.trim()).filter(Boolean).sort();
}

/** A diagnosis reply, validated: -> { ok, d } | { ok: false, reason }. */
export function readDiagnosis(raw) {
  if (!isObj(raw)) return { ok: false, reason: 'the reply is not a JSON object' };
  if (!CI_CLASSES.includes(raw.class)) return { ok: false, reason: `class ${JSON.stringify(raw.class ?? null)} is not one of ${CI_CLASSES.join(', ')}` };
  if (!str(raw.cause).trim()) return { ok: false, reason: 'no cause' };
  const evidence = Array.isArray(raw.evidence) ? raw.evidence.map(String).filter((x) => x.trim()) : [];
  const d = { class: raw.class, cause: str(raw.cause).trim(), evidence, paths: Array.isArray(raw.paths) ? raw.paths : [], brief: str(raw.brief).trim(),
    repeats: typeof raw.repeats === 'string' && raw.repeats.trim() ? raw.repeats.trim() : null };
  if (['implementation', 'test'].includes(d.class)) {
    if (!evidence.length) return { ok: false, reason: 'a correction needs evidence from the failure' };
    if (!d.brief) return { ok: false, reason: 'a correction needs a brief' };
    const paths = neededPaths(d.paths);
    if (!paths.length || paths.length !== d.paths.length) return { ok: false, reason: 'a correction names exact repository-relative paths (no glob, directory step or absolute path)' };
    d.paths = paths;
  }
  return { ok: true, d };
}

/**
 * The deviation(s) a correction records, or a refusal: { ok, node, paths (new files) } | { ok: false, code, reason }. The approved
 * write set is the nodes' writes minus what deviations added; a path is covered by the node whose writes contain it.
 */
export function correctionShape(S, paths) {
  const nodes = Object.entries(isObj(S?.nodes) ? S.nodes : {});
  const added = exactPaths(S);
  const approved = nodes.flatMap(([, n]) => (n.writes ?? []).filter((w) => !added.has(w)));
  const prot = paths.filter((p) => isCiDefinition(p) && !under(p, approved));
  if (prot.length) return { ok: false, code: 'ci_correction_protected_path', reason: `the correction names CI definition path(s) outside the approved write set: ${prot.join(', ')}; a required check is never changed by the Factory (the owner decides)` };
  const red = nodes.flatMap(([id, n]) => (n.redSpecs ?? []).filter((sp) => paths.some((p) => overlap(sp.file, p))).map((sp) => `${sp.file} (node ${id})`));
  if (red.length && !S?.succession) return { ok: false, code: 'ci_correction_red_spec', reason: `the correction changes RED spec(s) ${red.join(', ')}: on this run RED cannot be re-established once the implementation exists, so the owner decides` };
  const owner = (p) => nodes.find(([, n]) => under(p, n.writes ?? []))?.[0] ?? null;
  const covered = [...new Set(paths.map(owner).filter(Boolean))];
  const fresh = paths.filter((p) => !owner(p));
  if (covered.length > 1) return { ok: false, code: 'ci_correction_unsupported', reason: `the correction spans the write sets of nodes ${covered.join(', ')}: one corrective work item writes one node's set` };
  if (covered.length && fresh.length) return { ok: false, code: 'ci_correction_unsupported', reason: `the correction both edits ${covered[0]}'s files and adds new file(s) ${fresh.join(', ')}: one corrective work item cannot do both` };
  if (!nodes.length) return { ok: false, code: 'ci_correction_unsupported', reason: 'the run has no node' };
  return { ok: true, node: covered[0] ?? nodes[0][0], paths: fresh };
}

function readLines(file, max) {
  try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(0, max); } catch { return []; }
}

/** The diagnosis prompt: the failure evidence of this head and every earlier attempt of the ticket. */
function diagnosisPrompt(t, S, pub, ev, earlier) {
  const e = ev.result?.ci_evidence ?? {};
  const dir = `${ev.files?.input}.ci`;
  let annotations = [];
  try { for (const f of readdirSync(join(dir, 'annotations'))) annotations.push(...readLines(join(dir, 'annotations', f), PROMPT_ANNOTATIONS)); } catch { /* none */ }
  annotations = annotations.slice(0, PROMPT_ANNOTATIONS);
  const logs = (Array.isArray(e.logs) ? e.logs : []).map((f) => { let x = ''; try { x = readFileSync(f, 'utf8'); } catch { x = '(unreadable)'; } return `--- ${f.split('/').pop()}\n${x.slice(-PROMPT_LOG_BYTES)}`; });
  const writes = Object.fromEntries(Object.entries(S?.nodes ?? {}).map(([id, n]) => [id, n.writes ?? []]));
  const reds = Object.entries(S?.nodes ?? {}).flatMap(([, n]) => (n.redSpecs ?? []).map((sp) => sp.file));
  return [`# ship-ticket CI failure diagnosis: ticket ${t.key}, run ${t.run_id} (leg ci_diagnosis)`,
    `The required CI of the published head ${pub.head_sha} (PR ${pub.repo}#${pub.number}, base ${pub.base}) is red. You are read-only: diagnose, change nothing.`,
    `Failing checks: ${JSON.stringify(failedOf(ev))}.`,
    `Failed jobs (steps executed, failed steps): ${JSON.stringify(e.jobs ?? [])}.`,
    `Annotations: ${annotations.length ? annotations.join('\n') : 'none'}.`,
    `Failed job log tails:\n${logs.length ? logs.join('\n') : '(none captured)'}`,
    `The approved write set by node: ${JSON.stringify(writes)}. RED specs (failing-first evidence): ${JSON.stringify(reds)}.`,
    `Earlier correction attempts of this ticket (${earlier.length}): ${JSON.stringify(earlier)}. If this failure is the SAME cause as one of them, name its head in "repeats" and propose a CHANGED approach only if one exists; restating an earlier correction is not a change.`,
    'Classify the cause: "implementation" (the change under review is wrong), "test" (a test of this change is wrong, not the product), "transient" (infrastructure flakiness: a re-run might pass) or "external" (outside this change: a service, a secret, a quota, the base branch, CI configuration). Never propose weakening, skipping or deleting a check or test to make CI pass, and never a CI definition change (.github/** and the like): name the cause external instead.',
    'Reply with ONLY JSON { "class": "implementation" | "test" | "transient" | "external", "cause": string, "evidence": [string] (quote the log line or annotation that shows it), "paths": [string] (the exact files a correction changes; empty unless implementation or test), "brief": string (the corrective instruction for the builder: what to change and how it is verified), "repeats": string | null }.', ''].join('\n\n');
}

/** The corrective brief (deterministic bytes: the deviation binds its digest; a re-record writes the same file). */
function briefText(t, pub, failed, d, ev) {
  return [`# CI correction ${deviationIdOf(pub.head_sha)} for ${t.key} (run ${t.run_id})`, '',
    `The required CI of the published head ${pub.head_sha} failed: ${failed.join(', ')}. Diagnosis ${ev}: ${d.class}.`, '',
    `Cause: ${d.cause}`, '', 'Evidence:', ...d.evidence.map((x) => `- ${x}`), '', `Files: ${d.paths.join(', ')}`, '', 'Correction:', d.brief, '',
    'Keep every check and test meaningful: never weaken, skip or delete one to make CI pass. Write only the files named above.', ''].join('\n');
}

/**
 * The recovery step of a red head. `ev`: the recorded validation (Manual) or merge attempt (Automatic) whose failures carry a hard
 * ci_failed. `io`: { recheck() (read this head's CI again: a NEW op, so the red capture stays), rerun({ runs, trigger }) }.
 * ctx (supervisor): { deps: { now, deviate, runDir }, launch, agentJson, providerWait, agentBound, repo, manifest }.
 */
export async function ciRecover(J, ctx, t, S, pub, ev, io) {
  const H = pub.head_sha, key = t.key, repo = ctx.repo(t), devId = deviationIdOf(H);
  const failed = failedOf(ev), e = ev.result?.ci_evidence ?? {};
  const block = async (code, reason, extra = {}) => ({ blocked: await J.block(key, code, reason, { head: H, ...extra }) });
  // the correction of this very head was carried out and reviewed, and the head did not change: nothing changed it
  if ((S?.deviations ?? []).some((d) => d.id === devId)) return block('ci_recovery_no_progress', `the CI correction ${devId} was carried out and reviewed, and the same head ${H} is red again (${failed.join(', ')})`);
  // paced re-reads of the SAME head (a later green continues): never a Block, never elapsed-time; `run` reports the park
  const park = async (code, reason) => {
    const all = (J.doc.ci_recovery ??= {});
    let rec = all[key];
    const now = ctx.deps.now();
    if (!rec || rec.head !== H || rec.code !== code) { rec = all[key] = { head: H, code, reason, checks: 1, since: now, last_at: now }; await J.commit(); }
    const w = ctx.providerWait(ctx, rec.checks, rec.last_at, code);
    if (w) return { parked: 'ci_external', cause: code, reason, retry_after_ms: w.retry_after_ms, checks: rec.checks };
    rec.checks += 1; rec.last_at = now;
    await J.commit();
    return { ci_recheck: code, ...(await io.recheck()) };
  };
  // ---- transient: every red item never started on a runner: ONE re-request of this head, then its CI is read again
  if (e.not_started === true) {
    const rr = J.op(opId(repo, key, RERUN_OP, `h${H}`));
    if (!rr) return Array.isArray(e.runs) && e.runs.length ? { ci_rerun: await io.rerun({ runs: e.runs, trigger: ev.op_id }) }
      : park('ci_runner_unavailable', 'the red jobs never started and name no run to re-request');
    if (rr.state !== 'recorded') return { waiting: 'ci rerun live', op_id: rr.op_id };
    if (rr.trigger === ev.op_id) return { ci_recheck: 'after_rerun', rerun: rr.result?.outcome ?? null, ...(await io.recheck()) };
    return park('ci_runner_unavailable', `the jobs of ${H} still never started after one re-request (${rr.result?.outcome ?? 'unknown'}): infrastructure, not this change`);
  }
  // ---- diagnosis: one read-only agent op per head (a failed provider is retried on the existing pacing)
  const diags = Object.values(J.doc.ops).filter((o) => o.ticket === key && o.op === DIAGNOSE_OP);
  const mine = diags.filter((o) => o.gen === `h${H}` || o.gen.startsWith(`h${H}.`));
  const cur = mine.at(-1) ?? null;
  const earlier = diags.filter((o) => !mine.includes(o) && o.state === 'recorded' && isObj(o.diagnosis))
    .map((o) => ({ head: o.head, failing: o.failing ?? [], class: o.diagnosis.class, cause: o.diagnosis.cause, paths: o.diagnosis.paths ?? [] }));
  const launchDiag = (gen) => ctx.launch(J, ctx, t, { op: DIAGNOSE_OP, gen, bound: ctx.agentBound, nodeId: 'ci-diagnose', prompt: diagnosisPrompt(t, S, pub, ev, earlier),
    route: { provider: S?.config?.provider, modelMap: S?.config?.modelMap ?? {}, billing: S?.config?.billing },
    ...(S?.config?.modelMap?.strong ? { requested: { provider: S.config.provider, model: S.config.modelMap.strong } } : {}),
    record: { head: H, failing: failed, evidence_op: ev.op_id } });
  if (!cur) return { ci_diagnosis: await launchDiag(`h${H}`) };
  if (cur.state !== 'recorded') return { waiting: 'ci diagnosis live', op_id: cur.op_id };
  if (cur.result?.outcome !== 'ran') { // the provider or its process failed: paced, then a derived generation (never a Block)
    const w = ctx.providerWait(ctx, mine.length, cur.result?.at, 'ci_diagnosis');
    return w ?? { ci_diagnosis: await launchDiag(`h${H}.a${mine.length + 1}`) };
  }
  let d = cur.diagnosis ?? null;
  if (!d) {
    const r = readDiagnosis(ctx.agentJson(cur));
    if (!r.ok) return block('ci_diagnosis_unreadable', `CI diagnosis ${cur.op_id}: ${r.reason}`, { op_id: cur.op_id });
    d = r.d;
    J.doc.ops[cur.op_id].diagnosis = d; // the validated reply, on its own recorded op (the next attempts read it as an earlier attempt)
    await J.commit();
  }
  if (['external', 'transient'].includes(d.class)) return park('ci_external', `${d.class}: ${d.cause}`);
  // ---- no progress: the diagnosis repeats an earlier attempt on the same failing checks (key-based, never a count)
  const same = (x) => JSON.stringify(x.failing) === JSON.stringify(failed);
  const rep = earlier.find((x) => same(x) && ((d.repeats && x.head && (x.head === d.repeats || x.head.startsWith(d.repeats) || d.repeats.startsWith(x.head.slice(0, 12)))) || norm(x.cause) === norm(d.cause)));
  if (rep) return block('ci_recovery_no_progress', `the correction of ${H} repeats the earlier attempt of ${rep.head} (${failed.join(', ')}: ${d.cause}); a changed approach is needed`, { op_id: cur.op_id });
  // ---- correction: one recorded technical deviation (ASTF-133), idempotent by its id
  const shape = correctionShape(S, d.paths);
  if (!shape.ok) return block(shape.code, shape.reason, { op_id: cur.op_id });
  const cid = opId(repo, key, CORRECT_OP, `h${H}`);
  let c = J.op(cid);
  if (c?.state === 'recorded' && c.result?.outcome === 'refused') return block(c.result.code ?? 'ci_correction_refused', c.result.reason ?? 'the engine refused the correction', { op_id: cid });
  if (c?.state === 'intent' && Number.isFinite(c.last_at)) { // a held lock or a timeout before: paced on the existing back-off, then made again (idempotent by id)
    const w = ctx.providerWait(ctx, c.transient ?? 1, c.last_at, 'ci_deviate');
    if (w) return { parked: 'ci_correction_transient', code: c.last_code ?? null, retry_after_ms: w.retry_after_ms };
  }
  const brief = join(ctx.deps.runDir(t), 'ci-recovery', `${devId}.md`);
  mkdirSync(join(ctx.deps.runDir(t), 'ci-recovery'), { recursive: true });
  writeFileSync(brief, briefText(t, pub, failed, d, cur.op_id), { mode: 0o600 });
  const input = { id: devId, objective: S.plan_digest, authorized_by: 'factory:supervisor', node: shape.node, ...(shape.paths.length ? { paths: shape.paths } : {}), brief,
    reason: `CI correction of the published head ${H} (${failed.join(', ')}): ${d.class} defect: ${d.cause}`.slice(0, 1000) };
  if (!c) c = await J.intent({ op_id: cid, ticket: key, kind: 'call', op: CORRECT_OP, gen: `h${H}`, deviation: devId, diagnosis_op: cur.op_id });
  try {
    const r = await ctx.deps.deviate(t, input, { wave: ctx.manifest?.wave_id });
    await J.move(cid, 'recorded', { result: { outcome: 'recorded', code: r?.code ?? null, node: shape.node } });
    return { ci_corrected: devId, node: shape.node };
  } catch (err) {
    if (DEVIATE_TRANSIENT.has(err.code)) { // a held lock or a timeout: it may have taken effect; the engine state decides next time
      await J.update(cid, { transient: (c.transient ?? 0) + 1, last_at: ctx.deps.now(), last_code: err.code });
      return { parked: 'ci_correction_transient', code: err.code };
    }
    await J.move(cid, 'recorded', { result: { outcome: 'refused', code: err.code ?? 'ci_correction_refused', reason: String(err.message ?? '').slice(0, 500) } });
    return block(err.code ?? 'ci_correction_refused', err.message, { op_id: cid });
  }
}

/** settle() of an interrupted correction call: recorded when the engine holds its deviation, else left for ciRecover (idempotent by id). */
export async function settleCorrection(J, S, o) {
  if (o.state === 'recorded') return o;
  if ((S?.deviations ?? []).some((d) => d.id === o.deviation)) return J.move(o.op_id, 'recorded', { result: { outcome: 'recorded', reconciled: true } });
  return o;
}
