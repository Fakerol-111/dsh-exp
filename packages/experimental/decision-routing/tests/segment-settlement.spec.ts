/**
 * Host-side settlement rules: scope parsing, stop/file/delivery classification,
 * and the executor budget that stops a child before it wastes more of its
 * allowance. A completed read-only run is a delivery, not "no progress".
 */

import { describe, expect, it } from 'vitest'
import { brandNumber } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import {
  boundAnswer,
  classifySegment,
  deliveryOf,
  parseScopePaths,
  SegmentRunMonitor,
  segmentStopOf,
} from '../src/delegation.ts'
import type { ResolvedSegmentBudget } from '../src/config.ts'

const BUDGET: ResolvedSegmentBudget = {
  maxRequests: 5,
  maxTokens: 1_000,
  maxRequestsPerTask: 60,
  maxTokensPerTask: 100_000,
}

/** One task-run ledger, as the controller shares it between segments. */
function ledger(): { requests: number; tokens: number } {
  return { requests: 0, tokens: 0 }
}

describe('parseScopePaths', () => {
  it('reads files and directories from a comma-separated scope', () => {
    expect(parseScopePaths('packages/happy-dom/src/fetch/FetchBodyUtility.ts, packages/happy-dom/src/fetch'))
      .toEqual(['packages/happy-dom/src/fetch/FetchBodyUtility.ts', 'packages/happy-dom/src/fetch'])
  })

  it('normalizes a leading ./ and strips a trailing slash', () => {
    expect(parseScopePaths('./src/fetch/')).toEqual(['src/fetch'])
  })

  it('rejects prose, traversal, and absolute paths', () => {
    expect(parseScopePaths('the fetch body utility')).toEqual([])
    expect(parseScopePaths('../outside.ts')).toEqual([])
    expect(parseScopePaths('/etc/passwd')).toEqual([])
  })
})

describe('classifySegment', () => {
  const base = {
    changedFiles: 1,
    outOfScope: 0,
    unsettledToolCall: false,
    acceptanceRan: true,
    acceptancePassed: true,
    stopClass: 'completed' as const,
    delivered: true,
  }

  it('reports a completed read-only run as delivered work, not no progress', () => {
    expect(classifySegment({ ...base, changedFiles: 0 })).toBe('read_only_completed')
    expect(classifySegment({ ...base, changedFiles: 0, delivered: false })).toBe('no_change')
  })

  it('does not call an interrupted read-only run completed', () => {
    expect(classifySegment({ ...base, changedFiles: 0, stopClass: 'budget' })).toBe('no_change')
    expect(classifySegment({ ...base, changedFiles: 0, stopClass: 'timeout' })).toBe('no_change')
  })

  it('treats an out-of-scope or unsettled change as unsafe', () => {
    expect(classifySegment({ ...base, outOfScope: 1 })).toBe('unsafe_or_unknown')
    expect(classifySegment({ ...base, unsettledToolCall: true })).toBe('unsafe_or_unknown')
  })

  it('keeps a scoped change that passed as verified', () => {
    expect(classifySegment(base)).toBe('verified')
  })

  it('keeps a scoped change that failed or stopped early as partial_unverified', () => {
    expect(classifySegment({ ...base, acceptancePassed: false })).toBe('partial_unverified')
    expect(classifySegment({ ...base, acceptanceRan: false })).toBe('partial_unverified')
    expect(classifySegment({ ...base, stopClass: 'error' })).toBe('partial_unverified')
  })
})

describe('segmentStopOf', () => {
  it('separates completion, budget, timeout, cancellation, and error', () => {
    expect(segmentStopOf({ result: { stopReason: 'completed' } })).toEqual({ class: 'completed', reason: 'completed' })
    expect(segmentStopOf({ stop: 'request_budget', result: { stopReason: 'error' } }))
      .toEqual({ class: 'budget', reason: 'request_budget' })
    expect(segmentStopOf({ stop: 'token_budget' })).toEqual({ class: 'budget', reason: 'token_budget' })
    expect(segmentStopOf({ stop: 'host_timeout' })).toEqual({ class: 'timeout', reason: 'host_timeout' })
    expect(segmentStopOf({ failure: '父请求已取消' })).toEqual({ class: 'cancelled', reason: 'cancelled' })
    expect(segmentStopOf({ failure: 'boom' })).toEqual({ class: 'error', reason: 'host_error' })
    expect(segmentStopOf({ result: { stopReason: 'max-tokens' } })).toEqual({ class: 'budget', reason: 'max-tokens' })
    expect(segmentStopOf({ result: { stopReason: 'invalid' } }))
      .toEqual({ class: 'error', reason: 'executor_invalid' })
  })
})

describe('boundAnswer', () => {
  it('keeps a short answer unchanged and bounds a long one with a marker', () => {
    expect(boundAnswer('done')).toEqual({ answer: 'done', truncated: false })
    const long = 'a'.repeat(5_000)
    const bounded = boundAnswer(long)
    expect(bounded.truncated).toBe(true)
    expect(bounded.answer).toMatch(/…\[truncated: \d+ of 5000 chars\]…/u)
    expect(bounded.answer.length).toBeLessThanOrEqual(4_000)
  })
})

