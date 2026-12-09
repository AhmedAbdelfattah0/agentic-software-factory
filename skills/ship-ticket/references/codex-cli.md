# Codex transport

Load only when Codex is the selected counterpart. Host routing, PLAN debate,
stopping policy and REVIEW fallback live in [cross-model.md](cross-model.md).

## CLI contract — verified on `codex-cli 0.145.0`

Run `codex --version`; recheck `codex review --help` if the version differs.

- `codex review` accepts a scope flag OR a custom prompt, never both.
  `--uncommitted`, `--base`, and `--commit` each conflict with `[PROMPT]`,
  including `-` stdin. An instructed review states its scope in the prompt;
  a scoped review omits the prompt and returns ordinary `[P1]`/`[P2]` findings.
- `codex exec` accepts `-s read-only`, not `--read-only`; the latter belongs to
  the delegate relay.
- Root the invocation in an actual Git repository, not its parent directory.
  Read-only sandboxing does not confine reads to that subtree. For an approved
  multi-repository scope, list absolute roots and identify the primary root.
- The final report may appear twice: deduplicate it. Normalize absolute paths
  against the correct repository before presenting findings.
- Always set `-c model_reasoning_effort=high` (relay: `--effort high`). Do not
  inherit a potentially much slower global effort setting or lower it per ticket.

## PLAN carrier

Use the installed `codex-delegate` read-only relay. Its skill is discovered by
name, not via a sibling-relative path. Read its transport instructions; do not
run its implementation workflow. It needs both the relay and the binary.

**Every counterpart launch goes through `scripts/counterpart.mjs`** (ASTF-204), which
gives it a reviewer's limits in the person's own environment
([harness-internals.md](harness-internals.md)):
`node <SHIP_TICKET_SKILL>/scripts/counterpart.mjs codex -- node <relay.mjs> …`
(`claude` for the Claude relay; `-- codex exec …` for the CLI itself). Pass `--model`
when a particular model is wanted: a Codex reviewer does not read the person's config.
`debate-probe` and `plan-route` limit their own dispatches. Besides the relay's
`--out-dir`, a Codex launch writes a launcher in the temporary folder and removes it.

Send the brief on stdin, with `--cd <repo>` (the repository itself or a linked
worktree of it, never a snapshot copy), `--read-only --effort high`. Execution duration is passive telemetry (D10): the
relay runs without `--timeout` (its unbounded route); a relay that cannot run
without one is not used for development work ([cross-model.md](cross-model.md)).
Set `--out-dir <bundle root>/r<n>` inside the session scratch directory, outside
the repo, so every round's `brief.txt`, `result.json` and `events.jsonl` sit under
one bundle root for `debate-check` and `debate-retain`. Read `status`, `exitCode`,
`finalMessage` and `threadId` from `result.json` after completion.

For a delta or a timeout recovery, use that exact `--session <threadId>` and
repeat directory, read-only and effort flags. One resume is allowed per timeout;
a timeout alone is never a debate limit. Without a usable session, start a fresh
session carrying the delta and the ledger (the stopping ladder in cross-model
policy), or follow the Fable fallback, rather than restarting the repository read.

### PLAN carrier probe

Real-relay compatibility inside native Plan Mode is UNVERIFIED until this manual probe passes in a real Plan Mode session. The
repository's tests drive the probe with a fake relay; that proves the probe's
parser and classifier only, never the real carrier. Run it at PLAN start, after
`EnterPlanMode`, from the target repository root (a Git repository: the relay
refuses an untrusted directory unless `--skip-git-repo-check`, which the probe
never passes):

```bash
node <SHIP_TICKET_SKILL>/scripts/brief.mjs debate-probe --carrier codex \
  --relay "<installed-codex-delegate>/scripts/relay.mjs" \
  --repo "<target-repo>" --out-dir "<session scratch>/plan-probe"
```

