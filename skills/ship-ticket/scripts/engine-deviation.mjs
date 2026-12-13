/**
 * ASTF-133 stage 2 (BRD 7.1-7.4, 12.7, 13.12, 17, 18.7): recorded technical deviations inside the approved objective.
 * Node built-ins only. The command is `run-engine.mjs deviate`; this module holds its record, its review binding and the
 * supervisor's request read. Contract: run-engine-deviation.test.mjs.
 *
 * A deviation is canonical engine state (S.deviations), written under the ticket lock by an orchestrator or the supervisor,
 * never a RUN-STATE line: nothing reads a plan line for it. It is bound to the approved objective (the run's bound
 * plan_digest), a trusted actor class (B-08: factory | owner) and the candidate at record time. It never edits START, the
 * plan narrative, the DAG bytes or any hash. What it changes, in the run's own state, through the existing mechanisms:
 * - `paths` join the write set of `node` (S.nodes[node].writes), so dispatch ownership, the Design Contract (reassess),
 *   security addenda, units and the scheduler all read one set: a lexical signal on such a path is reassess's added
 *   scrutiny (classification, ADD_CONTROLS + addendum), never REAPPROVAL by category;
 * - a node that failed for want of those paths returns to pending (reactive), its failure and judgments retained;
 * - `replaces: [node]` re-runs that node with `brief` (before the review freeze only), its evidence and prompt retained:
 *   the node stays, so every obligation it owes (RED, unit, security pair) stays owed;
 * - `replaces: [repair id]` hands a pending or failed repair's obligation to the deviation's work item (state `replaced`);
 * - `brief` without a node replacement is ONE corrective work item (S.repairs kind 'deviation') dispatched by the existing
 *   repair/attempt machinery (runRepairs), whose completion rebinds the affected fingerprints (completeRepair);
 * - a security REAPPROVAL latch whose whole basis is out-of-plan paths the deviation now covers is cleared, retained.
 * ASTF-196: a path another node writes is a scheduling constraint, not a refusal: `node` and its corrective work wait for that node
 * (deviationWaits, derived, nothing stored), and the shared write rebinds the other writer's fingerprints (sharedRebinds).
 * Review binding: every original review must carry a purpose-vs-objective row per deviation (deviation_rows); a deviation
 * no accepted original covered refuses a confirmation, ship-ready, next and publication (deviation_unreviewed): the deviation
 * itself authorizes one fresh original review of the combined candidate it is bound to (deviationAuthorization, BRD 12.7).
 */
import { omits } from './gate.mjs'; // ASTF-164
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, posix, join } from 'node:path';
import { rcaCandidates } from './gate.mjs';
import { createHash } from 'node:crypto';
import { note, judgment, under, overlap, isObj, normDigest } from './engine-dag.mjs';
import { actorClass, classedAuthority, securityEvents } from './engine-authority.mjs';
import { securityOn } from './engine-dag.mjs';
import { LIVE, groupIdentity } from './engine-quiesce.mjs';
import { restoreCheckFailed } from './engine-units.mjs';
import { retainedControlInputs } from './engine-attempts.mjs';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FIELDS = ['id', 'objective', 'authorized_by', 'reason', 'node', 'paths', 'brief', 'replaces', 'rca', 'controls']; // ASTF-156: `rca` { cause, remedy, verification? }: the fresh original judges it (rca_verdict)
const PLAN_ROOTS = ['.specs', '.spec'];
const OUTCOMES = ['PASS', 'FAIL'];
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const no = (code, reasons, extra = {}) => ({ ok: false, code, judgment_point: false, reasons, ...extra });
const uniq = (xs) => [...new Set(xs)];
/** An exact canonical repository path: relative, normalized, no glob or backslash (a deviation names files, not patterns). */
const exactRel = (p) => typeof p === 'string' && p.length > 0 && p.length <= 512 && !isAbsolute(p) && !/^[A-Za-z]:/.test(p)
  && !/[\\*?[\]{}\u0000-\u001f\u007f]/.test(p) && !p.split('/').some(x => x === '..' || x === '.' || !x);

/** The deviation's canonical content (idempotency: the same id with other content is a conflict). */
function canonical(d) {
  return JSON.stringify({ objective: normDigest(d.objective), authorized_by: d.authorized_by, reason: d.reason, node: d.node,
    paths: [...(d.paths ?? [])], brief: d.brief ?? null, brief_digest: d.brief_digest ?? null, replaces: [...(d.replaces ?? [])], ...(d.rca ? { rca: d.rca } : {}),
    ...(d.controls ? { controls: d.controls } : {}) });
}
/** The digest of a brief's bytes (bound at record time; dispatch verifies it, engine-attempts.mjs runAttempt). */
export const briefDigest = (file) => 'sha256:' + createHash('sha256').update(readFileSync(file)).digest('hex');

/** Why `p` may never be a deviation path: a pinned exclusion, a plan root, a git dir or another owner's path. Null when allowed. */
function protectedPath(S, p, node) {
  const low = p.toLowerCase();
  const same = (x) => overlap(low, x.toLowerCase()); // a case-insensitive work tree names one file two ways (ASTF-197)
  if ((S.pinned_exclusions ?? []).some(same)) return 'a pinned candidate exclusion';
  if (PLAN_ROOTS.some(r => low === r || low.startsWith(r + '/'))) return 'a plan artifact root';
  if (p.split('/').some(x => x.toLowerCase() === '.git')) return 'a git directory';
  // ASTF-196: "others" that are a node of THIS run (it writes the path) are ordered, not refused (deviationWaits)
  const inRun = Object.entries(S.nodes).some(([id, n]) => id !== node && (n.writes ?? []).some(w => under(low, [w.toLowerCase()])));
  if (!inRun && Object.values(S.nodes).some(n => (n.othersOwned ?? []).some(same))) return 'a path the approved plan names as owned by others';
  return null;
}

