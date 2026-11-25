/**
 * Agent Loop routing: one native call per admitted step, effort applied to the
 * current route, route suggestions retained as diagnostics, and stale results
 * dropped before they can change the step.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, type EpochHeader, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { AgentModel, modelSelectionProjectionDefinition, type ModelSelection, type ModelSelectionSource } from '@deepseek-ai/dsh-agent'
import type { DecisionTelemetryRecord } from '@deepseek-ai/dsh-token-meter'
import { resolveConfig, type DecisionRoutingConfig } from '../src/config.ts'
import * as plugin from '../src/index.ts'
import { createStepModelHook } from '../src/hook.ts'
import { DecisionRoutingService } from '../src/service.ts'
import type {
  DecisionAgentLoopInput,
  DecisionDelegationConfig,
  DecisionLoopAgent,
  DecisionTaskStartOutcome,
} from '../src/types.ts'
import { startDecisionServer, type DecisionReply, type DecisionTestServer } from './fixtures/server.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'loop-test': { kind: 'loop-test' } & ContextFormed
  }
}

const KEY_ENV = 'DECISION_ROUTING_LOOP_TEST_KEY'
const PROBE = 'probe result text from the read tool'
const TASK = 'Fix the failing unit test.'

function effort(id: string): { id: ReasoningEffortId; name: string } {
  return { id: brandString<ReasoningEffortId>(id), name: id.toUpperCase() }
}

const models: Record<string, LlmResolvedModelInfo> = {
  'base-provider/base-model': {
    provider: 'base-provider',
    id: 'base-model',
    name: 'Base',
    inputModalities: ['text'],
    context: { contextWindow: 8_000 },
    reasoning: {
      efforts: [effort('off'), effort('low'), effort('high'), effort('max')],
      defaultEffort: effort('max').id,
    },
  },
  'base-provider/base-other': {
    provider: 'base-provider',
    id: 'base-other',
    name: 'Base Other',
    inputModalities: ['text'],
    context: { contextWindow: 8_000 },
    reasoning: { efforts: [effort('low'), effort('high'), effort('max')] },
  },
  'target-provider/target-model': {
    provider: 'target-provider',
    id: 'target-model',
    name: 'Target',
    inputModalities: ['text'],
    context: { contextWindow: 8_000 },
    reasoning: { efforts: [effort('low'), effort('high'), effort('max')] },
  },
}

/** Exact-route capability lookup; the suite replaces this to control hangs. */
type InfoResolver = (
  provider: string,
  model: string,
  signal: AbortSignal,
) => Promise<LlmResolvedModelInfo>

/** Target preparation preflight; the suite replaces this to control failures. */
type PrepareResolver = (config: { provider: string; model: string }, signal: AbortSignal) => Promise<unknown>

async function resolveModelInfo(provider: string, model: string): Promise<LlmResolvedModelInfo> {
  const info = models[`${provider}/${model}`]
  if (info === undefined) throw new Error(`unknown model ${provider}/${model}`)
  return info
}

const listProviders = (): { id: string; name: string }[] => [
  { id: 'base-provider', name: 'Base' },
  { id: 'target-provider', name: 'Target' },
]

async function listModels(provider: string): Promise<readonly LlmModelInfo[]> {
  return Object.keys(models)
    .filter(key => key.startsWith(`${provider}/`))
    .map(key => ({ provider, id: key.slice(provider.length + 1), name: key }))
}

const BASELINE = {
  provider: 'base-provider',
  model: 'base-model',
  reasoningEffort: brandString<ReasoningEffortId>('max'),
} as const

const LOW = {
  provider: 'base-provider',
  model: 'base-model',
  reasoningEffort: brandString<ReasoningEffortId>('low'),
} as const

function configFor(endpoint: string, timeoutMs = 500, auditPath?: string): DecisionRoutingConfig {
  return {
    enabled: true,
    mode: 'apply',
    stages: { taskStart: false, agentLoop: true },
    decision: {
      provider: 'alibaba',
      model: 'decision-model-preview',
      endpoint,
      apiKeyEnv: KEY_ENV,
      timeoutMs,
      ...auditPath === undefined ? {} : { auditPath },
    },
    candidates: [{ id: 'candidate_1', provider: 'target-provider', model: 'target-model', effort: 'high' }],
    effortSelection: 'apply',
    modelSwitch: 'apply',
    maxStateBytes: 4096,
    maxToolSummaryBytes: 512,
  }
}

/** Seed the session with one completed task step and its tool result. */
function seed(session: Session): void {
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: TASK }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const callId = brandString<ToolCallId>('call-1')
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'read', arguments: JSON.stringify({ file_path: 'probe.txt' }) }],
      source: { provider: 'base-provider', model: 'base-model' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('tool/call', {
    turn: 1,
    step: 1,
    callId,
    name: 'read',
    arguments: JSON.stringify({ file_path: 'probe.txt' }),
  })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text: PROBE }],
      isError: false,
    }),
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
}

/** One image content block for the step-input modality cases. */
function imageBlock(offloaded = false): ContentBlock {
  return {
    type: 'image',
    attachment: {
      attachmentId: brandString<Branded<'AttachmentId'>>('attachment-image-1'),
      mediaType: 'image/png',
      bytes: 8,
      width: 1,
      height: 1,
    },
    ...offloaded ? { offloaded: true as const } : {},
  }
}

interface LoopSetup {
  readonly service: DecisionRoutingService
  readonly server: DecisionTestServer
  readonly ctx: Context
  readonly session: Session
  readonly agent: DecisionLoopAgent
  /** Headers the fixture token meter was asked to price, in call order. */
  readonly measureHeaders: readonly EpochHeader[]
  readonly input: (overrides?: Partial<DecisionAgentLoopInput>) => DecisionAgentLoopInput
  /** Replace the Agent's owner-maintained selection, as a user action would. */
  setCurrent(selection: Readonly<ModelSelection> | undefined): void
  /** Replace the recorded source reported by the Agent. */
  setSource(source: ModelSelectionSource | null): void
  /** Record and apply an owner selection, matching `agent.model.select()`. */
  select(selection: Readonly<ModelSelection>): void
  /** Replace the Agent's live Session identity. */
  setSession(session: Session): void
  /** Resolve the capability lookup used for the next calls. */
  setInfoResolver(resolver: InfoResolver): void
  /** Replace the target preparation preflight. */
  setPrepareCall(resolver: PrepareResolver): void
}

let activeCtx: Context | undefined
let activeServer: DecisionTestServer | undefined

afterEach(async () => {
  await activeCtx?.fiber.dispose()
  activeCtx = undefined
  await activeServer?.close()
  activeServer = undefined
  vi.unstubAllEnvs()
})

async function setup(
  handler: (body: Record<string, unknown>) => DecisionReply | Promise<DecisionReply>,
  overrides: Partial<DecisionRoutingConfig> = {},
  timeoutMs = 500,
  withMeter = true,
  auditPath?: string,
): Promise<LoopSetup> {
  const server = await startDecisionServer(handler)
  activeServer = server
  const ctx = new Context()
  activeCtx = ctx
  let infoResolver: InfoResolver = resolveModelInfo
  let prepareResolver: PrepareResolver = async config => ({ config, adapterDefaults: {} })
  ctx.provide('llm', {
    resolveModelInfo: (provider: string, model: string, signal: AbortSignal) =>
      infoResolver(provider, model, signal),
    listProviders,
    listModels,
    prepareCall: (config: { provider: string; model: string }, signal: AbortSignal) =>
      prepareResolver(config, signal),
  } as never)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const measureHeaders: EpochHeader[] = []
  if (withMeter) {
    ctx.provide('tokenMeter', {
      recordDecisionTelemetry(session: Session, record: DecisionTelemetryRecord): void {
        session.appendIgnorable('decision/telemetry', record)
      },
      measure: (_session: Session, header?: EpochHeader) => {
        if (header !== undefined) measureHeaders.push(header)
        return { totalTokens: 100 }
      },
      estimateMessage: () => 10,
    } as never)
  }
  const config = resolveConfig({ ...configFor(server.url, timeoutMs, auditPath), ...overrides })
  vi.stubEnv(KEY_ENV, 'test-key')
  const service = new DecisionRoutingService(ctx, config)
  const session = ctx.sessions.create()
  seed(session)
  let current: Readonly<ModelSelection> | undefined = BASELINE
  let source: ModelSelectionSource | null = null
  let activeSession = session
  const unused = (): never => { throw new Error('loop fixture does not drive the Agent') }
  const model = {
    current: () => current,
    selectionSource: () => source,
    select: () => { /* the fixture drives current directly */ },
  }
  const agent: DecisionLoopAgent = {
    id: session.id,
    get session() { return activeSession },
    get model() { return model },
    ctx,
    options: {},
    status: 'idle',
    get inbox() { return unused() },
    cancel: unused,
    whenIdle: unused,
    runMaintenance: unused,
    send: unused,
    followup: unused,
    steer: unused,
    inject: unused,
  }
  return {
    service,
    server,
    ctx,
    session,
    agent,
    measureHeaders,
    input: (inputOverrides = {}) => ({
      agent,
      messages: [],
      turn: 2,
      step: 1,
      selection: current ?? BASELINE,
      signal: new AbortController().signal,
      ...inputOverrides,
    }),
    setCurrent: (selection) => { current = selection },
    setSource: (next) => { source = next },
    select: (selection) => {
      session.append('model/selection', { ...selection, source: 'manual' })
      current = selection
      source = 'manual'
    },
    setSession: (next) => { activeSession = next },
    setInfoResolver: (resolver) => { infoResolver = resolver },
    setPrepareCall: (resolver) => { prepareResolver = resolver },
  }
}

