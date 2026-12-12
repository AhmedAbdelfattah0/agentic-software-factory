/**
 * ASTF-169 (BRD 19.1-19.7, 20.5): plain-language status, task outcomes and the batch summary, rendered ONLY from recorded facts
 * (the manifest, the wave journal and what the supervisor snapshotted from each engine state into `report[ticket]`). Pure: no
 * model call, no read, no effect. Like `run-engine.mjs list`, it prints ids, codes and names, never a reason text, a finding or
 * a command's output, so nothing a project or provider wrote into one can leak into a report. What is not recorded is "unknown".
 */
import { totalsByBasis } from './usage.mjs';
import { checkResults } from './engine-security-decl.mjs';

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const word = (v, other = 'unknown') => (typeof v === 'string' && SAFE.test(v) ? v : other);
/** A recorded cause as its code alone: what follows a `:` can be an error's own text. */
const code = (v) => word(String(v ?? '').split(':')[0]);
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;

/** What one engine state says about verification, review, security and cost; a part it does not record is left out. */
export function factsOf(S) {
  const out = {};
  const commands = S?.local_proof?.commands;
  if (Array.isArray(commands) && commands.length) out.verification = commands.map((c) => `${word(c?.name)} ${word(c?.result)}`);
  const reviews = (S?.review_chain ?? []).filter((r) => r?.outcome);
  if (reviews.length) out.review = reviews.map((r) => `${word(r.kind)} ${word(r.outcome)}${r.second_opinion_outcome ? `, second opinion ${word(r.second_opinion_outcome)}` : ''}`);
  if (S?.ship_ready) { // the engine's own gate passed: its mandatory checks, read as that gate read them
    out.gated = true;
    try {
      const checks = checkResults(S, S.local_proof);
      out.security = checks.length ? checks.map((c) => `${word(c.category)} ${word(c.status)}`) : ['no separate security check is configured for this run'];
    } catch { /* unreadable: security stays unknown */ }
  }
  const failures = (S?.proof_failures ?? []).map((f) => ({ id: word(f?.id), commands: (f?.failed ?? []).map((c) => word(c?.name)).join(', ') || 'unknown' }));
  if (failures.length) out.proof_failures = failures;
  const escalations = (S?.attempts ?? []).filter((a) => a?.escalated === true).map((a) => ({ id: word(a.attempt_id), node: word(a.node), model: word(a.model) }));
  if (escalations.length) out.escalations = escalations;
  try {
    const { bases } = totalsByBasis(S?.usage ?? [], S?.run_id ?? null);
    const cost = Object.entries(bases).map(([basis, b]) => `${b.reported_cost_usd === null ? 'unknown' : `$${b.reported_cost_usd.toFixed(2)}`} (${basis} basis${b.events_without_usage ? ', partial' : ''})`);
    if (cost.length) out.cost = cost;
  } catch { /* an unreadable usage record: the cost stays unknown */ }
  return out;
}

const prOf = (rec) => {
  const pr = rec?.publication?.pr;
  if (typeof pr?.url === 'string' && PR_URL.test(pr.url)) return pr.url;
  const built = `https://github.com/${pr?.repo}/pull/${pr?.number}`;
  return PR_URL.test(built) ? built : null;
};
const codes = (list) => [...new Set((Array.isArray(list) ? list : []).map((f) => word(f?.code ?? f, null)).filter(Boolean))].join(', ');
const minutes = (r, now) => (Number.isFinite(r?.started_at) ? `${Math.max(0, Math.round(((r.ended_at ?? now) - r.started_at) / 60000))} min` : 'unknown');

function mergeLine(rec) {
  if (!rec) return 'not merged';
  if (rec.merge === 'merged') return rec.observed === 'owner_merge' ? 'merged by the owner' : 'merged';
  return rec.merge === 'awaiting_owner_merge' ? 'awaiting the owner' : 'not merged';
}
function deployLine(rec) {
  if (rec?.merge !== 'merged') return 'not started';
  if (Array.isArray(rec.deploy_obligations) && !rec.deploy_obligations.length) return 'not applicable';
  if (rec.observed === 'owner_merge') return 'unknown (not verified by the Factory)';
  if (!Array.isArray(rec.deploy_obligations)) return 'unknown (whether one is required could not be read)';
  const state = rec.deployment?.state;
  return state === 'verified' ? 'verified' : state === 'failed' ? 'FAILED' : state === 'needs_owner' ? 'waiting for the owner' : 'pending';
}
const trackerLine = (rec, noItem) => (noItem || rec?.tracker === 'not_applicable' ? 'not applicable' : rec?.tracker === 'closed' ? 'closed' : rec?.tracker === 'due' ? 'closure due' : 'not confirmed');
const cleanupLine = (rec) => (rec?.cleanup?.outcome === 'cleaned' ? 'done' : rec?.cleanup ? `pending (${code(rec.cleanup.reason)})` : 'not done');

