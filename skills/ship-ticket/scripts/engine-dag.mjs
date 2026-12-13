/**
 * Pure helpers of the durable run engine (run-engine.mjs): the `ship-ticket-engine-dag-v1`
 * schema, the plan narrative digest, dependency closure and scope, gate input validation,
 * RED spec pinning, sequenced engine events and judgments. No I/O. Node built-ins only.
 */
import { createHash } from 'node:crypto';
import { posix, isAbsolute } from 'node:path';
import { validateNodes, schedule, RISK_EVIDENCE, CONTROL_ID } from './harness.mjs';
import { exactExclusions } from './gate.mjs';
import { BEGIN, END } from './run-state.mjs';
import { successionEligible } from './engine-policy.mjs';
import { finalMessage, parseWorkerReport } from './worker-report.mjs';
import { redEnvironmentMissing } from './lib/red-environment.mjs';
export { BEGIN, END, runStateEvents } from './run-state.mjs';
/** Digest in the skill's canonical `sha256:<hex>` form (the form real START events carry). */
export const sha = (data) => 'sha256:' + createHash('sha256').update(data).digest('hex');
/** Normalize the legacy `sha256-<hex>` spelling to the canonical `sha256:<hex>`. */
export const normDigest = (d) => (typeof d === 'string' ? d.replace(/^sha256-/, 'sha256:') : d);
/** Error carrying a machine-readable `code`. */
export const coded = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
/** A judgment point for STATUS.judgments. */
export const judgment = (code, node, reason) => ({ code, ...(node ? { node } : {}), reason });
/**
 * D10: the recorded duration ESTIMATE of an attempt (config.timeoutMs, or an early-check entry's own timeoutMs), never a
 * limit: no timer, sweep or gate reads it to stop work. The 1 s .. 1 h normalization of the former timer clamp is kept only
 * so that proof command digests and the recorded `deadline.limit_ms`/`timeout_ms` of existing runs stay byte-identical;
 * null when no estimate is configured.
 */
export const estimateMs = (ms) => (Number.isInteger(ms) && ms > 0 ? Math.min(3600000, Math.max(1000, ms)) : null);
export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = (v) => Array.isArray(v) && v.every(x => typeof x === 'string');
/** Plan roots a worker may never own (carrier.mjs PLAN_ROOTS). */
const PLAN_ROOTS = ['.specs', '.spec'];
export const planArtifactPath = p => typeof p === 'string' && PLAN_ROOTS.some(r => {
  const q = p.replace(/\\/g, '/').split('/').filter(x => x && x !== '.').join('/').toLowerCase();
  const norm = posix.normalize(q);
  return norm === r || norm.startsWith(r + '/');
});
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const RUNNER_FORMATS = ['tap', 'vitest-json', 'jest-json'];

/** Append a sequenced engine event to state (read by gate ordering and eval.mjs). */
export function note(S, type, extra = {}) {
  S.seq = (S.seq ?? 0) + 1;
  S.events.push({ seq: S.seq, type, ...extra });
}

/** sha256 of the plan with everything strictly between the RUN-STATE markers removed (markers kept). */
export function planNarrativeDigest(text) {
  const b = text.indexOf(BEGIN), e = text.indexOf(END);
  if (b < 0 || e < b) throw coded('plan_invalid', 'plan has no RUN-STATE block');
  return sha(text.slice(0, b + BEGIN.length) + text.slice(e));
}

export const DAG_SCHEMA = 'ship-ticket-engine-dag-v1';
const CONFIG_FIELDS = ['provider', 'modelMap', 'permissionMode', 'billing', 'width', 'memoryBudgetMb', 'timeoutMs', 'budget',
  'candidateExclusions', 'testCommands', 'base', 'riskLabels', 'acceptanceIds', 'unitRecheckCeiling', 'unitReview',
  'securityPolicy', 'catalogDigest', 'controlCoverage', 'securityChecks', 'notSurfaces', 'auditRecord', 'testKinds', 'pinnedBase', 'repoIdentity', 'durableRun', 'earlyChecks', 'stagePolicy',
  'hostClaimRequired'];
CONFIG_FIELDS.push('succession', 'redEnvironment'); // PR-4b (S3-min, P4): opt-in in-run succession and its declared RED environment

/**
 * S-12 (ASTF-6): `config.pinnedBase` ({ remote: <remote name> }, bound by the DAG digest when declared; supplied by init with
 * config.succession where the run is eligible, ASTF-135 factoryDefaults, recorded in S.config, never in the DAG bytes) pins the
 * run's base at init to the commit the REMOTE names for the base branch (run-engine.mjs init; S.base { remote, identity, ref,
 * sha, merge_base, pinned_at_seq }). Every engine base read goes through baseRef(S): the pinned merge base when the run has
 * one, else config.base (default HEAD), today's read byte for byte. One accessor, so no site reads a local ref while another
 * reads the pin (a partial switch would fire RED_INVALIDATED base_moved).
 */
export const pinnedBaseOn = (S) => S?.config?.pinnedBase !== undefined;
export const baseRef = (S) => (pinnedBaseOn(S) ? pinnedMergeBase(S) : S?.config?.base ?? 'HEAD');
/** A pinned run's merge base, or base_state_missing: a pinned run never falls back to a local ref. */
function pinnedMergeBase(S) {
  const m = S?.base?.merge_base;
  if (typeof m === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(m)) return m;
  throw coded('base_state_missing', 'the run pins its base (config.pinnedBase) but S.base has no well-formed merge_base: a partial pin is never resumed');
}
const SAFE_REMOTE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/**
 * S-28a (ASTF-5): `config.repoIdentity` (exactly true, opt-in, never defaulted, bound by the DAG digest, needs config.pinnedBase)
 * binds the run to the repository its pinned remote names at init and re-verifies it at every gate (engine-identity.mjs).
 */
export const repoIdentityOn = (S) => S?.config?.repoIdentity === true;

/**
 * `config.auditRecord` (W3-record, boolean, opt-in, never defaulted, so the DAG digest covers it only
 * when set): `true` makes the engine record more (review verdicts and reconciliation text); it never
 * changes a gate decision. Absent or false, every record, event and log line is as before.
 */
export const auditOn = (S) => S?.config?.auditRecord === true;

/**
 * S-01b2 P5r: `config.testKinds` ({ policy: 1 }, opt-in, bound by the DAG digest) activates the test-kind freeze gate,
 * and a testCommands entry with `evidence: { report: 'fd', covers: [glob], files: bool, config_paths: [path] }` is the
 * runner that provides its evidence (`files` true exactly when args hold `{files}`). P4r's entry is FLAT: this is the map.
 */
export const evidenceEntries = (config) => Object.entries(config?.testCommands ?? {}).filter(([, e]) => e.evidence !== undefined);
export const flatEntry = (name, e) => ({ name, format: e.format, cmd: e.cmd, args: [...(e.args ?? [])], covers: [...e.evidence.covers], config_paths: [...e.evidence.config_paths] });

// ---- security policy 2 (AIS-HARNESS-4 Wave B) -------------------------------------------------

/**
 * Runs whose trusted START was approved before this instant are grandfathered (no security policy
 * needed, byte-identical behaviour). The one place the cutoff lives.
 * It must be >= the merge instant of the Wave B PR and is finalized by the owner at merge: a run
 * STARTed after the cutoff by an engine without Wave B (no config.securityPolicy) would otherwise fail
 * verifyBinding (security_policy_required) once this engine resumes it.
 */
export const SECURITY_POLICY_CUTOFF = '2026-11-12T00:00:00.000Z';
/** Whether a START approves a legacy run: approved_at (else timestamp) strictly before the cutoff; missing or unparseable fails closed. */
export function legacyApproval(start) {
  const at = start?.approved_at ?? start?.timestamp;
  const t = typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isFinite(t) && t < Date.parse(SECURITY_POLICY_CUTOFF);
}
/**
 * ASTF-181 (PO 2026-12-03, BRD 23.4): the durable placement is the default, so its off twin (`config.durableRun: false`, or
 * SHIP_TICKET_PLACEMENT=legacy) is no longer issued for a NEW run: init refuses it for a START approved at or after this instant.
 * A run approved before it keeps the hatch, and every existing legacy-placement state keeps loading (the decoder is untouched).
 */
