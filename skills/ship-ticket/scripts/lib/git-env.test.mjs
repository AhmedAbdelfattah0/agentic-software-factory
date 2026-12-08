// ASTF-192: an ambient GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE (any GIT_* that selects a repository) never reaches a git child
// of the Factory's scripts. (1) scrubbedGitEnv's contract; (2) a source scan: every non-test git spawn under scripts/ takes its
// `env` from scrubbedGitEnv, so the class stays closed; (3) behaviour: with GIT_DIR and GIT_COMMON_DIR naming a decoy
// repository, the reads and writes resolve to the repository the caller named and the decoy is never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { scrubbedGitEnv, strictGitEnv } from './git-env.mjs';
import { hardenedGitEnv } from '../engine-base-read.mjs';
import { changedFiles } from '../base-drift.mjs';
import { remoteUrl } from '../remote-identity.mjs';
import { tmpDir } from './test-tmp.test-helper.mjs';
import { fixture } from '../engine-test-fixture.mjs';
import { childEnv } from '../provider-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(HERE, '..');
const WIN = process.platform === 'win32';

// ------------------------------------------------------------------------------------------------ (1) the environment

test('scrubbedGitEnv drops every repository-selecting GIT_* (any case), keeps transport, identity, config and off-switches, and extra wins', () => {
  const from = { PATH: '/bin', HOME: '/h', SSH_AUTH_SOCK: '/s', GIT_DIR: '/d', git_common_dir: '/c', GIT_WORK_TREE: '/w', GIT_INDEX_FILE: '/i',
    GIT_OBJECT_DIRECTORY: '/o', GIT_ALTERNATE_OBJECT_DIRECTORIES: '/a', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: '/w',
    GIT_CONFIG_PARAMETERS: "'core.worktree'='/w'", GIT_CONFIG_GLOBAL: '/g', GIT_CEILING_DIRECTORIES: '/', GIT_REPLACE_REF_BASE: 'refs/x/', GIT_GRAFT_FILE: '/grafts',
    GIT_SSH_COMMAND: 'ssh -i k', GIT_ASKPASS: '/ask', SSH_ASKPASS: '/sask', GIT_SSL_CAINFO: '/ca', GIT_HTTP_USER_AGENT: 'ua', GIT_CURL_VERBOSE: '1',
    GIT_TRACE_CURL: '1', GIT_PROXY_COMMAND: '/px', GIT_ALLOW_PROTOCOL: 'https', GIT_PROTOCOL_FROM_USER: '0', GIT_CONFIG_SYSTEM: '/sys', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_COMMITTER_EMAIL: 'c@x', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };
  const env = scrubbedGitEnv({ GIT_INDEX_FILE: '/tmp-index' }, { from, platform: 'linux' });
  for (const k of ['GIT_DIR', 'git_common_dir', 'GIT_WORK_TREE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_CONFIG_PARAMETERS', 'GIT_CEILING_DIRECTORIES', 'GIT_REPLACE_REF_BASE', 'GIT_GRAFT_FILE']) {
    assert.equal(Object.hasOwn(env, k), false, `${k} is dropped`);
  }
  for (const k of ['PATH', 'HOME', 'SSH_AUTH_SOCK', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0', 'GIT_SSL_CAINFO', 'GIT_HTTP_USER_AGENT', 'GIT_CURL_VERBOSE', 'GIT_TRACE_CURL', 'GIT_PROXY_COMMAND', 'GIT_ALLOW_PROTOCOL',
    'GIT_PROTOCOL_FROM_USER', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_AUTHOR_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_TERMINAL_PROMPT', 'GIT_NO_REPLACE_OBJECTS']) {
    assert.equal(env[k], from[k], `${k} is kept`);
  }
  assert.equal(env.GIT_INDEX_FILE, '/tmp-index', "the caller's deliberate setting wins over the dropped ambient one");
  assert.equal(scrubbedGitEnv({}, { from: { GIT_GRAFT_FILE: devNull } }).GIT_GRAFT_FILE, devNull, 'grafts switched off (underHardenedGit) travel to nested children');
  assert.equal(Object.getPrototypeOf(env), Object.prototype, 'a plain object: callers spread it');
});

test('strictGitEnv and hardenedGitEnv drop every GIT_* (transport and config too), as the hardened reads did before ASTF-192', () => {
  const from = { PATH: '/bin', SSH_ASKPASS: '/sask', git_dir: '/d', GIT_COMMON_DIR: '/c', GIT_SSH_COMMAND: 'ssh', GIT_CONFIG_GLOBAL: '/g', GIT_CONFIG_SYSTEM: '/s',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url./mirror.insteadOf', GIT_CONFIG_VALUE_0: 'https://x/', GIT_SSL_NO_VERIFY: '1' };
  assert.deepEqual(strictGitEnv({ GIT_TERMINAL_PROMPT: '0' }, { from }), { PATH: '/bin', SSH_ASKPASS: '/sask', GIT_TERMINAL_PROMPT: '0' });
  assert.deepEqual({ ...hardenedGitEnv(from) }, { PATH: '/bin', SSH_ASKPASS: '/sask', GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: devNull });
});

test('childEnv (builder and reviewer processes) carries no repository-selecting GIT_*', () => {
  const base = { PATH: '/bin', HOME: '/h', GIT_DIR: '/d', GIT_COMMON_DIR: '/c', GIT_WORK_TREE: '/w', git_index_file: '/i', GIT_SSH_COMMAND: 'ssh' };
  for (const provider of ['claude', 'codex']) {
    const env = childEnv(provider, 'subscription', base);
    for (const k of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'git_index_file']) assert.equal(Object.hasOwn(env, k), false, `${provider}: ${k}`);
    assert.equal(env.GIT_SSH_COMMAND, 'ssh', `${provider}: transport kept`);
  }
});

// ------------------------------------------------------------------------------------------------ (2) the source scan

// The vendored parser (test-only), imported only after its pins verify (AGENTS.md "Vendoring a third-party package").
const VENDOR = join(SCRIPTS, '..', 'vendor', 'acorn');
const UPSTREAM = JSON.parse(readFileSync(join(VENDOR, 'UPSTREAM.json'), 'utf8'));
const PINS = ['LICENSE', 'acorn.mjs'];
const pinsOk = Object.keys(UPSTREAM.files ?? {}).sort().join() === PINS.join()
  && PINS.every((f) => createHash('sha256').update(readFileSync(join(VENDOR, f))).digest('hex') === UPSTREAM.files[f].sha256);
const acorn = pinsOk ? await import(pathToFileURL(join(VENDOR, 'acorn.mjs')).href) : null;

/** Modules under scripts/ whose git spawns are out of the scan, each with its reason. */
const EXEMPT = {
  'lib/git-exec.mjs': 'the hermetic runner: composeEnv builds every child env from scrubAmbient itself',
  'lib/git-capability.mjs': 'probes `git --version` of a resolved binary with every GIT_* removed (case-insensitively), before any repository is named',
  'engine-base.mjs': 'the pinned S-12 port (engine-base.test.mjs checks its bytes): authGit spawns git with its caller\'s env (process.env when none is given). Every authGit call elsewhere must pass scrubbedGitEnv (WRAPPERS), and its own verifyBase runs only inside underHardenedGit (UNDER_HARDENED)',
};
const CHILD = new Set(['spawnSync', 'execFileSync', 'spawn', 'execFile']);
const HELPERS = new Set(['scrubbedGitEnv', 'strictGitEnv', 'hardenedGitEnv']);
/** Functions that spawn git with an `env` taken from their caller: their call sites are checked like spawns. [options arg index] */
const WRAPPERS = new Map([['authGit', 2]]);
/**
 * Standalone modules that import node built-ins only (their own tests pin that, and copy them alone): they cannot import
 * lib/git-env.mjs, so the one form accepted there instead is the exact case-insensitive filter of every GIT_* variable.
 */
const STANDALONE = { 'security-plan.mjs': 'security-plan.test.mjs: node: imports only, and its CLI runs as a lone copy' };
const STANDALONE_FILTER = 'Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))';
/** Exempt functions whose git children read process.env: every call must sit, lexically, in a callback of underHardenedGit. */
const UNDER_HARDENED = new Set(['verifyBase']);

function sources(dir = SCRIPTS) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === 'node_modules' ? [] : sources(p);
    return /\.mjs$/.test(d.name) && !/\.test(-helper)?\.mjs$|\.test-helper\.mjs$/.test(d.name) ? [relative(SCRIPTS, p).split(sep).join('/')] : [];
  });
}

