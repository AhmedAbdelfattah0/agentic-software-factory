#!/usr/bin/env node
/**
 * Wave model for ship-ticket (W-1; PLAN-WAVE-FR4-approval-package Part A + addenda 2026-11-23d/e). READ-ONLY.
 *
 * A wave is N independent single-ticket engine runs (N may be 1: `singleManifest`). This module is the PURE model of one wave: the manifest shape and
 * validator, the approval binding check, the per-ticket state derivation from the engine's `status`, and ONE generic
 * readiness/admission core over a node DAG `{ id, deps[], state, owner_required, class, priority, owns[] }` (the wave's ticket
 * DAG is its first instance; a later roadmap graph reuses it). It writes nothing, takes no lock, launches nothing (W-2/W-3/W-4
 * are later units), and imports no engine/gate/carrier module: the CLI reads state only through `run-engine.mjs status`.
 *
 * MANIFEST `.specs/plans/<WAVE-ID>.wave.json`, schema `ship-ticket-wave-v2` (or `-v1`, Manual only: ASTF-154), closed keys:
 *   { schema, wave_id, endpoint:'SHIP_READY', release_mode?:'manual', heavy_slots:positive integer (agreed slots), merge_strategy?, authorized_environment?, width_reason?,
 *     tickets:[{ key, plan, run_id, worktree, branch, deps[], dep_mode:'merged', resources[],
 *                priority?:uint (higher first, default 0), owns?:[repo-relative path], owner_required?:boolean, wave?:label,
 *                dag?:path (ASTF-144: the bound DAG file the supervisor passes to the engine's own `init`, which refuses an unapproved or unbound one),
 *                tracker_sync?:boolean (ASTF-161: false = the task's source has no item to close; `md-`/`req-` keys only; absent = true) }] }
 * `release_mode` is RESERVED (addendum 2026-11-23e): absent means `manual`; only `manual` is accepted in v1.
 * PR-5 adds two optional keys: `merge_strategy` ('owner' | 'automatic', absent = owner) and `width_reason` (one line).
 * PR-5b (S7 Option A) adds the optional `review_routes`: an ORDERED, owner-configured list of generic review routes
 * `{ role, provider, model, budget_ms? }` (role/provider safe ids, model a model id, budget_ms 1000..3600000: an informational duration estimate, never a kill bound, owner D10). It is shape-only
 * here: which provider ids exist is the carrier's adapter lookup, and which roles a supervised wave needs is the supervisor's
 * check (supervisor.mjs: a `second_opinion` route is needed only by a task that owes two reviews, ASTF-139). Bound to approval by the manifest digest like every key.
 * ASTF-173: `primary` routes follow the DAG's strong tier as primary reviewer candidates (a run whose every tier is its builder's model).
 * PR-6a adds `publication` ('none' | 'pull_request', absent = none): whether the owner-approved wave authorizes the supervisor
 * to push each SHIP_READY ticket's branch and open its PR (never merge). Absent keeps the PR-5 owner_publish handoff.
 * DIGEST = sha256 of the manifest FILE BYTES (LF only; CRLF refused). It holds no plan digest (that would be circular).
 * BINDING: each ticket plan's narrative (outside the RUN-STATE block) carries exactly one line `wave: <WAVE-ID> sha256:<digest>`;
 * the ticket's START already binds the narrative (brief.mjs planDigest/startCheck), so no new authority event or START field.
 * ASTF-173 TAKE-OVER (BRD 6.2, 18.7, 23.4): a plan with NO wave line is bound only as an approved run that was executed without the
 * supervisor, taken over IN PLACE (`adoptionProblem`): its START verifies and was approved before RECOVERY_DEFAULTS_CUTOFF (so a plan
 * approved later can never use it), the engine state of that run id exists, the worktree is on the ticket branch, and the manifest adds
 * nothing the START did not approve (no dependency, Owner Merge, no deployment, Manual release). The manifest is then the orchestrator's
 * host configuration (review routes, publication), re-checked at every verify; `publication: pull_request` additionally needs the
 * branch's one open same-repository PR, which the supervisor checks and records on its first tick (supervisor.mjs adoptRecord).
 *
 * ONE APPROVED BATCH (ASTF-142): a manifest holds the WHOLE approved batch under one digest, so every ticket is bound to the one
 * approval. A ticket's optional `wave` is a PRESENTATION label (`waveLabels`): dependencies are validated across the whole batch
 * (an unknown dependency and a cycle are refused wherever the tickets sit) and readiness is computed across the whole batch, so
 * a planning wave is never an execution barrier: only a ticket's declared dependencies delay it.
 *
 * READINESS (WA-13/14/15/17), pure and stateless: `evaluateReadiness` recomputes everything from its input on every call
 * (nothing cached). A node is `ready` only when it is `pending`, every dep is satisfied (MERGED, with its recorded merge result
 * already in the dependent's base, `stacked` (stackedDeps; else `dep_not_stacked`)) and it is not owner_required without `owner_approved`.
 * A code dependency needs its prerequisite actually MERGED into the required base (PO 2026-12-03): SHIP_READY, or a recorded but
 * unmerged Manual SHIPPED (awaiting_owner_merge), never satisfies one, and the former `dep_mode: 'ship_ready'` is refused at
 * validation (`wave_dep_mode_retired`). Deployment is not a dependency. Under Owner Merge a dependent waits until a merge is
 * recorded (the supervisor observing an owner's merge is ASTF-157, not built). `prepared` (stacked) is a distinct
 * state and never satisfies a dep. `planAdmissions` orders ready nodes by priority with a STARVATION BOUND: a node passed over
 * for STARVATION_BOUND admission rounds is promoted ahead of every priority.
 *
 * CLI (exit 0 ok, 2 refused/not ok, 1 usage): wave.mjs verify|status --wave <manifest> [--skills-dir <dir>]
 */
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { validate } from './lib/shape.mjs';
import { isEntrypoint, RISK_EVIDENCE } from './harness.mjs';
import { BEGIN, END, parseRunState } from './run-state.mjs';
import { planDigest, startCheckInRepo } from './brief.mjs';
import { checkShipReady } from './ship-ready-check.mjs';
import { enginePaths } from './lib/run-placement.mjs';
import { redEnvironmentMissing, REDENV_ADVICE, recoveryDefaultsLegacy } from './lib/red-environment.mjs'; // ASTF-135: pure (no engine internals)
import { resolvePinned, isSelf, waveRuntimeChoice, readRegular, ownDigest } from './engine-runtime.mjs'; // ASTF-131; readRegular: the one safe read (ASTF-147)

export const WAVE_SCHEMA = 'ship-ticket-wave-v2';
/** ASTF-154: v1 manifests were approved under the retired per-class scope; they stay valid for Manual only (see validateManifest). */
export const WAVE_SCHEMA_V1 = 'ship-ticket-wave-v1';
export const ENDPOINT = 'SHIP_READY';
export const RELEASE_MODES = Object.freeze(['manual']); // the ONLY accepted value in v1 (addendum 2026-11-23e)
export const DEFAULT_RELEASE_MODE = 'manual';
/**
 * PR-5 (S7a, §7.2/C3): the run-start merge strategy, persisted with the manifest digest and enforced by the supervisor for the
 * whole wave. Optional (absent = 'owner'), so every manifest approved before it keeps its bytes and digest. Under `owner` the
 * supervisor never merges; under `automatic` only the PR-6b merge executor (merge-ops.mjs) merges, and only a ticket with
 * every §7.2 condition holding (ASTF-154: the one choice below, no per-class scope).
 */
export const MERGE_STRATEGIES = Object.freeze(['owner', 'automatic']);
export const DEFAULT_MERGE_STRATEGY = 'owner';
// ---- ASTF-154 (B31): ONE delivery choice, digest-bound like every manifest field ----
/**
 * `merge_strategy` selects `automatic` or Manual (`owner`, the default; Automatic is never inferred).
 * Optional `authorized_environment` limits Automatic Merge coupling to the environment the owner named. The
 * retired per-class `merge_scope` matrix is not a manifest key: the closed schema refuses it (`wave_schema_invalid`), so no
 * manifest can carry a per-class re-approval. Sensitive changes are governed by the repository's native policy.
 * Per ticket `merge_class` (optional, descriptive): { profile: STANDARD|ELEVATED, sensitive: [SENSITIVE_CLASSES members] }. It
 * never gates a merge; merge-ops reads its `migrations` class (with the engine risk labels) for the migration merge order only.
 */
export const SENSITIVE_CLASSES = Object.freeze(['migrations', 'payments', 'rls', 'deployment_prerequisites']);
export const MERGE_PROFILES = Object.freeze(['STANDARD', 'ELEVATED']);
const MERGE_CLASS_SCHEMA = { object: { profile: 'string', sensitive: { arrayOf: 'string' } }, optional: true };
// ---- ASTF-154 end ----
/**
 * PR-6a (S7b publication, §7.2): the run-start publication authorization, digest-bound with the manifest and persisted in the
 * supervisor's wave binding. Optional (absent = 'none'): every manifest approved before it keeps its bytes, digest and the
 * owner_publish handoff. 'pull_request' authorizes push + PR creation for SHIP_READY tickets; it never authorizes a merge.
 */
export const PUBLICATIONS = Object.freeze(['none', 'pull_request']);
export const DEFAULT_PUBLICATION = 'none';
/** `width_reason` (optional): why the wave runs at its heavy_slots width; one line of at most 500 characters. */
export const WIDTH_REASON_MAX = 500;
export const DEP_MODES = Object.freeze(['merged']);
/** ASTF-143 (PO 2026-12-03): accepted by the closed schema only so validation names it (`wave_dep_mode_retired`), never run. */
export const RETIRED_DEP_MODES = Object.freeze(['ship_ready']);
/** PINNED: an eligible node passed over for this many admission rounds is promoted ahead of every priority (WA-15). */
export const STARVATION_BOUND = 4;
export const RESOURCE_PREFIXES = Object.freeze(['port:', 'db:', 'cache:', 'docker:', 'fixture:', 'generator:', 'lock:']);
export const NODE_STATES = Object.freeze(['pending', 'running', 'waiting_owner', 'failed', 'ship_ready', 'merged', 'prepared', 'corrupt']);
export const DECISION_STATES = Object.freeze(['blocked_dep', 'ready', 'running', 'waiting_owner', 'failed', 'ship_ready', 'merged', 'prepared', 'corrupt']);
export const STATUS_SCHEMA = 'ship-ticket-engine-status-v1';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_WAVE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const WAVE_LINE = /^wave: (\S+) (sha256:[0-9a-f]{64})$/;

const TICKET_SCHEMA = { object: {
  key: 'string', plan: 'string', run_id: 'string', worktree: 'string', branch: 'string', deps: { arrayOf: 'string' },
  dep_mode: { enum: [...DEP_MODES, ...RETIRED_DEP_MODES] }, resources: { arrayOf: 'string' },
  risk_evidence: { arrayOf: { object: { kind: 'string', path: 'string' } }, optional: true },
  priority: '?uint', owns: { arrayOf: 'string', optional: true }, owner_required: '?boolean', merge_class: MERGE_CLASS_SCHEMA, wave: '?string', dag: '?string', tracker_sync: '?boolean' } };
