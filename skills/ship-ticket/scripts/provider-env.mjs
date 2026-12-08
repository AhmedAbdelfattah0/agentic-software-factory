/**
 * Provider child environment and spawn specs for carrier.mjs and the run engine: the billing
 * variables stripped under subscription billing, the subscription login probe, and Windows
 * .cmd/.bat shim resolution. Moved out of carrier.mjs unchanged (re-exported there). Node built-ins only.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

/** ASTF-152: the variable by which the supervisor issues its engine commands (engine-supervised.mjs); never inherited by a model. */
export const SUPERVISOR_ENV = 'AI_SKILLS_SUPERVISOR';
const SAFE_ARG = /^[A-Za-z0-9_.,:=@%+\/\[\]-]{1,256}$/;
function fail(message) { throw new Error(message); }

/** Environment variables that route a provider CLI to metered API billing. */
export const BILLING_ENV = Object.freeze({
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'],
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_APPLICATION_CREDENTIALS'],
  antigravity: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_APPLICATION_CREDENTIALS'],
});

/** ASTF-200: what of the person's own Claude settings an isolated agent still needs to reach and authenticate to the provider. */
const NETWORK_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'CLAUDE_CODE_CERT_STORE', 'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE', 'CLAUDE_CODE_OAUTH_TOKEN'];
/** Under authorized API billing a helper may need any variable of theirs: all are passed but those choosing a model or switching a feature. */
const NOT_AUTH_ENV = /MODEL|^CLAUDE_CODE_(DISABLE|ENABLE)_/i;
const AUTH_SETTINGS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport'];
const homeOf = (env) => env.HOME ?? env.USERPROFILE ?? null;
const readOwn = (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
function userSettings(env) {
  const dir = env.CLAUDE_CONFIG_DIR ?? (homeOf(env) ? join(homeOf(env), '.claude') : null);
  try { return JSON.parse(readOwn(join(dir, 'settings.json'))) ?? {}; } catch { return {}; }
}

/**
 * ASTF-200: the one `--settings` of a claude agent. Claude loads the CLAUDE.md of every folder above the work tree (and the person's
 * own rules under their home), so those are excluded by name; under authorized API billing their authentication helpers are passed on.
 */
export function claudeSettingsArgs(billing, env = process.env, platform = process.platform, workdir = null) {
  const slashed = (p) => p.replaceAll('\\', '/').replace(/\/$/, '');
  const home = homeOf(env) && slashed(homeOf(env));
  const configs = [env.CLAUDE_CONFIG_DIR && slashed(env.CLAUDE_CONFIG_DIR), home && `${home}/.claude`].filter(Boolean);
  // above the repository the work tree belongs to: its own instructions, at its top level or below, are never excluded
  let top = workdir;
  while (top && top !== dirname(top) && !existsSync(join(top, '.git'))) top = dirname(top);
  if (top && top === dirname(top)) top = workdir;
  const above = [];
  for (let d = top && dirname(top); d && d !== dirname(d); d = dirname(d)) above.push(slashed(d));
  const excludes = [...new Set([...configs.flatMap((c) => [`${c}/CLAUDE.md`, `${c}/rules/**`]),
    ...[...(home ? [home] : []), ...above].flatMap((d) => [`${d}/CLAUDE.md`, `${d}/CLAUDE.local.md`, `${d}/.claude/CLAUDE.md`, `${d}/.claude/rules/**`])])];
  const settings = excludes.length ? { claudeMdExcludes: excludes } : {};
  if (billing === 'api') { const own = userSettings(env); for (const k of AUTH_SETTINGS) if (typeof own[k] === 'string') settings[k] = own[k]; }
  if (!Object.keys(settings).length) return [];
  const json = JSON.stringify(settings);
  if (platform !== 'win32') return ['--settings', json];
  // a Windows .cmd shim takes no JSON argument: the same settings as a private file
  const file = slashed(join(tmpdir(), `ship-ticket-agent-${createHash('sha256').update(json).digest('hex').slice(0, 16)}.json`));
  if (!SAFE_ARG.test(file)) { // a temp folder a shim cannot be given: the launch is not refused for it, unless it carries authentication
    if (AUTH_SETTINGS.some((k) => settings[k])) fail('claude: the temp folder path cannot be passed to a Windows shim; set TEMP to a path without spaces');
    process.emitWarning('personal CLAUDE.md files could not be excluded: set TEMP to a path without spaces');
    return [];
  }
  writeFileSync(file, json, { mode: 0o600 });
  return ['--settings', file];
}

/**
 * Child environment: provider billing variables removed (case-insensitively) unless API billing is authorized. A claude child
 * (ASTF-200) loads no auto memory, and gets the connection and authentication variables its user settings would have set
 * (under API billing the others too, but those choosing a model or switching a feature).
 */
export function childEnv(provider, billing, base = process.env) {
  const env = { ...base };
  delete env[SUPERVISOR_ENV]; // ASTF-152: no model (a reviewer, a worker) inherits the supervisor's authority over the run's engine commands
  if (provider === 'claude') {
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
    const own = userSettings(base).env ?? {};
    const wanted = (k) => NETWORK_ENV.includes(k.toUpperCase()) || (billing === 'api' && !NOT_AUTH_ENV.test(k));
    const named = process.platform === 'win32' ? (k) => k.toUpperCase() : (k) => k; // Windows names ignore case
    const taken = new Set([...Object.keys(env), SUPERVISOR_ENV].map(named)); // never over the process's own, never the supervisor's authority
    for (const [k, v] of Object.entries(own)) if (wanted(k) && typeof v === 'string' && !taken.has(named(k))) env[k] = v;
  }
  if (billing !== 'subscription') return env;
  const deny = new Set(BILLING_ENV[provider].map(k => k.toUpperCase()));
  for (const key of Object.keys(env)) if (deny.has(key.toUpperCase())) delete env[key];
  return env;
}

/**
 * Ask the provider CLI, in the stripped environment, how it is authenticated.
 * Returns true (subscription proven), false (refuse) or 'unverified'
 * (no verified status interface for this provider).
 */
export function verifySubscription(provider, env, run = spawnSync) {
  const opts = { env, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] };
  const exec = (cmd, args) => { const s = spawnSpec(cmd, args, process.platform, env); return run(s.file, s.args, { ...opts, shell: s.shell }); };
  if (provider === 'claude') {
    const r = exec('claude', ['auth', 'status', '--json']);
    try {
      const s = JSON.parse(r.stdout ?? '');
      return s.loggedIn === true && s.authMethod === 'claude.ai' && s.apiProvider === 'firstParty';
    } catch { return false; }
  }
  if (provider === 'codex') {
    const r = exec('codex', ['login', 'status']);
    return r.status === 0 && /Logged in using ChatGPT/.test(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
  }
  return 'unverified';
}

/** Resolve a bare command on Windows through PATH x PATHEXT so .cmd shims can be detected. */
export function resolveWindowsCommand(command, env = process.env, exists = existsSync) {
  if (/[\\/]/.test(command)) return command;
  const get = (name) => Object.entries(env).find(([k]) => k.toUpperCase() === name)?.[1];
  const exts = (get('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  for (const dir of (get('PATH') ?? '').split(';').filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      if (exists(candidate)) return candidate;
    }
  }
  return command;
}

/** Spawn spec that works for real executables and Windows .cmd/.bat shims without unsafe shell interpolation. */
export function spawnSpec(executable, args, platform = process.platform, env = process.env, exists = existsSync) {
  if (platform !== 'win32') return { file: executable, args, shell: false };
  const resolved = resolveWindowsCommand(executable, env, exists);
  if (/\.(cmd|bat)$/i.test(resolved)) {
    if (!args.every(a => SAFE_ARG.test(a))) fail('unsafe argument for a Windows batch shim');
    return { file: `"${resolved}"`, args, shell: true };
  }
  return { file: resolved, args, shell: false };
}