/** Every node of `ast` with a parent link. */
function index(ast) {
  const all = [];
  const visit = (n, parent) => {
    if (!n || typeof n.type !== 'string') return;
    Object.defineProperty(n, 'parent', { value: parent, enumerable: false });
    all.push(n);
    for (const [k, v] of Object.entries(n)) {
      if (k === 'parent') continue;
      if (Array.isArray(v)) v.forEach((c) => visit(c, n)); else if (v && typeof v === 'object') visit(v, n);
    }
  };
  visit(ast, null);
  return all;
}
const isFn = (n) => ['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(n?.type);
const keyName = (p) => (p.key?.type === 'Identifier' ? p.key.name : p.key?.type === 'Literal' ? String(p.key.value) : null);
const isGitCommand = (a) => (a?.type === 'Literal' && a.value === 'git') || (a?.type === 'Identifier' && /git/i.test(a.name))
  || (a?.type === 'TemplateLiteral' && a.expressions.length === 0 && a.quasis[0].value.cooked === 'git');

/** Scan one module's source: every git child-process call and every WRAPPERS call, each with its problem or null. */
function scanSource(file, src) {
  const all = index(acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowHashBang: true }));
  const line = (n) => `${file}:${n.loc.start.line}`;
  const callsOf = (name) => all.filter((n) => n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === name);
  const ownerName = (fn) => (fn.type === 'FunctionDeclaration' ? fn.id?.name : fn.parent?.type === 'VariableDeclarator' && fn.parent.id.type === 'Identifier' ? fn.parent.id.name : null);

  /** Does the env value `e` derive from a helper: a helper call, or a local function, constant, object or parameter that does? */
  const scrubbed = (e, seen = new Set()) => {
    if (!e || seen.has(e)) return false; // a cycle proves nothing
    seen = new Set(seen).add(e); // the path so far: a node reached twice by different branches is judged on each
    if (Object.hasOwn(STANDALONE, file) && src.slice(e.start, e.end) === STANDALONE_FILTER) return true;
    if (e.type === 'CallExpression' && e.callee.type === 'Identifier') {
      if (HELPERS.has(e.callee.name)) return true;
      const b = binding(e.callee);
      const f = b?.kind === 'fn' ? b.fn : b?.kind === 'var' && isFn(b.init) ? b.init : null;
      return !!f && returns(f).length > 0 && returns(f).every((r) => scrubbed(r, seen));
    }
    if (e.type === 'ObjectExpression') {
      const spreads = e.properties.filter((p) => p.type === 'SpreadElement');
      return e.properties[0]?.type === 'SpreadElement' && spreads.every((s) => scrubbed(s.argument, seen));
    }
    if (e.type === 'ConditionalExpression') return scrubbed(e.consequent, seen) && scrubbed(e.alternate, seen);
    if (e.type === 'Identifier') {
      const b = binding(e);
      return b?.kind === 'var' ? scrubbed(b.init, seen) : b?.kind === 'param' ? paramOk(b.fn, b.index, b.key, b.dflt, seen) : false;
    }
    return false;
  };
  const returns = (f) => (f.body.type !== 'BlockStatement' ? [f.body]
    : all.filter((n) => n.type === 'ReturnStatement' && enclosingFn(n) === f).map((n) => n.argument));
  const enclosingFn = (n) => { let p = n.parent; while (p && !isFn(p)) p = p.parent; return p; };
  /** What `name` is declared as directly in `scope` (a function's parameters, a block's or the module's statements), or null. */
  const declared = (scope, name) => {
    if (isFn(scope)) {
      for (const [index, p] of scope.params.entries()) {
        if (p.type === 'Identifier' && p.name === name) return { kind: 'param', fn: scope, index, key: null, dflt: null };
        if (p.type === 'AssignmentPattern' && p.left.type === 'Identifier' && p.left.name === name) return { kind: 'param', fn: scope, index, key: null, dflt: p.right };
        const obj = p.type === 'AssignmentPattern' ? p.left : p;
        if (obj.type === 'ObjectPattern') for (const q of obj.properties) {
          const v = q.type === 'Property' ? q.value : null;
          if (v?.type === 'AssignmentPattern' && v.left.type === 'Identifier' && v.left.name === name) return { kind: 'param', fn: scope, index, key: keyName(q), dflt: v.right };
          if (v?.type === 'Identifier' && v.name === name) return { kind: 'param', fn: scope, index, key: keyName(q), dflt: null };
        }
      }
      return null;
    }
    const body = ['Program', 'BlockStatement', 'StaticBlock'].includes(scope.type) ? scope.body
      : ['ForStatement', 'ForOfStatement', 'ForInStatement'].includes(scope.type) ? [scope.init ?? scope.left] : [];
    for (const raw of body) {
      const st = raw?.type === 'ExportNamedDeclaration' ? raw.declaration : raw;
      if (st?.type === 'FunctionDeclaration' && st.id?.name === name) return { kind: 'fn', fn: st };
      if (st?.type === 'VariableDeclaration') for (const d of st.declarations) {
        if (d.id.type === 'Identifier' && d.id.name === name) return { kind: 'var', init: d.init };
        if (d.id.type !== 'Identifier' && JSON.stringify(d.id).includes(`"name":"${name}"`)) return { kind: 'opaque' }; // destructured
      }
    }
    return null;
  };
  /** The nearest declaration of the identifier `id`, walking out from where it is used. */
  const binding = (id) => {
    for (let s = id.parent; s; s = s.parent) { const b = declared(s, id.name); if (b) return b; }
    return null;
  };
  /** A parameter is scrubbed when its default is (or it has none) and every local caller passes a scrubbed value or none. */
  const paramOk = (fn, i, key, dflt, seen = new Set()) => {
    const id = `param:${fn.start}:${i}:${key}`;
    if (seen.has(id)) return true; // a recursive call passes the parameter on: its other callers decide
    seen = new Set(seen).add(id);
    if (dflt && !scrubbed(dflt, seen)) return false;
    const name = ownerName(fn);
    if (!name) return false; // an anonymous callback: its callers cannot be found
    if (WRAPPERS.has(name)) return true; // checked at every call site, in every module
    const calls = callsOf(name);
    if (calls.length === 0) return dflt !== null; // no local caller (an export): only its default speaks for it
    return calls.every((c) => {
      const a = c.arguments[i];
      if (a === undefined) return dflt !== null;
      if (key === null) return scrubbed(a, seen);
      return a.type === 'ObjectExpression' && optionEnv(a, key) !== false && (optionEnv(a, key) !== null || dflt !== null);
    });
  };
  /** The scrubbed verdict of the `key` property of options `o`: null when absent, false when not scrubbed or a later spread may override it. */
  const optionEnv = (o, key = 'env') => {
    const at = o.properties.findLastIndex((p) => p.type === 'Property' && keyName(p) === key);
    if (at < 0) return o.properties.some((p) => p.type === 'SpreadElement') ? false : null;
    if (o.properties.slice(at + 1).some((p) => p.type === 'SpreadElement')) return false;
    return scrubbed(o.properties[at].value) ? true : false;
  };

  const sites = [];
  for (const n of all) {
    if (n.type !== 'CallExpression') continue;
    const callee = n.callee.type === 'Identifier' ? n.callee.name : n.callee.type === 'MemberExpression' && !n.callee.computed ? n.callee.property.name : null;
    if (CHILD.has(callee) && isGitCommand(n.arguments[0])) {
      const o = n.arguments[1]?.type === 'ObjectExpression' && n.arguments.length === 2 ? n.arguments[1] : n.arguments[2];
      const v = o?.type === 'ObjectExpression' ? optionEnv(o) : false;
      sites.push({ at: line(n), problem: v === true ? null : v === null ? 'no env: the child inherits every ambient GIT_*' : 'env not from scrubbedGitEnv' });
    } else if (WRAPPERS.has(callee) && n.callee.type === 'Identifier') {
      const o = n.arguments[WRAPPERS.get(callee)];
      const v = o === undefined ? null : o.type === 'ObjectExpression' ? optionEnv(o) : false;
      sites.push({ at: line(n), problem: v === true ? null : v === null ? `${callee} without env: its git child takes process.env` : `${callee} env not from scrubbedGitEnv` });
    } else if (UNDER_HARDENED.has(callee) && n.callee.type === 'Identifier') {
      let p = n.parent;
      while (p && !(isFn(p) && p.parent?.type === 'CallExpression' && p.parent.callee.type === 'Identifier' && p.parent.callee.name === 'underHardenedGit')) p = p.parent;
      sites.push({ at: line(n), problem: p ? null : `${callee} outside underHardenedGit: its git children take process.env` });
    }
  }
  return sites;
}