/** Whether every basis entry of the security REAPPROVAL latch is an out-of-plan path that `writes` now cover. */
function latchCovered(S, writes) {
  const basis = S.security?.reapproval?.basis;
  return Array.isArray(basis) && basis.length > 0 && basis.every(b => b?.kind === 'out-of-plan-path' && typeof b.path === 'string' && under(b.path, writes));
}

/** Validate the input document (shape only): -> the normalized deviation, or a refusal. */
function shape(input, statement) {
  if (!isObj(input)) return no('deviation_invalid', ['the deviation input must be a JSON object']);
  const extra = Object.keys(input).filter(k => !FIELDS.includes(k));
  if (extra.length) return no('deviation_invalid', [`unknown field(s) ${extra.join(', ')}; fields: ${FIELDS.join(', ')}`]);
  const d = { ...input, paths: input.paths ?? [], replaces: input.replaces ?? [] };
  if (!SAFE_ID.test(d.id ?? '')) return no('deviation_invalid', ['id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}']);
  if (!nonEmpty(d.reason)) return no('deviation_invalid', ['reason (the purpose and its relation to the approved objective) is required']);
  if (d.rca !== undefined && !(isObj(d.rca) && nonEmpty(d.rca.cause) && nonEmpty(d.rca.remedy) && (d.rca.verification === undefined || typeof d.rca.verification === 'string') && d.brief !== undefined))
    return no('deviation_invalid', ['rca must be { cause, remedy, verification? } (strings) on corrective work (a brief)']);
  if (typeof d.node !== 'string') return no('deviation_invalid', ['node (the node whose purpose the deviation serves) is required']);
  if (!Array.isArray(d.paths) || d.paths.some(p => !exactRel(p))) return no('deviation_invalid', ['paths must be exact repository-relative paths (no glob, no ., .. or absolute path)']);
  if (!Array.isArray(d.replaces) || d.replaces.some(x => typeof x !== 'string')) return no('deviation_invalid', ['replaces must be an array of node or repair ids']);
  if (d.brief !== undefined) {
    let file = false;
    try { file = typeof d.brief === 'string' && isAbsolute(d.brief) && statSync(d.brief).isFile(); } catch { file = false; }
    if (!file) return no('deviation_invalid', ['brief must be the absolute path of an existing brief file']);
  }
  if (d.replaces.length && d.brief === undefined) return no('deviation_invalid', ['a replacement needs the brief of the replacing approach']);
  if (d.brief !== undefined) d.brief_digest = briefDigest(d.brief);
  if (d.replaces.includes(d.node) && d.replaces.length > 1) return no('deviation_invalid', ['a deviation replaces either its node or pending or failed repairs, never both: each obligation needs its own successor']);
  // ASTF-134: `controls` [{ boundary, control, node, specs: [{ file, name }] }] adds control pairs (an addendum, add-only)
  if (d.controls !== undefined && !(Array.isArray(d.controls) && d.controls.length && d.controls.every(c => isObj(c) && Object.keys(c).every(k => ['boundary', 'control', 'node', 'specs'].includes(k)))))
    return no('deviation_invalid', ['controls must be a non-empty array of { boundary, control, node, specs: [{ file, name }] }']);
  if (!statement && !d.paths.length && d.brief === undefined && d.controls === undefined) return no('deviation_invalid', ['a deviation adds paths, corrective work (brief), controls or a combination']);
  d.paths = uniq(d.paths);
  return { ok: true, d };
}

/**
 * Record deviation `input` in `E.S` (the caller holds the lock and has loaded and observed the state). `binding`: the
 * verifyBinding judgments; `candidate`: the current candidate id (or null). -> a gate-shaped result.
 */
