#!/usr/bin/env node
/**
 * S-23-min lite: accepted-view and the happy-path `next` step for a ship-ticket engine run. READ-ONLY:
 * it never takes the engine lock, never calls resume, drive, gate, mark or init, and writes no file.
 *
 * CLI: engine-accepted.mjs view|next --repo <dir> --ticket <key> --run-id <id> [--last <drive output JSON file>]
 *   view: { schema, ticket, run_id, candidate, last, freshness, blockers, phases[], gates, facts }   exit 0
 *   next: { schema, phase, action: run|dispatch|stop, command, role, reason, evidence, code?, stop_class?, facts? }
 *         PR-5 (S7a): REVIEW repair_owed -> run `drive` (role repair); confirmation_owed -> dispatch `gate review` with input
 *         { kind: 'confirmation', review_execution } (role reviewer). Both carry facts.owed. Every other REVIEW code still stops.
 *         exit 0 for run/dispatch, 2 for stop; 1 on a usage error (stderr `engine-accepted: <message>`).
 *   A stop with code `acceptance_unknown` carries `facts.settle_with`: the existing engine command whose output
 *   settles that phase (`drive`, or `gate red` while RED is owed), to be run and passed back with --last. It is
 *   null when no command can settle it: then it is a real stop. A trusted addendum's RED slot is read from its recorded
 *   evidence: valid -> continue; stale or absent -> `gate red` for that addendum and node (code red_addendum_stale|owed). A moved binding
 *   (plan narrative or DAG bytes) is never `acceptance_unknown`: it is the owner stop approval_mismatch /
 *   dag_mismatch at INIT, read directly or from a drive output's binding judgment. Every other stop is a real
 *   stop for the orchestrator or the owner (`stop_class`).
 *
 * What it reads: the raw state, the engine's own read-only `status` (its load() guards and composed judgments),
 * the raw state again (a state that moved during the read is refused as `state_moved`), the engine log (each
 * GATE event's candidate_id, joined by event_id `gate-<run>-<seq>`, or the undelivered outbox), the current
 * candidate (the engine's `baseCandidate`), and the freshness of the approval binding: the plan narrative digest
 * vs S.plan_digest, the DAG bytes vs S.dag_digest, and every done node's fingerprints vs its recorded ones (the
 * engine's own drift predicate). On a policy-2 run also the installed catalog digest and the trusted addenda.
 *
 * Acceptance per phase, for the current candidate X:
 *   INIT, BUILD, RED, PROVE  are never durable. They are `unknown` unless --last is the JSON of a
 *     `run-engine.mjs drive` of this run that still matches the state (node and repair states) AND the binding
 *     and node files are still fresh (above). Used in this invocation only, never persisted. INIT needs no
 *     binding judgment in it; BUILD/RED/PROVE need `outcome: done` and no judgment.
 *   REASSESS (policy 2)  accepted only when S.security.reassessed equals the whole current tuple (X, the plan
 *     digest, the installed catalog digest, the trusted addendum ids). The view reads S.authority as last
 *     observed by an engine command; a RUN-STATE line appended since is not seen, and the gate then refuses
 *     reassess_stale at effect (fails safe).
 *   REVIEW  the LAST review-chain record is an original or confirmation with outcome PASS on X and the
 *     freeze is X. An ok:true review_terminal or an accepted FAIL original is never acceptance.
 *   SHIP_READY  the LATEST ship-ready GATE note (by seq) is ok:true AND S.ship_ready, S.local_proof and the
 *     accepted review all name X, and every local proof command passed (B59). The SHIP_READY note is never the key.
 *
 * Refusals: `next` never re-names a gate that refused since its own last acceptance. It STOPs with the refusal's
 * key (candidate_id, gate, code, subject: the run for ship-ready and reassess, else '*': a caller-chosen
 * review_execution is never trusted as identity). The code is `no_progress` when two consecutive refusals share
 * the key with no progress record between them, `identity_unavailable` when a refusal's candidate cannot be
 * joined or is null, else `gate_refused`. Only that gate's own acceptance clears it.
 *
 * No state, event, policy row, refusal-class table, proposal record or resolver is added.
 */
import { uncompared } from './gate.mjs';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isEntrypoint } from './harness.mjs';
import { status } from './run-engine.mjs';
import { resolvePinned, isSelf } from './engine-runtime.mjs'; // ASTF-131
import { gitPath, fingerprints } from './engine-io.mjs';
import { enginePaths } from './lib/run-placement.mjs';
import { baseCandidate } from './engine-base-read.mjs';
import { redChanges } from './engine-attempts.mjs';
import { earlyChecksOn, securityOn, sha, planNarrativeDigest, proofShipBlock, redRunnersFor, redRunner, runnerNames } from './engine-dag.mjs';
import { successionOn } from './engine-succession.mjs';
import { openRemedy } from './engine-rca.mjs'; // ASTF-137
import { unitRemedy, unitWrites, confirmationHeld } from './engine-unit-review.mjs'; // ASTF-137
import { securityPlan, catalogOptions, coverageRefusal } from './engine-gates.mjs';
import { securityEvents, classedAuthority } from './engine-authority.mjs';
import { LIVE } from './engine-quiesce.mjs';
import { withoutObsoleteTokenJudgments } from './usage.mjs';
import { deviationReviewDue, deviationReadiness, deviationLatchHolds } from './engine-deviation.mjs'; // ASTF-133
import { earlyChecksPassed } from './engine-prove.mjs'; // the review gate's own pre-review prove predicate (proveRefusal)

export const VIEW_SCHEMA = 'ship-ticket-accepted-view-v1';
export const NEXT_SCHEMA = 'ship-ticket-next-v1';
export const PHASES = ['INIT', 'BUILD', 'RED', 'PROVE', 'REASSESS', 'REVIEW', 'SHIP_READY'];
export const MAX_LAST_BYTES = 256 * 1024;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Judgments only the binding check emits (run-engine.mjs verifyBinding): approval or security owner-class. */
const BINDING = new Set(['run_mismatch', 'approval_mismatch', 'dag_mismatch', 'run_state_malformed', 'security_policy_required', 'security_reapproval']);
/** Gate codes that record the gate's own acceptance (review_terminal is ok:true but never one). */
const ACCEPT_CODES = new Set(['red_accepted', 'review_accepted', 'ship_ready', 'reassessed', 'unit_review_accepted', 'proved', 'red_not_comparable']); // ASTF-133 D1: a passing prove clears its window
/** ASTF-126: the codes of a proof that failed. A ship-ready one on an earlyChecks run (its own re-proof) is, like a prove
 * refusal, scoped to the candidate it rejected. `proof_entry_timeout` is no longer produced (D10, ASTF-215); it stays here
 * because a run recorded before D10 may still carry it in its GATE events. */
export const PROOF_RED = new Set(['early_check_failed', 'proof_entry_timeout', 'proof_failed', 'missing_local_proof', 'control_unproven', 'proof_failure_unresolved', 'proof_remediation_required']);
/** Event types that are progress between two refusals; every other type (RESUME, LOCAL_PROOF, ok:false GATE, ...) is not. */
const PROGRESS = new Set(['DISPATCH', 'REPAIR_RECORDED', 'RED_ACCEPTED', 'RED_RESTORED', 'UNIT_CHECKED', 'UNIT_REVIEWED',
  'UNIT_REPAIR_RECORDED', 'SECURITY_REASSESSED', 'MARK', 'REBIND', 'ADOPTED', 'SHIP_READY']);
const SENTINEL = '__s23min_line_sentinel__';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------------------- evidence

/** Locator for records of the state file: its line, when the file is exactly the engine's serialization. */
function stateLocator(file, raw, S) {
  const formatted = typeof raw === 'string' && raw === JSON.stringify(S, null, 1) + '\n';
  return (path, value, extra = {}) => {
    let line = null;
    if (formatted) {
      const clone = structuredClone(S);
      let o = clone;
      for (const k of path.slice(0, -1)) o = o[k];
      o[path.at(-1)] = SENTINEL;
      line = JSON.stringify(clone, null, 1).split('\n').findIndex(l => l.includes(SENTINEL)) + 1 || null;
    }
    return { source: 'state', file, line, at: line ? `${file}:${line}` : file, pointer: '/' + path.join('/'), value, ...extra };
  };
}

