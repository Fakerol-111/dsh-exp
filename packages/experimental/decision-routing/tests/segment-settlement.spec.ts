/**
 * Host-side settlement rules: scope parsing, stop/file/delivery classification,
 * and the executor budget that stops a child before it wastes more of its
 * allowance. A completed read-only run is a delivery, not "no progress".
 */

import { describe, expect, it } from 'vitest'
import { brandNumber, brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  assistantSettlementUsage,
  boundAnswer,
  classifySegment,
  deliveryOf,
  parseScopePaths,
  planSegmentBudget,
  SegmentRunMonitor,
  segmentObservationOf,
  segmentStopOf,
} from '../src/delegation.ts'
import type { ResolvedSegmentBudget, ResolvedWrapUpConfig } from '../src/config.ts'

const BUDGET: ResolvedSegmentBudget = {
  maxRequests: 5,
  maxTokens: 1_000,
  maxRequestsPerTask: 60,
  maxTokensPerTask: 100_000,
}

/** Small explicit report reserve used by the monitor tests. */
const WRAP_UP: ResolvedWrapUpConfig = { reserveRequests: 1, reserveTokens: 100, reserveMs: 1_000 }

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

  it('delivers a report from an interrupted run but never calls an empty stop delivered', () => {
    // The work phase was cut by the budget; the reserved report still formed a
    // conclusion, so the segment is delivered work rather than "no progress".
    expect(classifySegment({ ...base, changedFiles: 0, stopClass: 'budget' })).toBe('read_only_completed')
    expect(classifySegment({ ...base, changedFiles: 0, stopClass: 'timeout' })).toBe('read_only_completed')
    expect(classifySegment({ ...base, changedFiles: 0, stopClass: 'budget', delivered: false })).toBe('no_change')
    expect(classifySegment({ ...base, changedFiles: 0, stopClass: 'timeout', delivered: false })).toBe('no_change')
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
    const monitor = new SegmentRunMonitor(
      planSegmentBudget({ ...BUDGET, maxRequests: 2 }, WRAP_UP, ledger(), 60_000)!,
      ledger(),
    )
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBe('request_budget')
    expect(monitor.requests).toBe(2)
  })

  it('reports the work limit before the hard stop so the report request is reachable', () => {
    const monitor = new SegmentRunMonitor(
      planSegmentBudget({ ...BUDGET, maxRequests: 3 }, WRAP_UP, ledger(), 60_000)!,
      ledger(),
    )
    expect(monitor.reachedWorkLimit()).toBeUndefined()
    monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })
    monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })
    // Two work requests reached the split limit; the third request is the report
    // and is not a hard stop.
    expect(monitor.reachedWorkLimit()).toBe('request_budget')
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } }))
      .toBe('request_budget')
  })

  it('accounts the wrap-up request in the same totals', () => {
    const monitor = new SegmentRunMonitor(
      planSegmentBudget({ ...BUDGET, maxRequests: 3, maxTokens: 50 }, { ...WRAP_UP, reserveTokens: 10 }, ledger(), 60_000)!,
      ledger(),
    )
    monitor.observe({ kind: 'response', usage: { inputTokens: 5, outputTokens: 5 } })
    monitor.enterWrapUp()
    monitor.observe({ kind: 'response', usage: { inputTokens: 5, outputTokens: 5 } })
    expect(monitor.usage()).toEqual({
      work: { requests: 1, tokens: 10 },
      wrapUp: { requests: 1, tokens: 10 },
    })
    expect(monitor.requests).toBe(2)
    expect(monitor.tokens).toBe(20)
  })

  it('accumulates reported tokens and stops at the token budget', () => {
    const monitor = new SegmentRunMonitor(
      planSegmentBudget({ ...BUDGET, maxTokens: 100 }, { ...WRAP_UP, reserveTokens: 10 }, ledger(), 60_000)!,
      ledger(),
    )
    monitor.observe({ kind: 'response', usage: { inputTokens: 40, outputTokens: 20 } })
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 40, outputTokens: 20 } })).toBe('token_budget')
    expect(monitor.tokens).toBe(120)
    expect(monitor.unknownUsage).toBe(0)
  })

  it('counts a response without usage as unknown instead of zero', () => {
    const monitor = new SegmentRunMonitor(
      planSegmentBudget(BUDGET, WRAP_UP, ledger(), 60_000)!,
      ledger(),
    )
    monitor.observe({ kind: 'response' })
    expect(monitor.requests).toBe(1)
    expect(monitor.tokens).toBe(0)
    expect(monitor.unknownUsage).toBe(1)
  })

  it('keeps an exploration segment running while it produces tool calls', () => {
    const monitor = new SegmentRunMonitor(
      planSegmentBudget({ ...BUDGET, maxRequests: 5 }, WRAP_UP, ledger(), 60_000)!,
      ledger(),
    )
    for (let index = 0; index < 4; index += 1) {
      expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: `file-${String(index)}` }))
        .toBeUndefined()
      expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    }
    // The fifth request is the reserved report; the hard stop comes after it.
    expect(monitor.reachedWorkLimit()).toBe('request_budget')
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } }))
      .toBe('request_budget')
    expect(monitor.requests).toBe(5)
  })

  it('does not stop on responses without any tool call before the request budget', () => {
    const monitor = new SegmentRunMonitor(
      planSegmentBudget({ ...BUDGET, maxRequests: 5 }, WRAP_UP, ledger(), 60_000)!,
      ledger(),
    )
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBe('request_budget')
  })

  it('stops a repeated identical tool call', () => {
    const monitor = new SegmentRunMonitor(
      planSegmentBudget(BUDGET, WRAP_UP, ledger(), 60_000)!,
      ledger(),
    )
    for (let index = 0; index < 3; index += 1) {
      expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: 'same' })).toBeUndefined()
    }
    expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: 'same' })).toBe('repeated_tool_call')
    expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: 'other' })).toBeUndefined()
  })

  it('shares one task-run ledger across segments and stops at its request limit', () => {
    const shared = ledger()
    const budget = { ...BUDGET, maxRequests: 10, maxRequestsPerTask: 3 }
    const first = new SegmentRunMonitor(planSegmentBudget(budget, WRAP_UP, shared, 60_000)!, shared)
    expect(first.requests).toBe(0)
    first.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })
    first.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })
    expect(first.reachedWorkLimit()).toBe('request_budget')
    // The last task-run request is the report: it is planned and counted, and a
    // following segment has no work request left, so it cannot start.
    expect(first.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBe('request_budget')
    expect(shared.requests).toBe(3)
    expect(planSegmentBudget(budget, WRAP_UP, shared, 60_000)).toBeUndefined()
  })

  it('shares one task-run ledger across segments and stops at its token limit', () => {
    const shared = ledger()
    const budget = { ...BUDGET, maxTokens: 10_000, maxTokensPerTask: 100 }
    const small = { ...WRAP_UP, reserveTokens: 10 }
    const first = new SegmentRunMonitor(planSegmentBudget(budget, small, shared, 60_000)!, shared)
    first.observe({ kind: 'response', usage: { inputTokens: 60, outputTokens: 20 } })
    const second = new SegmentRunMonitor(planSegmentBudget(budget, small, shared, 60_000)!, shared)
    expect(second.observe({ kind: 'response', usage: { inputTokens: 10, outputTokens: 10 } }))
      .toBe('token_budget')
    expect(shared.tokens).toBe(100)
  })
})

