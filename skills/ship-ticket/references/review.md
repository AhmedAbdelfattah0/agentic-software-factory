# REVIEW — one independent review, finding-bound repairs, each with its targeted confirmation

Loaded only when REVIEW starts. Counterpart selection and dispatch live in
[cross-model.md](cross-model.md); UI comparison depth lives in
[design-parity.md](design-parity.md).

The purpose of REVIEW is to catch semantic defects that deterministic PROVE
could not. It is not another build phase and it is not an audit of the workflow's
own bookkeeping.

Give each reviewer the same approved plan, ticket acceptance criteria, project
requirements, applicable engineering constraints and later owner decisions. Form
initial judgments independently. Report demonstrated functional, reliability,
security, regression and verification defects even when the exact failure is
implicit. Separate optional advice and proposed scope changes from findings.

In reconciliation, check the evidence against that context. Reject unsupported
demands for extra restrictions, mechanisms or approvals with reasons. Engineers
choose the remedy. A poor proposed fix leaves a real defect open until corrected
and independently confirmed. Preserve mandatory checks and unresolved blockers.

## The bounded shape

```text
preflight     prove the candidate and required reviewers are ready
review        one independent checklist-backed review
second        one independent second opinion when classification requires it
challenge     one bounded exchange on findings only one reviewer reported, before repair
clean         both reviews clean (or every finding settled): record PASS and continue to SHIP
findings      reconcile once, then apply one consolidated repair batch
confirmation  check only repaired findings and their affected closure
PASS          continue to SHIP
FAIL          the next repair batch while no finding failed three times; else the RCA (Two-cycle limit)
```

A clean standard ticket has one primary workflow: one dispatch for a small or
coupled diff, or one bounded concurrent coverage fan-out for a material full-stack
diff. When the classification requires two reviews, run the second opinion
concurrently when resources allow. Only a
candidate repair or material cross-review disagreement creates confirmation.
There is no generic signing review after a clean result and no full review after
a repair.

## Preflight before REVIEW starts

Finish these checks before announcing REVIEW or appending its start event:

- the approved plan and Design Contract still match the intended change;
  run `node scripts/check-pr-scope.mjs check --repo <repo> --ticket <ticket> --run-id <id> --base <base> --plan <plan> [--dag <dag>]`
  on the candidate before announcing REVIEW and give the scope
  record to the primary reviewer. It reads only the plan's one fenced
  `scope-contract` block (see [plan.md](plan.md)), never the Files touched
  table, and classifies every candidate path as planned, supporting or material.
  The scope is the block of the approved plan, which the START digest binds as part of the whole narrative; nothing is restated or quoted a second time.
  The record does not by itself prove what the owner saw and does not authorize
  execution: native ExitPlanMode approval remains mandatory, and it counts only
  when given on a qualified approval surface (see [plan.md](plan.md); browser,
  GitHub and editor previews never count). If the approval was not a native
  ExitPlanMode approval on a qualified surface, report `scope approval NOT verified: the approval was not a native ExitPlanMode approval on a qualified approval surface; do not build` and stop.
  Raw HTML in the plan is no longer refused by the check; a viewer that lets it
  hide or run content does not qualify, by that policy. The reviewer reads the block and checks every supporting path, which lies outside the Design Contract (on an
  engine policy-2 run reassess reports it as out-of-plan). Exit 1 (a material
  path) is a path outside the approved contract. When it is necessary technical work inside the
  approved objective (BRD 7.2), record it as a technical deviation (`run-engine.mjs deviate`, see
  [execution-harness.md](execution-harness.md)) and rerun the check: it is then listed as class
  `deviation`, never as material. Only a change of the approved business objective is
  **WAIT_FOR_USER** and re-approval through `ExitPlanMode`. An engine-mode contract always needs `--dag` (`dag_required`),
  also after a failed engine init; a manual-mode contract (retired for new plans, still
  verified on an older run) refuses `--dag` and any engine evidence of the run. Never edit the bound contract or switch execution mode to pass the check.
  Exit 2 or 3 is never a pass. Correct wrong flags, paths or git state and
  rerun. For an invalid binding (a missing, ambiguous, noncanonical or invalid
  contract block), follow Resume in the spine. Editing the approved text causes
  `approval_mismatch`.
  Exit 0 proves only the path set, not the behaviour inside a planned file;
- the Integration Contract digest, generated outputs, provider conformance and
  consumer conformance pass when a producer/consumer seam changed;
