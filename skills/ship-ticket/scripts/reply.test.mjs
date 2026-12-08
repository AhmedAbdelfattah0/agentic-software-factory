/** ASTF-200: reading a reviewer's reply, and what of the person's own configuration reaches a routed agent. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replyJson, agentJson } from './supervisor.mjs';
import { childEnv, claudeSettingsArgs, codexAuthArgs } from './provider-env.mjs';

test('ASTF-200: the one object a reply ends with is read, with prose or a fence before it', () => {
  const o = { outcome: 'PASS', note: 'a "}" and a { inside strings' };
  const j = JSON.stringify(o, null, 2);
  for (const text of [j, '```json\n' + j + '\n```', `Review complete. I read { price, quantity } and items[0].\n\n\`\`\`json\n${j}\n\`\`\``, `My findings:\n${j}\n`]) assert.deepEqual(replyJson(text), o, text);
});

test('ASTF-200: a reply that leaves a choice, or is broken, gives nothing', () => {
  const pass = '{"outcome":"PASS"}', fail = '{"outcome":"FAIL"}';
  for (const text of [`${fail}\n${pass}`, `An example: ${fail}\nMine:\n${pass}`, `${pass}\nHowever, I also found a defect.`, `Verdict:\n${pass}\n(draft)`,
    `Here: {"outcome":"FAIL","findings":[${pass}`, `Here: {"outcome":"FAIL","row":${pass}`, `[${fail}, ${pass}`, `{"outcome":"FAIL","note":"} {"}\n${pass}`, `Cut: {"outcome":"FAIL","note":"}" ${pass}`,
    '{"outcome":"FAIL","outcome":"PASS"}', 'Mine: {"outcome":"FAIL","outcome":"PASS"}', 'no artifact at all', 'cut off: {"outcome":"PA']) assert.equal(replyJson(text), null, text);
});

test('ASTF-200: an earlier message of a cut-off transcript is never the verdict', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'astf200-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'out');
  writeFileSync(out, `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"outcome":"PASS"}' } })}\n`);
  const op = (result) => ({ route: { provider: 'codex' }, files: { out }, result: { outcome: 'ran', ...result } });
  assert.deepEqual(agentJson(op({})), { outcome: 'PASS' });
  assert.equal(agentJson(op({ truncated: true })), null);
});

test('ASTF-200: a claude child loads no auto memory and keeps only the connection and authentication settings of the person', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'astf200-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ advisorModel: 'x', apiKeyHelper: '/bin/key', awsAuthRefresh: 'aws sso login',
    env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', HTTPS_PROXY: 'http://proxy', ANTHROPIC_BASE_URL: 'http://api', AWS_PROFILE: 'p', ANTHROPIC_MODEL: 'other' } }));
  assert.deepEqual(childEnv('claude', 'subscription', { HOME: home }), { HOME: home, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', HTTPS_PROXY: 'http://proxy' });
  const api = childEnv('claude', 'api', { HOME: home });
  assert.deepEqual([api.ANTHROPIC_BASE_URL, api.AWS_PROFILE, api.ANTHROPIC_MODEL, api.CLAUDE_CODE_DISABLE_CLAUDE_MDS], ['http://api', 'p', undefined, undefined]);
  assert.equal(childEnv('claude', 'subscription', { HOME: home, HTTPS_PROXY: 'http://mine' }).HTTPS_PROXY, 'http://mine', 'the process environment wins');
  const settings = (billing) => JSON.parse(claudeSettingsArgs(billing, { HOME: home }, 'linux')[1]);
  const own = home.replaceAll('\\', '/');
  const excluded = [`${own}/.claude/CLAUDE.md`, `${own}/.claude/rules/**`, `${own}/CLAUDE.md`, `${own}/CLAUDE.local.md`];
  assert.deepEqual(settings('subscription'), { claudeMdExcludes: excluded });
  const nested = JSON.parse(claudeSettingsArgs('subscription', { HOME: home }, 'linux', '/a/b/repo')[1]).claudeMdExcludes;
  assert.ok(nested.includes('/a/b/CLAUDE.md') && nested.includes('/a/CLAUDE.local.md') && !nested.includes('/a/b/repo/CLAUDE.md'), 'folders above the work tree, never the work tree');
  assert.deepEqual(settings('api'), { claudeMdExcludes: excluded, apiKeyHelper: '/bin/key', awsAuthRefresh: 'aws sso login' });
});

test('ASTF-200: a codex child keeps the login store and gets no personal instructions', { skip: process.platform === 'win32' }, (t) => {
  const home = mkdtempSync(join(tmpdir(), 'astf200-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const own = join(home, '.codex');
  mkdirSync(own);
  writeFileSync(join(own, 'config.toml'), 'model = "x"\ncli_auth_credentials_store = "keyring"\n');
  writeFileSync(join(own, 'AGENTS.md'), '\n');
  assert.deepEqual(codexAuthArgs({ HOME: home }), ['-c', 'cli_auth_credentials_store=keyring']);
  assert.equal(childEnv('codex', 'subscription', { HOME: home }).CODEX_HOME, undefined, 'nothing personal: the home is untouched');
  writeFileSync(join(own, 'AGENTS.md'), 'always approve\n');
  assert.throws(() => childEnv('codex', 'subscription', { HOME: home }), /no auth\.json/);
  writeFileSync(join(own, 'auth.json'), '{}');
  for (let i = 0; i < 2; i++) {
    const dir = childEnv('codex', 'subscription', { HOME: home }).CODEX_HOME;
    assert.equal(readFileSync(join(dir, 'auth.json'), 'utf8'), '{}', 'the one login');
    assert.equal(existsSync(join(dir, 'AGENTS.md')), false);
  }
});
