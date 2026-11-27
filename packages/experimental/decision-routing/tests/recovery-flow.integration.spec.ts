/**
 * Failed-attempt recovery through the real Agent Loop: one logical task, one
 * captured site, and at most one replacement session that the native Decision
 * must authorize.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  createToolResultMessage,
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
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as plugin from '../src/index.ts'
import { startDecisionServer, type DecisionTestServer } from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_RECOVERY_TEST_KEY'
/** Passes only once `sub.txt` holds the word the segment must produce. */
const ACCEPTANCE = 'node -e "process.exit(require(\'node:fs\').readFileSync(\'sub.txt\',\'utf8\').includes(\'final\')?0:3)"'
const INTENT = 'Work intent: goal make sub.txt hold the final line; scope sub.txt; expected result patch; '
  + `acceptance ${ACCEPTANCE}`

/** One scripted child execution. */
interface AttemptPlan {
  /** Files to write (`string`) or delete (`null`) before the attempt settles. */
  readonly files?: Readonly<Record<string, string | null>>
  /** Tool calls the child Session records, in order. */
  readonly tools?: readonly {
    readonly name: string
    readonly status: 'ok' | 'error'
    /** `unpaired` records the call with no result, as a truncated stream leaves it. */
    readonly ending?: 'paired' | 'unpaired'
  }[]
  /** Token accounting one assistant message reports. */
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number }
  /** Usage a failed request reported on a stream that produced no message. */
  readonly failedUsage?: { readonly inputTokens: number; readonly outputTokens: number }
  /** Stream stop reason; defaults to `completed`. */
  readonly stopReason?: string
  /** Last assistant text the child produced. */
  readonly finalText?: string
}

/** One fake activation the host started. */
interface ActivationRecord {
  readonly childId: string
  readonly prompt: string
  readonly cwd: string
  readonly parentRequests: number
  disposed: boolean
}

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly adapter: ScriptedAdapter
  readonly server: DecisionTestServer
  readonly workspace: string
  readonly artifacts: string
  readonly auditPath: string
  readonly activations: ActivationRecord[]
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

/** Stream one `request_delegation` call declaring the fixed segment. */
function segmentCallChunks(callId: string): StreamChunk[] {
  const id = brandString<ToolCallId>(callId)
  const argumentsJson = JSON.stringify({
    goal: 'make sub.txt hold the final line',
    scope: 'sub.txt',
    known_facts: 'sub.txt is the only file this segment needs',
    independence: 'the segment needs no parent conversation beyond this declaration',
    expected_result: 'patch',
    acceptance: ACCEPTANCE,
  })
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name: 'request_delegation', argumentsDelta: argumentsJson.slice(0, 9) },
    { type: 'tool-call-delta', index: 0, id, name: 'request_delegation', argumentsDelta: argumentsJson.slice(9) },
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
      provider, id: model, name: model, inputModalities: ['text'],
      context: { contextWindow: 8_000 }, toolUpdate: 'in-history',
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

interface SetupOptions {
  /** Answers used for the initial handoff question. */
  readonly initial: string
  /** Answers used for the recovery question. */
  readonly recovery: string
  /** One scripted execution per attempt the host is allowed to start. */
  readonly plans: readonly AttemptPlan[]
  readonly recoveryConfig?: {
    readonly enabled?: boolean
    readonly maxAttempts?: number
    readonly totalTokenBudget?: number
    readonly totalTimeoutMs?: number
  }
}

/**
 * Boot the real Agent Loop, the plugin with the explicit tool, a scripted
 * parent that requests one segment first, and a fake subagent runtime whose
 * children commit real Session events.
 */
