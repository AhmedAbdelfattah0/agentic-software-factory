/**
 * Per-unit independent review of the durable run engine (AIS-HARNESS-3 Wave 2b-ii), opt-in through
 * the bound DAG's `config.unitReview: true` (it needs units). Without it `S.unit_reviews` never
 * exists and nothing here runs. The engine never dispatches a reviewer: the orchestrator relays the
 * unit review (router-selected primary, plus an independent second opinion when the unit is risky) and
 * `run-engine.mjs gate unit-review` validates and records it under the engine lock.
 *
 * A unit review artifact is gate.mjs's review contract with `candidate_id` = the unit's evidence id
 * (`status.units.<u>.evidence.id`), so it binds the exact checked unit. The record also binds the
 * approved plan and DAG digests, the unit id, the evidence's base commit and whole-tree candidate
 * digest, the reviewer identities, findings and outcome. Its validity is recomputed from the work
 * tree at every read (unitStates): any invalidation of the unit's evidence (inputs, contract,
 * dependency, base) makes it `stale`. An accepted FAIL opens one finding-bound repair (kind
 * 'unit-review', through engine-attempts.mjs's review-repair authorization) limited to the unit's
 * declared writes; then one targeted confirmation. Every re-review, repair and confirmation is
 * recorded against the run-wide unit allowance (engine-units.mjs spendCeiling; D11: telemetry, never a
 * refusal). An opened repair holds its re-check and confirmation slots: that hold is cycle state. `E` is run-engine.mjs's command context.
 */
import { existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { gateReview, canonicalProvider, reviewRecordsOf, findingRecurrence, answeredGenerations } from './gate.mjs';
import { rcaRepairs, openRemedy } from './engine-rca.mjs';
import * as io from './engine-io.mjs';
import { LIVE } from './engine-quiesce.mjs';
import { note, judgment, normDigest, under, auditOn } from './engine-dag.mjs';
import { baseCandidate } from './engine-base-read.mjs';
import { retryEvent, classedAuthority, actorClass } from './engine-authority.mjs';
import { unitStates, spendCeiling, ceiling, dict, releaseHold, releaseSlot, ceilingHolds } from './engine-units.mjs';

const no = (code, reasons, extra = {}) => ({ ok: false, code, judgment_point: false, reasons, ...extra });
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
/** Whether review execution `rx` of unit `u` still holds its confirmation slot (its repair cycle is open: reconcileReviews releases it when the cycle ends or goes stale). */
export const confirmationHeld = (S, u, rx) => ceilingHolds(S).some(h => h.unit === u && h.review_execution === rx && h.slots.includes('confirmation'));

/** Whether the run records unit reviews (the bound DAG set config.unitReview: true). */
export const unitReviewOn = (S) => S.unit_reviews !== undefined;

const members = (S, u) => Object.values(S.nodes).filter(n => n.unit === u);
/** The union of the declared writes of unit `u`'s nodes (a unit repair may write nothing else). */
export const unitWrites = (S, u) => [...new Set(members(S, u).flatMap(n => n.writes))].sort();

/**
 * A unit is risky (its review and its confirmation need the second opinion) when any of its nodes
 * carries a risk label (every node label is a high-risk routing label: harness.mjs routeModel) or
 * the ticket carries any `config.riskLabels` (ticket-level labels apply to every unit).
 */
export function riskOf(S, u) {
  const labels = [...new Set([...members(S, u).flatMap(n => n.risk ?? []), ...(S.config.riskLabels ?? [])])].sort();
  return { risky: labels.length > 0, labels };
}

/** Unit check states from the last stored state (eval without a work tree). */
const storedStates = (S) => dict(Object.entries(S.unit_checks ?? {}).map(([u, r]) => [u,
  { state: !r.evidence ? 'pending' : r.stale ? 'stale' : r.evidence.state }]));

/**
 * Review state of every unit, computed (never stored): `unreviewed`; `pass` (the latest accepted
 * PASS binds the unit's current verified evidence); `stale` (it, or an open FAIL cycle, binds
 * evidence that no longer holds: a fresh original review is due); `fail` with `awaiting`
 * repair|recheck|confirmation, or `terminal` (overflow, nothing to repair, a failed repair, a failed
 * confirmation, a FAIL after the freeze or after the unit's repair): a RETRY continues (owner or factory, ASTF-133), or on a supervised
 * run the factory corrective deviation that releases the unit once its work is done (ASTF-216 E2, `fixId`).
 */
export function reviewStates(S, states) {
  const out = dict();
  for (const u of Object.keys(S.unit_reviews ?? {})) {
    const chain = S.unit_reviews[u].chain;
    const now = states[u]?.state === 'verified' ? S.unit_checks[u].evidence.id : null;
    const last = chain.findLast(r => r.kind === 'original' || r.kind === 'confirmation');
    if (!last) { out[u] = { state: 'unreviewed', evidence_id: now }; continue; }
    const base = { review_execution: last.review_execution, kind: last.kind, outcome: last.outcome, reviewed_evidence: last.candidate_id, evidence_id: now };
    const stale = { ...base, state: 'stale' };
    if (last.outcome === 'PASS') { out[u] = last.candidate_id === now ? { ...base, state: 'pass' } : stale; continue; }
    const terminal = { ...base, state: 'fail', terminal: true };
    if (!last.repair_opened) { out[u] = terminal; continue; }
    const rec = chain.at(-1)?.kind === 'repair' ? chain.at(-1) : null;
    const queued = S.repairs.findLast(r => r.kind === 'unit-review' && r.review_execution === last.review_execution);
    if (!rec) {
      if (queued?.state === 'cancelled') out[u] = stale;
      else if (queued?.state === 'failed' || queued?.state === 'done') out[u] = terminal; // done without a record: no repaired candidate
      else out[u] = last.candidate_id === now ? { ...base, state: 'fail', awaiting: 'repair' } : stale;
    } else if (rec.unbound) out[u] = { ...stale, unbound: rec.unbound };
    else if (rec.new_candidate === null) out[u] = { ...base, state: 'fail', awaiting: 'recheck' };
    else out[u] = rec.new_candidate === now ? { ...base, state: 'fail', awaiting: 'confirmation', repaired_evidence: rec.new_candidate } : stale;
  }
  return out;
}

/** Computed `unit_review_terminal` judgments (they stand until a RETRY, a carried-out RCA remedy or the done work of its factory deviation (`fixId`) opens a new original). */
export const unitReviewJudgments = (S, states) => Object.entries(reviewStates(S, states)).filter(([, r]) => r.terminal)
  .map(([u, r]) => judgment('unit_review_terminal', u, `unit ${u} review ${r.review_execution} ended ${r.kind === 'confirmation' ? 'with a failed confirmation' : 'FAIL with no repair to run'}; `
    + `a new unit review needs the done work of the factory deviation ${fixId(`unit:${u}:${r.review_execution}`)} or a RUN-STATE RETRY { review_execution: <new id>, predecessor: ${r.review_execution}, authorized_by }`));

/** Units without a current PASS review, except those in `except`: `gate review` and `gate ship-ready` refuse `unit_reviews_missing` while any exist. */
export function reviewsMissing(S, root, except = new Set()) {
  if (!unitReviewOn(S)) return [];
  return Object.entries(reviewStates(S, unitStates(S, root, {}))).filter(([u, r]) => r.state !== 'pass' && !except.has(u))
    .map(([u, r]) => `${u}: ${r.state}${r.awaiting ? ` (awaiting ${r.awaiting})` : ''}${r.terminal ? ' (terminal)' : ''}`);
}

/** The unit projection with each unit's `review` (only when unit reviews are on). `states` from unitStates, or null for stored. */
export function withReviews(S, projection, states) {
  if (!unitReviewOn(S)) return projection;
  const rs = reviewStates(S, states ?? storedStates(S));
  for (const [u, p] of Object.entries(projection)) {
    const { risky, labels } = riskOf(S, u);
    p.review = { ...rs[u], risky, ...(labels.length ? { risk_labels: labels } : {}), records: S.unit_reviews[u].chain.length };
  }
  return projection;
}

/** Units whose review is not a current PASS, for `status.unit_reviews_pending` (the orchestrator's next relays). */
export const pendingReviews = (S, states) => Object.entries(reviewStates(S, states)).filter(([, r]) => r.state !== 'pass').map(([u]) => u);

/** '<provider>:<model>' split (identity independence stays gate.mjs's; this is the cross-model rule). */
const providerOf = canonicalProvider;
const modelOf = (id) => String(id).split(':').slice(1).join(':') || null;

/**
 * A risky unit's second opinion must come from a different provider than its primary (cross-model;
 * a CodeRabbit fallback is recorded as provider `coderabbit`, and only it may use route
 * `coderabbit`). The Model Router selects the models for both roles; the engine records provider and model and enforces only this.
 */
function crossModel(p, so, risky) {
  if (!risky || !so) return null;
  if ((so.route === 'coderabbit') !== (providerOf(so.reviewer_identity) === 'coderabbit')) {
    return no('second_opinion_unusable', [`a CodeRabbit second opinion is route coderabbit with identity coderabbit:<model> (got route ${so.route}, ${so.reviewer_identity})`]);
  }
  if (providerOf(p.reviewer_identity) === providerOf(so.reviewer_identity)) {
    return no('reviewers_same_provider', [`a risky unit needs a cross-model second opinion: primary ${p.reviewer_identity} and second ${so.reviewer_identity} share provider ${providerOf(p.reviewer_identity)}`]);
  }
  return null;
}
const roles = (p, so) => ({ primary_provider: providerOf(p.reviewer_identity), primary_model: modelOf(p.reviewer_identity),
  second_opinion_provider: so ? providerOf(so.reviewer_identity) : null, second_opinion_model: so ? modelOf(so.reviewer_identity) : null });

/** Whether review execution `rx` is already used by the final chain or another unit's chain. */
const usedElsewhere = (S, rx, u) => (S.review_chain ?? []).some(r => r.review_execution === rx)
  || Object.entries(S.unit_reviews).some(([v, R]) => v !== u && R.chain.some(r => r.review_execution === rx));

/** Whether review execution `rx` names a unit review (a final review may not reuse it). */
export const unitExecution = (S, rx) => unitReviewOn(S) && Object.values(S.unit_reviews).some(R => R.chain.some(r => r.review_execution === rx));

/** ASTF-216 (E2): the id of the factory corrective deviation that answers review stop `key` (a unit's: `unit:<u>:<rx>`). */
export const fixId = (key) => `fix-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
/** ASTF-137: the carried-out RCA remedy, or (ASTF-216) the done corrective work of the factory deviation `fixId`, that answers unit `u`'s terminal review `rx` and has not released it yet (the one release, no RETRY). */
export const unitRemedy = (S, u, rx) => [...rcaRepairs(S), ...S.repairs.filter(r => r.deviation === fixId(`unit:${u}:${rx}`))].find(r => r.state === 'done' && (!r.consumed || r.consumed === 'pre-review')
  && (r.kind === 'deviation' || (r.rca?.record_ids ?? []).some(id => id === `${rx}:original` || id === `${rx}:confirmation` || id.startsWith(`${rx}:confirmation-`)))
  && !(S.unit_reviews?.[u]?.chain ?? []).some(c => c.rca_repair === r.id));

/**
 * `gate unit-review`: validate and record one unit review step (an original review or the targeted
 * confirmation of its repair). Refusals record nothing and raise no durable judgment.
 */
export function unitReviewGate(E, input, candidate) {
  const { S } = E;
  if (!unitReviewOn(S)) return no('unit_review_disabled', ['the bound DAG does not set config.unitReview: true']);
  const u = input.unit;
  if (!Object.hasOwn(S.unit_reviews, u)) return no('unknown_unit', [`no unit ${u} in the bound DAG`]);
  if (normDigest(input.approved_plan_digest) !== S.plan_digest || normDigest(input.dag_digest) !== S.dag_digest) {
    return no('binding_mismatch', [`the review names plan ${input.approved_plan_digest} and DAG ${input.dag_digest}; bound are ${S.plan_digest} and ${S.dag_digest}`]);
  }
  const live = S.attempts.filter(a => LIVE.includes(a.status)).map(a => a.attempt_id);
  if (live.length) return no('attempts_live', [`a unit review is recorded only at a quiescent point; live: ${live.join(', ')}`]);
  const states = unitStates(S, E.ctx.repoRoot, {});
  if (states[u].state !== 'verified') return no('unit_unverified', [`unit ${u} is ${states[u].state}: its checks must pass on the current binding first (drive runs them)`]);
  const ev = S.unit_checks[u].evidence;
  if (input.base_commit !== ev.binding.base_commit) return no('stale_base', [`the review names base ${input.base_commit}; the unit evidence binds ${ev.binding.base_commit}`]);
  const named = [input.primary?.candidate_id, input.second_opinion?.candidate_id].filter(c => c !== undefined && c !== ev.id);
  if (named.length) return no('stale_evidence', [`the review names evidence ${named.join(', ')}; the unit's current evidence is ${ev.id} (status.units.${u}.evidence.id)`]);
  const rx = input.review_execution;
  if (nonEmpty(rx) && usedElsewhere(S, rx, u)) return no('chain_broken', [`review_execution ${rx} already belongs to another review chain`]);
  const risk = riskOf(S, u);
  const policy = risk.risky ? { secondOpinion: 'required', confirmationSecondOpinion: 'required' } : { secondOpinion: 'optional', confirmationSecondOpinion: 'optional' };
  if (auditOn(S)) policy.recordVerdicts = true; // W3-record: engine-set from the bound DAG, never from the input
  const R = S.unit_reviews[u], rv = reviewStates(S, states)[u];
  const { approved_plan_digest: _a, dag_digest: _d, base_commit: _b, unit: _u, ...review } = input;
  // ASTF-136: a unit's third occurrence of a finding opens no repair either; its RCA is the same succession generation
  policy.confirmationRepairs = !S.freeze;
  policy.rcaFirst = { records: reviewRecordsOf(S), generations: answeredGenerations(S) };
  // ASTF-137: the review that RELEASES a terminal unit by its carried-out RCA remedy is judged for that remedy (the independent reviewer's verdict, as for a generation)
  const pre = rv.terminal && input.kind === 'original' ? unitRemedy(S, u, rv.review_execution) : null;
  if (pre?.rca) policy.rcaVerdict = true;
  const v = gateReview({ ...review, state: { builders: S.builders, frozen_candidate: ev.id, review_chain: R.chain } }, policy);
  const bind = { unit: u, evidence_id: ev.id, tree_candidate: ev.candidate_id, base_commit: ev.binding.base_commit,
    approved_plan_digest: S.plan_digest, dag_digest: S.dag_digest, risky: risk.risky, risk_labels: risk.labels };
  if (v.ok) {
    const cross = crossModel(input.primary, input.second_opinion ?? null, risk.risky);
    if (cross) return cross;
    Object.assign(bind, roles(input.primary, input.second_opinion ?? null));
  }
  return input.kind === 'confirmation' ? confirmation(E, input, u, rv, v, bind, candidate) : original(E, input, u, rv, v, bind, candidate);
}

