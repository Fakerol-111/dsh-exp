/**
 * Deterministic execution-context selection: which parent tool results and
 * earlier cheap answers reach the next segment, how they are deduplicated and
 * truncated, and what the host records about the delivered text.
 */

import { describe, expect, it } from 'vitest'
import { brandNumber, brandString } from '@deepseek-ai/dsh-brand'
import { createToolResultMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { boundHandoffText, buildHandoff } from '../src/handoff.ts'
import type { PriorSegmentDelivery } from '../src/handoff.ts'

const LIMITS = {
  maxChars: 4_000,
  perToolChars: 400,
  maxTools: 6,
  perAnswerChars: 300,
  maxConversation: 4,
  perConversationChars: 600,
}

/** Build one tool call event the handoff can pair. */
function callEvent(seq: number, callId: string, name: string, args: object): SessionEvent {
  return {
    type: 'tool/call',
    seq: brandNumber<SessionSeq>(seq),
    time: seq,
    data: { turn: 1, step: 1, callId: brandString<ToolCallId>(callId), name, arguments: JSON.stringify(args) },
  }
}

/** Build one tool result event the handoff can pair. */
function resultEvent(seq: number, callId: string, text: string, isError = false): SessionEvent {
  return {
    type: 'tool/result',
    seq: brandNumber<SessionSeq>(seq),
    time: seq,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: brandString<ToolCallId>(callId), content: [{ type: 'text', text }], isError }),
    },
  }
}

/** One earlier delivery the parent Session already received. */
function prior(step: number, answer: string, files: readonly string[] = []): PriorSegmentDelivery {
  return { step, kind: 'read_only_completed', stopClass: 'budget', answer, files }
}