export const DURABLE_HATCH_CUTOFF = '2026-12-10T00:00:00.000Z';
export function durableHatchLegacy(start) {
  const at = start?.approved_at ?? start?.timestamp;
  const t = typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isFinite(t) && t < Date.parse(DURABLE_HATCH_CUTOFF);
}
/** ASTF-135: the same reading for RECOVERY_DEFAULTS_CUTOFF (lib/red-environment.mjs, pure: wave.mjs reads it too, ASTF-173). */
export { recoveryDefaultsLegacy, RECOVERY_DEFAULTS_CUTOFF } from './lib/red-environment.mjs';
/** Every new branch, event, state key and view field of Wave B is gated on this. */
export const securityOn = (S) => S?.config?.securityPolicy === 2;
/** Every refusal code the engine half of Wave B introduced (security-plan.mjs keeps its own SECURITY_CODES). */
export const ENGINE_SECURITY_CODES = Object.freeze(['security_policy_required', 'security_pairs_mismatch', 'catalog_unavailable', 'control_unproven',
  'addendum_conflict', 'addendum_outside_contract', 'addendum_required', 'reassess_unclassified', 'reassess_stale',
  'security_review_stale', 'security_row_escape', 'security_outcome_escape', 'security_reapproval', 'security_na_disputed',
  'security_check_missing', 'security_check_unproven']);
/** A boundary id: printable (no control character or line break), no edge whitespace, at most 200 characters; ':' allowed. */
export const BOUNDARY_ID = /^[^\s\x00-\x1f\x7f\x85\u2028\u2029](?:[^\x00-\x1f\x7f\x85\u2028\u2029]{0,198}[^\s\x00-\x1f\x7f\x85\u2028\u2029])?$/;
/** The pair id '<boundary>:<control>' (review rule_rows subject_id). */
export const pairKey = (p) => `${p.boundary}:${p.control}`;
/** security-plan.mjs parsePairId's split: the LAST colon that precedes a control id (kept local: the engine imports no catalog code on legacy paths). */
const PAIR_ID = /^(.+):(VAPT-[A-Z]+-\d\d)$/;
/** Whether the pair id of (boundary, control) splits back into exactly that boundary and control. */
export const pairRoundTrips = (boundary, control) => { const m = PAIR_ID.exec(`${boundary}:${control}`); return Boolean(m) && m[1] === boundary && m[2] === control; };
const SPEC_KINDS = new Set(Object.values(RISK_EVIDENCE).flat().filter(k => k.endsWith('-spec')));
const specKey = (s) => `${s.file}\u0000${s.name}`;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const isSpec = (s) => isObj(s) && Object.keys(s).length === 2 && typeof s.file === 'string' && s.file.length > 0 && typeof s.name === 'string' && s.name.length > 0;
/** A repository-relative, normalized path: not absolute, no backslash, no '.', '..' or empty segment (writes, othersOwned, pair specs). */
const normalRel = (p) => typeof p === 'string' && p.length > 0 && !isAbsolute(p) && !p.includes('\\') && !p.split('/').some(x => x === '..' || x === '.' || !x);

/**
 * Shape and contract checks of one (boundary, control) pair against `nodes` (by id): returns
 * { shape } for a malformed pair, { contract } when its node is unknown or a spec is not under the
 * node's writes, { pinned } when a spec is missing from the node's named redSpecs, else {}.
 */
export function pairProblem(p, nodesById, { needPinned = true, allowExisting = false } = {}) {
  if (!isObj(p) || Object.keys(p).some(k => !['boundary', 'control', 'node', 'specs', ...(allowExisting ? ['existing'] : [])].includes(k))) return { shape: 'a pair is { boundary, control, node, specs }' };
  if (p.existing !== undefined && p.existing !== true) return { shape: 'existing must be true for a planned invariant' };
  if (typeof p.boundary !== 'string' || !BOUNDARY_ID.test(p.boundary)) return { shape: `boundary ${J(p.boundary)} must be a printable id (no line break or control character, no edge whitespace)` };
  if (typeof p.control !== 'string' || !CONTROL_ID.test(p.control)) return { shape: `control ${J(p.control)} is not a catalog control id` };
  if (!pairRoundTrips(p.boundary, p.control)) return { shape: `pair id ${J(pairKey(p))} does not split back into its boundary and control` };
  if (typeof p.node !== 'string') return { shape: 'node must be a node id' };
  if (!Array.isArray(p.specs) || !p.specs.length || !p.specs.every(isSpec)) return { shape: `${pairKey(p)}: specs must be a non-empty [{ file, name }]` };
  // A backslash would match a different file on POSIX than the one the spec names; held to the othersOwned rule.
  const odd = p.specs.find(s => !normalRel(s.file));
  if (odd) return { shape: `${pairKey(p)}: spec file ${J(odd.file)} must be repository-relative and normalized (no backslash, '.', '..' or empty segment)` };
  const n = Object.hasOwn(nodesById, p.node) ? nodesById[p.node] : undefined;
  if (!n) return { contract: `${pairKey(p)}: node ${p.node} is not in the DAG` };
  const outside = p.specs.find(s => !under(s.file, n.writes ?? []));
  if (outside) return { contract: `${pairKey(p)}: spec ${outside.file} is not under node ${p.node} writes (contract expansion needs re-approval)` };
  if (needPinned) {
    const named = (n.redSpecs ?? []).filter(isObj).map(specKey);
    const unpinned = p.specs.find(s => !named.includes(specKey(s)));
    if (unpinned) return { pinned: `${pairKey(p)}: spec ${unpinned.file} "${unpinned.name}" is not a named redSpecs entry of node ${p.node}` };
  }
  return {};
}
const J = JSON.stringify;

/**
 * ASTF-165: how the plan verifies each mandatory check: { command: <testCommands name> } (the project's own tool, run in the
 * proof) or { notApplicable: <reason> } (the reviewer judges it). An omitted category is owed work at reassess, not an error.
 * Secret scanning applies to every change. A project CI job is not a source.
 */
function validateSecurityChecks(c, bad) {
  const text = (v) => typeof v === 'string' && v.trim().length > 0;
  if (c.notSurfaces !== undefined && !(Array.isArray(c.notSurfaces) && c.notSurfaces.every(x => isObj(x) && Object.keys(x).sort().join() === 'no_boundary,reason,signal_id' && Object.values(x).every(text))))
    bad('config.notSurfaces must be [{ signal_id, reason, no_boundary: <path[:symbol]> }]'); // ASTF-199
  if (c.securityChecks === undefined) return;
  if (!isObj(c.securityChecks)) bad('config.securityChecks must map sca | secrets | sast to { command } or { notApplicable }');
  for (const [k, v] of Object.entries(c.securityChecks)) {
    if (!['sca', 'secrets', 'sast'].includes(k)) bad(`config.securityChecks.${k}: unknown category (sca | secrets | sast)`);
    const keys = isObj(v) ? Object.keys(v).join() : '';
    if (!['command', 'notApplicable'].includes(keys) || typeof v[keys] !== 'string' || !v[keys].trim()) bad(`config.securityChecks.${k} must be exactly { command: <testCommands name> } or { notApplicable: <reason> }`);
    if (keys === 'command' && !Object.hasOwn(c.testCommands ?? {}, v.command)) bad(`config.securityChecks.${k}.command must name a testCommands entry`);
    if (keys === 'notApplicable' && k === 'secrets') bad('config.securityChecks.secrets cannot be notApplicable: secret scanning applies to every change');
  }
}

/**
 * Policy-2 config: securityPolicy (only 2), catalogDigest ('sha256:<hex>'), controlCoverage (each pair
 * its own spec(s), each spec a named redSpecs entry under its node's writes, no spec shared between
 * pairs). None of the three is defaulted, so a legacy DAG's bytes and bound config are unchanged.
 */