function original(E, input, u, rv, v, bind, candidate) {
  const { S } = E, R = S.unit_reviews[u], rx = input.review_execution;
  if (rv.state === 'pass') return no('unit_review_current', [`unit ${u} already has a current PASS (${rv.review_execution}) on evidence ${rv.evidence_id}`]);
  // A cycle awaiting its confirmation whose hold was released (it went stale, then its bytes were restored) has ended: a fresh review opens.
  if (rv.state === 'fail' && !rv.terminal && !(rv.awaiting === 'confirmation' && !confirmationHeld(S, u, rv.review_execution))) return no('unit_review_open', [`unit ${u} review ${rv.review_execution} is awaiting its ${rv.awaiting}`
    + (rv.awaiting === 'confirmation' ? ': record its targeted confirmation (kind confirmation)' : ': drive runs it')]);
  let retry = null;
  if (rv.terminal) {
    const found = retryEvent(S, rx, rv.review_execution); // ASTF-133: a unit's RETRY is routine (owner or factory)
    retry = found.retry;
    // ASTF-137 (BRD 12.9, 12.12): a recorded RCA whose remedy was carried out releases the unit it answered, once, without a RETRY (the work changed)
    const remedy = retry ? null : unitRemedy(S, u, rv.review_execution);
    if (remedy) retry = { predecessor: rv.review_execution, authorized_by: 'factory:rca-remedy', rca_repair: remedy.id };
    else if (!retry && found.forged) return no('retry_unauthorized', [`a RETRY for ${rx} appeared while dispatched work could run, so it is not trusted authority; `
      + 'once status shows nothing live, re-append a distinct RETRY (owner or factory, e.g. with a timestamp)'], { judgment_point: true });
    if (!retry) return no('retry_unauthorized', [`unit ${u} review ${rv.review_execution} is terminal; a new unit review needs a RUN-STATE RETRY or a carried-out RCA remedy `
      + `{ review_execution: ${rx}, predecessor: ${rv.review_execution}, authorized_by }`]);
    // ASTF-136 (BRD 12.8): a RETRY never lets a finding past its third occurrence: the RCA (a succession generation) comes first
    // what the remedy answers no longer counts; any other finding at its third occurrence still needs its own RCA
    const due = findingRecurrence(reviewRecordsOf(S), [...answeredGenerations(S), ...(remedy ? [{ rca_answered: remedy.rca?.answered ?? [] }] : [])]).needs_rca;
    if (due.length) return no('rca_required', [`finding ${due.map(k => k.key).join(', ')} failed review ${due[0].since_rca} times: a RETRY cannot repeat the same approach; record the RCA as a succession generation first`]);
    // ASTF-137: nor while a recorded RCA's remedy is open (a release by the carried-out remedy itself is the one way past it)
    const openR = !retry.rca_repair ? openRemedy(S) : null;
    if (openR) return no('rca_required', [`remedy ${openR.id} (${openR.state}) of a recorded RCA is not yet carried out and recorded: a RETRY cannot bypass it`]);
    // ASTF-133: as at the final gate, a factory RETRY never re-reviews unit evidence that already FAILed (change the work first)
    const evidence = S.unit_checks?.[u]?.evidence?.id;
    if (classedAuthority(S) && actorClass(retry.authorized_by) === 'factory'
      && (R.chain ?? []).some(r => ['original', 'confirmation'].includes(r.kind) && r.outcome === 'FAIL' && r.evidence_id === evidence))
      return no('retry_unauthorized', [`the factory RETRY for ${rx} would re-review unit ${u} evidence ${evidence}, which already FAILed review: change the work first`]);
  }
  if (!v.ok) return { judgment_point: false, ...v };
  const write_set = v.record.write_set;
  const writes = unitWrites(S, u), outside = write_set.filter(p => !under(p, writes));
  if (outside.length) return no('repair_outside_unit', [`the repair write set leaves unit ${u}'s declared writes (${writes.join(', ')}): ${outside.join(', ')}`]);
  // One repair per unit review execution; after the REVIEW freeze only the final review's repair may change the candidate.
  const opens = Boolean(v.repair) && !S.freeze;
  const brief = input.repair_prompt_file;
  if (opens && !(nonEmpty(brief) && isAbsolute(brief) && existsSync(brief) && statSync(brief).isFile())) return no('repair_prompt_missing', ['an accepted unit FAIL opens a repair: repair_prompt_file must be the absolute path of its brief']);
  const rereview = R.chain.some(r => r.kind === 'original');
  // PR-4b: the one unit re-review a successor generation authorized (its evidence was rebound) spends no slot of the ceiling
  const gen = S.unit_checks[u].generation;
  const byGeneration = rereview && gen?.rereview === true && rv.reviewed_evidence === gen.evidence; // the review of the evidence the generation invalidated
  // A repair holds its whole cycle (repair recorded now; its re-check and confirmation held for it). D11: the allowance is
  // telemetry, so an accepted FAIL with findings always opens its one repair.
  const { limit } = ceiling(S), opensNow = opens;
  if (retry) {
    R.chain.push({ review_execution: rx, kind: 'retry', predecessor: retry.predecessor, authorized_by: retry.authorized_by, ...(retry.rca_repair ? { rca_repair: retry.rca_repair } : {}) });
    note(S, 'UNIT_REVIEW_RETRY', { unit: u, review_execution: rx, predecessor: retry.predecessor, authorized_by: retry.authorized_by });
  }
  for (const r of S.repairs) if (r.unit === u && r.state === 'pending') {
    r.state = 'cancelled'; r.reason = `superseded by unit review ${rx}`; releaseHold(S, r.review_execution, 'superseded');
  }
  if (gen?.rereview) gen.rereview = false; // consumed by this unit's next original, whatever it is (a first review included)
  if (byGeneration) {
    note(S, 'UNIT_REVIEW_CYCLE', { unit: u, kind: 'unit_rereview', trigger: { cause: 'generation', generation: S.unit_checks[u].generation.g, predecessor: rv.review_execution },
      used: S.unit_ceiling?.used ?? 0, limit });
  } else if (rereview) spendCeiling(S, u, 'unit_rereview', retry ? { cause: 'retry', predecessor: retry.predecessor, authorized_by: retry.authorized_by }
    : { cause: 'stale', predecessor: rv.review_execution, from_evidence: rv.reviewed_evidence, to_evidence: bind.evidence_id,
      invalidations: (S.unit_checks[u].causes ?? []).filter(c => c.evidence === rv.reviewed_evidence).map(c => c.cause) });
  const record = { ...v.record, ...bind, second_opinion_identity: input.second_opinion?.reviewer_identity ?? null,
    repair_opened: opensNow, seq: S.seq };
  R.chain.push(record);
  note(S, 'UNIT_REVIEWED', { unit: u, review_execution: rx, kind: 'original', outcome: record.outcome, evidence: bind.evidence_id });
  if (opensNow) return enqueue(E, record, write_set, brief, candidate);
  if (record.outcome === 'FAIL' && !opensNow) {
    return { ok: true, code: 'unit_review_terminal', judgment_point: true, record, reasons: [v.record.overflow ? 'overflow FAIL: no repair opens'
      : S.freeze ? 'a unit FAIL after the REVIEW freeze opens no repair'
      : v.rca_required && v.record.rca_verdict && !(v.record.rca_verdict.remedy_carried_out && v.record.rca_verdict.approach_changed) // ASTF-215
        ? `finding ${v.rca_required.join(', ')}: the reviewer rejected its RCA remedy: no repair opens, a new RCA and a changed approach (a succession generation) come first`
      : v.rca_required ? `finding ${v.rca_required.join(', ')} failed review a third time: no repair opens, the RCA and a changed approach (a succession generation) come first`
      : 'FAIL with no finding to fix: no repair opens', v.rca_required ? 'then an owner or factory RETRY linked to this execution' : 'continuing needs a RETRY linked to this execution (owner or factory), or a factory corrective deviation that releases the unit'] };
  }
  return { ok: true, code: 'unit_review_accepted', judgment_point: false, reasons: [], record };
}

