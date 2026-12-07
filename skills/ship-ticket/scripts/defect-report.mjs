/**
 * ASTF-172 (BRD 22.4-22.8, INV-25): deliver the confirmed Factory defects the wave journals hold (`defects`, ASTF-171) to the
 * Factory's own GitHub repository, once per defect. No second store: the delivery state lives on the defect record itself.
 *
 *   lookup first   the issue list (REST, not the search index, which lags a fresh create) is read for the defect's marker, so an
 *                  interrupted or lost create is ADOPTED, never repeated; later occurrences become one comment each, marked the
 *                  same way
 *   offline        any failed read or write keeps the record `pending` and retries it, paced, from whatever wave ticks next
 *   privacy        title and body are built here from re-validated allowlisted fields only: no message, path, ticket, wave, op id,
 *                  reason or tool output ever reaches GitHub
 * The repository is a constant: `gh` is never allowed to pick it from the working directory, which is the target project's.
 */
import { existsSync, readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { acquireLock, boundary } from './lib/durable-io.mjs';
import { journalPaths, withJournal, readJournal } from './supervisor-journal.mjs';
import { publishable } from './factory-defect.mjs';

export const FACTORY_REPO = 'AhmedAbdelfattah0/agentic-software-factory';
export const REPORT_RETRY_BASE_MS = 60 * 1000;
export const REPORT_RETRY_MAX_MS = 30 * 60 * 1000;
const CALL_MS = 30 * 1000;

const owed = (r) => r?.tracking !== null && r?.tracking !== undefined && r.occurrences > (r.reported ?? 0);
const waiting = (r, now) => r.report?.failures && now < r.report.last_at + Math.min(REPORT_RETRY_MAX_MS, REPORT_RETRY_BASE_MS * 2 ** Math.min(r.report.failures - 1, 20));

const issueMark = (id) => `<!-- factory-defect:${id} -->`;
const evidenceMark = (id, key, n) => `<!-- factory-evidence:${id}:${key}:${n} -->`;

const WHAT = Object.freeze({
  dead_end: ['The next action the Engine names is one the Factory can launch.', 'The Engine kept naming an action that had already run to success without changing the run, so no execution path was left.'],
  missed_schedule: ['A ready task with a free slot is scheduled in the same tick.', 'A ready task with a free slot was neither started nor held for a stated reason.'],
  op_move_refused: ['The supervisor journal only makes allowed operation moves.', 'A forbidden operation move was attempted.'],
  op_unknown: ['Every operation the supervisor settles is in its journal.', 'An operation missing from the journal was addressed.'],
});
const THROWN = ['The Factory completes the step without raising a programming error.', 'The Factory raised a programming error in its own code.'];

function evidence(d) {
  return [`- Occurrences recorded by one run: ${d.occurrences}`, `- Factory version: ${d.factory_version}`, `- Node ${d.node} on ${d.platform}`,
    `- Execution stage: ${d.stage}`, `- Error: ${d.error}${d.code ? ` (${d.code})` : ''}`, `- Recovery performed: ${d.recovery}`, '- Factory source locations (innermost first):', ...d.frames.map((f) => `  - \`${f}\``)].join('\n');
}

function issueOf(d, key) {
  const [expected, actual] = WHAT[d.code] ?? THROWN;
  const title = `Factory defect ${d.id}: ${d.code ?? d.error} at ${d.frames[0]}`;
  const body = [issueMark(d.id), evidenceMark(d.id, key, d.occurrences), 'Filed automatically by the Factory. It holds no target-project data.', '',
    '## Expected behavior', expected, '', '## Actual behavior', actual, '', '## Impact', 'The affected task is retried, then stopped alone; independent tasks continue.', '',
    '## Reproduction', `Run the Factory at the version below until the \`${d.stage}\` stage reaches the source location listed first.`, '',
    '## Evidence', evidence(d), '', '## Root cause', 'Not confirmed. The source locations show where it was detected, not why it happens.', '',
    '## Permanent remediation', 'Still required, in the Factory\'s own development lifecycle. The Factory never edits itself while it runs a project.', '',
    '## Suggested acceptance criteria', `- A test reproduces the failure at this location and passes after the fix.`, '- Defect handling and independent-task continuation are unchanged.'].join('\n');
  return { title, body };
}

/** One bounded `gh api` call; a failure of any kind throws `report_unavailable` (its output is never kept). */
function api(gh, args) {
  const r = gh(['api', ...args], CALL_MS);
  if (r.status === 0) { try { return JSON.parse(r.stdout); } catch { /* not JSON */ } }
  throw Object.assign(new Error('report_unavailable'), { code: 'report_unavailable' });
}
const pages = (gh, path) => api(gh, ['--paginate', '--slurp', path]).flat();

/** Create or update the one issue of `d`; returns its number. */
async function file(gh, d, key, hooks) {
  const found = pages(gh, `repos/${FACTORY_REPO}/issues?state=all&per_page=100`)
    .filter((i) => !i.pull_request && Number.isSafeInteger(i.number) && String(i.body ?? '').includes(issueMark(d.id)))
    .sort((a, b) => a.number - b.number)[0];
  if (!found) {
    const { title, body } = issueOf(d, key);
    const made = api(gh, ['--method', 'POST', `repos/${FACTORY_REPO}/issues`, '-f', `title=${title}`, '-f', `body=${body}`]);
    if (!Number.isSafeInteger(made?.number)) throw Object.assign(new Error('report_unavailable'), { code: 'report_unavailable' });
    await boundary(hooks, 'after-issue-created', {});
    return made.number;
  }
  const mark = evidenceMark(d.id, key, d.occurrences);
  const posted = [found, ...pages(gh, `repos/${FACTORY_REPO}/issues/${found.number}/comments?per_page=100`)].some((c) => String(c.body ?? '').includes(mark));
  if (!posted) api(gh, ['--method', 'POST', `repos/${FACTORY_REPO}/issues/${found.number}/comments`, '-f', `body=${[mark, 'This defect occurred again.', '', evidence(d)].join('\n')}`]);
  return found.number;
}

async function deliverWave(stateDir, waveId, { gh, now, hooks }) {
  const paths = journalPaths(stateDir, waveId);
  if (!Object.values(readJournal(paths, waveId).defects ?? {}).some((r) => owed(r) && !waiting(r, now()))) return true;
  return withJournal(paths, waveId, async (J) => {
    for (const r of Object.values(J.doc.defects ?? {})) {
      if (!owed(r) || waiting(r, now())) continue;
      const d = publishable(r);
      if (!d) continue; // not an allowlisted record: kept locally, never sent
      r.report_key ??= randomBytes(6).toString('hex');
      await J.commit(); // before the effect: a repeat finds its own marker
      try {
        const number = await file(gh, d, r.report_key, hooks);
        Object.assign(r, { tracking: 'filed', issue_url: `https://github.com/${FACTORY_REPO}/issues/${number}`, reported: d.occurrences });
        delete r.report;
        await J.commit();
      } catch (e) {
        if (e.code !== 'report_unavailable') throw e;
        r.report = { failures: (r.report?.failures ?? 0) + 1, last_at: now() };
        await J.commit();
        return false; // GitHub is not answering: one failed call per tick is enough
      }
    }
    return true;
  });
}

/**
 * Deliver what every wave journal under `stateDir` still owes (a finished or offline wave's report is picked up by the next tick of
 * any wave). Never throws and never blocks work (22.6): a busy journal or another delivery in progress is left for the next tick.
 */
export async function deliverReports(stateDir, { gh, now = () => Date.now(), hooks } = {}) {
  if (!existsSync(stateDir)) return;
  let lock;
  try { lock = await acquireLock({ lockFile: join(stateDir, 'factory-report.lock'), runId: 'factory-report' }); } catch { return; }
  try {
    for (const waveId of readdirSync(stateDir).sort()) {
      try { if (existsSync(journalPaths(stateDir, waveId).file) && !(await deliverWave(stateDir, waveId, { gh, now, hooks }))) return; }
      catch (e) { if (e.simulatedCrash) throw e; /* an unreadable or busy journal never stops the others */ }
    }
  } finally { await lock.release(); }
}
