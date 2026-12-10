# Sprint and extended run

Source of truth: [skills/ship-ticket/references/sprint.md](../skills/ship-ticket/references/sprint.md).
This is a procedure above the single-ticket workflow. It adds no engine, scheduler or queue of its own: the batch runs
through the same supervisor as one ticket (`supervisor.mjs run --wave <manifest>`, which launches each step as its own
detached process under one wave journal); every ticket still runs the normal phases, plan, review and gates.

## Flow

```mermaid
flowchart TB
  A["Intake: sprint link, board or explicit ticket list"] --> B["Read every ticket in full, as data"]
  B --> C["Code reality check on a fresh base:<br/>done_in_code, needs_rescope, line-drift"]
  C --> D["Dependency and parallelism analysis<br/>guesses are marked GUESS"]
  D --> E["Proposed execution order (waves)"]
  E --> F["One consolidated question list to the owner"]
  F --> G["ONE unified plan + wave manifest<br/>approved once"]
  G --> H["Factory derives ticket plans and STARTs; the supervisor runs every ticket<br/>as dependencies allow, recording each state in the journal"]
  H --> I{"Genuine owner stop<br/>or capability blocker?"}
  I -- yes --> J["Park that ticket and its dependents only"]
  I -- no --> K["PR open or SHIP_READY"]
  J --> H
  K --> L{"Merge opt-in?"}
  L -- "default no" --> M["Owner merges"]
  L -- yes --> N["Orchestrator merges after exact-head review PASS,<br/>second-opinion PASS where two reviews are owed, local gates, green CI"]
```

## Key rules

- **Intake.** Jira by sprint id or open sprints; Azure DevOps by iteration path (untested until first
  use); or an explicit ticket list or existing waves. Tickets with an open pull request and parked
  tickets are excluded, each with a reason.
- **Waves are presentation labels, not an approval boundary or an execution barrier.** One unified plan and one native approval cover the batch; the Factory writes each ticket's plan file and START afterwards without asking again. Dependencies are validated and readiness is computed across the whole approved batch, so a ticket waits only for its declared dependencies, never for its wave. Three to four tickets per wave is a presentation target; there is no per-wave count of ELEVATED tickets. Tickets that share a file, function, table or migration object, verified from the code, are ordered by a declared dependency.
- **One question list.** Every product question, guess, merge-mode question and the
  second-reviewer check go to the owner once, before any plan approval.
- **No queue file.** The approved plan, the wave manifest, the wave journal and the engine state are the record; `supervisor.mjs status --wave <manifest>` prints the operator view derived from them (read-only). The journal is never an approval: plan approvals, digests and engine state stay authoritative.
- **Counts, not a cap.** Tickets and second-reviewer runs are counted separately as telemetry; no count limits how many start. The orchestrator keeps the count. Wall-clock duration is telemetry only (D10): elapsed hours never stop or park an extended run.
- **Merge is always opt-in.** The delivery choice is made once at the start of every run, in the
  unified plan: Manual (Owner Merge, the default) or Automatic (Automatic Merge). There is no per-class
  scope; the repository's native policy (branch protection, required checks, deployment environments)
  governs. A resumed run reads the recorded choice and never asks again. Manual never merges or deploys.
  Under Automatic, each environment the merge deploys to is recorded as a deployment obligation; a
  ticket whose deploy coupling cannot be determined is parked `needs-owner-authority`.
- **Owner stops and capability blockers** (security, approval, ownership, a drift, security or base `RETRY`, no reviewer or credentials) park the ticket and its genuine
  dependents. Routine failures are corrected by the Factory inside the approved scope; routine rebasing is Factory work. Independent work continues.
- **Preflight.** Before the first ticket starts, permissions must be pre-granted and, for a wave with any task that owes two reviews
  (everything except an explicit low-complexity STANDARD task, ASTF-139), a second reviewer must be able to run, or the run does not start.
- **Cold resume.** A fresh session runs `supervisor.mjs run --wave <manifest>` again: approvals and completed work are reused, nothing already done is repeated. It re-checks the live tracker, pull
  requests and base before acting outside the run; artifacts win when they disagree.

## Status

Intake and the wave queue have been exercised as a dry run and a cold-resume test, not as a live
multi-wave run. The Azure DevOps path and any unattended driver are not exercised. See the table in
the [README](../README.md#verified-vs-not-yet-exercised).
