#!/usr/bin/env bash
# Execute changed tests even if they have no counterpart in the fixed core.
# The replay directory already runs in full. Never invoke bare node --test.
set -eo pipefail
git diff --no-renames --diff-filter=AMT --name-only -z "${VERIFY_BASE:-origin/main}...HEAD" -- \
  'skills/**/*.test.mjs' ':(glob)scripts/*.test.mjs' ':!scripts/verification.test.mjs' |
  xargs -0 sh -c 'if [ "$#" -gt 0 ]; then node --test "$@"; fi' verify-changed
