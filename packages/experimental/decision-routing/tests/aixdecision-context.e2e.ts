/** Controlled context-selection pilot through the Headless Loader. */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { startDecisionServer } from './fixtures/server.ts'

const endpoint = process.env['AIXDECISION_ENDPOINT']?.trim()
const apiKey = process.env['AIXDECISION_API_KEY']?.trim()
const model = process.env['AIXDECISION_MODEL']?.trim() || 'aiXdecision-261115'

interface ContextAudit {
  readonly candidates: number
  readonly selected: readonly { readonly paths: readonly string[] }[]
  readonly chars: number
  readonly inputTokens?: number
}

function choice(name: string, value: string, alternative: string) {
  return { name, type: 'choice', choice: value, confidence: 1,
    probabilities: [{ value, probability: 1 }, { value: alternative, probability: 0 }] }
}

async function arm(provider: 'recent' | 'aixdecision', remote: { endpoint: string; apiKey: string }) {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-aixdecision-pilot-'))
  let routeCalls = 0
  let selectionLatencyMs: number | undefined
  const server = await startDecisionServer(async (body) => {
    const questions = body['questions'] as readonly { name: string }[]
    if (questions.some(question => question.name === 'execution')) {
      const first = ++routeCalls === 1
      return { status: 200, body: { answers: [choice('execution', first ? 'strong' : 'cheap', first ? 'cheap' : 'strong')] } }
    }
    if (provider === 'recent') {
      const input = JSON.parse(body['input'] as string) as { evidence: readonly { id: string }[] }
      const newest = input.evidence[0]?.id
      return { status: 200, body: { answers: questions.map(({ name }) =>
        name === newest ? choice(name, 'yes', 'no') : choice(name, 'no', 'yes')) } }
    }
    const startedAt = performance.now()
    const response = await fetch(remote.endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${remote.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    })
    const result: unknown = await response.json()
    selectionLatencyMs = Math.round(performance.now() - startedAt)
    if (!response.ok) throw new Error(`aiXdecision context request returned HTTP ${String(response.status)}`)
    return { status: 200, body: result }
  })
  try {
    await writeFile(join(cwd, 'probe.txt'), 'PARSER CONTRACT: preserve the existing parser signature.\n')
    await writeFile(join(cwd, 'unrelated.txt'), 'THEME NOTES: the marketing header is blue.\n')
    const run = await runLoaderSmoke({
      label: `context pilot ${provider}`,
      cwd,
      binScript: fileURLToPath(new URL('./fixtures/driver.ts', import.meta.url)),
      configPath: fileURLToPath(new URL('./fixtures/task-package.patch.yml', import.meta.url)),
      tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
      mode: 'src',
      env: {
        AIXDECISION_API_KEY: undefined,
        AIXDECISION_ENDPOINT: undefined,
        DECISION_ROUTING_CONTEXT_TEST: '1',
        DECISION_ROUTING_PACKAGE_TEST: '1',
        DECISION_ROUTING_MOCK_TOOL_CALL: '1',
        DECISION_ROUTING_PROTOCOL: 'aixdecision',
        DECISION_ROUTING_API_KEY: 'test-key',
        DECISION_ROUTING_ENDPOINT: server.url,
        DECISION_ROUTING_MODEL: model,
        DECISION_ROUTING_TIMEOUT_MS: '15000',
        DECISION_ROUTING_LLM_LOG: join(cwd, 'llm.jsonl'),
      },
    })
    expect(run.stdout).toContain('fixture answer')
    expect(server.requests).toHaveLength(3)
    const calls = (await readFile(join(cwd, 'llm.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { model: string; prefixMessages: GenerateOptions['messages'] })
    const child = calls.find(call => call.model === 'candidate-model')
    const childInput = child?.prefixMessages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
    const start = (await readFile(join(cwd, 'delegation.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { kind: string; contextSelection?: ContextAudit })
      .find(line => line.kind === 'delegation/start')
    expect(childInput).toContain('PRIVATE ORIGINAL TASK')
    expect(start?.contextSelection).toMatchObject({ candidates: 2 })
    const audit = start?.contextSelection
    return {
      arm: provider,
      selectedPaths: audit?.selected.flatMap(item => item.paths),
      includesParserContract: childInput.includes('PARSER CONTRACT'),
      includesThemeNotes: childInput.includes('THEME NOTES'),
      addedContextChars: audit?.chars,
      selectionInputTokens: audit?.inputTokens,
      selectionLatencyMs,
    }
  } finally {
    await server.close()
    await rm(cwd, { recursive: true, force: true })
  }
}

it.skipIf(!endpoint || !apiKey)('compares recent evidence with live aiXdecision in the child request', async () => {
  if (!endpoint || !apiKey) throw new Error('aiXdecision endpoint and credential are required')
  const remote = { endpoint, apiKey }
  const recent = await arm('recent', remote)
  const semantic = await arm('aixdecision', remote)
  console.info('aiXdecision context pilot', JSON.stringify({ model, arms: [recent, semantic] }))
  expect(recent).toMatchObject({ selectedPaths: ['unrelated.txt'], includesParserContract: false, includesThemeNotes: true })
  expect(semantic).toMatchObject({ selectedPaths: ['probe.txt'], includesParserContract: true, includesThemeNotes: false })
}, LOADER_SMOKE_TEST_TIMEOUT_MS * 2)
