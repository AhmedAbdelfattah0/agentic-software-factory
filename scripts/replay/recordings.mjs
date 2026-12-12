// Public substitutes for private source blobs. Keys describe the sample, never a Factory routing rule.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const examples = {
  css: ['.card{width:110vw}', '.card{max-width:100%}'],
  html: ['<input>', '<input disabled>'],
  logic: ['return current < old', 'return current !== old'],
  timeout: ['await lookup()', 'await lookup({signal: AbortSignal.timeout(5000)})'],
  discount: [null, 'ALTER TABLE discounts ADD COLUMN refusals INTEGER DEFAULT 0;'],
  fee: [null, 'ALTER TABLE charges ADD COLUMN settled INTEGER DEFAULT 0;'],
  api: [null, 'GET /questions -> {items: Question[]}'],
  ui: [null, 'render(response.items)'],
  schema: [null, 'CREATE TABLE requests(id INTEGER PRIMARY KEY, status TEXT);'],
  refund: [null, 'if (reply.status === "unknown") return "pending";'],
  admin: [null, 'showPending(refund.status)'],
  customer: [null, '<output>Pending</output>'],
};

// Private pin file stays outside the repository. Only read local objects. Never check out,
// import or evaluate project files, forward paths to workers or print payloads in assertions.
export function recordings(pinFile) {
  if (!pinFile) return examples;
  assert.ok(!process.env.CI, 'private recordings are local only');
  const { repo, changes } = JSON.parse(readFileSync(pinFile, 'utf8'));
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: repo, env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return Object.fromEntries(Object.keys(examples).map(key => {
    try {
      const [before, after, path] = changes[key];
      assert.ok([before, after].every(s => /^[a-f0-9]{40}$/.test(s)));
      assert.equal(git('rev-parse', after + '^1').toString().trim(), before);
      const pair = [before, after].map(commit => {
        const oid = git('ls-tree', '--format=%(objectname)', commit, '--', ':(literal)' + path).toString().trim();
        if (!oid) return null;
        const blob = git('cat-file', 'blob', oid);
        const text = blob.toString();
        assert.ok(Buffer.from(text).equals(blob) && !text.includes('\0'));
        return text;
      });
      assert.ok(pair[1] !== null && pair[0] !== pair[1]);
      return [key, pair];
    } catch { throw Error('Cannot replay pinned text change for ' + key); }
  }));
}
