# PROVE — the barriers, the static proof, and the attacks

Loaded when the PROVE phase starts. Parity lives in
[design-parity.md](design-parity.md). The pre-review parity check (the repository's parity guard in its pre-review mode) belongs in PROVE; the sign-off check belongs at SHIP.

Two claims, and they are not the same: **the control exists in the code**, and
**the control engages at runtime**. Only the second survives a middleware
registered in the wrong order or a guard whose route matcher misses the new path.
Establish the first, then test the second.

## What PROVE owns, and what the project's CI owns

PROVE proves the ticket; the project's CI verifies the project. The Factory is
project-agnostic: it never encodes a stack, and the project names its own commands.

- **In PROVE (`config.testCommands` and the plan's check rows):** the ticket's acceptance
  checks; RED/GREEN evidence; the tests the change's affected surface needs; and the
  applicable security evidence (static rows, committed abuse cases, runtime attacks). Choose
  by the ticket's requirements, dependencies and risk, never from a fixed pipeline: a ticket
  that changes a schema or an access rule proves its database and authorization behaviour
  here; a styling ticket does not run database suites.
- **Mandatory security checks (policy 2) are PROVE's, never CI's:** composition (SCA), secret
  scanning and static analysis each have a source the proof runs, or a reviewed not-applicable
  reason ([security-risk.md](security-risk.md) 7b). A CI job's name or a green run proves none.
  Include existing ticket commits in the mandatory secrets check as well as current changes. Run the project's
  range scan over the recorded base through HEAD so secrets added and later removed are covered.
- **In the project's CI, run once:** whole-project lint, typecheck, build, regression and
  database suites. The Factory enumerates
  these commands in UNDERSTAND and requires them green on the committed candidate before
  delivery (SHIP). It does not copy them into `testCommands`; one that a project-wide
  command already runs on the same inputs is left to that command.
- **Never a trade for security:** removing a duplicate run is not removing a check. The
  security evidence and the named specs of every effective control pair (policy 2) stay in
  PROVE whatever the project's CI also runs.
- **No repeat inside the Factory:** `gate ship-ready` runs the proof only when none is bound
  to the current candidate; a proof from `gate prove` is reused while the candidate, base,
  environment and command identity are unchanged, and re-run otherwise. Under security
  policy 2 every entry re-runs at each `gate prove` generation, by design (the spec results
  are computed over one run).

## The proof DAG and its barriers

Run every check in plan section 3b whose "Runs when" has arrived, including an
external check whose tooling and permission are available, and record each
status (`verified`, `partially verified`, `unverified` with the reason, `failed`,
or `not applicable`) in the PROVE event. A check that ran and did not pass is
`failed`, never `unverified`. An approved row moves to `not applicable` only with
a recorded one-line reason in that event.

Build a ready set from declared inputs, writes and exclusive resources. Formatting,
generation or snapshot-update nodes that mutate the candidate finish and join
before readers consume the final snapshot. Whole-repo commands are not assumed
independent: run them concurrently only when their output directories, caches,
ports, datastores and fixtures are proven disjoint.

| Stage | What | Concurrent? |
|---|---|---|
| 0 | candidate-normalizing writers: formatters · generators · snapshot updates | only disjoint ownership; then join |
| 1 | isolated non-mutating repo commands · static security rows · parity classifications · attack inventory/design · docs scan | **yes — dispatch the ready set** |
| 2 | **barrier** → write stage 1's artifacts → one batch of fixes → re-derive | no — write barrier |
| 3 | live attacks | serial per disposable environment; isolated environments may overlap |
| 4 | **barrier** → attack fixes → back to stage 2 | no — write barrier |

**Stage 1 is read-only — it writes nothing at all, artifacts included.** Its
products are held in memory and written at the stage-2 barrier. A static-security
fix can change routes, middleware, config or rendering sinks — exactly what the
inventory and the abuse design were derived from — so fixing mid-stage invalidates
the products still being read, and writing mid-stage does the same to any reader
that picks the file up.

**The barrier runs even when stage 1 found nothing to fix.** It is where stage 1's
artifacts land, not only where fixes are applied. A clean stage 1 still passes
through it; it simply does not increment the mutation budget, because no mutation
happened.

**Stage 2 does not judge by feel which products "look" invalidated.** Compare the
changed file set against each product's inputs and derived scope, and re-run every
product whose inputs moved: the repo's commands, the static rows, the parity
draft, the surface inventory, the abuse design, the docs scan. A surface
enumerated before the fix that created it was never enumerated.

**Stage 4 recomputes the trust-boundary trigger and the complete inventory from
the changed tree** — an attack fix is production code and can add or move a route,
a `request-handler`, an `auth-lifecycle`, a `security-config`, a `rendering-sink`
or an `outbound-data` boundary. Use the exact VAPT kind code when recording each
one. CORS, header, cookie, secret-wiring and ACL/policy surfaces map to
`security-config`; an egress operation carrying credentials or user data maps to
`outbound-data`. Never store a descriptive family label in `kind`.

### Full-stack proof joins at the contract

Frontend and backend unit/lint/build/conformance nodes may overlap when their
outputs and resources are isolated. Each side proves against the same Integration
Contract ID and digest. The orchestrator then joins them, verifies generated
artifacts and ownership, and runs the real integration/end-to-end node that
depends on both. A provider test does not replace consumer conformance, and a
frontend mock does not prove the live provider.

**Under security policy 2, run `gate reassess` after the stage-4 recompute** (and
at the start of PROVE, and after any repair touching mapped files), classifying every
open signal and passing any new or changed boundaries as `surfaces`. No classification
(a reason, cited facts or both) closes a `new-route`, `auth-or-middleware-change` or
`migration-or-rls-change` signal on a path that is not an approved surface: it closes
only through an input surface at that path whose pairs cover the signal's control
class, supplied again on every call. The orchestrator calls
it explicitly (it is not automatic), and review and ship-ready fail closed if it was
skipped. See [security-risk.md](security-risk.md). The effective pair set (approved
pairs plus trusted addenda) is a floor: every pair needs its own named spec to
show a pass. A skipped spec is not a pass.

**Record every boundary in one stable shape.** REVIEW uses this evidence without
re-running the attacks:

```text
boundary_id          stable repository-native identity
kind                 exact kind code from vapt's trust-boundary table
surface              route, handler, sink, job or configuration key
rule_ids[]            applicable VAPT rule IDs
control_paths[]       implementation and transitive control owners
positive_tests[]      test names and outcomes
refusal_tests[]       test names and outcomes
authorization_tests[] test names and outcomes, or []
pairs[]               '<boundary>:<control>' pairs this boundary carries (policy 2), each
                      with its named spec and result
commands[]            exact executed commands and results
```

Use the route method plus path template, middleware export, sink symbol,
configuration key, outbound client operation, job/listener name or equivalent
repository-native identifier. If no stable identity exists, record the exact
limitation rather than inventing one. A REVIEW repair touching a boundary reruns
its mapped tests; a newly introduced boundary receives its applicable attack
coverage before targeted confirmation.

PROVE correction collects every failure from the full proof chain first, fixes them in
one consolidated batch, rederives affected inventories and reruns affected commands,
and continues while each round makes progress (strictly fewer failures, or a failure
set not seen before). When progress stalls, diagnose the cause and change
approach or escalate through the Model Router. For each correction the round total is reported, and neither it nor token usage ever stops it
(`SKILL.md` "Bounded repair"). PROVE prepares
screen classifications and pinned inputs; the complete screen comparison belongs
to REVIEW's independent primary workflow.

Within one batch, fixes with disjoint owned paths and mutable resources may run
concurrently. They still join at one barrier and consume one batch; the
orchestrator rederives evidence from their combined final tree, never from each
worker's partial view.

## Builder fast checks (T0)

T0 is a short list of deterministic checks the repository declares and every builder or repair worker runs on
its **working tree** before handing over (lint, typecheck, `nn-guard`, a secrets scan, a static security scan:
whatever the repository has). It exists because a JWT-shaped literal in an uncommitted spec and an `nn-guard` or
`prefer-const` finding were each found by a full gate run late, at a cost of one whole gate run. T0 is fast
feedback. It does not prove semantic correctness; REVIEW and the tests still do that.

**T0 is DETECTED-class, advisory feedback. It is not an enforced or anti-tamper boundary.** It catches honest
mistakes and clumsy shortcuts early and cheaply. The orchestrator's own independent re-run of `run` only guards against a
forged claim; the reviewers and the final full gates are the authority; a worker acting in the same repository as the same user can still
defeat T0, and nothing here claims otherwise (see "Limits" below).

### The declaration and who may author it

Opt in by committing `.ship-ticket/t0.json` **at the git top level of the base branch** (one place, whatever
`--repo` subdirectory is given; a copy inside a subdirectory is not a declaration):

```json
{"checks":[{"name":"secrets","kind":"secrets","cmd":["gitleaks","dir","--no-banner","{files}"],"files":true,"timeout_ms":120000}]}
```

`cmd` is an argv array, never a shell string. `kind` is one of `lint`, `typecheck`, `nn-guard`, `secrets`,
`security`, `other`. `{files}` becomes one argument per scanned file. The scanners are the repository's own;
this skill ships none (a product `local-gates.sh --fast` is a separate ticket in that repository).

**Trust boundary.** The declared commands run with the caller's environment and permissions. Argv execution only
stops shell interpolation of file names; it does not make a declaration trusted. So:
- the declaration is authored and reviewed like CI configuration, by someone with authority over the repository,
  and lands on the base before any ticket relies on it;
- it is read **from `--base`** (git replacement objects are ignored), never from the branch being checked. A worker that deletes, edits or replaces it
  gets `declaration_tampered`; a declaration that exists only on the branch is ignored (`not_declared`) and never
  executed. A ticket that must change it is changed on the base first, by the repository owner;
- a check fails (`checker_modified`) when its command path, or any argument (or the value after `--opt=`), or the
  real path behind a symlink among them, is a changed file. So list **every config, rules and ignore file the check
  depends on as its own argument or file input of the declared command**, and use installed tools, not scripts the
  ticket is editing. Anything not named in the command (a config found by search, inline suppression comments,
  imported modules, `node_modules`) is not covered: that is REVIEW's and the final gate's job;
- the declared command must itself exit non-zero on a finding (eslint warnings, `gitleaks --exit-code 0` pass).

### Limits (stated, not built)

- `--base` is a commit the caller supplies; T0 does not check who pinned it. The orchestrator passes the base SHA
  it recorded at init; use a full SHA, not a movable ref.
- `verify` trusts the worker's `t0` claim unless the orchestrator also re-runs `run` itself.
- Not scanned: a secret that was staged and then cleaned from the working copy, and intermediate commits between
  base and HEAD (declare a history-mode scanner such as `gitleaks git <base>..HEAD` as its own check if wanted).
- A descendant that leaves the process group (`setsid`, daemonizing) is not reaped after the check exits (Windows:
  no tree is reaped after the check exits).
- A changed file inside a directory argument (for example `semgrep --config rules/`) is not seen by `checker_modified`: name the files.
- A bare command name is not looked up on PATH for `checker_modified`; only paths on disk are compared.
- The `t0_check` evidence row is written by `run-log.mjs`, whose repository resolution trims pathnames (a checkout whose
  directory name ends in CR can mis-resolve) and honours HOME/XDG git config; a pre-existing defect tracked as a
  follow-up under ASTF-42. The verdict never depends on the row.
- On Windows an executable planted in the repository folder can shadow a PATH tool. A changed config the declared
  command does not name, as above.
- The declared commands, a fake binary earlier on PATH, or edits to the skill install by the same user are outside
  what T0 can see.

### Running it

From the ship-ticket skill directory (the one holding `scripts/` and `references/`), after every edit and again before handing over:

```text
node scripts/fast-checks.mjs run --repo <repo> --base <base sha> [--ticket <key> --run-id <id>]
```

- `--base` is required. `--repo` may be a subdirectory of the git top level.
- The scan set is **the working tree** against base: committed, staged, unstaged and untracked files, a renamed file
  under its new path (paths are passed relative to `--repo`). Nothing narrows the set to committed files, and
  `--allow-dirty` does not apply: a dirty secret is scanned. Git-ignored files are out of scope, and the index is not
  scanned separately (a staged secret whose working copy was cleaned is not seen).
- A repository gate script that diffs `merge-base...HEAD` (for example a `local-gates.sh`) misses uncommitted work: run the underlying commands on the working tree instead. A rehearsal with `--allow-dirty` is never evidence.
- A changed submodule, nested repository, symlink, unresolvable path, or a tracked file with an assume-unchanged or
  skip-worktree bit is a **failure**, never a silent drop.
- Anything but a clean exit 0 fails: a non-zero exit, a signal, a missing binary, an invalid or empty
  declaration, a bad `--base`, or a file set git cannot list. Execution duration is passive telemetry (D10): a
  check's `timeout_ms` is its recorded estimate (`estimated_ms`, beside the measured `duration_ms`); no check is
  killed or failed for running long (`timed_out` stays `false`), and a hung check keeps the run waiting. Each check
  runs in its own process group, reaped after it exits (POSIX; on Windows the tree is not reaped once the check has
  exited, a known limit). Windows `.cmd` shims need their real executable; a very large file list can
  exceed the OS argument limit and fails closed.
- A file-scoped check with no changed files is reported `skipped`, not `pass`; `verify` refuses a `skipped` check
  when files changed (`fast_check_skipped`).
- stdout is one JSON verdict of names, enums and counts. Scanner output is not in it (a secrets scanner echoes
  the secret); a failing check's output tail is on stderr for you.
- With `--ticket` and `--run-id` it records a `t0_check` activity row (`outcome` pass, fail or not_declared;
  numeric metrics `checks`, `failed`, `files`, `timed_out`). A run-log error never changes the verdict.
- No declaration at base: exit 0, code `not_declared`, nothing else changes.

### Reporting and verifying

When the repository declares T0, the worker report carries a fifth key `t0`, copied from the verdict's `report`
(`brief.mjs build --t0 <repo>/.ship-ticket/t0.json` adds this instruction to the brief; an optional well-formed
`t0` key is accepted by the report parser, so the carrier still reports such a report as structured). The
orchestrator runs `node scripts/fast-checks.mjs verify --repo <repo> --base <base sha> --report-file <final message file>`
and does not freeze a candidate when it exits 1: `fast_check_missing` (no `t0`), `fast_check_incomplete` (a declared
check is not reported), `fast_check_failed`, `fast_check_skipped`, `declaration_tampered`. The `t0` value is the
worker's own claim: re-run `run` yourself before freeze.

**Status: AC1 is only partly met.** The parser (`t0Declared`) and `verify` exist and are tested; the engine does not
call `verify` at freeze and the carrier does not require `t0`. That freeze integration and mutation validity are
separate slices (S-01b2, S-01c); the risk-triggered test kinds are below.

## Early checks and the pre-review proof (`gate prove`)

Every new run has `config.earlyChecks: { version: 1 }` (set by `init`; the DAG bytes and their digest are unchanged), so
the working-tree checks and the bounded proof run before REVIEW. A run started before this keeps its recorded semantics:
without the flag, ship-ready runs the proof after review. After the builders finish and after every repair, the Engine runs (the supervisor issues it when `next` names it; never by hand on a supervised run):

```text
node scripts/run-engine.mjs gate prove --repo <repo> --ticket <key> --run-id <id> --input <file holding {}>
```

- **Early checks** are the T0 declaration above (`.ship-ticket/t0.json`, read from the merge base, the same scan set
  and argv), run by the engine itself, each check under the engine's runner protocol with its own `timeout_ms` (kept
  as declared, 100 ms to 30 min: the recorded estimate, never a limit) and with every `GIT_*` variable removed, as standalone T0 runs it. The record
  `early_checks` holds names, enums and numbers only. No copy of a check's output is ever written to disk, also when
  its runner is refused or interrupted: a secrets scanner echoes the secret. No declaration is `not_declared`, which
  passes.
- **Prove generations.** Each `gate prove` starts a generation and persists it as `running`, unbinding the earlier
  early-check and proof records, BEFORE any command is released. Only a generation that completed successfully on the
  current candidate makes REVIEW eligible. An interrupted generation (the engine killed, a crash) or a refused one
  (`quiescence_unknown`, drift) stays not proven through resume and recovery, and per-entry reuse draws only on the proof
  of a completed generation.
- **The bounded proof** is the same `testCommands` run ship-ready performs, in declaration order. An entry may set its
  own duration estimate `timeoutMs` (1 s to 1 h; default `config.timeoutMs`), recorded and never enforced (D10: no
  entry is ended by elapsed time; `proof_entry_timeout` is no longer produced). A failed entry, a failed early check and (policy 2) an unproven control are named and kept in `S.proof_failures`; the
  next `gate prove` on unchanged code refuses `proof_failure_unresolved` until the code changes or a `proof_diagnosis` of
  `transient_infrastructure` names it (B59, execution-harness.md; what never started is infrastructure and runs again
  without one). A re-running `gate prove` runs the entries without a reusable pass and their dependency closure: their declared `after` setups, every entry that declares `after` on a re-run entry, and every setup,
  consumer and teardown of a resource any re-run entry declares. A consumer that passed against an earlier setup
  execution is therefore re-run with the new one, never reused. Under security policy 2 every entry re-runs, and prove
  (and REVIEW) also refuse `control_unproven` while an effective pair spec is not `pass` (skipped, missing or
  truncated report), as ship-ready does. A runner that PASSED (an accepted result frame, exit 0, no binding drift) but whose process group
  cannot be proven gone gets one best-effort retire and is then recorded with a `leftover_process` note, its lock released
  (D10); a failing runner (a non-zero exit is a failed check) or one without a valid result whose group cannot be proven
  gone stays `unknown` (`quiescence_unknown`), as before.
- **A failure is corrected, not parked.** On a supervised run a verification failure becomes a recorded technical
  deviation, one per DAG node in turn, whose brief names the failed commands and forbids weakening them; from the third
  failure of the same checks it asks for the root cause and a different approach. When every node's correction left the
  code unchanged the ticket is Blocked `proof_correction_no_effect`. A correction makes
  progress when something every earlier report since the last accepted proof said is gone (a repeated report, or one that
  only adds lines, is not progress), judged on their failure lines from stdout
  and the last 64 KiB of stderr, with times, ids, temp paths, source positions and failure totals beside the failures removed, order ignored. Only digests are
  stored, never the text. Once every node has had a root-cause correction without progress the ticket parks
  `proof_correction_no_progress` (a new failure report or the next operator `run` resumes it); a report that first only adds to an earlier one gets one more root-cause correction before
  that. On a taken-over run that kept hand edits the correction is targeted: the brief requires keeping them. A mandatory security check left unverified is
  refused `security_check_unproven` and routed to its verification instead.
- **A command that never started.** It verified nothing and never passes (ASTF-205, ASTF-211). A command that STARTED and failed
  because a dependency or the environment was missing is a verification failure: the correction worker prepares it with the
  project's own commands. A command whose path is worktree-relative (ignored by git or not, resolved inside the worktree, such as a
  dependency never installed) that cannot be executed goes to the same correction, running the real tool, never a stub, with the
  project's locked install and no tracked-file change outside the write set; the gate then runs once fresh on the same candidate
  (preparing an ignored path changes no candidate byte). A run that still cannot start is parked `proof_command_unavailable`, never
  Blocked. A bare PATH tool, an absolute path or a path outside the worktree is outside the code: the supervisor reruns the gate
  twice, then the ticket is parked `proof_command_unavailable`, naming the command and the error. For either park, a normal tick
  retries the real proof when the failed executables resolve with changed fingerprints. An explicit `run` also retries.
  Delivery stays blocked until the proof passes.
