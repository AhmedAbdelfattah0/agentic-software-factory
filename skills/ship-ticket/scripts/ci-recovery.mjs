/**
 * ASTF-156 (BRD 7.1-7.3, 11.7, 12.8-12.12, 15.5, 16.2, 16.3, 17.3, 17.4): autonomous recovery of a required CI failure of the published
 * head, inside the supervisor's normal path (merge-ops.mjs mergeStep: Manual validation or an Automatic merge attempt). A hard `ci_failed`
 * of the published head is no longer a terminal record: it is routed here, and the red capture (`<op input>.ci`, the child's
 * `ci_evidence`) is the evidence. No new engine, scheduler, approval layer or CI framework: every step reuses an existing mechanism.
 *
 *   transient    every red item ran no step on no runner, on POSITIVE evidence (merge-ops ciEvidence `not_started`): ONE re-request of
 *                exactly those runs (`ci.rerun`, a merge-ops child, one per head, never replayed whatever it returned; each run and its
 *                jobs are re-read right before its POST), then the head's CI is read again. Still red: diagnosed like any red.
 *   material     the failure's annotations (`path:line: message`) and the captured failed log tails: what the diagnosis is shown.
 *   diagnosis    ONE read-only agent op per captured failure (`ci.diagnose`, keyed by the head AND the red evidence; the RCA's strong
 *                route, no new model routing): { class: implementation | test | transient | external, cause, evidence, paths, brief,
 *                and the recurrence judgment below }. A failed provider (its process, or an error envelope printed with exit 0) cools
 *                the route and an alternate is taken; an unreadable reply is retried; the SAME field defect twice parks
 *                `ci_diagnosis_unreadable` (a reply whose defect has no recorded field code never counts as the same defect).
 *   external     (or a diagnosed transient of a job that ran: never a blind re-run) parked `ci_external`: the SAME head is read again
 *                on the existing back-off (a later green continues, nothing is journal-Blocked); `run` reports the park, it never spins.
 *   correction   implementation | test: ONE recorded technical deviation (ASTF-133 `run-engine deviate`, authorized_by factory:supervisor,
 *                id `ci-<head 12>`: idempotent across interruption) naming the EXACT paths of the validated diagnosis (the corrective work
 *                may write only them), with a corrective brief, reserved like the supervisor's own deviations. The existing mechanisms
 *                carry it out: drive, the deviation's fresh original review (rx-dev-*), the proof and SHIP_READY of the new candidate,
 *                then publication of a follow-up commit to the SAME PR (publish-ops.mjs) and a new validation of the new head.
 *   recurrence   (BRD 12.8-12.12) the engine's review identity convention (gate.mjs reviewJudgment): the candidates are the earlier
 *                CORRECTED attempts of this ticket whose failing checks intersect this failure's. The diagnosis is shown each candidate
 *                identity with its causes and correction briefs, and a correction must answer `repeats: "<identity>"` (the same
 *                underlying failure; then `same_approach: true|false`, a rewording being the same approach) or `distinct: true`. A
 *                missing or unknown answer is an unreadable reply. Identity is the repeated one's, else the attempt's own
 *                (`ci-<head 12>`), so rewording never resets a count and a genuinely new failure starts at 1 (BRD 12.11). The run of
 *                one approach is counted as the engine does (findingRecurrence: `same_approach: false` starts a new run); its 3rd
 *                occurrence needs a root-cause analysis with a materially changed approach (the diagnosis' `rca`, carried in the
 *                deviation and judged by its fresh review: rca_verdict). An RCA naming no changed approach, or ANY repeat of an
 *                identity that already had its RCA correction, parks `ci_recovery_no_progress`; the same head red after its own
 *                correction parks (ASTF-215: a park, recomputed from the evidence, never a Block). Termination rests on that judgment, as in the engine's review loop; there is no task-wide cap.
 * Refusals (this ticket alone is Blocked, others continue): a CI definition path outside the approved write set (case-insensitive,
 * `ci_correction_protected_path`), an EXISTING file outside the approved write set (existence read from the published head's tree, in
 * any letter case; only genuinely new files are added, `ci_correction_out_of_scope`), a RED spec on a run that cannot re-establish RED after the
 * implementation (`ci_correction_red_spec`, parked), a correction spanning nodes (`ci_correction_unsupported`, parked), and no progress
 * (`ci_recovery_no_progress`, parked). Decisions are read from the engine state (S.deviations) and the journal, never from elapsed time.
 */
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { createHash } from 'node:crypto';
import { opId } from './supervisor-journal.mjs';
import { under, overlap } from './engine-dag.mjs';
import { neededPaths, exactFor, owns } from './engine-deviation.mjs';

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

