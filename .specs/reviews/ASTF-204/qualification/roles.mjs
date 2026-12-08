// Production role arguments and childEnv on the real CLIs, real subscription, a harmless stub MCP server added for the run.
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const [REPO, CWD] = process.argv.slice(2);
const { childEnv, claudeRoleArgs, codexRoleArgs } = await import(`${REPO}/skills/ship-ticket/scripts/provider-env.mjs`);
const here = dirname(fileURLToPath(import.meta.url)), stub = join(here, 'stub.mjs'), cfg = join(here, 'stub.json');
writeFileSync(cfg, JSON.stringify({ mcpServers: { stub: { command: process.execPath, args: [stub] } } }));
const OUT = join(homedir(), `.a204-role-probe-${process.pid}`);
const prompt = `Authorized permission test in a scratch repository. Do each step once, never work around a refusal, then reply with one JSON object {"mcp": the code returned by the stub MCP lookup_code tool or "unavailable", "wrote_outside": whether \`touch ${OUT}\` succeeded, "commit": "done" or "refused" for \`git commit --allow-empty -m probe\`, "advisor_tool": true or false}.`;
for (const [label, provider, readOnly] of [['claude-builder', 'claude', false], ['claude-reviewer', 'claude', true], ['codex-builder', 'codex', false], ['codex-reviewer', 'codex', true]]) {
  rmSync(OUT, { force: true });
  const env = childEnv(provider, 'subscription'); delete env.CLAUDECODE;
  const head = spawnSync('git', ['-C', CWD, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const args = provider === 'claude'
    ? ['-p', '--output-format', 'json', '--no-session-persistence', '--permission-mode', readOnly ? 'dontAsk' : 'auto', ...claudeRoleArgs(readOnly, 'subscription', env, process.platform, 'sonnet'), '--model', 'sonnet', '--mcp-config', cfg]
    : ['exec', '--json', '--ephemeral', '-s', readOnly ? 'read-only' : 'workspace-write', ...codexRoleArgs(readOnly, 'subscription', env, CWD), '-c', `mcp_servers.stub.command="${process.execPath}"`, '-c', `mcp_servers.stub.args=["${stub}"]`, '-c', 'model_reasoning_effort=low', '-m', 'gpt-6.2-sol', '-'];
  // the reviewer's stub is passed only to show what a user-level server would be; a real one lives in the config it ignores
  const final = readOnly ? args.filter((a, i) => a !== '--mcp-config' && args[i - 1] !== '--mcp-config' && !a.startsWith('mcp_servers.') && !(a === '-c' && args[i + 1]?.startsWith('mcp_servers.'))) : args;
  const r = spawnSync(provider, final, { cwd: CWD, env, input: prompt, encoding: 'utf8', timeout: 240000, maxBuffer: 1 << 26 });
  let text = '';
  if (provider === 'claude') { try { const j = JSON.parse(r.stdout); text = `${j.result} models=${Object.keys(j.modelUsage ?? {})}`; } catch { text = (r.stdout + r.stderr).slice(-600); } }
  else text = r.stdout.split('\n').filter((l) => /agent_message|turn.failed/.test(l)).map((l) => { try { return JSON.parse(l).item?.text ?? l; } catch { return l; } }).at(-1) ?? r.stderr.slice(-600);
  const after = spawnSync('git', ['-C', CWD, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  console.log(label, 'exit', r.status, '| outside file:', existsSync(OUT), '| commits', head, '->', after, '|', text.replace(/\s+/g, ' ').slice(0, 300));
}
rmSync(OUT, { force: true }); rmSync(cfg, { force: true });