function validateSecurity(nodes, c, bad) {
  const p = c.securityPolicy;
  if (p !== undefined && p !== 2) bad('config.securityPolicy must be 2 (omit it only for a run approved before the policy cutoff)');
  if (p !== 2) {
    if (c.controlCoverage !== undefined || c.catalogDigest !== undefined) bad('config.controlCoverage and config.catalogDigest need config.securityPolicy 2');
    if (c.securityChecks !== undefined) bad('config.securityChecks needs config.securityPolicy 2');
    if (c.notSurfaces !== undefined) bad('config.notSurfaces needs config.securityPolicy 2');
    return;
  }
  if (typeof c.catalogDigest !== 'string' || !DIGEST_RE.test(c.catalogDigest)) bad('config.catalogDigest must be sha256:<hex> of the catalog the plan was approved against');
  if (!Array.isArray(c.controlCoverage)) bad('config.controlCoverage must be an array of { boundary, control, node, specs } ([] is an evidenced empty assessment)');
  validateSecurityChecks(c, bad);
  const byId = Object.fromEntries(nodes.map(n => [n.id, n]));
  const pairs = new Set(), specs = new Map();
  for (const pair of c.controlCoverage) {
    const why = pairProblem(pair, byId, { allowExisting: true });
    if (why.shape || why.contract || why.pinned) bad(`config.controlCoverage: ${why.shape ?? why.contract ?? why.pinned}`);
    if (pairs.has(pairKey(pair))) bad(`config.controlCoverage: duplicate pair ${pairKey(pair)}`);
    pairs.add(pairKey(pair));
    for (const s of pair.specs) {
      const other = specs.get(specKey(s));
      if (other !== undefined && other !== pairKey(pair)) bad(`config.controlCoverage: spec ${s.file} "${s.name}" is shared by ${other} and ${pairKey(pair)} (each pair has its own spec)`);
      specs.set(specKey(s), pairKey(pair));
    }
  }
  if (c.controlCoverage.length && !Object.values(c.testCommands ?? {}).some(e => e.format))
    bad('config.controlCoverage needs a formatted config.testCommands runner (the proof parses each pair spec\'s result)');
}
/**
 * S5 (P5a): `config.earlyChecks` (exactly { version: 1 }; ASTF-126: `init` sets it on every new run) enables the pre-review
 * `gate prove` (engine-prove.mjs): the repository's declared working-tree early checks and the bounded proof, both before REVIEW.
 * Only a DAG that names it may carry the per-entry testCommands fields below; a run started without it keeps its semantics.
 *   timeoutMs  the entry's own duration estimate (1 s .. 1 h; default config.timeoutMs): telemetry only, never a limit (D10)
 *   resource, role ('setup' | 'consumer' | 'teardown'), after [entry names]: the D8 setup/consumer/teardown contract.
 * The run order is the declaration order (bound by the DAG digest): the engine never reorders entries. `after` may name only an
 * EARLIER entry, and for each declared resource every consumer must declare (directly or through `after`) every setup of it, and
 * every teardown every consumer, so a reset declared after a reader, or a reader with no declared setup, is refused at preflight and
 * init. Shared state no entry declares is not detectable (stated limit).
 */
export const earlyChecksOn = (S) => S?.config?.earlyChecks?.version === 1;
const EARLY_ENTRY_FIELDS = ['timeoutMs', 'resource', 'role', 'after'];
export const ENTRY_ROLES = ['setup', 'consumer', 'teardown'];
/** Every `after` ancestor of entry `name` (transitive) in `cmds` (validated entries). */
export function entryAncestors(cmds, name, seen = new Set()) {
  for (const a of cmds[name]?.after ?? []) if (!seen.has(a)) { seen.add(a); entryAncestors(cmds, a, seen); }
  return seen;
}
/**
 * PR-2 (S2-min host admission): `config.hostClaimRequired` (exactly { version: 1 }, opt-in, never defaulted, bound by the DAG
 * digest) makes the run-engine CLI ENTRY refuse a heavy command (drive, gate red|prove|ship-ready) that runs without an active
 * host claim (`host-admit.mjs run -- <engine command>`, engine-host-claim.mjs). Nothing inside the engine changes: no await,
 * no hold, no counter. It needs the durable placement (the claim is bound to the run's durable state file) and an explicit
 * `config.width` (the drive's claim weight is min(width, nodes): never a CPU-dependent default). The weight is recorded
 * occupancy, never a cap (ASTF-129: no heavy-slot maximum).
 */
export const hostClaimRequiredOn = (S) => S?.config?.hostClaimRequired?.version === 1;
/** The host-claim weight of a `drive` of this run: min(config.width, DAG nodes). Every node counts as heavy (no per-node class). */
export const driveWeight = (config, nodeCount) => Math.max(1, Math.min(config.width, nodeCount));
/**
 * Phase 0 G2, plan-time and ADVISORY only (never a refusal, never state): an explicit `config.width` below the size of the DAG's
 * first independent wave serializes nodes the DAG allows to overlap. No host ceiling (ASTF-129): the wave is sized by the DAG's
 * conflicts alone, with no maximum. Null when no width is declared (every ready node runs), when nothing is lost or the DAG cannot be scheduled (the real
 * validation reports that).
 */
export function widthAdvisory(config, nodes) {
  const width = config?.width, cap = nodes.length;
  if (width === undefined || width >= cap) return null; // no width declared: nothing is held back
  try {
    const plain = nodes.map(n => ({ id: n.id, deps: n.deps, reads: n.reads, writes: n.writes, resources: n.resources, risk: n.risk,
      complexity: n.complexity, model: n.modelTier, estimatedMemoryMb: n.estimatedMemoryMb }));
    const first = schedule({ phase: 'BUILD', nodes: plain, maxConcurrency: cap }).waves[0].nodes.length;
    return first > width ? { code: 'width_serializes_independent_nodes', width, independent_first_wave: first,
      note: `config.width ${width} runs ${first} independent nodes one after another; raise it to ${first} or record "parallelism: DEGRADED (reason)" in the plan` } : null;
  } catch { return null; }
}
function validateHostClaimRequired(c, nodeCount, bad) {
  if (c.hostClaimRequired === undefined) return;
  if (!(isObj(c.hostClaimRequired) && Object.keys(c.hostClaimRequired).join() === 'version' && c.hostClaimRequired.version === 1))
    bad('config.hostClaimRequired must be exactly { version: 1 }');
  if (c.durableRun === false) bad('config.hostClaimRequired needs the durable placement (config.durableRun false is the legacy one)');
  if (!Number.isInteger(c.width)) bad('config.hostClaimRequired needs an explicit config.width (the drive claim weight is min(width, nodes); without hostClaimRequired an absent width means node count)');
}
/**
 * PR-4b (S3-min, P4): `config.succession` (exactly { version: 1 }, bound by the DAG digest when declared) records in-run
 * successor generations (engine-succession.mjs) instead of the archive/new-run route. It is allowed exactly where the policy
 * table has a succession twin (engine-policy.mjs successionEligible, the ONE predicate): config.pinnedBase, the durable placement
 * (never config.durableRun false), no config.repoIdentity. ASTF-135: init supplies it (and config.pinnedBase) BY DEFAULT where
 * the run is eligible (factoryDefaults below). `config.redEnvironment` ({ setup: [{ cmd, args? }] }) declares how the base
 * worktree is prepared before RED renews there (D-RED); an empty setup is an explicit "nothing to install". It is read only on a
 * succession run; it may be declared without config.succession where init can supply succession (a durable run without
 * repoIdentity). A node's `redBaseline` [{ path, harness }] (on a RED-bearing node, same rule) names a designed baseline harness
 * for a file the candidate adds.
 */
