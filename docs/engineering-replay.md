# Engineering replay

The [Factory BRD](requirements/FACTORY-BUSINESS-REQUIREMENTS-v1.0.md) §§24.2–24.10 and later owner decisions define success. A recording supplies inputs. Its historical outcome is never the acceptance rule.

## Running verification

Use a disposable checkout on Node 22 or newer with Git. The supervised replay uses POSIX process groups. Use current Node 22 on macOS or Linux for the native SQLite case. No provider login, application install, database server, hosted runner or network is needed.

| Command | Use | Where CI runs it |
| --- | --- | --- |
| `npm run verify:pr` | Ordinary PR checks in sequence on a committed branch with origin/main available | Linux selects scope, validates and runs replay on one runner. Core and failure replay share a second runner. Edited tests and same-name source companions run alongside them only when present. |
| `npm run verify:core` | START, authority, state, DAG, candidate identity, security, durable writes, CI recovery and verification wiring | Ordinary PR or included in full discovery |
| `npm run verify:replay` | Mixed engineering batch through SHIP_READY with authorization refusal and provider fallback | Linux after validation |
| `npm run verify:replay:failures` | Planning, recovery, review, complete security rationale, RED and UI proof, project proof, contention and delivery cases | Ordinary PR or included in full discovery. Inspect named results when cases change. |
| `npm run verify:changed` | Added or edited test files and existing same-name tests for changed modules, including any new regression outside the selections | Ordinary PR. The replay directory runs separately. In CI, failure replay runs matching cases in every edited file and the changed job runs the remaining cases. The core selection leaves edited files to that pair. Standalone focused commands always run their full selection. |
| `npm run verify` | Full regression discovery, replay, exhaustive and mutation | Main, manual dispatch and elevated changes. The full suite replaces the focused subsets. |
| `npm run verify:platform` | Native install, io, process and recovery groups | Only affected groups. Use suffixes such as `npm run verify:platform:io`. |

### Selecting evidence

Use `VERIFY_BASE=<base SHA> npm run -s verify:scope` on a committed candidate. Run the commands above for the returned scope. Git compares the whole branch against the merge base including both sides of renames. The [filters](../scripts/verify-scope.sh) keep authorization, publication, identity, proof and trusted state changes on the full path. A missing comparison base selects everything. The ordinary path uses focused assertions and the real lifecycle instead of repeating the state search or seeded and mutation campaigns. Its five-minute objective is a measurement, never a timeout or permission to ignore failures.

The normal path needs two Linux runners in sequence, with one additional concurrent runner if tests changed. The workflow cancels superseded runs on the same PR. No cache is shared across runners or revisions.

Broad compatibility combines install, io and process in one host job per OS and runs recovery alongside it. The aggregate-count oracle and injected exception sweeps run on Linux. Native path aliases, link identity, real process kills, journal recovery and macOS pressure cases stay on the affected hosts. Shared platform command or runner definition changes trigger the broad matrix.

The native groups exercise installation and update, filesystem and Git identity, child processes and shells, and recovery respectively. A CLI installer change selects install. A launcher change selects process and recovery. Shared runtime changes can select all runtime groups. On ordinary PRs Linux runs only the native cases left after core, changed files and focused replay. Full Linux discovery covers all groups. Portable classification and DAG rules alone need no extra OS. Windows skips POSIX process groups and cannot establish Unix quiescence.

Retain passing results for unchanged implementation, dependencies, platform and inputs. Review the selected scope alongside the diff. Run any affected suite the paths do not capture, including a changed native fixture, a new platform boundary or a runner image change. Use Actions → validate-skills → Run workflow for a broad release check or environment change. For a new OS or cross-cutting port, run full `npm run verify:behaviour` on the affected host too. No evidence is inferred from a skipped job.

### Consolidation and cleanup

The public replay stops at SHIP_READY with publication disabled. The original checkout must remain intact. Test teardown removes the sandbox and proves nothing about Factory cleanup. The [delivery cleanup regression](../skills/ship-ticket/scripts/workspace-cleanup.test.mjs) invokes Factory cleanup twice before teardown, observes removal of the linked worktree and local branch, checks the remote head survives and the archive callback runs once. The second call must be a no-op. Both assertions now share one real Git setup. Retain dirty-work, unpushed-work, archive failure and interruption cases. The separate routing regression checks same-drive fallback and builder attribution, which the batch alone cannot establish.

