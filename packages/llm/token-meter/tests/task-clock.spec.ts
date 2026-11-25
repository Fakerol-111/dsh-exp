import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

/** Token meter with controlled wall and monotonic clocks. */
class ControlledTokenMeter extends TokenMeter {
  monotonic = 0
  wall = 0

  protected override taskNow(): number {
    return this.monotonic
  }

  protected override taskWallNow(): number {
    return this.wall
  }
}

async function harness(): Promise<{ ctx: Context; meter: ControlledTokenMeter; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(ControlledTokenMeter)
  return { ctx, meter: ctx.tokenMeter as ControlledTokenMeter, session: ctx.sessions.create() }
}

function queuedMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function insert(session: Session, message: UserMessage): void {
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
}

async function drain(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve))
}

describe('live task clocks', () => {
  it('measures completion from queue acceptance on the monotonic clock', async () => {
    const { meter, session } = await harness()
    meter.monotonic = 1_000
    meter.wall = 5_000
    insert(session, queuedMessage('queued task'))
    meter.monotonic = 1_050
    session.append('turn/start', { turn: 1 })
    meter.monotonic = 1_400
    meter.wall = 5_400
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await drain()

    expect(meter.taskRuns(session)).toMatchObject([{
      taskRunId: 'turn:1',
      turn: 1,
      acceptedAt: 5_000,
      endedAt: 5_400,
      terminalState: 'completed',
      taskElapsedMs: 400,
      incomplete: false,
    }])
    expect(session.snapshotEvents().filter(event => event.type === 'task/telemetry')).toHaveLength(1)
  })

  it('keeps the monotonic elapsed when the wall clock moves backwards', async () => {
    const { meter, session } = await harness()
    meter.monotonic = 1_000
    meter.wall = 5_000
    insert(session, queuedMessage('rollback task'))
    meter.monotonic = 1_050
    session.append('turn/start', { turn: 1 })
    meter.monotonic = 1_700
    meter.wall = 4_000
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await drain()

    const [run] = meter.taskRuns(session)
    expect(run).toMatchObject({
      acceptedAt: 5_000,
      endedAt: 4_000,
      terminalState: 'completed',
      incomplete: false,
      taskElapsedMs: 700,
    })
    expect(run?.taskElapsedMs).toBeDefined()
  })

  it('records failed and aborted turns with monotonic elapsed', async () => {
    const failed = await harness()
    failed.meter.monotonic = 2_000
    failed.meter.wall = 9_000
    insert(failed.session, queuedMessage('failure'))
    failed.meter.monotonic = 2_100
    failed.session.append('turn/start', { turn: 1 })
    failed.meter.monotonic = 2_450
    failed.session.append('turn/end', {
      turn: 1,
      reason: { kind: 'error', error: { code: 'SERVER', message: 'down' } },
    })
    await drain()
    expect(failed.meter.taskRuns(failed.session)[0]).toMatchObject({
      terminalState: 'error',
      taskElapsedMs: 450,
      incomplete: false,
    })

    const aborted = await harness()
    aborted.meter.monotonic = 3_000
    aborted.meter.wall = 10_000
    insert(aborted.session, queuedMessage('cancel'))
    aborted.meter.monotonic = 3_100
    aborted.session.append('turn/start', { turn: 1 })
    aborted.meter.monotonic = 3_300
    aborted.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    await drain()
    expect(aborted.meter.taskRuns(aborted.session)[0]).toMatchObject({
      terminalState: 'aborted',
      taskElapsedMs: 300,
      incomplete: false,
    })
  })

  it('leaves an unfinished turn incomplete without inventing elapsed time', async () => {
    const { meter, session } = await harness()
    meter.monotonic = 4_000
    meter.wall = 11_000
    insert(session, queuedMessage('still running'))
    meter.monotonic = 4_100
    session.append('turn/start', { turn: 1 })
    await drain()

    const [run] = meter.taskRuns(session)
    expect(run).toMatchObject({ terminalState: 'running', incomplete: true })
    expect(run?.taskElapsedMs).toBeUndefined()
    expect(session.snapshotEvents().filter(event => event.type === 'task/telemetry')).toEqual([])
  })

  it('records a queued cancellation with monotonic elapsed despite a wall rollback', async () => {
    const { meter, session } = await harness()
    meter.monotonic = 5_000
    meter.wall = 12_000
    const message = queuedMessage('cancel while queued')
    insert(session, message)
    meter.monotonic = 5_300
    meter.wall = 11_000
    session.append('agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 1,
      inserted: [],
      outcome: 'canceled',
    })
    await drain()

    const [run] = meter.taskRuns(session)
    expect(run).toMatchObject({
      taskRunId: `submit:${message.id}`,
      acceptedAt: 12_000,
      endedAt: 11_000,
      terminalState: 'aborted',
      taskElapsedMs: 300,
      incomplete: false,
    })
  })

  it('adopts a host acceptance time declared before the inbox splice', async () => {
    const { meter, session } = await harness()
    meter.monotonic = 6_000
    meter.wall = 13_000
    meter.recordTaskStart(session, { turn: 1, acceptedAt: 12_500 })
    meter.monotonic = 6_100
    meter.wall = 13_000
    insert(session, queuedMessage('host accepted'))
    meter.monotonic = 6_150
    session.append('turn/start', { turn: 1 })
    meter.monotonic = 6_500
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await drain()

    expect(meter.taskRuns(session)[0]).toMatchObject({
      acceptedAt: 12_500,
      taskElapsedMs: 500,
      terminalState: 'completed',
    })
  })

  it('adopts a host acceptance time declared for a queued message', async () => {
    const { meter, session } = await harness()
    const message = queuedMessage('accepted before admission')
    meter.monotonic = 6_000
    meter.wall = 13_000
    meter.recordTaskStart(session, { messageId: message.id, acceptedAt: 12_500, startedAt: 5_000 })
    // The durable splice follows the host's admission wait; the declared
    // acceptance still wins over the later event time.
    meter.monotonic = 6_100
    meter.wall = 13_180
    insert(session, message)
    meter.monotonic = 6_150
    session.append('turn/start', { turn: 1 })
    meter.monotonic = 6_600
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await drain()

    expect(meter.taskRuns(session)[0]).toMatchObject({
      acceptedAt: 12_500,
      taskElapsedMs: 1_600,
      terminalState: 'completed',
    })
    expect(session.snapshotEvents().filter(event => event.type === 'task/telemetry')).toHaveLength(1)
  })

  it('adopts a monotonic start captured before a pre-Agent wait', async () => {
    const { meter, session } = await harness()
    meter.monotonic = 6_000
    meter.wall = 13_000
    meter.recordTaskStart(session, { turn: 1, acceptedAt: 12_500, startedAt: 5_000 })
    meter.recordTaskStart(session, { turn: 1, acceptedAt: 12_600, startedAt: 5_200 })
    meter.monotonic = 6_100
    insert(session, queuedMessage('decided before creation'))
    meter.monotonic = 6_150
    session.append('turn/start', { turn: 1 })
    meter.monotonic = 6_500
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await drain()

    expect(meter.taskRuns(session)[0]).toMatchObject({
      acceptedAt: 12_500,
      taskElapsedMs: 1_500,
      terminalState: 'completed',
    })
  })
})
