import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { RetryId } from '@deepseek-ai/dsh-llm-retry/types'
import SessionStore, { canonicalHeader } from '@deepseek-ai/dsh-session'
import type { EpochHeader, Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { ModelUsageBySessionProjection } from '@deepseek-ai/dsh-token-meter/client'

async function harness(): Promise<{
  ctx: Context
  session: Session
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  return { ctx, session: ctx.sessions.create() }
}

function header(provider: string, model: string): EpochHeader {
  return canonicalHeader({ config: { provider, model } })
}

function appendHeader(session: Session, provider: string, model: string): void {
  session.append('request/header', { header: header(provider, model), reason: 'initial' })
}

function appendAttempt(session: Session, usage: TokenUsage, turn = 1, step = 1): void {
  session.append('assistant/attempt', {
    turn,
    step,
    stream: [{ type: 'chunk', time: 0, chunk: { type: 'usage', usage } }],
  })
}

function appendFinal(
  session: Session,
  usage: TokenUsage,
  provider: string,
  model: string,
  turn = 1,
  step = 1,
): void {
  session.append('assistant/message', {
    turn,
    step,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [],
      source: { kind: 'model', provider, model },
    }),
    usage,
  }, { surfaceOp: 'append' })
}

function usageFor(
  provider: string,
  input: number,
  output: number,
  extras: Omit<TokenUsage, 'inputTokens' | 'outputTokens'> = {},
): { usage: TokenUsage; provider: string } {
  return {
    provider,
    usage: { inputTokens: input, outputTokens: output, ...extras },
  }
}

const modelUsage = (ctx: Context, session: Session): ModelUsageBySessionProjection =>
  ctx.tokenMeter.modelUsage(session)

