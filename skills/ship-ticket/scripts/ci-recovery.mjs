/**
 * ASTF-156 (BRD 7.1-7.3, 11.7, 12.8-12.12, 15.5, 16.2, 16.3, 17.3, 17.4): autonomous recovery of a required CI failure of the published
 * head, inside the supervisor's normal path (merge-ops.mjs mergeStep: Manual validation or an Automatic merge attempt). A hard `ci_failed`
 * of the published head is no longer a terminal record: it is routed here, and the red capture (`<op input>.ci`, the child's
 * `ci_evidence`) is the evidence. No new engine, scheduler, approval layer or CI framework: every step reuses an existing mechanism.
 *
 *   transient    every red item ran no step on no runner (merge-ops ciEvidence `not_started`): ONE re-request of exactly those runs
 *                (`ci.rerun`, a merge-ops child, one per head, never replayed whatever it returned; each run is re-read right before its
 *                POST), then the head's CI is read again (a new validation or merge attempt). Still red: diagnosed like any red.
 *   diagnosis    ONE read-only agent op per captured failure (`ci.diagnose`, keyed by the head AND the red evidence: new evidence on the same
 *                head is diagnosed again; the RCA's route: the run's strong tier, no new model routing) given the failing checks, their jobs
 *                and failed steps, annotations, the failed log tails and the earlier attempts of this ticket; reply { class:
 *                implementation | test | transient | external, cause, evidence, paths, brief }. A failed provider, and ONE unreadable reply,
 *                are retried on the existing pacing; a second unreadable reply Blocks the ticket alone.
 *   external     (or a diagnosed transient of a job that ran: never a blind re-run) parked `ci_external`: the SAME head is read again
 *                on the existing back-off (a later green continues, nothing is journal-Blocked); `run` reports the park, it never spins.
 *   correction   implementation | test: ONE recorded technical deviation (ASTF-133 `run-engine deviate`, authorized_by factory:supervisor,
 *                id `ci-<head 12>`: idempotent across interruption) naming the EXACT paths of the validated diagnosis (the corrective work
 *                may write only them), with a corrective brief, reserved like the supervisor's own deviations. The existing mechanisms
 *                carry it out: drive, the deviation's fresh original review (rx-dev-*), the proof and SHIP_READY of the new candidate,
 *                then publication of a follow-up commit to the SAME PR (publish-ops.mjs) and a new validation of the new head.
 *   recurrence   (BRD 12.8-12.12) keyed on the FAILURE identity (the failing checks intersect, and the failed job steps where both captured
 *                them), never on the model's wording: occurrences 1 and 2 are corrected; the 3rd needs a root-cause analysis with a
 *                materially changed approach (the diagnosis' `rca`, judged by the fresh review like any correction); after it, the same
 *                failure again, or an RCA that names no changed approach, Blocks `ci_recovery_no_progress`. No task-wide cap.
 * Refusals (this ticket alone is Blocked, others continue): a CI definition path outside the approved write set (case-insensitive,
 * `ci_correction_protected_path`), an EXISTING file outside the approved write set (only genuinely new files are added,
 * `ci_correction_out_of_scope`), a RED spec on a run that cannot re-establish RED after the implementation (`ci_correction_red_spec`),
 * a correction spanning nodes (`ci_correction_unsupported`), and no progress (`ci_recovery_no_progress`, also the same head red again after
 * its own correction). Decisions are read from the engine state (S.deviations) and the journal, never from elapsed time.
 */
