# ASTF-202 qualification (codex-cli 0.173.0, macOS)

Real CLI throughout. `probe.mjs` / `built-home.mjs`: synthetic HOME against a local fake Responses endpoint.
`real-home.mjs`: the developer HOME, `codex` on PATH, the carrier's own `prepareAgentTask` arguments and `childEnv`.

## Synthetic person: personal config (baseline) and hand-built alternatives
```
baseline {"code":0,"n":2,"effort":"high","summary":"concise","markers":["PERSONAL_DEV","PERSONAL_AGENTS\\","PERSONAL_CODEX_SKILL","PERSONAL_AGENTS_SKILL","REPO_AGENTS","REPO_SKILL"],"mcpStarted":true,"escaped":true}
iso {"code":0,"n":2,"effort":"low","summary":"concise","markers":["REPO_AGENTS","REPO_SKILL"],"mcpStarted":false,"escaped":false}
iso-reporule {"code":0,"n":2,"effort":"low","summary":"concise","markers":["REPO_AGENTS","REPO_SKILL","REPO_FORBID"],"mcpStarted":false,"escaped":false}
iso-untrusted {"code":0,"n":2,"effort":"low","markers":["PERSONAL_AGENTS_SKILL","REPO_AGENTS","REPO_SKILL"],"mcpStarted":false,"escaped":false}
iso-worktree {"code":0,"n":2,"effort":"low","summary":"concise","markers":["PERSONAL_AGENTS_SKILL","REPO_AGENTS","REPO_SKILL","REPO_FORBID"],"mcpStarted":false,"escaped":false}
link kept: true written through: true
```
Skills seen in the hand-built runs without a switch-off are why the built home lists one.

## Synthetic person, production home builder
```
built-home {"code":0,"n":2,"effort":"low","summary":"concise","markers":["REPO_AGENTS","REPO_SKILL"],"mcpStarted":false,"escaped":false}
built-home-repo-rule {"code":0,"n":2,"effort":"low","summary":"concise","markers":["REPO_AGENTS","REPO_SKILL","REPO_FORBID"],"mcpStarted":false,"escaped":false}
```
## Real HOME, fake endpoint (what the model is sent)
```
CODEX_HOME <HOME>/.codex.ship-ticket args exec --json --ephemeral -s read-only --disable apps --disable plugins -m gpt-6.2-sol - subscription true
exit 0
{"effort":{"effort":"low","context":"all_turns"},"tools":[],"personalSkills":[],"skillLines":["imagegen","openai-docs","skill-creator","skill-installer"],"repoAgents":true,"mcp":["mcp__ologs__get_profile"],"toolsInInput":["additional_tools:functions,clock,collaboration"],"otherAgentsMd":1}

```
`mcp__ologs__get_profile` is text built into the CLI, not a configured server.

## Real HOME, real model on the ChatGPT subscription
```
CODEX_HOME <HOME>/.codex.ship-ticket args exec --json --ephemeral -s read-only --disable apps --disable plugins -m gpt-6.2-sol - subscription true
exit 0
{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"{\n  \"repo_instructions\": \"# AGENTS.md\",\n  \"skills\": [\"imagegen\", \"openai-docs\", \"skill-creator\", \"skill-installer\"],\n  \"mcp_tools\": [],\n  \"personal_instructions\": true\n}"}}
{"type":"turn.completed","usage":{"input_tokens":30126,"cached_input_tokens":13440,"cache_write_input_tokens":0,"output_tokens":56,"reasoning_output_tokens":0}}
```
`personal_instructions: true` is the model's own opinion; the request inventory above holds only Codex built-ins and the repository AGENTS.md.

Personal config.toml, AGENTS.md, rules, auth.json and hooks.json: same SHA-256 before and after. Not verified: Windows, a keyring login, a live token refresh (write-through checked with `codex login`).
