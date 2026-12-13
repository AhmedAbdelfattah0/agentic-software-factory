#!/usr/bin/env node
/**
 * Gate verifier for ship-ticket (AIS-HARNESS-2 plan P0-2, P1-5). Node built-ins only.
 *
 * Gate decisions never throw for a refusal: they RETURN `{ ok, code, ... }`.
 * Only programmer errors (an unknown risk label) throw. The full API contract
 * is the comment block at the top of gate.test.mjs.
 */
import { requiredEvidence, controlKind } from './harness.mjs';
import { retire, retireOrLeave, runnerCompleted, leaderStart } from './engine-quiesce.mjs';
import { armAttempt } from './lib/deadline.mjs';
import { RUNNER_REFUSALS } from './engine-io.mjs';

export { requiredEvidence };

// ---------------------------------------------------------------------------
// Runner adapters

const LOAD_TEXT = /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module|Failed to load|Transform failed|Test suite failed to run|unexpected token/i;
// node's TAP writes a string as a JS literal, so a Windows location arrives with every backslash doubled
// ('D:\\a\\spec\\x.test.mjs:3:1'). Undo the doubling, or the located result never matches its spec file.
const fileOf = (location) => (typeof location === 'string' ? location.replace(/:\d+:\d+$/, '').replace(/\\\\/g, '\\') : null);
const unquote = (v) => {
  const s = v.trim();
  if (s.length >= 2 && ((s[0] === "'" && s.at(-1) === "'") || (s[0] === '"' && s.at(-1) === '"'))) return s.slice(1, -1).replace(/''/g, "'");
  return s;
};

/**
 * Parser versions (S3, P4 A2). Version 1 is the frozen parser, byte for byte, and every run that does not set
 * config.succession reads with it. Version 2 (config.succession runs only) changes exactly two things:
 * - the YAML block of a result ends only at its own terminator, `...` at exactly the block pad (`indent + 2`). Version 1
 *   ended it at ANY line whose trim() is `...`, so the `...` that node's assert diff prints inside an `error: |-` scalar
 *   ("... Skipped lines" elision, 4 spaces at a top-level test) cut the block before `code: 'ERR_ASSERTION'` and a real
 *   assertion failure read as `runtime` (SCRUM-348: refused RED). A block that dedents below its pad, or reaches the end of
 *   the text, before its terminator is malformed: its keys are discarded (fail closed, never absorbed into a later result).
 * - a result whose `failureType` is `hookFailed` is a `setup` failure, never `assertion`: an asserting before/after hook
 *   proves the setup failed, not the intended control (D-RED). Version 1 read it as `assertion` when its code was ERR_ASSERTION.
 * Newly ACCEPTED inputs (enumerated, R1 row 8): a `not ok` result whose YAML block holds, inside a block scalar, a line of
 * `...` indented deeper than the pad, followed by its assertion keys. Nothing else is newly accepted (tap-parser-v2 tests).
 * Also newly read (MINOR, accepted): a well-formed closed `not ok` result that follows a malformed block (v1 swallowed it into the
 * earlier block). Residual: the discarded malformed block loses its own keys, including its `location`. A key repeated inside one
 * block (e.g. failureType twice) makes the block malformed, so a later value cannot erase hookFailed. A truncated run is refused in gateRed
 * under v2 (output_truncated).
 * Newly REFUSED inputs: a `hookFailed` result; a block with no exact-pad terminator.
 */
export const PARSER_VERSIONS = Object.freeze([1, 2]);

