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
import { riskLabels } from './gate.mjs';
import { securityEvents } from './engine-authority.mjs';

const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const RISK_LINE = /^(?:risk_floor:[ \t]*)?risk-floor:/;
const STRICT = Object.freeze({ complexity: 'high', severity: 'ELEVATED' });

/** The classification of the approved plan, or null (nothing valid recorded: the full treatment applies). */
export function bindClassification(narrativeHead, debateAttested) {
  let rec, complexity;
  try { rec = rf.parseRecordedLine(narrativeHead); complexity = rf.parseRecordedComplexity(narrativeHead); } catch { return null; }
  const line = narrativeHead.split(/\r?\n/).map((l) => l.trimStart()).find((l) => RISK_LINE.test(l));
  return { complexity: complexity ?? 'medium', severity: rf.profileElevated(narrativeHead) ? 'ELEVATED' : rf.recordedSeverity(rec), base: rec.base, line, debate_attested: debateAttested === true };
}

/**
 * What a classification obliges (BRD 4.4, 12.2): one independent review and no routine planning debate only for explicit
 * low + STANDARD, and only when the run carries no sensitivity fact the engine already holds: a risk label (config, recorded or
 * node), a high-complexity node, or an effective security pair (the bound controlCoverage plus trusted addenda; an evidenced EMPTY selection is not sensitive and
 * every security obligation of policy 2 still applies to a light task). Any of those owes the full treatment, so a plan that records
 * "low" cannot lighten work the engine itself routes as sensitive.
 */
export function obligations(cls, S = null) {
  const nodes = S && S.nodes && typeof S.nodes === 'object' ? Object.values(S.nodes) : [];
  const sensitive = S ? riskLabels(S).length > 0 || nodes.some((n) => n?.complexity === 'high') || securityEvents(S).pairs.length > 0 : false;
  const light = Boolean(cls) && cls.severity === 'STANDARD' && cls.complexity === 'low' && !sensitive;
  return { light, reviewers: light ? 1 : 2, debate: !light };
}

/** The run's classification as stored (a run created before this module has none and gets the full treatment). */
export const classOf = (S) => S.classification ?? null;

/**
 * Recompute from the changed paths (read-only). A failed recomputation (an unreachable base, an unreadable repository) is
 * the strictest classification for this call and is never stored. Directory breadth is only reported (`signals`).
 */
export function recompute(E) {
  const cls = classOf(E.S);
  if (!cls) return { cls: null, signals: [] };
  const r = rf.reassess({ repo: E.ctx.repoRoot, base: cls.base, head: 'WORKTREE', recordedLine: `${cls.line}\nclassification: complexity=${cls.complexity}`,
    claimed: cls.severity, ai: cls.severity, complexity: cls.complexity });
  if (!r.ok) return { cls: { ...cls, ...STRICT }, failed: r.errors, signals: [] };
  return { cls: { ...cls, ...r.classification }, signals: r.complexity_signals ?? [] };
}

/** Raise what the facts require and persist it: automatic, raise-only, no approval. */
export async function reclassify(E, point) {
  const S = E.S, cls = classOf(S);
  const r = recompute(E);
  if (!cls || r.failed) return r;
  if (r.cls.complexity !== cls.complexity || r.cls.severity !== cls.severity) {
    S.classification = r.cls;
    note(S, 'CLASSIFICATION_RAISED', { point, from: { complexity: cls.complexity, severity: cls.severity }, to: { complexity: r.cls.complexity, severity: r.cls.severity }, signals: r.signals });
    await E.commit();
  }
  return { ...r, cls: S.classification };
}
