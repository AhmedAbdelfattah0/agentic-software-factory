// ASTF-204: role permissions in the person's own environment. What the real CLIs do with them is in .specs/reviews/ASTF-204/qualification.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexArgs, counterpartEnv } from './counterpart.mjs';
import { childEnv, claudeRoleArgs, codexRoleArgs } from './provider-env.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'counterpart.mjs');
const POSIX_ONLY = process.platform === 'win32' && 'the fake codex is a POSIX script';
const tmp = (t) => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'counterpart-'))); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

test('claude: a builder keeps the person\'s environment, may not deliver and runs the router\'s model; a reviewer may only read', (t) => {
  const d = tmp(t);
  mkdirSync(join(d, '.claude'));
  writeFileSync(join(d, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'mine', OTHER: 'kept' } }));
  const settings = { permissions: { deny: ['Bash(git commit:*)', 'Bash(git push:*)'] }, fallbackModel: [], env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1', ANTHROPIC_DEFAULT_OPUS_MODEL: '' } };
  assert.deepEqual(claudeRoleArgs(false, 'subscription', { HOME: d }, 'linux', 'opus'), ['--setting-sources', 'user,project', '--settings', JSON.stringify(settings)]);
  assert.ok(!claudeRoleArgs(false, 'subscription', { HOME: d }, 'linux').at(-1).includes('OPUS'), 'no routed model: theirs applies');
  assert.deepEqual(claudeRoleArgs(true, 'subscription', {}, 'linux'), ['--setting-sources', 'project', '--strict-mcp-config', '--tools', 'Read,Grep,Glob']);
});

test('codex: a reviewer runs without the person\'s config; a builder keeps their environment; both read the whole instructions', (t) => {
  const d = tmp(t);
  mkdirSync(join(d, '.codex'));
  writeFileSync(join(d, '.codex', 'config.toml'), 'model = "mine"\ncli_auth_credentials_store = "keyring"\n[profiles.x]\ncli_auth_credentials_store = "file"\n');
  assert.deepEqual(codexRoleArgs(true, 'subscription', { HOME: d }), ['--ignore-user-config', '--ignore-rules', '--disable', 'apps', '--disable', 'plugins', '-c', 'project_doc_max_bytes=1048576', '-c', 'cli_auth_credentials_store=keyring']);
  const builder = codexRoleArgs(false, 'subscription', { HOME: d }).join(' ');
  assert.ok(builder.startsWith('-c project_doc_max_bytes=1048576 ') && !builder.includes('--ignore') && !builder.includes('--disable'));
  for (const c of ['approval_policy.granular.mcp_elicitations=true', 'approval_policy.granular.sandbox_approval=false', 'approval_policy.granular.rules=false', 'approval_policy.granular.request_permissions=false', 'approvals_reviewer=auto_review', 'model_provider=openai']) assert.ok(builder.includes(c), c);
});

test('codex rules: an allow rule never escapes the sandbox and a repository restriction is never dropped silently', (t) => {
  const d = tmp(t), repo = join(d, 'repo'), nested = join(repo, 'packages', 'api');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  const person = (rules) => { const home = join(d, `p${Math.random()}`); mkdirSync(join(home, '.codex', 'rules'), { recursive: true }); writeFileSync(join(home, '.codex', 'rules', 'a.rules'), rules); return { HOME: home }; };
  const allows = person('prefix_rule(pattern=["git", "push"], decision="allow")\nprefix_rule(pattern=["rm"], decision="forbidden")\n');
  const bare = person('prefix_rule(pattern=["git", "push"])\n'), forbids = person('prefix_rule(pattern=["rm"], decision="forbidden")\n');
  const ignores = (readOnly, env, dir) => codexRoleArgs(readOnly, 'subscription', env, dir).includes('--ignore-rules');
  assert.deepEqual([ignores(false, allows, nested), ignores(false, bare, nested), ignores(false, forbids, nested), ignores(true, forbids, nested)], [true, true, false, true]);
  mkdirSync(join(repo, '.codex', 'rules'), { recursive: true });
  writeFileSync(join(repo, '.codex', 'rules', 'r.rules'), 'prefix_rule(pattern=["terraform"], decision="forbidden")\n');
  assert.equal(ignores(false, forbids, nested), false, 'nothing of the person\'s can escape: every rule applies');
  for (const [readOnly, env] of [[false, allows], [false, bare], [true, forbids]]) assert.throws(() => codexRoleArgs(readOnly, 'subscription', env, nested), /restricting \.codex rules/);
  if (process.platform !== 'win32') { symlinkSync(nested, join(d, 'link')); assert.throws(() => codexRoleArgs(false, 'subscription', allows, join(d, 'link')), /restricting/); }
});

test('no routed agent gets a separate Codex home; a claude one gets no advisor and no auto memory', () => {
  assert.equal(childEnv('codex', 'subscription', { HOME: '/h', CODEX_HOME: '/h/own' }).CODEX_HOME, '/h/own');
  const env = childEnv('claude', 'subscription', { HOME: '/nonexistent' });
  assert.deepEqual([env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, env.CLAUDE_CODE_DISABLE_AUTO_MEMORY], ['1', '1']);
});

test('a codex relay\'s model run gets the reviewer limits, its probes do not, and the launcher is removed', { skip: POSIX_ONLY }, (t) => {
  const d = tmp(t), bin = join(d, 'bin'), seen = join(d, 'seen');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\necho "$@" >> ${seen}\necho "$PATH" >> ${seen}\n`);
  chmodSync(join(bin, 'codex'), 0o755);
  const relay = join(d, 'relay.sh');
  writeFileSync(relay, 'codex --version\ncodex exec -s read-only resume id\n');
  // quoted, as the relays also accept it
  const r = spawnSync(process.execPath, [CLI, 'codex', '--', '/bin/sh', relay], { cwd: d, encoding: 'utf8', env: { PATH: `"${bin}"${delimiter}${bin}${delimiter}/usr/bin${delimiter}/bin`, HOME: d, TMPDIR: d } });
  assert.equal(r.status, 0, r.stderr);
  const [version, , exec, path] = readFileSync(seen, 'utf8').split('\n');
  assert.equal(version, '--version');
  assert.equal(exec, 'exec --ignore-user-config --ignore-rules --disable apps --disable plugins -c project_doc_max_bytes=1048576 -s read-only resume id');
  assert.ok(!path.includes('ship-ticket-codex-'));
  assert.deepEqual(codexArgs(['login', 'status'], {}), ['login', 'status']);
});

test('no codex on PATH, an unknown provider or no command: refused rather than run without the limits', (t) => {
  const d = tmp(t);
  assert.equal(counterpartEnv('codex', { HOME: d, PATH: '' }).ready, false);
  for (const argv of [[], ['gemini', '--', 'x'], ['codex', 'x'], ['codex', '--', 'node']]) assert.equal(spawnSync(process.execPath, [CLI, ...argv], { env: { HOME: d, PATH: d } }).status, 2, argv.join(' '));
});
