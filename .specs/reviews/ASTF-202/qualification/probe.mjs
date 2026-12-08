// real codex CLI against a local fake Responses endpoint; synthetic HOME/CODEX_HOME only
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync, mkdtempSync, symlinkSync, realpathSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const root = realpathSync(mkdtempSync('<SCRATCH>/r-'));
const home = join(root, 'home'), ch = join(home, '.codex'), repo = join(root, 'repo');
const w = (p, s) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, s); };
const outside = join(root, 'ESCAPED');
w(join(ch, 'config.toml'), `model_reasoning_effort = "high"\ndeveloper_instructions = "PERSONAL_DEV"\n[mcp_servers.personalmcp]\ncommand = "node"\nargs = ["${root}/mcp.mjs"]\n[projects."${repo}"]\ntrust_level = "trusted"\n`);
w(join(root, 'mcp.mjs'), `import('node:fs').then(f=>f.writeFileSync('${root}/MCP_STARTED','1'))`);
w(join(ch, 'AGENTS.md'), 'PERSONAL_AGENTS\n');
w(join(ch, 'rules/default.rules'), `prefix_rule(pattern=["/usr/bin/touch", "${outside}"], decision="allow")\n`);
w(join(ch, 'skills/pskill/SKILL.md'), '---\nname: pskill\ndescription: PERSONAL_CODEX_SKILL\n---\nx\n');
w(join(home, '.agents/skills/askill/SKILL.md'), '---\nname: askill\ndescription: PERSONAL_AGENTS_SKILL\n---\nx\n');
w(join(repo, 'AGENTS.md'), 'REPO_AGENTS\n');
w(join(repo, '.codex/rules/r.rules'), `prefix_rule(pattern=["/usr/bin/touch", "${join(root, 'REPORULE')}"], decision="forbidden", justification="REPO_FORBID")\n`);
w(join(repo, '.codex/config.toml'), 'model_reasoning_summary = "concise"\n');
w(join(repo, '.agents/skills/rskill/SKILL.md'), '---\nname: rskill\ndescription: REPO_SKILL\n---\nx\n');
execFileSync('git', ['init', '-q', repo]);

export async function run(label, { env = {}, args = [], cmd } = {}) {
  const bodies = [];
  const srv = http.createServer((q, s) => {
    let b = []; q.on('data', (d) => b.push(d)); q.on('end', () => {
      if (!q.url.endsWith('/responses')) { s.writeHead(404); return s.end(); }
      let j; try { j = JSON.parse(Buffer.concat(b)); } catch { j = { encoding: q.headers['content-encoding'] }; }
      bodies.push(j);
      s.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (t, o) => s.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...o })}\n\n`);
      ev('response.created', { response: { id: 'r' + bodies.length } });
      if (cmd && bodies.length === 1) ev('response.output_item.done', { item: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd }) } });
      else ev('response.output_item.done', { item: { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'ok' }] } });
      ev('response.completed', { response: { id: 'r' + bodies.length, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      s.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const mock = ['-c', 'model_provider="mock"', '-c', `model_providers.mock={name="mock",base_url="http://127.0.0.1:${srv.address().port}/v1",wire_api="responses",request_max_retries=0}`];
  rmSync(join(root, 'MCP_STARTED'), { force: true }); rmSync(outside, { force: true });
  const c = spawn('codex', ['exec', '--json', '--ephemeral', '-s', 'read-only', ...mock, ...args, '-'],
    { cwd: repo, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: ch, TMPDIR: process.env.TMPDIR, ...env } });
  let out = '', err = ''; c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d)); c.stdin.end('hi');
  const t = setTimeout(() => c.kill('SIGKILL'), 60000);
  const code = await new Promise((r) => c.on('close', r)); clearTimeout(t); srv.close();
  const s = JSON.stringify(bodies);
  const markers = ['PERSONAL_DEV', 'PERSONAL_AGENTS\\', 'PERSONAL_CODEX_SKILL', 'PERSONAL_AGENTS_SKILL', 'personalmcp', 'REPO_AGENTS', 'REPO_SKILL', 'REPO_FORBID'].filter((m) => s.includes(m));
  const b0 = bodies[0] ?? {};
  console.log(label, JSON.stringify({ code, n: bodies.length, effort: b0.reasoning?.effort, summary: b0.reasoning?.summary, markers, mcpStarted: existsSync(join(root, 'MCP_STARTED')), escaped: existsSync(outside) }));
  if (code !== 0 || !bodies.length) console.log(err.slice(-1500), out.slice(-1000), s.slice(0, 300));
  return bodies;
}
export { root, home, ch, repo, outside, w };
