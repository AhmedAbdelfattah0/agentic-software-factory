---
name: ship-ticket
description: |
  Implement a Jira, Azure DevOps, GitHub, Markdown or directly requested ticket end-to-end on the stack already present
  in the repository. Fetch and triage the task specification, obtain human
  approval for a repo-grounded plan, build on a ticket branch, run the repository's
  own checks and applicable security/UI proof, perform a bounded independent
  review, then create one commit and PR, and close the ticket only after its PR
  is merged and any required deployment is verified, never on green CI alone. A
  Markdown document or direct request has no ticket to close.

  Takes one ticket key, work item ID, issue number or URL, a Markdown task
  document, or a direct request. Trigger for /ship-ticket,
  /ship.ticket, "ship ticket", "implement ticket", "build ticket", "ship work
  item", or an implementation request containing a Jira key, an Azure DevOps work
  item or GitHub issue identifier.
---

# /ship-ticket — implement one ticket end-to-end

The argument is a ticket key, work item ID, issue number or URL, a Markdown
document, or a direct request ([references/understand.md](references/understand.md)
"Task sources"). Resolve the source and
repository from the user's environment; never hardcode a cloud ID, site,
organization, project, host, framework, test runner or migration tool.

## Conversation and continuation

Use plain language with internal identifiers as citations:

```text
✅ The new endpoint rejected a cross-tenant request [VAPT-API-02].
❌ VAPT-API-02 | PASS
```

Announce each phase once, in one sentence. A phase announcement, tool result,
review finding, fallback notice or other progress report is never a reason to end
the turn.

**Continuation invariant:** after any non-terminal status message, immediately
execute the recorded next action in the same turn. Resume automatically after a
tool or delegated task returns. End the assistant turn only in one of these states:

| State | Meaning | End the turn? |
|---|---|---|
| **CONTINUE** | the next in-scope action is known | no |
| **AUTO_FIX** | a bounded in-scope defect can be repaired under the current contract | no |
| **WAIT_FOR_USER** | human approval, authority, product choice or unavailable required capability is needed | yes, with one precise request |
| **FAIL** | the bounded execution ended unshipped | yes, with evidence and what remains |
| **COMPLETE** | PR and CI succeeded and the tracker action the delivery obligations permit was applied ([references/ship.md](references/ship.md) "Complete the tracker item") | yes |

The turn may also end while waiting on a background command the host tracks and will resume on exit, provided the next action is recorded; that is the CONTINUE row under that condition, not a new state.

Do not ask whether to continue work the approved plan already authorizes. A
recoverable infrastructure or handshake timeout, or an optional companion
failure, invokes its fallback and continues; duration alone is never a failure
and never reroutes the second opinion. Reporting the degradation is not a pause.

**The approved plan is scoped authorization.** It authorizes that ticket's (or
that batch's) approved scope only, never later tickets and never permanently.
After the native approval, run implementation, tests, review, repair,
verification and PR preparation without routine questions. For a routine
decision inside the approved scope, apply the recommended default and record it
in the current phase's next execution event in RUN-STATE (for BUILD, the PROVE
event); a minor complementary change inside the Design Contract
that the ticket needs to be complete is allowed and recorded the same way. Stop
with **WAIT_FOR_USER** only for the cases listed in "When execution may yield":
a change of the approved business objective (a necessary technical deviation inside it is
recorded with `run-engine.mjs deviate` and continues), a security or assurance
exception, a destructive action, an unresolved blocker, or a decision that needs
explicit owner authority.

## Measurement

Load [references/observability.md](references/observability.md) at workflow start.
Before the first tracker/repository read, create one run ID and start the workflow
and UNDERSTAND timers with the bundled `scripts/run-log.mjs` helper, and time PLAN.
From Engine init on, the Engine and the supervisor record their own metrics in the same
log (stage and delivery durations, model calls and tokens, gate calls, review verdicts,
repairs): never call `run-log` for work they run. Time only an expensive activity you
run yourself. Metrics never gate, budget or admit anything.

Immediately before a legitimate `WAIT_FOR_USER`, start a wait interval; end it as
the first action after resuming. An old open phase with no open wait warrants
checking transcript and log integrity; it alone cannot prove an agent stop. The log lives in the
target repository's Git metadata and never changes candidate identity.

Telemetry is best effort. A missing or failed logger is a declared degradation
and execution continues; measurement must never become a new blocker.

## Lifecycle