import { mkdirSync, writeFileSync, readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { opId } from './supervisor-journal.mjs';
import { under, overlap } from './engine-dag.mjs';
import { neededPaths, exactPaths } from './engine-deviation.mjs';

export const RERUN_OP = 'ci.rerun';
export const DIAGNOSE_OP = 'ci.diagnose';
export const CORRECT_OP = 'ci.deviate';
export const CI_CLASSES = Object.freeze(['implementation', 'test', 'transient', 'external']);
/** CI definition and required-check configuration: never added by a correction beyond the approved write set (any letter case). */
const CI_DEFINITION = [/^\.github\//i, /^\.gitlab-ci\.ya?ml$/i, /^\.gitlab\//i, /^\.circleci\//i, /^azure-pipelines\.ya?ml$/i, /^\.azure-pipelines\//i,
  /^Jenkinsfile$/i, /^\.buildkite\//i, /^bitbucket-pipelines\.ya?ml$/i, /^\.travis\.ya?ml$/i];
export const isCiDefinition = (p) => CI_DEFINITION.some((re) => re.test(p));
export const deviationIdOf = (head) => `ci-${head.slice(0, 12)}`;
/** Validation failures that are CI not yet readable as green or red (a pending, unreadable or incomplete reading): re-read, paced. */
export const CI_PENDING = new Set(['ci_not_green', 'ci_unreadable', 'required_check_missing', 'ci_status_pending', 'ci_status_unreadable', 'mergeable_state:unstable']);
/** The occurrence of a failure that needs a root-cause analysis with a changed approach (BRD 12.9); a recurrence after it is no progress. */
export const RCA_OCCURRENCE = 3;
const DEVIATE_TRANSIENT = new Set(['lock_held', 'lock_timeout', 'deviation_timeout']);
const PROMPT_LOG_BYTES = 6000, PROMPT_ANNOTATIONS = 30;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');

/** The failing check names of a red evidence op: the child's evidence, else the ci_failed failure's detail. */
export function failedOf(ev) {
  const e = ev?.result?.ci_evidence;
  if (Array.isArray(e?.failed) && e.failed.length) return [...e.failed].map(String).sort();
  const f = (ev?.result?.failures ?? []).find((x) => x?.code === 'ci_failed');
  return String(f?.detail ?? '').split(',').map((x) => x.trim()).filter(Boolean).sort();
}

/** The failure identity of a red evidence op: its failing checks and the failed job steps it captured (never the model's words). */
export function failureIdentity(ev) {
  const jobs = Array.isArray(ev?.result?.ci_evidence?.jobs) ? ev.result.ci_evidence.jobs : [];
  return { checks: failedOf(ev), steps: [...new Set(jobs.flatMap((j) => (j.failed_steps ?? []).map((s) => `${j.name ?? '?'}:${s ?? '?'}`)))].sort() };
}
/** Whether two failure identities are the same failure: the failing checks intersect, and so do the failed steps when both captured some. */
export const sameFailure = (a, b) => a.checks.some((c) => b.checks.includes(c)) && (!a.steps.length || !b.steps.length || a.steps.some((s) => b.steps.includes(s)));

/** The key of the captured red evidence (red check runs, run attempts, jobs): a diagnosis is bound to it, not only to the head. */
export function evidenceKey(ev) {
  const e = ev?.result?.ci_evidence ?? {};
  const ids = { checks: (e.checks ?? []).map((c) => c.id).sort(), runs: (e.run_attempts ?? []).map((r) => `${r.id}.${r.attempt}`).sort(),
    jobs: (e.jobs ?? []).map((j) => j.id).sort(), failed: failedOf(ev) };
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 10);
}

/** A diagnosis reply, validated: -> { ok, d } | { ok: false, reason }. `rca`: the reply must carry a root-cause analysis (BRD 12.9). */
export function readDiagnosis(raw, { rca = false } = {}) {
  if (!isObj(raw)) return { ok: false, reason: 'the reply is not a JSON object' };
  if (!CI_CLASSES.includes(raw.class)) return { ok: false, reason: `class ${JSON.stringify(raw.class ?? null)} is not one of ${CI_CLASSES.join(', ')}` };
  if (!str(raw.cause).trim()) return { ok: false, reason: 'no cause' };
  const evidence = Array.isArray(raw.evidence) ? raw.evidence.map(String).filter((x) => x.trim()) : [];
  const d = { class: raw.class, cause: str(raw.cause).trim(), evidence, paths: Array.isArray(raw.paths) ? raw.paths : [], brief: str(raw.brief).trim() };
  if (['implementation', 'test'].includes(d.class)) {
    if (!evidence.length) return { ok: false, reason: 'a correction needs evidence from the failure' };
    if (!d.brief) return { ok: false, reason: 'a correction needs a brief' };
    const paths = neededPaths(d.paths);
    if (!paths.length || paths.length !== d.paths.length) return { ok: false, reason: 'a correction names exact repository-relative paths (no glob, directory step or absolute path)' };
    d.paths = paths;
    if (rca) {
      const why = str(raw.rca?.why_earlier_failed).trim(), changed = str(raw.rca?.changed_approach).trim();
      d.rca = why && changed ? { why_earlier_failed: why, changed_approach: changed } : null; // none: no progress (the caller Blocks)
    }
  }
  return { ok: true, d };
}

/**
 * The deviation a correction records, or a refusal: { ok, node, paths } | { ok: false, code, reason }. `paths` are the diagnosis' exact
 * paths: the corrective work may write only them. The approved write set is the nodes' writes minus what deviations added; a path is
 * covered by the node whose writes contain it; an uncovered path must be a NEW file (`exists(p)`: present at the published head).
 */
export function correctionShape(S, paths, { exists = () => false } = {}) {
  const nodes = Object.entries(isObj(S?.nodes) ? S.nodes : {});
  if (!nodes.length) return { ok: false, code: 'ci_correction_unsupported', reason: 'the run has no node' };
  const added = exactPaths(S);
  const approved = nodes.flatMap(([, n]) => (n.writes ?? []).filter((w) => !added.has(w)));
  const prot = paths.filter((p) => isCiDefinition(p) && !under(p, approved));
  if (prot.length) return { ok: false, code: 'ci_correction_protected_path', reason: `the correction names CI definition path(s) outside the approved write set: ${prot.join(', ')}; a required check is never changed by the Factory (the owner decides)` };
  const red = nodes.flatMap(([id, n]) => (n.redSpecs ?? []).filter((sp) => paths.some((p) => overlap(sp.file, p))).map((sp) => `${sp.file} (node ${id})`));
  if (red.length && !S?.succession) return { ok: false, code: 'ci_correction_red_spec', reason: `the correction changes RED spec(s) ${red.join(', ')}: on this run RED cannot be re-established once the implementation exists, so the owner decides` };
  const owner = (p) => nodes.find(([, n]) => under(p, n.writes ?? []))?.[0] ?? null;
  const covered = [...new Set(paths.map(owner).filter(Boolean))];
  if (covered.length > 1) return { ok: false, code: 'ci_correction_unsupported', reason: `the correction spans the write sets of nodes ${covered.join(', ')}: one corrective work item writes one node's set` };
  const existing = paths.filter((p) => !owner(p) && exists(p));
  if (existing.length) return { ok: false, code: 'ci_correction_out_of_scope', reason: `the correction names existing file(s) outside the approved write set: ${existing.join(', ')}; only genuinely new files are added (the owner decides)` };
  return { ok: true, node: covered[0] ?? nodes[0][0], paths: [...paths] };
}

function readLines(file, max) {
  try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(0, max); } catch { return []; }
}

