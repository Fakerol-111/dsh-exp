/**
 * Independent pre-generation routing across consecutive cheap segments.
 *
 * Every normal pre-generation boundary asks the Decision again with the facts
 * the current workspace produced. A cheap segment that failed, changed no file,
 * or ended without an answer is not a reason to stop asking: the next boundary
 * is a new judgment. A spent task-run allowance and a native `strong` answer are
 * recorded separately, and the parent Agent, Session, provider, and model stay
 * unchanged across every handover.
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
import type { DecisionDelegationConfig, DecisionExecutionConfig } from '../src/types.ts'
import { startDecisionServer, type DecisionTestServer } from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_INDEPENDENT_TEST_KEY'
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

/** One scripted assistant response with optional text and one tool call. */
function messageChunks(
  text: string,
  call?: { id: string; name: string; args: object },
): StreamChunk[] {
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

/** One provider request that reports its usage and then fails. */
function failedAttemptChunks(): StreamChunk[] {
  return [
    { type: 'usage', usage: { inputTokens: 120_000, outputTokens: 1_000 } },
    {
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'provider output was cut', code: 'MALFORMED_RESPONSE' } },
    },
  ]
}

/** A scripted adapter that pops one response per request and records the order. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(
    private readonly script: ((options: GenerateOptions) => StreamChunk[])[],
    private readonly onRequest: (options: GenerateOptions) => void = () => {},
  ) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    this.onRequest(options)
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
  readonly workspace: string
  readonly server: DecisionTestServer
  readonly delegationAuditPath: string
  readonly decisionAuditPath: string
  readonly childPrompts: string[]
  readonly order: string[]
  readonly executionAudit: () => Record<string, unknown>[]
  readonly delegationAudit: () => Record<string, unknown>[]
  readonly decisionAudit: () => Record<string, unknown>[]
  readonly settlements: () => string[]
}

/** Boot the real loop with a parent adapter and a real cheap child Agent per activation. */
async function setup(options: {
  readonly parentScript: ((options: GenerateOptions) => StreamChunk[])[]
  readonly childScript: ((options: GenerateOptions) => StreamChunk[])[]
  readonly labels: readonly string[]
  readonly delegation?: Partial<DecisionDelegationConfig>
  readonly execution?: Partial<DecisionExecutionConfig>
}): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), 'decision-routing-independent-'))
  activeDir = workspace
  const auditDir = mkdtempSync(join(tmpdir(), 'decision-routing-independent-audit-'))
  activeAuditDir = auditDir
  writeFileSync(join(workspace, 'notes.txt'), 'alpha body\n')
  const order: string[] = []
  const parentAdapter = new ScriptedAdapter(options.parentScript, () => { order.push('parent-request') })
  const childAdapter = new ScriptedAdapter(options.childScript, () => { order.push('child-request') })
  const childPrompts: string[] = []
  let children = 0
  let replies = 0
  const server = await startDecisionServer((body) => {
    const state = body['state'] as { current_executor?: string } | undefined
    if (state?.current_executor === 'cheap') {
      // A fixture child is never routed: keep any accidental boundary on strong.
      return {
        status: 200,
        body: {
          model: 'decision-model-preview',
          request_id: 'independent-child',
          answers: { execution: { type: 'choice', choice: 'strong', confidence: 0.8, probabilities: { strong: 0.8 } } },
          usage: { input_tokens: 9 },
          latency_ms: 1,
        },
      }
    }
    order.push('decision')
    const label = options.labels[replies] ?? 'strong'
    replies += 1
    return {
      status: 200,
      body: {
        model: 'decision-model-preview',
        request_id: `independent-${String(replies)}`,
        answers: { execution: { type: 'choice', choice: label, confidence: 0.8, probabilities: { [label]: 0.8 } } },
        usage: { input_tokens: 9 },
        latency_ms: 1,
      },
    }
  })
  activeServer = server
  const executionAuditPath = join(auditDir, 'execution-audit.jsonl')
  const delegationAuditPath = join(auditDir, 'delegation-audit.jsonl')
  const decisionAuditPath = join(auditDir, 'decision-audit.jsonl')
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
      const childId = `independent-child-${String(children)}`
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
      auditPath: decisionAuditPath,
    },
    effortSelection: 'off',
    modelSwitch: 'off',
    maxStateBytes: 8_192,
    maxToolSummaryBytes: 1_024,
    delegation: {
      mode: 'apply',
      continuation: 'shared_workspace',
      provider: 'spawn',
      maxPerTask: 999,
      timeoutMs: 60_000,
      acceptanceTimeoutMs: 5_000,
      maxRequests: 100,
      maxTokens: 5_000_000,
      maxRequestsPerTask: 1_000,
      maxTokensPerTask: 20_000_000,
      handoff: {
        maxChars: 8_000,
        perToolChars: 600,
        maxTools: 6,
        perAnswerChars: 1_000,
        maxConversation: 6,
        perConversationChars: 2_000,
      },
      handoffSummary: { enabled: false, timeoutMs: 2_000 },
      artifactDir: join(auditDir, 'segments'),
      auditPath: delegationAuditPath,
      candidates: [{ id: 'small', provider: CHEAP_PROVIDER, model: CHEAP_MODEL }],
      ...options.delegation,
    },
    execution: { mode: 'apply', maxDecisionsPerTask: 12, auditPath: executionAuditPath, ...options.execution },
  })
  const agent = await ctx.agentLoop.create(
    brandString<SessionId>('independent-parent'),
    { provider: PARENT_PROVIDER, model: PARENT_MODEL },
    { cwd: workspace },
  )
  return {
    ctx,
    agent,
    parentAdapter,
    workspace,
    server,
    delegationAuditPath,
    decisionAuditPath,
    childPrompts,
    order,
    executionAudit: () => auditLines(executionAuditPath),
    delegationAudit: () => auditLines(delegationAuditPath),
    decisionAudit: () => auditLines(decisionAuditPath),
    settlements: () => agent.session.snapshotEvents()
      .filter((event): event is Extract<SessionEvent, { type: 'user/message' }> => event.type === 'user/message')
      .filter(event => event.data.source.kind === 'decision-settlement')
      .map(event => event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')),
  }
}

