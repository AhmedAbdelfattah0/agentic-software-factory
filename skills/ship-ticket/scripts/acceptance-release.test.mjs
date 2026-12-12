/**
 * ASTF-178: release and packaging preservation acceptance (BRD 23.1-23.7, 24.1, 20.5/20.6, 1.2/1.4/1.5).
 *
 * Every test installs the REAL library (a local clone of this repository's committed state, with the real scripts/cli.mjs)
 * into a temporary HOME and exercises the installed copy through the real CLI and the installed run-engine.mjs. HOME, the
 * XDG directories and the git configuration are overridden, no network is used (every remote is a local bare repository
 * or deliberately unreachable), and nothing is installed into, or read from, a real home. Temp roots are removed in teardown.
 *
 * Requirement IDs lead each title; each test asserts an observable result and has a negative or positive control.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixture, POSIX } from './engine-test-fixture.mjs';
import { sourceDigest } from './engine-runtime.mjs';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SCRIPTS, '..', '..', '..');
const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const NOISE = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.git']);
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const sha = (b) => createHash('sha256').update(b).digest('hex');

function cleanEnv(over) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^git_/i.test(k) && k !== 'NODE_TEST_CONTEXT') env[k] = v;
  return Object.assign(env, over);
}

const ROOTS = [];
after(() => { for (const r of ROOTS) rmSync(r, { recursive: true, force: true }); });
const tempRoot = (prefix) => { const r = realpathSync.native(mkdtempSync(join(tmpdir(), prefix))); ROOTS.push(r); return r; };

let templateLib = null;
/** One clone of this repository's committed state, made once; every test clones it again. */
function template() {
  if (templateLib) return templateLib;
  const root = tempRoot('ais-accept-tpl-');
  templateLib = join(root, 'lib');
  const r = spawnSync('git', ['clone', '-q', '--no-hardlinks', REPO, templateLib], { env: cleanEnv({}), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return templateLib;
}

/**
 * A library clone (the real cli.mjs and skills) with a local bare remote as its upstream, and an empty temporary HOME.
 * `cli(args, extraEnv)` runs the library's own CLI against that HOME.
 */
function world(t) {
  const root = tempRoot('ais-accept-');
  const lib = join(root, 'lib'), home = join(root, 'home'), remote = join(root, 'remote.git');
  const gitconfig = join(root, 'gitconfig');
  writeFileSync(gitconfig, '');
  mkdirSync(home, { recursive: true });
  const env = cleanEnv({ HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'),
    LOCALAPPDATA: join(root, 'localappdata'), APPDATA: join(root, 'appdata'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CEILING_DIRECTORIES: root });
  const git = (cwd, args) => { const r = spawnSync('git', [...GIT_ID, ...args], { cwd, env, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  git(root, ['clone', '-q', '--no-hardlinks', template(), lib]);
  git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
  git(lib, ['checkout', '-q', '-B', 'main']);
  git(lib, ['remote', 'set-url', 'origin', remote]);
  git(lib, ['push', '-q', '-u', 'origin', 'main']);
  const cli = (args, extra = {}, timeout = 180000) => {
    const started = Date.now();
    const r = spawnSync(process.execPath, [join(lib, 'scripts', 'cli.mjs'), ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout });
    return { status: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - started };
  };
  return { root, lib, home, remote, env, git, cli, skills: join(home, '.claude', 'skills'), manifestPath: join(home, '.claude', 'skills', '.ai-skills-manifest.json') };
}

const readManifestOf = (w, dir = w.skills) => JSON.parse(readFileSync(join(dir, '.ai-skills-manifest.json'), 'utf8'));

/** Every regular file (and link target) of a tree, relative path -> sha256, noise excluded exactly as the library excludes it. */
function treeOf(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (NOISE.has(e.name)) continue;
      const p = join(d, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) out[r] = `link:${readlinkSync(p)}`;
      else if (e.isDirectory()) { out[r + '/'] = 'dir'; walk(p, r); }
      else out[r] = sha(readFileSync(p));
    }
  };
  walk(dir, '');
  return out;
}

function libraryCommit(w) { return w.git(w.lib, ['rev-parse', 'HEAD']); }

/** `node <engine> <cmd> --repo --ticket T-1 --run-id run-1 ...` against fixture `fx`, through the INSTALLED engine. */
function engineCli(engine, fx, cmd, flags = {}) {
  const args = [engine, ...cmd.split(' '), '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1', ...Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v])];
  const r = spawnSync(process.execPath, args, { env: fx.env, encoding: 'utf8', timeout: 60000 });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { status: r.status, out, stdout: r.stdout, stderr: r.stderr };
}

/** The installed engine starts a run (init) and reports it (status): both exit 0, and init pins a runtime. */
function assertEngineStarts(engine, t, label) {
  assert.ok(existsSync(engine), `${label}: no installed engine at ${engine}`);
  const fx = fixture(t, { commit: true });
  const init = engineCli(engine, fx, 'init', { dag: fx.dagFile });
  assert.equal(init.status, 0, `${label}: init: ${init.stdout}${init.stderr}`);
  const st = engineCli(engine, fx, 'status');
  assert.equal(st.status, 0, `${label}: status: ${st.stdout}${st.stderr}`);
  assert.match(fx.readState().runtime?.digest ?? '', /^sha256:[0-9a-f]{64}$/, `${label}: init pinned a runtime`);
  return fx;
}

const installedEngine = (dir) => join(dir, 'ship-ticket', 'scripts', 'run-engine.mjs');
const SKILLS_FOR_ENGINE = ['ship-ticket', 'vapt'];

// ---------------------------------------------------------------------------------------------------------------- T1

test('ASTF-178 BRD 23.1/24.1: a copy install of the REAL library puts every skill file in place byte for byte, records a hash per skill, and keeps the mandatory control text', (t) => {
  const w = world(t);
  const i = w.cli(['install', '--copy']);
  assert.equal(i.status, 0, i.out);
  const manifest = readManifestOf(w);
  const available = readdirSync(join(w.lib, 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(w.lib, 'skills', e.name, 'SKILL.md'))).map((e) => e.name);
  assert.ok(available.length >= 8, `the real library has its skills (${available.length})`);
  assert.equal(manifest.all, true, 'a bare install tracks the whole library');
  assert.equal(manifest.mode, 'copy');
  for (const name of available) {
    const dst = join(w.skills, name);
    assert.equal(lstatSync(dst).isSymbolicLink(), false, `${name} is a real copy, not a link`);
    assert.deepEqual(treeOf(dst), treeOf(join(w.lib, 'skills', name)), `${name}: every installed file equals the repository file`);
    assert.match(manifest.skills[name]?.hash ?? '', /^[0-9a-f]{64}$/, `${name}: the manifest records a content hash`);
    assert.equal(manifest.skills[name].mode, 'copy');
  }
  // 23.1: nothing but the skills directory (and its manifest) was written under the HOME.
  assert.deepEqual(readdirSync(w.home), ['.claude'], 'only the skills directory was created in HOME');
  assert.deepEqual(readdirSync(join(w.home, '.claude')), ['skills']);

  // Mandatory control text survives in the installed copies.
  const read = (...p) => readFileSync(join(w.skills, ...p), 'utf8');
  const ship = read('ship-ticket', 'references', 'ship.md');
  const vocab = ship.slice(ship.indexOf('OUTCOME_VOCABULARY'));
  assert.ok(ship.includes('OUTCOME_VOCABULARY'));
  for (const word of ['PASS', 'FAIL', 'NOT_TRIGGERED', 'NOT_APPLICABLE', 'DEGRADED']) assert.match(vocab.slice(0, 700), new RegExp(`^${word}\\b`, 'm'), `outcome vocabulary lists ${word}`);
  const spine = read('ship-ticket', 'SKILL.md');
  for (const phase of ['UNDERSTAND', 'PLAN', 'BUILD', 'PROVE', 'REVIEW', 'SHIP']) assert.match(spine, new RegExp(`\\| \\*\\*${phase}\\*\\* \\|`), `the phase table names ${phase}`);
  const review = read('ship-ticket', 'references', 'review.md');
  assert.match(review, /mandatory second opinion/i, 'the second-opinion requirement is installed');
  assert.match(review, /Use the Model Router for the primary and any required second opinion/, 'independent review routing is installed');
  const cq = read('code-quality', 'SKILL.md');
  assert.match(cq, /STEP 0 → STEP 0B → the stack's rules → the/, 'code-quality keeps its step order');
  assert.match(cq, /Verification Pass/);
  const controls = JSON.parse(read('vapt', 'controls.json'));
  assert.equal(controls.catalog_version, 1);
  assert.ok(Array.isArray(controls.controls) && controls.controls.length > 10, 'the vapt catalog is installed and parses');
  assert.ok(read('vapt', 'SKILL.md').length > 1000);
});

test('ASTF-178 BRD 23.3/23.5: a one-byte edit of an installed file is detected by update, which leaves it alone without --force and (control) overwrites it only with --force', (t) => {
  const w = world(t);
  assert.equal(w.cli(['install', '--copy']).status, 0);
  const shipMd = join(w.skills, 'ship-ticket', 'references', 'ship.md');
  const pristine = readFileSync(shipMd);
  const pristineTree = treeOf(join(w.skills, 'ship-ticket'));
  const tampered = Buffer.from(pristine); tampered[10] ^= 0x01;
  writeFileSync(shipMd, tampered);
  // Positive control: the test's own comparison sees the one-byte difference.
  assert.notDeepEqual(treeOf(join(w.skills, 'ship-ticket')), pristineTree);
  const u = w.cli(['update', '--no-pull']);
  assert.match(u.out, /! ship-ticket\s+edited after install — left alone \(--force to overwrite\)/, u.out);
  assert.deepEqual(readFileSync(shipMd), tampered, 'the edited byte survives a plain update (no data loss)');
  // Negative control: --force is the explicit act that restores the repository bytes.
  const f = w.cli(['update', '--no-pull', '--force']);
  assert.equal(f.status, 0, f.out);
  assert.deepEqual(treeOf(join(w.skills, 'ship-ticket')), pristineTree, '--force restores the library bytes');
  // `validate` lints the library source; it takes no installed directory (there is no installed-copy audit other than update).
  assert.match(w.cli(['validate']).out, /all skills valid/, 'validate checks the repository, not the install');
});

// ---------------------------------------------------------------------------------------------------------------- T2

const sessionHooks = (w) => JSON.parse(readFileSync(join(w.home, '.claude', 'settings.json'), 'utf8')).hooks.SessionStart.flatMap((g) => g.hooks);
const updateLog = (w) => {
  const base = join(w.root, 'state', 'ai-skills');
  if (!existsSync(base)) return '';
  return readdirSync(base).map((d) => join(base, d, 'update.log')).filter(existsSync).map((p) => readFileSync(p, 'utf8')).join('\n');
};

function installWithHooks(w) {
  assert.equal(w.cli(['install', '--copy', ...SKILLS_FOR_ENGINE]).status, 0);
  const h = w.cli(['autoupdate', '--install', '--hook-only']); // settings.json in the temp HOME only; no scheduler is registered
  assert.equal(h.status, 0, h.out);
  const hooks = sessionHooks(w);
  const check = hooks.find((x) => x.args?.slice(1).join(' ') === 'update --auto');
  const notice = hooks.find((x) => x.args?.slice(1).join(' ') === 'autoupdate --notice');
  assert.ok(check && notice, JSON.stringify(hooks));
  return { check, notice };
}

const runHook = (w, hook, extra = {}) => {
  const started = Date.now();
  const r = spawnSync(hook.command, hook.args, { cwd: w.root, env: { ...w.env, AI_SKILLS_CHECK_TIMEOUT_MS: '5000', ...extra }, encoding: 'utf8', timeout: 90000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - started };
};

test('ASTF-178 BRD 23.7: with the update origin unreachable, the SessionStart hooks exit 0 within a bound and the installed engine still starts and reports a run', (t) => {
  const w = world(t);
  const hooks = installWithHooks(w);
  w.git(w.lib, ['remote', 'set-url', 'origin', 'http://127.0.0.1:9/no-such-origin.git']); // refused immediately; nothing is listening
  const before = treeOf(join(w.skills, 'ship-ticket'));
  const chk = runHook(w, hooks.check);
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
  assert.ok(chk.ms < 60000, `the failed check is bounded (${chk.ms} ms)`);
  assert.match(updateLog(w), /git fetch .* failed or timed out/, 'the failure path really ran, and was logged rather than raised');
  assert.equal(chk.stdout.trim(), '', 'an unreachable origin produces no notice');
  const ntc = runHook(w, hooks.notice);
  assert.equal(ntc.status, 0, ntc.stdout + ntc.stderr);
  assert.deepEqual(treeOf(join(w.skills, 'ship-ticket')), before, 'a failed check installs nothing');
  assertEngineStarts(installedEngine(w.skills), t, 'unreachable origin');
});

test('ASTF-178 BRD 23.2/23.3/23.7: (positive control) with a reachable origin one commit ahead the notice appears, nothing is installed, and the engine start still proceeds', (t) => {
  const w = world(t);
  const hooks = installWithHooks(w);
  // Somebody publishes a commit upstream; the installed library clone does not move.
  const other = join(w.root, 'other');
  w.git(w.root, ['clone', '-q', w.remote, other]);
  w.git(other, ['commit', '-q', '--allow-empty', '-m', 'newer']);
  w.git(other, ['push', '-q', 'origin', 'main']);
  const before = treeOf(join(w.skills, 'ship-ticket'));
  const chk = runHook(w, hooks.check);
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
  assert.match(chk.stdout, /1 new commit/, chk.stdout + chk.stderr);
  assert.deepEqual(treeOf(join(w.skills, 'ship-ticket')), before, 'the notice never installs');
  assert.equal(libraryCommit(w), w.git(w.lib, ['rev-parse', 'main']), 'the library clone did not move');
  assert.match(runHook(w, hooks.notice).stdout, /new commit/, 'the synchronous session notice carries it too');
  assertEngineStarts(installedEngine(w.skills), t, 'notice shown');
});

// ---------------------------------------------------------------------------------------------------------------- T3

/** Installs ship-ticket and vapt as a copy, then publishes a source change so the installed copy is STALE. */
function staleInstall(w) {
  assert.equal(w.cli(['install', '--copy', ...SKILLS_FOR_ENGINE]).status, 0);
  appendFileSync(join(w.lib, 'skills', 'ship-ticket', 'scripts', 'candidate-id.mjs'), '\n// a later release\n');
  w.git(w.lib, ['commit', '-q', '-am', 'release B']);
  return { installed: join(w.skills, 'ship-ticket'), source: join(w.lib, 'skills', 'ship-ticket') };
}

const DAMAGES = {
  'a manifest that is missing': (w) => rmSync(w.manifestPath),
  'an empty manifest': (w) => writeFileSync(w.manifestPath, ''),
  'a truncated manifest': (w) => writeFileSync(w.manifestPath, readFileSync(w.manifestPath, 'utf8').slice(0, 40)),
  'a manifest that is not an object': (w) => writeFileSync(w.manifestPath, '[]'),
  'a manifest naming no library (no origin, no source)': (w) => { const m = readManifestOf(w); delete m.origin; delete m.source; writeFileSync(w.manifestPath, JSON.stringify(m)); },
  'a manifest from a library checked out elsewhere': (w) => { const m = readManifestOf(w); m.origin = 'https://example.invalid/other/library'; m.source = '/elsewhere/lib'; writeFileSync(w.manifestPath, JSON.stringify(m)); },
};

for (const [what, damage] of Object.entries(DAMAGES)) {
  test(`ASTF-178 BRD 23.4/23.5: with ${what}, update and install never overwrite or delete an installed copy they cannot prove is theirs`, (t) => {
    const w = world(t);
    const { installed } = staleInstall(w);
    // The user's own edit sits in the installed copy: the bytes a wrong overwrite would destroy.
    writeFileSync(join(installed, 'USER-NOTES.md'), 'my local notes\n');
    damage(w);
    const before = treeOf(installed);
    const u = w.cli(['update', '--no-pull']);
    assert.deepEqual(treeOf(installed), before, `update kept every installed byte, including the user's file:\n${u.out}`);
    const i = w.cli(['install', '--copy', ...SKILLS_FOR_ENGINE]);
    assert.deepEqual(treeOf(installed), before, `install kept every installed byte:\n${i.out}`);
    assert.match(i.out, /ship-ticket\s+present but not installed by us, left alone/, i.out);
    assert.notEqual(i.status, 0, 'install reports the collision instead of success');
    assert.ok(existsSync(join(installed, 'USER-NOTES.md')));
  });
}

test('ASTF-178 BRD 23.4: (positive control) with an intact manifest the same stale copy IS refreshed, and a manifest that predates the origin field is still trusted by its source path', (t) => {
  const w = world(t);
  const { installed, source } = staleInstall(w);
  const m = readManifestOf(w);
  delete m.origin; // what a manifest written before the origin field looks like: the source path alone
  writeFileSync(w.manifestPath, JSON.stringify(m));
  const u = w.cli(['update', '--no-pull']);
  assert.equal(u.status, 0, u.out);
  assert.match(u.out, /↑ ship-ticket\s+updated/, u.out);
  assert.deepEqual(treeOf(installed), treeOf(source), 'the stale copy now equals the source');
  assert.ok(readManifestOf(w).origin, 'the refreshed manifest records the origin from now on');
});

test('ASTF-178 BRD 23.4/23.5: with a damaged manifest, --adopt is the explicit act that takes the copy over (the data is replaced only on request)', (t) => {
  const w = world(t);
  const { installed, source } = staleInstall(w);
  writeFileSync(w.manifestPath, '{ not json');
  assert.deepEqual(w.cli(['update', '--no-pull']).status, 0);
  assert.notDeepEqual(treeOf(installed), treeOf(source), 'a plain update left the unprovable copy alone');
  const a = w.cli(['update', '--no-pull', '--adopt']);
  assert.equal(a.status, 0, a.out);
  assert.deepEqual(treeOf(installed), treeOf(source), 'adopted and refreshed on request');
});

// ---------------------------------------------------------------------------------------------------------------- T4

const unreadable = IS_ROOT || !POSIX ? 'needs a non-root POSIX user (chmod 000 must deny the read)' : false;

test('ASTF-178 BRD 23.5: an update whose copy fails part-way leaves the installed version byte-identical, recorded, free of staging litter and runnable; once the source reads, the same update succeeds', { skip: unreadable }, (t) => {
  const w = world(t);
  const { installed, source } = staleInstall(w);
  const before = treeOf(installed);
  const manifestBefore = readFileSync(w.manifestPath, 'utf8');
  const victim = join(source, 'scripts', 'run-engine.mjs'); // copied part-way through the tree
  chmodSync(victim, 0o000);
  t.after(() => { try { chmodSync(victim, 0o644); } catch { /* removed with the temp root */ } });
  const u = w.cli(['update', '--no-pull']);
  assert.notEqual(u.status, 0, u.out);
  assert.match(u.out, /ship-ticket/, u.out);
  assert.deepEqual(treeOf(installed), before, 'the previously installed version is byte-identical');
  assert.equal(readFileSync(w.manifestPath, 'utf8'), manifestBefore, 'the record still describes what is installed');
  const litter = existsSync(join(w.skills, '.ai-skills-tmp')) ? readdirSync(join(w.skills, '.ai-skills-tmp')) : [];
  assert.deepEqual(litter, [], 'no staged copy is left behind');
  assertEngineStarts(installedEngine(w.skills), t, 'after a failed update');
  // Control: the same update with a readable source installs the new version.
  chmodSync(victim, 0o644);
  const ok = w.cli(['update', '--no-pull']);
  assert.equal(ok.status, 0, ok.out);
  assert.deepEqual(treeOf(installed), treeOf(source));
});

test('ASTF-178 BRD 23.5: a failing re-install into a --dest directory leaves the earlier install byte-identical and runnable', { skip: unreadable }, (t) => {
  const w = world(t);
  const dest = join(w.root, 'custom-skills');
  assert.equal(w.cli(['install', '--copy', '--dest', dest, ...SKILLS_FOR_ENGINE]).status, 0);
  const before = treeOf(join(dest, 'ship-ticket'));
  appendFileSync(join(w.lib, 'skills', 'ship-ticket', 'scripts', 'candidate-id.mjs'), '\n// a later release\n');
  const victim = join(w.lib, 'skills', 'ship-ticket', 'scripts', 'run-engine.mjs');
  chmodSync(victim, 0o000);
  t.after(() => { try { chmodSync(victim, 0o644); } catch { /* removed with the temp root */ } });
  const i = w.cli(['install', '--copy', '--dest', dest, ...SKILLS_FOR_ENGINE]);
  assert.match(i.out, /❌ ship-ticket: EACCES/, i.out); // the failure is reported (its exit status is the next test)
  assert.deepEqual(treeOf(join(dest, 'ship-ticket')), before, 'the --dest install is unchanged by the failed re-install');
  assertEngineStarts(installedEngine(dest), t, '--dest after a failed re-install');
  chmodSync(victim, 0o644);
  assert.equal(w.cli(['install', '--copy', '--dest', dest, ...SKILLS_FOR_ENGINE]).status, 0, 'control: with a readable source the re-install succeeds');
  assert.deepEqual(treeOf(join(dest, 'ship-ticket')), treeOf(join(w.lib, 'skills', 'ship-ticket')));
});

test('ASTF-178 BRD 23.5: install exits non-zero when a requested skill could not be installed (it used to print a green summary and exit 0)', { skip: unreadable }, (t) => {
  const w = world(t);
  const dest = join(w.root, 'custom-skills');
  const victim = join(w.lib, 'skills', 'ship-ticket', 'scripts', 'run-engine.mjs');
  chmodSync(victim, 0o000);
  t.after(() => { try { chmodSync(victim, 0o644); } catch { /* removed with the temp root */ } });
  const i = w.cli(['install', '--copy', '--dest', dest, ...SKILLS_FOR_ENGINE]);
  assert.match(i.out, /❌ ship-ticket: EACCES/, i.out);
  assert.notEqual(i.status, 0, `a failed skill must not read as a successful install:\n${i.out}`);
});

// ---------------------------------------------------------------------------------------------------------------- T5

const TARGET_DIRS = {
  claude: ['.claude', 'skills'],
  codex: ['.agents', 'skills'],
  agents: ['.agents', 'skills'],
  gemini: ['.gemini', 'skills'],
  antigravity: ['.gemini', 'config', 'skills'],
};

for (const [target, rel] of Object.entries(TARGET_DIRS)) {
  test(`ASTF-178 BRD 23.1: install --target ${target} puts the real ship-ticket in ${rel.join('/')} only, and its installed engine starts a run`, (t) => {
    const w = world(t);
    const i = w.cli(['install', '--copy', '--target', target, ...SKILLS_FOR_ENGINE]);
    assert.equal(i.status, 0, i.out);
    const dir = join(w.home, ...rel);
    assert.deepEqual(treeOf(join(dir, 'ship-ticket')), treeOf(join(w.lib, 'skills', 'ship-ticket')), 'byte-identical to the library');
    // Negative control: no other tool's directory was written.
    for (const [other, orel] of Object.entries(TARGET_DIRS)) {
      if (other !== target && join(w.home, ...orel) !== dir) assert.equal(existsSync(join(w.home, ...orel, 'ship-ticket')), false, `${other}'s directory is untouched`);
    }
    assertEngineStarts(installedEngine(dir), t, `--target ${target}`);
  });
}

test('ASTF-178 BRD 23.1: install --dest <path> installs there only, and its installed engine starts a run', (t) => {
  const w = world(t);
  const dest = join(w.root, 'elsewhere', 'skills');
  const i = w.cli(['install', '--copy', '--dest', dest, ...SKILLS_FOR_ENGINE]);
  assert.equal(i.status, 0, i.out);
  assert.deepEqual(treeOf(join(dest, 'ship-ticket')), treeOf(join(w.lib, 'skills', 'ship-ticket')));
  assert.equal(existsSync(join(w.home, '.claude')), false, 'the default directory was not written when --dest names another');
  assertEngineStarts(installedEngine(dest), t, '--dest');
});

// ---------------------------------------------------------------------------------------------------------------- T6

test('ASTF-178 BRD 23.6/20.5/20.6: a copy install records skill_commit "unknown" honestly, yet every usage row and the run state carry the content digest that identifies the exact Factory bytes', { skip: POSIX ? false : 'drive needs POSIX process groups' }, (t) => {
  const w = world(t);
  assert.equal(w.cli(['install', '--copy', ...SKILLS_FOR_ENGINE]).status, 0);
  const engine = installedEngine(w.skills);
  const fx = fixture(t, { commit: true });
  assert.equal(engineCli(engine, fx, 'init', { dag: fx.dagFile }).status, 0);
  const d = engineCli(engine, fx, 'drive');
  assert.equal(d.status, 0, d.stdout + d.stderr);
  const S = fx.readState();
  assert.equal(S.skill_commit, 'unknown', 'a copy is not a checkout, and the engine says so rather than guessing');
  assert.match(S.runtime.digest, /^sha256:[0-9a-f]{64}$/);
  assert.ok(S.usage.length > 0, 'the drive recorded usage rows');
  for (const row of S.usage) assert.deepEqual([row.skill_commit, row.runtime_digest], ['unknown', S.runtime.digest], 'each usage row names the version');
  // Traceable by recomputation: the digest is the content hash of the library's skill at the commit that was installed.
  const manifest = readManifestOf(w);
  assert.equal(manifest.commit, libraryCommit(w), 'the install recorded the library commit it copied');
  assert.equal(S.runtime.digest, `sha256:${sourceDigest(join(w.lib, 'skills', 'ship-ticket'))}`, 'the run digest equals the digest of that commit\'s tree');
  // Control: a different Factory version has a different digest, so the digest does discriminate versions.
  appendFileSync(join(w.lib, 'skills', 'ship-ticket', 'scripts', 'candidate-id.mjs'), '\n// release B\n');
  assert.notEqual(`sha256:${sourceDigest(join(w.lib, 'skills', 'ship-ticket'))}`, S.runtime.digest);
});

test('ASTF-178 BRD 23.6: run-log rows written by an installed copy carry the writer\'s skill_commit ("unknown"), and join to the run state that holds the runtime digest by ticket and run id', (t) => {
  const w = world(t);
  assert.equal(w.cli(['install', '--copy', ...SKILLS_FOR_ENGINE]).status, 0);
  const fx = assertEngineStarts(installedEngine(w.skills), t, 'run-log');
  const logCli = (op) => spawnSync(process.execPath, [join(w.skills, 'ship-ticket', 'scripts', 'run-log.mjs'), op, '--repo', fx.repo, '--ticket', 'T-1', '--run-id', 'run-1',
    '--kind', 'phase', '--name', 'BUILD', '--event-id', 'e-1'], { env: fx.env, encoding: 'utf8' });
  for (const op of ['start', 'end']) { const r = logCli(op); assert.equal(r.status, 0, r.stderr); }
  const rows = readFileSync(fx.runLog(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.name === 'BUILD');
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.equal(r.skill_commit, 'unknown', 'the writer is not a checkout');
    assert.deepEqual([r.ticket ?? 'T-1', r.run_id ?? 'run-1'], ['T-1', 'run-1'], 'the row names the run it belongs to');
  }
  assert.match(fx.readState().runtime.digest, /^sha256:[0-9a-f]{64}$/, 'the joined run state holds the digest');
  // Existing limitation, asserted so a future change is noticed: the run-log row itself has no digest field.
  assert.equal(rows.some((r) => 'runtime_digest' in r), false);
});
