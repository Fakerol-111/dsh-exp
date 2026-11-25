import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent, SessionHeader, TurnEndReason } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { TaskRunClock } from '../src/task-timing.ts'
import type { DecisionTelemetryRecord, DecisionUsage, TaskRunTiming } from '@deepseek-ai/dsh-token-meter/client'
import {
  mergeDecisionRecords,
  taskTimingProjectionDefinition,
  taskTimingRuns,
  withDecisionTelemetry,
} from '../src/task-timing.ts'

function start(turn: number, seq: number, time: number): SessionEvent<'turn/start'> {
  return { type: 'turn/start', seq: SessionSeq(seq), time, data: { turn } }
}

function end(turn: number, seq: number, time: number, reason: TurnEndReason): SessionEvent<'turn/end'> {
  return { type: 'turn/end', seq: SessionSeq(seq), time, data: { turn, reason } }
}

function queuedMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function splice(
  seq: number,
  time: number,
  target: 'next-turn' | 'next-step',
  start: number,
  removedCount: number,
  inserted: UserMessage[],
  outcome?: 'canceled',
): SessionEvent<'agent/inbox/spliced'> {
  return {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(seq),
    time,
    data: {
      target,
      start,
      ...removedCount === 0 ? {} : { removedCount },
      inserted,
      ...outcome === undefined ? {} : { outcome },
    },
  }
}

async function header(): Promise<SessionHeader> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  return ctx.sessions.create().header
}

const EMPTY_USAGE: DecisionUsage = { inputTokens: 0 }

function decision(
  decisionId: string,
  taskRunId: string,
  stage: 'task_start' | 'agent_loop',
  blockingMs: number,
  blocking = true,
): DecisionTelemetryRecord {
  return {
    decisionId,
    taskRunId,
    stage,
    provider: 'alibaba',
    model: 'decision-model-preview',
    usage: EMPTY_USAGE,
    usageStatus: 'reported',
    startedAt: 1,
    endedAt: 1 + blockingMs,
    blockingMs,
    blocking,
    outcome: blocking ? 'applied' : 'shadow',
  }
}