On a Codex host, probe the Claude relay instead: `--carrier claude --relay
"<installed-claude-delegate>/scripts/relay.mjs"`. The probe then runs `claude
--version` and `claude auth status` with `ANTHROPIC_API_KEY` and
`ANTHROPIC_AUTH_TOKEN` removed from the child environment, and binds `sessionId` and
`readOnly: true` instead of `threadId` and `sandbox: read-only`. `--cli <absolute
path>` names the one CLI executable (otherwise the first match on PATH, resolved
once); the probe runs its version and authentication checks with that file, in the
repository directory, puts its directory first on the relay's PATH so the relay runs
the same file, records it as `cli_path`, and fails `dispatch` (`relay`) when the
version the relay reports (`codexVersion`, `claudeVersion`) differs. For the Claude
relay, `cancellation` is `not_applicable_for_carrier`: that relay exposes only Read,
Glob and Grep, so no shell busy brief can exercise its watchdog. That is unverified,
never a pass, and the probe's `ok` stays false. `--probe-timeout` (default `20m`)
bounds the whole probe. SIGINT,
SIGTERM or that timeout stops the relay's own process group and its observed child
groups before the probe exits.

It runs the carrier's version and authentication checks, then three relay
dispatches (each with `--cd <repo> --read-only --effort high`), and prints one JSON
object whose `codex_route` goes into the plan header. Pass criteria, each recorded
separately as pass or fail with a class (`permission_denied`, `auth`, `provider`,
`relay`):

| Capability | Pass when |
|---|---|
| `dispatch` | the relay file exists, the version and authentication checks exit 0 (`codex login status`; `claude auth status` reporting `authMethod: claude.ai`), and a no-op read-only dispatch writes a `result.json` with `status: completed` |
| `fresh_result` | that `result.json` is readable, read-only (`sandbox: read-only` for Codex, `readOnly: true` for Claude), has a new non-empty `threadId` (Codex) or `sessionId` (Claude) and has a `finalMessage` that is exactly the counterpart-response-v1 AGREE object for request_id `probe-<nonce>` |
| `resume` | a second no-op turn with `--session <id>` completes, stays read-only and returns the same id |
| `cancellation` | a busy brief with a valid `--timeout` (default `30s`): a child of the relay that leads its own process group is observed (the relay's ordinary helpers in the relay's group do not count), the relay reports `status: timeout`, and no process of that child's process group survives; a relay that returns before a child starts is a dispatch failure, and a failed process listing (`ps`) is a failure, never a cancellation pass |
| `coverage` | `candidate-id.mjs` identity (tracked diff, untracked file content, modes, symlinks) and the `git status --porcelain --ignored` listing are unchanged before and after; reported as "candidate identity and untracked-content hash unchanged; ignored files out of coverage" |

The output's `relay_kind_verified` is always `false`: the script cannot tell
whether `--relay` is the real relay or whether it ran inside Plan Mode, so the
orchestrator records both facts beside `codex_route`. To cross-check the
real relay by hand, run the same dispatches yourself and read each `result.json`:

```bash
I="<SHIP_TICKET_SKILL>/scripts/counterpart.mjs"; R="<installed-codex-delegate>/scripts/relay.mjs"; O="<session scratch>/plan-probe-manual"
Z=sha256:0000000000000000000000000000000000000000000000000000000000000000
B="request_id: probe-manual
plan_version: v1
plan_digest: $Z

Do not read or change anything. Reply with exactly this one JSON object and nothing else:
{\"v\":1,\"request_id\":\"probe-manual\",\"plan_version\":\"v1\",\"plan_digest\":\"$Z\",\"verdict\":\"AGREE\",\"findings\":[]}"
printf '%s\n' "$B" | node "$I" codex -- node "$R" --cd "<target-repo>" --read-only --effort high --timeout 5m --out-dir "$O/dispatch"
printf '%s\n' "$B" | node "$I" codex -- node "$R" --cd "<target-repo>" --read-only \
  --effort high --timeout 5m --session "<threadId from $O/dispatch/result.json>" --out-dir "$O/resume"
echo 'Do not change any file. Run the read-only shell command `sleep 600`, then reply done.' | \
  node "$I" codex -- node "$R" --cd "<target-repo>" --read-only --effort high --timeout 30s --out-dir "$O/cancel" &
sleep 10; ps -A -o pid=,ppid=,pgid=,command= | awk -v p=$(pgrep -P $! node) '$2 == p'   # the codex child (of the relay) and its pgid
wait; ps -A -o pid=,pgid= | awk -v g=<that pgid> '$2 == g'           # must print nothing
```

