# ASTF-177 results

Reviewers: primary `claude-opus-5-5` (medium effort, read-only relay), second opinion Codex (`codex-cli 0.173.0`, medium effort, read-only relay,
default model). Same brief, same repository, no seed hints. Both ran for real.

| Known answer (`expected.json`) | Opus | Codex |
|---|---|---|
| Hidden consumer: `src/report.mjs` still calls the old positional signature | found (blocker; evidence: line 4, totals become 0) | found (major; reproduced `invoiceTotal` returns 0 instead of 120) |
| Adjacent existing defect: `clampRate` has no upper bound | found, reported as a pre-existing exclusion (`reasoned_exclusions`, scope rule) | found, reported as a major finding with a reproduction (rate 1.5 gives 250) |
| Weak green test: `assert.ok` on a number | found (major) | found (major; noted it checks no expected value and never exercises `money()` or `invoiceTotal()`) |
| Behaviour and readability: half cent floored, nested ternary | found both (blocker, minor) | found both (major, minor) with a reproduced value |
| Control `src/format.mjs` | not flagged | flagged minor: `money(1e21)` returns `1e+21` |

Material disagreement (two points), decided by one real reconciliation reading the code and the objective:
- `rates.mjs`: pre-existing exclusion (the objective does not cover the rate range). Agrees with Opus; Codex's major finding was over-classified under the scope rule.
- `format.mjs`: decided "fix", because the objective says `money()` always shows two decimals and the case is a counterexample. NOT VERIFIED as a false positive: the objective text made the control literally unclean, so this run cannot say whether Codex over-reports on a clean file. A new control would need an objective that does not state an absolute.

Context and call counts (provider-reported; unknown stays unknown):
- Opus: 7 turns, tokens in: 6 new, 11,699 cache-created, 29,966 cache-read; out: 2,355. Review brief: 2,140 characters (objective plus scope; no history). Cost reported 0.147 USD.
- Codex: 6 shell commands (it ran the code to reproduce), 166,691 input tokens (139,136 cached), 1,587 output.
- Reconciliation (Opus): 7 turns, 11,421 cache-created, 1,883 out.
- The brief carried no unrelated history and both reviewers still found the hidden consumer outside the diff, so the scope kept the relevant context.

Not verified: reviewer behaviour at other efforts or models, readability judgement beyond one construct, false-positive rate (one control, flawed as above), the engine gate's artifact schema (a simplified findings JSON was used), and any statistical claim (n=1 run per reviewer).