// Every repair binds the evidence of the FAIL that opened it, including a failed targeted confirmation.
function enqueue(E, record, write_set, brief, candidate) {
  const { S } = E, { unit: u, review_execution: rx, evidence_id } = record;
  const ev = S.unit_checks[u].evidence;
  record.binding = structuredClone(ev.binding);
  record.trees = dirTrees(E.ctx.repoRoot, ev.binding.fps);
  const original = S.unit_reviews[u].chain.find(r => r.kind === 'original' && r.review_execution === rx);
  const id = nextRepairId(S, rx);
  spendCeiling(S, u, 'unit_repair', { cause: 'fail', review_execution: rx, findings: [...original.fix_findings] },
    { hold: { review_execution: rx, slots: ['recheck', 'confirmation'] } });
  S.repairs.push({ id, kind: 'unit-review', unit: u, review_execution: rx, writes: [...write_set], promptFile: brief,
    state: 'pending', old_candidate: candidate, evidence_id });
  note(S, 'UNIT_REPAIR_ENQUEUED', { unit: u, review_execution: rx });
  return { ok: true, code: 'unit_review_accepted', judgment_point: false, reasons: [], record, repair: { id, write_set: [...write_set] } };
}

export function nextRepairId(S, rx) {
  const n = S.repairs.filter(r => r.review_execution === rx).length;
  return n ? `repair-${rx}-${n + 1}` : `repair-${rx}`;
}

