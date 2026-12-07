/**
 * ASTF-134 (BRD 5.5, 7.2, 7.4, 14.6, 14.8-14.10; Product Owner decision, option (a)): security declarations of a supervised or
 * orchestrated classed policy-2 run. Node built-ins only. Contract: run-engine-security-supervised.test.mjs.
 *
 * - A builder's done attempt may carry a `security` declaration in its ship-ticket-report (worker-report.mjs validates it): new
 *   surfaces, classifications of detected signals, and the control specs it wrote. It is recorded once per attempt in
 *   S.security.declarations (add-only) and fed into gate reassess (declaredInputs). It only ADDS: a declared surface that
 *   redefines an approved or earlier boundary is ignored, reassess itself never lets a classification close a surface signal off
 *   every approved surface, a signal whose classification the review rejected is never closed by a declaration again (however it
 *   is reworded), a classification declared by work only a confirmation would see closes nothing (the signal is routed to work an
 *   original review judges), and the independent reviewer judges every declared surface and every declared classification
 *   reassess used (security_rows), plus the implementation itself for omitted boundaries (the `omissions` row) on every original
 *   review, and the repair's changes on every confirmation.
 * - What reassess still owes is recorded (S.security.pending; the recorded reassessment is dropped with it, so nothing reads a
 *   clean reassessment while work is owed) so the supervisor can route it through the existing deviation channel
 *   (securityRequest): an unclassified signal -> corrective work that lists the signals; ADD_CONTROLS -> spec-writing work, then a
 *   deviation carrying `controls` (an addendum applied by the same add-only securityEvents loop, bound to the candidate the
 *   reassessment owed it on) and the implementation brief, one owner's boundaries per round; an omission no reassessment closed ->
 *   corrective work that declares the boundary. Finished work makes both stale. The same request after a reassessment that saw its
 *   work is no progress: the ticket is Blocked with evidence.
 */
import { createHash } from 'node:crypto';
import { finalMessage, parseWorkerReport } from './worker-report.mjs';
import { note, isObj, under, securityOn } from './engine-dag.mjs';
import { classedAuthority, securityEvents } from './engine-authority.mjs';

const h = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const OUTCOMES = ['PASS', 'FAIL'];
/** Whether run `S` takes declarations (a classed policy-2 run). */
export const declarationsOn = (S) => classedAuthority(S) && securityOn(S);
const decls = (S) => S?.security?.declarations ?? [];

/**
 * A DONE attempt `a` of `item`: the tree changed, so what reassess owed and the recorded reassessment are stale; its declaration
 * (if any) is recorded once. A classification it declares closes a signal only when an original review will judge it: the work
 * ran before any original, is a node, a deviation's work or an RCA remedy (which opens a fresh original); a review repair's is
 * seen only by its confirmation, so its classifications are kept but never fed to reassess.
 */
export function recordDeclaration(S, a, item, out) {
  if (!declarationsOn(S)) return;
  if (S.security) { delete S.security.pending; delete S.security.reassessed; }
  if (typeof out !== 'string') return;
  const r = parseWorkerReport(finalMessage(a.provider, out).text);
  if (r.status !== 'structured' || !isObj(r.report.security)) return;
  const id = `decl-${a.attempt_id}`;
  if (decls(S).some(d => d.id === id)) return;
  const sec = r.report.security;
  const dev = (S.deviations ?? []).find(d => d.work === item.id);
  const node = a.kind === 'node' ? a.node : dev?.node ?? null;
  const judged = a.kind === 'node' || Boolean(dev) || item.kind === 'rca' || !(S.review_chain ?? []).some(x => x.kind === 'original');
  S.security ??= {};
  (S.security.declarations ??= []).push({ id, source: item.id, kind: a.kind, node, writes: [...(item.writes ?? [])], seq: S.seq ?? 0,
    surfaces: sec.surfaces ?? [], classifications: sec.classifications ?? [], controls: sec.controls ?? [], ...(judged ? {} : { confirmation_only: true }) });
  note(S, 'SECURITY_DECLARED', { id, source: item.id });
}

/**
 * The declared reassess inputs: surfaces not redefining an approved or earlier boundary (an identical one is that surface), and
 * classifications of signals the input does not classify, never of a signal the review rejected and never one only a
 * confirmation would see. `dropped` (keys from droppedKey) are left out. -> { surfaces, classifications }
 */