/** GATE events by event_id: engine.jsonl rows (with their line) and undelivered outbox rows. */
function gateIndex(logText, S, logFile) {
  const ix = new Map();
  (logText ?? '').split('\n').forEach((l, i) => {
    let e; try { e = JSON.parse(l); } catch { return; }
    if (e?.event === 'GATE' && typeof e.event_id === 'string') ix.set(e.event_id, { candidate_id: e.candidate_id ?? null, at: `${logFile}:${i + 1}` });
  });
  (S.outbox ?? []).forEach((e, i) => {
    if (e?.event === 'GATE' && typeof e.event_id === 'string' && !ix.has(e.event_id)) ix.set(e.event_id, { candidate_id: e.candidate_id ?? null, at: `outbox/${i}` });
  });
  return ix;
}

// ---------------------------------------------------------------------------- --last (a drive output)

/** Whether `last` is a well-formed drive output of this run that still matches the state and a fresh binding; never trusted beyond this call. */
function lastDrive(last, S, freshness) {
  if (!last) return { usable: false, reason: 'no --last given' };
  if (last.error) return { usable: false, file: last.file, reason: last.error };
  const d = last.value;
  const no = (reason) => ({ usable: false, file: last.file, reason });
  if (!isObj(d) || d.schema !== 'ship-ticket-engine-status-v1' || !['done', 'waiting', 'judgment'].includes(d.outcome))
    return no('not a run-engine.mjs drive output (a drive output carries `outcome` done|waiting|judgment)');
  if (Object.hasOwn(d, 'test_kinds') || Object.hasOwn(d, 'base')) return no('carries status-only keys (test_kinds/base): a status output, not a drive output');
  if (d.ticket !== S.ticket || d.run_id !== S.run_id) return no(`drive output of ${d.ticket}/${d.run_id}, not ${S.ticket}/${S.run_id}`);
  if (!isObj(d.nodes) || !Object.values(d.nodes).every(n => isObj(n) && typeof n.state === 'string')) return no('nodes is not a map of { state }');
  if (!Array.isArray(d.repairs) || !d.repairs.every(r => isObj(r) && typeof r.id === 'string' && typeof r.state === 'string')) return no('repairs is not a list of { id, state }');
  if (!Array.isArray(d.judgments) || !d.judgments.every(j => isObj(j) && typeof j.code === 'string')) return no('judgments is not a list of { code }');
  // D9 (ingestion of a retained drive output): an older engine's token judgment is neutralised; ending only in one reads as waiting/done.
  const kept = withoutObsoleteTokenJudgments(d.judgments);
  const ids = Object.keys(S.nodes ?? {});
  if (JSON.stringify(Object.keys(d.nodes).sort()) !== JSON.stringify([...ids].sort())) return no('its node set differs from the state');
  const moved = ids.filter(id => d.nodes[id].state !== S.nodes[id].state);
  if (moved.length) return no(`node state changed since that drive: ${moved.join(', ')}`);
  const rep = (rs) => JSON.stringify((rs ?? []).map(r => [r.id, r.state]));
  if (rep(d.repairs) !== rep(S.repairs)) return no('repair states changed since that drive');
  // the outcome must be the one drive computes from its own fields (run-engine.mjs drive)
  const finished = Object.values(d.nodes).every(n => ['done', 'cancelled'].includes(n.state)) && d.repairs.every(r => !['pending', 'running'].includes(r.state));
  if ((d.outcome === 'judgment') !== (d.judgments.length > 0) || (d.outcome === 'done' && !finished)) return no(`outcome ${d.outcome} is inconsistent with its judgments, nodes and repairs`);
  const outcome = d.outcome === 'judgment' && !kept.length ? (finished ? 'done' : 'waiting') : d.outcome;
  const judgments = kept.map(j => ({ code: j.code, node: typeof j.node === 'string' ? j.node : null }));
  // A refusal that carries a binding judgment is taken as is, never as stale: drive returns it before doing any work
  // (run-engine.mjs drive -> verifyBinding), and it can only make next STOP (INIT not_accepted, owner), never accept anything.
  if (kept.some(j => BINDING.has(j.code))) return { usable: true, file: last.file, outcome, judgments };
  const stale = freshnessProblems(freshness);
  if (stale.length) return no(`changed since: ${stale.join('; ')}`);
  return { usable: true, file: last.file, outcome, judgments };
}

/** What moved since the binding and the node fingerprints were recorded (empty when fresh; unread counts as moved). */
function freshnessProblems(f) {
  if (!isObj(f)) return ['binding freshness not read'];
  return [...(f.error ? [f.error] : []), ...(f.plan === true ? [] : ['the plan narrative no longer matches the bound plan digest']),
    ...(f.dag === true ? [] : ['the DAG bytes no longer match the bound DAG digest']),
    ...((f.drifted ?? []).length ? [`node input/output fingerprints drifted: ${f.drifted.join(', ')}`] : [])];
}

// ---------------------------------------------------------------------------- phases

const done = (n) => ['done', 'cancelled'].includes(n.state);
const P = (phase, state, reason, evidence = [], extra = {}) => ({ phase, state, reason, evidence, ...extra });

function phases(R) {
  const { S, X, at, L } = R;
  const lastEv = L.usable ? [{ source: 'last', file: L.file, pointer: '/outcome', value: L.outcome }] : [];
  const binding = L.usable ? L.judgments.filter(j => BINDING.has(j.code)) : [];
  const settled = L.usable && L.outcome === 'done' && L.judgments.length === 0;
  const UNSETTLED = 'pass the JSON of a fresh `run-engine.mjs drive` with --last; its result is not persisted';
  const out = [];

  const f = isObj(R.freshness) ? R.freshness : {};
  const moved = [...(f.plan === false ? ['approval_mismatch'] : []), ...(f.dag === false ? ['dag_mismatch'] : [])];
  out.push(binding.length ? P('INIT', 'not_accepted', `the drive output reports a binding judgment: ${binding.map(j => j.code).join(', ')}`, lastEv, { code: binding[0].code })
    : moved.length ? P('INIT', 'not_accepted', f.dag_missing && f.plan !== false ? `the DAG file recorded at init (${S.dag_file}) is gone, so the bound DAG cannot be read: dag_mismatch; pass a file with the bound digest ${S.dag_digest} with --dag (the supervisor passes its manifest's DAG)`
      : `the approval binding moved: ${moved.join(', ')} (plan narrative or DAG bytes differ from the digests bound at init)`, [at(['plan_digest'], S.plan_digest), at(['dag_digest'], S.dag_digest)], { code: moved[0] })
    : L.usable ? P('INIT', 'accepted', 'a fresh drive output re-verified the approval binding (no binding judgment)', [at(['run_id'], S.run_id), ...lastEv])
    : P('INIT', 'unknown', `the binding (plan narrative, DAG digest, trusted START) is verified only inside drive/resume/gate (${L.reason}); ${UNSETTLED}`, [at(['run_id'], S.run_id)], { settle: 'drive' }));

  const group = (phase, ids, what) => {
    if (!ids.length) return P(phase, 'not_applicable', `no ${what} in the bound DAG`);
    const open = ids.filter(id => !done(S.nodes[id]));
    if (open.length) return P(phase, 'not_accepted', `${what} not finished: ${open.join(', ')}`, open.map(id => at(['nodes', id, 'state'], S.nodes[id].state)), { code: 'nodes_unfinished' });
    const ev = ids.map(id => at(['nodes', id, 'state'], S.nodes[id].state));
    return settled ? P(phase, 'accepted', `every ${what.replace(/s$/, '')} is done and a fresh drive output ended done with no judgment`, [...ev, ...lastEv])
      : P(phase, 'unknown', `state says done, but drift before the freeze is detected only by drive; ${L.usable ? `the drive output ended ${L.outcome}` : L.reason}; ${UNSETTLED}`, ev, { settle: 'drive' });
  };
  const ids = Object.keys(S.nodes);
  out.push(group('BUILD', ids.filter(id => (S.nodes[id].phase ?? 'BUILD') === 'BUILD'), 'BUILD nodes'));

  // a cancelled node owes no RED (engine-attempts.mjs redPending counts done nodes only)
  const redBearing = ids.filter(id => (S.nodes[id].redSpecs ?? []).length && S.nodes[id].state !== 'cancelled');
  const redNodes = redBearing.filter(id => S.gates?.red?.[id] || !uncompared(S, id)); // G11: no comparison is proven at ship-ready
  const pending = R.statusOut.red_pending ?? [];
  let redP;
  if (!redNodes.length) redP = P('RED', 'not_applicable', redBearing.length ? 'no base comparison is possible: the named specs are owed by the candidate proof' : 'no live node declares redSpecs');
  else if (pending.length) redP = P('RED', 'not_accepted', `done RED-bearing node(s) without accepted RED: ${pending.join(', ')}`, pending.map(id => at(['nodes', id, 'state'], S.nodes[id].state)), { code: 'red_pending', nodes: pending });
  else if (redNodes.some(id => !S.gates?.red?.[id])) redP = P('RED', 'not_accepted', 'a RED-bearing node is not built yet', [], { code: 'red_unbuilt' });
  else {
    const ev = redNodes.map(id => at(['gates', 'red', id, 'baseline_candidate'], S.gates.red[id].baseline_candidate, { seq: S.gates.red[id].seq }));
    redP = settled ? P('RED', 'accepted', 'every RED slot is recorded and a fresh drive output (which re-validates RED) ended done', [...ev, ...lastEv])
      : P('RED', 'unknown', `RED binds its baseline candidate, not X, and is re-validated only inside drive (refreshRed); ${UNSETTLED}`, ev, { settle: 'drive' });
  }
  out.push(withAddendumRed(R, redP));
  out.push(group('PROVE', ids.filter(id => ['PROVE', 'SHIP'].includes(S.nodes[id].phase)), 'PROVE/SHIP-phase nodes'));
  out.push(reassess(R));
  out.push(review(R));
  out.push(shipReady(R, out.at(-1)));
  return out;
}