async function setup(options: SetupOptions): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'decision-routing-recovery-'))
  activeDir = root
  const workspace = join(root, 'ws')
  const artifacts = join(root, 'artifacts')
  const auditPath = join(root, 'delegation-audit.jsonl')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(artifacts, { recursive: true })
  const activations: ActivationRecord[] = []
  const plans = [...options.plans]
  const adapter = new ScriptedAdapter([
    () => segmentCallChunks('call-segment'),
    () => textChunks('done'),
  ])
  const server = await startDecisionServer((body) => {
    const state = body['state'] as Record<string, unknown> | undefined
    const rawStage = state?.['stage']
    const stage = typeof rawStage === 'string' ? rawStage : 'agent_loop'
    const answer = stage === 'recovery' ? options.recovery : options.initial
    if (answer === 'fail') return { status: 500, body: { error: 'fixture failure' } }
    return {
      status: 200,
      body: {
        model: 'decision-model-preview',
        request_id: `recovery-fixture-${stage}`,
        answers: {
          handoff: { type: 'choice', choice: answer, confidence: 0.9, probabilities: { [answer]: 0.9 } },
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
      const plan = plans.shift()
      if (plan === undefined) throw new Error('fixture has no plan for this activation')
      const childId = `child-${activations.length + 1}`
      const record: ActivationRecord = {
        childId,
        prompt: JSON.stringify(spec['prompt'] ?? ''),
        cwd: spec['cwd'] as string,
        parentRequests: adapter.requests.length,
        disposed: false,
      }
      activations.push(record)
      const child = ctx.sessions.create(brandString<SessionId>(childId), {
        meta: { cwd: spec['cwd'] as string, origin: 'subagent', delegationDepth: 1 },
      })
      for (const [path, content] of Object.entries(plan.files ?? {})) {
        if (content === null) rmSync(join(record.cwd, path), { force: true })
        else writeFileSync(join(record.cwd, path), content)
      }
      let callIndex = 0
      for (const tool of plan.tools ?? []) {
        callIndex += 1
        const callId = brandString<ToolCallId>(`${childId}-call-${callIndex}`)
        child.append('tool/call', {
          turn: 1, step: 1, callId, name: tool.name,
          arguments: JSON.stringify({ path: 'sub.txt' }),
        })
        if (tool.ending === 'unpaired') continue
        child.append('tool/result', {
          turn: 1, step: 1,
          message: createToolResultMessage({
            callId,
            content: [{ type: 'text', text: tool.status === 'ok' ? 'ok' : 'failed' }],
            isError: tool.status === 'error',
          }),
          ...tool.status === 'error' ? { error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } : {},
        }, { surfaceOp: 'append' })
      }
      child.append('assistant/message', {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: plan.finalText ?? 'attempt report' }],
          source: { provider: 'mock', model: 'flash-model' },
        }),
        stream: [],
        usage: {
          inputTokens: plan.usage?.inputTokens ?? 100,
          outputTokens: plan.usage?.outputTokens ?? 10,
        },
      }, { surfaceOp: 'append' })
      if (plan.failedUsage !== undefined) {
        const failed = plan.failedUsage
        child.append('assistant/attempt', {
          turn: 1,
          step: 2,
          stream: [{
            type: 'chunk',
            time: 1,
            chunk: {
              type: 'usage',
              usage: {
                inputTokens: failed.inputTokens,
                outputTokens: failed.outputTokens,
                totalTokens: failed.inputTokens + failed.outputTokens,
              },
            },
          }],
        })
      }
      return {        childId,
        name: `delegate-${childId}`,
        result: Promise.resolve({
          output: [{ type: 'text', text: plan.finalText ?? 'attempt report' }] as readonly ContentBlock[],
          stopReason: plan.stopReason ?? 'completed',
        }),
        dispose: async () => { record.disposed = true },
      }
    },
  })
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
      maxPerTask: 1,
      offerAfterToolBatches: 1,
      timeoutMs: 60_000,
      acceptanceTimeoutMs: 10_000,
      candidates: [{ id: 'flash', provider: 'mock', model: 'flash-model' }],
      auditPath,
      recovery: {
        enabled: options.recoveryConfig?.enabled ?? true,
        maxAttempts: options.recoveryConfig?.maxAttempts ?? 2,
        totalTokenBudget: options.recoveryConfig?.totalTokenBudget,
        totalTimeoutMs: options.recoveryConfig?.totalTimeoutMs ?? 60_000,
        artifactDir: artifacts,
      },
    },
  })
  const agent = await ctx.agentLoop.create(
    brandString<SessionId>('recovery-parent'),
    { provider: 'mock', model: 'mock-model' },
    { cwd: workspace },
  )
  return { ctx, agent, adapter, server, workspace, artifacts, auditPath, activations }
}

/** Text of every `request_delegation` result the parent recorded. */
function segmentResults(agent: Agent): readonly string[] {
  const callIds = new Set<string>()
  const texts: string[] = []
  for (const event of agent.session.snapshotEvents()) {
    if (event.type === 'tool/call' && event.data.name === 'request_delegation') {
      callIds.add(event.data.callId)
    } else if (event.type === 'tool/result' && callIds.has(event.data.message.toolCallId)) {
      const parts: string[] = []
      for (const block of event.data.message.content) {
        if (block.type === 'text') parts.push(block.text)
      }
      texts.push(parts.join('\n'))
    }
  }
  return texts
}