describe('SegmentRunMonitor', () => {
  it('stops on the request budget after the configured number of responses', () => {
    const monitor = new SegmentRunMonitor({ ...BUDGET, maxRequests: 2 }, ledger())
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBe('request_budget')
    expect(monitor.requests).toBe(2)
  })

  it('accumulates reported tokens and stops at the token budget', () => {
    const monitor = new SegmentRunMonitor({ ...BUDGET, maxTokens: 100 }, ledger())
    monitor.observe({ kind: 'response', usage: { inputTokens: 40, outputTokens: 20 } })
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 40, outputTokens: 20 } })).toBe('token_budget')
    expect(monitor.tokens).toBe(120)
    expect(monitor.unknownUsage).toBe(0)
  })

  it('counts a response without usage as unknown instead of zero', () => {
    const monitor = new SegmentRunMonitor(BUDGET, ledger())
    monitor.observe({ kind: 'response' })
    expect(monitor.requests).toBe(1)
    expect(monitor.tokens).toBe(0)
    expect(monitor.unknownUsage).toBe(1)
  })

  it('keeps an exploration segment running while it produces tool calls', () => {
    const monitor = new SegmentRunMonitor(BUDGET, ledger())
    for (let index = 0; index < 5; index += 1) {
      expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: `file-${String(index)}` }))
        .toBeUndefined()
      const stop = monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })
      expect(stop).toBe(index === 4 ? 'request_budget' : undefined)
    }
    // No write attempt was ever made; the segment is bounded by requests, not writes.
    expect(monitor.requests).toBe(5)
  })

  it('does not stop on responses without any tool call before the request budget', () => {
    const monitor = new SegmentRunMonitor(BUDGET, ledger())
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBe('request_budget')
  })

  it('stops a repeated identical tool call', () => {
    const monitor = new SegmentRunMonitor(BUDGET, ledger())
    for (let index = 0; index < 3; index += 1) {
      expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: 'same' })).toBeUndefined()
    }
    expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: 'same' })).toBe('repeated_tool_call')
    expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: 'other' })).toBeUndefined()
  })

  it('shares one task-run ledger across segments and stops at its request limit', () => {
    const shared = ledger()
    const first = new SegmentRunMonitor({ ...BUDGET, maxRequests: 10, maxRequestsPerTask: 3 }, shared)
    first.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })
    first.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })
    const second = new SegmentRunMonitor({ ...BUDGET, maxRequests: 10, maxRequestsPerTask: 3 }, shared)
    expect(second.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBe('request_budget')
    expect(shared.requests).toBe(3)
  })

  it('shares one task-run ledger across segments and stops at its token limit', () => {
    const shared = ledger()
    const first = new SegmentRunMonitor({ ...BUDGET, maxTokens: 10_000, maxTokensPerTask: 100 }, shared)
    first.observe({ kind: 'response', usage: { inputTokens: 60, outputTokens: 20 } })
    const second = new SegmentRunMonitor({ ...BUDGET, maxTokens: 10_000, maxTokensPerTask: 100 }, shared)
    expect(second.observe({ kind: 'response', usage: { inputTokens: 10, outputTokens: 10 } }))
      .toBe('token_budget')
    expect(shared.tokens).toBe(100)
  })
})

describe('deliveryOf', () => {
  it('delivers the activation result as the final answer', () => {
    const delivery = deliveryOf([], [{ type: 'text', text: '  final answer  ' }])
    expect(delivery.answer).toBe('final answer')
    expect(delivery.answerSource).toBe('final')
    expect(delivery.toolCalls).toBe(0)
  })

  it('falls back to the last assistant text when the host stopped the child early', () => {
    const first = createAssistantMessage({
      content: [{ type: 'text', text: 'first observation' }],
      source: { provider: 'p', model: 'm' },
    })
    const last = createAssistantMessage({
      content: [{ type: 'text', text: 'the abort path never drains the stream' }],
      source: { provider: 'p', model: 'm' },
    })
    const events: SessionEvent[] = [
      { type: 'assistant/message', seq: brandNumber<SessionSeq>(1), time: 1, surfaceOp: 'append', data: { turn: 1, step: 1, message: first, stream: [] } },
      { type: 'assistant/message', seq: brandNumber<SessionSeq>(2), time: 2, surfaceOp: 'append', data: { turn: 1, step: 1, message: last, stream: [] } },
    ]
    const delivery = deliveryOf(events, [])
    expect(delivery.answer).toContain('the abort path never drains the stream')
    expect(delivery.answerSource).toBe('last-message')
  })

  it('reports no answer when neither the result nor the child Session carries text', () => {
    const delivery = deliveryOf([], [])
    expect(delivery.answer).toBe('')
    expect(delivery.answerSource).toBe('none')
  })
})