test('source scan: every non-test git spawn under scripts/ (and every authGit call) takes its env from scrubbedGitEnv', { skip: !acorn && 'acorn pins do not verify' }, () => {
  assert.ok(acorn, 'the vendored acorn is the pinned one');
  const files = sources();
  for (const f of Object.keys(EXEMPT)) assert.ok(files.includes(f), `exempt module ${f} exists`);
  const sites = files.filter((f) => !Object.hasOwn(EXEMPT, f)).flatMap((f) => scanSource(f, readFileSync(join(SCRIPTS, f), 'utf8')));
  assert.ok(sites.length >= 60, `the scan found the git spawns (${sites.length})`);
  const bad = sites.filter((s) => s.problem).map((s) => `${s.at} ${s.problem}`);
  assert.deepEqual(bad, [], `git children that inherit an ambient GIT_*:\n${bad.join('\n')}`);
});

test('source scan: planted forms are classified (the scan can fail)', { skip: !acorn && 'acorn pins do not verify' }, () => {
  const verdict = (src) => scanSource('planted.mjs', src).map((s) => s.problem);
  const head = "import { spawnSync, execFileSync } from 'node:child_process';\nimport { scrubbedGitEnv } from './lib/git-env.mjs';\n";
  assert.deepEqual(verdict(`${head}spawnSync('git', ['status'], { cwd: '.' });`), ['no env: the child inherits every ambient GIT_*']);
  assert.deepEqual(verdict(`${head}execFileSync('git', ['status'], { env: process.env });`), ['env not from scrubbedGitEnv']);
  assert.deepEqual(verdict(`${head}spawnSync('git', ['status'], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });`), ['env not from scrubbedGitEnv']);
  assert.deepEqual(verdict(`${head}spawnSync('git', ['status'], { env: scrubbedGitEnv(), ...opts });`), ['env not from scrubbedGitEnv'], 'a later spread may override env');
  assert.deepEqual(verdict(`${head}const g = (a, env) => spawnSync('git', a, { env });\ng(['x'], process.env);`), ['env not from scrubbedGitEnv'], 'a parameter is as good as its callers');
  assert.deepEqual(verdict(`${head}const gitBin = 'git';\nspawnSync(gitBin, ['x'], { cwd: '.' });`), ['no env: the child inherits every ambient GIT_*'], 'a git binary named by a variable');
  assert.deepEqual(verdict(`${head}authGit('.', ['x'], { env: process.env });`), ['authGit env not from scrubbedGitEnv']);
  const filtered = `${head}const gitEnv = () => ${STANDALONE_FILTER};\nspawnSync('git', ['x'], { env: gitEnv() });`;
  assert.deepEqual(scanSource('security-plan.mjs', filtered).map((s) => s.problem), [null], 'the standalone filter, in a standalone module');
  assert.deepEqual(verdict(filtered), ['env not from scrubbedGitEnv'], 'the same filter anywhere else');
  assert.deepEqual(verdict(`${head}authGit('.', ['x']);`), ['authGit without env: its git child takes process.env']);
  assert.deepEqual(verdict(`${head}authGit('.', ['x'], { env: scrubbedGitEnv() });`), [null]);
  assert.deepEqual(verdict(`${head}verifyBase('.', {});\nunderHardenedGit(() => { const v = verifyBase('.', {}); });`), ['verifyBase outside underHardenedGit: its git children take process.env', null]);
  assert.deepEqual(verdict(`${head}spawnSync('git', ['status'], { env: scrubbedGitEnv({ GIT_INDEX_FILE: 'i' }) });`), [null]);
  assert.deepEqual(verdict(`${head}const E = () => ({ ...scrubbedGitEnv(), X: '1' });\nconst env = E();\nspawnSync('git', ['x'], { env: { ...env, GIT_EDITOR: ':' } });`), [null]);
  assert.deepEqual(verdict(`${head}const g = (a, env = scrubbedGitEnv()) => spawnSync('git', a, { env });\ng(['x']);\ng(['y'], { ...scrubbedGitEnv(), Y: '1' });`), [null]);
});