export function recordDeviation(E, input, { binding, candidate, fingerprints = null, statement = false }) {
  const S = E.S;
  if (!classedAuthority(S)) return no('deviation_unsupported', ['a run initialized before ASTF-133 (authority_model 1) has no recorded-deviation route: its plan and DAG stay as approved'], { judgment_point: true });
  const v = shape(input, statement); // `statement` (init only, never the CLI): a correction of how the run starts adds nothing
  if (!v.ok) return v;
  const { d } = v;
  // the binding (run, approved narrative, DAG bytes) first; a REAPPROVAL latch this deviation fully answers is not a stop
  const stops = binding.filter(j => !(j.code === 'security_reapproval' && latchCovered(S, uniq([...(S.nodes[d.node]?.writes ?? []), ...d.paths]))));
  if (stops.length) return no(stops[0].code, stops.map(j => j.reason), { judgment_point: true });
  const actor = actorClass(d.authorized_by);
  if (!actor) return no('actor_untrusted', [`authorized_by ${JSON.stringify(d.authorized_by ?? null)} is not a trusted actor class: "factory" or "owner", optionally ":<detail>"`]);
  if (normDigest(d.objective) !== S.plan_digest) return no('objective_mismatch', [`objective ${JSON.stringify(d.objective ?? null)} is not the approved objective ${S.plan_digest} of run ${S.run_id}`], { judgment_point: true });
  const prior = (S.deviations ?? []).find(x => x.id === d.id);
  if (prior) {
    if (prior.content === canonical(d)) return { ok: true, code: 'deviation_exists', judgment_point: false, reasons: [], deviation: summary(prior) };
    return no('deviation_conflict', [`deviation ${d.id} was recorded with other content; use a new id`]);
  }
  const live = (S.attempts ?? []).filter(a => LIVE.includes(a.status) || (a.leftover_process && groupIdentity(a, E.alive) === 'verified'));
  if (live.length) return no('deviation_attempts_live', [`attempt(s) ${live.map(a => a.attempt_id).join(', ')} may still write; record the deviation once nothing is live`]);
  const n = S.nodes[d.node];
  if (!n || !Object.hasOwn(S.nodes, d.node)) return no('deviation_invalid', [`node ${d.node} is not a node of this run`]);
  const coveredRemedies = S.repairs.filter(x => x.kind === 'rca' && x.state === 'failed' && x.outside?.length && S.judgments.some(j => j.node === x.id) && x.outside.every(p => d.paths.includes(p)));
  for (const p of d.paths) {
    const why = protectedPath(S, p, d.node);
    if (why) return no('deviation_path_protected', [`${p} is ${why}: never a technical deviation`], { judgment_point: true });
    // a deviation names files: a directory (existing, or the parent of another node's writes) would widen a whole subtree
    let dir = false;
    try { dir = statSync(join(E.ctx.repoRoot, p)).isDirectory(); } catch { dir = false; }
    if (dir || Object.values(S.nodes).some(x => (x.writes ?? []).some(w => w.startsWith(p + '/'))))
      return no('deviation_invalid', [`${p} is a directory${dir ? '' : ' holding another node\'s write paths'}: a deviation names exact files`]);
    // ASTF-196 (BRD 7.2): a path another node writes is a SCHEDULING constraint (deviationWaits), never a refusal; only a second spelling
    // of a declared path is refused: ownership is judged on the exact bytes of the name
    const spelled = Object.values(S.nodes).flatMap(x => x.writes ?? []).find(w => w !== p && w.toLowerCase() === p.toLowerCase());
    if (spelled) return no('deviation_invalid', [`${p} is spelled ${spelled} in the run's write sets: name it as declared`]);
    // N5: never re-claims its own node's deviation paths or contains any deviation's; ASTF-156: corrective work (a brief) naming a path
    // its node already writes claims nothing, it SCOPES the work to exact paths (a later correction may name the file an earlier one changed)
    // A later RCA remedy can stray onto a previously granted file. Record its own judgment and review
    // obligation without widening ownership or allowing an ordinary duplicate grant.
    const corrective = d.brief !== undefined || coveredRemedies.some(r => r.outside.includes(p));
    const taken = !(corrective && owns(S, p, n.writes, null, d.node)) && (S.deviations ?? []).find(x => x.paths.some(q => (q === p && x.node === d.node) || q.startsWith(p + '/')));
    if (taken) return no('deviation_invalid', [`${p} equals or contains a path of deviation ${taken.id}: a deviation names new exact files`]);
  }
  // ASTF-134: controls are judged by THE add-only addendum rules (securityEvents), on the state this deviation would leave
  if (d.controls !== undefined) {
    if (!securityOn(S)) return no('deviation_invalid', ['controls need a security policy 2 run']);
    const T = structuredClone(S);
    T.nodes[d.node].writes = uniq([...T.nodes[d.node].writes, ...d.paths]);
    (T.deviations ??= []).push({ id: d.id, authorized_by: d.authorized_by, reason: d.reason, controls: d.controls });
    const ev = securityEvents(T), mine = (x) => x.addendum_id === d.id;
    const c = ev.conflicts.find(mine) ?? ev.outside.find(mine);
    if (c) return no(ev.conflicts.includes(c) ? 'addendum_conflict' : 'addendum_outside_contract', [c.reason], { judgment_point: false });
    // bound to the candidate the reassessment owed them on, and only pairs it owed: a changed tree is reassessed first
    const p = S.security?.pending, keys = d.controls.map(x => `${x.boundary}:${x.control}`);
    if (!(p?.kind === 'add_controls' && p.candidate_id === candidate && keys.every(k => p.delta_pairs.includes(k))))
      return no('addendum_not_owed', [`controls ${keys.join(', ')} are not owed by a reassessment of the current candidate ${candidate} (${p?.kind === 'add_controls' ? `owed on ${p.candidate_id}: ${p.delta_pairs.join(', ')}` : 'none owed'}): run gate reassess first`], { judgment_point: false });
  }
  const replacesNode = d.replaces.includes(d.node);
  const repairs = d.replaces.filter(x => x !== d.node).map(id => ({ id, r: S.repairs.find(r => r.id === id) }));
  const bad = repairs.filter(({ r }) => !r || !['pending', 'failed'].includes(r.state));
  if (bad.length) return no('deviation_invalid', [`replaces names ${bad.map(b => b.id).join(', ')}: only this deviation's node or a pending or failed repair can be replaced`]);
  if (replacesNode && S.freeze) return no('deviation_replace_after_freeze', [`node ${d.node} cannot be re-run after the review freeze: record corrective work (a brief without replaces) instead, which the existing repair path rebinds`]);
  if (replacesNode && !['done', 'failed', 'stale', 'pending'].includes(n.state)) return no('deviation_invalid', [`node ${d.node} is ${n.state}`]);

  // ---- apply (one commit by the caller) ----
  // A control diagnosis starts from a completed correction's candidate: the pending implementation follows it only when
  // the whole delta verifies. Judged before this deviation joins the chain; later work could no longer show it.
  for (const x of (actor === 'factory' && candidate ? S.deviations ?? [] : []).filter(x => x.controls?.length && d.id.startsWith(`sec-red-${x.seq}-`))) {
    const r = S.repairs.find(r => r.id === x.work && r.state === 'pending');
    if (r?.old_candidate && r.old_candidate !== candidate && retainedControlInputs(S, r, candidate, E.ctx.repoRoot)) r.old_candidate = candidate;
  }
  const retained = [];
  const takeJudgments = (id) => {
    for (const j of S.judgments.filter(x => x.node === id)) retained.push({ judgment: j });
    S.judgments = S.judgments.filter(x => x.node !== id);
  };
  // the paths the node's write set does not already OWN (the engine's ownership rule: a directory covers its files, a deviation-added
  // path only itself), decided before the set grows; only they widen it (ASTF-156: a covered path adds nothing and resets nothing)
  const added = d.paths.filter(p => !owns(S, p, n.writes, null, d.node));
  n.writes = uniq([...n.writes, ...added]);
  if (replacesNode) {
    retained.push({ node: d.node, state: n.state, reason: n.reason ?? null, fps: n.fps ?? null, promptFile: n.promptFile, attempts: n.attempts ?? 0,
      ...(n.deviation_request ? { deviation_request: n.deviation_request } : {}) });
    Object.assign(n, { state: 'pending', reason: null, fps: null, promptFile: d.brief, brief_digest: d.brief_digest });
    delete n.deviation_request;
    takeJudgments(d.node);
    restoreCheckFailed(S, d.node);
  } else if (n.state === 'failed' && added.length) { // reactive: the node failed for want of these paths (ASTF-156: paths it already wrote add nothing: no reset)
    retained.push({ node: d.node, state: 'failed', reason: n.reason ?? null, ...(n.deviation_request ? { deviation_request: n.deviation_request } : {}) });
    Object.assign(n, { state: 'pending', reason: null });
    delete n.deviation_request;
    takeJudgments(d.node);
    restoreCheckFailed(S, d.node);
  } else if (d.brief !== undefined && n.state === 'failed' && n.unit_check_failed) { // ASTF-203: corrective work for a node failed only by its
    // unit's check: the unit's nodes return to done unchanged (nothing re-runs) and the failed evidence stays bound; the work changes the
    // bound code, which the drive then re-checks (unchanged work is never re-checked: engine-units.mjs checkReady)
    retained.push({ node: d.node, state: 'failed', reason: n.reason ?? null, unit_check_failed: true });
    restoreCheckFailed(S, d.node);
    Object.assign(n, { state: 'done', reason: null });
    takeJudgments(d.node);
  }
  for (const { id, r } of repairs) {
    retained.push({ repair: id, state: r.state, reason: r.reason ?? null });
    Object.assign(r, { state: 'replaced', reason: `replaced by deviation ${d.id}` });
    takeJudgments(id);
  }
  // ASTF-216 (E2): a failed RCA remedy's out-of-scope judgment whose stray paths THIS deviation grants is taken, as a covered latch is (retained)
  // (its edits are then all authorized: no drift, as for a remedy that wrote only inside its paths, engine-attempts.mjs record). Only a remedy
  // that still holds its judgment: a later, unrelated deviation never clears it again or rebinds drift on its behalf
  for (const r of coveredRemedies) {
    takeJudgments(r.id);
    if (fingerprints) for (const [id, x] of Object.entries(S.nodes)) {
      if (!x.fps) continue;
      const now = fingerprints(Object.keys(x.fps)), drifted = Object.keys(x.fps).filter(p => x.fps[p] !== now[p]);
      if (drifted.length && drifted.every(p => (r.changed ?? []).includes(p))) { retained.push({ node: id, fps: x.fps, rebound: drifted }); x.fps = now; }
    }
  }
  if (S.security?.reapproval && latchCovered(S, n.writes)) {
    retained.push({ reapproval: S.security.reapproval });
    delete S.security.reapproval;
  }
  let work = null;
  if (d.brief !== undefined && !replacesNode) {
    const writes = uniq([...d.paths, ...repairs.flatMap(({ r }) => r.writes ?? [])]);
    work = `deviation-${d.id}`;
    const ws = writes.length ? writes : [...n.writes];
    // a replaced repair's successor keeps what it owed: its review execution and finding ids (the fresh original review covers them)
    const carries = repairs.map(({ id, r }) => ({ repair: id, review_execution: r.review_execution ?? null, findings: carriedFindings(S, r) }));
    S.repairs.push({ id: work, kind: 'deviation', deviation: d.id, writes: ws, promptFile: d.brief, brief_digest: d.brief_digest, state: 'pending',
      ...(carries.length ? { carries } : {}), ...(S.freeze ? { old_candidate: candidate } : {}) });
    // after the freeze, a done node whose drift lies wholly inside the work's write set (a failed repair's leftover writes, say)
    // is the tree the work starts from: its fingerprints are rebound (the originals retained), as completeRepair does after it
    if (S.freeze && fingerprints) for (const [id, x] of Object.entries(S.nodes)) {
      if (x.state !== 'done' || !x.fps) continue;
      const now = fingerprints(Object.keys(x.fps)), drifted = Object.keys(x.fps).filter(p => x.fps[p] !== now[p]);
      if (drifted.length && drifted.every(p => under(p, ws))) { retained.push({ node: id, fps: x.fps, rebound: drifted }); x.fps = now; }
    }
  }
  note(S, 'DEVIATION_RECORDED', { id: d.id, node: d.node, paths: d.paths, actor, ...(work ? { work } : {}),
    ...(d.replaces.length ? { replaces: d.replaces } : {}), candidate_id: candidate });
  const rec = { id: d.id, seq: S.seq, objective: S.plan_digest, authorized_by: d.authorized_by, actor, reason: d.reason, node: d.node,
    paths: d.paths, added, ...(d.brief !== undefined ? { brief: d.brief, brief_digest: d.brief_digest } : {}), ...(d.rca ? { rca: { cause: d.rca.cause, remedy: d.rca.remedy, ...(d.rca.verification !== undefined ? { verification: d.rca.verification } : {}) } } : {}),
    // the candidate a fresh original review of this deviation must name: now (paths only), else its work's output (completeRepair)
    replaces: d.replaces, ...(d.controls ? { controls: structuredClone(d.controls) } : {}), work, retained, candidate_id: candidate, bound: work ? null : { candidate, seq: S.seq }, frozen_candidate: S.freeze?.candidate ?? null, content: canonical(d),
    recorded_at: new Date().toISOString() };
  (S.deviations ??= []).push(rec);
  return { ok: true, code: 'deviation_recorded', judgment_point: false, reasons: [], deviation: summary(rec) };
}

