/**
 * Gate decisions recorded by `run-engine.mjs gate red|review|ship-ready|unit-review` under the engine lock
 * (unit-review: engine-unit-review.mjs).
 * The engine derives everything that binds: the candidate (pinned exclusions), the RED runner,
 * its format and resources (from the bound DAG), the frozen candidate and retry authorization (a
 * RUN-STATE RETRY event), the builder roster, the repair it enqueues, and the local proof (it runs
 * the DAG's testCommands itself). Inputs only select. `E` is run-engine.mjs's command context.
 */
import { adversarialOn, examRefusal, probeDefects, confirmProbes, examShipRefusal, examSummary } from './engine-adversarial.mjs';
import { challengeStands } from './engine-challenge.mjs';
import { qualityRowsOn, qualityRowsRefusal } from './engine-quality.mjs'; // ASTF-167
import { existsSync, statSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { gateRed, gateReview, gateShipReady, specResults, redOwed, uncompared, uncomparedNodes, reviewRecordsOf, answeredGenerations, rcaCandidates } from './gate.mjs';
import * as io from './engine-io.mjs';
import { retire, retireRunner, leaderStart, LIVE } from './engine-quiesce.mjs';
import { armAttempt } from './lib/deadline.mjs';
import { retryEvent, securityEvents, classedAuthority, actorClass } from './engine-authority.mjs';
import { deviationReview, applyDeviationRows, standingObjectiveFail, openDeviations } from './engine-deviation.mjs'; // ASTF-133
import { claimsOn, surfaceClaims, declaredInputs, droppedKey, recordPending, securityRowsRefusal as declRowsRefusal, applySecurityRows, omissionRefusal, unjudgedRefusal, checkMissingRefusal, checkUnprovenRefusal, checkSpecs, checkResults, unverifiedChecks } from './engine-security-decl.mjs'; // ASTF-134
import { planArtifactPath, note, judgment, pinnedSpecs, redRunner, boundRiskEvidence, estimateMs, overlap, securityOn, pairKey, auditOn, flatEntry, baseRef } from './engine-dag.mjs';
import { pinnedBaseRefusal, baseCandidate, baseCommit as baseCommit_, onBase } from './engine-base-read.mjs';
import { redChanges, invalidateRed, invalidCause } from './engine-attempts.mjs';
import { checkedIdentity, identityStage } from './engine-identity.mjs';
import { repoIdentityOn } from './engine-dag.mjs';
import { securityOutcomes } from './engine-security-outcomes.mjs'; // ASTF-164
import { storedCatalog } from './engine-runtime.mjs';
import { runnerDeps, unverified, awaitingRepair, truncation } from './engine-units.mjs';
import { rcaGate, openRemedy } from './engine-rca.mjs'; // ASTF-137
import { nextRepairId, unitReviewGate, reviewsMissing, unitExecution, unitReviewOn } from './engine-unit-review.mjs';
import { shipStage, retainedStagePolicy, requiredArtifacts, availabilityRefusal } from './stage-obligations.mjs';
import { earlyChecksOn } from './engine-dag.mjs';
import { mergeBase, proveGate, proveRefusal, staleProofRefusal, unbindStaleProof, proveMoved, earlyExe, proofInputs, sameBinding, proofExtras, entryTimeout, proofEnv, proofHoldRefusal, recordProofFailure, recordResult, consumeRerun } from './engine-prove.mjs'; // S5, B02, B59
import { candidateReader, successionOn, parserOf, prepareRedTree, removeRedTree, forgetRedTree, redRunEnv, generationReview, successionShipRefusal, recordReviewed, recordRenewal } from './engine-succession.mjs'; // PR-4b
import { spawnSpec } from './carrier.mjs';
import { reclassify, obligations as classObligations } from './engine-classification.mjs'; // ASTF-138/139

export const gateNo = (code, reasons, extra = {}) => ({ ok: false, code, judgment_point: false, reasons, ...extra });
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

/**
 * Opt-in units: a review or ship-ready decision waits until every unit's checks pass on the current
 * binding and, with config.unitReview, until every unit has a current PASS unit review (recomputed). ASTF-133 (BRD 17.10,
 * 7.1): `repair` (an original FAIL review after the freeze, which never authorizes ship) does not wait for the units
 * awaitingRepair names: its finding-bound repair changes the bound work and the drive re-checks it. PASS, confirmation and
 * ship-ready always wait for every unit.
 */
function unitsRefusal(E, { repair = false } = {}) {
  const except = repair ? awaitingRepair(E) : new Set();
  const open = unverified(E, except);
  if (open.length) return gateNo('units_unverified', [`unit check evidence is not verified: ${open.join(', ')} (drive runs the checks)`]);
  const missing = reviewsMissing(E.S, E.ctx.repoRoot, except);
  return missing.length ? gateNo('unit_reviews_missing', [`every unit needs a current PASS unit review (gate unit-review): ${missing.join(', ')}`]) : null;
}

/**
 * The final review on top of unit reviews (AIS-HARNESS-3 Wave 3; only with config.unitReview, after
 * unitsRefusal, so every unit is verified with a current PASS): an original must cover every
 * acceptance id mapped on a node with a primary acceptance_criteria row (its `id` when that is an
 * acceptance id, else its `criterion`: one row covers one id), and
 * every review step must name in `units_consumed` each unit exactly once with its current evidence
 * id. Stricter only: it refuses, it never accepts what gateReview would refuse.
 */
function finalReviewRefusal(S, input) {
  if (input.kind === 'original') {
    const rows = Array.isArray(input.primary?.acceptance_criteria) ? input.primary.acceptance_criteria : [];
    // One row covers one id: its `id` when that is an acceptance id, else its `criterion` (never both).
    const ids = new Set(S.config.acceptanceIds ?? []);
    const covered = new Set(rows.map(r => (ids.has(r?.id) ? r.id : r?.criterion)).filter(nonEmpty));
    const missing = [...new Set(Object.values(S.nodes).flatMap(n => n.acceptance ?? []))].sort().filter(id => !covered.has(id));
    if (missing.length) return gateNo('acceptance_uncovered', [`the final review's acceptance_criteria must cover every mapped acceptance id `
      + `(a row whose id, or else criterion, is the id; one row covers one id): missing ${missing.join(', ')}`]);
  }
  return consumedRefusal(S, input.units_consumed, 'the final review');
}

/** ASTF-137: the latest RCA generation has not had its review accepted yet (a base or correction generation recorded in between does not close it). */
// ASTF-156: and a deviation carrying an RCA (a CI correction of a recurring failure) owes it too, until an accepted original covers it
const rcaReviewOwed = (S) => openDeviations(S).some(d => d.rca) || rcaGenOwed(S);
// ASTF-215: only a POSITIVE verdict closes it (a review that rejected the remedy leaves the RCA owed: rca_required)
const positive = (r) => r?.rca_verdict?.remedy_carried_out === true && r.rca_verdict.approach_changed === true;
const rcaGenOwed = (S) => { const gens = S.succession?.generations ?? [], g = gens.filter(x => x.rca).at(-1), chain = S.review_chain ?? [];
  return Boolean(g) && !gens.some(x => x.g >= g.g && x.renewed?.review && chain.some(r => r.kind === 'original' && r.review_execution === x.renewed.review && !(r.rca_verdict && !positive(r))))
  // (a RETRY or another route may have run that first review: an accepted original that recorded a positive verdict closes it too)
  && !chain.some(r => r.kind === 'original' && positive(r) && (r.generation ?? 0) >= g.g); };

/** `units_consumed_stale` unless `list` names every unit exactly once with its current verified evidence id (else null). */
function consumedRefusal(S, list, who) {
  const units = Object.keys(S.unit_reviews).sort();
  const why = [];
  if (!Array.isArray(list)) why.push('units_consumed must be [{ unit, evidence_id }] naming every unit');
  else {
    for (const c of list) if (!units.includes(c?.unit)) why.push(`unknown unit ${c?.unit}`);
    for (const u of units) {
      const mine = list.filter(c => c?.unit === u), now = S.unit_checks[u].evidence.id;
      if (!mine.length) why.push(`${u}: not consumed (current evidence ${now})`);
      else if (mine.length > 1) why.push(`${u}: named ${mine.length} times`);
      else if (mine[0].evidence_id !== now) why.push(`${u}: consumed evidence ${mine[0].evidence_id} is stale, current is ${now}`);
    }
  }
  return why.length ? gateNo('units_consumed_stale', [`${who} must consume every unit's current verified evidence (status.units.<u>.evidence.id): ${why.join('; ')}`]) : null;
}

/** RED: the node's pinned specs, the DAG runner the input names, the node's resources; baseline = the computed candidate. */
async function redGate(E, input, candidate) {
  const node = E.S.nodes[input.node];
  if (!node) return gateNo('unknown_node', [`no node ${input.node} in the bound DAG`]);
  const runner = redRunner(E.S.config, input.command);
  if (!runner) return gateNo('unknown_command', [`no RED runner ${input.command ?? '(unnamed)'} among the formatted config.testCommands`]);
  if (runner.evidence) return gateNo('runner_unsupported', [`${runner.name} is an evidence runner (its report goes to the report channel, which RED does not open): name a testCommands entry without evidence that prints its report`]);
  // Policy 2: `addendum` names a trusted, effective SECURITY_ADDENDUM; its specs for this node are the pin
  // and the evidence lands in S.gates.red_addendum['<addendum_id>/<node>'] (node RED is untouched).
  let addendumSpecs, slot, pairs;
  if (input.addendum !== undefined) {
    const a = securityEvents(E.S).addenda.find(x => x.addendum_id === input.addendum);
    if (!a) return gateNo('spec_unpinned', [`no trusted, effective SECURITY_ADDENDUM ${input.addendum} of this run`]);
    pairs = a.pairs.filter(p => p.node === node.id);
    addendumSpecs = pairs.flatMap(p => p.specs);
    slot = { map: 'red_addendum', key: `${a.addendum_id}/${node.id}` };
  }
  const pin = pinnedSpecs(node, input.specs, addendumSpecs);
  if (pin.code) return gateNo(pin.code, [pin.reason]);
  const baseCommit = baseCommit_(E.ctx.repoRoot, E.S);
  // PR-4b D-RED (config.succession only): RED runs in a verified export of the APPROVED BASE, prepared by the declared
  // environment, plus the approved test-input overlay; never on the candidate tree, never with the checkout's dependencies.
  const planned = !slot && (E.S.config.controlCoverage ?? []).filter(p => p.node === node.id && p.specs.some(s => s.existing));
  let tree = null, approved = [], surfaces = [];
  if (successionOn(E.S)) {
    // A test helper can itself become the subject of a later addendum.
    // In that baseline its implementation must come from the approved base.
    if ((pairs || planned?.length) && declarationsOnRun(E.S)) {
      const { block } = await securityContext(E, candidate);
      if (Array.isArray(block?.surfaces)) {
        approved = block.surfaces;
        surfaces = declaredInputs(E.S, { approved, dropped: new Set((E.S.security?.dropped ?? []).map(x => x.key)) }).surfaces;
      }
    }
    const subjects = [...approved, ...surfaces].filter(s => (pairs ?? planned).some(p => p.boundary === s.boundary_id)).map(s => s.path);
    const prep = await prepareRedTree(E, node, pin.specs, baseCommit, (dir, envPin) => baseTreeDeps(E, dir, envPin), subjects);
    // only the refusal that says "there is no base to compare with"; every other preparation refusal stands
    if (!prep.ok) return (prep.uncompared && notComparable(E, node.id, slot?.key ?? node.id, prep.code, prep.reasons)) || strip(prep);
    tree = prep.tree;
  }
  let v;
  try {
    // Only the bound subject of a planned invariant or an additional surface
    // can provide regression evidence. The usual failing-first rule remains the default.
    const regression = [];
    if (tree?.verified && E.S.security_checks === 1 && qualityRowsOn(E.S) && adversarialOn(E.S)) {
      const reader = candidateReader(E.ctx.repoRoot, baseCommit, E.S.pinned_exclusions);
      const overlaid = new Set((tree.overlay ?? []).flatMap(x => [x.from, x.path]));
      for (const { boundary_id, path } of (slot ? surfaces : approved)) {
        const related = (pairs ?? planned).filter(p => p.boundary === boundary_id);
        if (!related.length || (slot && approved.some(s => s.path === path)) || overlaid.has(path)
            || reader.digestOf(path) !== 'base' || !reader.baseBytes(path)?.length) continue;
        for (const pair of related) for (const { file, name, existing } of pair.specs) if (slot || existing)
          regression.push({ file, name, path, subject_id: pairKey(pair) });
      }
    }
    v = await gateRed({ state: E.S, node: node.id, regression, command: { cmd: runner.cmd, args: runner.args ?? [] }, format: runner.format,
      specs: pin.specs, baselineCandidate: candidate, timeoutMs: estimateMs(E.S.config.timeoutMs), resources: [...node.resources], ...(slot ? { slot } : {}),
      ...(tree ? { parser: parserOf(E.S) } : {}) }, tree ? baseTreeDeps(E, tree.dir, tree.pin) : runnerDeps(E));
  } finally { if (tree) removeRedTree(tree.top); }
  E.S = v.state; // gateRed re-verified the binding (deps.verifyBinding) before committing any evidence
  if (tree) forgetRedTree(E.S, tree.top); // PR-4b: removed above; a failed removal stays recorded and the next entry retries it
  const id = slot?.key ?? node.id;
  if (v.uncompared) return notComparable(E, node.id, id, v.code, v.reasons) ?? strip(v);
  if (!v.ok && v.code === 'spec_not_failing' && uncompared(E.S, id)) note(E.S, 'RED_ADVERSE', { node: node.id, slot: id });
  // PR-4b: the evidence names the parser that read it and the base tree it ran in (succession runs only)
  const where = tree ? { parser: parserOf(E.S), base_tree: { commit: tree.commit, dir: tree.dir, verified: tree.verified, overlay: tree.overlay, environment: tree.environment } } : {};
  if (v.ok && slot) { Object.assign(E.S.gates.red_addendum[slot.key], { command: runner.name, base_commit: baseCommit, ...where }); recordRenewal(E.S, 'red_addendum', slot.key, v.evidence.attempt_id); }
  else if (v.ok) { Object.assign(E.S.gates.red[node.id], { command: runner.name, base_commit: baseCommit, ...where }); delete E.S.gates.red_invalid?.[node.id]; recordRenewal(E.S, 'red', node.id, v.evidence.attempt_id); }
  return strip(v);
}
/**
 * A diagnosis correction an earlier refusal of this addendum slot recorded (`sec-red-<seq>-...`, its replacements included; never
 * the `-sep-` separation) asks a worker to make the base fail: unfinished, it is replaced by nothing (G11: never manufactured).
 */
export function withdrawDiagnosis(S, addendum, node) {
  const from = S.deviations?.find(d => d.id === addendum && d.controls?.length);
  if (!from) return;
  const works = new Set();
  for (const d of S.deviations) {
    if (d.node !== node || !d.work) continue;
    const mine = d.id.startsWith(`sec-red-${from.seq}-`) && !d.id.startsWith(`sec-red-${from.seq}-sep-`);
    if (mine || (d.actor === 'factory' && d.replaces?.some(x => works.has(x)))) works.add(d.work);
  }
  for (const r of S.repairs ?? []) if (works.has(r.id) && ['pending', 'failed'].includes(r.state))
    Object.assign(r, { state: 'replaced', reason: 'withdrawn: no base comparison is possible' });
}
const strip = ({ state: _s, uncompared: _u, ...out }) => out;
/**
 * G11: record that the base could not be compared and let the lifecycle continue; nothing is credited (no evidence slot is
 * written) and the refusal's own code and reasons are kept. null when this run's review carries no test-effectiveness row.
 */
function notComparable(E, node, slot, code, reasons) {
  if (E.S.adversarial !== 1) return null;
  note(E.S, 'RED_UNCOMPARED', { node, slot, comparison: code, reasons });
  if (slot === node) { delete E.S.gates.red?.[node]; delete E.S.gates.red_invalid?.[node]; } // stale evidence stays in the events
  else { delete E.S.gates.red_addendum?.[slot]; withdrawDiagnosis(E.S, slot.slice(0, -node.length - 1), node); }
  return { ok: true, code: 'red_not_comparable', judgment_point: false, degraded: false, comparison: code, reasons };
}

/**
 * PR-4b: gateRed deps that run inside the base tree `dir` (cwd; the RED command and each setup step) with the scrubbed
 * environment (engine-succession.mjs redRunEnv: no GIT_*, NODE_PATH, NODE_OPTIONS, npm_config_*; PATH without candidate or
 * node_modules/.bin entries; HOME/XDG/TMPDIR pinned inside the export root), and
 * read spec digests there.
 */
function baseTreeDeps(E, dir, envPin) {
  const { ctx } = E, platform = ctx.platform ?? process.platform, env = redRunEnv(ctx.env ?? process.env, envPin);
  return io.gateRedDeps({ repoRoot: dir, dir: E.P.attempts, platform, env, alive: E.alive, spawnFn: ctx.spawn,
    commit: async (snap) => { E.S = snap; await E.commit(); }, toSpec: (cmd, args) => spawnSpec(cmd, args, platform, env),
    verifyBinding: () => E.verifyBinding(), deadlineClock: ctx.deadlineClock });
}

/** RED-bearing nodes whose barrier a ready pending/stale node, or a pending repair, waits on. */
function barrierNeeded(S) {
  const ids = new Set();
  for (const n of Object.values(S.nodes)) if (['pending', 'stale'].includes(n.state) && n.deps.every(d => S.nodes[d].state === 'done')) n.deps.forEach(d => ids.add(d));
  for (const r of S.repairs) if (r.state === 'pending') {
    for (const n of Object.values(S.nodes)) if (n.writes.some(w => r.writes.some(p => overlap(w, p)))) n.deps.forEach(d => ids.add(d));
  }
  // A succession run (PR-4b): a DONE review repair that wrote a RED node's spec leaves that RED unbound with no pending work to
  // renew it (every node done, no pending repair), so ship-ready answers red_renewal_pending and `gate red` dispatched_before_red.
  // Re-validate it here: redChanges decides whether the bytes really changed, exactly as for any spec edit (SCRUM-124).
  if (successionOn(S)) for (const r of S.repairs) if (r.state === 'done') {
    for (const n of Object.values(S.nodes)) if ((n.redSpecs ?? []).some(sp => r.writes.some(p => overlap(sp.file, p)))) ids.add(n.id);
  }
  return [...ids].filter(d => S.nodes[d].redSpecs.length && !uncompared(S, d));
}

/**
 * Before a drive dispatches: RED evidence a waiting node or repair needs that no longer binds (a
 * spec or config.base changed) is invalidated and RED is re-run by the engine with the recorded
 * runner and specs, once per invalidation (RED_RERUN). An accepted re-run is reported as a
 * red_invalidated naming it (the drive stops; the next one dispatches). A refused re-run stays in
 * `S.gates.red_invalid` and `view` reports it on every drive and status until RED is accepted again
 * (`gate red`), or the spec and base are restored to the old evidence's bytes (RED_RESTORED).
 */
export async function refreshRed(E, transient) {
  const readers = new Map(); // PR-4b: one candidate listing per pass (succession evidence only)
  for (const d of barrierNeeded(E.S)) {
    const ev = E.S.gates.red[d];
    const what = ev && redChanges(E, ev, readers);
    if (what) invalidateRed(E, d, what);
    const inv = E.S.gates.red_invalid?.[d];
    if (!inv) continue;
    if (inv.rerun) {
      if (!redChanges(E, inv.evidence, readers)) { E.S.gates.red[d] = inv.evidence; delete E.S.gates.red_invalid[d]; note(E.S, 'RED_RESTORED', { node: d }); }
      continue;
    }
    const before = E.S.attempts.length;
    const c = baseCandidate(E.ctx.repoRoot, E.S, E.S.pinned_exclusions);
    const v = c.candidate_id ? await redGate(E, { node: d, command: inv.command, specs: inv.evidence.specs }, c.candidate_id)
      : gateNo('candidate_unavailable', [c.reason]);
    const attempt_id = E.S.attempts.slice(before).find(a => a.kind === 'gate-red' && a.setup === undefined)?.attempt_id ?? null; // PR-4b: not a RED setup step
    note(E.S, 'RED_RERUN', { node: d, attempt_id, ok: v.ok, code: v.code });
    const rerun = { attempt_id, ok: v.ok, code: v.code, reasons: v.reasons ?? [] };
    if (v.ok) transient.push(judgment('red_invalidated', d, `${invalidCause(d, inv)}; the engine re-ran RED (attempt ${attempt_id}): `
      + `${v.code}; dependents dispatch on the next drive`));
    else E.S.gates.red_invalid[d] = { ...E.S.gates.red_invalid[d], rerun };
    await E.commit();
  }
}

/** red_invalidated judgments for every refused engine re-run of RED (they stay until RED binds again). */
export const redInvalidJudgments = (S) => Object.entries(S.gates?.red_invalid ?? {}).filter(([, inv]) => inv.rerun && !inv.rerun.ok)
  .map(([d, inv]) => judgment('red_invalidated', d, `${invalidCause(d, inv)}; the engine re-ran RED (attempt ${inv.rerun.attempt_id}): `
    + `${inv.rerun.code}${inv.rerun.reasons[0] ? ` (${inv.rerun.reasons[0]})` : ''}. Once dependents implement the specs RED cannot be `
    + 're-established: restore the spec file(s) and config.base to the evidence bytes, or the owner decides'));

/** Node risk labels whose repair needs the second opinion before its targeted confirmation (review.md Targeted confirmation). */
const CONFIRM_SECOND_OPINION = ['concurrency', 'security'];

/**
 * The second-opinion policy of a final-review confirmation of `rx`: 'required' when its repair's
 * write set overlaps the reads or writes of a node labelled concurrency or security, or (policy 2) an
 * effective pair's spec file; else 'optional' (a supplied second opinion is validated and counted, never ignored).
 */
export function confirmationPolicy(S, rx) {
  const ws = S.review_chain.findLast(r => r.review_execution === rx && r.kind === 'repair')?.write_set ?? [];
  const risky = Object.values(S.nodes).some(n => (n.risk ?? []).some(l => CONFIRM_SECOND_OPINION.includes(l))
    && [...n.reads, ...n.writes].some(p => ws.some(q => overlap(p, q))));
  // Policy 2: a repair touching any effective pair's spec file needs the second opinion too.
  const pairSpec = securityOn(S) && securityEvents(S).pairs.some(p => p.specs.some(s => ws.some(q => overlap(s.file, q))));
  return risky || pairSpec ? 'required' : 'optional';
}

/**
 * Review: the frozen candidate is the stored one (set by the first original review, a repair, or an
 * authorized retry). A new original after any earlier original needs a RETRY linked to its
 * predecessor. An accepted non-overflow FAIL with at least one finding to fix enqueues the finding-bound repair from
 * its write set; any other accepted FAIL enqueues none.
 */
async function reviewGate(E, given, candidate) {
  let S = E.S, input = given;
  const units = unitsRefusal(E, { repair: input.kind === 'original' && input.primary?.outcome === 'FAIL' });
  if (units) return units;
  const unproved = earlyChecksOn(S) ? await proveRefusal(E, candidate, proveHooks) : null; // S5: no review before a passing pre-review prove
  if (unproved) return unproved;
  if (unitExecution(S, input.review_execution)) return gateNo('chain_broken', [`review_execution ${input.review_execution} belongs to a unit review chain`]);
  const originals = S.review_chain.filter(r => r.kind === 'original');
  // PR-4b (C2 (a)): a review-opening succession generation authorizes ONE fresh original naming it (no RETRY is written or synthesized)
  // ASTF-133: a post-review deviation opens one fresh original (a trusted RETRY for this execution, when written, still governs it)
  const byGeneration = generationReview(S, input, candidate)
    ?? (originals.length && retryEvent(S, input.review_execution, originals.at(-1).review_execution).retry ? null : deviationReview(S, input, candidate));
  if (byGeneration && !byGeneration.ok) return byGeneration;
  let retry = null;
  if (input.kind === 'original' && originals.length && !byGeneration) {
    const predecessor = originals.at(-1).review_execution;
    const found = retryEvent(E.S, input.review_execution, predecessor);
    retry = found.retry;
    if (!retry && found.forged) return gateNo('retry_unauthorized', [`a RETRY for ${input.review_execution} appeared while dispatched work could run, `
      + 'so it is not owner authority; once status shows nothing live, the owner re-appends a distinct RETRY (e.g. with a timestamp)'], { judgment_point: true });
    if (!retry) return gateNo('retry_unauthorized', [`review ${predecessor} already ran; a new original review needs a RUN-STATE RETRY `
      + `{ review_execution: ${input.review_execution}, predecessor: ${predecessor}, authorized_by } (a fresh id alone is refused; in a run since ASTF-133 `
      + 'authorized_by is "owner" or "factory", optionally ":<detail>": any other label authorizes nothing)']);
    // ASTF-133 (BRD 7.4): a RETRY never cancels an owed repair in a classed run; a deviation replacing it carries its obligation
    const owed = classedAuthority(S) ? S.repairs.filter(r => ['pending', 'running', 'failed'].includes(r.state) && (r.kind === 'deviation' || r.review_execution === predecessor)) : [];
    if (owed.length) return gateNo('repair_owed', [`repair(s) ${owed.map(r => `${r.id} (${r.state})`).join(', ')} are owed: a RETRY would cancel them; finish them, or record a deviation that replaces a failed one, first`]);
    // ASTF-136 (BRD 12.8, 12.9): a RETRY never lets a finding past its third occurrence: the RCA (a succession generation) comes first
    const recurring = retry ? rcaCandidates(S).due : []; // ASTF-215: the third occurrence, and a finding whose RCA remedy a review rejected
    if (recurring.length) return gateNo('rca_required', [`finding ${recurring.map(k => k.key).join(', ')} failed review ${recurring[0].since_rca} times: a RETRY cannot repeat the same approach; record the RCA as a succession generation first`]);
    // ASTF-137 (BRD 12.8, 12.9): nor does a RETRY while a recorded RCA's remedy is open (pending, running, failed or done and not yet recorded as a generation)
    const openR = openRemedy(S);
    if (openR) return gateNo('rca_required', [`remedy ${openR.id} (${openR.state}) of a recorded RCA is not yet recorded as a generation: a RETRY cannot bypass it`]);
    // ASTF-133 (B-08): a factory RETRY is routine recovery under the gate's rules below. It never re-reviews work that already
    // FAILed (autonomy is not re-sampling reviewers until one passes: the work must change first, BRD 17.10). Scope stays with the
    // existing downstream scope gates (reassess and the PR scope check) until ASTF-133's recorded technical deviations.
    if (retry && classedAuthority(S) && actorClass(retry.authorized_by) === 'factory') {
      if (standingObjectiveFail(S)) return gateNo('deviation_outside_objective', ['a deviation was judged outside the approved objective: only the owner\'s RETRY opens the next original (BRD 7.3)'], { judgment_point: true });
      if (S.review_chain.some(r => ['original', 'confirmation'].includes(r.kind) && r.outcome === 'FAIL' && r.candidate_id === candidate))
        return gateNo('retry_unauthorized', [`the factory RETRY for ${input.review_execution} would re-review candidate ${candidate}, which already FAILed `
          + 'review: change the work first (a re-review of the same failed work is never routine)']);
    }
  }
  if (S.freeze && !retry && !byGeneration && candidate !== S.freeze.candidate) {
    return gateNo('stale_candidate', [`the work tree is ${candidate}, frozen is ${S.freeze.candidate}: unexpected drift after the freeze`]);
  }
  // S-28a: the repository identity, then the remote base (null unless config.repoIdentity); a refusal writes none of the protected fields
  const idAt = identityStage(E, input.kind === 'original' ? 'review' : 'confirmation');
  if (idAt && !idAt.ok) return idAt;
  const tk = await ensureEvidence(E, input.kind === 'confirmation' ? 'F4' : 'F1');
  if (tk && !tk.ok) return tk; // F1/F4 (S-01b2 P5r): before gateReview, so a refusal writes none of the protected fields
  // ASTF-139 (BRD 4.1, 4.2, 4.4): reclassify upward from the changed paths first, then let the CURRENT classification pick the review count
  const reclass = await reclassify(E, input.kind === 'confirmation' ? 'F4' : 'F1');
  const ob = classObligations(reclass.cls, S);
  const frozen = retry || byGeneration || !S.freeze ? candidate : S.freeze.candidate;
  input = await confirmProbes(E, input, candidate); // ASTF-166: a still-shown defect fails the confirmation
  S = E.S;
  const { units_consumed: consumedUnits, generation: _generation, ...review } = input;
  // W3-record: only the bound DAG's config.auditRecord sets recordVerdicts (never an input); absent, the policy is as before.
  const recording = auditOn(S) ? { recordVerdicts: true } : {};
  const v = gateReview({ ...review, state: { ...S, frozen_candidate: frozen, builders: S.builders } },
    // ASTF-215: a confirmation reads the run's recurrence too: a FAIL opens the next repair, or (third occurrence) requires the RCA
    input.kind === 'confirmation' ? { confirmationSecondOpinion: confirmationPolicy(S, input.review_execution), ...recording, rcaFirst: { records: reviewRecordsOf(S), generations: answeredGenerations(S) }, confirmationRepairs: true } : { ...recording, secondOpinion: ob.reviewers === 2 ? 'required' : 'optional', rcaFirst: { records: reviewRecordsOf(S), generations: answeredGenerations(S) },
      rcaVerdict: rcaReviewOwed(S) }); // the first original after an RCA generation, however it was authorized (the generation itself, or a RETRY) // ASTF-137: the generation an RCA's remedy opened is judged for that remedy
  if (!v.ok) return { judgment_point: false, ...v };
  const rowFail = applyDeviationRows(S, input, E.deviationRows, v); // ASTF-133: a FAIL deviation row is a FAILed original with no repair, decided here
  if (unitReviewOn(S)) {
    const stale = finalReviewRefusal(S, input);
    if (stale) return stale;
    v.record.units_consumed = consumedUnits.map(c => ({ unit: c.unit, evidence_id: c.evidence_id }));
  }
  let disputes = [];
  if (securityOn(S)) {
    const sec = await securityContext(E, candidate);
    const refusal = securityRefusal(sec) ?? reassessRefusal(S, sec) ?? (input.kind === 'original' ? securityRowsRefusal(input.primary, sec) : null)
      ?? declRowsRefusal(S, input, E.securityRows); // ASTF-134: the reviewer's own judgment of the declarations and of omitted boundaries
    if (refusal) return refusal;
    const disputed = input.kind === 'confirmation' ? disputedRefusal(S, sec) : null; // F12a: a repair never clears a disputed drop
    if (disputed) return owedDispute(S, candidate, disputed);
    // What this review covered: ship-ready refuses once the catalog or the addendum set moves past it.
    if (input.kind === 'original') v.record.security_coverage = coverageOf(sec);
    if (input.kind === 'original') disputes = naDisputes(input, sec);
    // B3: every dropped pair's citation must exist (with its :symbol) in the candidate the review (or its confirmation) judges.
    const cited = ['original', 'confirmation'].includes(input.kind) ? citationRefusal(sec) : null; // R2: a repair may have removed it
    if (cited) return cited;
  }
  // ASTF-167: the quality rows an original owes (UNIVERSAL, AI-FM; TEST and DOC not waved off when their paths changed)
  const unrowed = input.kind === 'original' && qualityRowsOn(S) ? qualityRowsRefusal(S, input, baseCandidate(E.ctx.repoRoot, S, S.pinned_exclusions).paths ?? null) : null;
  if (unrowed) return unrowed;
  // ASTF-166: the post-BUILD adversarial examination; a FAIL row's probe must fail on this candidate before it counts
  const unexamined = examRefusal(S, E.ctx.repoRoot, input, E.adversarialRows);
  if (unexamined) return unexamined;
  const exam = input.kind === 'original' && adversarialOn(S) ? structuredClone(E.adversarialRows) : null;
  const brief = input.repair_prompt_file; // ASTF-215: a confirmation that opens the next repair carries its brief exactly like an original
  if (v.repair && !(nonEmpty(brief) && isAbsolute(brief) && existsSync(brief) && statSync(brief).isFile())) {
    return gateNo('repair_prompt_missing', ['an accepted FAIL opens a repair: repair_prompt_file must be the absolute path of its brief']);
  }
  if (exam) {
    const unsupported = await probeDefects(E, input, exam, candidate);
    if (unsupported) return unsupported;
    S = E.S; // the RED runner commits its own state
    v.record.adversarial_rows = exam;
    if (v.repair) { // the repair commits the probes: their files are part of its authorized write set
      v.record.write_set = [...new Set([...v.record.write_set, ...exam.filter(r => r.first_failure).map(r => r.probe.file)])].sort();
      v.repair.write_set = [...v.record.write_set];
    }
  }
  if (retry) {
    S.review_chain.push({ review_execution: input.review_execution, kind: 'retry', predecessor: retry.predecessor, authorized_by: retry.authorized_by });
    for (const r of S.repairs) if (r.review_execution === retry.predecessor && ['pending', 'failed'].includes(r.state)) { r.state = 'cancelled'; r.reason = 'superseded by retry'; }
    if (input.kind === 'original') refreshReviewed(E, candidate); // ASTF-126
  }
  if (successionOn(S)) recordReviewed(E, v.record, candidate, baseCandidate(E.ctx.repoRoot, S, S.pinned_exclusions).paths ?? []); // PR-4b
  if (byGeneration?.g !== undefined) recordRenewal(S, 'review', null, input.review_execution);
  if (securityOn(S)) applySecurityRows(S, input, E.securityRows, v.record); // ASTF-134 (add-only: rejections and omissions)
  S.review_chain.push(v.record);
  recordDisputes(S, disputes, input.review_execution); // F12a: run-wide and add-only; disputedRefusal reads it
  // ASTF-156: an unpinned run (no S.base, no identity stage) records the merge base the review saw: the merge step binds the proof's range to it
  // ASTF-156: the freeze's merge_base is the one the DISPATCHER says its reviewers were launched on, never a live read (unnamed: range_unbound)
  if (input.kind === 'original') { const mb = !idAt && S.base == null ? input.reviewed_merge_base ?? null : null; S.freeze = { candidate, seq: S.seq ?? 0, ...(mb ? { merge_base: mb } : {}), ...(idAt ? { base: idAt.base } : {}) }; S.frozen_candidate = candidate; }
  if (input.kind === 'original' && idAt) note(S, 'BASE_FROZEN', { review_execution: input.review_execution, ...idAt.base });
  if (tk) S.test_kinds.freeze_evidence = tk.evidence_id; // informational: no decision reads it (F4/S1/S2 bind through the record)
  if (v.repair) {
    const repairId = nextRepairId(S, v.repair.review_execution);
    S.repairs.push({ id: repairId, kind: 'review', review_execution: v.repair.review_execution,
      // Reviewer citations stay on the record. Only the orchestrator owns plan artifacts.
      writes: v.repair.write_set.filter(p => !planArtifactPath(p)), promptFile: brief, state: 'pending', old_candidate: candidate });
    note(S, 'REPAIR_ENQUEUED', { review_execution: v.repair.review_execution, ...(input.kind === 'confirmation' ? { repair: repairId } : {}) });
  }
  if (rowFail) return rowFail; // recorded as a FAILed original above; the gate answers with the deviation judgment
  return { judgment_point: false, ...v };
}

/**
 * ASTF-126: an accepted authorized-retry original reviewed the corrected tree, so the done nodes' fingerprints that drifted with the
 * correction follow it (the check `rebind` makes by hand: only paths the reviewed candidate covers). Units keep their own bindings.
 */
function refreshReviewed(E, candidate) {
  const S = E.S;
  if (S.unit_checks) return;
  const c = baseCandidate(E.ctx.repoRoot, S, S.pinned_exclusions);
  if (c.candidate_id !== candidate) return;
  const covered = new Set(c.paths ?? []), nodes = [];
  for (const [id, n] of Object.entries(S.nodes)) {
    if (n.state !== 'done' || !n.fps) continue;
    const now = io.fingerprints(E.ctx.repoRoot, Object.keys(n.fps)), drifted = Object.keys(n.fps).filter(p => n.fps[p] !== now[p]);
    if (drifted.length && drifted.every(p => covered.has(p))) { n.fps = now; nodes.push(id); }
  }
  if (nodes.length) note(S, 'REBIND', { review: candidate, nodes });
}

/**
 * Run every DAG testCommands entry under the durable runner protocol and return the commands, or
 * `{ refusal }`. A runner reaches 'exited' only through retire() (whole group proven gone);
 * otherwise it stays 'unknown' with a durable quiescence_unknown judgment and nothing is recorded.
 * The caller records LOCAL_PROOF only after re-verifying the binding and the candidate.
 */
export async function runProof(E, { only = null, resolved = null, failures = null } = {}) { // S5: `only` (prove's re-run set), `resolved` (the fingerprinted executables it runs); per-entry deadlines with config.earlyChecks; B59 `failures` { inputs, phase }
  const run = runnerDeps(E).spawnRunner;
  const commands = [], runs = [];
  for (const [name, c] of Object.entries(E.S.config.testCommands ?? {})) {
    if (only && !only.has(name)) continue;
    const timeoutMs = entryTimeout(E.S, c);
    const a = { attempt_id: 'att-' + randomUUID(), kind: 'proof', node: name, status: 'intent', started_at: new Date().toISOString() }; // started_at: telemetry only (eval proof wall)
    E.S.attempts.push(a);
    await E.commit();
    // an evidence runner proves the full suite: {files} dropped, its report read from the report channel (darwin only, FX)
    const args = c.evidence ? (c.args ?? []).filter(x => x !== '{files}').map(x => x.replace('{report}', REPORT_FD)) : c.args ?? [];
    let result;
    try {
      const launch = await run({ attempt_id: a.attempt_id, command: { cmd: (resolved && Object.hasOwn(resolved, name) ? resolved[name] : null) ?? c.cmd, args }, env: proofEnv(E.ctx.env ?? process.env), diagnostics: true, // B02: the digested environment
        ...(c.evidence ? { report: true } : {}) }); // D10: no time limit
      Object.assign(a, { pid: launch.pid, pgid: launch.pgid, leader_start: leaderStart(launch.pgid), status: 'running' });
      armAttempt(E.S, a, timeoutMs, E.ctx.deadlineClock); // S1: durable run only (D10: `timeoutMs` is the recorded estimate)
      await E.commit();
      launch.release();
      result = await launch.done;
    } catch (e) { result = { exitCode: null, timedOut: false, error: e.message, ...(io.RUNNER_REFUSALS.has(e?.code) ? { error_code: e.code } : {}), quiescent: true }; } // retire() decides
    if (failures) await recordResult(E, failures, name, a, result); // B59 (ASTF-183): the one write site of a failure, before retire
    if (!(await retireRunner(E.S, a, E.alive, result, () => E.verifyBinding()))) {
      a.status = 'unknown';
      const reason = `cannot prove proof runner group ${a.pgid ?? a.pid} (${name}) has exited; no local proof recorded`;
      if (!E.S.judgments.some(j => j.code === 'quiescence_unknown' && j.node === name)) E.S.judgments.push(judgment('quiescence_unknown', name, reason));
      await E.commit();
      return { refusal: gateNo('quiescence_unknown', [reason], { judgment_point: true }) };
    }
    a.envelope = { exitCode: result.exitCode, timedOut: result.timedOut, ...truncation(result) };
    // args: an unlocated pass is the spec's only when the command runs exactly that file (gate.mjs soleFile).
    if (c.format) runs.push({ cmd: c.cmd, format: c.format, stdout: (c.evidence ? result.report?.toString('utf8') : result.stdout) ?? '', truncated: result.truncated === true || result.timedOut === true || result.report_truncated === true, args: [...args] });
    commands.push({ name, cmd: c.cmd, args: [...args], exit_code: result.exitCode,
      result: result.exitCode === 0 && !result.timedOut ? 'pass' : 'fail', ...(result.error ? { error: result.error } : {}), ...(result.error_code ? { error_code: result.error_code } : {}),
      ...(earlyChecksOn(E.S) ? { timed_out: result.timedOut === true, timeout_ms: timeoutMs, attempt_id: a.attempt_id } : {}) });
  }
  // Policy 2 only: the parsed status of every effective pair spec (only pass proves; legacy proof bytes unchanged).
  const deferred = uncomparedNodes(E.S).flatMap(([, n]) => n.redSpecs); // G11: proven on the candidate, so their status is read
  const specs = securityOn(E.S) ? [...securityEvents(E.S).pairs.flatMap(p => p.specs), ...checkSpecs(E.S), ...deferred] : deferred.length ? deferred : null;
  const spec_results = specs && (successionOn(E.S) ? specResults(specs, runs, { parser: parserOf(E.S) }) : specResults(specs, runs)); // PR-4b: parser 2 on succession runs
  if (failures) {
    // B59: a control this run did not prove is a failure of this code, recorded before any drift check and in the SAME commit as
    // the run's end and its spent diagnosis; an evaluation that cannot complete is a failure too (fail closed)
    E.baseCommit = undefined; // the commands may have moved config.base
    const never = new Set((failures.rec?.failed ?? []).filter(f => f.class === 'infrastructure').map(f => f.name)); // this run's start failures
    let rows;
    try { rows = await failedControls(E, failures.inputs.candidate_id, commands, spec_results, never); }
    catch (e) { rows = [{ name: 'controls', exit_code: null, error: `control evaluation failed: ${e.message}`, class: 'verification' }]; }
    if (rows.length) failures.rec = recordProofFailure(E, failures.rec, rows, failures.inputs, failures.phase);
    consumeRerun(E); // the run is complete: a diagnosed re-run is spent
  }
  await E.commit();
  return { commands, ...(spec_results ? { spec_results } : {}) };
}

export const proven = (S, candidate) => S.local_proof?.candidate_id === candidate && S.local_proof.commands.length > 0
  && S.local_proof.commands.every(c => c.result === 'pass');

/**
 * Ship-ready's unit conjuncts: every unit verified with a current PASS review and, with unit
 * reviews, the final record that authorizes ship (the last accepted original or confirmation)
 * still consuming every unit's current evidence (Wave 3 repair). Null when they hold.
 */
function unitShipRefusal(E) {
  const S = E.S, last = S.review_chain.at(-1);
  const units = unitsRefusal(E);
  if (units) return units;
  if (unitReviewOn(S) && last && ['original', 'confirmation'].includes(last.kind)) {
    return consumedRefusal(S, last.units_consumed, `final review ${last.review_execution} (${last.kind}), which authorizes ship,`);
  }
  return null;
}

/** Ship-ready's security conjuncts on one security context (checked before the proof and again after it). */
const shipSecurityRefusal = (S, sec) => securityRefusal(sec) ?? reassessRefusal(S, sec) ?? disputedRefusal(S, sec) ?? omissionRefusal(S) ?? unjudgedRefusal(S) ?? citationRefusal(sec) ?? coverageRefusal(S, sec);

/**
 * B3/R2: a format-3 block's citations must exist (with their :symbol) in the candidate work tree (`sec.root`). Run at the
 * original review and again at ship-ready (before and after the proof), so a repair that deletes a cited file or symbol
 * never ships. Null for a format-2 block.
 */
export function citationRefusal(sec) {
  if (sec.block?.policy !== 3) return null;
  const cited = sec.sp.verifyCitations(sec.block, { root: sec.root });
  return cited.ok ? null : gateNo(cited.code, cited.reasons ?? []);
}

/**
 * ASTF-124: ship-ready's RED admission, before anything runs repository code and again after the proof. A LEAF's accepted
 * RED must still bind its spec bytes: the drive revalidates RED only when a dependent dispatches (barrierNeeded, redReady),
 * so a done RED-bearing node with no done dependent had a spec rewritten after RED unchecked. A changed spec drops the
 * evidence (invalidateRed, recorded) and the node owes RED again: `gate red` re-establishes it (a spec restored to failing
 * bytes is accepted again; one that passes is spec_not_failing). A node with a done dependent keeps the
 * drive's rules (checked when the dependent dispatched; a later spec repair is not re-judged here; a risk-evidence kind credit does re-bind
 * the spec bytes, boundRiskEvidence), and a moved
 * config.base alone is not judged here (B02 binds the proof to the base instead: unbindStaleProof). -> null | red_missing refusal (every owed node, redOwed). Before the proof
 * the caller only skips the S1 evidence runner on it (gateShipReady reports red_missing with every other reason); after
 * the proof it is the refusal.
 */
function leafRedRefusal(E) {
  const S = E.S, readers = new Map();
  const consumed = new Set(Object.values(S.nodes).filter(n => n.state === 'done').flatMap(n => n.deps));
  // ASTF-156: a deviation's corrective work (a CI correction after SHIP_READY) is no reviewer-requested strengthening: a RED spec it
  // wrote is re-judged here on every run, a node with a done dependent too, so a test-defect correction never ships weakened RED evidence
  // the paths the work ACTUALLY changed (recorded at completion); a record from before that has only its allowed writes
  const deviated = (n) => (S.repairs ?? []).some(r => r.kind === 'deviation' && r.state === 'done' && (n.redSpecs ?? []).some(sp => (Array.isArray(r.changed) ? r.changed : r.writes ?? []).some(p => overlap(sp.file, p))));
  for (const [d, n] of Object.entries(S.nodes)) {
    if (n.state !== 'done' || (consumed.has(d) && !deviated(n)) || !(n.redSpecs ?? []).length) continue;
    const ev = S.gates?.red?.[d];
    if (!ev || typeof ev !== 'object' || !Object.hasOwn(S.gates.red, d)) continue;
    let what;
    try { what = redChanges(E, ev, readers); } catch { what = { changed: Object.keys(ev.spec_digests ?? {}), moved: false }; } // an unreadable spec (a directory now) has changed
    if (what?.changed.length) invalidateRed(E, d, what);
  }
  const owed = redOwed(S);
  return owed.length ? gateNo('red_missing', [`done RED-bearing node(s) without accepted RED: ${owed.join(', ')} (run gate red)`]) : null;
}

/** G11: the specs of done nodes with no base comparison that `results` does not show passing. */
const unpassed = (S, results) => uncomparedNodes(S).flatMap(([node, n]) => n.redSpecs.map(s => ({ ...s, node })))
  .filter(s => !results.some(r => r.file === s.file && r.name === s.name && r.status === 'pass'));

/** Ship-ready: exclusions pinned, artifact digests and red_accepted derived; local proof run by the engine when it is all that is missing. */
async function shipReadyGate(E, input, candidate) {
  let S = E.S;
  const units = unitShipRefusal(E);
  if (units) return units;
  if (input.candidate_id !== undefined && input.candidate_id !== candidate) return gateNo('candidate_mismatch', [`input names ${input.candidate_id}, current is ${candidate}`]);
  // S-28a: identity and the freeze base, before anything is derived or run (null unless config.repoIdentity)
  const idShip = identityStage(E, 'ship-ready');
  if (idShip && !idShip.ok) return idShip;
  // PR-4b: (candidate, base) evidence: RED on the current base, and a review of the line the latest generation opened (null when off)
  const succession = successionShipRefusal(E);
  if (succession) return succession;
  // Derived on every call (and again after the proof): red_accepted from the current RED gates (RED can
  // be invalidated between calls) and exists from the work tree (a git-ignored evidence file can go).
  const rebind = () => {
    const list = input.risk_evidence ?? S.risk_evidence;
    // ASTF-184: a kind credit holds only while the accepted RED's spec bytes are unchanged (stale evidence earns nothing; restored bytes restore it)
    const readers = new Map();
    const stale = (ev) => { try { return Boolean(redChanges(E, ev, readers)?.changed.length); } catch { return true; } };
    if (list !== undefined) S.risk_evidence = boundRiskEvidence(S, list.map(({ kind, path }) => ({ kind, path })), io.evidenceExists(E.ctx.repoRoot), stale);
  };
  const owed = leafRedRefusal(E); // ASTF-124: before rebind, so red_accepted is derived from what remains accepted
  rebind();
  let sec = null, obligations = null;
  if (securityOn(S)) {
    sec = await securityContext(E, candidate);
    const refusal = shipSecurityRefusal(S, sec);
    if (refusal?.code === 'security_na_disputed') owedDispute(S, candidate, refusal);
    if (refusal) return owed ? { ...refusal, reasons: [...refusal.reasons, ...owed.reasons] } : refusal; // ASTF-124: an owed RED is never hidden
    // F12a: a format-3 run ships only with a complete obligation matrix, which the decision prints.
    const shipped = shipObligations(sec);
    obligations = shipped.obligations;
    if (shipped.refusal) return owed ? { ...shipped.refusal, reasons: [...shipped.refusal.reasons, ...owed.reasons] } : shipped.refusal; // ASTF-124
  }
  // ASTF-124: owed RED (leafRedRefusal ran before rebind) runs no S1 evidence runner; gateShipReady then reports red_missing among
  // every other reason, and a verdict that carries it never reaches the proof (only a lone missing_local_proof does)
  const tk = owed ? null : await ensureEvidence(E, 'S1');
  if (tk && !tk.ok) return tk;
  // S5: passing early checks; a proof with changed inputs is unbound. B02 (ASTF-125): without config.earlyChecks the proof is
  // bound to its base commit, environment and command identities too (the candidate id is a delta digest: a moved base keeps it)
  if (!owed && earlyChecksOn(S) && proveMoved(E, candidate)) { // ASTF-126: affected proof refreshed here, once
    const again = await checkedProve(E, input.proof_diagnosis ? { proof_diagnosis: input.proof_diagnosis } : {}, candidate);
    if (!again.ok) return again;
    // the proof ran repository commands: every ship-ready check is evaluated again on what it left
    return shipReadyGate(E, { ...input, proof_diagnosis: undefined }, candidate);
  }
  const early = earlyChecksOn(S) ? staleProofRefusal(E, candidate) : unbindStaleProof(E, candidate);
  if (early) return owed ? { ...early, reasons: [...early.reasons, ...owed.reasons] } : early; // ASTF-124: an owed RED is never hidden
  const reclass = await reclassify(E, 'S1');
  const ob = classObligations(reclass.cls, S);
  const current = { candidate_id: candidate, obligations: { reviewers: ob.reviewers, debate: reclass.cls ? ob.debate : false, debate_attested: S.classification?.debate_attested === true || challengeStands(S) }, // ASTF-140: or a post-START challenge of the approved objective
    exclusions: input.exclusions ?? S.pinned_exclusions, artifact_digests: io.artifactDigests(E.ctx.repoRoot, input.artifacts),
    ...(sec ? { control_pairs: controlPairs(E, sec, candidate) } : {}) };
  let v = gateShipReady({ state: S, current });
  // B59: a proof_diagnosis asks for a fresh run of a held proof even when the stored one is bound (a control-only failure keeps the
  // commands passing): the proof is re-run when the only reasons are the proof's own (the hold check below decides whether it may)
  const diagnosed = input.proof_diagnosis !== undefined;
  if (!v.ok && v.reasons.every(r => r === 'missing_local_proof' || (diagnosed && r === 'control_unproven')) && (diagnosed || !proven(S, candidate))) {
    const inputsBefore = proofInputs(E, candidate); // S5; B02: every proof records the inputs it ran with
    // B59 (ASTF-183): a failing proof of this code is not re-run until it is remediated (the code changes) or diagnosed transient
    const held = proofHoldRefusal(E, inputsBefore, input);
    if (held) return held.code === 'proof_diagnosis_invalid' ? { ...held, reasons: [...v.reasons, ...held.reasons] } : held; // the gate's reasons kept
    // S5 runs the fingerprinted file; the default path runs the declared command (argv[0] unchanged), which the OS-faithful lookup
    // resolves to the fingerprinted file (B02; a change between the fingerprint and the exec is the stated limit)
    // B59: a failure is kept whatever follows (a re-run, an unbind or a drift drop never erases it), bound to the inputs it ran with
    const { refusal, commands, spec_results } = await runProof(E, { resolved: earlyChecksOn(S) ? inputsBefore.resolved : undefined, failures: { inputs: inputsBefore, phase: 'ship-ready', rec: null } });
    if (refusal) return refusal;
    // The proof ran repository commands, which can move config.base (an empty commit): forget the base
    // redChanges cached for the pre-proof derivation, so the post-proof control_pairs re-resolve it.
    E.baseCommit = undefined;
    // The proof ran repository commands: the approval binding (excluded plan narrative, DAG bytes) and
    // the candidate must still hold BEFORE a proof bound to the candidate is recorded.
    const unbound = E.verifyBinding();
    if (unbound.length) {
      S.local_proof = { candidate_id: null, commands, seq: S.seq, dropped: unbound.map(j => j.code) };
      return gateNo(unbound[0].code, [`local proof drifted the approval binding: ${unbound.map(j => j.reason).join('; ')}`], { judgment_point: true });
    }
    // ...and the unit evidence must still be fresh: a proof command that moves config.base (e.g. an
    // empty commit) leaves the candidate unchanged but every unit's evidence stale (P5/P12).
    const stale = unitShipRefusal(E);
    if (stale) {
      S.local_proof = { candidate_id: null, commands, seq: S.seq, dropped: [stale.code] };
      return gateNo(stale.code, [`local proof made the unit evidence stale: ${stale.reasons.join('; ')}`]);
    }
    // ...and the tree must be the one the commands ran on: a proof that changed it (codegen, --fix)
    // tested neither tree, so it is bound to none (a RETRY review of the new tree needs a new proof).
    const after = baseCandidate(E.ctx.repoRoot, S, S.pinned_exclusions);
    if (after.candidate_id !== candidate) {
      S.local_proof = { candidate_id: null, commands, seq: S.seq, dropped: ['candidate_mismatch'] };
      return gateNo('candidate_mismatch', [`local proof changed the work tree: ${candidate} -> ${after.candidate_id ?? after.reason}`]);
    }
    // S5: ...and the proof inputs (base, environment, command identities) must be the ones it ran with.
    if (earlyChecksOn(S) && !sameBinding(inputsBefore, proofInputs(E, candidate))) { // a fresh run binds; only REUSE needs sameInputs
      S.local_proof = { candidate_id: null, commands, seq: S.seq, dropped: ['proof_inputs_changed'] };
      return gateNo('proof_inputs_changed', ['the proof inputs (base, environment or a command identity) changed while the proof ran']);
    }
    const toolMoved = earlyChecksOn(S) ? earlyExe(E, S.early_checks).changed : []; // ASTF-191: ...and the early-check tools too
    if (toolMoved.length) {
      S.local_proof = { candidate_id: null, commands, seq: S.seq, dropped: ['proof_inputs_changed'] };
      return gateNo('proof_inputs_changed', [`the executable of early check(s) ${toolMoved.join(', ')} changed while the proof ran`]);
    }
    // S-28a Round 1: ...and the identity and the base must still hold: a proof command can re-point the remote or move the local
    // base, and no gate follows ship-ready, so they are read again before SHIP_READY binds them
    const idProof = idShip && identityStage(E, 'ship-ready');
    if (idProof && !idProof.ok) {
      S.local_proof = { candidate_id: null, commands, seq: S.seq, dropped: [idProof.code] };
      return idProof;
    }
    // ...and the security decision must still hold: a proof command can rewrite the installed catalog or append
    // RUN-STATE lines, so the security context is re-derived and shipSecurityRefusal plus the obligation-matrix check
    // rerun before anything binds.
    if (sec) {
      sec = await securityContext(E, candidate); // post-proof security context
      const again = shipObligations(sec);
      obligations = again.obligations;
      const moved = shipSecurityRefusal(S, sec) ?? again.refusal;
      if (moved) {
        S.local_proof = { candidate_id: null, commands, seq: S.seq, dropped: [moved.code] };
        return moved;
      }
    }
    // ASTF-124: ...and a proof command can rewrite a leaf's (git-ignored) spec without moving the candidate: RED again
    const redAfter = leafRedRefusal(E);
    if (redAfter) {
      S.local_proof = { candidate_id: null, commands, seq: S.seq, dropped: [redAfter.code] };
      return redAfter;
    }
    // S2: the proof ran repository code, so the S1 evidence must still be current on the same identity (no run here)
    const tk2 = tk && await ensureEvidence(E, 'S2', tk.evidence_id);
    if (tk2 && !tk2.ok) {
      S.local_proof = { candidate_id: null, commands, seq: S.seq, dropped: [tk2.code] };
      return tk2;
    }
    // B02 (ASTF-125): ...and, without config.earlyChecks, nothing the proof is bound to moved while it ran (base, merge base,
    // environment, command identities). Last, so a more specific refusal above (leaf RED, S2's candidate_moved) names the cause.
    if (!earlyChecksOn(S) && !sameBinding(inputsBefore, proofInputs(E, candidate))) {
      S.local_proof = { candidate_id: null, commands, seq: S.seq, dropped: ['proof_inputs_changed'] };
      return gateNo('proof_inputs_changed', ['the proof inputs (base, merge base, environment or a command identity) changed while the proof ran']);
    }
    S.local_proof = { candidate_id: candidate, commands, seq: S.seq, ...(spec_results ? { spec_results } : {}), ...(earlyChecksOn(S) ? proofExtras(commands, inputsBefore) : { inputs: inputsBefore }),
      ...(successionOn(S) ? { base_commit: S.base.merge_base, generation: S.succession.g } : {}) }; // PR-4b: the proof is bound to the base and generation
    recordRenewal(S, 'local_proof', null, S.seq);
    if (sec) current.control_pairs = controlPairs(E, sec, candidate);
    // Git-ignored artifacts and evidence are outside the candidate id: re-derive them from what the proof left.
    rebind();
    current.artifact_digests = io.artifactDigests(E.ctx.repoRoot, input.artifacts);
    note(S, 'LOCAL_PROOF', { candidate_id: candidate, passed: commands.length > 0 && commands.every(c => c.result === 'pass') });
    v = gateShipReady({ state: E.S, current });
  } else if (input.proof_diagnosis !== undefined) { // B59: a diagnosis applies only to the proof run it unblocks (never stored ahead of a failure)
    return gateNo('proof_diagnosis_invalid', [...(v.ok ? [] : v.reasons), `proof_diagnosis given, but ship-ready runs no proof now (${v.ok ? 'the proof of this candidate already passed' : 'see the other reasons'})`],
      { judgment_point: true, ...(v.ok ? {} : { missing: v.missing }) }); // ASTF-124: an owed RED (red_missing) stays among the reasons
  }
  // ASTF-164 (BRD 14.8, 19.7): every security subject's outcome on this candidate's proof, reported with a refusal and with SHIP_READY
  const outcomesOf = () => (sec && E.S.local_proof?.candidate_id === candidate
    ? securityOutcomes(E.S, { candidate, pairs: controlPairs(E, sec, candidate), specs: sec.events.pairs, dropped: sec.na }) : []);
  // ASTF-165 (BRD 14.8, 14.9): every mandatory check is verified by THIS proof or judged not applicable; the outcomes are kept
  const unchecked = v.ok ? checkUnprovenRefusal(S, S.local_proof) : null;
  if (unchecked) { // the supervisor routes it: the verification is made to run (a failed command is already a proof failure)
    recordPending(S, candidate, { kind: 'checks', categories: unverifiedChecks(unchecked.security_checks).map(c => c.category), unproven: unverifiedChecks(unchecked.security_checks).map(c => `${c.category} ${c.status}`) });
    return { ...unchecked, security_outcomes: outcomesOf() };
  }
  const unfixed = v.ok ? await examShipRefusal(E, candidate) : null; // ASTF-166
  if (unfixed) return unfixed;
  S = E.S;
  const checks = v.ok ? checkResults(S, S.local_proof) : [];
  const exam = v.ok ? examSummary(S) : [];
  // ASTF-151: a deferred stage the project runs now (the change or a moved base added it) is never signed off as future work
  const available = v.ok && S.stage ? availabilityRefusal(retainedStagePolicy(S), E.ctx.repoRoot, idShip?.base ?? S.base) : null;
  // a failed read is not a verdict on the plan: it throws, so the step is retried instead of latching a refusal
  if (available?.code === 'stage_availability_unreadable') throw Object.assign(new Error(`${available.code}: ${available.message}`), { code: available.code });
  if (available) return gateNo(available.code, [available.message], { judgment_point: true });
  const outcomes = outcomesOf();
  // PR-3: a config.stagePolicy run binds (or re-binds, keyed by row) its open stage obligations to this candidate; SHIP_READY covers the merge stage only.
  const stage = v.ok && S.stage ? shipStage(S, candidate, idShip?.base?.merge_base ?? S.base?.merge_base ?? null) : null;
  // ASTF-126: a proof this gate ran can rewrite a node's declared (even ignored) input or output without moving the candidate
  const left = v.ok ? E.nodeDrift?.() ?? [] : [];
  if (left.length) return gateNo(left[0].code, left.map(j => `${j.node}: ${j.reason}`), { judgment_point: true });
  if (v.ok && S.ship_ready?.candidate_id !== candidate) {
    note(S, 'SHIP_READY', { candidate_id: candidate });
    S.ship_ready = { candidate_id: candidate, seq: S.seq, ...(idShip ? { base: idShip.base } : {}), ...(outcomes.length ? { security_outcomes: outcomes } : {}) };
    // PR-4b: each generation's SHIP_READY is its own event (a clean rebase keeps the candidate id); without succession the event is unchanged
    const gen = successionOn(S) && S.succession.g > 0 ? S.succession.g : null;
    S.outbox.push({ run_id: S.run_id, event: 'SHIP_READY', event_id: 'ship-ready-' + candidate + (gen ? `-g${gen}` : ''), candidate_id: candidate, timestamp: new Date().toISOString(), ...(stage ?? {}), ...(checks.length ? { security_checks: checks } : {}), ...(exam.length ? { adversarial: exam } : {}), ...(outcomes.length ? { security_outcomes: outcomes } : {}),
      ...(successionOn(S) ? { generation: S.succession.g } : {}) });
  } else if (v.ok && idShip) S.ship_ready.base = idShip.base; // S-28a: a RETRY re-freeze of the same candidate moves the base of record
  return { judgment_point: false, ...v, ...(checks.length ? { security_checks: checks } : {}), ...(exam.length ? { adversarial: exam } : {}), ...(outcomes.length ? { security_outcomes: outcomes } : {}), ...(stage ? { stage } : {}), ...(earlyChecksOn(S) ? { final_gates: 'required' } : {}), ...(obligations ? { obligations: { block_format: obligations.block_format, counts: obligations.counts,
    matrix_digest: obligations.matrix_digest, matrix: obligations.matrix } } : {}) };
}

// ---- S-01b2 P5r: runner-backed test-kind evidence at freeze (design rev 6 sections 3 and 5.1) ----------------

/**
 * CLAIM: L-ran only. A record says the engine itself ran the declared runner on this evidence identity and received, through
 * the sealed channel (FX), a report in which a test carrying the marker in its own title executed and passed. It does not say
 * the test is meaningful (mutation testing and independent review cover that), and RED never counts (only `evidence` attempts
 * build records). LIMIT (R3): the identity is taken before the launch, after the run (P4r `candidate_moved`) and again by the
 * re-issued call; a runner that changes a covered file and restores it before the run ends is NOT detected by this bracket.
 */
let tkModules = null;
/** The P4r modules and risk-floor, loaded only by an active run (an inactive run never imports them). */
export const testKindsModules = async () => (tkModules ??= { io: await import('./engine-test-kinds-io.mjs'), reuse: await import('./engine-test-kinds-reuse.mjs'),
  rf: await import('./risk-floor.mjs'), tk: await import('./test-kinds.mjs') });
/** Active run: policy version 2 semantics (run-engine.mjs load refuses a partial combination with test_kinds_state_missing). */
export const testKindsOn = (E) => E.policy?.semantics?.testKinds === true;
const REPORT_FD = '/dev/fd/3';
/** FX's typed refusals (and its `bad_input`): kept with their own code, stored, never retried and never read as a run that failed. */
export const TYPED_RUNNER_REFUSALS = new Set([...io.RUNNER_REFUSALS, 'bad_input']);
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The `{cmd, args}` that runs for `entry` on `files`: `{report}` -> /dev/fd/3, `{files}` -> the files; null when `{files}` has none. */
export function evidenceCommand(entry, files) {
  const withFiles = entry.args.includes('{files}');
  if (withFiles && !files.length) return null;
  return { cmd: entry.cmd, args: [...entry.args.filter(a => a !== '{files}').map(a => a.replace('{report}', REPORT_FD)), ...(withFiles ? files : [])] };
}

/**
 * FX's sealed gateRunner result -> P4r's `report` (text + provenance), or `{ code }`. The text is the report bytes decoded
 * strictly (invalid UTF-8 is evidence_unavailable) and `report_sha256` hashes exactly that text; a truncated report is
 * evidence_budget_exceeded and a timeout evidence_run_failed. `sealed` holds because gateRunner accepted the frame;
 * `quiesced` because retire() proved the group gone.
 */
export function sealedReport(r, { attempt_id, evidence_id_before, binding_verified, runner_version }) {
  if (r.timedOut === true) return { code: 'evidence_run_failed' };
  if (r.report_truncated === true) return { code: 'evidence_budget_exceeded' };
  let text;
  try { text = r.report ? UTF8.decode(r.report) : ''; } catch { return { code: 'evidence_unavailable' }; }
  return { report: { text, runner_id: 'vitest', runner_version, attempt_id, exit_code: r.exitCode, report_sha256: createHash('sha256').update(text).digest('hex'),
    report_eof: r.report_eof === true, sealed: true, quiesced: true, binding_verified, evidence_id_before } };
}

/** The version of the runner the repository has installed (`node_modules/vitest/package.json`), or null (refused: never guessed). */
function runnerVersion(repo) {
  try { const v = JSON.parse(readFileSync(join(repo, 'node_modules', 'vitest', 'package.json'), 'utf8')).version; return typeof v === 'string' ? v : null; } catch { return null; }
}

/** Everything a decision derives, from scratch: identity, the {files} to run, the command, reassessed classes, the verdict. */
function derive(E, M, point) {
  const S = E.S, T = S.test_kinds, name = T.entry, entry = flatEntry(name, S.config.testCommands[name]), repo = E.ctx.repoRoot;
  const cls = S.classification ?? { complexity: 'medium', severity: T.floor.claimed };
  let c;
  try { c = M.io.candidate(repo, T.base_sha, S.pinned_exclusions); } catch (e) { const r = M.io.refusalOf(e, 'evidence_unavailable'); return { refusal: gateNo(r.code, [`test-kind evidence identity: ${r.detail ?? r.code}`]) }; }
  const ctx = { work: 0, max: 1e6, glob: { steps: 0 } }, globs = M.io.matcher([...M.io.BUILTIN_TEST_GLOBS, ...T.tests.globs]), covers = M.io.matcher(entry.covers);
  const command = evidenceCommand(entry, c.paths.filter(p => M.io.applicable(c.top, p, globs, covers, ctx) === null));
  const rf = M.rf.reassess({ repo, base: T.base_sha, head: 'WORKTREE', recordedLine: `${T.floor.line}\nclassification: complexity=${cls.complexity}`, claimed: cls.severity, ai: T.floor.ai, complexity: cls.complexity });
  if (!rf.ok) return { refusal: gateNo('risk_floor_unavailable', [`risk-floor reassess: ${rf.errors.join(', ')}`]) };
  const rec = T.records[name], records = command && rec ? { [name]: rec } : {}; // nothing to run: a stored record cannot be current
  const v = M.reuse.tkVerdict({ repo, baseSha: T.base_sha, exclusions: S.pinned_exclusions, dagDigest: S.dag_digest.replace(/^sha256:/, ''), entries: [entry],
    commands: command ? { [name]: command } : {}, records, tests: { globs: T.tests.globs }, bound: T.bound, declaration: T.declaration, reassessed: rf.floor_classes }, point);
  return { c, entry, command, v, classes: rf.floor_classes, classification: rf.classification, digest: command && M.io.commandDigest(command.cmd, command.args) };
}
const verdictReasons = (v) => [`test kinds ${v.code}: missing ${[...v.missing_kinds.map(k => `kind:${k}`), ...v.unmapped_items.map(i => `plan:${i}`)].join(', ') || 'none'}`
  + `; records ${JSON.stringify(v.records)}; runner_uncovered ${v.voids?.runner_uncovered ?? 0}${v.detail ? `; ${v.detail}` : ''} (claim ${v.claim})`];

/**
 * ensureEvidence(E, point[, expected]) -> null (inactive) | { ok: true, evidence_id } | a gate refusal. Run-then-return: when no
 * stored record satisfies section 3 and there is a command to run, it runs the runner (sealed, report channel), stores the record
 * (or the refusal, per evidence identity and command, so the same bytes never run twice) and returns `evidence_refreshed`
 * WITHOUT deciding: the re-issued identical call re-derives binding, candidate, units and the verdict. `expected` (S2): decide
 * only, never run, and refuse unless the identity is still `expected`.
 */
export async function ensureEvidence(E, point, expected) {
  if (!testKindsOn(E)) return null;
  const M = await testKindsModules(), S = E.S, T = S.test_kinds;
  const d = derive(E, M, point);
  if (d.refusal) return d.refusal;
  if (point !== 'S2') note(S, 'RISK_REASSESSED', { point, classes: d.classes });
  const stored = T.refused && T.refused.evidence_id === d.c.evidence_id && T.refused.command_digest === d.digest ? T.refused : null;
  if (stored) return gateNo(stored.code, [`the evidence run on this identity was refused (${stored.code}, attempt ${stored.attempt_id}); change the candidate to run again`], { judgment_point: TYPED_RUNNER_REFUSALS.has(stored.code) });
  const state = d.v.records?.[T.entry];
  if (expected === undefined && d.command && (state === 'absent' || state?.startsWith('stale:'))) return runEvidence(E, M, d, point);
  if (expected !== undefined && d.c.evidence_id !== expected) return gateNo('candidate_moved', [`the evidence identity moved from ${expected} to ${d.c.evidence_id} during the proof`]);
  return d.v.status === 'pass' ? { ok: true, evidence_id: d.c.evidence_id } : gateNo(d.v.code, verdictReasons(d.v));
}

/** V (informational): the verdict over the stored record; never runs, writes or blocks, and is computed only while nothing is live. */
export async function testKindsStatus(E) {
  const T = E.S.test_kinds;
  if (E.S.attempts.some(a => LIVE.includes(a.status))) return { state: 'not_computed', code: null, missing: [], evidence_id: null };
  const d = derive(E, await testKindsModules(), 'V');
  if (d.refusal) return { state: 'none', code: d.refusal.code, missing: [], evidence_id: null };
  const r = d.v.records?.[T.entry];
  return { state: r === 'current' ? 'current' : T.records[T.entry] ? 'stale' : 'none', code: d.v.code ?? 'pass',
    missing: [...d.v.missing_kinds.map(k => `kind:${k}`), ...d.v.unmapped_items.map(i => `plan:${i}`)], evidence_id: d.c.evidence_id };
}

async function runEvidence(E, M, d, point) {
  const S = E.S, T = S.test_kinds, repo = E.ctx.repoRoot;
  if (S.attempts.some(a => LIVE.includes(a.status))) return gateNo('evidence_unquiet', ['another attempt is live: the evidence run waits until nothing runs beside it']);
  const a = { attempt_id: 'att-' + randomUUID(), kind: 'evidence', node: T.entry, status: 'intent', started_at: new Date().toISOString() };
  S.attempts.push(a);
  await E.commit();
  let result, typed = null;
  try {
    const launch = await runnerDeps(E).spawnRunner({ attempt_id: a.attempt_id, command: d.command, report: true }); // D10: no time limit
    Object.assign(a, { pid: launch.pid, pgid: launch.pgid, leader_start: leaderStart(launch.pgid), status: 'running' });
    armAttempt(S, a, estimateMs(S.config.timeoutMs), E.ctx.deadlineClock); // S1: durable run only (D10: telemetry record)
    await E.commit();
    launch.release();
    result = await launch.done;
  } catch (e) { typed = TYPED_RUNNER_REFUSALS.has(e?.code) ? e.code : null; result = { exitCode: null, timedOut: false, error: e.message, quiescent: true }; } // retire() decides
  if (!(await retireRunner(S, a, E.alive, result, () => E.verifyBinding()))) {
    a.status = 'unknown';
    const reason = `cannot prove evidence runner group ${a.pgid ?? a.pid} (${T.entry}) has exited; no evidence recorded`;
    if (!S.judgments.some(j => j.code === 'quiescence_unknown' && j.node === T.entry)) S.judgments.push(judgment('quiescence_unknown', T.entry, reason));
    await E.commit();
    return gateNo('quiescence_unknown', [reason], { judgment_point: true });
  }
  a.envelope = { exitCode: result.exitCode ?? null, timedOut: result.timedOut === true, ...(typed ? { error_code: typed } : {}) };
  const unbound = E.verifyBinding(); // the runner ran repository code: binding drift is reported, nothing is stored
  if (unbound.length) { await E.commit(); return gateNo(unbound[0].code, [`the evidence run drifted the approval binding: ${unbound.map(j => j.reason).join('; ')}`], { judgment_point: true }); }
  const version = runnerVersion(repo);
  const mapped = typed ? { code: typed } : version === null ? { code: 'evidence_unavailable', detail: 'runner_version_unreadable' }
    : sealedReport(result, { attempt_id: a.attempt_id, evidence_id_before: d.c.evidence_id, binding_verified: true, runner_version: version });
  const built = mapped.code ? { ok: false, ...mapped } : M.io.buildRecord({ repo, baseSha: T.base_sha, exclusions: S.pinned_exclusions, entry: d.entry,
    commandArgs: d.command.args, tests: { globs: T.tests.globs }, dagDigest: S.dag_digest.replace(/^sha256:/, ''), report: mapped.report });
  if (built.ok) {
    T.records[T.entry] = built.record;
    T.refused = null;
    note(S, 'TEST_KINDS_EVIDENCE', { point, attempt_id: a.attempt_id, evidence_id: built.record.evidence_id, counts: built.record.counts });
    await E.commit();
    return gateNo('evidence_refreshed', [`the engine ran ${T.entry} (attempt ${a.attempt_id}) and stored its record; re-issue the identical call to decide on it`]);
  }
  T.refused = { evidence_id: d.c.evidence_id, command_digest: d.digest, code: built.code, ...(built.detail ? { detail: built.detail } : {}), attempt_id: a.attempt_id };
  note(S, 'TEST_KINDS_REFUSED', { point, attempt_id: a.attempt_id, code: built.code });
  await E.commit();
  return gateNo(built.code, [`the evidence run ${a.attempt_id} was refused: ${built.code}${built.detail ? ` (${built.detail})` : ''}`], { judgment_point: TYPED_RUNNER_REFUSALS.has(built.code) });
}

// ---- security policy 2 (AIS-HARNESS-4 Wave B) ----------------------------------------------------

/** ASTF-134: a classed policy-2 run takes builder declarations (engine-security-decl.mjs). */
const declarationsOnRun = (S) => classedAuthority(S) && securityOn(S);
/** security-plan.mjs's refusals of input it cannot read (its exit-1 codes). */
const INPUT_REFUSALS = ['bad_input', 'fact_out_of_vocabulary', 'surface_facts_mismatch'];

let securityPlanModule = null;
/** security-plan.mjs for the policy-2 security-gate paths (a legacy init can still load the module through test-kinds.mjs). */
export const securityPlan = async () => (securityPlanModule ??= await import('./security-plan.mjs'));
/** loadCatalog options: the installed catalog, or ctx.catalogFile (an in-process test seam; no CLI flag). */
export function catalogOptions(ctx, config) {
  // ASTF-197: a run approved against an earlier catalog reads the retained bytes of exactly that digest
  const file = ctx.catalogFile ?? storedCatalog(ctx.repoRoot, ctx.ticket, config?.catalogDigest);
  return file ? { catalogPath: file } : {};
}

/**
 * Everything a policy-2 decision on `candidate` reads, re-derived per call: the installed catalog, the
 * effective pairs (DAG coverage + trusted addenda) and the freshness tuple (candidate, approved plan
 * digest, catalog digest, effective addendum set). ASTF-133 (BRD 7.4): no waiver is read; every effective pair is proven.
 */
export async function securityContext(E, candidate) {
  const sp = await securityPlan();
  const catalog = sp.loadCatalog(catalogOptions(E.ctx, E.S.config));
  const events = securityEvents(E.S);
  const tuple = { candidate_id: candidate, plan_digest: E.S.plan_digest, catalog_digest: catalog.ok ? catalog.digest : null,
    addendum_set: events.addenda.map(a => a.addendum_id).sort() };
  // F12a: the approved block (bound by the plan digest) and its dropped pairs still not effective (an addendum reopens one).
  const block = sp.parsePlanSecurityBlock(io.readIfExists(E.P.plan) ?? '');
  const na = pendingNa(block, events);
  const formatMismatch = (block?.policy === 3) !== (E.policy?.semantics?.securityObligations === true);
  return { sp, catalog, events, tuple, block, na, formatMismatch, root: E.ctx.repoRoot };
}
const coverageOf = (sec) => ({ catalog_digest: sec.tuple.catalog_digest, addendum_set: [...sec.tuple.addendum_set] });
const sameTuple = (a, b) => Boolean(a) && ['candidate_id', 'plan_digest', 'catalog_digest'].every(k => a[k] === b[k])
  && JSON.stringify(a.addendum_set) === JSON.stringify(b.addendum_set);

/** F12a: the approved dropped pairs no trusted addendum has made effective (a reopened pair needs a proof, not a dropped-pair NOT_APPLICABLE row). */
export function pendingNa(block, events) {
  if (block?.policy !== 3) return [];
  const effective = new Set(events.pairs.map(pairKey));
  return block.na_pairs.filter(n => !effective.has(n.pair_id));
}

/** Policy-2 event problems every security decision refuses on (judgment points: the owner resolves them). */
export function securityRefusal(sec) {
  const jp = { judgment_point: true };
  if (!sec.catalog.ok) return gateNo('catalog_unavailable', [`the control catalog is unavailable (${sec.catalog.code}): ${(sec.catalog.reasons ?? []).join('; ')}`], jp);
  if (sec.formatMismatch) return gateNo('security_pairs_mismatch', ['the approved §3a block format and the run\'s recorded policy version disagree (a format-3 block needs policy_version 3 or 4, and only it)'], jp);
  const { conflicts, outside, forged, addenda } = sec.events;
  if (conflicts.length) return gateNo('addendum_conflict', conflicts.map(c => `${c.addendum_id}: ${c.reason}`), jp);
  if (outside.length) return gateNo('addendum_outside_contract', outside.map(c => `${c.addendum_id}: ${c.reason} (a necessary spec path outside the node's writes is a recorded deviation first; otherwise the plan is re-approved)`), jp);
  const trustedIds = new Set(addenda.map(a => a.addendum_id));
  const open = forged.addenda.filter(e => !trustedIds.has(e.addendum_id));
  if (open.length) return gateNo('addendum_required', open.map(e => `SECURITY_ADDENDUM ${e.addendum_id} appeared while dispatched work could run, so it is not `
    + 'authority and adds nothing; once status shows nothing live (and no leftover process group of a finished attempt is alive), it is re-appended (owner or factory class) as a distinct line'), jp);
  // an id-less non-owner line adds nothing and blocks nothing (no owner line could ever share its id)
  const pendingClass = (sec.events.unclassed ?? []).filter(u => typeof u.addendum_id === 'string' && !trustedIds.has(u.addendum_id));
  if (pendingClass.length) return gateNo('addendum_required', pendingClass.map(u => `${u.reason}; append it again with an actor class (the same addendum_id applies)`), jp);
  return null;
}

/** The recorded reassessment must be of exactly this tuple (gate reassess records it). */
export function reassessRefusal(S, sec) {
  const r = S.security?.reassessed;
  if (sameTuple(r, sec.tuple)) return null;
  const parts = !r ? ['no reassessment recorded'] : ['candidate_id', 'plan_digest', 'catalog_digest', 'addendum_set']
    .filter(k => JSON.stringify(r[k]) !== JSON.stringify(sec.tuple[k])).map(k => `${k} changed since the reassessment`);
  return gateNo('reassess_stale', [`run gate reassess on the current candidate first: ${parts.join(', ')}`]);
}

/** Ship-ready: the original review behind the authorizing record must have covered the current catalog and addenda. */
export function coverageRefusal(S, sec) {
  const chain = S.review_chain, last = chain.at(-1);
  if (!last || !['original', 'confirmation'].includes(last.kind) || last.outcome !== 'PASS') return null; // gateShipReady: review_not_accepted
  const original = chain.find(r => r.review_execution === last.review_execution && r.kind === 'original');
  if (JSON.stringify(original?.security_coverage) === JSON.stringify(coverageOf(sec))) return null;
  return gateNo('security_review_stale', [`review ${last.review_execution} covered ${JSON.stringify(original?.security_coverage ?? null)}, now `
    + `${JSON.stringify(coverageOf(sec))}: the current controls need a fresh independent review after reassessment`]);
}

/**
 * An original review under policy 2: exactly one primary rule_row per effective pair, subject_id
 * '<boundary>:<control>'. ASTF-133 (BRD 7.4): an effective pair is never NOT_APPLICABLE (non-applicability
 * is by evidence only: a dropped pair's cited fact), and security_outcome NOT_TRIGGERED is refused while
 * any pair is effective.
 */
export function securityRowsRefusal(p, sec) {
  const rows = p.rule_rows, keys = sec.events.pairs.map(pairKey);
  const wrong = keys.map(k => [k, rows.filter(r => r.subject_id === k).length]).filter(([, n]) => n !== 1);
  if (wrong.length) return gateNo('incomplete_contract', wrong.map(([k, n]) => `primary.rule_rows must hold exactly one row with subject_id ${k} (found ${n})`));
  const escape = keys.filter(k => rows.find(r => r.subject_id === k).outcome === 'NOT_APPLICABLE');
  if (escape.length) return gateNo('security_row_escape', escape.map(k => `${k}: an effective pair is never NOT_APPLICABLE: its spec must PASS (non-applicability is shown by a cited fact at planning, never accepted at review)`));
  if (p.security_outcome === 'NOT_TRIGGERED' && keys.length)
    return gateNo('security_outcome_escape', ['security_outcome NOT_TRIGGERED while security pairs are effective']);
  return naRowsRefusal(p, sec);
}

/**
 * F12a accountability: every dropped (not applicable) pair still needs exactly one primary rule_row. NOT_APPLICABLE
 * agrees with its cited fact and its evidence must name a cited path; FAIL disputes the drop (recorded run-wide,
 * see disputedRefusal); PASS is refused (security_row_escape): a dropped pair has no spec, so nothing proves it.
 * security_outcome NOT_TRIGGERED (no effective pair) is refused here only for a current primary dropped-pair FAIL
 * row; second-opinion and earlier recorded disputes block confirmation and ship-ready instead (disputedRefusal).
 */
function naRowsRefusal(p, sec) {
  const na = sec.na ?? [], rows = p.rule_rows;
  if (!na.length) return null;
  const rowOf = (n) => rows.find(r => r.subject_id === n.pair_id);
  const wrong = na.map(n => [n.pair_id, rows.filter(r => r.subject_id === n.pair_id).length]).filter(([, c]) => c !== 1);
  if (wrong.length) return gateNo('incomplete_contract', wrong.map(([k, c]) => `primary.rule_rows must hold exactly one row with subject_id ${k} (a dropped pair; found ${c})`));
  const passed = na.filter(n => rowOf(n).outcome === 'PASS');
  if (passed.length) return gateNo('security_row_escape', passed.map(n => `${n.pair_id}: a dropped pair has no spec to PASS: NOT_APPLICABLE agrees with its cited fact, FAIL disputes it`));
  const paths = (n) => n.facts.map(f => String(n.evidence[f]).split(':')[0]);
  const uncited = na.filter(n => rowOf(n).outcome === 'NOT_APPLICABLE' && !paths(n).some(x => citesPath(rowOf(n).evidence, x)));
  if (uncited.length) return gateNo('incomplete_contract', uncited.map(n => `${n.pair_id}: a NOT_APPLICABLE row of a dropped pair must cite its evidence (${paths(n).join(' or ')})`));
  if (p.security_outcome === 'NOT_TRIGGERED' && na.some(n => rowOf(n).outcome === 'FAIL'))
    return gateNo('security_outcome_escape', ['security_outcome NOT_TRIGGERED while a dropped pair is disputed (its row is FAIL)']);
  return null;
}

/** Whether review evidence names `path` as a whole token (so `a.ts` is not cited by `data.ts` or `lib/src/a.tsx`). */
const citesPath = (evidence, path) => new RegExp(`(^|[\\s\`'"(\\[])${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s\`'")\\]:,;]|\\.(?:$|\\s))`).test(evidence);

/**
 * The dropped pairs an original review disputes: a primary row FAIL, or (F3) a second-opinion finding whose
 * `subject_id` names the dropped pair. Either records the run-wide dispute; reconciliation cannot dismiss it.
 */
export const naDisputes = (input, sec) => {
  const ids = new Set((sec.na ?? []).map(n => n.pair_id));
  const primary = (input.primary?.rule_rows ?? []).filter(r => ids.has(r?.subject_id) && r.outcome === 'FAIL').map(r => r.subject_id);
  const second = (Array.isArray(input.second_opinion?.findings) ? input.second_opinion.findings : []).filter(f => ids.has(f?.subject_id)).map(f => f.subject_id);
  return [...new Set([...primary, ...second])].sort();
};

/**
 * ASTF-164 (BRD 14.9): a refused dispute is the Factory's to resolve, add-only: the next reassessment owes the disputed pairs as
 * controls (ADD_CONTROLS), so their specs, addendum and implementation follow like any added pair.
 */
function owedDispute(S, candidate, refusal) {
  if (declarationsOnRun(S)) { S.security.dispute_owed = true; recordPending(S, candidate, null); delete S.security.reassessed; }
  return refusal;
}

/** Add `disputes` to the run-wide dispute list: add-only, sorted, never replaced by a later review (a RETRY cannot launder one). */
export function recordDisputes(S, disputes, reviewExecution) {
  if (!disputes.length) return;
  S.security ??= {};
  S.security.disputed_na = [...new Set([...(S.security.disputed_na ?? []), ...disputes])].sort();
  note(S, 'SECURITY_NA_DISPUTED', { review_execution: reviewExecution, pairs: disputes });
}

/**
 * F12a disputed-N/A hard stop: a dropped pair any accepted original review disputed (S.security.disputed_na, kept
 * run-wide so a RETRY review cannot launder it) blocks confirmation and ship-ready until it is EFFECTIVE again: only
 * a trusted SECURITY_ADDENDUM (owner or factory class, ASTF-134) reopens it (then it is proven like any pair) or a re-approved plan (a new run).
 * Repair and confirmation never clear it. A confirmation adds no dispute (known limitation L2, security-risk.md section 13).
 */
export function disputedRefusal(S, sec) {
  const effective = new Set(sec.events.pairs.map(pairKey));
  const open = (S.security?.disputed_na ?? []).filter(k => !effective.has(k));
  return open.length ? gateNo('security_na_disputed', open.map(k => `${k}: a reviewer disputed this dropped (not applicable) pair; repair and confirmation `
    + 'cannot clear it: an additive SECURITY_ADDENDUM (owner or factory class) reopens it (then it is proven like any pair), or the plan is re-approved'), { judgment_point: true }) : null;
}

/** F12a: the obligation matrix of a format-3 run on this security context (null for a format-2 run: unchanged). */
function obligationsOf(sec) {
  if (sec.block?.policy !== 3) return null;
  return sec.sp.obligationMatrix(sec.catalog, sec.block, { addenda: sec.events.addenda.flatMap(a => a.pairs.map(pairKey)) });
}

/** Ship-ready's matrix decision: { obligations (null for format 2), refusal (a gate refusal when the matrix does not verify) }. */
export function shipObligations(sec) {
  const obligations = obligationsOf(sec);
  return { obligations, refusal: obligations && !obligations.ok ? gateNo(obligations.code, obligations.reasons ?? [], { judgment_point: true }) : null };
}

/**
 * Per effective pair: proven when its RED slot (node RED, or the addendum's) holds every
 * pair spec exactly, the RED still binds (no spec rewritten, base unmoved: the placeholder-file
 * guard), and this candidate's local proof shows each spec 'pass'.
 */
function controlPairs(E, sec, candidate, given) { // `given`: the spec results of a run not yet bound (B59 failedControls)
  const S = E.S;
  const results = given ?? (S.local_proof?.candidate_id === candidate ? S.local_proof.spec_results ?? [] : []);
  return sec.events.pairs.map(p => {
    const ev = p.addendum ? S.gates.red_addendum?.[`${p.addendum}/${p.node}`] : S.gates.red?.[p.node];
    const red = uncompared(S, p.addendum ? `${p.addendum}/${p.node}` : p.node) // G11: no comparison, the candidate pass decides
      || Boolean(ev) && p.specs.every(s => (ev.specs ?? []).some(x => x.file === s.file && x.name === s.name)) && !redChanges(E, ev);
    const pass = p.specs.every(s => results.some(r => r.file === s.file && r.name === s.name && r.status === 'pass'));
    return { boundary: p.boundary, control: p.control, proven: red && pass, red, pass };
  });
}

/**
 * Added lines per file of a `git diff` text: Map(path -> lines). Header state per file: `diff --git`
 * starts a file, `--- ` arms its header, and `+++ ` is the file header only while armed (after `--- `,
 * before the file's first `@@`); inside a hunk every '+' line is an added line, even one that reads
 * `+++ ` (an added source line starting with '++ ').
 */
export function addedLinesByFile(text) {
  const added = new Map();
  let cur = null, armed = false, inHunk = false;
  for (const l of text.split('\n')) {
    if (l.startsWith('diff --git ')) { cur = null; armed = false; inHunk = false; continue; }
    if (!inHunk && l.startsWith('--- ')) { armed = true; continue; }
    if (armed && l.startsWith('+++ ')) {
      armed = false;
      cur = l.startsWith('+++ b/') ? l.slice(6) : null;
      if (cur !== null && !added.has(cur)) added.set(cur, []);
      continue;
    }
    if (l.startsWith('@@')) { inHunk = true; armed = false; continue; }
    if (inHunk && cur !== null && l.startsWith('+')) added.get(cur).push(l.slice(1));
  }
  return added;
}

const MAX_ADDED_BYTES = 1024 * 1024;
/**
 * The candidate's changed paths with their added lines (git diff from baseRef: config.base, or a pinned run's merge base, so a
 * branch made from an older local base never shows the upstream commits reversed as added lines; a path not in the diff is read
 * whole when it is at most MAX_ADDED_BYTES, else it contributes no added lines: path signals only).
 */
function changedFiles(E, paths) {
  const root = E.ctx.repoRoot, added = new Map();
  const r = onBase(E.S, () => spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '-U0', baseRef(E.S), '--'],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 60000, env: scrubbedGitEnv() }));
  if (r.status === 0) for (const [p, lines] of addedLinesByFile(r.stdout)) added.set(p, lines);
  return paths.map(p => {
    if (added.has(p)) return { path: p, added: added.get(p) };
    try { const b = readFileSync(join(root, p)); return { path: p, added: b.length <= MAX_ADDED_BYTES ? b.toString('utf8').split(/\r?\n/) : [] }; }
    catch { return { path: p, added: [] }; }
  });
}

