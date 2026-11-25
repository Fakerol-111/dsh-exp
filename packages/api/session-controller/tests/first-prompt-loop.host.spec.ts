/**
 * The real Web Session entry drives one main chain end to end: create, submit
 * through `session.prompt`, run the Agent Loop against a local mock model, and
 * read the same usage and task timing the conversation view subscribes to.
 * Decision routing is mounted in off mode, so the chain also proves no native
 * Decision call is made while usage and elapsed time remain available.
 */

import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as DecisionRouting from '@deepseek-ai/dsh-decision-routing'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { createSessionTestController } from './test-remote.ts'

it('submits a first prompt through the Web Session entry and reports its usage and time', async () => {
  const fetchSpy = vi.fn(() => Promise.reject(new Error('no native Decision is expected in off mode')))
  vi.stubGlobal('fetch', fetchSpy)
  const ctx = new Context()
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    await ctx.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], new MockAdapter([
    textResponse('first reply'),
    textResponse('second reply'),
  ])))
  await ctx.plugin(TokenMeter)
  await ctx.plugin(DecisionRouting, { enabled: false })
  const controller = await createSessionTestController(ctx, {
    defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
    cwd: '/workspace',
  })

  const created = await controller.create({ cwd: '/workspace' })
  const sessionId = created.sessionId
  const signal = new AbortController().signal
  await expect(controller.prompt({
    sessionId,
    requestId: 'web-first' as never,
    content: [{ type: 'text', text: 'hello' }],
    mode: 'queue',
  }, signal)).resolves.toEqual({ accepted: true })

  const agent = ctx.agents.get(sessionId)
  if (agent === undefined) throw new Error('the Web session entry did not publish its Agent')
  await agent.whenIdle()
  expect(fetchSpy).not.toHaveBeenCalled()
  const events = agent.session.snapshotEvents()
  expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
  expect(events.filter(event => event.type === 'turn/end')).toMatchObject([
    { data: { reason: { kind: 'completed' } } },
  ])

  const meter = ctx.get('tokenMeter') as TokenMeter
  const firstRuns = meter.taskRuns(agent.session)
  expect(firstRuns).toHaveLength(1)
  expect(firstRuns[0]).toMatchObject({
    taskRunId: 'turn:1',
    terminalState: 'completed',
    incomplete: false,
    decisions: [],
  })
  expect(firstRuns[0]?.taskElapsedMs).toBeGreaterThanOrEqual(0)

  const firstRead = await controller.conversationTelemetry({ sessionId }, signal)
  expect(firstRead.usage.models).toMatchObject([
    { provider: 'mock', model: 'mock', root: { usageReports: 1 } },
  ])
  expect(firstRead.usage.models[0]?.outputTokens).toBe('first reply'.length)
  expect(firstRead.taskRuns).toEqual(firstRuns)
  expect(firstRead.decisions).toEqual([])

  const frames = controller.observeConversationTelemetry({ sessionId }, signal)[Symbol.asyncIterator]()
  const opening = await frames.next()
  expect(opening.value).toEqual({ type: 'snapshot', value: firstRead })
  await frames.return?.(undefined)

  // The next submission runs the Agent Loop again, with no second task-start path.
  await expect(controller.prompt({
    sessionId,
    requestId: 'web-second' as never,
    content: [{ type: 'text', text: 'again' }],
    mode: 'queue',
  }, signal)).resolves.toEqual({ accepted: true })
  await agent.whenIdle()
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(meter.taskRuns(agent.session)).toHaveLength(2)
  const secondRead = await controller.conversationTelemetry({ sessionId }, signal)
  expect(secondRead.usage.models[0]?.outputTokens)
    .toBe('first reply'.length + 'second reply'.length)
  expect(secondRead.taskRuns[1]).toMatchObject({ taskRunId: 'turn:2', terminalState: 'completed' })
})