/** The reported shape of one deviation (status, scope record, PR body). */
export const summary = (r) => ({ id: r.id, seq: r.seq, actor: r.actor, authorized_by: r.authorized_by, reason: r.reason, node: r.node, paths: r.paths,
  replaces: r.replaces, work: r.work, candidate_id: r.candidate_id, frozen_candidate: r.frozen_candidate });

/** Every path deviations added to the run's write sets (status; the supervisor's reservation reads it). */
export const deviationPaths = (S) => uniq((S.deviations ?? []).flatMap(d => d.paths)).sort();

/** The deviation ids the last accepted original review covered. */
const reviewedIds = (S) => new Set((S.review_chain ?? []).filter(r => r.kind === 'original').at(-1)?.deviations_reviewed ?? []);

/** The finding ids a replaced repair owed: its final review's, its unit's chain (unit-review), or what a replaced deviation carried. */
export function carriedFindings(S, r) {
  if (r.kind === 'deviation') return (r.carries ?? []).flatMap(c => c.findings);
  const chain = r.kind === 'unit-review' ? (S.unit_reviews?.[r.unit]?.chain ?? []) : (S.review_chain ?? []);
  return [...(chain.find(x => x.kind === 'original' && x.review_execution === r.review_execution)?.fix_findings ?? [])];
}

