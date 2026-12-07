/**
 * ASTF-134 (BRD 5.5, 7.2, 7.4, 14.6, 14.8-14.10; Product Owner decision, option (a)): security declarations of a supervised or
 * orchestrated classed policy-2 run. Node built-ins only. Contract: run-engine-security-supervised.test.mjs.
 *
 * - A builder's done attempt may carry a `security` declaration in its ship-ticket-report (worker-report.mjs validates it): new
 *   surfaces, classifications of detected signals, and the control specs it wrote. It is recorded once per attempt in
 *   S.security.declarations (add-only) and fed into gate reassess (declaredInputs). It only ADDS: a declared surface that
 *   redefines an approved or earlier boundary is ignored, reassess itself never lets a classification close a surface signal off
 *   every approved surface, a classification the review rejected never closes anything again, and the independent reviewer judges
 *   every declared surface and every declared classification reassess used (security_rows), plus the implementation itself for
 *   omitted boundaries (the `omissions` row).
 * - What reassess still owes is recorded (S.security.pending) so the supervisor can route it through the existing deviation
 *   channel (securityRequest): an unclassified signal -> corrective work that lists the signals; ADD_CONTROLS -> spec-writing work,
 *   then a deviation carrying `controls` (an addendum applied by the same add-only securityEvents loop) and the implementation
 *   brief. The same request after a reassess that saw its work is no progress: the ticket is Blocked with evidence.
 */
import { createHash } from 'node:crypto';
import { finalMessage, parseWorkerReport } from './worker-report.mjs';
import { note, isObj, under, securityOn } from './engine-dag.mjs';
import { classedAuthority } from './engine-authority.mjs';

const h = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const OUTCOMES = ['PASS', 'FAIL'];
/** Whether run `S` takes declarations (a classed policy-2 run). */
export const declarationsOn = (S) => classedAuthority(S) && securityOn(S);
const decls = (S) => S?.security?.declarations ?? [];

/** Record the declaration of a DONE attempt `a` of `item` (once per attempt); a report without one records nothing. */
export function recordDeclaration(S, a, item, out) {
  if (!declarationsOn(S) || typeof out !== 'string') return;
  const r = parseWorkerReport(finalMessage(a.provider, out).text);
  if (r.status !== 'structured' || !isObj(r.report.security)) return;
  const id = `decl-${a.attempt_id}`;
  if (decls(S).some(d => d.id === id)) return;
  const sec = r.report.security;
  const dev = (S.deviations ?? []).find(d => d.work === item.id);
  const node = a.kind === 'node' ? a.node : dev?.node ?? null;
  S.security ??= {};
  (S.security.declarations ??= []).push({ id, source: item.id, kind: a.kind, node, writes: [...(item.writes ?? [])], seq: S.seq ?? 0,
    surfaces: sec.surfaces ?? [], classifications: sec.classifications ?? [], controls: sec.controls ?? [] });
  note(S, 'SECURITY_DECLARED', { id, source: item.id });
}

/** A classification's identity (a rejection names exactly what was judged, never the signal forever). */
const clsKey = (c) => JSON.stringify({ signal_id: c.signal_id, reason: c.reason ?? null, facts: c.facts ?? {}, evidence: c.evidence ?? {} });

/**
 * The declared reassess inputs: surfaces not redefining an approved or earlier boundary (an identical one is that surface), and
 * classifications of signals the input does not classify, never one the review rejected. -> { surfaces, classifications }
 */
export function declaredInputs(S, { approved = [], input = {} } = {}) {
  const bound = new Map([...approved, ...(input.surfaces ?? [])].map(s => [s.boundary_id, JSON.stringify(s)]));
  const surfaces = [];
  for (const s of decls(S).flatMap(d => d.surfaces)) {
    const k = JSON.stringify({ boundary_id: s.boundary_id, kind: s.kind, path: s.path, principals: s.principals });
    if (bound.has(s.boundary_id)) continue; // an approved or earlier boundary is never redefined (an identical one is already there)
    bound.set(s.boundary_id, k);
    surfaces.push(JSON.parse(k));
  }
  const rejected = new Set(S?.security?.rejected ?? []);
  const taken = new Set((input.classifications ?? []).map(c => c.signal_id));
  const classifications = [];
  for (const c of decls(S).flatMap(d => d.classifications)) {
    if (taken.has(c.signal_id) || rejected.has(clsKey(c))) continue;
    taken.add(c.signal_id);
    classifications.push(c);
  }
  return { surfaces, classifications };
}

/** gate reassess: what is still owed (pending) or nothing (cleared). */
export function recordPending(S, candidate, owed) {
  S.security ??= {};
  if (!owed) { delete S.security.pending; return; }
  S.security.pending = { ...owed, candidate_id: candidate, seq: S.seq ?? 0 };
}

