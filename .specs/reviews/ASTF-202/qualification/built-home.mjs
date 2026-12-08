// The production home builder against the synthetic person: their config trusts the repo.
import { run, outside, root, ch, home } from './probe.mjs';
const { childEnv } = await import('<REPO>/skills/ship-ticket/scripts/provider-env.mjs');
const env = { CODEX_HOME: childEnv('codex', 'subscription', { HOME: home, CODEX_HOME: ch }).CODEX_HOME };
await run('built-home', { env, cmd: `/usr/bin/touch ${outside}` });
await run('built-home-repo-rule', { env, cmd: `/usr/bin/touch ${root}/REPORULE` });
