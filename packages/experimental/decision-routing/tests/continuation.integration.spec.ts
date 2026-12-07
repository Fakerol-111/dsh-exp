/**
 * Shared-workspace continuation: the parent suspends at the pre-generation
 * boundary, a real cheap Agent continues the same task in the same workspace
 * with the parent's conversation and settled tool results, and the host hands
 * the workspace back as recorded facts without a quality gate or a report
 * request.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  LlmAdapter,
  createUserMessage,
  type ContentBlock,
  type GenerateOptions,
  type StreamChunk,
  type ToolCallId,
  type ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as plugin from '../src/index.ts'
import { resolveConfig, type DecisionRoutingConfig } from '../src/config.ts'
import { packageRequestMessage } from '../src/task-package.ts'
import type { TaskPackageLimits } from '../src/task-package.ts'
import type { DecisionDelegationConfig, DecisionExecutionConfig } from '../src/types.ts'
import { startDecisionServer, type DecisionTestServer } from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_CONTINUATION_TEST_KEY'
const PARENT_PROVIDER = 'mock'
const PARENT_MODEL = 'parent-model'
const CHEAP_PROVIDER = 'cheap-provider'
const CHEAP_MODEL = 'cheap-model'

let activeCtx: Context | undefined
let activeServer: DecisionTestServer | undefined
let activeDir: string | undefined
let activeAuditDir: string | undefined

afterEach(async () => {
  Reflect.deleteProperty(process.env, KEY_ENV)
  await activeCtx?.fiber.dispose()
  activeCtx = undefined
  await activeServer?.close()
  activeServer = undefined
  if (activeDir !== undefined) rmSync(activeDir, { recursive: true, force: true })
  activeDir = undefined
  if (activeAuditDir !== undefined) rmSync(activeAuditDir, { recursive: true, force: true })
  activeAuditDir = undefined
})

/** One scripted assistant response with an optional text block and tool call. */
function messageChunks(text: string, call?: { id: string; name: string; args: object }): StreamChunk[] {
  const chunks: StreamChunk[] = []
  if (text !== '') {
    chunks.push(
      { type: 'block-start', index: 0, blockType: 'text' },
      ...Array.from(text, (char): StreamChunk => ({ type: 'text-delta', index: 0, text: char })),
      { type: 'block-end', index: 0, block: { type: 'text', text } },
    )
  }
  if (call !== undefined) {
    const callId = brandString<ToolCallId>(call.id)
    const argumentsJson = JSON.stringify(call.args)
    const index = text === '' ? 0 : 1
    chunks.push(
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id: callId, name: call.name, argumentsDelta: argumentsJson },
      { type: 'block-end', index, block: { type: 'tool-call', id: callId, name: call.name, arguments: argumentsJson } },
    )
  }
  chunks.push({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } })
  chunks.push({ type: 'finish', reason: { kind: call === undefined ? 'stop' : 'tool-calls' } })
  return chunks
}

/** A scripted adapter that pops one response per request and records the order. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(
    private readonly script: ((options: GenerateOptions) => StreamChunk[])[],
    private readonly onRequest: (options: GenerateOptions) => void = () => {},
    private readonly packageStream?: (options: GenerateOptions) => AsyncIterable<StreamChunk>,
  ) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    this.onRequest(options)
    if (options.purpose === 'decision-task-package' && this.packageStream !== undefined) {
      yield * this.packageStream(options)
      return
    }
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('scripted adapter exhausted')
    for (const chunk of entry(options)) {
      if (options.signal?.aborted === true) throw new Error('aborted')
      yield chunk
    }
  }
}

/** The last non-empty assistant text one Agent recorded. */
function lastAssistantText(agent: Agent): string {
  for (const event of [...agent.session.snapshotEvents()].reverse()) {
    if (event.type !== 'assistant/message') continue
    const text = event.data.message.content
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    if (text.trim() !== '') return text
  }
  return ''
}