/** ASTF-161: only these ids (understand.md "Task sources": a Markdown document, a direct request) have no external item to close. */
export const NO_ITEM_KEY = /^(md|req)-/;
// ASTF-158: the owner-authorized, project-native way to run a deployment that needs an explicit trigger: per environment, one of the
// project's own workflow files (dispatched on the base branch) or one argv command (run at the base tip). Part of the digest-bound
// approved manifest, so it is exactly what the owner authorized; an environment without an entry is only adopted, never triggered.
const DEPLOY_SCHEMA = { object: { environment: 'string', repo: '?string', workflow: '?string', command: { arrayOf: 'string', optional: true } } };
const DEPLOY_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const DEPLOY_WORKFLOW = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;
const ROUTE_SCHEMA = { object: { role: 'string', provider: 'string', model: 'string', budget_ms: '?posint' } };
export const MANIFEST_SCHEMA = { object: {
  schema: { enum: [WAVE_SCHEMA_V1, WAVE_SCHEMA] }, wave_id: 'string', endpoint: { enum: [ENDPOINT] }, release_mode: '?string',
  heavy_slots: 'posint', merge_strategy: '?string', authorized_environment: '?string', width_reason: '?string', review_routes: { arrayOf: ROUTE_SCHEMA, optional: true },
  publication: '?string', deployment: { arrayOf: DEPLOY_SCHEMA, optional: true }, tickets: { arrayOf: TICKET_SCHEMA } } };

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hasDots = (p) => p.split('/').some((s) => s === '' || s === '.' || s === '..');
const unsafeText = (p) => typeof p !== 'string' || p.length === 0 || p.length > 512 || p.includes('\0') || p.includes('\\') || /[\r\n]/.test(p);
/** A repo-relative path: no absolute, no `.`/`..`/empty segment, no leading dash, no NUL, backslash or line break. */
export const safeRelPath = (p) => !unsafeText(p) && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.startsWith('-') && !hasDots(p);
/** Platform-independent: a POSIX root or a drive root (`C:\\` / `C:/`), then non-empty segments with no `.`/`..`, no trailing separator. Never path.normalize (it rewrites `/` on win32). */
const safeWorktree = (p) => {
  if (typeof p !== 'string' || p.length > 512 || p.includes('\0') || /[\r\n]/.test(p)) return false;
  const m = /^(?:\/|[A-Za-z]:[\\/])(.*)$/.exec(p);
  if (!m || m[1] === '') return false;
  return m[1].split(/[\\/]/).every((s) => s !== '' && s !== '.' && s !== '..');
};
const safeBranch = (b) => typeof b === 'string' && BRANCH.test(b) && !b.includes('..') && !b.includes('//') && !b.endsWith('/') && !b.endsWith('.') && !b.endsWith('.lock');
const safeReason = (r) => typeof r === 'string' && r.length > 0 && r.length <= WIDTH_REASON_MAX && !/[\r\n\0]/.test(r);
/** PR-5b: the accepted range of a route's budget_ms, an informational duration ESTIMATE (telemetry only, never a timeout; owner D10). */
export const ROUTE_BUDGET_MS = Object.freeze({ min: 1000, max: 3600000 });
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}$/;
/** Problems of an optional review route list: unsafe role/provider/model, a budget out of range, a duplicate route. */
export function routeProblems(routes) {
  if (routes === undefined) return [];
  const out = [], seen = new Set();
  routes.forEach((r, i) => {
    if (!SAFE_ID.test(r.role) || !SAFE_ID.test(r.provider) || !MODEL.test(r.model)) out.push(`review_routes[${i}]: role and provider must be safe ids and model a model id`);
    if (r.budget_ms !== undefined && (r.budget_ms < ROUTE_BUDGET_MS.min || r.budget_ms > ROUTE_BUDGET_MS.max)) out.push(`review_routes[${i}]: budget_ms must be ${ROUTE_BUDGET_MS.min}..${ROUTE_BUDGET_MS.max}`);
    const k = JSON.stringify([r.role, r.provider, r.model]);
    if (seen.has(k)) out.push(`review_routes[${i}]: route ${r.role} ${r.provider}:${r.model} is listed twice`);
    seen.add(k);
  });
  return out;
}
/** The manifest's review routes of `role`, in their approved order (other roles ignored; absent = none). */
export const reviewRoutesOf = (m, role) => (Array.isArray(m?.review_routes) ? m.review_routes : []).filter((r) => r?.role === role);
/** The manifest's merge strategy (absent = owner). */
/** The problems of a manifest's `deployment` entries: Automatic only, one trigger form per environment, a safe workflow file name or a plain argv. */
function deploymentProblems(m) {
  if (m.deployment === undefined) return [];
  if (m.merge_strategy !== 'automatic') return ['deployment triggers need merge_strategy automatic: Manual Delivery never deploys'];
  const out = [], seen = new Set(), flows = [];
  for (const d of m.deployment) {
    const e = typeof d.environment === 'string' ? d.environment : '';
    if (!e || e.length > 100 || /[\0\r\n]/.test(e)) { out.push('a deployment entry needs a single-line environment'); continue; }
    if (m.authorized_environment !== undefined && e !== m.authorized_environment)
      out.push('deployment trigger is outside the authorized environment');
    const key = `${(d.repo ?? '').toLowerCase()}|${e}`;
    if (seen.has(key)) out.push(`environment ${JSON.stringify(e)} is listed twice`);
    seen.add(key);
    if (d.repo !== undefined && !DEPLOY_REPO.test(d.repo)) out.push(`environment ${JSON.stringify(e)}: repo must be owner/name`);
    if (d.workflow !== undefined) { // pairwise: one workflow file never serves two environments where both apply (an entry without a repository applies to every repository)
      const clash = flows.find((x) => x.workflow === d.workflow && x.environment !== e && (x.repo === undefined || d.repo === undefined || x.repo.toLowerCase() === d.repo.toLowerCase()));
      if (clash) out.push(`workflow ${JSON.stringify(d.workflow)} serves environments ${JSON.stringify(clash.environment)} and ${JSON.stringify(e)} of one repository: its runs could not be told apart`);
      flows.push({ workflow: d.workflow, environment: e, repo: d.repo });
    }
    if ((d.workflow === undefined) === (d.command === undefined)) out.push(`environment ${JSON.stringify(e)} needs exactly one of workflow or command`);
    else if (d.workflow !== undefined && !DEPLOY_WORKFLOW.test(d.workflow)) out.push(`environment ${JSON.stringify(e)}: workflow must be a file name under .github/workflows`);
    else if (d.command !== undefined && !(d.command.length > 0 && d.command.every((a) => typeof a === 'string' && a.length > 0 && a.length <= 500 && !a.includes('\0'))))
      out.push(`environment ${JSON.stringify(e)}: command must be a non-empty argv of plain strings`);
  }
  return out;
}
export const mergeStrategyOf = (m) => m?.merge_strategy ?? DEFAULT_MERGE_STRATEGY;
/** The manifest's publication authorization (absent = none). */
export const publicationOf = (m) => m?.publication ?? DEFAULT_PUBLICATION;
const safeResource = (r) => typeof r === 'string' && RESOURCE_PREFIXES.some((p) => r.startsWith(p) && /^[A-Za-z0-9._/-]{1,100}$/.test(r.slice(p.length).replace(/:R$/, ''))); // ASTF-179: a trailing :R is a shared read

/** A DAG resource name as a claimable one: the DAG admits characters and lengths a claim name does not (`cache:@scope/pkg`). The same
 *  name always maps the same way, so two runs that declare it still exclude each other; two names mapping together only wait. */
const claimName = (r) => String(r).replace(/^([a-z]+:)(.*?)(:R)?$/s, (_, prefix, name, read = '') => prefix + name.replace(/[^A-Za-z0-9._/-]/g, '_').slice(0, 100) + read);

// ---- manifest ---------------------------------------------------------------------------------------------------
/** Digest of the manifest file text: `sha256:<hex>` over the bytes. Throws `wave_manifest_crlf` on a CR (no normalisation: the bytes are what was approved). */
export function manifestDigest(text) {
  if (typeof text !== 'string') throw Object.assign(new Error('manifest text must be a string'), { code: 'wave_manifest_unreadable' });
  if (text.includes('\r')) throw Object.assign(new Error('wave manifest must use LF line ends only'), { code: 'wave_manifest_crlf' });
  return `sha256:${sha256(text)}`;
}

/** Parse manifest text: { ok, manifest, digest, problems }. Never throws. */
export function parseManifest(text) {
  let digest;
  try { digest = manifestDigest(text); } catch (e) { return { ok: false, manifest: null, digest: null, problems: [{ code: e.code ?? 'wave_manifest_unreadable', detail: e.message }] }; }
  let manifest;
  try { manifest = JSON.parse(text); } catch { return { ok: false, manifest: null, digest, problems: [{ code: 'wave_manifest_unreadable', detail: 'not valid JSON' }] }; }
  const v = validateManifest(manifest);
  return { ok: v.ok, manifest, digest, problems: v.problems };
}

