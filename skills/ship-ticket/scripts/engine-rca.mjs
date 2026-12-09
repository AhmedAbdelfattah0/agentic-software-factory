/**
 * ASTF-137 (BRD 12.9, 12.10, 12.12, 17.2, 17.4): the root-cause analysis of a finding that failed review a third time, and the
 * remedy it names, recorded by the engine (`gate rca`) and carried out through the existing repair queue and carrier.
 *
 *   - ONE RCA answers every finding owed one (third occurrence, or a confirmation that failed a second time). Machine checks only, on
 *     recorded facts: it states a cause, a remedy and its verification (three different statements); its evidence cites a failed record
 *     or the key of EACH finding it answers (a path is no evidence); its remedy adds at least one word of its own to every approach recorded
 *     for them and to every earlier remedy (a floor against restatement, nothing more); the paths it may change are contained in the approved
 *     writes. Whether the approach really changed is shown by the successor's review, which is told what the RCA promised, never by a similarity score.
 *   - The record is bound by a digest to ONE repair of kind `rca` (id `rca-<digest8>`, the existing S.repairs entry is the state:
 *     no other store), whose brief is written from the record. A finding whose earlier occurrences an RCA already answered
 *     (a repeat) is diagnosed by the strong tier (the supervisor routes its RCA agent there); its remedy is NOT routed to the review tier, because the model that builds
 *     can no longer review (BRD 12.3): escalating the builder to the reviewer's tier would leave the changed work unreviewable (alternate routes: ASTF-141).
 *   - The generation that follows (`succeed`) reads the DONE repair, copies the RCA and its digest into the generation, and answers
 *     exactly the failed records the RCA named (`rca_answered`); the failure history stays in the review chain.
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rcaCandidates, reviewRecordsOf, answeredGenerations } from './gate.mjs';
import { under, successionOn, note } from './engine-dag.mjs';

const no = (code, reasons, extra = {}) => ({ ok: false, code, judgment_point: false, reasons, ...extra });
const text = (v) => typeof v === 'string' && v.trim().length > 0;
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const digestOf = (rca) => 'sha256:' + createHash('sha256').update(JSON.stringify(rca, Object.keys(rca).sort())).digest('hex');
const SAFE_REL = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]+$/;
const STOP = new Set(['a', 'an', 'the', 'to', 'of', 'in', 'on', 'and', 'or', 'it', 'is', 'for', 'by', 'at', 'with', 'then', 'instead']);
const tokens = (s) => new Set(norm(s).split(' ').filter((w) => w && !STOP.has(w)));
/** A remedy restates a recorded approach when it adds no word of its own to it (after normalization): the same repair in fewer or the same words is no change (BRD 12.10). A floor, never a judgment of meaning. */
const restates = (remedy, approach) => { const x = tokens(remedy), y = tokens(approach); return x.size > 0 && [...x].every((w) => y.has(w)); };

/** The generations of a run, oldest first. */
const generationsOf = (S) => S?.succession?.generations ?? [];
/** The RCA repairs of a run (the pending remedies, the done ones a generation has not consumed, and history). */
export const rcaRepairs = (S) => (S?.repairs ?? []).filter((r) => r.kind === 'rca');
/** The RCA repair an `rca` generation consumed, by id. */
const consumed = (S) => new Set(generationsOf(S).map((g) => g.rca_repair).filter(Boolean));
/** The remedy repair not yet consumed (pending, running, failed or done), or null. A remedy is consumed by a generation (`rca_repair`), or on the repair itself (`consumed`: a remedy done before any review froze). */
export const openRemedy = (S) => rcaRepairs(S).find((r) => !r.consumed && !consumed(S).has(r.id) && !['cancelled', 'replaced'].includes(r.state)) ?? null; // (`replaced`: a recorded deviation took the failed remedy's place, ASTF-133)

