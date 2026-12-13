# Execution harness (BUILD, PROVE, SHIP; never PLAN)

Bundled dependency-free Node helpers (Node >= 22) under `ship-ticket/scripts/`,
distributed by the existing installer with the skill. They make the existing
dependency-driven orchestration measurable and enforce its safety rules at the
process boundary. They do not replace the DAG, approval, reviewer independence
or security gates in `SKILL.md`.

Mechanism and rationale are in [harness-internals.md](harness-internals.md), read on demand; rules for nodes that carry `unit` are in [units.md](units.md).

**PLAN is protected.** The phase-aware helpers (`harness.mjs` scheduling and
routing, `carrier.mjs`) refuse PLAN. `usage.mjs summary` and `docker-lifecycle.mjs`
take no phase and do not check one, so the rule for them is procedural: do not
call them during PLAN. None of them selects a PLAN model, schedules PLAN work,
shortens the debate or touches approval. Do not run
them inside native Plan Mode. REVIEW keeps its own read-only relay
([review.md](review.md)); the carrier refuses REVIEW.

**The Engine is mandatory; there is no engine-less route.** If a helper is *unavailable*
(no Node, missing file, a provider with no adapter), the failure goes to the existing
autonomous recovery: recoverable prerequisites and provider failures are re-armed, confirmed
stalls are recovered, and a provider fallback stays under Engine control (`carrier.degraded`).
When recovery cannot continue safely, only the affected task is blocked: its state and evidence
are kept, the actual blocker is reported, independent eligible tasks continue, and restoring
the capability resumes it without redoing unrelated work. A *safety refusal* blocks and is never bypassed:

| Refusal | Outcome |
|---|---|
| approval evidence missing or mismatched | return to approval; do not dispatch |
| subscription auth not proven, unverified auth not acknowledged | **WAIT_FOR_USER**: the user decides billing |
| unresolved `strong` model | **WAIT_FOR_USER** for a `modelMap.strong`, or run the node on the host itself |
| `ownership_check: "violated"` | failed node; when the paths are necessary inside the approved objective, record them with `run-engine.mjs deviate` (below) and the node continues; else a bounded repair of the listed paths |
| `host-admit.mjs run` exit 75 (`held_resource`, `claim_exists`, `held_claimer_identity`) | wait for the other claim; never terminate running work |

## Lifecycle integration

The commands below are what the ENGINE runs for each phase under `supervisor.mjs run` (`SKILL.md` "BUILD"); the orchestrator never runs the `drive` and `gate` entries by hand, and the Engine refuses them on a supervised run (`supervised_run`).

| Phase | Helper use |
|---|---|
| UNDERSTAND | `harness.mjs resources` once, to record host capacity |
| PLAN | none |
| BUILD | `run-engine.mjs drive` the bound DAG (it schedules by width and conflicts and dispatches through the carrier); `gate` RED before production nodes; `docker-lifecycle.mjs labels` for any container |
| PROVE | `run-engine.mjs drive` for writer repairs; `schedule` checks with exclusive `port:`/`db:`/`docker:` locks (a `:R` name is a shared read); `docker-lifecycle.mjs reuse` before starting a service |
| REVIEW | `schedule` advice only; dispatch stays on the read-only relay (the engine never dispatches REVIEW); record its artifacts with `gate` |
| SHIP | `gate` ship-ready, then `usage.mjs summary` and `eval.mjs report`; `docker-lifecycle.mjs cleanup` dry run, then `--apply` for this run's containers, then `host-admit.mjs service-cleanup` for each shared service it used |

When the orchestrator creates a ticket worktree it prepares it natively, with the project's own commands (install project dependencies, start the project's local services or stack, apply migrations), so sibling workers do not race it. Its local services must be this ticket's own (its own slot or stack); a change against a genuinely shared target uses the exclusive-resource declaration.