export function declaredInputs(S, { approved = [], input = {}, dropped = new Set() } = {}) {
  const bound = new Map([...approved, ...(input.surfaces ?? [])].map(s => [s.boundary_id, JSON.stringify(s)]));
  const surfaces = [];
  for (const s of decls(S).flatMap(d => d.surfaces)) {
    const k = JSON.stringify({ boundary_id: s.boundary_id, kind: s.kind, path: s.path, principals: s.principals });
    if (bound.has(s.boundary_id) || dropped.has(droppedKey('surface', s))) continue; // an approved or earlier boundary is never redefined
    bound.set(s.boundary_id, k);
    surfaces.push(JSON.parse(k));
  }
  const rejected = new Set(S?.security?.rejected ?? []);
  const taken = new Set((input.classifications ?? []).map(c => c.signal_id));
  const classifications = [];
  for (const c of decls(S).filter(d => !d.confirmation_only).flatMap(d => d.classifications)) {
    if (taken.has(c.signal_id) || rejected.has(c.signal_id) || dropped.has(droppedKey('classification', c))) continue;
    taken.add(c.signal_id);
    classifications.push(c);
  }
  return { surfaces, classifications };
}
/** The identity of a declared item reassess could not read (S.security.dropped). */
export const droppedKey = (type, x) => `${type}:${type === 'surface' ? x.boundary_id : x.signal_id}:${h(x)}`;

/** gate reassess: what is still owed (pending; the recorded reassessment is dropped with it) or nothing (cleared). */
export function recordPending(S, candidate, owed) {
  S.security ??= {};
  if (!owed) { delete S.security.pending; return; }
  delete S.security.reassessed;
  S.security.pending = { ...owed, candidate_id: candidate, seq: S.seq ?? 0 };
}

// ---- the review: security_rows ----------------------------------------------------------------------------------------

/**
 * The subjects a review of `kind` must judge on this run (null when the rows do not apply): an original judges every declared
 * surface and classification the reassessment used and the implementation for omitted boundaries; a confirmation the repair's
 * changes for omitted boundaries.
 */
export function securitySubjects(S, kind = 'original') {
  if (!declarationsOn(S)) return null;
  if (kind === 'confirmation') return ['omissions'];
  if (kind !== 'original') return null;
  const r = S.security?.reassessed;
  const surf = r?.declared?.surfaces ?? [], cls = r?.declared?.classifications ?? [];
  return [...surf.map(id => `surface:${id}`), ...cls.map(id => `classification:${id}`), 'omissions'];
}

const exactRel = (p) => typeof p === 'string' && p.length > 0 && p.length <= 512 && !p.startsWith('/') && !/^[A-Za-z]:/.test(p)
  && !/[\\*?[\]{}\u0000-\u001f\u007f]/.test(p) && !p.split('/').some(x => x === '..' || x === '.' || !x);
const no = (code, reasons) => ({ ok: false, code, judgment_point: false, reasons });
const SHAPE = '[{ subject, outcome: "PASS" | "FAIL", evidence, paths? }]';

/** A review's security_rows, shape and coverage (null when acceptable or not applicable). */
export function securityRowsRefusal(S, input, rows) {
  const want = securitySubjects(S, input?.kind);
  if (!want) return null;
  if (!Array.isArray(rows) || rows.some(r => !isObj(r) || !nonEmpty(r.subject) || !OUTCOMES.includes(r.outcome) || !nonEmpty(r.evidence)
    || (r.paths !== undefined && !(Array.isArray(r.paths) && r.paths.every(exactRel)))))
    return no('security_rows_missing', [`the ${input.kind} review must carry security_rows ${SHAPE}: the reviewer's own judgment of each declared surface and classification and of the implementation for omitted boundaries (${want.join(', ')})`]);
  const got = rows.map(r => r.subject);
  const missing = want.filter(s => !got.includes(s)), unknown = got.filter(s => !want.includes(s)), dup = got.filter((s, i) => got.indexOf(s) !== i);
  if (missing.length || unknown.length || dup.length) return no('security_rows_missing', [`security_rows must name each subject exactly once: missing ${missing.join(', ') || 'none'}, unknown ${unknown.join(', ') || 'none'}, repeated ${dup.join(', ') || 'none'}`]);
  const omitted = rows.find(r => r.subject === 'omissions' && r.outcome === 'FAIL' && !(r.paths ?? []).length);
  if (omitted) return no('security_rows_missing', ['a FAIL omissions row names the undeclared boundary paths (paths)']);
  if (input.kind === 'confirmation') return null; // an omission it finds is recorded and routed (securityRequest); the confirmation stays the reviewer's
  const failed = rows.filter(r => r.outcome === 'FAIL');
  const fixes = (input.reconciliation?.dispositions ?? []).filter(d => d?.disposition === 'fix');
  if (failed.length && !(input.primary?.outcome === 'FAIL' && fixes.length))
    return no('security_rows_unbacked', [`security row(s) ${failed.map(r => r.subject).join(', ')} FAIL: the primary must FAIL with a finding to fix, so the control is added, implemented and proven before delivery`]);
  return null;
}