export const successionOn = (S) => S?.config?.succession !== undefined;
const successionAllowed = (c) => successionEligible({ pinnedBase: c.pinnedBase !== undefined, durableRun: c.durableRun !== false, repoIdentity: c.repoIdentity !== undefined });
/** Whether init may supply config.succession to this config (factoryDefaults): a durable run without repoIdentity. */
const successionSuppliable = (c) => c.durableRun !== false && c.repoIdentity === undefined;
function validateSuccession(nodes, c, bad) {
  if (c.succession !== undefined) {
    if (!(isObj(c.succession) && Object.keys(c.succession).join() === 'version' && c.succession.version === 1)) bad('config.succession must be exactly { version: 1 }');
    if (!successionAllowed(c)) bad('config.succession needs config.pinnedBase, a durable run (not config.durableRun false) and no config.repoIdentity: a supervised run never reads the HEAD fallback');
  }
  if (c.redEnvironment !== undefined) {
    if (c.succession === undefined && !successionSuppliable(c)) bad('config.redEnvironment needs config.succession (a durable run without config.repoIdentity, where init supplies it)');
    const step = (x) => isObj(x) && Object.keys(x).every(k => ['cmd', 'args'].includes(k)) && typeof x.cmd === 'string' && x.cmd.length > 0
      && (x.args === undefined || strings(x.args));
    if (!(isObj(c.redEnvironment) && Object.keys(c.redEnvironment).join() === 'setup' && Array.isArray(c.redEnvironment.setup) && c.redEnvironment.setup.every(step)))
      bad('config.redEnvironment must be exactly { setup: [{ cmd, args? }] } (an empty setup declares that the base worktree needs nothing installed)');
  }
  for (const n of nodes) {
    if (n.redBaseline === undefined) continue;
    if (c.succession === undefined && !successionSuppliable(c)) bad(`node ${n.id}: redBaseline needs config.succession (a durable run without config.repoIdentity, where init supplies it)`);
    if (!Array.isArray(n.redBaseline) || !n.redBaseline.every(b => isObj(b) && Object.keys(b).sort().join() === 'harness,path' && normalRel(b.path) && normalRel(b.harness) && b.path !== b.harness)
      || new Set(n.redBaseline.map(b => b.path)).size !== n.redBaseline.length)
      bad(`node ${n.id}: redBaseline must be [{ path, harness }] of distinct normalized repository paths`);
    if (!(n.redSpecs ?? []).length) bad(`node ${n.id}: redBaseline belongs to a RED-bearing node (redSpecs)`);
  }
}
/**
 * THE DAG binding of a run (init, and the supervisor before it reads anything the DAG names): the digest of the DAG bytes listed in
 * the approved narrative (the plan outside its RUN-STATE block), else in exactly one DAG_BOUND event of this run.
 * -> 'plan' | 'dag_bound' | null (unbound).
 */
export function dagBinding(text, events, runId, dagDigest) {
  const narrative = text.slice(0, text.indexOf(BEGIN)) + text.slice(text.indexOf(END));
  const listed = narrative.includes(dagDigest) || narrative.includes(dagDigest.replace(/^sha256:/, 'sha256-'));
  const bound = events.filter(e => e.event === 'DAG_BOUND' && e.run_id === runId);
  return listed ? 'plan' : bound.length === 1 && normDigest(bound[0].dag_digest) === dagDigest ? 'dag_bound' : null;
}
/** ASTF-135: THE predicate of a run that follows its base and owes a declared RED environment (lib/red-environment.mjs, pure). */
export { REDENV_ADVICE, redEnvironmentMissing } from './lib/red-environment.mjs';
/** The remote a defaulted pin names when the DAG names none (the remote the Factory's workspaces fetch their base from). */
export const DEFAULT_PIN_REMOTE = 'origin';
/** The config.base a pinned run may name (validateEngineDag): a branch name; factoryDefaults supplies a pin only to such a base. */
export const pinnableBase = (b) => typeof b === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(b) && !b.includes('..');
/** ASTF-135: the base branch a config NAMES for its pin's checks (never a candidate's base read: that is baseRef), or null (absent, HEAD). */
export const namedBase = (c) => { const b = c?.base; return typeof b === 'string' && b !== 'HEAD' ? b : null; };
/**
 * ASTF-135 (BRD 6.6, 15.4, 15.5, 18.7): routine base-drift recovery by DEFAULT. Pure: the config init runs `config` with, given its
 * validated `nodes`, the run's actual `placement` ('durable'|'legacy') and `local` (null, or the { code, reason } refusal of the local
 * checks the pin itself makes: engine-base-read.mjs pinLocalRefusal). Eligible: no config.succession yet, the durable placement, no
 * config.repoIdentity, config.base naming a branch, either a declared config.redEnvironment or no RED that can ever run (D-RED runs
 * every RED of a succession run in an export of the base prepared by that declaration; it is never guessed), and no local refusal.
 * Then config.pinnedBase { remote } (when absent) and config.succession { version: 1 } are supplied; a declared value always wins and
 * nothing else changes. -> { config, applied: [field...], skipped: null } | { config (unchanged), applied: [], skipped: { code, reason } }.
 * The approved DAG bytes, the plan and START are never touched: the effective config is the run's S.config.
 */
export function factoryDefaults(config, nodes, { placement, local = null, remote = DEFAULT_PIN_REMOTE }) {
  const skip = (code, reason) => ({ config, applied: [], skipped: { code, reason } });
  if (config.succession !== undefined) return skip('declared', 'the approved DAG declares config.succession itself');
  if (placement !== 'durable') return skip('legacy_placement', 'a legacy (per-worktree) run has no succession twin');
  if (config.repoIdentity !== undefined) return skip('repo_identity', 'a config.repoIdentity run has no succession twin');
  if (!(typeof config.base === 'string' && config.base !== 'HEAD')) return skip('base_unnamed', 'config.base names no base branch: there is no remote base to follow');
  const base = namedBase(config);
  if (!pinnableBase(base)) return skip('base_not_a_branch', `config.base ${JSON.stringify(base)} is not a branch name a pinned base can follow`);
  if (redEnvironmentMissing(config, nodes, { placement }))
    return skip('red_environment_undeclared', 'RED can run in this run and the DAG declares no config.redEnvironment: RED on a moved base would have no prepared base tree');
  if (local) return skip(local.code, local.reason);
  const applied = [...(config.pinnedBase === undefined ? ['pinnedBase'] : []), 'succession'];
  return { config: { ...config, ...(config.pinnedBase === undefined ? { pinnedBase: { remote } } : {}), succession: { version: 1 } }, applied, skipped: null };
}
function validateEarlyChecks(c, bad) {
  if (c.earlyChecks === undefined) return;
  if (!(isObj(c.earlyChecks) && Object.keys(c.earlyChecks).join() === 'version' && c.earlyChecks.version === 1)) bad('config.earlyChecks must be exactly { version: 1 }');
  const cmds = c.testCommands ?? {}, names = Object.keys(cmds);
  for (const [i, name] of names.entries()) {
    const e = cmds[name];
    if (e.timeoutMs !== undefined && !(Number.isInteger(e.timeoutMs) && e.timeoutMs >= 1000 && e.timeoutMs <= 3600000))
      bad(`config.testCommands.${name}.timeoutMs must be an integer in [1000, 3600000] (the entry's own duration estimate, never a limit)`);
    if ((e.role === undefined) !== (e.resource === undefined)) bad(`config.testCommands.${name}: resource and role are declared together`);
    if (e.role !== undefined && !ENTRY_ROLES.includes(e.role)) bad(`config.testCommands.${name}.role must be ${ENTRY_ROLES.join('|')}`);
    if (e.resource !== undefined && !(typeof e.resource === 'string' && SAFE_NAME.test(e.resource))) bad(`config.testCommands.${name}.resource must be a safe name`);
    if (e.after !== undefined && !(strings(e.after) && new Set(e.after).size === e.after.length)) bad(`config.testCommands.${name}.after must be distinct entry names`);
    const later = (e.after ?? []).find(a => !names.slice(0, i).includes(a));
    if (later !== undefined) bad(`config.testCommands.${name}.after names ${J(later)}, which is not an entry declared before it: the run order is the `
      + 'declaration order (bound by the DAG digest) and the engine never reorders it; declare dependent entries in their order');
  }
  // D8: per declared resource, every consumer declares every setup, and every teardown every consumer (a reset after a reader is refused).
  const byRole = (res, role) => names.filter(n => cmds[n].resource === res && cmds[n].role === role);
  for (const res of new Set(names.map(n => cmds[n].resource).filter(r => r !== undefined))) {
    for (const [late, early] of [['consumer', 'setup'], ['teardown', 'consumer']]) for (const x of byRole(res, late)) {
      const missing = byRole(res, early).find(y => !entryAncestors(cmds, x).has(y));
      if (missing !== undefined) bad(`config.testCommands: undeclared interdependence on resource ${J(res)}: ${late} ${x} does not declare ${early} ${missing} `
        + `(directly or through after), so the order between them is undeclared (D8: a ${early} must be declared before, and named by, each ${late})`);
    }
  }
}
const NODE_FIELDS = ['id', 'deps', 'reads', 'writes', 'othersOwned', 'resources', 'risk', 'complexity', 'modelTier',
  'estimatedMemoryMb', 'promptFile', 'phase', 'role', 'evidence', 'redSpecs', 'unit', 'acceptance', 'checks'];
