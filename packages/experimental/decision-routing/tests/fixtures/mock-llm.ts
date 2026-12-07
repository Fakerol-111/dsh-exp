/**
 * Deterministic execution adapter for the Decision routing composition test.
 * It logs the route each main-model request actually used.
 */

import { appendFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ReasoningEffortId,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { signalHangStarted } from './hang-signal.ts'
import { requestRewritten } from './request-rewrite-signal.ts'

const PROVIDER = 'decision-routing-test'

/** One declared effort for this fixture adapter. */
function effort(id: string): { id: ReasoningEffortId; name: string } {
  return { id: brandString<ReasoningEffortId>(id), name: id }
}

/** One fixture run's environment-driven behavior. */
interface RecordingOptions {
  readonly logPath: string
  readonly failFirst: boolean
  readonly hangModel: string | undefined
  readonly hangLog: string | undefined
  readonly toolCall: boolean
  /** Consecutive requests that call the tool. */
  readonly toolCalls: number
  readonly rejectCandidates: boolean
  readonly hangReleaseMs: number | undefined
  readonly failPrepareModel: string | undefined
  /** Fail `failPrepareModel` preparation from this 1-based call onward instead of always. */
  readonly failPrepareAt: number | undefined
  /** Fail this model's preparation only once `agent/request` rewrote its config. */
  readonly failPrepareRewrittenModel: string | undefined
  readonly failStreamModel: string | undefined
  readonly logDetail: boolean
  /** Model whose target-preparation call hangs; the first hang may release. */
  readonly hangPrepareModel: string | undefined
  /** Hang that model's preparation from this 1-based attempt onward instead of just the first. */
  readonly hangPrepareAt: number | undefined
  /** Release the hanging target preparation after this delay instead of never. */
  readonly hangPrepareReleaseMs: number | undefined
  /** Context window to advertise for the candidate model, overriding the fixture default. */
  readonly candidateWindow: number | undefined
}

/** Record each stream's effective route, then answer with one text block. */
class RecordingAdapter extends LlmAdapter {
  readonly #options: RecordingOptions
  #hangRemaining = 1
  #prepareHangsRemaining = 1
  #toolCallsRemaining: number
  #calls = 0
  /** Preparation attempts per exact model, counted to fail only a later call. */
  readonly #prepareCalls = new Map<string, number>()

  constructor(options: RecordingOptions) {
    super()
    this.#options = options
    this.#toolCallsRemaining = options.toolCalls
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const { hangPrepareModel, hangLog, hangPrepareReleaseMs } = this.#options
    const attempt = (this.#prepareCalls.get(model) ?? 0) + 1
    this.#prepareCalls.set(model, attempt)
    if (this.#options.failPrepareModel === model
      && (this.#options.failPrepareAt === undefined || attempt >= this.#options.failPrepareAt)) {
      throw new Error(`fixture prepareCall failure for ${model}`)
    }
    if (this.#options.failPrepareRewrittenModel === model && requestRewritten(model)) {
      throw new Error(`fixture prepareCall failure for rewritten ${model}`)
    }
    if (hangPrepareModel === model
      && (this.#options.hangPrepareAt === undefined || attempt >= this.#options.hangPrepareAt)
      && this.#prepareHangsRemaining > 0) {
      this.#prepareHangsRemaining -= 1
      if (hangLog !== undefined) {
        // Record the pending target preparation before the control acts, so the
        // composition test can reselect or cancel while it is in flight.
        appendFileSync(hangLog, `${JSON.stringify({ event: 'hang_entered', model })}\n`)
        signalHangStarted(model)
      }
      if (hangPrepareReleaseMs === undefined) {
        await new Promise<void>(() => {})
      } else {
        // A released preparation still proves the Decision waited on the target
        // precheck before it adopted or rejected the suggestion.
        await new Promise<void>((resolve) => { setTimeout(resolve, hangPrepareReleaseMs) })
      }
    }
    return await super.prepareCall(provider, model, signal)
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const { hangModel, hangLog, hangReleaseMs } = this.#options
    if (hangModel === model && this.#hangRemaining > 0) {
      // Simulate an adapter that ignores AbortSignal and returns a promise with
      // no timer, socket, or other handle keeping the event loop alive. Only the
      // Decision's own referenced deadline timer can keep headless waiting long
      // enough to fall back to the baseline. Later lookups resolve normally.
      this.#hangRemaining -= 1
      const pending = new Promise<LlmResolvedModelInfo>(() => {})
      if (hangLog !== undefined) {
        // Record the pending lookup before telling the driver to cancel, so the
        // composition test can prove the query started first.
        appendFileSync(hangLog, `${JSON.stringify({ event: 'hang_entered', model })}\n`)
        signalHangStarted(model)
      }
      if (hangReleaseMs !== undefined) {
        // A released lookup still proves the Decision waited on the capability
        // query before it learned there was no question to ask.
        await new Promise<void>((resolve) => { setTimeout(resolve, hangReleaseMs) })
        return this.#info(provider, model)
      }
      return await pending
    }
    return this.#info(provider, model)
  }

  /** Model metadata this fixture declares for one route. */
  #info(provider: string, model: string): LlmResolvedModelInfo {
    if (this.#options.rejectCandidates && model === 'candidate-model') {
      // A candidate that only accepts images never passes the catalog's text check.
      return { provider, id: model, name: model, inputModalities: ['image'] }
    }
    const efforts = model === 'candidate-model'
      ? ['low', 'high', 'max']
      : ['off', 'low', 'high', 'max']
    const contextWindow = model === 'candidate-model' && this.#options.candidateWindow !== undefined
      ? this.#options.candidateWindow
      : 128_000
    return {
      provider,
      id: model,
      name: model,
      inputModalities: ['text'],
      context: { contextWindow },
      defaultMaxTokens: 1024,
      reasoning: { efforts: efforts.map(effort), defaultEffort: effort('max').id },
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (provider !== PROVIDER) return []
    return [
      { provider, id: 'baseline-model', name: 'Baseline' },
      { provider, id: 'candidate-model', name: 'Candidate' },
    ]
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const { logPath, logDetail, failStreamModel, failFirst, toolCall } = this.#options
    this.#calls += 1
    appendFileSync(logPath, `${JSON.stringify({
      provider: options.provider,
      model: options.model,
      reasoningEffort: options.reasoningEffort ?? null,
      ...env('DECISION_ROUTING_PACKAGE_TEST') === '1' ? {
        purpose: options.purpose ?? null,
        system: options.system ?? null,
        prefixMessages: options.messages,
        schemas: options.tools ?? [],
        toolHistory: options.toolHistory,
        sessionId: options.sessionId,
      } : {},
      ...logDetail
        ? {
          tools: options.tools?.length ?? 0,
          messages: options.messages.length,
          maxTokens: options.maxTokens ?? null,
        }
        : {},
    })}\n`)
    if (env('DECISION_ROUTING_PACKAGE_TEST') === '1' && options.purpose === 'decision-task-package') {
      const text = JSON.stringify({
        goal: 'Fix the probe parser.', files: ['probe.txt'],
        ...env('DECISION_ROUTING_PIPELINE_TEST') !== '1' ? {} : {
          instructions: ['Inspect the parser contract with read access.'],
          deliverable: 'Report the parser constraint.',
        },
      })
      yield { type: 'reasoning-delta', index: 0, text: 'Choose a small outcome.' }
      yield { type: 'text-delta', index: 1, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (failStreamModel === options.model) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          // A non-retryable code keeps the dispatch failure single-shot.
          failure: { code: 'FIXTURE_FAILURE', message: `fixture stream failure for ${options.model}` },
        },
      }
      return
    }
    if (failFirst && this.#calls === 1) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { code: 'RATE_LIMIT', message: 'fixture retryable failure' },
        },
      }
      return
    }
    const clarification = env('DECISION_ROUTING_CLARIFICATION_TEST') === '1'
    if (clarification && this.#calls === 1) {
      const name = 'resolve_requirement_option'
      const callId = brandString<ToolCallId>('requirements-option')
      const args = JSON.stringify({
        question: 'Which format should the report use?',
        observations: 'The consumer runs jq.',
        options: [
          { label: 'Markdown', description: 'Use a human-readable Markdown table.' },
          { label: 'JSON', description: 'Emit a JSON array.' },
        ],
      })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (toolCall && this.#toolCallsRemaining > 0) {
      this.#toolCallsRemaining -= 1
      const context = env('DECISION_ROUTING_CONTEXT_TEST') === '1' || env('DECISION_ROUTING_PIPELINE_TEST') === '1'
      const files = context ? ['probe.txt', 'unrelated.txt'] : ['probe.txt']
      for (const [index, file] of files.entries()) {
        const callId = brandString<ToolCallId>(index === 0 ? 'decision-routing-probe' : 'decision-routing-unrelated')
        const args = JSON.stringify({ file_path: file })
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: callId, name: 'read', argumentsDelta: args }
        yield {
          type: 'block-end',
          index,
          block: { type: 'tool-call', id: callId, name: 'read', arguments: args },
        }
      }
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = clarification
      ? options.messages.findLast(message => message.role === 'tool')?.content
        .flatMap(block => block.type === 'text' ? [block.text] : []).join('') ?? 'missing clarification result'
      : 'fixture answer'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Read one optional environment value, treating blank as absent. */
function env(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}

/** Read one optional numeric environment value. */
function envNumber(name: string): number | undefined {
  const value = env(name)
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export const name = 'decision-routing-mock-llm'
export const inject = ['llm']

/** Register the fixture adapter and its exact-route metadata. */
export function apply(ctx: Context): void {
  const logPath = env('DECISION_ROUTING_LLM_LOG')
  if (logPath === undefined) {
    throw new Error('decision-routing-mock-llm requires DECISION_ROUTING_LLM_LOG')
  }
  ctx.llm.registerAdapter(
    [PROVIDER],
    new RecordingAdapter({
      logPath,
      failFirst: env('DECISION_ROUTING_MOCK_FAIL_FIRST') === '1',
      hangModel: env('DECISION_ROUTING_MOCK_HANG_MODEL'),
      hangLog: env('DECISION_ROUTING_HANG_LOG'),
      toolCall: env('DECISION_ROUTING_MOCK_TOOL_CALL') === '1',
      toolCalls: envNumber('DECISION_ROUTING_MOCK_TOOL_CALLS') ?? 1,
      rejectCandidates: env('DECISION_ROUTING_MOCK_REJECT_CANDIDATES') === '1',
      hangReleaseMs: envNumber('DECISION_ROUTING_MOCK_HANG_RELEASE_MS'),
      failPrepareModel: env('DECISION_ROUTING_MOCK_FAIL_PREPARE'),
      failPrepareAt: envNumber('DECISION_ROUTING_MOCK_FAIL_PREPARE_AT'),
      failPrepareRewrittenModel: env('DECISION_ROUTING_MOCK_FAIL_PREPARE_REWRITTEN'),
      failStreamModel: env('DECISION_ROUTING_MOCK_FAIL_STREAM'),
      logDetail: env('DECISION_ROUTING_LLM_LOG_DETAIL') === '1',
      hangPrepareModel: env('DECISION_ROUTING_MOCK_HANG_PREPARE'),
      hangPrepareAt: envNumber('DECISION_ROUTING_MOCK_HANG_PREPARE_AT'),
      hangPrepareReleaseMs: envNumber('DECISION_ROUTING_MOCK_HANG_PREPARE_RELEASE_MS'),
      candidateWindow: envNumber('DECISION_ROUTING_MOCK_CANDIDATE_WINDOW'),
    }),
  )
}
