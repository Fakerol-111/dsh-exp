/**
 * The one-shot handoff-summary request: input framing, exact route, tool-less
 * call, verbatim output, and the explicit failure classes.
 */

import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  HANDOFF_SUMMARY_INSTRUCTION,
  HANDOFF_SUMMARY_REFUSAL,
  renderHandoffSummaryInput,
  requestHandoffSummary,
} from '../src/handoff-summary.ts'

const TASK = 'Fix the abort path in FetchBodyUtility.ts.'
const SUMMARY = '接着处理 `src/fetch.ts` 的 abort 分支：先在入口补上状态判断，再运行现有检查。'

/** One scripted chunk stream. */
function chunksOf(chunks: readonly StreamChunk[]): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** One text response with provider usage and a terminal stop. */
function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** A stream that never yields until its request signal aborts. */
function hangingStream(options: GenerateOptions): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      await new Promise<void>((resolve) => {
        options.signal?.addEventListener('abort', () => { resolve() }, { once: true })
      })
      throw new Error('aborted while waiting')
    },
  }
}

/** One fake LLM service that records each request and answers from a factory. */
function fakeLlm(factory: (options: GenerateOptions) => AsyncIterable<StreamChunk>): {
  readonly llm: Pick<Context['llm'], 'stream'>
  readonly requests: GenerateOptions[]
} {
  const requests: GenerateOptions[] = []
  return {
    requests,
    llm: {
      stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        requests.push(options)
        return factory(options)
      },
    },
  }
}

/** One complete request envelope for the unit cases. */
function request(llm: Pick<Context['llm'], 'stream'>, overrides: {
  readonly timeoutMs?: number
  readonly requestSignal?: AbortSignal
  readonly task?: string
} = {}) {
  return {
    llm,
    provider: 'cheap-provider',
    model: 'cheap-model',
    effort: 'high',
    input: {
      task: overrides.task ?? TASK,
      followUps: ['用户修正：不要改动 Request.ts。'],
      source: 'session' as const,
      state: {
        current_executor: 'strong',
        recent_reasoning: 'I read the parser and found the abort branch.',
        tools: { recent: [{ name: 'read', path: 'src/fetch.ts', status: 'completed' }], pending: [] },
      },
    },
    timeoutMs: overrides.timeoutMs ?? 2_000,
    requestSignal: overrides.requestSignal ?? new AbortController().signal,
  }
}

describe('handoff summary input', () => {
  it('separates the original task, its corrections, and the exact Decision state', () => {
    const state = {
      current_executor: 'cheap',
      recent_reasoning: null,
      tools: { recent: [], pending: [] },
    }
    const text = renderHandoffSummaryInput({
      task: TASK,
      followUps: ['只处理 abort 分支。'],
      source: 'session' as const,
      state,
    })
    expect(text.startsWith(HANDOFF_SUMMARY_INSTRUCTION)).toBe(true)
    expect(text).toContain('## 原始任务')
    expect(text).toContain(TASK)
    expect(text).toContain('## 用户后续修正')
    expect(text).toContain('1. 只处理 abort 分支。')
    expect(text).toContain(JSON.stringify(state, null, 2))
    expect(text).toContain('待整理材料结束。')
  })

  it('states that the note must not be JSON or a long plan', () => {
    expect(HANDOFF_SUMMARY_INSTRUCTION).toContain('不要求 JSON、固定字段、标题或长篇计划')
    expect(HANDOFF_SUMMARY_INSTRUCTION).toContain('不重新规划整道题')
    expect(HANDOFF_SUMMARY_INSTRUCTION).toContain('不提模型标签、父子关系或 Agent 身份')
  })
})

describe('handoff summary request', () => {
  it('calls the configured cheap route once, without tools, and returns text verbatim', async () => {
    const fake = fakeLlm(() => chunksOf(textChunks(SUMMARY)))
    const report = await requestHandoffSummary(request(fake.llm))

    expect(fake.requests).toHaveLength(1)
    const call = fake.requests[0]!
    expect(call.provider).toBe('cheap-provider')
    expect(call.model).toBe('cheap-model')
    expect(String(call.reasoningEffort)).toBe('high')
    expect(call.tools).toEqual([])
    expect(call.messages).toHaveLength(1)
    expect(report.text).toBe(SUMMARY)
    expect(report.usage).toEqual({ inputTokens: 7, outputTokens: 3 })
    expect(report.usageStatus).toBe('reported')
    expect(report.tokens).toBe(10)
    expect(report.failure).toBeUndefined()
    expect(report.stopReason).toBe('stop')
  })

  it('reports missing usage as missing, not zero', async () => {
    const fake = fakeLlm(() => chunksOf([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: SUMMARY },
      { type: 'block-end', index: 0, block: { type: 'text', text: SUMMARY } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]))
    const report = await requestHandoffSummary(request(fake.llm))
    expect(report.usageStatus).toBe('missing')
    expect(report.usage).toBeUndefined()
    expect(report.tokens).toBeUndefined()
  })

  it('returns cancelled when the caller signal aborts the wait', async () => {
    const controller = new AbortController()
    const fake = fakeLlm(hangingStream)
    const pending = requestHandoffSummary(request(fake.llm, { requestSignal: controller.signal }))
    await Promise.resolve()
    controller.abort()
    const report = await pending
    expect(report.failure).toBe('cancelled')
    expect(report.stopReason).toBe('cancelled')
    expect(report.text).toBeUndefined()
  })

  it('returns timeout when the one-request deadline expires', async () => {
    const fake = fakeLlm(hangingStream)
    const report = await requestHandoffSummary(request(fake.llm, { timeoutMs: 20 }))
    expect(report.failure).toBe('timeout')
    expect(report.text).toBeUndefined()
  })

  it('does not call the model without an original task', async () => {
    const fake = fakeLlm(() => chunksOf(textChunks(SUMMARY)))
    const report = await requestHandoffSummary(request(fake.llm, { task: '   ' }))
    expect(fake.requests).toHaveLength(0)
    expect(report.failure).toBe('missing_task')
  })

  it.each([
    ['empty output', [
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ] as StreamChunk[], 'empty_output'],
    ['the pinned refusal sentence', textChunks(`目前${HANDOFF_SUMMARY_REFUSAL}：现场只有一次仓库状态检查。`),
      'no_determinable_work'],
    ['truncation', [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'half a note' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'half a note' } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ] as StreamChunk[], 'truncated'],
    ['tool calls', [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'let me read' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'let me read' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ] as StreamChunk[], 'unexpected_tool_calls'],
  ])('refuses %s instead of delivering it', async (_name, chunks, reason) => {
    const fake = fakeLlm(() => chunksOf(chunks))
    const report = await requestHandoffSummary(request(fake.llm))
    expect(report.failure).toBe(reason)
    expect(report.text).toBeUndefined()
  })

  it('asks for the pinned refusal sentence it recognizes', () => {
    expect(HANDOFF_SUMMARY_INSTRUCTION).toContain(HANDOFF_SUMMARY_REFUSAL)
  })

  it('still delivers a note that names no path, root cause, or check', async () => {
    const note = '先把 `FetchBodyUtility.ts` 的 abort 分支读完，确认关闭时 body 读取是否还有未拒绝的等待。'
    const fake = fakeLlm(() => chunksOf(textChunks(note)))
    const report = await requestHandoffSummary(request(fake.llm))
    expect(report.failure).toBeUndefined()
    expect(report.text).toBe(note)
  })
})