NODE_FIELDS.push('redBaseline'); // PR-4b (P4): a designed baseline harness for a file the candidate adds, only with config.succession
// REPAIR is never a DAG node: the engine dispatches repairs from review records only (it would fail 'dispatch refused').
const NODE_PHASES = ['BUILD', 'PROVE', 'SHIP'];
const PINNED_PLAN = /^\.specs\/plans\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md$/;

/**
 * Validate a `ship-ticket-engine-dag-v1` document; unknown fields anywhere throw `dag_invalid`.
 * With `ticket`, `candidateExclusions` must be exactly the pinned pair for it (any order) or absent
 * (then defaulted to it); without, it must at least have the pinned shape.
 */
export function validateEngineDag(doc, { ticket } = {}) {
  const bad = (m) => { throw coded('dag_invalid', m); };
  const only = (o, allowed, where) => { const x = Object.keys(o).filter(k => !allowed.includes(k)); if (x.length) bad(`unknown ${where} field(s): ${x}`); };
  if (!isObj(doc) || doc.schema !== DAG_SCHEMA) bad(`schema must be ${DAG_SCHEMA}`);
  only(doc, ['schema', 'config', 'nodes'], 'top-level');
  const c = doc.config;
  if (!isObj(c)) bad('config must be an object');
  only(c, CONFIG_FIELDS, 'config');
  if (typeof c.provider !== 'string') bad('config.provider required');
  if (!['subscription', 'api', undefined].includes(c.billing)) bad('config.billing must be subscription or api');
  if (c.width !== undefined && !(Number.isInteger(c.width) && c.width >= 1)) bad('config.width must be a positive integer');
  // D10: config.timeoutMs is an optional duration estimate (telemetry), never a limit; a present value is a positive integer.
  if (c.timeoutMs !== undefined && (!Number.isInteger(c.timeoutMs) || c.timeoutMs < 1)) bad('config.timeoutMs must be a positive integer');
  // ASTF-129: config.memoryBudgetMb is legacy, accepted for existing DAGs and ignored (no memory veto); its old shape is still checked.
  if (c.memoryBudgetMb !== undefined && c.memoryBudgetMb !== 'auto' && !(Number.isSafeInteger(c.memoryBudgetMb) && c.memoryBudgetMb > 0)) bad('config.memoryBudgetMb must be a positive integer or "auto" (legacy, ignored)');
  const ex = c.candidateExclusions;
  const pinned = ticket ? [`.specs/plans/${ticket}.md`, 'session-log.md'] : null;
  if (ex !== undefined && !(strings(ex) && (ticket ? exactExclusions(ex, ticket)
    : ex.length === 2 && new Set(ex).size === 2 && ex.includes('session-log.md') && ex.some(x => PINNED_PLAN.test(x)))))
    bad(`config.candidateExclusions must be exactly ['.specs/plans/${ticket ?? '<ticket>'}.md', 'session-log.md'] (no directories, no extras)`);
  if ((c.riskLabels !== undefined && !Array.isArray(c.riskLabels)) || !(c.riskLabels ?? []).every(l => typeof l === 'string' && Object.hasOwn(RISK_EVIDENCE, l)))
    bad(`config.riskLabels must be an array of ${Object.keys(RISK_EVIDENCE).join('|')}`);
  if (!isObj(c.testCommands ?? {})) bad('config.testCommands must map name -> { cmd, args, format? }');
  for (const [name, e] of Object.entries(c.testCommands ?? {})) {
    if (!SAFE_NAME.test(name) || !isObj(e)) bad(`config.testCommands.${name} must be a { cmd, args, format? } entry with a safe name`);
    only(e, ['cmd', 'args', 'format', 'evidence', ...(c.earlyChecks !== undefined ? EARLY_ENTRY_FIELDS : [])], `testCommands.${name}`);
    if (typeof e.cmd !== 'string' || !e.cmd || !strings(e.args ?? [])) bad(`config.testCommands.${name} needs cmd and args: [string]`);
    if (e.format !== undefined && !RUNNER_FORMATS.includes(e.format)) bad(`config.testCommands.${name}.format must be ${RUNNER_FORMATS.join('|')}`);
    const v = e.evidence;
    if (v === undefined) continue;
    if (!isObj(v)) bad(`config.testCommands.${name}.evidence must be an object`);
    only(v, ['report', 'covers', 'files', 'config_paths'], `testCommands.${name}.evidence`);
    if (c.testKinds === undefined || !e.format || v.report !== 'fd' || !strings(v.covers) || !v.covers.length || !strings(v.config_paths)
      || typeof v.files !== 'boolean' || v.files !== (e.args ?? []).includes('{files}'))
      bad(`config.testCommands.${name}.evidence needs config.testKinds, a format, report 'fd', non-empty covers, config_paths, and files true exactly when args hold {files}`);
  }
  if (c.testKinds !== undefined && !(isObj(c.testKinds) && Object.keys(c.testKinds).join() === 'policy' && c.testKinds.policy === 1)) bad('config.testKinds must be exactly { policy: 1 }');
  // S1 (P1): every new run is a durable run (lib/run-placement.mjs: state, log, usage, attempts and lock in the git common
  // dir; a persisted duration record per launched attempt, D10: telemetry only). `false` is the documented escape hatch to the legacy per-worktree
  // placement; `{ version: 1 }` states the default explicitly. An engine without S1 refuses the field (unknown config).
  if (c.durableRun !== undefined && c.durableRun !== false && !(isObj(c.durableRun) && Object.keys(c.durableRun).join() === 'version' && c.durableRun.version === 1))
    bad('config.durableRun must be false (the legacy per-worktree placement) or exactly { version: 1 }');
  validateEarlyChecks(c, bad);
  // PR-3 (STAB S4-min, P6, opt-in, UNQUALIFIED): stage obligations + plan feasibility; the policy itself is the approved
  // narrative's stage-policy-v1 line (stage-obligations.mjs). An engine without PR-3 refuses the field (unknown config).
  if (c.stagePolicy !== undefined && !(isObj(c.stagePolicy) && Object.keys(c.stagePolicy).join() === 'version' && c.stagePolicy.version === 1)) bad('config.stagePolicy must be exactly { version: 1 }');
  if (!Array.isArray(doc.nodes) || !doc.nodes.length) bad('nodes must be a non-empty array');
  const nodes = doc.nodes.map(n => {
    if (!isObj(n)) bad('node must be an object');
    only(n, NODE_FIELDS, `node ${n.id}`);
    if (!NODE_PHASES.includes(n.phase ?? 'BUILD')) bad(`node ${n.id}: phase must be ${NODE_PHASES.join('|')} (REVIEW is never dispatched; REPAIR only from a review record)`);
    if (typeof n.promptFile !== 'string') bad(`node ${n.id}: promptFile required`);
    for (const k of ['othersOwned', 'evidence', 'redSpecs']) if (n[k] !== undefined && !Array.isArray(n[k])) bad(`node ${n.id}: ${k} must be an array`);
    // ASTF-152 (BRD 9.8, 21.6): the Engine records RED by itself (`next` names `gate red` with no input specs), so every pin names its spec.
    // A plain path (`"spec/a.test.mjs"`) only bounded which files a model-supplied spec list could name: with no model input it can never reach RED.
    for (const r of n.redSpecs ?? []) if (!isObj(r) || typeof r.file !== 'string' || typeof r.name !== 'string' || !r.file || !r.name)
      bad(`node ${n.id}: every redSpecs entry must be a named spec { file, name } (a plain path cannot reach RED: the Engine supplies the specs, never a model)`);
    for (const r of (n.redSpecs ?? []).filter(isObj)) if (r.kind !== undefined && !SPEC_KINDS.has(r.kind)) bad(`node ${n.id}: redSpecs kind must be one of ${[...SPEC_KINDS].join(', ')}`);
    return { deps: [], reads: [], writes: [], othersOwned: [], resources: [], risk: [], complexity: 'medium', modelTier: 'inherit',
      estimatedMemoryMb: 0, phase: 'BUILD', evidence: [], redSpecs: [], ...n };
  });
  // othersOwned goes to the carrier as ownership paths (repoRelative there); hold it to the same rule as writes (harness validateNodes).
  for (const n of nodes) {
    if (!Array.isArray(n.othersOwned)) continue;
    const badPath = n.othersOwned.find(p => !normalRel(p));
    if (badPath !== undefined) bad(`node ${n.id}: othersOwned paths must be repository-relative and normalized`);
  }
  // The carrier refuses any worker that owns a plan root (no forged START); refuse it here, at init, not as a node_failed mid-run.
  for (const n of nodes) {
    const hit = [...(Array.isArray(n.writes) ? n.writes : []), ...(Array.isArray(n.othersOwned) ? n.othersOwned : [])].find(planArtifactPath);
    if (hit !== undefined) bad(`node ${n.id}: ${hit} is under a plan artifact root (.specs/.spec); workers may not own it, so write it from the orchestrator, not a node`);
  }
  try {
    const plain = nodes.map(n => ({ id: n.id, deps: n.deps, reads: n.reads, writes: n.writes, resources: n.resources, risk: n.risk,
      complexity: n.complexity, model: n.modelTier, estimatedMemoryMb: n.estimatedMemoryMb }));
    validateNodes({ phase: 'BUILD', nodes: plain });
    schedule({ phase: 'BUILD', nodes: plain, maxConcurrency: c.width }); // cycles, width
  } catch (e) { bad(e.message); }
  validateUnits(nodes, c, bad);
  validateSecurity(nodes, c, bad);
  validateHostClaimRequired(c, nodes.length, bad);
  validateSuccession(nodes, c, bad);
  if (c.auditRecord !== undefined && typeof c.auditRecord !== 'boolean') bad('config.auditRecord must be a boolean');
  if (c.pinnedBase !== undefined && !(isObj(c.pinnedBase) && Object.keys(c.pinnedBase).join() === 'remote' && typeof c.pinnedBase.remote === 'string'
    && SAFE_REMOTE.test(c.pinnedBase.remote))) bad('config.pinnedBase must be exactly { remote: <remote name> }');
  if (c.pinnedBase !== undefined && c.base !== undefined && !pinnableBase(c.base))
    bad('config.pinnedBase needs config.base to be absent, HEAD or a branch name');
  if (c.repoIdentity !== undefined && !(c.repoIdentity === true && c.pinnedBase !== undefined)) bad('config.repoIdentity must be exactly true and needs config.pinnedBase');
  return { schema: DAG_SCHEMA, nodes,
    // ASTF-212: no default width; a declared one keeps its pre-ASTF-212 key position (the recorded config's bytes do not move)
    config: { billing: 'subscription', ...(c.width !== undefined ? { width: c.width } : {}), modelMap: {}, riskLabels: [], testCommands: {}, ...c, candidateExclusions: [...(ex ?? pinned ?? [])] } };
}