/**
 * ASTF-150 (BRD 9.8, 10.7, 14.8, 14.10): a trusted SECURITY_ADDENDUM owes its own RED evidence, one slot per (addendum, node) in
 * S.gates.red_addendum. Each slot is read from the evidence the gate recorded, never from the map's presence: it holds when it names
 * every spec the addendum pins for that node and the engine's own RED predicate (redChanges: spec bytes, base commit) finds nothing
 * moved; it is stale when either fails (or its freshness could not be read), absent when the gate never recorded it.
 * -> [{ key, addendum, node, specs, state: 'valid' | 'stale' | 'absent' }]
 */
function addendumSlots({ S, sec, addendumRed }) {
  const out = [];
  for (const a of sec?.addenda ?? []) {
    for (const node of [...new Set(a.pairs.map(p => p.node))]) {
      const specs = a.pairs.filter(p => p.node === node).flatMap(p => p.specs), key = `${a.addendum_id}/${node}`, ev = S.gates?.red_addendum?.[key];
      if (uncompared(S, key)) continue; // G11: nothing to renew; ship-ready proves the pair on the candidate
      if (!ev && S.nodes?.[node] && !['done', 'cancelled'].includes(S.nodes[node].state)) continue; // its node (which writes the spec) is not built yet: drive owes that first
      // a slot the gate committed but did not finish (no base_commit, or no base tree on a succession run) never binds; redChanges alone would skip the base compare
      const complete = ev && typeof ev.base_commit === 'string' && (!successionOn(S) || ev.base_tree);
      const binds = complete && specs.every(s => (ev.specs ?? []).some(x => x.file === s.file && x.name === s.name)) && addendumRed?.[key] === null;
      out.push({ key, addendum: a.addendum_id, node, specs, state: !ev ? 'absent' : binds ? 'valid' : 'stale' });
    }
  }
  return out;
}

/** The RED phase with the addenda's slots folded in: an owed slot is not accepted (its own code), a valid one adds its evidence. */
function withAddendumRed(R, redP) {
  const slots = addendumSlots(R);
  if (!slots.length || !['accepted', 'not_applicable', 'unknown'].includes(redP.state)) return redP;
  const owed = slots.find(x => x.state !== 'valid');
  if (owed) return P('RED', 'not_accepted', `the RED evidence of addendum ${owed.addendum} for node ${owed.node} is ${owed.state === 'absent' ? 'not recorded' : 'stale (a pinned spec or the base moved since it was taken)'}`,
    redP.evidence, { code: owed.state === 'absent' ? 'red_addendum_owed' : 'red_addendum_stale', addendum: owed.addendum, node: owed.node, specs: owed.specs });
  const ev = slots.map(x => R.at(['gates', 'red_addendum', x.key, 'base_commit'], R.S.gates.red_addendum[x.key].base_commit));
  return redP.state !== 'not_applicable' ? { ...redP, evidence: [...redP.evidence, ...ev] }
    : P('RED', 'accepted', 'every trusted addendum has RED evidence that still binds its pinned specs and the base', ev);
}

/** REASSESS: the recorded tuple must equal the whole current one (engine-gates.mjs sameTuple). */
function reassess({ S, X, at, sec }) {
  if (!securityOn(S)) return P('REASSESS', 'not_applicable', 'policy 1 run: no security reassessment');
  if (!sec || sec.error) return P('REASSESS', 'not_accepted', `the current security tuple cannot be read: ${sec?.error ?? 'not read'}`, [], { code: 'catalog_unavailable' });
  const r = S.security?.reassessed;
  const want = { candidate_id: X, plan_digest: S.plan_digest, catalog_digest: sec.catalog_digest, addendum_set: sec.addendum_set };
  if (!r) return P('REASSESS', 'not_accepted', 'no reassessment recorded', [], { code: 'reassess_owed', want });
  const moved = Object.keys(want).filter(k => JSON.stringify(r[k]) !== JSON.stringify(want[k]));
  const ev = [at(['security', 'reassessed', 'candidate_id'], r.candidate_id), at(['security', 'reassessed', 'catalog_digest'], r.catalog_digest)];
  if (moved.length) return P('REASSESS', 'not_accepted', `changed since the reassessment: ${moved.join(', ')}`, ev, { code: 'reassess_owed', want });
  return P('REASSESS', 'accepted', 'the recorded reassessment is of the current candidate, plan, catalog and addendum set', ev);
}