/** Parse `node --test` TAP (nested subtests by indentation) into results. */
function parseTap(text, version = 1) {
  const lines = text.split(/\r?\n/);
  const stack = []; // stack[level] = subtest name announced at that level
  const results = [];
  let diag = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const indent = line.match(/^ */)[0].length;
    const body = line.slice(indent);
    const level = Math.floor(indent / 4);
    const sub = body.match(/^# Subtest: (.*)$/);
    // node escapes '#' and '\' in a subtest's announced name as in its result line: unescape it the same way, or a
    // nested result under 'a#b' is named 'a\#b > ...' and never matches its spec nor inherits its parent's file.
    if (sub) { stack.length = level; stack[level] = sub[1].replace(/\\([#\\])/g, '$1'); continue; }
    const res = body.match(/^(not )?ok \d+(?: - (.*))?$/);
    if (!res) {
      if (level === 0 && body.startsWith('#')) diag.push(body.replace(/^# ?/, ''));
      continue;
    }
    const [title, directive = ''] = (res[2] ?? '').split(/(?<!\\) # /);
    const name = [...stack.slice(0, level), title.replace(/\\([\\#])/g, '$1')].join(' > ');
    stack.length = level;
    let yaml = {};
    if (lines[i + 1]?.trim() === '---') {
      const pad = indent + 2;
      if (version === 1) {
        for (i += 2; i < lines.length && lines[i].trim() !== '...'; i++) {
          const kv = lines[i].length > pad && lines[i][pad] !== ' ' ? lines[i].slice(pad).match(/^(\w+): ?(.*)$/) : null;
          if (kv) yaml[kv[1]] = unquote(kv[2]);
        }
      } else {
        const end = ' '.repeat(pad) + '...';
        let closed = false, repeated = false;
        for (i += 2; i < lines.length; i++) {
          const l = lines[i];
          if (l === end) { closed = true; break; }
          if (l.trim() !== '' && l.match(/^ */)[0].length < pad) { i--; break; } // dedent: the outer loop reads this line again
          const kv = l.length > pad && l[pad] !== ' ' ? l.slice(pad).match(/^(\w+): ?(.*)$/) : null;
          if (kv) { if (Object.hasOwn(yaml, kv[1])) repeated = true; yaml[kv[1]] = unquote(kv[2]); }
        }
        if (!closed || repeated) yaml = {}; // malformed block (unterminated, or a key repeated so a later value could erase an earlier one): no key of it counts
      }
    }
    let status = res[1] ? 'fail' : 'pass';
    if (/^(SKIP|TODO)\b/i.test(directive)) status = 'skip';
    let failure_kind = null;
    let detail = null;
    if (status === 'fail') {
      const dtext = diag.join('\n');
      if (yaml.failureType === 'subtestsFailed') failure_kind = 'subtests';
      else if (version !== 1 && yaml.failureType === 'hookFailed') failure_kind = 'setup';
      else if (yaml.code === 'ERR_ASSERTION' || yaml.name === 'AssertionError') failure_kind = 'assertion';
      else if (level === 0 && ('exitCode' in yaml || LOAD_TEXT.test(dtext)) && !yaml.name) { failure_kind = 'load'; detail = dtext; }
      else failure_kind = 'runtime';
      if (failure_kind !== 'load') detail = yaml.error ?? null;
    }
    results.push({ name, file: fileOf(yaml.location), status, failure_kind, detail });
    diag = [];
  }
  if (!results.length) return null;
  // Results without a location inherit the file of the nearest ancestor that has one.
  for (const r of results) {
    if (r.file) continue;
    const parts = r.name.split(' > ');
    for (let n = parts.length - 1; n > 0 && !r.file; n--) {
      r.file = results.find((x) => x.file && x.name === parts.slice(0, n).join(' > '))?.file ?? null;
    }
  }
  return results;
}

/** Parse jest `--json` or vitest `--reporter=json` (jest-shaped testResults). */
function parseJestLike(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!doc || !Array.isArray(doc.testResults)) return null;
  const results = [];
  for (const suite of doc.testResults) {
    if (!suite || typeof suite.name !== 'string') return null;
    const cases = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
    if (!cases.length && suite.status === 'failed') {
      const msg = String(suite.message ?? '');
      results.push({ name: suite.name, file: suite.name, status: 'fail', failure_kind: 'load', detail: msg });
      continue;
    }
    for (const c of cases) {
      const name = [...(c.ancestorTitles ?? []), c.title].join(' > ');
      const status = c.status === 'passed' ? 'pass' : c.status === 'failed' ? 'fail' : 'skip';
      let failure_kind = null;
      const msgs = (c.failureMessages ?? []).join('\n');
      if (status === 'fail') {
        const matcher = (c.failureDetails ?? []).some((d) => d && d.matcherResult);
        failure_kind = matcher || /^(AssertionError|Error: expect\()/m.test(msgs) ? 'assertion' : 'runtime';
      }
      // S-01b2 P4r (additive): the leaf title and its ancestors, so a caller can read a marker from the test's OWN title
      results.push({ name, file: suite.name, status, failure_kind, detail: status === 'fail' ? msgs : null, title: c.title, suite_path: c.ancestorTitles ?? [] });
    }
  }
  return results;
}

const ADAPTERS = { tap: parseTap, 'vitest-json': parseJestLike, 'jest-json': parseJestLike };

/**
 * Parse runner output (`tap`, `vitest-json`, `jest-json`) into per-spec results. Never throws. `parser` (1 default, or 2:
 * PARSER_VERSIONS) selects the TAP parser; the jest-shaped adapters are the same in both.
 */
export function parseRunnerOutput(format, text, opts) {
  const parser = opts?.parser ?? 1;
  const adapter = Object.hasOwn(ADAPTERS, format) ? ADAPTERS[format] : null;
  if (!adapter) return { supported: false, reason: `unsupported runner format: ${String(format)}` };
  if (typeof text !== 'string') return { supported: false, reason: 'runner output is not text' };
  if (!PARSER_VERSIONS.includes(parser)) return { supported: false, reason: `unsupported parser version: ${String(parser)}` };
  let results = null;
  try { results = adapter(text, parser); } catch (err) { return { supported: false, reason: `unparseable ${format} output: ${err.message}` }; }
  return results ? { supported: true, results } : { supported: false, reason: `output is not valid ${format}` };
}

// ---------------------------------------------------------------------------
// gateRed

const norm = (p) => String(p).replace(/\\/g, '/');
/** A Windows path: drive-rooted ('X:\') or UNC ('\\server\share\'). Only there is a backslash a separator. */
const WIN_PATH = /^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\)/;
const sameFile = (resultFile, specFile) => {
  if (!resultFile) return false;
  // On POSIX a backslash is part of a file name: '/r/spec\\a.test.mjs' is not 'spec/a.test.mjs'.
  const r = WIN_PATH.test(String(resultFile)) ? norm(resultFile) : String(resultFile);
  const s = norm(specFile).replace(/^\.\//, '');
  return r === s || r.endsWith(`/${s}`);
};

/**
 * Classify one named spec against parsed results: null when it is an assertion failure. A result
 * without a file counts only when no other result shares its name and, if it failed, no other
 * failure carries a location (node's TAP locates every failure, not every pass): a same-named
 * failure of another file never satisfies RED.
 */
export function findSpec(spec, results) {
  const named = results.filter((r) => r.name === spec.name);
  const locatedFailure = results.some((r) => r.file && r.status === 'fail');
  const hit = named.find((r) => sameFile(r.file, spec.file))
    ?? (named.length === 1 && !named[0].file && !(named[0].status === 'fail' && locatedFailure) ? named[0] : undefined);
  const load = results.find((r) => r.failure_kind === 'load' && sameFile(r.file, spec.file));
  return { hit, load };
}

function specVerdict(spec, results) {
  const { hit, load } = findSpec(spec, results);
  if (!hit) return load ? ['non_assertion_failure', `${spec.file}: failed to load (${spec.name})`] : ['spec_missing', `${spec.file}: no result named "${spec.name}"`];
  if (hit.status !== 'fail') return ['spec_not_failing', `${spec.name}: ${hit.status}`];
  if (hit.failure_kind !== 'assertion') return ['non_assertion_failure', `${spec.name}: ${hit.failure_kind} failure`];
  return null;
}

const relPath = (p) => norm(p).replace(/^(\.\/)+/, '');
/** The only options a sole-file command may carry: none of them loads other code or tests, or moves the report. */
const SOLE_OPTIONS = ['--test', '--test-reporter=tap', '--test-reporter-destination=stdout', '--no-warnings'];
const SOLE_VALUED = /^--test-(?:name-pattern|concurrency|timeout)=./;
const soleOption = (a) => SOLE_OPTIONS.includes(a) || SOLE_VALUED.test(a);
/**
 * The one file a command runs: its only argument that is not an option (no leading '-'), as a relative
 * path; null for none, several, or an absolute path. Every option must be on the allowlist above
 * (`--import=`, `--require=`, `-r=`, `--loader=`, another reporter, any unknown flag or a bare
 * `--flag value` attributes nothing: fail closed).
 */
export function soleFile(args, cmd) {
  if (!Array.isArray(args)) return null;
  // A native env invocation selecting an isolated database still runs one Node test file.
  // Never strip general env assignments (PATH, NODE_OPTIONS, loaders) or another launcher.
  if (cmd === 'env' && typeof args[0] === 'string' && /^DB_CONTAINER=[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(args[0])
      && args[1] === 'node' && args[2] === '--test') args = args.slice(2);
  if (!args.every((a) => typeof a !== 'string' || !a.startsWith('-') || soleOption(a))) return null;
  const pos = args.filter((a) => typeof a !== 'string' || !a.startsWith('-'));
  if (pos.length !== 1 || typeof pos[0] !== 'string') return null;
  // On POSIX 'spec\a.test.mjs' is another file than 'spec/a.test.mjs' (the DAG rule for paths: no backslash).
  if (pos[0].includes('\\')) return null;
  const p = relPath(pos[0]);
  return p && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) ? p : null;
}

/**
 * One named spec in one parsed runner output (a parseRunnerOutput result): 'pass' | 'fail' | 'skip'
 * (todo and pending included) | 'missing' | 'unparsed' (no parse, unsupported or truncated output).
 * A file that failed to load is 'fail'. A pass proves only when it is the spec's own file's: a located
 * result, or an unlocated one (node's TAP never locates a pass) of a `run` whose `args` run exactly the
 * spec file (soleFile); any other unlocated pass may be another file's same-named test, so it is
 * 'missing'. RED's matching (findSpec) is unchanged.
 */
export function specStatus(spec, parsed, run = {}) {
  if (!parsed || parsed.supported !== true || !Array.isArray(parsed.results)) return 'unparsed';
  const { hit, load } = findSpec(spec, parsed.results);
  if (!hit) return load ? 'fail' : 'missing';
  const unattributed = hit.status === 'pass' && !hit.file && soleFile(run?.args, run?.cmd) !== relPath(spec.file);
  if (unattributed) return 'missing';
  return ['pass', 'fail', 'skip'].includes(hit.status) ? hit.status : 'unparsed';
}

const SPEC_RANK = ['fail', 'skip', 'unparsed', 'pass', 'missing'];
/**
 * Status of each spec across the formatted runs of one proof (`runs`: [{ format, stdout, truncated?, args? }],
 * `args` the command's arguments): the first of fail > skip > unparsed > pass > missing that any run shows,
 * so a spec is 'pass' only when at least one run shows its own file passing and none shows it failing,
 * skipped or unreadable.
 */
export function specResults(specs, runs, opts) {
  const parser = opts?.parser ?? 1;
  const parsed = runs.map((r) => (r.truncated === true ? null : parseRunnerOutput(r.format, r.stdout ?? '', { parser })));
  return specs.map((s) => {
    const seen = parsed.map((p, i) => specStatus(s, p, runs[i]));
    return { file: s.file, name: s.name, status: SPEC_RANK.find((x) => seen.includes(x)) ?? 'missing' };
  });
}

const refuse = (state, code, reasons, extra = {}) => ({ ok: false, code, judgment_point: false, degraded: false, reasons, state, ...extra });

/**
 * The runner protocol's pre-launch reconcile for RED of `node` holding `resources` (the ONE owner; gateRed and the PR-4b base
 * tree setup call it before they launch anything): a live gate-red attempt of the node -> runner_alive; a live holder of a
 * resource -> resource_locked; an unknowable group -> quiescence_unknown; a proven-gone one is retired (its locks released);
 * a lock still held afterwards -> resource_locked. Mutates `state` (retire) and returns a refusal, or null to launch.
 */
export async function reconcileRedRunners(state, { node, resources = [], isGroupAlive, platform }) {
  for (const a of state.attempts) {
    if (a.envelope || a.status === 'exited' || a.status === 'abandoned') continue;
    const relevant = (a.kind === 'gate-red' && a.node === node) || (a.resources ?? []).some((r) => resources.includes(r));
    if (!relevant) continue;
    const alive = a.pgid === undefined ? false : isGroupAlive(a.pgid);
    if (alive === null) {
      return refuse(state, 'quiescence_unknown', [`cannot tell whether process group ${a.pgid} of ${a.attempt_id} has exited (${platform})`], { judgment_point: true });
    }
    if (alive) {
      if (a.kind === 'gate-red' && a.node === node) return refuse(state, 'runner_alive', [`runner ${a.attempt_id} (pgid ${a.pgid}) is still running`]);
      return refuse(state, 'resource_locked', [`${a.attempt_id} is live and holds ${(a.resources ?? []).filter((r) => resources.includes(r)).join(', ')}`]);
    }
    // A worker keeps its status for the engine's own reconcile; only its locks are reclaimed.
    if (!(await retire(state, a, isGroupAlive, a.kind === 'gate-red' ? 'abandoned' : null))) {
      return refuse(state, 'quiescence_unknown', [`cannot prove process group ${a.pgid} of ${a.attempt_id} has exited`], { judgment_point: true });
    }
  }
  const held = resources.filter((r) => state.locks[r] !== undefined);
  if (held.length) return refuse(state, 'resource_locked', held.map((r) => `${r} is held by ${state.locks[r]}`));

  return null;
}

/**
 * Run the RED command under the durable attempt protocol and accept RED only
 * when every named spec fails with an assertion. See gate.test.mjs for `deps`.
 * Attempts left at `intent` (no pgid) were never released by their launcher, so
 * they never ran the command; their locks are reclaimed.
 */
export async function gateRed(input, deps) {
  const state = structuredClone(input.state);
  state.attempts ??= []; state.locks ??= {}; state.events ??= []; state.gates ??= {}; state.gates.red ??= {};
  const { node, command, format, specs = [], baselineCandidate, timeoutMs, resources = [] } = input;
  // Where accepted evidence lands: the node's RED (default) or, under security policy 2, one trusted
  // addendum's RED for this node (key '<addendum_id>/<node>'). The engine sets it; never an input.
  const slot = input.slot ?? { map: 'red', key: node };
  if (!['red', 'red_addendum', 'red_adversarial'].includes(slot?.map) || typeof slot.key !== 'string' || !slot.key) throw new TypeError(`gateRed: unknown evidence slot ${JSON.stringify(slot)}`);
  state.gates[slot.map] ??= {};
  const snapshot = () => structuredClone(state);

  if (!baselineCandidate) return refuse(state, 'no_baseline', ['RED evidence must be bound to a tested baseline candidate']);
  if (!Array.isArray(specs) || !specs.length) return refuse(state, 'spec_missing', ['no specs named']);
  const dependents = Object.entries(state.nodes ?? {}).filter(([, n]) => (n.deps ?? []).includes(node)).map(([id]) => id);
  // Dispatches before the engine dropped this node's RED evidence (RED_INVALIDATED) are not "before RED".
  const reset = Math.max(0, ...state.events.filter((e) => e.type === 'RED_INVALIDATED' && e.node === node).map((e) => e.seq ?? 0));
  // An addendum's spec is added after its node's dependents may already run: "before RED" binds only node RED.
  const early = slot.map === 'red' && state.events.find((e) => e.type === 'DISPATCH' && dependents.includes(e.node) && (e.seq ?? 0) > reset);
  if (early) {
    return refuse(state, 'dispatched_before_red', [`${early.node} was dispatched at seq ${early.seq} before RED was accepted`], { judgment_point: true });
  }

  // Reconcile earlier attempts with no envelope on their process group (one owner: reconcileRedRunners).
  const busy = await reconcileRedRunners(state, { node, resources, isGroupAlive: deps.isGroupAlive, platform: deps.platform });
  if (busy) return busy;

  // Durable attempt protocol: intent -> spawn -> pid/pgid -> release -> envelope.
  const attempt = { attempt_id: deps.newAttemptId(), kind: 'gate-red', node, status: 'intent', resources: [...resources] };
  state.attempts.push(attempt);
  for (const r of resources) state.locks[r] = attempt.attempt_id;
  await deps.commit(snapshot());
  // The only way to 'exited': retire() proves the whole group gone (or that it was never released), or, D10, a completed
  // run with an accepted frame and no binding drift (`valid`; a RED run legitimately exits non-zero) whose group is not
  // proven gone leaves with a leftover_process note (retireOrLeave).
  const finish = async (envelope, valid = false) => {
    if (!(await retireOrLeave(state, attempt, deps.isGroupAlive, 'exited', { owned: true }, valid))) return false;
    attempt.envelope = envelope;
    return true;
  };
  const unquiet = async () => {
    attempt.status = 'unknown'; // not proven gone: not exited, keeps its locks (reconciled later), no verdict
    await deps.commit(snapshot());
    return refuse(state, 'quiescence_unknown', [`cannot prove runner group ${attempt.pgid ?? attempt.pid} of ${attempt.attempt_id} has exited; nothing recorded`], { judgment_point: true });
  };
  // Spec bytes before the runner: a runner that rewrites a spec (a snapshot update) never makes it RED.
  const spec_digests = {};
  for (const s of specs) spec_digests[s.file] ??= await deps.digestFile(s.file);
  let run;
  try {
    const launch = await deps.spawnRunner({ attempt_id: attempt.attempt_id, command, resources: [...resources] }); // D10: no time limit
    attempt.pid = launch.pid; attempt.pgid = launch.pgid; attempt.leader_start = leaderStart(launch.pgid); attempt.status = 'running';
    armAttempt(state, attempt, timeoutMs, deps.deadlineClock); // S1: durable run (S.durable) only; D10: `timeoutMs` is the recorded estimate
    await deps.commit(snapshot());
    launch.release();
    run = await launch.done;
  } catch (err) {
    if (!(await finish({ exitCode: null, timedOut: false, error: String(err?.message ?? err) }))) return unquiet();
    await deps.commit(snapshot());
    return refuse(state, RUNNER_REFUSALS.has(err?.code) ? err.code : 'runner_failed', [`gate runner failed to launch or complete: ${err?.message ?? err}`], { judgment_point: true });
  }
  const frame = runnerCompleted(run);
  const valid = frame && (async () => ((await deps.verifyBinding?.()) ?? []).length === 0);
  if ((run?.quiescent !== true && !frame) || !(await finish({ exitCode: run.exitCode ?? null, timedOut: Boolean(run.timedOut),
    ...(run.truncated === true ? { truncated: true, stdout_bytes: run.stdout_bytes } : {}) }, valid))) return unquiet();

  // The runner ran repository code: the approval binding must still hold before any evidence is committed.
  const drift = (await deps.verifyBinding?.()) ?? [];
  if (drift.length) {
    state.seq = Math.max(state.seq ?? 0, ...state.events.map((e) => e.seq ?? 0)) + 1;
    state.events.push({ seq: state.seq, type: 'RED_DROPPED', node, attempt_id: attempt.attempt_id, binding: drift.map((j) => j.code) });
    await deps.commit(snapshot());
    return refuse(state, drift[0].code, [`the RED runner drifted the approval binding: ${drift.map((j) => j.reason).join('; ')}`], { judgment_point: true });
  }

  let verdict;
  const rewritten = [], baselinePasses = [];
  for (const f of Object.keys(spec_digests)) if ((await deps.digestFile(f)) !== spec_digests[f]) rewritten.push(f);
  // D10 (ASTF-215, G03): no runner is ended by elapsed time, so there is no timeout verdict: the output is read like any other
  const parsed = parseRunnerOutput(format, run.stdout ?? '', { parser: input.parser ?? 1 });
  if (rewritten.length) verdict = refuse(state, 'spec_rewritten', [`the RED runner changed spec file(s) ${rewritten.join(', ')}: a spec that never failed is not RED`]);
  else if (run.truncated === true && (input.parser ?? 1) !== 1) verdict = refuse(state, 'output_truncated', ['the RED runner output was truncated: parser v2 does not read a cut-off stream (a missing tail could hide a failure)'], { judgment_point: true });
  else if (!parsed.supported) verdict = refuse(state, 'unsupported_output', [parsed.reason, 'RED cannot be established from this output: bind a native runner whose output format the engine reads in the approved DAG (config.testCommands); until then this node and its dependents stay blocked'], { judgment_point: true });
  else {
    const failures = specs.map(s => {
      const failure = specVerdict(s, parsed.results);
      if (!['red', 'red_addendum'].includes(slot.map) || failure?.[0] !== 'spec_not_failing') return failure;
      const check = input.regression?.find(x => x.name === s.name && x.file === s.file);
      const { load } = findSpec(s, parsed.results);
      if (!check || load || specStatus(s, parsed, command) !== 'pass' || parsed.results.filter(r => r.name === s.name).length !== 1) return failure;
      baselinePasses.push(check);
      return null;
    }).filter(Boolean);
    // G11: no named spec ran an assertion on the base (load or runtime failure): there is no comparison. Still a refusal here.
    if (failures.length) verdict = refuse(state, failures[0][0], failures.map((f) => f[1]),
      failures.every((f) => f[0] === 'non_assertion_failure') ? { uncompared: true } : {});
  }
  state.seq = Math.max(state.seq ?? 0, ...state.events.map((e) => e.seq ?? 0)) + 1;
  state.events.push({ seq: state.seq, type: verdict ? 'RED_REFUSED' : 'RED_ACCEPTED', node, attempt_id: attempt.attempt_id });
  if (!verdict) {
    const evidence = { node, attempt_id: attempt.attempt_id, seq: state.seq, format, baseline_candidate: baselineCandidate, spec_digests, specs: structuredClone(specs) };
    if (baselinePasses.length) evidence.baseline_passes = baselinePasses;
    state.gates[slot.map][slot.key] = evidence;
    verdict = { ok: true, code: 'red_accepted', judgment_point: false, degraded: false, reasons: [], evidence, state };
  }
  await deps.commit(snapshot());
  return verdict;
}

// ---------------------------------------------------------------------------
// gateReview

export const CONTRACT = ['reviewer_identity', 'candidate_id', 'reviewed_paths', 'reasoned_exclusions', 'coverage_partitions',
  'acceptance_criteria', 'rule_rows', 'parity_outcome', 'attack_review_outcome', 'security_outcome', 'findings', 'overflow', 'outcome'];
/**
 * The artifact a dispatched reviewer replies with, spelled as this gate reads it (contractGaps, confirmationOk and the second
 * opinion's check below; references/review.md "Output contract"). A reviewer runs in the target work tree, where the skill's
 * references cannot be read, so its brief carries the shape itself. The reviewer identity (and a second opinion's route) is
 * stamped by the Factory from the launch, never taken from the reply.
 */
const FLAT = 'Reply with ONE flat JSON object that IS the artifact: its fields at the top level, never wrapped in a "primary", "second_opinion" or any other key';
const FINDING = '{ "id", "severity": "blocker" | "major" | "minor" | "info", "path" (or "paths": [...]; a finding to fix needs one), "evidence" (quoted), "consequence", "fix" }';
export const ARTIFACT_BRIEF = Object.freeze({
  original: `${FLAT}. Fields: "candidate_id": the candidate above; "reviewed_paths": ["<path>", ...] (at least one); "reasoned_exclusions": [{ "path", "reason" }] ([] when none); `
    + '"coverage_partitions": [{ "identity": "<what this part covers>", "owned": ["<path or rule>", ...], "outcome": "PASS" | "FAIL" }] (at least one); '
    + '"acceptance_criteria": [{ "criterion", "outcome": "PASS" | "FAIL" | "NOT_APPLICABLE", "evidence" }] (at least one); "rule_rows": [{ "subject_id", "outcome": "PASS" | "FAIL" | "NOT_APPLICABLE", "evidence" }] (at least one); '
    + `"parity_outcome", "attack_review_outcome", "security_outcome": each "PASS" | "FAIL" | "NOT_TRIGGERED"; "findings": [${FINDING}] ([] when none); "overflow": true | false; "outcome": "PASS" | "FAIL" `
    + '(PASS only with no FAIL row, no finding to fix and no overflow). Every other field asked below (security_rows, adversarial_rows, deviation_rows, graded_artifacts, ...) is a top-level field of this same object.',
  second: `${FLAT}. Fields: "candidate_id": the candidate above; "findings": [${FINDING}] ([] when none); "overflow": true | false; "outcome": "PASS" | "FAIL" (a FAIL names at least one finding; overflow is never a PASS); "reasoned_exclusions" when asked below.`,
  confirmation: `${FLAT}. Fields: "candidate_id": the candidate above; "checked_findings": ["<id of every fixed finding you checked>"]; "failed_findings": ["<id of each fix that did not hold>"] ([] when all held); `
    + '"outcome": "PASS" | "FAIL"; "evidence": what you examined. Every other field asked below is a top-level field of this same object.',
});
/** A reply wrapped in the gate's own envelope key is named as such (its fields are then all "missing"); it is never unwrapped. */
const WRAPPED = 'the artifact is wrapped in a "primary" or "second_opinion" key: reply with its fields at the top level of one JSON object';
const ARRAYS = new Set(['reviewed_paths', 'reasoned_exclusions', 'coverage_partitions', 'acceptance_criteria', 'rule_rows', 'findings']);
const OUTCOMES = new Set(['PASS', 'FAIL']);
const TRIGGERED = new Set(['PASS', 'FAIL', 'NOT_TRIGGERED']);
const ROW_OUTCOMES = new Set(['PASS', 'FAIL', 'NOT_APPLICABLE']);
const no = (code, reasons) => ({ ok: false, code, reasons });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
/** A finding's paths: `paths[]`, or the review.md single `path`. */
const pathsOf = (f) => (Array.isArray(f?.paths) ? f.paths : nonEmpty(f?.path) ? [f.path] : []);

/**
 * ASTF-137 (BRD 12.8, 12.11): a finding's IDENTITY is a recorded judgment, never a heuristic over its wording, class or paths. Each fix
 * finding is `<review_execution>:<id>` (a second-opinion finding `<rx>:<id>@<route>`) unless the reconciliation row says it `repeats` an earlier
 * recorded fix finding, which then keeps that finding's identity. The gate asks for the judgment (repeats, or distinct) wherever a fix
 * finding's paths intersect an earlier fix finding's (reviewJudgment below), so a reworded finding keeps its count and a distinct defect in the same
 * file does not share one. The repair APPROACH is recorded with each occurrence (`approach`); an approach counts as changed only through an RCA
 * generation (BRD 12.10: rewording the same repair is no change), which restarts the count (`rca_answered`).
 */
const APPROACH_MAX = 200;
const UNATTRIBUTED = 'unattributed';
/** ASTF-215: the id of a review record in recurrence counts: `<rx>:<kind>`, and a later repair's confirmation `<rx>:confirmation-<n>` (the n-th repair of rx; legacy records keep their id). */
export const recordIdOf = (r) => (r?.kind === 'confirmation' && Number.isInteger(r.round) && r.round > 1 ? `${r.review_execution}:confirmation-${r.round}` : `${r?.review_execution}:${r?.kind}`);
const idOf = (rx, f) => (!f.source || f.source === 'primary' ? `${rx}:${f.id}` : `${rx}:${f.id}@${f.source}`);
/** The identity of a recorded fix finding of review execution `rx` (the one it repeats, or its own). */
const identityOf = (rx, f) => f.identity ?? idOf(rx, f);
/** The identities one FAIL record counts against: a FAIL original its findings to fix, a FAIL confirmation the fixes that did not hold. */
function failedIdentities(r, chain) {
  if (r.kind === 'original') {
    const ids = (r.findings ?? []).filter((f) => f?.disposition === 'fix').map((f) => identityOf(r.review_execution, f));
    return ids.length ? ids : [UNATTRIBUTED]; // a FAIL naming nothing to fix (overflow, all refuted) still counts, against one shared identity
  }
  if (Array.isArray(r.finding_keys) && r.finding_keys.length) return r.finding_keys;
  const original = chain.find((o) => o.review_execution === r.review_execution && o.kind === 'original');
  return original ? failedIdentities(original, chain) : [UNATTRIBUTED]; // every fix the confirmation was asked to confirm
}
/**
 * How many times each finding has failed a review (original or confirmation FAIL records; append-only, so it survives a restart), and how
 * many of those an RCA generation already answered (by record, so an answered occurrence never counts again). A finding needs an RCA on its
 * third occurrence since its last one (BRD 12.8). `record_ids` are the failed records (`review_execution:kind`); `approaches` the recorded
 * planned repairs, in order (history for the RCA, never matched).
 */
export function findingRecurrence(chain = [], generations = []) {
  const groups = new Map();
  for (const r of chain) {
    if (r?.outcome !== 'FAIL' || !['original', 'confirmation'].includes(r.kind)) continue;
    const approaches = new Map((r.kind === 'original' ? r.findings ?? [] : []).filter((f) => f?.disposition === 'fix' && f.approach).map((f) => [identityOf(r.review_execution, f), f.approach]));
    // the reconciler's recorded judgment that this occurrence's repair is a DIFFERENT approach from the earlier ones (same_approach: false); a confirmation is the same repair's
    const changed = new Set((r.kind === 'original' ? r.findings ?? [] : []).filter((f) => f?.disposition === 'fix' && f.same_approach === false).map((f) => identityOf(r.review_execution, f)));
    for (const id of new Set(failedIdentities(r, chain))) {
      const g = groups.get(id) ?? { key: id, records: new Set(), approaches: [], steps: [] };
      g.steps.push({ pair: `${id}@${recordIdOf(r)}`, fresh: changed.has(id) });
      g.records.add(recordIdOf(r));
      if (approaches.has(id)) g.approaches.push(approaches.get(id));
      groups.set(id, g);
    }
  }
  // an RCA generation answers the failed records of the findings it named; a later record is a new occurrence
  // (an answer is the pair `<identity>@<record>`: answering one finding never answers another reported in the same review records)
  const answered = new Set(generations.flatMap((g) => (Array.isArray(g?.rca_answered) ? g.rca_answered : [])));
  // BRD 12.8: the RCA is owed at the THIRD occurrence of a finding repaired the SAME way twice: `run` counts the trailing occurrences since the last RCA that are
  // one approach (a recorded same_approach: false starts a new run), so a genuinely changed approach earns its own rounds and a reworded one (same_approach: true) never resets it
  const keys = [...groups.values()].map((g) => {
    let run = 0;
    for (const st of g.steps) if (!answered.has(st.pair)) run = st.fresh ? 1 : run + 1;
    return { key: g.key, occurrences: g.records.size, since_rca: [...g.records].filter((id) => !answered.has(`${g.key}@${id}`)).length, run, approaches: g.approaches, record_ids: [...g.records] };
  });
  return { keys, needs_rca: keys.filter((k) => k.run >= 3) };
}
/**
 * The judgment a fix finding owes (BRD 12.11, 12.8): wherever its paths intersect an EARLIER fix finding's (failed or not, resolved or not),
 * its reconciliation row must say it `repeats: "<rx>:<id>"` that finding or is `distinct: true`; `repeats` must name an earlier fix finding.
 * No heuristic decides: the reconciler (existing reconciliation judgment, which sees the earlier findings) does. Returns the gaps.
 */
const normPath = (p) => String(p).trim().replace(/\/+/g, '/').replace(/^(\.\/)+/, '').replace(/\/$/, '');
/** Two paths intersect when equal or one is a directory of the other (a directory named instead of its file is the same place). */
const intersects = (a, b) => { const x = normPath(a), y = normPath(b); return x === y || x.startsWith(y + '/') || y.startsWith(x + '/'); };
function reviewJudgment(rows, earlier) {
  const known = new Map(earlier.flatMap((e) => [[e.identity, e], [e.own, e]])); // a finding is named by its identity or by its own `<rx>:<id>`
  const gaps = [];
  for (const { label, finding, row } of rows) {
    const mine = pathsOf(finding);
    const hits = earlier.filter((e) => e.paths.some((q) => mine.some((m) => intersects(m, q))));
    const judged = row.repeats !== undefined || row.distinct === true;
    if (row.repeats !== undefined && !(typeof row.repeats === 'string' && known.has(row.repeats))) gaps.push(`${label}: repeats ${JSON.stringify(row.repeats)} names no earlier fix finding`);
    else if (!judged && hits.length) gaps.push(`${label}: its paths intersect earlier fix finding(s) ${[...new Set(hits.map((h) => h.identity))].join(', ')}: say repeats: "<that finding>" (the same underlying finding) or distinct: true, with the reason in evidence`);
    else if (judged && !nonEmpty(row.evidence)) gaps.push(`${label}: a ${row.repeats !== undefined ? 'repeats' : 'distinct'} judgment records its reason in evidence`);
    else if (row.repeats !== undefined && typeof row.same_approach !== 'boolean') gaps.push(`${label}: a repeated finding also records same_approach: true|false (BRD 12.8: is this repair the SAME approach as the earlier repair(s) of it, or a different one? a rewording is the same), with the reason in evidence`);
  }
  return gaps;
}
/**
 * ASTF-140 (BRD 12.4, 20.4): canonical content comparison. Two JSON values are the same when they hold the same content, whatever the
 * order of their object keys (array order is content and is kept). Replaces comparing serialized text.
 */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
export const sameContent = (a, b) => canonicalJson(a) === canonicalJson(b);
const findingsOk = (xs) => Array.isArray(xs) && xs.every((f) => isObj(f) && nonEmpty(f.id));

/**
 * ASTF-140 (BRD 12.4-12.6, 20.4): the deterministic part of reconciling two reviewers' findings. No reviewer finding is dropped or reworded; this
 * only assigns a disposition where nothing is disputed:
 *  - no findings at all: nothing to reconcile (empty dispositions), so no model is launched;
 *  - AGREED: both reviewers FAIL and each raised the SAME finding, content for content (everything but its id), with a path and a stated fix: a
 *    confirmed actionable finding is `fix` (BRD 12.6), its `approach` the reviewers' own stated fix. Two findings that merely share a file are NOT
 *    agreement (identity is never a heuristic over paths, ASTF-137);
 *  - DISPUTED: everything else. Only these go to ONE targeted, evidence-based exchange (the reconciler's judgment, as before).
 * `second` is null for a single-reviewer review: every finding is then the reviewer's alone and is disputed (a disposition leg, never a debate).
 * -> { dispositions: [row], disputed: [{ source, finding }] }, sources 'primary' | the second opinion's route.
 * A malformed findings list returns null so the gate can refuse the original artifacts before reconciliation.
 */
export function assembleDispositions(primary, second, earlier = []) {
  if (!findingsOk(primary?.findings) || (second && !findingsOk(second.findings))) return null;
  const sides = [['primary', primary, second], ...(second ? [[second.route, second, primary]] : [])];
  const bare = (f) => { const { id: _id, ...rest } = f; return rest; };
  const dispositions = [], disputed = [];
  for (const [source, mine, other] of sides) {
    for (const f of mine?.findings ?? []) {
      const ps = pathsOf(f);
      // A claim retained from another reviewer is evidence for the exchange, never the replacement's vote.
      const twin = other && !f.carried_from && mine.outcome === 'FAIL' && other.outcome === 'FAIL'
        ? (other.findings ?? []).find((g) => !g.carried_from && sameContent(bare(g), bare(f))) : null;
      const owes = earlier.length > 0; // a defect can move: once the run has an earlier fix finding, whether this one repeats it is a judgment, never a path comparison
      const approach = typeof f.fix === 'string' && f.fix.trim() ? f.fix.trim().slice(0, APPROACH_MAX) : null;
      if (twin && ps.length && ps.every(nonEmpty) && approach && !owes) {
        dispositions.push({ finding_id: f.id, source, disposition: 'fix', approach, evidence: `agreed: ${twin.id} of ${source === 'primary' ? second.route : 'primary'} is the same finding`, agreed_with: twin.id });
      } else disputed.push({ source, finding: f });
    }
  }
  return { dispositions, disputed };
}

/**
 * ASTF-140 (BRD 11.5, 12.7; the ASTF-127 residual): a finding rejected as factually wrong or out of scope was judged against the code and behaviour
 * of one candidate, and a repair changes that candidate. After the repair of review `rx`, the confirmation re-assesses every finding that review
 * rejected (a rejection can rest on code the repair never wrote, so the write set is not the test). -> { key: '<source>:<id>', source, id, disposition, paths }.
 */
export function rejectionsToRevalidate(chain, rx) {
  const original = (chain ?? []).find((r) => r.review_execution === rx && r.kind === 'original' && r.outcome === 'FAIL');
  return (original?.findings ?? []).filter((f) => typeof f.disposition === 'string' && f.disposition.startsWith('reject'))
    .map((f) => ({ key: `${f.source}:${f.id}`, source: f.source, id: f.id, disposition: f.disposition, paths: f.paths ?? [] }));
}

/** Every earlier recorded fix finding of the run's chains, with its identity and paths. */
export const earlierFixFindings = (records) => [...records.filter((r) => r?.kind === 'original').flatMap((r) => (r.findings ?? []).filter((f) => f?.disposition === 'fix').map((f) => ({ identity: identityOf(r.review_execution, f), own: idOf(r.review_execution, f), paths: Array.isArray(f.paths) ? f.paths : [], approach: f.approach ?? null }))),
  // a reopened rejection is a finding a later review may say it repeats (ASTF-140)
  ...records.filter((r) => r?.kind === 'confirmation').flatMap((r) => (r.reopened_rejections ?? []).map((o) => ({ identity: o.identity, own: o.identity, paths: o.paths ?? [], approach: null })))];
/**
 * The findings an RCA can be recorded for: those at their third occurrence (`due`: the RCA is REQUIRED) and those whose confirmation just
 * failed a second time and opened no further repair (`stalled`: a unit review's terminal confirmation, or a final one recorded before
 * ASTF-215, which would otherwise wait for a RETRY; the RCA path, a changed remedy and a generation that authorizes its own review,
 * continues without one). A final confirmation since ASTF-215 opens the next repair itself, or records rca_required (`due`). `keys` is every finding with its count.
 */
/** The RCA generations of a run plus the remedies consumed without one (a remedy done before any review froze): what they answer is no longer counted. */
export const answeredGenerations = (S) => [...(S?.succession?.generations ?? []),
  ...(S?.repairs ?? []).filter((r) => r.kind === 'rca' && r.state === 'done' && r.consumed).map((r) => ({ rca_answered: r.rca?.answered ?? [] }))];
/** The failed review records (`<rx>:<kind>`) with at least one finding no RCA has answered yet (per generation telemetry; the chain keeps them all). */
export function unansweredFailedRecords(S, { generation, finalOnly = false } = {}) {
  const chain = finalOnly ? (S?.review_chain ?? []) : reviewRecordsOf(S), answered = new Set(answeredGenerations(S).flatMap((g) => g.rca_answered ?? []));
  return chain.filter((r) => r?.outcome === 'FAIL' && ['original', 'confirmation'].includes(r.kind) && (generation === undefined || (r.generation ?? 0) === generation)
    && failedIdentities(r, chain).some((id) => !answered.has(`${id}@${recordIdOf(r)}`))).map(recordIdOf);
}
export function rcaCandidates(S) {
  const chains = [S?.review_chain ?? [], ...Object.values(S?.unit_reviews ?? {}).map((u) => (Array.isArray(u?.chain) ? u.chain : []))];
  const rec = findingRecurrence(reviewRecordsOf(S), answeredGenerations(S));
  // a failed confirmation that opened no further repair (a unit review's, or one recorded before ASTF-215) is the RCA path's, not a RETRY's
  const lastFailed = new Set(chains.flatMap((c) => { const last = c.at(-1); return last?.kind === 'confirmation' && last.outcome === 'FAIL' && !last.repair_opened && !last.rca_required ? failedIdentities(last, c) : []; }));
  // ASTF-215 (BRD 12.10): a chain whose latest record requires the RCA (a negative rca_verdict, or a third occurrence) makes its findings due
  // until an RCA answers that record, whatever their count
  const forced = new Set(chains.flatMap((c) => { const last = c.filter((r) => ['original', 'confirmation'].includes(r?.kind)).at(-1); return Array.isArray(last?.rca_required) ? last.rca_required.map((k) => `${k}@${recordIdOf(last)}`) : []; }));
  const answered = new Set(answeredGenerations(S).flatMap((g) => g.rca_answered ?? []));
  const isForced = (k) => [...forced].some((pair) => pair.startsWith(`${k.key}@`) && !answered.has(pair));
  const due = rec.keys.filter((k) => rec.needs_rca.includes(k) || isForced(k));
  return { due, stalled: rec.keys.filter((k) => !due.includes(k) && lastFailed.has(k.key) && k.run >= 2), keys: rec.keys };
}
/** Every review chain of a run: the final review's and each unit review's (a unit's repair loop is a review loop too). */
export const reviewRecordsOf = (S) => {
  // chronological across the chains: a unit record carries the engine sequence it was recorded at; a final record's is that of its accepted `gate review` event (the record's
  // own bytes are unchanged). A record with neither keeps its place (stable)
  const gates = (S?.events ?? []).filter((e) => e?.type === 'GATE' && e.gate === 'review' && e.ok === true).map((e) => e.seq);
  let i = 0;
  const final = (S?.review_chain ?? []).map((r) => (['original', 'confirmation'].includes(r?.kind) ? { ...r, seq: r.seq ?? gates[i++] } : r));
  return [...final, ...Object.values(S?.unit_reviews ?? {}).flatMap((u) => (Array.isArray(u?.chain) ? u.chain : []))].sort((a, b) => (a?.seq ?? -1) - (b?.seq ?? -1));
};
/** review.md rows: non-empty, each an object with the named non-empty fields and an outcome from `outcomes`. */
const rowsOk = (rows, keys, outcomes) => rows.length > 0 && rows.every((r) => isObj(r) && keys.every((k) => nonEmpty(r[k])) && outcomes.has(r.outcome));

/** ASTF-164 (BRD 14.8, 19.7): a row or review that says it left something out (`omitted`, empty or absent only) is never a PASS. */
export const omits = (r) => r?.omitted !== undefined && !(Array.isArray(r.omitted) && r.omitted.length === 0);
const passesOver = (a) => [a, ...['coverage_partitions', 'acceptance_criteria', 'rule_rows'].flatMap((k) => (Array.isArray(a?.[k]) ? a[k] : []))]
  .some((r) => omits(r) && [r.outcome, r.security_outcome, r.attack_review_outcome, r.parity_outcome].includes('PASS'));
const OMITTED = 'a PASS with a non-empty omitted[] is refused: what was left out is not verified (report it FAIL, or verify it)';

/** ASTF-180: the primary's separately reported pre-existing problems, bounded (at most 20, each reason at most 500 characters, no control characters). */
const REPORTED_MAX = 20, REASON_MAX = 500;
const plainText = (v, max) => String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
/** Both reviewers' entries (primary first, then the second opinion's), de-duplicated by path and reason, then capped. */
export const reportedSeparately = (...artifacts) => {
  const seen = new Set();
  return artifacts.flatMap((a) => (Array.isArray(a?.reasoned_exclusions) ? a.reasoned_exclusions : []))
    .filter((x) => isObj(x) && x.pre_existing === true && nonEmpty(x.path) && nonEmpty(x.reason))
    .map((x) => ({ path: plainText(x.path, REASON_MAX), reason: plainText(x.reason, REASON_MAX) }))
    .filter((x) => { const k = `${x.path}\n${x.reason}`; return !seen.has(k) && seen.add(k); }).slice(0, REPORTED_MAX);
};

const carriedFailures = (a) => Array.isArray(a?.carried_failures) ? a.carried_failures.filter(isObj) : [];
const secondOpinionOk = (so) => isObj(so) && nonEmpty(so.route) && nonEmpty(so.reviewer_identity) && nonEmpty(so.candidate_id) && findingsOk(so.findings)
  && typeof so.overflow === 'boolean' && OUTCOMES.has(so.outcome)
  && !(so.outcome === 'FAIL' && !so.findings.length) && !(so.outcome === 'PASS' && so.overflow);

/** A refused artifact cannot supply the missing parts of a replacement review. */
export const completeOriginal = (primary, second) => !contractGaps(primary).length && (second == null || secondOpinionOk(second));

/** Contract gaps of an original primary review (the review.md output contract, nested rows and enums included). */
function contractGaps(p) {
  if (!isObj(p)) return ['missing primary review artifact (counts or a route name are not a review)'];
  const gaps = [];
  for (const f of CONTRACT) {
    if (p[f] === undefined || p[f] === null) gaps.push(`missing primary.${f}`);
    else if (ARRAYS.has(f) && !Array.isArray(p[f])) gaps.push(`primary.${f} must be an array`);
  }
  if (gaps.length) return gaps;
  if (!nonEmpty(p.reviewer_identity) || !nonEmpty(p.candidate_id)) gaps.push('primary.reviewer_identity and primary.candidate_id must be non-empty');
  if (typeof p.overflow !== 'boolean') gaps.push('primary.overflow must be boolean');
  if (!OUTCOMES.has(p.outcome)) gaps.push('primary.outcome must be PASS or FAIL');
  for (const k of ['parity_outcome', 'attack_review_outcome', 'security_outcome']) if (!TRIGGERED.has(p[k])) gaps.push(`primary.${k} must be PASS, FAIL or NOT_TRIGGERED`);
  if (!p.reviewed_paths.length || !p.reviewed_paths.every(nonEmpty)) gaps.push('primary.reviewed_paths must name at least one path');
  if (!p.reasoned_exclusions.every((x) => nonEmpty(x) || (isObj(x) && nonEmpty(x.path) && nonEmpty(x.reason)))) gaps.push('primary.reasoned_exclusions entries need a path and a reason');
  if (!(p.coverage_partitions.length > 0 && p.coverage_partitions.every((c) => isObj(c) && nonEmpty(c.identity) && Array.isArray(c.owned)
    && c.owned.length > 0 && c.owned.every(nonEmpty) && OUTCOMES.has(c.outcome)))) gaps.push('primary.coverage_partitions must be non-empty [{ identity, owned: [path], outcome: PASS|FAIL }]');
  if (!rowsOk(p.acceptance_criteria, ['criterion', 'evidence'], ROW_OUTCOMES)) gaps.push('primary.acceptance_criteria must be non-empty [{ criterion, outcome: PASS|FAIL|NOT_APPLICABLE, evidence }]');
  if (!rowsOk(p.rule_rows, ['subject_id', 'evidence'], ROW_OUTCOMES)) gaps.push('primary.rule_rows must be non-empty [{ subject_id, outcome: PASS|FAIL|NOT_APPLICABLE, evidence }]');
  if (!findingsOk(p.findings)) gaps.push('primary.findings need ids');
  else if (!p.findings.every((f) => nonEmpty(f.severity))) gaps.push('primary.findings need a severity (review.md findings[]: id · severity · path)');
  return gaps;
}

/** The canonical dispositions (review.md "Reconcile once"); anything else is refused. `human waiver` is not accepted from a reconciliation record: a waiver is never self-approved (BRD 7.4). */
export const DISPOSITIONS = new Set(['fix', 'reject — factually wrong', 'reject — out of scope', 'not applicable']);
/** Severities a finding must not be shipped around: only a fix, a refutation or a rule that does not fire resolves them. */
const BLOCKING_SEVERITY = new Set(['blocker', 'critical', 'high', 'major', 'p0', 'p1']);
const KNOWN_SEVERITY = new Set([...BLOCKING_SEVERITY, 'medium', 'minor', 'low', 'info', 'nit', 'p2', 'p3']);
/** Text with invisible format characters (zero-width and the like) removed and trimmed: what a human would see. */
const visible = (v) => (typeof v === 'string' ? v.replace(/\p{Cf}/gu, '').trim() : '');
// An unknown or missing severity (a second opinion may omit it; Codex reports P0..P3) counts as blocking: it cannot be argued below a major unseen.
const blockingSeverity = (s) => { const v = visible(s).toLowerCase(); return !KNOWN_SEVERITY.has(v) || BLOCKING_SEVERITY.has(v); };
const BLOCKER_RESOLUTIONS = new Set(['fix', 'reject — factually wrong', 'not applicable']);
/** Why one finding's disposition is not meaningful (empty when it is): canonical action, evidence for every rejection, no out-of-scope blocker/major. */
function dispositionGaps(f, d, label) {
  const gaps = [];
  if (!DISPOSITIONS.has(d.disposition)) gaps.push(`${label}: disposition ${JSON.stringify(d.disposition)} is not one of ${[...DISPOSITIONS].join(' | ')}`);
  else {
    if (d.disposition !== 'fix' && !/[\p{L}\p{N}]/u.test(visible(d.evidence))) gaps.push(`${label}: disposition ${d.disposition} needs evidence`);
    if (blockingSeverity(f.severity) && !BLOCKER_RESOLUTIONS.has(d.disposition)) gaps.push(`${label}: ${f.severity} finding cannot be ${d.disposition}; fix it or refute it with evidence`);
  }
  return gaps;
}
/**
 * ASTF-128 (BRD 12.3): one canonical spelling of a '<provider>:<model>[:<suffix>]' identity, so a different SPELLING of the same
 * served model is never a second reviewer: the provider's vendor name is its carrier id (anthropic -> claude, openai -> codex),
 * case never matters, and a dated snapshot of a model (`-YYYYMMDD`, `-YYYY-MM-DD`) is that model. Anything else stays exact (a different model
 * is distinct). The supervisor stamps the reviewer identity from the launch itself; this is the gate's backstop for any other
 * route that supplies one.
 */
const PROVIDER_ALIASES = Object.freeze({ anthropic: 'claude', openai: 'codex' });
export function canonicalIdentity(id) {
  if (!nonEmpty(id)) return id;
  const [provider, model, ...rest] = id.toLowerCase().split(':').map((x) => x.trim()); // a padded segment is the same segment
  const p = PROVIDER_ALIASES[provider] ?? provider;
  return model === undefined ? p : [p, model.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, ''), ...rest].join(':');
}
/** The canonical provider of an identity (the cross-model rule of a risky unit compares this, never the spelling). */
export const canonicalProvider = (id) => String(canonicalIdentity(id)).split(':')[0];
/**
 * Identities are '<provider>:<model>' (builders, from the engine's real dispatches); a reviewer
 * identity that equals a builder identity or extends it with ':<suffix>' is that builder.
 */
const sameIdentity = (a, b) => {
  if (!nonEmpty(a) || !nonEmpty(b)) return false;
  const x = canonicalIdentity(a), y = canonicalIdentity(b);
  return x === y || x.startsWith(y + ':') || y.startsWith(x + ':');
};
/**
 * Two reviewers are one when their identities are the same or share '<provider>:<model>' (a role
 * suffix such as ':primary' and ':second' does not make the same model a second reviewer).
 */
export const sameReviewer = (a, b) => sameIdentity(a, b) || (nonEmpty(a) && nonEmpty(b)
  && canonicalIdentity(a).split(':').slice(0, 2).join(':') === canonicalIdentity(b).split(':').slice(0, 2).join(':'));
const DEFAULT_MODEL = ':provider-default';
/**
 * The builder `identity` names, if any. A builder recorded as '<provider>:provider-default' ran the
 * CLI's unresolved default model, which may be any model of that provider: it matches EVERY
 * '<provider>:...' reviewer (independence unknown is refused, never assumed).
 */
/** ASTF-141: the gate's own builder rule over a list of builder identities, so route selection never picks a reviewer the gate then refuses. */
/** ASTF-141: whether `p` and `s` can be the primary and second opinion (a risky unit: of different providers). The one rule builder routing and review dispatch share. */
export const reviewPair = (p, s, crossProvider = false) => !sameReviewer(p, s) && !(crossProvider && canonicalProvider(p) === canonicalProvider(s));
export const builtBy = (identities, identity) => builderOf({ builders: (identities ?? []).map((i) => ({ identity: i })) }, identity) !== undefined;
const builderOf = (state, identity) => (state.builders ?? []).find((b) => sameIdentity(identity, b?.identity)
  || (nonEmpty(identity) && nonEmpty(b?.identity) && b.identity.endsWith(DEFAULT_MODEL)
    && canonicalIdentity(identity).startsWith(canonicalIdentity(b.identity).slice(0, -DEFAULT_MODEL.length) + ':')));

/**
 * Accept an original review (primary + second opinion + reconciliation) or a confirmation of its repair.
 * `policy` is set by the engine, never by an input: `secondOpinion` 'required' (default) or 'optional'
 * (validated when present: a unit review of a unit that is not risky), and `confirmationSecondOpinion`
 * 'none' (default: not read), 'optional' or 'required' (a risky unit's targeted confirmation).
 * Every accepted original records `second_opinion_outcome` (null without a second opinion; ASTF-156: the merge
 * step reads it), last. `recordVerdicts` (engine-set from config.auditRecord, W3-record) only adds keys to an
 * accepted record, after the existing ones: an original gets primary_outcome, second_opinion_outcome,
 * second_opinion_identity and reconciliation (reconciliation.summary normalized by boundedSummary,
 * never refused); a confirmation gets primary_outcome. It never changes a decision.
 */
export function gateReview(input, policy = {}) {
  const state = input?.state ?? {};
  const rx = input?.review_execution;
  const chain = state.review_chain ?? [];
  if (!nonEmpty(rx)) return no('incomplete_contract', ['missing review_execution']);
  // A nested verdict must never be hidden by a complete flat PASS, on either leg.
  if ([input.primary, input.second_opinion].some(a => isObj(a) && (Object.hasOwn(a, 'primary') || Object.hasOwn(a, 'second_opinion'))))
    return no('incomplete_contract', [WRAPPED]);
  if (input.artifacts?.parity && input.primary?.outcome === 'PASS' && input.primary.parity_outcome !== 'PASS')
    return no('incomplete_contract', ['parity_outcome: a passing UI review or confirmation requires a passing parity assessment']);
  for (const key of Object.keys(input.artifacts ?? {})) {
    if (input.primary?.outcome === 'PASS' && !/^sha256:[0-9a-f]{64}$/.test(input.graded_artifacts?.[key] ?? ''))
      return no('incomplete_contract', [`graded_artifacts.${key}: provide the sha256:<hex> digest of the evidence you reviewed`]);
  }
  if (input.kind === 'confirmation') {
    for (const [leg, artifact] of [['primary', input.primary], ['second_opinion', input.second_opinion]]) {
      const failed = artifact?.failed_findings;
      if (failed !== undefined && (!Array.isArray(failed) || (artifact.outcome === 'PASS' && failed.length)))
        return no('incomplete_contract', [`${leg}.failed_findings must be an array and must be empty on PASS`]);
    }
    if (passesOver(input.primary) || passesOver(input.second_opinion)) return no('incomplete_contract', [OMITTED]);
    return confirm(input, state, rx, chain, policy.confirmationSecondOpinion ?? 'none', { recordVerdicts: policy.recordVerdicts === true }, policy.confirmationRepairs === true ? policy.rcaFirst : null);
  }
  if (input.kind !== 'original') return no('incomplete_contract', [`unknown review kind: ${String(input.kind)}`]);

  const p = input.primary;
  const gaps = contractGaps(p);
  if (gaps.length) return no('incomplete_contract', gaps);
  if (passesOver(p) || passesOver(input.second_opinion)) return no('incomplete_contract', [OMITTED]);
  if (p.parity_outcome !== 'NOT_TRIGGERED' && !(input.artifacts?.parity && p.outcome === 'FAIL' && p.parity_outcome === 'FAIL') && !nonEmpty(input.graded_artifacts?.parity)) {
    return no('incomplete_contract', ['graded_artifacts.parity: the digest of the graded parity artifact is required when parity is triggered']);
  }
  if (chain.some((r) => r.review_execution === rx)) return no('chain_broken', [`review_execution ${rx} already has records; start a new execution`]);
  const b = builderOf(state, p.reviewer_identity);
  if (b) return no('reviewer_is_builder', [`${p.reviewer_identity} built ${b.node}`]);
  if (p.candidate_id !== state.frozen_candidate) return no('stale_candidate', [`primary reviewed ${p.candidate_id}, frozen is ${state.frozen_candidate}`]);

  // ASTF-137 (BRD 12.9, 12.10): the first review after an RCA's remedy (a generation's, or the release of a unit) records the independent reviewer's JUDGMENT of the remedy: was it
  // carried out as recorded and is its approach materially different from the failed ones? A review that says no cannot PASS. No similarity is computed: the reviewer judges, with evidence.
  const verdict = p.rca_verdict;
  if (policy.rcaVerdict === true) {
    if (!isObj(verdict) || typeof verdict.remedy_carried_out !== 'boolean' || typeof verdict.approach_changed !== 'boolean' || !nonEmpty(verdict.evidence)) {
      return no('rca_verdict_missing', ['this review follows an RCA remedy: primary.rca_verdict = { remedy_carried_out: boolean, approach_changed: boolean, evidence: string } records whether the remedy was carried out as recorded and whether its approach materially differs from the failed ones']);
    }
    if (p.outcome === 'PASS' && !(verdict.remedy_carried_out && verdict.approach_changed)) {
      return no('rca_verdict_negative', [`the reviewer judged the remedy ${verdict.remedy_carried_out ? '' : 'not carried out as recorded'}${!verdict.remedy_carried_out && !verdict.approach_changed ? ' and ' : ''}${verdict.approach_changed ? '' : 'not a materially changed approach'}: such a review cannot PASS (record the FAIL with its finding)`]);
    }
  }
  const so = input.second_opinion;
  const hasSo = so !== undefined && so !== null;
  if (!hasSo && policy.secondOpinion !== 'optional') return no('missing_second_opinion', ['no second-opinion artifact']);
  if (hasSo) {
    if (!secondOpinionOk(so)) return no('second_opinion_unusable', ['second opinion must carry route, reviewer_identity, candidate_id, findings, overflow and a consistent outcome']);
    const sb = builderOf(state, so.reviewer_identity);
    if (sb) return no('reviewer_is_builder', [`second opinion ${so.reviewer_identity} built ${sb.node}`]);
    if (sameReviewer(p.reviewer_identity, so.reviewer_identity)) {
      return no('reviewers_not_distinct', [`primary and second opinion are the same reviewer (${p.reviewer_identity})`]);
    }
    if (so.candidate_id !== state.frozen_candidate) return no('stale_candidate', [`second opinion reviewed ${so.candidate_id}, frozen is ${state.frozen_candidate}`]);
  }

  const dispositions = input.reconciliation?.dispositions;
  if (!Array.isArray(dispositions)) return no('missing_reconciliation', ['no reconciliation record']);
  const dispOf = (id, fromPrimary) => dispositions.find((d) => isObj(d) && d.finding_id === id
    && (fromPrimary ? d.source === 'primary' : d.source !== 'primary') && nonEmpty(d.disposition));
  const all = [...p.findings.map((f) => [f, true]), ...(hasSo ? so.findings : []).map((f) => [f, false])];
  const undisposed = all.filter(([f, pr]) => !dispOf(f.id, pr)).map(([f, pr]) => `${pr ? 'primary' : so.route}:${f.id}`);
  if (undisposed.length) return no('missing_reconciliation', undisposed.map((x) => `no disposition for ${x}`));
  const dupes = all.filter(([f, pr]) => dispositions.filter((d) => isObj(d) && d.finding_id === f.id && (pr ? d.source === 'primary' : d.source !== 'primary')).length > 1)
    .map(([f, pr]) => `${pr ? 'primary' : so.route}:${f.id}: more than one disposition row`);
  if (dupes.length) return no('invalid_disposition', dupes);
  const badDisp = all.flatMap(([f, pr]) => dispositionGaps(f, dispOf(f.id, pr), `${pr ? 'primary' : so.route}:${f.id}`));
  if (badDisp.length) return no('invalid_disposition', badDisp);
  const fixed = all.filter(([f, pr]) => dispOf(f.id, pr).disposition === 'fix');
  const fixes = fixed.map(([f]) => f);
  // A replacement reviewer did not vote on the earlier reporter's claims. Only reconciliation
  // can turn those claims into fixes. A PASS still cannot accompany any fresh fix or failed check.
  const freshFix = fixes.some(f => !nonEmpty(f.carried_from));

  const failedChecks = (a) => [['parity_outcome', a.parity_outcome], ['attack_review_outcome', a.attack_review_outcome], ['security_outcome', a.security_outcome],
    ...['coverage_partitions', 'acceptance_criteria', 'rule_rows'].flatMap((k) => (Array.isArray(a[k]) ? a[k] : []).map((row, i) => [`${k}[${i}]`, row?.outcome]))]
    .filter(([, o]) => o === 'FAIL').map(([k]) => k);
  const failed = failedChecks(p);
  // Overflow (either reviewer) means unlisted material findings: the review cannot PASS, and a FAIL is terminal.
  const overflow = p.overflow || (hasSo && so.overflow);
  if (p.outcome === 'PASS' && (failed.length || overflow || freshFix)) {
    return no('outcome_inconsistent', [...failed.map((k) => `PASS with ${k} FAIL`), ...(overflow ? ['PASS with overflow'] : []), ...(freshFix ? ['PASS with findings to fix'] : [])]);
  }
  const unbound = fixes.filter((f) => { const ps = pathsOf(f); return !ps.length || !ps.every(nonEmpty); });
  if (unbound.length) return no('incomplete_contract', unbound.map((f) => `finding ${f.id} to fix has no path`));
  // ASTF-137: the identity judgment a fix finding owes against the earlier fix findings of the run (every chain)
  const earlierFix = earlierFixFindings(policy.rcaFirst?.records ?? state.review_chain ?? []);
  const judged = reviewJudgment(fixed.map(([f, pr]) => ({ label: `${pr ? 'primary' : so.route}:${f.id}`, finding: f, row: dispOf(f.id, pr) })), earlierFix);
  if (judged.length) return no('incomplete_contract', judged);
  // a repeat keeps the ROOT identity of the finding it names (naming an earlier repeat by its own id never starts a new count)
  const rootOf = (name) => earlierFix.find((e) => e.identity === name || e.own === name)?.identity ?? name;

  // Canonical review-chain record: the engine's finding-bound REPAIR authorization and eval read exactly this.
  // A terminal (overflow) FAIL opens no ordinary repair: only an explicitly authorized retry continues.
  // Overflow reported earlier is binding on the review, independent of either current vote.
  const priorChecks = carriedFailures(p).some(r => failedChecks(r).length
    || [r.security_rows, r.deviation_rows, r.adversarial_rows].some(rows => Array.isArray(rows) && rows.some(row => row?.outcome === 'FAIL')));
  const priorDenial = policy.rcaVerdict === true && carriedFailures(p).some(r => r.rca_verdict?.remedy_carried_out === false || r.rca_verdict?.approach_changed === false);
  const terminal = overflow || [...carriedFailures(p), ...carriedFailures(so)].some(r => r.overflow === true || r.carried_overflow === true);
  const outcome = terminal || priorChecks || priorDenial || fixes.length ? 'FAIL' : p.outcome;
  const repairable = fixes.length > 0 && !terminal;
  const findings = all.map(([f, pr]) => { const d = dispOf(f.id, pr); return { id: f.id, source: pr ? 'primary' : so.route, severity: nonEmpty(f.severity) ? f.severity : 'unknown',
    ...(nonEmpty(f.carried_from) ? { carried_from: f.carried_from } : {}),
    paths: [...pathsOf(f)], disposition: d.disposition, ...(d.disposition === 'fix' && typeof d.repeats === 'string' ? { identity: rootOf(d.repeats) } : {}),
    ...(d.disposition === 'fix' && nonEmpty(d.approach) ? { approach: String(d.approach).slice(0, APPROACH_MAX) } : {}),
    ...(d.disposition === 'fix' && typeof d.repeats === 'string' && typeof d.same_approach === 'boolean' ? { same_approach: d.same_approach } : {}) }; });
  // ASTF-140: both reviewers' copies of one finding to fix (content for content, id aside) are ONE defect: one identity (the judged repeat from either row, else the
  // primary's own name) and one approach judgment (any copy judged the same approach counts), so recurrence is never split between two names
  const claim = ({ id: _id, carried_from: _origin, ...rest }) => rest;
  all.forEach(([f, pr], i) => {
    if (pr || findings[i].disposition !== 'fix') return;
    const j = all.findIndex(([g, gp], k) => gp && findings[k].disposition === 'fix' && sameContent(claim(g), claim(f)));
    if (j < 0) return;
    const pair = [findings[j], findings[i]], identity = pair.find((x) => x.identity)?.identity ?? idOf(rx, findings[j]);
    const judged = pair.map((x) => x.same_approach).filter((v) => typeof v === 'boolean');
    for (const x of pair) { if (identity !== idOf(rx, x)) x.identity = identity; if (judged.length) x.same_approach = judged.includes(true); }
  });
  // ASTF-136 (BRD 12.8, 12.9): a finding's third occurrence opens no ordinary repair: the RCA and a changed approach come first
  // policy.rcaFirst = { records, generations }: every review chain of the run (the final review's and each unit's) and its RCA generations
  const rcaFirst = repairable && policy.rcaFirst ? findingRecurrence([...policy.rcaFirst.records, { review_execution: rx, kind: 'original', outcome: 'FAIL', findings }], policy.rcaFirst.generations).needs_rca : [];
  // ASTF-215 (BRD 12.10): a review that judged the RCA's remedy not carried out, or its approach unchanged, opens no ordinary repair: the
  // finding goes back to the RCA route (a changed approach first), never to a repair of the approach the reviewer just rejected
  const deniedRca = repairable && policy.rcaVerdict === true && (priorDenial || !(verdict.remedy_carried_out && verdict.approach_changed));
  if (deniedRca && !rcaFirst.length) rcaFirst.push(...[...new Set(findings.filter((x) => x.disposition === 'fix').map((x) => identityOf(rx, x)))].map((key) => ({ key, denied: true })));
  const repairs = repairable && !rcaFirst.length;
  const write_set = repairs ? [...new Set([...fixes.flatMap(pathsOf), ...(input.repair_ownership ?? [])])].sort() : [];
  const record = { review_execution: rx, kind: 'original', outcome, candidate_id: p.candidate_id, reviewer_identity: p.reviewer_identity,
    second_opinion_route: hasSo ? so.route : null, graded_artifacts: { ...(input.graded_artifacts ?? {}) }, fix_findings: fixes.map((f) => f.id), findings, write_set, overflow: terminal,
    ...(rcaFirst.length ? { rca_required: rcaFirst.map((k) => k.key) } : {}),
    // ASTF-180 (BRD 13.12, 14.5, 14.6): unrelated pre-existing problems either reviewer reported separately (reasoned_exclusions with
    // pre_existing: true), kept on the record for the PR body; they decide nothing here and are not findings against the candidate
    ...(reportedSeparately(p, hasSo ? so : null).length ? { reported_separately: reportedSeparately(p, hasSo ? so : null) } : {}),
    ...(policy.rcaVerdict === true ? { rca_verdict: { remedy_carried_out: verdict.remedy_carried_out, approach_changed: verdict.approach_changed, evidence: String(verdict.evidence).slice(0, SUMMARY_MAX) } } : {}),
    ...(policy.recordVerdicts === true ? { primary_outcome: p.outcome, second_opinion_outcome: hasSo ? so.outcome : null,
      second_opinion_identity: hasSo ? so.reviewer_identity : null, reconciliation: boundedSummary(input.reconciliation.summary) }
      // ASTF-156: the second opinion's verdict is part of every original record (the merge reads it: merge-ops engineFailures); it decides nothing here
      : { second_opinion_outcome: hasSo ? so.outcome : null }) };
  if (terminal) {
    return { ok: true, code: 'review_terminal', judgment_point: true, terminal: true, record,
      reasons: ['overflow FAIL is terminal: no repair opens; continuing needs an explicitly authorized retry (RUN-STATE RETRY linked to this execution)'] };
  }
  const out = { ok: true, code: 'review_accepted', reasons: rcaFirst.map((k) => (k.denied ? `finding ${k.key}: the reviewer judged the RCA remedy not carried out or its approach unchanged: no repair opens, a new RCA recording a changed approach comes first (BRD 12.10)`
    : `finding ${k.key} failed review ${k.since_rca} times: no repair opens, an RCA recording a changed approach comes first (BRD 12.8, 12.10)`)), record };
  if (rcaFirst.length) out.rca_required = rcaFirst.map((k) => k.key);
  if (repairs) out.repair = { review_execution: rx, write_set: [...write_set] };
  return out;
}

/** Longest reconciliation.summary a record keeps (W3-record); untrusted diagnostic text, never authority. */
export const SUMMARY_MAX = 2000;
/** reconciliation.summary as recorded: a string cut to SUMMARY_MAX characters, anything else null (normalized, never refused). */
export const boundedSummary = (v) => (typeof v === 'string' ? v.slice(0, SUMMARY_MAX) : null);

export const confirmationOk = (c) => isObj(c) && nonEmpty(c.reviewer_identity) && nonEmpty(c.candidate_id) && Array.isArray(c.checked_findings)
  && OUTCOMES.has(c.outcome) && nonEmpty(c.evidence);

/**
 * Targeted confirmation of the latest repair within the same review_execution (ASTF-215, BRD 12.7, 12.8): one confirmation per
 * repaired candidate, by the same independence rules every round (a reviewer that built nothing, the candidate the repair produced,
 * every fixed finding checked, the second-opinion policy). With `rcaFirst` (the final review: every chain of the run and its RCA
 * generations), a FAIL decides the next step from the existing recurrence count alone, never a round counter: while no finding has
 * failed the same approach three times (findingRecurrence run < 3) the next finding-bound repair opens over the ORIGINAL write set
 * (`repair`, never wider); at the third occurrence no repair opens and the RCA comes first (`rca_required`, BRD 12.9, 12.10).
 * Final and pre-freeze unit reviews set policy.confirmationRepairs. Without it a FAIL opens nothing. With `secondOpinion`
 * 'required' (or 'optional' and present) a second confirmation of the same shape plus `route`, by a
 * different non-builder reviewer on the same candidate, is validated too; the record's outcome is
 * PASS only when both are. `recording.recordVerdicts` (a recording policy, separate from the
 * second-opinion policy) appends the primary's own outcome as primary_outcome.
 */
function confirm(input, state, rx, chain, secondOpinion = 'none', recording = {}, rcaFirst = null) {
  const p = input.primary;
  if (!confirmationOk(p)) {
    return no('incomplete_contract', ['confirmation needs reviewer_identity, candidate_id, checked_findings, outcome and evidence']);
  }
  const mine = chain.filter((r) => r.review_execution === rx);
  const original = mine.find((r) => r.kind === 'original' && r.outcome === 'FAIL');
  const repair = original && mine.findLast((r) => r.kind === 'repair' && chain.indexOf(r) > chain.indexOf(original));
  if (!original || !repair) return no('chain_broken', [`review_execution ${rx} has no original FAIL followed by a repair`]);
  // ASTF-215: a confirmation confirms the LATEST repair, once (a confirmed repair needs a new repair before another confirmation)
  if (mine.at(-1) !== repair) return no('chain_broken', [`review_execution ${rx}: its latest repair already has its confirmation; another confirmation follows another repair`]);
  // ASTF-140: a rejection whose place the repair changed is re-assessed by the confirming reviewer (rows { finding_id, source, holds, evidence })
  const owed = rejectionsToRevalidate(chain, rx);
  const rows = Array.isArray(p.revalidated_rejections) ? p.revalidated_rejections.filter(isObj) : [];
  const rowOf = (o) => rows.find((r) => r.finding_id === o.id && r.source === o.source);
  const dupRows = owed.filter((o) => rows.filter((r) => r.finding_id === o.id && r.source === o.source).length > 1);
  if (dupRows.length) return no('incomplete_contract', dupRows.map((o) => `rejected finding ${o.key} has more than one revalidated_rejections row`));
  const supported = r => typeof r?.holds === 'boolean' && /[\p{L}\p{N}]/u.test(visible(r.evidence));
  const unrevalidated = owed.filter(o => !supported(rowOf(o)));
  if (unrevalidated.length) return no('incomplete_contract', unrevalidated.map((o) => `rejected finding ${o.key} (${o.disposition}) was rejected by the repaired review: revalidated_rejections needs { finding_id: "${o.id}", source: "${o.source}", holds: true|false, evidence }`));
  // A past rejection may have been reopened by a refused submission. Its evidence
  // cannot supply the current reviewer's mandatory revalidation row above.
  const primaryFailures = carriedFailures(p);
  const priorRows = primaryFailures.flatMap((r) => Array.isArray(r.revalidated_rejections) ? r.revalidated_rejections : []);
  const decision = (o) => priorRows.find((r) => r?.finding_id === o.id && r.source === o.source && r.holds === false && supported(r)) ?? rowOf(o);
  const reopened = owed.filter((o) => decision(o).holds === false);
  const unchecked = (original.fix_findings ?? []).filter((id) => !p.checked_findings.includes(id));
  if (!p.checked_findings.length || unchecked.length) return no('incomplete_contract', [`confirmation must check every fixed finding: ${unchecked.join(', ') || '(none listed)'}`]);
  const b = builderOf(state, p.reviewer_identity);
  if (b) return no('reviewer_is_builder', [`${p.reviewer_identity} built ${b.node}`]);
  if (p.candidate_id !== state.frozen_candidate || p.candidate_id !== repair.new_candidate) {
    return no('stale_candidate', [`confirmation reviewed ${p.candidate_id}; repaired candidate is ${repair.new_candidate}, frozen is ${state.frozen_candidate}`]);
  }
  const so = input.second_opinion;
  const hasSo = secondOpinion !== 'none' && so !== undefined && so !== null;
  if (secondOpinion === 'required' && !hasSo) return no('missing_second_opinion', ['this confirmation needs a second-opinion confirmation']);
  if (hasSo) {
    if (!confirmationOk(so) || !nonEmpty(so.route)) return no('second_opinion_unusable', ['second-opinion confirmation needs route, reviewer_identity, candidate_id, checked_findings, outcome and evidence']);
    const sUnchecked = (original.fix_findings ?? []).filter((id) => !so.checked_findings.includes(id));
    if (sUnchecked.length) return no('incomplete_contract', [`second-opinion confirmation must check every fixed finding: ${sUnchecked.join(', ')}`]);
    const sb = builderOf(state, so.reviewer_identity);
    if (sb) return no('reviewer_is_builder', [`second opinion ${so.reviewer_identity} built ${sb.node}`]);
    if (sameReviewer(p.reviewer_identity, so.reviewer_identity)) return no('reviewers_not_distinct', [`primary and second opinion are the same reviewer (${p.reviewer_identity})`]);
    if (so.candidate_id !== p.candidate_id) return no('stale_candidate', [`second-opinion confirmation reviewed ${so.candidate_id}, the primary ${p.candidate_id}`]);
  }
  const record = { review_execution: rx, kind: 'confirmation', outcome: p.outcome, candidate_id: p.candidate_id,
    reviewer_identity: p.reviewer_identity, checked_findings: [...p.checked_findings] };
  if (input.artifacts && record.outcome === 'PASS') {
    // Confirmation binds the repaired evidence. Keep grades outside the scope of this repair.
    record.graded_artifacts = { ...original.graded_artifacts };
    for (const key of Object.keys(input.artifacts)) record.graded_artifacts[key] = input.graded_artifacts[key];
  }
  const round = mine.filter((r) => r.kind === 'repair').length; // ASTF-215: the confirmation of the n-th repair is its own occurrence record
  if (round > 1) record.round = round;
  if (owed.length) record.revalidated_rejections = owed.map((o) => ({ key: o.key, holds: decision(o).holds }));
  if (reopened.length) { record.outcome = 'FAIL'; record.reopened_rejections = reopened.map((o) => ({ key: o.key, identity: idOf(rx, { id: o.id, source: o.source }), paths: o.paths, evidence: boundedSummary(decision(o).evidence) })); } // a rejection that no longer holds is a finding that stands: the confirmation fails
  if (hasSo) Object.assign(record, { outcome: record.outcome === 'PASS' && p.outcome === 'PASS' && so.outcome === 'PASS' ? 'PASS' : 'FAIL',
    second_opinion_route: so.route, second_opinion_identity: so.reviewer_identity, second_opinion_outcome: so.outcome });
  // A primary that explicitly cleared the fixes and challenged only a rejection
  // contributes through decision() above. An unsupported row cannot fail every fix.
  const rejectionOnly = r => Array.isArray(r.failed_findings) && !r.failed_findings.length
    && Array.isArray(r.revalidated_rejections) && r.revalidated_rejections.some(row => row?.holds === false);
  const carried = [...primaryFailures.filter(r => !rejectionOnly(r)), ...(hasSo ? carriedFailures(so) : [])];
  // A refused vote can still name a failed fix. Never transfer that claim to the fresh vote.
  const failedFix = r => r.outcome === 'FAIL' || (Array.isArray(r.failed_findings) && r.failed_findings.length > 0);
  if (carried.some(failedFix)) record.outcome = 'FAIL';
  if (record.outcome === 'FAIL') {
    // ASTF-136: which fixes did not hold. A reviewer names them (failed_findings, among the fixes); naming none means every fix; a failure
    // that is none of the fixes (a new regression) counts against the one shared unattributed key, never against a fix that held.
    const fixIds = original.fix_findings ?? [];
    const failing = [p, ...(hasSo ? [so] : []), ...carried].filter(failedFix);
    const named = failing.map((r) => (Array.isArray(r.failed_findings) && (r.failed_findings.length || (reopened.length && (r === p || primaryFailures.includes(r)))) ? r.failed_findings : fixIds)); // ASTF-140: an explicit empty list from the primary that reopened a rejection says every fix held; no list still counts them all
    const failedIds = new Set(named.flat().filter((id) => fixIds.includes(id)));
    const strays = named.flat().some((id) => !fixIds.includes(id) && !reopened.some((o) => o.id === id)); // a failure that is none of the fixes and no reopened rejection (a new regression)
    const fixRows = (original.findings ?? []).filter((f) => f.disposition === 'fix');
    const keys = [...new Set(fixRows.filter((f) => failedIds.has(f.id)).map((f) => identityOf(rx, f)))].sort();
    // recorded only when it says more than the record already does (every fix, derived from the original's findings)
    const allKeys = [...new Set(fixRows.map((f) => identityOf(rx, f)))].sort();
    const reopenedKeys = reopened.map((o) => idOf(rx, { id: o.id, source: o.source }));
    if (reopenedKeys.length) record.finding_keys = [...new Set([...keys, ...reopenedKeys, ...(strays ? [UNATTRIBUTED] : [])])].sort(); // a rejection that no longer holds is a finding that failed review, counted by its own identity
    else if (allKeys.length && (strays || !keys.length)) record.finding_keys = [...keys, UNATTRIBUTED];
    else if (allKeys.length && keys.join() !== allKeys.join()) record.finding_keys = keys;
  }
  if (recording.recordVerdicts === true) record.primary_outcome = p.outcome;
  // ASTF-215 (BRD 12.8-12.10, 17.4): the next step of a failed confirmation, from the recorded recurrence only
  if (record.outcome === 'FAIL' && rcaFirst) {
    const due = findingRecurrence([...rcaFirst.records, record], rcaFirst.generations).needs_rca;
    if (due.length) {
      record.rca_required = due.map((k) => k.key);
      return { ok: true, code: 'review_accepted', reasons: due.map((k) => `finding ${k.key} failed review ${k.run} times with one approach: no repair opens, an RCA recording a changed approach comes first (BRD 12.8, 12.10)`), record, rca_required: [...record.rca_required] };
    }
    // the next repair is bounded by the original write set: it opens only when every finding that failed is a fix (or reopened rejection) of
    // this execution whose paths lie inside that set. A failure that names nothing repairable there (a stray regression, a rejection elsewhere)
    // opens no repair: it stays on the existing route (the RCA path, or a new original review), never a wider write set
    const ws = (original.write_set ?? []).map(normPath);
    const inside = (ps) => ps.length > 0 && ps.every((q) => ws.some((w) => normPath(q) === w || normPath(q).startsWith(w + '/')));
    const fixRows = (original.findings ?? []).filter((f) => f.disposition === 'fix');
    const pathsOfKey = (key) => { const f = fixRows.find((x) => identityOf(rx, x) === key); if (f) return f.paths ?? [];
      const o = (record.reopened_rejections ?? []).find((x) => x.identity === key); return o ? o.paths ?? [] : []; };
    if (!failedIdentities(record, chain).every((key) => key !== UNATTRIBUTED && inside(pathsOfKey(key)))) return { ok: true, code: 'review_accepted', reasons: ['a finding that failed this confirmation is outside the repaired findings\' write set: no further repair opens inside this execution'], record };
    record.repair_opened = true;
    return { ok: true, code: 'review_accepted', reasons: [], record, repair: { review_execution: rx, write_set: [...(original.write_set ?? [])] } };
  }
  return { ok: true, code: 'review_accepted', reasons: [], record };
}

// ---------------------------------------------------------------------------
// gateShipReady

/** True when `list` is exactly the pinned pair for `ticket` (order-insensitive, byte-exact). */
export function exactExclusions(list, ticket) {
  const want = [`.specs/plans/${ticket}.md`, 'session-log.md'];
  return Array.isArray(list) && list.length === 2 && new Set(list).size === 2 && want.every((w) => list.includes(w));
}

/** Ticket-level `config.riskLabels` (any evidence label, incl. `ui`) united with recorded and node risk labels. */
export function riskLabels(state) {
  const nodeRisk = isObj(state.nodes) ? Object.values(state.nodes).flatMap((n) => (Array.isArray(n?.risk) ? n.risk : [])) : [];
  return [...new Set([...(state.risk_labels ?? []), ...(state.config?.riskLabels ?? []), ...nodeRisk])];
}

/**
 * G11 (owner decision 2026-12-13): the slot's (node, or '<addendum_id>/<node>') latest comparison could not assert anything on the
 * base. It blocks no dispatch and is never credit: ship-ready owes every pinned spec 'pass' in the candidate's own proof, next to
 * the review's test-effectiveness row. Only on a run whose review carries that row (S.adversarial); a later baseline pass
 * (RED_ADVERSE) ends it.
 */
export function uncompared(state, slot) {
  if (state?.adversarial !== 1 || isObj(state.gates?.red?.[slot]) || isObj(state.gates?.red_addendum?.[slot])) return false; // accepted evidence governs
  return (state.events ?? []).findLast((e) => (e.type === 'RED_UNCOMPARED' || e.type === 'RED_ADVERSE') && e.slot === slot)?.type === 'RED_UNCOMPARED';
}
/** The done nodes proven on the candidate instead of by a comparison. */
export const uncomparedNodes = (state = {}) => Object.entries(isObj(state.nodes) ? state.nodes : {})
  .filter(([id, n]) => n?.redSpecs?.length && n.state === 'done' && uncompared(state, id));

/**
 * RED eligibility, the one definition: done nodes that declare redSpecs and have no accepted RED in
 * `state.gates.red` (a cancelled node owes none; an unfinished one is not yet due). `status` reports it as
 * `red_pending` (engine-attempts.mjs redPending) and ship-ready refuses on it as `red_missing`, leaf nodes
 * included: a leaf has no dependent whose dispatch barrier would otherwise demand its RED (ASTF-124, B01).
 */
export function redOwed(state = {}) {
  const red = isObj(state.gates?.red) ? state.gates.red : {};
  // an own, object-valued record only: a node id such as `constructor` must not resolve through the prototype
  const accepted = (id) => Object.hasOwn(red, id) && isObj(red[id]);
  return Object.entries(isObj(state.nodes) ? state.nodes : {})
    .filter(([id, n]) => Array.isArray(n?.redSpecs) && n.redSpecs.length && n.state === 'done' && !accepted(id) && !uncompared(state, id)).map(([id]) => id);
}

/**
 * Emit SHIP_READY only when candidate, exclusions, review chain, artifacts, completeness (nodes,
 * attempts, repairs, judgments, every owed RED accepted), risk evidence and local proof all bind. Local proof is the record
 * the engine wrote by running the DAG's bound testCommands; it is never taken from an input.
 */
export function gateShipReady({ state = {}, current = {} } = {}) {
  const reasons = [];
  const add = (r) => { if (!reasons.includes(r)) reasons.push(r); };
  if (!nonEmpty(state.ticket) || !exactExclusions(state.pinned_exclusions, state.ticket) || !exactExclusions(current.exclusions, state.ticket)) add('exclusions_altered');

  const chain = state.review_chain ?? [];
  const last = chain.at(-1);
  const accepted = last && (last.kind === 'original' || last.kind === 'confirmation') && last.outcome === 'PASS';
  if (!accepted) add('review_not_accepted');
  if (accepted && current.candidate_id !== last.candidate_id) add('candidate_mismatch');
  if (accepted) {
    // defence in depth: a blocker/major finding of the accepted execution that is neither fixed, refuted nor not-applicable stays unresolved
    const orig = chain.find((r) => r.review_execution === last.review_execution && r.kind === 'original');
    if ((orig?.findings ?? []).some((f) => blockingSeverity(f.severity) && !BLOCKER_RESOLUTIONS.has(f.disposition))) add('unresolved_blocker');
  }
  // ASTF-139 (BRD 4.4, 12.2): the engine derives what the CURRENT classification obliges (a reclassification updates it); absent = not judged here
  const ob = current.obligations;
  if (accepted && ob?.reviewers === 2) {
    const orig2 = chain.find((r) => r.review_execution === last.review_execution && r.kind === 'original');
    if (!nonEmpty(orig2?.second_opinion_route)) add('second_review_missing');
  }
  if (ob?.debate === true && ob.debate_attested !== true) add('planning_debate_missing');
  if (accepted) {
    const graded = last.graded_artifacts ?? chain.find((r) => r.review_execution === last.review_execution && r.kind === 'original')?.graded_artifacts ?? {};
    for (const [k, digest] of Object.entries(graded)) if (current.artifact_digests?.[k] !== digest) add('artifact_changed');
  }

  // Completeness: every required node finished, nothing in flight, no open repair, no open judgment.
  const nodes = isObj(state.nodes) ? Object.values(state.nodes) : [];
  if (nodes.some((n) => !['done', 'cancelled'].includes(n?.state))) add('nodes_unfinished');
  if ((state.attempts ?? []).some((a) => ['intent', 'launched', 'running', 'unknown'].includes(a?.status))) add('attempts_live'); // unknown: quiescence unproven
  if ((state.repairs ?? []).some((r) => ['pending', 'running'].includes(r?.state))) add('repairs_open');
  if ((state.judgments ?? []).length) add('judgments_unresolved');
  // Before the proof: a run that owes RED is refused without running repository commands.
  if (redOwed(state).length) add('red_missing');

  const lp = state.local_proof;
  const proofOk = isObj(lp) && lp.candidate_id === current.candidate_id && Array.isArray(lp.commands) && lp.commands.length > 0
    && lp.commands.every((c) => nonEmpty(c?.cmd) && c.result === 'pass');
  // G11: a node with no comparison is judged on the candidate's proof, so only once that holds (never before the proof can run)
  const deferred = uncomparedNodes(state).flatMap(([, n]) => n.redSpecs);
  const passed = (s) => proofOk && (lp.spec_results ?? []).some((r) => r.file === s.file && r.name === s.name && r.status === 'pass');
  if (proofOk && !deferred.every(passed)) add('red_missing');

  const missing = [];
  for (const kind of requiredEvidence(riskLabels(state))) {
    // spec kinds need accepted RED (or, with no comparison, its own pass in the proof); other kinds an existing artifact
    const ok = (state.risk_evidence ?? []).some((e) => e?.kind === kind && nonEmpty(e.path) && (kind.endsWith('-spec') ? e.red_accepted === true : e.exists !== false))
      || deferred.some((s) => s.kind === kind && (!proofOk || passed(s)));
    if (!ok) missing.push(kind);
  }
  if (missing.length) add('missing_risk_evidence');
  if (!proofOk) add('missing_local_proof');

  // Security policy 2: every effective (boundary, control) pair the engine derived needs its own
  // proof (RED in its slot, spec not rewritten since, named spec 'pass' in this proof). Judged only once
  // the proof holds (the first call must reach the proof run, never loop on it) and after every legacy
  // reason, so a legacy verdict's reasons[0] never changes. Absent for policy-1 runs.
  if (proofOk && current.control_pairs !== undefined) {
    const pairs = Array.isArray(current.control_pairs) ? current.control_pairs : [null];
    const unproven = pairs.filter((p) => p?.proven !== true);
    if (unproven.length) {
      add('control_unproven');
      for (const p of unproven) missing.push(nonEmpty(p?.boundary) && nonEmpty(p?.control) ? controlKind(p.boundary, p.control) : 'malformed-control-pair');
    }
  }

  if (reasons.length) return { ok: false, code: reasons[0], reasons, missing };
  return { ok: true, code: 'ship_ready', reasons, missing, event: { type: 'SHIP_READY', candidate_id: current.candidate_id } };
}