/** Every text block carried by one request, in order. */
function requestText(request: GenerateOptions): string {
  return request.messages.flatMap(message => message.content)
    .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

/** Read every audit line one JSONL file holds. */
function auditLines(path: string): Record<string, unknown>[] {
  return existsSync(path)
    ? readFileSync(path, 'utf8').trim().split('\n').filter(line => line !== '')
      .map(line => JSON.parse(line) as Record<string, unknown>)
    : []
}

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly parentAdapter: ScriptedAdapter
  readonly childAdapter: ScriptedAdapter
  readonly workspace: string
  readonly server: DecisionTestServer
  readonly executionAuditPath: string
  readonly delegationAuditPath: string
  readonly childPrompts: string[]
  readonly activationSpecs: Record<string, unknown>[]
  readonly order: string[]
  readonly executionAudit: () => Record<string, unknown>[]
  readonly delegationAudit: () => Record<string, unknown>[]
}

/** Boot the real loop with a parent adapter and a real cheap child Agent per activation. */
async function setup(options: {
  readonly parentScript: ((options: GenerateOptions) => StreamChunk[])[]
  readonly childScript: ((options: GenerateOptions) => StreamChunk[])[]
  readonly labels: readonly string[]
  readonly maxRequests?: number
  readonly maxTokens?: number
  readonly packageLimits?: Partial<TaskPackageLimits>
  readonly packageStream?: (options: GenerateOptions) => AsyncIterable<StreamChunk>
}): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), 'decision-routing-continuation-'))
  activeDir = workspace
  const auditDir = mkdtempSync(join(tmpdir(), 'decision-routing-continuation-audit-'))
  activeAuditDir = auditDir
  writeFileSync(join(workspace, 'notes.txt'), 'alpha body\n')
  const order: string[] = []
  const parentAdapter = new ScriptedAdapter(options.parentScript, () => { order.push('parent-request') }, options.packageStream)
  const childAdapter = new ScriptedAdapter(options.childScript, () => { order.push('child-request') })
  const childPrompts: string[] = []
  const activationSpecs: Record<string, unknown>[] = []
  let children = 0
  let replies = 0
  const server = await startDecisionServer((body) => {
    // A real child runs with `origin: 'subagent'` and is never routed. These
    // fixture children are ordinary Sessions, so the fixture keeps them on
    // `strong` whenever the boundary already runs on the cheap executor.
    const state = body['state'] as { current_executor?: string } | undefined
    if (state?.current_executor === 'cheap') {
      return {
        status: 200,
        body: {
          model: 'decision-model-preview',
          request_id: 'continuation-child',
          answers: { execution: { type: 'choice', choice: 'strong', confidence: 0.8, probabilities: { strong: 0.8 } } },
          usage: { input_tokens: 9 },
          latency_ms: 1,
        },
      }
    }
    const label = options.labels[replies] ?? 'strong'
    replies += 1
    return {
      status: 200,
      body: {
        model: 'decision-model-preview',
        request_id: `continuation-${String(replies)}`,
        answers: { execution: { type: 'choice', choice: label, confidence: 0.8, probabilities: { [label]: 0.8 } } },
        usage: { input_tokens: 9 },
        latency_ms: 1,
      },
    }
  })
  activeServer = server
  const executionAuditPath = join(auditDir, 'execution-audit.jsonl')
  const delegationAuditPath = join(auditDir, 'delegation-audit.jsonl')
  const ctx = new Context()
  activeCtx = ctx
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter([PARENT_PROVIDER], parentAdapter)
  ctx.llm.registerAdapter([CHEAP_PROVIDER], childAdapter)
  if (options.packageLimits !== undefined) {
    vi.spyOn(parentAdapter, 'resolveModel').mockImplementation(async (provider, model) => ({
      provider, id: model, name: model, inputModalities: ['text'],
      reasoning: { efforts: [
        { id: brandString<ReasoningEffortId>('low'), name: 'Low' },
        { id: brandString<ReasoningEffortId>('high'), name: 'High' },
      ] },
    }))
  }
  ctx.provide('subagents', {
    startActivation: async (spec: Record<string, unknown>) => {
      children += 1
      activationSpecs.push(spec)
      const childId = `continuation-child-${String(children)}`
      const prompt = spec['prompt'] as readonly ContentBlock[]
      childPrompts.push(prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'))
      const child = await ctx.agentLoop.create(
        brandString<SessionId>(childId),
        { provider: CHEAP_PROVIDER, model: CHEAP_MODEL },
        { cwd: spec['cwd'] as string },
      )
      const result = (async () => {
        child.followup(createUserMessage({ content: prompt, source: { kind: 'user' } }))
        await child.whenIdle()
        const end = child.session.snapshotEvents().findLast(event => event.type === 'turn/end')
        const reason = end?.type === 'turn/end' ? end.data.reason : undefined
        if (reason?.kind === 'error') throw new Error('cheap child failed')
        const text = lastAssistantText(child)
        return { output: text === '' ? [] : [{ type: 'text' as const, text }], stopReason: 'completed' }
      })()
      return {
        childId,
        result,
        dispose: async () => {
          order.push('child-dispose')
          child.cancel({ kind: 'user' })
          await child.whenIdle()
        },
      }
    },
  })
  for (const tool of [
    defineContentToolFixture({
      name: 'read',
      description: 'read a file',
      parameters: { file_path: { type: 'string', required: true } },
      async execute(args) {
        return [{ type: 'text', text: readFileSync(join(workspace, args.file_path), 'utf8') }]
      },
    }),
    defineContentToolFixture({
      name: 'write',
      description: 'write a file',
      parameters: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } },
      async execute(args) {
        writeFileSync(join(workspace, args.file_path), args.content)
        return [{ type: 'text', text: `wrote ${args.file_path}` }]
      },
    }),
    defineContentToolFixture({
      name: 'check',
      description: 'run the project check',
      parameters: {},
      async execute() {
        throw new Error('2 tests failed')
      },
    }),
  ]) ctx.tools.register(tool)
  process.env[KEY_ENV] = 'test-key'
  await ctx.plugin(plugin, {
    enabled: true,
    mode: 'apply',
    stages: { taskStart: false, agentLoop: false },
    decision: {
      provider: 'alibaba',
      model: 'decision-model-preview',
      endpoint: server.url,
      apiKeyEnv: KEY_ENV,
      timeoutMs: 2_000,
      auditPath: join(auditDir, 'decision-audit.jsonl'),
    },
    effortSelection: 'off',
    modelSwitch: 'off',
    maxStateBytes: 8_192,
    maxToolSummaryBytes: 1_024,
    delegation: {
      mode: 'apply',
      continuation: 'shared_workspace',
      provider: 'spawn',
      maxPerTask: 1,
      timeoutMs: 60_000,
      acceptanceTimeoutMs: 5_000,
      ...options.maxRequests === undefined ? {} : { maxRequests: options.maxRequests },
      ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
      maxRequestsPerTask: 40,
      maxTokensPerTask: 1_200_000,
      handoff: {
        maxChars: 8_000,
        perToolChars: 600,
        maxTools: 6,
        perAnswerChars: 1_000,
        maxConversation: 6,
        perConversationChars: 2_000,
      },
      artifactDir: join(auditDir, 'segments'),
      auditPath: join(auditDir, 'delegation-audit.jsonl'),
      candidates: [{ id: 'small', provider: CHEAP_PROVIDER, model: CHEAP_MODEL }],
    },
    execution: {
      package: options.packageLimits === undefined ? { enabled: false } : { enabled: true, ...options.packageLimits },
      mode: 'apply', maxDecisionsPerTask: 12, auditPath: executionAuditPath,
    },
  })
  const agent = await ctx.agentLoop.create(
    brandString<SessionId>('continuation-parent'),
    { provider: PARENT_PROVIDER, model: PARENT_MODEL },
    { cwd: workspace },
  )
  return {
    ctx,
    agent,
    parentAdapter,
    childAdapter,
    workspace,
    server,
    executionAuditPath,
    delegationAuditPath,
    childPrompts,
    activationSpecs,
    order,
    executionAudit: () => auditLines(executionAuditPath),
    delegationAudit: () => auditLines(delegationAuditPath),
  }
}