Write every helper input and output outside the candidate (a scratch directory
or the repository's Git metadata); never add them to the reviewed candidate.

## No host admission (ASTF-129)

Host admission is removed at every entry point: the engine's dispatch, the `host-admit.mjs` wrapper and these
instructions. Nothing samples the host before work starts, and no CPU count, free memory, memory estimate
(`estimatedMemoryMb`, a legacy `config.memoryBudgetMb`), memory pressure, load, swap or host-derived heavy-slot count holds,
delays or refuses a permitted operation. Earlier measurement (Pilot, 297 decisions, 2026-11-28 to 2026-12-01) found 44%
of decisions were holds and none shown to prevent a failure. What still makes work wait:

- the agreed slots: `config.width` for an engine run, `maxConcurrency` for a hand-run schedule, and the wave manifest's
  `heavy_slots` for the tickets the supervisor runs at once (ASTF-143: one reserved slot per admitted ticket, kept between
  its steps until it is SHIPPED, with publication, CI validation and an Automatic merge inside the slot, or until the
  engine's SHIP_READY in a wave without publication; an owner wait, a park with nothing running, a failure or a Block ends
  it once its launched work has ended, the freed slot is refilled in the same tick, and a returning ticket is admitted
  again within the agreed number);
- a genuine ownership conflict: write/write or write/read paths, a named exclusive lock, a durable engine lock;
- in the host claim store: a conflicting R/W or W/W resource claim (`held_resource`, an unreadable or unproven holder
  included), a duplicate op id (`claim_exists`) and a claimer whose own identity cannot be recorded
  (`held_claimer_identity`).

There is no toggle: the former `AI_SKILLS_HOST_ENFORCEMENT` variable is ignored. `harness.mjs resources` and the
post-admission peak rows in `samples.jsonl` are observation only.

## Scheduling

```bash
node <SHIP_TICKET_SKILL>/scripts/harness.mjs resources            # observation only
node <SHIP_TICKET_SKILL>/scripts/harness.mjs schedule /abs/wave-input.json
```

`schedule` input:

```json
{
  "phase": "BUILD",
  "groupPrefix": "<RUN_ID>",
  "maxConcurrency": 3,
  "nodes": [
    { "id": "frontend", "deps": [], "reads": ["contracts"], "writes": ["apps/web"],
      "resources": ["cache:frontend-build"], "complexity": "medium" },
    { "id": "backend", "deps": [], "reads": ["contracts"], "writes": ["apps/api"],
      "resources": ["db:integration"], "complexity": "high", "risk": ["auth"] },
    { "id": "integration", "deps": ["frontend", "backend"], "reads": ["apps/web", "apps/api"],
      "writes": ["tests/integration"], "resources": ["db:integration"] }
  ]
}
```

- Paths are repository-relative. Writer/writer and writer/reader overlaps
  (including ancestor/descendant) serialize. Named exclusive locks (`port:`,
  `db:`, `cache:`, `docker:`, `fixture:`, `generator:`, `lock:`) serialize.
  An undeclared lock cannot be detected.
- `groupPrefix` (the run ID) plus a fresh per-call `schedule_id` makes every
  `parallel_group` unique, across phases and across repeated scheduling in one
  phase, as `SKILL.md` requires. Pass the wave's `parallel_group` to `run-log.mjs`.
  Without a prefix the output says `group_ids_unique: false`.
- A node's optional `estimatedMemoryMb` is reported per wave (`estimated_memory_mb`) and never enforced; a
  `memoryBudgetMb` input is ignored. There is no `admit` command.
- `scripts/host-admit.mjs run [--class heavy|light [--weight N]] [--op-id <id>] [--resource <path>:R|W]...
  [--container-owner <o> --container-run <r>] -- <command>` records a claim in the host claim store
  (`host-claims.mjs`, `~/.ai-skills-state/host-resources/`, override `AI_SKILLS_HOST_RESOURCES_DIR`) before the command
  starts, without sampling the host. It holds (exit 75, nothing started) only for the structural reasons above; it binds
  the claim to the command's process group before the launcher's release byte, mirrors the command's exit code, and
  releases the claim only once the group is gone, no container with the given labels remains and, for an engine
  run, every attempt in the run's existing attempt records is settled or its detached group gone; otherwise the
  claim stays charged and a later claim reclaims it on proof (an unknown holder stays charged and raises one
  host-scoped `blocked.json`). Occupancy (the sum of the weights of the live and unknown claims) is reported, never
  compared with a limit. Each claim decision and each post-admission peak is appended to `samples.jsonl`. An
  engine command (`run -- node .../run-engine.mjs <cmd> ...`) derives its class and weight (`drive`:
  min(`config.width`, DAG nodes), no width = node count; `gate red|prove|ship-ready`: 1; `gate review` of a `config.testKinds` run: 1, because it
  runs the evidence suite; every other command light), so `--class`/`--weight` are refused for it.
  A run-bound claim is judged on the state of ITS run, keyed on the run id and the run's creation time it recorded,
  never on the state file path alone (successive runs of a ticket share it): the live state if it is that run, else that
  run's archived final state after `archive --retire` (its retire record and state digest must match). Another run's state
  neither keeps the claim charged nor releases it, and a missing or unmatched proof is never proof (the claim stays unknown). A run whose DAG sets `config.hostClaimRequired: { version: 1 }` (durable placement and an
  explicit `config.width` required) records a
  host-claim policy version (`engine-policy.mjs` `HOST_CLAIM_OFFSET`), and the run-engine CLI entry refuses its heavy
  commands with `host_claim_required` unless they run inside an active claim of sufficient weight bound to that run.
  Exit codes: the mirrored command exit, 75 hold (never confused with a command exit 1), 2 usage error, Windows
  (`platform_unsupported`: host claims need POSIX process groups; not an allow) or an internal failure
  (`reason:"error"`). The former advisory `--class heavy|light` check (it only sampled the host) is removed and
  answers with a usage error. A hold means another operation holds the resource: wait for it; never terminate running work.
- Default `maxConcurrency` is 3 (fixed; the CPU count is never read).

### Model tiers

Tiers are `economy`, `balanced`, `strong` and `inherit`. They are labels the host
maps to real model IDs, not model IDs themselves.

- REVIEW, any high-risk node (`security`, `auth`, `tenancy`, `payments`,
  `migration`, `schema`, `shared-contract`, `concurrency`) and `complexity: "high"`
  are always `strong`. A requested cheaper tier cannot override that. `concurrency`
  covers state machines, optimistic concurrency/CAS, request ordering and
  client-side async state with races. `risk` is a closed
  vocabulary: these eight labels are the only accepted values, and any other
  label is refused rather than silently routed as low risk. Map a ticket's own
  risk wording onto them; a node with no applicable label carries `risk: []`.
- `complexity: "low"` or an explicit `model` request gets that tier.
- Everything else is `inherit`. On the carrier, `strong` requires
  `modelMap.strong` on a verified adapter, or dispatch is refused: an unknown
  provider default never satisfies a strong requirement. `inherit` applies
  `modelMap.inherit` (pass the host's own model ID). Without it the CLI's
  configured default runs, which may differ from the host's model, and the
  result says `model_resolution: "provider-default"`. Report that as a degradation.

## Writer carrier

```bash
node <SHIP_TICKET_SKILL>/scripts/carrier.mjs inspect /abs/dispatch.json   # validate + verify approval, no process
node <SHIP_TICKET_SKILL>/scripts/carrier.mjs run /abs/dispatch.json       # exit 2 = node failed
```

```json
{
  "phase": "BUILD", "provider": "claude", "nodeId": "frontend",
  "workdir": "/abs/worktree", "repoRoot": "/abs/worktree",
  "approval": { "ticket": "<TICKET>", "runId": "<RUN_ID>", "approvedPlanDigest": "<DIGEST>" },
  "ownership": { "writes": ["apps/web"], "othersOwned": ["apps/api"] },
  "promptFile": "/abs/scratch/frontend.prompt.md",
  "complexity": "medium", "risk": [], "modelMap": { "strong": "<model-id>", "economy": "<model-id>" },
  "timeoutMs": 1800000,
  "resultFile": "/abs/scratch/frontend.message.json",
  "usageLog": "/abs/scratch/usage.jsonl"
}
```

What it enforces:

- **Model routes are configuration** (BRD 4.3, 17.6-17.8). `modelMap.<tier>` is one model id of the run's provider, or an
  ordered list of model ids and `{ "provider", "model" }` entries (`claude` or `codex`), preferred first.
  - **Unavailable** (quota, rate or usage limit, overload, a model not served): the route cools on the provider pacing and
    the next configured one is used; afterwards the preferred one is tried again. No retry is spent. With every route
    cooling, only that work waits (`route_unavailable`, `provider_failed`).
  - **Escalation:** a stalled node, an RCA remedy and a second PROVE batch try the strong routes first. Elapsed time never
    escalates.
  - **Independence:** a builder takes a route that leaves a strong primary and (when two reviews are owed) a distinct
    approved second opinion that built nothing. Reviewers are chosen the same way. A high-risk task therefore needs at
    least two strong routes; with one, the review parks (`reviewer_is_builder`) naming each route and why.
- **Phase:** BUILD, PROVE, SHIP and REPAIR only; PLAN and REVIEW are refused.
  `REPAIR` (a review repair writer) routes like BUILD, is recorded as
  `phase: "REPAIR"` in results and usage, and requires `reviewExecution` (the
  review round being repaired). It may declare `redSpecs` (repo-relative spec
  paths); then `redEvidence` must be an absolute path to a non-empty file with
  the failing-run output, written by the orchestrator, or dispatch is refused.
  The supervisor's read-only review legs and RCA (`scripts/supervisor.mjs`) are not writers: `prepareAgentTask` routes them through
  the same tier-to-`modelMap` code (REVIEW is always `strong`), forces the codex
  `read-only` sandbox and the claude `dontAsk` mode, and accepts no ownership.
  Primary review uses eligible strong routes and approved `primary` routes,
  excluding builders and preserving an independent pair when two are owed.
  Its second-opinion legs take the ordered `review_routes` of role
  `second_opinion` in the approved wave manifest (`{role, provider, model,
  budget_ms?}`; a provider id must have a verified carrier adapter), one
  attempt per route, falling back only on an actual failure (never because a
  leg is slow: duration is passive telemetry, a slow leg keeps its ticket
  waiting; `budget_ms` is informational), and record `second_opinion: <provider:model>`
  with `same_provider`; a launched or provider-reported model that is not exactly
  the requested one is refused. Use full model ids: an obviously malformed id is
  refused at wave validation; an alias that is a valid id is caught at run time
  by the served-model equality for a provider that reports its model (claude),
  not for one that reports none (codex: adapter-level check only). Map every
  builder tier in `modelMap`: a builder on the default model of the primary's or
  route 1's provider parks the review before either launches; a fallback route on
  such a provider is skipped, and the ticket parks `second_opinion_unavailable`
  only if no later route is usable.
- **Plan roots are orchestrator-owned.** A change under `.specs`/`.spec` during a
  run is RUN-STATE bookkeeping: it is reported in `orchestrator_paths_changed`
  and is not a `writes_outside_ownership` violation.
- **Approval evidence (event binding, not content verification):**
  `.specs/plans/<TICKET>.md` (or `.spec/plans/`) must hold a RUN-STATE `START`
  event for `runId` whose `approved_plan_digest` equals the supplied digest. The carrier reads the plan artifact and never writes
  it, and it refuses any `ownership.writes` covering `.specs`/`.spec`, so a worker
  cannot forge `START`. The same applies to `ownership.othersOwned`, so a plan
  change can never be exempted.
- **Billing:** `billing` defaults to `subscription`. The child environment
  drops the provider's API-routing variables (Claude: `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, Bedrock/Vertex/Foundry switches.
  Codex: `OPENAI_API_KEY`, `CODEX_API_KEY`, `OPENAI_BASE_URL`. Gemini/Antigravity:
  Google API-key and Vertex variables). The CLI's own status is then checked in
  that environment: `claude auth status --json` must report
  `authMethod: "claude.ai"` with `apiProvider: "firstParty"`, and
  `codex login status` must report `Logged in using ChatGPT`. Any other answer
  refuses dispatch before a process starts. `"billing": "api"` also needs
  `"allowApiBilling": true`, which only the user can authorize.
- **Adapter limits:** `bypassPermissions`, `plan` and
  `danger-full-access` are refused.
- **Ownership check:** status, size, mtime, mode and content hash of every dirty
  path at the Git top level are snapshotted before and after the run. Any path
  whose state changed is a violation unless it is under `ownership.writes` or
  the declared concurrent `othersOwned`; that includes pre-existing user changes
  the worker reverted or deleted. A violation fails the node and the paths are
  listed. Outside a Git work tree the check reports `unavailable`.
  Git-ignored paths (build output, `node_modules`, local env files) are not in
  `git status` and are **not covered**: `clean` means no tracked or untracked,
  non-ignored path changed outside ownership. Keep worker outputs that matter
  out of ignored locations, or check them separately.
- **Output privacy:** stdout shows metadata only. The worker's final message goes
  to a fresh `resultFile` (mode 0600). Output paths are canonicalized through
  symlinks and must be outside the repository work tree or inside its real Git
  metadata directory. A failed result or usage write is reported in
  `telemetry_degraded` and never discards the execution outcome.
- **Structured completion:** the result carries `changed_paths` (the net change
  from the carrier's own snapshot, not the worker's word), `attempt_id` and
  `role` (`builder|repair|evidence`, default by phase). Worker prompts end with a
  fenced `ship-ticket-report` JSON block
  `{"tests":[{"cmd","result"}],"red_seen":[],"blockers":[],"needs_outside_ownership":[]}`
  (a repository that declares T0 fast checks adds a fifth key `t0`, accepted when well-formed; see `prove.md`.
  The carrier does not require it; the orchestrator's `fast-checks.mjs verify` does);
  the last block is validated into the message file. A missing or invalid block
  is not fatal: the result says `report: "unstructured"` with the failure reason.

Gemini and Antigravity were not installed where this was built, so their flags
are unverified. They run only from an explicit trusted `executable` + `args`
template. Under subscription billing they
also need `acknowledgeUnverifiedAuth: true`, set only on the user's explicit
instruction and never inferred. They cannot satisfy a `strong` node.

## Provider-reported usage

Each run appends one JSONL event to `usageLog`. The result's `run_log_metrics`
holds `key=value` pairs that `run-log.mjs end --metrics-from <result.json>` imports
(`<result.json>` is the carrier's stdout saved to disk, not `resultFile`)
directly (see [observability.md](observability.md)).

```bash
node <SHIP_TICKET_SKILL>/scripts/usage.mjs summary /abs/scratch/usage.jsonl --run-id <RUN_ID>
```

`--run-id` restricts the sum to one run when the log is shared; without it every
run in the file is summed.

Imports and token telemetry:

```bash
node <SHIP_TICKET_SKILL>/scripts/usage.mjs import-session <session.jsonl> --run-id <ID> --out <usage.jsonl> [--since iso] [--until iso] [--role orchestrator|reviewer|unattributed] [--subagent-role orchestrator|reviewer|unattributed] [--phase <PHASE>]
node <SHIP_TICKET_SKILL>/scripts/usage.mjs import-codex <relay-result.json> --run-id <ID> --out <usage.jsonl> [--phase <PHASE>]
```

The token metric
is `processed_tokens = input + output + cache_read + cache_write` (or
`output_tokens`); see Token telemetry below. Import into
`git rev-parse --git-path ai-skills/ship-ticket/<TICKET>.usage.jsonl` (a legacy run; a durable run, the default:
`<git-common-dir>/ai-skills/ship-ticket/runs/<TICKET>/usage.jsonl`): `status` reads
that file for its token telemetry.

## Run engine

These are the Engine's own commands, issued by the supervisor (`supervisor.mjs run --wave <manifest>`) for every task, one or N. On a run a supervisor manages the Engine refuses every state-changing one issued by hand (`supervised_run`, naming the holder; `engine-supervised.mjs`); `list` (every unfinished run of the repository, read-only: `list --repo <R>`), `status`, `runtime`, `preflight` and `reconcile` stay available. A hand-run form below is for diagnosis of a run no supervisor manages, never a route around the supervisor.

```bash
node <SHIP_TICKET_SKILL>/scripts/run-engine.mjs init   --repo <R> --ticket <T> --run-id <ID> --dag /abs/dag.json
node <SHIP_TICKET_SKILL>/scripts/run-engine.mjs status --repo <R> --ticket <T> --run-id <ID>   # the only thing the orchestrator reads
node <SHIP_TICKET_SKILL>/scripts/run-engine.mjs drive  --repo <R> --ticket <T> --run-id <ID> [--until <node>]
node <SHIP_TICKET_SKILL>/scripts/run-engine.mjs resume --repo <R> --ticket <T> --run-id <ID>
node <SHIP_TICKET_SKILL>/scripts/run-engine.mjs mark   --repo <R> --ticket <T> --run-id <ID> --node <id> --transition 'failed->pending' --reason <text>
node <SHIP_TICKET_SKILL>/scripts/run-engine.mjs mark   --repo <R> --ticket <T> --run-id <ID> --node <id> --transition 'pending->cancelled' --reason <text>
node <SHIP_TICKET_SKILL>/scripts/run-engine.mjs rebind --repo <R> --ticket <T> --run-id <ID> --reason <text> [--head <oid>]   # accept hand edits to done nodes, only when the tree is the frozen candidate (--head: a taken-over run before review, committed bytes only; the supervisor's)
node <SHIP_TICKET_SKILL>/scripts/run-engine.mjs deviate --repo <R> --ticket <T> --run-id <ID> --input <deviation.json>   # ASTF-133: a technical deviation inside the approved objective (below)
node <SHIP_TICKET_SKILL>/scripts/run-engine.mjs archive --repo <R> --ticket <T> --run-id <ID>   # copy state, engine log, usage and a sha256 manifest to the git common dir; run BEFORE `git worktree remove`
node <SHIP_TICKET_SKILL>/scripts/run-engine.mjs reconcile --deadlines true --repo <R> --ticket <T> --run-id <ID>   # durable run only: the recovery sweep (boot-identity settlement; duration telemetry, never a kill)
```

The engine runs the process (dispatch, retries, staleness, resume) and leaves
judgments to the orchestrator and the user. It adds no policy: approval,
reviewer independence, billing and ownership checks are the carrier's and
`SKILL.md`'s. `drive` exits 2 on a judgment point; any other failure exits 1.

**Files**, never committed. Every NEW run (S1) is a **durable run** (policy versions 13-24): its ledger `state.json`, the
engine's event file `engine.jsonl`, `lock`, `attempts/` (per-attempt envelopes and outputs) and `usage.jsonl` (imported
orchestrator/reviewer usage, read by the token telemetry) live in one run directory of the git COMMON dir,
`<git-common-dir>/ai-skills/ship-ticket/runs/<TICKET>/`, so `git worktree remove` loses none of them. A run started before
S1 (policy versions 1-12), or a run approved before 2026-12-10 under the escape hatch (the DAG's `config.durableRun: false`, or
`SHIP_TICKET_PLACEMENT=legacy` in the engine's environment; init refuses it, `durable_hatch_retired`, for a later approval, ASTF-181), keeps the legacy placement under
`git rev-parse --git-path ai-skills/ship-ticket/` (in a linked worktree that is its private gitdir): `<TICKET>.state.json`,
`<TICKET>.engine.jsonl`, `<TICKET>.lock`, `<TICKET>.attempts/` and `<TICKET>.usage.jsonl`. Existing runs are never migrated.
The placement of an existing run is read from the filesystem (`scripts/lib/run-placement.mjs`, the one resolver every
reader uses); state in both placements for one ticket is refused (`state_placement_ambiguous`), and `init` reserves the
placement under the common run-directory lock and refuses (`state_exists`) when the ticket already has a state in the
other placement in ANY worktree. A durable run records the worktree that started it: every command except `status`,
`archive` and `reconcile --deadlines` is refused from another worktree (`worktree_mismatch`, before anything is observed or
written); `archive --retire true` is allowed from another worktree only once the owning worktree no longer exists and the run's
observation is complete (it then observes no plan; otherwise `retire_unobserved`); `reconcile --deadlines` from another worktree never observes the caller's plan and records no result
against the caller's tree. Recovery in a durable run (resume, a later gate, the sweep) signals only a positively verified
group (leader alive with the recorded start time); otherwise the attempt stays `unknown` with its locks
(`quiescence_unknown`), including a dead leader whose group still has members, which then needs ending by hand. Start
times are read time-zone and locale independently. Each launched attempt of a durable run carries a persisted `deadline` record
(`scripts/lib/deadline.mjs`: the duration estimate `limit_ms` and the clock origin; the field keeps its S1 name).

**Execution duration is passive telemetry** (owner decision D10, 2026-11-28). No worker, runner (RED, proof, unit
check, early check, evidence), review leg, repair, carrier dispatch, T0 check or supervisor op or tick is stopped,
failed or settled because it ran longer than estimated: there is no owner timer, runner timer, carrier timer or sweep
kill. `config.timeoutMs` (optional) and an early-check entry's `timeoutMs` are recorded estimates; the actual duration is
`started_at`..envelope `ended_at` (`eval.mjs` attempt wall) and, with a measured clock, `deadline.charged_ms`. Nothing
warns, asks for approval or interrupts on an overrun. **Silence is not an overrun either** (ASTF-215, D10): no live worker attempt or supervisor op is signalled, cancelled or failed because its progress signals stayed unchanged; a quiet op is only reported (`persistent_waits`, `silent`). Live output growth is not a signal (the durable launcher writes a command's output when it ends). Publication and merge ops keep their own settle. `reconcile --deadlines` only records the duration and settles an
attempt whose boot ended (proven gone by boot identity); it measures with the real clock. Infrastructure timeouts stay, and none bounds development work: lock acquisition, connection and
handshake (subscription check), short git/ps/sysctl reads, the 5 s post-exit result-pipe close, and the sweep's bounded
bookkeeping subprocess. A slow attempt and a hung one cannot be told apart: a hung one keeps waiting until the owner ends
it (accepted limitation; no inactivity ceiling or heartbeat exists). While it waits it keeps its locks and its host claim
(a hung heavy command keeps its claimed resources: other work on them is `held_resource`; a hung supervisor tick holds the journal
lock); `status` lists `live_attempts` (pid, start time) and `leftover_processes` for diagnosis. Perfect cleanup is not a release requirement: an
attempt that COMPLETED with a valid result (a worker: the launcher's own envelope for that attempt and a result record()
would accept, ownership included; a RED runner: an accepted sealed frame; a proof, unit, early or evidence check: an
accepted frame with exit 0; for every runner no binding drift) and whose group cannot be proven gone gets one
best-effort retire, then a `leftover_process` note on the attempt, its locks released, and the result is recorded, but
only when the group is attributable (the launching engine process settles it, or its identity is verified). A group of
unknown identity (a dead leader with live members, a reused pid), a failed attempt or one without a valid result keeps
`quiescence_unknown` and its locks. A worker's result is read from disk in exactly one place (`engine-attempts.mjs` `workerResult`): the
launcher's own envelope for that attempt (schema, attempt id, stdout bound to the attempt's output file, not older than the
attempt), and only once the launcher itself is done (awaited by this engine process, or its leader pid gone or reused);
anything else is no result (strict path), and while the launcher runs an on-disk envelope is never a reason to signal. A state holding such a note is refused by a pre-D10 engine (`legacy_state`). The timing log `<TICKET>.jsonl` stays owned by `run-log.mjs`.

A node that fails (`node_failed` when an infrastructure cause repeats or an attempt leaves relevant writes) with no other judgment than its failure (or an inside-write-set `crash_with_writes`, ASTF-216) and no owner-class judgment on the run is re-armed by the supervisor (`mark failed->pending`, journaled) while its retries report a failure not seen before, and parked `node_failed_no_progress`, naming its reason, after two consecutive retries that do not (ASTF-210).

**Stage obligations** (PR-3, S4-min: `config.stagePolicy: { version: 1 }`, opt-in, UNQUALIFIED; `scripts/stage-obligations.mjs`).
The stage policy is ONE visible `stage-policy-v1: <json>` line of the approved narrative (never inside an HTML comment or
a code fence, under either lexing order): the stages that exist in the run, the merge stage, the verification rows it
declares with their stages (not cross-checked against the 3b table), each deferral (row, stage, environment, subject,
required evidence, trigger or tracker) and the exact `.specs/` `artifacts` the run writes. `preflight` and `init` both
refuse an infeasible plan: a row whose stage neither exists nor is deferred (`stage_unavailable`); a deferral of an existing
stage, of the merge stage, of another stage than its row's, of a section 3a pair or of a check this run executes
(`stage_deferral_invalid`: a current-stage control is never deferred); a deferral with no trigger and no tracker
(`obligation_trigger_missing`); a design-parity artifact of a `ui` run not declared in `artifacts`
(`required_artifact_outside_contract`); a run with no test command at all (`proof_runner_missing`: the local proof at
SHIP_READY needs at least one, with or without RED specs); a RED-bearing node with no legal `gate red` invocation under
the engine's own RED contract (`redRunner` + `pinnedSpecs`): named pins need ONE formatted, non-evidence, executable test
command naming all of them verbatim as arguments (a plain-path pin is refused at preflight and init, `dag_invalid`: the Engine
supplies the specs, never a model, so every `redSpecs` entry is `{ file, name }`; ASTF-152)
(`red_runner_missing`: a necessary condition only, with no selector parser, so a directory, glob or option reach is
refused as unproven; naming is not execution, and an entry that names the spec but runs something else fails closed at
`gate red`); a test command that is not executable (`runner_not_executable`); and a file-shaped planned write that raises a
surface signal no surface lists (`surface_inventory_incomplete`, the existing path pre-scan, any block format). Each deferral
is an OPEN obligation in the run state, keyed by row. SHIP_READY covers the merge stage only: its event carries
`verified_through` and `obligations_open`, and it binds each obligation to the candidate and base (re-binding it, with a
lineage entry, on a later candidate). The Factory never marks an obligation verified: there is no verify command and no
evidence record; the obligation is closed outside the Factory by the follow-up ticket its tracker or trigger names, through
that ticket's own acceptance (CI, exact-head review, merge). The approved line is retained in the run state; on every load the
stage record must equal the one that retained line derives, with every status `open` (`stage_state_invalid`), and owner
commands check the retained line against the approved narrative (`stage_policy_mismatch`); a foreign-worktree command never
reads its caller's plan. This is a shape check under the same-user bound, not authentication of `state.json`. Declared
`artifacts` extend the Design Contract that `gate reassess` matches. **Availability** (ASTF-151) is checked against the
project, not taken from the line: `preflight`, `init` and every SHIP_READY read `.github/workflows` of the base commit and
of the work tree. A deferral of the `local` stage, of a stage or environment that a `pull_request`,
`pull_request_target` or `merge_group` job names as its `environment`, or of a check that is such a job's id or name is
refused (`stage_deferral_invalid`); an environment those jobs run that the plan's `stages` leave out blocks sign-off even with no deferral (`stage_omitted`: declare it, CI verifies it before the merge; a computed, aliased or remote-workflow environment is not shown and so not detected); a job whose `if:` is false under every pre-merge event of its workflow (the event, the
ref and the merged flag are known; any other value is not) is a later stage. A remote reusable workflow, a computed or aliased environment or unreadable jobs in
those workflows is `stage_availability_unknown` (only a plan with deferrals is affected; there is no override, so such a
project cannot defer). A workflow read that fails (`stage_availability_unreadable`) is an error, not a plan verdict. While an obligation is open the ticket's tracker closure is not announced due. Limits: only GitHub workflow files are read, and a plan name that matches no
workflow name is taken as declared;
a new-route signal raised by a client call such as `this.api.get(` stays unclassified (the ticket is Blocked, as before);
recording an obligation does not enforce deployment. Section 3b status rules are unchanged; [ship.md](ship.md) names the open
obligation as the route for a deferred future-stage row; every other row must be verified or shown not applicable by evidence
(there is no waiver route, BRD 7.4).

**Base and candidate succession** (PR-4b, S3-min: `config.succession: { version: 1 }`, supplied by `init` by default where the run is eligible (ASTF-135, see Routine base drift) or declared ([plan.md](plan.md));
`scripts/engine-succession.mjs`). A succession run needs `config.pinnedBase` and the durable placement, and no
`config.repoIdentity`. A moved merge base or an in-scope change after the review freeze becomes a successor generation in
the same run (`run-engine.mjs succeed --input <record>`, record `{ kind: base|correction|mode, reason, paths?, rca? }`)
instead of a new run. On a succession run the same route can repair a red CI found after SHIP_READY, the commit and the push (seeded test P4-15; a
correction outside every node's writes is refused, P4-15b); the supervisor's own recovery of a red CI on any run is the recorded deviation of ASTF-156 (ship.md "CI and external failures"). Supervised DAGs declare it; its routine base move is exercised end to end through the supervisor on a real engine and origin (`supervisor-base-drift.test.mjs`, ASTF-135; no live production run yet); it needs the prerequisites above. `succeed --plan true` names the transition the work tree asks for and writes nothing; `succeed
--prepare true`, run before a rebase, retains the current HEAD. A correction or mode record must name exactly the changed
paths, all inside some node's writes (`succession_out_of_scope` otherwise; a `ui` run's own design-parity artifact, exact path, also counts: a correction may cover it for a real content correction, never to record a review result, which goes in the REVIEW event); a mode-only change is kind `mode`; no record
gives `succession_record_missing`. The predecessor stays authoritative until the successor's one state commit: the
transition is first recorded `prepared` and the predecessor head is retained under a run-private ref with a create-only
`git update-ref` (expected old value: none), so a crash leaves the old run, a prepared transition that the next `succeed`
resumes, or the committed generation (old and new head OIDs and the ref in its `git` record). Every generation that
follows a review requires ONE fresh full review (primary and second opinion) naming it (`generation: <g>` on `gate
review`, no RETRY written, of exactly the candidate the generation recorded: a later change needs `succeed` again); there is no assessment and no review retention. A generation after a recorded RCA copies that RCA and its digest and answers the failed records it named (ASTF-137; `rca_required` while a due finding has no recorded, carried-out remedy; `succession_busy` while its remedy repair is open).
A base generation
invalidates every RED (evidence without its base binding included); a correction or mode generation invalidates the RED
whose recorded inputs changed (spec, overlaid inputs) and the RED of every node whose own writes (its test inputs, not a
dependent's implementation writes) the delta touches; the proof is always renewed; ship-ready refuses
`red_renewal_pending` and `review_generation_stale` until both are recorded for the new base. RED on a succession run runs
in an export of the approved base: a fresh `mkdtemp` directory in the OS temp dir (refused, `red_base_unsafe`, when that dir
is inside the repository or has an ancestor `node_modules`), written from raw blobs with no checkout, so no filter,
attribute, hook or config of the candidate repository applies, and verified against the base blob ids before RED; its path
is recorded in the run state and removed on every path (a crash leftover at the next `gate red`). Only the approved test
inputs are overlaid. The declared `config.redEnvironment.setup` steps then run there, inside `gate red` (a heavy command),
under the runner protocol: its pre-launch reconcile runs first (a live setup or RED group of the node, or a live holder of
its resources, refuses `runner_alive` / `resource_locked` before anything is removed or launched), each step holds the
node's resources and a persisted deadline, and a held lock is never overwritten. Setup and RED run with a scrubbed
environment (no `GIT_*`, `NODE_PATH`, `NODE_OPTIONS`, `npm_config_*`, `INIT_CWD`; `PATH` without entries in the
repository, its common dir or ending in `node_modules/.bin`; `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` and `TMPDIR` pinned
inside the export root). Every candidate-changed or candidate-deleted file inside the RED node's own writes (an implementation path excluded, per
path) is applied to the export, imported or not: a changed one is overlaid, a deleted one is removed (with every directory the deletions leave empty) and recorded as absent, so anything re-appearing at that path (a dangling symlink included)
invalidates RED. RED exports follow git: a directory exists only while it holds a tracked file, so a spec must not depend
on an empty directory; CI on a fresh clone is the arbiter. Every RED input the export copies (specs, imported helpers, own-write inputs) must
be part of the Git-defined candidate (on the base, or tracked or untracked-not-ignored in the candidate); a file that exists
only in the work tree (ignored, and not listed by candidate-id) makes the renewal refuse `red_input_not_in_candidate`.
A listed file that is not in the index and is ignored (`git rm --cached`, an ignore entry, the file left on disk) is
hashed by candidate-id but no SHIP commit can contain it (`git add` refuses an ignored path), so it refuses
`red_input_not_in_candidate` too; a force-added (tracked) ignored file and an untracked not-ignored file stay accepted. Every overlay path has one canonical
spelling (NFC, no `./`; absolute, escaping or NUL paths refuse `red_input_path_invalid`) and every input is read by one
reader whose membership is candidate-id's own (`candidate-id.mjs --entries`, additive: the listed entries the identity
hashes, so deletions, ignored files and the pinned exclusions are decided there): an unlisted path is refused
(`red_input_not_in_candidate`), a listed symlink or a symlinked component refuses `red_input_symlink`, and the bytes are
verified against the listed size and sha256 (`red_input_changed`); ship-ready revalidates the recorded overlay through the
same reader. The
export fails closed (`red_base_unsupported`) on a `.git` path in any case, a case-fold collision or an entry below a
symlink, and verifies each file's bytes and exec bit. Fidelity limits: LFS files are their pointer blobs as stored; `eol`,
`ident` and `working-tree-encoding` are not applied; gitlinks are empty directories; overlaid files are written without
their candidate mode. No declared environment gives
`red_baseline_missing` (Blocked), and the checkout's dependencies are never linked. The RED evidence records `parser: 2` and
its `base_tree` (overlay inputs with digests: a later change of an overlaid helper invalidates RED like a spec change). A
generation re-records only the fingerprints it authorizes (its recorded candidate and base deltas). If `succeed` is killed
inside `git update-ref`, `retained_ref_locked` names the stale `<ref>.lock`: once no git process runs, remove it and run
`succeed` again; the ref is written with `core.fsync=reference`. A spec importing a candidate-changed helper outside the RED node's writes
is refused (`red_helper_dependency`). Completed node outputs, attempts, the review chain, rounds and stage obligations are
kept; unit evidence is rebound through its own binding, and each unit the generation invalidates gets one re-check and
unit re-review that are not counted against the `unitRecheckCeiling` allowance nor as invalidations.

**Routine base drift** (ASTF-135, BRD 6.6, 9.9, 15.4, 15.5, 18.7; `scripts/base-recovery.mjs`, the supervisor's `basesync` op). It is
available BY DEFAULT: `init` (on every path, supervised or by hand) supplies `config.pinnedBase: { remote }` and
`config.succession: { version: 1 }` to a run that declares no succession when the run is durable, has no `config.repoIdentity`,
names its base branch in `config.base`, passes the pin's own local checks (`engine-base-read.mjs defaultRecovery`: the remote, the
declared `pinnedBase.remote` else `origin`, names one URL and no push URL of another repository; HEAD is on a branch; the base is
a branch name, not a remote-tracking ref such as `origin/main`), and either declares `config.redEnvironment` or can never run RED
(no node pins `redSpecs`, and no policy-2 RED runner an addendum could use). A declared value always wins. The supplied values
live in the run's `S.config` (with the matching policy version), never in the DAG bytes, the plan or START, so nothing is
re-approved. A SUPPLIED pin never stops an approved run: its refusal at `init` is a recorded skip (the run starts as approved,
without recovery), and a base branch the reachable remote does not have (`ls-remote --exit-code` exit 2) is `base_ref_missing`.
Only a remote that cannot be read, or whose tip is not fetched, refuses `init` (`base_remote_unavailable`, retried by the
supervisor, never recorded as a skip); before `init` the supervisor fetches the tip of the base named by a DAG that passes
init's own binding check (`engine-dag.mjs dagBinding`: its digest in the approved narrative, or in exactly one DAG_BOUND of the
run), with the same `baseTip` read, so a base that advanced after the workspace was made is pinned at its current tip. Every
base fetch (that one, a base move's, a dependent's merge commit: `base-recovery.mjs fetchObjects`) fetches objects only, from the
remote's one configured URL with an empty refmap and no FETCH_HEAD: no configured refspec ever moves a ref. A plan approved before
`RECOVERY_DEFAULTS_CUTOFF` is ADMITTED exactly as before this change (the DAG as written, its own base: every refusal it had, none
added), and what init supplies is applied only after admission, and a supplied pin only where the test-kinds declaration is the
same at the pin as at that base (the same blob, or absent at both; else `declaration_differs_at_pin`); a later approval is admitted on the effective config and the
pinned base. A pin is never supplied where a local base branch the ticket branch was cut from carries commits the remote lacks
(a pinned run's reassess would refuse it, `base_local_diverged`). `init` records `FACTORY_DEFAULTS` with
what it supplied, or the reason it supplied nothing (`declared`, `legacy_placement`, `repo_identity`, `base_unnamed`,
`base_not_a_branch`, `head_detached`, `red_environment_undeclared`, `remote_unresolved`, `base_ref_missing`, `base_unverified`,
`base_local_diverged`, `declaration_differs_at_pin`).
`preflight` reports the same decision as `base_drift_recovery` (a missing remote branch is found only by `init`'s pin read).
One predicate (`lib/red-environment.mjs`) decides whether a run that follows its base, declared or supplied, owes
`config.redEnvironment`: `preflight` and `wave.mjs one` refuse such a plan (`red_environment_required`), and `init` refuses it
only for a START after `RECOVERY_DEFAULTS_CUTOFF` (`engine-dag.mjs`; parked as permanent: only a re-approved DAG changes it), so an
earlier approval runs as approved and is never re-approved.
A ticket branch needs no upstream: the pin is the commit the remote's one URL names. A run initialized before this change keeps
its recorded `S.config` and is never converted: one pinned at `init` (ASTF-131) runs on its pinned runtime copy; one without
`S.runtime` runs on the installed engine, which reads its recorded config and supplies nothing after `init`. On a
succession run the supervisor recovers a moved base itself, with no owner RETRY and no new approval. It checks the remote base tip
(`ls-remote`, fetched when absent) only at check points: the first BUILD dispatch and each base-dependent gate (`gate red`, `gate
reassess`, `gate prove`, `gate ship-ready`) while nothing of the run is owed or live, before the first leg of a final review is
launched (a review whose legs already ran finishes on the base they saw), at `owner_publish` before anything is handed over or published (so SHIP_READY is
re-validated against the current base every tick until the hand-off, which also catches an Automatic merge `prevented: base_moved`
before the merge is armed again; a merge `prevented` only by `base_moved` on a succession run writes no terminal record), and for a dependent initialized on the old base whose dependency has merged (formerly
`base_sync_failed`). A dependent NOT yet initialized that `init` will pin is moved onto its merged dependency by a fast-forward of
its own branch only (`syncBase` with `pinned`; the local base branch is only checked for local-only commits, never written); an
unpinned one keeps the local-base fast-forward. A planning challenge (ASTF-140) is a check point too: drift is recovered before a
challenge is asked or its answer recorded, and each attempt records the base and generation it was asked on, so an answer given
before a move is never recorded for the successor candidate (it is asked again, unpaced); on a succession run an answer is
recorded only after a successful read shows the base unchanged (an unreadable base is the retryable wait `challenge_base_unverified`, never a `run()` stall). A tip that is the pinned one is no drift; an unreadable remote leaves the engine's own base checks in charge.
Every check runs before anything is written (planSync writes git objects only): the work tree is read as tree T (a temporary index,
`add -A`) and merged with `git merge-tree --write-tree --merge-base=<old base> <new tip> T` into tree R, and the ticket alone is
Blocked, nothing moved, on `base_rewound` (the old base is not an ancestor of the tip: a force-push or rewind is not routine),
`base_drift_protected_change` (an uncommitted change outside the approved writes that the incoming change touches),
`base_conflict_outside_scope` (a conflict outside the approved writes), `base_conflict_unsupported` (a conflict git leaves without
markers: binary, modify/delete, rename or type), `base_sync_staged_change` (staging that differs from both HEAD and the work tree,
which the index reset would lose; re-checked on resume), `base_sync_local_base` (a local base branch carrying commits the new base
lacks, checked before anything moves and again before the work tree moves; a local base merely behind it is left as it is) and `base_sync_would_overwrite` (the move would add a path
over an untracked or ignored file: `read-tree -m -u` overwrites an ignored file silently, so this is checked explicitly). Then
`succeed --prepare true` retains the current head, T, R and the new head N are journaled and pinned under run-private refs, and the
Git step applies the move: native two-tree `read-tree -m -u` from what the work tree holds to R, the branch moved by
compare-and-swap to N (the tip itself when nothing is committed; otherwise a merge commit `commit-tree <tip>^{tree} -p HEAD -p <tip>`,
so a pushed branch stays a fast-forward), the index set to N (the task delta stays uncommitted). The user's local base branch and checkout are never
written: every base read of a pinned run uses the pin, so a local base behind it is accepted (`localBaseMoved`), and the review
is given the verified merge base as its range. `succeed` then records the `{ kind: base }` generation: RED, the proof and SHIP_READY are
renewed by the normal gates, and a review already on the chain is renewed by the ONE fresh review the generation authorizes, never
retained. A conflict inside the approved writes is applied with its markers and recorded as corrective work through the existing
deviation route (`run-engine deviate`, one per owning node, brief under the run's supervisor directory); the supervisor drives it,
refuses review dispatch and publication while it is open (from the journaled conflict list, after a restart too), Blocks
`base_conflict_unresolved` when the work ends with a file still exactly as git merged it or with a conflict marker line left, and, after a review, records the
resolution with `succeed` again so the fresh review sees the resolved candidate. Each phase of the op is recorded (checked,
prepared, staged, applied, generation, deviated, done); a kill at any point resumes from the journal and the actual Git and engine
state (the Git step merges what the work tree holds with R over T, so a half-applied tree, a moved branch or a reset index all
complete; anything else in the way refuses). Publication after a base generation is keyed by the generation (`c<X>.g<g>`: an
unrelated move keeps the candidate id), the SHIP commit may sit on the generation's merge commit (a descendant of the merge base
with exactly its tree, `publish_parent_unrecognized` otherwise), the push is a plain fast-forward and the PR an earlier generation of
the ticket opened is reused, its body renewed (`gh pr edit`, never another PR); every publication child (any run) reads the base
again right before its remote write and waits (`base_moved` / `base_unreadable`, no effect) when it moved; once a move is recorded,
the predecessor generation's publication or merge ops still waiting are recorded `superseded`. A wave without publication
re-validates SHIP_READY the same way before the hand-off: behind the supervision claim, a fresh base check is required, the
hand-off is recorded in the journal (`handed_off`) and the run is then the owner's (a regressed engine state is the supervisor's
again); a drift it finds is followed by the ticket's own step. Every base move runs through a claimed, fault-handled ticket path. The Git step needs git 2.40 or later (`merge-tree --merge-base`;
`base_sync_git_unsupported` otherwise). A merge prevented by `base_moved` (with, at most, `pr_not_mergeable` of the old head) is
not terminal on a succession run. A run without `config.succession` (one `init` could not supply it to, or one initialized
before it did) cannot follow its base in-run (its RED would need D-RED's base export and its review a generation): at
`owner_publish` a moved base parks it `base_drift_needs_succession`, naming the recorded `FACTORY_DEFAULTS` reason (never handed
over, published or merged stale; the owner rebases and RETRYs). A ticket
already handed over under Owner Merge is the owner's (its work tree is cleaned after the hand-off). Recovery on a busy base can repeat at each check point (telemetry, no limiter).

**DAG** (`ship-ticket-engine-dag-v1`, `{schema, config, nodes}`). Unknown fields
are refused, never dropped.

- Concurrency bounds (ASTF-212): with no `config.width` the engine runs every ready, non-conflicting node. The bounds are the provider (a 429
  or quota reply cools the route and the node goes to an eligible one, never a node failure), the OS (a spawn that fails with EMFILE or EAGAIN
  returns no pid and is an infra retry), declared resource conflicts and write ownership; `config.width` is optional owner configuration for a
  known native limit. `config.hostClaimRequired` still needs an explicit width. Known limit: attempt-level write ownership excludes live
  siblings' declared write paths, so a stray write by one concurrent worker into a sibling's declared file is not attributed to the writer
  (any width above 1; declared conflicts still serialize).
- `config`: `provider`, `modelMap`, `permissionMode` (claude default `auto`; `bypassPermissions` and `plan` are refused), `billing`, `width`,
  `memoryBudgetMb` (legacy, accepted and ignored: no memory veto, ASTF-129), `timeoutMs` (optional duration estimate, recorded normalized to
  1 s..1 h; never a limit), `budget` (`{ticket_tokens, phase_tokens}`: token ESTIMATES, passive telemetry, see Token telemetry), `candidateExclusions` (exactly
  `.specs/plans/<TICKET>.md` and `session-log.md`, or absent; anything else is
  `dag_invalid` at `init`), `testCommands` (`{<name>: {cmd, args, format?}}`; an entry
  with `format` `tap|vitest-json|jest-json` is a RED runner, and `gate ship-ready`
  runs every entry as the local proof; On an Nx monorepo, the RED runner is the direct Vitest command (`vitest-json`), not
  Nx: Nx prints banner lines before the JSON, so `gate red` refuses it
  `unsupported_output`. "Direct Vitest" applies only when a vitest config exists for the project. An Angular project whose `test` target is
  `@angular/build:unit-test` has no vitest config; its RED runner is an `sh -c` wrapper with `format: vitest-json`:
  `sh -c 'f=$(mktemp "${TMPDIR:-/tmp}/red.XXXXXX") || exit 97; npx nx test <project> --skip-nx-cache --include=<workspace-relative spec> --reporters=json --outputFile="$f" >/dev/null 2>&1; rc=$?; cat "$f"; rm -f "$f"; exit $rc'`
  (it prints only the report file, which is jest-shaped JSON that `parseRunnerOutput('vitest-json')` accepts). Nx stays fine as a PROVE/proof command (measured on a dry run:
  direct Vitest RED accepted, Nx RED refused, Nx PROVE accepted). Choose it before
  approval, because `DAG_BOUND` fixes the runner.), `base`, `riskLabels`
  (ticket-level labels from the closed risk vocabulary plus `ui`; unioned with
  node `risk` for `gate ship-ready`), `acceptanceIds`, `unitRecheckCeiling` and `unitReview` (opt-in; [units.md](units.md)),
  `durableRun` (S1: absent or `{ version: 1 }` is the default durable run; `false` is the escape hatch to the legacy
  per-worktree placement, see Files), `stagePolicy` (PR-3: exactly `{ version: 1 }`, opt-in; see Stage obligations),
  `succession` and `redEnvironment` (PR-4b; `succession` is supplied by `init` by default where eligible, `redEnvironment` is declared
  by any durable DAG whose RED should follow a moved base; see Base and candidate succession and Routine base drift). Billing is
  `subscription`: the engine CLI has no API-billing switch, so every dispatch of a DAG with
  `billing: "api"` is refused (`dispatch refused: api billing requires allowApiBilling`) by design;
  `allowApiBilling` exists only for a library caller the user authorized.
- node: `id`, `deps`, `reads`, `writes`, `othersOwned`, `resources`, `risk`,
  `complexity`, `modelTier`, `estimatedMemoryMb`, `promptFile`,
  `phase` (`BUILD|PROVE|SHIP`; REPAIR is never a node: the engine dispatches repairs from review
  records only, so a REPAIR node is `dag_invalid`), `role` (`builder|repair|evidence`),
  `evidence`, `redSpecs` (`{ file, name, kind? }`; `kind` is a `*-spec` risk-evidence kind this spec proves), and the opt-in `unit`, `acceptance`, `checks` (see [units.md](units.md)); `redBaseline`
  (PR-4b, read on succession runs only, declarable on any durable DAG without `repoIdentity`: `[{ path, harness }]`, a designed baseline harness for a file the candidate adds).
- `acceptance` and `config.acceptanceIds` are legal on a DAG without units; [units.md](units.md) applies only when a node has `unit`.

`status` prints the compact `ship-ticket-engine-status-v1` view, including
`red_pending`, `budget` (`{ticket, phase, usage_unknown}` or null) and `telemetry_degraded`, and `truncated_outputs` only when an attempt's output passed the capture cap (below).

**Approval binding.** `init` recomputes the plan narrative digest (the plan
file with the text between the RUN-STATE markers removed) and requires it to
equal `approved_plan_digest` of this run's START event. The DAG file's digest
must be listed in the approved plan or recorded by exactly one `DAG_BOUND`
RUN-STATE event of the run, written at approval time before the first dispatch.
`DAG_BOUND` is never rewritten or superseded; rebinding needs a new approved
START. Digests are written `sha256:<hex>` (the skill's form); the legacy
`sha256-<hex>` spelling is normalized. Every mutating command (`drive`, `resume`,
`mark` and every `gate`) first re-verifies that the state belongs to `--run-id`
(`run_mismatch`) and both digests (`approval_mismatch`, `dag_mismatch`); a mismatch
mutates nothing.

**A technical refusal after approval is corrected, not re-approved.** When the approved
§3a block names a surface no node writes, `init` adds that exact path to one
implementation node's write set and records an ASTF-133 deviation
(`authorized_by: factory:init`) in the commit that creates the state. The plan, START,
the DAG bytes and both digests stay as approved; the review rules on the deviation like
any other. A path a deviation may never name (a candidate exclusion, a plan root, a git
directory, another owner's path, a directory) still refuses. Two more are recorded the
same way: a RED-capable DAG without `config.redEnvironment`
gets one (the lockfile's frozen install, else no step), and for a control catalog updated
after approval the approved bytes are kept for that ticket, found by digest in a pinned
runtime or the library's git history (`security-plan.mjs obligations` takes them with
`--catalog`); when they exist nowhere, `catalog_unavailable` holds that ticket alone. Never edit the DAG or the
plan to answer an `init` refusal. `preflight` still refuses before approval.

**Authority classes (ASTF-133, B-08).** `init` records `authority_model: 2`. `authorized_by` is then a
recorded declaration from a closed vocabulary (engine-authority.mjs `ACTOR`: `owner` or `factory`,
optionally `:<detail>`), not proof of identity: whether a line is authority at all stays the trust rule's
(appended while nothing dispatched could run; in a classed run, an observation made while a finished
attempt's leftover process group is still the same live group (its leader's start time verified, checked
before the plan is read) trusts nothing new; a reused id or an unknown probe does not hold authority back). A label outside the vocabulary
authorizes nothing. Routine technical authority is the Factory's (PO 2026-12-03): a `factory` RETRY
authorizes a new original review under the review gate's unchanged rules (probe P4 drift, security
remediation, an overflow FAIL), except that the engine refuses one that would re-review a candidate that
already FAILed review (the work must change first: a review FAIL is a judgment of the work, so
autonomy is never re-sampling reviewers until one passes); scope stays with the existing
downstream gates until ASTF-133's recorded technical deviations; an additive `SECURITY_ADDENDUM` (add-only) and a unit's RETRY (same no-re-review rule) take `owner` or
`factory`. No class, the owner's included, waives a mandatory requirement (BRD 7.4, ASTF-133): the security waiver,
the test-kind waiver and the unit clear are retired. Their legacy lines stay parseable in RUN-STATE and state, are
classified by nothing and authorize nothing, and a worker that appends one is still an ownership violation
(run-state.mjs `RETIRED_AUTHORITY_EVENTS`). Non-applicability is shown by evidence only (a dropped pair's cited
fact); a requirement that cannot be met safely blocks only its ticket. The engine
writes no authority line itself. `authority_model` is a state flag, not a policy version: a state without
it (a run initialized before ASTF-133) keeps the earlier rule (any non-empty label), and a new run's rules
are those of the engine copy it pinned at init (ASTF-131). In-scope security remediation and additive
controls are the Factory's since ASTF-134; a moved base is the Factory's (ASTF-135).

**Policy version (S-27 minimum).** `init` records two more state fields. `policy_version` is
the run's semantics version: `1` for the engine as it was before the field existed, `2` with
test kinds, `3` with a format-3 security block (security obligations), `4` with both, and `5` to `8`
for `1` to `4` with a pinned remote base (below). `skill_commit` is the git HEAD of the checkout that tracks the running `run-engine.mjs`. It
is the literal `unknown` for a copy install, for a copy nested untracked in another repository, and
when git fails. It names HEAD only, not uncommitted edits to the installed scripts. The repository
is found from the script's own directory: inherited `GIT_*` variables such as `GIT_DIR` are not
passed to git. The roadmap's S-27 AC3 says the commit is recorded in START, but it is recorded at
`init`, in engine state. START is an orchestrator-written RUN-STATE line, and the engine does not
write it.

This `policy_version` is the engine-state semantics version. It is unrelated to
`config.securityPolicy` (see [ship.md](ship.md)). Only the name is shared.

Every command that loads the state checks the run's version before anything else, using
`scripts/engine-policy.mjs` (`policySemantics`). Those commands are `status`, `resume`, `drive`,
`mark`, `rebind` and every `gate`. The carrier's REPAIR authorization and
`eval.mjs report` make the same check. A version this engine does not support is refused with
`policy_version_unsupported` and nothing is written. A `gate` reports the refusal as exit 2, and
every other command exits 1. `eval.mjs report` refuses the whole report, naming the ticket. A
present but malformed value is also refused. A state without the key is version 1 and is never
back-filled, so existing runs behave exactly as before. `archive` stays open, so a run that no
installed engine can resume can still be copied out.

**Runtime pinning (ASTF-131).** A run started by an engine with this change also keeps the code it
started on.

- **Pin.** CLI `init` (never an in-process library `init`, whose runs stay unpinned like every run
  before this change) copies the skill directory the installed engine runs from into a
  content-addressed store in the repository's git common dir,
  `<git-common-dir>/ai-skills/ship-ticket/runtime/<hex>/`. The copy holds every file except
  `*.test.mjs` and `*.test-helper.mjs` (only `scripts/` when no `SKILL.md` sits beside it), laid
  out as `ship-ticket/...`, plus `vapt/controls.mjs` and `vapt/controls.json` when they are
  installed beside the skill, because `security-plan.mjs` loads them through `../../vapt`. The
  digest is sha256 over each file's relative path and sha256, sorted by path.
  `.ship-ticket-runtime.json` inside the copy records its provenance (`skill_commit`,
  `source_clean`, `pinned_at`). It is not part of the digest and is published in the same rename
  as the copy. The first pin of a digest names the commit: a later checkout with identical bytes
  reuses the copy and its recorded commit, which still rebuilds the same bytes.
- **Init from the copy.** CLI `init` runs inside the copy it just made, so a run is initialized by
  exactly the code it records. Each engine records the digest of its own files when its module is
  evaluated. `init` refuses (`runtime_source_changed`, nothing recorded) to pin bytes that differ
  from the code it is running, for example after an update landed between loading and pinning. `skill_commit` comes from the provenance file, because git cannot
  name a commit inside the copy. The state records `runtime: { digest: "sha256:<hex>" }` beside
  `skill_commit`.
- **Every later command.** The installed `run-engine.mjs` reads the state, verifies the copy's
  bytes against the digest, and calls the copy's exported `cli(argv)` in the same process (same
  pid, process group and lock identity). The copy then owns the whole CLI contract: output,
  stderr and exit code. `cli(argv)` is the frozen handoff interface between engine versions. An
  explicit `update` therefore never changes what an active run executes, and a new run starts on
  the updated version.
