/**
 * `agent/resolve-step-model` fixes one step's complete selection before tool
 * activation, prompt assembly, request preparation, and header logging.
 */

import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, type ReasoningEffortId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { MockAdapter, textResponse } from './mock-adapter.ts'

/** Every effort these scripts accept, so the loop can resolve each selection. */
const REASONING = {
  efforts: ['off', 'low', 'high', 'max'].map(id => ({ id: brandString<ReasoningEffortId>(id), name: id })),
  defaultEffort: brandString<ReasoningEffortId>('max'),
}

function mock(script: ConstructorParameters<typeof MockAdapter>[0]): MockAdapter {
  return new MockAdapter(script, REASONING)
}

async function harness(adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function waitForIdle(agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = agent.ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

const BASELINE = { provider: 'mock', model: 'mock', reasoningEffort: brandString<ReasoningEffortId>('max') }

describe('agent/resolve-step-model', () => {
  it('leaves the captured baseline untouched when no listener replaces it', async () => {
    const adapter = mock([textResponse('one')])
    const ctx = await harness(adapter)
    let calls = 0
    ctx.on('agent/resolve-step-model', async (_payload, next) => {
      calls += 1
      return await next()
    })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('step-model-baseline'), BASELINE)

    send(agent, 'go')
    await waitForIdle(agent)

    expect(calls).toBe(1)
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]).toMatchObject({ provider: 'mock', model: 'mock', reasoningEffort: 'max' })
    expect(agent.session.requestHeader()?.config).toMatchObject({
      provider: 'mock',
      model: 'mock',
      reasoningEffort: 'max',
    })
  })

  it('applies a replacement effort to the request, header, and conditional tools without recording it', async () => {
    const adapter = mock([textResponse('one'), textResponse('two')])
    const ctx = await harness(adapter)
    ctx.tools.register(
      defineContentToolFixture({
        name: 'high_only',
        description: 'Available only at high effort.',
        parameters: {},
        async execute() { return [{ type: 'text', text: 'ok' }] },
      }),
      { when: ({ modelSelection }) => modelSelection.reasoningEffort === 'high' },
    )
    ctx.on('agent/resolve-step-model', async (_payload, next) => {
      const baseline = await next()
      return { ...baseline, reasoningEffort: brandString<ReasoningEffortId>('high') }
    })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('step-model-effort'), BASELINE)

    send(agent, 'first')
    await waitForIdle(agent)
    expect(adapter.requests[0]).toMatchObject({ provider: 'mock', model: 'mock', reasoningEffort: 'high' })
    expect(adapter.requests[0]?.tools?.map(tool => tool.name)).toContain('high_only')
    expect(agent.session.requestHeader()?.config.reasoningEffort).toBe('high')
    // The hook never records a user choice; the applied effort exists only in the step's request.
    expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)

    send(agent, 'second')
    await waitForIdle(agent)
    expect(adapter.requests[1]).toMatchObject({ provider: 'mock', model: 'mock', reasoningEffort: 'high' })
    expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
  })

  it('flows a replacement route through the provider request and logged header', async () => {
    const adapter = mock([textResponse('routed')])
    const ctx = await harness(adapter)
    ctx.llm.registerAdapter(['other'], adapter)
    ctx.on('agent/resolve-step-model', async (_payload, next) => {
      await next()
      return { provider: 'other', model: 'other-model', reasoningEffort: brandString<ReasoningEffortId>('low') }
    })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('step-model-route'), BASELINE)

    send(agent, 'go')
    await waitForIdle(agent)

    expect(adapter.requests[0]).toMatchObject({ provider: 'other', model: 'other-model', reasoningEffort: 'low' })
    expect(agent.session.requestHeader()?.config).toMatchObject({
      provider: 'other',
      model: 'other-model',
      reasoningEffort: 'low',
    })
  })

  it('resolves once per step and reuses the selection for an internal request retry', async () => {
    const failure: StreamChunk[] = [{
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'busy', code: 'RATE_LIMIT' } },
    }]
    const adapter = mock([failure, textResponse('recovered')])
    const ctx = await harness(adapter)
    let resolutions = 0
    ctx.on('agent/resolve-step-model', async (_payload, next) => {
      resolutions += 1
      const baseline = await next()
      return { ...baseline, reasoningEffort: brandString<ReasoningEffortId>('low') }
    })
    ctx.on('agent/request-error', async () => ({ kind: 'retry' }))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('step-model-retry'), BASELINE)

    send(agent, 'go')
    await waitForIdle(agent)

    expect(resolutions).toBe(1)
    expect(adapter.requests).toHaveLength(2)
    expect(adapter.requests.every(request => request.reasoningEffort === 'low')).toBe(true)
  })

  it('does not hide cancellation while the hook is pending', async () => {
    const adapter = mock([textResponse('unused')])
    const ctx = await harness(adapter)
    const entered = Promise.withResolvers<undefined>()
    ctx.on('agent/resolve-step-model', async (payload, next) => {
      await next()
      entered.resolve(undefined)
      await new Promise<never>((_resolve, reject) => {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the caller-owned AbortSignal reason.
        payload.signal.addEventListener('abort', () => { reject(payload.signal.reason) }, { once: true })
      })
      return payload.modelSelection
    })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('step-model-cancel'), BASELINE)

    send(agent, 'go')
    await entered.promise
    agent.cancel({ kind: 'user' })
    await waitForIdle(agent)

    expect(adapter.requests).toHaveLength(0)
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
  })

  it('falls back to the baseline when an adopted route cannot prepare its request', async () => {
    class PrepareFailingAdapter extends MockAdapter {
      override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
        if (model === 'other-model') throw new Error('target cannot prepare')
        return await super.prepareCall(provider, model, signal)
      }
    }
    const adapter = new PrepareFailingAdapter([textResponse('fallback')], REASONING)
    const ctx = await harness(adapter)
    ctx.llm.registerAdapter(['other'], adapter)
    ctx.tools.register(
      defineContentToolFixture({
        name: 'low_only',
        description: 'Available only at low effort.',
        parameters: {},
        async execute() { return [{ type: 'text', text: 'ok' }] },
      }),
      { when: ({ modelSelection }) => modelSelection.reasoningEffort === 'low' },
    )
    ctx.on('agent/resolve-step-model', async (_payload, next) => {
      await next()
      return { provider: 'other', model: 'other-model', reasoningEffort: brandString<ReasoningEffortId>('low') }
    })
    const fallbacks: unknown[] = []
    ctx.on('agent/step-model-fallback', async (payload, next) => {
      if (payload.modelSelection.model !== 'other-model') return next()
      fallbacks.push(payload)
      return payload.baseline
    })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('step-model-fallback'), BASELINE)

    send(agent, 'go')
    await waitForIdle(agent)

    expect(fallbacks).toHaveLength(1)
    // The baseline's request and header ran; the failed route never dispatched.
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]).toMatchObject({ provider: 'mock', model: 'mock', reasoningEffort: 'max' })
    expect(adapter.requests[0]?.tools?.map(tool => tool.name) ?? []).not.toContain('low_only')
    expect(agent.session.requestHeader()?.config).toMatchObject({
      provider: 'mock',
      model: 'mock',
      reasoningEffort: 'max',
    })
    // The claimed input was admitted exactly once.
    expect(agent.session.snapshotEvents().filter((event) => {
      const data = event.data as { source?: { kind?: string } }
      return event.type === 'user/message' && data.source?.kind === 'user'
    })).toHaveLength(1)
  })

  it('does not seek a fallback after the adopted route already dispatched its request', async () => {
    const failure: StreamChunk[] = [{
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'busy', code: 'RATE_LIMIT' } },
    }]
    class RetryPrepareFailingAdapter extends MockAdapter {
      #prepares = 0
      override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
        if (model === 'other-model') {
          this.#prepares += 1
          // Admission succeeds; only the retry's preparation fails.
          if (this.#prepares > 1) throw new Error('target cannot prepare again')
        }
        return await super.prepareCall(provider, model, signal)
      }
    }
    const adapter = new RetryPrepareFailingAdapter([failure, textResponse('unused')], REASONING)
    const ctx = await harness(adapter)
    ctx.llm.registerAdapter(['other'], adapter)
    ctx.on('agent/resolve-step-model', async (_payload, next) => {
      await next()
      return { provider: 'other', model: 'other-model', reasoningEffort: brandString<ReasoningEffortId>('low') }
    })
    let fallbacks = 0
    ctx.on('agent/step-model-fallback', async (_payload, next) => {
      fallbacks += 1
      return next()
    })
    ctx.on('agent/request-error', async () => ({ kind: 'retry' }))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('step-model-no-replay'), BASELINE)

    send(agent, 'go')
    await waitForIdle(agent)

    // The failed route was dispatched once and is not replayed on the baseline.
    expect(fallbacks).toBe(0)
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]?.model).toBe('other-model')
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'error' } },
    })
  })
})