- **After the commands.** A proof that itself re-points the repository identity, moves the local base or rewrites an
  accepted leaf RED spec is refused and bound to nothing. Ship-ready reuses the proof; when only its merge base or
  environment moved it proves again once and re-evaluates every ship-ready check.
- **Executables.** Each entry's command is resolved once the way exec resolves it (a slash path or each PATH component
  relative to the repository, walked physically, the first regular file with the execute bit; no PATH: unresolved), that
  file is fingerprinted by content (path, physical path and a hash of its whole content; never size or mtime, so a
  byte-identical reinstall reuses the proof), and the engine runs that resolved path. A `#!` script also carries its
  interpreter's fingerprint, one level deep: `#!/bin/sh` is that file, `#!/usr/bin/env name` and `env -S name` resolve
  `name` on PATH; an assignment, any other env option, a quoted name or an interpreter that does not resolve leaves the
  script unresolved. An unresolved command (missing, not executable, or Windows, where PATHEXT is not modelled)
  is never reusable: a proof that just ran still binds its REVIEW, and ship-ready runs it again. Not fingerprinted: files
  reached through a command's arguments; the file can still change between the fingerprint and the exec.
- **Early-check executables.** Each early check records its executable's fingerprint when it runs. REVIEW refuses
  `prove_required` when it changed since, or when the check ran without one (a prove from before this record). Ship-ready
  never reuses such an early check: it proves again itself, as for a moved merge base (`prove_required` only while a RED is
  owed). An early check whose tool cannot be fingerprinted binds its REVIEW and is proved again at every ship-ready. A proof
  that rewrites an early check's tool while it runs binds nothing (`proof_inputs_changed`).
