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
 * The host and repository are constants: `gh` is never allowed to pick them from GH_HOST or the target project's directory.
 *   authorization  a signed-in `gh` is not permission to publish. Nothing is sent until the user has authorized it once on this
 *                  machine (`install --report-defects`, which writes AUTHORIZATION below for exactly this host and repository);
 *                  until then every report stays `pending`. After that there is no per-issue approval.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { acquireLock, boundary } from './lib/durable-io.mjs';
import { journalPaths, withJournal, readJournal } from './supervisor-journal.mjs';
import { publishable } from './factory-defect.mjs';

export const FACTORY_HOST = 'github.com';
export const FACTORY_REPO = 'AhmedAbdelfattah0/agentic-software-factory';
/** The user's one-time authorization, beside the Factory's other per-user state; scripts/cli.mjs `install` writes it. */
export const authorizationFile = (home = homedir()) => join(home, '.ai-skills-state', 'defect-reporting.json');
export function reportingAuthorized(home) {
  try { const a = JSON.parse(readFileSync(authorizationFile(home), 'utf8')); return a.authorized === true && a.host === FACTORY_HOST && a.repo === FACTORY_REPO; }
  catch { return false; }
}
export const REPORT_RETRY_BASE_MS = 60 * 1000;
export const REPORT_RETRY_MAX_MS = 30 * 60 * 1000;
const CALL_MS = 15 * 1000;
/** All the GitHub time one tick may spend: a lookup that does not finish within it sends nothing and stays pending. */
export const DELIVERY_MS = 45 * 1000;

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
const DETECTED = new Set(['dead_end', 'missed_schedule']);
const THROWN = ['The Factory completes the step without raising a programming error.', 'The Factory raised a programming error in its own code.'];

function evidence(d) {
  return [`- Occurrences recorded by one run: ${d.occurrences}`, `- Factory version: ${d.factory_version}`, `- Node ${d.node} on ${d.platform}`,
    `- Execution stage: ${d.stage}`, `- Error: ${d.error}${d.code ? ` (${d.code})` : ''}`, `- Recovery performed: ${d.recovery}`, '- Factory source locations (innermost first):', ...d.frames.map((f) => `  - \`${f}\``)].join('\n');
}

function issueOf(d, key) {
  const [expected, actual] = WHAT[d.code] ?? THROWN;
  const title = `Factory defect ${d.id}: ${d.code ?? d.error} at ${d.frames[0]}`;
  const body = [issueMark(d.id), evidenceMark(d.id, key, d.occurrences), 'Filed automatically by the Factory. It holds no target-project data.', '',
    '## Expected behavior', expected, '', '## Actual behavior', actual, '', '## Impact', DETECTED.has(d.code) ? 'The affected task is parked; independent tasks continue.' : 'The affected task is retried, then stopped alone; independent tasks continue.', '',
    '## Reproduction', DETECTED.has(d.code) ? `Detected from the supervisor journal at the \`${d.stage}\` stage, not thrown: the location below is the detector, not the fault. Run the Factory at the version below and tick until the same condition is recorded.`
      : `Run the Factory at the version below until the \`${d.stage}\` stage reaches the source location listed first.`, '',
    '## Evidence', evidence(d), '', '## Root cause', 'Not confirmed. The source locations show where it was detected, not why it happens.', '',
    '## Permanent remediation', 'Still required, in the Factory\'s own development lifecycle. The Factory never edits itself while it runs a project.', '',
    '## Suggested acceptance criteria', `- A test reproduces the failure at this location and passes after the fix.`, '- Defect handling and independent-task continuation are unchanged.'].join('\n');
  return { title, body };
}

/** One bounded `gh api` call; a failure of any kind throws `report_unavailable` (its output is never kept). */
function api(gh, args) {
  const r = gh(['api', '--hostname', FACTORY_HOST, ...args], CALL_MS); // never the host GH_HOST names
  if (r.status === 0) { try { return JSON.parse(r.stdout); } catch { /* not JSON */ } }
  throw unavailable();
}
const unavailable = () => Object.assign(new Error('report_unavailable'), { code: 'report_unavailable' });
/** `gh` held to this tick's time budget, and to the authorization as it stands right before each write (it can be revoked). */
const guarded = (gh, home) => {
  const end = Date.now() + DELIVERY_MS;
  return (args, timeout) => {
    const left = end - Date.now();
    if (left <= 0 || (args.includes('POST') && !reportingAuthorized(home))) return { status: 1, stdout: '' };
    return gh(args, Math.min(timeout, left));
  };
};
/** Every item of a list, one bounded call per page: a growing repository never outruns a single call's time limit. */
function pages(gh, path, enough = () => false) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const items = api(gh, [`${path}&page=${page}`]);
    if (!Array.isArray(items)) throw unavailable();
    all.push(...items);
    if (items.length < 100 || items.some(enough)) return all;
  }
}

