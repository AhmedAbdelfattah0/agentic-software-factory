// ASTF-192: the ONE environment of every git child the Factory's scripts spawn outside the hermetic runner (git-exec.mjs),
// and of the `gh` children that find their repository through git. git-env.test.mjs's source scan requires every non-test
// git spawn under scripts/ to take its `env` from here, so an ambient variable can never point a read or a write at another
// repository than the one the caller named.
import { devNull } from 'node:os';
import { scrubAmbient } from './git-exec.mjs';

/**
 * The ambient values that survive. None selects a repository, an object store, an index or a work tree (every one of
 * those, `git rev-parse --local-env-vars` included, is dropped with the rest of GIT_*):
 *  - fetch and push transport and authentication: GIT_SSH, GIT_SSH_COMMAND, GIT_SSH_VARIANT, GIT_ASKPASS, SSH_ASKPASS,
 *    GIT_PROXY_COMMAND, GIT_ALLOW_PROTOCOL, GIT_PROTOCOL_FROM_USER, and every GIT_SSL_*, GIT_HTTP_*, GIT_CURL_* and
 *    GIT_TRACE_CURL* variable;
 *  - commit identity: GIT_AUTHOR_* and GIT_COMMITTER_* (name, email, date);
 *  - config: GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM (where the user's own and the system config live,
 *    as ~/.gitconfig, which HOME already selects) and GIT_CONFIG_COUNT with its GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n (how
 *    CI hands git a credential, http.extraHeader). Neither can re-point the repository: git reads core.worktree and
 *    core.bare from the repository's own config only (checked on git 2.50: an env-supplied core.worktree leaves
 *    --show-toplevel unchanged). They can route a remote (url.insteadOf), so the hardened base reads use strictGitEnv;
 *  - switches that only turn a git feature off: GIT_TERMINAL_PROMPT, GIT_NO_REPLACE_OBJECTS, and GIT_GRAFT_FILE when it is the
 *    null device (underHardenedGit in engine-base-read.mjs passes those two to every nested child through process.env).
 * GIT_CONFIG_PARAMETERS is dropped: git exports it to the children of an enclosing `git -c ...`, enclosing-command state
 * like GIT_DIR.
 */
const KEPT = new Set(['GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_ASKPASS', 'SSH_ASKPASS',
  'GIT_PROXY_COMMAND', 'GIT_ALLOW_PROTOCOL', 'GIT_PROTOCOL_FROM_USER',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT', 'GIT_TERMINAL_PROMPT', 'GIT_NO_REPLACE_OBJECTS']);
const KEPT_PREFIX = /^(GIT_SSL_|GIT_HTTP_|GIT_CURL_|GIT_TRACE_CURL|GIT_CONFIG_KEY_\d+$|GIT_CONFIG_VALUE_\d+$)/;
const kept = (k, v) => { const K = k.toUpperCase(); return KEPT.has(K) || KEPT_PREFIX.test(K) || (K === 'GIT_GRAFT_FILE' && v === devNull); };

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

/**
 * The hardened reads (a pinned base, test-kind and risk-floor evidence, base recovery): `from` without ANY GIT_* variable
 * (case-insensitively; transport and config included, so no ambient url.insteadOf or mirror can route them), then `extra`.
 * Exactly the filter these paths used before ASTF-192; every other non-GIT_* variable (SSH_ASKPASS included) is kept.
 */
export function strictGitEnv(extra = {}, { from = process.env } = {}) {
  return { ...Object.fromEntries(Object.entries(from).filter(([k]) => !/^GIT_/i.test(k))), ...extra };
}