/** `gate rca`: validate the RCA of the findings now due and enqueue its remedy repair. */
export function rcaGate(E, input, candidate) {
  const { S } = E;
  const cand = rcaCandidates(S);
  const due = [...cand.due, ...cand.stalled];
  if (!due.length) return no('rca_not_due', ['no finding has failed review a third time, or failed its confirmation a second time, since its last RCA']);
  // a frozen run records the remedy as a generation: refuse before the work is done when that cannot happen
  if (S.freeze && !successionOn(S)) return no('rca_needs_succession', ['the review froze the candidate and the run has no config.succession: the remedy could not be recorded as a generation']);
  const open = openRemedy(S);
  // a remedy that failed (the carrier, an infra failure, no change) is superseded by a new RCA that knows it failed, routed one tier up (BRD 12.12, 17.3)
  if (open?.outside && S.judgments.some((j) => j.node === open.id)) return no('rca_remedy_outside', [`remedy ${open.id} wrote outside its approved paths (${open.outside.join(', ')}): a recorded deviation covers them first (the supervisor records it from status deviation_requests, ASTF-216), then a new RCA supersedes it`]);
  if (open && open.state !== 'failed') return no('rca_pending', [`remedy ${open.id} (${open.state}) is not yet consumed: one remedy at a time`]);
  // ONE RCA answers every finding now owed one (a partial RCA would leave the generation refused and no way to record the rest)
  const chosen = due;
  const names = input.finding_keys;
  if (names !== undefined && [...names].sort().join('\0') !== due.map((k) => k.key).sort().join('\0')) return no('bad_input', [`finding_keys, when given, names exactly the findings owed an RCA: ${due.map((k) => k.key).join(', ')}`]);
  const gaps = [];
  for (const k of ['cause', 'remedy', 'verification']) if (!text(input[k])) gaps.push(`${k} is required (why the earlier attempts failed / what now changes / how the change is verified)`);
  if (!Array.isArray(input.evidence) || !input.evidence.length || !input.evidence.every(text)) gaps.push('evidence is a non-empty list of strings');
  const paths = [...new Set((Array.isArray(input.paths) ? input.paths : []).map((p) => (typeof p === 'string' ? p.replace(/\/+$/, '') : p)))]; // one spelling: the carrier reads the stored path literally
  if (!paths.length || !paths.every((p) => typeof p === 'string' && SAFE_REL.test(p))) gaps.push('paths names the relative paths the remedy may change');
  if (gaps.length) return no('incomplete_contract', gaps);
  if ([[input.cause, input.remedy], [input.remedy, input.verification], [input.cause, input.verification]].some(([a, b]) => norm(a) === norm(b))) return no('rca_not_substantive', ['the cause, the remedy and its verification must be three different statements']);
  // every finding this RCA answers is cited by the evidence (one finding's diagnosis never answers another's)
  // a finding is cited by its OWN key on a token boundary (rx-1:F1 is not rx-1:F10); a record id is shared by every finding that failed in it, so it cites only the unattributed identity
  const esc = (f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cites = (e, f) => new RegExp('(^|[^\\w:.-])' + esc(f) + '($|[\\s,;)\\]"\'`]|[.:!?](?:\\s|$))').test(String(e));
  const uncited = chosen.filter((k) => !input.evidence.some((e) => cites(e, k.key) || (k.key === 'unattributed' && k.record_ids.some((id) => cites(e, id)))));
  if (uncited.length) return no('rca_not_substantive', [`no evidence entry cites the finding key of: ${uncited.map((k) => k.key).join(', ')}: cite each finding by its key (such as rx-1:F1); a record id or a path alone is no evidence`]);
  // the approach the RCA must differ from is a RECORDED one: an RCA of findings whose repair approach was never recorded has nothing to be compared with
  const unrecorded = chosen.filter((k) => !k.approaches.length);
  if (unrecorded.length) return no('rca_not_substantive', [`no repair approach is recorded for ${unrecorded.map((k) => k.key).join(', ')}: the reconciliation rows of a fix finding record their planned repair in approach (BRD 12.8, 12.10)`]);
  // a restatement is no change (BRD 12.10): the remedy differs from every approach recorded for these findings and every earlier remedy
  const before = new Set([...chosen.flatMap((k) => k.approaches), ...rcaRepairs(S).map((r) => r.rca?.remedy), ...generationsOf(S).map((g) => g.rca?.remedy)].filter(Boolean).map(norm));
  if ([...before].some((b) => restates(input.remedy, b))) return no('rca_not_substantive', ['the remedy restates an approach already recorded for these findings or an earlier RCA\'s remedy: a changed approach is required (BRD 12.10)']);
  // the paths stay inside the approved scope: each is CONTAINED in a node's write or RED spec file (literally, as the carrier's ownership check and `succeed` read them); never a parent directory of one
  const roots = Object.values(S.nodes).flatMap((n) => [...(n.writes ?? []), ...(n.redSpecs ?? []).map((x) => (typeof x === 'string' ? x : x?.file)).filter(Boolean)]);
  const outside = paths.filter((p) => !under(p.replace(/\/$/, ''), roots));
  if (outside.length) return no('rca_out_of_scope', [`path(s) outside every node's approved writes: ${outside.join(', ')}`]);
  const record_ids = [...new Set(chosen.flatMap((k) => k.record_ids))].sort();
  const answered = chosen.flatMap((k) => k.record_ids.map((id) => `${k.key}@${id}`)).sort(); // (finding, failed record) pairs: what this RCA answers and nothing else
  const repeat = Boolean(open) || chosen.some((k) => k.occurrences > k.since_rca); // a failed remedy, or an RCA already answered this finding once
  const rca = { cause: input.cause, evidence: input.evidence, remedy: input.remedy, verification: input.verification, paths: paths.sort(), finding_keys: chosen.map((k) => k.key).sort() };
  const digest = digestOf(rca);
  if (open) { open.state = 'cancelled'; open.reason = 'superseded by a new RCA after the remedy failed'; } // only now: a refused replacement leaves the failed remedy as it was
  const id = `rca-${digest.slice(7, 15)}`;
  const brief = join(E.P.runDir, `${id}.brief.md`);
  writeFileSync(brief, [`# Root-cause remedy ${id}`, '', `Findings: ${rca.finding_keys.join(', ')}`, '', `## Cause`, rca.cause, '', `## Remedy (a changed approach: do NOT repeat the earlier repair)`, rca.remedy, '',
    `## Verification`, rca.verification, '', `## Evidence`, ...rca.evidence.map((e) => `- ${e}`), '', `## Earlier approaches (do not repeat)`, ...[...before].map((b) => `- ${b}`), '',
    `Change only: ${rca.paths.join(', ')}. Do not commit.`, ''].join('\n'));
  S.repairs.push({ id, kind: 'rca', writes: [...rca.paths], promptFile: brief, state: 'pending', old_candidate: candidate,
    rca: { ...rca, digest, record_ids, answered, ...(text(input.ref) ? { ref: input.ref } : {}) } });
  note(S, 'RCA_RECORDED', { repair: id, digest, finding_keys: rca.finding_keys, repeat });
  return { ok: true, code: 'rca_recorded', judgment_point: false, reasons: [], record: { id, digest, finding_keys: rca.finding_keys, record_ids, repeat } };
}

/**
 * The generation's view of the remedy: the done, unconsumed `rca` repair (when findings are due the generation needs it), or a refusal.
 * -> { repair } | { refusal: { code, reasons } } | null (no finding is due).
 */
export function remedyForGeneration(S) {
  const cand = rcaCandidates(S);
  const open = openRemedy(S);
  if (!cand.due.length && !open) return null;
  if (!open) return { refusal: { code: 'rca_required', reasons: [`finding ${cand.due.map((k) => `${k.key} (${k.since_rca} occurrences)`).join(', ')} failed review a third time: record the RCA (gate rca) and carry out its remedy before a generation (BRD 12.8-12.10)`] } };
  if (open.state === 'failed') return { refusal: { code: 'rca_remedy_failed', reasons: [`remedy ${open.id} failed: record a new RCA (gate rca) that supersedes it`] } };
  if (open.state !== 'done') return { refusal: { code: 'rca_remedy_pending', reasons: [`remedy ${open.id} is ${open.state}: drive carries it out before the generation`] } };
  const unanswered = cand.due.filter((k) => !(open.rca.finding_keys ?? []).includes(k.key));
  if (unanswered.length) return { refusal: { code: 'rca_required', reasons: [`remedy ${open.id} answers other findings; still due: ${unanswered.map((k) => k.key).join(', ')}`] } };
  return { repair: open };
}