- **Reuse needs equal inputs.** A proof row is reused, at the next prove or at ship-ready, only while the candidate,
  the base commit, the environment identity and the entry's command identity are all unchanged. Anything else runs
  fresh. The environment identity is UNQUALIFIED: platform, architecture, Node version, the inherited environment minus
  the variables that only identify an invocation (the list is in execution-harness.md; the commands run without them)
  and each command's resolved executable. It does not cover files a command reads through its arguments, services or
  images. The merge base is bound too, so there is no reuse across a rebase here.
- **Policy version.** An opted-in run records the early-checks twin of its version (core version + 100,
  [execution-harness.md](execution-harness.md) "Policy version"), so an engine without this step refuses to resume it.
  Unit reviews (`gate unit-review`) are not gated by prove; the final review is.
- **Review waits for it.** An original review or a confirmation is refused with `prove_required` unless early checks
  and the proof of the current candidate passed and their inputs still hold. Ship-ready refuses the same way without
  passing early checks, and it re-runs a proof whose inputs changed.
- **The final committed/range run is kept.** Early checks scan the working tree only (`scope: 'working-tree'`). A
  history or commit-range check, such as `gitleaks git <base>..HEAD`, misses uncommitted work, so
  verify the complete published range, including secrets added and then removed. SHIP_READY of such a run reports
  `final_gates: 'required'`; nothing here satisfies the final run.