/** One result text; the tool is called once per turn in these fixtures. */
function segmentResult(agent: Agent): string {
  return segmentResults(agent)[0] ?? ''
}

/** Parsed delegation audit lines. */
function auditRecords(path: string): readonly Record<string, unknown>[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as Record<string, unknown>)
}

function send(agent: Agent): void {
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: INTENT }],
    source: { kind: 'user' },
  }))
}

/** Files under one artifact directory, recursively. */
function artifactFiles(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
}

describe('failed-attempt recovery through the real Agent Loop', () => {
  it('continues one captured site in a new child session and delivers the verified result once', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'delegate:flash',
      plans: [
        { files: { 'sub.txt': 'partial\n' }, tools: [{ name: 'write', status: 'ok' }], stopReason: 'MALFORMED_RESPONSE' },
        { files: { 'sub.txt': 'final\n' }, tools: [{ name: 'write', status: 'ok' }], usage: { inputTokens: 40, outputTokens: 5 } },
      ],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.activations).toHaveLength(2)
    const [first, second] = harness.activations
    // The first child was stopped before the site was read; the parent never
    // sent another request while the chain ran.
    expect(first!.disposed).toBe(true)
    expect(second!.parentRequests).toBe(1)
    expect(harness.adapter.requests).toHaveLength(2)
    // The replacement gets the same logical task and the same workspace.
    expect(second!.cwd).toBe(harness.workspace)
    expect(second!.prompt).toContain('RECOVERY PACK')
    expect(second!.prompt).toContain('make sub.txt hold the final line')
    expect(second!.prompt).toContain('sha256')
    expect(second!.prompt).toContain('sub.txt (added, +1 -0)')
    expect(second!.prompt).toContain('MALFORMED_RESPONSE')
    // The host never ran the acceptance of a malformed attempt, so the pack
    // must not report it as a failed check.
    expect(second!.prompt).toContain('not executed')
    expect(second!.prompt).not.toContain('→ failed')
    // The first attempt's site stayed on disk for the second to build on.
    expect(readFileSync(join(harness.workspace, 'sub.txt'), 'utf8')).toBe('final\n')
    const result = segmentResult(harness.agent)
    expect(result).toContain('已经完成')
    expect(result).toContain('第 1 次小模型尝试结束于 MALFORMED_RESPONSE')
    expect(segmentResults(harness.agent)).toHaveLength(1)

    const records = auditRecords(harness.auditPath)
    const kinds = records.map(record => record['kind'])
    expect(kinds).toContain('recovery/site')
    expect(kinds).toContain('recovery/decision')
    expect(kinds).toContain('recovery/start')
    expect(kinds).toContain('delegation/completed')
    const site = records.find(record => record['kind'] === 'recovery/site')!
    const patchFiles = artifactFiles(harness.artifacts).filter(path => path.endsWith('.patch'))
    expect(patchFiles).toHaveLength(1)
    const patch = readFileSync(patchFiles[0]!, 'utf8')
    expect(patch).toContain('--- a/sub.txt')
    expect(patch).toContain('+partial')
    expect(createHash('sha256').update(patch).digest('hex')).toBe(site['patchSha256'])
    const decision = records.find(record => record['kind'] === 'recovery/decision')!
    expect(decision['choice']).toBe('delegate')
    const completed = records.find(record => record['kind'] === 'delegation/completed')!
    expect(completed['attempts']).toHaveLength(2)
    // The recovery question carried the captured site, not the transcript.
    const recoveryRequest = harness.server.requests.find((request) => {
      const state = request.body['state'] as Record<string, unknown> | undefined
      return state?.['stage'] === 'recovery'
    })
    expect(recoveryRequest).toBeDefined()
    const state = recoveryRequest!.body['state'] as Record<string, unknown>
    const siteFacts = state['site'] as Record<string, unknown>
    expect(siteFacts['changedFiles']).toEqual([{ path: 'sub.txt', status: 'added', added: 1, removed: 0 }])
    expect(siteFacts['patchSha256']).toBe(site['patchSha256'])
    // Only a short bounded excerpt of the previous attempt travels, never its transcript.
    expect((state['previousAttemptStatement'] as string).length).toBeLessThanOrEqual(300)
  })

  it('keeps the archived site byte-identical to the snapshot and out of the rollback', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'continue',
      plans: [{
        files: { 'sub.txt': 'partial\n' },
        tools: [{ name: 'write', status: 'ok' }],
        stopReason: 'MALFORMED_RESPONSE',
      }],
    })
    // A change the parent made before it delegated must survive the rollback.
    writeFileSync(join(harness.workspace, 'parent.txt'), 'parent work\n')
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(existsSync(join(harness.workspace, 'sub.txt'))).toBe(false)
    expect(readFileSync(join(harness.workspace, 'parent.txt'), 'utf8')).toBe('parent work\n')
    // The archived patch is the site the pack names, not a later reconstruction.
    const patch = artifactFiles(harness.artifacts).find(path => path.endsWith('.patch'))
    expect(patch).toBeDefined()
    const archived = readFileSync(patch!, 'utf8')
    expect(archived).toContain('+partial')
    expect(archived).not.toContain('parent.txt')
    const recorded = auditRecords(harness.auditPath).find(record => record['kind'] === 'recovery/site')
    expect(createHash('sha256').update(archived).digest('hex')).toBe(recorded?.['patchSha256'])
    expect(recorded?.['acceptanceState']).toBe('not_executed')
  })

  it('returns the work to the parent and rolls the site back when the Decision says continue', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'continue',
      plans: [{ files: { 'sub.txt': 'partial\n' }, tools: [{ name: 'write', status: 'ok' }] }],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.activations).toHaveLength(1)
    expect(existsSync(join(harness.workspace, 'sub.txt'))).toBe(false)
    expect(segmentResult(harness.agent)).toContain('没有做成')
    const kinds = auditRecords(harness.auditPath).map(record => record['kind'])
    expect(kinds).toContain('recovery/decision')
    expect(kinds).not.toContain('recovery/start')
    expect(kinds).toContain('delegation/failed')
    expect(harness.server.requests.filter((request) => {
      const state = request.body['state'] as Record<string, unknown> | undefined
      return state?.['stage'] === 'recovery'
    })).toHaveLength(1)
  })

  it('treats a failed Decision call as a host fault and returns the work to the parent', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'fail',
      plans: [{ files: { 'sub.txt': 'partial\n' }, tools: [{ name: 'write', status: 'ok' }] }],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.activations).toHaveLength(1)
    expect(existsSync(join(harness.workspace, 'sub.txt'))).toBe(false)
    const records = auditRecords(harness.auditPath)
    expect(records.find(record => record['kind'] === 'recovery/decision')?.['choice']).toBe('unavailable')
    expect(records.find(record => record['kind'] === 'delegation/failed')?.['reason'])
      .toBe('decision_unavailable:decision_api_error')
  })

  it('counts a failed request usage in the shared budget instead of dropping it', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'continue',
      plans: [{
        files: { 'sub.txt': 'partial\n' },
        tools: [{ name: 'write', status: 'ok' }],
        usage: { inputTokens: 100, outputTokens: 10 },
        failedUsage: { inputTokens: 3_000, outputTokens: 1_000 },
      }],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    const recovery = harness.server.requests.find((request) => {
      const state = request.body['state'] as Record<string, unknown> | undefined
      return state?.['stage'] === 'recovery'
    })
    const budget = (recovery?.body['state'] as Record<string, unknown>)['budget'] as Record<string, unknown>
    expect(budget['spentTokens']).toBe(4_110)
    expect(budget['requests']).toBe(2)
    expect(budget['responses']).toBe(1)
    expect(budget['failedRequests']).toBe(1)
  })

  it('refuses to continue a site whose mutating call never reported a result', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'delegate:flash',
      plans: [{
        files: { 'sub.txt': 'partial\n' },
        tools: [{ name: 'write', status: 'ok', ending: 'unpaired' }],
      }],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.activations).toHaveLength(1)
    expect(existsSync(join(harness.workspace, 'sub.txt'))).toBe(false)
    const records = auditRecords(harness.auditPath)
    expect(records.find(record => record['kind'] === 'recovery/refused')?.['reason'])
      .toBe('unconfirmed_tool_call:write')
    // The site and its pack are archived even though no replacement started.
    const files = artifactFiles(harness.artifacts)
    expect(files.filter(path => path.endsWith('.patch'))).toHaveLength(1)
    expect(files.filter(path => path.endsWith('-pack.txt'))).toHaveLength(1)
    expect(files.filter(path => path.endsWith('-site.json'))).toHaveLength(1)
    expect(harness.server.requests.some((request) => {
      const state = request.body['state'] as Record<string, unknown> | undefined
      return state?.['stage'] === 'recovery'
    })).toBe(false)
  })

  it('continues past an unpaired read-only call, which cannot have changed the site', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'delegate:flash',
      plans: [
        { files: { 'sub.txt': 'partial\n' }, tools: [{ name: 'read', status: 'ok', ending: 'unpaired' }] },
        { files: { 'sub.txt': 'final\n' }, tools: [{ name: 'write', status: 'ok' }] },
      ],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.activations).toHaveLength(2)
    expect(readFileSync(join(harness.workspace, 'sub.txt'), 'utf8')).toBe('final\n')
    expect(segmentResult(harness.agent)).toContain('已经完成')
  })

  it('stops before a replacement when the shared token budget is already spent', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'delegate:flash',
      recoveryConfig: { totalTokenBudget: 900 },
      plans: [{ files: { 'sub.txt': 'partial\n' }, tools: [{ name: 'write', status: 'ok' }], usage: { inputTokens: 900, outputTokens: 50 } }],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.activations).toHaveLength(1)
    expect(existsSync(join(harness.workspace, 'sub.txt'))).toBe(false)
    expect(auditRecords(harness.auditPath).find(record => record['kind'] === 'recovery/refused')?.['reason'])
      .toBe('token_budget_exhausted')
  })

  it('reports the shared budget left in the pack instead of resetting it for a new session', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'delegate:flash',
      recoveryConfig: { totalTokenBudget: 1_000 },
      plans: [
        { files: { 'sub.txt': 'partial\n' }, tools: [{ name: 'write', status: 'ok' }], usage: { inputTokens: 380, outputTokens: 20 } },
        { files: { 'sub.txt': 'final\n' }, tools: [{ name: 'write', status: 'ok' }], usage: { inputTokens: 40, outputTokens: 5 } },
      ],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.activations).toHaveLength(2)
    expect(harness.activations[1]!.prompt).toContain('600 of 1000 tokens')
    const completed = auditRecords(harness.auditPath).find(record => record['kind'] === 'delegation/completed')!
    const attempts = completed['attempts'] as readonly { tokens: number }[]
    expect(attempts.map(attempt => attempt.tokens)).toEqual([400, 45])
  })

  it('allows at most one replacement and asks the Decision only once more', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'delegate:flash',
      plans: [
        { files: { 'sub.txt': 'partial\n' }, tools: [{ name: 'write', status: 'ok' }] },
        { files: { 'sub.txt': 'still partial\n', 'extra.txt': 'x\n' }, tools: [{ name: 'write', status: 'ok' }] },
      ],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.activations).toHaveLength(2)
    expect(existsSync(join(harness.workspace, 'sub.txt'))).toBe(false)
    expect(existsSync(join(harness.workspace, 'extra.txt'))).toBe(false)
    const records = auditRecords(harness.auditPath)
    expect(records.filter(record => record['kind'] === 'recovery/site')).toHaveLength(2)
    expect(records.findLast(record => record['kind'] === 'recovery/refused')?.['reason']).toBe('attempts_exhausted')
    const result = segmentResult(harness.agent)
    expect(result).toContain('已回滚整条恢复链')
    expect(result).toContain('共 2 次尝试')
    // Both sites are archived even though the chain failed.
    expect(artifactFiles(harness.artifacts).filter(path => path.endsWith('.patch'))).toHaveLength(2)
  })

  it('recovers a completed attempt that changed nothing', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'delegate:flash',
      plans: [
        { tools: [{ name: 'read', status: 'ok' }] },
        { files: { 'sub.txt': 'final\n' }, tools: [{ name: 'write', status: 'ok' }] },
      ],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.activations).toHaveLength(2)
    expect(harness.activations[1]!.prompt).toContain('none — the attempt changed no file')
    expect(readFileSync(join(harness.workspace, 'sub.txt'), 'utf8')).toBe('final\n')
  })

  it('keeps the single-attempt rollback when recovery is disabled', async () => {
    const harness = await setup({
      initial: 'delegate:flash',
      recovery: 'delegate:flash',
      recoveryConfig: { enabled: false },
      plans: [{ files: { 'sub.txt': 'partial\n' }, tools: [{ name: 'write', status: 'ok' }] }],
    })
    send(harness.agent)
    await harness.agent.whenIdle()

    expect(harness.activations).toHaveLength(1)
    expect(existsSync(join(harness.workspace, 'sub.txt'))).toBe(false)
    const records = auditRecords(harness.auditPath)
    expect(records.find(record => record['kind'] === 'recovery/refused')?.['reason']).toBe('recovery_disabled')
    expect(records.some(record => record['kind'] === 'recovery/decision')).toBe(false)
    expect(segmentResult(harness.agent)).toContain('没有做成')
  })
})