/** The deviations no accepted original review has covered yet. */
export const openDeviations = (S) => { const seen = reviewedIds(S); return (S?.deviations ?? []).filter(d => !seen.has(d.id)); };

/**
 * THE readiness check of a run with deviations (ship-ready, a confirmation, engine-accepted next, publish-ops pre-push and pre-PR):
 * null, or { code, reason } while corrective work a deviation owes is not done or a deviation is not covered by an accepted
 * original review. A historical SHIP_READY record is never rewritten; delivery simply needs a current one.
 */
export function deviationReadiness(S) {
  // N1: an original whose deviation row FAILed stays the decision until a later original PASSes on changed work (never a repair past it)
  const standing = standingObjectiveFail(S);
  if (standing) return { code: 'deviation_outside_objective', reason: `review ${standing.review_execution} judged deviation(s) ${standing.deviation_failed.join(', ')} outside the approved objective: the owner decides (BRD 7.3); only an original the owner's RETRY opens, passing on changed work, clears it` };
  const owed = (S?.repairs ?? []).filter(r => r.kind === 'deviation' && !['done', 'replaced'].includes(r.state));
  if (owed.length) return { code: 'deviation_work_owed', reason: `corrective work ${owed.map(r => `${r.id} (${r.state})`).join(', ')} is not done: drive it, or record a deviation that replaces a failed one` };
  const open = openDeviations(S);
  if (open.length) return { code: 'deviation_unreviewed', reason: `deviation(s) ${open.map(d => d.id).join(', ')} are not covered by an accepted original review: a fresh original review of the combined candidate is required (the deviation authorizes it, no RETRY)` };
  return null;
}

/**
 * The review binding of a run with deviations (null otherwise): an original review must carry one purpose-vs-objective row per
 * deviation (`deviation_rows`: [{ id, outcome: PASS|FAIL, evidence }], shape only here: a FAIL row makes the original a
 * recorded FAIL, applyDeviationRows in the review gate); a confirmation and ship-ready refuse while deviationReadiness does.
 */
export function deviationGateRefusal(S, kind, input, rows) {
  const ids = (S.deviations ?? []).map(d => d.id);
  if (!ids.length) return null;
  if (kind === 'review' && input?.kind === 'original') {
    const shape = '[{ id, outcome: "PASS" | "FAIL", evidence }]';
    if (!Array.isArray(rows) || rows.some(r => !isObj(r) || !OUTCOMES.includes(r.outcome) || !nonEmpty(r.evidence) || typeof r.id !== 'string'))
      return no('deviation_review_missing', [`the original review must carry deviation_rows ${shape}: one purpose-vs-objective row per recorded deviation (${ids.join(', ')})`]);
    const got = rows.map(r => r.id);
    const missing = ids.filter(id => !got.includes(id)), unknown = got.filter(id => !ids.includes(id)), dup = got.filter((id, i) => got.indexOf(id) !== i);
    if (missing.length || unknown.length || dup.length) return no('deviation_review_missing', [`deviation_rows ${shape} must name each recorded deviation exactly once: missing ${missing.join(', ') || 'none'}, unknown ${unknown.join(', ') || 'none'}, repeated ${dup.join(', ') || 'none'}`]);
    const partial = rows.filter(r => r.outcome === 'PASS' && omits(r)); // ASTF-164
    if (partial.length) return no('incomplete_contract', [`deviation row(s) ${partial.map(r => r.id).join(', ')} PASS with a non-empty omitted[]: what was left out is not verified`]);
    return null;
  }
  if ((kind === 'review' && input?.kind === 'confirmation') || kind === 'ship-ready') {
    const r = deviationReadiness(S);
    if (r) return no(r.code, [r.reason], { judgment_point: r.code === 'deviation_unreviewed' });
  }
  return null;
}

