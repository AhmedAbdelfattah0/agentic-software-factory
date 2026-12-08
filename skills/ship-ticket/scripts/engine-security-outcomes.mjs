/**
 * ASTF-164 (BRD 14.8, 14.9, 19.7): each security subject of a policy-2 run has exactly one of five outcomes, derived from what the
 * engine itself ran and recorded for one candidate, never from a claim:
 *   PASSED              this candidate's proof (or its examination) shows it
 *   FAILED              this candidate's proof ran it and it did not pass
 *   FIXED_AND_VERIFIED  an earlier recorded failure of the same subject, and this candidate's passing evidence
 *   NOT_APPLICABLE      with its justification (the cited fact, or the declared reason a reviewer judged)
 *   NOT_VERIFIED        mandatory evidence that is missing: skipped, absent, or no longer binding
 * FAILED and NOT_VERIFIED never ship: the proof and ship-ready refusals hold them, and the supervisor's corrections resolve them.
 */
import { checkResults } from './engine-security-decl.mjs';

const CHECK = { failed: 'FAILED', skipped: 'NOT_VERIFIED', missing: 'NOT_VERIFIED' };

/** `pairs`: ship-ready's per-pair proof ({ boundary, control, proven }); `dropped`: the approved pairs a cited fact removed. */
export function securityOutcomes(S, { candidate, pairs = [], dropped = [], specs = [] }) {
  const proof = S.local_proof?.candidate_id === candidate ? S.local_proof : null;
  // a check spec's row carries its status ('check sast (failed)'); a diagnosed re-run, or the same candidate, fixed nothing
  const failedOn = (name) => (S.proof_failures ?? []).find(r => r.candidate_id !== candidate && !r.rerun
    && r.failed.some(f => f.class === 'verification' && f.name.replace(/ \([^()]*\)$/, '') === name));
  const passed = (name, evidence) => {
    const was = name === null ? null : failedOn(name);
    return was ? { outcome: 'FIXED_AND_VERIFIED', evidence, failed_on: { candidate_id: was.candidate_id, failure: was.id } } : { outcome: 'PASSED', evidence };
  };
  const row = (subject, r) => ({ subject, candidate_id: candidate, ...r });
  const ran = (spec) => (proof?.spec_results ?? []).find(r => r.file === spec.file && r.name === spec.name)?.status;

  const controls = pairs.map(p => {
    const name = `control ${p.boundary}:${p.control}`;
    const own = specs.find(x => x.boundary === p.boundary && x.control === p.control)?.specs ?? [];
    const at = own.map(s => `${s.file} "${s.name}"`).join(', ');
    return row(name, p.proven ? passed(name, at) : { outcome: own.some(s => ran(s) === 'fail') ? 'FAILED' : 'NOT_VERIFIED', evidence: at });
  });
  const checks = checkResults(S, proof).map(c => {
    const name = `check ${c.category}`;
    if (c.status === 'not_applicable') return row(name, { outcome: 'NOT_APPLICABLE', justification: c.source.notApplicable });
    const by = c.source?.command !== undefined ? c.source.command : (c.source?.specs ?? []).map(s => `${s.file} "${s.name}"`).join(', ');
    if (c.status !== 'verified') return row(name, { outcome: CHECK[c.status], evidence: by || 'no accepted verification' });
    return row(name, passed(failedOn(name) ? name : c.source.command ?? name, by));
  });
  const na = dropped.map(n => ((S.security?.disputed_na ?? []).includes(n.pair_id)
    ? row(`control ${n.pair_id}`, { outcome: 'NOT_VERIFIED', evidence: 'a review disputes that it does not apply' })
    : row(`control ${n.pair_id}`, { outcome: 'NOT_APPLICABLE', justification: n.facts.map(f => `${f}=false (${n.evidence[f]})`).join('; ') })));

  // ASTF-166: the post-BUILD examination; a defect it found is Fixed and Verified only once the accepted review of this candidate follows it
  const chain = S.review_chain ?? [], last = chain.at(-1);
  const accepted = last?.outcome === 'PASS' && last.candidate_id === candidate;
  const exam = chain.filter(r => r.kind === 'original').at(-1);
  const defects = chain.filter(r => r.kind === 'original').flatMap(r => (r.adversarial_rows ?? []).filter(x => x.outcome === 'FAIL'));
  const found = defects.map(x => x.subject);
  const examined = (exam?.adversarial_rows ?? []).map(r => {
    const name = `examination ${r.subject}`;
    if (r.outcome === 'NOT_APPLICABLE') return row(name, { outcome: 'NOT_APPLICABLE', justification: r.evidence });
    if (!accepted) return row(name, { outcome: r.outcome === 'FAIL' ? 'FAILED' : 'NOT_VERIFIED', evidence: r.evidence });
    if (!found.includes(r.subject)) return row(name, { outcome: 'PASSED', evidence: r.evidence });
    const ran = S.adversarial_verified?.candidate_id === candidate ? S.adversarial_verified.probes ?? [] : [];
    const first = defects.findLast(x => x.subject === r.subject);
    const withdrawn = chain.some(x => (x.adversarial_rows ?? []).some(w => (w.withdraws ?? []).includes(first?.probe?.file)));
    const probe = first?.probe && !withdrawn && ran.includes(first.probe.file) ? `probe ${first.probe.file} "${first.probe.name}" passes; `
      : `reviewer judgment on finding ${first?.finding ?? 'of the examination'}; `;
    return row(name, { outcome: 'FIXED_AND_VERIFIED', evidence: `${probe}${last.kind} review ${last.review_execution} of this candidate` });
  });
  return [...controls, ...checks, ...na, ...examined];
}

/** The one-line summary of recorded outcomes: counts, and every subject that is not simply PASSED. */
export function outcomeLines(rows) {
  const LABEL = { PASSED: 'Passed', FAILED: 'Failed', FIXED_AND_VERIFIED: 'Fixed and Verified', NOT_APPLICABLE: 'Not Applicable', NOT_VERIFIED: 'Not Verified' };
  return Object.entries(LABEL).map(([k, label]) => {
    const of = rows.filter(r => r.outcome === k);
    if (!of.length) return null;
    return k === 'PASSED' ? `${label}: ${of.length}.` : `${label}: ${of.map(r => `${r.subject}${r.justification ? ` (${r.justification})` : ''}`).join(', ')}.`;
  }).filter(Boolean);
}
