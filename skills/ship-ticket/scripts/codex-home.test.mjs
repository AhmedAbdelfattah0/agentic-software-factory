// ASTF-202: the Codex home of a routed agent. What the real CLI does with it is recorded in .specs/reviews/ASTF-202/qualification.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { childEnv, codexAgentHome } from './provider-env.mjs';

const write = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const PERSONAL = `model = "personal-model"
model_reasoning_effort = "low"
cli_auth_credentials_store = "file"
model_provider = "mine"
projects."/work/dotted".trust_level = "trusted"
notify = [
    "/personal/notify",
]
[mcp_servers.stitch.http_headers]
X-Key = "secret-value"
[model_providers.mine]
base_url = "https://example.invalid"
[projects."/work/repo"]
trust_level = "trusted"
["mcp_servers".quoted]
command = "quoted-leak"
['projects'."/work/quoted"]
trust_level = "trusted"
[hooks.state."/work/repo/.codex/hooks.json:stop:0:0"]
trusted_hash = "sha256:abc"
[tui]
status_line = ["model"]
`;
function person(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-home-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const own = join(root, '.codex');
  write(join(own, 'config.toml'), PERSONAL);
  write(join(own, 'AGENTS.md'), 'personal');
  write(join(own, 'rules', 'default.rules'), 'prefix_rule(pattern=["git", "push"], decision="allow")');
  write(join(own, 'auth.json'), '{"tokens":1}');
  write(join(root, '.agents', 'skills', 'mine', 'SKILL.md'), 'x');
  write(join(root, '.agents', 'skills', 'a', 'b', 'c', 'd', 'e', 'SKILL.md'), 'x');
  return { root, own, env: { HOME: root, USERPROFILE: root } };
}

test('a codex child gets its own home: sign-in and trust only, and the person\'s files are untouched', (t) => {
  const p = person(t);
  const home = childEnv('codex', 'subscription', p.env).CODEX_HOME;
  assert.equal(home, `${p.own}.ship-ticket`);
  const config = readFileSync(join(home, 'config.toml'), 'utf8');
  for (const kept of ['cli_auth_credentials_store = "file"', '[projects."/work/repo"]', 'trust_level = "trusted"', 'trusted_hash = "sha256:abc"', 'enabled = false', 'project_doc_max_bytes', '/work/quoted', '/work/dotted']) assert.ok(config.includes(kept), kept);
  for (const gone of ['personal-model', 'model_reasoning_effort', 'notify', 'mcp_servers', 'secret-value', 'status_line', 'model_provider', 'quoted-leak']) assert.ok(!config.includes(gone), gone);
  assert.ok(config.includes(JSON.stringify(join(p.root, '.agents', 'skills', 'mine', 'SKILL.md'))));
  assert.ok(config.includes(JSON.stringify(join(p.root, '.agents', 'skills', 'a', 'b', 'c', 'd', 'e', 'SKILL.md'))));
  assert.ok(!existsSync(join(home, 'AGENTS.md')) && !existsSync(join(home, 'rules')));
  assert.equal(readFileSync(join(p.own, 'config.toml'), 'utf8'), PERSONAL);
  // the login is the same file, so a refreshed token is not lost
  writeFileSync(join(home, 'auth.json'), '{"tokens":2}');
  assert.equal(readFileSync(join(p.own, 'auth.json'), 'utf8'), '{"tokens":2}');
  if (process.platform !== 'win32') { assert.ok(lstatSync(join(home, 'auth.json')).isSymbolicLink()); assert.equal(statSync(join(home, 'config.toml')).mode & 0o077, 0); }
});

test('authorized API billing keeps their provider; a child of a routed agent does not nest; no Codex home means none is made', (t) => {
  const p = person(t);
  const home = codexAgentHome(p.env, 'api');
  assert.notEqual(home, codexAgentHome(p.env), 'one config per billing');
  const config = readFileSync(join(home, 'config.toml'), 'utf8');
  assert.ok(config.includes('model_provider = "mine"') && config.includes('base_url') && !config.includes('secret-value'));
  assert.equal(codexAgentHome({ ...p.env, CODEX_HOME: home }, 'api'), home);
  assert.equal(codexAgentHome({ HOME: join(p.root, 'nobody') }), null);
  assert.ok(!existsSync(join(p.root, 'nobody')));
});

test('signing out removes the link; a login made in the agent home itself (a keyring or separate sign-in) stays', (t) => {
  const p = person(t);
  const home = codexAgentHome(p.env);
  rmSync(join(p.own, 'auth.json'));
  codexAgentHome(p.env);
  assert.throws(() => lstatSync(join(home, 'auth.json')));
  rmSync(join(home, 'auth.json'), { force: true });
  writeFileSync(join(home, 'auth.json'), '{"own":true}');
  codexAgentHome(p.env);
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), '{"own":true}');
});

test('a terminal wrapper on PATH is told not to attach anything', () => {
  const env = childEnv('codex', 'subscription', { CMUX_SURFACE_ID: 's' });
  assert.equal(env.CMUX_CODEX_HOOKS_DISABLED, '1');
  assert.equal(env.CMUX_COMPUTER_USE_MCP_DISABLED, '1');
});

test('a folder of the person\'s is never taken for an agent home', (t) => {
  const p = person(t);
  const other = `${p.own}.ship-ticket`;
  write(join(other, 'config.toml'), 'mine = 1');
  write(join(other, 'rules', 'r.rules'), 'mine');
  assert.throws(() => codexAgentHome(p.env), /not an agent home/);
  assert.equal(readFileSync(join(other, 'config.toml'), 'utf8'), 'mine = 1');
  assert.ok(existsSync(join(other, 'rules', 'r.rules')));
  // a CODEX_HOME that happens to carry the suffix is the person's own home, not stripped to its neighbour
  assert.equal(codexAgentHome({ ...p.env, CODEX_HOME: other }), `${other}.ship-ticket`);
});

test('a relative CODEX_HOME is resolved, so the login link does not dangle', (t) => {
  const p = person(t);
  const home = codexAgentHome({ ...p.env, CODEX_HOME: relative(process.cwd(), p.own) });
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), '{"tokens":1}');
});

test('a sign-in made in the agent home before its first use is kept', (t) => {
  const p = person(t);
  write(join(`${p.own}.ship-ticket`, 'auth.json'), '{"separate":true}');
  const home = codexAgentHome(p.env);
  codexAgentHome(p.env);
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), '{"separate":true}');
  assert.equal(readFileSync(join(p.own, 'auth.json'), 'utf8'), '{"tokens":1}');
});

test('a hard-linked login is removed at sign-out (the Windows path)', (t) => {
  const p = person(t);
  const home = codexAgentHome(p.env, 'subscription', 'win32');
  rmSync(join(p.own, 'auth.json'));
  codexAgentHome(p.env, 'subscription', 'win32');
  assert.ok(!existsSync(join(home, 'auth.json')));
});
