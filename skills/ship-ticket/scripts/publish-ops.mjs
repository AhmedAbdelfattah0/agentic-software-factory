#!/usr/bin/env node
/**
 * PR-6a (S7b publication; CONSOLIDATED §7 P3, §7.2, §8 P3; TRACK-A "Reconciliation of uncertain operations"; DEBATE D-g): the
 * PUBLICATION operations of the supervisor's wave journal. A SHIP_READY ticket of a wave whose owner-approved manifest says
 * `publication: pull_request` gets, in order, three journal ops, each `intent -> direct-object probe -> conditional act ->
 * record`, op id `repo:ticket:op:generation` with generation `c<candidate_id>` (plus `.r<k>` after a proven nothing-ran):
 *
 *   commit  CREATE-OR-ADOPT (ASTF-153). When HEAD is on or descends from the recorded
 *           branch head and the work tree's candidate IS the reviewed X (and the live run state still proves it), the child makes the
 *           commit with plumbing and a compare-and-swap ref update (all pinned exclusions ride in it; the repository's own commit hooks run, never an amend). Otherwise it ADOPTS HEAD only when it is on the ticket branch, descends from the
 *           recorded branch head, the work tree has no delta outside S.pinned_exclusions, AND the engine's candidate id of that
 *           content (bindContent: baseCandidate) equals X; a different content is refused `publish_candidate_mismatch`. A work
 *           tree that is not X is `parked` (bounded waits): never committed.
 *   push    the exact commit OID to refs/heads/<branch> of the run's remote, after verifying the remote names the run's
 *           pinned repository identity (S.base.identity) and the local branch still is that OID. A plain NON-force (to the validated URL, ASTF-155)
 *           `git push <remote> <oid>:refs/heads/<branch>` (owner rule SKILL.md "Never force-push without explicit owner
 *           authority": no --force, no --force-with-lease, no `+` refspec). Probe = `git ls-remote <url> refs/heads/<branch>`
 *           (the exact ref line): the OID -> adopted; an ancestor of the OID -> a plain fast-forward push; another OID ->
 *           refused `push_requires_force`; absent -> act. Immediately before the act the child re-binds the content (HEAD ==
 *           OID, clean, candidate == X). Argv adds --no-follow-tags --recurse-submodules=no.
 *   pr      only after the push is recorded. Probe = `gh pr list --repo github.com/<o>/<r> --head <branch> --state all --json ...`;
 *           adopt ONLY the one PR of the same repository (not cross-repository), head ref, base, state OPEN and (recorded
 *           number or headRefOid == the pushed OID); several -> refused `pr_multiple_matches`; an OPEN same head/base PR
 *           on another head OID -> refused `pr_conflict_open`; none -> `gh pr create` once. A post-create list miss is NOT
 *           proof of non-creation: the op stays `ambiguous`.
 *           ASTF-156: a FOLLOW-UP candidate (a CI correction of this ticket) carries the ticket's recorded PR number and body digest:
 *           that PR is adopted on the pushed OID with its body updated (`gh pr edit --body-file`, after the act marker) only while the
 *           live body is the recorded one; a PR not OPEN is refused `pr_prior_not_open` and no second PR is created (successorPr).
 *           The commit and push specs carry the earlier pushed OID (`prior_oid`) for the follow-up commit's parent rule (ASTF-135).
 *
 * ACT / NOTHING-RAN / AMBIGUOUS. Every git/gh command runs in a DETACHED child (this file's CLI, launched by the supervisor's
 * launch protocol: pid, pgid, leader_start and the deadline persisted before the release byte), never under the journal lock.
 * The child FSYNCS an act marker (`<op>.act`) immediately before its one mutating command. Settlement reads the child's JSON
 * result and the marker, never an exit code alone:
 *   done | adopted              recorded (published)
 *   refused                     recorded; the ticket alone is Blocked naming the code
 *   not_applied, no marker      nothing ran (a probe failed before the act): the SAME op is re-armed and re-run next tick (counted)
 *   waiting | parked, no marker  a WAIT (the remote/GitHub unavailable before the act; no adoptable SHIP commit yet): never
 *                               counted or Blocked (owner D11); re-checked, the commit wait parks `no_progress` on a repeat
 *   no result,   no marker      nothing ran (killed before the act)
 *   ambiguous, or no result with the marker present   AMBIGUOUS: never replayed. READ-ONLY probe launches (`<op>.probe`,
 *                               `<gen>.p<k>`, one per tick, counted in `probes`: telemetry, D11); a direct-object match records it.
 *                               A refused probe Blocks the ticket alone (the op stays ambiguous); a Blocked ticket is never probed.
 *
 * EXACT HEAD (round 1). The engine binds the review PASS and the ship-ready gate to the candidate id (a digest of the changed
 * paths' content vs the pinned merge base). Under the journal lock the supervisor checks only engine state (owner_publish, X in
 * the latest PASS, the freeze, the local proof and SHIP_READY) and the journal; the commit child and again the push child
 * compute the candidate of the adopted commit's content with the engine's own helper and require X. The intents record the OID,
 * X and the ship-ready seq. A review bound to the commit OID itself is not built (PR-6b/D-b).
 * BLOCK ATOMICITY: a refused outcome is committed in the SAME journal write as its ticket-local Block.
 *
 * THREAT MODEL: accidental races and crashes among cooperating same-user processes; the journal and run files are same-user
 * trusted. Candidate-generated text (the PR title from the plan heading) is an argv element (`--title=<t>`) and the body a file
 * (`--body-file`): no shell anywhere. This module never merges, deploys or touches a tracker, and writes no authority event.
 *
 * CLI (the child; exit 0 with one JSON line on stdout, whatever the outcome): publish-ops.mjs run|probe --spec <file>
 */
import { headOid } from './engine-succession.mjs';
import { checkResults } from './engine-security-decl.mjs';
import { outcomeLines } from './engine-security-outcomes.mjs'; // ASTF-164
import { readFileSync, existsSync, openSync, writeSync, fsyncSync, closeSync, mkdirSync, writeFileSync, statSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { isEntrypoint } from './harness.mjs';
import { readRunState } from './engine-runtime.mjs'; // ASTF-131
import { authGit } from './engine-base.mjs';
import { remoteIdentity } from './remote-identity.mjs';
import { strictGithub } from './github-identity.mjs';
import { groupIdentity } from './engine-quiesce.mjs';
import { baseCandidate, baseTreeCandidate } from './engine-base-read.mjs';
import { opId } from './supervisor-journal.mjs';
import { opResult } from './engine-attempts.mjs';
import { planNarrativeDigest, proofShipBlock } from './engine-dag.mjs';
import { runStateEvents, RETIRED_AUTHORITY_EVENTS } from './run-state.mjs';
import { deviationReadiness, exactFor } from './engine-deviation.mjs'; // ASTF-133

export const PUBLISH_SCHEMA = 'ship-ticket-publish-v1';
export const PUBLISH_OPS = fileURLToPath(import.meta.url);
/** The persisted bound of one publication child (the sweep enforces it like every launch op). */
export const PUBLISH_BOUND_MS = 15 * 60 * 1000;
export const PR_FIELDS = 'number,state,headRefName,headRefOid,baseRefName,headRepository,headRepositoryOwner,isCrossRepository,url,body'; // body: ASTF-155 verification
/**
 * Owner D11: no count Blocks a publication op. A GENUINE launch failure (nothing ran: a child that never spawned, died before
 * the act or left no result) re-arms the SAME op, its consecutive count kept in `failures` (telemetry). `parked` (no adoptable
 * SHIP commit yet) and `waiting` (the remote or GitHub unavailable before the act) are re-checked, and the commit wait parks as
 * `no_progress` when the same cause repeats with nothing changed. Their count and first time are passive telemetry.
 */
const WAITS = new Set(['parked', 'waiting']);
/**
 * At most this many reported delta paths feed a wait's wake key. Beyond them a change is seen only when it also moves HEAD, the
 * branch ref or the index (a commit, checkout or `git add`); deleting or editing only a path past the first DELTA_MAX is not seen.
 */
const DELTA_MAX = 200;
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const CANDIDATE = /^[0-9a-f]{64}$/;
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const TITLE_MAX = 200;
const QUIESCE_WAIT_MS = 3000;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const eqi = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

// ---------------------------------------------------------------------------------------------------- pure

/**
 * The publication preconditions read from the engine state (in addition to `next` being owner_publish): the latest review
 * record is an original or confirmation PASS on candidate X, and the freeze, the local proof and SHIP_READY all name X.
 * -> { ok: true, candidate, ship_ready_seq } | { ok: false, reason }
 */
export function publishPreconditions(S, n) {
  const no = (reason) => ({ ok: false, reason });
  if (n?.code !== 'owner_publish') return no(`next is ${n?.code ?? n?.action ?? 'unknown'}, not owner_publish: SHIP_READY is not accepted for the current candidate`);
  const X = S?.ship_ready?.candidate_id;
  if (typeof X !== 'string' || !CANDIDATE.test(X)) return no('the engine state names no SHIP_READY candidate');
  const last = (S.review_chain ?? []).at(-1);
  if (!last || !['original', 'confirmation'].includes(last.kind) || last.outcome !== 'PASS') return no('the latest review record is not an original or confirmation PASS');
  if (last.candidate_id !== X) return no(`the latest review PASS is of ${last.candidate_id ?? 'no candidate'}, SHIP_READY of ${X}`);
  if (S.freeze?.candidate !== X) return no(`the freeze names ${S.freeze?.candidate ?? 'nothing'}, SHIP_READY ${X}`);
  if (S.local_proof?.candidate_id !== X) return no(`the local proof names ${S.local_proof?.candidate_id ?? 'nothing'}, SHIP_READY ${X}`);
  const dev = deviationReadiness(S); // ASTF-133: a deviation recorded after SHIP_READY stops delivery until it is reviewed (the record is kept)
  if (dev) return no(`${dev.code}: ${dev.reason}`);
  const okGate = (S.events ?? []).filter((e) => e?.type === 'GATE' && e.gate === 'ship-ready').at(-1);
  if (okGate && okGate.ok !== true) return no('the latest ship-ready gate decision refused');
  const blocked = proofShipBlock(S, X, okGate?.seq ?? S.ship_ready.seq); // B59 (ASTF-183): the proof must still hold at ship time
  if (blocked) return no(`${blocked} (B59)`);
  // ASTF-133 (BRD 7.4): an older engine (a run from before runtime pinning) may have accepted X under a waiver or a unit clear, now retired (the candidate field differs by event, so any retired line counts);
  // nobody can accept an unverified row, so that decision is never published (fail closed, no compat reading of the waiver)
  const retired = (l) => { try { const e = JSON.parse(l); return RETIRED_AUTHORITY_EVENTS.includes(e?.event); } catch { return false; } };
  if ((Array.isArray(S.authority?.trusted) ? S.authority.trusted : []).some(retired)) return no(`a retired waiver or unit-clear line is in the trusted record: a decision that an older engine may have accepted under it is never published (BRD 7.4)`);
  return { ok: true, candidate: X, ship_ready_seq: S.ship_ready.seq ?? null };
}

/**
 * Where the ticket publishes: the run's pinned base (S.base: remote NAME, repository identity on github.com, base ref) and the
 * merge base SHIP_READY recorded, plus the manifest branch. -> { ok: true, ... } | { ok: false, reason }
 */
export function publishTarget(S, t) {
  const no = (reason) => ({ ok: false, reason });
  // ASTF-155/152: a run without a pinned repository identity (the default config) publishes to the target the supervisor
  // resolved ONCE from the work tree and bound in the wave journal (supervisor.mjs bindPublishTarget); every child re-checks
  // that the remote still names that repository. The merge base is the one the run recorded (ASTF-125 proof inputs).
  if (!(isObj(S?.base) && typeof S.base.identity === 'string') && isObj(t?.publish_target)) {
    const P = t.publish_target;
    const g = strictGithub(`https://${P.identity}`);
    if (!g || g.slug !== String(P.identity).toLowerCase()) return no(`the bound publication identity ${JSON.stringify(P.identity)} is not a github.com repository`);
    if (typeof P.remote !== 'string' || !REMOTE_NAME.test(P.remote)) return no(`the bound remote ${JSON.stringify(P.remote)} is not a remote name`);
    if (typeof P.base !== 'string' || !BRANCH.test(P.base)) return no('the bound publication names no base branch');
    const mb = S?.ship_ready?.base?.merge_base ?? S?.freeze?.base?.merge_base ?? S?.local_proof?.inputs?.merge_base;
    if (typeof mb !== 'string' || !OID.test(mb)) return no('no merge base is recorded for SHIP_READY (the local proof records none)');
    if (typeof t?.branch !== 'string' || !BRANCH.test(t.branch) || t.branch === P.base) return no(`the ticket branch ${JSON.stringify(t?.branch)} is not a publishable branch`);
    return { ok: true, remote: P.remote, identity: g.slug, owner: g.owner, repo: g.repo, base: P.base, merge_base: mb, branch: t.branch };
  }
  const B = S?.base;
  if (!isObj(B) || typeof B.identity !== 'string') return no('the run has no pinned repository identity (S.base.identity): publication needs a repository-identity-bound run');
  const gh = strictGithub(`https://${B.identity}`);
  if (!gh || gh.slug !== B.identity.toLowerCase()) return no(`S.base.identity ${JSON.stringify(B.identity)} is not a github.com repository`);
  if (typeof B.remote !== 'string' || !REMOTE_NAME.test(B.remote)) return no(`S.base.remote ${JSON.stringify(B.remote)} is not a remote name`);
  if (typeof B.ref !== 'string' || !BRANCH.test(B.ref)) return no('S.base.ref names no base branch');
  const mb = S.ship_ready?.base?.merge_base ?? S.freeze?.base?.merge_base ?? B.merge_base;
  if (typeof mb !== 'string' || !OID.test(mb)) return no('no merge base is recorded for SHIP_READY');
  if (typeof t?.branch !== 'string' || !BRANCH.test(t.branch) || t.branch === B.ref) return no(`the ticket branch ${JSON.stringify(t?.branch)} is not a publishable branch`);
  return { ok: true, remote: B.remote, identity: gh.slug, owner: gh.owner, repo: gh.repo, base: B.ref, merge_base: mb, branch: t.branch };
}

/** The exact line of `ref` in `git ls-remote` output -> { state: 'present', oid } | { state: 'absent' } | { state: 'invalid' }. */
export function parseLsRemote(stdout, ref) {
  let found = null;
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line) continue;
    const m = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\t(\S+)$/.exec(line);
    if (!m) return { state: 'invalid' };
    if (m[2] !== ref) continue; // ls-remote patterns match path-component tails: only the exact ref counts
    if (found) return { state: 'invalid' };
    found = m[1];
  }
  return found ? { state: 'present', oid: found } : { state: 'absent' };
}

