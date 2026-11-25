import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createMessage } from '@deepseek-ai/dsh-llm'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionLogOffset, canonicalHeader } from '@deepseek-ai/dsh-session'
import type { EpochHeader, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { buildConversationUsage, type ConversationUsageQuery } from '../src/conversation-usage.ts'

async function harness(): Promise<{ ctx: Context; root: Session }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  return { ctx, root: ctx.sessions.create() }
}

function header(provider: string, model: string): EpochHeader {
  return canonicalHeader({ config: { provider, model } })
}

function appendUsage(
  session: Session,
  provider: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
  turn = 1,
  step = 1,
  extras: Omit<TokenUsage, 'inputTokens' | 'outputTokens'> = {},
): void {
  const usage: TokenUsage = { inputTokens, outputTokens, ...extras }
  session.append('request/header', { header: header(provider, model), reason: 'initial' })
  session.append('assistant/attempt', {
    turn,
    step,
    stream: [{
      type: 'chunk',
      time: 0,
      chunk: { type: 'usage', usage },
    }],
  })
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

function appendClosedTurn(session: Session, turn = 1): void {
  session.append('turn/start', { turn })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function appendChild(ctx: Context, root: Session, id: string): Session {
  return ctx.sessions.create(brandString<SessionId>(id), {
    meta: { origin: 'subagent', parentSession: root.id },
  })
}

describe('conversation usage', () => {
  it('splits root and delegated rows by actual model without re-billing fork history', async () => {
    const { ctx, root } = await harness()
    appendClosedTurn(root)
    appendUsage(root, 'mock', 'model-x', 700, 10, 1, 1)
    appendUsage(root, 'mock', 'model-y', 300, 10, 1, 2)

    const childId = brandString<SessionId>('conversation-child')
    const child = ctx.sessions.create(childId, {
      seed: root.snapshotEvents(),
      inheritedEventCount: SessionLogOffset(root.seq),
      meta: {
        origin: 'subagent',
        parentSession: root.id,
        isSeeded: true,
      },
    })
    appendUsage(child, 'mock', 'model-y', 200, 10, 2, 1)

    const usage = await ctx.tokenMeter.conversationUsage(root)
    expect(usage.models).toEqual([
      {
        provider: 'mock',
        model: 'model-x',
        uncachedInputTokens: 700,
        outputTokens: 10,
        attempts: 1,
        usageReports: 1,
        missingUsage: 0,
        coverage: 'complete',
        root: {
          uncachedInputTokens: 700,
          outputTokens: 10,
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
      },
      {
        provider: 'mock',
        model: 'model-y',
        uncachedInputTokens: 500,
        outputTokens: 20,
        attempts: 2,
        usageReports: 2,
        missingUsage: 0,
        coverage: 'complete',
        root: {
          uncachedInputTokens: 300,
          outputTokens: 10,
          attempts: 1,
          usageReports: 1,
          missingUsage: 0,
          coverage: 'complete',
        },
        delegated: {
          uncachedInputTokens: 200,
          outputTokens: 10,
          attempts: 1,
          usageReports: 1,
          missingUsage: 0,
          coverage: 'complete',
        },
      },
    ])
    expect(usage.children).toHaveLength(1)
    expect(usage.children[0]).toMatchObject({ sessionId: child.id, depth: 1, mode: 'local' })
    expect(usage.externalUncovered).toBe(0)
    expect(usage.unavailableChildren).toBe(0)
  })

  it('does not include an ordinary fork as a delegated child', async () => {
    const { ctx, root } = await harness()
    appendClosedTurn(root)
    appendUsage(root, 'mock', 'model-x', 100, 1)
    const fork = ctx.sessions.fork(root)
    appendUsage(fork, 'mock', 'model-y', 50, 1)

    const usage = await ctx.tokenMeter.conversationUsage(root)
    expect(usage.models.map(row => [row.model, row.uncachedInputTokens])).toEqual([['model-x', 100]])
    expect(usage.children).toEqual([])
  })

  it('keeps two conversation roots independent even with the same model', async () => {
    const { ctx, root } = await harness()
    const other = ctx.sessions.create(brandString<SessionId>('conversation-other'))
    appendClosedTurn(root)
    appendUsage(root, 'mock', 'model-x', 10, 1)
    appendClosedTurn(other)
    appendUsage(other, 'mock', 'model-x', 90, 1)

    expect((await ctx.tokenMeter.conversationUsage(root)).models[0]?.uncachedInputTokens).toBe(10)
    expect((await ctx.tokenMeter.conversationUsage(other)).models[0]?.uncachedInputTokens).toBe(90)
  })

  it('marks cataloged external children as uncovered instead of zero', async () => {
    const { ctx, root } = await harness()
    const usage = await buildConversationUsage(
      root,
      {
        readUsage: session => ctx.tokenMeter.modelUsage(session),
        projections: {
          snapshot: () => ({
            values: {
              subagentCatalog: [{
                id: brandString<SessionId>('external-child'),
                mode: 'external',
                createdAt: 1,
              }],
            },
          }),
        },
      },
    )
    expect(usage.externalUncovered).toBe(1)
    expect(usage.persistedDiscovery).toBe('unavailable')
    expect(usage.children).toEqual([{
      sessionId: 'external-child',
      depth: 1,
      mode: 'external',
      usage: 'uncovered',
    }])
  })

  it('reads a completed child that is no longer live when its parent is reopened', async () => {
    const { ctx, root } = await harness()
    appendClosedTurn(root)
    appendUsage(root, 'mock', 'model-x', 700, 10)
    const childId = brandString<SessionId>('completed-child')
    let child!: Session
    const owner = ctx.plugin({
      inject: ['sessions'],
      apply(scope: Context) {
        child = scope.sessions.create(childId, {
          meta: { origin: 'subagent', parentSession: root.id },
        })
        appendClosedTurn(child)
        appendUsage(child, 'mock', 'model-y', 200, 10)
      },
    })
    await owner
    const header = child.header
    const events = child.snapshotEvents()
    await owner.dispose()
    expect(ctx.sessions.get(childId)).toBeUndefined()

    const persisted = Session.create(childId, events, header, SessionLogOffset(0))
    const query: ConversationUsageQuery = {
      listSessions: async () => [{ header }],
      inspectSession: async (sessionId, read) => {
        expect(sessionId).toBe(childId)
        return read(persisted)
      },
    }
    const usage = await buildConversationUsage(root, {
      sessions: ctx.get('sessions'),
      readUsage: session => ctx.tokenMeter.modelUsage(session),
      query,
    })
    expect(usage.persistedDiscovery).toBe('complete')
    expect(usage.children).toHaveLength(1)
    const [childUsage] = usage.children
    expect(childUsage).toMatchObject({ sessionId: childId, depth: 1, mode: 'local' })
    if (childUsage?.mode === 'local') {
      expect(childUsage.usage.routes[0]).toMatchObject({ model: 'model-y', uncachedInputTokens: 200 })
    }
    expect(usage.models.map(row => [row.model, row.uncachedInputTokens])).toEqual([
      ['model-x', 700],
      ['model-y', 200],
    ])
  })

  it('keeps complete optional buckets when only the root uses a model', async () => {
    const { ctx, root } = await harness()
    appendClosedTurn(root)
    appendUsage(root, 'mock', 'model-root', 100, 5, 1, 1, {
      cacheReadTokens: 7,
      cacheWriteTokens: 3,
      totalTokens: 115,
      reasoningTokens: 2,
    })
    const usage = await ctx.tokenMeter.conversationUsage(root)
    expect(usage.models).toEqual([{
      provider: 'mock',
      model: 'model-root',
      uncachedInputTokens: 100,
      outputTokens: 5,
      cacheReadTokens: 7,
      cacheWriteTokens: 3,
      totalTokens: 115,
      reasoningTokens: 2,
      attempts: 1,
      usageReports: 1,
      missingUsage: 0,
      coverage: 'complete',
      root: {
        uncachedInputTokens: 100,
        outputTokens: 5,
        cacheReadTokens: 7,
        cacheWriteTokens: 3,
        totalTokens: 115,
        reasoningTokens: 2,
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
    }])
  })

  it('keeps complete optional buckets when only a delegated child uses a model', async () => {
    const { ctx, root } = await harness()
    appendClosedTurn(root)
    const child = appendChild(ctx, root, 'delegated-only-child')
    appendClosedTurn(child)
    appendUsage(child, 'mock', 'model-child', 200, 8, 1, 1, {
      cacheReadTokens: 11,
      totalTokens: 219,
      reasoningTokens: 4,
    })
    const usage = await ctx.tokenMeter.conversationUsage(root)
    expect(usage.models).toEqual([{
      provider: 'mock',
      model: 'model-child',
      uncachedInputTokens: 200,
      outputTokens: 8,
      cacheReadTokens: 11,
      totalTokens: 219,
      reasoningTokens: 4,
      attempts: 1,
      usageReports: 1,
      missingUsage: 0,
      coverage: 'complete',
      root: {
        uncachedInputTokens: 0,
        outputTokens: 0,
        attempts: 0,
        usageReports: 0,
        missingUsage: 0,
        coverage: 'missing',
      },
      delegated: {
        uncachedInputTokens: 200,
        outputTokens: 8,
        cacheReadTokens: 11,
        totalTokens: 219,
        reasoningTokens: 4,
        attempts: 1,
        usageReports: 1,
        missingUsage: 0,
        coverage: 'complete',
      },
    }])
  })

  it('drops an optional bucket only when a participating side omitted it', async () => {
    const { ctx, root } = await harness()
    appendClosedTurn(root)
    appendUsage(root, 'mock', 'model-z', 100, 5, 1, 1, { cacheReadTokens: 7, totalTokens: 112 })
    const child = appendChild(ctx, root, 'mixed-side-child')
    appendClosedTurn(child)
    appendUsage(child, 'mock', 'model-z', 50, 2, 1, 1, { totalTokens: 52 })

    const usage = await ctx.tokenMeter.conversationUsage(root)
    const [row] = usage.models
    expect(row).toMatchObject({
      model: 'model-z',
      uncachedInputTokens: 150,
      outputTokens: 7,
      totalTokens: 164,
      attempts: 2,
      coverage: 'complete',
    })
    expect(row).not.toHaveProperty('cacheReadTokens')
    expect(row).not.toHaveProperty('cacheWriteTokens')
    expect(row).not.toHaveProperty('reasoningTokens')
  })

  it('keeps optional buckets per model when root and delegated children use different models', async () => {
    const { ctx, root } = await harness()
    appendClosedTurn(root)
    appendUsage(root, 'mock', 'model-a', 100, 5, 1, 1, { cacheReadTokens: 1, totalTokens: 106 })
    const child = appendChild(ctx, root, 'different-model-child')
    appendClosedTurn(child)
    appendUsage(child, 'mock', 'model-b', 50, 2, 1, 1, { cacheWriteTokens: 2, totalTokens: 54 })

    const usage = await ctx.tokenMeter.conversationUsage(root)
    expect(usage.models.map(row => [row.model, row.totalTokens, row.cacheReadTokens, row.cacheWriteTokens])).toEqual([
      ['model-a', 106, 1, undefined],
      ['model-b', 54, undefined, 2],
    ])
  })
})
