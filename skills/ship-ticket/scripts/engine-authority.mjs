/**
 * Owner authority in the plan's RUN-STATE (START, DAG_BOUND, RETRY, SECURITY_ADDENDUM) for the durable run engine.
 * The plan file is writable by any dispatched code (a worker, a RED spec, a proof command), so a
 * line's content is never authority on its own: the engine honours only lines in
 * `state.authority.trusted`, and `observeAuthority` is the one place that fills it.
 *
 * A line is trusted only when the engine first observes it with no attempt started since its last
 * quiescent observation (`through` = the attempt count then). Every dispatch path records a durable
 * attempt before it releases any code (the launch protocol), so a line that appears while
 * dispatched code could have run lands in `untrusted` whichever path ran it. The block is read only
 * through run-state.mjs. A malformed block (a hidden line break, a brace line that is not JSON, a
 * marker count other than one BEGIN then one END) or
 * one whose already-observed bytes were rewritten also taints the lines first seen with it: a
 * rewrite can reveal a line that dispatched code planted where no reader saw it. Pure: callers pass
 * the plan text and the group-liveness probe.
 */
import { HONOURED_AUTHORITY_EVENTS, parseRunState, blockExtends, malformedReason } from './run-state.mjs';
import { LIVE } from './engine-quiesce.mjs';
import { pairProblem, pairKey } from './engine-dag.mjs';

/** Events a state from before the authority record may trust (re-checked against bound digests). */
const BOUND_ON_INIT = ['START', 'DAG_BOUND'];

/** Whether attempt `a` may still be running code ('unknown' is re-probed on its group). */
const mayRun = (a, isAlive) => (a.status === 'unknown' ? isAlive(a.pgid) !== false : LIVE.includes(a.status));

/**
 * Classify every authority line of `planText` not seen before (trusted or untrusted), then advance
 * `through` when no attempt may still run. A state from before this record trusts only its
 * START/DAG_BOUND lines (both are re-checked against bound digests anyway); a RETRY is re-appended. A retired
 * authority line (run-state.mjs RETIRED_AUTHORITY_EVENTS) is not classified at all: it authorizes nothing.
 */
export function observeAuthority(S, planText, isAlive, { leftoverLive = false } = {}) {
  const fresh = !S.authority;
  const A = (S.authority ??= { through: 0, trusted: [], untrusted: [] });
  const R = parseRunState(planText ?? '');
  const rewritten = Boolean(R && A.block && !blockExtends(A.block, R));
  // ASTF-133: `leftoverLive` (the caller proved, BEFORE reading the plan, that a terminal attempt's leftover process group is
  // still the same live group: engine-quiesce groupIdentity 'verified') taints this observation and holds `through`
  const tainted = (S.attempts ?? []).length > A.through || rewritten || malformedReason(R) !== null || leftoverLive;
  for (const e of R?.events ?? []) {
    if (!HONOURED_AUTHORITY_EVENTS.includes(e.event)) continue;
    const line = JSON.stringify(e);
    if (A.trusted.includes(line) || A.untrusted.some(u => u.line === line)) continue;
    if (tainted && !(fresh && BOUND_ON_INIT.includes(e.event))) A.untrusted.push({ line, seq: S.seq ?? 0 });
    else A.trusted.push(line);
  }
  if (rewritten) A.rewrites = (A.rewrites ?? 0) + 1;
  if (R) A.block = { length: R.length, digest: R.digest };
  if (!leftoverLive && !(S.attempts ?? []).some(a => mayRun(a, isAlive))) A.through = (S.attempts ?? []).length;
}

/** Judgments for a malformed RUN-STATE block in `planText` (empty when well formed or absent). */
export function malformedRunState(planText) {
  const reason = malformedReason(parseRunState(planText ?? ''));
  return reason ? [{ code: 'run_state_malformed', reason }] : [];
}

// ---- ASTF-133 (B-08): who an authority line declares it is from -----------------------------------------------------

/**
 * The closed vocabulary of `authorized_by`: `owner` or `factory`, optionally `:<detail>` (`owner:ahmed`, `factory:bounded-retry`).
 * It is a recorded DECLARATION, not proof of identity: whether a line is authority at all is the trust rule's (observeAuthority:
 * appended while nothing dispatched could run). What the class decides is which actions a line may authorize: the classes the
 * Product Owner reserves (PO decision 3: business scope, destructive operations, merge, deploy, credentials)
 * accept an `owner` line only; a `factory` line authorizes routine technical work. Anything outside the vocabulary authorizes
 * nothing.
 */