/** Build one inert Agent over a Session for an input-only fixture. */
function agentFor(
  ctx: Context,
  session: Session,
  current: () => Readonly<ModelSelection> | undefined,
  source: ModelSelectionSource | null = null,
): DecisionLoopAgent {
  const unused = (): never => { throw new Error('loop fixture does not drive the Agent') }
  return {
    id: session.id,
    session,
    ctx,
    options: {},
    status: 'idle',
    get inbox() { return unused() },
    model: { current, selectionSource: () => source, select: () => undefined },
    cancel: unused,
    whenIdle: unused,
    runMaintenance: unused,
    send: unused,
    followup: unused,
    steer: unused,
    inject: unused,
  }
}

/** Admit the staged step so its Decision record commits. */
function admit(session: Session, turn = 2, step = 1): void {  session.append('turn/start', { turn })
  session.append('step/start', { turn, step })
}

/** Reject the staged step by closing its turn without a step. */
function reject(session: Session, turn = 2): void {
  session.append('turn/start', { turn })
  session.append('turn/end', { turn, reason: { kind: 'blocked' } })
}

/** Let the deferred Decision record reach the session. */
function flush(): Promise<void> {
  return Promise.resolve()
}

function decisions(session: Session): readonly DecisionTelemetryRecord[] {
  return session.snapshotEvents().flatMap(event =>
    event.type === 'decision/telemetry' ? [event.data] : [])
}

/** Narrow one JSON value to an object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read the native `state` object from one recorded Decision body. */
function stateOf(body: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const state = body?.['state']
  return isRecord(state) ? state : undefined
}

function loopReply(effortChoice: string, routeChoice: string, inputTokens = 42): DecisionReply {
  return {
    status: 200,
    body: {
      model: 'decision-model-preview',
      request_id: 'loop-fixture',
      answers: {
        effort: {
          type: 'choice',
          choice: effortChoice,
          confidence: 0.9,
          probabilities: { [effortChoice]: 0.9 },
        },
        route: {
          type: 'choice',
          choice: routeChoice,
          confidence: 0.8,
          probabilities: { [routeChoice]: 0.8 },
        },
      },
      usage: { input_tokens: inputTokens },
      latency_ms: 4,
    },
  }
}

/** Reject when a promise has not settled, so a hung call fails loudly. */
async function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error(`${label} did not settle within ${String(ms)}ms`)) }, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