**Setup/consumer/teardown contract (D8).** The run order is the declaration order, and the engine never reorders a
digest-bound DAG. Entries that share state declare it: `resource` (a name), `role` (`setup`, `consumer` or `teardown`),
and `after` (names of entries declared earlier). Preflight and init refuse (`dag_invalid`) when:
- an `after` names an entry declared later;
- a consumer does not declare every setup of its resource (for example a reset declared after a reader);
- a teardown does not declare every consumer of its resource.

Shared state that no entry declares cannot be detected.

## Risk-triggered test kinds (T1-S)

Opt-in per plan or per repository. When the plan opts in (a `test-triggers:` line, or a repository
`.ship-ticket/test-triggers.json`), load [test-kinds.md](test-kinds.md); otherwise nothing changes. The engine-enforced evidence option and its limits are in the same file.

## The static proof

Run only the **security rows** of `code-quality`'s routed stack reference —
`BE-SEC-*`, `BE-AUTH-*`, `BE-TEN-*` from `stack-backend.md`, or the stack's
equivalents — over the changed surfaces.

**Trace the control; do not assume the diff contains it.** A surface's control
often lives in **unchanged** middleware, config or a base class. Follow each
in-scope surface through its whole static control path, including the parts this
ticket did not touch.

**Where no static mapping exists** — a stack with no stack reference, `code-quality`
or the applicable stack reference not installed, a control with no readable
owner — say so. That half is **declared degraded**, not
proven, so the runtime test is checked against a claim you actually made.

