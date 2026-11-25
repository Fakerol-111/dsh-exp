/**
 * Web first-prompt routing: one Decision per fresh conversation, serialized
 * with duplicate suppression and attachment admission, while manual
 * reselection, image capability, timeout fallback, cancellation, and off mode
 * keep their established semantics.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, Inbox, InboxTarget, Model, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type MessageId } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { DecisionTelemetryRecord } from '@deepseek-ai/dsh-token-meter'
import * as DecisionRouting from '@deepseek-ai/dsh-decision-routing'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import type { SessionPromptRequest, SessionRequestId } from '../src/types.ts'

const SESSION = brandString<SessionId>('first-prompt-session')
const BASELINE: ModelSelection = { provider: 'fixture', model: 'baseline' }
const ROUTED: ModelSelection = { provider: 'fixture', model: 'routed' }
const MANUAL: ModelSelection = { provider: 'fixture', model: 'manual' }
const NOW = 1_700_000_000_000

/** One recorded structural routing call. */
interface RoutingCall {
  readonly taskRunId: string
  readonly requestId: string
  readonly task: string
  readonly baseline: Readonly<ModelSelection>
}

/** Test double for the optional Decision routing service. */
interface RoutingPort {
  readonly calls: RoutingCall[]
  readonly bound: { readonly agent: Agent; readonly outcome: unknown }[]
  answer: (call: RoutingCall) => Promise<{
    selection: Readonly<ModelSelection>
    status: 'disabled' | 'applied' | 'shadow' | 'fallback'
    telemetry?: DecisionTelemetryRecord
  }>
  resolveTaskStart(input: RoutingCall): Promise<{
    selection: Readonly<ModelSelection>
    status: 'disabled' | 'applied' | 'shadow' | 'fallback'
    telemetry?: DecisionTelemetryRecord
  }>
  bindTaskStart(agent: Agent, outcome: unknown): void
}

/** One Decision telemetry record with the fields the assertions read. */
function telemetry(overrides: Partial<DecisionTelemetryRecord> = {}): DecisionTelemetryRecord {
  return {
    decisionId: 'decision:task-start',
    taskRunId: 'turn:1',
    stage: 'task_start',
    provider: 'decision-provider',
    model: 'decision-model',
    usage: { inputTokens: 12 },
    usageStatus: 'reported',
    startedAt: NOW - 100,
    endedAt: NOW - 50,
    blockingMs: 50,
    blocking: true,
    outcome: 'applied',
    ...overrides,
  }
}

