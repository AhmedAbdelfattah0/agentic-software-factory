# ASTF-156 real-model qualification (2026-12-08), preserved for ASTF-200

Source: commit in source-sha.txt. Sanitized copy (paths, user, session ids); the source snapshot, temporary repositories and dry runs are omitted.

- attempt1: blocked, `second_opinion_provenance_mismatch` (the user's advisorModel added a second model).
- attempt2: user settings excluded by the shim; every second-opinion reply had prose before the JSON and was retried until the watchdog stopped the run.
- attempt3: ended shipped, but the second opinion was SCRIPTED (FAKE-scripted in calls.jsonl). It is not a qualification of the second reviewer.
- In every attempt GitHub is fake and the first (defective) candidate and its review are scripted fixture setup.
