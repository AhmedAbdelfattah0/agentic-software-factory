#!/usr/bin/env node
/**
 * Portable, advisory execution harness. Node >= 22, no dependencies.
 * Never executes model calls, starts containers, or deletes resources.
 * PLAN is intentionally excluded from model routing and scheduling.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { cpus, freemem, totalmem } from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { redirectToPinned } from './engine-runtime.mjs'; // ASTF-131

export const PHASES = Object.freeze(['UNDERSTAND', 'BUILD', 'PROVE', 'REVIEW', 'SHIP', 'REPAIR']);
const VALID_MODELS = new Set(['economy', 'balanced', 'strong', 'inherit']);
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const HIGH_RISK = new Set(['security', 'auth', 'tenancy', 'payments', 'migration', 'schema', 'shared-contract', 'concurrency']);
const RESOURCE_PREFIXES = ['port:', 'db:', 'cache:', 'docker:', 'fixture:', 'generator:', 'lock:'];

/**
 * True when `moduleUrl` is the script Node was asked to run (POSIX and Windows) and it is to run here.
 *
 * ASTF-131: the ONE CLI entry rule of every run-scoped script. Invoked for a run pinned to a Factory version (`--repo <dir>
 * --ticket <key>`, or an approved plan's path: engine-runtime.mjs runLocator), from anywhere but that run's pinned copy, the script is executed by the same script
 * of the pinned copy instead: this returns false with process.exitCode set to the copy's exit code (2 with the refusal on
 * stderr when the pin cannot be resolved). `{ pinned: false }`: run-engine.mjs, which hands over in-process itself.
 * Not a pure predicate: call it only in a script's CLI entry block.
 */
export function isEntrypoint(moduleUrl, { pinned = true, rebuild = true, wrapped = false, readOnly } = {}) {
  const script = process.argv[1];
  if (!script) return false;
  let resolved = script;
  try { resolved = realpathSync(script); } catch { /* fall back to the given path */ }
  if (!(pathToFileURL(resolved).href === moduleUrl || pathToFileURL(script).href === moduleUrl)) return false;
  if (!pinned) return true;
  const handed = redirectToPinned(moduleUrl, process.argv.slice(2), { rebuild, wrapped, ...(readOnly ? { readOnly } : {}) });
  if (handed === null) return true;
  if (handed.signal) process.kill(process.pid, handed.signal); // the copy was signalled: so is this process (cancellation stays visible)
  process.exitCode = handed.code;
  return false;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function nonemptyString(value, label) {
  assert(typeof value === 'string' && value.length > 0, label + ' must be a nonempty string');
  return value;
}

function normalizedPaths(paths, label) {
  assert(Array.isArray(paths), label + ' must be an array');
  return paths.map(path => {
    nonemptyString(path, label + ' path');
    assert(!path.startsWith('/') && !/^[A-Za-z]:/.test(path) && !path.includes('\\') && !path.split('/').some(p => p === '..' || p === '.' || !p),
      label + ' paths must be repository-relative and normalized');
    return path.replace(/\/$/, '');
  });
}

// Case-folded: on a case-insensitive filesystem Src/x and src/x are one file, so
// treat them as colliding (conservative: may serialize two distinct paths).
// Symlink aliases are not resolved here; this helper is pure and repo-unaware.
function pathCollision(a, b) {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}

/** ASTF-179: a resource named `<prefix>:<name>:R` is a shared read of `<prefix>:<name>`; two readers do not conflict, a reader and a writer do. */
const resourceBase = (r) => r.replace(/:R$/, '');
const resourcesConflict = (a, b) => a.some(r => b.some(q => resourceBase(r) === resourceBase(q) && !(r.endsWith(':R') && q.endsWith(':R'))));
function conflicts(a, b) {
  if (resourcesConflict(a.resources, b.resources)) return true;
  if (a.writes.some(p => b.writes.some(q => pathCollision(p, q)))) return true;
  if (a.writes.some(p => b.reads.some(q => pathCollision(p, q)))) return true;
  if (b.writes.some(p => a.reads.some(q => pathCollision(p, q)))) return true;
  return false;
}

export function validateNodes(input) {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'input must be an object');
  assert(PHASES.includes(input.phase), 'PLAN is protected: harness supports UNDERSTAND, BUILD, PROVE, REVIEW, SHIP, REPAIR only');
  assert(Array.isArray(input.nodes) && input.nodes.length <= 100, 'nodes must be an array of at most 100');
  const ids = new Set();
  const nodes = input.nodes.map(node => {
    assert(node && typeof node === 'object' && !Array.isArray(node), 'node must be an object');
    assert(typeof node.id === 'string' && SAFE_ID.test(node.id), 'invalid node id');
    assert(!ids.has(node.id), 'duplicate node id: ' + node.id);
    ids.add(node.id);
    const deps = node.deps ?? [];
    assert(Array.isArray(deps) && deps.every(x => typeof x === 'string'), 'deps must be an array of ids');
    const resources = node.resources ?? [];
    assert(Array.isArray(resources) && resources.every(x => typeof x === 'string'
      && RESOURCE_PREFIXES.some(prefix => x.startsWith(prefix)) && !/[\r\n]/.test(x)),
      'resources must use explicit port:/db:/cache:/docker:/fixture:/generator:/lock: names');
    assert(new Set(resources).size === resources.length, 'duplicate resource');
    const risk = node.risk ?? [];
    assert(Array.isArray(risk) && risk.every(x => typeof x === 'string'), 'risk must be an array');
    assert(risk.every(x => HIGH_RISK.has(x)), 'unknown risk label (allowed: ' + [...HIGH_RISK].join(', ') + ')');
    if (node.model !== undefined) assert(VALID_MODELS.has(node.model), 'invalid model tier');
    assert(node.severity === undefined || ['STANDARD', 'ELEVATED'].includes(node.severity), 'severity must be STANDARD or ELEVATED');
    assert(node.estimatedMemoryMb === undefined || (Number.isSafeInteger(node.estimatedMemoryMb) && node.estimatedMemoryMb >= 0),
      'estimatedMemoryMb must be a nonnegative integer');
    return { id: node.id, deps, resources, reads: normalizedPaths(node.reads ?? [], 'reads'),
      writes: normalizedPaths(node.writes ?? [], 'writes'), risk, complexity: node.complexity ?? 'medium', severity: node.severity,
      model: node.model, estimatedMemoryMb: node.estimatedMemoryMb ?? 0 };
  });
  for (const n of nodes) {
    assert(!n.deps.includes(n.id), 'self dependency: ' + n.id);
    assert(new Set(n.deps).size === n.deps.length, 'duplicate dependency: ' + n.id);
    for (const d of n.deps) assert(ids.has(d), 'unknown dependency: ' + d);
    assert(['low', 'medium', 'high'].includes(n.complexity), 'invalid complexity: ' + n.id);
  }
  return nodes;
}

