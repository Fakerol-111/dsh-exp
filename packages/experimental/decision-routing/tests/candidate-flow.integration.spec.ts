/**
 * Host-derived candidates through the real Agent Loop: the parent investigates
 * with ordinary tools, the host proposes a candidate at the next step boundary,
 * and the parent answers it through `request_delegation`.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as plugin from '../src/index.ts'
import { startDecisionServer, type DecisionTestServer } from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_CANDIDATE_TEST_KEY'
const ACCEPTANCE = 'node -e "process.exit(require(\'node:fs\').existsSync(\'sub.txt\')?0:3)"'
const CHECK = 'node segment-check.mjs --probe=request-abort'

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

/** One scripted tool call. */
interface ScriptedCall {
  readonly id: string
  readonly name: string
  readonly args: Record<string, unknown>
}

/** Stream several tool calls in one step. */
function callChunks(calls: readonly ScriptedCall[]): StreamChunk[] {
  const chunks: StreamChunk[] = []
  calls.forEach((call, index) => {
    const id = brandString<ToolCallId>(call.id)
    const argumentsJson = JSON.stringify(call.args)
    chunks.push(
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: argumentsJson },
      { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: argumentsJson } },
    )
  })
  chunks.push(
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  )
  return chunks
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
  readonly auditPath: string
  readonly child: PromiseWithResolvers<{ output: readonly ContentBlock[]; stopReason: string }>
  readonly started: PromiseWithResolvers<true>
  readonly observed: { childCwd: string; started: boolean }
}

/** Register the three observation tools the parent uses in these tests. */
function registerObservationTools(ctx: Context): void {
  const text = { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] }
  ctx.tools.register(defineTool({
    name: 'read',
    description: 'Read a file.',
    parameters: { file_path: { type: 'string', required: true, description: 'File to read.' } },
    output: text,
    execute: args => Promise.resolve(`contents of ${args.file_path}`),
  }))
  ctx.tools.register(defineTool({
    name: 'grep',
    description: 'Search file contents.',
    parameters: {
      pattern: { type: 'string', required: true, description: 'Pattern.' },
      path: { type: 'string', description: 'Target.' },
    },
    output: text,
    execute: () => Promise.resolve('Found 1 match\n\nsrc/fetch/Response.ts:\nLine 8: AbortError'),
  }))
  ctx.tools.register(defineTool({
    name: 'pwsh',
    description: 'Run a shell command.',
    parameters: { command: { type: 'string', required: true, description: 'Command.' } },
    output: text,
    execute: args => Promise.resolve(args.command === CHECK ? '1 failing' : 'ok'),
  }))
  ctx.tools.register(defineTool({
    name: 'edit',
    description: 'Edit a file.',
    parameters: {
      path: { type: 'string', required: true, description: 'File.' },
      old_string: { type: 'string', required: true, description: 'Old text.' },
      new_string: { type: 'string', required: true, description: 'New text.' },
    },
    output: text,
    execute: () => Promise.resolve('edited'),
  }))
}

/**
 * Boot the loop with observation tools and a scripted parent: investigate, then
 * answer the host candidate with `answer`, then stop.
 */
