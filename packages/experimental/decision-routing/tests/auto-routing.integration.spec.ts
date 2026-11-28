/**
 * Host-triggered execution routing through the real Agent Loop.
 *
 * The parent model never calls a routing tool: the host asks the Decision at the
 * `tools/pre-execute` boundary of every direct parent call, before any tool of
 * the judged batch dispatches. A `strong` answer runs the original calls; a
 * `cheap` answer keeps every call of that batch undispatched, starts the
 * configured executor, and returns one host settlement per call, so the parent
 * resumes in the same Session without replaying its work.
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
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { defineContentToolFixture, executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as plugin from '../src/index.ts'
import type { DecisionExecutionConfig } from '../src/types.ts'
import { startDecisionServer, type DecisionReply, type DecisionTestServer } from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_AUTO_TEST_KEY'
const CHEAP_MODEL = 'cheap-model'
const CHEAP_PROVIDER = 'cheap-provider'
const PARENT_MODEL = 'parent-model'
const PARENT_PROVIDER = 'mock'

/** One child result the fixture controls. */
interface ChildResult {
  readonly output: readonly ContentBlock[]
  readonly stopReason: string
  readonly diagnostic?: string
}

/** Observable facts the child runtime and the tools record. */
interface ChildState {
  readonly prompts: string[]
  readonly cwds: string[]
  readonly pending: PromiseWithResolvers<ChildResult>[]
  readonly waiters: (() => void)[]
  disposed: number
}

/** One recorded Decision audit line. */
type AuditLine = Record<string, unknown>

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly adapter: ScriptedAdapter
  readonly server: DecisionTestServer
  readonly workspace: string
  readonly child: ChildState
  /** Tool bodies that actually ran, by tool name. */
  readonly ran: string[]
  readonly toolEvents: SessionEvent[]
  readonly executionAudit: readonly AuditLine[]
  readonly nativeAudit: readonly AuditLine[]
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

/** Stream one assistant message: a leading text or reasoning block plus optional tool calls. */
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
    )
  })
  chunks.push(
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: calls.length === 0 ? 'stop' : 'tool-calls' } },
  )
  return chunks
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
    return Promise.resolve([{ provider, id: PARENT_MODEL, name: 'Parent' }])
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

/** Wait until the fixture Decision endpoint received at least `count` requests. */
function waitForRequests(harness: Harness, count = 1): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 2_000
    const check = (): void => {
      if (harness.server.requests.length >= count) {
        resolve()
        return
      }
      if (Date.now() > deadline) {
        reject(new Error(`the Decision endpoint received only ${String(harness.server.requests.length)} requests`))
        return
      }
      setTimeout(check, 5)
    }
    check()
  })
}

/** Narrow one JSON value to a record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** State the fixture Decision endpoint received for one request. */
function decisionState(harness: Harness, index = 0): Record<string, unknown> {
  const state = harness.server.requests[index]?.body['state']
  return isRecord(state) ? state : {}
}

/** Pending tool metadata the judged state carried, in model order. */
function pendingEntries(state: Record<string, unknown>): readonly Record<string, unknown>[] {
  const tools = state['tools']
  if (!isRecord(tools)) return []
  const pending = tools['pending']
  return Array.isArray(pending) ? pending.filter(isRecord) : []
}

/** Tool names the judged state carried, in model order. */
function pendingTools(state: Record<string, unknown>): readonly string[] {
  return pendingEntries(state).map(entry => String(entry['name']))
}

/** Repository paths the judged pending entries carried, in model order. */
function pendingPathsOf(state: Record<string, unknown>): readonly string[] {
  return pendingEntries(state).flatMap((entry) => {
    if (typeof entry['path'] === 'string') return [entry['path']]
    return Array.isArray(entry['paths']) ? entry['paths'].map(String) : []
  })
}

/** One native Decision reply carrying an execution-label answer. */
function labelReply(choice: string, probabilities?: Record<string, number>): DecisionReply {
  return {
    status: 200,
    body: {
      model: 'decision-model-preview',
      request_id: 'auto-fixture',
      answers: {
        execution: {
          type: 'choice',
          choice,
          confidence: 0.8,
          probabilities: probabilities ?? { [choice]: 0.8 },
        },
      },
      usage: { input_tokens: 9 },
      latency_ms: 1,
    },
  }
}

/** Read every audit line one JSONL file holds. */
function auditLines(path: string): AuditLine[] {
  return existsSync(path)
    ? readFileSync(path, 'utf8').trim().split('\n').filter(line => line !== '').map(line => JSON.parse(line) as AuditLine)
    : []
}