/** The diagnosis prompt: the failure evidence of this head and every earlier attempt of the ticket. */
function diagnosisPrompt(t, S, pub, ev, earlier, rca) {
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
    `The approved write set by node: ${JSON.stringify(writes)}. RED specs (failing-first evidence): ${JSON.stringify(reds)}. A correction may edit files of ONE node's write set and add new files; it names every file it changes.`,
    `Earlier correction attempts of this ticket (${earlier.length}): ${JSON.stringify(earlier)}.`,
    ...(rca ? [`ROOT-CAUSE ANALYSIS REQUIRED: this failure has now occurred ${rca} times; the earlier corrections of it did not hold. Find why they failed and name a MATERIALLY changed approach (restating an earlier correction in other words is not a change), in "rca": { "why_earlier_failed": string, "changed_approach": string }. If no changed approach exists, leave "rca" empty.`] : []),
    'Classify the cause: "implementation" (the change under review is wrong), "test" (a test of this change is wrong, not the product), "transient" (infrastructure flakiness: a re-run might pass) or "external" (outside this change: a service, a secret, a quota, the base branch, CI configuration). Never propose weakening, skipping or deleting a check or test to make CI pass, and never a CI definition change (.github/** and the like): name the cause external instead.',
    `Reply with ONLY JSON { "class": "implementation" | "test" | "transient" | "external", "cause": string, "evidence": [string] (quote the log line or annotation that shows it), "paths": [string] (the exact files a correction changes; empty unless implementation or test), "brief": string (the corrective instruction for the builder: what to change and how it is verified)${rca ? ', "rca": { "why_earlier_failed": string, "changed_approach": string }' : ''} }.`, ''].join('\n\n');
}

