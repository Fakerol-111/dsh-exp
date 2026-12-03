/**
 * Pre-generation execution routing through the real Agent Loop.
 *
 * The host asks before the parent's next request, so a `cheap` answer runs the
 * executor before the parent generates anything for that step. The settlement
 * is the step's only delivery: one claimed user message, no agent messaging.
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
import SessionStore, { type SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as plugin from '../src/index.ts'
import type { DecisionExecutionConfig } from '../src/types.ts'
import { startDecisionServer, type DecisionReply, type DecisionTestServer } from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_PRE_STEP_TEST_KEY'
const PARENT_PROVIDER = 'mock'
const PARENT_MODEL = 'parent-model'
const CHEAP_PROVIDER = 'cheap-provider'
const CHEAP_MODEL = 'cheap-model'

interface ChildResult {
  readonly output: readonly ContentBlock[]
  readonly stopReason: string
  readonly diagnostic?: string
}

interface ChildState {
  readonly prompts: string[]
  readonly pending: PromiseWithResolvers<ChildResult>[]
  readonly waiters: (() => void)[]
  disposed: number
}

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly adapter: ScriptedAdapter
  readonly server: DecisionTestServer
  readonly workspace: string
  readonly child: ChildState
  readonly ran: string[]
  readonly executionAuditPath: string
  readonly executionAudit: () => Record<string, unknown>[]
}

let activeCtx: Context | undefined
let activeServer: DecisionTestServer | undefined
let activeDir: string | undefined

afterEach(async () => {
  Reflect.deleteProperty(process.env, KEY_ENV)
  await activeCtx?.fiber.dispose()
  activeCtx = undefined
  await activeServer?.close()
  activeServer = undefined
  if (activeDir !== undefined) rmSync(activeDir, { recursive: true, force: true })
  activeDir = undefined
})

/** Stream one assistant message with an optional leading block and tool calls. */
function messageChunks(
  text: string,
  calls: readonly { id: string; name: string; args: object }[] = [],
  lead: 'text' | 'reasoning' = 'text',
): StreamChunk[] {
  const chunks: StreamChunk[] = lead === 'text'
    ? [
      { type: 'block-start', index: 0, blockType: 'text' },
      ...Array.from(text, (char): StreamChunk => ({ type: 'text-delta', index: 0, text: char })),
      { type: 'block-end', index: 0, block: { type: 'text', text } },
    ]
    : [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      ...Array.from(text, (char): StreamChunk => ({ type: 'reasoning-delta', index: 0, text: char })),
      { type: 'block-end', index: 0, block: { type: 'reasoning', text } },
    ]
  calls.forEach((call, position) => {
    const index = position + 1
    const callId = brandString<ToolCallId>(call.id)
    const argumentsJson = JSON.stringify(call.args)
    chunks.push(
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id: callId, name: call.name, argumentsDelta: argumentsJson.slice(0, 5) },
      { type: 'tool-call-delta', index, id: callId, name: call.name, argumentsDelta: argumentsJson.slice(5) },
      { type: 'block-end', index, block: { type: 'tool-call', id: callId, name: call.name, arguments: argumentsJson } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    )
  })
  chunks.push({ type: 'finish', reason: { kind: 'stop' } })
  return chunks
}

/** An adapter that replays one scripted response per parent request. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: ((options: GenerateOptions) => StreamChunk[])[]) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('scripted adapter exhausted')
    for (const chunk of entry(options)) {
      if (options.signal?.aborted === true) throw new Error('aborted')
      yield chunk
    }
  }
}

/** Wait until the fixture started its `index`-th child. */
function waitForChild(child: ChildState, index = 0): Promise<void> {
  return new Promise<void>((resolve) => {
    const check = (): void => {
      if (child.pending.length > index) resolve()
      else child.waiters.push(check)
    }
    check()
  })
}

/** One native Decision reply carrying an execution-label answer. */
function labelReply(choice: string): DecisionReply {
  return {
    status: 200,
    body: {
      model: 'decision-model-preview',
      request_id: 'pre-step-fixture',
      answers: {
        execution: { type: 'choice', choice, confidence: 0.8, probabilities: { [choice]: 0.8 } },
      },
      usage: { input_tokens: 9 },
      latency_ms: 1,
    },
  }
}

/** Read every audit line one JSONL file holds. */
function auditLines(path: string): Record<string, unknown>[] {
  return existsSync(path)
    ? readFileSync(path, 'utf8').trim().split('\n').filter(line => line !== '')
      .map(line => JSON.parse(line) as Record<string, unknown>)
    : []
}