- every task-specific proof command has passed (the project's own CI is verified at SHIP);
- for security-sensitive work or a bug fix, a `RED` event precedes the first
  non-test write, with behavioral assertion failures (not missing-module or
  compile errors); otherwise the PROVE event declares `red: RETROACTIVE` and the
  report says so;
  When an engine state file exists, the RED event is `gate.mjs` `gateRed`
  evidence (runner-produced by the DAG-bound `config.testCommands` runner, bound to
  the spec digests and the baseline), not hand-written. The RED record is the `gate red` evidence; no hand-written RUN-STATE RED line exists. A refused `gate red` (unsupported runner output) is resolved through the project's native runner and format and re-run; if no safe native verification exists, only that node and its dependents stay blocked with the named blocker. `drive` keeps every dependent of that node blocked until `gate red` is accepted, and the engine's blocked state is never presented as a pass;
- test-quality, docs-accuracy, applicable static security rows and runtime attack
  work are complete or carry a named degradation;
- UI metadata and the parity artifact are complete when UI is in scope;
- formatters, generators, comments and ticket-produced docs are already current;
- one independent primary-reviewer route is available, covering all partitions;
- the review profile, duration estimates and the required routes are recorded and preflighted.

Use the Model Router for the primary and any required second opinion. If a route
fails, dispatch the next eligible independent model in a fresh read-only session
on the same candidate. Keep the ticket pending if a required route is unavailable.
CodeRabbit is optional
extra coverage, never required ([cross-model.md](cross-model.md)); when it runs,
cover the whole candidate including untracked files and record the scope it
reviewed. Missing concurrency only serializes the two reviews; it never removes
one.

Execution duration is passive telemetry (owner decision D10): no review leg is
stopped, failed or replaced because it ran longer than estimated, so no deadline
or cancellation capability is preflighted and no advisory-deadline exception
exists. Use a native route or an existing read-only delegate relay with the
complete coverage packet below; do not build a second delegation framework. A
slow reviewer and a hung one cannot be told apart: the round keeps waiting
(accepted limitation).

## Bind reviewers to one candidate

Compute the candidate identity with the bundled helper:

```bash
node "/absolute/path/to/ship-ticket/scripts/candidate-id.mjs" \
  --repo "/absolute/path/to/repo" \
  --base "target-base-ref" \
  --exclude ".specs/plans/TICKET-ID.md" \
  --exclude "session-log.md"
```

Replace the executable prefix and placeholder values with the detected paths,
base and ticket ID; do not run the angle-bracket notation as shell syntax.

The helper hashes the final state of every changed and untracked candidate path,
normalizes renames to delete/add entries, represents deletions explicitly and
refuses dirty submodules. The approved plan is context, not candidate content;
its digest is verified separately. The append-only execution record and session
log are excluded so recording a verdict cannot invalidate the verdict.

Allocate one prefixed opaque `review_execution` ID before dispatch and bind all
phase, reviewer, repair and confirmation events to it. Record the candidate,
recorded duration estimates, host/counterpart and skill
revision/content hash as described in [observability.md](observability.md).
Recovery and schema correction remain in this execution and its original budget.
A `RETRY` gets a new ID with its predecessor under the same workflow
run; a new ID is not permission to retry or reset limits.

A round the supervisor runs is measured automatically; log nothing for it. Time a round
you run yourself with `run-log.mjs` as [observability.md](observability.md) lists: a
`start`/`end` pair per primary reviewer, second opinion, repair, confirmation and
`review_reconcile`, each at the real start and end, never backfilled. A missing estimate or
revision is recorded `unknown` and never blocks the round or its repair. `summary` flags
`missing_review_intervals`; `eval.mjs` reports the round timeline and concurrency.

Give every initial reviewer the same `candidate_id`, changed-path list, retrieval
recipe, ticket, acceptance criteria, approved plan, Integration Contract, Design
Contract, deterministic results and applicable parity/VAPT evidence. Candidate
files do not change while they run. If the ID changes, discard their results and
classify why:

- an expected external formatter or generator was missed → return to PROVE;
- another actor changed the worktree → `WAIT_FOR_USER`;
- the orchestrator mutated the candidate during review → `FAIL` with the paths.

When a relay replaces a native primary, preserve the whole checklist: supply the
actual diff including staged/untracked/deleted paths, repository instructions,
applicable rule catalogues, pinned UI inputs and frozen proof/security evidence.
A carrier that cannot retrieve these inputs is not a valid primary route. A
short free-form counterpart prompt is not a substitute for primary coverage.

## Select the profile

`STANDARD` applies unless one of these evidence-based triggers is present:

- auth, authorization, tenancy, billing, payments or secrets;
- a migration, schema, public API, event or shared data contract;
- a shared component or library surface with multiple consumers;
- unusually broad cross-subsystem impact;
- repository instructions or the user explicitly require ELEVATED review;
- preflight records a material uncertainty that the review can resolve.

Those triggers select `ELEVATED`. They change reviewer redundancy, not rule,
screen or attack applicability. Every applicable check still runs in either
profile.

| Profile | Initial semantic review |
|---|---|
| `STANDARD` | the independent primary workflow plus a second opinion when required by classification |
| `ELEVATED` | the same, with partitioned primary coverage when the diff is material and the security outcome required |

Run required reviews concurrently when possible, otherwise one after the other.
Record the actual route and model identities. A different model from the same
provider is a same-provider review.

## The primary review workflow

The primary workflow is independent of every builder and receives no BUILD
narrative conclusions. A small or tightly coupled candidate uses one reviewer.
A material full-stack candidate may partition coverage concurrently when the
approved Integration Contract and Design Contract give exact ownership:

| Partition | Owns |
|---|---|
| frontend | frontend paths, frontend rules, tests and parity |
| backend | backend paths, backend rules, tests and security evidence |
| seam coordinator | Integration Contract, shared paths, cross-stack acceptance criteria, exclusions and final output |

This is one primary review workflow, not three opinions: candidate paths and rule
rows are assigned exactly once, while the seam coordinator checks only the shared
interactions. All partitions receive the same candidate ID and run concurrently.
Resume the seam coordinator with the two bounded partition results; it detects
coverage gaps and emits the one primary output without rereading their owned
paths. If the candidate cannot be partitioned without overlap, or the carrier
cannot run the partitions concurrently, use one reviewer; never serialize three
partition dispatches.

Whether partitioned or not, the primary workflow combines the former free-form
and rule-catalogue work:

- verify every acceptance criterion and approved scope boundary;
- inspect behavior, edge cases, errors and regression risk;
- walk every applicable stack-reference rule plus the separate `AI-FM` and
  `UNIVERSAL` rows;
- include `TEST` and `DOC` rows when their surfaces changed. On a run that
  records `quality_rows` (every new run, ASTF-167) the engine refuses an
  original whose `rule_rows` lack exactly one row each with `subject_id`
  `UNIVERSAL`, `AI-FM`, `TEST` and `DOC`; `UNIVERSAL` and `AI-FM` are never
  `NOT_APPLICABLE`, and `TEST` or `DOC` is not `NOT_APPLICABLE` when a changed
  path is a test file (the test-kind globs, a test directory segment) or a
  documentation file (`.md`/`.mdx`/`.rst`/`.adoc`, a `docs/` segment). That
  path floor only adds obligations; a docstring change still owes its `DOC` row;
- treat size and complexity figures as signals to investigate: a quality `FAIL`
  names the demonstrated harm and its evidence (BRD 13.3, 13.11);
- for UI, perform the complete parity comparison against the pinned reference;
- for trust boundaries, review the static control trace and frozen runtime attack
  evidence without rerunning attacks;
- return an explicit `security_outcome` for a security-sensitive ticket;
- under security policy 2, return one primary `rule_row` per effective pair,
  `subject_id` `<boundary>:<control>`, with the pair's spec evidence, and one per
  dropped pair of a block format 3: `NOT_APPLICABLE` citing its evidence path when
  the cited fact holds (and the surface's exact file is where the boundary's code lives, not a decoy), `FAIL` to dispute it. A counterpart that disputes a drop
  gives its finding `subject_id: '<boundary>:<control>'`, which, on an original
  review, records the same run-wide dispute (see
  [security-risk.md](security-risk.md) section 9). No file is exempted by its
  name: a test file that registers a route or sits on an auth path is a §3a
  surface with its own pairs, like any other file.

Coverage is still applicability-driven. Combining the checks removes duplicate
repository reads; it does not permit a family-level PASS without per-rule
evidence.

Default estimate: 12 minutes for the whole primary workflow, including partition
synthesis. It is recorded, never enforced: a primary that runs longer is not
stopped or restarted. A primary that ends WITHOUT a usable result (a failure, not
a slow run) and has a resumable session gets one request for the
already-completed, severity-ordered result; do not restart the semantic read, and
never let a recovery call run beside a still-running semantic read of the same
reviewer. Without a usable independent result, record `WAIT_FOR_USER` and the
missing capability. Schema-only correction is part of the same recovery, never a
fresh allowance.

The result is bounded to twelve actionable findings, blockers and majors first,
with at most three minors. More than twelve blockers/majors returns
`overflow: true` and `outcome: FAIL`; it does not spend time narrating an
unbounded catalogue.

## Risk-proportional review

The Engine carries one recorded classification for every run (BRD 4.1, `status` shows it as `review_obligations`): severity STANDARD or ELEVATED, complexity low, medium or high. It decides what review is owed (BRD 4.4, 12.2):

- **Explicit low complexity with STANDARD severity:** one independent review, no second opinion and no routine planning debate. The mandatory security, quality and proof checks are unchanged.
- **Everything else, including a missing or unreadable record, medium or omitted complexity, high complexity and ELEVATED severity:** a planning debate and two independent reviews on different models. The gate refuses `missing_second_opinion` or `second_review_missing` without the second review and `planning_debate_missing` without the debate record.

Light also requires that the run holds no risk label (config, recorded or node), no high-complexity node and no bound security selection (policy 2 itself is mandatory for new runs and does not make a task sensitive; its reassessment, review rows and proof still apply to a light task): a plan that records "low" never lightens work the Engine already treats as sensitive. A recorded line whose `final` is below its claim, assessment or floor, or a plan whose `review_profile:` is ELEVATED, is read as ELEVATED. Only declared risk classes raise severity automatically, and complexity is the plan's recorded claim: directory breadth is shown as `complexity_signals` in `status` for the reviewer and never raises anything. The planning-debate evidence is verified by the one existing check, `brief.mjs` `debateStartCheck`: `start-check` and wave verification run it, and the Engine's `init` runs the same function for every entry point (supervised or direct), so a run whose plan owes a debate cannot start without valid retained evidence (`debate_policy_missing`, `debate_attestation_*`, `debate_evidence_*`); a `debate_policy: 2` marker, a placeholder hash or a forged record is refused. The Engine records verified debate evidence as `debate_attested`. A light exemption supplies no such evidence.

A raise after START is irreversible in the run. If debate is newly owed, `planning_debate_missing` blocks shipping until the Engine verifies the post-START challenge described below. The raised task owes two independent reviews on different models. If a one-reviewer PASS was already accepted, the supervisor records a `raise-review` deviation for a fresh two-reviewer review of the combined candidate. Neither step changes the approved objective or requires owner approval.

A plan with no valid recorded classification is refused at init when it owes a debate it cannot show (post-cutoff) and otherwise keeps the full treatment. The supervised runner follows the same classification: it recomputes it before launching reviewers, launches only the primary reviewer for a light task (no second opinion leg; a clean PASS needs no reconciliation model, findings use the existing disposition, repair and targeted-confirmation path) and both reviewers, with the duplicate-model check before any launch, for every other task.

Before launching a reviewer, read `review_obligations` from `status` (it recomputes from the current changed paths, so a raise is visible before the first review is submitted): it names the reviewer count and the builder identities (ASTF-128 canonical `<provider>:<model>`). Choose a reviewer model that is not among them and, when two reviews are owed, not the other reviewer's; the gate refuses `reviewer_is_builder` and `reviewers_not_distinct` otherwise, so a duplicate-model launch is wasted work.

Reclassification is automatic and raise-only: the review and ship-ready gates recompute from the changed paths and raise the recorded classification (`CLASSIFICATION_RAISED`), which raises these obligations at once, with no approval. Directory breadth is a reported signal only. A run whose recompute fails is decided strictly for that call and is never stored.

## The mandatory second opinion

When the classification owes two reviews (every task that is not explicit low + STANDARD):

When required, start the second reviewer in a fresh session, concurrently with the primary
workflow when resources allow. It is a free-form second opinion, not another rule
pass or approver. Fall back only on actual failure, refusal, unavailability or lack of quota. Duration is telemetry only; a slow leg keeps its ticket waiting.
It is mandatory: when the primary finishes first, wait for it. Follow [cross-model.md](cross-model.md) for carrier,
cancellation (a launch precondition, never a time limit) and fallback. Both reviews are blind: neither
sees the other's findings until the challenge exchange below.

## Challenge exchange — before repair, never after

A finding only one reviewer reported is not a dispute; the other reviewer may
simply not have looked there. It is a finding that has not yet been challenged
independently. The exchange tests those findings against the other reviewer
**before any code changes**, so a false positive is dropped before it costs a
repair and a real one arrives with a second reading behind it. It reuses the
PLAN debate's protocol shape and carrier ([cross-model.md](cross-model.md)); it
adds no checker, schema or gate.

**Scope.** The exchange belongs to the ticket's original REVIEW execution only. It
never runs inside an engine `gate unit-review` execution, a confirmation or a
repair; those keep their existing single-pass flow, so there is one review
architecture. A partitioned primary answers through its seam coordinator.

**Blind first.** Both reviews finish without seeing each other. Then the host
deduplicates by defect, not wording (same path, same root cause):

- reported by **both** reviewers: settled as a finding, no exchange;
- reported by **one** reviewer: **unilateral**, one challenge. There is no cap on
  how many go to the exchange; a real finding is never left out because of count.
- no unilateral findings (or a route that cannot answer, such as CodeRabbit):
  no exchange, no extra call, and the record says so.

**Leg 1 — challenge, in parallel.** Each reviewer receives only the other's
unilateral findings (id, **reported severity**, path, quoted evidence, consequence, fix shape), the same
frozen candidate ID and read-only access, and returns one verdict per finding:

| Verdict | Meaning | Evidence required |
|---|---|---|
| `confirmed` | real as stated | the cited line or a check it ran |
| `downgraded` | real, severity overstated | the proposed severity, `file:line` and the reason |
| `refuted` | not a defect | `file:line` or quoted code showing why; a refutation without it counts as no objection |
| `cannot_determine` | not enough to judge | what is missing |

It does not re-review the whole candidate. Anything new it noticed while checking
is recorded as a finding of the reviewer that raised it, marked exchange-sourced,
counted under that reviewer's existing finding limit and overflow rule, and not
itself challenged.

**Leg 2 — one rebuttal, only for `refuted` or `downgraded`.** The author of that
finding gets the verdict and its evidence once and answers `conceded` or
`maintained` (with new evidence). Nothing follows leg 2: nobody replies to a
reply. The exchange is two legs at most by construction, so it needs no round
counter, and it runs once per review execution. A confirmation never opens an
exchange.

**Same sessions.** Continue each reviewer's own session so its context is kept:
`--session` resume for a relay reviewer, `SendMessage` to the primary subagent.
Use a fresh reviewer on the same candidate ID only when continuation is
unavailable, and record `exchange_session: fresh`. The brief says nothing about
the host's leanings.

**The host rules; the exchange does not.** A verdict is evidence, never a
disposition. For each unilateral finding the host opens the cited code, decides
whether the defect is real, and then applies the table below with its existing
scope, applicability, waiver and routing rules (a unit's cross-unit finding still
goes to the final review, never to `fix`). A real, in-scope finding is `fix`. A
finding that is `refuted` and `conceded`, or refuted with evidence the host
verifies in the code, may be `reject — factually wrong`; a `maintained` finding is
`fix` unless the host verifies the refutation in the cited code, and records both
positions. Anything the host could not verify stays `fix`. A security, parity or
`[NN]` finding is never dropped on a verdict alone, and `security_na_disputed` is
unaffected.

**Re-judgment before the record.** After the rulings and before the gate input is
written, the primary reviewer, in its continued session, re-judges its outcome
once: it is shown every rejection of its own findings and every rejected
security, parity or `[NN]` finding with the evidence, reads only the cited lines,
and returns `PASS` or `FAIL`. This is the existing "the reviewer re-judges the
outcome" step, not a new review. A rejected finding the primary still maintains
becomes `fix`. The engine allows a confirmation only after a repair, so with no
repair pending this re-judgment is the independent re-look; with a repair pending
the finding also enters the targeted confirmation, as below. A primary `FAIL`
whose every finding was rejected is never recorded as it stands: re-judge first.

**Record it with what exists.** Put the verdict and the evidence in the
disposition row's evidence text, and one line in `reconciliation.summary`:
`exchange: <n> unilateral · confirmed <a> · downgraded <b> · refuted <c> ·
conceded <d> · maintained <e> · session <same|fresh>`. Exchange calls are
reviewer calls: import them with `usage.mjs import-session` / `import-codex`
like any other review execution, so their cost lands in the existing review
record, and their wall time is timed inside `review_reconcile`. No new field,
event or metric exists for this.

## Output contract

The primary workflow returns the complete schema below. The second-opinion counterpart
(given the §3a security plan in its prompt) returns identity, candidate ID, findings, overflow and an outcome (and may add
`reasoned_exclusions` entries with `pre_existing: true`, see "Pre-existing problems"); its free-form
opinion does not claim the primary workflow's checklist coverage.

```text
reviewer_identity
candidate_id
reviewed_paths[]
reasoned_exclusions[]: path · reason (· pre_existing: true, see "Pre-existing problems")
coverage_partitions[]: identity · owned paths/rules · outcome
acceptance_criteria[]: criterion · outcome · evidence
rule_rows[]: subject_id · outcome · evidence
parity_outcome: PASS | FAIL | NOT_TRIGGERED
attack_review_outcome: PASS | FAIL | NOT_TRIGGERED
security_outcome: PASS | FAIL | NOT_TRIGGERED
findings[]: id · severity · path · quoted evidence · consequence · fix shape
overflow: true | false
outcome: PASS | FAIL
```

**Pre-existing problems (ASTF-180, BRD 13.12, 14.5, 14.6).** The scope of an original review is
the change, the call paths it reaches and the existing controls of every trust boundary it touches,
not only the added lines; never the whole project. A pre-existing problem there that affects the
approved objective, makes delivery unsafe or prevents a mandatory check is a finding under the
usual rules: fixed in this run (the repair, or a recorded technical deviation when the fix lies
outside the planned paths), and a blocker or major is never shipped around. A pre-existing problem
unrelated to the objective that safe delivery does not need fixed is not a finding against the
candidate: either reviewer (the primary or the second opinion) reports it in `reasoned_exclusions`
as `{ path, reason, pre_existing: true }`. The review record keeps both reviewers' entries,
de-duplicated and bounded (`reported_separately`), and the PR body lists it under "Pre-existing
problems reported separately", defused like the rest of the body; each needs its own follow-up
item. The body may be public: a security vulnerability's reason names only its class, never how
to exploit it (vapt rule 5). When such a problem was instead raised as a finding, the reconciler's
`reject — out of scope` needs the follow-up tracker item like any other out-of-scope row. No gate
reads these entries.

**Deviation rows (mandatory when the run recorded a technical deviation).** The original
review input carries `deviation_rows[]: id · outcome (PASS | FAIL) · evidence`, exactly one row
per deviation in engine `status.deviations` (ASTF-133). The row judges the deviation's PURPOSE
against the approved objective: PASS when the change is necessary technical work for that objective
(BRD 7.2, 13.12); FAIL when it introduces unrelated business behaviour, widens external
permissions or makes an unrelated destructive change (BRD 7.3). The engine refuses an original
review without the rows (`deviation_review_missing`); a FAIL row is
`deviation_outside_objective`, the owner's business-scope call (WAIT_FOR_USER). The rest of the
review covers the deviation's paths like any other path of the combined candidate, and a path a
lexical signal flagged (route, auth, migration, dependency, CI, deletion) gets its security rows
and, where the reassess added controls, their pairs. A deviation recorded after the original
review (`deviation_unreviewed` at ship-ready and confirmation) needs a fresh original review of the
combined candidate (BRD 12.7). The deviation itself authorizes that ONE original, with no `RETRY`
written (as a succession generation does), once its work is done and nothing is owed; the supervisor
dispatches it with its deviation rows. A further original needs a `RETRY`.
**Security rows (ASTF-134; mandatory on every original review and every confirmation of a classed policy-2
run, with or without a detector signal or a declaration).** The original review input carries `security_rows[]: subject · outcome (PASS |
FAIL) · evidence · paths?`, exactly one row per subject the engine names: `surface:<boundary_id>` per declared surface,
`classification:<signal_id>` per declared classification the reassessment used, `check:sca`, `check:secrets`, `check:sast`
([security-risk.md](security-risk.md) 7b), and `omissions`. The reviewer judges
the implementation itself (the diff), never only the builder's declaration: a declared classification that does not
hold, or a boundary nobody declared (`omissions` FAIL, its `paths` listed), is a FAIL row. The engine refuses an
original without the rows (`security_rows_missing`) and a FAIL row without a primary FAIL and a finding to fix
(`security_rows_unbacked`). A confirmation carries the same subjects, judged on its own candidate, and one that FAILs a declared surface must itself FAIL: the reviewer reads
the code, never only the declarations, including a second, distinct boundary in a file that already has a declared
surface. A confirmation's FAIL rows are recorded and routed and leave the confirmation the reviewer's. Every still-open
omission is a subject of its own (`omission:<id>`) on every later review: it closes only by that independent PASS,
and only once a surface declared after it at each of its paths is used by the current reassessment and has an
effective control pair; its FAIL reopens it. While it is open, ship-ready refuses (`security_omission_open`) and, when
no declared surface covers it, the supervisor records corrective work that declares the boundary. A FAILed
classification rejects its signal: no declared classification of it, however worded, closes it again. Ship-ready
relies only on what the latest review judged on the current candidate (`security_unjudged` otherwise). The
supervisor's primary-reviewer prompt names the subjects.

A supervised review the gate refuses for its artifact (`security_rows_missing`, `security_rows_unbacked`,
`security_row_escape`, `security_outcome_escape`, `incomplete_contract`, and the adversarial refusals below) is collected again by fresh reviewers, told the code
and the gate's reasons. Every finding, FAIL row and FAIL verdict of the refused review(s) is carried into the new submission
by the supervisor, so a later reviewer can only add to it; a carried finding is disposed of by reconciliation, with evidence.
Repeated refusals are paced, never counted into a Block. Only a refused input that cannot be carried Blocks (`review_refused`).

The row is the purpose check of a deviation: the recorded actor class (`factory` or `owner`) is a
label the caller supplies at the same local trust boundary as a RETRY's `authorized_by` (anyone who can
run the engine as this user can write either), so the mandatory row in this independent review, not the
label, decides whether the purpose serves the approved objective (BRD 7.2, 13.12). The row is the
primary reviewer's own: the supervisor takes it from the primary's artifact, never from the reconciler,
and the engine keeps it with the review execution; a FAIL row records that original as FAILed, with no
repair (decided inside the review gate). That judgment stands until an original opened by the owner's
`RETRY` passes on changed work: neither a factory `RETRY` nor a later deviation opens one (BRD 7.3).
Accepted boundary: a review the gate refuses for a later prerequisite (a stale `units_consumed`, missing
security rows, a citation) records nothing, the FAIL row included; nothing is lost: the same execution's
artifacts are what is resubmitted, and an artifact refusal carries it into the fresh submission (above). It never becomes a PASS.