- **Guard.** A run that records `runtime` is acted on only by code loaded from that digest's store
  copy (`.../ai-skills/ship-ticket/runtime/<hex>/ship-ticket`) whose bytes had that digest when it
  loaded (`checkRuntime`; `runtime_mismatch` otherwise). The installed skill never executes a pinned
  run, even at identical bytes: a long-lived process can hold modules of two versions, one imported
  before an update and one after it, and only code loaded from a content-addressed directory cannot
  mix them. The run's identity reaches the guard on every path that acts on a run:
  - the engine's locked state load and `archive --retire`;
  - `carrier.mjs` dispatch, every phase, and its REPAIR authorization (`readRunState`);
  - `merge-ops.mjs`, at the engine state it reads from its input (held, nothing acted on);
  - `publish-ops.mjs`, at the publication spec, which names its ticket and worktree (`not_applied`;
    a spec that names no run, written before this change or by hand, is never published: `bad_spec`);
  - `merge-ops.mjs probe`, whose input names the run (a wait, never a verdict);
  - the supervisor's per-ticket step (parked), and host-claim reclamation (a claim whose run is pinned
    to another version is kept, never judged).
  `readRunState` is the one guarded read, with three outcomes: no state, a state this code may act
  on, or a refusal (`state_placement_ambiguous`, `state_unreadable`, `runtime_*`).
  `run-engine-runtime.test.mjs` lists every module that resolves engine state itself, with the
  reason it cannot act on a pinned run with other code. A new resolver fails that test until it is
  guarded and listed.