/** Boot the real Agent Loop, plugin, scripted parent, and fixture child runtime. */
async function setup(options: {
  readonly script: ((options: GenerateOptions) => StreamChunk[])[]
  readonly respond: (body: Record<string, unknown>) => DecisionReply | Promise<DecisionReply>
  readonly execution?: Partial<DecisionExecutionConfig>
  readonly delegationMaxPerTask?: number
}): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), 'decision-routing-pre-step-'))
  activeDir = workspace
  const child: ChildState = { prompts: [], pending: [], waiters: [], disposed: 0 }
  const ran: string[] = []
  const adapter = new ScriptedAdapter(options.script)
  const server = await startDecisionServer(options.respond)
  activeServer = server
  const decisionAuditPath = join(workspace, 'decision-audit.jsonl')
  const executionAuditPath = join(workspace, 'execution-audit.jsonl')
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
  ctx.llm.registerAdapter([PARENT_PROVIDER], adapter)
  ctx.provide('subagents', {
    startActivation: async (spec: Record<string, unknown>) => {
      const prompt = spec['prompt'] as readonly ContentBlock[]
      child.prompts.push(prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'))
      const resolver = Promise.withResolvers<ChildResult>()
      child.pending.push(resolver)
      for (const resume of child.waiters.splice(0)) resume()
      return {
        childId: `child-${String(child.pending.length)}`,
        result: resolver.promise,
        dispose: async () => { child.disposed += 1 },
      }
    },
  })
  const write = defineContentToolFixture({
    name: 'write',
    description: 'write a file',
    parameters: {
      file_path: { type: 'string', required: true },
      content: { type: 'string', required: true },
    },
    async execute(args) {
      ran.push('write')
      writeFileSync(join(workspace, ...args.file_path.split('/')), args.content)
      return [{ type: 'text', text: `wrote ${args.file_path}` }]
    },
  })
  const read = defineContentToolFixture({
    name: 'read',
    description: 'read a file',
    parameters: { file_path: { type: 'string', required: true } },
    async execute(args) {
      ran.push('read')
      return [{ type: 'text', text: readFileSync(join(workspace, ...args.file_path.split('/')), 'utf8') }]
    },
  })
  for (const tool of [write, read]) ctx.tools.register(tool)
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
      auditPath: decisionAuditPath,
    },
    effortSelection: 'off',
    modelSwitch: 'off',
    maxStateBytes: 8_192,
    maxToolSummaryBytes: 1_024,
    delegation: {
      mode: 'apply',
      provider: 'spawn',
      timeoutMs: 60_000,
      acceptanceTimeoutMs: 10_000,
      ...options.delegationMaxPerTask === undefined ? {} : { maxPerTask: options.delegationMaxPerTask },
      candidates: [{ id: 'small', provider: CHEAP_PROVIDER, model: CHEAP_MODEL }],
    },
    execution: {
      package: { enabled: false },
      mode: 'apply',
      maxDecisionsPerTask: 12,
      auditPath: executionAuditPath,
      ...options.execution,
    },
  })
  const agent = await ctx.agentLoop.create(
    brandString<SessionId>('pre-step-parent'),
    { provider: PARENT_PROVIDER, model: PARENT_MODEL },
    { cwd: workspace },
  )
  return {
    ctx,
    agent,
    adapter,
    server,
    workspace,
    child,
    ran,
    executionAuditPath,
    executionAudit: () => auditLines(executionAuditPath),
  }
}