/**
 * Safe tier advice only; the host maps a tier to a real model ID. Escalation
 * (REVIEW, high risk, high complexity) always wins over a requested tier. A
 * cheaper tier is advised only when the caller explicitly asks for it or marks
 * the node low-complexity; otherwise the answer is `inherit` (the host's own
 * model), so the harness never introduces an implicit downgrade.
 */
export function routeModel(phase, node) {
  assert(PHASES.includes(phase), 'PLAN model selection is immutable and unsupported');
  if (phase === 'REVIEW') return 'strong'; // preserve independent review quality
  const risk = node.risk ?? [];
  assert(Array.isArray(risk) && risk.every(r => HIGH_RISK.has(r)), 'unknown risk label (allowed: ' + [...HIGH_RISK].join(', ') + ')');
  if (risk.length) return 'strong';
  // ASTF-138/139 (BRD 4.1-4.3): the recorded severity routes by ROLE, never one tier for every operation. ELEVATED puts the
  // assurance roles (PROVE adversarial work, REPAIR of reviewed defects) on the strong tier; implementation and the other
  // phases follow complexity, but a sensitive task is never routed to the economy tier. REVIEW is strong above.
  assert(node.severity === undefined || ['STANDARD', 'ELEVATED'].includes(node.severity), 'severity must be STANDARD or ELEVATED');
  const elevated = node.severity === 'ELEVATED';
  if (elevated && (phase === 'PROVE' || phase === 'REPAIR')) return 'strong';
  if (node.complexity === 'high') return 'strong';
  let tier;
  if (node.model) {
    assert(VALID_MODELS.has(node.model), 'invalid model tier');
    tier = node.model;
  } else tier = node.complexity === 'low' ? 'economy' : 'inherit';
  return elevated && tier === 'economy' ? 'inherit' : tier;
}

