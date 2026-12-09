/**
 * PR-3 (STAB S4-min, plan §7 P6): stage obligations, and plan feasibility. Opt-in by
 * `config.stagePolicy: { version: 1 }` (bound by the DAG digest); the stage policy itself is ONE visible
 * `stage-policy-v1: <json>` line of the approved narrative, so the plan digest the owner approved carries every stage and
 * every deferral (no DAG field, gate input or RUN-STATE line carries one). PROVISIONAL and UNQUALIFIED: no run is activated.
 *
 * Adds, for a flagged run only (§6.1 P6; every other run keeps the frozen semantics):
 * - for a verification row whose stage does not exist in the run: the plan declares it deferred and it becomes an OPEN
 *   OBLIGATION, bound to the candidate at SHIP_READY. SHIP_READY covers the merge stage only and lists the open obligations.
 *   The policy TEXT of ship.md, plan.md, SKILL.md and security-risk.md §5 for this route is the owner-approved H6 Group O
 *   text (stagePolicy runs only). ASTF-133 (BRD 7.4): no row is ever accepted unverified by a waiver.
 * - the narrow `preflight` scope (schema, ordering, security binding): plus required artifacts, declared stages, named and
 *   executable RED/proof runners, and the existing path signal pre-scan of planned writes. Init runs the same checks.
 *
 * An obligation is NEVER marked verified by the Factory: there is no verify command, no evidence record and no ledger. It
 * stays open in this run and is closed OUTSIDE the Factory, through the follow-up ticket its tracker_ref (or trigger) names,
 * by that ticket's own acceptance (CI, exact-head review, merge). Only an open CURRENT-stage obligation could block a merge
 * (plan §7.2), and a current-stage control can never be deferred here, so every obligation this module records is a
 * deferred-stage one. Factory recording does not enforce deployment. The engine writes no authority event.
 * Trust bound (D1): `state.json` is same-user trusted; load checks the record's SHAPE against the retained line, and owner
 * commands compare that line with the approved narrative. Neither authenticates state.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { workflowCoupling } from './merge-ops.mjs'; // the existing workflow scanner: one reading of `environment` and remote `uses`
import { resolveExecutable } from './engine-prove.mjs'; // S5's resolver (side-effect-free module): one PATH semantics for proof and feasibility
import { pinnedSpecs, redRunner, runnerNames } from './engine-dag.mjs'; // the engine's OWN RED contract (gate red): feasibility never re-implements it

const coded = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => typeof v === 'string' && v.trim().length > 0;
const J = JSON.stringify;
const sha = (s) => 'sha256:' + createHash('sha256').update(s).digest('hex');
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : isObj(v) ? `{${Object.keys(v).sort().map(k => `${J(k)}:${canon(v[k])}`).join(',')}}` : J(v));

export const STAGE_LINE = 'stage-policy-v1: ';
const POLICY_KEYS = ['merge_stage', 'stages', 'rows', 'deferred', 'artifacts'];
const ROW_KEYS = ['id', 'check', 'stage', 'pair'];
const DEFER_KEYS = ['row', 'stage', 'environment', 'subject', 'required_evidence', 'trigger', 'tracker_ref'];
const PAIR = /^[^:]+:VAPT-[A-Z]+-\d+$/;

export const stageOn = (config) => config?.stagePolicy !== undefined;

/**
 * Parse and validate the approved narrative's stage-policy line (exactly one, at column 1, visible). Refusals:
 * stage_policy_missing, stage_policy_invalid, stage_unavailable (a row whose stage neither exists nor is deferred),
 * stage_deferral_invalid (a deferral of an available stage, the merge stage, another stage than its row's, or a 3a pair:
 * a current-stage control can never be deferred), obligation_trigger_missing (no trigger and no tracker).
 * What the line says exists is checked against the project by `availabilityRefusal` (ASTF-151); W8a (a check this run
 * executes) is refused in `feasibility`. `rows` are not cross-checked against the §3b table text.
 */
