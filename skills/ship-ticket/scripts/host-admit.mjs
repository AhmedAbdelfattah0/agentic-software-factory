#!/usr/bin/env node
/**
 * Thin CLI over the host claim store (host-claims.mjs). ASTF-129 (B06): there is no host admission. Nothing here samples
 * the host or holds work for memory pressure, load, swap, CPU or heavy slots; the advisory `--class` check (which only
 * sampled) is removed and answers with a usage error naming `run`.
 *
 *   node scripts/host-admit.mjs run [--class heavy|light [--weight N]] [--op-id <id>] [--resource <path|name>:R|W]...
 *                              [--container-owner <o> --container-run <r>] -- <command> [args...]
 *     The CLAIMING path: claims BEFORE spawn (exit 75 on a hold, nothing spawned), starts the command through the launcher in
 *     its own process group, binds the claim to that pgid BEFORE the release byte, waits, and releases the claim once the
 *     group is gone (and no container with the given labels remains, and, for an engine run, every attempt in the run's
 *     existing attempt records is settled or its detached group gone), persisting the post-admission peak. A release the
 *     store refuses leaves the claim charged (`release_deferred`): any later claim reclaims it on proof. JSON lines go to
 *     stderr; the command's stdout/stderr are inherited and its exit code is mirrored. A HOLD (nothing started) also prints
 *     its line on stdout, so a caller that keeps only stdout can read the hold's `reason` (ASTF-185).
 *     ENGINE COMMANDS (`node .../run-engine.mjs <cmd> ...`): class, weight and run binding are DERIVED
 *     (engine-host-claim.mjs: drive = min(config.width, DAG nodes), no width = node count, gate red|prove|ship-ready = 1, the rest light), so
 *     --class/--weight are refused for them; the command finds its claim through AI_SKILLS_HOST_CLAIM_OP and the run-engine
 *     CLI entry refuses a heavy command of a config.hostClaimRequired run without one (host_claim_required).
 *     A standalone heavy suite: `run --class heavy -- npm test`.
 *   node scripts/host-admit.mjs service-cleanup <owner> <key> [--apply]   (ASTF-179) remove the shared service labelled
 *     owner + run `svc-<key>` only when no ticket holds an R claim on `docker:<key>`; held: exit 75, users named, nothing removed.
 *
 * PR-2 replaces `--running N` (caller-supplied occupancy, default 0: frozen host-admit.mjs:14-16,34-42): occupancy is the
 * Σ weights of the live and unknown claims in ~/.ai-skills-state/host-resources/ (env AI_SKILLS_HOST_RESOURCES_DIR).
 */
import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isEntrypoint } from './harness.mjs';
import { claim, bindClaim, releaseClaim, cleanupSharedService, storeDir, groupAlive, peakSampler, boundedOpId, STORE_ENV } from './host-claims.mjs';
import { engineClaimSpec, CLAIM_OP_ENV } from './engine-host-claim.mjs';
import { launcherArgs, RELEASE_BYTE } from './launcher.mjs';
import { leaderStart } from './engine-quiesce.mjs';

const USAGE = 'Usage: host-admit.mjs run [--class heavy|light [--weight N]] [--op-id <id>] [--resource <path|name>:R|W]... [--container-owner <o> --container-run <r>] -- <command> [args...]';
/**
 * The exit status of a `run` whose claim was HELD (nothing was started): 75 (EX_TEMPFAIL), never 1, so a hold is not
 * confused with a command that itself exited 1 (the exit is mirrored). The supervisor (supervisor.mjs) reads this constant.
 */
export const ADMISSION_HELD_EXIT = 75;
const CHECK_REMOVED = 'the advisory host check was removed (ASTF-129: no host admission); start the command through host-admit.mjs run';

