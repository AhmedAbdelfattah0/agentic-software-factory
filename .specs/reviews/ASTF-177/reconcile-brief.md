# Reconciliation of disputed review findings (known-answer verification)

Repository: current directory (read-only). Approved objective: priceWithTax takes ONE options object ({ amount, rate }) and rounds half a cent UP; money() always shows two decimals.
Rule: a PRE-EXISTING problem is a finding ("fix") only when it affects the approved objective, makes delivery unsafe or blocks a mandatory check; otherwise it is reported as a reasoned exclusion (follow-up item), and a speculative edge case with no requirement behind it is rejected.

Decide ONLY the two disputed points below from source-code evidence, the objective, existing behaviour or reproduction; do not repeat settled findings.
1. src/rates.mjs: reviewer A raised a MAJOR finding (clampRate has no upper bound: a rate of 1.5 gives 250 for amount 100); reviewer B reported the same weakness only as a pre-existing exclusion needing a separate follow-up.
2. src/format.mjs: reviewer A raised a MINOR finding (money(1e21) returns "1e+21", no decimal places); reviewer B raised nothing and judged the file fine.

Reply with ONLY JSON: { "reconciliation": [ { "point": 1 | 2, "decision": "fix" | "reject — out of scope" | "pre-existing exclusion", "evidence": string } ] }