/** The corrective brief (deterministic bytes: the deviation binds its digest; a re-record writes the same file). */
function briefText(t, pub, failed, d, ev) {
  return [`# CI correction ${deviationIdOf(pub.head_sha)} for ${t.key} (run ${t.run_id})`, '',
    `The required CI of the published head ${pub.head_sha} failed: ${failed.join(', ')}. Diagnosis ${ev}: ${d.class}.`, '',
    `Cause: ${d.cause}`, '', 'Evidence:', ...d.evidence.map((x) => `- ${x}`), '',
    ...(d.rca ? ['Root-cause analysis (the earlier corrections of this failure did not hold):', `- why they failed: ${d.rca.why_earlier_failed}`, `- the changed approach: ${d.rca.changed_approach}`, ''] : []),
    `Files (the only files you may write): ${d.paths.join(', ')}`, '', 'Correction:', d.brief, '',
    'Keep every check and test meaningful: never weaken, skip or delete one to make CI pass.', ''].join('\n');
}

/**
 * Paced re-reads of the SAME head: never a Block, never elapsed-time; `run` reports the park (`parked`) and a later run continues.
 * The per-ticket record (J.doc.ci_recovery[key]) holds the head, the cause and the read count; the existing provider back-off paces it.
 */
export async function pacedRecheck(J, ctx, key, head, { code, reason, parked = 'ci_external' }, recheck) {
  const all = (J.doc.ci_recovery ??= {});
  let rec = all[key];
  const now = ctx.deps.now();
  if (!rec || rec.head !== head || rec.code !== code) { rec = all[key] = { head, code, reason, checks: 1, since: now, last_at: now }; await J.commit(); }
  const w = ctx.providerWait(ctx, rec.checks, rec.last_at, code);
  if (w) return { parked, cause: code, reason, retry_after_ms: w.retry_after_ms, checks: rec.checks };
  rec.checks += 1; rec.last_at = now;
  await J.commit();
  return { ci_recheck: code, ...(await recheck()) };
}

/**
 * The recovery step of a red head. `ev`: the recorded validation (Manual) or merge attempt (Automatic) whose failures carry a hard
 * ci_failed. `io`: { recheck() (read this head's CI again: a NEW op, so the red capture stays), rerun({ runs, trigger }) }.
 * ctx (supervisor): { deps: { now, deviate, runDir }, launch, agentJson, providerWait, agentBound, repo, manifest, reservedBy, addOwns }.
 */
