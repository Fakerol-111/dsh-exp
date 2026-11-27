/**
 * Explicit segment routing through the real Agent Loop: the parent calls
 * `request_delegation`, the host asks the Decision who executes the declared
 * segment, and the outcome returns in that tool result.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  LlmAdapter,
  createUserMessage,
  createToolResultMessage,
  type ContentBlock,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as plugin from '../src/index.ts'
import { SEGMENT_TOOL_PROMPT } from '../src/tool.ts'
import { startDecisionServer, type DecisionTestServer } from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_SEGMENT_TEST_KEY'
const ACCEPTANCE = 'node -e "process.exit(require(\'node:fs\').existsSync(\'sub.txt\')?0:3)"'

/** One child result the fixture controls. */
interface ChildResult {
  readonly output: readonly ContentBlock[]
  readonly stopReason: string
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

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, (char): StreamChunk => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Stream one `request_delegation` call with the given segment fields. */
function segmentCallChunks(callId: string, args: Record<string, string>): StreamChunk[] {
  const id = brandString<ToolCallId>(callId)
  const argumentsJson = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name: 'request_delegation', argumentsDelta: argumentsJson.slice(0, 7) },
    { type: 'tool-call-delta', index: 0, id, name: 'request_delegation', argumentsDelta: argumentsJson.slice(7) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'request_delegation', arguments: argumentsJson } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: ((options: GenerateOptions) => StreamChunk[])[]) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      inputModalities: ['text'],
      context: { contextWindow: 8_000 },
      toolUpdate: 'in-history',
    })
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'flash-model', name: 'Flash' }])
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

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly adapter: ScriptedAdapter
  readonly server: DecisionTestServer
  readonly workspace: string
  readonly changedPath: string
  readonly child: PromiseWithResolvers<ChildResult>
  readonly started: PromiseWithResolvers<true>
  readonly observed: { childCwd: string; started: boolean; childPrompt: string; childSessionId: string }
}

/**
 * Boot the real Agent Loop, the plugin with the explicit tool, and a scripted
 * parent that requests one segment in its first reply.
 */
async function setup(choice: string, acceptance = ACCEPTANCE, knownFacts = 'sub.txt is absent; the acceptance checks its existence.', options: { readonly decisionGate?: Promise<true>; readonly timeoutMs?: number; readonly failStart?: boolean; readonly routingEnabled?: boolean; readonly loopStage?: boolean; readonly maxToolArgumentErrors?: number } = {}): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), 'decision-routing-segment-'))
  activeDir = workspace
  mkdirSync(join(workspace, '.git'), { recursive: true })
  const changedPath = join(workspace, 'sub.txt')
  const child = Promise.withResolvers<ChildResult>()
  const started = Promise.withResolvers<true>()
  const observed = { childCwd: '', started: false, childPrompt: '', childSessionId: '' }
  const adapter = new ScriptedAdapter([
    () => segmentCallChunks('call-segment', {
      goal: 'create sub.txt with one line of text',
      scope: 'sub.txt',
      known_facts: knownFacts,
      independence: 'This creates a new file with no shared state or dependency changes.',
      expected_result: 'patch',
      acceptance,
    }),
    () => textChunks('done'),
  ])
  const server = await startDecisionServer(async (body) => {
    if (Object.keys(body['questions'] as object).includes('handoff')) await options.decisionGate
    return {
      status: 200,
      body: {
        model: 'decision-model-preview',
        request_id: 'segment-fixture',
        answers: {
          handoff: {
            type: 'choice',
            choice,
            confidence: 0.9,
            probabilities: { [choice]: 0.9 },
          },
        },
        usage: { input_tokens: 9 },
        latency_ms: 1,
      },
    }
  })
  activeServer = server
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
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.provide('subagents', {
    startActivation: async (spec: Record<string, unknown>) => {
      if (options.failStart === true) throw new Error('worker unavailable')
      observed.childCwd = spec['cwd'] as string
      observed.started = true
      observed.childSessionId = typeof spec['childId'] === 'string' ? spec['childId'] : 'child-1'
      observed.childPrompt = JSON.stringify(spec['prompt'])
      writeFileSync(join(observed.childCwd, 'sub.txt'), 'child\n')
      started.resolve(true)
      return {
        childId: observed.childSessionId,
        name: 'delegate-sub1',
        result: child.promise,
        dispose: async () => {},
      }
    },
  })
  process.env[KEY_ENV] = 'test-key'
  await ctx.plugin(plugin, {
    enabled: options.routingEnabled ?? true,
    mode: 'apply',
    stages: { taskStart: false, agentLoop: options.loopStage ?? true },
    decision: {
      provider: 'alibaba',
      model: 'decision-model-preview',
      endpoint: server.url,
      apiKeyEnv: KEY_ENV,
      timeoutMs: options.timeoutMs ?? 2_000,
      auditPath: join(workspace, '.git', 'native-audit.jsonl'),
    },
    candidates: [],
    effortSelection: 'off',
    modelSwitch: 'off',
    evidence: true,
    maxStateBytes: 4_096,
    maxToolSummaryBytes: 512,
    delegation: {
      mode: 'apply',
      provider: 'spawn',
      auditPath: join(workspace, '.git', 'delegation-audit.jsonl'),
      maxPerTask: 1,
      offerAfterToolBatches: 1,
      timeoutMs: 60_000,
      acceptanceTimeoutMs: 10_000,
      ...options.maxToolArgumentErrors === undefined ? {} : { maxToolArgumentErrors: options.maxToolArgumentErrors },
      candidates: [{ id: 'flash', provider: 'mock', model: 'flash-model' }],
    },
  })
  const agent = await ctx.agentLoop.create(
    brandString<SessionId>('segment-parent'),
    { provider: 'mock', model: 'mock-model' },
    { cwd: workspace },
  )
  return { ctx, agent, adapter, server, workspace, changedPath, child, started, observed }
}

