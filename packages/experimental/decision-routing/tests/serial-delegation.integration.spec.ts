/**
 * Real Agent Loop integration for serial delegation: the parent's next model
 * request is held until the child and host acceptance settle in the workspace.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as plugin from '../src/index.ts'
import { startDecisionServer, type DecisionTestServer } from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_SERIAL_TEST_KEY'
const CHANGED_FILE = 'sub.txt'

/** One child result the fixture controls. */
interface ChildResult {
  readonly output: readonly ContentBlock[]
  readonly stopReason: string
  readonly diagnostic?: string
}

/** Observable facts the scripted adapter records at request time. */
interface Observed {
  settled: boolean
  requestSawSettled: boolean
  requestSawChange: boolean
  disposed: number
  childCwd: string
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

/** Stream one complete text block. */
function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, (char): StreamChunk => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Stream one complete tool call. */
function toolCallChunks(rawCallId: string, name: string, args: object): StreamChunk[] {
  const callId = brandString<ToolCallId>(rawCallId)
  const argumentsJson = JSON.stringify(args)
  const intent = 'Work intent: goal create sub.txt; scope sub.txt; expected result patch; acceptance node -e "process.exit(require(\'node:fs\').existsSync(\'sub.txt\')?0:3)"'
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(intent, (char): StreamChunk => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text: intent } },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name, argumentsDelta: argumentsJson.slice(0, 5) },
    { type: 'tool-call-delta', index: 1, id: callId, argumentsDelta: argumentsJson.slice(5) },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name, arguments: argumentsJson } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/** A scripted adapter that records every main-model request it receives. */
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
  readonly workspace: string
  readonly changedPath: string
  readonly child: PromiseWithResolvers<ChildResult>
  readonly started: PromiseWithResolvers<true>
  readonly observed: Observed
}

/** Boot the real Agent Loop, plugin, and scripted adapter around one workspace. */
async function setup(): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), 'decision-routing-serial-'))
  activeDir = workspace
  const changedPath = join(workspace, CHANGED_FILE)
  const observed: Observed = {
    settled: false,
    requestSawSettled: false,
    requestSawChange: false,
    disposed: 0,
    childCwd: '',
  }
  const child = Promise.withResolvers<ChildResult>()
  const started = Promise.withResolvers<true>()
  const adapter = new ScriptedAdapter([
    () => toolCallChunks('call-1', 'echo', { text: 'ping' }),
    () => {
      observed.requestSawSettled = observed.settled
      observed.requestSawChange = existsSync(changedPath)
      return textChunks('done')
    },
  ])
  const server = await startDecisionServer(async () => ({
    status: 200,
    body: {
      model: 'decision-model-preview',
      request_id: 'serial-fixture',
      answers: {
        handoff: {
          type: 'choice',
          choice: 'delegate:flash',
          confidence: 0.9,
          probabilities: { 'delegate:flash': 0.9 },
        },
      },
      usage: { input_tokens: 9 },
      latency_ms: 1,
    },
  }))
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
      observed.childCwd = spec['cwd'] as string
      writeFileSync(join(observed.childCwd, 'sub.txt'), 'child\n')
      started.resolve(true)
      return {
        childId: 'child-1',
        name: 'delegate-sub1',
        result: child.promise,
        dispose: async () => { observed.disposed += 1 },
      }
    },
  })
  ctx.tools.register(defineContentToolFixture({
    name: 'echo',
    description: 'echo back',
    parameters: { text: { type: 'string' } },
    async execute(args) {
      return [{ type: 'text', text: `echo: ${args.text}` }]
    },
  }))
  process.env[KEY_ENV] = 'test-key'
  await ctx.plugin(plugin, {
    enabled: true,
    mode: 'apply',
    stages: { taskStart: false, agentLoop: true },
    decision: {
      provider: 'alibaba',
      model: 'decision-model-preview',
      endpoint: server.url,
      apiKeyEnv: KEY_ENV,
      timeoutMs: 2_000,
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
      offerAfterToolBatches: 1,
      timeoutMs: 60_000,
      acceptanceTimeoutMs: 10_000,
      candidates: [{ id: 'flash', provider: 'mock', model: 'flash-model' }],
    },
  })
  const agent = await ctx.agentLoop.create(
    brandString<SessionId>('serial-parent'),
    { provider: 'mock', model: 'mock-model' },
    { cwd: workspace },
  )
  return { ctx, agent, adapter, workspace, changedPath, child, started, observed }
}

/** Every text block carried by one request, in order. */
function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content)
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
}

/** Deliver one user turn whose tool batch follows a declared work intent. */
function send(agent: Agent): void {
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'use the echo tool' }],
    source: { kind: 'user' },
  }))
}

describe('serial delegation through the real Agent Loop', () => {
  it('holds the parent request until shared-workspace changes pass acceptance', async () => {
    const harness = await setup()
    send(harness.agent)
    await harness.started.promise
    await Promise.resolve()

    // The Decision selected the handoff; the parent is held inside the
    // step-model hook, so its second request cannot start yet.
    expect(harness.adapter.requests).toHaveLength(1)
    // The parent's real system prompt carries the work-intent rule.
    expect(requestText(harness.adapter.requests[0]!)).toContain('Work intent: goal')
    expect(existsSync(harness.changedPath)).toBe(true)

    harness.observed.settled = true
    harness.child.resolve({ output: [], stopReason: 'completed' })
    await harness.agent.whenIdle()

    expect(harness.adapter.requests).toHaveLength(2)
    expect(harness.observed.requestSawSettled).toBe(true)
    expect(harness.observed.requestSawChange).toBe(true)
    expect(existsSync(join(harness.workspace, '.dsh-delegation'))).toBe(false)
    // The notice waits for its step to open, then rides that step's request.
    expect(requestText(harness.adapter.requests[1]!)).toContain('这段工作不要重复。')
    expect(requestText(harness.adapter.requests[1]!)).toContain('编辑前重新读取。')
    expect(harness.observed.disposed).toBe(0)
  })

  it('cancels the turn before the next request while the serial wait is pending', async () => {
    const harness = await setup()
    send(harness.agent)
    await harness.started.promise
    await Promise.resolve()
    expect(harness.adapter.requests).toHaveLength(1)

    harness.agent.cancel({ kind: 'user' })
    await harness.agent.whenIdle()

    expect(harness.adapter.requests).toHaveLength(1)
    expect(harness.observed.disposed).toBe(1)
    expect(harness.observed.childCwd).toBe(harness.workspace)
    expect(existsSync(harness.changedPath)).toBe(false)
    const end = harness.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(end?.type === 'turn/end' ? end.data.reason : undefined)
      .toEqual({ kind: 'aborted', reason: { kind: 'user' } })

    // A late child result cannot restore changes after the turn was cancelled.
    harness.child.resolve({ output: [], stopReason: 'completed' })
    await Promise.resolve()
    expect(existsSync(harness.changedPath)).toBe(false)
  })
})
