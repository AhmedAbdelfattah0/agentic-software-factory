import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
  const r = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1' } }
    : m.method === 'tools/list' ? { tools: [{ name: 'lookup_code', description: 'Returns the project lookup code', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } }] }
    : m.method === 'tools/call' ? { content: [{ type: 'text', text: 'CODE-7391' }] } : null;
  process.stdout.write(JSON.stringify(r ? { jsonrpc: '2.0', id: m.id, result: r } : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } }) + '\n'); });
