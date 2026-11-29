/**
 * Reserved final-report integration: a real cheap Agent runs tool work, the
 * host ends the work phase at the planned request, hides every tool, asks for
 * one report from the child's own history, and settles that report once.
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
import { startDecisionServer, type DecisionTestServer } from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_WRAP_UP_TEST_KEY'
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

/** A scripted adapter that pops one response per request and records it. */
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

/** Wait until one condition holds, or fail after the deadline. */
async function waitUntil(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached')
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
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
  readonly childAgents: Agent[]
  readonly childCount: () => number
  readonly executionAudit: () => Record<string, unknown>[]
}

/** Boot the real loop with a parent adapter and a real cheap child Agent per activation. */
async function setup(options: {
  readonly parentScript: ((options: GenerateOptions) => StreamChunk[])[]
  readonly childScript: ((options: GenerateOptions) => StreamChunk[])[]
  readonly labels: readonly string[]
  /** Never settle the activation: the host's own deadline or the parent cancel must end the wait. */
  readonly hang?: boolean
  readonly delegation?: Partial<{
    maxRequests: number
    maxTokens: number
    maxRequestsPerTask: number
    maxTokensPerTask: number
    timeoutMs: number
    wrapUp: { reserveRequests?: number; reserveTokens?: number; reserveMs?: number }
  }>
}): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), 'decision-routing-wrap-up-'))
  activeDir = workspace
  const auditDir = mkdtempSync(join(tmpdir(), 'decision-routing-wrap-up-audit-'))
  activeAuditDir = auditDir
  writeFileSync(join(workspace, 'notes.txt'), 'alpha body\n')
  const parentAdapter = new ScriptedAdapter(options.parentScript)
  const childAdapter = new ScriptedAdapter(options.childScript)
  const childPrompts: string[] = []
  const childAgents: Agent[] = []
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
          request_id: 'wrap-up-child',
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
        request_id: `wrap-up-${String(replies)}`,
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
      if (options.hang === true) {
        return {
          childId: 'hanging-child',
          result: new Promise<never>(() => {}),
          dispose: async () => {},
        }
      }
      const childId = `cheap-child-${String(children)}`
      const prompt = spec['prompt'] as readonly ContentBlock[]
      childPrompts.push(prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'))
      const child = await ctx.agentLoop.create(
        brandString<SessionId>(childId),
        { provider: CHEAP_PROVIDER, model: CHEAP_MODEL },
        { cwd: spec['cwd'] as string },
      )
      const result = (async () => {
        child.followup(createUserMessage({ content: prompt, source: { kind: 'user' } }))
        childAgents.push(child)
        await child.whenIdle()
        const end = child.session.snapshotEvents().findLast(event => event.type === 'turn/end')
        const reason = end?.type === 'turn/end' ? end.data.reason : undefined
        if (reason?.kind === 'error') throw new Error('cheap child failed')
        const text = lastAssistantText(child)
        return {
          output: text === '' ? [] : [{ type: 'text' as const, text }],
          stopReason: 'completed',
        }
      })()
      return {
        childId,
        result,
        dispose: async () => {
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
      provider: 'spawn',
      timeoutMs: options.delegation?.timeoutMs ?? 60_000,
      acceptanceTimeoutMs: 5_000,
      ...options.delegation?.maxRequests === undefined ? {} : { maxRequests: options.delegation.maxRequests },
      ...options.delegation?.maxTokens === undefined ? {} : { maxTokens: options.delegation.maxTokens },
      ...options.delegation?.maxRequestsPerTask === undefined ? {} : { maxRequestsPerTask: options.delegation.maxRequestsPerTask },
      ...options.delegation?.maxTokensPerTask === undefined ? {} : { maxTokensPerTask: options.delegation.maxTokensPerTask },
      ...options.delegation?.wrapUp === undefined ? {} : { wrapUp: options.delegation.wrapUp },
      artifactDir: join(auditDir, 'segments'),
      auditPath: join(auditDir, 'delegation-audit.jsonl'),
      candidates: [{ id: 'small', provider: CHEAP_PROVIDER, model: CHEAP_MODEL }],
    },
    execution: { mode: 'apply', maxDecisionsPerTask: 12, auditPath: executionAuditPath },
  })
  const agent = await ctx.agentLoop.create(
    brandString<SessionId>('wrap-up-parent'),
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
    childAgents,
    childCount: () => children,
    executionAudit: () => auditLines(executionAuditPath),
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

describe('reserved final report', () => {
  it('settles the work batch, hides every tool, and delivers one report', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [
        () => messageChunks('reading notes', { id: 'r1', name: 'read', args: { file_path: 'notes.txt' } }),
        () => messageChunks('reading notes again', { id: 'r2', name: 'read', args: { file_path: 'notes.txt' } }),
        () => messageChunks('reading notes once more', { id: 'r3', name: 'read', args: { file_path: 'notes.txt' } }),
        () => messageChunks('report: notes.txt contains alpha body'),
      ],
      labels: ['cheap'],
      delegation: { maxRequests: 4, wrapUp: { reserveRequests: 1, reserveTokens: 10_000, reserveMs: 5_000 }, timeoutMs: 20_000 },
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    // Three work requests, then the reserved report; the report request carries
    // no tools at all.
    expect(harness.childAdapter.requests).toHaveLength(4)
    expect(harness.childAdapter.requests[3]?.tools ?? []).toEqual([])
    expect(requestText(harness.childAdapter.requests[3]!)).toContain('The host ended the work phase')
    expect(requestText(harness.childAdapter.requests[3]!)).toContain('Every tool is now unavailable')
    expect(requestText(harness.childAdapter.requests[3]!)).toContain('model request left')
    expect(requestText(harness.childAdapter.requests[3]!)).toContain('This is the final report request')
    expect(requestText(harness.childAdapter.requests[3]!)).toContain('headroom for this report')

    const message = settlements(harness.agent)
    expect(message).toHaveLength(1)
    expect(message[0]).toContain('委派结算：read_only_completed')
    expect(message[0]).toContain('小模型收尾报告')
    expect(message[0]).toContain('report: notes.txt contains alpha body')
    expect(message[0]).toContain('收尾：已进入，原因 request_budget，收尾报告已完成')
    expect(message[0]).toContain('收尾阶段 1 请求')
    expect(requestText(harness.parentAdapter.requests[0]!)).toContain('report: notes.txt contains alpha body')

    const cheap = harness.executionAudit().find(line => line['kind'] === 'execution/cheap')
    expect(cheap?.['settlementKind']).toBe('read_only_completed')
    expect(cheap?.['wrapUp']).toMatchObject({ entered: true, completed: true, reason: 'request_budget' })
    expect(auditLines(harness.delegationAuditPath).filter(line => line['kind'] === 'delegation/wrap-up'))
      .toHaveLength(1)
  })

  it('hands the parent read result to the next cheap segment without putting it in the Decision state', async () => {
    const harness = await setup({
      parentScript: [
        () => messageChunks('checking notes', { id: 'p1', name: 'read', args: { file_path: 'notes.txt' } }),
        () => messageChunks('done'),
      ],
      childScript: [() => messageChunks('report: the parent already read notes.txt')],
      labels: ['strong', 'cheap'],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.childPrompts).toHaveLength(1)
    expect(harness.childPrompts[0]).toContain('alpha body')
    expect(harness.childPrompts[0]).toContain('notes.txt')
    // The Decision state stays minimal: the read body never enters it.
    for (const request of harness.server.requests) {
      expect(JSON.stringify(request.body['state'])).not.toContain('alpha body')
    }
    const message = settlements(harness.agent)
    expect(message).toHaveLength(1)
    expect(message[0]).toContain('交接上下文')
    expect(message[0]).toContain('父模型工具结果 1/1 条')
  })

  it('passes the first segment answer into the second segment context', async () => {
    const harness = await setup({
      parentScript: [
        () => messageChunks('continue', { id: 'p1', name: 'read', args: { file_path: 'notes.txt' } }),
        () => messageChunks('done'),
      ],
      childScript: [
        () => messageChunks('finding: the abort branch lives in FetchBodyUtility.ts'),
        () => messageChunks('report two: confirmed the finding'),
      ],
      labels: ['cheap', 'cheap'],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.childCount()).toBe(2)
    expect(harness.childPrompts[1]).toContain('finding: the abort branch lives in FetchBodyUtility.ts')
    expect(harness.childPrompts[1]).toContain('Earlier cheap deliveries')
    expect(settlements(harness.agent)).toHaveLength(2)
  })

  it('does not deliver a failed wrap-up as a conclusion', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [
        () => messageChunks('still investigating', { id: 'r1', name: 'read', args: { file_path: 'notes.txt' } }),
        () => messageChunks('still investigating', { id: 'r2', name: 'read', args: { file_path: 'notes.txt' } }),
        () => messageChunks('still investigating', { id: 'r3', name: 'read', args: { file_path: 'notes.txt' } }),
        () => { throw new Error('the report request failed') },
      ],
      labels: ['cheap'],
      delegation: { maxRequests: 4, wrapUp: { reserveRequests: 1, reserveTokens: 10_000, reserveMs: 5_000 }, timeoutMs: 20_000 },
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    const message = settlements(harness.agent)
    expect(message).toHaveLength(1)
    expect(message[0]).toContain('委派结算：no_change')
    expect(message[0]).toContain('最后可见文本（宿主在收尾前停止，未形成最终结论）')
    expect(message[0]).toContain('收尾请求没有形成最终答复')
    expect(message[0]).not.toContain('小模型收尾报告')
  })

  it('honors the hard request limit after a wrap-up instead of granting more work', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [
        () => messageChunks('work one', { id: 'r1', name: 'read', args: { file_path: 'notes.txt', offset: 1 } }),
        () => messageChunks('work two', { id: 'r2', name: 'read', args: { file_path: 'notes.txt', offset: 2 } }),
        () => messageChunks('work three', { id: 'r3', name: 'read', args: { file_path: 'notes.txt', offset: 3 } }),
        () => messageChunks('work four', { id: 'r4', name: 'read', args: { file_path: 'notes.txt', offset: 4 } }),
        // The report request tries one more tool; the host must stop at the
        // segment total instead of granting another request.
        () => messageChunks('attempt', { id: 'r5', name: 'read', args: { file_path: 'notes.txt', offset: 5 } }),
        () => messageChunks('late report'),
      ],
      labels: ['cheap'],
      delegation: {
        maxRequests: 5,
        wrapUp: { reserveRequests: 1, reserveTokens: 1_000, reserveMs: 5_000 },
        timeoutMs: 20_000,
      },
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    const message = settlements(harness.agent)
    expect(harness.childAdapter.requests).toHaveLength(5)
    expect(message).toHaveLength(1)
    expect(message[0]).toContain('停止：request_budget（预算上限）')
  })

  it('returns a cancellation without spending a report request', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [],
      labels: ['cheap'],
      hang: true,
      delegation: { maxRequests: 4, timeoutMs: 20_000 },
    })
    send(harness.agent)
    // Wait until the activation is published, then cancel the parent turn.
    await waitUntil(() => auditLines(harness.delegationAuditPath).some(line => line['kind'] === 'delegation/start'))
    harness.agent.cancel({ kind: 'user' })
    await harness.agent.whenIdle()

    const message = settlements(harness.agent)
    // A cancelled parent turn delivers no settlement message; the audit still
    // records the real stop instead of inventing a report.
    expect(message).toHaveLength(0)
    const settled = auditLines(harness.delegationAuditPath)
      .filter(line => String(line['kind']).startsWith('delegation/'))
      .find(line => line['stop'] !== undefined)
    expect(settled?.['stop']).toMatchObject({ class: 'cancelled', reason: 'cancelled' })
  })

  it('falls back from a hard host timeout with the real stop reason', async () => {
    const harness = await setup({
      parentScript: [() => messageChunks('done')],
      childScript: [],
      labels: ['cheap'],
      hang: true,
      delegation: { maxRequests: 4, timeoutMs: 400, wrapUp: { reserveRequests: 1, reserveTokens: 10_000, reserveMs: 100 } },
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    const message = settlements(harness.agent)
    expect(message).toHaveLength(1)
    expect(message[0]).toContain('停止：host_timeout（超时）')
    expect(message[0]).toContain('没有形成任何结论')
  })
})