/** REVIEW from the review chain only (never by joining GATE notes to chain records). */
function review({ S, X, at, sec }) {
  const chain = S.review_chain ?? [], i = chain.length - 1, last = chain[i];
  // ASTF-137 (BRD 12.9, 12.12): a recorded RCA's remedy is carried out first (drive), then recorded by a generation; the generation then owes
  // its ONE fresh review, whatever the failed chain before it says (that chain is history, never deleted)
  const remedy = openRemedy(S);
  if (remedy && ['pending', 'running'].includes(remedy.state)) return P('REVIEW', 'not_accepted', `the RCA remedy ${remedy.id} is owed: drive carries it out`, [], { code: 'repair_owed', owed: 'rca_remedy' });
  if (remedy?.state === 'done') return P('REVIEW', 'not_accepted', `the RCA remedy ${remedy.id} is done: record it as a succession generation (succeed)`, [], { code: 'rca_generation_owed', repair: remedy.id });
  const gen = (S.succession?.generations ?? []).at(-1);
  // Codex-2 (BRD 9.8, 21.5): on an earlyChecks run a review needs a passing pre-review prove of X (the gate's predicate): next names gate prove
  // first, before a generation's fresh review too (D4: the generation keeps its precedence over the deviation route)
  const stale = firstStaleProof(S);
  const unanswered = stale && !(S.events ?? []).some(e => e.type === 'GATE' && e.gate === 'prove' && e.ok === true && e.seq > stale.seq);
  // A proof predating an addendum's RED cannot verify the new pair, even when the candidate bytes did not change.
  const addedAfterProof = Object.values(S.gates?.red_addendum ?? {}).some(red => red.seq > S.local_proof?.seq);
  const proveFirst = earlyChecksOn(S) && (!earlyChecksPassed(S, X) || unanswered || addedAfterProof) ? P('REVIEW', 'not_accepted', `a review of ${X} needs a passing gate prove of it first`, [], { code: 'prove_owed' }) : null;
  if (gen?.review_required && !gen.renewed?.review) return proveFirst ?? P('REVIEW', 'not_accepted', `generation ${gen.g} owes its fresh review (the failed reviews before it are history)`, [], { code: 'review_owed', generation: gen.g });
  if (!last) return proveFirst ?? P('REVIEW', 'not_accepted', 'no review recorded', [], { code: 'review_owed' });
  // ASTF-133 (BRD 12.7): a deviation recorded after the last original opens ONE fresh original of the combined candidate, named for it;
  // this phase issues it after its prerequisites (the earlier phases: drive, RED, reassess, prove). Its refusal is the stop.
  const due = deviationReviewDue(S, X);
  if (due?.ok && proveFirst) return proveFirst;
  if (due?.ok) return P('REVIEW', 'not_accepted', `deviation(s) ${due.deviations.join(', ')} recorded after the last original review: they authorize one fresh original review ${due.rx} of the combined candidate (no RETRY)`, [], { code: 'review_owed', review_execution: due.rx, deviation_review: true });
  if (due) return P('REVIEW', 'not_accepted', due.reasons.join('; '), [], { code: due.code });
  const dev = deviationReadiness(S);
  // N6: a standing outside-objective judgment is named before the FAIL branch (the owner's decision, not review_fail_no_repair)
  if (dev && ['deviation_work_owed', 'deviation_outside_objective'].includes(dev.code)) return P('REVIEW', 'not_accepted', dev.reason, [], { code: dev.code });
  const ev = [at(['review_chain', i, 'kind'], last.kind), ...(last.outcome !== undefined ? [at(['review_chain', i, 'outcome'], last.outcome)] : []),
    ...(last.candidate_id !== undefined ? [at(['review_chain', i, 'candidate_id'], last.candidate_id)] : [])];
  if (['original', 'confirmation'].includes(last.kind) && last.outcome === 'PASS') {
    if (dev) return P('REVIEW', 'not_accepted', dev.reason, ev, { code: dev.code }); // ASTF-133: never accepted past an unreviewed deviation
    // A late addendum can invalidate coverage without changing a single candidate byte. Use the ship gate's own test.
    if (last.candidate_id === X && S.freeze?.candidate === X) {
      const staleCoverage = securityOn(S) && classedAuthority(S) && sec && !sec.error && coverageRefusal(S, { tuple: sec });
      if (staleCoverage) return P('REVIEW', 'not_accepted', staleCoverage.reasons.join('; '), ev, { code: staleCoverage.code });
      return P('REVIEW', 'accepted', `${last.kind} PASS on the current candidate`, [...ev, at(['freeze', 'candidate'], S.freeze.candidate)]);
    }
    return P('REVIEW', 'not_accepted', `the accepted review is of ${last.candidate_id}, the current candidate is ${X}: a new original review needs a RETRY (owner or factory, by the judgment-code table)${classedAuthority(S) ? ', or a deviation that records the change' : ''}`, ev, { code: 'candidate_moved' });
  }
  if (last.kind === 'original' && last.outcome === 'FAIL') {
    if (last.overflow) return P('REVIEW', 'not_accepted', 'the original FAIL is terminal (overflow): a factory corrective deviation (its work, then the fresh original it authorizes) or a RETRY continues', ev, { code: 'review_terminal' });
    if (!(last.fix_findings ?? []).length) return P('REVIEW', 'not_accepted', 'the original FAILed with no finding to fix, so no repair opened: a factory corrective deviation or a RETRY continues', ev, { code: 'review_fail_no_repair' });
    if (Array.isArray(last.rca_required) && last.rca_required.length) return P('REVIEW', 'not_accepted', 'a finding failed review a third time: no repair opens, the RCA and a changed approach (a succession generation) come first', ev, { code: 'rca_required' });
    return P('REVIEW', 'not_accepted', 'an accepted FAIL original: its finding-bound repair is owed', ev, { code: 'repair_owed' });
  }
  if (last.kind === 'repair') return proveFirst ?? P('REVIEW', 'not_accepted', 'the repair is recorded: a targeted confirmation is owed', ev, { code: 'confirmation_owed', review_execution: last.review_execution });
  // ASTF-215 (BRD 12.8-12.10): a failed confirmation opened the next finding-bound repair, or (a finding's third occurrence) requires the RCA
  if (last.kind === 'confirmation' && Array.isArray(last.rca_required) && last.rca_required.length) return P('REVIEW', 'not_accepted', `finding ${last.rca_required.join(', ')} failed review a third time: no repair opens, the RCA and a changed approach (a succession generation) come first`, ev, { code: 'rca_required' });
  if (last.kind === 'confirmation' && last.repair_opened) return P('REVIEW', 'not_accepted', 'the confirmation FAILed with findings not yet failed three times: the next finding-bound repair is owed', ev, { code: 'repair_owed' });
  if (last.kind === 'confirmation') return P('REVIEW', 'not_accepted', 'the confirmation FAILed: a factory corrective deviation or a RETRY continues', ev, { code: 'confirmation_fail' });
  return P('REVIEW', 'not_accepted', `unrecognized last chain record ${last.kind}`, ev, { code: 'chain_unrecognized' });
}

/** SHIP_READY from the LATEST ship-ready GATE note plus the records that must name X. */
function shipReady({ S, X, at }, rev) {
  const k = (S.events ?? []).map((e, idx) => [e, idx]).filter(([e]) => e.type === 'GATE' && e.gate === 'ship-ready').at(-1);
  if (!k) return P('SHIP_READY', 'not_accepted', 'ship-ready has not run', [], { code: 'ship_ready_owed' });
  const [note, idx] = k;
  const ev = [at(['events', idx, 'ok'], note.ok, { seq: note.seq })];
  if (note.ok !== true) return P('SHIP_READY', 'not_accepted', `the latest ship-ready decision refused: ${note.code}`, ev, { code: note.code });
  // B59 (ASTF-183): the proof of X must still hold at ship time (engine-dag.mjs proofShipBlock), ordered by this decision's seq
  const lp = S.local_proof, proofPass = proofShipBlock(S, X, note.seq) === null;
  const ok = S.ship_ready?.candidate_id === X && lp?.candidate_id === X && proofPass && rev.state === 'accepted';
  if (!ok) return P('SHIP_READY', 'not_accepted', 'the latest ship-ready accepted another candidate, or the review or local proof no longer names the current one', ev, { code: 'ship_ready_stale' });
  return P('SHIP_READY', 'accepted', 'the latest ship-ready decision accepted the current candidate', [...ev,
    at(['ship_ready', 'candidate_id'], S.ship_ready.candidate_id), at(['local_proof', 'candidate_id'], S.local_proof.candidate_id), ...rev.evidence]);
}

// ---------------------------------------------------------------------------- refusals since the gate's last acceptance

/** ASTF-165: review refusals of the REVIEWERS' artifact (not of the run): fresh reviewers can answer them. */
export const ARTIFACT_REFUSALS = new Set(['second_opinion_unusable', 'deviation_review_missing', 'security_rows_missing', 'security_rows_unbacked', 'security_row_escape', 'security_outcome_escape', 'incomplete_contract',
  'adversarial_rows_missing', 'adversarial_rows_unbacked', 'adversarial_probe_unsupported']); // ASTF-166

/** null when `gate` has no refusal since its own last acceptance; else { kind: identity_unavailable | no_progress | refused, key, at }. */
/** The first review prove_required since the last accepted review or deviation (null: none). */
function firstStaleProof(S) {
  const events = S.events ?? [];
  const from = events.findLastIndex(e => e.type === 'DEVIATION_RECORDED' || (e.type === 'GATE' && e.gate === 'review' && e.ok === true));
  return events.slice(from + 1).find(e => e.type === 'GATE' && e.gate === 'review' && e.ok === false && e.code === 'prove_required') ?? null;
}