// ---- the review: security_rows ----------------------------------------------------------------------------------------

/** The subjects an original review must judge on this run (null when the rows do not apply). */
export function securitySubjects(S) {
  if (!declarationsOn(S)) return null;
  const r = S.security?.reassessed;
  if (!decls(S).length && !(r?.signals ?? []).length) return null;
  const surf = r?.declared?.surfaces ?? [], cls = r?.declared?.classifications ?? [];
  return [...surf.map(id => `surface:${id}`), ...cls.map(id => `classification:${id}`), 'omissions'];
}

const exactRel = (p) => typeof p === 'string' && p.length > 0 && p.length <= 512 && !p.startsWith('/') && !/^[A-Za-z]:/.test(p)
  && !/[\\*?[\]{}\u0000-\u001f\u007f]/.test(p) && !p.split('/').some(x => x === '..' || x === '.' || !x);
const no = (code, reasons) => ({ ok: false, code, judgment_point: false, reasons });
const SHAPE = '[{ subject, outcome: "PASS" | "FAIL", evidence, paths? }]';

/** An original review's security_rows, shape and coverage (null when acceptable or not applicable). */
export function securityRowsRefusal(S, input, rows) {
  const want = input?.kind === 'original' ? securitySubjects(S) : null;
  if (!want) return null;
  if (!Array.isArray(rows) || rows.some(r => !isObj(r) || !nonEmpty(r.subject) || !OUTCOMES.includes(r.outcome) || !nonEmpty(r.evidence)
    || (r.paths !== undefined && !(Array.isArray(r.paths) && r.paths.every(exactRel)))))
    return no('security_rows_missing', [`the original review must carry security_rows ${SHAPE}: the reviewer's own judgment of each declared surface and classification and of the implementation for omitted boundaries (${want.join(', ')})`]);
  const got = rows.map(r => r.subject);
  const missing = want.filter(s => !got.includes(s)), unknown = got.filter(s => !want.includes(s)), dup = got.filter((s, i) => got.indexOf(s) !== i);
  if (missing.length || unknown.length || dup.length) return no('security_rows_missing', [`security_rows must name each subject exactly once: missing ${missing.join(', ') || 'none'}, unknown ${unknown.join(', ') || 'none'}, repeated ${dup.join(', ') || 'none'}`]);
  const omitted = rows.find(r => r.subject === 'omissions' && r.outcome === 'FAIL' && !(r.paths ?? []).length);
  if (omitted) return no('security_rows_missing', ['a FAIL omissions row names the undeclared boundary paths (paths)']);
  const failed = rows.filter(r => r.outcome === 'FAIL');
  const fixes = (input.reconciliation?.dispositions ?? []).filter(d => d?.disposition === 'fix');
  if (failed.length && !(input.primary?.outcome === 'FAIL' && fixes.length))
    return no('security_rows_unbacked', [`security row(s) ${failed.map(r => r.subject).join(', ')} FAIL: the primary must FAIL with a finding to fix, so the control is added, implemented and proven before delivery`]);
  return null;
}

/** After the review is accepted: record the rows, the rejected classifications and the omissions (add-only). */
export function applySecurityRows(S, input, rows, record) {
  if (input?.kind !== 'original' || !securitySubjects(S) || !Array.isArray(rows)) return;
  record.security_rows = rows.map(r => ({ subject: r.subject, outcome: r.outcome, evidence: r.evidence, ...(r.paths ? { paths: [...r.paths] } : {}) }));
  S.security ??= {};
  for (const r of rows.filter(x => x.outcome === 'FAIL')) {
    if (r.subject.startsWith('classification:')) {
      const sid = r.subject.slice('classification:'.length);
      const used = declaredInputs(S).classifications.find(c => c.signal_id === sid);
      if (used) S.security.rejected = [...new Set([...(S.security.rejected ?? []), clsKey(used)])];
    } else if (r.subject === 'omissions') (S.security.omissions ??= []).push({ review_execution: input.review_execution, paths: [...r.paths], seq: S.seq ?? 0 });
    // a FAILed declared surface stays declared: a surface only adds controls, so judging it wrong never removes one
  }
}

/** Omissions no later declared surface covers (ship-ready refuses while any is open). */
export function openOmissions(S) {
  return (S?.security?.omissions ?? []).filter(o => !o.paths.every(p => decls(S).some(d => d.seq > o.seq && d.surfaces.some(s => s.path === p))));
}

// ---- the supervisor's read: what to record next ------------------------------------------------------------------------