/**
 * The outcome of one ticket as recorded -> { kind, headline, remaining, continuing, action }. `delivery` is the supervisor's
 * `deliveryOf(record)`; `ended` is the state a `run` stopped the ticket on, absent for an on-demand report, which cannot know
 * whether a `run` is active. DONE & SHIPPED has ONE source: a merge the Factory made
 * whose delivery ended `shipped` (deployment verified or not applicable, tracker closed, local work cleaned).
 */
function verdict({ key, rec, blocked, handedOff, delivery, ended, wait, wave, noItem }) {
  // ASTF-161: a source with no item never has a closure to wait for or to ask of the owner
  const after = noItem ? ' and cleanup' : ', tracker closure and cleanup', closure = noItem ? '' : ', tracker closure';
  const runIt = `\`supervisor.mjs run --wave ${wave}\``;
  const unseen = 'unknown (this report cannot see whether a run is active)';
  const resume = `unless a run is already active, start ${runIt}`;
  const v = (kind, headline, remaining, continuing, action) => ({ kind, headline, remaining, continuing, action });
  if (blocked) return v('blocked', 'NOT DONE - BLOCKED', `everything after the blocker ${word(blocked.code)}`, 'no',
    `resolve the blocker ${word(blocked.code)} (its recorded detail is in \`supervisor.mjs status\`), then run again`);
  if (rec?.merge === 'merged' && rec.observed !== 'owner_merge' && delivery) {
    if (delivery.end === 'shipped') return v('done', 'DONE & SHIPPED', 'nothing', 'not needed', 'none');
    const state = rec.deployment?.state;
    if (state === 'failed') return v('deploy_failed', 'NOT DONE - DEPLOYMENT FAILED', `a verified deployment${after}`, 'no; running again re-reads the deployment', 'fix or re-run the failed deployment, then run again');
    if (state === 'needs_owner') return v('awaiting_deploy', 'READY - AWAITING OWNER DEPLOYMENT', `the deployment${after}`, 'no; a run after your deployment records it', 'deploy the merged revision, then run again');
    if (!Array.isArray(rec.deploy_obligations)) {
      const gaveUp = delivery.why?.deployment === 'obligations_unknown';
      return v('deploy_unknown', 'NOT DONE - DEPLOYMENT REQUIREMENT UNKNOWN', `confirming whether a deployment is required${after}`,
        gaveUp ? 'no' : ended ? 'no, this run stopped; running again reads it again' : unseen,
        gaveUp ? 'confirm whether the merged revision needs a deployment, and verify it if so' : ended ? `run ${runIt} again` : resume);
    }
    if (delivery.end === 'tracker_due' && ended === 'tracker_close_failed') return v('tracker_close_failed', 'NOT DONE - TRACKER CLOSURE FAILED', 'tracker closure and cleanup', 'no', 'close the tracker item, then record it with `supervisor.mjs tracker-done` and run again');
    if (delivery.end === 'tracker_due') return v('tracker_due', 'NOT DONE - TRACKER CLOSURE PENDING', 'tracker closure and cleanup',
      ended ? 'yes, once this session closes the tracker item' : unseen,
      ended ? 'none' : `unless a running session is closing it: close the tracker item, record it with \`supervisor.mjs tracker-done --wave ${wave} --ticket ${key}\`, then start ${runIt}`);
    if (delivery.wait === 'cleanup') return v('cleanup', 'NOT DONE - DELIVERED, CLEANUP PENDING', 'local cleanup',
      ended ? 'no, this run stopped; running again retries it' : unseen, ended ? 'clear the cleanup reason below, then run again' : `clear the cleanup reason below; ${resume}`);
    return v('deploy_pending', 'NOT DONE - DEPLOYMENT PENDING', `a verified deployment${after}`,
      ended ? 'no, this run stopped; running again resumes the checks' : unseen, ended ? 'check the deployment on its host, then run again' : `check the deployment on its host; ${resume}`);
  }
  if (rec?.merge === 'merged' && noItem) {
    const owed = deployLine(rec) !== 'not applicable', cleaned = rec.cleanup?.outcome === 'cleaned';
    // the owner merged, no deployment is owed and there is no item: only local cleanup can remain
    if (!owed && cleaned) return v('owner_delivered', 'MERGED BY OWNER - NOTHING LEFT', 'nothing', 'not needed', 'none');
    return v('owner_merged', owed ? 'NOT DONE - MERGED, DEPLOYMENT NOT CONFIRMED' : 'NOT DONE - MERGED, CLEANUP PENDING',
      [owed ? 'deployment verification' : null, cleaned ? null : 'local cleanup'].filter(Boolean).join(' and '), 'no',
      owed ? 'if not already done, verify the deployment' : `none now; a later ${runIt} retries the cleanup`);
  }
  if (rec?.merge === 'merged') {
    const deploy = deployLine(rec) === 'not applicable' ? '' : 'deployment verification and ';
    return v('owner_merged', 'NOT DONE - MERGED, CLOSURE NOT CONFIRMED', `${deploy}tracker closure${rec.cleanup?.outcome === 'cleaned' ? '' : ' and cleanup'}`, 'no',
      `if not already done, ${deploy ? 'verify the deployment and ' : ''}close the tracker item; if you already did, nothing (the Factory cannot confirm ${deploy ? 'either' : 'it'})`);
  }
  // a wave without publication records the Engine's SHIP_READY hand-over alone: no PR, nothing validated
  const unpublished = handedOff || (rec?.merge === 'awaiting_owner_merge' && rec.shipped !== true && !rec.publication && !rec.validation);
  if (unpublished) return v('unpublished', 'NOT DONE - BUILT AND REVIEWED, NOT PUBLISHED', `publication, merge, any deployment${closure}`, 'no, delivery was not authorized', 'publish and merge the branch');
  const pr = prOf(rec);
  if (rec?.merge === 'awaiting_owner_merge' && rec.shipped === true) return v('awaiting_merge', 'READY - AWAITING OWNER MERGE', `your merge, any deployment${closure}`, 'no, the merge is yours; a later run records it', `merge ${pr ?? 'the pull request'}`);
  if (rec) {
    const why = codes(rec.validation?.failures) || codes(rec.failures) || codes(rec.reasons);
    return v('handoff', 'NOT DONE - HANDED TO THE OWNER', `a passing delivery${why ? ` (${why})` : ''}, merge${closure}`, 'no', `check ${pr ?? 'the branch'} and resolve ${why || 'what stopped its validation'}`);
  }
  if (ended === 'parked:proof_command_unavailable') return v('open', 'NOT DONE', 'mandatory verification (parked:proof_command_unavailable)',
    'this run stopped. A scheduled tick can retry after the executable is restored', 'if no automatic ticks are scheduled, resume after restoration');
  return v('open', 'NOT DONE', `delivery (current state: ${word(ended)}${wait ? `, waiting on ${code(wait.cause)}` : ''})`,
    ended ? 'no, this run stopped' : unseen, ended ? 'fix the cause the run result names, then run again' : resume);
}