**Emit a stable security-evidence map** listing each in-scope surface, every
transitive control owner, the applicable rule-inventory version and the named
tests. Bind the artifact to the reviewed file contents through REVIEW's candidate
ID; do not maintain a second scope-binding ceremony.

A fix here is production code: it re-runs the repo's commands for the files it
touched.

## The attacks

Invoke `vapt`. **This skill owns *when* the gate fires and *what artifact it
produces*; `vapt` owns the rule set, the trust-boundary taxonomy and the rules of
engagement.** Do not restate its rules here.

### When it fires

**`vapt` owns the trust-boundary taxonomy — read it there rather than from a copy
that can drift.** What this skill owns is the trigger's *strictness*: skip **only**
when the diff touches none of `vapt`'s boundaries, name every changed file you
excluded and why, and treat uncertain applicability as a reason to run the gate,
never to skip it.

### Coverage is applicability-driven, always

**Every `VAPT-*` class whose surface the diff touches is in force, in every run.**
Any class not run is declared inapplicable *with evidence*.

**`security-sensitive` requires explicit attack and security outcomes in the
primary review and changes no attack coverage.** There is no label-selected reduced set; only a
missing-engine fallback may reduce execution, and that reduction is declared by
name.

### Local only

Attack a **local, disposable instance**. Never production, never shared staging,
no matter who owns it. Only a shared environment reachable, or an app that cannot
run locally at all → `WAIT_FOR_USER` with the one safe capability needed.