/** Deliver one user turn. */
function send(agent: Agent, text = 'Fix the fetch body issue.'): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/** Every settlement message the parent Session recorded. */
function settlements(agent: Agent): string[] {
  return agent.session.snapshotEvents()
    .filter((event): event is Extract<SessionEvent, { type: 'user/message' }> => event.type === 'user/message')
    .filter(event => event.data.source.kind === 'decision-settlement')
    .map(event => event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''))
}

/** The first Decision state one request submitted. */
function decisionState(server: DecisionTestServer): Record<string, unknown> {
  const state = server.requests[0]?.body['state']
  return state !== null && typeof state === 'object' && !Array.isArray(state)
    ? state as Record<string, unknown>
    : {}
}

describe('parent task packages', () => {
  it('preserves the parent prefix and tools while handing over only the outcome and entry paths', async () => {
    const h = await setup({
      parentScript: [
        () => messageChunks('PRIVATE PARENT CONVERSATION', { id: 'r0', name: 'read', args: { file_path: 'notes.txt' } }),
        () => messageChunks('done'),
      ],
      childScript: [() => messageChunks('small outcome')], labels: ['strong', 'cheap'], packageLimits: {},
      packageStream: async function * (options) {
        expect(options).toMatchObject({
          provider: PARENT_PROVIDER, model: PARENT_MODEL, reasoningEffort: 'low',
          temperature: 0, maxTokens: 512, purpose: 'decision-task-package',
          sessionId: 'continuation-parent',
        })
        const original = h.parentAdapter.requests[0]!
        expect(options.system).toBe(original.system)
        expect(options.tools).toEqual(original.tools)
        expect(options.tools?.some(tool => tool.name === 'read')).toBe(true)
        expect(options.toolHistory).toEqual(original.toolHistory)
        expect(options.messages.slice(0, original.messages.length)).toEqual(original.messages)
        expect(requestText(options)).toContain('PRIVATE PARENT CONVERSATION')
        expect(requestText(options)).toContain('alpha body')
        expect(options.messages.slice(0, -1)).toEqual(h.agent.session.deriveMessages())
        expect(Object.isFrozen(options)).toBe(true)
        const limits = { enabled: true, timeoutMs: 30_000, goalChars: 200, maxFiles: 8 }
        expect(options.messages.at(-1)?.content).toEqual(packageRequestMessage(limits).content)
        // A leading reasoning block must not hide the final JSON text.
        yield { type: 'reasoning-delta', index: 0, text: 'Choose the next small outcome.' }
        yield { type: 'text-delta', index: 1, text: '{"goal":"修复 notes 的空行处理。","files":["notes.txt"]}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    send(h.agent, 'PRIVATE ORIGINAL TASK ' + 'x'.repeat(4_000))
    await h.agent.whenIdle()
    const brief = h.childPrompts[0]!
    expect(brief).toContain('短期目的：修复 notes 的空行处理。')
    expect(brief).toContain('值得先读的入口：notes.txt')
    for (const text of ['PRIVATE ORIGINAL TASK', 'PRIVATE PARENT CONVERSATION', 'alpha body',
      'Parent conversation', 'Parent tool results', 'Execution context']) expect(brief).not.toContain(text)
    expect(brief.length).toBeLessThan(900)
    expect(brief.length).toBeLessThan(readFileSync(new URL('./fixtures/legacy-continuation-brief.txt', import.meta.url), 'utf8').length / 2)
    await expect(`${brief.replaceAll(h.workspace, '<cwd>')}\n`).toMatchFileSnapshot('./fixtures/task-package-brief.txt')
    expect(h.activationSpecs[0]).toMatchObject({
      toolFilter: { allow: ['read', 'grep', 'glob', 'edit', 'write', 'pwsh'] },
    })
    expect(h.activationSpecs[0]).not.toHaveProperty('seed')
    expect(h.delegationAudit().find(line => line['kind'] === 'delegation/start')).toMatchObject({
      package: { source: 'parent', goalChars: Array.from('修复 notes 的空行处理。').length, files: ['notes.txt'] },
    })
    expect(h.delegationAudit().find(line => line['kind'] === 'delegation/start')).not.toHaveProperty('context')
    expect(h.executionAudit().find(line => line['kind'] === 'execution/cheap')).toMatchObject({ packageSource: 'parent' })
    const events = h.agent.session.snapshotEvents()
    expect(JSON.stringify(events)).not.toContain('Write the smallest handover that lets it start:')
    expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(2)
  })

  it('includes the pending original task and assembled system on the first cheap boundary', async () => {
    let packaged: GenerateOptions | undefined
    const h = await setup({
      parentScript: [() => messageChunks('done')], childScript: [() => messageChunks('small outcome')],
      labels: ['cheap'], packageLimits: {},
      packageStream: async function * (options) {
        packaged = options
        expect(requestText(options)).toContain('FIRST PENDING ORIGINAL TASK')
        expect(options.messages[0]?.role).toBe('system')
        expect(options.system).toBeUndefined()
        expect(options.tools?.some(tool => tool.name === 'read')).toBe(true)
        expect(h.agent.session.deriveMessages()).toEqual([])
        yield * messageChunks('{"goal":"Fix notes.","files":["notes.txt"]}')
      },
    })
    send(h.agent, 'FIRST PENDING ORIGINAL TASK')
    await h.agent.whenIdle()
    expect(packaged).toBeDefined()
    const normal = h.parentAdapter.requests.find(request => request.purpose === undefined)!
    expect(packaged!.tools).toEqual(normal.tools)
    expect(packaged!.toolHistory).toEqual(normal.toolHistory)
    expect(packaged!.messages.slice(0, -1).map(message => ({ role: message.role, content: message.content })))
      .toEqual(normal.messages.slice(0, -1).map(message => ({ role: message.role, content: message.content })))
    expect(h.childPrompts[0]).toContain('短期目的：Fix notes.')
  })

  it.each(['disabled', 'json', 'empty', 'throw', 'timeout', 'reasoning-only', 'no-text', 'tool-only', 'no-preview'] as const)(
    'keeps the exact legacy brief for %s', async (failure) => {
      const h = await setup({
        parentScript: [() => messageChunks('done')], childScript: [() => messageChunks('small outcome')],
        labels: ['cheap'], packageLimits: { enabled: failure !== 'disabled', timeoutMs: failure === 'timeout' ? 30 : 2_000 },
        packageStream: async function * () {
          if (failure === 'throw') throw new Error('fixture stream failure')
          if (failure === 'timeout') await new Promise(() => {})
          if (failure === 'tool-only') {
            yield * messageChunks('', { id: 'ignored', name: 'write', args: { file_path: 'unexpected.txt', content: 'not executed' } })
            return
          }
          if (failure === 'reasoning-only') yield { type: 'reasoning-delta', index: 0, text: 'thinking' }
          else if (failure !== 'no-text') yield { type: 'text-delta', index: 0, text: failure === 'empty' ? '{}' : 'broken JSON' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      })
      if (failure === 'no-preview') {
        const route = h.ctx.decisionRouting.routeGeneration.bind(h.ctx.decisionRouting)
        vi.spyOn(h.ctx.decisionRouting, 'routeGeneration').mockImplementation(({ requestPrefix: _preview, ...input }) => route(input))
      }
      send(h.agent, 'Fix the abort path in FetchBodyUtility.ts.')
      await h.agent.whenIdle()
      await expect(h.childPrompts[0]!.replaceAll(h.workspace, '<cwd>'))
        .toMatchFileSnapshot('./fixtures/legacy-continuation-brief.txt')
      const reason = failure === 'json' || failure === 'empty' ? 'invalid_json'
        : failure === 'throw' ? 'stream_error' : failure === 'reasoning-only' ? 'reasoning_only'
          : failure === 'no-text' || failure === 'tool-only' ? 'no_text'
            : failure === 'no-preview' ? 'request_prefix_unavailable' : failure
      expect(existsSync(join(h.workspace, 'unexpected.txt'))).toBe(false)
      expect(h.delegationAudit().find(line => line['kind'] === 'delegation/start')).toMatchObject({
        package: { source: 'fallback', reason, goalChars: 0, files: [] },
      })
      expect(h.executionAudit().find(line => line['kind'] === 'execution/cheap')).toMatchObject({ packageSource: 'fallback' })
      if (failure === 'disabled') {
        expect(h.parentAdapter.requests.some(request => request.purpose === 'decision-task-package')).toBe(false)
        expect(h.activationSpecs[0]).not.toHaveProperty('toolFilter')
      }
    },
  )
})

describe('shared-workspace continuation', () => {
  it('delivers the original task at the first pre-generation boundary', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [() => messageChunks('continued the task')],
      labels: ['cheap'],
    })
    send(harness.agent, 'Fix the abort path in FetchBodyUtility.ts.')
    await harness.agent.whenIdle()

    // The task is still a claimed message at this boundary; it must reach the
    // executor through the handoff rather than disappear with the parent step.
    expect(harness.childPrompts[0]).toContain('Fix the abort path in FetchBodyUtility.ts.')
    const start = harness.delegationAudit().find(line => line['kind'] === 'delegation/start')
    const context = start?.['context'] as Record<string, unknown> | undefined
    expect(context?.['taskIncluded'] === true || (context?.['conversationIncluded'] as number) > 0).toBe(true)
  })

  it('keeps a failing check’s edits and hands them to the parent without a quality gate', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [
        () => messageChunks('writing the fix', {
          id: 'w1', name: 'write', args: { file_path: 'fix.ts', content: 'cheap body\n' },
        }),
        () => messageChunks('running the check', { id: 'c1', name: 'check', args: {} }),
        () => messageChunks('stopping with the check failing'),
      ],
      labels: ['cheap'],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    // The failed check neither rolls the file back nor hides it.
    expect(readFileSync(join(harness.workspace, 'fix.ts'), 'utf8')).toBe('cheap body\n')
    const message = settlements(harness.agent)
    expect(message).toHaveLength(1)
    expect(message[0]).toContain('执行者交回（cheap 段')
    expect(message[0]).toContain('改动文件：fix.ts')
    expect(message[0]).toContain('+1 / −0 行')
    expect(message[0]).toContain('check → failed')
    expect(message[0]).toContain('2 tests failed')
    expect(message[0]).not.toContain('已回滚')
    // The parent's own request carries the handed-back scene: paths, the
    // measured diff, the executor's tool result, and its unverified statement.
    expect(requestText(harness.parentAdapter.requests[0]!)).toContain('fix.ts')
    expect(requestText(harness.parentAdapter.requests[0]!)).toContain('wrote fix.ts')
    expect(requestText(harness.parentAdapter.requests[0]!)).toContain('未经验证')
    expect(harness.executionAudit().find(line => line['kind'] === 'execution/cheap')?.['settlementKind'])
      .toBe('continued_workspace')
  })

  it('keeps a partially written workspace when the request budget stops the run', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [
        () => messageChunks('writing half', {
          id: 'w1', name: 'write', args: { file_path: 'half.ts', content: 'partial body\n' },
        }),
        () => messageChunks('still working'),
      ],
      labels: ['cheap'],
      maxRequests: 2,
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(readFileSync(join(harness.workspace, 'half.ts'), 'utf8')).toBe('partial body\n')
    const message = settlements(harness.agent)
    expect(message).toHaveLength(1)
    expect(message[0]).toContain('停止：request_budget（预算上限）')
    expect(message[0]).toContain('现场已保留')
    expect(message[0]).toContain('改动文件：half.ts')
    // No report request was reserved or spent: exactly the two scripted requests.
    expect(harness.childAdapter.requests).toHaveLength(2)
    expect(harness.delegationAudit().some(line => line['kind'] === 'delegation/wrap-up')).toBe(false)
  })

  it('hands back tool evidence and edits even when the executor leaves no final answer', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [
        () => messageChunks('', {
          id: 'w1', name: 'write', args: { file_path: 'silent.ts', content: 'silent body\n' },
        }),
        () => messageChunks(''),
      ],
      labels: ['cheap'],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(readFileSync(join(harness.workspace, 'silent.ts'), 'utf8')).toBe('silent body\n')
    const message = settlements(harness.agent)
    expect(message).toHaveLength(1)
    expect(message[0]).toContain('执行者没有留下最终答复。')
    expect(message[0]).toContain('工具调用与实际结果')
    expect(message[0]).toContain('write silent.ts → completed')
    expect(message[0]).toContain('wrote silent.ts')
    expect(message[0]).toContain('改动文件：silent.ts')
  })

  it('runs to the budget without a tool-less report phase or a report retry', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [
        () => messageChunks('reading', { id: 'r1', name: 'read', args: { file_path: 'notes.txt' } }),
        () => messageChunks('done'),
      ],
      labels: ['cheap'],
      maxRequests: 4,
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.childAdapter.requests).toHaveLength(2)
    for (const request of harness.childAdapter.requests) {
      expect(request.tools === undefined ? [] : request.tools.length).toBeGreaterThan(0)
      expect(requestText(request)).not.toContain('final report request')
      expect(requestText(request)).not.toContain('Every tool is now unavailable')
    }
    const settled = harness.delegationAudit().find(line => line['kind'] === 'delegation/continued_workspace')
    expect(settled?.['wrapUp']).toBeUndefined()
    expect(settlements(harness.agent)[0]).not.toContain('收尾')
  })

  it('carries the parent read result and the parent task into the continuation, not into the Decision state', async () => {
    const harness = await setup({
      parentScript: [
        () => messageChunks('checking notes', { id: 'p1', name: 'read', args: { file_path: 'notes.txt' } }),
        () => messageChunks('done'),
      ],
      childScript: [() => messageChunks('confirmed the abort branch')],
      labels: ['strong', 'cheap'],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.childPrompts).toHaveLength(1)
    expect(harness.childPrompts[0]).toContain('alpha body')
    expect(harness.childPrompts[0]).toContain('notes.txt')
    expect(harness.childPrompts[0]).toContain('Fix the fetch body issue.')
    expect(harness.childPrompts[0]).toContain('## Parent conversation')
    expect(harness.childPrompts[0]).toContain('Workspace paths already changed')
    // The Decision state stays minimal: neither the task nor the read body enters it.
    for (const request of harness.server.requests) {
      const state = JSON.stringify(request.body['state'])
      expect(state).not.toContain('alpha body')
      expect(state).not.toContain('Fix the fetch body issue.')
    }
    const firstState = decisionState(harness.server)
    expect(Object.keys(firstState).sort()).toEqual(['current_executor', 'recent_reasoning', 'tools'])
  })

  it('resumes the parent only after the child writer stopped, then lets it read the new work', async () => {
    const harness = await setup({
      parentScript: [
        () => messageChunks('reading the fix', { id: 'p1', name: 'read', args: { file_path: 'fix.ts' } }),
        () => messageChunks('the fix is usable'),
      ],
      childScript: [
        () => messageChunks('writing', {
          id: 'w1', name: 'write', args: { file_path: 'fix.ts', content: 'cheap body\n' },
        }),
        () => messageChunks('wrote fix.ts'),
      ],
      labels: ['cheap'],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    const disposeAt = harness.order.indexOf('child-dispose')
    const parentRequestAt = harness.order.indexOf('parent-request')
    expect(disposeAt).toBeGreaterThanOrEqual(0)
    expect(parentRequestAt).toBeGreaterThan(disposeAt)
    // The parent's second request contains the file the cheap executor wrote.
    expect(requestText(harness.parentAdapter.requests[1]!)).toContain('cheap body')
    // One delivery only: the settlement is one message in the parent's history.
    expect(settlements(harness.agent)).toHaveLength(1)
    const lastParentRequest = harness.parentAdapter.requests.at(-1)!
    expect(requestText(lastParentRequest).split('执行者交回（cheap 段').length - 1).toBe(1)
    // The child inherited the parent tools but stayed private and depth-limited.
    const spec = harness.activationSpecs[0]!
    expect(spec['privateFromParent']).toBe(true)
    expect(spec['maxDepth']).toBe(1)
    expect(spec['delivery']).toBe('caller')
    expect(spec['agentOptions']).toMatchObject({ provider: CHEAP_PROVIDER, model: CHEAP_MODEL })
  })

  it('states the stop the host applied and never claims more than the facts', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [() => messageChunks('one fact')],
      labels: ['cheap'],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    const message = settlements(harness.agent)[0]!
    expect(message).toContain('停止：completed（自身完成）')
    expect(message).toContain('执行者陈述（原文，未经验证')
    expect(message).toContain('在途写入：子会话已停止')
    expect(message).toContain('宿主没有另行运行验收命令')
    expect(message).not.toContain('verified')
    expect(message).not.toContain('完成整题')
  })
})

