/**
 * The task classification the engine carries for EVERY run (BRD 4.1, 4.2, 4.4; ASTF-138/139), not only test-kinds runs.
 * It reuses the risk floor (risk-floor.mjs) and adds no scoring: two recorded dimensions, bound at init from the approved
 * plan's strict `risk-floor:` line and optional `classification: complexity=` line, and raised (never lowered) by
 * recomputing from the changed paths at the review and ship-ready gates.
 *
 * Fail closed: a plan with no valid recorded line has NO classification, and no classification means the full
 * treatment (a planning debate and two independent reviews), exactly as before this module. Only an explicit
 * STANDARD severity with explicit low complexity is relaxed to one independent review without a planning debate.
 */
import * as rf from './risk-floor.mjs';
import { note } from './engine-dag.mjs';

const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const RISK_LINE = /^(?:risk_floor:[ \t]*)?risk-floor:/;
const STRICT = Object.freeze({ complexity: 'high', severity: 'ELEVATED' });

/** The classification of the approved plan, or null (nothing valid recorded: the full treatment applies). */
export function bindClassification(narrativeHead, start) {
  let rec, complexity;
  try { rec = rf.parseRecordedLine(narrativeHead); complexity = rf.parseRecordedComplexity(narrativeHead); } catch { return null; }
  const line = narrativeHead.split(/\r?\n/).map((l) => l.trimStart()).find((l) => RISK_LINE.test(l));
  return { complexity: complexity ?? 'medium', severity: rec.final, base: rec.base, line, debate_attested: nonEmpty(start?.debate_attestation_sha256) };
}

/** What a classification obliges (BRD 4.4): one independent review and no routine planning debate only for explicit low + STANDARD. */
export function obligations(cls) {
  const light = Boolean(cls) && cls.severity === 'STANDARD' && cls.complexity === 'low';
  return { light, reviewers: light ? 1 : 2, debate: !light };
}

/** The run's classification as stored (a run created before this module has none and gets the full treatment). */
export const classOf = (S) => S.classification ?? null;

/**
 * Recompute from the changed paths and raise what the facts require: automatic, raise-only, no approval. A recomputation
 * that fails (an unreachable base, an unreadable repository) decides this call with the strictest classification and is
 * never stored, so a transient failure cannot permanently reclassify a run.
 */
export async function reclassify(E, point) {
  const S = E.S, cls = classOf(S);
  if (!cls) return { cls: null };
  const r = rf.reassess({ repo: E.ctx.repoRoot, base: cls.base, head: 'WORKTREE', recordedLine: `${cls.line}\nclassification: complexity=${cls.complexity}`,
    claimed: cls.severity, ai: cls.severity, complexity: cls.complexity });
  if (!r.ok) return { cls: { ...cls, ...STRICT }, failed: r.errors };
  const next = r.classification;
  if (next.complexity !== cls.complexity || next.severity !== cls.severity) {
    S.classification = { ...cls, ...next };
    note(S, 'CLASSIFICATION_RAISED', { point, from: { complexity: cls.complexity, severity: cls.severity }, to: next });
    await E.commit();
  }
  return { cls: S.classification };
}