/**
 * Which listed PRs are THIS ticket's (pure; the gh list filter is never trusted): same repository (not cross-repository), head
 * ref, base and state OPEN, and headRefOid == the pushed OID (and, when a PR number was recorded, that number too).
 * -> { kind: 'one', pr } | { kind: 'many', prs } | { kind: 'conflict', prs } (an OPEN same head/base PR on another OID) | { kind: 'none' }
 */
export function matchPrs(prs, { owner, repo, head, base, oid, number = null }) {
  if (!Array.isArray(prs)) return { kind: 'none' };
  const same = prs.filter((p) => isObj(p) && p.headRefName === head && p.baseRefName === base && p.isCrossRepository === false
    && eqi(p.headRepositoryOwner?.login, owner) && eqi(p.headRepository?.name, repo) && Number.isSafeInteger(p.number));
  const open = same.filter((p) => p.state === 'OPEN');
  // the expected head OID is ALWAYS required: a recorded PR number alone never reconciles (R3 MAJOR); with a number, both must hold
  const mine = open.filter((p) => p.headRefOid === oid && (number === null || p.number === number));
  if (mine.length > 1) return { kind: 'many', prs: mine.map((p) => p.number) };
  if (mine.length === 1) return { kind: 'one', pr: { number: mine[0].number, url: typeof mine[0].url === 'string' ? mine[0].url : null } };
  if (open.length) return { kind: 'conflict', prs: open.map((p) => p.number) };
  return { kind: 'none' };
}

/** The PR/commit title from the plan's first `# ` heading: one line, control characters removed, at most TITLE_MAX. */
export function publishTitle(planText, key) {
  const h = /^# (.+)$/m.exec(String(planText ?? ''))?.[1] ?? '';
  // eslint-disable-next-line no-control-regex
  let title = h.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!title.includes(key)) title = title ? `${key}: ${title}` : key;
  return defuseClosingKeywords(title).slice(0, TITLE_MAX); // ASTF-155: a title can become merge-commit text
}

/** ASTF-155: at most this many characters of one plan section, and of the whole body (GitHub refuses a body over 65536). */
const SECTION_MAX = 4000;
export const BODY_MAX = 60000;
/**
 * Defuse every reference that could CLOSE or TRANSITION a ticket or issue when this text becomes PR, commit or merge-commit
 * text (ship.md "Complete the tracker item", ASTF-132: the PR closes nothing):
 *   - a GitHub closing keyword before an issue reference ("Fixes #12", "closes:#3", "resolves owner/repo#4", "fix https://github.com/o/r/issues/5");
 *   - a Jira Smart Commit command: any `#<word>` command (a workflow transition of any name, #comment, #time).
 * The keyword or `#` stays readable; a word inserted after it breaks the syntax.
 */