/** Boot the real Agent Loop, plugin, scripted parent, and fixture child runtime. */
async function setup(options: {
  readonly script: ((options: GenerateOptions) => StreamChunk[])[]
  readonly respond: (body: Record<string, unknown>) => DecisionReply | Promise<DecisionReply>
  /** `null` omits the execution section, which leaves only the explicit tool path. */
  readonly execution?: Partial<DecisionExecutionConfig> | null
  readonly stages?: { readonly taskStart?: boolean; readonly agentLoop?: boolean }
  readonly maxStateBytes?: number
  readonly maxToolSummaryBytes?: number
  readonly delegationTimeoutMs?: number
  /** Cheap executions allowed per task run; omitted means unlimited. */
  readonly delegationMaxPerTask?: number
  /** `false` makes the fixture child runtime refuse every activation. */
  readonly childStarts?: boolean
}): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), 'decision-routing-auto-'))
  activeDir = workspace
  const child: ChildState = { prompts: [], cwds: [], pending: [], waiters: [], disposed: 0 }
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
      if (options.childStarts === false) throw new Error('fixture child runtime unavailable')
      const cwd = spec['cwd'] as string
      const prompt = spec['prompt'] as readonly ContentBlock[]
      child.cwds.push(cwd)
      child.prompts.push(prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'))
      const resolver = Promise.withResolvers<ChildResult>()
      child.pending.push(resolver)
      const waiting = child.waiters.splice(0)
      for (const resume of waiting) resume()
      const index = child.pending.length - 1
      return {
        childId: `child-${String(index + 1)}`,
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
      writeFileSync(resolvePath(workspace, args.file_path), args.content)
      return [{ type: 'text', text: `wrote ${args.file_path}` }]
    },
  })
  const edit = defineContentToolFixture({
    name: 'edit',
    description: 'replace one occurrence in a file',
    parameters: {
      file_path: { type: 'string', required: true },
      old_string: { type: 'string', required: true },
      new_string: { type: 'string', required: true },
    },
    async execute(args) {
      ran.push('edit')
      const path = resolvePath(workspace, args.file_path)
      const before = readFileSync(path, 'utf8')
      if (!before.includes(args.old_string)) throw new Error(`fixture edit target missing in ${args.file_path}`)
      writeFileSync(path, before.replace(args.old_string, args.new_string))
      return [{ type: 'text', text: `edited ${args.file_path}` }]
    },
  })
  const read = defineContentToolFixture({
    name: 'read',
    description: 'read a file',
    parameters: { file_path: { type: 'string', required: true } },
    async execute(args) {
      ran.push('read')
      return [{ type: 'text', text: readFileSync(resolvePath(workspace, args.file_path), 'utf8') }]
    },
  })
  const editor = defineContentToolFixture({
    name: 'str_replace_editor',
    description: 'fixture editor',
    parameters: {
      command: { type: 'string', required: true },
      path: { type: 'string', required: true },
    },
    async execute(args) {
      ran.push(`str_replace_editor:${args.command}`)
      return [{ type: 'text', text: 'ok' }]
    },
  })
  const grep = defineContentToolFixture({
    name: 'grep',
    description: 'search files',
    parameters: { pattern: { type: 'string', required: true } },
    async execute(args) {
      ran.push('grep')
      return [{ type: 'text', text: `matched ${args.pattern}` }]
    },
  })
  const shell = defineContentToolFixture({
    name: 'pwsh',
    description: 'run a command',
    parameters: { command: { type: 'string', required: true } },
    async execute(args) {
      ran.push('pwsh')
      return [{ type: 'text', text: `ran ${args.command}` }]
    },
  })
  for (const tool of [write, edit, read, editor, grep, shell]) ctx.tools.register(tool)
  process.env[KEY_ENV] = 'test-key'
  const executionSection = options.execution === null
    ? {}
    : {
      execution: {
        mode: 'apply' as const,
        trigger: 'tool_batch' as const,
        // A permissive budget: the tests that exercise the cap set their own.
        maxDecisionsPerTask: 12,
        auditPath: executionAuditPath,
        ...options.execution,
      },
    }
  await ctx.plugin(plugin, {
    enabled: true,
    mode: 'apply',
    stages: { taskStart: false, agentLoop: false, ...options.stages },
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
    maxStateBytes: options.maxStateBytes ?? 8_192,
    maxToolSummaryBytes: options.maxToolSummaryBytes ?? 1_024,
    delegation: {
      mode: 'apply',
      provider: 'spawn',
      timeoutMs: options.delegationTimeoutMs ?? 60_000,
      acceptanceTimeoutMs: 10_000,
      ...options.delegationMaxPerTask === undefined ? {} : { maxPerTask: options.delegationMaxPerTask },
      candidates: [{ id: 'small', provider: CHEAP_PROVIDER, model: CHEAP_MODEL }],
    },
    ...executionSection,
  })
  const agent = await ctx.agentLoop.create(
    brandString<SessionId>('auto-parent'),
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
    get toolEvents() { return agent.session.snapshotEvents().filter(event => event.type === 'tool/call' || event.type === 'tool/result') },
    get executionAudit() { return auditLines(executionAuditPath) },
    get nativeAudit() { return auditLines(decisionAuditPath) },
  }
}

/** Resolve one repository-relative fixture path inside the temp workspace. */
function resolvePath(workspace: string, path: string): string {
  return join(workspace, ...path.split('/'))
}

/** Every text block carried by one request, in order. */
function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content)
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
}

/** Deliver one user turn. */
function send(agent: Agent, text = 'Update the notes file.'): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/** Read the tool results the parent Session recorded, newest last. */
function toolResults(harness: Harness): readonly { isError: boolean; text: string }[] {
  return harness.toolEvents.flatMap((event) => {
    if (event.type !== 'tool/result') return []
    return [{
      isError: event.data.message.isError === true,
      text: event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'),
    }]
  })
}

