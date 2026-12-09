/** ASTF-200: reading a reviewer's reply, and what of the person's own configuration reaches a routed agent. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replyJson, agentJson } from './supervisor.mjs';
import { childEnv, claudeRoleArgs } from './provider-env.mjs';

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
  assert.deepEqual(agentJson(op({ truncated: false })), { outcome: 'PASS' });
  assert.equal(agentJson(op({ truncated: true })), null);
  appendFileSync(out, `${'x'.repeat(1024 * 1024)}\n`);
  assert.deepEqual(agentJson(op({ truncated: false })), { outcome: 'PASS' }, 'a long complete transcript is read');
  assert.equal(agentJson(op({})), null, 'recorded before the flag: a long one stays unread');
  assert.equal(agentJson({ ...op({}), files: { out: join(dir, 'gone') } }), null, 'a missing transcript');
});

test('ASTF-200: a claude child loads no auto memory and keeps only the connection and authentication settings of the person', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'astf200-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ advisorModel: 'x', apiKeyHelper: '/bin/key', awsAuthRefresh: 'aws sso login',
    env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', VAULT_ADDR: 'v', AI_SKILLS_SUPERVISOR: 'W-1', Path: 'mine', HTTPS_PROXY: 'http://proxy', ANTHROPIC_BASE_URL: 'http://api', AWS_PROFILE: 'p', ANTHROPIC_MODEL: 'other' } }));
  assert.deepEqual(childEnv('claude', 'subscription', { HOME: home }), { HOME: home, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1', HTTPS_PROXY: 'http://proxy' });
  const api = childEnv('claude', 'api', { HOME: home });
  assert.deepEqual([api.ANTHROPIC_BASE_URL, api.AWS_PROFILE, api.ANTHROPIC_MODEL, api.CLAUDE_CODE_DISABLE_CLAUDE_MDS, api.VAULT_ADDR], ['http://api', 'p', undefined, undefined, 'v']);
  assert.equal(childEnv('claude', 'subscription', { HOME: home, HTTPS_PROXY: 'http://mine' }).HTTPS_PROXY, 'http://mine', 'the process environment wins');
  const guarded = childEnv('claude', 'api', { HOME: home, PATH: '/bin', AI_SKILLS_SUPERVISOR: 'W-1' });
  assert.deepEqual([guarded.AI_SKILLS_SUPERVISOR, guarded.PATH], [undefined, '/bin']);
  assert.equal(guarded.Path, process.platform === 'win32' ? undefined : 'mine');
  // a read-only agent loads no user settings: under API billing only their authentication helpers are passed on (ASTF-204)
  const settings = (billing) => JSON.parse(claudeRoleArgs(true, billing, { HOME: home }, 'linux').find((a) => a.startsWith('{')) ?? '{}');
  assert.deepEqual(settings('subscription'), {});
  assert.deepEqual(settings('api'), { apiKeyHelper: '/bin/key', awsAuthRefresh: 'aws sso login' });
});
