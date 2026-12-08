/**
 * ASTF-170 (BRD 20.5, 19.6): the measurement events (measure/events.mjs) the engine and the supervisor owe, derived from what each
 * has ALREADY recorded (engine state and engine log; the wave journal). Pure: no read, no write, no clock. Every id and timestamp
 * comes from a recorded fact where one exists, so a replay derives the same events and the writer (run-log.mjs recordMetrics)
 * skips the ones it holds. Only ids, enums and numbers are taken: never a reason, a finding text, a command or provider output.
 * Each event name has one owner here, except milestone, model_call and stage, whose ids never overlap between the two.
 * Metrics are read by people; nothing in the Factory decides from them.
 */
import { createHash } from 'node:crypto';
import { SAFE_ID } from './events.mjs';

const TOKENS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens'];
const iso = (v) => { const t = typeof v === 'number' ? v : Date.parse(v ?? ''); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const tokens = (u) => Object.fromEntries(TOKENS.filter((k) => Number.isSafeInteger(u?.[k]) && u[k] >= 0).map((k) => [k, u[k]]));
const point = (name, metrics, at, detail) => ({ name, metrics, startedAt: at, endedAt: at, ...(detail ? { detail } : {}) });
/** An interval; an end that was not recorded (or precedes the start) is the start, and the caller says the duration is unknown. */
const interval = (name, metrics, from, to) => ({ name, metrics, startedAt: from, endedAt: to && Date.parse(to) >= Date.parse(from) ? to : from });

function modelCall({ source, id, provider, role, attempt, from, to, usage }) {
  const known = Boolean(from && to && Date.parse(to) >= Date.parse(from));
  const at = from ?? to;
  return interval('model_call', { label: 'measured', source, call_id: id, provider, role, attempt, duration_known: known, ...tokens(usage) }, at, to ?? at);
}

/** `rows` are the parsed lines of the engine log; `now` stamps only the facts that carry no time of their own (labelled estimated). */
export function engineEvents(S, rows, now) {
  const out = [], at = iso(now);
  const created = iso(S?.created_at);
  if (created) out.push(point('milestone', { label: 'estimated', at: 'plan_approved' }, created));
  const attempts = S?.attempts ?? [];
  for (const u of S?.usage ?? []) {
    if (u?.source !== 'engine' || u.run_id !== S.run_id) continue;
    const a = attempts.find((x) => x.attempt_id === u.attempt_id);
    if (!a || a.envelope?.spawn_error) continue; // a provider that never started is not a model invocation
    const same = attempts.filter((x) => x.kind === a.kind && x.node === a.node);
    out.push(modelCall({ source: 'engine', id: a.attempt_id, provider: u.provider, role: a.kind, attempt: same.indexOf(a) + 1,
      from: iso(a.started_at), to: iso(a.envelope?.ended_at), usage: u }));
  }
  const mine = rows.filter((r) => r?.run_id === S?.run_id && iso(r.timestamp));
  const gates = mine.filter((r) => r.event === 'GATE');
  for (const r of gates) {
    const n = Number(String(r.event_id).slice(`gate-${S.run_id}-`.length));
    out.push(point('gate_call', { label: 'measured', n, gate: r.gate, ok: r.ok === true, ...(SAFE_ID.test(r.code ?? '') ? { code: r.code } : {}) }, iso(r.timestamp)));
  }
  const proved = iso(gates.find((r) => r.gate === 'prove' && r.ok === true)?.timestamp);
  const ready = iso(mine.find((r) => r.event === 'SHIP_READY')?.timestamp);
  if (created && proved) out.push(interval('stage', { label: 'measured', stage: 'build' }, created, proved));
  if (ready) out.push(point('milestone', { label: 'measured', at: 'ship_ready' }, ready));
  if (proved && ready) out.push(interval('stage', { label: 'measured', stage: 'review' }, proved, ready));
  const chains = [['final', S?.review_chain ?? []], ...Object.values(S?.unit_reviews ?? {}).map((u, i) => [`unit${i + 1}`, u?.chain ?? []])];
  for (const [scope, chain] of chains) {
    chain.filter((r) => r?.kind === 'original' || r?.kind === 'confirmation').forEach((r, i) => {
      if (r.outcome !== 'PASS' && r.outcome !== 'FAIL') return;
      const second = r.second_opinion_outcome === 'PASS' || r.second_opinion_outcome === 'FAIL' ? { second_verdict: r.second_opinion_outcome } : {};
      out.push(point('review_verdict', { label: 'estimated', scope, n: i + 1, round_kind: r.kind, verdict: r.outcome, ...second }, at));
    });
    for (const r of chain.filter((x) => x?.kind === 'repair')) {
      // numbered by its attempt's place in the append-only attempts list, which no later repair of another chain can move
      const i = attempts.findIndex((x) => x.attempt_id === r.attempt_id), a = attempts[i], from = iso(a?.started_at), to = iso(a?.envelope?.ended_at);
      if (a) out.push({ ...interval('repair_batch', { label: from && to ? 'measured' : 'estimated', n: i + 1 }, from ?? at, to ?? from ?? at), detail: { finding_ids: [] } });
    }
  }
  return out;
}

/**
 * The supervisor's own: the model processes it launched itself (reviewers, reconciler, RCA, diagnosis: the engine never sees them)
 * and the delivery of each ticket. `usageOf(op, provider)` reads the finished process's reported usage (or null).
 * A call already in the log (`have`: its event ids) is skipped before its output is read again. `report` is the ticket's journal
 * record: `ready_at` is the Engine's own SHIP_READY instant of what was delivered (none: no delivery duration); `merged_at` and
 * `delivered_at` are the instants the supervisor first saw each.
 */
export function supervisorEvents(ops, report, usageOf, have = new Set()) {
  const out = [], seen = new Map();
  for (const o of ops) {
    seen.set(o.op, (seen.get(o.op) ?? 0) + 1); // every op of the name in journal order, so a leg still running keeps its number
    if (o.spec_kind !== 'agent' || o.state !== 'recorded' || !o.attempt_id || o.result?.spawn_error || !['ran', 'failed', 'lost', 'timed_out'].includes(o.result?.outcome)) continue; // released: it was invoked, whatever came back
    const role = String(o.op).split('.')[0], provider = o.launched?.provider ?? o.route?.provider;
    const id = `sv-${createHash('sha256').update(`${o.op_id} ${o.attempt_id}`).digest('hex').slice(0, 32)}`;
    if (have.has(`model_call-${id}`)) continue;
    out.push(modelCall({ source: 'supervisor', id, provider, role,
      attempt: seen.get(o.op), from: iso(o.started_at), to: iso(o.result.at), usage: usageOf(o, provider) }));
  }
  const ready = iso(report?.ready_at), merged = iso(report?.merged_at), done = iso(report?.delivered_at);
  // a merge the owner made is seen at the next run, so its instant is only an upper bound
  const label = report?.owner_merge ? 'estimated' : 'measured';
  if (merged) out.push(point('milestone', { label, at: 'merged' }, merged));
  if (ready && merged && Date.parse(ready) <= Date.parse(merged)) out.push(interval('stage', { label, stage: 'delivery' }, ready, merged));
  if (merged && done) out.push(interval('stage', { label, stage: 'closure' }, merged, done));
  return out;
}
