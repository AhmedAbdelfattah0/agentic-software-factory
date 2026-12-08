/**
 * ASTF-135 (BRD 6.6, 15.4, 15.5): THE rule that a run which follows its base in-run declares how a checkout of that base is prepared
 * for RED (`config.redEnvironment`). Pure: no import, no I/O, so the engine (engine-dag.mjs factoryDefaults, run-engine.mjs preflight
 * and init) and the planning commands that produce a batch manifest (wave.mjs one, which may not import engine internals) apply the
 * SAME predicate to a declared `config.succession` and to the succession init supplies by default.
 */

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The one actionable reason a RED-capable plan without a declared RED environment is refused (preflight, init after the cutoff, wave.mjs one). */
export const REDENV_ADVICE = 'this run can run RED (a node pins redSpecs, or policy 2 has a RED runner) and the DAG declares no config.redEnvironment: '
  + 'add "redEnvironment": { "setup": [ { "cmd": ..., "args": [...] } ] } to the DAG config (the steps that prepare a fresh checkout of the approved base '
  + 'for RED, such as installing dependencies; "setup": [] when none are needed), so routine base drift is recovered by default (plan.md)';

/**
 * Whether RED can ever run in a run of this config and these nodes: a node pins RED specs, or (policy 2) a security addendum may add
 * pairs whose RED runs on one of the DAG's RED runners (a formatted testCommands entry without evidence, engine-gates.mjs redGate).
 * Nodes are fixed at init; deviations and corrections add no node and no redSpecs (engine-deviation.mjs, engine-succession.mjs).
 */
export const redPossible = (c, nodes) => (nodes ?? []).some((n) => (n?.redSpecs ?? []).length > 0)
  || (c?.securityPolicy === 2 && Object.values(c?.testCommands ?? {}).some((e) => isObj(e) && e.format !== undefined && e.evidence === undefined));

/**
 * Whether the run follows its base in-run: `config.succession` declared, or one init supplies by default (a durable run, no
 * config.repoIdentity, config.base naming a branch). `placement`: the run's actual placement when known ('durable'|'legacy'), else
 * the DAG's own (config.durableRun false is legacy).
 */
export const successionExpected = (c, { placement } = {}) => c?.succession !== undefined
  || ((placement ?? (c?.durableRun === false ? 'legacy' : 'durable')) === 'durable' && c?.repoIdentity === undefined && typeof c?.base === 'string' && c.base !== 'HEAD');

/** THE predicate: a run that follows its base, can run RED and declares no config.redEnvironment. */
export const redEnvironmentMissing = (c, nodes, opts) => isObj(c) && c.redEnvironment === undefined && successionExpected(c, opts) && redPossible(c, nodes);

/**
 * ASTF-135: runs whose trusted START was approved before this instant were approved before recovery became the default. init keeps
 * them as approved, never asking for a re-approval: a RED-capable run without a RED environment runs as before (a declared succession
 * as written; a defaulted one is a recorded skip), and a supplied pin that would change what init admits (a check that reads the base)
 * is a recorded skip. Later ones are refused at init like at preflight (red_environment_required) and keep every check on the pinned
 * base. Finalized by the owner at merge, as SECURITY_POLICY_CUTOFF. ASTF-173: also the only runs an unsupervised run may be taken over
 * from without a wave line (wave.mjs checkPlanBinding): a plan approved later always carries its wave line.
 */
export const RECOVERY_DEFAULTS_CUTOFF = '2026-12-09T00:00:00.000Z';
/** Whether a START was approved strictly before RECOVERY_DEFAULTS_CUTOFF (approved_at, else timestamp; missing or unparseable fails closed). */
export function recoveryDefaultsLegacy(start) {
  const at = start?.approved_at ?? start?.timestamp;
  const t = typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isFinite(t) && t < Date.parse(RECOVERY_DEFAULTS_CUTOFF);
}