describe('buildHandoff', () => {
  it('carries the parent read result with its path and states the source', () => {
    const handoff = buildHandoff({
      changedFiles: ['src/a.ts'],
      prior: [],
      events: [
        callEvent(1, 'c1', 'read', { file_path: '/ws/packages/app/src/Request.ts', offset: 10, limit: 20 }),
        resultEvent(2, 'c1', 'the abort path never drains the stream'),
      ],
      cwd: '/ws',
      limits: LIMITS,
    })
    expect(handoff.text).toContain('Execution context handed off by the host')
    expect(handoff.text).toContain('packages/app/src/Request.ts (lines 10-29)')
    expect(handoff.text).toContain('the abort path never drains the stream')
    expect(handoff.text).toContain('src/a.ts')
    expect(handoff.stats.toolsAvailable).toBe(1)
    expect(handoff.stats.toolsIncluded).toBe(1)
    expect(handoff.stats.truncated).toBe(false)
  })

  it('carries an earlier cheap answer so the next segment does not redo it', () => {
    const handoff = buildHandoff({
      changedFiles: [],
      prior: [prior(1, 'FetchBodyUtility.ts: the abort branch never calls reader.cancel()')],
      events: [],
      cwd: '/ws',
      limits: LIMITS,
    })
    expect(handoff.text).toContain('Earlier cheap deliveries')
    expect(handoff.text).toContain('never calls reader.cancel()')
    expect(handoff.stats.priorIncluded).toBe(1)
  })

  it('keeps the two newest earlier deliveries, newest first', () => {
    const handoff = buildHandoff({
      changedFiles: [],
      prior: [prior(1, 'answer-one'), prior(2, 'answer-two'), prior(3, 'answer-three')],
      events: [],
      cwd: '/ws',
      limits: LIMITS,
    })
    expect(handoff.stats.priorAvailable).toBe(3)
    expect(handoff.stats.priorIncluded).toBe(2)
    expect(handoff.text).not.toContain('answer-one')
    expect(handoff.text.indexOf('answer-three')).toBeLessThan(handoff.text.indexOf('answer-two'))
  })

  it('deduplicates an identical result and keeps at most two reads of one target', () => {
    const handoff = buildHandoff({
      changedFiles: [],
      prior: [],
      events: [
        callEvent(1, 'c1', 'read', { file_path: 'a.ts' }),
        resultEvent(2, 'c1', 'same body'),
        callEvent(3, 'c2', 'read', { file_path: 'a.ts' }),
        resultEvent(4, 'c2', 'same body'),
        callEvent(5, 'c3', 'read', { file_path: 'a.ts' }),
        resultEvent(6, 'c3', 'third body'),
        callEvent(7, 'c4', 'read', { file_path: 'a.ts' }),
        resultEvent(8, 'c4', 'fourth body'),
      ],
      cwd: '/ws',
      limits: LIMITS,
    })
    // Four results were available; the identical pair collapsed and the target
    // cap keeps the newest two distinct bodies.
    expect(handoff.stats.toolsAvailable).toBe(4)
    expect(handoff.stats.toolsIncluded).toBe(2)
    expect(handoff.text).toContain('third body')
    expect(handoff.text).toContain('fourth body')
    expect(handoff.text).not.toContain('same body')
  })

  it('skips empty results instead of calling them evidence', () => {
    const handoff = buildHandoff({
      changedFiles: [],
      prior: [],
      events: [
        callEvent(1, 'c1', 'read', { file_path: 'empty.ts' }),
        resultEvent(2, 'c1', '   '),
      ],
      cwd: '/ws',
      limits: LIMITS,
    })
    expect(handoff.stats.toolsAvailable).toBe(0)
    expect(handoff.text).toContain('(none carried by this handoff)')
  })

  it('marks a truncated result and never claims it is complete', () => {
    const long = 'x'.repeat(2_000)
    const handoff = buildHandoff({
      changedFiles: [],
      prior: [],
      events: [
        callEvent(1, 'c1', 'pwsh', { command: 'Get-Content note.txt' }),
        resultEvent(2, 'c1', long),
      ],
      cwd: '/ws',
      limits: LIMITS,
    })
    expect(handoff.text).toContain('[truncated:')
    expect(handoff.stats.truncated).toBe(true)
    // The body keeps its budget even with the marker.
    const body = handoff.text.split('\n').filter(line => line.startsWith('x')).join('')
    expect(body.length).toBeLessThanOrEqual(LIMITS.perToolChars)
  })

  it('never exceeds the configured complete budget and counts omissions', () => {
    const events: SessionEvent[] = []
    for (let index = 0; index < 20; index += 1) {
      events.push(callEvent(index * 2 + 1, `c${String(index)}`, 'read', { file_path: `f${String(index)}.ts` }))
      events.push(resultEvent(index * 2 + 2, `c${String(index)}`, 'y'.repeat(300) + String(index)))
    }
    const handoff = buildHandoff({
      changedFiles: [],
      prior: [prior(1, 'z'.repeat(500))],
      events,
      cwd: '/ws',
      limits: { ...LIMITS, maxChars: 1_800 },
    })
    expect(handoff.text.length).toBeLessThanOrEqual(1_800)
    expect(handoff.stats.toolsOmitted).toBeGreaterThan(0)
    expect(handoff.text).toContain('omitted for the budget')
  })

  it('reports a stable digest of the delivered text', () => {
    const input = { changedFiles: [], prior: [], events: [], cwd: '/ws', limits: LIMITS }
    expect(buildHandoff(input).stats.digest).toBe(buildHandoff(input).stats.digest)
  })
})

describe('boundHandoffText', () => {
  it('keeps short text unchanged and marks a long one with both sizes', () => {
    expect(boundHandoffText('short', 10)).toEqual({ text: 'short', truncated: false })
    const bounded = boundHandoffText('a'.repeat(100), 40)
    expect(bounded.truncated).toBe(true)
    expect(bounded.text).toMatch(/…\[truncated: \d+ of 100 chars\]…/u)
    expect(bounded.text.length).toBeLessThanOrEqual(40)
  })
})