export const defuseClosingKeywords = (text) => String(text ?? '')
  .replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s*:?\s*)(?=(?:[\w.-]+\/[\w.-]+)?#\d|https?:\/\/\S+\/(?:issues|pull)\/\d)/gi, '$1 (reference only)$2')
  .replace(/(^|[^\w#&/])#([A-Za-z][\w-]*)/gm, '$1(command defused) $2');
/** Whether text carries a closing reference or a Smart Commit command (the commit check refuses such a SHIP commit message). */
export const hasClosingReference = (text) => defuseClosingKeywords(text) !== String(text ?? '');
/** The plan narrative: the RUN-STATE block (engine events) removed, so no event text is rendered as plan content. */
const narrativeOf = (planText) => {
  const t = String(planText ?? '').replace(/\r\n/g, '\n');
  const b = t.indexOf('<!-- RUN-STATE:BEGIN -->'), e = t.indexOf('<!-- RUN-STATE:END -->');
  return b >= 0 && e > b ? t.slice(0, b) + t.slice(e + '<!-- RUN-STATE:END -->'.length) : t;
};
/** The body of the plan's `## ` section whose title matches `re`, up to the next `#`/`##` heading OUTSIDE a code fence; '' when absent. */
export function planSection(planText, re) {
  const lines = narrativeOf(planText).split('\n');
  let fence = false, start = -1, end = lines.length;
  for (let k = 0; k < lines.length; k++) {
    if (/^\s*(```|~~~)/.test(lines[k])) { fence = !fence; continue; }
    if (fence) continue;
    if (start < 0) { if (/^##\s/.test(lines[k]) && re.test(lines[k].replace(/^##\s+/, ''))) start = k; continue; }
    if (/^##?\s/.test(lines[k])) { end = k; break; }
  }
  if (start < 0) return '';
  const body = lines.slice(start + 1, end).join('\n').trim();
  return body.length > SECTION_MAX ? `${body.slice(0, SECTION_MAX)}\n\n(truncated; the full section is in the approved plan)` : body;
}
const NR = '_not recorded_';
/** ASTF-155: every rendered list is capped so the required sections always fit (BODY_MAX is a last-resort bound only). */
const LIST_MAX = 100;
const OVERFLOW = Symbol('overflow'); // the cap marker is never a record value (a string record is rendered as a record)
const capList = (items) => (items.length > LIST_MAX ? [...items.slice(0, LIST_MAX), { [OVERFLOW]: items.length - LIST_MAX }] : items);
const overflowLine = (x) => `… and ${x[OVERFLOW]} more (the full list is in the run's records)`;
const isOverflow = (x) => isObj(x) && OVERFLOW in x;
const joinCapped = (items, sep) => items.map((x) => (isOverflow(x) ? overflowLine(x) : x)).join(sep);
// the plan template's own headings (plan.md: "## 1. What & why", "## 5. Risks & unknowns") first, then common synonyms
const OBJECTIVE = [/^(\d+\.\s*)?what\s*&\s*why\b/i, /^(\d+\.\s*)?(objective|goal|summary|problem)\b/i];
const LIMITS = [/^(\d+\.\s*)?risks?\s*&\s*unknowns\b/i, /^(\d+\.\s*)?(known\s+)?limitations?\b/i, /^(\d+\.\s*)?residuals?\b/i];
const firstSection = (planText, res) => { for (const re of res) { const x = planSection(planText, re); if (x) return x; } return ''; };
/** ASTF-169: the approved plan's objective as one short line for a report; null when the plan records none. */
export function planObjective(planText) {
  const line = firstSection(planText, OBJECTIVE).replace(/[`*_>#]/g, '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return !line ? null : line.length > 300 ? `${line.slice(0, 297)}...` : line;
}
/** The last line of every evidence body (publishBody); factoryEvidence requires the body to END with it. */
const FOOTER = 'Opened by the ship-ticket Factory. It never merges, deploys or changes a tracker item; the run\'s delivery choice decides the merge.';
/**
 * ASTF-155 (B32): the PR body, built ONLY from the approved plan (its narrative, RUN-STATE removed) and the engine's own records,
 * deterministic for one candidate (no clock, no host data), so a resumed publication re-creates the same bytes and the PR is
 * verified against them. Sections: objective, changes, verification, review, security, limitations. A missing source is printed
 * as not recorded, never as a pass. The whole body is defused of closing references and capped at BODY_MAX.
 */
export function publishBody(t, pre, target, S = {}, planText = '') {
  const X = pre.candidate;
  const out = [`Ticket ${t.key} (reference only: this PR closes no ticket), run ${t.run_id}.`, ''];
  const objective = firstSection(planText, OBJECTIVE);
  out.push('## Objective', '', objective || NR, '');
  // ASTF-133: recorded technical deviations (engine state) are listed apart from the approved write set they joined
  const devs = (Array.isArray(S.deviations) ? S.deviations : []).filter((d) => isObj(d) && typeof d.id === 'string');
  const added = exactFor({ nodes: isObj(S.nodes) ? S.nodes : {}, deviations: devs }); // ASTF-196: a planned path a deviation also names stays approved
  const writes = [...new Set(Object.values(isObj(S.nodes) ? S.nodes : {}).flatMap((n) => (Array.isArray(n?.writes) ? n.writes : [])).filter((w) => typeof w === 'string' && !added.has(w)))].sort();
  out.push('## Changes', '', `The reviewed candidate \`${X}\` on \`${target.branch}\` into \`${target.base}\` of ${target.identity}.`,
    writes.length ? `Approved write set: ${joinCapped(capList(writes.map((w) => `\`${w}\``)), ', ')}.` : `Approved write set: ${NR}.`, `Plan: \`${t.plan}\`.`);
  if (devs.length) {
    out.push('Technical deviations inside the approved objective (engine records; reviewed with the combined candidate):');
    for (const d of capList(devs)) out.push(isOverflow(d) ? `- ${overflowLine(d)}` : `- ${d.id} (${String(d.authorized_by ?? d.actor ?? 'actor not recorded')}): ${(Array.isArray(d.paths) && d.paths.length ? d.paths.map((p) => `\`${String(p)}\``).join(', ') : 'no new path')}${d.work ? `, corrective work ${String(d.work)}` : ''}${Array.isArray(d.replaces) && d.replaces.length ? `, replaces ${d.replaces.map(String).join(', ')}` : ''}. ${String(d.reason ?? '')}`);
  }
  // ship.md "the PR body lists the supporting and flagged paths": the PROVE event's scope record (RUN-STATE of the approved plan)
  const events = planText ? (() => { try { return runStateEvents(String(planText).replace(/\r\n/g, '\n')); } catch { return []; } })() : [];
  const scope = events.filter((e) => e?.event === 'PROVE' && e.run_id === t.run_id && isObj(e.scope)).at(-1)?.scope;
  if (scope) {
    const mat = Array.isArray(scope.material) ? scope.material.map((m) => (typeof m === 'string' ? m : `${String(m?.path ?? '?')}${m?.flag ? ` (${String(m.flag)})` : ''}`)) : [];
    out.push(`Scope check: ${String(scope.outcome ?? 'outcome not recorded')}${mat.length ? `; supporting and flagged paths: ${joinCapped(capList(mat.map((x) => `\`${x}\``)), ', ')}` : ''}.`);
  } else out.push(`Scope check (supporting and flagged paths): ${NR}.`);
  out.push('');
  const lp = S.local_proof;
  const cmds = lp?.candidate_id === X && Array.isArray(lp.commands) ? lp.commands : [];
  out.push('## Verification', '');
  if (!cmds.length) out.push(`Local proof of this candidate: ${NR}.`);
  else for (const c of capList(cmds)) if (isOverflow(c)) out.push(`- ${overflowLine(c)}`); else out.push(`- \`${String(c?.name ?? 'command')}\`: ${c?.result === 'pass' ? 'pass' : `**${String(c?.result ?? 'unknown')}**`}${Number.isInteger(c?.exit_code) ? ` (exit ${c.exit_code})` : ''}`);
  // ASTF-183: a proof of this candidate that failed before SHIP_READY stays visible with its diagnosis (append-only record)
  for (const f of capList((Array.isArray(S.proof_failures) ? S.proof_failures : []).filter((x) => x?.candidate_id === X))) {
    if (isOverflow(f)) { out.push(`- ${overflowLine(f)}`); continue; }
    const names = (Array.isArray(f.failed) ? f.failed : []).map((x) => `\`${String(x?.name ?? '?')}\` (${String(x?.class ?? 'unclassified')})`).join(', ') || 'unnamed';
    const dx = (Array.isArray(f.diagnoses) ? f.diagnoses : []).map((d) => String(d?.classification ?? 'undiagnosed')).join(', ');
    out.push(`- earlier failed proof ${String(f.id ?? '')} (${String(f.phase ?? 'unknown phase')}): ${names}; diagnosis: ${dx || 'none recorded'}${f.rerun ? '; re-run' : ''}`);
  }
  out.push(`SHIP_READY: engine seq ${pre.ship_ready_seq ?? NR}.`, '');
  const chain = Array.isArray(S.review_chain) ? S.review_chain : [];
  const rv = chain.filter((r) => ['original', 'confirmation'].includes(r?.kind) && r.outcome === 'PASS' && r.candidate_id === X).at(-1);
  const rounds = chain.filter((r) => ['original', 'confirmation'].includes(r?.kind) && r.outcome === 'FAIL').length;
  out.push('## Review', '', rv ? `${rv.kind} review PASS (${String(rv.review_execution ?? 'execution not recorded')}) of this candidate; earlier failed rounds: ${rounds}.` : `Review PASS of this candidate: ${NR}.`);
  // the original review record carries the second opinion's route (the review gate refuses a review without one) and its verdict
  // (ASTF-156; a record from before that has none). The findings of every recorded round, by disposition, with nothing claimed beyond the record.
  out.push(`Independent second opinion: ${rv?.second_opinion_route ? `route ${String(rv.second_opinion_route)}${rv.second_opinion_outcome ? `, ${String(rv.second_opinion_outcome)}` : ' (required by the review gate; verdict not recorded)'}` : NR}.`);
  const findings = chain.flatMap((r) => (Array.isArray(r?.findings) ? r.findings : []));
  if (findings.length) {
    const by = {};
    for (const f of findings) { const k = `${String(f?.severity ?? 'unknown')} ${String(f?.disposition ?? 'undisposed')}`; by[k] = (by[k] ?? 0) + 1; }
    out.push(`Findings across the review rounds: ${joinCapped(capList(Object.entries(by).sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${n} ${k}`)), ', ')}.`);
  }
  // ASTF-180 (BRD 13.12, 14.6): unrelated pre-existing problems a reviewer reported separately (the review record's reported_separately)
  const seen = new Set(), separate = chain.filter((r) => r?.kind === 'original').flatMap((r) => (Array.isArray(r.reported_separately) ? r.reported_separately : []))
    .filter((x) => isObj(x) && !seen.has(`${x.path}\n${x.reason}`) && seen.add(`${x.path}\n${x.reason}`));
  if (separate.length) {
    out.push('', 'Pre-existing problems reported separately (unrelated to this change and not findings against it; each needs its own follow-up item):');
    for (const x of capList(separate)) out.push(isOverflow(x) ? `- ${overflowLine(x)}` : `- \`${String(x.path).replace(/`/g, "'")}\`: ${String(x.reason)}`);
  }
  out.push('');
  const re = S.security?.reassessed;
  out.push('## Security', '', isObj(re) && re.candidate_id === X ? `Security reassessment of this candidate: ${String(re.outcome ?? 'outcome not recorded')}.` : `Security reassessment of this candidate: ${NR}.`);
  if (Array.isArray(S.ship_ready?.security_outcomes) && S.ship_ready.candidate_id === X) out.push(...outcomeLines(S.ship_ready.security_outcomes)); // ASTF-164 (BRD 14.8)
  // ship.md: "The PR body lists every applicable row that is not verified": every stage obligation deferred past this stage
  // (still open). ASTF-133 (BRD 7.4): no row is accepted unverified by a waiver, so there is no waived-rows line.
  const open = (Array.isArray(S.stage?.obligations) ? S.stage.obligations : []).filter((o) => o?.status === 'open');
  out.push(open.length ? `Open obligations deferred to a later stage: ${joinCapped(capList(open.map((o) => `${String(o.row ?? '?')} -> ${String(o.deferred_stage ?? '?')}`)), ', ')}.` : 'Open obligations deferred to a later stage: none recorded.', '');
  const limits = firstSection(planText, LIMITS);
  out.push('## Limitations', '', limits || `None stated in the plan (${NR}).`, '');
  out.push('---', FOOTER, '');
  // every section gets its own character budget, so a long record shortens ITS section and never removes another (the six
  // sections and the header always survive; BODY_MAX bounds the whole)
  const parts = [];
  let cur = [];
  for (const line of out) { if (/^## /.test(line) || line === '---') { parts.push(cur); cur = []; } cur.push(line); }
  parts.push(cur);
  // defuse FIRST (it lengthens text), then cap each section INCLUDING its notice: the final body is bounded by construction
  const NOTE = "\n\n(this section is truncated; the full record is in the run's engine state and the approved plan)\n";
  const budget = Math.floor((BODY_MAX - parts.length) / parts.length) - NOTE.length;
  const capped = parts.map((p) => { const txt = defuseClosingKeywords(p.join('\n')); return txt.length > budget ? `${txt.slice(0, budget)}${NOTE}` : txt; });
  return capped.join('\n');
}
/** ASTF-155: the digest a PR body is verified by. Only transport differences are normalized: CRLF and terminal newlines. */
export const bodyDigest = (text) => createHash('sha256').update(String(text ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '')).digest('hex');
/**
 * ASTF-173 (BRD 15.2, 15.6): the PR of a run taken over was opened by its author; the evidence body is placed BELOW this line and the
 * author's text above it is kept. Only the part below the line is the evidence a re-run verifies (and replaces), never the author's.
 */
export const EVIDENCE_MARK = "<!-- ship-ticket evidence: the text above this line is the author's and is kept -->";
const unix = (b) => String(b ?? '').replace(/\r\n/g, '\n');
/** The evidence part of a kept-author body (below the LAST mark), or null without one. */
export const evidenceOf = (body) => { const b = unix(body), i = b.lastIndexOf(EVIDENCE_MARK); return i < 0 ? null : b.slice(i + EVIDENCE_MARK.length).replace(/^\n+/, ''); };
/** The author's part of a body (above the FIRST mark; the whole body without one), trailing space trimmed. */
export const authorOf = (body) => { const b = unix(body), i = b.indexOf(EVIDENCE_MARK); return (i < 0 ? b : b.slice(0, i)).replace(/\s+$/, ''); };
/**
 * Whether an evidence part is one the Factory wrote for ticket `key` (publishBody's own header line and footer): a later take-over of
 * the same PR (a new wave, so no recorded digest) replaces it; anything else below the mark is not the Factory's and is never overwritten.
 */
export const factoryEvidence = (evidence, key) => typeof evidence === 'string' && typeof key === 'string'
  && evidence.startsWith(`Ticket ${key} (reference only: this PR closes no ticket), run `)
  && evidence.replace(/\r\n/g, '\n').trimEnd().endsWith(`\n---\n${FOOTER}`); // text appended after the footer is the user's
/** The kept-author body: the author's text, the mark, then the evidence. */
export const keptBody = (current, evidence) => `${authorOf(current) ? `${authorOf(current)}\n\n` : ''}${EVIDENCE_MARK}\n${evidence}`;

/** Paths of `git status --porcelain=v1 -z --untracked-files=all` output (renames give both paths). */
export function statusPaths(stdout) {
  const parts = String(stdout ?? '').split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    out.push(e.slice(3));
    if (/[RC]/.test(e.slice(0, 2))) { if (parts[i + 1]) out.push(parts[i + 1]); i++; }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------- local reads (child only)

/** An exclusion names an exact path or a directory (everything under it), as candidate-id.mjs reads `--exclude`. */
const excludedBy = (exclusions) => (p) => exclusions.some((e) => p === e || p.startsWith(String(e).replace(/\/$/, '') + '/'));

/**
 * Bounded LOCAL git reads (no network, no effect), run ONLY in the detached publication child, never under the journal lock:
 * HEAD, its tree and parents, the current branch and the work-tree delta outside the run's pinned exclusions.
 * -> { ok: true, head, tree, parents, on_branch, delta } | { ok: false, reason }
 */
export function headFacts(worktree, branch, exclusions = []) {
  const g = (args) => authGit(worktree, args, { timeout: 30000, env: CHILD_ENV() });
  const head = g(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.status !== 0) return { ok: false, reason: 'HEAD does not resolve to a commit' };
  const sym = g(['symbolic-ref', '-q', 'HEAD']);
  const tree = g(['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']);
  const par = g(['rev-list', '--parents', '-n', '1', 'HEAD']);
  const st = g(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (tree.status !== 0 || par.status !== 0 || st.status !== 0) return { ok: false, reason: 'git could not read the work tree' };
  const skip = excludedBy(exclusions);
  return { ok: true, head: head.stdout.trim(), tree: tree.stdout.trim(), parents: par.stdout.trim().split(/\s+/).slice(1),
    on_branch: sym.status === 0 && sym.stdout.trim() === `refs/heads/${branch}`, delta: statusPaths(st.stdout).filter((p) => !skip(p)) };
}

/** Check the whole unpublished ticket range. A safe tip message cannot hide a transition in an earlier commit. */
function historyRefusal(s, head, oid, facts) {
  const parent = shipParent(s);
  const anc = git(s.worktree, ['merge-base', '--is-ancestor', parent, head], 30000);
  if (anc.status === 1 || head === parent) return { outcome: oid ? 'refused' : 'parked', code: oid ? 'publish_head_moved' : 'commit_unrecognized',
    reason: `HEAD ${head} does not advance the recorded branch head ${parent}`, facts };
  if (anc.status !== 0) return { outcome: 'not_applied', code: 'ancestry_unreadable', reason: 'could not verify the ticket history' };
  const log = git(s.worktree, ['log', '--no-notes', '--no-show-signature', '-z', '--format=%B', `${parent}..${head}`], 30000);
  if (log.status !== 0 || !log.stdout) return { outcome: 'not_applied', code: 'head_unreadable', reason: 'could not read the ticket commit messages' };
  if (log.stdout.split('\0').some(hasClosingReference)) return { outcome: oid ? 'refused' : 'parked', code: 'commit_message_closes',
    reason: 'a ticket commit message carries a closing reference or a Smart Commit command', facts };
  return null;
}

/**
 * The CONTENT binding (round 1, Codex MAJOR): with HEAD == `oid` on the branch and no work-tree delta outside the pinned
 * exclusions, the work tree IS the commit's content on every candidate path, so the engine's own candidate id of it
 * (engine-base-read baseCandidate: candidate-id.mjs from the run's pinned merge base with S.pinned_exclusions; the same helper
 * PR-6b's merge check uses) is the commit's candidate. It must equal the reviewed X.
 * -> { ok: true, facts } | { ok: false, outcome, code, reason }
 */
export function bindContent(s, { oid = null } = {}) {
  const h = headFacts(s.worktree, s.branch, s.exclusions);
  if (!h.ok) return { ok: false, outcome: 'not_applied', code: 'head_unreadable', reason: h.reason };
  if (oid !== null && h.head !== oid) return { ok: false, outcome: 'refused', code: 'publish_head_moved', reason: `HEAD is ${h.head}, not the adopted ${oid}` };
  const facts = { delta: h.delta.slice(0, 200) }; // a parked wait's wake key watches these paths
  if (!h.on_branch) return { ok: false, outcome: oid ? 'refused' : 'parked', code: oid ? 'publish_head_moved' : 'publish_branch_mismatch', reason: `HEAD is not refs/heads/${s.branch}`, facts };
  // ASTF-173: the inherited, already published head of a run taken over IS the commit when nothing is left to commit (its content is
  // still bound to the reviewed candidate below); it was pushed by its author, so its parents and message are theirs, not checked here
  const asIs = typeof s.adopted_head === 'string' && h.head === s.adopted_head && !h.delta.length;
  if (!asIs && oid === null && h.head === shipParent(s)) return { ok: false, outcome: 'parked', code: 'awaiting_commit', reason: 'the SHIP commit does not exist yet and there is nothing to commit', facts };
  const badParent = asIs ? null : parentRefusal(s); // ASTF-135: a merge-commit parent is accepted only with exactly the merge base's tree
  if (badParent) return { ok: false, outcome: 'refused', code: 'publish_parent_unrecognized', reason: badParent, facts };
  if (h.delta.length) return { ok: false, outcome: oid ? 'refused' : 'parked', code: oid ? 'publish_head_moved' : 'awaiting_commit', reason: `uncommitted candidate paths: ${h.delta.slice(0, 5).join(', ')}`, facts };
  const history = asIs ? null : historyRefusal(s, h.head, oid, facts);
  if (history) return { ok: false, ...history };
  let c;
  try { c = baseCandidate(s.worktree, s.candidate_state, s.exclusions); } catch (e) { c = { reason: e.message }; }
  if (typeof c?.candidate_id !== 'string') return { ok: false, outcome: 'not_applied', code: 'candidate_unreadable', reason: String(c?.reason ?? 'unknown') };
  if (c.candidate_id !== s.candidate) return { ok: false, outcome: 'refused', code: 'publish_candidate_mismatch', reason: `the commit ${h.head} has candidate ${c.candidate_id}, the reviewed candidate is ${s.candidate}: unreviewed content is never published` };
  // ASTF-159: the work tree being the candidate is not enough: the STORED tree must check out to it (a clean filter can store other bytes
  // while `git status` stays clean), whoever made the commit
  let ts;
  try { ts = baseTreeCandidate(s.worktree, s.candidate_state, s.exclusions, h.tree); } catch (e) { ts = { reason: e.message }; }
  if (ts?.candidate_id !== s.candidate) return { ok: false, outcome: 'refused', code: 'publish_candidate_mismatch', reason: `the tree of commit ${h.head} checks out to candidate ${ts?.candidate_id ?? `unreadable (${String(ts?.reason ?? '').slice(0, 200)})`}, the reviewed candidate is ${s.candidate}: a clean filter or attribute stores other bytes than were reviewed` };
  const drift = attributeDrift(s, h.tree); // an unchanged file's checkout is not in the candidate: checked for a commit made by anyone
  if (drift) return { ok: false, outcome: oid ? 'refused' : 'parked', code: 'commit_tree_mismatch', reason: drift, facts };
  return { ok: true, facts: { commit: h.head, tree: h.tree, parent: h.parents[0], candidate: c.candidate_id, ...(asIs ? { inherited: true } : {}) } };
}

// ---------------------------------------------------------------------------------------------------- supervisor side

/**
 * The generation of publication op `op` at `base`. Every proven-no-effect retry (a wait, or a launch that left no result and no
 * act marker) re-runs the SAME op (R3: one record per op), so the base generation is the op; `.r<k>` follows only a recorded
 * `nothing_ran` (an older journal, where it was written together with a ticket-local Block).
 */
function publishGen(J, repo, key, op, base) {
  for (let k = 0; ; k++) {
    const gen = k ? `${base}.r${k}` : base;
    if (J.op(opId(repo, key, op, gen))?.result?.outcome !== 'nothing_ran') return { gen };
  }
}

/** A publication op re-armed by a wait or a proven-no-effect launch failure: at intent, no pid (re-run under the SAME id). */
const isWaiting = (o) => Boolean(o && o.state === 'intent' && !o.pid && (o.wait || o.failures));

/**
 * A publication launch that PROVABLY had no effect (no result and no act marker, never released, or never spawned): the SAME op is
 * re-armed with its CONSECUTIVE failure count in the record (a later wait or success clears it), and the next tick re-runs it
 * (one launch per tick). D11: the count is telemetry and never Blocks; the same op id and the act marker prevent a replay.
 */
export async function publishLaunchFailed(J, o, cause, reason = null) {
  return J.rearm(o.op_id, { failures: (o.failures ?? 0) + 1, last_failure: cause, ...(reason ? { last_failure_reason: reason } : {}) }, 'after-failure-record');
}

/**
 * The O(1)-ish wake key of a ticket work tree, from plain file reads (no git process): HEAD, the branch ref and the index size
 * and mtime (a commit, amend, checkout or `git add`), plus the existence, size and mtime of each `paths` entry (the delta the
 * commit check reported: removing or editing a stray file changes it). Used ONLY to end a no-progress park.
 */
export function wakeKey(worktree, paths = []) {
  const read = (f) => { try { return readFileSync(f, 'utf8').trim(); } catch { return null; } };
  const stat = (f) => { try { const st = statSync(f); return `${st.size}:${st.mtimeMs}`; } catch { return '-'; } };
  try {
    const dotgit = join(worktree, '.git');
    const text = read(dotgit);
    const gitdir = text?.startsWith('gitdir: ') ? resolve(worktree, text.slice(8)) : dotgit;
    const common = read(join(gitdir, 'commondir'));
    const cdir = common ? resolve(gitdir, common) : gitdir;
    const head = read(join(gitdir, 'HEAD'));
    const ref = head?.startsWith('ref: ') ? head.slice(5) : null;
    const refVal = ref ? (read(join(cdir, ref)) ?? (read(join(cdir, 'packed-refs')) ?? '').split('\n').find((l) => l.endsWith(` ${ref}`)) ?? null) : null;
    const files = paths.slice(0, DELTA_MAX).map((p) => `${p}=${stat(join(worktree, p))}`);
    return createHash('sha256').update(JSON.stringify([head, refVal, stat(join(gitdir, 'index')), files])).digest('hex').slice(0, 16);
  } catch { return null; }
}
const waitKey = (cause, seq, worktree, delta) => { const w = wakeKey(worktree, delta); return w === null ? null : `${cause}|${seq}|${w}`; };
const seqOfS = (S) => (Number.isSafeInteger(S?.seq) ? S.seq : S?.events?.at(-1)?.seq ?? 0);

/** Set the ticket-local Block in the journal document WITHOUT committing: the caller's next commit persists it together with the op outcome. */
function blockIn(J, ticket, code, reason, extra = {}) {
  if (!J.doc.blocked[ticket]) J.doc.blocked[ticket] = { code, reason, ...extra };
}

/**
 * One publication step of a SHIP_READY ticket (called from the supervisor's owner_publish branch, for a batch of one or of N,
 * under the journal lock). Under
 * the lock it reads ONLY the journal and the engine state already read; every git/gh command (the commit check included) is a
 * detached launch. At most one new op per call. `sup` = the supervisor's launch protocol { launch, opFiles }.
 */
export async function publishStep(J, ctx, t, S, n, sup) {
  // the engine state read for this step is the PUBLISHED run's (state lookup is by ticket; a later run is another publication)
  if (typeof t?.run_id === 'string' && S?.run_id !== t.run_id) return { parked: 'publish_run_mismatch', reason: `the engine state is run ${JSON.stringify(S?.run_id ?? null)}, the publication is run ${t.run_id}` };
  const pre = publishPreconditions(S, n);
  // B59 (ASTF-183): every precondition here mirrors what `next` (engine-accepted.mjs) itself requires for owner_publish (the review
  // PASS and freeze on X, the accepted ship-ready decision, a proof of X that still holds). `next` is fresh this tick and said
  // owner_publish, so a refusal from the snapshot read BEFORE it means a gate ran between the two reads: re-checked next tick
  // (parked), never a journal Block. Only a refusal of the step itself (next is not owner_publish) blocks.
  if (!pre.ok && n?.code === 'owner_publish') return { parked: 'snapshot_moved', reason: pre.reason };
  if (!pre.ok) return { blocked: await J.block(t.key, 'publish_preconditions_unmet', `no publication: ${pre.reason}`) };
  const target = publishTarget(S, t);
  if (!target.ok) return { blocked: await J.block(t.key, 'publish_target_unbound', target.reason) };
  // ASTF-135: keyed by the succession generation too: a routine base move keeps the candidate id (the same delta on a new base), so
  // without it the earlier generation's recorded commit, push and PR would be handed over again for a SHIP_READY that no longer holds
  const g0 = Number.isSafeInteger(S.succession?.g) ? S.succession.g : 0;
  const repo = ctx.repo(t), gen = `c${pre.candidate}${g0 > 0 ? `.g${g0}` : ''}`;
  const cur = (op) => { const g = publishGen(J, repo, t.key, op, gen); return { g, prior: J.op(opId(repo, t.key, op, g.gen)) }; };
  // passive telemetry of a wait or of consecutive launch failures, from the ONE record of the waiting op
  const telemetry = (o) => ({ ...(o?.wait ? { waits: { count: o.wait.count, cause: o.wait.cause, since: o.wait.since, last: o.wait.last_at } } : {}),
    ...(o?.failures ? { launch_failures: { count: o.failures, last: o.last_failure ?? null } } : {}) });
  // the content binding every child re-checks: the engine's candidate inputs (pinned merge base, S.pinned_exclusions only)
  // ASTF-135: after a base move of a branch that already carried commits, the branch head is the generation's merge commit (its tree IS
  // the merge base's): the SHIP commit sits on it, so the branch stays a fast-forward of what was pushed. Every child re-checks it.
  const genHead = (S.succession?.generations ?? []).at(-1)?.git?.new_head;
  // ASTF-156: the publication of an EARLIER candidate or generation of this ticket: its pushed OID is the branch head a follow-up commit
  // sits on (fast-forward, never a force) and its PR is the one this publication updates (never a second PR)
  const priorOf = (op) => Object.values(J.doc.ops).filter((o) => o.ticket === t.key && o.op === op && o.spec_kind === 'publish' && !o.probe_of && o.state === 'recorded'
    && o.result?.outcome === 'published' && o.gen !== gen && !o.gen.startsWith(`${gen}.`)).at(-1)?.result ?? null;
  const priorPush = priorOf('push'), priorPr = priorOf('pr');
  const pushedBefore = OID.test(priorPush?.oid ?? '') ? priorPush.oid : null;
  // a base move made AFTER that push has its own head (which carries it); otherwise the pushed commit is the branch head
  const moved = typeof genHead === 'string' && OID.test(genHead) ? genHead : null;
  const anc = pushedBefore && moved ? git(t.worktree, ['merge-base', '--is-ancestor', moved, pushedBefore], 30000) : null;
  const after = anc ? anc.status : null; // null with `anc`: git timed out or was killed
  // only Git's own yes or no decides: an unreadable ancestry creates no op (its spec would keep a guessed parent for good)
  if (anc && after !== 0 && after !== 1) return { parked: 'ancestry_unreadable', reason: `git merge-base --is-ancestor exit ${after}` };
  // ASTF-173: a run taken over publishes on the branch head it inherited (already pushed, its one open PR's head): hand commits stay
  // ancestors of what is published, and with nothing published or moved since, that head is the SHIP commit's parent (or the commit itself)
  const taken = J.doc.adopted?.[t.key];
  const heldHead = typeof taken?.head === 'string' && OID.test(taken.head) && taken.head !== target.merge_base ? taken.head : null;
  const since = pushedBefore && (!moved || after === 0) ? pushedBefore : moved;
  const head = since && since !== target.merge_base ? since : heldHead;
  const bind = { worktree: t.worktree, ticket: t.key, branch: target.branch, merge_base: target.merge_base, candidate: pre.candidate,
    ...(head && head !== target.merge_base ? { parent: head, ...(head === pushedBefore ? { prior_oid: head } : {}) } : {}), ...(heldHead ? { adopted_head: heldHead } : {}),
    base_ref: target.base, // ASTF-135: every child re-reads the base before each remote write (a moved base never gets published on)
    exclusions: Array.isArray(S.pinned_exclusions) ? S.pinned_exclusions : [],
    candidate_state: { config: { pinnedBase: S.config?.pinnedBase, base: S.config?.base }, base: S.base } };
  // a new op, or the SAME op again after a wait (launch acts on an existing op at intent with no pid: same id, same files)
  const go = (op, g, spec, body) => sup.launch(J, ctx, t, { op, gen: g.gen, bound: PUBLISH_BOUND_MS, publish: { mode: 'run', spec, ...(body !== undefined ? { body } : {}) } });
  const step = async (op, g, prior, spec, body) => ({ publishing: await go(op, g, spec, body), ...telemetry(prior) });

  // 1. commit: the child CREATES the SHIP commit when the work tree IS the reviewed candidate (ASTF-153), else adopts or parks (HEAD on the branch, recorded ancestry, clean, candidate == X)
  let { g, prior } = cur('commit');
  if (!prior || isWaiting(prior)) {
    // the existing no-progress rule, never a count: the same parked cause on the last two checks with the engine seq and the
    // work tree's wake key (HEAD, ref, index and the reported delta paths) unchanged since -> PARKED no_progress: no child, no
    // journal write, until the engine state or the work tree moves
    const w = prior?.wait;
    if (w?.kind === 'parked') {
      const key = waitKey(w.cause, seqOfS(S), t.worktree, w.delta ?? []);
      if (key !== null && w.keys?.[0] === key && w.keys?.[1] === key) return { parked: 'no_progress', cause: w.cause, ...telemetry(prior) };
    }
    return step('commit', g, prior, { op: 'commit', ...bind, message: approvedPlan(t, S).title });
  }
  if (prior.result?.outcome !== 'published') return { parked: 'commit_not_recorded', op_id: prior.op_id };
  const commit = prior.result.commit;

  // 2. push the exact OID (non-force); the child re-binds the content to X immediately before the act
  ({ g, prior } = cur('push'));
  if (isWaiting(prior) && prior.wait?.cause === 'publish_history_unverified' && verifiedScanHead(S) !== commit) {
    // Reprove the recorded range once it exists. A branch that moved again goes through the push child's normal OID refusal.
    if (S.security_checks !== 1 || S.local_proof?.inputs?.head === commit) return { parked: prior.wait.cause, reason: prior.wait.reason };
    if (headOid(t.worktree) === commit) return { reprove: true };
  }
  if (!prior || isWaiting(prior)) return step('push', g, prior, { op: 'push', ...bind, remote: target.remote, identity: target.identity, oid: commit, ship_ready_seq: pre.ship_ready_seq });
  if (prior.result?.outcome !== 'published') return { parked: 'push_not_recorded', op_id: prior.op_id };
  const pushed = prior.result.oid;

  // 3. the PR (only after the push is recorded)
  ({ g, prior } = cur('pr'));
  if (!prior || isWaiting(prior)) {
    // ASTF-155: the plan text is rendered only when it IS the approved plan (its narrative digest equals the run's plan_digest);
    // any other bytes leave the title the key alone and the plan sections not recorded, never another plan's words
    const { title, planText } = approvedPlan(t, S);
    // the body is deterministic for this candidate (a re-run rebuilds the same bytes) and its digest is in the intent: the PR
    // is adopted or recorded only when its body is this one (ASTF-155 "verified body")
    const body = publishBody(t, pre, target, S, planText);
    const prevPr = priorPr ?? (Number.isSafeInteger(taken?.pr) ? { number: taken.pr, body_sha256: null } : null);
    return step('pr', g, prior, { op: 'pr', worktree: t.worktree, ticket: t.key, remote: target.remote, identity: target.identity, owner: target.owner, repo: target.repo,
      branch: target.branch, base: target.base, oid: pushed, candidate: pre.candidate, title, body_sha256: bodyDigest(body),
      base_ref: target.base, merge_base: target.merge_base,
      // the recorded PR number alone makes this a follow-up (never a create); without its recorded body digest the body is never edited
      ...(Number.isSafeInteger(prevPr?.number) ? { prior_number: prevPr.number, prior_body_sha256: typeof prevPr.body_sha256 === 'string' ? prevPr.body_sha256 : null } : {}),
      // ASTF-173: the inherited PR of a run taken over is THE PR (its body as read at the take-over is the recorded one); its author's text is kept
      ...(Number.isSafeInteger(taken?.pr) ? { keep_author: true } : {}) }, body);
  }
  if (prior.result?.outcome !== 'published') return { parked: 'pr_not_recorded', op_id: prior.op_id };
  // published: the record is handed to the merge step (PR-6b merge-ops.mjs mergeStep), which writes the ship-ready record with it
  return { published: { candidate: pre.candidate, commit, pushed: { remote: target.remote, ref: `refs/heads/${target.branch}`, oid: pushed },
    pr: { repo: `${target.owner}/${target.repo}`, number: prior.result.number, url: prior.result.url ?? null, base: target.base } } };
}

function readOut(file) {
  try {
    const text = readFileSync(file, 'utf8').trim().split('\n').at(-1);
    const v = JSON.parse(text);
    return isObj(v) && v.schema === PUBLISH_SCHEMA && typeof v.outcome === 'string' ? v : null;
  } catch { return null; }
}
function readJson(file) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } }

/** One inconclusive probe of op `o`, counted (D11: telemetry, never a Block), in one journal commit. */
async function probeOnce(J, o, note) {
  const x = J.doc.ops[o.op_id];
  x.probes = (x.probes ?? 0) + 1;
  x.last_probe = note;
  await J.commit('after-probe-record');
  return x;
}

/**
 * Settle one live publication op (every tick, before any new effect). The ONE classifier of publication results: the child's
 * JSON result plus the act marker, never an exit code alone. A probe op only records what it saw; its ambiguous parent decides.
 */
export async function settlePublish(J, ctx, o, sup) {
  const { deps } = ctx;
  if (o.mode === 'record') return o.state === 'intent' ? J.move(o.op_id, 'recorded', { result: { outcome: 'nothing_ran', cause: 'interrupted before its record' } }) : o;
  if (o.state === 'ambiguous') return o.probe_of ? o : reprobe(J, ctx, o, sup);
  // never released: nothing ran. Recorded (not re-acted here), so the next tick re-checks every precondition before a retry.
  // a WAITING op (re-armed) is re-run by publishStep, which re-checks every precondition first
  if (o.state === 'intent' && !o.pid) {
    if (isWaiting(o)) return o;
    // a probe op that never ran is one inconclusive probe of its ambiguous parent (its parent probes again next tick)
    return o.probe_of ? J.move(o.op_id, 'recorded', { result: { outcome: 'nothing_ran', cause: 'never_released' } }) : publishLaunchFailed(J, o, 'never_released');
  }
  let leftover = {};
  const { env } = (deps.opResult ?? opResult)(o); // D10 (RCA-D10-ROUND2): the one owner of a launch op's result
  if (env) {
    for (const until = performance.now() + QUIESCE_WAIT_MS; o.pgid && deps.isAlive(o.pgid) !== false && performance.now() < until;) await delay(50);
    // ASTF-168: the command's own conclusive success (or a read-only probe's answer) is not held by a process it left behind
    // (D10: noted, never signalled)
    if (o.pgid && deps.isAlive(o.pgid) !== false) {
      const left = readOut(o.files.out);
      if (!(o.probe_of ? left : ['done', 'adopted'].includes(left?.outcome))) return probeOnce(J, o, 'envelope written but its process group is still alive'); // re-probed next tick
      leftover = { leftover_process: { pgid: o.pgid } };
    }
  } else {
    const id = groupIdentity({ pgid: o.pgid, leader_start: o.leader_start }, deps.isAlive);
    if (id === 'verified') return o; // still running; the sweep enforces its bound
    if (id !== 'gone') return probeOnce(J, o, `group identity ${id}: neither verified running nor proven gone`); // re-probed next tick
    // D10 (round 4): a group proven gone continues to the op's own record (`.out`) below, the same as the envelope path;
    // nothing is classified from the envelope here, so a leader reaped between the two reads loses nothing.
  }
  const out = readOut(o.files.out);
  const marker = existsSync(o.files.act);
  if (o.probe_of) return J.move(o.op_id, 'recorded', { result: out ? { outcome: out.outcome, code: out.code ?? null, facts: out.facts ?? {}, ...leftover } : { outcome: 'lost' } });
  if (out && ['done', 'adopted'].includes(out.outcome))
    return J.move(o.op_id, 'recorded', { result: { outcome: 'published', how: out.outcome, ...(out.facts ?? {}), ...leftover } }, o.op === 'commit' ? 'after-commit-record' : undefined);
  if (out?.outcome === 'refused') { // the outcome and the ticket-local Block are ONE commit
    blockIn(J, o.ticket, out.code ?? 'publish_refused', `${o.op_id}: ${out.reason ?? out.code}`, { op_id: o.op_id });
    return J.move(o.op_id, 'recorded', { result: { outcome: 'refused', code: out.code, reason: out.reason ?? null } }, 'after-publish-refused');
  }
  // a WAIT (never counted, D11): the SAME op is re-armed (one record per wait state, RCA round 2); count/since/last_at are passive
  // telemetry; `keys` (cause | engine seq | wake key) of the last two checks drive the no-progress park of a commit wait
  if (!marker && WAITS.has(out?.outcome)) {
    const t = ctx.ticket(o.ticket);
    const prev = o.wait ?? null, now = new Date().toISOString();
    const delta = Array.isArray(out.facts?.delta) ? out.facts.delta.filter((p) => typeof p === 'string').slice(0, DELTA_MAX) : [];
    const key = out.outcome === 'parked' && t ? waitKey(out.code ?? null, seqOfS(deps.readState(t)), t.worktree, delta) : null;
    return J.rearm(o.op_id, { failures: 0, wait: { kind: out.outcome, cause: out.code ?? null, reason: out.reason ?? null, count: (prev?.count ?? 0) + 1,
      since: prev?.since ?? now, last_at: now, delta, keys: [prev?.keys?.[1] ?? null, key] } }, 'after-wait-record');
  }
  if (!marker && (!out || out.outcome === 'not_applied')) return publishLaunchFailed(J, o, out?.code ?? 'no_result', out?.reason ?? null);
  return J.move(o.op_id, 'ambiguous', { why: out?.reason ?? 'the act started (marker present) and left no conclusive result', ...(out?.facts ? { facts: out.facts } : {}) });
}

/**
 * One read-only re-probe of an ambiguous publication op per tick: a direct-object match records it; otherwise it is counted
 * (D11: telemetry, never a Block) and probed again next tick. A Blocked ticket gets no new probe (a recorded verdict is still read).
 */
async function reprobe(J, ctx, o, sup) {
  const t = ctx.ticket(o.ticket);
  if (!t) return o;
  const gen = `${o.gen}.p${(o.probes ?? 0) + 1}`;
  const p = J.op(opId(ctx.repo(t), t.key, `${o.op}.probe`, gen));
  if (!p) {
    // nothing new executes for a Blocked ticket (G3), not even a read-only probe; an already-recorded verdict is still read below
    if (J.doc.blocked[o.ticket]) return o;
    await sup.launch(J, ctx, t, { op: `${o.op}.probe`, gen, bound: PUBLISH_BOUND_MS, publish: { mode: 'probe', spec: o.publish_spec, probe_of: o.op_id } });
    return J.op(o.op_id);
  }
  if (p.state !== 'recorded') return o;
  const r = p.result ?? {};
  if (r.outcome === 'match') return J.move(o.op_id, 'recorded', { result: { outcome: 'published', how: 'probe', via: p.op_id, ...(r.facts ?? {}) } });
  // ASTF-156: the follow-up body edit proven not applied: this attempt is closed and the next generation makes the (guarded) edit
  // ONE remade attempt: an edit that again leaves the old body (refused by the host) stays ambiguous, probed and reported, never rewritten
  if (r.outcome === 'unapplied' && !/\.r\d+$/.test(o.op_id)) return J.move(o.op_id, 'recorded', { result: { outcome: 'nothing_ran', via: p.op_id } });
  if (r.outcome === 'refused') { // a refusal, not a count: the probe and the Block in ONE commit; the op stays ambiguous
    blockIn(J, o.ticket, r.code ?? 'publish_refused', `${o.op_id} stays ambiguous: its probe ${p.op_id} refused ${r.code}`, { op_id: o.op_id });
    return probeOnce(J, o, `${p.op_id}: refused ${r.code}`);
  }
  return probeOnce(J, o, `probe ${p.op_id}: ${r.outcome}`);
}

/** The intent fields and files of a publication launch op (called by the supervisor's launch at intent). */
export function publishIntent(files, publish) {
  mkdirSync(dirname(files.spec), { recursive: true });
  // the probe of an ambiguous op reads THAT op's marker and created-number files: its spec keeps them
  const spec = publish.probe_of ? publish.spec : { ...publish.spec, act_file: files.act, created_file: files.created,
    ...(publish.body !== undefined ? { body_file: files.body } : {}) };
  if (publish.body !== undefined) writeFileSync(files.body, publish.body, { mode: 0o600 });
  writeFileSync(files.spec, JSON.stringify(spec), { mode: 0o600 }); // the child's copy; the journal record below is the identity of record
  // the FULL identity is in the intent record itself (repo, remote, ref, OID, base, title, candidate), committed before the act
  return { spec_kind: 'publish', mode: publish.mode, publish_spec: spec, ...(publish.probe_of ? { probe_of: publish.probe_of } : {}), ...(publish.wake !== undefined ? { wake: publish.wake } : {}) };
}

/** The launch spec of a publication child (no host admission: git/gh are light ops). */
export const publishCommand = (mode, specFile) => ({ file: process.execPath, args: [PUBLISH_OPS, mode, '--spec', specFile], shell: false });

// ---------------------------------------------------------------------------------------------------- the child

const CHILD_ENV = () => scrubbedGitEnv({ GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GIT_OPTIONAL_LOCKS: '0' }); // ASTF-192: git and gh children

/** Durable act marker: created exclusively and fsynced (file and directory) BEFORE the one mutating command. */
function writeDurable(file, value) {
  const fd = openSync(file, 'wx', 0o600);
  try { writeSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  try { const d = openSync(dirname(file), 'r'); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* directory fsync unsupported */ }
}

function gh(args, cwd, timeout = 120000) {
  const r = spawnSync('gh', args, { cwd, env: CHILD_ENV(), encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  return { status: r.status, stdout: r.stdout ?? '', stderr: (r.stderr ?? '').slice(0, 2000), error: r.error?.code ?? null };
}
const git = (cwd, args, timeout = 60000) => authGit(cwd, args, { timeout, env: CHILD_ENV() });

/** The remote is the run's repository (strict github.com parse of its one URL; a push URL of another repository is refused). */
function checkRemote(s) {
  if (!REMOTE_NAME.test(s.remote ?? '')) return { ok: false, code: 'publish_remote_unsupported', reason: `remote ${JSON.stringify(s.remote)} is not a remote name` };
  const r = remoteIdentity(s.worktree, s.remote);
  if (!r.ok) return { ok: false, code: 'publish_identity_mismatch', reason: r.reasons?.[0] ?? r.code };
  const slug = strictGithub(r.identity?.url ?? '')?.slug;
  if (slug !== s.identity) return { ok: false, code: 'publish_identity_mismatch', reason: `remote ${s.remote} names ${slug ?? 'no github.com repository'}, the run is bound to ${s.identity}` };
  // ASTF-155 (Codex R3 #3): the URL whose identity was just checked is THE destination (one config read, never a second)
  if (typeof r.identity?.url !== 'string' || r.identity.url.startsWith('-')) return { ok: false, code: 'publish_identity_mismatch', reason: `remote ${s.remote} has no usable URL` };
  return { ok: true, url: r.identity.url };
}

function remoteRef(s, url) {
  const ref = `refs/heads/${s.branch}`;
  const r = git(s.worktree, ['ls-remote', '--', url, ref]);
  if (r.status !== 0) return { state: 'unavailable' };
  return parseLsRemote(r.stdout, ref);
}

/**
 * ASTF-135: the remote base is read again right before each remote write (push, PR create or edit). Moved from the
 * run's merge base, or unreadable -> a no-effect WAIT (no act marker): the supervisor's base re-validation recovers the drift first.
 */
function baseWait(s, url) {
  if (typeof s.base_ref !== 'string') return null;
  const ref = `refs/heads/${s.base_ref}`;
  const r = git(s.worktree, ['ls-remote', '--', url, ref]);
  const p = r.status === 0 ? parseLsRemote(r.stdout, ref) : { state: 'unavailable' };
  if (p.state !== 'present') return { outcome: 'waiting', code: 'base_unreadable', reason: `the base ${s.base_ref} could not be read before the write (${p.state})` };
  return p.oid === s.merge_base ? null : { outcome: 'waiting', code: 'base_moved', reason: `the base ${s.base_ref} is at ${p.oid}, the run is on ${s.merge_base}: the run follows it before anything is written` };
}

function pushChild(mode, s) {
  const rc = checkRemote(s);
  if (!rc.ok) return mode === 'probe' ? { outcome: 'inconclusive', code: rc.code } : { outcome: 'refused', code: rc.code, reason: rc.reason };
  if (mode === 'probe') {
    const p = remoteRef(s, rc.url);
    return p.state === 'present' && p.oid === s.oid ? { outcome: 'match', facts: { oid: s.oid } } : { outcome: p.state === 'absent' ? 'absent' : 'inconclusive', facts: { remote: p } };
  }
  const local = git(s.worktree, ['rev-parse', '--verify', '--quiet', `refs/heads/${s.branch}^{commit}`], 30000);
  if (local.status !== 0 || local.stdout.trim() !== s.oid) return { outcome: 'refused', code: 'publish_head_moved', reason: `refs/heads/${s.branch} is not ${s.oid}` };
  // round 1: the content of the commit about to be pushed is re-bound to the reviewed candidate X right before the act
  const b = bindContent(s, { oid: s.oid });
  if (!b.ok) return { outcome: b.outcome, code: b.code, reason: b.reason };
  const before = remoteRef(s, rc.url);
  if (before.state === 'present' && before.oid === s.oid) return { outcome: 'adopted', facts: { oid: s.oid } };
  if (before.state === 'present') {
    // a remote branch at an ANCESTOR of the OID is a plain fast-forward (still no force); anything else is refused
    const anc = git(s.worktree, ['merge-base', '--is-ancestor', before.oid, s.oid], 30000);
    // every ancestor of the OID is a local object, so a remote OID missing locally is not an ancestor either
    const known = anc.status === 0 || anc.status === 1 || git(s.worktree, ['cat-file', '-e', `${before.oid}^{commit}`], 30000).status === 0;
    if (anc.status === 1 || !known) return { outcome: 'refused', code: 'push_requires_force', reason: `refs/heads/${s.branch} on ${s.identity} is ${before.oid}, not an ancestor of ${s.oid}: a non-force push cannot publish it, and force needs explicit owner authority` };
    if (anc.status !== 0) return { outcome: 'not_applied', code: 'ancestry_unreadable', reason: `merge-base --is-ancestor exit ${anc.status}` };
  } else if (before.state !== 'absent') return { outcome: 'waiting', code: 'remote_unavailable', reason: `ls-remote ${before.state}` };
  const late = actProofRefusal(s, b.facts.tree) ?? baseWait(s, rc.url); // B59: re-read IMMEDIATELY before the act (the remote reads above can take long); ASTF-135: and the base
  if (late) return late;
  writeDurable(s.act_file, { op: 'push', oid: s.oid, ref: `refs/heads/${s.branch}`, remote: s.remote, from: before.oid ?? null });
  // ASTF-155 (Codex R2 #3): the push goes to the URL checkRemote validated and the probes read, never to the remote NAME (a
  // concurrent `remote set-url` between the check and the push cannot redirect it); same-user `insteadOf` stays the stated limit
  // ASTF-215 (D10): the push MUTATION (the project's own pre-push hook included) has no wall-clock ceiling (0); only a stalled HTTP transfer
  // ends it (git's own low-speed guard: under 1 byte/s for 5 minutes), and the remote ref read after it decides the outcome as before
  const r = authGit(s.worktree, ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', rc.url, `${s.oid}:refs/heads/${s.branch}`],
    { timeout: 0, env: { ...CHILD_ENV(), GIT_HTTP_LOW_SPEED_LIMIT: '1', GIT_HTTP_LOW_SPEED_TIME: '300' } });
  const after = remoteRef(s, rc.url);
  if (after.state === 'present' && after.oid === s.oid) return { outcome: 'done', facts: { oid: s.oid } };
  return { outcome: 'ambiguous', reason: `push exit ${r.status ?? r.signal ?? r.error?.code}; the remote ref reads ${after.state}${after.oid ? ` ${after.oid}` : ''}, not ${s.oid}`, facts: { remote: after } };
}

function listPrs(s) {
  const r = gh(['pr', 'list', '--repo', `github.com/${s.owner}/${s.repo}`, '--head', s.branch, '--state', 'all', '--limit', '100', '--json', PR_FIELDS], s.worktree);
  if (r.status !== 0) return { ok: false };
  try { const v = JSON.parse(r.stdout); return Array.isArray(v) ? { ok: true, prs: v } : { ok: false }; } catch { return { ok: false }; }
}

/**
 * ASTF-156: the PR step of a FOLLOW-UP candidate (a CI correction): the ticket's recorded PR `prior_number` is THE PR. It is adopted once
 * GitHub shows it OPEN on the pushed OID, after its body is updated to this candidate's evidence (`gh pr edit --body-file`, after the act
 * marker) only when the live body is still the one the Factory recorded (ASTF-155: a body somebody else edited is never overwritten).
 * Never `gh pr create`: a recorded PR that is not OPEN is refused (`pr_prior_not_open`), and another OPEN PR of the branch too.
 */
function successorPr(mode, s, prs, url) {
  const n = s.prior_number;
  const ours = (x) => isObj(x) && x.headRefName === s.branch && x.baseRefName === s.base && x.isCrossRepository === false && eqi(x.headRepositoryOwner?.login, s.owner) && eqi(x.headRepository?.name, s.repo);
  const p = prs.find((x) => ours(x) && x.number === n);
  const facts = (q) => ({ number: n, url: typeof q?.url === 'string' ? q.url : null, body_sha256: s.body_sha256 });
  if (!p || p.state !== 'OPEN') return mode === 'probe' ? { outcome: 'inconclusive' } : { outcome: 'refused', code: 'pr_prior_not_open', reason: `the recorded PR #${n} of this ticket is ${p?.state ?? 'not listed'}: a follow-up commit is never published as a second PR` };
  const others = prs.filter((x) => ours(x) && x.state === 'OPEN' && x.number !== n).map((x) => x.number);
  if (others.length) return mode === 'probe' ? { outcome: 'inconclusive' } : { outcome: 'refused', code: 'pr_conflict_open', reason: `another OPEN PR ${others.join(', ')} of ${s.branch} -> ${s.base} exists beside the recorded #${n}` };
  // GitHub moves the PR head after the push asynchronously: the predecessor OID still listed is a wait, never a conflict
  if (p.headRefOid !== s.oid) return mode === 'probe' ? { outcome: 'inconclusive' } : { outcome: 'waiting', code: 'pr_head_pending', reason: `PR #${n} still shows ${p.headRefOid}, the pushed head is ${s.oid}` };
  const live = bodyDigest(p.body ?? '');
  // ASTF-173 (keep_author, the inherited PR of a run taken over): only the evidence part below the mark is the Factory's; the author's
  // text above it is theirs (it may change and is kept). No evidence yet, or the recorded one, is the body the Factory may update.
  const ev = (b) => (s.keep_author ? bodyDigest(evidenceOf(b ?? '') ?? '') : bodyDigest(b ?? ''));
  const priorHolds = s.keep_author ? evidenceOf(p.body ?? '') === null || ev(p.body) === s.prior_body_sha256 || factoryEvidence(evidenceOf(p.body ?? ''), s.ticket) : live === s.prior_body_sha256;
  if (ev(p.body) === s.body_sha256) return { outcome: mode === 'probe' ? 'match' : 'adopted', facts: facts(p) };
  // a probe that reads the recorded predecessor body proves the edit did not land (a crash before it): a new attempt may make it
  if (mode === 'probe') return priorHolds ? { outcome: 'unapplied' } : { outcome: 'inconclusive' };
  if ((!s.keep_author && typeof s.prior_body_sha256 !== 'string') || !priorHolds) return { outcome: 'refused', code: 'pr_body_mismatch', reason: `PR #${n}'s body is neither the recorded evidence body (sha256 ${s.prior_body_sha256 ?? 'not recorded'}) nor this candidate's: it is never overwritten` };
  const late = actProofRefusal(s) ?? baseWait(s, url); // B59: re-read IMMEDIATELY before the edit; ASTF-135: and the base
  if (late) return late;
  // read the PR again right before the write: a body edited during the checks above is not overwritten
  const now = listPrs(s);
  if (!now.ok) return { outcome: 'waiting', code: 'pr_list_unavailable', reason: 'gh pr list failed' };
  const cur = now.prs.find((x) => ours(x) && x.number === n);
  if (cur?.state !== 'OPEN' || cur.headRefOid !== s.oid || bodyDigest(cur.body ?? '') !== live) return { outcome: 'waiting', code: 'pr_changed', reason: `PR #${n} changed while this publication was checking it` };
  // the author's text as read right before the write, the mark, then this evidence (an earlier evidence part is replaced)
  const file = s.keep_author ? `${s.body_file}.kept` : s.body_file;
  if (s.keep_author) writeFileSync(file, keptBody(cur.body ?? '', readFileSync(s.body_file, 'utf8')));
  writeDurable(s.act_file, { op: 'pr', edit: n, repo: `${s.owner}/${s.repo}`, oid: s.oid, body_sha256: s.body_sha256 });
  const e = gh(['pr', 'edit', String(n), '--repo', `github.com/${s.owner}/${s.repo}`, '--body-file', file], s.worktree);
  const after = listPrs(s);
  const q = after.ok ? after.prs.find((x) => ours(x) && x.number === n) : null;
  if (q?.state === 'OPEN' && q.headRefOid === s.oid && ev(q.body) === s.body_sha256) return { outcome: 'done', facts: facts(q) };
  return { outcome: 'ambiguous', reason: `pr edit exit ${e.status ?? e.error}; the PR list ${after.ok ? `shows #${n} ${q ? `${q.state} on ${q.headRefOid}, body ${ev(q.body) === s.body_sha256 ? 'updated' : 'not updated'}` : 'missing'}` : 'was unavailable'}` };
}

function prChild(mode, s) {
  const rc = checkRemote(s);
  if (!rc.ok) return mode === 'probe' ? { outcome: 'inconclusive', code: rc.code } : { outcome: 'refused', code: rc.code, reason: rc.reason };
  const successor = Number.isSafeInteger(s.prior_number);
  const created = readJson(s.created_file);
  const target = { owner: s.owner, repo: s.repo, head: s.branch, base: s.base, oid: s.oid, number: Number.isSafeInteger(created?.number) ? created.number : null };
  // the PR of the recorded number on ANOTHER head OID exists for a moved head: reported, never recorded as published, never replayed
  const movedPr = (prs) => {
    if (target.number === null || !Array.isArray(prs)) return null;
    const p = prs.find((x) => isObj(x) && x.number === target.number && x.headRefName === s.branch && x.baseRefName === s.base && x.isCrossRepository === false
      && eqi(x.headRepositoryOwner?.login, s.owner) && eqi(x.headRepository?.name, s.repo));
    return p && p.headRefOid !== s.oid ? { outcome: 'refused', code: 'publish_head_moved', reason: `PR #${p.number} exists for head ${p.headRefOid}, not the reviewed ${s.oid}: it is not this publication (the branch moved under the PR step)`, facts: { number: p.number, url: p.url ?? null, head: p.headRefOid } } : null;
  };
  // ASTF-155: a matched PR whose body is not the recorded one is not this publication's evidence: refused (never edited or adopted)
  let listed = [];
  const bodyOk = (m) => typeof s.body_sha256 !== 'string' || bodyDigest(listed.find((x) => isObj(x) && x.number === m.pr.number)?.body ?? '') === s.body_sha256;
  const verdict = (m) => (m.kind === 'one' && !bodyOk(m) ? { outcome: 'refused', code: 'pr_body_mismatch', reason: `PR #${m.pr.number} is on the reviewed head but its body is not the recorded evidence body (sha256 ${s.body_sha256})` }
    : m.kind === 'one' ? { outcome: mode === 'probe' ? 'match' : 'adopted', facts: { number: m.pr.number, url: m.pr.url, body_sha256: s.body_sha256 ?? null } }
    : m.kind === 'many' ? { outcome: 'refused', code: 'pr_multiple_matches', reason: `several OPEN PRs match ${s.branch} -> ${s.base}: ${m.prs.join(', ')}` }
      : m.kind === 'conflict' ? { outcome: 'refused', code: 'pr_conflict_open', reason: `an OPEN PR ${m.prs.join(', ')} of ${s.branch} -> ${s.base} is on another head` } : null);
  if (mode === 'probe') {
    const l = listPrs(s);
    if (!l.ok) return { outcome: 'inconclusive' };
    listed = l.prs;
    if (successor) return successorPr(mode, s, l.prs);
    return movedPr(l.prs) ?? verdict(matchPrs(l.prs, target)) ?? { outcome: 'absent' };
  }
  const p = remoteRef(s, rc.url);
  if (p.state !== 'present' || p.oid !== s.oid) return p.state === 'present' ? { outcome: 'refused', code: 'pr_head_unpushed', reason: `refs/heads/${s.branch} is ${p.oid}, not the pushed ${s.oid}` }
    : { outcome: 'waiting', code: 'remote_unavailable', reason: `ls-remote ${p.state}` };
  const l = listPrs(s);
  if (!l.ok) return { outcome: 'waiting', code: 'pr_list_unavailable', reason: 'gh pr list failed' };
  listed = l.prs;
  if (successor) return successorPr(mode, s, l.prs, rc.url);
  const v = movedPr(l.prs) ?? verdict(matchPrs(l.prs, target));
  if (v) return v;
  // recheck the remote head IMMEDIATELY before the create: gh creates the PR from the branch as it is NOW
  const p2 = remoteRef(s, rc.url);
  if (p2.state === 'present' && p2.oid !== s.oid) return { outcome: 'refused', code: 'publish_head_moved', reason: `refs/heads/${s.branch} moved to ${p2.oid} (not the reviewed ${s.oid}) before the PR was created` };
  if (p2.state !== 'present') return { outcome: 'waiting', code: 'remote_unavailable', reason: `ls-remote ${p2.state}` };
  const late = actProofRefusal(s) ?? baseWait(s, rc.url); // B59: re-read IMMEDIATELY before the create; ASTF-135: and the base
  if (late) return late;
  writeDurable(s.act_file, { op: 'pr', repo: `${s.owner}/${s.repo}`, head: s.branch, base: s.base, oid: s.oid });
  const c = gh(['pr', 'create', '--repo', `github.com/${s.owner}/${s.repo}`, '--head', s.branch, '--base', s.base, `--title=${s.title}`, '--body-file', s.body_file], s.worktree);
  const number = Number(/\/pull\/(\d+)\s*$/m.exec(c.stdout)?.[1] ?? NaN);
  if (Number.isSafeInteger(number)) { try { writeDurable(s.created_file, { number }); } catch { /* the probe falls back to the head OID */ } }
  const after = listPrs(s);
  if (Number.isSafeInteger(number)) target.number = number;
  // validate the CREATED PR's head: a PR created from a branch that moved meanwhile is reported, never recorded as this publication
  if (after.ok) listed = after.prs;
  const moved = after.ok ? movedPr(after.prs) : null;
  if (moved) return moved;
  const m = after.ok ? matchPrs(after.prs, target) : { kind: 'none' };
  if (m.kind === 'one') return verdict(m).outcome === 'refused' ? verdict(m) : { outcome: 'done', facts: { number: m.pr.number, url: m.pr.url, body_sha256: s.body_sha256 ?? null } };
  return { outcome: 'ambiguous', reason: `pr create exit ${c.status ?? c.error}; the PR list ${after.ok ? `shows ${m.kind}` : 'was unavailable'}: a list miss is not proof of non-creation`,
    facts: { created_number: Number.isSafeInteger(number) ? number : null } };
}

/**
 * ASTF-153 (BRD 9.1, 21.1): the ONE SHIP commit is the Engine's, not a model's git write. The title and the plan's rendered text
 * are the approved plan's only (its narrative digest equals the run's plan_digest); any other bytes leave the key alone.
 */
export function approvedPlan(t, S) {
  let title = t.key, planText = '';
  try {
    const text = readFileSync(join(t.worktree, t.plan), 'utf8');
    let d = null; try { d = planNarrativeDigest(text); } catch { /* no RUN-STATE block: not an approved plan */ }
    if (typeof S.plan_digest === 'string' && d === S.plan_digest) { planText = text; title = publishTitle(text, t.key); }
  } catch { /* unreadable: the key alone */ }
  return { title, planText };
}

/**
 * The real index follows the branch by Git's own two-tree merge (`read-tree -i -m <merge base> <commit>`): Git takes and releases its
 * index lock, entries nobody staged move to the commit, other staged work is kept, and a staged entry that conflicts refuses the whole
 * update with nothing written. The work tree is never touched. `dry` only asks whether it would succeed.
 */
const syncIndex = (s, parent, oid, dry = false) => git(s.worktree, ['read-tree', ...(dry ? ['-n'] : []), '-i', '-m', parent, oid], 60000);

/**
 * The record that an index update is PENDING: the commit's id and what the index staged then, in this work tree's Git directory, written
 * before the branch moves and removed once the index has followed. Only an index still exactly as recorded is the Engine's to bring
 * forward; an index that differs is somebody's staging.
 */
function pendingIndex(s) {
  const r = git(s.worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'ship-index-pending'], 30000);
  return r.status === 0 ? r.stdout.trim() : null;
}
/** What the index stages (entries, modes, flags; not Git's stat cache). */
function stagedDigest(s) {
  const r = spawnSync('git', ['-C', s.worktree, 'ls-files', '-s', '-v', '-z'], { env: CHILD_ENV(), timeout: 60000, maxBuffer: 1024 * 1024 * 1024 }); // a large repository's whole listing
  return r.status === 0 ? createHash('sha256').update(r.stdout).digest('hex') : null;
}
/**
 * ASTF-135: the commit the SHIP commit sits on. The recorded merge base, or (spec `parent`) the branch head a routine base move made on a
 * branch that already carried commits: a commit that descends from the merge base and has EXACTLY its tree (no content of its own), so
 * the candidate measured from the merge base is unchanged and the branch stays a fast-forward. Anything else is not a parent.
 */
const shipParent = (s) => s.parent ?? s.merge_base;
function parentRefusal(s) {
  if (s.parent === undefined || s.parent === s.merge_base) return null;
  if (!OID.test(s.parent ?? '')) return 'the recorded branch head is not a commit id';
  // ASTF-156: the commit this ticket itself pushed (`prior_oid`, from its recorded push) carries the earlier candidate: content is allowed
  const tree = (c) => git(s.worktree, ['rev-parse', '--verify', '--quiet', `${c}^{tree}`], 30000).stdout.trim();
  if (git(s.worktree, ['merge-base', '--is-ancestor', s.merge_base, s.parent], 30000).status !== 0) return `the branch head ${s.parent} does not descend from the merge base ${s.merge_base}`;
  // ASTF-173: the inherited, already published head of a run taken over carries its author's commits: the SHIP commit sits on it (the
  // candidate is still measured from the merge base, so the PR's whole change is the reviewed one)
  if (s.parent === s.adopted_head || s.parent === s.prior_oid) return null;
  const a = tree(s.parent), b = tree(s.merge_base);
  return a && a === b ? null : `the branch head ${s.parent} carries content of its own (its tree is not the merge base's): never a SHIP commit parent`;
}

/** A crash (or a failed index update) after the branch moved leaves the index lagging HEAD: brought forward the same way. */
function healIndex(s, h) {
  const marker = pendingIndex(s);
  let oid, staged;
  try { [oid, staged] = readFileSync(marker, 'utf8').trim().split(' '); } catch { return; }
  if (oid !== h.head || h.parents.length !== 1) return;
  if (h.parents[0] !== shipParent(s) && git(s.worktree, ['merge-base', '--is-ancestor', shipParent(s), h.parents[0]], 30000).status !== 0) return;
  const now = stagedDigest(s);
  if (!now) return; // unreadable: nothing is known, the record stays
  if (now !== staged) { rmSync(marker, { force: true }); return; } // already followed, or staged since: never written over
  if (git(s.worktree, ['symbolic-ref', '-q', 'HEAD'], 30000).stdout.trim() !== `refs/heads/${s.branch}`) return;
  if (syncIndex(s, h.parents[0], oid).status === 0) rmSync(marker, { force: true });
}

/**
 * Append the SHIP commit with Git PLUMBING, never `git commit`: the repository's own commit hooks are run
 * here (ASTF-159, below) and nothing but the reviewed candidate can be committed or moved. ONLY when HEAD is on the ticket branch with verified ancestry, the
 * live run state still proves SHIP_READY for X (B59, the same check as the push), and the work tree's candidate (the engine's
 * own helper) IS the reviewed X, checked before AND after the tree is built. The tree is built in a TEMPORARY index (the real
 * index is never half-written), so every pinned exclusion (the plan, the session log) rides in it, as ship.md lists. The branch
 * moves only by a compare-and-swap `update-ref <new> <observed head>` (a moved or switched branch refuses it). Never an amend, a
 * force or another branch. ASTF-159: the repository's MANDATORY commit hooks run like `git commit` runs them (pre-commit against the temporary index,
 * prepare-commit-msg and commit-msg on the message, post-commit after the ref moved) through native `git hook run`, so a hook is never
 * bypassed; a failing hook parks `commit_hook_failed` (its output named), and a hook (or a clean filter, or a concurrent write) that makes the TREE
 * differ from the reviewed candidate parks `commit_tree_mismatch`: the id of the written tree (what a checkout of it yields, smudge
 * filters applied; except a blob that IS the work-tree bytes with no filter, ident or encoding attribute, measured as stored, so
 * line-ending conversion alone does not count) must equal X before the ref moves. No act marker
 * is needed: a crash after the ref moved leaves HEAD on the new commit, which the next run ADOPTS; a crash before
 * leaves only a temporary file.
 * -> null (nothing to create: adopt-or-park) | a parked / not_applied verdict | undefined (created; bind it)
 */
/** B59: the live run state still proves SHIP_READY for the candidate, else a verdict that commits nothing (null when it holds). */
function liveRefusal(s, head) {
  let live = null;
  try { live = readRunState(s.worktree, s.ticket, import.meta.url).S; } catch (e) { return { outcome: 'not_applied', code: e.code ?? 'runtime_unavailable', reason: e.message }; }
  if (!live) return { outcome: 'not_applied', code: 'run_state_missing', reason: 'the run state is gone: nothing is committed' };
  // A clean reviewed history may be adopted, but appending work requires a known parent.
  // A descendant that appeared after proof is not authority to write over a moved branch.
  if (head !== shipParent(s) && head !== verifiedScanHead(live))
    return { outcome: 'parked', code: 'commit_unrecognized', reason: 'ticket HEAD differs from the recorded parent and the verified ticket head. Nothing was committed.' };
  const why = actRefusal(live, s.candidate);
  return why ? { outcome: 'waiting', code: 'publish_proof_not_holding', reason: `${why} (B59): nothing is committed` } : null;
}

/**
 * Run the repository's hook `name` the way `git commit` does (native `git hook run`: core.hooksPath and every configured hook are
 * honoured). -> { ok } | { ok: false, output }. Anything but exit 0 is a failure, a Git without `git hook` (older than 2.36) included:
 * a hook is never skipped.
 */
function runHook(cwd, env, name, args = []) {
  // no per-hook timeout: a mandatory hook is the repository's own work (it may run a test suite); only the child's own bound applies (D10)
  const r = spawnSync('git', ['-C', cwd, 'hook', 'run', '--ignore-missing', name, '--', ...args], { env: { ...env, GIT_EDITOR: ':' }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); // GIT_EDITOR=: as `git commit -m` sets it
  const tail = (x) => String(x ?? '').trim().slice(-600);
  if (r.status === 0) return { ok: true };
  return { ok: false, output: tail(r.stderr) || tail(r.stdout) || `${name} exited ${r.status ?? r.signal ?? r.error?.code}` };
}

const CONVERTING = ['filter', 'ident', 'eol', 'text', 'crlf', 'working-tree-encoding'];

/**
 * The tree is written and measured under every attribute file of this checkout, but a fresh checkout has only the committed ones. For
 * each changed regular file, a conversion must come from rules the commit carries: where the file is STORED differently from its
 * work-tree bytes, or the committed rules convert it, its attributes here (ignored, `info/attributes`, global and system files
 * included) must equal what the tree alone resolves, asked of Git in an empty repository over the same objects. -> a reason, or null.
 */
function outsideConversion(s, tree, changed) {
  const dir = mkdtempSync(join(tmpdir(), 'ship-attr-'));
  try {
    const run = (args, env = CHILD_ENV(), input) => spawnSync('git', ['-C', s.worktree, ...args], { env, encoding: 'utf8', input, timeout: 120000, maxBuffer: 256 * 1024 * 1024 });
    const unreadable = 'the attribute rules behind the stored files could not be read: nothing is committed';
    const wanted = new Set(changed);
    const listed = run(['ls-tree', '-r', '-z', tree]);
    if (listed.status !== 0) return unreadable;
    const stored = new Map();
    for (const line of listed.stdout.split('\0')) {
      const tab = line.indexOf('\t'), path = line.slice(tab + 1), [mode, , oid] = line.slice(0, tab).split(' ');
      if (tab >= 0 && wanted.has(path) && mode.startsWith('100')) stored.set(path, oid);
    }
    if (!stored.size) return null;
    const objects = run(['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    const format = run(['rev-parse', '--show-object-format']);
    const bare = join(dir, 'bare');
    const index = join(dir, 'index');
    const indexed = { ...CHILD_ENV(), GIT_INDEX_FILE: index };
    if (objects.status !== 0 || format.status !== 0 || run(['init', '-q', '--bare', '--template=', `--object-format=${format.stdout.trim()}`, bare]).status !== 0
      || run(['read-tree', tree], indexed).status !== 0) return unreadable;
    const input = [...stored.keys()].map((p) => `${p}\0`).join('');
    const here = run(['check-attr', '-z', '--stdin', ...CONVERTING], indexed, input);
    const co = join(dir, 'co'); // the empty repository's own work tree
    mkdirSync(co);
    const empty = (args, opts) => spawnSync('git', ['-c', `core.attributesFile=${join(dir, 'none')}`, `--git-dir=${bare}`, `--work-tree=${co}`, '--literal-pathspecs', ...args],
      { cwd: co, timeout: 120000, maxBuffer: 256 * 1024 * 1024, ...opts, env: { ...indexed, GIT_OBJECT_DIRECTORY: objects.stdout.trim(), GIT_ATTR_NOSYSTEM: '1' } });
    const alone = empty(['check-attr', '--cached', '-z', '--stdin', ...CONVERTING], { encoding: 'utf8', input });
    if (here.status !== 0 || alone.status !== 0) return unreadable;
    const byPath = (out) => {
      const m = new Map(), f = out.split('\0');
      for (let i = 0; i + 2 < f.length; i += 3) m.set(f[i], { ...m.get(f[i]), [f[i + 1]]: f[i + 2] });
      return m;
    };
    const live = byPath(here.stdout), committed = byPath(alone.stdout), hidden = [];
    for (const [path, oid] of stored) {
      const a = live.get(path), b = committed.get(path);
      if (CONVERTING.every((k) => a?.[k] === b?.[k])) continue;
      // Harmless only when, under the committed rules alone, the blob checks out as these bytes and they store it again. A differing filter
      // may be configured only here, which that check cannot see: then the file must also be stored raw, with nothing committed converting it.
      const same = () => empty(['checkout-index', '--', path], {}).status === 0 && readFileSync(join(co, path)).equals(readFileSync(join(s.worktree, path)))
        && empty(['add', '--renormalize', '--', path], {}).status === 0 && empty(['ls-files', '-s', '-z', '--', path], { encoding: 'utf8' }).stdout.split(' ')[1] === oid;
      const raw = () => run(['hash-object', '--no-filters', '--', path]).stdout.trim() === oid
        && CONVERTING.every((k) => b?.[k] === 'unspecified' || b?.[k] === 'unset'); // `-attr` converts nothing
      if (!((a?.filter === b?.filter || raw()) && same())) hidden.push(path);
    }
    return hidden.length ? `${hidden.slice(0, 5).join(', ')} is converted differently here than by the attribute rules the commit carries (an ignored, info/attributes or global attributes file): a fresh checkout would differ, commit the rule or remove it; nothing is committed` : null;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * A changed `.gitattributes` can change how UNCHANGED files check out (a smudge filter, eol, text, ident), which the candidate (the changed
 * paths only) does not cover. Compared from the trees themselves (`git check-attr --source`): -> a reason when any path outside the
 * delta resolves different checkout attributes in `tree` than at the merge base, or when that cannot be established; null otherwise.
 */
function attributeDrift(s, tree) {
  const g = (args, input) => spawnSync('git', ['-C', s.worktree, ...args], { env: CHILD_ENV(), encoding: 'utf8', input, timeout: 120000, maxBuffer: 256 * 1024 * 1024 });
  const diff = g(['diff-tree', '-r', '--name-only', '-z', '--no-renames', s.merge_base, tree]);
  if (diff.status !== 0) return 'the changed paths of the tree could not be read: nothing is committed';
  const changed = diff.stdout.split('\0').filter(Boolean), isChanged = new Set(changed);
  const hidden = outsideConversion(s, tree, changed);
  if (hidden) return hidden;
  if (!changed.some((p) => p === '.gitattributes' || p.endsWith('/.gitattributes'))) return null;
  const all = g(['ls-tree', '-r', '-z', '--name-only', tree]);
  if (all.status !== 0) return 'the tree could not be listed: nothing is committed';
  const input = all.stdout;
  const attrs = (src) => {
    const r = g(['check-attr', `--source=${src}`, '-z', '--stdin', ...CONVERTING], input);
    if (r.status !== 0) return null;
    const m = new Map(), f = r.stdout.split('\0');
    for (let i = 0; i + 2 < f.length; i += 3) m.set(f[i], `${m.get(f[i]) ?? ''}${f[i + 1]}=${f[i + 2]};`);
    return m;
  };
  const before = attrs(s.merge_base), after = attrs(tree);
  if (!before || !after) return 'a .gitattributes change cannot be compared with the base on this Git (git check-attr --source): nothing is committed';
  const moved = [...after.keys()].filter((p) => !isChanged.has(p) && before.get(p) !== after.get(p));
  return moved.length ? `the .gitattributes change alters how unchanged files check out (${moved.slice(0, 5).join(', ')}): a checkout of the commit would not give the reviewed bytes, nothing is committed` : null;
}

function createCommit(s) {
  const h = headFacts(s.worktree, s.branch, s.exclusions);
  if (h.ok && h.on_branch) healIndex(s, h);
  if (!h.ok || !h.on_branch || !h.delta.length || typeof s.message !== 'string' || !s.message.trim()) return null;
  const facts = { delta: h.delta.slice(0, 200) };
  const park = (code, reason) => ({ outcome: 'parked', code, reason, facts });
  const badParent = parentRefusal(s); // ASTF-135: a merge-commit parent only with exactly the merge base's tree
  if (badParent) return { outcome: 'refused', code: 'publish_parent_unrecognized', reason: badParent };
  const candidate = () => { try { return baseCandidate(s.worktree, s.candidate_state, s.exclusions); } catch (e) { return { reason: e.message }; } };
  const same = (c) => c?.candidate_id === s.candidate;
  const first = candidate();
  if (typeof first?.candidate_id !== 'string') return { outcome: 'not_applied', code: 'candidate_unreadable', reason: String(first?.reason ?? 'unknown') };
  if (!same(first)) return park('awaiting_commit', `the work tree has candidate ${first.candidate_id}, the reviewed candidate is ${s.candidate}: nothing is committed`);
  if (h.head !== shipParent(s)) {
    const history = historyRefusal(s, h.head, null, facts);
    if (history) return history;
    // A lagging or separately edited index must not make a second commit on a tip that already holds X.
    let existing;
    try { existing = baseTreeCandidate(s.worktree, s.candidate_state, s.exclusions, h.tree); } catch { /* unreadable below */ }
    if (!existing?.candidate_id) return park('commit_tree_mismatch', 'could not verify the existing ticket tree');
    if (same(existing)) return null;
  }
  const gone = liveRefusal(s, h.head); // B59: the live run state still proves SHIP_READY for X (the same preconditions as the push)
  if (gone) return gone;
  const dir = mkdtempSync(join(tmpdir(), 'ship-index-'));
  try {
    const env = { ...CHILD_ENV(), GIT_INDEX_FILE: join(dir, 'index') };
    const g = (args, timeout = 60000) => authGit(s.worktree, args, { timeout, env });
    if (g(['read-tree', h.head]).status !== 0 || g(['add', '-A']).status !== 0) return park('commit_failed', 'git could not stage the work tree');
    // core.fileMode=false: the exec bit lives only in the index (`update-index --chmod`), so the real index's modes are the reviewed ones
    if (git(s.worktree, ['config', '--bool', 'core.fileMode'], 30000).stdout.trim() === 'false') {
      const modes = (r) => new Map(r.stdout.split('\0').filter(Boolean).map((l) => [l.slice(l.indexOf('\t') + 1), l.slice(0, 6)]));
      const real = modes(git(s.worktree, ['ls-files', '-s', '-z'], 60000));
      for (const [p, mode] of modes(g(['ls-files', '-s', '-z']))) {
        const want = real.get(p);
        if (want && want !== mode && /^100(644|755)$/.test(want) && /^100/.test(mode) && g(['update-index', `--chmod=${want === '100755' ? '+' : '-'}x`, '--', p]).status !== 0) return park('commit_failed', `git could not set the mode of ${p}`);
      }
    }
    const pre = runHook(s.worktree, env, 'pre-commit'); // the hook sees the temporary index, as it would the real one in `git commit`
    if (!pre.ok) return park('commit_hook_failed', `the repository's pre-commit hook failed (nothing is committed; fix the cause, then change a candidate file or the run to retry): ${pre.output}`);
    const tree = g(['write-tree']);
    if (tree.status !== 0 || !OID.test(tree.stdout.trim())) return park('commit_failed', 'git could not write the tree');
    if (!same(candidate())) return park('awaiting_commit', 'the work tree changed while the commit was built (a hook or a concurrent write): nothing is committed');
    // the WRITTEN tree, not only the work tree, must be the reviewed candidate (a clean filter storing other bytes, a hook's `git add`, a write between the checks)
    const stored = (() => { try { return baseTreeCandidate(s.worktree, s.candidate_state, s.exclusions, tree.stdout.trim()); } catch (e) { return { reason: e.message }; } })();
    if (!same(stored)) return park('commit_tree_mismatch', `the tree to commit has candidate ${stored?.candidate_id ?? `unreadable (${String(stored?.reason ?? '').slice(0, 200)})`}, the reviewed candidate is ${s.candidate}: nothing is committed (a clean filter, line-ending conversion or hook changed the stored bytes: normalise the file the way the repository's attributes store it, then review it again)`);
    const drift = attributeDrift(s, tree.stdout.trim());
    if (drift) return park('commit_tree_mismatch', drift);
    const msgFile = join(dir, 'COMMIT_EDITMSG');
    writeFileSync(msgFile, s.message.endsWith('\n') ? s.message : `${s.message}\n`);
    for (const [name, args] of [['prepare-commit-msg', [msgFile, 'message']], ['commit-msg', [msgFile]]]) {
      const h = runHook(s.worktree, env, name, args);
      if (!h.ok) return park('commit_hook_failed', `the repository's ${name} hook failed (nothing is committed): ${h.output}`);
    }
    const after = g(['write-tree']); // the temporary index becomes the real one: a message hook must not have staged anything
    if (after.status !== 0 || after.stdout.trim() !== tree.stdout.trim()) return park('commit_tree_mismatch', 'a commit-message hook changed what is staged: nothing is committed');
    const message = readFileSync(msgFile, 'utf8');
    if (!message.trim()) return park('commit_hook_failed', 'a commit-message hook left the message empty: nothing is committed');
    if (!same(candidate())) return park('awaiting_commit', 'the work tree changed during the commit hooks: nothing is committed');
    const made = authGit(s.worktree, ['commit-tree', tree.stdout.trim(), '-p', h.head, '-F', msgFile], { timeout: 60000, env: CHILD_ENV() });
    const oid = made.stdout.trim();
    if (made.status !== 0 || !OID.test(oid)) return park('commit_failed', `git commit-tree failed: ${String(made.stderr).trim().slice(0, 300)}`);
    // HEAD must still be this branch and the index must accept the commit BEFORE the ref moves (a held index lock, or staged content that
    // conflicts, stops here). The branch moves by compare-and-swap (a moved branch refuses it), then the index follows (syncIndex).
    const sym = git(s.worktree, ['symbolic-ref', '-q', 'HEAD'], 30000);
    if (sym.status !== 0 || sym.stdout.trim() !== `refs/heads/${s.branch}`) return park('awaiting_commit', `the work tree is no longer on ${s.branch}: nothing is committed`);
    const fits = syncIndex(s, h.head, oid, true);
    if (fits.status !== 0) return park('awaiting_commit', `the index cannot take the commit (locked by another Git process, or staged content that differs from the reviewed work tree): nothing is committed: ${String(fits.stderr).trim().slice(0, 200)}`);
    const again = liveRefusal(s, h.head); // the authority is read again at the write, not only before the tree was built
    if (again) return again;
    const marker = pendingIndex(s);
    const before = stagedDigest(s);
    if (!before) return park('commit_failed', 'the index could not be read: nothing is committed');
    try { writeFileSync(marker, `${oid} ${before}\n`, { flush: true }); } catch { return park('commit_failed', 'the pending index update could not be recorded: nothing is committed'); }
    const moved = git(s.worktree, ['update-ref', '-m', 'ship commit', `refs/heads/${s.branch}`, oid, h.head], 30000);
    if (moved.status !== 0) return park('awaiting_commit', `the branch moved while the commit was made: ${String(moved.stderr).trim().slice(0, 200)}`);
    const on = git(s.worktree, ['symbolic-ref', '-q', 'HEAD'], 30000); // switched away meanwhile: that branch's index is not ours to write
    if (on.stdout.trim() !== `refs/heads/${s.branch}`) return park('awaiting_commit', `the commit was made, but the work tree left ${s.branch}: its index is not written`);
    const synced = syncIndex(s, h.head, oid);
    if (synced.status !== 0) return park('commit_failed', `the commit was made but the index could not follow (the next run retries it): ${String(synced.stderr).trim().slice(0, 200)}`);
    rmSync(marker, { force: true });
    runHook(s.worktree, CHILD_ENV(), 'post-commit'); // like `git commit`, a post-commit hook cannot undo the commit: its result is not a verdict
    return undefined;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The commit step: create the SHIP commit when the work tree is the reviewed candidate, then adopt HEAD only when its content is X. */
function commitChild(mode, s) {
  if (mode !== 'run' || !OID.test(s.merge_base ?? '')) return { outcome: 'not_applied', code: 'bad_spec' };
  const made = createCommit(s);
  if (made) return made;
  const b = bindContent(s);
  return b.ok ? { outcome: 'adopted', facts: b.facts } : { outcome: b.outcome, code: b.code, reason: b.reason, ...(b.facts ? { facts: b.facts } : {}) };
}

/** B59 (ASTF-183), pure: the refusal of a push or PR whose candidate's proof no longer holds in the state read at the act, or null. */
export function publishProofRefusal(state, spec) {
  if (!state || !['push', 'pr'].includes(spec?.op)) return null;
  if (typeof spec.candidate !== 'string') return { outcome: 'refused', code: 'bad_spec', reason: 'the publication spec names no candidate (B59)' };
  const why = actRefusal(state, spec.candidate);
  return why ? { outcome: 'refused', code: 'publish_proof_not_holding', reason: `${why} (B59): nothing was pushed` } : null;
}

/**
 * B59, pure: what the act still requires of the state read right before it, or null: every publication precondition (the review
 * PASS and freeze on the candidate, the accepted ship-ready decision, a proof of it that still holds), for THIS candidate.
 */
export function actRefusal(state, candidate) {
  const pre = publishPreconditions(state, { code: 'owner_publish' });
  if (!pre.ok) return pre.reason;
  return pre.candidate === candidate ? null : `SHIP_READY now names ${pre.candidate}, not ${candidate}`;
}

function verifiedScanHead(state) {
  const head = state.local_proof?.inputs?.head;
  return OID.test(head ?? '') && checkResults(state, state.local_proof).some(c => c.category === 'secrets' && c.status === 'verified') ? head : null;
}

/**
 * B59: the run state read right before a push or a PR is created, and its proof refusal as a wait (or null); an unreadable or
 * vanished state is not_applied. LIMIT (stated): publication is not
 * serialized with engine commands, so a gate that records a failure after this read and before the act is not seen; the merge
 * step and `next` re-check it.
 */
function actProofRefusal(s, tree) {
  let state = null;
  try { state = readRunState(s.worktree, s.ticket, import.meta.url).S; } catch (e) {
    return { outcome: 'not_applied', code: e.code ?? 'runtime_unavailable', reason: e.message };
  }
  // the run's state vanished (archived, retired) between the supervisor's read and the act: nothing proves the candidate now
  if (!state) return { outcome: 'not_applied', code: 'run_state_missing', reason: 'the run state is gone at the act: nothing was pushed' };
  const r = publishProofRefusal(state, s);
  // a WAIT, not a refusal: a gate in flight (a prove that unbound the proof) may restore it; the next tick's preconditions decide
  if (r) return { ...r, outcome: 'waiting' };
  if (s.op !== 'push' || s.oid === s.adopted_head) return null;
  // ASTF-217: an intermediate commit can add and then remove a secret invisible in the final tree. Only accept
  // blobs reachable from the recorded parent, the reviewed tree, or the range covered by the verified secrets check.
  const head = verifiedScanHead(state);
  const blobs = git(s.worktree, ['rev-list', '--objects', '--no-object-names', '--filter-provided-objects', '--filter=object:type=blob',
    `${shipParent(s)}..${s.oid}`, `^${tree}`, ...(head ? [`^${head}`] : [])]);
  if (blobs.status !== 0) return { outcome: 'not_applied', code: 'ancestry_unreadable', reason: 'could not check intermediate blobs' };
  if (blobs.stdout) return { outcome: 'waiting', code: 'publish_history_unverified',
    reason: 'ticket history includes transient content outside the reviewed tree and verified range. Publication awaits a verified range scan.' };
  return null;
}

export function child(mode, spec) {
  if (!['run', 'probe'].includes(mode) || !isObj(spec) || !['commit', 'push', 'pr'].includes(spec.op)) return { outcome: 'not_applied', code: 'bad_spec' };
  // ASTF-131: a pinned run is published only by its pinned copy (the supervisor of that copy wrote the spec); nothing ran.
  // A spec that does not name its run (hand-written, or written before ASTF-131) is never published.
  if (typeof spec.ticket !== 'string' || typeof spec.worktree !== 'string')
    return { outcome: 'not_applied', code: 'bad_spec', reason: 'the publication spec names no ticket and worktree (written before ASTF-131, or by hand): publish it again from the supervisor' };
  try { readRunState(spec.worktree, spec.ticket, import.meta.url); } catch (e) {
    if (e.code !== 'not_a_repo') return { outcome: 'not_applied', code: e.code ?? 'runtime_unavailable', reason: e.message };
  }
  if (spec.op === 'commit') return BRANCH.test(spec.branch ?? '') ? commitChild(mode, spec) : { outcome: 'refused', code: 'bad_spec', reason: 'the publication spec is malformed' };
  if (!OID.test(spec.oid ?? '') || !BRANCH.test(spec.branch ?? '') || (spec.op === 'pr' && !BRANCH.test(spec.base ?? ''))
    || typeof spec.candidate !== 'string' || !CANDIDATE.test(spec.candidate)) return { outcome: 'refused', code: 'bad_spec', reason: 'the publication spec is malformed (B59: it names the reviewed candidate)' };
  return spec.op === 'push' ? pushChild(mode, spec) : prChild(mode, spec);
}

if (isEntrypoint(import.meta.url)) {
  const [mode, flag, file] = process.argv.slice(2);
  let result;
  try { result = flag === '--spec' ? child(mode, JSON.parse(readFileSync(file, 'utf8'))) : { outcome: 'not_applied', code: 'usage' }; }
  catch (e) {
    // an error after the act marker is ambiguous; before it, nothing ran
    let acted = false;
    try { acted = existsSync(JSON.parse(readFileSync(file, 'utf8')).act_file); } catch { /* no spec: nothing ran */ }
    result = { outcome: mode === 'probe' ? 'inconclusive' : acted ? 'ambiguous' : 'not_applied', code: 'child_error', reason: String(e?.message ?? e).slice(0, 500) };
  }
  process.stdout.write(JSON.stringify({ schema: PUBLISH_SCHEMA, mode, ...result }) + '\n');
}