/** After the review is accepted: record the rows, the rejected signals and the omissions (add-only). */
export function applySecurityRows(S, input, rows, record) {
  if (!securitySubjects(S, input?.kind) || !Array.isArray(rows)) return;
  record.security_rows = rows.map(r => ({ subject: r.subject, outcome: r.outcome, evidence: r.evidence, ...(r.paths ? { paths: [...r.paths] } : {}) }));
  S.security ??= {};
  for (const r of rows.filter(x => x.outcome === 'FAIL')) {
    if (r.subject.startsWith('classification:')) S.security.rejected = [...new Set([...(S.security.rejected ?? []), r.subject.slice('classification:'.length)])];
    else if (r.subject === 'omissions') (S.security.omissions ??= []).push({ review_execution: input.review_execution, candidate_id: record.candidate_id ?? null, paths: [...r.paths], seq: S.seq ?? 0 });
    // a FAILed declared surface stays declared: a surface only adds controls, so judging it wrong never removes one
  }
}

/**
 * Omissions still open: a path closes only through a surface the current reassessment (recorded after the omission) actually
 * used at that path, whose boundary has at least one effective control pair. A raw declaration, one that redefined an approved
 * boundary or one reassess could not read closes nothing.
 */
export function openOmissions(S) {
  const r = S?.security?.reassessed;
  const effective = new Set(securityEvents(S).pairs.map(p => p.boundary));
  const closes = (o, p) => r && r.seq > o.seq && Object.entries(r.declared?.paths ?? {}).some(([id, at]) => at === p && effective.has(id));
  return (S?.security?.omissions ?? []).filter(o => !o.paths.every(p => closes(o, p)));
}

/** Ship-ready: a boundary the reviewer found omitted stays open until the current reassessment used a declared surface there that has controls. */
export function omissionRefusal(S) {
  const open = openOmissions(S);
  return open.length ? no('security_omission_open', open.map(o => `review ${o.review_execution} found undeclared boundary path(s) ${o.paths.join(', ')}: a builder declares the surface, then its controls are added, implemented and proven`)) : null;
}

