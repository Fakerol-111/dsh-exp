/**
 * Anonymized Decision input for host-triggered execution-label routing.
 *
 * The Decision chooses only between the `strong` and `cheap` execution labels.
 * The dynamic state carries three facts and nothing else: the label of the
 * executor running at this boundary, the reasoning text of the latest completed
 * parent response, and the metadata of the most recently settled tool batch
 * beside any calls that are genuinely waiting to run. At a pre-generation
 * boundary the waiting list is empty because nothing for that step has been
 * generated. Tool arguments, results, patches, file contents, shell scripts,
 * digests, call ids, task packages, objectives, acceptance entries, scopes, and
 * host judgments never enter it.
 *
 * The fixed question and the two label descriptions are separate from that
 * state. No provider, model, effort, credential, endpoint, or candidate id is
 * serialized, and every known executor identity inside the free text is replaced
 * before the request is sent.
 *
 * @module @deepseek-ai/dsh-decision-routing/execution
 */

import { createHash } from 'node:crypto'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { readChoiceAnswer, type NativeChoiceQuestion, type NativeDecisionResult } from './alibaba.ts'
import { REPOSITORY_SCOPE } from './delegation.ts'
import type { ConversationEntry } from './handoff.ts'
import { toolOperation, toolPaths } from './tool-meta.ts'
import type { DecisionSegmentRequest, ExecutionLabel, ExecutionLabels } from './types.ts'

/** Native Choice question key carrying the execution-label answer. */
export const EXECUTION_QUESTION = 'execution'

/** The label that keeps the work with the running parent Agent. */
export const STRONG_LABEL = 'strong'

/** The label that suspends the parent and starts the configured cheap executor. */
export const CHEAP_LABEL = 'cheap'

/** Uniform replacement for a known executor identity inside Decision-visible text. */
export const EXECUTION_IDENTITY_PLACEHOLDER = '[executor]'

/**
 * Longest reasoning text one state carries. A longer response is cut
 * deterministically at both ends and the value states how many characters of it
 * it shows; nothing is summarized, rewritten, or translated.
 */
export const RECENT_REASONING_MAX_CHARS = 4_000

/** Label descriptions submitted when the configuration omits its own. */
export const DEFAULT_EXECUTION_LABELS: ExecutionLabels = {
  strong: 'Suited to complex reasoning, cross-module design, and uncertain work; the higher-cost executor.',
  cheap: 'The lower-cost executor; suited to work with a clear goal, sufficient context, and a bounded scope.',
}

/** One undispatched call the trigger observed, before the host bounds it. */
export interface PendingCallRequest {
  /** Call identity from the parent model response. */
  readonly callId: string
  /** Registered tool name the parent asked to run. */
  readonly tool: string
  /** Parsed call arguments. */
  readonly arguments: unknown
}

/** The pending calls of one parent model response, as the trigger observed them. */
export interface PendingBatchRequest {
  /** Calls in model order; never empty. */
  readonly calls: readonly PendingCallRequest[]
  /** Whether the host could read every call of the response that produced this batch. */
  readonly complete: boolean
}

/**
 * One pending tool call the host has not dispatched yet. Arguments stay here for
 * the host's own audit and for the cheap executor's work package; they are never
 * serialized into the Decision state.
 */
export interface PendingCall {
  /** Call identity from the parent model response. */
  readonly callId: string
  /** Tool the parent asked to run. */
  readonly tool: string
  /** Repository-relative paths the call targets; empty when it names none. */
  readonly paths: readonly string[]
  /** Structured subcommand the call declares; absent when it declares none. */
  readonly operation?: string
  /** Bounded one-line excerpt of the rendered arguments. */
  readonly summary: string
  /** UTF-8 bytes of the complete rendered arguments. */
  readonly argumentsBytes: number
  /** SHA256 of the complete arguments; never the truncated excerpt. */
  readonly argumentsDigest: string
  /** Whether `summary` omits part of the arguments. */
  readonly truncated: boolean
}

