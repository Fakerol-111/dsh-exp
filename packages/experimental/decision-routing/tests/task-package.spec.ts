/** Model JSON validation for small parent-authored handovers. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildTaskPackageBrief } from '../src/delegation.ts'
import { parseTaskPackage, packageRequestMessage } from '../src/task-package.ts'

const roots: string[] = []
const limits = { enabled: true, timeoutMs: 30_000, goalChars: 200, maxFiles: 8 }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** Existing entry paths in an isolated repository directory. */
function workspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-task-package-'))
  roots.push(cwd)
  for (let i = 0; i < 9; i++) writeFileSync(join(cwd, `${String(i)}.ts`), '')
  return cwd
}

describe('task package JSON', () => {
  it('bounds goals by code point, deduplicates entries, and takes eight existing paths', () => {
    const files = Array.from({ length: 9 }, (_, i) => `${String(i)}.ts`)
    const pkg = parseTaskPackage('```json\n' + JSON.stringify({
      goal: '  ' + '😀'.repeat(201) + '  ', files: ['0.ts', './0.ts', ...files], ignored: 'discard',
    }) + '\n```', workspace(), limits)
    expect(pkg).toEqual({ goal: '😀'.repeat(200), files: files.slice(0, 8) })
    expect(pkg?.goal).not.toMatch(/[\uD800-\uDBFF]$/u)
  })

  it('drops absolute, drive-relative, escaping, and missing entries', () => {
    const cwd = workspace()
    expect(parseTaskPackage(JSON.stringify({ goal: 'Outcome', files: [
      '/etc/passwd', '\\windows', 'C:\\windows', 'C:windows', '..\\escape', '../escape',
      'x/../../escape', 'missing.ts', '', '0.ts',
    ] }), cwd, limits)).toEqual({ goal: 'Outcome', files: ['0.ts'] })
    expect(parseTaskPackage('{"goal":"Outcome","files":[]}', cwd, limits))
      .toEqual({ goal: 'Outcome', files: [] })
  })

  it.each(['{', '{}', 'null', '[]', '{"goal":" ","files":[]}',
    '{"goal":2,"files":[]}', '{"goal":"outcome","files":[2]}', '{"goal":"outcome"}'])(
    'rejects invalid handovers: %s', (text) => {
      expect(parseTaskPackage(text, workspace(), limits)).toBeUndefined()
    },
  )

  it('names the missing entry explicitly without inserting parent context', () => {
    const brief = buildTaskPackageBrief({ goal: 'Find the parser entry.', files: [] }, '/repo', [], {
      requests: { work: 2, wrapUp: 0, total: 2 },
      tokens: { work: 512, wrapUp: 0, total: 512 },
      ms: { work: 1_000, wrapUp: 0, total: 1_000 },
    })
    expect(brief).toContain('值得先读的入口：未指定，自行定位入口文件')
    expect(brief).toContain('已改动文件：宿主未报告')
    expect(brief).toContain('额度：2 次模型请求，约 512 tokens，1 秒。宿主到限即停。')
  })

  it('pins the parent request text', () => {
    expect(packageRequestMessage(limits).content).toEqual([{ type: 'text', text: `The host will hand your next piece of work to a smaller executor with no access to this conversation.

Write the smallest handover that lets it start:
- goal: ONE sentence, at most 200 characters, naming the outcome you want right now. Not a plan. Not steps. Not code. Not a summary of what you already did or already know. If you would list two things to do, keep only the first.
- files: 1 to 8 repository-relative paths you would open next. Not every file the task touches. No directories unless you truly need all of them.

Do not explain, do not add fields, do not use markdown fences.

{"goal": "...", "files": ["..."]}` }])
  })
})