function refusalOf(S, gate, ix, X = null) {
  const events = S.events ?? [];
  // ASTF-133 (Codex-3/4, D1): a refusal whose cause is gone is filtered BEFORE the latch is selected, so it never masks a newer one: a deviation
  // refusal whose prerequisite no longer holds (deviationLatchHolds), and a prove refusal of another candidate than X (scoped to the proof it rejected)
  const resolved = (e) => e.ok === false && ((e.code && !deviationLatchHolds(S, e.code, X))
    // A corrected probe runner may re-evaluate the same independent input. No review is credited here.
    || (gate === 'review' && e.code === 'unsupported_output' && events.some(x => x.type === 'RUNTIME_HANDOVER' && x.seq > e.seq))
    || ((gate === 'prove' || (gate === 'ship-ready' && earlyChecksOn(S) && PROOF_RED.has(e.code))) && X !== null && (ix.get(`gate-${S.run_id}-${e.seq}`)?.candidate_id ?? X) !== X)
    // A deviation retains the reapproval it actually cleared. Re-run the gate,
    // never credit the old refusal or let an unrelated declaration clear it.
    || (gate === 'reassess' && e.code === 'security_reapproval' && classedAuthority(S) && securityOn(S)
      && !S.security?.reapproval && S.deviations?.some(d => d.seq > e.seq
        && d.retained?.some(r => r.reapproval?.seq < e.seq && r.reapproval.candidate_id === d.candidate_id && d.candidate_id)))
    // ASTF-134: what reassess owed is answered through recorded deviations and declarations: a refusal before one is no latch
    || (gate === 'reassess' && classedAuthority(S) && securityOn(S) && ['reassess_unclassified', 'addendum_required', 'surface_inventory_incomplete', 'security_check_missing'].includes(e.code)
      && events.some(x => (x.seq ?? 0) > (e.seq ?? 0) && ['DEVIATION_RECORDED', 'SECURITY_DECLARED'].includes(x.type)))
    || ((gate === 'ship-ready' || gate === 'prove') && e.code === 'security_check_unproven' && events.some(x => (x.seq ?? 0) > (e.seq ?? 0) && x.type === 'DEVIATION_RECORDED')) // ASTF-165
    // A direct ship attempt can precede the supervisor's preflight. Only accepted assurance answers a recorded shortfall.
    || (gate === 'ship-ready' && e.code === 'planning_debate_missing'
      && events.some(x => x.seq > e.seq && x.type === 'PLANNING_CHALLENGE_RECORDED' && x.verdict === 'AGREE'))
    || (gate === 'ship-ready' && e.code === 'second_review_missing'
      && events.some(x => x.seq > e.seq && x.type === 'GATE' && x.ok && x.code === 'review_accepted')
      && S.review_chain?.findLast(r => r.kind === 'original')?.second_opinion_route)
    // A stale ship refusal can be retried only after the corresponding gate has accepted fresh evidence.
    || (gate === 'ship-ready' && ['security_review_stale', 'reassess_stale'].includes(e.code)
      && events.some(x => x.seq > e.seq && x.type === 'GATE' && x.ok && x.code === (e.code === 'security_review_stale' ? 'review_accepted' : 'reassessed')))
    // ASTF-164: a disputed dropped pair is answered by the deviation that adds its control (add-only), judged by a fresh original
    || (gate === 'review' && e.code === 'security_na_disputed' && (S.deviations ?? []).some(d => d.controls?.length && d.seq > (e.seq ?? 0)))
    || (gate === 'ship-ready' && e.code === 'security_na_disputed' && (S.deviations ?? []).some(d => d.controls?.length && d.seq > (e.seq ?? 0))));
  // ASTF-126 (BRD 9.9): the FIRST review refused for a stale proof is answered by gate prove (review() names it), never a stop;
  // the same refusal again after that proof latches
  const reproved = (e) => gate === 'review' && e.code === 'prove_required' && e === firstStaleProof(S);
  // ASTF-165 (BRD 17.3, 17.4): a refusal of the reviewers' artifact on a classed run leaves the review dispatchable: the
  // supervisor collects it again, carrying what it found, paced
  const recollect = (e) => gate === 'review' && classedAuthority(S) && ARTIFACT_REFUSALS.has(e.code);
  const notes = events.filter(e => e.type === 'GATE' && e.gate === gate && !resolved(e) && !(e.ok === false && (recollect(e) || reproved(e))));
  const window = notes.slice(notes.findLastIndex(e => e.ok === true && ACCEPT_CODES.has(e.code)) + 1);
  const refusals = window.filter(e => e.ok === false);
  if (!refusals.length) return null;
  const subject = gate === 'ship-ready' || gate === 'reassess' ? 'run' : '*';
  const keyOf = (e) => {
    const row = ix.get(`gate-${S.run_id}-${e.seq}`);
    return { key: { candidate_id: row?.candidate_id ?? null, gate, code: e.code, subject }, seq: e.seq, at: row?.at ?? null };
  };
  // Computation failed before the gate ran. A fresh identity permits running the gate, never credit.
  // Keep these attempts in the progress window: the gate subprocess may still be unable to compute it.
  const outstanding = refusals.filter(e => !(X && e.code === 'candidate_unavailable' && ix.get(`gate-${S.run_id}-${e.seq}`)?.candidate_id === null));
  const unjoined = outstanding.map(keyOf).find(k => !k.key.candidate_id);
  if (unjoined) return { kind: 'identity_unavailable', ...unjoined };
  for (let i = 1; i < window.length; i++) {
    const a = window[i - 1], b = window[i];
    if (a.ok !== false || b.ok !== false) continue;
    const ka = keyOf(a), kb = keyOf(b);
    const same = JSON.stringify(ka.key) === JSON.stringify(kb.key);
    const progress = events.some(e => e.seq > a.seq && e.seq < b.seq && (PROGRESS.has(e.type) || (e.type === 'GATE' && e.ok === true)));
    if (same && !progress) return { kind: 'no_progress', key: kb.key, seqs: [a.seq, b.seq], at: [ka.at, kb.at] };
  }
  if (!outstanding.length) return null;
  const last = keyOf(outstanding.at(-1));
  return { kind: 'refused', key: last.key, seqs: [last.seq], at: [last.at] };
}

// ---------------------------------------------------------------------------- view

/**
 * ASTF-137 (BRD 9.1, 12.9): the next step of the unit reviews, from the engine's own review states, so a supervised run reaches them like
 * the final review. Null when no unit review is owed or none can be dispatched (a terminal unit nothing releases stays a judgment).
 * { action: 'run', reason } = drive (checks, the unit's repair); { action: 'dispatch', unit, kind, review_execution, facts } = a unit review.
 */
function unitNext(S, statusOut) {
  const pending = [...(statusOut.unit_reviews_pending ?? [])].sort();
  for (const u of pending) {
    const st = statusOut.units?.[u], rv = st?.review;
    if (!st || !rv) continue;
    // a terminal unit nothing releases is no step of ours (an owner or factory RETRY, or the supervisor's RCA recovery, comes first); one its remedy releases is
    const release = rv.terminal === true && Boolean(unitRemedy(S, u, rv.review_execution));
    if (rv.terminal && !release) continue;
    if (st.state !== 'verified') return { action: 'run', unit: u, reason: `unit ${u} is ${st.state}: drive runs its checks`, ...(release ? { release: true } : {}) };
    const chain = S.unit_reviews?.[u]?.chain ?? [];
    const facts = { unit: u, candidate_id: st.evidence.id, base_commit: st.evidence.base_commit, approved_plan_digest: S.plan_digest, dag_digest: S.dag_digest,
      risky: rv.risky === true, writes: unitWrites(S, u), excluded_reviewers: [...new Set((S.builders ?? []).map(x => x.identity))] };
    const dispatch = (kind, rx, release = false) => ({ action: 'dispatch', unit: u, kind, review_execution: rx, facts, ...(release ? { release: true } : {}) });
    if (rv.state === 'fail' && !rv.terminal) {
      // a confirmation whose cycle hold was released (the evidence went stale, then its bytes were restored) has ended: a fresh original review opens (the gate says so)
      if (rv.awaiting === 'confirmation' && confirmationHeld(S, u, rv.review_execution)) return dispatch('confirmation', rv.review_execution);
      if (rv.awaiting !== 'confirmation') return { action: 'run', unit: u, reason: `unit ${u} review ${rv.review_execution} awaits its ${rv.awaiting}: drive carries it out` };
    }
    return dispatch('original', `urx-${u}-${chain.filter(r => r.kind === 'original').length + 1}`, release);
  }
  return null;
}

/**
 * Pure accepted-view. input: { ticket, runId, S|null, raw, statusOut, statusError?, candidate: { candidate_id, reason? },
 * logText, last: { file, value } | { file, error } | null, freshness: { plan, dag, drifted, error? }, sec: { catalog_digest,
 * addendum_set } | { error } | null, files: { state, log } }.
 */
