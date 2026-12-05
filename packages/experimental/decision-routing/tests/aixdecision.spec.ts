import { expect, it, vi } from 'vitest'
import { AlibabaDecisionClient, readChoiceAnswer, readNoulAnswer } from '../src/alibaba.ts'
import { normalizeAixDecision } from '../src/aixdecision.ts'
import { startDecisionServer } from './fixtures/server.ts'

it('uses the text Decisions protocol and retains the yes probability for Noul', async () => {
  const server = await startDecisionServer(() => ({ status: 200, body: {
    model: 'aiXdecision-261115',
    answers: [
      { name: 'evidence', type: 'choice', choice: 'no', confidence: 0.7,
        probabilities: [{ value: 'yes', probability: 0.15 }, { value: 'no', probability: 0.85 }] },
      { name: 'execution', type: 'choice', choice: 'cheap', confidence: 0.9,
        probabilities: [{ value: 'strong', probability: 0.05 }, { value: 'cheap', probability: 0.95 }] },
    ],
    usage: { input_tokens: 89, output_tokens: 0 },
  } }))
  const keyEnv = 'AIXDECISION_WIRE_TEST_KEY'
  vi.stubEnv(keyEnv, 'fixture-key')
  try {
    const client = new AlibabaDecisionClient({
      provider: 'aixdecision', protocol: 'aixdecision', model: 'aiXdecision-261115',
      endpoint: server.url, apiKeyEnv: keyEnv, timeoutMs: 500,
    })
    const state = { task: '检查导出接口', evidence: [{ id: 'evidence', text: 'Theme colors' }] }
    const result = await client.decide({
      model: 'aiXdecision-261115',
      state,
      questions: {
        execution: { type: 'choice', instructions: 'Pick an executor.', criteria: { strong: 'Parent', cheap: 'Child' } },
        evidence: { type: 'noul', instructions: 'Is the evidence relevant?' },
      },
    }, AbortSignal.timeout(1_000), new AbortController().signal, AbortSignal.timeout(1_000))
    expect(server.requests[0]?.body).toMatchObject({
      model: 'aiXdecision-261115',
      input: JSON.stringify(state),
      questions: [
        { name: 'execution', type: 'choice', choices: [{ value: 'strong', description: 'Parent' }, { value: 'cheap', description: 'Child' }] },
        { name: 'evidence', type: 'choice', choices: [
          expect.objectContaining({ value: 'yes' }),
          expect.objectContaining({ value: 'no' }),
        ] },
      ],
    })
    expect(result).toMatchObject({ kind: 'success', nativeModel: 'aiXdecision-261115', usage: { inputTokens: 89 } })
    if (result.kind !== 'success') throw new Error('Expected a decoded aiXdecision response')
    expect(readChoiceAnswer(result.answers['execution'])).toMatchObject({
      ok: true, answer: { choice: 'cheap', probabilities: { strong: 0.05, cheap: 0.95 } },
    })
    expect(readNoulAnswer(result.answers['evidence'])).toEqual({ ok: true, answer: { type: 'noul', noul: 0.15 } })
  } finally {
    vi.unstubAllEnvs()
    await server.close()
  }
})

it('leaves binary checks without a usable yes probability unsettled', () => {
  const questions = {
    duplicate: { type: 'noul' as const, instructions: 'Does it match?' },
    missing_yes: { type: 'noul' as const, instructions: 'Does it match?' },
  }
  const duplicate = { name: 'duplicate', type: 'choice', choice: 'yes',
    probabilities: [{ value: 'yes', probability: 0.9 }, { value: 'no', probability: 0.1 }] }
  const result = normalizeAixDecision({ answers: [duplicate, duplicate, {
    name: 'missing_yes', type: 'choice', choice: 'no',
    probabilities: [{ value: 'no', probability: 1 }],
  }] }, questions)
  expect(result).toEqual({ answers: {} })
})
