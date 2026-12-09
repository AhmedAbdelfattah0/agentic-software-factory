# Adaptive execution

How the factory fits effort and assurance to the work. The short version: the planner labels, the
person approves, the engine enforces. This page says which part owns what, and where the edges are.

Ownership words used below:

- **Agent procedure**: the agent or orchestrator does it by following the skill.
- **Person-approved**: a person approves it, usually as part of the plan.
- **Engine-enforced**: a Node script computes or refuses it.
- **Review-assured**: independent review checks it.

The engine-enforced rows apply to runs the orchestrator drives through `run-engine.mjs`. The
hand-run flow in [execution-harness.md](../skills/ship-ticket/references/execution-harness.md) uses
the same scripts step by step.

## Planning and authorization

| Capability | Owner | What it does |
|---|---|---|
| Ticket classification (size, complexity, scope, risk, STANDARD or ELEVATED) | Agent procedure, person-approved | The planner writes `review_profile`, per-node `risk[]` and `complexity`; the person approves them with the plan. The engine checks the vocabulary of the labels and enforces their consequences; it does not classify a ticket. |
| Structural risk floor (`risk-floor.mjs`) | Opt-in per repository; engine-reassessed on test-kinds runs, advisory otherwise | A repository may declare path globs in `.ship-ticket/risk-paths.json`. A match can only raise the review profile to ELEVATED, never lower it. Advisory unless the run is bound with the test-kinds policy. |
| Planning debate | Agent procedure, engine-checked record | The counterpart model challenges the plan. `CONVERGED` needs a schema-valid agreement on the exact final plan digest (`brief.mjs debate-check`); anything else is `UNRESOLVED` and goes to the person. |
| Human plan approval | Person-approved | Approval happens in the host's plan mode. |
| Approval digest binding | Engine-enforced | The START event carries `approved_plan_digest` and the task-graph digest is bound; a change is refused (`approval_mismatch`, `dag_mismatch`). |
| Scope contract | Engine-enforced, orchestrator runs it | `check-pr-scope.mjs` classifies changed files as planned, supporting or material. |
| Owner-only decisions | Person-approved | Waivers, scope change, security exceptions, destructive actions and merge are defined stop points that hand control to the person. |

## Execution

| Capability | Owner | What it does |
|---|---|---|
| Risk label to required evidence | Engine-enforced | `gate ship-ready` refuses with `missing_risk_evidence` unless each label's evidence kinds exist. |
| RED gate | Engine-enforced | Where labels or `redSpecs` are declared, the engine runs the spec and accepts RED only when an assertion fails. |
| Model tiers | Engine-enforced label, host-mapped | `routeModel` returns `strong` for a REVIEW phase label, any risk label or high complexity (the engine never dispatches REVIEW; the orchestrator runs reviews); `economy` for low complexity; otherwise `inherit`. Tiers are labels the host maps to real models. |
| Strong-tier mapping | Engine-enforced | On a verified adapter, `strong` without a `modelMap.strong` entry is refused, not downgraded. `inherit` without a mapping runs the CLI default and is flagged `provider-default`. |
| Escalation | Engine-enforced, static | A repair inherits the risk labels of the nodes it overlaps. Escalation is by label, before dispatch; a failed attempt is not retried on a stronger model. |
| Worker assignment | Agent procedure, person-approved | The plan assigns work and owned paths to each node; the engine dispatches each node's prompt to the configured provider CLI. |
| Companion skills | Agent procedure | The orchestrator loads `code-quality`, `test-quality`, `docs-accuracy` and `vapt` per phase; a missing companion is a declared degradation. |
| Dependency-aware parallelism | Engine-enforced | Ready nodes run concurrently when writes, reads and exclusive resources do not conflict; plan-time hazards are refused. Without a concurrency-capable carrier the run is serial. |
| Incremental re-run | Engine-enforced | Content fingerprints cover each node's reads and writes. A changed input re-runs that node and its dependents only. |
| Evidence reuse | Engine-enforced, with agent scope selection | Node and unit evidence is reused by fingerprint. Choosing which commands cover which scope is part of the plan. |
| Units and test kinds | Engine-enforced, opt-in | Per-unit checks and reviews, and test-kind obligations, apply to runs that opt in. |

## Resources, ownership, durability