describe('agent-loop routing', () => {
  it('applies a valid effort, keeps a cross-provider route suggestion as a blocked diagnostic, and records one committed Decision', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'))
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.selection).toEqual({
      provider: 'base-provider',
      model: 'base-model',
      reasoningEffort: 'high',
    })
    expect(outcome.status).toBe('applied')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      taskRunId: 'turn:2',
      provider: 'alibaba',
      model: 'decision-model-preview',
      outcome: 'applied',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
      blocking: true,
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'high' },
        { check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'cross_provider_shadow' },
      ],
    })
    expect(setupResult.server.requests).toHaveLength(1)
    expect(setupResult.server.requests[0]?.body).toMatchObject({
      state: {
        stage: 'agent_loop',
        baseline: { provider: 'base-provider', model: 'base-model', effort: 'max' },
      },
    })
    const nativeBody = JSON.stringify(setupResult.server.requests[0]?.body)
    expect(JSON.stringify(stateOf(setupResult.server.requests[0]?.body)?.['recentToolResults']))
      .toContain('"tool":"read"')
    expect(nativeBody).not.toContain(PROBE)
    expect(nativeBody).toContain(TASK)

    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)).toEqual([outcome.telemetry])
  })

  it('never applies a route suggestion in the Agent Loop', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'))
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('shadow')
    expect(outcome.telemetry).toMatchObject({ stage: 'agent_loop', outcome: 'shadow' })
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)[0]?.outcome).toBe('shadow')
  })

  it('reuses a bound task-start selection for the first step and decides only the next one', async () => {
    const setupResult = await setup(async () => loopReply('high', 'keep_current'))
    const bound: DecisionTaskStartOutcome = {
      selection: {
        provider: 'target-provider',
        model: 'target-model',
        reasoningEffort: brandString<ReasoningEffortId>('high'),
      },
      status: 'applied',
      suggestions: [],
      blockingMs: 3,
    }
    setupResult.service.bindTaskStart(setupResult.agent, bound)
    // The headless host creates the Agent with the task-start selection.
    setupResult.setCurrent(bound.selection)

    const first = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(first.selection).toEqual(bound.selection)
    expect(setupResult.server.requests).toHaveLength(0)

    const second = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(setupResult.server.requests).toHaveLength(1)
    expect(second.selection).toEqual(bound.selection)
  })

  it('decides the first step when the bound task-start outcome was disabled', async () => {
    const setupResult = await setup(async () => loopReply('high', 'keep_current'))
    setupResult.service.bindTaskStart(setupResult.agent, {
      selection: BASELINE,
      status: 'disabled',
      suggestions: [],
      blockingMs: 0,
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(setupResult.server.requests).toHaveLength(1)
    expect(outcome.selection.reasoningEffort).toBe('high')
  })

  it('records a rejected step as unavailable instead of leaving an applied record', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'))
    await setupResult.service.resolveAgentLoopStep(setupResult.input())
    reject(setupResult.session)
    await flush()

    expect(decisions(setupResult.session)).toHaveLength(1)
    expect(decisions(setupResult.session)[0]).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'step_rejected',
    })
  })

  it('returns the owner selection when it changed during the native wait', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { ...loopReply('high', 'candidate_1'), delayMs: 50 }
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await received.promise
    const changed = {
      provider: 'base-provider',
      model: 'base-model',
      reasoningEffort: brandString<ReasoningEffortId>('low'),
    } as const
    setupResult.select(changed)
    const outcome = await pending

    expect(outcome.selection).toEqual(changed)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'selection_changed',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)).toHaveLength(1)
    expect(decisions(setupResult.session)[0]).toMatchObject({
      outcome: 'unavailable',
      rejectionCode: 'selection_changed',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
    // The stale suggestion and its usage belong to the original Session only.
    const other = setupResult.ctx.sessions.create()
    expect(decisions(other)).toEqual([])
  })

  it('drops a late suggestion when the Agent Session was replaced', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { ...loopReply('high', 'candidate_1'), delayMs: 50 }
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await received.promise
    const replacement = setupResult.ctx.sessions.create()
    setupResult.setCurrent(undefined)
    setupResult.setSession(replacement)
    const outcome = await pending

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toBeUndefined()
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)).toEqual([])
  })

  it('drops a late suggestion when the Agent was forgotten', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { ...loopReply('high', 'candidate_1'), delayMs: 50 }
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await received.promise
    setupResult.service.forgetAgent(setupResult.agent)
    const outcome = await pending

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toBeUndefined()
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)).toEqual([])
  })

  it('drops a failed native answer when the Agent was forgotten', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { status: 500, body: { code: 'InternalError' }, delayMs: 50 }
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await received.promise
    setupResult.service.forgetAgent(setupResult.agent)
    const outcome = await pending

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toBeUndefined()
    reject(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)).toEqual([])
  })

  it('drops a failed native answer when the Agent Session was replaced', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { status: 500, body: { code: 'InternalError' }, delayMs: 50 }
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await received.promise
    const replacement = setupResult.ctx.sessions.create()
    setupResult.setCurrent(undefined)
    setupResult.setSession(replacement)
    const outcome = await pending

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toBeUndefined()
    reject(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)).toEqual([])
  })

  it('settles one cancellation record and rethrows the caller reason', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { ...loopReply('high', 'candidate_1'), delayMs: 5_000 }
    }, {}, 5_000)
    const controller = new AbortController()
    const pending = setupResult.service.resolveAgentLoopStep(
      setupResult.input({ signal: controller.signal }),
    )
    await received.promise
    const reason = new Error('cancelled by host')
    controller.abort(reason)

    await expect(within(pending, 1_000, 'loop cancellation')).rejects.toBe(reason)
    await flush()
    const records = decisions(setupResult.session)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      stage: 'agent_loop',
      taskRunId: 'turn:2',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'cancelled',
      usageStatus: 'missing',
      blocking: true,
    })
    expect(records[0]?.blockingMs).toBeGreaterThanOrEqual(0)
    expect(records[0]?.diagnostics).toEqual([
      { check: 'effort', status: 'unavailable', reason: 'cancelled' },
      { check: 'route', status: 'unavailable', reason: 'cancelled' },
    ])
  })

  it('does not record a cancellation for a disposed Agent', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { ...loopReply('high', 'candidate_1'), delayMs: 5_000 }
    }, {}, 5_000)
    const controller = new AbortController()
    const pending = setupResult.service.resolveAgentLoopStep(
      setupResult.input({ signal: controller.signal }),
    )
    await received.promise
    setupResult.service.forgetAgent(setupResult.agent)
    const reason = new Error('cancelled after disposal')
    controller.abort(reason)

    await expect(within(pending, 1_000, 'disposed cancellation')).rejects.toBe(reason)
    await flush()
    expect(decisions(setupResult.session)).toEqual([])
  })

  it('falls back to the baseline when a capability lookup outlives the deadline', async () => {
    const never = new Promise<LlmResolvedModelInfo>(() => {})
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {}, 20)
    setupResult.setInfoResolver((_provider, model) => model === 'base-model'
      ? never
      : resolveModelInfo('target-provider', model))
    const outcome = await within(
      setupResult.service.resolveAgentLoopStep(setupResult.input()),
      1_000,
      'capability timeout',
    )

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'timeout',
    })
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)[0]?.rejectionCode).toBe('timeout')
  })

  it('falls back to the baseline when the native response outlives the deadline', async () => {
    const setupResult = await setup(async () => ({ ...loopReply('high', 'candidate_1'), delayMs: 200 }), {}, 20)
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('fallback')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'timeout',
    })
  })

  it('uses a reselection made while the capability lookup was pending when it times out', async () => {
    const started = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {}, 30)
    setupResult.setInfoResolver((_provider, model) => {
      if (model !== 'base-model') return resolveModelInfo('target-provider', model)
      started.resolve(undefined)
      return new Promise<LlmResolvedModelInfo>(() => {})
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await started.promise
    const changed = {
      provider: 'base-provider',
      model: 'base-model',
      reasoningEffort: brandString<ReasoningEffortId>('low'),
    } as const
    setupResult.select(changed)
    const outcome = await within(pending, 1_000, 'capability timeout reselection')

    expect(outcome.selection).toEqual(changed)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'timeout',
      usageStatus: 'missing',
    })
    expect(setupResult.server.requests).toHaveLength(0)
  })

  it('uses a reselection made while the native response was pending when it times out', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { ...loopReply('high', 'candidate_1'), delayMs: 200 }
    }, {}, 30)
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await received.promise
    const changed = {
      provider: 'base-provider',
      model: 'base-model',
      reasoningEffort: brandString<ReasoningEffortId>('low'),
    } as const
    setupResult.select(changed)
    const outcome = await within(pending, 1_000, 'native timeout reselection')

    expect(outcome.selection).toEqual(changed)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'timeout',
      usageStatus: 'missing',
      diagnostics: [
        { check: 'effort', status: 'unavailable', reason: 'timeout' },
        { check: 'route', status: 'unavailable', reason: 'timeout' },
      ],
    })
  })

  it('uses a reselection made while the native call was pending when it fails with an API error', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { status: 500, body: { code: 'InternalError', message: 'fixture failure' }, delayMs: 50 }
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await received.promise
    const changed = {
      provider: 'base-provider',
      model: 'base-model',
      reasoningEffort: brandString<ReasoningEffortId>('low'),
    } as const
    setupResult.select(changed)
    const outcome = await pending

    expect(outcome.selection).toEqual(changed)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'api_error',
      usageStatus: 'missing',
    })
  })

  it('uses a reselection when the capability catalog yields no question', async () => {
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<LlmResolvedModelInfo>()
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), { candidates: [] })
    setupResult.setInfoResolver(() => {
      started.resolve(undefined)
      return release.promise
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await started.promise
    setupResult.select(LOW)
    release.resolve({ provider: 'base-provider', id: 'base-model', name: 'Base', inputModalities: ['text'] })
    const outcome = await pending

    expect(outcome.selection).toEqual(LOW)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      taskRunId: 'turn:2',
      outcome: 'unavailable',
      rejectionCode: 'no_questions',
      usageStatus: 'missing',
      diagnostics: [
        { check: 'effort', status: 'unavailable', reason: 'no_questions' },
        { check: 'route', status: 'unavailable', reason: 'no_questions' },
      ],
    })
    expect(outcome.blockingMs).toBeGreaterThanOrEqual(0)
    expect(setupResult.server.requests).toHaveLength(0)
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)).toHaveLength(1)
    expect(decisions(setupResult.session)[0]).toMatchObject({
      stage: 'agent_loop',
      rejectionCode: 'no_questions',
      usageStatus: 'missing',
    })
  })

  it('keeps the waterfall selection when the catalog yields no question', async () => {
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<LlmResolvedModelInfo>()
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), { candidates: [] })
    setupResult.setInfoResolver(() => {
      started.resolve(undefined)
      return release.promise
    })
    const hook = createStepModelHook(setupResult.service)
    const pending = hook(
      {
        agent: setupResult.agent,
        messages: [],
        turn: 2,
        step: 1,
        signal: new AbortController().signal,
      },
      // Another resolver in the same waterfall chose low without recording it.
      async () => LOW,
    )
    await started.promise
    release.resolve({ provider: 'base-provider', id: 'base-model', name: 'Base', inputModalities: ['text'] })
    const selection = await pending

    expect(selection).toEqual(LOW)
    expect(setupResult.server.requests).toHaveLength(0)
    admit(setupResult.session)
    await flush()
    const records = decisions(setupResult.session)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      taskRunId: 'turn:2',
      outcome: 'unavailable',
      rejectionCode: 'no_questions',
      usageStatus: 'missing',
      blocking: true,
    })
    expect(records[0]?.blockingMs).toBeGreaterThanOrEqual(0)
  })

  it('keeps the waterfall selection when the bounded state exceeds its budget', async () => {
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<LlmResolvedModelInfo>()
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {
      candidates: [],
      maxStateBytes: 10,
      maxToolSummaryBytes: 5,
    })
    setupResult.setInfoResolver(() => {
      started.resolve(undefined)
      return release.promise
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input({ selection: LOW }))
    await started.promise
    release.resolve(await resolveModelInfo('base-provider', 'base-model'))
    const outcome = await pending

    expect(outcome.selection).toEqual(LOW)
    expect(outcome.status).toBe('fallback')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'state_too_large',
      usageStatus: 'missing',
    })
    expect(setupResult.server.requests).toHaveLength(0)
  })

  it('keeps the waterfall selection when a capability lookup times out', async () => {
    const never = new Promise<LlmResolvedModelInfo>(() => {})
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {}, 20)
    setupResult.setInfoResolver((_provider, model) => model === 'base-model'
      ? never
      : resolveModelInfo('target-provider', model))
    const outcome = await within(
      setupResult.service.resolveAgentLoopStep(setupResult.input({ selection: LOW })),
      1_000,
      'capability timeout waterfall selection',
    )

    expect(outcome.selection).toEqual(LOW)
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'timeout',
      usageStatus: 'missing',
    })
    expect(setupResult.server.requests).toHaveLength(0)
  })

  it('keeps the waterfall selection when a capability lookup fails with an API error', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'))
    setupResult.setInfoResolver(async (_provider, model) => {
      if (model === 'base-model') throw new DOMException('adapter failed', 'AbortError')
      return await resolveModelInfo('target-provider', model)
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(
      setupResult.input({ selection: LOW }),
    )

    expect(outcome.selection).toEqual(LOW)
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'api_error',
      usageStatus: 'missing',
    })
    expect(setupResult.server.requests).toHaveLength(0)
  })

  it('uses a reselection when the loop state exceeds its budget', async () => {
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<LlmResolvedModelInfo>()
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {
      maxStateBytes: 10,
      maxToolSummaryBytes: 5,
    })
    setupResult.setInfoResolver((provider, model) => {
      if (model !== 'base-model') return resolveModelInfo(provider, model)
      started.resolve(undefined)
      return release.promise
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await started.promise
    setupResult.select(LOW)
    release.resolve(await resolveModelInfo('base-provider', 'base-model'))
    const outcome = await pending

    expect(outcome.selection).toEqual(LOW)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'state_too_large',
    })
    expect(setupResult.server.requests).toHaveLength(0)
  })

  it('invalidates a pending suggestion when the owner selects away and back', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { ...loopReply('high', 'candidate_1'), delayMs: 50 }
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await received.promise
    setupResult.session.append('model/selection', LOW)
    setupResult.session.append('model/selection', BASELINE)
    setupResult.setCurrent(BASELINE)
    const outcome = await pending

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'selection_changed',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
  })

  it('keeps a pending suggestion when an unrelated Session event arrives', async () => {
    const received = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => {
      received.resolve(undefined)
      return { ...loopReply('high', 'candidate_1'), delayMs: 50 }
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await received.promise
    setupResult.session.append('request/context', { provider: 'base-provider', model: 'base-model' })
    const outcome = await pending

    expect(outcome.selection.reasoningEffort).toBe('high')
    expect(outcome.status).toBe('applied')
    expect(outcome.telemetry).toMatchObject({ outcome: 'applied' })
  })

  it('reads each turn task for both its first step and its tool continuation', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'))
    const taskB = createUserMessage({
      content: [{ type: 'text', text: 'Second task B text' }],
      source: { kind: 'user' },
    })
    const callId = brandString<ToolCallId>('call-b')
    setupResult.session.append('turn/start', { turn: 2 })
    setupResult.session.append('user/message', taskB, { surfaceOp: 'append' })
    setupResult.session.append('tool/call', {
      turn: 2,
      step: 1,
      callId,
      name: 'read',
      arguments: JSON.stringify({ file_path: 'probe.txt' }),
    })
    setupResult.session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: 'continuation result' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })

    await setupResult.service.resolveAgentLoopStep(
      setupResult.input({ turn: 2, step: 1, messages: [taskB] }),
    )
    await setupResult.service.resolveAgentLoopStep(
      setupResult.input({ turn: 2, step: 2, messages: [] }),
    )

    expect(setupResult.server.requests).toHaveLength(2)
    expect(stateOf(setupResult.server.requests[0]?.body)?.['task']).toBe('Second task B text')
    expect(stateOf(setupResult.server.requests[1]?.body)?.['task']).toBe('Second task B text')
  })

  it('records a compatibility rejection for a route answer outside the catalog', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_2'))
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'unknown_candidate',
      diagnostics: [
        { check: 'effort', status: 'abstained', reason: 'explicit_keep_current' },
        { check: 'route', status: 'unavailable', reason: 'unknown_candidate' },
      ],
    })
  })

  it('makes no call when the Agent Loop stage is disabled', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {
      stages: { taskStart: false, agentLoop: false },
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome).toEqual({ selection: BASELINE, status: 'disabled', suggestions: [], blockingMs: 0 })
    expect(setupResult.server.requests).toHaveLength(0)
    expect(decisions(setupResult.session)).toEqual([])
  })

  it('makes no call when both judgments are off', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {
      effortSelection: 'off',
      modelSwitch: 'off',
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toBeUndefined()
    expect(setupResult.server.requests).toHaveLength(0)
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)).toEqual([])
  })

  it('makes no call before a completed tool batch when requireToolBatch is set', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {
      requireToolBatch: true,
    })
    setupResult.session.append('turn/start', { turn: 2 })
    const input = setupResult.input()
    const outcome = await setupResult.service.resolveAgentLoopStep(input)
    expect(outcome.selection).toEqual(input.selection)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toBeUndefined()
    expect(setupResult.server.requests).toHaveLength(0)
  })

  it('keeps only the newest structured tool results within the summary budget', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'), {
      maxToolSummaryBytes: 64,
    })
    const callId = brandString<ToolCallId>('call-2')
    setupResult.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [
          { type: 'tool-call', id: callId, name: 'grep', arguments: '{}' },
          { type: 'reasoning', text: 'why' },
        ],
        source: { provider: 'base-provider', model: 'base-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    setupResult.session.append('tool/call', {
      turn: 1, step: 1, callId, name: 'grep', arguments: '{}',
    })
    setupResult.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [
          { type: 'text', text: 'N'.repeat(200) },
          { type: 'reasoning', text: 'why' },
        ],
        isError: true,
      }),
    }, { surfaceOp: 'append' })

    await setupResult.service.resolveAgentLoopStep(setupResult.input())
    const state = stateOf(setupResult.server.requests[0]?.body)
    const summary = JSON.stringify(state?.['recentToolResults'])
    expect(JSON.parse(summary)).toEqual([{ tool: 'grep', status: 'error' }])
    expect(new TextEncoder().encode(summary).length).toBeLessThanOrEqual(64)
    expect(summary).not.toContain('probe result text')
    expect(JSON.stringify(setupResult.server.requests[0]?.body)).not.toContain('N'.repeat(20))
  })

  it.each([1, 2])('honors a %i-byte tool summary budget without emitting partial facts', async (maxToolSummaryBytes) => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'), { maxToolSummaryBytes })
    await setupResult.service.resolveAgentLoopStep(setupResult.input())
    const state = stateOf(setupResult.server.requests[0]?.body)
    if (maxToolSummaryBytes === 1) expect(state).not.toHaveProperty('recentToolResults')
    else expect(state?.['recentToolResults']).toEqual([])
  })

  it('abstains and keeps a baseline without an explicit effort', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'))
    const baseline = { provider: 'base-provider', model: 'base-model' }
    setupResult.setCurrent(baseline)
    const outcome = await setupResult.service.resolveAgentLoopStep(
      setupResult.input({ selection: baseline }),
    )

    expect(outcome.selection).toEqual(baseline)
    expect(outcome.status).toBe('fallback')
    expect(outcome.telemetry).toMatchObject({ stage: 'agent_loop', outcome: 'abstained' })
    expect(stateOf(setupResult.server.requests[0]?.body)?.['baseline'])
      .toEqual({ provider: 'base-provider', model: 'base-model' })
  })

  it('reports an adapter-owned abort as an API error without a native call', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'))
    setupResult.setInfoResolver(async (_provider, model) => {
      if (model === 'base-model') throw new DOMException('adapter failed', 'AbortError')
      return await resolveModelInfo('target-provider', model)
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'api_error',
    })
    expect(setupResult.server.requests).toHaveLength(0)
  })

  it('keeps the original timeout reason when the timed-out step is rejected', async () => {
    const setupResult = await setup(async () => ({ ...loopReply('high', 'candidate_1'), delayMs: 200 }), {}, 20)
    await setupResult.service.resolveAgentLoopStep(setupResult.input())
    reject(setupResult.session)
    await flush()

    expect(decisions(setupResult.session)[0]).toMatchObject({
      outcome: 'unavailable',
      rejectionCode: 'timeout',
    })
  })

  it('falls back to claimed messages for a Session with no admitted task', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'))
    const fresh = setupResult.ctx.sessions.create()
    const freshAgent = agentFor(setupResult.ctx, fresh, () => BASELINE)
    const messages = [
      createUserMessage({ content: [], source: { kind: 'user' } }),
      createUserMessage({
        content: [{ type: 'text', text: 'claimed task text' }],
        source: { kind: 'user' },
      }),
    ]
    await setupResult.service.resolveAgentLoopStep(
      setupResult.input({ agent: freshAgent, messages }),
    )

    expect(stateOf(setupResult.server.requests[0]?.body)?.['task']).toBe('claimed task text')
  })

  it('commits and discards only matching step and turn events', async () => {
    const setupResult = await setup(async () => loopReply('high', 'keep_current'))
    await setupResult.service.resolveAgentLoopStep(setupResult.input())
    const { session } = setupResult

    session.append('turn/start', { turn: 2 })
    session.append('step/start', { turn: 2, step: 2 })
    await flush()
    expect(decisions(session)).toEqual([])

    session.append('turn/start', { turn: 3 })
    session.append('step/start', { turn: 3, step: 1 })
    await flush()
    expect(decisions(session)).toEqual([])

    session.append('step/start', { turn: 2, step: 1 })
    await flush()
    expect(decisions(session)).toHaveLength(1)

    // A later matching event has no staged record left.
    session.append('step/start', { turn: 2, step: 1 })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await flush()
    expect(decisions(session)).toHaveLength(1)
  })

  it('ignores turn endings for another turn before rejecting the staged step', async () => {
    const setupResult = await setup(async () => loopReply('high', 'keep_current'))
    await setupResult.service.resolveAgentLoopStep(setupResult.input())

    setupResult.session.append('turn/start', { turn: 3 })
    setupResult.session.append('turn/end', { turn: 3, reason: { kind: 'blocked' } })
    await flush()
    expect(decisions(setupResult.session)).toEqual([])

    reject(setupResult.session, 2)
    await flush()
    expect(decisions(setupResult.session)[0]).toMatchObject({
      outcome: 'unavailable',
      rejectionCode: 'step_rejected',
    })
  })

  it('still resolves and applies when no token meter is mounted', async () => {
    const setupResult = await setup(async () => loopReply('high', 'keep_current'), {}, 500, false)
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.status).toBe('applied')
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)).toEqual([])
  })

  it('mounts the service and delegates the step-model hook', async () => {
    const setupResult = await setup(async () => loopReply('high', 'keep_current'))
    const hook = createStepModelHook(setupResult.service)
    const selection = await hook(
      {
        agent: setupResult.agent,
        messages: [],
        turn: 2,
        step: 1,
        signal: new AbortController().signal,
      },
      async () => BASELINE,
    )
    expect(selection.reasoningEffort).toBe('high')

    const ctx = new Context()
    plugin.apply(ctx, configFor('https://example.test/compatible-mode/v1/systemone'))
    expect(ctx.get('decisionRouting')).toBeInstanceOf(DecisionRoutingService)
    await ctx.fiber.dispose()
  })

  it('prefers the loop baseline when the owner changed it after task start', async () => {
    const setupResult = await setup(async () => loopReply('high', 'keep_current'))
    setupResult.service.bindTaskStart(setupResult.agent, {
      selection: {
        provider: 'target-provider',
        model: 'target-model',
        reasoningEffort: brandString<ReasoningEffortId>('high'),
      },
      status: 'applied',
      suggestions: [],
      blockingMs: 1,
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(setupResult.server.requests).toHaveLength(0)
  })

  it('falls back without a native call when the fixed state exceeds the budget', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {
      maxStateBytes: 10,
      maxToolSummaryBytes: 5,
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.status).toBe('fallback')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'state_too_large',
    })
    expect(setupResult.server.requests).toHaveLength(0)
  })

  it('records malformed answers as an unavailable step', async () => {
    const setupResult = await setup(async () => ({
      status: 200,
      body: {
        model: 'decision-model-preview',
        answers: { effort: { type: 'bad' }, route: { type: 'bad' } },
        usage: { input_tokens: 1 },
      },
    }))
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry).toMatchObject({ stage: 'agent_loop', outcome: 'unavailable' })
  })

  it('skips non-user derived messages and injected user messages', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'))
    const fresh = setupResult.ctx.sessions.create()
    fresh.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'assistant context' }],
        source: { provider: 'base-provider', model: 'base-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    fresh.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'injected context' }],
      source: { kind: 'loop-test' },
    }), { surfaceOp: 'append' })
    fresh.append('user/message', createUserMessage({
      content: [],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    fresh.append('user/message', createUserMessage({
      content: [
        { type: 'reasoning', text: 'ignored reasoning block' },
        { type: 'text', text: 'derived task text' },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const freshAgent = agentFor(setupResult.ctx, fresh, () => BASELINE)

    await setupResult.service.resolveAgentLoopStep(
      setupResult.input({ agent: freshAgent, messages: [] }),
    )
    expect(stateOf(setupResult.server.requests[0]?.body)?.['task']).toBe('derived task text')
  })

  it('returns an empty task when neither the Session nor claimed messages name one', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'))
    const fresh = setupResult.ctx.sessions.create()
    const freshAgent = agentFor(setupResult.ctx, fresh, () => BASELINE)
    const messages = [
      createUserMessage({ content: [{ type: 'text', text: 'injected' }], source: { kind: 'loop-test' } }),
      createUserMessage({ content: [], source: { kind: 'user' } }),
    ]
    await setupResult.service.resolveAgentLoopStep(
      setupResult.input({ agent: freshAgent, messages }),
    )
    expect(stateOf(setupResult.server.requests[0]?.body)?.['task']).toBe('')
  })

  it('keeps a newest tool line that fits and drops an older one that does not', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'), {
      maxToolSummaryBytes: 55,
    })
    const callId = brandString<ToolCallId>('call-3')
    setupResult.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'read2', arguments: '{}' }],
        source: { provider: 'base-provider', model: 'base-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    setupResult.session.append('tool/call', {
      turn: 1, step: 1, callId, name: 'read2', arguments: '{}',
    })
    setupResult.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: 'new' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })

    await setupResult.service.resolveAgentLoopStep(setupResult.input())
    const summary = JSON.stringify(stateOf(setupResult.server.requests[0]?.body)?.['recentToolResults'])
    expect(JSON.parse(summary)).toEqual([{ tool: 'read2', status: 'ok' }])
  })

  it('labels a tool result whose call name is absent from the derived history', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'), {
      maxToolSummaryBytes: 64,
    })
    const callId = brandString<ToolCallId>('orphan-call')
    setupResult.session.append('tool/call', {
      turn: 1,
      step: 1,
      callId,
      name: 'read',
      arguments: JSON.stringify({ file_path: 'orphan.txt' }),
    })
    setupResult.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: 'orphan' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })

    await setupResult.service.resolveAgentLoopStep(setupResult.input())
    const summary = JSON.stringify(stateOf(setupResult.server.requests[0]?.body)?.['recentToolResults'])
    expect(JSON.parse(summary)).toEqual([{ tool: 'read', status: 'ok', path: 'orphan.txt' }])
  })
})