export function parseStagePolicy(narrative, { ticket } = {}) {
  const raw = narrative.split(/\r?\n/);
  const lines = raw.filter(l => l.startsWith(STAGE_LINE));
  const seen = visibleIndexes(raw);
  if (raw.some((l, i) => l.startsWith(STAGE_LINE) && !seen.has(i))) throw coded('stage_policy_invalid', 'a stage-policy line sits inside an HTML comment or a code fence: the approved line must be visible in the rendered plan');
  if (!lines.length) throw coded('stage_policy_missing', `config.stagePolicy needs one "${STAGE_LINE}<json>" line in the approved narrative (the plan approval carries the stage policy)`);
  if (lines.length > 1) throw coded('stage_policy_invalid', 'more than one stage-policy line in the approved narrative');
  let p;
  try { p = JSON.parse(lines[0].slice(STAGE_LINE.length)); } catch { throw coded('stage_policy_invalid', 'the stage-policy line is not JSON'); }
  const bad = (m) => { throw coded('stage_policy_invalid', m); };
  if (!isObj(p)) bad('the stage policy is an object');
  const extra = Object.keys(p).filter(k => !POLICY_KEYS.includes(k));
  if (extra.length) bad(`unknown stage policy field(s): ${extra.join(', ')}`);
  if (!Array.isArray(p.stages) || !p.stages.length || !p.stages.every(str) || new Set(p.stages).size !== p.stages.length) bad('stages: the unique stages that exist in this run');
  if (!p.stages.includes(p.merge_stage)) bad('merge_stage must be one of stages (SHIP_READY covers it)');
  if (!Array.isArray(p.rows) || !p.rows.length) bad('rows: the verification rows this plan declares (not cross-checked against the §3b table)');
  const rows = new Map();
  for (const r of p.rows) {
    if (!isObj(r) || Object.keys(r).some(k => !ROW_KEYS.includes(k)) || !str(r.id) || !str(r.check) || !str(r.stage) || (r.pair !== undefined && !(str(r.pair) && PAIR.test(r.pair))))
      bad(`row ${J(r)}: { id, check, stage, pair? }`);
    if (rows.has(r.id)) bad(`duplicate row ${r.id}`);
    rows.set(r.id, r);
  }
  if (!Array.isArray(p.deferred)) bad('deferred: an array (empty when every stage exists)');
  const deferred = new Map();
  for (const d of p.deferred) {
    if (!isObj(d) || Object.keys(d).some(k => !DEFER_KEYS.includes(k)) || !['row', 'stage', 'environment', 'subject', 'required_evidence'].every(k => str(d[k]))
      || [d.trigger, d.tracker_ref].some(v => v !== undefined && typeof v !== 'string')) bad(`deferral ${J(d)}: { row, stage, environment, subject, required_evidence, trigger?, tracker_ref? }`);
    const row = rows.get(d.row);
    if (!row) bad(`deferral of unknown row ${d.row}`);
    if (deferred.has(d.row)) bad(`row ${d.row} is deferred twice`);
    if (p.stages.includes(d.stage) || d.stage !== row.stage) throw coded('stage_deferral_invalid', `row ${d.row}: only a stage that does not exist in this run, the row's own stage, can be deferred (a current-stage control is never deferred; ${J(d.stage)} vs available ${J(p.stages)})`);
    if (row.pair !== undefined || PAIR.test(row.check)) throw coded('stage_deferral_invalid', `row ${d.row} names a §3a catalog pair: the engine proves pairs at the merge stage; never deferred`);
    if (!str(d.trigger) && !str(d.tracker_ref)) throw coded('obligation_trigger_missing', `deferral of row ${d.row} names neither a trigger nor a tracker: an unpaid stage with nothing to surface it is refused`);
    deferred.set(d.row, d);
  }
  for (const r of rows.values()) if (!p.stages.includes(r.stage) && !deferred.has(r.id))
    throw coded('stage_unavailable', `row ${r.id} (${r.check}) runs at stage ${J(r.stage)}, which does not exist in this run: declare it deferred with a trigger or tracker, or re-plan`);
  const artifacts = p.artifacts ?? [];
  if (!Array.isArray(artifacts) || !artifacts.every(a => str(a) && normalSpecs(a) && (!ticket || a !== `.specs/plans/${ticket}.md`))) bad('artifacts: exact orchestrator-written paths under .specs/ (no glob, never the plan itself)');
  return { policy_line: lines[0], merge_stage: p.merge_stage, stages: [...p.stages], rows: [...rows.values()], deferred: [...deferred.values()], artifacts: [...artifacts],
    policy_digest: sha(canon(p)) };
}
// Exact paths only (no glob character), so an artifact never widens the Design Contract beyond itself.
const normalSpecs = (p) => !/[\\*?[\]{}!]/.test(p) && p.startsWith('.specs/') && p.split('/').every(s => s && s !== '.' && s !== '..');

