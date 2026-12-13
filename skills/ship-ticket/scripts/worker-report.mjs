/**
 * The worker's final message and its fenced `ship-ticket-report` block, for carrier.mjs. Moved
 * out of carrier.mjs unchanged (re-exported there). No imports.
 */

/** Extract the worker's final message text and error flag from provider output. */
export function finalMessage(provider, stdout) {
  if (provider === 'claude') {
    try { const r = JSON.parse(stdout); return { text: typeof r.result === 'string' ? r.result : null, is_error: r.is_error === true }; }
    catch { return { text: null, is_error: true }; }
  }
  if (provider === 'codex') {
    let text = null;
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.startsWith('{')) continue;
      try { const e = JSON.parse(line); if (e.type === 'item.completed' && e.item?.type === 'agent_message') text = e.item.text; } catch { /* skip */ }
    }
    return { text, is_error: text === null };
  }
  return { text: null, is_error: false };
}

const REPORT_FENCE = /```ship-ticket-report[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g;
const REPORT_KEYS = ['tests', 'red_seen', 'blockers', 'needs_outside_ownership'];
const stringList = (v) => Array.isArray(v) && v.every(x => typeof x === 'string');

/**
 * Parse and validate the LAST fenced `ship-ticket-report` block of a worker's
 * final message: `{tests:[{cmd, result:'pass'|'fail'}], red_seen:[], blockers:[],
 * needs_outside_ownership:[]}` (exactly these keys). Returns
 * `{status:'structured', report}` or `{status:'unstructured', failure}`; never throws.
 *
 * An optional fifth key `t0:{result:'pass'|'fail', checks:[{name, result:'pass'|'fail'|'skipped'}]}` (fast-checks.mjs) is
 * accepted and validated when present (malformed: `fast_check_invalid`), so a compliant five-key report is never
 * downgraded to unstructured. `opts.t0Declared` (default false) is for a repository that declares T0: the key is then
 * required and its absence is refused as exactly `fast_check_missing`.
 *
 * An optional key `test_titles:[string]` (test-kinds.mjs, the T1-S tag convention) is accepted and checked by shape
 * when present (malformed: `test_titles_invalid`); `opts.testKindsDeclared` makes it required (`test_titles_missing`).
 */
// ---- ASTF-134: the optional `security` declaration (engine-security-decl.mjs records it; it only ever ADDS) ----
const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonBlank = (v) => typeof v === 'string' && v.trim().length > 0;
const str = (v) => nonBlank(v) && v.length <= 512;
const relPath = (p) => str(p) && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !/[\\*?[\]{}\u0000-\u001f\u007f]/.test(p) && !p.split('/').some(x => x === '..' || x === '.' || !x);
const exactKeys = (o, want, optional = []) => Object.keys(o).every(k => want.includes(k) || optional.includes(k)) && want.every(k => Object.hasOwn(o, k));
// Boundary names are data, not file or deviation ids. Pair ids split at the final colon.
const boundaryId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(value);
const CONTROL = /^VAPT-[A-Z]+-[0-9]{2}$/;
/** Why a `security` declaration is malformed (null when well formed): { surfaces?, classifications?, controls? }, nothing else. */
export function securityProblem(sec) {
  if (!obj(sec)) return 'security must be an object';
  const extra = Object.keys(sec).filter(k => !['surfaces', 'classifications', 'controls', 'checks'].includes(k));
  if (extra.length) return `unknown key(s) ${extra.join(', ')}: a declaration only adds surfaces, classifications, controls and checks`;
  for (const k of Object.keys(sec)) if (!Array.isArray(sec[k])) return `${k} must be an array`;
  for (const s of sec.surfaces ?? []) if (!obj(s) || !exactKeys(s, ['boundary_id', 'kind', 'path', 'principals']) || !boundaryId(s.boundary_id) || !str(s.kind) || !relPath(s.path)
    || !Array.isArray(s.principals) || !s.principals.length || !s.principals.every(str)) return 'a surface is { boundary_id, kind, path, principals[] }';
  for (const c of sec.classifications ?? []) if (!obj(c) || !exactKeys(c, ['signal_id'], ['reason', 'facts', 'evidence', 'no_boundary']) || !str(c.signal_id)
    || (c.no_boundary !== undefined && (!str(c.no_boundary) || !nonBlank(c.reason)))
    || (c.reason !== undefined && !nonBlank(c.reason)) || (c.facts !== undefined && !obj(c.facts)) || (c.evidence !== undefined && !obj(c.evidence))
    || (c.reason === undefined && !Object.keys(c.facts ?? {}).length)) return 'a classification is { signal_id, reason?, facts?, evidence?, no_boundary? } with a reason or cited facts (no_boundary needs a reason)';
  for (const c of sec.controls ?? []) if (!obj(c) || !exactKeys(c, ['boundary', 'control', 'specs']) || !boundaryId(c.boundary) || !CONTROL.test(c.control)
    || !Array.isArray(c.specs) || !c.specs.length || !c.specs.every(x => obj(x) && exactKeys(x, ['file', 'name']) && relPath(x.file) && str(x.name))) return 'a control is { boundary, control, specs: [{ file, name }] }';
  for (const c of sec.checks ?? []) if (!obj(c) || !exactKeys(c, ['category', 'specs']) || !['sca', 'secrets', 'sast'].includes(c.category)
    || !Array.isArray(c.specs) || !c.specs.length || !c.specs.every(x => obj(x) && exactKeys(x, ['file', 'name']) && relPath(x.file) && str(x.name))) return 'a check is { category: sca | secrets | sast, specs: [{ file, name }] }';
  return null;
}

export function parseWorkerReport(text, opts = {}) {
  const t0Declared = opts !== null && typeof opts === 'object' && opts.t0Declared === true;
  if (typeof text !== 'string') return { status: 'unstructured', failure: 'no final message' };
  const blocks = [...text.matchAll(REPORT_FENCE)];
  if (!blocks.length) return { status: 'unstructured', failure: 'no ship-ticket-report block' };
  let report;
  try { report = JSON.parse(blocks[blocks.length - 1][1]); } catch (e) { return { status: 'unstructured', failure: 'invalid JSON: ' + e.message }; }
  if (!report || typeof report !== 'object' || Array.isArray(report)) return { status: 'unstructured', failure: 'report is not an object' };
  const keys = Object.keys(report);
  // A disclosure of verification limits earns no proof credit. Keep only the
  // independently verified declaration, never interpret the prose as a result.
  if (opts?.securityDeclaration === true && exactKeys(report, [...REPORT_KEYS, 'security', 'verification_limits'])
      && stringList(report.verification_limits) && Array.isArray(report.tests) && Array.isArray(report.red_seen)
      && [report.blockers, report.needs_outside_ownership].every(v => Array.isArray(v) && !v.length)
      && !securityProblem(report.security)) return { status: 'declaration', security: report.security };
  // Free-text status cannot attest to a check or control. Extract only the
  // validated surfaces from a dedicated, otherwise empty declaration.
  if (opts?.securityDeclaration === true && exactKeys(report, [...REPORT_KEYS, 'security']) &&
      REPORT_KEYS.every(k => Array.isArray(report[k]) && !report[k].length) && obj(report.security) &&
      exactKeys(report.security, ['surfaces'], ['status', 'controls_status']) &&
      ['status', 'controls_status'].some(k => k in report.security) &&
      ['status', 'controls_status'].every(k => !(k in report.security) || str(report.security[k]))) {
    const security = { surfaces: report.security.surfaces };
    if (!securityProblem(security)) return { status: 'declaration', security };
  }
  // A dedicated security task can return the declaration alone. This never satisfies a worker report.
  if (opts?.securityDeclaration === true && keys.length === 1 && keys[0] === 'security' && !securityProblem(report.security))
    return { status: 'declaration', security: report.security };
  if (t0Declared && !keys.includes('t0')) return { status: 'unstructured', failure: 'fast_check_missing' };
  if (opts?.testKindsDeclared === true && !keys.includes('test_titles')) return { status: 'unstructured', failure: 'test_titles_missing' };
  const allowed = [...REPORT_KEYS, 't0', 'test_titles', 'security'];
  const extra = keys.filter(k => !allowed.includes(k));
  const missing = REPORT_KEYS.filter(k => !keys.includes(k));
  if (extra.length || missing.length) return { status: 'unstructured', failure: 'report keys: missing [' + missing + '] unexpected [' + extra + ']' };
  if (!Array.isArray(report.tests) || !report.tests.every(t => t && typeof t === 'object' && !Array.isArray(t)
    && typeof t.cmd === 'string' && t.cmd.length > 0 && (t.result === 'pass' || t.result === 'fail')))
  {
    // A narrative test result cannot earn credit. Preserve only the independently judged declaration.
    if (opts?.securityDeclaration === true && exactKeys(report, [...REPORT_KEYS, 'security']) &&
        Array.isArray(report.tests) && REPORT_KEYS.slice(1).every(k => Array.isArray(report[k]) && !report[k].length) && !securityProblem(report.security))
      return { status: 'declaration', security: report.security };
    return { status: 'unstructured', failure: 'tests must be [{cmd, result:"pass"|"fail"}]' };
  }
  // Narrative RED observations are never proof. A separate, well-formed
  // declaration still has to pass the Engine's own baseline and candidate checks.
  if (opts?.securityDeclaration && exactKeys(report, [...REPORT_KEYS, 'security']) &&
      Array.isArray(report.red_seen) && !stringList(report.red_seen) &&
      [report.blockers, report.needs_outside_ownership].every(v => Array.isArray(v) && !v.length) && !securityProblem(report.security))
    return { status: 'declaration', security: report.security };
  for (const k of REPORT_KEYS.slice(1)) if (!stringList(report[k])) return { status: 'unstructured', failure: k + ' must be an array of strings' };
  if (keys.includes('t0')) {
    const t = report.t0;
    const verdict = (v) => v === 'pass' || v === 'fail';
    const checkVerdict = (v) => verdict(v) || v === 'skipped';
    if (!t || typeof t !== 'object' || Array.isArray(t) || !verdict(t.result) || !Array.isArray(t.checks)
      || !t.checks.every(c => c && typeof c === 'object' && !Array.isArray(c) && typeof c.name === 'string' && c.name.length > 0 && checkVerdict(c.result)))
      return { status: 'unstructured', failure: 'fast_check_invalid: t0 must be {result:"pass"|"fail", checks:[{name, result:"pass"|"fail"|"skipped"}]}' };
  }
  if (keys.includes('test_titles') && !(stringList(report.test_titles) && report.test_titles.every(t => t.length > 0)))
    return { status: 'unstructured', failure: 'test_titles_invalid' };
  if (keys.includes('security')) { const why = securityProblem(report.security); if (why) return { status: 'unstructured', failure: 'security_invalid: ' + why }; }
  return { status: 'structured', report };
}