- **One CLI entry rule.** `harness.mjs` `isEntrypoint`, which every script's CLI entry already
  calls, runs a script whose argv names a pinned run from that run's copy instead. The argv names a
  run by `--repo <dir> --ticket <key>`, or by an approved plan's path (`--plan` or `--run-state`,
  `<repo>/.specs/plans/<ticket>.md`): `brief.mjs build`, `ship-ready-check.mjs`, `security-plan.mjs`.
  Only the script's own flags count: those after `--` belong to a wrapped command.
  `fast-checks.mjs verify` and `base-drift.mjs` name no run: they evaluate a worker report or the
  repository, not engine state. The same script of the copy runs as a child, with the same argv, environment and
  stdio. Its exit code is returned, and a signal that ended it ends the caller too. An unresolvable
  pin exits 2 with the refusal on stderr. `run-engine.mjs` hands over in process instead. This is
  the convenience path; the guard above is the enforcement.
- **Waves.** `supervisor.mjs tick|sweep` and `wave.mjs verify|status` choose the wave's version
  from the manifest's raw ticket locators, before their own code reads or validates the wave or
  touches the journal (`waveRuntimeChoice`). They then run the same command from the copy its runs
  are pinned to. A wave whose runs are pinned to several versions is refused before anything is
  settled or written (`wave_runtime_mixed`): a wave runs on one version, and a mixed wave's sweep
  and status are the owner's, ticket by ticket. A ticket whose worktree is gone while ops of it are
  unsettled is parked alone (`version_unknown`, `out.version_unknown`; ASTF-148): its version cannot be
  shown, so nothing of it is settled, signalled or driven, while the wave's other tickets continue. `wave.mjs` `readTicket`, `verifyWave` and `waveStatus` follow the same choice,
  read-only (a missing copy is reported, never rebuilt there). A library call of `tick`/`sweep`
  with injected dependencies is refused rather than handed over without them.
- **Library callers.** `engine-accepted.mjs` `readRun`, which the supervisor uses, hands a pinned
  run's accepted view to the copy's own `readRun`, along with any injected `statusFn`. When the
  copy cannot be resolved, the view is a stop (`runtime_unavailable`), never this code's view. No
  runtime module inits a run in-process: an in-process library `init` is unpinned, and only CLI
  `init` pins.
- **`runtime` command.** `run-engine.mjs runtime --repo --ticket --run-id` prints `pinned`,
  `runtime`, `skill_commit`, `skill_dir` and `scripts_dir` of the code that executes the run.
  References are read from `skill_dir` (SKILL.md).
- **Missing or altered copy.** A missing copy is rebuilt when the installed skill has exactly that
  digest. A present copy that fails verification, or lacks its provenance, is never repaired or
  moved: a run may be executing from it. The command is refused with `runtime_unavailable`, naming
  the directory to delete once no run of that version is active (it is then rebuilt). Nothing is
  written. A `gate` reports it as a gate refusal, exit 2; other engine commands exit 1. The message
  names the commit to check out, or says to archive the run when the install was a copy with no
  commit. A plain `archive` runs from the copy when it is usable and on the installed engine
  otherwise, so a run whose copy is lost, or whose `runtime` is malformed, can still be copied out.
  `archive --retire true` rewrites the run, so it always needs the run's own version.
- **Fall-through.** Until a state is seen to carry `runtime` (no repository, no state, an
  ambiguous placement, unparsable JSON), the installed engine runs and reports the problem as
  before. A run whose state has no `runtime` (started before this change) runs on the installed
  engine and is never back-filled. `preflight` writes no run and always runs installed.
- **Boundary.** The guarantee covers the documented invocations (SKILL.md and these references),
  the launchd jobs and what they spawn. A program that imports this skill's modules in-process (an
  in-process library `init` is unpinned), or hand-writes their inputs, is outside it, as is a
  same-user edit of `state.json` (above) or of the permissions of the run's files and directories.
  A state that may exist but cannot be examined is refused (`state_unreadable`), never taken for
  "no run".
- **Trust.** The bytes are verified when a command starts. Later loads (lazy imports, spawned
  scripts) re-read the files and are not re-verified. The store sits in the same user-writable git
  dir as `state.json` and has the same trust level: a same-user process can rewrite either.
- **Housekeeping.** Staging directories of killed materializers are swept on the next pin. A copy
  is published only into an absent path (a temporary directory, then one rename); when two
  processes race, the loser verifies the winner's copy. Old versions are not removed: about 3.4 MB
  per version per repository.