function confirmation(E, input, u, rv, v, bind, candidate) {
  const { S } = E, R = S.unit_reviews[u], rx = input.review_execution;
  if (rv.state !== 'fail' || rv.terminal || rv.awaiting !== 'confirmation' || rv.review_execution !== rx) {
    return no('unit_review_open', [`unit ${u} has no repaired review ${rx} awaiting confirmation (review state ${rv.state}`
      + `${rv.awaiting ? `, awaiting ${rv.awaiting}` : ''}${rv.terminal ? ', terminal' : ''})`]);
  }
  if (!v.ok) return { judgment_point: false, ...v };
  // Cycle integrity, not a count: the confirmation needs its cycle's held confirmation slot. A hold released because the cycle
  // went stale ends that cycle even when the bytes are restored later; the unit then needs a fresh original review.
  if (!confirmationHeld(S, u, rx)) return no('unit_review_open', [`unit ${u} review ${rx}: its repair cycle ended (its evidence went stale since the FAIL); `
    + 'record a fresh original unit review']);
  const brief = input.repair_prompt_file;
  if (v.repair && !(nonEmpty(brief) && isAbsolute(brief) && existsSync(brief) && statSync(brief).isFile())) return no('repair_prompt_missing', ['a failed unit confirmation opening a repair needs the absolute path of its brief']);
  spendCeiling(S, u, 'unit_confirmation', { cause: 'repair', review_execution: rx }, { slot: 'confirmation' });
  const record = { ...v.record, ...bind, seq: S.seq };
  R.chain.push(record);
  note(S, 'UNIT_REVIEWED', { unit: u, review_execution: rx, kind: 'confirmation', outcome: record.outcome, evidence: bind.evidence_id });
  if (v.repair) return enqueue(E, record, v.repair.write_set, brief, candidate);
  if (record.outcome === 'FAIL') {
    return { ok: true, code: 'unit_review_terminal', judgment_point: true, record, reasons: v.reasons.length ? v.reasons : ['a failed targeted confirmation is terminal for this unit: a RETRY (owner or factory), or a factory corrective deviation that releases the unit, continues'] };
  }
  return { ok: true, code: 'unit_review_accepted', judgment_point: false, reasons: [], record };
}

