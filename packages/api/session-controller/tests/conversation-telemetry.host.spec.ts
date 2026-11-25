/**
 * Conversation telemetry reads and subscriptions stay bound to one root
 * conversation: the Web value equals the token-meter projection, two readers of
 * the same Session see the same snapshot, and switching conversations aborts
 * the old stream so its late results cannot reach the new view.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import SessionStore, { type Session, type SessionId } from '@deepseek-ai/dsh-session'
import type { ConversationUsage, DecisionTelemetryRecord, TaskRunTiming } from '@deepseek-ai/dsh-token-meter'
import { ApiSessionAgentController } from '../src/agent.ts'
import { ConversationTelemetryController } from '../src/telemetry.ts'

const ROOT_A = brandString<SessionId>('conversation-a')
const ROOT_B = brandString<SessionId>('conversation-b')

function usageOf(root: SessionId, model: string): ConversationUsage {
  return {
    rootSessionId: root,
    models: [{
      provider: 'fixture',
      model,
      uncachedInputTokens: 10,
      outputTokens: 5,
      attempts: 1,
      usageReports: 1,
      missingUsage: 0,
      coverage: 'complete',
      root: {
        uncachedInputTokens: 10,
        outputTokens: 5,
        attempts: 1,
        usageReports: 1,
        missingUsage: 0,
        coverage: 'complete',
      },
      delegated: {
        uncachedInputTokens: 0,
        outputTokens: 0,
        attempts: 0,
        usageReports: 0,
        missingUsage: 0,
        coverage: 'missing',
      },
    }],
    unattributed: {
      root: { attempts: 0, usageReports: 0, missingUsage: 0, missingRoute: 0 },
      delegated: { attempts: 0, usageReports: 0, missingUsage: 0, missingRoute: 0 },
    },
    children: [],
    externalUncovered: 0,
    unavailableChildren: 0,
    persistedDiscovery: 'complete',
  }
}

function runOf(root: number): TaskRunTiming {
  return {
    taskRunId: `turn:${String(root)}`,
    turn: root,
    acceptedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    terminalState: 'completed',
    taskElapsedMs: 1_000,
    incomplete: false,
    decisionBlockingMs: { task_start: 50, agent_loop: 25 },
    decisions: [decisionOf()],
  }
}

function decisionOf(): DecisionTelemetryRecord {
  return {
    decisionId: 'decision:1',
    taskRunId: 'turn:1',
    stage: 'task_start',
    provider: 'decision-provider',
    model: 'decision-model',
    usage: { inputTokens: 12 },
    usageStatus: 'reported',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_000_050,
    blockingMs: 50,
    blocking: true,
    outcome: 'shadow',
  }
}

interface FakeMeter {
  usage: Map<SessionId, ConversationUsage>
  runs: Map<SessionId, TaskRunTiming[]>
  decisions: Map<SessionId, DecisionTelemetryRecord[]>
  reads: number
}

function fakeMeter(sessions: readonly Session[]): FakeMeter {
  const meter: FakeMeter = {
    usage: new Map(sessions.map(session => [session.id, usageOf(session.id, 'model-a')])),
    runs: new Map(sessions.map(session => [session.id, [runOf(1)]])),
    decisions: new Map(sessions.map(session => [session.id, [decisionOf()]])),
    reads: 0,
  }
  return meter
}

function install(ctx: Context, meter: FakeMeter, allowed = true): void {
  ctx.provide('remoteAccess', { allows: () => allowed } as never)
  ctx.provide('tokenMeter', {
    conversationUsage: (session: Session) => {
      meter.reads += 1
      return Promise.resolve(meter.usage.get(session.id))
    },
    taskRuns: (session: Session) => meter.runs.get(session.id) ?? [],
    decisionTelemetry: (session: Session) => meter.decisions.get(session.id) ?? [],
  } as never)
}

async function harness(): Promise<{
  ctx: Context
  controller: ConversationTelemetryController
  a: Session
  b: Session
  meter: FakeMeter
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const a = ctx.sessions.create(ROOT_A, { meta: { cwd: '/workspace' } })
  const b = ctx.sessions.create(ROOT_B, { meta: { cwd: '/workspace' } })
  const meter = fakeMeter([a, b])
  install(ctx, meter)
  return {
    ctx,
    controller: new ConversationTelemetryController(ctx, new ApiSessionAgentController(ctx)),
    a,
    b,
    meter,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('conversation telemetry', () => {
  it('reads the same usage and timing the token meter projects for that root', async () => {
    const { ctx, controller, a, meter } = await harness()
    try {
      const value = await controller.read({ sessionId: ROOT_A }, new AbortController().signal)
      expect(value.sessionId).toBe(ROOT_A)
      expect(value.usage).toEqual(meter.usage.get(ROOT_A))
      expect(value.taskRuns).toEqual(meter.runs.get(ROOT_A))
      expect(value.decisions).toEqual(meter.decisions.get(ROOT_A))
      expect(value.asOfSeq).toBe(a.seq)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('gives two readers of one Session the same opening snapshot', async () => {
    const { ctx, controller } = await harness()
    try {
      const signal = new AbortController().signal
      const first = controller.observe({ sessionId: ROOT_A }, signal)[Symbol.asyncIterator]()
      const second = controller.observe({ sessionId: ROOT_A }, signal)[Symbol.asyncIterator]()
      const [left, right] = await Promise.all([first.next(), second.next()])
      expect(left.value).toEqual(right.value)
      await first.return?.(undefined)
      await second.return?.(undefined)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('publishes a replacement after a relevant committed event', async () => {
    const { ctx, controller, a, meter } = await harness()
    try {
      const abort = new AbortController()
      const frames = controller.observe({ sessionId: ROOT_A }, abort.signal)[Symbol.asyncIterator]()
      const opening = await frames.next()
      expect(opening.value).toMatchObject({ type: 'snapshot', value: { sessionId: ROOT_A } })
      meter.runs.set(ROOT_A, [runOf(1), runOf(2)])
      a.append('model/selection', { provider: 'fixture', model: 'model-a', source: 'manual' })
      const next = await frames.next()
      expect(next.value).toMatchObject({
        type: 'snapshot',
        value: { sessionId: ROOT_A, taskRuns: [{ taskRunId: 'turn:1' }, { taskRunId: 'turn:2' }] },
      })
      abort.abort()
      await frames.return?.(undefined)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('stops an old conversation stream so a late result cannot reach the new view', async () => {
    const { ctx, controller, a, b, meter } = await harness()
    try {
      meter.usage.set(ROOT_B, usageOf(ROOT_B, 'model-b'))
      const firstAbort = new AbortController()
      const oldFrames = controller.observe({ sessionId: ROOT_A }, firstAbort.signal)[Symbol.asyncIterator]()
      await oldFrames.next()
      firstAbort.abort(new Error('switched conversation'))
      // A stream that was released never yields again, whatever its provider does.
      await expect(oldFrames.next()).resolves.toMatchObject({ done: true })

      const newFrames = controller.observe({ sessionId: ROOT_B }, new AbortController().signal)[Symbol.asyncIterator]()
      const opening = await newFrames.next()
      expect(opening.value).toMatchObject({
        type: 'snapshot',
        value: { sessionId: ROOT_B, usage: { rootSessionId: ROOT_B, models: [{ model: 'model-b' }] } },
      })
      // A late event on the old conversation refreshes nothing the new view reads.
      meter.runs.set(ROOT_A, [runOf(9)])
      a.append('model/selection', { provider: 'fixture', model: 'model-a', source: 'manual' })
      await Promise.resolve()
      expect(b.seq).toBe(0)
      await newFrames.return?.(undefined)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects a Session the caller may not access', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    ctx.sessions.create(ROOT_A, { meta: { cwd: '/workspace' } })
    install(ctx, fakeMeter([]), false)
    const controller = new ConversationTelemetryController(ctx, new ApiSessionAgentController(ctx))
    try {
      await expect(controller.read({ sessionId: ROOT_A }, new AbortController().signal))
        .rejects.toMatchObject({ code: 'session/not-found' })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