On broad Linux runs the complete publication and supervisor kill sweeps check the exact representative operations too, including both active review hits. Only those two shorter repetitions are omitted there. They remain available locally and in the relevant native group. Record and security mutants start the files carrying their guard tag. A record witness must still fail with the expected tag. CI classifier mutants face the full corpus if the focused assertions survive. Controls still run unmodified.

The effectiveness prefix excludes incidental mentions of mutants in ordinary tests. The same seeded runs, tagged mutants and exhaustive searches remain required at their existing scope. Each engine mutation must violate its own property on a directed trace with a passing control. This replaces repeating the entire exploration per guard. Event mutants run relevant assertions first, retry survivors against the full file and reject invalid runs. The complete event control and ordinary corpus remain. No release depends on a mutation percentage.

A skipped case supplies no proof. Never use the focused commands as an override for a required check. The shared regression suite still protects hostile input handling, authorization, trusted state, race windows, old runs and recovery boundaries that a single representative replay cannot exhaust.

## What to look for

[Engineering replay](../scripts/replay/engineering.test.mjs) uses the existing host fixture as an already-approved test input. Its synthetic START models what the host supplies. It cannot prove a real owner approved anything. The test invokes the normal workspace, security preflight, START check, wave verifier and supervisor tick, including the pinned runtime. The supervisor launches the engine and collects proof. The test never writes its journal, run state, proof or delivery decision. The simulated reviewer receives the candidate from its actual prompt. Separate scanner processes answer controlled inputs. Their execution and Factory-recorded statuses are checked independently. This does not measure scanner detection quality.

| Sample and BRD | Recorded or controlled input | Required observation and negative control |
| --- | --- | --- |
| CSS and HTML, §§4, 6, 8, 15, 17 | Two independent presentation changes. Preferred builder returns 429 once per affected node | Observe an unavailable attempt and one successful alternate per node without a retry charge. A peer already seeing cooldown can start on the alternate. No second launch on the refused route. Original checkout unchanged. |
| Business logic and application failure, §§7, 9, 11 | Price comparison and lookup timeout edits | Workers write the expected bytes. A native project test checks the output hashes. Missing or altered inputs cannot satisfy this proof. A changed proof environment that produces a failure must stop shipping in the focused proof case. |
| Database and full stack, §§6–9, 11, 14 | Two accounting changes, schema, API and consuming UI | Independent builder jobs can progress. The consumer starts after API completion. In the multi-ticket case two processes create the same table in separate SQLite files, each holds a transaction until its peer arrives, and each database contains only its own row. A missing prerequisite must prevent workspace admission. |
| Mixed batch and payments, §§6, 9, 11–12, 14–16 | Schema → refund API → admin and customer in parallel with independent work. No financial call | Each dependent starts after its prerequisite finishes. Candidate, proof, accepted review and SHIP_READY agree. Changed publication authorization is refused before any worker or publication operation. The main replay is one DAG with inert text. It does not establish cross-ticket merge ordering or elevated-risk judgment. |
| Wrong outcome and invented scope, §§7, 11–12 | In R9 an unknown refund response displays paid. One finding requests pending, another demands a provider change | Repair changes only the status. The engine refuses incomplete confirmation, then accepts the reviewed candidate with the rejection rechecked. No provider change. The supplied adjudication tests enforcement. Human-quality judgment needs live acceptance. |
| Planning and review, §§4–5, 12, 14 | Unavailable planner and challenger, recorded counterpart findings, skipped challenge, incomplete security rows, different candidate | Actual routing tries eligible alternatives, the verifier derives the ledger, required challenge cannot be skipped, a refused review is recollected and stale review authorizes no publication. Missing mandatory verification cannot ship. |
| Failure and resume, §§8, 17–18, 21 | Failed worker, killed drive and worker, killed supervisor after intent, explicit stop, conflicting installation access | Observe re-arm and completion, one recovery without duplicate work, no dispatch under stop, explicit resume and continued independent work. The isolated supervisor crash test uses an external drive stand-in. The killed-build case uses real worker groups. |
| Delivery, §§9, 15–16, 24.6 | Local bare remote, recorded GitHub responses, malformed CI then valid status | Real commit and push, recorded PR request, no merge. Unreadable status can neither ship nor block the peer. Valid evidence for the same head resumes delivery. These component fixtures inject host admission and provider responses. They do not demonstrate a live tracker update. |

