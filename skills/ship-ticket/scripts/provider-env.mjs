/**
 * Provider child environment and spawn specs for carrier.mjs and the run engine: the billing
 * variables stripped under subscription billing, the subscription login probe, and Windows
 * .cmd/.bat shim resolution. Moved out of carrier.mjs unchanged (re-exported there). Node built-ins only.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { scrubbedGitEnv } from './lib/git-env.mjs';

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

/*
 * ASTF-204: a routed agent is the provider's own agent in the person's own environment (their configuration, MCP servers,
 * skills, CLIs and sign-in). The Factory overrides, with the CLIs' own switches, only what was shown to conflict with the
 * router's model, the role's permissions or a reviewer's independence.
 */
/** What a read-only claude agent, which loads no user settings, still needs of them to reach and authenticate to the provider. */
const NETWORK_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'CLAUDE_CODE_CERT_STORE', 'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE', 'CLAUDE_CODE_OAUTH_TOKEN'];
/** Under authorized API billing a helper may need any variable of theirs: all are passed but those choosing a model or switching a feature. */
const NOT_AUTH_ENV = /MODEL|^CLAUDE_CODE_(DISABLE|ENABLE)_/i;
const AUTH_SETTINGS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport'];
/** A builder never delivers: the Factory commits and pushes. A deny rule wins over any allow rule of the person's. */
const BUILDER_DENY = ['Bash(git commit:*)', 'Bash(git push:*)'];
const homeOf = (env) => env.HOME ?? env.USERPROFILE ?? null;
const readOwn = (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
function userSettings(env) {
  const dir = env.CLAUDE_CONFIG_DIR ?? (homeOf(env) ? join(homeOf(env), '.claude') : null);
  try { return JSON.parse(readOwn(join(dir, 'settings.json'))) ?? {}; } catch { return {}; }
}

/** Their settings' `env` wins over the process's: an alias variable there would serve another model than the router chose. */
const ALIAS_ENV = /^ANTHROPIC_DEFAULT_[A-Z]+_MODEL$/;

/**
 * The arguments of a claude agent's role. A builder keeps the person's settings (not a work tree's local ones, which the
 * subscription check does not see) with the deny rules above; no advisor, no fallback model and, for a routed model, none of
 * their model aliases, so the model that runs is the one the router recorded. A read-only agent loads no user settings (their
 * hooks and permission rules could act), no MCP server and only the read tools; under authorized API billing their
 * authentication helpers are passed on.
 */
export function claudeRoleArgs(readOnly, billing, env = process.env, platform = process.platform, model = null) {
  let settings = {};
  if (readOnly) {
    if (billing === 'api') { const own = userSettings(env); for (const k of AUTH_SETTINGS) if (typeof own[k] === 'string') settings[k] = own[k]; }
  } else {
    const aliases = model ? Object.keys(userSettings(env).env ?? {}).filter((k) => ALIAS_ENV.test(k)) : [];
    settings = { permissions: { deny: BUILDER_DENY }, fallbackModel: [], env: Object.fromEntries([['CLAUDE_CODE_DISABLE_ADVISOR_TOOL', '1'], ...aliases.map((k) => [k, ''])]) };
  }
  const args = ['--setting-sources', readOnly ? 'project' : 'user,project', ...(readOnly ? ['--strict-mcp-config'] : [])];
  if (Object.keys(settings).length) {
    const json = JSON.stringify(settings);
    // On Windows the settings always go in a private file: whether `claude` is a .cmd shim (which takes no JSON argument) is
    // decided where it is spawned, not here, and a quoted JSON argument is not portable there. The long form of the temp
    // folder is used (a runner's 8.3 name, RUNNER~1, is not a safe shim argument; spawnSpec refuses what remains unsafe).
    if (platform !== 'win32') args.push('--settings', json);
    else {
      let dir = tmpdir(); try { dir = realpathSync.native(dir); } catch { /* keep the given path */ }
      const file = join(dir, `ship-ticket-agent-${createHash('sha256').update(json).digest('hex').slice(0, 16)}.json`).replaceAll('\\', '/');
      writeFileSync(file, json, { mode: 0o600 });
      args.push('--settings', file);
    }
  }
  return readOnly ? [...args, '--tools', 'Read,Grep,Glob'] : args;
}

const hasRules = (dir) => { try { return readdirSync(dir).some((n) => n.endsWith('.rules')); } catch { return false; } };

/**
 * Codex takes `.rules` files all or none. An `allow` rule of the person's runs its command outside the sandbox, and a
 * repository's restrictions must never be dropped silently. What a rule file says is not read: `--ignore-rules` where only the
 * person has rules, a refusal where the repository has rules that would be dropped or would bring the person's with them. A
 * read-only agent loads no repository rules at all (it ignores the config that records their trust).
 */
function codexRuleArgs(readOnly, codexHome, workdir) {
  let repository = false;
  let d = null;
  try { d = workdir && realpathSync(workdir); } catch { /* no such folder: the launch itself refuses it */ }
  for (; d; d = dirname(d)) {
    repository ||= hasRules(join(d, '.codex', 'rules'));
    // the repository's top: a `.git` file (a linked worktree) or folder with a HEAD; Codex walks past any other
    const marker = join(d, '.git');
    if (existsSync(join(marker, 'HEAD')) || statSync(marker, { throwIfNoEntry: false })?.isFile() || d === dirname(d)) break;
  }
  // a relative CODEX_HOME is read from the agent's folder
  const person = codexHome ? hasRules(resolve(workdir ?? '.', codexHome, 'rules')) : false;
  if (repository && (readOnly || person))
    fail('codex: this repository has .codex rules that cannot apply to this agent' + (readOnly ? ' (read-only)' : ' without also applying your own rules') + '; use another route');
  return readOnly || person ? ['--ignore-rules'] : [];
}

/** Codex reads only the first 32 KiB of a repository's instructions unless told otherwise. */
const WHOLE_DOC = ['-c', 'project_doc_max_bytes=1048576'];

/**
 * The arguments of a codex agent's role, placed after `exec`. A read-only agent ignores the person's config.toml (MCP servers,
 * which run outside the sandbox), the account's connectors and plugins, and `.rules` files; it keeps only where their sign-in
 * is stored. A builder keeps their environment; Codex's own reviewer approves its MCP calls and no approval request to leave
 * the sandbox is granted.
 */
export function codexRoleArgs(readOnly, billing, env = process.env, workdir = null) {
  const dir = env.CODEX_HOME || (homeOf(env) && join(homeOf(env), '.codex'));
  const rules = codexRuleArgs(readOnly, dir, workdir);
  if (readOnly) {
    const top = (dir && readOwn(join(dir, 'config.toml')))?.split(/^\s*\[/m)[0] ?? '';
    const store = /^\s*cli_auth_credentials_store\s*=\s*["']([a-z]+)["']/m.exec(top)?.[1];
    return ['--ignore-user-config', ...rules, '--disable', 'apps', '--disable', 'plugins', ...WHOLE_DOC, ...(store ? ['-c', `cli_auth_credentials_store=${store}`] : [])];
  }
  // A sandboxed cleanup cannot reliably detect host PIDs. With a separate
  // native temp directory it needs no blanket write access to shared /tmp.
  const separateTemp = env.TMPDIR && env.TMPDIR.startsWith('/') && !['/', '/tmp', '/private/tmp'].includes(posix.resolve(env.TMPDIR));
  const granular = ['mcp_elicitations=true', 'sandbox_approval=false', 'rules=false', 'skill_approval=false', 'request_permissions=false'];
  return [...rules, ...WHOLE_DOC, ...[...(separateTemp ? ['sandbox_workspace_write.exclude_slash_tmp=true'] : []),
    ...granular.map((g) => `approval_policy.granular.${g}`), 'approvals_reviewer=auto_review',
    ...(billing === 'subscription' ? ['model_provider=openai'] : [])].flatMap((c) => ['-c', c])];
}

/**
 * Child environment: provider billing variables removed (case-insensitively) unless API billing is authorized. A claude child
 * has no advisor tool (it answers with a second model, ASTF-200) and no auto memory (one agent's conclusions would reach the
 * next), and gets the connection and authentication variables its user settings would have set (under API billing the others
 * too, but those choosing a model or switching a feature).
 */
export function childEnv(provider, billing, base = process.env) {
  // ASTF-192: a builder or reviewer runs git in its work tree; an inherited GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE or
  // GIT_INDEX_FILE would point that git at another repository (lib/git-env.mjs keeps transport, identity and config)
  const env = scrubbedGitEnv({}, { from: base });
  delete env[SUPERVISOR_ENV]; // ASTF-152: no model (a reviewer, a worker) inherits the supervisor's authority over the run's engine commands
  if (provider === 'claude') {
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
    env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '1';
    // a terminal's `claude` wrapper on PATH adds its own hooks, settings and MCP server; these are its own opt-outs (cmux)
    if (Object.keys(base).some((k) => k.startsWith('CMUX_'))) Object.assign(env, { CMUX_CLAUDE_HOOKS_DISABLED: '1', CMUX_COMPUTER_USE_MCP_DISABLED: '1' });
    const own = scrubbedGitEnv({}, { from: userSettings(base).env ?? {} }); // ASTF-192: settings choose no repository either
    const wanted = (k) => NETWORK_ENV.includes(k.toUpperCase()) || (billing === 'api' && !NOT_AUTH_ENV.test(k));
    const named = process.platform === 'win32' ? (k) => k.toUpperCase() : (k) => k; // Windows names ignore case
    const taken = new Set([...Object.keys(env), SUPERVISOR_ENV].map(named)); // never over the process's own, never the supervisor's authority
    for (const [k, v] of Object.entries(own)) if (wanted(k) && typeof v === 'string' && !taken.has(named(k))) env[k] = v;
  }
  if (provider === 'codex') {
    // a terminal's `codex` wrapper on PATH adds its own MCP server and bypasses hook trust; these are its own opt-outs (cmux)
    if (Object.keys(base).some((k) => k.startsWith('CMUX_'))) Object.assign(env, { CMUX_CODEX_HOOKS_DISABLED: '1', CMUX_COMPUTER_USE_MCP_DISABLED: '1' });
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
