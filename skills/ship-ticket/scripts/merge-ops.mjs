#!/usr/bin/env node
/**
 * PR-6b (S7b; CONSOLIDATED §7.2 merge-strategy contract, rulings AC1-AC4, G6; TRACK-A Q/A; DEBATE D-g): the MERGE operation
 * of the supervisor and its mandatory conditions. DISABLED BY DEFAULT: nothing merges unless the wave manifest persisted the
 * one explicit delivery choice `merge_strategy: automatic` (ASTF-154: no per-class scope; wave.mjs). Under Owner Merge (the
 * default, absent = owner, approved M1/M2) the Factory validates a published PR (one read-only child) and records
 * `awaiting_owner_merge`; it never merges. A wave without publication keeps the pre-PR-6b record (nothing to validate). A ticket whose
 * deploy coupling cannot be determined is parked `needs-owner-authority` (a parked reason, never a silent switch of the run to
 * Owner Merge). The choice is recorded once: a mid-run change of the strategy changes the manifest digest and the supervisor
 * refuses it as a plan change (`wave_plan_changed`); a resumed supervisor reads the recorded choice and never asks again.
 *
 * ONE LIFECYCLE OWNER: the supervisor's launch-op protocol (supervisor.mjs launch/act: intent -> receipt -> detached launcher
 * in its own group -> pid/pgid/leader_start/deadline committed at intent -> release byte -> acted). Every `gh` call runs in a
 * DETACHED child (`merge-ops.mjs run|probe --input <file>`), never under the journal lock. This module adds only:
 *   mergeStep    the owner_publish step: scope (AC1), publication of the exact head (PR-6a), then ONE launch op
 *                `<repo>:<ticket>:merge:h<head sha>.a1` per head. A hold re-runs that SAME op (owner D11, PR-6a's rearm)
 *   runMerge     the child: re-reads EVERY condition at act time (nothing cached from the tick but the pointers), and only
 *                when all hold runs the ONE merge command (mergeArgv): explicit PR, repo, method and the exact evaluated head
 *                (`--match-head-commit`). No queue/auto flag, no admin bypass, no force: those flags never appear here.
 *                Before invoking it the child durably writes `<input>.acting`; without that marker the merge was never
 *                invoked, so an attempt without it provably did nothing.
 *   settleMerge  classifies a finished child from its own output and the marker; an unconfirmed merge is `ambiguous`,
 *                never replayed: read-only probe children (reconcileMerge), one per tick, counted (D11: telemetry, never a
 *                Block); a Blocked ticket is never probed. A CLI exit or error alone never decides applied/not-applied.
 *
 * Mandatory conditions (§7.2), each evaluated in the child, at act time, for the exact final head:
 *   AC1 choice      the manifest recorded `merge_strategy: automatic` (ASTF-154). No per-class matrix: a sensitive class is
 *                   governed by native policy (required checks, reviews, environments) and the conditions below.
 *   publication     PR-6a's publication record of the reviewed candidate (its recorded commit, push and pr ops: the
 *                   pushed OID is the adopted commit and the PR's head OID; see publicationOf).
 *   engine state    byte-identical to the state the tick read `owner_publish` from (so its accepted view still holds: every
 *                   phase accepted, REASSESS included = security findings resolved, no judgment, no blocker).
 *   exact head      worktree HEAD == recorded head == live PR head, worktree clean outside the pinned exclusions (so the
 *                   reviewed candidate digest is the head COMMIT's content, not a tree digest alone); the last review record
 *                   is a PASS on that candidate with a second opinion that passed (`second_opinion_outcome`) or had every finding refuted.
 *   final gates     local_proof and ship_ready name the candidate, every proof command passed; C4(a): the recorded range
 *                   (pinned base: ref, tip, merge-base; ASTF-156, an unpinned run: the publication's base branch with the merge base
 *                   the review freeze recorded, which the local proof must have run on, as both tip and merge-base) equals the live PR base and merge-base, so no gate row of another
 *                   range is reused (a same-content candidate on a moved base is refused).
 *   CI              a snapshot of the PR head (ci-snapshot.mjs) that is snapshot_valid and classifies `no_failure_observed`.
 *                   billing_blocked is NOT green (AC2 inactive: no qualified CI equivalent counts).
 *   obligations     no open stage obligation for a stage that exists in this run (only future stages may stay open).
 *   migration order a migrations ticket merges only after its wave deps and every earlier migrations ticket merged.
 *   deploy coupling (AC4) verified BEFORE merge from the effective configuration: every repository environment, every
 *                   environment a workflow of the base tip or the head names, remote reusable workflows and org required
 *                   workflows. Each coupled environment is a deployment OBLIGATION recorded on the result (`deploy_obligations`,
 *                   ASTF-154; GitHub enforces the environment's own protection rules, this merge never deploys: deploy-ops.mjs adopts or runs the authorized deployment after SHIPPED); a coupling
 *                   it cannot determine is needs-owner-authority (`deploy_coupling_undetermined`, never assumed none);
 *                   an unreadable configuration is fail-closed (held, named reason), never assumed safe. The one exception
 *                   (owner 2026-11-29): a DEFINITE refusal (ghJson `refused`: HTTP 404 or a feature-unavailable 403) of the rules endpoint means no
 *                   ruleset, so no org required workflow rule to detect (recorded in the protection note), not a wait; any
 *                   other rules failure waits (`rules_unreadable`); environments, trees and workflow blobs stay fail-closed.
 * ASTF-156: a hard `ci_failed` of the published head (Manual validation or an Automatic attempt) is never a terminal record: it goes to
 * CI recovery (ci-recovery.mjs: one re-request of a never-started run, `ci.rerun`; else a diagnosis and a corrective deviation), and the
 * head's CI is read again as a new op, so the red capture `<input>.ci` (with its `ci_evidence`) stays as evidence.
 * Outcomes: authority -> needs-owner-authority (parked); hard -> prevented (this ticket only); pending -> held: a WAIT, never
 * counted or Blocked by count or duration (owner D11). The child's held result (no act marker) RE-ARMS the same op
 * (supervisor-journal rearm: one record per wait, `wait: { kind, cause, reason, count, since, last_at, keys }`, count/since/
 * last_at passive telemetry) and the next tick re-runs it with a fresh input. CI pending, an unreadable read, GitHub
 * unavailable or rate-limited, a moved engine state: all re-checked every tick (nothing local can see them end). Only a
 * journal-local cause (migration order) parks `no_progress` when it repeats with the engine seq and the merged set unchanged.
 * Only a genuine launch failure (no result and no marker, never released, never spawned, an unusable input) counts, and only
 * CONSECUTIVELY: publish-ops publishLaunchFailed re-arms the SAME op with the count (D11: telemetry, never a Block).
 *
 * UNQUALIFIED: Automatic Merge is off by default and has had no real run (fake gh and real local git only).
 * UNQUALIFIED (AC4 blind spot): a push-triggered deploy that uses secrets without a GitHub environment is invisible to the
 * coupling read unless its workflow shows a deploy-shaped key (deploy, deployment, workflow_call), which the scan treats as unknown.
 * The scan fails closed (UNKNOWN) on: flow mappings, anchors/aliases, complex `?` keys, escaped double-quoted keys, YAML tags
 * and directives, a second document, and `environment`/remote `uses:` not at a line start. Other YAML it reads line by line.
 * BRANCH PROTECTION IS OPTIONAL (owner 2026-11-29, ASSESS-AUTOMATIC-MERGE-BOUNDARY): it is never a prerequisite of Automatic
 * Merge. The rules (`rules/branches/<ref>`) and the classic summary of `branches/<ref>` are RECORDED in a `protection` note on
 * every result from that read on (not on an invalid input or the already-merged shortcut, which return before it), and what
 * they enforce is RESPECTED: their required check names must be present on the head, and a required merge queue is
 * `merge_queue_unsupported`. A missing protection or a DEFINITE refusal of the rules endpoint (HTTP 404, or a 403 saying the
 * feature is not available, the observed "Upgrade to GitHub Pro" wording: ghJson `refused`; never a permission, rate-limit,
 * abuse-detection or SAML 403) is "no extra
 * required names, no queue, org required workflows not checked": never a wait, never a park. MALFORMED is not missing: a
 * rule entry without a string type, a required_status_checks rule or classic summary without its documented lists, or a
 * protection flag that is not a boolean is a provider wait (`rules_unreadable`), like any OTHER rules failure (timeout, 5xx,
 * 429, any other 403, a malformed body): an undetected merge queue would enqueue the merge (exit 0) and take it out of Factory
 * control, and a dropped required name would merge without it. A rule of a DOCUMENTED type the Factory does not use is ignored
 * (GitHub still enforces it at merge time: at worst a benign refusal); a type outside the complete documented list (RULE_TYPES,
 * from the GitHub OpenAPI description) waits, named in the note, until the list gains it (a one-line change). The
 * BRANCH read itself (the live base tip, a plain repository read) is required: unreadable -> a wait (`base_tip_unreadable`).
 * INTERNAL MERGE SERIALIZATION (RCA-PR6B-SIBLING-HOLD-ROUND2): serialized at the ACT, not at the launch. Right before its
 * marker, the merge child exclusively creates the act CLAIM of its repository + base branch (`<wave journal dir>/merge-claims`,
 * claimOf). A claim held by another op -> nothing sent, no marker: the wait `sibling_merge_unsettled` (the op's wait cause in
 * the journal; never a Block, park or count). The final live-base re-read runs UNDER the claim, so a ticket that lost the race
 * sees the moved tip: `prevented: base_moved` (revalidation by succession), never a merge onto it. A merely waiting sibling
 * (CI pending, mergeable_state blocked) never holds the claim, so it holds nobody. settleMerge releases a claim whose holder is
 * recorded, waiting (sent nothing) or gone from the journal; a live or AMBIGUOUS holder keeps it, and so does a holder
 * Blocked `identity_unknown` (its child's group was never proven gone, so it may still send). The claim is published
 * atomically (a fsynced temp file hard-linked to the claim name: never visible empty); an unparseable claim is kept (an
 * unknown holder). OWNER ITEM: a Blocked ticket whose merge stays ambiguous (it may have landed), or whose merge op is Blocked
 * `identity_unknown`, holds every later same-repository, same-base ticket of the wave as a wait
 * (`sibling_merge_unsettled`) until the owner resolves that op. A claim that cannot be published at all (no hard links, a
 * permission error) is its own wait, `claim_publish_unsupported` (errno in the reason). WINDOWS: the process-exclusivity and
 * the behavioural publication tests run there too; the supervisor-level claim tests need the POSIX launcher and are skipped. SCOPE: per wave; a second Factory wave merging onto the same base is not
 * serialized against this one and is part of the accepted EXTERNAL-writer residual below.
 * BASE FRESHNESS, the boundary: the Factory guarantees the exact head (`--match-head-commit`; live PR head == pushed ==
 * reviewed commit) and Factory-side base freshness: the live base tip against the recorded base (`base_moved`), the
 * `mergeable_state` gate (`behind` -> `base_moved`), a final live-base re-read before the marker, the already-merged shortcut
 * counted only onto the recorded base, one merge op per head, the sibling serialization above and reconciliation of an ambiguous merge (never replayed).
 * It does NOT guarantee freshness against an EXTERNAL writer (anyone but this Factory's own serialized merges) between that last
 * check and `gh pr merge`: the merge call has no expected-BASE parameter (RCA-PR6B-BASE-ROUND2), so such a merge can land on a
 * moved base and is not undone. The owner accepts that EXTERNAL-writer residual only, where Branch Protection is absent; Branch Protection, when present (an up-to-date requirement the merging
 * token cannot bypass), is an ADDITIONAL guard: GitHub then refuses the stale merge (`provider_refused` below), never required.
 * OWNER NOTE (TRACK-A, documented, no code): a PR retargeted to another base after the reads is not bound at the merge
 * (reconcileMerge does not check base.ref).
 * The live tip compares and the last re-read before the marker only NARROW the window. After the marker, only a
 * DEFINITE provider refusal (a real non-zero exit, no timeout or signal, an allow-listed GitHub message: GITHUB_MERGE_REFUSALS)
 * confirmed by a read (open, unmerged, same head) is benign: `provider_refused`, the marker removed, the SAME op waits with
 * the provider message in its record. A timeout, transport or rate-limit error, or unknown message stays ambiguous.
 * BASE RENEWAL (ASTF-135): this step still never merges onto a moved base (`prevented: base_moved`, the op kept as history). On a
 * succession run the supervisor re-validates the base at `owner_publish` BEFORE this step runs again (supervisor.mjs baseSyncStep):
 * the moved base becomes a successor generation, SHIP_READY is renewed, and publication and this step run for the new head under
 * the generation's own op ids. RESIDUAL: a run without config.succession, or an unreadable remote at that check, keeps the
 * prevented record (the owner's), and an EXTERNAL merge between the last check and `gh pr merge` is the accepted residual above.
 *
 * reconcileMerge is ADAPTED from github/gh-aw d524e73976c150b58866318a480c51c70c927b9e
 * actions/setup/js/merge_pull_request_evidence.cjs (MIT License, Copyright GitHub, Inc.): ESM, injected client and logger;
 * nothing else of that file (its authorization-evidence policy) is used.
 *
 *   merge-ops.mjs run   --input <file>    (the detached merge child; prints one JSON result)
 *   merge-ops.mjs probe --input <file>    (a read-only probe of an ambiguous merge)
 */
import { obligations } from './engine-classification.mjs'; // ASTF-139
import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync, fsyncSync, closeSync, rmSync, readdirSync, linkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { scrubbedGitEnv } from './lib/git-env.mjs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isEntrypoint } from './harness.mjs';
import { readSnapshot } from './ci-snapshot.mjs';
import { classifySnapshot } from './ci-classify.mjs';
import { opId } from './supervisor-journal.mjs';
import { groupIdentity } from './engine-quiesce.mjs';
import { baseCandidate } from './engine-base-read.mjs';
import { publishLaunchFailed, actRefusal } from './publish-ops.mjs';
import { opResult } from './engine-attempts.mjs';
import { checkRuntime, readRunState } from './engine-runtime.mjs'; // ASTF-131
import { ciRecover, pacedRecheck, RERUN_OP, CORRECT_OP, CI_PENDING } from './ci-recovery.mjs'; // ASTF-156

const HERE = dirname(fileURLToPath(import.meta.url));
export const MERGE_OPS_SCRIPT = join(HERE, 'merge-ops.mjs');
export const MERGE_OP = 'merge';
export const PROBE_OP = 'merge.probe';
export const VALIDATE_OP = 'merge.validate';
export { RERUN_OP }; // ASTF-156: the one re-request of a red head whose runner never started (ci-recovery.mjs owns the name)
/** ASTF-143: validation failures that are the owner's merge preconditions, not missing assurance: a PR left with only these is SHIPPED. */
/** ASTF-135: the merge failures a confirmed base move explains (the old head against the moved base): recovered, never terminal. */
const BASE_DRIFT_CODES = new Set(['base_moved', 'pr_not_mergeable']);
const OWNER_MERGE_PRECONDITIONS = new Set(['mergeable_state:blocked', 'mergeable_state:behind', 'migration_order_pending', 'merge_method_unavailable', 'merge_queue_unsupported']);
const OPS = new Set([MERGE_OP, PROBE_OP, VALIDATE_OP, RERUN_OP]);
export const INPUT_SCHEMA = 'ship-ticket-merge-input-v2'; // v2 (ASTF-154): no `scope`; a v1 input is refused (merge_input_invalid)
export const RESULT_SCHEMA = 'ship-ticket-merge-result-v1';
export const ORIGIN = 'https://api.github.com';
export const GH_READ_TIMEOUT_MS = 60 * 1000;
export const MERGE_CALL_TIMEOUT_MS = 120 * 1000;
/** Engine risk labels (harness.mjs RISK_EVIDENCE keys) that imply an AC1 sensitive class. Exact table; any other label maps to none. */
export const RISK_LABEL_CLASSES = Object.freeze({ payments: 'payments', migration: 'migrations', schema: 'migrations', tenancy: 'rls' });
const SHA40 = /^[0-9a-f]{40}$/;
const MERGE_SHA = /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/;
const SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

// ------------------------------------------------------------------------------------------------- AC1 choice (pure)

/**
 * The engine's risk labels of a run: the same union gate.mjs riskLabels reads (the recorded `risk_labels`, the ticket-level
 * `config.riskLabels` and every node's `risk`), so a label on any one of them raises its class.
 */
export function riskLabelsOf(S) {
  const arr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  const nodes = isObj(S?.nodes) ? Object.values(S.nodes) : Array.isArray(S?.nodes) ? S.nodes : [];
  return [...new Set([...arr(S?.risk_labels), ...arr(S?.config?.riskLabels), ...nodes.flatMap((n) => arr(n?.risk))])].sort();
}

/** The ticket's sensitive classes: declared (manifest merge_class) plus mapped from the engine's risk labels. */
export function ticketClasses(t, S) {
  const declared = isObj(t?.merge_class) ? t.merge_class : null;
  const mapped = riskLabelsOf(S).map((l) => RISK_LABEL_CLASSES[l]).filter(Boolean);
  return { declared, classes: [...new Set([...(declared?.sensitive ?? []), ...mapped])].sort() };
}

/**
 * AC1 (ASTF-154, B31): ONE delivery choice. A ticket is covered exactly when the run-start manifest recorded the explicit
 * `merge_strategy: automatic`; absent or `owner` is Manual (Automatic is never inferred). There is no per-class scope or
 * re-approval matrix: a sensitive change (migrations, payments, RLS) is governed by the repository's native policy (its required
 * checks and reviews, enforced by GitHub at the merge) and by every §7.2 condition below. The classes are still derived, for
 * the migration merge order only. -> { ok, reasons, classes }.
 */
