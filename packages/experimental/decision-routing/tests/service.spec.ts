/**
 * Task-start routing across off, shadow, apply, fallback, and cancellation.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmModelInfo, LlmResolvedModelInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { resolveConfig, type DecisionRoutingConfig } from '../src/config.ts'
import * as plugin from '../src/index.ts'
import { DecisionRoutingService } from '../src/service.ts'
import type { DecisionTaskStartInput } from '../src/types.ts'
import {
  readFixture,
  startDecisionServer,
  type DecisionReply,
  type DecisionTestServer,
} from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_TEST_KEY'

/** One declared effort. */
function effort(id: string): { id: ReasoningEffortId; name: string } {
  return { id: brandString<ReasoningEffortId>(id), name: id.toUpperCase() }
}

const models: Record<string, LlmResolvedModelInfo> = {
  'base-provider/base-model': {
    provider: 'base-provider',
    id: 'base-model',
    name: 'Base',
    inputModalities: ['text'],
    reasoning: {
      efforts: [effort('off'), effort('low'), effort('high'), effort('max')],
      defaultEffort: effort('max').id,
    },
  },
  'target-provider/target-model': {
    provider: 'target-provider',
    id: 'target-model',
    name: 'Target',
    inputModalities: ['text'],
    reasoning: { efforts: [effort('low'), effort('high'), effort('max')] },
  },
  'image-provider/image-model': {
    provider: 'image-provider',
    id: 'image-model',
    name: 'Image',
    inputModalities: ['image'],
  },
}

/** Exact-route capability lookup for the routing service. */
async function resolveModelInfo(provider: string, model: string): Promise<LlmResolvedModelInfo> {
  const info = models[`${provider}/${model}`]
  if (info === undefined) throw new Error(`unknown model ${provider}/${model}`)
  return info
}

/** Registered provider routes for this suite. */
function listProviders(): { id: string; name: string }[] {
  return [
    { id: 'base-provider', name: 'Base' },
    { id: 'target-provider', name: 'Target' },
    { id: 'image-provider', name: 'Image' },
  ]
}

/** Advertised catalogs; route switching requires exact membership. */
async function listModels(provider: string): Promise<readonly LlmModelInfo[]> {
  return Object.keys(models)
    .filter(key => key.startsWith(`${provider}/`))
    .map(key => ({ provider, id: key.slice(provider.length + 1), name: key }))
}

/** Baseline used by every test. */
const BASELINE = {
  provider: 'base-provider',
  model: 'base-model',
  reasoningEffort: brandString<ReasoningEffortId>('max'),
} as const

/** Build one task-start input. */
function taskInput(
  overrides: Partial<DecisionTaskStartInput> = {},
  signal: AbortSignal = new AbortController().signal,
): DecisionTaskStartInput {
  return {
    taskRunId: 'turn:1',
    requestId: 'session-test',
    task: 'Fix a failing unit test.',
    baseline: BASELINE,
    acceptedAt: 1,
    signal,
    ...overrides,
  }
}

/** Reject when a promise has not settled, so a hung adapter fails loudly instead of stalling the suite. */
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

/** One externally settled model-capability query. */
function deferredInfo(): {
  promise: Promise<LlmResolvedModelInfo>
  resolve: (value: LlmResolvedModelInfo) => void
  reject: (error: unknown) => void
} {
  const { promise, resolve, reject } = Promise.withResolvers<LlmResolvedModelInfo>()
  return { promise, resolve, reject }
}

