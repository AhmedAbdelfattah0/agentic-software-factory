// Real HOME, PATH codex, the carrier's own prepareAgentTask args and childEnv. mode: mock | real
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const S = '<REPO>';
const { prepareAgentTask, childEnv, verifySubscription } = await import(`${S}/skills/ship-ticket/scripts/carrier.mjs`);
const mode = process.argv[2];
const prompt = '<SCRATCH>/prompt.txt';
writeFileSync(prompt, mode === 'real'
  ? 'Without running any command: reply with one JSON object {"repo_instructions": the first markdown heading of your repository AGENTS.md instructions, "skills": names of the skills listed to you, "mcp_tools": names of your MCP tools, "personal_instructions": true if you were given instructions that are not from this repository or the system}.'
  : 'hi');
const plan = prepareAgentTask({ provider: 'codex', nodeId: 'q', workdir: S, promptFile: prompt, modelMap: { strong: 'gpt-6.2-sol' } });
const env = process.env.BASELINE ? { ...process.env } : childEnv('codex', 'subscription', process.env);
console.log('CODEX_HOME', (env.CODEX_HOME ?? 'personal').replace(homedir(), '<HOME>'), 'args', plan.args.join(' '), 'subscription', verifySubscription('codex', env));
let args = process.env.BASELINE ? plan.args.filter((a) => !['--disable', 'apps', 'plugins'].includes(a)) : plan.args, srv, bodies = [];
if (mode === 'mock') {
  srv = http.createServer((q, s) => { const b = []; q.on('data', (d) => b.push(d)); q.on('end', () => {
    if (!q.url.endsWith('/responses')) { s.writeHead(404); return s.end(); }
    bodies.push(JSON.parse(Buffer.concat(b))); s.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (t, o) => s.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...o })}\n\n`);
    ev('response.output_item.done', { item: { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'ok' }] } });
    ev('response.completed', { response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }); s.end(); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  args = [...args.slice(0, -1), '-c', 'model_provider="mock"', '-c', `model_providers.mock={name="mock",base_url="http://127.0.0.1:${srv.address().port}/v1",wire_api="responses"}`, '-'];
}
const c = spawn(plan.executable, args, { cwd: plan.workdir, env });
let out = '', err = ''; c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d));
c.stdin.end((await import('node:fs')).readFileSync(prompt));
console.log('exit', await new Promise((r) => c.on('close', r))); srv?.close();
if (mode === 'mock') {
  const s = JSON.stringify(bodies), b = bodies[0] ?? {}; writeFileSync('<SCRATCH>/body.json', JSON.stringify(b, null, 1));
  const personal = readdirSync(join(homedir(), '.agents/skills')).filter((n) => s.includes(`- ${n}:`));
  console.log(JSON.stringify({ effort: b.reasoning, tools: (b.tools ?? []).map((t) => t.name ?? t.type), personalSkills: personal,
    skillLines: [...new Set(s.match(/\\n- [a-z0-9:_-]+:/gi))].map((x) => x.slice(4, -1)), repoAgents: s.includes('Canonical instructions for any coding agent'), mcp: [...new Set(s.match(/MCP_DOCKER|mcp__[a-z_]+|railway|sentry|stitch/gi))], toolsInInput: (b.input ?? []).filter((i) => i.type !== 'message').map((i) => i.type + ':' + (i.tools ?? []).map((t) => t.name ?? t.type).join(',')), otherAgentsMd: (s.match(/AGENTS\.md instructions/g) ?? []).length }));
} else console.log(out.split('\n').filter((l) => /agent_message|turn\.completed|error|mcp/.test(l)).join('\n'));
if (err) console.log('stderr', err.replaceAll(homedir(), '<HOME>').slice(-800));