| Phase | Outcome |
|---|---|
| **UNDERSTAND** | full tracker specification, startable ticket, detected stack and commands, pinned UI design, review capability preflight |
| **PLAN** | one native-approved, complete plan (debated with the counterpart by default: the reciprocal Planning Debate, except a recorded explicit low-complexity STANDARD task, see [review](references/review.md) "Risk-proportional review") and Design Contract |
| **BUILD** | implementation and tests on the ticket branch |
| **PROVE** | green task-specific proof commands (the ticket's acceptance and RED/GREEN checks, and the checks its affected surface or risk requires), applicable static/runtime security evidence, truthful docs and UI evidence; project-wide verification is the project's CI (see PROVE) |
| **REVIEW** | one bounded independent semantic review workflow, internally partitioned only for a material full-stack diff, plus one mandatory second opinion (Codex, else Fable); one bounded challenge exchange on findings only one reviewer reported, before repair; at most one repair and targeted confirmation |
| **SHIP** | one commit, one push, one PR, green CI and the permitted tracker action (completed only after merge and any required deployment) |

Phases are ordered, but independent work inside every phase is dependency-driven
and concurrent by default. At each scheduling point, dispatch every material
ready node that has disjoint writes and no shared mutable runtime resource. Do
not wait for an unrelated slow node. Serial execution needs a named dependency,
write collision, exclusive resource that cannot be duplicated, or unavailable
concurrency capability.

Load a phase reference only when entering that phase:

| Entering | Load |
|---|---|
| Workflow start | [references/observability.md](references/observability.md) |
| UNDERSTAND | [references/understand.md](references/understand.md) and [references/cross-model.md](references/cross-model.md) (load it once; PLAN and REVIEW reuse it, reloading only if it is no longer in context) |
| PLAN | [references/plan.md](references/plan.md) |
| BUILD | this spine and [references/brief.md](references/brief.md) |
| PROVE | [references/prove.md](references/prove.md) |
| PROVE when the plan opts into test kinds | [references/test-kinds.md](references/test-kinds.md) |
| PROVE with UI | [references/design-parity.md](references/design-parity.md) |
| REVIEW | [references/review.md](references/review.md); [references/cross-model.md](references/cross-model.md) only if it is not in context |
| PLAN, PROVE or REVIEW of security-relevant work | [references/security-risk.md](references/security-risk.md) |
| SHIP | [references/ship.md](references/ship.md) |
| PLAN when the plan chooses SPLIT | [references/units.md](references/units.md) |
| BUILD, PROVE or REVIEW when any DAG node has `unit` | [references/units.md](references/units.md) |
| On demand, when the operator card names it | [references/harness-internals.md](references/harness-internals.md) |

For a sprint or board link, or an explicit ticket list for an extended run, also load [references/sprint.md](references/sprint.md).

## Execution harness (outside PLAN)

Bundled Node helpers turn the orchestration rules below into checks at the
process boundary: `scripts/harness.mjs` (wave schedule by width and conflicts, model
tiers), `scripts/carrier.mjs` (approved, subscription-safe writer dispatch with
ownership checks and provider-reported usage), `scripts/usage.mjs` and
`scripts/docker-lifecycle.mjs` (label-owned containers only). On top of them,
`scripts/run-engine.mjs` drives the approved DAG and keeps durable, resumable
state, and `scripts/gate.mjs` verifies the RED, review and ship-ready gates.
Read [references/execution-harness.md](references/execution-harness.md) before BUILD.
**A run keeps its Factory version (ASTF-131).** `run-engine.mjs init` pins a copy of this skill for the run. Every later
command of that run, in every script, runs from the pinned copy, even after an `update`: the scripts hand a pinned run
over to it themselves, and installed code refuses to act on it. Right after `init`, and on every resume, run
`run-engine.mjs runtime --repo <dir> --ticket <key> --run-id <id>` and read this skill's references from its `skill_dir`.
The scheduler and carrier refuse PLAN (the usage and Docker helpers take no
phase; never call them during PLAN), and the carrier refuses REVIEW (it dispatches BUILD, PROVE, SHIP and REPAIR writers). An *unavailable*
helper (no Node, missing file, unsupported provider) is a declared degradation.
A *safety refusal* is not: missing approval evidence returns to approval,
unproven subscription billing is **WAIT_FOR_USER** for the user's billing
decision, and an ownership violation fails that node into bounded repair.

**Before HEAVY work** (full suites, builds, mutation runs) start it through
`node <SHIP_TICKET_SKILL>/scripts/host-admit.mjs run --class heavy [--resource <path>:R|W]... -- <command>` (an engine command,
`run -- node .../run-engine.mjs drive ...`, derives its own class and weight), which records a claim in the shared
host claim store before the command starts. **There is no host admission (ASTF-129):** nothing samples the host, and
memory pressure, load, swap, CPU count, memory estimates and host-derived heavy slots never hold or delay work (slot
counts are only ever agreed ones: `config.width`, a hand-run schedule's `maxConcurrency`, and under the supervisor the
wave's `heavy_slots` ticket slots). A claim waits
(exit 75, nothing started) only for a conflicting resource claim (R/W or W/W on the same resource, an unreadable or
unproven holder included), a duplicate op id, or a claimer whose identity cannot be recorded. On Windows `run` prints
`platform_unsupported` (exit 2): host claims need POSIX process groups. Details in execution-harness.md.

## Dependency-driven orchestration

Treat each phase as a directed acyclic graph, not a prose checklist. A node is
ready when all of its declared inputs exist. Two ready nodes run concurrently
when:

- their owned write paths do not overlap;
- neither can change an input the other is reading;
- they do not share an exclusive port, datastore, fixture set, generator output,
  lockfile, cache/output directory, or other mutable resource;
- the available carrier can isolate their permissions and return results.

A shared resource is a reason to isolate, never a reason to queue. When ready
nodes — or parallel tickets in one wave — collide only on a resource that can be
duplicated (a local database stack, a port, a fixture set, a cache or output
directory), give each one its own instance: uniquely named, created for that
run, and torn down on exit including failure. Then run them concurrently.
Serialize only on a true dependency (overlapping write paths, a shared contract,
merge order on overlapping code) or a resource that genuinely cannot be
duplicated, and record which. If the isolation tooling does not exist yet,
building it is the top-priority node and it must not wait behind the bottleneck
it removes.

When two or more material nodes satisfy those conditions and subagents or a
workflow fan-out are available, dispatch them together. A missing concurrency
carrier is a recorded performance degradation: run the same DAG serially and
continue; never use **WAIT_FOR_USER** merely because parallel execution is
unavailable.

Assign a fresh stable `parallel_group` ID to each dispatch wave and never reuse
an ID within the same run. Activities in one wave share its ID; a later ready
set gets a new ID even when it uses the same worker names.

Every writing subagent receives an ownership packet: approved plan and contract
IDs, owned paths, forbidden shared paths, dependencies, required tests, exclusive
resources and completion schema. Tell it that other workers are active, that it
must not revert their work, and that it must stop and report rather than edit
outside ownership. Workers do not commit or switch branches (one shared worktree
and index), change an approved integration contract, or stop or drop a service
another ticket uses. They install dependencies and run the tests they need.
The orchestrator owns shared seams, barriers, reconciliation and Git operations.

### Never wait on a notification alone

A completion message can be lost (host sleep, a stopped sub-worker, an
interrupted handback), and a host task list can keep showing "Running" after the
process ended. Neither is evidence. Continuation comes from the process's actual
exit, its durable result and the Engine's record. This adds no yield condition:
the turn still ends only in the states of the continuation table.

- **The Engine's work needs no watcher.** `supervisor.mjs run` reads each
  operation's process, result and engine record itself. If it ended, was killed or
  you cannot tell, run it again: a second `run` beside a live one only reports
  `busy`, a finished operation is collected from its result, and nothing is
  repeated. Never write a marker, a polling loop or a `sleep` watcher around it.
  A hold that has lasted a day does not end `run`: it writes one `long_hold` line
  per ticket to stderr and keeps retrying. Report that hold; the operation it names
  (`op_id`) has the recorded output that says why.
  An external wait (CI queued or in progress, a provider, a lock, the remote)
  never ends `run`. After 30 minutes in which a ticket's results did not change (a
  live process or a retry is not a result) it writes one `persistent_wait` line:
  the cause, what is already being retried and the next action. Report it and let
  `run` continue; act only on an external cause the user can clear. `status` shows
  it too. Check a background `run` for these lines: nothing wakes you for them.
  An agent or engine operation that ends has its own leftover processes ended; a
  deploy, publication or merge child's are only named.
  Its answer names what is left: `stalled` with each ticket's blocker, or
  `unsettled` (a leftover process group that stopped moving and left no usable
  result; it is not signalled and the operation is not replayed). Report any
  `leftover_processes` it names; do not say nothing is stuck while one is listed.
- **Relay the Factory's own reports; never compose or re-derive them.** `run`
  writes plain-language blocks to stderr (a status about every 15 minutes,
  significant events, and each task's outcome once) and returns `final_outcomes`
  (and `summary` for a batch) in its result. Relay only the outcomes its
  `new_outcomes` lists (and the summary only when `summary_new`): the others were
  announced before. A resumed session
  that never showed a task's outcome (the earlier one was interrupted) takes it
  from `final_outcomes`. When a task ends, give its outcome
  first, before any technical detail, in the user's language, keeping the headline
  (`DONE & SHIPPED`, `READY - AWAITING OWNER ...`, `NOT DONE ...`), the facts, every
  `unknown` and the action unchanged. For "status?" run
  `supervisor.mjs status --wave <manifest> --format text`. After `tracker_due`,
  close the item, run `tracker-done`, then `run` again: that run says the outcome.
- **A delegate you started yourself** (research, a planning debate, any task
  outside the Engine) is collected from its process exit and the result it was
  asked to produce (the relay's result file, the returned schema). Run it as a
  command whose own exit is the completion; do not wait for a marker string.
- **Never wait for expected output text.** An `until grep …; do sleep …; done`
  loop never ends when the command prints something else (`ok`, not `ok 1`) or
  dies before its summary. Wait for the process to exit, then read its exit status
  and output; missing output is a failed or missing result, not a reason to keep
  waiting. Any other wait you write ends by itself when that process is gone.
- **Waiters are yours to stop.** A delegate stops the background commands and
  loops it started before it reports (say so in its brief). Before you report
  nothing is stuck, or finish, look at the actual background tasks and processes,
  not at memory of them, and stop the ones you can identify as this run's
  (`TaskStop` on Claude Code). Never stop one you cannot identify.
- **On any re-invocation or "status?", check before answering.** Check the process
  and read the result. A process that ended without a valid result is a missing
  result: use that phase's bounded recovery. A result lets you *collect*; the
  phase advances only when it passes its normal exit conditions (the REVIEW schema
  and PASS rules in [references/review.md](references/review.md), or the PROVE
  gate rules). A result from another dispatch, execution or candidate is ignored.
  Stop only waiters you started and can identify.
- **The host's wake-up is not guaranteed.** The Factory cannot wake an idle
  session whose completion notification was lost; the work and its record are
  safe, and the next invocation collects them. Say so; never claim otherwise.
- **Inactivity is a diagnostic, not proof of death.** Read-only reviewers and
  long tests may not write anything. Before replacing a worker, check its
  carrier/process status and verify the old worker has stopped (cancellation:
  never a second writer beside a live one; this is not a time rule), and keep
  REVIEW's recovery budget and reviewer-independence rules. The builder never
  takes over a review.
- **Execution duration is passive telemetry** (owner decision D10). No planning,
  building, testing, reviewing, repair or second-opinion work is stopped, failed
  or replaced because it ran longer than estimated: estimates and actual
  durations are recorded, never enforced, and need no warning or approval. Only
  infrastructure timeouts stay (lock acquisition, connection and handshake
  failures, short git/ps reads). A slow attempt and a hung one cannot be told
  apart; a hung one keeps waiting until the owner ends it (accepted limitation).
- A reply of "still running" is valid only after the process was just checked and
  is alive.

## Invariants

- The specification comes from the task's source (tracker, Markdown document or
  the user's request), including acceptance criteria,
  comments, parents and attachments. Never reconstruct it from code.
- A human approves the plan before implementation. A model critique is advice,
  not approval.
- Branch before the first repository write, including the plan artifact. Never
  implement on the default branch.
- The approved Design Contract names the files expected to change. Another path that
  is necessary technical work inside the approved objective is a recorded deviation
  (`run-engine.mjs deviate`), not a re-approval. Only a change of the approved
  business objective requires it: re-enter Plan Mode and present the revised plan with `ExitPlanMode` (Resume, changed plan).
- Apply repository and code-quality rules while writing. REVIEW verifies work; it
  is not where routine engineering begins.
- Never ship a feature switched off. A flag, env var or rollout fence that gates
  the ticket's feature must default to on in every environment the human tests
  in, unless the human explicitly asked for it to be off. If a fence seems
  necessary, ask during PLAN; never add one silently. SHIP checks the diff for
  any new or changed `false`/disabled feature switch and blocks on it, unless
  the human asked for that switch to be off (record the request in the plan).
- Coverage is applicability-driven. Every ticket checks every applicable rule,
  screen and trust boundary, and every ticket owed two reviews gets the mandatory second opinion
  (Codex in a fresh session when available and within quota; otherwise a fresh
  Fable session, recorded as a same-provider independent review; CodeRabbit is
  optional extra coverage, never required; leave `config.unitReview` off when
  Codex is unavailable, see [references/units.md](references/units.md)) — a
  second opinion, not a second rule catalogue.
- Runtime attacks target only a local disposable instance. Never production or
  shared staging.
- Provision, test and clean up through the repository's own commands (its
  database-slot, test and teardown scripts). When a temporary directory is needed, create it with `mktemp -d` and
  remove only what you created; never `rm -rf` a path built from variables.
- One ticket produces one branch and one PR, with no
  exception: a batch of N tickets is N branches and N PRs.
- Preserve user work. Never reset, stash, overwrite or delete unrelated changes.
- After REVIEW passes, candidate bytes do not change. The execution record and
  predeclared session-log entry may be appended before the commit because they are
  excluded from the reviewed candidate identity.

## Preflight the review before building

Determine these during UNDERSTAND and record them in the plan:

- a primary reviewer independent from the builder is available;
- whether **STANDARD** or **ELEVATED** applies;
- host identity, the PLAN counterpart and the REVIEW second-opinion route
  (Codex, else Fable), following [references/cross-model.md](references/cross-model.md);
- whether Codex is available and within quota, and whether Fable is available;
- whether the orchestrator can run that mandatory second opinion concurrently
  with the primary review;
- the available concurrent worker width and whether the carrier safely supports
  simultaneous disjoint writes in the target worktree;
- the primary, second-opinion and confirmation duration estimates (recorded
  only; no deadline is required); the second opinion needs only a verified
  cancellation route (a launch precondition, not a time rule).

**ELEVATED** applies to auth, authorization, tenancy, billing, payments, secrets,
migrations, schemas, public APIs or events, shared contracts/components, unusually
broad cross-subsystem changes, or an explicit repository/user requirement. Breadth is not
severity (BRD 4.1): the script never raises severity from breadth, it raises **complexity**;
your own judgement may still select ELEVATED review for a broad change until the
complexity-driven review treatment lands (ASTF-139). The
preflight may also select it when the reviewed scope has a material, explicitly
recorded uncertainty.

A structural path floor and the task classification are recorded for EVERY plan. Run `risk-floor.mjs check` (with `--complexity`)
and record its strict record line plus `classification: complexity=<low|medium|high>`, also when the repository declares no
`.ship-ticket/risk-paths.json` (the line then reads `declaration=none`): the Engine classifies every task from these lines, a plan
without them gets the full review treatment (a planning debate and two independent reviews), and only an explicit low complexity with
STANDARD severity, with a DAG that has no risk label, no high-complexity node and no control pair, gets one independent review and no routine debate. Test kinds (the plan's test-kinds tag line, or a repository
test-kinds declaration file under `.ship-ticket/` at base; both are named in `references/test-kinds.md`) need the same record. The
repository declares its
sensitive paths in `.ship-ticket/risk-paths.json` (read from the base commit; see
[references/risk-paths.example.json](references/risk-paths.example.json); a pattern also covers
everything below a match). `node scripts/risk-floor.mjs check --base <c> --planned-paths <json>
--claimed <profile> --ai <profile>` computes the floor from the planned paths, and `reassess
--base <c> --head <c|WORKTREE> --recorded-line <file|-> ...` recomputes it from the ACTUAL changed
paths (base to HEAD, staged, unstaged and untracked; git-ignored untracked files are outside release
scope, and a force-added one appears in the index/HEAD diffs) before release. `--recorded-line` is a file or stdin holding the plan's `risk_floor:` record line
(the `check` line; paste it from the plan header; `risk_reassess:` lines are ignored). Pin `--base`
from the plan/run state: `reassess` refuses a base different from the recorded line, and the
recorded claim, assessment and final also count, so it can never return less than the plan said.
The recorded line is not authenticated until the driver slice. Planned directories and wildcards are
treated conservatively (a directory-like entry floors if a declared glob may match below it);
a dotted directory name without a trailing `/` is read as a file, which `reassess` catches later.
The final profile is never lower than the floor, the recorded claim or your own
semantic assessment (your assessment owns business impact, indirect dependencies and architecture).
A floor only raises, and a path that matches nothing is not evidence of low risk. A repository that
declares no paths gets no structural protection (`no_risk_paths_declared`); your assessment is then
the only protection and is still recorded. A change to the declaration itself is ELEVATED. Missing or
untrustworthy inputs mean ELEVATED. Record the `record_line` in the plan header. It is advisory
unless the run is bound with the opt-in test-kinds policy, where the engine reassesses it
(`engine-gates.mjs`); otherwise you run it and record the line.
Text/keyword matching was evaluated and dropped; a measured corpus experiment is deferred.

**Classify on two independent dimensions before planning (BRD 4.1–4.3).** Severity is the
profile above (STANDARD or ELEVATED: impact of a wrong implementation). Complexity is
`low|medium|high` (difficulty to understand, build, test and review); pass your own
assessment as `--complexity` to `check` and `reassess` (omitted means medium). The script
raises complexity to `high` when the changed paths span four or more top-level areas
(`broad_change`); that is a raise-only fact, never the sole basis, and it never raises
severity. Both come back as `classification: {complexity, severity}`. Record
`classification: complexity=<level>` as one extra plan line next to the `risk_floor:` line;
`reassess` reads it (paste it with the `risk_floor:` line into `--recorded-line`; the Engine passes it itself and persists the raised values), never lowers either dimension, and reports `reclassified` when a
dimension rose. A raise is automatic: it needs no approval, it changes routing (a node's
`severity` ELEVATED routes to the strong tier, see `harness.mjs routeModel`; on a run bound with the opt-in test-kinds policy the Engine persists the classification and routes every dispatch on it, elsewhere the risk floor stays advisory and so does this routing) and the
verification the new classes require, and it never widens the approved scope (the scope and
Design Contract gates still refuse that). No mandatory gate changes at any level.

If the independent primary route is absent, follow the capability procedure in
the review reference before REVIEW begins. Missing Codex falls back to a fresh Fable session; if neither can run, use
**WAIT_FOR_USER** — the second opinion is mandatory. Missing concurrency only
serializes the two reviews. Before the first ticket of an extended run starts, verify that permissions are pre-granted and, when any task owes two reviews (everything except an explicit low-complexity STANDARD task, ASTF-139), that a second reviewer can run (Codex, else the owner-authorized Fable exception, counted as telemetry); otherwise do not start.

## Security sensitivity

Read an explicit ticket marker, then independently classify the change. Auth,
multi-tenancy, billing, payments, money and secrets are security-sensitive regardless of
labels. Record the result in the plan.

Security-sensitive work:

- is **ELEVATED**;
- starts with a failing test proving the secure behavior, recorded as a `RED`
  event before any production path is written (see BUILD);
- runs the same applicability-driven attack inventory as any other trust-boundary
  change;
- requires explicit attack and security outcomes from the primary reviewer.

The label does not invent attack classes or replace static/runtime evidence.
Which attack classes apply comes from the `vapt` control catalog, selected and
reassessed as [references/security-risk.md](references/security-risk.md) describes;
the profile, routing and labels above stay as written here.

## Rules and deviations

Load `code-quality` and the routed stack reference (`stack-angular.md`,
`stack-backend.md`, or both) rather than recalling them. A rule claim cites a
stable rule ID.

| Tier | Override |
|---|---|
| **[NN]** | only an explicit recorded user waiver |
| **[ARCH]** | a project-wide instruction or `code-quality`'s established-architecture test (STEP 0) |
| **[D]** | a project instruction or demonstrated repository convention |

Parity is not a code rule. A deviation from a pinned UI reference needs a named
human approver.

## Bounded repair

PROVE and REVIEW have separate limits:

- **Corrective iteration (PROVE and any gate failure).** The Factory owns routine
  correction inside the approved scope. It collects ALL failures from the full
  proof chain first, fixes them in one consolidated batch, reruns the chain, and
keeps correcting while each round makes progress. Progress means strictly FEWER
  failures, or a failure set not seen in an earlier round; an oscillation
  (A, then B, then A again) is not progress. It stops and returns to the owner when
  two consecutive rounds show no progress,
  or the fix would change the approved business objective (requirements, product
  behaviour), security guarantees or an owner-reserved decision. A necessary
  technical deviation inside the objective (a file outside the write set, a
  replaced approach, corrective work the plan omitted) is not a scope stop: it is
  recorded with `run-engine.mjs deviate` and the work continues (BRD 7.2; see
  [references/execution-harness.md](references/execution-harness.md)). Token usage never gates anything: `config.budget` is
  an optional estimate recorded as passive telemetry, and usage over it (by any
  amount) never stops, warns, re-plans or returns to the owner
  ([references/execution-harness.md](references/execution-harness.md) "Token
  telemetry"). The total number of corrective rounds is counted and reported, never a
  stop (D11: counters are telemetry). No signature
  bookkeeping, no notes file and no per-class caps apply; these are instructions,
  not engine checks.
- REVIEW applies one consolidated candidate repair batch, then one targeted
  confirmation of it by an independent reviewer that built nothing (engine-enforced:
  one confirmation per repair, on the candidate that repair produced). A failed
  confirmation opens the next finding-bound repair over the original write set
  inside the same review execution while no finding has failed one approach three
  times; at the third occurrence no repair opens and the RCA with a changed
  approach comes first (ASTF-215, BRD 12.8-12.10). No count of repairs stops it. A
  new original review after a review FAIL that stays inside the approved scope is
  a Factory `RETRY` under the corrective-iteration rule, with the root-cause
  assessment written first ([references/review.md](references/review.md)); its `authorized_by` is `factory:<detail>`
  (ASTF-133: `owner` or `factory`, optionally `:<detail>`; any other label authorizes nothing; the engine accepts a factory RETRY as routine recovery (probe P4 drift, security remediation, an overflow FAIL) and refuses one that would re-review work that already FAILed (change the work first); no class waives a requirement, BRD 7.4).
  An overflow FAIL (`review_terminal`) is routine recovery: change the work, then a factory `RETRY`. Since ASTF-134
  (PO 2026-12-03) in-scope security remediation is the Factory's too: a FAIL carrying a security finding is repaired and
  confirmed like any other, a failed confirmation of it gets factory corrective work (on a supervised run a factory deviation that authorizes the next original review, ASTF-216 E2; otherwise a factory `RETRY` on changed work), and an additional control
  is an additive `SECURITY_ADDENDUM` (factory class) or, in a supervised run, a factory deviation carrying `controls`
  (builders declare new boundaries in their report; [references/security-risk.md](references/security-risk.md) section 7a). A waiver or removal of a control is never accepted from anyone
  (BRD 7.4). A moved base is the Factory's to recover (rebase then factory `RETRY`, or the ASTF-135 base generation on a succession run), never an owner stop; an
  in-scope post-freeze drift `RETRY` is already the Factory's (`factory:bounded-retry`, probe P4).

Read-only checks and execution-record appends do not spend either limit. A Design
Contract expansion is never counted as a repair: inside the approved objective it is
a recorded deviation; a change of the objective is **WAIT_FOR_USER** for the
re-approval through `ExitPlanMode` (Resume, changed plan).

These limits apply per ticket and REVIEW execution, including multi-ticket
orchestration. A `RETRY` follows Resume. The finite sequence is:

| Check | Runs | Re-runs only when |
|---|---|---|
| Task-specific checks | the commands the ticket's acceptance, risk and affected surface require, in PROVE, before REVIEW | after a consolidated repair, rerun commands whose direct or transitive inputs changed; reuse unchanged evidence |
| Scope selection | derive affected checks from repository commands and dependency relationships | include shared libraries, config, dependencies/lockfiles, tests/fixtures, generators and base/rebase changes; UI/docs labels alone do not establish scope; if scope cannot be established, widen the task-specific set (project-wide regression stays with the project's CI) |
| Confirmation | once after REVIEW repair, or to resolve a material review disagreement; checks findings, dispositions and their dependency-closed affected surface | a new actionable finding or failed check is terminal **FAIL**; no further candidate edits in this execution |
| Design parity | one complete comparison by REVIEW's independent primary workflow; after UI repair, one dependency-closed impact-slice comparison within confirmation | no later parity dispatch; screenshots supplement evidence for the human approver, they never replace the comparison or prior approval of deviations |

Complete required checks before REVIEW. SHIP verifies that their evidence still
applies to the immutable reviewed candidate; it does not schedule a fresh full run
merely because shipping is next. When reporting progress, name the step the
ticket is on so the human can see the sequence is finite.

## Companions and degradation

Check a CLI by executing its version command. Check a skill from the available
skill list or installed sibling folder. Detect capabilities before they become
critical.

| Missing | Behavior |
|---|---|
| `code-quality` or its routed stack reference | a retired alias is not a rule source; apply repository conventions and universal principles, mark the rules check degraded, and do not invent rule IDs |
| vapt | run the family-appropriate reduced attacks from [references/prove.md](references/prove.md), commit them as tests, and name omitted families |
| test-quality | inspect behavior assertions and mocks directly and declare degraded coverage |
| docs-accuracy | run the repository-wide old-name/behavior search and declare the smaller coverage |
| selected counterpart or its PLAN carrier | the PLAN-start probe reports the failure class (`codex_route`); with configured planning routes, `brief.mjs plan-route` picks the next eligible one ([references/cross-model.md](references/cross-model.md)); otherwise debate with a fresh Fable session as the declared substitute, recorded `carrier.degraded: true` with the frozen acknowledgement (same provider, not cross-model agreement; a transport label that does not by itself resolve or waive any finding, and the same convergence checks apply); if Fable also cannot run, **WAIT_FOR_USER** for restored access or an explicit owner exception |
| Codex during REVIEW (unavailable, failed, or usage limit reached) | run a fresh Fable session on the same candidate (`second_opinion: fable`; identity as [references/cross-model.md](references/cross-model.md) "Dispatching Fable" records it); if Fable also cannot produce a usable result, **WAIT_FOR_USER** — the second opinion is mandatory and never silently skipped. CodeRabbit is optional extra coverage, never a required route; because the engine requires a cross-provider second opinion for a risky unit, `config.unitReview` stays off when Codex is unavailable ([references/units.md](references/units.md)) |
| independent primary reviewer | **WAIT_FOR_USER** before REVIEW starts; never let the builder self-approve |
| review concurrency | run the primary review and the second opinion one after the other; both are still required |
| implementation/proof fan-out | execute the same dependency DAG serially, record `parallelism: DEGRADED` with the missing carrier/resource reason, and continue |
| artifact-specific CI check | record its absence and rely on committed tests in the repository's existing CI; never wait for a nonexistent check |

The /code-review command belongs to the CodeRabbit plugin. A fresh reviewer is
the primary independent route. Never launch a user-billed ultra review.

## UNDERSTAND

> Reading the ticket and determining what is actually involved.

Load [references/understand.md](references/understand.md).

In the first wave, fetch the ticket while concurrently checking repository-side
ownership signals, existing branches/PRs, prior plan artifacts, instructions,
stack manifests, commands, CI configuration, design sources and orchestration
capabilities. In the second wave, use the fetched relations to load blockers,
parents and attachments concurrently. Synthesize only after each wave joins.

Before leaving:

- the ticket is startable and has checkable acceptance criteria;
- nobody else is already implementing it, or the user has resolved the conflict;
- every locally runnable CI command is enumerated;
- UI references and design-system sources are read and committed at a recorded
  SHA;
- stack and repository conventions are detected;
- the review profile and required primary route are known.

Recon runs in dependency-driven waves while a wave raises a question that would
change the plan; the wave count is reported, never a cap (D11). A wave that only
re-raises earlier unanswered questions is no progress: the item becomes a plan risk
or **WAIT_FOR_USER**, never a **FAIL** by count.

## PLAN

> Preparing a buildable plan and asking for approval.

Load [references/plan.md](references/plan.md); cross-model.md is already loaded
from UNDERSTAND.

**Before planning, settle two things with the owner.** Read the repository's
CLAUDE.md (or AGENTS.md) for the base branch (for example `main` or `qa`); if it
is unclear, ASK the owner before planning, never guess. At the START of the
ticket (for a batch, once in the unified plan, never again at a wave start), ask ONCE for the delivery choice: Manual (Owner Merge, the default: prepare and validate the PR, then wait for the owner's "merge"; it never merges or deploys) or Automatic (Automatic Merge). There is no per-class scope: the repository's native policy (branch protection, required checks, deployment environments) governs. The choice is recorded and holds for the whole run; on resume read the recorded choice and never ask again. Its conditions are in [references/sprint.md](references/sprint.md) "Merge mode", for a single ticket and a sprint alike. Automatic is never inferred, never extends a credential and never overrides branch protection.

In an interactive session the orchestrator owns the Plan Mode lifecycle; follow
the host-specific procedure in the plan reference. On Claude, `EnterPlanMode` and
`ExitPlanMode` are deferred tools: the first action of PLAN is to load them, when
they are not already callable, with ToolSearch query
`select:EnterPlanMode,ExitPlanMode`, then enter Plan Mode before any PLAN
research. Codex uses its actual Plan collaboration mode; interactive Codex in
Default mode must request the client's `/plan` switch when no native transition
tool is exposed, not silently take the headless path. Calling this phase PLAN is
not a substitute for changing the host mode. Research subagents (Plan, Explore,
Opus planning agents) work inside the orchestrator's Plan Mode and return
findings; they never enter or exit it. Keep native Plan Mode active through
research, drafting, deterministic prechecks, the read-only Planning Debate, and
reconciliation.

The orchestrator writes the complete plan (every template section filled, no
stubs or placeholders) to the native plan file and presents it through the host's
native approval handoff: `ExitPlanMode` on Claude, the host-prescribed final plan
format on Codex. A batch (several tickets handed over together) uses one unified plan and one `ExitPlanMode`; a wave is a presentation label, never an approval boundary or an execution barrier. Hold `WAIT_FOR_USER` until
answered. Chat text, an `AskUserQuestion` answer and a typed "approve" are not
plan approval; `AskUserQuestion` may only resolve planning questions before
`ExitPlanMode`. Every counterpart answer is exactly one counterpart-response-v1 JSON
object, and free text is never approval evidence: a non-conforming answer is recorded
as a `rejected` round with its evidence kept, and the host re-asks with a new `request_id`. The owner-approved dispositions
are one `debate-dispositions-v1:` narrative line, never section 7 Markdown. Do not exit
Plan Mode before the debate has been reconciled and
`brief.mjs debate-check` accepts the frozen plan (an `UNRESOLVED` plan is presented for the owner's disposition; see
[references/cross-model.md](references/cross-model.md) "PLAN debate"); do not
treat either model's agreement as human approval. No hash is restated in the approval text: the Factory reads the attestation hash from `debate-check` and records it at START. The `debate-dispositions-v1:` line must also be in the plan text itself, so a surface that shows only the plan shows it.
Before `ExitPlanMode` on a policy-2 plan with an execution DAG, run
`scripts/run-engine.mjs preflight --repo <dir> --ticket <key> --dag <file> --plan <draft>`.
It checks the plan and DAG as `init` will, with no START and no write, and also
refuses a node that reads what a transitive dependent writes (`dag_read_write_dependency`,
[references/plan.md](references/plan.md)). Fix any
refusal it prints before presenting the plan
([references/security-risk.md](references/security-risk.md) section 6).

There is exactly one plan approval. Planning runs without owner steps: the Factory never asks the owner for permission to enter Plan Mode, start a review or a debate, revise the plan or move between planning stages; only the final, internally validated plan is presented, once, through ExitPlanMode. Once it is approved and the host permits
implementation, transition to **CONTINUE** and execute after-approval actions immediately.
Never ask the user to also say “go”, “continue”, or “confirm”. In the headless
fallback, the first explicit approval of the presented reconciled plan has the
same effect and must not be followed by another approval prompt.

Native Plan Mode is unavailable only when the ToolSearch query returns neither
tool (a genuinely headless carrier) or the user explicitly opted out of Plan
Mode. Only then follow the headless fallback below, record
`native_plan_mode: unavailable` with the reason, and make the ordinary approval
request **WAIT_FOR_USER**.

After approval:

- create or reuse the ticket branch from an up-to-date base;
- save the approved plan under .specs/plans/<TICKET>.md;
- when the plan carries `debate_policy: 2` (every plan except an explicit low + STANDARD one), copy the debate bundle to the retained locator with `brief.mjs debate-retain --plan <plan> --bundle <bundle root> --repo <repo>` before START (a failed copy is **WAIT_FOR_USER**, never a START without the retained evidence);
- append a **START** event with the workflow run ID and approved-plan digest (compute it with `brief.mjs plan-digest`, never `shasum`), plus `debate_attestation_sha256` (the hash the final successful pre-approval `brief.mjs debate-check` printed, carried forward unchanged; never recomputed after approval and never restated to the owner) on a `debate_policy: 2` plan; then run `brief.mjs start-check --plan <plan> --run-id <id> --repo <repo>`; `approval_surface` (terminal, desktop or plannotator) is an OPTIONAL audit field, never evidence of approval. Stamp `approved_at` from `date -u`; `approved_by` is optional metadata. For a batch, do this for every ticket right after the one approval, without asking the owner again ([references/plan.md](references/plan.md) "One unified plan, one approval"). For a dependent ticket write the START with the others but DEFER `init` (base pinning) until its dependency holds for its `dep_mode` and its branch is synchronized: `merged` (the only mode), the dependency has MERGED into the required base and the supervisor has fast-forwarded the branch onto the new base (`syncBase`; wave readiness reports `dep_not_stacked` until then; SHIP_READY, or a SHIPPED dependency still awaiting the owner's merge, never satisfies a code dependency, references/sprint.md); an `init` before the sync pins the old base and triggers `base_moved_local` (an owner `RETRY`);
- invoke the routed quality skill and write one Design Contract derived from the
  approved execution DAG;
- for full-stack work, materialize or generate the approved Integration Contract,
  record its digest, and make both frontend and backend nodes depend on that same
  contract ID.

In a headless environment, branch, write the plan (pending, no START yet),
and use **WAIT_FOR_USER**; do not implement. This fallback does not weaken the
approval gate or permit implementation before approval.

## BUILD

> Building the approved change.

Read the plan and Design Contract from disk before writing.

- Reuse an existing ticket branch. If it contains unknown WIP commits, use
  **WAIT_FOR_USER** for the preserve-or-squash decision.
- **The Engine runs the ticket; you start it and never steer it.** A single task is a batch of one (BRD 9.1): the same
  supervisor, journal, publication, merge and SHIPPED records as any batch. Bind the approved DAG at approval (`DAG_BOUND`),
  and before the one plan approval put the line `wave.mjs one` prints (its one-ticket manifest) in the plan, as
  [plan.md](references/plan.md) says. After approval the ONLY execution command is
  `node <skill-dir>/scripts/supervisor.mjs run --wave <manifest>`: it initializes the run, drives BUILD and PROVE, records RED,
  dispatches the reviews and their repairs, records ship-ready, publishes the PR and delivers it, and, for an Automatic merge, follows the delivery (deployment, tracker closure handed to you as `tracker_due`, cleanup) until it ends at SHIPPED, a named
  blocker or a stall. Run it again after any interruption: it resumes, and no stage is repeated. You never run `init`, `drive`
  or `gate ...`, never decide a transition and never read `status` to choose the next step; the Engine refuses a hand-run
  state-changing command of a supervised run (`supervised_run`, naming the supervisor that holds it). Your work is the worker
  and reviewer tasks the Engine dispatches. When any node has `unit` or the DAG sets `config.unitReview`, follow
  [units.md](references/units.md); unit reviews do not replace the final review, which stays mandatory. A judgment or owner
  stop the Engine reports is returned to the owner as the actual blocker. **The Engine is mandatory.** `/ship-ticket` chooses Factory-managed execution, and no BUILD, RED, PROVE, REVIEW or
  SHIP step runs outside it: there is no manual, hand-run or degraded route. An engine or helper
  failure goes to the existing autonomous recovery (recoverable prerequisites and provider
  failures re-armed, confirmed stalls recovered, provider fallback under Engine control). When
  recovery cannot continue safely, block only the affected task, keep its state and evidence,
  report the actual blocker and continue the independent eligible tasks; restoring the
  capability resumes the blocked task without redoing unrelated work. A REPAIR the ledger does
  not authorize is **WAIT_FOR_USER**, never a hand-edit of the state file.
- The Engine schedules the execution DAG continuously (never you): whenever a node finishes it dispatches
  every newly ready conflict-free node without waiting for unrelated siblings.
  It derives waves with the harness `schedule` (run ID as
  `groupPrefix`), admits each wave before dispatch, and dispatches external-CLI
  writers through `carrier.mjs` so approval, billing and ownership are
  enforced (it records the duration estimate and never stops a worker for it; usage is imported from the activity's end event).
  Each scheduled node's `risk` and `complexity` go into its dispatch JSON, and
  its `model` (if any) as `modelTier`, the carrier's model-tier input: the
  carrier routes the tier only from those fields, so a node that omits them turns a
  high-risk node's required `strong` tier into `inherit` and drops a requested tier.
- On full-stack work, after the Integration Contract is materialized and frozen,
  dispatch frontend and backend implementation workers concurrently. Neither
  waits for the other's implementation, tests, or review; both depend only on
  the same approved contract and their own prerequisites.
- Give each writing worker exclusive file ownership and a completion report of
  changed paths, tests, unresolved dependencies and contract assumptions. The
  orchestrator owns shared files and the integration join.
- Apply routed rules while each file is written.
- Build UI from existing tokens and shared components, checking each owned screen
  while its design is in context.
- **Red before production code.** For security-sensitive work, and for any bug
  fix, the plan's test node runs first and ends with a `RED` event (see
  [references/ship.md](references/ship.md)). The RED record is the `gate red` evidence; no hand-written RUN-STATE RED line exists. A refused `gate red` (unsupported runner output) is resolved through the project's native runner and format and re-run; if no safe native verification exists, only that node and its dependents stay blocked with the named blocker. Until that event exists, write
  only test files, fixtures and test stubs; no other Design Contract path. The
  red run must fail on a behavioral assertion. A missing module, import or type
  error is not red: stub the seam the test needs (a bare export or signature
  that throws), then run again. If the new behavior cannot be reached without
  production changes, first write the smallest stub that compiles, and record
  it in the event. A red run produced afterwards against the base branch is a
  declared degradation (`red: RETROACTIVE`), never test-first.
- Use the repository's existing migration mechanism.
- Keep every write inside the Design Contract.

At the full-stack join, verify the contract digest is unchanged, every changed
path has exactly one owner, generated clients/types are current, and both provider
and consumer conformance checks pass. Only then run real endpoint integration,
end-to-end checks, and attacks. A change of the pinned Integration Contract artifact (its digest) pauses
both sides; the Factory records it as a deviation (`run-engine.mjs deviate`) over the contract artifact path with the new digest in the reason, and both sides re-run provider and consumer conformance before the join. It is never repaired independently by one
worker; only a change of the approved business objective goes to the owner.

Continue until implementation is complete. Report progress without yielding.

## PROVE

> Running the repository's checks and testing the change under hostile inputs.

Load [references/prove.md](references/prove.md) and, for UI,
[references/design-parity.md](references/design-parity.md).

PROVE is task-specific and risk-based. It proves this ticket: its acceptance
checks, its RED/GREEN evidence, the checks whose inputs the change touches, and the
security evidence for its attack surface. Project-wide verification (whole-project
lint, typecheck, build, regression and database suites) belongs to the project's own CI, which the Factory requires green on
the committed candidate before delivery and does not copy into PROVE. A check
enters PROVE only when the ticket needs it (a database test for a ticket that
changes the schema or access rules, not for a styling change). A project-wide
command that already runs a whole-project check is not repeated in PROVE; this never
removes the ticket's acceptance, RED/GREEN, abuse-case or named control specs, which
stay in PROVE even when the project's CI also runs them
([references/prove.md](references/prove.md)).

The mandatory security checks (composition, secret scanning, static analysis) are verified in
PROVE under security policy 2, never assumed from a CI job
([references/security-risk.md](references/security-risk.md) 7b).

Build the PROVE ready set from command inputs and resource locks. Run independent
repository commands and read-only static-security, test-quality, docs,
parity-preparation and attack-design nodes concurrently where
[references/prove.md](references/prove.md) permits it. Consolidate failures before
repairing them. After each repair, rederive every affected inventory and rerun
every affected command.

Leave PROVE only when:

- every task-specific proof command is green and every task-specific check that
  cannot run is declared (the project's CI commands stay enumerated from UNDERSTAND
  and are required green at SHIP);
- tests and docs describe final behavior;
- applicable controls exist statically and engage at runtime;
- abuse cases are committed in the repository's runner;
- UI parity metadata is complete;
- the primary review route is still available;
- the candidate has no known deterministic defect.

Do not announce REVIEW until its preflight in
[references/review.md](references/review.md) passes.

## REVIEW

> Performing the bounded independent review.

Load [references/review.md](references/review.md).

Compute the candidate ID. Dispatch one checklist-backed independent primary
workflow. For a material full-stack diff, partition frontend, backend and shared
contract coverage as defined in the review reference; otherwise use one reviewer.
On every ticket the Engine's recorded classification decides the review count (see [review](references/review.md) "Risk-proportional review"); when two reviews are owed, start the mandatory second opinion (Codex, else Fable)
concurrently in a fresh session when resources allow. Both reviews stay blind; findings
only one reviewer reported then get one bounded challenge exchange before repair
(review.md "Challenge exchange"), never a repeated review-repair loop.

The orchestrator runs the independent reviewers itself: it opens a shell, calls
the Codex CLI (else Fable) and a separate subagent with the standard brief, triages findings
by evidence, fixes, then runs the targeted confirmation. If the confirmation
fails, the engine opens the next finding-bound repair while no finding has failed
three times; at the third occurrence STOP automatic repair of that approach and
write the root-cause assessment (the RCA). A confirmation FAIL that opens no
further repair (a failure outside the repaired findings' write set) gets Factory corrective work: on a supervised run one factory deviation whose
work is followed by the original review it authorizes (ASTF-216 E2, no RETRY), otherwise a Factory `RETRY` (`factory:bounded-retry`, bounded by the progress rule; the round total is telemetry)
under the corrective-iteration rule; in-scope post-freeze drift keeps the Factory `RETRY` (probe P4; ASTF-133). An overflow FAIL is routine recovery too (change the work
the same way). An in-scope security finding is the Factory's as well (ASTF-134); a moved base is recovered by the Factory (ASTF-135); the engine never accepts a factory RETRY of work that
already FAILed. A finding's third occurrence opens no further repair inside one
review execution (see [references/review.md](references/review.md) "Two-cycle limit").

Reconcile once, after the challenge exchange on one-reviewer findings. A clean primary PASS with every finding settled continues directly to SHIP. Accepted
findings receive one consolidated repair batch and one targeted confirmation by
the primary reviewer; a failed confirmation opens the next batch while no finding
has failed three times. A material elevated-review disagreement gets the same
targeted confirmation without inventing a repair. Confirmation PASS continues;
any required further candidate change is **FAIL**.

Within the one repair batch, disjoint finding units may be assigned concurrently
under the same ownership protocol. Join them, rerun the union of affected proof,
and dispatch only one targeted confirmation. Parallel repairs do not create extra
review rounds.

The review checks acceptance criteria, behavior, every applicable rule, UI parity
when triggered and frozen runtime evidence when trust boundaries are triggered.
It does not repeat deterministic commands or attacks unless a repair invalidates
their inputs.

**Models and concurrency.** Token usage never gates anything: concurrency is
governed by the agreed width, ownership and dependencies, never by token cost or host readings:

- **Model.** Set `model` on every subagent call:
  - `haiku` for lookups, survey sweeps, status checks and screenshot capture;
  - `sonnet` for building and testing;
  - `opus` for the one primary review (code review and the UI-parity grade
    together) and for designing money, auth or security logic. A Sonnet primary
    reviewer missed design and validation defects that a later Opus pass caught
    (product tickets TICKET-F and TICKET-G, 2026-11-05), so the primary review is
    always strong;
  - `fable` for the fresh second-opinion session when Codex is unavailable
    ([references/cross-model.md](references/cross-model.md)).

  Never let a subagent inherit the main model by default.
- **Concurrency.** Engine runs: with no `config.width` every ready, non-conflicting node runs at once; the real
  bounds are the provider (429 or quota: the route cools, the node is retried elsewhere, never failed), the OS
  (descriptors, processes: a failed spawn is an infra retry), declared resource conflicts and write ownership. An
  operator may set `config.width` to a known native limit (a positive integer, no ceiling). No memory, CPU or
  host-pressure check. Known limit: attempt-level write ownership excludes the live siblings' declared write paths,
  so a stray write by one concurrent worker into a sibling's declared file is not attributed to the writer (at any
  width above 1; declared conflicts still serialize). Hand-run schedules and non-DAG subagents: `maxConcurrency`,
  absent means no limit (never the CPU count). A `host-admit.mjs run` hold (exit 75) is a resource conflict: wait for the other claim
  ([execution-harness.md](references/execution-harness.md)).
- **Survey and planning.** Use one survey agent. The reciprocal Planning Debate
  is the default for every plan except a recorded explicit low complexity with STANDARD severity and no sensitivity fact (risk label, high-complexity node, security pair) (BRD 4.4, 5.7; ASTF-139);
  any other risk classification keeps it. `SKIPPED` needs an explicit owner
  exception frozen in the plan ([references/cross-model.md](references/cross-model.md)
  "PLAN debate"). The REVIEW second opinion is never skipped (see REVIEW).
- **Owner instructions.** An explicit human instruction on parallelism or
  redundancy overrides this skill's defaults.
- **Fresh orchestrator per ticket or wave.** Start each ticket or wave in a
  fresh session and hand over through the plan file and its RUN-STATE, which
  hold the state. A wave the human hands over together runs in one session,
  in parallel or stacked as the work allows; never refuse or split a requested
  wave citing this rule. Compact between tickets of a wave when the context
  has grown. What to avoid is unrelated work (other waves, skill changes,
  deploys, long side discussions) in the same orchestrator session: the plan
  file and RUN-STATE, not a long mixed context, carry the hand-over.
- **Orchestrator tier.** Mechanical orchestration (dispatching, logging, gates,
  git, tracker) runs on the economy or balanced tier (for example Sonnet as the
  session model). Planning, review and reconciliation run as `strong` (Opus)
  subagents.
- **Ship threshold.** The plan records up front which residual findings ship
  with a follow-up ticket instead of another round. A residual is a finding this
  execution can no longer fix: one the confirmation reports, or one outside the
  Design Contract. An in-scope finding found while the repair batch is unspent is
  always `fix`. Default: display-only stale-state, cosmetic or test-hygiene issues
  of medium severity or lower, with server data correct, ship with a recorded
  follow-up tracker item; anything touching data integrity, security, tenancy or
  money blocks. Reconciliation applies the recorded threshold without asking the
  human.
- **Concurrency routing.** A node that changes client or server async state
  ordering (state machines, optimistic concurrency or CAS, request ordering,
  client-side async state with races) carries the `concurrency` risk label and
  routes `strong`. Its repair gets the second opinion (Codex, else Fable) before
  the primary confirmation, not after it; it returns `PASS` or `FAIL`. Record it as
  the confirmation's `second_opinion`: `gate review` requires it when the repair
  overlaps a `concurrency`- or `security`-labelled node, and counts it whenever supplied.
- **Repair briefs.** Dispatch repairs as phase `REPAIR`. A repair worker must
  (a) verify assumptions about inherited or global styles by measuring, not
  reading; (b) never override a shared component's internals (no `::ng-deep` or
  negative-margin compensation): accept the shared value and record it; (c)
  prefer the simplest design that removes the race over adding coordination
  machinery; (d) record RED evidence per spec (`redSpecs` and `redEvidence` in
  the dispatch).

**Keep review focused.** These rules apply to every ticket, and to multi-ticket
waves especially:

- **One reviewer.** When REVIEW does not partition a material full-stack diff,
  one agent does the code review and the UI-parity grade together; it does not
  write the parity artifact (created in PROVE and frozen), and its result goes to the REVIEW
  event ([design-parity.md](references/design-parity.md)). Do not run a separate parity grader as well. When REVIEW
  partitions frontend, backend and shared-contract coverage, keep those
  partitions; the frontend partition owns the parity grade.
- **Minor findings** go into the one repair batch and never become a question
  to the human. Every repair, minor included, is covered by the primary
  reviewer's targeted confirmation before SHIP; keep that confirmation scoped to
  the repaired findings rather than adding a round per finding. For UI repairs
  it receives only the captures of the screens the repair changed, not the full set.
- **Rebases.** A rebase onto a merged sibling that applies cleanly reruns the
  automated gates only. It never triggers a full new review. Re-check lines
  whose logic changed, and when the rebase delta changes a shared dependency
  (a helper, type, contract or schema the ticket calls), run a targeted review
  of the ticket's call sites of that dependency.
- **Don't gate on merge order.** Review each ticket as soon as its own code is
  final; a sibling's merge is not a reason to wait. A ticket built against
  stand-ins for unmerged sibling code gets its stand-in swap re-checked, not a
  second full review.
- **Sibling tickets that touch shared files** are ordered by a declared dependency and each ships its own PR; the later one
  is brought onto the earlier one's merged body ([references/sprint.md](references/sprint.md) "Execution rules"). Nothing is stacked on
  one branch.
- **Evidence.** Screenshots cover owned screens at two widths in the primary
  language, plus one shot in a second language when the project ships one. Add
  the full theme and language matrix only when the ticket changes theme or
  i18n.

## SHIP

> Creating the commit and PR, waiting for CI, and completing the ticket.

Load [references/ship.md](references/ship.md).

The Engine verifies the approved-plan digest and the candidate ID (it must equal the reviewed final candidate) and records the
**SHIP_READY** decision itself. The predeclared session-log entry is written before SHIP_READY (it is outside the candidate identity),
and the supervisor then creates the ONE SHIP commit itself, only when the work tree IS the reviewed candidate (otherwise the ticket
parks with that cause and nothing is committed); you never run `git commit` for a supervised task.

Publication is the supervisor's, for one task and for N alike ([references/ship.md](references/ship.md)
"Open and link the PR"): the same entry that ran the ticket creates the one SHIP commit, pushes that exact commit and opens one PR
with the evidence body, then applies the chosen delivery; you never push or open a PR by hand. Link the PR in the tracker. Wait for the enumerated CI
gate, not optional PR review bots. When CI is green, apply the tracker action the
delivery obligations permit ([references/ship.md](references/ship.md) "Complete the
tracker item") and report the PR. Under Owner Merge that action is awaiting owner
merge, never Done before the merge.

Transport or service failures pause only the missing idempotent SHIP operation;
resume after verifying the same candidate ID. A deterministic red CI result or
any candidate-byte change is **FAIL** and never silently reopens REVIEW, except the
documented recovery of a red required CI ([references/ship.md](references/ship.md) "CI and
external failures"): under the supervisor, on any run (ASTF-156), the red head is diagnosed and
corrected by a recorded factory deviation with a fresh independent review, then republished to the
same PR; it is FAIL only when that recovery cannot resolve it. Seeded fake-provider tests only; not
live-qualified; the follow-up commit itself waits on ASTF-135. On the default config a green head is
delivered against the range its review and proof ran on (ship.md names it).

## When execution may yield

This list is the single owner of the stop points, by category: a stop named in a
reference (a gate or engine refusal, an owner-authority event) belongs to one of
these categories and still stops. Use **WAIT_FOR_USER** only for:

- **plan approval and business-objective change:** the one native plan approval, or a
  change of the approved business objective (requirements, product behaviour, external
  permissions; that ticket only, independent work continues). A technical path, contract or approach change the objective needs is a
  recorded deviation (`run-engine.mjs deviate`), never a stop by itself;
- **security or assurance exceptions:** an explicit [NN] waiver, no safe local environment for
  required attacks, an
  `ADD_CONTROLS` reassessment no `SECURITY_ADDENDUM` can settle (an additive addendum is the
  Factory's own, owner or factory class), or a
  security-plan refusal of `plan_block_missing` or `plan_block_invalid`
  ([references/security-risk.md](references/security-risk.md));
- **engine and gate safety refusals:** a nonzero `ship-ready-check` (a gate
  failure and forgery detection, never a bounded-repair case), a REPAIR the ledger does not
  authorize, an engine judgment point the judgment-code table sends to the owner (the
  table governs; a code it does not list is a Factory defect (BRD 21.5, 21.6): the ticket is stepped, or parked under that code and named in the tick output; the listed Factory
  codes are resolved in scope), or an unresolved
  `strong` model ([references/execution-harness.md](references/execution-harness.md));
- **an owner stop:** a wave whose status shows `wave_stop` (the owner's `supervisor.mjs stop`)
  waits for the user's explicit resume (Resume). A reopened session with no stop recorded
  never waits: it runs `supervisor.mjs run` itself;
- **destructive or shared-state actions:** squashing, resetting or deleting work
  you did not create (unknown WIP history), a force-push, deleting a remote
  branch, changing shared staging or a shared database, or a production-changing
  operation. Never force-push without explicit owner authority;
- **unresolved blockers after bounded recovery:** a required native host mode
  transition that has no agent-callable control, no independent primary
  reviewer, no usable second opinion from Codex or Fable, a PLAN debate
  that neither Codex nor Fable could hold (unless the owner approved an exception), an
  uncommitted or missing UI design reference, a refusal of a missing or
  invalid security catalog, or an applicable security check in plan section 3b
  whose status is still anything other than `verified` or `not applicable` at
  release (nobody can accept it: this ticket is Blocked and independent tickets
  continue; a future-stage row deferred as an open obligation is not one,
  [references/ship.md](references/ship.md));
- **explicit owner authority:** missing acceptance criteria or unresolved
  product behavior, a live blocker or ownership conflict (a path another Factory ticket of the
  batch reserves only holds this ticket, `held_reservation`, never an owner stop; including another
  actor changing the worktree or a base move that overlaps owned paths and is not an earlier ticket of the approved batch in the approved merge order, and resolving it needs a change of the approved business objective), an
  unproven subscription-billing route, or credentials, permissions and external
  authority only the user can provide.

**When the engine refuses a step**, read the refusal and the code, then decide
whether the cause is the work, the run data or the gate. Fix the work or the run
data inside the approved plan and retry under the corrective-iteration rule in
"Bounded repair" (all failures first, one consolidated batch, continue while each
round makes progress). Never bypass or waive a gate. STOP and return to the
owner for an owner-reserved class (a change of the approved business objective, whose necessary technical changes are recorded deviations; a mandatory-check waiver is never accepted and in-scope security findings are the Factory's), for any category listed above, when the cause
is the gate itself, a nonzero `ship-ready-check`, or when two consecutive rounds show no progress (a round count alone never stops it). The
judgment-code table in [references/execution-harness.md](references/execution-harness.md)
says which codes go to the owner.

Everything else inside the approved scope takes the recommended default and is
recorded: for example, a fixable input refusal is corrected and rerun, a Codex
outage switches to Fable.

**Standing corrective authority (project level).** In a repository the owner has put the
Factory to work on (a run exists there under a native plan approval), a routine delivery
blocker is Factory-owned whatever its origin: a red CI result from this ticket, a failure
already present on the base branch, another ticket's or a recent merge's regression, a broken
or fragile test, a dependency or configuration fault, an integration conflict, or a recoverable
infrastructure failure. "Outside this ticket" is not a reason to stop at the diagnosis: the Factory
always finds the root cause and prepares the correction itself. A cause inside the ticket's approved
write set is resolved without a fresh owner approval; a cause outside it that the approved objective
needs is a recorded technical deviation of the same run, also without a fresh approval, as stated below:

- a cause inside the ticket's approved write set: the corrective-iteration rule
  ([references/ship.md](references/ship.md) "CI and external failures"); a red required CI of the
  published head is recovered by the supervisor on any run (ASTF-156, seeded tests only);
- a cause outside it that the approved objective needs (BRD 7.2, 13.12): a recorded technical
  deviation of THIS run (`run-engine.mjs deviate`, [references/execution-harness.md](references/execution-harness.md)):
  the exact paths join the write set, the corrective work runs through the engine's repair
  dispatch, and the combined candidate is reviewed with a mandatory deviation row. One objective,
  one approval, one engine lifecycle, one PR; no new `ExitPlanMode`. A path another active ticket
  owns is a reservation conflict that parks only this ticket (the supervisor reserves deviation
  paths like `owns`), never an owner stop;
- a defect in the Factory's own source follows the independent lifecycle (BRD 22.3, 22.4), and
  work unrelated to the approved objective needs its own authorization: a separate plan,
  presented through `ExitPlanMode` like any plan. A separate corrective PR is not by itself an
  approval condition.

It never authorizes: weakening, skipping or rewriting a failing check or test to pass; fabricating
evidence; reducing security or VAPT coverage; a merge or a deploy (the corrective run's merge
follows the run's merge mode, Owner Merge by default). Unchanged and still owner-reserved:
security findings and any security review class, requirement or business decisions, a change of
the approved business objective, destructive actions on protected user resources, credentials,
permissions and external authorization only the owner has, and no meaningful progress (two
rounds without it). A technical category (a new dependency, a CI or workflow file, a migration, an
auth change, an API route, a source-file deletion) is not by itself business scope: authority
follows the change's purpose and its relation to the approved objective. Such a lexical signal
adds engineering scrutiny (reassess signals and added controls, security rows, the deviation's
review row), never an owner stop by category ([references/security-risk.md](references/security-risk.md)).
The engine enforces the deviation's write set and the independent review of the combined candidate.

Use **FAIL** for:

- two consecutive correction rounds show no progress;
- REVIEW confirmation fails or requests another candidate change and the
  corrective-iteration rule does not allow a Factory `RETRY` (a residual
  within the plan's recorded ship threshold is a follow-up, not a failure);
- a reviewer result overflows with blockers or majors;
- candidate identity changes unexpectedly during REVIEW or before commit;
- a deterministic CI failure the supervisor's recovery cannot resolve: no progress (the same
  head red again after its correction, a third occurrence of the same failure whose root-cause
  analysis names no changed approach, or the same failure after that correction), a correction
  that would change a CI definition, an existing file outside the write set or a RED spec, or an
  owner-reserved class; the route is in [references/ship.md](references/ship.md) "CI and external failures";
- an unfixable correctness or security defect remains inside the approved scope.

All other in-scope work is **CONTINUE** or **AUTO_FIX**.

When yielding, preserve the branch and artifacts. State the phase, branch, what
exists, what remains, and exactly one user action needed. On **FAIL**, also run
the run-scoped teardown that SHIP would have run: `usage.mjs summary` and
`docker-lifecycle.mjs cleanup <owner> <run-id>` (dry run, then `--apply`), so
no labelled container outlives the run. WAIT_FOR_USER keeps containers for the
resume. Never make a progress
message look like completion.

## Resume

- **Reopened session** (BRD 18.3, ASTF-218): a reopened session reports the state.
  First run `run-engine.mjs list --repo <repo>` and `supervisor.mjs status --wave <manifest>`
  (both read-only; for a plan approved but never started by any `run`, read its RUN-STATE)
  and tell the user in plain language what is unfinished. If an owner stop is recorded
  (`wave_stop` in the status), **WAIT_FOR_USER**: start no `run`, edit nothing and change
  nothing outside until the owner asks to resume. Otherwise the work is already resuming:
  report, never wait, and run `supervisor.mjs run --wave <manifest>` yourself (on any OS; it
  repeats no stage). A crash, an interrupted
  process, a host's kill or signal (SIGTERM, SIGHUP, SIGKILL, a SIGINT with no terminal) or a
  reboot is no stop; a deliberate Ctrl-C of `run` at a terminal is the owner's stop. The wave's LaunchAgents resume
  it between sessions: macOS only, only after login, and only for a run pinned
  to a Factory copy at or after ASTF-218; on any other host the session's `run` is the
  resume. Never ask the user to repeat the task or to approve an approved plan again.
- **The user says stop:** run `supervisor.mjs stop --wave <manifest>` (an owner stop, like
  a deliberate Ctrl-C of `run` at a terminal; it kills nothing already running). Its `owner_stopped` result is **WAIT_FOR_USER**: never
  run `run` again until the user asks to resume. A result saying the pinned copy cannot
  honor stop means the wave was NOT stopped: tell the user.
- **Active execution** (BRD 18.4): a lost notification, a context compaction, an
  interrupted subagent or process inside the session that is already executing is
  recovered at once, with no question.
- To resume: run `supervisor.mjs run --wave <manifest>` again (the command `list`
  prints); it also clears a recorded `wave_stop`. It reconciles the journal, the engine state, Git, the PR, CI and delivery,
  reuses approvals and completed work, never starts a second writer, repeats no
  stage and reports every ticket's state ([references/sprint.md](references/sprint.md)
  "Operator view").
- Approved plan, no review result: recheck ticket ownership and resume. Do not
  repeat the planning debate. After `run`, take `skill_dir` from
  `run-engine.mjs runtime` again (the run's pinned version).
  `runtime_unavailable` or `runtime_mismatch` is a stop for the owner. Never
  work around it with the installed scripts.
- An approved run that was executed WITHOUT the supervisor (initialized and driven by hand, so its plan has no `wave:` line) is
  taken over in place, never migrated or re-approved: write a one-ticket manifest and leave the plan untouched (the shape of
  `wave.mjs one`: the run's `run_id`, `worktree`, `branch`, `dag`, `deps: []`; `merge_strategy` absent, no `deployment`), naming
  the host's `review_routes` (a `primary` route of a model none of the run's builders used when every DAG tier is the builder's;
  the `second_opinion` route) and `publication: pull_request` only when the branch already has its one open PR (else `none`).
  Re-create a removed worktree at its recorded path with `workspace.mjs`, then run `supervisor.mjs run --wave <manifest>`.
  The wave check binds it only when its START was approved before the recovery-defaults cutoff ([execution-harness.md](references/execution-harness.md), Take-over).
  A first-tick refusal names its action (push or remove unpushed commits, reconcile a moved remote, add a route); fix it and run again.
  A run pinned to another Factory version is refused `adopt_runtime_pinned` (INV-26): finish it with that version, or archive it and start a new run.
- Repeated failure: when a finding or failure repeats, do not keep patching.
  Determine whether the cause is the plan, the implementation, the test or
  validation mechanism, the review finding itself, or the technical approach.
  Challenge a wrong finding with evidence (`reject — factually wrong`) and
  reconsider the approach. A revised plan goes back through the one native
  approval (changed plan, below); a change beyond the approved scope needs the
  owner. This adds no repair batch or review round.
- Failed REVIEW: preserve its event. A `RETRY` (the Factory's under the corrective-iteration rule, in-scope drift, a moved base and in-scope security remediation included) reuses the approved
  plan when scope is unchanged, reruns affected PROVE evidence, and starts one new
  bounded REVIEW execution with a new `review_execution` ID and predecessor under
  the same workflow run. The ID itself never authorizes retry. It does not replay
  UNDERSTAND or PLAN.
- REVIEW PASS, SHIP incomplete: verify the same candidate ID and resume only the
  missing idempotent external operation. Never rerun REVIEW.
- Changed scope, Design Contract or approved plan: return to human approval.
  On Claude that means re-entering Plan Mode (`EnterPlanMode`), updating the plan
  file and presenting the revised plan with `ExitPlanMode`; on Codex, the host's
  native plan handoff. A chat reply, an `AskUserQuestion` answer or the gap
  question's answer is never that approval.
- A Factory defect (the Factory's own code fails) is never a plan change and never
  goes to Plan Mode or the owner for approval. The supervisor retries it once, then
  Blocks that task alone, records a sanitized `factory_defects` entry and continues
  independent tasks ([execution-harness.md](references/execution-harness.md), Factory
  defects). Never edit the installed Factory source while running a project's task.
  An approved plan that `init` refuses (a missing or wrong section, such as the
  security-plan block, that preflight should have caught) is not a Factory defect:
  it is a changed plan, the bullet above, and derived sections are never
  auto-approved. After `init`, any narrative change needs a new approved START/run.
- Existing attack or parity evidence may be reused only when its inputs and
  candidate paths are unchanged; otherwise rerun the affected proof, not the
  entire workflow.

Never reset, stash, delete the branch or create WIP commits to manufacture a clean
resume.

## Scope boundary

This skill orchestrates; companion skills own their rule catalogues and detailed
methods. Repository instructions outrank this skill. Read both AGENTS.md and
CLAUDE.md when present and follow pointers rather than duplicating them.

**Close gaps in the same run, don't defer them by default.** A residual within
the plan's recorded ship threshold is not a gap question: it ships with a
recorded follow-up tracker item (REVIEW, Ship threshold). When PLAN, PROVE or
REVIEW confirms a gap the approved objective needs, or a related defect (BRD 7.2, 13.12), it is
closed in this run as a recorded technical deviation (`run-engine.mjs deviate`), with no question.
Any other real gap outside the Design Contract (business scope the objective does not cover) is a
material scope change: ask the user once, as soon as it is confirmed. Batch every
open gap into one `WAIT_FOR_USER` question, and offer these options, recommending
the first:

1. **Fold it into this ticket.** This is a Design Contract expansion and returns
   to human approval through `ExitPlanMode` as the Resume rules require; the
   user's choice of this option is routing, not the approval. After approval, route the gap
   by the phase that found it:
   - **Before REVIEW** (PLAN, BUILD or PROVE): it returns to the matching
     implementation and proof work like any other contract path.
   - **During REVIEW**: its disposition is `fix`, and it joins the unspent repair
     batch, with the same proof and confirmation coverage as the rest.
   - **Batch already spent, or found by the confirmation**: the execution keeps
     its terminal FAIL. The gap ships only through a `RETRY`
     under the same rule (Resume) or as a queued ticket.

   Folding a gap in never opens an extra repair batch.
2. **Add it as its own ticket of this run.** Open the tracker item now and add
   it to the run's batch (the wave manifest). Each ticket is a separate, complete
   workflow: its own UNDERSTAND, plan approval, branch, candidate, review
   execution and repair limits, driven by the same supervisor as every other
   ticket. The run is finished only when every ticket has shipped or the user
   explicitly defers it.
3. **Defer.** Open a tracker item outside this run.

Never file a follow-up silently. Do not expand the Design Contract without that
approval. **A defect
inside a Design Contract path is never a follow-up while the repair batch is
unspent**: fix it before the freeze (REVIEW's repair batch fixes the whole defect
class, not the cited line). The COMPLETE report carries no untracked
"follow-ups" for the user to pick up: it links each follow-up tracker item the
ship threshold opened; if an in-scope residue is found after merge, ship the fix,
then report it.

Under Owner Merge the user merges the PR, and the tracker item stays open until
that merge and any required deployment are verified. The user always runs any requested
context compaction. Under Automatic Merge, selected at the start (see PLAN), the
Factory merges the PR only when every condition in
[references/sprint.md](references/sprint.md) "Merge mode" holds for the exact
final head, and records the deployment obligations native policy attaches to
that merge.
