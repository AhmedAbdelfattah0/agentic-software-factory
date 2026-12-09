# Engine guarantees and limits

What the execution engine in `skills/ship-ticket/scripts/` guarantees, under which conditions, and
where its edges are. For the capability overview see [adaptive-execution.md](adaptive-execution.md).

## When the guarantees apply

The guarantees apply when the orchestrator drives a run through `run-engine.mjs`. The skill also
documents a hand-run flow that uses the same scripts one at a time (SKILL.md, execution-harness.md).
In a STANDARD run the orchestrator records which path it took with a warning; an ELEVATED run waits for
the person. The engine cannot tell who approved a plan: approval is the host's plan mode, and the
engine binds that approval to a digest. Reviewer identities are checked for distinctness, and the
orchestrator is the party that runs reviews; the engine never dispatches REVIEW.

## Counters are telemetry (owner decision D11)

No count stops work: node retries, the unit re-check allowance, invalidations, nothing-ran and launch-failure counts,
probe counts and correction or recon rounds are recorded and reported. What still stops or bounds work: G1 an ambiguous
effect is never replayed; G2 ownership is judged from the attempt's own snapshot; G3 nothing executes for a terminal or
Blocked ticket; G4 each automatic re-attempt is bounded within one command and paced across commands; G5 two failed
review rounds lead to the root-cause assessment, then a different path or a Block; G6 every stop is visible with its
cause. A parked node is continued by the supervising agent with `mark` or `resume` (execution-harness.md "Stops and how
to continue").

## Refusal codes

| Code | Meaning |
|---|---|
| `approval_mismatch` | The plan no longer matches the digest in the START event. |
| `dag_mismatch` | The task graph differs from the one bound at approval. |
| `dispatched_before_red` | A production node was dispatched before its required RED was accepted. |
| `missing_risk_evidence` | A risk label's evidence kinds are not all present at ship-ready. |
| `missing_local_proof` | The engine's own re-run of the plan's test commands did not pass. |
| `missing_second_opinion` | No second-opinion record. |
| `reviewers_not_distinct`, `reviewer_is_builder` | Recorded identities collide with each other or with a builder. |
| `stale_candidate` | A review names a candidate other than the frozen one. |
| `confirmation_spent`, `round_limit` | A second confirmation or second review repair was requested, or a `prove`-kind repair item exceeded the engine backstop (no production path enqueues one; routine PROVE correction follows the progress rule in the spine). |
| `ownership_violation`, `repair_outside_findings` | A worker wrote outside its declared set. |
| `post_freeze_drift` | The tree changed after the review freeze beyond covered drift. |
| `ADMISSION_REFUSED` (logged) | Only in runs recorded before ASTF-129, when an estimate-based admission held extra parallel work. Nothing emits it now. |

## Ownership

The engine snapshots the tree before and after each worker and fails the node on a write outside its
declared set. Workers share one working tree, so the write is detected after the worker exits; the
engine does not sandbox or revert it. Worker worktree isolation is deferred.

## Durability and crash model

State writes are atomic, each ticket has a lock, and `resume` reconciles live and dead workers. The
crash suites cover deterministic faults and SIGKILL for accidental or buggy workers, not power loss.
The engine is POSIX. Locks are per run; there are no cross-run locks between two ship-ticket runs on
one host.

## Execution duration

Execution duration is passive telemetry (owner decision D10). The engine, the carrier, the runners, the T0 checks, the
sweep (`reconcile --deadlines`) and the supervisor never stop, fail or settle work because it ran longer than its
estimate: there is no owner timer, runner timer, carrier timer, sweep kill or tick watchdog. Estimates (`timeoutMs`, the
supervisor's per-op bounds) and actual durations are recorded; nothing warns or asks for approval. Infrastructure
timeouts remain and bound no development work: lock acquisition, connection and handshake (the subscription check),
short git/ps/sysctl reads, the 5 s post-exit result-pipe close and the sweep's bounded bookkeeping subprocess.

Limits (accepted by the owner): a slow attempt and a hung one cannot be told apart, and process existence alone is not
health. A hung attempt keeps its resource locks and its host claim; a hung heavy command (a drive or gate) keeps its claimed
resources, so other work on those resources is held (`held_resource`, paced retries; `long_hold` is flagged to the owner after
24 h) and a hung supervisor tick holds the journal lock, so later ticks do nothing. Independent work therefore waits
until a human (or the supervisor's existing recovery, once the process is gone) intervenes; `status` (its
`live_attempts`: pid, start time) and the supervisor journal show what is still running. Perfect cleanup is not
required: a completed attempt with a valid result (the launcher's own envelope for that attempt, a clean ownership
check; a check runner must exit 0 with no binding drift) whose group cannot be proven gone is recorded with a
`leftover_process` note and its locks released, but only when the group is attributable (the launching engine process
settles it, or its identity is verified); a group of unknown identity, a failed attempt or one without a valid result
keeps `quiescence_unknown` and its locks. A run state holding such a note is refused by a pre-D10 engine (`legacy_state`).

## Platform notes

- CLI and harness suites run in CI on ubuntu, macOS and Windows (Node 22). Engine property and
  mutation suites run on ubuntu only, and some engine tests are skipped on Windows.
- There is no host admission (ASTF-129): nothing reads memory pressure, load, swap or CPU count before work
  starts. `host-admit.mjs run` records resource claims on any POSIX host; on Windows it prints
  `platform_unsupported` (no process groups), which is not an allow.

## Opt-in features

Risk floor (`.ship-ticket/risk-paths.json`), units, test kinds, pinned base and
repository identity apply only to runs and repositories that opt in. Each has its own test suite; none
is exercised on a recorded real ticket.

## Token telemetry

Token usage never gates anything (owner decision D9, 2026-11-28). A DAG's optional `config.budget` is an
estimate; the engine records it beside the actual usage and the difference (`status.budget`) for
retrospective analysis. Usage over the estimate, by any amount, triggers no stop, warning, judgment, re-plan
or owner step, and no hard token limit exists. Real provider quota or availability errors are handled as
provider facts, not as token budgets.

## Review and reviewer identity

Review identities and the second-opinion `route` are recorded strings; the gate checks presence and
distinctness. Cross-provider diversity is derived by code only for risky unit reviews. The two-cycle
root-cause assessment after a failed confirmation is an agent and owner procedure.

## Explicit limitations of the one-approval model

- Any edit to the approved plan bytes changes its digest and therefore needs re-approval. There is no delegated plan refinement.
- A ticket whose plan genuinely cannot be written before its dependency exists is not plannable in the batch and needs its own plan approval later.

## Known friction

- Plan Mode has one writable file, so per-ticket drafts are staged outside it (or one Plan Mode cycle runs per ticket).
- The host may need one owner sentence before the Factory writes a START.
- A base move after the review freeze needs a factory `RETRY`; the engine refuses the old review.
- Several engine messages still say "owner RETRY"; the judgment-code table in `execution-harness.md` governs.

## Telemetry

Run logs and summaries are best effort and are not audit evidence.