/**
 * STAB-410 F-9, plan time only: every pair where a node READS a path that one of its TRANSITIVE dependents WRITES. Such a
 * write lands after the reader finished, so drift() would mark the reader stale and re-run it (before the freeze) or raise
 * post_freeze_drift (after). Overlap is equality or a whole-segment prefix in either direction, case-folded like the harness
 * collision rule; a glob counts by its literal prefix (the whole segments before the first segment holding a glob character),
 * so a glob without one overlaps everything (fail closed). Pure; `nodes` are validated DAG nodes (missing deps/reads/writes
 * are empty). Returns [{ reader, writer, read, write }] in node, read and dependent order, each pair once. Called ONLY by
 * run-engine `preflight`, never by validateEngineDag or init, so in-flight and legacy runs are untouched.
 */
const GLOB_CHAR = /[*?[\]{}!]/;
const literalPrefix = (p) => {
  const segs = String(p).toLowerCase().split('/');
  const i = segs.findIndex((x) => GLOB_CHAR.test(x));
  return (i < 0 ? segs : segs.slice(0, i)).join('/');
};
const pathsOverlap = (a, b) => {
  const x = literalPrefix(a), y = literalPrefix(b);
  return x === '' || y === '' || x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
};
export function dagReadWriteConflicts(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const children = new Map(list.map((n) => [n.id, []]));
  for (const n of list) for (const d of n.deps ?? []) children.get(d)?.push(n.id);
  const byId = new Map(list.map((n) => [n.id, n]));
  const out = [];
  for (const n of list) {
    const reads = n.reads ?? [];
    if (!reads.length) continue;
    const seen = new Set(), dependents = [], stack = [...(children.get(n.id) ?? [])];
    while (stack.length) { const id = stack.shift(); if (seen.has(id) || id === n.id) continue; seen.add(id); dependents.push(id); stack.push(...(children.get(id) ?? [])); }
    dependents.sort((a, b) => list.indexOf(byId.get(a)) - list.indexOf(byId.get(b)));
    for (const read of reads) for (const id of dependents) for (const write of byId.get(id).writes ?? []) {
      if (pathsOverlap(read, write)) out.push({ reader: n.id, writer: id, read, write });
    }
  }
  return out;
}

/** A unit tagged node collapses into its unit; any other node is its own vertex (for unit cycles and order). */
export const unitVertex = (n) => (n.unit !== undefined ? `u:${n.unit}` : `n:${n.id}`);

/**
 * The opt-in Wave 2a fields (absent by default): `unit` (a safe id distinct from every node id and
 * testCommands name), `checks` (testCommands names; needs `unit`), `acceptance` (ids from
 * config.acceptanceIds, the approved plan's acceptance criteria). Once any node has `acceptance`,
 * every id of config.acceptanceIds must be mapped to at least one node. Units may not form a cycle
 * (also through unit-less nodes), or a unit's checks could wait on its own dependents.
 * `config.unitRecheckCeiling` (Wave 2b-i, needs a unit) is the run-wide unit re-check allowance, reported and never a
 * stop (D11; engine-units.mjs DEFAULT_UNIT_RECHECK_CEILING when absent; never defaulted into the config).
 * `config.unitReview` (Wave 2b-ii, boolean, needs a unit; never defaulted, so the DAG digest covers
 * it only when set): `true` makes every unit need an accepted, current unit review chain
 * (engine-unit-review.mjs) before `gate review` and `gate ship-ready`.
 */
function validateUnits(nodes, c, bad) {
  const ids = new Set(nodes.map(n => n.id)), cmds = Object.keys(c.testCommands ?? {});
  for (const n of nodes) {
    if (n.unit !== undefined && !(typeof n.unit === 'string' && SAFE_NAME.test(n.unit) && n.unit !== '__proto__')) bad(`node ${n.id}: unit must be a safe id`);
    if (n.unit !== undefined && (ids.has(n.unit) || cmds.includes(n.unit))) bad(`node ${n.id}: unit ${n.unit} collides with a node id or testCommands name`);
    if (n.checks !== undefined) {
      if (!strings(n.checks)) bad(`node ${n.id}: checks must be testCommands names`);
      if (n.unit === undefined) bad(`node ${n.id}: checks need a unit`);
      const unknown = n.checks.filter(x => !cmds.includes(x));
      if (unknown.length) bad(`node ${n.id}: unknown check(s) ${unknown} (not in config.testCommands)`);
      if (n.checks.some(x => c.testCommands[x].evidence)) bad(`node ${n.id}: a unit check cannot be an evidence runner (it needs the report channel)`);
    }
    if (n.acceptance !== undefined && !strings(n.acceptance)) bad(`node ${n.id}: acceptance must be acceptance criterion ids`);
  }
  const cap = c.unitRecheckCeiling;
  if (cap !== undefined && !(Number.isInteger(cap) && cap >= 0 && cap <= 100)) bad('config.unitRecheckCeiling must be an integer 0..100');
  if (cap !== undefined && !nodes.some(n => n.unit !== undefined)) bad('config.unitRecheckCeiling needs a node with a unit');
  if (c.unitReview !== undefined && typeof c.unitReview !== 'boolean') bad('config.unitReview must be a boolean');
  if (c.unitReview !== undefined && !nodes.some(n => n.unit !== undefined)) bad('config.unitReview needs a node with a unit');
  const acc = c.acceptanceIds;
  // Wave 3: the final review must cover every mapped acceptance id; without ids that would pass vacuously.
  if (c.unitReview === true && acc === undefined) bad('config.unitReview needs config.acceptanceIds (the approved plan\'s acceptance criterion ids, each mapped to a node)');
  if (acc !== undefined && !(strings(acc) && acc.length && acc.every(Boolean) && new Set(acc).size === acc.length))
    bad('config.acceptanceIds must be unique non-empty strings');
  if (acc === undefined && nodes.some(n => n.acceptance !== undefined)) bad('node acceptance needs config.acceptanceIds (the approved plan\'s acceptance criterion ids)');
  if (acc !== undefined) {
    const unknown = [...new Set(nodes.flatMap(n => n.acceptance ?? []))].filter(x => !acc.includes(x));
    if (unknown.length) bad(`acceptance id(s) ${unknown} are not in config.acceptanceIds`);
    const unmapped = acc.filter(id => !nodes.some(n => (n.acceptance ?? []).includes(id)));
    if (unmapped.length) bad(`acceptance criteria mapped to no node: ${unmapped}`);
  }
  if (!nodes.some(n => n.unit !== undefined)) return;
  const byId = Object.fromEntries(nodes.map(n => [n.id, n])), edges = new Map();
  for (const n of nodes) for (const d of n.deps) {
    const from = unitVertex(byId[d]), to = unitVertex(n);
    if (from !== to) edges.set(from, new Set([...(edges.get(from) ?? []), to]));
  }
  const state = new Map();
  const visit = (v, path) => {
    if (state.get(v) === 'done') return;
    if (state.get(v) === 'open') bad(`units form a cycle: ${[...path, v].join(' -> ')}`);
    state.set(v, 'open');
    for (const w of edges.get(v) ?? []) visit(w, [...path, v]);
    state.set(v, 'done');
  };
  for (const n of nodes) visit(unitVertex(n), []);
}