/** Ship-ready (fails closed): a declared classification the current reassessment uses that no original review judged PASS. */
export function unjudgedRefusal(S) {
  const pass = new Set((S?.review_chain ?? []).filter(r => r.kind === 'original').flatMap(r => (r.security_rows ?? []).filter(x => x.outcome === 'PASS').map(x => x.subject)));
  const open = (S?.security?.reassessed?.declared?.classifications ?? []).filter(id => !pass.has(`classification:${id}`));
  return open.length ? no('security_unjudged', open.map(id => `the classification of ${id} closes a signal, but no original review judged it (a security_rows PASS row)`)) : null;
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
  if ((S.repairs ?? []).some(r => ['pending', 'running'].includes(r.state))) return null; // owed work first (drive)
  const devOf = (id) => (S.deviations ?? []).find(d => d.id === id);
  const ask = (seq, what, id, req) => {
    const d = devOf(id);
    if (!d) return { id, ...req };
    if (!workDone(S, d) || seq <= d.seq) return null; // its work, then a fresh reassessment, come first
    return { blocked: `${id} was recorded and its work done, yet the reassessment still owes ${what}`, deviation: id };
  };
  const p = S.security?.pending;
  if (!p) return omissionRequest(S, ask);
  if (p.kind === 'unclassified') {
    const paths = [...new Set(p.paths)];
    const node = ownerOf(S, paths[0]) ?? Object.keys(S.nodes)[0];
    return ask(p.seq, `classification of ${p.signals.join(', ')} (${p.candidate_id})`, `sec-classify-${node}-${h(p.signals)}`, { node, reason: `reassess raised signals no one classified (${p.signals.join(', ')}): the builder classifies them or declares the boundary they introduce`,
      brief_text: [`NODE=sec-classify-${node}`, '# ship-ticket security classification',
        `gate reassess raised these security signals that no surface or classification covers: ${JSON.stringify(p.signals)}.`,
        'Examine each path. For a new or changed trust boundary, declare it as a surface (boundary_id, kind, path, principals). A signal that is not a boundary gets a classification with its reason and cited facts. Declare them in your ship-ticket-report under "security": { "surfaces": [...], "classifications": [...] }. Never declare away a real boundary: an independent reviewer judges every declaration against the code.', ''].join('\n') });
  }
  if (p.kind === 'add_controls') {
    // one owner's boundaries per round (its writes are the brief's); the next reassessment returns the rest
    const ownerOfPair = (k) => ownerOf(S, p.boundary_paths?.[k.slice(0, k.lastIndexOf(':'))] ?? '') ?? Object.keys(S.nodes).at(-1);
    const all = [...p.delta_pairs].sort();
    const node = ownerOfPair(all[0]);
    const delta = all.filter(k => ownerOfPair(k) === node);
    const tag = delta[0].slice(0, delta[0].lastIndexOf(':'));
    // the specs: a declaration (of any later attempt) naming a spec for every delta pair
    const specOf = new Map();
    for (const d of decls(S)) for (const c of d.controls) if (!specOf.has(`${c.boundary}:${c.control}`)) specOf.set(`${c.boundary}:${c.control}`, { node: d.node, specs: c.specs });
    if (!delta.every(k => specOf.has(k) && specOf.get(k).node)) {
      const specNode = S.config?.controlCoverage?.[0]?.node ?? Object.keys(S.nodes)[0];
      return ask(p.seq, `controls ${delta.join(', ')} (${p.candidate_id})`, `sec-spec-${tag}-${h(delta)}`, { node: specNode, reason: `ADD_CONTROLS: write the failing specs of the new pairs ${delta.join(', ')} first (RED before the implementation)`,
        brief_text: [`NODE=sec-spec-${tag}`, '# ship-ticket security specs',
          `The reassessment added these mandatory control pairs: ${JSON.stringify(delta)}. Write one failing test per pair, named exactly the pair id, in a spec file under your write set. Do NOT implement the controls.`,
          'Declare them in your ship-ticket-report under "security": { "controls": [{ "boundary", "control", "specs": [{ "file", "name" }] }] }.', ''].join('\n') });
    }
    return ask(p.seq, `controls ${delta.join(', ')} (${p.candidate_id})`, `sec-add-${tag}-${h(delta)}`, { node, controls: delta.map(k => ({ boundary: k.slice(0, k.lastIndexOf(':')), control: k.slice(k.lastIndexOf(':') + 1), node: specOf.get(k).node, specs: specOf.get(k).specs })),
      reason: `ADD_CONTROLS: the new pairs ${delta.join(', ')} are added (add-only) and implemented`,
      brief_text: [`NODE=sec-implement-${tag}`, '# ship-ticket security controls',
        `Implement the controls of these pairs so their specs pass: ${JSON.stringify(delta.map(k => ({ pair: k, specs: specOf.get(k).specs })))}. Never edit, skip or weaken a spec.`, ''].join('\n') });
  }
  return null;
}

/** An omission a reassessment of the tree the reviewer judged (or a later one) did not close: corrective work declares the boundary. */
function omissionRequest(S, ask) {
  const r = S.security?.reassessed;
  const o = r ? openOmissions(S).find(x => r.seq > x.seq || r.candidate_id === x.candidate_id) : null;
  if (!o) return null;
  const node = ownerOf(S, o.paths[0]) ?? Object.keys(S.nodes).at(-1);
  return ask(r.seq, `a declared boundary at ${o.paths.join(', ')} (review ${o.review_execution})`, `sec-declare-${node}-${h(o.paths)}`, { node, reason: `review ${o.review_execution} found undeclared boundary path(s) ${o.paths.join(', ')}: the builder declares the surface so its controls are added`,
    brief_text: [`NODE=sec-declare-${node}`, '# ship-ticket security declaration',
      `An independent reviewer found trust boundaries nobody declared at: ${JSON.stringify(o.paths)}.`,
      'Declare each as a surface (boundary_id, kind, path, principals) in your ship-ticket-report under "security": { "surfaces": [...] }; its controls are then added, implemented and proven. Do not change unrelated code.', ''].join('\n') });
}