The artifact records stable rule IDs, route names, test names, control symbols
and outcomes. Do not maintain hand counts or use mutable line numbers as the
identity of evidence. This replaces later citation and count repairs.

Each abuse case becomes a test in **this repo's own runners**, named for the rule
it defends (`VAPT-API-01: user B cannot read user A's invoice`) and asserting the
**refusal** rather than the guard's internals. Not a report — this is why CI
blocks the merge rather than an agent's summary.

### Share the test definition; execute it per route

`vapt` owns how equivalence classes and control-path fingerprints are computed.
**The one rule this skill adds, because it is an orchestration rule and gets lost
otherwise: grouping saves *authoring*, never *execution*.** Write each abuse case
once, table-driven, and run every applicable assertion against **every** in-scope
route. Identical static fingerprints do not prove identical runtime behaviour —
shared middleware branches on method, path, route metadata, parameters, resource
type and datastore state — so a route whose equivalence to its class is unproven
carries its own full tests.

### Inventory and design fan out; attack environments isolate

Enumerating surfaces and designing abuse cases are read-only and parallelize
cleanly — the count is in the plan's section 8. Within one disposable environment,
live attacks are serial because workers share the port, datastore, principals,
fixtures and destructive state. They may overlap only when the repository already
supports proven-isolated instances with distinct ports, datastores, principals,
credentials and no shared external state. Do not build extra infrastructure only
to manufacture concurrency; uncertain isolation means serial execution.
Declare each environment's port, datastore and container as exclusive harness
locks (`port:`, `db:`, `docker:`), start containers with the owner/run labels
from `docker-lifecycle.mjs labels`, and check `reuse` before starting another
one. A `reuse` ID is a candidate: attach only after confirming its ports and
datastore are this environment's ([execution-harness.md](execution-harness.md)).