/** Drain one event-loop turn so a late settlement can surface any unhandled rejection. */
function settle(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

/** Load one captured native reply. */
async function fixtureReply(name: string): Promise<DecisionReply> {
  const fixture = await readFixture(name)
  return { status: fixture.httpStatus, body: fixture.response }
}

interface SetupResult {
  readonly service: DecisionRoutingService
  readonly server: DecisionTestServer
  readonly ctx: Context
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

/** Default enabled policy for one local endpoint. */
function configFor(endpoint: string, timeoutMs = 500): DecisionRoutingConfig {
  return {
    enabled: true,
    mode: 'apply',
    decision: {
      provider: 'alibaba',
      model: 'decision-model-preview',
      endpoint,
      apiKeyEnv: KEY_ENV,
      timeoutMs,
    },
    candidates: [{ id: 'candidate_1', provider: 'target-provider', model: 'target-model', effort: 'high' }],
    effortSelection: 'apply',
    modelSwitch: 'apply',
    maxStateBytes: 4096,
  }
}

/** Mount the service over a local native endpoint. */
async function setup(
  handler: (body: Record<string, unknown>) => DecisionReply | Promise<DecisionReply>,
  overrides: Partial<DecisionRoutingConfig> = {},
  timeoutMs = 500,
): Promise<SetupResult> {
  const server = await startDecisionServer(handler)
  activeServer = server
  const ctx = new Context()
  activeCtx = ctx
  ctx.provide('llm', { resolveModelInfo, listProviders, listModels } as never)
  const config = resolveConfig({ ...configFor(server.url, timeoutMs), ...overrides })
  vi.stubEnv(KEY_ENV, 'test-key')
  return { service: new DecisionRoutingService(ctx, config), server, ctx }
}

describe('task-start routing', () => {
  it('makes no call and keeps the baseline while disabled', async () => {
    const { service, server } = await setup(async () => ({ status: 200, body: {} }), { enabled: false })
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('disabled')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry).toBeUndefined()
    expect(server.requests).toHaveLength(0)
  })

  it('records shadow suggestions without changing the selection', async () => {
    const { service, server } = await setup(
      async () => fixtureReply('alibaba-decision-success.json'),
      { mode: 'shadow', effortSelection: 'shadow', modelSwitch: 'shadow' },
    )
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('shadow')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.suggestions).toEqual(expect.arrayContaining([
      {
        check: 'effort', kind: 'suggestion', value: 'low',
        provider: 'base-provider', model: 'base-model', effort: 'low',
      },
      {
        check: 'route', kind: 'suggestion', value: 'candidate_1',
        provider: 'target-provider', model: 'target-model', effort: 'high',
      },
    ]))
    expect(outcome.telemetry).toMatchObject({
      stage: 'task_start',
      taskRunId: 'turn:1',
      provider: 'alibaba',
      model: 'decision-model-preview',
      usageStatus: 'reported',
      usage: { inputTokens: 182 },
      blocking: true,
      outcome: 'shadow',
    })
    expect(outcome.telemetry?.usage).not.toHaveProperty('outputTokens')
    expect(outcome.telemetry?.usage).not.toHaveProperty('totalTokens')

    const request = server.requests[0]
    expect(request?.headers.authorization).toBe('Bearer test-key')
    expect(request?.body['model']).toBe('decision-model-preview')
    const questions = request?.body['questions'] as Record<string, { criteria: Record<string, string> }>
    expect(Object.keys(questions['effort']?.criteria ?? {})).toEqual(['off', 'low', 'high', 'max', 'keep_current'])
    expect(Object.keys(questions['route']?.criteria ?? {})).toEqual(['current', 'candidate_1'])
    expect(questions['route_fit']).toBeUndefined()
  })

  it('applies an allowed candidate with its configured effort and drops the baseline effort answer', async () => {
    const { service } = await setup(async () => fixtureReply('alibaba-decision-success.json'))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('applied')
    expect(outcome.selection).toEqual({
      provider: 'target-provider',
      model: 'target-model',
      reasoningEffort: 'high',
    })
    expect(outcome.telemetry?.outcome).toBe('applied')
    expect(outcome.telemetry?.usageStatus).toBe('reported')
  })

  it('uses the target adapter default when the selected candidate configures no effort', async () => {
    const { service } = await setup(
      async () => fixtureReply('alibaba-decision-success.json'),
      { candidates: [{ id: 'candidate_1', provider: 'target-provider', model: 'target-model' }] },
    )
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.selection).toEqual({ provider: 'target-provider', model: 'target-model' })
    expect(outcome.selection).not.toHaveProperty('reasoningEffort')
  })

  it('applies an effort suggestion to the unchanged route', async () => {
    const { service } = await setup(async () => ({
      status: 200,
      body: {
        model: 'decision-model-preview',
        answers: {
          effort: { type: 'choice', choice: 'low', probabilities: { off: 0, low: 1, high: 0, max: 0 } },
          route: { type: 'choice', choice: 'current', probabilities: { current: 1, candidate_1: 0 } },
        },
        usage: { input_tokens: 12 },
      },
    }))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('applied')
    expect(outcome.selection).toEqual({
      provider: 'base-provider',
      model: 'base-model',
      reasoningEffort: 'low',
    })
    expect(outcome.telemetry?.outcome).toBe('applied')
  })

  it('abstains on an explicit current choice', async () => {
    const { service } = await setup(
      async () => fixtureReply('alibaba-decision-keep-current-multi.json'),
      { effortSelection: 'off' },
    )
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('fallback')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.suggestions).toEqual([
      { check: 'route', kind: 'abstain', reason: 'explicit_keep_current' },
    ])
    expect(outcome.telemetry?.outcome).toBe('abstained')
    expect(outcome.telemetry?.usage).toEqual({ inputTokens: 102 })
  })

  it('abstains when the companion Noul is below the configured threshold', async () => {
    const { service } = await setup(async () => ({
      status: 200,
      body: {
        answers: {
          route: { type: 'choice', choice: 'candidate_1', probabilities: { current: 0.4, candidate_1: 0.6 } },
          route_fit: { type: 'noul', noul: 0 },
        },
        usage: { input_tokens: 85 },
      },
    }), { effortSelection: 'off', routeFitThreshold: 0.5 })
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('fallback')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.suggestions).toEqual([
      { check: 'route', kind: 'abstain', reason: 'route_fit_below_threshold' },
    ])
    expect(outcome.telemetry?.outcome).toBe('abstained')
  })

  it('falls back on a native API error and keeps usage missing', async () => {
    const { service } = await setup(async () => fixtureReply('alibaba-decision-invalid.json'))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('fallback')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry).toMatchObject({
      outcome: 'unavailable',
      rejectionCode: 'api_error',
      usageStatus: 'missing',
    })
    expect(outcome.telemetry?.usage).toBeUndefined()
    expect(outcome.suggestions.every(suggestion => suggestion.kind === 'unavailable')).toBe(true)
  })

  it('falls back on a rejected credential', async () => {
    const { service } = await setup(async () => fixtureReply('alibaba-decision-invalid-key.json'))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('fallback')
    expect(outcome.telemetry?.rejectionCode).toBe('api_error')
    expect(outcome.telemetry?.usageStatus).toBe('missing')
  })

  it('falls back on a deadline timeout', async () => {
    const { service } = await setup(async () => ({
      status: 200,
      body: {},
      delayMs: 200,
    }), {}, 20)
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('fallback')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.rejectionCode).toBe('timeout')
    expect(outcome.telemetry?.usageStatus).toBe('missing')
    expect(outcome.blockingMs).toBeGreaterThanOrEqual(10)
  })

  it('propagates external cancellation instead of falling back', async () => {
    const { service } = await setup(async () => ({ status: 200, body: {}, delayMs: 200 }))
    const controller = new AbortController()
    setTimeout(() => { controller.abort(new Error('cancelled by host')) }, 10)
    await expect(service.resolveTaskStart(taskInput({}, controller.signal))).rejects.toThrow('cancelled by host')
  })

  it('rejects an unknown candidate answer', async () => {
    const { service } = await setup(async () => ({
      status: 200,
      body: {
        answers: {
          effort: { type: 'choice', choice: 'keep_current', probabilities: { keep_current: 1 } },
          route: { type: 'choice', choice: 'candidate_9', probabilities: { candidate_9: 1 } },
        },
        usage: { input_tokens: 7 },
      },
    }))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('fallback')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.suggestions).toEqual(expect.arrayContaining([
      { check: 'route', kind: 'unavailable', reason: 'unknown_candidate' },
      { check: 'effort', kind: 'abstain', reason: 'explicit_keep_current' },
    ]))
    expect(outcome.telemetry?.outcome).toBe('unavailable')
    expect(outcome.telemetry?.rejectionCode).toBe('unknown_candidate')
  })

  it('falls back when the credential is absent without sending a request', async () => {
    const { service, server } = await setup(async () => ({ status: 200, body: {} }))
    vi.stubEnv(KEY_ENV, '')
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('fallback')
    expect(outcome.telemetry?.rejectionCode).toBe('missing_credential')
    expect(server.requests).toHaveLength(0)
  })

  it('keeps native usage missing when the response reports none', async () => {
    const { service } = await setup(async () => ({
      status: 200,
      body: {
        answers: {
          effort: { type: 'choice', choice: 'low', probabilities: { low: 1 } },
          route: { type: 'choice', choice: 'current', probabilities: { current: 1 } },
        },
      },
    }))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.telemetry?.usageStatus).toBe('missing')
    expect(outcome.telemetry?.usage).toBeUndefined()
  })

  it('bounds the native state by truncating the task text', async () => {
    const task = 'x'.repeat(10_000)
    const { service, server } = await setup(async () => fixtureReply('alibaba-decision-keep-current-multi.json'), {
      maxStateBytes: 300,
      effortSelection: 'off',
    })
    const outcome = await service.resolveTaskStart(taskInput({ task }))
    expect(outcome.status).not.toBe('disabled')
    const state = server.requests[0]?.body['state'] as Record<string, unknown>
    expect(typeof state['task']).toBe('string')
    expect((state['task'] as string).length).toBeLessThan(task.length)
    expect(Buffer.byteLength(JSON.stringify(state), 'utf8')).toBeLessThanOrEqual(300)
  })

  it('falls back without a call when the fixed state alone exceeds the budget', async () => {
    const { service, server } = await setup(async () => ({ status: 200, body: {} }), { maxStateBytes: 10 })
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('fallback')
    expect(outcome.telemetry?.rejectionCode).toBe('state_too_large')
    expect(server.requests).toHaveLength(0)
  })

  it('keeps an outcome claim one-shot per Agent', async () => {
    const { service } = await setup(async () => fixtureReply('alibaba-decision-success.json'))
    const outcome = await service.resolveTaskStart(taskInput())
    const agent = {} as never
    service.bindTaskStart(agent, outcome)
    expect(service.claimTaskStart(agent)).toBe(outcome)
    expect(service.claimTaskStart(agent)).toBeUndefined()
  })

  it('submits no route question for a candidate whose effort the target does not declare', async () => {
    const { service, server } = await setup(async () => ({
      status: 200,
      body: {
        answers: { effort: { type: 'choice', choice: 'keep_current', probabilities: { keep_current: 1 } } },
      },
    }), {
      candidates: [{ id: 'candidate_1', provider: 'target-provider', model: 'target-model', effort: 'off' }],
    })
    await service.resolveTaskStart(taskInput())
    const questions = server.requests[0]?.body['questions'] as Record<string, unknown>
    expect(questions['route']).toBeUndefined()
    expect(questions['effort']).toBeDefined()
  })

  it('makes no call when no candidate accepts text and no effort judgment is available', async () => {
    const { service, server } = await setup(async () => ({ status: 200, body: {} }), {
      effortSelection: 'off',
      candidates: [{ id: 'candidate_1', provider: 'image-provider', model: 'image-model' }],
    })
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('disabled')
    expect(server.requests).toHaveLength(0)
  })
  it('makes no call when both judgments are off', async () => {
    const { service, server } = await setup(async () => ({ status: 200, body: {} }), {
      effortSelection: 'off',
      modelSwitch: 'off',
    })
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('disabled')
    expect(server.requests).toHaveLength(0)
  })

  it('submits only the effort question when model switching is off', async () => {
    const { service, server } = await setup(async () => ({
      status: 200,
      body: { answers: { effort: { type: 'choice', choice: 'low', probabilities: { low: 1 } } } },
    }), { modelSwitch: 'off' })
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.selection.reasoningEffort).toBe('low')
    const questions = server.requests[0]?.body['questions'] as Record<string, unknown>
    expect(questions['route']).toBeUndefined()
    expect(questions['effort']).toBeDefined()
  })

  it('omits an unverifiable candidate while still applying a valid effort suggestion', async () => {
    const server = await startDecisionServer(async () => ({
      status: 200,
      body: {
        answers: { effort: { type: 'choice', choice: 'low', probabilities: { low: 1 } } },
        usage: { input_tokens: 11 },
      },
    }))
    activeServer = server
    const ctx = new Context()
    activeCtx = ctx
    ctx.provide('llm', {
      listProviders: () => [
        { id: 'base-provider', name: 'Base' },
        { id: 'target-provider', name: 'Target' },
      ],
      listModels: async (provider: string) => provider === 'target-provider'
        ? [{ provider, id: 'target-model', name: 'Target' }]
        : [{ provider, id: 'base-model', name: 'Base' }],
      // Generic metadata for every id, including the misspelled one.
      resolveModelInfo: async (provider: string, model: string) => ({
        provider,
        id: model,
        name: model,
        inputModalities: ['text'],
        reasoning: { efforts: [effort('low'), effort('high'), effort('max')] },
      }),
    } as never)
    vi.stubEnv(KEY_ENV, 'test-key')
    const service = new DecisionRoutingService(ctx, resolveConfig({
      ...configFor(server.url),
      candidates: [{ id: 'candidate_1', provider: 'target-provider', model: 'target-modle', effort: 'high' }],
    }))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('applied')
    expect(outcome.selection).toEqual({
      provider: 'base-provider',
      model: 'base-model',
      reasoningEffort: 'low',
    })
    const request = server.requests[0]?.body ?? {}
    const questions = request['questions'] as Record<string, unknown>
    expect(questions['route']).toBeUndefined()
    const state = request['state'] as Record<string, unknown>
    expect(state).not.toHaveProperty('candidates')
  })

  it('falls back when the deadline expires during candidate lookup', async () => {
    const server = await startDecisionServer(async () => ({ status: 200, body: {} }))
    activeServer = server
    const ctx = new Context()
    activeCtx = ctx
    ctx.provide('llm', {
      listProviders,
      listModels,
      resolveModelInfo: async () => {
        await new Promise(resolve => setTimeout(resolve, 100))
        return models['base-provider/base-model']
      },
    } as never)
    vi.stubEnv(KEY_ENV, 'test-key')
    const service = new DecisionRoutingService(ctx, resolveConfig(configFor(server.url, 20)))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('fallback')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.rejectionCode).toBe('timeout')
    expect(server.requests).toHaveLength(0)
  })

  it('falls back when candidate lookup ends with an adapter abort', async () => {
    const server = await startDecisionServer(async () => ({ status: 200, body: {} }))
    activeServer = server
    const ctx = new Context()
    activeCtx = ctx
    ctx.provide('llm', {
      listProviders,
      listModels,
      resolveModelInfo: async () => { throw new DOMException('adapter abort', 'AbortError') },
    } as never)
    vi.stubEnv(KEY_ENV, 'test-key')
    const service = new DecisionRoutingService(ctx, resolveConfig(configFor(server.url)))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('fallback')
    expect(outcome.telemetry?.rejectionCode).toBe('api_error')
    expect(server.requests).toHaveLength(0)
  })

  it('omits the baseline effort from the native state when the selection has none', async () => {
    const { service, server } = await setup(async () => fixtureReply('alibaba-decision-success.json'))
    const baseline = { provider: 'base-provider', model: 'base-model' } as const
    const outcome = await service.resolveTaskStart(taskInput({ baseline }))
    const state = server.requests[0]?.body['state'] as { baseline: Record<string, unknown> }
    expect(state.baseline).not.toHaveProperty('effort')
    expect(outcome.selection).toEqual({ provider: 'target-provider', model: 'target-model', reasoningEffort: 'high' })
  })

  it('submits candidate descriptions and keeps declared effort options', async () => {
    const { service, server } = await setup(
      async () => fixtureReply('alibaba-decision-success.json'),
      {
        candidates: [{
          id: 'candidate_1',
          provider: 'target-provider',
          model: 'target-model',
          effort: 'high',
          description: 'Stronger target model',
        }],
      },
    )
    await service.resolveTaskStart(taskInput())
    const state = server.requests[0]?.body['state'] as Record<string, unknown>
    expect(state).not.toHaveProperty('candidates')
    const questions = server.requests[0]?.body['questions'] as { route: { criteria: Record<string, string> } }
    expect(questions.route.criteria['candidate_1']).toBe('Use target-provider/target-model with reasoning effort high. Stronger target model')
  })

  it('marks a missing effort answer unavailable without discarding the route answer', async () => {
    const { service } = await setup(async () => ({
      status: 200,
      body: {
        answers: { route: { type: 'choice', choice: 'current', probabilities: { current: 1, candidate_1: 0 } } },
      },
    }))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.suggestions).toEqual(expect.arrayContaining([
      { check: 'effort', kind: 'unavailable', reason: 'missing_field' },
      { check: 'route', kind: 'abstain', reason: 'explicit_keep_current' },
    ]))
  })

  it('rejects an effort choice outside the submitted criteria', async () => {
    const { service } = await setup(async () => ({
      status: 200,
      body: {
        answers: {
          effort: { type: 'choice', choice: 'turbo', probabilities: { turbo: 1 } },
          route: { type: 'choice', choice: 'current', probabilities: { current: 1 } },
        },
      },
    }))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.suggestions).toEqual(expect.arrayContaining([
      { check: 'effort', kind: 'unavailable', reason: 'unknown_option' },
    ]))
  })

  it('marks a missing route answer unavailable without discarding the effort answer', async () => {
    const { service } = await setup(async () => ({
      status: 200,
      body: { answers: { effort: { type: 'choice', choice: 'low', probabilities: { low: 1 } } } },
    }))
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.suggestions).toEqual(expect.arrayContaining([
      { check: 'route', kind: 'unavailable', reason: 'missing_field' },
      expect.objectContaining({ check: 'effort', kind: 'suggestion', value: 'low' }),
    ]))
  })

  it('marks the route unavailable when the configured route-fit answer is missing', async () => {
    const { service } = await setup(async () => ({
      status: 200,
      body: {
        answers: {
          effort: { type: 'choice', choice: 'keep_current', probabilities: { keep_current: 1 } },
          route: { type: 'choice', choice: 'candidate_1', probabilities: { candidate_1: 1 } },
        },
      },
    }), { routeFitThreshold: 0.5 })
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.suggestions).toEqual(expect.arrayContaining([
      { check: 'route', kind: 'unavailable', reason: 'missing_field' },
    ]))
    expect(outcome.status).toBe('fallback')
  })

  it('applies a route whose companion Noul clears the threshold', async () => {
    const { service } = await setup(async () => ({
      status: 200,
      body: {
        answers: {
          effort: { type: 'choice', choice: 'keep_current', probabilities: { keep_current: 1 } },
          route: { type: 'choice', choice: 'candidate_1', probabilities: { candidate_1: 1 } },
          route_fit: { type: 'noul', noul: 0.9 },
        },
      },
    }), { routeFitThreshold: 0.5 })
    const outcome = await service.resolveTaskStart(taskInput())
    expect(outcome.status).toBe('applied')
    expect(outcome.selection).toEqual({ provider: 'target-provider', model: 'target-model', reasoningEffort: 'high' })
  })

  it('times out when the baseline capability lookup ignores the signal', async () => {
    const server = await startDecisionServer(async () => ({ status: 200, body: {} }))
    activeServer = server
    const ctx = new Context()
    activeCtx = ctx
    ctx.provide('llm', {
      listProviders,
      listModels,
      resolveModelInfo: () => new Promise<LlmResolvedModelInfo>(() => {}),
    } as never)
    vi.stubEnv(KEY_ENV, 'test-key')
    const service = new DecisionRoutingService(ctx, resolveConfig(configFor(server.url, 20)))
    const outcome = await within(service.resolveTaskStart(taskInput()), 1_000, 'baseline lookup')
    expect(outcome.status).toBe('fallback')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.rejectionCode).toBe('timeout')
    expect(outcome.telemetry?.usageStatus).toBe('missing')
    expect(server.requests).toHaveLength(0)
  })

  it('times out when a candidate capability lookup ignores the signal', async () => {
    const server = await startDecisionServer(async () => ({ status: 200, body: {} }))
    activeServer = server
    const ctx = new Context()
    activeCtx = ctx
    ctx.provide('llm', {
      listProviders,
      listModels,
      resolveModelInfo: (provider: string) => provider === 'base-provider'
        ? Promise.resolve(models['base-provider/base-model'])
        : new Promise<LlmResolvedModelInfo>(() => {}),
    } as never)
    vi.stubEnv(KEY_ENV, 'test-key')
    const service = new DecisionRoutingService(ctx, resolveConfig(configFor(server.url, 20)))
    const outcome = await within(service.resolveTaskStart(taskInput()), 1_000, 'candidate lookup')
    expect(outcome.status).toBe('fallback')
    expect(outcome.selection).toEqual(BASELINE)
    expect(outcome.telemetry?.rejectionCode).toBe('timeout')
    expect(server.requests).toHaveLength(0)
  })

  it('propagates the original cancellation reason while a capability lookup is pending', async () => {
    const server = await startDecisionServer(async () => ({ status: 200, body: {} }))
    activeServer = server
    const ctx = new Context()
    activeCtx = ctx
    ctx.provide('llm', {
      listProviders,
      listModels,
      resolveModelInfo: () => new Promise<LlmResolvedModelInfo>(() => {}),
    } as never)
    vi.stubEnv(KEY_ENV, 'test-key')
    const reason = new Error('cancelled by host')
    const controller = new AbortController()
    const service = new DecisionRoutingService(ctx, resolveConfig(configFor(server.url, 5_000)))
    setTimeout(() => { controller.abort(reason) }, 10)
    await expect(within(
      service.resolveTaskStart(taskInput({}, controller.signal)),
      1_000,
      'cancelled lookup',
    )).rejects.toBe(reason)
    expect(server.requests).toHaveLength(0)
  })

  it('releases the deadline timer once a decision falls back', async () => {
    const ctx = new Context()
    activeCtx = ctx
    ctx.provide('llm', { resolveModelInfo, listProviders, listModels } as never)
    vi.unstubAllEnvs()
    const service = new DecisionRoutingService(ctx, resolveConfig(configFor('http://127.0.0.1:9/native', 60_000)))
    vi.useFakeTimers()
    try {
      const pending = service.resolveTaskStart(taskInput())
      expect(vi.getTimerCount()).toBe(1)
      const outcome = await pending
      expect(outcome.status).toBe('fallback')
      expect(outcome.telemetry?.rejectionCode).toBe('missing_credential')
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases the deadline timer when the caller cancels', async () => {
    const ctx = new Context()
    activeCtx = ctx
    ctx.provide('llm', {
      listProviders,
      listModels,
      resolveModelInfo: () => new Promise<LlmResolvedModelInfo>(() => {}),
    } as never)
    vi.unstubAllEnvs()
    const reason = new Error('cancelled while waiting')
    const controller = new AbortController()
    const service = new DecisionRoutingService(ctx, resolveConfig(configFor('http://127.0.0.1:9/native', 60_000)))
    vi.useFakeTimers()
    try {
      const pending = service.resolveTaskStart(taskInput({}, controller.signal))
      expect(vi.getTimerCount()).toBe(1)
      controller.abort(reason)
      await expect(pending).rejects.toBe(reason)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a capability lookup that succeeds after the timeout and stays usable afterwards', async () => {
    const fixture = await fixtureReply('alibaba-decision-success.json')
    const server = await startDecisionServer(async () => fixture)
    activeServer = server
    const deferred = deferredInfo()
    let candidateCalls = 0
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const ctx = new Context()
      activeCtx = ctx
      ctx.provide('llm', {
        listProviders,
        listModels,
        resolveModelInfo: async (provider: string, model: string) => {
          if (provider === 'target-provider') {
            candidateCalls += 1
            if (candidateCalls === 1) return await deferred.promise
          }
          return await resolveModelInfo(provider, model)
        },
      } as never)
      vi.stubEnv(KEY_ENV, 'test-key')
      const service = new DecisionRoutingService(ctx, resolveConfig(configFor(server.url, 150)))
      const first = await within(service.resolveTaskStart(taskInput()), 2_000, 'abandoned decision')
      expect(first.status).toBe('fallback')
      expect(first.selection).toEqual(BASELINE)
      expect(first.telemetry?.rejectionCode).toBe('timeout')

      const target = models['target-provider/target-model']
      if (target === undefined) throw new Error('missing target fixture')
      deferred.resolve(target)
      await settle()
      expect(first.status).toBe('fallback')
      expect(first.selection).toEqual(BASELINE)

      const second = await within(service.resolveTaskStart(taskInput()), 2_000, 'later decision')
      expect(second.status).toBe('applied')
      expect(second.selection).toEqual({
        provider: 'target-provider',
        model: 'target-model',
        reasoningEffort: 'high',
      })
      expect(second.telemetry?.rejectionCode).toBeUndefined()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
  })

  it('ignores a capability lookup that rejects after the timeout and stays usable afterwards', async () => {
    const fixture = await fixtureReply('alibaba-decision-success.json')
    const server = await startDecisionServer(async () => fixture)
    activeServer = server
    const deferred = deferredInfo()
    let candidateCalls = 0
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const ctx = new Context()
      activeCtx = ctx
      ctx.provide('llm', {
        listProviders,
        listModels,
        resolveModelInfo: async (provider: string, model: string) => {
          if (provider === 'target-provider') {
            candidateCalls += 1
            if (candidateCalls === 1) return await deferred.promise
          }
          return await resolveModelInfo(provider, model)
        },
      } as never)
      vi.stubEnv(KEY_ENV, 'test-key')
      const service = new DecisionRoutingService(ctx, resolveConfig(configFor(server.url, 150)))
      const first = await within(service.resolveTaskStart(taskInput()), 2_000, 'abandoned decision')
      expect(first.status).toBe('fallback')
      expect(first.selection).toEqual(BASELINE)
      expect(first.telemetry?.rejectionCode).toBe('timeout')

      deferred.reject(new Error('late lookup failure'))
      await settle()
      expect(first.status).toBe('fallback')
      expect(first.selection).toEqual(BASELINE)

      const second = await within(service.resolveTaskStart(taskInput()), 2_000, 'later decision')
      expect(second.status).toBe('applied')
      expect(second.selection).toEqual({
        provider: 'target-provider',
        model: 'target-model',
        reasoningEffort: 'high',
      })
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
  })
})