describe('planSegmentBudget', () => {
  it('splits every limit into a work phase and one reserved report request', () => {
    const reserve = { reserveRequests: 1, reserveTokens: 60_000, reserveMs: 60_000 }
    const plan = planSegmentBudget({
      ...BUDGET, maxRequests: 24, maxTokens: 600_000, maxTokensPerTask: 1_200_000,
    }, reserve, ledger(), 600_000)!
    expect(plan.requests).toEqual({ work: 23, wrapUp: 1, total: 24 })
    expect(plan.tokens).toEqual({ work: 540_000, wrapUp: 60_000, total: 600_000 })
    expect(plan.ms).toEqual({ work: 540_000, wrapUp: 60_000, total: 600_000 })
  })

  it('plans only the requests the task ledger can still fund', () => {
    const shared = { requests: 50, tokens: 0 }
    const plan = planSegmentBudget({ ...BUDGET, maxRequests: 24, maxRequestsPerTask: 60 }, WRAP_UP, shared, 600_000)!
    expect(plan.requests).toEqual({ work: 9, wrapUp: 1, total: 10 })
  })

  it('refuses a plan that cannot fund one work request beside the report', () => {
    expect(planSegmentBudget({ ...BUDGET, maxRequests: 1 }, WRAP_UP, ledger(), 600_000)).toBeUndefined()
    expect(planSegmentBudget({ ...BUDGET, maxTokens: 100 }, WRAP_UP, ledger(), 600_000)).toBeUndefined()
    expect(planSegmentBudget(BUDGET, WRAP_UP, { requests: 59, tokens: 0 }, 600_000)).toBeUndefined()
  })
})