async function setup(
  choice: string,
  answer: Record<string, unknown>,
  options: { readonly lateEdit?: boolean; readonly candidateGeneration?: boolean } = {},
): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), 'decision-routing-candidates-'))
  activeDir = workspace
  mkdirSync(join(workspace, '.git'), { recursive: true })
  // The two located files import one shared utility, which is what makes them
  // one verified component; the fake read tool only reports their existence.
  mkdirSync(join(workspace, 'src', 'fetch', 'utilities'), { recursive: true })
  writeFileSync(join(workspace, 'src', 'fetch', 'Request.ts'), "import FetchBodyUtility from './utilities/FetchBodyUtility.js'\n")
  writeFileSync(join(workspace, 'src', 'fetch', 'Response.ts'), "import FetchBodyUtility from './utilities/FetchBodyUtility.js'\n")
  writeFileSync(join(workspace, 'src', 'fetch', 'utilities', 'FetchBodyUtility.ts'), 'export default class FetchBodyUtility {}\n')
  const auditPath = join(workspace, '.git', 'candidate-audit.jsonl')
  const child = Promise.withResolvers<{ output: readonly ContentBlock[]; stopReason: string }>()
  const started = Promise.withResolvers<true>()
  const observed = { childCwd: '', started: false }
  const adapter = new ScriptedAdapter([
    () => callChunks([
      { id: 'read-1', name: 'read', args: { file_path: 'src/fetch/Request.ts' } },
      { id: 'read-2', name: 'read', args: { file_path: 'src/fetch/Response.ts' } },
      { id: 'grep-1', name: 'grep', args: { pattern: 'AbortError' } },
      { id: 'check-1', name: 'pwsh', args: { command: CHECK } },
    ]),
    () => callChunks([
      ...options.lateEdit === true
        ? [{ id: 'edit-1', name: 'edit', args: { path: 'src/fetch/Request.ts', old_string: 'a', new_string: 'b' } }]
        : [],
      { id: 'segment-1', name: 'request_delegation', args: answer },
    ]),
    () => textChunks('done'),
  ])
  const server = await startDecisionServer(async () => ({
    status: 200,
    body: {
      model: 'decision-model-preview',
      request_id: 'candidate-fixture',
      answers: {
        handoff: { type: 'choice', choice, confidence: 0.9, probabilities: { [choice]: 0.9 } },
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
    startActivation: (spec: Record<string, unknown>) => {
      observed.childCwd = spec['cwd'] as string
      observed.started = true
      writeFileSync(join(observed.childCwd, 'sub.txt'), 'child\n')
      started.resolve(true)
      const childId = typeof spec['childId'] === 'string' ? spec['childId'] : 'child-1'
      return Promise.resolve({ childId, name: 'delegate-sub1', result: child.promise, dispose: () => Promise.resolve() })
    },
  })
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
    },
    candidates: [],
    effortSelection: 'off',
    modelSwitch: 'off',
    evidence: true,
    maxStateBytes: 8_192,
    delegation: {
      mode: 'apply',
      provider: 'spawn',
      maxPerTask: 1,
      offerAfterToolBatches: 1,
      timeoutMs: 60_000,
      acceptanceTimeoutMs: 10_000,
      candidates: [{ id: 'flash', provider: 'mock', model: 'flash-model' }],
      candidateGeneration: {
        enabled: options.candidateGeneration ?? true,
        windowSteps: 6,
        minFiles: 2,
        maxProposals: 3,
        requireFailingCheck: true,
        auditPath,
      },
    },
  })
  registerObservationTools(ctx)
  const agent = await ctx.agentLoop.create(
    brandString<SessionId>('candidate-parent'),
    { provider: 'mock', model: 'mock-model' },
    { cwd: workspace },
  )
  return { ctx, agent, adapter, server, workspace, auditPath, child, started, observed }
}

function requestText(options: GenerateOptions): string {
  return options.messages
    .flatMap(message => message.content)
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
}

/** Native calls whose only question was the handoff one. */
function segmentCalls(server: DecisionTestServer): readonly Record<string, unknown>[] {
  return server.requests
    .map(request => request.body['questions'] as Record<string, unknown>)
    .filter(questions => Object.keys(questions).join() === 'handoff')
}

/** The state submitted with the handoff-only native call. */
function segmentState(server: DecisionTestServer): Record<string, unknown> {
  const request = server.requests.find(entry => Object.keys(entry.body['questions'] as object).join() === 'handoff')
  if (request === undefined) throw new Error('no handoff call')
  return request.body['state'] as Record<string, unknown>
}

function send(agent: Agent): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'do the task' }], source: { kind: 'user' } }))
}

