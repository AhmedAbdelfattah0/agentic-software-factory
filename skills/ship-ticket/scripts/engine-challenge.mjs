/**
 * ASTF-140 (BRD 4.1, 5.7, 7.1): the planning challenge a run comes to OWE after START (the changed paths raised its classification).
 * It is an engineering assurance obligation, not a new approval: START and the approved plan are never edited. The record is
 * canonical engine state (S.challenges), bound to the approved objective (the run's plan_digest), a trusted actor class and the
 * candidate it was recorded at; the counterpart's answer is verified by the planning debate's own response verifier
 * (brief.mjs parseResponse). Only an AGREE that settles every earlier blocker or major satisfies the obligation; standing
 * findings are corrected through a recorded technical deviation and challenged again.
 */
import { createHash } from 'node:crypto';
import { parseResponse } from './brief.mjs';
import { builtBy } from './gate.mjs';
import { actorClass } from './engine-authority.mjs';
import { recompute, obligations } from './engine-classification.mjs';
import { note, normDigest } from './engine-dag.mjs';

const no = (code, reason, judgment = false) => ({ ok: false, code, judgment_point: judgment, reasons: [reason] });

/** Whether the recorded challenge satisfies the debate obligation. */
export const challengeStands = (S) => S.challenges?.at(-1)?.verdict === 'AGREE';
/** Whether a post-START challenge is owed now. A failed recomputation is transient and launches nothing (the ship gate stays strict). */
export function challengeOwed(E) {
  const S = E.S;
  if (S.classification?.debate_attested === true || challengeStands(S)) return false;
  if (S.challenges?.length) return true; // an opened challenge is owed until it converges, whatever a correction does to the changed paths
  const r = recompute(E);
  return !r.failed && Boolean(r.cls) && obligations(r.cls, S).debate;
}
/** The state of the corrective work `d` recorded after round `last`, else null. Judged by what happened, never by the deviation's id. */
export const correctionState = (S, d, last) => (d.work && d.seq > last.seq ? (S.repairs ?? []).find((r) => r.id === d.work)?.state ?? null : null);
export const challengeRequestId = (round) => `post-start-${round}`;

// The worker, challenger and settlement check must agree on what remains open.
// A terse maintained reply can omit the original note or leave other findings unmentioned.
export function openChallengeFindings(rounds) {
  const open = new Map(), notes = new Map();
  for (const c of rounds) for (const f of c.findings) {
    if (f.status === 'conceded' || f.status === 'confirmed') {
      open.delete(f.id);
      notes.delete(f.id);
      continue;
    }
    // A new minor is advisory until maintained. Keep its context without making it a blocker.
    if (f.note?.trim()) notes.set(f.id, f.note);
    if ((f.status === 'new' && f.severity !== 'minor') || f.status === 'maintained') {
      open.set(f.id, { ...open.get(f.id), ...f, note: notes.get(f.id) });
    }
  }
  return open;
}

/** The next round's answer, verified: the debate's own response verifier, bound to this run's objective and round; an AGREE settles every earlier blocker or major. */
export function readAnswer(S, response) {
  const round = (S.challenges?.length ?? 0) + 1;
  const parsed = parseResponse(response, { request_id: challengeRequestId(round), plan_version: `v${round}`, plan_digest: S.plan_digest });
  if (!parsed.ok || parsed.obj.verdict !== 'AGREE') return parsed;
  const open = openChallengeFindings(S.challenges ?? []);
  const unsettled = [...open.keys()].filter((id) => !parsed.obj.findings.some((f) => f.id === id && (f.status === 'conceded' || f.status === 'confirmed'))); // never relabelled away
  return unsettled.length ? { ok: false, code: 'debate_open_finding', why: `AGREE leaves earlier finding(s) ${unsettled.join(', ')} neither conceded nor confirmed` } : parsed;
}

/** Record one round. input: { objective, authorized_by, challenger: "provider:model", response: <canonical counterpart-response-v1 text> } */
export function recordChallenge(E, input, { binding, candidate }) {
  const S = E.S;
  if (binding.length) return { ok: false, code: binding[0].code, judgment_point: true, reasons: binding.map((j) => j.reason) };
  const actor = actorClass(input?.authorized_by);
  if (!actor) return no('actor_untrusted', 'authorized_by must be "factory" or "owner", optionally ":<detail>"');
  if (normDigest(input.objective) !== S.plan_digest) return no('objective_mismatch', `the challenge must be of the approved objective ${S.plan_digest}`, true);
  const response_sha256 = 'sha256:' + createHash('sha256').update(String(input.response)).digest('hex');
  if (S.challenges?.some((c) => c.response_sha256 === response_sha256)) return { ok: true, code: 'challenge_exists', judgment_point: false, reasons: [] };
  if (!challengeOwed(E)) return no('challenge_not_owed', 'no post-START planning challenge is owed by this run now');
  if (typeof input.challenger !== 'string' || !/^[^:\s]+:\S+$/.test(input.challenger)) return no('challenge_invalid', 'challenger must be provider:model');
  if (builtBy((S.builders ?? []).map((b) => b.identity), input.challenger)) return no('challenge_not_independent', `${input.challenger} built this run`);
  const round = (S.challenges?.length ?? 0) + 1;
  const last = S.challenges?.at(-1);
  // a round after requested changes judges their correction: it must be recorded, and no repair (a replacement included) may still be open
  if (last && !(S.deviations ?? []).some((d) => correctionState(S, d, last) === 'done')) return no('challenge_correction_open', `round ${last.round} requested changes and no corrective work (a deviation with a brief) recorded after it is done`);
  const unfinished = last && (S.repairs ?? []).find((r) => r.kind === 'deviation' && ['pending', 'running', 'failed'].includes(r.state)); // a replacement is deviation work too; failed unit or RCA repairs are recovered elsewhere
  if (unfinished) return no('challenge_correction_open', `repair ${unfinished.id} is ${unfinished.state}: the next round follows it`);
  const read = readAnswer(S, input.response);
  if (!read.ok) return no(read.code, read.why);
  const { verdict, findings } = read.obj;
  const raised = recompute(E);
  const was = S.classification;
  if (!raised.failed && raised.cls && was && (raised.cls.complexity !== was.complexity || raised.cls.severity !== was.severity)) note(S, 'CLASSIFICATION_RAISED', { point: 'challenge', from: { complexity: was.complexity, severity: was.severity }, to: { complexity: raised.cls.complexity, severity: raised.cls.severity }, signals: raised.signals });
  if (!raised.failed && raised.cls) S.classification = raised.cls; // the raise that owes this challenge is persisted (raise-only), never only recomputed
  note(S, 'PLANNING_CHALLENGE_RECORDED', { round, challenger: input.challenger, verdict, actor, candidate_id: candidate });
  (S.challenges ??= []).push({ round, seq: S.seq, objective: S.plan_digest, authorized_by: input.authorized_by, challenger: input.challenger, verdict, findings, response_sha256, candidate_id: candidate,
    ...(typeof input.source === 'string' ? { source: input.source.slice(0, 300) } : {}) }); // audit: the supervisor's op and the sha256 of its raw output
  return { ok: true, code: 'challenge_recorded', judgment_point: false, reasons: [], verdict };
}