Allow one schema-only correction using the completed analysis. A correction does
not reopen the repository or restart review. A still-unusable result follows the route
failure procedure above. A second opinion with `outcome: FAIL` and an empty
`findings[]` is unusable because there is nothing to reconcile.

`PASS` requires complete path coverage, all applicable rows present, every
acceptance criterion passing, no actionable findings, every triggered sub-outcome
passing and `overflow: false`. Under security policy 2, for an original review,
`NOT_TRIGGERED` for `security_outcome` is rejected while any pair is effective
or a current primary row of a dropped pair is `FAIL` (other recorded disputes block
confirmation and ship-ready instead), `NOT_APPLICABLE` is always rejected for an effective pair
(no waiver exists, BRD 7.4), and `PASS` is rejected for a dropped pair. A disputed dropped pair
is never cleared by repair and confirmation (`security_na_disputed`).

**Adversarial rows (ASTF-166; BRD 9.4, 10, 13.7).** Every original review of a run initialised since ASTF-166 is also the
post-BUILD adversarial examination: the independent primary reviewer tries to break the built behaviour of the frozen
candidate and adds `adversarial_rows[]: subject · outcome (PASS | FAIL | NOT_APPLICABLE) · evidence · probe?`, one row per
subject. Subjects follow the classification: an explicit low + STANDARD task owes `behaviour` and `test-effectiveness`; every
other task owes `inputs-boundaries`, `repeat-concurrency`, `partial-failure`, `authority-integrity` and
`test-effectiveness`. `test-effectiveness` (weak assertions, excessive mocking, missing scenarios) is never
`NOT_APPLICABLE`, and neither is every scenario. A FAIL row needs the primary's FAIL and a finding to fix. A FAIL scenario
row carries `probe: { file, name, source }`, a new test file asserting the required behaviour: the engine runs it on the
candidate with the first formatted `testCommands` runner and it must fail by assertion; a probe that does not is refused
(`adversarial_probe_unsupported`, BRD 10.4) and records nothing. The first failure stays in the review record. The repair
commits the probe and fixes the cause; the confirmation (the engine turns a reviewer PASS into FAIL) and `gate ship-ready`
require both the committed file and the recorded source to pass. The recorded source runs under a new name
beside the committed file, so a probe must not depend on its own file name. The obligation survives RETRY, succession and
deviations: a later original drops a probe only by naming its file in a row's `withdraws`, with evidence. A probe runs
with an allow-listed environment and a temporary HOME (there is no filesystem or network sandbox), and one that changes
the work tree does not count. A refused row that the engine could not accept is not carried into the fresh review; its
finding is. Refusals: `adversarial_rows_missing`,
`adversarial_rows_unbacked` (also a FAIL row with no probe that names no fix finding in `finding`), and at ship-ready `adversarial_unexamined`, `adversarial_unfixed`. The supervisor collects a
refused review again. A probe uses test doubles and disposable data only, never a production system (BRD 10.6). Limits: a
PASS row is the reviewer's judgment; without a formatted runner a FAIL row rests on its finding alone. Probes are separate
from the planned RED evidence, which is unchanged.