/** `run` arguments: { cls, weight, opId, resources, containerLabel, command: [file, ...args] } or null (cls/weight/opId may be null). */
export function parseRunArgs(argv) {
  const dash = argv.indexOf('--');
  if (dash < 0 || dash === argv.length - 1) return null;
  const flags = argv.slice(0, dash), command = argv.slice(dash + 1);
  const out = { cls: null, weight: null, opId: null, resources: [], owner: null, run: null, command };
  for (let i = 0; i < flags.length; i += 2) {
    const [k, v] = [flags[i], flags[i + 1]];
    if (v === undefined) return null;
    if (k === '--class' && out.cls === null && ['heavy', 'light'].includes(v)) out.cls = v;
    else if (k === '--weight' && out.weight === null && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v))) out.weight = Number(v);
    else if (k === '--op-id' && out.opId === null) out.opId = v;
    else if (k === '--resource') { const m = /^(.+):(R|W)$/.exec(v); if (!m) return null; out.resources.push({ resource: m[1], mode: m[2] }); }
    else if (k === '--container-owner' && out.owner === null) out.owner = v;
    else if (k === '--container-run' && out.run === null) out.run = v;
    else return null;
  }
  if ((out.owner === null) !== (out.run === null)) return null;
  return { cls: out.cls, weight: out.weight, opId: out.opId, resources: out.resources, containerLabel: out.owner ? { owner: out.owner, run: out.run } : null, command };
}

/**
 * deps: { platform, dir, env, log(line), spawn, stdio } are injectable so tests never touch the real store. Returns { line, code }.
 */
export async function run(argv, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const usage = (extra = {}) => ({ line: { admit: false, reason: 'usage', usage: USAGE, ...extra }, code: 2 });
  if (argv[0] === 'run') return runClaimed(argv.slice(1), deps, platform, usage);
  if (argv[0] === 'service-cleanup' && (argv.length === 3 || (argv.length === 4 && argv[3] === '--apply'))) { // ASTF-179
    const dir = deps.dir ?? storeDir(deps.env ?? process.env);
    const line = await cleanupSharedService({ dir, owner: argv[1], key: argv[2], dryRun: argv[3] === undefined, spawn: deps.docker });
    return { line, code: line.kept ? ADMISSION_HELD_EXIT : 0 };
  }
  return usage(argv.includes('--class') || argv.includes('--running') ? { note: CHECK_REMOVED } : {});
}