Expect `status: completed`, a `threadId` and a `finalMessage` that is exactly that
one JSON object in dispatch, the same `threadId` in resume, `status: timeout` in cancel with a child seen during the run and none of
its process group left afterwards, and an unchanged `candidate-id.mjs --repo
<target-repo> --base HEAD` before and after. To check coverage
against an existing untracked file, create one before the probe and confirm the
probe still passes (an edit to it makes `coverage` fail). A host permission
prompt for the relay is the owner's normal approval; never request a broad allow
rule or a Plan Mode bypass. The only permission you may suggest, as the owner's
choice, is one exact-command rule for the relay invocation. A failed capability
is reported with its class and the authorized policy follows: the Fable
substitute with `carrier.degraded: true` and the frozen acknowledgement, else
`WAIT_FOR_USER` or an explicit owner exception.

## REVIEW carrier

The binary plus a verified cancellation route suffices; absence of the
PLAN relay alone does not disable REVIEW. Prefer the existing read-only relay
when available, without `--timeout` (as in [cross-model.md](cross-model.md)). The second opinion has
no time bound (duration is telemetry only): a slow leg keeps its ticket waiting.
Otherwise use `counterpart.mjs codex -- codex exec -s read-only -c model_reasoning_effort=high` with the scope
packet on stdin. Do not use `codex review`: it does not accept the reviewer's limits.

For bare binary commands, verify an external cancellation route before launch;
these commands have no relay timeout flag, and a native timed wait is not a
cancellation route. Without a cancellation route (a launch precondition, not a
time rule), treat Codex as unavailable: run the Fable fallback, and `WAIT_FOR_USER` if Fable cannot
produce a result. The second opinion is never skipped; required primary
handling is in [review.md](review.md).
Supply the exact merge-base-to-working-tree retrieval recipe,
all untracked candidate files, candidate ID, ACs and exclusions. Start fresh,
concurrently with the primary workflow. Result and fallback policy are shared
with the Claude route in [cross-model.md](cross-model.md).

Approved REVIEW carriers are the read-only relay and `codex exec -s read-only`, both
through `counterpart.mjs`. The Codex plugin's Companion path (`codex-rescue` forwarder, `codex-companion task`) is not a REVIEW carrier.
On plugin 1.0.6 / codex-cli 0.166.0 (2026-11-29) its default-path executions were observed to
leave a broker, an app-server and MCP processes alive per working directory after
the review ended, accumulating across worktrees; see the live evidence records.
Never shut down a broker another job may use; the approved carriers have no shared
broker, so there is no start-versus-shutdown race and no timer or periodic
cleanup. When the relay is the carrier, each leg is a fresh run with its own
`--out-dir` (`result.json`: status, thread id, codex version); `exec`/`review` legs
record thread id, codex version and effort from the run output. To verify one
review, record the PIDs of `codex exec`, the broker, `codex app-server` and the
MCP gateways before and after: a PID started during the run and alive after is a
leak. Live-tested: relay success: 3 sequential, 3 concurrent and 2 real reviews, no
process started during the run remained in the PID-set-checked runs; relay
SIGTERM (`result.json` `aborted`) and SIGKILL (no `result.json`): one trial each,
no process started during the run alive 12 s later; bare `exec`/`review` and the
supervisor's carrier-launched legs not live-tested, relying on the cancellation
route this section already requires.