export function coverage(manifest, t, S) {
  const reasons = manifest?.merge_strategy === 'automatic' ? [] : ['strategy_not_automatic'];
  return { ok: reasons.length === 0, reasons, classes: ticketClasses(t, S).classes };
}

// ------------------------------------------------------------------------------------------------- PR-6a publication seam

/**
 * The merge target from PR-6a's publication record (publish-ops.mjs publishStep `published`, built from its recorded commit,
 * push and pr ops of the reviewed candidate): { candidate, commit, pushed: { remote, ref, oid }, pr: { repo, number, url, base } }.
 * PR-6a adopted the PR only on headRefOid == the pushed OID, and pushed only the adopted commit whose content is candidate X;
 * here the head is that OID and must equal the adopted commit. -> { ok, reason } | { ok, repo, number, head_sha, base }.
 */
export function publicationOf(rec) {
  if (!isObj(rec)) return { ok: false, reason: 'pr_not_recorded' };
  const pr = rec.pr, oid = rec.pushed?.oid;
  if (!(isObj(pr) && typeof pr.repo === 'string' && SLUG.test(pr.repo) && Number.isSafeInteger(pr.number) && pr.number > 0 && typeof pr.base === 'string' && pr.base && SHA40.test(oid ?? '')))
    return { ok: false, reason: 'pr_record_malformed' };
  if (rec.commit !== oid) return { ok: false, reason: 'push_not_recorded_for_head' };
  return { ok: true, repo: pr.repo, number: pr.number, head_sha: oid, base: pr.base };
}

// ------------------------------------------------------------------------------------------------- conditions (pure)

const hard = (code, detail = null) => ({ code, kind: 'hard', detail });
const pending = (code, detail = null) => ({ code, kind: 'pending', detail });
const authority = (code, detail = null) => ({ code, kind: 'authority', detail });

/**
 * The recorded range of the run: the freeze base of record (identity stage), else the pinned base. ASTF-156: a run with NO pinned base
 * (no S.base: config.pinnedBase absent, the default) has the range it was REVIEWED and proven on: the publication's base branch
 * `baseRef` and the merge base the review freeze recorded (S.freeze.merge_base), as both the merge base AND the tip of record, and only
 * while the local proof of record ran against that same merge base (S.local_proof.inputs.merge_base). The candidate id is a delta
 * digest, so a branch moved onto another base keeping its bytes keeps it: a proof on a merge base the review never saw (or a record
 * without the reviewed merge base) binds no range (range_unbound). A base that advanced since fails closed live (base_moved, range_moved).
 */
export const recordedBase = (S, baseRef = null) => [S?.ship_ready?.base, S?.freeze?.base, S?.base].find((b) => isObj(b) && SHA40.test(b.sha ?? '') && SHA40.test(b.merge_base ?? '') && typeof b.ref === 'string')
  ?? (S?.base == null && typeof baseRef === 'string' && baseRef && SHA40.test(S?.freeze?.merge_base ?? '') && S?.local_proof?.inputs?.merge_base === S.freeze.merge_base
    ? { ref: baseRef, sha: S.freeze.merge_base, merge_base: S.freeze.merge_base } : null);

const REJECTED = new Set(['reject — factually wrong', 'reject — out of scope', 'not applicable']);
/**
 * ASTF-156 (owner decision; BRD 12.4, 12.5): the review gate's final disposition is authoritative. A second opinion that said FAIL is
 * settled when the ACCEPTED original passed, nothing overflowed, and EVERY one of its findings was rejected (the gate refuses a
 * rejection without evidence). Not a waiver: a finding to fix, none listed, or a confirmation's FAIL still refuses.
 */
const secondOpinionSettled = (r) => {
  if (r.second_opinion_outcome === 'PASS') return true;
  if (r.second_opinion_outcome !== 'FAIL' || r.kind !== 'original' || r.overflow !== false) return false;
  const theirs = (r.findings ?? []).filter((x) => x?.source === r.second_opinion_route);
  return theirs.length > 0 && theirs.every((x) => REJECTED.has(x.disposition));
};

/** Conditions read from the engine state alone, for candidate X (`baseRef`: the publication's base branch, recordedBase). */
export function engineFailures(S, X, baseRef = null) {
  const f = [];
  if (typeof X !== 'string' || !X) return [hard('candidate_unknown')];
  const last = (S?.review_chain ?? []).at(-1);
  if (!last || !['original', 'confirmation'].includes(last.kind) || last.outcome !== 'PASS') f.push(hard('review_not_passed', last ? `${last.kind} ${last.outcome}` : 'no review'));
  else {
    if (last.candidate_id !== X || S.freeze?.candidate !== X) f.push(hard('review_not_exact_head', `review ${last.candidate_id}, freeze ${S.freeze?.candidate}, head candidate ${X}`));
    // AC3: an independent second opinion that passed, or whose every finding was refuted, on that same record; a primary PASS alone (or no recorded verdict) is not one
    // ASTF-139 (BRD 4.4, 12.2): a run whose classification owes one review (explicit low + STANDARD, nothing sensitive) merges on that one; any other run needs the second
    if (obligations(S?.classification ?? null, S).reviewers === 2 && (!(typeof last.second_opinion_route === 'string' && last.second_opinion_route) || !secondOpinionSettled(last)))
      f.push(hard('second_opinion_pass_unproven', `second_opinion_outcome ${JSON.stringify(last.second_opinion_outcome ?? null)}`));
  }
  const lp = S?.local_proof;
  if (!isObj(lp) || lp.candidate_id !== X) f.push(hard('local_gates_not_on_final_head', `local_proof ${lp?.candidate_id ?? null}`));
  else if (!Array.isArray(lp.commands) || !lp.commands.length || !lp.commands.every((c) => c?.result === 'pass' && c.exit_code === 0)) f.push(hard('local_gates_not_green'));
  if (S?.ship_ready?.candidate_id !== X) f.push(hard('ship_ready_not_on_final_head'));
  if (!recordedBase(S, baseRef)) f.push(hard('range_unbound', 'no recorded base (ref, tip, merge-base): the gates cannot be bound to the final range'));
  const st = S?.stage;
  if (st !== undefined) {
    const stages = Array.isArray(st?.stages) ? st.stages : null;
    const open = (Array.isArray(st?.obligations) ? st.obligations : []).filter((o) => o?.status === 'open');
    if (!stages || !Array.isArray(st.obligations)) f.push(hard('stage_record_unreadable'));
    else for (const o of open) if (stages.includes(o.deferred_stage) || o.deferred_stage === st.merge_stage) f.push(hard('current_stage_obligation_open', o.row));
  }
  return f;
}

