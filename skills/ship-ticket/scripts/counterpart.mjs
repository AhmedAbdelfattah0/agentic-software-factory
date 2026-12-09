#!/usr/bin/env node
/**
 * ASTF-204: run a read-only counterpart the host launches itself (a delegate relay, or the CLI) with a routed reviewer's
 * limits. It stays in the person's own environment.
 *   node counterpart.mjs codex|claude -- <command> [args...]
 * claude: the relays are already read-only without MCP, so the environment (childEnv: no advisor, no API variables) is enough.
 * codex: its limits are `exec` arguments a relay cannot pass, so a `codex` first on PATH adds them. Node built-ins only.
 */
import { spawn } from 'node:child_process';
import { accessSync, chmodSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { childEnv, codexRoleArgs, resolveWindowsCommand } from './provider-env.mjs';

const SELF = fileURLToPath(import.meta.url);
const LAUNCH = '--launch-codex';
const FOLDER = 'ship-ticket-codex-';
const WIN = process.platform === 'win32';
const pathKey = (env) => Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';

/** codex on PATH, as the relay finds it (a quoted entry counts). */
function findCodex(env) {
  const entries = (env[pathKey(env)] ?? '').split(delimiter).map((d) => d.replace(/^"(.*)"$/, '$1')).filter(Boolean);
  if (WIN) { const found = resolveWindowsCommand('codex', { ...env, [pathKey(env)]: entries.join(delimiter) }); return found === 'codex' ? null : found; }
  return entries.map((d) => resolve(d, 'codex')).find((p) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } }) ?? null;
}

/**
 * The environment of a counterpart; `dispose` removes the launcher. `cli` pins the codex executable. `ready` is false only
 * when there is no codex at all; a launcher that cannot run is refused, never skipped.
 */
export function counterpartEnv(provider, base = process.env, { cli = null } = {}) {
  const env = childEnv(provider, 'subscription', base);
  if (WIN) env.NoDefaultCurrentDirectoryInExePath = '1'; // a relay's shell must not take a `codex` from the work tree
  if (provider !== 'codex') return { env, ready: true, dispose: () => {} };
  const real = cli ?? findCodex(env);
  if (!real) return { env, ready: false, dispose: () => {} };
  const dir = mkdtempSync(join(tmpdir(), FOLDER));
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  const file = join(dir, WIN ? 'codex.cmd' : 'codex');
  const sh = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
  writeFileSync(file, WIN ? `@"${process.execPath}" "${SELF}" ${LAUNCH} "${real}" %*\r\n` : `#!/bin/sh\nexec ${sh(process.execPath)} ${sh(SELF)} ${LAUNCH} ${sh(real)} "$@"\n`);
  chmodSync(file, 0o700);
  try { accessSync(file, constants.X_OK); } catch { dispose(); throw new Error(`the codex launcher cannot run from ${tmpdir()} (a noexec mount?): set TMPDIR`); }
  env[pathKey(env)] = `${dir}${delimiter}${env[pathKey(env)] ?? ''}`;
  return { env, ready: true, dispose };
}

/** A model run (`exec`, `exec resume`) gets the read-only role's arguments; `--version` and `login status` pass through. */
export function codexArgs(args, env) {
  const at = args.findIndex((a) => a === 'exec' || a === 'e');
  if (at === -1) return args;
  // the last one wins, as in Codex
  const target = args.flatMap((a, i) => (a === '-C' || a === '--cd' ? [args[i + 1]] : a.startsWith('--cd=') ? [a.slice(5)] : [])).at(-1);
  return [...args.slice(0, at + 1), ...codexRoleArgs(true, 'subscription', env, resolve(target ?? '.')), ...args.slice(at + 1)];
}

/** A .cmd shim's arguments are quoted here: their paths may hold spaces, never quotes or expansions. */
function launchSpec(file, args, env) {
  if (!WIN || !/\.(cmd|bat)$/i.test(file)) return { file, args, options: {} };
  const quoted = [file, ...args].map((a) => { if (/["%!\r\n]/.test(a)) throw new Error('unsafe argument for a Windows batch shim'); return `"${a}"`; });
  return { file: env.ComSpec ?? 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', `"${quoted.join(' ')}"`], options: { windowsVerbatimArguments: true } };
}

/** Run in the foreground: same stdio and process group, signals forwarded, the child's end is our end. */
function run(spec, env, done = () => {}) {
  const child = spawn(spec.file, spec.args, { env, stdio: 'inherit', ...spec.options });
  const forward = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((sig) => { const on = () => child.kill(sig); process.on(sig, on); return [sig, on]; });
  const end = (code, signal) => {
    for (const [sig, on] of forward) process.off(sig, on);
    done();
    if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1;
  };
  child.on('error', (err) => { process.stderr.write(`counterpart: ${err.message}\n`); end(127, null); });
  child.on('exit', end);
}

function main(argv) {
  if (argv[0] === LAUNCH) { // the launcher on PATH: add the arguments, then the real codex with the launcher taken off PATH
    const [, real, ...args] = argv;
    const key = pathKey(process.env);
    const env = { ...process.env, [key]: (process.env[key] ?? '').split(delimiter).filter((d) => !d.includes(FOLDER)).join(delimiter) };
    run(launchSpec(real, codexArgs(args, env), env), env); // the relay starts codex in the repository: a refusal exits here
    return;
  }
  const [provider, dash, command, ...args] = argv;
  if (!['codex', 'claude'].includes(provider) || dash !== '--' || !command) throw new Error('usage: counterpart.mjs codex|claude -- <command> [args...]');
  const { env, ready, dispose } = counterpartEnv(provider);
  if (!ready) throw new Error('codex is not on PATH');
  try { run(launchSpec(WIN ? resolveWindowsCommand(command, env) : command, args, env), env, dispose); } catch (err) { dispose(); throw err; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (err) { process.stderr.write(`counterpart: ${err.message}\n`); process.exitCode = 2; }
}