describe('assistant settlement accounting', () => {
  /** One failed attempt that reported usage before the provider cut it. */
  const failed: SessionEvent = {
    type: 'assistant/attempt',
    seq: brandNumber<SessionSeq>(1),
    time: 1,
    data: {
      turn: 1,
      step: 1,
      stream: [{ type: 'chunk', time: 2, chunk: { type: 'usage', usage: { inputTokens: 120, outputTokens: 10 } } }],
    },
  }

  it('reads the usage a failed attempt reported in its stream', () => {
    expect(assistantSettlementUsage(failed)).toEqual({ inputTokens: 120, outputTokens: 10 })
    expect(segmentObservationOf(failed)).toEqual({
      kind: 'response',
      usage: { inputTokens: 120, outputTokens: 10 },
    })
  })

  it('counts that failed attempt as one request in the segment budget', () => {
    const monitor = new SegmentRunMonitor(
      planSegmentBudget({ ...BUDGET, maxRequests: 2 }, WRAP_UP, ledger(), 60_000)!,
      ledger(),
    )
    const observation = segmentObservationOf(failed)
    expect(observation).toBeDefined()
    expect(monitor.observe(observation!)).toBeUndefined()
    expect(monitor.requests).toBe(1)
    expect(monitor.tokens).toBe(130)
    expect(monitor.unknownUsage).toBe(0)
  })

  it('reads the settlement stream when the message event carries no usage field', () => {
    const message: SessionEvent = {
      type: 'assistant/message',
      seq: brandNumber<SessionSeq>(3),
      time: 4,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: createAssistantMessage({ content: [], source: { provider: 'p', model: 'm' } }),
        stream: [{ type: 'chunk', time: 5, chunk: { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } } }],
      },
    }
    expect(assistantSettlementUsage(message)).toEqual({ inputTokens: 7, outputTokens: 3 })
  })

  it('ignores an event that is not an assistant settlement', () => {
    const call: SessionEvent = {
      type: 'tool/call',
      seq: brandNumber<SessionSeq>(4),
      time: 6,
      data: { turn: 1, step: 1, callId: brandString<ToolCallId>('call-1'), name: 'read', arguments: '{}' },
    }
    expect(assistantSettlementUsage(call)).toBeUndefined()
    expect(segmentObservationOf(call)).toMatchObject({ kind: 'tool-call', name: 'read' })
  })

  it('counts a settlement without any usage as unknown, never as zero', () => {
    const silent: SessionEvent = {
      type: 'assistant/attempt',
      seq: brandNumber<SessionSeq>(2),
      time: 3,
      data: { turn: 1, step: 1, stream: [] },
    }
    expect(assistantSettlementUsage(silent)).toBeUndefined()
    const monitor = new SegmentRunMonitor(
      planSegmentBudget(BUDGET, WRAP_UP, ledger(), 60_000)!,
      ledger(),
    )
    const observation = segmentObservationOf(silent)
    expect(monitor.observe(observation!)).toBeUndefined()
    expect(monitor.requests).toBe(1)
    expect(monitor.tokens).toBe(0)
    expect(monitor.unknownUsage).toBe(1)
  })
})

describe('deliveryOf', () => {
  it('delivers the activation result as the final answer', () => {
    const delivery = deliveryOf([], [{ type: 'text', text: '  final answer  ' }], '.', false)
    expect(delivery.answer).toBe('final answer')
    expect(delivery.answerSource).toBe('final')
    expect(delivery.toolCalls).toBe(0)
  })

  it('labels the answer of a reserved wrap-up request as such', () => {
    const request: SessionEvent = {
      type: 'user/message',
      seq: brandNumber<SessionSeq>(10),
      time: 10,
      surfaceOp: 'append',
      data: createUserMessage({ source: { kind: 'decision-wrap-up' }, content: [{ type: 'text', text: 'report now' }] }),
    }
    const answer: SessionEvent = {
      type: 'assistant/message',
      seq: brandNumber<SessionSeq>(11),
      time: 11,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 2,
        message: createAssistantMessage({ content: [{ type: 'text', text: 'report' }], source: { provider: 'p', model: 'm' } }),
        stream: [],
      },
    }
    const delivery = deliveryOf([request, answer], [{ type: 'text', text: 'report' }], '.', true)
    expect(delivery.answer).toBe('report')
    expect(delivery.answerSource).toBe('wrap-up')
  })

  it('does not call text recorded before the report request a report', () => {
    const work: SessionEvent = {
      type: 'assistant/message',
      seq: brandNumber<SessionSeq>(12),
      time: 12,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: createAssistantMessage({ content: [{ type: 'text', text: 'still investigating' }], source: { provider: 'p', model: 'm' } }),
        stream: [],
      },
    }
    const request: SessionEvent = {
      type: 'user/message',
      seq: brandNumber<SessionSeq>(13),
      time: 13,
      surfaceOp: 'append',
      data: createUserMessage({ source: { kind: 'decision-wrap-up' }, content: [{ type: 'text', text: 'report now' }] }),
    }
    // The report request failed: the host must not promote the work-phase text.
    const delivery = deliveryOf([work, request], [{ type: 'text', text: 'still investigating' }], '.', true)
    expect(delivery.answerSource).toBe('last-message')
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
    const delivery = deliveryOf(events, [], '.', false)
    expect(delivery.answer).toContain('the abort path never drains the stream')
    expect(delivery.answerSource).toBe('last-message')
  })

  it('reports no answer when neither the result nor the child Session carries text', () => {
    const delivery = deliveryOf([], [], '.', true)
    expect(delivery.answer).toBe('')
    expect(delivery.answerSource).toBe('none')
  })
})