describe('shared-workspace configuration', () => {
  /** A complete routing configuration with the shared continuation selected. */
  function baseConfig(
    delegation: Partial<DecisionDelegationConfig> = {},
    execution: unknown = { mode: 'apply', maxDecisionsPerTask: 10, trigger: 'pre_generation' },
  ): DecisionRoutingConfig {
    const section = execution as DecisionExecutionConfig | undefined
    return {
      enabled: true,
      mode: 'apply',
      stages: { taskStart: false, agentLoop: false },
      decision: {
        provider: 'alibaba',
        model: 'decision-model-preview',
        endpoint: 'https://example.invalid/compatible-mode/v1/systemone',
        apiKeyEnv: KEY_ENV,
        timeoutMs: 500,
      },
      effortSelection: 'off',
      modelSwitch: 'off',
      maxStateBytes: 4_096,
      maxToolSummaryBytes: 512,
      delegation: {
        mode: 'apply',
        continuation: 'shared_workspace',
        provider: 'spawn',
        candidates: [{ id: 'small', provider: CHEAP_PROVIDER, model: CHEAP_MODEL }],
        ...delegation,
      },
      ...section === undefined ? {} : { execution: section },
    }
  }

  it('defaults to the legacy continuation when the field is absent', () => {
    const config = baseConfig()
    const delegation = config.delegation
    if (delegation === undefined) throw new Error('test configuration has no delegation section')
    const { continuation, ...withoutContinuation } = delegation
    expect(continuation).toBe('shared_workspace')
    const resolved = resolveConfig({ ...config, delegation: withoutContinuation })
    expect(resolved.delegation?.continuation).toBe('legacy')
  })

  it('rejects a reserved report budget in the shared continuation', () => {
    const config = baseConfig({ wrapUp: { reserveRequests: 1 } })
    expect(() => resolveConfig(config)).toThrow(/shared_workspace reserves no report request/u)
  })

  it('rejects the legacy tool-dispatch trigger for the shared continuation', () => {
    const config = baseConfig({}, { mode: 'apply', maxDecisionsPerTask: 10, trigger: 'tool_batch' })
    expect(() => resolveConfig(config)).toThrow(/runs before generation/u)
  })

  it('rejects a label that names the configured executor', () => {
    const config = baseConfig({}, {
      mode: 'apply',
      maxDecisionsPerTask: 10,
      labels: { cheap: `use ${CHEAP_MODEL} here` },
    })
    expect(() => resolveConfig(config)).toThrow(/must not name the configured executor/u)
  })
})