/**
 * The Design Contract of `nodes` (an array): every node's writes, each a file or a directory (`w` and
 * `w/**`), as security-plan.mjs reassess matches changed and surface paths against it. The one derivation
 * shared by gate reassess and init (bindSecurity); a DAG with no writes gets a contract nothing matches.
 */
export function designContract(nodes) {
  const contract = [...new Set(nodes.flatMap(n => n.writes.flatMap(w => [w, `${w}/**`])))].sort();
  return contract.length ? contract : ['\u0000no-design-contract'];
}


/**
 * gate reassess (policy 2): security-plan.mjs reassess over the candidate's changed files (paths and
 * added lines), the Design Contract (designContract of the DAG nodes), the input `surfaces` (a new
 * boundary the change introduces; reassess unites them with the approved §3a block's) and the trusted
 * addenda. UNCHANGED records S.security.reassessed (the freshness tuple) and a
 * SECURITY_REASSESSED event; an unclassified signal -> reassess_unclassified; ADD_CONTROLS not yet
 * covered by a trusted addendum -> addendum_required (with the suggested addendum); REAPPROVAL ->
 * S.security.reapproval, a judgment that stops drive and every gate (verifyBinding).
 */
async function reassessGate(E, input, candidate) {
  const S = E.S;
  // S-28a: the repository identity FIRST, from ONE snapshot (so no ls-remote goes to a re-pointed URL), then S-12's base check BY that
  // snapshot: one base check for both modes; a flag-off run calls pinnedBaseRefusal(E) exactly as before
  const idNo = repoIdentityOn(S) ? checkedIdentity(E, 'reassess') : null;
  if (idNo && !idNo.ok) return idNo;
  const baseNo = pinnedBaseRefusal(E, idNo?.record); // S-12: a pinned base is verified first; its refusals never latch
  if (baseNo) return baseNo;
  const sec = await securityContext(E, candidate);
  const refusal = securityRefusal(sec);
  if (refusal) return refusal;
  const plan = io.readIfExists(E.P.plan) ?? '';
  // The input surfaces pass straight through: reassess unites them with the approved ones (an identical one is
  // that surface; one that redefines an approved boundary id is refused bad_input; one outside the Design
  // Contract is a REAPPROVAL basis).
  // ASTF-134: a builder's recorded declarations join the input (add-only: an approved or input boundary is never redefined, an input
  // classification wins, a rejected signal is never closed again); a declaration reassess cannot read is dropped alone and recorded
  const approved = sec.block?.surfaces ?? [];
  const dropped = () => new Set((S.security?.dropped ?? []).map(x => x.key));
  // ASTF-199: the claims that a signalled file is no boundary, checked against this candidate
  const claims = surfaceClaims(S, { read: (p) => { try { return readFileSync(join(E.ctx.repoRoot, p)); } catch { return null; } },
    cited: (c) => { const v = sec.sp.verifyCitations({ policy: 3, surfaces: [{ boundary_id: 'claim', path: c.split(':')[0], evidence: { claim: c } }] }, { root: E.ctx.repoRoot }); return v.ok || v.reasons; } });
  const outdated = () => (claims.changed.length ? { stale: claims.changed } : {});
  let decl = declaredInputs(S, { approved, input, dropped: dropped(), stale: claims.stale });
  const run = (d) => sec.sp.reassess({ plan, catalog: sec.catalog, inventory: { candidate_id: candidate, surfaces: [...(input.surfaces ?? []), ...d.surfaces] },
    // PR-3: a stage run's declared artifacts (exact .specs/ paths of the RETAINED approved line) are inside the Design Contract
    changed: { contract_paths: [...designContract(Object.values(S.nodes)), ...requiredArtifacts(S.risk_labels, S.ticket), ...(S.stage ? retainedStagePolicy(S).artifacts : [])], files: changedFiles(E, E.candidatePaths ?? []) },
    classifications: [...(input.classifications ?? []), ...d.classifications], addenda: sec.events.addenda.map(a => ({ pairs: a.pairs.map(pairKey) })), notSurfaces: claimsOn(S) ? d.classifications.filter(c => c.no_boundary !== undefined).map(c => c.signal_id) : [] });
  let res = run(decl);
  const unreadable = (r) => !r.ok && INPUT_REFUSALS.includes(r.code);
  if (unreadable(res) && (decl.surfaces.length || decl.classifications.length) && !unreadable(run({ surfaces: [], classifications: [] }))) {
    // add the declared items one at a time (surfaces first) and drop exactly the ones that make the input unreadable
    const kept = { surfaces: [], classifications: [] };
    for (const [type, x] of [...decl.surfaces.map(x => ['surface', x]), ...decl.classifications.map(x => ['classification', x])]) {
      const list = type === 'surface' ? kept.surfaces : kept.classifications;
      list.push(x);
      const r = run(kept);
      if (!unreadable(r)) continue;
      list.pop();
      S.security ??= {};
      (S.security.dropped ??= []).push({ key: droppedKey(type, x), type, id: type === 'surface' ? x.boundary_id : x.signal_id, code: r.code, reasons: r.reasons ?? [], seq: S.seq ?? 0 });
      note(S, 'SECURITY_DECLARATION_DROPPED', { key: droppedKey(type, x), code: r.code });
    }
    decl = declaredInputs(S, { approved, input, dropped: dropped(), stale: claims.stale });
    res = run(decl);
  }
  const used = decl;
  const declaredUsed = { surfaces: used.surfaces.map(x => x.boundary_id), classifications: used.classifications.map(c => c.signal_id).filter(id => (res.classifications_used ?? []).includes(id)),
    paths: Object.fromEntries(used.surfaces.map(x => [x.boundary_id, x.path])) };
  if (!res.ok) {
    if (res.code === 'classification_missing') {
      if (declarationsOnRun(S)) recordPending(S, candidate, { kind: 'unclassified', ...outdated(), signals: res.unclassified ?? [], paths: (res.signals ?? []).filter(x => (res.unclassified ?? []).includes(x.id)).map(x => x.path) }); // ASTF-134
      return gateNo('reassess_unclassified', res.reasons, { unclassified: res.unclassified ?? [], signals: res.signals ?? [] });
    }
    // ASTF-134: a format-3 signalling path with no surface at it is owed a declared surface: the same correction as an unclassified signal
    if (res.code === 'surface_inventory_incomplete' && declarationsOnRun(S) && Array.isArray(res.gaps)) {
      recordPending(S, candidate, { kind: 'unclassified', ...outdated(), signals: claimsOn(S) ? res.gaps.flatMap(g => g.kinds.map(k => `${k}@${g.path}`)) : res.gaps.map(g => `inventory-gap@${g.path}`), paths: res.gaps.map(g => g.path) });
      return gateNo(res.code, res.reasons, { gaps: res.gaps });
    }
    if (['plan_block_missing', 'plan_block_invalid'].includes(res.code)) return gateNo('security_pairs_mismatch', res.reasons, { judgment_point: true });
    if (['catalog_missing', 'catalog_invalid'].includes(res.code)) return gateNo('catalog_unavailable', res.reasons, { judgment_point: true });
    return gateNo(res.code, res.reasons ?? []);
  }
  const relied = used.classifications.filter(c => claimsOn(S) && c.no_boundary !== undefined && declaredUsed.classifications.includes(c.signal_id));
  if (relied.length) { // ASTF-199: resting on a claim, the review judges every classification used, one the gate input gave included
    declaredUsed.classifications = res.classifications_used;
    declaredUsed.claims = relied.map(c => ({ signal_id: c.signal_id, reason: c.reason, no_boundary: c.no_boundary }));
  }
  S.security ??= {};
  const disputedOwed = S.security.dispute_owed && res.outcome !== 'REAPPROVAL'
    ? (S.security.disputed_na ?? []).filter(k => !securityEvents(S).pairs.some(p => pairKey(p) === k)) : [];
  if (disputedOwed.length) res = { ...res, outcome: 'ADD_CONTROLS', delta_pairs: [...new Set([...(res.delta_pairs ?? []), ...disputedOwed])] };
  if (res.outcome === 'REAPPROVAL') {
    if (declarationsOnRun(S)) recordPending(S, candidate, null); // ASTF-134: nothing for the Factory to ADD (BRD 7.2); a basis of out-of-plan paths only is answered by a factory deviation (ASTF-216 E2), any other is the owner's
    S.security.reapproval = { candidate_id: candidate, basis: res.reapproval_basis, seq: S.seq ?? 0 };
    note(S, 'SECURITY_REAPPROVAL', { candidate_id: candidate });
    return gateNo('security_reapproval', res.reasons, { judgment_point: true, outcome: res.outcome, reapproval_basis: res.reapproval_basis });
  }
  if (res.outcome === 'ADD_CONTROLS' && declarationsOnRun(S)) { // ASTF-134: with each delta boundary's path (its owner implements its controls)
    const at = new Map([...approved, ...(input.surfaces ?? []), ...used.surfaces].map(x => [x.boundary_id, x.path]));
    const bounds = [...new Set(res.delta_pairs.map(k => k.slice(0, k.lastIndexOf(':'))))];
    recordPending(S, candidate, { kind: 'add_controls', delta_pairs: res.delta_pairs, boundary_paths: Object.fromEntries(bounds.filter(b => at.has(b)).map(b => [b, at.get(b)])) });
  }
  if (res.outcome === 'ADD_CONTROLS') return gateNo('addendum_required', res.delta_pairs.map(p => `${p}: not in an effective pair or a trusted SECURITY_ADDENDUM`),
    { judgment_point: true, outcome: res.outcome, delta_pairs: res.delta_pairs, addendum: res.addendum });
  // ASTF-165: a mandatory check nothing answers is owed work (the supervisor routes it), never a clean reassessment
  const unanswered = checkMissingRefusal(S, (res.signals ?? []).map(x => x.id));
  if (unanswered) {
    recordPending(S, candidate, { kind: 'checks', categories: unanswered.categories });
    return unanswered;
  }
  note(S, 'SECURITY_REASSESSED', { candidate_id: candidate, outcome: res.outcome });
  S.security.reassessed = { ...sec.tuple, outcome: res.outcome, seq: S.seq,
    ...(declarationsOnRun(S) ? { signals: (res.signals ?? []).map(x => x.id), declared: declaredUsed } : {}) }; // ASTF-134: what the review must judge
  if (declarationsOnRun(S)) recordPending(S, candidate, null);
  S.outbox.push({ run_id: S.run_id, event: 'SECURITY_REASSESSED', event_id: `security-reassessed-${S.run_id}-${S.seq}`, candidate_id: candidate,
    outcome: res.outcome, plan_digest: sec.tuple.plan_digest, catalog_digest: sec.tuple.catalog_digest, addendum_set: sec.tuple.addendum_set,
    timestamp: new Date().toISOString() });
  return { ok: true, code: 'reassessed', judgment_point: false, reasons: [], outcome: res.outcome, signals: res.signals };
}

