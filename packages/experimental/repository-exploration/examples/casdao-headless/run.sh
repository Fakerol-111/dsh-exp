#!/usr/bin/env bash
set -euo pipefail

script_directory="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
harness_root="$(CDPATH= cd -- "$script_directory/../../../../.." && pwd)"
if [[ -f "$harness_root/.env" ]]; then
  set -a
  source "$harness_root/.env"
  set +a
fi
if [[ $# -lt 2 ]]; then
  printf 'Usage %s /absolute/repository "task"\n' "$0" >&2
  exit 2
fi
: "${CASDAO_API_KEY:?Set CASDAO_API_KEY in the environment or private root .env}"
: "${CASDAO_BASE_URL:?Set CASDAO_BASE_URL in the environment or private root .env}"
: "${AIXDECISION_ENDPOINT:?Set AIXDECISION_ENDPOINT in the environment or private root .env}"
: "${AIXDECISION_API_KEY:?Set AIXDECISION_API_KEY in the environment or private root .env}"
repository_directory="$1"
shift
mkdir -p "$harness_root/.artifacts/repository-exploration-runs"
run_directory="$(mktemp -d "$harness_root/.artifacts/repository-exploration-runs/run-XXXXXXXX")"
export DSH_HOME="$run_directory/home"
export DSH_AGENTS_HOME="$run_directory/agents"
export JEV_EXPLORATION_ENABLED=1
export JEV_PROMPTS_DIRECTORY="${JEV_PROMPTS_DIRECTORY:-$harness_root/packages/experimental/repository-exploration/src/prompts}"
export JEV_AUDIT_DIRECTORY="$run_directory/audit"
export TSX_TSCONFIG_PATH="$harness_root/tsconfig.json"
printf 'Exploration audit will be written under %s\n' "$JEV_AUDIT_DIRECTORY" >&2
cd -- "$repository_directory"
exec "${NODE_BINARY:-node}" --import "$harness_root/node_modules/tsx/dist/esm/index.mjs" \
  "$harness_root/apps/cli/src/bin.ts" --profile headless --patch "$script_directory/cordis.patch.yml" "$@"