export function acceptedView(input) {
  const { S, statusOut, files } = input;
  const base = { schema: VIEW_SCHEMA, ticket: input.ticket, run_id: input.runId, state_file: files.state };
  if (input.statusError?.code === 'no_state' || (!S && !input.statusError)) {
    return { ...base, exists: false, candidate: null, last: { usable: false, reason: 'no state' }, blockers: [],
      phases: PHASES.map(p => (p === 'INIT' ? P('INIT', 'not_accepted', 'no engine state: init has not run', [], { code: 'no_state' }) : P(p, 'not_accepted', 'no engine state'))), gates: {}, facts: {} };
  }
  if (input.statusError) return { ...base, exists: true, error: { code: input.statusError.code ?? 'state_unreadable', reason: input.statusError.message }, phases: [], blockers: [], gates: {}, facts: {} };
  const at = stateLocator(files.state, input.raw, S);
  const X = input.candidate?.candidate_id ?? null;
  const L = lastDrive(input.last, S, input.freshness);
  const blockers = [];
  const block = (code, cls, reason, evidence = [], facts = {}) => blockers.push({ code, class: cls, reason, evidence, facts });
  if (S.run_id !== input.runId) block('run_mismatch', 'owner', `the engine state belongs to run ${S.run_id}, not ${input.runId}`, [at(['run_id'], S.run_id)]);
  const uNext = unitNext(S, statusOut); // ASTF-137: the unit review the engine itself owes (a terminal unit an RCA remedy releases is no stop)
  const judgments = (statusOut.judgments ?? []).filter(j => !(uNext?.release && j.code === 'unit_review_terminal' && j.node === uNext.unit));
  if (judgments.length) block(judgments[0].code, 'judgment', 'the engine reports open judgment(s)', [], { judgments: judgments.map(j => ({ code: j.code, node: j.node ?? null, reason: j.reason })) });
  if ((statusOut.authority_untrusted ?? []).length) block('authority_untrusted', 'owner', 'RUN-STATE authority line(s) appeared while work was live: the owner re-appends them', [], { lines: statusOut.authority_untrusted });
  // D9: statusOut.budget (token estimate/actual/delta) is passive telemetry and never a blocker, at any overrun or unknown usage
  const live = (S.attempts ?? []).map((a, i) => [a, i]).filter(([a]) => LIVE.includes(a.status));
  if (live.length) block('attempts_live', 'unknown', 'attempts are live or their quiescence is unproven', live.map(([a, i]) => at(['attempts', i, 'status'], a.status)));
  // (the unit review a remedy released is no stop: its terminal judgment in an earlier drive output is history)
  // (a unit_review_terminal judgment in an earlier drive output is history once its unit is no longer terminal: the release review, or a RETRY, ended it)
  const stillTerminal = (u) => statusOut.units?.[u]?.review?.terminal === true;
  // An accepted RED rerun ends that drive deliberately. Keep its outcome unsettled
  // so the next step drives again, never credits BUILD from a judgment.
  // (or the rerun found no base comparison possible: nothing is recorded, and the drive goes on)
  const renewed = j => j.code === 'red_invalidated' && !S.gates?.red_invalid?.[j.node] && (uncompared(S, j.node)
    || Boolean(S.gates?.red?.[j.node]?.attempt_id) && S.events.some(e => ((e.type === 'RED_RERUN' && e.ok) || e.type === 'RED_ACCEPTED')
      && e.node === j.node && e.attempt_id === S.gates.red[j.node].attempt_id));
  const driveJ = L.usable && L.outcome === 'judgment' ? L.judgments.filter(j => !renewed(j) && !(j.code === 'unit_review_terminal' && (!stillTerminal(j.node) || (uNext?.release && j.node === uNext.unit)))) : [];
  if (driveJ.length && !L.judgments.some(j => BINDING.has(j.code))) block('drive_judgment', 'judgment', 'the drive output ended in a judgment', [{ source: 'last', file: L.file, pointer: '/outcome', value: 'judgment' }], { judgments: driveJ });
  if ((statusOut.unit_reviews_pending ?? []).length && !uNext) block('unit_review_owed', 'off_happy_path', 'unit review(s) are owed', [], { units: statusOut.unit_reviews_pending });
  if (!X) block('candidate_unavailable', 'unknown', `the current candidate cannot be computed: ${input.candidate?.reason ?? 'unknown'}`);
  const ix = gateIndex(input.logText, S, files.log);
  const runners = Object.entries(S.config?.testCommands ?? {}).filter(([, e]) => e?.format && !e.evidence).map(([k]) => k);
  // ASTF-149: per pending node, the runners that name its pinned spec set (the reach preflight proved); a lone formatted runner stays the default
  const forNode = Object.fromEntries((statusOut.red_pending ?? []).filter(id => S.nodes?.[id]).map(id => [id, runners.length === 1 ? runners : redRunnersFor(S.config ?? {}, S.nodes[id])]));
  const phs = phases({ S, X, at, L, statusOut, sec: input.sec, freshness: input.freshness, addendumRed: input.addendum_red });
  // ASTF-150: the runners that name the owed addendum slot's pinned specs (a lone formatted runner stays the default, as for a node's RED)
  const addSpecs = phs.find(x => x.phase === 'RED')?.specs;
  const addRunners = !addSpecs ? null : runners.length === 1 ? runners : Object.keys(S.config?.testCommands ?? {}).map(k => redRunner(S.config, k))
    .filter(e => e && e.evidence === undefined && addSpecs.length && runnerNames(e, addSpecs)).map(e => e.name);
  return { ...base, exists: true, candidate: { id: X, ...(X ? {} : { reason: input.candidate?.reason ?? null }) }, last: L,
    freshness: { problems: freshnessProblems(input.freshness) }, blockers,
    phases: phs,
    // Codex-3: a latched refusal of a deviation prerequisite latches only while that prerequisite still holds
    gates: Object.fromEntries(['red', 'reassess', 'prove', 'review', 'ship-ready'].map(g => [g, refusalOf(S, g, ix, X)])),
    facts: { excluded_reviewers: [...new Set((S.builders ?? []).map(x => x.identity))], red_runners: runners, red_runners_by_node: forNode, red_addendum_runners: addRunners, freeze: S.freeze?.candidate ?? null, unit_next: uNext,
      ...(S.unit_reviews && statusOut.units ? { units_consumed: Object.entries(statusOut.units).map(([unit, p]) => ({ unit, evidence_id: p.evidence?.id ?? null })) } : {}) } };
}

// ---------------------------------------------------------------------------- next

const STOP_REASON = { owner: 'an owner-reserved decision', judgment: 'an open engine judgment', unknown: 'a state this tool cannot read without inference',
  off_happy_path: 'off the happy path: the orchestrator decides inside the approved plan', no_progress: 'the same refusal repeated with no progress',
  refused: 'the gate refused: the orchestrator reads the refusal and decides' };
const BLOCKER_ORDER = ['owner', 'judgment', 'unknown', 'off_happy_path'];