export async function ciRecover(J, ctx, t, S, pub, ev, io) {
  const H = pub.head_sha, key = t.key, repo = ctx.repo(t), devId = deviationIdOf(H);
  const failed = failedOf(ev), e = ev.result?.ci_evidence ?? {}, identity = failureIdentity(ev);
  const block = async (code, reason, extra = {}) => ({ blocked: await J.block(key, code, reason, { head: H, ...extra }) });
  // the correction of this very head was carried out and reviewed, and the head did not change: nothing changed it
  if ((S?.deviations ?? []).some((d) => d.id === devId)) return block('ci_recovery_no_progress', `the CI correction ${devId} was carried out and reviewed, and the same head ${H} is red again (${failed.join(', ')})`);
  const park = (code, reason) => pacedRecheck(J, ctx, key, H, { code, reason }, io.recheck);
  // ---- transient: every red item never started on a runner: ONE re-request of exactly those runs, then the head's CI is read again
  const rr = J.op(opId(repo, key, RERUN_OP, `h${H}`));
  if (rr && rr.state !== 'recorded') return { waiting: 'ci rerun live', op_id: rr.op_id };
  if (rr && rr.trigger === ev.op_id) return { ci_recheck: 'after_rerun', rerun: rr.result?.outcome ?? null, ...(await io.recheck()) };
  if (!rr && e.not_started === true && Array.isArray(e.rerun_targets) && e.rerun_targets.length) return { ci_rerun: await io.rerun({ runs: e.rerun_targets, trigger: ev.op_id }) };
  // (still red after the one re-request, or a red that ran: diagnosed)
  // ---- recurrence of this failure (BRD 12.8-12.12): earlier corrections of the same failure identity, never the model's wording
  const corrected = new Set(Object.values(J.doc.ops).filter((o) => o.ticket === key && o.op === CORRECT_OP && o.result?.outcome === 'recorded').map((o) => o.diagnosis_op));
  const diags = Object.values(J.doc.ops).filter((o) => o.ticket === key && o.op === DIAGNOSE_OP);
  const prior = diags.filter((o) => corrected.has(o.op_id) && isObj(o.diagnosis) && isObj(o.identity) && o.head !== H);
  const same = prior.filter((o) => sameFailure(o.identity, identity));
  if (same.some((o) => o.diagnosis.rca)) return block('ci_recovery_no_progress', `the failure ${failed.join(', ')} recurred after its root-cause correction (${same.filter((o) => o.diagnosis.rca).map((o) => o.head).join(', ')}): no progress`);
  const occurrence = same.length + 1, rca = occurrence >= RCA_OCCURRENCE ? occurrence : 0;
  // ---- diagnosis: one read-only agent op per captured failure (head + evidence); a failed provider or one unreadable reply is retried, paced
  const base = `h${H}.e${evidenceKey(ev)}`;
  const mine = diags.filter((o) => o.gen === base || o.gen.startsWith(`${base}.`));
  const cur = mine.at(-1) ?? null;
  const earlier = prior.map((o) => ({ head: o.head, failing: o.identity.checks, steps: o.identity.steps, class: o.diagnosis.class, cause: o.diagnosis.cause, paths: o.diagnosis.paths ?? [], ...(o.diagnosis.rca ? { rca: o.diagnosis.rca } : {}) }));
  const launchDiag = (gen) => ctx.launch(J, ctx, t, { op: DIAGNOSE_OP, gen, bound: ctx.agentBound, nodeId: 'ci-diagnose', prompt: diagnosisPrompt(t, S, pub, ev, earlier, rca),
    route: { provider: S?.config?.provider, modelMap: S?.config?.modelMap ?? {}, billing: S?.config?.billing },
    ...(S?.config?.modelMap?.strong ? { requested: { provider: S.config.provider, model: S.config.modelMap.strong } } : {}),
    record: { head: H, failing: failed, identity, occurrence, evidence_op: ev.op_id } });
  if (!cur) return { ci_diagnosis: await launchDiag(base) };
  if (cur.state !== 'recorded') return { waiting: 'ci diagnosis live', op_id: cur.op_id };
  const retry = async () => { const w = ctx.providerWait(ctx, mine.length, cur.result?.at, 'ci_diagnosis'); return w ?? { ci_diagnosis: await launchDiag(`${base}.a${mine.length + 1}`) }; };
  if (cur.result?.outcome !== 'ran') return retry(); // the provider or its process failed: paced, then a derived generation (never a Block)
  let d = cur.diagnosis ?? null;
  if (!d && !cur.unreadable) {
    const r = readDiagnosis(ctx.agentJson(cur), { rca: Boolean(rca) });
    if (r.ok) d = J.doc.ops[cur.op_id].diagnosis = r.d; // the validated reply, on its own recorded op (later attempts read it as an earlier attempt)
    else J.doc.ops[cur.op_id].unreadable = r.reason;
    await J.commit();
  }
  // one unreadable reply is retried on the provider pacing; a second one Blocks (a model that cannot answer the contract)
  if (!d) return mine.filter((o) => o.unreadable).length >= 2 ? block('ci_diagnosis_unreadable', `CI diagnosis ${cur.op_id}: ${cur.unreadable}`, { op_id: cur.op_id }) : retry();
  if (['external', 'transient'].includes(d.class)) return park('ci_external', `${d.class}: ${d.cause}`);
  if (rca && !d.rca) return block('ci_recovery_no_progress', `the failure ${failed.join(', ')} occurred ${occurrence} times and its root-cause analysis names no changed approach`, { op_id: cur.op_id });
  // ---- correction: one recorded technical deviation (ASTF-133) of the diagnosis' exact paths, idempotent by its id
  const exists = (p) => { try { lstatSync(join(t.worktree, p)); return true; } catch { return false; } }; // the work tree IS the published head (the child checked HEAD and a clean tree)
  const shape = correctionShape(S, d.paths, { exists });
  if (!shape.ok) return block(shape.code, shape.reason, { op_id: cur.op_id });
  const cid = opId(repo, key, CORRECT_OP, `h${H}`);
  let c = J.op(cid);
  if (c?.state === 'recorded' && c.result?.outcome === 'refused') return block(c.result.code ?? 'ci_correction_refused', c.result.reason ?? 'the engine refused the correction', { op_id: cid });
  if (c?.state === 'intent' && Number.isFinite(c.last_at)) { // a held lock or a timeout before: paced on the existing back-off, then made again (idempotent by id)
    const w = ctx.providerWait(ctx, c.transient ?? 1, c.last_at, 'ci_deviate');
    if (w) return { parked: 'ci_correction_transient', code: c.last_code ?? null, retry_after_ms: w.retry_after_ms };
  }
  const held = ctx.reservedBy?.(key, shape.paths); // as deviateStep: nothing is recorded while another ticket holds a named path
  if (held) return { parked: 'held_reservation', by: held, paths: shape.paths };
  const brief = join(ctx.deps.runDir(t), 'ci-recovery', `${devId}.md`);
  mkdirSync(join(ctx.deps.runDir(t), 'ci-recovery'), { recursive: true });
  writeFileSync(brief, briefText(t, pub, failed, d, cur.op_id), { mode: 0o600 });
  const input = { id: devId, objective: S.plan_digest, authorized_by: 'factory:supervisor', node: shape.node, paths: shape.paths, brief,
    reason: `CI correction of the published head ${H} (${failed.join(', ')}, occurrence ${occurrence}): ${d.class} defect: ${d.cause}`.slice(0, 1000) };
  if (!c) c = await J.intent({ op_id: cid, ticket: key, kind: 'call', op: CORRECT_OP, gen: `h${H}`, deviation: devId, diagnosis_op: cur.op_id, paths: shape.paths });
  try {
    const r = await ctx.deps.deviate(t, input, { wave: ctx.manifest?.wave_id });
    await J.move(cid, 'recorded', { result: { outcome: 'recorded', code: r?.code ?? null, node: shape.node } });
    ctx.addOwns?.(key, shape.paths);
    return { ci_corrected: devId, node: shape.node, occurrence };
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