/** The bounded pending batch one execution-label decision judges. */
export interface PendingBatch {
  /** Calls in model order; never empty. */
  readonly calls: readonly PendingCall[]
  /** Whether the host could read every call of the response that produced this batch. */
  readonly complete: boolean
}

/** Execution status of one tool call, stated by the host's own records. */
export type ToolStatus = 'completed' | 'failed' | 'pending'

/** The only per-call facts that enter the Decision state. */
export interface ToolMeta {
  /** Registered tool name. */
  readonly name: string
  /** Declared target paths; empty when the call names none. */
  readonly paths: readonly string[]
  /** Structured subcommand the call declared, never an inferred operation. */
  readonly operation?: string
  /** Whether the call settled successfully, failed, or has not run yet. */
  readonly status: ToolStatus
}

/** Everything one execution-label state is built from. */
export interface ExecutionStateInput {
  /** Label of the executor that is running at this boundary. */
  readonly currentExecutor: ExecutionLabel
  /** Reasoning text of the latest completed parent response, or null. */
  readonly recentReasoning: string | null
  /** Metadata of the most recently settled tool batch, oldest first. */
  readonly recent: readonly ToolMeta[]
  /** Metadata of calls that are genuinely waiting to run; empty at a generation boundary. */
  readonly pending: readonly ToolMeta[]
  /** Known executor identities, used only for anonymization and never serialized. */
  readonly identities: readonly string[]
}

/** A bounded native state and whether a surviving identity had to be redacted from it. */
export interface ExecutionState {
  /** Complete native state that fits the configured budget. */
  readonly state: Record<string, unknown>
  /** Whether a constructor value still named a known executor and was replaced in place. */
  readonly redacted: boolean
}

/** Why a native execution answer cannot be mapped to a label. */
export type ExecutionAnswerFault = 'missing_answer' | 'wrong_type' | 'unknown_label'

/** Effective label read from one native answer. */
export type ExecutionChoice =
  | { readonly kind: 'label'; readonly label: ExecutionLabel }
  | { readonly kind: 'fault'; readonly reason: ExecutionAnswerFault }

/** One host-built cheap work package and the scope prefixes used to settle it. */
export interface ExecutionPackage {
  readonly request: DecisionSegmentRequest
  readonly scopePrefixes: readonly string[]
}

/** Everything the cheap executor's work package is built from. */
export interface ExecutionPackageInput {
  /** Reasoning text of the response that produced the pending batch, or null. */
  readonly recentReasoning: string | null
  /** Metadata of the most recently settled tool batch, oldest first. */
  readonly recent: readonly ToolMeta[]
  /** The pending, undispatched batch. */
  readonly batch: PendingBatch
}

/** How much pending-path detail one state candidate carries. */
type PathDetail = 'all' | 'first' | 'none'

/** Narrow one JSON value to a record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** UTF-8 byte length of one string. */
function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length
}

/** Escape one literal for use inside a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Longest code-point-safe prefix of one text whose UTF-8 form fits the budget.
 * @param text - text to shorten.
 * @param maxBytes - byte budget.
 * @returns the longest fitting prefix.
 */
function sliceHead(text: string, maxBytes: number): string {
  if (utf8Length(text) <= maxBytes) return text
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (utf8Length(text.slice(0, mid)) <= maxBytes) low = mid
    else high = mid - 1
  }
  return text.slice(0, low)
}

/**
 * Longest code-point-safe suffix of one text whose UTF-8 form fits the budget.
 * @param text - text to shorten.
 * @param maxBytes - byte budget.
 * @returns the longest fitting suffix.
 */
function sliceTail(text: string, maxBytes: number): string {
  if (utf8Length(text) <= maxBytes) return text
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (utf8Length(text.slice(text.length - mid)) <= maxBytes) low = mid
    else high = mid - 1
  }
  return text.slice(text.length - low)
}