/** Closed-schema + semantic validation. Returns { ok, problems: [{ code, ticket?, detail }] }; codes in MANIFEST_CODES. */
export function validateManifest(m) {
  const problems = [];
  const add = (code, detail, ticket) => problems.push({ code, ...(ticket ? { ticket } : {}), detail });
  const shaped = validate(m, MANIFEST_SCHEMA);
  if (!shaped.ok) {
    for (const p of shaped.problems) add('wave_schema_invalid', `${p.code} at ${p.path === '' ? '(root)' : p.path}`);
    return { ok: false, problems };
  }
  if (!SAFE_WAVE_ID.test(m.wave_id)) add('wave_id_invalid', 'wave_id must be a safe id');
  if (m.release_mode !== undefined && !RELEASE_MODES.includes(m.release_mode)) add('release_mode_unsupported', `release_mode ${JSON.stringify(m.release_mode)} is reserved; only ${RELEASE_MODES.join(', ')} is accepted in v1`);
  if (m.merge_strategy !== undefined && !MERGE_STRATEGIES.includes(m.merge_strategy)) add('wave_merge_strategy_invalid', `merge_strategy must be one of ${MERGE_STRATEGIES.join(', ')}`);
  if (m.authorized_environment !== undefined) {
    const env = m.authorized_environment;
    if (m.merge_strategy !== 'automatic' || !env || env !== env.trim() || env.length > 100 || /[\0\r\n]/.test(env))
      add('wave_merge_strategy_invalid', 'authorized_environment requires automatic delivery and a single-line environment name');
  }
  // ASTF-154: under v1, `automatic` without a scope covered nothing; the same bytes must never gain merge authority on resume, so
  // Automatic needs a v2 manifest (new bytes, new digest, a fresh approval). A v1 Manual manifest keeps its bytes and digest.
  if (m.merge_strategy === 'automatic' && m.schema !== WAVE_SCHEMA) add('wave_delivery_reapproval', `merge_strategy automatic was approved under the retired per-class scope of ${WAVE_SCHEMA_V1}: re-approve it as a ${WAVE_SCHEMA} manifest`);
  if (m.publication !== undefined && !PUBLICATIONS.includes(m.publication)) add('wave_publication_invalid', `publication must be one of ${PUBLICATIONS.join(', ')}`);
  if (m.width_reason !== undefined && !safeReason(m.width_reason)) add('wave_width_reason_invalid', `width_reason must be one line of 1..${WIDTH_REASON_MAX} characters`);
  for (const p of routeProblems(m.review_routes)) add('wave_review_routes_invalid', p);
  for (const p of deploymentProblems(m)) add('wave_deployment_invalid', p);
  if (m.tickets.length === 0) add('wave_empty', 'a wave needs at least one ticket');
  const keys = new Set(), dupKeys = new Set();
  for (const t of m.tickets) { if (keys.has(t.key)) dupKeys.add(t.key); keys.add(t.key); }
  for (const k of dupKeys) add('wave_ticket_duplicate', `ticket ${k} is listed twice`, k);
  const seen = { worktree: new Map(), branch: new Map() };
  for (const t of m.tickets) {
    const tk = t.key;
    if (!SAFE_ID.test(tk)) add('wave_key_invalid', 'ticket key must be a safe id', String(tk));
    if (!SAFE_ID.test(t.run_id)) add('wave_run_id_invalid', 'run_id must be a safe id', tk);
    // ASTF-161: a tracker item (Jira, Azure DevOps, GitHub) can never be left unclosed by this field
    if (t.tracker_sync === false && !NO_ITEM_KEY.test(tk)) add('wave_tracker_sync_invalid', 'tracker_sync false is only for a task with no external item: a md- (Markdown document) or req- (direct request) key', tk);
    if (RETIRED_DEP_MODES.includes(t.dep_mode)) add('wave_dep_mode_retired', `dep_mode ${t.dep_mode} is retired: a code dependency needs its prerequisite MERGED into the required base, never SHIP_READY or an unmerged SHIPPED (PO 2026-12-03); declare dep_mode merged`, tk);
    if (t.wave !== undefined && !SAFE_WAVE_ID.test(t.wave)) add('wave_label_invalid', 'wave (a presentation label) must be a safe id', tk);
    if (t.dag !== undefined && t.dag !== null && (!safeRelPath(t.dag) || !t.dag.endsWith('.json'))) add('wave_path_unsafe', `dag ${JSON.stringify(t.dag)} must be a safe repo-relative .json path (inside the worktree, like the plan)`, tk); // ASTF-144: the bound DAG init is given
    if (!safeRelPath(t.plan) || !t.plan.endsWith('.md')) add('wave_path_unsafe', `plan ${JSON.stringify(t.plan)} must be a safe repo-relative .md path`, tk);
    if (!safeWorktree(t.worktree)) add('wave_path_unsafe', `worktree ${JSON.stringify(t.worktree)} must be an absolute POSIX or drive path with no empty, . or .. segment`, tk);
    if (!safeBranch(t.branch)) add('wave_branch_invalid', `branch ${JSON.stringify(t.branch)} is not a safe branch name`, tk);
    const kinds = new Set();
    for (const e of t.risk_evidence ?? []) {
      if (!safeRelPath(e.path)) add('wave_path_unsafe', 'risk evidence must name a repo-relative path', tk);
      if (kinds.has(e.kind) || e.kind.endsWith('-spec') || !Object.values(RISK_EVIDENCE).flat().includes(e.kind))
        add('wave_schema_invalid', 'name each non-spec risk evidence kind once (specs come from the DAG)', tk);
      kinds.add(e.kind);
    }
    for (const o of t.owns ?? []) if (!safeRelPath(o)) add('wave_path_unsafe', `owns ${JSON.stringify(o)} must be a safe repo-relative path`, tk);
    if (t.merge_class !== undefined && (!MERGE_PROFILES.includes(t.merge_class.profile) || !t.merge_class.sensitive.every((c) => SENSITIVE_CLASSES.includes(c))
      || new Set(t.merge_class.sensitive).size !== t.merge_class.sensitive.length)) add('wave_merge_class_invalid', `merge_class needs profile ${MERGE_PROFILES.join('|')} and distinct sensitive classes of ${SENSITIVE_CLASSES.join(', ')}`, tk);
    for (const r of t.resources) if (!safeResource(r)) add('wave_resource_invalid', `resource ${JSON.stringify(r)} must be <prefix>:<name> with a prefix of ${RESOURCE_PREFIXES.join(' ')}`, tk);
    if (new Set(t.deps).size !== t.deps.length) add('wave_dep_duplicate', 'a dependency is listed twice', tk);
    for (const d of t.deps) {
      if (d === tk) add('wave_cycle', `${tk} depends on itself`, tk);
      else if (!keys.has(d)) add('wave_dep_unknown', `dependency ${JSON.stringify(d)} is not a ticket of this approved batch (one manifest holds the whole batch; a wave is only a ticket's label)`, tk);
    }
    // sharing a branch or worktree is the sibling-stack shape: not supported in an autonomous wave (OD-P3)
    for (const f of ['worktree', 'branch']) {
      const prior = seen[f].get(t[f]);
      if (prior !== undefined) add('wave_stack_unsupported', `${tk} and ${prior} share ${f} ${JSON.stringify(t[f])}`, tk); else seen[f].set(t[f], tk);
    }
  }
  const cycle = findCycle(m.tickets.map((t) => ({ id: t.key, deps: t.deps.filter((d) => keys.has(d) && d !== t.key) })));
  if (cycle) add('wave_cycle', `dependency cycle: ${cycle.join(' -> ')}`);
  return { ok: problems.length === 0, problems };
}
export const MANIFEST_CODES = Object.freeze(['wave_manifest_crlf', 'wave_manifest_unreadable', 'wave_schema_invalid', 'wave_id_invalid', 'release_mode_unsupported',
  'wave_empty', 'wave_ticket_duplicate', 'wave_key_invalid', 'wave_run_id_invalid', 'wave_path_unsafe', 'wave_branch_invalid', 'wave_resource_invalid', 'wave_dep_duplicate',
  'wave_cycle', 'wave_dep_unknown', 'wave_stack_unsupported', 'wave_merge_strategy_invalid', 'wave_width_reason_invalid', 'wave_review_routes_invalid', 'wave_deployment_invalid', 'wave_merge_class_invalid',
  'wave_publication_invalid', 'wave_delivery_reapproval', 'wave_label_invalid', 'wave_dep_mode_retired']);

/** The first dependency cycle of `{id, deps}` nodes as an id path ending where it started, or null. Iterative; unknown deps are ignored. */
export function findCycle(nodes) {
  const by = new Map(nodes.map((n) => [n.id, n]));
  const colour = new Map(); // 1 = on stack, 2 = done
  for (const root of nodes) {
    if (colour.get(root.id)) continue;
    const stack = [{ id: root.id, i: 0 }];
    colour.set(root.id, 1);
    while (stack.length) {
      const top = stack.at(-1), deps = by.get(top.id).deps;
      if (top.i >= deps.length) { colour.set(top.id, 2); stack.pop(); continue; }
      const d = deps[top.i++];
      if (!by.has(d)) continue;
      if (colour.get(d) === 1) { const at = stack.findIndex((s) => s.id === d); return [...stack.slice(at).map((s) => s.id), d]; }
      if (!colour.get(d)) { colour.set(d, 1); stack.push({ id: d, i: 0 }); }
    }
  }
  return null;
}

// ---- binding (A2) -------------------------------------------------------------------------------------------------
/** The plan narrative: the text with everything between the RUN-STATE markers removed (markers kept), or the text itself without a block. */
export function narrativeOf(planText) {
  const b = planText.indexOf(BEGIN), e = planText.indexOf(END);
  return b >= 0 && e > b ? planText.slice(0, b + BEGIN.length) + planText.slice(e) : planText;
}

/** The `wave:` lines of a plan narrative: [{ wave_id, digest }] for every well-formed one, plus the count of malformed `wave:` lines. */
export function waveLines(planText) {
  const out = []; let malformed = 0;
  for (const line of narrativeOf(planText).split('\n')) {
    if (!/^wave:/.test(line)) continue;
    const m = WAVE_LINE.exec(line);
    if (m) out.push({ wave_id: m[1], digest: m[2] }); else malformed += 1;
  }
  return { lines: out, malformed };
}

/**
 * Binding of ONE ticket plan to the approved manifest: exactly one `wave: <ID> sha256:<digest>` line equal to the manifest, and the
 * ticket's own START verified by the existing brief.mjs check. { ok, reason } with reason one of wave_line_missing, wave_line_duplicate,
 * wave_line_malformed, wave_id_mismatch, wave_digest_mismatch, start_check_failed:<codes>, plan_invalid.
 */
export function checkPlanBinding(planText, { waveId, digest, runId, now, repo, adopt = null }) {
  const { lines, malformed } = waveLines(planText);
  if (malformed) return { ok: false, reason: 'wave_line_malformed' };
  if (lines.length === 0) return adopt ? adoptBinding(planText, { runId, now, repo, adopt }) : { ok: false, reason: 'wave_line_missing' };
  if (lines.length > 1) return { ok: false, reason: 'wave_line_duplicate' };
  if (lines[0].wave_id !== waveId) return { ok: false, reason: 'wave_id_mismatch' };
  if (lines[0].digest !== digest) return { ok: false, reason: 'wave_digest_mismatch' };
  let sc;
  try { sc = startCheckInRepo(planText, { runId, now, repo }); } catch (e) { return { ok: false, reason: String(e.message).startsWith('plan_invalid') ? 'plan_invalid' : 'start_check_failed:' + e.message }; }
  if (!sc.ok) return { ok: false, reason: 'start_check_failed:' + sc.errors.map((x) => x.code).join(',') };
  return { ok: true, reason: null, plan_digest: sc.digest };
}

/**
 * ASTF-173: why a listed ticket whose plan has NO wave line cannot be taken over as an approved run executed without the supervisor, or
 * null. Pure: `facts` are read by verifyWave (`adoptFacts`). Every condition keeps the manifest from adding authority the START did not
 * give: Automatic Merge, a deployment or a dependency would be new delivery decisions, so such a manifest needs a wave line (approval).
 */
export function adoptionProblem({ manifest, ticket, start, facts }) {
  if (!recoveryDefaultsLegacy(start)) return 'adopt_start_after_cutoff';
  if (facts?.state_run_id !== ticket.run_id) return facts?.state_run_id ? 'adopt_state_run_mismatch' : 'adopt_state_missing';
  if (facts?.head_branch !== ticket.branch) return 'adopt_worktree_branch';
  if (ticket.deps.length) return 'adopt_dependencies';
  if (mergeStrategyOf(manifest) !== DEFAULT_MERGE_STRATEGY) return 'adopt_merge_strategy';
  if ((manifest.deployment ?? []).length) return 'adopt_deployment';
  if ((manifest.release_mode ?? DEFAULT_RELEASE_MODE) !== DEFAULT_RELEASE_MODE) return 'adopt_release_mode';
  return null;
}
/** The binding of a take-over: the START verifies like any binding, then adoptionProblem; -> { ok, adopted: true } | { ok: false, reason: 'wave_line_missing', not_adoptable }. */
function adoptBinding(planText, { runId, now, repo, adopt }) {
  const missing = (why) => ({ ok: false, reason: 'wave_line_missing', not_adoptable: why });
  let sc;
  try { sc = startCheckInRepo(planText, { runId, now, repo }); } catch (e) { return missing(String(e.message).startsWith('plan_invalid') ? 'plan_invalid' : 'start_check_failed'); }
  if (!sc.ok) return missing('start_check_failed:' + sc.errors.map((x) => x.code).join(','));
  const start = parseRunState(planText)?.events.filter((e) => e.event === 'START' && e.run_id === runId).at(-1); // the START startCheck verified (the last of the run)
  const why = adoptionProblem({ ...adopt, start });
  return why ? missing(why) : { ok: true, reason: null, plan_digest: sc.digest, adopted: true };
}

