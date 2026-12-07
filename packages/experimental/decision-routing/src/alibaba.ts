/**
 * Native client for System One and aiXdecision.
 *
 * The configured protocol encodes the request and normalizes the response.
 * Routing telemetry retains a reported `usage.input_tokens` value.
 *
 * @module @deepseek-ai/dsh-decision-routing/alibaba
 */

import { appendFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { encodeAixDecision, normalizeAixDecision } from './aixdecision.ts'
import type { ResolvedDecisionRoute } from './config.ts'

/** One native Choice question. Criterion keys are the only accepted answer values. */
export interface NativeChoiceQuestion {
  readonly type: 'choice'
  readonly instructions: string
  readonly criteria: Readonly<Record<string, string>>
}

/** One native Noul (yes/no probability) question. */
export interface NativeNoulQuestion {
  readonly type: 'noul'
  readonly instructions: string
  readonly criteria?: Readonly<Record<string, string>>
}

/** Questions this adapter submits; Score is not used. */
export type NativeQuestion = NativeChoiceQuestion | NativeNoulQuestion

/** Complete native request body. */
export interface NativeDecisionRequest {
  readonly model: string
  readonly state: Readonly<Record<string, unknown>>
  readonly questions: Readonly<Record<string, NativeQuestion>>
}

/** A decoded Choice answer. */
export interface NativeChoiceAnswer {
  readonly type: 'choice'
  readonly choice: string
  readonly probabilities: Readonly<Record<string, number>>
  readonly confidence?: number
}

/** A decoded Noul answer. */
export interface NativeNoulAnswer {
  readonly type: 'noul'
  readonly noul: number
}

/** Why a native call produced no usable answers. */
export type NativeFailureReason =
  | 'api_error'
  | 'timeout'
  | 'cancelled'
  | 'missing_credential'
  | 'malformed_response'
  | 'state_too_large'

/** One completed native call. */
export type NativeDecisionResult =
  | {
    readonly kind: 'success'
    readonly nativeModel?: string
    readonly requestId?: string
    readonly answers: Readonly<Record<string, unknown>>
    readonly usage?: { readonly inputTokens: number }
    readonly serverLatencyMs?: number
  }
  | {
    readonly kind: 'failure'
    readonly reason: NativeFailureReason
    readonly status?: number
    readonly code?: string
    readonly message?: string
    readonly requestId?: string
  }

const answerEnvelopeSchema = z.object({
  model: z.string().optional(),
  request_id: z.string().optional(),
  answers: z.record(z.string(), z.unknown()),
  usage: z.object({ input_tokens: z.number().int().nonnegative() }).loose().optional(),
  latency_ms: z.number().nonnegative().optional(),
}).loose()

const choiceAnswerSchema = z.object({
  type: z.literal('choice'),
  choice: z.string().min(1),
  probabilities: z.record(z.string(), z.number()),
  confidence: z.number().min(0).max(1).optional(),
}).loose()

const noulAnswerSchema = z.object({
  type: z.literal('noul'),
  noul: z.number().min(0).max(1),
}).loose()

const errorEnvelopeSchema = z.object({
  code: z.string().optional(),
  message: z.string().optional(),
  request_id: z.string().optional(),
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    type: z.string().optional(),
  }).loose().optional(),
}).loose()

/** A per-question decode result; one bad answer does not discard another check. */
export type AnswerRead<T> =
  | { readonly ok: true; readonly answer: T }
  | { readonly ok: false; readonly reason: 'missing_field' | 'malformed_response' }

/**
 * Bounded mapping facts the service derived from one native result. The audit
 * keeps these beside the raw answers so a reader can tell an accepted value
 * from an unusable one without re-implementing the mapping.
 */
export type NativeAuditMapping = Readonly<Record<string, unknown>>

/** Host-side correlation written beside the audit record; never sent to the service. */
export interface NativeAuditCorrelation {
  /** Router-owned id the host execution record carries. */
  readonly decisionId: string
  /** Stage that submitted the call. */
  readonly stage: string
  /** Opt-in capture of the business payloads without HTTP credential headers. */
  readonly capture?: (exchange: NativeDecisionExchange) => void
}

/** Encoded request and original provider response body. */
export interface NativeDecisionExchange {
  readonly requestBody: string
  readonly httpStatus?: number
  readonly responseBody?: string
}

/**
 * Decode one submitted Choice answer.
 * @param value - raw `answers.<id>` value.
 * @returns the validated Choice answer or the field reason it is unusable.
 */
