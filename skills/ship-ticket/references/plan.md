# PLAN — the template, the metadata, and the Design Contract

Loaded when the PLAN phase starts. The debate and host routing live in
[cross-model.md](cross-model.md).

Planning is strong-model work: this is where deciding *what to build and how to
sequence it* actually happens. The plan is also the handoff that makes model
tiering real — strong plans, medium builds from the plan. Review passes are
excluded from tiering; they run at constant effort.

## Native Plan Mode is the mechanical boundary

For all hosts, references to `ExitPlanMode` outside the Claude procedure mean
the host's native owner approval of the complete plan on a qualified surface.
Require the same visibility, rendering safety and explicit approval guarantees on
a different client. A mode transition alone grants no authority.

Select the mode mechanism by host; missing Claude tools do not mean Codex lacks
Plan Mode.

### Codex

Read the host-provided collaboration mode. If it is Plan, stay there throughout
research and the cross-model debate. If interactive Codex is in Default mode,
use an exposed native mode-transition tool if one exists. Otherwise stop before
PLAN research with `WAIT_FOR_USER` and one concrete instruction: “Run `/plan` in
this conversation, then resume this ticket.” Preserve completed UNDERSTAND work;
do not create the pending plan artifact as a substitute for entering the mode.
This is a host-control handoff, not plan approval. Do not run `/plan` in a shell,
invent `EnterPlanMode`, or claim that prose, a task checklist, or a read-only
subprocess changes the parent session's mode.

The [Codex CLI documentation](https://developers.openai.com/codex/cli/slash-commands)
documents `/plan` as a client command that is unavailable while a turn is running.
For a fresh CLI run, users can submit `/plan Use $ship-ticket for <TICKET>`.
For another Codex client, use its actual Plan control and verify the host's mode
instructions; do not assume a keyboard shortcut or an agent-callable API exists.

Present the reconciled plan using the output format prescribed by Codex's active
Plan Mode instructions (including `<proposed_plan>` when required), so the client
can offer its native implementation handoff. Human approval is consumed once,
but approval does not override host mode restrictions: begin BUILD only after the
host leaves Plan Mode. If the user approved while the host still reports Plan,
request only the mode transition, never another approval or “go”. Resume the
approved plan immediately once the host permits implementation.

### Claude

In an interactive session the orchestrator owns the Plan Mode lifecycle.
`EnterPlanMode` and `ExitPlanMode` are deferred tools in the main session, so
the first action of PLAN is to load them, when they are not already callable,
with ToolSearch query `select:EnterPlanMode,ExitPlanMode`. Then run the read-only
telemetry preflight `run-log.mjs check --repo <TARGET_REPO> --ticket <TICKET>`
([observability.md](observability.md); an exit 1 is a recorded degradation, never a
blocker), write the
predeclared PLAN timing markers and invoke `EnterPlanMode` before any PLAN
research or critique, unless the session is already in that mode. The tools are
unavailable only when that query returns neither tool (a headless carrier) or
the user explicitly opted out of Plan Mode; a tool that is merely not loaded yet
is not unavailable. The PLAN phase name, a read-only promise, and a model debate
are not replacements for the host permission mode: Plan Mode mechanically
restricts Claude to read-only exploration.

Research subagents (Plan, Explore, routed planning or architecture agents) work
*inside* the orchestrator's Plan Mode: brief them read-only, tell them never to
call `EnterPlanMode` or `ExitPlanMode`, and take back their findings. They never
replace Plan Mode and never present the plan. The orchestrator writes the
complete plan to the native plan file and presents it with `ExitPlanMode`. If
you notice you drafted without entering Plan Mode, enter it now, present the plan
through `ExitPlanMode`, and record the miss in the run state. The PLAN debate runs
only through the read-only relay ([cross-model.md](cross-model.md)); the relay's own
out-dir and the staged per-ticket drafts, both under the host session scratchpad, are the only writes besides the plan file.

Planning runs without owner steps: the Factory never asks the owner for permission to enter Plan Mode, start a review or a debate, revise the plan or move between planning stages; only the final, internally validated plan is presented, once, through ExitPlanMode. Intake, discovery, entering Plan Mode, the first plan, complexity and risk classification, the independent planning reviews, the debate where required, resolving material disagreements, refinement and validation are all the Factory's work. The owner never sees a draft, a pre-debate or post-review version, or competing reviewers' plans.

**Only `ExitPlanMode` approves.** Chat text, an `AskUserQuestion` answer and a
typed "approve" are not plan approval; never ask the user to type one.
`AskUserQuestion` is allowed only to resolve planning questions before
`ExitPlanMode`, and its answers are clarification. The headless fallback below
is the only exception.

**The plan is complete before it is presented.** Every template section is
filled with repository facts: real paths, the DAG, the scenarios, the risks, the typed test plan, Appendix 3b and the
routing. No stub, "TBD", "to be decided" or placeholder remains; an open product
question is either resolved first or stated under Decisions for the owner (section 5) with a
recommendation. Sections 1 to 6 are plain language the owner can approve without reading source: no file paths, no hashes, no machine blocks (those are the Appendix).

**One unified plan, one approval.** For several tickets handed over together
(a batch, a sprint or an extended run), the owner approves ONE unified plan
through ONE `ExitPlanMode`. A wave is a presentation label, never an approval
boundary or an execution barrier: there is no per-wave approval and no per-ticket approval.

1. Analyse every ticket first. Draft each ticket's complete plan, run
   `run-engine.mjs preflight` on it and hold its Planning Debate against its own
   staged draft file. Stage the drafts in the session scratchpad (outside the
   repository) if the host allows that inside Plan Mode; if the host refuses it,
   stage them in the one native plan file, one section per ticket, and extract each section
   byte for byte, between a `<!-- ticket KEY -->` line and a `<!-- end KEY -->` line that the unified plan carries around each embedded plan, into the relay's own out-dir, which the debate already
   writes to, to run preflight and the debate on that file. There is never
   a Plan Mode cycle or an approval per ticket. Use one
   debate per ticket, as for a single ticket.
2. A dependent ticket is planned UP FRONT, in the same unified plan and the same
   single approval, with its START written like the others. Write its plan at the
   level of the dependency's CONTRACT (interfaces, tables and files the contract
   names); workers read the merged dependency's actual code at BUILD time, so no
   plan edit is needed. Its state is `waiting` until the dependency holds
   for its `dep_mode` (merged into the required base, with its branch brought onto
   it by the supervisor; SHIP_READY or an unmerged SHIPPED never satisfies it), then it runs automatically with the approved plan as is: `waiting` is an
   execution state, not an approval state. If, after the dependency merges, the
   approved plan can no longer be executed as written (a material change to
   requirements, scope, contract or security), the ticket returns to the owner
   for reapproval of the changed plan. A ticket whose plan genuinely cannot be
   written before its dependency exists is not plannable in the batch and needs
   its own plan approval later. Never start BUILD on a ticket whose plan was not
   in an approved `ExitPlanMode`.
