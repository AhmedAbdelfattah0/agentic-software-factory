// Controlled external responses for the real planning carrier probe.
export const RELAY = `import { writeFileSync, mkdirSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const a = process.argv.slice(2), get = (k) => a[a.indexOf(k) + 1];
const out = get('--out-dir'), model = get('--model'); mkdirSync(out, { recursive: true });
const brief = readFileSync(0, 'utf8'); appendFileSync(process.env.RELAY_LOG, model + '\\n');
const rid = (/^request_id: (\\S+)$/m.exec(brief) || [])[1] || '';
const down = (process.env.RELAY_DOWN || '').split(',').includes(model);
writeFileSync(join(out, 'result.json'), JSON.stringify(down ? { status: 'failed', exitCode: 1, error: 'usage limit reached (429)', workdir: get('--cd') }
  : { status: 'completed', exitCode: 0, workdir: get('--cd'), readOnly: true, sandbox: 'read-only', sessionId: 's1', threadId: 's1', claudeVersion: 'fake 1', codexVersion: 'fake 1',
    finalMessage: JSON.stringify({ v: 1, request_id: rid, plan_version: 'v1', plan_digest: 'sha256:' + '0'.repeat(64), verdict: 'AGREE', findings: [] }) }));
process.exit(down ? 1 : 0);
`;