/** The unit review chain a 'unit-review' repair is authorized from (engine-attempts.mjs authorize). */
export const unitChain = (S, r) => S.unit_reviews?.[r.unit]?.chain ?? [];

/**
 * Before a unit repair dispatches: the unit's evidence must still be the one its FAIL reviewed;
 * otherwise the repair is cancelled (never dispatched against changed code) and the review is
 * stale, so a fresh original review is due. Returns whether it may dispatch.
 */
export function unitRepairCurrent(E, r) {
  const st = unitStates(E.S, E.ctx.repoRoot, {})[r.unit];
  if (st?.state === 'verified' && E.S.unit_checks[r.unit].evidence.id === r.evidence_id) return true;
  r.state = 'cancelled'; r.reason = `unit ${r.unit} evidence changed since review ${r.review_execution} (${st?.state ?? 'unknown'}); a fresh unit review is due`;
  releaseHold(E.S, r.review_execution, 'cancelled');
  note(E.S, 'UNIT_REPAIR_CANCELLED', { unit: r.unit, review_execution: r.review_execution, reason: r.reason });
  return false;
}

/** After a unit repair: its record in the unit chain; the repaired evidence is bound once the unit is verified again (reconcileReviews). */
export function recordUnitRepair(E, repair, a) {
  const { S } = E;
  const c = baseCandidate(E.ctx.repoRoot, S, S.pinned_exclusions);
  S.unit_reviews[repair.unit].chain.push({ review_execution: repair.review_execution, kind: 'repair', unit: repair.unit, old_candidate: repair.old_candidate ?? null,
    tree_candidate: c.candidate_id ?? null, new_candidate: null, write_set: [...repair.writes], attempt_id: a.attempt_id, seq: S.seq });
  note(S, 'UNIT_REPAIR_RECORDED', { unit: repair.unit, review_execution: repair.review_execution });
}