describe('host-triggered execution routing', () => {
  it('keeps the work with the parent on a strong answer and never exposes an executor identity', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt with the parent result.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('strong'),
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    // The parent ran its own call; the host started no child.
    expect(harness.ran).toEqual(['write'])
    expect(readFileSync(join(harness.workspace, 'notes.txt'), 'utf8')).toBe('parent')
    expect(harness.child.pending).toHaveLength(0)
    expect(harness.adapter.requests).toHaveLength(2)

    // The host asked once, at the dispatch boundary, without any routing tool.
    expect(harness.server.requests).toHaveLength(1)
    const body = harness.server.requests[0]?.body
    const state = body?.['state'] as Record<string, unknown>
    expect(Object.keys(state).sort()).toEqual(['current_executor', 'recent_reasoning', 'tools'])
    expect(state['current_executor']).toBe('strong')
    // Visible assistant prose is not reasoning, so it does not enter the state.
    expect(state['recent_reasoning']).toBeNull()
    expect(pendingTools(state)).toEqual(['write'])
    expect(pendingPathsOf(state)).toEqual(['notes.txt'])
    expect(Object.keys(body?.['questions'] as Record<string, unknown>)).toEqual(['execution'])
    const question = (body?.['questions'] as Record<string, Record<string, unknown>>)['execution']
    expect(Object.keys(question?.['criteria'] as Record<string, unknown>).sort()).toEqual(['cheap', 'strong'])
    const serialized = JSON.stringify(body)
    expect(serialized).not.toMatch(/parent-model|parent-provider|mock|cheap-model|cheap-provider|delegate:/u)
    expect(serialized).not.toContain('baseline')
    for (const forbidden of ['old_string', 'new_string', 'arguments', 'callId', 'digest', 'objective', 'acceptance', 'allowedScope']) {
      expect(serialized).not.toContain(`"${forbidden}"`)
    }
    expect(requestTools(harness.adapter.requests[0]).every(name => name !== 'request_delegation')).toBe(true)
    expect(requestText(harness.adapter.requests[0]!)).not.toContain('Work intent:')

    // The native call keeps its own configured model and credential.
    expect(body?.['model']).toBe('decision-model-preview')
    expect(harness.server.requests[0]?.headers.authorization).toBe('Bearer test-key')

    // Both audit planes correlate through the Decision id and stay separate.
    const native = harness.nativeAudit[0]
    const host = harness.executionAudit.find(line => line['kind'] === 'execution/strong')
    expect(native?.['stage']).toBe('execution')
    expect(String(native?.['decisionId'])).toMatch(/^decision:/u)
    expect(host?.['decisionId']).toBe(native?.['decisionId'])
    expect(host).toMatchObject({ trigger: 'host', label: 'strong', action: 'parent' })
    expect(JSON.stringify(native?.['state'])).not.toMatch(/parent-model|cheap-model/u)
  })

  it('holds the parent call undispatched and returns one settlement when the answer is cheap', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt with the child result.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('continued'),
      ],
      respond: () => labelReply('cheap'),
    })
    const sessionId = harness.agent.session.id
    send(harness.agent)
    await waitForChild(harness.child)
    // The parent is suspended inside the tool boundary: no request, no write.
    expect(harness.adapter.requests).toHaveLength(1)
    expect(harness.ran).toEqual([])
    expect(existsSync(join(harness.workspace, 'notes.txt'))).toBe(false)
    expect(harness.toolEvents.filter(event => event.type === 'tool/result')).toHaveLength(0)
    // The child receives the work the parent did not run.
    expect(harness.child.cwds[0]).toBe(harness.workspace)
    expect(harness.child.prompts[0]).toContain('notes.txt')
    expect(harness.child.prompts[0]).toContain('parent')
    expect(harness.child.prompts[0]).toContain('none declared by the host')

    writeFileSync(join(harness.workspace, 'notes.txt'), 'child')
    harness.child.pending[0]?.resolve({ output: [{ type: 'text', text: 'wrote notes.txt' }], stopReason: 'completed' })
    await harness.agent.whenIdle()

    // The parent call never ran, and the parent did not replay its edit.
    expect(harness.ran).toEqual([])
    expect(readFileSync(join(harness.workspace, 'notes.txt'), 'utf8')).toBe('child')
    const results = toolResults(harness)
    expect(results).toHaveLength(1)
    expect(results[0]?.isError).toBe(true)
    expect(results[0]?.text).toContain('宿主在派发前接手了这次工具调用')
    expect(results[0]?.text).toContain('partial_unverified')
    expect(harness.toolEvents.filter(event => event.type === 'tool/call')).toHaveLength(1)

    // The same Agent and Session continue with the settlement in its request.
    expect(harness.agent.session.id).toBe(sessionId)
    expect(harness.adapter.requests).toHaveLength(2)
    expect(requestText(harness.adapter.requests[1]!)).toContain('宿主在派发前接手了这次工具调用')
    expect(requestText(harness.adapter.requests[1]!)).toContain('先读取上述文件的实际 diff')
    expect(harness.server.requests).toHaveLength(1)

    // The host audit keeps the real executor mapping; the native one does not.
    const cheap = harness.executionAudit.find(line => line['kind'] === 'execution/cheap')
    expect(cheap).toMatchObject({
      trigger: 'host',
      label: 'cheap',
      action: 'delegated',
      settlementKind: 'partial_unverified',
      executor: { candidateId: 'small', provider: CHEAP_PROVIDER, model: CHEAP_MODEL },
      parent: { provider: PARENT_PROVIDER, model: PARENT_MODEL },
    })
    expect(cheap?.['decisionId']).toBe(harness.nativeAudit[0]?.['decisionId'])
    expect(JSON.stringify(harness.nativeAudit[0])).not.toMatch(/cheap-model|cheap-provider|parent-model/u)
  })

  it('opens a new judgment at every execution boundary even when the evidence repeats', async () => {
    const edit = (id: string) => ({ id, name: 'edit', args: { file_path: 'notes.txt', old_string: 'absent', new_string: 'x' } })
    const harness = await setup({
      script: [
        () => messageChunks('Fix the missing entry in notes.txt.', [edit('call-1')]),
        () => messageChunks('Fix the missing entry in notes.txt.', [edit('call-2')]),
        () => messageChunks('Fix the missing entry in notes.txt.', [edit('call-3')]),
        () => messageChunks('Fix the missing entry in notes.txt.', [edit('call-4')]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('strong'),
    })
    writeFileSync(join(harness.workspace, 'notes.txt'), 'present')
    send(harness.agent)
    await harness.agent.whenIdle()

    // Four identical edits at four steps are four boundaries, so each one is judged.
    expect(harness.server.requests).toHaveLength(4)
    expect(harness.executionAudit.filter(line => line['kind'] === 'execution/suppressed')).toEqual([])
    expect(harness.ran).toEqual(['edit', 'edit', 'edit', 'edit'])
  })

  it('bounds native calls with the per-run decision budget', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('First edit of notes.txt.', [
          { id: 'call-1', name: 'edit', args: { file_path: 'notes.txt', old_string: 'absent', new_string: 'one' } },
        ]),
        () => messageChunks('Second edit of notes.txt.', [
          { id: 'call-2', name: 'edit', args: { file_path: 'notes.txt', old_string: 'absent', new_string: 'two' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('strong'),
      execution: { maxDecisionsPerTask: 1 },
    })
    writeFileSync(join(harness.workspace, 'notes.txt'), 'present')
    send(harness.agent)
    await harness.agent.whenIdle()

    // The configured budget is an execution constraint, not a judgment about the task.
    expect(harness.server.requests).toHaveLength(1)
    expect(harness.executionAudit.map(line => line['reason'])).toContain('decision_budget_exhausted')
    expect(harness.ran).toEqual(['edit', 'edit'])
  })

  it('stops asking once the cheap executor budget is spent and audits the resource limit', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Write the first note.', [
          { id: 'call-1', name: 'write', args: { file_path: 'one.txt', content: 'parent' } },
        ]),
        () => messageChunks('Write the second note.', [
          { id: 'call-2', name: 'write', args: { file_path: 'two.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('cheap'),
      delegationMaxPerTask: 1,
    })
    send(harness.agent)
    await waitForChild(harness.child)
    writeFileSync(join(harness.workspace, 'one.txt'), 'child')
    harness.child.pending[0]?.resolve({ output: [{ type: 'text', text: 'wrote one.txt' }], stopReason: 'completed' })
    await harness.agent.whenIdle()

    // The only cheap execution is spent: the second boundary has no real choice,
    // so no second native request is made and the parent runs its own call.
    expect(harness.server.requests).toHaveLength(1)
    expect(harness.child.pending).toHaveLength(1)
    expect(harness.ran).toEqual(['write'])
    expect(readFileSync(join(harness.workspace, 'two.txt'), 'utf8')).toBe('parent')
    expect(harness.executionAudit.filter(line => line['kind'] === 'execution/suppressed')
      .map(line => line['reason'])).toContain('cheap_budget_exhausted')
    // A spent budget is not a `strong` answer.
    expect(harness.executionAudit.some(line => line['kind'] === 'execution/strong')).toBe(false)
  })

  it('waits for the cooldown before another judgment in the same run', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('First edit of notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'one' } },
        ]),
        () => messageChunks('Second edit of notes.txt.', [
          { id: 'call-2', name: 'write', args: { file_path: 'other.txt', content: 'two' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('strong'),
      execution: { cooldownSteps: 1 },
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.server.requests).toHaveLength(1)
    expect(harness.executionAudit.map(line => line['reason'])).toContain('cooldown')
    expect(harness.ran).toEqual(['write', 'write'])
  })

  it('keeps the parent working when the native answer is not a valid label', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('moderate'),
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    // An unknown label is a fault, not a valid strong answer, and the parent runs.
    expect(harness.ran).toEqual(['write'])
    expect(readFileSync(join(harness.workspace, 'notes.txt'), 'utf8')).toBe('parent')
    expect(harness.child.pending).toHaveLength(0)
    expect(harness.executionAudit.find(line => line['kind'] === 'execution/fallback'))
      .toMatchObject({ reason: 'unknown_label', action: 'parent' })
    expect(harness.executionAudit.some(line => line['kind'] === 'execution/strong')).toBe(false)
  })

  it('keeps the parent working when the native call fails', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => ({ status: 500, body: { code: 'InternalError', message: 'fixture failure' } }),
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.ran).toEqual(['write'])
    expect(harness.child.pending).toHaveLength(0)
    expect(harness.executionAudit.find(line => line['kind'] === 'execution/fallback'))
      .toMatchObject({ reason: 'api_error', action: 'parent' })
  })

  it('records a cheap suggestion without starting a child in shadow mode', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('cheap'),
      execution: { mode: 'shadow' },
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.ran).toEqual(['write'])
    expect(readFileSync(join(harness.workspace, 'notes.txt'), 'utf8')).toBe('parent')
    expect(harness.child.pending).toHaveLength(0)
    expect(harness.executionAudit.find(line => line['kind'] === 'execution/shadow'))
      .toMatchObject({ label: 'cheap', action: 'parent' })
  })

  it('asks with null reasoning when the producing response carried none', async () => {
    const harness = await setup({
      script: [
        // No text and no reasoning block: the host has no reasoning text at all.
        () => [{
          type: 'block-start', index: 0, blockType: 'tool-call',
        }, {
          type: 'tool-call-delta',
          index: 0,
          id: brandString<ToolCallId>('call-1'),
          name: 'write',
          argumentsDelta: JSON.stringify({ file_path: 'notes.txt', content: 'parent' }),
        }, {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: brandString<ToolCallId>('call-1'),
            name: 'write',
            arguments: JSON.stringify({ file_path: 'notes.txt', content: 'parent' }),
          },
        }, { type: 'finish', reason: { kind: 'tool-calls' } }],
        () => messageChunks('done'),
      ],
      respond: () => labelReply('strong'),
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    // Absent reasoning is an input fact, not a reason to skip the judgment.
    expect(harness.server.requests).toHaveLength(1)
    const state = decisionState(harness)
    expect(state['recent_reasoning']).toBeNull()
    expect(state['current_executor']).toBe('strong')
    expect(pendingTools(state)).toEqual(['write'])
    expect(harness.ran).toEqual(['write'])
  })

  it('takes the reasoning of the response that produced the pending batch', async () => {
    const harness = await setup({
      script: [
        // A reasoning-only turn: the model never writes visible prose.
        () => messageChunks('Update notes.txt so the child result is recorded.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ], 'reasoning'),
        // The next response carries no reasoning; the earlier plan must not be reused.
        () => [{
          type: 'block-start', index: 0, blockType: 'tool-call',
        }, {
          type: 'tool-call-delta',
          index: 0,
          id: brandString<ToolCallId>('call-2'),
          name: 'write',
          argumentsDelta: JSON.stringify({ file_path: 'second.txt', content: 'parent' }),
        }, {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: brandString<ToolCallId>('call-2'),
            name: 'write',
            arguments: JSON.stringify({ file_path: 'second.txt', content: 'parent' }),
          },
        }, { type: 'finish', reason: { kind: 'tool-calls' } }],
        () => messageChunks('continued'),
      ],
      respond: () => labelReply('strong'),
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.server.requests).toHaveLength(2)
    expect(decisionState(harness, 0)['recent_reasoning'])
      .toBe('Update notes.txt so the child result is recorded.')
    // The second response stated no reasoning, so the field is null, not the
    // first response's plan.
    expect(decisionState(harness, 1)['recent_reasoning']).toBeNull()
    // The settled batch of the first response is the second boundary's history.
    const tools = decisionState(harness, 1)['tools'] as { recent: Record<string, unknown>[] }
    expect(tools.recent).toEqual([{ name: 'write', path: 'notes.txt', status: 'completed' }])
    expect(harness.ran).toEqual(['write', 'write'])
    expect(harness.executionAudit.find(line => line['kind'] === 'execution/strong'))
      .toMatchObject({ trigger: 'host', boundary: 'tool_batch', label: 'strong', action: 'parent' })
  })

  it('reaches the decision boundary for read, search, and shell calls and hands the whole batch to the child', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Inspect the notes before changing them.', [
          { id: 'call-1', name: 'read', args: { file_path: 'notes.txt' } },
          { id: 'call-2', name: 'grep', args: { pattern: 'note' } },
          { id: 'call-3', name: 'pwsh', args: { command: 'git status --short' } },
        ]),
        () => messageChunks('continued'),
      ],
      respond: () => labelReply('cheap'),
    })
    writeFileSync(join(harness.workspace, 'notes.txt'), 'present')
    send(harness.agent)
    await waitForChild(harness.child)

    // No tool of the batch ran, and the Decision saw all three calls.
    expect(harness.ran).toEqual([])
    expect(harness.server.requests).toHaveLength(1)
    expect(pendingTools(decisionState(harness))).toEqual(['read', 'grep', 'pwsh'])

    harness.child.pending[0]?.resolve({ output: [], stopReason: 'completed' })
    await harness.agent.whenIdle()

    // The parent batch never ran, and each call received the host handoff result.
    expect(harness.ran).toEqual([])
    const results = toolResults(harness)
    expect(results).toHaveLength(3)
    for (const result of results) {
      expect(result.isError).toBe(true)
      expect(result.text).toContain('这一批 3 个工具调用')
    }
    expect(harness.executionAudit.find(line => line['kind'] === 'execution/cheap'))
      .toMatchObject({ label: 'cheap', action: 'delegated' })
  })

  it('judges a multi-call batch once, before any call of it can produce a side effect', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Write two files.', [
          { id: 'call-1', name: 'write', args: { file_path: 'one.txt', content: '1' } },
          { id: 'call-2', name: 'write', args: { file_path: 'two.txt', content: '2' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('cheap'),
    })
    send(harness.agent)
    await waitForChild(harness.child)

    // One judgment, opened before the first write could dispatch.
    expect(harness.server.requests).toHaveLength(1)
    expect(pendingTools(decisionState(harness))).toEqual(['write', 'write'])
    expect(pendingPathsOf(decisionState(harness))).toEqual(['one.txt', 'two.txt'])
    expect(harness.ran).toEqual([])
    expect(existsSync(join(harness.workspace, 'one.txt'))).toBe(false)
    expect(existsSync(join(harness.workspace, 'two.txt'))).toBe(false)

    writeFileSync(join(harness.workspace, 'one.txt'), 'child-1')
    writeFileSync(join(harness.workspace, 'two.txt'), 'child-2')
    harness.child.pending[0]?.resolve({ output: [{ type: 'text', text: 'wrote both files' }], stopReason: 'completed' })
    await harness.agent.whenIdle()

    // The parent did not replay either write, and both calls settled once.
    expect(harness.ran).toEqual([])
    expect(readFileSync(join(harness.workspace, 'one.txt'), 'utf8')).toBe('child-1')
    expect(readFileSync(join(harness.workspace, 'two.txt'), 'utf8')).toBe('child-2')
    const results = toolResults(harness)
    expect(results).toHaveLength(2)
    for (const result of results) expect(result.text).toContain('这一批 2 个工具调用')
    expect(harness.toolEvents.filter(event => event.type === 'tool/call')).toHaveLength(2)
    expect(harness.adapter.requests).toHaveLength(2)
  })

  it('judges a duplicate delivery of the same call only once', async () => {
    const harness = await setup({
      script: [() => messageChunks('idle')],
      respond: async () => {
        // Hold the first judgment so the second delivery arrives while it is open.
        await new Promise(resolve => setTimeout(resolve, 50))
        return labelReply('strong')
      },
    })
    const signal = new AbortController().signal
    const probe = () => executeModelToolFixture(harness.ctx, {
      callId: brandString<ToolCallId>('probe-dup'),
      name: 'write',
      arguments: { file_path: 'probe.txt', content: 'x' },
      signal,
      agent: harness.agent,
    })
    await Promise.all([probe(), probe()])

    expect(harness.server.requests).toHaveLength(1)
    expect(harness.executionAudit.filter(line => line['kind'] === 'execution/duplicate')).toHaveLength(1)
    expect(harness.executionAudit.filter(line => line['kind'] === 'execution/strong')).toHaveLength(1)
  })

  it('leaves the parent alone when execution routing is off and keeps the explicit tool path separate', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('cheap'),
      execution: null,
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.server.requests).toHaveLength(0)
    expect(harness.ran).toEqual(['write'])
    // The compatibility path is the parent's own declared call, so its tool is
    // advertised; the host did not trigger a second judgment.
    expect(requestTools(harness.adapter.requests[0])).toContain('request_delegation')
    expect(harness.executionAudit).toHaveLength(0)
  })

  it('reports no_change when the executor stops without a change or an answer', async () => {
    let replies = 0
    const harness = await setup({
      script: [
        () => messageChunks('Write the parent note.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('Write the second note.', [
          { id: 'call-2', name: 'write', args: { file_path: 'second.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => {
        replies += 1
        return labelReply(replies === 1 ? 'strong' : 'cheap')
      },
    })
    send(harness.agent)
    await waitForChild(harness.child)
    harness.child.pending[0]?.resolve({ output: [], stopReason: 'completed' })
    await harness.agent.whenIdle()

    expect(readFileSync(join(harness.workspace, 'notes.txt'), 'utf8')).toBe('parent')
    expect(existsSync(join(harness.workspace, 'second.txt'))).toBe(false)
    const results = toolResults(harness)
    expect(results).toHaveLength(2)
    expect(results[1]?.text).toContain('no_change')
    expect(harness.executionAudit.find(line => line['kind'] === 'execution/cheap'))
      .toMatchObject({ settlementKind: 'no_change', action: 'delegated' })
  })

  it('archives and rolls back an out-of-scope executor change without touching the parent change', async () => {
    let replies = 0
    const harness = await setup({
      script: [
        () => messageChunks('Write the parent note.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('Write the second note.', [
          { id: 'call-2', name: 'write', args: { file_path: 'second.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => {
        replies += 1
        return labelReply(replies === 1 ? 'strong' : 'cheap')
      },
    })
    send(harness.agent)
    await waitForChild(harness.child)
    writeFileSync(join(harness.workspace, 'second.txt'), 'child\n')
    writeFileSync(join(harness.workspace, 'outside.txt'), 'child\n')
    harness.child.pending[0]?.resolve({ output: [], stopReason: 'completed' })
    await harness.agent.whenIdle()

    // Both files the executor touched return to the segment start.
    expect(existsSync(join(harness.workspace, 'second.txt'))).toBe(false)
    expect(existsSync(join(harness.workspace, 'outside.txt'))).toBe(false)
    expect(readFileSync(join(harness.workspace, 'notes.txt'), 'utf8')).toBe('parent')
    expect(toolResults(harness)[1]?.text).toContain('unsafe_or_unknown')
    expect(harness.executionAudit.find(line => line['kind'] === 'execution/cheap'))
      .toMatchObject({ settlementKind: 'unsafe_or_unknown' })
  })

  it('keeps the parent working when the executor times out', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('cheap'),
      delegationTimeoutMs: 40,
    })
    send(harness.agent)
    await waitForChild(harness.child)
    await harness.agent.whenIdle()

    expect(harness.child.disposed).toBe(1)
    expect(harness.ran).toEqual([])
    const results = toolResults(harness)
    expect(results).toHaveLength(1)
    expect(results[0]?.text).toContain('no_change')
    expect(harness.executionAudit.find(line => line['kind'] === 'execution/cheap'))
      .toMatchObject({ settlementKind: 'no_change', failureType: 'host_timeout' })
    expect(harness.adapter.requests).toHaveLength(2)
  })

  it('cancels the turn without removing the parent Agent or Session', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
      ],
      respond: () => labelReply('cheap'),
    })
    const sessionId = harness.agent.session.id
    send(harness.agent)
    await waitForChild(harness.child)
    harness.agent.cancel({ kind: 'user' })
    await harness.agent.whenIdle()

    expect(harness.child.disposed).toBe(1)
    expect(harness.agent.session.id).toBe(sessionId)
    expect(harness.adapter.requests).toHaveLength(1)
    expect(existsSync(join(harness.workspace, 'notes.txt'))).toBe(false)
    const end = harness.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(end?.type === 'turn/end' ? end.data.reason : undefined)
      .toEqual({ kind: 'aborted', reason: { kind: 'user' } })

    // A late child result cannot change the workspace after the turn ended.
    harness.child.pending[0]?.resolve({ output: [], stopReason: 'completed' })
    await Promise.resolve()
    expect(existsSync(join(harness.workspace, 'notes.txt'))).toBe(false)
  })

  it('records a cancelled judgment separately from any Decision answer', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
      ],
      respond: () => new Promise<DecisionReply>(() => undefined),
    })
    send(harness.agent)
    await waitForRequests(harness)
    harness.agent.cancel({ kind: 'user' })
    await harness.agent.whenIdle()

    // A cancelled judgment is its own audit kind, never a valid label.
    expect(harness.executionAudit.find(line => line['kind'] === 'execution/cancelled'))
      .toMatchObject({ reason: 'cancelled' })
    expect(harness.executionAudit.some(line => line['kind'] === 'execution/strong')).toBe(false)
    expect(harness.executionAudit.some(line => line['kind'] === 'execution/fallback')).toBe(false)
  })

  it('asks with a pathless pending entry when the call names no repository path', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Inspect the repository state.', [
          { id: 'call-1', name: 'pwsh', args: { command: 'git status --short' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('strong'),
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.server.requests).toHaveLength(1)
    const state = decisionState(harness)
    const tools = state['tools'] as { pending: Record<string, unknown>[] }
    expect(tools.pending).toEqual([{ name: 'pwsh', status: 'pending' }])
    const serialized = JSON.stringify(state)
    expect(serialized).not.toContain('git status')
    expect(harness.ran).toEqual(['pwsh'])
  })

  it('lets a cheap segment settle an unscoped batch without narrowing it to an invented scope', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Inspect the repository state.', [
          { id: 'call-1', name: 'pwsh', args: { command: 'git status --short' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('cheap'),
    })
    send(harness.agent)
    await waitForChild(harness.child)
    writeFileSync(join(harness.workspace, 'notes.txt'), 'child\n')
    harness.child.pending[0]?.resolve({ output: [], stopReason: 'completed' })
    await harness.agent.whenIdle()

    // The unknown scope is an execution fact, not a reason to keep the work.
    expect(harness.ran).toEqual([])
    expect(readFileSync(join(harness.workspace, 'notes.txt'), 'utf8')).toBe('child\n')
    expect(harness.executionAudit.find(line => line['kind'] === 'execution/cheap'))
      .toMatchObject({ label: 'cheap', action: 'delegated', settlementKind: 'partial_unverified' })
  })

  it('asks for the single visible call when the batch cannot be placed', async () => {
    const harness = await setup({
      script: [() => messageChunks('idle')],
      respond: () => labelReply('strong'),
    })
    const signal = new AbortController().signal
    // No Agent: the Tools service has no caller to route for.
    await executeModelToolFixture(harness.ctx, {
      callId: brandString<ToolCallId>('probe-1'),
      name: 'write',
      arguments: { file_path: 'probe.txt', content: 'no-agent' },
      signal,
    })
    expect(harness.server.requests).toHaveLength(0)
    // An Agent, but the call is not visible in the assistant message that would
    // have produced it: the host judges the single call it can see, and the audit
    // keeps the fact that the batch was incomplete.
    await executeModelToolFixture(harness.ctx, {
      callId: brandString<ToolCallId>('probe-2'),
      name: 'write',
      arguments: { file_path: 'probe.txt', content: 'not-visible' },
      signal,
      agent: harness.agent,
    })
    expect(harness.server.requests).toHaveLength(1)
    const state = decisionState(harness)
    expect(pendingTools(state)).toEqual(['write'])
    expect(pendingPathsOf(state)).toEqual(['probe.txt'])
    const suppressed = harness.executionAudit.filter(line => line['kind'] === 'execution/suppressed')
    expect(suppressed).toEqual([])
    const completed = harness.executionAudit.find(line => line['kind'] === 'execution/strong')
    expect((completed?.['pendingOperation'] as { complete?: boolean } | undefined)?.complete).toBe(false)
    expect(readFileSync(join(harness.workspace, 'probe.txt'), 'utf8')).toBe('not-visible')
  })

  it('never puts oversized pending arguments into the state', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Write a long note.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'UNIQUE_BODY'.repeat(200) } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('strong'),
      maxToolSummaryBytes: 128,
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.server.requests).toHaveLength(1)
    const state = decisionState(harness)
    expect(Object.keys(state).sort()).toEqual(['current_executor', 'recent_reasoning', 'tools'])
    expect(JSON.stringify(state)).not.toContain('UNIQUE_BODY')
    expect(pendingTools(state)).toEqual(['write'])
    expect(harness.ran).toEqual(['write'])
    // The host audit still records the complete argument size and digest.
    const strong = harness.executionAudit.find(line => line['kind'] === 'execution/strong')
    const calls = (strong?.['pendingOperation'] as { calls?: { argumentsBytes?: number; argumentsDigest?: string }[] } | undefined)?.calls
    expect(calls?.[0]?.argumentsBytes).toBeGreaterThan(1_000)
    expect(calls?.[0]?.argumentsDigest).toMatch(/^[0-9a-f]{64}$/u)
  })

  it('hands a truncated pending operation to the child as an excerpt, never as the complete arguments', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Write a long note.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'x'.repeat(2_000) } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('cheap'),
      maxToolSummaryBytes: 128,
    })
    send(harness.agent)
    await waitForChild(harness.child)

    expect(harness.child.prompts[0]).toContain('excerpt only')
    expect(harness.child.prompts[0]).toContain('not the complete arguments')
    harness.child.pending[0]?.resolve({ output: [], stopReason: 'completed' })
    await harness.agent.whenIdle()
    expect(harness.ran).toEqual([])
  })

  it('still asks with the smallest legal state under a tiny state budget', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('strong'),
      maxStateBytes: 160,
      maxToolSummaryBytes: 64,
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    // A tight budget degrades the reasoning, never cancels the judgment.
    expect(harness.server.requests).toHaveLength(1)
    const state = decisionState(harness)
    expect(new TextEncoder().encode(JSON.stringify(state)).length).toBeLessThanOrEqual(160)
    expect(Object.keys(state).sort()).toEqual(['current_executor', 'recent_reasoning', 'tools'])
    expect(harness.executionAudit.some(line => line['kind'] === 'execution/suppressed')).toBe(false)
    expect(harness.ran).toEqual(['write'])
  })

  it('keeps a cheap answer in the record when the executor cannot start', async () => {
    const harness = await setup({
      script: [
        () => messageChunks('Update notes.txt.', [
          { id: 'call-1', name: 'write', args: { file_path: 'notes.txt', content: 'parent' } },
        ]),
        () => messageChunks('done'),
      ],
      respond: () => labelReply('cheap'),
      childStarts: false,
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    // The parent executes its call once; the record keeps the original label and
    // the concrete execution failure instead of rewriting the answer as `strong`.
    expect(harness.ran).toEqual(['write'])
    expect(readFileSync(join(harness.workspace, 'notes.txt'), 'utf8')).toBe('parent')
    const fallback = harness.executionAudit.find(line => line['kind'] === 'execution/fallback')
    expect(fallback).toMatchObject({ label: 'cheap', reason: 'delegation_start_failed', action: 'parent' })
    expect(harness.executionAudit.some(line => line['kind'] === 'execution/strong')).toBe(false)
  })

  it('rejects a composition where the legacy loop stage is enabled beside execution routing', async () => {
    await expect(setup({
      script: [() => messageChunks('idle')],
      respond: () => labelReply('strong'),
      stages: { agentLoop: true },
    })).rejects.toThrow(/stages\.agentLoop: false/u)
  })

})

/** Tool names the parent's request advertised. */
function requestTools(request: GenerateOptions | undefined): readonly string[] {
  return (request?.tools ?? []).map(tool => tool.name)
}