/** ASTF-173: the facts adoptionProblem reads for ticket `t` (read-only): the run id of its engine state and the worktree's branch. */
export function adoptFacts(t) {
  let state_run_id = null, head_branch = null;
  if (existsSync(t.worktree)) {
    const P = enginePath(t.worktree, t.key, 'state.json');
    if (typeof P === 'string' && existsSync(P)) { try { state_run_id = JSON.parse(readRegular(P))?.run_id ?? null; } catch { state_run_id = null; } }
    const on = git(t.worktree, ['symbolic-ref', '-q', 'HEAD']);
    if (on.status === 0 && on.stdout.trim().startsWith('refs/heads/') && topLevelProblem(t.worktree) === null) head_branch = on.stdout.trim().slice('refs/heads/'.length);
  }
  return { state_run_id, head_branch };
}

/**
 * Whole-wave binding: `plans` maps ticket key -> plan text (null/undefined = unreadable), `unlisted` is the text of other plans found
 * next to the wave (a plan claiming this wave that the manifest does not list is refused). Returns { ok, code: null|'wave_unapproved', tickets: {key: {ok, reason}}, unlisted: [name...] }.
 */
export function checkBinding(manifest, digest, plans, { unlisted = {}, now, facts = {} } = {}) {
  const tickets = {};
  for (const t of manifest.tickets) {
    const text = plans[t.key];
    // ASTF-173: only a LISTED ticket's own plan may be taken over without a wave line (`facts` given); a copy never is (sameTicketPlan)
    const adopt = facts[t.key] ? { manifest, ticket: t, facts: facts[t.key] } : null;
    tickets[t.key] = typeof text === 'string' ? checkPlanBinding(text, { waveId: manifest.wave_id, digest, runId: t.run_id, now, repo: t.worktree, adopt }) : { ok: false, reason: 'plan_unreadable' };
  }
  const claimed = Object.entries(unlisted).filter(([, text]) => typeof text === 'string' && waveLines(text).lines.some((l) => l.wave_id === manifest.wave_id)).map(([name]) => name);
  const ok = Object.values(tickets).every((x) => x.ok) && claimed.length === 0;
  return { ok, code: ok ? null : 'wave_unapproved', tickets, unlisted: claimed };
}

// ---- per-ticket state from the engine status (read-only) ----------------------------------------------------------------
const FAILED_CODES = new Set(['node_failed', 'repair_failed']);
/**
 * ASTF-216 (BRD 7.3, 7.4, 21.5, 21.6): the judgment codes the judgment-code table (execution-harness.md "Who takes a judgment point")
 * sends to the OWNER, plus the binding check's codes (engine-accepted.mjs BINDING, verifyBinding: an approval or security change of
 * the approved plan) and `retry_unauthorized` (an untrusted RETRY line, like `authority_untrusted`). A security refusal the table does
 * not list as the Factory's is the owner's too (`ownerJudgment`). Every other judgment code is the Factory's: its ticket is stepped.
 * Private (a Set cannot be frozen): `ownerJudgment` is the only reader.
 */
const OWNER_JUDGMENTS = new Set(['deviation_outside_objective', 'objective_mismatch', 'actor_untrusted', 'deviation_path_protected',
  'deviation_unsupported', 'stale_candidate', 'repair_unauthorized', 'retry_unauthorized', 'run_mismatch', 'approval_mismatch', 'dag_mismatch',
  'authority_untrusted', 'run_state_malformed', 'security_policy_required', 'security_reapproval', 'stage_policy_mismatch', 'security_no_progress',
  'host_claims_state_missing', 'addendum_conflict', 'plan_block_missing', 'plan_block_invalid', 'adopt_red_missing', 'adopt_red_unverified', 'billing_unverified']);
/** The security codes the table gives the Factory (ASTF-134, ASTF-165); any other `security_*` code is a security refusal: the owner's. */
const FACTORY_SECURITY = new Set(['security_rows_missing', 'security_rows_unbacked', 'security_omission_open', 'security_unjudged', 'security_check_missing', 'security_check_unproven']);
/** Whether a judgment code is the owner's (a code that is not a string is never taken for the Factory's). */
export const ownerJudgment = (code) => typeof code !== 'string' || OWNER_JUDGMENTS.has(code) || (code.startsWith('security_') && !FACTORY_SECURITY.has(code));
const RUNNING_NODE = new Set(['running', 'launching', 'launched']);

/**
 * Per-ticket state from ONE engine `status` view, no lock, no state file read. `ctx`: { status: parsed status | null, statusError: null|'no_state'|<code>,
 * shipReady: null|'verified'|'unverified' (a RUN-STATE SHIP_READY event; verified = matched by an engine GATE ship-ready line), runId, workspace: null|[problem codes] }.
 * Returns { state: NODE_STATES, reason }. Order is fail-closed: a defect is `corrupt` before anything else.
 * (S-14a `next_action` is honoured only for owner === 'human' until that schema is pinned.)
 */
export function deriveTicketState({ status = null, statusError = null, shipReady = null, runId = null, workspace = null, gateRan = false, workAlive = null } = {}) {
  if (statusError === 'no_state') return workspace?.length ? { state: 'corrupt', reason: workspace[0] } : { state: 'pending', reason: 'not_started' };
  if (statusError) return { state: 'corrupt', reason: `status_${statusError}` };
  if (status === null || typeof status !== 'object' || Array.isArray(status)) return { state: 'corrupt', reason: 'status_unreadable' };
  if (status.schema !== STATUS_SCHEMA) return { state: 'corrupt', reason: 'status_schema_unknown' };
  if (runId !== null && status.run_id !== runId) return { state: 'corrupt', reason: 'status_run_id_mismatch' };
  if (!Array.isArray(status.judgments) || typeof status.nodes !== 'object' || status.nodes === null || !Array.isArray(status.repairs)) return { state: 'corrupt', reason: 'status_shape_invalid' };
  // ASTF-137: a terminal unit review is stepped like a terminal final review (the engine's `next` names its RCA, its release or the RETRY authority
  // request), so its computed judgment alone does not park the ticket
  const codes = status.judgments.map((j) => j?.code).filter((c) => typeof c === 'string' && c !== 'unit_review_terminal');
  // ASTF-143: a node or repair still running is reported beside any other state (`work_live`), so a failed or waiting run whose
  // sibling worker still runs keeps its task slot and its `owns` until that work ends
  const recorded = Object.values(status.nodes).some((n) => RUNNING_NODE.has(n?.state)) || status.repairs.some((r) => r?.state === 'running');
  // `workAlive` false: every attempt the engine records as live has a process group proven gone (a SIGKILL, an OOM kill): the record
  // is stale, nothing resumes it by itself, and it holds no task slot (`work_lost`: the owner resumes or reconciles the run)
  const live = recorded && workAlive !== false;
  const withLive = (r) => (live ? { ...r, work_live: true } : r);
  // ASTF-133: a run stopped only by nodes whose builders asked for exact paths (status.deviation_requests) is resumable: the supervisor
  // records the factory deviation (stepTicket) instead of parking it as failed
  // ASTF-216 (E5): an owner stop the status names (an owner-class judgment, an untrusted authority line, a human next action) is checked
  // BEFORE every resumable shortcut below: none of them steps a ticket past it
  // ASTF-216 (E2): a REAPPROVAL latch whose whole basis is out-of-plan paths is the Factory's deviation request (engine-deviation.mjs deviationRequests)
  const latchAsked = Array.isArray(status.deviation_requests) && status.deviation_requests.some((q) => q?.cause === 'out_of_plan_path');
  const ownerStop = codes.some((c) => ownerJudgment(c) && !(c === 'security_reapproval' && latchAsked)) || (Array.isArray(status.authority_untrusted) && status.authority_untrusted.length > 0) || status.next_action?.owner === 'human';
  const asked = new Set((Array.isArray(status.deviation_requests) ? status.deviation_requests : []).map((q) => q?.node).filter((x) => typeof x === 'string'));
  if (!ownerStop && asked.size && status.judgments.every((j) => asked.has(j?.node))) return withLive({ state: 'pending', reason: 'deviation_requested' });
  // ASTF-203: a run stopped only by unit checks that failed on their still-bound work (the nodes failed by that check alone) is resumable:
  // the supervisor records the factory correction (stepTicket unitCheckStep) instead of parking it as failed
  const checked = new Set(status.judgments.filter((j) => j?.code === 'unit_check_failed' && status.units?.[j.node]?.state === 'failed').map((j) => j.node));
  const members = new Set([...checked].flatMap((u) => (Array.isArray(status.units[u].nodes) ? status.units[u].nodes : [])));
  if (!ownerStop && status.judgments.some((j) => j?.code === 'node_failed') && status.judgments.every((j) => (j?.code === 'unit_check_failed' && checked.has(j.node)) || (j?.code === 'node_failed' && members.has(j.node))))
    return withLive({ state: 'pending', reason: 'unit_check_failed' });
  // ASTF-210/216 (BRD 17.3, 17.4, 21.5, 21.6): a run stopped only by Factory-class judgments (no owner-class code among them) is
  // resumable: the supervisor steps it (re-arms a failed node while its retries make progress, stepTicket rearmStep; a code no step
  // consumes is parked, recomputed every tick) instead of parking the ticket for the owner
  // (E5: never past an owner stop, ownerStop above)
  if (codes.length && !ownerStop) return withLive({ state: 'pending', reason: codes[0] });
  const failed = codes.find((c) => FAILED_CODES.has(c));
  if (failed) return withLive({ state: 'failed', reason: failed });
  if (codes.length) return withLive({ state: 'waiting_owner', reason: codes.find(ownerJudgment) ?? codes[0] });
  if (status.next_action?.owner === 'human') return withLive({ state: 'waiting_owner', reason: String(status.next_action.code ?? 'owner_action') });
  if (Array.isArray(status.authority_untrusted) && status.authority_untrusted.length) return withLive({ state: 'waiting_owner', reason: 'authority_untrusted' });
  if (shipReady === 'unverified') return withLive({ state: 'corrupt', reason: 'ship_ready_unverified' });
  if (shipReady === 'verified') return withLive({ state: 'ship_ready', reason: 'ship_ready' });
  if (live) return { state: 'running', reason: 'work_live' };
  if (recorded) return { state: 'waiting_owner', reason: 'work_lost' };
  // ASTF-189: an `init`ed run nothing ever acted on (no node attempt, every node pending or cancelled, no repair, no gate event) is `initialized`, not
  // `resumable`: `wave status`, which has no supervisor journal, can still tell that its base was never used (baseGated)
  if (gateRan !== true && Object.values(status.nodes).every((n) => (n?.state === 'pending' || n?.state === 'cancelled') && !(n?.attempts > 0))
    && status.repairs.length === 0) return gateRan === null ? { state: 'corrupt', reason: 'state_events_unreadable' } : { state: 'pending', reason: 'initialized' };
  return { state: 'pending', reason: 'resumable' };
}