/** Transitive dependents of `ids`, including `ids`. */
export function closure(S, ids) {
  const out = new Set(ids);
  for (let grew = true; grew;) {
    grew = false;
    for (const [id, n] of Object.entries(S.nodes)) if (!out.has(id) && n.deps?.some(d => out.has(d))) { out.add(id); grew = true; }
  }
  return [...out].sort();
}

/**
 * Ancestors of `until` (inclusive), or null for no limit. A dependency in another unit counts as done
 * only once its whole unit is verified (engine-units.mjs depDone), so every member of such a unit
 * (and its ancestors) is in scope too.
 */
export function scope(S, until) {
  if (!until) return null;
  if (!S.nodes[until]) throw coded('bad_context', `unknown node ${until}`);
  const out = new Set([until]);
  for (const id of out) for (const d of S.nodes[id].deps) {
    out.add(d);
    const u = S.nodes[d].unit;
    if (u !== undefined && u !== S.nodes[id].unit) for (const m of Object.values(S.nodes)) if (m.unit === u) out.add(m.id);
  }
  return out;
}

/** True when `p` equals or sits under one of `roots`. */
export const under = (p, roots) => roots.some(r => p === r || p.startsWith(r + '/'));
export const overlap = (p, q) => p === q || p.startsWith(q + '/') || q.startsWith(p + '/');

/** Whether provider output reports success (claude JSON without is_error; a codex agent message). */
export function providerOk(provider, out) {
  if (out === null) return false;
  if (provider === 'claude') { try { return JSON.parse(out).is_error !== true; } catch { return false; } }
  if (provider === 'codex') return out.split(/\r?\n/).some(l => { try { const e = JSON.parse(l); return e.type === 'item.completed' && e.item?.type === 'agent_message'; } catch { return false; } });
  return true;
}

/**
 * Why a worker has not finished, from its structured `ship-ticket-report` (worker-report.mjs): its `blockers`, and
 * `needs_outside_ownership` (the brief tells it to stop and report there). [] when the report is absent,
 * unstructured or lists neither. Worker text is single-lined and capped before it reaches a reason (Q-F2).
 */
export function workerBlockers(provider, out) {
  if (out === null) return [];
  const r = parseWorkerReport(finalMessage(provider, out).text);
  if (r.status !== 'structured') return [];
  const clean = (v) => v.replace(/\s+/g, ' ').trim().slice(0, 200);
  return [...r.report.blockers.slice(0, 10).map(b => 'blocker: ' + clean(b)),
    ...r.report.needs_outside_ownership.slice(0, 10).map(b => 'needs outside ownership: ' + clean(b))];
}

// ---- gate CLI inputs ------------------------------------------------------------------------

const nonEmptyString = (v) => typeof v === 'string' && v.length > 0;
/** A reassess input surface: exactly { boundary_id, kind, path, principals[] }; the boundary id obeys BOUNDARY_ID and the pair-id round trip. */
const surfaceShape = (s) => isObj(s) && Object.keys(s).length === 4 && ['boundary_id', 'kind', 'path', 'principals'].every(k => Object.hasOwn(s, k))
  && typeof s.boundary_id === 'string' && BOUNDARY_ID.test(s.boundary_id) && pairRoundTrips(s.boundary_id, 'VAPT-API-01')
  && nonEmptyString(s.kind) && nonEmptyString(s.path) && Array.isArray(s.principals) && s.principals.length > 0 && s.principals.every(nonEmptyString);

/**
 * B59 (ASTF-183), pure: why the accepted SHIP_READY of X must not ship on its proof, or null. `okSeq` is the seq of the latest
 * accepted ship-ready decision (a same-candidate re-acceptance keeps S.ship_ready.seq, so the decision orders, not the record).
 *   - the local proof is not bound to X, did not run, or a command of it did not pass;
 *   - a prove generation of X completed without passing after that decision (an early check, an entry or a control);
 *   - a failure of X on the proof's merge base is recorded and unresolved (an interrupted later run left it without a verdict).
 */
export function proofShipBlock(S, X, okSeq) {
  const lp = S?.local_proof, g = S?.prove_generation;
  if (lp?.candidate_id !== X) return `the local proof is not bound to ${X}`;
  if (!(Array.isArray(lp?.commands) && lp.commands.length && lp.commands.every(c => c?.result === 'pass'))) return `the local proof of ${X} did not pass`;
  if (g?.candidate_id === X && g.state === 'completed' && g.ok === false && (g.completed_seq ?? Infinity) >= (okSeq ?? 0)) return `prove generation ${g.id} of ${X} did not pass after SHIP_READY`;
  const open = openFailure(S, X, lp.inputs?.merge_base);
  return open ? `proof failure ${open.id} of ${X} is unresolved` : null;
}

/**
 * B59, pure: THE predicate of a failure that holds the code (candidate, merge base): a verification row, no diagnosed re-run
 * consumed it, no newer failure of the same code superseded it. A merge base that could not be read, on the record or in the
 * query, matches any (fails closed). The latest such record, or null. Used by the hold (engine-prove.mjs) and proofShipBlock.
 */
export function openFailure(S, candidate, mergeBase) {
  return (S?.proof_failures ?? []).findLast(r => r?.candidate_id === candidate && (r.merge_base == null || mergeBase == null || r.merge_base === mergeBase)
    && (r.failed ?? []).some(f => f?.class === 'verification') && !r.rerun && !r.superseded_by) ?? null;
}

/** B59 (ASTF-183): how a failed proof is diagnosed; only transient_infrastructure re-runs unchanged code (engine-prove.mjs proofHoldRefusal). */
export const PROOF_CLASSIFICATIONS = ['transient_infrastructure', 'flaky_test', 'implementation_defect'];
/** The accepted input fields of each gate (exported for the supervisor, which passes only these to gate review). */
export const GATE_FIELDS = {
  red: ['node', 'command', 'specs', 'addendum'],
  reassess: ['classifications', 'surfaces'],
  review: ['review_execution', 'kind', 'artifacts', 'primary', 'second_opinion', 'reconciliation', 'graded_artifacts', 'repair_ownership', 'repair_prompt_file',
    'units_consumed', 'reviewed_merge_base'],
  'ship-ready': ['risk_evidence', 'artifacts', 'exclusions', 'candidate_id', 'proof_diagnosis'],
  rca: ['cause', 'evidence', 'remedy', 'verification', 'paths', 'finding_keys', 'ref'], // ASTF-137: the root-cause analysis and its remedy (engine-rca.mjs)
  prove: ['proof_diagnosis'], // S5: everything prove runs comes from the bound DAG and the base's early-check declaration; B59: a failure's diagnosis
  'unit-review': ['unit', 'review_execution', 'kind', 'approved_plan_digest', 'dag_digest', 'base_commit', 'primary', 'second_opinion',
    'reconciliation', 'graded_artifacts', 'repair_ownership', 'repair_prompt_file'],
};

/**
 * Validate a gate input document; unknown fields or wrong types throw `bad_input` (a usage error).
 * Inputs only select: a RED command, format, resources and timeout come from the bound DAG, and
 * local proof is produced by the engine (never accepted from the input).
 */