/**
 * Risk label -> evidence kinds `gate ship-ready` requires (plan P1-5). Additive
 * only: labels add kinds and never remove a gate. Kinds ending in `-spec` also
 * need accepted RED. `shared-contract` is a known routing label with no evidence
 * kind in the plan table yet; `ui` is an evidence-only label (not a routing one).
 */
export const RISK_EVIDENCE = Object.freeze({
  concurrency: Object.freeze(['interleaving-spec']),
  auth: Object.freeze(['authorization-spec', 'negative-spec']),
  security: Object.freeze(['authorization-spec', 'negative-spec']),
  tenancy: Object.freeze(['cross-tenant-spec']),
  payments: Object.freeze(['failure-path-spec', 'idempotency-spec']),
  migration: Object.freeze(['replay-check', 'rollback-compat-check']),
  schema: Object.freeze(['replay-check', 'rollback-compat-check']),
  ui: Object.freeze(['parity-measurements']),
  'shared-contract': Object.freeze([]),
});

/**
 * A catalog control id (skills/vapt/controls.json) and the evidence kind of one (boundary, control)
 * pair under security policy 2. Pair kinds are derived by the engine from config.controlCoverage and
 * never pass through requiredEvidence (which throws on a label outside RISK_EVIDENCE).
 */
export const CONTROL_ID = /^VAPT-(API|WEB|CFG|ABUSE)-\d{2}$/;
export const controlKind = (boundary, control) => `${boundary}:${control}-spec`;

/** Sorted unique evidence kinds for `labels`; throws TypeError for a label outside RISK_EVIDENCE. */
export function requiredEvidence(labels) {
  if (!Array.isArray(labels)) throw new TypeError('risk labels must be an array');
  const kinds = new Set();
  for (const label of labels) {
    if (!Object.hasOwn(RISK_EVIDENCE, label)) throw new TypeError(`unknown risk label: ${String(label)}`);
    for (const kind of RISK_EVIDENCE[label]) kinds.add(kind);
  }
  return [...kinds].sort();
}


/**
 * macOS reclaimable memory from vm_stat: free + inactive + speculative +
 * purgeable pages. os.freemem() counts only "free" pages, which on macOS
 * excludes the file cache and reports a fraction of what can be allocated.
 */
export function darwinAvailableBytes(vmStatText) {
  const page = Number(/page size of (\d+) bytes/.exec(vmStatText)?.[1]);
  if (!Number.isSafeInteger(page) || page <= 0) return null;
  let pages = 0;
  for (const name of ['free', 'inactive', 'speculative', 'purgeable']) {
    const m = new RegExp('Pages ' + name + ':\\s+(\\d+)\\.').exec(vmStatText);
    if (!m) return null;
    pages += Number(m[1]);
  }
  return pages * page;
}

function osFreeBytes() {
  if (process.platform === 'darwin') {
    const r = spawnSync('vm_stat', [], { encoding: 'utf8', timeout: 5000 });
    const bytes = r.status === 0 ? darwinAvailableBytes(r.stdout) : null;
    if (bytes !== null) return bytes;
  }
  return freemem();
}

/** Linux cgroup memory currently in use (v2, then v1), or null when not readable. */
function cgroupUsageBytes() {
  for (const file of ['/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes']) {
    try { const v = Number(readFileSync(file, 'utf8').trim()); if (Number.isSafeInteger(v) && v >= 0) return v; } catch { /* absent */ }
  }
  return null;
}

/**
 * Memory available to this process. process.availableMemory() (Node >= 22) is
 * already cgroup-aware remaining capacity. constrainedMemory() is a LIMIT, not
 * remaining capacity, so it only counts after subtracting measured cgroup
 * usage; if usage cannot be read, the estimate is marked unverified.
 */