describe('modelUsageBySession projection', () => {
  it('attributes attempts to actual routes and replaces stream usage with the final message', async () => {
    const { ctx, session } = await harness()
    appendHeader(session, 'mock', 'model-x')
    appendAttempt(session, usageFor('mock', 10, 2, { cacheReadTokens: 3 }).usage)
    appendFinal(session, {
      inputTokens: 14,
      outputTokens: 5,
      cacheReadTokens: 8,
      cacheWriteTokens: 1,
      totalTokens: 28,
      reasoningTokens: 3,
    }, 'mock', 'model-x')

    appendHeader(session, 'mock', 'model-y')
    appendAttempt(session, usageFor('mock', 20, 4, { cacheReadTokens: 2 }).usage, 1, 2)
    appendFinal(session, {
      inputTokens: 20,
      outputTokens: 4,
      cacheReadTokens: 2,
    }, 'mock', 'model-y', 1, 2)

    expect(modelUsage(ctx, session)).toEqual({
      routes: [
        {
          provider: 'mock',
          model: 'model-x',
          uncachedInputTokens: 14,
          outputTokens: 5,
          cacheReadTokens: 8,
          cacheWriteTokens: 1,
          totalTokens: 28,
          reasoningTokens: 3,
          attempts: 1,
          usageReports: 1,
          missingUsage: 0,
          coverage: 'complete',
        },
        {
          provider: 'mock',
          model: 'model-y',
          uncachedInputTokens: 20,
          outputTokens: 4,
          cacheReadTokens: 2,
          attempts: 1,
          usageReports: 1,
          missingUsage: 0,
          coverage: 'complete',
        },
      ],
      unattributed: { attempts: 0, usageReports: 0, missingUsage: 0, missingRoute: 0 },
    })
  })

  it('counts a retried attempt separately and replaces only the final sample of each attempt', async () => {
    const { ctx, session } = await harness()
    const retryId = brandString<RetryId>('model-usage-retry')
    appendHeader(session, 'mock', 'model-x')
    appendAttempt(session, usageFor('mock', 10, 2).usage)
    session.append('llm/retry', {
      retryId,
      turn: 1,
      step: 1,
      provider: 'mock',
      mode: 'normal',
      policyKey: 'test',
      retry: 1,
      maxRetries: 1,
      delayMs: 0,
      failure: { code: 'RATE_LIMIT', message: 'busy', status: 429 },
    })
    session.append('llm/retry-started', { retryId, turn: 1, step: 1, retry: 1 })
    appendAttempt(session, usageFor('mock', 12, 4).usage)
    appendFinal(session, usageFor('mock', 14, 5).usage, 'mock', 'model-x')

    expect(modelUsage(ctx, session).routes).toEqual([{
      provider: 'mock',
      model: 'model-x',
      uncachedInputTokens: 24,
      outputTokens: 7,
      attempts: 2,
      usageReports: 2,
      missingUsage: 0,
      coverage: 'complete',
    }])
  })

  it('keeps missing usage and missing routes explicit instead of zero-filling a known route', async () => {
    const { ctx, session } = await harness()
    appendAttempt(session, usageFor('mock', 9, 1).usage)

    expect(modelUsage(ctx, session)).toEqual({
      routes: [],
      unattributed: { attempts: 1, usageReports: 1, missingUsage: 0, missingRoute: 1 },
    })

    appendHeader(session, 'mock', 'model-x')
    session.append('assistant/attempt', {
      turn: 1,
      step: 2,
      stream: [{
        type: 'chunk',
        time: 0,
        chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'down' } } },
      }],
    })

    expect(modelUsage(ctx, session).routes).toEqual([{
      provider: 'mock',
      model: 'model-x',
      uncachedInputTokens: 0,
      outputTokens: 0,
      attempts: 1,
      usageReports: 0,
      missingUsage: 1,
      coverage: 'partial',
    }])
  })

  it('excludes fork-inherited usage and keeps the child owned suffix independent', async () => {
    const { ctx, session: parent } = await harness()
    parent.append('turn/start', { turn: 1 })
    appendHeader(parent, 'mock', 'model-x')
    appendAttempt(parent, usageFor('mock', 10, 2).usage)
    appendFinal(parent, usageFor('mock', 10, 2).usage, 'mock', 'model-x')
    parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const childId = brandString<SessionId>('model-usage-fork-child')
    const child = ctx.sessions.fork(parent, undefined, childId)
    expect(child.header.isSeeded).toBe(true)
    appendHeader(child, 'mock', 'model-y')
    appendAttempt(child, usageFor('mock', 20, 4, { cacheReadTokens: 2 }).usage)
    appendFinal(child, usageFor('mock', 20, 4, { cacheReadTokens: 2 }).usage, 'mock', 'model-y')

    expect(modelUsage(ctx, child).routes).toEqual([{
      provider: 'mock',
      model: 'model-y',
      uncachedInputTokens: 20,
      outputTokens: 4,
      cacheReadTokens: 2,
      attempts: 1,
      usageReports: 1,
      missingUsage: 0,
      coverage: 'complete',
    }])
    expect(modelUsage(ctx, parent).routes).toEqual([{
      provider: 'mock',
      model: 'model-x',
      uncachedInputTokens: 10,
      outputTokens: 2,
      attempts: 1,
      usageReports: 1,
      missingUsage: 0,
      coverage: 'complete',
    }])
  })

  it('keeps two roots with the same route independent', async () => {
    const { ctx, session: first } = await harness()
    const second = ctx.sessions.create(brandString<SessionId>('model-usage-second'))
    for (const [session, input] of [[first, 10], [second, 99]] as const) {
      appendHeader(session, 'mock', 'model-x')
      appendAttempt(session, usageFor('mock', input, 1).usage)
      appendFinal(session, usageFor('mock', input, 1).usage, 'mock', 'model-x')
    }

    expect(modelUsage(ctx, first).routes[0]?.uncachedInputTokens).toBe(10)
    expect(modelUsage(ctx, second).routes[0]?.uncachedInputTokens).toBe(99)
  })

  it('replays native provider usage without double-counting reasoning tokens', async () => {
    const fixture = JSON.parse(readFileSync(
      new URL('./fixtures/native-model-usage.json', import.meta.url),
      'utf8',
    )) as {
      provider: string
      model: string
      tokenUsage: TokenUsage
    }
    const { ctx, session } = await harness()
    appendHeader(session, fixture.provider, fixture.model)
    appendFinal(session, fixture.tokenUsage, fixture.provider, fixture.model)

    expect(modelUsage(ctx, session).routes).toEqual([{
      provider: fixture.provider,
      model: fixture.model,
      uncachedInputTokens: 33,
      outputTokens: 8,
      cacheReadTokens: 0,
      totalTokens: 41,
      reasoningTokens: 8,
      attempts: 1,
      usageReports: 1,
      missingUsage: 0,
      coverage: 'complete',
    }])
  })

  it('keeps baseline usage and task timing while Decision stays off', async () => {
    const { ctx, session } = await harness()
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'baseline task' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    appendHeader(session, 'mock', 'model-x')
    appendAttempt(session, usageFor('mock', 10, 2).usage)
    appendFinal(session, usageFor('mock', 10, 2).usage, 'mock', 'model-x')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const messages = session.deriveMessages()
    expect(ctx.tokenMeter.modelUsage(session).routes[0]?.uncachedInputTokens).toBe(10)
    expect(ctx.tokenMeter.taskRuns(session)).toMatchObject([{
      taskRunId: 'turn:1',
      terminalState: 'completed',
      decisionBlockingMs: { task_start: 0, agent_loop: 0 },
      decisions: [],
    }])
    expect(ctx.tokenMeter.decisionTelemetry(session)).toEqual([])
    expect(session.deriveMessages()).toEqual(messages)
  })
})