/** View judgments of a policy-2 run (none for a legacy run): a recorded REAPPROVAL and unresolved event problems. */
export function securityJudgments(S) {
  if (!securityOn(S)) return [];
  const out = [];
  if (S.security?.reapproval) out.push(judgment('security_reapproval', null, `reassessment of ${S.security.reapproval.candidate_id} needs REAPPROVAL: a new START and plan digest (WAIT_FOR_USER), unless its whole basis is out-of-plan paths a factory deviation adds (status deviation_requests)`));
  const ev = securityEvents(S), trustedIds = new Set(ev.addenda.map(a => a.addendum_id));
  for (const c of ev.conflicts) out.push(judgment('addendum_conflict', null, `${c.addendum_id}: ${c.reason}`));
  for (const c of ev.outside) out.push(judgment('addendum_outside_contract', null, `${c.addendum_id}: ${c.reason}`));
  for (const e of ev.forged.addenda.filter(x => !trustedIds.has(x.addendum_id))) out.push(judgment('addendum_required', null, `SECURITY_ADDENDUM ${e.addendum_id} is untrusted (appended while work was live); re-append it once nothing is live`));
  return out;
}

/** S5: what engine-prove.mjs needs from this module, passed in (no import cycle): the proof runner and ship-ready's control-pair predicate. */
/**
 * gate prove, then what ship-ready re-reads after its own proof (ASTF-126): a proof command can re-point the remote, move the local
 * base or rewrite a leaf's ignored spec without moving the candidate, so such a proof is bound to nothing.
 */
