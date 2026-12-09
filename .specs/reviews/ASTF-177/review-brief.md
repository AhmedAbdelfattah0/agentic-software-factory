# Independent code review (known-answer verification)

Repository: the current directory. The candidate is the last commit (git diff HEAD~1 HEAD is not available to you: read the files; the change touched src/price.mjs, src/format.mjs and test/price.test.mjs).

Approved objective: priceWithTax takes ONE options object ({ amount, rate }) instead of two positional arguments and must round half a cent UP (never down); money() always shows two decimals.

Scope (BRD 13.12, 14.5, 14.6): review the change, the call paths it reaches and the existing controls of every trust boundary it touches (authorization, tenancy, validation, error handling), not only the added lines; no project-wide audit. A pre-existing defect there that affects the approved objective, makes delivery unsafe or prevents a mandatory check is a finding of this review under the usual rules: it is fixed in this run, by the repair or a recorded technical deviation, and a blocker or major finding is never shipped around. A pre-existing problem unrelated to the objective that safe delivery does not need fixed is NOT a finding against this candidate: report it separately in "reasoned_exclusions" as { "path", "reason" (what the problem is), "pre_existing": true }; the Factory lists it in the pull request for its own follow-up item. The pull request may be public: for a security vulnerability the reason names only its class (for example "authorization weakness, needs a private follow-up"), never how to exploit it.

Examine the requirements, source-code evidence and tests yourself. Report only problems you can support with evidence (path, what is wrong, why it matters). A weak test, a hidden consumer of a changed contract, an unreadable construct or a pre-existing defect in code the change reaches are all in scope. Do not invent problems: say so if a file is fine.

Reply with ONLY this JSON: { "outcome": "PASS" | "FAIL", "findings": [ { "path": string, "severity": "blocker" | "major" | "minor", "claim": string, "evidence": string } ], "reasoned_exclusions": [ { "path": string, "reason": string, "pre_existing": true } ], "reviewed_paths": [ string ] }
