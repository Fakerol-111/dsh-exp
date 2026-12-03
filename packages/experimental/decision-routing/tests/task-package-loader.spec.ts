/** Parent-authored handovers through the shipped profile and Cordis Loader. */

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { startDecisionServer } from './fixtures/server.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

it('starts the cheap child with the task package as its first task through Loader and cordis.yml', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-package-loader-'))
  const server = await startDecisionServer(() => ({ status: 200, body: {
    model: 'decision-model-preview', request_id: 'package-loader',
    answers: { execution: { type: 'choice', choice: 'cheap', confidence: 1, probabilities: { cheap: 1 } } },
    usage: { input_tokens: 1 }, latency_ms: 1,
  } }))
  try {
    await writeFile(join(cwd, 'probe.txt'), 'probe parser entry\n')
    const result = await runLoaderSmoke({
      label: 'parent task package', cwd,
      binScript: fileURLToPath(new URL('./fixtures/driver.ts', import.meta.url)),
      configPath: fileURLToPath(new URL('./fixtures/task-package.patch.yml', import.meta.url)),
      tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
      mode: 'src', env: {
        DECISION_ROUTING_PACKAGE_TEST: '1', DECISION_ROUTING_API_KEY: 'test-key',
        DECISION_ROUTING_ENDPOINT: server.url, DECISION_ROUTING_LLM_LOG: join(cwd, 'llm.jsonl'),
      },
    })
    expect(result.stdout, result.stderr).toContain('fixture answer')
    const requests = (await readFile(join(cwd, 'llm.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as {
        purpose: GenerateOptions['purpose'] | null
        system: string | null
        prefixMessages: GenerateOptions['messages']
        schemas: GenerateOptions['tools']
        toolHistory: GenerateOptions['toolHistory']
        sessionId: GenerateOptions['sessionId']
      })
    const packaged = requests.find(request => request.purpose === 'decision-task-package')!
    const normal = requests.find(request => request.sessionId === packaged.sessionId && request.purpose === null)!
    expect(packaged.system).toBe(normal.system)
    expect(packaged.schemas).toEqual(normal.schemas)
    expect(packaged.toolHistory).toEqual(normal.toolHistory)
    expect(packaged.prefixMessages.at(-1)?.role).toBe('user')
    expect(packaged.prefixMessages.at(-1)?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''))
      .toContain('Write the smallest handover that lets it start:')
    const packagePrefix = packaged.prefixMessages.slice(0, -1)
    expect(packagePrefix.map(message => ({ role: message.role, content: message.content })))
      .toEqual(normal.prefixMessages.slice(0, packagePrefix.length).map(message => ({ role: message.role, content: message.content })))
    expect(JSON.stringify(packagePrefix)).toContain('PRIVATE ORIGINAL TASK')
    const start = (await readFile(join(cwd, 'delegation.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .find(line => line['kind'] === 'delegation/start')
    expect(start).toMatchObject({ package: { source: 'parent', files: ['probe.txt'] } })
    const files = await readdir(join(cwd, '.sessions'), { recursive: true })
    const logs = await Promise.all(files.filter(file => file.endsWith('.jsonl'))
      .map(file => readFile(join(cwd, '.sessions', file), 'utf8')))
    const child = logs.find(log => log.includes('"origin":"subagent"'))
    expect(child).toBeDefined()
    const events = child!.trim().split('\n').map(line => JSON.parse(line) as {
      type: string
      data?: {
        content?: { type: string; text?: string }[]
        source?: { kind?: string }
        header?: { tools?: { name: string }[] }
      }
    })
    const header = events.find(event => event.type === 'request/header')?.data?.header
    expect(header?.tools?.map(tool => tool.name).sort()).toEqual(['edit', 'glob', 'grep', 'pwsh', 'read', 'write'])
    const first = events.find(event => event.type === 'user/message' && event.data?.source?.kind !== 'runtime-context')
    const text = first?.data?.content?.map(block => block.text ?? '').join('')
    expect(text).toContain('短期目的：Fix the probe parser.')
    expect(text).toContain('值得先读的入口：probe.txt')
    expect(text).not.toMatch(/PRIVATE ORIGINAL TASK|Parent conversation|Execution context handed off/)
  } finally {
    await server.close()
    await rm(cwd, { recursive: true, force: true })
  }
}, LOADER_SMOKE_TEST_TIMEOUT_MS)