/** Indexes of lines outside every CommonMark fence (up to 3 spaces, 3+ backticks or tildes, closed by the same character at least as long). */
function unfenced(lines) {
  const out = new Set();
  let fence = null;
  for (const [i, l] of lines.entries()) {
    if (fence) {
      const c = /^ {0,3}(`+|~+)[ \t]*$/.exec(l);
      if (c && c[1][0] === fence.ch && c[1].length >= fence.len) fence = null;
      continue;
    }
    const o = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    if (o && !(o[1][0] === '`' && o[2].includes('`'))) { fence = { ch: o[1][0], len: o[1].length }; continue; }
    out.add(i);
  }
  return out;
}
/** HTML comments (terminated or not) blanked to spaces, line structure kept. */
const blankComments = (text) => text.replace(/<!--[\s\S]*?(?:-->|$)/g, (m) => m.replace(/[^\n]/g, ' '));

/**
 * The line indexes a renderer shows as prose, fail closed: a line counts only when it is visible under BOTH lexing orders,
 * comments blanked before fences are lexed AND fences lexed before comments are blanked (R2 MINOR-2: a `<!--` in a code
 * span with its `-->` inside a fence must not erase the fence opener). A blanked stage line no longer starts with the
 * marker, so it is never counted as visible either.
 */
function visibleIndexes(raw) {
  const a = blankComments(raw.join('\n')).split('\n');
  const first = unfenced(a);
  const fenced = unfenced(raw);
  const b = blankComments(raw.map((l, i) => (fenced.has(i) ? l : '')).join('\n')).split('\n');
  return new Set([...first].filter(i => fenced.has(i) && a[i] === raw[i] && b[i] === raw[i]));
}

/**
 * Whether `cmd` resolves to an executable regular file, by S5's `resolveExecutable` (a path with `/` relative to the
 * repository root, else each PATH entry, an empty or relative entry resolved against the root). It resolves nothing on
 * win32, so a stage run there is refused (fail closed; stage runs are POSIX-only and UNQUALIFIED).
 */
const executable = (cmd, root, env = process.env, platform = process.platform) => resolveExecutable(cmd, env, root, platform) !== null;

// ---- ASTF-151: what the project itself runs on a change before it merges -----------------------------------------------

const WORKFLOWS = '.github/workflows';
const BEFORE_MERGE = /\b(pull_request|pull_request_target|merge_group)\b/;
// What an open change's event fixes about `github.ref`: only its prefix (unknown under pull_request_target: the target branch).
const REF_PREFIX = { pull_request: 'refs/pull/', merge_group: 'refs/heads/gh-readonly-queue/' };
const REF_NAME_PREFIX = { pull_request: '', merge_group: 'gh-readonly-queue/' };

/**
 * A job `if:` under one pre-merge `event`: false when no open change satisfies it, true or undefined (unknown) otherwise.
 * Three-valued over `! && || == != ()`, string literals, the event, the ref and the merged flag; every other value is
 * unknown, and text it cannot parse is unknown.
 */
function conditionUnder(condition, event) {
  const TRUTHY = Symbol('truthy'); // true as a condition, its value unknown
  const tokens = condition.replace(/^\$\{\{|\}\}$/g, '').match(/'(?:[^']|'')*'|&&|\|\||==|!=|[!(),]|[A-Za-z0-9_.\-*[\]]+|\S/g) ?? [];
  let i = 0;
  const peek = () => tokens[i], take = () => tokens[i++];
  const bad = () => { throw new Error('unparsed'); };
  const truth = (v) => (v === undefined ? undefined : typeof v === 'object' ? true : Boolean(v));
  const known = (v) => (v === TRUTHY ? undefined : v);
  const equal = (left, right) => {
    const a = known(left), b = known(right);
    for (const [x, y] of [[a, b], [b, a]]) if (x !== null && typeof x === 'object') return typeof y === 'string' && !y.toLowerCase().startsWith(x.prefix) ? false : undefined;
    return a === undefined || b === undefined ? undefined : String(a).toLowerCase() === String(b).toLowerCase();
  };
  const value = () => {
    const t = take();
    if (t === '(') { const v = or(); if (take() !== ')') bad(); return v; }
    if (t?.startsWith("'")) return t.slice(1, -1);
    if (!/^[A-Za-z]/.test(t ?? '')) bad();
    if (peek() === '(') {
      take();
      const args = [];
      while (peek() !== ')') { args.push(or()); if (peek() === ',') take(); else if (peek() !== ')') bad(); }
      take();
      const [x, p] = args.map(known);
      if (t !== 'startsWith' || typeof p !== 'string' || x === undefined) return undefined;
      const want = p.toLowerCase(); // GitHub compares strings ignoring case
      if (typeof x !== 'object') return String(x).toLowerCase().startsWith(want);
      return x.prefix.startsWith(want) ? true : want.startsWith(x.prefix) ? undefined : false;
    }
    if (t === 'true' || t === 'false') return t === 'true';
    if (t === 'github.event_name') return event;
    if (t === 'github.ref') return REF_PREFIX[event] === undefined ? undefined : { prefix: REF_PREFIX[event] };
    if (t === 'github.ref_name') return REF_NAME_PREFIX[event] ? { prefix: REF_NAME_PREFIX[event] } : undefined;
    if (t === 'github.event.pull_request.merged') return false;
    return undefined;
  };
  const not = () => { if (peek() !== '!') return value(); take(); const v = truth(not()); return v === undefined ? v : !v; };
  const compare = () => {
    const a = not();
    if (peek() !== '==' && peek() !== '!=') return a;
    const op = take(), r = equal(a, not());
    return r === undefined || op === '==' ? r : !r;
  };
  // `&&` and `||` yield an OPERAND (GitHub's own rule), so `a.head_ref || github.ref` stays a value
  const and = () => {
    let v = compare();
    while (peek() === '&&') {
      take();
      const r = compare();
      v = truth(v) === false || truth(r) === false ? false : truth(v) ? r : undefined;
    }
    return v;
  };
  const or = () => {
    let v = and();
    while (peek() === '||') {
      take();
      const r = and();
      v = truth(v) ? v : truth(v) === false ? r : truth(r) ? TRUTHY : undefined;
    }
    return v;
  };
  try { const v = truth(or()); return i === tokens.length ? v : undefined; } catch { return undefined; }
}
// a later stage only when the condition is false for EVERY pre-merge event that starts its workflow
const laterOnly = (condition, events) => events.every(e => conditionUnder(condition, e) === false);

const HIDES_STAGE = /^(environment_unresolved|environment_not_line_start|remote_reusable_workflow)/;
const uncomment = (l) => l.replace(/(^|\s)#.*$/, '');
const scalar = (v) => v.trim().replace(/^(["'])(.*)\1$/, '$2');

/** The top-level `key:` of a workflow: its own line and every deeper (or list) line under it. */
function topBlock(lines, key) {
  const head = new RegExp(`^(["']?)${key}\\1\\s*:`);
  const i = lines.findIndex(l => head.test(l));
  if (i < 0) return null;
  let j = i + 1;
  while (j < lines.length && (!lines[j].trim() || /^(\s|-)/.test(lines[j]))) j++;
  return lines.slice(i, j);
}

/** The jobs of one workflow text: [{ names, text, condition, uses }], or null when `jobs` is not a block mapping. */
function jobsOf(lines) {
  const block = topBlock(lines, 'jobs');
  if (!block || scalar(block[0].replace(/^[^:]*:/, ''))) return null;
  const body = block.slice(1).filter(l => l.trim());
  const at = body[0]?.match(/^\s*/)[0].length;
  const jobs = [];
  for (const l of body) {
    if (l.match(/^\s*/)[0].length === at) jobs.push({ id: scalar(l.trim().replace(/:.*$/, '')), rest: l.replace(/^[^:]*:/, '').trim(), lines: [] });
    else jobs.at(-1)?.lines.push(l);
  }
  return jobs.map(j => {
    const child = j.lines[0]?.match(/^\s*/)[0].length;
    const field = (k) => { // a plain, quoted or block (`>` / `|`) scalar
      const at = j.lines.findIndex(l => new RegExp(`^ {${child}}(["']?)${k}\\1\\s*:`).test(l));
      if (at < 0) return null;
      const value = scalar(j.lines[at].replace(/^[^:]*:/, ''));
      const deeper = [];
      for (const l of j.lines.slice(at + 1)) { if (l.trim() && l.match(/^\s*/)[0].length <= child) break; deeper.push(l.trim()); }
      return [/^[>|][+\-0-9]*$/.test(value) ? '' : value, ...deeper].join(' ').trim(); // a plain scalar continues on deeper lines too
    };
    return { names: [j.id, field('name')].filter(Boolean), matrix: /^\s*matrix\s*:/m.test(j.lines.join('\n')), text: j.lines.join('\n'), inline: j.rest !== '', condition: field('if'), uses: field('uses') };
  });
}

/** Adds to `out` the check names and environments one tree of workflow files runs before a merge, and what it cannot show. */
function readStages(files, out) {
  const events = new Map(); // file -> the pre-merge events that start it
  for (const [f, text] of Object.entries(files)) {
    const on = topBlock(text.split(/\r?\n/).map(uncomment), 'on')?.join('\n') ?? '';
    const found = ['pull_request', 'pull_request_target', 'merge_group'].filter(e => new RegExp(`\\b${e}\\b`).test(on));
    if (found.length) events.set(f, found);
  }
  const todo = [...events.keys()];
  for (const file of todo) { // grows while iterating: local reusable workflows join
    const jobs = jobsOf(files[file].split(/\r?\n/).map(uncomment));
    if (!jobs) { out.unknown.push(`${file}: jobs unreadable`); continue; }
    for (const j of jobs) {
      if (j.inline) { out.unknown.push(`${file}: job ${j.names[0]} unreadable`); continue; }
      if (j.condition && laterOnly(j.condition, events.get(file))) continue;
      if (/^\s*environment\s*:\s*[&*]|^\s*name\s*:\s*\*/m.test(j.text)) out.unknown.push(`${file}: job ${j.names[0]} names an aliased value`);
      for (const n of j.names) {
        out.checks.add(n.toLowerCase());
        if (j.matrix) out.matrices.add(n.toLowerCase());
        if (/\$\{\{/.test(n) && !n.split(/\$\{\{.*?\}\}/).some(p => p.trim())) out.unknown.push(`${file}: job ${j.names[0]} computes its whole name`);
      }
      const c = workflowCoupling(j.text);
      for (const e of c.environments) out.environments.add(e.toLowerCase());
      out.unknown.push(...c.unknown.filter(u => HIDES_STAGE.test(u)).map(u => `${file}: job ${j.names[0]} ${u.replace(/@\d+$/, '')}`));
      const local = j.uses?.startsWith('./') ? j.uses.slice(2) : null;
      if (local && files[local] === undefined) out.unknown.push(`${file}: ${local} is missing`);
      else if (local) {
        const merged = [...new Set([...(events.get(local) ?? []), ...events.get(file)])];
        if (!todo.includes(local) || merged.length !== events.get(local).length) todo.push(local); // read again under its added events
        events.set(local, merged);
      }
    }
  }
}

const isWorkflow = (n) => /\.ya?ml$/.test(n);
const gitOut = (root, args) => { const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024, env: scrubbedGitEnv() }); return r.status === 0 ? r.stdout : null; };
function workTreeWorkflows(root) {
  let names;
  try { names = readdirSync(join(root, WORKFLOWS)); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  return Object.fromEntries(names.filter(isWorkflow).map(n => [`${WORKFLOWS}/${n}`, readFileSync(join(root, WORKFLOWS, n), 'utf8')]));
}
function committedWorkflows(root, ref) {
  const list = gitOut(root, ['ls-tree', '-z', '--name-only', ref, '--', `${WORKFLOWS}/`]);
  if (list === null) throw coded('stage_availability_unreadable', `the workflows of ${ref} cannot be read`);
  return Object.fromEntries(list.split('\0').filter(isWorkflow).map(p => {
    const text = gitOut(root, ['cat-file', 'blob', `${ref}:${p}`]);
    if (text === null) throw coded('stage_availability_unreadable', `${p} of ${ref} cannot be read`);
    return [p, text];
  }));
}

/** Whether the plan's `check` is the job `name`, a matrix leg of it, or an expansion of its computed name. */
function isCheck(check, name, matrix) {
  if (check === name || (matrix && check.startsWith(`${name} (`))) return true;
  const fixed = name.split(/\$\{\{.*?\}\}/);
  return fixed.length > 1 && fixed.some(p => p.trim()) && new RegExp(`^${fixed.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(check);
}

/**
 * Whether the project makes a deferred stage available in this run, read from BOTH its base commits (merge base and target
 * tip: the change cannot remove a stage to defer it) and its work tree: preflight, init and every SHIP_READY ask again, nothing is stored.
 * A deferral is refused when its stage is `local` (every run executes locally), its stage or environment is an environment a
 * pull-request (or merge-queue) workflow job names, or its check is such a job's id or name. A job conditioned onto a branch,
 * tag or non-pull-request event is a later stage. What those workflows cannot show (a remote reusable workflow, a computed
 * environment, unreadable jobs) is `stage_availability_unknown`, never absent. Returns { code, message } or null.
 * An environment those workflows run that the plan's `stages` omit is `stage_omitted`, deferral or not; a computed, aliased or remote-workflow environment is not shown, so it is not detected as omitted. Bound: workflow files only
 * (no other CI system), and a plan name that matches no workflow name is taken as declared (CI still gates the merge on every check).
 */
export function availabilityRefusal(policy, repoRoot, base = null) {
  const bases = base?.merge_base ? [base.merge_base, base.sha] : ['HEAD']; // a run's base record, else the checkout (preflight, init)
  const local = policy.deferred.filter(d => d.stage.toLowerCase() === 'local').map(d => d.row);
  if (local.length) return { code: 'stage_deferral_invalid', message: `row(s) ${local.join(', ')} defer the local stage: every run executes locally` };
  const seen = { checks: new Set(), matrices: new Set(), environments: new Set(), unknown: [] };
  try {
    for (const ref of new Set(bases.filter(Boolean))) readStages(committedWorkflows(repoRoot, ref), seen);
    readStages(workTreeWorkflows(repoRoot), seen);
  } catch (e) { return { code: 'stage_availability_unreadable', message: e.message }; }
  const has = (set, v) => set.has(v.trim().toLowerCase());
  const present = policy.deferred.filter(d => has(seen.environments, d.stage) || has(seen.environments, d.environment) || [...seen.checks].some(n => isCheck(policy.rows.find(r => r.id === d.row).check.trim().toLowerCase(), n, seen.matrices.has(n))));
  if (present.length) return { code: 'stage_deferral_invalid', message: `row(s) ${present.map(d => `${d.row} (${d.stage})`).join(', ')}: the project's pull-request workflows run this stage or check, so it is verified before merge, never deferred` };
  // ASTF-151: an environment a pull-request job runs is a stage that exists in this run, so the plan must name it (omitting it blocks)
  const omitted = [...seen.environments].filter(e => !/^[*&]/.test(e) && !policy.stages.some(s => s.trim().toLowerCase() === e));
  if (omitted.length) return { code: 'stage_omitted', message: `the project's pull-request workflows run the stage(s) ${omitted.join(', ')}, which the plan's stages leave out: declare them in the plan's stages (CI verifies them before the merge; a change to the approved line needs re-approval)` };
  if (policy.deferred.length && seen.unknown.length) return { code: 'stage_availability_unknown', message: `cannot tell which stages the pull-request workflows run: ${[...new Set(seen.unknown)].join('; ')}` };
  return null;
}

/** The exact repo artifacts a run's risk labels require (a ui run: its own design-parity file, design-parity.md). The
 *  engine counts them inside the Design Contract, so a required artifact never raises out-of-plan-path. labels: Set or array. */
export function requiredArtifacts(labels, ticket) {
  return new Set(labels ?? []).has('ui') ? [`.specs/design-parity/${ticket}.md`] : [];
}

/**
 * The plan-feasibility checks preflight AND init run for a flagged run (refusals thrown as coded errors):
 * - required_artifact_outside_contract: a repository-required artifact (today the design-parity artifact of a `ui` run)
 *   is not declared in `artifacts` (a node never writes under .specs/, so the first reassess would see it outside the
 *   Design Contract: a sticky REAPPROVAL);
 * - proof_runner_missing (review R1 MAJOR-1): no config.testCommands entry at all; the local proof at SHIP_READY needs at
 *   least one command, so such a plan can never ship;
 * - stage_deferral_invalid: a deferred row names a check this run executes (a testCommands entry or a node check);
 * - red_runner_missing: a RED-bearing node for which no legal `gate red` invocation exists, judged by the engine's own
 *   contract (review R2: derived, not re-implemented): `redRunner` picks the runner (formatted only; an evidence entry is
 *   refused by gate red), and `pinnedSpecs` decides which spec set an invocation must carry. Named `{file,name}` pins: ONE
 *   invocation carries exactly the named set, so one eligible runner must name all of them (validateEngineDag refuses a
 *   plain-path pin, ASTF-152). Control-pair specs are named pins of their node (validateEngineDag enforces it). Eligible = what redRunner returns, non-evidence, executable.
 *   "Names" is verbatim argument equality: a NECESSARY condition only, with no selector parser (a directory, glob or
 *   option reach is refused as UNPROVEN). Naming is not execution: an entry that names the specs but runs something else
 *   (`node x.mjs --test spec`) passes here and fails closed at gate red;
 * - runner_not_executable: a testCommands cmd that does not resolve to an executable file;
 * - surface_inventory_incomplete: the existing security-plan path pre-scan (inventoryGaps, L4: path-only) of planned writes.
 * - stage_deferral_invalid / stage_omitted / stage_availability_unknown (ASTF-151): the project runs a deferred stage, runs one the plan leaves out, or cannot show;
 * Returns the full path signal pre-scan so the plan sees each signal its writes will raise.
 */
export function feasibility({ policy, config, nodes, ticket, repoRoot, riskLabels = [], sp = null, block = null, env }) {
  const labels = new Set([...(config.riskLabels ?? []), ...riskLabels, ...nodes.flatMap(n => n.risk ?? [])]);
  const required = requiredArtifacts(labels, ticket);
  const missing = required.filter(a => !policy.artifacts.includes(a));
  if (missing.length) throw coded('required_artifact_outside_contract', `the repository requires ${missing.join(', ')} (design-parity.md, a ui run) but the stage policy does not declare it in artifacts: the first reassess would see it outside the Design Contract (a sticky REAPPROVAL); declare it and re-approve`);
  const tc = config.testCommands ?? {};
  if (!Object.keys(tc).length) throw coded('proof_runner_missing', 'config.testCommands is empty: the local proof at SHIP_READY needs at least one command, so this plan can never ship; declare the proof command and re-approve');
  const inRun = new Set([...Object.keys(tc), ...nodes.flatMap(n => n.checks ?? [])]);
  const runHere = policy.deferred.filter(d => inRun.has(policy.rows.find(r => r.id === d.row).check));
  if (runHere.length) throw coded('stage_deferral_invalid', `deferred row(s) ${runHere.map(d => d.row).join(', ')} name a check this run executes (config.testCommands or a node check): a current-stage control is never deferred`);
  const available = availabilityRefusal(policy, repoRoot);
  if (available) throw coded(available.code, available.message);
  const eligible = Object.keys(tc).map(k => redRunner(config, k)).filter(e => e && e.evidence === undefined && executable(e.cmd, repoRoot, env));
  const names = runnerNames;
  const unreachable = [];
  for (const n of nodes.filter(x => (x.redSpecs ?? []).length)) {
    const named = pinnedSpecs(n); // no input specs: the named set (the Engine's own `gate red` invocation)
    const need = named.specs ? [named.specs] : []; // one invocation, exactly this set
    const missing = need.filter(sp => !eligible.some(e => names(e, sp)));
    if (missing.length || !need.length) unreachable.push(`${n.id} (${(missing.length ? missing : [[]]).map(sp => sp.map(x => x.file).join(' + ') || 'no legal invocation').join('; ')})`);
  }
  if (unreachable.length) throw coded('red_runner_missing', `no legal gate red invocation for node(s) ${unreachable.join('; ')}: no formatted, non-evidence, executable config.testCommands entry names the spec set the engine's RED contract requires (pinnedSpecs) verbatim as arguments (directory, glob and option reach are unproven): a designed harness is needed before approval`);
  const notExec = Object.entries(tc).filter(([, e]) => !executable(e.cmd, repoRoot, env)).map(([k, e]) => `${k} (${e.cmd})`);
  if (notExec.length) throw coded('runner_not_executable', `config.testCommands ${notExec.join(', ')} does not resolve to an executable file`);
  if (!sp) return { signal_prescan: [] };
  const writes = [...new Set(nodes.flatMap(n => n.writes ?? []).filter(w => /.\.[A-Za-z0-9]+$/.test(w.split('/').pop())))].sort();
  const gaps = sp.inventoryGaps({ files: writes, surfacePaths: (block?.surfaces ?? []).map(s => s.path), notSurfaces: (config.notSurfaces ?? []).map(c => c.signal_id) }); // ASTF-199
  if (gaps.length) throw coded('surface_inventory_incomplete', `DAG-written path(s) raise a surface signal but no §3a surface lists them: ${gaps.map(g => `${g.path} (${g.kinds.join(', ')})`).join('; ')}`);
  const by = new Map();
  for (const s of sp.reassessSignals({ paths: writes, c5: true })) by.set(s.path, [...(by.get(s.path) ?? []), s.kind]);
  return { signal_prescan: [...by].map(([path, kinds]) => ({ path, kinds: [...new Set(kinds)].sort() })) };
}

/**
 * The state a flagged run records at init. The approved line itself is RETAINED (`policy_line`), so every later load
 * validates the record against run-owned policy and never reads the caller's plan (a foreign-worktree sweep stays safe).
 * One OPEN obligation per deferred row, keyed by row.
 */
export function initialStage(policy) {
  return { version: 1, policy_line: policy.policy_line, policy_digest: policy.policy_digest, merge_stage: policy.merge_stage, stages: policy.stages,
    artifacts: policy.artifacts,
    obligations: policy.deferred.map(d => ({ row: d.row, check: policy.rows.find(r => r.id === d.row).check, verified_through: policy.merge_stage, deferred_stage: d.stage,
      environment: d.environment, subject: d.subject, required_evidence: d.required_evidence, trigger: d.trigger ?? null, tracker_ref: d.tracker_ref ?? null,
      candidate: null, base: null, generation: null, status: 'open', lineage: [] })) };
}

/** The retained, run-owned stage policy (parsed from S.stage.policy_line; load has already validated the record against it). */
export const retainedStagePolicy = (S) => parseStagePolicy(S.stage.policy_line);

/**
 * At SHIP_READY: bind every obligation to (candidate, base, generation). A different candidate than the bound one RE-BINDS
 * it, keyed by row, with a lineage entry; it stays open (nothing here ever verifies it). Returns the fields SHIP_READY
 * carries: it covers the merge stage only. `generation` is the succession seam (PR-4b: `S.succession.g`); 0 on main.
 * On a same-candidate re-run only `base` and generation move, with no lineage entry, as S.ship_ready.base does.
 */
export function shipStage(S, candidate, base) {
  const st = S.stage, generation = S.succession?.g ?? 0;
  for (const o of st.obligations) {
    if (o.candidate !== null && o.candidate !== candidate)
      o.lineage.push({ from: o.candidate, to: candidate, from_base: o.base, to_base: base ?? null, generation, seq: S.seq });
    o.candidate = candidate; o.base = base ?? null; o.generation = generation;
  }
  return { verified_through: st.merge_stage, obligations_open: st.obligations.map(o => o.row) };
}

const IMMUTABLE = ['row', 'check', 'verified_through', 'deferred_stage', 'environment', 'subject', 'required_evidence', 'trigger', 'tracker_ref'];
const OB_KEYS = [...IMMUTABLE, 'candidate', 'base', 'generation', 'status', 'lineage'].sort().join();
/**
 * On EVERY load, against the RETAINED run-owned line (never the caller's plan): the stage record must be the one that line
 * derives (version, digest, merge stage, stages, artifacts, each obligation's immutable fields, in order), every status is
 * `open` (no Factory path writes another) and lineage is well-formed. Returns a refusal reason, or null. Shape only (D1).
 */
export function stageStateRefusal(S) {
  const st = S.stage;
  if (!isObj(st) || typeof st.policy_line !== 'string') return 'S.stage carries no retained policy line';
  let policy;
  try { policy = parseStagePolicy(st.policy_line); } catch (e) { return `the retained stage policy does not parse (${e.code ?? e.message})`; }
  const want = initialStage(policy);
  if (Object.keys(st).sort().join() !== Object.keys(want).sort().join()) return 'S.stage has missing or extra fields';
  for (const k of ['version', 'policy_line', 'policy_digest', 'merge_stage', 'stages', 'artifacts'])
    if (canon(st[k]) !== canon(want[k])) return `S.stage.${k} is not the retained policy's`;
  if (!Array.isArray(st.obligations) || st.obligations.length !== want.obligations.length) return 'S.stage.obligations is not the approved set (missing or added)';
  for (const [i, o] of st.obligations.entries()) {
    const w = want.obligations[i];
    if (!isObj(o) || Object.keys(o).sort().join() !== OB_KEYS) return `obligation ${i} has missing or extra fields`;
    const edited = IMMUTABLE.filter(k => canon(o[k]) !== canon(w[k]));
    if (edited.length) return `obligation ${w.row}: ${edited.join(', ')} differ(s) from the approved policy`;
    if (o.status !== 'open') return `obligation ${w.row}: status ${J(o.status)}; the Factory never closes an obligation (its tracker follow-up does)`;
    if (!Array.isArray(o.lineage) || !o.lineage.every(l => isObj(l) && str(l.from) && str(l.to))) return `obligation ${w.row}: lineage is malformed`;
  }
  return null;
}

/** verifyBinding (owner commands, which read the owner's plan): the retained line must be exactly the approved narrative's single visible stage line. */
export function stageBindingRefusal(S, narrative) {
  let p;
  try { p = parseStagePolicy(narrative); } catch (e) { return `the approved stage line does not parse (${e.code})`; }
  return p.policy_line === S.stage.policy_line ? null : 'the retained stage policy line is not the approved narrative\'s';
}