Use [recordings.mjs](../scripts/replay/recordings.mjs) for public substitutes. For a local historical run set `FACTORY_REPLAY_PINS` to an absolute path outside this checkout and run `npm run verify:replay`. The JSON has a local `repo` and a `changes` object mapping each sample key to `[firstParentSHA, implementationSHA, relativePath]`. Use full immutable commit IDs and selected UTF-8 text only. An absent first-parent file denotes an addition. The reader checks the parent and changed blob, reads Git objects without checkout, and gives workers neutral filenames. No private application file is executed. Keep the pins, private source, raw logs and any failure snapshots local. CI refuses private inputs.

To add another project, select a real failure or guarantee, keep only the affected source inputs and external replies, adjust the ordinary fixture and DAG in the test, and assert a result outside the agent reply. Do not add project rules to the engine. Retain the original failure and confirm the fixed candidate on the same case.

## Live acceptance and activation

For changes to instructions, native approval, judgment, authentication or a provider adapter, use the affected installed skill in a disposable home on a permitted project with a fresh task. Reuse valid results from the active acceptance session where applicable. Exercise the changed route with real credentials through the provider's normal login. For high risk observe genuine independent challenge before approval and two distinct independent review models. Check whether the engineers resolve an ordinary failure, reject unsupported scope and preserve necessary checks. For delivery changes use an authorized test remote and tracker and verify the resulting head and status from the target. Never authorize a production effect through a recording.

Record the candidate and runtime revision, provider identities, relevant BRD outcomes, interventions, wall time and reported usage in existing acceptance evidence. Mark missing telemetry unknown. Run only the live checks affected by the change and relevant supported environments before release. Replays consume zero model tokens. Fixture token fields are simulated usage.

ASTF-215 is included in the merged baseline d0e340fe. Apply the verification commits together. Compare required check names against the new checks, behaviour and platform jobs before adoption. Keep protection in force. No installer, secret or service is needed. If a replay fails, retain the TAP output, baseline and exact command, identify the failed boundary, and send production defects to Session A. Re-run the affected case after correction without repeating unrelated live work.

## Initial measurements and replacement evidence

The [merged CI baseline](https://github.com/AhmedAbdelfattah0/agentic-software-factory/actions/runs/48478130702) at `c478d9a5` took 60m27s and was cancelled. Summed job intervals were 260m31s, including the cancelled work. Use the successful [PR 291 run](https://github.com/AhmedAbdelfattah0/agentic-software-factory/actions/runs/48972797163) for the same production tree and record hosted results in the draft PR. Do not extrapolate the following measurements to the whole matrix.

| Measurement | Before | After |
| --- | --- | --- |
| macOS, malformed status tests in isolation | 96.50s | 45.24s |
| Offline Linux, serial changed cases including the new replay | 53.94s | 31.64s |
| macOS, concurrent refusal candidate `4e4859f2` | Parallel refusal failed before ASTF-215 | Core 13.00s, public replay 15.79s, targeted failures 98.14s, private replay 19.03s |

The Linux comparison used Node 22.23.5 on one local Docker runner with networking disabled. Aggregate runner time equals elapsed test time for each serial run. The same merged production code was used on both sides. The comparison tree `074c0547` added the single-outage replay, stronger R9 confirmation and SQL isolation. Its first completed replay result arrived in 5.66s. The subsequent parallel variant requires the production correction `42a7a33d`. All times are individual observations, excluding checkout and runner setup.

To reproduce the serial comparison in each snapshot, run the following from the repo root. Include the final file argument only where that file exists.

```sh
node --test --test-concurrency=1 \
  --test-name-pattern='engineering replay through|CI status read whose|after N unreadable|CI status unparsable|two approved tasks run concurrently|R9 end to end via CLI' \
  "skills/ship-ticket/scripts/{acceptance-single-task,acceptance-multi-task,run-engine-repair}.test.mjs" \
  scripts/replay/engineering.test.mjs
```

Two delivery setups have been retired. The combined test inspects all 14 malformed reads, separates unreadable from pending, checks duplicate validations, forbids early handoff and merge, checks the peer's completed work and file bytes, then verifies recovery to the owner-merge endpoint. Command exit failure, unreadable PR metadata and a simultaneous merge precondition still have separate cases. No mandatory workflow job was removed.

For later comparisons use the same candidate scope, operating systems and runner class. Compare workflow start to last completion, sum each job's occupied interval separately, and record the first actionable failure or completed replay. Include cancelled jobs, skips and provider usage explicitly. Treat counts as diagnostics.