// ------------------------------------------------------------------------------------------------ (3) behaviour

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', env: scrubbedGitEnv() });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
function repo(t, name, file) {
  const dir = join(tmpDir(`astf192-${name}-`, t), name);
  spawnSync('git', ['init', '-q', '-b', 'main', dir], { env: scrubbedGitEnv() });
  writeFileSync(join(dir, 'a.txt'), `${name} one\n`); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'one');
  writeFileSync(join(dir, file), `${name} two\n`); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'two');
  git(dir, 'remote', 'add', 'origin', `https://example.invalid/${name}.git`);
  return dir;
}
/** The decoy: GIT_DIR and GIT_COMMON_DIR (and GIT_WORK_TREE) naming another repository, as an ambient environment would. */
const decoyEnv = (decoy) => ({ GIT_DIR: join(decoy, '.git'), GIT_COMMON_DIR: join(decoy, '.git'), GIT_WORK_TREE: decoy });
function withAmbient(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
const snapshot = (decoy) => ({ head: git(decoy, 'rev-parse', 'HEAD'), refs: git(decoy, 'for-each-ref'), ai: existsSync(join(decoy, '.git', 'ai-skills')) });

/** Two repositories (own, decoy) and the decoy environment; `fn(own, decoy, amb, child)`; the decoy is unchanged afterwards. */
function underDecoy(t, fn) {
  const own = repo(t, 'own', 'own.txt'), decoy = repo(t, 'decoy', 'decoy.txt');
  const before = snapshot(decoy), amb = decoyEnv(decoy);
  const child = (script, args) => spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { encoding: 'utf8', env: { ...process.env, ...amb } });
  fn(own, decoy, amb, child);
  assert.deepEqual(snapshot(decoy), before, 'the decoy repository is untouched: same HEAD, same refs, no ai-skills state');
}
const POSIX_ONLY = { skip: WIN && 'POSIX paths in the decoy env' };

