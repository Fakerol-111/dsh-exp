/**
 * Shared-workspace continuation: the parent suspends at the pre-generation
 * boundary, a real cheap Agent continues the same task in the same workspace
 * with the parent's conversation and settled tool results, and the host hands
 * the workspace back as recorded facts without a quality gate or a report
 * request.
 */

import { afterEach, describe, expect, it } from 'vitest'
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
} from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as plugin from '../src/index.ts'
import { resolveConfig, type DecisionRoutingConfig } from '../src/config.ts'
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

/** A scripted response that waits for its abort signal before failing, like a stalled provider. */
const HANG = Symbol('hang')

/** One scripted entry; a function returns the chunks for that request. */
type ScriptEntry = ((options: GenerateOptions) => StreamChunk[]) | typeof HANG

/** One failed provider response with a terminal error finish. */
function failureChunks(): StreamChunk[] {
  return [{
    type: 'finish',
    reason: {
      kind: 'error',
      failure: { code: 'FIXTURE_FAILURE', message: 'fixture summary failure' },
    },
  }]
}

/** One successful text response without a usage chunk, so its usage stays unknown. */
function textChunksWithoutUsage(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Every handoff-summary audit line, oldest first. */
function summaryAudits(harness: Harness): Record<string, unknown>[] {
  return harness.executionAudit().filter(line => line['kind'] === 'execution/handoff-summary')
}

/** A scripted adapter that pops one response per request and records the order. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(
    private readonly script: ScriptEntry[],
    private readonly onRequest: (options: GenerateOptions) => void = () => {},
  ) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    this.onRequest(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('scripted adapter exhausted')
    if (entry === HANG) {
      await new Promise<void>((resolve) => {
        options.signal?.addEventListener('abort', () => { resolve() }, { once: true })
      })
      throw new Error('aborted while waiting')
    }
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
  readonly parentScript: ScriptEntry[]
  readonly childScript: ScriptEntry[]
  readonly labels: readonly string[]
  readonly maxRequests?: number
  readonly maxTokens?: number
  readonly maxPerTask?: number
  readonly handoffSummary?: { readonly enabled: boolean; readonly timeoutMs: number }
  /** Omit the field so the shared-continuation default applies. */
  readonly defaultHandoffSummary?: boolean
}): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), 'decision-routing-continuation-'))
  activeDir = workspace
  const auditDir = mkdtempSync(join(tmpdir(), 'decision-routing-continuation-audit-'))
  activeAuditDir = auditDir
  writeFileSync(join(workspace, 'notes.txt'), 'alpha body\n')
  const order: string[] = []
  const parentAdapter = new ScriptedAdapter(options.parentScript, () => { order.push('parent-request') })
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
  const handoffSummary = options.handoffSummary
    ?? (options.defaultHandoffSummary === true ? undefined : { enabled: false, timeoutMs: 2_000 })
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
      maxPerTask: options.maxPerTask ?? 1,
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
      ...handoffSummary === undefined ? {} : { handoffSummary },
      artifactDir: join(auditDir, 'segments'),
      auditPath: join(auditDir, 'delegation-audit.jsonl'),
      candidates: [{ id: 'small', provider: CHEAP_PROVIDER, model: CHEAP_MODEL }],
    },
    execution: { mode: 'apply', maxDecisionsPerTask: 12, auditPath: executionAuditPath },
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

