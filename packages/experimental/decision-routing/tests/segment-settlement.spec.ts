/**
 * Host-side settlement rules: scope parsing, outcome classification, and the
 * executor budget that stops a child before it wastes more of its allowance.
 */

import { describe, expect, it } from 'vitest'
import { classifySegment, parseScopePaths, SegmentRunMonitor } from '../src/delegation.ts'
import type { ResolvedSegmentBudget } from '../src/config.ts'

const BUDGET: ResolvedSegmentBudget = { maxRequests: 5, maxTokens: 1_000 }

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
  const base = { changedFiles: 1, outOfScope: 0, unsettledToolCall: false, acceptancePassed: true, completed: true }

  it('treats no change as no_progress', () => {
    expect(classifySegment({ ...base, changedFiles: 0 })).toBe('no_progress')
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
    expect(classifySegment({ ...base, completed: false })).toBe('partial_unverified')
  })
})

describe('SegmentRunMonitor', () => {
  it('stops on the request budget after the configured number of responses', () => {
    const monitor = new SegmentRunMonitor({ ...BUDGET, maxRequests: 2 })
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBe('request_budget')
    expect(monitor.requests).toBe(2)
  })

  it('accumulates reported tokens and stops at the token budget', () => {
    const monitor = new SegmentRunMonitor({ ...BUDGET, maxTokens: 100 })
    monitor.observe({ kind: 'response', usage: { inputTokens: 40, outputTokens: 20 } })
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 40, outputTokens: 20 } })).toBe('token_budget')
    expect(monitor.tokens).toBe(120)
    expect(monitor.unknownUsage).toBe(0)
  })

  it('counts a response without usage as unknown instead of zero', () => {
    const monitor = new SegmentRunMonitor(BUDGET)
    monitor.observe({ kind: 'response' })
    expect(monitor.requests).toBe(1)
    expect(monitor.tokens).toBe(0)
    expect(monitor.unknownUsage).toBe(1)
  })

  it('keeps an exploration segment running while it produces tool calls', () => {
    const monitor = new SegmentRunMonitor(BUDGET)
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
    const monitor = new SegmentRunMonitor(BUDGET)
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBeUndefined()
    expect(monitor.observe({ kind: 'response', usage: { inputTokens: 1, outputTokens: 1 } })).toBe('request_budget')
  })

  it('stops a repeated identical tool call', () => {
    const monitor = new SegmentRunMonitor(BUDGET)
    for (let index = 0; index < 3; index += 1) {
      expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: 'same' })).toBeUndefined()
    }
    expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: 'same' })).toBe('repeated_tool_call')
    expect(monitor.observe({ kind: 'tool-call', name: 'read', argumentDigest: 'other' })).toBeUndefined()
  })
})