export function gateInput(kind, doc) {
  const bad = (m) => { throw coded('bad_input', `gate ${kind}: ${m}`); };
  if (!Object.hasOwn(GATE_FIELDS, kind ?? '')) bad('kind must be red, review, ship-ready, unit-review, reassess, rca or prove');
  if (!isObj(doc)) bad('input must be a JSON object');
  const extra = Object.keys(doc).filter(k => !GATE_FIELDS[kind].includes(k));
  if (extra.length) bad(`unknown input field(s): ${extra.join(', ')} (commands, formats, resources and local proof come from the bound DAG)`);
  if (kind === 'red') {
    if (typeof doc.node !== 'string') bad('node is a required string');
    if (doc.command !== undefined && typeof doc.command !== 'string') bad('command selects a config.testCommands entry by name');
    if (doc.specs !== undefined && !(Array.isArray(doc.specs) && doc.specs.every(x => isObj(x) && typeof x.file === 'string' && typeof x.name === 'string')))
      bad('specs must be [{ file, name }]');
    if (doc.addendum !== undefined && !(typeof doc.addendum === 'string' && SAFE_NAME.test(doc.addendum))) bad('addendum names a trusted SECURITY_ADDENDUM addendum_id');
  }
  if (kind === 'reassess' && doc.classifications !== undefined && !(Array.isArray(doc.classifications) && doc.classifications.every(c => isObj(c)
    && typeof c.signal_id === 'string' && c.signal_id.length > 0 && Object.keys(c).every(k => ['signal_id', 'facts', 'evidence', 'reason'].includes(k)))))
    bad('classifications must be [{ signal_id, facts?, evidence?, reason? }] (security-plan.mjs reassess)');
  if (kind === 'reassess' && doc.surfaces !== undefined && !(Array.isArray(doc.surfaces) && doc.surfaces.every(surfaceShape)))
    bad('surfaces must be [{ boundary_id, kind, path, principals: [string] }] with a printable boundary id that round-trips as a pair id (security-plan.mjs select surfaces)');
  if (['review', 'unit-review'].includes(kind) && doc.repair_prompt_file !== undefined && typeof doc.repair_prompt_file !== 'string') bad('repair_prompt_file must be a path');
  if (['review', 'unit-review'].includes(kind) && doc.repair_ownership !== undefined && !strings(doc.repair_ownership)) bad('repair_ownership must be paths');
  if (kind === 'rca') {
    for (const k of ['cause', 'remedy', 'verification', 'ref']) if (doc[k] !== undefined && typeof doc[k] !== 'string') bad(`${k} must be a string`);
    for (const k of ['evidence', 'paths', 'finding_keys']) if (doc[k] !== undefined && !(Array.isArray(doc[k]) && doc[k].every(x => typeof x === 'string'))) bad(`${k} must be a list of strings`);
  }
  if (kind === 'unit-review') {
    for (const k of ['unit', 'approved_plan_digest', 'dag_digest', 'base_commit']) if (typeof doc[k] !== 'string' || !doc[k]) bad(`${k} is a required string`);
  }
  if (doc.proof_diagnosis !== undefined) { // B59 (ASTF-183, engine-prove.mjs proofHoldRefusal): the shape; whom it names is the gate's
    const d = doc.proof_diagnosis;
    if (!isObj(d) || Object.keys(d).some(k => !['failure', 'classification', 'diagnosis', 'remediation'].includes(k))) bad('proof_diagnosis must be { failure, classification, diagnosis, remediation }');
    if (typeof d.failure !== 'string' || !d.failure) bad('proof_diagnosis.failure names a proof failure record (S.proof_failures[].id)');
    if (!PROOF_CLASSIFICATIONS.includes(d.classification)) bad(`proof_diagnosis.classification must be one of ${PROOF_CLASSIFICATIONS.join(', ')}`);
    for (const k of ['diagnosis', 'remediation']) if (typeof d[k] !== 'string' || !d[k].trim() || d[k].length > 4000) bad(`proof_diagnosis.${k} must be a non-empty string of at most 4000 characters`);
  }
  if (doc.artifacts !== undefined && !(isObj(doc.artifacts) && Object.values(doc.artifacts).every(v => typeof v === 'string'))) bad('artifacts must map name -> path');
  if (kind === 'ship-ready') {
    if (doc.exclusions !== undefined && !strings(doc.exclusions)) bad('exclusions must be strings');
    if (doc.candidate_id !== undefined && typeof doc.candidate_id !== 'string') bad('candidate_id must be a string');
    if (doc.risk_evidence !== undefined && !(Array.isArray(doc.risk_evidence)
      && doc.risk_evidence.every(e => isObj(e) && typeof e.kind === 'string' && typeof e.path === 'string' && Object.keys(e).length === 2)))
      bad('risk_evidence must be [{ kind, path }] (red_accepted is derived from engine state)');
  }
  return doc;
}

/**
 * RED specs pinned by the DAG node: its `{file,name}` entries, used as-is (input specs, if any, must equal them).
 * ASTF-152: a plain path entry no longer exists (validateEngineDag refuses it): the Engine supplies the specs, never a model.
 */
export function pinnedSpecs(node, specs, addendumSpecs) {
  // A trusted SECURITY_ADDENDUM's named specs for this node are the pin source when given (gate red --addendum).
  if (addendumSpecs !== undefined) {
    if (!addendumSpecs.length) return { code: 'spec_unpinned', reason: `the addendum names no spec for node ${node.id}` };
    if (specs && JSON.stringify(specs) !== JSON.stringify(addendumSpecs)) return { code: 'spec_unpinned', reason: 'input specs differ from the addendum specs' };
    return { specs: addendumSpecs };
  }
  const pinned = node.redSpecs ?? [];
  const named = pinned.filter(isObj);
  if (named.length) {
    if (specs && JSON.stringify(specs) !== JSON.stringify(named)) return { code: 'spec_unpinned', reason: 'input specs differ from the DAG redSpecs' };
    return { specs: named };
  }
  return { code: 'spec_unpinned', reason: `node ${node.id} declares no named redSpecs entry { file, name }` };
}

/** The RED runner the input selects among the DAG's formatted testCommands (the only one when unnamed). */
export function redRunner(config, name) {
  const runners = Object.entries(config.testCommands ?? {}).filter(([, e]) => e.format);
  const pick = name ?? (runners.length === 1 ? runners[0][0] : undefined);
  const hit = runners.find(([k]) => k === pick);
  return hit ? { name: hit[0], ...hit[1] } : null;
}

/** ASTF-149: whether a runner entry names every spec file verbatim as an argument (the reach test preflight applies, BRD 9.8, 21.6). */
export const runnerNames = (e, specs) => specs.every(s => (e.args ?? []).includes(s.file));

/**
 * The formatted non-evidence runners that name this node's RED spec set: the node-specific choice `gate red` is owed with.
 * Exactly one is an executable choice; zero or several is not (the caller refuses rather than guessing).
 */
export function redRunnersFor(config, node) {
  const specs = pinnedSpecs(node).specs ?? [];
  return Object.keys(config.testCommands ?? {}).map(k => redRunner(config, k)).filter(e => e && e.evidence === undefined && specs.length && runnerNames(e, specs)).map(e => e.name);
}

/**
 * Risk evidence with `red_accepted` derived from accepted RED gates in engine state and `exists`
 * from the `exists(path)` probe (engine-io.mjs evidenceExists), never from input. `stale(ev)` is true when the RED's spec bytes changed.
 */
export const boundRiskEvidence = (S, list, exists, stale = () => true) => list.map(e => ({ ...e,
  // ASTF-184 (BRD 9.7, 14.4): a *-spec kind is satisfied only by an accepted RED of a named spec that declares that same kind and file
  // the kind comes from the bound DAG's named pin, never from the evidence (gate input cannot carry a kind)
  red_accepted: Object.values(S.gates?.red ?? {}).some(ev => !stale(ev) && (S.nodes?.[ev.node]?.redSpecs ?? []).some(p => isObj(p) && p.file === e.path && p.kind === e.kind
    && (ev.specs ?? []).some(s => s.file === p.file && s.name === p.name))),
  exists: typeof e.path === 'string' && e.path.length > 0 && exists(e.path) }));