describe('routing configuration', () => {
  it('rejects an enabled decision without a native route', () => {
    expect(() => resolveConfig({ enabled: true })).toThrow(/decision is required/)
  })

  it('rejects duplicate candidate ids and the reserved current id', () => {
    expect(() => resolveConfig({
      candidates: [
        { id: 'candidate_1', provider: 'p', model: 'm' },
        { id: 'candidate_1', provider: 'p', model: 'n' },
      ],
    })).toThrow(/duplicate candidate id/)
    expect(() => resolveConfig({
      candidates: [{ id: 'current', provider: 'p', model: 'm' }],
    })).toThrow(/reserved/)
  })

  it('rejects a non-http endpoint', () => {
    expect(() => resolveConfig({
      enabled: true,
      maxStateBytes: 100,
      decision: { provider: 'a', model: 'm', endpoint: 'ftp://example.test', timeoutMs: 10 },
    })).toThrow(/http/)
  })

  it('requires a bounded tool-summary budget when the Agent Loop stage is enabled', () => {
    const endpoint = 'https://example.test/compatible-mode/v1/systemone'
    expect(() => resolveConfig({ ...configFor(endpoint), stages: { agentLoop: true } }))
      .toThrow(/maxToolSummaryBytes is required/)
    expect(() => resolveConfig({
      ...configFor(endpoint),
      stages: { agentLoop: true },
      maxToolSummaryBytes: 0,
    })).toThrow(/positive integer/)
    expect(() => resolveConfig({
      ...configFor(endpoint),
      stages: { agentLoop: true },
      maxToolSummaryBytes: 4096,
    })).toThrow(/less than maxStateBytes/)
    expect(resolveConfig({
      ...configFor(endpoint),
      stages: { agentLoop: true },
      maxToolSummaryBytes: 512,
    })).toMatchObject({ agentLoop: true, maxToolSummaryBytes: 512 })
  })

  it('rejects empty candidate identities, providers, models, and efforts', () => {
    expect(() => resolveConfig({ candidates: [{ id: ' ', provider: 'p', model: 'm' }] })).toThrow(/candidate id/)
    expect(() => resolveConfig({ candidates: [{ id: 'c', provider: '', model: 'm' }] })).toThrow(/provider/)
    expect(() => resolveConfig({ candidates: [{ id: 'c', provider: 'p', model: '' }] })).toThrow(/model/)
    expect(() => resolveConfig({ candidates: [{ id: 'c', provider: 'p', model: 'm', effort: ' ' }] })).toThrow(/effort/)
  })

  it('rejects a relative endpoint and an out-of-range route-fit threshold', () => {
    expect(() => resolveConfig({
      enabled: true,
      maxStateBytes: 100,
      decision: { provider: 'a', model: 'm', endpoint: 'not a url', timeoutMs: 10 },
    })).toThrow(/absolute URL/)
    expect(() => resolveConfig({ routeFitThreshold: 1.5 })).toThrow(/between 0 and 1/)
    expect(() => resolveConfig({ routeFitThreshold: -0.1 })).toThrow(/between 0 and 1/)
  })

  it('requires maxStateBytes and a positive integer deadline while enabled', () => {
    expect(() => resolveConfig({
      enabled: true,
      decision: { provider: 'a', model: 'm', endpoint: 'https://example.test', timeoutMs: 10 },
    })).toThrow(/maxStateBytes/)
    expect(() => resolveConfig({
      enabled: true,
      maxStateBytes: 100,
      decision: { provider: 'a', model: 'm', endpoint: 'https://example.test', timeoutMs: 0 },
    })).toThrow(/timeoutMs/)
    expect(() => resolveConfig({
      enabled: true,
      maxStateBytes: 100,
      decision: { provider: 'a', model: 'm', endpoint: 'https://example.test', timeoutMs: 1.5 },
    })).toThrow(/timeoutMs/)
  })

  it('rejects empty decision identity fields', () => {
    expect(() => resolveConfig({
      enabled: true,
      maxStateBytes: 100,
      decision: { provider: '', model: 'm', endpoint: 'https://example.test', timeoutMs: 10 },
    })).toThrow(/decision.provider/)
    expect(() => resolveConfig({
      enabled: true,
      maxStateBytes: 100,
      decision: { provider: 'a', model: '', endpoint: 'https://example.test', timeoutMs: 10 },
    })).toThrow(/decision.model/)
    expect(() => resolveConfig({
      enabled: true,
      maxStateBytes: 100,
      decision: { provider: 'a', model: 'm', endpoint: '', timeoutMs: 10 },
    })).toThrow(/decision.endpoint/)
  })

  it('defaults feature modes and the credential variable', () => {
    const disabled = resolveConfig({})
    expect(disabled).toMatchObject({
      enabled: false,
      mode: 'shadow',
      taskStart: true,
      effortSelection: 'shadow',
      modelSwitch: 'shadow',
    })
    const enabled = resolveConfig({
      enabled: true,
      maxStateBytes: 100,
      decision: { provider: 'a', model: 'm', endpoint: 'https://example.test', timeoutMs: 10, apiKeyEnv: ' ' },
    })
    expect(enabled.decision?.apiKeyEnv).toBe('DASHSCOPE_API_KEY')
    expect(enabled.effortSelection).toBe('shadow')
    expect(enabled.modelSwitch).toBe('shadow')
  })

  it('leaves delegation uncapped unless the configuration sets a limit', () => {
    const route = { provider: 'a', model: 'm', endpoint: 'https://example.test', timeoutMs: 10 }
    const candidates = [{ id: 'sub_1', provider: 'qwen', model: 'small' }]
    const uncapped = resolveConfig({
      enabled: true,
      maxStateBytes: 100,
      decision: route,
      delegation: { mode: 'apply', provider: 'spawn', candidates },
    })
    expect(uncapped.delegation?.maxPerTask).toBe(Number.POSITIVE_INFINITY)
    const capped = resolveConfig({
      enabled: true,
      maxStateBytes: 100,
      decision: route,
      delegation: { mode: 'apply', provider: 'spawn', maxPerTask: 3, candidates },
    })
    expect(capped.delegation?.maxPerTask).toBe(3)
  })
})

describe('plugin mount', () => {
  it('creates the decision routing service through the function plugin', async () => {
    const ctx = new Context()
    ctx.provide('llm', {} as never)
    await ctx.plugin(plugin, { enabled: false })
    expect(ctx.get('decisionRouting')).toBeInstanceOf(DecisionRoutingService)
    await ctx.fiber.dispose()
  })
})