/** Deliver one user turn. */
function send(agent: Agent, text = 'Fix the fetch body issue.'): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/** Every text block carried by one request, in order. */
function requestText(request: GenerateOptions): string {
  return request.messages.flatMap(message => message.content)
    .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

describe('pre-generation execution routing', () => {
  it('asks before the first parent request and runs cheap without a generated strong step', async () => {
    let replies = 0
    const harness = await setup({
      script: [() => messageChunks('done')],
      respond: () => {
        replies += 1
        return labelReply(replies === 1 ? 'cheap' : 'strong')
      },
    })
    send(harness.agent)
    await waitForChild(harness.child)

    // The Decision ran before the parent's first request: nothing strong was
    // generated for this step while the executor is working.
    expect(harness.server.requests).toHaveLength(1)
    expect(harness.adapter.requests).toHaveLength(0)

    writeFileSync(join(harness.workspace, 'notes.txt'), 'cheap\n')
    harness.child.pending[0]?.resolve({ output: [{ type: 'text', text: 'wrote notes.txt' }], stopReason: 'completed' })
    await harness.agent.whenIdle()

    // The parent resumed in the same Session and never generated the write call.
    expect(harness.ran).toEqual([])
    expect(readFileSync(join(harness.workspace, 'notes.txt'), 'utf8')).toBe('cheap\n')
    expect(harness.adapter.requests).toHaveLength(1)
    expect(requestText(harness.adapter.requests[0]!)).toContain('委派结算：partial_unverified')
    expect(requestText(harness.adapter.requests[0]!)).toContain('wrote notes.txt')
    expect(harness.executionAudit().find(line => line['kind'] === 'execution/cheap'))
      .toMatchObject({
        boundary: 'pre_generation',
        settlementKind: 'partial_unverified',
        stop: { class: 'completed', reason: 'completed' },
      })
  })

  it('sends the original parent request on a strong answer and starts no child', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('strong'),
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.child.pending).toHaveLength(0)
    expect(harness.ran).toEqual(['write'])
    expect(harness.adapter.requests).toHaveLength(2)
    expect(harness.executionAudit().filter(line => line['kind'] === 'execution/strong')
      .every(line => line['boundary'] === 'pre_generation')).toBe(true)
  })

  it('sends exactly three state facts and an empty pending list at the first boundary', async () => {
    const harness = await setup({
      script: [() => messageChunks('done')],
      respond: () => labelReply('strong'),
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    const state = harness.server.requests[0]?.body['state'] as Record<string, unknown>
    expect(Object.keys(state).sort()).toEqual(['current_executor', 'recent_reasoning', 'tools'])
    expect(state['current_executor']).toBe('strong')
    expect(state['recent_reasoning']).toBeNull()
    expect(state['tools']).toEqual({ recent: [], pending: [] })
    const serialized = JSON.stringify(harness.server.requests[0]?.body)
    expect(serialized).not.toMatch(/parent-model|parent-provider|cheap-model|cheap-provider|delegate:/u)
  })

  it('carries the latest completed reasoning and settled batch at the next boundary', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('The fetch utility owns the body read.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ], 'reasoning'),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('strong'),
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    const second = harness.server.requests[1]?.body['state'] as Record<string, unknown>
    expect(second['recent_reasoning']).toContain('The fetch utility owns the body read.')
    const tools = second['tools'] as { recent: Record<string, unknown>[]; pending: unknown[] }
    expect(tools.recent).toEqual([{ name: 'write', path: 'notes.txt', status: 'completed' }])
    expect(tools.pending).toEqual([])
  })

  it('delivers the cheap answer once, as the step message, and never through send_message', async () => {
    let replies = 0
    const harness = await setup({
      script: [() => messageChunks('done')],
      respond: () => {
        replies += 1
        return labelReply(replies === 1 ? 'cheap' : 'strong')
      },
    })
    send(harness.agent)
    await waitForChild(harness.child)
    harness.child.pending[0]?.resolve({
      output: [{ type: 'text', text: 'Read FetchBodyUtility.ts; the abort path never drains the stream.' }],
      stopReason: 'completed',
    })
    await harness.agent.whenIdle()

    const messages = harness.agent.session.snapshotEvents()
      .filter((event): event is Extract<SessionEvent, { type: 'user/message' }> => event.type === 'user/message')
      .filter(event => event.data.source.kind === 'decision-settlement')
    expect(messages).toHaveLength(1)
    expect(JSON.stringify(messages[0]?.data.content)).toContain('abort path never drains the stream')
    const sent = harness.agent.session.snapshotEvents()
      .filter(event => event.type === 'tool/call')
    expect(sent).toHaveLength(0)
  })

  it('stops asking after the configured cheap budget and keeps the parent working', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('step one', [
          { id: 'call-1', name: 'write', args: { file_path: 'one.txt', content: 'parent' } },
        ]),
        () => messageChunks('step two', [
          { id: 'call-2', name: 'write', args: { file_path: 'two.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('cheap'),
      delegationMaxPerTask: 1,
    })
    send(harness.agent)
    await waitForChild(harness.child)
    writeFileSync(join(harness.workspace, 'one.txt'), 'cheap\n')
    harness.child.pending[0]?.resolve({ output: [{ type: 'text', text: 'wrote one.txt' }], stopReason: 'completed' })
    await harness.agent.whenIdle()

    const suppressed = harness.executionAudit().filter(line => line['kind'] === 'execution/suppressed')
    expect(suppressed.some(line => line['reason'] === 'cheap_budget_exhausted')).toBe(true)
    expect(harness.server.requests).toHaveLength(1)
    // The second step ran on the parent route; the third response ended the turn.
    expect(harness.ran).toEqual(['write', 'write'])
  })

  it('reports an interrupted read-only segment as no_change with its stop reason', async () => {
    let replies = 0
    const harness = await setup({
      script: [() => messageChunks('done')],
      respond: () => {
        replies += 1
        return labelReply(replies === 1 ? 'cheap' : 'strong')
      },
    })
    send(harness.agent)
    await waitForChild(harness.child)
    harness.child.pending[0]?.resolve({ output: [], stopReason: 'max-tokens' })
    await harness.agent.whenIdle()

    const text = requestText(harness.adapter.requests[0]!)
    expect(text).toContain('委派结算：no_change')
    expect(text).toContain('停止：max-tokens（预算上限）')
    expect(text).toContain('没有可用的答复')
    expect(text).toContain('没有形成任何结论')
  })
})