/**
 * Whether the unit's current evidence is the repair's own result: against the binding the FAIL
 * reviewed, only files inside the repair write set may differ (declared directories compared file
 * by file: outsideRepair), and no node re-run, no
 * dependency unit's or upstream node's change, no base move). Returns null when it is, else why not.
 */
/** The per-entry fingerprints, at the FAIL, of every declared path that is a directory (file-accurate repair binding). */
const dirTrees = (root, fps) => Object.fromEntries(Object.entries(fps).filter(([, f]) => f.startsWith('d:')).map(([p]) => [p, io.treeFingerprints(root, p)]));

/**
 * Paths changed outside the repair write set `ws` since the FAIL. A changed declared directory is
 * compared entry by entry against its tree at the FAIL: a changed, added or removed file is the
 * repair's when it is under `ws`; a directory entry also when it contains a `ws` path (the repair
 * created or emptied it). A changed path with no recorded tree counts whole.
 */
function outsideRepair(root, fail, was, now, ws) {
  const diff = (a = {}, b = {}) => Object.keys({ ...a, ...b }).filter(k => a[k] !== b[k]);
  const out = [];
  for (const p of diff(was.fps, now.fps)) {
    if (under(p, ws)) continue;
    const before = fail.trees?.[p];
    if (!before) { out.push(p); continue; }
    const after = io.treeFingerprints(root, p);
    for (const q of diff(before, after)) {
      const dir = (before[q] ?? after[q]).startsWith('d:');
      if (!under(q, ws) && !(dir && ws.some(w => under(w, [q])))) out.push(q);
    }
  }
  return [...new Set(out)].sort();
}

