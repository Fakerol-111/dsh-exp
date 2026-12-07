/** Selection and budget behavior for immutable context candidates. */

import { Tokenizer } from '@huggingface/tokenizers'
import { expect, it, vi } from 'vitest'
import { buildChildContext } from '../src/context-builder.ts'
import { chunkContext, type TrajectoryRecord } from '../src/context-chunker.ts'
import { scoreContext } from '../src/context-selector.ts'

const task = 'Keep existing syntax.'
const pkg = { goal: 'Find the parser definition.', files: ['src/parse.ts'], deliverable: 'Report the definition.' }

function read(seq: number, text: string): TrajectoryRecord {
  return { kind: 'tool_result', tool: 'read', seq, callSeq: seq - 1, paths: ['src/parse.ts'], outcome: 'success', text }
}

it('retains source ranges and the other text around recognized code blocks', () => {
  const observations = [
    read(2, '<path>/repo/src/parse.ts</path>\n<type>file</type>\n<content>\n6: function parse() {}\n7: parse()\n\n(End of file - total 7 lines)\n</content>'),
    { kind: 'assistant' as const, seq: 3, text: 'Example\n```ts\nparse()\n```\nExplanation' },
  ]
  expect(chunkContext(observations, { strategy: 'tool_call', includeAssistant: false }).units).toHaveLength(1)
  expect(chunkContext(observations, { strategy: 'message', includeAssistant: true }).units).toHaveLength(2)
  const { units } = chunkContext(observations, { strategy: 'code_block', includeAssistant: true })
  expect(units.map(unit => unit.id)).toEqual(['u2_0', 'u2_1', 'u3_0', 'u3_1', 'u3_2'])
  expect(units[0]).toMatchObject({ source: { lineRange: [6, 7], paths: ['src/parse.ts'] }, text: '6: function parse() {}\n7: parse()' })
  expect(units[1]?.text).toBe('(End of file - total 7 lines)')
  expect(units.slice(2).map(unit => unit.text)).toEqual(['Example', 'parse()', 'Explanation'])
})

it('cuts local token windows without joining content from different events', () => {
  const engine = new Tokenizer({
    added_tokens: [], normalizer: null, pre_tokenizer: null, post_processor: null,
    model: { type: 'BPE', vocab: { a: 0, b: 1, c: 2, d: 3 }, merges: [] }, decoder: { type: 'Fuse' },
  }, {})
  const output = chunkContext([read(2, 'abcd'), read(4, 'dcb'), read(6, 'unencodable')], {
    strategy: 'fixed_tokens', includeAssistant: false, tokensPerUnit: 2, tokenizer: { engine, fingerprint: 'fixture' },
  })
  expect(output.units.map(({ id, text }) => [id, text]))
    .toEqual([['u2_0', 'ab'], ['u2_1', 'cd'], ['u4_0', 'dc'], ['u4_1', 'b']])
  expect(output.omitted).toEqual([{ seq: 6, reason: 'tokenizer_cannot_split_losslessly' }])
})

it('scores each unit once, backfills around a large unit, and renders winners in trajectory order', async () => {
  const { units } = chunkContext([
    read(2, 'FIRST_USEFUL'),
    read(4, 'expensive '.repeat(75)),
    read(6, 'THIRD_USEFUL'),
    read(8, 'not relevant'),
    read(10, 'no answer'),
  ], { strategy: 'tool_call', includeAssistant: false })
  const decide = vi.fn(async () => ({
    kind: 'success' as const,
    answers: {
      u2_0: { type: 'noul', noul: 0.7 }, u4_0: { type: 'noul', noul: 1 },
      u6_0: { type: 'noul', noul: 0.8 }, u8_0: { type: 'noul', noul: 0.2 },
    },
  }))
  const scoring = await scoreContext({ task, package: pkg, allowedTools: ['read'], units, maxStateBytes: 8000 }, {
    strategy: 'jev', question: 'Test {unitId}', maxCandidates: 5, minProbability: 0.7,
  }, decide)
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    state: { task, subtask: pkg, allowedTools: ['read'], units: [...units].reverse() },
    questions: Object.fromEntries(units.map(({ id }) => [id, { type: 'noul', instructions: `Test ${id}` }])),
  })
  expect(scoring.scores).toContainEqual({ id: 'u10_0', admitted: true, submitted: true, reason: 'unscored' })
  expect(scoring.scores).toContainEqual({ id: 'u8_0', admitted: true, submitted: true, reason: 'below_threshold', score: 0.2 })
  const result = buildChildContext(task, scoring, { maxEvidenceTokens: 50, maxUnits: 3 }, text => Math.ceil(text.length / 4))
  expect(result.attempts.map(({ id, action }) => [id, action]))
    .toEqual([['u4_0', 'token_limit'], ['u6_0', 'selected'], ['u2_0', 'selected']])
  expect(result.selectedIds).toEqual(['u2_0', 'u6_0'])
  expect(result.context.text).toMatch(/Keep existing syntax\.[\s\S]*FIRST_USEFUL[\s\S]*THIRD_USEFUL/u)
  expect(result.evidenceTokens).toBeLessThanOrEqual(50)
})

it('shares the admission cap across ranking strategies and keeps the task on total failure', async () => {
  const { units } = chunkContext([read(2, 'earlier'), read(4, 'later'), read(6, '大'.repeat(400))], {
    strategy: 'tool_call', includeAssistant: false,
  })
  const input = { task, package: pkg, allowedTools: ['read'], units, maxStateBytes: 550 }
  const policy = { maxCandidates: 1, question: '{unitId}', minProbability: 0.7 }
  const decide = vi.fn(async () => ({ kind: 'failure' as const, reason: 'timeout' as const }))
  const recent = await scoreContext(input, { ...policy, strategy: 'recent' }, decide)
  const none = await scoreContext(input, { ...policy, strategy: 'none' }, decide)
  expect(decide).not.toHaveBeenCalled()
  expect(none.ranked).toEqual([])
  expect(recent.ranked.map(({ id }) => id)).toEqual(['u4_0'])
  const failed = await scoreContext(input, { ...policy, strategy: 'jev' }, decide)
  expect(failed.scores).toContainEqual({ id: 'u6_0', admitted: false, submitted: false, reason: 'input_limit' })
  expect(failed.scores).toContainEqual({ id: 'u2_0', admitted: false, submitted: false, reason: 'candidate_limit' })
  const result = buildChildContext(task, failed, { maxEvidenceTokens: 50, maxUnits: 3 }, () => 50)
  expect(result.context.text).toBe(`原始用户任务与约束：\n${task}`)
  expect(result.context.audit.reason).toBe('timeout')
})