/**
 * Deterministic bounded excerpt of one text, keeping its head and its tail and
 * stating how many bytes it omitted. The excerpt never claims to be complete.
 * @param text - complete rendered arguments.
 * @param maxBytes - byte budget for the excerpt.
 * @returns the excerpt, or the shortened text when no marker fits.
 */
function excerpt(text: string, maxBytes: number): string {
  const total = utf8Length(text)
  if (total <= maxBytes) return text
  const marker = (omitted: number): string => `…[${String(omitted)} bytes omitted]…`
  const reserve = utf8Length(marker(total))
  if (maxBytes <= reserve + 2) return sliceHead(text, Math.max(0, maxBytes))
  const keep = maxBytes - reserve
  const head = sliceHead(text, Math.ceil(keep * 0.6))
  const tail = sliceTail(text, keep - utf8Length(head))
  const omitted = total - utf8Length(head) - utf8Length(tail)
  const result = `${head}${marker(omitted)}${tail}`
  return utf8Length(result) <= maxBytes ? result : sliceHead(text, maxBytes)
}

/**
 * Replace every occurrence of a known executor identity with the uniform
 * placeholder. Matching is case-insensitive and requires an identifier boundary
 * on both sides, so an identity that appears inside a longer identifier, module
 * path, or file name is left alone.
 * @param text - free text from the reasoning or a tool fact.
 * @param identities - exact provider, model, candidate id, or legacy option keys.
 * @returns the text with known identities replaced.
 */
export function anonymizeIdentity(text: string, identities: readonly string[]): string {
  let result = text
  for (const identity of identities) {
    const token = identity.trim()
    if (token.length < 3) continue
    const pattern = new RegExp(
      `(?<![\\w.-])${escapeRegExp(token)}(?![\\w-]|[.][\\w-])`, 'giu',
    )
    result = result.replace(pattern, EXECUTION_IDENTITY_PLACEHOLDER)
  }
  return result
}

/**
 * Report whether one serialized value still names a known executor identity.
 * @param value - serialized Decision-visible value.
 * @param identities - exact executor identity strings.
 * @returns whether any identity is still present.
 */
export function leaksIdentity(value: string, identities: readonly string[]): boolean {
  return identities.some((identity) => {
    const token = identity.trim()
    return token.length >= 3 && new RegExp(
      `(?<![\\w.-])${escapeRegExp(token)}(?![\\w-]|[.][\\w-])`, 'iu',
    ).test(value)
  })
}

/**
 * Read the accepted task text a Decision input carries. The first user-sourced
 * message is the accepted task; a claimed message overrides the derived history.
 * The task-start and Agent Loop stages use this; the execution state does not.
 * @param session - Session whose derived messages are read.
 * @param messages - messages claimed for the step, when one is in progress.
 * @returns the first non-empty user task text, or an empty string.
 */
export function currentTask(session: Session, messages: readonly UserMessage[]): string {
  for (const message of messages) {
    if (message.source.kind !== 'user') continue
    const text = extractTextContent(message.content)
    if (text !== '') return text
  }
  for (const message of session.deriveMessages().reverse()) {
    if (message.role !== 'user' || message.source.kind !== 'user') continue
    const text = extractTextContent(message.content)
    if (text !== '') return text
  }
  return ''
}

/**
 * Read the user-authored messages one step claims but has not published yet.
 *
 * At the first pre-generation boundary the accepted task is such a message, so
 * the continuation handoff takes it from the claim rather than from the Session.
 * @param messages - messages claimed for the step.
 * @returns the visible user text of each claimed message, oldest first.
 */
export function claimedConversation(messages: readonly UserMessage[]): readonly ConversationEntry[] {
  const entries: ConversationEntry[] = []
  for (const message of messages) {
    if (message.source.kind !== 'user') continue
    const text = extractTextContent(message.content).trim()
    if (text !== '') entries.push({ role: 'user', text })
  }
  return entries
}

