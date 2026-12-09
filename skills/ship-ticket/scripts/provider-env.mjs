/**
 * Provider child environment and spawn specs for carrier.mjs and the run engine: the billing
 * variables stripped under subscription billing, the subscription login probe, and Windows
 * .cmd/.bat shim resolution. Moved out of carrier.mjs unchanged (re-exported there). Node built-ins only.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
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

/** ASTF-202: what of the person's config.toml an isolated codex agent keeps: how it signs in, and what they already trust. */
const CODEX_KEYS = ['cli_auth_credentials_store', 'forced_login_method', 'forced_chatgpt_workspace_id', 'chatgpt_base_url'];
export const CODEX_HOME_SUFFIX = '.ship-ticket';
/** In an agent home: whose it is. A folder without it is never written into or emptied. */
const CODEX_MARK = '.agent-home.json';
const KEEP_TRUST = /^["']?projects["']?\s*[.\]=]|^["']?hooks["']?\s*\.\s*["']?state["']?\s*[.\]=]/;
const KEEP_PROVIDERS = /^["']?model_providers["']?\s*[.\]=]/;

/** Line by line, allow-list only: any line opening with `[` ends the section before it, however its name is written. */
function codexConfig(text, billing) {
  const api = billing === 'api'; // authorized API billing may name its own provider
  const keys = api ? [...CODEX_KEYS, 'model_provider'] : CODEX_KEYS;
  const kept = (name) => KEEP_TRUST.test(name) || (api && KEEP_PROVIDERS.test(name));
  const top = ['project_doc_max_bytes = 1048576'], sections = []; // the repository's instructions whole, not Codex's first 32 KiB
  let inSection = false, keep = false;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\[?\s*(.*)$/.exec(line);
    if (header) { inSection = true; keep = kept(header[1]); }
    if (keep) sections.push(line);
    else if (!inSection) {
      const key = line.trim();
      if (kept(key) || keys.includes(/^["']?([a-z_]+)["']?\s*=/.exec(key)?.[1])) top.push(line);
    }
  }
  return [...top, ...sections];
}

/** The SKILL.md files under the person's own skills folder, by the path Codex finds them and by where a link leads. */
function skillFiles(dir, depth = 0) {
  let names = [];
  try { names = readdirSync(dir).sort(); } catch { return []; }
  return names.flatMap((name) => {
    const path = join(dir, name);
    try {
      if (name === 'SKILL.md') return [...new Set([path, realpathSync(path)])];
      return depth < 6 && !name.startsWith('.') && statSync(path).isDirectory() ? skillFiles(path, depth + 1) : [];
    } catch { return []; }
  });
}

/**
 * ASTF-202: the Codex home of a routed agent, beside the person's own (which is only read). It holds a config.toml of the few
 * keys above and a switch-off for each of their personal skills (those live under HOME, not under the Codex home), and a link
 * to their login file, so a refreshed token is written to the one file. No AGENTS.md, rules, MCP servers or plugins.
 * The linked login is the person's own session: Codex renews its token in that one file, as when they run it themselves.
 * A keyring login belongs to the home's path: that person signs in to this home once. Returns null when they have no Codex home.
 */
export function codexAgentHome(env = process.env, billing = 'subscription', platform = process.platform) {
  const given = env.CODEX_HOME || (homeOf(env) && join(homeOf(env), '.codex'));
  if (!given) return null;
  const marked = (dir) => { try { return JSON.parse(readFileSync(join(dir, CODEX_MARK), 'utf8')); } catch { return null; } };
  const own = marked(resolve(given))?.own ?? resolve(given); // a routed agent's own child starts from the person's home again
  if (!existsSync(own)) return null;
  const home = own + CODEX_HOME_SUFFIX + (billing === 'api' ? '-api' : ''); // the two billings never rewrite each other's config
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const before = marked(home);
  if (realpathSync(home) === realpathSync(own) || (before?.own !== own && ['config.toml', 'AGENTS.md', 'AGENTS.override.md', 'rules'].some((n) => existsSync(join(home, n)))))
    fail(`codex: ${home} is not an agent home of ${own}; move it away`);
  const place = (name, make) => { const tmp = join(home, `.${name}.${randomUUID()}`); make(tmp); renameSync(tmp, join(home, name)); }; // concurrent agents never see half a file
  const mark = (linkedIno) => place(CODEX_MARK, (tmp) => writeFileSync(tmp, JSON.stringify({ own, linkedIno }), { mode: 0o600 }));
  mark(before?.linkedIno ?? null);
  for (const name of ['AGENTS.md', 'AGENTS.override.md', 'rules']) rmSync(join(home, name), { recursive: true, force: true });
  const skills = homeOf(env) ? skillFiles(resolve(homeOf(env), '.agents', 'skills')) : [];
  const lines = [...codexConfig(readOwn(join(own, 'config.toml')) ?? '', billing), ...skills.flatMap((p) => ['[[skills.config]]', `path = ${JSON.stringify(p)}`, 'enabled = false'])];
  place('config.toml', (tmp) => writeFileSync(tmp, `${lines.join('\n')}\n`, { mode: 0o600 }));
  const login = join(own, 'auth.json'), linked = join(home, 'auth.json');
  let now = null;
  try { now = lstatSync(linked, { bigint: true }); } catch { /* none yet */ }
  const ours = !now || now.isSymbolicLink() || String(now.ino) === before?.linkedIno; // else: a sign-in made in this home itself
  if (!ours) return home;
  if (existsSync(login)) {
    mark(String(statSync(login, { bigint: true }).ino)); // before linking: an interrupted setup still knows the hard link is ours
    if (platform === 'win32') place('auth.json', (tmp) => linkSync(login, tmp)); // a symlink needs a privilege there
    else if (!now?.isSymbolicLink() || readlinkSync(linked) !== login) place('auth.json', (tmp) => symlinkSync(login, tmp));
  } else if (now) rmSync(linked, { force: true }); // signed out
  return home;
}

/**
 * Child environment: provider billing variables removed (case-insensitively) unless API billing is authorized. A claude child
 * (ASTF-200) loads no auto memory, and gets the connection and authentication variables its user settings would have set
 * (under API billing the others too, but those choosing a model or switching a feature). A codex child (ASTF-202) gets the
 * isolated Codex home above.
 */
export function childEnv(provider, billing, base = process.env) {
  // ASTF-192: a builder or reviewer runs git in its work tree; an inherited GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE or
  // GIT_INDEX_FILE would point that git at another repository (lib/git-env.mjs keeps transport, identity and config)
  const env = scrubbedGitEnv({}, { from: base });
  delete env[SUPERVISOR_ENV]; // ASTF-152: no model (a reviewer, a worker) inherits the supervisor's authority over the run's engine commands
  if (provider === 'claude') {
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
    const own = scrubbedGitEnv({}, { from: userSettings(base).env ?? {} }); // ASTF-192: settings choose no repository either
    const wanted = (k) => NETWORK_ENV.includes(k.toUpperCase()) || (billing === 'api' && !NOT_AUTH_ENV.test(k));
    const named = process.platform === 'win32' ? (k) => k.toUpperCase() : (k) => k; // Windows names ignore case
    const taken = new Set([...Object.keys(env), SUPERVISOR_ENV].map(named)); // never over the process's own, never the supervisor's authority
    for (const [k, v] of Object.entries(own)) if (wanted(k) && typeof v === 'string' && !taken.has(named(k))) env[k] = v;
  }
  if (provider === 'codex') {
    const home = codexAgentHome(base, billing);
    if (home) env.CODEX_HOME = home;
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