// ---- generic readiness core (WA-13/14/15/17) ---------------------------------------------------------------------------
const bad = (message) => Object.assign(new TypeError(message), { code: 'readiness_input_invalid' });
function normaliseNodes(nodes) {
  if (!Array.isArray(nodes)) throw bad('nodes must be an array');
  const ids = new Set();
  return nodes.map((n, order) => {
    if (n === null || typeof n !== 'object' || typeof n.id !== 'string' || !n.id) throw bad(`node ${order} has no id`);
    if (ids.has(n.id)) throw bad(`duplicate node id ${n.id}`);
    ids.add(n.id);
    if (!NODE_STATES.includes(n.state)) throw bad(`node ${n.id} has unknown state ${JSON.stringify(n.state)}`);
    if (!Array.isArray(n.deps) || n.deps.some((d) => typeof d !== 'string')) throw bad(`node ${n.id} deps must be an array of ids`);
    const priority = n.priority ?? 0;
    if (!Number.isSafeInteger(priority)) throw bad(`node ${n.id} priority must be an integer`);
    if (n.stacked !== undefined && (!Array.isArray(n.stacked) || n.stacked.some((d) => typeof d !== 'string'))) throw bad(`node ${n.id} stacked must be an array of ids`);
    return { id: n.id, deps: n.deps, state: n.state, dep_mode: 'merged', owner_required: n.owner_required === true, owner_approved: n.owner_approved === true,
      class: n.class === 'light' ? 'light' : 'heavy', priority, owns: Array.isArray(n.owns) ? n.owns : [], stacked: new Set(n.stacked ?? []), order };
  });
}

/**
 * Pure readiness over a node DAG. Returns { decisions: { id: { state, reason, blockers[] } }, ready: [id...] } with `ready` unordered by priority
 * (see `planAdmissions`). Reads ONLY its argument; every call recomputes (WA-14). States: blocked_dep | ready | running | waiting_owner | failed |
 * ship_ready | merged | prepared | corrupt. A node is `ready` only when pending, every dep MERGED (and stacked), and not owner-gated (WA-17).
 */
export function evaluateReadiness(rawNodes) {
  const nodes = normaliseNodes(rawNodes), by = new Map(nodes.map((n) => [n.id, n]));
  const decisions = {}, ready = [];
  for (const n of nodes) {
    if (n.state !== 'pending') { decisions[n.id] = { state: n.state, reason: n.state, blockers: [] }; continue; }
    const blockers = [];
    for (const d of n.deps) {
      const dep = by.get(d);
      const held = dep && dep.state === 'merged'; // only a merge satisfies a code dependency (SHIP_READY never does)
      if (!held || !n.stacked.has(d)) blockers.push({ id: d, state: dep ? dep.state : 'unknown', ...(held ? { reason: 'dep_not_stacked' } : {}) });
    }
    if (blockers.length) decisions[n.id] = { state: 'blocked_dep', reason: blockers.some((b) => b.state === 'unknown') ? 'dep_unknown'
      : blockers.every((b) => b.reason === 'dep_not_stacked') ? 'dep_not_stacked' : 'dep_not_satisfied', blockers };
    else if (n.owner_required && !n.owner_approved) decisions[n.id] = { state: 'waiting_owner', reason: 'owner_required', blockers: [] };
    else { decisions[n.id] = { state: 'ready', reason: 'eligible', blockers: [] }; ready.push(n.id); }
  }
  return { decisions, ready };
}

/** Admission order: aged (passed over >= STARVATION_BOUND rounds) first by age, then priority (higher first), then input order. */
export function admissionOrder(rawNodes, readyIds, skips = {}) {
  const nodes = normaliseNodes(rawNodes), by = new Map(nodes.map((n) => [n.id, n]));
  const skipOf = (id) => (Number.isSafeInteger(skips[id]) && skips[id] > 0 ? skips[id] : 0);
  return [...readyIds].sort((a, b) => {
    const na = by.get(a), nb = by.get(b), aa = skipOf(a) >= STARVATION_BOUND, ab = skipOf(b) >= STARVATION_BOUND;
    if (aa !== ab) return aa ? -1 : 1;
    if (aa && skipOf(a) !== skipOf(b)) return skipOf(b) - skipOf(a);
    return nb.priority - na.priority || na.order - nb.order;
  });
}

/**
 * One admission round: { admit: [id...] (in order), held: [{ id, reason }], skips } where reason is held_slot (every agreed task
 * slot is taken) or held_reservation (its `owns` overlaps a running or already admitted node). `capacity`: { heavy: the agreed
 * slots }. `exclude`: ready ids this round must not admit (the supervisor's later rounds of one tick: already stepped).
 * `occupied`: ids that hold a slot (and their `owns`) whatever their state.
 * ASTF-129: no host reading holds a round; a legacy `capacity.hold` is ignored.
 * `skips` in -> `skips` out: a ready node passed over in a round that admitted someone else gains one; an admitted or no-longer-ready node is dropped. Light nodes need no slot.
 */
export function planAdmissions(rawNodes, { capacity, skips = {}, exclude = [], occupied = [] } = {}) {
  const nodes = normaliseNodes(rawNodes), by = new Map(nodes.map((n) => [n.id, n]));
  const out = new Set(exclude);
  const ready = evaluateReadiness(rawNodes).ready.filter((id) => !out.has(id));
  const slots = Number.isSafeInteger(capacity?.heavy) ? capacity.heavy : 0;
  const held = [], admit = [];
  const order = admissionOrder(rawNodes, ready, skips);
  // `occupied`: ids holding a slot whatever their state reads (the supervisor's reservations and live work, ASTF-143); a node's
  // state still decides only readiness
  const busy = nodes.filter((n) => n.state === 'running' || occupied.includes(n.id));
  let heavyBusy = busy.filter((n) => n.class === 'heavy').length;
  const owned = busy.flatMap((n) => n.owns);
  for (const id of order) {
    const n = by.get(id);
    if (n.owns.some((o) => owned.some((p) => ownsOverlap(o, p)))) { held.push({ id, reason: 'held_reservation' }); continue; }
    if (n.class === 'heavy' && heavyBusy >= slots) { held.push({ id, reason: 'held_slot' }); continue; }
    if (n.class === 'heavy') heavyBusy += 1;
    owned.push(...n.owns);
    admit.push(id);
  }
  const next = {};
  for (const h of held) next[h.id] = (skips[h.id] > 0 ? skips[h.id] : 0) + (admit.length ? 1 : 0);
  return { admit, held, skips: next };
}
/** Two owned paths conflict when equal or when one contains the other (`src` and `src/a.txt`); compared by path segment, case
 * folded (a case-insensitive filesystem makes `SRC` and `src` one path; folding errs toward holding). */
export function ownsOverlap(a, b) {
  const seg = (p) => String(p).normalize('NFD').toUpperCase().toLowerCase().split('/').filter((s) => s !== '' && s !== '.'); // ς/σ/Σ and composed/decomposed alike
  const x = seg(a), y = seg(b), n = Math.min(x.length, y.length);
  return x.slice(0, n).every((s, i) => s === y[i]);
}
const pick = (obj, keep) => Object.fromEntries(Object.entries(obj).filter(([k]) => keep.has(k)));

/** Wave verdict (WA-11 input): COMPLETE only when every ticket is ship_ready/merged; prepared, failed and abandoned never count. */
export function waveVerdict(decisions) {
  const states = Object.values(decisions).map((d) => d.state);
  if (states.length > 0 && states.every((s) => s === 'ship_ready' || s === 'merged')) return 'COMPLETE';
  return 'INCOMPLETE';
}

// ---- IO (read-only) ----------------------------------------------------------------------------------------------------
// ambient GIT_* variables (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE ...) would point a read at another repository; replace refs would rewrite ancestry
const gitEnv = () => scrubbedGitEnv(); // ASTF-192: case-insensitive on every OS
const git = (cwd, args, { input } = {}) => spawnSync('git', ['--no-optional-locks', '--no-replace-objects', ...args], { cwd, encoding: 'utf8', timeout: 20000,
  maxBuffer: 64 * 1024 * 1024, ...(input !== undefined ? { input } : {}), env: gitEnv() });

/** Worktree precondition for a ticket with no engine state yet: exists, on `branch`, clean. Returns problem codes ([] = ok). */
/** ASTF-189: `worktree_not_a_repo` (git cannot place `dir`, a transient failure included), `worktree_not_toplevel` (a directory
 * inside another checkout) or null (`dir` is its repository's top level). Never null on a failed probe. */