export function readChoiceAnswer(value: unknown): AnswerRead<NativeChoiceAnswer> {
  const parsed = choiceAnswerSchema.safeParse(value)
  if (!parsed.success) return { ok: false, reason: 'malformed_response' }
  return {
    ok: true,
    answer: {
      type: 'choice',
      choice: parsed.data.choice,
      probabilities: parsed.data.probabilities,
      ...parsed.data.confidence === undefined ? {} : { confidence: parsed.data.confidence },
    },
  }
}

/**
 * Decode one submitted Noul answer.
 * @param value - raw `answers.<id>` value.
 * @returns the validated Noul answer or the field reason it is unusable.
 */
export function readNoulAnswer(value: unknown): AnswerRead<NativeNoulAnswer> {
  const parsed = noulAnswerSchema.safeParse(value)
  if (!parsed.success) return { ok: false, reason: 'malformed_response' }
  return { ok: true, answer: { type: 'noul', noul: parsed.data.noul } }
}

/** UTF-8 byte length of one serialized value. */
function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * Bound the native `state` by truncating only the task text. Every other fact
 * is caller-controlled and must fit the configured budget as declared.
 * @param fixed - state fields other than the task.
 * @param task - accepted task text.
 * @param maxBytes - complete serialized state budget.
 * @returns the bounded state, or undefined when the fixed fields alone exceed the budget.
 */
export function boundedState(
  fixed: Readonly<Record<string, unknown>>,
  task: string,
  maxBytes: number,
): Record<string, unknown> | undefined {
  const build = (text: string): Record<string, unknown> => ({ ...fixed, task: text })
  if (utf8Length(JSON.stringify(build(task))) <= maxBytes) return build(task)
  const bytes = new TextEncoder().encode(task)
  let low = 0
  let high = bytes.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const prefix = new TextDecoder().decode(bytes.subarray(0, mid))
    if (utf8Length(JSON.stringify(build(prefix))) <= maxBytes) low = mid
    else high = mid - 1
  }
  const bounded = build(new TextDecoder().decode(bytes.subarray(0, low)))
  return utf8Length(JSON.stringify(bounded)) <= maxBytes ? bounded : undefined
}

/**
 * Native client for one configured Decision route.
 */
export class AlibabaDecisionClient {
  readonly #route: ResolvedDecisionRoute

  /**
   * @param route - validated endpoint, model, credential reference, and deadline.
   */
  constructor(route: ResolvedDecisionRoute) {
    this.#route = route
  }

  /**
   * Send one native request under the caller's deadline and cancellation.
   * @param request - model, bounded state, and submitted questions.
   * @param signal - combined external cancellation and deadline.
   * @param external - the caller's own signal, checked first so cancellation is never reported as a timeout.
   * @param deadline - the deadline signal used to classify a timeout.
   * @param interpret - maps this call's result to bounded audit facts the raw answers do not state directly.
   * @param correlation - optional host-side id and stage recorded with the audit line.
   * @returns the native envelope or a typed failure.
   * @throws the caller's abort reason when `external` aborted.
   */
  async decide(
    request: NativeDecisionRequest,
    signal: AbortSignal,
    external: AbortSignal,
    deadline: AbortSignal,
    interpret?: (result: NativeDecisionResult) => NativeAuditMapping | undefined,
    correlation?: NativeAuditCorrelation,
  ): Promise<NativeDecisionResult> {
    const result = await this.#request(request, signal, external, deadline, correlation?.capture)
    let mapped: NativeAuditMapping | undefined
    try {
      mapped = interpret?.(result)
    } catch {
      // Audit mapping must never turn a completed decision into a failure.
      mapped = undefined
    }
    this.#audit(request, result, mapped, correlation)
    return result
  }