test('behaviour: base-drift diffs the named repository under an ambient GIT_DIR/GIT_COMMON_DIR', POSIX_ONLY, (t) => underDecoy(t, (own, _d, amb) => {
  withAmbient(amb, () => assert.deepEqual(changedFiles(own, 'HEAD~1', 'HEAD'), ['own.txt']));
}));

test('behaviour: remote-identity reads the named repository\'s remote under an ambient GIT_DIR/GIT_COMMON_DIR', POSIX_ONLY, (t) => underDecoy(t, (own, _d, amb) => {
  withAmbient(amb, () => assert.equal(remoteUrl(own, 'origin').url, 'https://example.invalid/own.git'));
}));

test('behaviour: candidate-id identifies the named repository under an ambient GIT_DIR/GIT_COMMON_DIR', POSIX_ONLY, (t) => underDecoy(t, (own, _d, _a, child) => {
  const clean = spawnSync(process.execPath, [join(SCRIPTS, 'candidate-id.mjs'), '--repo', own, '--base', 'HEAD~1'], { encoding: 'utf8', env: scrubbedGitEnv() });
  assert.equal(clean.status, 0, clean.stderr);
  const amid = child('candidate-id.mjs', ['--repo', own, '--base', 'HEAD~1']);
  assert.equal(amid.status, 0, amid.stderr);
  assert.equal(amid.stdout, clean.stdout);
}));