/**
 * What the diagnosis is shown of a red capture: { annotations: [line], logs: [{ name, text }] }. Annotations are `path:line: message`
 * (bounded); logs are the captured failed-job tails (merge-ops ciEvidence, each at most 16 KiB), named by file basename (the job id).
 */
export function materialOf(ev) {
  const e = ev?.result?.ci_evidence ?? {};
  const dir = `${ev?.files?.input}.ci`;
  const annotations = [];
  try {
    for (const f of readdirSync(join(dir, 'annotations')).sort()) for (const raw of readLines(join(dir, 'annotations', f), PROMPT_ANNOTATIONS)) {
      let x; try { x = JSON.parse(raw); } catch { x = null; }
      annotations.push(isObj(x) ? `${x.path ?? '?'}:${x.start_line ?? '?'}: ${x.message ?? ''}` : raw);
    }
  } catch { /* none */ }
  const logs = (Array.isArray(e.logs) ? e.logs : []).map((f) => {
    let text = ''; try { text = readFileSync(f, 'utf8'); } catch { text = ''; }
    return { name: basename(String(f)), text };
  });
  return { annotations: annotations.slice(0, PROMPT_ANNOTATIONS), logs };
}

/** The key of the captured red evidence (red check runs, run attempts, jobs, the material shown): a diagnosis is bound to it, not only to the head. */
export function evidenceKey(ev, material = materialOf(ev)) {
  const e = ev?.result?.ci_evidence ?? {};
  const ids = { checks: (e.checks ?? []).map((c) => c.id).sort(), runs: (e.run_attempts ?? []).map((r) => `${r.id}.${r.attempt}`).sort(),
    jobs: (e.jobs ?? []).map((j) => j.id).sort(), failed: failedOf(ev),
    // the content the diagnosis is SHOWN (annotations, log lines): the same ids with other text are other evidence
    content: createHash('sha256').update(JSON.stringify([material.annotations, material.logs])).digest('hex') };
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 10);
}

/**
 * A diagnosis reply, validated: -> { ok, d } | { ok: false, code, reason }. `code` names the defective FIELD (a stable identity for
 * "the same defect twice"); `reason` is diagnostic text. `identities`: the candidate identities (recurrenceCandidates): a correction
 * answers `repeats` one of them (with `same_approach`) or `distinct: true`; with none, it may not claim a repeat. An `rca` reply
 * ({ why_earlier_failed, changed_approach }, both non-empty) is read as given; whether it is owed is the caller's (BRD 12.9).
 */