/** Create or update the one issue of `d`; returns its number. */
async function file(gh, d, key, hooks) {
  const marked = (i) => !i.pull_request && Number.isSafeInteger(i.number) && String(i.body ?? '').includes(issueMark(d.id));
  // oldest first, ending at the first match: the earliest issue of a defect is the one kept
  const found = pages(gh, `repos/${FACTORY_REPO}/issues?state=all&sort=created&direction=asc&per_page=100`, marked).find(marked);
  if (!found) {
    const { title, body } = issueOf(d, key);
    const made = api(gh, ['--method', 'POST', `repos/${FACTORY_REPO}/issues`, '-f', `title=${title}`, '-f', `body=${body}`]);
    if (!Number.isSafeInteger(made?.number)) throw unavailable();
    await boundary(hooks, 'after-issue-created', {});
    return made.number;
  }
  const mark = evidenceMark(d.id, key, d.occurrences);
  const carries = (c) => String(c.body ?? '').includes(mark);
  const posted = carries(found) || pages(gh, `repos/${FACTORY_REPO}/issues/${found.number}/comments?per_page=100`, carries).some(carries);
  if (!posted) api(gh, ['--method', 'POST', `repos/${FACTORY_REPO}/issues/${found.number}/comments`, '-f', `body=${[mark, 'This defect occurred again.', '', evidence(d)].join('\n')}`]);
  return found.number;
}

/** Apply `change` to the record `id` under its journal lock; false when the journal is busy (the next tick repeats: markers dedupe). */
async function record(paths, waveId, id, change) {
  try { await withJournal(paths, waveId, async (J) => { const r = J.doc.defects?.[id]; if (r) { change(r); await J.commit(); } }); return true; }
  catch (e) { if (e.code === 'journal_busy') return false; throw e; }
}

/**
 * Send the first record wave `waveId` owes; true once one was attempted. The journal lock is never held across a GitHub call, so
 * reporting cannot make another supervisor command wait; a failed record is paced and does not block the others.
 */
async function deliverWave(stateDir, waveId, { gh, now, hooks }) {
  const paths = journalPaths(stateDir, waveId);
  for (const r of Object.values(readJournal(paths, waveId).defects ?? {})) {
    if (!owed(r) || waiting(r, now())) continue;
    const d = publishable(r);
    if (!d) continue; // not an allowlisted record: kept locally, never sent
    const key = r.report_key ?? randomBytes(6).toString('hex');
    if (!(await record(paths, waveId, r.id, (x) => { x.report_key = key; }))) return false; // before the effect: a repeat finds its own marker
    let number;
    try { number = await file(gh, d, key, hooks); }
    catch (e) {
      if (e.code !== 'report_unavailable') throw e;
      await record(paths, waveId, r.id, (x) => { x.report = { failures: (x.report?.failures ?? 0) + 1, last_at: now() }; });
      return true;
    }
    await record(paths, waveId, r.id, (x) => { Object.assign(x, { tracking: 'filed', issue_url: `https://${FACTORY_HOST}/${FACTORY_REPO}/issues/${number}`, reported: d.occurrences }); delete x.report; });
    return true;
  }
  return false;
}

/**
 * Deliver ONE report any wave journal under `stateDir` still owes (a finished or offline wave's report is picked up by a later tick
 * of any wave). Never throws and never changes a ticket (22.6): one record per tick bounds the time it adds.
 */
export async function deliverReports(stateDir, { gh, home, now = () => Date.now(), hooks } = {}) {
  if (!reportingAuthorized(home) || !existsSync(stateDir)) return;
  let lock;
  try { lock = await acquireLock({ lockFile: join(stateDir, 'factory-report.lock'), runId: 'factory-report' }); } catch { return; }
  const within = guarded(gh, home);
  try {
    for (const waveId of readdirSync(stateDir).sort()) {
      try { if (existsSync(journalPaths(stateDir, waveId).file) && (await deliverWave(stateDir, waveId, { gh: within, now, hooks }))) return; }
      catch (e) { if (e.simulatedCrash) throw e; /* an unreadable journal never stops the others */ }
    }
  } finally { await lock.release(); }
}
