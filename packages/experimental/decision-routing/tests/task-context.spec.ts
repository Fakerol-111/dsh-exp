import { describe, expect, it, vi } from 'vitest'
import type { NativeDecisionRequest, NativeDecisionResult } from '../src/alibaba.ts'
import { selectTaskContext } from '../src/task-context.ts'

const input: Parameters<typeof selectTaskContext>[0] = {
  task: '兼容旧调用方式',
  pkg: { goal: 'Find parser callers', files: ['src/parser.ts'] },
  evidence: [
    { seq: 12, tool: 'read', paths: ['notes/theme.txt'], excerpt: 'Color palette' },
    { seq: 8, tool: 'read', paths: ['src/parser.ts'], excerpt: 'Retain the current parser signature' },
  ],
  selection: { maxCandidates: 2, minProbability: 0.7 },
  limits: { maxChars: 400, perToolChars: 100, maxTools: 1, perAnswerChars: 100, maxConversation: 2, perConversationChars: 100 },
  maxStateBytes: 1_000,
}

type Decide = (request: Pick<NativeDecisionRequest, 'state' | 'questions'>) => Promise<NativeDecisionResult>

describe('automatic task context', () => {
  it('includes the highest-scored prior result under the child tool limit', async () => {
    const decide = vi.fn<Decide>().mockResolvedValue({ kind: 'success', answers: {
      evidence_12: { type: 'noul', noul: 0.8 },
      evidence_8: { type: 'noul', noul: 0.95 },
      evidence_99: { type: 'noul', noul: 1 },
    } })
    const context = await selectTaskContext(input, decide)
    expect(decide).toHaveBeenCalledTimes(1)
    const request = decide.mock.calls[0]![0]
    expect(Object.keys(request.questions)).toEqual(['evidence_12', 'evidence_8'])
    expect(request.questions['evidence_8']).toMatchObject({ type: 'noul', instructions: expect.stringContaining('evidence_8') })
    expect(context.text).toContain(input.task)
    expect(context.text).toContain('Retain the current parser signature')
    expect(context.text).not.toContain('Color palette')
    expect(context.audit.selected).toEqual([{ seq: 8, tool: 'read', paths: ['src/parser.ts'] }])
  })

  it('keeps the original task when an answer is missing', async () => {
    const decide = vi.fn<Decide>().mockResolvedValue({ kind: 'success', answers: {
      evidence_8: { type: 'noul', noul: 0.95 },
    } })
    const context = await selectTaskContext(input, decide)
    expect(context.text).toContain(input.task)
    expect(context.text).not.toContain('Retain the current parser signature')
    expect(context.audit).toMatchObject({ reason: 'malformed_response', selected: [], candidates: 2 })
  })

  it('keeps the original task without calling the service when there is no evidence', async () => {
    const decide = vi.fn<Decide>()
    const context = await selectTaskContext({ ...input, evidence: [] }, decide)
    expect(decide).not.toHaveBeenCalled()
    expect(context.text).toContain(input.task)
    expect(context.audit.reason).toBe('no_evidence')
  })

  it('counts UTF-8 bytes before submitting a candidate', async () => {
    const decide = vi.fn<Decide>().mockResolvedValue({ kind: 'success', answers: {
      evidence_12: { type: 'noul', noul: 0 },
    } })
    const oneCandidate = { ...input, evidence: input.evidence.slice(0, 1) }
    await selectTaskContext(oneCandidate, decide)
    const state = JSON.stringify(decide.mock.calls[0]![0].state)
    expect(Buffer.byteLength(state, 'utf8')).toBeGreaterThan(state.length)
    decide.mockClear()
    const context = await selectTaskContext({ ...oneCandidate, maxStateBytes: state.length }, decide)
    expect(decide).not.toHaveBeenCalled()
    expect(context.text).toContain(input.task)
    expect(context.audit.reason).toBe('state_too_large')
  })

  it('counts the evidence heading and its source against the child context budget', async () => {
    const decide = vi.fn<Decide>().mockResolvedValue({ kind: 'success', answers: {
      evidence_12: { type: 'noul', noul: 0.1 },
      evidence_8: { type: 'noul', noul: 0.95 },
    } })
    const maxChars = 45
    const context = await selectTaskContext({ ...input, limits: { ...input.limits, maxChars } }, decide)
    expect(context.text).toContain(input.task)
    expect(context.text.length).toBeLessThanOrEqual(maxChars)
    expect(context.audit.selected).toEqual([])
    expect(context.audit.reason).toBeUndefined()
  })

  it('uses the short package when the original task cannot fit in the context budget', async () => {
    const decide = vi.fn<Decide>()
    const context = await selectTaskContext({ ...input, limits: { ...input.limits, maxChars: 2 } }, decide)
    expect(decide).not.toHaveBeenCalled()
    expect(context.text).toBe('')
    expect(context.audit.reason).toBe('context_too_large')
  })
})