export const ACTOR = /^(owner|factory)(?::[A-Za-z0-9][A-Za-z0-9 ._@-]{0,79})?$/;
/** 'owner' | 'factory' | null (outside the vocabulary). */
export const actorClass = (by) => (typeof by === 'string' ? ACTOR.exec(by)?.[1] ?? null : null);
/** Whether run `S` uses classed authority (init records authority_model 2 since ASTF-133; an older state keeps its meaning). */
export const classedAuthority = (S) => S?.authority_model === 2;
/**
 * Whether `by` authorizes an action of run `S`: in a classed run an `owner` line authorizes anything, a `factory` line only a
 * routine (not `reserved`) action, and anything else nothing; an older run keeps its rule (any non-empty label).
 */
export function authorizes(S, by, { reserved = false } = {}) {
  if (!classedAuthority(S)) return typeof by === 'string' && by.length > 0; // the earlier rule, unchanged (callers keep their own checks)
  const c = actorClass(by);
  return c === 'owner' || (c === 'factory' && !reserved);
}


/** Trusted authority events of `kind` (parsed), in observation order. */
export const trustedEvents = (S, kind) => (S.authority?.trusted ?? []).map(l => JSON.parse(l)).filter(e => e.event === kind);

/** Untrusted authority events of `kind` (parsed). */
export const untrustedEvents = (S, kind) => (S.authority?.untrusted ?? []).map(u => JSON.parse(u.line)).filter(e => e.event === kind);

/**
 * The trusted RETRY of this run authorizing original review `rx` after `predecessor` (a final or a
 * unit review execution), or null; `forged` counts untrusted matches.
 */
export function retryEvent(S, rx, predecessor, { reserved = false } = {}) {
  // a RETRY is routine technical recovery (owner or factory); `reserved` is kept for a caller that needs the owner
  const match = (e) => e.run_id === S.run_id && e.review_execution === rx && e.predecessor === predecessor && authorizes(S, e.authorized_by, { reserved });
  const trusted = trustedEvents(S, 'RETRY').filter(match);
  // an owner line wins over a factory line for the same execution (the owner's rescue of a reserved review is never shadowed)
  const first = classedAuthority(S) ? trusted.find(e => actorClass(e.authorized_by) === 'owner') ?? trusted[0] : trusted[0]; // legacy: first match, as before
  return { retry: first ?? null, forged: untrustedEvents(S, 'RETRY').filter(match).length };
}

// ---- security policy 2: SECURITY_ADDENDUM (AIS-HARNESS-4 Wave B) -------------------------------------

const SAFE_ADDENDUM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const specKey = (s) => `${s.file}\u0000${s.name}`;

/**
 * The effective security pairs of a policy-2 run, re-derived on every call from the bound DAG
 * coverage and the TRUSTED addenda (never stored, so add-only across resume and interruption).
 * A trusted SECURITY_ADDENDUM { run_id, addendum_id, pairs: [{ boundary, control, node, specs }],
 * authorized_by, reason } adds its pairs only when every pair is well formed, new (not already effective),
 * uses specs no effective pair uses, and its node exists with every spec under that node's writes;
 * otherwise it adds nothing and lands in `conflicts` (addendum_conflict: malformed, a pair already
 * effective, a shared spec, or the same addendum_id with other bytes) or `outside`
 * (addendum_outside_contract). Untrusted addenda of this run are `forged`.
 * -> { pairs: [{ boundary, control, node, specs, addendum? }], addenda: [{ addendum_id, pairs }], forged: { addenda }, conflicts, outside }
 */