/**
 * THE authorization check of the fresh original a post-review deviation opens (BRD 12.7), shared by the review gate
 * (deviationReview) and engine-accepted next (deviationReviewDue): nothing owed, no outstanding RCA (BRD 12.8-12.10), the
 * reviewed candidate is the one the open deviations are bound to (unrelated drift is refused), and that candidate never
 * FAILed review (never routine re-sampling, BRD 17.10). -> { ok, rx, deviations } or a refusal.
 */
export function deviationAuthorization(S, candidate) {
  const open = openDeviations(S);
  const standing = standingObjectiveFail(S); // N6: never a factory route past a standing outside-objective judgment
  if (standing) return no('deviation_outside_objective', [`review ${standing.review_execution} judged deviation(s) ${standing.deviation_failed.join(', ')} outside the approved objective: only the owner's RETRY opens the next original`], { judgment_point: true });
  const owed = (S.repairs ?? []).filter(r => ['pending', 'running', 'failed'].includes(r.state));
  if (owed.length) return no('repair_owed', [`repair(s) ${owed.map(r => `${r.id} (${r.state})`).join(', ')} are owed before the fresh original review of deviation(s) ${open.map(d => d.id).join(', ')}`]);
  const rca = rcaCandidates(S).due; // ASTF-215: the third occurrence, and a finding whose RCA remedy a review rejected
  if (rca.length) return no('rca_required', [`finding ${rca.map(k => k.key).join(', ')} failed review ${rca[0].since_rca} times: the RCA (a succession generation) comes first; a deviation never opens a review past it`]);
  const bound = open.filter(d => d.bound).sort((a, b) => a.bound.seq - b.bound.seq).at(-1)?.bound?.candidate ?? null;
  if (!bound || candidate !== bound) return no('deviation_candidate_mismatch', [`the work tree is ${candidate}, the deviations ${open.map(d => d.id).join(', ')} are bound to ${bound ?? '(no completed candidate)'}: a change after the deviation is recorded by a deviation of its own`]);
  if ((S.review_chain ?? []).some(r => ['original', 'confirmation'].includes(r.kind) && r.outcome === 'FAIL' && r.candidate_id === candidate))
    return no('retry_unauthorized', [`candidate ${candidate} already FAILed review: the deviation's work must change it first`]);
  return { ok: true, rx: `rx-dev-${open.at(-1).id}`, deviations: open.map(d => d.id) };
}

/**
 * The review gate's route (engine-gates.mjs reviewGate): a deviation recorded after the last accepted original authorizes ONE fresh
 * original, named `rx-dev-<last open deviation id>`, as a review-opening succession generation does: no RETRY is written or
 * synthesized. null when it does not apply (another execution id falls to the RETRY route), else { ok: true } or a refusal.
 */
export function deviationReview(S, input, candidate) {
  if (!classedAuthority(S) || input?.kind !== 'original' || !(S.review_chain ?? []).some(r => r.kind === 'original') || !openDeviations(S).length) return null;
  const a = deviationAuthorization(S, candidate);
  if (a.ok && input.review_execution !== a.rx) return null;
  return a;
}

/** engine-accepted next: the fresh original due on `candidate` once every node is finished, as { rx } or a refusal; null when none applies. */
export function deviationReviewDue(S, candidate) {
  if (!classedAuthority(S) || !(S?.review_chain ?? []).some(r => r.kind === 'original') || !openDeviations(S).length) return null;
  if (Object.values(S.nodes ?? {}).some(n => !['done', 'cancelled'].includes(n.state))) return null;
  return deviationAuthorization(S, candidate);
}

/**
 * Inside the review gate (engine-gates.mjs reviewGate), right after the artifacts are validated and before a repair brief is required
 * or any repair is enqueued: the original's record keeps the deviations it covered and the primary reviewer's rows. A FAIL row makes
 * it a FAILed original with no repair (BRD 7.3): `v.repair` is dropped and the fix findings are kept apart, in this one place.
 * -> null, or the refusal the gate returns after recording that original.
 */
export function applyDeviationRows(S, input, rows, v) {
  if (!(S.deviations ?? []).length || input?.kind !== 'original' || !v?.record) return null;
  const rec = v.record;
  rec.deviations_reviewed = S.deviations.map(d => d.id);
  rec.deviation_rows = (rows ?? []).map(r => ({ id: r.id, outcome: r.outcome, evidence: r.evidence }));
  const failed = rec.deviation_rows.filter(r => r.outcome === 'FAIL');
  if (!failed.length) return null;
  rec.outcome = 'FAIL';
  rec.deviation_failed = failed.map(r => r.id);
  if ((rec.fix_findings ?? []).length) { rec.deviation_fix_findings = rec.fix_findings; rec.fix_findings = []; }
  v.repair = null;
  return no('deviation_outside_objective', failed.map(r => `deviation ${r.id}: ${r.evidence}`), { judgment_point: true });
}

/**
 * N6 (BRD 7.3): the standing outside-objective judgment: the last original whose deviation row FAILed, until an original opened
 * by an OWNER RETRY passes on changed bytes (another candidate). Null when none stands. Neither a factory RETRY nor a deviation
 * opens that original (deviationAuthorization, engine-gates.mjs reviewGate), so only the owner's decision clears it.
 */