/** Text of the model-facing result of the first call to one tool. */
function toolResultText(agent: Agent, name: string): string {
  const events = agent.session.snapshotEvents()
  const call = events.find(event => event.type === 'tool/call' && event.data.name === name)
  if (call === undefined || call.type !== 'tool/call') return ''
  const result = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === call.data.callId)
  if (result === undefined || result.type !== 'tool/result') return ''
  return result.data.message.content
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
}

/**
 * Native calls whose only question was the handoff one; the Agent Loop also
 * consults the Decision for its intent observation, which is a different call.
 */
function segmentCalls(server: DecisionTestServer): readonly Record<string, unknown>[] {
  return server.requests
    .map(request => request.body['questions'] as Record<string, unknown>)
    .filter(questions => Object.keys(questions).join() === 'handoff')
}

function send(agent: Agent): void {
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'do the task' }],
    source: { kind: 'user' },
  }))
}

describe('explicit segment routing through the real Agent Loop', () => {
  it('delegates the declared segment and reports the verified result in the tool result', async () => {
    const harness = await setup('delegate:flash')
    send(harness.agent)
    await harness.started.promise
    await Promise.resolve()

    // The parent is suspended inside the tool call, so its second request has not started.
    expect(harness.adapter.requests).toHaveLength(1)
    expect(harness.observed.childCwd).toBe(harness.workspace)
    expect(harness.observed.childPrompt).toContain('sub.txt is absent')
    expect(harness.observed.childPrompt).toContain('no shared state')
    const parentPrompt = harness.adapter.requests[0]!.messages.filter(message => message.role === 'system')
      .flatMap(message => message.content).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    expect(parentPrompt).toContain(SEGMENT_TOOL_PROMPT)
    expect({
      parentRule: parentPrompt.slice(
        parentPrompt.indexOf(SEGMENT_TOOL_PROMPT), parentPrompt.indexOf(SEGMENT_TOOL_PROMPT) + SEGMENT_TOOL_PROMPT.length,
      ),
      tool: harness.adapter.requests[0]!.tools?.find(tool => tool.name === 'request_delegation'),
      childBrief: (JSON.parse(harness.observed.childPrompt) as { text: string }[])[0]!.text.replaceAll(harness.workspace, '<workspace>'),
    }).toMatchSnapshot()
    const request = harness.server.requests.find(request => Object.keys(request.body['questions'] as object).join() === 'handoff')!
    expect(JSON.stringify(request.body['state'])).toContain('sub.txt is absent')
    expect(JSON.stringify(request.body['state'])).toContain('no shared state')
    expect((request.body['state'] as { task: string }).task).toBe('create sub.txt with one line of text')
    expect(JSON.stringify(request.body['state'])).not.toContain('do the task')
    expect(existsSync(harness.changedPath)).toBe(true)

    harness.child.resolve({ output: [{ type: 'text', text: 'wrote sub.txt' }], stopReason: 'completed' })
    await harness.agent.whenIdle()

    expect(harness.adapter.requests).toHaveLength(2)
    const result = toolResultText(harness.agent, 'request_delegation')
    expect(result).toContain('已经完成')
    expect(result).toContain('sub.txt')
    // One native call carried only the handoff question.
    const calls = segmentCalls(harness.server)
    expect(calls).toHaveLength(1)
    expect(Object.keys(calls[0]!)).toEqual(['handoff'])
    // The tool path states its own evidence rule: the segment has not started yet.
    const handoff = calls[0]!['handoff'] as { instructions?: string }
    expect(handoff.instructions).toContain('before starting it')
    expect(handoff.instructions).not.toContain('preceded the observed tool results')
    const native = readFileSync(join(harness.workspace, '.git', 'native-audit.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as { mapped?: { source?: string; decisionId: string; parentSessionId: string }; requestId?: string })
      .find(record => record.mapped?.source === 'request')!
    const start = JSON.parse(readFileSync(join(harness.workspace, '.git', 'delegation-audit.jsonl'), 'utf8').split('\n')[0]!) as Record<string, unknown>
    expect(native.requestId).toBe('segment-fixture')
    expect(start).toMatchObject({ decisionId: native.mapped!.decisionId, parentSessionId: native.mapped!.parentSessionId, parentAgentId: 'segment-parent', childSessionId: harness.observed.childSessionId })
  })

  it('keeps the segment with the parent when the Decision says continue', async () => {
    const harness = await setup('continue')
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.observed.started).toBe(false)
    expect(existsSync(harness.changedPath)).toBe(false)
    const result = toolResultText(harness.agent, 'request_delegation')
    expect(result).toContain('kept this segment with you')
    expect(segmentCalls(harness.server)).toHaveLength(1)
  })

  it('continues the same parent when the native segment request exceeds its deadline', async () => {
    const gate = Promise.withResolvers<true>()
    try {
      const harness = await setup('delegate:flash', ACCEPTANCE, 'sub.txt is absent', { decisionGate: gate.promise, timeoutMs: 50 })
      send(harness.agent)
      await harness.agent.whenIdle()
      expect(harness.observed.started).toBe(false)
      expect(toolResultText(harness.agent, 'request_delegation')).toContain('decision was unavailable')
      expect(harness.adapter.requests).toHaveLength(2)
    } finally {
      gate.resolve(true)
    }
  })

  it('reports a worker start failure without claiming delegated changes were completed', async () => {
    const harness = await setup('delegate:flash', ACCEPTANCE, 'sub.txt is absent', { failStart: true })
    send(harness.agent)
    await harness.agent.whenIdle()
    expect(harness.observed.started).toBe(false)
    expect(existsSync(harness.changedPath)).toBe(false)
    expect(toolResultText(harness.agent, 'request_delegation')).toContain('could not start the selected worker')
    expect(harness.adapter.requests).toHaveLength(2)
  })

  it('rolls back a failed explicit segment and returns the failure to the same parent', async () => {
    const harness = await setup('delegate:flash', 'node -e "process.exit(3)"')
    send(harness.agent)
    await harness.started.promise
    harness.child.resolve({ output: [{ type: 'text', text: 'claimed complete' }], stopReason: 'completed' })
    await harness.agent.whenIdle()
    expect(existsSync(harness.changedPath)).toBe(false)
    expect(toolResultText(harness.agent, 'request_delegation')).toContain('已回滚')
    expect(harness.adapter.requests).toHaveLength(2)
  })

  it('rejects a zero schema-error limit before creating an agent', async () => {
    await expect(setup('continue', ACCEPTANCE, 'sub.txt is absent', { maxToolArgumentErrors: 0 }))
      .rejects.toThrow('maxToolArgumentErrors')
  })

  it('returns the selected worker to the waiting parent after its schema rejection budget is spent', async () => {
    const harness = await setup('delegate:flash', ACCEPTANCE, 'sub.txt is absent', { maxToolArgumentErrors: 2 })
    send(harness.agent)
    await harness.started.promise
    const childSession = harness.ctx.sessions.create(brandString<SessionId>(harness.observed.childSessionId))
    const reject = (id: string) => childSession.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>(id), content: [{ type: 'text', text: 'missing old_string' }], isError: true,
      }),
      error: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
    }, { surfaceOp: 'append' })
    reject('rejected-edit-1')
    await Promise.resolve()
    expect(harness.adapter.requests).toHaveLength(1)
    reject('rejected-edit-2')
    await harness.agent.whenIdle()
    expect(harness.adapter.requests).toHaveLength(2)
    expect(existsSync(harness.changedPath)).toBe(false)
    expect(toolResultText(harness.agent, 'request_delegation')).toContain('tool_argument_error_limit')
    expect(toolResultText(harness.agent, 'request_delegation')).toContain('未执行')
    const audit = readFileSync(join(harness.workspace, '.git', 'delegation-audit.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as Record<string, unknown>)
    expect(audit.at(-1)).toMatchObject({ kind: 'delegation/failed', acceptance: false, acceptanceAttempted: false })
  })

  it('routes explicit work without per-step routing when the loop stage is disabled', async () => {
    const harness = await setup('continue', ACCEPTANCE, 'sub.txt is absent', { loopStage: false })
    send(harness.agent)
    await harness.agent.whenIdle()
    expect(harness.observed.started).toBe(false)
    expect(harness.server.requests).toHaveLength(1)
    expect(segmentCalls(harness.server)).toHaveLength(1)
    expect(toolResultText(harness.agent, 'request_delegation')).toContain('kept this segment with you')
  })

  it('honors the global routing switch for direct explicit tool calls', async () => {
    const harness = await setup('delegate:flash', ACCEPTANCE, 'sub.txt is absent', { routingEnabled: false })
    send(harness.agent)
    await harness.agent.whenIdle()
    expect(harness.observed.started).toBe(false)
    expect(segmentCalls(harness.server)).toHaveLength(0)
    expect(toolResultText(harness.agent, 'request_delegation')).toContain('not routing explicit segments')
  })

  it('reports an unoffered native choice as an unavailable decision rather than a valid continue', async () => {
    const harness = await setup('delegate:unknown')
    send(harness.agent)
    await harness.agent.whenIdle()
    expect(harness.observed.started).toBe(false)
    expect(toolResultText(harness.agent, 'request_delegation')).toContain('decision was unavailable')
    expect(segmentCalls(harness.server)).toHaveLength(1)
  })

  it('returns missing segment evidence without asking the Decision or starting a child', async () => {
    const harness = await setup('delegate:flash', ACCEPTANCE, '   ')
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.observed.started).toBe(false)
    expect(segmentCalls(harness.server)).toHaveLength(0)
    expect(toolResultText(harness.agent, 'request_delegation')).toContain('needs concrete known_facts')
  })

  it('blocks an acceptance the host cannot parse without calling the Decision', async () => {
    const harness = await setup('delegate:flash', 'node -e "1"; rm -rf /')
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.observed.started).toBe(false)
    const result = toolResultText(harness.agent, 'request_delegation')
    expect(result).toContain('must be one command line')
    expect(segmentCalls(harness.server)).toHaveLength(0)
  })
})
