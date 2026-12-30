#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd -P)"
cd "${REPO_ROOT}"

# Skip LLM calls for deterministic smoke tests
export RKS_SKIP_LLM=1
# backlog.fix.preflight-no-env-bypass: RKS_SKIP_PREFLIGHT no longer skips the branch, clean-tree and
# index checks, so the smoke plans against a temporary copy of the contract fixture that meets them:
# a git repository on its base branch (staging) with a clean tree. Everything generated is ignored.
unset RKS_SKIP_PREFLIGHT
PROJECT_ID="test-project"
SMOKE_TMP="$(mktemp -d)"
trap 'rm -rf "${SMOKE_TMP}"' EXIT
SMOKE_PROJECT="${SMOKE_TMP}/project"
SMOKE_HOME="${SMOKE_TMP}/home"
mkdir -p "${SMOKE_HOME}"
cp -R "${REPO_ROOT}/packages/mcp-rks/__tests__/fixtures/test-project" "${SMOKE_PROJECT}"
printf '*\n!.gitignore\n' > "${SMOKE_PROJECT}/.gitignore"
mkdir -p "${SMOKE_PROJECT}/.routekit/hooks"
export HOME="${SMOKE_HOME}"
export USERPROFILE="${SMOKE_HOME}"
export XDG_CONFIG_HOME="${SMOKE_HOME}/.config"
export GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME="rks smoke" GIT_AUTHOR_EMAIL="smoke@example.invalid"
export GIT_COMMITTER_NAME="rks smoke" GIT_COMMITTER_EMAIL="smoke@example.invalid"
git -C "${SMOKE_PROJECT}" init -q -b staging
git -C "${SMOKE_PROJECT}" add -f -A
git -C "${SMOKE_PROJECT}" commit -q -m "smoke fixture"
# Bind the fixture as the self project, so the MCP server finds it without the registry.
export ROUTEKIT_PROJECT_ROOT="${SMOKE_PROJECT}"
export RKS_PROJECT_ROOT="${SMOKE_PROJECT}"
export ROUTEKIT_PROJECT_ID="${PROJECT_ID}"
export CLAUDE_PROJECT_DIR="${SMOKE_PROJECT}"
# backlog.fix.test-suite-takes-real-governor-tokens: no environment value switches off the token gate, so
# this script sets none. routekit analyze opens its own Governor session and passes its token, and
# routekit plan is refused before it starts a server (backlog.fix.cli-commands-open-governor-session).
export ROUTEKIT_RAG_EMBEDDINGS_MODE=stub

# backlog.fix.cli-commands-open-governor-session: no smoke step produces a plan any more (routekit plan
# is refused in every form), so the plan-folder validator went with the plan runs.

# backlog.fix.cli-commands-open-governor-session: routekit analyze opens its own story-flow Governor
# session (rks_governor_init, rks_analyze with the token, rks_governor_end). The CLI strips the
# token-gate bypass variables (RKS_TEST_MODE included) from the server env, so this runs with the
# gate armed.
node packages/cli/bin/routekit.js analyze "${PROJECT_ID}" >/dev/null

# routekit plan has no governed path in any form: it refuses before spawning mcp-rks.
set +e
refusal="$(node packages/cli/bin/routekit.js plan "${PROJECT_ID}" --label=smoke-ci 'Smoke planner input' 2>&1)"
status=$?
set -e
if [[ "${status}" -ne 1 || "${refusal}" != *"plan_ungoverned"* ]]; then
  echo "planner smoke: free-text plan was not refused (exit ${status})"
  exit 1
fi

# --problem is refused the same way: rks_plan only starts a plan, and this command does not poll
# rks_plan_review in a session it holds open.
set +e
refusal="$(node packages/cli/bin/routekit.js plan "${PROJECT_ID}" --problem backlog.feat.smoke-story 2>&1)"
status=$?
set -e
if [[ "${status}" -ne 1 || "${refusal}" != *"plan_ungoverned"* ]]; then
  echo "planner smoke: plan --problem was not refused (exit ${status})"
  exit 1
fi

# Hostile free-text input is refused the same way and is never expanded by a shell.
set +e
refusal="$(node packages/cli/bin/routekit.js plan "${PROJECT_ID}" --label=smoke-fs '${HOME} $(date +%s) ;; rm -rf / && printf "$(whoami)"' 2>&1)"
status=$?
set -e
if [[ "${status}" -ne 1 || "${refusal}" != *"plan_ungoverned"* ]]; then
  echo "planner smoke: hostile free-text plan was not refused (exit ${status})"
  exit 1
fi

# --list reads run folders locally and makes no MCP call. The refused plans wrote no run folder, so
# smoke-ci must not be listed.
list_output="$(ROUTEKIT_SHELL_ROOT="${SMOKE_PROJECT}" node packages/cli/bin/routekit.js plan "${PROJECT_ID}" --list)"
# Use bash pattern matching to avoid SIGPIPE with grep -q
if [[ "${list_output}" == *"smoke-ci"* ]]; then
  echo "planner smoke: a refused plan left a smoke-ci run folder"
  exit 1
fi

# routekit exec and routekit apply have no governed path and are refused (exit 1).
for argv in "exec --project ${PROJECT_ID} --label smoke-exec" "apply ${PROJECT_ID} smoke-apply"; do
  set +e
  # shellcheck disable=SC2086
  out="$(node packages/cli/bin/routekit.js ${argv} 2>&1)"
  status=$?
  set -e
  if [[ "${status}" -ne 1 || "${out}" != *"_ungoverned"* ]]; then
    echo "planner smoke: routekit ${argv} was not refused (exit ${status})"
    exit 1
  fi
done

# NOTE: Project init smoke tests skipped - CLI syntax changed significantly
# TODO: Update project smoke tests when project init command is stabilized

echo "planner smoke ok"
