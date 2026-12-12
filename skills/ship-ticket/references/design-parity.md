# Design parity — one complete comparison and one repair impact slice

Loaded during PROVE when `ui_required`. The reference pin happens earlier, in
[understand.md](understand.md).

**Rule IDs govern code. Parity does not map to a rule ID.** Its citation is the
pinned design decision plus any named human-approved deviation.

## Scope — owned screens only

Parity fires for the screens this ticket exists to build. It does not compare
every screen that merely consumes a shared component changed by the ticket.

A shared-component change creates one separate ticket whose owned-screen list is
the enumerated affected consumers. That ticket performs one complete comparison
over that list and cannot create another consumer sweep for the same component
change.

## What PROVE produces before REVIEW

Create `.specs/design-parity/<TICKET>.md` with:

- `design_ref`;
- each owned screen and its implementation path;
- its pinned reference path, or its approved unreferenced classification;
- accepted deviations already approved by a named human.

For a `ui` run, this exact artifact (this ticket's own path only) counts as inside the Design Contract at reassess, so it never raises `out-of-plan-path`, and `check-pr-scope.mjs` accepts it as a required artifact instead of material; any other path still follows the normal scope rules.

Formatters, generators and documentation updates finish in PROVE. The primary
reviewer's comparison result is appended to the plan's execution block with the
candidate ID and artifact digest; do not rewrite the evidence artifact to insert
a verdict.

Use stable component, selector, token, state and translation-key anchors. A line
number is only a locator bound to the reviewed candidate. Persist lists and
derive counts.

## Unreferenced screens

An unreferenced screen receives:

```text
outcome: NOT_APPLICABLE
reason_code: NO_SCREEN_REFERENCE
approved_by
approval_date
reference_search
design_system_sources
```

It remains bound by the pinned design system, tokens, shared components and
conventions. If literal parity is required, use `WAIT_FOR_USER` before implementation and obtain
a committed reference.

## Primary review — the sole complete comparison

The independent primary reviewer or full-stack frontend review partition receives
the pinned reference, implementation,
acceptance criteria and comparison depth, with no BUILD conclusions.

For each reference-backed owned screen, compare the complete implementation
against `design_ref` at all three layers:

- **Structure — node by node:** sections, composition, empty/loading/error states
  and components.
- **Style — class and declaration:** layout, spacing, tokens, colour, typography
  and shadow.
- **Behaviour + i18n:** interactions, state and every locale and text direction
  the project ships. Omit only dimensions the project genuinely does not ship.

Run this complete comparison once, over the initial reviewed candidate.

**Use the repository's parity harness first where it compares against the pin.**
Run its render, snapshot, DOM or component comparisons across the owned screens,
required states, shipped locales and directions it covers, bind the output to
the candidate ID, and hand those mechanical differences to the primary reviewer.
On a bilingual RTL project this is the difference between reading every node twice
by hand and reading only what a harness cannot see.

**A harness substitutes for a dimension only if it demonstrably compares the
reviewed candidate against the pinned `design_ref` for that dimension, state and
locale.** This is the whole test, and most harnesses fail it: a snapshot suite
compares the implementation to *its own committed snapshot*, which moves when the
implementation moves. Such a suite proves the screen did not change unintentionally
— it says nothing about whether the screen matches the design, and accepting it as
parity evidence would let design drift through unseen while the run reported the
dimension covered.

So, per dimension: **compared against the pin** → the model does not repeat it;
**anything else** → supplementary evidence only, and the independent node and
declaration read still runs. Record which dimensions the harness actually covered.

Whatever the harness covered, the model's own read always keeps visual hierarchy,
interaction feel, and rendering defects outside the harness's demonstrated scope.

If no suitable harness exists, declare `PARITY | MANUAL — no repository harness`.
The complete manual comparison still runs. During UNDERSTAND, set and record a
realistic primary-review duration estimate from the number of owned screens,
states, locales and directions (telemetry only: it never stops the review).

The primary reviewer returns, per screen:

```text
screen
candidate_id
reviewer_identity
grade
divergences[]: id · layer · severity · stable reference anchor · stable implementation anchor
```

Grades are **Faithful**, **Minor**, **Major** or **Not-built**. Faithful and Minor
may pass. Every residual Major or Not-built result requires a human-approved
deviation already present before the reviewed candidate was captured.

## Review repair — derive the impact slice

Never repeat the complete screen comparison after the initial review. For each UI
repair, the execution event records the narrowest dependency-closed slice that
may have moved:

- template or DOM change — the changed subtree and its direct composition/layout
  contracts;
- selector, declaration or token change — the changed properties and every
  owned-screen node consuming them;
- behaviour, state or translation change — the changed state/key and every
  rendered occurrence in each shipped locale and direction;
- shared component change — every occurrence of that component inside the owned
  screens of this ticket.

This slice replaces a later complete comparison. If its boundary cannot be
proved, confirmation parity is FAIL.

## Deterministic parity probe

Before the primary review, the evidence worker measures the reference-critical
values in the browser with `getComputedStyle` and `getBoundingClientRect`: the
gaps between named sections and the font sizes of named text for every project,
plus the RTL anchoring side only when the project ships an RTL locale. It
compares each to the value the reference's tokens imply. A mismatch that matches
an accepted deviation recorded in the ticket's design-parity artifact is treated
as accepted and is not routed back. Every other mismatch goes back to the builder
before independent review; the reviewer is not the first to find a measurable
difference.

## Targeted confirmation

The primary review result directly covers the final candidate when REVIEW makes
no UI repair.

When parity inputs changed, the same independent primary workflow compares only
the recorded impact slice against the pinned reference, at the affected layers
and in every applicable locale and direction. Resolve each initial divergence
touched by the repair and report any regression inside the slice.

The final per-screen grade is derived from the initial result plus those targeted
resolutions. The reviewer returns `parity_outcome: PASS | FAIL | NOT_TRIGGERED`
inside its confirmation. There is no later parity dispatch. Confirmation receives
only the captures of screens the repair changed, not the full set.

## CI

The parity check has two phases, never mixed.

**Pre-review (PROVE).** The repository's parity guard in its pre-review mode checks
only artifact facts: `design_ref` pinned and resolvable, a real `Builder:` line, the
artifact present and in the diff. It never asks for a review result, because none
exists yet. Run it as a `config.testCommands`-style underlying command in PROVE.

**Sign-off (SHIP).** The full local CI on the committed head and the merge-blocking
check are the only checks that need the review result. They read it from the plan's
execution block, never from the artifact (the artifact is frozen before REVIEW). For a
`ui` run the `REVIEW` event, and after a repair the `CONFIRM` event, carries these
machine fields:

- `event`: `REVIEW` or `CONFIRM`;
- `run_id`: the run the event belongs to (the check ignores everything before the plan's latest
  `START` event and requires the review and the `SHIP_READY` event to carry that run's `run_id`);
- `candidate_id`: the candidate the result was graded on;
- the independent reviewer identity string (for example `claude:opus-5-5`), in `primary`
  on a `REVIEW` event and in `reviewer` on a `CONFIRM` event; it must differ from the
  artifact's `Builder:` line;
- `parity_outcome`: `PASS`, `FAIL` or `NOT_TRIGGERED`;
- `graded_artifacts.parity`: `sha256:<64 hex>`, the sha256 of the parity artifact bytes the
  reviewer graded. This is the engine's existing review-input field; the Orchestrator copies
  the object `"graded_artifacts":{"parity":"sha256:..."}` into the event (a `CONFIRM` event
  restates it, and carries the FINAL `parity_outcome`: `PASS` or `FAIL`, never the confirmation's own
  `NOT_TRIGGERED`);
- `at`.

The check passes only when, in the committed plan, the latest such event wins (a later
FAIL overrides an earlier PASS; stale or conflicting results are never accepted); its
`parity_outcome` is `PASS`; its `graded_artifacts.parity` equals the sha256 of the
committed artifact; the reviewer identity differs from the artifact's `Builder`; and its
`candidate_id` equals the `candidate_id` of the latest `SHIP_READY` event of the same
plan. It also validates `persisted ui_required OR the repository's view-layer detector`
and, when UI changed, the recorded confirmation impact slice.

Missing or unparseable metadata fails closed. If the check is absent, declare that once
and do not wait for it. A ticket executed outside the Factory has no execution block and
keeps the repository's in-artifact reviewer and gate lines (the unchanged legacy path).