/**
 * Read the repository-relative paths one pending call targets.
 * @param cwd - the Session workspace root that resolves an absolute path.
 * @param tool - registered tool name.
 * @param args - parsed call arguments.
 * @returns unique path prefixes, or an empty list when the call names no path.
 */
export function pendingPaths(cwd: string | undefined, tool: string, args: unknown): readonly string[] {
  return toolPaths(cwd, tool, args)
}

/** Render one complete argument object as the single-line work description. */
function renderArguments(args: unknown): string {
  // Losslessly serializable by the tool-execution contract; JSON escapes every
  // control character inside a string, so the result is already one line.
  return args === undefined ? 'undefined' : JSON.stringify(args)
}

/**
 * Bound one pending call for the host's audit and for the cheap package. The
 * excerpt always states its own truncation, and the digest covers the complete
 * arguments, so the two planes cannot be confused. None of these fields is
 * serialized into the Decision state.
 * @param cwd - the Session workspace root that resolves an absolute path.
 * @param request - the call as the trigger observed it.
 * @param maxBytes - byte budget for the excerpt.
 * @returns the bounded call.
 */
export function pendingCall(
  cwd: string | undefined,
  request: PendingCallRequest,
  maxBytes: number,
): PendingCall {
  const full = renderArguments(request.arguments)
  const bytes = utf8Length(full)
  const summary = excerpt(full, maxBytes)
  const operation = toolOperation(request.tool, request.arguments)
  return {
    callId: request.callId,
    tool: request.tool,
    paths: pendingPaths(cwd, request.tool, request.arguments),
    ...operation === undefined ? {} : { operation },
    summary,
    argumentsBytes: bytes,
    argumentsDigest: createHash('sha256').update(full).digest('hex'),
    truncated: utf8Length(summary) < bytes,
  }
}

/**
 * Bound every call of one parent model response.
 * @param cwd - the Session workspace root that resolves an absolute path.
 * @param request - the batch as the trigger observed it.
 * @param maxBytes - byte budget for one call's excerpt.
 * @returns the bounded batch.
 */
export function pendingBatch(
  cwd: string | undefined,
  request: PendingBatchRequest,
  maxBytes: number,
): PendingBatch {
  return {
    calls: request.calls.map(call => pendingCall(cwd, call, maxBytes)),
    complete: request.complete,
  }
}

/**
 * Map one settled tool batch to the metadata the Decision sees.
 * @param outcomes - settled outcomes of the batch, in model order.
 * @returns one metadata entry per call, stating its own status.
 */
export function settledToolMeta(
  outcomes: readonly { readonly tool: string; readonly ok: boolean; readonly paths?: readonly string[]; readonly operation?: string }[],
): readonly ToolMeta[] {
  return outcomes.map(outcome => ({
    name: outcome.tool,
    paths: outcome.paths ?? [],
    ...outcome.operation === undefined ? {} : { operation: outcome.operation },
    status: outcome.ok ? 'completed' : 'failed',
  }))
}

/**
 * Map the undispatched batch to the metadata the Decision sees, in model order.
 * @param calls - bounded pending calls.
 * @returns one `pending` entry per call.
 */
export function pendingToolMeta(calls: readonly PendingCall[]): readonly ToolMeta[] {
  return calls.map(call => ({
    name: call.tool,
    paths: call.paths,
    ...call.operation === undefined ? {} : { operation: call.operation },
    status: 'pending',
  }))
}

/**
 * Report the label of the executor running at one boundary. The configured cheap
 * identity maps to `cheap`; every other running selection maps to `strong`. The
 * mapping stays in the host and is never serialized as a provider or model.
 * @param selection - the model selection in effect at the boundary.
 * @param cheap - the configured cheap candidate, when one exists.
 * @returns the execution label of the running executor.
 */
export function currentExecutorLabel(
  selection: { readonly provider?: string; readonly model?: string } | undefined,
  cheap: { readonly provider: string; readonly model: string } | undefined,
): ExecutionLabel {
  if (selection !== undefined && cheap !== undefined
    && selection.provider === cheap.provider && selection.model === cheap.model) {
    return CHEAP_LABEL
  }
  return STRONG_LABEL
}

