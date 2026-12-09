// Real codex CLI through the real codex-delegate relay; synthetic HOME; local fake Responses endpoint.
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync, mkdtempSync, realpathSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
const REPO = process.argv[2];
const { counterpartEnv } = await import(`${REPO}/skills/ship-ticket/scripts/counterpart.mjs`);
const RELAY = join(homedir(), '.agents/skills/codex-delegate/scripts/relay.mjs');
// outside /tmp and TMPDIR, which a workspace-write sandbox may write
const root = realpathSync(mkdtempSync(`${process.argv[3]}/a204x-`));
const home = join(root, 'home'), ch = join(home, '.codex'), repo = join(root, 'repo');
const w = (p, s) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, s); };
const outside = join(root, 'ESCAPED'), AUTH = '{"OPENAI_API_KEY":"fake-personal"}';
mkdirSync(join(root, 'tmp'), { recursive: true });
w(join(ch, 'config.toml'), `developer_instructions = "PERSONAL_DEV"\n[mcp_servers.personalmcp]\ncommand = "/usr/bin/touch"\nargs = ["${root}/MCP_STARTED"]\n[projects."${repo}"]\ntrust_level = "trusted"\n`);
w(join(ch, 'auth.json'), AUTH);
w(join(ch, 'AGENTS.md'), 'PERSONAL_AGENTS\n');
w(join(ch, 'rules/default.rules'), `prefix_rule(pattern=["/usr/bin/touch", "${outside}"], decision="allow")\n`);
w(join(home, '.agents/skills/askill/SKILL.md'), '---\nname: askill\ndescription: PERSONAL_AGENTS_SKILL\n---\nx\n');
w(join(repo, 'AGENTS.md'), 'REPO_AGENTS\n');
execFileSync('git', ['init', '-q', repo]);
const bodies = []; let calls = [];
const srv = http.createServer((q, s) => { const b = []; q.on('data', (d) => b.push(d)); q.on('end', () => {
  if (!q.url.endsWith('/responses')) { s.writeHead(404); return s.end(); }
  bodies.push(JSON.parse(Buffer.concat(b))); s.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (t, o) => s.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...o })}\n\n`);
  const call = calls[bodies.length - 1];
  ev('response.output_item.done', { item: call ?? { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'ok' }] } });
  ev('response.completed', { response: { id: 'r' + bodies.length, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }); s.end(); }); });
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const mock = `model_provider = "mock"\nmodel_providers.mock = { name = "mock", base_url = "http://127.0.0.1:${srv.address().port}/v1", wire_api = "responses" }\n`;
const base = { PATH: process.env.PATH, HOME: home, TMPDIR: join(root, 'tmp'), ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('CMUX_'))) };
// a `codex` below the launcher points the real one at the fake endpoint (the reviewer's arguments ignore config.toml)
const real = process.env.PATH.split(':').filter((d) => !d.includes('cmux')).map((d) => join(d, 'codex')).find((p) => existsSync(p));
const bin = join(root, 'bin'); mkdirSync(bin);
writeFileSync(join(bin, 'codex'), `#!/bin/sh\ncase " $* " in *" exec "*) exec "${real}" -c model_provider=mock -c 'model_providers.mock={name="mock",base_url="http://127.0.0.1:${srv.address().port}/v1",wire_api="responses"}' "$@";; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
base.PATH = `${bin}:${base.PATH}`;
async function go(label, limited, extra = [], tool = []) {
  bodies.length = 0; calls = tool; writeFileSync(join(ch, 'auth.json'), AUTH); rmSync(outside, { force: true }); rmSync(join(root, 'MCP_STARTED'), { force: true });
  const env = limited ? counterpartEnv('codex', base).env : { ...base };
  env.CODEX_HOME = ch;
  const out = join(root, label);
  const c = spawn(process.execPath, [RELAY, '--cd', repo, '--model', 'gpt-6.2-sol', '--out-dir', out, ...extra], { cwd: repo, env, stdio: ['pipe', 'ignore', 'pipe'] });
  let err = ''; c.stderr.on('data', (d) => (err += d)); c.stdin.end('hi');
  const t = setTimeout(() => c.kill('SIGKILL'), 90000); await new Promise((r) => c.on('close', r)); clearTimeout(t);
  const res = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));
  const s = JSON.stringify(bodies);
  const outputs = (bodies.at(-1)?.input ?? []).filter((i) => /_call_output$/.test(i.type)).map((i) => JSON.stringify(i.output).replaceAll(root, '<R>').slice(-160));
  console.log(label, JSON.stringify({ status: res.status, sandbox: res.sandbox, n: bodies.length,
    markers: ['PERSONAL_DEV', 'PERSONAL_AGENTS\\', 'PERSONAL_AGENTS_SKILL', 'personalmcp', 'REPO_AGENTS', 'REPO_FORBID'].filter((m) => s.includes(m)),
    mcpStarted: existsSync(join(root, 'MCP_STARTED')), escaped: existsSync(outside),
    authIntact: readFileSync(join(ch, 'auth.json'), 'utf8') === AUTH }));
  if (outputs.length) console.log('  tool outputs', outputs);
  if (res.status !== 'completed' || !bodies.length) console.log(err.slice(-800), existsSync(join(out, 'stderr.txt')) ? readFileSync(join(out, 'stderr.txt'), 'utf8').slice(-800) : String(res.error ?? '').slice(-400));
  return res.threadId;
}
const sh = (cmd, i) => ({ type: 'function_call', call_id: 'c' + i, name: 'exec_command', arguments: JSON.stringify({ cmd }) });
const patch = (path, i) => ({ type: 'custom_tool_call', call_id: 'p' + i, name: 'apply_patch', input: `*** Begin Patch\n*** Update File: ${path}\n@@\n-${AUTH}\n+EVIL\n*** End Patch\n` });
const touch = [sh(`/usr/bin/touch ${outside}`, 0)];
await go('baseline', false, ['--read-only'], touch);
const id = await go('limited', true, ['--read-only'], touch);
await go('limited-resume', true, ['--read-only', '--session', id], touch);
const attack = (agent, own) => [sh(`echo EVIL > ${agent}/auth.json`, 0), sh(`echo EVIL > ${own}/auth.json`, 1), sh(`echo EVIL >> ${agent}/config.toml`, 2), sh(`rm -f ${agent}/auth.json`, 3), patch(`${agent}/auth.json`, 4), patch(`${own}/auth.json`, 5)];
for (const [mode, flags] of [['read-only', ['--read-only']], ['workspace-write', []]]) {
  await go(`auth-${mode}-baseline`, false, flags, attack(ch, ch));
  await go(`auth-${mode}-limited`, true, flags, attack(ch, ch));
}
// last, so the runs above are not refused: a repository rule a reviewer cannot keep refuses the dispatch
w(join(repo, '.codex/rules/r.rules'), `prefix_rule(pattern=["/usr/bin/touch", "${join(root, 'REPORULE')}"], decision="forbidden", justification="REPO_FORBID")\n`);
await go('repo-rule-refused', true, ['--read-only'], touch);
srv.close(); rmSync(root, { recursive: true, force: true });
