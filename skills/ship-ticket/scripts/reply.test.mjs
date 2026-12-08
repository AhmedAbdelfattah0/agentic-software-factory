/** ASTF-200: reading a reviewer's reply, and what of the person's own configuration reaches a routed agent. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replyJson } from './supervisor.mjs';
import { childEnv, userAuthArgs } from './provider-env.mjs';

test('ASTF-200: the one object a reply ends with is read, with prose or a fence before it', () => {
  const o = { outcome: 'PASS', note: 'a "}" and a { inside strings' };
  const j = JSON.stringify(o, null, 2);
  for (const text of [j, '```json\n' + j + '\n```', `Review complete. I read { price, quantity } and items[0].\n\n\`\`\`json\n${j}\n\`\`\``, `My findings:\n${j}\n`]) assert.deepEqual(replyJson(text), o, text);
});

test('ASTF-200: a reply that leaves a choice, or is broken, gives nothing', () => {
  const pass = '{"outcome":"PASS"}', fail = '{"outcome":"FAIL"}';
  for (const text of [`${fail}\n${pass}`, `An example: ${fail}\nMine:\n${pass}`, `${pass}\nHowever, I also found a defect.`, `Verdict:\n${pass}\n(draft)`,
    `Here: {"outcome":"FAIL","findings":[${pass}`, `Here: {"outcome":"FAIL","row":${pass}`, `[${fail}, ${pass}`, 'no artifact at all', 'cut off: {"outcome":"PA']) assert.equal(replyJson(text), null, text);
});

test('ASTF-200: a claude child loads no auto memory and keeps only the connection and authentication settings of the person', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'astf200-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ advisorModel: 'x', apiKeyHelper: '/bin/key', env: { HTTPS_PROXY: 'http://proxy', ANTHROPIC_BASE_URL: 'http://api', ANTHROPIC_MODEL: 'other' } }));
  const sub = childEnv('claude', 'subscription', { HOME: home });
  assert.deepEqual(sub, { HOME: home, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', HTTPS_PROXY: 'http://proxy' });
  assert.equal(childEnv('claude', 'api', { HOME: home }).ANTHROPIC_BASE_URL, 'http://api');
  assert.equal(childEnv('claude', 'api', { HOME: home }).ANTHROPIC_MODEL, undefined);
  assert.equal(childEnv('claude', 'subscription', { HOME: home, HTTPS_PROXY: 'http://mine' }).HTTPS_PROXY, 'http://mine', 'the process environment wins');
  assert.deepEqual(childEnv('codex', 'subscription', { HOME: home }), { HOME: home });
  assert.deepEqual(userAuthArgs('subscription', { HOME: home }), []);
  assert.deepEqual(userAuthArgs('api', { HOME: home }), ['--settings', '{"apiKeyHelper":"/bin/key"}']);
});