export function standingObjectiveFail(S) {
  const chain = S?.review_chain ?? [], i = chain.findLastIndex(r => r.kind === 'original' && (r.deviation_failed ?? []).length);
  if (i < 0) return null;
  const failed = chain[i];
  const cleared = chain.slice(i + 1).some((r, k, later) => r.kind === 'original' && r.outcome === 'PASS' && r.candidate_id !== failed.candidate_id
    && later.slice(0, k).some(x => x.kind === 'retry' && x.review_execution === r.review_execution && actorClass(x.authorized_by) === 'owner'));
  return cleared ? null : failed;
}

/** Codex-3: whether a latched gate refusal of a deviation prerequisite still holds now (a refusal whose cause is gone latches nothing). */
export function deviationLatchHolds(S, code, candidate) {
  switch (code) {
    case 'deviation_outside_objective': return Boolean(standingObjectiveFail(S));
    case 'deviation_unreviewed': return openDeviations(S).length > 0;
    case 'deviation_work_owed': return deviationReadiness(S)?.code === 'deviation_work_owed';
    case 'deviation_candidate_mismatch': return deviationAuthorization(S, candidate).code === 'deviation_candidate_mismatch';
    default: return true;
  }
}

/** Every deviation-added path: owned EXACTLY (never as a subtree) at the runtime ownership check and in the scope record (Codex-5). */
export const exactPaths = (S) => new Set((S?.deviations ?? []).flatMap(d => d.added ?? []));
/**
 * The entries of `node`'s write set that are exact files: the ones its own deviations added. ASTF-196: another node's declared write
 * keeps its meaning (a directory stays a directory) when a deviation also names it. Without a node: every added path no node declared.
 */
export function exactFor(S, node = null) {
  const addedBy = (id) => new Set((S?.deviations ?? []).filter(d => (d.node ?? id) === id).flatMap(d => d.added ?? [])); // a grant naming no node stays exact for all
  if (node && S?.nodes?.[node]) return addedBy(node);
  const declared = new Set(Object.entries(S?.nodes ?? {}).flatMap(([id, n]) => { const mine = addedBy(id); return (n.writes ?? []).filter(w => !mine.has(w)); }));
  return new Set([...exactPaths(S)].filter(p => !declared.has(p)));
}
/**
 * Whether `p` lies in write set `allowed`: under an entry, except that a deviation-added path is owned exactly, never as a subtree (Codex-5).
 * `work`: the id of a deviation's corrective work item; ASTF-156: the paths that deviation NAMED are exact for it too, whether or not they
 * widened the node's set (a named file covered by the node's directory never becomes a directory the work may write under).
 */
export function owns(S, p, allowed, work = null, node = null) {
  const exact = node ? exactFor(S, node) : exactPaths(S); // a repair keeps every grant exact, an inherited one included
  const named = new Set();
  const chain = new Set(work ? [work] : []); // a replacement keeps the exact names of the work it replaced (a Set grows while walked)
  for (const id of chain) {
    const d = (S?.deviations ?? []).find(x => x.work === id);
    for (const p of d?.paths ?? []) named.add(p);
    for (const x of d?.replaces ?? []) chain.add(x);
  }
  return allowed.some(w => (exact.has(w) || named.has(w) ? p === w : under(p, [w])));
}

const clash = (a, b) => overlap(a.toLowerCase(), b.toLowerCase());

/**
 * Whether `m` cannot finish before `id` does: it needs `id`, by deps or an added wait. A DEPENDENCY on a node of another unit needs
 * that whole unit (a unit is verified, and its dependents released, only when all its nodes are done); a wait needs only its node.
 */
function orderedAfter(S, m, id, waits) {
  const seen = new Set(), todo = [m];
  while (todo.length) {
    const at = todo.pop(), own = S.nodes[at]?.unit;
    const needed = (S.nodes[at]?.deps ?? []).flatMap(x => {
      const u = S.nodes[x]?.unit;
      return u && u !== own ? Object.keys(S.nodes).filter(k => S.nodes[k].unit === u) : [x];
    });
    for (const x of [...needed, ...(waits.get(at) ?? [])]) {
      if (x === id) return true;
      if (!seen.has(x)) { seen.add(x); todo.push(x); }
    }
  }
  return false;
}

/**
 * ASTF-196 (BRD 7.2, 21.5): the order recorded deviations add to the DAG's, derived from engine state alone: node -> the nodes it
 * waits for. A node given a path that another node writes (the same file, or inside its directory) starts only after that node.
 * A node already ordered after it (by deps, its unit or an earlier wait) cannot be waited for: it runs later anyway.
 */
export function deviationWaits(S) {
  const waits = new Map();
  for (const d of S?.deviations ?? []) for (const p of d.added ?? []) {
    for (const [m, x] of Object.entries(S.nodes)) {
      if (m === d.node || x.state === 'cancelled' || !(x.writes ?? []).some(w => clash(w, p)) || orderedAfter(S, m, d.node, waits)) continue;
      waits.set(d.node, new Set([...(waits.get(d.node) ?? []), m]));
    }
  }
  return waits;
}

/** Whether `node` may write now: every node a deviation ordered it after is done (or cancelled). */
export const deviationReady = (S, node, waits = deviationWaits(S)) => [...(waits.get(node) ?? [])].every(m => ['done', 'cancelled'].includes(S.nodes[m].state));