describe('work-intent judgment', () => {
  const DELEGATION: DecisionDelegationConfig = {
    mode: 'apply',
    provider: 'spawn',
    maxPerTask: 1,
    offerAfterToolBatches: 1,
    timeoutMs: 1_000,
    candidates: [{ id: 'small', provider: 'base-provider', model: 'base-other', effort: 'high' }],
  }

  const INTENT = 'Work intent: goal fix the failing test; scope src/a.ts; expected result patch; acceptance node --test.'

  /** Append the assistant text the Decision reads as `progress.lastAssistantClaim`. */
  function declareIntent(session: Session, text: string): void {
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text }],
        source: { provider: 'base-provider', model: 'base-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
  }

  /** One native reply carrying an intent choice and optional other answers. */
  function intentReply(
    choice: string | undefined,
    answers: Record<string, unknown> = {},
  ): DecisionReply {
    return {
      status: 200,
      body: {
        model: 'decision-model-preview',
        request_id: 'intent-fixture',
        answers: {
          ...choice === undefined
            ? {}
            : { intent: { type: 'choice', choice, confidence: 0.9, probabilities: { [choice]: 0.9 } } },
          ...answers,
        },
        usage: { input_tokens: 5 },
        latency_ms: 1,
      },
    }
  }

  /** Read the native `questions` object from one recorded request. */
  function questionsOf(body: Record<string, unknown> | undefined): Record<string, unknown> {
    const questions = body?.['questions']
    if (!isRecord(questions)) throw new Error('native request carries no questions')
    return questions
  }

  it('asks about the declared intent and maps a clear statement without changing the route', async () => {
    const setupResult = await setup(async () => intentReply('clear'), {
      evidence: true,
      effortSelection: 'off',
      modelSwitch: 'off',
    })
    declareIntent(setupResult.session, INTENT)
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.intent).toBe('clear')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('shadow')
    expect(outcome.suggestions).toEqual([])
    expect(outcome.delegation).toBeUndefined()
    expect(outcome.telemetry).toMatchObject({ stage: 'agent_loop', outcome: 'shadow' })
    expect(setupResult.server.requests).toHaveLength(1)
    const body = setupResult.server.requests[0]?.body
    const state = stateOf(body)
    expect(state?.['progress']).toEqual({ lastAssistantClaim: INTENT })
    expect(state).not.toHaveProperty('evidence')
    expect(state).not.toHaveProperty('unresolved')
    expect(state).not.toHaveProperty('budgets')
    expect(state).not.toHaveProperty('constraints')
    expect(state).not.toHaveProperty('candidates')
    expect(JSON.parse(JSON.stringify(state?.['recentToolResults']))).toEqual([
      expect.objectContaining({ tool: 'read', status: 'ok' }),
    ])
    const questions = questionsOf(body)
    expect(Object.keys(questions)).toEqual(['intent'])
    const intentQuestion = questions['intent']
    expect(intentQuestion).toMatchObject({ type: 'choice' })
    const criteria = isRecord(intentQuestion) ? intentQuestion['criteria'] : undefined
    expect(isRecord(criteria)).toBe(true)
    if (!isRecord(criteria)) return
    expect(Object.keys(criteria)).toEqual(['clear', 'unclear'])
    expect(Object.values(criteria).every(value => typeof value === 'string' && value !== '')).toBe(true)
  })

  it('maps an ambiguous statement as unclear', async () => {
    const setupResult = await setup(async () => intentReply('unclear'), {
      evidence: true,
      effortSelection: 'off',
      modelSwitch: 'off',
    })
    declareIntent(setupResult.session, 'Let me look.')
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.intent).toBe('unclear')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('shadow')
  })

  const unavailableAnswers: readonly (readonly [string, Record<string, unknown>])[] = [
    ['missing', {}],
    ['malformed', { intent: { type: 'bad' } }],
    ['unsubmitted choice', { intent: { type: 'choice', choice: 'maybe', probabilities: { maybe: 1 } } }],
  ]

  it('keeps an absent assistant statement out of the clear result', async () => {
    const setupResult = await setup(async () => intentReply('unclear'), {
      evidence: true,
      effortSelection: 'off',
      modelSwitch: 'off',
    })
    // The seeded step has a tool call but no assistant text, so the state
    // carries `unknown` rather than an invented intent.
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.intent).toBe('unclear')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('shadow')
    expect(stateOf(setupResult.server.requests[0]?.body)?.['progress'])
      .toMatchObject({ lastAssistantClaim: 'unknown' })
  })

  it.each(unavailableAnswers)('treats a %s intent answer as unavailable', async (_label, answer) => {
    const setupResult = await setup(async () => ({
      status: 200,
      body: { answers: answer, usage: { input_tokens: 3 } },
    }), {
      evidence: true,
      effortSelection: 'off',
      modelSwitch: 'off',
    })
    declareIntent(setupResult.session, INTENT)
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.intent).toBe('unavailable')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('fallback')
    expect(outcome.suggestions).toEqual([])
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'intent_unavailable',
    })
  })

  it('keeps a missing intent unavailable beside an actionable abstention', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'), {
      evidence: true,
      modelSwitch: 'off',
    })
    declareIntent(setupResult.session, INTENT)
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.intent).toBe('unavailable')
    expect(outcome.suggestions).toEqual([
      { check: 'effort', kind: 'abstain', reason: 'explicit_keep_current' },
    ])
    expect(outcome.telemetry).toMatchObject({
      outcome: 'unavailable',
      rejectionCode: 'intent_unavailable',
    })
  })

  it('does not ask about intent when the evidence state is off', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'current'))
    await setupResult.service.resolveAgentLoopStep(setupResult.input())

    const questions = questionsOf(setupResult.server.requests[0]?.body)
    expect(Object.keys(questions)).toEqual(['effort', 'route'])
    const route = questions['route']
    expect(isRecord(route) ? route['instructions'] : undefined).not.toContain('progress.lastAssistantClaim')
  })

  it('asks the handoff question about the declared intent rather than task size', async () => {
    const setupResult = await setup(async () => intentReply('clear', {
      handoff: { type: 'choice', choice: 'continue', probabilities: { continue: 1 } },
    }), {
      evidence: true,
      effortSelection: 'off',
      modelSwitch: 'off',
      delegation: DELEGATION,
    })
    declareIntent(setupResult.session, INTENT)
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.intent).toBe('clear')
    expect(outcome.delegation).toBeUndefined()
    expect(outcome.suggestions).toEqual([{ check: 'handoff', kind: 'abstain', reason: 'explicit_keep_current' }])
    const questions = questionsOf(setupResult.server.requests[0]?.body)
    const handoff = questions['handoff']
    expect(isRecord(handoff)).toBe(true)
    if (!isRecord(handoff) || !isRecord(handoff['criteria'])) return
    expect(handoff['instructions']).toContain('progress.lastAssistantClaim')
    expect(handoff['instructions']).toContain('Judge only that segment')
    expect(handoff['instructions']).toContain('concrete acceptance command')
    expect(handoff['criteria']['continue']).toContain('intent')
    expect(handoff['criteria']['delegate:small']).toContain('execute exactly the declared intent segment')
  })

  it('does not offer delegation without the evidence state that carries the intent', async () => {
    const setupResult = await setup(async () => intentReply('clear'), {
      effortSelection: 'off',
      modelSwitch: 'off',
      delegation: DELEGATION,
    })
    declareIntent(setupResult.session, INTENT)
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(setupResult.server.requests).toHaveLength(0)
    expect(outcome.status).toBe('fallback')
    expect(outcome.telemetry).toMatchObject({ rejectionCode: 'no_questions' })
    expect(outcome.suggestions).toEqual([{ check: 'handoff', kind: 'unavailable', reason: 'no_questions' }])
  })

  it('records an unavailable intent when the native call fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'decision-intent-failure-'))
    try {
      const auditPath = join(dir, 'decisions.jsonl')
      const setupResult = await setup(async () => ({
        status: 500,
        body: { code: 'InternalError', message: 'fixture failure' },
      }), {
        evidence: true,
        effortSelection: 'off',
        modelSwitch: 'off',
      }, 500, true, auditPath)
      declareIntent(setupResult.session, INTENT)
      const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

      expect(outcome.intent).toBe('unavailable')
      expect(outcome.selection).toEqual(BASELINE)
      expect(outcome.status).toBe('fallback')
      expect(outcome.suggestions).toEqual([])
      expect(outcome.telemetry).toMatchObject({ outcome: 'unavailable', rejectionCode: 'api_error' })

      const [line] = readFileSync(auditPath, 'utf8').trim().split('\n')
      expect(line).toBeDefined()
      if (line === undefined) return
      const record = JSON.parse(line) as Record<string, unknown>
      expect(record['outcome']).toBe('failure')
      expect(record['mapped']).toEqual({ intent: 'unavailable' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('records the intent question and its mapped clarity in the Decision audit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'decision-intent-audit-'))
    try {
      const auditPath = join(dir, 'decisions.jsonl')
      const setupResult = await setup(async () => intentReply('clear'), {
        evidence: true,
        effortSelection: 'off',
        modelSwitch: 'off',
      }, 500, true, auditPath)
      declareIntent(setupResult.session, INTENT)
      await setupResult.service.resolveAgentLoopStep(setupResult.input())

      const [line] = readFileSync(auditPath, 'utf8').trim().split('\n')
      expect(line).toBeDefined()
      if (line === undefined) return
      const record = JSON.parse(line) as Record<string, unknown>
      expect(record['outcome']).toBe('success')
      const auditedQuestions = record['questions']
      expect(isRecord(auditedQuestions)).toBe(true)
      if (!isRecord(auditedQuestions)) return
      const auditedIntent = auditedQuestions['intent']
      expect(isRecord(auditedIntent)).toBe(true)
      if (!isRecord(auditedIntent)) return
      const auditedCriteria = auditedIntent['criteria']
      expect(isRecord(auditedCriteria)).toBe(true)
      if (!isRecord(auditedCriteria)) return
      expect(Object.keys(auditedCriteria)).toEqual(['clear', 'unclear'])
      expect(record['answers']).toMatchObject({ intent: { type: 'choice', choice: 'clear' } })
      expect(record['mapped']).toEqual({ intent: 'clear' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('agent-loop model switching', () => {
  const SAME_PROVIDER = [{
    id: 'candidate_1',
    provider: 'base-provider',
    model: 'base-other',
    effort: 'high',
  }]

  it('applies an eligible same-provider switch with the target effort', async () => {
    const setupResult = await setup(async () => loopReply('max', 'candidate_1'), { candidates: SAME_PROVIDER })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    // The effort answer belonged to the previous route and is never carried over.
    expect(outcome.selection).toEqual({
      provider: 'base-provider',
      model: 'base-other',
      reasoningEffort: 'high',
    })
    expect(outcome.status).toBe('applied')
    expect(outcome.telemetry).toMatchObject({
      outcome: 'applied',
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'max' },
        { check: 'route', status: 'suggested', optionId: 'candidate_1' },
      ],
    })
  })

  it('uses the adapter default when the target configures no effort', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {
      candidates: [{ id: 'candidate_1', provider: 'base-provider', model: 'base-other' }],
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.selection).toEqual({ provider: 'base-provider', model: 'base-other' })
    expect(outcome.status).toBe('applied')
  })

  it('keeps the current route while a manual lock is recorded and makes no native call', async () => {
    const setupResult = await setup(async () => loopReply('max', 'candidate_1'), { candidates: SAME_PROVIDER })
    setupResult.setSource('manual')

    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toBeUndefined()
    expect(setupResult.server.requests).toHaveLength(0)
  })

  it('switches again after the user releases the lock to automatic', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    setupResult.setSource('automatic')

    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual({
      provider: 'base-provider',
      model: 'base-other',
      reasoningEffort: 'high',
    })
    expect(outcome.status).toBe('applied')
  })

  it('blocks the switch when the target does not disclose input modalities', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    setupResult.setInfoResolver(async (provider, model) => {
      const info = await resolveModelInfo(provider, model)
      if (model !== 'base-other') return info
      const withoutModalities = { ...info }
      delete withoutModalities.inputModalities
      return withoutModalities
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'modality_unknown',
    })
  })

  it('blocks the switch when the target does not disclose context capacity', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    setupResult.setInfoResolver(async (provider, model) => {
      const info = await resolveModelInfo(provider, model)
      if (model !== 'base-other') return info
      const withoutContext = { ...info }
      delete withoutContext.context
      return withoutContext
    })

    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('shadow')
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'context_unknown',
    })
  })

  it('blocks the switch when the target window cannot hold history, tools, and reserve', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { reserveTokens: 20_000 },
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'context_insufficient',
    })
  })

  it('blocks the switch when the target cannot activate the step tools', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    setupResult.ctx.provide('tools', {
      resolve: async () => { throw new Error('tool activation failed') },
      schemas: () => [],
    } as never)

    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'tools_incompatible',
    })
  })

  it('resolves the step tools with the target selection before switching', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    const selections: Readonly<ModelSelection>[] = []
    setupResult.ctx.provide('tools', {
      resolve: async (request: { modelSelection: Readonly<ModelSelection> }) => {
        selections.push(request.modelSelection)
        return { dispose() {} }
      },
      schemas: () => [],
    } as never)

    await setupResult.service.resolveAgentLoopStep(setupResult.input())
    // The current route's tool set is the capability baseline the target must cover.
    expect(selections).toEqual([
      BASELINE,
      { provider: 'base-provider', model: 'base-other', reasoningEffort: 'high' },
    ])
  })

  it('keeps the current route when target preparation fails', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    setupResult.setPrepareCall(async () => { throw new Error('prepare failed') })

    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('shadow')
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'target_prepare_failed',
    })
  })

  it('reverts an applied switch when the actual request preparation fails', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 1 },
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual({
      provider: 'base-provider',
      model: 'base-other',
      reasoningEffort: 'high',
    })

    const fallback = setupResult.service.fallbackStepSelection({
      agent: setupResult.agent,
      messages: [],
      turn: 2,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: outcome.selection,
      baseline: BASELINE,
      reason: 'prepare_failed',
    })
    // The independent effort answer moves to the baseline route; the failed
    // switch itself is not applied.
    expect(fallback).toEqual({ ...BASELINE, reasoningEffort: 'high' })
    admit(setupResult.session, 2, 1)
    await flush()
    expect(decisions(setupResult.session)[0]).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'applied',
      rejectionCode: 'target_prepare_failed',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'high' },
        { check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'target_prepare_failed' },
      ],
    })
    // The reverted switch spent no quota: the next step may switch again, and
    // a second revert request for the same step is refused.
    expect(setupResult.service.fallbackStepSelection({
      agent: setupResult.agent,
      messages: [],
      turn: 2,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: outcome.selection,
      baseline: BASELINE,
      reason: 'prepare_failed',
    })).toBeUndefined()
    const next = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(next.status).toBe('applied')
  })

  it('uses the owner reselection made while the actual request prepared', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), { candidates: SAME_PROVIDER })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    setupResult.select(LOW)

    const fallback = setupResult.service.fallbackStepSelection({
      agent: setupResult.agent,
      messages: [],
      turn: 2,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: outcome.selection,
      baseline: BASELINE,
      reason: 'prepare_failed',
    })
    expect(fallback).toEqual(LOW)
    admit(setupResult.session, 2, 1)
    await flush()
    expect(decisions(setupResult.session)[0]).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'selection_changed',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
  })

  it('leaves the preparation failure terminal for a selection this Decision did not adopt', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), { candidates: SAME_PROVIDER })
    await setupResult.service.resolveAgentLoopStep(setupResult.input())
    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    const input = {
      agent: setupResult.agent,
      messages: [],
      turn: 2,
      step: 1,
      baseline: BASELINE,
      reason: 'prepare_failed' as const,
    }
    const adopted = { provider: 'base-provider', model: 'base-other', reasoningEffort: brandString<ReasoningEffortId>('high') }
    // A selection this Decision did not adopt is never reverted.
    expect(setupResult.service.fallbackStepSelection({
      ...input,
      signal: new AbortController().signal,
      modelSelection: BASELINE,
    })).toBeUndefined()
    // Cancellation wins over the revert.
    expect(setupResult.service.fallbackStepSelection({
      ...input,
      signal: aborted.signal,
      modelSelection: adopted,
    })).toBeUndefined()
  })

  it('enforces the per-task switch quota', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 1 },
    })
    const first = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 1 }))
    expect(first.status).toBe('applied')
    // The step opened with the switched selection, so it spends the budget.
    admit(setupResult.session, 2, 1)
    const exhausted = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(exhausted.selection).toEqual(BASELINE)
    expect(exhausted.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'switch_quota_exhausted',
    })
  })

  it('enforces the cooldown between switches', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 2, cooldownSteps: 1 },
    })
    const first = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 1 }))
    expect(first.status).toBe('applied')
    admit(setupResult.session, 2, 1)
    const cooldown = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(cooldown.selection).toEqual(BASELINE)
    expect(cooldown.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'switch_cooldown',
    })
    const third = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 3 }))
    expect(third.status).toBe('applied')
  })

  it('still applies an independent effort when the route switch is blocked', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'))
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual({ ...BASELINE, reasoningEffort: 'high' })
    expect(outcome.status).toBe('applied')
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'cross_provider_shadow',
    })
  })

  it('blocks the first switch when the task quota is zero', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 0 },
    })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'switch_quota_exhausted',
    })
  })

  it('counts a switch only once its step opens', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 1 },
    })
    const unopened = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 1 }))
    expect(unopened.status).toBe('applied')
    // The first decision never opened its step, so it spent no switch budget.
    const second = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(second.status).toBe('applied')
    admit(setupResult.session, 2, 2)
    const exhausted = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 3 }))
    expect(exhausted.selection).toEqual(BASELINE)
    expect(exhausted.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'switch_quota_exhausted',
    })
  })

  it('uses a manual reselection made while the target precheck was pending', async () => {
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), { candidates: SAME_PROVIDER })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    setupResult.setPrepareCall(async () => {
      entered.resolve(undefined)
      await release.promise
      return {}
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await entered.promise
    setupResult.select(LOW)
    release.resolve(undefined)
    const outcome = await pending

    expect(outcome.selection).toEqual(LOW)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'selection_changed',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
    expect(outcome.telemetry?.diagnostics).toEqual([
      { check: 'effort', status: 'unavailable', reason: 'selection_changed' },
      { check: 'route', status: 'unavailable', reason: 'selection_changed' },
    ])
    // The invalidated switch spent no quota: releasing the manual lock lets the
    // next step switch again.
    setupResult.setPrepareCall(async config => ({ config, adapterDefaults: {} }))
    setupResult.setSource('automatic')
    const next = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(next.status).toBe('applied')
  })

  it('keeps the effective selection when the target precheck outlives the deadline', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
    }, 30)
    setupResult.setPrepareCall(() => new Promise(() => {}))
    const outcome = await within(
      setupResult.service.resolveAgentLoopStep(setupResult.input()),
      1_000,
      'target precheck deadline',
    )

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('shadow')
    expect(outcome.telemetry).toMatchObject({
      stage: 'agent_loop',
      outcome: 'shadow',
      rejectionCode: 'timeout',
    })
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'timeout',
    })
    // The blocking time is settled after the precheck, not before it.
    expect(outcome.blockingMs).toBeGreaterThanOrEqual(25)
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)[0]?.rejectionCode).toBe('timeout')
  })

  it('ignores a target precheck that settles after the deadline', async () => {
    const release = Promise.withResolvers<unknown>()
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
    }, 30)
    setupResult.setPrepareCall(() => release.promise)
    const outcome = await within(
      setupResult.service.resolveAgentLoopStep(setupResult.input()),
      1_000,
      'late target precheck',
    )
    expect(outcome.telemetry).toMatchObject({ rejectionCode: 'timeout' })

    release.resolve({})
    await flush()
    await flush()
    expect(outcome.selection).toEqual(BASELINE)
    expect(decisions(setupResult.session)).toEqual([])
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)[0]?.rejectionCode).toBe('timeout')
  })

  it('ends the step without a request when cancelled while the target precheck is pending', async () => {
    const entered = Promise.withResolvers<undefined>()
    const setupResult = await setup(async () => loopReply('high', 'candidate_1'), { candidates: SAME_PROVIDER }, 5_000)
    setupResult.setPrepareCall(() => {
      entered.resolve(undefined)
      return new Promise(() => {})
    })
    const controller = new AbortController()
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input({ signal: controller.signal }))
    await entered.promise
    const reason = new Error('cancelled during target precheck')
    controller.abort(reason)

    await expect(within(pending, 1_000, 'target precheck cancellation')).rejects.toBe(reason)
    await flush()
    const records = decisions(setupResult.session)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'cancelled',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
      blocking: true,
    })
    expect(records[0]?.blockingMs).toBeGreaterThanOrEqual(0)
  })

  it('drops a switch when the Agent Session was replaced during the target precheck', async () => {
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<unknown>()
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    setupResult.setPrepareCall(async () => {
      entered.resolve(undefined)
      await release.promise
      return {}
    })
    const pending = setupResult.service.resolveAgentLoopStep(setupResult.input())
    await entered.promise
    const replacement = setupResult.ctx.sessions.create()
    setupResult.setCurrent(undefined)
    setupResult.setSession(replacement)
    release.resolve({})
    const outcome = await pending

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.status).toBe('disabled')
    expect(outcome.telemetry).toBeUndefined()
    admit(setupResult.session)
    await flush()
    expect(decisions(setupResult.session)).toEqual([])
  })

  it('keeps the current route when the claimed input carries an image a text-only target cannot take', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input({
      messages: [createUserMessage({ content: [imageBlock()], source: { kind: 'user' } })],
    }))

    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'input_modality_incompatible',
    })
  })

  it('keeps the current route when the sent history carries a live image', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    setupResult.session.append('turn/start', { turn: 2 })
    setupResult.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'see the screenshot' }, imageBlock()],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'input_modality_incompatible',
    })
  })

  it('allows a switch when every history image is already offloaded', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    setupResult.session.append('turn/start', { turn: 2 })
    setupResult.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'offloaded image follow-up' }, imageBlock(true)],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.status).toBe('applied')
    expect(outcome.selection).toEqual({ provider: 'base-provider', model: 'base-other', reasoningEffort: 'high' })
  })

  it('counts the claimed input against the target window under the target route', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { reserveTokens: 7_800 },
    })
    const stepMessage = (index: number): ReturnType<typeof createUserMessage> => createUserMessage({
      content: [{ type: 'text', text: `step input ${String(index)}` }],
      source: { kind: 'user' },
    })
    // The 8000-token target window holds 100 measured tokens, the 7800 reserve,
    // and ten 10-token claimed messages, but not eleven.
    const fits = await setupResult.service.resolveAgentLoopStep(setupResult.input({
      messages: Array.from({ length: 10 }, (_unused, index) => stepMessage(index)),
    }))
    expect(fits.status).toBe('applied')
    expect(setupResult.measureHeaders.at(-1)).toMatchObject({
      config: { provider: 'base-provider', model: 'base-other', reasoningEffort: 'high' },
    })

    const blocked = await setupResult.service.resolveAgentLoopStep(setupResult.input({
      step: 2,
      messages: Array.from({ length: 11 }, (_unused, index) => stepMessage(index)),
    }))
    expect(blocked.selection).toEqual(BASELINE)
    expect(blocked.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'context_insufficient',
    })
  })

  it('blocks the switch when the target cannot activate a tool the current route resolves', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    const baselineSet = { dispose() {} }
    const targetSet = { dispose() {} }
    setupResult.ctx.provide('tools', {
      resolve: async (request: { modelSelection: Readonly<ModelSelection> }) =>
        request.modelSelection.model === 'base-model' ? baselineSet : targetSet,
      schemas: (_scope: unknown, toolSet: unknown) =>
        toolSet === baselineSet ? [{ name: 'read', description: 'read a file', parameters: {} }] : [],
    } as never)

    const outcome = await setupResult.service.resolveAgentLoopStep(setupResult.input())
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'tools_incomplete',
    })
  })

  it('releases a tool set that arrives after the precheck deadline', async () => {
    const release = Promise.withResolvers<{ dispose(): void }>()
    let disposed = 0
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
    }, 30)
    setupResult.ctx.provide('tools', {
      resolve: async () => release.promise,
      schemas: () => [],
    } as never)
    const outcome = await within(
      setupResult.service.resolveAgentLoopStep(setupResult.input()),
      1_000,
      'target tool deadline',
    )
    expect(outcome.telemetry).toMatchObject({ rejectionCode: 'timeout' })

    release.resolve({ dispose() { disposed += 1 } })
    await flush()
    await flush()
    expect(disposed).toBe(1)
  })

  it('keeps an old session manual lock and resumes automatic routing after an explicit release', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), { candidates: SAME_PROVIDER })
    // A selection recorded before this process: the lock is restored from the log.
    const original = setupResult.ctx.sessions.create()
    seed(original)
    original.append('model/selection', BASELINE)
    const restored = Session.create(
      brandString<SessionId>('restored-manual-lock'),
      original.snapshotEvents(),
    )
    const projection = await setupResult.ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    const model = new AgentModel(() => projection.stateOf(restored), restored, {})
    const unused = (): never => { throw new Error('loop fixture does not drive the Agent') }
    const agent: DecisionLoopAgent = {
      id: restored.id,
      session: restored,
      ctx: setupResult.ctx,
      options: {},
      status: 'idle',
      get inbox() { return unused() },
      model,
      cancel: unused,
      whenIdle: unused,
      runMaintenance: unused,
      send: unused,
      followup: unused,
      steer: unused,
      inject: unused,
    }

    const locked = await setupResult.service.resolveAgentLoopStep(
      setupResult.input({ agent, turn: 2, step: 1 }),
    )
    expect(locked.selection).toEqual(BASELINE)
    expect(locked.status).toBe('disabled')
    expect(setupResult.server.requests).toHaveLength(0)

    model.select(BASELINE, { source: 'automatic' })
    const released = await setupResult.service.resolveAgentLoopStep(
      setupResult.input({ agent, turn: 2, step: 2 }),
    )
    expect(released.status).toBe('applied')
  })
})