async function checkedProve(E, input, candidate) {
  // only what the proof itself changed is refused here; a change already there is reported by the gate that follows, as before
  const identity = () => { const v = identityStage(E, E.S.freeze?.base ? 'confirmation' : 'review'); return v && !v.ok ? v : null; };
  const owedBefore = leafRedRefusal(E), movedBefore = identity();
  const r = await proveGate(E, input, candidate, proveHooks);
  // ASTF-165 as at ship-ready: commands that passed but left a mandatory check unverified are owed the verification, not a code correction
  const unchecked = E.S.local_proof?.candidate_id === candidate && E.S.local_proof.commands.every(c => c.result === 'pass') ? checkUnprovenRefusal(E.S, E.S.local_proof) : null;
  if (unchecked) {
    recordPending(E.S, candidate, { kind: 'checks', categories: unverifiedChecks(unchecked.security_checks).map(c => c.category), unproven: unverifiedChecks(unchecked.security_checks).map(c => `${c.category} ${c.status}`) });
    await E.commit();
    return unchecked;
  }
  if (!r.ok) return r;
  const refusal = (movedBefore ? null : identity()) ?? (owedBefore ? null : leafRedRefusal(E));
  if (!refusal) {
    if (successionOn(E.S)) { // PR-4b: this proof is the generation's proof, bound to its base as ship-ready binds its own
      E.S.local_proof = { ...E.S.local_proof, base_commit: E.S.local_proof.inputs?.merge_base ?? E.S.base.merge_base };
      recordRenewal(E.S, 'local_proof', null, E.S.seq);
      await E.commit();
    }
    return r;
  }
  E.S.local_proof = { ...E.S.local_proof, candidate_id: null, dropped: [refusal.code] };
  Object.assign(E.S.prove_generation, { state: 'failed', ok: false, code: refusal.code });
  await E.commit();
  return refusal;
}