function topLevelProblem(dir) {
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return 'worktree_not_a_repo';
  // only git's newline is stripped (a name may end in a space). realpathSync.native expands Windows 8.3 short names (RUNNER~1) the
  // way git does (carrier.mjs); Windows paths compare case-insensitively
  const canon = (p) => { const r = realpathSync.native(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
  try { return canon(top.stdout.replace(/\r?\n$/, '')) === canon(dir) ? null : 'worktree_not_toplevel'; } catch { return 'worktree_not_toplevel'; }
}

export function worktreeProblems(t) {
  if (!existsSync(t.worktree) || !statSync(t.worktree).isDirectory()) return ['worktree_missing'];
  const head = git(t.worktree, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (head.status !== 0) return ['worktree_not_a_repo'];
  if (head.stdout.trim() !== t.branch) return ['worktree_wrong_branch'];
  // ASTF-189: the listed worktree must be the repository's top level, not a directory inside some other checkout
  const top = topLevelProblem(t.worktree);
  if (top) return [top];
  const st = git(t.worktree, ['status', '--porcelain', '--untracked-files=all']);
  if (st.status !== 0) return ['worktree_status_failed'];
  return st.stdout.trim() === '' ? [] : ['worktree_dirty'];
}

/**
 * S1: the ticket's engine file through the one placement resolver (lib/run-placement.mjs); null when unresolvable. State in
 * both placements is NOT "not started" (m1): it returns { ambiguous: true }, which readTicket reports as corrupt.
 */
function enginePath(worktree, key, ext) {
  try { const P = enginePaths(worktree, key, { prefer: 'durable' }); return ext === 'state.json' ? P.state : P.log; }
  catch (e) { return e?.code === 'state_placement_ambiguous' ? { ambiguous: true } : null; }
}

/** Read one ticket's state through the engine CLI `status` (no lock) and the plan's RUN-STATE; never writes. */
export function readTicket(t, { engineCli = join(dirname(fileURLToPath(import.meta.url)), 'run-engine.mjs') } = {}) {
  const plan = join(t.worktree, t.plan);
  // ASTF-189: a listed worktree inside another checkout would read that checkout's run: refused before any state is read
  const top = existsSync(t.worktree) ? topLevelProblem(t.worktree) : null;
  if (top) return { ...deriveTicketState({ statusError: 'no_state', workspace: [top] }), plan_text: readText(plan) };
  // ASTF-131: a pinned run is read (status, SHIP_READY evidence, derived state) by its pinned copy's readTicket, via its CLI
  if (existsSync(t.worktree)) {
    let found = null;
    // read-only: a missing copy is reported, never rebuilt here
    try { found = resolvePinned(t.worktree, t.key, import.meta.url, { warn: () => {}, rebuild: false }); } catch (e) {
      if (e.code !== 'not_a_repo') return { ...deriveTicketState({ statusError: e.code ?? 'runtime_unavailable' }), plan_text: readText(plan) };
    }
    if (found && !isSelf(found.dir, import.meta.url)) {
      const r = spawnSync(process.execPath, [join(found.dir, 'scripts', 'wave.mjs'), 'ticket', '--repo', t.worktree, '--ticket', t.key, '--run-id', t.run_id, '--plan', t.plan],
        { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
      try { return JSON.parse(r.stdout); } catch { return { ...deriveTicketState({ statusError: 'pinned_read_failed' }), plan_text: readText(plan) }; }
    }
  }
  const statePath = existsSync(t.worktree) ? enginePath(t.worktree, t.key, 'state.json') : null;
  if (statePath?.ambiguous) return { ...deriveTicketState({ statusError: 'state_placement_ambiguous' }), plan_text: readText(plan) };
  if (!statePath || !existsSync(statePath)) return { ...deriveTicketState({ statusError: 'no_state', workspace: worktreeProblems(t) }), plan_text: readText(plan) };
  const r = spawnSync(process.execPath, [engineCli, 'status', '--repo', t.worktree, '--ticket', t.key, '--run-id', t.run_id], { encoding: 'utf8', timeout: 60000 });
  let status = null, statusError = null;
  if (r.status !== 0) statusError = 'engine_status_failed';
  else { try { status = JSON.parse(r.stdout); } catch { statusError = 'unreadable'; } }
  const planText = readText(plan);
  let shipReady = null;
  if (planText !== null && status && !statusError) {
    const R = parseRunState(planText);
    if (R && R.events.some((e) => e.event === 'SHIP_READY' && e.run_id === t.run_id)) {
      const logPath = enginePath(t.worktree, t.key, 'engine.jsonl');
      const logText = logPath && existsSync(logPath) ? readText(logPath) : null;
      shipReady = logText !== null && checkShipReady(planText, logText, { runId: t.run_id }).ok ? 'verified' : 'unverified';
    }
  }
  // a gate (a first RED, say) is engine work too: read from the state's own events, so a gate-first run is not `initialized`; an
  // unreadable record is unknown (null): it matters only when no node ever ran, and there it is corrupt, never a guess
  let gateRan = null;
  // only a gate that RAN for THIS run counts (a refusal records a GATE note with ok false; a state of another run is no answer)
  try { gateRan = gateRanOf(JSON.parse(readFileSync(statePath, 'utf8')), t.run_id); } catch { gateRan = null; }
  const attemptsAlive = status && !statusError ? liveAttemptsAlive(status) : null;
  // `attempts_live`: an engine attempt (a proof runner after every node finished, say) whose process group may still run
  return { ...deriveTicketState({ status, statusError, shipReady, runId: t.run_id, gateRan, workAlive: attemptsAlive }), ...(attemptsAlive === true ? { attempts_live: true } : {}),
    // ASTF-133: the exact paths recorded deviations added to this ticket's write sets: the supervisor reserves them as `owns`
    ...(Array.isArray(status?.deviation_paths) && status.deviation_paths.length ? { deviation_paths: status.deviation_paths } : {}),
    plan_text: planText };
}
const readText = (p, o) => { try { return readRegular(p, o); } catch { return null; } };
/** ASTF-189: whether engine state `S` records a gate that RAN (ok) for run `runId`: true | false, or null when `S` is not that run's. */
export function gateRanOf(S, runId) {
  if (S?.run_id !== runId || !Array.isArray(S?.events)) return null;
  return S.events.some((e) => e?.type === 'GATE' && e.ok === true);
}
/**
 * ASTF-143: whether any attempt the engine status lists as live (`live_attempts`) may still run: false only when every one has a
 * recorded process group proven gone (no member exists: a signal-0 probe answers ESRCH); null (unknown) without the list or on a
 * platform without process groups. A reused group id reads as alive: the safe direction (the slot stays held). Probe only, never
 * a signal (the read-only rule: no engine module is imported).
 */
export function liveAttemptsAlive(status) {
  if (process.platform === 'win32' || !Array.isArray(status?.live_attempts) || status.live_attempts.length === 0) return null;
  const gone = (pgid) => { if (!Number.isInteger(pgid) || pgid <= 0) return false; try { process.kill(-pgid, 0); return false; } catch (e) { return e?.code === 'ESRCH'; } };
  return status.live_attempts.some((a) => !gone(a?.pgid));
}

/** Full read-only verification of a manifest file: parse + validate + digest + binding + unlisted-plan scan. */
/**
 * ASTF-131: a wave whose runs are pinned is verified and reported by their version (supervisor's choice, waveRuntimeChoice):
 * `cmd` of the pinned copy's wave.mjs, its JSON result, or a refusal result. null: this code is that version (or none is pinned).
 */
function pinnedWave(cmd, manifestPath, stateDir = null) {
  let found;
  try { found = waveRuntimeChoice(manifestPath, import.meta.url, { rebuild: false }); } catch (e) {
    return { ok: false, code: e.code ?? 'runtime_unavailable', problems: [{ code: e.code ?? 'runtime_unavailable', detail: e.message }] };
  }
  if (!found) return null;
  const r = spawnSync(process.execPath, [join(found.dir, 'scripts', 'wave.mjs'), cmd, '--wave', manifestPath, ...(stateDir ? ['--state-dir', stateDir] : [])], { encoding: 'utf8', env: process.env, timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  try { return JSON.parse(r.stdout); } catch { return { ok: false, code: 'handover_failed', problems: [{ code: 'handover_failed', detail: `the pinned wave.mjs at ${found.dir} gave no result` }] }; }
}

/**
 * ASTF-173 (INV-26, BRD 23.4-23.6): a run pinned to ANOTHER Factory version is supervised only by that version, which may have no
 * take-over, so a listed ticket whose plan has no wave line and whose run is pinned to a version other than this one is refused by
 * name, before anything is handed over. -> null | { ok: false, code: 'adopt_runtime_pinned', problems }.
 */
export function takeoverRuntimeProblem(manifestPath, selfUrl = import.meta.url) {
  let tickets;
  try { tickets = JSON.parse(readRegular(manifestPath, { follow: true }))?.tickets; } catch { return null; }
  if (!Array.isArray(tickets)) return null;
  let mine = null;
  for (const t of tickets) {
    if (typeof t?.worktree !== 'string' || typeof t?.plan !== 'string' || typeof t?.key !== 'string' || !existsSync(t.worktree)) continue;
    const text = readText(join(t.worktree, t.plan));
    if (text === null || waveLines(text).lines.length || waveLines(text).malformed) continue;
    const P = enginePath(t.worktree, t.key, 'state.json');
    let S = null;
    try { S = typeof P === 'string' ? JSON.parse(readRegular(P)) : null; } catch { S = null; }
    const pinned = typeof S?.runtime?.digest === 'string' ? S.runtime.digest : null;
    if (!pinned) continue;
    try { mine ??= `sha256:${ownDigest(selfUrl)}`; } catch { mine = 'unreadable'; }
    if (pinned !== mine) {
      const detail = `${t.key}: its run is pinned to Factory runtime ${pinned} (skill_commit ${S.skill_commit ?? 'unknown'}), not this version (${mine}); a pinned run is executed only by its own version (INV-26), which cannot take over a run without a wave line. Finish it with that version, or archive it (run-engine.mjs archive --retire true) and start a new run of the approved plan`;
      return { ok: false, code: 'adopt_runtime_pinned', problems: [{ code: 'adopt_runtime_pinned', detail }] };
    }
  }
  return null;
}

export function verifyWave(manifestPath) {
  const older = takeoverRuntimeProblem(manifestPath);
  if (older) return older;
  const handed = pinnedWave('verify', manifestPath);
  if (handed) return handed;
  const text = readText(manifestPath, { follow: true }); // the owner's own file: an alias of it is allowed, a FIFO still never blocks here
  if (text === null) return { ok: false, code: 'wave_manifest_unreadable', problems: [{ code: 'wave_manifest_unreadable', detail: manifestPath }] };
  const parsed = parseManifest(text);
  if (!parsed.ok) return { ok: false, code: parsed.problems[0].code, problems: parsed.problems, digest: parsed.digest };
  const { manifest, digest } = parsed;
  if (basename(manifestPath) !== `${manifest.wave_id}.wave.json`) return { ok: false, code: 'wave_id_invalid', problems: [{ code: 'wave_id_invalid', detail: `file name must be ${manifest.wave_id}.wave.json` }], digest };
  const plans = {}, listed = new Set(), unlistedAt = {}, unreadable = [];
  // a path read for classification: its text, null when it does not exist, or (any other failure) recorded as unreadable: fail closed
  const readCopy = (p) => { try { return readRegular(p); } catch (e) { if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') unreadable.push(p); return null; } };
  for (const t of manifest.tickets) { plans[t.key] = readText(join(t.worktree, t.plan)); listed.add(resolve(t.worktree, t.plan)); }
  // a copy of listed ticket `o`'s plan binds to THIS wave digest for o's own run (its one wave line and a START for that run that
  // its own narrative verifies). A different plan meeting that needs a hand-written approval record: the documented same-user residual
  const sameTicketPlan = (text, o) => text !== null && checkPlanBinding(text, { waveId: manifest.wave_id, digest, runId: o.run_id, repo: o.worktree }).ok;
  // ASTF-142: a branch stacked on, or rebased onto, other tickets of the batch carries their committed plans at their repo-relative
  // paths. Such a file is that listed ticket's copy when it binds to THIS wave digest for THAT ticket's own run (checkPlanBinding:
  // its one wave line and its START); anything else there is still scanned as a possible unlisted claim.
  for (const t of manifest.tickets) for (const o of manifest.tickets) {
    if (o === t) continue;
    const copy = resolve(t.worktree, o.plan);
    if (listed.has(copy)) continue;
    const text = readCopy(copy);
    if (sameTicketPlan(text, o)) listed.add(copy);
    else if (text !== null) unlistedAt[copy] = text; // at a listed ticket's plan path but no copy of it (yet): a possible claim
  }
  // ASTF-189: a manifest kept in a checkout's plans directory (the main worktree, say) sees a merged ticket's committed plan land beside
  // it. That file is the listed ticket's copy by the same rule: it binds to THIS wave digest for THAT ticket's own run; never by name alone.
  const manifestDir = dirname(resolve(manifestPath));
  for (const o of manifest.tickets) {
    const copy = join(manifestDir, basename(o.plan));
    if (listed.has(copy)) continue;
    const text = readCopy(copy);
    if (sameTicketPlan(text, o)) listed.add(copy);
  }

  // a file another ticket's run accepted as its copy (the same path may serve several tickets' plan paths) is no claim
  const unlisted = Object.fromEntries(Object.entries(unlistedAt).filter(([p]) => !listed.has(p)));
  for (const dir of new Set([dirname(resolve(manifestPath)), ...manifest.tickets.map((t) => dirname(resolve(t.worktree, t.plan)))])) {
    let names = [];
    try { names = readdirSync(dir); } catch (e) { if (e?.code !== 'ENOENT') unreadable.push(dir); } // absent: no plans; unreadable: fail closed
    for (const n of names) {
      if (!n.endsWith('.md') || listed.has(join(dir, n))) continue;
      const text = readText(join(dir, n));
      // ASTF-189: a plan file that cannot be read cannot be shown NOT to claim the wave: refused (fail closed), never skipped
      if (text === null) unreadable.push(join(dir, n)); else unlisted[join(dir, n)] = text;
    }
  }
  // ASTF-173: the take-over facts of each listed ticket whose plan has no wave line (read here, so checkPlanBinding stays pure)
  const facts = Object.fromEntries(manifest.tickets.filter((t) => typeof plans[t.key] === 'string' && waveLines(plans[t.key]).lines.length === 0).map((t) => [t.key, adoptFacts(t)]));
  const b = checkBinding(manifest, digest, plans, { unlisted, facts });
  if (unreadable.length) {
    const u = [...new Set(unreadable)];
    return { ok: false, code: 'wave_unapproved', digest, wave_id: manifest.wave_id, release_mode: manifest.release_mode ?? DEFAULT_RELEASE_MODE, tickets: b.tickets,
      unlisted: [...b.unlisted, ...u], problems: u.map((p) => ({ code: 'plan_unreadable', detail: p })) };
  }
  return { ok: b.ok, code: b.code, digest, wave_id: manifest.wave_id, release_mode: manifest.release_mode ?? DEFAULT_RELEASE_MODE, tickets: b.tickets, unlisted: b.unlisted, problems: [] };
}

/**
 * The readiness nodes of a wave's tickets. PR-2 (S2-min): a ticket is never ticket-wide heavy (frozen: `class: 'heavy'` for
 * every ticket, which charged a heavy slot for a ticket's whole life, LLM think time included); heavy is a per-OPERATION class,
 * admitted when the operation starts through the host claim store (`host-admit.mjs run`), so a ticket node is `light` here.
 * The batch's agreed TICKET slots (`heavy_slots`, ASTF-143) are the supervisor's: it alone knows, from its journal, which ticket
 * holds one (slotAccounting); this read-only status reports readiness, not slot use.
 */
export function waveNodes(manifest, states, { stacked = stackedDeps, released = new Set(), dispatched = () => null } = {}) {
  const byKey = new Map(manifest.tickets.map((t) => [t.key, t]));
  return manifest.tickets.map((t) => ({ id: t.key, deps: t.deps, dep_mode: t.dep_mode, state: states[t.key].state, owner_required: t.owner_required === true, owner_approved: released.has(t.key) || !baseGated(states[t.key], { dispatched: dispatched(t.key) }),
    class: 'light', priority: t.priority ?? 0, owns: t.owns ?? [], stacked: baseGated(states[t.key]) ? stacked(t, byKey, states) : t.deps }));
}

/** The supervisor's default journal directory: `wave status` reads the same one the supervisor writes (supervisor.mjs re-exports it). */
export const DEFAULT_STATE_DIR = () => join(homedir(), '.ai-skills-state', 'supervisor');

/**
 * ASTF-146 (BRD 7.5, 21.6): the tickets an owner has released. ONE reading of the wave journal's `owner_release` records, for `wave status`
 * and the supervisor tick alike. A record releases only when it is a `release` for a ticket this manifest marks `owner_required`, recorded
 * against THIS manifest's digest (another wave, another plan or a foreign key never matches); a later `revoke` replaces it. Only a ticket
 * not yet started is gated (`baseGated`, as for the base check), so neither a revoke nor a missing record ever stops work already running.
 */
/** Whether a ticket was started, by the supervisor's own journal ops, and only for the journal bound to THIS manifest's digest (another plan's ops prove nothing). null = no evidence. */
export function journalDispatch(doc, digest) {
  if (doc?.binding?.manifest_digest !== digest) return () => null;
  return (k) => dispatchedOps(Object.values(doc.ops ?? {}).filter((o) => o?.ticket === k));
}

export function releasedTickets(doc, manifest, digest) {
  const gated = new Set(manifest.tickets.filter((t) => t.owner_required === true).map((t) => t.key));
  return new Set(Object.entries(doc?.owner_release ?? {}).filter(([k, r]) => gated.has(k) && r?.decision === 'release' && r.digest === digest).map(([k]) => k));
}

/**
 * ASTF-142: the stacked-base check applies until a ticket's first dispatch: before `init`, and after an `init` nobody has yet acted on
 * (`dispatched` false: the supervisor's journal has no op of it), so an `init` run early cannot skip it. A dispatched ticket is never
 * re-gated. Without a journal (`wave status`, `dispatched` null) a not-started ticket and an `initialized` one are gated (ASTF-189).
 */
export function baseGated(state, { dispatched = null } = {}) {
  if (state?.state !== 'pending') return false;
  // not_started is gated whatever the journal says: for a dispatched ticket it can only be a failed read, and gating it for this tick
  // is the safe answer (a dependent never runs on an unchecked base)
  if (state.reason === 'not_started') return true;
  if (dispatched !== null) return dispatched !== true && (state.reason === 'initialized' || state.reason === 'resumable'); // the journal decides
  return state.reason === 'initialized'; // ASTF-189: no journal (`wave status`): the engine's own record of a run nobody acted on
}

/**
 * ASTF-142/143: whether a ticket's work was really launched, from its supervisor journal ops: an op of it has a pid and did not
 * prove that nothing ran (`nothing_ran`, or `held`: a claim the host claim store held, exit 75). The supervisor journal is the authority; an engine that looks
 * untouched (a first launch that was a gate) never overrides it.
 */
export function dispatchedOps(ops) {
  return ops.some((o) => o.pid && !NOT_RUN.has(o.result?.outcome));
}
/** Recorded launch outcomes that prove the work never ran: a refusal before any effect, a host-claim hold (exit 75). */
const NOT_RUN = new Set(['nothing_ran', 'held']);

/**
 * ASTF-143: THE reservation state of a supervised batch, and its one reconciliation. `entries` is the ordered list the journal
 * persists (`J.doc.slots`: `[{ id, running }]`, oldest grant first). Its contract:
 * - a slot is only ever GRANTED by admission (`grantable`: fewer entries than the agreed `heavy_slots`, no `owns` overlap with any
 *   entry), and every new task launch needs its ticket to hold an entry (`mayLaunch`);
 * - `running` is the last POSITIVE evidence about the ticket's work: true when the engine reports it running (`evidence: 'runs'`)
 *   or an unsettled task op of it has a live process group; false only on positive idle evidence. An unreadable ticket
 *   (`'unknown'`) keeps both its entry and its last `running` value, so a failed read never drops a slot or ownership protection;
 * - work that runs without an entry (resumed outside the supervisor, recovered) is ADOPTED: an entry is appended, even beyond the
 *   agreed number, because it already runs. Idle entries beyond the agreed number are then released, newest first;
 * - an entry ends only on positive evidence that it is not needed: the ticket is SHIPPED (`shipped`: the supervisor's journal
 *   record after publication and CI verification, merged too under Automatic Merge; the engine's SHIP_READY keeps the entry while
 *   the wave publishes), failed, waiting for the owner or prepared (or Blocked: the caller's state), or pending with nothing in
 *   flight and either not ready (a dependency failed after it started) or never dispatched (a first launch held, ran nothing,
 *   or gated by ASTF-142). The supervisor also ends one when a step parks with nothing in flight. Work after SHIPPED (owner merge,
 *   deployment monitoring, tracker closure) holds no entry; corrective execution is admitted again like any task.
 * Launches wait only on RUNNING entries (`mayLaunch`), never on idle ones: no circular wait can form among reservations.
 * `nodes`: [{ id, state, evidence, shipped }] (state: this tick's readiness state, Blocked and ship-ready records overlaid);
 * `opsOf(id)`: the ticket's journal ops; `ready`: ids ready at tick start; `groupAlive(op)`; `publishing`: the wave publishes.
 */
export function reconcileSlots({ entries, nodes, opsOf, ready, slots, groupAlive = () => true, publishing = false }) {
  const byId = new Map(nodes.map((n) => [n.id, n])), prior = new Map(entries.map((e) => [e.id, e]));
  const out = [];
  const facts = (id) => {
    const n = byId.get(id) ?? { state: 'corrupt', evidence: 'unknown' }, ops = opsOf(id);
    const liveOp = ops.some((o) => o.state !== 'recorded' && o.pid && !o.silent && groupAlive(o));
    const unknown = n.evidence === 'unknown' && !liveOp;
    const running = n.evidence === 'runs' || liveOp ? true : unknown ? (prior.get(id)?.running === true) : false;
    // in flight: an unsettled task op that was launched, or an unreleased intent of a ticket still admissible
    const inFlight = ops.some((o) => o.state !== 'recorded' && (o.pid || ready.has(id)));
    // ASTF-168: its only work left is an op that cannot be settled and writes nothing: no slot is kept from independent tickets
    const dead = !running && ops.some((o) => o.silent && o.state !== 'recorded');
    return { n, ops, running, unknown, inFlight, dead };
  };
  for (const e of entries) {
    const { n, ops, running, unknown, inFlight, dead } = facts(e.id);
    // SHIPPED is the slot's release milestone (PO 2026-12-03): the engine's SHIP_READY keeps the entry while the wave publishes
    // (publication, CI verification and, under Automatic Merge, the merge run inside it) until the supervisor records the ticket
    // shipped (`shipped`: its journal ship-ready record). Without publication nothing follows SHIP_READY: the owner hands over
    const executing = !n.shipped && ((n.state === 'ship_ready' && publishing) || (n.state === 'pending' && (inFlight || (ready.has(e.id) && dispatchedOps(ops)))));
    const needed = !dead && (running || unknown || executing);
    if (needed) out.push({ id: e.id, running, ...(unknown ? { unknown: true } : {}) });
  }
  for (const n of nodes) if (!prior.has(n.id) && facts(n.id).running) out.push({ id: n.id, running: true }); // adopted: it already runs
  // above the agreed number (adoption): idle entries go, newest first; running ones cannot be undone and drain by themselves
  // (an unreadable entry is never trimmed: its work may run, and its ownership protection stays)
  for (let i = out.length - 1; out.length > slots && i >= 0; i--) if (!out[i].running && !out[i].unknown) out.splice(i, 1);
  return out.map(({ id, running }) => ({ id, running }));
}

/** ASTF-143: whether a ticket holding no entry may be granted one now: a free slot and no `owns` overlap with any entry's ticket. */
export function grantable({ id, entries, slots, ownsOf }) {
  if (entries.some((e) => e.id === id)) return null;
  if (entries.length >= slots) return 'held_slot';
  return entries.some((e) => ownsOf(id).some((a) => ownsOf(e.id).some((b) => ownsOverlap(a, b)))) ? 'held_reservation' : null;
}

/**
 * ASTF-143: whether ticket `id` (holding an entry) may launch new task work now: the other RUNNING entries plus this one stay within
 * `heavy_slots`, and none of them owns an overlapping path. `isRunning(id)`: the entry's `running`, refreshed by launches made in
 * this tick. Idle entries never hold a launch, so two idle holders cannot wait on each other.
 */
export function mayLaunch({ id, entries, slots, ownsOf, isRunning }) {
  if (!entries.some((e) => e.id === id)) return 'held_slot';
  const others = entries.filter((e) => e.id !== id && isRunning(e.id));
  if (others.length + 1 > slots) return 'held_slot';
  return others.some((e) => ownsOf(id).some((a) => ownsOf(e.id).some((b) => ownsOverlap(a, b)))) ? 'held_reservation' : null;
}

/**
 * ASTF-142: the dependencies of `t` that are MERGED (the only state that satisfies a code dependency, PO 2026-12-03) AND are in
 * `t`'s base by HISTORY, so a dependent starts on a correctly rebased base, never on a stale one. Checked until the dependent's
 * first dispatch (`baseGated`); after that its base is its own work and is never re-gated. The dependent's worktree must be on its
 * declared branch, and the recorded merge result (`states[dep].merge`: the supervisor journal's merge_commit_sha; merge or squash
 * alike) must be an ancestor of that branch. Nothing else counts: a branch stacked on the dependency's head but not rebased onto
 * the merged base waits. The action that satisfies it is always available: rebase (or merge) the dependent onto that commit.
 * Anything unprovable is not stacked: readiness reports `dep_not_stacked` and the supervisor tick lists it under `stack_needed`.
 * Contract: this prevents the ACCIDENTAL wrong base and fails closed when unprovable. Same-user tampering (a revert committed onto
 * the dependent's branch, a worktree switched after the check) is a documented residual, as for the engine's base checks
 * (engine-base.mjs); whatever the dependent's branch carries beyond the remote base is inside its own review range. Read-only git,
 * scrubbed GIT_* env, no replace objects; refs are validated branches, shas checked.
 */
export function stackedDeps(t, byKey, states) {
  const out = [], mine = `refs/heads/${t.branch}`;
  const on = git(t.worktree, ['symbolic-ref', '-q', 'HEAD']);
  if (on.status !== 0 || on.stdout.trim() !== mine) return out;
  const ancestor = (sha) => OID.test(sha ?? '') && git(t.worktree, ['merge-base', '--is-ancestor', sha, mine]).status === 0;
  for (const d of t.deps) if (byKey.get(d) && states[d]?.state === 'merged' && ancestor(states[d].merge)) out.push(d);
  return out;
}
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** `wave status`: verify, then per-ticket state + readiness. Launches nothing. */
export function waveStatus(manifestPath, opts = {}) {
  const handed = pinnedWave('status', manifestPath, opts.stateDir ?? null);
  if (handed) return handed.verdict ? handed : { ...handed, states: {}, decisions: {}, ready: [], verdict: 'INCOMPLETE', release: 'manual, pending owner' };
  const v = verifyWave(manifestPath);
  if (!v.ok) return { ...v, states: {}, decisions: {}, ready: [], verdict: 'INCOMPLETE', release: 'manual, pending owner' };
  const manifestText = readRegular(manifestPath, { follow: true }), manifest = JSON.parse(manifestText);
  let projected = null; // manifestDigest throws on a CRLF rewrite: that is a moved manifest too
  try { projected = manifestDigest(manifestText); } catch { /* moved */ }
  if (projected !== v.digest) return { ok: false, code: 'wave_manifest_moved', problems: [], states: {}, decisions: {}, ready: [], verdict: 'INCOMPLETE', release: 'manual, pending owner' }; // only what was verified is projected
  const states = {};
  for (const t of manifest.tickets) { const { plan_text: _p, ...s } = readTicket(t, opts); states[t.key] = s; }
  let released = new Set(), dispatched = () => null; // ASTF-146: the owner's recorded releases (a journal that cannot be read releases nothing)
  try { // the wave journal the supervisor writes, read-only; the verified manifest bytes only, and a journal that is not this wave's releases nothing
    const doc = JSON.parse(readRegular(join(opts.stateDir ?? DEFAULT_STATE_DIR(), manifest.wave_id, 'journal.json'), { follow: true }));
    if (doc?.wave_id === manifest.wave_id && doc?.schema === 'ship-ticket-wave-journal-v1') {
      released = releasedTickets(doc, manifest, v.digest);
      dispatched = journalDispatch(doc, v.digest);
    }
  } catch { /* no journal, or one that cannot be read, releases nothing */ }
  const nodes = waveNodes(manifest, states, { released, dispatched });
  const { decisions, ready } = evaluateReadiness(nodes);
  return { ok: true, code: null, wave_id: manifest.wave_id, digest: v.digest, release_mode: v.release_mode, release: 'manual, pending owner', states, decisions,
    ready: admissionOrder(nodes, ready), verdict: waveVerdict(decisions), waves: waveLabels(manifest) };
}

/** ASTF-142: the batch's wave labels for PRESENTATION only ({ label: [ticket keys] }; an unlabelled ticket is under `-`). Readiness never reads them. */
export function waveLabels(manifest) {
  const out = Object.create(null); // a label is any safe id, `constructor` and `__proto__` included
  for (const t of manifest.tickets) (out[t.wave ?? '-'] ??= []).push(t.key);
  return out;
}

/**
 * ASTF-152 (BRD 9.1: a single task is a group of one): the manifest of a ONE-ticket batch, the same shape and the same binding as a
 * batch of N. PURE: it returns the bytes and the line; the planner writes the file (`<wave_id>.wave.json` beside the plan) and puts
 * the `wave:` line in the plan narrative BEFORE the one plan approval, so the approval binds it exactly as for any wave.
 * `routes` = the owner's ordered second-opinion routes [{ provider, model }]. -> { ok, wave_id, file, text, digest, wave_line } | { ok: false, problems }
 */
export function singleManifest({ ticket, runId, worktree, branch, dag, routes, mergeStrategy = DEFAULT_MERGE_STRATEGY, authorizedEnvironment, publication = 'pull_request', resources = [], trackerSync = true }) {
  const wave_id = `${ticket}-${runId}`.slice(0, 64);
  const manifest = { schema: WAVE_SCHEMA, wave_id, endpoint: ENDPOINT, heavy_slots: 1, ...(mergeStrategy !== DEFAULT_MERGE_STRATEGY ? { merge_strategy: mergeStrategy } : {}),
    ...(authorizedEnvironment !== undefined ? { authorized_environment: authorizedEnvironment } : {}),
    review_routes: (routes ?? []).map((r) => ({ role: r.role ?? 'second_opinion', provider: r.provider, model: r.model })), publication,
    tickets: [{ key: ticket, plan: `.specs/plans/${ticket}.md`, run_id: runId, worktree, branch, deps: [], dep_mode: 'merged', resources, ...(dag ? { dag } : {}), ...(trackerSync === false ? { tracker_sync: false } : {}) }] };
  const text = JSON.stringify(manifest, null, 2) + '\n';
  const parsed = parseManifest(text);
  return parsed.ok ? { ok: true, wave_id, file: `${wave_id}.wave.json`, text, digest: parsed.digest, wave_line: `wave: ${wave_id} ${parsed.digest}`,
    ...(trackerSync === false ? { tracker_note: `No tracker item is closed for ${ticket}: its source has none (tracker_sync false).` } : {}) } : { ok: false, problems: parsed.problems };
}

const isObjLike = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function main(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) { if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) throw Object.assign(new Error('usage'), { usage: true }); flags[rest[i].slice(2)] = rest[i + 1]; }
  if (cmd === 'ticket') { // ASTF-131: one ticket's readTicket, run by the copy the shared CLI entry rule (isEntrypoint) chose
    if (['repo', 'ticket', 'run-id', 'plan'].some((k) => typeof flags[k] !== 'string') || Object.keys(flags).length !== 4) throw Object.assign(new Error('Usage: wave.mjs ticket --repo <worktree> --ticket <key> --run-id <id> --plan <path>'), { usage: true });
    process.stdout.write(JSON.stringify(readTicket({ worktree: resolve(flags.repo), key: flags.ticket, run_id: flags['run-id'], plan: flags.plan })) + '\n');
    return 0;
  }
  if (cmd === 'one') { // ASTF-152: prints the one-ticket manifest and its plan line (writes nothing; the planner saves them before approval)
    const need = ['ticket', 'run-id', 'repo', 'branch'];
    const extra = Object.keys(flags).filter((k) => ![...need, 'second-opinion', 'planner', 'plan-challenger', 'dag', 'merge', 'environment', 'publication', 'tracker-sync'].includes(k));
    if (need.some((k) => typeof flags[k] !== 'string') || extra.length) throw Object.assign(new Error('Usage: wave.mjs one --ticket <KEY> --run-id <id> --repo <worktree> --branch <branch> [--second-opinion <provider:model>[,<provider:model>...]] [--planner <routes>] [--plan-challenger <routes>] [--dag <repo-relative .json>] [--merge owner|automatic] [--environment <name>] [--publication pull_request|none] [--tracker-sync true|false]'), { usage: true });
    if (flags['tracker-sync'] !== undefined && !['true', 'false'].includes(flags['tracker-sync'])) throw Object.assign(new Error('--tracker-sync is true or false'), { usage: true });
    const named = [['second-opinion', 'second_opinion'], ['planner', 'planner'], ['plan-challenger', 'plan_challenger']].flatMap(([flag, role]) => (typeof flags[flag] === 'string' ? flags[flag].split(',') : []).map((x) => ({ role, x }))); // all optional (ASTF-139)
    const parts = named.map((n) => n.x);
    const problem = (code, detail) => { process.stdout.write(JSON.stringify({ ok: false, problems: [{ code, detail }] }, null, 2) + '\n'); return 2; };
    if (parts.length && !parts.every((x) => /^[^:\s,]+:[^\s,]+$/.test(x))) return problem('wave_review_routes_invalid', 'a review or planning route list is provider:model[,provider:model...]');
    const routes = named.map(({ role, x }) => { const i = x.indexOf(':'); return { role, provider: x.slice(0, i), model: x.slice(i + 1) }; });
    let dag = null;
    if (typeof flags.dag === 'string') try { dag = JSON.parse(readFileSync(join(resolve(flags.repo), flags.dag), 'utf8')); } catch { /* reported below */ }
    // publication needs a base to publish against (BRD 21.6): refused now, while the plan can still name one, not after BUILD
    if ((flags.publication ?? 'pull_request') === 'pull_request') {
      const c = dag?.config;
      if (!(isObjLike(c) && ((typeof c.base === 'string' && c.base !== 'HEAD') || (isObjLike(c.pinnedBase) && c.repoIdentity))))
        return problem('publish_base_unnamed', 'publication needs a named base: pass --dag <the run\'s DAG, readable in --repo> whose config names `base` (not HEAD), or `pinnedBase` with `repoIdentity`, or --publication none');
    }
    // ASTF-135 (BRD 6.6): the RED-environment rule of preflight and init (one predicate, declared or defaulted succession), before approval
    if (isObjLike(dag?.config) && redEnvironmentMissing(dag.config, Array.isArray(dag.nodes) ? dag.nodes : [])) return problem('red_environment_required', REDENV_ADVICE);
    const out = singleManifest({ ticket: flags.ticket, runId: flags['run-id'], worktree: resolve(flags.repo), branch: flags.branch, dag: flags.dag, routes, mergeStrategy: flags.merge, publication: flags.publication, trackerSync: flags['tracker-sync'] !== 'false',
      authorizedEnvironment: flags.environment,
      // ASTF-185: what the plan's DAG nodes declare exclusive is the ticket's claim too, bound by the one approval
      resources: [...new Set((Array.isArray(dag?.nodes) ? dag.nodes : []).flatMap((n) => (Array.isArray(n?.resources) ? n.resources : [])).map(claimName))].sort() });
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return out.ok ? 0 : 2;
  }
  if (!['verify', 'status'].includes(cmd) || !flags.wave || Object.keys(flags).some((k) => k !== 'wave' && !(k === 'state-dir' && cmd === 'status'))) throw Object.assign(new Error('Usage: wave.mjs verify|status --wave <manifest> [--state-dir <dir> (status)]'), { usage: true });
  const out = cmd === 'verify' ? verifyWave(resolve(flags.wave)) : waveStatus(resolve(flags.wave), flags['state-dir'] ? { stateDir: resolve(flags['state-dir']) } : {});
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  return out.ok ? 0 : 2;
}

if (isEntrypoint(import.meta.url, { rebuild: false })) { // ASTF-131: read-only, a missing pinned copy is reported, never rebuilt here
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`wave: ${e.message}\n`); process.exitCode = e.usage ? 1 : 2; }
}
