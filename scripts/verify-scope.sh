#!/usr/bin/env bash
# Select existing npm commands with Git path filters. No previous run or cache is required.
set -e
base=${VERIFY_BASE:-origin/main}
all() {
  echo 'full=true'
  echo 'native=["host","recovery"]'
  exit 0
}
if [[ ${GITHUB_EVENT_NAME:-} == workflow_dispatch ]] || ! git merge-base "$base" HEAD >/dev/null 2>&1; then all; fi
# --no-renames includes both sides. Git errors fail the job.
range="$base...HEAD"
files=$(git diff --no-renames --name-only "$range")
env_change=$(git diff --name-only -G '"(engines|node|dependencies|devDependencies|verify:platform[^"]*)"|node-version:|uses: actions/(checkout|setup-node)|runs-on:|^ +os:' "$range" -- package.json .github/workflows/validate.yml)
if grep -Eq '^(\.gitattributes|\.nvmrc|\.node-version|package-lock.json)$' <<<"$files" ||
   [[ -n $env_change ]]; then all; fi

# Keep the full set on main and before integrating changes to trust boundaries.
s=skills/ship-ticket/scripts
runtime=$(git diff --no-renames --name-only --relative="$s" "$range" -- "$s" ':!*.test.mjs' ':!*.test-helper.mjs' ':!*-fixture.mjs')
# These suites also contain campaigns skipped by ordinary Node discovery.
campaigns='.*-mutation|engine-(test-kinds(-io)?|seeded|explore)|test-kinds|brief-debate|ci-classify|lib/(mutation-harness|shape)|measure/events|merge-ops|publish-ops|supervisor(-adopt|-base-drift|-judgment-class)?|wave'
if [[ ${GITHUB_EVENT_NAME:-} == push ]] || grep -Eq "^$s/($campaigns)[.]test[.]mjs$" <<<"$files" ||
   grep -Eq '^(package\.json$|\.github/workflows/validate\.yml$|skills/.*(\.test-helper|-fixture)\.mjs$|skills/vapt/|scripts/verify-(scope|focused|mutation|exhaustive))' <<<"$files" ||
   grep -Eq '^(engine-(test-kinds(-.*)?|adopt|attempts|dag|quiesce|authority|gates|security-.*|identity|io|prove|base-read|units|unit-review)|run-engine|test-kinds|carrier|remote-identity|github-identity|merge-ops|supervisor|brief|candidate-id|ci-classify|ci-recovery|measure/.*|run-state|wave|workspace|security-obligations|risk-floor|check-pr-scope|security-plan|gate|ship-ready-check|supervisor-journal|publish-ops|lib/(shape|git-exec|git-env|durable-io))\.mjs$' <<<"$runtime"; then
  echo 'full=true'
else
  echo 'full=false'
  # Ask the same selector that will run the tests, including source companions.
  node "$(dirname "$0")/verify-focused.mjs" --list-changed
fi

native=()
if grep -Eq '^(install\.sh|scripts/(autoupdate\.mjs|cli\.mjs|install\.sh|update\.sh))$' <<<"$files"; then native+=(install); fi
# Shared runtime entry points and helpers cross all three boundaries.
if grep -Eq '^(lib/|run-engine\.mjs|supervisor\.mjs|engine-(io|runtime)\.mjs)' <<<"$runtime"; then
  native+=(io process recovery)
else
  if grep -Eq '^(workspace|base-|candidate-id|check-pr-scope|wave|security-plan|run-log|ci-snapshot|engine-(test-kinds|base|identity|succession|prove)|project-facts|risk-floor|measure/)' <<<"$runtime"; then native+=(io); fi
  if grep -Eq '^(host-|launcher|harness|carrier|reply|provider-|docker-|shared-service|engine-(runner|host|attempts|quiesce|prove)|fast-checks|counterpart|brief|worker-report)' <<<"$runtime"; then native+=(process); fi
  if grep -Eq '^(supervisor|launcher|engine-(quiesce|crash|supervised|adopt|base|attempts)|run-state|publish-ops|merge-ops|ci-recovery|workspace-cleanup|base-recovery|host-|run-log-io)' <<<"$runtime"; then native+=(recovery); fi
fi
printf 'native='
node -p 'JSON.stringify(process.argv.slice(1))' "${native[@]}"
