# Engineering replay

The [Factory BRD](requirements/FACTORY-BUSINESS-REQUIREMENTS-v1.0.md) §§24.2–24.10 and later owner decisions define success. A recording supplies inputs. Its historical outcome is never the acceptance rule.

## Running verification

Use a disposable checkout on Node 22 or newer with Git. The supervised replay uses POSIX process groups. Use current Node 22 on macOS or Linux for the native SQLite case. No provider login, application install, database server, hosted runner or network is needed.

| Command | Use | Where CI runs it |
| --- | --- | --- |
| `npm run verify:core` | Focused START and digest, candidate identity, security gate and CI recovery checks | Inside the full Linux behaviour run |
| `npm run verify:replay` | Mixed engineering batch from worktree preparation to SHIP_READY including authorization refusal and provider fallback | Linux validate job immediately after skill validation, also in local `npm run verify` |
| `npm run verify:replay:failures` | Selected planning, recovery, review, project proof, contention and delivery cases | The existing behaviour shards run these files in full. The named subset is for local diagnosis. If a title changes, update the selector and inspect the named TAP results. |
| `npm run verify` | Full local definition | Linux runs all ordinary tests. Exhaustive and mutation run on scoped PRs and every main push. |
| `npm run verify:platform` | Native io, process and recovery groups | macOS and Windows on each PR and main push. Run individual groups with the corresponding suffix, e.g. `npm run verify:platform:io`. |

### Platform coverage and replacement decisions

Linux discovers all ordinary tests through the unchanged globs. Native Node shards partition those files. This covers portable policy, risk classification, graph decisions, evidence schemas, review adjudication, authorization and recording playback once. The public batch runs separately during validation. Local core and failure selections are shortcuts, never extra CI passes.

On the two other systems, io covers CLI install/update, Git and worktree paths, file identity, copies, links and durable writes. Process covers shells, shims, sealed runners, host admission, shared services and platform-specific verification channels. Recovery covers real child termination, restart, cleanup, ownership, locks, publication, migration of worktrees and concurrent workers. Mixed suites use named cases including the macOS LaunchAgents check. Keep new OS-dependent tests in these groups. Check named results after renames. Windows skips POSIX process groups and cannot establish Unix quiescence. Use full `npm run verify:behaviour` on affected release hosts for changes spanning these boundaries or a new supported environment. Retain the live checks below for provider or instruction changes.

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

ASTF-215 is included in the merged baseline d0e340fe. Apply the verification commits together. Compare all required check names against the new behaviour and platform jobs before adoption. Keep protection in force. No installer, secret or service is needed. If a replay fails, retain the TAP output, baseline and exact command, identify the failed boundary, and send production defects to Session A. Re-run the affected case after correction without repeating unrelated live work.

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