function unbound(root, fail, rec, ev) {
  const was = fail.binding, now = ev.binding;
  if (!was) return 'the FAIL record carries no binding';
  const diff = (a = {}, b = {}) => Object.keys({ ...a, ...b }).filter(k => a[k] !== b[k]);
  const why = [
    ...outsideRepair(root, fail, was, now, rec.write_set).map(p => `changed outside the repair: ${p}`),
    ...diff(was.attempts, now.attempts).map(n => `node re-run: ${n}`),
    ...diff(was.deps, now.deps).map(d => `dependency unit re-checked: ${d}`),
    ...diff(was.upstream, now.upstream).map(n => `upstream node re-run: ${n}`),
    ...diff(was.upstream_fps, now.upstream_fps).map(p => `upstream changed: ${p}`),
    ...(was.base_commit !== now.base_commit ? ['base moved'] : [])];
  return why.length ? why.join('; ') : null;
}

/**
 * Idempotent unit review bookkeeping, run on every drive, resume, status and gate before anything
 * reads the review state (a crash between a re-check and its binding is recovered here). A repaired
 * unit that is verified again binds that evidence as the candidate of its one targeted confirmation
 * (`new_candidate`) only when the evidence is the repair's own result (see unbound); otherwise the
 * repair record is marked `unbound` and the review is stale (a fresh review is due). Then the
 * ceiling holds of cycles that ended (stale, cancelled, terminal, passed) are released, and a
 * repair that needed no re-check releases that slot.
 */
export function reconcileReviews(E) {
  const { S } = E;
  if (!unitReviewOn(S)) return;
  const states = unitStates(S, E.ctx.repoRoot, {});
  for (const [u, R] of Object.entries(S.unit_reviews)) {
    if (states[u].state !== 'verified') continue;
    const ev = S.unit_checks[u].evidence;
    for (const rec of R.chain) if (rec.kind === 'repair' && rec.new_candidate === null && !rec.unbound) {
      const fail = R.chain.slice(0, R.chain.indexOf(rec)).findLast(r => r.repair_opened && r.review_execution === rec.review_execution);
      const why = unbound(E.ctx.repoRoot, fail, rec, ev);
      if (why) { rec.unbound = { evidence: ev.id, reason: why }; note(S, 'UNIT_REPAIR_UNBOUND', { unit: u, review_execution: rec.review_execution, evidence: ev.id, reason: why }); }
      else { rec.new_candidate = ev.id; note(S, 'UNIT_REPAIR_BOUND', { unit: u, review_execution: rec.review_execution, evidence: rec.new_candidate }); }
    }
  }
  const rs = reviewStates(S, states);
  for (const h of [...ceilingHolds(S)]) {
    const r = rs[h.unit];
    const open = r && r.review_execution === h.review_execution && r.state === 'fail' && !r.terminal;
    if (!open) releaseHold(S, h.review_execution, r ? (r.terminal ? 'terminal' : r.state) : 'unknown');
    else if (r.awaiting === 'confirmation') releaseSlot(S, h.review_execution, 'recheck');
  }
}