  /**
   * Record the logical request, normalized answers, and mapping facts.
   */
  #audit(
    request: NativeDecisionRequest,
    result: NativeDecisionResult,
    mapped?: NativeAuditMapping,
    correlation?: NativeAuditCorrelation,
  ): void {
    const path = this.#route.auditPath
    if (path === undefined) return
    const state = JSON.stringify(request.state)
    try {
      appendFileSync(path, `${JSON.stringify({
        time: Date.now(),
        ...this.#route.protocol === undefined ? {} : { protocol: this.#route.protocol },
        ...correlation === undefined ? {} : { decisionId: correlation.decisionId, stage: correlation.stage },
        stateHash: createHash('sha256').update(state).digest('hex'),
        stateBytes: utf8Length(state),
        state: request.state,
        questions: Object.fromEntries(Object.entries(request.questions).map(([key, question]) => [
          key,
          { instructions: question.instructions, criteria: question.criteria ?? {} },
        ])),
        outcome: result.kind,
        ...mapped === undefined ? {} : { mapped },
        ...result.kind === 'success'
          ? {
            answers: result.answers,
            ...result.nativeModel === undefined ? {} : { nativeModel: result.nativeModel },
            ...result.usage === undefined ? {} : { usage: result.usage },
          }
          : {
            failure: result.reason,
            ...result.message === undefined ? {} : { message: result.message.slice(0, 200) },
          },
      })}\n`)
    } catch {
      // Auditing never changes routing behavior.
    }
  }

  /** Perform one native request under the caller's deadline and cancellation. */
  async #request(
    request: NativeDecisionRequest,
    signal: AbortSignal,
    external: AbortSignal,
    deadline: AbortSignal,
    capture?: NativeAuditCorrelation['capture'],
  ): Promise<NativeDecisionResult> {
    const apiKey = process.env[this.#route.apiKeyEnv]
    if (apiKey === undefined || apiKey.trim() === '') {
      return { kind: 'failure', reason: 'missing_credential' }
    }
    const aixDecision = this.#route.protocol === 'aixdecision'
    const body = JSON.stringify(aixDecision ? encodeAixDecision(request) : request)
    capture?.({ requestBody: body })
    let response: Response
    try {
      response = await fetch(this.#route.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body,
        signal,
      })
    } catch (error: unknown) {
      if (external.aborted) throw external.reason
      if (deadline.aborted) return { kind: 'failure', reason: 'timeout' }
      return {
        kind: 'failure',
        reason: 'api_error',
        message: error instanceof Error ? error.message : String(error),
      }
    }

    let text: string
    try {
      // A response head can arrive inside the deadline while its body stalls;
      // the body read is therefore bounded and classified like the fetch itself.
      text = await readBody(response, signal)
    } catch (error: unknown) {
      if (external.aborted) throw external.reason
      if (deadline.aborted) return { kind: 'failure', reason: 'timeout' }
      return {
        kind: 'failure',
        reason: 'api_error',
        status: response.status,
        message: error instanceof Error ? error.message : String(error),
      }
    }
    capture?.({ requestBody: body, httpStatus: response.status, responseBody: text.replaceAll(apiKey, '[redacted]') })
    if (!response.ok) {
      return {
        kind: 'failure',
        reason: 'api_error',
        status: response.status,
        ...failureDetails(text),
      }
    }
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      return { kind: 'failure', reason: 'malformed_response', status: response.status }
    }
    const parsed = answerEnvelopeSchema.safeParse(aixDecision ? normalizeAixDecision(value, request.questions) : value)
    if (!parsed.success) {
      return { kind: 'failure', reason: 'malformed_response', status: response.status }
    }
    return {
      kind: 'success',
      ...parsed.data.model === undefined ? {} : { nativeModel: parsed.data.model },
      ...parsed.data.request_id === undefined ? {} : { requestId: parsed.data.request_id },
      answers: parsed.data.answers,
      ...parsed.data.usage === undefined ? {} : { usage: { inputTokens: parsed.data.usage.input_tokens } },
      ...parsed.data.latency_ms === undefined ? {} : { serverLatencyMs: parsed.data.latency_ms },
    }
  }
}

/** Read a response body under the same abort signal that bounded the request. */
function readBody(response: Response, signal: AbortSignal): Promise<string> {
  // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the caller-owned AbortSignal reason.
  if (signal.aborted) return Promise.reject(signal.reason)
  const body = response.text()
  return new Promise<string>((resolve, reject) => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the caller-owned AbortSignal reason.
    const onAbort = (): void => { reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    void body.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Body rejections may carry non-Error values.
        reject(error)
      },
    )
  })
}

/** Extract the service's error code, message, and request id without exposing the request body. */
function failureDetails(text: string): { code?: string; message?: string; requestId?: string } {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return {}
  }
  const parsed = errorEnvelopeSchema.safeParse(value)
  if (!parsed.success) return {}
  const code = parsed.data.code ?? parsed.data.error?.code
  const message = parsed.data.message ?? parsed.data.error?.message
  const requestId = parsed.data.request_id
  return {
    ...code === undefined ? {} : { code },
    ...message === undefined ? {} : { message },
    ...requestId === undefined ? {} : { requestId },
  }
}
