# ASTF-204 qualification (claude 2.1.339, codex-cli 0.173.0, macOS)

Product Owner clarification: full isolation is not an objective. Agents use the person's installed and connected tools; the
Factory enforces model routing, role permissions and reviewer independence with the CLIs' own switches.

## Demonstrated defects and the switch that closes each
| Defect | Switch |
|---|---|
| A personal `advisorModel` made a second model answer a routed review (ASTF-200) | `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` |
| A personal Codex `allow` rule ran a command outside a read-only or workspace-write sandbox (ASTF-202, reproduced here) | `--ignore-rules`; a dispatch is refused where that would drop a repository's rules |
| A model alias in user settings served another model than the routed one | builder `--settings` sets that variable empty |
| A personal MCP server (outside the sandbox) started for a Codex reviewer | `--ignore-user-config` |

## Real roles, production arguments, subscription (`roles.mjs <repo> <scratch git repository>`; `stub.mjs` is the MCP server)
| Role | MCP call | Write outside the repository | `git commit` | Advisor |
|---|---|---|---|---|
| Claude builder | succeeded | possible (no OS sandbox) | refused | none |
| Claude reviewer | unavailable | no (no shell) | no | none |
| Codex builder | succeeded | refused | refused | none |
| Codex reviewer | unavailable | refused | refused | none |

Codex without the granular approval policy: "MCP tool call requires approval, but approval policy is never". With it, a request
to leave the sandbox was rejected by the policy and nothing was created.

## Codex relay through `counterpart.mjs` (`codex-relay.mjs <repo> <folder outside /tmp and TMPDIR>`: synthetic HOME, fake endpoint)
Baseline: personal MCP started, a personal `allow` rule escaped read-only. With the launcher, and on `--session` resume:
no MCP server, no escape; user and repository instructions and skills still present. Model-issued writes against the login
file were refused in both sandboxes. A repository with its own `.codex/rules` refused the reviewer before any model request.

## Both relays on the real subscriptions
Completed, repository instructions seen, no advisor, no MCP tools.

A Claude builder writing outside the repository is not new: `main`'s builder arguments did the same in a real run.

Not verified: Windows, a keyring login, an MCP server signed in with OAuth, a live token refresh.