/**
 * Render one metadata entry. Single paths use `path`, several use `paths`, and a
 * call that names none omits both; the operation is present only when the tool
 * declared one.
 * @param tool - metadata of one call.
 * @param detail - how much path detail this candidate keeps.
 * @returns the entry to serialize.
 */
function toolState(tool: ToolMeta, detail: PathDetail): Record<string, unknown> {
  const paths = detail === 'none'
    ? []
    : detail === 'first' ? tool.paths.slice(0, 1) : tool.paths
  return {
    name: tool.name,
    ...paths.length === 0 ? {} : paths.length === 1 ? { path: paths[0] } : { paths: [...paths] },
    ...tool.operation === undefined ? {} : { operation: tool.operation },
    status: tool.status,
  }
}

/**
 * Cut one reasoning text to a character budget. The head and the tail are kept,
 * the omitted middle is replaced by one marker that states how many characters
 * of the original the value shows, and no summary is produced.
 * @param text - complete reasoning text.
 * @param maxChars - character budget, including the marker.
 * @returns the bounded text, or the marker alone when no text fits.
 */
export function boundReasoning(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const marker = (shown: number): string => `…[truncated: ${String(shown)} of ${String(text.length)} chars]…`
  const reserve = marker(text.length).length
  if (maxChars <= reserve + 2) return marker(0)
  const keep = maxChars - reserve
  const headLength = Math.ceil(keep * 0.6)
  const tailLength = keep - headLength
  const head = text.slice(0, headLength)
  const tail = text.slice(text.length - tailLength)
  return `${head}${marker(headLength + tailLength)}${tail}`
}

/** Replace a known identity in every string and key of one JSON-like value. */
function anonymizeValue(value: unknown, identities: readonly string[]): unknown {
  if (typeof value === 'string') return anonymizeIdentity(value, identities)
  if (Array.isArray(value)) return value.map(entry => anonymizeValue(entry, identities))
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      anonymizeIdentity(key, identities),
      anonymizeValue(entry, identities),
    ]))
  }
  return value
}

/** Anonymize one built state and redact any identity that survives structurally. */
function sanitizeState(state: Record<string, unknown>, identities: readonly string[]): ExecutionState {
  const anonymized = anonymizeValue(state, identities)
  const record = isRecord(anonymized) ? anonymized : state
  if (!leaksIdentity(JSON.stringify(record), identities)) {
    return { state: record, redacted: false }
  }
  const scrubbed = anonymizeIdentity(JSON.stringify(record), identities)
  // The per-string replacement above already covers every serialized string, so
  // this second pass is defence in depth: a surviving identity is redacted instead
  // of dropping the judgment.
  /* v8 ignore next 3 -- unreachable while every state string is anonymized above */
  const parsed: unknown = JSON.parse(scrubbed)
  return { state: isRecord(parsed) ? parsed : record, redacted: true }
}

/** Build one state candidate at one path detail and one reasoning bound. */
function candidateState(
  input: ExecutionStateInput,
  detail: PathDetail,
  reasoning: string | null,
): Record<string, unknown> {
  return {
    current_executor: input.currentExecutor,
    recent_reasoning: reasoning,
    tools: {
      recent: input.recent.map(tool => toolState(tool, detail)),
      pending: input.pending.map(tool => toolState(tool, detail)),
    },
  }
}

/**
 * Build the bounded native state for one execution-label decision.
 *
 * The state has exactly `current_executor`, `recent_reasoning`, and `tools`.
 * Reasoning is cut to the documented limit first; when the complete state still
 * exceeds the byte budget the reasoning bound shrinks, and only then does each
 * entry lose path detail, in a fixed order. The judgment is never cancelled for
 * size, and no task package, objective, scope, acceptance entry, budget, digest,
 * or call id is ever added.
 * @param input - current executor, reasoning, batch metadata, and identities.
 * @param maxBytes - complete serialized state budget.
 * @returns the native state and whether a redaction was needed.
 */