## Reconcile once

**Agreement is assembled by the engine's own code, never by a model (BRD 12.4, 20.4).** `gate.mjs assembleDispositions`
reads the two immutable reviewer artifacts and nothing else:

- no findings at all: the reconciliation is empty and **no reconciliation model is launched**;
- both reviewers FAIL and each raised the **same finding**, content for content (everything but its id), with a path and a
  stated fix: it is **agreed** and takes the disposition `fix`, the reviewers' own fix as its `approach` (BRD 12.6: confirmed
  actionable findings are repaired without a question). Sharing a file is not agreement: identity is never a heuristic over paths;
- anything else is **disputed**: a finding the other reviewer did not raise identically, one the other reviewer passed, one with no path or fix, or
  any finding once the run has an earlier fix finding (it may owe the `repeats`/`distinct` judgment below). Only the disputed findings go to ONE targeted, evidence-based exchange
  (the reconcile leg: it decides exactly those, from code, requirements, behaviour, tests or reproduction, and never repeats
  either review). A single reviewer's findings are all its own, so they take that same disposition step with nothing to debate.

Reviewer artifacts are compared as content, never as serialized text: object-key order is not content (`canonicalJson`).
The reconciler may add dispositions and may never change a reviewer's artifact (`review_input_invalid`). Gate-level fields only the primary can know (`graded_artifacts` when parity is triggered, `repair_ownership`) ride on the primary's own artifact.