describe('optional handoff note', () => {
  const TASK = 'Fix the abort path in FetchBodyUtility.ts and keep the retry behavior.'
  const SUMMARY = '接着处理 `src/fetch.ts` 的 abort 分支：先在入口补上状态判断，再运行现有检查确认不会吞掉错误。'

  it('leaves the original flow unchanged when explicitly disabled', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [() => messageChunks('continued')],
      labels: ['cheap'],
      handoffSummary: { enabled: false, timeoutMs: 2_000 },
    })
    send(harness.agent, TASK)
    await harness.agent.whenIdle()

    expect(harness.childAdapter.requests).toHaveLength(1)
    expect(harness.childPrompts).toHaveLength(1)
    expect(harness.childPrompts[0]).not.toContain('本次接续工作')
    expect(summaryAudits(harness)).toHaveLength(0)
  })

  it('asks for a note by default on the shared continuation', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [
        () => messageChunks(SUMMARY),
        () => messageChunks('continued the default note'),
      ],
      labels: ['cheap'],
      defaultHandoffSummary: true,
    })
    send(harness.agent, TASK)
    await harness.agent.whenIdle()

    expect(summaryAudits(harness)).toHaveLength(1)
    expect(summaryAudits(harness)[0]?.['output']).toBe(SUMMARY)
    expect(harness.childPrompts[0]).toContain(SUMMARY)
  })

  it('does not ask for a note when the Decision selects strong', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [],
      labels: ['strong'],
      handoffSummary: { enabled: true, timeoutMs: 2_000 },
    })
    send(harness.agent, TASK)
    await harness.agent.whenIdle()

    expect(harness.parentAdapter.requests).toHaveLength(1)
    expect(harness.childAdapter.requests).toHaveLength(0)
    expect(harness.activationSpecs).toHaveLength(0)
    expect(summaryAudits(harness)).toHaveLength(0)
  })

  it('asks the configured cheap model once without tools and delivers its text verbatim', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [
        () => messageChunks(SUMMARY),
        () => messageChunks('continued the local work'),
      ],
      labels: ['cheap'],
      handoffSummary: { enabled: true, timeoutMs: 2_000 },
    })
    send(harness.agent, TASK)
    await harness.agent.whenIdle()

    // The first cheap-route request is the note; it declares no tools.
    const noteRequest = harness.childAdapter.requests[0]!
    expect(noteRequest.provider).toBe(CHEAP_PROVIDER)
    expect(noteRequest.model).toBe(CHEAP_MODEL)
    expect(noteRequest.tools ?? []).toEqual([])
    const noteInput = requestText(noteRequest)
    expect(noteInput).toContain(TASK)
    const state = harness.server.requests[0]!.body['state'] as Record<string, unknown>
    expect(noteInput).toContain(JSON.stringify(state, null, 2))
    expect(Object.keys(state).sort()).toEqual(['current_executor', 'recent_reasoning', 'tools'])

    const audit = summaryAudits(harness)[0]!
    expect(audit['input']).toBe(noteInput)
    expect(audit['output']).toBe(SUMMARY)
    expect(audit['taskSource']).toBe('claimed')
    expect(audit['followUps']).toBe(0)
    expect(audit['usageStatus']).toBe('reported')
    expect(audit['usage']).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(audit['tokens']).toBe(15)

    // The note is the first section, the original task is background, and the
    // concrete context follows. The generic "continue the original task" goal is gone.
    const brief = harness.childPrompts[0]!
    expect(brief).toContain(SUMMARY)
    expect(brief.indexOf('本次接续工作：')).toBeLessThan(brief.indexOf('原始任务背景与约束：'))
    expect(brief.indexOf('原始任务背景与约束：')).toBeLessThan(brief.indexOf('已有执行上下文：'))
    expect(brief).toContain('本次只推进“本次接续工作”中说明的一项工作')
    expect(brief).toContain('由任务整理模型根据原始任务与当前现场生成，未经验证')
    expect(brief).not.toContain('Continue the original task from the existing workspace state')
    // The actual child request carries the same text, not a path to a package.
    expect(requestText(harness.childAdapter.requests[1]!)).toContain(SUMMARY)

    // The note's usage is recorded apart from the executor's work and added to the total.
    const cheap = harness.executionAudit().find(line => line['kind'] === 'execution/cheap')!
    const account = cheap['usageAccount'] as Record<string, Record<string, unknown>>
    expect(account['handoffSummary']?.['tokens']).toBe(15)
    expect(account['executor']?.['tokens']).toBe(15)
    expect(account['combined']?.['tokens']).toBe(30)
    expect(cheap['handoffSummary']).toMatchObject({ delivered: SUMMARY, outputChars: SUMMARY.length })
  })

  it('does not treat a later host settlement message as the original task', async () => {
    const harness = await setup({
      parentScript: [
        () => messageChunks('reading the note', {
          id: 'p1', name: 'read', args: { file_path: 'notes.txt' },
        }),
        () => messageChunks('done'),
      ],
      childScript: [
        () => messageChunks('first note'),
        () => messageChunks('first child done'),
        () => messageChunks('second note'),
        () => messageChunks('second child done'),
      ],
      labels: ['cheap', 'cheap'],
      maxPerTask: 2,
      handoffSummary: { enabled: true, timeoutMs: 2_000 },
    })
    send(harness.agent, TASK)
    await harness.agent.whenIdle()

    const notes = summaryAudits(harness)
    expect(notes).toHaveLength(2)
    expect(notes[1]?.['taskSource']).toBe('session')
    expect(notes[1]?.['input']).toContain(TASK)
    expect(notes[1]?.['input']).not.toContain('执行者交回（cheap 段')
    expect(notes[1]?.['followUps']).toBe(0)
  })

  it('keeps every later boundary routable after one note failure', async () => {
    const harness = await setup({
      parentScript: [
        () => messageChunks('reading', {
          id: 'p1', name: 'read', args: { file_path: 'notes.txt' },
        }),
        () => messageChunks('done'),
      ],
      childScript: [
        failureChunks,
        () => messageChunks(SUMMARY),
        () => messageChunks('continued after the failed note'),
      ],
      labels: ['cheap', 'cheap'],
      handoffSummary: { enabled: true, timeoutMs: 2_000 },
    })
    send(harness.agent, TASK)
    await harness.agent.whenIdle()

    const notes = summaryAudits(harness)
    expect(notes).toHaveLength(2)
    expect(notes[0]?.['failure']).toBe('api_error')
    expect(notes[1]?.['failure']).toBeUndefined()
    expect(harness.activationSpecs).toHaveLength(1)
    expect(harness.executionAudit().filter(line => line['kind'] === 'execution/cheap')).toHaveLength(1)
  })

  it('falls back on an API failure without starting the cheap executor', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [failureChunks],
      labels: ['cheap'],
      handoffSummary: { enabled: true, timeoutMs: 2_000 },
    })
    send(harness.agent, TASK)
    await harness.agent.whenIdle()

    expect(harness.activationSpecs).toHaveLength(0)
    expect(harness.childPrompts).toHaveLength(0)
    expect(summaryAudits(harness)[0]?.['failure']).toBe('api_error')
    const fallback = harness.executionAudit().find(line => line['kind'] === 'execution/fallback')!
    expect(fallback['reason']).toBe('handoff_summary_api_error')
    expect(harness.executionAudit().some(line => line['kind'] === 'execution/cheap')).toBe(false)
    expect(harness.parentAdapter.requests).toHaveLength(1)
  })

  it.each([
    ['empty output', () => messageChunks(''), 'empty_output', 2_000],
    ['a refusal', () => messageChunks('目前无法确定交接任务：现场只有一次仓库状态检查。'),
      'no_determinable_work', 2_000],
    ['timeout', HANG, 'timeout', 50],
  ] as const)('falls back on %s and keeps the parent working', async (_name, entry, reason, timeoutMs) => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [entry],
      labels: ['cheap'],
      handoffSummary: { enabled: true, timeoutMs },
    })
    send(harness.agent, TASK)
    await harness.agent.whenIdle()

    expect(summaryAudits(harness)[0]?.['failure']).toBe(reason)
    expect(harness.activationSpecs).toHaveLength(0)
    const fallback = harness.executionAudit().find(line => line['kind'] === 'execution/fallback')!
    expect(fallback['reason']).toBe(`handoff_summary_${reason}`)
    expect(harness.parentAdapter.requests).toHaveLength(1)
  })

  it('marks unknown note usage as unknown instead of zero', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [
        () => textChunksWithoutUsage(SUMMARY),
        () => messageChunks('continued'),
      ],
      labels: ['cheap'],
      handoffSummary: { enabled: true, timeoutMs: 2_000 },
    })
    send(harness.agent, TASK)
    await harness.agent.whenIdle()

    const note = summaryAudits(harness)[0]!
    expect(note['usageStatus']).toBe('missing')
    expect(note['usage']).toBeUndefined()
    expect(note['tokens']).toBeUndefined()
    const cheap = harness.executionAudit().find(line => line['kind'] === 'execution/cheap')!
    const account = cheap['usageAccount'] as Record<string, unknown>
    expect(account['tokensComplete']).toBe(false)
    const summaryUsage = account['handoffSummary'] as Record<string, unknown>
    expect(summaryUsage['unknownUsageRequests']).toBe(1)
    expect(summaryUsage['tokens']).toBeUndefined()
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

  it('defaults the handoff note on for the shared continuation', () => {
    const resolved = resolveConfig(baseConfig())
    expect(resolved.delegation?.handoffSummary).toEqual({ enabled: true, timeoutMs: 60_000 })
  })

  it('defaults the handoff note off for the legacy continuation', () => {
    const resolved = resolveConfig(baseConfig({ continuation: 'legacy' }))
    expect(resolved.delegation?.handoffSummary).toEqual({ enabled: false, timeoutMs: 60_000 })
  })

  it('accepts an explicit opt-out on the shared continuation', () => {
    const resolved = resolveConfig(baseConfig({ handoffSummary: { enabled: false } }))
    expect(resolved.delegation?.handoffSummary).toEqual({ enabled: false, timeoutMs: 60_000 })
  })

  it('requires the shared continuation when the handoff note is enabled', () => {
    const config = baseConfig({ continuation: 'legacy', handoffSummary: { enabled: true } })
    expect(() => resolveConfig(config)).toThrow(/requires delegation.continuation: shared_workspace/u)
  })

  it('rejects a non-positive handoff-note deadline', () => {
    const config = baseConfig({ handoffSummary: { enabled: true, timeoutMs: 0 } })
    expect(() => resolveConfig(config)).toThrow(/handoffSummary.timeoutMs must be a positive integer/u)
  })

  it('accepts the note on the shared continuation', () => {
    const resolved = resolveConfig(baseConfig({ handoffSummary: { enabled: true, timeoutMs: 500 } }))
    expect(resolved.delegation?.handoffSummary).toEqual({ enabled: true, timeoutMs: 500 })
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