### Fixes

An `[NN]` finding is fixed, never cited away — only an explicit recorded user
waiver clears one. A fix that changes production code re-runs the repo's commands
and the static rows for the files it touched. **Loosening or deleting the test is
not a fix.**

### Missing principals degrade loudly

Authorization classes need anonymous plus two cross-tenant users, plus roles if
the system has them. If the project cannot produce those fixtures, the affected
classes are declared **DEGRADED by ID**. They do not silently pass.

### When `vapt` itself is absent

The gate does not disappear with the skill. Run the reduced form yourself against
a local instance, **choosing the set by each surface's family** — an API minimum
asserted over a config-only surface proves nothing:

| Surface family | Reduced minimum |
|---|---|
| API / request handler | authorization across principals · tenancy isolation · mass assignment or injection on the input it takes |
| Browser / rendering sink | stored and reflected injection into the sink · authorization on the view |
| Configuration (CORS, headers, cookies, secrets) | the origin policy actually enforced · the cookie and header flags actually set |

Commit those tests in the repo's own runner and record **`DEGRADED`**. For the
rules you cannot enumerate by ID without the skill, declare
`untested_families: [...]` **plus** `rule_inventory: unavailable`. **Never invent
an ID.** With the skill installed, families instead of IDs is an under-declaration
and therefore a FAIL.

### Runtime outcome and review handoff

