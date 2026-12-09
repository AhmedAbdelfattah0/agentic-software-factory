# SHIP — compact evidence, one commit, and external completion

Loaded when SHIP starts. REVIEW has already returned PASS for one exact candidate.

## Canonical outcome vocabulary

Every rule, proof and review row uses:

```text
OUTCOME_VOCABULARY
PASS             ran and satisfied every applicable condition
FAIL             did not pass and blocks completion
NOT_TRIGGERED    the detector proved the check's trigger false
NOT_APPLICABLE   a specific rule or comparator does not apply, with evidence
DEGRADED         reduced coverage ran and every omitted class/family is named
```

Execution detail may use FULL, REUSED, GROUPED or REDUCED. REDUCED accompanies
DEGRADED, never PASS. Blank, missing or unknown outcomes fail closed.

## The execution record

The approved plan ends with a delimited execution block. Append one UTF-8 JSON
object per event immediately before its end marker. Never edit or reorder an
existing object.

Every event carries run_id, event and timestamp. Use only these event names:

| Event | Required evidence |
|---|---|
| **START** | `approved_plan_digest` (`sha256:<64 hex>`), `approved_by` (OPTIONAL; descriptive metadata only, never checked; the approval authority is native Plan Mode approval (ExitPlanMode) plus the approved-plan digest binding), optionally `approval_surface` (`terminal|desktop|plannotator`; OPTIONAL audit field, never evidence of approval), target base and approval time (`approved_at`, ISO-8601, not in the future; `timestamp` is read when absent), which sets security-policy grandfathering. Compute the digest with `node scripts/brief.mjs plan-digest --plan <plan>`, never with `shasum`; write START only after the narrative is final; run `node scripts/brief.mjs start-check --plan <plan> --run-id <id>` before dispatching (`--run-id` is required; a START without a safe `run_id` is refused, as the engine ignores it; a `timestamp`-only START passes with a `start_timestamp_legacy` warning because the engine reads it, but new runs write `approved_at`; `ok` is necessary, not sufficient, because start-check cannot see the engine's trusted-START quiescence rule); never edit the narrative after START |
| **RED** | test paths, exact command, failing test names with their assertion messages, any stub paths written first; appended before the first non-test Design Contract write. The RED record is the `gate red` evidence; no hand-written RUN-STATE RED line exists. A refused `gate red` (unsupported runner output) is resolved through the project's native runner and format and re-run; if no safe native verification exists, only that node and its dependents stay blocked with the named blocker. |
| **PROVE** | command outcomes, rule/test/docs/parity/VAPT evidence and degradations |
| **REVIEW** | profile, candidate ID, primary identity, optional identity/degradation, coverage, findings, dispositions and outcome; a `ui` run adds `parity_outcome` and `graded_artifacts.parity` (the sign-off check reads them, design-parity.md CI) |
| **REPAIR** | finding IDs, changed paths, affected closure, rerun commands and new candidate ID |
| **CONFIRM** | reviewer, candidate ID, checked findings/closure and outcome; a `ui` run carries `run_id`, the final `parity_outcome` (`PASS` or `FAIL`) and restates the REVIEW's `graded_artifacts.parity` |
| **WAIT_FOR_USER** | phase, reason and the one action needed |
| **FAIL** | phase, terminal evidence and remaining work |
| **SHIP_READY** | reviewed candidate ID; the engine event carries `run_id`, `event_id`, `candidate_id` and a timestamp (plus `generation` on a succession run and the stage fields on a `stagePolicy` run), and the approved-plan digest is bound by the run's START event |
| **SECURITY_ADDENDUM** | `run_id`, `addendum_id`, `pairs`, `authorized_by` (owner or factory, optionally `:<detail>`, ASTF-133; add-only), `reason`; authority event, add-only; each pair has boundary, control, node, specs |
| **SECURITY_REASSESSED** | `run_id`, `event`, `event_id`, `candidate_id`, `plan_digest`, `catalog_digest`, `addendum_set`, `outcome`, `timestamp`; engine-recorded, not authority |

This is an execution summary, not a source archive. Do not store copied source
bytes, prose preimages, per-line timing chatter or duplicate findings. Persist
lists and derive counts when presenting them.

The local run log from [observability.md](observability.md) is the timing source
of truth. The committed execution block records compact outcomes and the run ID,
not duplicate timing chatter. A status message creates neither kind of event.

## Candidate identity

REVIEW computes the candidate ID with
scripts/candidate-id.mjs from the installed ship-ticket folder. It hashes the
final state of all changed and untracked candidate paths relative to the merge
base.

The command excludes:

- the plan artifact, whose approved narrative is protected by its separately
  recorded approved-plan digest;
- session-log.md, whose single predeclared entry is appended before commit.

Recompute with the same base and exclusions immediately before commit and on any
SHIP resume. A mismatch is FAIL because the candidate is no longer the one that
passed review.

## Before the commit

Against the immutable reviewed candidate, run these read-only confirmations
concurrently, then join once:

- the final REVIEW or CONFIRM event is PASS;
- the approved-plan digest still matches;
- the recomputed candidate ID matches the reviewed ID;
- every candidate path remains inside the Design Contract;
  Rerun `check-pr-scope.mjs check` on the frozen candidate: its `candidate_id` must equal the reviewed ID and its outcome must be `CLEAN`; a stored record is never trusted.
  `CLEAN` covers planned and supporting paths, and supporting paths are outside
  the Design Contract: they must be listed and accepted by the reviewer, so
  `CLEAN` alone does not establish this line. On an engine run with security
  policy 2, reassess reports a supporting path outside the DAG writes as an
  out-of-plan path (REAPPROVAL).
  The pre-REVIEW run is recorded in the PROVE event as
  `scope: {outcome, material[], record_sha}` (`record_sha` is the sha256 of the
  record it printed), and the PR body lists the supporting and flagged paths and every
  recorded technical deviation (from engine state: id, actor, paths, corrective work, reason;
  the scope record lists its paths as class `deviation`, ASTF-133).
  Use the run's base as `--base` and, on an engine run, the bound DAG as `--dag`.
  The scope is the approved fenced `scope-contract` block; a contract or mode
  change is a plan change, re-approved through `ExitPlanMode`, never an edit at
  SHIP. The check reads the block from the approved plan the START digest binds; no second hash and no saved quote is
  restated. The check does not prove what the
  owner saw or authorize execution: native ExitPlanMode approval given on a qualified
  approval surface remains mandatory, and without it SHIP reports `scope approval NOT verified: the approval was not a native ExitPlanMode approval on a qualified approval surface; do not build`.
  At SHIP, exit 1 is **WAIT_FOR_USER** (a material path is neither planned nor a recorded
  deviation: a path the objective needs is recorded with `deviate`, which invalidates the review
  (the deviation authorizes one fresh original review of the combined candidate); anything else is business scope and needs
  re-approval); exit 2 or 3 means fix the input and rerun, and never commit
  meanwhile. A refusal leaves any earlier record in place by design; it is never
  read as evidence.
  **Exit 0 is never a commit or freeze permission.** It proves the path set
  against the approved roots, nothing more, and no gate reads the record;
- the task-specific proof commands remain green or have unchanged reusable
  evidence (the project's own CI is required green at SHIP, below);
- every applicable security row in plan section 3b has the latest recorded status
  `verified` or `not applicable`. Before this check, run any row whose "Runs
  when" came after PROVE (staging, a read-only external check) automatically when
  its tooling and permission allow. A `not applicable` set after approval needs
  its recorded reason. Any other status (`planned`, `partially verified`,
  `unverified`, `failed`, or no status) blocks SHIP: run or fix the check, or
  show by evidence that the row does not apply. No acceptance, the owner's
  included, waives it (BRD 7.4, ASTF-133); a row that cannot be verified safely
  blocks only this ticket. One exception, on a run with
  `config.stagePolicy` only: a row that the approved `stage-policy-v1` line
  defers to a later stage is an OPEN obligation, not an exception and not a
  waiver. SHIP_READY carries it in `obligations_open` and covers the merge stage
  only. Nothing marks it verified, and it is closed only through the follow-up
  ticket its tracker or trigger names, by that ticket's own acceptance, and this
  ticket's tracker item stays open while an obligation is open (the run ends
  naming it; it never announces `tracker_due`). Every
  other row keeps the rule above, including any current-stage row, which can
  never be deferred. A legacy waiver line in RUN-STATE accepts nothing, and a
  SHIP_READY an older engine accepted under one is never published. The PR
  body lists every applicable row that is not `verified` (an open obligation);
- no unrelated user changes would enter the commit.

Re-run `base-drift.mjs check` (brief.md) before SHIP. After
SHIP_READY is appended, `ship-ready-check.mjs check
--run-state <plan> --engine-log <log> --run-id <ID> --require-event` verifies it against the engine log; the supervisor creates the
commit only for a SHIP_READY the Engine itself accepted, and nonzero stops (`WAIT_FOR_USER`). A nonzero result is a gate failure; SHIP has no degraded route.

**Reuse valid evidence** (before REVIEW freezes the candidate). After a green run, a docs-only or otherwise unaffected delta
re-runs only the gates whose inputs it changes; unchanged evidence is reused. A run
made with a dirty-tree override (a repository gate's `--allow-dirty` or equivalent) is
never final evidence (a gate script that diffs `merge-base...HEAD` checks nothing before the one commit), and the final validation still runs on the delivered candidate. Record timing through the existing run log only.

Append SHIP_READY and the one predeclared ticket-keyed session-log entry. Those two
recording writes are excluded from candidate identity. No code, test, comment,
documentation, parity or VAPT evidence may change after REVIEW PASS.

Outside the candidate, summarize the run's carrier usage log with `usage.mjs
summary` and remove only this run's labelled containers with
`docker-lifecycle.mjs cleanup <owner> <run-id>` (dry run first, then `--apply`).
Neither step writes to the repository ([execution-harness.md](execution-harness.md)).
A run that ends in FAIL runs the same two steps (see "When execution may yield"
in `SKILL.md`).

## One commit

The commit contains:

- implementation and tests;
- the approved plan and compact execution events;
- the UI parity artifact when UI is triggered;
- the VAPT artifact and committed abuse tests when a trust boundary is triggered;
- documentation changes;
- the ticket-keyed session-log entry.

Before anything is handed over or published, SHIP_READY is re-validated against the current base: on a succession run the
supervisor recovers routine base drift first, and the generation that records it invalidates SHIP_READY until RED, the proof and
(after a review) one fresh review are renewed on the new base ([execution-harness.md](execution-harness.md), Routine base drift).
The supervisor creates this one commit itself (`publishStep`'s commit op), not the model: only when HEAD is still the recorded
merge base on the ticket branch (or, after a base move of a branch that already carried commits, the generation's merge commit,
whose tree is exactly the merge base's) and the work tree's candidate id, computed with the engine's own helper, IS the reviewed candidate.
It stages the whole work tree (so the pinned exclusions, the plan and the session log, ride in it), commits once with the approved
plan's title (closing keywords defused) and checks the content again right after (`bindContent`). A work tree that is not the
reviewed candidate is never committed: the ticket parks `awaiting_commit` naming it. The repository's own commit hooks run as
`git commit` would run them (`pre-commit` on the staged tree, `prepare-commit-msg` and `commit-msg` on the message, `post-commit`
after), through native `git hook run`, so a mandatory hook is never bypassed: a failing hook parks `commit_hook_failed` with its
output. The tree written must itself be the reviewed candidate, measured as a checkout of it would write it (smudge filters
applied): a hook, a clean filter that stores other bytes, or a concurrent write that changes it parks `commit_tree_mismatch` and
nothing is committed; a filter that round-trips (LFS-style) is fine. It never amends, never forces and never
touches another branch. It then publishes the commit once ("Open and link the PR"). Do not create a WIP commit or amend later
merely to record external results.

A task is one branch, one commit and one PR. A batch of N tasks is N of each, through the same supervisor, with a declared dependency
(`dep_mode: merged`) where one task needs another's merged code; nothing is stacked on a shared branch.

Commit, push, PR, CI and tracker results do not exist before the commit. Report
them to the user and tracker as an external completion projection keyed by run ID
and candidate ID; do not write another repository commit to backfill them.

## Supported delivery boundary

The Engine's publication, merge observation and deployment evidence support **GitHub (github.com) remotes only**, one branch, one commit and
one PR per task, for one task and for N alike. A remote that is not a github.com repository parks that task (`publish_target_unbound`) as
its named blocker with its state and evidence kept: there is no hand route and no other host in this release. Extending delivery to
another host is a separate owner decision, not a fallback.

## Open and link the PR

On GitHub the supervisor publishes every task, a batch of one or of N, through the Factory's one publication path
(`publishStep` and its classifier, run by `supervisor.mjs run`); nobody runs a hand-written `git push` and `gh pr create`,
and there is no separate single-ticket publication command. The one SHIP commit is the supervisor's too (above); a work tree that is not the
reviewed candidate parks the ticket (the stalled entry names it) and nothing is committed.

It acts only when the engine accepts SHIP_READY for the current candidate. Authority comes from the run, never the caller:
the plan is `.specs/plans/<KEY>.md` and is rendered only when its digest is the approved one; the pushed branch is the
manifest's ticket branch (it must carry the ticket key); the base is the pinned base or `config.base` (a run measured against
`HEAD` has no base to publish against: that ticket is Blocked `publish_base_unnamed`, the actual blocker, with its state and
evidence kept). On a run without a pinned repository identity, the remote's github.com repository and `config.base` are bound
in the wave journal at the first publication, the recorded merge base must be in that remote branch (`publish_base_unverified`
parks it: fetch the base, or fix the branch), and a re-pointed remote parks it (`publish_target_changed`). A remote that is
not a github.com repository parks it `publish_target_unbound`: the Engine publishes to GitHub only, and another host is a named
blocker for that task, not a hand route. It creates (or adopts, after a crash) the one SHIP commit (never an amend; a dirty work tree outside the reviewed candidate, or a
commit message carrying a closing reference or a Smart Commit command, parks it and nothing is touched), pushes that exact
commit without force and opens one PR. The PR body is built from the approved plan and the engine's records: objective,
changes, verification, review, security and limitations; a missing record is printed as not recorded, and closing keywords are
defused, so the PR never closes a ticket. The title is defused too. Every step is a journal op of the wave (one journal per
wave, the same records for one task and for N), and a PR is recorded only when it is on the pushed head with exactly that body
(`pr_body_mismatch` otherwise). After a crash or interruption run the entry again: it settles what already happened and
continues, so an effect that can be observed (the pushed ref, the created PR) is adopted and never repeated: one push and one
PR per task, and each task has its own PR. An interruption after the act marker whose effect cannot be observed stays
ambiguous; it is probed, never replayed, and needs the owner. A Block stays in the journal until the owner resolves it by a new
wave journal. Publication never merges, deploys or changes a tracker item; delivery (Manual or Automatic Merge) is the
supervisor's merge step on the same journal. Limits: the remote URL is checked by its configured value; a same-user Git URL
rewrite (`url.<x>.insteadOf`) is trusted, as in every engine base read.

After the
PR exists, link/comment it in the tracker while polling the required CI checks;
these operations are independent and may overlap. Use the tracker's supported
artifact link, development-panel integration or description/comment convention.

Wait for the CI commands enumerated from the repository configuration during
UNDERSTAND. Do not wait for optional PR review bots. A missing artifact-specific
check is a previously declared degradation, not a check to poll forever.

## CI and external failures

- A deterministic red CI result is a delivery blocker the Factory owns, wherever CI ran
  (locally or on any hosted provider; the project defines its CI, the Factory consumes its
  result). Read the failure, find the root cause and correct it under the corrective-iteration
  rule ([SKILL.md](../SKILL.md)). Never mutate the reviewed commit in place, amend or force-push.
  **Supervised recovery (ASTF-156, any run, Manual and Automatic delivery; `scripts/ci-recovery.mjs`).**
  A hard red of the published head's required CI is evidence, not a terminal record (the red
  capture stays beside the validation or merge op; a terminal refusal such as a closed PR, a moved
  head or a moved base is never routed, and in Manual it is the owner's hand-off at once, before
  any CI wait; an original review recorded before every original carried the second opinion's
  verdict does not make a red terminal, though it alone still refuses the merge). A red whose jobs
  ran no step on no runner, on positive evidence (every job's steps read, none executed, no runner
  name and no runner id, the attempt's whole job list read), has exactly those runs re-requested ONCE per head (`ci.rerun`,
  each run and its jobs re-read right before its own POST), never a re-run of a job that executed;
  still red, it is diagnosed. One read-only diagnosis per captured failure (`ci.diagnose`, the RCA's
  strong route; new evidence on the same head is diagnosed again) classifies it implementation,
  test, transient or external from the failing checks, annotations and failed log tails (the same
  field defect twice Blocks; a reply recorded without a field code never counts as the same
  defect). A provider that failed (including an error printed with exit 0) cools
  its route and an alternate is tried. External (or transient) parks that ticket and re-reads the
  SAME head on the existing back-off: a later green continues, nothing is Blocked. Implementation or
  test is one recorded factory deviation (`ci-<head>`, `authorized_by: factory:supervisor`,
  idempotent by id, reserved like any deviation) naming the diagnosis' exact paths, which are all its
  work may write, each exactly (never as a directory to write under, even when the node's write set
  covers it; whether a file outside the approved write set exists is read from the published head's
  tree in any letter case): drive, the deviation's fresh original review, the proof and SHIP_READY of the new
  candidate, then a follow-up commit on the published head pushed fast-forward to the SAME PR, whose
  body is updated to the new evidence (never a second PR), and its CI is validated again (pending CI
  of a corrected head is re-read, paced, never handed over). Recurrence follows BRD 12.8-12.12 with
  the engine's review identity convention (`repeats`/`distinct`): the candidates are all earlier
  corrected attempts of the ticket (one defect can surface through another check), shown to the
  diagnosis with their causes and approaches; a correction answers `repeats: "<identity>"` with `same_approach`,
  or `distinct: true`, and a missing or unknown answer is an unreadable reply. Identity is the
  repeated one's, else the attempt's own (`ci-<head>`), so rewording never resets a count and a
  distinct failure starts at 1. The run of one approach counts as the engine's does (a changed
  approach starts a new run); its 3rd occurrence needs a root-cause analysis with a changed
  approach, which rides in the deviation, so its fresh original owes the existing `rca_verdict`
  (carried out, approach changed; false never PASSes; a successor generation's review judges it
  too). Any repeat of an identity whose RCA correction was made Blocks. Termination rests on that
  judgment, as in the engine's review loop; there is no task-wide cap. Refused (that ticket alone is Blocked): a CI definition outside the
  approved write set (any letter case), an existing file outside it (only new files are added), a
  RED spec on a run that cannot re-establish RED, a correction spanning nodes, and no progress (the
  same head red again, an RCA naming no changed approach, or a repeat of the RCA'd failure). Status:
  seeded fake-provider tests only, not live-qualified. The follow-up commit's parent is the
  commit this ticket last pushed (or the head of a base move made after it). Delivery on the default config (no `config.pinnedBase`, no
  `config.auditRecord`): every original review records the second opinion's verdict, and the review
  freeze records the merge base it reviewed (the supervisor binds each review leg to the merge base it
  was launched on: a base that moved before collection gets fresh reviewers). A second opinion that said FAIL does not by itself refuse delivery:
  the review gate's final disposition decides when the accepted original passed, nothing overflowed
  and every one of its findings was refuted with evidence (BRD 12.4, 12.5); the verdict stays
  recorded. The range of record is the PR's base branch with that
  merge base as both its tip and merge base, and only while the local proof of record ran on the
  same merge base: the candidate id is a delta digest, so a branch moved onto another base keeping
  its bytes keeps it, and a proof on a merge base the review never saw (or a record without the
  reviewed merge base) binds no range (`range_unbound`). A green head is SHIPPED (Manual) or merged
  (Automatic) only while the live base tip and merge base both equal that reviewed merge base; an
  advanced base or a branch that absorbed unreviewed commits is refused (`base_moved`,
  `range_moved`). On a
  run with `config.succession` the `correction` generation (execution-harness.md "Base and
  candidate succession", seeded test P4-15) remains an alternative route (`init` supplies it by default where the run is eligible, execution-harness.md
  "Routine base drift"). A cause already on the
  base branch is diagnosed external here; its repair is a separate corrective run
  ([SKILL.md](../SKILL.md) "Standing corrective authority", not yet operational: its plan still
  needs `ExitPlanMode` approval). A security finding or any other owner-reserved class stays
  with the owner.
- A host, network, rate-limit, PR-service, tracker-service or explicitly
  rerunnable CI infrastructure failure pauses only that external operation.
  A failed provider read of the PR's validation (CI status, PR, rules, base or settings) is never a
  terminal hand-off (ASTF-175, `diagnoseGh`): read-only `gh` probes diagnose it; an unreachable or
  rate-limited provider is waited for (`github_unreadable`); missing credentials, repository access or
  SSO, and a read that stays unreadable after the normal read and one changed approach (the same read
  with explicit API headers), are a named `external_prerequisite` wait on a slow back-off that resumes
  by itself once the read works.
- On resume, recompute the same candidate ID, verify the approved-plan digest and
  inspect which idempotent operations already succeeded. Continue only the
  missing operation.

Reporting a transient failure is not completion. Use WAIT_FOR_USER only when the
user must provide credentials, permission or an external decision; otherwise
retry the bounded idempotent operation automatically.

## Complete the tracker item

Green CI on an open PR is not completion. The tracker action follows the
delivery obligations that apply to the ticket, never CI alone. A tracker item
reaches its completed-category state exactly once, and only after every
applicable delivery obligation is met: the PR is merged and, where a deployment is
required, the deployment is verified. A deployment is required when the approved
plan or the ticket's acceptance criteria name one, or when the merge record lists
a deployment obligation that native policy attaches to the merge
(`deploy_obligations`; `unknown` counts as required).

**Deployment (BRD 15.7, 16.2, 16.4-16.6).** The project's own deployment process deploys, and the
Factory adopts or runs it; it imposes no strategy and holds no execution slot for it. After SHIPPED
each supervisor tick, and so the one `run` command, which keeps ticking (no slot held, no scheduler) until the delivery is complete, handles every merged ticket whose deployment is still owed
(`scripts/deploy-ops.mjs`; recorded as `ship_ready[<ticket>].deployment`):

- **Adopt.** A deployment GitHub already holds for an obligation environment, on the merge
  commit or on a later revision GitHub reports as containing it (the project's automatic,
  batched or release-unit deployment; never by recency), is verified and nothing is
  triggered. Each environment is read from its own newest 20 deployments of the `deploy`
  task, on that environment; the newest deployment containing the revision decides.
- **Trigger.** When the approved manifest declares a trigger for the environment (`deployment`:
  `{ environment, workflow }` or `{ environment, command: [argv] }`; Automatic only, part of the
  digest-bound approval, asked once with the delivery choice), the Factory runs exactly that, once:
  the project's own workflow dispatched on the base branch, or the argv run in a detached checkout of
  the base tip (removed afterwards). The declaration is the owner's authorization and the statement
  that an explicit trigger is required; an environment without one is never triggered. The
  trigger is a supervisor launch op after SHIPPED (intent recorded before it is sent, never
  replayed when ambiguous, outside the slot count). One trigger per repository and environment at a
  time covers every merged ticket that owes it (the release unit); a later merge waits for it.
- **Verify.** `verified` only when the deployment record, or the run or command that ran at a
  revision GitHub reports as containing the merge commit, covers every obligation environment.
  A command's exit status alone never verifies, and where the project keeps deployment records for the
  environment (GitHub deployments) THEY verify: a green workflow exit never overrides a failed,
  in-progress, other-revision or not-yet-visible record, and a workflow that names the environment
  is taken to keep one. Only where the project keeps none is the revision the trigger ran at the evidence. `failed` when a deployment or run of the revision failed (a later deployment, or
  a later release of the same unit that succeeded at a revision containing it, recovers it; a run the
  infrastructure ended before it could deploy (cancelled, failed to start), or a command that never
  started, with no deployment record of the revision, is re-sent once in the same pass; a failure,
  timeout or kill of a deployment that may have run is never repeated without new evidence),
  `pending` otherwise (in progress, a release still to come, unreadable), `needs_owner` when
  the owner must act: the trigger was refused (permission, no dispatch trigger, no such
  workflow), an interrupted command or an unconfirmed dispatch whose run never appeared
  (never sent again: it may have run). A merge is never reported as deployed.
- **Recover.** After a restart the same deployment is adopted, never started again: the
  recorded trigger's run is the one run of the workflow that did not exist before its dispatch, a finished command's result is
  kept. Obligations a crash lost (`unknown` on an Automatic merge) are re-read from the
  repository at the merge commit; if they cannot be read they stay `unknown` and open.
- **Distinguished.** `not_required` (the coupling read found no deployment obligation) is its
  own recorded state, different from `pending` and from `unknown`; the tick output reports
  `delivery`: `complete_no_deployment`, `complete_verified` or `deployment_open`.

**Required environments (BRD 16.2, 16.4).** The merge records the coupling candidates (every repository
environment and every environment a workflow names). After the merge the Factory narrows them, only on
positive evidence, recording each dropped one with its reason (`deploy_dropped`; the candidates stay as
`deploy_candidates`): environments the merge tree itself introduces join the candidates; one the manifest
`deployment` declares is required; one named only by manual-dispatch workflows (the project's own
by-hand release strategy) is not; one no workflow names and the project holds no deployment record of at
all is not. Everything else (any other trigger, a form that cannot be read with confidence, a record of
any ref or task, an unreadable read) stays required, and a coupling that cannot be determined narrows
nothing (retried next tick). If nothing is left, the delivery is `not_required`.

**The run follows the delivery.** `supervisor.mjs run` does not end at SHIPPED for an Automatic merge. It
goes on reading, triggering where authorized, and verifying, until the deployment is verified, then returns
`tracker_due` (exit code 3): the Factory process has no tracker client, so the orchestrator (the tracker
integration) reads the item's status, applies the one completion transition, runs `tracker-done`, and runs
`run` again, which finishes with the local cleanup (exit 0, every ticket `shipped`). A `failed` or
`needs_owner` deployment ends the run for that ticket with the reason (exit 2). A deployment GitHub shows
in flight or a trigger in progress is waited for; one that never appears is reported as `stalled` after a
bounded number of reads, with nothing closed (the installed tick, or a later `run`, keeps observing).

Not covered: a deployment the plan or ticket names only in prose (not in the manifest `deployment`) that
the coupling read cannot see is not observed; a project workflow that skips itself green (for example, missing secrets) reports a
successful deployment that deployed nothing, which only the project can tell. Manual Delivery
never merges, deploys or triggers: a manifest that declares a trigger without Automatic is
refused, and an owner merge the supervisor observes owes the Factory no deployment.

**Local cleanup (BRD 15.7, 15.8).** When a ticket is SHIPPED (manual delivery: the pull
request is published and its required CI passed; automatic: merged) and no deployment is
left to verify, the supervisor tick removes its local work tree and branch, once, through
`scripts/workspace-cleanup.mjs`: it archives the run's records (`run-engine archive`, so the
state, engine log and usage ledger outlive the work tree), runs `git worktree remove`
without `--force`, then `git branch -d` (when git refuses because the engine pushed by
refspec and no upstream exists, a compare-and-delete of exactly the verified commit). It
preserves and defers while the tree is dirty or untracked files exist (or edits are hidden by
`assume-unchanged`/`skip-worktree`), HEAD is not the recorded pushed commit, the remote does
not hold the branch, or the ticket has a live operation or a live leftover process group; a
deferred cleanup is retried every tick and an interrupted one resumes. The remote branch and
the open pull request are never touched. Manual delivery never waits for the owner's merge or
for a deployment; automatic delivery waits for the merge and a verified deployment (a required deployment
that is pending, failed, needs the owner, or an unknown one, keeps the local work, reason `deployment_pending`, `deployment_failed` or `deployment_needs_owner`).

Git-ignored files are not lost: before removal each one that is not generated output
(a top-level `node_modules`, `build`, `dist`, `target`, `.venv` and similar cache or build
directory, and `node_modules` anywhere, are dropped) is verified byte for byte and kept at its own path
in the primary work tree when absent and ignored there (never committable), dropped when
identical, and kept under `<git dir>/ai-skills/ship-ticket/preserved/<branch>/` (numbered, never
overwriting) when it differs, is not ignored there or cannot be placed there. A second pass just before
removal catches a file changed meanwhile; any failure keeps the work tree. If the remote head branch is gone, cleanup proceeds when the
recorded merge, or the host's own record (`gh pr view`: MERGED with this exact head), shows the
work is merged. The outcome is `ship_ready[<ticket>].cleanup` in the supervisor journal.

A Markdown document or a direct request has no item to close: its manifest ticket
says `tracker_sync: false` (only `md-` and `req-` ids may), the supervisor records
`tracker: not_applicable` and no `tracker_due` is raised. A GitHub issue is closed
like any tracker item, with `gh issue close <N> --repo <owner/repo>` of the issue's own
repository; its PR and commit messages carry no
closing keyword (`Closes`, `Fixes`, `Resolves`).

Each ticket has exactly one closer. Its own PR links the ticket with a non-closing
reference only (a Jira key or a comment, `AB#<id>` without a closing keyword), so
a merge never closes an item by itself. Under Automatic Merge with no required
deployment, or whose required deployment the supervisor records `verified`, the closer
is the Factory's one completion transition (applied by the orchestrator that reads
`tracker_due` in the supervisor tick output when the plan and the acceptance
criteria name no other deployment, then acknowledged with `supervisor.mjs tracker-done
--wave <manifest> --ticket <KEY>`, which records `tracker: closed` so the closure is
a durable, idempotent acknowledgement: the item's status is read before any transition); in every other case (Owner Merge, an `unknown` coupling)
the closer is the owner, after the merge and any required deployment are verified. A
`pending`, `failed` or `needs_owner` deployment is never closed.

| Merge mode | PR | Required deployment | Tracker action | Report |
|---|---|---|---|---|
| Owner Merge | open, CI green | any | move to the workflow's review or awaiting-merge state when one exists, otherwise add a comment; never the completed state | `PR open, CI green, awaiting owner merge` (`awaiting_owner_merge`) |
| Automatic Merge | merged | none | the one completion transition | `PR merged, tracker closed` |
| Automatic Merge | merged | required, `verified` | the one completion transition | `PR merged, deployment verified, tracker closed` |
| Automatic Merge | merged | required, `pending`, `failed`, `needs_owner` or `unknown` | none; a comment names the open deployment obligation | `PR merged, deployment obligation open, tracker open` |
| either | not merged (CI red, merge prevented or parked) | any | none | the reason |

The Factory's own final outcome (`final_outcomes` of `supervisor.mjs run`, those in `new_outcomes`; SKILL.md
"Relay the Factory's own reports") is given first; the report line below never
upgrades its headline.

The report line states what the tracker shows when it is written: on a resume,
read the item first and report the state found (for example, closed by the owner
after verifying the deployment), never the table's default. No instruction, PR
body or tracker write closes the item earlier. Before any transition, read the item's current status: an item already in its completed-category state is never transitioned again.

Jira uses the workflow's real completion transition. Azure DevOps uses the
work-item type's completed-category state, which may be Done, Closed or a custom
name; never guess it.

Record the postcommit projection in the tracker when supported:

```text
run_id
candidate_id
commit
push outcome
PR URL
CI outcome
tracker action
completion timestamp
ship outcome
```

Then report COMPLETE with the PR URL and the report line, for the three rows
where the PR is open with green CI or merged. The not-merged row is never
COMPLETE: it keeps its own outcome (FAIL, the red-CI correction route, or the
parked reason) under "CI and external failures". Under Owner
Merge the user owns merging the PR; under Automatic Merge see
[SKILL.md](../SKILL.md) "COMPLETE". The user owns any context compaction request.