3. Write ONE unified plan file. It holds: the batch header (tickets, dependencies
   and file or resource conflicts between them, the dependency order (waves are labels),
   the delivery choice (`owner` for Manual or `automatic` for Automatic, asked
   once, with no per-class scope), and the model
   routing for builders, primary reviewer,
   second opinion and orchestrator); each ticket's staged plan embedded verbatim,
   byte for byte, then a technical Appendix, the last part of the unified plan, holding the table of
   each ticket's narrative digest, the attestation hash its final pre-approval `debate-check` printed and its DAG digest (the owner-facing
   batch summary above it carries no hash); and the "After approval" statement: "For each ticket below,
   the Factory will copy its plan file, retain its debate bundle and record its
   START with these digests and run ids." Each embedded plan is in the
   same shape (sections 1 to 6, then the Appendix), so every ticket's approval
   reads the same way. A ticket's own plan may carry its
   optional `config.budget` token estimate (see the template).
4. After the one approval the Factory, without asking again, reads the APPROVED
   unified file back from disk (not the scratchpad draft) and records its path
   and digest as the plan's own record. Per ticket it then does the following: create
   the worktree and branch by code (`scripts/workspace.mjs prepare --repo <caller checkout> --worktree <abs path> --branch <branch> --base <remote/base> [--require <merge sha>]... [--no-fetch]`: native `git worktree add` on the freshly fetched base, or the task's existing workspace adopted as it is when it is on its prerequisite revision; the caller's checkout, uncommitted and ignored files, existing branches and other workspaces are never touched, and a refusal names why), prepare it natively with the project's own commands ([execution-harness.md](execution-harness.md); agents do the rest), extract the ticket's section byte for byte from the
   approved file to `.specs/plans/<KEY>.md`, check that `brief.mjs plan-digest` of
   the extract equals both the digest table and the retained staged draft, run
   `debate-retain` (only for a plan that carries `debate_policy: 2`), append START (below) and run `start-check` (for every plan). No new script is
   needed; the extract is checked against the digest table in the approved unified file, and `start-check` then binds it to its own START (no new check). Then it executes in dependency order with work-conserving
   parallelism; the ticket plan files, digests and STARTs are internal Factory
   artifacts, never owner approval surfaces.

The single approval never waives a security check or a per-ticket review; each
ticket keeps its own tests, independent review and gates. Every approved task, one or N, executes through the same
supervisor entry, `scripts/supervisor.mjs run --wave <manifest>` (BRD 9.1: a single task is a batch of one).
Commit the plan extract on its ticket branch before `run`. Keep the digest-bound DAG and wave manifest local.
When saved in the worktree, exclude those exact files via Git's `info/exclude` before staging. Committing them
adds protected plan artifacts to the product diff and can block reassessment. Check that the tree is clean because a ticket not started yet whose work tree has uncommitted files is never started (`waiting:corrupt`, cause `worktree_dirty`);
`scripts/wave.mjs verify|status --wave <manifest>` and `scripts/host-admit.mjs` are helpers. For ONE task, before the plan is
presented run `scripts/wave.mjs one --ticket <KEY> --run-id <id> --repo <worktree> --branch <branch> --dag <repo-relative DAG>
--second-opinion <provider:model>[,...] [--merge owner|automatic]` (add `--tracker-sync false` for a Markdown document or direct request, and put the `tracker_note` it prints, "No tracker item is closed for <KEY>: its source has none (tracker_sync false).", in the owner-facing delivery text of the plan, so the approval covers it; a batch plan states it for each such ticket): name the second-opinion route for EVERY task, also one recorded light (a light task never launches it, but a risk raise after START, BRD 4.1, then owes two reviews, and the Factory never invents a route: without one that task is Blocked `second_opinion_route_missing`). It prints the one-ticket manifest, its file name and the
`wave: <id> sha256:<digest>` line. Save the manifest beside the plan as `.specs/plans/<wave id>.wave.json` and put that line in
the plan narrative, so the one approval binds the manifest exactly as for a batch; the run id is chosen now and START uses it.
See [sprint.md](sprint.md) for a sprint or an explicit ticket list; the batch runs through the same supervisor as one ticket.

Remain in Plan Mode while drafting and throughout the host/counterpart debate.
Reconcile its result there. For a policy-2 plan with an execution DAG, run
`scripts/run-engine.mjs preflight --repo <dir> --ticket <key> --dag <file> --plan <draft>`
on the final draft. It runs init's plan checks with no START and no write. Fix
every refusal before you invoke `ExitPlanMode` with the final plan. Preflight also
refuses `dag_read_write_dependency`: a node reads a path that one of its transitive
dependents writes (equal paths, or one a whole-segment prefix of the other; a glob
counts by its literal prefix). Resolve it by dropping the read, or by reordering so
the writer runs first (the reader then `deps` on the writer). It fails closed: a
literal bracket segment such as `app/[id]/page.tsx` reads as a glob with prefix
`app`, so it may over-refuse; name the parent directory explicitly instead, or
order the nodes as above.
That tool presents the approval surface and exits only through the host's approval
flow. Do not emit a separate approval message and end the turn before calling it.
The pending tool approval is the PLAN phase's `WAIT_FOR_USER` state.

Approval is edge-triggered and consumed once. An approved `ExitPlanMode` result
immediately authorizes the already presented plan: close PLAN telemetry, create
the branch, persist the approved plan and continue BUILD. Do not report that the
plan is approved and then request “go”, “continue”, “confirm”, or any equivalent
second signal. For the headless fallback, one explicit user approval of the
reconciled plan is likewise sufficient; a product-answer or clarification given
before the complete plan was presented is not plan approval.

### Genuinely headless fallback

Use this only when the carrier has no native interactive planning surface (the
ToolSearch query returned neither tool, for example a non-interactive
execution), or the user explicitly opted out of Plan Mode. An interactive Codex session without Claude's tool names does
not qualify. If native mode was explicitly requested and is genuinely unsupported,
report that limitation and ask for a supported host or explicit fallback choice.
Otherwise use the spine's headless fallback:
keep research read-only, run the Planning Debate, create the
ticket branch before saving the pending artifact, and request human approval
without implementing. Record `native_plan_mode: unavailable` and its reason in
the plan metadata.

## The template

Use it exactly — same headings, same order, so every plan reads the same way.

A plan restricts workers and scope; it does not restrict the Factory's own
corrective authority beyond the Factory's rules. Do not write self-imposed
clauses such as "the orchestrator writes no candidate bytes": a routine in-scope
fix is the Factory's to make, and the review chain still covers it. This never
overrides a restriction the owner set, or one inside an already approved plan.