/** Every ticket's recorded facts and outcome. `deliveries[key]` and `ended[key]` come from the supervisor. */
export function reportOf(manifest, doc, { now, deliveries = {}, ended = {}, wave = '<manifest>' }) {
  return (manifest.tickets ?? []).map((t) => {
    const key = t.key, rec = doc?.ship_ready?.[key] ?? null, r = doc?.report?.[key] ?? {};
    const blocked = doc?.blocked?.[key] ?? null, handedOff = Boolean(doc?.handed_off?.[key]);
    const o = verdict({ key, rec, blocked, handedOff, delivery: deliveries[key], ended: ended[key], wait: doc?.waits?.[key]?.report, wave, noItem: t.tracker_sync === false });
    return { key, title: typeof r.title === 'string' ? r.title : key, rec, facts: r, blocked, handedOff, elapsed: minutes(r, now), pr: prOf(rec), noItem: t.tracker_sync === false, ...o };
  });
}

// `gated`: the engine state recorded SHIP_READY, whose gates include verification and review
const recorded = (list, gated) => (list?.length ? list.join('; ') : gated ? 'passed its engine gate (details unknown)' : 'unknown');

/** The terminal message of one task: the outcome first, the technical lines after it. */
export function renderOutcome(x) {
  const gated = x.facts.gated === true;
  return [
    `${x.headline}: ${x.title}`,
    // the approved objective; it is the result only once the engine's gates passed
    `${gated ? 'What was done (approved objective)' : 'Intended change (approved objective, not confirmed complete)'}: ${typeof x.facts.objective === 'string' ? x.facts.objective : 'unknown'}`,
    x.kind === 'done' ? `The change is merged and delivered${x.noItem ? '; its source has no item to close' : ' and closed'}. No action is required from you.` : `Remaining: ${x.remaining}.`,
    `Factory continuing automatically: ${x.continuing}. Your action: ${x.action}.`,
    `Pull request: ${x.pr ?? 'none recorded'}`,
    `Verification: ${recorded(x.facts.verification, gated)}`,
    `Review: ${recorded(x.facts.review, gated)}`,
    `Security: ${recorded(x.facts.security, gated)}`,
    `Merge: ${mergeLine(x.rec)} | Deployment: ${deployLine(x.rec)} | Tracker: ${trackerLine(x.rec, x.noItem)} | Cleanup: ${cleanupLine(x.rec)}`,
    `Time: ${x.elapsed} | Reported build cost (reviews not included): ${x.facts.cost?.join('; ') ?? 'unknown'}`,
  ].join('\n');
}

