/** Wire mapping for the aiXdecision text Decisions endpoint. */

import { z } from 'zod'
import type { NativeDecisionRequest } from './alibaba.ts'

const envelope = z.object({ answers: z.array(z.unknown()) }).loose()
const choiceAnswer = z.object({
  type: z.literal('choice'),
  name: z.string(),
  choice: z.string(),
  confidence: z.number().min(0).max(1).optional(),
  probabilities: z.array(z.object({
    value: z.string(),
    probability: z.number().min(0).max(1),
  })),
})

interface AixRequest {
  readonly model: string
  readonly input: string
  readonly questions: readonly {
    readonly type: 'choice'
    readonly name: string
    readonly instructions: string
    readonly choices: readonly { readonly value: string; readonly description: string }[]
  }[]
}

/**
 * Encode native questions as the gateway's named Choice array. A binary check
 * uses yes/no options so its answer can retain the gateway's yes probability.
 * @param request - bounded state and questions from the caller.
 * @returns the aiXdecision request body.
 */
export function encodeAixDecision(request: NativeDecisionRequest): AixRequest {
  return {
    model: request.model,
    input: JSON.stringify(request.state),
    questions: Object.entries(request.questions).map(([name, question]) => {
      const criteria = question.type === 'choice' ? question.criteria : {
        yes: question.criteria?.['true'] ?? 'Yes, the statement holds given the supplied information.',
        no: question.criteria?.['false'] ?? 'No, the statement does not hold given the supplied information.',
      }
      return {
        type: 'choice',
        name,
        instructions: question.instructions,
        choices: Object.entries(criteria).map(([value, description]) => ({ value, description })),
      }
    }),
  }
}

/**
 * Translate recognized answers into the native result used by routing and
 * handover selection. A malformed or repeated answer cannot settle its check.
 * @param value - parsed gateway response.
 * @param questions - questions actually sent in this request.
 * @returns a native-shaped envelope, or undefined for an invalid response.
 */
export function normalizeAixDecision(value: unknown, questions: NativeDecisionRequest['questions']): unknown {
  const decoded = envelope.safeParse(value)
  if (!decoded.success) return undefined
  const answers = new Map<string, unknown>()
  const seen = new Set<string>()
  for (const raw of decoded.data.answers) {
    const result = choiceAnswer.safeParse(raw)
    if (!result.success) continue
    const { name, choice, probabilities, confidence } = result.data
    const question = Object.hasOwn(questions, name) ? questions[name] : undefined
    if (question === undefined) continue
    if (seen.has(name)) {
      answers.delete(name)
      continue
    }
    seen.add(name)
    const allowed = question.type === 'choice' ? Object.keys(question.criteria) : ['yes', 'no']
    if (!allowed.includes(choice) || probabilities.some(entry => !allowed.includes(entry.value))) continue
    const mapped = Object.fromEntries(probabilities.map(entry => [entry.value, entry.probability]))
    if (Object.keys(mapped).length !== probabilities.length || !Object.hasOwn(mapped, choice)) continue
    if (question.type === 'choice') {
      answers.set(name, { type: 'choice', choice, probabilities: mapped, ...confidence === undefined ? {} : { confidence } })
    } else if (typeof mapped['yes'] === 'number' && typeof mapped['no'] === 'number') {
      answers.set(name, { type: 'noul', noul: mapped['yes'] })
    }
  }
  return { ...decoded.data, answers: Object.fromEntries(answers) }
}