/** Durable inbox double: every mutation is logged as a real splice event. */
function durableInbox(session: Session): Inbox {
  const pending: Record<InboxTarget, ReturnType<typeof createUserMessage>[]> = {
    'next-turn': [],
    'next-step': [],
  }
  const insert = (target: InboxTarget, index: number, message: ReturnType<typeof createUserMessage>): void => {
    pending[target].splice(index, 0, message)
    session.append('agent/inbox/spliced', { target, start: index, inserted: [message] })
  }
  const locate = (messageId: MessageId): { target: InboxTarget; index: number } | undefined => {
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = pending[target].findIndex(message => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }
  return {
    get nextTurn() { return pending['next-turn'] },
    get nextStep() { return pending['next-step'] },
    clear() {
      pending['next-turn'].splice(0)
      pending['next-step'].splice(0)
    },
    append(target, message) { insert(target, pending[target].length, message) },
    prepend(target, message) { insert(target, 0, message) },
    replace(messageId, message) {
      const found = locate(messageId)
      if (found === undefined) return false
      pending[found.target].splice(found.index, 1, message)
      return true
    },
    remove(messageId) {
      const found = locate(messageId)
      if (found === undefined) return false
      pending[found.target].splice(found.index, 1)
      session.append('agent/inbox/spliced', {
        target: found.target, start: found.index, removedCount: 1, inserted: [],
      })
      return true
    },
    splice(target, start, deleteCount, inserted) {
      const removed = pending[target].splice(start, deleteCount, ...inserted)
      session.append('agent/inbox/spliced', {
        target, start, removedCount: deleteCount, inserted,
      })
      return removed
    },
  }
}

/** Model double recording the same durable selection events the real Agent does. */
function modelDouble(session: Session, initial: ModelSelection): Model {
  let current: ModelSelection = { ...initial }
  let source: 'manual' | 'configured' | 'automatic' | null = null
  return {
    current: () => ({ ...current }),
    selectionSource: () => source,
    select(selection, options = {}) {
      const next = options.source ?? 'manual'
      if (next === 'configured' && source === 'manual') return
      current = { ...selection }
      source = next
      session.append('model/selection', { ...selection, source: next })
    },
  }
}

interface Harness {
  readonly ctx: Context
  readonly controller: SessionCommandController
  readonly agent: Agent
  readonly session: Session
  readonly inbox: Inbox
  readonly meter: TokenMeter
  readonly routing: RoutingPort
}

interface ModelInfo {
  readonly provider: string
  readonly id: string
  readonly name: string
  readonly inputModalities: readonly string[]
}

/** One held capability lookup the test settles on its own schedule. */
interface InfoGate {
  readonly modelId: string
  readonly resolve: (value: ModelInfo) => void
  readonly reject: (error: unknown) => void
}

/** Capability facts the fixture provider reports for one model id. */
function infoFor(modelId: string): ModelInfo {
  return {
    provider: 'fixture',
    id: modelId,
    name: modelId,
    inputModalities: modelId === 'text-only' ? ['text'] : ['text', 'image'],
  }
}

async function harness(
  answer?: RoutingPort['answer'],
  admit: (content: readonly unknown[]) => Promise<readonly unknown[]> = content => Promise.resolve(content),
  info: (provider: string, modelId: string) => Promise<ModelInfo> = (provider, modelId) => Promise.resolve({
    provider,
    id: modelId,
    name: modelId,
    inputModalities: modelId === 'text-only' ? ['text'] : ['text', 'image'],
  }),
): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const session = ctx.sessions.create(SESSION, { meta: { cwd: '/workspace' } })
  const inbox = durableInbox(session)
  const model = modelDouble(session, BASELINE)
  const agent = {
    id: session.id,
    session,
    status: 'idle',
    ctx,
    model,
    inbox,
    followup(message: ReturnType<typeof createUserMessage>) { inbox.append('next-turn', message) },
    steer(message: ReturnType<typeof createUserMessage>) { inbox.append('next-step', message) },
    whenIdle: () => Promise.resolve(),
    send() {},
    inject() {},
    cancel() {},
  } as unknown as Agent
  await ctx.agents.register(agent)
  const routing: RoutingPort = {
    calls: [],
    bound: [],
    answer: answer ?? (() => Promise.resolve({ selection: ROUTED, status: 'applied', telemetry: telemetry() })),
    resolveTaskStart(call) {
      this.calls.push(call)
      return this.answer(call)
    },
    bindTaskStart(subject, outcome) {
      this.bound.push({ agent: subject, outcome })
    },
  }
  ctx.provide('decisionRouting', routing as never)
  ctx.provide('attachments', {
    admitPromptContent: admit,
  } as never)
  ctx.provide('fileUploads', {
    resolve: () => undefined,
    bindPrompt: () => ({ commit: () => {}, [Symbol.dispose]: () => {} }),
    retirePrompt: () => {},
    registerAgentResolver: () => () => {},
  } as never)
  ctx.provide('llm', {
    resolveModelInfo: info,
    listProviders: () => [{ id: 'fixture', name: 'fixture' }],
    listModels: () => Promise.resolve([{ id: 'baseline', name: 'baseline' }, { id: 'routed', name: 'routed' }]),
  } as never)
  ctx.provide('workspaceRegistry', {
    get: () => undefined,
    list: () => [],
    archivedSessionIds: [],
  } as never)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => BASELINE,
    saveSelection: () => Promise.resolve(),
  } as never)
  await ctx.plugin(TokenMeter)
  const agents = new ApiSessionAgentController(ctx)
  return {
    ctx,
    controller: new SessionCommandController(ctx, agents, '/workspace'),
    agent,
    session,
    inbox,
    meter: ctx.get('tokenMeter') as TokenMeter,
    routing,
  }
}

function promptRequest(
  requestId: string,
  text: string,
  content: SessionPromptRequest['content'] = [{ type: 'text', text }],
) {
  return {
    requestId: brandString<SessionRequestId>(requestId),
    sessionId: SESSION,
    mode: 'queue' as const,
    content,
  }
}

/** Count the durable first-task Decision records for turn 1. */
function taskStartRecords(session: Session): DecisionTelemetryRecord[] {
  return session.snapshotEvents(SessionLogOffset(0))
    .flatMap(event => event.type === 'decision/telemetry' ? [event.data] : [])
    .filter(record => record.stage === 'task_start')
}

/** Let the meter append the live task snapshot queued after each turn boundary. */
const drain = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })

/** Controlled wall and monotonic clocks shared by the submission and the meter. */
function controlClock() {
  let mono = 1_000
  let wall = NOW
  const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => mono)
  const wallClock = vi.spyOn(Date, 'now').mockImplementation(() => wall)
  return {
    advance(ms: number): void {
      mono += ms
      wall += ms
    },
    get mono(): number { return mono },
    get wall(): number { return wall },
    restore(): void {
      monotonic.mockRestore()
      wallClock.mockRestore()
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Web first-prompt routing', () => {
  it('performs no Decision call when an empty conversation is created', async () => {
    const { ctx, controller, agent, routing } = await harness()
    try {
      vi.spyOn((controller as unknown as { agents: ApiSessionAgentController }).agents, 'createSession')
        .mockResolvedValue({ agent, agentPreset: undefined })
      await expect(controller.create({ cwd: '/workspace' })).resolves.toMatchObject({ sessionId: SESSION })
      expect(routing.calls).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('admits one prompt for a repeated request id and makes one task-start Decision', async () => {
    const { ctx, controller, agent, inbox, routing, session } = await harness()
    try {
      const request = promptRequest('same-request', 'hello')
      const source = { kind: 'user' as const, rpcId: request.requestId }
      const [first, second] = await Promise.all([
        controller.prompt(request, source),
        controller.prompt(request, source),
      ])
      expect(first).toEqual({ accepted: true })
      expect(second).toEqual({ accepted: true })
      expect(routing.calls).toHaveLength(1)
      expect(inbox.nextTurn).toHaveLength(1)
      expect(taskStartRecords(session)).toHaveLength(1)
      expect(agent.model.current()).toEqual(ROUTED)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps concurrent distinct submissions in order and routes only the first', async () => {
    const { ctx, controller, agent, inbox, routing } = await harness()
    try {
      const first = promptRequest('first-request', 'first')
      const second = promptRequest('second-request', 'second')
      await Promise.all([
        controller.prompt(first, { kind: 'user', rpcId: first.requestId }),
        controller.prompt(second, { kind: 'user', rpcId: second.requestId }),
      ])
      expect(routing.calls).toHaveLength(1)
      expect(routing.calls[0]?.requestId).toBe('first-request')
      expect(inbox.nextTurn.map(message => message.content[0]))
        .toEqual([{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }])
      expect(agent.model.current()).toEqual(ROUTED)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('sends every later submission to the Agent Loop without another task-start Decision', async () => {
    const { ctx, controller, inbox, routing } = await harness()
    try {
      const first = promptRequest('first-request', 'first')
      await controller.prompt(first, { kind: 'user', rpcId: first.requestId })
      const second = promptRequest('second-request', 'second')
      await controller.prompt(second, { kind: 'user', rpcId: second.requestId })
      expect(routing.calls).toHaveLength(1)
      expect(inbox.nextTurn).toHaveLength(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps the baseline route when an applied model cannot receive the submitted image', async () => {
    const { ctx, controller, agent, routing, session } = await harness(() => Promise.resolve({
      selection: { provider: 'fixture', model: 'text-only' },
      status: 'applied',
      telemetry: telemetry({ model: 'text-only' }),
    }))
    try {
      const request = promptRequest('image-request', 'image', [{
        type: 'image',
        mediaType: 'image/png',
        data: 'AA==',
      }])
      await expect(controller.prompt(request, { kind: 'user', rpcId: request.requestId }))
        .resolves.toEqual({ accepted: true })
      expect(routing.calls).toHaveLength(1)
      expect(agent.model.current()).toEqual(BASELINE)
      expect(taskStartRecords(session)[0]).toMatchObject({
        outcome: 'unavailable',
        rejectionCode: 'input_modality_incompatible',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('lets a manual reselection made during the Decision wait win', async () => {
    let release: ((value: Awaited<ReturnType<RoutingPort['answer']>>) => void) | undefined
    const { ctx, controller, agent, routing, session } = await harness(() => new Promise((resolve) => {
      release = resolve
    }))
    try {
      const request = promptRequest('manual-request', 'hello')
      const pending = controller.prompt(request, { kind: 'user', rpcId: request.requestId })
      await vi.waitFor(() => { expect(routing.calls).toHaveLength(1) })
      agent.model.select(MANUAL, { source: 'manual' })
      release?.({ selection: ROUTED, status: 'applied', telemetry: telemetry() })
      await expect(pending).resolves.toEqual({ accepted: true })
      expect(agent.model.current()).toEqual(MANUAL)
      expect(taskStartRecords(session)[0]).toMatchObject({
        outcome: 'unavailable',
        rejectionCode: 'selection_changed',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects an image prompt whose manual route cannot receive images', async () => {
    let release: ((value: Awaited<ReturnType<RoutingPort['answer']>>) => void) | undefined
    const { ctx, controller, agent, inbox, routing, session, meter } = await harness(() => new Promise((resolve) => {
      release = resolve
    }))
    const clock = controlClock()
    try {
      const request = promptRequest('manual-image', 'image', [{
        type: 'image',
        mediaType: 'image/png',
        data: 'AA==',
      }])
      const pending = controller.prompt(request, { kind: 'user', rpcId: request.requestId })
      await vi.waitFor(() => { expect(routing.calls).toHaveLength(1) })
      clock.advance(300)
      agent.model.select({ provider: 'fixture', model: 'text-only' }, { source: 'manual' })
      release?.({ selection: ROUTED, status: 'applied', telemetry: telemetry() })
      await expect(pending).rejects.toMatchObject({ code: 'session/attachment-invalid' })
      expect(inbox.nextTurn).toHaveLength(0)
      // No turn opened, so the entry settles the submission it accepted.
      const settled = meter.taskRuns(session)
      expect(settled).toMatchObject([{
        taskRunId: expect.stringMatching(/^submit:/) as string,
        terminalState: 'error',
        incomplete: false,
        taskElapsedMs: 300,
      }])
      expect(settled.some(run => run.taskRunId === 'turn:1')).toBe(false)
      // The Decision the submission already received stays with its settled run.
      expect(meter.decisionTelemetry(session)[0]?.taskRunId).toBe(settled[0]?.taskRunId)
    } finally {
      clock.restore()
      await ctx.fiber.dispose()
    }
  })

  it('rechecks a manual reselection made during the image capability query', async () => {
    let releaseInfo: ((value: ModelInfo) => void) | undefined
    const { ctx, controller, agent, inbox, session, meter } = await harness(
      undefined,
      content => Promise.resolve(content),
      (provider, modelId) => modelId === 'routed'
        ? new Promise<ModelInfo>((resolve) => { releaseInfo = resolve })
        : Promise.resolve({
          provider,
          id: modelId,
          name: modelId,
          inputModalities: modelId === 'text-only' ? ['text'] : ['text', 'image'],
        }),
    )
    try {
      const request = promptRequest('image-reselect', 'image', [{
        type: 'image',
        mediaType: 'image/png',
        data: 'AA==',
      }])
      const pending = controller.prompt(request, { kind: 'user', rpcId: request.requestId })
      await vi.waitFor(() => { expect(releaseInfo).toBeDefined() })
      // The user picks a text-only model while the routed model's capability
      // answer is still pending.
      agent.model.select({ provider: 'fixture', model: 'text-only' }, { source: 'manual' })
      releaseInfo?.({ provider: 'fixture', id: 'routed', name: 'routed', inputModalities: ['text', 'image'] })
      await expect(pending).rejects.toMatchObject({ code: 'session/attachment-invalid' })
      expect(inbox.nextTurn).toHaveLength(0)
      expect(agent.model.current()).toEqual({ provider: 'fixture', model: 'text-only' })
      expect(meter.taskRuns(session).some(run => run.taskRunId === 'turn:1')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([
    { late: 'success', settle: 'resolve' as const },
    { late: 'failure', settle: 'reject' as const },
  ])('ends a cancellation while the image capability query is pending ($late)', async ({ settle }) => {
    const gates: InfoGate[] = []
    let decisionCall = 0
    const { ctx, controller, agent, inbox, session, meter } = await harness(
      () => {
        decisionCall += 1
        return Promise.resolve({
          selection: ROUTED,
          status: 'applied' as const,
          telemetry: telemetry({ decisionId: `decision:${decisionCall}` }),
        })
      },
      content => Promise.resolve(content),
      (_provider, modelId) => modelId === 'routed' || modelId === 'manual'
        ? new Promise<ModelInfo>((resolve, reject) => {
          gates.push({ modelId, resolve, reject })
        })
        : Promise.resolve(infoFor(modelId)),
    )
    const clock = controlClock()
    const abort = new AbortController()
    try {
      const first = promptRequest('cancel-image', 'image', [{
        type: 'image',
        mediaType: 'image/png',
        data: 'AA==',
      }])
      const pending = controller.prompt(first, { kind: 'user', rpcId: first.requestId }, abort.signal)
      await vi.waitFor(() => { expect(gates).toHaveLength(1) })
      clock.advance(250)
      abort.abort(new Error('client cancelled'))
      // The held query is never released: cancellation still ends the wait
      // with the caller's own reason.
      await expect(pending).rejects.toThrow('client cancelled')
      expect(inbox.nextTurn).toHaveLength(0)
      expect(agent.model.current()).toEqual(BASELINE)

      const cancelled = meter.taskRuns(session)
      expect(cancelled).toHaveLength(1)
      expect(cancelled[0]).toMatchObject({
        taskRunId: expect.stringMatching(/^submit:/) as string,
        terminalState: 'aborted',
        incomplete: false,
        taskElapsedMs: 250,
      })
      // The Decision stays with the settled submission; its blocking and end
      // time cover the wait up to cancellation, and it never reads as an
      // applied suggestion.
      expect(meter.decisionTelemetry(session)).toMatchObject([{
        decisionId: 'decision:1',
        taskRunId: cancelled[0]?.taskRunId,
        provider: 'decision-provider',
        model: 'decision-model',
        blockingMs: 250,
        endedAt: clock.wall,
        usage: { inputTokens: 12 },
        usageStatus: 'reported',
        outcome: 'unavailable',
        rejectionCode: 'cancelled',
        diagnostics: [
          { check: 'effort', status: 'unavailable', reason: 'cancelled' },
          { check: 'route', status: 'unavailable', reason: 'cancelled' },
        ],
      }])
      expect(cancelled[0]?.decisionBlockingMs.task_start).toBe(250)

      // A held query does not keep the session's admission order.
      clock.advance(100)
      const second = promptRequest('after-cancel', 'text only')
      await expect(controller.prompt(second, { kind: 'user', rpcId: second.requestId }))
        .resolves.toEqual({ accepted: true })
      expect(inbox.nextTurn).toHaveLength(1)
      expect(agent.model.current()).toEqual(ROUTED)

      // Releasing the abandoned query, successfully or not, changes nothing.
      const decisions = meter.decisionTelemetry(session).length
      const runs = meter.taskRuns(session).length
      if (settle === 'resolve') gates[0]?.resolve(infoFor('routed'))
      else gates[0]?.reject(new Error('adapter failed after cancellation'))
      await drain()
      expect(inbox.nextTurn).toHaveLength(1)
      expect(agent.model.current()).toEqual(ROUTED)
      expect(meter.taskRuns(session)).toHaveLength(runs)
      expect(meter.decisionTelemetry(session)).toHaveLength(decisions)
      expect(meter.decisionTelemetry(session)[0]).toMatchObject({
        outcome: 'unavailable',
        rejectionCode: 'cancelled',
      })
      expect(meter.taskRuns(session)[0]?.taskElapsedMs).toBe(250)
    } finally {
      clock.restore()
      await ctx.fiber.dispose()
    }
  })

  it('counts the image capability wait in Decision blocking without adding it twice', async () => {
    let releaseDecision: ((value: Awaited<ReturnType<RoutingPort['answer']>>) => void) | undefined
    const gates: InfoGate[] = []
    const { ctx, controller, agent, inbox, session, meter } = await harness(
      () => new Promise((resolve) => { releaseDecision = resolve }),
      content => Promise.resolve(content),
      (_provider, modelId) => modelId === 'routed' || modelId === 'manual'
        ? new Promise<ModelInfo>((resolve, reject) => {
          gates.push({ modelId, resolve, reject })
        })
        : Promise.resolve(infoFor(modelId)),
    )
    const clock = controlClock()
    try {
      const entryWall = clock.wall
      const request = promptRequest('image-blocking', 'image', [{
        type: 'image',
        mediaType: 'image/png',
        data: 'AA==',
      }])
      const pending = controller.prompt(request, { kind: 'user', rpcId: request.requestId })
      await vi.waitFor(() => { expect(releaseDecision).toBeDefined() })
      clock.advance(50)
      releaseDecision?.({ selection: ROUTED, status: 'applied', telemetry: telemetry() })
      await vi.waitFor(() => { expect(gates).toHaveLength(1) })
      clock.advance(400)
      gates[0]?.resolve(infoFor('routed'))
      await expect(pending).resolves.toEqual({ accepted: true })
      expect(agent.model.current()).toEqual(ROUTED)
      expect(inbox.nextTurn).toHaveLength(1)

      // 50 ms Decision plus 400 ms capability lookup settle one record.
      expect(taskStartRecords(session)).toMatchObject([{
        decisionId: 'decision:task-start',
        blockingMs: 450,
        endedAt: clock.wall,
        usage: { inputTokens: 12 },
        usageStatus: 'reported',
      }])

      clock.advance(50)
      session.append('turn/start', { turn: 1 })
      inbox.splice('next-turn', 0, 1, [])
      clock.advance(100)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await drain()

      const run = meter.taskRuns(session).find(entry => entry.taskRunId === 'turn:1')
      // The task elapses 600 ms end to end; its 450 ms blocking is part of
      // that time, not an addition.
      expect(run).toMatchObject({
        acceptedAt: entryWall,
        terminalState: 'completed',
        taskElapsedMs: 600,
        decisionBlockingMs: { task_start: 450, agent_loop: 0 },
      })
      expect(run?.decisions).toHaveLength(1)
      expect(run?.decisions[0]).toMatchObject({
        decisionId: 'decision:task-start',
        blockingMs: 450,
      })
    } finally {
      clock.restore()
      await ctx.fiber.dispose()
    }
  })

  it('includes a reselection recheck wait in Decision blocking', async () => {
    let releaseDecision: ((value: Awaited<ReturnType<RoutingPort['answer']>>) => void) | undefined
    const gates: InfoGate[] = []
    const { ctx, controller, agent, inbox, session } = await harness(
      () => new Promise((resolve) => { releaseDecision = resolve }),
      content => Promise.resolve(content),
      (_provider, modelId) => modelId === 'routed' || modelId === 'manual'
        ? new Promise<ModelInfo>((resolve, reject) => {
          gates.push({ modelId, resolve, reject })
        })
        : Promise.resolve(infoFor(modelId)),
    )
    const clock = controlClock()
    try {
      const request = promptRequest('image-recheck', 'image', [{
        type: 'image',
        mediaType: 'image/png',
        data: 'AA==',
      }])
      const pending = controller.prompt(request, { kind: 'user', rpcId: request.requestId })
      await vi.waitFor(() => { expect(releaseDecision).toBeDefined() })
      clock.advance(50)
      releaseDecision?.({ selection: ROUTED, status: 'applied', telemetry: telemetry() })
      await vi.waitFor(() => { expect(gates).toHaveLength(1) })
      // The user reselects while the routed model's answer is pending, so the
      // check restarts for the manual model and both waits block the entry.
      clock.advance(300)
      agent.model.select(MANUAL, { source: 'manual' })
      gates[0]?.resolve(infoFor('routed'))
      await vi.waitFor(() => { expect(gates).toHaveLength(2) })
      expect(gates[1]?.modelId).toBe('manual')
      clock.advance(100)
      gates[1]?.resolve(infoFor('manual'))

      await expect(pending).resolves.toEqual({ accepted: true })
      expect(agent.model.current()).toEqual(MANUAL)
      expect(inbox.nextTurn).toHaveLength(1)
      expect(taskStartRecords(session)).toMatchObject([{
        blockingMs: 450,
        endedAt: clock.wall,
        outcome: 'unavailable',
        rejectionCode: 'selection_changed',
        usage: { inputTokens: 12 },
        usageStatus: 'reported',
      }])
    } finally {
      clock.restore()
      await ctx.fiber.dispose()
    }
  })

  it('falls back to the baseline when the Decision times out', async () => {
    const { ctx, controller, agent, routing, session } = await harness(() => Promise.resolve({
      selection: BASELINE,
      status: 'fallback',
      telemetry: telemetry({ outcome: 'unavailable', rejectionCode: 'timeout', usage: undefined, usageStatus: 'missing' }),
    }))
    try {
      const request = promptRequest('timeout-request', 'hello')
      await expect(controller.prompt(request, { kind: 'user', rpcId: request.requestId }))
        .resolves.toEqual({ accepted: true })
      expect(routing.calls).toHaveLength(1)
      expect(agent.model.current()).toEqual(BASELINE)
      expect(taskStartRecords(session)[0]?.rejectionCode).toBe('timeout')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('settles a cancelled first submission and starts the next one from its own acceptance', async () => {
    let release: ((value: Awaited<ReturnType<RoutingPort['answer']>>) => void) | undefined
    const { ctx, controller, agent, inbox, routing, session, meter } = await harness(() => new Promise((resolve) => {
      release = resolve
    }))
    const clock = controlClock()
    const abort = new AbortController()
    try {
      const first = promptRequest('cancel-request', 'hello')
      const pending = controller.prompt(first, { kind: 'user', rpcId: first.requestId }, abort.signal)
      await vi.waitFor(() => { expect(routing.calls).toHaveLength(1) })
      clock.advance(250)
      abort.abort(new Error('client cancelled'))
      release?.({ selection: ROUTED, status: 'applied', telemetry: telemetry() })
      await expect(pending).rejects.toThrow('client cancelled')
      expect(inbox.nextTurn).toHaveLength(0)
      expect(agent.model.current()).toEqual(BASELINE)

      const cancelled = meter.taskRuns(session)
      expect(cancelled).toHaveLength(1)
      expect(cancelled[0]).toMatchObject({
        taskRunId: expect.stringMatching(/^submit:/) as string,
        terminalState: 'aborted',
        incomplete: false,
        taskElapsedMs: 250,
      })
      expect(meter.taskRuns(session).some(run => run.taskRunId === 'turn:1')).toBe(false)
      // The Decision that settled after cancellation keeps its known usage on
      // the cancelled submission instead of a turn it never opened, and its
      // result reads as cancelled rather than applied.
      expect(meter.decisionTelemetry(session)).toMatchObject([{
        decisionId: 'decision:task-start',
        taskRunId: cancelled[0]?.taskRunId,
        provider: 'decision-provider',
        model: 'decision-model',
        usage: { inputTokens: 12 },
        usageStatus: 'reported',
        blockingMs: 250,
        outcome: 'unavailable',
        rejectionCode: 'cancelled',
        diagnostics: [
          { check: 'effort', status: 'unavailable', reason: 'cancelled' },
          { check: 'route', status: 'unavailable', reason: 'cancelled' },
        ],
      }])

      clock.advance(100)
      const entryMono = clock.mono
      const entryWall = clock.wall
      const second = promptRequest('retry-request', 'hello again')
      const retry = controller.prompt(second, { kind: 'user', rpcId: second.requestId })
      await vi.waitFor(() => { expect(routing.calls).toHaveLength(2) })
      clock.advance(40)
      release?.({ selection: ROUTED, status: 'applied', telemetry: telemetry({ decisionId: 'decision:retry' }) })
      await expect(retry).resolves.toEqual({ accepted: true })
      expect(inbox.nextTurn).toHaveLength(1)

      clock.advance(60)
      session.append('turn/start', { turn: 1 })
      clock.advance(100)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await drain()
      const runs = meter.taskRuns(session)
      expect(runs.filter(run => run.taskRunId === 'turn:1')).toHaveLength(1)
      expect(runs.find(run => run.taskRunId === 'turn:1')).toMatchObject({
        acceptedAt: entryWall,
        terminalState: 'completed',
        taskElapsedMs: clock.mono - entryMono,
      })
      // The cancelled submission keeps its own start and elapsed time.
      expect(runs.find(run => run.taskRunId === cancelled[0]?.taskRunId)?.taskElapsedMs).toBe(250)
    } finally {
      clock.restore()
      await ctx.fiber.dispose()
    }
  })

  it('counts each later submission’s admission wait in its own task run', async () => {
    const gates: (() => void)[] = []
    const { ctx, controller, session, meter, inbox } = await harness(
      undefined,
      content => new Promise<readonly unknown[]>((resolve) => {
        gates.push(() => { resolve(content) })
      }),
    )
    const clock = controlClock()
    try {
      const first = promptRequest('first-wait', 'first')
      const firstEntry = clock.wall
      const firstPrompt = controller.prompt(first, { kind: 'user', rpcId: first.requestId })
      await vi.waitFor(() => { expect(gates).toHaveLength(1) })
      clock.advance(180)
      gates.shift()?.()
      await expect(firstPrompt).resolves.toEqual({ accepted: true })

      clock.advance(120)
      const second = promptRequest('second-wait', 'second')
      const secondEntry = clock.wall
      const secondPrompt = controller.prompt(second, { kind: 'user', rpcId: second.requestId })
      await vi.waitFor(() => { expect(gates).toHaveLength(1) })
      clock.advance(200)
      gates.shift()?.()
      await expect(secondPrompt).resolves.toEqual({ accepted: true })

      clock.advance(200)
      session.append('turn/start', { turn: 1 })
      // The turn claims its queued message after opening its boundary.
      inbox.splice('next-turn', 0, 1, [])
      clock.advance(100)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      session.append('turn/start', { turn: 2 })
      inbox.splice('next-turn', 0, 1, [])
      clock.advance(100)
      session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      await drain()

      const runs = meter.taskRuns(session)
      expect(runs).toMatchObject([
        { taskRunId: 'turn:1', acceptedAt: firstEntry, terminalState: 'completed' },
        { taskRunId: 'turn:2', acceptedAt: secondEntry, terminalState: 'completed' },
      ])
      expect(runs[0]?.taskElapsedMs).toBe(800)
      expect(runs[1]?.taskElapsedMs).toBe(600)
    } finally {
      clock.restore()
      await ctx.fiber.dispose()
    }
  })

  it('associates concurrent submissions with their own entry acceptance', async () => {
    const gates: (() => void)[] = []
    const { ctx, controller, session, meter, inbox } = await harness(
      undefined,
      content => new Promise<readonly unknown[]>((resolve) => {
        gates.push(() => { resolve(content) })
      }),
    )
    const clock = controlClock()
    try {
      const first = promptRequest('concurrent-a', 'a')
      const firstEntry = clock.wall
      const firstPrompt = controller.prompt(first, { kind: 'user', rpcId: first.requestId })
      await vi.waitFor(() => { expect(gates).toHaveLength(1) })
      clock.advance(50)
      const second = promptRequest('concurrent-b', 'b')
      const secondEntry = clock.wall
      const secondPrompt = controller.prompt(second, { kind: 'user', rpcId: second.requestId })
      await vi.waitFor(() => { expect(gates).toHaveLength(2) })
      // Intake finishes in reverse order; the commit keeps arrival order.
      gates[1]?.()
      clock.advance(25)
      gates[0]?.()
      await expect(firstPrompt).resolves.toEqual({ accepted: true })
      await expect(secondPrompt).resolves.toEqual({ accepted: true })

      clock.advance(25)
      session.append('turn/start', { turn: 1 })
      inbox.splice('next-turn', 0, 1, [])
      clock.advance(100)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      session.append('turn/start', { turn: 2 })
      inbox.splice('next-turn', 0, 1, [])
      clock.advance(100)
      session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      await drain()

      const runs = meter.taskRuns(session)
      expect(runs).toMatchObject([
        { taskRunId: 'turn:1', acceptedAt: firstEntry, terminalState: 'completed' },
        { taskRunId: 'turn:2', acceptedAt: secondEntry, terminalState: 'completed' },
      ])
      expect(runs[0]?.taskElapsedMs).toBe(200)
      expect(runs[1]?.taskElapsedMs).toBe(250)
    } finally {
      clock.restore()
      await ctx.fiber.dispose()
    }
  })

  it('makes zero native Decision calls in off mode and still records task time', async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error('native Decision must not be called')))
    vi.stubGlobal('fetch', fetchSpy)
    const clock = controlClock()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('llm', {} as never)
    await ctx.plugin(DecisionRouting, { enabled: false })
    const session = ctx.sessions.create(SESSION, { meta: { cwd: '/workspace' } })
    const inbox = durableInbox(session)
    const agent = {
      id: session.id,
      session,
      status: 'idle',
      ctx,
      model: modelDouble(session, BASELINE),
      inbox,
      followup(message: ReturnType<typeof createUserMessage>) { inbox.append('next-turn', message) },
      steer(message: ReturnType<typeof createUserMessage>) { inbox.append('next-step', message) },
      whenIdle: () => Promise.resolve(),
      send() {},
      inject() {},
      cancel() {},
    } as unknown as Agent
    await ctx.agents.register(agent)
    ctx.provide('attachments', { admitPromptContent: (content: readonly unknown[]) => Promise.resolve(content) } as never)
    ctx.provide('fileUploads', {
      resolve: () => undefined,
      bindPrompt: () => ({ commit: () => {}, [Symbol.dispose]: () => {} }),
      retirePrompt: () => {},
      registerAgentResolver: () => () => {},
    } as never)
    await ctx.plugin(TokenMeter)
    const controller = new SessionCommandController(ctx, new ApiSessionAgentController(ctx), '/workspace')
    try {
      const request = promptRequest('off-request', 'hello')
      const entryWall = clock.wall
      await expect(controller.prompt(request, { kind: 'user', rpcId: request.requestId }))
        .resolves.toEqual({ accepted: true })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(inbox.nextTurn).toHaveLength(1)
      expect(agent.model.current()).toEqual(BASELINE)
      clock.advance(50)
      session.append('turn/start', { turn: 1 })
      clock.advance(100)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await drain()
      const runs = (ctx.get('tokenMeter') as TokenMeter).taskRuns(session)
      expect(runs).toMatchObject([{
        taskRunId: 'turn:1',
        turn: 1,
        acceptedAt: entryWall,
        terminalState: 'completed',
        taskElapsedMs: 150,
      }])
    } finally {
      clock.restore()
      vi.unstubAllGlobals()
      await ctx.fiber.dispose()
    }
  })
})