const proveHooks = { runProof, unprovenControls: async (E, candidate) => {
  // G11: a spec with no base comparison must pass in this proof, so it is refused (and corrected) here, before review
  const bound = E.S.local_proof?.candidate_id === candidate ? E.S.local_proof.spec_results ?? [] : [];
  const deferred = unpassed(E.S, bound).map(s => `${s.node}:${s.name}`);
  if (!securityOn(E.S)) return deferred;
  const sec = await securityContext(E, candidate);
  if (!sec.catalog.ok) return ['(catalog unavailable)'];
  const proof = E.S.local_proof?.candidate_id === candidate ? E.S.local_proof : null;
  return [...deferred, ...controlPairs(E, sec, candidate).filter(p => !p.proven).map(p => `${p.boundary}:${p.control}`),
    ...unverifiedChecks(checkResults(E.S, proof)).map(c => `check:${c.category} (${c.status})`)]; // ASTF-165
} };

/**
 * B59 (ASTF-183): the failure rows of the controls a proof run of `candidate` did not prove (from its own spec results, before
 * any drift check, so a drop cannot erase them): an effective pair
 * whose RED still binds and whose spec did not pass in it (a pair without binding RED is renewed by gate red, not by a re-run).
 * None when a command of the run never started (its spec is missing because nothing ran: infrastructure).
 */
