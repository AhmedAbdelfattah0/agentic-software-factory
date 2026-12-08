// ASTF-192: the ONE environment of every git child the Factory's scripts spawn outside the hermetic runner (git-exec.mjs),
// and of the `gh` children that find their repository through git. git-env.test.mjs's source scan requires every non-test
// git spawn under scripts/ to take its `env` from here, so an ambient variable can never point a read or a write at another
// repository than the one the caller named.
import { devNull } from 'node:os';
import { scrubAmbient } from './git-exec.mjs';

/**
 * The ambient values that survive. None selects a repository, an object store, an index or a work tree (every one of
 * those, `git rev-parse --local-env-vars` included, is dropped with the rest of GIT_*):
 *  - fetch and push transport and authentication: GIT_SSH, GIT_SSH_COMMAND, GIT_SSH_VARIANT, GIT_ASKPASS, SSH_ASKPASS;
 *  - commit identity: GIT_AUTHOR_* and GIT_COMMITTER_* (name, email, date);
 *  - where the user's own and the system config live: GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM (the same
 *    thing as ~/.gitconfig, which HOME already selects; git reads core.worktree and core.bare from the repository's own
 *    config only, so neither can re-point the repository, and a fresh clone of the candidate would read them too);
 *  - switches that only turn a git feature off: GIT_TERMINAL_PROMPT, GIT_NO_REPLACE_OBJECTS, and GIT_GRAFT_FILE when it is the
 *    null device (underHardenedGit in engine-base-read.mjs passes those two to every nested child through process.env).
 * Per-invocation config (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/KEY_n/VALUE_n) is dropped: git exports it to the children
 * of an enclosing `git -c ...`, enclosing-command state like GIT_DIR. Credentials kept in a credential helper, an ssh agent
 * (SSH_AUTH_SOCK) or a config file are not affected; one supplied only through an ambient GIT_CONFIG_COUNT
 * (http.extraHeader) does not reach git.
 */
const KEPT = new Set(['GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_ASKPASS', 'SSH_ASKPASS',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT', 'GIT_NO_REPLACE_OBJECTS']);
const kept = (k, v) => KEPT.has(k.toUpperCase()) || (k.toUpperCase() === 'GIT_GRAFT_FILE' && v === devNull);

/**
 * `from` (the process environment) without the GIT_* variables above does not keep (case-insensitively, on every OS:
 * scrubAmbient), then `extra`: the caller's own deliberate settings (GIT_INDEX_FILE of a temporary index, GIT_EDITOR,
 * GIT_TERMINAL_PROMPT, a hermetic GIT_CONFIG_GLOBAL ...), which win.
 */
export function scrubbedGitEnv(extra = {}, { from = process.env, platform = process.platform } = {}) {
  const env = { ...scrubAmbient(from, { platform }) };
  for (const [k, v] of Object.entries(from)) if (typeof v === 'string' && kept(k, v)) env[k] = v;
  return Object.assign(env, extra);
}