describe('task timing projection', () => {
  it('keeps a non-negative elapsed for a completed run when wall time moves backwards', async () => {
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(0))
    const next = [
      start(1, 0, 1_000),
      end(1, 1, 900, { kind: 'completed' }),
    ].reduce(taskTimingProjectionDefinition.apply, state)
    expect(taskTimingRuns(next)[0]).toMatchObject({
      terminalState: 'completed',
      incomplete: false,
      taskElapsedMs: 0,
    })
  })

  it('records a normal completion with durable start/end and elapsed time', async () => {
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(0))
    const next = [start(1, 0, 1_000), end(1, 1, 42_000, { kind: 'completed' })]
      .reduce(taskTimingProjectionDefinition.apply, state)
    expect(taskTimingRuns(next)).toEqual([{
      taskRunId: 'turn:1',
      turn: 1,
      acceptedAt: 1_000,
      endedAt: 42_000,
      terminalState: 'completed',
      taskElapsedMs: 41_000,
      incomplete: false,
      decisionBlockingMs: { task_start: 0, agent_loop: 0 },
      decisions: [],
    }])
  })

  it('records failure and cancellation terminal states', async () => {
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(0))
    const failed = [start(1, 0, 10), end(1, 1, 20, { kind: 'error', error: { code: 'SERVER', message: 'down' } })]
      .reduce(taskTimingProjectionDefinition.apply, state)
    expect(taskTimingRuns(failed)[0]).toMatchObject({ terminalState: 'error', incomplete: false, taskElapsedMs: 10 })

    const aborted = [start(2, 0, 30), end(2, 1, 45, { kind: 'aborted', reason: { kind: 'user' } })]
      .reduce(taskTimingProjectionDefinition.apply, state)
    expect(taskTimingRuns(aborted)[0]).toMatchObject({ terminalState: 'aborted', incomplete: false, taskElapsedMs: 15 })
  })

  it('marks an open run incomplete without inventing an end time', async () => {
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(0))
    const next = taskTimingProjectionDefinition.apply(state, start(1, 0, 1_000))
    expect(taskTimingRuns(next)).toEqual([{
      taskRunId: 'turn:1',
      turn: 1,
      acceptedAt: 1_000,
      terminalState: 'running',
      incomplete: true,
      decisionBlockingMs: { task_start: 0, agent_loop: 0 },
      decisions: [],
    }])
  })

  it('ignores inherited fork events and keeps only own turns', async () => {
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(2))
    const next = [
      start(1, 0, 1_000),
      end(1, 1, 2_000, { kind: 'completed' }),
      start(2, 2, 3_000),
      end(2, 3, 3_500, { kind: 'completed' }),
    ].reduce(taskTimingProjectionDefinition.apply, state)
    expect(taskTimingRuns(next)).toHaveLength(1)
    expect(taskTimingRuns(next)[0]).toMatchObject({ turn: 2, acceptedAt: 3_000, taskElapsedMs: 500 })
  })

  it('uses the durable queue acceptance time before turn/start', async () => {
    const message = queuedMessage('queued')
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(0))
    const next = [
      splice(0, 500, 'next-turn', 0, 0, [message]),
      start(1, 1, 1_000),
      splice(2, 1_100, 'next-turn', 0, 1, []),
      end(1, 3, 2_000, { kind: 'completed' }),
    ].reduce(taskTimingProjectionDefinition.apply, state)
    expect(taskTimingRuns(next)).toEqual([{
      taskRunId: 'turn:1',
      turn: 1,
      acceptedAt: 500,
      endedAt: 2_000,
      terminalState: 'completed',
      taskElapsedMs: 1_500,
      incomplete: false,
      decisionBlockingMs: { task_start: 0, agent_loop: 0 },
      decisions: [],
    }])
  })

  it('records queued submissions canceled before any turn starts', async () => {
    const first = queuedMessage('first')
    const second = queuedMessage('second')
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(0))
    const next = [
      splice(0, 100, 'next-turn', 0, 0, [first, second]),
      splice(1, 400, 'next-turn', 0, 2, [], 'canceled'),
    ].reduce(taskTimingProjectionDefinition.apply, state)
    const runs = taskTimingRuns(next)
    expect(runs).toHaveLength(2)
    expect(runs.map(run => run.taskRunId)).toEqual([
      `submit:${first.id}`,
      `submit:${second.id}`,
    ].sort())
    for (const run of runs) {
      expect(run.turn).toBeUndefined()
      expect(run).toMatchObject({
        acceptedAt: 100,
        endedAt: 400,
        terminalState: 'aborted',
        taskElapsedMs: 300,
        incomplete: false,
      })
    }
  })

  it('withdraws a queued cancellation when the same message is steered', async () => {
    const message = queuedMessage('steer me')
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(0))
    const next = [
      splice(0, 100, 'next-turn', 0, 0, [message]),
      splice(1, 200, 'next-turn', 0, 1, [], 'canceled'),
      splice(2, 250, 'next-step', 0, 0, [message]),
    ].reduce(taskTimingProjectionDefinition.apply, state)
    expect(taskTimingRuns(next)).toEqual([])
  })

  it('keeps the original acceptance time when a queued message is edited', async () => {
    const message = queuedMessage('before edit')
    const edited = { ...message, content: [{ type: 'text' as const, text: 'after edit' }] }
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(0))
    const next = [
      splice(0, 100, 'next-turn', 0, 0, [message]),
      splice(1, 200, 'next-turn', 0, 1, [edited]),
      start(1, 2, 500),
      end(1, 3, 700, { kind: 'completed' }),
    ].reduce(taskTimingProjectionDefinition.apply, state)
    expect(taskTimingRuns(next)[0]).toMatchObject({
      acceptedAt: 100,
      endedAt: 700,
      taskElapsedMs: 600,
    })
  })

  it('adds task_start and agent_loop blocking once, excluding background shadow', async () => {
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(0))
    const run = taskTimingRuns(taskTimingProjectionDefinition.apply(state, start(1, 0, 1_000)))
    const records = [
      decision('start-1', 'turn:1', 'task_start', 800),
      decision('loop-1', 'turn:1', 'agent_loop', 1_700),
      decision('shadow-1', 'turn:1', 'agent_loop', 5_000, false),
      decision('loop-1', 'turn:1', 'agent_loop', 1_700),
    ]
    const merged = mergeDecisionRecords(records)
    expect(merged).toHaveLength(3)
    const [timed] = withDecisionTelemetry(run, merged)
    expect(timed?.decisionBlockingMs).toEqual({ task_start: 800, agent_loop: 1_700 })
    expect(timed?.decisions.map(item => item.decisionId)).toEqual(['loop-1', 'shadow-1', 'start-1'])
  })

  it('does not leak a decision overlay across task runs or Sessions', () => {
    const runs: TaskRunTiming[] = [{
      taskRunId: 'turn:1',
      turn: 1,
      acceptedAt: 0,
      terminalState: 'completed',
      taskElapsedMs: 10,
      incomplete: false,
      decisionBlockingMs: { task_start: 0, agent_loop: 0 },
      decisions: [],
    }, {
      taskRunId: 'turn:2',
      turn: 2,
      acceptedAt: 20,
      terminalState: 'completed',
      taskElapsedMs: 10,
      incomplete: false,
      decisionBlockingMs: { task_start: 0, agent_loop: 0 },
      decisions: [],
    }]
    const [first, second] = withDecisionTelemetry(runs, [
      decision('run-1', 'turn:1', 'task_start', 100),
      decision('run-2', 'turn:2', 'agent_loop', 200),
    ])
    expect(first?.decisionBlockingMs).toEqual({ task_start: 100, agent_loop: 0 })
    expect(second?.decisionBlockingMs).toEqual({ task_start: 0, agent_loop: 200 })
  })

  it('attaches a Decision that arrives before its task start', async () => {
    const state = taskTimingProjectionDefinition.init(await header(), SessionLogOffset(0))
    const record = decision('early-decision', 'turn:1', 'task_start', 40)
    const withDecision = taskTimingProjectionDefinition.apply(state, {
      type: 'decision/telemetry',
      seq: SessionSeq(0),
      time: 1_000,
      data: record,
    })
    const withTask = taskTimingProjectionDefinition.apply(withDecision, {
      type: 'task/telemetry',
      seq: SessionSeq(1),
      time: 1_001,
      data: {
        taskRunId: 'turn:1',
        turn: 1,
        acceptedAt: 900,
        terminalState: 'running',
        incomplete: true,
        decisionBlockingMs: { task_start: 0, agent_loop: 0 },
        decisions: [],
      },
    })
    expect(taskTimingRuns(withTask)[0]).toMatchObject({
      taskRunId: 'turn:1',
      acceptedAt: 900,
      decisions: [{ decisionId: 'early-decision' }],
      decisionBlockingMs: { task_start: 40, agent_loop: 0 },
    })
  })

  it('reads durable task runs through the service and records Decision diagnostics by id', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    ctx.tokenMeter.recordTaskStart(session, { turn: 1, acceptedAt: 100 })
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const record = decision('service-decision', 'turn:1', 'task_start', 250)
    ctx.tokenMeter.recordDecisionTelemetry(session, record)
    ctx.tokenMeter.recordDecisionTelemetry(session, { ...record, blockingMs: 300 })

    const [run] = ctx.tokenMeter.taskRuns(session)
    expect(run).toMatchObject({
      taskRunId: 'turn:1',
      acceptedAt: 100,
      terminalState: 'completed',
      incomplete: false,
      decisionBlockingMs: { task_start: 300, agent_loop: 0 },
    })
    expect(run?.taskElapsedMs).toBe((run?.endedAt ?? 0) - 100)
    expect(ctx.tokenMeter.decisionTelemetry(session)).toHaveLength(1)

    ctx.tokenMeter.recordTaskOutcome(session, {
      taskRunId: 'submit-cancelled',
      acceptedAt: 100,
      endedAt: 120,
      terminalState: 'aborted',
      taskElapsedMs: 20,
      incomplete: false,
      decisionBlockingMs: { task_start: 5, agent_loop: 0 },
      decisions: [decision('queued-decision', 'submit-cancelled', 'task_start', 5)],
    })
    expect(ctx.tokenMeter.taskRuns(session).find(item => item.taskRunId === 'submit-cancelled')).toMatchObject({
      terminalState: 'aborted',
      taskElapsedMs: 20,
      decisionBlockingMs: { task_start: 5, agent_loop: 0 },
    })

    const events = session.snapshotEvents()
    expect(events.filter(event => event.type === 'task/telemetry')).toHaveLength(2)
    expect(events.filter(event => event.type === 'decision/telemetry')).toHaveLength(2)
    expect(events.filter(event => event.type === 'task/telemetry').every(event => event.ignorable === true)).toBe(true)
    const reloaded = ctx.sessions.create(undefined, { seed: events })
    expect(ctx.tokenMeter.taskRuns(reloaded)).toEqual(ctx.tokenMeter.taskRuns(session))
    expect(ctx.tokenMeter.decisionTelemetry(reloaded)).toEqual(ctx.tokenMeter.decisionTelemetry(session))
  })

  it('includes a Decision recorded during the turn in the turn snapshot', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    session.append('turn/start', { turn: 1 })
    ctx.tokenMeter.recordDecisionTelemetry(session, decision('live-loop', 'turn:1', 'agent_loop', 40))
    // A record for another run stays out of this turn's live clock.
    ctx.tokenMeter.recordDecisionTelemetry(session, decision('other-run', 'turn:2', 'agent_loop', 10))
    session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    await Promise.resolve()

    const final = session.snapshotEvents()
      .filter(event => event.type === 'task/telemetry')
      .at(-1)
    expect(final?.data).toMatchObject({
      taskRunId: 'turn:1',
      terminalState: 'aborted',
      decisionBlockingMs: { agent_loop: 40, task_start: 0 },
      decisions: [{ decisionId: 'live-loop' }],
    })
    expect(ctx.tokenMeter.taskRuns(session)[0]).toMatchObject({
      decisionBlockingMs: { agent_loop: 40, task_start: 0 },
    })
  })

  it('persists a queued cancellation and reloads it from the Session log', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    const message = queuedMessage('cancel me while queued')
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    session.append('agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 1,
      inserted: [],
      outcome: 'canceled',
    })
    const runs = ctx.tokenMeter.taskRuns(session)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      taskRunId: `submit:${message.id}`,
      terminalState: 'aborted',
      incomplete: false,
    })
    expect(runs[0]?.endedAt).toBeDefined()
    const events = session.snapshotEvents()
    expect(events.filter(event => event.type === 'agent/inbox/spliced')).toHaveLength(2)
    const reloaded = ctx.sessions.create(undefined, { seed: events })
    expect(ctx.tokenMeter.taskRuns(reloaded)).toEqual(ctx.tokenMeter.taskRuns(session))
  })

  it('keeps a Decision readable before its task run exists', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    ctx.tokenMeter.recordDecisionTelemetry(session, decision('early', 'turn:9', 'task_start', 12))
    expect(ctx.tokenMeter.taskRuns(session)).toEqual([])
    expect(ctx.tokenMeter.decisionTelemetry(session)).toEqual([
      expect.objectContaining({ decisionId: 'early', taskRunId: 'turn:9', blockingMs: 12 }),
    ])
  })

  it('preserves Decision diagnostics when a host start snapshot arrives later', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    session.append('decision/telemetry', decision('late-start-note', 'turn:1', 'task_start', 30))
    session.append('turn/start', { turn: 1 })
    ctx.tokenMeter.recordTaskStart(session, { turn: 1, acceptedAt: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const [run] = ctx.tokenMeter.taskRuns(session)
    expect(run?.acceptedAt).toBe(1)
    expect(run?.decisions.map(item => item.decisionId)).toEqual(['late-start-note'])
    expect(run?.decisionBlockingMs).toEqual({ task_start: 30, agent_loop: 0 })
  })

  it('replays native Decision usage through durable telemetry', async () => {
    const fixture = JSON.parse(readFileSync(
      new URL('./fixtures/native-decision-usage.json', import.meta.url),
      'utf8',
    )) as {
      provider: string
      model: string
      tokenUsage: DecisionUsage
    }
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    session.append('turn/start', { turn: 1 })
    ctx.tokenMeter.recordDecisionTelemetry(session, {
      decisionId: 'native-success',
      taskRunId: 'turn:1',
      stage: 'task_start',
      provider: fixture.provider,
      model: fixture.model,
      usage: fixture.tokenUsage,
      usageStatus: 'reported',
      startedAt: 100,
      endedAt: 176,
      blockingMs: 76,
      blocking: true,
      outcome: 'applied',
    })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const [run] = ctx.tokenMeter.taskRuns(session)
    expect(run?.decisions).toEqual([expect.objectContaining({
      decisionId: 'native-success',
      usage: fixture.tokenUsage,
      blockingMs: 76,
    })])
    expect(run?.decisions[0]?.usage).toEqual({ inputTokens: 182 })
    expect(run?.decisions[0]?.usage).not.toHaveProperty('outputTokens')
    expect(run?.decisionBlockingMs).toEqual({ task_start: 76, agent_loop: 0 })
    expect(ctx.tokenMeter.modelUsage(session).routes).toEqual([])
    const events = session.snapshotEvents()
    const reloaded = ctx.sessions.create(undefined, { seed: events })
    expect(ctx.tokenMeter.decisionTelemetry(reloaded)).toEqual(ctx.tokenMeter.decisionTelemetry(session))
  })

  it('keeps a Decision usage with only native input tokens and missing usage distinct', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    const base: DecisionTelemetryRecord = {
      decisionId: 'input-only',
      taskRunId: 'turn:1',
      stage: 'task_start',
      provider: 'alibaba',
      model: 'decision-model-preview',
      usage: { inputTokens: 182 },
      usageStatus: 'reported',
      startedAt: 1,
      endedAt: 2,
      blockingMs: 1,
      blocking: true,
      outcome: 'applied',
    }
    ctx.tokenMeter.recordDecisionTelemetry(session, base)
    ctx.tokenMeter.recordDecisionTelemetry(session, {
      ...base,
      decisionId: 'usage-missing',
      usage: undefined,
      usageStatus: 'missing',
    })
    const usage = ctx.tokenMeter.decisionTelemetry(session)
    expect(usage.find(item => item.decisionId === 'input-only')?.usage).toEqual({ inputTokens: 182 })
    expect(usage.find(item => item.decisionId === 'input-only')?.usage).not.toHaveProperty('outputTokens')
    expect(usage.find(item => item.decisionId === 'usage-missing')).toMatchObject({
      usageStatus: 'missing',
    })
    expect(usage.find(item => item.decisionId === 'usage-missing')).not.toHaveProperty('usage')
  })

  it('keeps structured Agent Loop diagnostics with their step', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    ctx.tokenMeter.recordDecisionTelemetry(session, {
      decisionId: 'loop-diagnostics',
      taskRunId: 'turn:1',
      stage: 'agent_loop',
      step: 2,
      provider: 'alibaba',
      model: 'decision-model-preview',
      usage: { inputTokens: 42 },
      usageStatus: 'reported',
      startedAt: 1,
      endedAt: 2,
      blockingMs: 1,
      blocking: true,
      outcome: 'applied',
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'high' },
        { check: 'route', status: 'suggested', optionId: 'candidate_1' },
        { check: 'route', status: 'unavailable', reason: 'unknown_candidate' },
      ],
    })
    expect(ctx.tokenMeter.decisionTelemetry(session)).toEqual([{
      decisionId: 'loop-diagnostics',
      taskRunId: 'turn:1',
      stage: 'agent_loop',
      step: 2,
      provider: 'alibaba',
      model: 'decision-model-preview',
      usage: { inputTokens: 42 },
      usageStatus: 'reported',
      startedAt: 1,
      endedAt: 2,
      blockingMs: 1,
      blocking: true,
      outcome: 'applied',
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'high' },
        { check: 'route', status: 'suggested', optionId: 'candidate_1' },
        { check: 'route', status: 'unavailable', reason: 'unknown_candidate' },
      ],
    }])
  })

  it('rejects a reported Decision usage that omits its counts', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    expect(() => {
      ctx.tokenMeter.recordDecisionTelemetry(session, {
        decisionId: 'reported-without-usage',
        taskRunId: 'turn:1',
        stage: 'task_start',
        provider: 'alibaba',
        model: 'decision-model-preview',
        usageStatus: 'reported',
        startedAt: 1,
        endedAt: 2,
        blockingMs: 1,
        blocking: true,
        outcome: 'applied',
      })
    }).toThrow()
    expect(session.snapshotEvents().filter(event => event.type === 'decision/telemetry')).toEqual([])
  })

  it('rejects a missing Decision usage that still carries its counts', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    expect(() => {
      ctx.tokenMeter.recordDecisionTelemetry(session, {
        decisionId: 'missing-with-usage',
        taskRunId: 'turn:1',
        stage: 'task_start',
        provider: 'alibaba',
        model: 'decision-model-preview',
        usage: { inputTokens: 182 },
        usageStatus: 'missing',
        startedAt: 1,
        endedAt: 2,
        blockingMs: 1,
        blocking: true,
        outcome: 'applied',
      })
    }).toThrow()
    expect(session.snapshotEvents().filter(event => event.type === 'decision/telemetry')).toEqual([])
  })

  it('rejects invalid Decision usage counts before appending them', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    const base: DecisionTelemetryRecord = {
      decisionId: 'invalid',
      taskRunId: 'turn:1',
      stage: 'task_start',
      provider: 'alibaba',
      model: 'decision-model-preview',
      usageStatus: 'reported',
      startedAt: 1,
      endedAt: 2,
      blockingMs: 1,
      blocking: true,
      outcome: 'applied',
    }
    for (const usage of [
      { inputTokens: -1 },
      { inputTokens: 1, outputTokens: 1.5 },
      { inputTokens: 1, outputTokens: 2, reasoningTokens: 3 },
      { inputTokens: 5, totalTokens: 4 },
    ]) {
      expect(() => { ctx.tokenMeter.recordDecisionTelemetry(session, { ...base, usage }) }).toThrow()
    }
    expect(session.snapshotEvents().filter(event => event.type === 'decision/telemetry')).toEqual([])
  })

  it('measures elapsed time on a monotonic clock and keeps Decision blocking separate', () => {
    let monotonic = 1_000
    let wall = 10_000
    const clock = new TaskRunClock('submit-queued', {
      now: () => monotonic,
      wallNow: () => wall,
    })
    monotonic = 1_020
    clock.recordDecision(decision('queued-decision', 'submit-queued', 'task_start', 20))
    monotonic = 1_050
    wall = 10_050
    clock.finish('aborted')
    expect(clock.snapshot()).toMatchObject({
      taskRunId: 'submit-queued',
      acceptedAt: 10_000,
      endedAt: 10_050,
      taskElapsedMs: 50,
      terminalState: 'aborted',
      incomplete: false,
      decisionBlockingMs: { task_start: 20, agent_loop: 0 },
    })
  })
})