Give every finding one disposition:

| Disposition | When | Evidence required |
|---|---|---|
| `fix` | a real in-scope defect | affected contract path and planned repair (the row's `approach`, short, is recorded for the RCA) |
| `reject — factually wrong` | its premise is false | cited code or ticket fact |
| `reject — out of scope` | real but excluded from this ticket | approved exclusion; a residual within the plan's recorded ship threshold plus the follow-up tracker item opened for it; a pre-existing problem unrelated to the objective that safe delivery does not need fixed (BRD 13.12, 14.6) plus the follow-up tracker item opened for it; or the user's same-run answer: queued as its own ticket in this run, or explicitly deferred (a gap the user folds in becomes `fix`) |
| `not applicable` | a rule does not fire | named rule ID and applicability evidence |

For a violated `[NN]` invariant, repair the violation and verify it. If no safe
correction is possible, block only that ticket. No one can waive the invariant.

The gate accepts only these actions (a `human waiver` is never taken from a reconciliation
record), requires non-blank `evidence` on every row except `fix` (which needs the finding's
path), and refuses `reject — out of scope` on a blocker or major (`invalid_disposition`); SHIP_READY
also refuses such a finding in the accepted chain (`unresolved_blocker`).

A disposition row carries `finding_id` and `source` (`primary` or the second opinion's
route); `id`s are unique per reviewer.
The gate stores only the primary `outcome`, refusing a primary `PASS` with a finding
disposed `fix` (`outcome_inconsistent`). The reviewer re-judges the outcome; never edit it by hand. Repair and
confirmation follow. Run `usage.mjs import-session` (and `import-codex`)
after every review execution (reviews are unmetered), naming `--subagent-role reviewer` when the
subagents reviewed (an unnamed import is `unattributed`). Phase-0 plans set `config.auditRecord: true` and
record per review: wall, tokens by role, findings by severity, repairs and confirmations (review
`api_ms` has no source: `unknown`).

A rejected finding that could affect correctness, security or
parity must be included in the targeted confirmation even when no bytes change
(with no repair pending, the primary's outcome re-judgment above is that re-look).
**A planning challenge owed after START (BRD 5.7, 7.1).** When the changed paths raise a run whose plan had no debate, nothing is re-approved and
START and the plan stay as approved. Before the review legs, an independent configured model (never a builder) challenges the approved plan; the engine
verifies the `counterpart-response-v1` answer and records it (`run-engine.mjs challenge --repo --ticket --run-id --input`, with `objective`,
`authorized_by`, `challenger`, `response`; request id `post-start-<round>`, version `v<round>`). `CHANGES_REQUESTED` leads to recorded corrective deviations for the affected nodes, then another challenge.
The same challenger defends or concedes its findings. The supervisor can use another eligible model after failure or two unsuccessful corrections.
Continue while the challenge makes progress. After two consecutive rounds with only previously seen standing findings, diagnose the failed corrections, change approach and use an untried eligible challenger. If none remains, park that ticket
(`planning_challenge_unresolved`). A missing independent route parks it as `planning_challenge_route_missing`. Preserve the evidence,
resolve the blocker and resume without weakening assurance. Only a genuine change to the business objective needs renewed approval.

A wave that names no `second_opinion` route uses the other independent models the owner already configured (the strong-tier alternates and the
plan challenger); it is Blocked only when none is eligible.

**A rejection is re-assessed after the repair (BRD 11.5, 12.7).** A rejection can rest on code the repair never wrote, so every
finding the repaired review rejected is re-assessed by the confirming primary, which is shown what each rejection rested on (the
`reason` the record keeps). It adds `revalidated_rejections: [{ finding_id, source, holds: true|false, evidence }]` to its confirmation
artifact, exactly one row per rejection; the gate refuses a confirmation without them (`incomplete_contract`). `holds: true` keeps
the rejection with fresh evidence; `holds: false` means the finding now stands, and the confirmation FAILS (recorded
`reopened_rejections`, counted against that finding's own identity), which the existing failure counting, RCA and retry path handle. The evidence's quality remains the independent reviewer's judgment; nothing scores it.
**An in-scope minor is `fix`, not a follow-up.** A minor inside a Design Contract
path that can be repaired without changing behavior (a false or stale comment, a
formatting or escaping slip, a wrong count) goes into the one repair batch.
"Follow-up" is reserved for residuals within the plan's recorded ship threshold
(a confirmation finding, or one outside the Design Contract): they ship with a
recorded follow-up tracker item, without a question. A gap outside the Design Contract
that the approved objective needs is `fix` through a recorded deviation (`run-engine.mjs deviate`),
without re-approval. Only a gap that changes the approved business objective is the user's
question: fold it in, queue it as its own ticket in this run, or defer it. A gap the user folds in is re-dispositioned
`fix` after the scope re-approval through `ExitPlanMode` and joins the one repair batch if it is still
unspent. It never opens another batch. Once the batch is spent, or if the
confirmation finds the gap, the execution stays FAIL and the gap needs an
authorized retry or a queued ticket. Outside the recorded ship threshold, a deferred tracker item exists only when the user chooses to defer. No follow-up is ever a line in the final report left for the user to
pick up: each is a tracker item the report links.

## One repair batch

If there are accepted in-scope findings, apply one batch containing all of them.
The batch may change only Design Contract paths.

**Fix the defect class, not the cited lines.** A finding names one instance; the
batch fixes every instance. Before declaring the batch complete, turn each
accepted finding into a search (a regex, a grep for the false phrase, the same
escape or pattern) and run it over **every candidate path in full**, not only
the range the reviewer cited. Record the search and its zero-hit result in the
`REPAIR` event. A confirmation that finds another instance of an accepted
finding's class means this step was skipped, and there is no second batch to
catch it.

**When the defect sits behind a function, search by caller, not by pattern.** For
a cost/complexity finding (per-item re-enumeration, an unbounded scan, quadratic
work), or for any finding whose bad behaviour lives inside a helper, list
**every call site of that helper**, including those that reach it through
wrappers (`grep -n "helperName("` and then `grep` each wrapper's own callers),
and fix or clear each one by name in the `REPAIR` event. A pattern grep that only
matches the cited caller is not a class search. The regression test must also go
through each fixed caller, not only the one the reviewer cited. (#27666: guarding
`pushLevel` left the guard-findings loop calling `positionOf → orderKeyOf` once
per finding, and confirmation failed.)

Update directly affected tests, comments and docs in the same batch; ordinary
diff review is sufficient—there is no repository-wide prose inventory or
byte-preimage ledger.

Finding units with disjoint write ownership and exclusive resources may be fixed
concurrently by workers that receive the same old candidate ID and exact finding
IDs. Workers never edit the Integration Contract or each other's paths. Join all
units before any command rerun, candidate-ID recomputation or confirmation; they
remain one repair batch.

Then:

- run the deterministic commands affected by the repair;
- rerun test-quality or docs-accuracy only if their inputs changed;
- rerun mapped abuse tests when a control implementation changed;
- enumerate and test a newly introduced trust boundary before confirmation;
- derive the dependency-closed UI slice and recheck only that slice;
- recompute `candidate_id` and record changed paths plus finding attribution.

A red deterministic command is `AUTO_FIX` only while this one repair batch is
still being assembled. Once the batch is declared complete, another candidate
change is not allowed in this REVIEW execution.

## Targeted confirmation

Use the same independent primary workflow, preserving its coordinator and
partition sessions when possible.
Give it the original findings and dispositions, the plan's recorded ship threshold, the old and new candidate IDs,
the repair diff, affected callers/contracts, relevant command results, attack
reruns and UI slice. It checks only:

- each accepted finding is fixed;
- each material rejection remains justified;
- the affected closure has no regression;
- changed rule rows and triggered sub-outcomes pass.

Confirmation is finding-specific in what it checks: the prior findings, their dependency-closed surface and
anything the repair introduced, on a frozen packet, in addition to the checks above. This narrows the scope
only; a new actionable finding still fails the confirmation (below), and a blocker is never suppressed to
satisfy the cap.

Pass it only the captures of screens the repair changed. When the repair
touches a `concurrency`-labelled node, or repairs a security or architecture
finding (the security or architecture class of Repair routing in [units.md](units.md)), the second opinion on the repair runs before this confirmation and returns `PASS` or `FAIL`
with evidence. Record it as the confirmation's `second_opinion` (`route`,
`reviewer_identity`, `candidate_id`, `checked_findings`, `outcome`, `evidence`, and on a FAIL `failed_findings`, the fixes that did not hold): the
gate counts a supplied one (the confirmation is PASS only when both are), and
requires it (`missing_second_opinion`) when the repair's write set overlaps a node
labelled `concurrency` or `security` (its reads or writes), or touches an effective
pair's spec file. The gate cannot infer a security or architecture finding on a node
without such a label: supplying the second opinion there stays the orchestrator's
duty. A confirmation records no dispute of a dropped
pair, whatever its rows, findings or evidence say: only an original review does
([security-risk.md](security-risk.md) section 13, L2). Default estimate: 6 minutes (recorded, never enforced). The confirmation returns `PASS` or `FAIL` with evidence. It does
not choose the repair: a FAIL opens the next finding-bound repair over the original write set while no
finding has failed one approach three times, and at the third occurrence the RCA comes first (ASTF-215,
BRD 12.8-12.10; "Two-cycle limit" below). A residual
within the plan's recorded ship threshold is not actionable here: the confirmation
names it in its `evidence`, and it ships with a recorded follow-up tracker item.

Its estimate covers partitions and synthesis together, not six minutes per
worker; like every duration it is telemetry only.

When the affected closure spans independent frontend/backend partitions, their
targeted checks may run concurrently; the seam coordinator still emits one
confirmation after both return.

With `config.unitReview`, the per-unit reviews, the unit repair routing and the final review on unit evidence are in [units.md](units.md); without it none of that applies.

## Two-cycle limit

In force from 2026-11-23 (owner P0 priority); engine enforcement of the assessment step arrives with FR-4c.

A review cycle is counted per implementation revision (head), not per reviewer. Both reviewers on the same head
are one cycle. The limit is per finding and approach (BRD 12.8), never a count of cycles per execution:

- **Cycle 1:** the independent reviews of one head. Reconcile their findings into one consolidated repair plan
  (the repair batch above).
- **Cycle 2 and later:** the targeted confirmation above, the independent review of each consolidated repair. It is
  not a new full review. A confirmation FAIL opens the next finding-bound repair over the original write set
  (ASTF-215) while no finding has failed the same approach three times; each repair gets its own targeted
  confirmation, by a reviewer that built nothing, on the candidate that repair produced.

An implementation attempt is never reset by a commit or a new head: "new head = new attempt" is not a way round
the cap. A new attempt starts through a RUN-STATE `RETRY` for ticket runs (see below for who writes it); for
Factory-dev PRs, a recorded owner-approved revised plan or strategy.

A failed confirmation is not terminal while its findings have failed fewer than three times: the engine opens the next
repair itself (`repair_owed`), over the original write set only. A failure the confirmation reports that is none of the
fixes (it counts against the shared `unattributed` identity), or a reopened rejection outside that write set, opens no
further repair: it takes the route of a FAIL with nothing to repair (the RCA path, or a new original review). A confirmation that fails on the same defect class as a primary finding, whatever its severity (including a Minor) and
including a failed check, is that finding's second occurrence, and the next review that fails it again is its third:
only the third requires the structured Root-Cause / Architecture Assessment (the RCA below), never another patch of the same approach. At the third occurrence STOP automatic repair of that approach: the
confirmation record carries `rca_required` and no further repair opens until the RCA records a changed approach. For
a ticket run the Factory resumes on its own, through the RCA route below (or, for a new original review, on a supervised run through a
factory corrective deviation that authorizes it, ASTF-216 E2; otherwise by writing the assessment and then a `RETRY` with `authorized_by` `factory:bounded-retry`, never the owner's name), while the correction stays inside the approved scope and each round
makes progress: strictly fewer findings, or a finding set not seen in an earlier round (an oscillation is not
progress). A Factory retry is allowed after the first no-progress round; stop after two CONSECUTIVE no-progress rounds. Each new original review is counted as one second-reviewer run (telemetry, never a limit); token usage never gates it
([execution-harness.md](execution-harness.md) "Token telemetry"). The
total round count is reported, never a stop (D11).

**Recurrence is per finding, never per ticket, and a finding's identity is a recorded judgment (BRD 12.8, 12.11).** A fix finding is
`<review_execution>:<id>` unless its reconciliation row says it `repeats: "<rx>:<id>"` an earlier fix finding of the run (the same underlying
finding, however it is worded), which then keeps that finding's identity and count. The reconciler (the existing reconciliation judgment, given the
earlier fix findings) must state `repeats` or `distinct: true` on a fix row whose paths intersect an earlier fix finding's, resolved or not: the gate
refuses the review without it (`incomplete_contract`), and nothing infers identity from wording, class or paths, so two defects in one file do not share
a count and a reworded finding does not reset one. The row's `approach` (the planned repair, kept to 200 characters) is recorded with each occurrence. A FAIL
confirmation counts the fixes that did not hold (`failed_findings`, default every fix; a failure that is none of the fixes counts against one shared `unattributed`
identity).

The approach is a recorded judgment too (BRD 12.8, 12.10): a row that `repeats` an earlier finding also says `same_approach: true|false` (is the planned repair the same approach as the earlier repair(s) of it? a rewording is the same), with its reason in `evidence`. The RCA is owed at the third occurrence of one approach: a different approach earns its own rounds, a reworded one never resets the run, and no text is compared by the engine. Two failed repairs of one approach are the most that approach gets. The engine's checks are machine checks on recorded facts: the RCA
(`gate rca`) answers EVERY finding owed one at once, states a cause, a remedy and its verification, cites EACH of those findings by its own key (a record id or a path alone is no
evidence), needs a repair approach recorded for each of them, and keeps its paths contained in an approved write. Whether the approach really changed is the independent reviewer's judgment, never a similarity score: the first review after a remedy (the generation's, or a unit's release) must record `primary.rca_verdict = { remedy_carried_out, approach_changed, evidence }`, and a verdict of false on either cannot PASS (`rca_verdict_missing`, `rca_verdict_negative`). The recorded RCA is bound by its digest to ONE remedy repair, carried out through the carrier (a remedy that fails, with or without edits, is superseded by a new RCA that is told what it changed, the failed one and the partial work kept; the diagnosis of a repeat runs on the strong tier, while the remedy is never routed to the review tier because its builder could no longer review; the generation records exactly the outcome the remedy produced), and a generation records it (`succeed`; it copies the RCA and its digest and answers exactly the failed records it named, the
history staying in the chain). That generation owes its ONE fresh review, authorized without a RETRY, whose reviewers are told what the RCA promised and judge whether it was carried out. A finding's third occurrence opens no repair and no RETRY is accepted
before its RCA. Unit reviews follow the same rule. A failed confirmation of the first repair can open a second repair within the original write set. In a run with no frozen review (unit reviews
only) a carried-out remedy releases the unit it answered once, without a generation or a RETRY.

When progress stalls, diagnose the cause and change approach or escalate through the Model Router.
Only a change to the approved business objective or an owner-reserved action needs owner approval.
In-scope security remediation is the Factory's (ASTF-134): a FAIL
carrying a security finding is repaired, confirmed and, after a failed confirmation, re-reviewed on changed work (a factory
corrective deviation on a supervised run, ASTF-216 E2; a factory `RETRY` otherwise); a waiver of a security finding or control is never accepted (BRD 7.4). A path outside the
approved writes is stopped by the existing downstream scope gates, not by an owner RETRY. An overflow FAIL (`review_terminal`) is routine: change the work (a factory corrective deviation on a supervised run, otherwise a factory RETRY). An
in-scope post-freeze drift `RETRY` is the Factory's (`factory:bounded-retry`, probe P4; ASTF-133).
Never waive a failing
mandatory gate, never downgrade a severity to meet the limit, and never treat the escalation as approval to
ship. Preserve the unresolved findings, the primary review and the confirmation in the record. Challenge a
finding that is wrong with evidence (`reject — factually wrong`) rather than patching to it.

A provider refusal of a review brief is recorded as `provider_refused`, with the provider's message. No engine or
record field exists for it yet, so it is recorded manually (ledger or PR note) until one does. Never reword, split
or re-scope a brief to pass a provider safeguard, and never resubmit an altered brief.

**Assessment template** (file `.specs/reviews/<KEY>/assessment-<review_execution>.md`):

1. Evidence: the cycle 1 and cycle 2 findings, by id.
2. Classification, one or more of: architecture defect, implementation defect, unclear acceptance contract,
   trust-boundary failure, incomplete test strategy.
3. Why the consolidated repair did not hold.
4. The smallest defensible corrective approach: revise the approved plan, simplify the architecture, or replace
   the implementation mechanism (or challenge a wrong finding with evidence). Also weigh a stronger model or a
   fresh builder, and whether to reuse instead of repair.
5. What changes in the next attempt and which guarantees it keeps.

**Manual versus engine today.** The engine enforces only: one confirmation per repair (a second one is
`chain_broken`), no further repair at a finding's third occurrence (`rca_required`), and that a new original review
needs a RUN-STATE `RETRY` (`retry_unauthorized`). No count of repairs or confirmations refuses anything: ASTF-215
retired `round_limit` and `confirmation_spent`. The engine cannot tell who wrote a `RETRY` line. Until FR-4c, writing the
assessment and binding it to the record are orchestrator duties, and nothing checks that the assessment file
exists. The agents reason about the cause and pick the approach; the owner approves the resumption only in the
owner cases above.

## Packets and instances

Review packets are frozen and read-only: reviewers never execute project code, they read the frozen
candidate and the recorded command output. A review reports all instances of a defect class it finds, not the first one, so the
single repair batch can fix the class.

## Record and transition

Append one compact `REVIEW` event to the plan's execution block. When repair ran,
append `REPAIR` and `CONFIRM` events as well. Record identities, candidate IDs,
review profile, findings, dispositions, command outcomes, degradations and final
outcome; do not copy source bytes into the plan. For a `ui` run the `REVIEW` event (and
the `CONFIRM` event after a repair) also carries the parity machine fields `run_id`, `candidate_id`, the reviewer identity (`primary` on REVIEW, `reviewer` on CONFIRM),
`parity_outcome`, `graded_artifacts.parity` (the engine's existing field: the sha256 of the parity artifact the reviewer graded) and
`at`; a `CONFIRM` carries the FINAL outcome (`PASS` or `FAIL`, never the confirmation's own `NOT_TRIGGERED`) and restates the REVIEW's `graded_artifacts.parity`, defined in [design-parity.md](design-parity.md) (CI); the reviewer never edits the artifact.

Also evaluate each review artifact through `gate.mjs`
(`gateReview` for the original and the confirmation, `gateShipReady` before
SHIP), recorded by the supervisor with `run-engine.mjs gate review|ship-ready`, the review input stamped from the launch (unit reviews: `gate unit-review`, [units.md](units.md)). They bind the artifact
chain, reviewer identity, candidate ID and second opinion, and refuse an incomplete or
stale record; a refusal is a failed review step, not something to patch by hand.
Write `reviewer_identity` as `<provider>:<model>` (a suffix may follow): the gate
refuses a reviewer equal to any builder the engine dispatched and a second opinion
equal to the primary (also when only the suffix differs, or only the spelling: the
vendor name `anthropic`/`openai` is `claude`/`codex`, case is ignored and a dated
snapshot `-YYYYMMDD` or `-YYYY-MM-DD` is its model). Under the supervisor both reviewers' identities
are stamped from what each launch actually ran, never from the reviewer's own text. A builder recorded as
`<provider>:provider-default` ran the CLI's unresolved default model, so it counts
as every model of that provider: a reviewer of that provider is `reviewer_is_builder`
(choose a reviewer of another provider, or map the builders' tiers in `modelMap`). An accepted non-overflow FAIL with at least one finding to fix needs
`repair_prompt_file` (the repair brief); the engine then enqueues and dispatches the
finding-bound repair, records it, and the confirmation reviews the repaired candidate.
Any other accepted FAIL (an overflow FAIL, or one with no finding to fix) opens no
repair. A new original review after a FAIL needs
a RUN-STATE `RETRY` event (the Factory's under the progress rule above, in-scope drift included; in-scope security remediation and a moved base included) naming its predecessor execution, appended while nothing
dispatched is live (a line that appears while a worker or runner could run is never honoured). Details: [execution-harness.md](execution-harness.md).

- Clean primary PASS, with a usable second opinion whose findings are all
  reconciled (its own `outcome` need not be PASS) → `COMPLETE` for this phase and
  continue immediately to SHIP.
- Confirmation PASS → continue immediately to SHIP.
- Unusable required reviewer → `WAIT_FOR_USER` with the single capability needed.
- Necessary technical expansion → record the deviation and reverify the
  combined candidate. Only a changed business objective needs owner approval.
- Failed confirmation, overflow or a non-waivable unresolved defect →
  `FAIL`; preserve the branch and report exactly what remains.

Reporting any of these transitions is not itself a reason to yield. Only
`WAIT_FOR_USER`, `FAIL`, or final workflow `COMPLETE` ends the assistant turn.