export function securityEvents(S) {
  const nodes = S.nodes ?? {};
  const pairs = (S.config?.controlCoverage ?? []).map(p => structuredClone(p));
  const effective = new Set(pairs.map(pairKey)), specs = new Set(pairs.flatMap(p => p.specs.map(specKey)));
  const addenda = [], conflicts = [], outside = [], unclassed = [], seen = new Map();
  const mine = (e) => e.run_id === S.run_id;
  // ASTF-134: a recorded deviation's `controls` (engine state, bound to the objective, an actor class and the candidate at record
  // time) is an addendum of its own (addendum_id = the deviation id), judged by exactly the same add-only rules below
  const fromDeviations = classedAuthority(S) ? (S.deviations ?? []).filter(d => Array.isArray(d.controls) && d.controls.length)
    .map(d => JSON.stringify({ run_id: S.run_id, event: 'SECURITY_ADDENDUM', addendum_id: d.id, authorized_by: d.authorized_by, reason: d.reason, pairs: d.controls, via: 'deviation' })) : [];
  for (const line of [...(S.authority?.trusted ?? []), ...fromDeviations]) {
    const e = JSON.parse(line);
    if (e.event !== 'SECURITY_ADDENDUM' || !mine(e)) continue;
    const id = e.addendum_id;
    // ASTF-133: in a classed run the actor class comes first: an unclassed line (well formed or not) adds nothing and is reported,
    // never a lasting conflict, so a later classed line with the same id applies
    if (classedAuthority(S) && !authorizes(S, e.authorized_by)) {
      const safeId = typeof id === 'string' && SAFE_ADDENDUM.test(id) ? id : null; // the diagnostic never interpolates an unvalidated value
      unclassed.push({ addendum_id: safeId, reason: `addendum ${safeId ?? '(invalid addendum_id)'} has no actor class: a security addendum needs authorized_by "owner" or "factory", optionally ":<detail>"` });
      continue;
    }
    if (!(typeof id === 'string' && SAFE_ADDENDUM.test(id)) || !nonEmpty(e.authorized_by) || !nonEmpty(e.reason) || !Array.isArray(e.pairs) || !e.pairs.length) {
      conflicts.push({ addendum_id: id ?? null, reason: 'an addendum needs a safe addendum_id, authorized_by, a reason and non-empty pairs' });
      continue;
    }
    // ASTF-133: an addendum only ADDS controls (add-only, checked below): routine Factory authority within the objective (PO 2026-12-03)
    if (!authorizes(S, e.authorized_by)) { // adds nothing, never a permanent conflict: a later classed line with this id applies
      unclassed.push({ addendum_id: id, reason: `addendum ${id} is authorized by ${JSON.stringify(e.authorized_by)}: a security addendum needs authorized_by "owner" or "factory", optionally ":<detail>"` });
      continue;
    }
    if (seen.has(id)) {
      if (seen.get(id) !== line) conflicts.push({ addendum_id: id, reason: `addendum ${id} was appended again with other bytes` });
      continue;
    }
    seen.set(id, line);
    let problem = null;
    const mineKeys = new Set(), mineSpecs = new Set();
    for (const p of e.pairs) {
      const why = pairProblem(p, nodes, { needPinned: false });
      if (why.shape) { problem = { conflict: why.shape }; break; }
      if (why.contract) { problem = { outside: why.contract }; break; }
      if (effective.has(pairKey(p)) || mineKeys.has(pairKey(p))) { problem = { conflict: `${pairKey(p)} is already effective (addenda only add)` }; break; }
      const shared = p.specs.find(s => specs.has(specKey(s)) || mineSpecs.has(specKey(s)));
      if (shared) { problem = { conflict: `${pairKey(p)}: spec ${shared.file} "${shared.name}" is already another pair's` }; break; }
      mineKeys.add(pairKey(p));
      p.specs.forEach(s => mineSpecs.add(specKey(s)));
    }
    if (problem?.conflict) { conflicts.push({ addendum_id: id, reason: problem.conflict }); continue; }
    if (problem?.outside) { outside.push({ addendum_id: id, reason: problem.outside }); continue; }
    const added = e.pairs.map(p => ({ boundary: p.boundary, control: p.control, node: p.node, specs: p.specs.map(s => ({ file: s.file, name: s.name })), addendum: id }));
    for (const p of added) { pairs.push(p); effective.add(pairKey(p)); p.specs.forEach(s => specs.add(specKey(s))); }
    addenda.push({ addendum_id: id, pairs: added });
  }
  return { pairs, addenda,
    // ASTF-133: in a classed run an untrusted addendum awaits the owner's re-append only with a valid id (no line can share an invalid one)
    forged: { addenda: untrustedEvents(S, 'SECURITY_ADDENDUM').filter(e => mine(e) && (!classedAuthority(S) || (typeof e.addendum_id === 'string' && SAFE_ADDENDUM.test(e.addendum_id)))) },
    conflicts, outside, ...(classedAuthority(S) ? { unclassed } : {}) }; // an older state's shape is unchanged
}