| Capability | Owner | What it does |
|---|---|---|
| Concurrency | Engine-enforced | A node starts beside the running ones when `config.width` allows and no path, named lock or durable lock conflicts. No memory estimate, memory budget, CPU count or host reading is consulted (ASTF-129). |
| Host admission | Removed (ASTF-129) | Nothing samples the host before work starts; memory pressure, swap, load and host-derived heavy slots never hold work. Slot counts are only ever agreed ones: `config.width` within a ticket, a hand-run schedule's `maxConcurrency`, and the wave manifest's `heavy_slots` for the tickets the supervisor runs at once (ASTF-143). |
| Shared-resource claims | Host claim store (`host-claims.mjs`) | Heavy work started through `host-admit.mjs run -- <command>` records a claim first; a conflicting R/W or W/W resource claim, a duplicate op id or an unprovable claimer holds it (exit 75). Occupancy is read from the claims of every worktree on the host and reported, never enforced. A run with `config.hostClaimRequired` refuses its heavy engine commands without a claim (`host_claim_required`, at the CLI entry). |
| Exclusive resources | Engine-enforced | `port:`, `db:`, `cache:`, `docker:`, `fixture:`, `generator:` and `lock:` names never run together; locks survive a crash. No cross-run locks. |
| Isolation of duplicable resources | Agent procedure | The skill tells the orchestrator to give each node its own instance; `docker-lifecycle.mjs` labels and cleans run-scoped containers. |
| File ownership | Engine-enforced, detect-after | The engine snapshots before and after each worker; a write outside the declared set fails the node (`ownership_violation`, `repair_outside_findings`). Plan roots cannot be owned. Workers share one tree, so the write is not sandboxed or reverted. |
| Durable state and recovery | Engine-enforced (POSIX) | Atomic state, a per-ticket lock, whole-process-group quiescence, an event outbox, and `resume` that reconciles live and dead workers. |
| Post-review drift | Engine-enforced | A changed tree after the review freeze stops the run (`post_freeze_drift`); `rebind` accepts only covered drift. |
| Sprint, wave queue, extended run | Supervisor code (`supervisor.mjs run`, `tick`, `sweep`, `status`) driven from the approved plan and wave manifest; no scheduler runs unless the owner writes and bootstraps the optional LaunchAgents (`supervisor.mjs install --write true`, never `launchctl` by itself) | See [sprint-and-extended-run.md](sprint-and-extended-run.md). |

## Assurance, cost and telemetry

| Capability | Owner | What it does |
|---|---|---|
| Review gate | Engine-enforced record checks, review-assured | Requires a complete primary artifact, a second opinion, reviewer different from any builder, primary different from second, both naming the frozen candidate, every finding disposed. The orchestrator runs the reviews. |
| Candidate identity | Engine-enforced | A hash of every changed and untracked path against the merge base; review and ship must name the same id. |
| Ship-ready gate | Engine-enforced | Last review PASS, same candidate, all nodes done, risk evidence present, and the engine runs the plan's `testCommands` itself (`missing_local_proof`). |
| Bounded repair (review) | Engine-enforced | One repair per review execution and one confirmation (`confirmation_spent`, `round_limit`). |
| Corrective iteration (PROVE, gate failures, review RETRY) | Agent procedure (instruction, not an engine check) | The Factory corrects while each round makes progress and returns to the owner after two rounds with none. The round total is reported, never a stop (D11); token usage never stops it either. |
| No premature tracker close | Agent procedure | `ci-snapshot` and `ci-classify` read CI results. Green CI alone never closes the tracker item: it is completed once, only after the PR is merged and any required deployment is verified; under Owner Merge a green PR waits as awaiting owner merge (`references/ship.md` "Complete the tracker item"). |
| Security control selection and pairs | Agent procedure, engine-enforced | The model writes the security facts, the selector evaluates them and an unknown fact selects the control. With `securityPolicy` 2, each boundary and control pair needs an accepted RED and a passing named spec. The repository's own measurement did not show useful selection, so no precision or security-improvement claim is made. |
| Token telemetry | Passive record, never enforced | Token usage never gates anything (owner decision D9): `config.budget` is an optional estimate recorded beside the actual usage and the difference; no stop, warning, judgment or owner step at any overrun. Unknown usage is recorded as `usage_unknown`, never read as 0. |
| Usage capture | Engine-enforced | Provider-reported counters only; unknown stays unknown. |
| Execution duration | Telemetry only (D10) | Execution duration is passive telemetry: no worker, runner, review leg, repair, T0 check or supervisor op is stopped, failed or settled because it ran longer than estimated. `timeoutMs` is a recorded estimate; actual durations come from `started_at`..`ended_at` and the sweep's `charged_ms`. Only infrastructure timeouts (lock acquisition, connection and handshake, short git/ps reads) stop anything. A slow attempt and a hung one are indistinguishable: a hung one keeps waiting. |
| Leftover processes | Engine-enforced settle rule | An attempt that completed with a valid result (a check runner: exit 0, no binding drift) but whose process group cannot be proven gone gets one best-effort retire, then a `leftover_process` note; its locks are released and the run proceeds, but only when the group is attributable (the launching engine process settles it, or its identity is verified). A group of unknown identity, a failed attempt, or one without a valid result keeps `quiescence_unknown`. |
| Run log and telemetry | Engine tooling, orchestrator-invoked | Best-effort phase timing and events under Git metadata; never blocks. |

## Precise exclusions

These are stated here so the rest of the documentation can stay short.

- No automatic ticket classification. ELEVATED and risk labels are planner output approved by the person.
- Tiers are labels. The host maps them to model ids; the engine does not choose a model by itself.
- No agent registry and no automatic allocation of workers; the plan decides who owns which paths.
- No savings measurement. Token usage is recorded; no token, cost or time saving is claimed or quoted.
- No escalation after a failed attempt.
- There is no host or memory admission: a host that cannot sustain the agreed width shows as slow or failed attempts.