- **Continue after a verified Factory correction.** Ordinary installation and resume keep the original pin.
  When explicitly authorized to apply a compatible correction to interrupted work, keep the wave, journal,
  worktrees, databases and evidence. Stop the affected wave with `supervisor.mjs stop --wave <manifest>`
  and let outstanding operations settle. Read the original digest with `run-engine.mjs runtime`. Check the
  correction against the run's policy and the evidence it touches. From the verified installation run
  `supervisor.mjs handover --wave <manifest> --from sha256:<original digest> --reason "<fix and evidence impact>"`.
  Use the original `--state-dir` if specified. The command verifies the old and new copies and records each
  change under the existing locks. It leaves the wave stopped. After interruption repeat that command
  with the same installation. Resume with `supervisor.mjs run --wave <manifest>` only when authorized.
  A recovered classification remains an untrusted claim for fresh reassessment and independent review.
  Retain applicable results. If a correction invalidates proof or review, use the affected gate's normal
  invalidation and verification path before relying on those results. Do not transfer incompatible evidence
  or routinely archive, replan or repeat completed engineering work for a runtime fix.
  When the owner changes model routing for interrupted work, add `--model-map <file.json>` to the same command (the
  run's current digest is a valid `--from` when the installation did not change). The file replaces the whole
  `config.modelMap` of every run in the wave; map `strong`, `balanced`, `economy` and `inherit`, since an unmapped tier
  uses the run provider's default (`strong` has none). The approved DAG, plan, START and manifest `review_routes` are unchanged, the old and new maps are
  recorded, and the same command with the earlier map restores it.
  Review routes change with `--review-routes <file.json>`: an ordered list of `{ role, provider, model }` (`primary`,
  `second_opinion`, `plan_challenger`) that stands in for the whole manifest list for legs not yet assigned. It is kept in
  the wave journal; the bound manifest is not edited, and a recorded leg keeps its route. List order is preference, and its
  `primary` routes come before the strong tier. A later handover without the flag keeps it; `[]` restores the manifest's.
  An approved wave that never ran takes either file the same way, with no stop first. A ticket with no run state yet gets the
  `--model-map` at its supervised `init` (`model_map_pending` names it); the approved DAG is not edited. Files handed over
  before the first run are bound to that manifest: if it changes, the run is refused `route_handover_stale`.
- **Install side (`scripts/cli.mjs`).**
  - A copy promotion records the hash it is about to land (`pending`) in the manifest, written
    atomically, before the swap, and does not start if that write fails. An update killed after
    the swap is then still recognised as this library's install, even if the source moved on
    before the next update. A copy whose bytes match `pending` becomes the baseline before the next
    `pending` is written.
  - A link install's `git pull` killed mid-checkout leaves `.git/index.lock` and some files at the
    upstream version. While the lock exists, every `update` path that copies from the checkout
    (pull, `--no-pull`, no upstream) refuses: exit 1, nothing synced. `update` never removes the lock
    and never restores files itself: nothing proves on every platform that the holder is gone, or
    that a difference is the pull's and not the user's. The message gives the owner the recovery.
    Copy installs roll back by themselves (the staged swap and `pending`); a link install's killed
    pull is the owner's to resolve. Active runs are unaffected either way: they run from their copy.
- **Rollback boundary.** An engine without this change ignores `runtime` and runs a pinned run on
  the installed code, as every engine did before. The pinned copies are inert files. Deleting
  `runtime/` only forces a rebuild, or a `runtime_unavailable` refusal, for runs that need them.
- **Traceability.**
  - Engine usage rows carry the run's `skill_commit` and `runtime_digest`.
  - Carrier usage rows carry the carrier's own `skill_commit`.
  - Run-log start and end rows carry the writer's `skill_commit`: a pinned copy's recorded commit, a
    checkout's HEAD, or `unknown` for a copy install.
  - S-04 measurement rows (`event`, `close`, `abandon`) keep their closed schema and carry no
    version field. They carry the `run_id`, whose state records the commit and digest.

The policy version still matters: it records which semantics a run started under. A later
change to semantics must add a version and keep the old version's code path reachable through its
flags. Otherwise it must drop the old version, so that old runs are refused rather than silently
re-interpreted.

To roll back, revert the PR and check out the earlier commit in the installed checkout
(`git -C ~/.ai-skills checkout <prior main>`). Runs that the newer engine stamped with a version
the older engine lacks are then refused, not resumed.

S1 rollback boundary (durable runs, policy versions 13-24): an engine without S1 (for example 705ae1b) does not refuse a
durable run; it cannot see it. It looks only at the legacy `--git-path` placement, so it reports `no_state` and would `init`
a second, legacy run of the same START beside the durable one (duplicate dispatch); back on S1 the ticket is then refused
as `state_placement_ambiguous`. Before rolling S1 back, finish or `archive --retire true` every durable run, and never
re-`init` one on the older engine. A run approved before 2026-12-10 that must stay readable by an engine without S1 was started under the escape hatch
(`config.durableRun: false` in the DAG, or `SHIP_TICKET_PLACEMENT=legacy`); a later approval cannot use it (`durable_hatch_retired`). Lock and recovery-marker records keep the
705ae1b representation of `process_start_time` and carry the S1 canonical start time in a separate `start_identity`, so an
engine without S1 contending for the same lock still sees a live S1 holder as live.

Reverting this change itself removes the check, and the extra fields become inert. Before a later
slice adds version 2, that revert is safe. After it, the revert would let an engine that knows
nothing of version 2 resume a version 2 run. Never revert a version table that is already in use.

Limits:
- A same-user edit of `policy_version` in `state.json` is neither detected nor prevented. The state
  file is the trust anchor, and any process of the user can rewrite it.
- S1: versions 13-24 are 1-12 plus `durableRun` (every new run; the escape hatch records 1-12). A run's `durableRun` flag,
  its `S.durable` record and its placement must agree at every load (`durable_state_missing` otherwise).
- PR-3: versions 25-48 are 1-24 plus `stageObligations` (core rows derived from 1-24, so S5's twins 125-148 follow).
  Composition order: every core flag, then the stage twin (+24), then the early-checks twin (+100). `init` records it for a
  DAG with `config.stagePolicy`; an engine without PR-3 refuses such a run (`policy_version_unsupported`). The flag,
  `config.stagePolicy` and `S.stage` must agree at every load (`stage_state_missing` otherwise).
- S5: every core version v (< 100) has an early-checks twin v + 100 (the same flags plus `earlyChecks`), derived from the
  core table, so it composes with any later core flag. `init` records it for every new run; an engine
  without S5 refuses such a run (`policy_version_unsupported`). The flag and `config.earlyChecks` must agree at every load
  (`early_checks_state_missing` otherwise). The offset is a ceiling on the core table: building the table refuses
  (`policy_table_ceiling`) a core row at or above 100, so a later doubling that grows the core past 99 rows must move the
  offset first.
- PR-4b: every row of the merged table that is pinned and durable without repoIdentity (17-20 and their stage, early-checks
  and host-claim twins) has a succession twin v + 400 (the same flags plus `succession`), derived outermost and recorded
  last, so it composes with every other flag. An engine without PR-4b refuses such a run (`policy_version_unsupported`).
  The flag, `config.succession` and `S.succession` must agree at every load (`succession_state_missing` otherwise).
- The resolved semantics (`E.policy`) are consumed by the test-kind activation (`testKinds`) and by
  the check that a run's §3a block format matches `securityObligations`. Tests cover recording,
  preservation and enforcement, including commands that refuse when the recorded version's
  capability flags disagree with the run's state. The first
  slice that adds version 2 must add the test that a version 1 run still takes the version 1 path.
- The R0-S candidate (`ais-p0` `a890b0d`) will conflict with this change mechanically: three hunks
  in `run-engine.mjs` and one in `run-engine-record.test.mjs`. Resolve each by keeping both sides.
  The candidate's `skill_revision`, recorded at enrollment, duplicates `skill_commit`.

**Pinned base (S-12).** A DAG with `config.pinnedBase: { remote: "<name>" }` (exactly that
shape, bound by the DAG digest when declared; `init` supplies it with succession by default where eligible, see Routine base
drift) pins the run's base at `init`. The base branch is
`config.base` when it names a branch, else the default branch the remote names
(`git ls-remote --symref <remote> HEAD`). Its commit is the one the remote names now
(`git ls-remote`), never a local ref. The state records
`base: { remote, identity, ref, sha, merge_base, pinned_at_seq }` and a `BASE_PINNED` event, and the run
records policy version 5 to 8. From then on every base read of the engine (the candidate id, RED and
unit evidence bindings, the test-kind declaration, the reassess diff) uses `base.merge_base` through
one accessor (`baseRef` in `engine-dag.mjs`), so a stale or moved local `main` never changes what the
run measures. That is the TICKET-B latch: a local `main` 26 commits behind origin put the upstream
files into the candidate, and the first `gate reassess` recorded a permanent REAPPROVAL.

`init` refuses, writing nothing:
- `remote_ambiguous`: several `remote.<name>.url` values, several push URLs, or a push URL that is
  neither the fetch URL nor the same repository (checked whatever host the fetch URL names).
- `base_unverified`: no configured URL for the remote (git would read the bare name as a local path,
  such as an in-tree `origin` directory), a detached HEAD, or no history shared with the remote base
  (a ticket branch needs no upstream, ASTF-135: the Factory creates and publishes it without one).
- `base_remote_unavailable`: offline, no such remote or branch, no default branch, or the remote
  commit not fetched yet.

A local `config.base` branch that carries commits the pin lacks (local-only or diverged) is reported as an
advisory `BASE_LOCAL_DIVERGED` event, and the run proceeds. One merely BEHIND the pin (its tip an ancestor of the
pinned merge base: a checkout not pulled yet) is accepted everywhere (ASTF-135): every base read of the run uses the
pin, never the local ref.

`gate reassess` re-reads the remote first. None of its refusals latches (`S.security` is not
written), and each is a judgment point:
- `base_remote_unavailable`: fetch and retry.
- `base_moved_remote`: the remote base no longer descends from the pinned commit (a force-push).
- `base_moved_local` with `expected` (the pinned merge base) and `observed`: either the local base
  branch carries commits the pin lacks (reset it, or the owner decides, then retry; a local base merely behind
  the pin is not refused), or the branch merged or rebased
  onto another base mid-run. In that case, archive the run and start a new one, which pins again
  (on a `config.succession` run: record a successor generation instead, see Base and candidate succession).
  The pin is never moved silently.

A remote that advanced with commits the branch lacks has no effect. `status` shows `base_advanced`
in its advisory `base` block, which is never a judgment. A real unapproved delta measured from the
pinned merge base still gives REAPPROVAL.

Every git read derived from a pinned base runs hardened (`engine-base-read.mjs`): no inherited
`GIT_*` variable (so `GIT_DIR`, `GIT_WORK_TREE`, `GIT_CONFIG*` and the like never redirect it), replace
refs off and grafts off. The remote is always given by its one configured URL, never by its name.
`engine-base.mjs` keeps its ported `authGit`; the environment it runs under is supplied by the caller.

A partial pin is never resumed (`base_state_missing`): the policy flag, the `base` key and
`config.pinnedBase` must come together, and `S.base` must be exactly
`{ remote, identity, ref, sha, merge_base, pinned_at_seq }` with full SHAs. A pinned run never falls
back to a local ref. An engine without S-12 refuses a pinned run with
`policy_version_unsupported`. Rollback is the flag: archive the run and start a new one without
`config.pinnedBase`.

Limits:
- The remote is reached through the repository's git config, so a same-user `insteadOf` or
  `remote set-url` can redirect it.
- `ls-remote` uses the user's git config and credential helpers. Inherited `GIT_SSH_COMMAND` and
  `GIT_ASKPASS` are not honored for these reads. The hermetic git runner (S-02a0c) is not used yet.
- Without `config.repoIdentity`, the base is checked at `gate reassess` only (and reported by
  `status`), so a pinned run without `config.securityPolicy 2` gets the accessor but no base check.
- Without `config.repoIdentity`, a remote URL re-pointed at another repository mid-run is not
  detected. With it, the URL is `identity_changed` at every gate (below). A second URL added mid-run
  is refused at the next reassess.
- `state.json` is same-user writable: a tampered but well-formed `S.base` is trusted.
- `base-drift.mjs` is unchanged. It is the standalone, advisory local-ref check that the briefs use.

**Repository identity (S-28a, opt-in).** `config.repoIdentity: true` (exactly `true`, never
defaulted, bound by the DAG digest) requires `config.pinnedBase`. It binds the run to ONE GitHub
repository, trust on first use at `init`. The identity of record is `S.base.{ remote, identity }`,
and no other key holds it. Every remote URL value of the run (fetch and push) goes through ONE strict
parser, `strictGithub` in `github-identity.mjs`. It accepts `https://github.com/<o>/<r>`,
`ssh://[user@]github.com/<o>/<r>` and `[user@]github.com:<o>/<r>` (optional `.git` and `/`). It refuses
any other host, any port, plaintext `http://` and `git://`, an https user part (`https://evil.invalid#@github.com/...`
reaches another host), a user, owner or repo starting with `-`, `.` and `..`, and anything after the repo.
`repositoryOf`, which runs without the flag use, is unchanged. `init` refuses `identity_unbound`,
writing nothing, when the remote names no repository on github.com. It refuses `remote_ambiguous` for
several fetch or push values, or a push value naming another repository. Otherwise it records an `IDENTITY_BOUND` event
and policy version 9 to 12, which is the pinned version 5 to 8 plus `repoIdentity`. An engine without
S-28a refuses 9 to 12 with `policy_version_unsupported`, and never reads such a run as a plain pinned
run.

Each check takes ONE snapshot: the remote's `url` and `pushurl` values from ONE `git config -z
--get-regexp` process, read-only and hardened. The values are NUL-separated, so a value holding a
newline cannot forge a key. The remote name is regex-escaped. Every scope counts (system, global,
local, worktree, `includeIf`), and any git failure is refused. The identity is compared from that
snapshot, and the base is then read by the snapshot's URL: no consumer re-reads the configured URL.
Init, reassess, review and confirmation take one snapshot each; ship-ready takes two, one before its
proof and one after it. The snapshot covers those values only. `ls-remote` is a separate git process
that reads config itself (`url.*.insteadOf`, `http.*`, `core.sshCommand`). At reassess, S-12's own
base check (`pinnedBaseRefusal`) runs by the snapshot, so both modes share one base check.

| Gate | Check, in order | On a pass |
|---|---|---|
| `gate reassess` | the identity, first (so nothing is sent to a re-pointed URL), then S-12's base check | as before |
| `gate review` (original) | the identity, then the remote base against `S.base` (the pin), the merge base, and the local base branch | `S.freeze.base` = the remote head now; `BASE_FROZEN` event |
| `gate review` (confirmation) | the identity, then the remote base against `S.freeze.base` | nothing new |
| `gate ship-ready` | the identity, then the remote base against `S.freeze.base`, before the proof runs and again after it (a proof command can re-point the remote or move the local base; the proof is then dropped) | `S.ship_ready.base` = the freeze base |

The freeze base is exactly `{ remote, identity, ref, sha, merge_base }`. A repair re-freeze keeps
it. SHIP_READY binds it and does not adopt a head that advanced after the freeze. A RETRY re-freeze
of the same candidate moves it.

New codes: `identity_changed` (the remote names another repository, another host or a port, or none), `identity_unbound`
(`init` only) and `identity_state_missing`. The base checks reuse `remote_ambiguous`,
`base_unverified`, `base_remote_unavailable`, `base_moved_remote` (a rewind below the freeze sha)
and `base_moved_local`. Every refusal is a judgment point and none latches. The gate records only
its `GATE` line: no freeze, SHIP_READY, review record, proof or security record. To recover,
restore the URL and retry. A `base_moved_remote` after the freeze needs a factory RETRY (the new
original review freezes the head as it is then). A moved merge base needs a new run.

The load invariant `identity_state_missing` is one-way. The policy flag and `config.repoIdentity`
must agree, and under the flag `S.base.identity` must be non-null and every non-null freeze and
SHIP_READY must carry an exact base record. The converse does not hold: a version 5 to 8 run on a
GitHub origin records an identity too.

With the flag off, the engine behaves as before, byte for byte: no `freeze.base`, no
`ship_ready.base`, and no identity event. Rollback is the flag.

S-28a limits:
- The identity is the CONFIGURED URL. The endpoint behind it is not proven: `url.*.insteadOf`
  applies when `ls-remote` (or a fetch) runs, credential helpers are not checked, and the
  `ls-remote` answer is not attested.
- `pushInsteadOf`, `branch.*.pushRemote` and `remote.pushDefault` are not bound. The engine never
  pushes; binding a push target is S-28b's publication binding.
- The "one snapshot, nothing is sent to a re-pointed URL" guarantee holds for the GATES (init,
  reassess, review, confirmation, ship-ready). `status` is an advisory read (OD-10): its `base` block
  still reads the configured URL. On a run whose origin was re-pointed, it can therefore contact the
  re-pointed URL and report that remote's head as an advisory. It decides and writes nothing, and
  the next gate refuses `identity_changed`. Binding `status` to the snapshot is left to S-14, which
  derives the status advisory.
- A proof command that adds `url.<other bare>.insteadOf <the run's URL>` still reaches SHIP_READY.
  `ls-remote` is given the run's URL but is served by the other repository. `ship_ready.base` stays
  the freeze sha, so the other repository's head is not adopted.
- A same-user rewrite of `state.json` together with the URL is not caught.
- Nothing is re-read between two gates, so a change made between gates is caught at the next one.
  Ship-ready, which no gate follows, reads both again after its proof.
- Not in S-28a: enrollment, review freshness, the publication/PR half, and a `status` advisory.
  These belong to S-28b and S-14.

**Lock and persistence.** Every mutating command takes one lock file created
with `O_EXCL` holding `{pid, process_start_time, host, run_id, nonce}`, and
releases it on every exit path. On `lock_held` wait for the holder and retry; never delete the lock file by hand. Only the same host may recover it, and only when
the PID is dead or alive with a different known start time (PID reuse); a live holder
whose start time cannot be read stays `lock_held`. A foreign-host
or malformed lock is refused with a recovery instruction, and concurrent
recovery is decided by an `O_EXCL` recovery marker. A sink that fails (an unwritable log or plan) never fails the
command: the event stays in the outbox, `status.telemetry_degraded` names it, and the
next command or `resume` replays it.

**Launch handshake and quiescence:** details and `retire()` in [harness-internals.md](harness-internals.md).

The launcher keeps at most 32 MiB of
stdout; past it the envelope records `truncated: true` and the full `stdout_bytes` (CodeRabbit
B12, owner decision: flag, do not fail). The attempt's outcome is decided exactly as without the
flag; workers, RED, proof and unit-check runners carry it on their attempt envelope, and
`status`/`eval` list them as `truncated_outputs` (`{attempt_id, kind, node, stdout_bytes}`). The state commit refuses (`unquiesced_exit`) to persist a terminal attempt that did not pass through it;
a state file written before that rule is refused at load (`legacy_state`; it is never deleted:
`archive --retire true` first refuses unless the process group of every attempt it names, and of each
of its attempts in a live status, is proven gone (a recorded process group the probe definitely finds
gone; anything else leaves it as it is), then copies the files out untouched (`original`), then makes
the retire archive and moves the state into it; a new run of the same approved plan adopts its work
with `adopt --from <archive>`). Retries cover only spawn failures and provider errors with proven
quiescence and no relevant writes. A new cause can be retried even after a different one. A tree-kill alone never retries (no
attempt is ever ended by elapsed time).

**Ownership.** Worker snapshots include the ticket plan file; its only allowed change
is a verified RUN-STATE append (`run-state.mjs` `runStateAppendOnly`), so a worker that
edits the narrative is an `ownership_violation`. A worker's verified append is kept
auditable as a `PLAN_APPENDED` engine event; a worker append of `START`, `DAG_BOUND`,
`RETRY` or any other authority event (a retired one included), of a line starting with `{` that is not JSON, or of any line break other than `\n` /
`\r\n` is an ownership violation (`run-state.mjs` `workerRunStateAppend`, for engine and carrier
dispatches alike). RUN-STATE readers split lines on every break a common reader honours (list: [harness-internals.md](harness-internals.md)). A block holding one of those (other than `\r\n`), or a
`{` line that is not JSON, is `run_state_malformed`: every mutating command refuses until the
owner normalizes the plan file. So is any marker count other than exactly one BEGIN followed by
exactly one END (a duplicate or stray END, a second BEGIN, a missing END, a marker inside an
event's JSON); the carrier's `verifyApproval` refuses the same blocks. The refusal says how to repair the block: in a separate edit, deleting a non-JSON `{` line
rather than editing it into JSON, then re-appending any owner event as a new, distinct line once
nothing is live. `RETRY` and `DAG_BOUND` authority stays the orchestrator's RUN-STATE write,
and the engine honours an authority line only from
`state.authority.trusted` (`engine-authority.mjs`). At the start and end of every locked
command it classifies each new `START`/`DAG_BOUND`/`RETRY`/`SECURITY_ADDENDUM` line (a retired line is not classified): trusted only when no attempt
(worker, RED runner or proof runner) was started since its last quiescent observation,
otherwise `untrusted` (listed in `status.authority_untrusted`). Any dispatched code (a worker,
a RED spec, a proof command) that appends one is therefore never honoured; an owner line
appended while something dispatched is live is also untrusted, and the owner re-appends a
distinct line (for example with a timestamp) once `status` shows nothing live. When git cannot produce a snapshot
the result is `ownership_unavailable`, never clean.

**Staleness.** A completed node stores fingerprints of its declared reads and
writes (existence, type, mode, content hash; never mtime). On `drive` or
`resume`, a changed input or output marks the node and its dependency closure
`stale`; stale nodes re-run automatically only before the REVIEW freeze.

**REVIEW freeze versus finding-bound REPAIR.** After the freeze (`gate review`
records the frozen candidate), drift is a judgment point (`post_freeze_drift`).
`gate ship-ready` refuses with it too (exit 2, a judgment point) while any done node's declared
input or output differs from the fingerprints it was built with, including an input edited after
the last `drive` and before the final review froze the candidate (AIS-HARNESS-3 Wave 3.5).
Recovery from `post_freeze_drift` (the reason text is unchanged): revert the drifted path to the
bytes the node was built with, and the judgment clears on the next command. When the drift came
after the freeze, the work tree is then the frozen candidate again and the run continues. When it
came before the final review (the review froze the drifted tree), the reverted tree is no longer
the reviewed candidate, so ship-ready refuses `candidate_mismatch`: the owner appends a RUN-STATE
`RETRY` and a new original final review is recorded on the reverted tree. A final review FAIL does
not recover it by itself: while the judgment stands `drive` dispatches nothing, the repair included.
**Before removing the ticket worktree: `archive`.** For a legacy run (before S1, or under the escape hatch) the state
file, engine log and usage ledger live in the work tree's own git dir, so `git worktree remove` deletes them (TICKET-A
lost its token and timing data that way; a durable run's files are in the common dir and survive it). Run `run-engine.mjs archive` first: it copies them with a `manifest.json`
(sha256 per file) to `<git common dir>/ai-skills/ship-ticket/archive/<ticket>/<run-id>-<n>/`, never
overwriting an earlier archive. It is owner-invoked, takes the lock but changes nothing in engine state, refuses another run's id (`run_mismatch`), and does not copy
`.attempts/` (envelopes and outputs) of a legacy run; for a durable run it also copies `attempts/` to
`<archive>/outputs/attempts/` with an `outputs.json` sha256 list (`manifest.json` is unchanged), and `--retire true` moves the
live `attempts/` into `<archive>/retired/attempts/` before any engine file. Retention: these copies include every worker's
raw stdout (`.out`), which may contain secrets; they stay under the git common dir (never committed) until removed by hand,
like the rest of the archive. `usage.jsonl` is copied as it stands: run `archive` when nothing is dispatching or importing usage,
or its last line may be a partial record (the manifest hashes the copy, not a repaired file).
`archive --retire true` (S-13a) is the one exception to "changes nothing". In order: it refuses, before anything is copied or
written, while any attempt is live or not proven quiescent (`retire_live_attempts`; ASTF-173: an attempt of a `legacy_state` is
quiescent once its recorded process group is proven gone, recorded as `legacy_quiesced` in `retire.json`), and from another
worktree while the RUN-STATE observation is not complete (`retire_unobserved`: add the worktree again at its recorded path and
retire from there); then it copies the files out untouched (`original`, a plain archive of the original bytes); then it
finishes the RUN-STATE authority observation of the live state and persists it (a crash after a quiescent commit and before a
command's final observation leaves lines unclassified), makes the retire archive (refused when the live bytes differ from it:
`retire_mismatch`), writes `<archive>/retired/retire.json` (run, final
seq, state digest, whether an authority record existed), then RENAMES (never deletes) the live engine log, usage ledger and
state, the state last, into `<archive>/retired/`, so a new run of the ticket can `init`. A crash between renames leaves the state live; `archive --retire true` again completes it.

**Run adoption (`adopt`, S-13a, same base).** A new run can take over the still-valid work of an archived run of the same
ticket and approved plan instead of re-dispatching it. Flow: `archive --retire true` the old run; the owner appends a new
`START` of the new run for the same narrative (that START is the approval: `adopt` has no authority of its own); `init` the
new run; `run-engine.mjs adopt --from <archive dir>`; then `drive`. Placement is the adopting run's own property (S1): a pre-S1
or escape-hatch archive (policy 1-12) is adoptable into a default durable run (13-24) and back. `adopt` runs only right after `init` (zero attempts, every
node pending, no RED, freeze, review or earlier adoption: else `adoption_window_closed`, also what a second or concurrent
`adopt` gets) and writes one atomic commit or nothing. The source must be FINAL: the completed `archive --retire true` of its
run (retire record and retired state present) holding that run's latest state; an earlier or plain `archive`, a retire that
crashed before renaming the state, or an archive superseded by a later state of the run is `adopt_source_not_final`. A copy of
the archived state is observed against the current plan before any check, so a line that appeared while its work could run is
untrusted even when its own observation never finished; a source without a complete observation is
`adopt_source_unobserved`. Whole refusals (exit 1, nothing written): `--from` not a run archive directly under `<git common dir>/ai-skills/ship-ticket/archive/<ticket>/` after resolving symlinks (`adopt_source_outside`); a
manifest or file that does not verify (`adopt_archive_invalid`); a live or unretired archived attempt (`adopt_source_live`); a
different plan digest (`adopt_plan_mismatch`: cross-plan adoption is refused); policy semantics that differ other than the
pinned base and the repository identity flag (`adopt_policy_mismatch`); under `config.repoIdentity`, an archived run whose
`S.base` names another repository than this run's (`adopt_identity_mismatch`, R14; an archive naming none is adopted, and a
flag-off run never gets this refusal). Adoption never touches `S.base`, the `IDENTITY_BOUND` note or a freeze base, so every
later identity check of the adopting run is unchanged; units on either side (`adopt_units_unsupported`); a latched security REAPPROVAL (`adopt_reapproval_pending`); an
outstanding archived judgment as `status` would compute it: stored judgments, failed nodes and repairs, refused RED re-runs and
security judgments (`adopt_source_judged`); a RUN-STATE line this run trusts that the archived run saw appear while
its work could run (`adopt_authority_untrusted`). The binding of the new run (narrative, START and DAG bytes) is re-verified
first, as by every mutating command. Per node, an archived `done` node is
adopted only when its definition (id, deps, reads, writes, othersOwned, resources, redSpecs, evidence, phase, role, risk,
modelTier, promptFile path, acceptance, checks; not complexity or estimatedMemoryMb, which only schedule) is unchanged (`node_scope_changed`), its read and write fingerprints equal the work tree
(`node_files_changed`) and every dependency is adopted (`dep_not_adopted`: a changed node invalidates every dependent). A
RED-bearing node also needs its archived RED evidence to bind the new run's specs and runner and to be unchanged by the
engine's own RED-validity check (same spec bytes, same base); the evidence is then carried verbatim. Otherwise the node is not
adopted and the run stops on the judgment `adopt_red_unverified` (or `adopt_red_missing`; exit 2): re-running RED after the
dependents' implementation is in the tree would only report `spec_not_failing`. A moved base always gives
`adopt_red_unverified` in this slice. No command clears it in that run, and a second `adopt` is always
`adoption_window_closed`: the clearing path is a fresh run (`archive --retire true`, a new START, `init`), adopted after the
archived bytes are restored, or not adopted at all. Adopted nodes carry `adopted: { run_id, archive, manifest_sha256 }`; one `ADOPTED`
engine note lists the adopted and rejected nodes (no RUN-STATE line). The archived builder roster (every builder, repairs
included, and through a chained adoption) is carried, so an original builder is still `reviewer_is_builder` at the final review. Review records, the freeze, repairs, security state,
test-kinds records, unit evidence and usage rows are never adopted; the archived usage stays in its archive.

**Plan roots are not node writes.** A node whose `writes` or `othersOwned` sit under `.specs/` or
`.spec/` is `dag_invalid` at `init` (the carrier always refused such a worker, as a `node_failed` at
dispatch). Evidence files under `.specs/` (a VAPT ledger, a review record) are written by the
orchestrator, not by a node.

**Accepting a deliberate hand edit (`rebind`).** When the edit was intended (a typecheck fix, a
secret-scan marker) and was made before the review froze the candidate, `run-engine.mjs rebind
--reason <text>` re-binds the drifted done nodes' fingerprints to the work tree and appends a
`REBIND` event (the reason, the candidate and each node's path deltas) to RUN-STATE. It is refused
unless the work tree is exactly the frozen candidate (`rebind_not_frozen_tree`: the review saw
these bytes; an edit after the freeze must be reverted or sent to a new review with a RETRY),
and also with no freeze (`rebind_no_freeze`: before the freeze a drifted node re-runs as stale),
a drifted path the candidate does not cover (`rebind_uncovered`: e.g. an excluded file such as `session-log.md`, which no review saw), nothing drifted (`rebind_nothing_drifted`) or live attempts (`rebind_attempts_live`). It never moves the freeze or relaxes the drift
check. A changed RED spec still needs `gate red`. Known limit: a node that declares a directory (not files) whose contents changed is refused as `rebind_uncovered`, because coverage is exact path equality and the candidate lists files; this fails closed. Declare files, not directories, for nodes the owner may need to rebind. If a crash follows the commit, the next command delivers the `REBIND` event once, and a repeated `rebind` then answers `rebind_nothing_drifted`: the first call already took effect. **Routine in-scope correction before the freeze is the Factory's.** When a gate refuses a completed
node's output for a fixable reason inside the approved scope (for example a test name that does not equal
the bound `<boundary>:<control>`), the Factory fixes it itself: edit only inside that node's owned paths, put
the correction into the node's brief too (a drifted done node re-runs as stale, and the worker could otherwise
reproduce the defect), and re-run the gate. No owner round trip, no weakened assertion, no waived gate. The
orchestrator's model must differ from the primary and second-opinion reviewers, and the normal review chain
covers the edit. Anything larger is re-dispatched as a worker. After the freeze, a deliberate hand edit is
accepted only through `rebind` as above, and the review covers it because the frozen candidate includes it.
The authorized exception is one REPAIR opened by a `gate review` FAIL: the gate
enqueues `repair-<review_execution>` with the finding-bound write set (the paths its
findings name plus the declared repair ownership) and the brief named by
`repair_prompt_file`; `drive` dispatches it only while the work tree is still the frozen
candidate (any drift since the freeze, even outside every node and the write set, is
`post_freeze_drift` on the repair: nothing is launched and it is never absorbed into the repaired
candidate). Writes outside it are `repair_outside_findings`. An original FAIL with `overflow`
(primary or second opinion) is terminal: it is recorded but opens no repair (`review_terminal`, a
judgment point), so no confirmation or `SHIP_READY` follows without a RUN-STATE `RETRY` linked to
it. On completion the engine appends `{kind: "repair",
review_execution, old_candidate, new_candidate, write_set}` to the review chain,
re-freezes on the new candidate and records the affected closure in
`status.confirmation`; then `gate review` with `kind: "confirmation"`, then `gate
ship-ready`. REPAIR authorization comes from engine state (the review chain), in
the engine and in `carrier.mjs` whenever a state file exists; the carrier's
timing-log check is only the fallback when no state file exists, and a missing or
unwritable log only degrades telemetry. A repair goes through the RED barrier (it
inherits the prerequisites of every node whose writes it overlaps) like a node.

**Round counters.** PROVE correction follows the corrective-iteration rule in `SKILL.md` "Bounded repair"
(instructions, not engine checks): strictly fewer failures or a failure set not seen before counts as progress,
when progress stalls change approach or escalate through the Model Router. the round total is counted and reported, never a
stop (D11). Token usage
never gates anything, a correction round included (see Token telemetry). The Factory makes routine corrections
as an edit plus a gate re-run; a failed pre-review proof is corrected through a recorded deviation
([prove.md](prove.md)). REVIEW
counts its repairs per review execution (`rounds.review_repairs[<review_execution>]`, telemetry: ASTF-215 retired
`round_limit`): each repair gets one confirmation, a failed one opens the next repair while no finding has failed
three times, and the third occurrence goes to the RCA. After a terminal failure on a supervised run the supervisor records a factory
corrective deviation whose work is followed by the original review that deviation authorizes (ASTF-216 E2; no RETRY is written). The
engine still accepts a RUN-STATE `RETRY` for a new original review (`authorized_by` `factory:bounded-retry` under the same progress
rule, never the owner's name, when the cause is a review FAIL inside the approved scope); that route remains for an unsupervised run. Each new original review
is counted as one second-reviewer run (telemetry, never a limit). A counter moves only when the dispatch is actually
launched, never on a refused one; an automatic infra retry of a review repair re-dispatches
within the round it already holds. Counters are never reset.

**Who takes a judgment point.** One table, so no code is guessed. "Factory" means the orchestrator resolves
it inside the approved scope under the corrective-iteration rule in `SKILL.md` "Bounded repair"; "Owner"
means the ticket parks (only it and its genuine dependents) and the owner decides. The table governs: several
engine messages and `status` stop kinds (`rebind_*`) still say "owner RETRY" because they predate this change. On a
supervised run the review stops `candidate_moved`, `confirmation_fail`, `review_fail_no_repair`, `review_terminal` and
`unit_review_terminal` are one factory corrective deviation each (ASTF-216 E2, `supervisor.mjs`): its work, then the original
review the deviation authorizes (a unit's: released by that work, `engine-unit-review.mjs` `fixId`); no RETRY is asked. Corrective
work that left the FAILed candidate unchanged gets the next corrective deviation (a changed approach), never an owner stop. A
failed review repair that wrote outside its write set, a failed RCA remedy's stray paths (then the next RCA supersedes it), and a `security_reapproval` latch whose whole basis is out-of-plan paths,
are `deviation_requests` (`engine-deviation.mjs`) the supervisor records like a builder's; reassess then judges the new contract. A code the table does
not list is a Factory defect (BRD 21.5, 21.6): the ticket is stepped, and when no step consumes the code it is parked under
that code, recomputed every tick and named in the tick output (ASTF-216: `wave.mjs` `ownerJudgment` holds the Owner rows,
checked before every other route). The supervisor re-arms a failed node itself (`mark failed->pending`, under the progress rule)
when its only judgment is its failure or a `crash_with_writes` inside its write set; a crash that wrote outside it (judged by the same ownership rule as a completed attempt, recorded as the judgment's `ownership`),
`ownership_violation`, `ownership_unavailable` and `quiescence_unknown` are never re-armed, because the mark clears them (a node's outside crash, like its ownership violation, leaves a `deviation_request` the supervisor records as a factory deviation, ASTF-216 E2).

| Judgment code | Goes to | Why |
|---|---|---|
| `crash_with_writes`, `quiescence_unknown`, `ownership_unavailable`, `candidate_unavailable`, `repair_failed`, `red_required`, `red_invalidated`, `dispatched_before_red`, unsupported RED runner output | Factory | a routine execution or gate failure; fix or re-dispatch inside the approved paths and re-run |
| `ownership_violation`, `repair_outside_findings` | Factory (ASTF-133) | both come from the same outside-the-approved-write-set check. When the paths are necessary technical work for the approved objective, record a deviation (`deviate`: the node continues; a repair is replaced by the deviation's work); when they are not, revert them. Only a write that changes the business objective goes to the owner |
| `repair_owed`, `mark_obligation_owed`, `deviation_review_missing`, `deviation_unreviewed`, `deviation_work_owed`, `deviation_work_failed`, `deviation_candidate_mismatch`, `prove_owed`, `deviation_attempts_live`, `deviation_conflict`, `deviation_replace_after_freeze`, `deviation_invalid` | Factory | ASTF-133 (ASTF-134: a deviation may also carry `controls`, an add-only addendum judged by the same rules as `SECURITY_ADDENDUM`): finish or replace the owed repair, keep the obligation, add the deviation rows, run the fresh original review the deviation authorizes (`rx-dev-<id>`, named by `next`; no RETRY), wait for the attempt, use a new id or corrective work; `deviation_candidate_mismatch`: record the later change as a deviation of its own (or revert the drift); `prove_owed`: run `gate prove` of the candidate (on an earlyChecks run `next` names it before every review, and the supervisor launches it) |
| `rca_required` (also from a deviation's fresh original) | Factory | the RCA comes first (ASTF-137: `gate rca`, its remedy, the succession generation), then the review |
| `deviation_outside_objective`, `objective_mismatch`, `actor_untrusted`, `deviation_path_protected`, `deviation_unsupported` | Owner | on a supervised run `deviation_outside_objective` is the one review stop still handed to the owner as a RETRY (a Block that releases the supervision marker; the owner's RETRY on changed work opens the next original); the deviation's purpose is outside the approved objective (BRD 7.3), it is not bound to the approved objective or a trusted actor class, it would write a protected resource, or the run predates recorded deviations |
| `confirmation_fail`, `review_fail_no_repair`, `candidate_moved`, `post_freeze_drift` (probe P4) | Factory | on a supervised run the first three are one factory corrective deviation each (its work, then the original review it authorizes; no RETRY, ASTF-216 E2), and corrective work that changed nothing gets the next one with a changed approach; `post_freeze_drift`, and every one of them on an unsupervised run, is a bounded new review: write the root-cause assessment, then a `RETRY` recorded `factory:bounded-retry` under the progress rule. An in-scope security finding is the Factory's too (ASTF-134); the owner only when the business objective must change. A path outside every node's writes that the objective needs is a recorded technical deviation (`deviate`), after which reassess and the PR scope check treat it as in-contract. A failed security review stays with the owner regardless of the ELEVATED tier |
| `review_terminal` (an overflow FAIL) | Factory (a security finding included, ASTF-134) | routine recovery (PO 2026-12-03): change the work; on a supervised run through a factory corrective deviation that authorizes the next original review (ASTF-216 E2), otherwise a factory RETRY; the engine never accepts a factory re-review of the candidate that FAILed |
| `stale_candidate`, `repair_unauthorized` | Owner | the frozen candidate and its authorization are a gate-safety boundary |
| `run_mismatch`, `approval_mismatch`, `dag_mismatch` | Owner | the approved plan or DAG changed, which is a material change |
| unit codes `unit_review_terminal`, `unit_check_failed` (and `parent_ceiling` persisted by an older engine; D11: no count raises it now) | Factory: `unit_review_terminal` (on a supervised run a factory corrective deviation whose done work releases the unit once, `engine-unit-review.mjs` `fixId`, ASTF-216 E2; otherwise a unit RETRY on changed work) and `unit_check_failed`: before the freeze `mark failed->pending`, after it a recorded deviation whose work changes the bound code (a run without early checks may also use an original review FAIL (a RETRY) and its repair); either is re-checked automatically, and unchanged failed work is never re-run (ASTF-133) | units are opt-in; a unit's RETRY takes an owner or factory line since ASTF-133 (never on evidence that already FAILed); a persisted `unit_invalidation_storm` is no judgment; `drive`/`resume` record its drop ([units.md](units.md)) |
| `security_review_stale` | Factory | the old PASS lacks current control coverage. A supervised corrective deviation opens a fresh independent review after reassessment and proof. |
| `security_reapproval` whose whole basis is out-of-plan paths | Factory (ASTF-216 E2) | a `deviation_request` adding exactly those paths (`engine-deviation.mjs`); the deviation clears the latch only when the node's writes then cover it, and reassess judges the new contract again (never waived). A reapproval on any other basis stays the owner's (Owner row in `wave.mjs` `ownerJudgment`) |
| `addendum_required`, `addendum_outside_contract`, `reassess_unclassified` (an additive control or a classification inside the approved objective) | Factory (ASTF-134) | add the control: its spec (a recorded deviation when the path is outside the node's writes), a factory-class `SECURITY_ADDENDUM` or a deviation carrying `controls` naming it, its own RED, the implementation, then reassess, proof and review; an unclassified signal gets corrective work whose builder classifies it or declares its boundary. The supervisor does all of this itself from `S.security.pending` (security-risk.md section 7a); an addendum only adds (re-pointing or restating an effective pair is `addendum_conflict`) |
| `security_rows_missing`, `security_rows_unbacked`, `security_omission_open`, `security_unjudged`, `addendum_not_owed`, `surface_inventory_incomplete` (format 3, after BUILD) | Factory (ASTF-134) | every original review and confirmation carries the reviewer's own `security_rows` for every current subject (review.md); a FAIL row is a fix finding, an open omission or gap is corrective work that declares the boundary, controls are added on the current candidate's reassessment, then implemented and proven, and the next review judges them |
| `security_check_missing`, `security_check_unproven` | Factory (ASTF-165) | a mandatory check with no source is corrective work that adds a test running the project's tool and declares it (security-risk.md 7b); a failed, skipped or missing result is a proof failure to remediate |
| `security_no_progress` (a supervisor park) | Factory | the same security request ran and a later reassessment still owes it: the evidence names the deviation |
| any other security refusal ([security-risk.md](security-risk.md)) | Owner | security exceptions are never Factory-owned; none is waived (BRD 7.4), so one that cannot be met safely blocks only its ticket |
| `host_claims_state_missing` | Owner | a load invariant: the run's host-claim flag and its config disagree (state integrity) |
| `adopt_red_missing`, `adopt_red_unverified`, `billing_unverified` | Owner | an adopted node's archived RED evidence is missing or does not bind this run (the owner decides how its RED is re-established); the provider subscription login is not proven (never risk API billing) |

Not judgment points: `host_claim_required` is a gate-shaped refusal (`judgment_point: false`): run the command inside a claim (`host-admit.mjs run`). A host hold (`host-admit run` exit 75, reasons `held_*`) is never a Block: the supervisor retries it without a count limit, paced (60 s doubling to 30 min), and flags `long_hold` after 24 h. The supervisor claims each ticket's manifest `resources` for writing (`--resource <name>:W`) on its heavy engine commands, so two tickets that declare one resource never run heavy work on it at once; the hold's `reason` is recorded as its cause. A hold recorded with no cause (written before ASTF-185, possibly a host pressure hold, which no longer exists) is rechecked once at once, not paced (ASTF-185). A nothing-ran outcome or a publication/merge launch failure is NOT paced like a hold: it is re-launched once per tick (no backoff), its count reported (`nothing_ran`, `failures`), and never a Block (D11; `retries_exhausted` appears only in an older journal). A holder in an unknown state raises the one host-scoped `blocked.json` (`host_claim_unknown`); light work continues.

**`deviate`** (ASTF-133, BRD 7.1-7.3) records a necessary technical deviation inside the approved objective in engine
state (never a RUN-STATE line; `engine-deviation.mjs`): `{ id, objective (= status's bound plan digest), authorized_by
("factory" | "owner", optionally ":<detail>"), reason, node, paths?, brief?, replaces? }`. Exact `paths` (owned exactly, never as a subtree) join `node`'s write
set (dispatch, Design Contract, scheduler); a node that failed for want of them continues; `replaces: [node]` re-runs it with
`brief` before the freeze, keeping every obligation it owes; `replaces: [<repair id>]` hands a pending or failed repair to the
deviation's work item; `brief` alone is one corrective work item dispatched like a repair. It refuses an untrusted actor, an
objective mismatch, a protected path (pinned exclusion, plan root, `othersOwned`), a live attempt or leftover process group,
a legacy run, and the same id with other content (`deviation_*`, `actor_untrusted`, `objective_mismatch`); the same id again
is `deviation_exists`. Plan, START, DAG and hashes are never edited. Every original review then carries a row per deviation
(review.md), ship-ready and a confirmation refuse an unreviewed one (`deviation_unreviewed`): the deviation itself authorizes ONE fresh original review of the combined candidate, with no RETRY written (as a succession generation does), once its work is done and nothing is owed; `next` names it (`rx-dev-<id>`) after its prerequisite steps and the supervisor dispatches what `next` returns; it is refused while an RCA is owed (`rca_required`), for a candidate other than the one the deviations are bound to (`deviation_candidate_mismatch`) and for a candidate that already FAILed; a FAIL deviation row is a recorded FAILed original; a further original needs a RETRY,
and the scope record lists its paths as class `deviation`. The supervisor records one itself (actor `factory:supervisor`) for
a builder's structured request (`deviation_request` on a failed node: its ownership violation or `needs_outside_ownership`
paths) and reserves deviation paths like `owns`. In a classed run a RETRY never cancels an owed repair (`repair_owed`) and
`mark pending->cancelled` never drops a node's owed RED, unit or security evidence (`mark_obligation_owed`).
A path another node writes (the same file, or inside its directory) is not refused: `node` and its corrective work start only
after that node is done (a node already ordered after `node` is not waited for), other ready work continues, and the shared
write is no drift of the other writer. The order is derived from engine state, so a restarted drive keeps it. A second
spelling of a declared path (case) is `deviation_invalid`.
An `othersOwned` entry that a node of the run writes is ordered the same way; one no node writes stays refused. Corrective work
waits for every other unfinished writer of its shared paths, also one that depends on `node`. When the other writer runs again,
the node that waited for it runs again after it.

**`mark`** accepts only `failed->pending` (counted in the node's `retries`: telemetry, never refused by a count, D11) and
`pending->cancelled`, with a reason. It cannot mark nodes done, create gate
evidence, change ownership, enable API billing or reset a counter; any other
transition or extra key is `mark_refused`. `failed->pending` clears the node's judgments
and every **spent** judgment: a `quiescence_unknown` whose every attempt has since been retired
(its group proven gone), such as a RED or proof runner's. `resume` clears
spent judgments the same way and records them on its RESUME event, so a spent runner judgment on
a run with no failed node is not a dead end. The engine logs each automatic infrastructure retry as `INFRA_RETRY`.
A repeated cause returns that node to the supervisor for diagnosis and `mark`.

**Stops and how to continue (D11).** Counters (node `retries`, the unit allowance `status.unit_ceiling`, invalidations,
nothing-ran and launch-failure counts, probe counts, review and recon rounds) are recorded and reported; none stops work.
What remains: G1 an ambiguous effect is never replayed (it is re-probed read-only; only a succession call, which no probe
can resolve, and an ambiguous launch with no envelope whose group is gone Block after `MAX_PROBES` with the evidence); G2 ownership is judged
from the attempt's own snapshot; G3 nothing executes for a terminal or Blocked ticket (not even a probe); G4 every
automatic re-attempt is bounded within one command (no repeated infrastructure cause) and paced across commands (one launch per tick,
holds 60 s doubling to 30 min); G5 a finding's third failed review, or its confirmation failing a second time, leads to the RCA (`gate rca`: a recorded, digest-bound remedy the carrier carries out, then a generation that owes its one fresh review), then a park when two RCAs in a row are refused for the same reason or one names no different path (ASTF-215); a finding's identity is the reconciler's recorded `repeats`/`distinct`, so an unrelated finding never shares its count, and its `same_approach` judgment (with the successor review's `rca_verdict`) decides whether an approach changed (ASTF-137); a remedy that failed, even after editing, is recovered by a new RCA that keeps the partial work (no owner decision); every unit review is dispatched and collected by the same supervisor path (`gate unit-review`); G6 every
stop is visible with its cause. An engine stop is PARKED in the supervisor and recomputed every tick: the supervising
agent reads `status` (judgments, node `reason`, counters) and decides; an agent never runs
`mark` by hand on a supervised run (`supervised_run`): the supervisor re-arms a failed node itself when its only judgment is its failure or a
`crash_with_writes` inside its write set (ASTF-216; no owner-class judgment on the run) (`mark failed->pending`, journaled) under its progress rule, and parks it `node_failed_no_progress`, naming its reason, after two
consecutive retries that report no failure not seen before (ASTF-210). It continues with `resume` (spent judgments) or hands the decision to the owner. A
journal Block is kept for a genuine dead end; every operator `run` re-evaluates the Blocks a later state can clear (ASTF-215). What wakes each park (ASTF-215; a park is recomputed every tick and never journaled): `proof_correction_no_effect`,
`deviation_no_progress` and `security_no_progress` wake only when the engine state changes (a new failure, request or reassessment);
`proof_`/`unit_correction_no_progress`, `planning_challenge_unresolved`, `recovery_no_different_path` and a repeated RCA refusal wake on such a
change or on the operator's entry (the first tick of each `run` that holds the journal: one more round); `node_failed_no_progress` wakes on that entry (one more re-arm, ASTF-210); an unreadable reply (`*_unreadable`,
`second_opinion_unavailable` after unreadable replies) and a terminally failed primary leg wake on that entry (one more ask, a terminal leg
under a new generation); a missing or non-independent route (`review_route_refused`, `second_opinion_route_missing`,
`second_opinion_not_distinct`, `reviewer_is_builder`, `planning_challenge_route_missing`) and a fallback second opinion the gate refused for
independence (`second_opinion_unavailable` with the gate code and reasons) wake only when the owner's re-approved plan or new wave changes the
routes (a changed manifest is `wave_plan_changed`); a gate refusal of the reviewers' artifact takes fresh legs on the paced back-off, the wait
naming the gate code, and the same refusal twice in a row (its code and every reason, although the fresh reviewers were told them) tries remaining eligible independent primary routes before parking as
`review_refused_unchanged` naming them, woken by the operator's entry (one more ask). A dispatched reviewer is given the artifact's exact
shape (the gate's `ARTIFACT_BRIEF`); a reply in the gate's own envelope (`{ "primary": … }`) is lifted to that flat artifact, nothing else is reshaped. A CI park (`ci_recovery_no_progress`, `ci_correction_red_spec`, `ci_correction_unsupported`) wakes on a new head, or the
operator's entry re-reads the exact head's CI; `ci_external` re-reads itself on the paced back-off.

**Factory defects** (BRD 22). The supervisor tells three failures apart:

| Failure | Recognised by | What happens |
|---|---|---|
| Factory | a programming error or broken journal invariant raised in the Factory's own code (an engine command prints `factory_fault`) | retried once; the same fault again for that task Blocks it alone (`factory_defect`) |
| Factory, observed | `dead_end`: the Engine still names a command that ran to success and changed nothing, on three ticks. `missed_schedule`: a ready task with a free slot was neither started nor held for a reason | confirmed at once; the task is parked, never Blocked, and its peers continue |
| Environment | an operating-system error or timeout the supervisor catches | retried on the next tick, then at a growing interval; after three failures with nothing changed (inputs, engine state, writability) it is held as `environment_unresolved` until something changes or `run` is started again; the first occurrence is kept in the journal's `environment` map; no defect record |
| Target project | a gate, test, review or worker outcome, or a coded refusal | the normal gates and recovery; no record |

The wave journal's `defects` map, also printed as `factory_defects` by `tick` and `run`, is the report handoff: one entry per defect `id` with error class, Factory code, Factory source `frames`, `stage`, `factory_version`, `node`, `platform`, `occurrences`, `confidence` (`suspected` after one occurrence, `confirmed` after two), `recovery`, `tracking` (`pending` once confirmed, `filed` once reported) and `issue_url`. It carries no message, project path, ticket or run id. Reproduction: run the named `stage` on that Factory version; the root cause is not established by the record. The Factory never edits its own source during a project run.

**Issue delivery** (`defect-report.mjs`). Publishing needs the user's one-time authorization (`install --report-defects`; a signed-in `gh` is not one). The orchestrator never runs that for them. Without it every report stays `pending` and `tick` says `defect_reporting: unauthorized`; no task waits. Once authorized there is no per-issue approval. At the end of every tick, one confirmed defect that a wave journal under the state directory still owes is sent to the Factory repository's GitHub Issues with the local `gh`: one issue per `id` (found by a marker in the issue list, so a lost or interrupted create is adopted), one comment per later report, built only from the fields above. A failure keeps the record `pending` and is retried at a growing interval by any later tick; it never stops or delays a task. If no tick ever runs again, the report stays in the journal. A plan edit that `init` refuses is outside this: approval is bound to the exact plan text.

**Judgment points** (`status.judgments[].code`) stop the engine. On a supervised run the supervisor takes a Factory one itself (the table above) and names what it cannot consume as that task's actual blocker (`supervisor.mjs run`); only an Owner one goes to the user. The codes: `run_mismatch`, `approval_mismatch`, `dag_mismatch`,
`crash_with_writes`, `quiescence_unknown` (on Windows for every attempt without a valid result, where descendants
can outlive the leader: known limit N7 below),
`ownership_violation`, `ownership_unavailable`, `post_freeze_drift`,
`repair_outside_findings`, `repair_unauthorized`,
`red_invalidated`, `red_required`, `candidate_unavailable`, `proof_failure_unresolved`, `proof_remediation_required`,
`proof_diagnosis_invalid` (B59: a failing proof held on unchanged code) and `repair_failed` (computed: a final-review
repair that failed; it is terminal for its review execution. In a run since ASTF-133 a RETRY never cancels it
(`repair_owed`): a deviation that replaces it carries its obligation and its finding ids, and the deviation itself authorizes the fresh original of the combined candidate (`rx-dev-<id>`, named by `next`; no RETRY); in an older run a
RETRY of that review (see the table below for whose) still cancels it as `superseded by retry`). The gate adds
unsupported RED runner output, `dispatched_before_red` and a terminal overflow FAIL
(`review_terminal`) (all returned with `judgment_point: true`; the CLI exits 2).

**Token telemetry.** Token usage never gates anything (owner decision D9, 2026-11-28). `config.budget`
(`{ticket_tokens, phase_tokens}`) holds token ESTIMATES: measurements for retrospective analysis, never
constraints. The engine records them beside the actual usage (its own records plus `<TICKET>.usage.jsonl`,
deduplicated by `source_execution_id`) and the difference; usage 10%, 100% or 1,000% over an estimate changes
nothing. No dispatch, admission, routing, retry, recovery, escalation, completion or owner step reads it, there
is no warning, judgment point or stop for it at node, phase, ticket or wave level, and no opt-in hard limit.
`status.budget` reports `ticket` (`{estimate, used, delta}`), `usage_unknown` (true when some usage is
unreported: a malformed import line, or an attempt that ran but settled without an envelope, which is counted
as unknown, never 0) and `phase_unknown` (`{records, tokens}`) when imported usage carries no phase; `eval.mjs`
reports the per-phase totals. The telemetry is fail-soft: an estimate the engine cannot read is recorded as no estimate,
and an unreadable usage file as `usage_unknown`, never an error. A token judgment an older engine left (in its state, a
retained drive output or an archive) is neutralised once, where the list enters: the engine's state load (so `status`,
`drive`, the gates, wave state and `next` never see it), a retained drive output (`next --last`, and the supervisor, which
takes a new generation of a drive that ended only in one) and an archive's derived judgment list (adoption; the archive's
bytes are never rewritten). Exact code match only; every other judgment beside it still stops. What still bounds a run is unrelated to tokens: bounded retries and repair rounds,
no-progress detection, deadlines and timeouts, ownership and resource conflicts, quality gates and reviews, security and
authorization boundaries, and real provider quota or availability errors (429, quota exhausted), which are
provider facts, not token budgets.

## Gate verifier

- **`gateRed`** is a scheduler prerequisite: a node whose dependency has `redSpecs`
  is not dispatched until RED is accepted, repairs included. The engine runs the
  DAG-bound runner itself: `gate red` input is `{node, command?, specs?}`, where
  `command` only names a formatted `config.testCommands` entry; the command, its
  format, the duration estimate and the node's `resources` never come from the input. It runs
  with no time limit (D10), its own process group and the resource locks
  under the same durable attempt protocol as workers, so a surviving runner
  holding a lock is reconciled, not re-run. A runner (RED or proof) is `exited` only
  after its whole group is proven gone, or (D10) after one best-effort retire when it
  completed with an accepted result frame: a `leftover_process` note, its locks released;
  a runner without a valid result whose group survives, or whose quiescence is unknown,
  leaves the attempt `unknown` with its locks held and returns `quiescence_unknown`
  (judgment point) with no evidence or proof recorded. When a runner
  changes the approval binding (plan narrative or DAG bytes), its result is dropped
  (`RED_DROPPED`) and the binding code is returned as a judgment point; the binding is
  re-verified before RED evidence or local proof is committed, so drifted evidence never
  reaches disk. Runners (RED, proof and unit checks) run repository commands with the engine's
  own, unmodified environment, API keys included: the billing strip above applies to provider
  workers only. Runner adapters (`parseRunnerOutput`):
  `node --test` TAP (including nested subtests), vitest JSON, jest JSON. RED needs
  every named spec to report an **assertion** failure; import, compile and
  collection errors do not count. A runner that rewrites a named
  spec file (a snapshot update) is refused as `spec_rewritten`: the spec digests are taken before
  the runner starts. Unsupported output cannot establish RED: that
  is a judgment point. Resolve it through the project's native runner and a format the
  adapters read (`config.testCommands`) and re-run `gate red`; when no safe native
  verification exists, only that node and its dependents stay blocked with the named blocker
  and independent nodes continue. Evidence is
  bound to the spec files' content digests, the baseline candidate and the resolved
  `config.base` commit, ordered by event sequence, and is refused if recorded after a
  dependent production dispatch. Before a drive dispatches a dependent (or repair) that
  needs it, a changed spec digest or a moved `config.base` drops the evidence
  (`RED_INVALIDATED`, kept in `gates.red_invalid` with the old evidence) and the engine re-runs
  RED itself with the recorded runner and specs, once per invalidation (`RED_RERUN`; it ignores
  dispatches before the invalidation). The `red_invalidated` judgment names the re-run's attempt
  and outcome. Accepted: that drive stops, the next one dispatches. Refused (typically
  `spec_not_failing`, because dependents already implement the specs): every later `drive` and
  `status` reports it until `gate red` is accepted, or the spec files and `config.base` are
  restored to the old evidence's bytes (`RED_RESTORED`); otherwise the owner decides. A
  dependent's own writes never invalidate it. On a succession run the same re-validation also runs
  after a DONE review repair that wrote a RED node's spec, when every node is done and nothing is
  pending (SCRUM-124; tests P4-16 to P4-16d); a run without `config.succession` is unchanged.

- **`gateReview`** accepts a review only when bound together: the complete primary
  artifact (the `references/review.md` output contract), a reviewer identity
  distinct from every builder, the frozen candidate ID, coverage, parity and
  security outcomes, the second-opinion artifact with its route and candidate,
  and the reconciliation record. Nested rows are validated: `reviewed_paths`,
  `coverage_partitions`, `acceptance_criteria` and `rule_rows` must be non-empty with
  their review.md fields, and every outcome must be in its enum. Identities are
  written `<provider>:<model>[:suffix]`; a reviewer equal to (or extending) any
  builder identity the engine recorded is `reviewer_is_builder`, and a builder recorded as
  `<provider>:provider-default` (no `modelMap` entry, so the CLI's unknown default) matches
  every reviewer of that provider, and the primary and
  second opinion must differ (`reviewers_not_distinct`, also when they share
  `<provider>:<model>` and differ only in a suffix). It tracks the original →
  repair → confirmation chain by `review_execution`. Counts or a route name alone
  are never accepted. An accepted non-overflow FAIL with at least one finding to fix returns the
  finding-bound `repair` write set; any other accepted FAIL returns none.
  Through `run-engine.mjs gate review`, the reviewed candidate is the frozen one: a
  new original review after any earlier original (a FAIL or the freeze) needs a
  RUN-STATE `{event: "RETRY", run_id, review_execution, predecessor, authorized_by}`
  naming the previous execution and trusted by the engine (`retry_unauthorized`
  otherwise; a fresh id alone is refused; a matching but untrusted line is a judgment point), and an accepted FAIL that opens a repair needs `repair_prompt_file` (`repair_prompt_missing`).
  `repair_ownership` must be a list of paths (a usage error otherwise). A targeted confirmation
  may carry a `second_opinion` confirmation (`{route, reviewer_identity, candidate_id,
  checked_findings, outcome, evidence}`): when supplied it is validated and counted (the record is
  PASS only when both are), and it is required (`missing_second_opinion`) when the repair's write
  set overlaps a node labelled `concurrency` or `security` (review.md, Targeted confirmation).
  Only an original review records a dispute of a dropped pair (`security_na_disputed` at
  confirmation and ship-ready); a confirmation records none, and a RETRY is not bound to a
  confirmation FAIL (security-risk.md section 13, L2 and L3).
  A repair dispatch is routed like the nodes whose writes it overlaps (their risk labels, and high
  complexity if any is high), so a repair of a risk-labelled node gets the strong tier.

- **Candidate integrity.** The exclusion list is pinned: exactly the ticket plan
  file and `session-log.md`, order-insensitive; directories or extra entries are
  refused. Parity and VAPT evidence stay inside the candidate and are finalized
  during PROVE; the reviewer's verdict plus the digest of the artifact it graded
  live in gate state.
- **`gateShipReady`** emits `SHIP_READY` only when the current candidate equals the
  reviewed one, the exclusions are unaltered, graded artifact digests still
  match, the review chain is accepted, every required node is done or cancelled,
  no attempt is live, no repair is open, no judgment is unresolved
  (`nodes_unfinished`, `attempts_live`, `repairs_open`, `judgments_unresolved`), every
  done node that declares `redSpecs` has accepted RED, leaf nodes included (`red_missing`,
  the same set `status` reports as `red_pending`; a node with no done dependent (which the drive never
  revalidates) whose accepted RED no longer matches its spec bytes is invalidated first; refused before the proof or any evidence
  runner runs, and checked again after the proof, which then binds nothing:
  `dropped: ["red_missing"]`), local
  proof is bound to that candidate, and every required risk evidence is present (a `-spec`
  kind needs accepted RED on that file; any other kind must name an existing file inside the
  repository, checked by the engine).
  Local proof is produced by the engine running every `config.testCommands` entry
  (exit 0 = pass) under the runner protocol; an input `local_proof` is a usage
  error. A proof command that changes the work tree is refused as
  `candidate_mismatch` and its proof is bound to no tree (`local_proof.candidate_id: null`,
  `dropped: ["candidate_mismatch"]`), so a RETRY review of the tree it left still needs a proof of
  that tree. The candidate id is a delta digest measured from `merge-base(HEAD, config.base)`, so a
  commit on the base, or a rebase onto it, can leave it unchanged: every proof therefore records the
  inputs it ran with (`local_proof.inputs`: base commit, merge base, a digest of the platform, Node
  version and the inherited environment, and the command identities, as `gate prove` does), and
  `gate ship-ready` reuses a proof only while they all still hold and every executable resolved and was
  fingerprinted; otherwise it unbinds it (`PROOF_INPUTS_CHANGED`, `dropped: ["proof_inputs_changed"]`)
  and runs the proof again. A proof recorded without inputs is never reused. A failing verification is not run again on
  unchanged code until it passes (B59, ASTF-183). Every run that observed a failure appends a record to `S.proof_failures`
  (append-only, unique ids, event `PROOF_FAILED`) bound to the code it ran on (candidate and merge base; the base tip beside
  it). An attempt's failure is written and committed where its result first exists, before its runner is retired, so no
  later refusal (`quiescence_unknown`, its own included), drift drop or crash loses it. Its rows: a `testCommands` entry that
  did not pass; with `config.earlyChecks`, an early check that ran and failed; and (security policy 2) an effective
  control whose RED binds but whose spec the run did not pass (a control evaluation that cannot complete is a
  failure too). A command the runner could not start (a spawn error, or a typed refusal before the launcher started) is
  `infrastructure`, and the next gate simply runs it again (no control row comes from a run in which a command never ran);
  anything that ran and did not pass (an exit, a signal, a timeout, a typed refusal) is `verification`. A newer failure of
  the same code supersedes the older unresolved one. While a verification failure of the current code is unresolved,
  `gate ship-ready` and `gate prove` refuse `proof_failure_unresolved` (a judgment point) without running the proof or the
  early checks. It resolves when the code changes (a fixed defect or flaky test: a new candidate, or a new merge base after
  a rebase) or with the input `proof_diagnosis: { failure, classification, diagnosis, remediation }` naming that record
  (`PROOF_DIAGNOSED`; given to `gate ship-ready` it runs the proof afresh even when the stored one is bound, as for a
  control-only failure). Only `classification: "transient_infrastructure"` re-runs the unchanged code, once, spent when
  that run completes; `flaky_test` and `implementation_defect` are final for the record (no later diagnosis relabels it)
  and refused `proof_remediation_required`, since their remediation changes the code.
  When a project command starts but fails because of a missing prerequisite, its corrective worker
  restores the environment with native tooling and verifies the repair. For an environment-only fix,
  attach the above `proof_diagnosis` to the successful prerequisite check in `ship-ticket-report.tests[]`.
  Include the observed result in the remediation. The supervisor submits the matching diagnosis
  for a fresh engine proof. A worker's report cannot supply a passing proof.
  A diagnosis that names no unresolved
  failure of the current code is refused `proof_diagnosis_invalid` (with the gate's other reasons, `red_missing`
  included); a malformed one is a usage error. A base tip that advanced without HEAD moving, an environment change or an
  executable change alone does not release the hold; a merge base that could not be read (on the record or now) holds
  the candidate on any, and a control evaluation that cannot complete (the catalog unreadable) is a failure. A diagnosis
  the call did not apply is always refused `proof_diagnosis_invalid`, the gate's own code and reasons kept. SHIP_READY is accepted (`next`) and published only while the local proof of the candidate passed, no prove
  generation of it completed without passing after the latest accepted ship-ready decision, and no failure of it on the
  proof's merge base is open (engine-dag.mjs `proofShipBlock`, `openFailure`); the push and PR children, and the merge child, re-read
  this right before they act and wait (re-checked next tick) while it does not hold, or refuse when the run state is gone (a publication precondition the
  supervisor's earlier snapshot fails while `next`, fresh, says owner_publish is parked and re-checked each tick, never a
  journal Block; a merge child whose engine state moved since the tick decided holds, whatever that newer state says)
  (publication is not serialized with engine commands: a failure recorded after that read is caught by
  `next` and the merge step, a stated limit). A diagnosed re-run unbinds the stored proof in the commit that spends the
  diagnosis, so a crash leaves no proof rather than the old result. An adopted archive brings its records,
  deduplicated by id. Failures observed before B59 are not reconstructed: a run pinned since ASTF-131 never runs this
  code, and an unpinned older run may re-run its last failed proof once before its next failure is recorded (reconstructing
  them from the older records produced false holds). No count or duration limits any of this; the engine records a
  diagnosis but cannot verify it (stated limit). A proof that moved any of
  these while it ran binds nothing (`proof_inputs_changed`; outside `config.earlyChecks` checked after the leaf-RED and S2 checks,
  so their more specific refusals come first); an executable that could not be fingerprinted (Windows,
  an unreadable file, including the first executable of that name on PATH) does not stop a fresh proof
  from binding, it is only never reused (so on Windows every `gate ship-ready` runs the proof). A resolved
  executable is found by walking PATH as the OS does (no PATH: unresolved) and fingerprinted by its path, physical
  path and whole content, whatever its size (never its mtime), plus, for a `#!` script, its interpreter one level deep
  (`env name` and `env -S name` resolved on PATH; an env assignment, any other option or a quoted name leaves it
  unresolved); the default path runs the declared command (argv[0] unchanged), which
  that lookup resolves to the same file (a change between fingerprint and exec is the stated limit). With
  `config.earlyChecks` each early check records its executable's fingerprint as it runs; a changed or missing one makes
  REVIEW refuse `prove_required`, ship-ready proves again itself for a changed, missing or unresolved one (never reused),
  and the post-run binding of prove and ship-ready covers them too (ASTF-191).
  The proof and the early checks run WITHOUT, and the digest excludes, the variables that only identify one
  invocation, shell, terminal or agent session (`PWD`, `OLDPWD`, `_`, `SHLVL`, `WINDOWID`, `TMUX_PANE`,
  `SECURITYSESSIONID`, `CLAUDECODE`, `CLAUDE_EFFORT`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_MESSAGING_TOKEN`,
  `AI_SKILLS_HOST_CLAIM_OP` (host-admit's per-invocation claim),
  and any name ending in `SESSION_ID`, `CALL_ID`, `PANEL_ID`, `SURFACE_ID`, `TAB_ID`, `LIFECYCLE_ID`,
  `THREAD_ID` or `_PID`); every other variable, provider and tool configuration included, is passed and
  bound. An identifier the list misses costs a re-run (or, with `config.earlyChecks`, a `gate prove` from the
  same session as ship-ready); it never lets a stale proof through. With `config.earlyChecks`, early checks
  that ran on another merge base or environment are run again by ship-ready itself, once (a rebase can add
  a declared check); a failure there is corrected like a pre-review one. Git-ignored
  inputs (`node_modules`, caches) are not bound (stated limit). A proof command that changes the approval binding (the excluded plan
  narrative or the DAG bytes) is refused with that binding code and its proof dropped; no
  `SHIP_READY` is recorded. A proof runner without proven quiescence records no proof
  and leaves a durable `quiescence_unknown`. Overflow on either reviewer makes PASS
  `outcome_inconsistent`. Remote CI is still checked afterwards, as today. No successful
  closure is ever synthesized.
- **Risk → evidence** (`RISK_EVIDENCE` in `harness.mjs`, additive; no label
  removes a gate): concurrency → `interleaving-spec`; auth, security →
  `authorization-spec`, `negative-spec`; tenancy → `cross-tenant-spec`; payments →
  `failure-path-spec`, `idempotency-spec`; migration, schema → `replay-check`,
  `rollback-compat-check`; ui → `parity-measurements`. Each needs a path.
  For a supervised ticket put non-spec evidence paths in the wave ticket's `risk_evidence` list
  (for example `[{"kind":"parity-measurements","path":"tmp/ui/measurements.json"}]`).
  Produce the files before review. The reviewers check adequacy against the candidate. On a pass,
  including confirmation after repairs, the primary returns `graded_artifacts` with a `sha256:<hex>`
  digest for each listed kind and any required `parity` file. Shipping checks those bytes again. The supervisor
  supplies the named spec paths from the DAG and the UI parity artifact from the Design Contract.
  Kinds ending in `-spec` also need an accepted RED of a named `redSpecs` entry that declares that
  kind (`{ file, name, kind }`) in that file; a RED of another spec or kind in the same file does not count (ASTF-184).
  The credit holds only while that RED's spec bytes are unchanged (`missing_risk_evidence` otherwise; restoring the
  bytes restores it). A strengthened spec needs a new accepted RED (outside succession RED runs on the work tree, so
  after the implementation only a succession run's base-tree RED can re-earn it). Presence is checked in code;
  the reviewer judges adequacy. `red_accepted` and `exists` are re-derived on every
  `gate ship-ready` (the stored list too, when the input names none) and again after the proof
  ran, as are the graded artifact digests: a git-ignored evidence file or artifact is outside the
  candidate id, so a deleted or regenerated one is seen only this way.

## Eval report

```bash
node <SHIP_TICKET_SKILL>/scripts/eval.mjs report --repo <R> (--ticket <T> | --all) [--usage <usage.jsonl>...]
```

Read-only (`ship-ticket-eval-v1`). Reads the run log, the engine state and usage
files; anything a source does not carry is `unknown`, never zero. Exactly two
suggestions exist and are printed, never applied: review/build above 1.2 on a UI
ticket → run the parity probe first; more than one REVIEW repair → the brief was too weak. The orchestrator's
token share (`orchestrator_share_pct`) is reported as a measurement only; it prescribes nothing.

## Docker ownership

```bash
node <SHIP_TICKET_SKILL>/scripts/docker-lifecycle.mjs labels <owner> <run-id>     # --label args for docker run
node <SHIP_TICKET_SKILL>/scripts/docker-lifecycle.mjs reuse <owner> <run-id>      # running owned containers
node <SHIP_TICKET_SKILL>/scripts/docker-lifecycle.mjs orphans <owner>             # crash recovery, read-only
node <SHIP_TICKET_SKILL>/scripts/docker-lifecycle.mjs cleanup <owner> <run-id>    # dry run
node <SHIP_TICKET_SKILL>/scripts/docker-lifecycle.mjs cleanup <owner> <run-id> --apply
```

Only containers with both exact labels (`ai-skills.ship-ticket.owner`,
`ai-skills.ship-ticket.run`) are ever eligible. `--apply` re-inspects each
container's labels immediately before `docker rm -f` and stops at the first
mismatch. A Docker error fails the command; it is never read as "nothing owned".
After a crash, `orphans` lists the owner's runs and removal still goes through
the per-run `cleanup`.

`reuse` returns every running container of the owner and run, across all of
that run's environments. Treat each ID as a candidate only: before attaching,
confirm with `docker inspect` that its published ports, datastore and image are
the intended environment's. If none matches, start a new labelled container;
never attach to the first ID returned. Images, volumes and networks are never removed, and there
is no prune.

### A service several tickets share (ASTF-179, BRD 8.4, 8.5, 8.6, 15.8)

Compatible tickets share one instance. Nothing new is built for it: a DAG node's `resources` name may end in `:R` (a shared read;
without it the name is exclusive, as before). The scheduler runs two readers of one name together and serializes a reader against
its writer; the supervisor's launch claims a `:R` name shared and every other declared name for writing. For a service `<key>`
(a safe id of up to 80 characters naming the image and its configuration, unique on the host):

| What | Convention |
|---|---|
| The instance | one container labelled owner + run `svc-<key>` (`docker-lifecycle.mjs labels <owner> svc-<key>`) |
| Starting it | a short command run through `host-admit.mjs run --class light --resource lock:<key>-start:W --resource docker:<key>:R -- <start>` (never declared on a DAG node, whose resources are claimed on every heavy command): `reuse <owner> svc-<key>` first, start only if none runs, so two tickets never start two |
| A ticket using it | nodes that declare `docker:<key>:R`: readers share the instance |
| Its test data | its own namespace, declared `db:<key>/<ticket>` (exclusive, so never shared with a second runner of the same ticket) |
| A migration | a node that declares `db:<key>` (exclusive); nodes touching the schema declare `db:<key>:R`, so the migration waits for them and they wait for it |
| An incompatible need | a different `<key>` (another image or configuration): a separate instance |

Releasing one ticket leaves the service running for the others. A ticket's own `cleanup <owner> <run-id>` matches its own labels
only and refuses an `svc-` run. At teardown each ticket runs `host-admit.mjs service-cleanup <owner> <key> [--apply]` for the
services it used; it takes the exclusive claim on `docker:<key>`, so any user holds it (exit 75, the holders named, nothing
removed), a dead holder's claim is reclaimed on proof as for any claim, and the last ticket's teardown removes the service.
A ticket uses the service for as long as the supervisor drives it, not only while a command runs: the supervisor holds a read
lease (under `supervisor run`; a one-shot `tick` ends with its process) on each `docker:<key>` the ticket declares `:R` (and not
also exclusive) from the tick after its first engine command until its SHIP_READY (or hand-off) is recorded (`leasePass`), so a peer's teardown between two of its
commands finds the service in use. The ticket's own teardown meets no lease of its own once SHIP_READY is recorded; run before
that tick it exits 75 naming the lease, and is run again.

Limits, accepted: a ticket parked for the owner (the supervisor ended) holds no lease and a peer's teardown may then remove the
service, which its next start step recreates (it is test infrastructure holding no evidence or work of record); within one run
the engine's durable locks still serialize two nodes that declare the same `:R` name (safe, only slower); a cleanup process
killed in the instant of its `docker rm` can let a new user find a container being removed, whose start step then runs again;
a teardown that never ran leaves the service for the next `docker-lifecycle.mjs orphans <owner>` look and `service-cleanup`
(the same manual recovery as a ticket's own containers); a literal DAG name ending `:R` now means a shared read.

## Take-over of a run executed without the supervisor (ASTF-173)

An approved run that was initialized and driven by hand has no `wave:` line in its plan. It is taken over IN PLACE through the
normal entry, `supervisor.mjs run --wave <manifest>`: the same run id, engine state, evidence and approval; nothing is migrated
and the owner approves nothing again (BRD 6.2, 18.7, 23.4). There is no second entry point and no migration step.

- **Binding** (`wave.mjs` `adoptionProblem`, checked by every verify). A listed ticket whose plan has no wave line binds only
  when its START verifies and was approved before `RECOVERY_DEFAULTS_CUTOFF` (so a plan approved later always needs its wave
  line), the engine state of that `run_id` exists, the worktree is on the ticket branch, and the manifest adds nothing the START
  did not approve: no dependency, Owner Merge, no `deployment`, Manual release. A present wave line is always checked as a
  wave line (a mismatching one is never taken over), and a plan copy is never taken over. The journal binding records
  `adopted: [keys]`.
- **The manifest** is the orchestrator's host configuration, written next to the plan without touching it: the shape of
  `wave.mjs one` with the run's `run_id`, `worktree`, `branch` and `dag`. `review_routes` route the reviews: when every DAG tier
  is the builder's model, add a `primary` route of another model (it follows the DAG's strong tier; independence from every
  builder is still decided per route). `publication: pull_request` only when the branch already carries its one open
  same-repository PR, else `none`.
- **First tick** (before anything is bound): a builder on an unmapped tier (`adopt_routes_unmapped`), no independent primary or
  second opinion (`adopt_review_route_missing`), and under `pull_request` local commits never pushed (`adopt_unpushed_commits`),
  a remote someone else moved (`adopt_remote_diverged`) or not exactly one open PR (`adopt_pr_missing`, `adopt_pr_ambiguous`)
  refuse the wave with the action; fix it and run again (the journal stays unbound, so nothing is stranded). Otherwise
  `doc.adopted[key]` records the PR number, the head the run was taken over at, and what the engine's take-over rebind
  answered: `kept`, `restored` and `rerun` (nodes still to be built). The `gh` reads name `--repo github.com/<owner>/<repo>`.
- **The branch after the take-over** may carry only that head and the commits the Factory recorded (a base-move merge commit,
  the SHIP commit). A commit made by hand afterwards parks the ticket (`adopt_branch_moved`) before any base move or
  publication: remove it, or push it to its PR yourself and take the run over again in a new wave.
- **User work is kept** (BRD 15.2). Before anything runs, a done node whose files differ from what its builder recorded only by
  hand edits COMMITTED at the inherited head keeps those bytes as its output: the engine's `rebind --head <oid>` (take-over mode,
  before any review) re-binds its fingerprints, records a REBIND event with the head, and restores to done a node a hand drive had
  made stale or whose re-run an earlier boot abandoned. No builder runs over them. Uncommitted or unexplained bytes are never
  accepted (`rebind_takeover_uncommitted`: commit and push them, or remove them), and a node no rule restores whose files hold
  other bytes stops the take-over (`rebind_takeover_unrestorable`). `--head` is refused on a reviewed run
  (`rebind_takeover_reviewed`), a run approved after the cutoff (`rebind_takeover_ineligible`) and another head
  (`rebind_takeover_head`). Kept bytes have no recorded builder, so they raise the classification (raise-only, recorded
  `CLASSIFICATION_RAISED`) to two independent reviews on different models. RED whose spec or RED inputs changed is
  invalidated, whatever its dependents, and re-proven on the ordinary owed path. Every verification still runs on those bytes:
  the one independent review of the whole candidate, the proof (a failing check stops the ticket, the bytes kept), RED where a
  spec changed (`gate red`), and the post-BUILD adversarial examination a run initialised since ASTF-166 owes. An attempt an
  earlier boot left recorded is settled first, on the first tick, by the engine's sweep (`reconcile --deadlines`).
  `doc.adopted[key]` records `kept` (nodes whose hand bytes are their output) and `rerun` (what the engine still re-runs).
- **Publication** (BRD 15.6). The inherited head stays an ancestor of what is published: the SHIP commit sits on it (or, after a
  base move, on the generation merge commit above it), or the inherited head itself is published when it already is the
  reviewed candidate. The push is a fast-forward; the inherited PR is reused and its body keeps the author's text above an
  evidence mark (only the part below it is the evidence a re-run verifies and replaces). It is published through ASTF-156's
  follow-up PR step (the recorded PR is THE PR, `keep_author`): never `gh pr create`, so a PR that is no longer open stops the
  ticket (`pr_prior_not_open`), and a CI correction of a taken-over run keeps the inherited head below it (fast-forward) and
  the same PR. The author's body is read again right before each edit; an interrupted edit whose PR still shows the earlier
  evidence (or none yet) is proven not applied by its probe and made once more, never a permanent `pr_body_mismatch`.
- **A run pinned to another Factory version** is executed only by that version (INV-26), which may have no take-over: such a
  ticket is refused by name before any hand-over (`adopt_runtime_pinned`). Finish it with its own version, or archive it and
  start a new run of the approved plan.

## Known limits

- Nothing measures or reserves host memory or CPU (ASTF-129): a host that cannot run the agreed width shows as a failed
  or slow attempt, never as a hold.
- Cross-process locks between two concurrent ship-ticket runs on one host are not
  provided. Declare `port:`/`db:` locks within a run and use distinct ports per run.
- Gemini/Antigravity adapters are template-only (above).
- **N7, Windows (not a supported engine target).** Process-group quiescence cannot be proven on
  Windows (no pgid). Since D10, an attempt settled by the engine process that launched it and
  COMPLETED with a valid result ends `done` with a `leftover_process` note (its tree is not
  observable); every other attempt (no valid result, or settled by recovery: resume, a later
  gate, the sweep) ends in `quiescence_unknown` and its node `failed`, which `mark failed->pending`
  cannot change. The Windows CI job runs the harness tests that do not need a node to reach
  `done`; the ones that do are skipped with an N7 reason. The carrier's own dispatch and shim
  resolution are exercised there.
- Worker worktree isolation and join are deferred: ownership checks plus content
  fingerprints cover today's failure modes.
- Gate decisions are recorded with `run-engine.mjs gate red|review|ship-ready|unit-review
  --repo <dir> --ticket <key> --run-id <id> --input <json-file>` (and, with `config.earlyChecks`, `gate prove`:
  the pre-review early checks and bounded proof, [prove.md](prove.md)): under the engine
  lock it computes the candidate itself (pinned exclusions), calls `gate.mjs`,
  commits the result and, on ship-ready, appends `SHIP_READY` to RUN-STATE once.
  Exit 0 accepted, 2 refused or judgment point, 1 usage error.
- Real-ticket savings are not measured. The plan's fixture benchmark and an
  `eval.mjs` comparison against the TICKET-F/G/H baseline are still to be run
  on a real ticket; do not quote a saving.
- Windows behavior of the shims is covered by unit tests and the Windows CI job
  with a fake CLI. Real Claude/Codex Windows installs were not exercised.