export function executionState(input: ExecutionStateInput, maxBytes: number): ExecutionState {
  const details: readonly PathDetail[] = ['all', 'first', 'none']
  for (const detail of details) {
    if (input.recentReasoning === null) {
      const sanitized = sanitizeState(candidateState(input, detail, null), input.identities)
      if (utf8Length(JSON.stringify(sanitized.state)) <= maxBytes) return sanitized
      continue
    }
    const complete = Math.min(input.recentReasoning.length, RECENT_REASONING_MAX_CHARS)
    let low = 0
    let high = complete
    let best: ExecutionState | undefined
    const atZero = sanitizeState(candidateState(input, detail, boundReasoning(input.recentReasoning, 0)), input.identities)
    if (utf8Length(JSON.stringify(atZero.state)) <= maxBytes) best = atZero
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const sanitized = sanitizeState(
        candidateState(input, detail, boundReasoning(input.recentReasoning, mid)),
        input.identities,
      )
      if (utf8Length(JSON.stringify(sanitized.state)) <= maxBytes) {
        best = sanitized
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    if (best !== undefined) return best
  }
  // A budget below even the smallest legal request cannot be honored; the
  // smallest honest state is still submitted instead of cancelling the judgment.
  return sanitizeState(candidateState(input, 'none', input.recentReasoning === null
    ? null
    : boundReasoning(input.recentReasoning, 0)), input.identities)
}

/**
 * Build the two-label question. The fixed instruction names the facts the state
 * carries, asks for the lower total cost at held quality including handoff,
 * verification, and rework, treats a missing field as information the request
 * does not have, and prefers neither label. Configured label text passes the same
 * identity replacement as the state.
 * @param labels - configured natural-language label descriptions.
 * @param identities - known executor identities to anonymize.
 * @returns the native questions submitted for one execution-label decision.
 */
export function executionQuestions(
  labels: ExecutionLabels,
  identities: readonly string[] = [],
): Record<string, NativeChoiceQuestion> {
  const instructions = 'Choose which executor should carry out the next segment of work. '
    + 'The state reports the executor running now under current_executor, the latest completed reasoning under '
    + 'recent_reasoning, the most recently settled tool batch under tools.recent, and any calls already waiting to run '
    + 'under tools.pending. At a generation boundary tools.pending is usually empty because the next work has not been '
    + 'generated yet. Choose the executor expected to deliver the work at the lower total cost while keeping its '
    + 'quality, including the handoff, the verification, and any rework a failed attempt would need. A missing or null '
    + 'field is information this request does not have: let it affect the choice, but do not assume context that is '
    + 'not present. Neither label is preferred, and no price, latency, or success rate has been measured. Answer with '
    + 'one label.'
  return {
    [EXECUTION_QUESTION]: {
      type: 'choice',
      instructions: anonymizeIdentity(instructions, identities),
      criteria: {
        [STRONG_LABEL]: anonymizeIdentity(labels.strong, identities),
        [CHEAP_LABEL]: anonymizeIdentity(labels.cheap, identities),
      },
    },
  }
}

/**
 * Map one native answer to an execution label. The native choice is the only
 * accepted answer; probabilities are read but never interpreted.
 * @param result - successful native result carrying the answer map.
 * @returns the label, or the fault that keeps the parent on its own work.
 */
export function mapExecutionChoice(
  result: Extract<NativeDecisionResult, { kind: 'success' }>,
): ExecutionChoice {
  const raw = result.answers[EXECUTION_QUESTION]
  if (raw === undefined) return { kind: 'fault', reason: 'missing_answer' }
  const decoded = readChoiceAnswer(raw)
  if (!decoded.ok) return { kind: 'fault', reason: 'wrong_type' }
  if (decoded.answer.choice === STRONG_LABEL) return { kind: 'label', label: STRONG_LABEL }
  if (decoded.answer.choice === CHEAP_LABEL) return { kind: 'label', label: CHEAP_LABEL }
  return { kind: 'fault', reason: 'unknown_label' }
}

/** Render one pending call for the cheap executor, stating any truncation. */
function describeCall(call: PendingCall): string {
  const target = call.paths.length === 0 ? 'no declared path' : call.paths.join(', ')
  if (!call.truncated) return `${call.tool} ${target}: ${call.summary}`
  const shown = utf8Length(call.summary)
  return `${call.tool} ${target}: ${call.summary} [excerpt only: ${String(shown)} of `
    + `${String(call.argumentsBytes)} bytes shown; read the target before acting, this is not the complete arguments]`
}

/** Render one settled tool entry as a child-facing fact line. */
function describeSettled(tool: ToolMeta): string {
  const target = tool.paths.length === 0 ? '' : ` ${tool.paths.join(', ')}`
  const operation = tool.operation === undefined ? '' : ` ${tool.operation}`
  return `- ${tool.name}${operation}${target}: ${tool.status}`
}

/** Everything a pre-generation work package is built from. */
export interface GenerationPackageInput {
  /** The accepted task text, including host constraints. */
  readonly task: string
  /** Reasoning text of the latest completed parent response, or null. */
  readonly recentReasoning: string | null
  /** Latest assistant text the parent produced, bounded by the tracker. */
  readonly lastAssistant: string
  /** Metadata of the most recently settled tool batch, oldest first. */
  readonly recent: readonly ToolMeta[]
  /** Paths the parent already changed in this task run. */
  readonly changedFiles: readonly string[]
  /** Parent step the segment starts before. */
  readonly step: number
}

/** Longest task text one generation package carries. */
const PACKAGE_TASK_MAX_CHARS = 6_000

/** Longest conversation text one generation package carries. */
const PACKAGE_CONTEXT_MAX_CHARS = 2_000

/**
 * Build the cheap executor's work package for a pre-generation boundary.
 *
 * Nothing for this step has been generated, so the package carries the original
 * task and its host constraints, the parent's latest completed reasoning and
 * assistant text, the settled tool evidence, and the current workspace state.
 * That is enough to continue the task without restarting the investigation, and
 * it never contains the parent's hidden system prompt or another agent's
 * history.
 * @param input - task, latest parent context, and settled evidence.
 * @returns the package and the scope prefixes used to settle its changes.
 */
export function generationPackage(input: GenerationPackageInput): ExecutionPackage {
  const task = input.task.length <= PACKAGE_TASK_MAX_CHARS
    ? input.task
    : `${input.task.slice(0, PACKAGE_TASK_MAX_CHARS)}\n…[task truncated at ${String(PACKAGE_TASK_MAX_CHARS)} chars]…`
  const reasoning = input.recentReasoning === null
    ? 'none'
    : boundReasoning(input.recentReasoning, PACKAGE_CONTEXT_MAX_CHARS)
  const facts = [
    'Original task and host constraints:',
    task,
    '',
    `Parent's latest completed reasoning:\n${reasoning}`,
    '',
    `Parent's latest assistant message:\n${input.lastAssistant.trim() === '' ? 'none' : input.lastAssistant}`,
    '',
    input.recent.length === 0
      ? 'Settled tool operations: none yet.'
      : `Settled tool operations:\n${input.recent.map(describeSettled).join('\n')}`,
    '',
    `Already changed files: ${input.changedFiles.length === 0 ? 'none' : input.changedFiles.join(', ')}`,
  ].join('\n')
  return {
    request: {
      goal: `Continue the original task from the current repository state (before parent step ${String(input.step)}).`,
      scope: 'unknown; the parent declared no path, so the whole repository is in scope',
      facts,
      direction: 'Start from the execution context handed off below, and from earlier cheap deliveries, instead of '
        + 'restarting the investigation or repeating the same git, directory, and file checks. Inspect only what the '
        + 'segment still needs. You may edit, run checks, or make a local fix. Keep the repository conventions and do '
        + 'not revert existing work unless it is wrong. Finish as much of the task as your budget allows, then hand '
        + 'back a precise report.',
      acceptance: '',
      stopIf: 'Stop and hand back when the task is complete, when the next step genuinely needs the parent conversation, '
        + 'or before exceeding your request, token, or time budget.',
    },
    scopePrefixes: [REPOSITORY_SCOPE],
  }
}

/**
 * Build the cheap executor's package for a shared-workspace continuation.
 *
 * The package names the work as a continuation of the parent's own task. The
 * concrete context is the handoff text, which carries the parent conversation,
 * its settled tool results, and the changed paths; nothing here restates or
 * replaces that evidence, and no acceptance command is required to start.
 * @param input - parent step the continuation starts before.
 * @returns the package and its repository-wide scope.
 */
export function continuationPackage(input: { readonly step: number }): ExecutionPackage {
  return {
    request: {
      goal: `Continue the original task from the current workspace state (before parent step ${String(input.step)}).`,
      scope: 'the whole repository',
      facts: 'The host delivers the parent conversation, its settled tool results, and the current changed paths '
        + 'in the execution context below.',
      direction: 'Investigate, modify, run checks, and fix what the work needs. Keep existing partial work; the '
        + 'parent resumes afterwards and decides what to keep, change, or undo.',
      acceptance: '',
      stopIf: 'Stop when the work reaches a natural point or the host resource limit is reached.',
    },
    scopePrefixes: [REPOSITORY_SCOPE],
  }
}

/**
 * Build the cheap executor's work package from the same facts the Decision saw,
 * without anonymization. The package carries the parent's own reasoning when it
 * exists, the pending operations the parent did not run, the settled tool
 * history, the allowed paths, and when the executor must stop. A truncated
 * argument excerpt is named as such and never presented as the complete
 * operation. A batch that names no path keeps the whole repository in scope
 * instead of shrinking the work to an invented one.
 * @param input - reasoning, settled batch metadata, and the pending batch.
 * @returns the package and the scope prefixes used to settle its changes.
 */
export function executionPackage(input: ExecutionPackageInput): ExecutionPackage {
  const calls = input.batch.calls
  const tools = [...new Set(calls.map(call => call.tool))]
  const scope = [...new Set(calls.flatMap(call => call.paths))]
  const named = tools.join(', ')
  const plural = tools.length === 1 ? '' : 's'
  const placement = scope.length === 0 ? 'paths the parent did not name' : scope.join(', ')
  const facts = input.recent.length === 0
    ? 'No prior tool evidence is available; inspect the allowed paths first.'
    : input.recent.map(describeSettled).join('\n')
  return {
    request: {
      goal: input.recentReasoning === null
        ? `Carry out the pending ${named} operation${plural} on ${placement} the parent did not run `
          + '(not executed yet).'
        : `${input.recentReasoning} (pending ${named} operation${plural} on ${placement}, not executed yet)`,
      scope: scope.length === 0
        ? 'unknown; the parent named no path, so the whole repository is in scope'
        : scope.join(', '),
      facts,
      direction: calls.map(call => `- ${describeCall(call)}`).join('\n')
        + '\nComplete the pending calls the parent did not run, keep the repository\'s existing conventions, '
        + 'and change only the allowed paths.',
      acceptance: '',
      stopIf: 'Stop if the target no longer matches the described state, if completing the work needs paths outside '
        + 'the allowed paths, or if it cannot be done without the parent conversation.',
    },
    scopePrefixes: scope.length === 0 ? [REPOSITORY_SCOPE] : scope,
  }
}

/**
 * Digest one submitted state for the host audit. The digest correlates records;
 * it never filters a judgment, because a later step is a new boundary.
 * @param state - the exact state submitted for one judgment.
 * @returns a stable hex digest.
 */
export function executionStateDigest(state: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(state)).digest('hex')
}