Use the canonical outcome vocabulary in [ship.md](ship.md). `outcome: PASS` with
`execution_mode: FULL` means the canonical class → routes → controls → tests map
is complete; every applicable rule is green for every route; each route has its
positive control and refusal assertion; there are zero unfixed `[NN]` findings;
test-quality passed or its degradation is declared; every excluded changed file
is named; and there is no coverage degradation.

Use `outcome: PASS` with `execution_mode: GROUPED` when the same conditions hold,
shared test definitions were used, and every route was still executed against
them. Use `outcome: DEGRADED` with `execution_mode: REDUCED` when the executed
reduced set is committed and green and every unexercised rule or family is named
with its cause. Otherwise use `outcome: FAIL`.

PROVE runs the attacks and produces the evidence. It dispatches no reviewer.
Hand the final surface map, rule-to-test map, test outcomes and production control
paths to REVIEW's independent primary workflow. That workflow returns
`attack_review_outcome`, and `security_outcome` when the plan is
security-sensitive, without running the attacks again. A REVIEW repair that
touches a mapped boundary reruns only its affected abuse tests; a new boundary
receives its applicable attack coverage before confirmation.

### Enforcement is machine, not honour-system

The abuse tests run in the repo's existing test job. That is the enforcement that
always exists.

A merge-blocking CI check that validates the artifact — same PR-side slot as
`nn-guard` — is stronger, and **its presence is checked with the other companions,
up front**. This GATE invocation is detect-only: if the repo has it, validate its
trigger and wait for it; if not, record `enforcement_outcome: DEGRADED` with the
policy/config locations checked and do not invent a check. Installation belongs
only to explicit setup work whose approved Design Contract names the CI paths and
whose edit occurs before its own freeze.

Where the check does exist it accepts `outcome: PASS` with `execution_mode: FULL |
GROUPED`, or `outcome: DEGRADED` with `execution_mode: REDUCED`. For `DEGRADED`
it verifies each in-scope surface carries its family's reduced set, green. When
the VAPT inventory exists, every unexercised rule is listed by ID. When the skill
itself was unavailable, the record instead carries every untested family plus
`rule_inventory: unavailable`; consumers must accept that declared fallback and
must not require invented IDs. A verdict it cannot parse is a FAIL.

PROVE shows the planned controls engage. The separate examination of the built behaviour, and the engine's run of the
probes it writes, belongs to the original review ([review.md](review.md) "Adversarial rows").

## Tests and docs

**`test-quality` runs once**, over the whole final test diff — ordinary tests and
abuse tests together, whether or not the attacks fired. Abuse tests are test code
and get no exemption. That single result is the evidence for the rule pass's
`TEST` row. A must-fix violation is fixed here, and any test edit re-runs the
affected tests. It is its own step precisely so a change that adds tests but
touches no trust boundary still produces `TEST` evidence rather than an empty row.

**Docs, before REVIEW.** Where the diff touches docs surfaces, run the full
`docs-accuracy` guard — that is the `DOC` row's evidence, and a row backed only by
a rename grep would be overclaiming. **Additionally, wherever this ticket renamed
or changed documented behaviour** — a symbol, endpoint, flag or default — grep
every docs surface for the old name and **fix it now**. A doc edit made after
REVIEW passes would be unreviewed content in the commit.

Once ordinary and abuse tests are final, `test-quality`, `docs-accuracy`, final
static rows and UI-evidence preparation form a read-only ready set and run
concurrently when their inputs and tools do not mutate shared output. Collect all
must-fix results before opening the single repair barrier; do not repair one while
another reader is still inspecting the old candidate.

### Test reliability and evidence

On an Nx monorepo the RED runner is direct Vitest, not Nx ([execution-harness.md](execution-harness.md), `testCommands`).

A test must not depend on wall-clock time, a sleep used as synchronisation, a shared temp name or scheduler
order. A test that is red in the suite and green alone is a verification-reliability incident: record it.
Passing alone is diagnostic, not proof. Record the incident in the PROVE record. Do not fix it with a longer timeout, a retry or less parallelism;
remove the dependency (injected clock, barrier, readiness file published after the guarded state is
installed, unique temp directory).

Run the in-scope development checks as needed; the ticket's task-specific proof is final verification, and the project's CI stays required. Bind the evidence
to the exact `candidate_id`; evidence for another candidate ID is stale. Unavailable hosted CI is never a pass.