export function memoryEstimate(probe = {}) {
  const free = (probe.freemem ?? osFreeBytes)();
  // availableMemory()/constrainedMemory() are cgroup-aware only on Linux; elsewhere availableMemory()
  // is plain free pages (on macOS a fraction of what is allocatable), so it is not consulted.
  const linux = (probe.platform ?? process.platform) === 'linux';
  const available = probe.availableMemory ?? (linux && typeof process.availableMemory === 'function' ? () => process.availableMemory() : null);
  const constrained = probe.constrainedMemory ?? (linux && typeof process.constrainedMemory === 'function' ? () => process.constrainedMemory() : null);
  const usage = probe.cgroupUsage ?? cgroupUsageBytes;
  const candidates = [free];
  let verified = true;
  const a = available?.();
  if (Number.isFinite(a) && a > 0) candidates.push(a);
  else {
    const c = constrained?.();
    // constrainedMemory() returns 0 or a huge sentinel when unconstrained.
    if (Number.isFinite(c) && c > 0 && c < Number.MAX_SAFE_INTEGER) {
      const used = usage();
      if (used === null) verified = false;
      else candidates.push(Math.max(0, c - used));
    }
  }
  return { bytes: Math.min(...candidates), verified };
}

export function availableMemoryBytes(probe = {}) {
  return memoryEstimate(probe).bytes;
}

/**
 * Returns deterministic dispatch waves. A wave is advisory: the caller must
 * still verify carrier isolation and approvals. Width (the agreed slots) and
 * R/W/resource conflicts are the only limits (ASTF-129: no memory, CPU or host
 * pressure veto; a node's estimatedMemoryMb is reported, never enforced, and a
 * legacy `memoryBudgetMb` input is ignored).
 */
/** The width of a schedule whose caller sets none: a fixed 3, never derived from the CPU count (ASTF-129). */
export const DEFAULT_MAX_CONCURRENCY = 3;

export function schedule(input) {
  const nodes = validateNodes(input);
  const width = input.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  assert(Number.isInteger(width) && width >= 1 && width <= 32, 'maxConcurrency must be 1..32');
  const prefix = input.groupPrefix ?? null;
  assert(prefix === null || (typeof prefix === 'string' && SAFE_ID.test(prefix) && prefix.length <= 128),
    'groupPrefix must be a safe run-scoped ID');
  // Fresh per call: repeated scheduling within one phase never reuses a parallel_group.
  assert(input.scheduleId === undefined, 'scheduleId is generated per call and cannot be supplied');
  const scheduleId = randomBytes(4).toString('hex');
  const completed = new Set();
  const pending = new Map(nodes.map(n => [n.id, n]));
  const waves = [];
  while (pending.size) {
    const ready = [...pending.values()].filter(n => n.deps.every(d => completed.has(d)));
    assert(ready.length > 0, 'dependency cycle detected');
    const selected = [];
    for (const n of ready) {
      if (selected.length >= width) break;
      if (selected.every(other => !conflicts(n, other))) selected.push(n);
    }
    assert(selected.length > 0, 'no schedulable nodes');
    waves.push({ parallel_group: (prefix ? prefix + '-' + input.phase.toLowerCase() + '-' + scheduleId : 'harness') + '-wave-' + (waves.length + 1),
      estimated_memory_mb: selected.reduce((sum, item) => sum + item.estimatedMemoryMb, 0),
      nodes: selected.map(n => ({ id: n.id, model_tier: routeModel(input.phase, n) })) });
    for (const n of selected) { pending.delete(n.id); completed.add(n.id); }
  }
  return { schema: 'ship-ticket-harness-schedule-v1', phase: input.phase, advisory: true,
    max_concurrency: width, schedule_id: scheduleId, group_ids_unique: prefix !== null, waves };
}

export function resourceSnapshot() {
  return { schema: 'ship-ticket-harness-resources-v1', observed_at: new Date().toISOString(),
    platform: process.platform, cpu_count: cpus().length, free_memory_bytes: freemem(), os_available_bytes: osFreeBytes(),
    available_memory_bytes: availableMemoryBytes(), total_memory_bytes: totalmem(),
    process_rss_bytes: process.memoryUsage().rss,
    note: 'Observation only: nothing here admits, holds or sizes work.' };
}

function main(argv) {
  const command = argv[0];
  if (command === 'resources') return resourceSnapshot();
  if (command === 'schedule') {
    assert(argv.length === 2, 'Usage: harness.mjs schedule <input.json>');
    return schedule(JSON.parse(readFileSync(argv[1], 'utf8')));
  }
  throw new Error('Usage: harness.mjs resources | schedule <input.json>');
}

if (isEntrypoint(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(main(process.argv.slice(2)), null, 2) + '\n'); }
  catch (error) { process.stderr.write('harness: ' + error.message + '\n'); process.exitCode = 1; }
}