````markdown
# Plan — <TICKET>: <ticket title>

The YAML header above this body carries (plain text in this template; a debate_policy 2 narrative may hold only single-line HTML comments):
     run_id: <opaque ID created when workflow timing began>
     timing_telemetry: active|degraded
     native_plan_mode: active|already_active|unavailable
     plan_mode_carrier: codex|claude|headless
     host_agent: claude|codex|other|unknown
     counterpart_agent: codex|claude|fable|other|unavailable
     debate_policy: 2                    every new implementation plan except an explicit low + STANDARD one (START and the Engine's init refuse a plan that owes a debate without verified evidence)
     plan_debate: {outcome: CONVERGED|UNRESOLVED|SKIPPED (LIMIT_REACHED is reserved and refused; SKIPPED only with an owner exception in the debate-dispositions-v1 line), carrier: {agent, kind, degraded}}   known before the freeze; round counts, calls, minutes and timing live only in the plan-resident attestation `metrics` (RUN-STATE body, outside the digest)
     codex_route: {dispatch, fresh_result, resume, cancellation, coverage}   PLAN carrier probe: each pass|fail with class permission_denied|auth|provider|relay
     worker_width: <available concurrent workers>
     parallelism_degradations: []
     approval_status: recorded in START   fixed value: the START event is the approval record; never edit this header after approval
     design_ref: <SHA>                   the pin
     ui_required: <bool>                 contract owns a screen OR diff touches the view layer
     review_profile: STANDARD|ELEVATED
     review_profile_reasons: [<evidence-backed trigger>]
     risk_floor: <the `risk-floor.mjs check` record_line (planned paths, with `--complexity`); ALWAYS record it, also when the base has no `.ship-ticket/risk-paths.json` (it then reads `declaration=none`): the Engine classifies every task from this line, and a plan without it gets the full treatment>
     classification: complexity=<low|medium|high>   the independent complexity dimension (BRD 4.1); severity is the review profile above; `reassess` raises, never lowers, either. Record `complexity=low` only for a task that is simple and low-risk, whose DAG has no risk label, no high-complexity node and no security control pair (otherwise the Engine's `init` refuses the plan for the debate it owes, after approval: record medium or higher and run the debate): with STANDARD severity it is the one case that skips the planning debate and needs a single independent review (BRD 4.4, [review](review.md) "Risk-proportional review"); an omitted value means medium and keeps the full treatment
     risk_reassess: <the `reassess` record_line (actual changed paths), recorded before release>
     review_timeouts: {primary: 12m, confirmation: 6m}   (optional ESTIMATES, recorded as telemetry only: never a ceiling or a stop; owner D10)
     second_opinion_estimate: 10m   (optional ESTIMATE, recorded as telemetry only: no ceiling, no fallback; owner D10)
     owned_screens:                      one entry per screen:
       - impl: <path>
         reference: <path or null>
         # when reference is null, also:
         #   reference_search: {at_sha, locations, method, result}
         #   carve_out_approved_by: <a named human>
         #   carve_out_date: <YYYY-MM-DD>

## 1. What & why (read this first)
<2–4 plain sentences: what the user gets when this is done, and the approach in
one line. No jargon — write it for the person approving, not for the builder.>

## 2. How it works today
<The behaviour the owner can see now, in plain words: what happens, what is
missing or wrong, and the existing parts this change reuses. No file paths, no
hashes: those go in the Appendix.>

## 3. How it will work
<The expected behaviour after this ticket, in plain words, including what stays
the same, what the change affects (features, APIs, data, security boundaries,
deployment, performance) and how the approach follows from section 2.>

Include applicable project requirements, explicit owner decisions and mandatory engineering constraints here or by stable project reference so independent reviewers can read them in the worktree.

Acceptance criteria:
- <a checkable statement of what must be true when this is done>

## 4. Scenarios
<Happy path, alternative flows, invalid input, authorization and authentication
failures, concurrency and duplicates, partial and external failures, recovery,
regression and security abuse: every one that applies. A scenario that does not
apply is left out, not padded. Every row names what proves it.>

| Scenario | Expected outcome | Covered by (test type from section 6) |
|---|---|---|
| <an empty search result> | <the empty state is shown, no error> | <unit, acceptance> |

## 5. Risks & unknowns
| Risk / unknown | Why it matters | What I'll do |
|---|---|---|
| <spec doesn't say what happens on empty results> | blocks the empty state | ask user / assume Y and flag it |
<or: "None found — checked <what you checked>.">

Security considerations: <who or what could abuse or break this, in plain words, and what protects against it; or "none: <why this change has no security surface>">.

**Decisions for the owner:** <each decision that genuinely needs the owner, with the recommendation; or "none">.
**Not in this ticket:** <explicitly out of scope>.
**Rejected alternative:** <one line: the other approach considered, and why not>.

## 6. Test plan
<Typed, and written before the build. Types: unit, integration, end-to-end, regression, security, adversarial, database, performance, acceptance. A security-sensitive ticket lists the failing test that comes FIRST. Tests assert behavior, not implementation. Types that do not apply: one `Not applicable:` line with the reason for each.>

| Type | What it shows | Scenarios covered |
|---|---|---|
| <regression> | <the old behaviour still holds> | <scenario names from section 4> |

Not applicable: <type>: <one-line reason>, ...

## Appendix — technical details (for builders and reviewers; approved with this plan)
<Everything below is part of the one approved plan: the START digest binds the whole narrative, so editing any line here voids the approval. Machine content (the scope contract, security pairs, debate dispositions, digests, the batch's `wave:` line) lives only here, never in sections 1 to 6. Other documents refer to these sections as section 3a, 3b, 7 and 8 of the plan; they mean Appendix 3a, 3b, 7 and 8. The lint (`check-pr-scope.mjs lint`) checks the shape: the six sections in order, a scenario table and a typed test plan with no unfilled cell, and no machine content before the Appendix. It does not read prose, so plain words and no file paths in sections 1 to 6 stay the writer's and the reviewers' duty.>

### Appendix 1. Shape and review profile
**Shape:** <FE / BE / full-stack> · security-sensitive: <yes/no> · review:
<STANDARD/ELEVATED>
<The structural path floor (`risk-floor.mjs`, project paths from `.ship-ticket/risk-paths.json` at base) and your semantic assessment both apply: the review profile is the higher of the two and of the recorded claim. A floor of ELEVATED requires review ELEVATED; the §7 Planning Debate runs for every implementation plan, whatever the review profile. A floor only raises, and an unmatched path is not evidence of low risk. Git-ignored untracked files are outside release scope (a force-added one appears in the index/HEAD diffs); release-gating `reassess` should use `--head <final commit sha>`, since WORKTREE is a snapshot. Advisory unless the run is bound with the opt-in test-kinds policy, where the engine reassesses it (`engine-gates.mjs`). Deferred: a plan-record check (exactly one strict floor-record header line, final >= floor and claim, review_profile >= final, debate-status allowlist, duplicate keys fail) and a measured text-matching corpus experiment (findings of the dropped keyword floor: lowerCamel, digit-adjacent, single-character separators, encodings, inflections).>
<Security-sensitive selects ELEVATED and requires explicit attack and security
outcomes. It does not change attack-class applicability.>

### Appendix 2. Integration contract and execution DAG

#### Integration contract
<For full-stack work or any shared API/event/schema. Otherwise: NOT_TRIGGERED —
no producer/consumer boundary changes.>

| Field | Approved value |
|---|---|
| contract ID | <stable ticket-scoped identifier> |
| source of truth | <existing/generated artifact path, or plan-bound shape until materialized> |
| approved shape binding | <approved-plan digest; materialized artifact digest is recorded after approval> |
| operations | <method + path, event identity, RPC, or equivalent> |
| request | <fields, types, requiredness, nullability and validation> |
| success response | <status/event and fields> |
| error model | <statuses/codes and payload shape> |
| access rules | <authentication, authorization and tenancy behavior> |
| side effects | <idempotency, ordering, pagination/versioning where applicable> |
| client mechanism | <generated client/shared DTO/temporary adapter and deletion point> |
| consumer conformance | <command/fixture/mock proving frontend expectations> |
| provider conformance | <command/test proving backend implementation> |
| frontend compatibility | ACCEPTED — <path-backed evidence> |
| backend compatibility | ACCEPTED — <path-backed evidence> |

#### Execution DAG
| ID | Owner | Step (plain words) | Files touched | Depends on | Exclusive resources |
|---|---|---|---|---|---|
| contract | orchestrator | Materialize the approved contract artifact | `<real path>` | — | generator outputs |
| backend | backend worker | Build provider and provider tests | `<real path>`, `<real dir/>` | contract | <database/none> |
| frontend | frontend worker | Build consumer and consumer tests | `<real path>`, `<real dir/>` | contract | <output dir/none> |
| integration | orchestrator | Join and verify the real integration | `<real path>` | backend, frontend | local app + datastore |

<Files touched: explanation for the approver only; the fenced block below is the scope.>

```scope-contract
{"v":1,"mode":"engine","dag":"<sha256 of the DAG file>","planned":[<the DAG writes>],"supporting":[<test or docs directories, e.g. "tests">]}
```

**Recording paths:** `.specs/plans/<TICKET>.md` (this plan) and the predeclared ticket-keyed `session-log.md` entry. Both are committed with the ticket, so the commit has two files more than the contract lists; they are not contract paths and are never added to the block above. State this line next to the scope when presenting it to the owner.

**Decomposition:** <ONE unit (no unit fields) / SPLIT into N units: names> ·
rationale: <independent boundaries · shared contracts · acceptance criteria per
unit · file ownership · expected size and risk · overhead vs value>. <If split:
`config.acceptanceIds`, `config.unitRecheckCeiling` and its reasoning, and whether
`config.unitReview` is on.>

**Token estimate (optional):** `config.budget`: `{ "ticket_tokens": <positive integer> }` (optionally `phase_tokens`), or leave `config.budget` out. A value the engine cannot read is recorded as no estimate. Token usage never gates anything: the estimate is passive telemetry recorded beside the actual usage and the difference for retrospective analysis, never a ceiling, and usage over it by any amount needs no re-plan, approval or new START ([execution-harness.md](execution-harness.md) "Token telemetry").

### Appendix 3a. Security risk assessment
<Required when ELEVATED, security-sensitive, `riskLabels` non-empty or a vapt trigger fires; paste `security-plan.mjs select` output (`rows_md`). Otherwise paste the three-line compact form `select` prints for an empty selection: the line "No security-relevant surface: <evidence>", the `security-pairs` line and the machine block. See [security-risk.md](security-risk.md).>

Baseline: catalog v<N> `<catalog digest>`, policy 2, <N> controls / <M> pairs, unknown facts: <list or none>.

| Risk (control) | Why it applies | Pairs (boundary) | Verification | Success evidence | Blocks |
|---|---|---|---|---|---|
| <VAPT-API-01> | <cited fact> | <boundary id> | <named spec> | <spec passes, RED seen first> | <merge / none> |

Excluded: <control: reason from the catalog, or none>.

security-pairs sha256:<hex>
<!-- security-plan: {...} -->

### Appendix 3b. Impact and check applicability
<Always required. One row per component, flow or dependency the change touches. 3a's facts cite the business flows and data named here. Rules below the template.>

| Component / flow / dependency touched | Risk (technical · security · business · data-integrity · regression) | Check that covers it (test type, security control id, review skill or gate) | Runs when | Re-runs when | Status |
|---|---|---|---|---|---|
| <checkout total calculation> | <business · data-integrity: wrong charge> | <unit + `[kind:negative]` test; VAPT-ABUSE-04; primary review> | <PROVE> | <a repair touches pricing> | <planned> |
| <edge rate limit on /login> | <security: credential stuffing> | <Cloudflare rate-limiting rule, read-only API check (`cloudflare` skill)> | <external — needs: read-only Cloudflare API token scoped to the zone> | <the rule or route changes> | <unverified: no token in this run> |
| <old consumers · cached clients · deploy order of the changed shared contract> | <regression · data-integrity: a deployed or cached client still sends/expects the previous shape> | <`contract-consumer` test kind against the previous shape (`shared-contract` tag); Integration Contract frontend compatibility> | <PROVE> | <the contract shape or deploy order changes> | <planned> |

Not applicable: <check>: <one-line reason>, ...

### Appendix 7. Cross-model planning debate
<Every implementation plan; the debate rules live in cross-model.md "PLAN debate". Freeze this section before the final confirmation request. The Markdown below is the human-readable ledger only and is never authoritative.>
**Participants:** <host identity> ↔ <counterpart identity and CLI version>
**Result:** <CONVERGED / UNRESOLVED / SKIPPED (only with the owner exception) and why, for the reader; the authoritative outcome is the one in the dispositions line below>
**Draft:** <the plan_version the final confirmation request names>
<Session ids, the version each round checked, rejected rounds, retries, timing and cost live ONLY in the plan-resident attestation (`rounds`, `metrics`; RUN-STATE body, outside the digest). Never edit them into this section after the last round: a narrative edit changes the digest and needs another confirmation.>

| Finding ID / severity | Host response and evidence | Counterpart response (from its response objects) | Final disposition |
|---|---|---|---|
| <P1 / major> | <changed design or evidence-backed challenge> | <conceded / confirmed / maintained, with the note> | <resolved / unresolved> |

<The owner-approved machine content is ONE line at column 1, printed by `brief.mjs debate-serialize --dispositions <json>`: debate_id; outcome (SKIPPED only with the owner exception); carrier_degraded false and degradation_ack null for eligible relay routes, including a different model from the same provider. Preserve historical carrier_degraded true records with degradation_ack exactly "The owner accepts this degraded debate carrier for this ticket: it is a transport label, not cross-model agreement; it does not by itself resolve or waive any finding, and the same convergence checks apply."; exception null or {kind: SKIPPED with ack "The owner approves skipping the Planning Debate for this ticket only." | WAIVED with ack "The owner waives the listed debate findings for this ticket only.", reason, scope "this ticket"}; dispositions [{id (a canonical finding id, or LIMIT), kind accept_risk | decided | waived, resolution (the accepted-risk text, the actual decision, or the waiver), design_change true | false}]. A pending finding has no row. This is inspectable frozen content: approving the exact plan digest in `ExitPlanMode` is the owner's approval of it, and the line is part of the plan text the owner approves, and no hash is restated beside it. Only single-line HTML comments may appear in the narrative.>
debate-dispositions-v1: <canonical JSON printed by debate-serialize --dispositions>

**Outstanding decisions:** <remaining positions, recommendation and human choice
needed; or none>. Model agreement is advice, not approval. A finding without a
disposition row is pending and blocks START.

### Appendix 8. Proof and review routing
| Work | Scope for this ticket | Execution |
|---|---|---|
| parity | <reference-backed screen paths, or not triggered> | primary workflow's frontend partition performs one complete comparison; a repair gets only a targeted affected-slice confirmation |
| attack inventory + design | <trust boundaries, or not triggered> | inventory may fan out; live attacks stay serial per shared environment, while already-isolated environments may overlap |
| rule coverage | <frontend/backend/shared families and stack references selected> | one primary workflow; material full-stack coverage partitions by ownership and joins at the contract seam |
| builder, primary reviewer, second opinion, orchestrator | name the model for each side by side; the three review roles must differ (builder != primary reviewer != second opinion), checked at plan time, because the review gate refuses a reviewer equal to a builder (`reviewer_is_builder`). The orchestrator's model must also differ from the primary and second-opinion reviewers; orchestrator edits are not recorded as builders, so this is an instruction | state the routing here and in the unified plan header |
| second opinion | every ticket owed two reviews | use the Model Router's independent route in a fresh session. CodeRabbit optional extra coverage; concurrent with the primary workflow when resources allow |

**Ship threshold:** <which residual findings (found by the confirmation, or outside the Design Contract) ship with a recorded follow-up tracker item instead of another round. Default: display-only stale-state, cosmetic or test-hygiene issues of medium severity or lower, with server data correct, ship with a follow-up; anything touching data integrity, security, tenancy or money blocks. In-scope findings found while the repair batch is unspent are fixed. Reconciliation applies this without asking the human.>

<!-- RUN-STATE:BEGIN -->
<!-- Append one compact JSON object per execution event; never edit or reorder
     an existing entry. The event vocabulary is defined in ship.md. -->
<!-- After approval, append START with the workflow run_id,
     approved_plan_digest, approved_at (ISO-8601, from `date -u`) and, optionally,
     approved_by and approval_surface (terminal|desktop|plannotator). Every later event carries the same run_id. -->
<!-- RUN-STATE:END -->
````

When the human approves an execution, append `START` before another event using
the run ID already created by workflow telemetry. A later execution of the same
ticket gets a new `run_id`; it never edits or clears prior entries. Approval
without the matching start event is not executable.

Write the START only after the narrative is final. Compute `approved_plan_digest`
with `node scripts/brief.mjs plan-digest --plan <plan>` (it prints
`sha256:<64 hex>`: the digest of the plan with the RUN-STATE body removed), never
with `shasum` and never over the whole file. A START carries `approved_plan_digest`,
`approved_at` (not `at`; stamp it from the system clock, `date -u +%Y-%m-%dT%H:%M:%SZ`, never a guess) and, optionally, `approved_by` (descriptive metadata only: never checked, and the Factory records no approver claim by default; the approval authority is native Plan Mode approval (ExitPlanMode) plus the approved-plan digest binding). The Factory writes the START after the one approval without asking the owner again. If the host's own safety control still blocks that write, work with it: never bypass it, never add an allow rule for `.specs/plans/**` and never change the permission mode; the owner's one explicit sentence in the same sitting ("Record START for these run ids and digests as approved") answers it. It may also carry `approval_surface` (OPTIONAL audit field, one of `terminal`, `desktop`, `plannotator`: where the owner gave the decision); it is recorded only and is never evidence of approval. Absent is always accepted; a present value that is not exactly one of the three is refused (`start_approval_surface_invalid`). Run `node scripts/brief.mjs start-check --plan <plan> --run-id <id>`
before dispatching any worker (`--run-id` is required); it refuses a malformed
RUN-STATE block, a stale or malformed digest, a missing approval time or an invalid `approval_surface` (`start_approval_surface_invalid`).
On a `debate_policy: 2` plan the START also carries `debate_attestation_sha256` (the
attestation line's hash exactly as the final successful pre-approval `brief.mjs debate-check` printed it, carried forward to START and matched with the batch Appendix entry, never recomputed afterwards and never restated to the owner); pass `--repo <repo>` so start-check
verifies the retained debate bundle (`debate_attestation_missing`,
`debate_attestation_changed`, `debate_evidence_missing`, `debate_disposition_pending`,
`debate_reconfirm_required`); a new plan without `debate_policy` is `debate_policy_missing`.
Its `ok` is necessary but not sufficient: it cannot see the engine's trusted-START
rule. Never edit the narrative after START: the digest no
longer matches and the run is not executable. A CRLF plan and its LF twin have
different digests; the tool does not normalise line ends.

## Appendix 3b: impact and check applicability

Section 3b is the plan's applicability ledger. Name every component, user or
business flow, data set and dependency the change touches, the risk it carries,
and the check that covers it: a test type (including a required test kind), a
`vapt` control or pair from 3a, a review skill, or a gate. Section 3a stays the
catalog-bound security selection; 3b names the flows and data its facts cite and
adds the checks the catalog does not hold.

- **The plan is not complete** when an applicable check is missing from the
  table or silently skipped. Every check considered and not applicable is listed
  under `Not applicable:` with a one-line reason.
- **Never claim equivalent coverage without evidence.** A check that covers a
  row names what it runs and what it proves; "covered by review" needs the
  review item that covers it.
- **Old consumers, cached clients and deploy order.** When the change touches a
  shared contract (the Integration Contract is triggered, or the `shared-contract`
  risk label or test-trigger tag applies), section 3b has a row for old
  consumers, cached clients and deploy order, or lists it under `Not applicable:`
  with the reason. Enforcement is the orchestrator-enforced 3b completeness rule
  above; no script checks it.
- **Status vocabulary:** `verified`, `partially verified`, `unverified`,
  `failed` (it ran and did not pass), `not applicable`, plus `planned` before
  PROVE runs. Update the status in RUN-STATE (`PROVE` event), never by editing
  the approved narrative. After approval a row may change to `not applicable`
  only with a recorded one-line reason.

**External checks.** Some checks need an environment the local run does not have:
Cloudflare edge configuration (WAF, bot and edge rate-limiting rules), edge TLS
and HSTS, DNS and email authentication (SPF, DKIM, DMARC), Access policies and
origin exposure, public preview URLs. Record them in 3b with `Runs when:
external — needs: <tooling and permission>`, preferring the earliest stage that
can verify them: a static review of the committed configuration
(`wrangler.toml`/`wrangler.jsonc`), `wrangler deploy --dry-run`, a staging
environment, then a read-only Cloudflare API check with a least-privilege token.
Use the existing `cloudflare`, `wrangler`, `workers-best-practices`,
`cloudflare-one` and `security-audit` skills where they apply. Run an applicable
external check automatically when its tooling and permission are available; ask
the owner only for a missing token or permission or a production-changing action,
and ask for a missing token or permission as a planning question before
`ExitPlanMode`.
A check that cannot run now is `unverified` with the reason, in its 3b row and
in the PROVE event, and is never reported as covered. A row whose "Runs when"
comes after PROVE runs before SHIP when its tooling and permission allow. At
release, an applicable security row whose status is anything other than
`verified` or `not applicable` (`planned`, `partially verified`, `unverified`, `failed`) is
an unresolved blocker, not an exception anyone can accept: it blocks SHIP until it is verified or shown not applicable
by evidence; no acceptance, the owner's included, waives it (BRD 7.4,
ASTF-133), and one that cannot be verified safely blocks only this ticket
([ship.md](ship.md)). A row
deferred to a later stage in an approved `stage-policy-v1` line on a
`config.stagePolicy` run is an open obligation instead ([ship.md](ship.md)); a
current-stage row is never deferred. Record
only the external checks the change touches. This is orchestrator-enforced; no
gate reads 3b yet.

## Contract convergence before debate

For a full-stack boundary, draft one Integration Contract and dispatch two
read-only checks concurrently while native Plan Mode is active:

- the **frontend consumer check** traces the screens/services that consume the
  shape and returns `ACCEPTED` or `CHANGE_REQUESTED` with path-backed evidence;
- the **backend provider check** traces the route/service/data constraints that
  produce the shape and returns the same bounded result.

They inspect the same draft; neither authors a competing contract and neither is
a human approver. Reconcile evidence-backed requests once and recheck only a side
whose contract surface changed. If the two sides still cannot accept one shape,
record the disagreement in Risks and use `WAIT_FOR_USER` for the missing product
decision. That answer is clarification, not approval of an unfinished plan.
After resolving it, send the
semantically complete plan to the selected counterpart for the broader debate.
If that debate changes the contract, refresh affected compatibility checks before
calling the revised plan converged.

The approved plan digest binds the plan-form contract. After approval, the first
candidate-writing node materializes or generates its source-of-truth artifact
and records that artifact's digest. Every producer and consumer worker receives
the same contract ID and digest.

## The execution DAG

`Depends on` is the scheduler; table order is presentation only. At any moment,
all nodes whose dependencies are complete form the ready set. Dispatch every
material ready node concurrently when its file ownership and exclusive resources
do not conflict. Do not hold a ready node for another node it does not depend on.

Use the project's own isolation (database slots, per-ticket stacks) and declare an exclusive resource only for something genuinely shared. Proof commands carry project-native defaults rather than requiring an environment variable with no fallback, but a default is acceptable only when it resolves to an isolated local target for THIS ticket (its own slot or stack); when a variable selects a shared database or service, require explicit configuration, and migrations or changes against a genuinely shared target use the exclusive-resource declaration.

Every file has one owner. Shared schema/generator outputs, lockfiles, route
registries and integration seams belong to the orchestrator unless the DAG names
one dedicated owner. A worker that discovers an unlisted dependency reports it;
it does not widen its ownership. If concurrency is unavailable, preserve the DAG,
run ready nodes serially and record the performance degradation and reason.

**Units are opt-in.** The bound engine DAG may tag nodes with `unit`, `checks`
(names of its `testCommands`) and `acceptance` (criterion ids listed in
`config.acceptanceIds`, which must then be the ticket's acceptance criteria, each
mapped to at least one node). Leave them out and the run is unchanged. When they
are present, a unit's checks must pass before another unit's nodes depending on it
start and before REVIEW; the rules are in
[units.md](units.md). Whether to
split a ticket into units is the planner's recorded judgment, approved with the plan.
Adding `config.unitReview: true` (also opt-in, and approved with the plan) makes each
unit need its own independent review before the final review
([units.md](units.md), Unit review).
New runs may set `config.auditRecord: true` to keep both reviewers' verdicts and timestamps (opt-in, off by default; see harness-internals.md).

**Base-drift recovery is the default.** `init` supplies `config.pinnedBase` (remote `origin` unless the DAG
names one) and `config.succession: { "version": 1 }` to a durable run that names its base branch in
`config.base`, so the supervisor recovers routine base drift itself: the ticket branch follows its moved
base, a successor generation renews RED, the proof and, after a review, the one fresh review, with no owner
RETRY and no new approval ([execution-harness.md](execution-harness.md), Routine base drift). The DAG only
has to say what cannot be guessed: a run whose nodes pin `redSpecs` (or a policy-2 run with a RED runner)
declares `config.redEnvironment: { "setup": [...] }` (the steps that prepare a checkout of the approved base
for RED; `[]` when none are needed), for example:

```json
"config": { "base": "main", "redEnvironment": { "setup": [ { "cmd": "npm", "args": ["ci"] } ] }, ... }
```

`preflight` and `wave.mjs one` refuse a new plan whose run follows its base (succession declared, or
supplied) but leaves `redEnvironment` out of a RED-capable DAG (`red_environment_required`, with the field
to add); `preflight` prints `base_drift_recovery` with the decision otherwise. `init` applies the same rule
only to a plan approved after `RECOVERY_DEFAULTS_CUTOFF`: one approved before it is never re-approved, and
is admitted exactly as before (its own base), recovery supplied only after. A run
init cannot supply recovery to (no `config.base`, a base that is not a branch name or names a
remote-tracking ref, a detached HEAD, a remote with several URLs or a push URL of another repository, a
base branch the remote lacks, a local base with local-only commits the ticket branch was cut from, an
approved RED-bearing run without `redEnvironment`, `config.durableRun:
false`, `config.repoIdentity`) starts as approved and keeps the older route: a moved merge base is the
owner's (archive and start a new run, or a RETRY), and a base that moved before publication parks the
ticket `base_drift_needs_succession`, naming the recorded reason (never published stale).

**Risk-evidence specs name their kind.** When a risk label requires a `*-spec` evidence kind
(`RISK_EVIDENCE` in `harness.mjs`; e.g. payments → `failure-path-spec`, `idempotency-spec`), the DAG node that
writes that spec lists it as a named `redSpecs` entry carrying the kind: `{ "file", "name", "kind" }`, one entry
per kind. Ship-ready credits a kind only to an accepted RED of such an entry; the worker brief states the kind each
spec must prove.

### Decomposition: split or not

Every plan records a **split/no-split rationale** in the template's
`Decomposition` line, and the human approves it with the plan. There is no
numeric size threshold: the planner judges. Changed lines, file counts and seam
counts are reported as signals, never as triggers. Weigh, and write down:

- **Independent boundaries.** Could a unit be built, checked and reviewed without
  reading another unit's code beyond a declared contract?
- **Shared contracts.** Name each contract the units share (schema, API shape,
  event, generated client) and which unit owns it.
- **Acceptance criteria per unit.** Which criteria each unit can prove on its own;
  criteria that only hold end to end belong to the final review and an
  integration node.
- **File ownership.** Every file has one owning unit; a file several units must
  write is a reason to merge them or to give it to an orchestrator node.
- **Expected size and risk.** Rough size, risk labels, and where review effort
  would concentrate.
- **Overhead vs value.** Each unit adds checks, a unit review (two reviewers when
  risky) and more re-checks; split only where that buys smaller, independent
  reviews.

Then decide:

- **One unit** (leave the unit fields out) for a small ticket or tightly coupled
  work where every change reads every other. The run is then exactly today's.
- **Split at contract seams and acceptance-criterion boundaries**: producer and
  consumer of an approved contract, or areas that each own their own criteria.
  Never split inside a tightly coupled module just to make units smaller.
- Units are opt-in through the DAG fields (`unit`, `checks`, `acceptance`,
  `config.acceptanceIds`, `config.unitRecheckCeiling`, `config.unitReview`);
  they are fixed at approval and never re-decomposed at run time.

When the plan chooses to split, read [units.md](units.md) before writing the DAG: it holds the `config.acceptanceIds` declaration, the `config.unitRecheckCeiling` expectation (a reported allowance, never a stop) and the known over-review cost.

### Full-stack: the frontend does not wait for the backend

What the frontend depends on is the **API contract — the request and response
shape — not the backend's implementation of it.** Pin the contract as its own
first node; frontend and backend then become ready together:

| ID | Owner | Step | Depends on | Exclusive resources |
|---|---|---|---|---|
| contract | orchestrator | Produce the artifact both sides compile or test against | — | generator outputs |
| backend | backend worker | Build the endpoint: handler, service, data access and provider tests | contract | backend-owned resources |
| frontend | frontend worker | Build the screen, client/service and consumer tests | contract | frontend-owned resources |
| integration | orchestrator | Verify contract digests, wire the real endpoint and test end to end | backend, frontend | local app + datastore |

**Step 1 must name an artifact, not an agreement.** "We agreed the shape" is not
something a compiler accepts:

- the repo **generates its client** from a committed schema (`openapi.json`, a
  `.proto`, a GraphQL SDL) → step 1 is *generate and commit that schema*;
- there is a **shared types package or DTO file** both sides import → that file;
- neither → the plan-bound shape plus a consumer fixture and provider conformance
  test; the frontend may hand-write a temporary adapter only when the repo permits
  it, and deletes it at the integration node.

Check for a generator before assuming the third case: a repo that generates *and*
forbids hand-written shapes — a conformance test, a lint rule — will reject the
temporary interface.

**Even then, usually only part of the frontend waits, and which part is a question
about this repo, not a category.** Blocking the whole frontend on a generated
client blocks more than the generator gates; assuming components and tests are
independent blocks less, because many codebases import the generated DTOs
directly. **Derive the split from the imports**: trace what actually consumes the
generated types and put only those files in the waiting group. Anything provably
clear of them starts immediately. If a file's dependency is unclear, it waits.

At the integration join, verify the materialized contract digest, generated
outputs, changed-path ownership, provider conformance and consumer conformance
before exercising the real endpoint. If the shape is *not* settled — the ticket
is vague, or it depends on a decision nobody has made — that is a *Risks* row or
`WAIT_FOR_USER`, not a parallelism problem. Building both halves against different
guesses is worse than serialising.

## Formatting rules that keep it readable

- **Section 1 is the approval surface.** A reader should be able to approve from
  sections 1–6 (what changes, scenarios and the test plan), plus any *rejected blocker* row in Appendix 7, in under a minute.
- **Plain words in the Step column** — "Build the login form", not "Instantiate
  the auth presentational component per NG-ARCH-03". Rule IDs belong in the
  contract, not here.
- **Real paths from this repo**, derived from the detected layout.
- **Tables, not paragraphs**, for sequence and risks — they make an empty risks
  table impossible to fake ("None found" must name what was checked).
- **Short beats complete.** A plan nobody reads gates nothing. A big ticket gets
  more rows, not more prose.

## The Design Contract

The contract governs **which files may be written**, so it must exist before any
code. It is distinct from the Integration Contract: the Integration Contract
governs behavior exchanged across a producer/consumer seam; the Design Contract
governs file ownership and rules. Branch first, then:

1. **Confirm the routing** still selects the same stack references now the plan
   is final.
2. **Load `code-quality` and those references** — load them, do not recall them.
3. **Run its Design Contract gate** (STEP 0B), deriving the file list from the
   approved execution DAG.

### Contract shapes

`code-quality` STEP 0B owns every shape: `stack-angular.md` (file, MVVM role),
`stack-backend.md` (unit, layer, security tier), and, for code with no stack
reference (React, Vue, Svelte, Go, Rust, Java, C#), the shape below. That last
shape is not a degradation; it is the contract for those stacks.

```
file path | why it exists (the build-sequence step) | its role in this repo's
own architecture | the rules in force for that role
```

Roles come from the repo's actual layout, not from a framework this skill
prefers. The rules in force are every `[NN]` rule, plus the universal core,
plus whatever the repo's own conventions document requires.

### Full-stack: one contract, composed coverage

A full-stack ticket composes the frontend's coverage (`stack-angular.md` only when
the frontend is Angular; otherwise the core and the no-stack-reference shape above)
with the backend's `stack-backend.md`, and produces **one** contract and
**one** rule pass — never two uncoordinated halves. Their schemas differ, so
compose rather than concatenate: **one table, one row per file, each row carrying
the role vocabulary of the side that owns it.** A file appears exactly once. Two
tables mean two half-reviews, and a rule that fell between them is invisible.

Run the frontend and backend row proposals concurrently, each read-only against
the approved execution DAG with its own coverage. The orchestrator owns
shared seam files, resolves duplicate ownership, and composes the proposals into
the one Design Contract before any implementation worker starts. A proposal may
flag a missing path; it may not expand the approved plan or write candidate files.

**The approved plan is a guide to the objective, not a cage (BRD 7.2).** After approval the plan
narrative, START, the DAG and their digests are never edited. A necessary technical change found
during BUILD (a file outside a node's writes, a replaced approach, corrective work the plan omitted)
is recorded as a technical deviation in engine state (`run-engine.mjs deviate`,
[execution-harness.md](execution-harness.md)): bound to the approved objective, a trusted actor class
and the candidate, inside the Design Contract from then on, and reviewed with a mandatory
purpose-vs-objective row in the combined candidate ([review.md](review.md)). Only a change of the
approved business objective needs a new approval through `ExitPlanMode`.

### The parity metadata

Record `ui_required` and `owned_screens` in the plan's header. `ui_required` is
`contract-owns-a-screen OR diff-touches-the-view-layer`; the first half is known
now, the second is recomputed at the freeze because it cannot be known before
implementation.

**`reference: null` is a human decision made at plan time, never a gate-time
convenience.** It needs the `reference_search` block — where you looked at the
pinned SHA, how, and what you found, so "no reference exists" is reproducible
rather than asserted — and a **named human approver** recorded in the plan the
user approved. CI validates the approver, the date and the search evidence, and
fails closed without them.

**A screen with no reference gets a sketch in the plan.** For each approved
no-reference screen, include an ASCII layout in the plan artifact and the approval
message, showing labels, columns, actions and relevant states. Explicit approval
makes it an acceptance criterion, subject to the pinned design system. Literal
reference parity remains `NOT_APPLICABLE` unless a committed reference is obtained
before implementation. An unsketched screen redesigned after review costs a full
repair cycle.

**Missing, unparseable or internally inconsistent metadata fails closed** to
`ui_required: true` with no artifact, which is a FAIL.

## The plan constrains the contract

A file the contract needs but the plan lacks, found while writing the plan, is
added before approval. Found after START, necessary technical work inside the
approved business objective is a recorded deviation (`run-engine.mjs deviate`,
BRD 7.1, 7.2) and needs no re-approval; only a change of the approved objective is a
**material divergence** that goes back through plan mode.

**The scope contract.** The Files touched column is explanation for the approver and is read by no script; the fenced `scope-contract` block is the authoritative scope.
Generate it rather than typing it: `node scripts/check-pr-scope.mjs contract
--mode engine --dag <dag.json> --supporting tests` (planned is the DAG write set). It
prints the three-line block. Every run is Engine-supervised, so a new plan carries an
engine-mode contract only: `contract` and `lint` refuse a manual-mode
block (`manual_mode_retired`). A run approved earlier with a manual-mode block is still
verified by `check` and keeps its evidence.

The rules, which `lint --plan` checks before approval and `check` re-checks on the
approved file, the RUN-STATE body included:

- exactly one block, at column 0, before RUN-STATE, with a blank line directly
  before and after it (the START digest binds the whole narrative, so the block
  is never restated as a second hash);
- no other fenced code block anywhere in the plan (examples go in 4-space
  indented code or inline code), and no run of three backticks or tildes before
  the block;
- the name `scope-contract` appears nowhere else, paths included;
- front matter (a first line starting with `---` or `+++`) closes with the same
  token before the block, with no `...` line; no `$$` before the block; an HTML
  block such as `<script>`, `<!--` or `<![CDATA[` opened before the block ends
  before it;
- no control character other than TAB and line ends, no lone CR and no BOM
  anywhere; CRLF line ends are accepted;
- a plan with the earlier bare `scope-contract:` line, or with no block, is
  refused (`scope_contract_missing`) and needs a new plan version re-approved
  through `ExitPlanMode`; it is never converted silently.

Every entry is a repository path with no trailing slash that covers itself and
everything below it. `planned` is the DAG write set (globs as the
DAG carries them). `supporting` entries end in
`tests`, `test`, `__tests__`, `spec`, `e2e`, `fixtures`, `__fixtures__` or `docs`
and never overlap a planned entry (checked segment by segment, globs included); a
file under one counts as supporting only when it is a plain, non-executable file
(git mode not 100755, no `#!` first line), not a manifest or lockfile, and under
`docs` only documentation or an asset (md, mdx, markdown, txt, rst, adoc, png,
jpg, jpeg, gif, svg, webp, ico, pdf, csv). Under a tests-class entry any other
plain file counts as supporting by design and is listed for the reviewer.
Supporting paths are outside the Design Contract: on an engine run with security
policy 2 the engine's reassess reports them as out-of-plan paths (REAPPROVAL), so
put a test directory that will change into the DAG writes. Entries are printable ASCII
without `` ` ``, `|`, `"`, `<`, `>` or `&`.

**Approval of the scope (owner policy, qualified surface).** Scope approval is valid only from a native ExitPlanMode approval given on a qualified approval surface: a surface that shows the complete, untruncated plan and does not let raw HTML or Markdown extensions hide or run content. Qualified surfaces: the Claude Code terminal, Claude Desktop, and Plannotator's Approve action. Plannotator is a view and approve layer over the same native ExitPlanMode result: its Deny returns feedback and a revised plan needs a fresh approval. Merely viewing or rendering a plan is never approval; chat text and AskUserQuestion are never approval. Editing the plan after START voids it through the START digest binding (`approval_mismatch`). Known accepted residual: an agent-written START, an auto-approving hook, or a local request to an approval UI endpoint (e.g. Plannotator `/api/approve`, no token or origin check in the installed build) cannot be detected by the engine; the owner accepted this for the current local workflow; `approval_surface` is audit metadata only, never evidence.
The bytes the owner approves are the plan text: the technical Appendix, with the `scope-contract` block and the `debate-dispositions-v1:` line, is part of the plan itself, not only of chat, so a surface that shows only the plan shows them, and the START digest binds all of it. Browser, GitHub and editor previews are never valid approval surfaces. No check proves what the owner saw or authorizes execution: native ExitPlanMode approval remains mandatory. If the approval was not a native ExitPlanMode approval on a qualified surface,
fail closed and report exactly `scope approval NOT verified: the approval was not a native ExitPlanMode approval on a qualified approval surface; do not build`, never a verified
approval. Raw HTML in a plan is no longer refused by `check-pr-scope.mjs`: a
viewer that lets it hide or run content does not qualify, by this policy, not by code. The mode is part of the approved text: a run whose engine init failed
stays an engine run and goes to autonomous recovery; it never moves to a manual run.
