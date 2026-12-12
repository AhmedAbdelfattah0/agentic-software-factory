# Model routing and reviews

The Model Router selects eligible routes using role, required capabilities, complexity,
severity, availability, prior failures and independence. The host does not determine
which model plans, builds or reviews. Claude and Codex have native integrations.
A new host still needs compatible tooling, and a new execution provider needs a
verified carrier before it can dispatch work.

## Tiers and recovery

The [execution harness](../skills/ship-ticket/references/execution-harness.md) maps
`economy`, `balanced`, `strong` and `inherit` through the run configuration. REVIEW,
high-risk nodes and high-complexity work require `strong`. A stalled node, an RCA
remedy and a second PROVE batch try strong routes first. An unavailable route
can fall back to another eligible model without treating an outage as a failed
implementation. Elapsed time alone never escalates a model.

## Planning debate

Use the [configured planning routes](../skills/ship-ticket/references/cross-model.md).
The challenger must differ from the host model. If the preferred route is unavailable,
the router tries the next eligible model automatically. A verified read-only relay
can carry a different model from the same provider without owner acknowledgement.
The attestation records provider diversity. Historical acknowledgements remain
bound to their original plans. Convergence requires agreement on the exact
final plan digest. A failed dispatch cannot establish agreement.

## Independent review

1. Reserve an independent primary from the strong and approved primary routes.
   Only an explicitly low-complexity STANDARD task with no sensitivity trigger
   qualifies for one review.
2. When two are required, select a distinct model from the ordered `second_opinion`
   routes. Exclude builders and keep the reviews blind until both are complete.
   Record actual provider diversity. Risky unit reviews require different providers.
3. Resolve disputed findings against the approved objective, requirements and
   technical evidence through the [review procedure](../skills/ship-ticket/references/review.md).
   Keep suggestions separate from defects. Confirm repairs on the affected surface.
4. A third occurrence of the same finding under the same repair approach requires
   root cause analysis and a changed approach. An unavailable required reviewer
   leaves the review pending.

CodeRabbit is optional extra coverage.