const ownerOf = (S, path) => Object.entries(S.nodes ?? {}).find(([, n]) => under(path, n.writes ?? []))?.[0] ?? null;
const workDone = (S, d) => !d.work || ['done', 'replaced'].includes((S.repairs ?? []).find(r => r.id === d.work)?.state);

/**
 * The next security deviation a supervisor records for this run, or null: { id, node, brief_text, controls?, reason } or
 * { blocked: reason } when the same request already ran and a later reassessment still asks for it (no progress).
 */
export function securityRequest(S) {
  if (!declarationsOn(S)) return null;
  const p = S.security?.pending;
  if (!p) return null;
  if ((S.repairs ?? []).some(r => ['pending', 'running'].includes(r.state))) return null; // owed work first (drive)
  const devOf = (id) => (S.deviations ?? []).find(d => d.id === id);
  const ask = (id, req) => {
    const d = devOf(id);
    if (!d) return { id, ...req };
    if (!workDone(S, d) || p.seq <= d.seq) return null; // its work, then a fresh reassessment, come first
    return { blocked: `${id} was recorded and its work done, yet the reassessment of ${p.candidate_id} still owes ${p.kind === 'unclassified' ? `classification of ${p.signals.join(', ')}` : `controls ${p.delta_pairs.join(', ')}`}`, deviation: id };
  };
  if (p.kind === 'unclassified') {
    const paths = [...new Set(p.paths)];
    const node = ownerOf(S, paths[0]) ?? Object.keys(S.nodes)[0];
    return ask(`sec-classify-${node}-${h(p.signals)}`, { node, reason: `reassess raised signals no one classified (${p.signals.join(', ')}): the builder classifies them or declares the boundary they introduce`,
      brief_text: [`NODE=sec-classify-${node}`, '# ship-ticket security classification',
        `gate reassess raised these security signals that no surface or classification covers: ${JSON.stringify(p.signals)}.`,
        'Examine each path. For a new or changed trust boundary, declare it as a surface (boundary_id, kind, path, principals). A signal that is not a boundary gets a classification with its reason and cited facts. Declare them in your ship-ticket-report under "security": { "surfaces": [...], "classifications": [...] }. Never declare away a real boundary: an independent reviewer judges every declaration against the code.', ''].join('\n') });
  }
  if (p.kind === 'add_controls') {
    const delta = [...p.delta_pairs].sort();
    const boundaries = [...new Set(delta.map(x => x.slice(0, x.lastIndexOf(':'))))];
    const tag = boundaries[0];
    // the specs: a declaration (of any later attempt) naming a spec for every delta pair
    const specOf = new Map();
    for (const d of decls(S)) for (const c of d.controls) if (!specOf.has(`${c.boundary}:${c.control}`)) specOf.set(`${c.boundary}:${c.control}`, { node: d.node, specs: c.specs });
    if (!delta.every(k => specOf.has(k) && specOf.get(k).node)) {
      const node = S.config?.controlCoverage?.[0]?.node ?? Object.keys(S.nodes)[0];
      return ask(`sec-spec-${tag}-${h(delta)}`, { node, reason: `ADD_CONTROLS: write the failing specs of the new pairs ${delta.join(', ')} first (RED before the implementation)`,
        brief_text: [`NODE=sec-spec-${tag}`, '# ship-ticket security specs',
          `The reassessment added these mandatory control pairs: ${JSON.stringify(delta)}. Write one failing test per pair, named exactly the pair id, in a spec file under your write set. Do NOT implement the controls.`,
          'Declare them in your ship-ticket-report under "security": { "controls": [{ "boundary", "control", "specs": [{ "file", "name" }] }] }.', ''].join('\n') });
    }
    const surfaces = new Map(decls(S).flatMap(d => d.surfaces).map(s => [s.boundary_id, s.path]));
    const node = ownerOf(S, surfaces.get(tag) ?? '') ?? Object.keys(S.nodes).at(-1);
    return ask(`sec-add-${tag}-${h(delta)}`, { node, controls: delta.map(k => ({ boundary: k.slice(0, k.lastIndexOf(':')), control: k.slice(k.lastIndexOf(':') + 1), node: specOf.get(k).node, specs: specOf.get(k).specs })),
      reason: `ADD_CONTROLS: the new pairs ${delta.join(', ')} are added (add-only) and implemented`,
      brief_text: [`NODE=sec-implement-${tag}`, '# ship-ticket security controls',
        `Implement the controls of these pairs so their specs pass: ${JSON.stringify(delta.map(k => ({ pair: k, specs: specOf.get(k).specs })))}. Never edit, skip or weaken a spec.`, ''].join('\n') });
  }
  return null;
}