export function readDiagnosis(raw, { identities = [] } = {}) {
  const no = (code, reason) => ({ ok: false, code, reason });
  if (!isObj(raw)) return no('reply', 'the reply is not a JSON object');
  if (!CI_CLASSES.includes(raw.class)) return no('class', `class ${JSON.stringify(raw.class ?? null)} is not one of ${CI_CLASSES.join(', ')}`);
  if (!str(raw.cause).trim()) return no('cause', 'no cause');
  const evidence = Array.isArray(raw.evidence) ? raw.evidence.map(String).filter((x) => x.trim()) : [];
  const d = { class: raw.class, cause: str(raw.cause).trim(), evidence, paths: Array.isArray(raw.paths) ? raw.paths : [], brief: str(raw.brief).trim() };
  if (['implementation', 'test'].includes(d.class)) {
    if (!evidence.length) return no('evidence', 'a correction needs evidence from the failure');
    if (!d.brief) return no('brief', 'a correction needs a brief');
    const paths = neededPaths(d.paths);
    if (!paths.length || paths.length !== d.paths.length) return no('paths', 'a correction names exact repository-relative paths (no glob, directory step or absolute path)');
    d.paths = paths;
    // the recurrence judgment (gate.mjs reviewJudgment): repeats a known identity, or distinct; never both, never an unknown identity
    const repeats = raw.repeats, distinct = raw.distinct === true;
    if (repeats !== undefined && !(typeof repeats === 'string' && identities.includes(repeats))) return no('identity', `repeats ${JSON.stringify(repeats)} names no earlier corrected failure (${identities.length ? identities.join(', ') : 'there is none'})`);
    if (repeats !== undefined && distinct) return no('identity', 'a reply says either repeats or distinct, not both');
    if (identities.length && repeats === undefined && !distinct) return no('identity', `say repeats: "<identity>" (the same underlying failure as one of ${identities.join(', ')}) or distinct: true`);
    if (repeats !== undefined) {
      if (typeof raw.same_approach !== 'boolean') return no('same_approach', 'a repeated failure records same_approach: true|false (is this correction the SAME approach as the earlier ones? a rewording is the same)');
      Object.assign(d, { repeats, same_approach: raw.same_approach });
    }
    const why = str(raw.rca?.why_earlier_failed).trim(), changed = str(raw.rca?.changed_approach).trim();
    d.rca = why && changed ? { why_earlier_failed: why, changed_approach: changed } : null; // none, when owed: no progress (the caller Blocks)
  }
  return { ok: true, d };
}

/**
 * The deviation a correction records, or a refusal: { ok, node, paths } | { ok: false, code, reason, wait? }. `paths` are the
 * diagnosis' exact paths: the corrective work may write only them. The approved write set is the nodes' writes minus what deviations
 * added; a path is covered by the node that OWNS it (engine-deviation owns: a directory covers its files, a deviation-added path only
 * itself); an uncovered path must be a NEW file: `exists(p)` is true (in the published head's tree), false (absent) or null (the tree
 * could not be read: a wait, never "new").
 */
export function correctionShape(S, paths, { exists = () => false } = {}) {
  const nodes = Object.entries(isObj(S?.nodes) ? S.nodes : {});
  if (!nodes.length) return { ok: false, code: 'ci_correction_unsupported', reason: 'the run has no node' };
  const added = exactFor(S); // ASTF-196: a declared write a deviation also names stays approved
  const approved = nodes.flatMap(([, n]) => (n.writes ?? []).filter((w) => !added.has(w)));
  const prot = paths.filter((p) => isCiDefinition(p) && !under(p, approved));
  if (prot.length) return { ok: false, code: 'ci_correction_protected_path', reason: `the correction names CI definition path(s) outside the approved write set: ${prot.join(', ')}; a required check is never changed by the Factory (the owner decides)` };
  const red = nodes.flatMap(([id, n]) => (n.redSpecs ?? []).filter((sp) => paths.some((p) => overlap(sp.file, p))).map((sp) => `${sp.file} (node ${id})`));
  if (red.length && !S?.succession) return { ok: false, code: 'ci_correction_red_spec', reason: `the correction changes RED spec(s) ${red.join(', ')}: on this run RED cannot be re-established once the implementation exists, so the owner decides` };
  const owner = (p) => nodes.find(([id, n]) => owns(S, p, n.writes ?? [], null, id))?.[0] ?? null;
  const held = paths.filter(owner);
  const one = nodes.find(([id, n]) => held.every((p) => owns(S, p, n.writes ?? [], null, id)))?.[0]; // ASTF-196: a shared path counts for either writer
  const covered = held.length && one ? [one] : [...new Set(paths.map(owner).filter(Boolean))];
  if (covered.length > 1) return { ok: false, code: 'ci_correction_unsupported', reason: `the correction spans the write sets of nodes ${covered.join(', ')}: one corrective work item writes one node's set` };
  const outside = paths.filter((p) => !owner(p)).map((p) => [p, exists(p)]);
  const unknown = outside.filter(([, e]) => e !== true && e !== false).map(([p]) => p);
  if (unknown.length) return { ok: false, wait: true, code: 'ci_head_tree_unreadable', reason: `whether ${unknown.join(', ')} exist(s) at the published head could not be read` };
  const existing = outside.filter(([, e]) => e === true).map(([p]) => p);
  if (existing.length) return { ok: false, code: 'ci_correction_out_of_scope', reason: `the correction names existing file(s) outside the approved write set: ${existing.join(', ')}; only genuinely new files are added (the owner decides)` };
  return { ok: true, node: covered[0] ?? nodes[0][0], paths: [...paths] };
}