test('behaviour: run-log writes to and reads from the named repository under an ambient GIT_DIR/GIT_COMMON_DIR', POSIX_ONLY, (t) => underDecoy(t, (own, _d, _a, child) => {
  const started = child('run-log.mjs', ['start', '--repo', own, '--ticket', 'T-1', '--run-id', 'r1', '--kind', 'workflow', '--name', 'ship-ticket', '--event-id', 'e1']);
  assert.equal(started.status, 0, started.stdout + started.stderr);
  assert.ok(existsSync(join(own, '.git', 'ai-skills', 'ship-ticket', 'T-1.jsonl')), 'the run log lands in the named repository');
  const checked = child('run-log.mjs', ['check', '--repo', own]);
  assert.equal(JSON.parse(checked.stdout).resolved_dir, join(git(own, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'ai-skills', 'ship-ticket'));
}));

test('behaviour: the engine (init, drive) under an ambient GIT_DIR/GIT_COMMON_DIR runs the ticket\'s own repository', POSIX_ONLY, (t) => {
  // the builder runs git itself (the fake CLI's `git` behaviour, under childEnv): its config write must land in the ticket repository
  const own = fixture(t, { commit: true, behaviour: { a: { write: { 'src/a.txt': 'a1' }, git: [['config', 'astf192.probe', 'builder']] } } }), decoy = repo(t, 'decoy', 'decoy.txt');
  const before = snapshot(decoy);
  Object.assign(own.env, decoyEnv(decoy)); // every engine child of this fixture inherits the decoy
  const init = own.cli('init', { dag: own.dagFile });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const d = own.cli('drive');
  assert.equal(d.status, 0, d.stdout + d.stderr);
  const S = own.readState();
  assert.equal(S.nodes.a.state, 'done', 'the node ran against the ticket repository');
  assert.equal(readFileSync(join(own.repo, 'src', 'a.txt'), 'utf8'), 'a1');
  assert.equal(existsSync(join(decoy, 'src')), false, 'nothing was built in the decoy');
  assert.equal(git(own.repo, 'config', '--get', 'astf192.probe'), 'builder', 'the builder\'s own git call wrote the ticket repository');
  assert.equal(spawnSync('git', ['config', '--get', 'astf192.probe'], { cwd: decoy, env: scrubbedGitEnv() }).status, 1, 'and not the decoy');
  assert.deepEqual(snapshot(decoy), before, 'the decoy repository is untouched: same HEAD, same refs, no ai-skills state');
});