/** Pure: one step (or one STOP) from an accepted-view. */
export function nextStep(v) {
  const cmd = (name, input) => ({ script: 'run-engine.mjs', cmd: name, flags: { repo: null, ticket: v.ticket, 'run-id': v.run_id }, ...(input !== undefined ? { input } : {}) });
  const stop = (phase, code, cls, reason, evidence = [], facts = {}) => ({ schema: NEXT_SCHEMA, phase, action: 'stop', command: null, role: null,
    reason: `${STOP_REASON[cls]}: ${reason}`, evidence, code, stop_class: cls, facts });
  const go = (phase, action, command, role, reason, evidence = [], facts = {}) => ({ schema: NEXT_SCHEMA, phase, action, command, role, reason, evidence, facts });
  if (v.error) return stop(null, v.error.code, 'unknown', `the engine refused to load the state: ${v.error.reason}`);
  if (!v.exists) return go('INIT', 'run', { ...cmd('init'), flags: { ...cmd('init').flags, dag: null } }, null,
    'no engine state: init the approved plan and DAG (init itself refuses without the owner\'s START)');
  const blocker = [...v.blockers].sort((a, b) => BLOCKER_ORDER.indexOf(a.class) - BLOCKER_ORDER.indexOf(b.class))[0];
  if (blocker) return stop(null, blocker.code, blocker.class, blocker.reason, blocker.evidence, blocker.facts);
  const gated = (phase, gate, step) => {
    const r = v.gates[gate];
    if (!r) return step;
    if (r.kind === 'identity_unavailable') return stop(phase, 'identity_unavailable', 'unknown', `a ${gate} refusal (seq ${r.seq}) has no joinable candidate_id`, [], { key: r.key });
    if (r.kind === 'no_progress') return stop(phase, 'no_progress', 'no_progress', `${gate} refused ${r.key.code} twice (seq ${r.seqs.join(', ')}) with no progress record between; only the gate's own acceptance clears this`, [], { key: r.key, at: r.at });
    return stop(phase, 'gate_refused', 'refused', `${gate} refused ${r.key.code} (seq ${r.seqs[0]}); next never re-names a gate that refused: only its own acceptance clears this`, [], { key: r.key, at: r.at });
  };
  const red = v.phases.find(x => x.phase === 'RED');
  // A drive cannot finish while RED is owed (the barrier holds the dependents), so an owed RED is what settles BUILD/PROVE then.
  const redOwed = red?.code === 'red_pending' && v.facts.red_runners_by_node?.[red.nodes[0]]?.length === 1 ? cmd('gate red', { node: red.nodes[0], command: v.facts.red_runners_by_node[red.nodes[0]][0] }) : null;
  const addOwed = ['red_addendum_owed', 'red_addendum_stale'].includes(red?.code);
  const addCmd = addOwed && v.facts.red_addendum_runners?.length === 1 ? cmd('gate red', { node: red.node, command: v.facts.red_addendum_runners[0], addendum: red.addendum }) : null;
  // ASTF-137: the release of a terminal unit by its carried-out RCA remedy comes first: the unit's own terminal judgment would otherwise keep every drive
  // output (and so BUILD) unsettled, and the release is the only thing that ends it (the gate re-derives binding, evidence and the remedy itself)
  const rel = v.facts.unit_next?.release && red?.code !== 'red_pending' && !addOwed ? v.facts.unit_next : null; // (a RED a remedy made owed is settled first, by the existing path)
  if (rel?.action === 'run') return go('REVIEW', 'run', cmd('drive'), 'builder', `${rel.reason}`, [], { owed: 'unit_review', unit: rel.unit });
  if (rel) return gated('REVIEW', 'unit-review', go('REVIEW', 'dispatch', cmd('gate unit-review', { unit: rel.unit, kind: rel.kind, review_execution: rel.review_execution }), 'reviewer',
    `unit ${rel.unit}: its RCA remedy was carried out: dispatch its release review on the changed evidence, then record it with gate unit-review (no RETRY)`, [], { owed: 'unit_review', ...rel.facts }));
  for (const p of v.phases) {
    if (['accepted', 'not_applicable'].includes(p.state)) continue;
    // ASTF-150: a stale or absent addendum RED slot is renewed by the same gate, targeted at that addendum and node, BEFORE a drive
    // can build what its spec is meant to fail against (so also where an unknown INIT/BUILD/PROVE would be settled by a drive)
    if (addOwed && ['INIT', 'BUILD', 'PROVE', 'RED'].includes(p.phase) && !(p.phase === 'INIT' && p.state === 'not_accepted')) {
      if (!addCmd) return stop('RED', 'red_runner_ambiguous', 'unknown', `RED of addendum ${red.addendum} is owed for ${red.node} but ${v.facts.red_addendum_runners?.length ?? 0} of the DAG's ${v.facts.red_runners.length} RED runners name its pinned specs (exactly one is required)`, red.evidence);
      return gated('RED', 'red', go('RED', 'run', addCmd, null, `${red.reason}: run gate red for that addendum and node (a fresh proof of its own pinned specs)`, red.evidence));
    }
    if (p.state === 'unknown') return stop(p.phase, 'acceptance_unknown', 'unknown', `${p.phase}: ${p.reason}`, p.evidence,
      { settle_with: p.settle !== 'drive' ? null : ['BUILD', 'PROVE'].includes(p.phase) && redOwed ? redOwed : cmd('drive') });
    switch (p.phase) {
      case 'INIT': return stop('INIT', p.code ?? 'init_not_accepted', 'owner', p.reason, p.evidence);
      case 'BUILD': case 'PROVE': case 'RED': {
        if (red.code === 'red_pending') {
          if (!redOwed) return stop('RED', 'red_runner_ambiguous', 'unknown', `RED is owed for ${red.nodes[0]} but ${v.facts.red_runners_by_node?.[red.nodes[0]]?.length ?? 0} of the DAG's ${v.facts.red_runners.length} RED runners name its pinned specs (exactly one is required; next supplies no input specs, so only named {file,name} redSpecs pins are selectable)`, red.evidence);
          return gated('RED', 'red', go('RED', 'run', redOwed, null, `accepted RED is owed for ${red.nodes[0]} before its dependents run`, red.evidence));
        }
        return go(p.phase, 'run', cmd('drive'), 'builder', `${p.reason}: drive dispatches them through the carrier`, p.evidence);
      }
      case 'REASSESS':
        if (p.code !== 'reassess_owed') return stop('REASSESS', p.code, 'owner', p.reason, p.evidence);
        return gated('REASSESS', 'reassess', go('REASSESS', 'run', cmd('gate reassess', {}), null,
          `${p.reason}: run gate reassess on the current candidate (add classifications/surfaces if it asks for them)`, p.evidence, { want: p.want }));
      case 'REVIEW': {
        // ASTF-137: every unit's review comes before the final one (the gate refuses `unit_reviews_missing`); the same dispatch, one more command
        const un = v.facts.unit_next;
        if (un?.action === 'run') return go('REVIEW', 'run', cmd('drive'), 'builder', `${un.reason}`, p.evidence, { owed: 'unit_review', unit: un.unit });
        if (un?.action === 'dispatch') return gated('REVIEW', 'unit-review', go('REVIEW', 'dispatch', cmd('gate unit-review', { unit: un.unit, kind: un.kind, review_execution: un.review_execution }), 'reviewer',
          `dispatch the ${un.kind} review of unit ${un.unit} on its verified evidence, then record it with gate unit-review`, p.evidence, { owed: 'unit_review', ...un.facts }));
        // Codex 3: a confirmation or ship-ready refused because the deviation is unreviewed never latches the fresh original that resolves it
        if (p.code === 'review_owed' && p.deviation_review && ['deviation_unreviewed', 'deviation_work_owed'].includes(v.gates.review?.key?.code))
          return go('REVIEW', 'dispatch', cmd('gate review', { kind: 'original', review_execution: p.review_execution }), 'reviewer',
            'dispatch the primary reviewer and the second opinion on the candidate the deviations are bound to, then record their artifacts with gate review (kind original)', p.evidence,
            { candidate_id: v.candidate.id, excluded_reviewers: v.facts.excluded_reviewers, deviation_review: true, ...(v.facts.units_consumed ? { units_consumed: v.facts.units_consumed } : {}) });
        if (p.code === 'review_owed') return gated('REVIEW', 'review', go('REVIEW', 'dispatch', cmd('gate review', p.generation ? { generation: p.generation, review_execution: `rx-g${p.generation}` } : p.deviation_review ? { kind: 'original', review_execution: p.review_execution } : undefined), 'reviewer',
          'dispatch the primary reviewer and the second opinion on the frozen candidate, then record their artifacts with gate review (kind original)', p.evidence,
          { candidate_id: v.candidate.id, excluded_reviewers: v.facts.excluded_reviewers, ...(p.deviation_review ? { deviation_review: true } : {}), ...(v.facts.units_consumed ? { units_consumed: v.facts.units_consumed } : {}) }));
        // PR-5 (S7a): the two owed steps of the bounded review loop are named instead of stopping. repair_owed: drive runs the
        // finding-bound repair the engine enqueued (runRepairs). confirmation_owed: the targeted confirmation of that same
        // review execution is dispatched (gate review kind confirmation). Every other REVIEW code stays a stop.
        if (p.code === 'repair_owed') return go('REVIEW', 'run', cmd('drive'), 'repair', `${p.reason}: drive dispatches the finding-bound repair`, p.evidence, { owed: 'repair_owed' });
        if (p.code === 'confirmation_owed') return gated('REVIEW', 'review', go('REVIEW', 'dispatch', cmd('gate review', { kind: 'confirmation', review_execution: p.review_execution }), 'reviewer',
          'dispatch the targeted confirmation of the repaired candidate, then record it with gate review (kind confirmation)', p.evidence,
          { owed: 'confirmation_owed', candidate_id: v.candidate.id, excluded_reviewers: v.facts.excluded_reviewers, ...(v.facts.units_consumed ? { units_consumed: v.facts.units_consumed } : {}) }));
        if (p.code === 'prove_owed') return gated('REVIEW', 'prove', go('REVIEW', 'run', cmd('gate prove', {}), null, p.reason, p.evidence));
        // Codex-4: the deviation route's technical stops are the Factory's (the judgment-code table), never an owner stop by category
        return stop('REVIEW', p.code, p.code === 'chain_unrecognized' ? 'unknown' : ['deviation_candidate_mismatch', 'rca_required', 'security_review_stale'].includes(p.code) ? 'off_happy_path' : 'owner', p.reason, p.evidence);
      }
      case 'SHIP_READY': return gated('SHIP_READY', 'ship-ready', go('SHIP_READY', 'run', cmd('gate ship-ready', {}), null, p.reason, p.evidence));
      default: return stop(p.phase, 'unlisted_phase', 'unknown', p.reason, p.evidence);
    }
  }
  return stop('owner_publish', 'owner_publish', 'owner', 'SHIP_READY is accepted for the current candidate: push, PR, CI and merge are the owner\'s (or the opted-in auto-merge)',
    v.phases.find(x => x.phase === 'SHIP_READY').evidence);
}