/**
 * Corrective work of deviation `id` writes after every other node that writes a shared path it names is done: unlike its node, it
 * does not run again after them, so one ordered later would overwrite it.
 */
export function workBlockers(S, id) {
  const d = S.deviations.find(x => x.id === id), added = [...exactPaths(S)];
  const writes = (S.repairs ?? []).find(r => r.kind === 'deviation' && r.deviation === id)?.writes ?? d.paths; // a replacement inherits paths
  const shared = writes.filter(p => added.some(q => clash(p, q)));
  return Object.entries(S.nodes).filter(([m, n]) => m !== d.node && !['done', 'cancelled'].includes(n.state) && (n.writes ?? []).some(w => shared.some(p => clash(w, p)))).map(([m]) => m);
}

/** The paths a deviation shares that `writes` may change. */
const sharedOf = (S, paths) => { const added = [...exactPaths(S)]; return paths.filter(p => added.some(q => clash(p, q))); };

/**
 * After node `id` changed `changed`: a shared path among them is an authorized write, so it is no drift of the done nodes that write
 * it and ran before `id`. One ordered after `id` is `later`: it must write again; a node that only reads it goes stale as ever.
 * -> the [node, fingerprint keys, later] entries.
 */
export function sharedRebinds(S, id, changed) {
  const shared = sharedOf(S, changed), waits = deviationWaits(S), out = [];
  for (const [m, x] of Object.entries(S.nodes)) {
    if (m === id || x.state !== 'done' || !x.fps) continue;
    const keys = Object.keys(x.fps).filter(k => shared.some(p => clash(k, p) && (x.writes ?? []).some(w => clash(w, p))));
    if (keys.length) out.push([m, keys, orderedAfter(S, m, id, waits)]);
  }
  return out;
}

/**
 * The shared paths node attempts still in flight may write: a change there is theirs until they settle (sharedRebinds), so it makes
 * no other node stale in a command that runs meanwhile (a `resume` beside a live worker).
 */
export const inFlightShared = (S) => (S.attempts ?? []).filter(a => LIVE.includes(a.status)).flatMap(a => {
  const added = [...exactPaths(S)];
  return added.filter(q => (a.allowed ?? []).some(w => clash(w, q)));
});

/**
 * The supervisor's read: the first failed node of a classed run whose builder recorded what it needs outside its write set
 * (an ownership violation or a needs_outside_ownership report): { node, paths, cause }, or null.
 */
export function deviationRequest(S) {
  return deviationRequests(S)[0] ?? null;
}

/** Every such request (status reports them, so a supervised ticket stopped only by them reads as resumable, wave.mjs). */
export function deviationRequests(S) {
  if (!classedAuthority(S)) return [];
  const out = [];
  for (const [id, n] of Object.entries(S?.nodes ?? {})) {
    const q = n?.deviation_request;
    if (n?.state === 'failed' && isObj(q) && Array.isArray(q.paths) && q.paths.length && q.paths.every(exactRel)) out.push({ node: id, paths: [...q.paths], cause: q.cause, ...(q.owned ? { owned: true } : {}) });
  }
  // ASTF-216 (E2, BRD 7.1, 7.2): a failed repair that requested or wrote paths outside its write set is replaced by a deviation carrying its obligation and
  // brief with those paths; a security REAPPROVAL latch whose whole basis is out-of-plan paths is answered by a deviation adding them
  // (recordDeviation clears only a latch the node's writes then cover; reassess runs again on the new contract, never waived)
  const nodeOf = (paths) => Object.keys(S.nodes).find(id => (S.nodes[id].writes ?? []).some(w => paths.some(p => under(p, [w]) || posix.dirname(p) === posix.dirname(w)))) ?? Object.keys(S.nodes)[0];
  for (const r of S.repairs ?? []) {
    const q = r?.deviation_request;
    if (r?.state === 'failed' && r.kind !== 'rca' && isObj(q) && q.paths?.length && q.paths.every(exactRel) && typeof r.promptFile === 'string') {
      // A replacement keeps the recorded owner even if other nodes write in the same directory.
      const node = S.deviations?.find(d => d.work === r.id)?.node ?? nodeOf(r.writes ?? q.paths);
      out.push({ node, paths: [...q.paths], cause: q.cause, replaces: r.id, brief: r.promptFile });
    }
    // an RCA remedy's stray writes: a paths-only request (the remedy itself is superseded by the next RCA, engine-rca.mjs, once they are covered)
    else if (r?.state === 'failed' && r.kind === 'rca' && r.outside?.length && r.outside.every(exactRel) && S.judgments.some(j => j.node === r.id)) out.push({ node: nodeOf(r.outside), paths: [...r.outside], cause: 'repair_outside_findings', remedy: r.id });
  }
  const basis = S.security?.reapproval?.basis;
  if (Array.isArray(basis) && basis.length && basis.every(b => b?.kind === 'out-of-plan-path' && exactRel(b.path))) out.push({ node: nodeOf(basis.map(b => b.path)), paths: uniq(basis.map(b => b.path)), cause: 'out_of_plan_path' });
  return out;
}

/** The paths of a worker's needs_outside_ownership report entries that name an exact path (free text is not a path). */
export const neededPaths = (items) => uniq((items ?? []).map(x => (typeof x === 'string' ? x.trim() : '')).filter(x => !/\s/.test(x)).map(x => posix.normalize(x)).filter(exactRel));

/** A failed corrective work item: its own judgment (a RETRY never continues it; a deviation replacing it does). */
export const deviationWorkFailed = (r) => judgment('deviation_work_failed', r.id, `${r.reason ?? 'terminal failure'}; record a deviation that replaces ${r.id}`);

