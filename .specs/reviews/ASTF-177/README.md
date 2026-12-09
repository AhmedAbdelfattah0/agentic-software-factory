# ASTF-177 known-answer review run (2026-12-09)

Verification of semantic outcomes and context efficiency (BRD 5.1, 5.4, 5.9, 10.3, 12.3, 12.4, 13.4, 13.5, 14.5, 20.1, INV-7).

Method: `node build-fixture.mjs <dir>` builds a two-commit repository whose candidate carries four seeded problems (`expected.json`)
and one control file. Two independent real reviewers got `review-brief.md` (the objective plus the engine's own scope text,
`SCOPE_BRIEF` of `supervisor.mjs`), read-only, through the existing delegate relays, with no hint of the seeds. One real
reconciliation (`reconcile-brief.md`) decided the points on which they differed. This is a reasoning-quality check: the engine's
gate schema, parity and security rows were not used, and nothing here is a cost or readiness score.

Results are in `results.md`. Outcomes that the evidence cannot settle are recorded as NOT VERIFIED, never as a pass.
