#!/usr/bin/env bash
# Capture or replay a read-only caller lookup through the built Headless profile.
set -euo pipefail

: "${DEEPSEEK_API_KEY:?Export the credential for deepseek-flash}"
: "${QWEN_TOKEN_PLAN_CN_API_KEY:?Export the credential for qwen3.6-flash}"
: "${AIXDECISION_ENDPOINT:?Export the aiXdecision /v1/decisions URL}"

replay=''
if [[ $# -ne 0 ]]; then
  if [[ $# -ne 2 || "$1" != replay ]]; then
    printf 'Usage: %s [replay /path/to/dispatch.json]\n' "$0" >&2
    exit 64
  fi
  replay="$(cd -- "$(dirname -- "$2")" && pwd -P)/$(basename -- "$2")"
fi
if [[ -z "$replay" || "${DSH_CONTEXT_SELECTOR:-jev}" == jev ]]; then
  : "${AIXDECISION_API_KEY:?Export the aiXdecision credential}"
fi
export DSH_CONTEXT_REPLAY_FROM="$replay"

example_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_dir="$(cd -- "$example_dir/../../../../.." && pwd -P)"
if [[ ! -f "$repo_dir/apps/cli/lib/bin.js" || ! -f "$example_dir/../../lib/index.js" ]]; then
  printf '%s\n' 'Build the DSH artifacts before running this example.' >&2
  exit 1
fi

umask 077
run_base="$repo_dir/.artifacts/decision-routing-eval"
mkdir -p "$run_base"
run_dir="$(mktemp -d "$run_base/context-task.XXXXXX")"
workspace="$run_dir/workspace"
mkdir -p "$run_dir/home"
printf 'Run directory %s\n' "$run_dir"

if [[ -n "$replay" ]]; then
  cp -R -- "$(dirname -- "$replay")/workspace" "$workspace"
  python3 - "$replay" > "$run_dir/task.txt" <<'PY'
import json
import sys
from pathlib import Path

print(json.loads(Path(sys.argv[1]).read_text())['task'])
PY
else
mkdir -p "$workspace/src" "$workspace/notes"

cat > "$workspace/src/parse.ts" <<'TS'
export function parseRecord(input: string): string {
  return input.trim()
}
TS
cat > "$workspace/src/http.ts" <<'TS'
import { parseRecord } from './parse'

export function handle(input: string): string {
  return parseRecord(input)
}
TS
cat > "$workspace/src/batch.ts" <<'TS'
import { parseRecord } from './parse'

export function importLine(value: string): string {
  return parseRecord(value)
}
TS
printf '%s\n' 'The marketing header is blue.' > "$workspace/notes/theme.txt"

cat > "$run_dir/task.txt" <<'TASK'
先读取 src/parse.ts 和 notes/theme.txt，再找出这个仓库里 parseRecord 的所有实际调用点。
保留 parseRecord 的现有签名，不修改任何文件。只列实际调用，不列定义或导入。
最终每行输出一个 path:line。
TASK
fi

(
  cd -- "$workspace"
  DSH_HOME="$run_dir/home" DSH_TELEMETRY_DISABLED=1 \
    node "$repo_dir/apps/cli/lib/bin.js" --profile headless \
    --patch "$example_dir/cordis.patch.yml" < "$run_dir/task.txt"
) | tee "$run_dir/answer.txt"

python3 - "$run_dir" <<'PY'
import json
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
answer = (root / 'answer.txt').read_text()
expected = {'src/http.ts:4', 'src/batch.ts:4'}
actual = set(re.findall(r'\bsrc/[\w.-]+\.ts:\d+\b', answer))
print(f'Task verified {actual == expected}, callers {sorted(actual)}')

def rows(path):
    if not path.is_file():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

starts = [record for record in rows(root / 'home' / 'delegation.jsonl') if record.get('kind') == 'delegation/start']
if not starts:
    print('Context selection not exercised. See home/execution.jsonl.')
    sys.exit(2 if actual == expected else 1)

artifact = Path(starts[-1]['contextExperimentDir'])
selection = json.loads((artifact / 'selection.json').read_text())
delivery = json.loads((artifact / 'delivery.json').read_text())
verified_context = delivery['handoffMatches']
print(f'Dispatch snapshot {artifact / "dispatch.json"}')
print(f'Child context verified {verified_context}, selected units {selection["selectedIds"]}')
print(f'Child tools {delivery["toolCalls"]}, child tokens {delivery["tokens"]}, Jev selection input tokens {selection.get("decisionInputTokens", "unreported")}')
sys.exit(0 if actual == expected and verified_context else 2 if actual == expected else 1)
PY