describe('one-step authorization and automatic escalation', () => {
  const CANDIDATE = {
    provider: 'base-provider',
    model: 'base-other',
    reasoningEffort: brandString<ReasoningEffortId>('high'),
  } as const
  const SAME_PROVIDER = [{
    id: 'candidate_1',
    provider: 'base-provider',
    model: 'base-other',
    effort: 'high',
  }]

  /** Append one completed tool batch for a step, as the Agent Loop would. */
  function recordBatch(
    session: Session,
    turn: number,
    step: number,
    options: { readonly isError?: boolean; readonly text?: string } = {},
  ): void {
    const callId = brandString<ToolCallId>(`call-${String(turn)}-${String(step)}`)
    session.append('assistant/message', {
      turn,
      step,
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'pwsh', arguments: '{}' }],
        source: { provider: 'base-provider', model: 'base-other' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn, step, callId, name: 'pwsh', arguments: '{}' })
    session.append('tool/result', {
      turn,
      step,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: options.text ?? 'ok' }],
        isError: options.isError ?? false,
      }),
    }, { surfaceOp: 'append' })
  }

  it('restores the original model on the step after a one-step candidate', async () => {
    let calls = 0
    const setupResult = await setup(async () => {
      calls += 1
      return calls === 1
        ? loopReply('keep_current', 'candidate_1')
        : loopReply('keep_current', 'current')
    }, {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 2, oneStep: true },
    })

    const first = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 1 }))
    expect(first.selection).toEqual(CANDIDATE)
    expect(first.status).toBe('applied')
    admit(setupResult.session, 2, 1)
    await flush()

    setupResult.setCurrent(CANDIDATE)
    recordBatch(setupResult.session, 2, 1)
    const second = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(second.selection).toEqual(BASELINE)
    expect(second.status).toBe('fallback')
    expect(second.telemetry).toMatchObject({ outcome: 'abstained' })

    const state = stateOf(setupResult.server.requests[1]?.body)
    expect(state?.['baseline']).toEqual({ provider: 'base-provider', model: 'base-model', effort: 'max' })
    expect(state?.['previousStep']).toEqual({ provider: 'base-provider', model: 'base-other' })
    expect(state?.['switchScope']).toEqual({ appliesTo: 'one_step', restoresTo: 'base-model' })
  })

  it('re-authorizes the same candidate without spending switch quota', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 1, oneStep: true },
    })

    const first = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 1 }))
    expect(first.status).toBe('applied')
    admit(setupResult.session, 2, 1)
    await flush()

    setupResult.setCurrent(CANDIDATE)
    recordBatch(setupResult.session, 2, 1)
    const second = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(second.selection).toEqual(CANDIDATE)
    expect(second.status).toBe('applied')
    admit(setupResult.session, 2, 2)
    await flush()

    setupResult.setCurrent(CANDIDATE)
    recordBatch(setupResult.session, 2, 2)
    const third = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 3 }))
    expect(third.selection).toEqual(CANDIDATE)
    expect(third.telemetry?.diagnostics).not.toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'switch_quota_exhausted',
    })
  })

  it('takes a failed candidate step back without a native call', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 2, oneStep: true },
    })

    await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 1 }))
    admit(setupResult.session, 2, 1)
    await flush()
    setupResult.setCurrent(CANDIDATE)
    recordBatch(setupResult.session, 2, 1, { isError: true })

    const escalated = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(escalated.selection).toEqual(BASELINE)
    expect(escalated.status).toBe('fallback')
    expect(escalated.blockingMs).toBe(0)
    expect(escalated.telemetry).toMatchObject({
      outcome: 'abstained',
      rejectionCode: 'auto_escalated',
      blocking: false,
    })
    // The host restored the route itself; the Decision service was not called.
    expect(setupResult.server.requests).toHaveLength(1)
    await flush()
    expect(decisions(setupResult.session).some(record => record.rejectionCode === 'auto_escalated')).toBe(true)
  })

  it('escalates after a failing test batch as well as a failed tool call', async () => {
    const setupResult = await setup(async () => loopReply('keep_current', 'candidate_1'), {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 2, oneStep: true },
    })

    await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 1 }))
    admit(setupResult.session, 2, 1)
    await flush()
    setupResult.setCurrent(CANDIDATE)
    recordBatch(setupResult.session, 2, 1, { text: '1 failed, 2 passed in 0.01s' })

    const escalated = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(escalated.selection).toEqual(BASELINE)
    expect(escalated.telemetry?.rejectionCode).toBe('auto_escalated')
  })

  it('asks the Decision instead of forcing escalation when escalateOnFailure is off', async () => {
    let calls = 0
    const setupResult = await setup(async () => {
      calls += 1
      return calls === 1
        ? loopReply('keep_current', 'candidate_1')
        : loopReply('keep_current', 'current')
    }, {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 2, oneStep: true, escalateOnFailure: false },
    })

    await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 1 }))
    admit(setupResult.session, 2, 1)
    await flush()
    setupResult.setCurrent(CANDIDATE)
    recordBatch(setupResult.session, 2, 1, { isError: true })

    const second = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(second.selection).toEqual(BASELINE)
    expect(second.telemetry?.rejectionCode).not.toBe('auto_escalated')
    expect(setupResult.server.requests).toHaveLength(2)
  })

  it('keeps a candidate baseline when one-step authorization is off', async () => {
    let calls = 0
    const setupResult = await setup(async () => {
      calls += 1
      return calls === 1
        ? loopReply('keep_current', 'candidate_1')
        : loopReply('keep_current', 'current')
    }, {
      candidates: SAME_PROVIDER,
      modelSwitchLimits: { maxPerTask: 2 },
    })

    await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 1 }))
    admit(setupResult.session, 2, 1)
    await flush()
    setupResult.setCurrent(CANDIDATE)
    recordBatch(setupResult.session, 2, 1)

    const second = await setupResult.service.resolveAgentLoopStep(setupResult.input({ step: 2 }))
    expect(second.selection).toEqual(CANDIDATE)
    const state = stateOf(setupResult.server.requests[1]?.body)
    expect(state?.['baseline']).toEqual({ provider: 'base-provider', model: 'base-other', effort: 'high' })
    expect(state?.['switchScope']).toBeUndefined()
  })
})