function audit(harness: Harness): readonly Record<string, unknown>[] {
  return readFileSync(harness.auditPath, 'utf8').trim().split('\n').filter(line => line !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('host-derived candidates through the real Agent Loop', () => {
  it('proposes from the investigation batch and routes the confirmed candidate', async () => {
    const harness = await setup('delegate:flash', {
      candidate: 'seg-1',
      goal: 'make the interrupted Request body read reject with AbortError',
      acceptance: ACCEPTANCE,
    })
    send(harness.agent)
    await harness.started.promise
    await Promise.resolve()

    // The proposal rode the request that answered it, and the parent is held in
    // the tool call while the child runs.
    expect(requestText(harness.adapter.requests[1]!)).toContain('HOST CANDIDATE seg-1')
    expect(harness.adapter.requests).toHaveLength(2)
    expect(harness.observed.childCwd).toBe(harness.workspace)

    const state = segmentState(harness.server)
    const candidate = state['segmentCandidate'] as Record<string, unknown>
    expect(candidate).toMatchObject({ id: 'seg-1', source: 'host_evidence', proposedBeforeImplementation: true })
    expect(candidate['scope']).toEqual(['src/fetch/Request.ts', 'src/fetch/Response.ts'])
    expect(candidate['acceptance']).toBe(ACCEPTANCE)
    expect(candidate['observedAcceptance']).toBe(CHECK)
    expect(candidate['fieldSources']).toMatchObject({ goal: 'parent', scope: 'algorithm', independence: 'algorithm', acceptance: 'parent' })
    expect(state['task']).toBe('make the interrupted Request body read reject with AbortError')
    // The search that hit an in-scope file is cited as evidence, not as independence.
    expect(JSON.stringify(candidate['basis'])).toContain('"kind":"search"')

    harness.child.resolve({ output: [{ type: 'text', text: 'wrote sub.txt' }], stopReason: 'completed' })
    await harness.agent.whenIdle()
    expect(readFileSync(join(harness.workspace, 'sub.txt'), 'utf8')).toBe('child\n')

    const lifecycle = audit(harness).map(record => record['kind'])
    expect(lifecycle).toContain('candidate/proposed')
    expect(lifecycle).toContain('candidate/confirmed')
    expect(lifecycle).toContain('candidate/delegated')
  })

  it('keeps the confirmed candidate with the parent when the Decision continues', async () => {
    const harness = await setup('continue', { candidate: 'seg-1', goal: 'fix the interrupted body read' })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.observed.started).toBe(false)
    expect(segmentCalls(harness.server)).toHaveLength(1)
    expect(audit(harness).map(record => record['kind'])).toContain('candidate/kept')
  })

  it('honors a parent rejection without calling the Decision', async () => {
    const harness = await setup('delegate:flash', {
      candidate: 'seg-1',
      stale: true,
      correction: 'the abort path lives in FetchBodyUtility',
      goal: 'x',
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(segmentCalls(harness.server)).toHaveLength(0)
    expect(harness.observed.started).toBe(false)
    const events = audit(harness)
    expect(events.map(record => record['kind'])).toContain('candidate/rejected')
    expect(events.find(record => record['kind'] === 'candidate/rejected')?.['reason'])
      .toBe('the abort path lives in FetchBodyUtility')
  })

  it('marks a confirmation made after the same step edited the scope as late', async () => {
    const harness = await setup('continue', { candidate: 'seg-1', goal: 'fix the interrupted body read' }, {
      lateEdit: true,
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    const state = segmentState(harness.server)
    expect((state['segmentCandidate'] as Record<string, unknown>)['proposedBeforeImplementation']).toBe(false)
    expect(harness.observed.started).toBe(false)
  })

  it('proposes nothing and keeps the full-field tool when generation is off', async () => {
    const harness = await setup('continue', { goal: 'fix the interrupted body read' }, { candidateGeneration: false })
    send(harness.agent)
    await harness.agent.whenIdle()
    expect(requestText(harness.adapter.requests[1]!)).not.toContain('HOST CANDIDATE')
    // Without a candidate id the schema requires the evidence fields.
    expect(segmentCalls(harness.server)).toHaveLength(0)
  })
})