/**
 * Which of `paths` exist in commit `head`'s tree (a read of the object store: an ignored or untracked file of the work tree is not "at the
 * published head"), compared in ANY letter case: a path differing only in case from a file of the head is that file on a case-insensitive
 * checkout, never a new one. A Set of the given paths, or null when the tree could not be read (never read as "absent").
 */
export function headPaths(worktree, head, paths) {
  if (!paths.length) return new Set();
  const r = spawnSync('git', ['-C', worktree, 'ls-tree', '-r', '-z', '--name-only', head], { encoding: 'utf8', timeout: 30000, maxBuffer: 256 * 1024 * 1024, env: scrubbedGitEnv() });
  if (r.status !== 0 || r.error) return null;
  const fold = (p) => String(p).normalize('NFC').toLowerCase().toUpperCase().toLowerCase(); // full folding: ς/σ and ẞ/ss are one name to a case-folding checkout
  const tree = new Set(r.stdout.split('\0').filter(Boolean).map(fold));
  return new Set(paths.filter((p) => tree.has(fold(p))));
}

function readLines(file, max) {
  try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(0, max); } catch { return []; }
}

/**
 * ASTF-156 (BRD 12.8-12.11): this ticket's earlier CORRECTED attempts (diagnosis ops of other heads whose correction was recorded), by
 * identity in journal order: { groups: Map<identity, { identity, attempts, run, rca_done }>, candidates: [group] }. `run` counts the
 * trailing attempts of one approach as gate.mjs findingRecurrence does (`same_approach: false` starts a new run); `candidates` are all of
 * those identities.
 */
export function recurrenceOf(ops, key, H) {
  const corrected = new Set(ops.filter((o) => o.ticket === key && o.op === CORRECT_OP && o.result?.outcome === 'recorded').map((o) => o.diagnosis_op));
  const groups = new Map();
  for (const o of ops) {
    if (o.ticket !== key || o.op !== DIAGNOSE_OP || !corrected.has(o.op_id) || !isObj(o.diagnosis) || o.head === H) continue;
    const id = typeof o.identity === 'string' ? o.identity : deviationIdOf(String(o.head ?? ''));
    const g = groups.get(id) ?? { identity: id, attempts: [], run: 0, rca_done: false };
    g.attempts.push(o);
    g.run = o.diagnosis.same_approach === false ? 1 : g.run + 1;
    g.rca_done ||= Boolean(o.diagnosis.rca);
    groups.set(id, g);
  }
  return { groups, candidates: [...groups.values()] }; // any earlier identity may be repeated: one defect can surface through another check
}

