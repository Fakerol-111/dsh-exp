#!/usr/bin/env bash
# Run a read-only caller lookup through the built Headless profile.
set -euo pipefail

: "${DEEPSEEK_API_KEY:?Export the credential for the parent and child models}"
: "${AIXDECISION_ENDPOINT:?Export the aiXdecision /v1/decisions URL}"
: "${AIXDECISION_API_KEY:?Export the aiXdecision credential}"

example_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_dir="$(cd -- "$example_dir/../../../../.." && pwd -P)"
if [[ ! -f "$repo_dir/apps/cli/lib/bin.js" || ! -f "$example_dir/../../lib/index.js" ]]; then
  printf '%s\n' 'Build the DSH artifacts before running this example.' >&2
  exit 1
fi

run_dir="$(mktemp -d "${TMPDIR:-/tmp}/dsh-aixdecision-task.XXXXXX")"
workspace="$run_dir/workspace"
mkdir -p "$workspace/src" "$workspace/notes" "$run_dir/home"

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

printf 'Run directory %s\n' "$run_dir"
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

selections = [record['contextSelection'] for record in starts if 'contextSelection' in record]
for selection in selections:
    print('Context selection', json.dumps(selection, ensure_ascii=False))

selected_paths = {path for selection in selections for item in selection.get('selected', []) for path in item['paths']}
child_saw_interface = False
for path in (root / 'home' / 'sessions').rglob('session*.jsonl'):
    events = rows(path)
    if not events or events[0].get('origin') != 'subagent':
        continue
    for event in events[1:]:
        data = event.get('data', {})
        if event.get('type') != 'user/message' or data.get('source', {}).get('kind') != 'agent-message':
            continue
        text = ''.join(block.get('text', '') for block in data.get('content', []))
        if '保留 parseRecord 的现有签名' in text and 'export function parseRecord(input: string)' in text:
            child_saw_interface = True

verified_context = 'src/parse.ts' in selected_paths and 'notes/theme.txt' not in selected_paths and child_saw_interface
print(f'Child context verified {verified_context}, selected paths {sorted(selected_paths)}')
sys.exit(0 if actual == expected and verified_context else 2 if actual == expected else 1)
PY