async function failedControls(E, candidate, commands, spec_results, never = new Set()) {
  if (!spec_results || commands.some(c => never.has(c.name))) return []; // a command of this run never started (recordResult)
  const deferred = unpassed(E.S, spec_results).map(s => ({ name: `spec ${s.node}:${s.name}`, exit_code: null, class: 'verification' }));
  if (!securityOn(E.S)) return deferred;
  const sec = await securityContext(E, candidate);
  if (!sec.catalog.ok) return [{ name: 'controls', exit_code: null, error: 'the security catalog could not be loaded to evaluate the controls', class: 'verification' }]; // fail closed
  return [...deferred, ...controlPairs(E, sec, candidate, spec_results).filter(p => p.red && !p.pass).map(p => ({ name: `control ${p.boundary}:${p.control}`, exit_code: null, class: 'verification' })),
    // ASTF-165: a check spec that did not pass (a command's failure is already its own row)
    ...unverifiedChecks(checkResults(E.S, { commands, spec_results })).filter(c => c.source?.specs).map(c => ({ name: `check ${c.category} (${c.status})`, exit_code: null, class: 'verification' }))];
}

/** ASTF-164 (BRD 14.8): a gate prove refusal over a proof of this candidate reports the security outcomes too. */
async function reportingProve(E, input, candidate) {
  const v = await checkedProve(E, input, candidate);
  if (v.ok || !securityOn(E.S) || E.S.local_proof?.candidate_id !== candidate) return v;
  const sec = await securityContext(E, candidate);
  return sec.catalog.ok ? { ...v, security_outcomes: securityOutcomes(E.S, { candidate, pairs: controlPairs(E, sec, candidate), specs: sec.events.pairs, dropped: sec.na }) } : v;
}

export const GATES = { rca: (E, input, candidate) => rcaGate(E, input, candidate), red: redGate, review: reviewGate, 'ship-ready': shipReadyGate, 'unit-review': unitReviewGate, reassess: reassessGate, prove: reportingProve };