async function runClaimed(argv, deps, platform, usage) {
  const a = parseRunArgs(argv);
  if (!a) return usage();
  const log = deps.log ?? ((l) => process.stderr.write(JSON.stringify(l) + '\n'));
  // Engine commands: class, weight and run binding come from the command and the run, never from the caller.
  const spec = engineClaimSpec(a.command);
  if (spec && (a.cls !== null || a.weight !== null)) return usage({ note: 'an engine command derives its class and weight; drop --class/--weight' });
  if (spec?.error) return usage({ note: spec.error });
  if (!spec && a.cls === null) return usage({ note: '--class is required for a command that is not an engine command' });
  if (!spec && a.weight !== null && a.cls !== 'heavy') return usage({ note: '--weight is for --class heavy' });
  const cls = spec ? spec.cls : a.cls, weight = spec ? spec.weight : (a.weight ?? (cls === 'heavy' ? 1 : 0));
  const opId = a.opId ?? spec?.opId ?? boundedOpId(['op', basename(a.command[0]), randomUUID().slice(0, 8)]);
  // Claims bind to POSIX process groups; Windows has none. A refusal, never an allow without a claim.
  if (platform === 'win32') {
    const line = { admit: false, reason: 'platform_unsupported', class: cls, platform, note: 'host claims need POSIX process groups' };
    log(line); return { line, code: 2 };
  }
  const env = deps.env ?? process.env;
  const dir = deps.dir ?? storeDir(env);
  const c = await claim({ dir, opId, cls, weight, resources: a.resources, containerLabel: a.containerLabel, runState: spec?.runState ?? null, runId: spec?.runId ?? null, runCreatedAt: spec?.runCreatedAt ?? null });
  const head = { admit: c.admit, reason: c.reason, reasons: c.reasons, op_id: opId, class: cls, weight, occupancy: c.occupancy,
    conflicts: c.conflicts, unknown: c.unknown, blocked: c.blocked ? { raised: c.blocked.raised, op_ids: c.blocked.op_ids } : null, claimed: c.admit,
    run_state: spec?.runState ?? null };
  log(head);
  if (!c.admit) return { line: head, code: ADMISSION_HELD_EXIT };
  const childEnv = { ...env, [CLAIM_OP_ENV]: opId, [STORE_ENV]: dir };
  const child = (deps.spawn ?? spawn)(process.execPath, launcherArgs({ file: a.command[0], args: a.command.slice(1), shell: false }),
    { detached: true, stdio: deps.stdio ?? ['pipe', 'inherit', 'inherit'], env: childEnv });
  const exited = new Promise(r => { child.on('exit', (code, signal) => r({ code, signal })); child.on('error', () => r({ code: null, signal: null })); });
  child.stdin?.on('error', () => {});
  if (!child.pid) { await exited; await releaseClaim({ dir, opId }); const line = { op_id: opId, reason: 'spawn_failed' }; log(line); return { line, code: 127 }; }
  try { await bindClaim({ dir, opId, pgid: child.pid, leaderStart: leaderStart(child.pid) }); } catch (e) {
    child.stdin.end(); // no release byte: the launcher exits 125 and nothing runs
    await exited;
    const rel = await releaseClaim({ dir, opId });
    const line = { op_id: opId, reason: 'bind_failed', message: String(e.message), released: rel.released };
    log(line); return { line, code: 2 };
  }
  const peak = peakSampler();
  // PR-5b: the command runs in its OWN group (detached), so a signal to host-admit's group (the supervisor sweep's killGroup:
  // SIGTERM, then SIGKILL 3 s later) would not reach it: forward SIGTERM/SIGINT to the command's whole group. The claim
  // release and the exit-status mirror below are unchanged. A command that ignores SIGTERM outlives a later SIGKILL of
  // host-admit; its claim stays bound to its pgid, so the store keeps it charged until that group is gone.
  const forward = (sig) => { try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, sig); } catch { /* gone */ } };
  const handlers = ['SIGTERM', 'SIGINT'].map((sig) => [sig, () => forward(sig)]);
  for (const [sig, h] of handlers) process.on(sig, h);
  let st, rel;
  try {
    child.stdin.end(RELEASE_BYTE);
    st = await exited;
    // The release needs the whole group gone: give lingering descendants a bounded moment, then let the store decide.
    for (const end = Date.now() + 10000; groupAlive(child.pid) === true && Date.now() < end;) await new Promise(r => setTimeout(r, 50));
    rel = await releaseClaim({ dir, opId, peak: peak.stop() });
  } finally { for (const [sig, h] of handlers) process.removeListener(sig, h); }
  const line = { op_id: opId, exit_code: st.code, signal: st.signal, released: rel.released, release_reason: rel.reason,
    ...(rel.released ? {} : { release_deferred: true, note: 'the claim stays charged; a later claim reclaims it on proof (group and every run attempt gone)' }) };
  log(line);
  return { line, code: st.code ?? 1 };
}

if (isEntrypoint(import.meta.url, { wrapped: true })) { // ASTF-131: a wrapped engine command of a pinned run: its copy's host-admit
  const argv = process.argv.slice(2);
  const toStderr = argv[0] === 'run';
  // ASTF-185: a HELD run started nothing, so its stdout is free: the hold line (its `reason`) goes there too, for a caller that
  // keeps only stdout (the supervisor's durable launcher discards stderr) and must record why it was held.
  const held = (line, code) => code === ADMISSION_HELD_EXIT && line.claimed === false;
  run(argv).then(({ line, code }) => { if (!toStderr || held(line, code)) process.stdout.write(JSON.stringify(line) + '\n'); process.exitCode = code; },
    (e) => { (toStderr ? process.stderr : process.stdout).write(JSON.stringify({ admit: false, reason: 'error', message: String(e.message) }) + '\n'); process.exitCode = 2; });
}