/** Live PR and range against the recorded publication and base. */
export function prFailures(pr, cmp, input, S) {
  const f = [];
  if (!isObj(pr)) return [pending('pr_unreadable')];
  if (pr.number !== input.number || String(pr.base?.repo?.full_name ?? '').toLowerCase() !== input.repo.toLowerCase()) f.push(hard('pr_identity_mismatch'));
  if (pr.merged === true) f.push(hard('pr_already_merged'));
  else if (pr.state !== 'open') f.push(hard('pr_not_open', pr.state));
  if (pr.draft === true) f.push(hard('pr_draft'));
  // GitHub computes mergeability asynchronously: null (or absent) is a WAIT before the act, never a merge attempt (D11)
  if (pr.merged !== true && pr.state === 'open') {
    if (pr.mergeable === false) f.push(hard('pr_not_mergeable', pr.mergeable_state ?? null));
    else if (pr.mergeable !== true) f.push(pending('mergeability_unknown', pr.mergeable_state ?? null));
    else if (pr.mergeable_state === 'behind') f.push(hard('base_moved', 'mergeable_state behind: the base advanced'));
    // clean/has_hooks proceed; unstable is read from the commit statuses (runMerge); anything else (blocked: a required review,
    // CODEOWNERS, signatures; unknown; absent) is a WAIT before the marker, never a merge attempt GitHub would refuse
    else if (!['clean', 'has_hooks', 'unstable'].includes(pr.mergeable_state)) f.push(pending(`mergeable_state:${pr.mergeable_state ?? 'unknown'}`));
  }
  if (pr.head?.sha !== input.head_sha) f.push(hard('head_moved', `PR head ${pr.head?.sha}, evaluated ${input.head_sha}`));
  const B = recordedBase(S, input.base);
  if (B) {
    if (pr.base?.ref !== B.ref.replace(/^refs\/heads\//, '')) f.push(hard('base_ref_mismatch', `${pr.base?.ref} vs ${B.ref}`)); // the pinned ref is a remote branch name
    if (pr.base?.sha !== B.sha) f.push(hard('base_moved', `base tip ${pr.base?.sha}, recorded ${B.sha}: a moved base needs revalidation (successor generation)`));
    const mb = cmp?.merge_base_commit?.sha;
    if (!SHA40.test(mb ?? '')) f.push(pending('merge_base_unreadable'));
    else if (mb !== B.merge_base) f.push(hard('range_moved', `merge-base ${mb}, recorded ${B.merge_base}`));
  }
  return f;
}

/** ASTF-198: the back-off steps of an unconcluded CI re-read (1, then 2 minutes). */
const CI_RECHECK_STEPS = 2;
/** ASTF-175: the slow back-off step of a named external-prerequisite wait (HOLD_RETRY_BASE_MS * 2^3: 8 minutes between reads). */
const PREREQUISITE_RECHECK_STEPS = 4;
/** ASTF-175: the validation failures that are a failed provider (gh) read: diagnosed (diagnoseGh) and routed, never a bare hand-off. */
const GH_READ_FAILURES = new Set(['pr_unreadable', 'merge_base_unreadable', 'rules_unreadable', 'base_tip_unreadable', 'ci_unreadable', 'ci_status_unreadable', 'deploy_coupling_unreadable', 'repo_settings_unreadable']);

const ghReadFailure = (f) => f?.kind === 'pending' && GH_READ_FAILURES.has(f.code);
/**
 * ASTF-175 (PO 2026-12-09): the deterministic diagnosis of a failed provider read, by read-only gh calls through the same runner, the
 * network-independent question last. (1) The API's rate_limit read: a timeout or an exit with no HTTP status -> unreachable; 5xx ->
 * provider_unavailable; 429, a rate-limit text or 0 remaining -> rate_limited; 401 -> credentials; any other 4xx answers nothing
 * about reachability and falls through. (2) The repository read: the same guards; 404, or a 403 "not accessible" -> repo_not_accessible;
 * a 403 of a rate limit, abuse detection or secondary limit -> rate_limited; a SAML 403 -> sso_authorization. (3) A 401 of the failed read
 * itself -> credentials. (4) `gh auth status` failing on a definite "not logged in" (never a timeout or a bare exit, which need the network)
 * while the API answered -> credentials. (5) A timeout, rate limit or 5xx of the failed read -> provider_unavailable; anything else (an
 * unparsable or malformed answer, a 404 of this endpoint alone) -> read_specific. The signature is the class and the shape of the failed
 * reads (shas and long numbers elided): the supervisor's ladder compares it. -> { class, why, signature, evidence }.
 */
export function diagnoseGh(gh, repo, failures, evidence = []) {
  const reads = failures.filter(ghReadFailure);
  const shape = (d) => String(d ?? '').replace(/\b[0-9a-f]{40}\b/g, '<sha>').replace(/\b\d{5,}\b/g, '<n>');
  const out = (cls, why) => ({ class: cls, why, signature: `${cls}|${reads.map((f) => `${f.code}:${shape(f.detail)}`).sort().join(',')}`, evidence: evidence.slice(0, 5) });
  // a probe's answer -> a class, or null (it says nothing: fall through)
  const probe = (r, what, text) => {
    if (r.ok) return null;
    const why = String(r.reason ?? ''), http = /\bHTTP (\d{3})\b/.exec(why)?.[1] ?? null, said = `${what}: ${why}${text ? ` (${text.split('\n')[0].slice(0, 120)})` : ''}`;
    if (why === 'timeout' || (/^exit/.test(why) && !http)) return out('unreachable', `the provider API is not reachable (${said})`);
    if (/^5/.test(http ?? '')) return out('provider_unavailable', `the provider answers a server error (${said})`);
    if (http === '429' || /rate limit/i.test(why) || /rate limit|abuse detection|secondary rate/i.test(text ?? '')) return out('rate_limited', `the provider rate-limits gh (${said})`);
    if (http === '401') return out('credentials', `the provider refuses gh's credentials (${said})`);
    if (http === '403' && /SAML/i.test(text ?? '')) return out('sso_authorization', `the token is not authorized for the organization's SAML single sign-on (${said})`);
    return null;
  };
  const rl = readValidated(gh, 'rate_limit', 'rate_limit');
  const a = probe(rl, 'rate_limit', READS.last?.path === 'rate_limit' ? READS.last.response : '');
  if (a) return a;
  if (rl.ok && rl.value.resources.core.remaining === 0) return out('rate_limited', 'the provider API rate limit is exhausted (rate_limit: 0 remaining)');
  const rp = readValidated(gh, 'repo', `repos/${repo}`);
  const text = READS.last?.path === `repos/${repo}` ? READS.last.response : '';
  const b = probe(rp, `repos/${repo}`, text);
  if (b) return b;
  if (!rp.ok && (rp.refused || /\bHTTP (403|404)\b/.test(rp.reason ?? ''))) return out('repo_not_accessible', `the authenticated gh account cannot read ${repo} (${rp.reason}${text ? `: ${text.split('\n')[0].slice(0, 120)}` : ''})`);
  if (reads.some((f) => /\bHTTP 401\b/.test(String(f.detail ?? '')))) return out('credentials', 'the failed read was refused as unauthenticated (HTTP 401)');
  const auth = gh(['auth', 'status']);
  if (auth.status !== 0 && !auth.timedOut && /not logged in|gh auth login|authentication failed|token .*invalid/i.test(String(auth.stderr ?? '')))
    return out('credentials', `gh is not logged in (gh auth status: ${String(auth.stderr ?? '').trim().split('\n')[0].slice(0, 160)})`);
  if (reads.some((f) => /\btimeout\b|rate limit|\bHTTP 5\d\d\b/i.test(String(f.detail ?? '')))) return out('provider_unavailable', 'gh is authenticated and the provider reachable; the failed read answered a timeout, a rate limit or a server error');
  return out('read_specific', `gh is authenticated, the provider reachable and ${repo} readable: the failure is this read's own`);
}

/**
 * CI: green only for a valid snapshot of the exact head that classifies no_failure_observed, with no workflow run of the head
 * still in progress and every REQUIRED check present among its check runs (the names requiredChecks could read; none when
 * Branch Protection is absent or unreadable: every check run and workflow run of the head is still evaluated). Billing is never
 * green (AC2). `ci` = { incomplete: [run ids], names: [check-run names], required: [contexts] } (optional for a pure call).
 */
export function ciFailures(snapshot, classification, head, ci = {}) {
  // a run of the head still in progress (a late job, a re-run of a red check) always WAITS first: its outcome is not known yet
  if ((ci.incomplete ?? []).length) return [pending('ci_runs_in_progress', ci.incomplete.join(', '))];
  const valid = isObj(snapshot) && snapshot.state === 'snapshot_valid' && snapshot.head_sha === head;
  const c = valid ? classification?.classification : null;
  if (c === 'billing_blocked') return [pending('ci_billing_blocked', 'AC2: no qualified CI equivalent counts; prevented until valid CI evidence exists')];
  // a COMPLETED red check of this head is terminal whether or not the snapshot (job inputs, billing evidence) is complete
  if ((ci.failed ?? []).length) return [hard('ci_failed', ci.failed.join(', '))];
  if (!valid) return [pending('ci_not_green', `snapshot ${snapshot?.state ?? 'unread'}: ${(snapshot?.reasons ?? []).slice(0, 3).join(', ')}`)];
  if (c === 'no_failure_observed') {
    const missing = (ci.required ?? []).filter((r) => !(ci.names ?? []).includes(r));
    return missing.length ? [pending('required_check_missing', missing.join(', '))] : [];
  }
  // owner Q2: a COMPLETED red check (the latest run of that check concluded failure/timed_out/startup_failure, every run of the
  // head completed) is a real condition, not a wait: prevented, naming the checks. Whatever the advisory class says.
  const red = ci.failed ?? [];
  if (red.length || c === 'failed_code' || c === 'ci_mixed_execution') return [hard('ci_failed', red.length ? red.join(', ') : c)];
  return [pending('ci_not_green', c ?? 'unclassified')];
}

/**
 * The tickets before `key` in the manifest that are migrations tickets: declared, or raised by their own engine labels
 * (`stateOf(key)`); an unreadable state counts as a migration (fail closed: the later ticket waits).
 */
export function earlierMigrations(manifest, key, stateOf) {
  const order = manifest.tickets.map((x) => x.key);
  return manifest.tickets.slice(0, Math.max(order.indexOf(key), 0)).filter((x) => {
    let S;
    try { S = stateOf(x.key); } catch { return true; }
    if (!isObj(S)) return true; // the production reader returns null on a failed read: unknown is a potential migration
    return ticketClasses(x, S).classes.includes('migrations');
  }).map((x) => x.key);
}

/** Migration merge order: a migrations ticket waits for its wave deps and every earlier migrations ticket. */
export function migrationFailures(input) {
  if (!input.classes.includes('migrations')) return [];
  const merged = new Set(input.merged ?? []);
  const waiting = [...(input.ticket.deps ?? []), ...input.earlier_migrations].filter((k) => !merged.has(k));
  return waiting.length ? [pending('migration_order_pending', waiting.join(', '))] : [];
}

// ------------------------------------------------------------------------------------------------- deploy coupling (AC4)

/**
 * The environments a workflow file can deploy to, by a line scan for the `environment` key (block, flow or scalar form) and
 * job-level calls of a REMOTE reusable workflow. It only ever ADDS coupling (over-approximates): it never clears a repository,
 * and anything it cannot name (an expression, an unresolved mapping, a remote reusable workflow) is `unknown`.
 */
export function workflowCoupling(text) {
  const envs = new Set(), unknown = [];
  const lines = String(text).split(/\r?\n/);
  const clean = (v) => v.replace(/\s+#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2');
  // FAIL CLOSED on YAML a line scan cannot read with confidence (no YAML parser here): flow mappings, anchors and aliases and a
  // second document are UNKNOWN; the deploy-shaped keys (deploy, deployment, workflow_call) and an `environment` or remote
  // reusable `uses:` anywhere but at a line start are UNKNOWN too. Unknown -> coverage not verified -> never auto-merged.
  const structural = (l) => l.replace(/\$\{\{.*?\}\}/g, 'X').replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g, 'X').replace(/(^|\s)#.*$/, '$1');
  let seen = false;
  for (let i = 0; i < lines.length; i++) {
    const l = structural(lines[i]);
    if (/^(---|\.\.\.)\s*$/.test(lines[i]) && seen) unknown.push(`multi_document@${i + 1}`);
    if (/\S/.test(l)) seen = true;
    if (l.includes('{')) unknown.push(`flow_mapping@${i + 1}`);
    if (/(?:^\s*|:\s+|^\s*-\s+)[&*][A-Za-z0-9_-]/.test(l)) unknown.push(`anchor_or_alias@${i + 1}`);
    if (/^\s*(?:-\s+)?\?(?:\s|$)/.test(l)) unknown.push(`complex_key@${i + 1}`);
    if (/"(?:[^"\\]|\\.)*\\(?:[^"\\]|\\.)*"\s*:/.test(lines[i])) unknown.push(`escaped_key@${i + 1}`);
    if (/(?:^|[\s:,[{-])!{1,2}[A-Za-z<]/.test(l) || /^%/.test(lines[i])) unknown.push(`yaml_tag_or_directive@${i + 1}`);
    for (const k of lines[i].replace(/(^|\s)#.*$/, '$1').matchAll(/(?:^|[\s{,[])["']?(deploy|deployment|workflow_call)["']?\s*:/g)) unknown.push(`deploy_key:${k[1]}@${i + 1}`);
    if (/[^\s-][^#]*?[\s{,[]["']?environment["']?\s*:/.test(lines[i].replace(/(^|\s)#.*$/, '$1'))) unknown.push(`environment_not_line_start@${i + 1}`);
    const inl = /[^\s-][^#]*?[\s{,[]uses\s*:\s*["']?([^\s,}"']+)/.exec(lines[i]);
    if (inl && inl[1].includes('.github/workflows/') && !inl[1].startsWith('./')) unknown.push(`remote_reusable_workflow:${inl[1]}`);
  }
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s+)?(["']?)environment\2\s*:(.*)$/.exec(lines[i]);
    if (m) {
      let value = clean(m[3]);
      if (value === '') { // block mapping: its `name:` on a deeper line, before the indentation returns to the key's
        for (let j = i + 1; j < lines.length; j++) {
          if (!/^\s*\S/.test(lines[j]) || /^\s*#/.test(lines[j])) continue;
          if (lines[j].match(/^\s*/)[0].length <= m[1].length) break;
          const n = /^\s*name\s*:(.*)$/.exec(lines[j]);
          if (n) { value = clean(n[1]); break; }
        }
      } else if (value.startsWith('{')) value = clean(/name\s*:\s*([^,}]+)/.exec(value)?.[1] ?? '');
      if (!value || value.includes('${{')) unknown.push(`environment_unresolved@${i + 1}`); else envs.add(value);
    }
    const u = /^\s*(?:-\s+)?(["']?)uses\1\s*:(.*)$/.exec(lines[i]); // a quoted key too (ASTF-154 Codex #2)
    if (u) { const v = clean(u[2]); if (v.includes('.github/workflows/') && !v.startsWith('./')) unknown.push(`remote_reusable_workflow:${v}`); }
  }
  return { environments: [...envs].sort(), unknown };
}

/**
 * AC4 (ASTF-154) over the effective configuration reads: the deployment obligations native policy attaches to the merge.
 * -> { determined, obligations, unknown }. `obligations`: every environment the merge can deploy to (repository environments and
 * those the base tip's or head's workflows name); GitHub enforces each environment's own protection rules, the Factory runs no
 * deployment. `determined` is false when any coupling is unknown: an undeterminable obligation is never assumed absent.
 * OVER-APPROXIMATION (accepted, ASTF-154 review): every repository environment and every named one counts, even one only a
 * manual `workflow_dispatch` deploys to; that never closes early: an environment no merge-triggered deployment reaches stays `pending`
 * (ASTF-158 observes the deployments that actually exist; it does not narrow this set, which would fail open).
 */
export function deployCoupling({ environments, workflowTexts, rules }) {
  const coupled = new Set(environments);
  const unknown = [];
  for (const [path, text] of Object.entries(workflowTexts)) {
    const w = workflowCoupling(text);
    for (const e of w.environments) coupled.add(e);
    unknown.push(...w.unknown.map((u) => `${path}:${u}`));
  }
  if (rules.some((r) => r?.type === 'workflows')) unknown.push('org_required_workflows');
  return { determined: unknown.length === 0, obligations: [...coupled].sort(), unknown };
}

/**
 * ASTF-158 (BRD 16.4): the events a workflow file runs on, as plain names -> string[] | null. Only the plain forms are read (a scalar, a flow
 * list, a block list, a block mapping of plain keys); anything else (a quoted key, a flow mapping, an anchor, no `on`) is null: unknown.
 */
export function workflowEvents(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '$1').replace(/\s+$/, ''));
  const i0 = lines.findIndex((l) => /^on\s*:/.test(l));
  if (i0 < 0) return null;
  const rest = lines[i0].replace(/^on\s*:/, '').trim();
  const plain = /^[A-Za-z_]+$/;
  if (rest) { const v = /^\[(.*)\]$/.test(rest) ? rest.slice(1, -1).split(',').map((x) => x.trim()) : [rest]; return v.length && v.every((x) => plain.test(x)) ? v : null; }
  const body = [];
  for (let i = i0 + 1; i < lines.length && (lines[i] === '' || /^\s/.test(lines[i]) || /^-\s/.test(lines[i])); i++) if (lines[i] !== '') body.push(lines[i]);
  if (!body.length) return null;
  const ind = (l) => l.match(/^\s*/)[0].length, top = Math.min(...body.map(ind));
  const out = [];
  for (const l of body.filter((x) => ind(x) === top)) {
    const m = /^\s*(?:-\s+)?([A-Za-z_]+)\s*:?\s*$/.exec(l) ?? /^\s*([A-Za-z_]+)\s*:\s*\S.*$/.exec(l);
    if (!m) return null;
    out.push(m[1]);
  }
  return out;
}
/** A workflow only a person starts (`workflow_dispatch` and nothing else, read with confidence): the project's manual / per-release strategy. */
export const manualOnly = (text) => { const e = workflowEvents(text); return Array.isArray(e) && e.length > 0 && e.every((x) => x === 'workflow_dispatch'); };
/**
 * ASTF-158 (BRD 16.2, 16.4): which of the coupling `candidates` a merge OWES. Dropped only on positive evidence: the approved plan does not
 * declare it AND (every workflow naming it is manual-only, i.e. the project deploys it by hand: its own release strategy; or no workflow names it and
 * the project has no deployment record of it at all, `history(env) === false`). Everything else, and anything unreadable, stays required.
 * -> { required, dropped: { env: reason }, named: [envs a workflow names] }
 */
export function requiredEnvironments({ candidates, workflowTexts, declared = [], history }) {
  const named = {};
  for (const text of Object.values(workflowTexts)) for (const e of workflowCoupling(text).environments) (named[e] ??= []).push(text);
  const required = [], dropped = {};
  for (const env of candidates) {
    if (declared.includes(env)) required.push(env);
    else if (named[env]) { if (named[env].every(manualOnly)) dropped[env] = 'manual_workflow_only'; else required.push(env); }
    else if (history(env) === false) dropped[env] = 'never_deployed';
    else required.push(env);
  }
  return { required, dropped, named: Object.keys(named).sort() };
}
/** Does the project hold ANY deployment record of `env` (whatever its ref or task)? true | false (an empty list) | null (unreadable). */
export function readEnvironmentHistory(gh, repo, env) {
  const r = readValidated(gh, 'deployments', `repos/${repo}/deployments?environment=${encodeURIComponent(env)}&per_page=${DEPLOY_LIST_MAX}`);
  return r.ok ? r.value.length > 0 : null;
}

// ------------------------------------------------------------------------------------------------- gh client

/** The default `gh` runner of a child: argv only (no shell), bounded, non-interactive. */
export const ghRunner = (env = process.env) => (args, timeout = GH_READ_TIMEOUT_MS) => {
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, env: { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' } });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', timedOut: r.error?.code === 'ETIMEDOUT', error: r.error?.code ?? null, signal: r.signal ?? null };
};
/**
 * One read-only `gh api` call -> { ok, value } | { ok: false, reason, refused }. `pages`: --paginate --slurp (an array of pages).
 * The reason keeps the `HTTP nnn` gh prints on stderr. `refused` is a DEFINITE "not available here": HTTP 404 (the resource or
 * feature is missing), or an HTTP 403 whose message says the feature is not available. Source: on the consumer
 * repository, rulesets returned 403 "Upgrade to GitHub Pro" and branch protection 404 (OBSERVED, ASSESS-STORECRAFT-CICD-
 * 2026-11-29 :98/:408). Only that wording counts: `Resource not accessible by integration` is a token PERMISSION failure, not
 * an unavailable feature, so it WAITS like every other 403 (a rate limit, abuse detection, SAML enforcement) and a timeout.
 */
function ghJson(gh, path, { pages = false } = {}) {
  // ASTF-175: the changed read approach of the diagnosis ladder is the SAME read (same pagination, same completeness checks) with the
  // API's explicit media type and version headers; nothing else changes, so it can never accept less evidence than the normal read
  const r = gh(['api', ...(pages ? ['--paginate', '--slurp'] : []), ...(READS.alternate ? ALTERNATE_HEADERS : []), path]);
  READS.last = { path, response: String((r.status === 0 ? r.stdout : r.stderr) ?? '').trim().slice(0, 300) };
  if (r.status !== 0) {
    const http = /\bHTTP (\d{3})\b/.exec(String(r.stderr ?? ''))?.[1] ?? null, limited = /rate limit/i.test(String(r.stderr ?? ''));
    return { ok: false, reason: r.timedOut ? 'timeout' : `exit ${r.status ?? r.error}${http ? `: HTTP ${http}` : ''}${limited ? ' (rate limit)' : ''}`,
      refused: !r.timedOut && !limited && (http === '404' || (http === '403' && /Upgrade to GitHub Pro or make this repository public to enable this feature/i.test(String(r.stderr ?? '')))) };
  }
  try { return { ok: true, value: JSON.parse(r.stdout) }; } catch { return { ok: false, reason: 'not_json' }; }
}
/**
 * A paginated list read (RCA-AMB-COUPLING-READS: completeness is checked HERE, once, for every caller) -> { ok, items } |
 * { ok: false, reason, refused }. The pages must be a non-empty array, every page must carry the list (`key`, or the page
 * itself), every page before the last must be full (`per_page`), and when pages carry `total_count` every total must be the
 * same safe integer and equal the collected items. Anything else is incomplete: `{ ok: false }`, never a partial list.
 */
function ghList(gh, path, key = null, perPage = 100, requireTotal = false) {
  const r = ghJson(gh, path, { pages: true }); // (called only by readValidated)
  if (!r.ok) return r;
  if (!Array.isArray(r.value) || !r.value.length) return { ok: false, reason: 'no pages' };
  const lists = r.value.map((p) => (key === null ? p : isObj(p) ? p[key] : null));
  if (!lists.every(Array.isArray)) return { ok: false, reason: `pages malformed (${key ?? 'list'})` };
  if (lists.slice(0, -1).some((l) => l.length !== perPage)) return { ok: false, reason: 'incomplete: a short page before the last' };
  const items = lists.flat();
  const totals = key === null ? [] : r.value.map((p) => p.total_count);
  if (requireTotal && totals.some((n) => n === undefined)) return { ok: false, reason: 'incomplete: a page without its documented total_count' };
  if (totals.some((n) => n !== undefined) && !(totals.every((n) => Number.isSafeInteger(n) && n >= 0) && new Set(totals).size === 1 && totals[0] === items.length))
    return { ok: false, reason: `incomplete: ${items.length} items, total_count ${JSON.stringify([...new Set(totals)])}` };
  return { ok: true, items, pages: r.value };
}

/*
 * THE PROVIDER-READ REGISTRY (RCA-AMB-COUPLING-READS, round 2): every GitHub endpoint this module reads, with the DOCUMENTED
 * fields it relies on (required unless the key ends in `?`), their types and enumerated values. Extra, undocumented keys are
 * allowed (GitHub adds fields); a missing, mistyped or unknown-enum documented field makes the whole read UNREADABLE (each
 * caller's existing wait), never a throw. `pages`: a paginated list (ghList completeness) whose items are `item`; `null` =
 * pages that are arrays themselves. Every read goes through readValidated (a test scans this file for any other read).
 */
const V = {
  str: (v) => typeof v === 'string', nstr: (v) => typeof v === 'string' && v !== '', int: (v) => Number.isSafeInteger(v) && v >= 0,
  bool: (v) => typeof v === 'boolean', sha: (v) => typeof v === 'string' && SHA40.test(v), any: () => true,
  nullable: (p) => (v) => v === null || p(v), oneOf: (...xs) => (v) => xs.includes(v), arr: (p) => (v) => Array.isArray(v) && v.every(p),
  obj: (shape) => (v) => isObj(v) && Object.entries(shape).every(([k, p]) => (k.endsWith('?') ? !Object.hasOwn(v, k.slice(0, -1)) || p(v[k.slice(0, -1)]) : Object.hasOwn(v, k) && p(v[k]))),
};
const RSC_LIST = V.arr(V.obj({ context: V.nstr }));
/**
 * The COMPLETE documented repository rule types: the 25 `type` enums of `repository-rule-detailed` (the GET rules/branches item)
 * in github/rest-api-description api.github.com.json at d560905bbf50d79e40d6a006ce2e5834cfd86a31 (fetched 2026-11-29). The
 * three that matter here are enforced (required_status_checks names, merge_queue, workflows); every other DOCUMENTED type is
 * ignored: GitHub itself still enforces it at merge time, so an ignored rule can only produce a benign refusal, never an unsafe
 * merge. Only a type NOT in this list (a new GitHub rule, or an empty or non-string type) waits, named in the note; adding the
 * new type here (one line) releases it. Trade-off: liveness for a brand-new rule type in exchange for never misreading one.
 */
export const RULE_TYPES = Object.freeze(['branch_name_pattern', 'code_coverage', 'code_quality', 'code_scanning', 'commit_author_email_pattern',
  'commit_message_pattern', 'committer_email_pattern', 'copilot_code_review', 'creation', 'deletion', 'file_extension_restriction', 'file_path_restriction',
  'license_compliance_scanning', 'max_file_path_length', 'max_file_size', 'merge_queue', 'non_fast_forward', 'pull_request', 'required_deployments',
  'required_linear_history', 'required_signatures', 'required_status_checks', 'tag_name_pattern', 'update', 'workflows']);
/** The documented conclusions of a COMPLETED workflow run; a run not completed has a null conclusion. */
const RUN_CONCLUSIONS = Object.freeze(['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'neutral', 'action_required', 'stale', 'startup_failure']);
export const PROVIDER_READS = Object.freeze({
  pull: { body: V.obj({ number: V.int, state: V.nstr, merged: V.bool, 'draft?': V.bool, mergeable: V.nullable(V.bool), mergeable_state: V.nstr,
    merge_commit_sha: V.nullable(V.str), head: V.obj({ sha: V.sha }), base: V.obj({ ref: V.nstr, sha: V.sha, repo: V.obj({ full_name: V.nstr }) }) }) },
  compare: { body: V.obj({ merge_base_commit: V.obj({ sha: V.sha }) }) },
  branch: { body: V.obj({ name: V.nstr, protected: V.bool, commit: V.obj({ sha: V.sha }), 'protection?': V.obj({}) }) },
  // the classic summary of a PROTECTED branch (branch.protection.required_status_checks), validated by requiredChecks
  branch_protection_summary: { within: 'branch', body: V.obj({ 'enforcement_level?': V.nstr, contexts: V.arr(V.nstr), checks: RSC_LIST }) },
  rules: { pages: null, item: (r) => V.obj({ type: V.oneOf(...RULE_TYPES) })(r) && (r.type !== 'required_status_checks' || V.obj({ parameters: V.obj({ required_status_checks: RSC_LIST }) })(r)) },
  status: { body: V.obj({ state: V.nstr, statuses: V.arr(V.obj({ context: V.nstr, state: V.oneOf('error', 'failure', 'pending', 'success') })) }) },
  workflow_runs: { pages: 'workflow_runs', total: true, item: (r) => V.obj({ id: V.int, status: V.nstr, head_sha: V.sha, conclusion: V.nullable(V.nstr), 'run_attempt?': V.int,
    'name?': V.nullable(V.str), 'event?': V.str, 'workflow_id?': V.int, 'created_at?': V.str })(r) && (r.status !== 'completed' || RUN_CONCLUSIONS.includes(r.conclusion)) },
  check_runs: { pages: 'check_runs', total: true, item: V.obj({ id: V.int, name: V.nstr, head_sha: V.sha, status: V.nstr, conclusion: V.nullable(V.str), 'output?': V.obj({ 'annotations_count?': V.int }) }) },
  jobs: { pages: 'jobs', total: true, item: V.obj({ id: V.int, run_id: V.int, status: V.nstr, conclusion: V.nullable(V.str) }) },
  annotations: { pages: null, item: V.obj({}) },
  environments: { pages: 'environments', total: true, item: V.obj({ name: V.nstr }) },
  tree: { body: V.obj({ truncated: V.bool, tree: V.arr(V.obj({ path: V.nstr, type: V.oneOf('blob', 'tree', 'commit'), sha: V.nstr, 'size?': V.int })) }) },
  blob: { body: V.obj({ encoding: V.oneOf('base64'), content: V.str, size: V.int }) },
  // a token without push access reads these as null: repo_settings_unreadable, a visible wait (Opus round 4 MINOR-2)
  repo: { body: V.obj({ allow_merge_commit: V.bool, allow_squash_merge: V.bool }) },
  // ASTF-158: the project's deployments (ONE page, newest first: never the whole history), a deployment's newest status, and the relation of a revision to the merge
  deployments: { body: V.arr(V.obj({ id: V.int, sha: V.sha, environment: V.nstr, 'task?': V.str, 'ref?': V.nstr })) },
  deployment_statuses: { body: V.arr(V.obj({ state: V.nstr, 'environment?': V.str })) },
  deployment_compare: { body: V.obj({ status: V.oneOf('ahead', 'behind', 'identical', 'diverged') }) },
  // ASTF-158: a triggered workflow's runs (the dispatch returns no run id), one run, and a merge commit's tree (the coupling read at the merge)
  workflow_run_list: { body: V.obj({ workflow_runs: V.arr(V.obj({ id: V.int, head_sha: V.sha, head_branch: V.nullable(V.str), created_at: V.nstr, status: V.nstr, conclusion: V.nullable(V.str) })) }) },
  workflow_run: { body: V.obj({ id: V.int, head_sha: V.sha, status: V.nstr, conclusion: V.nullable(V.str) }) },
  commit: { body: V.obj({ commit: V.obj({ tree: V.obj({ sha: V.sha }) }) }) },
  // ASTF-175: the diagnosis of a failed read (diagnoseGh): is the provider reachable, and is its rate limit exhausted
  rate_limit: { body: V.obj({ resources: V.obj({ core: V.obj({ remaining: V.int }) }) }) },
});
/**
 * ASTF-175: the read approach of this child (`alternate`: the diagnosis ladder's changed approach) and the evidence of its failed reads
 * (endpoint, reason, the first bytes of the raw answer), reset by runMerge for each run.
 */
const READS = { alternate: false, last: null, failed: [] };
const ALTERNATE_HEADERS = Object.freeze(['-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28']);
/** THE read path: `name` must be registered. -> { ok, value } (a body) | { ok, items, pages } (a list) | { ok: false, reason, refused }. */
function readValidated(gh, name, path) {
  READS.last = null;
  const r = readValidatedOnce(gh, name, path);
  if (!r.ok && READS.failed.length < 8) READS.failed.push({ read: name, endpoint: path, reason: r.reason ?? null, response: READS.last?.path === path ? READS.last.response : null });
  return r;
}
function readValidatedOnce(gh, name, path) {
  const S = PROVIDER_READS[name];
  if (!S) return { ok: false, reason: `unregistered read ${name}` };
  if (Object.hasOwn(S, 'pages')) {
    const r = ghList(gh, path, S.pages, 100, S.total === true);
    if (!r.ok) return r;
    const bad = r.items.filter((x) => { try { return !S.item(x); } catch { return true; } });
    const types = [...new Set(bad.filter((x) => isObj(x) && typeof x.type === 'string').map((x) => x.type))];
    return bad.length ? { ok: false, reason: `${name} malformed: ${bad.length} entries${types.length ? ` (type ${types.map((x) => JSON.stringify(x)).join(', ')})` : ''}` } : r;
  }
  const r = ghJson(gh, path);
  if (!r.ok) return r;
  let good = false;
  try { good = S.body(r.value); } catch { good = false; }
  return good ? r : { ok: false, reason: 'malformed' };
}
/**
 * STRICT base64 decode of a git blob (RCA-AMB-COUPLING-READS): GitHub's line wraps removed, then only the base64 alphabet
 * with correct padding, a decode/re-encode round trip, and the byte length equal to BOTH the blob's `size` and the tree
 * entry's `size` when given (contradictory evidence is unreadable). -> Buffer | null.
 */
export function decodeBlob(value, size) {
  if (!isObj(value) || value.encoding !== 'base64' || typeof value.content !== 'string') return null;
  const s = value.content.replace(/\r?\n/g, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(s)) return null;
  const buf = Buffer.from(s, 'base64');
  if (buf.toString('base64') !== s) return null;
  // the blob's own size AND the tree entry's size (when given) must both equal the decoded length: neither overrides the other
  for (const want of [value.size, size]) if (want !== undefined && (!Number.isSafeInteger(want) || want !== buf.length)) return null;
  return buf;
}
/** The subset of an Octokit client reconcileMerge uses, over `gh api`. */
export const ghClient = (gh) => ({ rest: { pulls: { get: async ({ owner, repo, pull_number }) => {
  const r = readValidated(gh, 'pull', `repos/${owner}/${repo}/pulls/${pull_number}`);
  if (!r.ok) throw new Error(`pulls.get: ${r.reason}`);
  return { data: r.value };
} } } });

/*
 * reconcileMerge: adapted from github/gh-aw d524e73976c150b58866318a480c51c70c927b9e
 * actions/setup/js/merge_pull_request_evidence.cjs. MIT License, Copyright GitHub, Inc.
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation
 * files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy,
 * modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
 * Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice
 * shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY
 * OF ANY KIND. Changes: ES module export; the logger is injected (upstream calls `core.warning` without importing core).
 */
/**
 * A negative read cannot disprove a committed write after a lost response.
 * Only a merged PR on the evaluated head with a valid merge revision confirms it.
 * @returns {Promise<string|null>} the merge commit sha, or null (indeterminate)
 */
export async function reconcileMerge(client, owner, repo, pullNumber, headSha, logger = { warning: () => {} }, baseRef = undefined) {
  try {
    const { data } = await client.rest.pulls.get({ owner, repo, pull_number: pullNumber });
    if (data?.merged === true && data.head?.sha === headSha && (baseRef === undefined || data.base?.ref === baseRef) && typeof data.merge_commit_sha === 'string' && MERGE_SHA.test(data.merge_commit_sha)) {
      return data.merge_commit_sha;
    }
    logger.warning('Merge outcome remains indeterminate after read-only reconciliation; do not retry the merge automatically');
  } catch {
    logger.warning('Read-only merge reconciliation failed; the merge outcome remains indeterminate');
  }
  return null;
}

/**
 * GitHub's own merge refusals (exact substrings of the provider message gh prints). Only an exit with a real non-zero status,
 * no timeout and no signal, whose stderr carries one of these, is a DEFINITE refusal; anything else after the marker (a
 * timeout, a transport or rate-limit error, an unknown message) may still commit later and stays ambiguous.
 */
export const GITHUB_MERGE_REFUSALS = Object.freeze(['Base branch was modified', 'Head branch was modified', 'Pull Request is not mergeable',
  'Head branch is not up to date with the base branch', 'base branch policy prohibits the merge', 'Required status check', 'is not mergeable']);
export const definiteRefusal = (r) => Number.isInteger(r?.status) && r.status !== 0 && !r.timedOut && !r.signal && !r.error
  && GITHUB_MERGE_REFUSALS.some((m) => String(r.stderr ?? '').includes(m));

/** THE merge command (the only one this module builds): explicit PR, repo, method and the exact evaluated head. */
export function mergeArgv({ number, repo, method, head }) {
  if (!Number.isSafeInteger(number) || number <= 0 || !SLUG.test(repo) || !['merge', 'squash'].includes(method) || !SHA40.test(head)) throw new Error('mergeArgv: bad arguments');
  return ['pr', 'merge', String(number), '--repo', repo, `--${method}`, '--match-head-commit', head];
}

// ------------------------------------------------------------------------------------------------- the child: reads

function gitOut(git, cwd, args) { const r = git(cwd, args); return r.status === 0 ? r.stdout : null; }
const defaultGit = (cwd, args) => { const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: GH_READ_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, env: scrubbedGitEnv() }); return { status: r.status, stdout: r.stdout ?? '' }; };
const excluded = (p, ex) => ex.some((e) => p === e || p.startsWith(e.replace(/\/$/, '') + '/'));

/** Worktree HEAD is the evaluated head and the tree is clean outside the pinned exclusions (candidate == head commit content). */
export function worktreeFailures(git, worktree, head, exclusions) {
  const h = gitOut(git, worktree, ['rev-parse', 'HEAD']);
  if (h === null) return [pending('worktree_unreadable')];
  if (h.trim() !== head) return [hard('worktree_head_mismatch', `HEAD ${h.trim()}, evaluated ${head}`)];
  const st = gitOut(git, worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (st === null) return [pending('worktree_unreadable')];
  const entries = st.split('\0').filter(Boolean);
  const dirty = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i], path = e.slice(3);
    if (/^[RC]/.test(e)) i++; // a rename/copy carries its source path as the next entry
    if (!excluded(path, exclusions)) dirty.push(path);
  }
  return dirty.length ? [hard('worktree_not_clean', dirty.slice(0, 5).join(', '))] : [];
}

/** Capture the CI snapshot files of `head` (the commands ci-snapshot.mjs documents) into `dir` and read it. */
/** Check-run conclusions that are a finished red check (cancelled, skipped, neutral and action_required are not). */
const RED_CONCLUSIONS = Object.freeze(['failure', 'timed_out', 'startup_failure']);
export function captureCi(gh, repo, head, dir) {
  rmSync(dir, { recursive: true, force: true }); // a re-run of the same op (a wait) reads only THIS capture, never a stale page
  const page = (p, list) => [{ total_count: p.total_count }, ...(p[list] ?? [])].map((x) => JSON.stringify(x)).join('\n');
  const cr = readValidated(gh, 'check_runs', `repos/${repo}/commits/${head}/check-runs?filter=all&per_page=100`);
  if (!cr.ok) return { ok: false, reason: `check-runs ${cr.reason}` };
  // workflow runs: complete (ghList) or unreadable, since they decide "a run still in progress" and red runs; check runs and
  // jobs are checked for completeness by ci-snapshot.mjs (pages_complete), whose valid snapshot alone gates CI
  const runs = readValidated(gh, 'workflow_runs', `repos/${repo}/actions/runs?head_sha=${head}&per_page=100`);
  if (!runs.ok) return { ok: false, reason: `runs ${runs.reason}` };
  mkdirSync(join(dir, 'jobs'), { recursive: true });
  mkdirSync(join(dir, 'annotations'), { recursive: true });
  writeFileSync(join(dir, 'check-runs.jsonl'), cr.pages.map((p) => page(p, 'check_runs')).join('\n') + '\n');
  for (const run of runs.items) {
    for (let a = 1; a <= (Number.isSafeInteger(run.run_attempt) ? run.run_attempt : 1); a++) {
      const jobs = readValidated(gh, 'jobs', `repos/${repo}/actions/runs/${run.id}/attempts/${a}/jobs?per_page=100`);
      if (!jobs.ok) return { ok: false, reason: `jobs ${jobs.reason}` };
      writeFileSync(join(dir, 'jobs', `run-${run.id}-${a}.jsonl`), jobs.pages.map((p) => page(p, 'jobs')).join('\n') + '\n');
    }
  }
  for (const c of cr.items.filter((c) => (c.output?.annotations_count ?? 0) > 0)) {
    const ann = readValidated(gh, 'annotations', `repos/${repo}/check-runs/${c.id}/annotations?per_page=100`);
    if (!ann.ok) return { ok: false, reason: `annotations ${ann.reason}` };
    writeFileSync(join(dir, 'annotations', `${c.id}.jsonl`), ann.items.map((x) => JSON.stringify(x)).join('\n') + '\n');
  }
  const snapshot = readSnapshot({ dir, repo, sha: head, origin: ORIGIN });
  // a check run that does not exist yet (a job behind `needs:`, a late workflow) is not in the snapshot: hold while any run of the head is not completed
  const incomplete = runs.items.filter((r) => r.status !== 'completed').map((r) => String(r.id));
  const all = cr.items;
  // the LATEST run of each check name (the highest id: a re-run supersedes the earlier attempt) that finished red
  const latest = new Map();
  for (const x of all) if (typeof x?.name === 'string' && (!latest.has(x.name) || Number(x.id) > Number(latest.get(x.name).id))) latest.set(x.name, x);
  // identity: a check run of THIS head only
  const failed = [...latest.values()].filter((x) => x.head_sha === head && x.status === 'completed' && RED_CONCLUSIONS.includes(x.conclusion)).map((x) => x.name);
  // a completed workflow RUN of this head that ended red may have created no check run at all (startup_failure, an invalid
  // workflow file; ci-snapshot.mjs documents that such runs "may be absent"): it is red too
  // the LATEST run per (workflow, event) of this head decides: a newer green supersedes an older red, a newer red is never hidden
  const newest = new Map();
  const order = (r) => [Date.parse(r.created_at ?? '') || 0, Number(r.id) || 0];
  for (const r of runs.items.filter((r) => r?.head_sha === head)) {
    const k = `${r.workflow_id ?? r.name ?? r.id}|${r.event ?? ''}`, cur = newest.get(k);
    if (!cur || order(r)[0] > order(cur)[0] || (order(r)[0] === order(cur)[0] && order(r)[1] > order(cur)[1])) newest.set(k, r);
  }
  for (const r of newest.values()) if (r.status === 'completed' && RED_CONCLUSIONS.includes(r.conclusion)) failed.push(`workflow:${r.name ?? r.id}`);
  failed.sort();
  const red = { checks: [...latest.values()].filter((x) => x.head_sha === head && x.status === 'completed' && RED_CONCLUSIONS.includes(x.conclusion)),
    runs: [...newest.values()].filter((r) => r.status === 'completed' && RED_CONCLUSIONS.includes(r.conclusion)) };
  return { ok: true, snapshot, classification: classifySnapshot(snapshot), incomplete, failed, names: [...new Set(all.map((c) => c.name))], red,
    active: [...latest.values()].some((x) => x.head_sha === head && x.status === 'in_progress') }; // ASTF-156: external verification at work (queued is not)
}

const LOG_JOBS_MAX = 5, LOG_TAIL_BYTES = 16 * 1024;
/**
 * ASTF-156: positive evidence that job `j` never started: its steps were read and none executed (a step that is not `skipped`), and no
 * runner was assigned (no runner name, no runner id: any runner_id that is not null, 0 included, counts as assigned: fail closed).
 * Missing or unreadable steps prove nothing. The one predicate of the evidence (ciEvidence) and of the re-request (runRerun).
 */
const neverStarted = (j) => isObj(j) && Array.isArray(j.steps) && j.steps.every((x) => x?.conclusion === 'skipped') && !j.runner_name && (j.runner_id ?? null) === null;
/**
 * ASTF-156: the evidence of a red head for CI recovery (ci-recovery.mjs), from the capture `dir` just written: each red item with the
 * jobs behind it and how many of their steps EXECUTED (a step that is not `skipped`). `not_started` is true only on positive evidence
 * for EVERY red item: a red workflow run or check whose every job ran no step on no runner (a runner that never started, a
 * startup_failure); a check without a matched job is not evidence. The failed log tail of up to LOG_JOBS_MAX executed failed jobs is
 * captured into `<dir>/logs/<job id>.txt` (a read; unreadable is named, never a failure). -> { failed, not_started, runs, jobs, logs }.
 */
export function ciEvidence(gh, repo, dir, ci) {
  const all = [], captured = new Set(); // every job record, and the run attempts whose job list was captured (`run-<id>-<attempt>.jsonl`)
  try {
    for (const f of readdirSync(join(dir, 'jobs'))) {
      const m = /^run-(\d+)-(\d+)\.jsonl$/.exec(f);
      if (m) captured.add(`${Number(m[1])}-${Number(m[2])}`);
      for (const line of readFileSync(join(dir, 'jobs', f), 'utf8').split('\n')) {
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (isObj(j) && Number.isSafeInteger(j.id) && j.total_count === undefined) all.push(j); // a job, its steps read or not
      }
    }
  } catch { /* no jobs captured: nothing is evidence of a runner that never started */ }
  const attemptOf = (x) => (Number.isSafeInteger(x?.run_attempt) ? x.run_attempt : 1);
  // the LATEST attempt of each run decides (an earlier attempt's jobs are superseded by a re-run)
  const lastAttempt = new Map();
  for (const j of all) lastAttempt.set(j.run_id, Math.max(lastAttempt.get(j.run_id) ?? 0, Number(j.run_attempt) || 1));
  const jobs = all.filter((j) => (Number(j.run_attempt) || 1) === lastAttempt.get(j.run_id));
  // steps executed (a step that is not `skipped`); null when the job's steps were not read: UNKNOWN, never "none"
  const executed = (j) => (Array.isArray(j.steps) ? j.steps.filter((s) => s?.conclusion !== 'skipped').length : null);
  const silent = (js) => js.length > 0 && js.every(neverStarted);
  const ofCheck = (c) => jobs.filter((j) => j.id === c.id || (typeof j.check_run_url === 'string' && j.check_run_url.endsWith(`/check-runs/${c.id}`)));
  const items = [...ci.red.checks.map((c) => ({ name: c.name, jobs: ofCheck(c) })),
    ...ci.red.runs.map((r) => ({ name: `workflow:${r.name ?? r.id}`, jobs: all.filter((j) => j.run_id === r.id && (Number(j.run_attempt) || 1) === attemptOf(r)), run: r }))];
  // a red run whose CAPTURED job list for its latest attempt is empty (an invalid workflow file, a startup_failure) never started either
  const noJobs = (x) => x.run && !x.jobs.length && captured.has(`${x.run.id}-${attemptOf(x.run)}`);
  const notStarted = items.length > 0 && items.every((x) => noJobs(x) || silent(x.jobs));
  const failedJobs = jobs.filter((j) => RED_CONCLUSIONS.includes(j.conclusion));
  const logs = [];
  mkdirSync(join(dir, 'logs'), { recursive: true });
  for (const j of failedJobs.filter((x) => executed(x) !== 0).slice(0, LOG_JOBS_MAX)) {
    const r = gh(['api', `repos/${repo}/actions/jobs/${j.id}/logs`]);
    const text = r.status === 0 ? String(r.stdout ?? '') : `(log unreadable: ${String(r.stderr ?? '').trim().split('\n')[0].slice(0, 200) || `exit ${r.status}`})`;
    const file = join(dir, 'logs', `${j.id}.txt`);
    writeFileSync(file, text.length > LOG_TAIL_BYTES ? text.slice(-LOG_TAIL_BYTES) : text);
    logs.push(file);
  }
  const runIds = [...new Set([...ci.red.runs.map((r) => r.id), ...failedJobs.map((j) => j.run_id)].filter(Number.isSafeInteger))].sort((a, b) => a - b);
  // the re-request targets: ONLY the runs (and attempts) of the red items proven never started, never another run of the head
  const targets = new Map();
  if (notStarted) for (const x of items) {
    if (x.run) targets.set(x.run.id, Number.isSafeInteger(x.run.run_attempt) ? x.run.run_attempt : 1);
    for (const j of x.jobs) if (Number.isSafeInteger(j.run_id)) targets.set(j.run_id, Number(j.run_attempt) || 1);
  }
  return { failed: ci.failed, not_started: notStarted, runs: runIds, rerun_targets: [...targets].map(([id, attempt]) => ({ id, attempt })).sort((a, b) => a.id - b.id),
    checks: ci.red.checks.map((c) => ({ name: c.name, id: c.id })), run_attempts: ci.red.runs.map((r) => ({ id: r.id, attempt: Number.isSafeInteger(r.run_attempt) ? r.run_attempt : 1 })),
    jobs: failedJobs.map((j) => ({ id: j.id, name: j.name ?? null, run_id: j.run_id ?? null, conclusion: j.conclusion, steps_executed: executed(j), failed_steps: (Array.isArray(j.steps) ? j.steps : []).filter((s) => RED_CONCLUSIONS.includes(s?.conclusion)).map((s) => s.name ?? null) })),
    logs };
}

/**
 * The base branch read. Branch Protection is OPTIONAL (owner 2026-11-29): the live base `tip` comes from `branches/<ref>` (a
 * plain repository read on every plan; unreadable -> tip null, a wait at the caller, because base freshness cannot be checked).
 * The protection reads are RECORDED (`protection`): when readable they give the required check NAMES (rulesets
 * `required_status_checks` plus the classic summary contexts/checks of a protected branch) and whether a merge queue is
 * required. A DEFINITE refusal of the rules endpoint (ghJson `refused`: HTTP 404 or a feature-unavailable 403) means no rules:
 * no extra names, no queue, never a wait. Any OTHER rules failure, and a MALFORMED rule entry, classic summary or protection
 * flag (named in the note), leaves `rules` null: the caller waits (`rules_unreadable`). -> { tip, required, merge_queue, rules (list, or null), protection }.
 */
export function requiredChecks(gh, repo, ref) {
  if (typeof ref !== 'string' || !ref) return { tip: null, required: [], merge_queue: false, rules: null, protection: { branch: 'unreadable (no base ref)', rules: 'not read' } };
  const branch = readValidated(gh, 'branch', `repos/${repo}/branches/${encodeURIComponent(ref)}`);
  const B = branch.ok && isObj(branch.value) ? branch.value : null;
  const tip = SHA40.test(B?.commit?.sha ?? '') ? B.commit.sha : null;
  const rulesR = readValidated(gh, 'rules', `repos/${repo}/rules/branches/${encodeURIComponent(ref)}?per_page=100`);
  // the registry validates every rule entry (a malformed one makes the read unreadable); a definite refusal means no rules
  const rules = rulesR.ok ? rulesR.items : rulesR.refused ? [] : null;
  const summary = B?.protected === true ? B.protection?.required_status_checks : undefined;
  const classicBad = B?.protected === true && !PROVIDER_READS.branch_protection_summary.body(summary);
  const required = [...new Set([...(rules ?? []).filter((r) => r.type === 'required_status_checks').flatMap((r) => r.parameters.required_status_checks.map((c) => c.context)),
    ...(B?.protected === true && !classicBad ? [...summary.contexts, ...summary.checks.map((c) => c.context)] : [])])].sort();
  const merge_queue = (rules ?? []).some((r) => r.type === 'merge_queue');
  const protection = {
    branch: tip === null ? `unreadable (${branch.reason ?? 'malformed'})` : B.protected ? (classicBad ? 'protected (required_status_checks malformed)' : 'protected') : 'not protected',
    rules: rules && rulesR.ok ? 'read' : rules ? `not available (${rulesR.reason}): no rules, no merge queue, org required workflows not checked` : `unreadable (${rulesR.reason})`,
    required, merge_queue };
  // a malformed classic summary of a readable branch is unreadable protection too: the caller's rules_unreadable wait
  return { tip, required, merge_queue, rules: classicBad ? null : rules, protection };
}

/**
 * Read the effective deploy configuration (AC4) and decide; a failed environments, tree or workflow read -> { unreadable }.
 * `rules` is requiredChecks' rule list: [] after a DEFINITE refusal of the rules endpoint (ghJson `refused`) means no org required
 * workflow rule exists to detect (recorded in the protection note), never a wait (owner 2026-11-29); null (any other failure)
 * is already the caller's `rules_unreadable` wait.
 */
export function readCoupling(gh, repo, rules, trees) {
  const inp = readCouplingInputs(gh, repo, trees);
  return inp.unreadable ? inp : deployCoupling({ environments: inp.environments, workflowTexts: inp.workflowTexts, rules: rules ?? [] });
}
/** The repository's environments and the workflow files of each tree (the reads under readCoupling), every body checked by shape -> { environments, workflowTexts } | { unreadable }. */
export function readCouplingInputs(gh, repo, trees) {
  // every body is checked by SHAPE (Codex round 3): a malformed page, list or entry is unreadable (fail closed), never "none"
  const str = (v) => typeof v === 'string' && v !== '';
  const env = readValidated(gh, 'environments', `repos/${repo}/environments?per_page=100`);
  if (!env.ok) return { unreadable: `environments ${env.reason}` };
  if (!env.items.every((x) => isObj(x) && str(x.name))) return { unreadable: 'environments malformed' };
  const workflowTexts = {};
  for (const sha of trees) {
    const tree = readValidated(gh, 'tree', `repos/${repo}/git/trees/${sha}?recursive=1`);
    if (!tree.ok || !isObj(tree.value) || tree.value.truncated !== false || !Array.isArray(tree.value.tree) || !tree.value.tree.every((e) => isObj(e) && str(e.path) && str(e.type)))
      return { unreadable: `tree ${sha} ${tree.ok ? 'truncated or malformed' : tree.reason}` };
    for (const e of tree.value.tree.filter((e) => e.type === 'blob' && /^\.github\/workflows\/[^/]+\.ya?ml$/.test(e.path))) {
      if (!str(e.sha)) return { unreadable: `workflow ${e.path} has no blob sha` };
      const blob = readValidated(gh, 'blob', `repos/${repo}/git/blobs/${e.sha}`);
      const bytes = blob.ok ? decodeBlob(blob.value, e.size) : null;
      if (!bytes) return { unreadable: `workflow ${e.path} ${blob.ok ? 'malformed, not strict base64 or of the wrong size' : blob.reason}` };
      workflowTexts[`${sha.slice(0, 12)}:${e.path}`] = bytes.toString('utf8');
    }
  }
  return { environments: env.items.map((x) => x.name), workflowTexts };
}

// ------------------------------------------------------------------------------------------------- the child: run

const out = (o) => ({ schema: RESULT_SCHEMA, ...o });
const decideOutcome = (failures) => (failures.some((f) => f.kind === 'authority') ? 'needs_owner_authority' : failures.some((f) => f.kind === 'hard') ? 'prevented' : failures.length ? 'held' : null);
export const markerOf = (inputFile) => `${inputFile}.acting`;
/** The act claim of one repository + base branch inside the wave's journal directory (per wave: see the header). */
export const claimOf = (dir, repo, base) => join(dir, 'merge-claims', `${sha256(`${String(repo).toLowerCase()}|${base}`).slice(0, 32)}.claim`);
/**
 * Take the claim exclusively AND atomically (Codex round 2): the content (the claiming op's input file and head) is written
 * and fsynced to a unique temp file in the same directory, then published with linkSync (exclusive: EEXIST when held), so a
 * claim name is never visible empty or partial. The temp is always unlinked. A filesystem without hard links (EPERM,
 * ENOTSUP, ...) fails closed: a wait, never a non-atomic publish. An existing claim of THIS op is kept.
 */
export function takeClaim(input, inputFile) {
  if (typeof input.claim !== 'string' || !input.claim) return { ok: false, code: 'claim_path_missing', reason: 'no claim path in the input' };
  const tmp = `${input.claim}.${process.pid}.${createHash('sha256').update(`${inputFile}|${Math.random()}`).digest('hex').slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(input.claim), { recursive: true });
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify({ input: inputFile, head: input.head_sha, ticket: input.ticket?.key ?? null })); fsyncSync(fd); } finally { closeSync(fd); }
    linkSync(tmp, input.claim);
    return { ok: true };
  } catch (e) {
    if (e.code !== 'EEXIST') return { ok: false, code: 'claim_publish_unsupported', reason: `claim not published (${e.code ?? e.message}): fail closed, nothing sent` };
    const c = readJson(input.claim);
    return c?.input === inputFile ? { ok: true } : { ok: false, reason: `the merge act of ${c?.ticket ?? 'an unknown holder (claim unreadable)'} onto the same base is not settled (claim held)` };
  } finally { rmSync(tmp, { force: true }); }
}
/**
 * Release every claim of this wave whose holder sent nothing or is settled: holder op recorded, waiting (re-armed, no pid,
 * no marker), or gone from the journal. A live holder (running) and an AMBIGUOUS one (a possibly-sent merge) keep it. A claim
 * that cannot be parsed is NEVER deleted: it is held by an unknown, possibly live holder (claims are published atomically, so
 * none exists but by corruption; no pre-atomic claim exists in the wild: Automatic Merge has had no real run). No timer, no
 * TTL. Temp files (`*.tmp`, a crash between write and link) are not claims and are ignored.
 */
export function releaseClaims(J) {
  const dir = J.paths?.dir ? join(J.paths.dir, 'merge-claims') : null;
  let names = [];
  try { names = dir ? readdirSync(dir) : []; } catch { return; }
  for (const n of names.filter((x) => x.endsWith('.claim'))) {
    const c = readJson(join(dir, n));
    if (!isObj(c) || typeof c.input !== 'string') continue; // unparseable: kept (an unknown holder), never guessed away
    const o = Object.values(J.doc.ops).find((x) => x.op === MERGE_OP && x.files?.input === c.input);
    if (!o || o.state === 'recorded' || isWaiting(o)) rmSync(join(dir, n), { force: true });
  }
}
function writeMarker(file) { const fd = openSync(file, 'wx', 0o600); try { writeFileSync(fd, 'acting\n'); fsyncSync(fd); } finally { closeSync(fd); } }

/**
 * The merge child. Evaluates EVERY condition now; acts (validate mode never) only when none failed. io: { gh, git, logger }.
 * Returns the one result printed to stdout: { acted, outcome, failures, ... }.
 */
export async function runMerge(input, inputFile, io = {}) {
  const gh = io.gh ?? ghRunner(), git = io.git ?? defaultGit, logger = io.logger ?? { warning: () => {} };
  Object.assign(READS, { alternate: input?.mode === 'validate' && input?.read_approach === 'alternate', last: null, failed: [] }); // ASTF-175
  if (input?.schema !== INPUT_SCHEMA || !['automatic', 'validate'].includes(input.mode) || !SLUG.test(input.repo ?? '') || !SHA40.test(input.head_sha ?? ''))
    return out({ acted: false, outcome: 'held', failures: [pending('merge_input_invalid')] });
  const failures = [];
  // engine: the state the tick read owner_publish from, byte for byte
  let S = null;
  try {
    const bytes = readFileSync(input.state_file);
    if (typeof input.state_sha256 !== 'string' || sha256(bytes) !== input.state_sha256) failures.push(pending('engine_state_moved', 'the engine state changed since the tick evaluated owner_publish'));
    S = JSON.parse(bytes.toString('utf8'));
  } catch { failures.push(pending('engine_state_unreadable')); }
  // B59 (ASTF-183): the state moved since the tick decided owner_publish (a gate ran in between): a hold, and nothing derived from the
  // newer state is terminal here; the next tick decides again from one consistent read
  if (failures.some((f) => f.code === 'engine_state_moved')) return out({ acted: false, outcome: 'held', failures: [...failures] });
  // ASTF-131: a pinned run is merged only by its pinned copy (the supervisor of that copy wrote this input); nothing is acted on
  if (S) try { checkRuntime(S, import.meta.url); } catch (e) { return out({ acted: false, outcome: 'held', failures: [pending(e.code ?? 'runtime_unavailable', e.message)] }); }
  if (S) failures.push(...engineFailures(S, input.candidate_id, input.base));
  failures.push(...migrationFailures(input));
  const tree = worktreeFailures(git, input.ticket.worktree, input.head_sha, S?.pinned_exclusions ?? []);
  failures.push(...tree);
  if (S && !tree.length) { // HEAD is the head and the tree is clean: the engine's own candidate id of it must be the reviewed X
    let c;
    try { c = (io.candidate ?? ((wt, st) => baseCandidate(wt, st, st.pinned_exclusions ?? [])))(input.ticket.worktree, S); } catch (e) { c = { reason: e.message }; }
    if (typeof c?.candidate_id !== 'string') failures.push(pending('candidate_unreadable', c?.reason ?? null));
    else if (c.candidate_id !== input.candidate_id) failures.push(hard('candidate_not_head', `head commit candidate ${c.candidate_id}, reviewed ${input.candidate_id}`));
  }
  const prR = readValidated(gh, 'pull', `repos/${input.repo}/pulls/${input.number}`);
  const pr = prR.ok ? prR.value : null;
  if (pr?.merged === true) { // never a second merge: an already merged PR on the evaluated head is recorded, nothing is invoked
    const B0 = S ? recordedBase(S, input.base) : null;
    if (pr.head?.sha === input.head_sha && MERGE_SHA.test(pr.merge_commit_sha ?? '')) {
      // it counts (migration order, the ticket's merge) only onto the RECORDED base branch
      if (!B0) return out({ acted: false, outcome: 'held', failures: failures.length ? failures : [pending('range_unbound')] });
      if (pr.base?.ref !== B0.ref.replace(/^refs\/heads\//, '')) return out({ acted: false, outcome: 'prevented', failures: [hard('pr_merged_other_base', `${pr.base?.ref} vs ${B0.ref}`)] });
      return out({ acted: false, outcome: 'merged_externally', merge_commit_sha: pr.merge_commit_sha, failures: [] });
    }
    return out({ acted: false, outcome: 'prevented', failures: [hard('pr_merged_other_head', pr.head?.sha ?? null)] });
  }
  const cmpR = pr && SHA40.test(pr.base?.sha ?? '') ? readValidated(gh, 'compare', `repos/${input.repo}/compare/${pr.base.sha}...${input.head_sha}`) : { ok: false };
  failures.push(...(S ? prFailures(pr, cmpR.ok ? cmpR.value : null, input, S) : []));
  if (!prR.ok) failures.push(pending('pr_unreadable', prR.reason));
  // Branch Protection is optional: its reads are recorded (protection note) and an enforced merge queue is respected; an absent
  // protection or a definite refusal (404, feature-unavailable 403) is no failure, a transient rules failure is a wait. The BRANCH read (the live tip) is required.
  const req = pr ? requiredChecks(gh, input.repo, pr.base?.ref) : null;
  let obligations; // the deploy coupling's obligations once read and determined (ASTF-154), recorded on every later result
  let ciRead = null; // ASTF-156: the evidence of a hard CI red (ciEvidence), recorded on every later result
  let ciActive = false;
  const res = (o) => out({ ...o, protection: req?.protection ?? null, ...(obligations ? { deploy_obligations: obligations } : {}), ...(ciRead ? { ci_evidence: ciRead } : {}), ...(ciActive ? { ci_active: true } : {}) });
  if (req && req.rules === null) failures.push(pending('rules_unreadable', `rules ${req.protection.rules}; branch ${req.protection.branch}`)); // transient or malformed: a provider wait
  if (req?.merge_queue) failures.push(hard('merge_queue_unsupported', 'the base branch requires a merge queue: a queued merge is not a confirmed merge'));
  const B1 = S ? recordedBase(S, input.base) : null;
  // the LIVE base branch tip (the PR record's base.sha can lag a push to the base) against the recorded base
  if (req && B1) {
    if (req.tip === null) failures.push(pending('base_tip_unreadable', req.protection.branch));
    else if (req.tip !== B1.sha) failures.push(hard('base_moved', `live base tip ${req.tip}, recorded ${B1.sha}: a moved base needs revalidation (successor generation)`));
  }
  // GitHub's own merge preconditions (mergeable_state) before the marker; `unstable` reads the commit statuses (status API)
  if (pr?.state === 'open' && pr.merged !== true && pr.mergeable === true && pr.mergeable_state === 'unstable') {
    const st = readValidated(gh, 'status', `repos/${input.repo}/commits/${input.head_sha}/status`);
    const list = st.ok && Array.isArray(st.value?.statuses) ? st.value.statuses : null;
    if (!list) failures.push(pending('ci_status_unreadable', st.reason ?? 'malformed'));
    else {
      const red = list.filter((x) => ['failure', 'error'].includes(x?.state)).map((x) => String(x.context)).sort();
      if (red.length) failures.push(hard('ci_failed', red.join(', ')));
      else if (list.some((x) => x?.state === 'pending')) failures.push(pending('ci_status_pending', list.filter((x) => x?.state === 'pending').map((x) => String(x.context)).join(', ')));
      else failures.push(pending('mergeable_state:unstable', 'GitHub reports a non-green check the reads did not name'));
    }
  }
  const ci = captureCi(gh, input.repo, input.head_sha, `${inputFile}.ci`);
  failures.push(...(ci.ok ? ciFailures(ci.snapshot, ci.classification, input.head_sha, { ...ci, required: req?.required ?? [] }) : [pending('ci_unreadable', ci.reason)]));
  ciActive = ci.ok && ci.active === true;
  // ASTF-156: a hard red of this head carries its evidence (the capture stays beside the input): CI recovery reads it, never GitHub
  if (ci.ok && failures.some((f) => f.code === 'ci_failed')) ciRead = ciEvidence(gh, input.repo, `${inputFile}.ci`, ci);
  const B = S ? recordedBase(S, input.base) : null;
  if (pr && B) {
    const c = readCoupling(gh, input.repo, req?.rules ?? null, [...new Set([pr.base?.sha, input.head_sha].filter((x) => SHA40.test(x ?? '')))]);
    if (c.unreadable) failures.push(pending('deploy_coupling_unreadable', c.unreadable)); // fail closed: never assumed safe
    else if (!c.determined) failures.push(authority('deploy_coupling_undetermined', { unknown: c.unknown, coupled: c.obligations })); // never assumed obligation-free
    else obligations = c.obligations;
  }
  const repoR = readValidated(gh, 'repo', `repos/${input.repo}`);
  const method = repoR.ok ? (repoR.value.allow_merge_commit === true ? 'merge' : repoR.value.allow_squash_merge === true ? 'squash' : null) : null;
  if (!repoR.ok) failures.push(pending('repo_settings_unreadable', repoR.reason));
  else if (!method) failures.push(hard('merge_method_unavailable', 'neither merge commits nor squash merges are allowed'));
  // ASTF-175: a failed provider read of a validation is diagnosed here, with the same gh (read-only), for the supervisor's routing
  if (input.mode === 'validate') return res({ acted: false, outcome: 'validated', failures, read_approach: READS.alternate ? 'alternate' : 'normal',
    ...(failures.some(ghReadFailure) ? { gh_diagnosis: diagnoseGh(gh, input.repo, failures, READS.failed) } : {}) });
  const verdict = decideOutcome(failures);
  if (verdict) return res({ acted: false, outcome: verdict, failures });
  // INTERNAL MERGE SERIALIZATION: the act CLAIM of this repository + base (exclusive create, like the marker). Another op holds
  // it -> nothing is sent, no marker: a wait. Released by settleMerge (releaseClaims), or here when this run sends nothing.
  const claim = takeClaim(input, inputFile);
  // its own cause when the claim could not be published at all (no hard links, a permission error): visible, never a sibling
  if (!claim.ok) return res({ acted: false, outcome: 'held', failures: [pending(claim.code ?? 'sibling_merge_unsettled', claim.reason)] });
  const unclaim = (o) => { rmSync(input.claim, { force: true }); return res(o); };
  // the last live base re-read, UNDER the claim (a sibling that merged first is seen here): it narrows the window to the merge
  // call itself; it cannot close it (no expected-base parameter exists). An EXTERNAL writer inside that window is the accepted residual.
  const last = readValidated(gh, 'branch', `repos/${input.repo}/branches/${encodeURIComponent(pr.base.ref)}`);
  if (!last.ok || !SHA40.test(last.value?.commit?.sha ?? '')) return unclaim({ acted: false, outcome: 'held', failures: [pending('base_tip_unreadable', last.reason ?? null)] });
  if (B1 && last.value.commit.sha !== B1.sha) return unclaim({ acted: false, outcome: 'prevented', failures: [hard('base_moved', `live base tip ${last.value.commit.sha}, recorded ${B1.sha}`)] });
  // B59 (ASTF-183): the engine state re-read right before the act: a gate that recorded a failing proof (or a failed review, a
  // refused ship-ready) of this candidate while the provider reads ran is a hold (re-checked next tick). LIMIT (stated): a gate writing after this read is not seen.
  let late;
  try { late = actRefusal(JSON.parse(readFileSync(input.state_file, 'utf8')), input.candidate_id); } // review, decision and proof, as publication
  catch (e) { late = `the engine state cannot be read: ${e.message}`; }
  if (late) return unclaim({ acted: false, outcome: 'held', failures: [pending('proof_not_holding', late)] });
  // every condition holds now: the ONE merge command, once, after the durable marker
  writeMarker(markerOf(inputFile));
  const [owner, name] = input.repo.split('/');
  const r = gh(mergeArgv({ number: input.number, repo: input.repo, method, head: input.head_sha }), MERGE_CALL_TIMEOUT_MS);
  const sha = await reconcileMerge(ghClient(gh), owner, name, input.number, input.head_sha, logger);
  if (sha) return res({ acted: true, outcome: 'merged', merge_commit_sha: sha, method, exit: r.status, failures: [] });
  const after = readValidated(gh, 'pull', `repos/${input.repo}/pulls/${input.number}`);
  const moved = after.ok && after.value.merged === false && (after.value.head?.sha !== input.head_sha || after.value.state === 'closed');
  // the provider REFUSED (non-zero exit) and the PR reads open, unmerged, on the same head: a confirmed no-effect (for example
  // Branch Protection, where present, requiring an up-to-date head after the base moved). Benign: the SAME op is re-armed as a wait.
  if (!moved && definiteRefusal(r) && after.ok && after.value.merged === false && after.value.state === 'open' && after.value.head?.sha === input.head_sha)
    return res({ acted: true, outcome: 'provider_refused', method, exit: r.status, refusal: String(r.stderr ?? '').split('\n')[0].slice(0, 300), failures: [] });
  return res({ acted: true, outcome: moved ? 'head_moved' : 'unconfirmed', method, exit: r.status, failures: moved ? [hard('head_moved', after.value.head?.sha ?? null)] : [] });
}

/** A read-only probe of an ambiguous merge: merged (confirmed) | not_merged (head moved or PR closed unmerged) | indeterminate. */
export async function runProbe(input, io = {}) {
  // ASTF-131: a pinned run's merge is reconciled only by its pinned copy; any other code reports a wait, never a verdict
  if (typeof input?.ticket?.key === 'string' && typeof input.ticket.worktree === 'string') {
    // a worktree that is gone cannot show the run's version either: a wait, never a verdict
    try { readRunState(input.ticket.worktree, input.ticket.key, import.meta.url); } catch (e) { return out({ outcome: 'unreadable', reason: e.message }); }
  }
  const gh = io.gh ?? ghRunner();
  const [owner, name] = String(input.repo).split('/');
  // ASTF-157: an observed owner merge counts only onto the PR's recorded base branch, read from the SAME response as the head and merge commit
  const sha = await reconcileMerge(ghClient(gh), owner, name, input.number, input.head_sha, io.logger, typeof input.base === 'string' ? input.base : undefined);
  if (sha) return out({ outcome: 'merged', merge_commit_sha: sha });
  const pr = readValidated(gh, 'pull', `repos/${input.repo}/pulls/${input.number}`);
  if (!pr.ok) return out({ outcome: 'unreadable', reason: pr.reason }); // a provider read error: a wait, never an indeterminate probe
  if (pr.ok && pr.value.merged === false && (pr.value.head?.sha !== input.head_sha || pr.value.state === 'closed')) return out({ outcome: 'not_merged', head: pr.value.head?.sha ?? null, state: pr.value.state });
  return out({ outcome: 'indeterminate' });
}

/**
 * ASTF-156: the one CI write of recovery: re-request the red workflow runs of a head whose jobs never started (no step executed on no
 * runner). `input.runs` = [{ id, attempt }]: ONLY the runs proven never started (ciEvidence `rerun_targets`). Each run is re-read right
 * before its POST and re-requested only while it is still that completed red attempt (`skipped` otherwise: it moved on). Each POST
 * follows its own durable marker (`<input>.acting.<id>`), so a child killed between POSTs leaves the unsent runs provably unsent
 * (rerunSettled). Outcome classes mirror dispatchWorkflow: `requested` (2xx), `refused` (a definite 4xx: nothing started),
 * `unconfirmed` (anything else: it may have started). The op is ONE per head and never replayed (ci-recovery.mjs reads the CI again).
 */
export const rerunMarker = (inputFile, id) => `${markerOf(inputFile)}.${id}`;
export async function runRerun(input, inputFile, io = {}) {
  const gh = io.gh ?? ghRunner();
  const okRun = (x) => isObj(x) && Number.isSafeInteger(x.id) && Number.isSafeInteger(x.attempt);
  if (input?.schema !== INPUT_SCHEMA || input.mode !== 'rerun' || !SLUG.test(input.repo ?? '') || !SHA40.test(input.head_sha ?? '')
    || !Array.isArray(input.runs) || !input.runs.length || !input.runs.every(okRun)) return out({ acted: false, outcome: 'refused', reason: 'rerun_input_invalid' });
  const sent = [];
  for (const { id, attempt } of input.runs) {
    const now = readValidated(gh, 'workflow_run', `repos/${input.repo}/actions/runs/${id}`);
    const run = now.ok ? now.value : null;
    if (!run || run.head_sha !== input.head_sha || run.status !== 'completed' || !RED_CONCLUSIONS.includes(run.conclusion) || (Number.isSafeInteger(run.run_attempt) ? run.run_attempt : 1) !== attempt) {
      sent.push({ run: id, outcome: 'skipped', reason: run ? `run ${id} is now ${run.status}/${run.conclusion} attempt ${run.run_attempt ?? 1}, not the red attempt ${attempt}` : `run ${id} unreadable: ${now.reason}` });
      continue;
    }
    // ... and only on POSITIVE evidence, re-read now, that that attempt never started: every job's steps were read and none executed, on
    // no runner (a job whose steps are missing or unreadable proves nothing; a test failure is never re-run blindly)
    const jobs = readValidated(gh, 'jobs', `repos/${input.repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`);
    const ran = jobs.ok ? jobs.items.filter((j) => !neverStarted(j)) : null; // (readValidated: a list short of its total_count is unreadable)
    if (!ran || ran.length) {
      sent.push({ run: id, outcome: 'skipped', reason: ran ? `run ${id} has job(s) not proven never started (steps executed, unread, or a runner): ${ran.map((j) => j?.name ?? j?.id).join(', ')}` : `run ${id} jobs unreadable: ${jobs.reason}` });
      continue;
    }
    writeMarker(rerunMarker(inputFile, id));
    const r = gh(['api', '-X', 'POST', `repos/${input.repo}/actions/runs/${id}/rerun`]);
    const err = String(r.stderr ?? ''), http = /\bHTTP (\d{3})\b/.exec(err)?.[1] ?? null;
    const outcome = r.status === 0 ? 'requested' : !r.timedOut && http && /^4/.test(http) && http !== '408' && !/rate limit/i.test(err) ? 'refused' : 'unconfirmed';
    sent.push({ run: id, outcome, ...(outcome === 'requested' ? {} : { reason: err.trim().split('\n')[0].slice(0, 300) || `exit ${r.status ?? r.error}` }) });
  }
  return out({ acted: sent.some((x) => x.outcome !== 'skipped'), outcome: rerunOutcome(sent), runs: sent });
}
const rerunOutcome = (runs) => {
  const acted = runs.filter((x) => !['skipped', 'not_sent'].includes(x.outcome));
  if (!acted.length) return runs.some((x) => x.outcome === 'not_sent') ? 'nothing_ran' : 'skipped';
  return acted.every((x) => x.outcome === 'requested') && acted.length === runs.length ? 'requested' : acted.every((x) => x.outcome === 'refused') && acted.length === runs.length ? 'refused' : 'unconfirmed';
};
/** A re-request child that left no result (killed): per run, `unconfirmed` where its marker exists (the POST may have gone), else `not_sent`. */
export function rerunSettled(inputFile) {
  let input = null;
  try { input = JSON.parse(readFileSync(inputFile, 'utf8')); } catch { /* none: nothing is known to be sent */ }
  const runs = (Array.isArray(input?.runs) ? input.runs : []).map((x) => ({ run: x?.id ?? null, outcome: existsSync(rerunMarker(inputFile, x?.id)) ? 'unconfirmed' : 'not_sent' }));
  return { schema: RESULT_SCHEMA, acted: runs.some((x) => x.outcome === 'unconfirmed'), outcome: rerunOutcome(runs), runs, why: 'the child left no result' };
}

// ------------------------------------------------------------------------------------------------- supervisor integration

export const isMergeOp = (o) => o?.kind === 'launch' && OPS.has(o.op);
/** The wave node state of a terminal ship-ready record. */
// ASTF-143: an Owner Merge hand-off recorded without SHIPPED (CI not green, no PR) is the owner's to act on: never counted as done
export const nodeStateOf = (rec) => (rec?.merge === 'merged' ? 'merged' : rec?.merge === 'needs-owner-authority' || rec?.shipped === false ? 'waiting_owner' : 'ship_ready');
const seqOf = (S) => (Number.isSafeInteger(S?.seq) ? S.seq : 0);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };

/** The ship-ready record of an owner merge the Factory observed (ASTF-157): merged, with the merge commit readiness binds a dependent to.
 *  `shipped` keeps what the hand-off recorded (SHIPPED needs the PR's required CI green; a merge never makes it so). */
const mergedRecord = (prev, sha, opId = null) => ({ ...(prev ?? {}), merge: 'merged', shipped: prev?.shipped === true, ...(opId ? { op_id: opId } : {}), merge_commit_sha: sha,
  deploy_obligations: Array.isArray(prev?.deploy_obligations) ? prev.deploy_obligations : 'unknown', observed: 'owner_merge' }); // no coupling was read by the Factory: unknown unless validation read it

/**
 * ASTF-157 (BRD 15.4, 16.2, 16.7): observe the owner's merge of a published PR recorded `awaiting_owner_merge`. Once per tick, one bounded
 * read-only GitHub read through the existing merge-ops probe (reconcileMerge: a merged PR on the exact head with a valid merge revision,
 * onto the recorded base, all from one response); no op, new store, timer or work tree (cleanup removes it after SHIPPED). Confirmed: the
 * record becomes merged with `merge_commit_sha`, the input readiness (stackedDeps) binds a dependent to. Anything else (not merged yet,
 * unreadable, another head or base) leaves the record as it is; the owner merges at their own time.
 */
export async function observeOwnerMerge(J, ctx, t) {
  const key = t.key, rec = J.doc.ship_ready[key];
  if (rec?.merge !== 'awaiting_owner_merge') return { skipped: 'not_awaiting' };
  const pub = publicationOf(rec.publication);
  if (!pub.ok) return { skipped: pub.reason };
  const r = await ctx.deps.observeMerge({ schema: INPUT_SCHEMA, mode: 'probe', repo: pub.repo, number: pub.number, head_sha: pub.head_sha, base: pub.base }, ctx.deps.env, key);
  if (r?.outcome !== 'merged' || !MERGE_SHA.test(r.merge_commit_sha ?? '')) return { observed: r?.outcome ?? 'unreadable' };
  J.doc.ship_ready[key] = mergedRecord(rec, r.merge_commit_sha);
  await J.commit();
  return { ship_ready: J.doc.ship_ready[key] };
}

// ------------------------------------------------------------------------------------------------- deployment observation (ASTF-158)

const DEPLOY_LIST_MAX = 20, DEPLOY_COMPARE_MAX = 10; // bounded reads per ticket per tick (they run under the journal lock)

/**
 * BRD 16.2, 16.4-16.6: is a deployment still to be verified before the delivery is complete? Only an Automatic merge owes one (Manual
 * Delivery never merges or deploys: a merge the owner made, `observed: 'owner_merge'`, is the owner's). The coupling read recorded no
 * obligation -> nothing owed (a no-deploy project); any obligation, or an unread coupling (`unknown`), is owed until `deployment`
 * says `verified`. The one predicate of cleanup, the tick output and ship.md's tracker-closure rule.
 */
export const deploymentOwed = (rec) => rec?.merge === 'merged' && rec.observed !== 'owner_merge'
  && !(Array.isArray(rec.deploy_obligations) && rec.deploy_obligations.length === 0)
  // verified only while it covers EVERY obligation (one added later, or a stale record, keeps the delivery open)
  && !(rec.deployment?.state === 'verified' && Array.isArray(rec.deploy_obligations) && rec.deploy_obligations.every((e) => rec.deployment.environments?.[e]?.state === 'verified'));

/**
 * Verify, by the project's own GitHub deployments, that every obligation environment runs the merged revision: one list read
 * per environment (its newest 20), a `compare` for a deployment of another revision (it counts only when that revision CONTAINS the merge commit:
 * a batched release, never recency), and the newest status of the deployment that decides. Reads only (deploy-ops.mjs runs an
 * authorized trigger); a restart or a repeated tick adopts the same deployment. Never conflates: `verified` (every environment
 * succeeded on the revision), `failed` (a deployment of the revision failed or errored; re-read, a later one may contain it), and
 * `pending` (nothing yet: a release still to come, in progress, or unreadable). -> { state, revision, environments } | { unreadable }.
 */
export function verifyDeployments({ gh, repo, sha, obligations }) {
  const R = `repos/${repo}`;
  const compared = new Map();
  let compares = 0;
  const contains = (d) => { // true | false | null (unreadable or over the bound: not decided)
    if (d.sha === sha) return true;
    if (!SHA40.test(d.sha ?? '')) return false;
    if (compared.has(d.sha)) return compared.get(d.sha);
    if (compares >= DEPLOY_COMPARE_MAX) return null;
    compares++;
    const c = readValidated(gh, 'deployment_compare', `${R}/compare/${sha}...${d.sha}`);
    const v = c.ok ? ['ahead', 'identical'].includes(c.value?.status) : null;
    compared.set(d.sha, v);
    return v;
  };
  const environments = {};
  for (const env of obligations) {
    let found = { state: 'pending', reason: 'awaiting_deployment' };
    let ofRevision = false; // a record of this revision exists, whatever its state (an inactive one too): something was deployed or tried
    let records = 0; // the project's own deployment records of this environment (any revision): present means the project has a verification mechanism
    // this environment's own newest deployments (never a window shared with other environments)
    const list = readValidated(gh, 'deployments', `${R}/deployments?environment=${encodeURIComponent(env)}&per_page=${DEPLOY_LIST_MAX}`);
    if (!list.ok) return { unreadable: list.reason };
    for (const d of list.value) {
      // only the project's own `deploy` task counts (not a migration or another task), on the environment asked for
      if (d.environment !== env || (d.task !== undefined && d.task !== 'deploy')) continue;
      records++;
      const c = contains(d);
      if (c === true) ofRevision = true;
      if (c === null) { found = { state: 'pending', reason: 'unreadable' }; break; }
      if (!c) { // a newer deployment of another revision that is live means the merge is not what runs (a rollback that left the older one active)
        const o = readValidated(gh, 'deployment_statuses', `${R}/deployments/${d.id}/statuses?per_page=1`);
        if (o.ok && o.value[0]?.state === 'success' && !(typeof o.value[0].environment === 'string' && o.value[0].environment !== env)) { found = { state: 'pending', reason: 'other_revision_live', deployment_id: d.id, sha: d.sha }; break; }
        continue;
      }
      const s = readValidated(gh, 'deployment_statuses', `${R}/deployments/${d.id}/statuses?per_page=1`);
      if (!s.ok || !Array.isArray(s.value)) { found = { state: 'pending', reason: 'unreadable' }; break; }
      if (typeof s.value[0]?.environment === 'string' && s.value[0].environment !== env) continue; // a status may target another environment
      const st = s.value[0]?.state;
      if (st === 'inactive') continue; // superseded by a later deployment (read above, newer) or retired
      found = { state: st === 'success' ? 'verified' : st === 'failure' || st === 'error' ? 'failed' : 'pending', ...(st === 'success' ? {} : { reason: st ?? 'no_status' }), deployment_id: d.id, sha: d.sha };
      break;
    }
    environments[env] = { ...found, ...(records ? { records } : {}), ...(ofRevision ? { of_revision: true } : {}) };
  }
  const all = Object.values(environments);
  return { state: all.every((e) => e.state === 'verified') ? 'verified' : all.some((e) => e.state === 'failed') ? 'failed' : 'pending', revision: sha, environments };
}

// ---- the deployment reads and the one deployment write (ASTF-158); the orchestration is deploy-ops.mjs, which makes no gh call of its own ----

/** Does `descendant` contain `ancestor` (GitHub's own compare: ahead or identical)? true | false | null (unreadable). */
export function compareContains(gh, repo, ancestor, descendant) {
  if (ancestor === descendant) return true;
  const c = readValidated(gh, 'deployment_compare', `repos/${repo}/compare/${ancestor}...${descendant}`);
  return c.ok ? ['ahead', 'identical'].includes(c.value.status) : null;
}
/** The tree of a commit (the coupling read of a merge commit) -> sha | null. */
export function readCommitTree(gh, repo, sha) {
  const r = readValidated(gh, 'commit', `repos/${repo}/commits/${sha}`);
  return r.ok ? r.value.commit.tree.sha : null;
}
/** Runs of one workflow dispatched on `branch` (newest first) -> { ok, runs } | { ok: false, reason }. */
export function readDispatchedRuns(gh, repo, workflow, branch) {
  const r = readValidated(gh, 'workflow_run_list', `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?event=workflow_dispatch&branch=${encodeURIComponent(branch)}&per_page=20`);
  return r.ok ? { ok: true, runs: r.value.workflow_runs } : { ok: false, reason: r.reason };
}
export function readRun(gh, repo, id) {
  const r = readValidated(gh, 'workflow_run', `repos/${repo}/actions/runs/${id}`);
  return r.ok ? { ok: true, run: r.value } : { ok: false, reason: r.reason };
}
/**
 * THE deployment write: dispatch the owner-authorized workflow on the base branch (workflow_dispatch). One POST, no body but `ref`.
 * -> { outcome: 'dispatched' } | { outcome: 'refused', reason } (a definite 4xx: nothing started, the owner's to fix: permission, no
 * dispatch trigger, no such workflow) | { outcome: 'not_sent', reason } (a rate limit: nothing started, safe to send again) |
 * { outcome: 'unconfirmed', reason } (a timeout, transport or 5xx error: it may have started, never sent again blindly).
 */
export function dispatchWorkflow(gh, repo, workflow, ref) {
  const r = gh(['api', '-X', 'POST', '-f', `ref=${ref}`, `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`]);
  if (r.status === 0) return { outcome: 'dispatched' };
  const err = String(r.stderr ?? ''), http = /\bHTTP (\d{3})\b/.exec(err)?.[1] ?? null, reason = err.trim().split('\n')[0].slice(0, 300) || `exit ${r.status ?? r.error}`;
  if (!r.timedOut && /rate limit/i.test(err)) return { outcome: 'not_sent', reason };
  if (!r.timedOut && http && /^4/.test(http) && http !== '408') return { outcome: 'refused', reason };
  return { outcome: 'unconfirmed', reason };
}

/**
 * The supervisor's owner_publish step (stepTicket, re-run every tick from a fresh nextStep). ctx: the tick's context plus
 * { manifest, launch, act } (supervisor.mjs). Terminal outcomes are written to J.doc.ship_ready; a held merge writes nothing,
 * so the ticket is stepped again next tick.
 */
export async function mergeStep(J, ctx, t, S, published = null) {
  const key = t.key, repoKey = ctx.repo(t);
  const ops = Object.values(J.doc.ops).filter((o) => o.ticket === key && OPS.has(o.op));
  // ASTF-151: obligations deferred past this stage travel with the ship record, and hold the tracker closure (deploy-ops settleDelivery)
  const open = (S?.stage?.obligations ?? []).filter((o) => o.status === 'open').map((o) => ({ row: o.row, stage: o.deferred_stage, follow_up: o.tracker_ref ?? o.trigger }));
  const write = async (rec) => { J.doc.ship_ready[key] = { at_seq: seqOf(S), ...(open.length ? { obligations_open: open } : {}), ...rec, ...(published ? { publication: published } : {}) }; await J.commit(); return { ship_ready: J.doc.ship_ready[key] }; };
  const merged = ops.find((o) => o.op === MERGE_OP && ['merged', 'merged_externally'].includes(o.result?.outcome));
  // never a second merge. ASTF-154: the deployment obligations native policy attaches to it (ship.md "Complete the tracker
  // item"); a merge recorded without that reading (merged externally) is `unknown`, never "none"
  if (merged) return write({ merge: 'merged', shipped: true, op_id: merged.op_id, merge_commit_sha: merged.result.merge_commit_sha, deploy_obligations: Array.isArray(merged.result.deploy_obligations) ? merged.result.deploy_obligations : 'unknown' });
  const pub = publicationOf(published);
  const launchChild = (op, gen, mode, extra = {}) => ctx.launch(J, ctx, t, { op, gen, argv: [process.execPath, MERGE_OPS_SCRIPT, op === PROBE_OP ? 'probe' : 'run'], direct: true, // no bound: owner D10/D11, a slow capture is never killed for elapsed time
    input: { ...childInput(ctx, J, t, S, pub, mode), ...extra } });
  // ASTF-156: a hard CI red of the published head is recovered, never a terminal record. `recheck` reads the head's CI again as a NEW op
  // (the red capture of the evidence op stays); `rerun` is the one re-request of a head whose runner never started
  // a closed PR, a moved head or any other hard refusal is not CI's to correct; (Manual) a precondition of the owner's merge never hides a red
  // a hard failure CI recovery may route: the red itself, and the missing verdict of an original recorded before every original carried it
  // (no second_opinion_outcome key: the corrected head's fresh original records one; the refusal itself stays, engineFailures). A
  // RECORDED verdict that is not PASS is never routed
  const lastReview = (S?.review_chain ?? []).at(-1);
  const verdictMissing = isObj(lastReview) && lastReview.kind === 'original' && !Object.hasOwn(lastReview, 'second_opinion_outcome');
  const recoverable = (f) => f?.code === 'ci_failed' || (f?.code === 'second_opinion_pass_unproven' && verdictMissing);
  const hardRed = (failures, manual = false) => {
    const h = (Array.isArray(failures) ? failures : []).filter((f) => f?.kind === 'hard' && !(manual && OWNER_MERGE_PRECONDITIONS.has(f.code)));
    return h.some((f) => f.code === 'ci_failed') && h.every(recoverable);
  };
  const recover = (ev, recheck) => ciRecover(J, ctx, t, S, pub, ev, { recheck,
    rerun: ({ runs, trigger }) => ctx.launch(J, ctx, t, { op: RERUN_OP, gen: `h${pub.head_sha}`, argv: [process.execPath, MERGE_OPS_SCRIPT, 'rerun'], direct: true,
      input: { schema: INPUT_SCHEMA, mode: 'rerun', repo: pub.repo, head_sha: pub.head_sha, runs, ticket: { key: t.key, worktree: t.worktree, run_id: t.run_id } }, record: { trigger } }) });
  // ASTF-156 + ASTF-135: a red head on a base that ALSO moved belongs to neither route alone: the run follows the base first (its new head
  // gets fresh CI, which recovery then judges), so it is never a terminal record. The red capture stays with its op
  const hardOf = (fs) => (fs ?? []).filter((f) => f?.kind !== 'pending');
  const drifted = (fs) => hardOf(fs).some((f) => f?.code === 'base_moved') && hardOf(fs).every((f) => BASE_DRIFT_CODES.has(f?.code) || f?.code === 'ci_failed');
  if (ctx.strategy !== 'automatic') { // Owner Merge (the default): validate a published PR, record, never merge
    // a wave without publication keeps the pre-PR-6b record exactly; nothing to validate
    // ASTF-143 (PO 2026-12-03): Manual SHIPPED = the PR published and its required CI passed, ready for the owner's handover. No
    // PR (a wave without publication) or a CI that did not pass is recorded too (the ticket stops here: the owner's), but never as
    // `shipped`. While CI runs are still in progress nothing is recorded: the validation runs again (a new op each tick) and the
    // ticket keeps its task slot until CI concludes
    if (!pub.ok) return write(published === null ? { merge: 'awaiting_owner_merge', shipped: false } : { merge: 'awaiting_owner_merge', shipped: false, validation: `not validated: ${pub.reason}` });
    const vOps = ops.filter((o) => o.op === VALIDATE_OP && o.gen.startsWith(`h${pub.head_sha}.v`));
    const v = vOps.at(-1) ?? null;
    if (!v) return { validating: await launchChild(VALIDATE_OP, `h${pub.head_sha}.v`, 'validate') };
    const failures = v.result?.outcome === 'validated' && Array.isArray(v.result.failures) ? v.result.failures : null;
    const handoff = () => write({ merge: 'awaiting_owner_merge', shipped: failures !== null && failures.every((f) => OWNER_MERGE_PRECONDITIONS.has(f?.code)),
      validation: failures !== null ? { failures } : `not validated: ${v.result?.outcome ?? 'unknown'}`, ...(Array.isArray(v.result?.deploy_obligations) ? { deploy_obligations: v.result.deploy_obligations } : {}) });
    if (v.state === 'recorded' && S?.config?.succession !== undefined && failures?.some((f) => f?.code === 'ci_failed') && drifted(failures.filter((f) => !OWNER_MERGE_PRECONDITIONS.has(f?.code))))
      return { parked: 'base_moved', op_id: v.op_id, reason: 'the base moved under a red head: the run follows it (routine base drift) before any CI correction' };
    // ASTF-156: a TERMINAL refusal (a closed PR, a moved head, a moved base: any hard failure that is neither CI's red nor the owner's
    // merge precondition) is the owner's hand-off at once, before EITHER CI wait (a run in progress, a corrected head's pending CI)
    if (v.state === 'recorded' && !hardRed(failures, true) && (failures ?? []).some((f) => f?.kind === 'hard' && f.code !== 'ci_failed' && !OWNER_MERGE_PRECONDITIONS.has(f.code))) return handoff();
    if (v.state === 'recorded' && failures?.some((f) => f?.code === 'ci_runs_in_progress'))
      // ASTF-198: re-read with back-off (never a new validation every tick), short-capped so a green run is seen within minutes
      // Not `parked`: CI verification runs inside the task slot until SHIPPED (PO 2026-12-03)
      {
        const code = v.result.ci_active === true ? 'ci_running' : 'ci_pending', reason = `CI of ${pub.head_sha} has not concluded (runs ${failures.find((f) => f?.code === 'ci_runs_in_progress').detail})`;
        const { parked, ...w } = await pacedRecheck(J, ctx, key, pub.head_sha, { code, reason, parked: 'ci_pending', maxStep: CI_RECHECK_STEPS },
          async () => ({ validating: await launchChild(VALIDATE_OP, `h${pub.head_sha}.v${vOps.length + 1}`, 'validate') }));
        return { ...w, waiting: 'ci_runs_in_progress', cause: code, reason };
      }
    if (v.state !== 'recorded') return { validating: v.op_id };
    // ASTF-157: the owner already merged this exact head: record the merge (and its commit), never a hand-off awaiting it
    if (v.result?.outcome === 'merged_externally') return write(mergedRecord(J.doc.ship_ready[key], v.result.merge_commit_sha, v.op_id));
    // ASTF-157: a validation held because the engine state moved between the tick's read and the child's (a gate ran) is not final:
    // it runs again as a new generation of the same head
    if (v.result?.outcome === 'held' && v.result.failures?.some((f) => f?.code === 'engine_state_moved'))
      return { validating: await launchChild(VALIDATE_OP, `h${pub.head_sha}.v${vOps.length + 1}`, 'validate'), waiting: 'validation_held' };
    // fail closed: SHIPPED only when every remaining validation failure is one of the owner's own merge preconditions (approvals
    // branch rules still require, a base to update, the merge order, the merge method or queue); any other failure (CI not green,
    // an unstable state, a review or gate mismatch) is the owner's hand-off without SHIPPED; a failed provider read
    // is diagnosed and waited for instead (ASTF-175, below)
    const revalidate = async () => ({ validating: await launchChild(VALIDATE_OP, `h${pub.head_sha}.v${vOps.length + 1}`, 'validate') });
    if (hardRed(failures, true)) return recover(v, revalidate);
    const corrected = Object.values(J.doc.ops).some((o) => o.ticket === key && o.op === CORRECT_OP && o.result?.outcome === 'recorded');
    const unsettled = (failures ?? []).filter((f) => f?.kind === 'pending' && CI_PENDING.has(f.code));
    // ASTF-175 (PO 2026-12-09, BRD 17.3, 17.4, 24.6): a provider read that failed is no evidence either way and never a terminal hand-off.
    // When every failure that is not the owner's own merge precondition is a wait (`pending`) and one is a failed read, on any head
    // (ordinary or corrected), the child's diagnosis (diagnoseGh) routes it. Every route is a paced re-read (pacedRecheck) that resumes by
    // itself the moment the reads work:
    // - unreachable / rate_limited / provider_unavailable: the availability wait (cause github_unreadable, the diagnosis in the reason);
    // - credentials / repo_not_accessible / sso_authorization, and a read_specific ladder that is exhausted: a NAMED wait the owner sees
    //   (cause external_prerequisite: the owner action and the diagnosis), re-read on a slow back-off, so restored access resumes the run
    //   with no owner step;
    // - read_specific (reachable, authenticated, this read's own failure): a finite approach ladder, not a counter: the normal read again,
    //   then ONE changed approach (the same read with explicit API headers), then the named wait with the evidence. Progress is a signature
    //   never seen for this head (a bounded `seen` list): alternating known signatures advance the ladder.
    // Ladder position, signatures and evidence are telemetry fields of ci_recovery[key]; its `checks` count is telemetry only. Hard (red)
    // and authority failures keep their handling above and below.
    const rest = (failures ?? []).filter((f) => !OWNER_MERGE_PRECONDITIONS.has(f?.code));
    if (rest.length && rest.every((f) => f?.kind === 'pending') && rest.some(ghReadFailure)) {
      const reads = rest.filter(ghReadFailure);
      const d = isObj(v.result?.gh_diagnosis) ? v.result.gh_diagnosis : { class: 'unreachable', why: 'no diagnosis was recorded', signature: 'undiagnosed', evidence: [] };
      const all = (J.doc.ci_recovery ??= {}), rec0 = all[key]?.head === pub.head_sha && all[key]?.code === 'github_unreadable' ? all[key] : null;
      const seen = rec0?.seen ?? [], fresh = !seen.includes(d.signature);
      const ladder = d.class !== 'read_specific' ? (rec0?.ladder ?? 0) : rec0?.ladder_op === v.op_id ? rec0.ladder : fresh ? 1 : (rec0?.ladder ?? 0) + 1;
      const endpoints = [...new Set((d.evidence ?? []).map((e) => e?.endpoint).filter(Boolean))].join(', ') || reads.map((f) => f.code).join(', ');
      const ACTIONS = { credentials: 'authenticate gh for the provider (gh auth login, or renew the token the run uses)', repo_not_accessible: `grant the authenticated gh account read access to ${pub.repo} (or correct the remote)`,
        sso_authorization: 'authorize the token for the organization\'s SAML single sign-on' };
      const action = ACTIONS[d.class] ?? (d.class === 'read_specific' && ladder >= 3 ? `the provider's answer to ${endpoints} stays unreadable although gh is authenticated and the provider reachable (the normal read and one changed approach failed alike): check that endpoint's answer on the provider` : null);
      const approach = d.class === 'read_specific' && ladder === 2 ? 'alternate' : 'normal';
      const reason = `${d.class}: ${d.why}; failed reads: ${reads.filter((f) => f.detail != null).map((f) => `${f.code} [${f.detail}]`).join('; ') || reads.map((f) => f.code).join(', ')}`
        + (action ? `; the owner's action: ${action}; read again on a slow back-off, the run resumes by itself once it reads`
          : d.class === 'read_specific' ? `; next: ${approach === 'alternate' ? 'one changed read approach' : 'the normal read again'}` : '; waiting for the provider, read again with back-off');
      const fields = { class: d.class, signature: d.signature, ladder, ladder_op: v.op_id, approach, seen: d.class === 'read_specific' && fresh ? [...seen, d.signature].slice(-8) : seen,
        ...(action ? { external_prerequisite: { class: d.class, action, diagnosis: d.why, signature: d.signature, evidence: d.evidence ?? [] } } : { external_prerequisite: null }) };
      if (rec0) Object.assign(rec0, fields); // rides pacedRecheck's own commit, before any re-read is launched
      const r = await pacedRecheck(J, ctx, key, pub.head_sha, { code: 'github_unreadable', parked: 'ci_external', maxStep: action ? PREREQUISITE_RECHECK_STEPS : CI_RECHECK_STEPS, reason },
        async () => ({ validating: await launchChild(VALIDATE_OP, `h${pub.head_sha}.v${vOps.length + 1}`, 'validate', approach === 'alternate' ? { read_approach: 'alternate' } : {}) }));
      if (!rec0) { Object.assign(all[key], fields); await J.commit(); } // a new record: pacedRecheck only created it (its first read is paced, nothing launched)
      return action ? { ...r, cause: 'external_prerequisite', action } : r; // named on every tick of the wait, a re-read tick too
    }
    // a CORRECTED head whose CI is still pending or incomplete stays in paced validation (never the owner's hand-off of a head the Factory
    // itself just produced); an ordinary head keeps the pre-existing hand-off (ASTF-143)
    if ((corrected && unsettled.length)) return pacedRecheck(J, ctx, key, pub.head_sha, { code: v.result?.ci_active === true ? 'ci_running' : 'ci_pending', parked: 'ci_pending', reason: `CI of the corrected head ${pub.head_sha} has not concluded (${unsettled.map((f) => f.code).join(', ')}). Nothing is cancelled or re-requested: check it on the host; the run re-reads it by itself` }, revalidate);
    return handoff();
  }
  const cov = coverage(ctx.manifest, t, S);
  if (!cov.ok) return write({ merge: 'needs-owner-authority', reasons: cov.reasons }); // parked; the run's strategy is unchanged
  if (!pub.ok) return { parked: 'publication_not_recorded', reason: pub.reason }; // merge is never armed without PR-6a's push + PR for the head
  const attempts = ops.filter((o) => o.op === MERGE_OP && o.gen.startsWith(`h${pub.head_sha}.a`));
  const cur = attempts.at(-1);
  const last = cur?.state === 'recorded' ? cur.result : null;
  if (last?.outcome === 'needs_owner_authority') return write({ merge: 'needs-owner-authority', reasons: last.failures.filter((f) => f.kind === 'authority').map((f) => f.code), failures: last.failures });
  // ASTF-135: a succession run prevented ONLY because the base moved is not terminal: nothing is written, the ticket stays stepped and the
  // supervisor's base re-validation at owner_publish recovers it (a successor generation, then a new head and a new merge op)
  // a pending reading (a wait) decides nothing; `pr_not_mergeable` only describes the OLD head against the moved base, which the new
  // generation's head replaces: confirmed drift plus those is recovered too
  if (last?.outcome === 'prevented' && S?.config?.succession !== undefined && drifted(last.failures))
    return { parked: 'base_moved', op_id: cur.op_id, reason: 'the base moved under the merge: the run follows it (routine base drift) before a new merge' };
  if (last?.outcome === 'prevented' && hardRed(last.failures)) return recover(cur, async () => ({ merging: await launchChild(MERGE_OP, `h${pub.head_sha}.a${attempts.length + 1}`, 'automatic') }));
  if (['prevented', 'head_moved', 'refused'].includes(last?.outcome)) return write({ merge: 'prevented', op_id: cur.op_id, failures: last.failures ?? [] });
  if (last?.outcome === 'nothing_ran' && cur.failures) return { blocked: J.doc.blocked[key] ?? null }; // written with its Block (publishLaunchFailed)
  const telemetry = cur?.wait ? { waits: { count: cur.wait.count, cause: cur.wait.cause, since: cur.wait.since, last: cur.wait.last_at } } : {};
  if (isWaiting(cur)) {
    // the existing no-progress rule, for a journal-local cause only: the same cause on the last two runs with the engine seq and
    // the merged set unchanged -> PARKED no_progress (no child, no write) until either moves. Provider causes are never parked.
    const k = waitKey(cur.wait?.cause, S, J, earlierMigrations(ctx.manifest, t.key, (x) => ctx.deps.readState(ctx.ticket(x))));
    if (k !== null && cur.wait?.keys?.[0] === k && cur.wait?.keys?.[1] === k) return { parked: 'no_progress', cause: cur.wait.cause, ...telemetry };
    // the SAME op again: its input is rewritten with the current pointers (state digest, merged set) before the re-run
    writeFileSync(cur.files.input, JSON.stringify(childInput(ctx, J, t, S, pub, 'automatic')), { mode: 0o600 });
    return { merging: await launchChild(MERGE_OP, cur.gen, 'automatic'), ...telemetry };
  }
  // the first run of this head (or a legacy recorded non-terminal attempt): a new op
  return { merging: await launchChild(MERGE_OP, `h${pub.head_sha}.a${attempts.length + 1}`, 'automatic') };
}

/** A merge op re-armed by a hold or a proven-no-effect launch failure: at intent, no pid (re-run under the SAME id, D11). */
export const isWaiting = (o) => Boolean(o && o.op === MERGE_OP && o.state === 'intent' && !o.pid && (o.wait || o.failures));
/** Pending causes the journal or the engine state alone decide (so a repeat with both unchanged is no progress). */
const LOCAL_CAUSES = new Set(['migration_order_pending']);
/**
 * Child results that are launch failures (counted consecutively), not waits: only an input the child cannot use. A child error
 * before the marker (an unparsable provider page, an outage-shaped reply) stays a wait: a provider condition is never counted.
 */
const LAUNCH_FAILURES = new Set(['merge_input_invalid']);
/**
 * The no-progress key of a wait: null unless every cause is journal-local; else cause | engine seq | merged set | earlier
 * migrations (ASTF-154 review). `earlier` is the set the HELD child's input carried when the wait is recorded, and the set
 * re-derived NOW when the park is decided: an earlier ticket that was unreadable (a potential migration) for the child and is
 * readable as no migration now differs, so the ticket re-runs instead of parking forever. null `earlier` -> null (never parks).
 */
function waitKey(cause, S, J, earlier) {
  if (typeof cause !== 'string' || !cause || !cause.split(',').every((c) => LOCAL_CAUSES.has(c))) return null;
  if (!Array.isArray(earlier)) return null;
  const merged = Object.entries(J.doc.ship_ready).filter(([, r]) => r.merge === 'merged').map(([k]) => k).sort();
  return `${cause}|${seqOf(S)}|${merged.join(',')}|${[...earlier].sort().join(',')}`;
}

/** The child's input: pointers and the journal-derived facts; every condition is re-read by the child itself. */
function childInput(ctx, J, t, S, pub, mode) {
  let file = null, digest = null;
  try {
    file = ctx.deps.stateFile(t);
    const bytes = readFileSync(file);
    // bound to the state stepTicket read BEFORE nextStep: equal bytes now means the state did not move across that read
    if (JSON.stringify(JSON.parse(bytes.toString('utf8'))) === JSON.stringify(S)) digest = sha256(bytes);
  } catch { /* the child reports engine_state_unreadable / engine_state_moved: a hold, never a Block */ }
  const merged = Object.entries(J.doc.ship_ready).filter(([, r]) => r.merge === 'merged').map(([k]) => k);
  const earlier = earlierMigrations(ctx.manifest, t.key, (k) => ctx.deps.readState(ctx.ticket(k)));
  return { schema: INPUT_SCHEMA, mode, wave_id: ctx.manifest.wave_id, ticket: { key: t.key, worktree: t.worktree, run_id: t.run_id, deps: t.deps ?? [] },
    classes: coverage(ctx.manifest, t, S).classes, repo: pub.repo, base: pub.base, claim: J.paths?.dir ? claimOf(J.paths.dir, pub.repo, pub.base) : null, number: pub.number, head_sha: pub.head_sha,
    state_file: file, state_sha256: digest, candidate_id: S?.ship_ready?.candidate_id ?? null, merged, earlier_migrations: earlier };
}

/**
 * Settle one merge / probe / validate op (supervisor settle delegates here). Never replays: a release that may have reached
 * the merge command is ambiguous until a probe confirms it (probes counted, D11: never a Block by count).
 */
export async function settleMerge(J, ctx, o) {
  const r = await settleMergeOp(J, ctx, o);
  releaseClaims(J); // after every settle: a claim whose holder sent nothing or is settled goes (journal-derived, no timer)
  return r;
}
async function settleMergeOp(J, ctx, o) {
  const { deps } = ctx;
  if (o.state === 'intent' && !o.pid) {
    if (o.op !== MERGE_OP) return ctx.act(J, ctx, o); // a read-only child never released: nothing ran, act now
    // a merge op: a waiting one is re-run by mergeStep (fresh owner_publish, fresh input); a never-released one is a launch failure
    return isWaiting(o) ? o : publishLaunchFailed(J, o, 'never_released');
  }
  if (o.state === 'ambiguous' && o.result_why === 'unconfirmed') return probeStep(J, ctx, o);
  const id = groupIdentity({ pgid: o.pgid, leader_start: o.leader_start }, deps.isAlive);
  if (id === 'verified') return o; // still running: no deadline (owner D10/D11), never killed or counted for elapsed time
  // D10 (RCA-D10-ROUND2): a merge op's result counts only through the one owner (this attempt's envelope, its launcher done)
  const { env } = (deps.opResult ?? opResult)(o);
  if (!env && id !== 'gone') { // neither an envelope nor proof the group is gone: re-read next tick, counted (D11: never a Block)
    await J.probe(o.op_id, `group identity ${id}, no envelope`);
    return J.op(o.op_id);
  }
  const res = readJson(o.files.out);
  const acting = existsSync(markerOf(o.files.input));
  // a probe that could not read GitHub is re-armed under the SAME op (a wait), never counted as a probe
  if (o.op === PROBE_OP && res?.schema === RESULT_SCHEMA && res.outcome === 'unreadable')
    return J.rearm(o.op_id, { wait: { kind: 'unreadable', cause: 'unreadable', reason: String(res.reason ?? ''), count: (o.wait?.count ?? 0) + 1, since: o.wait?.since ?? new Date().toISOString(), last_at: new Date().toISOString() } }, 'after-wait-record');
  if (o.op === RERUN_OP) return J.move(o.op_id, 'recorded', { result: res?.schema === RESULT_SCHEMA ? res : rerunSettled(o.files.input) }); // ASTF-156: per run, never replayed
  if (o.op !== MERGE_OP) return J.move(o.op_id, 'recorded', { result: res?.schema === RESULT_SCHEMA ? res : { outcome: 'nothing_ran', acted: false } }); // read-only children
  if (res?.schema === RESULT_SCHEMA && res.acted === true && res.outcome === 'provider_refused' && o.state !== 'ambiguous') {
    // a provider refusal confirmed by a read (open, unmerged, same head): nothing merged; the marker goes and the SAME op waits
    rmSync(markerOf(o.files.input), { force: true });
    const now = new Date().toISOString();
    return J.rearm(o.op_id, { failures: 0, wait: { kind: 'held', cause: 'provider_refused', reason: String(res.refusal ?? '').slice(0, 500), count: (o.wait?.count ?? 0) + 1,
      since: o.wait?.since ?? now, last_at: now, keys: [o.wait?.keys?.[1] ?? null, null] } }, 'after-wait-record');
  }
  if (!acting && o.state !== 'ambiguous') {
    // provably never invoked the merge (no marker): a child that left no result, or failed, is a launch failure of the SAME op
    // (consecutive count); a hold is a WAIT: the same op is re-armed, one record per wait (D11), never counted
    const held = res?.schema === RESULT_SCHEMA && res.acted === false && res.outcome === 'held' ? res : null;
    const fail = !res || res.schema !== RESULT_SCHEMA ? 'no_result' : held && held.failures.find((f) => LAUNCH_FAILURES.has(f?.code))?.code;
    if (fail) return publishLaunchFailed(J, o, fail, held ? (held.failures[0]?.detail ?? null) : null);
    if (held) {
      const t = ctx.ticket(o.ticket);
      const prev = o.wait ?? null, now = new Date().toISOString();
      const cause = held.failures.map((f) => f?.code).filter((c) => typeof c === 'string').join(',');
      const reason = held.failures.slice(0, 3).map((f) => `${f?.code}: ${typeof f?.detail === 'string' ? f.detail : JSON.stringify(f?.detail ?? null)}`).join('; ').slice(0, 500);
      let key = null;
      try { key = t ? waitKey(cause, deps.readState(t), J, readJson(o.files?.input)?.earlier_migrations) : null; } catch { /* unreadable: never parks */ }
      return J.rearm(o.op_id, { failures: 0, wait: { kind: 'held', cause, reason, count: (prev?.count ?? 0) + 1, since: prev?.since ?? now, last_at: now,
        keys: [prev?.keys?.[1] ?? null, key] } }, 'after-wait-record');
    }
  }
  const final = res?.schema === RESULT_SCHEMA && ((res.acted === false && !acting) || (res.acted === true && ['merged', 'head_moved'].includes(res.outcome)));
  if (final) return J.move(o.op_id, 'recorded', { result: res.outcome === 'head_moved' ? { ...res, outcome: 'prevented' } : res });
  // the merge command may have been invoked and its outcome is not confirmed: ambiguous, never replayed
  if (o.state !== 'ambiguous') o = await J.move(o.op_id, 'ambiguous', { why: 'merge invoked, outcome unconfirmed', result_why: 'unconfirmed', child: res ?? null });
  else o = await J.update(o.op_id, { result_why: 'unconfirmed', child: res ?? o.child ?? null }); // a missing re-read never erases the child's reading
  return probeStep(J, ctx, o);
}

/** Read-only probes of an ambiguous merge op (each one a detached probe child), one per tick, counted (D11: telemetry). */
async function probeStep(J, ctx, o) {
  const t = ctx.ticket(o.ticket);
  const probes = Object.values(J.doc.ops).filter((p) => p.op === PROBE_OP && p.probe_of === o.op_id);
  if (probes.some((p) => p.state !== 'recorded')) return o; // a probe is running; it settles on its own
  const last = probes.at(-1)?.result;
  // the child's own reading of the deploy obligations survives reconciliation (ASTF-154); none read -> 'unknown' downstream
  const read = Array.isArray(o.child?.deploy_obligations) ? { deploy_obligations: o.child.deploy_obligations } : {};
  if (last?.outcome === 'merged') return J.move(o.op_id, 'recorded', { result: { acted: true, outcome: 'merged', merge_commit_sha: last.merge_commit_sha, via: 'reconcile', ...read } });
  if (last?.outcome === 'not_merged') return J.move(o.op_id, 'recorded', { result: { acted: true, outcome: 'prevented', failures: [hard('head_moved', last.head)] } });
  if (!t) { // the ticket left the manifest: no probe can be launched for it
    await J.block(o.ticket, 'ambiguous_unresolved', `op ${o.op_id}: the merge outcome stayed indeterminate after ${probes.length} probes and the ticket is not in the manifest; never retried`, { op_id: o.op_id });
    return o;
  }
  if (J.doc.blocked[o.ticket]) return o; // no new probe child for a Blocked ticket (G3); a recorded verdict was read above
  const merge = readJson(o.files.input) ?? {};
  await ctx.launch(J, ctx, t, { op: PROBE_OP, gen: `${o.gen}.p${probes.length + 1}`, argv: [process.execPath, MERGE_OPS_SCRIPT, 'probe'], direct: true, // no bound: owner D10/D11, a slow capture is never killed for elapsed time
    input: { schema: INPUT_SCHEMA, mode: 'probe', repo: merge.repo, number: merge.number, head_sha: merge.head_sha, ticket: merge.ticket }, record: { probe_of: o.op_id } }); // ASTF-131: the run, for the probe's version guard
  return J.op(o.op_id);
}

// ------------------------------------------------------------------------------------------------- CLI

export async function main(argv) {
  const [cmd, flag, file, ...rest] = argv;
  if (!['run', 'probe', 'rerun'].includes(cmd) || flag !== '--input' || !file || rest.length) { process.stderr.write('usage: merge-ops.mjs run|probe|rerun --input <file>\n'); return 2; }
  let input = null;
  try { input = JSON.parse(readFileSync(file, 'utf8')); } catch { /* reported below */ }
  const res = cmd === 'probe' ? await runProbe(input ?? {}) : cmd === 'rerun' ? await runRerun(input, file) : await runMerge(input, file);
  process.stdout.write(JSON.stringify(res) + '\n');
  return 0;
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => {
    // an unexpected error: it acted only if the durable marker exists (then the outcome is unconfirmed, never 'not merged')
    const acted = typeof process.argv[4] === 'string' && existsSync(markerOf(process.argv[4]));
    process.stdout.write(JSON.stringify(out({ acted, outcome: acted ? 'unconfirmed' : 'held', failures: [pending('merge_child_error', String(e?.message))] })) + '\n');
    process.exitCode = 1;
  });
}