// ---------------------------------------------------------------------------- I/O

/**
 * The binding and node-file freshness, read the way the engine checks them (verifyBinding digests, drift fingerprints). `dagFile`: the
 * DAG the caller hands the engine with `--dag` (ASTF-173: the supervisor's, when the recorded dag_file is gone), digest-checked as there.
 */
function readFreshness(repoRoot, S, planFile, dagFile) {
  try {
    const text = existsSync(planFile) ? readFileSync(planFile, 'utf8') : null;
    let plan = false;
    try { plan = text !== null && planNarrativeDigest(text) === S.plan_digest; } catch { plan = false; }
    const dag_file = dagFile ?? S.dag_file;
    const dagRaw = typeof dag_file === 'string' && existsSync(dag_file) ? readFileSync(dag_file) : null;
    const dag = dagRaw !== null && sha(dagRaw) === S.dag_digest;
    const drifted = Object.entries(S.nodes ?? {}).filter(([, n]) => n.state === 'done' && isObj(n.fps)
      && Object.entries(fingerprints(repoRoot, Object.keys(n.fps))).some(([p, f]) => n.fps[p] !== f)).map(([id]) => id);
    return { plan, dag, drifted, ...(dagRaw === null ? { dag_missing: true } : {}) };
  } catch (e) { return { plan: false, dag: false, drifted: [], error: `freshness unreadable: ${e.message}` }; }
}

/** The current reassessment tuple parts (installed catalog digest, trusted addendum ids), read-only. */
async function readSecurity(repoRoot, S) {
  let addenda = [];
  try { addenda = securityEvents(S).addenda.map(a => ({ addendum_id: a.addendum_id, pairs: a.pairs.map(({ node, specs }) => ({ node, specs })) })); } catch { /* read below */ }
  try {
    const cat = (await securityPlan()).loadCatalog(catalogOptions({ repoRoot, ticket: S?.ticket }, S?.config));
    if (!cat.ok) return { error: `catalog ${cat.code}`, addenda };
    return { catalog_digest: cat.digest, addendum_set: addenda.map(a => a.addendum_id).sort(), addenda };
  } catch (e) { return { error: e.message, addenda }; }
}

/** Per addendum RED slot the engine recorded: null when redChanges (the engine's own RED predicate) finds nothing moved, else what moved; unreadable -> absent key. */
function addendumFreshness(repoRoot, S, sec) {
  const out = {};
  for (const a of sec?.addenda ?? []) for (const node of new Set(a.pairs.map(p => p.node))) {
    const key = `${a.addendum_id}/${node}`, ev = S.gates?.red_addendum?.[key];
    if (!ev) continue;
    try { out[key] = redChanges({ S, ctx: { repoRoot } }, ev); } catch { /* unread: the slot reads as stale */ }
  }
  return out;
}

/** Read the run and return the accepted-view. */
export async function readRun({ repoRoot, ticket, runId, lastFile, dagFile, statusFn = status }) {
  if (!SAFE_ID.test(ticket ?? '') || !SAFE_ID.test(runId ?? '') || typeof repoRoot !== 'string') throw new Error('repo, a safe ticket and run id are required');
  // ASTF-131: a pinned run's accepted view (its status, catalog and freshness checks) is computed by its pinned copy, whole.
  // A pin that cannot be resolved falls to the code below, whose status is then refused by the engine's runtime guard.
  // A caller's statusFn (a test seam) is handed through: the copy still computes the view.
  let unpinnable = null, pinned = null;
  try { pinned = resolvePinned(repoRoot, ticket, import.meta.url); } catch (e) { unpinnable = { code: e.code ?? 'runtime_unavailable', message: e.message }; }
  if (pinned && !isSelf(pinned.dir, import.meta.url))
    return (await import(pathToFileURL(join(pinned.dir, 'scripts', 'engine-accepted.mjs')).href)).readRun({ repoRoot, ticket, runId, lastFile,
      ...(dagFile === undefined ? {} : { dagFile }), ...(statusFn === status ? {} : { statusFn }) });
  // S1: the one placement resolver (legacy per-worktree or durable common-dir run directory); ambiguity is status's refusal
  let placed = null;
  try { placed = enginePaths(repoRoot, ticket, { prefer: 'legacy' }); } catch { /* status refuses state_placement_ambiguous below */ }
  const files = placed ? { state: placed.state, log: placed.log }
    : { state: gitPath(repoRoot, `ai-skills/ship-ticket/${ticket}.state.json`), log: gitPath(repoRoot, `ai-skills/ship-ticket/${ticket}.engine.jsonl`) };
  const input = { ticket, runId, files, S: null, raw: null, statusOut: null, logText: '', candidate: null, last: null };
  const before = existsSync(files.state) ? readFileSync(files.state, 'utf8') : null;
  // ASTF-131: a pinned run whose copy cannot be resolved is a stop, as the engine CLI refuses it: never this code's view
  if (unpinnable) return acceptedView({ ...input, statusError: unpinnable });
  try { input.statusOut = await statusFn({ repoRoot, ticket, runId }); } catch (e) { input.statusError = { code: e.code ?? 'status_failed', message: e.message }; }
  if (input.statusError) return acceptedView(input);
  input.raw = readFileSync(files.state, 'utf8');
  // status read the file itself: a commit between the two reads would mix two states
  if (input.raw !== before) return acceptedView({ ...input, statusError: { code: 'state_moved', message: 'the engine state changed during the read; read again' } });
  input.S = JSON.parse(input.raw);
  input.logText = existsSync(files.log) ? readFileSync(files.log, 'utf8') : '';
  input.candidate = baseCandidate(repoRoot, input.S, input.S.pinned_exclusions ?? []);
  input.freshness = readFreshness(repoRoot, input.S, resolve(repoRoot, '.specs', 'plans', `${ticket}.md`), dagFile);
  input.sec = securityOn(input.S) ? await readSecurity(repoRoot, input.S) : null;
  input.addendum_red = addendumFreshness(repoRoot, input.S, input.sec);
  if (lastFile !== undefined) {
    const file = resolve(lastFile);
    try {
      if (statSync(file).size > MAX_LAST_BYTES) throw new Error(`larger than ${MAX_LAST_BYTES} bytes`);
      input.last = { file, value: JSON.parse(readFileSync(file, 'utf8')) };
    } catch (e) { input.last = { file, error: `unreadable --last: ${e.message}` }; }
  }
  return acceptedView(input);
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i]?.startsWith('--') ? rest[i].slice(2) : null;
    if (!k || rest[i + 1] === undefined || Object.hasOwn(flags, k) || !['repo', 'ticket', 'run-id', 'last'].includes(k)) throw new Error(`bad, unknown or repeated flag: ${rest[i]}`);
    flags[k] = rest[i + 1];
  }
  if (!['view', 'next'].includes(cmd) || !flags.repo || !flags.ticket || !flags['run-id'])
    throw new Error('usage: engine-accepted.mjs view|next --repo <dir> --ticket <key> --run-id <id> [--last <drive output JSON file>]');
  const repoRoot = resolve(flags.repo);
  const v = await readRun({ repoRoot, ticket: flags.ticket, runId: flags['run-id'], lastFile: flags.last });
  if (cmd === 'view') return { out: v, code: 0 };
  const n = nextStep(v);
  if (n.command) n.command.flags.repo = repoRoot;
  return { out: n, code: n.action === 'stop' ? 2 : 0 };
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).then(({ out, code }) => { process.stdout.write(JSON.stringify(out, null, 2) + '\n'); process.exitCode = code; })
    .catch(e => { process.stderr.write(`engine-accepted: ${e.message}\n`); process.exitCode = 1; });
}