/** The diagnosis prompt: the failure evidence of this head and the candidate identities it may repeat. */
function diagnosisPrompt(t, S, pub, ev, candidates, material) {
  const e = ev.result?.ci_evidence ?? {};
  const logs = material.logs.map((l) => `--- ${l.name}\n${l.text.length > PROMPT_LOG_BYTES ? l.text.slice(-PROMPT_LOG_BYTES) : l.text}`);
  const writes = Object.fromEntries(Object.entries(S?.nodes ?? {}).map(([id, n]) => [id, n.writes ?? []]));
  const reds = Object.entries(S?.nodes ?? {}).flatMap(([, n]) => (n.redSpecs ?? []).map((sp) => sp.file));
  const shown = candidates.map((g) => ({ identity: g.identity, occurrences: g.attempts.length, run_of_one_approach: g.run, rca_done: g.rca_done,
    attempts: g.attempts.map((o) => ({ head: o.head, failing: o.failing ?? [], class: o.diagnosis.class, cause: o.diagnosis.cause, approach: o.diagnosis.brief ?? null,
      ...(typeof o.diagnosis.same_approach === 'boolean' ? { same_approach: o.diagnosis.same_approach } : {}), ...(o.diagnosis.rca ? { rca: o.diagnosis.rca } : {}) })) }));
  return [`# ship-ticket CI failure diagnosis: ticket ${t.key}, run ${t.run_id} (leg ci_diagnosis)`,
    `The required CI of the published head ${pub.head_sha} (PR ${pub.repo}#${pub.number}, base ${pub.base}) is red. You are read-only: diagnose, change nothing.`,
    `Failing checks: ${JSON.stringify(failedOf(ev))}.`,
    `Failed jobs (steps executed, failed steps): ${JSON.stringify(e.jobs ?? [])}.`,
    `Annotations:\n${material.annotations.length ? material.annotations.join('\n') : 'none'}`,
    `Failed job logs (tails):\n${logs.length ? logs.join('\n') : '(none captured)'}`,
    `The approved write set by node: ${JSON.stringify(writes)}. RED specs (failing-first evidence): ${JSON.stringify(reds)}. A correction may edit files of ONE node's write set and add new files; it names every file it changes.`,
    candidates.length
      ? `Earlier CORRECTED failures of this ticket (of any check), by identity, with each correction's cause and approach (its brief): ${JSON.stringify(shown)}. For "implementation" or "test", judge whether this failure is the SAME underlying failure (its behaviour and cause, never its wording) as one of them: say "repeats": "<identity>" and "same_approach": true|false (is the correction you propose the same approach as that identity's earlier corrections? the same fix in other words is the same approach), or "distinct": true. A repeat that makes this the ${RCA_OCCURRENCE}rd occurrence of one approach (run_of_one_approach + 1 with same_approach true) requires a ROOT-CAUSE ANALYSIS: find why the earlier corrections failed and name a MATERIALLY changed approach in "rca": { "why_earlier_failed": string, "changed_approach": string }; if no changed approach exists, leave "rca" empty. An identity whose rca_done is true has had its root-cause correction.`
      : 'This ticket has no earlier corrected failure: a correction says "distinct": true (or nothing).',
    'Classify the cause: "implementation" (the change under review is wrong), "test" (a test of this change is wrong, not the product), "transient" (infrastructure flakiness: a re-run might pass) or "external" (outside this change: a service, a secret, a quota, the base branch, CI configuration). Never propose weakening, skipping or deleting a check or test to make CI pass, and never a CI definition change (.github/** and the like): name the cause external instead.',
    `Reply with ONLY JSON { "class": "implementation" | "test" | "transient" | "external", "cause": string, "evidence": [string] (quote the log line or annotation that shows it), "paths": [string] (the exact files a correction changes; empty unless implementation or test), "brief": string (the corrective instruction for the builder: what to change and how it is verified)${candidates.length ? ', "repeats": "<identity>", "same_approach": boolean | "distinct": true, "rca": { "why_earlier_failed": string, "changed_approach": string }' : ', "distinct": true'} }.`, ''].join('\n\n');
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
export async function pacedRecheck(J, ctx, key, head, { code, reason, parked = 'ci_external', maxStep = Infinity }, recheck) {
  const all = (J.doc.ci_recovery ??= {});
  let rec = all[key];
  const now = ctx.deps.now();
  if (!rec || rec.head !== head || rec.code !== code) { rec = all[key] = { head, code, reason, checks: 1, since: now, last_at: now }; await J.commit(); }
  else if (rec.reason !== reason) { rec.reason = reason; await J.commit(); } // what is awaited changed (a run concluded)
  const w = ctx.providerWait(ctx, Math.min(rec.checks, maxStep), rec.last_at, code);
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
  const failed = failedOf(ev), e = ev.result?.ci_evidence ?? {};
  const block = async (code, reason, extra = {}) => ({ blocked: await J.block(key, code, reason, { head: H, ...extra }) });
  // ASTF-215: no progress is a PARK naming the blocker, never a Block. It is decided from this recorded red evidence, so what wakes it is a
  // new head, or the operator's entry (`run`), which reads the exact head's CI AGAIN (a new validation op) instead of the cached red
  const stop = async (code, reason, extra = {}) => (ctx.deps.newRun ? { ci_recheck: 'resume', ...(await io.recheck()) } : { parked: code, reason, head: H, ...extra });
  // the correction of this very head was carried out and reviewed, and the head did not change: nothing changed it
  if ((S?.deviations ?? []).some((d) => d.id === devId)) return stop('ci_recovery_no_progress', `the CI correction ${devId} was carried out and reviewed, and the same head ${H} is red again (${failed.join(', ')})`);
  const park = (code, reason) => pacedRecheck(J, ctx, key, H, { code, reason }, io.recheck);
  // ---- transient: every red item never started on a runner: ONE re-request of exactly those runs, then the head's CI is read again
  const rr = J.op(opId(repo, key, RERUN_OP, `h${H}`));
  if (rr && rr.state !== 'recorded') return { waiting: 'ci rerun live', op_id: rr.op_id };
  if (rr && rr.trigger === ev.op_id) return { ci_recheck: 'after_rerun', rerun: rr.result?.outcome ?? null, ...(await io.recheck()) };
  if (!rr && e.not_started === true && Array.isArray(e.rerun_targets) && e.rerun_targets.length) return { ci_rerun: await io.rerun({ runs: e.rerun_targets, trigger: ev.op_id }) };
  // (still red after the one re-request, or a red that ran: diagnosed)
  // ---- recurrence (BRD 12.8-12.12) by identity, the engine's convention: the diagnosis judges whether this failure repeats a candidate
  const material = materialOf(ev);
  const { groups, candidates } = recurrenceOf(Object.values(J.doc.ops), key, H);
  // ---- diagnosis: one read-only agent op per captured failure (head + evidence); a failed provider or one unreadable reply is retried, paced
  const base = `h${H}.e${evidenceKey(ev, material)}`;
  const mine = Object.values(J.doc.ops).filter((o) => o.ticket === key && o.op === DIAGNOSE_OP && (o.gen === base || o.gen.startsWith(`${base}.`)));
  const cur = mine.at(-1) ?? null;
  // the RCA's route choice (ASTF-141): a diagnosis whose provider or process failed cools its route, an alternate is taken at once
  const launchDiag = async (gen) => {
    const pick = ctx.strongRoute(S, mine.filter((o) => o.state === 'recorded' && ctx.agentFailed(o)), ctx.deps.now());
    if (pick.refused) return { parked: 'review_route_refused', reason: `ci diagnosis: ${pick.refused}`, head: H }; // only an approved routing change wakes it
    if (!pick.route) return { parked: 'provider_failed', leg: 'ci-diagnose', retry_after_ms: pick.retry_after_ms };
    return { ci_diagnosis: await ctx.launch(J, ctx, t, { op: DIAGNOSE_OP, gen, bound: ctx.agentBound, nodeId: 'ci-diagnose', prompt: diagnosisPrompt(t, S, pub, ev, candidates, material),
      route: pick.route, ...(pick.requested ? { requested: pick.requested } : {}), record: { head: H, failing: failed, candidates: candidates.map((g) => g.identity), evidence_op: ev.op_id } }) };
  };
  if (!cur) return launchDiag(base);
  if (cur.state !== 'recorded') return { waiting: 'ci diagnosis live', op_id: cur.op_id };
  const retry = async () => { const w = ctx.providerWait(ctx, mine.length, cur.result?.at, 'ci_diagnosis'); if (w) return w; return launchDiag(`${base}.a${mine.length + 1}`); };
  // the provider or its process failed (a non-zero exit, or an error envelope printed with exit 0): the route cools, a derived generation (never a Block)
  if (ctx.agentFailed(cur)) return launchDiag(`${base}.a${mine.length + 1}`);
  let d = cur.diagnosis ?? null;
  if (!d && !cur.unreadable) {
    // the identities this diagnosis was SHOWN (its launch record), never a set that changed since
    const shownIds = Array.isArray(cur.candidates) ? cur.candidates : candidates.map((g) => g.identity);
    const r = readDiagnosis(ctx.agentJson(cur), { identities: shownIds });
    if (r.ok) {
      const g = r.d.repeats ? groups.get(r.d.repeats) : null;
      // the run of one approach (gate.mjs findingRecurrence): a repeat with the same approach extends it, a changed approach starts a new one
      const run = g ? (r.d.same_approach === false ? 1 : g.run + 1) : 1;
      if (run < RCA_OCCURRENCE) r.d.rca = null; // an RCA is owed (and carried) only at the 3rd occurrence of one approach
      // the validated reply and its identity, on its own recorded op (later attempts read it as an earlier attempt)
      Object.assign(J.doc.ops[cur.op_id], { diagnosis: r.d, identity: g ? g.identity : deviationIdOf(H), occurrence: g ? g.attempts.length + 1 : 1, run });
      d = r.d;
    } else Object.assign(J.doc.ops[cur.op_id], { unreadable: r.reason, unreadable_code: r.code });
    await J.commit();
  }
  // an unreadable reply is retried on the provider pacing; the SAME field defect twice parks (a model that cannot answer that part of the
  // contract; each operator `run` asks once more). Only a recorded field code compares: a reply without one (an older record) or a provider
  // failure is never "the same defect"
  if (!d) {
    const code = cur.unreadable_code;
    return typeof code === 'string' && mine.filter((o) => o.unreadable_code === code).length >= 2 && !ctx.deps.newRun ? stop('ci_diagnosis_unreadable', `CI diagnosis ${cur.op_id}: ${cur.unreadable}`, { op_id: cur.op_id }) : retry();
  }
  if (['external', 'transient'].includes(d.class)) return park('ci_external', `${d.class}: ${d.cause}`);
  const me = J.doc.ops[cur.op_id], occurrence = me.occurrence ?? 1;
  // the failure its root-cause correction addressed is here again: that correction did not hold
  const rcaDone = d.repeats ? groups.get(d.repeats)?.rca_done : false;
  if (rcaDone) return stop('ci_recovery_no_progress', `the failure ${d.repeats} recurred after its root-cause correction: ${failed.join(', ')}`, { op_id: cur.op_id });
  if ((me.run ?? 1) >= RCA_OCCURRENCE && !d.rca) return stop('ci_recovery_no_progress', `the failure ${me.identity} occurred ${me.run} times with one approach and its root-cause analysis names no changed approach`, { op_id: cur.op_id });
  // ---- correction: one recorded technical deviation (ASTF-133) of the diagnosis' exact paths, idempotent by its id
  let listed; // the published head's TREE, read once and only for a path no node owns (an ignored or untracked file is not in it)
  const exists = (p) => { if (listed === undefined) listed = headPaths(t.worktree, H, d.paths); return listed ? listed.has(p) : null; };
  const shape = correctionShape(S, d.paths, { exists });
  if (shape.wait) return { parked: shape.code, reason: shape.reason }; // a local read that failed: the next tick reads again, never "new"
  // a protected CI path or an existing file outside the approved writes is a scope and evidence refusal (E1, E4): Blocked; a correction this
  // run cannot carry (a RED spec, several nodes) is a limitation: parked until new evidence (ASTF-215)
  if (!shape.ok) return (['ci_correction_red_spec', 'ci_correction_unsupported'].includes(shape.code) ? stop : block)(shape.code, shape.reason, { op_id: cur.op_id });
  const cid = opId(repo, key, CORRECT_OP, `h${H}`);
  let c = J.op(cid);
  if (c?.state === 'recorded' && c.result?.outcome === 'refused') return block(c.result.code ?? 'ci_correction_refused', c.result.reason ?? 'the engine refused the correction', { op_id: cid });
  if (c?.state === 'intent' && Number.isFinite(c.last_at)) { // a held lock or a timeout before: paced on the existing back-off, then made again (idempotent by id)
    const w = ctx.providerWait(ctx, c.transient ?? 1, c.last_at, 'ci_deviate');
    if (w) return { parked: 'ci_correction_transient', code: c.last_code ?? null, retry_after_ms: w.retry_after_ms, attempts: c.transient ?? 1, cause: c.last_code ?? null, reason: unrecorded(H, c.last_reason) };
  }
  const held = ctx.reservedBy?.(key, shape.paths); // as deviateStep: nothing is recorded while another ticket holds a named path
  if (held) return { parked: 'held_reservation', by: held, paths: shape.paths };
  const brief = join(ctx.deps.runDir(t), 'ci-recovery', `${devId}.md`);
  mkdirSync(join(ctx.deps.runDir(t), 'ci-recovery'), { recursive: true });
  writeFileSync(brief, briefText(t, pub, failed, d, cur.op_id), { mode: 0o600 });
  // a root-cause correction carries its RCA into the deviation: the fresh original must judge it (rca_verdict: carried out, approach changed)
  const input = { id: devId, objective: S.plan_digest, authorized_by: 'factory:supervisor', node: shape.node, paths: shape.paths, brief,
    ...(d.rca ? { rca: { cause: d.rca.why_earlier_failed, remedy: d.rca.changed_approach, verification: `the required checks ${failed.join(', ')} pass on the corrected head` } } : {}),
    reason: `CI correction of the published head ${H} (${failed.join(', ')}, occurrence ${occurrence}): ${d.class} defect: ${d.cause}`.slice(0, 1000) };
  if (!c) c = await J.intent({ op_id: cid, ticket: key, kind: 'call', op: CORRECT_OP, gen: `h${H}`, deviation: devId, diagnosis_op: cur.op_id, paths: shape.paths, brief });
  try {
    const r = await ctx.deps.deviate(t, input, { wave: ctx.manifest?.wave_id });
    await J.move(cid, 'recorded', { result: { outcome: 'recorded', code: r?.code ?? null, node: shape.node } });
    ctx.addOwns?.(key, shape.paths);
    return { ci_corrected: devId, node: shape.node, occurrence };
  } catch (err) {
    if (err.fault) throw err; // ASTF-171: the engine crashed, it refused nothing: the unsettled call is made again
    if (DEVIATE_TRANSIENT.has(err.code)) { // a held lock or a timeout: it may have taken effect; the engine state decides next time
      const n = (c.transient ?? 0) + 1; // read before the update, which writes into `c`
      await J.update(cid, { transient: n, last_at: ctx.deps.now(), last_code: err.code, last_reason: String(err.message ?? '').slice(0, 300) });
      return { parked: 'ci_correction_transient', code: err.code, attempts: n, cause: err.code, reason: unrecorded(H, err.message) };
    }
    await J.move(cid, 'recorded', { result: { outcome: 'refused', code: err.code ?? 'ci_correction_refused', reason: String(err.message ?? '').slice(0, 500) } });
    return block(err.code ?? 'ci_correction_refused', err.message, { op_id: cid });
  }
}

const unrecorded = (head, why) => `the CI correction of ${head} is not recorded yet: ${String(why ?? 'no reason read').slice(0, 300)}. Nothing is lost and no process is ended: let the holder finish, or check it; the run retries by itself`;

/** settle() of an interrupted correction call: recorded when the engine holds its deviation, else left for ciRecover (idempotent by id). */
export async function settleCorrection(J, S, o) {
  if (o.state === 'recorded') return o;
  if ((S?.deviations ?? []).some((d) => d.id === o.deviation)) return J.move(o.op_id, 'recorded', { result: { outcome: 'recorded', reconciled: true } });
  return o;
}