/** The concise status of the batch (BRD 19.1, 19.4): one line per ticket with its stage and delivery state. */
export function renderStatus(manifest, view, items) {
  const lines = items.map((x) => {
    const row = view.tickets[x.key] ?? {};
    const delivery = x.rec ? `merge ${mergeLine(x.rec)}, deployment ${deployLine(x.rec)}, tracker ${trackerLine(x.rec, x.noItem)}, cleanup ${cleanupLine(x.rec)}` : 'not published';
    const note = x.blocked ? ` (${word(x.blocked.code)})` : row.persistent_wait ? ` (waiting on ${code(row.persistent_wait.cause)})` : '';
    return `- ${x.key}: ${word(row.state)}${note} | ${delivery} | ${x.elapsed}`;
  });
  return [`Batch ${word(manifest.wave_id)} status:`, ...lines].join('\n');
}

/** The group's final summary (BRD 19.6). */
export function renderSummary(manifest, doc, items) {
  const list = (f) => items.filter(f).map((x) => x.key).join(', ') || 'none';
  const ops = Object.values(doc?.ops ?? {});
  const recoveries = Object.values(doc?.unblocked ?? {}).reduce((n, l) => n + l.length, 0);
  return [
    `Batch ${word(manifest.wave_id)} summary: ${items.filter((x) => x.kind === 'done').length} of ${items.length} done and shipped.`,
    `Done & shipped: ${list((x) => x.kind === 'done')}`,
    `SHIPPED (published, CI passed): ${list((x) => x.rec?.shipped === true)}`,
    `Merged: ${list((x) => x.rec?.merge === 'merged')}`,
    `Deployment verified: ${list((x) => deployLine(x.rec) === 'verified')}`,
    `Tracker closed: ${list((x) => x.rec?.tracker === 'closed')}`,
    `Awaiting your delivery: ${list((x) => ['awaiting_merge', 'awaiting_deploy', 'unpublished', 'handoff', 'owner_merged'].includes(x.kind))}`,
    `Blocked: ${list((x) => x.kind === 'blocked')}`,
    `Unresolved: ${list((x) => x.kind !== 'done' && x.kind !== 'owner_delivered')}`,
    `Factory bugs: ${Object.values(doc?.defects ?? {}).map((d) => `${word(d.code)}${d.issue_url ? ` ${word(d.issue_url)}` : ''}`).join(', ') || 'none recorded'}`,
    `Metrics: ${ops.length} operations, ${ops.filter((o) => o.op?.startsWith('review.')).length} review operations, ${recoveries} recorded retries.`,
  ].join('\n');
}

/** The significant events recorded so far (BRD 19.3), each with a stable id so it is announced once. Completion is the outcome message. */
export function eventsOf(manifest, doc) {
  const out = [];
  const add = (id, text) => out.push({ id, text });
  for (const { key } of manifest.tickets ?? []) {
    const rec = doc?.ship_ready?.[key], facts = doc?.report?.[key];
    for (const f of facts?.proof_failures ?? []) add(`proof:${key}:${f.id}`, `${key}: local verification failed (${f.commands}).`);
    for (const e of facts?.escalations ?? []) add(`escalated:${key}:${e.id}`, `${key}: step ${e.node} was escalated to a stronger model (${e.model}).`);
    for (const o of Object.values(doc?.ops ?? {})) if (o.ticket === key && o.op === 'ci.diagnose') add(`ci:${key}:${o.head}`, `${key}: CI failed on the published head; the Factory is diagnosing it.`);
    for (const u of doc?.unblocked?.[key] ?? []) add(`retried:${key}:${u.op_id}:${u.code}`, `${key}: retried after ${word(u.code)}.`);
    if (Object.values(doc?.ops ?? {}).some((o) => o.ticket === key && o.op === 'rca')) add(`rca:${key}`, `${key}: a repeated review finding escalated to root-cause analysis.`);
    if (rec?.merge === 'merged') add(`merged:${key}`, `${key}: merged.`);
    if (rec?.deployment?.state === 'verified') add(`deployed:${key}`, `${key}: deployment verified.`);
    if (rec?.deployment?.state === 'failed') add(`deploy_failed:${key}`, `${key}: deployment FAILED.`);
  }
  for (const d of Object.values(doc?.defects ?? {})) if (d.confidence === 'confirmed') add(`defect:${d.id}`, `A Factory bug needs tracking: ${word(d.code)}.`);
  return out;
}