/** Deliver one user turn. */
function send(agent: Agent, text = 'Fix the fetch body issue.'): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/**
 * Native judgments the parent itself submitted. The fixture child is an
 * ordinary Session rather than a `subagent`-origin one, so its own boundary
 * shows `current_executor: 'cheap'` and is not a parent judgment.
 */
function parentDecisions(harness: Harness): Record<string, unknown>[] {
  return harness.server.requests
    .map(request => request.body['state'] as Record<string, unknown>)
    .filter(state => state['current_executor'] === 'strong')
}

/** Execution audit lines that belong to the parent Session. */
function parentAudit(harness: Harness): Record<string, unknown>[] {
  return harness.executionAudit()
    .filter(line => line['sessionId'] === String(harness.agent.session.id))
}

describe('independent pre-generation routing', () => {
  it('asks again after a failed segment and after a segment that changed nothing', async () => {
    const harness = await setup({
      // Step 1: the first segment fails after its provider reported usage.
      // Step 2: the second segment changes nothing. Step 3: the third one edits.
      childScript: [
        failedAttemptChunks,
        () => messageChunks('looked at the tree; no edits yet'),
        () => messageChunks('writing the fix', {
          id: 'w1', name: 'write', args: { file_path: 'fix.ts', content: 'cheap body\n' },
        }),
        () => messageChunks('wrote fix.ts'),
      ],
      parentScript: [
        () => messageChunks('parent continues', { id: 'p1', name: 'write', args: { file_path: 'parent.txt', content: 'p\n' } }),
        () => messageChunks('parent continues again', { id: 'p2', name: 'write', args: { file_path: 'parent2.txt', content: 'p\n' } }),
        () => messageChunks('done'),
      ],
      labels: ['cheap', 'cheap', 'cheap'],
    })
    const sessionId = harness.agent.session.id
    send(harness.agent)
    await harness.agent.whenIdle()

    // Three normal pre-generation boundaries, three independent native calls.
    expect(parentDecisions(harness)).toHaveLength(3)
    // The first judgment happens before the parent generated anything for step 1.
    expect(harness.order[0]).toBe('decision')
    expect(harness.childPrompts).toHaveLength(3)
    expect(harness.settlements()).toHaveLength(3)

    // Every parent submission keeps the three-field state and the running executor label.
    for (const state of parentDecisions(harness)) {
      expect(Object.keys(state).sort()).toEqual(['current_executor', 'recent_reasoning', 'tools'])
      expect(state['current_executor']).toBe('strong')
    }

    const cheapRuns = parentAudit(harness).filter(line => line['kind'] === 'execution/cheap')
    expect(cheapRuns).toHaveLength(3)
    expect(cheapRuns.map(line => (line['settlementKind']))).toEqual([
      'continued_workspace', 'continued_workspace', 'continued_workspace',
    ])
    // A failed segment is a recorded stop, never a suppressed boundary.
    expect(cheapRuns[0]?.['stop']).toMatchObject({ class: 'error', reason: 'host_error' })
    expect(cheapRuns[1]?.['files']).toEqual([])
    expect(cheapRuns[2]?.['files']).toEqual(['fix.ts'])
    expect(parentAudit(harness).filter(line => line['kind'] === 'execution/suppressed')).toHaveLength(0)

    // The failed attempt's reported usage counts as one request and its tokens.
    const settlementsAudit = harness.delegationAudit()
      .filter(line => line['kind'] === 'delegation/continued_workspace')
    const firstSettlement = settlementsAudit[0]
    expect(firstSettlement?.['requests']).toBe(1)
    expect(firstSettlement?.['tokens']).toBe(121_000)
    expect(firstSettlement?.['unknownUsageRequests']).toBe(0)

    // The next segment starts from the previous cheap work, not the bare task.
    expect(harness.childPrompts[1]).toContain('Earlier cheap deliveries')
    expect(harness.childPrompts[1]).toContain('error')
    expect(harness.childPrompts[2]).toContain('looked at the tree; no edits yet')

    // The parent kept its own Agent, Session, provider, and model throughout.
    expect(String(harness.agent.session.id)).toBe(String(sessionId))
    expect(harness.parentAdapter.requests).toHaveLength(3)
    for (const request of harness.parentAdapter.requests) {
      expect(request.provider).toBe(PARENT_PROVIDER)
      expect(request.model).toBe(PARENT_MODEL)
    }
    expect(harness.order.indexOf('child-dispose')).toBeGreaterThanOrEqual(0)
    // One delivery per handover, no repeated settlement in a later parent request.
    for (const request of harness.parentAdapter.requests.slice(1)) {
      expect(requestText(request)).toContain('执行者交回（cheap 段')
    }
    // One delivery per handover: three segments, three distinct settlements.
    expect(new Set(harness.settlements()).size).toBe(3)
  })

  it('records a spent task allowance separately from a native strong answer', async () => {
    const exhausted = await setup({
      childScript: [() => messageChunks('one request used')],
      parentScript: [
        () => messageChunks('parent work', { id: 'p1', name: 'write', args: { file_path: 'p.txt', content: 'p\n' } }),
        () => messageChunks('done'),
      ],
      labels: ['cheap', 'cheap'],
      delegation: { maxRequestsPerTask: 1 },
    })
    send(exhausted.agent)
    await exhausted.agent.whenIdle()

    // The first boundary asked and ran cheap; the second was not asked because
    // the task allowance is spent, and that is a separate audit record.
    expect(parentDecisions(exhausted)).toHaveLength(1)
    expect(parentAudit(exhausted).filter(line => line['kind'] === 'execution/cheap')).toHaveLength(1)
    const suppressed = parentAudit(exhausted).filter(line => line['kind'] === 'execution/suppressed')
    expect(suppressed.some(line => line['reason'] === 'cheap_task_budget_exhausted')).toBe(true)
    expect(parentAudit(exhausted).some(line => line['kind'] === 'execution/strong')).toBe(false)

    const strong = await setup({
      childScript: [],
      parentScript: [() => messageChunks('done')],
      labels: ['strong'],
    })
    send(strong.agent)
    await strong.agent.whenIdle()

    // A native `strong` answer is its own record and starts no segment.
    const strongRuns = parentAudit(strong).filter(line => line['kind'] === 'execution/strong')
    expect(strongRuns).toHaveLength(1)
    expect(strongRuns[0]?.['action']).toBe('parent')
    expect(parentAudit(strong).filter(line => line['kind'] === 'execution/suppressed')).toHaveLength(0)
    expect(strong.childPrompts).toHaveLength(0)
  })
})
