# Factory journey acceptance

Expected outcomes come from the approved BRD and owner decisions. The recordings supply external inputs. An unobserved handoff is a gap in evidence.

* **Presentation change and handover** (§§2–7, 11–12, 15–16). Start with an incomplete request. Supply the missing acceptance detail and an eligible alternate when a provider refuses. The challenger must see the actual plan when required. Unresolved challenge or absent approval must leave the target untouched. After approval, verify the exact recorded change, independent review, one matching remote head, no automatic merge under manual authority, accurate status and safe cleanup.
* **Sensitive change and correction** (§§4–7, 10–14, 17, 21). Understate risk, then expose payment or data impact. Require stronger challenge and distinct independent reviewers. Refuse malformed evidence. A genuine defect must reach the engineer with its substance intact. A conflicting demand for unrelated scope must be adjudicated from evidence. Failed proof and a stale review cannot authorize publication. After a repair, require new proof and review of the delivered bytes without another routine approval.
* **Mixed queue and interruption** (§§6–9, 15–18, 25). Overlap independent work in isolated resources. Keep a code consumer waiting for actual merge, even after manual handover. Break a worker, interrupt supervision, restore a missing prerequisite and check automatic progress without loss of valid work. An explicit stop must survive unattended recovery. With explicit automatic authority verify the actual merge, tracker effects and cleanup from outside the Factory.

Observe external requests, files, process activity, remote refs and tracker calls before test teardown. Keep real-agent intelligence, provider authentication and production deployment outside these runs.

## Running the journeys

Run `npm run verify:journeys` in this checkout on Linux or macOS with Node 22, Git, tar and repository history through #298 and #299 for the runtime transfer cases. To use the [local historical pins](engineering-replay.md#running-verification), set `FACTORY_REPLAY_PINS` outside CI. For a single workload use `node --test --test-name-pattern="mixed change" scripts/lifecycle-journeys.test.mjs`. The broad test glob includes the planning checks. The longer delivery journeys are explicit via `verify:journeys` or `node --test --test-name-pattern="review repair" scripts/replay/delivery.mjs`. The ordinary `npm run verify:replay` still runs the mixed engineering workload through ship readiness. A failed delivery assertion fails the journey command.

The three planning runs stop at the initial authorization boundary. They use one CSS sample, a price comparison with a lookup timeout, and a mixed plan containing all twelve samples. Each fixture starts with an empty authority log. External inputs include inert text, draft tasks, relay probes, two planning answers and simulated owner responses. The host supplies the draft and routes the challenge. This does not establish autonomous requirements understanding or independent reasoning.

The current checks exercise repository risk declarations, linked workspace preparation, real planning route probes, mandatory challenge verification, plan edits and evidence tampering, Engine preflight, worker brief generation and denial of unauthorized execution. Invalid cases include a missing security section, an unassigned acceptance criterion and a circular API dependency. The tests check the original checkout, command and worker traces, tracker calls and remote refs before teardown.

### Unverified handoff

The [host procedure](../skills/ship-ticket/SKILL.md#plan) depends on native plan approval. Neither a reply in a transcript nor a ticket release grants initial execution authority. The [START validator](../skills/ship-ticket/scripts/brief.mjs) reads an existing record. The [Engine](../skills/ship-ticket/scripts/run-engine.mjs) requires that record. The [Supervisor](../skills/ship-ticket/scripts/supervisor.mjs) can release or revoke a separately gated ticket only after plan authorization.

The simulation generates absent, negative, revision and affirmative replies. It can test whether proposed changes invalidate prior debate and whether a ticket release can bypass missing approval. It cannot send a native plan decision to a supported noninteractive consumer in this baseline. No test writes START in this path. A green result establishes only the checks above. **The complete requirements-to-delivery journey remains blocked here.** This is an observation about the available host interface. It does not prescribe a new approval mechanism.

## Separate post-approval checkpoints

The [delivery cases](../scripts/replay/delivery.mjs) start from a matching disposable plan, initial authority and linked worktree. Only the initial conditions come from the fixture. The Factory checks the wave, initializes and pins its runtime and owns every operation after that boundary. No positive case establishes how an owner response becomes authorization. No journey asks the real owner for a decision.

The same historical CSS change runs with different external inputs. Workers copy inert files. The reviewer reads candidate bytes and returns controlled responses. Local command processes stand in for scanners. Git pushes use a bare file remote. The GitHub fixture reports CI and simulates a merge with a real two-parent commit only for the matching head. Tracker acknowledgements stay local.

| Journey and BRD | External condition | Required observable result |
| --- | --- | --- |
| Manual §§9.10, 15.7–8, 16.3, 16.6 | Eligible route after outage, green checks, later owner merge | One reviewed PR, unchanged base before handover, local checkout and branch removed by Factory, premature closure refused, no duplicate merge |
| Automatic §§15–16 | Explicit automatic scope, green checks and no deployment | One matching remote merge, tracker closed once against merged tip, safe cleanup. Reopening publication after merge fails the case |
| Failed proof §§11–12, 17 | Worker returns the HTML artifact in place of CSS | Native test fails, corrective worker restores CSS, fresh proof before review, only corrected bytes pushed |
| Review repair §§11–12 | Project checks only nonempty output. Reviewer detects the wrong digest and demands an unrelated payment change. The external adjudicator rejects that demand | Both claims reach adjudication. Repair receives the defect and its evidence without the new scope. Fresh proof and targeted confirmation cover the changed candidate |
| Interruption §§17–18, 23 | Kill the disposable supervisor after worker release on #298, then request an owner stop | Unattended recovery preserves the work. Active and stale transfers are refused. Stop survives a real runtime change until explicit resume. No repeat successful build |
| Failed correction §§17–18, 23 | On #299 withhold the replacement artifact from the corrective worker, then restore it after a stopped transfer | No early review or PR. The prior failure reaches the replacement worker, the original build is retained, and new proof precedes handover |

The historical runtime cases read committed skill archives into their own temporary roots. They never install anything. Test teardown removes remaining fixtures after observations. It gives no credit for Factory cleanup. Simulated responses cannot prove real judgment, instruction effectiveness, authentication, real tracker delivery or live deployment.
