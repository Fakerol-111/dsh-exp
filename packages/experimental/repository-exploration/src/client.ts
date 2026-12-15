/** Native aiXdecision transport with exact body capture and independent answer validation. */

import { z } from 'zod'
import type { Decide, Trace } from './types.ts'

const answerSchema = z.object({ type: z.literal('choice'), name: z.string(), choice: z.string() }).loose()
const probabilitiesSchema = z.array(z.object({ value: z.string(), probability: z.number().min(0).max(1) }))
const usageSchema = z.object({ input_tokens: z.number().int().nonnegative() })
const responseSchema = z.object({ answers: z.array(z.unknown()) }).loose()

/**
 * Create a native client without importing decision-routing.
 * @param route - explicit endpoint, model, credential reference, and request timeout.
 * @param trace - exact credential-free requests and raw responses.
 * @returns a decision caller preserving missing answers as unresolved.
 */
export function createDecisionClient(
  route: { endpoint: string; model: string; apiKeyEnv: string; requestTimeoutMs: number; maxRequestBytes: number },
  trace: Trace,
): Decide {
  let sequence = 0
  return async (state, questions, signal, stage) => {
    const requestId = `jev-${++sequence}`
    const body = { model: route.model, input: JSON.stringify(state), questions }
    const serialized = JSON.stringify(body)
    const requestBytes = Buffer.byteLength(serialized)
    trace('request', { requestId, stage, state, body, requestBytes })
    if (requestBytes > route.maxRequestBytes) return { ok: false, answers: {}, inputTokens: null, model: null, error: 'request_bytes' }
    const key = process.env[route.apiKeyEnv]?.trim()
    if (!key) return { ok: false, answers: {}, inputTokens: null, model: null, error: 'missing_credential' }
    const started = performance.now()
    try {
      const response = await fetch(route.endpoint, { method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: serialized, signal: AbortSignal.any([signal, AbortSignal.timeout(route.requestTimeoutMs)]) })
      const headersMs = performance.now() - started
      const raw = (await response.text()).replaceAll(key, '[redacted]')
      trace('response', { requestId, stage, httpStatus: response.status, headersMs,
        elapsedMs: performance.now() - started, rawBody: raw, streaming: false, timeToFirstTokenMs: null })
      if (!response.ok) return { ok: false, answers: {}, inputTokens: null, model: null, error: `http_${response.status}` }
      let decoded: unknown
      try { decoded = JSON.parse(raw) }
      catch (error) {
        trace('invalid_response', { requestId, stage, error: 'invalid_json', detail: String(error) })
        return { ok: false, answers: {}, inputTokens: null, model: null, error: 'invalid_json' }
      }
      const parsed = responseSchema.safeParse(decoded)
      if (!parsed.success) return { ok: false, answers: {}, inputTokens: null, model: null, error: 'invalid_envelope' }
      const expected = new Map(questions.map(question => [question.name, new Set(question.choices.map(choice => choice.value))]))
      const seen = new Set<string>()
      const answers = new Map<string, { choice: string; probability: number | null }>()
      for (const item of parsed.data.answers) {
        const answer = answerSchema.safeParse(item)
        if (!answer.success) continue
        const { name, choice } = answer.data
        const options = expected.get(name)
        if (!options) continue
        if (seen.has(name)) { answers.delete(name); continue }
        seen.add(name)
        if (!options.has(choice)) continue
        const probabilities = probabilitiesSchema.safeParse(answer.data['probabilities'])
        const probability = probabilities.success ? probabilities.data.find(entry => entry.value === choice)?.probability ?? null : null
        answers.set(name, { choice, probability })
      }
      const usage = usageSchema.safeParse(parsed.data['usage'])
      return { ok: true, answers: Object.fromEntries(answers), inputTokens: usage.success ? usage.data.input_tokens : null,
        model: typeof parsed.data['model'] === 'string' ? parsed.data['model'] : null, error: null }
    } catch (error) {
      trace('request_error', { requestId, stage, elapsedMs: performance.now() - started,
        error: error instanceof Error ? error.message.replaceAll(key, '[redacted]') : 'request_failed', streaming: false, timeToFirstTokenMs: null })
      if (signal.aborted) throw signal.reason
      return { ok: false, answers: {}, inputTokens: null, model: null, error: 'request_failed' }
    }
  }
}
